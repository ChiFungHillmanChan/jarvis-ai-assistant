import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { loadTs } from '../../test-support/load-ts.cjs';

const {
  EMPTY_STATE, STALE_RESERVATION_MS, addMonths, admit, balanceMicros, formatHkd, formatRate, hkdCentsToMicros, isExpired, lotStatus,
  microsToHkdCents, planDisputeClosed, planDisputeOpened, planExpiry, planPurchase, planRefund, planRefundFailed, planRefundSkipped, planRelease,
  planReleaseRecorded, planReserve, planSettle, planSweep, spendOrder, spendableMicros,
  beyondHold, holdBesideAllowance, lotRateE4, refundStep, refundTakeable, shortOfHold,
} = loadTs('lambda/ai-proxy/credits.ts');

const { FLAG_KINDS, HISTORY_KINDS, NOTICE_KINDS } = loadTs('lambda/ai-proxy/credits.ts');
const require = createRequire(import.meta.url);
const { documented } = require('../../test-support/readme-contract.cjs');

const RATE = 78_000;
const now = new Date('2026-12-02T04:00:00.000Z');
const later = (ms: number) => new Date(now.getTime() + ms);

/** The state after a mutation, as the store would read it back. */
function apply(state: any, mutation: any) {
  if (!mutation) return state;
  const lots = new Map(state.lots.map((lot: any) => [lot.lotId, lot]));
  for (const lot of mutation.lots) lots.set(lot.lotId, lot);
  const reservations = state.reservations.filter((r: any) => !mutation.release.includes(r.requestId));
  if (mutation.reserve) reservations.push(mutation.reserve);
  return { version: state.version + 1, debtMicros: mutation.debtMicros, disputes: mutation.disputes, lots: [...lots.values()], reservations };
}

const buy = (state: any, lotId: string, hkd: number, at = now, rateE4 = RATE) =>
  apply(state, planPurchase(state, { lotId, paymentIntentId: `pi_${lotId}`, hkdPaidCents: hkd * 100, rateE4, purchasedAt: at.toISOString(), expiryMonths: 12 }, at));

const lotOf = (state: any, lotId: string) => state.lots.find((lot: any) => lot.lotId === lotId);
const request = (over: Record<string, unknown> = {}) => ({ requestId: 'r1', periodKey: 'm2026-12', allowanceMicros: 0, lotMicros: 100_000, exact: true, workload: 'chat', modelId: 'qwen.qwen3-32b-v1:0', requestBytes: 900, maxTokens: 2048, appVersion: '0.6.0', ...over });
const sum = (state: any) => state.lots.reduce((total: number, lot: any) => total + lot.remainingMicros, 0);

const NONE = { entitled: false, source: null, state: 'none', periodKey: null, periodEndsAt: null, includedMicros: 0, capMicros: 0, hardStop: true, meterToStripe: false };
const MONTHLY = { entitled: true, source: 'grant', state: 'complimentary', periodKey: 'm2026-12', periodEndsAt: '2026-12-31T16:00:00.000Z', includedMicros: 20_000_000, capMicros: 20_000_000, hardStop: true, meterToStripe: false };
const TRIAL = { ...MONTHLY, state: 'grant_trial', periodKey: 'gauto-trial', includedMicros: 1_000_000, capMicros: 1_000_000 };

test('HK$ become US$ micros at the lot rate, rounded down, with whole numbers only', () => {
  // HK$50 / 7.80 = US$6.410256...
  assert.equal(hkdCentsToMicros(5_000, RATE), 6_410_256);
  assert.equal(hkdCentsToMicros(10_000, RATE), 12_820_512);
  assert.equal(hkdCentsToMicros(20_000, RATE), 25_641_025);
  assert.equal(hkdCentsToMicros(0, RATE), 0);
  // Exactly divisible: HK$78 at 7.80 is US$10.
  assert.equal(hkdCentsToMicros(7_800, RATE), 10_000_000);
  for (const bad of [1.5, -1, NaN, 2 ** 53]) assert.throws(() => hkdCentsToMicros(bad, RATE), RangeError, String(bad));
  for (const bad of [0, -78_000, 7.8]) assert.throws(() => hkdCentsToMicros(5_000, bad), RangeError, String(bad));
});

test('an unspent pack shows exactly the HK$ paid, at every pack size and across the allowed rates', () => {
  for (const rate of [70_000, 77_500, 78_000, 78_499, 78_500, 90_000]) {
    for (const hkd of [50, 100, 200, 1, 9_999]) {
      const micros = hkdCentsToMicros(hkd * 100, rate);
      assert.equal(microsToHkdCents(micros, rate), hkd * 100, `HK$${hkd} at ${rate}`);
    }
  }
  assert.equal(microsToHkdCents(0, RATE), 0);
  assert.equal(formatHkd(6_320), '63.20');
  assert.equal(formatHkd(5), '0.05');
  assert.equal(formatHkd(5_000), '50.00');
  assert.equal(formatRate(78_000), '7.8000');
  assert.equal(formatRate(77_512), '7.7512');
});

test('the expiry boundary: 12 calendar months after purchase, to the millisecond, and the instant itself is expired', () => {
  assert.equal(addMonths('2026-12-02T04:00:00.000Z', 12), '2027-12-02T04:00:00.000Z');
  // 29 February has no anniversary in 2029, and 31 March + 1 month has no 31 April.
  assert.equal(addMonths('2028-02-29T23:59:59.999Z', 12), '2029-02-28T23:59:59.999Z');
  assert.equal(addMonths('2026-03-31T10:00:00.000Z', 1), '2026-04-30T10:00:00.000Z');
  assert.equal(addMonths('2026-01-31T00:00:00.000Z', 13), '2027-02-28T00:00:00.000Z');
  assert.throws(() => addMonths('not a date', 12), RangeError);

  const state = buy(EMPTY_STATE, 'cs_a', 50);
  const lot = lotOf(state, 'cs_a');
  assert.equal(lot.expiresAt, '2027-12-02T04:00:00.000Z');
  const lastMoment = new Date('2027-12-02T03:59:59.999Z');
  const expiry = new Date('2027-12-02T04:00:00.000Z');
  assert.equal(isExpired(lot, lastMoment), false);
  assert.equal(isExpired(lot, expiry), true);
  // Spendable until the last millisecond, then not: computed at read and spend time, before any job has run.
  assert.equal(spendableMicros(state, lastMoment), 6_410_256);
  assert.equal(spendableMicros(state, expiry), 0);
  assert.equal(balanceMicros(state, expiry), 0);
  assert.equal(lotStatus(lot, lastMoment), 'active');
  assert.equal(lotStatus(lot, expiry), 'expired');
  assert.equal(planReserve(state, request(), lastMoment).ok, true);
  assert.deepEqual(planReserve(state, request(), expiry), { ok: false, code: 'insufficient_credit', balanceMicros: 0, requiredMicros: 100_000 });
  assert.deepEqual(admit(NONE, 0, state, 100_000, false, expiry), { ok: false, code: 'not_entitled' });
});

test('the daily job zeroes an expired lot once and writes one audit line and one notice', () => {
  const state = buy(buy(EMPTY_STATE, 'cs_old', 50), 'cs_new', 100, later(86_400_000));
  const before = new Date('2027-12-02T03:59:59.999Z');
  assert.equal(planExpiry(state, before), null, 'nothing has expired yet');
  const at = new Date('2027-12-02T05:00:00.000Z');
  const mutation = planExpiry(state, at);
  assert.deepEqual(mutation.lots.map((lot: any) => [lot.lotId, lot.remainingMicros, lot.expiredMicros]), [['cs_old', 0, 6_410_256]]);
  assert.deepEqual(mutation.history, [{ kind: 'expiry', at: at.toISOString(), ref: 'cs_old', lotId: 'cs_old', usdMicros: 6_410_256, hkdCents: 5_000, sourceId: 'cs_old' }]);
  assert.deepEqual(mutation.notices, [{ kind: 'expiry', at: at.toISOString(), ref: 'cs_old', lotId: 'cs_old', hkdCents: 5_000, takenHkdCents: 0, debtMicros: 0, debtHkdCents: 0 }]);
  const after = apply(state, mutation);
  assert.equal(lotOf(after, 'cs_new').remainingMicros, 12_820_512, 'the other lot is untouched');
  assert.equal(planExpiry(after, at), null, 'a second run writes nothing');
});

test('expiry zeroes one lot per call, the earliest expiry first, so each write stays small however many lots have expired', () => {
  let state = buy(EMPTY_STATE, 'cs_second', 50, later(1_000));
  state = buy(state, 'cs_first', 50, now);
  state = buy(state, 'cs_third', 100, later(2_000));
  state = buy(state, 'cs_live', 50, later(40 * 86_400_000));
  const at = new Date('2027-12-03T00:00:00.000Z');
  const order: string[] = [];
  for (let mutation = planExpiry(state, at); mutation; mutation = planExpiry(state, at)) {
    assert.deepEqual([mutation.lots.length, mutation.history.length, mutation.notices.length], [1, 1, 1]);
    order.push(mutation.lots[0].lotId);
    state = apply(state, mutation);
  }
  assert.deepEqual(order, ['cs_first', 'cs_second', 'cs_third']);
  assert.deepEqual(state.lots.map((lot: any) => [lot.lotId, lot.remainingMicros, lot.expiredMicros]), [['cs_second', 0, 6_410_256], ['cs_first', 0, 6_410_256], ['cs_third', 0, 12_820_512], ['cs_live', 6_410_256, 0]]);
});

test('an expired lot that a request in flight still holds is left for the next run', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  const almost = new Date('2027-12-02T03:59:59.000Z');
  state = apply(state, planReserve(state, request(), almost).mutation);
  const at = new Date('2027-12-02T04:00:01.000Z');
  assert.equal(planExpiry(state, at), null);
  // The request settles from the hold it took before the expiry, and the next run zeroes what is left.
  const settled = planSettle(state, 'r1', 40_000, at);
  state = apply(state, settled.mutation);
  assert.equal(lotOf(state, 'cs_a').remainingMicros, 6_410_256 - 40_000);
  assert.equal(apply(state, planExpiry(state, at)).lots[0].remainingMicros, 0);
});

test('the same purchase applied twice creates one lot', () => {
  const purchase = { lotId: 'cs_a', paymentIntentId: 'pi_a', hkdPaidCents: 5_000, rateE4: RATE, purchasedAt: now.toISOString(), expiryMonths: 12 };
  const first = planPurchase(EMPTY_STATE, purchase, now);
  assert.equal(first.createdLot, 'cs_a');
  assert.deepEqual(first.lots, [{
    lotId: 'cs_a', paymentIntentId: 'pi_a', hkdPaidCents: 5_000, rateE4: RATE, usdMicros: 6_410_256, remainingMicros: 6_410_256,
    refundedCents: 0, refundedMicros: 0, unrefundedCents: 0, expiredMicros: 0, expiredReturnedMicros: 0, debtPaidMicros: 0,
    purchasedAt: now.toISOString(), expiresAt: '2027-12-02T04:00:00.000Z',
  }]);
  assert.deepEqual(first.history, [{ kind: 'purchase', at: now.toISOString(), ref: 'cs_a', lotId: 'cs_a', usdMicros: 6_410_256, hkdCents: 5_000, sourceId: 'cs_a' }]);
  const state = apply(EMPTY_STATE, first);
  assert.equal(planPurchase(state, purchase, later(5_000)), null);
  assert.equal(planPurchase(state, { ...purchase, hkdPaidCents: 20_000 }, later(5_000)), null, 'whatever a later delivery says');
  assert.throws(() => planPurchase(EMPTY_STATE, { ...purchase, hkdPaidCents: 0 }, now), RangeError);
});

test('rate fixed per lot: after the configured rate changes, the old lot still shows its HK$ and the new lot uses the new rate', () => {
  let state = buy(EMPTY_STATE, 'cs_old', 50, now, 78_000);
  state = buy(state, 'cs_new', 50, later(1_000), 77_500);
  const [older, newer] = [lotOf(state, 'cs_old'), lotOf(state, 'cs_new')];
  assert.deepEqual([older.rateE4, older.usdMicros], [78_000, 6_410_256]);
  assert.deepEqual([newer.rateE4, newer.usdMicros], [77_500, 6_451_612]);
  assert.equal(microsToHkdCents(older.remainingMicros, older.rateE4), 5_000);
  assert.equal(microsToHkdCents(newer.remainingMicros, newer.rateE4), 5_000);
  // Half of the old lot spent: it shows HK$25.00 at its own rate, not at the new one.
  state = apply(state, planReserve(state, request({ lotMicros: 3_205_128 }), later(2_000)).mutation);
  state = apply(state, planSettle(state, 'r1', 3_205_128, later(3_000)).mutation);
  assert.equal(microsToHkdCents(lotOf(state, 'cs_old').remainingMicros, 78_000), 2_500);
  assert.equal(microsToHkdCents(lotOf(state, 'cs_old').remainingMicros, 77_500), 2_484, 'the new rate would show a different figure');
});

