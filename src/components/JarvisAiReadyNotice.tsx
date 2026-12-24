import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useUiLocale } from '../i18n';
import { onAccountSignedIn } from '../lib/account';
import { READY_CHECK_INTERVAL_MS, chooseJarvisAiIfReady } from '../lib/jarvis-ai-ready';
import { disclosure } from '../lib/jarvis-ai-service';
import { useSettingsDialog } from '../settings/SettingsContext';

/**
 * Chooses JARVIS AI once the account has credit and no AI is chosen
 * (lib/jarvis-ai-ready.ts), on launch and when the window is focused, at most
 * once every few minutes, and at once when somebody signs in from the sidebar
 * or Settings > Account. When it does, says so: the credit is active and
 * JARVIS AI is now the AI in use.
 */
export default function JarvisAiReadyNotice() {
  const { text } = useUiLocale();
  const { openSettings } = useSettingsDialog();
  const [shown, setShown] = useState(false);
  const last = useRef(0);
  const running = useRef(false);

  useEffect(() => {
    let live = true;
    let again = false;
    const run = () => {
      running.current = true;
      void chooseJarvisAiIfReady().then(chosen => {
        running.current = false;
        if (live && chosen) setShown(true);
        // Somebody signed in while this check ran: it may have read the account before that.
        if (live && again) { again = false; run(); }
      });
    };
    const check = () => {
      const now = Date.now();
      if (running.current || now - last.current < READY_CHECK_INTERVAL_MS) return;
      last.current = now;
      run();
    };
    check();
    window.addEventListener('focus', check);
    const stopSignedIn = onAccountSignedIn(() => { if (running.current) again = true; else run(); });
    return () => { live = false; window.removeEventListener('focus', check); stopSignedIn(); };
  }, []);

  if (!shown) return null;
  const dismiss = () => setShown(false);
  return <div className="update-toast jarvis-ai-ready-notice" role="status">
    <span className="update-toast-dot" aria-hidden="true" />
    <div className="update-toast-body">
      <strong>{text('JARVIS AI is ready', 'JARVIS AI 已可使用')}</strong>
      <span className="tool-approval-detail">{text('Your JARVIS AI credit is active, so JARVIS now uses JARVIS AI. No API key is needed.', '你的 JARVIS AI 額度已經生效，JARVIS 現已改用 JARVIS AI，無須 API 密鑰。')}</span>
      {/* Nobody picked this AI, so nobody has read what the setup and Settings say beside it. */}
      <span className="tool-approval-detail" style={{ fontSize: 11 }}>{disclosure(text)}</span>
      <div className="tool-approval-actions">
        <button type="button" className="update-toast-action" onClick={() => { dismiss(); openSettings('usage'); }}>{text('See credit left', '查看剩餘額度')}</button>
        <button type="button" className="tool-approval-decline" onClick={dismiss}>{text('OK', '知道了')}</button>
      </div>
    </div>
    <button type="button" className="update-toast-close" onClick={dismiss} aria-label={text('Dismiss', '關閉')}><X size={14} /></button>
  </div>;
}
