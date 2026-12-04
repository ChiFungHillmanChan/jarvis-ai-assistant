// Direct providers (Anthropic, OpenAI) behind the same contract as Bedrock. A founder-only test, reached only through
// a per-user override (overrides.ts). Requests arrive in the Bedrock Converse shape that parseRequest accepts; each
// provider's stream is turned back into Converse stream events, so relay() and everything after it are unchanged and
// the app receives exactly the events it gets from Bedrock. Nothing here logs, and no error message is ever read.
import type Anthropic from '@anthropic-ai/sdk';
import type OpenAI from 'openai';
import type { BedrockInput } from './converse';

type Block = Record<string, any>;
type Message = { role: 'user' | 'assistant'; content: Block[] };
type ConverseEvent = Record<string, any>;

/** Converse tool-result items are text or JSON (parseRequest); a provider takes them as text. */
const resultText = (items: Block[]): string =>
  items.map(item => (typeof item.text === 'string' ? item.text : JSON.stringify(item.json))).join('\n');

const toolSpecs = (input: BedrockInput): { name: string; description?: string; schema: Record<string, unknown> }[] =>
  ((input.toolConfig?.tools as Block[] | undefined) ?? []).map(({ toolSpec }) => ({
    name: toolSpec.name,
    ...(typeof toolSpec.description === 'string' ? { description: toolSpec.description } : {}),
    schema: toolSpec.inputSchema?.json ?? { type: 'object', properties: {} },
  }));

// ---- Anthropic Messages API ----

/**
 * Claude Haiku 5.5: adaptive thinking is on by default; effort is set to low for these workloads. No temperature,
 * top_p, top_k or thinking budget is sent (the model rejects them), and no prefill is added.
 */
export function anthropicRequest(input: BedrockInput): Anthropic.MessageCreateParamsStreaming {
  const messages: Anthropic.MessageParam[] = (input.messages as Message[]).map(message => ({
    role: message.role,
    content: message.content.flatMap((block): Anthropic.ContentBlockParam[] => {
      if (typeof block.text === 'string') return block.text === '' ? [] : [{ type: 'text', text: block.text }];
      if (block.toolUse) return [{ type: 'tool_use', id: block.toolUse.toolUseId, name: block.toolUse.name, input: block.toolUse.input ?? {} }];
      const result = block.toolResult;
      return [{ type: 'tool_result', tool_use_id: result.toolUseId, content: resultText(result.content), ...(result.status === 'error' ? { is_error: true } : {}) }];
    }),
  }));
  const choice = input.toolConfig?.toolChoice as Block | undefined;
  return {
    model: input.modelId,
    max_tokens: input.inferenceConfig.maxTokens,
    messages,
    ...(input.system ? { system: input.system.map(s => s.text).join('\n') } : {}),
    ...(input.toolConfig ? { tools: toolSpecs(input).map(t => ({ name: t.name, ...(t.description ? { description: t.description } : {}), input_schema: t.schema as Anthropic.Tool.InputSchema })) } : {}),
    ...(choice?.any ? { tool_choice: { type: 'any' } } : choice?.tool ? { tool_choice: { type: 'tool', name: choice.tool.name } } : {}),
    output_config: { effort: 'low' },
    stream: true,
  };
}

const ANTHROPIC_STOP: Record<string, string> = { end_turn: 'end_turn', tool_use: 'tool_use', max_tokens: 'max_tokens', stop_sequence: 'end_turn', pause_turn: 'end_turn', refusal: 'content_filtered' };

/**
 * Anthropic stream events as Converse stream events. Thinking is counted as reasoning (relay never emits it). Output
 * tokens are the last cumulative count of message_delta, thinking included; input counts cache reads and writes too.
 */
export async function* fromAnthropic(stream: AsyncIterable<Anthropic.RawMessageStreamEvent>): AsyncIterable<ConverseEvent> {
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let stopReason: string | null = null;
  for await (const event of stream) {
    switch (event.type) {
      case 'message_start': {
        const u = event.message.usage;
        inputTokens = u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
        outputTokens = u.output_tokens;
        break;
      }
      case 'content_block_start':
        if (event.content_block.type === 'tool_use') {
          yield { contentBlockStart: { contentBlockIndex: event.index, start: { toolUse: { toolUseId: event.content_block.id, name: event.content_block.name } } } };
        }
        break;
      case 'content_block_delta': {
        const d = event.delta;
        if (d.type === 'text_delta') yield { contentBlockDelta: { contentBlockIndex: event.index, delta: { text: d.text } } };
        else if (d.type === 'input_json_delta') yield { contentBlockDelta: { contentBlockIndex: event.index, delta: { toolUse: { input: d.partial_json } } } };
        else if (d.type === 'thinking_delta') yield { contentBlockDelta: { contentBlockIndex: event.index, delta: { reasoningContent: { text: d.thinking } } } };
        break;
      }
      case 'content_block_stop':
        yield { contentBlockStop: { contentBlockIndex: event.index } };
        break;
      case 'message_delta':
        if (event.delta.stop_reason) stopReason = event.delta.stop_reason;
        if (Number.isFinite(event.usage.output_tokens)) outputTokens = event.usage.output_tokens;
        if (event.usage.input_tokens != null) inputTokens = event.usage.input_tokens + (event.usage.cache_creation_input_tokens ?? 0) + (event.usage.cache_read_input_tokens ?? 0);
        break;
      case 'message_stop':
        yield { messageStop: { stopReason: stopReason === null ? null : (ANTHROPIC_STOP[stopReason] ?? 'end_turn') } };
        if (inputTokens !== null && outputTokens !== null) yield { metadata: { usage: { inputTokens, outputTokens } } };
        break;
    }
  }
}

