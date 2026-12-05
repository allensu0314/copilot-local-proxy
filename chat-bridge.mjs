import { randomUUID } from 'node:crypto';

const reasoningEffortDescriptions = new Map([
  ['low', 'Fast responses with lighter reasoning'],
  ['medium', 'Balances speed and reasoning depth for everyday tasks'],
  ['high', 'Greater reasoning depth for complex problems'],
  ['xhigh', 'Extra high reasoning depth for complex problems'],
]);

const chatCompletionsModels = new Map([
  ['gemini-4-neon', {
    displayName: 'Gemini 4 Neon',
    description: 'Google Gemini 4 Neon via GitHub Copilot.',
    priority: 5,
    defaultReasoningEffort: 'medium',
    reasoningEfforts: new Set(['low', 'medium', 'high', 'xhigh']),
    defaultContextWindow: 983040,
    defaultMaxContextWindow: 1048576,
    baseInstructions: [
      'You are a coding agent operating in the user workspace. Use the available tools to inspect files, run commands, make minimal accurate edits, and verify your changes before replying.',
      '',
      '# Progress updates',
      'Before calling tools and whenever you move to a new step, find something important, or change approach, include a brief 1-2 sentence progress update in your response text alongside your tool call explaining what you are doing or just found.',
      'Keep progress updates concise and informative; do not repeat unchanged status and do not ask the user questions in progress updates.',
      'When all work is complete, provide a clear, self-contained final answer.',
    ].join('\n'),
  }],
]);

const providerErrorCodes = new Set([
  'timeout', 'request_timeout', 'upstream_timeout', 'server_error', 'internal_error',
  'internal_server_error', 'server_is_overloaded', 'rate_limit_exceeded',
  'context_length_exceeded', 'invalid_prompt', 'content_filter', 'insufficient_quota',
]);

export function isChatCompletionsModel(model) {
  return typeof model === 'string' && chatCompletionsModels.has(model.trim());
}

export function codexCatalogForModels(copilotModels) {
  const available = Array.isArray(copilotModels?.data) ? copilotModels.data : [];
  const models = [];
  for (const item of available) {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    const spec = chatCompletionsModels.get(id);
    if (!spec) continue;
    const upstreamEfforts = Array.isArray(item?.capabilities?.supports?.reasoning_effort)
      ? item.capabilities.supports.reasoning_effort.filter(effort => spec.reasoningEfforts.has(effort))
      : [];
    const efforts = upstreamEfforts.length ? upstreamEfforts : [...spec.reasoningEfforts];
    const defaultEffort = efforts.includes(spec.defaultReasoningEffort) ? spec.defaultReasoningEffort : efforts[0];
    const limits = item?.capabilities?.limits;
    const contextWindow = Number.isInteger(limits?.max_prompt_tokens) && limits.max_prompt_tokens > 0
      ? limits.max_prompt_tokens : spec.defaultContextWindow;
    const maxContextWindow = Number.isInteger(limits?.max_context_window_tokens) && limits.max_context_window_tokens > 0
      ? limits.max_context_window_tokens : spec.defaultMaxContextWindow;
    const supportsVision = Boolean(item?.capabilities?.supports?.vision ?? true);
    models.push({
      slug: id,
      display_name: typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : spec.displayName,
      description: spec.description,
      default_reasoning_level: defaultEffort,
      supported_reasoning_levels: efforts.map(effort => ({
        effort,
        description: reasoningEffortDescriptions.get(effort) || `${effort} reasoning effort`,
      })),
      shell_type: 'unified_exec',
      visibility: 'list',
      supported_in_api: true,
      priority: spec.priority,
      support_verbosity: false,
      truncation_policy: { mode: 'tokens', limit: 10000 },
      experimental_supported_tools: [],
      base_instructions: spec.baseInstructions,
      context_window: contextWindow,
      max_context_window: maxContextWindow,
      effective_context_window_percent: 95,
      input_modalities: supportsVision ? ['text', 'image'] : ['text'],
      supports_reasoning_summaries: true,
      default_reasoning_summary: 'auto',
      supports_parallel_tool_calls: Boolean(item?.capabilities?.supports?.parallel_tool_calls ?? true),
      supports_search_tool: false,
    });
  }
  return { models };
}

function bridgeError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.isProxyError = true;
  return error;
}

function normalizeImageUrl(part) {
  const raw = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
  if (typeof raw !== 'string' || !raw) return null;
  const detail = part.detail ?? (typeof part.image_url === 'object' ? part.image_url?.detail : undefined);
  return {
    type: 'image_url',
    image_url: { url: raw, ...(detail ? { detail } : {}) },
  };
}