test('spend order is earliest expiry, then earliest purchase, and skips empty and expired lots', () => {
  const lot = (lotId: string, purchasedAt: string, expiresAt: string, remainingMicros = 1_000) => ({ lotId, purchasedAt, expiresAt, remainingMicros });
  const lots = [
    lot('cs_late', '2026-06-01T00:00:00.000Z', '2027-06-01T00:00:00.000Z'),
    lot('cs_tie_b', '2026-03-02T00:00:00.000Z', '2027-03-01T00:00:00.000Z'),
    lot('cs_tie_a', '2026-03-01T00:00:00.000Z', '2027-03-01T00:00:00.000Z'),
    lot('cs_empty', '2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', 0),
    lot('cs_expired', '2025-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
    lot('cs_same_b', '2026-03-01T00:00:00.000Z', '2027-03-01T00:00:00.000Z'),
  ];
  assert.deepEqual(spendOrder(lots, now).map((l: any) => l.lotId), ['cs_same_b', 'cs_tie_a', 'cs_tie_b', 'cs_late']);
});

test('a spend spanning the allowance and two lots: allowance first, then lots by earliest expiry', () => {
  // US$0.30 of allowance left; two lots, the older (earlier expiry) holding less than the request needs.
  let state = buy(EMPTY_STATE, 'cs_first', 50, now);
  state = buy(state, 'cs_second', 100, later(86_400_000));
  // Spend the first lot down to US$0.25.
  state = apply(state, planReserve(state, request({ requestId: 'r0', lotMicros: 6_160_256 }), later(86_400_001)).mutation);
  state = apply(state, planSettle(state, 'r0', 6_160_256, later(86_400_002)).mutation);
  assert.equal(lotOf(state, 'cs_first').remainingMicros, 250_000);

  const at = later(86_500_000);
  const admission = admit(MONTHLY, 19_700_000, state, 1_000_000, false, at);
  assert.deepEqual(admission, { ok: true, periodKey: 'm2026-12', allowanceMicros: 300_000, lotMicros: 700_000, exact: false });
  const reserved = planReserve(state, request({ ...admission, requestId: 'r1' }), at);
  assert.deepEqual(reserved.reservation.holds, [{ lotId: 'cs_first', micros: 250_000 }, { lotId: 'cs_second', micros: 450_000 }]);
  assert.equal(reserved.reservation.totalMicros, 700_000);
  state = apply(state, reserved.mutation);
  assert.equal(spendableMicros(state, at), 12_820_512 - 450_000);

  // The request costs US$0.80: 0.30 from the allowance, 0.25 empties the first lot, 0.25 comes from the second.
  const settled = planSettle(state, 'r1', 800_000, at);
  assert.deepEqual(settled.split, { allowanceMicros: 300_000, topupMicros: 500_000, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_first', micros: 250_000 }, { lotId: 'cs_second', micros: 250_000 }] });
  state = apply(state, settled.mutation);
  assert.equal(lotOf(state, 'cs_first').remainingMicros, 0);
  assert.equal(lotOf(state, 'cs_second').remainingMicros, 12_820_512 - 250_000);
  assert.deepEqual(state.reservations, [], 'the rest of the hold is released');
  assert.equal(spendableMicros(state, at), 12_820_512 - 250_000);
  assert.equal(planSettle(state, 'r1', 800_000, at), null, 'settling again finds nothing to settle');
});

test('a request the allowance covers in full reserves nothing, and a cheap request leaves the lots untouched', () => {
  const state = buy(EMPTY_STATE, 'cs_a', 50);
  assert.deepEqual(admit(MONTHLY, 1_000_000, state, 800_000, false, now), { ok: true, periodKey: 'm2026-12', allowanceMicros: 19_000_000, lotMicros: 0, exact: false });
  // Part of the maximum is held on the lot, but the real cost fits the allowance: the whole hold is released.
  const admission = admit(MONTHLY, 19_900_000, state, 800_000, false, now);
  assert.deepEqual(admission, { ok: true, periodKey: 'm2026-12', allowanceMicros: 100_000, lotMicros: 700_000, exact: false });
  const held = apply(state, planReserve(state, request(admission), now).mutation);
  const settled = planSettle(held, 'r1', 60_000, now);
  assert.deepEqual(settled.split, { allowanceMicros: 60_000, topupMicros: 0, unfundedMicros: 0, debtMicros: 0, lots: [] });
  assert.equal(apply(held, settled.mutation).lots[0].remainingMicros, 6_410_256);
});

test('with allowance left, a request is admitted even when the lots cannot cover the rest of its maximum; the overshoot stays on the allowance', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planReserve(state, request({ requestId: 'r0', lotMicros: 6_400_000 }), now).mutation);
  state = apply(state, planSettle(state, 'r0', 6_400_000, now).mutation);
  // US$0.01 of credit and US$0.05 of allowance against a maximum of US$0.80.
  const admission = admit(MONTHLY, 19_950_000, state, 800_000, false, now);
  assert.deepEqual(admission, { ok: true, periodKey: 'm2026-12', allowanceMicros: 50_000, lotMicros: 10_256, exact: false });
  state = apply(state, planReserve(state, request(admission), now).mutation);
  const settled = planSettle(state, 'r1', 90_000, now);
  // 0.05 allowance, 0.010256 from the lot, and the remaining 0.029744 overshoots the allowance as it did before top-ups.
  assert.deepEqual(settled.split, { allowanceMicros: 79_744, topupMicros: 10_256, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_a', micros: 10_256 }] });
  assert.equal(apply(state, settled.mutation).lots[0].remainingMicros, 0);
  assert.deepEqual(settled.mutation.flags, []);
});

test('admission: who is refused and why, in order', () => {
  const funded = buy(EMPTY_STATE, 'cs_a', 50);
  const cases: [string, any, number, any, boolean, any][] = [
    ['no plan, no credit', NONE, 0, EMPTY_STATE, false, { ok: false, code: 'not_entitled' }],
    ['no plan, credit', NONE, 0, funded, false, { ok: true, periodKey: 'm2026-12', allowanceMicros: 0, lotMicros: 100_000, exact: true }],
    ['monthly allowance used up, no credit', MONTHLY, 20_000_000, EMPTY_STATE, false, { ok: false, code: 'cap_reached' }],
    ['trial used up, no credit', TRIAL, 1_000_000, EMPTY_STATE, false, { ok: false, code: 'trial_credit_used' }],
    ['trial used up, credit', TRIAL, 1_000_000, funded, false, { ok: true, periodKey: 'gauto-trial', allowanceMicros: 0, lotMicros: 100_000, exact: true }],
    ['paused, plan', MONTHLY, 0, funded, true, { ok: false, code: 'paused' }],
    ['paused, credit only', NONE, 0, funded, true, { ok: false, code: 'paused' }],
    ['paused, nothing', NONE, 0, EMPTY_STATE, true, { ok: false, code: 'not_entitled' }],
    ['suspended by an admin', { ...NONE, state: 'suspended' }, 0, funded, false, { ok: false, code: 'suspended' }],
    ['open dispute', MONTHLY, 0, { ...funded, disputes: ['dp_1'] }, false, { ok: false, code: 'suspended' }],
    ['debt, with a plan', MONTHLY, 0, { ...EMPTY_STATE, debtMicros: 1 }, false, { ok: false, code: 'settle_balance' }],
    ['debt, no plan', NONE, 0, { ...EMPTY_STATE, debtMicros: 5_000 }, false, { ok: false, code: 'settle_balance' }],
    ['dispute and debt', NONE, 0, { ...EMPTY_STATE, debtMicros: 5_000, disputes: ['dp_1'] }, false, { ok: false, code: 'suspended' }],
  ];
  for (const [name, plan, used, state, paused, expected] of cases) assert.deepEqual(admit(plan, used, state, 100_000, paused, now), expected, name);
  // Credit that cannot cover the request's maximum cost: refused with both figures.
  assert.deepEqual(admit(NONE, 0, funded, 7_000_000, false, now), { ok: false, code: 'insufficient_credit', balanceMicros: 6_410_256, requiredMicros: 7_000_000 });
  // The Hong Kong month is the usage period when only credit pays: 16:00 UTC on the 31st is already January there.
  assert.equal(admit(NONE, 0, buy(EMPTY_STATE, 'cs_b', 50), 1, false, new Date('2026-12-31T16:00:00.000Z')).periodKey, 'm2027-01');
});

test('a reservation never holds more than is spendable, and credit held by one request is not spendable by the next', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  const first = planReserve(state, request({ requestId: 'r1', lotMicros: 6_000_000 }), now);
  state = apply(state, first.mutation);
  assert.equal(balanceMicros(state, now), 6_410_256, 'the balance still counts held credit');
  assert.equal(spendableMicros(state, now), 410_256);
  assert.deepEqual(planReserve(state, request({ requestId: 'r2', lotMicros: 500_000 }), now), { ok: false, code: 'insufficient_credit', balanceMicros: 410_256, requiredMicros: 500_000 });
  assert.deepEqual(admit(NONE, 0, state, 500_000, false, now), { ok: false, code: 'insufficient_credit', balanceMicros: 410_256, requiredMicros: 500_000 });
  // Not exact (some allowance is left): it takes what there is, and nothing when there is nothing.
  const partial = planReserve(state, request({ requestId: 'r2', lotMicros: 500_000, exact: false, allowanceMicros: 10 }), now);
  assert.equal(partial.reservation.totalMicros, 410_256);
  state = apply(state, partial.mutation);
  assert.deepEqual(planReserve(state, request({ requestId: 'r3', lotMicros: 1, exact: false, allowanceMicros: 10 }), now), { ok: true, reservation: null, mutation: null });
  // The same request again finds its hold and writes nothing.
  assert.deepEqual(planReserve(state, request({ requestId: 'r1', lotMicros: 6_000_000 }), now), { ok: true, reservation: first.reservation, mutation: null });
  // Releasing gives the credit back in full.
  state = apply(state, planRelease(state, 'r1', now));
  assert.equal(spendableMicros(state, now), 6_000_000);
  assert.equal(planRelease(state, 'r1', now), null);
  assert.equal(sum(state), 6_410_256);
});

test('a reservation is refused once a dispute opens or a debt appears', () => {
  const state = buy(EMPTY_STATE, 'cs_a', 50);
  assert.deepEqual(planReserve({ ...state, disputes: ['dp_1'] }, request(), now), { ok: false, code: 'suspended' });
  assert.deepEqual(planReserve({ ...state, debtMicros: 1 }, request(), now), { ok: false, code: 'settle_balance' });
});

test('a lot is never debited beyond its hold: cost past the hold is flagged as unfunded, never taken and never a debt', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planReserve(state, request({ lotMicros: 100_000 }), now).mutation);
  const settled = planSettle(state, 'r1', 130_000, now);
  assert.deepEqual(settled.split, { allowanceMicros: 0, topupMicros: 100_000, unfundedMicros: 30_000, debtMicros: 0, lots: [{ lotId: 'cs_a', micros: 100_000 }] });
  assert.deepEqual(settled.mutation.flags, [{ kind: 'unfunded_spend', ref: 'r1', at: now.toISOString(), details: { requestId: 'r1', billedMicros: 130_000, heldMicros: 100_000, unfundedMicros: 30_000 } }]);
  const after = apply(state, settled.mutation);
  assert.equal(after.lots[0].remainingMicros, 6_410_256 - 100_000);
  assert.equal(after.debtMicros, 0);
  assert.throws(() => planSettle(state, 'r1', 1.5, now), RangeError);
});

test('a refund after partial spend is deducted from the lot, converted at the lot rate', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planReserve(state, request({ lotMicros: 1_000_000 }), now).mutation);
  state = apply(state, planSettle(state, 'r1', 1_000_000, now).mutation);
  const at = later(60_000);
  // HK$20 back: 2000 cents at 7.80 = US$2.564102.
  const mutation = planRefund(state, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000 }, false, at);
  const lot = mutation.lots[0];
  assert.deepEqual([lot.remainingMicros, lot.refundedCents, lot.refundedMicros], [5_410_256 - 2_564_102, 2_000, 2_564_102]);
  assert.equal(mutation.debtMicros, 0);
  assert.deepEqual(mutation.refund, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000, countedCents: 2_000, reusedCents: 0, usdMicros: 2_564_102, fromLotMicros: 2_564_102, fromExpiredMicros: 0, fromOtherLotsMicros: 0, debtMicros: 0, appliedAt: at.toISOString() });
  assert.deepEqual(mutation.history, [{ kind: 'refund', at: at.toISOString(), ref: 're_1', lotId: 'cs_a', usdMicros: 2_564_102, hkdCents: 2_000, sourceId: 're_1' }]);
  assert.deepEqual(mutation.notices, [{ kind: 'refund', at: at.toISOString(), ref: 're_1', lotId: 'cs_a', hkdCents: 2_000, takenHkdCents: 0, debtMicros: 0, debtHkdCents: 0 }]);
  assert.deepEqual(mutation.flags, []);
  assert.equal(lotStatus(lot, at), 'active');
});

test('the same refund applied twice deducts once', () => {
  const state = buy(EMPTY_STATE, 'cs_a', 50);
  const refund = { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000 };
  const after = apply(state, planRefund(state, refund, false, now));
  assert.equal(planRefund(after, refund, true, later(1_000)), null);
  assert.equal(after.lots[0].remainingMicros, 6_410_256 - 2_564_102);
  assert.throws(() => planRefund(EMPTY_STATE, refund, false, now), /does not exist/);
});

test('two partial refunds on one charge are two deductions that together remove exactly what the purchase gave', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planRefund(state, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000 }, false, now));
  assert.equal(state.lots[0].remainingMicros, 6_410_256 - 2_564_102);
  const second = planRefund(state, { refundId: 're_2', kind: 'refund', lotId: 'cs_a', hkdCents: 3_000 }, false, later(1_000));
  // 3000 cents alone would be 3,846,153 micros; on the running total it is 3,846,154, so no micro is left behind.
  assert.equal(second.refund.usdMicros, 3_846_154);
  state = apply(state, second);
  assert.deepEqual([state.lots[0].remainingMicros, state.lots[0].refundedCents, state.lots[0].refundedMicros], [0, 5_000, 6_410_256]);
  assert.equal(state.debtMicros, 0);
  assert.equal(lotStatus(state.lots[0], now), 'refunded');
});

test('a refund larger than the lot has left takes the shortfall from other lots by earliest expiry, then records a debt', () => {
  let state = buy(EMPTY_STATE, 'cs_refunded', 50, now);
  state = buy(state, 'cs_later', 50, later(2 * 86_400_000), 77_500);
  state = buy(state, 'cs_sooner', 50, later(86_400_000));
  // Most of each lot is already spent: US$0.410256, US$2 and US$1 are left.
  const left: Record<string, number> = { cs_refunded: 410_256, cs_later: 2_000_000, cs_sooner: 1_000_000 };
  state = { ...state, lots: state.lots.map((lot: any) => ({ ...lot, remainingMicros: left[lot.lotId] })) };
  assert.deepEqual(state.lots.map((lot: any) => [lot.lotId, lot.remainingMicros]), [['cs_refunded', 410_256], ['cs_later', 2_000_000], ['cs_sooner', 1_000_000]]);

  const at = later(4 * 86_400_000);
  const mutation = planRefund(state, { refundId: 're_full', kind: 'refund', lotId: 'cs_refunded', hkdCents: 5_000 }, false, at);
  // 6,410,256 to remove: 410,256 from the lot, 1,000,000 from the lot expiring sooner, 2,000,000 from the later one, 3,000,000 owed.
  assert.deepEqual(mutation.refund, { refundId: 're_full', kind: 'refund', lotId: 'cs_refunded', hkdCents: 5_000, countedCents: 5_000, reusedCents: 0, usdMicros: 6_410_256, fromLotMicros: 410_256, fromExpiredMicros: 0, fromOtherLotsMicros: 3_000_000, debtMicros: 3_000_000, appliedAt: at.toISOString() });
  assert.equal(mutation.debtMicros, 3_000_000);
  assert.deepEqual(mutation.history, [
    { kind: 'refund', at: at.toISOString(), ref: 're_full', lotId: 'cs_refunded', usdMicros: 6_410_256, hkdCents: 5_000, sourceId: 're_full' },
    { kind: 'refund_shortfall', at: at.toISOString(), ref: 're_full#cs_sooner', lotId: 'cs_sooner', usdMicros: 1_000_000, hkdCents: 780, sourceId: 're_full' },
    { kind: 'refund_shortfall', at: at.toISOString(), ref: 're_full#cs_later', lotId: 'cs_later', usdMicros: 2_000_000, hkdCents: 1_550, sourceId: 're_full' },
    { kind: 'debt', at: at.toISOString(), ref: 're_full', lotId: 'cs_refunded', usdMicros: 3_000_000, hkdCents: 2_340, sourceId: 're_full' },
  ]);
  // The notice says HK$50 was refunded and HK$23.40 of credit used from that purchase was taken from the balance.
  assert.deepEqual(mutation.notices, [{ kind: 'refund', at: at.toISOString(), ref: 're_full', lotId: 'cs_refunded', hkdCents: 5_000, takenHkdCents: 2_340, debtMicros: 3_000_000, debtHkdCents: 2_340 }]);
  assert.deepEqual(mutation.flags.map((flag: any) => [flag.kind, flag.details.debtMicros]), [['debt_recorded', 3_000_000]]);
  state = apply(state, mutation);
  assert.equal(sum(state), 0);
  assert.deepEqual(admit(MONTHLY, 0, state, 100_000, false, at), { ok: false, code: 'settle_balance' });
});

