import { useEffect, useRef, useState } from 'react';
import { useUiLocale } from '../../i18n';
import { onAccountChanged } from '../../lib/account';
import { createAccountMonitor, type PaymentState } from '../../lib/account-monitor';
import { accountStatus, paymentsReopenUrl } from '../../lib/commands';
import { NOT_OFFERED, TOP_UP_PACKS_HKD, creditLine, historyPage, startTopUp, status as jarvisAiStatus, topUpArrived, topUpErrorLine, usagePage, type HistoryRow, type JarvisAiCredit as Credit, type JarvisAiStatus, type UsageRow } from '../../lib/jarvis-ai-service';
import type { PaymentPage } from '../../lib/types';
import Button from '../../ui/Button';
import { sectionLabel } from '../sections';
import { useSettingsDialog } from '../SettingsContext';
import { useTestCreditRequest } from '../../hooks/useJarvisAiCredit';
import { usePlan } from '../../hooks/usePlan';
import { accessView, settingsMayRequest } from '../../lib/jarvis-ai-access';
import { afterFailedRead, creditFigures, dayLabel, emptyPages, featureLines, hasMore, historyLine, loadNext, lotLine, noticeLine, rateNote, requestLine, topUpBlocked, topUpStateLine, topUpTerms, type Paged } from '../jarvis-credit-view';

/**
 * Settings > Usage, JARVIS AI: the account's credit as the server reports
 * it, the three top-ups, and the account's own requests and credit history.
 * Only in a build that offers JARVIS AI, for an account the server reports
 * it for; anywhere else it renders nothing and Usage is as it was. Every
 * figure is the server's (GET /me, /usage, /billing/history): nothing is
 * priced or converted here, and the lists hold no content of any request.
 */
