import { denial, hkMonth } from './entitlement';
import type { Denial, Plan } from './entitlement';

/**
 * Prepaid top-up credit: the money rules, as pure functions. Each planner takes the user's credit state as read
 * and returns the writes to make (a Mutation) or null when there is nothing to write. Nothing here reads a
 * clock, a table or Stripe, so every rule is tested without them. credit-store.ts applies a Mutation in one
 * DynamoDB transaction guarded by the account version, so two planners never act on the same state.
 *
 * Units: US$ micros (1,000,000 = US$1) and HK cents, always whole numbers. The HK$ per US$ rate is an integer
 * times 10,000 (78000 = 7.80). No function here uses a fraction.
 */

const E8 = 100_000_000n;

function whole(value: number, name: string): bigint {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a whole number, zero or more`);
  return BigInt(value);
}

function rate(rateE4: number): bigint {
  if (!Number.isSafeInteger(rateE4) || rateE4 <= 0) throw new RangeError('rate must be a positive whole number');
  return BigInt(rateE4);
}

/** US$ micros bought by an amount of HK cents: HK$ / rate, rounded down. */
export function hkdCentsToMicros(cents: number, rateE4: number): number {
  return Number((whole(cents, 'cents') * E8) / rate(rateE4));
}

/**
 * HK cents shown for an amount of US$ micros at a lot's rate, to the nearest cent. The purchase rounded the
 * micros down by less than one micro, so an unspent lot shows exactly what was paid.
 */
export function microsToHkdCents(micros: number, rateE4: number): number {
  return Number((whole(micros, 'micros') * rate(rateE4) + E8 / 2n) / E8);
}

/**
 * HK cents times 100,000,000 for an amount of US$ micros at a rate. Exact, so parts of one cost that are valued
 * at different rates (the allowance at its period's rate, each lot at its own) are added first and rounded once.
 */
export function centsE8(micros: number, rateE4: number): number {
  const product = whole(micros, 'micros') * rate(rateE4);
  if (product > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('amount too large');
  return Number(product);
}

/** The nearest HK cent of a sum of `centsE8` amounts. microsToHkdCents(m, r) is centsFromE8(centsE8(m, r)). */
export function centsFromE8(sumE8: number): number {
  return Number((whole(sumE8, 'sumE8') + E8 / 2n) / E8);
}

/**
 * HK cents for an amount of US$ micros, rounded up: the smallest number of cents that buys at least that many
 * micros at the rate. Used for what a user owes, so a debt is never shown as less than it is, or as nothing.
 */
export function microsToHkdCentsUp(micros: number, rateE4: number): number {
  return Number((whole(micros, 'micros') * rate(rateE4) + E8 - 1n) / E8);
}

/** "63.20" for 6320 cents. */
export function formatHkd(cents: number): string {
  whole(cents, 'cents');
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

/** "7.8000" for 78000. */
export function formatRate(rateE4: number): string {
  rate(rateE4);
  return `${Math.floor(rateE4 / 10_000)}.${String(rateE4 % 10_000).padStart(4, '0')}`;
}

/**
 * The same day and time `months` calendar months later, in UTC. A day the target month does not have becomes
 * that month's last day (29 February + 12 months = 28 February).
 */
export function addMonths(iso: string, months: number): string {
  const from = new Date(iso);
  if (Number.isNaN(from.getTime()) || !Number.isSafeInteger(months) || months < 0) throw new RangeError('invalid date or months');
  const target = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + months, 1, from.getUTCHours(), from.getUTCMinutes(), from.getUTCSeconds(), from.getUTCMilliseconds()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(from.getUTCDate(), lastDay));
  return target.toISOString();
}

/** One purchase of credit. The lot id is the Stripe Checkout session id. */
export interface Lot {
  lotId: string;
  paymentIntentId: string | null;
  hkdPaidCents: number;
  /** The rate the lot was bought at; it never changes. */
  rateE4: number;
  /** Credit bought: hkdPaidCents at rateE4, rounded down. */
  usdMicros: number;
  remainingMicros: number;
  /** HK cents of refunds and lost disputes applied to this lot, and the credit deducted for them. */
  refundedCents: number;
  refundedMicros: number;
  /**
   * HK cents of refunds counted above that then failed or were cancelled at Stripe: their credit stays removed
   * and the money stayed with JARVIS. The next refund or lost dispute on this lot uses these cents first and
   * removes credit only for what is beyond them, so a refund issued again is not taken twice.
   */
  unrefundedCents: number;
  /** Credit the expiry job zeroed, and how much of that a later refund has since accounted for. */
  expiredMicros: number;
  expiredReturnedMicros: number;
  /** Part of the purchase that paid a debt instead of becoming credit. */
  debtPaidMicros: number;
  purchasedAt: string;
  expiresAt: string;
}

export interface Hold { lotId: string; micros: number }

/** Credit held for one request in flight. It holds request metadata only: never a prompt or a reply. */
/**
 * What a request really used, kept with its hold when the settlement could not be written, so that the sweep
 * charges this and not an estimate. Counts, amounts and ids only.
 */
export interface KnownCost {
  modelId: string;
  region: string;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  billedMicros: number;
  status: 'ok' | 'error';
  latencyMs: number;
}

export interface Reservation {
  requestId: string;
  createdAt: string;
  periodKey: string;
  /** The most this request may take from the monthly allowance, fixed when it was admitted. */
  allowanceMicros: number;
  /** Lots in spend order; settlement debits them in this order. */
  holds: Hold[];
  totalMicros: number;
  workload: string;
  modelId: string;
  requestBytes: number;
  maxTokens: number;
  appVersion: string | null;
  /** Set only when the request finished and its settlement could not be written. */
  knownCost?: KnownCost;
}

export interface CreditState {
  /** 0 until the account row exists. Every write raises it by one. */
  version: number;
  debtMicros: number;
  /** Ids of open disputes. JARVIS AI is suspended while there is one. */
  disputes: string[];
  lots: Lot[];
  reservations: Reservation[];
}

export const EMPTY_STATE: CreditState = { version: 0, debtMicros: 0, disputes: [], lots: [], reservations: [] };

/** Every type of ledger line, as GET /billing/history reports it. infra/README.md lists the same, and a test compares the two. */
export const HISTORY_KINDS = ['purchase', 'debt_settlement', 'refund', 'refund_shortfall', 'debt', 'expiry', 'dispute_opened', 'dispute_won', 'dispute_lost'] as const;
export type HistoryKind = typeof HISTORY_KINDS[number];

/** One ledger line. `ref` makes the line unique within its kind; amounts are magnitudes, the kind gives the direction. */
export interface HistoryEntry {
  kind: HistoryKind;
  at: string;
  ref: string;
  lotId: string | null;
  usdMicros: number;
  hkdCents: number | null;
  /** The Checkout session, refund, dispute or request that caused the line. */
  sourceId: string;
}

/** Every kind of notice GET /me can show. infra/README.md lists the same, and a test compares the two. */
export const NOTICE_KINDS = ['refund', 'refund_failed', 'debt', 'expiry', 'dispute_opened', 'dispute_won', 'dispute_lost'] as const;
export type NoticeKind = typeof NOTICE_KINDS[number];

export interface Notice {
  kind: NoticeKind;
  at: string;
  ref: string;
  lotId: string | null;
  /**
   * Refunded, expired or disputed amount; for `refund_failed`, the refund that did not reach the customer; for
   * `debt`, the amount now owed for a request that finished after its credit was refunded.
   */
  hkdCents: number;
  /** Refunds only: credit already used from that purchase that was taken from the rest of the balance. */
  takenHkdCents: number;
  /** Refunds and `debt`: what could not be taken and is now owed. */
  debtMicros: number;
  debtHkdCents: number;
}

/** Every kind of flag raised for the founder. infra/README.md lists the same, and a test compares the two. */
export const FLAG_KINDS = [
  'dispute_opened', 'dispute_lost', 'dispute_status_unknown', 'debt_recorded', 'refund_exceeds_purchase',
  'unfunded_spend', 'stale_reservation', 'payment_mismatch', 'currency_mismatch', 'refund_reversed',
  'refund_not_applied', 'hold_already_recorded', 'change_too_large',
] as const;
export type FlagKind = typeof FLAG_KINDS[number];

/** Something the founder must look at. Details are ids and amounts only. */
export interface Flag { kind: FlagKind; ref: string; at: string; details: Record<string, string | number | null> }

export interface RefundRecord {
  refundId: string;
  kind: 'refund' | 'dispute_lost';
  lotId: string;
  hkdCents: number;
  /** HK cents of this refund that stand on the lot: `reusedCents` plus what it newly counted (less than `hkdCents` only when capped at the purchase). */
  countedCents: number;
  /** HK cents covered by credit that an earlier, failed refund of the lot had already removed. */
  reusedCents: number;
  /** Credit this refund itself removed, for the cents beyond `reusedCents`. */
  usdMicros: number;
  fromLotMicros: number;
  fromExpiredMicros: number;
  fromOtherLotsMicros: number;
  debtMicros: number;
  appliedAt: string;
  /** Set once, when Stripe reports that the refund failed or was cancelled after its credit was taken back. */
  failedAt?: string;
}

export type DisputeStatus = 'open' | 'won' | 'lost' | 'warning_closed';

export interface DisputeRecord {
  disputeId: string;
  lotId: string;
  hkdCents: number;
  status: DisputeStatus;
  openedAt: string | null;
  closedAt: string | null;
}

/** Everything one transaction writes for a user. Lots are whole rows; `createdLot` names the one that must not exist yet. */
export interface Mutation {
  debtMicros: number;
  disputes: string[];
  lots: Lot[];
  createdLot: string | null;
  reserve: Reservation | null;
  release: string[];
  history: HistoryEntry[];
  notices: Notice[];
  flags: Flag[];
  refund: RefundRecord | null;
  /** A refund record to mark as failed. Written only if the record exists and is not marked yet. */
  refundFailed: RefundRecord | null;
  dispute: DisputeRecord | null;
}

/*
 * Provisional money defaults.
 *
 * The six rules below were decided while building, not by the founder, and the founder can override each. Every
 * one is a small function of its own with a test of its own (named "provisional default N" in credits.test.ts,
 * pricing.test.ts for the first), so changing the decision means changing that function and that test.
 *
 *   1. staleHoldUsage (pricing.ts)  a hold whose request never settled is charged its input and no output
 *   2. refundStep                   a refund takes credit back only once it has succeeded; a later failure
 *                                   tells the user and the founder and gives nothing back by itself
 *   3. beyondHold                   cost past what was held is never taken from a lot and never becomes a debt
 *   4. lotRateE4                    a lot takes the rate in the settings when its payment is processed
 *   5. holdBesideAllowance          with allowance left, a request is admitted on whatever credit there is
 *   6. refundTakeable, shortOfHold  a refund takes credit whatever requests in flight hold; what such a request
 *                                   then lacks when it settles comes from free credit, and the rest is owed
 */

/**
 * Provisional default 2. What a refund in the given Stripe status does to the credit: `deduct` once it has
 * succeeded, `failed` when it failed or was cancelled, `wait` while it is still on its way.
 * Not built: taking the credit back as soon as the refund is created, or giving it back when a refund fails.
 */
export function refundStep(status: string | null | undefined): 'deduct' | 'failed' | 'wait' {
  if (status === 'succeeded') return 'deduct';
  return status === 'failed' || status === 'canceled' ? 'failed' : 'wait';
}

/**
 * Provisional default 3. Where a request's cost beyond its hold goes. A request admitted with allowance left
 * counts it on the allowance, as before top-ups existed. A request paid by credit alone had its whole maximum
 * held, so anything beyond is JARVIS's own mistake in estimating: JARVIS absorbs it. It is recorded on the usage
 * row and the period row (`unfundedMicros`) and flagged, never taken from a lot and never a debt.
 * Not built: taking it from the user's remaining credit, or recording it as a debt.
 */
export function beyondHold(beyondMicros: number, allowanceAtAdmissionMicros: number): { allowanceMicros: number; absorbedMicros: number } {
  return allowanceAtAdmissionMicros > 0 ? { allowanceMicros: beyondMicros, absorbedMicros: 0 } : { allowanceMicros: 0, absorbedMicros: beyondMicros };
}

/**
 * Provisional default 4. The rate a new lot is fixed at: the one in the stored settings when the payment is
 * processed. The rate written on the Checkout session when it was opened is kept for audit and not used, because
 * session metadata is never trusted for money.
 * Not built: the rate shown to the customer when the checkout was opened.
 */
export function lotRateE4(settingsRateE4: number, _rateShownAtCheckout: string | null | undefined): number {
  return settingsRateE4;
}

/**
 * Provisional default 5. The credit to hold for a request that still has allowance left: the part of its maximum
 * cost the allowance cannot cover, or all the spendable credit if that is less. The request is admitted either
 * way, and cost beyond both lands on the allowance (default 3).
 * Not built: refusing the request unless allowance and credit together cover its maximum cost.
 */
export function holdBesideAllowance(maxCostMicros: number, allowanceMicros: number, spendable: number): number {
  return Math.min(Math.max(0, maxCostMicros - allowanceMicros), spendable);
}

/**
 * Provisional default 6, at the refund. What a refund or a lost dispute may take from a lot: all the credit it
 * has, whether or not a request in flight is holding it. The refund's figures are therefore exact when they are
 * written, and nobody is locked out while a hold clears.
 * Not built: leaving held credit alone and recording the shortfall as a debt when the refund is applied. The
 * first build did that; it overstated the notice and the debt until the request settled.
 */
export function refundTakeable(remainingMicros: number, _heldMicros: number): number {
  return remainingMicros;
}

/**
 * Provisional default 6, at the settlement. A request finds that the lots it held can no longer pay
 * `missingMicros` of its cost, because a refund or a lost dispute took the credit meanwhile. That part comes
 * from credit no request is holding, and whatever is still missing is owed by the user.
 * Not built: JARVIS absorbing it, or taking credit that another request in flight is holding.
 */
export function shortOfHold(missingMicros: number, freeMicros: number): { fromFreeMicros: number; debtMicros: number } {
  const fromFreeMicros = Math.min(missingMicros, freeMicros);
  return { fromFreeMicros, debtMicros: missingMicros - fromFreeMicros };
}

/** Whole numbers only, compared as instants: both come from toISOString, but a hand-written row must not misorder. */
const time = (iso: string): number => Date.parse(iso);

export const isExpired = (lot: Lot, now: Date): boolean => now.getTime() >= time(lot.expiresAt);

/** Lots that can be spent, in spend order: earliest expiry first, then earliest purchase, then id. */
export function spendOrder(lots: Lot[], now: Date): Lot[] {
  return lots
    .filter(lot => lot.remainingMicros > 0 && !isExpired(lot, now))
    .sort((a, b) => time(a.expiresAt) - time(b.expiresAt) || time(a.purchasedAt) - time(b.purchasedAt) || (a.lotId < b.lotId ? -1 : a.lotId > b.lotId ? 1 : 0));
}

/** Credit held by requests in flight, per lot; `except` leaves one request's own holds out. */
function heldByLot(reservations: Reservation[], except?: string): Map<string, number> {
  const held = new Map<string, number>();
  for (const reservation of reservations) {
    if (reservation.requestId === except) continue;
    for (const hold of reservation.holds) held.set(hold.lotId, (held.get(hold.lotId) ?? 0) + hold.micros);
  }
  return held;
}

/** Credit not used and not expired, including what requests in flight are holding. */
export function balanceMicros(state: CreditState, now: Date): number {
  return spendOrder(state.lots, now).reduce((sum, lot) => sum + lot.remainingMicros, 0);
}

/** Credit a new request could reserve now: the balance less what requests in flight are holding. */
export function spendableMicros(state: CreditState, now: Date): number {
  const held = heldByLot(state.reservations);
  return spendOrder(state.lots, now).reduce((sum, lot) => sum + Math.max(0, lot.remainingMicros - (held.get(lot.lotId) ?? 0)), 0);
}

export type LotStatus = 'active' | 'depleted' | 'expired' | 'refunded';

export function lotStatus(lot: Lot, now: Date): LotStatus {
  if (lot.refundedCents >= lot.hkdPaidCents) return 'refunded';
  if (isExpired(lot, now)) return 'expired';
  return lot.remainingMicros > 0 ? 'active' : 'depleted';
}

/** A working copy of the state that records what a planner changed. */
class Draft {
  debtMicros: number;
  disputes: string[];
  createdLot: string | null = null;
  reserve: Reservation | null = null;
  release: string[] = [];
  history: HistoryEntry[] = [];
  notices: Notice[] = [];
  flags: Flag[] = [];
  refund: RefundRecord | null = null;
  refundFailed: RefundRecord | null = null;
  dispute: DisputeRecord | null = null;
  private readonly lots = new Map<string, Lot>();
  private readonly touched = new Set<string>();
  private reservations: Reservation[];

  constructor(state: CreditState) {
    this.debtMicros = state.debtMicros;
    this.disputes = [...state.disputes];
    for (const lot of state.lots) this.lots.set(lot.lotId, { ...lot });
    this.reservations = state.reservations;
  }

  /** A lot to read. */
  peek(lotId: string): Lot | undefined { return this.lots.get(lotId); }
  /** A lot to change: it will be written. */
  edit(lotId: string): Lot {
    const lot = this.lots.get(lotId);
    if (!lot) throw new Error('unknown lot');
    this.touched.add(lotId);
    return lot;
  }
  add(lot: Lot): void { this.lots.set(lot.lotId, lot); this.touched.add(lot.lotId); this.createdLot = lot.lotId; }
  drop(requestId: string): void { this.release.push(requestId); this.reservations = this.reservations.filter(r => r.requestId !== requestId); }
  all(): Lot[] { return [...this.lots.values()]; }
  /** Holds of every request still in flight after this mutation. */
  held(): Map<string, number> { return heldByLot(this.reservations); }

  /** Lots with credit no request is holding, in spend order, each with that free amount. */
  free(now: Date, except?: string): { lot: Lot; micros: number }[] {
    const held = this.held();
    return spendOrder(this.all(), now)
      .filter(lot => lot.lotId !== except)
      .map(lot => ({ lot, micros: lot.remainingMicros - (held.get(lot.lotId) ?? 0) }))
      .filter(entry => entry.micros > 0);
  }

  /**
   * A debt is paid as soon as there is credit no request is holding: from a new purchase, or from what a
   * finished request did not use. One ledger line per lot touched.
   */
  payDebt(now: Date, sourceId: string): void {
    for (const { lot, micros } of this.free(now)) {
      if (this.debtMicros === 0) return;
      const paid = Math.min(this.debtMicros, micros);
      this.edit(lot.lotId).remainingMicros -= paid;
      this.debtMicros -= paid;
      this.history.push({ kind: 'debt_settlement', at: now.toISOString(), ref: `${sourceId}#${lot.lotId}`, lotId: lot.lotId, usdMicros: paid, hkdCents: microsToHkdCents(paid, lot.rateE4), sourceId });
    }
  }

  finish(): Mutation {
    return {
      debtMicros: this.debtMicros, disputes: this.disputes,
      lots: [...this.touched].map(id => this.lots.get(id)!), createdLot: this.createdLot,
      reserve: this.reserve, release: this.release,
      history: this.history, notices: this.notices, flags: this.flags, refund: this.refund, refundFailed: this.refundFailed, dispute: this.dispute,
    };
  }
}

