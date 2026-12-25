import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../../test-support/load-ts.cjs';

const { billedHkdCents, historyView, jarvisAiWithCredit, MAX_LOTS_SHOWN, MAX_NOTICES_SHOWN, noticeView, periodRateE4, usagePeriodKey, usageView } = loadTs('lambda/ai-proxy/credit-view.ts');
const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');
const { centsE8, centsFromE8, EMPTY_STATE, hkdCentsToMicros, microsToHkdCents, microsToHkdCentsUp, planPurchase, planReserve, planSettle } = loadTs('lambda/ai-proxy/credits.ts');
const { jarvisAiStatus } = loadTs('lambda/ai-proxy/entitlement.ts');

const now = new Date('2026-12-02T04:00:00.000Z');
const NONE = { entitled: false, source: null, state: 'none', periodKey: null, periodEndsAt: null, includedMicros: 0, capMicros: 0, hardStop: true, meterToStripe: false };
const MONTHLY = { entitled: true, source: 'grant', state: 'complimentary', periodKey: 'm2026-12', periodEndsAt: '2026-12-31T16:00:00.000Z', includedMicros: 20_000_000, capMicros: 20_000_000, hardStop: true, meterToStripe: false };
const SUSPENDED = { ...NONE, state: 'suspended' };

const lot = (lotId: string, hkd: number, rateE4: number, purchasedAt: string, over: Record<string, unknown> = {}) =>
  ({ ...planPurchase(EMPTY_STATE, { lotId, paymentIntentId: null, hkdPaidCents: hkd * 100, rateE4, purchasedAt, expiryMonths: 12 }, now).lots[0], ...over });
const state = (lots: any[], over: Record<string, unknown> = {}) => ({ ...EMPTY_STATE, version: 1, lots, ...over });
const view = (plan: any, used: number, credit: any, period?: any, notices: any[] = [], config = DEFAULT_CONFIG, at = now) =>
  jarvisAiWithCredit(jarvisAiStatus(plan, used, config.globalPause, undefined), plan, credit, period, notices, config, at);

const LEGACY = ['entitled', 'source', 'state', 'periodKey', 'periodEndsAt', 'usedMicros', 'includedMicros', 'capMicros', 'hardStop', 'paused', 'accessRequestedAt'];
const ADDED = ['balance', 'allowance', 'lots', 'debt_usd_micros', 'debt_hkd', 'usage_by_feature', 'notices'];

test('/me shape: every field it had before, unchanged, plus exactly the seven the contract adds', () => {
  const plan = MONTHLY;
  const before = jarvisAiStatus(plan, 5_000_000, false, { aiAccessRequestedAt: '2026-11-01T00:00:00.000Z' });
  const after = jarvisAiWithCredit(before, plan, EMPTY_STATE, undefined, [], DEFAULT_CONFIG, now);
  assert.deepEqual(Object.keys(after), [...LEGACY, ...ADDED]);
  for (const field of LEGACY) assert.deepEqual(after[field], before[field], field);
  assert.deepEqual(after.balance, { usd_micros: 0, hkd: '0.00' });
  assert.deepEqual(after.allowance, {
    included_usd_micros: 20_000_000, used_usd_micros: 5_000_000, resets_at: '2026-12-31T16:00:00.000Z', hkd_rate: '7.8000',
    included_hkd: '156.00', used_hkd: '39.00', remaining_hkd: '117.00',
  });
  assert.deepEqual([after.lots, after.debt_usd_micros, after.debt_hkd, after.notices], [[], 0, '0.00', []]);
  const nothing = { requests: 0, billed_usd_micros: 0, billed_hkd: '0.00' };
  assert.deepEqual(after.usage_by_feature, { chat: nothing, mail_analysis: nothing, mail_sort: nothing, voice: nothing });
});

