// Free JARVIS AI test credit, and what an account without credit can do.
// Automatic trials are off: credit is given only when the founder approves
// a request (POST /me/ai-access-request, commands::payments::
// jarvis_ai_request_access). The server records one request per 24 hours
// and answers only that it is recorded. Nothing here says when, whether or
// how much credit is given, and no amount is worked out on this Mac.
import { invoke } from '@tauri-apps/api/core';
import { NOT_SIGNED_IN } from './account.ts';
import type { MessageKey, UiLocale } from '../i18n/catalog.ts';
import type { JarvisAiCredit } from './jarvis-ai-service.ts';
import { dayLabel, owedLabel, owes, topUpBlocked } from '../settings/jarvis-credit-view.ts';

type Text = (en: string, zh: string) => string;
type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

/** Mirrors payments::credit::AccessRequest. */
export interface AccessReply { requested_at: string | null }

/** How a request for test credit ended. */
export type AccessOutcome =
  | { kind: 'sent'; at: string | null }
  | { kind: 'already'; at: string }
  | { kind: 'signed_out' }
  | { kind: 'failed' };

/**
 * A recorded time this much before the click is a request sent earlier:
 * within 24 hours the server keeps the first one and answers with its time.
 * The margin allows for this Mac's clock being a little off the server's.
 */
export const EARLIER_REQUEST_MS = 5 * 60_000;

/** The top-up first-run setup offers: the smallest pack on sale. */
export const FIRST_RUN_PACK_HKD = 50;

/** What the server's reply means, for a request made at `askedAt` on this Mac's clock. */
export function accessOutcome(reply: AccessReply | null | undefined, askedAt: number): AccessOutcome {
  const at = typeof reply?.requested_at === 'string' ? reply.requested_at : null;
  const time = at ? Date.parse(at) : Number.NaN;
  if (at === null || Number.isNaN(time)) return { kind: 'sent', at: null };
  return time < askedAt - EARLIER_REQUEST_MS ? { kind: 'already', at } : { kind: 'sent', at };
}

/** Sends the request for the signed-in account. Never rejects: every ending is an outcome to word. */
export async function requestTestCredit(now: () => number = Date.now, send: () => Promise<AccessReply> = () => invoke<AccessReply>('jarvis_ai_request_access')): Promise<AccessOutcome> {
  const askedAt = now();
  try {
    return accessOutcome(await send(), askedAt);
  } catch (error) {
    return String(error) === NOT_SIGNED_IN ? { kind: 'signed_out' } : { kind: 'failed' };
  }
}

/** What the request action shows: its button, or the line saying a request was sent; a failure keeps the button. */
export interface AccessView { button: boolean; line: string | null; alert: boolean }

/** First-run setup adds how to carry on there: choose JARVIS AI again once approved, or skip and finish setup. */
export function accessView(credit: JarvisAiCredit | null | undefined, outcome: AccessOutcome | null, locale: UiLocale, t: Translate, place: 'settings' | 'first_run' = 'settings'): AccessView {
  if (outcome?.kind === 'sent') return { button: false, line: t(place === 'first_run' ? 'testCreditSentFirstRun' : 'testCreditSent'), alert: false };
  if (outcome?.kind === 'already') return { button: false, line: t('testCreditAlready', { date: dayLabel(outcome.at, locale) }), alert: false };
  if (credit?.access_requested_at) return { button: false, line: t('testCreditSentOn', { date: dayLabel(credit.access_requested_at, locale) }), alert: false };
  if (outcome?.kind === 'signed_out') return { button: true, line: t('testCreditSignedOut'), alert: true };
  if (outcome?.kind === 'failed') return { button: true, line: t('testCreditFailed'), alert: true };
  return { button: true, line: null, alert: false };
}

/** What first-run setup offers after JARVIS AI refused its test request with `code`. */
export interface CreditActions { request: boolean; topUp: boolean; owed: string | null }

/**
 * No credit to use: request free test credit, or top up. An amount owing:
 * only a top-up, with the amount as the server reports it. A suspended
 * account: neither. Any other refusal: nothing here (its line says why).
 */
export function firstRunActions(code: string | null, credit: JarvisAiCredit | null | undefined, text: Text): CreditActions | null {
  if (credit?.state === 'suspended') return null;
  const topUp = !credit || topUpBlocked(credit, text) === null;
  switch (code) {
    case 'not_entitled': case 'credit_used': case 'cap_reached': case 'insufficient_credit':
      return { request: true, topUp, owed: null };
    case 'settle_balance': {
      const owed = credit ? owedLabel(credit, text) : '–';
      return { request: false, topUp, owed: owed === '–' ? null : owed };
    }
    default:
      return null;
  }
}

/**
 * Whether Settings offers the request beside the top-ups: an account with
 * no allowance and no top-up balance, nothing owing and no suspension.
 */
export function settingsMayRequest(credit: JarvisAiCredit): boolean {
  if (credit.state === 'suspended' || owes(credit)) return false;
  if ((credit.balance?.usd_micros ?? 0) > 0) return false;
  return (credit.allowance?.included_usd_micros ?? credit.cap_micros) <= 0;
}