export type AdmissionDenial = Denial | 'settle_balance' | 'insufficient_credit';

export type Admission =
  | { ok: false; code: AdmissionDenial; balanceMicros?: number; requiredMicros?: number }
  | {
    ok: true;
    /** Where the request's usage is counted: the plan's period, or the Hong Kong month when only top-up credit pays. */
    periodKey: string;
    /** The most the request may take from the allowance. */
    allowanceMicros: number;
    /** Credit to reserve before the model is called. 0 means the allowance covers the request's maximum cost. */
    lotMicros: number;
    /** True when the reservation must cover lotMicros in full, false when it takes what is spendable. */
    exact: boolean;
  };

/**
 * Whether a request may proceed and how it is paid: the monthly allowance first, then top-up lots.
 *
 * While some allowance is left the request is admitted as before top-ups existed, and lots are reserved only for
 * the part of its maximum cost the allowance cannot cover. With no allowance left (or no plan), the lots must
 * cover the whole maximum cost, or the request is refused.
 */
export function admit(plan: Plan, usedMicros: number, state: CreditState, maxCostMicros: number, paused: boolean, now: Date): Admission {
  if (plan.state === 'suspended' || state.disputes.length > 0) return { ok: false, code: 'suspended' };
  if (state.debtMicros > 0) return { ok: false, code: 'settle_balance' };
  const refused = denial(plan, usedMicros, paused);
  const spendable = spendableMicros(state, now);
  if (refused === null) {
    const allowance = plan.capMicros - usedMicros;
    return { ok: true, periodKey: plan.periodKey!, allowanceMicros: allowance, lotMicros: holdBesideAllowance(maxCostMicros, allowance, spendable), exact: false };
  }
  if (refused === 'paused' || refused === 'suspended') return { ok: false, code: refused };
  // The plan gives nothing (none, or its allowance is used up). Without top-up credit the answer is the plan's own.
  if (balanceMicros(state, now) === 0) return { ok: false, code: refused };
  if (paused) return { ok: false, code: 'paused' };
  if (spendable < maxCostMicros) return { ok: false, code: 'insufficient_credit', balanceMicros: spendable, requiredMicros: maxCostMicros };
  return { ok: true, periodKey: plan.periodKey ?? hkMonth(now).key, allowanceMicros: 0, lotMicros: maxCostMicros, exact: true };
}