test('the shipped Pro allowance shows exactly HK$50.00 at the shipped rate, and is what a HK$50 pack buys', () => {
  const { resolvePlan } = loadTs('lambda/ai-proxy/entitlement.ts');
  const pro = { tier: 'pro', subscriptionStatus: 'active', periodStartsAt: '2026-12-01T00:00:00.000Z', periodEndsAt: '2027-01-01T00:00:00.000Z' };
  // The shipped config, with no row: subscriptions are on.
  const plan = resolvePlan(pro, [], DEFAULT_CONFIG, now);
  assert.equal(plan.state, 'pro');
  assert.equal(DEFAULT_CONFIG.hkdPerUsdE4, 78_000);
  // HK$50 / 7.80 rounded down, the same micros a HK$50 lot is credited with, so it is never worth more than HK$50.
  assert.equal(plan.includedMicros, 6_410_256);
  assert.equal(plan.includedMicros, hkdCentsToMicros(5_000, DEFAULT_CONFIG.hkdPerUsdE4));
  assert.deepEqual(view(plan, 0, EMPTY_STATE).allowance, {
    included_usd_micros: 6_410_256, used_usd_micros: 0, resets_at: '2027-01-01T00:00:00.000Z', hkd_rate: '7.8000',
    included_hkd: '50.00', used_hkd: '0.00', remaining_hkd: '50.00',
  });
  // Used up exactly: nothing is left, and no stray cent either way.
  assert.deepEqual(view(plan, 6_410_256, EMPTY_STATE).allowance.remaining_hkd, '0.00');
  assert.deepEqual(view(plan, 6_410_256, EMPTY_STATE).allowance.used_hkd, '50.00');
  // The HK$100 allowance it replaces (2026-12-04) was 12,820,512 and showed HK$100.00.
  assert.equal(microsToHkdCents(12_820_512, 78_000), 10_000);
  assert.equal(microsToHkdCents(6_410_256, 78_000), 5_000);
});

test('rate fixed per lot: after the rate changes, an old unspent HK$50 lot still shows HK$50.00', () => {
  const old = lot('cs_old', 50, 78_000, '2026-06-01T00:00:00.000Z');
  const fresh = lot('cs_new', 100, 77_500, '2026-11-01T00:00:00.000Z');
  const half = lot('cs_half', 200, 78_000, '2026-09-01T00:00:00.000Z', { remainingMicros: hkdCentsToMicros(10_000, 78_000) });
  const changed = { ...DEFAULT_CONFIG, hkdPerUsdE4: 77_500 };
  const out = view(NONE, 0, state([old, fresh, half]), undefined, [], changed);
  assert.deepEqual(out.lots.map((l: any) => [l.id, l.hkd_paid, l.remaining_hkd, l.remaining_usd_micros, l.status]), [
    ['cs_old', '50.00', '50.00', 6_410_256, 'active'],
    ['cs_half', '200.00', '100.00', 12_820_512, 'active'],
    ['cs_new', '100.00', '100.00', 12_903_225, 'active'],
  ]);
  assert.deepEqual(out.lots[0], { id: 'cs_old', hkd_paid: '50.00', remaining_usd_micros: 6_410_256, remaining_hkd: '50.00', purchased_at: '2026-06-01T00:00:00.000Z', expires_at: '2027-06-01T00:00:00.000Z', status: 'active' });
  assert.deepEqual(out.balance, { usd_micros: 6_410_256 + 12_820_512 + 12_903_225, hkd: '250.00' });
  // The allowance of a period not yet used is shown at the current rate.
  assert.equal(out.allowance.hkd_rate, '7.7500');
});

test('the allowance is shown at the rate in effect when its period was first used', () => {
  const changed = { ...DEFAULT_CONFIG, hkdPerUsdE4: 77_500 };
  assert.equal(view(MONTHLY, 1, EMPTY_STATE, { billedMicros: 1, hkdRateE4: 78_000 }, [], changed).allowance.hkd_rate, '7.8000');
  assert.equal(view(MONTHLY, 1, EMPTY_STATE, { billedMicros: 1 }, [], changed).allowance.hkd_rate, '7.7500');
  for (const odd of [0, -1, '78000', 7.8, null]) assert.equal(view(MONTHLY, 1, EMPTY_STATE, { hkdRateE4: odd }, [], changed).allowance.hkd_rate, '7.7500', String(odd));
});

test('the expiry boundary in what is shown: a lot counts until its last millisecond and shows nothing from its expiry on', () => {
  const credit = state([lot('cs_a', 50, 78_000, '2025-12-02T04:00:00.000Z')]);
  const before = view(NONE, 0, credit, undefined, [], DEFAULT_CONFIG, new Date('2026-12-02T03:59:59.999Z'));
  assert.deepEqual([before.balance, before.lots[0].status, before.lots[0].remaining_hkd, before.entitled, before.state], [{ usd_micros: 6_410_256, hkd: '50.00' }, 'active', '50.00', true, 'topup']);
  // The daily job has not run: the row still holds the credit, but it is neither shown nor counted.
  const after = view(NONE, 0, credit, undefined, [], DEFAULT_CONFIG, new Date('2026-12-02T04:00:00.000Z'));
  assert.deepEqual([after.balance, after.lots[0].status, after.lots[0].remaining_hkd, after.lots[0].remaining_usd_micros, after.entitled, after.state], [{ usd_micros: 0, hkd: '0.00' }, 'expired', '0.00', 0, false, 'none']);
});

