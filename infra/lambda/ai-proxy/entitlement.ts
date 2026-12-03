import type { AiConfig } from './config';
import { userHash, writeTrialLog } from './log';

export interface Grant {
  grantId: string;
  type: 'trial' | 'complimentary_pro';
  creditMicros: number;
  validFrom: string;
  validUntil: string;
  createdAt: string;
  /** Who made the grant: 'auto-trial' for the server, anything else for a person. */
  createdBy?: string;
  revokedAt?: string;
}

export type AiState = 'trial' | 'pro' | 'grant_trial' | 'complimentary' | 'suspended' | 'none';

export interface Plan {
  entitled: boolean;
  source: 'subscription' | 'grant' | null;
  state: AiState;
  periodKey: string | null;
  periodEndsAt: string | null;
  includedMicros: number;
  capMicros: number;
  /** True: stop at the cap. False: usage past includedMicros is billed, up to the cap. */
  hardStop: boolean;
  meterToStripe: boolean;
}

export type Denial = 'suspended' | 'not_entitled' | 'paused' | 'cap_reached' | 'trial_credit_used';

const HK_OFFSET_MS = 8 * 3_600_000;

const NONE: Plan = { entitled: false, source: null, state: 'none', periodKey: null, periodEndsAt: null, includedMicros: 0, capMicros: 0, hardStop: true, meterToStripe: false };

/** The Hong Kong calendar month containing now (UTC+8, no DST). */
export function hkMonth(now: Date): { key: string; endsAt: string } {
  const hk = new Date(now.getTime() + HK_OFFSET_MS);
  const year = hk.getUTCFullYear();
  const month = hk.getUTCMonth();
  return {
    key: `m${year}-${String(month + 1).padStart(2, '0')}`,
    endsAt: new Date(Date.UTC(year, month + 1, 1) - HK_OFFSET_MS).toISOString(),
  };
}

/** Newest grant that is not revoked and covers now; validUntil is exclusive. A grant without a valid credit is ignored (fail closed). */
export function activeGrant(grants: Grant[], now: Date): Grant | null {
  const t = now.getTime();
  let best: Grant | null = null;
  for (const g of grants) {
    if (g.revokedAt || !Number.isSafeInteger(g.creditMicros) || !(g.creditMicros > 0) || !(Date.parse(g.validFrom) <= t && t < Date.parse(g.validUntil))) continue;
    if (!best || Date.parse(g.createdAt) > Date.parse(best.createdAt)) best = g;
  }
  return best;
}

export function resolvePlan(meta: Record<string, unknown> | undefined, grants: Grant[], config: AiConfig, now: Date): Plan {
  if (meta?.aiSuspended === true) return { ...NONE, state: 'suspended' };
  const override = Number.isSafeInteger(meta?.aiCapMicros) && (meta!.aiCapMicros as number) > 0 ? (meta!.aiCapMicros as number) : null;

  const grant = activeGrant(grants, now);
  const subscription = subscriptionPlan(meta, config, now, override);
  // A subscription outranks a trial grant, so someone who starts paying is never held to what is left of a trial.
  // A complimentary grant still outranks the subscription.
  if (grant && !(grant.type === 'trial' && subscription)) {
    // A trial is one credit for the grant's whole life, so it is counted per grant and never refills.
    // Every other grant is a monthly allowance counted per Hong Kong month.
    const trial = grant.type === 'trial';
    const month = hkMonth(now);
    return {
      entitled: true, source: 'grant', state: trial ? 'grant_trial' : 'complimentary',
      periodKey: trial ? `g${grant.grantId}` : month.key,
      periodEndsAt: trial ? new Date(Date.parse(grant.validUntil)).toISOString() : month.endsAt,
      includedMicros: grant.creditMicros, capMicros: override ?? grant.creditMicros, hardStop: true, meterToStripe: false,
    };
  }

  return subscription ?? { ...NONE };
}

