import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as mail from "../lib/mail";
import type { MailItem } from "../lib/mail";
import { MailItemRow } from "../components/mail/MailItems";
import "./email-workspace.css";
import { useTauriCommand } from "../hooks/useTauriCommand";
import type { CalendarEventView, Task } from "../lib/types";
import { listen } from "@tauri-apps/api/event";
import { createEvent, getTasks, googleAccounts, googleCancelConnect, googleConnect, syncCalendar, type GoogleAccounts } from "../lib/commands";
import { GOOGLE_REVOKED, isGoogleRevoked, reconnectErrorText } from "../lib/google-reconnect";
import { googleSignInError } from "../lib/setup";
import ReconnectGoogle from "../components/ReconnectGoogle";
import GoogleConnectSteps from "../components/GoogleConnectSteps";
import { useWorkspace, useWorkspaceValue } from "../workspace/WorkspaceContext";
import { useSettingsDialog } from "../settings/SettingsContext";
import "./tool-pages.css";
import { useUiLocale } from "../i18n";
import { addDays, dayKey, dayStart, eventsWhileLoading, stepAnchor, toEntries, todaySummary, viewRange, type CalendarEntry, type CalendarView } from "../lib/calendar-layout";
import TimeGrid from "../components/calendar/TimeGrid";
import MonthGrid from "../components/calendar/MonthGrid";
import TodayPanel from "../components/calendar/TodayPanel";

// get_events matches on start date, so reach back far enough to catch
// multi-day events that began before the visible range.
const LOOKBACK_DAYS = 14;
// The page fetches the days it shows from Google by itself (the background
// sync covers only the next seven days): again after five minutes, or after
// thirty seconds when the last try failed.
const FETCH_AGAIN_MS = 5 * 60_000;
const RETRY_MS = 30_000;
const isAllDay = (event: CalendarEventView) => /^\d{4}-\d{2}-\d{2}$/.test(event.start_time);
type RangeFormat = Intl.DateTimeFormat & { formatRange(start: Date, end: Date): string };

