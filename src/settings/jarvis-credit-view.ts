import type { Text } from '../lib/mail-presentation';
import type { UiLocale } from '../i18n/catalog';
import type { PaymentState } from '../lib/account-monitor.ts';
import { allowanceHkd, balanceLabel, billedHkd, debtHkd, debtMicros, dollars, hkd, hkdFor, isHkd, usd, type CreditLot, type CreditNotice, type HistoryRow, type JarvisAiCredit, type JarvisAiStatus, type Page, type UsageRow } from '../lib/jarvis-ai-service.ts';
import { featureLabel } from '../lib/usage.ts';

// Settings > Usage, the JARVIS AI part: what the account's credit reads as,
// from the server's own figures (GET /me, /usage, /billing/history). An HK$
// amount is the server's string, shown as sent. The server counts in
// micro-US$, and a figure it sent no HK$ amount for (a server from before
// them) is shown in US$. No amount is converted between the two here, none
// is added to or taken from another, and no price is worked out on this Mac.

export { usd };

function localeTag(locale: UiLocale): string {
  return locale === 'zh-HK' ? 'zh-HK' : 'en-GB';
}

/** A day as the lists show it ("1 Nov 2027"); a time that cannot be read is shown as it came. */
export function dayLabel(iso: string | null, locale: UiLocale): string {
  const date = new Date(iso ?? '');
  if (Number.isNaN(date.getTime())) return iso ?? '';
  return date.toLocaleDateString(localeTag(locale), { day: 'numeric', month: 'short', year: 'numeric' });
}

