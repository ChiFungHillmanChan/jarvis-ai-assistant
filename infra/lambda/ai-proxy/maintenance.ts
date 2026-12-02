import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { CATALOG, effectiveConfig } from './config';
import type { AiConfig, Workload } from './config';
import type { UsageRecord } from './converse';
import { creditStore } from './credit-db';
import { expireLots, expiredLots, reservationsBefore, sweepReservation } from './credit-store';
import type { CreditStore } from './credit-store';
import { STALE_RESERVATION_MS } from './credits';
import type { Reservation } from './credits';
import { billedMicros, costMicros, maxBilledMicros, staleHoldUsage } from './pricing';
import { fundedWrites } from './store';

/**
 * Scheduled upkeep of the credit ledger. Two jobs, each safe to run at any time and any number of times:
 *
 *   expiry  once a day: zeroes lots whose 12 months have passed and writes the audit line and the notice.
 *           Expired credit already cannot be spent or shown (that is worked out at read and spend time);
 *           this job only makes the ledger say so.
 *   sweep   every 15 minutes: resolves holds left by requests that crashed or timed out. The request may
 *           have been billed by AWS, so it is charged an estimate and flagged; the rest of the hold is released.
 *
 * Logs carry counts only.
 */

const PAGE = 100;
/** A run stops after this many pages; the next run carries on. */
const MAX_PAGES = 20;

export interface Tables { usage: string; period: string }

/**
 * What a request that never settled is charged: its input, estimated from the size of its body at the price of
 * the model it was sent to, and no output. The reply, if there was one, is unknown, so it is not charged.
 */
export function staleCharge(userId: string, reservation: Reservation, config: AiConfig): UsageRecord {
  const price = config.prices[reservation.modelId] ?? Object.values(config.prices).reduce((a, b) => (b.inputMicrosPerMTok > a.inputMicrosPerMTok ? b : a));
  const tokens = staleHoldUsage(reservation.requestBytes);
  const cost = costMicros(tokens, price);
  return {
    userId, requestId: reservation.requestId, ts: reservation.createdAt, periodKey: reservation.periodKey,
    workload: reservation.workload as Workload, modelId: reservation.modelId, region: CATALOG[reservation.modelId]?.region ?? 'unknown',
    inputTokens: tokens.inputTokens, outputTokens: 0, costMicros: cost, billedMicros: billedMicros(cost, config.multiplierBps),
    status: 'error', latencyMs: 0, appVersion: reservation.appVersion,
  };
}

/**
 * The most JARVIS may have absorbed by charging a stale hold only its estimate: the most the request could have
 * been billed, at today's prices, less what was charged. An upper bound: what the model really produced is unknown.
 */
export function staleAbsorbedMax(reservation: Reservation, config: AiConfig, chargedMicros: number): number {
  return Math.max(0, maxBilledMicros(reservation.requestBytes, reservation.maxTokens, Object.values(config.prices), config.multiplierBps) - chargedMicros);
}

export async function sweepStale(store: CreditStore, tables: Tables, config: AiConfig, now: Date): Promise<{ swept: number; failed: number }> {
  const before = new Date(now.getTime() - STALE_RESERVATION_MS);
  let swept = 0;
  let failed = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const due = await reservationsBefore(store, before, PAGE);
    let progress = 0;
    for (const { userId, id } of due) {
      try {
        const split = await sweepReservation(store, userId, id, now, reservation => {
          const record = staleCharge(userId, reservation, config);
          const absorbedMaxMicros = staleAbsorbedMax(reservation, config, record.billedMicros);
          return { billedMicros: record.billedMicros, absorbedMaxMicros, extra: charged => fundedWrites(tables, record, charged, config.hkdPerUsdE4, { absorbedMaxMicros }) };
        });
        if (split) { swept++; progress++; }
      } catch {
        // One hold that cannot be resolved must not keep the others waiting; the count fails the run below.
        failed++;
      }
    }
    if (due.length < PAGE || progress === 0) break;
  }
  return { swept, failed };
}

export async function expireDue(store: CreditStore, now: Date): Promise<{ users: number; failed: number }> {
  let users = 0;
  let failed = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const due = await expiredLots(store, now, PAGE);
    let progress = 0;
    for (const userId of new Set(due.map(lot => lot.userId))) {
      try {
        if (await expireLots(store, userId, now)) { users++; progress++; }
      } catch {
        failed++;
      }
    }
    // A lot held by a request in flight stays in the index until that request settles: stop instead of spinning.
    if (due.length < PAGE || progress === 0) break;
  }
  return { users, failed };
}

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export async function handler(event: { job?: unknown }): Promise<void> {
  const env = process.env;
  const store = creditStore(ddb, env.AI_CREDITS_TABLE!, env.ENV ?? 'unknown');
  const now = new Date();
  if (event.job === 'expiry') {
    const result = await expireDue(store, now);
    console.log(JSON.stringify({ event: 'credit_expiry', ...result }));
    if (result.failed > 0) throw new Error('credit expiry incomplete');
    return;
  }
  if (event.job === 'sweep') {
    const row = await ddb.send(new GetCommand({ TableName: env.AI_CONFIG_TABLE!, Key: { config: 'current' } }));
    const result = await sweepStale(store, { usage: env.AI_USAGE_TABLE!, period: env.AI_PERIOD_TABLE! }, effectiveConfig(row.Item).config, now);
    console.log(JSON.stringify({ event: 'credit_sweep', ...result }));
    if (result.failed > 0) throw new Error('credit sweep incomplete');
    return;
  }
  throw new Error('unknown credit maintenance job');
}
