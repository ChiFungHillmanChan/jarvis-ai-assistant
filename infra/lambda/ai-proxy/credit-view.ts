import { WORKLOADS } from './config';
import type { AiConfig, Workload } from './config';
import { balanceMicros, centsE8, centsFromE8, formatHkd, formatRate, isExpired, lotStatus, microsToHkdCents, microsToHkdCentsUp, spendOrder } from './credits';
import type { CreditState, HistoryEntry, HistoryKind, Lot, LotStatus, Notice, NoticeKind } from './credits';
import { hkMonth } from './entitlement';
import type { JarvisAiStatus, NoAccess, Plan } from './entitlement';

/**
 * What the app is told about top-up credit. Pure: the handlers read the rows and these functions shape them.
 * New fields are snake_case as in the API contract; HK$ amounts are decimal strings with two places ("63.20"),
 * US$ amounts are whole micros. Nothing here is content: ids, amounts, times and labels only.
 */

export interface LotView {
  id: string;
  hkd_paid: string;
  remaining_usd_micros: number;
  remaining_hkd: string;
  purchased_at: string;
  expires_at: string;
  status: LotStatus;
}

export interface NoticeView {
  kind: NoticeKind;
  at: string;
  lot_id: string | null;
  /** The amount refunded, expired or disputed; for `debt`, the amount owed. */
  hkd: string;
  /** Refunds: credit already used from that purchase that was taken from the rest of the balance. */
  taken_hkd: string;
  /** Refunds and `debt`: what could not be taken and is owed. */
  debt_usd_micros: number;
  debt_hkd: string;
}

export interface CreditFields {
  balance: { usd_micros: number; hkd: string };
  allowance: {
    included_usd_micros: number; used_usd_micros: number; resets_at: string | null; hkd_rate: string;
    /** At `hkd_rate`. `remaining_hkd` is `included_hkd` less `used_hkd`, never below zero, so the three agree to the cent. */
    included_hkd: string; used_hkd: string; remaining_hkd: string;
  };
  lots: LotView[];
  debt_usd_micros: number;
  /** The debt at the rate in the settings now, rounded up to the cent: the least a top-up must be to clear it. */
  debt_hkd: string;
  usage_by_feature: Record<Workload, { requests: number; billed_usd_micros: number; billed_hkd: string }>;
  notices: NoticeView[];
}

/**
 * The existing status fields, where `source` and `state` gain the values top-ups add. `detail` and `trialEndedAt`
 * (see noAccess) are present only while `state` is `none`: the keys are left out otherwise, never null.
 */
export type JarvisAiWithCredit = Omit<JarvisAiStatus, 'source' | 'state'> & {
  source: JarvisAiStatus['source'] | 'topup';
  state: JarvisAiStatus['state'] | 'topup' | 'debt';
} & CreditFields & { detail?: NoAccess['detail']; trialEndedAt?: string };

/** Most lots listed: the spendable ones first, then the newest of the rest. */
export const MAX_LOTS_SHOWN = 50;
export const MAX_NOTICES_SHOWN = 10;

/** The period a user's usage is counted in: the plan's, or the Hong Kong month when only top-up credit pays. */
export const usagePeriodKey = (plan: Plan, now: Date): string => plan.periodKey ?? hkMonth(now).key;

const count = (value: unknown): number => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0);

/** The HK$ rate a period was fixed at when it was first used, or null when its row has none. */
export const periodRateE4 = (period: Record<string, unknown> | undefined): number | null =>
  (Number.isSafeInteger(period?.hkdRateE4) && (period!.hkdRateE4 as number) > 0 ? (period!.hkdRateE4 as number) : null);

/**
 * HK cents for a cost paid from several sources. `creditMicros` of it was paid by top-up credit or is owed, and
 * is worth `creditCentsE8` (each lot's part at that lot's rate, worked out when it was charged); the rest was
 * counted on the allowance or absorbed by JARVIS and is valued at the period's rate. The parts are added exactly
 * and rounded once, to the nearest cent. A row from before `creditCentsE8` was recorded has none, and its credit
 * part is valued at the period's rate too.
 */