test('status: top-up credit entitles a user with no plan; a debt or a dispute takes entitlement away; a plan is reported as before', () => {
  const funded = state([lot('cs_a', 50, 78_000, '2026-11-01T00:00:00.000Z')]);
  const spent = state([lot('cs_a', 50, 78_000, '2026-11-01T00:00:00.000Z', { remainingMicros: 0 })]);
  const cases: [string, any, number, any, unknown[]][] = [
    ['no plan, no credit', NONE, 0, EMPTY_STATE, [false, null, 'none', null, null]],
    ['no plan, credit', NONE, 0, funded, [true, 'topup', 'topup', 'm2026-12', '2026-12-31T16:00:00.000Z']],
    ['no plan, credit all spent', NONE, 0, spent, [false, null, 'none', null, null]],
    ['plan, credit', MONTHLY, 0, funded, [true, 'grant', 'complimentary', 'm2026-12', '2026-12-31T16:00:00.000Z']],
    ['plan used up, credit', MONTHLY, 20_000_000, funded, [true, 'grant', 'complimentary', 'm2026-12', '2026-12-31T16:00:00.000Z']],
    ['plan, debt', MONTHLY, 0, state([], { debtMicros: 1 }), [false, 'grant', 'debt', 'm2026-12', '2026-12-31T16:00:00.000Z']],
    ['no plan, debt', NONE, 0, state([], { debtMicros: 1 }), [false, null, 'debt', null, null]],
    ['plan, dispute', MONTHLY, 0, { ...funded, disputes: ['dp_1'] }, [false, 'grant', 'suspended', 'm2026-12', '2026-12-31T16:00:00.000Z']],
    ['dispute and debt', NONE, 0, { ...funded, disputes: ['dp_1'], debtMicros: 5 }, [false, null, 'suspended', null, null]],
    ['suspended by an admin, credit', SUSPENDED, 0, funded, [false, null, 'suspended', null, null]],
  ];
  for (const [name, plan, used, credit, expected] of cases) {
    const out = view(plan, used, credit);
    assert.deepEqual([out.entitled, out.source, out.state, out.periodKey, out.periodEndsAt], expected, name);
  }
  assert.equal(view(MONTHLY, 0, state([], { debtMicros: 3_000_000 })).debt_usd_micros, 3_000_000);
});

test('why there is no access is reported only while the state shown is none: `detail`, and `trialEndedAt` with trial_ended, left out otherwise', () => {
  const ended = { detail: 'trial_ended', trialEndedAt: '2026-11-30T00:00:00.000Z' };
  const limit = { detail: 'trial_daily_limit' };
  const funded = state([lot('cs_a', 50, 78_000, '2026-11-01T00:00:00.000Z')]);
  const told = (credit: any, why: any) => jarvisAiWithCredit(jarvisAiStatus(NONE, 0, false, undefined), NONE, credit, undefined, [], DEFAULT_CONFIG, now, why);

  const afterTrial = told(EMPTY_STATE, ended);
  assert.deepEqual([afterTrial.entitled, afterTrial.state, afterTrial.detail, afterTrial.trialEndedAt], [false, 'none', 'trial_ended', '2026-11-30T00:00:00.000Z']);
  assert.deepEqual(Object.keys(afterTrial), [...LEGACY, ...ADDED, 'detail', 'trialEndedAt'], 'every field /me had stays, and the two are added');
  const dayFull = told(EMPTY_STATE, limit);
  assert.deepEqual([dayFull.state, dayFull.detail], ['none', 'trial_daily_limit']);
  assert.deepEqual(Object.keys(dayFull), [...LEGACY, ...ADDED, 'detail'], 'no trialEndedAt key with trial_daily_limit');
  // Nothing known: neither key, as before.
  assert.deepEqual(Object.keys(told(EMPTY_STATE, null)), [...LEGACY, ...ADDED]);

  // Top-up credit, a debt or a dispute changes the state shown: the keys are left out, not null.
  const others: [string, any, string][] = [
    ['credit', funded, 'topup'],
    ['a debt', state([], { debtMicros: 1 }), 'debt'],
    ['a dispute', { ...funded, disputes: ['dp_1'] }, 'suspended'],
  ];
  for (const [label, credit, shown] of others) {
    for (const why of [ended, limit]) {
      const out = told(credit, why);
      assert.equal(out.state, shown, label);
      assert.deepEqual(Object.keys(out), [...LEGACY, ...ADDED], label);
    }
  }
});