export interface ReserveRequest {
  requestId: string;
  periodKey: string;
  allowanceMicros: number;
  lotMicros: number;
  exact: boolean;
  workload: string;
  modelId: string;
  requestBytes: number;
  maxTokens: number;
  appVersion: string | null;
}

export type ReservePlan =
  | { ok: false; code: 'suspended' | 'settle_balance' | 'insufficient_credit'; balanceMicros?: number; requiredMicros?: number }
  /** `reservation` is null when nothing needed holding (only possible when `exact` is false). */
  | { ok: true; reservation: Reservation | null; mutation: Mutation | null };

/** Holds credit for one request across lots in spend order. It never holds more than is spendable. */
export function planReserve(state: CreditState, request: ReserveRequest, now: Date): ReservePlan {
  const existing = state.reservations.find(r => r.requestId === request.requestId);
  // A retry after a write whose answer was lost: the hold is already there.
  if (existing) return { ok: true, reservation: existing, mutation: null };
  if (state.disputes.length > 0) return { ok: false, code: 'suspended' };
  if (state.debtMicros > 0) return { ok: false, code: 'settle_balance' };
  const draft = new Draft(state);
  const free = draft.free(now);
  const spendable = free.reduce((sum, entry) => sum + entry.micros, 0);
  if (request.exact && spendable < request.lotMicros) return { ok: false, code: 'insufficient_credit', balanceMicros: spendable, requiredMicros: request.lotMicros };
  let left = Math.min(request.lotMicros, spendable);
  if (left === 0) return { ok: true, reservation: null, mutation: null };
  const holds: Hold[] = [];
  for (const { lot, micros } of free) {
    if (left === 0) break;
    const take = Math.min(left, micros);
    holds.push({ lotId: lot.lotId, micros: take });
    left -= take;
  }
  const reservation: Reservation = {
    requestId: request.requestId, createdAt: now.toISOString(), periodKey: request.periodKey, allowanceMicros: request.allowanceMicros,
    holds, totalMicros: holds.reduce((sum, hold) => sum + hold.micros, 0),
    workload: request.workload, modelId: request.modelId, requestBytes: request.requestBytes, maxTokens: request.maxTokens, appVersion: request.appVersion,
  };
  draft.reserve = reservation;
  return { ok: true, reservation, mutation: draft.finish() };
}