export function billedHkdCents(billedMicros: number, creditMicros: number, creditCentsE8: unknown, rateE4: number): number {
  const known = Number.isSafeInteger(creditCentsE8) && (creditCentsE8 as number) >= 0;
  const credit = known ? Math.min(creditMicros, billedMicros) : 0;
  return centsFromE8((known ? (creditCentsE8 as number) : 0) + centsE8(billedMicros - credit, rateE4));
}

function lotView(lot: Lot, now: Date): LotView {
  // Expired credit shows as nothing from the moment it expires, whether or not the daily job has run.
  const remaining = isExpired(lot, now) ? 0 : lot.remainingMicros;
  return {
    id: lot.lotId, hkd_paid: formatHkd(lot.hkdPaidCents), remaining_usd_micros: remaining,
    // At the lot's own rate, so an unspent HK$50 always shows HK$50.
    remaining_hkd: formatHkd(microsToHkdCents(remaining, lot.rateE4)),
    purchased_at: lot.purchasedAt, expires_at: lot.expiresAt, status: lotStatus(lot, now),
  };
}

export const noticeView = (notice: Notice): NoticeView => ({
  kind: notice.kind, at: notice.at, lot_id: notice.lotId, hkd: formatHkd(notice.hkdCents), taken_hkd: formatHkd(notice.takenHkdCents),
  debt_usd_micros: notice.debtMicros, debt_hkd: formatHkd(notice.debtHkdCents),
});

/**
 * The `jarvisAi` object of GET /me. `base` is what /me reported before top-ups and is kept as it is, except:
 * an open dispute reports `suspended`, a debt reports `debt`, and a user with no plan but with credit is entitled
 * through `topup`. `period` is the usage row of `usagePeriodKey`. `why` (noAccess) is reported only when the state
 * shown is still `none` after that.
 */
export function jarvisAiWithCredit(
  base: JarvisAiStatus, plan: Plan, state: CreditState, period: Record<string, unknown> | undefined, notices: Notice[], config: AiConfig, now: Date,
  why: NoAccess | null = null,
): JarvisAiWithCredit {
  const active = spendOrder(state.lots, now);
  const others = state.lots.filter(lot => !active.includes(lot)).sort((a, b) => Date.parse(b.purchasedAt) - Date.parse(a.purchasedAt));
  const balance = balanceMicros(state, now);
  const status: Pick<JarvisAiWithCredit, 'entitled' | 'source' | 'state' | 'periodKey' | 'periodEndsAt'> = { entitled: base.entitled, source: base.source, state: base.state, periodKey: base.periodKey, periodEndsAt: base.periodEndsAt };
  if (base.state !== 'suspended') {
    if (state.disputes.length > 0) Object.assign(status, { entitled: false, state: 'suspended' });
    else if (state.debtMicros > 0) Object.assign(status, { entitled: false, state: 'debt' });
    else if (base.state === 'none' && balance > 0) {
      const month = hkMonth(now);
      Object.assign(status, { entitled: true, source: 'topup', state: 'topup', periodKey: month.key, periodEndsAt: month.endsAt });
    }
  }
  const rateE4 = periodRateE4(period) ?? config.hkdPerUsdE4;
  const includedCents = microsToHkdCents(plan.includedMicros, rateE4);
  const usedCents = microsToHkdCents(base.usedMicros, rateE4);
  return {
    ...base,
    ...status,
    balance: { usd_micros: balance, hkd: formatHkd(active.reduce((sum, lot) => sum + microsToHkdCents(lot.remainingMicros, lot.rateE4), 0)) },
    // Shown at the rate in effect when the period was first used; before that, at the current rate.
    allowance: {
      included_usd_micros: plan.includedMicros, used_usd_micros: base.usedMicros, resets_at: plan.periodEndsAt, hkd_rate: formatRate(rateE4),
      included_hkd: formatHkd(includedCents), used_hkd: formatHkd(usedCents), remaining_hkd: formatHkd(Math.max(0, includedCents - usedCents)),
    },
    lots: [...active, ...others].slice(0, MAX_LOTS_SHOWN).map(lot => lotView(lot, now)),
    debt_usd_micros: state.debtMicros,
    // A debt has no lot and so no rate of its own. It is paid by the next top-up, which is converted at the rate in the settings.
    debt_hkd: formatHkd(microsToHkdCentsUp(state.debtMicros, config.hkdPerUsdE4)),
    usage_by_feature: Object.fromEntries(WORKLOADS.map(workload => {
      const billed = count(period?.[`billed_${workload}`]);
      return [workload, {
        requests: count(period?.[`requests_${workload}`]), billed_usd_micros: billed,
        billed_hkd: formatHkd(billedHkdCents(billed, count(period?.[`credit_${workload}`]), period?.[`creditCentsE8_${workload}`], rateE4)),
      }];
    })) as CreditFields['usage_by_feature'],
    notices: notices.slice(0, MAX_NOTICES_SHOWN).map(noticeView),
    ...(status.state === 'none' && why ? why : {}),
  };
}