test('lots are listed spendable first in spend order, then the newest of the rest, and never more than the limit', () => {
  const lots = [
    lot('cs_expired', 50, 78_000, '2024-01-01T00:00:00.000Z'),
    lot('cs_later', 50, 78_000, '2026-11-01T00:00:00.000Z'),
    lot('cs_refunded', 50, 78_000, '2026-10-01T00:00:00.000Z', { remainingMicros: 0, refundedCents: 5_000, refundedMicros: 6_410_256 }),
    lot('cs_sooner', 50, 78_000, '2026-02-01T00:00:00.000Z'),
    lot('cs_depleted', 50, 78_000, '2026-05-01T00:00:00.000Z', { remainingMicros: 0 }),
  ];
  assert.deepEqual(view(NONE, 0, state(lots)).lots.map((l: any) => [l.id, l.status]), [
    ['cs_sooner', 'active'], ['cs_later', 'active'], ['cs_refunded', 'refunded'], ['cs_depleted', 'depleted'], ['cs_expired', 'expired'],
  ]);
  const many = Array.from({ length: MAX_LOTS_SHOWN + 5 }, (_, i) => lot(`cs_${i}`, 50, 78_000, '2026-11-01T00:00:00.000Z'));
  assert.equal(view(NONE, 0, state(many)).lots.length, 50);
});

test('usage by feature comes from the period counters; anything that is not a count shows as 0', () => {
  const period = { billed_chat: 3_000, requests_chat: 2, billed_voice: 'x', requests_voice: -1, billed_mail_sort: 1.5, requests_other: 9 };
  const nothing = { requests: 0, billed_usd_micros: 0, billed_hkd: '0.00' };
  // 3,000 micros at 7.80 is 2.34 cents.
  assert.deepEqual(view(MONTHLY, 0, EMPTY_STATE, period).usage_by_feature, { chat: { requests: 2, billed_usd_micros: 3_000, billed_hkd: '0.02' }, mail_analysis: nothing, mail_sort: nothing, voice: nothing });
  assert.equal(usagePeriodKey(MONTHLY, now), 'm2026-12');
  assert.equal(usagePeriodKey(NONE, new Date('2026-12-31T16:00:00.000Z')), 'm2027-01');
});

test('a refund notice carries the three amounts of its message, and at most ten notices are shown', () => {
  // "HK$50.00 was refunded; HK$23.40 of credit used from that purchase was taken from your remaining balance."
  const notice = { kind: 'refund', at: '2026-12-01T00:00:00.000Z', ref: 're_1', lotId: 'cs_a', hkdCents: 5_000, takenHkdCents: 2_340, debtMicros: 3_000_000, debtHkdCents: 2_340 };
  assert.deepEqual(noticeView(notice), { kind: 'refund', at: '2026-12-01T00:00:00.000Z', lot_id: 'cs_a', hkd: '50.00', taken_hkd: '23.40', debt_usd_micros: 3_000_000, debt_hkd: '23.40' });
  assert.equal(view(NONE, 0, EMPTY_STATE, undefined, Array(MAX_NOTICES_SHOWN + 3).fill(notice)).notices.length, 10);
  // A refund that did not complete after its credit was taken back is shown with the refund's amount.
  const failed = { kind: 'refund_failed', at: '2026-12-02T00:00:00.000Z', ref: 're_1', lotId: 'cs_a', hkdCents: 5_000, takenHkdCents: 0, debtMicros: 0, debtHkdCents: 0 };
  assert.deepEqual(noticeView(failed), { kind: 'refund_failed', at: '2026-12-02T00:00:00.000Z', lot_id: 'cs_a', hkd: '50.00', taken_hkd: '0.00', debt_usd_micros: 0, debt_hkd: '0.00' });
});