/** How one request's billed cost was paid. */
export interface Split {
  /** Counted against the monthly allowance, including any part past it that no lot was held for. */
  allowanceMicros: number;
  /** Taken from top-up lots. */
  topupMicros: number;
  /** Cost beyond what was held, for a request with no allowance: absorbed by JARVIS, charged to nobody, and flagged. */
  unfundedMicros: number;
  /** Held cost that no lot could pay, because a refund or a lost dispute took the credit meanwhile: owed by the user. */
  debtMicros: number;
  /** What each lot paid; one entry per lot. */
  lots: Hold[];
}

/**
 * A settlement: the writes, how the cost was paid, and `creditCentsE8`, the HK$ value of the part paid by top-up
 * credit or owed (see centsE8): each lot's part at that lot's rate, a debt at the rate of the lot it is recorded
 * against. The reader adds the rest of the cost at the period's rate and rounds once.
 */
export interface Settled { mutation: Mutation; split: Split; creditCentsE8: number }

/**
 * Settles a request: the allowance first (up to what was fixed at admission), then the held lots in order, and
 * the rest of each hold is released. The lots together are never debited beyond the reservation, and each held
 * lot is debited for at most what this request held on it and never below zero.
 *
 * A refund or a lost dispute may have taken credit this request was holding (provisional default 6). The part
 * of the cost its held lots can no longer pay then comes from credit no request is holding, in spend order, and
 * whatever is still missing becomes a debt with its own ledger line, notice and flag.
 *
 * Returns null when the reservation no longer exists (already settled, released or swept).
 */
