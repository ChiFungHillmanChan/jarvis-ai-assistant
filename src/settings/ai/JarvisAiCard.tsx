import { useState } from 'react';
import { useUiLocale } from '../../i18n';
import { NOT_AVAILABLE, actionLabel, cancelSignIn, creditLine, disclosure, refusalLine, signInAndUse, signInCancelled, type JarvisAiStatus } from '../../lib/jarvis-ai-service';
import Button from '../../ui/Button';
import { saveErrorLine, type TestAndUse } from './save';

interface JarvisAiCardProps {
  status: JarvisAiStatus;
  busy: boolean;
  onTestAndUse: TestAndUse;
  /** Reads the status again: after a sign-in, after a choice was tested, and when it could not be read. */
  onChanged(): Promise<void>;
}

/**
 * JARVIS AI: no key. Signed out, the button signs in and then uses it;
 * signed in, it uses it. What using it sends where is said before the
 * first use, and the credit left is the server's own figure.
 */
export default function JarvisAiCard({ status, busy, onTestAndUse, onChanged }: JarvisAiCardProps) {
  const { text } = useUiLocale();
  const [error, setError] = useState('');
  // The browser is open for the sign-in. Closing its tab tells JARVIS nothing, so the card offers to cancel.
  const [waiting, setWaiting] = useState(false);
  const credit = status.signed_in ? creditLine(status.credit, text) : '';
  // Paused for everyone: the credit line says so, and the card is not shown as ready.
  const paused = status.signed_in && status.credit?.paused === true;
  const use = async () => {
    setError('');
    setWaiting(!status.signed_in);
    try { await signInAndUse(undefined, choice => { setWaiting(false); return onTestAndUse(choice); }); }
    finally { setWaiting(false); void onChanged(); }
  };
  const [reading, setReading] = useState(false);
  const readAgain = async () => { setError(''); setReading(true); await onChanged(); setReading(false); };
  const problem = status.unread ? refusalLine(NOT_AVAILABLE, text) : error;
  const label = busy ? text('Testing…', '測試中…') : actionLabel(status.signed_in, text);

  return <div className="settings-ai-detail">
    <h3>{text('JARVIS AI needs no API key', 'JARVIS AI 無須 API 密鑰')}</h3>
    <p className="ui-hint">{text('Sign in to your JARVIS account and JARVIS answers with its own AI service. It stops when your credit is used up; you can change to your own key at any time.', '登入 JARVIS 帳戶後，JARVIS 會以自家的 AI 服務回覆你。額度用完後服務會停止；你可隨時改用自己的密鑰。')}</p>
    <p id="ai-jarvis-disclosure" className="ui-hint" role="note">{disclosure(text)}</p>
    {status.unread
      ? <Button kind="primary" busy={reading} onClick={readAgain}>{text('Retry', '重試')}</Button>
      : status.in_use && status.signed_in
      ? !paused && <p id="ai-jarvis-in-use" className="ui-hint" role="status">{text('JARVIS AI is in use.', '正在使用 JARVIS AI。')}</p>
      : <div id="ai-jarvis-use">
          <Button kind="primary" busy={busy} disabled={paused} onClick={use} onError={e => { if (!signInCancelled(e)) setError(refusalLine(e, text) ?? saveErrorLine(e, text)); }}>{label}</Button>
          {waiting && <Button kind="quiet" onClick={cancelSignIn}>{text('Cancel sign-in', '取消登入')}</Button>}
          {waiting && <p className="ui-hint">{text('Finish signing in in your browser. If you closed the sign-in tab, choose Cancel sign-in.', '請在瀏覽器完成登入。如已關閉登入分頁，請按「取消登入」。')}</p>}
        </div>}
    {credit && <p id="ai-jarvis-credit" className="ui-hint" role="status">{credit}</p>}
    {problem && <p className="ui-secret-error" role="alert">{problem}</p>}
  </div>;
}
