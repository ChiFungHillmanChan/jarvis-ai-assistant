import { createHash } from 'node:crypto';
import type { Workload } from './config';

/** The only shape ever logged for a request. No prompt, reply, tool data or error text can appear in it. */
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
  /** Present only when it applies. `deadline`: the request was ended ahead of the Lambda limit (see converse). */
  detail?: 'deadline';
}

export function userHash(userId: string): string {
  return createHash('sha256').update(userId).digest('hex').slice(0, 16);
}

export function writeLog(entry: RequestLog): void {
  console.log(JSON.stringify({ event: 'converse', ...entry }));
}

/** The only shapes logged about automatic trials: which event, a hash of the user id and the Hong Kong day. */
export type TrialLog =
  | { event: 'auto_trial_created'; userHash: string; hkDay: string }
  | { event: 'auto_trial_refused'; reason: 'daily_limit' | 'not_eligible'; userHash: string; hkDay: string };

export function writeTrialLog(entry: TrialLog): void {
  console.log(JSON.stringify(entry));
}

/** CloudWatch Embedded Metric Format line for the per-user daily billed alarm. */
export function writeDailyAlarmMetric(userHash: string, env: string): void {
  console.log(JSON.stringify({
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [{ Namespace: 'Jarvis/AiProxy', Dimensions: [['Env']], Metrics: [{ Name: 'UserDailyBilledOver20', Unit: 'Count' }] }],
    },
    Env: env,
    UserDailyBilledOver20: 1,
    userHash,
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