export function planSettle(state: CreditState, requestId: string, billedMicros: number, now: Date): Settled | null {
  const reservation = state.reservations.find(r => r.requestId === requestId);
  if (!reservation) return null;
  whole(billedMicros, 'billedMicros');
  const at = now.toISOString();
  const draft = new Draft(state);
  const fromAllowance = Math.min(billedMicros, reservation.allowanceMicros);
  let left = Math.min(billedMicros - fromAllowance, reservation.totalMicros);
  const beyond = billedMicros - fromAllowance - left;
  const paid = new Map<string, number>();
  const debit = (lotId: string, micros: number): void => {
    draft.edit(lotId).remainingMicros -= micros;
    paid.set(lotId, (paid.get(lotId) ?? 0) + micros);
    left -= micros;
  };
  /** The first held lot that could not pay its part: the debt, if there is one, is recorded against it. */
  let shortLot: Lot | null = null;
  for (const hold of reservation.holds) {
    if (left === 0) break;
    const lot = draft.peek(hold.lotId)!;
    const wanted = Math.min(left, hold.micros);
    const take = Math.min(wanted, lot.remainingMicros);
    if (take < wanted) shortLot ??= lot;
    if (take > 0) debit(lot.lotId, take);
  }
  // From here the request holds nothing, so what its own holds did not use counts as free credit.
  draft.drop(requestId);
  let debtMicros = 0;
  if (left > 0 && shortLot) {
    const free = draft.free(now);
    const short = shortOfHold(left, free.reduce((sum, entry) => sum + entry.micros, 0));
    let fromFree = short.fromFreeMicros;
    for (const { lot, micros } of free) {
      if (fromFree === 0) break;
      const take = Math.min(fromFree, micros);
      debit(lot.lotId, take);
      fromFree -= take;
    }
    debtMicros = short.debtMicros;
    left -= debtMicros;
    if (debtMicros > 0) {
      const hkdCents = microsToHkdCents(debtMicros, shortLot.rateE4);
      draft.debtMicros += debtMicros;
      draft.history.push({ kind: 'debt', at, ref: requestId, lotId: shortLot.lotId, usdMicros: debtMicros, hkdCents, sourceId: requestId });
      draft.notices.push({ kind: 'debt', at, ref: requestId, lotId: shortLot.lotId, hkdCents, takenHkdCents: 0, debtMicros, debtHkdCents: hkdCents });
      draft.flags.push({ kind: 'debt_recorded', ref: requestId, at, details: { requestId, lotId: shortLot.lotId, debtMicros } });
    }
  }
  const lots: Hold[] = [...paid].map(([lotId, micros]) => ({ lotId, micros }));
  const topupMicros = lots.reduce((sum, hold) => sum + hold.micros, 0);
  const creditCentsE8 = lots.reduce((sum, hold) => sum + centsE8(hold.micros, draft.peek(hold.lotId)!.rateE4), 0) + (debtMicros > 0 ? centsE8(debtMicros, shortLot!.rateE4) : 0);
  const over = beyondHold(beyond, reservation.allowanceMicros);
  if (over.absorbedMicros > 0) draft.flags.push({ kind: 'unfunded_spend', ref: requestId, at, details: { requestId, billedMicros, heldMicros: reservation.totalMicros, unfundedMicros: over.absorbedMicros } });
  draft.payDebt(now, requestId);
  return { mutation: draft.finish(), split: { allowanceMicros: fromAllowance + over.allowanceMicros, topupMicros, unfundedMicros: over.absorbedMicros, debtMicros, lots }, creditCentsE8 };
}

