import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../../test-support/load-ts.cjs';

const { historyView, jarvisAiWithCredit, MAX_LOTS_SHOWN, MAX_NOTICES_SHOWN, noticeView, usagePeriodKey, usageView } = loadTs('lambda/ai-proxy/credit-view.ts');
const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');
const { EMPTY_STATE, hkdCentsToMicros, planPurchase } = loadTs('lambda/ai-proxy/credits.ts');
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
const ADDED = ['balance', 'allowance', 'lots', 'debt_usd_micros', 'usage_by_feature', 'notices'];

test('/me shape: every field it had before, unchanged, plus exactly the six the contract adds', () => {
  const plan = MONTHLY;
  const before = jarvisAiStatus(plan, 5_000_000, false, { aiAccessRequestedAt: '2026-11-01T00:00:00.000Z' });
  const after = jarvisAiWithCredit(before, plan, EMPTY_STATE, undefined, [], DEFAULT_CONFIG, now);
  assert.deepEqual(Object.keys(after), [...LEGACY, ...ADDED]);
  for (const field of LEGACY) assert.deepEqual(after[field], before[field], field);
  assert.deepEqual(after.balance, { usd_micros: 0, hkd: '0.00' });
  assert.deepEqual(after.allowance, { included_usd_micros: 20_000_000, used_usd_micros: 5_000_000, resets_at: '2026-12-31T16:00:00.000Z', hkd_rate: '7.8000' });
  assert.deepEqual([after.lots, after.debt_usd_micros, after.notices], [[], 0, []]);
  assert.deepEqual(after.usage_by_feature, {
    chat: { requests: 0, billed_usd_micros: 0 }, mail_analysis: { requests: 0, billed_usd_micros: 0 },
    mail_sort: { requests: 0, billed_usd_micros: 0 }, voice: { requests: 0, billed_usd_micros: 0 },
  });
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
  assert.deepEqual(view(MONTHLY, 0, EMPTY_STATE, period).usage_by_feature, {
    chat: { requests: 2, billed_usd_micros: 3_000 }, mail_analysis: { requests: 0, billed_usd_micros: 0 },
    mail_sort: { requests: 0, billed_usd_micros: 0 }, voice: { requests: 0, billed_usd_micros: 0 },
  });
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
  const base = { request_id: 'r1', time: '2026-12-02T04:00:00.000Z', feature: 'chat', model: 'qwen.qwen3-32b-v1:0', input_tokens: 1000, output_tokens: 500, billed_usd_micros: 1090, status: 'ok' };
  // A row written before top-ups existed was paid by the allowance.
  assert.deepEqual(usageView(stored), { ...base, funding_source: 'allowance', allowance_usd_micros: 1090, topup_usd_micros: 0, debt_usd_micros: 0, estimated: false });
  assert.deepEqual(usageView({ ...stored, allowanceMicros: 300, topupMicros: 790, unfundedMicros: 0, estimated: false }), { ...base, funding_source: 'mixed', allowance_usd_micros: 300, topup_usd_micros: 790, debt_usd_micros: 0, estimated: false });
  assert.deepEqual(usageView({ ...stored, allowanceMicros: 0, topupMicros: 1090, unfundedMicros: 0, estimated: true, status: 'error' }), { ...base, status: 'error', funding_source: 'topup', allowance_usd_micros: 0, topup_usd_micros: 1090, debt_usd_micros: 0, estimated: true });
  assert.equal(usageView({ ...stored, allowanceMicros: 0, topupMicros: 0, unfundedMicros: 1090 }).funding_source, 'none');
  // Cost that became a debt (the held credit was refunded before the request finished) is shown as the user's credit, and its amount apart.
  assert.deepEqual(usageView({ ...stored, allowanceMicros: 0, topupMicros: 90, unfundedMicros: 0, debtMicros: 1000 }), { ...base, funding_source: 'topup', allowance_usd_micros: 0, topup_usd_micros: 90, debt_usd_micros: 1000, estimated: false });
  assert.equal(usageView({ ...stored, allowanceMicros: 0, topupMicros: 0, debtMicros: 1090 }).funding_source, 'topup');
  assert.equal(usageView({ ...stored, allowanceMicros: 90, topupMicros: 0, debtMicros: 1000 }).funding_source, 'mixed');
  // The provider's cost, the region, the app version and the user id stay on the server.
  assert.deepEqual(Object.keys(usageView(stored)), ['request_id', 'time', 'feature', 'model', 'input_tokens', 'output_tokens', 'billed_usd_micros', 'status', 'funding_source', 'allowance_usd_micros', 'topup_usd_micros', 'debt_usd_micros', 'estimated']);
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