test('/usage row shape: time, feature, model, tokens, billed, status and funding source, and nothing else', () => {
  const stored = {
    userId: 'u1', sk: '2026-12-02T04:00:00.000Z#r1', requestId: 'r1', ts: '2026-12-02T04:00:00.000Z', periodKey: 'm2026-12', workload: 'chat', modelId: 'qwen.qwen3-32b-v1:0',
    region: 'ap-northeast-1', inputTokens: 1000, outputTokens: 500, costMicros: 545, billedMicros: 1090, status: 'ok', latencyMs: 900, appVersion: '0.6.0', expiresAt: 1,
  };
  // 1,090 micros at 7.80 is 0.85 of a cent.
  const base = { request_id: 'r1', time: '2026-12-02T04:00:00.000Z', feature: 'chat', model: 'qwen.qwen3-32b-v1:0', input_tokens: 1000, output_tokens: 500, billed_usd_micros: 1090, billed_hkd: '0.01', status: 'ok' };
  // A row written before top-ups existed was paid by the allowance.
  assert.deepEqual(usageView(stored, 78_000), { ...base, funding_source: 'allowance', allowance_usd_micros: 1090, topup_usd_micros: 0, debt_usd_micros: 0, estimated: false });
  assert.deepEqual(usageView({ ...stored, allowanceMicros: 300, topupMicros: 790, unfundedMicros: 0, estimated: false }, 78_000), { ...base, funding_source: 'mixed', allowance_usd_micros: 300, topup_usd_micros: 790, debt_usd_micros: 0, estimated: false });
  assert.deepEqual(usageView({ ...stored, allowanceMicros: 0, topupMicros: 1090, unfundedMicros: 0, estimated: true, status: 'error' }, 78_000), { ...base, status: 'error', funding_source: 'topup', allowance_usd_micros: 0, topup_usd_micros: 1090, debt_usd_micros: 0, estimated: true });
  assert.equal(usageView({ ...stored, allowanceMicros: 0, topupMicros: 0, unfundedMicros: 1090 }, 78_000).funding_source, 'none');
  // Cost that became a debt (the held credit was refunded before the request finished) is shown as the user's credit, and its amount apart.
  assert.deepEqual(usageView({ ...stored, allowanceMicros: 0, topupMicros: 90, unfundedMicros: 0, debtMicros: 1000 }, 78_000), { ...base, funding_source: 'topup', allowance_usd_micros: 0, topup_usd_micros: 90, debt_usd_micros: 1000, estimated: false });
  assert.equal(usageView({ ...stored, allowanceMicros: 0, topupMicros: 0, debtMicros: 1090 }, 78_000).funding_source, 'topup');
  assert.equal(usageView({ ...stored, allowanceMicros: 90, topupMicros: 0, debtMicros: 1000 }, 78_000).funding_source, 'mixed');
  // The provider's cost, the region, the app version and the user id stay on the server.
  assert.deepEqual(Object.keys(usageView(stored, 78_000)), ['request_id', 'time', 'feature', 'model', 'input_tokens', 'output_tokens', 'billed_usd_micros', 'billed_hkd', 'status', 'funding_source', 'allowance_usd_micros', 'topup_usd_micros', 'debt_usd_micros', 'estimated']);
});

test('/billing/history row shape: purchases, refunds, expiries and debt settlements, each a positive amount with its type', () => {
  const at = '2026-12-02T04:00:00.000Z';
  const rows = [
    [{ kind: 'purchase', at, ref: 'cs_a', lotId: 'cs_a', usdMicros: 6_410_256, hkdCents: 5_000, sourceId: 'cs_a' }, { type: 'purchase', at, lot_id: 'cs_a', hkd: '50.00', usd_micros: 6_410_256, reference: 'cs_a' }],
    [{ kind: 'refund', at, ref: 're_1', lotId: 'cs_a', usdMicros: 2_564_102, hkdCents: 2_000, sourceId: 're_1' }, { type: 'refund', at, lot_id: 'cs_a', hkd: '20.00', usd_micros: 2_564_102, reference: 're_1' }],
    [{ kind: 'expiry', at, ref: 'cs_a', lotId: 'cs_a', usdMicros: 1_000_000, hkdCents: 780, sourceId: 'cs_a' }, { type: 'expiry', at, lot_id: 'cs_a', hkd: '7.80', usd_micros: 1_000_000, reference: 'cs_a' }],
    [{ kind: 'debt_settlement', at, ref: 'cs_b#cs_b', lotId: 'cs_b', usdMicros: 3_000_000, hkdCents: 2_340, sourceId: 'cs_b' }, { type: 'debt_settlement', at, lot_id: 'cs_b', hkd: '23.40', usd_micros: 3_000_000, reference: 'cs_b' }],
    [{ kind: 'dispute_opened', at, ref: 'dp_1', lotId: 'cs_a', usdMicros: 0, hkdCents: null, sourceId: 'dp_1' }, { type: 'dispute_opened', at, lot_id: 'cs_a', hkd: null, usd_micros: 0, reference: 'dp_1' }],
  ];
  for (const [entry, expected] of rows) assert.deepEqual(historyView(entry), expected);
});

