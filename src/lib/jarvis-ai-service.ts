// JARVIS AI, the managed service: a signed-in user needs no API key of their
// own. Everything Settings and first-run setup need of it is here.
//
// A build offers it only when it was made with the account settings and the
// service's address, and the model registry lists it (commands/ai_choice.rs
// jarvis_ai_status). In the free build `offered` is false and nothing is
// asked of any server. The credit figures are the server's own (GET /me):
// nothing here prices a request or keeps a balance.
import { invoke } from '@tauri-apps/api/core';
import { chooseAi, type AiChoice } from './ai-choice.ts';
import { accountChanged, NOT_SIGNED_IN, SIGN_IN_CANCELLED } from './account.ts';
import { accountCancelSignIn, accountSignIn } from './commands.ts';
import type { PaymentPage } from './types.ts';
import { formatUsd } from './usage.ts';

type Text = (en: string, zh: string) => string;

/** One purchase of top-up credit. HK$ amounts are the server's own strings ("50.00"); one the app could not read is absent. */
export interface CreditLot {
  id: string;
  hkd_paid?: string;
  remaining_usd_micros: number;
  remaining_hkd?: string;
  purchased_at: string;
  expires_at: string;
  /** "active", "depleted", "expired" or "refunded" today. */
  status: string;
}

/** One notice about the account's credit. Only `kind` is always there, and more kinds may come. */
export interface CreditNotice {
  kind: string;
  at: string | null;
  lot_id: string | null;
  hkd: string | null;
  taken_hkd: string | null;
  debt_usd_micros: number | null;
  debt_hkd: string | null;
}

/**
 * The account's credit as the server reports it, in whole micro-US$. The
 * members from `balance` on are top-up credit: a server without top-ups
 * sends none of them, and one the app could not read is left out, so each
 * may be absent. HK$ amounts are the server's own strings; none is worked
 * out here. The `_hkd` members beside a micro-US$ figure came later still:
 * a server before them sends none, and they are read through allowanceHkd,
 * debtHkd and billedHkd below and nowhere else.
 */
export interface JarvisAiCredit {
  /** Whether the account may use JARVIS AI now. */
  entitled: boolean;
  /** "grant_trial", "complimentary", "suspended" or "none"; with top-up credit also "topup" and "debt". */
  state: string;
  used_micros: number;
  cap_micros: number;
  /** The service is paused for everyone. */
  paused: boolean;
  period_ends_at: string | null;
  /** Top-up credit not yet expired, without the allowance. */
  balance?: { usd_micros: number; hkd?: string };
  allowance?: {
    included_usd_micros: number; used_usd_micros: number; resets_at: string | null; hkd_rate?: string;
    included_hkd?: string; used_hkd?: string; remaining_hkd?: string;
  };
  /** In the server's order: spendable first. */
  lots?: CreditLot[];
  /** What the account owes; 0 when nothing. */
  debt_usd_micros?: number;
  debt_hkd?: string;
  usage_by_feature?: Record<string, { requests: number; billed_usd_micros: number; billed_hkd?: string }>;
  /** Newest first. */
  notices?: CreditNotice[];
  /** When the account last asked for free test credit, as the server wrote it; absent when it never did. */
  access_requested_at?: string;
}

/** Mirrors commands::ai_choice::JarvisAiStatus. */
export interface JarvisAiStatus {
  /** False in a build without it, and when the server reports none for this account. */
  offered: boolean;
  signed_in: boolean;
  /** JARVIS AI is the one AI in use. */
  in_use: boolean;
  /** Null when the server has not reported it (signed out, offline). */
  credit: JarvisAiCredit | null;
  /** Set by optionStatus alone: this build offers JARVIS AI, but the status could not be read just now. */
  unread?: boolean;
}

/** signInAndUse rejects with this when JARVIS AI is not offered: by this build, or by the server for this account, which then could not read it. */
export const NOT_AVAILABLE = 'jarvis_ai_not_available';

/**
 * Why a browser sign-in ended with nobody signed in, as auth/cognito.rs
 * says it: the browser did not come back in time, another program holds
 * every port the sign-in can use, or no browser could be opened.
 */
export const SIGN_IN_TIMED_OUT = 'sign_in_timed_out';
export const SIGN_IN_PORTS_BUSY = 'sign_in_ports_busy';
export const SIGN_IN_BROWSER_FAILED = 'sign_in_browser_failed';

/** What every caller shows when the status cannot be read: no JARVIS AI. */
export const NOT_OFFERED: JarvisAiStatus = { offered: false, signed_in: false, in_use: false, credit: null };

