import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadTs } from '../../test-support/load-ts.cjs';

const { DEFAULT_CONFIG, CATALOG } = loadTs('lambda/ai-proxy/config.ts');
const { converse, ERROR_STATUS, RATE_PER_MINUTE, MAX_IN_FLIGHT, KEEP_ALIVE_MS } = loadTs('lambda/ai-proxy/converse.ts');
const { EMPTY_STATE } = loadTs('lambda/ai-proxy/credits.ts');
const { userHash, writeLog, writeEdgeLog, writeTrialLog, writeDailyAlarmMetric, writeGlobalCeilingMetric, writeGlobalLevelMetric } = loadTs('lambda/ai-proxy/log.ts');

const now = new Date('2026-11-15T04:00:00Z');
// A monthly grant by default; trial grants are counted over their whole life and are covered separately below.
const grant = (over = {}) => ({ grantId: 'g1', type: 'complimentary_pro', creditMicros: 20_000_000, validFrom: '2026-11-01T00:00:00Z', validUntil: '2026-12-31T00:00:00Z', createdAt: '2026-11-01T00:00:00Z', ...over });
const ID = '1b4e28ba-2fa1-4d2b-a5e7-2c0d6f8b9a01';
const body = (over = {}) => JSON.stringify({ workload: 'chat', messages: [{ role: 'user', content: [{ text: 'hi' }] }], requestId: ID, ...over });

const text = (t: string) => ({ contentBlockDelta: { contentBlockIndex: 0, delta: { text: t } } });
const stop = (stopReason: string) => ({ messageStop: { stopReason } });
const usage = (inputTokens: number, outputTokens: number) => ({ metadata: { usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } } });
async function* from(list: any[]) { for (const e of list) yield e; }
async function* thenFail(list: any[]) { for (const e of list) yield e; yield { modelStreamErrorException: {} }; }
const named = (name: string, message = 'x') => Object.assign(new Error(message), { name });

// 545 micros of provider cost at the shipped 2x multiplier.
const BILLED = 1090;

function fakeDeps(over: Record<string, any> = {}, limitsOver: Record<string, any> = {}) {
  const calls: any = { trialReads: 0, reserved: [], trials: [], opened: [], meter: [], released: 0, logs: [], alarms: [], hit: [], acquire: 0, claim: 0, daily: [], globalReads: [], global: [], ceilingAlarms: [], levelAlarms: [] };
  const deps: any = {
    now: () => now,
    loadUser: async () => ({ meta: undefined, grants: [grant()] }),
    loadConfig: async () => DEFAULT_CONFIG,
    loadGrants: async () => { calls.trialReads++; return []; },
    reserveTrial: async (...args: any[]) => { calls.reserved.push(args); return true; },
    createTrial: async (item: any) => { calls.trials.push(item); return true; },
    trialEligible: async (username: string) => { calls.eligible = [...(calls.eligible ?? []), username]; return true; },
    periodUsed: async () => 1_000_000,
    // No override: every test below that does not set one is the behaviour of a user who is not on the test allowlist.
    loadOverride: async () => null,
    limits: {
      hit: async (...args: any[]) => { calls.hit.push(args); return true; },
      acquire: async () => { calls.acquire++; return true; },
      release: async () => { calls.released++; },
      claim: async () => { calls.claim++; return true; },
      addDaily: async (_u: string, billed: number) => { calls.daily.push(billed); return billed; },
      globalDaily: async (at: Date) => { calls.globalReads.push(at); return 0; },
      addGlobalDaily: async (billed: number) => { calls.global.push(billed); return billed; },
      ...limitsOver,
    },
    openStream: async (entry: any, input: any) => {
      calls.opened.push({ entry, input });
      return from([text('答案'), stop('end_turn'), usage(1000, 500)]);
    },
    meter: async (record: any) => { calls.meter.push(record); },
    // No top-up credit, no debt, no dispute: the proxy then behaves as it did before top-ups existed.
    credits: {
      load: async () => EMPTY_STATE,
      reserve: async () => { throw new Error('nothing to reserve'); },
      settle: async () => { throw new Error('nothing to settle'); },
      release: async () => { throw new Error('nothing to release'); },
    },
    log: (entry: any) => { calls.logs.push(entry); },
    dailyAlarm: (hash: string) => { calls.alarms.push(hash); },
    globalCeilingAlarm: (...args: any[]) => { calls.ceilingAlarms.push(args); },
    globalLevelAlarm: (metric: string) => { calls.levelAlarms.push(metric); },
    ...over,
  };
  return { deps, calls };
}

function fakeSink(over: Record<string, any> = {}) {
  // `timeline` is everything written to the response, in order: 'start', each event's type, 'keep-alive', 'end'.
  const out: any = { status: 200, body: null, events: [], started: false, ended: false, timeline: [] };
  const sink: any = {
    fail: (status: number, b: any) => { out.status = status; out.body = b; },
    start: () => { out.started = true; out.timeline.push('start'); },
    send: (e: any) => { out.events.push(e); out.timeline.push(e.type); },
    keepAlive: () => { out.timeline.push('keep-alive'); return true; },
    end: () => { out.ended = true; out.timeline.push('end'); },
    ...over,
  };
  return { out, sink };
}

const caller = { userId: 'u1', username: 'google_123', appVersion: '0.6.0' };
const NO_TRIALS = { ...DEFAULT_CONFIG, autoTrialCreditMicros: 0 };
/** The automatic trial as the server writes it, created on 1 November. */
const TRIAL = { userId: 'u1', grantId: 'auto-trial', type: 'trial', creditMicros: 1_000_000, validFrom: '2026-11-01T00:00:00.000Z', validUntil: '2026-12-01T00:00:00.000Z', createdAt: '2026-11-01T00:00:00.000Z', createdBy: 'auto-trial' };
// Automatic trials ship off (the founder grants free credit by hand); a new user here has them switched on, as a config row would.
const TRIALS_ON = { ...DEFAULT_CONFIG, autoTrialCreditMicros: 1_000_000 };
const NEW_USER = { loadUser: async () => ({ meta: undefined, grants: [] }), periodUsed: async () => 0, loadConfig: async () => TRIALS_ON };
/** An active Pro subscription as the webhook writes it: the Stripe period of 3 November to 3 December. */
const PRO = { tier: 'pro', subscriptionStatus: 'active', periodStartsAt: '2026-11-03T00:00:00.000Z', periodEndsAt: '2026-12-03T00:00:00.000Z' };

test('constants match the spec', () => {
  assert.deepEqual(ERROR_STATUS, { unauthenticated: 401, bad_request: 400, not_entitled: 402, cap_reached: 402, trial_credit_used: 402, suspended: 403, duplicate_request: 409, rate_limited: 429, paused: 503, model_unavailable: 502, upstream_error: 502, settle_balance: 402, insufficient_credit: 402 });
  assert.deepEqual(RATE_PER_MINUTE, { chat: 30, mail_analysis: 30, mail_sort: 150, voice: 30 });
  assert.equal(MAX_IN_FLIGHT, 8);
});

test('a granted user streams and is metered from Bedrock usage', async () => {
  const { deps, calls } = fakeDeps(); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 200);
  assert.equal(out.started, true);
  assert.equal(out.ended, true);
  assert.deepEqual(out.events[0], { type: 'delta', text: '答案' });
  assert.deepEqual(out.events.at(-1), { type: 'done', stopReason: 'end_turn', modelId: 'qwen.qwen3-32b-v1:0', inputTokens: 1000, outputTokens: 500, billedMicros: BILLED, period: { key: 'm2026-11', usedMicros: 1_001_090, capMicros: 20_000_000 } });
  const { ts, latencyMs, ...rec } = calls.meter[0];
  assert.deepEqual(rec, { userId: 'u1', requestId: ID, periodKey: 'm2026-11', workload: 'chat', modelId: 'qwen.qwen3-32b-v1:0', region: 'ap-northeast-1', inputTokens: 1000, outputTokens: 500, costMicros: 545, billedMicros: BILLED, status: 'ok', appVersion: '0.6.0' });
  assert.equal(ts, now.toISOString());
  assert.equal(calls.released, 1);
  assert.equal(calls.logs.length, 1);
  assert.deepEqual({ ...calls.logs[0], latencyMs: 0 }, { userHash: userHash('u1'), workload: 'chat', modelId: 'qwen.qwen3-32b-v1:0', status: 'ok', code: null, inputTokens: 1000, outputTokens: 500, billedMicros: BILLED, latencyMs: 0, meterFailed: false, requestId: ID, appVersion: '0.6.0' });
});

test('the log line names the request and the app version, null where there is none, and has no optional key that does not apply', async () => {
  const ALWAYS = ['userHash', 'workload', 'modelId', 'status', 'code', 'inputTokens', 'outputTokens', 'billedMicros', 'latencyMs', 'meterFailed', 'requestId', 'appVersion'];
  const runs: [string, Record<string, any>, string, any, [string, string | null, string | null]][] = [
    ['served', {}, body(), caller, ['ok', ID, '0.6.0']],
    ['no version header', {}, body(), { ...caller, appVersion: null }, ['ok', ID, null]],
    ['refused', { loadUser: async () => ({ meta: { aiSuspended: true }, grants: [] }) }, body(), caller, ['denied', ID, '0.6.0']],
    ['no model opens', { openStream: async () => { throw named('ThrottlingException'); } }, body(), caller, ['error', ID, '0.6.0']],
    // A body that cannot be read has no request id to name.
    ['bad body', {}, '{not json', caller, ['error', null, '0.6.0']],
    ['unexpected failure', { loadUser: async () => { throw new Error('boom'); } }, body(), caller, ['error', ID, '0.6.0']],
  ];
  for (const [label, over, raw, who, expected] of runs) {
    const { deps, calls } = fakeDeps(over);
    await converse(deps, who, raw, fakeSink().sink);
    assert.deepEqual(Object.keys(calls.logs[0]), ALWAYS, label);
    assert.deepEqual([calls.logs[0].status, calls.logs[0].requestId, calls.logs[0].appVersion], expected, label);
  }
});

test('denials return their status and never call Bedrock', async () => {
  const cases: [Record<string, any>, number, Record<string, unknown>][] = [
    [{ loadUser: async () => ({ meta: undefined, grants: [] }), loadConfig: async () => NO_TRIALS }, 402, { error: 'not_entitled' }],
    [{ loadUser: async () => ({ meta: { aiSuspended: true }, grants: [grant()] }) }, 403, { error: 'suspended' }],
    [{ loadConfig: async () => ({ ...DEFAULT_CONFIG, globalPause: true }) }, 503, { error: 'paused' }],
    [{ periodUsed: async () => 20_000_000 }, 402, { error: 'cap_reached', capMicros: 20_000_000, periodEndsAt: '2026-11-30T16:00:00.000Z' }],
    [{ loadUser: async () => ({ meta: { tier: 'pro', subscriptionStatus: 'trialing' }, grants: [] }), loadConfig: async () => ({ ...DEFAULT_CONFIG, subscriptionAccess: true }), periodUsed: async () => 20_000_000 }, 402, { error: 'trial_credit_used' }],
    // A paid or trialing subscription alone is not access while subscriptionAccess is off.
    [{ loadUser: async () => ({ meta: { tier: 'pro', subscriptionStatus: 'active' }, grants: [] }), loadConfig: async () => ({ ...NO_TRIALS, subscriptionAccess: false }) }, 402, { error: 'not_entitled' }],
    [{ loadUser: async () => ({ meta: { tier: 'pro', subscriptionStatus: 'trialing' }, grants: [] }), loadConfig: async () => ({ ...NO_TRIALS, subscriptionAccess: false }) }, 402, { error: 'not_entitled' }],
    // With subscriptions on (shipped): free, Team, past-due and cancelled accounts with no grant and no credit are refused as before.
    ...[{ tier: 'free' }, { tier: 'team', subscriptionStatus: 'active' }, { tier: 'pro', subscriptionStatus: 'past_due' }, { tier: 'free', subscriptionStatus: 'canceled' }].map(meta =>
      [{ loadUser: async () => ({ meta, grants: [] }), loadConfig: async () => NO_TRIALS }, 402, { error: 'not_entitled' }] as [Record<string, any>, number, Record<string, unknown>]),
    // A Pro subscriber whose HK$50 is used up, with no top-up credit, is stopped: nothing is billed past the allowance.
    [{ loadUser: async () => ({ meta: PRO, grants: [] }), periodUsed: async () => 6_410_256 }, 402, { error: 'cap_reached', capMicros: 6_410_256, periodEndsAt: PRO.periodEndsAt }],
    // A trial that is used up or has expired is refused, and no second trial is written. One that has ended says so.
    [{ loadUser: async () => ({ meta: undefined, grants: [TRIAL] }), periodUsed: async () => 1_000_000 }, 402, { error: 'trial_credit_used' }],
    [{ loadUser: async () => ({ meta: undefined, grants: [{ ...TRIAL, validUntil: '2026-11-15T04:00:00.000Z' }] }) }, 402, { error: 'not_entitled', detail: 'trial_ended' }],
    [{ loadUser: async () => ({ meta: undefined, grants: [{ ...TRIAL, revokedAt: '2026-11-10T00:00:00.000Z' }] }) }, 402, { error: 'not_entitled', detail: 'trial_ended' }],
    // An expired monthly grant, and a subscription that lapsed after a trial: a grant of some kind, none valid now.
    [{ loadUser: async () => ({ meta: undefined, grants: [grant({ validUntil: '2026-11-10T00:00:00Z' })] }) }, 402, { error: 'not_entitled', detail: 'trial_ended' }],
    [{ loadUser: async () => ({ meta: { tier: 'free', subscriptionStatus: 'canceled' }, grants: [{ ...TRIAL, validUntil: '2026-11-10T00:00:00.000Z' }] }) }, 402, { error: 'not_entitled', detail: 'trial_ended' }],
    // A suspended or paused new user is refused without a trial being written.
    [{ loadUser: async () => ({ meta: { aiSuspended: true }, grants: [] }) }, 403, { error: 'suspended' }],
    // Paused, and trials are off: an account with no grant has no access with or without the pause.
    [{ loadUser: async () => ({ meta: undefined, grants: [] }), loadConfig: async () => ({ ...NO_TRIALS, globalPause: true }) }, 402, { error: 'not_entitled' }],
    [{ loadUser: async () => ({ meta: undefined, grants: [] }), loadConfig: async () => ({ ...TRIALS_ON, autoTrialMaxPerDay: 0, globalPause: true }) }, 402, { error: 'not_entitled' }],
    // Paused, and trials are on: a new account would have been given one, so it is told the service is paused.
    [{ ...NEW_USER, loadConfig: async () => ({ ...TRIALS_ON, globalPause: true }) }, 503, { error: 'paused' }],
    [{ ...NEW_USER, loadUser: async () => ({ meta: { tier: 'free', subscriptionStatus: 'canceled' }, grants: [] }), loadConfig: async () => ({ ...TRIALS_ON, globalPause: true }) }, 503, { error: 'paused' }],
    // An account that has had a grant gets no trial either way: the pause changes nothing for it, nor for a suspended one.
    [{ ...NEW_USER, loadUser: async () => ({ meta: undefined, grants: [{ ...TRIAL, validUntil: '2026-11-10T00:00:00.000Z' }] }), loadConfig: async () => ({ ...TRIALS_ON, globalPause: true }) }, 402, { error: 'not_entitled', detail: 'trial_ended' }],
    [{ ...NEW_USER, loadUser: async () => ({ meta: { aiSuspended: true }, grants: [] }), loadConfig: async () => ({ ...TRIALS_ON, globalPause: true }) }, 403, { error: 'suspended' }],
  ];
  for (const [over, status, expected] of cases) {
    const { deps, calls } = fakeDeps(over); const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    assert.equal(out.status, status);
    assert.deepEqual(out.body, expected);
    assert.equal(out.started, false);
    assert.equal(calls.opened.length, 0);
    assert.equal(calls.meter.length, 0);
    assert.equal(calls.hit.length, 0);
    assert.equal(calls.globalReads.length, 0, 'denials come before the global ceiling');
    assert.equal(calls.trials.length, 0, 'no trial is written');
    assert.equal(calls.reserved.length, 0, 'and none of the day\'s trials is taken');
    assert.equal(calls.logs.length, 1);
    assert.equal(calls.logs[0].status, 'denied');
    assert.equal(calls.logs[0].code, expected.error);
    // The log line says the same as the body: the detail when there is one, no key otherwise.
    assert.deepEqual(['detail' in calls.logs[0], calls.logs[0].detail], ['detail' in expected, expected.detail]);
  }
});

