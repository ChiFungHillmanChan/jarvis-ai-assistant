import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTs } from '../../test-support/load-ts.cjs';
import { createFakeDynamo } from '../../test-support/fake-dynamo.cjs';

const {
  CreditBusyError, DUE_INDEX, PENDING_TTL_DAYS, applyRefund, clearPending, closeDispute, expireLots, expiredLots, failRefund, findLot, holdPending,
  loadState, mutate, openDispute, pendingFor, putFlag, readHistory, readNotices, readRefund, recordPurchase, releaseCredit, reservationsBefore,
  reserveCredit, settleCredit, sweepReservation,
} = loadTs('lambda/ai-proxy/credit-store.ts');
const { EMPTY_STATE, STALE_RESERVATION_MS, spendableMicros } = loadTs('lambda/ai-proxy/credits.ts');

const TABLE = 'credits';
const now = new Date('2026-12-02T04:00:00.000Z');
const later = (ms: number) => new Date(now.getTime() + ms);
const DAY = 86_400_000;

function setup() {
  const db = createFakeDynamo({ [TABLE]: { key: ['pk', 'sk'], indexes: { [DUE_INDEX]: ['due', 'dueAt'] } }, usage: { key: ['userId', 'sk'] } });
  const flagged: any[] = [];
  const store = { db, table: TABLE, onFlags: (flags: any[]) => flagged.push(...flags), sleep: async () => {} };
  return { db, store, flagged };
}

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
    usdMicros: 6_410_256, remainingMicros: 6_410_256, refundedCents: 0, refundedMicros: 0, expiredMicros: 0, expiredReturnedMicros: 0, debtPaidMicros: 0,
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
  db.seed('usage', { userId: 'u1', sk: 'row' });
  await assert.rejects(settleCredit(store, 'u1', 'r1', 200_000, now, usage), CreditBusyError);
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
  assert.deepEqual(await readRefund(store, 'u1', 're_1'), { refundId: 're_1', kind: 'refund', lotId: 'cs_a', hkdCents: 2_000, usdMicros: 2_564_102, fromLotMicros: 2_564_102, fromExpiredMicros: 0, fromOtherLotsMicros: 0, debtMicros: 0, appliedAt: later(1_000).toISOString() });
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
  assert.deepEqual(await expiredLots(store, justBefore, 25), []);
  assert.deepEqual(await expiredLots(store, at, 25), [{ userId: 'u1', id: 'cs_old' }]);
  assert.equal(await expireLots(store, 'u1', at), true);
  assert.equal(await expireLots(store, 'u1', at), false);
  const row = db.item(TABLE, { pk: 'user#u1', sk: 'a#lot#cs_old' });
  assert.deepEqual([row.remainingMicros, row.expiredMicros, row.due, row.dueAt], [0, 6_410_256, undefined, undefined]);
  assert.deepEqual(await expiredLots(store, at, 25), []);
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
  assert.deepEqual(await reservationsBefore(store, new Date(early.getTime() - STALE_RESERVATION_MS), 25), []);
  assert.equal(await sweepReservation(store, 'u1', 'r1', early, estimate), null);
  const at = later(STALE_RESERVATION_MS);
  assert.deepEqual(await reservationsBefore(store, new Date(at.getTime() - STALE_RESERVATION_MS), 25), [{ userId: 'u1', id: 'r1' }]);
  assert.deepEqual(await sweepReservation(store, 'u1', 'r1', at, estimate), { allowanceMicros: 0, topupMicros: 900, unfundedMicros: 0, debtMicros: 0, lots: [{ lotId: 'cs_a', micros: 900 }] });
  assert.equal(await sweepReservation(store, 'u1', 'r1', at, estimate), null);
  assert.deepEqual(db.item('usage', { userId: 'u1', sk: 'r1' }), { userId: 'u1', sk: 'r1', estimated: true, topupMicros: 900 });
  const state = await loadState(store, 'u1');
  assert.deepEqual([state.reservations.length, state.lots[0].remainingMicros], [0, 6_410_256 - 900]);
  assert.deepEqual(flagged.map(flag => [flag.kind, flag.details.estimatedMicros, flag.details.absorbedMaxMicros]), [['stale_reservation', 900, 12_558]]);
  assert.deepEqual(await reservationsBefore(store, at, 25), []);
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
  await assert.rejects(mutate(store, 'u1', () => ({ mutation, result: true })), /exceeds one transaction/);
  assert.deepEqual(await loadState(store, 'u1'), EMPTY_STATE);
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
  const allowed = new Set([
    'pk', 'sk', 'userId', 'version', 'debtMicros', 'disputes', 'due', 'dueAt',
    'lotId', 'paymentIntentId', 'hkdPaidCents', 'rateE4', 'usdMicros', 'remainingMicros', 'refundedCents', 'refundedMicros', 'expiredMicros',
    'expiredReturnedMicros', 'debtPaidMicros', 'purchasedAt', 'expiresAt',
    'requestId', 'createdAt', 'periodKey', 'allowanceMicros', 'holds', 'totalMicros', 'workload', 'modelId', 'requestBytes', 'maxTokens', 'appVersion',
    'kind', 'at', 'ref', 'hkdCents', 'sourceId', 'takenHkdCents', 'debtHkdCents', 'details',
    'refundId', 'fromLotMicros', 'fromExpiredMicros', 'fromOtherLotsMicros', 'appliedAt', 'failedAt',
    'disputeId', 'status', 'openedAt', 'closedAt', 'id', 'heldAt', 'purgeAt',
  ]);
  const seen = new Set(db.all(TABLE).flatMap((row: any) => Object.keys(row)));
  assert.deepEqual([...seen].filter(name => !allowed.has(name as string)), []);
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
