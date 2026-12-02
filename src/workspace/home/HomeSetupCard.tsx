import Button from '../../ui/Button';
import { useUiLocale } from '../../i18n';
import { useSettingsDialog } from '../../settings/SettingsContext';
import type { HomeState } from './home-logic';
import ReconnectGoogle from '../../components/ReconnectGoogle';

/** The one card both views show until Google and an AI are set up. */
// Spec 6.5: with no AI ready either, Connect Gmail opens the Setup guide, which walks both.
// `reconnect`: Google stopped accepting the main account's grant. That is one click here, not a trip to Settings.
export default function HomeSetupCard({ state, aiReady, reconnect, onReconnected }: { state: Exclude<HomeState, 'ready'>; aiReady: boolean; reconnect: boolean; onReconnected(): void }) {
  const { text } = useUiLocale();
  const { openSettings, openSetupGuide } = useSettingsDialog();
  return <section className="home-setup" aria-label={text('Set up JARVIS', '設定 JARVIS')}>
    {state === 'needs-google' && reconnect ? <>
      <p>{text('Google no longer accepts this connection. Reconnect to keep using mail tools, Calendar and briefings.', 'Google 已不接受此連接。請重新連接，以繼續使用郵件工具、日曆及簡報。')}</p>
      <ReconnectGoogle onDone={onReconnected} />
    </> : state === 'needs-google' ? <>
      <p>{text('Connect Gmail and JARVIS will find the emails that need a reply', '連接 Gmail，JARVIS 便會找出需要回覆的郵件')}</p>
      <Button kind="primary" onClick={() => aiReady ? openSettings('connections') : openSetupGuide()}>{text('Connect Gmail', '連接 Gmail')}</Button>
    </> : <>
      <p>{text('Choose an AI so JARVIS can read and sort your mail', '選擇一個 AI，JARVIS 便可閱讀及整理你的郵件')}</p>
      <Button kind="primary" onClick={() => openSetupGuide()}>{text('Set up', '設定')}</Button>
    </>}
  </section>;
}