export default function JarvisAiCredit({ id, title }: { id: string; title: string }) {
  const { locale, t, text } = useUiLocale();
  const { openSettings } = useSettingsDialog();
  const [status, setStatus] = useState<JarvisAiStatus>(NOT_OFFERED);
  // A top-up that was started: its page (to open again), and how the wait for its credit stands.
  const [page, setPage] = useState<PaymentPage | null>(null);
  const [payment, setPayment] = useState<PaymentState>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [requests, setRequests] = useState<Paged<UsageRow>>(emptyPages);
  const [history, setHistory] = useState<Paged<HistoryRow>>(emptyPages);
  const [listError, setListError] = useState<'requests' | 'history' | null>(null);
  const live = useRef(true);
  // What the account stood at when the top-up started: its credit has arrived once the account shows more.
  // It is kept for that sign-in only, and until the top-up is confirmed: then nothing is compared with it again.
  const before = useRef<Credit | null>(null);
  const forget = () => { before.current = null; };
  const monitor = useRef<ReturnType<typeof createAccountMonitor> | null>(null);
  // Free test credit, given only when the founder approves a request.
  const ask = useTestCreditRequest();
  // Pro includes HK$50 of JARVIS AI usage a month: its allowance is named as Pro's.
  const plan = usePlan();

  // `refresh` asks the server again; without it a figure read in the last minute is shown.
  const read = (refresh = true) => jarvisAiStatus(refresh).then(next => {
    if (!live.current) return;
    if (!next.signed_in) forget();
    setStatus(next);
    // Read after the wait ran out, or on coming back from the browser: the credit may be there now.
    if (topUpArrived(before.current, next.credit)) { forget(); monitor.current?.cancelPayment(); setPayment('confirmed'); }
  }, () => { if (live.current) setStatus(afterFailedRead); });

  useEffect(() => {
    live.current = true;
    const watcher = createAccountMonitor({
      fetchStatus: accountStatus,
      onStatus: next => {
        if (!next.signed_in) forget();
        setStatus(now => ({ ...now, signed_in: next.signed_in, credit: next.jarvis_ai ?? null }));
      },
      onPayment: state => { if (state === 'confirmed') forget(); setPayment(state); },
      onError: () => {},
      confirmed: next => topUpArrived(before.current, next.jarvis_ai),
    });
    monitor.current = watcher;
    void read();
    // The payment page sends the user back to JARVIS: the account is read again.
    const resume = () => { if (document.visibilityState !== 'hidden') void read(false); };
    window.addEventListener('focus', resume);
    // A sign-in or sign-out anywhere in the app: a top-up started before belongs to that session, so the wait for it ends.
    const unsubscribe = onAccountChanged(() => { forget(); watcher.cancelPayment(); setPage(null); });
    return () => {
      live.current = false;
      unsubscribe();
      window.removeEventListener('focus', resume);
      watcher.dispose();
      monitor.current = null;
    };
  }, []);

  if (!status.offered) return null;
  const credit = status.credit;
  const ai = sectionLabel('ai', text);

  const failed = (e: unknown) => { setBusy(false); setError(topUpErrorLine(e, text)); };
  async function topUp(pack: number) {
    setError('');
    setBusy(true);
    monitor.current?.cancelPayment();
    before.current = credit;
    const opened = await startTopUp(pack, locale);
    if (!live.current) return;
    setBusy(false);
    setPage(opened);
    if (opened.browser_opened) monitor.current?.waitForPayment();
    else setError(t('billingBrowserFailed'));
  }
  async function reopen() {
    if (!page) return;
    setError('');
    const next = await paymentsReopenUrl(page.url, page.session_generation);
    if (!live.current) return;
    setPage(next);
    if (next.browser_opened) monitor.current?.waitForPayment();
    else setError(t('billingBrowserFailed'));
  }
  async function moreRequests() {
    setListError(null);
    const next = await loadNext(requests, usagePage);
    if (live.current) setRequests(next);
  }
  async function moreHistory() {
    setListError(null);
    const next = await loadNext(history, historyPage);
    if (live.current) setHistory(next);
  }
  const listFailed = (list: 'requests' | 'history') => () => setListError(list);
  const couldNotLoad = <p className="ui-secret-error" role="alert">{text('Could not load this list. Check the network connection and try again.', '無法載入此清單。請檢查網絡連線後再試。')}</p>;

  let body;
  if (!status.signed_in) {
    body = <p className="settings-usage-empty">
      {text('Sign in to your JARVIS account to see your JARVIS AI credit.', '登入 JARVIS 帳戶後，即可查看你的 JARVIS AI 額度。')} <Button kind="quiet" onClick={() => openSettings('ai')}>{text(`Go to ${ai}`, `前往「${ai}」`)}</Button>
    </p>;
  } else if (!credit) {
    body = <p className="settings-usage-empty">
      {text('Your JARVIS AI credit could not be read just now.', '目前未能讀取你的 JARVIS AI 額度。')} <Button kind="quiet" onClick={() => read()}>{t('retry')}</Button>
    </p>;
  } else {
    const blocked = topUpBlocked(credit, text);
    const lots = credit.lots ?? [];
    const notices = credit.notices ?? [];
    const features = featureLines(credit, text);
    const state = topUpStateLine(payment, text);
    const rate = rateNote(credit, text);
    const access = settingsMayRequest(credit) ? accessView(credit, ask.outcome, locale, t) : null;
    body = <>
      <p className="ui-hint" role="status">{creditLine(credit, text)}</p>
      <div className="settings-usage-tiles">
        {creditFigures(credit, locale, text, plan.access === 'pro').map(figure => (
          <div key={figure.key} className="settings-usage-tile">
            <div className="settings-usage-tile-label">{figure.label}</div>
            <div className="settings-usage-tile-value">{figure.value}</div>
            <div className="ui-hint">{figure.hint}</div>
          </div>
        ))}
      </div>

      <div className="settings-credit-actions">
        {TOP_UP_PACKS_HKD.map(pack => <Button key={pack} kind="secondary" disabled={blocked !== null || busy || payment === 'waiting'} onClick={() => topUp(pack)} onError={failed}>{text(`Top up HK$${pack}`, `增值 HK$${pack}`)}</Button>)}
        {page && payment !== 'confirmed' && <Button kind="quiet" onClick={reopen} onError={failed}>{t('reopenCheckout')}</Button>}
        {payment === 'unconfirmed' && <Button kind="quiet" onClick={() => read()}>{t('refresh')}</Button>}
        {access?.button && <Button kind="secondary" busy={ask.busy} onClick={ask.ask}>{ask.busy ? t('testCreditSending') : t('testCreditRequest')}</Button>}
      </div>
      {access?.line && <p className={access.alert ? 'ui-secret-error' : 'ui-hint'} role={access.alert ? 'alert' : 'status'}>{access.line}</p>}
      {blocked && <p className="ui-hint">{blocked}</p>}
      {state && <p className="ui-hint" role="status">{state}</p>}
      {error && <p className="ui-secret-error" role="alert">{error}</p>}
      <p className="ui-hint">{topUpTerms(text)}</p>

      {notices.length > 0 && <>
        <h4 className="settings-credit-subtitle">{text('Notices', '通知')}</h4>
        <ul className="settings-credit-notices">
          {notices.map((notice, at) => <li key={at}>{notice.at && <span className="ui-hint">{dayLabel(notice.at, locale)} </span>}{noticeLine(notice, text)}</li>)}
        </ul>
      </>}

      {lots.length > 0 && <>
        <h4 className="settings-credit-subtitle">{text('Your top-ups', '你的增值紀錄')}</h4>
        <table className="settings-credit-table">
          <thead><tr><th>{text('Bought', '購買日期')}</th><th>{text('Paid', '已付')}</th><th>{text('Left', '尚餘')}</th><th>{text('Status', '狀態')}</th></tr></thead>
          <tbody>{lots.map(lot => lotLine(lot, locale, text)).map(line => <tr key={line.id}><td>{line.bought}</td><td>{line.paid}</td><td>{line.left}</td><td>{line.status}</td></tr>)}</tbody>
        </table>
      </>}

      {features.length > 0 && <>
        <h4 className="settings-credit-subtitle">{text('This period, by feature', '本期各功能的用量')}</h4>
        <table className="settings-credit-table">
          <thead><tr><th>{text('Feature', '功能')}</th><th>{text('Requests', '請求')}</th><th>{text('Billed', '收費')}</th></tr></thead>
          <tbody>{features.map(line => <tr key={line.feature}><td>{line.label}</td><td>{line.requests.toLocaleString('en-US')}</td><td>{line.billed}</td></tr>)}</tbody>
        </table>
      </>}
      {rate && <p className="ui-hint">{rate}</p>}

      <details className="settings-usage-details" onToggle={e => { if (e.currentTarget.open && !requests.started) void moreRequests().catch(listFailed('requests')); }}>
        <summary>{text('JARVIS AI requests', 'JARVIS AI 請求紀錄')}<span className="ui-hint">{text('Time, feature, model, tokens and amount. Never what a request said.', '時間、功能、模型、token 數目及金額，不包括請求內容。')}</span></summary>
        {requests.items.length > 0 && <table className="settings-credit-table">
          <thead><tr><th>{text('Time', '時間')}</th><th>{text('Feature', '功能')}</th><th>{text('Model', '模型')}</th><th>{text('Tokens', 'Token')}</th><th>{text('Billed', '收費')}</th><th>{text('Paid from', '支付來源')}</th></tr></thead>
          <tbody>{requests.items.map(row => requestLine(row, locale, text)).map(line => <tr key={line.id}><td>{line.time}</td><td>{line.feature}</td><td>{line.model}</td><td>{line.tokens}</td><td>{line.billed}</td><td>{line.paidFrom}</td></tr>)}</tbody>
        </table>}
        {requests.started && requests.items.length === 0 && <p className="ui-hint">{text('No JARVIS AI requests yet.', '尚未有 JARVIS AI 請求。')}</p>}
        {listError === 'requests' && couldNotLoad}
        {(listError === 'requests' || (requests.started && hasMore(requests))) && <Button kind="quiet" onClick={moreRequests} onError={listFailed('requests')}>{listError === 'requests' ? t('retry') : text('Show more', '顯示更多')}</Button>}
      </details>

      <details className="settings-usage-details" onToggle={e => { if (e.currentTarget.open && !history.started) void moreHistory().catch(listFailed('history')); }}>
        <summary>{text('Credit history', '額度帳目')}<span className="ui-hint">{text('Top-ups, refunds, expiries and disputes.', '增值、退款、到期及爭議。')}</span></summary>
        {history.items.length > 0 && <table className="settings-credit-table">
          <thead><tr><th>{text('Date', '日期')}</th><th>{text('Entry', '項目')}</th><th>{text('Amount', '金額')}</th></tr></thead>
          <tbody>{history.items.map(row => historyLine(row, locale, text)).map((line, at) => <tr key={at}><td>{line.day}</td><td>{line.what}</td><td>{line.amount}</td></tr>)}</tbody>
        </table>}
        {history.started && history.items.length === 0 && <p className="ui-hint">{text('No credit history yet.', '尚未有額度帳目。')}</p>}
        {listError === 'history' && couldNotLoad}
        {(listError === 'history' || (history.started && hasMore(history))) && <Button kind="quiet" onClick={moreHistory} onError={listFailed('history')}>{listError === 'history' ? t('retry') : text('Show more', '顯示更多')}</Button>}
      </details>
    </>;
  }

  // The figures below this section are this Mac's own record, of every AI it used.
  return <>
    <section id={id} className="settings-usage-block settings-credit" aria-labelledby={`${id}-title`}>
      <h3 className="ui-setting-group-title" id={`${id}-title`}>{title}</h3>
      {body}
    </section>
    <h3 className="ui-setting-group-title">{text('Recorded on this Mac', '此 Mac 的紀錄')}</h3>
  </>;
}
