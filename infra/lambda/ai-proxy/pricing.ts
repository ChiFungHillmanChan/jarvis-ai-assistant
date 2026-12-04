import type { ModelPrice } from './config';

export interface Usage { inputTokens: number; outputTokens: number }

/**
 * Provider cost in integer micro-dollars, rounded up. Prices are micro-dollars per million tokens. A request whose
 * input is above the price's long-context threshold pays the long-context rates for all of its input and output.
 */
export function costMicros(usage: Usage, price: ModelPrice): number {
  const rates = price.longContext && usage.inputTokens > price.longContext.aboveInputTokens ? price.longContext : price;
  return Math.ceil((usage.inputTokens * rates.inputMicrosPerMTok + usage.outputTokens * rates.outputMicrosPerMTok) / 1e6);
}

/** What the user is charged: cost times the multiplier in basis points (20000 = 2x), rounded up. */
export function billedMicros(cost: number, multiplierBps: number): number {
  return Math.ceil((cost * multiplierBps) / 10_000);
}

/**
 * Token estimate used only when the provider reports no usage: three UTF-8 bytes per token, rounded up.
 * Bytes, not characters, so Chinese (three bytes a character) is not undercounted. Callers pass byte lengths.
 */
export function estimateUsage(requestBytes: number, streamedBytes: number): Usage {
  return { inputTokens: Math.ceil(requestBytes / 3), outputTokens: Math.ceil(streamedBytes / 3) };
}

/**
 * Provisional default 1 (see credits.ts). What a hold is charged for when its request never settled: the input,
 * estimated from the size of the request body, and no output. The reply, if there was one, was never seen.
 * Not built: charging the whole hold (the request's maximum cost), or charging nothing.
 */
export function staleHoldUsage(requestBytes: number): Usage {
  return estimateUsage(requestBytes, 0);
}

/** Role, template and tool-format tokens a provider may count on top of the request body. */
export const INPUT_OVERHEAD_TOKENS = 2048;

/**
 * The most a request can be billed, known before the model is called. Input: one token per byte of the body
 * (a token is never shorter than a byte) plus a fixed overhead. Output: the request's maxTokens. Price: the
 * dearest of the models that may serve it. Top-up credit of this amount is held before the call.
 */
export function maxBilledMicros(requestBytes: number, maxTokens: number, prices: ModelPrice[], multiplierBps: number): number {
  const usage = { inputTokens: requestBytes + INPUT_OVERHEAD_TOKENS, outputTokens: maxTokens };
  return Math.max(...prices.map(price => billedMicros(costMicros(usage, price), multiplierBps)));
}
