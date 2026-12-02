import type Stripe from 'stripe';
import {
  CreditTooLargeError, applyRefund, clearPending, closeDispute, failRefund, findLot, holdPending, markRefundFailed, openDispute, pendingFor, putFlag,
  recordPurchase,
} from '../ai-proxy/credit-store';
import type { CreditStore, Pending } from '../ai-proxy/credit-store';
import { lotRateE4, refundStep } from '../ai-proxy/credits';
import type { Flag, FlagKind } from '../ai-proxy/credits';
import { objectId, userRow } from '../stripe-checkout/billing';
import { credits, topUpConfig, topUpPrices } from '../stripe-checkout/topup-config';

/**
 * Stripe events about prepaid top-up credit: a paid Checkout session creates a lot, a refund or a lost dispute
 * takes credit back, an open dispute suspends JARVIS AI for the user.
 *
 * Amounts come only from what Stripe reports (the session's currency, total and Price; the refund's or dispute's
 * amount), never from metadata. Each handler can run any number of times for the same event, and in any order
 * with the others: the ledger applies a session, a refund id and a dispute id at most once.
 *
 * A failure throws, so the webhook answers non-2xx and Stripe sends the event again. Something that will never
 * succeed (a paid session that matches no pack, a change too large for one database transaction) is recorded as
 * a flag for the founder and acknowledged.
 */

const flag = (kind: FlagKind, ref: string, at: Date, details: Flag['details']): Flag => ({ kind, ref, at: at.toISOString(), details });

/**
 * Applies an event to the lot it belongs to.
 *
 * A refund or lost dispute that would have to take credit from more lots than one database transaction can
 * write (about 45) can never be applied as it is, however often Stripe sends it. Nothing is changed, the
 * founder is flagged and the event is acknowledged: the founder settles it by hand.
 */
async function apply(store: CreditStore, target: { userId: string; lotId: string }, pending: Pending, now: Date): Promise<void> {
  const { userId, lotId } = target;
  try {
    if (pending.kind === 'refund') await applyRefund(store, userId, { refundId: pending.id, kind: 'refund', lotId, hkdCents: pending.hkdCents }, now);
    else if (pending.kind === 'dispute_opened') await openDispute(store, userId, { disputeId: pending.id, lotId, hkdCents: pending.hkdCents }, now);
    else await closeDispute(store, userId, { disputeId: pending.id, lotId, hkdCents: pending.hkdCents, outcome: pending.outcome }, now);
  } catch (error) {
    if (!(error instanceof CreditTooLargeError)) throw error;
    await putFlag(store, userId, flag('change_too_large', pending.id, now, { kind: pending.kind, id: pending.id, lotId, hkdCents: pending.hkdCents, writes: error.writes }));
  }
}

/**
 * Applies a refund or dispute to its payment's lot, or keeps it until that lot exists. Stripe does not promise
 * the order of events, so a refund can arrive before the session that paid for it.
 */
async function applyOrHold(store: CreditStore, paymentIntentId: string, pending: Pending, now: Date): Promise<void> {
  let target = await findLot(store, paymentIntentId);
  if (!target) {
    if (await holdPending(store, paymentIntentId, pending, now)) return;
    // The lot was created between the two calls.
    target = await findLot(store, paymentIntentId);
    if (!target) throw new Error('credit lot pointer missing');
  }
  await apply(store, target, pending, now);
}

/** Applies whatever arrived before the lot. Run after every paid event, so a failure here is finished by the retry. */
async function drainPending(store: CreditStore, paymentIntentId: string, target: { userId: string; lotId: string }, now: Date): Promise<void> {
  for (const pending of await pendingFor(store, paymentIntentId)) {
    await apply(store, target, pending, now);
    await clearPending(store, paymentIntentId, pending);
  }
}

async function paidSession(stripe: Stripe, event: Stripe.Event, sessionId: string, now: Date): Promise<void> {
  // The event is only a signal: the session is read again, with its line items, and that is what counts.
  const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['line_items'] });
  if (session.mode !== 'payment') return;
  // The Stripe account is shared: a one-time payment for another product is not ours to act on.
  if (session.metadata?.project !== 'jarvis' || session.metadata?.kind !== 'topup') return;
  // An unpaid session creates nothing: a delayed payment method reports `completed` first and pays (or fails) later.
  if (session.payment_status !== 'paid') return;

  const config = await topUpConfig();
  const prices = topUpPrices(config.topUpPacksHkd);
  const store = credits();
  const userId = session.client_reference_id ?? '';
  const customer = objectId(session.customer as string | { id: string } | null);
  const paymentIntentId = objectId(session.payment_intent as string | { id: string } | null);
  const items = session.line_items?.data ?? [];
  const priceId = items.length === 1 ? items[0].price?.id : undefined;
  const pack = [...prices.entries()].find(([, id]) => id === priceId)?.[0];

  let reason: string | null = null;
  if (!userId || session.metadata.userId !== userId) reason = 'user';
  else if (!customer || (await userRow(userId)).stripeCustomerId !== customer) reason = 'customer';
  else if (!paymentIntentId) reason = 'payment_intent';
  else if (session.currency !== 'hkd') reason = 'currency';
  else if (pack === undefined || items[0].quantity !== 1) reason = 'price';
  else if (session.amount_total !== pack * 100) reason = 'amount';
  if (reason !== null) {
    // Money was received that is not exactly one pack for one known user. No credit is created; the founder decides.
    await putFlag(store, userId || null, flag('payment_mismatch', session.id, now, {
      sessionId: session.id, reason, amountTotal: session.amount_total ?? null, currency: session.currency ?? null, priceId: priceId ?? null,
    }));
    return;
  }

  await recordPurchase(store, userId, {
    lotId: session.id, paymentIntentId, hkdPaidCents: session.amount_total!, rateE4: lotRateE4(config.hkdPerUsdE4, session.metadata.rate),
    // When Stripe says the payment was made, not when this delivery arrived.
    purchasedAt: new Date(event.created * 1000).toISOString(), expiryMonths: config.creditExpiryMonths,
  }, now);
  await drainPending(store, paymentIntentId!, { userId, lotId: session.id }, now);
}

