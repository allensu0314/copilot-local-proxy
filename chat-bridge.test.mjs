import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxy } from './server.mjs';
import {
  isChatCompletionsModel,
  toChatCompletionsRequest,
  chatCompletionToResponse,
  codexCatalogForModels,
} from './chat-bridge.mjs';
import { providerConfiguration } from './manage.mjs';

const execute = promisify(execFile);
const localToken = 'synthetic-gemini-bridge-test-key-not-real';
const headers = { authorization: `Bearer ${localToken}`, 'content-type': 'application/json' };
const chatSse = chunk => `data: ${JSON.stringify(chunk)}\n\n`;

function parseSse(text) {
  return text.split(/\r?\n\r?\n/).filter(Boolean).map(block => {
    const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
    return data ? JSON.parse(data) : null;
  }).filter(Boolean);
}

async function fixture(t, options = {}) {
  const server = createProxy({
    localToken,
    getProviderToken: async () => 'synthetic-upstream-token',
    connectionRetryDelaysMs: [1, 2, 4],
    ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, path = '/v1/responses') => fetch(`${base}${path}`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  return { base, post, server };
}

test('identifies gemini-4-neon as a Chat Completions bridged model while leaving native models untouched', () => {
  assert.equal(isChatCompletionsModel('gemini-4-neon'), true);
  assert.equal(isChatCompletionsModel(' gemini-4-neon '), true);
  assert.equal(isChatCompletionsModel('gpt-6.1-sol'), false);
  assert.equal(isChatCompletionsModel('gpt-6.2-sol'), false);
});

test('translates Responses request fields, tools, reasoning effort, images, and multi-turn reasoning_opaque', () => {
  const { payload, toolMap } = toChatCompletionsRequest({
    model: 'gemini-4-neon',
    stream: true,
    store: false,
    instructions: 'System directive.',
    max_output_tokens: 2048,
    temperature: 0.2,
    parallel_tool_calls: true,
    reasoning: { effort: 'max', summary: 'auto' },
    text: {
      format: {
        type: 'json_schema',
        name: 'answer',
        strict: true,
        schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      },
    },
    tools: [
      { type: 'function', name: 'exec_command', description: 'Run cmd', parameters: { type: 'object' } },
      {
        type: 'namespace',
        name: 'multi_agent_v1',
        tools: [{ type: 'function', name: 'wait_agent', description: 'Wait', parameters: { type: 'object' } }],
      },
      { type: 'custom', name: 'apply_patch', description: 'Patch files', format: { type: 'grammar', definition: 'patch' } },
    ],
    tool_choice: { type: 'function', namespace: 'multi_agent_v1', name: 'wait_agent' },
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Dev rule.' }] },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Inspect this.' },
          { type: 'input_image', image_url: 'data:image/png;base64,AA==', detail: 'high' },
        ],
      },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'First thought.' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking.' }] },
      { type: 'reasoning', summary: [], encrypted_content: 'SIG_TEXT_TURN' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Now run tools.' }] },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Calling tools.' }], encrypted_content: 'SIG_TOOL_TURN' },
      { type: 'function_call', call_id: 'c1', namespace: 'multi_agent_v1', name: 'wait_agent', arguments: '{"targets":["a"]}' },
      { type: 'custom_tool_call', call_id: 'c2', name: 'apply_patch', input: '*** Begin Patch' },
      {
        type: 'function_call_output',
        call_id: 'c1',
        output: [
          { type: 'input_text', text: 'done' },
          { type: 'input_image', image_url: 'data:image/png;base64,BB==' },
        ],
      },
      { type: 'custom_tool_call_output', call_id: 'c2', output: 'patched' },
    ],
  });

  assert.equal(payload.model, 'gemini-4-neon');
  assert.equal(payload.stream, true);
  assert.deepEqual(payload.stream_options, { include_usage: true });
  assert.equal(payload.reasoning_effort, 'xhigh');
  assert.equal(payload.max_completion_tokens, 2048);
  assert.equal(payload.temperature, 0.2);
  assert.equal(payload.parallel_tool_calls, true);
  assert.deepEqual(payload.tool_choice, { type: 'function', function: { name: 'multi_agent_v1__wait_agent' } });
  assert.equal(payload.response_format.type, 'json_schema');
  assert.equal(payload.tools.length, 3);
  assert.deepEqual(payload.tools.map(t => t.function.name), ['exec_command', 'multi_agent_v1__wait_agent', 'apply_patch']);
  assert.deepEqual(toolMap.wireToOriginal.get('multi_agent_v1__wait_agent'), {
    type: 'function', name: 'wait_agent', namespace: 'multi_agent_v1',
  });
  assert.deepEqual(toolMap.wireToOriginal.get('apply_patch'), { type: 'custom', name: 'apply_patch' });

  assert.equal(payload.messages[0].role, 'developer');
  assert.equal(payload.messages[0].content, 'System directive.');
  assert.equal(payload.messages[1].role, 'developer');
  assert.equal(payload.messages[1].content, 'Dev rule.');
  assert.deepEqual(payload.messages[2], {
    role: 'user',
    content: [
      { type: 'text', text: 'Inspect this.' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==', detail: 'high' } },
    ],
  });
  // Assistant text message gets both preceding reasoning_text and trailing reasoning_opaque.
  assert.deepEqual(payload.messages[3], {
    role: 'assistant',
    content: 'Checking.',
    reasoning_text: 'First thought.',
    reasoning_opaque: 'SIG_TEXT_TURN',
  });
  // Coalesced parallel tool calls preserve namespace mapping, custom tool wrapper, and reasoning_opaque.
  assert.deepEqual(payload.messages[5], {
    role: 'assistant',
    content: null,
    reasoning_text: 'Calling tools.',
    reasoning_opaque: 'SIG_TOOL_TURN',
    tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'multi_agent_v1__wait_agent', arguments: '{"targets":["a"]}' } },
      { id: 'c2', type: 'function', function: { name: 'apply_patch', arguments: '{"input":"*** Begin Patch"}' } },
    ],
  });
  assert.deepEqual(payload.messages[6], {
    role: 'tool',
    tool_call_id: 'c1',
    content: 'done',
  });
  assert.deepEqual(payload.messages[7], { role: 'tool', tool_call_id: 'c2', content: 'patched' });
  assert.deepEqual(payload.messages[8], {
    role: 'user',
    content: [
      { type: 'text', text: 'Image output from tool call c1:' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,BB==' } },
    ],
  });

  // Image-only tool output emits a placeholder tool string and flushes before subsequent assistant/user turns.
  const imageOnly = toChatCompletionsRequest({
    model: 'gemini-4-neon',
    input: [
      { type: 'function_call', call_id: 'c_img', name: 'view_image', arguments: '{"path":"shot.png"}' },
      { type: 'function_call_output', call_id: 'c_img', output: [{ type: 'input_image', image_url: 'data:image/png;base64,CC==', detail: 'high' }] },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Saw screenshot.' }], encrypted_content: 'SIG_AFTER_IMG' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Looks good.' }] },
    ],
  }).payload;
  assert.deepEqual(imageOnly.messages, [
    { role: 'assistant', content: null, tool_calls: [{ id: 'c_img', type: 'function', function: { name: 'view_image', arguments: '{"path":"shot.png"}' } }] },
    { role: 'tool', tool_call_id: 'c_img', content: 'Image output attached in the following user message.' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Image output from tool call c_img:' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,CC==', detail: 'high' } },
      ],
    },
    { role: 'assistant', content: 'Looks good.', reasoning_text: 'Saw screenshot.', reasoning_opaque: 'SIG_AFTER_IMG' },
  ]);

  // Verify remaining effort mappings.
  assert.equal(toChatCompletionsRequest({ model: 'gemini-4-neon', input: 'hi', reasoning: { effort: 'minimal' } }).payload.reasoning_effort, 'low');
  assert.equal(toChatCompletionsRequest({ model: 'gemini-4-neon', input: 'hi', reasoning: { effort: 'none' } }).payload.reasoning_effort, undefined);
  assert.equal(toChatCompletionsRequest({ model: 'gemini-4-neon', input: 'hi', reasoning: { effort: 'ultra' } }).payload.reasoning_effort, 'xhigh');
});

