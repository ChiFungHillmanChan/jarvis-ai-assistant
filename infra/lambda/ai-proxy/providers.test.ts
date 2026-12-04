import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../../test-support/load-ts.cjs';

const { anthropicRequest, fromAnthropic, openAiRequest, fromOpenAi } = loadTs('lambda/ai-proxy/providers.ts');
const { relay } = loadTs('lambda/ai-proxy/stream.ts');

async function* from(list: any[]) { for (const e of list) yield e; }
async function* thenThrow(list: any[]) { for (const e of list) yield e; throw new Error('connection reset'); }
async function collect(events: AsyncIterable<any>) { const out: any[] = []; for await (const e of events) out.push(e); return out; }
/** What the app receives: relay's proxy events and summary, as for Bedrock. */
async function relayed(events: AsyncIterable<any>, hasTools = true) {
  const sent: any[] = [];
  const summary = await relay(events, { dsml: false, hasTools }, (e: any) => sent.push(e));
  return { sent, summary };
}

const TOOLS = { tools: [{ toolSpec: { name: 'get_time', description: 'Time in a city', inputSchema: { json: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } } }] };
/** A tool round as the desktop app sends it (jarvis_proxy.rs): call, result with status, and a closing note. */
const HISTORY = [
  { role: 'user', content: [{ text: 'Time in London?' }] },
  { role: 'assistant', content: [{ text: 'Checking.' }, { toolUse: { toolUseId: 't1', name: 'get_time', input: { city: 'London' } } }] },
  { role: 'user', content: [{ toolResult: { toolUseId: 't1', content: [{ text: '09:00' }, { json: { tz: 'GMT' } }], status: 'success' } }, { text: 'Answer now.' }] },
];
const input = (over: Record<string, unknown> = {}) => ({ modelId: 'x', messages: HISTORY, system: [{ text: 'Be brief.' }], toolConfig: TOOLS, inferenceConfig: { maxTokens: 512 }, ...over });

// ---- requests ----

