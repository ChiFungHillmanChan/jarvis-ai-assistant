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
  | { event: 'auto_trial_refused'; reason: 'daily_limit'; userHash: string; hkDay: string };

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
