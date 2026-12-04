import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { useUiLocale } from '../i18n';
import { usePlan } from '../hooks/usePlan';
import { getOptionalPreference, proPaused, setPreference } from '../lib/commands';
import { PRO_PAUSED_NOTICE_KEY, pausedNoticeText, proOffer, showPausedNotice, type ProPaused } from '../lib/plan';
import { useSettingsDialog } from '../settings/SettingsContext';

/**
 * Shown once after the update that introduced Pro, to an account without Pro
 * that has something now paused (a Notion, GitHub or Obsidian connection,
 * its own automations, an extra mailbox): what is paused, that the data is
 * kept, and "Upgrade to Pro". Dismissing it is saved, so it does not return.
 */
export default function ProPausedNotice() {
  const { text } = useUiLocale();
  const { openSettings } = useSettingsDialog();
  const { access } = usePlan();
  const [paused, setPaused] = useState<ProPaused | null>(null);
  const [dismissed, setDismissed] = useState(true);

  useEffect(() => {
    if (access !== 'free') return;
    let live = true;
    void Promise.all([getOptionalPreference(PRO_PAUSED_NOTICE_KEY), proPaused()])
      .then(([saved, next]) => { if (live) { setDismissed(saved === 'true'); setPaused(next); } })
      .catch(() => {});
    return () => { live = false; };
  }, [access]);

  if (!paused || !showPausedNotice(access, paused, dismissed)) return null;
  const notice = pausedNoticeText(paused, text);
  const dismiss = () => {
    setDismissed(true);
    void setPreference(PRO_PAUSED_NOTICE_KEY, 'true').catch(() => {});
  };
  return <div className="update-toast pro-paused-notice" role="status">
    <span className="update-toast-dot" aria-hidden="true" />
    <div className="update-toast-body">
      <strong>{notice.title}</strong>
      {notice.lines.map(line => <span key={line} className="tool-approval-detail">{line}</span>)}
      <span className="tool-approval-detail">{notice.kept}</span>
      <div className="tool-approval-actions">
        <button type="button" className="update-toast-action" onClick={() => { dismiss(); openSettings('account'); }}>{proOffer(text).upgrade}</button>
        <button type="button" className="tool-approval-decline" onClick={dismiss}>{text('Not now', '暫時不要')}</button>
      </div>
    </div>
    <button type="button" className="update-toast-close" onClick={dismiss} aria-label={text('Dismiss', '關閉')}><X size={14} /></button>
  </div>;
}