test('bad body is 400 before any limit is touched', async () => {
  const { deps, calls } = fakeDeps(); const { out, sink } = fakeSink();
  await converse(deps, caller, '{not json', sink);
  assert.equal(out.status, 400);
  assert.deepEqual(out.body, { error: 'bad_request' });
  assert.equal(calls.hit.length, 0);
  assert.equal(calls.acquire, 0);
  assert.equal(calls.logs.length, 1);
  assert.equal(calls.logs[0].code, 'bad_request');
});

test('rate limit, concurrency and duplicate requests', async () => {
  {
    const { deps, calls } = fakeDeps({}, { hit: async () => false }); const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    assert.equal(out.status, 429);
    assert.deepEqual(out.body, { error: 'rate_limited' });
    assert.equal(calls.acquire, 0);
    assert.equal(calls.released, 0);
    assert.equal(calls.opened.length, 0);
  }
  {
    const { deps, calls } = fakeDeps({}, { acquire: async () => false }); const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    assert.equal(out.status, 429);
    assert.deepEqual(out.body, { error: 'rate_limited' });
    assert.equal(calls.released, 0, 'a slot that was never acquired is not released');
    assert.equal(calls.opened.length, 0);
  }
  {
    const { deps, calls } = fakeDeps({}, { claim: async () => false }); const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    assert.equal(out.status, 409);
    assert.deepEqual(out.body, { error: 'duplicate_request' });
    assert.equal(calls.released, 1);
    assert.equal(calls.opened.length, 0);
    assert.equal(calls.meter.length, 0);
  }
});

test('mail_sort uses its own rate limit', async () => {
  const { deps, calls } = fakeDeps(); const { sink } = fakeSink();
  await converse(deps, caller, body({ workload: 'mail_sort' }), sink);
  assert.deepEqual(calls.hit, [['u1', 'mail_sort', 150, now]]);
  const chat = fakeDeps(); await converse(chat.deps, caller, body(), fakeSink().sink);
  assert.deepEqual(chat.calls.hit, [['u1', 'chat', 30, now]]);
});

test('primary failure before streaming falls back once', async () => {
  const { deps, calls } = fakeDeps(); const { out, sink } = fakeSink();
  let n = 0;
  deps.openStream = async (entry: any, input: any) => {
    calls.opened.push({ entry, input });
    if (++n === 1) throw named('ThrottlingException');
    return from([text('ok'), stop('end_turn'), usage(1000, 500)]);
  };
  await converse(deps, caller, body(), sink);
  assert.equal(calls.opened.length, 2);
  assert.equal(calls.opened[0].input.modelId, 'qwen.qwen3-32b-v1:0');
  assert.equal(calls.opened[1].input.modelId, 'deepseek.v3.2');
  assert.deepEqual(calls.opened[1].entry, CATALOG['deepseek.v3.2']);
  assert.equal(out.events.at(-1).modelId, 'deepseek.v3.2');
  assert.equal(calls.meter[0].modelId, 'deepseek.v3.2');
  assert.equal(calls.meter[0].costMicros, 1850); // 740 input + 1110 output micros
  assert.equal(calls.logs[0].modelId, 'deepseek.v3.2');
  assert.equal(calls.released, 1);
});

test('both models failing map to the right code', async () => {
  const cases: [string, number, string][] = [
    ['ThrottlingException', 429, 'rate_limited'],
    ['ServiceQuotaExceededException', 429, 'rate_limited'],
    ['AccessDeniedException', 502, 'model_unavailable'],
    ['ResourceNotFoundException', 502, 'model_unavailable'],
    ['ModelNotReadyException', 502, 'model_unavailable'],
    ['ServiceUnavailableException', 502, 'model_unavailable'],
    ['ValidationException', 502, 'upstream_error'],
  ];
  for (const [name, status, code] of cases) {
    const { deps, calls } = fakeDeps({ openStream: async () => { throw named(name); } }); const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    assert.equal(out.status, status, name);
    assert.deepEqual(out.body, { error: code }, name);
    assert.equal(out.started, false);
    assert.equal(calls.released, 1);
    assert.equal(calls.meter.length, 0);
    assert.equal(calls.logs.length, 1);
    assert.equal(calls.logs[0].code, code);
    assert.equal(calls.logs[0].status, 'error');
  }
});

// ---- per-user model override (founder-only direct-provider test) ----

test('a user with no override is served only by the Bedrock primary and fallback, at the row multiplier', async () => {
  for (const loadOverride of [async () => null, async () => { throw new Error('read failed'); }]) {
    const { deps, calls } = fakeDeps({ loadOverride }); const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    assert.deepEqual(calls.opened.map((o: any) => o.input.modelId), ['qwen.qwen3-32b-v1:0']);
    assert.equal(out.events.at(-1).modelId, 'qwen.qwen3-32b-v1:0');
    assert.equal(out.events.at(-1).billedMicros, BILLED);
  }
});

test('an override is looked up for the caller only', async () => {
  const asked: string[] = [];
  const { deps } = fakeDeps({ loadOverride: async (userId: string) => { asked.push(userId); return null; } });
  await converse(deps, caller, body(), fakeSink().sink);
  assert.deepEqual(asked, ['u1']);
});

test('an override serves every workload from the direct model first, billed at its own price and 1.5x', async () => {
  // 1000 input and 500 output tokens: Haiku 5.5 and gpt-6-luna cost 100 + 250 = 350 micros; 1.5x = 525 billed.
  for (const model of ['claude-haiku-5-5', 'gpt-6-luna']) {
    for (const workload of ['chat', 'mail_analysis', 'mail_sort', 'voice']) {
      const { deps, calls } = fakeDeps({ loadOverride: async () => model }); const { out, sink } = fakeSink();
      await converse(deps, caller, body({ workload }), sink);
      assert.equal(calls.opened.length, 1, `${model} ${workload}`);
      assert.equal(calls.opened[0].input.modelId, model);
      assert.deepEqual(calls.opened[0].entry, CATALOG[model]);
      assert.deepEqual(out.events.at(-1), { type: 'done', stopReason: 'end_turn', modelId: model, inputTokens: 1000, outputTokens: 500, billedMicros: 525, period: { key: 'm2026-11', usedMicros: 1_000_525, capMicros: 20_000_000 } });
      const { ts, latencyMs, ...rec } = calls.meter[0];
      assert.deepEqual(rec, { userId: 'u1', requestId: ID, periodKey: 'm2026-11', workload, modelId: model, region: CATALOG[model].region, inputTokens: 1000, outputTokens: 500, costMicros: 350, billedMicros: 525, status: 'ok', appVersion: '0.6.0' });
      assert.equal(calls.logs[0].modelId, model);
    }
  }
});

test('an override bills a long prompt at the long-context rates', async () => {
  const { deps, calls } = fakeDeps({
    loadOverride: async () => 'claude-haiku-5-5',
    openStream: async (entry: any, input: any) => { calls.opened.push({ entry, input }); return from([text('ok'), stop('end_turn'), usage(150_000, 1000)]); },
  });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  // 150,000 x US$0.50 + 1,000 x US$2.50 per 1M = 77,500 micros; 1.5x = 116,250.
  assert.equal(calls.meter[0].costMicros, 77_500);
  assert.equal(out.events.at(-1).billedMicros, 116_250);
});

test('an override that fails to open falls back to the workload\'s Bedrock primary, then its fallback', async () => {
  const run = async (failures: number) => {
    let n = 0;
    const { deps, calls } = fakeDeps({
      loadOverride: async () => 'gpt-6-luna',
      openStream: async (entry: any, input: any) => {
        calls.opened.push({ entry, input });
        if (++n <= failures) throw named(n === 1 ? 'RateLimitError' : 'ThrottlingException');
        return from([text('ok'), stop('end_turn'), usage(1000, 500)]);
      },
    });
    const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    return { out, calls };
  };
  const one = await run(1);
  assert.deepEqual(one.calls.opened.map((o: any) => o.input.modelId), ['gpt-6-luna', 'qwen.qwen3-32b-v1:0']);
  assert.equal(one.out.events.at(-1).modelId, 'qwen.qwen3-32b-v1:0');
  assert.equal(one.out.events.at(-1).billedMicros, BILLED, 'Bedrock is billed at the row multiplier, as for everyone');
  const two = await run(2);
  assert.deepEqual(two.calls.opened.map((o: any) => o.input.modelId), ['gpt-6-luna', 'qwen.qwen3-32b-v1:0', 'deepseek.v3.2']);
  assert.equal(two.out.events.at(-1).modelId, 'deepseek.v3.2');
  const all = await run(3);
  assert.equal(all.out.status, 429, 'the last model\'s error decides the refusal');
  assert.deepEqual(all.out.body, { error: 'rate_limited' });
});

test('a request served by a later model records the first model that failed to open and why: its HTTP status or its name, never its message', async () => {
  /** An error as the Anthropic and OpenAI SDKs throw it: a class name, the HTTP status, and a message that can echo the prompt. */
  const sdk = (name: string, status: number) => Object.assign(new Error('SECRET-ECHO of the prompt'), { name, status });
  const runs: [string, string | null, unknown[], string | null, string, string][] = [
    // [label, override, the errors of the models that fail in turn, the model that serves, fallbackFrom, fallbackReason]
    ['Bedrock primary throttled', null, [named('ThrottlingException', 'SECRET-ECHO')], 'deepseek.v3.2', 'qwen.qwen3-32b-v1:0', 'ThrottlingException'],
    ['a revoked provider key', 'gpt-6-luna', [sdk('AuthenticationError', 401)], 'qwen.qwen3-32b-v1:0', 'gpt-6-luna', '401'],
    ['provider credit used up', 'claude-haiku-5-5', [sdk('BadRequestError', 402)], 'qwen.qwen3-32b-v1:0', 'claude-haiku-5-5', '402'],
    ['no provider key stored', 'claude-haiku-5-5', [named('ResourceNotFoundException')], 'qwen.qwen3-32b-v1:0', 'claude-haiku-5-5', 'ResourceNotFoundException'],
    // Two models fail: the record is of the first, which is the one the request was meant for.
    ['two failures', 'gpt-6-luna', [sdk('RateLimitError', 429), named('ThrottlingException')], 'deepseek.v3.2', 'gpt-6-luna', '429'],
    // A name that is not a plain identifier, or no name at all, is not written.
    ['a name that could carry text', null, [named('SECRET name with spaces')], 'deepseek.v3.2', 'qwen.qwen3-32b-v1:0', 'unknown'],
    ['a thrown string', null, ['SECRET-STRING'], 'deepseek.v3.2', 'qwen.qwen3-32b-v1:0', 'unknown'],
  ];
  for (const [label, override, failures, served, failedFirst, reason] of runs) {
    let n = 0;
    const { deps, calls } = fakeDeps({
      loadOverride: async () => override,
      openStream: async () => { if (n < failures.length) throw failures[n++]; return from([text('ok'), stop('end_turn'), usage(1000, 500)]); },
    });
    const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    assert.equal(out.events.at(-1).type, 'done', label);
    const [line] = calls.logs;
    assert.deepEqual([line.status, line.modelId, line.fallbackFrom, line.fallbackReason], ['ok', served, failedFirst, reason], label);
    assert.ok(!JSON.stringify(calls.logs).includes('SECRET'), label);
  }
});

test('no fallback is recorded when the first model serves the request, or when no model opens at all', async () => {
  const served = fakeDeps();
  await converse(served.deps, caller, body(), fakeSink().sink);
  const none = fakeDeps({ openStream: async () => { throw named('ThrottlingException'); } });
  await converse(none.deps, caller, body(), fakeSink().sink);
  for (const { calls } of [served, none]) {
    assert.ok(!('fallbackFrom' in calls.logs[0]) && !('fallbackReason' in calls.logs[0]), JSON.stringify(calls.logs[0]));
  }
  assert.deepEqual([none.calls.logs[0].status, none.calls.logs[0].code], ['error', 'rate_limited']);
});

