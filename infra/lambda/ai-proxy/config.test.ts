import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadTs } from '../../test-support/load-ts.cjs';

const { CATALOG, DEFAULT_CONFIG, parseConfig, effectiveConfig, isDirect, providerOf, priceOf, multiplierOf } = loadTs('lambda/ai-proxy/config.ts');

test('the shipped defaults pass validation unchanged', () => assert.deepEqual(parseConfig(DEFAULT_CONFIG), DEFAULT_CONFIG));

test('parseConfig rejects unsafe values', () => {
  const bad = [
    { models: { ...DEFAULT_CONFIG.models, chat: { primary: 'amazon.nova-micro-v1:0', fallback: null } } }, // not in catalog
    { models: { ...DEFAULT_CONFIG.models, chat: { primary: 'deepseek.v3.2', fallback: 'deepseek.v3.2' } } },
    { multiplierBps: 9999 }, { includedMicros: 1.5 }, { defaultCapMicros: -1 }, { globalPause: 'no' },
    { prices: { 'qwen.qwen3-32b-v1:0': DEFAULT_CONFIG.prices['qwen.qwen3-32b-v1:0'] } }, // referenced deepseek has no price
    { pricesCheckedOn: '29/10/2026' },
    { models: { ...DEFAULT_CONFIG.models, chat: { primary: 'constructor', fallback: null } } }, // inherited key, not a catalog model
    { models: { ...DEFAULT_CONFIG.models, chat: { primary: 'qwen.qwen3-32b-v1:0', fallback: 'toString' } } },
    { prices: JSON.parse('{"__proto__":{"inputMicrosPerMTok":1,"outputMicrosPerMTok":1}}') },
  ];
  for (const over of bad) assert.equal(parseConfig({ ...DEFAULT_CONFIG, ...over }), null, JSON.stringify(over));
  const { voice, ...missing } = DEFAULT_CONFIG.models;
  assert.equal(parseConfig({ ...DEFAULT_CONFIG, models: missing }), null);
});

test('a __proto__ key in prices cannot alter the parsed prices', () => {
  const prices = JSON.parse('{"__proto__":{"inputMicrosPerMTok":1,"outputMicrosPerMTok":1}}');
  Object.assign(prices, DEFAULT_CONFIG.prices);
  const parsed = parseConfig({ ...DEFAULT_CONFIG, prices });
  assert.deepEqual(parsed, DEFAULT_CONFIG);
  assert.equal(Object.getPrototypeOf(parsed.prices), Object.prototype);
  assert.equal(Object.hasOwn(parsed.prices, '__proto__'), false);
});

test('a missing row uses defaults; an invalid row pauses', () => {
  assert.deepEqual(effectiveConfig(undefined), { config: DEFAULT_CONFIG, invalid: false });
  const broken = effectiveConfig({ config: 'current', body: '{' });
  assert.equal(broken.invalid, true); assert.equal(broken.config.globalPause, true);
  assert.equal(effectiveConfig({ config: 'current', body: JSON.stringify({ ...DEFAULT_CONFIG, globalPause: true }) }).config.globalPause, true);
});

test('subscriptionAccess ships on (no config row: the shipped defaults), is false when a stored row omits it, and must be a boolean', () => {
  assert.equal(DEFAULT_CONFIG.subscriptionAccess, true);
  assert.equal(effectiveConfig(undefined).config.subscriptionAccess, true);
  const { subscriptionAccess, ...missing } = DEFAULT_CONFIG;
  assert.equal(parseConfig(missing).subscriptionAccess, false);
  assert.deepEqual(effectiveConfig({ config: 'current', body: JSON.stringify(missing) }), { config: { ...DEFAULT_CONFIG, subscriptionAccess: false }, invalid: false });
  assert.equal(parseConfig({ ...DEFAULT_CONFIG, subscriptionAccess: false }).subscriptionAccess, false);
  for (const odd of ['true', 1, 0, null, {}]) {
    assert.equal(parseConfig({ ...DEFAULT_CONFIG, subscriptionAccess: odd }), null, JSON.stringify(odd));
    assert.equal(effectiveConfig({ config: 'current', body: JSON.stringify({ ...DEFAULT_CONFIG, subscriptionAccess: odd }) }).invalid, true);
  }
});