// ---- HK$ figures for the app, which shows HK$ and never converts money itself ----

test('the allowance in HK$: included, used and remaining at the period’s rate, and the three always agree to the cent', () => {
  // 20,000,000 micros at 7.80 is HK$156.00. 5,000,001 used is 3900.00078 cents.
  const fixed = { billedMicros: 5_000_001, hkdRateE4: 78_000 };
  const changed = { ...DEFAULT_CONFIG, hkdPerUsdE4: 77_500 };
  assert.deepEqual(view(MONTHLY, 5_000_001, EMPTY_STATE, fixed, [], changed).allowance, {
    included_usd_micros: 20_000_000, used_usd_micros: 5_000_001, resets_at: '2026-12-31T16:00:00.000Z', hkd_rate: '7.8000',
    included_hkd: '156.00', used_hkd: '39.00', remaining_hkd: '117.00',
  });
  // A period not used yet has no rate of its own, so it shows at the rate in the settings: 20,000,000 at 7.75.
  assert.deepEqual(view(MONTHLY, 0, EMPTY_STATE, undefined, [], changed).allowance, {
    included_usd_micros: 20_000_000, used_usd_micros: 0, resets_at: '2026-12-31T16:00:00.000Z', hkd_rate: '7.7500',
    included_hkd: '155.00', used_hkd: '0.00', remaining_hkd: '155.00',
  });
  // At 7.8002 the allowance is 15600.4 cents and 4,601 micros used is 3.59 cents: they show as 156.00 and 0.04, so
  // remaining is 155.96. Converting the remaining micros by themselves (15596.81 cents) would show 155.97, and
  // the three figures would not add up.
  const odd = view(MONTHLY, 4_601, EMPTY_STATE, { hkdRateE4: 78_002 }).allowance;
  assert.deepEqual([odd.included_hkd, odd.used_hkd, odd.remaining_hkd], ['156.00', '0.04', '155.96']);
  assert.equal(microsToHkdCents(20_000_000 - 4_601, 78_002), 15_597);
  // More used than included (parallel requests can overshoot): remaining is nothing, never negative.
  const over = view(MONTHLY, 20_100_000, EMPTY_STATE, fixed).allowance;
  assert.deepEqual([over.included_hkd, over.used_hkd, over.remaining_hkd], ['156.00', '156.78', '0.00']);
  // For every amount used, remaining is included less used, in cents.
  const cents = (text: string) => Number(text.replace('.', ''));
  for (let used = 0; used <= 20_000_000; used += 77_773) {
    const a = view(MONTHLY, used, EMPTY_STATE, { hkdRateE4: 78_231 }).allowance;
    assert.equal(cents(a.included_hkd) - cents(a.used_hkd), cents(a.remaining_hkd), `used ${used}`);
    assert.equal(cents(a.used_hkd), microsToHkdCents(used, 78_231));
  }
  // No plan: no allowance.
  assert.deepEqual(view(NONE, 0, EMPTY_STATE).allowance, { included_usd_micros: 0, used_usd_micros: 0, resets_at: null, hkd_rate: '7.8000', included_hkd: '0.00', used_hkd: '0.00', remaining_hkd: '0.00' });
});

test('debt_hkd is the debt at the rate in the settings now, rounded up: never nothing for a real debt, and a top-up of that amount clears it', () => {
  const at = (debtMicros: number, hkdPerUsdE4 = 78_000) => view(MONTHLY, 0, state([], { debtMicros }), undefined, [], { ...DEFAULT_CONFIG, hkdPerUsdE4 }).debt_hkd;
  assert.equal(at(0), '0.00');
  // 3,000,000 micros at 7.80 is exactly HK$23.40.
  assert.equal(at(3_000_000), '23.40');
  // 500 micros is 0.39 of a cent: a real debt, which blocks requests, is never shown as HK$0.00.
  assert.equal(at(500), '0.01');
  assert.equal(at(1), '0.01');
  // 5,000 micros is 3.9 cents; 1,283 is 1.00074 cents and rounds up to 2.
  assert.deepEqual([at(5_000), at(1_282), at(1_283)], ['0.04', '0.01', '0.02']);
  // It follows the rate in the settings, because that is the rate the next top-up is converted at.
  assert.equal(at(3_000_000, 77_500), '23.25');
  // The rate of the period plays no part.
  assert.equal(view(MONTHLY, 0, state([], { debtMicros: 3_000_000 }), { hkdRateE4: 90_000 }).debt_hkd, '23.40');
  // The figure is the least a purchase must be to clear the debt: buying that many cents covers it, one cent less does not.
  for (const rateE4 of [70_000, 77_500, 78_000, 78_231, 90_000]) {
    for (const debt of [1, 499, 500, 1_282, 1_283, 5_000, 99_999, 6_410_256, 12_345_678]) {
      const cents = microsToHkdCentsUp(debt, rateE4);
      assert.ok(hkdCentsToMicros(cents, rateE4) >= debt, `${debt} at ${rateE4}`);
      assert.ok(hkdCentsToMicros(cents - 1, rateE4) < debt, `${debt} at ${rateE4}, one cent less`);
    }
  }
});

