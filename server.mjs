import http from 'node:http';
import https from 'node:https';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, appendFileSync, renameSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { channel } from 'node:diagnostics_channel';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { gzipIfUseful, loadPreviewCodec, previewToolHistory } from './upload.mjs';
import {
  chatCompletionToResponse,
  chatCompletionsToResponsesStream,
  codexCatalogForModels,
  isChatCompletionsModel,
  toChatCompletionsRequest,
} from './chat-bridge.mjs';

const execute = promisify(execFile);
const upstream = 'https://api.githubcopilot.com';
const connectionErrors = new Set([
  'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
]);
const transientConnectErrors = new Set([
  ...connectionErrors, 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT',
  'ENETDOWN', 'ENETRESET', 'EHOSTDOWN', 'UND_ERR_SOCKET',
]);
const failedConnections = new WeakSet();
channel('undici:client:connectError').subscribe(({ error }) => {
  // This event precedes dispatch of HTTP headers, unlike request:error.
  if (error && typeof error === 'object') failedConnections.add(error);
});
const transportErrors = new Set([
  ...connectionErrors, 'ENOTFOUND', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT',
  'ENETDOWN', 'ENETRESET', 'EHOSTDOWN', 'EADDRNOTAVAIL',
  'ERR_SOCKET_CLOSED', 'ERR_SSL_UNEXPECTED_EOF_WHILE_READING', 'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_HTTP2_SESSION_ERROR', 'ERR_HTTP2_GOAWAY_SESSION', 'ERR_HTTP2_STREAM_ERROR', 'ERR_HTTP2_STREAM_CANCEL',
  'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CLOSED', 'UND_ERR_DESTROYED', 'UND_ERR_ABORTED',
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function transportFailure(error) {
  const codes = [];
  const seen = new Set();
  let connectFailure = false;
  function visit(value, depth = 0, beforeSend = false) {
    if (!value || typeof value !== 'object' || seen.has(value) || depth > 5) return false;
    seen.add(value);
    if (failedConnections.has(value)) {
      beforeSend = true;
      connectFailure = true;
    }
    if (typeof value.code === 'string') codes.push(value.code);
    const nested = [
      ...(value.cause === undefined ? [] : [value.cause]),
      ...(Array.isArray(value.errors) ? value.errors : []),
    ].map(nested => visit(nested, depth + 1, beforeSend));
    const knownConnection = (beforeSend ? transientConnectErrors : connectionErrors).has(value.code);
    return (value.code === undefined || knownConnection) &&
      (nested.length > 0 ? nested.every(Boolean) : knownConnection);
  }
  const retryable = visit(error);
  return {
    reason: codes.find(code => transportErrors.has(code)) || 'unknown',
    // Resets and response timeouts can happen after Copilot accepts the POST.
    retryable,
    phase: connectFailure ? 'connect' : 'unknown',
  };
}

class ProxyError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function createUpstreamAgent(AgentClass, { freeSocketTimeoutMs = 15_000, ...options } = {}) {
  const agent = new AgentClass(options);
  if (freeSocketTimeoutMs > 0 && Number.isFinite(freeSocketTimeoutMs)) {
    const originalKeepSocketAlive = agent.keepSocketAlive.bind(agent);
    const originalReuseSocket = agent.reuseSocket.bind(agent);
    const onFreeTimeout = function () { this.destroy(); };
    agent.keepSocketAlive = socket => {
      const kept = originalKeepSocketAlive(socket);
      if (kept) {
        socket.removeListener('timeout', onFreeTimeout);
        socket.setTimeout(freeSocketTimeoutMs);
        socket.once('timeout', onFreeTimeout);
      }
      return kept;
    };
    agent.reuseSocket = (socket, req) => {
      socket.removeListener('timeout', onFreeTimeout);
      socket.setTimeout(0);
      originalReuseSocket(socket, req);
    };
  }
  return agent;
}

export function createUpstreamFetch({ connectTimeoutMs = 10_000, httpsAgent, httpAgent } = {}) {
  return (url, init = {}) => new Promise((resolveResponse, rejectResponse) => {
    const signal = init.signal;
    if (signal?.aborted) {
      rejectResponse(signal.reason);
      return;
    }
    const target = new URL(url);
    const isHttps = target.protocol === 'https:';
    const transport = isHttps ? https : http;
    const headers = { ...init.headers };
    const body = init.body === undefined || init.body === null
      ? undefined
      : Buffer.isBuffer(init.body) ? init.body : Buffer.from(String(init.body));
    if (body !== undefined && !Object.keys(headers).some(key => key.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(body.byteLength);
    }
    let settled = false;
    let connected = false;
    let connectTimer;
    let responseStream;
    const clearConnectTimer = () => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
    };
    const cleanupAbort = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const fail = error => {
      clearConnectTimer();
      if (!connected && error && typeof error === 'object') {
        failedConnections.add(error);
      }
      if (!settled) {
        settled = true;
        cleanupAbort();
        rejectResponse(error);
      } else if (responseStream && !responseStream.destroyed) {
        responseStream.destroy(error);
      }
    };
    const req = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      path: target.pathname + target.search,
      method: init.method || 'GET',
      headers,
      agent: isHttps ? httpsAgent : httpAgent,
      timeout: 0,
    });
    const onAbort = () => {
      const reason = signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
      clearConnectTimer();
      if (responseStream && !responseStream.destroyed) responseStream.destroy(reason);
      if (!req.destroyed) req.destroy(reason);
      if (!settled) {
        settled = true;
        rejectResponse(reason);
      }
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.once('socket', socket => {
      socket.setTimeout(0);
      if (typeof socket.setKeepAlive === 'function') socket.setKeepAlive(true, 15_000);
      if (!socket.connecting) {
        connected = true;
        return;
      }
      const connectEvent = isHttps ? 'secureConnect' : 'connect';
      const onConnect = () => {
        connected = true;
        clearConnectTimer();
      };
      socket.once(connectEvent, onConnect);
      socket.once('close', () => {
        socket.off(connectEvent, onConnect);
        clearConnectTimer();
      });
      if (connectTimeoutMs > 0 && Number.isFinite(connectTimeoutMs)) {
        connectTimer = setTimeout(() => {
          const error = Object.assign(new Error('Upstream connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
          failedConnections.add(error);
          req.destroy(error);
        }, connectTimeoutMs);
        connectTimer.unref();
      }
    });
    req.on('error', fail);
    req.once('response', res => {
      connected = true;
      clearConnectTimer();
      // A 408 means this connection timed out receiving the request. Don't pool it.
      if (res.statusCode === 408) req.shouldKeepAlive = false;
      if (init.redirect === 'error' && [301, 302, 303, 307, 308].includes(res.statusCode)) {
        res.resume();
        req.destroy();
        fail(new TypeError('Unexpected redirect'));
        return;
      }
      const responseHeaders = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) {
        responseHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
      }
      let stream = res;
      const encoding = res.headers['content-encoding']?.trim().toLowerCase();
      if (encoding === 'gzip') stream = res.pipe(createGunzip());
      else if (encoding === 'deflate') stream = res.pipe(createInflate());
      else if (encoding === 'br') stream = res.pipe(createBrotliDecompress());
      if (stream !== res) {
        res.once('error', error => { if (!stream.destroyed) stream.destroy(error); });
        stream.once('close', () => { if (!res.destroyed) res.destroy(); });
      }
      responseStream = stream;
      stream.once('close', cleanupAbort);
      stream.once('end', cleanupAbort);
      settled = true;
      resolveResponse({
        status: res.statusCode ?? 0,
        ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
        headers: responseHeaders,
        body: Readable.toWeb(stream),
      });
    });
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

export function createTokenSource(readToken, ttlMs = 300_000) {
  let cached;
  let expires = 0;
  let pending;
  return async ({ refresh = false } = {}) => {
    if (!refresh && cached && Date.now() < expires) return cached;
    if (!pending) {
      pending = Promise.resolve().then(readToken).then(token => {
        if (typeof token !== 'string' || !token.trim()) throw new Error('Empty credential');
        cached = token.trim();
        expires = Date.now() + ttlMs;
        return cached;
      }).catch(error => {
        cached = undefined;
        expires = 0;
        if (error instanceof ProxyError) throw error;
        throw new ProxyError(503, 'github_auth_unavailable',
          'Stored GitHub credential lookup failed. Check the redacted service log before changing your login.');
      }).finally(() => { pending = undefined; });
    }
    return pending;
  };
}

export function resolveGh(configured, { platform = process.platform, env = process.env } = {}) {
  if (typeof configured === 'string' && existsSync(configured)) return configured;
  const local = env.LOCALAPPDATA;
  if (platform === 'win32' && local) {
    let entries = [];
    try { entries = readdirSync(local, { withFileTypes: true }); } catch { /* Fall back to PATH. */ }
    const candidates = entries
      .filter(entry => entry.isDirectory() && entry.name.startsWith('copilot-desktop-gh-'))
      .map(entry => entry.name).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const candidate of candidates) {
      const path = join(local, candidate, 'gh.exe');
      if (existsSync(path)) return path;
    }
  }
  return platform === 'win32' ? 'gh.exe' : 'gh';
}

export function githubTokenSource(ghPath, { executeImpl = execute, log = () => {} } = {}) {
  return createTokenSource(async () => {
    const env = { ...process.env };
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN', 'COPILOT_PROXY_LOCAL_TOKEN']) {
      delete env[key];
    }
    const started = Date.now();
    try {
      const { stdout } = await executeImpl(resolveGh(ghPath),
        ['auth', 'token', '--hostname', 'github.com'],
        { env, windowsHide: true, timeout: 15_000, maxBuffer: 16_384 });
      if (!stdout.trim()) throw new ProxyError(503, 'github_auth_empty', 'GitHub CLI returned no stored credential.');
      log({ event: 'credential_read', status: 'ok', duration_ms: Date.now() - started });
      return stdout;
    } catch (error) {
      if (error instanceof ProxyError) throw error;
      const reason = error.killed ? 'timeout' :
        ['ENOENT', 'EACCES', 'EPERM'].includes(error.code) ? error.code.toLowerCase() :
        /no oauth token|not logged|no token found/i.test(error.stderr || '') ? 'not_signed_in' : 'helper_failed';
      log({ event: 'credential_read', status: 'error', reason, duration_ms: Date.now() - started });
      throw new ProxyError(503, `github_auth_${reason}`, reason === 'timeout' ?
        'Stored GitHub credential lookup timed out. Check the service and redacted log; sign-in may still be valid.' :
        reason === 'not_signed_in' ? 'No stored GitHub login was found. Sign in with gh auth login --hostname github.com.' :
        'The GitHub credential helper failed. Check the redacted service log before changing your login.');
    }
  });
}

function readBody(req, maxBytes) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => finish(new ProxyError(408, 'request_timeout', 'Request body timed out.')), 30_000);
    timer.unref();
    const onData = chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        req.pause();
        finish(new ProxyError(413, 'request_too_large', `Request exceeds ${maxBytes} bytes.`));
      } else {
        chunks.push(chunk);
      }
    };
    const onEnd = () => finish(null, Buffer.concat(chunks));
    const onError = () => finish(new ProxyError(400, 'invalid_body', 'Request body was interrupted.'));
    function finish(error, body) {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onError);
      if (error) reject(error); else resolveBody(body);
    }
    req.on('data', onData).once('end', onEnd).once('error', onError).once('aborted', onError);
  });
}