test('globalDailyCapMicros ships at US$10, takes the default when a stored row omits it, and must be a positive safe integer', () => {
  // Sandbox's ceiling, unchanged from main; dev and prod have their own (GLOBAL_DAILY_CAP_BY_ENV).
  assert.equal(DEFAULT_CONFIG.globalDailyCapMicros, 10_000_000);
  const { globalDailyCapMicros, ...missing } = DEFAULT_CONFIG;
  assert.equal(parseConfig(missing).globalDailyCapMicros, DEFAULT_CONFIG.globalDailyCapMicros);
  assert.deepEqual(effectiveConfig({ config: 'current', body: JSON.stringify(missing) }), { config: DEFAULT_CONFIG, invalid: false });
  assert.equal(parseConfig({ ...DEFAULT_CONFIG, globalDailyCapMicros: 3_000_000 }).globalDailyCapMicros, 3_000_000);
  for (const odd of [0, -1, 1.5, 2 ** 53, '10000000', null, true, {}]) {
    assert.equal(parseConfig({ ...DEFAULT_CONFIG, globalDailyCapMicros: odd }), null, JSON.stringify(odd));
    const row = effectiveConfig({ config: 'current', body: JSON.stringify({ ...DEFAULT_CONFIG, globalDailyCapMicros: odd }) });
    assert.equal(row.invalid, true, JSON.stringify(odd));
    assert.equal(row.config.globalPause, true, JSON.stringify(odd));
  }
});

test('every catalog model has a region and a price: Bedrock models in the defaults, direct models in their own entry', () => {
  for (const id of Object.keys(CATALOG)) {
    assert.ok(CATALOG[id].region);
    assert.ok(priceOf(DEFAULT_CONFIG, id), id);
    if (isDirect(id)) assert.equal(DEFAULT_CONFIG.prices[id], undefined, `${id} is priced by its catalog entry only`);
    else assert.ok(DEFAULT_CONFIG.prices[id], id);
  }
});

