import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../../test-support/load-ts.cjs';
import { createFakeDynamo } from '../../test-support/fake-dynamo.cjs';

const {
  CreditBusyError, CreditTooLargeError, CreditWriteRejectedError, DUE_INDEX, MAX_TRANSACTION_ITEMS, PENDING_TTL_DAYS, applyRefund, clearPending, closeDispute,
  expireLots, expiredLots, failRefund, findLot, holdPending, keepKnownCost, loadState, markRefundFailed, mutate, mutationItems, openDispute, pendingFor, putFlag, readHistory,
  readNotices, readRefund, recordPurchase, releaseCredit, reservationsBefore, reserveCredit, settleCredit, sweepReservation,
} = loadTs('lambda/ai-proxy/credit-store.ts');
const { EMPTY_STATE, STALE_RESERVATION_MS, spendableMicros } = loadTs('lambda/ai-proxy/credits.ts');

const TABLE = 'credits';
const now = new Date('2026-12-02T04:00:00.000Z');
const later = (ms: number) => new Date(now.getTime() + ms);
const DAY = 86_400_000;

function setup() {
  const db = createFakeDynamo({ [TABLE]: { key: ['pk', 'sk'], indexes: { [DUE_INDEX]: ['due', 'dueAt'] } }, usage: { key: ['userId', 'sk'] } });
  const flagged: any[] = [];
  const rejected: any[] = [];
  const store = { db, table: TABLE, onFlags: (flags: any[]) => flagged.push(...flags), onRejected: (items: any[]) => rejected.push(items), sleep: async () => {} };
  return { db, store, flagged, rejected };
}
const transacts = (db: any) => db.log.filter((entry: any) => entry.kind === 'Transact').length;
/** Runs `change` on the table once, after the next plan was made from a read and just before its write is sent. */
const behindThePlan = (db: any, change: () => void) => {
  db.hooks.beforeWrite = (kind: string) => { if (kind === 'Transact') { db.hooks.beforeWrite = null; change(); } };
};

const purchase = (lotId: string, hkd: number, at = now) => ({ lotId, paymentIntentId: `pi_${lotId}`, hkdPaidCents: hkd * 100, rateE4: 78_000, purchasedAt: at.toISOString(), expiryMonths: 12 });
const request = (over: Record<string, unknown> = {}) => ({ requestId: 'r1', periodKey: 'm2026-12', allowanceMicros: 0, lotMicros: 100_000, exact: true, workload: 'chat', modelId: 'qwen.qwen3-32b-v1:0', requestBytes: 900, maxTokens: 2048, appVersion: '0.6.0', ...over });
const rowsOf = (db: any, prefix: string, pk = 'user#u1') => db.all(TABLE).filter((row: any) => row.pk === pk && row.sk.startsWith(prefix));
const noExtra = () => [];

test('a user with no rows has an empty state, read with strong consistency', async () => {
  const { db, store } = setup();
  assert.deepEqual(await loadState(store, 'u1'), EMPTY_STATE);
  assert.equal(db.log[0].input.ConsistentRead, true);
});

test('the same purchase event twice creates one lot, one ledger line and one pointer', async () => {
  const { db, store } = setup();
  assert.equal(await recordPurchase(store, 'u1', purchase('cs_a', 50), now), true);
  assert.equal(await recordPurchase(store, 'u1', purchase('cs_a', 50), later(5_000)), false);
  assert.deepEqual(db.item(TABLE, { pk: 'user#u1', sk: 'a#acct' }), { pk: 'user#u1', sk: 'a#acct', userId: 'u1', version: 1, debtMicros: 0, disputes: [] });
  assert.deepEqual(db.item(TABLE, { pk: 'user#u1', sk: 'a#lot#cs_a' }), {
    pk: 'user#u1', sk: 'a#lot#cs_a', userId: 'u1', lotId: 'cs_a', paymentIntentId: 'pi_cs_a', hkdPaidCents: 5_000, rateE4: 78_000,
    usdMicros: 6_410_256, remainingMicros: 6_410_256, refundedCents: 0, refundedMicros: 0, unrefundedCents: 0, expiredMicros: 0, expiredReturnedMicros: 0, debtPaidMicros: 0,
    purchasedAt: now.toISOString(), expiresAt: '2027-12-02T04:00:00.000Z', due: 'lot', dueAt: '2027-12-02T04:00:00.000Z',
  });
  assert.deepEqual(await findLot(store, 'pi_cs_a'), { userId: 'u1', lotId: 'cs_a' });
  assert.equal(await findLot(store, 'pi_other'), null);
  assert.equal(rowsOf(db, 'h#').length, 1);
  assert.equal(db.all(TABLE).length, 4);
});

test('two deliveries of the same purchase at the same moment still create one lot', async () => {
  const { db, store } = setup();
  const results = await Promise.all([recordPurchase(store, 'u1', purchase('cs_a', 50), now), recordPurchase(store, 'u1', purchase('cs_a', 50), now)]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal((await loadState(store, 'u1')).lots.length, 1);
  assert.equal(rowsOf(db, 'h#').length, 1);
});

test('eight concurrent reservations across lots never hold more than the credit there is', async () => {
  const { db, store } = setup();
  await recordPurchase(store, 'u1', purchase('cs_first', 50), now);
  await recordPurchase(store, 'u1', purchase('cs_second', 50, later(DAY)), later(DAY));
  // US$12.820512 in two lots; eight requests each need US$2 held in full. Only six fit.
  let cancelled = 0;
  const transact = db.transact;
  db.transact = async (input: any) => { try { return await transact(input); } catch (error: any) { if (error.name === 'TransactionCanceledException') cancelled++; throw error; } };
  const at = later(2 * DAY);
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => reserveCredit(store, 'u1', request({ requestId: `r${i}`, lotMicros: 2_000_000 }), at)));
  assert.ok(cancelled >= 7, `the writers really did collide (${cancelled} cancelled writes)`);
  const granted = results.filter((r: any) => r.ok);
  const refused = results.filter((r: any) => !r.ok);
  assert.equal(granted.length, 6);
  assert.deepEqual(refused, [
    { ok: false, code: 'insufficient_credit', balanceMicros: 820_512, requiredMicros: 2_000_000 },
    { ok: false, code: 'insufficient_credit', balanceMicros: 820_512, requiredMicros: 2_000_000 },
  ]);

  const state = await loadState(store, 'u1');
  assert.equal(state.reservations.length, 6);
  const held = new Map<string, number>();
  for (const reservation of state.reservations) {
    assert.equal(reservation.totalMicros, 2_000_000);
    assert.equal(reservation.holds.reduce((sum: number, hold: any) => sum + hold.micros, 0), 2_000_000);
    for (const hold of reservation.holds) held.set(hold.lotId, (held.get(hold.lotId) ?? 0) + hold.micros);
  }
  // The lot that expires first is held in full before the second is touched, and neither is held past what it has.
  assert.deepEqual([...held.entries()].sort(), [['cs_first', 6_410_256], ['cs_second', 5_589_744]]);
  assert.ok(state.reservations.some((reservation: any) => reservation.holds.length === 2), 'one request spans both lots');
  assert.equal(spendableMicros(state, at), 820_512);
  assert.equal(state.version, 2 + 6);

  // All six settle at once, each for US$1.50: the lots lose exactly US$9 and every hold is gone.
  const splits = await Promise.all(granted.map((r: any) => settleCredit(store, 'u1', r.reservation.requestId, 1_500_000, at, noExtra)));
  assert.deepEqual(splits.map((split: any) => split.topupMicros), Array(6).fill(1_500_000));
  const after = await loadState(store, 'u1');
  assert.deepEqual(after.reservations, []);
  assert.equal(after.lots.reduce((sum: number, lot: any) => sum + lot.remainingMicros, 0), 12_820_512 - 9_000_000);
  assert.ok(after.lots.every((lot: any) => lot.remainingMicros >= 0));
});

