import { useEffect, useRef, useState } from 'react';
import { NOT_SIGNED_IN, SIGN_IN_CANCELLED } from '../lib/account.ts';
import { chooseAi, type CurrentAi } from '../lib/ai-choice.ts';
import { parseAiError, type FailureCode } from '../lib/ai-error.ts';
import { NOT_AVAILABLE, NOT_OFFERED, cancelSignIn, optionStatus, refusalLine, signInAndUse, signInCancelled, type JarvisAiStatus } from '../lib/jarvis-ai-service.ts';
import { jarvisAiAvailable } from '../settings/ai-choice.ts';
import { catalog, type MessageKey } from '../i18n/catalog.ts';

type Text = (en: string, zh: string) => string;

/** What the JARVIS AI option is doing: waiting for the browser sign-in, or for its short test request. */
export type JarvisAiStep = 'sign-in' | 'test' | null;

/**
 * JARVIS AI in first-run setup (ChooseAi). Whether it is offered is the
 * rule Settings uses, on the same status. `use` signs in when nobody is and
 * makes JARVIS AI the AI in use, as the Settings card does (signInAndUse);
 * `onUsed` then gets the AI in use, as after an own key passed its test.
 * When it is refused nothing is chosen and `onFailed` gets the reason and
 * the step it ended. While the status could not be read (`unread`), `use`
 * reads it again instead.
 */
export function useJarvisAiSetup(onUsed: (ai: CurrentAi) => void, onFailed: (error: unknown, during: JarvisAiStep) => void) {
  const [status, setStatus] = useState<JarvisAiStatus>(NOT_OFFERED);
  const [step, setStep] = useState<JarvisAiStep>(null);
  // The code the last attempt's test request was refused with: what the account can do about it is offered beside the line.
  const [refused, setRefused] = useState<FailureCode | null>(null);
  const live = useRef(true);
  // The step as it is now, not as of the last render, and the attempt whose result still counts.
  const now = useRef<JarvisAiStep>(null);
  const attempt = useRef(0);
  const go = (next: JarvisAiStep) => { now.current = next; setStep(next); };
  // The server is being asked about a session the service did not accept, or a status that could not be read: until it answers, what the option says may be stale.
  const [checking, setChecking] = useState(false);
  const held = useRef(false);
  const hold = (on: boolean) => { held.current = on; if (live.current) setChecking(on); };
  const read = (refresh = false) => optionStatus(refresh).then(next => { if (live.current) setStatus(next); });
  const check = async () => { hold(true); await read(true); hold(false); };
  useEffect(() => {
    live.current = true;
    void read();
    return () => {
      live.current = false;
      // The screen was left while the browser was open: the backend lets go of the sign-in.
      if (now.current === 'sign-in') void cancelSignIn().catch(() => {});
    };
  }, []);

  async function use() {
    if (now.current || held.current) return;
    if (status.unread) return check();
    const mine = ++attempt.current;
    const counts = () => live.current && attempt.current === mine;
    go(status.signed_in ? 'test' : 'sign-in');
    setRefused(null);
    let chosen = null as CurrentAi | null;
    let ended = false;
    try {
      await signInAndUse(undefined, async choice => {
        // The wait for the browser was given up: nothing is chosen.
        if (!counts()) throw SIGN_IN_CANCELLED;
        go('test');
        chosen = await chooseAi(choice);
      }, () => {
        // Given up before the browser opened: it stays shut.
        if (!counts()) throw SIGN_IN_CANCELLED;
        // Signed out after all, whatever this screen last read: the step is the browser sign-in, which Cancel ends.
        go('sign-in');
      });
      if (counts()) { go(null); if (chosen) onUsed(chosen); }
    } catch (e) {
      ended = refusalCode(e) === 'signed_out';
      if (counts()) {
        setRefused(refusalCode(e));
        const during = now.current;
        go(null);
        // For a tester's report: an error string or the error card's data, never a token.
        console.warn('JARVIS AI setup failed', e);
        onFailed(e, during);
      }
    }
    if (!live.current) return;
    // A sign-in changes what the option says, and the server may answer for the account without JARVIS AI.
    if (!ended) return void read();
    // A session the service did not accept is checked with the server, so the option asks for a sign-in again.
    await check();
  }

  /**
   * Cancels the wait for the browser: the screen can be used again at once
   * and the backend lets go of the sign-in. The attempt no longer counts, so what
   * it ends with is neither shown nor chosen, a sign-in finished anyway
   * included.
   */
  function cancel() {
    if (now.current !== 'sign-in') return;
    attempt.current++;
    go(null);
    void cancelSignIn().catch(() => {});
  }

  return { offered: jarvisAiAvailable(status), unread: status.unread === true, signedIn: status.signed_in, step, checking, use, cancel, refused, credit: status.credit, reread: () => read(true) };
}

