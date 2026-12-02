import { useEffect, useRef, useState } from 'react';
import { NOT_SIGNED_IN, SIGN_IN_CANCELLED } from '../lib/account.ts';
import { chooseAi, type CurrentAi } from '../lib/ai-choice.ts';
import { errorLine } from '../lib/ai-error.ts';
import { NOT_OFFERED, cancelSignIn, refusalLine, signInAndUse, signInCancelled, status as readStatus, type JarvisAiStatus } from '../lib/jarvis-ai-service.ts';
import { jarvisAiAvailable } from '../settings/ai-choice.ts';

type Text = (en: string, zh: string) => string;

/** What the JARVIS AI option is doing: waiting for the browser sign-in, or for its short test request. */
export type JarvisAiStep = 'sign-in' | 'test' | null;

/**
 * JARVIS AI in first-run setup (ChooseAi). Whether it is offered is the
 * rule Settings uses, on the same status. `use` signs in when nobody is and
 * makes JARVIS AI the AI in use, as the Settings card does (signInAndUse);
 * `onUsed` then gets the AI in use, as after an own key passed its test.
 * When it is refused nothing is chosen and `onFailed` gets the reason.
 */
export function useJarvisAiSetup(onUsed: (ai: CurrentAi) => void, onFailed: (error: unknown) => void) {
  const [status, setStatus] = useState<JarvisAiStatus>(NOT_OFFERED);
  const [step, setStep] = useState<JarvisAiStep>(null);
  const live = useRef(true);
  // The step as it is now, not as of the last render, and the attempt whose result still counts.
  const now = useRef<JarvisAiStep>(null);
  const attempt = useRef(0);
  const go = (next: JarvisAiStep) => { now.current = next; setStep(next); };
  const read = () => readStatus().then(next => { if (live.current) setStatus(next); }, () => { if (live.current) setStatus(NOT_OFFERED); });
  useEffect(() => { live.current = true; void read(); return () => { live.current = false; }; }, []);

  async function use() {
    if (now.current) return;
    const mine = ++attempt.current;
    const counts = () => live.current && attempt.current === mine;
    go(status.signed_in ? 'test' : 'sign-in');
    let chosen = null as CurrentAi | null;
    try {
      await signInAndUse(undefined, async choice => {
        // The wait for the browser was given up: nothing is chosen.
        if (!counts()) throw SIGN_IN_CANCELLED;
        go('test');
        chosen = await chooseAi(choice);
      });
      if (counts()) { go(null); if (chosen) onUsed(chosen); }
    } catch (e) {
      if (counts()) { go(null); onFailed(e); }
    }
    // A sign-in changes what the option says, and the server may answer for the account without JARVIS AI.
    if (live.current) void read();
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

  return { offered: jarvisAiAvailable(status), signedIn: status.signed_in, step, use, cancel };
}

/**
 * The line for an attempt that was refused: the service module's for its
 * own refusals; any other error as the AI step words it (the backend's
 * sentence for a refused test). A sign-in the user cancelled on this screen
 * never gets here (`cancel`), so one that ended as cancelled is the wait
 * for the browser running out: the sign-in did not finish.
 */
export function setupFailureLine(error: unknown, text: Text): string {
  const reason = signInCancelled(error) ? NOT_SIGNED_IN : error;
  return refusalLine(reason, text) ?? errorLine(reason, text);
}