export type FundingSource = 'allowance' | 'topup' | 'mixed' | 'none';

export interface UsageView {
  request_id: string;
  time: string;
  feature: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  billed_usd_micros: number;
  /** `billed_usd_micros` in HK$: see billedHkdCents. */
  billed_hkd: string;
  status: 'ok' | 'error';
  funding_source: FundingSource;
  allowance_usd_micros: number;
  topup_usd_micros: number;
  /** Cost the user owes: the credit held for the request was refunded before it finished. Part of `debt_usd_micros` in GET /me. */
  debt_usd_micros: number;
  /** True when the request never finished and was charged an estimate. */
  estimated: boolean;
}

/**
 * One row of GET /usage. A row written before top-ups existed was paid by the allowance in full. `rateE4` is the
 * HK$ rate of the row's period (the rate in the settings when that period has none recorded).
 */
export function usageView(row: Record<string, unknown>, rateE4: number): UsageView {
  const billed = count(row.billedMicros);
  const topup = count(row.topupMicros);
  const allowance = row.allowanceMicros === undefined ? billed : count(row.allowanceMicros);
  const debt = count(row.debtMicros);
  // Cost that became a debt is the user's own credit too, taken later.
  const credit = topup + debt;
  return {
    request_id: String(row.requestId), time: String(row.ts), feature: String(row.workload), model: String(row.modelId),
    input_tokens: count(row.inputTokens), output_tokens: count(row.outputTokens), billed_usd_micros: billed,
    billed_hkd: formatHkd(billedHkdCents(billed, credit, row.creditCentsE8, rateE4)),
    status: row.status === 'error' ? 'error' : 'ok',
    funding_source: credit > 0 && allowance > 0 ? 'mixed' : credit > 0 ? 'topup' : allowance > 0 ? 'allowance' : 'none',
    allowance_usd_micros: allowance, topup_usd_micros: topup, debt_usd_micros: debt, estimated: row.estimated === true,
  };
}

export interface HistoryView {
  type: HistoryKind;
  at: string;
  lot_id: string | null;
  /** Always a positive amount; `type` says whether credit was added or taken. Null where no HK$ figure applies. */
  hkd: string | null;
  usd_micros: number;
  /** The Stripe Checkout session, refund or dispute, or the request, that caused the line. */
  reference: string;
}

/** One row of GET /billing/history. */
export const historyView = (entry: HistoryEntry): HistoryView => ({
  type: entry.kind, at: entry.at, lot_id: entry.lotId, hkd: entry.hkdCents === null ? null : formatHkd(entry.hkdCents), usd_micros: entry.usdMicros, reference: entry.sourceId,
});
