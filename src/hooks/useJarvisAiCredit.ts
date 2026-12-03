import { useEffect, useRef, useState } from 'react';
import { createAccountOperationGuard, onAccountChanged } from '../lib/account.ts';
import { createAccountMonitor, type PaymentState } from '../lib/account-monitor.ts';
import { accountStatus, paymentsReopenUrl } from '../lib/commands.ts';
import { requestTestCredit, type AccessOutcome } from '../lib/jarvis-ai-access.ts';
import { startTopUp, topUpArrived, type JarvisAiCredit } from '../lib/jarvis-ai-service.ts';
import type { PaymentPage } from '../lib/types.ts';

/** startTopUp opened no browser: the page is kept, to be opened again. */
export const BROWSER_FAILED = 'browser_failed';

/**
 * The request for free test credit. One at a time; a reply that arrives
 * after a sign-in or sign-out anywhere in the app belongs to the account
 * before, so it is not shown, and what was shown for that account goes.
 */
export function useTestCreditRequest(send: () => Promise<AccessOutcome> = requestTestCredit) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<AccessOutcome | null>(null);
  const live = useRef(true);
  const running = useRef(false);
  const guard = useRef(createAccountOperationGuard());
  useEffect(() => {
    live.current = true;
    const unsubscribe = onAccountChanged(() => { guard.current.invalidate(); running.current = false; setBusy(false); setOutcome(null); });
    return () => { live.current = false; unsubscribe(); };
  }, []);

  async function ask() {
    if (running.current) return;
    running.current = true;
    const current = guard.current.capture();
    setBusy(true);
    setOutcome(null);
    const result = await send();
    if (!live.current || !current()) return;
    running.current = false;
    setBusy(false);
    setOutcome(result);
  }

  return { busy, outcome, ask };
}

/**
 * One top-up from first-run setup, waited for as Settings > Usage waits
 * (JarvisAiCredit.tsx): the account is read every few seconds for up to two
 * minutes, and the top-up has arrived once a purchase not listed before, or
 * a higher balance, shows (topUpArrived). What the account stood at is
 * dropped once the top-up is confirmed, when nobody is signed in, and on
 * any sign-in or sign-out in the app. `onArrived` is told once it is there.
 */
export function useJarvisAiTopUp(credit: JarvisAiCredit | null, onArrived: () => void) {
  const [page, setPage] = useState<PaymentPage | null>(null);
  const [payment, setPayment] = useState<PaymentState>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const live = useRef(true);
  const before = useRef<JarvisAiCredit | null>(null);
  const forget = () => { before.current = null; };
  const monitor = useRef<ReturnType<typeof createAccountMonitor> | null>(null);
  const arrived = useRef(onArrived);
  arrived.current = onArrived;

  // Read by hand, or on coming back from the browser after the wait ran out: credit that is there now ends it as received.
  async function check(force = true) {
    if (!before.current) return;
    const next = await accountStatus(force).catch(() => null);
    if (!live.current || !next) return;
    if (!next.signed_in) return forget();
    if (topUpArrived(before.current, next.jarvis_ai)) { forget(); monitor.current?.cancelPayment(); setPayment('confirmed'); arrived.current(); }
  }

  useEffect(() => {
    live.current = true;
    const watcher = createAccountMonitor({
      fetchStatus: accountStatus,
      onStatus: next => { if (!next.signed_in) forget(); },
      onPayment: state => { if (state === 'confirmed') { forget(); arrived.current(); } setPayment(state); },
      onError: () => {},
      confirmed: next => topUpArrived(before.current, next.jarvis_ai),
    });
    monitor.current = watcher;
    const resume = () => { if (document.visibilityState !== 'hidden') void check(false); };
    window.addEventListener('focus', resume);
    const unsubscribe = onAccountChanged(() => { forget(); watcher.cancelPayment(); setPage(null); });
    return () => {
      live.current = false;
      unsubscribe();
      window.removeEventListener('focus', resume);
      watcher.dispose();
      monitor.current = null;
    };
  }, []);

  async function start(pack: number, locale: 'en' | 'zh-HK') {
    setError(null);
    setBusy(true);
    monitor.current?.cancelPayment();
    before.current = credit;
    try {
      const opened = await startTopUp(pack, locale);
      if (!live.current) return;
      setPage(opened);
      if (opened.browser_opened) monitor.current?.waitForPayment();
      else setError(BROWSER_FAILED);
    } catch (e) {
      if (live.current) { forget(); setError(e); }
    } finally {
      if (live.current) setBusy(false);
    }
  }

  async function reopen() {
    if (!page) return;
    setError(null);
    try {
      const next = await paymentsReopenUrl(page.url, page.session_generation);
      if (!live.current) return;
      setPage(next);
      if (next.browser_opened) monitor.current?.waitForPayment();
      else setError(BROWSER_FAILED);
    } catch (e) {
      if (live.current) setError(e);
    }
  }

  return { page, payment, busy, error, start, reopen, check };
}