test('the next top-up settles the debt first, and only the rest becomes credit', () => {
  const owing = { ...EMPTY_STATE, version: 3, debtMicros: 3_000_000 };
  const at = later(86_400_000);
  const mutation = planPurchase(owing, { lotId: 'cs_new', paymentIntentId: 'pi_new', hkdPaidCents: 5_000, rateE4: RATE, purchasedAt: at.toISOString(), expiryMonths: 12 }, at);
  assert.equal(mutation.debtMicros, 0);
  const lot = mutation.lots[0];
  assert.deepEqual([lot.usdMicros, lot.remainingMicros, lot.debtPaidMicros], [6_410_256, 3_410_256, 3_000_000]);
  assert.deepEqual(mutation.history, [
    { kind: 'purchase', at: at.toISOString(), ref: 'cs_new', lotId: 'cs_new', usdMicros: 6_410_256, hkdCents: 5_000, sourceId: 'cs_new' },
    { kind: 'debt_settlement', at: at.toISOString(), ref: 'cs_new#cs_new', lotId: 'cs_new', usdMicros: 3_000_000, hkdCents: 2_340, sourceId: 'cs_new' },
  ]);
  const state = apply(owing, mutation);
  assert.equal(microsToHkdCents(lot.remainingMicros, RATE), 2_660, 'HK$26.60 of the HK$50 is left to spend');
  assert.equal(admit(NONE, 0, state, 100_000, false, at).ok, true);

  // A debt larger than the pack: the whole pack goes to it and the rest is still owed.
  const deep = planPurchase({ ...EMPTY_STATE, debtMicros: 10_000_000 }, { lotId: 'cs_small', paymentIntentId: null, hkdPaidCents: 5_000, rateE4: RATE, purchasedAt: at.toISOString(), expiryMonths: 12 }, at);
  assert.deepEqual([deep.debtMicros, deep.lots[0].remainingMicros, deep.lots[0].debtPaidMicros], [3_589_744, 0, 6_410_256]);
  assert.deepEqual(admit(NONE, 0, apply(EMPTY_STATE, deep), 100_000, false, at), { ok: false, code: 'settle_balance' });
});

// ---- A refund or a lost dispute while a request holds the lot (DECISIONS, P09) ----

const refundOf = (lotId: string, refundId = 're_1', hkdCents = 5_000) => ({ refundId, kind: 'refund', lotId, hkdCents });
const lotsOf = (state: any) => Object.fromEntries(state.lots.map((lot: any) => [lot.lotId, lot.remainingMicros]));
/** What the user holds once debts are counted: the same whatever order a refund and a settlement arrive in. */
const net = (state: any) => sum(state) - state.debtMicros;
const setRemaining = (state: any, lotId: string, remainingMicros: number) => ({ ...state, lots: state.lots.map((lot: any) => (lot.lotId === lotId ? { ...lot, remainingMicros } : lot)) });

test('review sequence A: a refund takes the lot whatever a request holds on it, leaves the other lot alone, and the request then spends from the other lot', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = buy(state, 'cs_b', 50, later(1_000));
  state = apply(state, planReserve(state, request({ lotMicros: 100_000 }), later(2_000)).mutation);
  const at = later(3_000);
  const refunded = planRefund(state, refundOf('cs_a'), false, at);
  // Only cs_a is written, and it is empty. Nothing is taken from other credit and nothing is owed.
  assert.deepEqual(refunded.lots.map((lot: any) => [lot.lotId, lot.remainingMicros]), [['cs_a', 0]]);
  assert.deepEqual(refunded.refund, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000, countedCents: 5_000, reusedCents: 0, usdMicros: 6_410_256, fromLotMicros: 6_410_256, fromExpiredMicros: 0, fromOtherLotsMicros: 0, debtMicros: 0, appliedAt: at.toISOString() });
  assert.deepEqual(refunded.notices, [{ kind: 'refund', at: at.toISOString(), ref: 're_1', lotId: 'cs_a', hkdCents: 5_000, takenHkdCents: 0, debtMicros: 0, debtHkdCents: 0 }]);
  assert.deepEqual(refunded.history.map((entry: any) => entry.kind), ['refund']);
  assert.deepEqual([refunded.debtMicros, refunded.flags], [0, []]);
  state = apply(state, refunded);
  assert.deepEqual(lotsOf(state), { cs_a: 0, cs_b: 6_410_256 });
  assert.equal(lotStatus(lotOf(state, 'cs_a'), at), 'refunded');
  // The user is not locked out while the request is in flight.
  assert.equal(admit(NONE, 0, state, 100_000, false, at).ok, true);

  const settled = planSettle(state, 'r1', 5_000, later(4_000));
  assert.deepEqual(settled.split, { allowanceMicros: 0, topupMicros: 5_000, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_b', micros: 5_000 }] });
  assert.deepEqual([settled.mutation.history, settled.mutation.notices, settled.mutation.flags, settled.mutation.debtMicros], [[], [], [], 0]);
  state = apply(state, settled.mutation);
  assert.deepEqual(lotsOf(state), { cs_a: 0, cs_b: 6_405_256 });
  assert.deepEqual(state.reservations, []);
});

test('review sequence B: with one lot, the refund records no debt and locks nobody out; the debt is recorded when the request settles, with its own ledger line, notice and flag', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planReserve(state, request({ lotMicros: 100_000 }), later(1_000)).mutation);
  const refunded = planRefund(state, refundOf('cs_a'), false, later(2_000));
  assert.deepEqual([refunded.debtMicros, refunded.refund.debtMicros, refunded.flags], [0, 0, []]);
  assert.deepEqual(refunded.history.map((entry: any) => entry.kind), ['refund']);
  assert.deepEqual(refunded.notices.map((notice: any) => [notice.kind, notice.takenHkdCents, notice.debtMicros]), [['refund', 0, 0]]);
  state = apply(state, refunded);
  // No credit is left, so a new request gets the answer of a user without credit, not `settle_balance`.
  assert.deepEqual(admit(NONE, 0, state, 100_000, false, later(2_000)), admit(NONE, 0, EMPTY_STATE, 100_000, false, later(2_000)));
  assert.notEqual(admit(NONE, 0, state, 100_000, false, later(2_000)).code, 'settle_balance');

  const at = later(3_000);
  const settled = planSettle(state, 'r1', 5_000, at);
  assert.deepEqual(settled.split, { allowanceMicros: 0, topupMicros: 0, unfundedMicros: 0, debtMicros: 5_000, lots: [] });
  assert.equal(settled.mutation.debtMicros, 5_000);
  // US$0.005 at 7.80 is HK$0.039: 4 cents.
  assert.deepEqual(settled.mutation.history, [{ kind: 'debt', at: at.toISOString(), ref: 'r1', lotId: 'cs_a', usdMicros: 5_000, hkdCents: 4, sourceId: 'r1' }]);
  assert.deepEqual(settled.mutation.notices, [{ kind: 'debt', at: at.toISOString(), ref: 'r1', lotId: 'cs_a', hkdCents: 4, takenHkdCents: 0, debtMicros: 5_000, debtHkdCents: 4 }]);
  assert.deepEqual(settled.mutation.flags, [{ kind: 'debt_recorded', ref: 'r1', at: at.toISOString(), details: { requestId: 'r1', lotId: 'cs_a', debtMicros: 5_000 } }]);
  state = apply(state, settled.mutation);
  assert.deepEqual([lotsOf(state), state.debtMicros, state.reservations], [{ cs_a: 0 }, 5_000, []]);
  assert.deepEqual(admit(NONE, 0, state, 100_000, false, at), { ok: false, code: 'settle_balance' });
  // A request that used nothing owes nothing.
  let unused = buy(EMPTY_STATE, 'cs_a', 50);
  unused = apply(unused, planReserve(unused, request({ lotMicros: 100_000 }), later(1_000)).mutation);
  unused = apply(unused, planRefund(unused, refundOf('cs_a'), false, later(2_000)));
  const released = planRelease(unused, 'r1', at);
  assert.deepEqual([released.debtMicros, released.history, released.notices, released.flags], [0, [], [], []]);
});

test('refund, then settle: the part the held lot can no longer pay comes from the free credit of other lots, below, equal to and above what they can cover', () => {
  // The request holds US$0.10 on cs_a and settles at US$0.06 after cs_a was refunded. cs_b has `free` left.
  for (const [free, fromOther, debt] of [[20_000, 20_000, 40_000], [60_000, 60_000, 0], [100_000, 60_000, 0]] as const) {
    let state = buy(EMPTY_STATE, 'cs_a', 50);
    state = setRemaining(buy(state, 'cs_b', 50, later(1_000)), 'cs_b', free);
    state = apply(state, planReserve(state, request({ lotMicros: 100_000 }), later(2_000)).mutation);
    assert.deepEqual(state.reservations[0].holds, [{ lotId: 'cs_a', micros: 100_000 }]);
    // The other order, for comparison: settle first, then the refund.
    let reversed = apply(state, planSettle(state, 'r1', 60_000, later(3_000)).mutation);
    reversed = apply(reversed, planRefund(reversed, refundOf('cs_a'), false, later(4_000)));

    state = apply(state, planRefund(state, refundOf('cs_a'), false, later(3_000)));
    assert.deepEqual([lotsOf(state), state.debtMicros], [{ cs_a: 0, cs_b: free }, 0], `refund, free ${free}`);
    const settled = planSettle(state, 'r1', 60_000, later(4_000));
    assert.deepEqual(settled.split, { allowanceMicros: 0, topupMicros: fromOther, unfundedMicros: 0, debtMicros: debt, lots: [{ lotId: 'cs_b', micros: fromOther }] }, `split, free ${free}`);
    assert.deepEqual(settled.mutation.history.map((entry: any) => [entry.kind, entry.usdMicros]), debt > 0 ? [['debt', debt]] : [], `ledger, free ${free}`);
    assert.deepEqual(settled.mutation.notices.map((notice: any) => [notice.kind, notice.debtMicros]), debt > 0 ? [['debt', debt]] : []);
    assert.deepEqual(settled.mutation.flags.map((flag: any) => [flag.kind, flag.details.debtMicros]), debt > 0 ? [['debt_recorded', debt]] : []);
    state = apply(state, settled.mutation);
    assert.deepEqual([lotsOf(state), state.debtMicros], [{ cs_a: 0, cs_b: free - fromOther }, debt], `settled, free ${free}`);
    // Either order leaves the user with the same: no order creates credit or loses a debt.
    assert.equal(net(state), net(reversed), `net, free ${free}`);
    assert.equal(net(state), free - 60_000);
  }
});