test('a settlement writes its usage rows with the debit or not at all, and settling twice debits once', async () => {
  const { db, store } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  await reserveCredit(store, 'u1', request({ lotMicros: 500_000 }), now);
  const usage = (split: any) => [{ Put: { TableName: 'usage', Item: { userId: 'u1', sk: 'row', topupMicros: split.topupMicros }, ConditionExpression: 'attribute_not_exists(sk)' } }];

  // The usage write cannot succeed: nothing is debited and the hold stays, for the sweep to resolve.
  // That is not a lost race, so it is not tried again and not reported as "busy".
  db.seed('usage', { userId: 'u1', sk: 'row' });
  const before = transacts(db);
  await assert.rejects(settleCredit(store, 'u1', 'r1', 200_000, now, usage), (error: any) => error instanceof CreditWriteRejectedError && !(error instanceof CreditBusyError) && error.extraOnly === true);
  assert.equal(transacts(db) - before, 1);
  let state = await loadState(store, 'u1');
  assert.deepEqual([state.lots[0].remainingMicros, state.reservations.length], [6_410_256, 1]);

  db.delete({ TableName: 'usage', Key: { userId: 'u1', sk: 'row' } });
  assert.deepEqual(await settleCredit(store, 'u1', 'r1', 200_000, now, usage), { allowanceMicros: 0, topupMicros: 200_000, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_a', micros: 200_000 }] });
  assert.equal(await settleCredit(store, 'u1', 'r1', 200_000, now, usage), null);
  state = await loadState(store, 'u1');
  assert.deepEqual([state.lots[0].remainingMicros, state.reservations.length], [6_210_256, 0]);
  assert.deepEqual(db.item('usage', { userId: 'u1', sk: 'row' }), { userId: 'u1', sk: 'row', topupMicros: 200_000 });
});

test('a released hold gives the credit back, and a hold row carries the index keys the sweep reads', async () => {
  const { db, store } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  const reserved = await reserveCredit(store, 'u1', request({ lotMicros: 500_000 }), now);
  assert.equal(reserved.reservation.totalMicros, 500_000);
  const row = db.item(TABLE, { pk: 'user#u1', sk: 'a#res#r1' });
  assert.deepEqual([row.due, row.dueAt, row.requestBytes, row.maxTokens], ['res', now.toISOString(), 900, 2048]);
  // The same request asking again gets the hold it has.
  assert.deepEqual(await reserveCredit(store, 'u1', request({ lotMicros: 500_000 }), later(1_000)), reserved);
  await releaseCredit(store, 'u1', 'r1', later(2_000));
  await releaseCredit(store, 'u1', 'r1', later(3_000));
  const state = await loadState(store, 'u1');
  assert.deepEqual([state.reservations.length, state.lots[0].remainingMicros, state.version], [0, 6_410_256, 3]);
});

test('a refund is applied once per Stripe refund id, however often it is delivered', async () => {
  const { db, store } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  const refund = { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000 };
  assert.equal(await applyRefund(store, 'u1', refund, later(1_000)), true);
  assert.equal(await applyRefund(store, 'u1', refund, later(2_000)), false);
  assert.deepEqual(await Promise.all([applyRefund(store, 'u1', { ...refund, refundId: 're_2' }, later(3_000)), applyRefund(store, 'u1', { ...refund, refundId: 're_2' }, later(3_000))]).then(r => r.sort()), [false, true]);
  const state = await loadState(store, 'u1');
  // Two refunds of HK$20 each: 5,128,205 micros on the running total of HK$40.
  assert.equal(state.lots[0].remainingMicros, 6_410_256 - 5_128_205);
  assert.equal(rowsOf(db, 'r#').length, 2);
  assert.deepEqual(await readRefund(store, 'u1', 're_1'), { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000, countedCents: 2_000, reusedCents: 0, usdMicros: 2_564_102, fromLotMicros: 2_564_102, fromExpiredMicros: 0, fromOtherLotsMicros: 0, debtMicros: 0, appliedAt: later(1_000).toISOString() });
  assert.equal(await readRefund(store, 'u1', 're_none'), null);
});

test('a refund that arrives before its lot waits, and is applied when the lot is created', async () => {
  const { db, store } = setup();
  const pending = { kind: 'refund', id: 're_early', hkdCents: 5_000 };
  assert.equal(await findLot(store, 'pi_cs_a'), null);
  assert.equal(await holdPending(store, 'pi_cs_a', pending, now), true);
  assert.equal(await holdPending(store, 'pi_cs_a', pending, later(500)), true, 'a second delivery overwrites the same row');
  const held = db.item(TABLE, { pk: 'pi#pi_cs_a', sk: 'pending#refund#re_early' });
  assert.equal(held.purgeAt, Math.floor(later(500).getTime() / 1000) + PENDING_TTL_DAYS * 86_400);

  await recordPurchase(store, 'u1', purchase('cs_a', 50), later(1_000));
  assert.deepEqual(await pendingFor(store, 'pi_cs_a'), [pending]);
  for (const waiting of await pendingFor(store, 'pi_cs_a')) {
    assert.equal(await applyRefund(store, 'u1', { refundId: waiting.id, kind: 'refund', lotId: 'cs_a', hkdCents: waiting.hkdCents }, later(2_000)), true);
    await clearPending(store, 'pi_cs_a', waiting);
  }
  assert.deepEqual(await pendingFor(store, 'pi_cs_a'), []);
  const state = await loadState(store, 'u1');
  assert.deepEqual([state.lots[0].remainingMicros, state.lots[0].refundedCents, state.debtMicros], [0, 5_000, 0]);
  // Once the lot exists nothing is held any more: the caller applies the event directly.
  assert.equal(await holdPending(store, 'pi_cs_a', { kind: 'refund', id: 're_late', hkdCents: 100 }, later(3_000)), false);
  assert.equal(db.item(TABLE, { pk: 'pi#pi_cs_a', sk: 'pending#refund#re_late' }), undefined);
});

test('pending events are returned with opened disputes first and closed ones last', async () => {
  const { store } = setup();
  await holdPending(store, 'pi_x', { kind: 'dispute_closed', id: 'dp_1', hkdCents: 5_000, outcome: 'lost' }, now);
  await holdPending(store, 'pi_x', { kind: 'refund', id: 're_1', hkdCents: 1_000 }, now);
  await holdPending(store, 'pi_x', { kind: 'dispute_opened', id: 'dp_1', hkdCents: 5_000 }, now);
  assert.deepEqual(await pendingFor(store, 'pi_x'), [
    { kind: 'dispute_opened', id: 'dp_1', hkdCents: 5_000 },
    { kind: 'refund', id: 're_1', hkdCents: 1_000 },
    { kind: 'dispute_closed', id: 'dp_1', hkdCents: 5_000, outcome: 'lost' },
  ]);
});

test('a dispute suspends through the store, and closing it lost deducts once and raises flags', async () => {
  const { db, store, flagged } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  await reserveCredit(store, 'u1', request({ lotMicros: 1_000_000 }), now);
  await settleCredit(store, 'u1', 'r1', 1_000_000, now, noExtra);
  const event = { disputeId: 'dp_1', lotId: 'cs_a', hkdCents: 5_000 };
  assert.equal(await openDispute(store, 'u1', event, later(1_000)), true);
  assert.equal(await openDispute(store, 'u1', event, later(2_000)), false);
  assert.deepEqual((await loadState(store, 'u1')).disputes, ['dp_1']);
  assert.deepEqual(await reserveCredit(store, 'u1', request({ requestId: 'r2' }), later(2_500)), { ok: false, code: 'suspended' });

  assert.equal(await closeDispute(store, 'u1', { ...event, outcome: 'lost' }, later(3_000)), true);
  assert.equal(await closeDispute(store, 'u1', { ...event, outcome: 'lost' }, later(4_000)), false);
  const state = await loadState(store, 'u1');
  assert.deepEqual([state.disputes, state.lots[0].remainingMicros, state.debtMicros], [[], 0, 1_000_000]);
  assert.equal(db.item(TABLE, { pk: 'user#u1', sk: 'd#dp_1' }).status, 'lost');
  assert.equal(db.item(TABLE, { pk: 'user#u1', sk: 'r#dp_1' }).kind, 'dispute_lost');
  assert.deepEqual(flagged.map(flag => flag.kind), ['dispute_opened', 'debt_recorded', 'dispute_lost']);
  assert.deepEqual(rowsOf(db, '', '#flag').map((row: any) => [row.kind, row.userId]), [['dispute_opened', 'u1'], ['debt_recorded', 'u1'], ['dispute_lost', 'u1']]);
  assert.deepEqual(await reserveCredit(store, 'u1', request({ requestId: 'r3' }), later(5_000)), { ok: false, code: 'settle_balance' });
});

test('the expiry job finds lots past their expiry in the index, zeroes them, and they leave the index', async () => {
  const { db, store } = setup();
  await recordPurchase(store, 'u1', purchase('cs_old', 50), now);
  await recordPurchase(store, 'u2', purchase('cs_other', 100, later(DAY)), later(DAY));
  const justBefore = new Date('2027-12-02T03:59:59.999Z');
  const at = new Date('2027-12-02T04:00:00.000Z');
  assert.deepEqual(await expiredLots(store, justBefore, 25), { items: [], next: null });
  assert.deepEqual(await expiredLots(store, at, 25), { items: [{ userId: 'u1', id: 'cs_old' }], next: null });
  assert.equal(await expireLots(store, 'u1', at), 1);
  assert.equal(await expireLots(store, 'u1', at), 0);
  const row = db.item(TABLE, { pk: 'user#u1', sk: 'a#lot#cs_old' });
  assert.deepEqual([row.remainingMicros, row.expiredMicros, row.due, row.dueAt], [0, 6_410_256, undefined, undefined]);
  assert.deepEqual((await expiredLots(store, at, 25)).items, []);
  assert.deepEqual(rowsOf(db, 'h#').map((entry: any) => entry.kind), ['purchase', 'expiry']);
  assert.deepEqual((await readNotices(store, 'u1', 10)).map((notice: any) => [notice.kind, notice.hkdCents]), [['expiry', 5_000]]);
  assert.equal((await loadState(store, 'u2')).lots[0].remainingMicros, 12_820_512);
});

test('the sweep finds a stale hold in the index, charges the estimate with its usage row, and leaves a fresh hold alone', async () => {
  const { db, store, flagged } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  await reserveCredit(store, 'u1', request({ lotMicros: 500_000 }), now);
  const estimate = (reservation: any) => ({
    billedMicros: reservation.requestBytes, absorbedMaxMicros: 12_558,
    extra: (split: any) => [{ Put: { TableName: 'usage', Item: { userId: 'u1', sk: reservation.requestId, estimated: true, topupMicros: split.topupMicros } } }],
  });
  const early = later(STALE_RESERVATION_MS - 1);
  assert.deepEqual((await reservationsBefore(store, new Date(early.getTime() - STALE_RESERVATION_MS), 25)).items, []);
  assert.equal(await sweepReservation(store, 'u1', 'r1', early, estimate), null);
  const at = later(STALE_RESERVATION_MS);
  assert.deepEqual(await reservationsBefore(store, new Date(at.getTime() - STALE_RESERVATION_MS), 25), { items: [{ userId: 'u1', id: 'r1' }], next: null });
  assert.deepEqual(await sweepReservation(store, 'u1', 'r1', at, estimate), { allowanceMicros: 0, topupMicros: 900, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_a', micros: 900 }] });
  assert.equal(await sweepReservation(store, 'u1', 'r1', at, estimate), null);
  assert.deepEqual(db.item('usage', { userId: 'u1', sk: 'r1' }), { userId: 'u1', sk: 'r1', estimated: true, topupMicros: 900 });
  const state = await loadState(store, 'u1');
  assert.deepEqual([state.reservations.length, state.lots[0].remainingMicros], [0, 6_410_256 - 900]);
  assert.deepEqual(flagged.map(flag => [flag.kind, flag.details.estimatedMicros, flag.details.absorbedMaxMicros]), [['stale_reservation', 900, 12_558]]);
  assert.deepEqual((await reservationsBefore(store, at, 25)).items, []);
});

test('history is read newest first in pages, and a cursor can only ever read the caller’s own lines', async () => {
  const { db, store } = setup();
  for (let i = 0; i < 5; i++) await recordPurchase(store, 'u1', purchase(`cs_${i}`, 50, later(i * 1_000)), later(i * 1_000));
  await recordPurchase(store, 'u2', purchase('cs_theirs', 200), now);
  const first = await readHistory(store, 'u1', 2, null);
  assert.deepEqual(first.entries.map((entry: any) => entry.ref), ['cs_4', 'cs_3']);
  assert.deepEqual(first.entries[0], { kind: 'purchase', at: later(4_000).toISOString(), ref: 'cs_4', lotId: 'cs_4', usdMicros: 6_410_256, hkdCents: 5_000, sourceId: 'cs_4' });
  const second = await readHistory(store, 'u1', 2, first.next);
  assert.deepEqual(second.entries.map((entry: any) => entry.ref), ['cs_2', 'cs_1']);
  const third = await readHistory(store, 'u1', 2, second.next);
  assert.deepEqual([third.entries.map((entry: any) => entry.ref), third.next], [['cs_0'], null]);
  // The partition key always comes from the signed-in user, never from the cursor.
  // Another user's line as a cursor is only a position among the caller's own lines: here, after their oldest.
  assert.deepEqual((await readHistory(store, 'u1', 5, 'h#2026-12-02T04:00:00.000Z#purchase#cs_theirs')).entries.map((entry: any) => entry.ref), ['cs_0']);
  const sent = db.log.at(-1).input;
  assert.deepEqual(sent.ExclusiveStartKey, { pk: 'user#u1', sk: 'h#2026-12-02T04:00:00.000Z#purchase#cs_theirs' });
  assert.deepEqual(sent.ExpressionAttributeValues, { ':pk': 'user#u1', ':prefix': 'h#' });
});

test('a flag that changes no credit is stored for the founder and reported', async () => {
  const { db, store, flagged } = setup();
  const flag = { kind: 'payment_mismatch', ref: 'cs_odd', at: now.toISOString(), details: { sessionId: 'cs_odd', amountTotal: 4_900 } };
  await putFlag(store, 'u1', flag);
  assert.deepEqual(db.item(TABLE, { pk: '#flag', sk: `${now.toISOString()}#payment_mismatch#cs_odd` }), { pk: '#flag', sk: `${now.toISOString()}#payment_mismatch#cs_odd`, userId: 'u1', ...flag });
  assert.deepEqual(flagged, [flag]);
});

test('a failure that is not a lost race is not retried', async () => {
  const { db, store } = setup();
  db.hooks.failNext = Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
  await assert.rejects(recordPurchase(store, 'u1', purchase('cs_a', 50), now), /throttled/);
  assert.equal(db.log.filter((entry: any) => entry.kind === 'Transact').length, 1);
  assert.deepEqual(await loadState(store, 'u1'), EMPTY_STATE);
});

test('a plan that needs more than one transaction can hold is refused whole', async () => {
  const { store } = setup();
  const lots = Array.from({ length: 101 }, (_, i) => ({ lotId: `cs_${i}` }));
  const mutation = { debtMicros: 0, disputes: [], lots, createdLot: null, reserve: null, release: [], history: [], notices: [], flags: [], refund: null, dispute: null };
  // 1 account row and 101 lots: 102 writes. Refused before anything is sent, with an error that says so.
  assert.equal(MAX_TRANSACTION_ITEMS, 100);
  await assert.rejects(mutate(store, 'u1', () => ({ mutation, result: true })), (error: any) => error instanceof CreditTooLargeError && error.writes === 102 && /102 writes; one transaction holds 100/.test(error.message));
  assert.equal(transacts(store.db), 0);
  assert.deepEqual(await loadState(store, 'u1'), EMPTY_STATE);
  // Exactly 100 writes still go through.
  const fits = { ...mutation, lots: Array.from({ length: 99 }, (_, i) => ({ lotId: `cs_${i}`, remainingMicros: 0 })) };
  assert.equal(await mutate(store, 'u1', () => ({ mutation: fits, result: true })), true);
});

test('every row the ledger writes holds ids, amounts and times only', async () => {
  const { db, store } = setup();
  await holdPending(store, 'pi_cs_a', { kind: 'dispute_opened', id: 'dp_0', hkdCents: 5_000 }, now);
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  await recordPurchase(store, 'u1', purchase('cs_b', 50, later(1_000)), later(1_000));
  await reserveCredit(store, 'u1', request({ lotMicros: 7_000_000 }), later(2_000));
  await applyRefund(store, 'u1', { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 }, later(3_000));
  await openDispute(store, 'u1', { disputeId: 'dp_1', lotId: 'cs_b', hkdCents: 5_000 }, later(4_000));
  await putFlag(store, null, { kind: 'payment_mismatch', ref: 'cs_odd', at: now.toISOString(), details: { sessionId: 'cs_odd' } });
  await failRefund(store, 'u1', 're_1', 'failed', later(5_000));
  const [held] = (await loadState(store, 'u1')).reservations;
  await keepKnownCost(store, 'u1', held, { modelId: 'deepseek.v3.2', region: 'ap-northeast-1', inputTokens: 10, outputTokens: 20, costMicros: 30, billedMicros: 60, status: 'ok', latencyMs: 5 });
  const allowed = new Set([
    'pk', 'sk', 'userId', 'version', 'debtMicros', 'disputes', 'due', 'dueAt',
    'lotId', 'paymentIntentId', 'hkdPaidCents', 'rateE4', 'usdMicros', 'remainingMicros', 'refundedCents', 'refundedMicros', 'unrefundedCents', 'expiredMicros',
    'expiredReturnedMicros', 'debtPaidMicros', 'purchasedAt', 'expiresAt',
    'requestId', 'createdAt', 'periodKey', 'allowanceMicros', 'holds', 'totalMicros', 'workload', 'modelId', 'requestBytes', 'maxTokens', 'appVersion',
    'kind', 'at', 'ref', 'hkdCents', 'sourceId', 'takenHkdCents', 'debtHkdCents', 'details',
    'refundId', 'countedCents', 'reusedCents', 'fromLotMicros', 'fromExpiredMicros', 'fromOtherLotsMicros', 'appliedAt', 'failedAt',
    'disputeId', 'status', 'openedAt', 'closedAt', 'id', 'heldAt', 'purgeAt', 'knownCost',
  ]);
  const seen = new Set(db.all(TABLE).flatMap((row: any) => Object.keys(row)));
  assert.deepEqual([...seen].filter(name => !allowed.has(name as string)), []);
  // What is kept of a request that could not be settled: the model, the region, counts, amounts and a status.
  const kept = db.all(TABLE).filter((row: any) => row.knownCost).map((row: any) => Object.keys(row.knownCost).sort());
  assert.deepEqual(kept, [['billedMicros', 'costMicros', 'inputTokens', 'latencyMs', 'modelId', 'outputTokens', 'region', 'status']]);
  // Only rows waiting for a lot ever expire by themselves: no money row carries the table's TTL attribute.
  assert.deepEqual(db.all(TABLE).filter((row: any) => row.purgeAt !== undefined).map((row: any) => row.sk), ['pending#dispute_opened#dp_0']);
});

test('a refund that fails after it was applied is recorded once: one notice, one flag, the record marked, and no credit back', async () => {
  const { db, store, flagged } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  assert.equal(await failRefund(store, 'u1', 're_1', 'failed', later(500)), false, 'a refund that was never applied needs nothing');
  await applyRefund(store, 'u1', { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000 }, later(1_000));
  const before = (await loadState(store, 'u1')).lots[0].remainingMicros;
  const at = later(60_000);
  // Stripe reports the failure under two event types, at the same moment.
  assert.deepEqual((await Promise.all([failRefund(store, 'u1', 're_1', 'failed', at), failRefund(store, 'u1', 're_1', 'failed', at)])).sort(), [false, true]);
  assert.equal(await failRefund(store, 'u1', 're_1', 'canceled', later(120_000)), false);
  assert.equal((await loadState(store, 'u1')).lots[0].remainingMicros, before);
  assert.deepEqual((await readRefund(store, 'u1', 're_1')).failedAt, at.toISOString());
  assert.deepEqual((await readNotices(store, 'u1', 10)).map((notice: any) => [notice.kind, notice.ref, notice.hkdCents]), [['refund_failed', 're_1', 2_000], ['refund', 're_1', 2_000]]);
  assert.deepEqual(flagged.map(flag => [flag.kind, flag.ref]), [['refund_reversed', 're_1']]);
  assert.equal(rowsOf(db, '', '#flag').length, 1);
  // The write that marks the record refuses a record that is marked already, whatever the planner was told.
  const mark = db.log.filter((entry: any) => entry.kind === 'Transact').flatMap((entry: any) => entry.input.TransactItems).filter((item: any) => item.Put?.Item.failedAt);
  assert.ok(mark.length >= 1);
  for (const item of mark) assert.equal(item.Put.ConditionExpression, 'attribute_exists(pk) AND attribute_not_exists(failedAt)');
});

test('the amount of a failed refund is noted on its lot in the same write that marks it, once, and a refund issued again is then stored as taking nothing', async () => {
  const { db, store } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  await applyRefund(store, 'u1', { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000 }, later(1_000));
  const at = later(60_000);
  // Reported twice at the same moment, and again later: noted once.
  await Promise.all([failRefund(store, 'u1', 're_1', 'failed', at), failRefund(store, 'u1', 're_1', 'canceled', at)]);
  await failRefund(store, 'u1', 're_1', 'failed', later(120_000));
  let [lot] = (await loadState(store, 'u1')).lots;
  assert.deepEqual([lot.remainingMicros, lot.refundedCents, lot.unrefundedCents], [3_846_154, 2_000, 2_000]);
  // One transaction carries the lot, the notice, the flag and the mark, behind the account version.
  const marking = db.log.filter((entry: any) => entry.kind === 'Transact').map((entry: any) => entry.input.TransactItems).filter((items: any[]) => items.some(item => item.Put?.Item.failedAt)).at(-1);
  assert.deepEqual(marking.map((item: any) => item.Put.Item.sk.split('#').slice(0, 2).join('#')), ['a#acct', 'a#lot', 'n#2026-12-02T04:01:00.000Z', '2026-12-02T04:01:00.000Z#refund_reversed', 'r#re_1']);
  assert.equal(await applyRefund(store, 'u1', { refundId: 're_2', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000 }, later(180_000)), true);
  [lot] = (await loadState(store, 'u1')).lots;
  assert.deepEqual([lot.remainingMicros, lot.refundedCents, lot.unrefundedCents], [3_846_154, 2_000, 0]);
  assert.deepEqual(await readRefund(store, 'u1', 're_2'), {
    refundId: 're_2', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000, usdMicros: 0, fromLotMicros: 0, fromExpiredMicros: 0, fromOtherLotsMicros: 0, debtMicros: 0,
    appliedAt: later(180_000).toISOString(), countedCents: 2_000, reusedCents: 2_000,
  });
  // The same refund again is applied once.
  assert.equal(await applyRefund(store, 'u1', { refundId: 're_2', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000 }, later(240_000)), false);
  assert.equal((await loadState(store, 'u1')).lots[0].remainingMicros, 3_846_154);
});

test('rows written before the removed-but-not-refunded amount was kept read as none noted, and a refund record without its counted cents stands for its whole amount', async () => {
  const { db, store } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  await applyRefund(store, 'u1', { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000 }, later(1_000));
  const strip = (sk: string, ...fields: string[]) => {
    const row = db.item(TABLE, { pk: 'user#u1', sk });
    for (const field of fields) delete row[field];
    db.seed(TABLE, row);
  };
  strip('a#lot#cs_a', 'unrefundedCents');
  strip('r#re_1', 'countedCents', 'reusedCents');
  assert.equal((await loadState(store, 'u1')).lots[0].unrefundedCents, 0);
  assert.deepEqual([(await readRefund(store, 'u1', 're_1')).countedCents, (await readRefund(store, 'u1', 're_1')).reusedCents], [2_000, 0]);
  await failRefund(store, 'u1', 're_1', 'failed', later(2_000));
  assert.equal((await loadState(store, 'u1')).lots[0].unrefundedCents, 2_000);
});

// ---- The real cost of a request that could not be settled is kept with its hold (review M-n) ----

test('the real cost is written onto the hold that exists, without touching the account row, and is read back with the hold', async () => {
  const { db, store } = setup();
  const KNOWN = { modelId: 'deepseek.v3.2', region: 'ap-northeast-1', inputTokens: 1_234, outputTokens: 567, costMicros: 20_500, billedMicros: 41_000, status: 'ok', latencyMs: 812 };
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  const reserved = await reserveCredit(store, 'u1', request(), later(1_000));
  const before = db.item(TABLE, { pk: 'user#u1', sk: 'a#res#r1' });
  const version = (await loadState(store, 'u1')).version;
  assert.equal(await keepKnownCost(store, 'u1', reserved.reservation, KNOWN), true);
  assert.deepEqual(db.item(TABLE, { pk: 'user#u1', sk: 'a#res#r1' }), { ...before, knownCost: KNOWN });
  const state = await loadState(store, 'u1');
  assert.deepEqual(state.reservations, [{ ...reserved.reservation, knownCost: KNOWN }]);
  assert.equal(state.version, version);
  // One plain write that requires the hold to exist; no transaction.
  const last = db.log.at(-1 - db.log.slice().reverse().findIndex((entry: any) => entry.kind === 'Put'));
  assert.deepEqual([last.kind, last.input.ConditionExpression], ['Put', 'attribute_exists(pk)']);
  // The hold is still found by the sweep's index, and still holds its credit.
  assert.deepEqual((await reservationsBefore(store, later(2_000), 10, null)).items, [{ userId: 'u1', id: 'r1' }]);
  assert.equal(spendableMicros(state, later(2_000)), 6_410_256 - 100_000);
  // A hold without a kept cost reads without the field.
  await reserveCredit(store, 'u1', request({ requestId: 'r2' }), later(3_000));
  assert.ok(!('knownCost' in (await loadState(store, 'u1')).reservations.find((r: any) => r.requestId === 'r2')));
});

test('keeping the real cost never brings back a hold that is gone, and a database fault is reported to the caller', async () => {
  const { db, store } = setup();
  const KNOWN = { modelId: 'm', region: 'r', inputTokens: 1, outputTokens: 2, costMicros: 3, billedMicros: 6, status: 'ok', latencyMs: 4 };
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  const reserved = await reserveCredit(store, 'u1', request(), later(1_000));
  db.hooks.failNext = new Error('Synthetic database failure');
  await assert.rejects(keepKnownCost(store, 'u1', reserved.reservation, KNOWN), /Synthetic/);
  assert.ok(!('knownCost' in db.item(TABLE, { pk: 'user#u1', sk: 'a#res#r1' })));
  // The settlement landed after all: the hold is gone and stays gone.
  await settleCredit(store, 'u1', 'r1', 6, later(2_000), noExtra);
  assert.equal(await keepKnownCost(store, 'u1', reserved.reservation, KNOWN), false);
  assert.deepEqual(rowsOf(db, 'a#res#'), []);
  assert.deepEqual((await loadState(store, 'u1')).reservations, []);
});

// ---- Which cancelled writes are tried again (review M-a) ----

const cancelled = (...codes: (string | null)[]) => Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', CancellationReasons: codes.map(Code => (Code === null ? {} : { Code })) });

test('a lost race is tried again from a fresh read: the account version check failed, or DynamoDB reports a conflict between transactions', async () => {
  const { db, store, rejected } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  // Another writer changes the account between this writer's read and its write.
  behindThePlan(db, () => db.seed(TABLE, { ...db.item(TABLE, { pk: 'user#u1', sk: 'a#acct' }), version: 7 }));
  let before = transacts(db);
  assert.equal((await reserveCredit(store, 'u1', request(), now)).ok, true);
  assert.equal(transacts(db) - before, 2);
  assert.equal((await loadState(store, 'u1')).version, 8);
  // A conflict with a transaction running at the same moment, on any row of the write.
  db.hooks.failNext = cancelled('None', 'TransactionConflict');
  before = transacts(db);
  await releaseCredit(store, 'u1', 'r1', later(1_000));
  assert.equal(transacts(db) - before, 2);
  assert.equal((await loadState(store, 'u1')).reservations.length, 0);
  assert.deepEqual(rejected, []);
});

test('a write cancelled for any other reason is an error at once: not tried again, not reported as busy, and logged as kinds and codes only', async () => {
  // A purchase writes four rows: the account, the lot, the payment pointer and the ledger line.
  for (const [codes, expected] of [
    [['None', 'ThrottlingError', 'None', 'None'], [{ index: 1, op: 'Put', table: TABLE, code: 'ThrottlingError', extra: false }]],
    [['ProvisionedThroughputExceeded', 'None', 'None', 'None'], [{ index: 0, op: 'Put', table: TABLE, code: 'ProvisionedThroughputExceeded', extra: false }]],
    [['None', 'ValidationError', 'None', 'None'], [{ index: 1, op: 'Put', table: TABLE, code: 'ValidationError', extra: false }]],
    [['None', 'ConditionalCheckFailed', 'None', 'None'], [{ index: 1, op: 'Put', table: TABLE, code: 'ConditionalCheckFailed', extra: false }]],
  ] as const) {
    const { db, store, rejected } = setup();
    db.hooks.failNext = cancelled(...codes);
    await assert.rejects(recordPurchase(store, 'u1', purchase('cs_a', 50), now), (error: any) => error instanceof CreditWriteRejectedError && error.name === 'CreditWriteRejectedError' && error.message === 'credit_write_rejected' && !(error instanceof CreditBusyError), codes.join());
    assert.equal(transacts(db), 1, codes.join());
    assert.deepEqual(rejected, [expected]);
    assert.deepEqual(await loadState(store, 'u1'), EMPTY_STATE);
    // Nothing about the user or the money is in what is logged.
    assert.ok(!/u1|cs_a|pi_|5000|6410256/.test(JSON.stringify(rejected)));
  }
  // DynamoDB gave no reasons: nothing shows a lost race, so it is not tried again, and every write is named.
  const { db, store, rejected } = setup();
  db.hooks.failNext = Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException' });
  await assert.rejects(recordPurchase(store, 'u1', purchase('cs_a', 50), now), CreditWriteRejectedError);
  assert.equal(transacts(db), 1);
  assert.deepEqual(rejected[0].map((item: any) => item.code), ['Unknown', 'Unknown', 'Unknown', 'Unknown']);
  db.hooks.failNext = cancelled(null, null, null, null);
  await assert.rejects(recordPurchase(store, 'u1', purchase('cs_a', 50), now), CreditWriteRejectedError);
});

test('busy means only that the race kept being lost: after 24 attempts the change is given up, unwritten', async () => {
  const { db, store, rejected } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  let version = 1;
  db.hooks.beforeWrite = (kind: string) => { if (kind === 'Transact') db.seed(TABLE, { ...db.item(TABLE, { pk: 'user#u1', sk: 'a#acct' }), version: ++version }); };
  const before = transacts(db);
  await assert.rejects(reserveCredit(store, 'u1', request(), now), (error: any) => error instanceof CreditBusyError && error.message === 'credit_busy');
  db.hooks.beforeWrite = null;
  assert.equal(transacts(db) - before, 24);
  assert.deepEqual([(await loadState(store, 'u1')).reservations, rejected], [[], []]);
});

test('an event is held for its lot only when the lot is really absent; any other cancelled write is an error, so Stripe sends the event again', async () => {
  const { db, store } = setup();
  const pending = { kind: 'refund', id: 're_1', hkdCents: 5_000 };
  db.hooks.failNext = cancelled('TransactionConflict', 'None');
  await assert.rejects(holdPending(store, 'pi_cs_a', pending, now), { name: 'TransactionCanceledException' });
  db.hooks.failNext = cancelled('None', 'ThrottlingError');
  await assert.rejects(holdPending(store, 'pi_cs_a', pending, now), { name: 'TransactionCanceledException' });
  assert.deepEqual(db.all(TABLE), []);
  assert.equal(await holdPending(store, 'pi_cs_a', pending, now), true);
});

// ---- Each row's own condition, when the account version check passes (review M-h) ----
// Each test changes a row behind the plan without touching the account version, as a stale read or a write
// outside the ledger code would. The account check then passes, and only the row's own condition can refuse.

const refused = (index: number, op: string) => (error: any) =>
  error instanceof CreditWriteRejectedError && JSON.stringify(error.items) === JSON.stringify([{ index, op, table: TABLE, code: 'ConditionalCheckFailed', extra: false }]);

test('the first write for a user requires that the account row is new: an account that appeared meanwhile is read again, never overwritten', async () => {
  const { db, store } = setup();
  // The user has no rows when the plan is made. Before the write, an account with a debt appears.
  behindThePlan(db, () => db.seed(TABLE, { pk: 'user#u1', sk: 'a#acct', userId: 'u1', version: 5, debtMicros: 1_000_000, disputes: [] }));
  assert.equal(await recordPurchase(store, 'u1', purchase('cs_a', 50), now), true);
  assert.equal(transacts(db), 2);
  const state = await loadState(store, 'u1');
  // The purchase was planned again on the real account: the debt was paid from it, not wiped.
  assert.deepEqual([state.version, state.debtMicros, state.lots[0].remainingMicros, state.lots[0].debtPaidMicros], [6, 0, 5_410_256, 1_000_000]);
  assert.equal(mutationItems(TABLE, 'u1', 0, { debtMicros: 0, disputes: [], lots: [], createdLot: null, reserve: null, release: [], history: [], notices: [], flags: [], refund: null, refundFailed: null, dispute: null })[0].Put.ConditionExpression, 'attribute_not_exists(pk)');
});

test('a new lot requires that no lot row with its id exists', async () => {
  const { db, store } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  const existing = { pk: 'user#u1', sk: 'a#lot#cs_b', userId: 'u1', lotId: 'cs_b', remainingMicros: 77 };
  behindThePlan(db, () => db.seed(TABLE, existing));
  await assert.rejects(recordPurchase(store, 'u1', purchase('cs_b', 100), later(1_000)), refused(1, 'Put'));
  assert.equal(transacts(db), 2);
  assert.deepEqual(db.item(TABLE, { pk: 'user#u1', sk: 'a#lot#cs_b' }), existing, 'the row that was there is not overwritten');
  assert.deepEqual([db.item(TABLE, { pk: 'user#u1', sk: 'a#acct' }).version, rowsOf(db, 'h#').length], [1, 1]);
});

test('a refund requires that no record of it exists: a record a stale read missed stops the second deduction', async () => {
  const { db, store } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  behindThePlan(db, () => db.seed(TABLE, { pk: 'user#u1', sk: 'r#re_1', userId: 'u1', refundId: 're_1', kind: 'refund' }));
  const before = transacts(db);
  await assert.rejects(applyRefund(store, 'u1', { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000 }, later(1_000)), (error: any) => error instanceof CreditWriteRejectedError && error.items.length === 1 && error.items[0].op === 'Put' && error.items[0].code === 'ConditionalCheckFailed' && error.items[0].extra === false);
  assert.equal(transacts(db) - before, 1);
  const state = await loadState(store, 'u1');
  assert.deepEqual([state.lots[0].remainingMicros, state.lots[0].refundedCents, state.version], [6_410_256, 0, 1]);
  // The next delivery reads the record and deducts nothing.
  assert.equal(await applyRefund(store, 'u1', { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000 }, later(2_000)), false);
  assert.equal((await loadState(store, 'u1')).lots[0].remainingMicros, 6_410_256);
});

test('a hold requires that no hold row for the request exists', async () => {
  const { db, store } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  const existing = { pk: 'user#u1', sk: 'a#res#r1', userId: 'u1', requestId: 'r1', createdAt: now.toISOString(), periodKey: 'm', allowanceMicros: 0, holds: [{ lotId: 'cs_a', micros: 9 }], totalMicros: 9, workload: 'chat', modelId: 'm', requestBytes: 1, maxTokens: 1, appVersion: null };
  behindThePlan(db, () => db.seed(TABLE, existing));
  await assert.rejects(reserveCredit(store, 'u1', request(), later(1_000)), refused(1, 'Put'));
  assert.deepEqual(db.item(TABLE, { pk: 'user#u1', sk: 'a#res#r1' }), existing, 'the hold that was there is not replaced');
});

test('releasing a hold requires that its row is still there: a hold that vanished is never settled into a debit', async () => {
  const { db, store } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  await reserveCredit(store, 'u1', request({ lotMicros: 500_000 }), now);
  behindThePlan(db, () => { db.delete({ TableName: TABLE, Key: { pk: 'user#u1', sk: 'a#res#r1' } }); });
  // Writes: the account, the debited lot, then the removal of the hold.
  await assert.rejects(settleCredit(store, 'u1', 'r1', 200_000, later(1_000), noExtra), refused(2, 'Delete'));
  assert.equal((await loadState(store, 'u1')).lots[0].remainingMicros, 6_410_256, 'nothing was debited for a hold that no longer exists');
  // The same for a plain release.
  await reserveCredit(store, 'u1', request({ requestId: 'r2', lotMicros: 500_000 }), later(2_000));
  behindThePlan(db, () => { db.delete({ TableName: TABLE, Key: { pk: 'user#u1', sk: 'a#res#r2' } }); });
  await assert.rejects(releaseCredit(store, 'u1', 'r2', later(3_000)), refused(1, 'Delete'));
});

// ---- A failed refund that was never applied (review I4) ----

test('a refund recorded as failed is not applied by a later succeeded report; the founder is flagged once, and the first failure record is kept', async () => {
  const { db, store, flagged } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  await markRefundFailed(store, 'pi_cs_a', 're_1', 'failed', later(1_000));
  await markRefundFailed(store, 'pi_cs_a', 're_1', 'canceled', later(2_000));
  assert.deepEqual(db.item(TABLE, { pk: 'pi#pi_cs_a', sk: 'failed#re_1' }), { pk: 'pi#pi_cs_a', sk: 'failed#re_1', refundId: 're_1', status: 'failed', failedAt: later(1_000).toISOString() });
  const refund = { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 };
  assert.equal(await applyRefund(store, 'u1', refund, later(3_000)), false);
  assert.equal(await applyRefund(store, 'u1', refund, later(4_000)), false);
  // Recording the failure again does not wipe the note that the founder was told.
  await markRefundFailed(store, 'pi_cs_a', 're_1', 'failed', later(5_000));
  assert.equal(await applyRefund(store, 'u1', refund, later(6_000)), false);
  const state = await loadState(store, 'u1');
  assert.deepEqual([state.lots[0].remainingMicros, state.lots[0].refundedCents, state.debtMicros], [6_410_256, 0, 0]);
  assert.deepEqual([rowsOf(db, 'r#'), rowsOf(db, 'n#')], [[], []]);
  assert.deepEqual(flagged, [{ kind: 'refund_not_applied', ref: 're_1', at: later(3_000).toISOString(), details: { refundId: 're_1', lotId: 'cs_a', status: 'failed', hkdCents: 5_000 } }]);
  assert.equal(db.item(TABLE, { pk: 'pi#pi_cs_a', sk: 'failed#re_1' }).skippedAt, later(3_000).toISOString());
  // A lost dispute is not a refund: a failed refund with the same id does not stop its deduction.
  await markRefundFailed(store, 'pi_cs_a', 'dp_1', 'failed', later(7_000));
  assert.equal(await applyRefund(store, 'u1', { refundId: 'dp_1', kind: 'dispute_lost', lotId: 'cs_a', hkdCents: 1_000 }, later(8_000)), true);
});

test('a deduction is written only if no failure is recorded for the refund at that moment: the check is part of the same transaction', async () => {
  const { db, store } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  behindThePlan(db, () => db.seed(TABLE, { pk: 'pi#pi_cs_a', sk: 'failed#re_1', refundId: 're_1', status: 'failed', failedAt: later(500).toISOString() }));
  const refund = { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 5_000 };
  await assert.rejects(applyRefund(store, 'u1', refund, later(1_000)), (error: any) => error instanceof CreditWriteRejectedError && error.extraOnly && error.items[0].op === 'ConditionCheck');
  assert.equal((await loadState(store, 'u1')).lots[0].remainingMicros, 6_410_256);
  const check = db.log.filter((entry: any) => entry.kind === 'Transact').at(-1).input.TransactItems.at(-1);
  assert.deepEqual(check, { ConditionCheck: { TableName: TABLE, Key: { pk: 'pi#pi_cs_a', sk: 'failed#re_1' }, ConditionExpression: 'attribute_not_exists(pk)' } });
  assert.equal(await applyRefund(store, 'u1', refund, later(2_000)), false);
  assert.equal((await loadState(store, 'u1')).lots[0].remainingMicros, 6_410_256);
});

// ---- The size of one transaction (review M-i) ----

test('expiry writes one lot per transaction, so any number of expired lots fits', async () => {
  const { db, store } = setup();
  for (let i = 0; i < 60; i++) await recordPurchase(store, 'u1', purchase(`cs_${String(i).padStart(2, '0')}`, 50, later(i * 1_000)), later(i * 1_000));
  await recordPurchase(store, 'u1', purchase('cs_live', 50, later(200 * DAY)), later(200 * DAY));
  const at = new Date('2027-12-03T00:00:00.000Z');
  const before = transacts(db);
  assert.equal(await expireLots(store, 'u1', at), 60);
  const sent = db.log.filter((entry: any) => entry.kind === 'Transact').slice(before);
  assert.equal(sent.length, 60);
  // The account, the lot, its ledger line and its notice.
  assert.deepEqual([...new Set(sent.map((entry: any) => entry.input.TransactItems.length))], [4]);
  const state = await loadState(store, 'u1');
  assert.deepEqual([state.lots.filter((lot: any) => lot.remainingMicros === 0 && lot.expiredMicros === 6_410_256).length, state.lots.find((lot: any) => lot.lotId === 'cs_live').remainingMicros], [60, 6_410_256]);
  assert.equal(rowsOf(db, 'h#').filter((entry: any) => entry.kind === 'expiry').length, 60);
  assert.equal(rowsOf(db, 'n#').length, 60);
  assert.equal(await expireLots(store, 'u1', at), 0);
  // A failure part of the way leaves the lots already zeroed as they are.
  const other = setup();
  for (let i = 0; i < 3; i++) await recordPurchase(other.store, 'u1', purchase(`cs_${i}`, 50, later(i * 1_000)), later(i * 1_000));
  let writes = 0;
  other.db.hooks.beforeWrite = (kind: string) => { if (kind === 'Transact' && ++writes === 2) throw new Error('Synthetic database failure'); };
  await assert.rejects(expireLots(other.store, 'u1', at), /Synthetic/);
  other.db.hooks.beforeWrite = null;
  assert.deepEqual((await loadState(other.store, 'u1')).lots.map((lot: any) => lot.remainingMicros), [0, 6_410_256, 6_410_256]);
  assert.equal(await expireLots(other.store, 'u1', at), 2);
});

test('a refund that would take credit from more lots than one transaction can write is refused whole, with an error that names the size', async () => {
  const { db, store } = setup();
  await recordPurchase(store, 'u1', purchase('cs_spent', 50), now);
  for (let i = 0; i < 60; i++) await recordPurchase(store, 'u1', purchase(`cs_${String(i).padStart(2, '0')}`, 50, later((i + 1) * 1_000)), later((i + 1) * 1_000));
  // The refunded lot is spent, and every other lot has US$0.10 left: the refund would need 60 of them.
  for (const row of rowsOf(db, 'a#lot#')) db.seed(TABLE, { ...row, remainingMicros: row.lotId === 'cs_spent' ? 0 : 100_000 });
  const before = [transacts(db), JSON.stringify(db.all(TABLE))];
  // 1 account + 61 lots + 62 ledger lines + 1 notice + 1 flag + 1 record + 1 check = 128.
  await assert.rejects(applyRefund(store, 'u1', { refundId: 're_big', kind: 'refund', lotId: 'cs_spent', hkdCents: 5_000 }, later(100_000)), (error: any) => error instanceof CreditTooLargeError && error.writes === 128);
  assert.deepEqual([transacts(db), JSON.stringify(db.all(TABLE))], before, 'nothing was sent and nothing changed');
});

// ---- A stale hold whose usage row exists already (review, unconfirmed concern) ----

test('a stale hold whose request already has a usage row is released without a second row and without a charge, and flagged', async () => {
  const { db, store, flagged } = setup();
  await recordPurchase(store, 'u1', purchase('cs_a', 50), now);
  await reserveCredit(store, 'u1', request({ lotMicros: 500_000 }), now);
  const existing = { userId: 'u1', sk: 'r1', billedMicros: 123 };
  db.seed('usage', existing);
  const estimate = (reservation: any) => ({
    billedMicros: 900, absorbedMaxMicros: 12_558,
    extra: (split: any) => [{ Put: { TableName: 'usage', Item: { userId: 'u1', sk: reservation.requestId, estimated: true, topupMicros: split.topupMicros }, ConditionExpression: 'attribute_not_exists(sk)' } }],
  });
  const at = later(STALE_RESERVATION_MS);
  assert.equal(await sweepReservation(store, 'u1', 'r1', at, estimate), 'released');
  const state = await loadState(store, 'u1');
  assert.deepEqual([state.reservations, state.lots[0].remainingMicros, state.debtMicros], [[], 6_410_256, 0]);
  assert.deepEqual(db.all('usage'), [existing]);
  assert.deepEqual(flagged, [{ kind: 'hold_already_recorded', ref: 'r1', at: at.toISOString(), details: { requestId: 'r1', heldMicros: 500_000, createdAt: now.toISOString() } }]);
  assert.deepEqual((await reservationsBefore(store, at, 25)).items, [], 'the hold has left the index, so its lot can expire');
  assert.equal(await sweepReservation(store, 'u1', 'r1', at, estimate), null);
  assert.equal(flagged.length, 1);
  // Any other refusal is not taken for "already recorded": the hold stays and the error surfaces.
  await reserveCredit(store, 'u1', request({ requestId: 'r2', lotMicros: 500_000 }), now);
  db.hooks.failNext = cancelled('None', 'ConditionalCheckFailed', 'None', 'None', 'ConditionalCheckFailed');
  await assert.rejects(sweepReservation(store, 'u1', 'r2', at, estimate), CreditWriteRejectedError);
  db.hooks.failNext = new Error('Synthetic database failure');
  await assert.rejects(sweepReservation(store, 'u1', 'r2', at, estimate), /Synthetic/);
  assert.equal((await loadState(store, 'u1')).reservations.length, 1);
});

// ---- Reading the due index in pages (review M-k) ----

test('the due index is read in pages, each from where the last ended, so rows that stay in it do not hide the rows after them', async () => {
  const { store } = setup();
  for (let i = 0; i < 5; i++) await recordPurchase(store, `u${i}`, purchase(`cs_${i}`, 50, later(i * 1_000)), later(i * 1_000));
  const at = new Date('2027-12-03T00:00:00.000Z');
  const first = await expiredLots(store, at, 2);
  assert.deepEqual(first.items.map((lot: any) => lot.id), ['cs_0', 'cs_1']);
  const second = await expiredLots(store, at, 2, first.next);
  assert.deepEqual(second.items.map((lot: any) => lot.id), ['cs_2', 'cs_3']);
  const third = await expiredLots(store, at, 2, second.next);
  assert.deepEqual([third.items.map((lot: any) => lot.id), third.next], [['cs_4'], null]);
});
