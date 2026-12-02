// What the paywall gate shows, and the dated line under the plan in Settings.
// Pure functions of the account status, so they are tested without a window.

import type { AccountStatus } from './types';
import type { PaymentState } from './account-monitor';
import type { UiLocale } from '../i18n/catalog';
import { spendableBalance } from './jarvis-ai-service.ts';

export type GateScreen = 'checking' | 'sign-in' | 'offer' | 'waiting' | 'unconfirmed' | 'offline' | 'open';

/**
 * Which full-screen step a billing build shows; 'open' lets the app through.
 * `topUps` is whether this build offers the managed AI service that top-up
 * credit pays for: only then does credit count.
 */
export function gateScreen(status: AccountStatus | null, payment: PaymentState, topUps = false): GateScreen {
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
  if (topUps && spendableBalance(status.jarvis_ai)) return 'open';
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