test('refund, then settle: only FREE credit of other lots is drawn on; credit another request holds is left to that request', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = setRemaining(buy(state, 'cs_b', 50, later(1_000)), 'cs_b', 50_000);
  state = apply(state, planReserve(state, request({ requestId: 'r1', lotMicros: 100_000 }), later(2_000)).mutation);
  state = apply(state, planRefund(state, refundOf('cs_a'), false, later(3_000)));
  // A second request now holds all of cs_b.
  state = apply(state, planReserve(state, request({ requestId: 'r2', lotMicros: 50_000 }), later(4_000)).mutation);
  assert.deepEqual(state.reservations.map((r: any) => r.holds), [[{ lotId: 'cs_a', micros: 100_000 }], [{ lotId: 'cs_b', micros: 50_000 }]]);
  const first = planSettle(state, 'r1', 30_000, later(5_000));
  assert.deepEqual(first.split, { allowanceMicros: 0, topupMicros: 0, unfundedMicros: 0, debtMicros: 30_000, lots: [] });
  state = apply(state, first.mutation);
  assert.deepEqual([lotsOf(state), state.debtMicros], [{ cs_a: 0, cs_b: 50_000 }, 30_000]);
  // The second request is paid from its own hold in full; what it does not use then pays the debt, and no more than the debt.
  const second = planSettle(state, 'r2', 10_000, later(6_000));
  assert.deepEqual(second.split, { allowanceMicros: 0, topupMicros: 10_000, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_b', micros: 10_000 }] });
  assert.deepEqual(second.mutation.history, [{ kind: 'debt_settlement', at: later(6_000).toISOString(), ref: 'r2#cs_b', lotId: 'cs_b', usdMicros: 30_000, hkdCents: 23, sourceId: 'r2' }]);
  state = apply(state, second.mutation);
  assert.deepEqual([lotsOf(state), state.debtMicros], [{ cs_a: 0, cs_b: 10_000 }, 0]);
});

test('two requests hold the refunded lot: each settles from the free credit of the other lot while it lasts, then the rest is owed', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = setRemaining(buy(state, 'cs_b', 50, later(1_000)), 'cs_b', 8_000);
  state = apply(state, planReserve(state, request({ requestId: 'r1', lotMicros: 100_000 }), later(2_000)).mutation);
  state = apply(state, planReserve(state, request({ requestId: 'r2', lotMicros: 100_000 }), later(2_500)).mutation);
  assert.deepEqual(state.reservations.map((r: any) => r.holds), [[{ lotId: 'cs_a', micros: 100_000 }], [{ lotId: 'cs_a', micros: 100_000 }]]);
  state = apply(state, planRefund(state, refundOf('cs_a'), false, later(3_000)));
  assert.deepEqual([lotsOf(state), state.debtMicros], [{ cs_a: 0, cs_b: 8_000 }, 0]);
  const first = planSettle(state, 'r1', 5_000, later(4_000));
  assert.deepEqual(first.split, { allowanceMicros: 0, topupMicros: 5_000, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_b', micros: 5_000 }] });
  state = apply(state, first.mutation);
  const second = planSettle(state, 'r2', 7_000, later(5_000));
  assert.deepEqual(second.split, { allowanceMicros: 0, topupMicros: 3_000, unfundedMicros: 0, debtMicros: 4_000, lots: [{ lotId: 'cs_b', micros: 3_000 }] });
  assert.deepEqual(second.mutation.history.map((entry: any) => [entry.kind, entry.ref, entry.usdMicros]), [['debt', 'r2', 4_000]]);
  state = apply(state, second.mutation);
  assert.deepEqual([lotsOf(state), state.debtMicros, state.reservations], [{ cs_a: 0, cs_b: 0 }, 4_000, []]);
});

test('a partial refund leaves the lot less than two requests hold on it: each is paid from the lot while it lasts and never takes it below zero', () => {
  let state = setRemaining(buy(EMPTY_STATE, 'cs_a', 50), 'cs_a', 2_764_102);
  state = apply(state, planReserve(state, request({ requestId: 'r1', lotMicros: 150_000 }), later(1_000)).mutation);
  state = apply(state, planReserve(state, request({ requestId: 'r2', lotMicros: 150_000 }), later(1_500)).mutation);
  // HK$20 of the HK$50 is refunded: US$2.564102 goes, US$0.20 is left under US$0.30 of holds.
  state = apply(state, planRefund(state, refundOf('cs_a', 're_part', 2_000), false, later(2_000)));
  assert.deepEqual([lotsOf(state), state.debtMicros], [{ cs_a: 200_000 }, 0]);
  const first = planSettle(state, 'r1', 150_000, later(3_000));
  assert.deepEqual(first.split, { allowanceMicros: 0, topupMicros: 150_000, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_a', micros: 150_000 }] });
  state = apply(state, first.mutation);
  const second = planSettle(state, 'r2', 150_000, later(4_000));
  assert.deepEqual(second.split, { allowanceMicros: 0, topupMicros: 50_000, unfundedMicros: 0, debtMicros: 100_000, lots: [{ lotId: 'cs_a', micros: 50_000 }] });
  state = apply(state, second.mutation);
  assert.deepEqual([lotsOf(state), state.debtMicros], [{ cs_a: 0 }, 100_000]);
});

test('refund, then a second purchase, then settle: the request spends from the new lot and nothing is owed; a debt recorded first is paid by the purchase', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planReserve(state, request({ lotMicros: 100_000 }), later(1_000)).mutation);
  state = apply(state, planRefund(state, refundOf('cs_a'), false, later(2_000)));
  const held = state;
  state = buy(state, 'cs_new', 50, later(3_000));
  assert.deepEqual([lotsOf(state), lotOf(state, 'cs_new').debtPaidMicros], [{ cs_a: 0, cs_new: 6_410_256 }, 0]);
  const settled = planSettle(state, 'r1', 5_000, later(4_000));
  assert.deepEqual(settled.split, { allowanceMicros: 0, topupMicros: 5_000, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_new', micros: 5_000 }] });
  state = apply(state, settled.mutation);
  assert.deepEqual([lotsOf(state), state.debtMicros], [{ cs_a: 0, cs_new: 6_405_256 }, 0]);

  // The other order: the request settles first (US$0.005 owed), then the purchase pays that debt before it becomes credit.
  let other = apply(held, planSettle(held, 'r1', 5_000, later(3_000)).mutation);
  assert.equal(other.debtMicros, 5_000);
  other = buy(other, 'cs_new', 50, later(4_000));
  assert.deepEqual([lotsOf(other), other.debtMicros, lotOf(other, 'cs_new').debtPaidMicros], [{ cs_a: 0, cs_new: 6_405_256 }, 0, 5_000]);
  assert.equal(net(other), net(state));
});

test('a lost dispute in place of the refund: it takes the lot whatever a request holds, and the request settles from other free credit, then as a debt', () => {
  const event = { disputeId: 'dp_1', lotId: 'cs_a', hkdCents: 5_000 };
  for (const [free, fromOther, debt] of [[0, 0, 5_000], [3_000, 3_000, 2_000], [9_000, 5_000, 0]] as const) {
    let state = buy(EMPTY_STATE, 'cs_a', 50);
    if (free > 0) state = setRemaining(buy(state, 'cs_b', 50, later(500)), 'cs_b', free);
    state = apply(state, planReserve(state, request({ lotMicros: 100_000 }), later(1_000)).mutation);
    const opened = planDisputeOpened(state, event, null, later(2_000));
    state = apply(state, opened);
    const closed = planDisputeClosed(state, { ...event, outcome: 'lost' }, opened.dispute, false, later(3_000));
    assert.deepEqual([closed.refund.fromLotMicros, closed.refund.fromOtherLotsMicros, closed.refund.debtMicros, closed.debtMicros], [6_410_256, 0, 0, 0], `lost, free ${free}`);
    assert.deepEqual(closed.notices.map((notice: any) => [notice.kind, notice.takenHkdCents, notice.debtMicros]), [['dispute_lost', 0, 0]]);
    assert.deepEqual(closed.flags.map((flag: any) => flag.kind), ['dispute_lost']);
    state = apply(state, closed);
    const settled = planSettle(state, 'r1', 5_000, later(4_000));
    assert.deepEqual([settled.split.topupMicros, settled.split.debtMicros], [fromOther, debt], `settle, free ${free}`);
    assert.deepEqual(settled.mutation.history.map((entry: any) => [entry.kind, entry.ref, entry.usdMicros]), debt > 0 ? [['debt', 'r1', debt]] : []);
    state = apply(state, settled.mutation);
    assert.deepEqual([sum(state), state.debtMicros], [free - fromOther, debt]);
  }
});

test('a settlement reports the HK$ value of its credit part: each lot at its own rate, and what is owed at the rate of the lot it is recorded against', () => {
  // cs_a was bought at 7.75 and cs_b at 7.80. A request holds 100,000 on cs_a; cs_a is refunded; cs_b has 30,000 free.
  let state = buy(EMPTY_STATE, 'cs_a', 50, now, 77_500);
  state = buy(state, 'cs_b', 50, later(1_000));
  state = apply(state, planReserve(state, request(), later(2_000)).mutation);
  state = { ...state, lots: state.lots.map((lot: any) => (lot.lotId === 'cs_b' ? { ...lot, remainingMicros: 30_000 } : lot)) };
  state = apply(state, planRefund(state, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 }, false, later(3_000)));
  const settled = planSettle(state, 'r1', 80_000, later(4_000));
  assert.deepEqual(settled.split, { allowanceMicros: 0, topupMicros: 30_000, unfundedMicros: 0, debtMicros: 50_000, lots: [{ lotId: 'cs_b', micros: 30_000 }] });
  assert.equal(settled.creditCentsE8, 30_000 * 78_000 + 50_000 * 77_500);
  // The notice and the ledger line value the debt at the same rate: 50,000 micros at 7.75 is 38.75 cents.
  assert.equal(settled.mutation.notices[0].debtHkdCents, 39);
  // Nothing from credit: no value. The allowance and what JARVIS absorbs are valued when they are read, at the period's rate.
  const idle = buy(EMPTY_STATE, 'cs_c', 50);
  const held = apply(idle, planReserve(idle, request({ allowanceMicros: 500, exact: false }), later(1_000)).mutation);
  assert.equal(planSettle(held, 'r1', 400, later(2_000)).creditCentsE8, 0);
  assert.equal(planSettle(held, 'r1', 700, later(2_000)).creditCentsE8, 200 * 78_000);
  // Beyond the hold, with no allowance: the 30,000 JARVIS absorbs is not in the credit part.
  const alone = apply(idle, planReserve(idle, request(), later(1_000)).mutation);
  const over = planSettle(alone, 'r1', 130_000, later(2_000));
  assert.deepEqual([over.split.unfundedMicros, over.creditCentsE8], [30_000, 100_000 * 78_000]);
  // The sweep reports it the same way.
  assert.equal(planSweep(alone, 'r1', 1_000, 0, later(1_000 + STALE_RESERVATION_MS)).creditCentsE8, 1_000 * 78_000);
});

test('a stale hold on a refunded lot is swept the same way: the estimate comes from other free credit, then is owed, and both flags are written', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planReserve(state, request({ lotMicros: 100_000 }), now).mutation);
  state = apply(state, planRefund(state, refundOf('cs_a'), false, later(1_000)));
  const at = later(STALE_RESERVATION_MS);
  const swept = planSweep(state, 'r1', 1_000, 15_000, at);
  assert.deepEqual(swept.split, { allowanceMicros: 0, topupMicros: 0, unfundedMicros: 0, debtMicros: 1_000, lots: [] });
  assert.deepEqual(swept.mutation.flags.map((flag: any) => [flag.kind, flag.ref]), [['debt_recorded', 'r1'], ['stale_reservation', 'r1']]);
  assert.deepEqual(swept.mutation.history.map((entry: any) => [entry.kind, entry.ref, entry.usdMicros]), [['debt', 'r1', 1_000]]);
  assert.equal(apply(state, swept.mutation).debtMicros, 1_000);
});

// ---- A lot that expires and is refunded while a request holds it (review, model check at 54f2b2f) ----

/**
 * What must hold for every lot at every step: credit still there, credit refunded and credit that expired without
 * being refunded never add up to more than was bought. When they did, a refund had been counted against credit
 * that was still in the lot, and the user later owed, or lost other credit, for credit they never used.
 */
function assertNothingCountedTwice(state: any, where: string) {
  for (const lot of state.lots) {
    const expiredUnrefunded = lot.expiredMicros - lot.expiredReturnedMicros;
    assert.ok(lot.remainingMicros >= 0 && expiredUnrefunded >= 0 && lot.refundedMicros >= 0, `${where}: ${lot.lotId} below zero`);
    assert.ok(lot.remainingMicros + lot.refundedMicros + expiredUnrefunded <= lot.usdMicros, `${where}: ${lot.lotId} counted twice`);
    assert.ok(lot.unrefundedCents >= 0 && lot.unrefundedCents <= lot.refundedCents && lot.refundedCents <= lot.hkdPaidCents, `${where}: ${lot.lotId} cents`);
  }
  assert.ok(state.debtMicros >= 0, `${where}: debt`);
}

test('a lot expires and is refunded while a request holds it, in either order: the user never owes, or loses other credit, for credit the request did not use', () => {
  const HOLD = 500_000;
  const USD = 6_410_256;
  const boughtAt = new Date('2025-12-02T04:00:00.000Z');
  // cs_a expires at `now`. The request takes its hold a minute before that.
  assert.equal(addMonths(boughtAt.toISOString(), 12), now.toISOString());
  for (const order of ['expire, then refund', 'refund, then expire']) {
    for (const secondLot of [false, true]) {
      // HK$50 is the whole lot; HK$49 leaves less in the lot than the request holds; HK$20 leaves more.
      for (const refundCents of [5_000, 4_900, 2_000]) {
        for (const billed of [0, 200_000, HOLD]) {
          for (const end of billed === 0 ? ['settle', 'release'] : ['settle']) {
            const where = `${order}, second lot ${secondLot}, refund ${refundCents}, billed ${billed}, ${end}`;
            let state = buy(EMPTY_STATE, 'cs_a', 50, boughtAt);
            if (secondLot) state = buy(state, 'cs_b', 50, later(-30 * 86_400_000));
            state = apply(state, planReserve(state, request({ lotMicros: HOLD }), later(-60_000)).mutation);
            assert.deepEqual(state.reservations[0].holds, [{ lotId: 'cs_a', micros: HOLD }], where);
            const refund = (at: Date) => { state = apply(state, planRefund(state, refundOf('cs_a', 're_1', refundCents), false, at)); };
            const expire = (at: Date) => {
              assert.equal(isExpired(lotOf(state, 'cs_a'), at), true, where);
              // The held lot is left alone by the expiry job, and no new request can spend it.
              assert.equal(planExpiry(state, at), null, where);
              assert.equal(spendableMicros(state, at), secondLot ? lotOf(state, 'cs_b').remainingMicros : 0, where);
            };
            if (order === 'expire, then refund') { expire(later(1_000)); refund(later(2_000)); } else { refund(later(-30_000)); expire(later(1_000)); }
            assertNothingCountedTwice(state, `${where}: after the refund`);

            // The refund took its credit from the lot itself, held or not: nothing is owed and no other credit is touched.
            const refundMicros = refundCents === 5_000 ? USD : hkdCentsToMicros(refundCents, RATE);
            const leftInLot = USD - refundMicros;
            assert.deepEqual([lotOf(state, 'cs_a').remainingMicros, lotOf(state, 'cs_a').refundedMicros, state.debtMicros], [leftInLot, refundMicros, 0], where);
            if (secondLot) assert.equal(lotOf(state, 'cs_b').remainingMicros, USD, where);

            const at = later(4_000);
            const ended = end === 'release' ? { mutation: planRelease(state, 'r1', at), split: null } : planSettle(state, 'r1', billed, at);
            state = apply(state, ended.mutation);
            assertNothingCountedTwice(state, `${where}: after the request ended`);
            // What the request used is paid from what the refund left in the lot; only the rest is drawn from the
            // other lot, or owed when there is none. A request that used nothing costs nothing anywhere.
            const fromLot = Math.min(billed, leftInLot);
            const beyondLot = billed - fromLot;
            assert.deepEqual(
              [lotOf(state, 'cs_a').remainingMicros, secondLot ? lotOf(state, 'cs_b').remainingMicros : null, state.debtMicros, state.reservations],
              [leftInLot - fromLot, secondLot ? USD - beyondLot : null, secondLot ? 0 : beyondLot, []], where);
            if (ended.split) assert.deepEqual([ended.split.topupMicros, ended.split.debtMicros, ended.split.unfundedMicros], [secondLot ? billed : fromLot, secondLot ? 0 : beyondLot, 0], where);
            if (billed === 0) assert.deepEqual([ended.mutation.history, ended.mutation.notices, ended.mutation.flags], [[], [], []], where);

            // The expiry job then zeroes what is left in the lot, once, and it touches nothing else.
            const debtBefore = state.debtMicros;
            while (true) { const expired = planExpiry(state, later(5_000)); if (!expired) break; state = apply(state, expired); }
            assertNothingCountedTwice(state, `${where}: after the expiry job`);
            assert.deepEqual([lotOf(state, 'cs_a').remainingMicros, lotOf(state, 'cs_a').expiredMicros, state.debtMicros], [0, leftInLot - fromLot, debtBefore], where);
            if (secondLot) assert.equal(lotOf(state, 'cs_b').remainingMicros, USD - beyondLot, where);
            // Every micro of the lot is accounted for once: refunded, used by the request, or expired.
            assert.equal(refundMicros + fromLot + lotOf(state, 'cs_a').expiredMicros, USD, where);
          }
        }
      }
    }
  }
});

test('credit a refund removed from under a hold never counts below zero, and is not taken a second time from the free credit of other lots', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = buy(state, 'cs_b', 50, later(1_000));
  state = apply(state, planReserve(state, request({ lotMicros: 500_000 }), later(2_000)).mutation);
  state = apply(state, planRefund(state, refundOf('cs_a'), false, later(3_000)));
  // cs_a holds 500,000 and has nothing: it counts as zero, and all of cs_b is still free.
  assert.deepEqual([lotOf(state, 'cs_a').remainingMicros, state.reservations[0].holds], [0, [{ lotId: 'cs_a', micros: 500_000 }]]);
  assert.equal(balanceMicros(state, later(4_000)), 6_410_256);
  assert.equal(spendableMicros(state, later(4_000)), 6_410_256);
  // A second request can reserve cs_b whole, and not a micro more; it holds nothing on the emptied lot.
  assert.deepEqual(planReserve(state, request({ requestId: 'r2', lotMicros: 6_410_257 }), later(4_000)), { ok: false, code: 'insufficient_credit', balanceMicros: 6_410_256, requiredMicros: 6_410_257 });
  const second = planReserve(state, request({ requestId: 'r2', lotMicros: 6_410_256 }), later(4_000));
  assert.deepEqual(second.reservation.holds, [{ lotId: 'cs_b', micros: 6_410_256 }]);
  const both = apply(state, second.mutation);
  assert.equal(spendableMicros(both, later(5_000)), 0);
  // A partial refund that leaves less than is held: the lot counts as zero free credit, never as a negative amount.
  let partial = buy(EMPTY_STATE, 'cs_a', 50);
  partial = buy(partial, 'cs_b', 50, later(1_000));
  partial = apply(partial, planReserve(partial, request({ lotMicros: 500_000 }), later(2_000)).mutation);
  partial = apply(partial, planRefund(partial, refundOf('cs_a', 're_1', 4_900), false, later(3_000)));
  assert.deepEqual([lotOf(partial, 'cs_a').remainingMicros, spendableMicros(partial, later(4_000)), balanceMicros(partial, later(4_000))], [128_205, 6_410_256, 6_410_256 + 128_205]);
  assert.deepEqual(planReserve(partial, request({ requestId: 'r2', lotMicros: 6_410_256 }), later(4_000)).reservation.holds, [{ lotId: 'cs_b', micros: 6_410_256 }]);

  // What follows from that: the first request's shortfall is drawn only from credit that is free when it settles.
  // Here the second request holds all of cs_b, so the first request's cost is owed for a moment, and it is paid
  // the moment the second request gives back what it did not use.
  const first = planSettle(both, 'r1', 200_000, later(6_000));
  assert.deepEqual([first.split.topupMicros, first.split.debtMicros, first.mutation.debtMicros], [0, 200_000, 200_000]);
  const owing = apply(both, first.mutation);
  const last = planSettle(owing, 'r2', 100_000, later(7_000));
  const done = apply(owing, last.mutation);
  assert.deepEqual([done.debtMicros, lotOf(done, 'cs_b').remainingMicros, done.reservations], [0, 6_410_256 - 100_000 - 200_000, []]);
  assert.deepEqual(last.mutation.history.map((line: any) => [line.kind, line.usdMicros, line.lotId]), [['debt_settlement', 200_000, 'cs_b']]);
  // Settled in the other order, nothing is ever owed, and the end is the same.
  const lastFirst = apply(both, planSettle(both, 'r2', 100_000, later(6_000)).mutation);
  const firstLast = planSettle(lastFirst, 'r1', 200_000, later(7_000));
  assert.deepEqual([firstLast.split.topupMicros, firstLast.split.debtMicros, lotOf(apply(lastFirst, firstLast.mutation), 'cs_b').remainingMicros], [200_000, 0, 6_410_256 - 300_000]);
});