/** The code of a refused test request (the error card's data, ai/failure.rs), or null for any other error. */
export function refusalCode(error: unknown): FailureCode | null {
  const problem = parseAiError(error);
  return problem?.kind === 'failure' ? problem.failure.code : null;
}

/** A catalog message through the screen's `text`. */
const said = (key: MessageKey, text: Text) => text(catalog.en[key], catalog['zh-HK'][key]);

/**
 * A refused test request on this screen. The backend's sentence sends the
 * reader to Settings; here the services a key is brought for are right
 * below, and for an account without credit, the request for test credit
 * and a top-up are offered beside the line (jarvis-ai-access.ts
 * firstRunActions), so the line points there. It says nothing of why an
 * account has no credit, which the server does not tell apart for a new
 * account, and promises none.
 */
function refusedLine(code: FailureCode | null, text: Text): string {
  switch (code) {
    case 'signed_out':
      return text('Please sign in to your JARVIS account again.', '請重新登入 JARVIS 帳戶。');
    case 'not_entitled': case 'credit_used': case 'cap_reached': case 'insufficient_credit':
      return said('firstRunNoCredit', text);
    case 'settle_balance':
      return said('firstRunOwing', text);
    case 'suspended':
      return text('This account cannot use JARVIS AI. You can use your own API key below.', '這個帳戶不能使用 JARVIS AI。你可在下方使用自己的 API 密鑰。');
    case 'paused': case 'unavailable':
      return text('JARVIS AI is temporarily unavailable. You can use your own API key below, or try again later.', 'JARVIS AI 暫時未能使用。你可在下方使用自己的 API 密鑰，或稍後再試。');
    // The request never left this Mac: an own key would not get through either.
    case 'unreachable':
      return text('Could not reach JARVIS AI. Check the network connection and try again.', '未能連接 JARVIS AI。請檢查網絡連線後再試。');
    default:
      return text('JARVIS AI could not be tested just now. You can use your own API key below, or try again later.', '目前未能測試 JARVIS AI。你可在下方使用自己的 API 密鑰，或稍後再試。');
  }
}

/**
 * The line for an attempt that failed, `during` the step it ended; never
 * the error as it came, which may be the backend's English. A refused test
 * request has its own (`refusedLine`), and the service module words "no
 * JARVIS AI for this account" and what the backend says ended a sign-in:
 * the wait for the browser running out, every sign-in port in use, a
 * browser that would not open. A sign-in that did not finish: one another
 * control ended in any step (a sign-in the user cancelled on this screen
 * never gets here, see `cancel`), and whatever else ended the sign-in step.
 * Anything else reads as a test that could not be made.
 */
export function setupFailureLine(error: unknown, text: Text, during: JarvisAiStep): string {
  const code = refusalCode(error);
  if (!code) {
    const unfinished = signInCancelled(error) || (during === 'sign-in' && error !== NOT_AVAILABLE);
    const own = refusalLine(error, text) ?? (unfinished ? refusalLine(NOT_SIGNED_IN, text) : null);
    if (own) return own;
  }
  return refusedLine(code, text);
}