/** JARVIS AI as it stands. `refresh` asks the server for the credit again. */
export function status(refresh = false): Promise<JarvisAiStatus> {
  return invoke<JarvisAiStatus>('jarvis_ai_status', { refresh });
}

/**
 * Whether JARVIS AI is offered: the one answer for Settings and for
 * first-run setup. False in the free build, when the server reports no
 * JARVIS AI for the signed-in account, and when the status cannot be read.
 */
export async function offered(): Promise<boolean> {
  try { return (await status()).offered; } catch { return false; }
}

/**
 * Whether this build offers JARVIS AI, read on this Mac alone: no request
 * is sent. The paywall asks this, not `offered`: a status read that failed,
 * or a server that reported no credit this time, does not take top-ups off
 * its offer screen. False when it cannot be asked.
 */
export async function inBuild(): Promise<boolean> {
  try { return await invoke<boolean>('jarvis_ai_in_build'); } catch { return false; }
}

/**
 * The status for the screens that draw the JARVIS AI option (first-run setup
 * and Settings > Your AI); never rejects. In a build that offers JARVIS AI,
 * one that says "not offered" is a read that failed, here or on the server
 * (GET /me then answers without JARVIS AI): `unread` is set, and the option
 * stays on the screen and offers to read it again.
 */
export async function optionStatus(refresh = false): Promise<JarvisAiStatus> {
  const now = await status(refresh).catch(() => NOT_OFFERED);
  return now.offered || !(await inBuild()) ? now : { ...now, unread: true };
}

/**
 * Signs in when nobody is (the browser opens, as for any JARVIS sign-in),
 * then makes JARVIS AI the one AI in use. `use` is how the caller saves a
 * choice: by default choose_ai, which sends one short test request first, so
 * an account that may not use the service is told before anything is saved.
 * `onSignIn` is told just before the browser sign-in starts: that is when
 * nobody is signed in by the status read here, whatever the caller last saw.
 * Rejects with what went wrong: NOT_AVAILABLE, NOT_SIGNED_IN, why the
 * browser sign-in ended (SIGN_IN_TIMED_OUT and the two beside it), the
 * refusal of the test request, or SIGN_IN_CANCELLED (lib/account.ts) when
 * the sign-in was cancelled, which `signInCancelled` recognises and which
 * is not an error to show.
 */
export async function signInAndUse(provider?: 'google', use: (choice: AiChoice) => Promise<unknown> = chooseAi, onSignIn?: () => void): Promise<void> {
  const now = await status();
  if (!now.offered) throw NOT_AVAILABLE;
  if (!now.signed_in) {
    onSignIn?.();
    const account = await accountSignIn(provider);
    accountChanged(account);
    if (!account.signed_in) throw NOT_SIGNED_IN;
    // The server may answer for this account without JARVIS AI.
    if (!(await status()).offered) throw NOT_AVAILABLE;
  }
  await use({ provider: 'jarvis_ai' });
}

/** The button that runs signInAndUse, for what pressing it does: Settings and first-run setup say it alike. */
export function actionLabel(signedIn: boolean, text: Text): string {
  return signedIn ? text('Use JARVIS AI', '使用 JARVIS AI') : text('Sign in to use JARVIS AI', '登入以使用 JARVIS AI');
}

/**
 * Ends the sign-in that signInAndUse is waiting on, as when the user closed
 * the browser tab: signInAndUse then rejects with a value `signInCancelled`
 * recognises, and the backend lets go of the sign-in at once. Does nothing
 * when no sign-in is waiting.
 */
export function cancelSignIn(): Promise<void> {
  return accountCancelSignIn();
}

/** Whether signInAndUse rejected because the sign-in was cancelled: nothing went wrong, and there is nothing to show. */
export function signInCancelled(error: unknown): boolean {
  return typeof error === 'string' && error === SIGN_IN_CANCELLED;
}

/**
 * The line for one of signInAndUse's own rejections, and for a browser
 * sign-in the backend could not start or stopped waiting for; null for a
 * cancelled sign-in (see signInCancelled) and for any other error, which the
 * caller words as it does elsewhere.
 */