test('prunes oldest inline images when Chat Completions payload exceeds maxPayloadBytes', () => {
  const bigA = 'data:image/png;base64,' + 'A'.repeat(2000);
  const bigB = 'data:image/png;base64,' + 'B'.repeat(2000);
  const bigC = 'data:image/png;base64,' + 'C'.repeat(2000);
  const { payload } = toChatCompletionsRequest({
    model: 'gemini-4-neon',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first' }, { type: 'input_image', image_url: bigA }] },
      { type: 'function_call', call_id: 'c1', name: 'view_image', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: bigB }] },
      { type: 'function_call', call_id: 'c2', name: 'view_image', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c2', output: [{ type: 'input_image', image_url: bigC }] },
    ],
  }, { maxPayloadBytes: 3500 });

  assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 3500);
  // Oldest two images are replaced with placeholders; newest image is preserved.
  assert.equal(payload.messages[0].content[1].type, 'text');
  assert.match(payload.messages[0].content[1].text, /Earlier image omitted/);
  assert.equal(payload.messages[3].content[1].type, 'text');
  assert.match(payload.messages[3].content[1].text, /Earlier image omitted/);
  assert.deepEqual(payload.messages[6].content[1], { type: 'image_url', image_url: { url: bigC } });
});

test('keeps parallel tool outputs contiguous when developer notices are interleaved', () => {
  const { payload } = toChatCompletionsRequest({
    model: 'gemini-4-neon',
    input: [
      { type: 'function_call', call_id: 'c1', name: 'view_image', arguments: '{"path":"a.png"}' },
      { type: 'function_call', call_id: 'c2', name: 'view_image', arguments: '{"path":"b.png"}' },
      { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'resized a.png' }] },
      { type: 'function_call_output', call_id: 'c2', output: [{ type: 'input_image', image_url: 'data:image/png;base64,BB==' }] },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'resized b.png' }] },
    ],
  });

  assert.deepEqual(payload.messages.map(m => m.role), ['assistant', 'tool', 'tool', 'user', 'developer', 'developer']);
  assert.equal(payload.messages[1].tool_call_id, 'c1');
  assert.equal(payload.messages[2].tool_call_id, 'c2');
  assert.deepEqual(payload.messages[3].content, [
    { type: 'text', text: 'Image output from tool call c1:' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
    { type: 'text', text: 'Image output from tool call c2:' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,BB==' } },
  ]);
  assert.equal(payload.messages[4].content, 'resized a.png');
  assert.equal(payload.messages[5].content, 'resized b.png');
});

