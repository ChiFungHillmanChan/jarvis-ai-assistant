import {
  planDisputeClosed, planDisputeOpened, planExpiry, planPurchase, planRefund, planRefundFailed, planRelease, planReserve, planSettle, planSweep,
} from './credits';
import type {
  CreditState, Deduction, DisputeEvent, DisputeRecord, DisputeStatus, Flag, HistoryEntry, Lot, Mutation, Notice, Purchase,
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

export class CreditBusyError extends Error {
  constructor() { super('credit_busy'); this.name = 'CreditBusyError'; }
}

const isCanceled = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'TransactionCanceledException';

function lotFromRow(row: Row): Lot {
  return {
    lotId: row.lotId, paymentIntentId: row.paymentIntentId ?? null, hkdPaidCents: row.hkdPaidCents, rateE4: row.rateE4,
    usdMicros: row.usdMicros, remainingMicros: row.remainingMicros, refundedCents: row.refundedCents, refundedMicros: row.refundedMicros,
    expiredMicros: row.expiredMicros, expiredReturnedMicros: row.expiredReturnedMicros, debtPaidMicros: row.debtPaidMicros,
    purchasedAt: row.purchasedAt, expiresAt: row.expiresAt,
  };
}

function reservationFromRow(row: Row): Reservation {
  return {
    requestId: row.requestId, createdAt: row.createdAt, periodKey: row.periodKey, allowanceMicros: row.allowanceMicros,
    holds: (row.holds as Row[]).map(hold => ({ lotId: hold.lotId, micros: hold.micros })), totalMicros: row.totalMicros,
    workload: row.workload, modelId: row.modelId, requestBytes: row.requestBytes, maxTokens: row.maxTokens, appVersion: row.appVersion ?? null,
  };
}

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
    const reservation = mutation.reserve;
    items.push({ Put: { TableName: table, Item: { pk, sk: reservationSk(reservation.requestId), userId, ...reservation, due: 'res', dueAt: reservation.createdAt }, ...fresh } });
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
 */
export async function mutate<T>(store: CreditStore, userId: string, plan: (state: CreditState) => Planned<T> | Promise<Planned<T>>): Promise<T> {
  const sleep = store.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    // A short random wait keeps parallel writers from colliding again in the same order.
    if (attempt > 0) await sleep(Math.floor(Math.random() * 20 * Math.min(attempt, 5)));
    const state = await loadState(store, userId);
    const planned = await plan(state);
    if (!planned.mutation) return planned.result;
    const items = [...mutationItems(store.table, userId, state.version, planned.mutation), ...(planned.extra ?? [])];
    if (items.length > 100) throw new Error('credit mutation exceeds one transaction');
    try {
      await store.db.transact({ TransactItems: items });
    } catch (error) {
      if (isCanceled(error)) continue;
      throw error;
    }
    if (planned.mutation.flags.length > 0) store.onFlags?.(planned.mutation.flags);
    return planned.result;
  }
  throw new CreditBusyError();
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

/**
 * Settles a request's hold with its real cost. `extra` gives the writes that must land with it (the usage row
 * and the period counters). Null when the hold is gone: it was settled, released or swept already.
 */
export function settleCredit(store: CreditStore, userId: string, requestId: string, billedMicros: number, now: Date, extra: (split: Split) => TransactItem[]): Promise<Split | null> {
  return mutate<Split | null>(store, userId, state => {
    const planned = planSettle(state, requestId, billedMicros, now);
    if (!planned) return { mutation: null, result: null };
    return { mutation: planned.mutation, result: planned.split, extra: extra(planned.split) };
  });
}

/** Gives back a hold for a request that was never billed. */
export function releaseCredit(store: CreditStore, userId: string, requestId: string, now: Date): Promise<void> {
  return mutate<void>(store, userId, state => ({ mutation: planRelease(state, requestId, now), result: undefined }));
}

/**
 * Resolves a stale hold. `estimate` gives the amount to charge and the writes that record it, from the hold's
 * own metadata. Null when the hold is gone or not stale.
 */
export function sweepReservation(
  store: CreditStore, userId: string, requestId: string, now: Date,
  estimate: (reservation: Reservation) => { billedMicros: number; absorbedMaxMicros: number; extra: (split: Split) => TransactItem[] },
): Promise<Split | null> {
  return mutate<Split | null>(store, userId, state => {
    const reservation = state.reservations.find(r => r.requestId === requestId);
    if (!reservation) return { mutation: null, result: null };
    const { billedMicros, absorbedMaxMicros, extra } = estimate(reservation);
    const planned = planSweep(state, requestId, billedMicros, absorbedMaxMicros, now);
    if (!planned) return { mutation: null, result: null };
    return { mutation: planned.mutation, result: planned.split, extra: extra(planned.split) };
  });
}

/** Creates the lot for a paid Checkout session. False when the lot exists already. */
export function recordPurchase(store: CreditStore, userId: string, purchase: Purchase, now: Date): Promise<boolean> {
  return mutate<boolean>(store, userId, state => {
    const mutation = planPurchase(state, purchase, now);
    return { mutation, result: mutation !== null };
  });
}

/** Applies a refund, or the deduction of a lost dispute, at most once. False when it was applied before. */
export function applyRefund(store: CreditStore, userId: string, deduction: Deduction, now: Date): Promise<boolean> {
  return mutate<boolean>(store, userId, async state => {
    const applied = (await readRow(store, userPk(userId), `r#${deduction.refundId}`)) !== undefined;
    const mutation = planRefund(state, deduction, applied, now);
    return { mutation, result: mutation !== null };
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

/** Zeroes the user's expired lots. False when none needed it. */
export function expireLots(store: CreditStore, userId: string, now: Date): Promise<boolean> {
  return mutate<boolean>(store, userId, state => {
    const mutation = planExpiry(state, now);
    return { mutation, result: mutation !== null };
  });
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
    if (isCanceled(error)) return false;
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
  const record = pick<RefundRecord>(row, ['refundId', 'kind', 'lotId', 'hkdCents', 'usdMicros', 'fromLotMicros', 'fromExpiredMicros', 'fromOtherLotsMicros', 'debtMicros', 'appliedAt']);
  return typeof row.failedAt === 'string' ? { ...record, failedAt: row.failedAt } : record;
}

export interface Due { userId: string; id: string }

/** Rows of one kind in the due index up to a time: lots by expiry, holds by creation. Read from the index, so each is checked again before it is acted on. */
async function due(store: CreditStore, kind: 'lot' | 'res', upTo: string, limit: number): Promise<Due[]> {
  const page = await store.db.query({
    TableName: store.table,
    IndexName: DUE_INDEX,
    KeyConditionExpression: '#due = :kind AND #at <= :upTo',
    ExpressionAttributeNames: { '#due': 'due', '#at': 'dueAt' },
    ExpressionAttributeValues: { ':kind': kind, ':upTo': upTo },
    Limit: limit,
  });
  const prefix = kind === 'lot' ? 'a#lot#' : 'a#res#';
  return (page.Items ?? []).map(row => ({ userId: String(row.pk).slice('user#'.length), id: String(row.sk).slice(prefix.length) }));
}

/** Lots with credit left whose expiry has passed. */
export const expiredLots = (store: CreditStore, now: Date, limit: number): Promise<Due[]> => due(store, 'lot', now.toISOString(), limit);
/** Holds created at or before the given time. */
export const reservationsBefore = (store: CreditStore, before: Date, limit: number): Promise<Due[]> => due(store, 'res', before.toISOString(), limit);
