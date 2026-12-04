import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../../test-support/load-ts.cjs';

const { OVERRIDES_KEY, parseOverrides, cachedOverrides } = loadTs('lambda/ai-proxy/overrides.ts');
const { cachedSecret, createDeps } = loadTs('lambda/ai-proxy/store.ts');

const A = '1b4e28ba-2fa1-4d2b-a5e7-2c0d6f8b9a01';
const B = '2b4e28ba-2fa1-4d2b-a5e7-2c0d6f8b9a02';

test('the overrides row lives beside the config row under its own key', () => {
  assert.equal(OVERRIDES_KEY, 'model-overrides');
  assert.notEqual(OVERRIDES_KEY, 'current');
});

test('only direct-provider models are honoured; anything else in the row is ignored', () => {
  const parsed = parseOverrides({
    config: OVERRIDES_KEY,
    users: {
      [A]: { model: 'claude-haiku-5-5', setAt: '2026-12-03T00:00:00Z' },
      [B]: { model: 'gpt-6-luna' },
      bedrock: { model: 'qwen.qwen3-32b-v1:0' },
      unknown: { model: 'claude-opus-5-5' },
      proto: { model: '__proto__' },
      bare: 'claude-haiku-5-5',
      empty: null,
    },
  });
  assert.deepEqual([...parsed.entries()], [[A, 'claude-haiku-5-5'], [B, 'gpt-6-luna']]);
  for (const item of [undefined, {}, { users: null }, { users: [] }, { users: 'x' }]) assert.equal(parseOverrides(item).size, 0, JSON.stringify(item));
});

test('the row is read at most once per 30 seconds; a failed read means no override and is retried', async () => {
  let t = 0;
  let reads = 0;
  let row: any = { users: { [A]: { model: 'gpt-6-luna' } } };
  let fail = false;
  const lookup = cachedOverrides(async () => { reads++; if (fail) throw new Error('throttled'); return row; }, () => t);
  assert.equal(await lookup(A), 'gpt-6-luna');
  assert.equal(await lookup(B), null);
  assert.equal(reads, 1);
  row = { users: {} };
  t = 30_000;
  assert.equal(await lookup(A), 'gpt-6-luna', 'still cached');
  t = 30_001;
  assert.equal(await lookup(A), null, 'cleared after the cache window');
  assert.equal(reads, 2);
  fail = true;
  t = 70_000;
  assert.equal(await lookup(A), null);
  assert.equal(await lookup(A), null);
  assert.equal(reads, 4, 'a failure is not cached');
});

test('a provider key is read once and trimmed; a missing secret is remembered as missing; other failures are retried', async () => {
  let reads = 0;
  const key = cachedSecret(async () => { reads++; return '  value-1\n'; });
  assert.equal(await key(), 'value-1');
  assert.equal(await key(), 'value-1');
  assert.equal(reads, 1);

  let missingReads = 0;
  const missing = cachedSecret(async () => { missingReads++; throw Object.assign(new Error('x'), { name: 'ResourceNotFoundException' }); });
  assert.equal(await missing(), null);
  assert.equal(await missing(), null);
  assert.equal(missingReads, 1);

  for (const value of [undefined, '', ' \n']) assert.equal(await cachedSecret(async () => value)(), null, JSON.stringify(value));

  let flaky = 0;
  const retried = cachedSecret(async () => { if (++flaky === 1) throw Object.assign(new Error('x'), { name: 'ThrottlingException' }); return 'value-2'; });
  assert.equal(await retried(), null);
  assert.equal(await retried(), 'value-2');
});

test('without the secret names a direct model cannot be opened, and nothing is called', async () => {
  const deps = createDeps({ AI_LIMITS_TABLE: 'lim', AI_USAGE_TABLE: 'usage', AI_PERIOD_TABLE: 'period', AI_GRANTS_TABLE: 'grants', AI_CONFIG_TABLE: 'config', USER_META_TABLE: 'meta', AI_CREDITS_TABLE: 'credits', ENV: 'test' });
  const { CATALOG } = loadTs('lambda/ai-proxy/config.ts');
  for (const model of ['claude-haiku-5-5', 'gpt-6-luna']) {
    await assert.rejects(deps.openStream(CATALOG[model], { modelId: model, messages: [], inferenceConfig: { maxTokens: 1 } }), { name: 'ResourceNotFoundException' });
  }
});