test('rejects unsupported endpoints, stateful params, and hosted tools for gemini-4-neon before contacting Copilot', async t => {
  let calls = 0;
  const { post } = await fixture(t, { fetchImpl: async () => { calls++; return new Response('{}'); } });
  for (const [path, body, expectedCode] of [
    ['/v1/responses/compact', { model: 'gemini-4-neon', input: 'hi' }, 'unsupported_api_for_model'],
    ['/v1/responses', { model: 'gemini-4-neon', input: 'hi', previous_response_id: 'resp_1' }, 'unsupported_parameter'],
    ['/v1/responses', { model: 'gemini-4-neon', input: 'hi', conversation: 'conv_1' }, 'unsupported_parameter'],
    ['/v1/responses', { model: 'gemini-4-neon', input: 'hi', background: true }, 'unsupported_parameter'],
    ['/v1/responses', { model: 'gemini-4-neon', input: 'hi', tools: [{ type: 'web_search' }] }, 'unsupported_tool'],
  ]) {
    const r = await post(body, path);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.code, expectedCode);
  }
  assert.equal(calls, 0);
});

test('streams gemini-4-neon text, reasoning summary, trailing reasoning_opaque, and usage as Responses SSE', async t => {
  let captured;
  const stream =
    chatSse({
      id: 'chat_123', created: 1700000000, model: 'gemini-4-neon',
      choices: [{ index: 0, delta: { role: 'assistant', content: null, reasoning_text: 'Thinking step.' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }) +
    chatSse({
      id: 'chat_123', created: 1700000000, model: 'gemini-4-neon',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'CONN' } }],
    }) +
    chatSse({
      id: 'chat_123', created: 1700000000, model: 'gemini-4-neon',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'ECTED' } }],
    }) +
    chatSse({
      id: 'chat_123', created: 1700000000, model: 'gemini-4-neon',
      choices: [{ index: 0, finish_reason: 'stop', delta: { role: 'assistant', content: null, reasoning_opaque: 'OPAQUE_END' } }],
      usage: { prompt_tokens: 40, completion_tokens: 25, total_tokens: 65, prompt_tokens_details: { cached_tokens: 10 }, reasoning_tokens: 20 },
    }) +
    'data: [DONE]\n\n';

  const { post } = await fixture(t, {
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    },
  });

  const r = await post({ model: 'gemini-4-neon', input: 'Say CONNECTED', stream: true, store: false });
  assert.equal(r.status, 200);
  assert.equal(captured.url, 'https://api.githubcopilot.com/chat/completions');
  assert.equal(captured.init.headers['x-initiator'], 'user');
  const events = parseSse(await r.text());
  assert.equal(events[0].type, 'response.created');
  assert.equal(events[1].type, 'response.in_progress');
  const completed = events.at(-1);
  assert.equal(completed.type, 'response.completed');
  assert.equal(completed.response.id, 'resp_chat_123');
  assert.equal(completed.response.status, 'completed');
  assert.deepEqual(completed.response.usage, {
    input_tokens: 40,
    input_tokens_details: { cached_tokens: 10 },
    output_tokens: 25,
    output_tokens_details: { reasoning_tokens: 20 },
    total_tokens: 65,
  });
  assert.equal(completed.response.output.length, 3);
  assert.equal(completed.response.output[0].type, 'reasoning');
  assert.deepEqual(completed.response.output[0].summary, [{ type: 'summary_text', text: 'Thinking step.' }]);
  assert.equal(completed.response.output[1].type, 'message');
  assert.equal(completed.response.output[1].phase, 'final_answer');
  assert.equal(completed.response.output[1].content[0].text, 'CONNECTED');
  assert.equal(completed.response.output[2].type, 'reasoning');
  assert.equal(completed.response.output[2].encrypted_content, 'OPAQUE_END');
});

