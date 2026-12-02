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

type Text = (en: string, zh: string) => string;

/** The account's credit as the server reports it, in whole micro-US$. */
export interface JarvisAiCredit {
  /** Whether the account may use JARVIS AI now. */
  entitled: boolean;
  /** "grant_trial", "complimentary", "suspended" or "none" today. */
  state: string;
  used_micros: number;
  cap_micros: number;
  /** The service is paused for everyone. */
  paused: boolean;
  period_ends_at: string | null;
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
}

/** signInAndUse rejects with this when JARVIS AI is not offered: by this build, or by the server for this account. */
export const NOT_AVAILABLE = 'jarvis_ai_not_available';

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
 * Signs in when nobody is (the browser opens, as for any JARVIS sign-in),
 * then makes JARVIS AI the one AI in use. `use` is how the caller saves a
 * choice: by default choose_ai, which sends one short test request first, so
 * an account that may not use the service is told before anything is saved.
 * `onSignIn` is told just before the browser sign-in starts: that is when
 * nobody is signed in by the status read here, whatever the caller last saw.
 * Rejects with what went wrong: NOT_AVAILABLE, NOT_SIGNED_IN, the refusal
 * of the test request, or SIGN_IN_CANCELLED (lib/account.ts) when the
 * sign-in was cancelled, which `signInCancelled` recognises and which is
 * not an error to show.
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

/** The line for one of signInAndUse's own rejections; null for a cancelled sign-in (see signInCancelled) and for any other error, which the caller words as it does elsewhere. */
export function refusalLine(error: unknown, text: Text): string | null {
  const reason = String(error);
  if (reason === NOT_AVAILABLE) return text('JARVIS AI is not available for this account right now.', '這個帳戶目前未能使用 JARVIS AI。');
  if (reason === NOT_SIGNED_IN) return text('Sign-in did not finish. Please try again.', '登入未完成，請再試一次。');
  return null;
}

/** Micro-US$ as "US$1.50": the server's figure in whole cents, rounded down, so never more than there is. */
function dollars(micros: number): string {
  return `US$${(Math.floor(Math.max(0, micros) / 10_000) / 100).toFixed(2)}`;
}

/**
 * The one line about the account's credit, from the figures GET /me gave
 * and nothing else; empty when it reported none. The server stops the
 * service once what was used reaches the limit, so what is left is the
 * difference; what was used can pass the limit, and then nothing is left.
 */
export function creditLine(credit: JarvisAiCredit | null, text: Text): string {
  if (!credit) return '';
  // In the order the server refuses a request: the account's suspension before a pause for everyone.
  if (credit.state === 'suspended') return text('JARVIS AI is suspended on this account.', '這個帳戶的 JARVIS AI 已被暫停。');
  if (credit.paused) return text('JARVIS AI is temporarily paused. Please try again later.', 'JARVIS AI 暫時停止服務，請稍後再試。');
  // One answer from the server for a trial that ended and for an account never given one.
  if (!credit.entitled) return text('No JARVIS AI credit is available for this account right now.', '這個帳戶目前沒有可用的 JARVIS AI 額度。');
  if (!(credit.cap_micros > 0)) return '';
  const left = credit.cap_micros - credit.used_micros;
  if (left <= 0) return text('Your JARVIS AI credit is used up.', '你的 JARVIS AI 額度已用完。');
  const total = dollars(credit.cap_micros);
  // Something is left, but under a cent: not "US$0.00", which reads as nothing.
  if (left < 10_000) return text(`Less than US$0.01 of ${total} JARVIS AI credit left.`, `JARVIS AI 額度尚餘不足 US$0.01（共 ${total}）。`);
  return text(`${dollars(left)} of ${total} JARVIS AI credit left.`, `JARVIS AI 額度尚餘 ${dollars(left)}（共 ${total}）。`);
}

/** What using JARVIS AI sends where, said once before it is first used. */
export function disclosure(text: Text): string {
  return text(
    'With JARVIS AI, your requests go through JARVIS\'s server to AI models on AWS Bedrock. Their content is not stored; JARVIS keeps usage figures with your account ID and the time.',
    '使用 JARVIS AI 時，你的請求會經 JARVIS 的伺服器傳送至 AWS Bedrock 上的 AI 模型。請求內容不會被儲存；JARVIS 會保留用量數字，連同你的帳戶識別碼及時間。',
  );
}
