import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { CATALOG, effectiveConfig, multiplierOf, priceOf } from './config';
import type { AiConfig, Workload } from './config';
import type { UsageRecord } from './converse';
import { creditStore } from './credit-db';
import { expireLots, expiredLots, reservationsBefore, sweepReservation } from './credit-store';
import type { CreditStore, DuePage } from './credit-store';
import { STALE_RESERVATION_MS } from './credits';
import type { KnownCost, Reservation } from './credits';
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
 *           A hold that carries its request's real cost (the request finished, the settlement could not be
 *           written) is settled at that cost instead: no estimate and no flag.
 *
 * Logs carry counts only.
 */

export const PAGE = 100;
/** A run stops after this many pages; the next run carries on. */
export const MAX_PAGES = 20;

export interface Tables { usage: string; period: string }

/**
 * What a request that never settled is charged: its input, estimated from the size of its body at the price of
 * the model it was sent to, and no output. The reply, if there was one, is unknown, so it is not charged.
 */
export function staleCharge(userId: string, reservation: Reservation, config: AiConfig): UsageRecord {
  // A direct-provider model (a per-user override) is priced by its catalog entry and bills at its own multiplier.
  const price = priceOf(config, reservation.modelId) ?? Object.values(config.prices).reduce((a, b) => (b.inputMicrosPerMTok > a.inputMicrosPerMTok ? b : a));
  const tokens = staleHoldUsage(reservation.requestBytes);
  const cost = costMicros(tokens, price);
  return {
    userId, requestId: reservation.requestId, ts: reservation.createdAt, periodKey: reservation.periodKey,
    workload: reservation.workload as Workload, modelId: reservation.modelId, region: CATALOG[reservation.modelId]?.region ?? 'unknown',
    inputTokens: tokens.inputTokens, outputTokens: 0, costMicros: cost, billedMicros: billedMicros(cost, multiplierOf(config, reservation.modelId)),
    status: 'error', latencyMs: 0, appVersion: reservation.appVersion,
  };
}

/**
 * The usage record of a request that finished but whose settlement could not be written: its real usage, as the
 * proxy kept it with the hold. Charged exactly, and not marked as an estimate.
 */
export function knownCharge(userId: string, reservation: Reservation, known: KnownCost): UsageRecord {
  return {
    userId, requestId: reservation.requestId, ts: reservation.createdAt, periodKey: reservation.periodKey,
    workload: reservation.workload as Workload, modelId: known.modelId, region: known.region,
    inputTokens: known.inputTokens, outputTokens: known.outputTokens, costMicros: known.costMicros, billedMicros: known.billedMicros,
    status: known.status, latencyMs: known.latencyMs, appVersion: reservation.appVersion,
  };
}

/**
 * The most JARVIS may have absorbed by charging a stale hold only its estimate: the most the request could have
 * been billed, at today's prices, less what was charged. An upper bound: what the model really produced is unknown.
 */
export function staleAbsorbedMax(reservation: Reservation, config: AiConfig, chargedMicros: number): number {
  return Math.max(0, maxBilledMicros(reservation.requestBytes, reservation.maxTokens, Object.values(config.prices), config.multiplierBps) - chargedMicros);
}

/**
 * Resolves every stale hold. A hold that fails is counted and left for the next run, and the run carries on with
 * the holds after it: each page of the index is read from where the last one ended, so holds that keep failing
 * cannot keep the others waiting. Any failure makes the handler fail the run, so the alarm fires.
 */
export async function sweepStale(store: CreditStore, tables: Tables, config: AiConfig, now: Date): Promise<{ swept: number; failed: number }> {
  const before = new Date(now.getTime() - STALE_RESERVATION_MS);
  let swept = 0;
  let failed = 0;
  let from: DuePage['next'] = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const due = await reservationsBefore(store, before, PAGE, from);
    for (const { userId, id } of due.items) {
      try {
        const resolved = await sweepReservation(store, userId, id, now, reservation => {
          if (reservation.knownCost) {
            const record = knownCharge(userId, reservation, reservation.knownCost);
            return { billedMicros: record.billedMicros, absorbedMaxMicros: 0, extra: (charged, creditCentsE8) => fundedWrites(tables, record, charged, creditCentsE8, config.hkdPerUsdE4, null) };
          }
          const record = staleCharge(userId, reservation, config);
          const absorbedMaxMicros = staleAbsorbedMax(reservation, config, record.billedMicros);
          return { billedMicros: record.billedMicros, absorbedMaxMicros, extra: (charged, creditCentsE8) => fundedWrites(tables, record, charged, creditCentsE8, config.hkdPerUsdE4, { absorbedMaxMicros }) };
        });
        if (resolved) swept++;
      } catch {
        // One hold that cannot be resolved must not keep the others waiting; the count fails the run below.
        failed++;
      }
    }
    if (!due.next) break;
    from = due.next;
  }
  return { swept, failed };
}

/**
 * Zeroes every expired lot, user by user. A user whose lots cannot be written is counted and left for the next
 * run, and the run carries on with the others; any failure makes the handler fail the run.
 */
export async function expireDue(store: CreditStore, now: Date): Promise<{ users: number; failed: number }> {
  let users = 0;
  let failed = 0;
  const seen = new Set<string>();
  let from: DuePage['next'] = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const due = await expiredLots(store, now, PAGE, from);
    for (const { userId } of due.items) {
      // One call deals with all of a user's lots, so a user met again on a later page is done already.
      if (seen.has(userId)) continue;
      seen.add(userId);
      try {
        if ((await expireLots(store, userId, now)) > 0) users++;
      } catch {
        failed++;
      }
    }
    // A lot held by a request in flight stays in the index until that request settles; the next page starts after it.
    if (!due.next) break;
    from = due.next;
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