test('splits multi-heading reasoning summaries and marks pre-tool text as commentary', async t => {
  const stream =
    chatSse({
      id: 'chat_prog', model: 'gemini-4-neon',
      choices: [{ index: 0, delta: { role: 'assistant', reasoning_text: '**Step One**\n\nInspecting files.' } }],
    }) +
    chatSse({
      id: 'chat_prog', model: 'gemini-4-neon',
      choices: [{ index: 0, delta: { role: 'assistant', reasoning_text: '**Step Two**\n\nRunning check.' } }],
    }) +
    chatSse({
      id: 'chat_prog', model: 'gemini-4-neon',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Checking the repo files now.' } }],
    }) +
    chatSse({
      id: 'chat_prog', model: 'gemini-4-neon',
      choices: [{
        index: 0,
        delta: {
          role: 'assistant',
          reasoning_opaque: 'SIG_PROG',
          tool_calls: [{ index: 0, id: 'call_p1', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"ls"}' } }],
        },
      }],
    }) +
    chatSse({
      id: 'chat_prog', model: 'gemini-4-neon',
      choices: [{ index: 0, finish_reason: 'tool_calls', delta: {} }],
    }) +
    'data: [DONE]\n\n';

  const { post } = await fixture(t, {
    fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
  });
  const r = await post({
    model: 'gemini-4-neon',
    stream: true,
    store: false,
    input: 'List files',
    tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }],
  });
  const events = parseSse(await r.text());
  const summaryDeltas = events.filter(e => e.type === 'response.reasoning_summary_text.delta');
  assert.deepEqual(summaryDeltas.map(e => e.summary_index), [0, 1]);
  const completed = events.at(-1);
  assert.equal(completed.type, 'response.completed');
  assert.equal(completed.response.output[0].type, 'reasoning');
  assert.equal(completed.response.output[0].summary.length, 2);
  assert.equal(completed.response.output[1].type, 'message');
  assert.equal(completed.response.output[1].phase, 'commentary');
  assert.equal(completed.response.output[1].content[0].text, 'Checking the repo files now.');
  assert.equal(completed.response.output[2].type, 'function_call');
  assert.equal(completed.response.output[3].type, 'reasoning');
  assert.equal(completed.response.output[3].encrypted_content, 'SIG_PROG');
});