test('a request paid by the allowance and two lots shows one HK$ figure: each part at its own rate, added exactly, rounded once', () => {
  // Two lots bought at different rates; the first has just 1,234,567 left, so a request holds both.
  const early = lot('cs_early', 50, 78_000, '2026-06-01T00:00:00.000Z', { remainingMicros: 1_234_567 });
  const late = lot('cs_late', 100, 77_500, '2026-11-01T00:00:00.000Z');
  const credit = state([early, late]);
  const reserved = planReserve(credit, { requestId: 'r1', periodKey: 'm2026-12', allowanceMicros: 3_333_333, lotMicros: 3_581_025, exact: false, workload: 'chat', modelId: 'm', requestBytes: 1, maxTokens: 1, appVersion: null }, now);
  assert.deepEqual(reserved.reservation.holds, [{ lotId: 'cs_early', micros: 1_234_567 }, { lotId: 'cs_late', micros: 2_346_458 }]);
  const settled = planSettle({ ...credit, reservations: [reserved.reservation] }, 'r1', 6_914_358, now);
  assert.deepEqual([settled.split.allowanceMicros, settled.split.lots], [3_333_333, [{ lotId: 'cs_early', micros: 1_234_567 }, { lotId: 'cs_late', micros: 2_346_458 }]]);
  // The settlement works out the credit part's value from the lots' own rates.
  assert.equal(settled.creditCentsE8, 1_234_567 * 78_000 + 2_346_458 * 77_500);
  // The allowance part is valued at the period's rate, 7.82 here:
  //   2606.666406 + 962.96226 + 1818.50495 = 5388.133616 cents. Rounding each part first would give 5389.
  const row = { requestId: 'r1', ts: now.toISOString(), workload: 'chat', modelId: 'm', inputTokens: 1, outputTokens: 1, billedMicros: 6_914_358, status: 'ok', allowanceMicros: 3_333_333, topupMicros: 3_581_025, unfundedMicros: 0, debtMicros: 0, creditCentsE8: settled.creditCentsE8 };
  const shown = usageView(row, 78_200);
  assert.deepEqual([shown.billed_usd_micros, shown.billed_hkd, shown.funding_source], [6_914_358, '53.88', 'mixed']);
  assert.notEqual(microsToHkdCents(3_333_333, 78_200) + microsToHkdCents(1_234_567, 78_000) + microsToHkdCents(2_346_458, 77_500), 5_388);
  // Worked out again from the amounts with no helper of the code under test.
  const exact = (3_333_333n * 78_200n + 1_234_567n * 78_000n + 2_346_458n * 77_500n + 50_000_000n) / 100_000_000n;
  assert.equal(shown.billed_hkd, `${exact / 100n}.${String(exact % 100n).padStart(2, '0')}`);
  // The feature's total on the period adds the same parts: this request and an allowance-only one of 1,000,000.
  const period = { hkdRateE4: 78_200, billed_chat: 6_914_358 + 1_000_000, requests_chat: 2, credit_chat: 3_581_025, creditCentsE8_chat: settled.creditCentsE8 };
  // 5388.133616 + 782 = 6170.133616 cents.
  assert.deepEqual(view(MONTHLY, 4_333_333, EMPTY_STATE, period).usage_by_feature.chat, { requests: 2, billed_usd_micros: 7_914_358, billed_hkd: '61.70' });
  // A sub-cent request, the usual size: 300 micros of allowance, 400 and 390 from the two lots, 0.84825 of a cent in all.
  assert.equal(usageView({ ...row, billedMicros: 1_090, allowanceMicros: 300, topupMicros: 790, creditCentsE8: 400 * 78_000 + 390 * 77_500 }, 78_000).billed_hkd, '0.01');
});