async function refundEvent(refund: Stripe.Refund, now: Date): Promise<void> {
  const paymentIntentId = objectId(refund.payment_intent as string | { id: string } | null);
  // Top-ups are paid through a payment intent and in HK$. Anything else on this shared account is another product's.
  if (!paymentIntentId) return;
  const store = credits();
  const step = refundStep(refund.status);
  if (step === 'deduct') {
    const target = await findLot(store, paymentIntentId);
    if (refund.currency !== 'hkd') {
      if (target) await putFlag(store, target.userId, flag('currency_mismatch', refund.id, now, { refundId: refund.id, lotId: target.lotId, currency: refund.currency, amount: refund.amount }));
      return;
    }
    await applyOrHold(store, paymentIntentId, { kind: 'refund', id: refund.id, hkdCents: refund.amount }, now);
    return;
  }
  if (step !== 'failed') return;
  // A refund that did not go through. First it is remembered as failed, so that a succeeded report of it that
  // arrives late (or is still waiting for its lot) is never applied. If it was waiting for its lot it is dropped.
  // If its credit was already taken back, the money stayed with JARVIS but the credit has not returned to the
  // user: the user gets a notice, the founder a flag, and the founder decides. Nothing is given back here.
  await markRefundFailed(store, paymentIntentId, refund.id, String(refund.status), now);
  const target = await findLot(store, paymentIntentId);
  if (!target) {
    await clearPending(store, paymentIntentId, { kind: 'refund', id: refund.id, hkdCents: refund.amount });
    return;
  }
  await failRefund(store, target.userId, refund.id, String(refund.status), now);
}

async function disputeEvent(type: 'charge.dispute.created' | 'charge.dispute.closed', dispute: Stripe.Dispute, now: Date): Promise<void> {
  const paymentIntentId = objectId(dispute.payment_intent as string | { id: string } | null);
  if (!paymentIntentId) return;
  const store = credits();
  if (dispute.currency !== 'hkd') {
    const target = await findLot(store, paymentIntentId);
    if (target) await putFlag(store, target.userId, flag('currency_mismatch', dispute.id, now, { disputeId: dispute.id, lotId: target.lotId, currency: dispute.currency, amount: dispute.amount }));
    return;
  }
  const base = { id: dispute.id, hkdCents: dispute.amount };
  if (type === 'charge.dispute.created') {
    await applyOrHold(store, paymentIntentId, { kind: 'dispute_opened', ...base }, now);
    return;
  }
  if (dispute.status === 'lost' || dispute.status === 'won' || dispute.status === 'warning_closed') {
    await applyOrHold(store, paymentIntentId, { kind: 'dispute_closed', ...base, outcome: dispute.status }, now);
    return;
  }
  // Closed with a status this code does not know: the user stays suspended until the founder has looked.
  const target = await findLot(store, paymentIntentId);
  if (target) await putFlag(store, target.userId, flag('dispute_status_unknown', dispute.id, now, { disputeId: dispute.id, lotId: target.lotId, status: dispute.status }));
}

/** Handles the event if it is about top-up credit. False means it is not, and the caller carries on as before. */
export async function creditEvent(stripe: Stripe, event: Stripe.Event, now: Date = new Date()): Promise<boolean> {
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
    case 'checkout.session.async_payment_failed':
      // Subscription sessions stay with the subscription code.
      if (event.data.object.mode !== 'payment') return false;
      // A failed delayed payment creates nothing; the read inside finds the session unpaid.
      await paidSession(stripe, event, event.data.object.id, now);
      return true;
    case 'refund.created':
    case 'refund.updated':
    case 'refund.failed':
      await refundEvent(event.data.object, now);
      return true;
    case 'charge.dispute.created':
    case 'charge.dispute.closed':
      await disputeEvent(event.type, event.data.object, now);
      return true;
    default:
      return false;
  }
}