test('streams parallel, namespaced, and custom tool calls with reasoning_opaque attached before calls', async t => {
  const stream =
    chatSse({
      id: 'chat_tc', model: 'gemini-4-neon',
      choices: [{
        index: 0,
        delta: {
          role: 'assistant',
          content: null,
          reasoning_opaque: 'SIG_PARALLEL',
          tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'multi_agent_v1__wait_agent', arguments: '{"targets":' } }],
        },
      }],
    }) +
    chatSse({
      id: 'chat_tc', model: 'gemini-4-neon',
      choices: [{
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, function: { arguments: '["a"]}' } },
            { index: 1, id: 'call_2', type: 'function', function: { name: 'apply_patch', arguments: '{"input":"PATCH_BODY"}' } },
          ],
        },
      }],
    }) +
    chatSse({
      id: 'chat_tc', model: 'gemini-4-neon',
      choices: [{ index: 0, finish_reason: 'tool_calls', delta: {} }],
    }) +
    'data: [DONE]\n\n';

  const { post } = await fixture(t, {
    fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
  });

  const r = await post({
    model: 'gemini-4-neon',
    stream: true,
    store: false,
    input: 'Run both',
    tools: [
      { type: 'namespace', name: 'multi_agent_v1', tools: [{ type: 'function', name: 'wait_agent', parameters: { type: 'object' } }] },
      { type: 'custom', name: 'apply_patch', format: { type: 'grammar', definition: 'patch' } },
    ],
  });
  const events = parseSse(await r.text());
  const completed = events.at(-1);
  assert.equal(completed.type, 'response.completed');
  assert.equal(completed.response.output[0].type, 'reasoning');
  assert.equal(completed.response.output[0].encrypted_content, 'SIG_PARALLEL');
  assert.deepEqual({
    type: completed.response.output[1].type,
    call_id: completed.response.output[1].call_id,
    namespace: completed.response.output[1].namespace,
    name: completed.response.output[1].name,
    arguments: completed.response.output[1].arguments,
  }, {
    type: 'function_call',
    call_id: 'call_1',
    namespace: 'multi_agent_v1',
    name: 'wait_agent',
    arguments: '{"targets":["a"]}',
  });
  assert.deepEqual({
    type: completed.response.output[2].type,
    call_id: completed.response.output[2].call_id,
    name: completed.response.output[2].name,
    input: completed.response.output[2].input,
  }, {
    type: 'custom_tool_call',
    call_id: 'call_2',
    name: 'apply_patch',
    input: 'PATCH_BODY',
  });
});