test('Anthropic: Converse messages, tools and system become a Messages request at low effort with nothing the model rejects', () => {
  const req = anthropicRequest(input({ modelId: 'claude-haiku-5-5' }));
  assert.deepEqual(req, {
    model: 'claude-haiku-5-5',
    max_tokens: 512,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Time in London?' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 't1', name: 'get_time', input: { city: 'London' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '09:00\n{"tz":"GMT"}' }, { type: 'text', text: 'Answer now.' }] },
    ],
    system: 'Be brief.',
    tools: [{ name: 'get_time', description: 'Time in a city', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
    output_config: { effort: 'low' },
    stream: true,
  });
  for (const rejected of ['thinking', 'temperature', 'top_p', 'top_k', 'tool_choice']) assert.equal(rejected in req, false, rejected);
});

test('Anthropic: no system or tools when the request has none; an error result and empty text are carried correctly', () => {
  const req = anthropicRequest({ modelId: 'claude-haiku-5-5', messages: [
    { role: 'user', content: [{ text: '' }, { text: 'hi' }] },
    { role: 'assistant', content: [{ toolUse: { toolUseId: 't', name: 'n', input: {} } }] },
    { role: 'user', content: [{ toolResult: { toolUseId: 't', content: [{ text: 'boom' }], status: 'error' } }] },
  ], inferenceConfig: { maxTokens: 100 } });
  assert.equal('system' in req, false);
  assert.equal('tools' in req, false);
  assert.deepEqual(req.messages[0].content, [{ type: 'text', text: 'hi' }]);
  assert.deepEqual(req.messages[2].content, [{ type: 'tool_result', tool_use_id: 't', content: 'boom', is_error: true }]);
});

test('OpenAI: tool results follow the assistant\'s calls, tools force reasoning_effort none, usage is streamed', () => {
  const req = openAiRequest(input({ modelId: 'gpt-6-luna' }));
  assert.deepEqual(req, {
    model: 'gpt-6-luna',
    messages: [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Time in London?' },
      { role: 'assistant', content: 'Checking.', tool_calls: [{ id: 't1', type: 'function', function: { name: 'get_time', arguments: '{"city":"London"}' } }] },
      { role: 'tool', tool_call_id: 't1', content: '09:00\n{"tz":"GMT"}' },
      { role: 'user', content: 'Answer now.' },
    ],
    max_completion_tokens: 512,
    tools: [{ type: 'function', function: { name: 'get_time', description: 'Time in a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
    reasoning_effort: 'none',
    stream: true,
    stream_options: { include_usage: true },
  });
  for (const absent of ['temperature', 'top_p', 'max_tokens', 'tool_choice']) assert.equal(absent in req, false, absent);
});

test('OpenAI: a request without tools reasons at low effort; an assistant turn of only calls has null content', () => {
  const plain = openAiRequest({ modelId: 'gpt-6-luna', messages: [{ role: 'user', content: [{ text: 'hi' }] }], inferenceConfig: { maxTokens: 50 } });
  assert.equal(plain.reasoning_effort, 'low');
  assert.equal('tools' in plain, false);
  assert.deepEqual(plain.messages, [{ role: 'user', content: 'hi' }]);
  const calls = openAiRequest(input({ messages: [HISTORY[0], { role: 'assistant', content: [HISTORY[1].content[1]] }, HISTORY[2]] }));
  assert.equal(calls.messages[2].content, null);
});

// ---- streams: the app must see exactly the Bedrock-path events ----

const anthropicTurn = [
  { type: 'message_start', message: { usage: { input_tokens: 120, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private reasoning' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Let me ' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'check.' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_time', input: {} } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"city":' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"London"}' } },
  { type: 'content_block_stop', index: 2 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 57 } },
  { type: 'message_stop' },
];

test('Anthropic stream: text deltas, one tool_use with parsed input, thinking never sent, all output tokens billed', async () => {
  const { sent, summary } = await relayed(fromAnthropic(from(anthropicTurn)));
  assert.deepEqual(sent, [
    { type: 'delta', text: 'Let me ' },
    { type: 'delta', text: 'check.' },
    { type: 'tool_use', toolUseId: 'toolu_1', name: 'get_time', input: { city: 'London' } },
  ]);
  assert.equal(JSON.stringify(sent).includes('private reasoning'), false);
  assert.deepEqual(summary, { stopReason: 'tool_use', usage: { inputTokens: 120, outputTokens: 57 }, streamedChars: Buffer.byteLength('private reasoningLet me check.{"city":"London"}'), failed: false });
});

test('Anthropic stream: stop reasons map to the Converse ones; cache tokens count as input; a tool with no input is {}', async () => {
  for (const [reason, expected] of [['end_turn', 'end_turn'], ['max_tokens', 'max_tokens'], ['stop_sequence', 'end_turn'], ['refusal', 'content_filtered'], ['pause_turn', 'end_turn'], ['something_new', 'end_turn']]) {
    const events = await collect(fromAnthropic(from([
      { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 5, cache_read_input_tokens: 7 } } },
      { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ])));
    assert.deepEqual(events, [{ messageStop: { stopReason: expected } }, { metadata: { usage: { inputTokens: 22, outputTokens: 3 } } }], reason);
  }
  const { sent } = await relayed(fromAnthropic(from([
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'a', name: 'now', input: {} } },
    { type: 'content_block_stop', index: 0 },
  ])));
  assert.deepEqual(sent, [{ type: 'tool_use', toolUseId: 'a', name: 'now', input: {} }]);
});

test('Anthropic stream: a failure mid-stream marks the relay failed and keeps what was streamed for the estimate', async () => {
  const { sent, summary } = await relayed(fromAnthropic(thenThrow(anthropicTurn.slice(0, 7))));
  assert.deepEqual(sent, [{ type: 'delta', text: 'Let me ' }, { type: 'delta', text: 'check.' }]);
  assert.equal(summary.failed, true);
  assert.equal(summary.usage, null);
});

const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
const openAiTurn = [
  chunk({ role: 'assistant', content: '' }),
  chunk({ content: 'One ' }),
  chunk({ content: 'moment.' }),
  chunk({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'get_time', arguments: '' } }] }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
  chunk({ tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'get_time', arguments: '{"city":"Paris"}' } }] }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: '"London"}' } }] }),
  chunk({}, 'tool_calls'),
  { choices: [], usage: { prompt_tokens: 135, completion_tokens: 40, total_tokens: 175 } },
];

test('OpenAI stream: text deltas, parallel tool calls each with parsed input, and usage', async () => {
  const { sent, summary } = await relayed(fromOpenAi(from(openAiTurn)));
  assert.deepEqual(sent, [
    { type: 'delta', text: 'One ' },
    { type: 'delta', text: 'moment.' },
    { type: 'tool_use', toolUseId: 'call_a', name: 'get_time', input: { city: 'London' } },
    { type: 'tool_use', toolUseId: 'call_b', name: 'get_time', input: { city: 'Paris' } },
  ]);
  assert.equal(summary.stopReason, 'tool_use');
  assert.deepEqual(summary.usage, { inputTokens: 135, outputTokens: 40 });
  assert.equal(summary.failed, false);
});

test('OpenAI stream: finish reasons map to the Converse ones', async () => {
  for (const [finish, expected] of [['stop', 'end_turn'], ['length', 'max_tokens'], ['tool_calls', 'tool_use'], ['content_filter', 'content_filtered'], ['other', 'end_turn']]) {
    const { summary } = await relayed(fromOpenAi(from([chunk({ content: 'x' }), chunk({}, finish), { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }])));
    assert.equal(summary.stopReason, expected, finish);
  }
});

test('OpenAI stream: a call left open by a stream that ends early is still closed and delivered; a broken stream fails', async () => {
  const { sent } = await relayed(fromOpenAi(from(openAiTurn.slice(0, 7))));
  assert.equal(sent.filter((e: any) => e.type === 'tool_use').length, 2);
  const broken = await relayed(fromOpenAi(thenThrow(openAiTurn.slice(0, 3))));
  assert.equal(broken.summary.failed, true);
  assert.deepEqual(broken.sent, [{ type: 'delta', text: 'One ' }, { type: 'delta', text: 'moment.' }]);
});