function json(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(status >= 400 ? { connection: 'close' } : {}),
  });
  res.end(JSON.stringify(value));
}

function initiator(body) {
  if (typeof body.input === 'string') return 'user';
  const last = body.input?.at(-1);
  return last?.role === 'user' ? 'user' : 'agent';
}

function upstreamError(status) {
  if (status === 401) return 'GitHub authentication was rejected. Renew the stored gh login, then retry.';
  if (status === 403) return 'Copilot denied this request. Check your license, model entitlement, and organization policy.';
  if (status === 408) return 'Copilot timed out before returning a response (HTTP 408). Retry the turn.';
  if (status === 429) return 'Copilot rate or usage limit reached. Honor Retry-After or check your allowance.';
  if (status === 400 || status === 422) return 'Copilot rejected the request. Check the model and native Responses request schema.';
  if (status === 404) return 'The requested model or native Copilot endpoint is unavailable.';
  return `Copilot returned HTTP ${status}.`;
}

const terminalEvents = new Set(['response.completed', 'response.failed', 'response.incomplete', 'error']);
const reasoningSummaryEvents = new Set([
  'response.reasoning_summary_part.added', 'response.reasoning_summary_part.done',
  'response.reasoning_summary_text.delta', 'response.reasoning_summary_text.done',
]);
const streamEvents = new Set([
  ...terminalEvents, ...reasoningSummaryEvents, 'response.created', 'response.in_progress',
  'response.output_item.added', 'response.output_item.done',
  'response.content_part.added', 'response.content_part.done',
  'response.output_text.delta', 'response.output_text.done',
  'response.function_call_arguments.delta', 'response.function_call_arguments.done',
  'response.custom_tool_call_input.done',
]);
const transientStreamErrors = new Set([
  'upstream_stream_incomplete', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT',
  'ERR_SOCKET_CLOSED', 'ERR_SSL_UNEXPECTED_EOF_WHILE_READING', 'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_HTTP2_SESSION_ERROR', 'ERR_HTTP2_GOAWAY_SESSION', 'ERR_HTTP2_STREAM_ERROR',
  'UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CLOSED', 'UND_ERR_DESTROYED',
]);
const providerErrorCodes = new Set([
  'timeout', 'request_timeout', 'upstream_timeout', 'server_error', 'internal_error',
  'internal_server_error', 'server_is_overloaded', 'rate_limit_exceeded',
  'context_length_exceeded', 'invalid_prompt', 'content_filter', 'insufficient_quota',
]);
const itemTypes = new Set(['reasoning', 'message', 'function_call', 'custom_tool_call']);