/** Releases a request's hold without charging anything (the model was never reached, or it produced nothing). */
export function planRelease(state: CreditState, requestId: string, now: Date): Mutation | null {
  if (!state.reservations.some(r => r.requestId === requestId)) return null;
  const draft = new Draft(state);
  draft.drop(requestId);
  draft.payDebt(now, requestId);
  return draft.finish();
}

/** A hold older than this belongs to a request that can no longer be running (the proxy's limit is 300 seconds). */
export const STALE_RESERVATION_MS = 15 * 60_000;

export const isStale = (reservation: Reservation, now: Date): boolean => now.getTime() - time(reservation.createdAt) >= STALE_RESERVATION_MS;

/**
 * Resolves a hold left by a request that crashed or timed out: charges the given estimate as a settlement would
 * and flags it. `absorbedMaxMicros` is the most JARVIS may have absorbed by charging only the estimate (the
 * request's maximum bill less the estimate); the real figure is unknown, because the reply was never seen.
 * Null when the reservation is gone or not yet stale.
 */
export function planSweep(state: CreditState, requestId: string, estimatedMicros: number, absorbedMaxMicros: number, now: Date): (Settled & { reservation: Reservation }) | null {
  const reservation = state.reservations.find(r => r.requestId === requestId);
  if (!reservation || !isStale(reservation, now)) return null;
  whole(absorbedMaxMicros, 'absorbedMaxMicros');
  // The request finished and its real cost was kept: it is settled at that cost, exactly as the proxy would have.
  if (reservation.knownCost) return { ...planSettle(state, requestId, reservation.knownCost.billedMicros, now)!, reservation };
  const settled = planSettle(state, requestId, estimatedMicros, now)!;
  settled.mutation.flags.push({ kind: 'stale_reservation', ref: requestId, at: now.toISOString(), details: { requestId, heldMicros: reservation.totalMicros, estimatedMicros, absorbedMaxMicros, createdAt: reservation.createdAt } });
  return { ...settled, reservation };
}

/**
 * Resolves a stale hold whose request already has a usage row: the request was recorded, so it is not charged
 * again. The hold is released whole and the founder is flagged, because no path is known to leave such a hold.
 * Null when the reservation is gone or not yet stale.
 */
export function planReleaseRecorded(state: CreditState, requestId: string, now: Date): Mutation | null {
  const reservation = state.reservations.find(r => r.requestId === requestId);
  if (!reservation || !isStale(reservation, now)) return null;
  const draft = new Draft(state);
  draft.drop(requestId);
  draft.payDebt(now, requestId);
  draft.flags.push({ kind: 'hold_already_recorded', ref: requestId, at: now.toISOString(), details: { requestId, heldMicros: reservation.totalMicros, createdAt: reservation.createdAt } });
  return draft.finish();
}

export interface Purchase {
  /** The Checkout session id. */
  lotId: string;
  paymentIntentId: string | null;
  hkdPaidCents: number;
  rateE4: number;
  purchasedAt: string;
  expiryMonths: number;
}

/**
 * Creates the lot for a paid session. Null when the lot exists already (the same event again, or the other
 * paid event of the same session). A debt is paid first; the rest becomes the lot's credit.
 */
export function planPurchase(state: CreditState, purchase: Purchase, now: Date): Mutation | null {
  if (state.lots.some(lot => lot.lotId === purchase.lotId)) return null;
  const usdMicros = hkdCentsToMicros(purchase.hkdPaidCents, purchase.rateE4);
  if (usdMicros <= 0) throw new RangeError('a purchase must buy some credit');
  const draft = new Draft(state);
  const debtPaid = Math.min(draft.debtMicros, usdMicros);
  draft.add({
    lotId: purchase.lotId, paymentIntentId: purchase.paymentIntentId, hkdPaidCents: purchase.hkdPaidCents, rateE4: purchase.rateE4,
    usdMicros, remainingMicros: usdMicros - debtPaid, refundedCents: 0, refundedMicros: 0, unrefundedCents: 0, expiredMicros: 0, expiredReturnedMicros: 0,
    debtPaidMicros: debtPaid, purchasedAt: purchase.purchasedAt, expiresAt: addMonths(purchase.purchasedAt, purchase.expiryMonths),
  });
  draft.history.push({ kind: 'purchase', at: purchase.purchasedAt, ref: purchase.lotId, lotId: purchase.lotId, usdMicros, hkdCents: purchase.hkdPaidCents, sourceId: purchase.lotId });
  if (debtPaid > 0) {
    draft.debtMicros -= debtPaid;
    draft.history.push({ kind: 'debt_settlement', at: now.toISOString(), ref: `${purchase.lotId}#${purchase.lotId}`, lotId: purchase.lotId, usdMicros: debtPaid, hkdCents: microsToHkdCents(debtPaid, purchase.rateE4), sourceId: purchase.lotId });
  }
  return draft.finish();
}

export interface Deduction {
  /** The Stripe refund id, or the dispute id for a lost dispute. */
  refundId: string;
  kind: 'refund' | 'dispute_lost';
  lotId: string;
  hkdCents: number;
}