test('a fallback is still recorded when the model that took over then fails mid-stream', async () => {
  let n = 0;
  const { deps, calls } = fakeDeps({ openStream: async () => { if (++n === 1) throw named('ModelNotReadyException'); return thenFail([text('partial')]); } });
  await converse(deps, caller, body(), fakeSink().sink);
  const [line] = calls.logs;
  assert.deepEqual([line.status, line.code, line.modelId, line.fallbackFrom, line.fallbackReason], ['error', 'upstream_error', 'deepseek.v3.2', 'qwen.qwen3-32b-v1:0', 'ModelNotReadyException']);
});

test('an override that is not a priced direct model is ignored', async () => {
  for (const model of ['qwen.qwen3-32b-v1:0', 'deepseek.v3.2', 'claude-opus-5-5', '__proto__', '']) {
    const { deps, calls } = fakeDeps({ loadOverride: async () => model });
    await converse(deps, caller, body(), fakeSink().sink);
    assert.deepEqual(calls.opened.map((o: any) => o.input.modelId), ['qwen.qwen3-32b-v1:0'], JSON.stringify(model));
  }
});

test('without a fallback a failing primary is not retried', async () => {
  const config = { ...DEFAULT_CONFIG, models: { ...DEFAULT_CONFIG.models, chat: { primary: 'qwen.qwen3-32b-v1:0', fallback: null } } };
  const { deps, calls } = fakeDeps({ loadConfig: async () => config, openStream: async () => { throw named('AccessDeniedException'); } }); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 502);
  assert.equal(calls.logs.length, 1);
});

test('Bedrock input carries system, tools and maxTokens', async () => {
  const tools = { tools: [{ toolSpec: { name: 'search_mail', inputSchema: { json: { type: 'object' } } } }] };
  const plain = fakeDeps(); await converse(plain.deps, caller, body(), fakeSink().sink);
  assert.equal(plain.calls.opened[0].input.system, undefined);
  assert.equal(plain.calls.opened[0].input.toolConfig, undefined);
  assert.deepEqual(plain.calls.opened[0].input.inferenceConfig, { maxTokens: 2048 });
  assert.deepEqual(plain.calls.opened[0].input.messages, [{ role: 'user', content: [{ text: 'hi' }] }]);

  const full = fakeDeps(); await converse(full.deps, caller, body({ system: 'Be brief', tools, maxTokens: 300 }), fakeSink().sink);
  assert.deepEqual(full.calls.opened[0].input.system, [{ text: 'Be brief' }]);
  assert.deepEqual(full.calls.opened[0].input.toolConfig, tools);
  assert.deepEqual(full.calls.opened[0].input.inferenceConfig, { maxTokens: 300 });
});

test('tool use is relayed and DSML is dropped only for the DSML model with tools', async () => {
  const tools = { tools: [{ toolSpec: { name: 'search_mail', inputSchema: { json: {} } } }] };
  const events = [
    { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'DSML junk' } } },
    { contentBlockStart: { contentBlockIndex: 1, start: { toolUse: { toolUseId: 't1', name: 'search_mail' } } } },
    { contentBlockDelta: { contentBlockIndex: 1, delta: { toolUse: { input: '{"q":"x"}' } } } },
    { contentBlockStop: { contentBlockIndex: 1 } },
    stop('tool_use'), usage(10, 5),
  ];
  const config = { ...DEFAULT_CONFIG, models: { ...DEFAULT_CONFIG.models, chat: { primary: 'deepseek.v3.2', fallback: null } } };
  const { deps } = fakeDeps({ loadConfig: async () => config, openStream: async () => from(events) }); const { out, sink } = fakeSink();
  await converse(deps, caller, body({ tools }), sink);
  assert.deepEqual(out.events.slice(0, -1), [{ type: 'tool_use', toolUseId: 't1', name: 'search_mail', input: { q: 'x' } }]);
  assert.equal(out.events.at(-1).stopReason, 'tool_use');
});

test('a mid-stream failure meters an estimate and sends an error event', async () => {
  const { deps, calls } = fakeDeps({ openStream: async () => thenFail([text('partial')]) }); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.deepEqual(out.events.at(-1), { type: 'error', code: 'upstream_error' });
  assert.equal(out.events.some((e: any) => e.type === 'done'), false);
  assert.equal(out.ended, true);
  assert.equal(calls.meter.length, 1);
  assert.equal(calls.meter[0].status, 'error');
  assert.equal(calls.meter[0].outputTokens, 3);
  assert.equal(calls.meter[0].inputTokens, Math.ceil(Buffer.byteLength(body()) / 3));
  assert.equal(calls.released, 1);
  assert.equal(calls.logs.length, 1);
  assert.deepEqual([calls.logs[0].status, calls.logs[0].code], ['error', 'upstream_error']);
});

test('a stream that fails before any output is not metered', async () => {
  const { deps, calls } = fakeDeps(); const { out, sink } = fakeSink();
  deps.openStream = async () => thenFail([]);
  await converse(deps, caller, body(), sink);
  assert.deepEqual(out.events, [{ type: 'error', code: 'upstream_error' }]);
  assert.equal(calls.meter.length, 0);
});

test('client disconnect still meters reported usage and releases', async () => {
  const { deps, calls } = fakeDeps(); const { out, sink } = fakeSink({ send: () => { throw new Error('socket closed'); }, end: () => { throw new Error('socket closed'); } });
  await converse(deps, caller, body(), sink);
  assert.equal(calls.meter.length, 1);
  assert.equal(calls.meter[0].inputTokens, 1000);
  assert.equal(calls.meter[0].outputTokens, 500);
  assert.equal(calls.meter[0].status, 'ok');
  assert.equal(calls.released, 1);
  assert.equal(calls.logs.length, 1);
  assert.equal(calls.logs[0].status, 'ok');
  assert.equal(out.status, 200);
});

test('a failing start is a disconnect: Bedrock is still relayed, metered and released', async () => {
  const { deps, calls } = fakeDeps(); const { out, sink } = fakeSink({ start: () => { throw new Error('socket closed'); } });
  await converse(deps, caller, body(), sink);
  assert.equal(calls.meter.length, 1);
  assert.deepEqual([calls.meter[0].inputTokens, calls.meter[0].outputTokens, calls.meter[0].billedMicros, calls.meter[0].status], [1000, 500, BILLED, 'ok']);
  assert.equal(calls.released, 1);
  assert.equal(calls.logs.length, 1);
  assert.deepEqual([calls.logs[0].status, calls.logs[0].code, calls.logs[0].billedMicros, calls.logs[0].meterFailed], ['ok', null, BILLED, false]);
  assert.equal(out.events.at(-1).type, 'done');
  assert.deepEqual([out.status, out.body], [200, null], 'no error response is attempted on a started stream');
});

test('output without reported usage is metered from an estimate', async () => {
  const { deps, calls } = fakeDeps({ openStream: async () => from([text('abcdefg'), stop('end_turn')]) }); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(calls.meter[0].outputTokens, 3);
  assert.equal(calls.meter[0].inputTokens, Math.ceil(Buffer.byteLength(body()) / 3));
  assert.equal(out.events.at(-1).type, 'done');
});

test('a Chinese reply without reported usage is estimated from its bytes, not its characters', async () => {
  const reply = '你好嗎，今日天氣好唔好？';
  const { deps, calls } = fakeDeps({ openStream: async () => from([text(reply), stop('end_turn')]) }); const { sink } = fakeSink();
  const chinese = body({ messages: [{ role: 'user', content: [{ text: '你好' }] }] });
  await converse(deps, caller, chinese, sink);
  assert.equal(calls.meter[0].outputTokens, 12);
  assert.equal(calls.meter[0].inputTokens, Math.ceil(Buffer.byteLength(chinese) / 3));
});

test('the per-user alarm fires only at the request that takes the user\'s day across a quarter of the global daily ceiling', async () => {
  const QUARTER = DEFAULT_CONFIG.globalDailyCapMicros / 4;
  assert.equal(QUARTER, 2_500_000, 'US$2.50 with the shipped US$10 ceiling');
  const cases: [string, Record<string, any>, number, string[]][] = [
    ['crossed by this request', {}, QUARTER + 500, [userHash('u1')]],
    ['reached exactly by this request', {}, QUARTER, [userHash('u1')]],
    ['one micro short', {}, QUARTER - 1, []],
    ['already at the level before this request', {}, QUARTER + BILLED, []],
    ['far above', {}, 30_000_000, []],
    // The level follows the config row: with the prod ceiling of US$20 it is US$5, and the old fixed US$20 is no level at all.
    ['a row with a US$20 ceiling: below US$5', { loadConfig: async () => ({ ...DEFAULT_CONFIG, globalDailyCapMicros: 20_000_000 }) }, 4_999_999, []],
    ['a row with a US$20 ceiling: US$5 crossed', { loadConfig: async () => ({ ...DEFAULT_CONFIG, globalDailyCapMicros: 20_000_000 }) }, 5_000_000, [userHash('u1')]],
    ['a row with a US$20 ceiling: US$20 crossed', { loadConfig: async () => ({ ...DEFAULT_CONFIG, globalDailyCapMicros: 20_000_000 }) }, 20_000_500, []],
    // A ceiling that does not divide by four: the level is a quarter of it all the same.
    ['an odd ceiling: below', { loadConfig: async () => ({ ...DEFAULT_CONFIG, globalDailyCapMicros: 4_002 }) }, 1_000, []],
    ['an odd ceiling: crossed', { loadConfig: async () => ({ ...DEFAULT_CONFIG, globalDailyCapMicros: 4_002 }) }, 1_001, [userHash('u1')]],
  ];
  for (const [label, over, total, fired] of cases) {
    const { deps, calls } = fakeDeps(over, { addDaily: async (...args: any[]) => { calls.daily.push(args[1]); return total; } });
    await converse(deps, caller, body(), fakeSink().sink);
    assert.deepEqual(calls.daily, [BILLED], label);
    assert.deepEqual(calls.alarms, fired, label);
    assert.deepEqual([calls.levelAlarms, calls.ceilingAlarms], [[], []], 'the global alarms are separate');
  }
});

test('a meter failure is retried once and flagged, never thrown', async () => {
  let attempts = 0;
  const { deps, calls } = fakeDeps({ meter: async () => { attempts++; throw new Error('ddb down'); } }); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(attempts, 2);
  assert.equal(out.events.at(-1).type, 'done');
  assert.equal(calls.logs[0].meterFailed, true);
  assert.equal(calls.logs[0].status, 'ok');
  assert.deepEqual(calls.daily, [BILLED]);

  let once = 0; const retry = fakeDeps({ meter: async () => { if (++once === 1) throw new Error('blip'); } });
  await converse(retry.deps, caller, body(), fakeSink().sink);
  assert.equal(once, 2);
  assert.equal(retry.calls.logs[0].meterFailed, false);
});

test('a failing daily counter does not break the response', async () => {
  const { deps, calls } = fakeDeps({}, { addDaily: async () => { throw new Error('ddb down'); } }); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.events.at(-1).type, 'done');
  assert.equal(calls.logs.length, 1);
  assert.equal(calls.logs[0].status, 'ok');
});

const CAP = DEFAULT_CONFIG.globalDailyCapMicros;

test('at or above the global daily ceiling every request is paused before any limit or Bedrock call', async () => {
  const cases: [Record<string, any>, number][] = [
    [{}, CAP],
    [{}, CAP + 1],
    [{ loadConfig: async () => ({ ...DEFAULT_CONFIG, globalDailyCapMicros: 5_000 }) }, 5_000],
  ];
  for (const [over, total] of cases) {
    const { deps, calls } = fakeDeps(over, { globalDaily: async (at: Date) => { calls.globalReads.push(at); return total; } }); const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    assert.equal(out.status, 503, String(total));
    assert.deepEqual(out.body, { error: 'paused' });
    assert.equal(out.started, false);
    assert.deepEqual(calls.globalReads, [now]);
    assert.equal(calls.opened.length, 0);
    assert.equal(calls.meter.length, 0);
    assert.deepEqual(calls.global, []);
    assert.equal(calls.hit.length, 0);
    assert.equal(calls.acquire, 0);
    assert.equal(calls.released, 0);
    assert.equal(calls.logs.length, 1);
    assert.deepEqual([calls.logs[0].status, calls.logs[0].code, calls.logs[0].billedMicros], ['denied', 'paused', 0]);
  }
});

test('below the global daily ceiling the request streams and adds its billed amount to the global total', async () => {
  const { deps, calls } = fakeDeps({}, { globalDaily: async (at: Date) => { calls.globalReads.push(at); return CAP - 1; } }); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 200);
  assert.equal(out.events.at(-1).type, 'done');
  assert.deepEqual(calls.globalReads, [now]);
  assert.equal(calls.opened.length, 1);
  assert.equal(calls.meter.length, 1);
  assert.deepEqual(calls.global, [BILLED]);
  assert.deepEqual(calls.ceilingAlarms, []);
});

test('the global ceiling alarm fires once, only when this request crosses the ceiling', async () => {
  const cases: [number, any[][]][] = [
    [CAP + 100, [[]]], // crossed by this request
    [CAP, [[]]], // reached exactly by this request
    [CAP - 1, []], // still below
    [CAP + BILLED, []], // was already at the ceiling before this request
    [CAP + 5_000_000, []], // already above
  ];
  for (const [total, fired] of cases) {
    const { deps, calls } = fakeDeps({}, { addGlobalDaily: async (billed: number) => { calls.global.push(billed); return total; } });
    await converse(deps, caller, body(), fakeSink().sink);
    assert.deepEqual(calls.global, [BILLED], String(total));
    assert.deepEqual(calls.ceilingAlarms, fired, String(total));
    assert.deepEqual(calls.alarms, [], 'the per-user alarm is separate');
    assert.deepEqual(calls.levelAlarms, [], 'and the half and 80% levels were passed by earlier requests');
  }
});