export default function CalendarPage() {
  const { locale, text } = useUiLocale();
  const [now, setNow] = useState(() => new Date());
  const today = dayKey(now);
  const [view, setView] = useWorkspaceValue<CalendarView>("calendarView", "week");
  const [anchor, setAnchor] = useWorkspaceValue("calendarDate", today);
  // Right panel: null shows Today; otherwise an entry id ("event-12", "mail-4") or "new".
  const [selection, setSelection] = useWorkspaceValue<string | null>("calendarSelection", null);
  const [mailItems, setMailItems] = useState<MailItem[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useWorkspaceValue("calendarDraftTitle", "");
  const [draftStart, setDraftStart] = useWorkspaceValue("calendarDraftStart", "");
  const [draftEnd, setDraftEnd] = useWorkspaceValue("calendarDraftEnd", "");
  const [draftNotes, setDraftNotes] = useWorkspaceValue("calendarDraftNotes", "");
  // The Google accounts a calendar can come from: undefined until read, null when the read failed.
  const [google, setGoogle] = useState<GoogleAccounts | null>();
  const [connecting, setConnecting] = useState(false);
  const connectCancelled = useRef(false);
  // The days this page asked Google for: when, and whether Google answered.
  const fetched = useRef(new Map<string, { at: number; ok: boolean }>());
  const fetching = useRef(0);
  const [focused, setFocused] = useState(0);
  const { state } = useWorkspace();
  const settingsOpen = useSettingsDialog().open;
  // Tabs stay mounted while hidden, and Settings covers the page: only the page in front asks Google for events.
  const active = state.tabs.find(tab => tab.id === state.activeId)?.view === "calendar" && !settingsOpen;

  const range = useMemo(() => viewRange(view, anchor), [view, anchor]);
  const visible = useTauriCommand<CalendarEventView[]>("get_events", { dateFrom: addDays(range.from, -LOOKBACK_DAYS), dateTo: range.to });
  const todays = useTauriCommand<CalendarEventView[]>("get_events", { dateFrom: addDays(today, -LOOKBACK_DAYS), dateTo: today });
  // The events drawn last, kept while the next range loads (eventsWhileLoading).
  const lastVisible = useRef<CalendarEventView[] | null>(null);
  const visibleEvents = eventsWhileLoading(visible, lastVisible.current);
  useEffect(() => { lastVisible.current = visibleEvents; });

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    let current = true;
    // Dated follow-ups found in email; local suggestions until added to Google.
    mail.mailListItems(undefined, false).then(items => { if (current) setMailItems(items.filter(item => item.due_date && !item.calendar_event_id)); }).catch(() => undefined);
    getTasks().then(items => { if (current) setTasks(items); }).catch(() => undefined);
    return () => { current = false; };
  }, [notice]);
  const readGoogle = useCallback(() => googleAccounts().then(setGoogle).catch(() => setGoogle(known => known ?? null)), []);
  useEffect(() => {
    void readGoogle();
    if (!active) return;
    // A sign-in happens in the browser: read again once the window is back in front.
    const onFocus = () => { void readGoogle(); setFocused(count => count + 1); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [active, readGoogle]);

  const entries = useMemo(() => toEntries(visibleEvents ?? [], mailItems), [visibleEvents, mailItems]);
  const summary = useMemo(() => todaySummary(todays.data ?? [], mailItems, tasks, now), [todays.data, mailItems, tasks, now]);
  const allEvents = [...(visibleEvents ?? []), ...(todays.data ?? [])];
  const selectedEvent = selection?.startsWith("event-") ? allEvents.find(event => `event-${event.id}` === selection) ?? null : null;
  const selectedMail = selection?.startsWith("mail-") ? mailItems.find(item => `mail-${item.id}` === selection) ?? null : null;
  const loadError = visible.error || todays.error;
  const main = google?.main;
  // New events go to the main account's calendar; a Mail mailbox's calendar is read-only.
  const mainCalendar = main?.state === "reconnect" || (main?.state === "connected" && main.calendar);
  const othersCalendar = !!main?.mailbox_calendar || !!google?.others.some(account => account.connected && account.calendar);
  const hasCalendar = mainCalendar || othersCalendar;
  // Read when a fetch ends: an account may have been connected while it ran.
  const others = useRef(othersCalendar); others.current = othersCalendar;
  const rangeKey = `${range.from}:${range.to}`;
  const todayKey = `${today}:${today}`;

  const refetch = () => { visible.refetch(); todays.refetch(); };
  // The assistant changed an event on Google; the backend has refreshed the local copy.
  const refetchRef = useRef(refetch); refetchRef.current = refetch;
  useEffect(() => {
    const off = listen('calendar-changed', () => refetchRef.current());
    return () => { void off.then(stop => stop()).catch(() => undefined); };
  }, []);
  // In front with a calendar connected: fetch the days on screen, then today when it is not among them.
  useEffect(() => {
    if (!active || !hasCalendar || syncing) return;
    const due = [rangeKey, todayKey].find(key => { const last = fetched.current.get(key); return !last || Date.now() - last.at > (last.ok ? FETCH_AGAIN_MS : RETRY_MS); });
    if (due) void sync(due);
  }, [active, hasCalendar, syncing, rangeKey, todayKey, focused]);
  const select = (entry: CalendarEntry) => setSelection(entry.id);
  const openDay = (day: string) => { setAnchor(day); setView("day"); };
  const move = (direction: 1 | -1) => setAnchor(stepAnchor(view, anchor, direction));

  const title = view === "month"
    ? dayStart(anchor).toLocaleDateString(locale, { month: "long", year: "numeric" })
    : view === "day"
      ? dayStart(anchor).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" })
      : (new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" }) as RangeFormat).formatRange(dayStart(range.from), dayStart(range.to));
  const views: [CalendarView, string][] = [["day", text("Day", "日")], ["week", text("Week", "週")], ["month", text("Month", "月")]];

  /** Fetch days from Google into the saved copy, then read it again. `own`: the page's own fetch of days it shows, quiet unless Google refused the account. */
  async function sync(own?: string) {
    // The page's own fetch waits its turn; Sync calendar and Reconnect always run.
    if (own && fetching.current) return;
    const key = own ?? rangeKey;
    const [from, to] = key.split(":");
    // Days that include today are also today's fetch.
    const record = (ok: boolean) => { const fetch = { at: Date.now(), ok }; fetched.current.set(key, fetch); if (from <= today && today <= to) fetched.current.set(todayKey, fetch); };
    fetching.current += 1; setSyncing(true);
    if (!own) { setActionError(null); setNotice(null); }
    try {
      const summary = await syncCalendar(from, to);
      // Other accounts synced, but Google refused the main one: that is in the summary, not an error.
      const refused = summary.includes(GOOGLE_REVOKED);
      // The summary ends, in brackets, with the calendars that were left out. With no other account connected, none was.
      const complete = !refused && !(others.current && summary.trimEnd().endsWith(")"));
      record(complete);
      if (refused) setActionError(GOOGLE_REVOKED);
      else if (own) setActionError(shown => isGoogleRevoked(shown) ? null : shown);
      else if (complete) setNotice(text("Calendar synced.", "日曆已同步。"));
      // A notice from before gives way to the line about the saved copy.
      if (!complete) setNotice(null);
      refetch();
    } catch (error) {
      record(false);
      setNotice(null);
      if (!own || isGoogleRevoked(error)) setActionError(String(error));
    } finally { fetching.current -= 1; setSyncing(fetching.current > 0); }
  }
  // The sign-in Quick setup offers: the main account with Calendar, never Gmail on a first connect.
  async function connect() {
    setConnecting(true); setActionError(null); setNotice(null); connectCancelled.current = false;
    try { await googleConnect(false); }
    catch (error) {
      // Cancelling a sign-in the user abandoned is not a failure.
      if (connectCancelled.current) setNotice(text("Google sign-in cancelled.", "已取消 Google 登入。"));
      // A reconnect that ended on another account changed nothing; say which account it is for.
      else setActionError(reconnectErrorText(error, main?.email ?? "", text) ?? googleSignInError(error, text));
    }
    finally { await readGoogle(); setConnecting(false); }
  }
  // Closing the browser tab tells JARVIS nothing; this stops the wait.
  const cancelConnect = () => { connectCancelled.current = true; void googleCancelConnect().catch(() => undefined); };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = draftTitle.trim();
    const startValue = draftStart;
    const endValue = draftEnd;
    const description = draftNotes.trim();
    if (!title || !startValue || !endValue) return;
    const start = new Date(startValue); const end = new Date(endValue);
    if (end <= start) { setActionError(text("End time must be after start time.", "結束時間必須晚於開始時間。")); return; }
    setSaving(true); setActionError(null); setNotice(null);
    try {
      await createEvent(title, start.toISOString(), end.toISOString(), description || undefined);
      setNotice(text("Personal event created in Google Calendar. No invitations were sent.", "已在 Google Calendar 建立個人活動，沒有發出邀請。"));
      setDraftTitle(""); setDraftStart(""); setDraftEnd(""); setDraftNotes(""); refetch();
    } catch (error) { setActionError(String(error)); } finally { setSaving(false); }
  }

  const backToToday = <button className="tool-button tool-button--quiet" onClick={() => setSelection(null)}>{text("Back to today", "返回今日")}</button>;
  // Known, not assumed: no calendar to show events from, or (for New event) none to add them to.
  const needsGoogle = !!google && (selection === "new" ? !mainCalendar : !hasCalendar);
  // Nothing saved for today and Google not asked yet: the panel says that, never "No events today."
  const todayPending = !summary.entries.length && (google === undefined || (active && hasCalendar && !fetched.current.has(todayKey)));
  const lastFetch = fetched.current.get(rangeKey);
  const syncedAt = hasCalendar && lastFetch?.ok ? new Date(lastFetch.at).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }) : null;
  // A fetch failed or left an account out: the saved copy stays on screen, and is called that.
  const stale = hasCalendar && [rangeKey, todayKey].some(key => fetched.current.get(key)?.ok === false)
    ? text("JARVIS could not get everything from Google Calendar just now. This is the copy saved on this Mac, and it may be incomplete. Choose Sync calendar to try again.", "JARVIS 暫時未能從 Google 日曆取得全部資料。現時顯示的是儲存在此 Mac 的副本，內容可能不完整。請按「同步日曆」重試。")
    : null;
  // What is due comes from this Mac, not from Google: it stays while a notice about Google stands in for Today. The same rows as in TodayPanel.
  const due = selection !== "new" && summary.due.length > 0 && <section className="cal-today__section">
    <h3>{text("Due", "到期事項")}</h3>
    <ul>{summary.due.map(item => {
      const row = <><span>{item.title}</span><small className={item.overdueDays ? "is-overdue" : undefined}>{item.source === "mail" ? text("Email", "郵件") : text("Task", "工作")} · {item.overdueDays > 0
        ? text(item.overdueDays === 1 ? "Overdue 1 day" : `Overdue ${item.overdueDays} days`, `已逾期 ${item.overdueDays} 天`)
        : item.time ? text(`Due by ${item.time}`, `${item.time} 前到期`) : text("Due today", "今天到期")}</small></>;
      return <li key={`${item.source}-${item.id}`}>{item.source === "mail"
        ? <button className="cal-today__row cal-today__row--mail" onClick={() => setSelection(`mail-${item.id}`)}>{row}</button>
        : <div className="cal-today__row">{row}</div>}</li>;
    })}</ul>
  </section>;
  const panel = selectedMail ? <>
    <div className="tool-panel__heading"><h2>{text("From your email", "來自郵件")}</h2>{backToToday}</div>
    <div className="cal-panel__body">
      <p className="tool-help">{text("JARVIS found this in an email. It is only on this Mac until you add it to Google Calendar.", "JARVIS 從郵件找到此項目；加入 Google 日曆前，只保存在此 Mac。")}</p>
      <div className="mail-workspace mail-embedded"><ul className="mail-items"><MailItemRow item={selectedMail} text={text} locale={locale} onError={message => setActionError(message)} onChanged={next => { setMailItems(list => list.map(item => item.id === next.id ? next : item).filter(item => item.status === "open" && !item.calendar_event_id)); if (next.calendar_event_id) { setSelection(null); setNotice(text("Added to Google Calendar. Sync to see it here.", "已加入 Google 日曆；同步後會在此顯示。")); } }} /></ul></div>
    </div>
  </> : selectedEvent ? <>
    <div className="tool-panel__heading"><h2>{text("Event details", "活動詳情")}</h2>{backToToday}</div>
    <div className="cal-panel__body">
      <h3>{selectedEvent.summary}</h3>
      <dl className="tool-details"><dt>{text("When", "時間")}</dt><dd>{isAllDay(selectedEvent) ? text("All day", "全日") : `${new Date(selectedEvent.start_time).toLocaleString(locale)} – ${new Date(selectedEvent.end_time).toLocaleString(locale)}`}</dd><dt>{text("Status", "狀態")}</dt><dd>{selectedEvent.status === "confirmed" ? text("Confirmed", "已確認") : selectedEvent.status === "tentative" ? text("Tentative", "待確認") : selectedEvent.status === "cancelled" ? text("Cancelled", "已取消") : selectedEvent.status}</dd>{selectedEvent.account && <><dt>{text("Account", "帳戶")}</dt><dd>{text(`${selectedEvent.account} (read-only)`, `${selectedEvent.account}（唯讀）`)}</dd></>}{selectedEvent.location && <><dt>{text("Location", "地點")}</dt><dd>{selectedEvent.location}</dd></>}{selectedEvent.attendees && <><dt>{text("Attendees", "參加者")}</dt><dd>{selectedEvent.attendees}</dd></>}{selectedEvent.description && <><dt>{text("Description", "描述")}</dt><dd className="tool-prewrap">{selectedEvent.description}</dd></>}</dl>
    </div>
  </> : needsGoogle ? <>
    <div className="tool-panel__heading"><h2>{text("Connect Google Calendar", "連接 Google 日曆")}</h2>{selection === "new" && backToToday}</div>
    <div className="cal-panel__body">
      <p className="tool-help">{main?.state === "connected"
        ? hasCalendar ? text("Creating an event needs Calendar access. Choose Allow Calendar and tick the calendar box on Google's page.", "新增活動需要日曆權限。請按「允許日曆」，並在 Google 頁面剔選日曆方格。")
          : text("Calendar access was not allowed, so JARVIS cannot see your calendar. Choose Allow Calendar and tick the calendar box on Google's page.", "未授權日曆，JARVIS 無法讀取你的日曆。請按「允許日曆」，並在 Google 頁面剔選日曆方格。")
        : selection === "new"
          ? text("Creating an event needs Google Calendar. Connect Google to continue. This sign-in does not ask for Gmail.", "新增活動需要連接 Google 日曆。請先連接 Google；這次登入不會要求 Gmail 權限。")
          : text("Google Calendar is not connected, so JARVIS has no events to show here. Connect Google to see your calendar. This sign-in does not ask for Gmail.", "尚未連接 Google 日曆，因此 JARVIS 沒有活動可在此顯示。連接 Google 後即可查看你的日曆；這次登入不會要求 Gmail 權限。")}</p>
      <GoogleConnectSteps className="tool-help" />
      <div className="tool-header-actions">
        <button className="tool-button" disabled={connecting} onClick={() => void connect()}>{connecting ? text("Waiting for Google…", "正在等候 Google…") : main?.state === "connected" ? text("Allow Calendar", "允許日曆") : text("Connect Google", "連接 Google")}</button>
        {connecting && <button className="tool-button tool-button--quiet" onClick={cancelConnect}>{text("Cancel", "取消")}</button>}
      </div>
      {connecting && <p className="tool-help">{text("Finish in your browser. JARVIS comes back to the front when Google is done.", "請在瀏覽器完成。Google 完成後，JARVIS 會自動回到前景。")}</p>}
    </div>
    {due}
  </> : selection === "new" ? <>
    <div className="tool-panel__heading"><h2>{text("Create personal event", "新增個人活動")}</h2>{backToToday}</div>
    <div className="cal-panel__body">
      <p className="tool-help">{text("This adds an event to your calendar. Add guests later in Google Calendar if needed.", "此活動會加入你的日曆；如有需要，可稍後在 Google Calendar 加入受邀者。")}</p>
      <form className="tool-form" onSubmit={submit}><label>{text("Title", "標題")}<input name="title" required value={draftTitle} onChange={event => setDraftTitle(event.target.value)} /></label><div className="tool-form__row"><label>{text("Starts", "開始")}<input name="start" type="datetime-local" required value={draftStart} onChange={event => setDraftStart(event.target.value)} /></label><label>{text("Ends", "結束")}<input name="end" type="datetime-local" required value={draftEnd} onChange={event => setDraftEnd(event.target.value)} /></label></div><label>{text("Notes", "備註")}<textarea name="description" rows={4} value={draftNotes} onChange={event => setDraftNotes(event.target.value)} /></label><button className="tool-button" disabled={saving}>{saving ? text("Creating…", "建立中…") : text("Create personal event", "新增個人活動")}</button></form>
    </div>
  </> : todayPending ? <>
    <div className="tool-panel__heading"><h2>{text("Today", "今日")}</h2></div>
    <div className="cal-panel__body"><p className="tool-help" role="status">{google === undefined ? text("Loading…", "載入中…") : text("Syncing your calendar with Google…", "正在與 Google 同步你的日曆…")}</p></div>
    {due}
  </> : <TodayPanel summary={summary} now={now} loading={todays.loading && !todays.data} locale={locale} text={text} onSelect={select} onSelectMail={id => setSelection(`mail-${id}`)} />;

  return <main className="tool-page calendar-tool-page">
    <header className="cal-toolbar">
      <div className="cal-toolbar__nav">
        <button className="tool-button" onClick={() => setAnchor(today)}>{text("Today", "今日")}</button>
        <button className="tool-button tool-button--quiet cal-toolbar__step" aria-label={view === "day" ? text("Previous day", "前一天") : view === "week" ? text("Previous week", "上一週") : text("Previous month", "上個月")} onClick={() => move(-1)}>‹</button>
        <button className="tool-button tool-button--quiet cal-toolbar__step" aria-label={view === "day" ? text("Next day", "後一天") : view === "week" ? text("Next week", "下一週") : text("Next month", "下個月")} onClick={() => move(1)}>›</button>
        <h1>{title}</h1>
      </div>
      <div className="tool-header-actions">
        {syncedAt && <span className="tool-status">{text(`Synced with Google at ${syncedAt}`, `已於 ${syncedAt} 與 Google 同步`)}</span>}
        <div className="cal-views" role="group" aria-label={text("Calendar view", "日曆檢視")}>{views.map(([value, label]) => <button key={value} className={view === value ? "is-active" : undefined} aria-pressed={view === value} onClick={() => setView(value)}>{label}</button>)}</div>
        <button className="tool-button" onClick={() => setSelection("new")}>{text("New event", "新增活動")}</button>
        <button className="tool-button" onClick={() => void sync()} disabled={syncing || (!!google && !hasCalendar)}>{syncing ? text("Syncing…", "同步中…") : text("Sync calendar", "同步日曆")}</button>
      </div>
    </header>
    {(loadError || actionError || notice || stale) && <div className={loadError || actionError ? "tool-alert tool-alert--error" : "tool-alert"} role={loadError || actionError ? "alert" : "status"}>{isGoogleRevoked(actionError)
      // Google refused the main account's grant: reconnect it here, then sync again.
      ? <>{text("Google no longer accepts this connection. Reconnect to sync your calendar.", "Google 已不接受此連接。請重新連接，以同步日曆。")} <ReconnectGoogle onDone={() => { void sync(); }} /></>
      : actionError || loadError || notice || stale}</div>}
    <div className="cal-layout">
      <section className="tool-panel cal-main" aria-busy={visible.loading}>
        {view === "month"
          ? <MonthGrid days={range.days} month={anchor.slice(0, 7)} entries={entries} now={now} selectedId={selection} locale={locale} text={text} onSelect={select} onOpenDay={openDay} />
          : <TimeGrid days={range.days} entries={entries} now={now} selectedId={selection} locale={locale} text={text} onSelect={select} onOpenDay={openDay} />}
      </section>
      <aside className="tool-panel cal-panel">{panel}</aside>
    </div>
  </main>;
}