test('HK$ of a usage row: what is owed is valued at its lot’s rate, what JARVIS absorbed and the allowance at the period’s, and an older row at the period’s throughout', () => {
  // The credit part (top-up and debt together) has its value recorded; the rest is valued when it is read.
  assert.equal(billedHkdCents(10_000_000, 4_000_000, 4_000_000 * 77_500, 78_000), 3_100 + 4_680);
  // All of it credit: the period's rate plays no part.
  assert.equal(billedHkdCents(4_000_000, 4_000_000, 4_000_000 * 77_500, 90_000), 3_100);
  // None of it credit: the period's rate alone.
  assert.equal(billedHkdCents(4_000_000, 0, 0, 78_000), 3_120);
  assert.equal(billedHkdCents(0, 0, 0, 78_000), 0);
  // The credit part and the rest are added before rounding, not rounded apart: 0.40014 cents each is 0.80028, one cent, not 0 + 0.
  assert.equal(billedHkdCents(1_026, 513, 513 * 78_000, 78_000), 1);
  // And the other way: 0.50076 cents each is 1.00152, one cent, not 1 + 1.
  assert.equal(billedHkdCents(1_284, 642, 642 * 78_000, 78_000), 1);
  // A request whose held credit was refunded: 90 from a lot and 1,000 owed, both at the lot's 7.75; nothing at the period's rate.
  const owed = { requestId: 'r', ts: 't', workload: 'chat', modelId: 'm', billedMicros: 1_090_000, allowanceMicros: 0, topupMicros: 90_000, debtMicros: 1_000_000, creditCentsE8: 1_090_000 * 77_500 };
  assert.equal(usageView(owed, 78_000).billed_hkd, '8.45');
  // Cost beyond the hold that JARVIS absorbed is part of what the request was billed, at the period's rate.
  const absorbed = { ...owed, billedMicros: 1_500_000, topupMicros: 1_000_000, debtMicros: 0, unfundedMicros: 500_000, creditCentsE8: 1_000_000 * 77_500 };
  assert.equal(usageView(absorbed, 78_000).billed_hkd, '11.65');
  // A row from before the value was recorded: everything at the period's rate.
  const { creditCentsE8: _none, ...older } = owed;
  assert.equal(usageView(older, 78_000).billed_hkd, '8.50');
  for (const odd of [-1, 1.5, '7', null]) assert.equal(usageView({ ...owed, creditCentsE8: odd }, 78_000).billed_hkd, '8.50', String(odd));
  // The period's rate as read from its row: a positive whole number, or nothing.
  assert.deepEqual([periodRateE4({ hkdRateE4: 78_000 }), periodRateE4({}), periodRateE4(undefined), periodRateE4({ hkdRateE4: 0 }), periodRateE4({ hkdRateE4: '78000' }), periodRateE4({ hkdRateE4: 7.8 })], [78_000, null, null, null, null, null]);
});

test('exact HK$ arithmetic: whole numbers only, the same answer as the per-lot conversion, and an amount too large is refused', () => {
  for (const rateE4 of [70_000, 77_500, 78_000, 78_231, 90_000]) {
    for (const micros of [0, 1, 641, 642, 6_410, 6_411, 1_090, 6_410_256, 12_903_225, 999_999_999]) {
      assert.equal(centsFromE8(centsE8(micros, rateE4)), microsToHkdCents(micros, rateE4), `${micros} at ${rateE4}`);
      assert.ok(Number.isSafeInteger(centsE8(micros, rateE4)));
      const up = microsToHkdCentsUp(micros, rateE4);
      assert.ok(up >= microsToHkdCents(micros, rateE4) && up - microsToHkdCents(micros, rateE4) <= 1);
    }
  }
  // Half a cent rounds up, just under rounds down: 641.02564... micros is half a cent at 7.80, and 78,000 x 641 = 49,998,000.
  assert.deepEqual([centsFromE8(49_999_999), centsFromE8(50_000_000), centsFromE8(149_999_999), centsFromE8(150_000_000)], [0, 1, 1, 2]);
  assert.deepEqual([microsToHkdCentsUp(0, 78_000), microsToHkdCentsUp(1, 78_000), microsToHkdCentsUp(10_000_000, 78_000)], [0, 1, 7_800]);
  assert.throws(() => centsE8(Number.MAX_SAFE_INTEGER, 78_000), RangeError);
  for (const bad of [-1, 1.5, Number.NaN]) {
    assert.throws(() => centsE8(bad, 78_000), RangeError);
    assert.throws(() => centsFromE8(bad), RangeError);
    assert.throws(() => microsToHkdCentsUp(bad, 78_000), RangeError);
  }
});