test('half and 80% of the global daily ceiling are each reported once, by the request that takes the day\'s total across that level', async () => {
  const HALF = CAP / 2; const EIGHTY = CAP * 4 / 5;
  assert.deepEqual([HALF, EIGHTY], [5_000_000, 8_000_000], 'US$5 and US$8 with the shipped US$10 ceiling');
  const ROW = { loadConfig: async () => ({ ...DEFAULT_CONFIG, globalDailyCapMicros: 20_000_000 }) };
  const SMALL = { loadConfig: async () => ({ ...DEFAULT_CONFIG, globalDailyCapMicros: 1_000 }) };
  const cases: [string, Record<string, any>, number, string[], number][] = [
    // [label, config, the day's total after this request, the level metrics written, ceiling metrics written]
    ['below half', {}, HALF - 1, [], 0],
    ['half reached exactly', {}, HALF, ['GlobalDailyHalfReached'], 0],
    ['half crossed', {}, HALF + 100, ['GlobalDailyHalfReached'], 0],
    ['half was passed by an earlier request', {}, HALF + BILLED, [], 0],
    ['between the two', {}, EIGHTY - 1, [], 0],
    ['80% reached exactly', {}, EIGHTY, ['GlobalDaily80Reached'], 0],
    ['80% crossed', {}, EIGHTY + BILLED - 1, ['GlobalDaily80Reached'], 0],
    ['80% was passed by an earlier request', {}, EIGHTY + BILLED, [], 0],
    ['the ceiling alone', {}, CAP, [], 1],
    // The levels follow the config row.
    ['a US$20 ceiling: US$5 is no level', ROW, 5_000_000, [], 0],
    ['a US$20 ceiling: half is US$10', ROW, 10_000_000, ['GlobalDailyHalfReached'], 0],
    ['a US$20 ceiling: 80% is US$16', ROW, 16_000_000, ['GlobalDaily80Reached'], 0],
    // One charge that passes every level at once reports each of them, once.
    ['a ceiling smaller than one charge', SMALL, BILLED, ['GlobalDailyHalfReached', 'GlobalDaily80Reached'], 1],
  ];
  for (const [label, over, total, levels, ceilings] of cases) {
    const { deps, calls } = fakeDeps(over, { addGlobalDaily: async (billed: number) => { calls.global.push(billed); return total; } });
    await converse(deps, caller, body(), fakeSink().sink);
    assert.deepEqual(calls.global, [BILLED], label);
    assert.deepEqual(calls.levelAlarms, levels, label);
    assert.equal(calls.ceilingAlarms.length, ceilings, label);
  }
});


test('a failing global total read fails closed: 503 paused and no Bedrock call', async () => {
  const { deps, calls } = fakeDeps({}, { globalDaily: async () => { throw new Error('ddb down'); } }); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 503);
  assert.deepEqual(out.body, { error: 'paused' });
  assert.equal(out.started, false);
  assert.equal(calls.opened.length, 0);
  assert.equal(calls.meter.length, 0);
  assert.equal(calls.hit.length, 0);
  assert.equal(calls.logs.length, 1);
  assert.equal(calls.logs[0].code, 'paused');
});

test('a failing global counter write does not break the response, and a failing per-user counter still adds to the global total', async () => {
  {
    const { deps, calls } = fakeDeps({}, { addGlobalDaily: async () => { throw new Error('ddb down'); } }); const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    assert.equal(out.events.at(-1).type, 'done');
    assert.equal(out.ended, true);
    assert.equal(calls.meter.length, 1);
    assert.deepEqual(calls.daily, [BILLED]);
    assert.deepEqual(calls.ceilingAlarms, []);
    assert.equal(calls.released, 1);
    assert.equal(calls.logs.length, 1);
    assert.deepEqual([calls.logs[0].status, calls.logs[0].code], ['ok', null]);
  }
  {
    const { deps, calls } = fakeDeps({}, { addDaily: async () => { throw new Error('ddb down'); } }); const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    assert.equal(out.events.at(-1).type, 'done');
    assert.deepEqual(calls.global, [BILLED]);
  }
});

test('an unexpected throw becomes upstream_error before or after the stream starts', async () => {
  const early = fakeDeps({ loadUser: async () => { throw new Error('boom'); } }); const e = fakeSink();
  await converse(early.deps, caller, body(), e.sink);
  assert.equal(e.out.status, 502);
  assert.deepEqual(e.out.body, { error: 'upstream_error' });
  assert.equal(early.calls.released, 0);
  assert.equal(early.calls.logs.length, 1);

  const late = fakeDeps(); const l = fakeSink();
  late.deps.openStream = async () => (async function* () { yield text('a'); throw new Error('boom'); })();
  await converse(late.deps, caller, body(), l.sink);
  assert.deepEqual(l.out.events.at(-1), { type: 'error', code: 'upstream_error' });
  assert.equal(late.calls.released, 1);
});

test('logs never contain content, even from thrown errors', async (t) => {
  const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map(m => t.mock.method(console, m, () => {}));
  const consoleText = () => JSON.stringify(spies.flatMap(s => s.mock.calls.map(c => c.arguments)));

  const content = body({ system: 'SECRET-SYSTEM', messages: [{ role: 'user', content: [{ text: 'SECRET-PROMPT' }] }] });
  const runs: [string, Record<string, any>][] = [
    ['stream', { openStream: async () => from([text('SECRET-REPLY'), stop('end_turn'), usage(10, 5)]) }],
    ['loadUser', { loadUser: async () => { throw new Error('SECRET-ERROR'); } }],
    ['openStream', { openStream: async () => { throw named('ValidationException', 'SECRET-ECHO'); } }],
    ['midstream', { openStream: async () => thenFail([text('SECRET-REPLY')]) }],
    ['meter', { meter: async () => { throw new Error('SECRET-METER'); } }],
    // The automatic-trial paths: created, lost to a parallel request, and failing.
    ['trial', { ...NEW_USER, openStream: async () => from([text('SECRET-REPLY'), stop('end_turn'), usage(10, 5)]) }],
    ['trial-lost', { ...NEW_USER, createTrial: async () => false, loadGrants: async () => [] }],
    ['trial-error', { ...NEW_USER, createTrial: async () => { throw new Error('SECRET-TRIAL'); } }],
    ['trial-read-error', { ...NEW_USER, loadGrants: async () => { throw new Error('SECRET-GRANTS'); } }],
    // The daily limit on automatic trials: refused, and failing.
    ['trial-limit', { ...NEW_USER, reserveTrial: async () => false }],
    ['trial-limit-error', { ...NEW_USER, reserveTrial: async () => { throw new Error('SECRET-LIMIT'); } }],
  ];
  for (const [label, over] of runs) {
    const { deps, calls } = fakeDeps(over); const { sink } = fakeSink();
    await converse(deps, caller, content, sink);
    assert.equal(calls.logs.length, 1, label);
    assert.ok(!JSON.stringify(calls.logs).includes('SECRET'), label);
  }
  assert.ok(!consoleText().includes('SECRET'));
  // The only lines written straight to the console are the two trial events, each a user hash and a day.
  const lines = spies.flatMap(s => s.mock.calls.map(c => JSON.parse(c.arguments[0])));
  const created = { event: 'auto_trial_created', userHash: userHash('u1'), hkDay: '2026-11-15' };
  assert.deepEqual(lines, [created, { event: 'auto_trial_refused', reason: 'daily_limit', userHash: userHash('u1'), hkDay: '2026-11-15' }]);
});

test('the log module emits only closed shapes', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  assert.match(userHash('u1'), /^[0-9a-f]{16}$/);
  assert.notEqual(userHash('u1'), userHash('u2'));

  const entry = { userHash: userHash('u1'), workload: 'chat', modelId: 'm', status: 'ok', code: null, inputTokens: 1, outputTokens: 2, billedMicros: 3, latencyMs: 4, meterFailed: false, requestId: ID, appVersion: null };
  writeLog(entry);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), { event: 'converse', ...entry });
  // The optional keys are absent when they do not apply: never null.
  assert.ok(!/detail|fallback/.test(log.mock.calls[0].arguments[0]));

  writeDailyAlarmMetric('abc123', 'prod');
  const emf = JSON.parse(log.mock.calls[1].arguments[0]);
  assert.deepEqual(emf._aws.CloudWatchMetrics, [{ Namespace: 'Jarvis/AiProxy', Dimensions: [['Env']], Metrics: [{ Name: 'UserDailyHighSpend', Unit: 'Count' }] }]);
  assert.equal(typeof emf._aws.Timestamp, 'number');
  assert.equal(emf.Env, 'prod');
  assert.equal(emf.UserDailyHighSpend, 1);
  assert.equal(emf.userHash, 'abc123');
  // The metric it replaces is written nowhere.
  assert.deepEqual(Object.keys(emf).sort(), ['Env', 'UserDailyHighSpend', '_aws', 'userHash']);

  writeTrialLog({ event: 'auto_trial_created', userHash: 'abc123', hkDay: '2026-11-15' });
  writeTrialLog({ event: 'auto_trial_refused', reason: 'daily_limit', userHash: 'abc123', hkDay: '2026-11-15' });
  assert.deepEqual(log.mock.calls.slice(2).map(c => JSON.parse(c.arguments[0])), [
    { event: 'auto_trial_created', userHash: 'abc123', hkDay: '2026-11-15' },
    { event: 'auto_trial_refused', reason: 'daily_limit', userHash: 'abc123', hkDay: '2026-11-15' },
  ]);

  writeGlobalCeilingMetric('sandbox');
  const ceiling = JSON.parse(log.mock.calls[4].arguments[0]);
  assert.deepEqual(ceiling._aws.CloudWatchMetrics, [{ Namespace: 'Jarvis/AiProxy', Dimensions: [['Env']], Metrics: [{ Name: 'GlobalDailyCeilingReached', Unit: 'Count' }] }]);
  assert.equal(typeof ceiling._aws.Timestamp, 'number');
  // No user data: only the EMF envelope, the env dimension and the metric value.
  assert.deepEqual(Object.keys(ceiling).sort(), ['Env', 'GlobalDailyCeilingReached', '_aws']);
  assert.equal(ceiling.Env, 'sandbox');
  assert.equal(ceiling.GlobalDailyCeilingReached, 1);

  // The two earlier levels of the same total: the same shape under their own metric names.
  for (const name of ['GlobalDailyHalfReached', 'GlobalDaily80Reached']) {
    writeGlobalLevelMetric(name, 'prod');
    const level = JSON.parse(log.mock.calls.at(-1)!.arguments[0]);
    assert.deepEqual(level._aws.CloudWatchMetrics, [{ Namespace: 'Jarvis/AiProxy', Dimensions: [['Env']], Metrics: [{ Name: name, Unit: 'Count' }] }]);
    assert.equal(typeof level._aws.Timestamp, 'number');
    assert.deepEqual(Object.keys(level).sort(), ['Env', name, '_aws'].sort());
    assert.deepEqual([level.Env, level[name]], ['prod', 1]);
  }

  // The optional keys of the request line are written when they apply.
  const optional = { ...entry, detail: 'deadline', fallbackFrom: 'gpt-6-luna', fallbackReason: '401' };
  writeLog(optional);
  assert.deepEqual(JSON.parse(log.mock.calls.at(-1)!.arguments[0]), { event: 'converse', ...optional });
  // A request that ended before converse ran: its code and nothing else.
  writeEdgeLog('not_found');
  assert.equal(log.mock.calls.at(-1)!.arguments[0], '{"event":"edge","code":"not_found"}');
});

// ---- automatic trial ----

test('with the shipped config a new user gets no automatic trial: 402 not_entitled, no counter, no trial row, no model call', async () => {
  const { deps, calls } = fakeDeps({ ...NEW_USER, loadConfig: async () => DEFAULT_CONFIG }); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.deepEqual([out.status, out.body], [402, { error: 'not_entitled' }]);
  assert.deepEqual([calls.trialReads, calls.reserved.length, calls.trials.length, calls.opened.length], [0, 0, 0, 0]);
});

test('a signed-in user with no grant gets the automatic trial on their first request and is served', async () => {
  const { deps, calls } = fakeDeps(NEW_USER); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(calls.trialReads, 1, 'one strongly consistent re-read before writing');
  assert.deepEqual(calls.reserved, [['u1', '2026-11-15', 100]], 'one of the Hong Kong day\'s trials is taken before the write');
  assert.deepEqual(calls.trials, [{ userId: 'u1', grantId: 'auto-trial', type: 'trial', creditMicros: 1_000_000, validFrom: '2026-11-15T03:59:00.000Z', validUntil: '2026-12-15T04:00:00.000Z', createdAt: now.toISOString(), createdBy: 'auto-trial' }]);
  assert.equal(out.status, 200);
  assert.deepEqual(out.events.at(-1), { type: 'done', stopReason: 'end_turn', modelId: 'qwen.qwen3-32b-v1:0', inputTokens: 1000, outputTokens: 500, billedMicros: BILLED, period: { key: 'gauto-trial', usedMicros: BILLED, capMicros: 1_000_000 } });
  assert.equal(calls.meter[0].periodKey, 'gauto-trial');
});

test('an account that is not eligible (not on the waitlist) gets no trial: 402 not_entitled, no counter, no row, no model call', async () => {
  const { deps, calls } = fakeDeps({ ...NEW_USER, trialEligible: async (username: string) => { calls.eligible = [username]; return false; } }); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.deepEqual([out.status, out.body], [402, { error: 'not_entitled' }]);
  assert.deepEqual(calls.eligible, ['google_123'], 'asked with the Cognito username, the key AdminGetUser needs');
  assert.deepEqual([calls.trialReads, calls.reserved.length, calls.trials.length, calls.opened.length], [1, 0, 0, 0]);
});

test('eligibility is never asked for a user who already has a grant', async () => {
  const { deps, calls } = fakeDeps(); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 200);
  assert.equal(calls.eligible, undefined);
});

test('a user who already has the trial is served from it without another write', async () => {
  const { deps, calls } = fakeDeps({ loadUser: async () => ({ meta: undefined, grants: [TRIAL] }), periodUsed: async () => 999_999 }); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 200);
  assert.deepEqual([calls.trialReads, calls.reserved.length, calls.trials.length], [0, 0, 0]);
  assert.deepEqual(out.events.at(-1).period, { key: 'gauto-trial', usedMicros: 999_999 + BILLED, capMicros: 1_000_000 });
});

test('two first requests at the same moment write one trial and both are served from it', async () => {
  const rows: any[] = [];
  const shared = {
    ...NEW_USER,
    loadGrants: async () => rows.map(r => ({ ...r })),
    // DynamoDB refuses the second conditional put of the same key.
    createTrial: async (item: any) => { await null; if (rows.length > 0) return false; rows.push(item); return true; },
  };
  const a = fakeDeps(shared); const b = fakeDeps(shared);
  const sa = fakeSink(); const sb = fakeSink();
  await Promise.all([converse(a.deps, caller, body(), sa.sink), converse(b.deps, caller, body({ requestId: '2b4e28ba-2fa1-4d2b-a5e7-2c0d6f8b9a02' }), sb.sink)]);
  assert.equal(rows.length, 1);
  for (const { out } of [sa, sb]) {
    assert.equal(out.status, 200);
    assert.deepEqual(out.events.at(-1).period, { key: 'gauto-trial', usedMicros: BILLED, capMicros: 1_000_000 });
  }
});