/** The plan a Stripe subscription gives, or null when it gives none. */
function subscriptionPlan(meta: Record<string, unknown> | undefined, config: AiConfig, now: Date, override: number | null): Plan | null {
  // Until subscriptionAccess is on, access is approved by hand: a subscription is treated as no subscription.
  const status = meta?.subscriptionStatus;
  if (!(config.subscriptionAccess && meta?.tier === 'pro' && (status === 'active' || status === 'trialing'))) return null;
  const { periodStartsAt, periodEndsAt } = meta;
  const month = hkMonth(now);
  const stripePeriod = typeof periodStartsAt === 'string' && typeof periodEndsAt === 'string';
  const periodKey = stripePeriod ? `s${periodStartsAt}` : month.key;
  const periodEnd = stripePeriod ? periodEndsAt : month.endsAt;
  if (status === 'trialing') {
    return {
      entitled: true, source: 'subscription', state: 'trial', periodKey, periodEndsAt: periodEnd,
      includedMicros: config.trialCreditMicros, capMicros: override ?? config.trialCreditMicros, hardStop: true, meterToStripe: false,
    };
  }
  return {
    entitled: true, source: 'subscription', state: 'pro', periodKey, periodEndsAt: periodEnd,
    includedMicros: config.includedMicros, capMicros: override ?? config.defaultCapMicros, hardStop: false, meterToStripe: true,
  };
}

/** Why a request must be refused, in priority order, or null when it may proceed. */
export function denial(plan: Plan, usedMicros: number, paused: boolean): Denial | null {
  if (plan.state === 'suspended') return 'suspended';
  if (!plan.entitled) return 'not_entitled';
  if (paused) return 'paused';
  if (usedMicros >= plan.capMicros) return plan.state === 'trial' || plan.state === 'grant_trial' ? 'trial_credit_used' : 'cap_reached';
  return null;
}

export const AUTO_TRIAL_GRANT_ID = 'auto-trial';
const AUTO_TRIAL_CLOCK_MARGIN_MS = 60_000;
/**
 * Partition of the grants table that holds the automatic-trial counter rows: one per Hong Kong day (the day is the
 * sort key) and one for the environment's total (AUTO_TRIAL_TOTAL_SLOT). It is never a Cognito user id, so no
 * user's grants query can return a counter row. The proxy's and /me's IAM policies allow UpdateItem on this
 * partition only, so the total lives here too.
 */
export const AUTO_TRIAL_COUNTER_USER = '#auto-trial-day';
/** Sort key of the total's counter row. It can never be a day, which is written YYYY-MM-DD. */
export const AUTO_TRIAL_TOTAL_SLOT = 'total';

const hkDay = (now: Date): string => new Date(now.getTime() + HK_OFFSET_MS).toISOString().slice(0, 10);

/** A row of the grants table. It holds grant facts only: never an email, a name or any content. */
export type GrantItem = Grant & { userId: string };

/** The one automatic trial a user can ever have, or null when automatic trials are off. */
export function autoTrialGrant(userId: string, config: AiConfig, now: Date): GrantItem | null {
  if (!(config.autoTrialCreditMicros > 0) || !(config.autoTrialMaxPerDay > 0) || !(config.autoTrialMaxTotal > 0)) return null;
  const at = now.getTime();
  return {
    userId, grantId: AUTO_TRIAL_GRANT_ID, type: 'trial', creditMicros: config.autoTrialCreditMicros,
    // Valid from a minute earlier: a parallel request on another Lambda, whose clock reads slightly behind, must find the trial already valid.
    validFrom: new Date(at - AUTO_TRIAL_CLOCK_MARGIN_MS).toISOString(),
    validUntil: new Date(at + config.autoTrialDays * 86_400_000).toISOString(),
    createdAt: now.toISOString(), createdBy: AUTO_TRIAL_GRANT_ID,
  };
}

/** PutCommand input for the trial. The grant id is fixed, so the condition lets the write succeed once per user, ever. */
export function autoTrialPut(table: string, item: GrantItem): { TableName: string; Item: GrantItem; ConditionExpression: string } {
  return { TableName: table, Item: item, ConditionExpression: 'attribute_not_exists(userId)' };
}

/**
 * UpdateCommand input that takes one automatic trial for a user from a counter: a Hong Kong day's (`slot` is the
 * day) or the environment's total (`slot` is AUTO_TRIAL_TOTAL_SLOT). The counter row holds the set of user ids
 * counted: a user already in it passes again without being counted twice (a parallel first request, or a retry
 * after a failed write), and a new user is refused once the set holds `max` users. A refused user is not added.
 */
