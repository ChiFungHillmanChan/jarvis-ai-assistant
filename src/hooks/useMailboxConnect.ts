import { useRef, useState } from 'react';
import * as mail from '../lib/mail.ts';
import type { MailAccount } from '../lib/mail';
import { syncCalendar } from '../lib/commands.ts';
import { reconnectErrorText } from '../lib/google-reconnect.ts';
import type { Text } from '../lib/mail-presentation';
import { isProRequired, proNoticeLine } from '../lib/plan.ts';

/**
 * The Google sign-in for a Mail mailbox, outside the Mail page: add one, or
 * with `target` sign that one in again, to reconnect it or to allow its
 * calendar. Google then opens on its address, and any other account chosen
 * there is refused with nothing changed. Either way the mailbox syncs at once.
 */
/** What a finished sign-in did: added a mailbox, reconnected one, or (on one still connected) allowed its calendar. */
function connectedNotice(account: MailAccount, target: MailAccount | undefined, text: Text): string {
  if (target?.connected) {
    return account.calendar
      ? text(`Calendar allowed for ${account.email}. Its events are syncing now.`, `已允許存取 ${account.email} 的日曆，正在同步其活動。`)
      : text(`${account.email} still has no calendar access. To see its events, try again and tick the calendar box on Google's page.`, `${account.email} 仍未獲日曆權限。如要顯示其日曆，請重試，並在 Google 頁面剔選日曆方格。`);
  }
  if (account.calendar) {
    return target
      ? text(`${account.email} reconnected. Its mail and calendar are syncing now.`, `已重新連接 ${account.email}，正在同步郵件及日曆。`)
      : text(`${account.email} added. Its mail and calendar are syncing now.`, `已加入 ${account.email}，正在同步郵件及日曆。`);
  }
  return target
    ? text(`${account.email} reconnected without calendar access. To see its events, connect it again and allow Calendar.`, `已重新連接 ${account.email}，但未獲日曆權限。如要顯示其日曆，請再次連接並允許存取日曆。`)
    : text(`${account.email} added without calendar access. To see its events, connect it again and allow Calendar.`, `已加入 ${account.email}，但未獲日曆權限。如要顯示其日曆，請再次連接並允許存取日曆。`);
}

export function useMailboxConnect(text: Text, onChanged: () => Promise<void>) {
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const cancelled = useRef(false);

  async function connect(target?: MailAccount) {
    setConnecting(true); setError(null); setNotice(null); cancelled.current = false;
    try {
      const account = await mail.mailConnectAccount(target?.id);
      setNotice(connectedNotice(account, target, text));
      // First sync now instead of at the next five-minute tick. The calendar
      // waits for the mail sync, which holds the Mail lock.
      void (async () => {
        await mail.mailSyncAccount(account.id, false).catch(() => undefined);
        await syncCalendar().catch(() => undefined);
      })();
    } catch (e) {
      // Cancelling a sign-in the user abandoned is not a failure.
      if (cancelled.current) setNotice(text('Google sign-in cancelled.', '已取消 Google 登入。'));
      // A second mailbox without Pro: nothing was stored and the grant was revoked.
      else if (isProRequired(e)) setError(proNoticeLine('mailboxes', text));
      else setError((target && reconnectErrorText(e, target.email, text)) || String(e));
    } finally {
      setConnecting(false);
      await onChanged();
    }
  }
  // Closing the browser tab tells JARVIS nothing; this stops the wait.
  function cancel() {
    cancelled.current = true;
    void mail.mailCancelConnect().catch(() => undefined);
  }

  return { connecting, error, notice, connect, cancel, setError, setNotice };
}