test('the first request that loses the trial write to a request with a later clock is still served', async () => {
  const rows: any[] = [];
  const shared = {
    ...NEW_USER,
    loadGrants: async () => rows.map(r => ({ ...r })),
    createTrial: async (item: any) => { await null; if (rows.length > 0) return false; rows.push(item); return true; },
  };
  // The winner's clock is 250 ms ahead of the loser's.
  const winner = fakeDeps({ ...shared, now: () => new Date(now.getTime() + 250) }); const w = fakeSink();
  await converse(winner.deps, caller, body(), w.sink);
  const loser = fakeDeps(shared); const l = fakeSink();
  await converse(loser.deps, caller, body({ requestId: '2b4e28ba-2fa1-4d2b-a5e7-2c0d6f8b9a02' }), l.sink);
  assert.equal(rows.length, 1);
  assert.equal(w.out.status, 200);
  assert.equal(l.out.status, 200, JSON.stringify(l.out.body));
  assert.deepEqual(l.out.events.at(-1).period, { key: 'gauto-trial', usedMicros: BILLED, capMicros: 1_000_000 });
});

test('a trial user is still stopped by the global daily ceiling and by the kill switch', async () => {
  const ceiling = fakeDeps(NEW_USER, { globalDaily: async () => DEFAULT_CONFIG.globalDailyCapMicros }); const c = fakeSink();
  await converse(ceiling.deps, caller, body(), c.sink);
  assert.deepEqual([c.out.status, c.out.body], [503, { error: 'paused' }]);
  assert.equal(ceiling.calls.opened.length, 0);

  // The budget kill switch attaches a Deny on bedrock:InvokeModel*, which Bedrock reports as AccessDeniedException.
  const killed = fakeDeps({ ...NEW_USER, openStream: async () => { throw named('AccessDeniedException'); } }); const k = fakeSink();
  await converse(killed.deps, caller, body(), k.sink);
  assert.deepEqual([k.out.status, k.out.body], [502, { error: 'model_unavailable' }]);
  assert.equal(killed.calls.meter.length, 0);
});

test('when the day\'s automatic trials are all given, a new user is answered 402 not_entitled with the detail trial_daily_limit: no trial row, no model call', async () => {
  const { deps, calls } = fakeDeps({ ...NEW_USER, reserveTrial: async (...args: any[]) => { calls.reserved.push(args); return false; } }); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.deepEqual([out.status, out.body], [402, { error: 'not_entitled', detail: 'trial_daily_limit' }]);
  assert.deepEqual(calls.reserved, [['u1', '2026-11-15', 100]]);
  assert.deepEqual([calls.trials.length, calls.opened.length, calls.meter.length], [0, 0, 0]);
  assert.deepEqual(calls.logs.map((l: any) => [l.status, l.code, l.detail]), [['denied', 'not_entitled', 'trial_daily_limit']]);
});

test('the detail goes only with not_entitled: a user whose trial ended and who has top-up credit is refused or served on the credit alone', async () => {
  const ended = { loadUser: async () => ({ meta: undefined, grants: [{ ...TRIAL, validUntil: '2026-11-10T00:00:00.000Z' }] }), loadConfig: async () => NO_TRIALS, periodUsed: async () => 0 };
  // Credit below the request's maximum: the refusal is about the credit.
  const short = creditFixture([['cs_a', 100, '2026-11-01T00:00:00.000Z']]);
  const refused = fakeDeps({ ...ended, credits: short.credits }); const r = fakeSink();
  await converse(refused.deps, caller, body(), r.sink);
  assert.deepEqual([r.out.status, r.out.body], [402, { error: 'insufficient_credit', balanceMicros: 100, requiredMicros: MAX_COST }]);
  assert.ok(!('detail' in refused.calls.logs[0]));
  // Enough credit: served, and nothing about the ended trial is logged.
  const funded = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  const served = fakeDeps({ ...ended, credits: funded.credits }); const s = fakeSink();
  await converse(served.deps, caller, body(), s.sink);
  assert.equal(s.out.events.at(-1).type, 'done');
  assert.deepEqual([served.calls.logs[0].status, 'detail' in served.calls.logs[0]], ['ok', false]);
  // A debt is answered as a debt, whatever happened to the trial.
  const owing = creditFixture([], { debtMicros: 5 });
  const debt = fakeDeps({ ...ended, credits: owing.credits }); const d = fakeSink();
  await converse(debt.deps, caller, body(), d.sink);
  assert.deepEqual(d.out.body, { error: 'settle_balance', debtMicros: 5 });
});

test('the day\'s limit comes from the config row, and a user with a grant never takes one of the day\'s trials', async () => {
  const two = fakeDeps({ ...NEW_USER, loadConfig: async () => ({ ...TRIALS_ON, autoTrialMaxPerDay: 2 }) }); const t = fakeSink();
  await converse(two.deps, caller, body(), t.sink);
  assert.deepEqual(two.calls.reserved, [['u1', '2026-11-15', 2]]);

  // The strongly consistent re-read finds a grant the first read missed: the counter is left alone.
  const founder = grant({ grantId: 'g-founder' });
  const missed = fakeDeps({ ...NEW_USER, loadGrants: async () => [founder] }); const m = fakeSink();
  await converse(missed.deps, caller, body(), m.sink);
  assert.equal(m.out.status, 200);
  assert.deepEqual([missed.calls.reserved.length, missed.calls.trials.length], [0, 0]);
});

test('a failing counter update refuses the request and writes no trial', async () => {
  const { deps, calls } = fakeDeps({ ...NEW_USER, reserveTrial: async () => { throw new Error('ddb unavailable'); } }); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.deepEqual([out.status, out.body], [502, { error: 'upstream_error' }]);
  assert.deepEqual([calls.trials.length, calls.opened.length], [0, 0]);
});

test('a failing trial write refuses the request and never reaches Bedrock', async () => {
  const { deps, calls } = fakeDeps({ ...NEW_USER, createTrial: async () => { throw new Error('ddb unavailable'); } }); const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.deepEqual([out.status, out.body], [502, { error: 'upstream_error' }]);
  assert.equal(calls.opened.length, 0);
});

test('a bad request never creates a trial', async () => {
  const { deps, calls } = fakeDeps(NEW_USER); const { out, sink } = fakeSink();
  await converse(deps, caller, '{', sink);
  assert.equal(out.status, 400);
  assert.deepEqual([calls.trialReads, calls.reserved.length, calls.trials.length], [0, 0, 0]);
});

test('a used-up trial stays used up when its row is re-created under the same id, and a second write of that id is refused', async () => {
  // The period counter lives under the grant id, so a fresh row with new dates still meets the old usage.
  const recreated = { ...TRIAL, validFrom: '2026-11-14T00:00:00.000Z', validUntil: '2026-12-14T00:00:00.000Z', createdAt: '2026-11-14T00:00:00.000Z' };
  const asked: string[] = [];
  const { deps, calls } = fakeDeps({ loadUser: async () => ({ meta: undefined, grants: [recreated] }), periodUsed: async (_u: string, key: string) => { asked.push(key); return 1_000_000; } });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.deepEqual([out.status, out.body], [402, { error: 'trial_credit_used' }]);
  assert.deepEqual(asked, ['gauto-trial']);
  assert.deepEqual([calls.trials.length, calls.opened.length], [0, 0]);
});

test('a trial that is used up and expired answers not_entitled without reading usage or writing a trial', async () => {
  const expired = { ...TRIAL, validUntil: '2026-11-15T04:00:00.000Z' };
  let usageReads = 0;
  const { deps, calls } = fakeDeps({ loadUser: async () => ({ meta: undefined, grants: [expired] }), periodUsed: async () => { usageReads++; return 5_000_000; } });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.deepEqual([out.status, out.body], [402, { error: 'not_entitled', detail: 'trial_ended' }]);
  assert.deepEqual([usageReads, calls.trialReads, calls.trials.length, calls.opened.length], [0, 0, 0, 0]);
});

// ---- SSE keep-alive ----

/** Lets everything that is ready to run, run. Timers are mocked in these tests, so time moves only on tick(). */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
/** Moves the mocked clock one keep-alive interval at a time: one tick() runs a timer set inside a callback only on the next tick. */
const intervals = (t: any, count: number) => { for (let i = 0; i < count; i++) t.mock.timers.tick(KEEP_ALIVE_MS); };
function gate() {
  let open!: () => void;
  const closed = new Promise<void>(resolve => { open = resolve; });
  return { closed, open };
}
const TOOLS = { tools: [{ toolSpec: { name: 'search_mail', inputSchema: { json: { type: 'object' } } } }] };
// DeepSeek with tools is the mode that holds every event until the reply is complete.
const HELD = { loadConfig: async () => ({ ...DEFAULT_CONFIG, models: { ...DEFAULT_CONFIG.models, chat: { primary: 'deepseek.v3.2', fallback: null } } }) };

test('the keep-alive interval is 15 seconds', () => assert.equal(KEEP_ALIVE_MS, 15_000));

test('a held reply that takes longer than the interval sends keep-alive comments before its first data event, and none after done', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const model = gate();
  const { deps } = fakeDeps({ ...HELD, openStream: async () => (async function* () { yield text('held'); await model.closed; yield stop('end_turn'); yield usage(10, 5); })() });
  const { out, sink } = fakeSink();
  const run = converse(deps, caller, body({ tools: TOOLS }), sink);
  await settle();
  assert.deepEqual(out.timeline, ['start'], 'the stream is open and nothing has been sent');

  t.mock.timers.tick(KEEP_ALIVE_MS - 1);
  assert.deepEqual(out.timeline, ['start']);
  t.mock.timers.tick(1);
  assert.deepEqual(out.timeline, ['start', 'keep-alive']);
  intervals(t, 2);
  assert.deepEqual(out.timeline, ['start', 'keep-alive', 'keep-alive', 'keep-alive'], 'one per quiet interval');

  model.open();
  await run;
  assert.deepEqual(out.timeline, ['start', 'keep-alive', 'keep-alive', 'keep-alive', 'delta', 'done', 'end']);
  // A keep-alive is not an event: the client sees the same events as without it.
  assert.deepEqual(out.events.map((e: any) => e.type), ['delta', 'done']);
  intervals(t, 10);
  assert.deepEqual(out.timeline.at(-1), 'end', 'nothing is written after the stream ends');
  assert.equal(out.timeline.filter((x: string) => x === 'keep-alive').length, 3);
});

test('in pass-through mode a keep-alive is sent only after 15 quiet seconds: every event sent starts the wait again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = gate(); const second = gate();
  const { deps } = fakeDeps({ openStream: async () => (async function* () { yield text('a'); await first.closed; yield text('b'); await second.closed; yield stop('end_turn'); yield usage(10, 5); })() });
  const { out, sink } = fakeSink();
  const run = converse(deps, caller, body(), sink);
  await settle();
  assert.deepEqual(out.timeline, ['start', 'delta']);

  t.mock.timers.tick(10_000);
  first.open();
  await settle();
  assert.deepEqual(out.timeline, ['start', 'delta', 'delta']);
  t.mock.timers.tick(10_000);
  assert.deepEqual(out.timeline, ['start', 'delta', 'delta'], '20 s since the stream opened, but only 10 s since the last event');
  t.mock.timers.tick(5_000);
  assert.deepEqual(out.timeline, ['start', 'delta', 'delta', 'keep-alive']);

  second.open();
  await run;
  assert.deepEqual(out.timeline, ['start', 'delta', 'delta', 'keep-alive', 'done', 'end']);
  intervals(t, 10);
  assert.equal(out.timeline.at(-1), 'end');
});

test('the keep-alive timer is cleared when the upstream fails, in every way a stream can fail', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failures: [string, (wait: Promise<void>) => AsyncIterable<any>, any][] = [
    ['an exception event', wait => (async function* () { yield text('a'); await wait; yield { modelStreamErrorException: {} }; })(), {}],
    ['a thrown error', wait => (async function* () { yield text('a'); await wait; throw new Error('boom'); })(), {}],
    ['a held reply that fails', wait => (async function* () { yield text('a'); await wait; throw new Error('boom'); })(), { ...HELD, tools: true }],
  ];
  for (const [label, stream, { tools, ...over }] of failures) {
    const model = gate();
    const { deps } = fakeDeps({ ...over, openStream: async () => stream(model.closed) });
    const { out, sink } = fakeSink();
    const run = converse(deps, caller, body(tools ? { tools: TOOLS } : {}), sink);
    await settle();
    t.mock.timers.tick(KEEP_ALIVE_MS);
    assert.equal(out.timeline.at(-1), 'keep-alive', label);
    model.open();
    await run;
    assert.deepEqual(out.timeline.slice(-2), ['error', 'end'], label);
    const length = out.timeline.length;
    intervals(t, 10);
    assert.equal(out.timeline.length, length, `${label}: nothing after the error`);
  }

  // A failure outside the model stream, after the stream opened, ends the same way.
  const model = gate();
  const { deps } = fakeDeps({ openStream: async () => (async function* () { yield text('a'); await model.closed; yield stop('end_turn'); yield usage(10, 5); })() });
  let clock = 0;
  deps.now = () => { if (clock++ > 2) throw new Error('clock failed'); return now; };
  const { out, sink } = fakeSink();
  const run = converse(deps, caller, body(), sink);
  await settle();
  model.open();
  await run.catch(() => {});
  const length = out.timeline.length;
  intervals(t, 10);
  assert.equal(out.timeline.length, length, 'no keep-alive after an unexpected failure');
  assert.ok(!out.timeline.slice(out.timeline.indexOf('end')).includes('keep-alive'));
});