function convertContentParts(content, { allowArray = true } = {}) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  const parts = [];
  let hasNonText = false;
  for (const part of content) {
    if (!part || typeof part !== 'object') {
      if (typeof part === 'string') parts.push({ type: 'text', text: part });
      continue;
    }
    if (part.type === 'input_text' || part.type === 'output_text' || part.type === 'text') {
      parts.push({ type: 'text', text: typeof part.text === 'string' ? part.text : '' });
    } else if (part.type === 'refusal') {
      parts.push({ type: 'text', text: typeof part.refusal === 'string' ? part.refusal : '' });
    } else if (part.type === 'input_image' || part.type === 'image_url') {
      const image = normalizeImageUrl(part);
      if (image) {
        hasNonText = true;
        parts.push(image);
      }
    } else if (part.type === 'input_file' && typeof part.file_data === 'string' && part.file_data) {
      hasNonText = true;
      parts.push({ type: 'image_url', image_url: { url: part.file_data } });
    }
  }
  if (!hasNonText || !allowArray) {
    return parts.filter(part => part.type === 'text').map(part => part.text).join('');
  }
  return parts;
}

function extractReasoningText(item) {
  const segments = [];
  if (Array.isArray(item.summary)) {
    for (const part of item.summary) {
      if (typeof part === 'string' && part) segments.push(part);
      else if (part && typeof part.text === 'string' && part.text) segments.push(part.text);
    }
  }
  if (!segments.length && Array.isArray(item.content)) {
    for (const part of item.content) {
      if (part && typeof part.text === 'string' && part.text) segments.push(part.text);
    }
  }
  return segments.join('');
}

function customToolSchema(tool) {
  const description = typeof tool.format?.definition === 'string' && tool.format.definition
    ? `Raw tool input matching format:\n${tool.format.definition}`
    : 'Raw tool input string.';
  return {
    type: 'object',
    properties: {
      input: { type: 'string', description },
    },
    required: ['input'],
    additionalProperties: false,
  };
}

function translateTools(tools) {
  const wireToOriginal = new Map();
  const originalToWire = new Map();
  const usedNames = new Set();
  const translated = [];

  function register(tool, namespace) {
    if (!tool || typeof tool !== 'object') {
      throw bridgeError(400, 'invalid_request', 'Each tool definition must be an object.');
    }
    if (tool.type === 'namespace') {
      if (typeof tool.name !== 'string' || !tool.name || !Array.isArray(tool.tools)) {
        throw bridgeError(400, 'invalid_request', 'Namespace tools require a name and nested tools array.');
      }
      for (const nested of tool.tools) register(nested, tool.name);
      return;
    }
    if (tool.type !== 'function' && tool.type !== 'custom') {
      throw bridgeError(400, 'unsupported_tool', 'Hosted Responses tools are not supported for Chat Completions models.');
    }
    if (typeof tool.name !== 'string' || !tool.name) {
      throw bridgeError(400, 'invalid_request', 'Tool definitions require a name.');
    }
    let wireName = namespace ? `${namespace}__${tool.name}` : tool.name;
    if (usedNames.has(wireName)) {
      let suffix = 2;
      while (usedNames.has(`${wireName}_${suffix}`)) suffix++;
      wireName = `${wireName}_${suffix}`;
    }
    usedNames.add(wireName);
    const key = namespace ? `${namespace}\0${tool.name}` : tool.name;
    originalToWire.set(key, wireName);
    wireToOriginal.set(wireName, {
      type: tool.type,
      name: tool.name,
      ...(namespace ? { namespace } : {}),
    });

    if (tool.type === 'function') {
      translated.push({
        type: 'function',
        function: {
          name: wireName,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
          ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
        },
      });
    } else {
      translated.push({
        type: 'function',
        function: {
          name: wireName,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          parameters: customToolSchema(tool),
        },
      });
    }
  }

  if (Array.isArray(tools)) {
    for (const tool of tools) register(tool, undefined);
  }
  return { translated, toolMap: { wireToOriginal, originalToWire } };
}

function translateToolChoice(choice, toolMap) {
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === 'string') return choice;
  if (typeof choice !== 'object') return undefined;
  if ((choice.type === 'function' || choice.type === 'custom') && typeof choice.name === 'string') {
    const key = choice.namespace ? `${choice.namespace}\0${choice.name}` : choice.name;
    const wireName = toolMap.originalToWire.get(key) || (choice.namespace ? `${choice.namespace}__${choice.name}` : choice.name);
    return { type: 'function', function: { name: wireName } };
  }
  if (choice.type === 'allowed_tools') {
    if (choice.mode === 'none' || choice.mode === 'required' || choice.mode === 'auto') return choice.mode;
    return 'auto';
  }
  return undefined;
}

