import { useState } from 'react';
import Button from '../ui/Button';
import { useUiLocale } from '../i18n';
import { googleAccounts } from '../lib/commands';
import { useGoogleConnection } from '../settings/hooks/useGoogleConnection';

/**
 * One click to sign the main Google account in again after Google stopped
 * accepting its grant, for a page outside Settings that says so. Google opens
 * on that account, and the grant asks again for what it had (Gmail included).
 * Settings > Connections has its own button on the same command. `onDone`
 * runs once the account is connected again.
 */
export default function ReconnectGoogle({ onDone }: { onDone(): void }) {
  const { text, t } = useUiLocale();
  const google = useGoogleConnection(text, t);
  const [error, setError] = useState<string | null>(null);
  const signingIn = google.busy === 'connect';
  async function reconnect() {
    setError(null);
    await google.connect(false);
    // A cancelled sign-in resolves as well, so ask whether the account is back.
    if ((await googleAccounts()).main.state === 'connected') onDone();
  }
  return <>
    <Button kind="primary" busy={signingIn} onClick={reconnect} onError={e => setError(e instanceof Error ? e.message : String(e))}>
      {signingIn ? text('Connecting…', '正在連接…') : text('Reconnect', '重新連接')}
    </Button>
    {signingIn && <Button kind="quiet" onClick={google.cancel}>{text('Cancel', '取消')}</Button>}
    {signingIn && <span className="ui-hint" role="status">{text('Finish signing in in your browser. If you closed the Google tab, choose Cancel.', '請在瀏覽器完成登入。如已關閉 Google 登入分頁，請按「取消」。')}</span>}
    {google.notice && <span className="ui-hint" role="status">{google.notice}</span>}
    {error && <span className="ui-secret-error" role="alert">{text('That did not work: ', '操作未能完成：')}{error}</span>}
  </>;
}