function isClientSideTool(tool) {
  if (!tool || typeof tool !== 'object') return false;
  if (tool.type === 'function' || tool.type === 'custom') return true;
  return tool.type === 'namespace' && Array.isArray(tool.tools) &&
    tool.tools.every(nested => nested && ['function', 'custom'].includes(nested.type));
}

function isStateless(body) {
  return body.store === false && body.previous_response_id === undefined &&
    body.conversation === undefined && (body.background === undefined || body.background === false);
}

function canRetryRequest(body) {
  return isStateless(body) &&
    (body.tools === undefined || (Array.isArray(body.tools) &&
      body.tools.every(isClientSideTool)));
}

function isEncryptedReasoning(item) {
  return item?.type === 'reasoning' && typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0;
}

async function rejectedEncryptedContent(stream) {
  if (!stream) return false;
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.byteLength;
      if (size > 8192) return false;
      chunks.push(chunk);
    }
    const error = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.error;
    return error?.code === 'invalid_encrypted_content' ||
      (error?.code === 'invalid_request_body' && typeof error.message === 'string' &&
        /^The encrypted content .* could not be verified\./i.test(error.message));
  } catch {
    // An unreadable rejection must keep its original HTTP error, never trigger a retry.
    return false;
  }
}

// SSE comments (: keepalive) are discarded by Codex's eventsource-stream without
// resetting its stream_idle_timeout_ms; emit a dispatched JSON event instead.
const keepaliveEvent = 'event: keepalive\ndata: {"type":"keepalive"}\n\n';

