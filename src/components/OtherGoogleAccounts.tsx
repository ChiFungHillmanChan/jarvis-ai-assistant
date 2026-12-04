import { useState } from "react";
import * as mail from "../lib/mail";
import type { MailAccount } from "../lib/mail";
import { useUiLocale } from "../i18n";
import { useMailboxConnect } from "../hooks/useMailboxConnect";
import { confirmAction } from "./ConfirmDialog";
import { ProChip, ProNotice } from "./ProUpgrade";
import { usePlan } from "../hooks/usePlan";
import "../pages/settings-workspace.css";

/**
 * Settings > Connections: the user's second and third Google accounts. Each is a
 * Mail mailbox that also shares its calendar, both read-only
 * (src-tauri/src/mail/additional.rs); the assistant can read them, and only
 * the main account is ever written to.
 */
export default function OtherGoogleAccounts({ accounts, canAdd, onChanged }: { accounts: MailAccount[]; canAdd: boolean; onChanged: () => Promise<void> }) {
  const { text } = useUiLocale();
  // The Google sign-in: Add another account, or Reconnect / Allow calendar on one of these.
  const mailbox = useMailboxConnect(text, onChanged);
  const { error, notice, setError, setNotice } = mailbox;
  // The id of the account being disconnected.
  const [disconnecting, setDisconnecting] = useState<string | null>(null);
  // "connect" while a Google sign-in is open, or the id of the account being disconnected.
  const busy = mailbox.connecting ? "connect" : disconnecting;

  async function disconnect(account: MailAccount) {
    if (!(await confirmAction(text(`Disconnect ${account.email}? Its events are removed from JARVIS; its mail copies stay on this Mac.`, `是否中斷 ${account.email} 的連接？其日曆活動會從 JARVIS 移除，郵件副本會保留在此 Mac。`), text("Disconnect", "中斷連接")))) return;
    setDisconnecting(account.id); setError(null); setNotice(null);
    try { await mail.mailDisconnectAccount(account.id); }
    catch (e) { setError(String(e)); }
    finally { setDisconnecting(null); await onChanged(); }
  }

  // A second Google mailbox is Pro. Without it an extra one is kept (its
  // mail stays readable in Mail) but does not sync, and none is added.
  const { isPro } = usePlan();
  const held = (account: MailAccount) => !isPro && account.extra === true;
  const status = (account: MailAccount) => held(account)
    ? text("Paused until you upgrade · Mail copies kept", "升級前暫停 · 郵件副本保留")
    : !account.connected
    ? text("Reconnect needed · Mail copies kept", "需要重新連接 · 郵件副本保留")
    : account.calendar ? text("Mail and calendar", "郵件及日曆") : text("Mail only · Calendar not allowed", "只有郵件 · 未授權日曆");

  return <section className="integration-connection" aria-label={text("Other Google accounts", "其他 Google 帳戶")}>
    <div className="integration-connection__heading"><h3>{text("Other accounts", "其他帳戶")}</h3></div>
    <p className="settings-help">{text("Add your second or third Google account. JARVIS syncs its mail to Mail and its events to Calendar, and the assistant can read both. Access is read-only: drafts and new events always go to the main account.", "加入你的第二或第三個 Google 帳戶。JARVIS 會把其郵件同步至郵件頁、日曆活動同步至日曆頁，助手亦可以讀取。權限為唯讀：草稿及新活動一律建立在主帳戶。")}</p>
    {accounts.length > 0 && <ul className="connections-account-list">
      {accounts.map(account => <li key={account.id} className="connections-account">
        <div><strong>{account.email}</strong>{held(account) && <> <ProChip /></>}<p>{status(account)}</p></div>
        <div className="integration-actions">
          {!held(account) && (!account.connected || !account.calendar) && <button disabled={!!busy} onClick={() => { void mailbox.connect(account); }}>{account.connected ? text("Allow calendar", "加入日曆") : text("Reconnect", "重新連接")}</button>}
          {account.connected && <button disabled={!!busy} onClick={() => { void disconnect(account); }}>{busy === account.id ? text("Disconnecting…", "正在中斷連接…") : text("Disconnect", "中斷連接")}</button>}
        </div>
      </li>)}
    </ul>}
    <div className="integration-actions">
      {busy === "connect"
        ? <button onClick={mailbox.cancel}>{text("Cancel Google sign-in", "取消 Google 登入")}</button>
        : canAdd && isPro && <button className="connections-primary" disabled={!!busy} onClick={() => { void mailbox.connect(); }}>{text("Add another Google account", "加入其他 Google 帳戶")}</button>}
    </div>
    {canAdd && !isPro && busy !== "connect" && <ProNotice feature="mailboxes" paused={accounts.some(held)} />}
    {busy === "connect" && <p className="settings-help" role="status">{text("Finish signing in in your browser. If you closed the Google tab, choose Cancel.", "請在瀏覽器完成登入。如已關閉 Google 登入分頁，請按「取消 Google 登入」。")}</p>}
    {!canAdd && busy !== "connect" && <p className="settings-help">{text("Connect the main account first.", "請先連接主帳戶。")}</p>}
    {notice && <p className="settings-help" role="status">{notice}</p>}
    {error && <p className="connections-error settings-help" role="alert">{error}</p>}
  </section>;
}