// ---- OpenAI Chat Completions ----

/**
 * gpt-6-luna on Chat Completions rejects function tools unless reasoning_effort is "none" (checked live 2026-12-03:
 * "low" with tools is a 400 on reasoning_effort), so a request with tools sends "none" and one without sends "low".
 * Usage is requested in the stream.
 */
export function openAiRequest(input: BedrockInput): OpenAI.Chat.ChatCompletionCreateParamsStreaming {
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  if (input.system) messages.push({ role: 'system', content: input.system.map(s => s.text).join('\n') });
  for (const message of input.messages as Message[]) {
    const text = message.content.filter(b => typeof b.text === 'string').map(b => b.text as string).join('');
    if (message.role === 'assistant') {
      const calls = message.content.filter(b => b.toolUse).map(({ toolUse }) => ({
        id: toolUse.toolUseId as string, type: 'function' as const, function: { name: toolUse.name as string, arguments: JSON.stringify(toolUse.input ?? {}) },
      }));
      messages.push({ role: 'assistant', content: text === '' ? null : text, ...(calls.length > 0 ? { tool_calls: calls } : {}) });
      continue;
    }
    // Tool results must directly follow the assistant's calls, so they go before any text of the same turn.
    for (const { toolResult } of message.content.filter(b => b.toolResult)) {
      messages.push({ role: 'tool', tool_call_id: toolResult.toolUseId, content: resultText(toolResult.content) });
    }
    if (text !== '') messages.push({ role: 'user', content: text });
  }
  const tools = input.toolConfig ? toolSpecs(input) : [];
  const choice = input.toolConfig?.toolChoice as Block | undefined;
  return {
    model: input.modelId,
    messages,
    max_completion_tokens: input.inferenceConfig.maxTokens,
    ...(tools.length > 0 ? { tools: tools.map(t => ({ type: 'function' as const, function: { name: t.name, ...(t.description ? { description: t.description } : {}), parameters: t.schema } })) } : {}),
    ...(choice?.any ? { tool_choice: 'required' as const } : choice?.tool ? { tool_choice: { type: 'function' as const, function: { name: choice.tool.name } } } : {}),
    reasoning_effort: tools.length > 0 ? 'none' : 'low',
    stream: true,
    stream_options: { include_usage: true },
  };
}

const OPENAI_STOP: Record<string, string> = { stop: 'end_turn', tool_calls: 'tool_use', function_call: 'tool_use', length: 'max_tokens', content_filter: 'content_filtered' };

/**
 * OpenAI chunks as Converse stream events. Text is block 0; tool call i is block i + 1, closed when the choice
 * finishes (or the stream ends). Output tokens are completion_tokens, which include reasoning tokens.
 */
export async function* fromOpenAi(stream: AsyncIterable<OpenAI.Chat.ChatCompletionChunk>): AsyncIterable<ConverseEvent> {
  const open = new Set<number>();
  const closeAll = function* () {
    for (const index of [...open].sort((a, b) => a - b)) yield { contentBlockStop: { contentBlockIndex: index } };
    open.clear();
  };
  for await (const chunk of stream) {
    const choice = chunk.choices?.[0];
    if (choice) {
      const delta = choice.delta ?? {};
      if (typeof delta.content === 'string' && delta.content !== '') yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: delta.content } } };
      for (const call of delta.tool_calls ?? []) {
        const index = call.index + 1;
        if (!open.has(index)) {
          open.add(index);
          yield { contentBlockStart: { contentBlockIndex: index, start: { toolUse: { toolUseId: call.id ?? `call_${call.index}`, name: call.function?.name ?? '' } } } };
        }
        if (call.function?.arguments) yield { contentBlockDelta: { contentBlockIndex: index, delta: { toolUse: { input: call.function.arguments } } } };
      }
      if (choice.finish_reason) {
        yield* closeAll();
        yield { messageStop: { stopReason: OPENAI_STOP[choice.finish_reason] ?? 'end_turn' } };
      }
    }
    if (chunk.usage) yield { metadata: { usage: { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens } } };
  }
  yield* closeAll();
}
