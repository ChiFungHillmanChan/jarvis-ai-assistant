import IntegrationConnection from "../components/IntegrationConnection";
import ReconnectGoogle from "../components/ReconnectGoogle";
import { useMailboxConnect } from "../hooks/useMailboxConnect";
import { useUiLocale } from '../i18n';
import { useCallback, useEffect, useRef, useState } from "react";
import { googleAccounts, type GoogleAccounts } from "../lib/commands";
import { connectionsChanged } from "../lib/connections";
import { mailWorkspace, type MailAccount } from "../lib/mail";
import { useWorkspace } from "./WorkspaceContext";
import { useSettingsDialog } from "../settings/SettingsContext";
import { sectionLabel } from "../settings/sections";
import "../pages/settings-workspace.css";

function syncLabel(value: string | null, locale: string): string {
  if (!value) return locale === "zh-HK" ? "尚未同步" : "Not synced yet";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return locale === "zh-HK" ? "未能讀取同步時間" : "Sync time unavailable";
  return locale === "zh-HK" ? `上次同步：${date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}` : `Last synced ${date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}`;
}

export default function ConnectionsPage() {
  const { locale, text } = useUiLocale();
  const { open, state } = useWorkspace();
  const settings = useSettingsDialog();
  // Open Settings on the section this button is about.
  // Provider keys and AWS Bedrock credentials are in Advanced → Cloud providers.
  const openSettings = (section: "google" | "cloud") => settings.openSettings(section === 'google' ? 'connections' : 'advanced-cloud');
  const cloudLabel = sectionLabel('advanced-cloud', text);
  const [accounts, setAccounts] = useState<MailAccount[] | null>(null);
  const [assistantGoogle, setAssistantGoogle] = useState<GoogleAccounts["main"]["state"] | null>(null);
  const [mailError, setMailError] = useState(false);
  const [googleError, setGoogleError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const pending = useRef(false);
  const again = useRef(false);
  const mounted = useRef(false);

  const refresh = useCallback(async () => {
    // A call that arrives while one is in flight (a reconnect that finishes
    // during a focus refresh) reads once more after it: the answer in flight
    // may be from before the change, and would leave the row stale.
    if (pending.current) { again.current = true; return; }
    pending.current = true;
    setRefreshing(true);
    do {
      again.current = false;
      const [mail, google] = await Promise.allSettled([mailWorkspace(), googleAccounts()]);
      if (mounted.current) {
        // A failed status check is unknown, never an assumed disconnected account.
        setAccounts(mail.status === "fulfilled" ? mail.value.accounts : null);
        setMailError(mail.status === "rejected");
        setAssistantGoogle(google.status === "fulfilled" ? google.value.main.state : null);
        setGoogleError(google.status === "rejected");
      }
    } while (again.current);
    if (mounted.current) setRefreshing(false);
    pending.current = false;
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Reconnect on a disconnected mailbox: Google opens on that account.
  const mailbox = useMailboxConnect(text, refresh);

  // Tabs stay mounted. Re-read native status when this tab is visited again.
  const active = state.tabs.find((tab) => tab.id === state.activeId)?.view === "connections";
  useEffect(() => {
    if (!active) return;
    void refresh();
    const onFocus = () => { void refresh(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [active, refresh]);

  return (
    <div className="connections-page">
      <header className="connections-header">
        <div>
          <h1>{text('Connections', '連接服務')}</h1>
          <p>{text('Manage the accounts and services available to JARVIS on this Mac.', '管理 JARVIS 在此 Mac 上可用的帳戶及服務。')}</p>
        </div>
        <button onClick={() => { void refresh(); connectionsChanged(); }} disabled={refreshing}>
          {refreshing ? text("Refreshing…", "正在重新整理…") : text("Refresh status", "重新整理狀態")}
        </button>
      </header>

      <section className="connections-section" aria-labelledby="connections-mail-title">
        <div className="connections-section-head">
          <div>
            <h2 id="connections-mail-title">{text('Gmail workspaces', 'Gmail 工作區')}</h2>
            <p>{text('Bring several Gmail accounts into Mail for local copies, groups and source memories. Each account uses read-only Gmail and Calendar access, and its events appear on the Calendar page.', '將多個 Gmail 帳戶加入郵件工作區，建立本機副本、群組及來源記憶。每個帳戶僅授予 Gmail 及日曆唯讀權限，其日曆活動會顯示在日曆頁。')}</p>
          </div>
          <button className="connections-primary" onClick={() => open("email")}>{text('Manage in Mail', '在郵件頁管理')}</button>
        </div>
        {mailError ? (
          <p role="alert" className="connections-message connections-error">{text('Could not read Mail account status. Refresh to try again, or open Mail in the desktop app.', '未能讀取郵件帳戶狀態。請重新整理，或在桌面 App 開啟郵件頁。')}</p>
        ) : accounts === null ? (
          <p role="status" className="connections-message">{text('Loading Mail accounts…', '正在載入郵件帳戶…')}</p>
        ) : accounts.length === 0 ? (
          <p className="connections-message">{text('No Gmail accounts added to Mail yet. Open Mail to connect your first account.', '尚未加入 Gmail 帳戶。請開啟郵件連接第一個帳戶。')}</p>
        ) : (
          <ul className="connections-account-list">
            {accounts.map((account) => (
              <li className="connections-account" key={account.id}>
                <div>
                  <strong>{account.email}</strong>
                  <p>{locale === "zh-HK" ? `本機有 ${account.message_count.toLocaleString(locale)} 封郵件。${syncLabel(account.last_synced, locale)}。` : `${account.message_count.toLocaleString(locale)} local ${account.message_count === 1 ? "message" : "messages"}. ${syncLabel(account.last_synced, locale)}.`}</p>
                </div>
                <span className={`connections-status${account.connected ? " is-connected" : ""}`}>
                  {account.connected ? text("Connected", "已連接") : text("Disconnected · Local copies kept", "已斷開 · 本機副本保留")}
                </span>
                {!account.connected && <button disabled={mailbox.connecting} aria-label={text(`Reconnect ${account.email}`, `重新連接 ${account.email}`)} onClick={() => { void mailbox.connect(account); }}>{text("Reconnect", "重新連接")}</button>}
              </li>
            ))}
          </ul>
        )}
        {mailbox.connecting && <p className="connections-message" role="status">{text("Finish signing in in your browser. If you closed the Google tab, choose Cancel.", "請在瀏覽器完成登入。如已關閉 Google 登入分頁，請按「取消 Google 登入」。")} <button onClick={mailbox.cancel}>{text("Cancel Google sign-in", "取消 Google 登入")}</button></p>}
        {mailbox.notice && <p className="connections-message" role="status">{mailbox.notice}</p>}
        {mailbox.error && <p role="alert" className="connections-message connections-error">{mailbox.error}</p>}
        <p className="connections-message">{text('Sync, add or disconnect accounts in Mail. Disconnecting keeps local copies; deleting an account is a separate action.', '可以在郵件頁同步、加入或中斷帳戶連接。中斷連接會保留本機副本；刪除帳戶則屬另一項操作。')}</p>
      </section>

      <section className="connections-section" aria-labelledby="connections-assistant-title">
        <div className="connections-section-head">
          <div>
            <h2 id="connections-assistant-title">{text('Google for Assistant and Calendar', '助手及日曆的 Google 連接')}</h2>
            <p>{text('This separate Google connection provides Assistant mail tools, Calendar and briefings. A Gmail account added to Mail does not connect these tools.', '此獨立 Google 連接供助手郵件工具、日曆及簡報使用。在郵件頁加入 Gmail 帳戶不會自動連接這些工具。')}</p>
          </div>
          <button onClick={() => openSettings("google")}>{text('Manage in Settings', '在設定中管理')}</button>
        </div>
        {googleError ? (
          <p role="alert" className="connections-message connections-error">{text('Could not read Assistant Google status. Refresh to try again.', '未能讀取助手 Google 狀態。請重新整理再試。')}</p>
        ) : assistantGoogle === "reconnect" ? (
          <p className="connections-message" role="alert">
            {text("Google no longer accepts this connection. Reconnect to keep using mail tools, Calendar and briefings.", "Google 已不接受此連接。請重新連接，以繼續使用郵件工具、日曆及簡報。")} <ReconnectGoogle onDone={() => { void refresh(); }} />
          </p>
        ) : (
          <p className="connections-message" role="status">
            {assistantGoogle === null ? text("Loading Google status…", "正在載入 Google 狀態…") : assistantGoogle === "connected" ? text("Google is connected for Assistant and Calendar.", "Google 已連接至助手及日曆。") : text("Google is not connected for Assistant and Calendar.", "Google 尚未連接至助手及日曆。")}
          </p>
        )}
        <p className="connections-message">{text('Open Settings → Connections to connect, switch or disconnect this account.', '請在「設定 → 連接」連接、切換或中斷此帳戶。')}</p>
      </section>

      <section className="connections-section" aria-labelledby="connections-tools-title">
        <div className="connections-section-head">
          <div>
            <h2 id="connections-tools-title">{text('Other services', '其他服務')}</h2>
            <p>{text('Connect your accounts or select a local vault. First-time authorization requires your confirmation.', '連接帳戶或選取本機資料庫。首次授權需要使用者確認。')}</p>
          </div>
        </div>
        <div className="connections-services">
          <IntegrationConnection service="github" />
          <IntegrationConnection service="notion" />
          <IntegrationConnection service="obsidian" />
          <div className="connections-service">
            <div><h3>{text("AI providers", "AI 供應商")}</h3><p>{text("OpenAI, Gemini, Claude and AWS Bedrock credentials.", "OpenAI、Gemini、Claude 及 AWS Bedrock 憑證。")}</p></div>
            <button onClick={() => openSettings("cloud")}>{text(`Open Advanced → ${cloudLabel}`, `開啟「進階 → ${cloudLabel}」`)}</button>
          </div>
        </div>
      </section>
    </div>
  );
}