test('the catalog: three Bedrock models, the two direct models are the only others, priced and checked as their vendors list them', () => {
  const BEDROCK = ['qwen.qwen3-32b-v1:0', 'deepseek.v3.2', 'mistral.mistral-large-3-675b-instruct'];
  assert.deepEqual(Object.keys(CATALOG).filter(id => !isDirect(id)), BEDROCK);
  // Mistral Large 3 is in the catalog so that a stored config row may name it; no workload uses it by default.
  assert.deepEqual(CATALOG['mistral.mistral-large-3-675b-instruct'], { region: 'ap-northeast-1', tools: true, dsml: false });
  assert.deepEqual(DEFAULT_CONFIG.prices['mistral.mistral-large-3-675b-instruct'], { inputMicrosPerMTok: 610_000, outputMicrosPerMTok: 1_820_000 });
  for (const models of Object.values(DEFAULT_CONFIG.models) as { primary: string; fallback: string }[]) {
    assert.deepEqual(models, { primary: 'qwen.qwen3-32b-v1:0', fallback: 'deepseek.v3.2' });
  }
  // A stored row that makes it the chat model is valid, with the row's own price for it.
  const switched = parseConfig({ ...DEFAULT_CONFIG, models: { ...DEFAULT_CONFIG.models, chat: { primary: 'mistral.mistral-large-3-675b-instruct', fallback: 'qwen.qwen3-32b-v1:0' } } });
  assert.equal(switched?.models.chat.primary, 'mistral.mistral-large-3-675b-instruct');
  assert.equal(DEFAULT_CONFIG.pricesCheckedOn, '2026-12-24');
  for (const id of BEDROCK) {
    assert.equal(providerOf(id), 'bedrock');
    assert.equal(CATALOG[id].provider, undefined);
    assert.equal(multiplierOf(DEFAULT_CONFIG, id), 20_000);
  }
  assert.equal(providerOf('claude-haiku-5-5'), 'anthropic');
  assert.equal(providerOf('gpt-6-luna'), 'openai');
  assert.equal(isDirect('__proto__'), false);
  assert.equal(isDirect('constructor'), false);
  assert.equal(isDirect('unknown-model'), false);
  // US$0.10 / US$0.50 per 1M, US$0.50 / US$2.50 for prompts over 100,000 tokens (platform.claude.com pricing, 2026-12-03).
  assert.deepEqual(CATALOG['claude-haiku-5-5'].price, { inputMicrosPerMTok: 100_000, outputMicrosPerMTok: 500_000, longContext: { aboveInputTokens: 100_000, inputMicrosPerMTok: 500_000, outputMicrosPerMTok: 2_500_000 } });
  // US$0.10 / US$0.50 per 1M, US$0.20 / US$0.75 above 272K input (developers.openai.com pricing, 2026-12-03).
  assert.deepEqual(CATALOG['gpt-6-luna'].price, { inputMicrosPerMTok: 100_000, outputMicrosPerMTok: 500_000, longContext: { aboveInputTokens: 272_000, inputMicrosPerMTok: 200_000, outputMicrosPerMTok: 750_000 } });
  for (const id of ['claude-haiku-5-5', 'gpt-6-luna']) {
    assert.equal(multiplierOf(DEFAULT_CONFIG, id), 15_000, id);
    assert.equal(multiplierOf({ ...DEFAULT_CONFIG, multiplierBps: 30_000 }, id), 15_000, 'the entry wins over the row');
    assert.match(CATALOG[id].priceCheckedOn, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(CATALOG[id].tools, true);
    assert.equal(CATALOG[id].dsml, false);
  }
  assert.equal(priceOf(DEFAULT_CONFIG, 'unknown-model'), null, 'an unknown model has no price, never $0');
});

test('a config row can never route a workload to a direct model, and cannot reprice one', () => {
  for (const id of ['claude-haiku-5-5', 'gpt-6-luna']) {
    const prices = { ...DEFAULT_CONFIG.prices, [id]: { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1 } };
    assert.equal(parseConfig({ ...DEFAULT_CONFIG, prices, models: { ...DEFAULT_CONFIG.models, chat: { primary: id, fallback: null } } }), null, `${id} as primary`);
    assert.equal(parseConfig({ ...DEFAULT_CONFIG, prices, models: { ...DEFAULT_CONFIG.models, voice: { primary: 'qwen.qwen3-32b-v1:0', fallback: id } } }), null, `${id} as fallback`);
    const parsed = parseConfig({ ...DEFAULT_CONFIG, prices });
    assert.equal(parsed.prices[id], undefined, 'a row price for a direct model is dropped');
    assert.deepEqual(priceOf(parsed, id), CATALOG[id].price);
  }
});

test('a row built from the shipped defaults with the two runbook overrides is valid', () => {
  const body = JSON.stringify({ ...DEFAULT_CONFIG, globalPause: true, globalDailyCapMicros: 5_000_000 });
  const { config, invalid } = effectiveConfig({ config: 'current', body });
  assert.equal(invalid, false);
  assert.equal(config.globalPause, true);
  assert.equal(config.globalDailyCapMicros, 5_000_000);
  assert.deepEqual(config.models, DEFAULT_CONFIG.models);
});

test('automatic trials ship off (free credit is granted by the founder), with 30 days and 100 a day ready for a row that switches them on', () => {
  // 100 a day is what the live production row has held since 2026-12-24; the shipped value applies only where no row is stored.
  assert.deepEqual([DEFAULT_CONFIG.autoTrialCreditMicros, DEFAULT_CONFIG.autoTrialDays, DEFAULT_CONFIG.autoTrialMaxPerDay], [0, 30, 100]);
  assert.deepEqual(effectiveConfig(undefined).config, DEFAULT_CONFIG, 'a missing row uses the shipped config, so no env gives automatic trials');
});

test('a stored row sets the trial, and 0 turns it off', () => {
  assert.equal(parseConfig({ ...DEFAULT_CONFIG, autoTrialCreditMicros: 0 }).autoTrialCreditMicros, 0);
  assert.equal(parseConfig({ ...DEFAULT_CONFIG, autoTrialMaxPerDay: 0 }).autoTrialMaxPerDay, 0);
  const custom = { ...DEFAULT_CONFIG, autoTrialCreditMicros: 500_000, autoTrialDays: 7, autoTrialMaxPerDay: 20 };
  assert.deepEqual(parseConfig(custom), custom);
});

test('a stored row that lacks any trial field means automatic trials are off, never the shipped trial', () => {
  // A row written before automatic trials existed, or by an operator who left a field out, must not start giving credit.
  const { autoTrialCreditMicros, autoTrialDays, autoTrialMaxPerDay, ...old } = DEFAULT_CONFIG;
  const rows = [
    old,
    { ...old, autoTrialDays, autoTrialMaxPerDay },
    { ...old, autoTrialCreditMicros, autoTrialMaxPerDay },
    { ...old, autoTrialCreditMicros, autoTrialDays },
    { ...old, autoTrialCreditMicros },
  ];
  for (const row of rows) {
    const { config, invalid } = effectiveConfig({ config: 'current', body: JSON.stringify(row) });
    assert.equal(invalid, false, JSON.stringify(Object.keys(row)));
    assert.equal(config.globalPause, false, 'the service itself keeps running');
    assert.equal(config.autoTrialCreditMicros, 0, JSON.stringify(Object.keys(row)));
    assert.deepEqual({ ...config, autoTrialCreditMicros, autoTrialDays, autoTrialMaxPerDay }, DEFAULT_CONFIG, 'nothing else changes');
  }
});

test('trial fields outside their bounds make the row invalid, which pauses the service', () => {
  const bad: [string, unknown[]][] = [
    // More than US$20 of credit per new account is never intended.
    ['autoTrialCreditMicros', [-1, 1.5, 20_000_001, 2 ** 53, '1000000', null, true, {}]],
    ['autoTrialDays', [0, -1, 1.5, 367, '30', null, true, {}]],
    ['autoTrialMaxPerDay', [-1, 1.5, 1001, 2 ** 53, '5', null, true, {}]],
  ];
  for (const [field, values] of bad) {
    for (const odd of values) {
      assert.equal(parseConfig({ ...DEFAULT_CONFIG, [field]: odd }), null, `${field} ${JSON.stringify(odd)}`);
      const row = effectiveConfig({ config: 'current', body: JSON.stringify({ ...DEFAULT_CONFIG, [field]: odd }) });
      assert.deepEqual([row.invalid, row.config.globalPause], [true, true], `${field} ${JSON.stringify(odd)}`);
    }
  }
  assert.equal(parseConfig({ ...DEFAULT_CONFIG, autoTrialCreditMicros: 20_000_000 }).autoTrialCreditMicros, 20_000_000);
  assert.equal(parseConfig({ ...DEFAULT_CONFIG, autoTrialDays: 366 }).autoTrialDays, 366);
  assert.equal(parseConfig({ ...DEFAULT_CONFIG, autoTrialMaxPerDay: 1000 }).autoTrialMaxPerDay, 1000);
});

test('top-ups ship at HK$7.80 per US$1, packs of HK$50, HK$100 and HK$200, and 12 months to expiry', () => {
  assert.deepEqual([DEFAULT_CONFIG.hkdPerUsdE4, DEFAULT_CONFIG.topUpPacksHkd, DEFAULT_CONFIG.creditExpiryMonths], [78_000, [50, 100, 200], 12]);
});

test('the top-up settings equal the registry, so the two cannot drift', () => {
  const registry = JSON.parse(readFileSync(new URL('../../../registry/registry.json', import.meta.url), 'utf8'));
  const { hkd_per_usd, top_up_packs_hkd, credit_expiry_months } = registry.managed;
  // The registry holds the rate as a decimal. Read its digits; no fraction is multiplied.
  const [units, decimals = ''] = String(hkd_per_usd).split('.');
  assert.match(String(hkd_per_usd), /^\d+(\.\d{1,4})?$/, 'a rate with more than four decimals cannot be held exactly');
  assert.equal(DEFAULT_CONFIG.hkdPerUsdE4, Number(units + decimals.padEnd(4, '0')));
  assert.deepEqual(DEFAULT_CONFIG.topUpPacksHkd, top_up_packs_hkd);
  assert.equal(DEFAULT_CONFIG.creditExpiryMonths, credit_expiry_months);
});

test('the Pro allowance equals the registry, so the two cannot drift', () => {
  const registry = JSON.parse(readFileSync(new URL('../../../registry/registry.json', import.meta.url), 'utf8'));
  assert.equal(DEFAULT_CONFIG.includedMicros, registry.managed.allowances_usd_micros.pro);
});

test('a stored row that omits the top-up settings takes the shipped ones; a wrong value makes the row invalid, which pauses', () => {
  const { hkdPerUsdE4, topUpPacksHkd, creditExpiryMonths, ...old } = DEFAULT_CONFIG;
  assert.deepEqual(effectiveConfig({ config: 'current', body: JSON.stringify(old) }), { config: DEFAULT_CONFIG, invalid: false });
  const custom = { ...DEFAULT_CONFIG, hkdPerUsdE4: 77_512, topUpPacksHkd: [100, 500], creditExpiryMonths: 24 };
  assert.deepEqual(parseConfig(custom), custom);
  const bad: [string, unknown[]][] = [
    // 7.8 and 780 are the rate typed without the scale; both would misprice every purchase.
    ['hkdPerUsdE4', [7.8, 780, 7_800, 69_999, 90_001, 780_000, 0, -78_000, '78000', null, true]],
    ['topUpPacksHkd', [[], [0], [-50], [50.5], [50, 50], [10_001], ['50'], 50, null, {}, Array.from({ length: 11 }, (_, i) => i + 1)]],
    ['creditExpiryMonths', [0, -1, 1.5, 61, '12', null, true]],
  ];
  for (const [field, values] of bad) {
    for (const odd of values) {
      assert.equal(parseConfig({ ...DEFAULT_CONFIG, [field]: odd }), null, `${field} ${JSON.stringify(odd)}`);
      const row = effectiveConfig({ config: 'current', body: JSON.stringify({ ...DEFAULT_CONFIG, [field]: odd }) });
      assert.deepEqual([row.invalid, row.config.globalPause], [true, true], `${field} ${JSON.stringify(odd)}`);
    }
  }
  assert.equal(parseConfig({ ...DEFAULT_CONFIG, hkdPerUsdE4: 70_000 }).hkdPerUsdE4, 70_000);
  assert.equal(parseConfig({ ...DEFAULT_CONFIG, hkdPerUsdE4: 90_000 }).hkdPerUsdE4, 90_000);
  // The parsed packs are a copy: changing them cannot change the shipped defaults.
  parseConfig(DEFAULT_CONFIG).topUpPacksHkd.push(1);
  assert.deepEqual(DEFAULT_CONFIG.topUpPacksHkd, [50, 100, 200]);
});

test('each env has its own daily ceiling below its kill switch: prod US$20, dev US$5, sandbox US$10 billed', () => {
  const { GLOBAL_DAILY_CAP_BY_ENV, defaultDailyCap } = loadTs('lambda/ai-proxy/config.ts');
  assert.deepEqual(GLOBAL_DAILY_CAP_BY_ENV, { sandbox: 10_000_000, dev: 5_000_000, prod: 20_000_000 });
  // Billed is 2x cost, so a day at the ceiling costs half of it; the kill switch is 150% of the env's Bedrock budget.
  const killSwitchUsd = { sandbox: 150, dev: 30, prod: 300 } as Record<string, number>;
  for (const [env, cap] of Object.entries(GLOBAL_DAILY_CAP_BY_ENV) as [string, number][]) {
    assert.ok((cap / DEFAULT_CONFIG.multiplierBps * 10_000) / 1e6 * 5 < killSwitchUsd[env], `${env}: five days at the ceiling stay under the kill switch`);
  }
  assert.equal(defaultDailyCap('prod'), 20_000_000);
  assert.equal(defaultDailyCap('dev'), 5_000_000);
  assert.equal(defaultDailyCap('sandbox'), 10_000_000);
  for (const other of [undefined, 'test', 'unknown', '__proto__', 'constructor']) assert.equal(defaultDailyCap(other), DEFAULT_CONFIG.globalDailyCapMicros, String(other));

  // No row: the env's ceiling, everything else shipped.
  assert.deepEqual(effectiveConfig(undefined, 'prod'), { config: { ...DEFAULT_CONFIG, globalDailyCapMicros: 20_000_000 }, invalid: false });
  assert.equal(effectiveConfig(undefined, 'dev').config.globalDailyCapMicros, 5_000_000);
  assert.equal(effectiveConfig(undefined).config, DEFAULT_CONFIG);
  // A row without a ceiling takes the env's; a row that states one keeps it.
  const { globalDailyCapMicros, ...missing } = DEFAULT_CONFIG;
  assert.equal(effectiveConfig({ config: 'current', body: JSON.stringify(missing) }, 'prod').config.globalDailyCapMicros, 20_000_000);
  assert.equal(effectiveConfig({ config: 'current', body: JSON.stringify({ ...DEFAULT_CONFIG, globalDailyCapMicros: 7_000_000 }) }, 'prod').config.globalDailyCapMicros, 7_000_000);
  // An invalid row pauses, and still carries the env's ceiling.
  const bad = effectiveConfig({ config: 'current', body: '{' }, 'prod');
  assert.deepEqual([bad.invalid, bad.config.globalPause, bad.config.globalDailyCapMicros], [true, true, 20_000_000]);
});