function mapReasoningEffort(effort, spec) {
  if (typeof effort !== 'string' || !effort) return undefined;
  if (spec.reasoningEfforts.has(effort)) return effort;
  if (effort === 'none') return undefined;
  if (effort === 'minimal') return 'low';
  if (effort === 'max' || effort === 'ultra') return 'xhigh';
  return effort;
}

function translateResponseFormat(text) {
  const format = text?.format;
  if (!format || typeof format !== 'object' || format.type === 'text') return undefined;
  if (format.type === 'json_object') return { type: 'json_object' };
  if (format.type === 'json_schema' && format.schema) {
    return {
      type: 'json_schema',
      json_schema: {
        name: format.name || 'response',
        schema: format.schema,
        ...(format.strict !== undefined ? { strict: format.strict } : {}),
        ...(format.description !== undefined ? { description: format.description } : {}),
      },
    };
  }
  return undefined;
}

const defaultMaxChatPayloadBytes = 4_500_000;
const omittedImagePlaceholder = {
  type: 'text',
  text: '[Earlier image omitted to stay within Copilot request size limit]',
};

function pruneOldImagesIfNeeded(payload, maxPayloadBytes) {
  if (!Number.isFinite(maxPayloadBytes) || maxPayloadBytes <= 0) return;
  const imageRefs = [];
  for (const msg of payload.messages) {
    if (!Array.isArray(msg.content)) continue;
    for (let i = 0; i < msg.content.length; i++) {
      if (msg.content[i]?.type === 'image_url') {
        imageRefs.push({ content: msg.content, index: i });
      }
    }
  }
  if (!imageRefs.length) return;
  let size = Buffer.byteLength(JSON.stringify(payload));
  if (size <= maxPayloadBytes) return;
  const placeholderBytes = Buffer.byteLength(JSON.stringify(omittedImagePlaceholder));
  for (const ref of imageRefs) {
    if (size <= maxPayloadBytes) break;
    const removedBytes = Buffer.byteLength(JSON.stringify(ref.content[ref.index]));
    ref.content[ref.index] = omittedImagePlaceholder;
    size -= removedBytes - placeholderBytes;
  }
}