async function* responseEvents(body, { signal, heartbeatMs, state, deferPrefix = false }) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pendingRead;
  let buffer = '';
  let scan = 0;
  let lineStart = 0;
  let ended = false;
  let prefix = [];
  let prefixBytes = 0;
  let lastEventSentAt = Date.now();
  function inspect(frame) {
    const lines = frame.split(/\r\n|\r|\n/);
    const data = lines
      .filter(line => line === 'data' || line.startsWith('data:'))
      .map(line => line === 'data' ? '' : line.slice(5).replace(/^ /, '')).join('\n');
    if (!data && lines.every(line => !line || line.startsWith(':'))) return { comment: true };
    let event;
    try { event = JSON.parse(data); } catch { return false; }
    state.last_event = streamEvents.has(event?.type) ? event.type : 'unknown';
    if (event?.type === 'response.output_item.added' || event?.type === 'response.output_item.done') {
      state.last_item_type = itemTypes.has(event.item?.type) ? event.item.type : 'unknown';
    }
    const errorEvent = event?.type === 'error' ||
      (!event?.type && (event?.error || lines.some(line => /^event: ?error$/.test(line))));
    if (errorEvent) {
      state.last_event = 'error';
      const code = event?.error?.code ?? event?.code;
      state.provider_error_code = providerErrorCodes.has(code) ? code : 'unknown';
      throw new ProxyError(502, 'upstream_reported_error',
        'Copilot reported a stream failure. Partial output was not replayed.');
    }
    state.terminal_event = terminalEvents.has(event?.type) ? event.type : undefined;
    return {
      prefix: ['response.created', 'response.in_progress'].includes(event?.type) ||
        reasoningSummaryEvents.has(event?.type) ||
        (['response.output_item.added', 'response.output_item.done'].includes(event?.type) &&
          event.item?.type === 'reasoning'),
    };
  }
  function* deliver(frame, inspected) {
    if (inspected?.comment) {
      yield frame;
      return;
    }
    if (deferPrefix && !state.output_committed && inspected?.prefix &&
        prefixBytes + Buffer.byteLength(frame) <= 1024 * 1024) {
      prefix.push(frame);
      prefixBytes += Buffer.byteLength(frame);
      return;
    }
    // Once any non-prefix event is delivered, no part of this attempt can
    // be replaced. In particular, tool-call events must never be replayed.
    state.output_committed = true;
    yield* prefix;
    prefix = [];
    prefixBytes = 0;
    lastEventSentAt = Date.now();
    yield frame;
  }
  try {
    while (true) {
      if (!ended) {
        if (!buffer && Date.now() - lastEventSentAt >= heartbeatMs) {
          lastEventSentAt = Date.now();
          yield keepaliveEvent;
        }
        pendingRead ??= reader.read();
        const waitMs = buffer ? heartbeatMs : Math.max(0, heartbeatMs - (Date.now() - lastEventSentAt));
        const heartbeat = new AbortController();
        let next;
        try {
          next = await Promise.race([
            pendingRead,
            delay(waitMs, null, { signal: AbortSignal.any([signal, heartbeat.signal]) }),
          ]);
        } finally { heartbeat.abort(); }
        signal.throwIfAborted();
        if (next === null) {
          // Keepalive events are only safe between frames, never inside partial JSON.
          if (!buffer) {
            lastEventSentAt = Date.now();
            yield keepaliveEvent;
          }
          continue;
        }
        pendingRead = undefined;
        ended = next.done;
        buffer += ended ? decoder.decode() : decoder.decode(next.value, { stream: true });
      }
      while (scan < buffer.length) {
        const char = buffer[scan];
        if (char !== '\r' && char !== '\n') { scan++; continue; }
        if (char === '\r' && scan === buffer.length - 1 && !ended) break;
        const end = scan + (char === '\r' && buffer[scan + 1] === '\n' ? 2 : 1);
        const blank = scan === lineStart;
        scan = end;
        lineStart = end;
        if (!blank) continue;
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end);
        scan = 0;
        lineStart = 0;
        if (Buffer.byteLength(frame) > 16 * 1024 * 1024) {
          throw new ProxyError(502, 'upstream_event_too_large', 'Copilot returned an oversized stream event.');
        }
        yield* deliver(frame, inspect(frame));
        if (state.terminal_event) return;
      }
      if (Buffer.byteLength(buffer) > 16 * 1024 * 1024) {
        throw new ProxyError(502, 'upstream_event_too_large', 'Copilot returned an oversized stream event.');
      }
      if (!ended) continue;
      // Some upstreams close after complete JSON without the SSE blank line.
      // Dispatch that genuine event; never synthesize response.completed.
      const inspected = buffer && inspect(buffer);
      if (inspected) {
        state.repaired_final_delimiter = true;
        yield* deliver(buffer + (buffer.endsWith('\n') ? '\n' : '\n\n'), inspected);
        if (state.terminal_event) return;
      }
      throw new ProxyError(502, 'upstream_stream_incomplete',
        'Copilot ended the stream before a terminal response event. Partial output was not replayed.');
    }
  } finally {
    // Cancellation must also release a pending read during an idle heartbeat.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createProxy({
  localToken, getProviderToken, fetchImpl, log = () => {},
  upstreamGzip = false, historyPreviews = false,
  maxBodyBytes = 128 * 1024 * 1024, maxConcurrent = 8, timeoutMs = 600_000,
  maxQueued = 8, queueTimeoutMs = 15_000, heartbeatMs = 15_000,
  connectionRetryDelaysMs = [250, 1_000, 4_000, 10_000, 20_000],
}) {
  if (typeof localToken !== 'string' || localToken.length < 32) throw new Error('A strong local bearer key is required.');
  const previewCodec = historyPreviews ? loadPreviewCodec(log) : null;
  let httpsAgent;
  let httpAgent;
  if (!fetchImpl) {
    const agentOptions = {
      keepAlive: true,
      keepAliveMsecs: 15_000,
      maxSockets: 32,
      maxFreeSockets: 16,
      ...(process.env.NODE_USE_ENV_PROXY === '1' ? { proxyEnv: process.env } : {}),
    };
    httpsAgent = createUpstreamAgent(https.Agent, agentOptions);
    httpAgent = createUpstreamAgent(http.Agent, agentOptions);
    fetchImpl = createUpstreamFetch({ httpsAgent, httpAgent });
  }
  const expected = Buffer.from(`Bearer ${localToken}`);
  let active = 0;
  const waiting = new Set();
  const server = http.createServer({ maxHeaderSize: 16_384 }, (req, res) => {
    const controller = new AbortController();
    const started = Date.now();
    const requestId = randomUUID();
    res.setHeader('x-request-id', requestId);
    let counted = false;
    let queueWaitMs;
    let rateLimitCode;
    let uploadStats;
    let abortReason;
    let streaming = false;
    let streamState = { last_event: 'none' };
    const timer = setTimeout(() => {
      abortReason = 'deadline';
      controller.abort();
    }, timeoutMs);
    timer.unref();
    const clientClosed = () => {
      if (!controller.signal.aborted) {
        abortReason = 'client_disconnected';
        controller.abort();
      }
    };
    req.once('aborted', clientClosed);
    res.once('close', () => { if (!res.writableFinished) clientClosed(); });

    function acquireSlot() {
      controller.signal.throwIfAborted();
      const reserve = () => {
        active++;
        counted = true;
      };
      if (active < maxConcurrent) {
        reserve();
        return;
      }
      if (waiting.size >= maxQueued) {
        throw new ProxyError(429, 'proxy_busy', 'The local proxy queue is full. Retry later.');
      }
      const queuedAt = Date.now();
      return new Promise((resolveSlot, reject) => {
        function remove() {
          waiting.delete(grant);
          clearTimeout(queueTimer);
          controller.signal.removeEventListener('abort', onAbort);
          queueWaitMs = Date.now() - queuedAt;
        }
        function grant() {
          remove();
          reserve();
          resolveSlot();
        }
        function onAbort() {
          remove();
          reject(controller.signal.reason);
        }
        const queueTimer = setTimeout(() => {
          remove();
          reject(new ProxyError(429, 'proxy_busy', 'Timed out waiting for a local proxy slot. Retry later.'));
        }, queueTimeoutMs);
        queueTimer.unref();
        waiting.add(grant);
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
    }

    async function handle() {
      const port = server.address().port;
      if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) {
        throw new ProxyError(403, 'invalid_host', 'Only literal loopback hosts are accepted.');
      }
      if (req.headers.origin !== undefined) throw new ProxyError(403, 'browser_origin_denied', 'Browser-origin requests are not allowed.');
      if (req.method === 'GET' && req.url === '/health') {
        json(res, 200, { status: 'ok', service: 'copilot-proxy' });
        return;
      }
      const received = Buffer.from(req.headers.authorization || '');
      if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
        throw new ProxyError(401, 'unauthorized', 'A valid local proxy bearer key is required.');
      }
      const isModels = req.method === 'GET' && req.url === '/v1/models';
      const isCodexCatalog = req.method === 'GET' && /^\/v1\/models\?client_version=[0-9A-Za-z._-]{1,64}$/.test(req.url);
      const isResponses = req.method === 'POST' && ['/v1/responses', '/v1/responses/compact'].includes(req.url);
      if (!isModels && !isCodexCatalog && !isResponses) throw new ProxyError(404, 'not_found', 'This proxy exposes only /health, /v1/models, and native /v1/responses endpoints.');
      if (isResponses && req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        throw new ProxyError(415, 'invalid_content_type', 'Use application/json.');
      }
      // Leave queued request bodies unread so the queue does not buffer them in full.
      await acquireSlot();
      controller.signal.throwIfAborted();
      let raw;
      let body;
      let upstreamPath = isCodexCatalog ? '/models' : req.url.slice(3);
      let upstreamBody;
      let chatBridge = null;
      let tryGzip = false;
      let gzipped = false;
      let plainBytes;
      const uploadLog = entry => log({ ...entry, request_id: requestId });
      const setNativeBody = async bytes => {
        plainBytes = bytes.byteLength;
        upstreamBody = tryGzip ? await gzipIfUseful(bytes, uploadLog) : bytes;
        gzipped = upstreamBody !== bytes;
      };
      if (isResponses) {
        raw = await readBody(req, maxBodyBytes);
        try { body = JSON.parse(raw); } catch {
          throw new ProxyError(400, 'invalid_json', 'The request must be valid JSON.');
        }
        if (!body || Array.isArray(body) || typeof body !== 'object' ||
            typeof body.model !== 'string' || !body.model.trim() ||
            (body.input !== undefined && typeof body.input !== 'string' && !Array.isArray(body.input))) {
          throw new ProxyError(400, 'invalid_request', 'Provide a model and a string or array input.');
        }
        if (isChatCompletionsModel(body.model)) {
          if (req.url === '/v1/responses/compact') {
            throw new ProxyError(400, 'unsupported_api_for_model',
              'The requested model does not support /v1/responses/compact.');
          }
          try {
            const translated = toChatCompletionsRequest(body);
            upstreamPath = '/chat/completions';
            upstreamBody = Buffer.from(JSON.stringify(translated.payload));
            chatBridge = { model: translated.payload.model, toolMap: translated.toolMap };
          } catch (error) {
            if (error?.isProxyError) throw new ProxyError(error.status, error.code, error.message);
            throw error;
          }
        } else {
          const optimize = req.url === '/v1/responses' && isStateless(body) &&
            (req.headers['content-encoding'] ?? 'identity').toLowerCase() === 'identity';
          tryGzip = optimize && upstreamGzip;
          if (optimize && previewCodec && Array.isArray(body.input)) {
            const codec = await previewCodec;
            if (codec && await previewToolHistory(body.input, codec, controller.signal, uploadLog)) {
              raw = Buffer.from(JSON.stringify(body));
            }
          }
          await setNativeBody(raw);
        }
      }
      let token = await getProviderToken();
      const sendOnce = () => fetchImpl(`${upstream}${upstreamPath}`, {
        method: req.method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: isModels || isCodexCatalog || !body.stream ? 'application/json' : 'text/event-stream',
          'content-type': 'application/json',
          ...(gzipped ? { 'content-encoding': 'gzip' } : {}),
          'user-agent': 'copilot-local-proxy/1.0',
          'copilot-integration-id': 'copilot-developer-cli',
          'x-request-id': requestId,
          ...(isResponses ? { 'x-initiator': initiator(body) } : {}),
        },
        body: upstreamBody,
        redirect: 'error',
        signal: controller.signal,
      });
      const sendWithConnectionRetries = async () => {
        for (let attempt = 1; ; attempt++) {
          controller.signal.throwIfAborted();
          try {
            const result = await sendOnce();
            if (tryGzip) uploadStats = {
              upstream_encoding: gzipped ? 'gzip' : 'identity',
              uncompressed_bytes: plainBytes, upstream_bytes: upstreamBody.byteLength,
            };
            if (attempt > 1) log({
              event: 'upstream_connection_recovered', request_id: requestId,
              attempt, duration_ms: Date.now() - started,
            });
            return result;
          } catch (error) {
            if (controller.signal.aborted) throw error;
            const { reason, retryable, phase } = transportFailure(error);
            // Give a brief network outage time to clear, but only when the
            // failure proves no HTTP request was dispatched.
            const retryDelayMs = connectionRetryDelaysMs[attempt - 1];
            const retrying = retryable && retryDelayMs !== undefined;
            log({
              event: 'upstream_connection_error', request_id: requestId,
              attempt, reason, phase, retrying, duration_ms: Date.now() - started,
              ...(retrying ? { retry_delay_ms: retryDelayMs } : {}),
            });
            if (!retrying) {
              if (!retryable) throw error;
              const timeout = ['UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT'].includes(reason);
              throw new ProxyError(502, timeout ? 'upstream_connect_timeout' : 'upstream_unavailable',
                `Copilot connection establishment failed (${reason}) after ${attempt} attempts. ` +
                'Check network reachability and the redacted service log using x-request-id; ' +
                'this does not indicate a rejected GitHub login.');
            }
            await delay(retryDelayMs, undefined, { signal: controller.signal });
          }
        }
      };
      const recoverable = req.url === '/v1/responses' && canRetryRequest(body);
      let retriedTimeout = false;
      const send = async () => {
        const result = await sendWithConnectionRetries();
        if (result.status !== 408 || !recoverable || res.headersSent || retriedTimeout) return result;
        const retryAfter = result.headers.get('retry-after');
        if (retryAfter !== null && !/^\d{1,8}$/.test(retryAfter)) return result;
        const retryDelayMs = Math.max(250, Number(retryAfter) * 1000);
        const elapsed = Date.now() - started;
        if (elapsed + retryDelayMs >= timeoutMs) return result;

        retriedTimeout = true;
        await result.body?.cancel();
        log({
          event: 'upstream_408_retry', request_id: requestId,
          retry_delay_ms: retryDelayMs, duration_ms: elapsed,
        });
        await delay(retryDelayMs, undefined, { signal: controller.signal });
        return sendWithConnectionRetries();
      };
      const fetchResult = async () => {
        let result = await send();
        if (result.status === 401) {
          await result.body?.cancel();
          const fresh = await getProviderToken({ refresh: true });
          if (fresh !== token) {
            token = fresh;
            result = await send();
          }
        }
        // Forks can carry opaque reasoning from a different provider. Only retry a
        // confirmed pre-generation rejection, never an accepted stream.
        if (result.status === 400 && !res.headersSent && upstreamPath === '/responses' &&
            isStateless(body) && Array.isArray(body.input) && body.input.some(isEncryptedReasoning) &&
            await rejectedEncryptedContent(result.body)) {
          const input = body.input.filter(item => !isEncryptedReasoning(item));
          if (input.length) {
            await setNativeBody(Buffer.from(JSON.stringify({ ...body, input })));
            log({ event: 'encrypted_reasoning_retry', request_id: requestId, removed: body.input.length - input.length });
            result = await send();
          }
        }
        if (gzipped && result.status === 415) {
          await result.body?.cancel();
          throw new ProxyError(415, 'copilot_gzip_rejected',
            'Copilot rejected the compressed request. Disable COPILOT_PROXY_UPSTREAM_GZIP before retrying.');
        }
        if (!result.ok) {
          if (result.body && !Readable.isDisturbed(result.body)) await result.body.cancel();
          if (result.status === 413 && isResponses) {
            log({
              event: 'upstream_request_too_large', request_id: requestId,
              upstream_status: 413, request_bytes: upstreamBody.byteLength,
            });
            // Codex recognizes context overflow only on HTTP 400, not HTTP 413.
            throw new ProxyError(400, 'context_length_exceeded',
              'Copilot rejected the request because it is too large (HTTP 413). ' +
              'Compact the conversation and retry; if it still fails, reduce large attachments or tool output.');
          }
          const retryAfter = result.headers.get('retry-after');
          if (!res.headersSent && retryAfter && /^\d{1,8}$/.test(retryAfter)) res.setHeader('retry-after', retryAfter);
          throw new ProxyError(result.status, `copilot_http_${result.status}`, upstreamError(result.status));
        }
        return result;
      };
      let result = await fetchResult();
      const upstreamContentType = result.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (chatBridge && body.stream === true && upstreamContentType !== 'text/event-stream') {
        await result.body?.cancel();
        throw new ProxyError(502, 'upstream_invalid_stream', 'Copilot did not return an SSE stream.');
      }
      if (isCodexCatalog || (chatBridge && body.stream !== true)) {
        const chunks = [];
        let size = 0;
        if (result.body) {
          const reader = result.body.getReader();
          try {
            while (true) {
              const next = await reader.read();
              if (next.done) break;
              size += next.value.byteLength;
              if (size > maxBodyBytes) {
                throw new ProxyError(502, 'upstream_event_too_large', 'Copilot returned an oversized response.');
              }
              chunks.push(next.value);
            }
          } finally {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          }
        }
        let parsed;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
          throw new ProxyError(502, 'upstream_invalid_response', 'Copilot returned invalid JSON.');
        }
        json(res, result.status, isCodexCatalog
          ? codexCatalogForModels(parsed)
          : chatCompletionToResponse(parsed, chatBridge));
        return;
      }
      res.writeHead(result.status, {
        'content-type': result.headers.get('content-type') || 'application/json',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      streaming = isResponses && body.stream === true && upstreamContentType === 'text/event-stream';
      if (streaming) {
        res.flushHeaders();
        // Keep the response writable on upstream failure so Codex receives an
        // explicit SSE error instead of an unexplained socket close.
        for (let attempt = 1; ; attempt++) {
          streamState = { last_event: 'none', stream_attempt: attempt, output_committed: false };
          try {
            if (!result.body) {
              throw new ProxyError(502, 'upstream_stream_incomplete', 'Copilot returned an empty stream.');
            }
            const eventBody = chatBridge
              ? chatCompletionsToResponsesStream(result.body, chatBridge)
              : result.body;
            for await (const chunk of responseEvents(eventBody, {
              signal: controller.signal, heartbeatMs, state: streamState, deferPrefix: recoverable,
            })) {
              if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal });
            }
            break;
          } catch (error) {
            const knownError = error instanceof ProxyError ? error
              : error?.isProxyError ? new ProxyError(error.status, error.code, error.message) : null;
            const reason = knownError ? knownError.code : transportFailure(error).reason;
            const transient = transientStreamErrors.has(reason);
            if (!recoverable || streamState.output_committed || !transient ||
                attempt >= 3 || controller.signal.aborted) throw knownError || error;
            log({
              event: 'upstream_stream_retry', request_id: requestId,
              reason, ...streamState, duration_ms: Date.now() - started,
            });
            await delay(250 * 2 ** (attempt - 1), undefined, { signal: controller.signal });
            streamState = { last_event: 'none', stream_attempt: attempt + 1, output_committed: false };
            result = await fetchResult();
            if (result.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream') {
              await result.body?.cancel();
              throw new ProxyError(502, 'upstream_invalid_stream', 'Copilot did not return an SSE stream on retry.');
            }
          }
        }
        res.end();
        await finished(res, { cleanup: true });
      }
      else if (result.body) await pipeline(Readable.fromWeb(result.body), res, { signal: controller.signal });
      else res.end();
    }

    handle().catch(async error => {
      if (streaming) {
        const reason = abortReason || (error instanceof ProxyError ? error.code : transportFailure(error).reason);
        log({
          event: 'upstream_stream_error', request_id: requestId,
          reason, ...streamState, duration_ms: Date.now() - started,
        });
        if (!res.destroyed && !res.writableEnded) {
          const code = abortReason === 'deadline' ? 'upstream_timeout' :
            error instanceof ProxyError ? error.code : 'upstream_stream_error';
          const failure = {
            type: 'response.failed',
            response: {
              object: 'response', status: 'failed',
              error: {
                type: 'server_error', code,
                message: `Copilot stream interrupted (${code}); partial output was not replayed. Request ID: ${requestId}`,
              },
            },
          };
          await new Promise(resolveEnd => {
            const done = () => {
              res.off('finish', done);
              res.off('close', done);
              resolveEnd();
            };
            res.once('finish', done).once('close', done);
            res.end(`event: response.failed\ndata: ${JSON.stringify(failure)}\n\n`);
          });
        }
        return;
      }
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      const known = error instanceof ProxyError;
      const status = known ? error.status : controller.signal.aborted ? 504 : 502;
      if (known && status === 429) {
        rateLimitCode = error.code;
        if (rateLimitCode === 'proxy_busy') res.setHeader('retry-after', '2');
      }
      json(res, status, { error: {
        type: 'proxy_error',
        code: known ? error.code : status === 504 ? 'upstream_timeout' : 'upstream_unavailable',
        message: known ? error.message : status === 504 ? 'Copilot request timed out.' :
          'The connection to Copilot failed. Check the network and the redacted service log using x-request-id; this does not indicate a rejected GitHub login.',
      } });
    }).finally(() => {
      clearTimeout(timer);
      if (counted) {
        active--;
        waiting.values().next().value?.();
      }
      if (req.url !== '/health') log({
        event: 'request', request_id: requestId, status: res.statusCode,
        completed: res.writableFinished, duration_ms: Date.now() - started,
        ...(queueWaitMs !== undefined ? { queue_wait_ms: queueWaitMs } : {}),
        ...(rateLimitCode ? { error_code: rateLimitCode } : {}),
        ...uploadStats,
        ...(streaming ? streamState : {}),
        ...(abortReason && (streaming || queueWaitMs !== undefined) ? { abort_reason: abortReason } : {}),
      });
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 100;
  if (httpsAgent || httpAgent) {
    server.once('close', () => {
      httpsAgent?.destroy();
      httpAgent?.destroy();
    });
  }
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let logPath;
  const log = entry => {
    const line = JSON.stringify({ time: new Date().toISOString(), ...entry });
    if (!logPath) { console.log(line); return; }
    try {
      if (existsSync(logPath) && statSync(logPath).size >= 2 * 1024 * 1024) {
        renameSync(logPath, logPath.replace(/\.log$/, '') + '.previous.log');
      }
      appendFileSync(logPath, line + '\n', { mode: 0o600 });
    } catch {
      console.log(JSON.stringify({ event: 'log_write_error', message: 'Cannot write the service log.' }));
    }
  };
  try {
    const { loadRuntimeConfiguration } = await import('./runtime.mjs');
    const { config, localToken } = await loadRuntimeConfiguration();
    delete process.env.COPILOT_PROXY_LOCAL_TOKEN;
    logPath = config.logPath;
    const upstreamGzip = process.env.COPILOT_PROXY_UPSTREAM_GZIP === '1';
    const historyPreviews = process.env.COPILOT_PROXY_HISTORY_PREVIEWS === '1';
    const server = createProxy({
      localToken, getProviderToken: githubTokenSource(config.ghPath, { log }), log,
      upstreamGzip, historyPreviews,
    });
    server.on('error', error => {
      log({ event: 'server_error', code: error.code || 'startup_error' });
      process.exitCode = 1;
    });
    server.listen(config.port, '127.0.0.1', () => log({
      event: 'listening', port: config.port, pid: process.pid,
      upstream_gzip: upstreamGzip, history_previews: historyPreviews,
    }));
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.on(signal, () => {
        server.close();
        setTimeout(() => { server.closeAllConnections(); }, 2_000).unref();
      });
    }
  } catch {
    delete process.env.COPILOT_PROXY_LOCAL_TOKEN;
    log({ event: 'startup_error', message: 'Missing or invalid installation configuration/local key. Run node manage.mjs install.' });
    process.exitCode = 1;
  }
}
