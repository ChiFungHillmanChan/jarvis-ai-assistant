import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../../test-support/load-ts.cjs';

const { costMicros, billedMicros, estimateUsage } = loadTs('lambda/ai-proxy/pricing.ts');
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