export function toChatCompletionsRequest(body, { maxPayloadBytes = defaultMaxChatPayloadBytes } = {}) {
  const model = body.model.trim();
  const spec = chatCompletionsModels.get(model);
  if (!spec) throw bridgeError(400, 'unsupported_model', 'The requested model is not configured for Chat Completions bridging.');
  if (body.previous_response_id !== undefined || body.conversation !== undefined) {
    throw bridgeError(400, 'unsupported_parameter',
      'Stateful Responses parameters (previous_response_id, conversation) are not supported for Chat Completions models.');
  }
  if (body.background === true) {
    throw bridgeError(400, 'unsupported_parameter', 'Background Responses execution is not supported for Chat Completions models.');
  }

  const { translated: tools, toolMap } = translateTools(body.tools);
  const messages = [];

  if (typeof body.instructions === 'string' && body.instructions.length > 0) {
    messages.push({ role: 'developer', content: body.instructions });
  }

  let pendingReasoningText = '';
  let pendingReasoningOpaque;
  let pendingToolCallIds = new Set();
  let pendingToolImages = [];
  let deferredPostToolMessages = [];

  const consumePendingReasoning = target => {
    if (pendingReasoningText && !target.reasoning_text) target.reasoning_text = pendingReasoningText;
    if (pendingReasoningOpaque && !target.reasoning_opaque) target.reasoning_opaque = pendingReasoningOpaque;
    pendingReasoningText = '';
    pendingReasoningOpaque = undefined;
  };
  const clearPendingReasoning = () => {
    pendingReasoningText = '';
    pendingReasoningOpaque = undefined;
  };
  const flushPostToolQueue = () => {
    pendingToolCallIds.clear();
    if (pendingToolImages.length) {
      messages.push({ role: 'user', content: pendingToolImages });
      pendingToolImages = [];
    }
    if (deferredPostToolMessages.length) {
      messages.push(...deferredPostToolMessages);
      deferredPostToolMessages = [];
    }
  };

  if (typeof body.input === 'string') {
    messages.push({ role: 'user', content: body.input });
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'reasoning') {
        const text = extractReasoningText(item);
        const opaque = typeof item.encrypted_content === 'string' && item.encrypted_content ? item.encrypted_content : undefined;
        const prev = messages.at(-1);
        // Gemini often sends reasoning_opaque on the final chunk after assistant output.
        if (prev?.role === 'assistant' && opaque && !prev.reasoning_opaque && !text) {
          prev.reasoning_opaque = opaque;
        } else {
          if (text) pendingReasoningText += text;
          if (opaque) pendingReasoningOpaque = opaque;
        }
        continue;
      }

      if (item.type === 'function_call' || item.type === 'custom_tool_call') {
        const key = item.namespace ? `${item.namespace}\0${item.name}` : item.name;
        const wireName = toolMap.originalToWire.get(key) || (item.namespace ? `${item.namespace}__${item.name}` : item.name);
        const rawArgs = item.type === 'custom_tool_call'
          ? JSON.stringify({ input: typeof item.input === 'string' ? item.input : String(item.input ?? '') })
          : typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {});
        const call = {
          id: item.call_id || item.id || `call_${randomUUID()}`,
          type: 'function',
          function: { name: wireName, arguments: rawArgs },
        };
        const prev = messages.at(-1);
        if (prev?.role === 'assistant') {
          if (prev.content === '') prev.content = null;
          prev.tool_calls = [...(prev.tool_calls || []), call];
          consumePendingReasoning(prev);
        } else {
          flushPostToolQueue();
          const msg = { role: 'assistant', content: null, tool_calls: [call] };
          consumePendingReasoning(msg);
          messages.push(msg);
        }
        pendingToolCallIds.add(call.id);
        continue;
      }

      if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
        clearPendingReasoning();
        let content;
        if (Array.isArray(item.output)) {
          const converted = convertContentParts(item.output, { allowArray: true });
          if (Array.isArray(converted)) {
            const textParts = [];
            const imageParts = [];
            for (const part of converted) {
              if (part.type === 'text') textParts.push(part.text);
              else imageParts.push(part);
            }
            if (imageParts.length > 0) {
              // Copilot rejects large image payloads inside role:"tool" messages; carry them in a follow-up user message.
              const label = item.call_id ? `Image output from tool call ${item.call_id}:` : 'Image output from tool call:';
              pendingToolImages.push({ type: 'text', text: label }, ...imageParts);
              content = textParts.join('') || 'Image output attached in the following user message.';
            } else {
              content = textParts.join('');
            }
          } else {
            content = converted;
          }
        } else {
          content = typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '');
        }
        messages.push({
          role: 'tool',
          tool_call_id: item.call_id,
          content,
        });
        pendingToolCallIds.delete(item.call_id);
        if (pendingToolCallIds.size === 0) {
          flushPostToolQueue();
        }
        continue;
      }

      if (item.type === 'message' || typeof item.role === 'string') {
        const role = item.role;
        if (!['system', 'developer', 'user', 'assistant'].includes(role)) continue;
        const content = convertContentParts(item.content, { allowArray: role === 'user' });
        if (role === 'assistant') {
          flushPostToolQueue();
          const msg = { role: 'assistant', content };
          consumePendingReasoning(msg);
          messages.push(msg);
        } else if (pendingToolCallIds.size > 0) {
          // Keep role:"tool" replies contiguous for parallel tool calls (e.g. interleaved Codex image resize notices).
          clearPendingReasoning();
          deferredPostToolMessages.push({ role, content });
        } else {
          clearPendingReasoning();
          flushPostToolQueue();
          messages.push({ role, content });
        }
      }
    }
    flushPostToolQueue();
  }

  const payload = {
    model,
    messages,
    stream: Boolean(body.stream),
  };
  if (payload.stream) payload.stream_options = { include_usage: true };
  if (tools.length > 0) {
    payload.tools = tools;
    const toolChoice = translateToolChoice(body.tool_choice, toolMap);
    if (toolChoice !== undefined) payload.tool_choice = toolChoice;
    if (typeof body.parallel_tool_calls === 'boolean') payload.parallel_tool_calls = body.parallel_tool_calls;
  }
  const effort = mapReasoningEffort(body.reasoning?.effort, spec);
  if (effort !== undefined) payload.reasoning_effort = effort;
  if (typeof body.max_output_tokens === 'number') payload.max_completion_tokens = body.max_output_tokens;
  if (typeof body.temperature === 'number') payload.temperature = body.temperature;
  if (typeof body.top_p === 'number') payload.top_p = body.top_p;
  if (body.stop !== undefined) payload.stop = body.stop;
  const responseFormat = translateResponseFormat(body.text);
  if (responseFormat) payload.response_format = responseFormat;

  pruneOldImagesIfNeeded(payload, maxPayloadBytes);

  return { payload, toolMap };
}

function mapUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const input_tokens = usage.prompt_tokens ?? 0;
  const output_tokens = usage.completion_tokens ?? 0;
  const total_tokens = usage.total_tokens ?? (input_tokens + output_tokens);
  const cached_tokens = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const reasoning_tokens = usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens ?? 0;
  return {
    input_tokens,
    input_tokens_details: { cached_tokens },
    output_tokens,
    output_tokens_details: { reasoning_tokens },
    total_tokens,
  };
}

function resolveToolCall(wireName, rawArgs, toolMap) {
  const original = toolMap?.wireToOriginal?.get(wireName) || { type: 'function', name: wireName };
  if (original.type === 'custom') {
    let input = rawArgs || '';
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed.input === 'string') input = parsed.input;
    } catch { /* Preserve raw string when arguments are not JSON. */ }
    return { type: 'custom_tool_call', name: original.name, namespace: original.namespace, input };
  }
  return {
    type: 'function_call',
    name: original.name,
    namespace: original.namespace,
    arguments: rawArgs || '{}',
  };
}

function responseStatus(finishReason) {
  if (finishReason === 'length') return { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } };
  if (finishReason === 'content_filter') return { status: 'incomplete', incomplete_details: { reason: 'content_filter' } };
  return { status: 'completed', incomplete_details: null };
}

function formatResponseId(id) {
  if (typeof id === 'string' && id) return id.startsWith('resp_') ? id : `resp_${id}`;
  return `resp_${randomUUID()}`;
}