/**
 * Removes the credit a refund (or a lost dispute) paid back, converted at the lot's own rate. From the lot
 * first; what the lot no longer has comes from the user's other lots, earliest expiry first; what is still
 * missing becomes a debt. Credit is taken whether or not a request in flight is holding it (provisional
 * default 6): such a request is dealt with when it settles.
 *
 * Credit that an earlier refund of this lot removed before failing at Stripe is used first: those cents were
 * taken once already and the money never left, so this refund removes credit only for what is beyond them.
 * The ledger line carries that part alone (nothing, when the earlier removal covers the whole refund); the
 * notice carries the whole refund, which is what reached the customer.
 */
function deduct(draft: Draft, deduction: Deduction, now: Date): void {
  const at = now.toISOString();
  const lot = draft.edit(deduction.lotId);
  const reusedCents = Math.min(deduction.hkdCents, lot.unrefundedCents);
  lot.unrefundedCents -= reusedCents;
  const freshCents = deduction.hkdCents - reusedCents;
  const refundedCents = lot.refundedCents + freshCents;
  if (refundedCents > lot.hkdPaidCents) {
    draft.flags.push({ kind: 'refund_exceeds_purchase', ref: deduction.refundId, at, details: { refundId: deduction.refundId, lotId: lot.lotId, hkdCents: deduction.hkdCents, alreadyRefundedCents: lot.refundedCents, hkdPaidCents: lot.hkdPaidCents } });
  }
  const counted = Math.min(refundedCents, lot.hkdPaidCents);
  const countedCents = reusedCents + counted - lot.refundedCents;
  // Worked out on the running total, so partial refunds that add up to the whole purchase remove exactly the whole credit.
  const target = counted === lot.hkdPaidCents ? lot.usdMicros : hkdCentsToMicros(counted, lot.rateE4);
  const usdMicros = target - lot.refundedMicros;
  const held = draft.held();
  const fromLot = Math.min(usdMicros, refundTakeable(lot.remainingMicros, held.get(lot.lotId) ?? 0));
  lot.remainingMicros -= fromLot;
  // Credit that expired unused was never spent: a refund of it takes nothing from the rest of the balance.
  const fromExpired = Math.min(usdMicros - fromLot, lot.expiredMicros - lot.expiredReturnedMicros);
  lot.expiredReturnedMicros += fromExpired;
  lot.refundedCents = counted;
  lot.refundedMicros = target;
  draft.history.push({ kind: deduction.kind === 'refund' ? 'refund' : 'dispute_lost', at, ref: deduction.refundId, lotId: lot.lotId, usdMicros, hkdCents: freshCents, sourceId: deduction.refundId });

  let shortfall = usdMicros - fromLot - fromExpired;
  let fromOthers = 0;
  for (const other of spendOrder(draft.all(), now)) {
    if (shortfall === 0) break;
    if (other.lotId === lot.lotId) continue;
    const take = Math.min(shortfall, refundTakeable(other.remainingMicros, held.get(other.lotId) ?? 0));
    if (take === 0) continue;
    draft.edit(other.lotId).remainingMicros -= take;
    shortfall -= take;
    fromOthers += take;
    draft.history.push({ kind: 'refund_shortfall', at, ref: `${deduction.refundId}#${other.lotId}`, lotId: other.lotId, usdMicros: take, hkdCents: microsToHkdCents(take, other.rateE4), sourceId: deduction.refundId });
  }
  if (shortfall > 0) {
    draft.debtMicros += shortfall;
    draft.history.push({ kind: 'debt', at, ref: deduction.refundId, lotId: lot.lotId, usdMicros: shortfall, hkdCents: microsToHkdCents(shortfall, lot.rateE4), sourceId: deduction.refundId });
    draft.flags.push({ kind: 'debt_recorded', ref: deduction.refundId, at, details: { refundId: deduction.refundId, lotId: lot.lotId, debtMicros: shortfall } });
  }
  draft.refund = {
    refundId: deduction.refundId, kind: deduction.kind, lotId: lot.lotId, hkdCents: deduction.hkdCents, countedCents, reusedCents, usdMicros,
    fromLotMicros: fromLot, fromExpiredMicros: fromExpired, fromOtherLotsMicros: fromOthers, debtMicros: shortfall, appliedAt: at,
  };
  draft.notices.push({
    kind: deduction.kind === 'refund' ? 'refund' : 'dispute_lost', at, ref: deduction.refundId, lotId: lot.lotId, hkdCents: deduction.hkdCents,
    takenHkdCents: microsToHkdCents(fromOthers, lot.rateE4), debtMicros: shortfall, debtHkdCents: microsToHkdCents(shortfall, lot.rateE4),
  });
}

/** Applies a refund once. `applied` says whether the refund's record exists already; null means nothing to write. */
export function planRefund(state: CreditState, deduction: Deduction, applied: boolean, now: Date): Mutation | null {
  if (applied) return null;
  if (!state.lots.some(lot => lot.lotId === deduction.lotId)) throw new Error('refund for a lot that does not exist');
  whole(deduction.hkdCents, 'hkdCents');
  const draft = new Draft(state);
  deduct(draft, deduction, now);
  return draft.finish();
}

/**
 * A refund whose credit was already taken back has failed or been cancelled at Stripe: the money stayed with
 * JARVIS and the credit stays removed (provisional default 2). The user is told with a notice, the founder with
 * a flag, and the record is marked so that this happens once however often Stripe reports it.
 *
 * The cents the refund stood for are remembered on the lot as removed but not refunded, so that when the refund
 * is issued again (under a new id) its credit is not taken a second time: see `deduct`.
 *
 * Null when there is nothing to do: the refund was never applied, is marked already, or is the deduction of a
 * lost dispute.
 */