test('a release after the refund gives back only what is still in the lot, and pays a debt with it before anyone can spend it', () => {
  // HK$49 of HK$50 refunded under a hold of 500,000: 128,205 is left in the lot.
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planReserve(state, request({ lotMicros: 500_000 }), later(1_000)).mutation);
  state = apply(state, planRefund(state, refundOf('cs_a', 're_1', 4_900), false, later(2_000)));
  assert.equal(spendableMicros(state, later(3_000)), 0);
  const released = planRelease(state, 'r1', later(3_000));
  // The lot is not written: releasing a hold creates no credit.
  assert.deepEqual([released.lots, released.release, released.debtMicros, released.history], [[], ['r1'], 0, []]);
  const after = apply(state, released);
  assert.deepEqual([lotOf(after, 'cs_a').remainingMicros, spendableMicros(after, later(3_000))], [128_205, 128_205]);
  // With a debt on the account, the released credit pays it first.
  const owing = planRelease({ ...state, debtMicros: 100_000 }, 'r1', later(3_000));
  assert.deepEqual([owing.debtMicros, owing.lots.map((lot: any) => [lot.lotId, lot.remainingMicros]), owing.history.map((line: any) => [line.kind, line.usdMicros])], [0, [['cs_a', 28_205]], [['debt_settlement', 100_000]]]);
});

test('two requests hold one lot: settling one never takes the credit the other holds', () => {
  // r1 holds US$0.10 of cs_a; r2 holds the last US$0.03 of cs_a and US$0.07 of cs_b.
  let state = setRemaining(buy(EMPTY_STATE, 'cs_a', 50), 'cs_a', 130_000);
  state = buy(state, 'cs_b', 50, later(1_000));
  state = apply(state, planReserve(state, request({ requestId: 'r1', lotMicros: 100_000 }), later(2_000)).mutation);
  state = apply(state, planReserve(state, request({ requestId: 'r2', lotMicros: 100_000 }), later(3_000)).mutation);
  assert.deepEqual(state.reservations[1].holds, [{ lotId: 'cs_a', micros: 30_000 }, { lotId: 'cs_b', micros: 70_000 }]);
  const settled = planSettle(state, 'r2', 50_000, later(4_000));
  // US$0.03 from cs_a (its hold there) and US$0.02 from cs_b: not US$0.05 from cs_a, which would eat into r1's hold.
  assert.deepEqual(settled.split, { allowanceMicros: 0, topupMicros: 50_000, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_a', micros: 30_000 }, { lotId: 'cs_b', micros: 20_000 }] });
  state = apply(state, settled.mutation);
  assert.deepEqual(lotsOf(state), { cs_a: 100_000, cs_b: 6_390_256 });
  // r1 still has all it was promised.
  const last = planSettle(state, 'r1', 100_000, later(5_000));
  assert.deepEqual(last.split, { allowanceMicros: 0, topupMicros: 100_000, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_a', micros: 100_000 }] });
  assert.deepEqual(lotsOf(apply(state, last.mutation)), { cs_a: 0, cs_b: 6_390_256 });
});

test('a debt is paid from released credit up to the debt and no further', () => {
  // US$0.03 is owed; a request releases US$0.05 it did not use. The debt takes US$0.03, never the whole US$0.05.
  let state = setRemaining(buy(EMPTY_STATE, 'cs_a', 50), 'cs_a', 50_000);
  state = apply(state, planReserve(state, request({ lotMicros: 50_000 }), later(1_000)).mutation);
  state = { ...state, debtMicros: 30_000 };
  const released = planRelease(state, 'r1', later(2_000));
  assert.deepEqual(released.history, [{ kind: 'debt_settlement', at: later(2_000).toISOString(), ref: 'r1#cs_a', lotId: 'cs_a', usdMicros: 30_000, hkdCents: 23, sourceId: 'r1' }]);
  assert.deepEqual([released.lots[0].remainingMicros, released.debtMicros], [20_000, 0]);
  // Two lots free, a debt that ends inside the second: the first is emptied, the second pays only the rest.
  let two = setRemaining(setRemaining(buy(buy(EMPTY_STATE, 'cs_a', 50), 'cs_b', 50, later(500)), 'cs_a', 10_000), 'cs_b', 50_000);
  two = apply(two, planReserve(two, request({ lotMicros: 60_000 }), later(1_000)).mutation);
  const paid = planRelease({ ...two, debtMicros: 25_000 }, 'r1', later(2_000));
  assert.deepEqual(paid.history.map((entry: any) => [entry.lotId, entry.usdMicros]), [['cs_a', 10_000], ['cs_b', 15_000]]);
  assert.deepEqual([paid.lots.map((lot: any) => [lot.lotId, lot.remainingMicros]), paid.debtMicros], [[['cs_a', 0], ['cs_b', 35_000]], 0]);
});

test('no order of purchases, holds, refunds, failed and re-issued refunds, lost disputes, settlements, releases, sweeps and expiry creates credit, loses a debt, takes a lot below zero, spends refunded credit or leaves a debt for credit that was never used', () => {
  // A fixed pseudo-random sequence per seed, so a failure can be replayed.
  for (let seed = 1; seed <= 300; seed++) {
    let n = seed * 2_654_435_761 % 4_294_967_296;
    const pick = (max: number) => { n = (n * 1_664_525 + 1_013_904_223) % 4_294_967_296; return Math.floor(n / 4_294_967_296 * max); };
    let state: any = EMPTY_STATE;
    let clock = now.getTime();
    // Totals taken from what the planners report, to compare with the state at every step.
    const totals = { bought: 0, spent: 0, refundedFromLots: 0, expired: 0, debtRecorded: 0, debtPaid: 0 };
    // HK cents the customer got back per lot, as Stripe has them: refunds that succeeded and did not fail, and lost disputes.
    const refundCents: Record<string, number> = {};
    // Where each lot's credit went, from what the planners report: requests, refunds, debts and expiry.
    const went: Record<string, { spent: number; refunded: number; debtPaid: number; expired: number }> = {};
    const of = (lotId: string) => (went[lotId] ??= { spent: 0, refunded: 0, debtPaid: 0, expired: 0 });
    // Refunds that were applied and can still fail.
    const live: any[] = [];
    let ids = 0;
    const track = (mutation: any, split?: any) => {
      if (!mutation) return;
      for (const entry of mutation.history) {
        if (entry.kind === 'purchase') totals.bought += entry.usdMicros;
        if (entry.kind === 'expiry') { totals.expired += entry.usdMicros; of(entry.lotId).expired += entry.usdMicros; }
        if (entry.kind === 'debt') totals.debtRecorded += entry.usdMicros;
        if (entry.kind === 'debt_settlement') { totals.debtPaid += entry.usdMicros; of(entry.lotId).debtPaid += entry.usdMicros; }
        if (entry.kind === 'refund_shortfall') { totals.refundedFromLots += entry.usdMicros; of(entry.lotId).refunded += entry.usdMicros; }
      }
      if (mutation.refund) {
        const refund = mutation.refund;
        totals.refundedFromLots += refund.fromLotMicros;
        of(refund.lotId).refunded += refund.fromLotMicros;
        // Every micro of a refund is accounted for: from the lot, from its expired credit, from other lots, or owed.
        assert.equal(refund.usdMicros, refund.fromLotMicros + refund.fromExpiredMicros + refund.fromOtherLotsMicros + refund.debtMicros, `seed ${seed}: refund`);
        // Other credit is taken, or a debt recorded, only once the lot's own credit is used up: never for credit still in it.
        const own = mutation.lots.find((lot: any) => lot.lotId === refund.lotId);
        if (refund.fromOtherLotsMicros + refund.debtMicros > 0) assert.deepEqual([own.remainingMicros, own.expiredMicros - own.expiredReturnedMicros], [0, 0], `seed ${seed}: refund beyond the lot`);
        if (refund.kind === 'refund') live.push(refund);
      }
      if (split) {
        totals.spent += split.topupMicros;
        for (const paid of split.lots) of(paid.lotId).spent += paid.micros;
      }
      state = apply(state, mutation);
    };
    for (let step = 0; step < 40; step++) {
      clock += 1_000 + pick(400) * 86_400_000 * (pick(12) === 0 ? 1 : 0);
      const at = new Date(clock);
      const before = lotsOf(state);
      const lot = state.lots.length > 0 ? state.lots[pick(state.lots.length)] : null;
      const held = state.reservations.length > 0 ? state.reservations[pick(state.reservations.length)] : null;
      const action = pick(12);
      if (action <= 1 || !lot) {
        track(planPurchase(state, { lotId: `cs_${ids++}`, paymentIntentId: null, hkdPaidCents: [5_000, 10_000, 20_000][pick(3)], rateE4: RATE, purchasedAt: at.toISOString(), expiryMonths: 12 }, at));
      } else if (action <= 3) {
        const planned = planReserve(state, request({ requestId: `r${ids++}`, lotMicros: 1 + pick(900_000), exact: pick(2) === 0, allowanceMicros: pick(3) === 0 ? pick(50_000) : 0 }), at);
        if (planned.ok) track(planned.mutation);
      } else if (action <= 5 && held) {
        const billed = pick(held.totalMicros + held.allowanceMicros + 200_000);
        const settled = planSettle(state, held.requestId, billed, at);
        // Every micro of the bill is accounted for: the allowance, lots, JARVIS, or owed.
        assert.equal(billed, settled.split.allowanceMicros + settled.split.topupMicros + settled.split.unfundedMicros + settled.split.debtMicros, `seed ${seed}: split`);
        assert.equal(settled.split.topupMicros, settled.split.lots.reduce((total: number, hold: any) => total + hold.micros, 0));
        assert.ok(settled.split.topupMicros + settled.split.debtMicros <= held.totalMicros, `seed ${seed}: never more than was held`);
        track(settled.mutation, settled.split);
      } else if (action === 6 && held) {
        const stale = new Date(Math.max(clock, Date.parse(held.createdAt) + STALE_RESERVATION_MS));
        const way = pick(3);
        if (way === 0) track(planRelease(state, held.requestId, at));
        else if (way === 1) {
          const swept = planSweep(state, held.requestId, pick(20_000), 15_000, stale);
          track(swept.mutation, swept.split);
        } else {
          // The request finished, could not be settled, and its real cost was kept with the hold: the sweep settles at that cost.
          const billedMicros = pick(held.totalMicros + held.allowanceMicros + 200_000);
          state = { ...state, reservations: state.reservations.map((r: any) => (r.requestId === held.requestId ? { ...r, knownCost: { billedMicros } } : r)) };
          const swept = planSweep(state, held.requestId, pick(20_000), 15_000, stale);
          assert.deepEqual([swept.split, swept.mutation.flags.filter((f: any) => f.kind === 'stale_reservation')], [planSettle(state, held.requestId, billedMicros, stale).split, []], `seed ${seed}: kept cost`);
          track(swept.mutation, swept.split);
        }
      } else if (action === 7) {
        track(planExpiry(state, at));
      } else if (action === 10 && live.length > 0) {
        // Stripe reports that a refund already applied has failed: nothing is given back, and the cents are noted on the lot.
        const [record] = live.splice(pick(live.length), 1);
        const debt = state.debtMicros;
        const failed = planRefundFailed(state, record, 'failed', at);
        refundCents[record.lotId] -= record.hkdCents;
        track(failed);
        assert.deepEqual([state.debtMicros, lotsOf(state)], [debt, before], `seed ${seed}: a failed refund moves no credit`);
        assert.equal(planRefundFailed(state, { ...record, failedAt: at.toISOString() }, 'failed', at), null);
      } else {
        // A refund or a lost dispute, never for more in all than Stripe would allow: what was paid less what was returned.
        // After a failure this is also how a refund is issued again, for the same amount, more or less.
        const room = lot.hkdPaidCents - (refundCents[lot.lotId] ?? 0);
        if (room > 0) {
          const hkdCents = pick(3) === 0 ? room : 1 + pick(room);
          refundCents[lot.lotId] = (refundCents[lot.lotId] ?? 0) + hkdCents;
          const refundId = `re_${ids++}`;
          const noted = lot.unrefundedCents;
          const planned = action === 9
            ? planDisputeClosed(state, { disputeId: refundId, lotId: lot.lotId, hkdCents, outcome: 'lost' }, null, false, at)
            : planRefund(state, { refundId, kind: 'refund', lotId: lot.lotId, hkdCents }, false, at);
          // Cents a failed refund already removed are used first; credit is removed only for the cents beyond them.
          assert.deepEqual([planned.refund.reusedCents, planned.refund.countedCents, planned.flags.filter((f: any) => f.kind === 'refund_exceeds_purchase')], [Math.min(hkdCents, noted), hkdCents, []], `seed ${seed}: reuse`);
          if (hkdCents <= noted) assert.equal(planned.refund.usdMicros, 0, `seed ${seed}: nothing taken twice`);
          track(planned);
        }
      }
      const where = `seed ${seed} step ${step}`;
      for (const current of state.lots) {
        assert.ok(Number.isSafeInteger(current.remainingMicros) && current.remainingMicros >= 0, `${where}: ${current.lotId} below zero`);
        assert.ok(current.remainingMicros <= current.usdMicros, `${where}: ${current.lotId} above what was bought`);
        // Credit only ever appears with a purchase: an existing lot never grows.
        if (current.lotId in before) assert.ok(current.remainingMicros <= before[current.lotId], `${where}: ${current.lotId} grew`);
      }
      assert.ok(Number.isSafeInteger(state.debtMicros) && state.debtMicros >= 0, `${where}: debt`);
      assert.equal(sum(state), totals.bought - totals.spent - totals.refundedFromLots - totals.expired - totals.debtPaid, `${where}: credit`);
      assert.equal(state.debtMicros, totals.debtRecorded - totals.debtPaid, `${where}: debt total`);
      for (const current of state.lots) {
        // Lot by lot, every micro bought is in the lot or went to exactly one place. A hold that spent credit a
        // refund had already removed would count that credit twice here.
        const gone = of(current.lotId);
        assert.equal(current.usdMicros, current.remainingMicros + gone.spent + gone.refunded + gone.debtPaid + gone.expired, `${where}: ${current.lotId} accounted for`);
        assert.equal(current.expiredMicros, gone.expired, `${where}: ${current.lotId} expired`);
        // The cents counted as refunded are the cents the customer got back plus the cents a failed refund removed.
        assert.equal(current.refundedCents - current.unrefundedCents, refundCents[current.lotId] ?? 0, `${where}: ${current.lotId} cents returned`);
        assert.equal(current.refundedMicros, current.refundedCents === current.hkdPaidCents ? current.usdMicros : hkdCentsToMicros(current.refundedCents, current.rateE4), `${where}: ${current.lotId} refunded micros`);
      }
      // No debt for credit the user never used: refunded, remaining and expired credit never overlap in a lot.
      assertNothingCountedTwice(state, where);
      // A debt never stands beside credit that could pay it.
      if (state.debtMicros > 0) assert.equal(spendableMicros(state, at), 0, `${where}: a debt beside free credit`);
    }
  }
});

test('a refund of credit that expired unused takes nothing from the rest of the balance', () => {
  let state = buy(EMPTY_STATE, 'cs_old', 50, now);
  const afterExpiry = new Date('2027-12-03T00:00:00.000Z');
  state = buy(state, 'cs_new', 50, new Date('2027-11-01T00:00:00.000Z'));
  state = apply(state, planExpiry(state, afterExpiry));
  const mutation = planRefund(state, { refundId: 're_late', kind: 'refund', lotId: 'cs_old', hkdCents: 5_000 }, false, afterExpiry);
  assert.deepEqual([mutation.refund.fromLotMicros, mutation.refund.fromExpiredMicros, mutation.refund.fromOtherLotsMicros, mutation.refund.debtMicros], [0, 6_410_256, 0, 0]);
  assert.deepEqual(mutation.lots.map((lot: any) => lot.lotId), ['cs_old']);
});

test('refunds that add up to more than was paid are capped at the purchase and flagged', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planRefund(state, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 4_000 }, false, now));
  const over = planRefund(state, { refundId: 're_2', kind: 'refund', lotId: 'cs_a', hkdCents: 4_000 }, false, now);
  assert.deepEqual([over.lots[0].refundedCents, over.lots[0].refundedMicros, over.lots[0].remainingMicros, over.debtMicros], [5_000, 6_410_256, 0, 0]);
  assert.deepEqual(over.flags.map((flag: any) => flag.kind), ['refund_exceeds_purchase']);
});

test('a dispute created suspends JARVIS AI and is flagged; the same event again changes nothing', () => {
  const state = buy(EMPTY_STATE, 'cs_a', 50);
  const event = { disputeId: 'dp_1', lotId: 'cs_a', hkdCents: 5_000 };
  const opened = planDisputeOpened(state, event, null, now);
  assert.deepEqual(opened.disputes, ['dp_1']);
  assert.deepEqual(opened.dispute, { disputeId: 'dp_1', lotId: 'cs_a', hkdCents: 5_000, status: 'open', openedAt: now.toISOString(), closedAt: null });
  assert.deepEqual(opened.flags.map((flag: any) => flag.kind), ['dispute_opened']);
  assert.deepEqual(opened.notices.map((notice: any) => notice.kind), ['dispute_opened']);
  assert.deepEqual(opened.lots, [], 'no credit moves while the dispute is open');
  const suspended = apply(state, opened);
  assert.deepEqual(admit(MONTHLY, 0, suspended, 100_000, false, now), { ok: false, code: 'suspended' });
  assert.equal(planDisputeOpened(suspended, event, opened.dispute, later(1_000)), null);
});

test('a dispute won lifts the suspension and leaves the credit as it was', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  const event = { disputeId: 'dp_1', lotId: 'cs_a', hkdCents: 5_000 };
  const opened = planDisputeOpened(state, event, null, now);
  state = apply(state, opened);
  for (const outcome of ['won', 'warning_closed']) {
    const closed = planDisputeClosed(state, { ...event, outcome }, opened.dispute, false, later(1_000));
    assert.deepEqual(closed.disputes, []);
    assert.deepEqual(closed.lots, []);
    assert.equal(closed.dispute.status, outcome);
    assert.equal(closed.dispute.openedAt, now.toISOString());
    assert.deepEqual(closed.history.map((entry: any) => entry.kind), ['dispute_won']);
    assert.deepEqual(closed.flags, []);
    const after = apply(state, closed);
    assert.equal(admit(NONE, 0, after, 100_000, false, later(1_000)).ok, true);
    assert.equal(planDisputeClosed(after, { ...event, outcome }, closed.dispute, false, later(2_000)), null, 'closing twice changes nothing');
  }
});

