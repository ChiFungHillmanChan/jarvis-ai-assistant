import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../../test-support/load-ts.cjs';

const { costMicros, billedMicros, estimateUsage, maxBilledMicros, staleHoldUsage, INPUT_OVERHEAD_TOKENS } = loadTs('lambda/ai-proxy/pricing.ts');
const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');

const qwen = { inputMicrosPerMTok: 180000, outputMicrosPerMTok: 730000 };
const deepseek = { inputMicrosPerMTok: 740000, outputMicrosPerMTok: 2220000 };

test('cost and billed are integer micros rounded up', () => {
  assert.equal(costMicros({ inputTokens: 1000, outputTokens: 500 }, qwen), 545);
  assert.equal(billedMicros(545, 20000), 1090);
  assert.equal(billedMicros(545, 15000), 818);
  assert.equal(costMicros({ inputTokens: 1, outputTokens: 0 }, qwen), 1);
  assert.equal(billedMicros(1, 15000), 2);
  assert.equal(billedMicros(0, 15000), 0);
  const big = costMicros({ inputTokens: 200000, outputTokens: 8192 }, deepseek);
  assert.equal(big, 166187); assert.ok(Number.isSafeInteger(big));
});

test('a long-context tier prices the whole request at its rates once the input is above the threshold', () => {
  const haiku = { inputMicrosPerMTok: 100_000, outputMicrosPerMTok: 500_000, longContext: { aboveInputTokens: 100_000, inputMicrosPerMTok: 500_000, outputMicrosPerMTok: 2_500_000 } };
  // At the threshold: the normal rates. 100,000 x 0.10 + 1,000 x 0.50 = 10,500 micros.
  assert.equal(costMicros({ inputTokens: 100_000, outputTokens: 1000 }, haiku), 10_500);
  // One token above: input and output both at the long rates. 100,001 x 0.50 + 1,000 x 2.50 = 52,501 micros (rounded up).
  assert.equal(costMicros({ inputTokens: 100_001, outputTokens: 1000 }, haiku), 52_501);
  const luna = { inputMicrosPerMTok: 100_000, outputMicrosPerMTok: 500_000, longContext: { aboveInputTokens: 272_000, inputMicrosPerMTok: 200_000, outputMicrosPerMTok: 750_000 } };
  assert.equal(costMicros({ inputTokens: 272_000, outputTokens: 1000 }, luna), 27_700);
  assert.equal(costMicros({ inputTokens: 272_001, outputTokens: 1000 }, luna), 55_151);
  // The hold of a big request is priced at the long rates too: its input bound is bytes + overhead.
  assert.equal(maxBilledMicros(200_000, 8192, [haiku], 15_000), billedMicros(costMicros({ inputTokens: 200_000 + INPUT_OVERHEAD_TOKENS, outputTokens: 8192 }, haiku.longContext), 15_000));
  // A price without a tier is unchanged at any size.
  assert.equal(costMicros({ inputTokens: 500_000, outputTokens: 0 }, qwen), 90_000);
});

test('estimates round up from UTF-8 bytes, three bytes per token', () => {
  assert.deepEqual(estimateUsage(1001, 7), { inputTokens: 334, outputTokens: 3 });
  const english = 'Hello, how are you?';
  const chinese = '你好嗎，今日天氣好唔好？';
  assert.equal(Buffer.byteLength(english), 19);
  assert.equal(Buffer.byteLength(chinese), 36);
  assert.deepEqual(estimateUsage(Buffer.byteLength(english), Buffer.byteLength(english)), { inputTokens: 7, outputTokens: 7 });
  // Twelve characters cost three bytes each, so the estimate is 12 tokens: not the 6 a characters-based rule would give.
  assert.deepEqual(estimateUsage(Buffer.byteLength(chinese), Buffer.byteLength(chinese)), { inputTokens: 12, outputTokens: 12 });
});

test('the shipped multiplier bills twice the provider cost', () => {
  assert.equal(DEFAULT_CONFIG.multiplierBps, 20000);
  assert.equal(billedMicros(costMicros({ inputTokens: 1000, outputTokens: 500 }, qwen), DEFAULT_CONFIG.multiplierBps), 1090);
});

test('cap overshoot is bounded: 8 in flight at the largest request stays under US$1.85 billed', () => {
  // 131,072 input tokens = the largest context in the catalog today; revisit if a bigger-context model is added
  const largest = (price: typeof qwen) => billedMicros(costMicros({ inputTokens: 131072, outputTokens: 8192 }, price), DEFAULT_CONFIG.multiplierBps);
  assert.equal(8 * largest(deepseek), 1_842_880);
  assert.equal(8 * largest(qwen), 473_184);
});

test('the most a request can be billed: every body byte and the overhead as input, maxTokens as output, at the dearest model', () => {
  assert.equal(INPUT_OVERHEAD_TOKENS, 2048);
  // 900 bytes and 2048 output tokens: 6,729 micros of cost on DeepSeek, doubled.
  assert.equal(maxBilledMicros(900, 2048, [qwen, deepseek], 20000), 13_458);
  assert.equal(maxBilledMicros(900, 2048, [deepseek, qwen], 20000), 13_458);
  assert.equal(maxBilledMicros(900, 2048, [qwen], 20000), 4_052);
  // The largest request the proxy accepts can never be billed more than US$0.82.
  assert.equal(maxBilledMicros(524_288, 8192, [qwen, deepseek], 20000), 815_350);
  // It is never below what the same request is billed when the provider reports real usage within those bounds.
  const real = billedMicros(costMicros({ inputTokens: 900, outputTokens: 2048 }, deepseek), 20000);
  assert.ok(maxBilledMicros(900, 2048, [qwen, deepseek], 20000) >= real);
});

test('provisional default 1: a hold whose request never settled is charged its input, estimated from the request size, and no output', () => {
  assert.deepEqual(staleHoldUsage(3_000), { inputTokens: 1_000, outputTokens: 0 });
  assert.deepEqual(staleHoldUsage(1), { inputTokens: 1, outputTokens: 0 });
  assert.deepEqual(staleHoldUsage(0), { inputTokens: 0, outputTokens: 0 });
  // 1,000 input tokens on Qwen cost 180 micros and are billed 360: far below the request's maximum bill.
  assert.equal(billedMicros(costMicros(staleHoldUsage(3_000), qwen), 20000), 360);
});