export function refusalLine(error: unknown, text: Text): string | null {
  const reason = String(error);
  if (reason === NOT_AVAILABLE) return text('The status of JARVIS AI could not be read just now. Please try again.', '目前未能讀取 JARVIS AI 的狀態，請再試一次。');
  if (reason === NOT_SIGNED_IN) return text('Sign-in did not finish. Please try again.', '登入未完成，請再試一次。');
  if (reason === SIGN_IN_TIMED_OUT) return text('Sign-in ran out of time before you finished in the browser. If you created an account there, it was saved. Please sign in again.', '登入已逾時，未能及時在瀏覽器完成登入。如你剛才已建立帳戶，帳戶仍然有效，請再登入一次。');
  if (reason === SIGN_IN_PORTS_BUSY) return text('JARVIS could not start the sign-in: another program is using the ports it needs (47821 to 47823). Quit that program or restart your Mac, then sign in again.', '未能開始登入：另一個程式正在使用登入所需的連接埠（47821 至 47823）。請結束該程式或重新啟動 Mac，然後再登入。');
  if (reason === SIGN_IN_BROWSER_FAILED) return text('JARVIS could not open your browser for the sign-in. Check that your Mac has a default web browser set, then sign in again.', '未能開啟瀏覽器以進行登入。請確認此 Mac 已設定預設網頁瀏覽器，然後再登入。');
  return null;
}

/**
 * The line for a browser sign-in that ended with nobody signed in, for the
 * account's own sign-in controls (the sidebar, Settings > Account, the
 * paywall). The backend's own English is never shown as it came: whatever
 * refusalLine has no line for reads "did not finish". A cancelled sign-in is
 * not an error, and the caller leaves it out first.
 */
export function signInFailureLine(error: unknown, text: Text): string {
  return refusalLine(error, text) ?? refusalLine(NOT_SIGNED_IN, text)!;
}

/** Micro-US$ as "US$1.50": the server's figure in whole cents, rounded down, so never more than there is. */
export function dollars(micros: number): string {
  return `US$${(Math.floor(Math.max(0, micros) / 10_000) / 100).toFixed(2)}`;
}

/** Micro-US$ as the request table shows US$: small amounts keep their decimals. */
export function usd(micros: number): string {
  return formatUsd(Math.max(0, micros) / 1_000_000);
}

/**
 * Whether the server sent an HK$ amount in the one form it writes them:
 * digits, a point and two decimals ("63.20"). Anything else (a sign, an
 * exponent, a separator, a space, nothing) is not shown as money.
 */
export function isHkd(amount: string | null | undefined): amount is string {
  return typeof amount === 'string' && /^\d+\.\d{2}$/.test(amount);
}

/**
 * An HK$ amount as the server wrote it ("1280.00"), shown as "HK$1,280.00":
 * the same digits, grouped. Anything else the server sent is not an amount
 * and reads "–". Nothing is converted or rounded here.
 */
export function hkd(amount: string | null | undefined): string {
  return isHkd(amount) ? `HK$${amount.replace(/\B(?=(\d{3})+\.)/g, ',')}` : '–';
}

/**
 * An HK$ amount the server sent for a micro-US$ figure. One above zero that
 * its two decimals show as nothing is "less than HK$0.01", not "HK$0.00".
 * One that is not an HK$ amount gives way to the server's US$ figure.
 */
export function hkdFor(micros: number, amount: string | null | undefined, text: Text): string {
  if (!isHkd(amount)) return usd(micros);
  if (micros > 0 && /^0+\.00$/.test(amount)) return text('less than HK$0.01', '不足 HK$0.01');
  return hkd(amount);
}

// The HK$ amounts the server works out beside its micro-US$ figures, each
// under the name it is sent by. These three are the only readers: a server
// before them sends none, the answer is then null, and the caller shows the
// US$ figure as before.

/**
 * The allowance in the server's HK$: what the period includes, what is used
 * and what is left (its own figure, never included less used worked out
 * here). Null unless all three came, so one figure is never in two currencies.
 */
export function allowanceHkd(credit: JarvisAiCredit | null | undefined): { included: string; used: string; left: string } | null {
  const allowance = credit?.allowance;
  if (!allowance || !isHkd(allowance.included_hkd) || !isHkd(allowance.used_hkd) || !isHkd(allowance.remaining_hkd)) return null;
  return { included: allowance.included_hkd, used: allowance.used_hkd, left: allowance.remaining_hkd };
}

/** What the account owes in HK$, which the server rounds up: the least a top-up must be to clear it. "0.00" when nothing is owed. */
export function debtHkd(credit: JarvisAiCredit | null | undefined): string | null {
  const amount = credit?.debt_hkd;
  return isHkd(amount) ? amount : null;
}

/**
 * What one feature this period, or one request, was billed in HK$. Each is
 * rounded on its own, so these are never added up: a total is the server's
 * figure for the feature.
 */
export function billedHkd(billed: { billed_hkd?: string | null }): string | null {
  const amount = billed.billed_hkd;
  return isHkd(amount) ? amount : null;
}

/** The debt the server reports, or 0 when it reports none. */
export function debtMicros(credit: JarvisAiCredit | null | undefined): number {
  return Math.max(0, credit?.debt_usd_micros ?? 0);
}

