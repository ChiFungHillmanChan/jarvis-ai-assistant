import {
  planDisputeClosed, planDisputeOpened, planExpiry, planPurchase, planRefund, planRefundFailed, planRefundSkipped, planRelease, planReleaseRecorded,
  planReserve, planSettle, planSweep,
} from './credits';
import type {
  CreditState, Deduction, DisputeEvent, DisputeRecord, DisputeStatus, Flag, HistoryEntry, KnownCost, Lot, Mutation, Notice, Purchase,
  RefundRecord, Reservation, ReserveRequest, Split,
} from './credits';

/**
 * The credit ledger table. credits.ts decides what changes; this file reads a user's state, writes a Mutation in
 * one DynamoDB transaction, and retries from a fresh read when another writer got there first.
 *
 * Rows (pk, sk):
 *   user#<userId>  a#acct              version, debtMicros, disputes
 *   user#<userId>  a#lot#<sessionId>   one purchase of credit
 *   user#<userId>  a#res#<requestId>   credit held for a request in flight
 *   user#<userId>  h#<time>#<kind>#<ref>   ledger line
 *   user#<userId>  n#<time>#<kind>#<ref>   notice for the user
 *   user#<userId>  r#<refundId>        a refund (or lost dispute) already applied
 *   user#<userId>  d#<disputeId>       a dispute
 *   pi#<paymentIntentId>  lot          which user and lot a payment belongs to
 *   pi#<paymentIntentId>  pending#<kind>#<id>   a refund or dispute that arrived before its lot
 *   pi#<paymentIntentId>  failed#<refundId>     a refund Stripe reported as failed or cancelled
 *   #flag  <time>#<kind>#<ref>         something the founder must look at
 *
 * Every write for a user checks and raises the account version, so two writers never both apply a plan made
 * from the same state. The `a#` rows are everything a plan reads, and one consistent query returns them.
 * No row holds a prompt, a reply or any other content: ids, amounts and times only.
 */

type Row = Record<string, any>;
export type TransactItem = { Put?: Row; Update?: Row; Delete?: Row; ConditionCheck?: Row };

/** The four DynamoDB calls the ledger makes, taking plain inputs so tests can pass an in-memory table. */
export interface Db {
  get(input: Row): Promise<{ Item?: Row }>;
  query(input: Row): Promise<{ Items?: Row[]; LastEvaluatedKey?: Row }>;
  put(input: Row): Promise<unknown>;
  delete(input: Row): Promise<unknown>;
  transact(input: { TransactItems: TransactItem[] }): Promise<unknown>;
}