export function chatCompletionToResponse(completion, { model, toolMap } = {}) {
  const choice = completion?.choices?.[0];
  const message = choice?.message || {};
  const output = [];

  const reasoningText = typeof message.reasoning_text === 'string' ? message.reasoning_text
    : typeof message.reasoning_content === 'string' ? message.reasoning_content : '';
  const reasoningOpaque = typeof message.reasoning_opaque === 'string' && message.reasoning_opaque
    ? message.reasoning_opaque : undefined;

  if (reasoningText || reasoningOpaque) {
    output.push({
      id: `rs_${randomUUID()}`,
      type: 'reasoning',
      summary: reasoningText ? [{ type: 'summary_text', text: reasoningText }] : [],
      ...(reasoningOpaque ? { encrypted_content: reasoningOpaque } : {}),
    });
  }

  const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
  if (typeof message.content === 'string' && message.content.length > 0) {
    output.push({
      id: `msg_${randomUUID()}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      phase: hasToolCalls ? 'commentary' : 'final_answer',
      content: [{ type: 'output_text', text: message.content, annotations: [] }],
    });
  }

  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      const resolved = resolveToolCall(call.function?.name || '', call.function?.arguments || '', toolMap);
      const item = {
        id: `fc_${randomUUID()}`,
        type: resolved.type,
        status: 'completed',
        call_id: call.id || `call_${randomUUID()}`,
        name: resolved.name,
        ...(resolved.namespace ? { namespace: resolved.namespace } : {}),
        ...(resolved.type === 'custom_tool_call' ? { input: resolved.input } : { arguments: resolved.arguments }),
      };
      output.push(item);
    }
  }

  const { status, incomplete_details } = responseStatus(choice?.finish_reason);
  const usage = mapUsage(completion?.usage);
  return {
    id: formatResponseId(completion?.id),
    object: 'response',
    created_at: typeof completion?.created === 'number' ? completion.created : Math.floor(Date.now() / 1000),
    status,
    incomplete_details,
    model: completion?.model || model,
    output,
    ...(usage ? { usage } : {}),
  };
}

export function chatCompletionsToResponsesStream(upstreamBody, { model, toolMap, maxEventBytes = 16 * 1024 * 1024 } = {}) {
  const encoder = new TextEncoder();
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();

  let buffer = '';
  let scan = 0;
  let lineStart = 0;
  let ended = false;
  let finished = false;
  let released = false;

  const release = async () => {
    if (released) return;
    released = true;
    await reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch { /* Already released. */ }
  };

  let responseId = `resp_${randomUUID()}`;
  let createdAt = Math.floor(Date.now() / 1000);
  let resolvedModel = model;
  let started = false;
  let nextOutputIndex = 0;
  const outputItems = [];
  let activeReasoning = null;
  let activeMessage = null;
  let trailingReasoningOpaque = '';
  const toolCalls = new Map();
  let finishReason = null;
  let usage = null;

  const emit = (controller, event) => {
    controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
  };

  const ensureStarted = controller => {
    if (started) return;
    started = true;
    const base = {
      id: responseId,
      object: 'response',
      created_at: createdAt,
      status: 'in_progress',
      model: resolvedModel,
      output: [],
    };
    emit(controller, { type: 'response.created', response: base });
    emit(controller, { type: 'response.in_progress', response: base });
  };

  const closeReasoningSummaryPart = (controller, item) => {
    if (!item.summaryPartOpen) return;
    item.summaryPartOpen = false;
    const summaryIndex = item.summaryParts.length - 1;
    const text = item.summaryParts[summaryIndex] || '';
    emit(controller, {
      type: 'response.reasoning_summary_text.done',
      item_id: item.id,
      output_index: item.outputIndex,
      summary_index: summaryIndex,
      text,
    });
    emit(controller, {
      type: 'response.reasoning_summary_part.done',
      item_id: item.id,
      output_index: item.outputIndex,
      summary_index: summaryIndex,
      part: { type: 'summary_text', text },
    });
  };

  const openReasoningSummaryPart = (controller, item) => {
    const summaryIndex = item.summaryParts.length;
    item.summaryParts.push('');
    item.summaryPartOpen = true;
    emit(controller, {
      type: 'response.reasoning_summary_part.added',
      item_id: item.id,
      output_index: item.outputIndex,
      summary_index: summaryIndex,
      part: { type: 'summary_text', text: '' },
    });
    return summaryIndex;
  };

  const closeReasoning = controller => {
    if (!activeReasoning) return;
    const item = activeReasoning;
    activeReasoning = null;
    closeReasoningSummaryPart(controller, item);
    const doneItem = {
      id: item.id,
      type: 'reasoning',
      summary: item.summaryParts.filter(Boolean).map(text => ({ type: 'summary_text', text })),
      ...(item.encryptedContent ? { encrypted_content: item.encryptedContent } : {}),
    };
    outputItems.push(doneItem);
    emit(controller, { type: 'response.output_item.done', output_index: item.outputIndex, item: doneItem });
  };

  const closeMessage = (controller, phase) => {
    if (!activeMessage) return;
    const item = activeMessage;
    activeMessage = null;
    emit(controller, {
      type: 'response.output_text.done',
      item_id: item.id,
      output_index: item.outputIndex,
      content_index: 0,
      text: item.text,
    });
    emit(controller, {
      type: 'response.content_part.done',
      item_id: item.id,
      output_index: item.outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: item.text, annotations: [] },
    });
    const doneItem = {
      id: item.id,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      ...(phase ? { phase } : {}),
      content: [{ type: 'output_text', text: item.text, annotations: [] }],
    };
    outputItems.push(doneItem);
    emit(controller, { type: 'response.output_item.done', output_index: item.outputIndex, item: doneItem });
  };

  const closeToolCalls = controller => {
    const entries = [...toolCalls.entries()].sort(([a], [b]) => a - b);
    toolCalls.clear();
    for (const [, entry] of entries) {
      const resolved = resolveToolCall(entry.wireName, entry.arguments, toolMap);
      if (resolved.type === 'custom_tool_call') {
        const outputIndex = entry.outputIndex ?? nextOutputIndex++;
        const addedItem = {
          id: entry.id,
          type: 'custom_tool_call',
          status: 'in_progress',
          call_id: entry.callId,
          name: resolved.name,
          ...(resolved.namespace ? { namespace: resolved.namespace } : {}),
          input: '',
        };
        emit(controller, { type: 'response.output_item.added', output_index: outputIndex, item: addedItem });
        emit(controller, {
          type: 'response.custom_tool_call_input.done',
          item_id: entry.id,
          output_index: outputIndex,
          input: resolved.input,
        });
        const doneItem = { ...addedItem, status: 'completed', input: resolved.input };
        outputItems.push(doneItem);
        emit(controller, { type: 'response.output_item.done', output_index: outputIndex, item: doneItem });
      } else {
        if (!entry.opened) {
          entry.outputIndex = nextOutputIndex++;
          entry.opened = true;
          emit(controller, {
            type: 'response.output_item.added',
            output_index: entry.outputIndex,
            item: {
              id: entry.id,
              type: 'function_call',
              status: 'in_progress',
              call_id: entry.callId,
              name: resolved.name,
              ...(resolved.namespace ? { namespace: resolved.namespace } : {}),
              arguments: '',
            },
          });
        }
        emit(controller, {
          type: 'response.function_call_arguments.done',
          item_id: entry.id,
          output_index: entry.outputIndex,
          arguments: resolved.arguments,
        });
        const doneItem = {
          id: entry.id,
          type: 'function_call',
          status: 'completed',
          call_id: entry.callId,
          name: resolved.name,
          ...(resolved.namespace ? { namespace: resolved.namespace } : {}),
          arguments: resolved.arguments,
        };
        outputItems.push(doneItem);
        emit(controller, { type: 'response.output_item.done', output_index: entry.outputIndex, item: doneItem });
      }
    }
  };

  const finalize = controller => {
    if (finished) return;
    finished = true;
    const hasToolCalls = toolCalls.size > 0 || finishReason === 'tool_calls';
    closeReasoning(controller);
    closeMessage(controller, hasToolCalls ? 'commentary' : 'final_answer');
    closeToolCalls(controller);
    if (trailingReasoningOpaque) {
      const outputIndex = nextOutputIndex++;
      const id = `rs_${randomUUID()}`;
      const doneItem = { id, type: 'reasoning', summary: [], encrypted_content: trailingReasoningOpaque };
      trailingReasoningOpaque = '';
      emit(controller, { type: 'response.output_item.added', output_index: outputIndex, item: { id, type: 'reasoning', summary: [] } });
      outputItems.push(doneItem);
      emit(controller, { type: 'response.output_item.done', output_index: outputIndex, item: doneItem });
    }
    if (!finishReason) {
      // Upstream ended before finish_reason; let server.mjs report upstream_stream_incomplete.
      controller.close();
      return;
    }
    const { status, incomplete_details } = responseStatus(finishReason);
    const mappedUsage = mapUsage(usage);
    const response = {
      id: responseId,
      object: 'response',
      created_at: createdAt,
      status,
      incomplete_details,
      model: resolvedModel,
      output: outputItems,
      ...(mappedUsage ? { usage: mappedUsage } : {}),
    };
    emit(controller, {
      type: status === 'incomplete' ? 'response.incomplete' : 'response.completed',
      response,
    });
    controller.close();
  };

  const handleFrame = (controller, frame) => {
    const lines = frame.split(/\r\n|\r|\n/);
    const data = lines
      .filter(line => line === 'data' || line.startsWith('data:'))
      .map(line => line === 'data' ? '' : line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) return false;
    if (data === '[DONE]') {
      finalize(controller);
      return true;
    }
    let chunk;
    try { chunk = JSON.parse(data); } catch {
      throw bridgeError(502, 'upstream_stream_error', 'Copilot returned malformed Chat Completions stream data.');
    }
    if (chunk?.error || chunk?.type === 'error' || lines.some(line => /^event: ?error$/.test(line))) {
      const rawCode = chunk?.error?.code ?? chunk?.code;
      const code = providerErrorCodes.has(rawCode) ? rawCode : 'unknown';
      emit(controller, { type: 'error', error: { code } });
      finished = true;
      controller.close();
      return true;
    }
    if (!started) {
      if (chunk.id) responseId = formatResponseId(chunk.id);
      if (typeof chunk.created === 'number') createdAt = chunk.created;
      if (typeof chunk.model === 'string' && chunk.model) resolvedModel = chunk.model;
      ensureStarted(controller);
    }
    if (chunk.usage && (
      chunk.usage.total_tokens > 0 || chunk.usage.prompt_tokens > 0 ||
      chunk.usage.completion_tokens > 0 || !usage
    )) {
      usage = chunk.usage;
    }
    const choice = chunk.choices?.[0];
    if (!choice) return false;
    const delta = choice.delta || {};

    const reasoningText = typeof delta.reasoning_text === 'string' ? delta.reasoning_text
      : typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
    if (reasoningText) {
      closeMessage(controller, 'commentary');
      if (!activeReasoning) {
        activeReasoning = {
          id: `rs_${randomUUID()}`,
          outputIndex: nextOutputIndex++,
          summaryParts: [],
          summaryPartOpen: false,
          encryptedContent: undefined,
        };
        emit(controller, {
          type: 'response.output_item.added',
          output_index: activeReasoning.outputIndex,
          item: { id: activeReasoning.id, type: 'reasoning', summary: [] },
        });
      }
      const currentText = activeReasoning.summaryParts.at(-1) || '';
      if (!activeReasoning.summaryPartOpen) {
        openReasoningSummaryPart(controller, activeReasoning);
      } else if (currentText && /^\s*\*\*[^\n*]+\*\*/.test(reasoningText)) {
        closeReasoningSummaryPart(controller, activeReasoning);
        openReasoningSummaryPart(controller, activeReasoning);
      }
      const summaryIndex = activeReasoning.summaryParts.length - 1;
      activeReasoning.summaryParts[summaryIndex] += reasoningText;
      emit(controller, {
        type: 'response.reasoning_summary_text.delta',
        item_id: activeReasoning.id,
        output_index: activeReasoning.outputIndex,
        summary_index: summaryIndex,
        delta: reasoningText,
      });
    }

    if (typeof delta.reasoning_opaque === 'string' && delta.reasoning_opaque) {
      if (activeReasoning) {
        activeReasoning.encryptedContent = (activeReasoning.encryptedContent || '') + delta.reasoning_opaque;
      } else if (!activeMessage && toolCalls.size === 0) {
        activeReasoning = {
          id: `rs_${randomUUID()}`,
          outputIndex: nextOutputIndex++,
          summaryParts: [],
          summaryPartOpen: false,
          encryptedContent: delta.reasoning_opaque,
        };
        emit(controller, {
          type: 'response.output_item.added',
          output_index: activeReasoning.outputIndex,
          item: { id: activeReasoning.id, type: 'reasoning', summary: [] },
        });
      } else {
        trailingReasoningOpaque += delta.reasoning_opaque;
      }
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      closeReasoning(controller);
      if (!activeMessage) {
        activeMessage = {
          id: `msg_${randomUUID()}`,
          outputIndex: nextOutputIndex++,
          text: '',
        };
        emit(controller, {
          type: 'response.output_item.added',
          output_index: activeMessage.outputIndex,
          item: { id: activeMessage.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
        });
        emit(controller, {
          type: 'response.content_part.added',
          item_id: activeMessage.id,
          output_index: activeMessage.outputIndex,
          content_index: 0,
          part: { type: 'output_text', text: '', annotations: [] },
        });
      }
      activeMessage.text += delta.content;
      emit(controller, {
        type: 'response.output_text.delta',
        item_id: activeMessage.id,
        output_index: activeMessage.outputIndex,
        content_index: 0,
        delta: delta.content,
      });
    }

    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      closeReasoning(controller);
      closeMessage(controller, 'commentary');
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        let entry = toolCalls.get(idx);
        if (!entry) {
          entry = {
            id: `fc_${randomUUID()}`,
            callId: tc.id || `call_${randomUUID()}`,
            wireName: '',
            arguments: '',
            outputIndex: undefined,
            opened: false,
          };
          toolCalls.set(idx, entry);
        }
        if (tc.id) entry.callId = tc.id;
        if (typeof tc.function?.name === 'string' && tc.function.name) entry.wireName += tc.function.name;
        const original = entry.wireName ? (toolMap?.wireToOriginal?.get(entry.wireName) || { type: 'function', name: entry.wireName }) : null;
        if (original?.type === 'function' && !entry.opened) {
          entry.outputIndex = nextOutputIndex++;
          entry.opened = true;
          emit(controller, {
            type: 'response.output_item.added',
            output_index: entry.outputIndex,
            item: {
              id: entry.id,
              type: 'function_call',
              status: 'in_progress',
              call_id: entry.callId,
              name: original.name,
              ...(original.namespace ? { namespace: original.namespace } : {}),
              arguments: '',
            },
          });
        }
        if (typeof tc.function?.arguments === 'string' && tc.function.arguments) {
          entry.arguments += tc.function.arguments;
          if (original?.type === 'function' && entry.opened) {
            emit(controller, {
              type: 'response.function_call_arguments.delta',
              item_id: entry.id,
              output_index: entry.outputIndex,
              delta: tc.function.arguments,
            });
          }
        }
      }
    }

    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
    return false;
  };

  return new ReadableStream({
    async pull(controller) {
      try {
        while (!finished) {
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
            if (Buffer.byteLength(frame) > maxEventBytes) {
              throw bridgeError(502, 'upstream_event_too_large', 'Copilot returned an oversized stream event.');
            }
            if (handleFrame(controller, frame)) {
              await release();
              return;
            }
            if (controller.desiredSize !== null && controller.desiredSize <= 0) return;
          }
          if (Buffer.byteLength(buffer) > maxEventBytes) {
            throw bridgeError(502, 'upstream_event_too_large', 'Copilot returned an oversized stream event.');
          }
          if (ended) {
            if (buffer.trim()) {
              if (handleFrame(controller, buffer)) {
                await release();
                return;
              }
            }
            finalize(controller);
            await release();
            return;
          }
          const next = await reader.read();
          ended = next.done;
          buffer += ended ? decoder.decode() : decoder.decode(next.value, { stream: true });
        }
      } catch (error) {
        await release();
        controller.error(error);
      }
    },
    async cancel() {
      finished = true;
      await release();
    },
  });
}