/**
 * Whether the account has top-up credit it can spend now: a balance above
 * zero, and neither an amount owing nor a suspension (a dispute included),
 * which stop the service whatever the balance.
 */
export function spendableBalance(credit: JarvisAiCredit | null | undefined): boolean {
  if (!credit || credit.state === 'debt' || credit.state === 'suspended' || debtMicros(credit) > 0) return false;
  return (credit.balance?.usd_micros ?? 0) > 0;
}

/** The top-up balance as the server's HK$ string; something left that its two decimals show as nothing is not "HK$0.00". */
export function balanceLabel(balance: { usd_micros: number; hkd?: string }, text: Text): string {
  return hkdFor(balance.usd_micros, balance.hkd, text);
}

/**
 * The one line about the account's credit, from the figures GET /me gave
 * and nothing else; empty when it reported none. The server stops the
 * service once what was used reaches the limit, so what is left is the
 * difference; what was used can pass the limit, and then nothing is left.
 * A top-up balance is said beside it, in the server's HK$; a server without
 * top-ups reports none, and the line is then what it always was. What is
 * left of the allowance is said in the server's HK$ when it sent them, and
 * in US$ when it did not; a line in US$ leaves the balance to its own figure,
 * so no line has two currencies.
 */
export function creditLine(credit: JarvisAiCredit | null, text: Text): string {
  if (!credit) return '';
  // In the order the server refuses a request: the account's suspension, an amount owing, then a pause for everyone.
  if (credit.state === 'suspended') return text('JARVIS AI is suspended on this account.', '這個帳戶的 JARVIS AI 已被暫停。');
  if (credit.state === 'debt') return text('This account has an amount owing, so JARVIS AI has stopped. Your next top-up pays it off first.', '這個帳戶有欠款，JARVIS AI 已停止服務。下一次增值會先償還欠款。');
  if (credit.paused) return text('JARVIS AI is temporarily paused. Please try again later.', 'JARVIS AI 暫時停止服務，請稍後再試。');
  // One answer from the server for a trial that ended, an account never given one, and a top-up balance at zero.
  if (!credit.entitled) return text('No JARVIS AI credit is available for this account right now.', '這個帳戶目前沒有可用的 JARVIS AI 額度。');
  const balance = credit.balance && credit.balance.usd_micros > 0 ? balanceLabel(credit.balance, text) : null;
  const topUp = balance ? text(`Top-up balance: ${balance}.`, `增值餘額：${balance}。`) : '';
  // Top-up credit only: no allowance to report.
  if (!(credit.cap_micros > 0)) return balance ? text(`JARVIS AI top-up balance: ${balance}.`, `JARVIS AI 增值餘額：${balance}。`) : '';
  const left = credit.cap_micros - credit.used_micros;
  if (left <= 0) {
    // The service goes on with the top-up balance.
    return balance
      ? text(`The JARVIS AI credit included with your account is used up. ${topUp}`, `你的帳戶所包含的 JARVIS AI 額度已用完。${topUp}`)
      : text('Your JARVIS AI credit is used up.', '你的 JARVIS AI 額度已用完。');
  }
  const also = topUp && text(` ${topUp}`, topUp);
  // The server's HK$ amounts are about the allowance; they are said here only when that is the limit and the use this line is about.
  const inHkd = credit.allowance?.included_usd_micros === credit.cap_micros && credit.allowance.used_usd_micros === credit.used_micros ? allowanceHkd(credit) : null;
  if (inHkd) {
    const total = hkd(inHkd.included);
    // Something is left that the server's two decimals show as nothing.
    if (/^0+\.00$/.test(inHkd.left)) return text(`Less than HK$0.01 of ${total} JARVIS AI credit left.`, `JARVIS AI 額度尚餘不足 HK$0.01（共 ${total}）。`) + also;
    return text(`${hkd(inHkd.left)} of ${total} JARVIS AI credit left.`, `JARVIS AI 額度尚餘 ${hkd(inHkd.left)}（共 ${total}）。`) + also;
  }
  // In US$ the line says the allowance alone: the top-up balance, in the server's HK$, is in its own figure beside it.
  const total = dollars(credit.cap_micros);
  // Something is left, but under a cent: not "US$0.00", which reads as nothing.
  if (left < 10_000) return text(`Less than US$0.01 of ${total} JARVIS AI credit left.`, `JARVIS AI 額度尚餘不足 US$0.01（共 ${total}）。`);
  return text(`${dollars(left)} of ${total} JARVIS AI credit left.`, `JARVIS AI 額度尚餘 ${dollars(left)}（共 ${total}）。`);
}

