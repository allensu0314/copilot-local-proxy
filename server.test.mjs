import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { gzipIfUseful, historicalToolImages, previewToolHistory } from './upload.mjs';
import { once } from 'node:events';
import { Agent as HttpAgent, createServer as createHttpServer, get } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { channel } from 'node:diagnostics_channel';
import { createProxy, createTokenSource, createUpstreamAgent, createUpstreamFetch, githubTokenSource } from './server.mjs';

const localToken = 'synthetic-local-test-key-not-a-real-credential';
const headers = { authorization: `Bearer ${localToken}`, 'content-type': 'application/json' };
const payload = { model: 'test-model', input: 'Synthetic test input', stream: true };

async function fixture(t, options = {}) {
  const server = createProxy({
    localToken, getProviderToken: async () => 'synthetic-upstream-token',
    fetchImpl: async () => new Response('{}', { headers: { 'content-type': 'application/json' } }),
    connectionRetryDelaysMs: [1, 2, 4, 8, 16],
    ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body = payload, extra = {}) => fetch(`${base}/v1/responses`, {
    method: 'POST', headers, body: JSON.stringify(body), ...extra,
  });
  return { base, post, server };
}

test('health is public; inference rejects missing/wrong keys, browser origins, and rebinding hosts', async t => {
  let upstreamCalls = 0;
  const { base } = await fixture(t, { fetchImpl: async () => { upstreamCalls++; return new Response('{}'); } });
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { status: 'ok', service: 'copilot-proxy' });
  for (const [extra, expected] of [
    [{}, 401],
    [{ authorization: 'Bearer invalid' }, 401],
    [{ ...headers, origin: 'https://example.test' }, 403],
  ]) {
    const r = await fetch(`${base}/v1/models`, { headers: extra });
    assert.equal(r.status, expected);
    await r.body.cancel();
  }
  const reboundStatus = await new Promise((resolve, reject) => {
    get(`${base}/v1/models`, { headers: { ...headers, host: 'attacker.example' } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).once('error', reject);
  });
  assert.equal(reboundStatus, 403);
  assert.equal(upstreamCalls, 0);
});

test('forwards bytes and native SSE tool/reasoning events without forwarding client headers', async t => {
  const events = 'event: response.output_item.added\ndata: {"type":"function_call","arguments":"{}"}\n\n' +
    'event: response.completed\ndata: {"type":"response.completed","reasoning":{"encrypted_content":"synthetic"}}\n\n';
  let captured;
  const { post } = await fixture(t, {
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return new Response(events, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const body = { ...payload, tools: [{ type: 'function', name: 'probe', parameters: { type: 'object' } }], store: false };
  const r = await post(body, { headers: { ...headers, 'x-upstream-override': 'https://example.test', cookie: 'private' } });
  assert.equal(await r.text(), events);
  assert.equal(captured.url, 'https://api.githubcopilot.com/responses');
  assert.deepEqual(JSON.parse(captured.init.body), body);
  assert.equal(captured.init.redirect, 'error');
  assert.equal(captured.init.headers.authorization, 'Bearer synthetic-upstream-token');
  assert.equal(captured.init.headers['x-initiator'], 'user');
  assert.equal(captured.init.headers.cookie, undefined);
  assert.equal(captured.init.headers['x-upstream-override'], undefined);
});

test('client tool output is forwarded untouched and classified as agent continuation', async t => {
  let captured;
  const { post } = await fixture(t, { fetchImpl: async (_, init) => { captured = init; return new Response('{}'); } });
  const input = [
    { type: 'message', role: 'user', content: 'Synthetic request' },
    { type: 'function_call', name: 'probe', call_id: 'test', arguments: '{}' },
    { type: 'function_call_output', call_id: 'test', output: 'SYNTHETIC_RESULT' },
  ];
  await (await post({ ...payload, input })).text();
  assert.equal(captured.headers['x-initiator'], 'agent');
  assert.deepEqual(JSON.parse(captured.body).input, input);
});

test('gzip is opt-in, byte-bounded and transparent to native tool streams over HTTP', async t => {
  const received = [];
  const events = 'data: {"type":"response.output_item.added","item":{"type":"function_call"}}\n\n' +
    'data: {"type":"response.completed"}\n\n';
  const peer = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ headers: req.headers, bytes: Buffer.concat(chunks) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events);
  });
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  t.after(() => {
    peer.closeAllConnections();
    return new Promise(resolve => peer.close(resolve));
  });
  const transport = createUpstreamFetch();
  const fetchImpl = (_, init) => transport(`http://127.0.0.1:${peer.address().port}/responses`, init);
  const plain = await fixture(t, { fetchImpl });
  const logs = [];
  const enabled = await fixture(t, { fetchImpl, upstreamGzip: true, log: entry => logs.push(entry) });
  const input = [{ role: 'user', content: '\u56fe'.repeat(5000) },
    { type: 'function_call', name: 'probe', call_id: 'c', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c', output: 'ok' }];
  const json = JSON.stringify({ ...payload, store: false, input }, null, 2);
  const raw = Buffer.from(json + ' '.repeat(16384 - Buffer.byteLength(json)));
  for (const [client, bytes, encoding, compressed] of [
    [plain, raw, undefined, false], [enabled, raw.subarray(0, -1), undefined, false],
    [enabled, raw, 'identity', true], [enabled, raw, 'br', false],
  ]) {
    const r = await client.post(undefined, { body: bytes,
      headers: { ...headers, ...(encoding ? { 'content-encoding': encoding } : {}) } });
    assert.equal(await r.text(), events);
    const sent = received.shift();
    assert.equal(sent.headers['x-initiator'], 'agent');
    assert.equal(sent.headers['content-encoding'], compressed ? 'gzip' : undefined);
    assert.equal(Number(sent.headers['content-length']), sent.bytes.length);
    assert.deepEqual(compressed ? gunzipSync(sent.bytes) : sent.bytes, bytes);
    if (client === enabled) {
      const entry = logs.find(e => e.event === 'request' && e.request_id === r.headers.get('x-request-id'));
      assert.equal(entry.upstream_encoding, encoding === 'br' ? undefined : compressed ? 'gzip' : 'identity');
      if (entry.upstream_encoding) {
        assert.equal(entry.uncompressed_bytes, bytes.length);
        assert.equal(entry.upstream_bytes, sent.bytes.length);
      }
    }
    if (compressed) assert.ok(sent.bytes.length <= raw.length * 0.9);
  }
  assert.doesNotMatch(JSON.stringify(logs), /synthetic-upstream-token|\u56fe/);
  const encoded = await enabled.post(undefined, { headers: { ...headers, 'content-encoding': 'gzip' }, body: gzipSync(raw) });
  assert.equal(encoded.status, 400);
  assert.equal(received.length, 0);
  const noise = randomBytes(32768);
  assert.equal(await gzipIfUseful(noise, assert.fail), noise);
});

test('upload optimization skips stateful requests, compaction and the Chat Completions bridge', async t => {
  const calls = [];
  const { post, base } = await fixture(t, { upstreamGzip: true, fetchImpl: async (url, init) => {
    calls.push({ url, ...init });
    return new Response('{}', { status: 400 });
  } });
  const body = { ...payload, input: 'large'.repeat(5000), store: false };
  for (const extra of [{ store: true }, { previous_response_id: 'id' }, { conversation: 'id' }, { background: true }]) {
    await (await post({ ...body, ...extra })).text();
  }
  await (await fetch(`${base}/v1/responses/compact`, { method: 'POST', headers, body: JSON.stringify(body) })).text();
  await (await post({ ...body, model: 'gemini-4-neon' })).text();
  assert.equal(calls.length, 6);
  assert.ok(calls.at(-1).url.endsWith('/chat/completions'));
  for (const call of calls) {
    assert.equal(call.headers['content-encoding'], undefined);
    assert.doesNotThrow(() => JSON.parse(call.body));
  }
});

test('compression rejection and ambiguous errors never add an inference attempt', async t => {
  const statuses = [415, 400, 502];
  let calls = 0;
  const { post } = await fixture(t, { upstreamGzip: true, fetchImpl: async (_, init) => {
    assert.equal(init.headers['content-encoding'], 'gzip');
    return new Response('PRIVATE', { status: statuses[calls++] });
  } });
  for (const status of statuses) {
    const r = await post({ ...payload, input: 'text'.repeat(5000), store: false });
    assert.equal(r.status, status);
    const text = await r.text();
    assert.doesNotMatch(text, /PRIVATE/);
    if (status === 415) assert.match(text, /copilot_gzip_rejected/);
  }
  assert.equal(calls, 3);
});

test('a confirmed encrypted content retry recomputes encoding after rebuilding the body', async t => {
  const calls = [];
  const { post } = await fixture(t, { upstreamGzip: true, fetchImpl: async (_, init) => {
    calls.push(init);
    return calls.length === 1 ? new Response(encryptedRejection, { status: 400 }) : new Response('{}');
  } });
  const user = { role: 'user', content: 'Check' };
  const input = [{ type: 'reasoning', encrypted_content: 'x'.repeat(20000) }, user];
  const body = { ...payload, store: false, input };
  assert.equal((await post(body)).status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers['content-encoding'], 'gzip');
  assert.deepEqual(JSON.parse(gunzipSync(calls[0].body)), body);
  assert.equal(calls[1].headers['content-encoding'], undefined);
  assert.deepEqual(JSON.parse(calls[1].body), { ...body, input: [user] });
});

function imageTurn(id, images, type = 'function_call') {
  return [
    { type: 'message', role: 'user', content: `Inspect ${id}` },
    { type, call_id: id, name: 'inspect', ...(type === 'function_call' ? { arguments: '{}' } : { input: '' }) },
    { type: `${type}_output`, call_id: id, output: [{ type: 'input_text', text: 'Keep this' }, ...images] },
  ];
}

test('only paired outputs before the latest image turn qualify; text follow-ups protect the entire turn', () => {
  const image = id => ({ type: 'input_image', image_url: `data:image/png;base64,${id}` });
  const first = imageTurn('1', [image('first')], 'custom_tool_call');
  const latest = [...imageTurn('2', [image('recent')]), ...imageTurn('3', [image('new')]).slice(1)];
  const orphan = { type: 'function_call_output', call_id: 'orphan', output: [image('unknown')] };
  const user = { role: 'user', content: [image('user')] };
  const history = [...first, orphan, user, ...latest, { role: 'user', content: 'Zoom in' }];
  assert.deepEqual(historicalToolImages(history), [image('first')]);
  assert.deepEqual(historicalToolImages(first), []);
  assert.deepEqual(historicalToolImages([...first.slice(1), ...latest]), []);
  assert.deepEqual(historicalToolImages([...first.slice(0, 2), user, first[2], ...latest]), []);
});

test('invalid, oversized, animated and protected images stay intact; codec failures are redacted', async () => {
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(192 * 1024)]);
  const image = bytes => ({ type: 'input_image', image_url: `data:image/png;base64,${bytes.toString('base64')}` });
  const parts = [
    image(png), image(png.subarray(0, 100)), image(Buffer.concat([png, Buffer.from('acTL')])),
    { ...image(png), detail: 'high' }, { ...image(png), detail: 'original' },
    { type: 'input_image', image_url: 'https://example.test/image' },
    { type: 'input_image', image_url: 'data:image/png;base64,' + '!'.repeat(262144) },
    { type: 'input_image', image_url: 'data:image/jpeg;base64,' + 'A'.repeat(12 * 1024 * 1024) },
  ];
  const history = [...imageTurn('1', parts), ...imageTurn('2', [image(png)])];
  const before = JSON.stringify(history);
  const logs = [];
  const fail = () => { throw new Error('PRIVATE'); };
  assert.equal(await previewToolHistory(history, fail, new AbortController().signal, e => logs.push(e)), false);
  assert.equal(JSON.stringify(history), before);
  assert.deepEqual(logs, [{ event: 'history_previews', changed: 0, failed: 1, saved_url_bytes: 0 }]);
  await assert.rejects(previewToolHistory(history, fail, AbortSignal.abort(), assert.fail), { name: 'AbortError' });
});

test('real previews preserve alpha, tool pairs, latest images and a stable prefix before optional gzip', async t => {
  try { import.meta.resolve('sharp'); } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    t.skip('Install optional sharp to exercise real image conversion');
    return;
  }
  const { default: sharp } = await import('sharp');
  const make = async channels => {
    const pixels = Buffer.alloc(1024 * 768 * channels);
    let seed = channels;
    for (let i = 0; i < pixels.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      pixels[i] = seed >>> 24;
    }
    const image = sharp(pixels, { raw: { width: 1024, height: 768, channels } });
    const bytes = await (channels === 3 ? image.jpeg() : image.png()).toBuffer();
    return { type: 'input_image', detail: 'auto',
      image_url: `data:image/${channels === 3 ? 'jpeg' : 'png'};base64,${bytes.toString('base64')}` };
  };
  const jpeg = await make(3);
  const png = await make(4);
  const input = [...imageTurn('1', [jpeg, png]), ...imageTurn('2', [jpeg], 'custom_tool_call')];
  const body = { ...payload, input, store: false };
  const sent = [];
  const fetchImpl = async (_, init) => {
    sent.push(init);
    return new Response('data: {"type":"response.completed"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  const plain = await fixture(t, { fetchImpl });
  const preview = await fixture(t, { fetchImpl, historyPreviews: true });
  const both = await fixture(t, { fetchImpl, historyPreviews: true, upstreamGzip: true });
  for (const [client, request] of [[plain, body], [preview, body],
    [both, { ...body, input: [...input, ...imageTurn('3', [jpeg])] }]]) {
    assert.match(await (await client.post(request)).text(), /response.completed/);
  }
  assert.deepEqual(sent[0].body, Buffer.from(JSON.stringify(body)));
  assert.equal(sent[1].headers['content-encoding'], undefined);
  const reduced = JSON.parse(sent[1].body);
  assert.equal(sent[2].headers['content-encoding'], 'gzip');
  const extended = JSON.parse(gunzipSync(sent[2].body));
  assert.deepEqual(extended.input.slice(0, 3), reduced.input.slice(0, 3));
  assert.deepEqual(extended.input.slice(-3), imageTurn('3', [jpeg]));
  assert.deepEqual(extended.input[5].output[1], reduced.input[2].output[1]);
  for (const [index, format] of [[1, 'jpeg'], [2, 'png']]) {
    const part = reduced.input[2].output[index];
    const [mime, encoded] = part.image_url.split(',');
    assert.equal(mime, `data:image/${format};base64`);
    const meta = await sharp(Buffer.from(encoded, 'base64')).metadata();
    assert.deepEqual([meta.format, meta.width, meta.height, meta.hasAlpha], [format, 768, 576, format === 'png']);
    const original = input[2].output[index].image_url;
    assert.ok(part.image_url.length < original.length * 0.81);
    part.image_url = original;
  }
  assert.deepEqual(reduced, body);
});

test('models and compaction use only fixed native paths; queries and other endpoints are rejected', async t => {
  const paths = [];
  const { base } = await fixture(t, { fetchImpl: async url => { paths.push(url); return new Response('{}'); } });
  await (await fetch(`${base}/v1/models`, { headers })).text();
  await (await fetch(`${base}/v1/responses/compact`, { method: 'POST', headers, body: JSON.stringify(payload) })).text();
  for (const path of ['/v1/models?url=https://example.test', '/v1/chat/completions', '/v1/responses/arbitrary']) {
    assert.equal((await fetch(base + path, { headers })).status, 404);
  }
  assert.deepEqual(paths, ['https://api.githubcopilot.com/models', 'https://api.githubcopilot.com/responses/compact']);
});

test('rejects invalid and oversized requests before contacting Copilot', async t => {
  let calls = 0;
  const { post } = await fixture(t, { maxBodyBytes: 150, fetchImpl: async () => { calls++; return new Response('{}'); } });
  for (const [body, extra, status] of [
    [{ input: 'no model' }, {}, 400],
    [{ ...payload, input: {} }, {}, 400],
    [payload, { body: '{invalid' }, 400],
    [payload, { headers: { ...headers, 'content-type': 'text/plain' } }, 415],
    [{ ...payload, input: 'x'.repeat(151) }, {}, 413],
  ]) {
    const r = await post(body, extra);
    assert.equal(r.status, status);
    await r.body.cancel();
  }
  assert.equal(calls, 0);
});

const encryptedRejection = JSON.stringify({ error: {
  code: 'invalid_request_body',
  message: 'The encrypted content PRIVATE...DATA could not be verified. Reason: Encrypted content could not be decrypted or parsed.',
} });

test('upstream 413 becomes a Codex context overflow without replaying or dropping history', async t => {
  for (const [model, path, upstreamPath] of [
    ['test-model', '/v1/responses', '/responses'],
    ['test-model', '/v1/responses/compact', '/responses/compact'],
    ['gemini-4-neon', '/v1/responses', '/chat/completions'],
  ]) {
    await t.test(`${model} ${path}`, async t => {
      const calls = [];
      const logs = [];
      let cancelled = false;
      const { base } = await fixture(t, {
        log: entry => logs.push(entry),
        fetchImpl: async (url, init) => {
          calls.push({ url, body: Buffer.from(init.body) });
          return new Response(new ReadableStream({
            start(controller) { controller.enqueue(new TextEncoder().encode('PRIVATE_PROVIDER_DETAIL')); },
            cancel() { cancelled = true; },
          }), { status: 413 });
        },
      });
      const body = {
        ...payload, model, store: false,
        input: [
          { role: 'user', content: 'PRIVATE_PROMPT' },
          { type: 'function_call', name: 'probe', call_id: 'test', arguments: '{}' },
          { type: 'function_call_output', call_id: 'test', output: 'PRIVATE_TOOL_OUTPUT' },
        ],
      };
      const response = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
      assert.equal(response.status, 400);
      const data = await response.json();
      assert.equal(data.error.code, 'context_length_exceeded');
      assert.match(data.error.message, /Compact the conversation/);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'https://api.githubcopilot.com' + upstreamPath);
      if (model === 'test-model') assert.deepEqual(JSON.parse(calls[0].body), body);
      assert.equal(cancelled, true);
      const entry = logs.find(entry => entry.event === 'upstream_request_too_large');
      assert.equal(entry.request_id, response.headers.get('x-request-id'));
      assert.equal(entry.upstream_status, 413);
      assert.equal(entry.request_bytes, calls[0].body.byteLength);
      assert.doesNotMatch(JSON.stringify({ logs, data }), /PRIVATE/);
    });
  }
});

test('local upload limits and non-inference upstream 413 errors retain their status', async t => {
  let calls = 0;
  const { base, post } = await fixture(t, {
    maxBodyBytes: 150,
    fetchImpl: async () => { calls++; return new Response('PRIVATE_DETAIL', { status: 413 }); },
  });
  const upload = await post({ ...payload, input: 'x'.repeat(151) });
  assert.equal(upload.status, 413);
  assert.equal((await upload.json()).error.code, 'request_too_large');
  assert.equal(calls, 0);
  const models = await fetch(`${base}/v1/models`, { headers });
  assert.equal(models.status, 413);
  assert.equal((await models.json()).error.code, 'copilot_http_413');
  assert.equal(calls, 1);
});

test('a native fork retries an encrypted-content rejection without losing messages or tool history', async t => {
  const calls = [];
  const logs = [];
  const done = 'data: {"type":"response.completed"}\n\n';
  const { post } = await fixture(t, {
    log: entry => logs.push(entry),
    fetchImpl: async (_, init) => {
      calls.push(JSON.parse(init.body));
      if (calls.length === 1) return new Response(encryptedRejection, { status: 400 });
      return new Response(done, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const opaque = { type: 'reasoning', summary: [], encrypted_content: 'PRIVATE_SIGNATURE' };
  const history = [
    { type: 'compaction', encrypted_content: 'PRIVATE_COMPACTION' },
    { role: 'user', content: 'Check' },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Checking' }] },
    { type: 'function_call', name: 'probe', call_id: 'test', arguments: '{}' },
    { type: 'function_call_output', call_id: 'test', output: 'result' },
  ];
  const body = { ...payload, store: false, input: [opaque, ...history, opaque] };
  const response = await post(body);
  assert.equal(await response.text(), done);
  assert.deepEqual(calls, [body, { ...body, input: history }]);
  assert.ok(logs.some(entry => entry.event === 'encrypted_reasoning_retry' && entry.removed === 2));
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE/);
});

test('encrypted reasoning recovery is bounded and requires a specific, stateless native rejection', async t => {
  const opaque = { type: 'reasoning', encrypted_content: 'PRIVATE_SIGNATURE' };
  const body = { ...payload, store: false, input: [opaque, { role: 'user', content: 'Check' }] };
  let rejection = encryptedRejection;
  let calls = 0;
  const { base, post } = await fixture(t, { fetchImpl: async () => {
    calls++;
    return new Response(rejection, { status: 400 });
  } });
  const response = await post(body);
  assert.equal(response.status, 400);
  assert.doesNotMatch(await response.text(), /PRIVATE/);
  assert.equal(calls, 2);
  for (const extra of [{ store: true }, { previous_response_id: 'id' }, { input: [opaque] }, { input: 'Check' }]) {
    assert.equal((await post({ ...body, ...extra })).status, 400);
  }
  await fetch(`${base}/v1/responses/compact`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal(calls, 7);
  for (rejection of ['not json', ' '.repeat(8192) + encryptedRejection,
    JSON.stringify({ error: { code: 'invalid_request_body', message: 'Invalid tool schema' } })]) {
    const before = calls;
    assert.equal((await post(body)).status, 400);
    assert.equal(calls, before + 1);
  }
});

test('a pre-stream 401 is retried once only when refreshed credentials change', async t => {
  const used = [];
  const refreshes = [];
  const { post } = await fixture(t, {
    getProviderToken: async (options = {}) => { refreshes.push(!!options.refresh); return options.refresh ? 'new' : 'old'; },
    fetchImpl: async (_, init) => {
      used.push(init.headers.authorization);
      return new Response('{}', { status: used.length === 1 ? 401 : 200 });
    },
  });
  assert.equal((await post()).status, 200);
  assert.deepEqual(used, ['Bearer old', 'Bearer new']);
  assert.deepEqual(refreshes, [false, true]);
});

test('an upstream 408 retries the same stateless turn on a different socket before streaming', async t => {
  const attempts = [];
  const logs = [];
  const completed = 'data: {"type":"response.completed"}\n\n';
  const peer = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    attempts.push({ socket: req.socket, id: req.headers['x-request-id'], body: Buffer.concat(chunks) });
    if (attempts.length === 1) {
      res.writeHead(408, { 'content-length': '0', connection: 'keep-alive' });
      res.end();
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(completed);
    }
  });
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  const agent = createUpstreamAgent(HttpAgent, { keepAlive: true });
  t.after(() => {
    agent.destroy();
    peer.closeAllConnections();
    return new Promise(resolve => peer.close(resolve));
  });
  const transport = createUpstreamFetch({ httpAgent: agent });
  const { post } = await fixture(t, {
    log: entry => logs.push(entry),
    fetchImpl: (_, init) => transport(`http://127.0.0.1:${peer.address().port}/responses`, init),
  });
  const body = { ...payload, store: false, tools: [{ type: 'custom', name: 'probe' }] };
  const r = await post(body);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), completed);
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0].socket, attempts[1].socket);
  for (const attempt of attempts) {
    assert.equal(attempt.id, r.headers.get('x-request-id'));
    assert.deepEqual(attempt.body, Buffer.from(JSON.stringify(body)));
  }
  assert.equal(logs.find(e => e.event === 'upstream_408_retry').request_id, attempts[0].id);
});