test('a request refused before the stream opens never starts the keep-alive', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const runs: [string, Record<string, any>][] = [
    ['not entitled', { loadUser: async () => ({ meta: undefined, grants: [] }), loadConfig: async () => NO_TRIALS }],
    ['both models unavailable', { openStream: async () => { throw named('AccessDeniedException'); } }],
    ['bad request', {}],
  ];
  for (const [label, over] of runs) {
    const { deps } = fakeDeps(over); const { out, sink } = fakeSink();
    await converse(deps, caller, label === 'bad request' ? '{' : body(), sink);
    intervals(t, 10);
    assert.deepEqual(out.timeline, [], label);
    assert.notEqual(out.status, 200, label);
  }
});

test('once the client is gone the keep-alive stops, while the request is still metered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // The sink reports a closed stream by returning false, or by throwing.
  for (const gone of [() => false, () => { throw new Error('write after end'); }]) {
    const model = gate();
    let pings = 0;
    const { deps, calls } = fakeDeps({ openStream: async () => (async function* () { yield text('a'); await model.closed; yield stop('end_turn'); yield usage(10, 5); })() });
    const { sink } = fakeSink({ keepAlive: () => { pings++; return gone(); } });
    const run = converse(deps, caller, body(), sink);
    await settle();
    t.mock.timers.tick(KEEP_ALIVE_MS);
    assert.equal(pings, 1);
    intervals(t, 10);
    assert.equal(pings, 1, 'no second attempt on a closed stream');
    model.open();
    await run;
    assert.equal(calls.meter.length, 1);
  }
});

test('the keep-alive carries nothing and logs nothing: it is asked for with no arguments, and no line is written for it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const model = gate();
  const seen: any[][] = [];
  const printed: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error'] as const) t.mock.method(console, method, (...args: any[]) => { printed.push(args.join(' ')); });
  const { deps, calls } = fakeDeps({ openStream: async () => (async function* () { yield text('SECRET-REPLY'); await model.closed; yield stop('end_turn'); yield usage(10, 5); })() });
  const { sink } = fakeSink({ keepAlive: (...args: any[]) => { seen.push(args); return true; } });
  const run = converse(deps, caller, body({ messages: [{ role: 'user', content: [{ text: 'SECRET-PROMPT' }] }] }), sink);
  await settle();
  intervals(t, 2);
  assert.deepEqual(printed, [], 'a keep-alive prints nothing');
  assert.deepEqual(calls.logs, [], 'and writes no request log line');
  model.open();
  await run;
  assert.deepEqual(seen, [[], []]);
  assert.deepEqual(printed, []);
  // One request, one log line, as without keep-alives; neither the prompt nor the reply is in it.
  assert.equal(calls.logs.length, 1);
  assert.ok(!JSON.stringify(calls.logs).includes('SECRET'));
});

test('every keep-alive timer is unreferenced and cleared, so it can neither keep the Lambda alive nor fire after the request', async (t) => {
  // Real timers here: the handles themselves are inspected.
  const created: any[] = []; const cleared = new Set<any>();
  const realSet = globalThis.setTimeout; const realClear = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn: any, ms: number, ...args: any[]) => {
    const handle = realSet(fn, ms, ...args);
    if (ms === KEEP_ALIVE_MS) created.push(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle: any) => { cleared.add(handle); realClear(handle); });

  const runs: [string, Record<string, any>, Record<string, any>][] = [
    ['done', { openStream: async () => from([text('a'), text('b'), stop('end_turn'), usage(10, 5)]) }, {}],
    ['held', { ...HELD, openStream: async () => from([text('a'), stop('end_turn'), usage(10, 5)]) }, { tools: TOOLS }],
    ['upstream failure', { openStream: async () => thenFail([text('a')]) }, {}],
    ['client gone', { openStream: async () => from([text('a'), stop('end_turn'), usage(10, 5)]) }, {}],
  ];
  for (const [label, over, request] of runs) {
    created.length = 0; cleared.clear();
    const { deps } = fakeDeps(over);
    const gone = () => { throw new Error('write after end'); };
    const { sink } = fakeSink(label === 'client gone' ? { start: gone, send: gone, end: gone } : {});
    await converse(deps, caller, body(request), sink);
    assert.ok(created.length >= 2, `${label}: a timer when the stream opens and after each event`);
    for (const handle of created) {
      assert.equal(handle.hasRef(), false, `${label}: unreferenced`);
      assert.ok(cleared.has(handle), `${label}: cleared`);
    }
  }
});

test('nothing follows done or error, even when the work after the last event is slow', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [last, stream] of [['done', () => from([text('a'), stop('end_turn'), usage(10, 5)])], ['error', () => thenFail([text('a')])]] as const) {
    const lease = gate();
    const { deps } = fakeDeps({ openStream: async () => stream() }, { release: async () => { await lease.closed; } });
    const { out, sink } = fakeSink();
    const run = converse(deps, caller, body(), sink);
    await settle();
    assert.deepEqual(out.timeline, ['start', 'delta', last, 'end'], 'the reply is complete; only the lease release is still running');
    intervals(t, 3);
    assert.deepEqual(out.timeline, ['start', 'delta', last, 'end'], `no keep-alive after ${last}`);
    lease.open();
    await run;
    intervals(t, 3);
    assert.deepEqual(out.timeline, ['start', 'delta', last, 'end']);
  }
});

// ---- top-up credit ----

const { fundedWrites, knownCost } = loadTs('lambda/ai-proxy/store.ts');
const creditStore = loadTs('lambda/ai-proxy/credit-store.ts');
const { maxBilledMicros } = loadTs('lambda/ai-proxy/pricing.ts');
const require = createRequire(import.meta.url);
const { createFakeDynamo } = require('../../test-support/fake-dynamo.cjs');

/** The credit deps as createDeps wires them, on in-memory tables. `lots` are [id, remaining micros, purchase date]. */
function creditFixture(lots: [string, number, string][] = [], account: Record<string, unknown> = {}) {
  const db = createFakeDynamo({ credits: { key: ['pk', 'sk'], indexes: { 'due-index': ['due', 'dueAt'] } }, usage: { key: ['userId', 'sk'] }, period: { key: ['userId', 'periodKey'] } });
  const store = { db, table: 'credits', sleep: async () => {} };
  if (lots.length > 0 || Object.keys(account).length > 0) db.seed('credits', { pk: 'user#u1', sk: 'a#acct', userId: 'u1', version: 1, debtMicros: 0, disputes: [], ...account });
  for (const [lotId, remainingMicros, purchasedAt] of lots) {
    const expiresAt = `${Number(purchasedAt.slice(0, 4)) + 1}${purchasedAt.slice(4)}`;
    db.seed('credits', {
      pk: 'user#u1', sk: `a#lot#${lotId}`, userId: 'u1', lotId, paymentIntentId: `pi_${lotId}`, hkdPaidCents: 5_000, rateE4: 78_000, usdMicros: 6_410_256, remainingMicros,
      refundedCents: 0, refundedMicros: 0, expiredMicros: 0, expiredReturnedMicros: 0, debtPaidMicros: 0, purchasedAt, expiresAt, due: 'lot', dueAt: expiresAt,
    });
  }
  const credits = {
    load: (userId: string) => creditStore.loadState(store, userId),
    reserve: (userId: string, request: any, at: Date) => creditStore.reserveCredit(store, userId, request, at),
    settle: (record: any, rate: number, at: Date) => creditStore.settleCredit(store, record.userId, record.requestId, record.billedMicros, at,
      (split: any, creditCentsE8: number) => fundedWrites({ usage: 'usage', period: 'period' }, record, split, creditCentsE8, rate, null)),
    release: (userId: string, requestId: string, at: Date) => creditStore.releaseCredit(store, userId, requestId, at),
    keepCost: async (reservation: any, record: any) => { await creditStore.keepKnownCost(store, record.userId, reservation, knownCost(record)); },
  };
  const lot = (lotId: string) => db.item('credits', { pk: 'user#u1', sk: `a#lot#${lotId}` });
  const holds = () => db.all('credits').filter((row: any) => row.sk.startsWith('a#res#'));
  return { db, store, credits, lot, holds };
}

/** Signed in, no grant, no automatic trial: only top-up credit can pay. */
const TOPUP_ONLY = { loadUser: async () => ({ meta: undefined, grants: [] }), loadConfig: async () => NO_TRIALS, periodUsed: async () => 0 };
const MAX_COST = maxBilledMicros(Buffer.byteLength(body()), 2048, [DEFAULT_CONFIG.prices['qwen.qwen3-32b-v1:0'], DEFAULT_CONFIG.prices['deepseek.v3.2']], 20_000);

test('a user with only top-up credit is served: the most the request can cost is held first, then the real cost is taken', async () => {
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  let heldWhileOpen: any[] = [];
  const { deps, calls } = fakeDeps({
    ...TOPUP_ONLY, credits: fixture.credits,
    openStream: async () => { heldWhileOpen = fixture.holds(); return from([text('答案'), stop('end_turn'), usage(1000, 500)]); },
  });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 200);
  // Before Bedrock is called the hold exists, for the full maximum.
  assert.equal(heldWhileOpen.length, 1);
  assert.deepEqual([heldWhileOpen[0].requestId, heldWhileOpen[0].totalMicros, heldWhileOpen[0].holds, heldWhileOpen[0].allowanceMicros], [ID, MAX_COST, [{ lotId: 'cs_a', micros: MAX_COST }], 0]);
  // After: the real cost is gone from the lot and the hold with it.
  assert.equal(fixture.lot('cs_a').remainingMicros, 6_410_256 - BILLED);
  assert.deepEqual(fixture.holds(), []);
  assert.deepEqual(calls.meter, [], 'the usage is written with the debit, not by the allowance meter');
  const row = fixture.db.all('usage')[0];
  assert.deepEqual([row.sk, row.billedMicros, row.allowanceMicros, row.topupMicros, row.unfundedMicros, row.estimated, row.periodKey], [`${now.toISOString()}#${ID}`, BILLED, 0, BILLED, 0, false, 'm2026-11']);
  // The period counts the request under top-up; the allowance figure does not move.
  assert.deepEqual(fixture.db.item('period', { userId: 'u1', periodKey: 'm2026-11' }), {
    userId: 'u1', periodKey: 'm2026-11', billedMicros: 0, topupMicros: BILLED, unfundedMicros: 0, debtMicros: 0, costMicros: 545, requests: 1, billed_chat: BILLED, requests_chat: 1,
    credit_chat: BILLED, creditCentsE8_chat: BILLED * 78_000, updatedAt: now.toISOString(), hkdRateE4: 78_000,
  });
  assert.deepEqual(out.events.at(-1), { type: 'done', stopReason: 'end_turn', modelId: 'qwen.qwen3-32b-v1:0', inputTokens: 1000, outputTokens: 500, billedMicros: BILLED, period: { key: 'm2026-11', usedMicros: 0, capMicros: 0 } });
  assert.deepEqual([calls.daily, calls.global], [[BILLED], [BILLED]], 'the daily ceilings count top-up spend too');
  assert.equal(calls.logs[0].meterFailed, false);
});

test('an override holds top-up credit for the dearest model that may serve the request, names the direct model, and takes its real cost', async () => {
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  let heldWhileOpen: any[] = [];
  const { deps } = fakeDeps({
    ...TOPUP_ONLY, credits: fixture.credits, loadOverride: async () => 'claude-haiku-5-5',
    openStream: async () => { heldWhileOpen = fixture.holds(); return from([text('ok'), stop('end_turn'), usage(1000, 500)]); },
  });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  // The Bedrock fallbacks may still serve it, and DeepSeek at 2x is the dearest of the three, so the hold is unchanged.
  assert.equal(heldWhileOpen.length, 1);
  assert.deepEqual([heldWhileOpen[0].totalMicros, heldWhileOpen[0].modelId], [MAX_COST, 'claude-haiku-5-5']);
  assert.equal(out.events.at(-1).billedMicros, 525);
  assert.equal(fixture.lot('cs_a').remainingMicros, 6_410_256 - 525);
  const row = fixture.db.all('usage')[0];
  assert.deepEqual([row.modelId, row.region, row.costMicros, row.billedMicros, row.topupMicros], ['claude-haiku-5-5', 'anthropic-api', 350, 525, 525]);
});

test('a spend spanning the allowance and two lots is paid allowance first, then the lots by earliest expiry', async () => {
  // 300 micros of allowance left; the lot that expires first has 500; the request is billed 1,090.
  const fixture = creditFixture([['cs_later', 6_000_000, '2026-11-10T00:00:00.000Z'], ['cs_first', 500, '2026-10-01T00:00:00.000Z']]);
  const { deps, calls } = fakeDeps({ credits: fixture.credits, periodUsed: async () => 20_000_000 - 300 });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 200);
  assert.deepEqual([fixture.lot('cs_first').remainingMicros, fixture.lot('cs_later').remainingMicros], [0, 6_000_000 - 290]);
  const row = fixture.db.all('usage')[0];
  assert.deepEqual([row.billedMicros, row.allowanceMicros, row.topupMicros, row.unfundedMicros], [BILLED, 300, 790, 0]);
  const period = fixture.db.item('period', { userId: 'u1', periodKey: 'm2026-11' });
  assert.deepEqual([period.billedMicros, period.topupMicros, period.billed_chat], [300, 790, BILLED]);
  assert.deepEqual(out.events.at(-1).period, { key: 'm2026-11', usedMicros: 20_000_000, capMicros: 20_000_000 });
  assert.deepEqual(calls.meter, []);
  assert.deepEqual(fixture.holds(), []);
  assert.equal(fixture.lot('cs_first').due, undefined, 'an emptied lot leaves the expiry index');
});

test('while the allowance covers the whole maximum, lots are neither held nor touched', async () => {
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  const writes = () => fixture.db.log.filter((entry: any) => entry.kind !== 'Query').length;
  const { deps, calls } = fakeDeps({ credits: fixture.credits });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 200);
  assert.equal(writes(), 0);
  assert.equal(calls.meter.length, 1);
  assert.equal(fixture.lot('cs_a').remainingMicros, 6_410_256);
});