/** The top-ups on sale, in HK$. The server refuses an amount it does not sell. */
export const TOP_UP_PACKS_HKD = [50, 100, 200] as const;

/** One page of a list the server pages by cursor. */
export interface Page<T> { items: T[]; next_cursor: string | null }

/** Mirrors payments::credit::UsageRow: one JARVIS AI request, with no content. */
export interface UsageRow {
  request_id: string;
  time: string;
  feature: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  billed_usd_micros: number;
  /** The same in the server's HK$; null from a server before it. Read through billedHkd. */
  billed_hkd: string | null;
  /** "ok" or "error". */
  status: string;
  /** "allowance", "topup", "mixed" or "none". */
  funding_source: string;
  allowance_usd_micros: number;
  topup_usd_micros: number;
  /** Above 0 when the request's credit was refunded before it finished: that part of its cost is owed. */
  debt_usd_micros: number;
  /** The request never finished and was charged an estimate. */
  estimated: boolean;
}

/** Mirrors payments::credit::HistoryRow. The amount is always positive; `kind` says whether credit was added or taken. */
export interface HistoryRow {
  kind: string;
  at: string;
  /** Null where no HK$ figure applies. */
  hkd: string | null;
  usd_micros: number;
}

/**
 * Opens Stripe Checkout in the browser for one top-up. Nothing is credited
 * by this: the server credits a paid top-up, and the status is read again.
 * Rejects with one of TOP_UP_ERRORS, or not_signed_in.
 */
export function startTopUp(pack: number, locale: 'en' | 'zh-HK'): Promise<PaymentPage> {
  return invoke<PaymentPage>('payments_start_topup', { pack, locale });
}

/** One page of the account's JARVIS AI requests, newest first. */
export function usagePage(cursor: string | null): Promise<Page<UsageRow>> {
  return invoke<Page<UsageRow>>('jarvis_ai_usage', { cursor });
}

/** One page of the account's credit history, newest first. */
export function historyPage(cursor: string | null): Promise<Page<HistoryRow>> {
  return invoke<Page<HistoryRow>>('jarvis_ai_billing_history', { cursor });
}

/**
 * Whether a top-up started when the account stood at `before` has reached
 * it at `after`: a purchase not listed before, or a higher balance. A
 * smaller amount owing alone is not one: a top-up pays the debt off first,
 * but so does the hold a request releases when it finishes. A top-up that
 * only paid off a debt is still listed as a purchase, so it is found by its
 * new id. The caller compares readings of one account only.
 */
export function topUpArrived(before: JarvisAiCredit | null | undefined, after: JarvisAiCredit | null | undefined): boolean {
  if (!before || !after) return false;
  const known = new Set((before.lots ?? []).map(lot => lot.id));
  if ((after.lots ?? []).some(lot => !known.has(lot.id))) return true;
  return (after.balance?.usd_micros ?? 0) > (before.balance?.usd_micros ?? 0);
}

/** The line for a top-up that could not be started (payments::credit::CreditError); never the error as it came. */
export function topUpErrorLine(error: unknown, text: Text): string {
  switch (String(error)) {
    case 'billing_busy': return text('Another payment for this account is still being processed. Please try again shortly.', '這個帳戶的另一項付款仍在處理中，請稍後再試。');
    case 'paused': return text('JARVIS AI is temporarily paused, so top-ups are not on sale. Please try again later.', 'JARVIS AI 暫時停止服務，期間不設增值，請稍後再試。');
    case 'suspended': return text('JARVIS AI is suspended on this account, so it cannot be topped up.', '這個帳戶的 JARVIS AI 已被暫停，未能增值。');
    case 'topup_unavailable': return text('Top-ups are not available right now. Please try again later.', '目前未能增值，請稍後再試。');
    case NOT_SIGNED_IN: return text('Please sign in to your JARVIS account again.', '請重新登入 JARVIS 帳戶。');
    default: return text('The top-up could not be started. Check the network connection and try again.', '未能開始增值。請檢查網絡連線後再試。');
  }
}

/** What using JARVIS AI sends where, said once before it is first used. */
export function disclosure(text: Text): string {
  return text(
    'With JARVIS AI, your requests go through JARVIS\'s server to AI models on AWS Bedrock. Their content is not stored; JARVIS keeps usage figures with your account ID and the time.',
    '使用 JARVIS AI 時，你的請求會經 JARVIS 的伺服器傳送至 AWS Bedrock 上的 AI 模型。請求內容不會被儲存；JARVIS 會保留用量數字，連同你的帳戶識別碼及時間。',
  );
}