export function planRefundFailed(state: CreditState, record: RefundRecord | null, status: string, now: Date): Mutation | null {
  if (!record || record.kind !== 'refund' || record.failedAt !== undefined) return null;
  const at = now.toISOString();
  const draft = new Draft(state);
  const unrefundedCents = draft.peek(record.lotId) ? (draft.edit(record.lotId).unrefundedCents += record.countedCents) : 0;
  draft.refundFailed = { ...record, failedAt: at };
  draft.notices.push({ kind: 'refund_failed', at, ref: record.refundId, lotId: record.lotId, hkdCents: record.hkdCents, takenHkdCents: 0, debtMicros: 0, debtHkdCents: 0 });
  draft.flags.push({ kind: 'refund_reversed', ref: record.refundId, at, details: { refundId: record.refundId, lotId: record.lotId, status, hkdCents: record.hkdCents, usdMicros: record.usdMicros, unrefundedCents } });
  return draft.finish();
}

/**
 * A succeeded report of a refund that Stripe has since reported as failed or cancelled (events can arrive in
 * any order): nothing is deducted, because the money never left. The founder is flagged, once: `flagged` says
 * whether that was done already, and then there is nothing to write.
 */
export function planRefundSkipped(state: CreditState, deduction: Deduction, status: string, flagged: boolean, now: Date): Mutation | null {
  if (flagged) return null;
  const draft = new Draft(state);
  draft.flags.push({ kind: 'refund_not_applied', ref: deduction.refundId, at: now.toISOString(), details: { refundId: deduction.refundId, lotId: deduction.lotId, status, hkdCents: deduction.hkdCents } });
  return draft.finish();
}

export interface DisputeEvent { disputeId: string; lotId: string; hkdCents: number }

/**
 * A dispute was opened: JARVIS AI is suspended for the user until it closes. Nothing happens when the dispute
 * is known already, open or closed (the same event again, or `created` arriving after `closed`).
 */
export function planDisputeOpened(state: CreditState, event: DisputeEvent, known: DisputeRecord | null, now: Date): Mutation | null {
  if (known) return null;
  const at = now.toISOString();
  const draft = new Draft(state);
  if (!draft.disputes.includes(event.disputeId)) draft.disputes.push(event.disputeId);
  draft.dispute = { disputeId: event.disputeId, lotId: event.lotId, hkdCents: event.hkdCents, status: 'open', openedAt: at, closedAt: null };
  draft.history.push({ kind: 'dispute_opened', at, ref: event.disputeId, lotId: event.lotId, usdMicros: 0, hkdCents: event.hkdCents, sourceId: event.disputeId });
  draft.notices.push({ kind: 'dispute_opened', at, ref: event.disputeId, lotId: event.lotId, hkdCents: event.hkdCents, takenHkdCents: 0, debtMicros: 0, debtHkdCents: 0 });
  draft.flags.push({ kind: 'dispute_opened', ref: event.disputeId, at, details: { disputeId: event.disputeId, lotId: event.lotId, hkdCents: event.hkdCents } });
  return draft.finish();
}

/**
 * A dispute closed: the suspension ends. Lost is treated as a refund of the disputed amount; won and
 * warning_closed change no credit. Nothing happens when the dispute is closed already.
 */
export function planDisputeClosed(state: CreditState, event: DisputeEvent & { outcome: Exclude<DisputeStatus, 'open'> }, known: DisputeRecord | null, deducted: boolean, now: Date): Mutation | null {
  if (known && known.status !== 'open') return null;
  const at = now.toISOString();
  const draft = new Draft(state);
  draft.disputes = draft.disputes.filter(id => id !== event.disputeId);
  draft.dispute = { disputeId: event.disputeId, lotId: event.lotId, hkdCents: event.hkdCents, status: event.outcome, openedAt: known?.openedAt ?? null, closedAt: at };
  if (event.outcome === 'lost') {
    // The deduction writes the ledger line and the notice for a lost dispute.
    if (!deducted) deduct(draft, { refundId: event.disputeId, kind: 'dispute_lost', lotId: event.lotId, hkdCents: event.hkdCents }, now);
    draft.flags.push({ kind: 'dispute_lost', ref: event.disputeId, at, details: { disputeId: event.disputeId, lotId: event.lotId, hkdCents: event.hkdCents } });
  } else {
    draft.history.push({ kind: 'dispute_won', at, ref: event.disputeId, lotId: event.lotId, usdMicros: 0, hkdCents: event.hkdCents, sourceId: event.disputeId });
    draft.notices.push({ kind: 'dispute_won', at, ref: event.disputeId, lotId: event.lotId, hkdCents: event.hkdCents, takenHkdCents: 0, debtMicros: 0, debtHkdCents: 0 });
  }
  return draft.finish();
}

/**
 * Zeroes one lot whose expiry has passed, the earliest first, and writes its audit line and its notice. One lot
 * per call, so the write is the same small size however many lots have expired; the caller repeats it until
 * this returns null. A lot a request in flight is holding is left for the next run: it cannot be spent by a new
 * request either way.
 */
export function planExpiry(state: CreditState, now: Date): Mutation | null {
  const draft = new Draft(state);
  const held = draft.held();
  const [stored] = state.lots
    .filter(lot => isExpired(lot, now) && lot.remainingMicros > 0 && (held.get(lot.lotId) ?? 0) === 0)
    .sort((a, b) => time(a.expiresAt) - time(b.expiresAt) || (a.lotId < b.lotId ? -1 : 1));
  if (!stored) return null;
  const at = now.toISOString();
  const lot = draft.edit(stored.lotId);
  const expired = lot.remainingMicros;
  const hkdCents = microsToHkdCents(expired, lot.rateE4);
  lot.expiredMicros += expired;
  lot.remainingMicros = 0;
  draft.history.push({ kind: 'expiry', at, ref: lot.lotId, lotId: lot.lotId, usdMicros: expired, hkdCents, sourceId: lot.lotId });
  draft.notices.push({ kind: 'expiry', at, ref: lot.lotId, lotId: lot.lotId, hkdCents, takenHkdCents: 0, debtMicros: 0, debtHkdCents: 0 });
  return draft.finish();
}
