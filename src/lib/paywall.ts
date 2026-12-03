// What the paywall gate shows, and the dated line under the plan in Settings.
// Pure functions of the account status, so they are tested without a window.

import type { AccountStatus } from './types';
import type { PaymentState } from './account-monitor';
import type { UiLocale } from '../i18n/catalog';
import { spendableBalance } from './jarvis-ai-service.ts';

export type GateScreen = 'checking' | 'sign-in' | 'offer' | 'waiting' | 'unconfirmed' | 'offline' | 'open';

/**
 * How long credit the server last reported as spendable keeps the gate open
 * while the credit cannot be read: the same as a saved paid plan
 * (auth/cognito.rs OFFLINE_GRACE_SECS; a test keeps the two equal).
 */
export const OFFLINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** The last read in which the account's credit passed: when, and for which account. Kept in memory only. */
export interface CreditPass { email: string | null; at: number }

/**
 * The pass to keep after the account was read at `now`. A read from the
 * server that reported the credit decides: a pass now, or none. A read that
 * reported none (the server was not reached, or its credit read failed)
 * keeps the last pass of the same account. Signed out: none.
 */
export function keepCreditPass(last: CreditPass | null, status: AccountStatus, now: number): CreditPass | null {
  if (!status.available || !status.signed_in) return null;
  if (status.plan_checked === 'live' && status.jarvis_ai) return spendableBalance(status.jarvis_ai) ? { email: status.email, at: now } : null;
  return last && last.email === status.email ? last : null;
}

/** Whether a read that reported no credit is covered by the same account's pass, younger than the grace. */
function passHolds(status: AccountStatus, pass: CreditPass | null, now: number): boolean {
  if (!pass || pass.email !== status.email) return false;
  if (status.plan_checked === 'live' && status.jarvis_ai) return false;
  const age = now - pass.at;
  // A pass dated in the future (the clock moved back) vouches for nothing, as a saved plan does.
  return age >= 0 && age <= OFFLINE_GRACE_MS;
}

/**
 * Which full-screen step a billing build shows; 'open' lets the app through.
 * `topUps` is whether this build offers the managed AI service that top-up
 * credit pays for: only then does credit count. `pass` is the last read in
 * which the credit passed (keepCreditPass): a read that reports no credit
 * does not close the gate for as long as the plan's offline grace.
 */
export function gateScreen(status: AccountStatus | null, payment: PaymentState, topUps = false, pass: CreditPass | null = null, now = Date.now()): GateScreen {
  if (!status) return 'checking';
  // Free and dev builds carry no account settings and never show the gate.
  if (!status.available) return 'open';
  // Accounts without the paywall: signing in is optional (it is how JARVIS AI
  // is used) and no plan is sold, so nothing is asked for here.
  if (status.accounts_only === true) return 'open';
  if (!status.signed_in) return 'sign-in';
  if (status.tier === 'pro' || status.tier === 'team') return 'open';
  // Top-up credit the account can spend now lets it in without a plan, for
  // as long as there is some: the gate is back once the balance is at zero,
  // expired, or an amount is owing.
  if (topUps && (spendableBalance(status.jarvis_ai) || passHolds(status, pass, now))) return 'open';
  if (payment === 'waiting') return 'waiting';
  if (payment === 'unconfirmed') return 'unconfirmed';
  // No tier and nothing saved: the server could not be reached.
  if (status.plan_checked === 'none') return 'offline';
  return 'offer';
}

export interface PlanLine { key: 'planTrialEnds' | 'planRenews' | 'planEnds'; date: string }

/** The one dated line under the plan name in Settings, or null when there is none. */
export function planLine(status: AccountStatus): PlanLine | null {
  if (status.tier !== 'pro' && status.tier !== 'team') return null;
  if (status.subscription_status === 'trialing' && status.trial_ends_at) return { key: 'planTrialEnds', date: status.trial_ends_at };
  if (status.period_ends_at) return { key: status.cancel_at_period_end ? 'planEnds' : 'planRenews', date: status.period_ends_at };
  return null;
}

export function formatPlanDate(iso: string, locale: UiLocale): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(locale === 'zh-HK' ? 'zh-HK' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