test('top-up refusals never call Bedrock: not enough credit, a debt, an open dispute, an expired lot', async () => {
  const cases: [string, any, Record<string, any>, number, Record<string, unknown>][] = [
    ['credit below the maximum', creditFixture([['cs_a', 100, '2026-11-01T00:00:00.000Z']]), TOPUP_ONLY, 402, { error: 'insufficient_credit', balanceMicros: 100, requiredMicros: MAX_COST }],
    ['a debt, even with a grant', creditFixture([], { debtMicros: 3_000_000 }), {}, 402, { error: 'settle_balance', debtMicros: 3_000_000 }],
    ['a debt and credit', creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']], { debtMicros: 1 }), TOPUP_ONLY, 402, { error: 'settle_balance', debtMicros: 1 }],
    ['an open dispute, even with a grant', creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']], { disputes: ['dp_1'] }), {}, 403, { error: 'suspended' }],
    // Bought on 14 November 2025, so it expired the day before this request: computed when the request is made.
    ['an expired lot', creditFixture([['cs_old', 6_410_256, '2025-11-14T00:00:00.000Z']]), TOPUP_ONLY, 402, { error: 'not_entitled' }],
    ['a used-up trial and no credit', creditFixture(), { loadUser: async () => ({ meta: undefined, grants: [TRIAL] }), loadConfig: async () => NO_TRIALS, periodUsed: async () => 1_000_000 }, 402, { error: 'trial_credit_used' }],
    ['paused, credit only', creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]), { ...TOPUP_ONLY, loadConfig: async () => ({ ...NO_TRIALS, globalPause: true }) }, 503, { error: 'paused' }],
  ];
  for (const [label, fixture, over, status, expected] of cases) {
    const { deps, calls } = fakeDeps({ ...over, credits: fixture.credits });
    const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    assert.equal(out.status, status, label);
    assert.deepEqual(out.body, expected, label);
    assert.equal(calls.opened.length, 0, label);
    assert.deepEqual(fixture.holds(), [], label);
    assert.deepEqual(calls.logs.map((entry: any) => [entry.status, entry.code]), [['denied', expected.error]], label);
  }
});

test('a used-up trial with top-up credit keeps working, and the trial figure does not move', async () => {
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  const { deps } = fakeDeps({ loadUser: async () => ({ meta: undefined, grants: [TRIAL] }), loadConfig: async () => NO_TRIALS, periodUsed: async () => 1_000_000, credits: fixture.credits });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 200);
  assert.equal(fixture.lot('cs_a').remainingMicros, 6_410_256 - BILLED);
  assert.deepEqual(out.events.at(-1).period, { key: 'gauto-trial', usedMicros: 1_000_000, capMicros: 1_000_000 });
});

test('a Pro subscriber with no grant and no top-up chats on the HK$50 allowance of the Stripe period', async () => {
  const fixture = creditFixture();
  const { deps, calls } = fakeDeps({ loadUser: async () => ({ meta: PRO, grants: [] }), loadConfig: async () => DEFAULT_CONFIG, periodUsed: async () => 0, credits: fixture.credits });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 200);
  assert.deepEqual(out.events.at(-1).period, { key: 's2026-11-03T00:00:00.000Z', usedMicros: BILLED, capMicros: 6_410_256 });
  assert.deepEqual([calls.meter.length, calls.meter[0].periodKey, calls.meter[0].billedMicros], [1, 's2026-11-03T00:00:00.000Z', BILLED], 'counted on the allowance');
  assert.deepEqual(fixture.holds(), [], 'no top-up credit is involved');
});

test('a Pro subscriber past the allowance is paid by top-up credit, then refused when it cannot cover the request', async () => {
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  const used = { loadUser: async () => ({ meta: PRO, grants: [] }), loadConfig: async () => DEFAULT_CONFIG, periodUsed: async () => 6_410_256 };
  const { deps, calls } = fakeDeps({ ...used, credits: fixture.credits });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 200);
  assert.equal(fixture.lot('cs_a').remainingMicros, 6_410_256 - BILLED);
  const row = fixture.db.all('usage')[0];
  assert.deepEqual([row.allowanceMicros, row.topupMicros, row.periodKey], [0, BILLED, 's2026-11-03T00:00:00.000Z']);
  assert.deepEqual(calls.meter, [], 'nothing more is counted on the allowance');
  // Credit below the request's maximum: refused with the existing code, and Bedrock is not called.
  const short = creditFixture([['cs_b', 100, '2026-11-01T00:00:00.000Z']]);
  const refused = fakeDeps({ ...used, credits: short.credits });
  const { out: shortOut, sink: shortSink } = fakeSink();
  await converse(refused.deps, caller, body(), shortSink);
  assert.deepEqual([shortOut.status, shortOut.body], [402, { error: 'insufficient_credit', balanceMicros: 100, requiredMicros: MAX_COST }]);
  assert.equal(refused.calls.opened.length, 0);
});

test('credit taken by something else between admission and the hold refuses the request before Bedrock is called', async () => {
  const fixture = creditFixture([['cs_a', 20_000, '2026-11-01T00:00:00.000Z']]);
  const other = { requestId: 'other', periodKey: 'm2026-11', allowanceMicros: 0, lotMicros: 15_000, exact: true, workload: 'chat', modelId: 'm', requestBytes: 1, maxTokens: 1, appVersion: null };
  const { deps, calls } = fakeDeps({ ...TOPUP_ONLY, credits: fixture.credits }, { claim: async () => { await fixture.credits.reserve('u1', other, now); return true; } });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 402);
  assert.deepEqual(out.body, { error: 'insufficient_credit', balanceMicros: 5_000, requiredMicros: MAX_COST });
  assert.equal(calls.opened.length, 0);
  assert.deepEqual(fixture.holds().map((row: any) => row.requestId), ['other']);
  assert.equal(calls.released, 1, 'the in-flight slot is given back');
});

test('a request that is not billed gives its hold back in full: the model cannot be opened, or it produces nothing', async () => {
  const runs: [string, Record<string, any>, number][] = [
    ['both models fail to open', { openStream: async () => { throw named('ThrottlingException'); } }, 429],
    ['nothing streamed and no usage', { openStream: async () => from([stop('end_turn')]) }, 200],
  ];
  for (const [label, over, status] of runs) {
    const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
    const { deps } = fakeDeps({ ...TOPUP_ONLY, credits: fixture.credits, ...over });
    const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    assert.equal(out.status, status, label);
    assert.deepEqual(fixture.holds(), [], label);
    assert.equal(fixture.lot('cs_a').remainingMicros, 6_410_256, label);
    assert.deepEqual(fixture.db.all('usage'), [], label);
  }
});

test('a reply cut off mid-stream is billed for what was streamed, from the hold', async () => {
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  const { deps } = fakeDeps({ ...TOPUP_ONLY, credits: fixture.credits, openStream: async () => thenFail([text('partial')]) });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.events.at(-1).type, 'error');
  const row = fixture.db.all('usage')[0];
  assert.equal(row.status, 'error');
  assert.ok(row.topupMicros > 0);
  assert.equal(fixture.lot('cs_a').remainingMicros, 6_410_256 - row.topupMicros);
  assert.deepEqual(fixture.holds(), []);
});

test('a settlement that cannot be written leaves the hold for the sweep, with the real cost kept on it, and reports the failure', async () => {
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  let attempts = 0;
  const { deps, calls } = fakeDeps({ ...TOPUP_ONLY, credits: { ...fixture.credits, settle: async () => { attempts++; throw new Error('SECRET-SETTLE'); } } });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(attempts, 2, 'tried twice, as the allowance meter is');
  assert.equal(out.events.at(-1).type, 'done', 'the reply was already served');
  assert.equal(calls.logs[0].meterFailed, true);
  assert.ok(!JSON.stringify(calls.logs).includes('SECRET'));
  // Not released: releasing would make the request free. Nothing is charged yet.
  const [hold] = fixture.holds();
  assert.equal(fixture.holds().length, 1);
  assert.equal(hold.totalMicros, MAX_COST);
  assert.equal(fixture.lot('cs_a').remainingMicros, 6_410_256);
  assert.deepEqual(fixture.db.all('usage'), []);
  // The hold now carries what the request really used, so the sweep charges exactly that and not an estimate.
  assert.deepEqual({ ...hold.knownCost, latencyMs: 0 }, { modelId: 'qwen.qwen3-32b-v1:0', region: 'ap-northeast-1', inputTokens: 1000, outputTokens: 500, costMicros: 545, billedMicros: BILLED, status: 'ok', latencyMs: 0 });
  // Still the same hold, in the index the sweep reads, and the account row was not touched.
  const { knownCost: kept, ...rest } = hold;
  assert.deepEqual(Object.keys(rest).sort(), ['allowanceMicros', 'appVersion', 'createdAt', 'due', 'dueAt', 'holds', 'maxTokens', 'modelId', 'periodKey', 'pk', 'requestBytes', 'requestId', 'sk', 'totalMicros', 'userId', 'workload']);
  assert.deepEqual([rest.due, rest.dueAt], ['res', rest.createdAt]);
  assert.equal(fixture.db.item('credits', { pk: 'user#u1', sk: 'a#acct' }).version, 2, 'one write for the hold, none for keeping the cost');
  // Counts, amounts and ids only: nothing of the request or the reply.
  assert.ok(!JSON.stringify(hold).includes('"hi"') && !JSON.stringify(hold).includes('答案') && !JSON.stringify(hold).includes('SECRET'));
});

test('the real cost is kept only when the settlement failed twice, is tried twice itself, and a request is never failed for it', async () => {
  // Settled at the first or the second attempt: nothing is kept.
  for (const failures of [0, 1]) {
    const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
    let attempts = 0;
    let kept = 0;
    const settle = async (...args: any[]) => { if (attempts++ < failures) throw new Error('down'); return (fixture.credits.settle as any)(...args); };
    const { deps } = fakeDeps({ ...TOPUP_ONLY, credits: { ...fixture.credits, settle, keepCost: async () => { kept++; } } });
    await converse(deps, caller, body(), fakeSink().sink);
    assert.deepEqual([kept, fixture.holds().length, fixture.lot('cs_a').remainingMicros], [0, 0, 6_410_256 - BILLED], `failures ${failures}`);
  }
  // Keeping the cost fails once: tried again. Fails twice: the hold stays as it was, and the sweep will charge an estimate.
  for (const failures of [1, 2]) {
    const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
    let tries = 0;
    const keepCost = async (...args: any[]) => { if (tries++ < failures) throw new Error('SECRET-KEEP'); return (fixture.credits.keepCost as any)(...args); };
    const { deps, calls } = fakeDeps({ ...TOPUP_ONLY, credits: { ...fixture.credits, settle: async () => { throw new Error('down'); }, keepCost } });
    const { out, sink } = fakeSink();
    await converse(deps, caller, body(), sink);
    assert.equal(out.events.at(-1).type, 'done', `failures ${failures}`);
    assert.equal(tries, 2, `failures ${failures}`);
    assert.equal(calls.logs[0].meterFailed, true);
    assert.ok(!JSON.stringify(calls.logs).includes('SECRET'));
    assert.deepEqual(fixture.holds().map((row: any) => [row.totalMicros, row.knownCost?.billedMicros]), [[MAX_COST, failures === 1 ? BILLED : undefined]], `failures ${failures}`);
  }
});

test('a settlement whose first attempt was written but not acknowledged is not written twice', async () => {
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  let attempts = 0;
  const settle = async (...args: any[]) => {
    const split = await (fixture.credits.settle as any)(...args);
    if (attempts++ === 0) throw new Error('response lost');
    return split;
  };
  const { deps, calls } = fakeDeps({ ...TOPUP_ONLY, credits: { ...fixture.credits, settle } });
  const { sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(attempts, 2);
  assert.equal(fixture.lot('cs_a').remainingMicros, 6_410_256 - BILLED);
  assert.equal(fixture.db.all('usage').length, 1);
  assert.equal(fixture.db.item('period', { userId: 'u1', periodKey: 'm2026-11' }).requests, 1);
  assert.equal(calls.logs[0].meterFailed, false);
});

test('a failure after the model was opened keeps the hold: AWS may have billed, so the hold is never given back and the sweep resolves it', async () => {
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  let opened = false;
  let failed = false;
  let releases = 0;
  const { deps, calls } = fakeDeps({
    ...TOPUP_ONLY,
    // Giving the hold back works: if the proxy asked for it, the hold would be gone.
    credits: { ...fixture.credits, release: async (...args: any[]) => { releases++; return (fixture.credits.release as any)(...args); } },
    openStream: async () => { opened = true; return from([text('答案'), stop('end_turn'), usage(1000, 500)]); },
    // One failure, once the reply has been relayed and before anything is written. Everything after it works.
    now: () => { if (opened && !failed) { failed = true; throw new Error('SECRET-CLOCK'); } return now; },
  });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink).catch(() => {});
  assert.equal(failed, true, 'the failure really happened after the model was opened');
  assert.equal(out.events[0].type, 'delta', 'the reply was being served');
  assert.equal(releases, 0, 'the hold was not given back');
  assert.deepEqual(fixture.holds().map((row: any) => [row.requestId, row.totalMicros]), [[ID, MAX_COST]]);
  assert.equal(fixture.lot('cs_a').remainingMicros, 6_410_256);
  assert.deepEqual(fixture.db.all('usage'), []);
  assert.ok(!JSON.stringify(calls.logs).includes('SECRET'));
});

test('a request the model could not be opened for gives its hold back, since nothing can have been billed', async () => {
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  let releases = 0;
  let heldAtOpen = 0;
  const { deps } = fakeDeps({
    ...TOPUP_ONLY,
    credits: { ...fixture.credits, release: async (...args: any[]) => { releases++; return (fixture.credits.release as any)(...args); } },
    openStream: async () => { heldAtOpen = fixture.holds().length; throw new Error('model down'); },
  });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  assert.equal(out.status, 502);
  assert.deepEqual([heldAtOpen, releases, fixture.holds(), fixture.lot('cs_a').remainingMicros], [1, 1, [], 6_410_256]);
});

test('the hold records the size of the request, its limit, its model and its period: the sweep charges a stale hold from these', async () => {
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  let held: any = null;
  const { deps } = fakeDeps({
    ...TOPUP_ONLY, credits: fixture.credits,
    openStream: async () => { [held] = fixture.holds(); return from([text('答案'), stop('end_turn'), usage(1000, 500)]); },
  });
  const { sink } = fakeSink();
  await converse(deps, caller, body(), sink);
  const bytes = Buffer.byteLength(body());
  assert.ok(bytes > 0);
  assert.deepEqual(
    [held.requestBytes, held.maxTokens, held.modelId, held.workload, held.periodKey, held.allowanceMicros, held.appVersion, held.createdAt],
    [bytes, 2048, 'qwen.qwen3-32b-v1:0', 'chat', 'm2026-11', 0, '0.6.0', now.toISOString()],
  );
  // The row reads back as the reservation the sweep works from (maintenance.test.ts pins the charge it makes from it).
  const [reservation] = creditStore.stateFromRows([held]).reservations;
  assert.deepEqual([reservation.requestBytes, reservation.maxTokens, reservation.modelId, reservation.totalMicros], [bytes, 2048, 'qwen.qwen3-32b-v1:0', MAX_COST]);
});

