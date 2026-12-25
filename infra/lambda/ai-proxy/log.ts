import { createHash } from 'node:crypto';
import type { Workload } from './config';

/**
 * The line logged for every request that reaches converse, one per request. No prompt, reply, tool data or error
 * text can appear in it. It is not the only line of the log group: a request that ends before converse runs leaves
 * an edge line (writeEdgeLog), and the proxy also writes `jwks_unavailable`, `config_invalid`, the trial lines
 * (TrialLog) and the metric lines below. Every one of them is a closed shape of codes, ids, counts and amounts.
 */
export interface RequestLog {
  userHash: string;
  workload: Workload | null;
  modelId: string | null;
  status: 'ok' | 'error' | 'denied';
  code: string | null;
  inputTokens: number;
  outputTokens: number;
  billedMicros: number;
  latencyMs: number;
  meterFailed: boolean;
  /** The request id the app sent (a UUID); null when the body could not be read. */
  requestId: string | null;
  /** The app's version label, as the usage row keeps it; null when the app sent none. */
  appVersion: string | null;
  // The three keys below are present only when they apply: the key is left out, never null.
  /**
   * Why, beside `code`. `trial_ended` and `trial_daily_limit` go with `not_entitled`; `deadline`: the request was
   * ended ahead of the Lambda limit (see converse).
   */
  detail?: 'trial_ended' | 'trial_daily_limit' | 'deadline';
  /** The first model that failed to open, when a later one served the request. */
  fallbackFrom?: string;
  /** Why it failed: the error's HTTP status when it has one, else its name. Never its message. */
  fallbackReason?: string;
}

export function userHash(userId: string): string {
  return createHash('sha256').update(userId).digest('hex').slice(0, 16);
}

export function writeLog(entry: RequestLog): void {
  console.log(JSON.stringify({ event: 'converse', ...entry }));
}

/** A request that ended before converse ran: a path that is not served, a bad token, or a failure nothing else answered. The code only. */
export function writeEdgeLog(code: 'unauthenticated' | 'not_found' | 'internal_error'): void {
  console.log(JSON.stringify({ event: 'edge', code }));
}

/** The only shapes logged about automatic trials: which event, a hash of the user id and the Hong Kong day. */
export type TrialLog =
  | { event: 'auto_trial_created'; userHash: string; hkDay: string }
  | { event: 'auto_trial_refused'; reason: 'daily_limit' | 'not_eligible'; userHash: string; hkDay: string };

export function writeTrialLog(entry: TrialLog): void {
  console.log(JSON.stringify(entry));
}

/**
 * CloudWatch Embedded Metric Format line for the per-user daily alarm: one user's billed total for the Hong Kong
 * day crossed a quarter of the global daily ceiling.
 */
export function writeDailyAlarmMetric(userHash: string, env: string): void {
  console.log(JSON.stringify({
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [{ Namespace: 'Jarvis/AiProxy', Dimensions: [['Env']], Metrics: [{ Name: 'UserDailyHighSpend', Unit: 'Count' }] }],
    },
    Env: env,
    UserDailyHighSpend: 1,
    userHash,
  }));
}

/** The two levels of the day's total across all users that are reported before the ceiling: 50% and 80% of it. */
export type GlobalLevelMetric = 'GlobalDailyHalfReached' | 'GlobalDaily80Reached';

/** EMF line for one of them. Like the ceiling's line below, it carries no user data. */
export function writeGlobalLevelMetric(metric: GlobalLevelMetric, env: string): void {
  console.log(JSON.stringify({
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [{ Namespace: 'Jarvis/AiProxy', Dimensions: [['Env']], Metrics: [{ Name: metric, Unit: 'Count' }] }],
    },
    Env: env,
    [metric]: 1,
  }));
}

/** EMF line for the global daily ceiling alarm. Counts across all users, so it carries no user data. */
export function writeGlobalCeilingMetric(env: string): void {
  console.log(JSON.stringify({
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [{ Namespace: 'Jarvis/AiProxy', Dimensions: [['Env']], Metrics: [{ Name: 'GlobalDailyCeilingReached', Unit: 'Count' }] }],
    },
    Env: env,
    GlobalDailyCeilingReached: 1,
  }));
}

/**
 * EMF line for a credit flag: something about top-up credit the founder must look at (a dispute, a debt, a
 * payment that matched no pack, a stale hold). It carries the kind and the id it is about (a Stripe id or a
 * request id) and nothing else: no user id, no amount, no content. The full flag is in the credit table.
 */
export function writeCreditFlagMetric(flag: { kind: string; ref: string }, env: string): void {
  console.log(JSON.stringify({
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [{ Namespace: 'Jarvis/Credits', Dimensions: [['Env']], Metrics: [{ Name: 'CreditFlag', Unit: 'Count' }] }],
    },
    Env: env,
    CreditFlag: 1,
    kind: flag.kind,
    ref: flag.ref,
  }));
}

/**
 * A change to the credit ledger that DynamoDB refused for a reason other than a lost race. For each refused
 * write: its place in the transaction, its kind, its table and DynamoDB's reason code. No user id, no row key,
 * no amount and no content.
 */
export function writeCreditRejectedLog(items: { index: number; op: string; table: string; code: string }[]): void {
  console.log(JSON.stringify({ event: 'credit_write_rejected', items: items.map(({ index, op, table, code }) => ({ index, op, table, code })) }));
}