test('a dispute lost lifts the suspension and removes the credit as a refund of the disputed amount, once', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planReserve(state, request({ lotMicros: 1_000_000 }), now).mutation);
  state = apply(state, planSettle(state, 'r1', 1_000_000, now).mutation);
  const event = { disputeId: 'dp_1', lotId: 'cs_a', hkdCents: 5_000 };
  const opened = planDisputeOpened(state, event, null, now);
  state = apply(state, opened);
  const closed = planDisputeClosed(state, { ...event, outcome: 'lost' }, opened.dispute, false, later(1_000));
  assert.deepEqual(closed.disputes, []);
  assert.deepEqual([closed.lots[0].remainingMicros, closed.debtMicros], [0, 1_000_000], 'the US$1 already spent is owed');
  assert.equal(closed.refund.refundId, 'dp_1');
  assert.equal(closed.refund.kind, 'dispute_lost');
  assert.deepEqual(closed.history.map((entry: any) => entry.kind), ['dispute_lost', 'debt']);
  assert.deepEqual(closed.notices.map((notice: any) => notice.kind), ['dispute_lost']);
  assert.deepEqual(closed.flags.map((flag: any) => flag.kind), ['debt_recorded', 'dispute_lost']);
  const after = apply(state, closed);
  assert.deepEqual(admit(NONE, 0, after, 100_000, false, later(1_000)), { ok: false, code: 'settle_balance' });
  assert.equal(planDisputeClosed(after, { ...event, outcome: 'lost' }, closed.dispute, true, later(2_000)), null);
});

test('dispute events in the wrong order: closed before created never leaves the user suspended', () => {
  const state = buy(EMPTY_STATE, 'cs_a', 50);
  const event = { disputeId: 'dp_1', lotId: 'cs_a', hkdCents: 5_000 };
  const closed = planDisputeClosed(state, { ...event, outcome: 'won' }, null, false, now);
  assert.deepEqual(closed.disputes, []);
  assert.equal(closed.dispute.openedAt, null);
  const after = apply(state, closed);
  assert.equal(planDisputeOpened(after, event, closed.dispute, later(1_000)), null, 'the late created event does not suspend');
});

test('a stale reservation is resolved by the sweep with an estimate and flagged; a fresh one is left alone', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planReserve(state, request({ lotMicros: 500_000, allowanceMicros: 0 }), now).mutation);
  assert.equal(STALE_RESERVATION_MS, 15 * 60_000);
  assert.equal(planSweep(state, 'r1', 1_000, 15_000, later(STALE_RESERVATION_MS - 1)), null);
  assert.equal(planSweep(state, 'nope', 1_000, 15_000, later(STALE_RESERVATION_MS)), null);
  const at = later(STALE_RESERVATION_MS);
  const swept = planSweep(state, 'r1', 1_000, 15_000, at);
  assert.deepEqual(swept.split, { allowanceMicros: 0, topupMicros: 1_000, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_a', micros: 1_000 }] });
  assert.equal(swept.reservation.requestId, 'r1');
  assert.deepEqual(swept.mutation.flags, [{ kind: 'stale_reservation', ref: 'r1', at: at.toISOString(), details: { requestId: 'r1', heldMicros: 500_000, estimatedMicros: 1_000, absorbedMaxMicros: 15_000, createdAt: now.toISOString() } }]);
  assert.throws(() => planSweep(state, 'r1', 1_000, 0.5, at), RangeError);
  const after = apply(state, swept.mutation);
  assert.deepEqual(after.reservations, []);
  assert.equal(after.lots[0].remainingMicros, 6_410_256 - 1_000);
  assert.equal(planSweep(after, 'r1', 1_000, 15_000, at), null);
});

test('a stale hold that carries its real cost is settled at that cost whatever estimate is offered, with no flag; a fresh one is left alone', () => {
  const KNOWN = { modelId: 'deepseek.v3.2', region: 'ap-northeast-1', inputTokens: 1_234, outputTokens: 567, costMicros: 20_500, billedMicros: 41_000, status: 'ok', latencyMs: 812 };
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planReserve(state, request({ lotMicros: 500_000, allowanceMicros: 0 }), now).mutation);
  const known = { ...state, reservations: [{ ...state.reservations[0], knownCost: KNOWN }] };
  assert.equal(planSweep(known, 'r1', 1_000, 15_000, later(STALE_RESERVATION_MS - 1)), null);
  const at = later(STALE_RESERVATION_MS);
  const swept = planSweep(known, 'r1', 1_000, 15_000, at);
  // Exactly what a settlement at 41,000 writes: the same split, the same HK$ value, the same mutation.
  const settled = planSettle(known, 'r1', 41_000, at);
  assert.deepEqual(swept.split, { allowanceMicros: 0, topupMicros: 41_000, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_a', micros: 41_000 }] });
  assert.deepEqual([swept.split, swept.creditCentsE8, swept.mutation], [settled.split, settled.creditCentsE8, settled.mutation]);
  assert.deepEqual(swept.mutation.flags, []);
  assert.equal(swept.reservation.knownCost.billedMicros, 41_000);
  const after = apply(known, swept.mutation);
  assert.deepEqual([after.reservations, after.lots[0].remainingMicros], [[], 6_410_256 - 41_000]);
  // The same hold without the kept cost is charged the estimate and flagged.
  assert.deepEqual([planSweep(state, 'r1', 1_000, 15_000, at).split.topupMicros, planSweep(state, 'r1', 1_000, 15_000, at).mutation.flags.map((f: any) => f.kind)], [1_000, ['stale_reservation']]);
  // A real cost above the hold is capped by the hold, as at settlement; the rest is absorbed and flagged as such.
  const dear = { ...state, reservations: [{ ...state.reservations[0], knownCost: { ...KNOWN, billedMicros: 600_000 } }] };
  const capped = planSweep(dear, 'r1', 1_000, 15_000, at);
  assert.deepEqual([capped.split.topupMicros, capped.split.unfundedMicros, capped.mutation.flags.map((f: any) => f.kind)], [500_000, 100_000, ['unfunded_spend']]);
});

test('a stale hold whose request is already recorded is released whole, uncharged and flagged; a fresh or unknown one is left alone', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planReserve(state, request({ lotMicros: 500_000 }), now).mutation);
  assert.equal(planReleaseRecorded(state, 'r1', later(STALE_RESERVATION_MS - 1)), null);
  assert.equal(planReleaseRecorded(state, 'nope', later(STALE_RESERVATION_MS)), null);
  const at = later(STALE_RESERVATION_MS);
  const mutation = planReleaseRecorded(state, 'r1', at);
  assert.deepEqual([mutation.release, mutation.lots, mutation.history, mutation.notices, mutation.debtMicros], [['r1'], [], [], [], 0]);
  assert.deepEqual(mutation.flags, [{ kind: 'hold_already_recorded', ref: 'r1', at: at.toISOString(), details: { requestId: 'r1', heldMicros: 500_000, createdAt: now.toISOString() } }]);
  const after = apply(state, mutation);
  assert.deepEqual([after.reservations, after.lots[0].remainingMicros], [[], 6_410_256]);
  assert.equal(planReleaseRecorded(after, 'r1', at), null);
});

test('a succeeded report of a refund already known to have failed deducts nothing and flags the founder once', () => {
  const state = buy(EMPTY_STATE, 'cs_a', 50);
  const deduction = { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 };
  const mutation = planRefundSkipped(state, deduction, 'failed', false, later(1_000));
  assert.deepEqual([mutation.lots, mutation.history, mutation.notices, mutation.refund, mutation.debtMicros], [[], [], [], null, 0]);
  assert.deepEqual(mutation.flags, [{ kind: 'refund_not_applied', ref: 're_1', at: later(1_000).toISOString(), details: { refundId: 're_1', lotId: 'cs_a', status: 'failed', hkdCents: 5_000 } }]);
  assert.equal(planRefundSkipped(state, deduction, 'failed', true, later(2_000)), null);
});

test('no planner changes the state it was given', () => {
  const state = buy(buy(EMPTY_STATE, 'cs_a', 50), 'cs_b', 50, later(1_000));
  const held = apply(state, planReserve(state, request({ lotMicros: 7_000_000 }), later(2_000)).mutation);
  const frozen = JSON.stringify(held);
  planSettle(held, 'r1', 6_500_000, later(3_000));
  planRelease(held, 'r1', later(3_000));
  planRefund(held, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 }, false, later(3_000));
  planDisputeOpened(held, { disputeId: 'dp_1', lotId: 'cs_a', hkdCents: 5_000 }, null, later(3_000));
  planDisputeClosed(held, { disputeId: 'dp_1', lotId: 'cs_a', hkdCents: 5_000, outcome: 'lost' }, null, false, later(3_000));
  planExpiry(held, new Date('2029-01-01T00:00:00.000Z'));
  planReleaseRecorded(held, 'r1', new Date('2029-01-01T00:00:00.000Z'));
  planSweep(held, 'r1', 1_000, 15_000, new Date('2029-01-01T00:00:00.000Z'));
  planRefundSkipped(held, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 }, 'failed', false, later(3_000));
  planPurchase(held, { lotId: 'cs_c', paymentIntentId: null, hkdPaidCents: 5_000, rateE4: RATE, purchasedAt: now.toISOString(), expiryMonths: 12 }, now);
  assert.equal(JSON.stringify(held), frozen);
});

// ---- Provisional defaults: decided while building, each in one function the founder can override. ----
// Default 1 (a stale hold is charged its input and no output) is tested in pricing.test.ts and maintenance.test.ts.