export interface CreditStore {
  db: Db;
  table: string;
  /** Called after a write that raised flags, with ids and amounts only. */
  onFlags?: (flags: Flag[]) => void;
  /** Called when DynamoDB refused a write for a reason that is not a lost race. No ids, amounts or content. */
  onRejected?: (items: RejectedItem[]) => void;
  /** Waits between attempts; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
}

export const DUE_INDEX = 'due-index';
/** A refund or dispute held for a payment JARVIS has no lot for is dropped after this long: Stripe retries an event for 3 days. */
export const PENDING_TTL_DAYS = 30;
/** Eight requests may run at once for a user, and each writes twice. */
const MAX_ATTEMPTS = 24;
const FLAG_PK = '#flag';
const ACCOUNT_SK = 'a#acct';

export const userPk = (userId: string): string => `user#${userId}`;
const paymentPk = (paymentIntentId: string): string => `pi#${paymentIntentId}`;
const lotSk = (lotId: string): string => `a#lot#${lotId}`;
const reservationSk = (requestId: string): string => `a#res#${requestId}`;

/** Too many writers kept changing the user's rows first. The change was not made; trying again later may work. */
export class CreditBusyError extends Error {
  constructor() { super('credit_busy'); this.name = 'CreditBusyError'; }
}

/** One write of a refused transaction: its place, what it was, and DynamoDB's reason code. */
export interface RejectedItem { index: number; op: string; table: string; code: string; extra: boolean }

/**
 * DynamoDB refused a change for a reason that trying again from a fresh read would not cure: a condition other
 * than the account version failed, or the write was throttled or invalid. Nothing was written.
 */
export class CreditWriteRejectedError extends Error {
  readonly items: RejectedItem[];
  constructor(items: RejectedItem[]) {
    super('credit_write_rejected');
    this.name = 'CreditWriteRejectedError';
    this.items = items;
  }
  /** True when every refused write is one the caller added, refused by its own condition. */
  get extraOnly(): boolean {
    return this.items.length > 0 && this.items.every(item => item.extra && item.code === 'ConditionalCheckFailed');
  }
}

/** DynamoDB's limit on the writes of one transaction. */
export const MAX_TRANSACTION_ITEMS = 100;

/**
 * A change needs more writes than one DynamoDB transaction can hold (100). It can never be written as planned,
 * so it is refused at once instead of being tried again.
 */
export class CreditTooLargeError extends Error {
  readonly writes: number;
  constructor(writes: number) {
    super(`credit change needs ${writes} writes; one transaction holds ${MAX_TRANSACTION_ITEMS}`);
    this.name = 'CreditTooLargeError';
    this.writes = writes;
  }
}

const errorName = (error: unknown): unknown => (typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined);
const isCanceled = (error: unknown): boolean => errorName(error) === 'TransactionCanceledException';
const isConditionFailed = (error: unknown): boolean => errorName(error) === 'ConditionalCheckFailedException';

/**
 * Why DynamoDB cancelled a transaction: one code per write, in the order the writes were sent ('None' for a
 * write that was not the cause). Null when the error is not a cancelled transaction; empty when no reasons came.
 */
function cancellationCodes(error: unknown): string[] | null {
  if (!isCanceled(error)) return null;
  const reasons = (error as { CancellationReasons?: unknown }).CancellationReasons;
  return Array.isArray(reasons) ? reasons.map(reason => String((reason as { Code?: unknown } | null)?.Code ?? 'None')) : [];
}

/**
 * True when a cancelled change is worth making again from a fresh read: the account row's version check failed
 * (the account row is always the first write), so another writer changed the user's rows first, or DynamoDB
 * reports a conflict with another transaction running at the same moment. Any other reason would fail again.
 */
const lostRace = (codes: string[]): boolean => codes[0] === 'ConditionalCheckFailed' || codes.includes('TransactionConflict');

function lotFromRow(row: Row): Lot {
  return {
    lotId: row.lotId, paymentIntentId: row.paymentIntentId ?? null, hkdPaidCents: row.hkdPaidCents, rateE4: row.rateE4,
    usdMicros: row.usdMicros, remainingMicros: row.remainingMicros, refundedCents: row.refundedCents, refundedMicros: row.refundedMicros,
    unrefundedCents: row.unrefundedCents ?? 0, expiredMicros: row.expiredMicros, expiredReturnedMicros: row.expiredReturnedMicros, debtPaidMicros: row.debtPaidMicros,
    purchasedAt: row.purchasedAt, expiresAt: row.expiresAt,
  };
}

function reservationFromRow(row: Row): Reservation {
  return {
    requestId: row.requestId, createdAt: row.createdAt, periodKey: row.periodKey, allowanceMicros: row.allowanceMicros,
    holds: (row.holds as Row[]).map(hold => ({ lotId: hold.lotId, micros: hold.micros })), totalMicros: row.totalMicros,
    workload: row.workload, modelId: row.modelId, requestBytes: row.requestBytes, maxTokens: row.maxTokens, appVersion: row.appVersion ?? null,
    ...(row.knownCost ? { knownCost: knownCostFromRow(row.knownCost) } : {}),
  };
}

function knownCostFromRow(row: Row): KnownCost {
  return {
    modelId: row.modelId, region: row.region, inputTokens: row.inputTokens, outputTokens: row.outputTokens,
    costMicros: row.costMicros, billedMicros: row.billedMicros, status: row.status, latencyMs: row.latencyMs,
  };
}

/** A hold's row. `due` and `dueAt` put it in the index the sweep reads. */
const reservationRow = (userId: string, reservation: Reservation): Row => ({ pk: userPk(userId), sk: reservationSk(reservation.requestId), userId, ...reservation, due: 'res', dueAt: reservation.createdAt });

export function stateFromRows(rows: Row[]): CreditState {
  const state: CreditState = { version: 0, debtMicros: 0, disputes: [], lots: [], reservations: [] };
  for (const row of rows) {
    const sk = String(row.sk);
    if (sk === ACCOUNT_SK) {
      state.version = row.version;
      state.debtMicros = row.debtMicros;
      state.disputes = [...(row.disputes ?? [])];
    } else if (sk.startsWith('a#lot#')) state.lots.push(lotFromRow(row));
    else if (sk.startsWith('a#res#')) state.reservations.push(reservationFromRow(row));
  }
  return state;
}

async function queryAll(db: Db, input: Row): Promise<Row[]> {
  const items: Row[] = [];
  let startKey: Row | undefined;
  do {
    const page = await db.query({ ...input, ...(startKey ? { ExclusiveStartKey: startKey } : {}) });
    items.push(...(page.Items ?? []));
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return items;
}

/** The user's account, lots and holds, read with strong consistency. */
export async function loadState(store: CreditStore, userId: string): Promise<CreditState> {
  return stateFromRows(await queryAll(store.db, {
    TableName: store.table,
    KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
    ExpressionAttributeValues: { ':pk': userPk(userId), ':prefix': 'a#' },
    ConsistentRead: true,
  }));
}

/** A lot with credit left carries the index keys the daily expiry job reads; an empty lot drops out of the index. */
function lotRow(userId: string, lot: Lot): Row {
  return { pk: userPk(userId), sk: lotSk(lot.lotId), userId, ...lot, ...(lot.remainingMicros > 0 ? { due: 'lot', dueAt: lot.expiresAt } : {}) };
}

/** The writes of one Mutation. The first is always the account row with its version check. */
export function mutationItems(table: string, userId: string, version: number, mutation: Mutation): TransactItem[] {
  const pk = userPk(userId);
  const fresh = { ConditionExpression: 'attribute_not_exists(pk)' };
  const items: TransactItem[] = [{
    Put: {
      TableName: table,
      Item: { pk, sk: ACCOUNT_SK, userId, version: version + 1, debtMicros: mutation.debtMicros, disputes: mutation.disputes },
      ...(version === 0 ? fresh : { ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': version } }),
    },
  }];
  for (const lot of mutation.lots) {
    const created = lot.lotId === mutation.createdLot;
    items.push({ Put: { TableName: table, Item: lotRow(userId, lot), ...(created ? fresh : {}) } });
    // The pointer lets a refund or dispute, which names only the payment, find its lot.
    if (created && lot.paymentIntentId) items.push({ Put: { TableName: table, Item: { pk: paymentPk(lot.paymentIntentId), sk: 'lot', userId, lotId: lot.lotId }, ...fresh } });
  }
  if (mutation.reserve) {
    items.push({ Put: { TableName: table, Item: reservationRow(userId, mutation.reserve), ...fresh } });
  }
  for (const requestId of mutation.release) items.push({ Delete: { TableName: table, Key: { pk, sk: reservationSk(requestId) }, ConditionExpression: 'attribute_exists(pk)' } });
  for (const entry of mutation.history) items.push({ Put: { TableName: table, Item: { pk, sk: `h#${entry.at}#${entry.kind}#${entry.ref}`, userId, ...entry } } });
  for (const notice of mutation.notices) items.push({ Put: { TableName: table, Item: { pk, sk: `n#${notice.at}#${notice.kind}#${notice.ref}`, userId, ...notice } } });
  for (const flag of mutation.flags) items.push({ Put: { TableName: table, Item: flagRow(userId, flag) } });
  if (mutation.refund) items.push({ Put: { TableName: table, Item: { pk, sk: `r#${mutation.refund.refundId}`, userId, ...mutation.refund }, ...fresh } });
  // Marked once: a second report of the same failure finds `failedAt` and the transaction is cancelled.
  if (mutation.refundFailed) items.push({ Put: { TableName: table, Item: { pk, sk: `r#${mutation.refundFailed.refundId}`, userId, ...mutation.refundFailed }, ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(failedAt)' } });
  if (mutation.dispute) items.push({ Put: { TableName: table, Item: { pk, sk: `d#${mutation.dispute.disputeId}`, userId, ...mutation.dispute } } });
  return items;
}

const flagRow = (userId: string | null, flag: Flag): Row => ({ pk: FLAG_PK, sk: `${flag.at}#${flag.kind}#${flag.ref}`, userId, ...flag });

export interface Planned<T> {
  /** Null when there is nothing to write. */
  mutation: Mutation | null;
  result: T;
  /** Writes to other tables that must happen with the mutation or not at all. */
  extra?: TransactItem[];
}

/**
 * Reads the user's state, asks `plan` what to write, and writes it in one transaction. When another writer
 * changed the user's rows in between, the transaction is cancelled and the whole step runs again from a new read,
 * so `plan` must give the same answer for work that is already done (every planner in credits.ts does).
 *
 * Only a lost race is tried again. A transaction cancelled for any other reason throws CreditWriteRejectedError
 * at once, and a change too large for one transaction throws CreditTooLargeError before anything is sent.
 * CreditBusyError means only that the races kept being lost.
 */
export async function mutate<T>(store: CreditStore, userId: string, plan: (state: CreditState) => Planned<T> | Promise<Planned<T>>): Promise<T> {
  const sleep = store.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    // A short random wait keeps parallel writers from colliding again in the same order.
    if (attempt > 0) await sleep(Math.floor(Math.random() * 20 * Math.min(attempt, 5)));
    const state = await loadState(store, userId);
    const planned = await plan(state);
    if (!planned.mutation) return planned.result;
    const own = mutationItems(store.table, userId, state.version, planned.mutation);
    const items = [...own, ...(planned.extra ?? [])];
    if (items.length > MAX_TRANSACTION_ITEMS) throw new CreditTooLargeError(items.length);
    try {
      await store.db.transact({ TransactItems: items });
    } catch (error) {
      const codes = cancellationCodes(error);
      if (codes === null) throw error;
      if (lostRace(codes)) continue;
      const rejected = rejectedItems(items, codes, own.length);
      store.onRejected?.(rejected);
      throw new CreditWriteRejectedError(rejected);
    }
    if (planned.mutation.flags.length > 0) store.onFlags?.(planned.mutation.flags);
    return planned.result;
  }
  throw new CreditBusyError();
}

/** The writes DynamoDB named as the cause; when it gave no reasons at all, every write, marked Unknown. Kinds, tables and codes only. */
function rejectedItems(items: TransactItem[], codes: string[], ownCount: number): RejectedItem[] {
  return items
    .map((item, index) => {
      const [op, input] = Object.entries(item)[0] as [string, Row];
      return { index, op, table: String(input.TableName), code: codes[index] ?? 'Unknown', extra: index >= ownCount };
    })
    .filter(item => item.code !== 'None');
}

const readRow = async (store: CreditStore, pk: string, sk: string): Promise<Row | undefined> =>
  (await store.db.get({ TableName: store.table, Key: { pk, sk }, ConsistentRead: true })).Item;

export type Reserved =
  | { ok: false; code: 'suspended' | 'settle_balance' | 'insufficient_credit'; balanceMicros?: number; requiredMicros?: number }
  | { ok: true; reservation: Reservation | null };

/** Holds credit for a request before the model is called. The check and the hold are one conditional write. */
export function reserveCredit(store: CreditStore, userId: string, request: ReserveRequest, now: Date): Promise<Reserved> {
  return mutate<Reserved>(store, userId, state => {
    const planned = planReserve(state, request, now);
    if (!planned.ok) return { mutation: null, result: planned };
    return { mutation: planned.mutation, result: { ok: true, reservation: planned.reservation } };
  });
}

/** The writes outside the ledger that record a settlement, given how it was paid and the HK$ value of its credit part. */
export type FundedWrites = (split: Split, creditCentsE8: number) => TransactItem[];

/**
 * Settles a request's hold with its real cost. `extra` gives the writes that must land with it (the usage row
 * and the period counters). Null when the hold is gone: it was settled, released or swept already.
 */
export function settleCredit(store: CreditStore, userId: string, requestId: string, billedMicros: number, now: Date, extra: FundedWrites): Promise<Split | null> {
  return mutate<Split | null>(store, userId, state => {
    const planned = planSettle(state, requestId, billedMicros, now);
    if (!planned) return { mutation: null, result: null };
    return { mutation: planned.mutation, result: planned.split, extra: extra(planned.split, planned.creditCentsE8) };
  });
}

/**
 * Keeps the real cost of a finished request with its hold, for when the settlement could not be written. The sweep
 * then settles the hold at this cost and not at an estimate. False when the hold is gone (it was settled after all).
 *
 * One conditional write of the hold's own row, with no account version: a hold's row is created once and then only
 * deleted, so there is nothing for this to overwrite, and a settlement that failed because the account row was busy
 * does not make this fail too.
 */
export async function keepKnownCost(store: CreditStore, userId: string, reservation: Reservation, knownCost: KnownCost): Promise<boolean> {
  try {
    await store.db.put({ TableName: store.table, Item: reservationRow(userId, { ...reservation, knownCost }), ConditionExpression: 'attribute_exists(pk)' });
    return true;
  } catch (error) {
    if (!isConditionFailed(error)) throw error;
    return false;
  }
}

/** Gives back a hold for a request that was never billed. */
export function releaseCredit(store: CreditStore, userId: string, requestId: string, now: Date): Promise<void> {
  return mutate<void>(store, userId, state => ({ mutation: planRelease(state, requestId, now), result: undefined }));
}

/**
 * Resolves a stale hold. `estimate` gives the amount to charge and the writes that record it, from the hold's
 * own metadata: an estimate, or the real cost when the hold carries it (`knownCost`; the ledger then charges
 * that cost whatever `billedMicros` says). Null when the hold is gone or not stale.
 *
 * When those writes are refused by their own condition, the request's usage row exists already. The request is
 * then not charged again: the hold is released without them, the founder is flagged, and the answer is
 * 'released'. Without this such a hold could never be resolved, and its lot could never expire.
 */
export async function sweepReservation(
  store: CreditStore, userId: string, requestId: string, now: Date,
  estimate: (reservation: Reservation) => { billedMicros: number; absorbedMaxMicros: number; extra: FundedWrites },
): Promise<Split | 'released' | null> {
  try {
    return await mutate<Split | null>(store, userId, state => {
      const reservation = state.reservations.find(r => r.requestId === requestId);
      if (!reservation) return { mutation: null, result: null };
      const { billedMicros, absorbedMaxMicros, extra } = estimate(reservation);
      const planned = planSweep(state, requestId, billedMicros, absorbedMaxMicros, now);
      if (!planned) return { mutation: null, result: null };
      return { mutation: planned.mutation, result: planned.split, extra: extra(planned.split, planned.creditCentsE8) };
    });
  } catch (error) {
    if (!(error instanceof CreditWriteRejectedError) || !error.extraOnly) throw error;
  }
  return mutate<'released' | null>(store, userId, state => {
    const mutation = planReleaseRecorded(state, requestId, now);
    return { mutation, result: mutation ? 'released' : null };
  });
}

/** Creates the lot for a paid Checkout session. False when the lot exists already. */
export function recordPurchase(store: CreditStore, userId: string, purchase: Purchase, now: Date): Promise<boolean> {
  return mutate<boolean>(store, userId, state => {
    const mutation = planPurchase(state, purchase, now);
    return { mutation, result: mutation !== null };
  });
}

const failedRefundSk = (refundId: string): string => `failed#${refundId}`;

/**
 * Remembers that Stripe reported a refund as failed or cancelled, under the refund's payment, whether or not
 * JARVIS has a lot for that payment yet. A succeeded report of the same refund that arrives later (Stripe does
 * not promise the order of events) is then not applied. Kept for good: a failed refund never succeeds later.
 */
export async function markRefundFailed(store: CreditStore, paymentIntentId: string, refundId: string, status: string, now: Date): Promise<void> {
  try {
    await store.db.put({
      TableName: store.table,
      Item: { pk: paymentPk(paymentIntentId), sk: failedRefundSk(refundId), refundId, status, failedAt: now.toISOString() },
      // The first report stays, with whatever was recorded on it since.
      ConditionExpression: 'attribute_not_exists(pk)',
    });
  } catch (error) {
    if (!isConditionFailed(error)) throw error;
  }
}

/**
 * Applies a refund, or the deduction of a lost dispute, at most once. False when nothing was deducted: it was
 * applied before, or Stripe has reported the refund as failed or cancelled (then the founder is flagged, once).
 *
 * The deduction is written only if no failure has been recorded for the refund at that moment: the check is
 * part of the same transaction, so a failure recorded while this runs refuses the write and the caller's retry
 * finds it.
 */
export function applyRefund(store: CreditStore, userId: string, deduction: Deduction, now: Date): Promise<boolean> {
  return mutate<boolean>(store, userId, async state => {
    const paymentIntentId = deduction.kind === 'refund' ? state.lots.find(lot => lot.lotId === deduction.lotId)?.paymentIntentId ?? null : null;
    const failedKey = paymentIntentId ? { pk: paymentPk(paymentIntentId), sk: failedRefundSk(deduction.refundId) } : null;
    const [record, failed] = await Promise.all([
      readRow(store, userPk(userId), `r#${deduction.refundId}`),
      failedKey ? readRow(store, failedKey.pk, failedKey.sk) : undefined,
    ]);
    if (record === undefined && failed) {
      const mutation = planRefundSkipped(state, deduction, String(failed.status), failed.skippedAt !== undefined, now);
      const noted = { Put: { TableName: store.table, Item: { ...failed, skippedAt: now.toISOString() }, ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(skippedAt)' } };
      return { mutation, result: false, extra: mutation ? [noted] : [] };
    }
    const mutation = planRefund(state, deduction, record !== undefined, now);
    const unfailed = failedKey ? [{ ConditionCheck: { TableName: store.table, Key: failedKey, ConditionExpression: 'attribute_not_exists(pk)' } }] : [];
    return { mutation, result: mutation !== null, extra: mutation ? unfailed : [] };
  });
}

/**
 * Records that an applied refund failed or was cancelled at Stripe: one notice for the user, one flag for the
 * founder, no credit given back. False when the refund was never applied or its failure is recorded already.
 */
export function failRefund(store: CreditStore, userId: string, refundId: string, status: string, now: Date): Promise<boolean> {
  return mutate<boolean>(store, userId, async state => {
    const mutation = planRefundFailed(state, await readRefund(store, userId, refundId), status, now);
    return { mutation, result: mutation !== null };
  });
}

function disputeFromRow(row: Row | undefined): DisputeRecord | null {
  if (!row) return null;
  return { disputeId: row.disputeId, lotId: row.lotId, hkdCents: row.hkdCents, status: row.status, openedAt: row.openedAt ?? null, closedAt: row.closedAt ?? null };
}

export function openDispute(store: CreditStore, userId: string, event: DisputeEvent, now: Date): Promise<boolean> {
  return mutate<boolean>(store, userId, async state => {
    const known = disputeFromRow(await readRow(store, userPk(userId), `d#${event.disputeId}`));
    const mutation = planDisputeOpened(state, event, known, now);
    return { mutation, result: mutation !== null };
  });
}

export function closeDispute(store: CreditStore, userId: string, event: DisputeEvent & { outcome: Exclude<DisputeStatus, 'open'> }, now: Date): Promise<boolean> {
  return mutate<boolean>(store, userId, async state => {
    const [dispute, refund] = await Promise.all([
      readRow(store, userPk(userId), `d#${event.disputeId}`),
      readRow(store, userPk(userId), `r#${event.disputeId}`),
    ]);
    const mutation = planDisputeClosed(state, event, disputeFromRow(dispute), refund !== undefined, now);
    return { mutation, result: mutation !== null };
  });
}

/** A run stops after this many of one user's lots; the next run carries on. */
const MAX_EXPIRY_PASSES = 500;

/**
 * Zeroes the user's expired lots and returns how many. Each lot is its own transaction, so any number of
 * expired lots fits; a failure part of the way leaves the lots already done as they are.
 */
export async function expireLots(store: CreditStore, userId: string, now: Date): Promise<number> {
  let expired = 0;
  while (expired < MAX_EXPIRY_PASSES) {
    const done = await mutate<boolean>(store, userId, state => {
      const mutation = planExpiry(state, now);
      return { mutation, result: mutation !== null };
    });
    if (!done) break;
    expired++;
  }
  return expired;
}

/** The user and lot a payment belongs to, or null when JARVIS has no lot for it. */
export async function findLot(store: CreditStore, paymentIntentId: string): Promise<{ userId: string; lotId: string } | null> {
  const row = await readRow(store, paymentPk(paymentIntentId), 'lot');
  return row ? { userId: row.userId, lotId: row.lotId } : null;
}

export type Pending =
  | { kind: 'refund'; id: string; hkdCents: number }
  | { kind: 'dispute_opened'; id: string; hkdCents: number }
  | { kind: 'dispute_closed'; id: string; hkdCents: number; outcome: Exclude<DisputeStatus, 'open'> };

/**
 * Keeps a refund or dispute that arrived before its lot, to be applied when the lot is created. False when the
 * lot exists after all (it was created in the meantime): the caller then applies the event directly.
 */
export async function holdPending(store: CreditStore, paymentIntentId: string, pending: Pending, now: Date): Promise<boolean> {
  const pk = paymentPk(paymentIntentId);
  try {
    await store.db.transact({ TransactItems: [
      { ConditionCheck: { TableName: store.table, Key: { pk, sk: 'lot' }, ConditionExpression: 'attribute_not_exists(pk)' } },
      { Put: { TableName: store.table, Item: { pk, sk: `pending#${pending.kind}#${pending.id}`, ...pending, heldAt: now.toISOString(), purgeAt: Math.floor(now.getTime() / 1000) + PENDING_TTL_DAYS * 86_400 } } },
    ] });
    return true;
  } catch (error) {
    // Only the lot's presence means "apply it directly". Anything else is an error, and Stripe sends the event again.
    if (cancellationCodes(error)?.[0] === 'ConditionalCheckFailed') return false;
    throw error;
  }
}

/** Refunds and disputes waiting for the payment's lot. Opened disputes come before closed ones. */
export async function pendingFor(store: CreditStore, paymentIntentId: string): Promise<Pending[]> {
  const rows = await queryAll(store.db, {
    TableName: store.table,
    KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
    ExpressionAttributeValues: { ':pk': paymentPk(paymentIntentId), ':prefix': 'pending#' },
    ConsistentRead: true,
  });
  const order = { dispute_opened: 0, refund: 1, dispute_closed: 2 };
  return rows
    .map(row => ({ kind: row.kind, id: row.id, hkdCents: row.hkdCents, ...(row.kind === 'dispute_closed' ? { outcome: row.outcome } : {}) }) as Pending)
    .sort((a, b) => order[a.kind] - order[b.kind]);
}

export async function clearPending(store: CreditStore, paymentIntentId: string, pending: Pending): Promise<void> {
  await store.db.delete({ TableName: store.table, Key: { pk: paymentPk(paymentIntentId), sk: `pending#${pending.kind}#${pending.id}` } });
}

/** Records something for the founder that changes no user's credit (a payment that matched no pack, for example). */
export async function putFlag(store: CreditStore, userId: string | null, flag: Flag): Promise<void> {
  await store.db.put({ TableName: store.table, Item: flagRow(userId, flag) });
  store.onFlags?.([flag]);
}

const HISTORY_FIELDS = ['kind', 'at', 'ref', 'lotId', 'usdMicros', 'hkdCents', 'sourceId'] as const;
const NOTICE_FIELDS = ['kind', 'at', 'ref', 'lotId', 'hkdCents', 'takenHkdCents', 'debtMicros', 'debtHkdCents'] as const;
const pick = <T>(row: Row, fields: readonly string[]): T => Object.fromEntries(fields.map(field => [field, row[field] ?? null])) as T;

/** Ledger lines, newest first. `after` is the sort key of the last line of the previous page. */
export async function readHistory(store: CreditStore, userId: string, limit: number, after: string | null): Promise<{ entries: HistoryEntry[]; next: string | null }> {
  const pk = userPk(userId);
  const page = await store.db.query({
    TableName: store.table,
    KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
    ExpressionAttributeValues: { ':pk': pk, ':prefix': 'h#' },
    ScanIndexForward: false,
    Limit: limit,
    ...(after ? { ExclusiveStartKey: { pk, sk: after } } : {}),
  });
  return { entries: (page.Items ?? []).map(row => pick<HistoryEntry>(row, HISTORY_FIELDS)), next: (page.LastEvaluatedKey?.sk as string | undefined) ?? null };
}

/** The user's most recent notices, newest first. */
export async function readNotices(store: CreditStore, userId: string, limit: number): Promise<Notice[]> {
  const page = await store.db.query({
    TableName: store.table,
    KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
    ExpressionAttributeValues: { ':pk': userPk(userId), ':prefix': 'n#' },
    ScanIndexForward: false,
    Limit: limit,
  });
  return (page.Items ?? []).map(row => pick<Notice>(row, NOTICE_FIELDS));
}

export async function readRefund(store: CreditStore, userId: string, refundId: string): Promise<RefundRecord | null> {
  const row = await readRow(store, userPk(userId), `r#${refundId}`);
  if (!row) return null;
  const record: RefundRecord = {
    ...pick<RefundRecord>(row, ['refundId', 'kind', 'lotId', 'hkdCents', 'usdMicros', 'fromLotMicros', 'fromExpiredMicros', 'fromOtherLotsMicros', 'debtMicros', 'appliedAt']),
    countedCents: row.countedCents ?? row.hkdCents, reusedCents: row.reusedCents ?? 0,
  };
  return typeof row.failedAt === 'string' ? { ...record, failedAt: row.failedAt } : record;
}

export interface Due { userId: string; id: string }
/** One page of the due index. `next` is where the following page starts; null when this was the last. */
export interface DuePage { items: Due[]; next: Row | null }

/**
 * Rows of one kind in the due index up to a time: lots by expiry, holds by creation. Read from the index, so
 * each is checked again before it is acted on. A row that cannot be dealt with stays in the index, so a caller
 * that must get past it reads on from `next` instead of reading the first page again.
 */
async function due(store: CreditStore, kind: 'lot' | 'res', upTo: string, limit: number, from: Row | null): Promise<DuePage> {
  const page = await store.db.query({
    TableName: store.table,
    IndexName: DUE_INDEX,
    KeyConditionExpression: '#due = :kind AND #at <= :upTo',
    ExpressionAttributeNames: { '#due': 'due', '#at': 'dueAt' },
    ExpressionAttributeValues: { ':kind': kind, ':upTo': upTo },
    Limit: limit,
    ...(from ? { ExclusiveStartKey: from } : {}),
  });
  const prefix = kind === 'lot' ? 'a#lot#' : 'a#res#';
  return {
    items: (page.Items ?? []).map(row => ({ userId: String(row.pk).slice('user#'.length), id: String(row.sk).slice(prefix.length) })),
    next: page.LastEvaluatedKey ?? null,
  };
}

/** Lots with credit left whose expiry has passed. */
export const expiredLots = (store: CreditStore, now: Date, limit: number, from: Row | null = null): Promise<DuePage> => due(store, 'lot', now.toISOString(), limit, from);
/** Holds created at or before the given time. */
export const reservationsBefore = (store: CreditStore, before: Date, limit: number, from: Row | null = null): Promise<DuePage> => due(store, 'res', before.toISOString(), limit, from);