test('handles incomplete finish_reason, truncated streams, early recovery, redacted errors, and non-streaming JSON', async t => {
  // 1. finish_reason=length -> response.incomplete
  {
    const stream = chatSse({
      id: 'chat_len', model: 'gemini-4-neon',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: 'length' }],
    }) + 'data: [DONE]\n\n';
    const { post } = await fixture(t, {
      fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
    });
    const events = parseSse(await (await post({ model: 'gemini-4-neon', input: 'hi', stream: true })).text());
    assert.equal(events.at(-1).type, 'response.incomplete');
    assert.deepEqual(events.at(-1).response.incomplete_details, { reason: 'max_output_tokens' });
  }

  // 2. Truncated stream before output recovers on retry; truncated after output fails without fabricating completion
  {
    let calls = 0;
    const emptyStart = chatSse({ id: 'discarded', model: 'gemini-4-neon', choices: [{ index: 0, delta: { role: 'assistant', content: null } }] });
    const good = chatSse({ id: 'ok', model: 'gemini-4-neon', choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n';
    const { post } = await fixture(t, {
      fetchImpl: async () => new Response(++calls === 1 ? emptyStart : good, { headers: { 'content-type': 'text/event-stream' } }),
    });
    const text = await (await post({ model: 'gemini-4-neon', input: 'hi', stream: true, store: false })).text();
    assert.equal(calls, 2);
    assert.equal(text.includes('discarded'), false);
    assert.equal(parseSse(text).at(-1).type, 'response.completed');
  }

  // 2b. Mid-reasoning ECONNRESET on gemini-4-neon recovers cleanly without leaking discarded reasoning
  {
    let calls = 0;
    const midReasoningChunk = chatSse({
      id: 'discarded_rs', model: 'gemini-4-neon',
      choices: [{ index: 0, delta: { role: 'assistant', reasoning_text: 'Thinking before reset...' } }],
    });
    const good = chatSse({
      id: 'recovered_rs', model: 'gemini-4-neon',
      choices: [{ index: 0, delta: { role: 'assistant', reasoning_text: 'Fresh thought' } }],
    }) + chatSse({
      id: 'recovered_rs', model: 'gemini-4-neon',
      choices: [{ index: 0, delta: { content: 'RECOVERED' }, finish_reason: 'stop' }],
    }) + 'data: [DONE]\n\n';
    const { post } = await fixture(t, {
      fetchImpl: async () => {
        if (++calls > 1) return new Response(good, { headers: { 'content-type': 'text/event-stream' } });
        let reads = 0;
        return new Response(new ReadableStream({
          pull(c) {
            if (++reads === 1) c.enqueue(new TextEncoder().encode(midReasoningChunk));
            else c.error(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
          },
        }), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const text = await (await post({ model: 'gemini-4-neon', input: 'hi', stream: true, store: false })).text();
    assert.equal(calls, 2);
    assert.equal(text.includes('discarded_rs'), false);
    assert.equal(text.includes('Thinking before reset'), false);
    const events = parseSse(text);
    assert.equal(events.at(-1).type, 'response.completed');
    assert.equal(events.at(-1).response.output[1].content[0].text, 'RECOVERED');
  }

  // 3. [DONE] without finish_reason never synthesizes response.completed
  {
    const truncated = chatSse({ id: 'trunc', model: 'gemini-4-neon', choices: [{ index: 0, delta: { content: 'partial' } }] }) + 'data: [DONE]\n\n';
    const { post } = await fixture(t, {
      fetchImpl: async () => new Response(truncated, { headers: { 'content-type': 'text/event-stream' } }),
    });
    const text = await (await post({ model: 'gemini-4-neon', input: 'hi', stream: true, store: false })).text();
    const events = parseSse(text);
    assert.equal(events.at(-1).type, 'response.failed');
    assert.equal(events.at(-1).response.error.code, 'upstream_stream_incomplete');
    assert.equal(text.includes('"response.completed"'), false);
  }

  // 4. Upstream SSE error is redacted
  {
    const errStream = chatSse({ error: { code: 'rate_limit_exceeded', message: 'PRIVATE_UPSTREAM_MSG' } });
    const { post } = await fixture(t, {
      fetchImpl: async () => new Response(errStream, { headers: { 'content-type': 'text/event-stream' } }),
    });
    const text = await (await post({ model: 'gemini-4-neon', input: 'hi', stream: true })).text();
    assert.equal(text.includes('PRIVATE_UPSTREAM_MSG'), false);
    assert.equal(parseSse(text).at(-1).response.error.code, 'upstream_reported_error');
  }

  // 5. Non-SSE upstream response for stream: true fails cleanly
  {
    const { post } = await fixture(t, {
      fetchImpl: async () => Response.json({ choices: [] }),
    });
    const r = await post({ model: 'gemini-4-neon', input: 'hi', stream: true });
    assert.equal(r.status, 502);
    assert.equal((await r.json()).error.code, 'upstream_invalid_stream');
  }

  // 6. Non-streaming JSON response translation
  {
    const { post } = await fixture(t, {
      fetchImpl: async () => Response.json({
        id: 'chat_ns',
        created: 1700000001,
        model: 'gemini-4-neon',
        choices: [{
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: 'CONNECTED', reasoning_text: 'Quick check.', reasoning_opaque: 'SIG_NS' },
        }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20, reasoning_tokens: 6 },
      }),
    });
    const r = await post({ model: 'gemini-4-neon', input: 'hi', stream: false });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.id, 'resp_chat_ns');
    assert.equal(body.status, 'completed');
    assert.equal(body.output[0].type, 'reasoning');
    assert.equal(body.output[0].encrypted_content, 'SIG_NS');
    assert.equal(body.output[1].type, 'message');
    assert.equal(body.output[1].content[0].text, 'CONNECTED');
    assert.equal(body.usage.output_tokens_details.reasoning_tokens, 6);
  }

  // Direct unit check on chatCompletionToResponse tool_calls mapping
  const mapped = chatCompletionToResponse({
    id: 'c_tool',
    model: 'gemini-4-neon',
    choices: [{
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"pwd"}' } }],
      },
    }],
  });
  assert.equal(mapped.output[0].type, 'function_call');
  assert.equal(mapped.output[0].name, 'exec_command');
});

test('serves Codex remote model catalog for /v1/models?client_version= without forwarding query params', async t => {
  const upstreamUrls = [];
  let copilotData = [
    {
      id: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      capabilities: {
        limits: { max_prompt_tokens: 983040, max_context_window_tokens: 1048576 },
        supports: { reasoning_effort: ['low', 'medium', 'high', 'xhigh'], parallel_tool_calls: true, vision: true },
      },
    },
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
  ];
  const { base } = await fixture(t, {
    fetchImpl: async url => {
      upstreamUrls.push(url);
      return Response.json({ data: copilotData });
    },
  });

  const ok = await fetch(`${base}/v1/models?client_version=0.171.0`, { headers });
  assert.equal(ok.status, 200);
  const catalog = await ok.json();
  assert.equal(catalog.models.length, 1);
  assert.equal(catalog.models[0].slug, 'gemini-4-neon');
  assert.equal(catalog.models[0].display_name, 'Gemini 4 Neon');
  assert.equal(catalog.models[0].visibility, 'list');
  assert.equal(catalog.models[0].context_window, 983040);
  assert.match(catalog.models[0].base_instructions, /progress update/i);
  assert.deepEqual(catalog.models[0].supported_reasoning_levels.map(r => r.effort), ['low', 'medium', 'high', 'xhigh']);

  // Unavailable on account -> empty remote list (never advertises unentitled models).
  copilotData = [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' }];
  const empty = await fetch(`${base}/v1/models?client_version=0.171.0`, { headers });
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { models: [] });

  // Arbitrary extra query parameters stay rejected.
  for (const bad of ['/v1/models?client_version=0.171.0&extra=1', '/v1/models?client_version=../x', '/v1/models?foo=bar']) {
    assert.equal((await fetch(base + bad, { headers })).status, 404);
  }
  assert.deepEqual(upstreamUrls, ['https://api.githubcopilot.com/models', 'https://api.githubcopilot.com/models']);
  assert.deepEqual(codexCatalogForModels({}), { models: [] });
});

test('installed Codex app-server lists Gemini 4 Neon in model/list when entitled on Copilot',
  { skip: process.platform !== 'win32' }, async t => {
    const powershell = join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe');
    const { stdout } = await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      "$app = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1; " +
      "if ($app) { Join-Path $app.InstallLocation 'app\\resources\\codex.exe' }"],
    { windowsHide: true, timeout: 15_000 });
    const cli = stdout.trim();
    if (!cli) { t.skip('Codex desktop is not installed'); return; }
    const root = await mkdtemp(join(tmpdir(), 'copilot-proxy-codex-list-'));
    const { server } = await fixture(t, {
      fetchImpl: async url => {
        assert.equal(url, 'https://api.githubcopilot.com/models');
        return Response.json({
          data: [{
            id: 'gemini-4-neon',
            name: 'Gemini 4 Neon',
            capabilities: {
              limits: { max_prompt_tokens: 983040, max_context_window_tokens: 1048576 },
              supports: { reasoning_effort: ['low', 'medium', 'high', 'xhigh'], parallel_tool_calls: true, vision: true },
            },
          }],
        });
      },
    });
    const keyPath = join(root, 'local-key');
    const configPath = join(root, 'installation.json');
    await writeFile(keyPath, localToken);
    await writeFile(configPath, JSON.stringify({ port: server.address().port, localTokenPath: keyPath }));
    await writeFile(join(root, 'config.toml'), providerConfiguration({ port: server.address().port, configPath }));
    const child = spawn(cli, ['app-server'], {
      cwd: root, env: { ...process.env, CODEX_HOME: root }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      let buf = '';
      const responses = new Map();
      child.stdout.on('data', chunk => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined) responses.set(msg.id, msg);
          } catch { /* Ignore non-JSON output. */ }
        }
      });
      const waitFor = async id => {
        const deadline = Date.now() + 15_000;
        while (!responses.has(id)) {
          if (Date.now() > deadline) throw new Error(`Timed out waiting for JSON-RPC response ${id}`);
          await new Promise(r => setTimeout(r, 25));
        }
        return responses.get(id);
      };
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'test', version: '1.0' } } }) + '\n');
      await waitFor(1);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'model/list', params: { includeHidden: false } }) + '\n');
      const list = await waitFor(2);
      const gemini = list.result?.data?.find(m => m.id === 'gemini-4-neon');
      assert.ok(gemini, JSON.stringify(list.result?.data?.map(m => m.id)));
      assert.equal(gemini.displayName, 'Gemini 4 Neon');
      assert.deepEqual(gemini.supportedReasoningEfforts.map(e => e.reasoningEffort), ['low', 'medium', 'high', 'xhigh']);
      // Built-in models remain present alongside Gemini 4 Neon.
      assert.ok(list.result.data.length > 1);
    } finally {
      child.stdin.end();
      child.kill();
      await once(child, 'exit').catch(() => {});
      await new Promise(r => setTimeout(r, 200));
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  });