test('provisional default 2: a refund takes credit back only once it has succeeded; if it then fails, the user and the founder are told once and nothing is given back', () => {
  assert.deepEqual(['succeeded', 'pending', 'requires_action', 'failed', 'canceled', null, undefined, 'something_new'].map(refundStep), ['deduct', 'wait', 'wait', 'failed', 'failed', 'wait', 'wait', 'wait']);
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  const applied = planRefund(state, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000 }, false, later(1_000));
  state = apply(state, applied);
  const at = later(60_000);
  const failed = planRefundFailed(state, applied.refund, 'failed', at);
  // No credit moves and no debt changes: the credit stays removed. The lot only notes the HK$20 as removed but not refunded.
  assert.deepEqual(failed.lots, [{ ...lotOf(state, 'cs_a'), unrefundedCents: 2_000 }]);
  assert.deepEqual([failed.debtMicros, failed.history, failed.refund], [0, [], null]);
  assert.deepEqual(failed.refundFailed, { ...applied.refund, failedAt: at.toISOString() });
  assert.deepEqual(failed.notices, [{ kind: 'refund_failed', at: at.toISOString(), ref: 're_1', lotId: 'cs_a', hkdCents: 2_000, takenHkdCents: 0, debtMicros: 0, debtHkdCents: 0 }]);
  assert.deepEqual(failed.flags, [{ kind: 'refund_reversed', ref: 're_1', at: at.toISOString(), details: { refundId: 're_1', lotId: 'cs_a', status: 'failed', hkdCents: 2_000, usdMicros: 2_564_102, unrefundedCents: 2_000 } }]);
  assert.equal(apply(state, failed).lots[0].remainingMicros, 6_410_256 - 2_564_102);
  // Reported again, never applied, or the deduction of a lost dispute: nothing to do.
  assert.equal(planRefundFailed(state, failed.refundFailed, 'canceled', later(120_000)), null);
  assert.equal(planRefundFailed(state, null, 'failed', at), null);
  assert.equal(planRefundFailed(state, { ...applied.refund, kind: 'dispute_lost' }, 'failed', at), null);
});

// ---- A refund that failed after its credit was taken, then issued again under a new id (review R1) ----

const applyRefundTo = (state: any, refundId: string, hkdCents: number, at: Date, lotId = 'cs_a') => {
  const mutation = planRefund(state, { refundId, kind: 'refund', lotId, hkdCents }, false, at);
  return { state: apply(state, mutation), mutation };
};
/** A lot of HK$50 with `re_1` applied and then reported as failed. */
function failedRefund(hkdCents: number, start: any = buy(EMPTY_STATE, 'cs_a', 50)) {
  const first = applyRefundTo(start, 're_1', hkdCents, later(1_000));
  const failed = planRefundFailed(first.state, first.mutation.refund, 'canceled', later(2_000));
  return { state: apply(first.state, failed), first, failed };
}

test('a partial refund that failed and is issued again for the same amount is not deducted twice', () => {
  const { state, first } = failedRefund(2_000);
  // HK$20 of credit is gone and stays gone; the lot notes it as removed but not refunded.
  assert.deepEqual([lotOf(state, 'cs_a').remainingMicros, lotOf(state, 'cs_a').refundedCents, lotOf(state, 'cs_a').unrefundedCents], [6_410_256 - 2_564_102, 2_000, 2_000]);
  const again = applyRefundTo(state, 're_2', 2_000, later(3_000));
  // The second refund uses the credit already removed: nothing more is taken and the note is cleared.
  assert.deepEqual(again.mutation.lots, [{ ...lotOf(state, 'cs_a'), unrefundedCents: 0 }]);
  assert.deepEqual([lotOf(again.state, 'cs_a').remainingMicros, lotOf(again.state, 'cs_a').refundedCents, lotOf(again.state, 'cs_a').refundedMicros], [3_846_154, 2_000, 2_564_102]);
  assert.deepEqual(again.mutation.refund, {
    refundId: 're_2', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000, countedCents: 2_000, reusedCents: 2_000, usdMicros: 0,
    fromLotMicros: 0, fromExpiredMicros: 0, fromOtherLotsMicros: 0, debtMicros: 0, appliedAt: later(3_000).toISOString(),
  });
  // The ledger line shows that no credit moved; the notice tells the user the HK$20 was refunded.
  assert.deepEqual(again.mutation.history, [{ kind: 'refund', at: later(3_000).toISOString(), ref: 're_2', lotId: 'cs_a', usdMicros: 0, hkdCents: 0, sourceId: 're_2' }]);
  assert.deepEqual(again.mutation.notices, [{ kind: 'refund', at: later(3_000).toISOString(), ref: 're_2', lotId: 'cs_a', hkdCents: 2_000, takenHkdCents: 0, debtMicros: 0, debtHkdCents: 0 }]);
  assert.deepEqual([again.mutation.flags, again.mutation.debtMicros], [[], 0]);
  // The lot ends exactly as if the first refund had gone through.
  assert.deepEqual(lotOf(again.state, 'cs_a'), lotOf(first.state, 'cs_a'));
  // A third refund is a new one: it deducts as usual.
  const third = applyRefundTo(again.state, 're_3', 1_000, later(4_000));
  assert.deepEqual([lotOf(third.state, 'cs_a').remainingMicros, lotOf(third.state, 'cs_a').refundedCents, third.mutation.refund.usdMicros], [6_410_256 - 3_846_153, 3_000, 1_282_051]);
});

test('issued again for more, only the excess is deducted; for less, the rest stays noted for the next refund', () => {
  // Larger: HK$20 failed, HK$30 issued. Only the further HK$10 is taken, on the running total (HK$30 = 3,846,153 micros).
  const larger = applyRefundTo(failedRefund(2_000).state, 're_2', 3_000, later(3_000));
  assert.deepEqual([lotOf(larger.state, 'cs_a').remainingMicros, lotOf(larger.state, 'cs_a').refundedCents, lotOf(larger.state, 'cs_a').refundedMicros, lotOf(larger.state, 'cs_a').unrefundedCents], [6_410_256 - 3_846_153, 3_000, 3_846_153, 0]);
  assert.deepEqual([larger.mutation.refund.hkdCents, larger.mutation.refund.countedCents, larger.mutation.refund.reusedCents, larger.mutation.refund.usdMicros, larger.mutation.refund.fromLotMicros], [3_000, 3_000, 2_000, 1_282_051, 1_282_051]);
  assert.deepEqual(larger.mutation.history.map((line: any) => [line.kind, line.usdMicros, line.hkdCents]), [['refund', 1_282_051, 1_000]]);
  assert.deepEqual(larger.mutation.notices.map((n: any) => [n.kind, n.hkdCents]), [['refund', 3_000]]);
  // The same as one refund of HK$30 that never failed.
  assert.deepEqual(lotOf(larger.state, 'cs_a'), lotOf(applyRefundTo(buy(EMPTY_STATE, 'cs_a', 50), 're_x', 3_000, later(3_000)).state, 'cs_a'));

  // Smaller: HK$20 failed, HK$5 issued. Nothing is taken and HK$15 stays noted.
  const smaller = applyRefundTo(failedRefund(2_000).state, 're_2', 500, later(3_000));
  assert.deepEqual([lotOf(smaller.state, 'cs_a').remainingMicros, lotOf(smaller.state, 'cs_a').refundedCents, lotOf(smaller.state, 'cs_a').unrefundedCents, smaller.mutation.refund.usdMicros, smaller.mutation.refund.reusedCents], [3_846_154, 2_000, 1_500, 0, 500]);
  // A further HK$15 uses the rest; a further HK$10 after that is deducted in full.
  const rest = applyRefundTo(smaller.state, 're_3', 1_500, later(4_000));
  assert.deepEqual([lotOf(rest.state, 'cs_a').remainingMicros, lotOf(rest.state, 'cs_a').unrefundedCents, rest.mutation.refund.usdMicros], [3_846_154, 0, 0]);
  const more = applyRefundTo(rest.state, 're_4', 1_000, later(5_000));
  assert.deepEqual([lotOf(more.state, 'cs_a').remainingMicros, lotOf(more.state, 'cs_a').refundedCents, more.mutation.refund.usdMicros], [6_410_256 - 3_846_153, 3_000, 1_282_051]);
});

test('a full refund that failed and is issued again takes nothing more and is not flagged as exceeding the purchase', () => {
  const { state } = failedRefund(5_000);
  assert.deepEqual([lotOf(state, 'cs_a').remainingMicros, lotOf(state, 'cs_a').refundedCents, lotOf(state, 'cs_a').unrefundedCents], [0, 5_000, 5_000]);
  const again = applyRefundTo(state, 're_2', 5_000, later(3_000));
  assert.deepEqual([lotOf(again.state, 'cs_a').remainingMicros, lotOf(again.state, 'cs_a').refundedCents, lotOf(again.state, 'cs_a').refundedMicros, lotOf(again.state, 'cs_a').unrefundedCents], [0, 5_000, 6_410_256, 0]);
  assert.deepEqual([again.mutation.flags, again.mutation.debtMicros, again.mutation.refund.usdMicros], [[], 0, 0]);
  assert.equal(lotStatus(lotOf(again.state, 'cs_a'), later(3_000)), 'refunded');
  // Anything after that is beyond the purchase: flagged, and nothing is taken.
  const beyond = applyRefundTo(again.state, 're_3', 1_000, later(4_000));
  assert.deepEqual([beyond.mutation.flags.map((f: any) => f.kind), beyond.mutation.refund.usdMicros, beyond.mutation.refund.countedCents, lotOf(beyond.state, 'cs_a').refundedCents], [['refund_exceeds_purchase'], 0, 0, 5_000]);
});

test('fail, issue again, fail again, issue again: the credit is removed once, and each failure is told once', () => {
  const { state } = failedRefund(2_000);
  const second = applyRefundTo(state, 're_2', 2_000, later(3_000));
  // The second refund fails too: what it stood for (all of it credit removed by the first) is noted again.
  const failedAgain = planRefundFailed(second.state, second.mutation.refund, 'failed', later(4_000));
  assert.deepEqual(failedAgain.lots, [{ ...lotOf(second.state, 'cs_a'), unrefundedCents: 2_000 }]);
  assert.deepEqual(failedAgain.notices.map((n: any) => [n.kind, n.ref, n.hkdCents]), [['refund_failed', 're_2', 2_000]]);
  assert.deepEqual(failedAgain.flags.map((f: any) => [f.kind, f.ref, f.details.usdMicros, f.details.unrefundedCents]), [['refund_reversed', 're_2', 0, 2_000]]);
  const afterSecondFailure = apply(second.state, failedAgain);
  const third = applyRefundTo(afterSecondFailure, 're_3', 2_000, later(5_000));
  assert.deepEqual([lotOf(third.state, 'cs_a').remainingMicros, lotOf(third.state, 'cs_a').refundedCents, lotOf(third.state, 'cs_a').unrefundedCents, third.mutation.refund.usdMicros], [3_846_154, 2_000, 0, 0]);
  // A refund that grew: HK$20 failed, HK$30 issued and failed too. All HK$30 is noted, and a third of HK$30 takes nothing.
  const grown = applyRefundTo(failedRefund(2_000).state, 're_2', 3_000, later(3_000));
  const grownFailed = apply(grown.state, planRefundFailed(grown.state, grown.mutation.refund, 'failed', later(4_000)));
  assert.deepEqual([lotOf(grownFailed, 'cs_a').refundedCents, lotOf(grownFailed, 'cs_a').unrefundedCents], [3_000, 3_000]);
  const last = applyRefundTo(grownFailed, 're_3', 3_000, later(5_000));
  assert.deepEqual([lotOf(last.state, 'cs_a').remainingMicros, last.mutation.refund.usdMicros, lotOf(last.state, 'cs_a').unrefundedCents], [6_410_256 - 3_846_153, 0, 0]);
});

test('the cap at the purchase still holds around a failed refund: cents already removed are used first, and only cents beyond the purchase are flagged', () => {
  // HK$30 failed, then the whole HK$50 is refunded: HK$30 is already removed, the other HK$20 is taken, and nothing is flagged.
  const whole = applyRefundTo(failedRefund(3_000).state, 're_2', 5_000, later(3_000));
  assert.deepEqual([lotOf(whole.state, 'cs_a').remainingMicros, lotOf(whole.state, 'cs_a').refundedCents, lotOf(whole.state, 'cs_a').refundedMicros, lotOf(whole.state, 'cs_a').unrefundedCents, whole.mutation.flags], [0, 5_000, 6_410_256, 0, []]);
  assert.deepEqual([whole.mutation.refund.countedCents, whole.mutation.refund.reusedCents, whole.mutation.refund.usdMicros], [5_000, 3_000, 6_410_256 - 3_846_153]);
  // HK$30 failed, then HK$60 arrives (more than was paid): HK$30 used, HK$20 taken, HK$10 beyond the purchase flagged and not counted.
  const beyond = applyRefundTo(failedRefund(3_000).state, 're_2', 6_000, later(3_000));
  assert.deepEqual([lotOf(beyond.state, 'cs_a').remainingMicros, lotOf(beyond.state, 'cs_a').refundedCents, beyond.mutation.refund.countedCents, beyond.mutation.refund.reusedCents], [0, 5_000, 5_000, 3_000]);
  assert.deepEqual(beyond.mutation.flags.map((f: any) => [f.kind, f.details.hkdCents, f.details.alreadyRefundedCents, f.details.hkdPaidCents]), [['refund_exceeds_purchase', 6_000, 3_000, 5_000]]);
  // A capped refund that then fails notes only the cents it was counted for, never more than the purchase.
  let state = applyRefundTo(buy(EMPTY_STATE, 'cs_a', 50), 're_a', 3_000, later(1_000)).state;
  const capped = applyRefundTo(state, 're_b', 3_000, later(2_000));
  assert.deepEqual([capped.mutation.refund.countedCents, capped.mutation.flags.map((f: any) => f.kind)], [2_000, ['refund_exceeds_purchase']]);
  state = apply(capped.state, planRefundFailed(capped.state, capped.mutation.refund, 'failed', later(3_000)));
  assert.deepEqual([lotOf(state, 'cs_a').refundedCents, lotOf(state, 'cs_a').unrefundedCents, lotOf(state, 'cs_a').remainingMicros], [5_000, 2_000, 0]);
});