test('the HK$ rate of a period is fixed by the first request that uses it: a later change of the rate does not move it', async () => {
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  const run = async (hkdPerUsdE4: number, requestId: string) => {
    const { deps } = fakeDeps({ ...TOPUP_ONLY, loadConfig: async () => ({ ...NO_TRIALS, hkdPerUsdE4 }), credits: fixture.credits });
    const { out, sink } = fakeSink();
    await converse(deps, caller, body({ requestId }), sink);
    assert.equal(out.status, 200);
  };
  await run(78_000, ID);
  await run(77_500, ID.replace(/.$/, ID.endsWith('0') ? '1' : '0'));
  const period = fixture.db.item('period', { userId: 'u1', periodKey: 'm2026-11' });
  assert.deepEqual([period.requests, period.hkdRateE4], [2, 78_000]);
});

test('the credit table and the usage row never hold content from the request or the reply', async (t) => {
  const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map(m => t.mock.method(console, m, () => {}));
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  const content = body({ system: 'SECRET-SYSTEM', messages: [{ role: 'user', content: [{ text: 'SECRET-PROMPT' }] }] });
  let stored = '';
  const { deps, calls } = fakeDeps({
    ...TOPUP_ONLY, credits: fixture.credits,
    openStream: async () => { stored += JSON.stringify(fixture.db.all('credits')); return from([text('SECRET-REPLY'), stop('end_turn'), usage(10, 5)]); },
  });
  const { sink } = fakeSink();
  await converse(deps, caller, content, sink);
  stored += JSON.stringify([fixture.db.all('credits'), fixture.db.all('usage'), fixture.db.all('period'), fixture.db.log]);
  assert.ok(!stored.includes('SECRET'));
  assert.ok(!JSON.stringify(calls.logs).includes('SECRET'));
  assert.deepEqual(spies.flatMap(s => s.mock.calls), []);
});

// ---- the request ends by itself before the Lambda limit ----

/** The time at which converse is told to be finished: a minute after the fixed clock of these tests. */
const FINISH_BY = now.getTime() + 60_000;
/** A model stream that gives `first` and then never answers again; `closed` counts the times it was asked to stop. */
function stalled(first: any[]) {
  const state = { closed: 0 };
  let i = 0;
  const stream = {
    [Symbol.asyncIterator]: () => ({
      next: () => (i < first.length ? Promise.resolve({ value: first[i++], done: false }) : new Promise<never>(() => {})),
      // Closing a stalled stream never answers either.
      return: () => { state.closed++; return new Promise<never>(() => {}); },
    }),
  };
  return { stream, state };
}
const deadlineLine = (calls: any) => calls.logs.map((l: any) => [l.status, l.code, l.detail]);

test('at the deadline a model that has not opened is given up: refused as a failed open, no further model tried, the slot released and the log line written', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { deps, calls } = fakeDeps({ openStream: (entry: any, input: any) => { calls.opened.push({ entry, input }); return new Promise(() => {}); } });
  const { out, sink } = fakeSink();
  const run = converse(deps, caller, body(), sink, FINISH_BY);
  await settle();
  assert.equal(calls.opened.length, 1);
  t.mock.timers.tick(59_999);
  await settle();
  assert.deepEqual([calls.logs.length, calls.released], [0, 0], 'a second before the deadline the request is still waiting for the model');
  t.mock.timers.tick(1);
  await run;
  assert.deepEqual([out.status, out.body, out.started], [502, { error: 'upstream_error' }, false]);
  assert.deepEqual(calls.opened.map((o: any) => o.input.modelId), ['qwen.qwen3-32b-v1:0'], 'the fallback model is not tried once the time is up');
  assert.deepEqual([calls.meter.length, calls.released], [0, 1]);
  assert.deepEqual(deadlineLine(calls), [['error', 'upstream_error', 'deadline']]);
  assert.deepEqual([calls.logs[0].modelId, calls.logs[0].billedMicros], [null, 0]);
});

test('a deadline that passes before the model is reached refuses the request without calling any model', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const claim = gate();
  const { deps, calls } = fakeDeps({}, { claim: async () => { await claim.closed; return true; } });
  const { out, sink } = fakeSink();
  const run = converse(deps, caller, body(), sink, FINISH_BY);
  await settle();
  t.mock.timers.tick(60_000);
  claim.open();
  await run;
  assert.deepEqual([out.status, out.body, calls.opened.length, calls.released], [502, { error: 'upstream_error' }, 0, 1]);
  assert.deepEqual(deadlineLine(calls), [['error', 'upstream_error', 'deadline']]);
});

test('a model that fails to open is still followed by the next one while there is time, and the deadline then cuts that one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let n = 0;
  const { deps, calls } = fakeDeps({ openStream: (entry: any, input: any) => { calls.opened.push({ entry, input }); return ++n === 1 ? Promise.reject(named('ThrottlingException')) : new Promise(() => {}); } });
  const { out, sink } = fakeSink();
  const run = converse(deps, caller, body(), sink, FINISH_BY);
  await settle();
  assert.deepEqual(calls.opened.map((o: any) => o.input.modelId), ['qwen.qwen3-32b-v1:0', 'deepseek.v3.2']);
  t.mock.timers.tick(60_000);
  await run;
  // The deadline decides the answer, not the first model's throttling (which would be 429 rate_limited).
  assert.deepEqual([out.status, out.body], [502, { error: 'upstream_error' }]);
  assert.deepEqual(deadlineLine(calls), [['error', 'upstream_error', 'deadline']]);
});

test('a request given up before any model opened gives its hold on top-up credit back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
  let heldAtOpen = 0;
  const { deps, calls } = fakeDeps({ ...TOPUP_ONLY, credits: fixture.credits, openStream: () => { heldAtOpen = fixture.holds().length; return new Promise(() => {}); } });
  const { out, sink } = fakeSink();
  const run = converse(deps, caller, body(), sink, FINISH_BY);
  await settle();
  t.mock.timers.tick(60_000);
  await run;
  assert.equal(out.status, 502);
  assert.deepEqual([heldAtOpen, fixture.holds(), fixture.lot('cs_a').remainingMicros, fixture.db.all('usage')], [1, [], 6_410_256, []]);
  assert.deepEqual(deadlineLine(calls), [['error', 'upstream_error', 'deadline']]);
});

test('at the deadline an open stream that has stalled is left unread: the client gets the error event and what was streamed is still billed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const model = stalled([text('partial')]);
  const { deps, calls } = fakeDeps({ openStream: async () => model.stream });
  const { out, sink } = fakeSink();
  const run = converse(deps, caller, body(), sink, FINISH_BY);
  await settle();
  assert.deepEqual(out.events, [{ type: 'delta', text: 'partial' }]);
  t.mock.timers.tick(59_999);
  await settle();
  assert.deepEqual([out.ended, calls.logs.length], [false, 0], 'a second before the deadline the stream is still being read');
  t.mock.timers.tick(1);
  await run;
  assert.deepEqual(out.events, [{ type: 'delta', text: 'partial' }, { type: 'error', code: 'upstream_error' }]);
  assert.equal(out.ended, true);
  assert.equal(model.state.closed, 1, 'the stream is asked to stop, and its answer is not waited for');
  // The provider bills what it produced: the request is metered from the estimate, as any reply cut off mid-stream.
  assert.deepEqual([calls.meter.length, calls.meter[0].status, calls.meter[0].outputTokens, calls.meter[0].inputTokens], [1, 'error', 3, Math.ceil(Buffer.byteLength(body()) / 3)]);
  assert.deepEqual([calls.daily, calls.global], [[calls.meter[0].billedMicros], [calls.meter[0].billedMicros]]);
  assert.equal(calls.released, 1);
  assert.deepEqual(deadlineLine(calls), [['error', 'upstream_error', 'deadline']]);
  assert.deepEqual([calls.logs[0].modelId, calls.logs[0].billedMicros, calls.logs[0].meterFailed], ['qwen.qwen3-32b-v1:0', calls.meter[0].billedMicros, false]);
  // Nothing follows the error event: no keep-alive, no second end.
  const length = out.timeline.length;
  intervals(t, 10);
  assert.equal(out.timeline.length, length);
});

test('a stream cut at the deadline is billed from the usage block when it had come', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { deps, calls } = fakeDeps({ openStream: async () => stalled([text('a'), usage(1000, 500)]).stream });
  const { out, sink } = fakeSink();
  const run = converse(deps, caller, body(), sink, FINISH_BY);
  await settle();
  t.mock.timers.tick(60_000);
  await run;
  assert.equal(out.events.at(-1).type, 'error');
  assert.deepEqual([calls.meter[0].inputTokens, calls.meter[0].outputTokens, calls.meter[0].billedMicros, calls.meter[0].status], [1000, 500, BILLED, 'error']);
  assert.deepEqual(deadlineLine(calls), [['error', 'upstream_error', 'deadline']]);
});

test('a stream cut at the deadline is paid from the hold on top-up credit; one that had produced nothing gives the hold back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const first of [[text('partial')], []]) {
    const fixture = creditFixture([['cs_a', 6_410_256, '2026-11-01T00:00:00.000Z']]);
    const { deps, calls } = fakeDeps({ ...TOPUP_ONLY, credits: fixture.credits, openStream: async () => stalled(first).stream });
    const { out, sink } = fakeSink();
    const run = converse(deps, caller, body(), sink, FINISH_BY);
    await settle();
    t.mock.timers.tick(60_000);
    await run;
    assert.deepEqual(out.events.at(-1), { type: 'error', code: 'upstream_error' });
    assert.deepEqual(fixture.holds(), [], 'no hold is left for the sweep');
    const rows = fixture.db.all('usage');
    if (first.length > 0) {
      assert.deepEqual([rows.length, rows[0].status, rows[0].topupMicros > 0], [1, 'error', true]);
      assert.equal(fixture.lot('cs_a').remainingMicros, 6_410_256 - rows[0].topupMicros);
    } else {
      assert.deepEqual([rows, fixture.lot('cs_a').remainingMicros], [[], 6_410_256]);
    }
    assert.equal(calls.released, 1);
    assert.deepEqual(deadlineLine(calls), [['error', 'upstream_error', 'deadline']]);
  }
});

test('a held reply cut at the deadline delivers nothing it held, only the error event', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { deps, calls } = fakeDeps({ ...HELD, openStream: async () => stalled([text('held')]).stream });
  const { out, sink } = fakeSink();
  const run = converse(deps, caller, body({ tools: TOOLS }), sink, FINISH_BY);
  await settle();
  t.mock.timers.tick(60_000);
  await run;
  assert.deepEqual(out.events, [{ type: 'error', code: 'upstream_error' }]);
  assert.deepEqual([calls.meter.length, calls.meter[0].status], [1, 'error']);
});

test('a request that ends in time is not touched by the deadline: its timer is cleared and its log line has no detail', async (t) => {
  // Real timers here: the handle itself is inspected. Every timer that is not a keep-alive is recorded with its delay.
  const created: [number, any][] = []; const cleared = new Set<any>();
  const realSet = globalThis.setTimeout; const realClear = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn: any, ms: number, ...args: any[]) => {
    const handle = realSet(fn, ms, ...args);
    if (ms !== KEEP_ALIVE_MS) created.push([ms, handle]);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle: any) => { cleared.add(handle); realClear(handle); });
  const runs: [string, Record<string, any>, string][] = [
    ['done', {}, 'ok'],
    ['refused', { loadUser: async () => ({ meta: { aiSuspended: true }, grants: [] }) }, 'denied'],
    ['the stream failed by itself', { openStream: async () => thenFail([text('a')]) }, 'error'],
    ['no model opens', { openStream: async () => { throw named('ThrottlingException'); } }, 'error'],
  ];
  for (const [label, over, status] of runs) {
    created.length = 0; cleared.clear();
    const { deps, calls } = fakeDeps(over);
    await converse(deps, caller, body(), fakeSink().sink, FINISH_BY);
    assert.deepEqual(created.map(([ms]) => ms), [60_000], `${label}: one timer, set for the time left`);
    assert.ok(cleared.has(created[0][1]), `${label}: cleared`);
    assert.equal(calls.logs[0].status, status, label);
    assert.ok(!('detail' in calls.logs[0]), `${label}: no detail key`);
  }
  // Without a deadline (every other test in this file) no such timer exists.
  created.length = 0;
  await converse(fakeDeps().deps, caller, body(), fakeSink().sink);
  assert.deepEqual(created, []);
});

test('a stream that relay stops reading at a failure is still closed', async () => {
  const model = stalled([text('a'), { modelStreamErrorException: {} }]);
  const { deps } = fakeDeps({ openStream: async () => model.stream });
  const { out, sink } = fakeSink();
  await converse(deps, caller, body(), sink, FINISH_BY);
  assert.deepEqual(out.events.at(-1), { type: 'error', code: 'upstream_error' });
  assert.equal(model.state.closed, 1);
});

test('a credit flag is logged as a metric with its kind and id only', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const { writeCreditFlagMetric } = loadTs('lambda/ai-proxy/log.ts');
  writeCreditFlagMetric({ kind: 'debt_recorded', ref: 're_1', at: '2026-11-15T04:00:00.000Z', details: { debtMicros: 5, lotId: 'cs_a' } }, 'prod');
  const line = JSON.parse(log.mock.calls[0].arguments[0]);
  assert.deepEqual(line._aws.CloudWatchMetrics, [{ Namespace: 'Jarvis/Credits', Dimensions: [['Env']], Metrics: [{ Name: 'CreditFlag', Unit: 'Count' }] }]);
  assert.deepEqual(Object.keys(line).sort(), ['CreditFlag', 'Env', '_aws', 'kind', 'ref']);
  assert.deepEqual([line.Env, line.CreditFlag, line.kind, line.ref], ['prod', 1, 'debt_recorded', 're_1']);
});