export function autoTrialSlotUpdate(table: string, userId: string, slot: string, max: number) {
  return {
    TableName: table,
    Key: { userId: AUTO_TRIAL_COUNTER_USER, grantId: slot },
    UpdateExpression: 'ADD #u :user',
    ConditionExpression: 'attribute_not_exists(#u) OR contains(#u, :id) OR size(#u) < :max',
    ExpressionAttributeNames: { '#u': 'userIds' },
    ExpressionAttributeValues: { ':user': new Set([userId]), ':id': userId, ':max': max },
  };
}

export interface TrialIo {
  /** Every grant of the user, read with strong consistency. */
  reload(): Promise<Grant[]>;
  /** Runs autoTrialSlotUpdate for the user on `slot`; false when the conditional update found that counter full. */
  reserve(slot: string, max: number): Promise<boolean>;
  /** Writes the trial row; false when the conditional write found the row already there. */
  create(item: GrantItem): Promise<boolean>;
}

/**
 * Gives a signed-in user who has no grant of any kind (none ever, revoked and expired ones included) their one
 * automatic trial, and returns the grants to resolve the plan from. Nothing is written while trials are off,
 * the service is paused (which includes an invalid config row), the user is suspended, or a subscription
 * already gives them access. At most config.autoTrialMaxPerDay trials are created per Hong Kong day, and at most
 * config.autoTrialMaxTotal ever: past either, a new user gets none (that day, or for good) and stays not entitled.
 */
export async function ensureTrial(userId: string, meta: Record<string, unknown> | undefined, grants: Grant[], config: AiConfig, now: Date, io: TrialIo): Promise<Grant[]> {
  // Only for a user who has no access at all: a suspended user gets nothing, and a subscriber keeps their allowance.
  if (grants.length > 0 || config.globalPause || resolvePlan(meta, grants, config, now).state !== 'none') return grants;
  const item = autoTrialGrant(userId, config, now);
  if (!item) return grants;
  // The first read may be eventually consistent: a grant written a moment ago must not be missed.
  const fresh = await io.reload();
  if (fresh.length > 0) return fresh;
  // Only now, with no grant row of any kind, does the user count towards the day's limit.
  const day = hkDay(now);
  if (!(await io.reserve(day, config.autoTrialMaxPerDay))) {
    writeTrialLog({ event: 'auto_trial_refused', reason: 'daily_limit', userHash: userHash(userId), hkDay: day });
    return fresh;
  }
  // The total is taken after the day, so a user the day refuses never uses up one of the total's places. A user
  // the total refuses keeps the day's place, which costs nothing once the total is full; if the founder raises the
  // total later, that user passes the day again (already counted) and gets the trial.
  if (!(await io.reserve(AUTO_TRIAL_TOTAL_SLOT, config.autoTrialMaxTotal))) {
    writeTrialLog({ event: 'auto_trial_refused', reason: 'total_limit', userHash: userHash(userId), hkDay: day });
    return fresh;
  }
  // Losing the conditional write means a parallel request created the trial: use that row.
  if (!(await io.create(item))) return io.reload();
  writeTrialLog({ event: 'auto_trial_created', userHash: userHash(userId), hkDay: day });
  return [item];
}

export interface JarvisAiStatus {
  entitled: boolean;
  source: Plan['source'];
  state: AiState;
  periodKey: string | null;
  periodEndsAt: string | null;
  usedMicros: number;
  includedMicros: number;
  capMicros: number;
  hardStop: boolean;
  paused: boolean;
  accessRequestedAt: string | null;
}

export function jarvisAiStatus(plan: Plan, usedMicros: number, paused: boolean, meta: Record<string, unknown> | undefined): JarvisAiStatus {
  return {
    entitled: plan.entitled,
    source: plan.source,
    state: plan.state,
    periodKey: plan.periodKey,
    periodEndsAt: plan.periodEndsAt,
    usedMicros: plan.entitled ? usedMicros : 0,
    includedMicros: plan.includedMicros,
    capMicros: plan.capMicros,
    hardStop: plan.hardStop,
    paused,
    accessRequestedAt: typeof meta?.aiAccessRequestedAt === 'string' ? meta.aiAccessRequestedAt : null,
  };
}