test('a second 408 is redacted and returned without another retry', async t => {
  let calls = 0;
  const logs = [];
  const { post } = await fixture(t, {
    log: entry => logs.push(entry),
    fetchImpl: async () => new Response('PRIVATE_DETAIL', {
      status: 408, headers: { 'retry-after': ++calls === 1 ? '1' : '7' },
    }),
  });
  const r = await post({ ...payload, store: false });
  assert.equal(calls, 2);
  assert.equal(r.status, 408);
  assert.equal(r.headers.get('retry-after'), '7');
  const data = await r.json();
  assert.equal(data.error.code, 'copilot_http_408');
  assert.equal(logs[0].retry_delay_ms, 1000);
  assert.doesNotMatch(JSON.stringify({ logs, data }), /PRIVATE_DETAIL/);
});

test('408 recovery excludes unsafe requests, compaction and delays outside the deadline', async t => {
  let calls = 0;
  let retryAfter;
  const { base, post } = await fixture(t, {
    fetchImpl: async () => {
      calls++;
      return new Response(null, { status: 408, headers: retryAfter ? { 'retry-after': retryAfter } : {} });
    },
  });
  const body = { ...payload, store: false };
  for (const extra of [{ store: true }, { previous_response_id: 'prev' }, { tools: [{ type: 'web_search' }] }]) {
    assert.equal((await post({ ...body, ...extra })).status, 408);
  }
  const compact = await fetch(`${base}/v1/responses/compact`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal(compact.status, 408);
  retryAfter = '900';
  assert.equal((await post(body)).status, 408);
  assert.equal(calls, 5);
});

test('unchanged unauthorized credentials, other HTTP errors, and ambiguous network failures are not retried or echoed', async t => {
  for (const status of [401, 403, 429, 500, 'network']) {
    await t.test(String(status), async t => {
      let calls = 0;
      const logs = [];
      const { post } = await fixture(t, {
        log: entry => logs.push(entry),
        fetchImpl: async () => {
          calls++;
          if (status === 'network') throw new Error('PRIVATE_PROVIDER_DETAIL');
          return new Response('PRIVATE_PROVIDER_DETAIL', { status, headers: { 'retry-after': '7' } });
        },
      });
      const r = await post();
      assert.equal(r.status, status === 'network' ? 502 : status);
      assert.equal((await r.text()).includes('PRIVATE_PROVIDER_DETAIL'), false);
      if (status === 429) {
        assert.equal(r.headers.get('retry-after'), '7');
        assert.equal(logs.find(entry => entry.event === 'request').error_code, 'copilot_http_429');
      }
      assert.equal(calls, 1);
    });
  }
});

test('connection-establishment failures retry with the same request bytes, ID, and credential', async t => {
  const calls = [];
  const logs = [];
  let credentialReads = 0;
  const { post } = await fixture(t, {
    getProviderToken: async () => { credentialReads++; return 'synthetic-upstream-token'; },
    log: entry => logs.push(entry),
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (calls.length <= 2) {
        throw new TypeError('PRIVATE_NETWORK_DETAIL', {
          cause: Object.assign(new Error('PRIVATE_ADDRESS'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
        });
      }
      return new Response('data: {"type":"response.completed"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const r = await post();
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'data: {"type":"response.completed"}\n\n');
  assert.equal(calls.length, 3);
  assert.equal(credentialReads, 1);
  for (const call of calls) {
    assert.equal(call.url, calls[0].url);
    assert.deepEqual(call.init, calls[0].init);
    assert.equal(call.init.headers['x-request-id'], r.headers.get('x-request-id'));
  }
  const failures = logs.filter(entry => entry.event === 'upstream_connection_error');
  assert.deepEqual(failures.map(entry => [entry.attempt, entry.reason, entry.retrying]), [
    [1, 'UND_ERR_CONNECT_TIMEOUT', true], [2, 'UND_ERR_CONNECT_TIMEOUT', true],
  ]);
  assert.equal(JSON.stringify(logs).includes('PRIVATE_'), false);
});

test('temporary DNS failures stop after six attempts and return a correlated, redacted 502', async t => {
  const logs = [];
  let calls = 0;
  const { post } = await fixture(t, {
    log: entry => logs.push(entry),
    fetchImpl: async () => {
      calls++;
      throw new TypeError('PRIVATE_NETWORK_DETAIL', {
        cause: Object.assign(new Error('PRIVATE_HOST'), { code: 'EAI_AGAIN' }),
      });
    },
  });
  const r = await post();
  assert.equal(r.status, 502);
  const body = await r.json();
  assert.equal(body.error.code, 'upstream_unavailable');
  assert.match(body.error.message, /does not indicate a rejected GitHub login/);
  assert.equal(calls, 6);
  const failures = logs.filter(entry => entry.event === 'upstream_connection_error');
  assert.deepEqual(failures.map(entry => entry.retrying), [true, true, true, true, true, false]);
  assert.deepEqual(failures.map(entry => entry.retry_delay_ms), [1, 2, 4, 8, 16, undefined]);
  assert.ok(failures.every(entry => entry.request_id === r.headers.get('x-request-id')));
  assert.equal(JSON.stringify([body, logs]).includes('PRIVATE_'), false);
});

test('a proxy running over an hour refreshes credentials and recovers beyond three connect timeouts', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  let credentialReads = 0;
  const requests = [];
  const logs = [];
  const { post } = await fixture(t, {
    getProviderToken: createTokenSource(async () => `synthetic-credential-${++credentialReads}`),
    log: entry => logs.push(entry),
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      if (requests.length > 1 && requests.length < 6) {
        throw new TypeError('PRIVATE_NETWORK_DETAIL', {
          cause: Object.assign(new Error('PRIVATE_ADDRESS'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
        });
      }
      return Response.json({ recovered: true });
    },
  });
  assert.equal((await post()).status, 200);
  t.mock.timers.tick(61 * 60_000);
  const r = await post({ ...payload, input: 'Synthetic continuation after one hour' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { recovered: true });
  assert.equal(credentialReads, 2);
  assert.equal(requests.length, 6);
  assert.equal(requests[0].init.headers.authorization, 'Bearer synthetic-credential-1');
  assert.equal(requests[1].init.headers.authorization, 'Bearer synthetic-credential-2');
  for (const request of requests.slice(1)) {
    assert.deepEqual(request, requests[1]);
    assert.equal(request.init.headers['x-request-id'], r.headers.get('x-request-id'));
  }
  const recovered = logs.find(entry => entry.event === 'upstream_connection_recovered');
  assert.equal(recovered.attempt, 5);
  assert.equal(recovered.request_id, r.headers.get('x-request-id'));
  assert.equal(JSON.stringify(logs).includes('PRIVATE_'), false);
});

test('exhausted connect timeouts report the safe reason, attempt count, and request ID', async t => {
  const logs = [];
  let calls = 0;
  const { post } = await fixture(t, {
    log: entry => logs.push(entry),
    fetchImpl: async () => {
      calls++;
      throw new TypeError('PRIVATE_NETWORK_DETAIL', {
        cause: Object.assign(new Error('PRIVATE_ADDRESS'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
      });
    },
  });
  const r = await post();
  assert.equal(r.status, 502);
  const body = await r.json();
  assert.equal(body.error.code, 'upstream_connect_timeout');
  assert.match(body.error.message, /UND_ERR_CONNECT_TIMEOUT.*after 6 attempts/);
  assert.match(body.error.message, /does not indicate a rejected GitHub login/);
  assert.equal(calls, 6);
  assert.ok(logs.every(entry => entry.request_id === r.headers.get('x-request-id')));
  assert.equal(logs.some(entry => entry.event === 'upstream_connection_recovered'), false);
  assert.equal(JSON.stringify([body, logs]).includes('PRIVATE_'), false);
});

test('real TLS-handshake resets are retried before any HTTP request can be sent', async t => {
  const peer = createTcpServer(socket => {
    socket.once('data', () => socket.destroy());
  });
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  t.after(() => new Promise(resolve => peer.close(resolve)));
  const logs = [];
  let calls = 0;
  const { post } = await fixture(t, {
    log: entry => logs.push(entry),
    fetchImpl: async (_, init) => {
      if (++calls === 3) return new Response('{}');
      return fetch(`https://127.0.0.1:${peer.address().port}`, init);
    },
  });
  const r = await post();
  assert.equal(r.status, 200);
  await r.body.cancel();
  assert.equal(calls, 3);
  const failures = logs.filter(entry => entry.event === 'upstream_connection_error');
  assert.equal(failures.length, 2);
  assert.ok(failures.every(entry => entry.reason === 'ECONNRESET' &&
    entry.phase === 'connect' && entry.retrying));
});

test('real resets after HTTP headers are sent are not replayed', async t => {
  let receivedHttp = false;
  const peer = createTcpServer(socket => {
    socket.once('data', data => {
      receivedHttp = data.toString().startsWith('POST ');
      socket.destroy();
    });
  });
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  t.after(() => new Promise(resolve => peer.close(resolve)));
  let calls = 0;
  const logs = [];
  const { post } = await fixture(t, {
    log: entry => logs.push(entry),
    fetchImpl: (_, init) => {
      calls++;
      return fetch(`http://127.0.0.1:${peer.address().port}`, init);
    },
  });
  const r = await post();
  assert.equal(r.status, 502);
  await r.body.cancel();
  assert.equal(receivedHttp, true);
  assert.equal(calls, 1);
  assert.equal(logs[0].phase, 'unknown');
  assert.equal(logs[0].retrying, false);
});

test('connection diagnostics do not make certificate failures or unknown errors retryable', async t => {
  for (const code of ['CERT_HAS_EXPIRED', 'PRIVATE_CODE']) {
    await t.test(code, async t => {
      let calls = 0;
      const logs = [];
      const { post } = await fixture(t, {
        log: entry => logs.push(entry),
        fetchImpl: async () => {
          calls++;
          const error = Object.assign(new Error('PRIVATE_DETAIL'), { code });
          channel('undici:client:connectError').publish({ error });
          throw new TypeError('fetch failed', { cause: error });
        },
      });
      const r = await post();
      assert.equal(r.status, 502);
      await r.body.cancel();
      assert.equal(calls, 1);
      assert.equal(logs[0].phase, 'connect');
      assert.equal(logs[0].retrying, false);
      assert.equal(JSON.stringify(logs).includes('PRIVATE_'), false);
    });
  }
});

test('ambiguous delivery failures, certificate errors, and unknown error codes are never replayed', async t => {
  for (const code of ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET',
    'UND_ERR_HEADERS_TIMEOUT', 'CERT_HAS_EXPIRED', 'PRIVATE_ERROR_CODE']) {
    await t.test(code, async t => {
      let calls = 0;
      const logs = [];
      const { post } = await fixture(t, {
        log: entry => logs.push(entry),
        fetchImpl: async () => {
          calls++;
          throw new TypeError('PRIVATE_NETWORK_DETAIL', { cause: Object.assign(new Error(), { code }) });
        },
      });
      const r = await post();
      assert.equal(r.status, 502);
      await r.body.cancel();
      assert.equal(calls, 1);
      assert.equal(logs[0].reason, code === 'PRIVATE_ERROR_CODE' ? 'unknown' : code);
      assert.equal(logs[0].retrying, false);
      assert.equal(JSON.stringify(logs).includes('PRIVATE_'), false);
    });
  }
});

test('aggregate connection errors retry only when every cause proves a connection-establishment failure', async t => {
  for (const codes of [['ECONNREFUSED', 'ENETUNREACH'], ['ECONNREFUSED', 'ECONNRESET'], ['ECONNREFUSED', undefined]]) {
    await t.test(codes.join(', '), async t => {
      let calls = 0;
      const { post } = await fixture(t, {
        fetchImpl: async () => {
          if (++calls === 1) {
            throw new TypeError('fetch failed', {
              cause: new AggregateError(codes.map(code => Object.assign(new Error(), { code }))),
            });
          }
          return new Response('{}');
        },
      });
      const r = await post();
      const safe = codes.every(code => code === 'ECONNREFUSED' || code === 'ENETUNREACH');
      assert.equal(r.status, safe ? 200 : 502);
      await r.body.cancel();
      assert.equal(calls, safe ? 2 : 1);
    });
  }
});

test('the overall deadline cancels connection retry backoff without another attempt', async t => {
  let calls = 0;
  const { post } = await fixture(t, {
    timeoutMs: 100,
    connectionRetryDelaysMs: [250, 1_000, 4_000, 10_000, 20_000],
    fetchImpl: async () => {
      calls++;
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }),
      });
    },
  });
  const r = await post();
  assert.equal(r.status, 504);
  assert.equal((await r.json()).error.code, 'upstream_timeout');
  assert.equal(calls, 1);
});

test('client cancellation stops connection retry backoff and releases the active request', async t => {
  let calls = 0;
  let onRetry;
  let onFinished;
  const retry = new Promise(resolve => { onRetry = resolve; });
  const done = new Promise(resolve => { onFinished = resolve; });
  const { post } = await fixture(t, {
    maxConcurrent: 1,
    connectionRetryDelaysMs: [250, 1_000, 4_000, 10_000, 20_000],
    log: entry => {
      if (entry.event === 'upstream_connection_error') onRetry();
      if (entry.event === 'request') onFinished();
    },
    fetchImpl: async () => {
      if (++calls === 1) throw Object.assign(new Error('PRIVATE_DETAIL'), { code: 'ECONNREFUSED' });
      return Response.json({ recovered: true });
    },
  });
  const controller = new AbortController();
  const cancelled = assert.rejects(post(payload, { signal: controller.signal }), { name: 'AbortError' });
  await retry;
  controller.abort();
  await cancelled;
  await done;
  assert.equal(calls, 1);
  assert.equal((await post()).status, 200);
  assert.equal(calls, 2);
});

test('SSE is delivered incrementally and client cancellation aborts the upstream operation', async t => {
  let controller;
  let aborted;
  const cancellation = new Promise(resolve => { aborted = resolve; });
  const { post } = await fixture(t, {
    fetchImpl: async (_, init) => {
      init.signal.addEventListener('abort', aborted, { once: true });
      return new Response(new ReadableStream({
        start(c) { controller = c; c.enqueue(new TextEncoder().encode('data: first\n\n')); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const r = await post();
  const reader = r.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: first\n\n');
  controller.enqueue(new TextEncoder().encode('data: second\n\n'));
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: second\n\n');
  await reader.cancel();
  await Promise.race([cancellation, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('Upstream was not cancelled')), 3000);
    timer.unref();
  })]);
});

test('a partially streamed failure sends an explicit redacted SSE error without repeating generation', async t => {
  let stream;
  let calls = 0;
  const logs = [];
  const { post } = await fixture(t, {
    log: entry => logs.push(entry),
    fetchImpl: async () => {
      calls++;
      return new Response(new ReadableStream({
        start(c) { stream = c; c.enqueue(new TextEncoder().encode('data: synthetic\n\n')); },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const r = await post();
  const reader = r.body.getReader();
  await reader.read();
  stream.error(new Error('PRIVATE_PROVIDER_DETAIL'));
  const error = new TextDecoder().decode((await reader.read()).value);
  assert.match(error, /event: response.failed\n/);
  assert.match(error, /"code":"upstream_stream_error"/);
  const failure = JSON.parse(error.split('\n')[1].slice(6));
  assert.equal(failure.type, 'response.failed');
  assert.equal(failure.response.status, 'failed');
  assert.match(failure.response.error.message, new RegExp(r.headers.get('x-request-id')));
  assert.equal((await reader.read()).done, true);
  assert.equal(calls, 1);
  assert.equal(logs.find(entry => entry.event === 'upstream_stream_error').reason, 'unknown');
  assert.equal(error.includes('PRIVATE_PROVIDER_DETAIL'), false);
  assert.equal(JSON.stringify(logs).includes('PRIVATE_PROVIDER_DETAIL'), false);
});

test('valid final terminal events missing a delimiter are repaired, including split UTF-8 and CRLF', async t => {
  for (const ending of ['', '\n', '\r', '\r\n']) {
    await t.test(JSON.stringify(ending), async t => {
      const event = 'event: response.completed\r\ndata: {"type":"response.completed","text":"\u4f60"}';
      const bytes = new TextEncoder().encode(event + ending);
      const logs = [];
      const { post } = await fixture(t, {
        log: entry => logs.push(entry),
        fetchImpl: async () => new Response(new ReadableStream({
          start(c) {
            for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
            c.close();
          },
        }), { headers: { 'content-type': 'text/event-stream; charset=utf-8' } }),
      });
      const r = await post();
      const text = await r.text();
      assert.equal(text, event + ending + (ending.endsWith('\n') ? '\n' : '\n\n'));
      assert.equal(logs.at(-1).terminal_event, 'response.completed');
      assert.equal(logs.at(-1).repaired_final_delimiter, true);
      assert.equal(logs.some(entry => entry.event === 'upstream_stream_error'), false);
    });
  }
});

test('terminal events finish promptly and cancel upstream without waiting for HTTP EOF', async t => {
  for (const type of ['response.completed', 'response.failed', 'response.incomplete']) {
    await t.test(type, async t => {
      let cancelled = false;
      const frame = `event: ${type}\r\ndata: {"type":"${type}"}\r\n\r\n`;
      const { post } = await fixture(t, {
        timeoutMs: 200,
        fetchImpl: async () => new Response(new ReadableStream({
          start(c) { c.enqueue(new TextEncoder().encode(frame)); },
          cancel() { cancelled = true; },
        }), { headers: { 'content-type': 'text/event-stream' } }),
      });
      const r = await post();
      assert.equal(await r.text(), frame);
      assert.equal(cancelled, true);
    });
  }
});

test('a clean HTTP EOF without a terminal event is not reported as response completion or retried', async t => {
  for (const tail of ['', 'data: [DONE]\n\n', 'data: {"type":"response.completed"', 'data: {"type":"response.output_text.delta","delta":"response.completed"}\n\n']) {
    await t.test(JSON.stringify(tail), async t => {
      const logs = [];
      let calls = 0;
      const initial = 'data: {"type":"response.created"}\n\n';
      const { post } = await fixture(t, {
        log: entry => logs.push(entry),
        fetchImpl: async () => {
          calls++;
          return new Response(initial + tail, { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const r = await post();
      const text = await r.text();
      assert.ok(text.startsWith(initial));
      assert.match(text, /event: response.failed\ndata: \{"type":"response.failed"/);
      assert.match(text, /"code":"upstream_stream_incomplete"/);
      assert.equal(text.includes('"type":"response.completed"'), false);
      assert.equal(calls, 1);
      assert.equal(logs.find(entry => entry.event === 'upstream_stream_error').reason, 'upstream_stream_incomplete');
      assert.equal(logs.at(-1).terminal_event, undefined);
    });
  }
});

const sse = event => `data: ${JSON.stringify(event)}\n\n`;
const reasoningPrefix = id => sse({ type: 'response.created', response: { id } }) +
  sse({ type: 'response.in_progress', response: { id } }) +
  sse({ type: 'response.output_item.added', item: { type: 'reasoning', id: `${id}_reasoning` } });

test('a stateless stream truncated during initial reasoning recovers without leaking the failed prefix', async t => {
  const logs = [];
  const requests = [];
  const recovered = reasoningPrefix('recovered') +
    sse({ type: 'response.output_text.delta', delta: 'RECOVERED' }) +
    sse({ type: 'response.completed', response: { id: 'recovered' } });
  const { post } = await fixture(t, {
    log: entry => logs.push(entry),
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(requests.length === 1 ? reasoningPrefix('discarded') : recovered,
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const body = { ...payload, store: false, tools: [{ type: 'function', name: 'probe' }] };
  const r = await post(body);
  assert.equal(await r.text(), recovered);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(JSON.parse(requests[1].init.body), body);
  const retry = logs.find(entry => entry.event === 'upstream_stream_retry');
  assert.equal(retry.reason, 'upstream_stream_incomplete');
  assert.equal(retry.last_item_type, 'reasoning');
  assert.equal(retry.output_committed, false);
  assert.equal(retry.request_id, r.headers.get('x-request-id'));
  assert.equal(logs.at(-1).stream_attempt, 2);
  assert.equal(logs.at(-1).terminal_event, 'response.completed');
  assert.equal(JSON.stringify(logs).includes('discarded'), false);
});

test('stateless early stream recovery stops after three attempts without inventing completion', async t => {
  const logs = [];
  let calls = 0;
  const { post } = await fixture(t, {
    log: entry => logs.push(entry),
    fetchImpl: async () => {
      return new Response(reasoningPrefix(`discarded_${++calls}`),
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const text = await (await post({ ...payload, store: false })).text();
  assert.equal(calls, 3);
  assert.equal(text.includes('discarded'), false);
  const event = JSON.parse(text.split('\n')[1].slice(6));
  assert.equal(event.type, 'response.failed');
  assert.equal(event.response.error.code, 'upstream_stream_incomplete');
  assert.equal(logs.filter(entry => entry.event === 'upstream_stream_retry').length, 2);
  assert.equal(logs.at(-1).stream_attempt, 3);
  assert.equal(logs.at(-1).terminal_event, undefined);
});

test('a stateless stream truncated or reset during reasoning summary recovers without leaking the failed prefix', async t => {
  for (const mode of ['eof', 'ECONNRESET', 'ERR_SSL_UNEXPECTED_EOF_WHILE_READING']) {
    await t.test(mode, async t => {
      const logs = [];
      let calls = 0;
      const discardedReasoning = reasoningPrefix('discarded') +
        sse({ type: 'response.reasoning_summary_part.added', item_id: 'discarded_reasoning', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: '' } }) +
        sse({ type: 'response.reasoning_summary_text.delta', item_id: 'discarded_reasoning', output_index: 0, summary_index: 0, delta: 'Thinking attempt 1...' }) +
        sse({ type: 'response.reasoning_summary_text.done', item_id: 'discarded_reasoning', output_index: 0, summary_index: 0, text: 'Thinking attempt 1...' }) +
        sse({ type: 'response.reasoning_summary_part.done', item_id: 'discarded_reasoning', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: 'Thinking attempt 1...' } }) +
        sse({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'discarded_reasoning', summary: [{ type: 'summary_text', text: 'Thinking attempt 1...' }] } });
      const recovered = reasoningPrefix('recovered') +
        sse({ type: 'response.reasoning_summary_text.delta', item_id: 'recovered_reasoning', output_index: 0, summary_index: 0, delta: 'Thinking attempt 2' }) +
        sse({ type: 'response.output_text.delta', delta: 'RECOVERED' }) +
        sse({ type: 'response.completed', response: { id: 'recovered' } });
      const { post } = await fixture(t, {
        log: entry => logs.push(entry),
        fetchImpl: async () => {
          if (++calls > 1) return new Response(recovered, { headers: { 'content-type': 'text/event-stream' } });
          if (mode === 'eof') return new Response(discardedReasoning, { headers: { 'content-type': 'text/event-stream' } });
          let reads = 0;
          return new Response(new ReadableStream({
            pull(c) {
              if (++reads === 1) c.enqueue(new TextEncoder().encode(discardedReasoning));
              else c.error(Object.assign(new Error('PRIVATE_TRANSPORT'), { code: mode }));
            },
          }), { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const text = await (await post({ ...payload, store: false })).text();
      assert.equal(text, recovered);
      assert.equal(calls, 2);
      assert.equal(text.includes('discarded'), false);
      const retry = logs.find(entry => entry.event === 'upstream_stream_retry');
      assert.equal(retry.reason, mode === 'eof' ? 'upstream_stream_incomplete' : mode);
      assert.equal(retry.output_committed, false);
    });
  }
});

test('continuous buffered reasoning summary deltas still emit keepalive events on schedule', async t => {
  let ticks = 0;
  const { post } = await fixture(t, {
    heartbeatMs: 35,
    fetchImpl: async () => new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(reasoningPrefix('slow')));
        const interval = setInterval(() => {
          if (++ticks <= 6) {
            c.enqueue(new TextEncoder().encode(sse({
              type: 'response.reasoning_summary_text.delta',
              item_id: 'slow_reasoning', output_index: 0, summary_index: 0, delta: `step ${ticks} `,
            })));
          } else {
            clearInterval(interval);
            c.enqueue(new TextEncoder().encode(sse({ type: 'response.output_text.delta', delta: 'DONE' }) +
              sse({ type: 'response.completed', response: { id: 'slow' } })));
            c.close();
          }
        }, 15);
        interval.unref();
      },
    }), { headers: { 'content-type': 'text/event-stream' } }),
  });
  const text = await (await post({ ...payload, store: false })).text();
  assert.ok(text.includes('event: keepalive\ndata: {"type":"keepalive"}\n\n'), text);
  assert.ok(text.includes('"delta":"DONE"'), text);
});

test('delivered text, tool-call events, unknown events, and large prefixes are never replayed', async t => {
  for (const event of [
    { type: 'response.output_text.delta', delta: 'visible output' },
    { type: 'response.output_item.added', item: { type: 'function_call', name: 'probe' } },
    { type: 'response.function_call_arguments.delta', delta: '{}' },
    { type: 'response.custom_tool_call_input.delta', delta: 'probe' },
    { type: 'future_unknown_event' },
    { type: 'response.output_item.added', item: { type: 'reasoning', encrypted_content: 'x'.repeat(1024 * 1024) } },
  ]) {
    await t.test(event.type, async t => {
      let calls = 0;
      const source = reasoningPrefix('original') + sse(event);
      const { post } = await fixture(t, {
        fetchImpl: async () => {
          calls++;
          return new Response(source, { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const text = await (await post({ ...payload, store: false })).text();
      assert.ok(text.startsWith(source));
      assert.match(text, /"code":"upstream_stream_incomplete"/);
      assert.equal(calls, 1);
    });
  }
});

test('stored, stateful, background, and hosted-tool requests are not regenerated even before output', async t => {
  for (const options of [
    { store: undefined }, { store: true }, { previous_response_id: 'resp_previous' },
    { conversation: 'conv_synthetic' }, { background: true },
    { tools: [{ type: 'web_search' }] }, { tools: [{ type: 'mcp' }] },
    { tools: [{ type: 'future_tool' }] },
  ]) {
    await t.test(JSON.stringify(options), async t => {
      let calls = 0;
      const source = reasoningPrefix('original');
      const { post } = await fixture(t, {
        fetchImpl: async () => {
          calls++;
          return new Response(source, { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const text = await (await post({ ...payload, store: false, ...options })).text();
      assert.ok(text.startsWith(source));
      assert.equal(calls, 1);
    });
  }
});

test('early recovery never retries native terminal failures or HTTP errors on a replacement request', async t => {
  for (const type of ['response.failed', 'response.incomplete', 'error', 'retry_429', 'retry_408']) {
    await t.test(type, async t => {
      let calls = 0;
      const status = type.startsWith('retry_') ? Number(type.slice(6)) : undefined;
      const { post } = await fixture(t, {
        fetchImpl: async () => {
          calls++;
          if (status) {
            return calls === 1 ?
              new Response(reasoningPrefix('discarded'), { headers: { 'content-type': 'text/event-stream' } }) :
              new Response('PRIVATE_DETAIL', { status });
          }
          return new Response(sse({ type, response: { error: { code: 'synthetic_failure' } } }),
            { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const text = await (await post({ ...payload, store: false })).text();
      assert.equal(calls, status ? 2 : 1);
      assert.equal(text.includes('PRIVATE_'), false);
      if (status) assert.ok(text.includes(`"code":"copilot_http_${status}"`));
    });
  }
});

test('a transient body reset before committed output can recover without repeating partial frames', async t => {
  let calls = 0;
  const complete = sse({ type: 'response.completed', response: { id: 'recovered' } });
  const { post } = await fixture(t, {
    fetchImpl: async () => {
      if (++calls > 1) return new Response(complete, { headers: { 'content-type': 'text/event-stream' } });
      let reads = 0;
      return new Response(new ReadableStream({
        pull(c) {
          if (++reads === 1) c.enqueue(new TextEncoder().encode(reasoningPrefix('discarded')));
          else c.error(Object.assign(new Error('PRIVATE_TRANSPORT'), { code: 'ECONNRESET' }));
        },
      }), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const text = await (await post({ ...payload, store: false })).text();
  assert.equal(text, complete);
  assert.equal(calls, 2);
});

test('early stream retry backoff respects the original deadline and client cancellation', async t => {
  await t.test('deadline', async t => {
    let calls = 0;
    const { post } = await fixture(t, {
      timeoutMs: 100,
      fetchImpl: async () => {
        calls++;
        return new Response(reasoningPrefix('discarded'), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const text = await (await post({ ...payload, store: false })).text();
    assert.match(text, /"code":"upstream_timeout"/);
    assert.equal(text.includes('discarded'), false);
    assert.equal(calls, 1);
  });
  await t.test('client cancellation', async t => {
    let calls = 0;
    let onRetry;
    let onFinished;
    const retry = new Promise(resolve => { onRetry = resolve; });
    const done = new Promise(resolve => { onFinished = resolve; });
    const { post } = await fixture(t, {
      log: entry => {
        if (entry.event === 'upstream_stream_retry') onRetry();
        if (entry.event === 'request') onFinished();
      },
      fetchImpl: async () => {
        calls++;
        return new Response(reasoningPrefix('discarded'), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const r = await post({ ...payload, store: false });
    await retry;
    await r.body.cancel();
    await done;
    assert.equal(calls, 1);
  });
});

test('heartbeats keep idle streams alive with dispatched SSE events without splitting partial frames', async t => {
  let upstream;
  const { post } = await fixture(t, {
    heartbeatMs: 10,
    fetchImpl: async () => new Response(new ReadableStream({
      start(c) { upstream = c; },
    }), { headers: { 'content-type': 'text/event-stream' } }),
  });
  const r = await post();
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), 'event: keepalive\ndata: {"type":"keepalive"}\n\n');
  upstream.enqueue(new TextEncoder().encode('data: {"type":"response.com'));
  await new Promise(resolve => setTimeout(resolve, 35));
  upstream.enqueue(new TextEncoder().encode('pleted"}\n\n'));
  assert.equal(decoder.decode((await reader.read()).value), 'data: {"type":"response.completed"}\n\n');
  assert.equal((await reader.read()).done, true);
});

test('frequent upstream SSE comments do not suppress proxy keepalive events', async t => {
  let upstream;
  let ticks = 0;
  const { post } = await fixture(t, {
    heartbeatMs: 40,
    fetchImpl: async () => new Response(new ReadableStream({
      start(c) {
        upstream = c;
        const interval = setInterval(() => {
          if (++ticks <= 5) c.enqueue(new TextEncoder().encode(': ping\n\n'));
          else {
            clearInterval(interval);
            c.enqueue(new TextEncoder().encode('data: {"type":"response.completed"}\n\n'));
            c.close();
          }
        }, 15);
        interval.unref();
      },
    }), { headers: { 'content-type': 'text/event-stream' } }),
  });
  const text = await (await post()).text();
  assert.ok(text.includes('event: keepalive\ndata: {"type":"keepalive"}\n\n'), text);
  assert.ok(text.includes('data: {"type":"response.completed"}\n\n'), text);
});

test('upstream HTTP/HTTPS transport enforces connect timeout, retries pre-send TLS resets, rejects redirects, and streams without body timeout', async t => {
  const upstreamFetch = createUpstreamFetch({ connectTimeoutMs: 50 });

  await t.test('retries TLS-handshake reset before send', async t => {
    const peer = createTcpServer(socket => { socket.once('data', () => socket.destroy()); });
    peer.listen(0, '127.0.0.1');
    await once(peer, 'listening');
    t.after(() => new Promise(resolve => peer.close(resolve)));
    const logs = [];
    let calls = 0;
    const { post } = await fixture(t, {
      log: entry => logs.push(entry),
      fetchImpl: async (_, init) => {
        if (++calls === 3) return new Response('{}');
        return upstreamFetch(`https://127.0.0.1:${peer.address().port}/responses`, init);
      },
    });
    assert.equal((await post()).status, 200);
    assert.equal(calls, 3);
    assert.equal(logs.filter(e => e.event === 'upstream_connection_error' && e.phase === 'connect' && e.retrying).length, 2);
  });

  await t.test('does not retry resets after HTTP headers are sent', async t => {
    let receivedHttp = false;
    const peer = createTcpServer(socket => {
      socket.once('data', data => {
        receivedHttp = data.toString().startsWith('POST ');
        socket.destroy();
      });
    });
    peer.listen(0, '127.0.0.1');
    await once(peer, 'listening');
    t.after(() => new Promise(resolve => peer.close(resolve)));
    let calls = 0;
    const logs = [];
    const { post } = await fixture(t, {
      log: entry => logs.push(entry),
      fetchImpl: (_, init) => {
        calls++;
        return upstreamFetch(`http://127.0.0.1:${peer.address().port}/responses`, init);
      },
    });
    assert.equal((await post()).status, 502);
    assert.equal(receivedHttp, true);
    assert.equal(calls, 1);
    assert.equal(logs[0].phase, 'unknown');
    assert.equal(logs[0].retrying, false);
  });

  await t.test('times out stalled TLS handshake with UND_ERR_CONNECT_TIMEOUT and retries', async t => {
    const sockets = new Set();
    const peer = createTcpServer(socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    peer.listen(0, '127.0.0.1');
    await once(peer, 'listening');
    t.after(() => {
      for (const s of sockets) s.destroy();
      return new Promise(resolve => peer.close(resolve));
    });
    let calls = 0;
    const logs = [];
    const { post } = await fixture(t, {
      log: entry => logs.push(entry),
      fetchImpl: (_, init) => {
        if (++calls === 2) return Promise.resolve(new Response('{}'));
        return upstreamFetch(`https://127.0.0.1:${peer.address().port}/responses`, init);
      },
    });
    assert.equal((await post()).status, 200);
    assert.equal(calls, 2);
    assert.equal(logs[0].reason, 'UND_ERR_CONNECT_TIMEOUT');
    assert.equal(logs[0].phase, 'connect');
    assert.equal(logs[0].retrying, true);
  });

  await t.test('rejects redirects and cancels upstream on terminal SSE event', async t => {
    let sawClose = false;
    const upstreamServer = createHttpServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'https://example.test/' });
        res.end();
        return;
      }
      req.resume();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"response.completed"}\n\n');
      res.once('close', () => { sawClose = true; });
    });
    upstreamServer.listen(0, '127.0.0.1');
    await once(upstreamServer, 'listening');
    t.after(() => {
      upstreamServer.closeAllConnections();
      return new Promise(resolve => upstreamServer.close(resolve));
    });
    await assert.rejects(
      upstreamFetch(`http://127.0.0.1:${upstreamServer.address().port}/redirect`, { redirect: 'error' }),
      { name: 'TypeError' },
    );
    const { post } = await fixture(t, {
      timeoutMs: 2_000,
      fetchImpl: (_, init) => upstreamFetch(`http://127.0.0.1:${upstreamServer.address().port}/responses`, init),
    });
    const text = await (await post()).text();
    assert.equal(text, 'data: {"type":"response.completed"}\n\n');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(sawClose, true);
  });

  await t.test('evicts idle pooled sockets while keeping active reused requests alive', async t => {
    let requests = 0;
    const upstreamServer = createHttpServer((req, res) => {
      req.resume();
      const index = ++requests;
      const delayMs = index === 2 ? 120 : 0;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ index }));
      }, delayMs);
    });
    upstreamServer.listen(0, '127.0.0.1');
    await once(upstreamServer, 'listening');
    const agent = createUpstreamAgent(HttpAgent, { keepAlive: true, freeSocketTimeoutMs: 60 });
    t.after(() => {
      agent.destroy();
      upstreamServer.closeAllConnections();
      return new Promise(resolve => upstreamServer.close(resolve));
    });
    const pooledFetch = createUpstreamFetch({ httpAgent: agent, connectTimeoutMs: 1_000 });
    const url = `http://127.0.0.1:${upstreamServer.address().port}/models`;
    const r1 = await pooledFetch(url);
    assert.equal((await new Response(r1.body).json()).index, 1);
    assert.equal(Object.values(agent.freeSockets).flat().length, 1);
    // Reused socket must clear the 60ms idle timer and survive a 120ms response.
    const r2 = await pooledFetch(url);
    assert.equal((await new Response(r2.body).json()).index, 2);
    assert.equal(Object.values(agent.freeSockets).flat().length, 1);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(Object.values(agent.freeSockets).flat().length, 0);
  });

  await t.test('logs allowlisted socket, TLS, and HTTP/2 transport codes without replaying post-send errors', async t => {
    for (const code of ['ECONNABORTED', 'ERR_SSL_UNEXPECTED_EOF_WHILE_READING', 'ERR_HTTP2_SESSION_ERROR', 'UND_ERR_CLOSED']) {
      let calls = 0;
      const logs = [];
      const { post } = await fixture(t, {
        log: entry => logs.push(entry),
        fetchImpl: async () => {
          calls++;
          throw new TypeError('fetch failed', { cause: Object.assign(new Error('PRIVATE_DETAIL'), { code }) });
        },
      });
      const r = await post();
      assert.equal(r.status, 502);
      await r.body.cancel();
      assert.equal(calls, 1);
      assert.equal(logs[0].reason, code);
      assert.equal(logs[0].retrying, false);
    }
  });
});

test('an idle streaming deadline emits a timeout error and cancels the upstream read', async t => {
  let cancelled = false;
  const { post } = await fixture(t, {
    timeoutMs: 100,
    fetchImpl: async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), { headers: { 'content-type': 'text/event-stream' } }),
  });
  const r = await post();
  assert.match(await r.text(), /"code":"upstream_timeout"/);
  assert.equal(cancelled, true);
});

test('multiline data and CR-only SSE delimiters preserve the native terminal event', async t => {
  const frame = 'event: response.completed\rdata: {"type":\rdata: "response.completed"}\r\r';
  const { post } = await fixture(t, {
    fetchImpl: async () => new Response(frame, { headers: { 'content-type': 'text/event-stream' } }),
  });
  assert.equal(await (await post()).text(), frame);
});

test('a reset inside an event discards only the unfinished frame and keeps the SSE error well framed', async t => {
  let upstream;
  const initial = 'data: {"type":"response.created"}\n\n';
  const { post } = await fixture(t, {
    fetchImpl: async () => new Response(new ReadableStream({
      start(c) { upstream = c; c.enqueue(new TextEncoder().encode(initial)); },
    }), { headers: { 'content-type': 'text/event-stream' } }),
  });
  const r = await post();
  const reader = r.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), initial);
  upstream.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"PRIVATE_UNFINISHED'));
  upstream.error(Object.assign(new Error('PRIVATE_TRANSPORT'), { code: 'ECONNRESET' }));
  const error = new TextDecoder().decode((await reader.read()).value);
  assert.ok(error.startsWith('event: response.failed\ndata: '));
  assert.equal(JSON.parse(error.split('\n')[1].slice(6)).response.error.code, 'upstream_stream_error');
  assert.equal(error.includes('PRIVATE_'), false);
  assert.equal((await reader.read()).done, true);
});

test('a null SSE body yields an explicit incomplete-stream error', async t => {
  const { post } = await fixture(t, {
    fetchImpl: async () => new Response(null, { headers: { 'content-type': 'text/event-stream' } }),
  });
  assert.match(await (await post()).text(), /"code":"upstream_stream_incomplete"/);
});

test('Copilot error envelopes become Codex-compatible failures without echoing provider details', async t => {
  for (const [event, expected] of [
    [{ type: 'error', code: 'request_timeout', message: 'PRIVATE_DETAIL' }, 'request_timeout'],
    [{ type: 'error', error: { code: 'server_error', message: 'PRIVATE_DETAIL' } }, 'server_error'],
    [{ error: { code: 'PRIVATE_CODE', message: 'PRIVATE_DETAIL' } }, 'unknown'],
  ]) {
    await t.test(expected, async t => {
      const logs = [];
      let cancelled = false;
      const { post } = await fixture(t, {
        log: entry => logs.push(entry),
        fetchImpl: async () => new Response(new ReadableStream({
          start(c) { c.enqueue(new TextEncoder().encode(`event: error\ndata: ${JSON.stringify(event)}\n\n`)); },
          cancel() { cancelled = true; },
        }), { headers: { 'content-type': 'text/event-stream' } }),
      });
      const r = await post();
      const text = await r.text();
      const failure = JSON.parse(text.split('\n')[1].slice(6));
      assert.equal(failure.type, 'response.failed');
      assert.equal(failure.response.error.code, 'upstream_reported_error');
      assert.equal(cancelled, true);
      const diagnostic = logs.find(entry => entry.event === 'upstream_stream_error');
      assert.equal(diagnostic.provider_error_code, expected);
      assert.equal(diagnostic.last_event, 'error');
      assert.equal(JSON.stringify([text, logs]).includes('PRIVATE_'), false);
    });
  }
});

test('a saturated proxy admits queued requests in arrival order without raising upstream concurrency', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const activeInputs = Array.from({ length: 8 }, (_, i) => `active-${i + 1}`);
  const slots = new Map(activeInputs.map(input => [input, Promise.withResolvers()]));
  const calls = [];
  const { post, server } = await fixture(t, {
    maxQueued: 2,
    fetchImpl: async (_, { body }) => {
      const { input } = JSON.parse(body);
      calls.push(input);
      if (slots.has(input)) {
        if (calls.length === activeInputs.length) entered.resolve();
        await slots.get(input).promise;
      }
      return Response.json({ input });
    },
  });
  const running = Promise.all(activeInputs.map(input => post({ ...payload, input })));
  await entered.promise;
  const secondArrival = once(server, 'request');
  const second = post({ ...payload, input: 'second' });
  await secondArrival;
  const thirdArrival = once(server, 'request');
  const third = post({ ...payload, input: 'third' });
  await thirdArrival;
  try {
    const overflow = await post({ ...payload, input: 'overflow' });
    assert.equal(overflow.status, 429);
    assert.equal(overflow.headers.get('retry-after'), '2');
    assert.equal((await overflow.json()).error.code, 'proxy_busy');
    assert.deepEqual(calls.slice().sort(), activeInputs);
    slots.get(activeInputs[0]).resolve();
    const responses = await Promise.all([second, third]);
    const inputs = await Promise.all(responses.map(async response => {
      assert.equal(response.status, 200);
      return (await response.json()).input;
    }));
    assert.deepEqual(inputs, ['second', 'third']);
  } finally {
    for (const slot of slots.values()) slot.resolve();
    for (const response of await running) {
      assert.equal(response.status, 200);
      await response.text();
    }
  }
  assert.deepEqual(calls.slice(activeInputs.length), ['second', 'third']);
});

test('a queue timeout rejects without dispatching upstream', { timeout: 5000 }, async t => {
  const logs = [];
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let calls = 0;
  const { post } = await fixture(t, {
    maxConcurrent: 1,
    queueTimeoutMs: 40,
    log: entry => logs.push(entry),
    fetchImpl: async () => {
      calls++;
      entered.resolve();
      await release.promise;
      return Response.json({});
    },
  });
  const first = post();
  await entered.promise;
  try {
    const stalled = await post();
    assert.equal(stalled.status, 429);
    assert.equal(stalled.headers.get('retry-after'), '2');
    assert.match((await stalled.json()).error.message, /waiting for a local proxy slot/i);
    const logged = logs.find(entry => entry.request_id === stalled.headers.get('x-request-id'));
    assert.equal(logged.error_code, 'proxy_busy');
    assert.ok(logged.queue_wait_ms >= 30);
  } finally {
    release.resolve();
    assert.equal((await first).status, 200);
  }
  assert.equal(calls, 1);
});

test('disconnecting while queued frees the queue slot without dispatching the cancelled request', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const calls = [];
  const { post, server } = await fixture(t, {
    maxConcurrent: 1,
    maxQueued: 1,
    log: entry => {
      if (entry.event === 'request' && entry.abort_reason === 'client_disconnected') disconnected.resolve();
    },
    fetchImpl: async (_, { body }) => {
      const { input } = JSON.parse(body);
      calls.push(input);
      if (input === 'active') {
        entered.resolve();
        await release.promise;
      }
      return Response.json({ input });
    },
  });
  const first = post({ ...payload, input: 'active' });
  await entered.promise;
  const controller = new AbortController();
  const arrival = once(server, 'request');
  const cancelled = assert.rejects(post({ ...payload, input: 'cancelled' }, { signal: controller.signal }), { name: 'AbortError' });
  await arrival;
  controller.abort();
  await cancelled;
  await disconnected.promise;
  const nextArrival = once(server, 'request');
  const next = post({ ...payload, input: 'next' });
  await nextArrival;
  release.resolve();
  assert.equal((await first).status, 200);
  assert.equal((await next).status, 200);
  assert.deepEqual(calls, ['active', 'next']);
});

test('upstream deadline aborts the request and surfaces a timeout', async t => {
  const { post } = await fixture(t, {
    timeoutMs: 40,
    fetchImpl: (_, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('abort')))),
  });
  const r = await post();
  assert.equal(r.status, 504);
  assert.equal((await r.json()).error.code, 'upstream_timeout');
});

test('credential caching deduplicates reads, refreshes explicitly, and redacts helper errors', async () => {
  let count = 0;
  const source = createTokenSource(async () => { count++; return `synthetic-${count}`; });
  assert.deepEqual(await Promise.all([source(), source()]), ['synthetic-1', 'synthetic-1']);
  assert.equal(await source(), 'synthetic-1');
  assert.equal(await source({ refresh: true }), 'synthetic-2');
  assert.equal(count, 2);
  let fail = true;
  const recover = createTokenSource(async () => { if (fail) throw new Error('PRIVATE_CREDENTIAL'); return 'recovered'; });
  await assert.rejects(recover(), error => error.status === 503 && !error.message.includes('PRIVATE_CREDENTIAL'));
  fail = false;
  assert.equal(await recover(), 'recovered');
});

test('credential-helper timeout is not misreported as a missing login or logged with sensitive details', async () => {
  const logs = [];
  const source = githubTokenSource(process.execPath, {
    log: entry => logs.push(entry),
    executeImpl: async () => {
      throw Object.assign(new Error('PRIVATE_CREDENTIAL_DETAIL'), {
        killed: true, stderr: 'PRIVATE_CREDENTIAL_DETAIL', stdout: 'PRIVATE_TOKEN',
      });
    },
  });
  await assert.rejects(source(), error => error.status === 503 &&
    error.code === 'github_auth_timeout' && !error.message.includes('gh auth login'));
  assert.equal(logs[0].reason, 'timeout');
  assert.equal(JSON.stringify(logs).includes('PRIVATE_'), false);
});

test('credential refresh rereads only stored auth and clears inherited app tokens', async () => {
  const previous = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'PRIVATE_TRANSIENT_TOKEN';
  try {
    let reads = 0;
    const source = githubTokenSource(process.execPath, {
      executeImpl: async (_, args, options) => {
        assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com']);
        assert.equal(options.env.GH_TOKEN, undefined);
        assert.equal(options.env.COPILOT_PROXY_LOCAL_TOKEN, undefined);
        return { stdout: `stored-test-token-${++reads}\n` };
      },
    });
    assert.equal(await source(), 'stored-test-token-1');
    assert.equal(await source(), 'stored-test-token-1');
    assert.equal(await source({ refresh: true }), 'stored-test-token-2');
  } finally {
    if (previous === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = previous;
  }
});
