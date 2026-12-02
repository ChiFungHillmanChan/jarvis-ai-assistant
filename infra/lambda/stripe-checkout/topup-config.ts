import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { effectiveConfig } from '../ai-proxy/config';
import type { AiConfig } from '../ai-proxy/config';
import { creditStore } from '../ai-proxy/credit-db';
import type { CreditStore } from '../ai-proxy/credit-store';
import { BillingError, ddb } from './billing';

/**
 * The Stripe Price of each top-up pack, from the deploy setting STRIPE_TOPUP_PRICE_IDS: "50=price_a,100=price_b".
 * Null when the value is missing or any part of it is not a pack size and a Price id, or a pack or Price repeats.
 */
export function parseTopUpPrices(raw: string | undefined): Map<number, string> | null {
  const text = (raw ?? '').trim();
  if (text === '') return null;
  const prices = new Map<number, string>();
  for (const part of text.split(',')) {
    const match = /^\s*([1-9]\d{0,5})\s*=\s*(price_[A-Za-z0-9_]+)\s*$/.exec(part);
    if (!match || prices.has(Number(match[1])) || [...prices.values()].includes(match[2])) return null;
    prices.set(Number(match[1]), match[2]);
  }
  return prices;
}

/** The Price of every pack on sale. Top-ups are refused as a whole until each pack has one. */
export function topUpPrices(packs: number[]): Map<number, string> {
  const prices = parseTopUpPrices(process.env.STRIPE_TOPUP_PRICE_IDS);
  if (!prices || packs.some(pack => !prices.has(pack))) throw new BillingError('topup_prices_not_configured', 503);
  return prices;
}

/** The current JARVIS AI settings. A stored row that does not validate stops top-ups: its rate cannot be trusted. */
export async function topUpConfig(): Promise<AiConfig> {
  const out = await ddb.send(new GetCommand({ TableName: process.env.AI_CONFIG_TABLE!, Key: { config: 'current' }, ConsistentRead: true }));
  const { config, invalid } = effectiveConfig(out.Item);
  if (invalid) throw new BillingError('topup_unavailable', 503);
  return config;
}

export const credits = (): CreditStore => creditStore(ddb, process.env.AI_CREDITS_TABLE!, process.env.ENV ?? 'unknown');
