import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../../test-support/load-ts.cjs';

const {
  EMPTY_STATE, STALE_RESERVATION_MS, addMonths, admit, balanceMicros, formatHkd, formatRate, hkdCentsToMicros, isExpired, lotStatus,
  microsToHkdCents, planDisputeClosed, planDisputeOpened, planExpiry, planPurchase, planRefund, planRefundFailed, planRelease, planReserve, planSettle,
  planSweep, spendOrder, spendableMicros,
  beyondHold, holdBesideAllowance, lotRateE4, refundStep, refundTakeable,
} = loadTs('lambda/ai-proxy/credits.ts');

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
    refundedCents: 0, refundedMicros: 0, expiredMicros: 0, expiredReturnedMicros: 0, debtPaidMicros: 0,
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
  assert.deepEqual(settled.split, { allowanceMicros: 300_000, topupMicros: 500_000, unfundedMicros: 0, lots: [{ lotId: 'cs_first', micros: 250_000 }, { lotId: 'cs_second', micros: 250_000 }] });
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
  assert.deepEqual(settled.split, { allowanceMicros: 60_000, topupMicros: 0, unfundedMicros: 0, lots: [] });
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
  assert.deepEqual(settled.split, { allowanceMicros: 79_744, topupMicros: 10_256, unfundedMicros: 0, lots: [{ lotId: 'cs_a', micros: 10_256 }] });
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
  assert.deepEqual(settled.split, { allowanceMicros: 0, topupMicros: 100_000, unfundedMicros: 30_000, lots: [{ lotId: 'cs_a', micros: 100_000 }] });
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
  assert.deepEqual(mutation.refund, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000, usdMicros: 2_564_102, fromLotMicros: 2_564_102, fromExpiredMicros: 0, fromOtherLotsMicros: 0, debtMicros: 0, appliedAt: at.toISOString() });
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
  assert.deepEqual(mutation.refund, { refundId: 're_full', kind: 'refund', lotId: 'cs_refunded', hkdCents: 5_000, usdMicros: 6_410_256, fromLotMicros: 410_256, fromExpiredMicros: 0, fromOtherLotsMicros: 3_000_000, debtMicros: 3_000_000, appliedAt: at.toISOString() });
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

test('a refund leaves credit held by a request in flight alone; what the request does not use then pays the debt', () => {
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = apply(state, planReserve(state, request({ lotMicros: 1_000_000 }), now).mutation);
  const refunded = planRefund(state, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 }, false, later(1_000));
  assert.deepEqual([refunded.lots[0].remainingMicros, refunded.debtMicros], [1_000_000, 1_000_000], 'the held US$1 stays, and is owed');
  state = apply(state, refunded);
  // The request used US$0.30 of its hold. The other US$0.70 pays the debt; US$0.30 is still owed.
  const settled = planSettle(state, 'r1', 300_000, later(2_000));
  assert.deepEqual(settled.split, { allowanceMicros: 0, topupMicros: 300_000, unfundedMicros: 0, lots: [{ lotId: 'cs_a', micros: 300_000 }] });
  assert.deepEqual(settled.mutation.history, [{ kind: 'debt_settlement', at: later(2_000).toISOString(), ref: 'r1#cs_a', lotId: 'cs_a', usdMicros: 700_000, hkdCents: 546, sourceId: 'r1' }]);
  state = apply(state, settled.mutation);
  assert.deepEqual([state.lots[0].remainingMicros, state.debtMicros], [0, 300_000]);
  // Had the request been released unused, the whole hold would have paid the debt.
  let other = buy(EMPTY_STATE, 'cs_a', 50);
  other = apply(other, planReserve(other, request({ lotMicros: 1_000_000 }), now).mutation);
  other = apply(other, planRefund(other, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 }, false, later(1_000)));
  other = apply(other, planRelease(other, 'r1', later(2_000)));
  assert.deepEqual([other.lots[0].remainingMicros, other.debtMicros], [0, 0]);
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
  assert.deepEqual(swept.split, { allowanceMicros: 0, topupMicros: 1_000, unfundedMicros: 0, lots: [{ lotId: 'cs_a', micros: 1_000 }] });
  assert.equal(swept.reservation.requestId, 'r1');
  assert.deepEqual(swept.mutation.flags, [{ kind: 'stale_reservation', ref: 'r1', at: at.toISOString(), details: { requestId: 'r1', heldMicros: 500_000, estimatedMicros: 1_000, absorbedMaxMicros: 15_000, createdAt: now.toISOString() } }]);
  assert.throws(() => planSweep(state, 'r1', 1_000, 0.5, at), RangeError);
  const after = apply(state, swept.mutation);
  assert.deepEqual(after.reservations, []);
  assert.equal(after.lots[0].remainingMicros, 6_410_256 - 1_000);
  assert.equal(planSweep(after, 'r1', 1_000, 15_000, at), null);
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
  // No lot is touched and no debt changes: the credit stays removed.
  assert.deepEqual([failed.lots, failed.debtMicros, failed.history, failed.refund], [[], 0, [], null]);
  assert.deepEqual(failed.refundFailed, { ...applied.refund, failedAt: at.toISOString() });
  assert.deepEqual(failed.notices, [{ kind: 'refund_failed', at: at.toISOString(), ref: 're_1', lotId: 'cs_a', hkdCents: 2_000, takenHkdCents: 0, debtMicros: 0, debtHkdCents: 0 }]);
  assert.deepEqual(failed.flags, [{ kind: 'refund_reversed', ref: 're_1', at: at.toISOString(), details: { refundId: 're_1', lotId: 'cs_a', status: 'failed', hkdCents: 2_000, usdMicros: 2_564_102 } }]);
  assert.equal(apply(state, failed).lots[0].remainingMicros, 6_410_256 - 2_564_102);
  // Reported again, never applied, or the deduction of a lost dispute: nothing to do.
  assert.equal(planRefundFailed(state, failed.refundFailed, 'canceled', later(120_000)), null);
  assert.equal(planRefundFailed(state, null, 'failed', at), null);
  assert.equal(planRefundFailed(state, { ...applied.refund, kind: 'dispute_lost' }, 'failed', at), null);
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

test('provisional default 6: a refund takes only credit that no request in flight is holding', () => {
  assert.equal(refundTakeable(1_000_000, 0), 1_000_000);
  assert.equal(refundTakeable(1_000_000, 300_000), 700_000);
  assert.equal(refundTakeable(1_000_000, 1_000_000), 0);
  assert.equal(refundTakeable(200_000, 300_000), 0);
  // The shortfall of a refund leaves a hold on another lot alone as well.
  let state = buy(EMPTY_STATE, 'cs_a', 50);
  state = buy(state, 'cs_b', 50, later(1_000));
  state = apply(state, planReserve(state, request({ requestId: 'r0', lotMicros: 6_410_256 }), later(2_000)).mutation);
  state = apply(state, planSettle(state, 'r0', 6_410_256, later(3_000)).mutation);
  state = apply(state, planReserve(state, request({ lotMicros: 6_000_000 }), later(4_000)).mutation);
  const refunded = planRefund(state, { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 }, false, later(5_000));
  // cs_a is spent. cs_b has US$6.410256, of which US$6 is held: only US$0.410256 is taken, the rest is owed.
  assert.deepEqual([refunded.refund.fromLotMicros, refunded.refund.fromOtherLotsMicros, refunded.debtMicros], [0, 410_256, 6_000_000]);
  assert.equal(refunded.lots.find((lot: any) => lot.lotId === 'cs_b').remainingMicros, 6_000_000);
});