test('installed Codex completes a multi-turn gemini-4-neon session through the Chat Completions bridge',
  { skip: process.platform !== 'win32' }, async t => {
    const powershell = join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe');
    const { stdout } = await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      "$app = Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1; " +
      "if ($app) { Join-Path $app.InstallLocation 'app\\resources\\codex.exe' }"],
    { windowsHide: true, timeout: 15_000 });
    const cli = stdout.trim();
    if (!cli) { t.skip('Codex desktop is not installed'); return; }
    const root = await mkdtemp(join(tmpdir(), 'copilot-proxy-gemini-codex-'));
    const upstreamRequests = [];
    const { server } = await fixture(t, {
      fetchImpl: async (url, init) => {
        if (url.endsWith('/models')) return Response.json({ data: [{ id: 'gemini-4-neon' }] });
        const body = JSON.parse(init.body);
        upstreamRequests.push({ url, initiator: init.headers['x-initiator'], body });
        if (upstreamRequests.length === 1) {
          const turn1 =
            chatSse({ id: 'gem_1', model: 'gemini-4-neon', choices: [{ index: 0, delta: { role: 'assistant', reasoning_text: 'Checking tool.' } }] }) +
            chatSse({
              id: 'gem_1', model: 'gemini-4-neon',
              choices: [{
                index: 0,
                delta: {
                  role: 'assistant',
                  reasoning_opaque: 'SYNTHETIC_GEMINI_SIG_1',
                  tool_calls: [{ index: 0, id: 'call_gem_1', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"echo ok"}' } }],
                },
              }],
            }) +
            chatSse({ id: 'gem_1', model: 'gemini-4-neon', choices: [{ index: 0, finish_reason: 'tool_calls', delta: {} }] }) +
            'data: [DONE]\n\n';
          return new Response(turn1, { headers: { 'content-type': 'text/event-stream' } });
        }
        const turn2 =
          chatSse({ id: 'gem_2', model: 'gemini-4-neon', choices: [{ index: 0, delta: { role: 'assistant', content: 'GEMINI_BRIDGE_OK' } }] }) +
          chatSse({
            id: 'gem_2', model: 'gemini-4-neon',
            choices: [{ index: 0, finish_reason: 'stop', delta: { role: 'assistant', reasoning_opaque: 'SYNTHETIC_GEMINI_SIG_2' } }],
            usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, reasoning_tokens: 4 },
          }) +
          'data: [DONE]\n\n';
        return new Response(turn2, { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    try {
      const keyPath = join(root, 'local-key');
      const configPath = join(root, 'installation.json');
      await writeFile(keyPath, localToken);
      await writeFile(configPath, JSON.stringify({ port: server.address().port, localTokenPath: keyPath }));
      await writeFile(join(root, 'gemini-test.config.toml'), providerConfiguration({ port: server.address().port, configPath }));
      const run = execute(cli, [
        'exec', '--skip-git-repo-check', '--ephemeral', '--json',
        '--profile', 'gemini-test', '-m', 'gemini-4-neon',
        'Synthetic Gemini bridge test.',
      ], { cwd: root, windowsHide: true, timeout: 30_000, env: { ...process.env, CODEX_HOME: root } });
      run.child.stdin.end();
      const { stdout: out } = await run;
      const events = out.trim().split('\n').map(line => JSON.parse(line));
      assert.ok(events.some(e => e.type === 'turn.completed'), out);
      assert.ok(events.some(e => e.type === 'item.completed' && e.item.type === 'agent_message' && e.item.text === 'GEMINI_BRIDGE_OK'), out);
      assert.equal(upstreamRequests.length, 2);
      assert.equal(upstreamRequests[0].url, 'https://api.githubcopilot.com/chat/completions');
      assert.equal(upstreamRequests[0].initiator, 'user');
      assert.equal(upstreamRequests[1].url, 'https://api.githubcopilot.com/chat/completions');
      assert.equal(upstreamRequests[1].initiator, 'agent');
      const assistantWithCall = upstreamRequests[1].body.messages.find(m => m.role === 'assistant' && m.tool_calls?.length);
      assert.equal(assistantWithCall.reasoning_opaque, 'SYNTHETIC_GEMINI_SIG_1');
      assert.ok(upstreamRequests[1].body.messages.some(m => m.role === 'tool' && m.tool_call_id === 'call_gem_1'));
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