test('a debt or credit taken from another lot for the first deduction stays as it is when the refund is issued again', () => {
  // The lot was spent, so the refund of HK$20 became a debt.
  const spent = buy(EMPTY_STATE, 'cs_a', 50);
  const empty = { ...spent, lots: [{ ...spent.lots[0], remainingMicros: 0 }] };
  const owed = failedRefund(2_000, empty);
  assert.deepEqual([owed.first.mutation.refund.debtMicros, owed.state.debtMicros, lotOf(owed.state, 'cs_a').unrefundedCents], [2_564_102, 2_564_102, 2_000]);
  // The failure gave nothing back (the ruling); the refund issued again adds no second debt.
  const again = applyRefundTo(owed.state, 're_2', 2_000, later(3_000));
  assert.deepEqual([again.state.debtMicros, again.mutation.refund.debtMicros, again.mutation.flags, again.mutation.notices.map((n: any) => [n.kind, n.hkdCents, n.debtMicros])], [2_564_102, 0, [], [['refund', 2_000, 0]]]);
  // With another lot, the used credit was taken from it once, and is not taken again.
  const two = buy(empty, 'cs_b', 50, later(500));
  const taken = failedRefund(2_000, two);
  assert.deepEqual([lotOf(taken.state, 'cs_b').remainingMicros, taken.state.debtMicros], [6_410_256 - 2_564_102, 0]);
  const second = applyRefundTo(taken.state, 're_2', 2_000, later(3_000));
  assert.deepEqual([lotOf(second.state, 'cs_b').remainingMicros, second.state.debtMicros, second.mutation.lots.map((lot: any) => lot.lotId)], [6_410_256 - 2_564_102, 0, ['cs_a']]);
  assert.deepEqual(second.mutation.history.map((line: any) => line.kind), ['refund']);
});

test('a lost dispute also uses credit a failed refund already removed, and is deducted only for the rest', () => {
  const { state } = failedRefund(2_000);
  // The customer never got the HK$20 refund and then wins a dispute for the whole HK$50: HK$30 more credit is removed, HK$50 in all.
  const lost = planDisputeClosed(state, { disputeId: 'dp_1', lotId: 'cs_a', hkdCents: 5_000, outcome: 'lost' }, null, false, later(3_000));
  const after = apply(state, lost);
  assert.deepEqual([lotOf(after, 'cs_a').remainingMicros, lotOf(after, 'cs_a').refundedCents, lotOf(after, 'cs_a').refundedMicros, lotOf(after, 'cs_a').unrefundedCents], [0, 5_000, 6_410_256, 0]);
  assert.deepEqual([lost.refund.reusedCents, lost.refund.countedCents, lost.refund.usdMicros], [2_000, 5_000, 6_410_256 - 2_564_102]);
  assert.deepEqual(lost.flags.map((f: any) => f.kind), ['dispute_lost']);
  assert.deepEqual(lost.history.map((line: any) => [line.kind, line.usdMicros, line.hkdCents]), [['dispute_lost', 3_846_154, 3_000]]);
  assert.deepEqual(lost.notices.map((n: any) => [n.kind, n.hkdCents]), [['dispute_lost', 5_000]]);
});

test('a refund that failed before its credit was ever taken notes nothing on the lot, so the refund issued again is deducted once', () => {
  const state = buy(EMPTY_STATE, 'cs_a', 50);
  assert.equal(planRefundFailed(state, null, 'failed', later(1_000)), null);
  const again = applyRefundTo(state, 're_2', 2_000, later(2_000));
  assert.deepEqual([lotOf(again.state, 'cs_a').remainingMicros, lotOf(again.state, 'cs_a').unrefundedCents, again.mutation.refund.reusedCents], [6_410_256 - 2_564_102, 0, 0]);
});

test('provisional default 3: cost beyond the hold lands on the allowance when the request had one, and is otherwise absorbed by JARVIS: recorded, never taken, never a debt', () => {
  assert.deepEqual(beyondHold(30_000, 50_000), { allowanceMicros: 30_000, absorbedMicros: 0 });
  assert.deepEqual(beyondHold(30_000, 0), { allowanceMicros: 0, absorbedMicros: 30_000 });
  assert.deepEqual(beyondHold(0, 0), { allowanceMicros: 0, absorbedMicros: 0 });
  // Through a settlement: the absorbed amount is the split's unfundedMicros, which the usage row and the flag carry.
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planReserve(state, request({ lotMicros: 100_000 }), now).mutation);
  const settled = planSettle(state, 'r1', 130_000, now);
  assert.equal(settled.split.unfundedMicros, 30_000);
  assert.equal(settled.mutation.flags[0].details.unfundedMicros, 30_000);
  assert.deepEqual([apply(state, settled.mutation).lots[0].remainingMicros, settled.mutation.debtMicros], [6_410_256 - 100_000, 0]);
});

test('provisional default 4: a lot takes the rate in the settings when its payment is processed, whatever rate the checkout showed', () => {
  assert.equal(lotRateE4(77_500, '7.8000'), 77_500);
  assert.equal(lotRateE4(78_000, undefined), 78_000);
  assert.equal(lotRateE4(78_000, '1.0000'), 78_000, 'a rate written on the session can never make credit cheaper');
});

test('provisional default 5: with allowance left, the hold is what the allowance cannot cover, capped at the spendable credit, and the request is admitted either way', () => {
  assert.equal(holdBesideAllowance(800_000, 50_000, 6_410_256), 750_000);
  assert.equal(holdBesideAllowance(800_000, 50_000, 10_256), 10_256, 'less credit than the rest of the maximum: all of it is held');
  assert.equal(holdBesideAllowance(800_000, 50_000, 0), 0);
  assert.equal(holdBesideAllowance(40_000, 50_000, 6_410_256), 0, 'the allowance covers the maximum: nothing is held');
  const admission = admit(MONTHLY, 19_950_000, EMPTY_STATE, 800_000, false, now);
  assert.deepEqual([admission.ok, admission.lotMicros, admission.exact], [true, 0, false]);
});

test('provisional default 6: a refund or a lost dispute takes credit whatever requests in flight hold; what such a request then lacks comes from free credit, and the rest is owed', () => {
  // At the refund: the lot's credit, held or not.
  assert.equal(refundTakeable(1_000_000, 0), 1_000_000);
  assert.equal(refundTakeable(1_000_000, 300_000), 1_000_000);
  assert.equal(refundTakeable(1_000_000, 1_000_000), 1_000_000);
  assert.equal(refundTakeable(200_000, 300_000), 200_000);
  assert.equal(refundTakeable(0, 300_000), 0);
  // At the settlement: free credit first, the rest is a debt; never more than is missing.
  assert.deepEqual(shortOfHold(5_000, 8_000), { fromFreeMicros: 5_000, debtMicros: 0 });
  assert.deepEqual(shortOfHold(5_000, 5_000), { fromFreeMicros: 5_000, debtMicros: 0 });
  assert.deepEqual(shortOfHold(5_000, 2_000), { fromFreeMicros: 2_000, debtMicros: 3_000 });
  assert.deepEqual(shortOfHold(5_000, 0), { fromFreeMicros: 0, debtMicros: 5_000 });
  assert.deepEqual(shortOfHold(0, 8_000), { fromFreeMicros: 0, debtMicros: 0 });
  // The shortfall of a refund takes credit on another lot the same way, held or not.
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = buy(state, 'cs_b', 50, later(1_000));
  state = apply(state, planReserve(state, request({ requestId: 'r0', lotMicros: 6_410_256 }), later(2_000)).mutation);
  state = apply(state, planSettle(state, 'r0', 6_410_256, later(3_000)).mutation);
  state = apply(state, planReserve(state, request({ lotMicros: 6_000_000 }), later(4_000)).mutation);
  const refunded = planRefund(state, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 }, false, later(5_000));
  // cs_a is spent, so all US$6.410256 comes from cs_b, of which US$6 was held. Nothing is owed yet.
  assert.deepEqual([refunded.refund.fromLotMicros, refunded.refund.fromOtherLotsMicros, refunded.debtMicros], [0, 6_410_256, 0]);
  assert.equal(refunded.lots.find((lot: any) => lot.lotId === 'cs_b').remainingMicros, 0);
  // The request in flight used US$0.25 of what it held: that is the debt, recorded when it settles.
  state = apply(state, refunded);
  const settled = planSettle(state, 'r1', 250_000, later(6_000));
  assert.deepEqual([settled.split.topupMicros, settled.split.debtMicros, settled.mutation.debtMicros], [0, 250_000, 250_000]);
});

// ---- The README's lists of kinds are the code's lists ----

test('the README lists every notice kind, every ledger line type and every flag kind the code can write, and no other', () => {
  // The types of a notice, a ledger line and a flag are derived from these lists, so the code cannot write a kind outside them.
  assert.deepEqual(documented('notice-kinds'), [...NOTICE_KINDS].sort());
  assert.deepEqual(documented('history-types'), [...HISTORY_KINDS].sort());
  assert.deepEqual(documented('flag-kinds'), [...FLAG_KINDS].sort());
  assert.deepEqual([NOTICE_KINDS.length, HISTORY_KINDS.length, FLAG_KINDS.length], [7, 9, 13]);
});

test('every kind in those lists is really written by a planner, so none is listed for nothing', () => {
  const seen = { notices: new Set<string>(), history: new Set<string>(), flags: new Set<string>() };
  const note = (mutation: any) => {
    if (!mutation) return mutation;
    for (const notice of mutation.notices) seen.notices.add(notice.kind);
    for (const line of mutation.history) seen.history.add(line.kind);
    for (const flag of mutation.flags) seen.flags.add(flag.kind);
    return mutation;
  };
  const step = (state: any, mutation: any) => apply(state, note(mutation));
  const purchase = (lotId: string, at: Date) => ({ lotId, paymentIntentId: `pi_${lotId}`, hkdPaidCents: 5_000, rateE4: RATE, purchasedAt: at.toISOString(), expiryMonths: 12 });
  // Purchase, a refund with a shortfall on another lot and a debt, its failure, a top-up that pays the debt.
  let state = step(EMPTY_STATE, planPurchase(EMPTY_STATE, purchase('cs_a', now), now));
  state = step(state, planPurchase(state, purchase('cs_b', later(1)), later(1)));
  state = { ...state, lots: state.lots.map((lot: any) => (lot.lotId === 'cs_a' ? { ...lot, remainingMicros: 0 } : { ...lot, remainingMicros: 1_000_000 })) };
  const refunded = note(planRefund(state, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 }, false, later(2)));
  state = apply(state, refunded);
  state = step(state, planRefundFailed(state, refunded.refund, 'failed', later(3)));
  note(planRefund(state, { refundId: 're_2', kind: 'refund', lotId: 'cs_a', hkdCents: 6_000 }, false, later(4)));
  note(planRefundSkipped(state, { refundId: 're_3', kind: 'refund', lotId: 'cs_a', hkdCents: 1 }, 'failed', false, later(4)));
  state = step(state, planPurchase(state, purchase('cs_c', later(5)), later(5)));
  // A hold whose lot is refunded before it settles above its hold; a stale hold; a hold already recorded.
  state = step(state, planReserve(state, request({ lotMicros: 100_000 }), later(6)).mutation);
  state = step(state, planRefund(state, { refundId: 're_4', kind: 'refund', lotId: 'cs_c', hkdCents: 5_000 }, false, later(7)));
  note(planSettle(state, 'r1', 300_000, later(8)).mutation);
  note(planSweep(state, 'r1', 10, 20, later(8 + STALE_RESERVATION_MS)).mutation);
  note(planReleaseRecorded(state, 'r1', later(8 + STALE_RESERVATION_MS)));
  // Disputes: opened, won and lost. Then expiry.
  let disputed = step(EMPTY_STATE, planPurchase(EMPTY_STATE, purchase('cs_d', now), now));
  disputed = step(disputed, planDisputeOpened(disputed, { disputeId: 'dp_1', lotId: 'cs_d', hkdCents: 5_000 }, null, later(1)));
  note(planDisputeClosed(disputed, { disputeId: 'dp_1', lotId: 'cs_d', hkdCents: 5_000, outcome: 'won' }, null, false, later(2)));
  note(planDisputeClosed(disputed, { disputeId: 'dp_1', lotId: 'cs_d', hkdCents: 5_000, outcome: 'lost' }, null, false, later(2)));
  note(planExpiry(disputed, new Date('2028-01-01T00:00:00.000Z')));
  assert.deepEqual([...seen.notices].sort(), [...NOTICE_KINDS].sort());
  assert.deepEqual([...seen.history].sort(), [...HISTORY_KINDS].sort());
  // Four flags are raised by the webhook and the store, not by a planner; their own tests cover them.
  const elsewhere = ['change_too_large', 'currency_mismatch', 'dispute_status_unknown', 'payment_mismatch'];
  assert.deepEqual([...seen.flags, ...elsewhere].sort(), [...FLAG_KINDS].sort());
});

test('Pro (subscriptions on, as shipped): the HK$50 allowance is a hard stop, then only top-up credit pays, in spend order', () => {
  const { resolvePlan, jarvisAiStatus } = loadTs('lambda/ai-proxy/entitlement.ts');
  const { DEFAULT_CONFIG } = loadTs('lambda/ai-proxy/config.ts');
  const meta = { tier: 'pro', subscriptionStatus: 'active', periodStartsAt: '2026-12-01T00:00:00.000Z', periodEndsAt: '2027-01-01T00:00:00.000Z' };
  const plan = resolvePlan(meta, [], DEFAULT_CONFIG, now);
  const allowance = DEFAULT_CONFIG.includedMicros;
  assert.equal(allowance, 6_410_256);
  assert.equal(plan.meterToStripe, false, 'nothing past the allowance is billed to Stripe');
  // /me reports the number the proxy stops at.
  const shown = jarvisAiStatus(plan, allowance - 1, false, undefined);
  assert.deepEqual([shown.includedMicros, shown.capMicros, shown.hardStop], [allowance, allowance, true]);

  // One micro of allowance left: admitted on the allowance.
  assert.deepEqual(admit(plan, allowance - 1, EMPTY_STATE, 100_000, false, now), { ok: true, periodKey: plan.periodKey, allowanceMicros: 1, lotMicros: 0, exact: false });
  // Allowance used up and no credit: refused, as every plan is.
  assert.deepEqual(admit(plan, allowance, EMPTY_STATE, 100_000, false, now), { ok: false, code: 'cap_reached' });
  assert.deepEqual(admit(plan, allowance + 5_000_000, EMPTY_STATE, 100_000, false, now), { ok: false, code: 'cap_reached' });
  // With credit, the request continues on the lots, the one expiring first paying first.
  let state = buy(EMPTY_STATE, 'cs_late', 50, now);
  state = buy(state, 'cs_early', 50, later(-200 * 86_400_000));
  // While allowance is left, a request the allowance covers holds no top-up credit: the allowance pays first.
  assert.deepEqual(admit(plan, 0, state, 100_000, false, now), { ok: true, periodKey: plan.periodKey, allowanceMicros: allowance, lotMicros: 0, exact: false });
  // Credit that cannot cover the request's maximum is refused with insufficient_credit.
  assert.deepEqual(admit(plan, allowance, state, 20_000_000, false, now), { ok: false, code: 'insufficient_credit', balanceMicros: 12_820_512, requiredMicros: 20_000_000 });
  const admission = admit(plan, allowance, state, 100_000, false, now);
  assert.deepEqual(admission, { ok: true, periodKey: plan.periodKey, allowanceMicros: 0, lotMicros: 100_000, exact: true });
  const held = apply(state, planReserve(state, request(admission), now).mutation);
  const settled = planSettle(held, 'r1', 80_000, now);
  assert.deepEqual(settled.split, { allowanceMicros: 0, topupMicros: 80_000, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_early', micros: 80_000 }] });
});