/** A day with its time, for one request. */
export function timeLabel(iso: string, locale: UiLocale): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(localeTag(locale), { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

/** An amount that is none, or zero as the server writes it. */
const nothing = (amount: string | null) => !amount || /^0+(\.0+)?$/.test(amount);

export interface Figure { key: 'balance' | 'allowance' | 'debt'; label: string; value: string; hint: string }

/**
 * The figures at the top: the top-up balance, the allowance, and an amount
 * owing when there is one. Each is there only when the server reported it,
 * so a server without top-ups shows the allowance alone, as before. The
 * allowance is shown only when it is the limit the server stops at.
 */
export function creditFigures(credit: JarvisAiCredit, locale: UiLocale, text: Text, pro = false): Figure[] {
  const figures: Figure[] = [];
  if (credit.balance) {
    figures.push({
      key: 'balance',
      label: text('Top-up balance', '增值餘額'),
      value: credit.balance.usd_micros > 0 ? balanceLabel(credit.balance, text) : hkdFor(0, credit.balance.hkd, text),
      hint: text('Top-up credit that has not expired.', '尚未到期的增值額度。'),
    });
  }
  const allowance = credit.allowance;
  // With a limit of its own for this account the server stops at that limit, not at the allowance: the
  // allowance's figures would say more is left than may be used, so only the credit line's limit is said.
  if (allowance && allowance.included_usd_micros > 0 && allowance.included_usd_micros === credit.cap_micros) {
    const left = allowance.included_usd_micros - allowance.used_usd_micros;
    const inHkd = allowanceHkd(credit);
    const used = inHkd ? hkd(inHkd.used) : usd(allowance.used_usd_micros);
    const included = inHkd ? hkd(inHkd.included) : usd(allowance.included_usd_micros);
    const resets = allowance.resets_at ? dayLabel(allowance.resets_at, locale) : null;
    // A trial is one credit for its whole life: it ends on that date, it is never refilled.
    const trial = credit.state === 'grant_trial' || credit.state === 'trial';
    const ending = !resets ? '' : trial ? text(` Ends ${resets}.`, `將於 ${resets} 結束。`) : text(` Resets ${resets}.`, `${resets} 重設。`);
    // In the server's HK$, what is left is its own figure. In US$ it is rounded down to the cent, like the credit line: never more than there is.
    const some = inHkd
      ? (nothing(inHkd.left) ? text('Less than HK$0.01', '不足 HK$0.01') : hkd(inHkd.left))
      : left < 10_000 ? text('Less than US$0.01', '不足 US$0.01') : dollars(left);
    // On Pro the allowance is the JARVIS AI usage the plan includes each month.
    figures.push({
      key: 'allowance',
      label: pro && !trial ? text('Pro allowance left', 'Pro 本期額度尚餘') : text('Allowance left', '本期額度尚餘'),
      value: left <= 0 ? text('Used up', '已用完') : some,
      hint: (pro && !trial ? text('Included with Pro each month. ', 'Pro 每月包含。') : '') + text(`${used} of ${included} used.`, `已使用 ${used}（共 ${included}）。`) + ending,
    });
  }
  if (owes(credit)) {
    figures.push({
      key: 'debt',
      label: text('Amount owing', '欠款'),
      value: owedLabel(credit, text),
      hint: text('Your next top-up pays this off first. JARVIS AI is stopped until it is cleared.', '下一次增值會先償還欠款。欠款還清前，JARVIS AI 會停止服務。'),
    });
  }
  return figures;
}

/** Whether the account owes an amount: by its state, or by the server's figure. */
export function owes(credit: JarvisAiCredit): boolean {
  return credit.state === 'debt' || debtMicros(credit) > 0;
}

/**
 * The amount owing: the account's own figure, which the server rounds up (the least a top-up must be to clear
 * it), in its HK$, in US$ from a server before that, or "–" when no amount could be read. Never an amount from a
 * notice, which is the history of one event.
 */
export function owedLabel(credit: JarvisAiCredit, text: Text): string {
  const owed = debtHkd(credit);
  const micros = debtMicros(credit);
  return owed && (micros > 0 || !nothing(owed)) ? hkdFor(micros, owed, text) : micros > 0 ? usd(micros) : '–';
}

/**
 * The server's rate for this period, as it wrote it, for a page that shows
 * the allowance in US$. Empty when it sent no rate, and when the allowance
 * is shown in the server's own HK$.
 */
export function rateNote(credit: JarvisAiCredit, text: Text): string {
  const rate = credit.allowance?.hkd_rate;
  if (!rate || allowanceHkd(credit)) return '';
  return text(
    `US$ amounts are as the server counts them. Its rate for this period: HK$${rate} per US$1.`,
    `美元金額為伺服器的計算結果。本期匯率：每 1 美元兌 HK$${rate}。`,
  );
}

/** What is said under the top-up buttons, always. */
export function topUpTerms(text: Text): string {
  return text(
    'You pay on Stripe, in your browser. Top-up credit is valid for 12 months from purchase. JARVIS AI uses your allowance first, then top-up credit, earliest expiry first.',
    '增值會在瀏覽器經 Stripe 付款。增值額度由購買日起計 12 個月內有效。JARVIS AI 會先使用本期額度，再使用增值額度，並先用最早到期的一筆。',
  );
}

/** Why no top-up can be bought now, or null when one can. An account that owes can: a top-up is how the debt is paid. */
export function topUpBlocked(credit: JarvisAiCredit, text: Text): string | null {
  if (credit.state === 'suspended') return text('JARVIS AI is suspended on this account, so it cannot be topped up.', '這個帳戶的 JARVIS AI 已被暫停，未能增值。');
  if (credit.paused) return text('JARVIS AI is temporarily paused, so top-ups are not on sale. Please try again later.', 'JARVIS AI 暫時停止服務，期間不設增值，請稍後再試。');
  return null;
}

/**
 * The section after a status read that failed (a database error, say): whether JARVIS AI is offered and who
 * is signed in stay as they were read last, and the credit is not known, so the section says it could not be
 * read and keeps its buttons rather than vanishing.
 */
export function afterFailedRead(now: JarvisAiStatus): JarvisAiStatus {
  return { ...now, credit: null };
}

/** The line while a started top-up is waited for, and how the wait ended; empty when nothing is. */
export function topUpStateLine(state: PaymentState, text: Text): string {
  switch (state) {
    case 'waiting': return text('Finish the payment in your browser. JARVIS checks for the new credit for up to two minutes.', '請在瀏覽器完成付款。JARVIS 會檢查新增的額度，最多等候兩分鐘。');
    case 'confirmed': return text('Top-up received. The figures here are up to date.', '已收到增值，此處的數字已更新。');
    case 'unconfirmed': return text('The top-up has not arrived yet. If you completed the payment, choose Refresh shortly. You do not need to pay again.', '增值尚未到帳。如已完成付款，請稍後按「重新整理」，無須再次付款。');
    default: return '';
  }
}

export interface LotLine { id: string; bought: string; paid: string; left: string; status: string }

/** One purchase: when, what was paid, what is left, and when it expires or how it ended. */
export function lotLine(lot: CreditLot, locale: UiLocale, text: Text): LotLine {
  const expires = dayLabel(lot.expires_at, locale);
  let status: string;
  switch (lot.status) {
    case 'active': status = text(`Expires ${expires}`, `${expires} 到期`); break;
    case 'depleted': status = text('Used up', '已用完'); break;
    case 'expired': status = text(`Expired ${expires}`, `已於 ${expires} 到期`); break;
    case 'refunded': status = text('Refunded', '已退款'); break;
    // A status this version does not know: said as the server wrote it, beside the date.
    default: status = text(`${lot.status} (expiry date ${expires})`, `${lot.status}（到期日 ${expires}）`);
  }
  // What is left reads as the balance figure does: credit its two decimals show as nothing is "less than HK$0.01".
  return { id: lot.id, bought: dayLabel(lot.purchased_at, locale), paid: hkd(lot.hkd_paid), left: hkdFor(lot.remaining_usd_micros, lot.remaining_hkd, text), status };
}

/**
 * One notice as a sentence, with only the amounts the server sent. A kind
 * this version does not know is a general line: it is never left out. A
 * notice is the history of one event: what it recorded as owing is said as
 * what happened then (its figure can differ from the account's by a cent,
 * and reads "0.00" for a small one), never as what is owed now.
 */
export function noticeLine(notice: CreditNotice, text: Text): string {
  // A string that is not an HK$ amount is no amount: the sentence is said without it.
  const { hkd: sent, taken_hkd: takenHkd, debt_hkd: owedHkd } = notice;
  // A small debt's own notice can carry "0.00": said without an amount.
  const amount = isHkd(sent) && !(notice.kind === 'debt' && nothing(sent)) ? hkd(sent) : null;
  // What a refund took from other credit, and what could not be taken back.
  const taken = !isHkd(takenHkd) || nothing(takenHkd) ? '' : text(` Of the credit from that purchase already used, ${hkd(takenHkd)} was taken back from your balance.`, `該次購買已使用的額度中，${hkd(takenHkd)} 已從你的餘額扣回。`);
  const owedMicros = (notice.debt_usd_micros ?? 0) > 0;
  const owing = isHkd(owedHkd) && !nothing(owedHkd)
    ? text(` An amount owing of ${hkd(owedHkd)} was recorded then.`, `當時記下一筆 ${hkd(owedHkd)} 的欠款。`)
    : !owedMicros ? ''
    : isHkd(owedHkd) ? text(' An amount owing of less than HK$0.01 was recorded then.', '當時記下一筆不足 HK$0.01 的欠款。')
    : text(' An amount owing was recorded then.', '當時記下一筆欠款。');
  switch (notice.kind) {
    case 'refund':
      return (amount ? text(`${amount} was refunded.`, `已退款 ${amount}。`) : text('A payment was refunded.', '有一筆付款已退款。')) + taken + owing;
    case 'refund_failed':
      return amount
        ? text(`A refund of ${amount} could not be completed. We will follow it up.`, `一筆 ${amount} 的退款未能完成，我們會跟進。`)
        : text('A refund could not be completed. We will follow it up.', '有一筆退款未能完成，我們會跟進。');
    case 'debt':
      return amount
        ? text(`A request finished after its credit was refunded, so its cost of ${amount} was recorded as an amount owing. Your next top-up pays it off first.`, `有一次使用在退款後才完成，費用 ${amount} 已記為欠款，下次增值時會先扣除。`)
        : text('A request finished after its credit was refunded, so its cost was recorded as an amount owing. Your next top-up pays it off first.', '有一次使用在退款後才完成，費用已記為欠款，下次增值時會先扣除。');
    case 'expiry':
      return amount ? text(`${amount} of top-up credit expired.`, `${amount} 的增值額度已到期。`) : text('Some top-up credit expired.', '有增值額度已到期。');
    case 'dispute_opened':
      return (amount ? text(`A payment of ${amount} is in dispute.`, `一筆 ${amount} 的付款出現爭議。`) : text('A payment is in dispute.', '有一筆付款出現爭議。'))
        + text(' Until the dispute is settled, JARVIS AI is suspended on this account and it cannot be topped up.', '爭議解決前，這個帳戶的 JARVIS AI 會暫停，亦不能增值。');
    case 'dispute_won':
      return (amount ? text(`The dispute over a payment of ${amount} has ended and the payment stands.`, `一筆 ${amount} 付款的爭議已結束，該筆付款維持有效。`) : text('A payment dispute has ended and the payment stands.', '一宗付款爭議已結束，該筆付款維持有效。'))
        // Another dispute may still be open, and the account suspended by it: only this one is said to be over.
        + text(' This dispute no longer suspends JARVIS AI.', '這宗爭議已不再令 JARVIS AI 暫停。');
    case 'dispute_lost':
      return (amount ? text(`The dispute over a payment of ${amount} has ended and the money went back to the payer, so its credit was taken back.`, `一筆 ${amount} 付款的爭議已結束，款項已退回付款人，相應的額度已收回。`) : text('A payment dispute has ended and the money went back to the payer, so its credit was taken back.', '一宗付款爭議已結束，款項已退回付款人，相應的額度已收回。'))
        + taken + owing;
    default:
      return text('There is a notice about your JARVIS AI credit that this version of JARVIS cannot show in full.', '有一則關於你的 JARVIS AI 額度的通知，這個版本的 JARVIS 未能完整顯示。');
  }
}

/** What was billed: the server's HK$ amount when it sent one, its micro-US$ figure in US$ when it did not. */
function billed(of: { billed_usd_micros: number } & Parameters<typeof billedHkd>[0], text: Text): string {
  return hkdFor(of.billed_usd_micros, billedHkd(of), text);
}

/** A feature as the server names it (the four JARVIS AI workloads), in the words the local table uses. */
export function workloadLabel(feature: string, text: Text): string {
  return feature === 'voice' ? text('Voice', '語音') : featureLabel(feature, text);
}

/** This period's use by feature, the server's four first and in its order; a feature with no request is left out. */
export function featureLines(credit: JarvisAiCredit, text: Text): { feature: string; label: string; requests: number; billed: string }[] {
  const order = ['chat', 'mail_analysis', 'mail_sort', 'voice'];
  const usage = credit.usage_by_feature ?? {};
  const rank = (feature: string) => (order.includes(feature) ? order.indexOf(feature) : order.length);
  return Object.keys(usage)
    .filter(feature => usage[feature].requests > 0 || usage[feature].billed_usd_micros > 0)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map(feature => ({ feature, label: workloadLabel(feature, text), requests: usage[feature].requests, billed: billed(usage[feature], text) }));
}

/** What paid for one request. */
export function fundingLabel(row: UsageRow, text: Text): string {
  // Its credit was refunded before it finished: that part of the cost is owed, not paid. Whether any of it was
  // paid is read from which figures are above zero; nothing is added up.
  if (row.debt_usd_micros > 0) {
    return row.allowance_usd_micros > 0 || row.topup_usd_micros > 0
      ? text('Includes an amount owing', '包括欠款')
      : text('Recorded as an amount owing', '已記為欠款');
  }
  switch (row.funding_source) {
    case 'allowance': return text('Allowance', '本期額度');
    case 'topup': return text('Top-up credit', '增值額度');
    case 'mixed': return text('Allowance and top-up credit', '本期額度及增值額度');
    case 'none': return text('Not taken from your credit', '沒有從你的額度扣除');
    default: return '–';
  }
}

export interface RequestLine { id: string; time: string; feature: string; model: string; tokens: string; billed: string; paidFrom: string }

/** One request of the list: time, feature, model, token counts and what was billed. No content is ever in it. */
export function requestLine(row: UsageRow, locale: UiLocale, text: Text): RequestLine {
  const count = (n: number) => n.toLocaleString('en-US');
  const failed = row.status === 'error' ? text(' (failed)', '（失敗）') : '';
  return {
    id: row.request_id,
    time: timeLabel(row.time, locale),
    feature: workloadLabel(row.feature, text) + failed,
    model: row.model,
    tokens: text(`${count(row.input_tokens)} in, ${count(row.output_tokens)} out`, `輸入 ${count(row.input_tokens)}，輸出 ${count(row.output_tokens)}`),
    // A request that never finished was charged an estimate.
    billed: billed(row, text) + (row.estimated ? text(' (estimate)', '（估算）') : ''),
    paidFrom: fundingLabel(row, text),
  };
}

/** One line of the credit history. Amounts are always positive: the words say whether credit came or went. */
export function historyLine(row: HistoryRow, locale: UiLocale, text: Text): { day: string; what: string; amount: string } {
  let what: string;
  switch (row.kind) {
    case 'purchase': what = text('Top-up', '增值'); break;
    case 'debt_settlement': what = text('Used to pay off the amount owing', '用於償還欠款'); break;
    case 'refund':
      // A refund sent again after an earlier one failed: that one had taken the credit back, so this takes none.
      what = !(row.usd_micros > 0) && nothing(row.hkd) ? text('Refund: its credit was already taken back earlier', '退款：額度先前已收回') : text('Refund: credit taken back', '退款：收回額度');
      break;
    case 'refund_shortfall': what = text('Refund: taken from other credit', '退款：從其他額度扣回'); break;
    case 'debt': what = text('Recorded as an amount owing', '記為欠款'); break;
    case 'expiry': what = text('Credit expired', '額度到期'); break;
    case 'dispute_opened': what = text('Payment dispute opened', '付款出現爭議'); break;
    case 'dispute_won': what = text('Payment dispute ended: the payment stands', '付款爭議結束：付款維持有效'); break;
    case 'dispute_lost': what = text('Payment dispute ended: the money went back', '付款爭議結束：款項已退回'); break;
    default: what = text('Other entry', '其他帳目');
  }
  return { day: dayLabel(row.at, locale), what, amount: hkdFor(row.usd_micros, row.hkd, text) };
}

/** A list read a page at a time by the server's cursor. */
export interface Paged<T> { items: T[]; next: string | null; started: boolean }

export function emptyPages<T>(): Paged<T> {
  return { items: [], next: null, started: false };
}

/** Whether another page can be asked for: none was read yet, or the last one named a next. */
export function hasMore<T>(list: Paged<T>): boolean {
  return !list.started || list.next !== null;
}

/** Reads the next page with the cursor the page before gave, and adds it; the list as it is when there is none. */
export async function loadNext<T>(list: Paged<T>, read: (cursor: string | null) => Promise<Page<T>>): Promise<Paged<T>> {
  if (!hasMore(list)) return list;
  const page = await read(list.started ? list.next : null);
  return { items: [...list.items, ...page.items], next: page.next_cursor, started: true };
}
