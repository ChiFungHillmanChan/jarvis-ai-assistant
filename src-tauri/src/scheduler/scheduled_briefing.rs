//! The scheduled daily briefing: the `daily_briefing` job.
//!
//! At the time the user chose (08:30 unless changed) the briefing is shown at
//! once from what is saved on this Mac: a notification and a brief on the
//! home page. The AI summary is a second step, because it needs the network.
//! It replaces the local text in place when it arrives; if the Mac is offline
//! that happens when the network returns, with no second notification and no
//! voice.
//!
//! It is spoken only on the live, on-time run, with the Mac awake and the
//! screen unlocked. That is decided again immediately before the speech
//! starts and asked all the way through it, so a Mac that sleeps or is locked
//! while the AI summary is awaited, or part way through the speech, falls
//! silent. A briefing that runs late on its own day for any reason (sleep,
//! JARVIS closed, a crash) is shown once and never spoken. One whose day is
//! already over when it could run is not shown at all: it is closed with a
//! line in the run history, and the briefing of the day it is now comes at
//! its own time. At most one briefing a day comes from the schedule.

use super::engine::{format_baseline, write_status, Reading, Run, SystemClock};
use super::network::{Reachability, SystemReachability};
use super::slots::{parse_schedule, Slot, Trigger, CLOCK_SET_BACK_TOLERANCE_SECS};
use crate::auth::google::GoogleAuth;
use crate::db::Database;
use chrono::{DateTime, Datelike, FixedOffset, NaiveDateTime, TimeDelta, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const ACTION_TYPE: &str = "daily_briefing";
pub const DEFAULT_TIME: &str = "08:30";

/// The event the window listens for to redraw the brief in place.
pub const CHANGED_EVENT: &str = "daily-briefing-updated";

const VOICE_KEY: &str = "daily_briefing_voice";
/// The local day the schedule's last briefing counted against. Its
/// `updated_at` is when it was written, by the clock the briefing ran under.
pub(crate) const LAST_DATE_KEY: &str = "daily_briefing_last_date";
pub(crate) const TODAY_KEY: &str = "daily_briefing_today";

/// How long the on-time run waits for the AI summary before speaking the
/// local text instead. The summary still replaces the text when it arrives.
#[cfg(not(test))]
const SUMMARY_WAIT_BEFORE_SPEAKING: Duration = Duration::from_secs(20);
/// Short in the tests, so the slow-summary path can be walked in real time.
#[cfg(test)]
const SUMMARY_WAIT_BEFORE_SPEAKING: Duration = Duration::from_millis(50);

/// After a summary attempt that ended offline, the next one waits this long,
/// however quickly reachability turns positive again.
const SUMMARY_RETRY_PAUSE: Duration = Duration::from_secs(60);

/// Whether anyone can be at the screen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Screen {
    pub locked: bool,
    pub display_asleep: bool,
}

/// One run of the briefing, as the scheduler started it.
#[derive(Clone, Copy, Debug)]
pub struct Occasion {
    pub trigger: Trigger,
    /// The Mac's clocks when the scheduler started the run. The voice belongs
    /// to that moment: a sleep or a clock change between it and now ends it.
    pub started: Reading,
    /// The scheduled time this run is for, in local time. `None` for a
    /// briefing asked for by hand, which belongs to no scheduled time.
    pub slot: Option<Slot>,
}

impl Occasion {
    pub fn of(run: &Run) -> Occasion {
        Occasion { trigger: run.trigger, started: run.started(), slot: run.slot }
    }

    /// Whether the run is for a local day that is over by `now`: the Mac was
    /// asleep or JARVIS closed from before that day's briefing time until a
    /// later day.
    fn is_for_a_day_before(&self, now: DateTime<FixedOffset>) -> bool {
        self.slot.is_some_and(|slot| slot.date_naive() < now.date_naive())
    }
}

/// Whether this run of the briefing is spoken aloud.
///
/// Only the live, on-time run (`scheduled`) speaks, and only with voice turned
/// on, the screen unlocked and the display awake. A `catch_up` or
/// `retry_interrupted` run never speaks, however little it is late by: a Mac
/// that slept from 08:25 to 08:35 shows the 08:30 briefing at 08:35 in
/// silence. A run the user asked for by hand does not speak either. The
/// display is checked as well as the lock because a Mac can run code with its
/// lid closed (a dark wake), and nobody is there to hear it.
pub fn should_speak(trigger: Trigger, voice_on: bool, screen: Screen) -> bool {
    trigger == Trigger::Scheduled && voice_on && !screen.locked && !screen.display_asleep
}

/// The cron expression for a daily briefing at `time` ("08:30").
pub fn schedule_for_time(time: &str) -> Result<String, String> {
    let invalid = || format!("Briefing time must be HH:MM between 00:00 and 23:59, not '{}'", time);
    let (hour, minute) = time.split_once(':').ok_or_else(invalid)?;
    if hour.len() != 2 || minute.len() != 2 {
        return Err(invalid());
    }
    let hour: u32 = hour.parse().map_err(|_| invalid())?;
    let minute: u32 = minute.parse().map_err(|_| invalid())?;
    if hour > 23 || minute > 59 {
        return Err(invalid());
    }
    Ok(format!("0 {} {} * * *", minute, hour))
}

/// The time of day a briefing schedule stands for, if it is one this module
/// wrote.
pub fn time_from_schedule(schedule: &str) -> Option<String> {
    let fields: Vec<&str> = schedule.split_whitespace().collect();
    match fields.as_slice() {
        ["0", minute, hour, "*", "*", "*"] => {
            let (hour, minute): (u32, u32) = (hour.parse().ok()?, minute.parse().ok()?);
            (hour <= 23 && minute <= 59).then(|| format!("{:02}:{:02}", hour, minute))
        }
        _ => None,
    }
}

/// The local part of the briefing: what the database on this Mac already
/// knows. `None` means "never synced", which is not the same as zero.
#[derive(Clone, Debug, PartialEq)]
pub struct LocalBrief {
    date: chrono::NaiveDate,
    /// Today's events as (time, title); the time is empty for an all-day one.
    meetings: Option<Vec<(String, String)>>,
    overdue: Vec<String>,
    due_today: Vec<String>,
    unread: Option<i64>,
}

/// How many meetings and task names the text spells out.
const LISTED: usize = 5;

fn listed(items: &[String], zh: bool) -> String {
    let shown: Vec<&str> = items.iter().take(LISTED).map(String::as_str).collect();
    let more = items.len() - shown.len();
    match (zh, more) {
        (true, 0) => shown.join("、"),
        (true, more) => format!("{} 及另外 {} 項", shown.join("、"), more),
        (false, 0) => shown.join(", "),
        (false, more) => format!("{} and {} more", shown.join(", "), more),
    }
}

fn plural(count: usize, one: &str, many: &str) -> String {
    format!("{} {}", count, if count == 1 { one } else { many })
}

impl LocalBrief {
    pub fn gather(db: &Database, now: DateTime<FixedOffset>) -> Result<LocalBrief, String> {
        use crate::assistant::context::{todays_events_query, HAS_CALENDAR_ROWS_QUERY, HAS_EMAIL_ROWS_QUERY, UNREAD_COUNT_QUERY};
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let titles = |query: &str| -> Result<Vec<String>, String> {
            let mut stmt = conn.prepare(query).map_err(|e| e.to_string())?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0)).map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
        };
        let synced = |query: &str| conn.query_row(query, [], |row| row.get::<_, bool>(0)).unwrap_or(false);

        let meetings = if synced(HAS_CALENDAR_ROWS_QUERY) {
            let mut stmt = conn.prepare(&todays_events_query()).map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
                .map_err(|e| e.to_string())?;
            let events = rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
            Some(
                events
                    .into_iter()
                    .map(|(summary, start)| {
                        // A timed event is an instant; an all-day one is a bare date.
                        let time = DateTime::parse_from_rfc3339(&start)
                            .map(|at| at.with_timezone(now.offset()).format("%H:%M").to_string())
                            .unwrap_or_default();
                        (time, summary)
                    })
                    .collect(),
            )
        } else {
            None
        };
        let unread = if synced(HAS_EMAIL_ROWS_QUERY) {
            Some(conn.query_row(UNREAD_COUNT_QUERY, [], |row| row.get(0)).map_err(|e| e.to_string())?)
        } else {
            None
        };
        Ok(LocalBrief {
            date: now.date_naive(),
            meetings,
            overdue: titles(super::jobs::OVERDUE_TASKS_QUERY)?,
            due_today: titles(super::jobs::DUE_TODAY_QUERY)?,
            unread,
        })
    }

    fn date_line(&self, zh: bool) -> String {
        if zh {
            let weekday = ["一", "二", "三", "四", "五", "六", "日"][self.date.weekday().num_days_from_monday() as usize];
            format!("{} 月 {} 日（星期{}）", self.date.month(), self.date.day(), weekday)
        } else {
            self.date.format("%A %-d %B").to_string()
        }
    }

    /// The brief as shown on the home page, and as spoken when there is no AI
    /// summary to speak.
    pub fn text(&self, zh: bool) -> String {
        let mut lines = vec![self.date_line(zh)];
        match &self.meetings {
            None => lines.push(if zh { "會議：尚未同步日曆" } else { "Meetings: the calendar has not been synced yet" }.to_string()),
            Some(meetings) if meetings.is_empty() => {
                lines.push(if zh { "會議：今天沒有會議" } else { "Meetings: none today" }.to_string())
            }
            Some(meetings) => {
                lines.push(if zh {
                    format!("會議：今天有 {} 個", meetings.len())
                } else {
                    format!("Meetings: {} today", meetings.len())
                });
                for (time, title) in meetings.iter().take(LISTED) {
                    let time = match (time.is_empty(), zh) {
                        (false, _) => time.as_str(),
                        (true, true) => "全日",
                        (true, false) => "All day",
                    };
                    lines.push(format!("  {}　{}", time, title));
                }
                if meetings.len() > LISTED {
                    let more = meetings.len() - LISTED;
                    lines.push(if zh { format!("  及另外 {} 個", more) } else { format!("  and {} more", more) });
                }
            }
        }
        if self.overdue.is_empty() && self.due_today.is_empty() {
            lines.push(if zh { "工作：沒有已逾期或今天到期的工作" } else { "Tasks: nothing overdue or due today" }.to_string());
        } else {
            lines.push(if zh {
                format!("工作：{} 項已逾期，{} 項今天到期", self.overdue.len(), self.due_today.len())
            } else {
                format!("Tasks: {} overdue, {} due today", self.overdue.len(), self.due_today.len())
            });
            if !self.overdue.is_empty() {
                lines.push(format!("  {}{}", if zh { "已逾期：" } else { "Overdue: " }, listed(&self.overdue, zh)));
            }
            if !self.due_today.is_empty() {
                lines.push(format!("  {}{}", if zh { "今天到期：" } else { "Due today: " }, listed(&self.due_today, zh)));
            }
        }
        lines.push(match (self.unread, zh) {
            (None, true) => "電郵：尚未同步".to_string(),
            (None, false) => "Mail: not synced yet".to_string(),
            (Some(0), true) => "電郵：沒有未讀郵件".to_string(),
            (Some(0), false) => "Mail: nothing unread".to_string(),
            (Some(count), true) => format!("電郵：{} 封未讀", count),
            (Some(count), false) => format!("Mail: {} unread", count),
        });
        lines.join("\n")
    }

    /// One line for the notification.
    pub fn headline(&self, zh: bool) -> String {
        let mut parts = Vec::new();
        let meetings = self.meetings.as_ref().map_or(0, Vec::len);
        if meetings > 0 {
            parts.push(if zh { format!("{} 個會議", meetings) } else { plural(meetings, "meeting", "meetings") });
        }
        if !self.overdue.is_empty() {
            let count = self.overdue.len();
            parts.push(if zh { format!("{} 項工作已逾期", count) } else { plural(count, "overdue task", "overdue tasks") });
        }
        if !self.due_today.is_empty() {
            let count = self.due_today.len();
            parts.push(if zh { format!("{} 項工作今天到期", count) } else { plural(count, "task due today", "tasks due today") });
        }
        if let Some(unread) = self.unread.filter(|count| *count > 0) {
            parts.push(if zh { format!("{} 封未讀電郵", unread) } else { plural(unread as usize, "unread email", "unread emails") });
        }
        match (parts.is_empty(), zh) {
            (true, true) => "今天沒有會議，也沒有已逾期或今天到期的工作。".to_string(),
            (true, false) => "No meetings today, and nothing overdue or due.".to_string(),
            (false, true) => format!("今天：{}。", parts.join("、")),
            (false, false) => format!("Today: {}.", parts.join(", ")),
        }
    }
}

/// The brief as the home page shows it. Kept in `user_preferences`, so it is
/// still there after a relaunch.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Brief {
    /// The local day it is for, 'YYYY-MM-DD'.
    pub date: String,
    pub shown_at: String,
    /// The trigger of the run that produced it.
    pub trigger: String,
    /// From what is saved on this Mac.
    pub local: String,
    /// The AI summary, once there is one.
    pub summary: Option<String>,
    /// The AI summary is still owed: the Mac was offline when it was due.
    pub summary_pending: bool,
    /// Why there is no AI summary, when that is not for lack of a network.
    pub summary_error: Option<String>,
}

fn preference(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT value FROM user_preferences WHERE key = ?1", [key], |row| row.get(0))
        .optional()
        .map_err(|e| e.to_string())
}

fn set_preference(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO user_preferences (key, value, updated_at) VALUES (?1, ?2, datetime('now')) \
         ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = datetime('now')",
        params![key, value],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn save(conn: &Connection, brief: &Brief) -> Result<(), String> {
    set_preference(conn, TODAY_KEY, &serde_json::to_string(brief).map_err(|e| e.to_string())?)
}

/// The stored brief, whatever day it is for.
fn load(conn: &Connection) -> Result<Option<Brief>, String> {
    Ok(preference(conn, TODAY_KEY)?.and_then(|text| serde_json::from_str(&text).ok()))
}

/// Today's brief, if one has been shown today.
pub fn todays_brief(db: &Database, today: &str) -> Result<Option<Brief>, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    Ok(load(&conn)?.filter(|brief| brief.date == today))
}

/// Everything the briefing does outside the database, so the rules above can
/// be tested without a network, a screen or a voice.
#[async_trait::async_trait]
pub trait BriefingHost: Send + Sync {
    /// Whether macOS reports a usable network right now. This is what decides
    /// whether a failed AI step was "offline" or a real failure.
    fn online(&self) -> bool;
    /// Whether the network is up and has been for long enough to use: the
    /// settled state the scheduler's network jobs wait for. In the first
    /// seconds after a wake macOS can report a network that cannot carry a
    /// request yet, and an AI step started then would fail for no real reason.
    fn network_ready(&self) -> bool;
    fn screen(&self) -> Screen;
    /// The Mac's clocks now.
    fn clocks(&self) -> Reading;
    /// Ask the AI for the day's summary. Needs the network.
    async fn summarise(&self) -> Result<String, String>;
    async fn notify(&self, title: &str, body: &str);
    /// Speak `text`. `may_go_on` is asked before every sentence and all the
    /// while one is being spoken; once it says no, the sentence is cut and
    /// nothing more is spoken.
    async fn speak(&self, text: &str, may_go_on: &(dyn Fn() -> bool + Send + Sync));
    /// The brief changed: redraw it in the window.
    fn changed(&self, brief: &Brief);
}

/// What a run reports when the schedule already showed a briefing today.
///
/// Everything a run reports is written in English and stored as written. The
/// run history puts these sentences into the interface language when it shows
/// them (`schedulerText` in src/lib/cron-runs.ts), so a change of wording here
/// needs the same change there; a frontend test holds the two together.
const ALREADY_SHOWN: &str = "Already shown today";

/// What a run reports when the day it was for is over.
const FOR_AN_EARLIER_DAY: &str = "Not shown: this briefing was for an earlier day";

/// How the AI step of a brief ended.
#[derive(Debug, PartialEq)]
enum SummaryStep {
    Added,
    /// Still owed: the network was down, or was up and had not yet stayed up
    /// for the settle time. Added once it is ready.
    OwedOffline,
    /// Still owed: the Mac slept before the answer came, and the connection
    /// died with the sleep. Added afterwards, like an offline one.
    OwedAfterSleep,
    Failed(String),
    /// The brief was replaced, or removed with the account it was drawn from,
    /// while the AI was working. The answer belongs to nothing.
    Gone,
}

impl SummaryStep {
    /// What the run reports.
    fn report(&self) -> String {
        match self {
            SummaryStep::Added => "Briefing shown; AI summary added".to_string(),
            SummaryStep::OwedOffline => {
                "Briefing shown from what is saved on this Mac; the AI summary follows when the network is ready".to_string()
            }
            SummaryStep::OwedAfterSleep => {
                "Briefing shown from what is saved on this Mac; the Mac went to sleep before the AI summary arrived, so it is added afterwards"
                    .to_string()
            }
            SummaryStep::Failed(error) => format!("Briefing shown from what is saved on this Mac; the AI summary failed: {}", error),
            SummaryStep::Gone => "Briefing shown; it was replaced or removed before the AI summary arrived".to_string(),
        }
    }
}

/// Record how the AI step ended. `since` is the clocks when the step, or the
/// run it is part of, began.
fn apply_summary(
    db: &Database,
    host: &dyn BriefingHost,
    brief: &mut Brief,
    outcome: Result<String, String>,
    since: Reading,
) -> Result<SummaryStep, String> {
    let step = match outcome {
        Ok(summary) => {
            brief.summary = Some(summary);
            brief.summary_pending = false;
            brief.summary_error = None;
            SummaryStep::Added
        }
        // The Mac slept under the request. Nothing failed: still owed.
        Err(_) if host.clocks().jumped_since(since) => {
            brief.summary_pending = true;
            SummaryStep::OwedAfterSleep
        }
        // Offline when it failed: still owed, and added when the network is back.
        Err(_) if !host.online() => {
            brief.summary_pending = true;
            SummaryStep::OwedOffline
        }
        Err(error) => {
            brief.summary_pending = false;
            brief.summary_error = Some(error.clone());
            SummaryStep::Failed(error)
        }
    };
    {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        // Saving it now would put back a brief that is no longer there: one
        // drawn from a Google account that has since been disconnected, or
        // one a newer brief has replaced.
        if load(&conn)?.is_none_or(|stored| stored.shown_at != brief.shown_at) {
            return Ok(SummaryStep::Gone);
        }
        save(&conn, brief)?;
    }
    host.changed(brief);
    Ok(step)
}

/// The local day the schedule's last briefing counted against.
fn shown_date(conn: &Connection, now: DateTime<Utc>) -> Result<Option<String>, String> {
    forget_what_was_shown_ahead_of(conn, now)?;
    preference(conn, LAST_DATE_KEY)
}

fn set_shown_date(conn: &Connection, date: &str, now: DateTime<Utc>) -> Result<(), String> {
    conn.execute(
        "INSERT INTO user_preferences (key, value, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = ?3",
        params![LAST_DATE_KEY, date, now.format("%Y-%m-%d %H:%M:%S").to_string()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Remove the stored brief and the "shown today" record if they were written
/// later than now. Returns whether anything was removed.
///
/// Either was then written while the Mac's clock was ahead, and the clock has
/// since been put right. Left alone, the record would block the briefing on
/// the real day of that date, and the brief would be shown on that day as
/// today's. The scheduler treats its own records the same way
/// (`slots::written_ahead_of`), so the briefing job runs again at its next
/// real time and finds nothing in its way.
///
/// Checked at launch, after every wake or clock change, and at the start of
/// every run. A change made and outlived while JARVIS was not running leaves
/// nothing to tell it by.
pub fn forget_what_was_shown_ahead_of(conn: &Connection, now: DateTime<Utc>) -> Result<bool, String> {
    let limit = now + TimeDelta::seconds(CLOCK_SET_BACK_TOLERANCE_SECS);
    let date_written: Option<String> = conn
        .query_row("SELECT updated_at FROM user_preferences WHERE key = ?1", [LAST_DATE_KEY], |row| row.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    let date_ahead = date_written
        .and_then(|text| NaiveDateTime::parse_from_str(&text, "%Y-%m-%d %H:%M:%S").ok())
        .is_some_and(|written| written.and_utc() > limit);
    let brief_ahead = load(conn)?
        .and_then(|brief| DateTime::parse_from_rfc3339(&brief.shown_at).ok())
        .is_some_and(|shown| shown.to_utc() > limit);
    for (ahead, key) in [(date_ahead, LAST_DATE_KEY), (brief_ahead, TODAY_KEY)] {
        if ahead {
            conn.execute("DELETE FROM user_preferences WHERE key = ?1", [key]).map_err(|e| e.to_string())?;
        }
    }
    Ok(date_ahead || brief_ahead)
}

/// Speak, if that is allowed at this moment.
async fn speak_if_allowed(host: &dyn BriefingHost, text: &str, may_speak: &(dyn Fn() -> bool + Send + Sync)) {
    if may_speak() {
        host.speak(text, may_speak).await;
    }
}

/// One run of the briefing job.
pub async fn run_with(db: &Database, host: &dyn BriefingHost, occasion: Occasion, now: DateTime<FixedOffset>) -> Result<String, String> {
    // A briefing for a day that is over is of no use to anybody, and showing
    // it would count as the briefing of the day it is now: that day's own,
    // on-time, spoken briefing would then find "already shown today". So the
    // run ends here, and with it the slot: nothing is shown, saved, announced
    // or spoken, and today is not marked as shown.
    if occasion.is_for_a_day_before(now) {
        return Ok(FOR_AN_EARLIER_DAY.to_string());
    }
    let trigger = occasion.trigger;
    let today = now.format("%Y-%m-%d").to_string();
    let (zh, voice_on, last_date) = {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let zh = preference(&conn, "ui_locale")?.as_deref() == Some("zh-HK");
        // The briefing's own switch, and the app-wide one for spoken replies:
        // someone who turned speech off everywhere is not spoken to at 08:30.
        let voice_on = preference(&conn, VOICE_KEY)?.as_deref() != Some("false")
            && preference(&conn, "tts_enabled")?.as_deref() != Some("false");
        (zh, voice_on, shown_date(&conn, now.to_utc())?)
    };
    // At most one briefing a day from the schedule. A briefing the user asks
    // for by hand is always shown, and does not use up the day's scheduled one.
    if trigger != Trigger::Manual && last_date.as_deref() == Some(today.as_str()) {
        return Ok(ALREADY_SHOWN.to_string());
    }

    // Shown at once, from local data, before anything that can wait.
    let local = LocalBrief::gather(db, now)?;
    let mut brief = Brief {
        date: today.clone(),
        shown_at: now.to_rfc3339(),
        trigger: trigger.as_str().to_string(),
        local: local.text(zh),
        summary: None,
        summary_pending: true,
        summary_error: None,
    };
    {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        save(&conn, &brief)?;
        if trigger != Trigger::Manual {
            set_shown_date(&conn, &today, now.to_utc())?;
        }
    }
    host.changed(&brief);
    if trigger != Trigger::Manual {
        host.notify(if zh { "JARVIS 每日簡報" } else { "JARVIS daily briefing" }, &local.headline(zh)).await;
    }

    // The voice is for someone at the Mac at the briefing's time. Whether
    // that still holds is not decided once, here: the AI summary can take
    // twenty seconds, and a Mac can be closed in that time and opened hours
    // later somewhere else. It is asked afresh immediately before anything is
    // spoken, and again all the way through the speech. The screen is read
    // each time, and so are the clocks: wall-clock time that awake time did
    // not cover since the run started is a sleep (or a changed clock), the
    // same comparison the scheduler makes.
    let may_speak = || should_speak(trigger, voice_on, host.screen()) && !host.clocks().jumped_since(occasion.started);

    if !host.network_ready() {
        speak_if_allowed(host, &brief.local, &may_speak).await;
        return Ok(SummaryStep::OwedOffline.report());
    }

    let mut summarise = host.summarise();
    match tokio::time::timeout(SUMMARY_WAIT_BEFORE_SPEAKING, &mut summarise).await {
        Ok(outcome) => {
            let step = apply_summary(db, host, &mut brief, outcome, occasion.started)?;
            if step != SummaryStep::Gone {
                speak_if_allowed(host, brief.summary.as_deref().unwrap_or(&brief.local), &may_speak).await;
            }
            Ok(step.report())
        }
        // The summary is slow. Speak the local text now and let the summary
        // replace the brief in place when it comes.
        Err(_) => {
            let spoken = speak_if_allowed(host, &brief.local, &may_speak);
            let (_, outcome) = tokio::join!(spoken, &mut summarise);
            Ok(apply_summary(db, host, &mut brief, outcome, occasion.started)?.report())
        }
    }
}

/// Add the AI summary a briefing is still owed, in place: no notification and
/// no voice. Returns whether a summary is still owed afterwards.
pub async fn complete_pending_with(db: &Database, host: &dyn BriefingHost, today: &str) -> Result<bool, String> {
    let brief = load(&*db.conn.lock().map_err(|e| e.to_string())?)?;
    // Yesterday's brief is no longer on the page; its summary is not owed.
    let Some(mut brief) = brief.filter(|brief| brief.date == today && brief.summary_pending) else {
        return Ok(false);
    };
    let since = host.clocks();
    let outcome = host.summarise().await;
    apply_summary(db, host, &mut brief, outcome, since)?;
    // Read back, not taken from `brief`: the brief on the page may be a newer
    // one by now, with a summary of its own still owed.
    Ok(todays_brief(db, today)?.is_some_and(|brief| brief.summary_pending))
}

/// Tell the window there is no brief any more.
pub fn announce_removed(app: &tauri::AppHandle) {
    use tauri::Emitter;
    if let Err(e) = app.emit(CHANGED_EVENT, Option::<Brief>::None) {
        log::warn!("Daily briefing could not update the window: {}", e);
    }
}

/// The briefing settings as the Settings page shows them.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct BriefingSettings {
    pub enabled: bool,
    /// "HH:MM", local time.
    pub time: String,
    pub voice: bool,
    /// The app-wide switch for spoken replies. With it off the briefing is
    /// never spoken, whatever `voice` says.
    pub speech_enabled: bool,
}

struct BriefingJob {
    id: i64,
    schedule: String,
    active: bool,
}

fn briefing_job(conn: &Connection) -> Result<Option<BriefingJob>, String> {
    conn.query_row(
        "SELECT id, schedule, status FROM cron_jobs WHERE action_type = ?1 ORDER BY id LIMIT 1",
        [ACTION_TYPE],
        |row| Ok(BriefingJob { id: row.get(0)?, schedule: row.get(1)?, active: row.get::<_, String>(2)? == "active" }),
    )
    .optional()
    .map_err(|e| e.to_string())
}

pub fn read_settings(conn: &Connection) -> Result<BriefingSettings, String> {
    let job = briefing_job(conn)?;
    Ok(BriefingSettings {
        enabled: job.as_ref().is_some_and(|job| job.active),
        time: job.and_then(|job| time_from_schedule(&job.schedule)).unwrap_or_else(|| DEFAULT_TIME.to_string()),
        voice: preference(conn, VOICE_KEY)?.as_deref() != Some("false"),
        speech_enabled: preference(conn, "tts_enabled")?.as_deref() != Some("false"),
    })
}

/// The briefing job after its settings were written: what the scheduler has
/// to register, or unregister.
pub struct SavedBriefingJob {
    pub job_id: i64,
    pub schedule: String,
    pub active: bool,
}

pub const JOB_NAME: &str = "Daily Briefing";
const JOB_DESCRIPTION: &str = "Shows your day at the time you chose, from what is saved on this Mac";

/// Write the briefing settings. Turning the briefing on, or moving its time,
/// resets the job's baseline to now: the first briefing is the next one at the
/// new time, never one whose time has already passed today.
pub fn write_settings(conn: &Connection, enabled: bool, time: &str, voice: bool, now: DateTime<Utc>) -> Result<SavedBriefingJob, String> {
    let schedule = schedule_for_time(time)?;
    parse_schedule(&schedule)?;
    set_preference(conn, VOICE_KEY, if voice { "true" } else { "false" })?;
    let job_id = match briefing_job(conn)? {
        None => {
            conn.execute(
                "INSERT INTO cron_jobs (name, schedule, action_type, status, description, baseline_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![JOB_NAME, schedule, ACTION_TYPE, if enabled { "active" } else { "paused" }, JOB_DESCRIPTION, format_baseline(now)],
            )
            .map_err(|e| e.to_string())?;
            conn.last_insert_rowid()
        }
        Some(job) => {
            if job.schedule != schedule {
                conn.execute(
                    "UPDATE cron_jobs SET schedule = ?1, baseline_at = ?2 WHERE id = ?3",
                    params![schedule, format_baseline(now), job.id],
                )
                .map_err(|e| e.to_string())?;
            }
            if job.active != enabled {
                write_status(conn, job.id, enabled, now)?;
            }
            job.id
        }
    };
    Ok(SavedBriefingJob { job_id, schedule, active: enabled })
}

/// The briefing in the running app: the real network, screen, AI and voice.
pub struct BriefingService {
    db: Arc<Database>,
    google_auth: Arc<GoogleAuth>,
    app: tauri::AppHandle,
    /// The scheduler's settled network state, as of its last tick.
    network_ready: AtomicBool,
    /// A summary is owed and waiting for the network.
    pending: AtomicBool,
    /// A summary is being fetched for it now.
    busy: AtomicBool,
    retry_at: Mutex<Option<Instant>>,
    /// The clocks at the last tick, to tell a launch, a wake or a clock change.
    last_tick: Mutex<Option<Reading>>,
}

impl BriefingService {
    pub fn new(db: Arc<Database>, google_auth: Arc<GoogleAuth>, app: tauri::AppHandle) -> Self {
        // A summary still owed from before the last quit.
        let today = chrono::Local::now().format("%Y-%m-%d").to_string();
        let pending = todays_brief(&db, &today).ok().flatten().is_some_and(|brief| brief.summary_pending);
        BriefingService {
            db,
            google_auth,
            app,
            network_ready: AtomicBool::new(false),
            pending: AtomicBool::new(pending),
            busy: AtomicBool::new(false),
            retry_at: Mutex::new(None),
            last_tick: Mutex::new(None),
        }
    }

    pub async fn run(&self, occasion: Occasion) -> Result<String, String> {
        let report = run_with(&self.db, self, occasion, chrono::Local::now().fixed_offset()).await;
        let today = chrono::Local::now().format("%Y-%m-%d").to_string();
        let owed = todays_brief(&self.db, &today).ok().flatten().is_some_and(|brief| brief.summary_pending);
        self.pending.store(owed, Ordering::SeqCst);
        report
    }

    /// Called on every scheduler tick with whether the network is up and
    /// settled. Fetches an owed summary once it is.
    pub fn on_tick(self: &Arc<Self>, online: bool) {
        self.network_ready.store(online, Ordering::SeqCst);
        self.after_a_clock_change();
        if !online || !self.pending.load(Ordering::SeqCst) {
            return;
        }
        if self.retry_at.lock().is_ok_and(|at| at.is_some_and(|at| Instant::now() < at)) {
            return;
        }
        if self.busy.swap(true, Ordering::SeqCst) {
            return;
        }
        let service = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let today = chrono::Local::now().format("%Y-%m-%d").to_string();
            let still_owed = match complete_pending_with(&service.db, service.as_ref(), &today).await {
                Ok(still_owed) => still_owed,
                Err(e) => {
                    log::warn!("Daily briefing: could not add the AI summary: {}", e);
                    false
                }
            };
            if still_owed {
                if let Ok(mut retry_at) = service.retry_at.lock() {
                    *retry_at = Some(Instant::now() + SUMMARY_RETRY_PAUSE);
                }
            }
            service.pending.store(still_owed, Ordering::SeqCst);
            service.busy.store(false, Ordering::SeqCst);
        });
    }
}

impl BriefingService {
    /// At launch, and after every wake or clock change: a brief and a "shown
    /// today" record written under a clock that was ahead of this one must not
    /// stand.
    fn after_a_clock_change(&self) {
        let now = self.clocks();
        let changed = match self.last_tick.lock() {
            Ok(mut last) => last.replace(now).is_none_or(|earlier| now.jumped_since(earlier)),
            Err(_) => false,
        };
        if !changed {
            return;
        }
        let removed = self.db.conn.lock().map_err(|e| e.to_string()).and_then(|conn| forget_what_was_shown_ahead_of(&conn, now.wall));
        match removed {
            Ok(true) => {
                log::warn!("Daily briefing: a brief dated later than now was removed; the clock was set back");
                announce_removed(&self.app);
            }
            Ok(false) => {}
            Err(e) => log::warn!("Daily briefing: could not check the stored brief after a clock change: {}", e),
        }
    }
}

/// Read something out of Tauri state, waiting for it to be published.
///
/// State is published at the end of app setup, and a briefing owed from before
/// the launch can start a moment earlier than that.
async fn when_managed<T, R>(app: &tauri::AppHandle, read: impl Fn(&T) -> R) -> Option<R>
where
    T: Send + Sync + 'static,
{
    use tauri::Manager;
    for _ in 0..100 {
        if let Some(state) = app.try_state::<T>() {
            return Some(read(state.inner()));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    None
}

#[async_trait::async_trait]
impl BriefingHost for BriefingService {
    fn online(&self) -> bool {
        SystemReachability.online()
    }

    fn network_ready(&self) -> bool {
        self.network_ready.load(Ordering::SeqCst)
    }

    fn screen(&self) -> Screen {
        Screen { locked: crate::system::screen::screen_locked(), display_asleep: crate::system::screen::display_asleep() }
    }

    fn clocks(&self) -> Reading {
        Reading::of(&SystemClock::new())
    }

    async fn summarise(&self) -> Result<String, String> {
        let router = when_managed(&self.app, |router: &Mutex<crate::ai::AiRouter>| router.lock().map(|router| router.clone()).map_err(|e| e.to_string()))
            .await
            .ok_or("JARVIS has not finished starting")??;
        crate::assistant::briefing::generate_briefing(&self.db, &router, &self.google_auth, &self.app)
            .await
            .map(|result| result.briefing)
    }

    async fn notify(&self, title: &str, body: &str) {
        if let Err(e) = crate::system::control::send_notification(title, body, true).await {
            log::warn!("Daily briefing could not post a notification: {}", crate::diagnostics::error_kind(&e));
        }
    }

    async fn speak(&self, text: &str, may_go_on: &(dyn Fn() -> bool + Send + Sync)) {
        // The app's one TextToSpeech, so the stop control reaches it and the
        // saved voice and rate apply.
        let tts = when_managed(&self.app, |voice: &Arc<crate::voice::VoiceEngine>| voice.tts.lock().ok().map(|tts| tts.clone())).await.flatten();
        let Some(tts) = tts else {
            log::warn!("Daily briefing voice unavailable");
            return;
        };
        // It can be a while before this utterance has its turn (the state
        // above, another speaker). `speak_while` asks again once it has, and
        // from then on until the last sentence.
        if let Err(e) = tts.speak_while(text, may_go_on).await {
            log::warn!("Daily briefing voice failed: {}", e);
        }
    }

    fn changed(&self, brief: &Brief) {
        use tauri::Emitter;
        if let Err(e) = self.app.emit(CHANGED_EVENT, brief) {
            log::warn!("Daily briefing could not update the window: {}", e);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scheduler::engine::tests::{at, TestClock, TestNetwork};
    use crate::scheduler::engine::{Clock, Engine, JobRunner};

    const AWAKE_AND_UNLOCKED: Screen = Screen { locked: false, display_asleep: false };

    #[test]
    fn only_the_on_time_run_with_the_screen_unlocked_speaks() {
        assert!(should_speak(Trigger::Scheduled, true, AWAKE_AND_UNLOCKED));
        // Any late run is silent, however little it is late by.
        assert!(!should_speak(Trigger::CatchUp, true, AWAKE_AND_UNLOCKED));
        assert!(!should_speak(Trigger::RetryInterrupted, true, AWAKE_AND_UNLOCKED));
        assert!(!should_speak(Trigger::Manual, true, AWAKE_AND_UNLOCKED));
        // On time, but nobody can be there to hear it.
        assert!(!should_speak(Trigger::Scheduled, true, Screen { locked: true, display_asleep: false }));
        assert!(!should_speak(Trigger::Scheduled, true, Screen { locked: false, display_asleep: true }));
        // Voice turned off.
        assert!(!should_speak(Trigger::Scheduled, false, AWAKE_AND_UNLOCKED));
    }

    #[test]
    fn a_time_of_day_becomes_a_daily_schedule_and_back() {
        assert_eq!(schedule_for_time("08:30").unwrap(), "0 30 8 * * *");
        assert_eq!(schedule_for_time("00:00").unwrap(), "0 0 0 * * *");
        assert_eq!(schedule_for_time("23:59").unwrap(), "0 59 23 * * *");
        for bad in ["24:00", "08:60", "8:30", "0830", "", "ab:cd", "08:30:00"] {
            assert!(schedule_for_time(bad).is_err(), "{bad}");
        }
        assert_eq!(time_from_schedule("0 30 8 * * *").as_deref(), Some("08:30"));
        assert_eq!(time_from_schedule("0 5 17 * * *").as_deref(), Some("17:05"));
        assert_eq!(time_from_schedule("0 */5 * * * *"), None, "not a daily time");
        // Every schedule this module writes is one the scheduler can read.
        assert!(parse_schedule(&schedule_for_time(DEFAULT_TIME).unwrap()).is_ok());
    }

    fn hk(text: &str) -> DateTime<FixedOffset> {
        DateTime::parse_from_rfc3339(text).unwrap()
    }

    fn brief_of(date: &str) -> LocalBrief {
        LocalBrief {
            date: chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").unwrap(),
            meetings: Some(vec![("09:30".to_string(), "Standup".to_string()), (String::new(), "Company day".to_string())]),
            overdue: vec!["報稅表".to_string()],
            due_today: vec!["回覆客戶".to_string(), "訂機票".to_string()],
            unread: Some(5),
        }
    }

    #[test]
    fn the_local_brief_reads_in_both_languages() {
        let brief = brief_of("2026-11-12");
        assert_eq!(
            brief.text(true),
            "11 月 12 日（星期四）\n會議：今天有 2 個\n  09:30　Standup\n  全日　Company day\n\
             工作：1 項已逾期，2 項今天到期\n  已逾期：報稅表\n  今天到期：回覆客戶、訂機票\n電郵：5 封未讀"
        );
        assert_eq!(
            brief.text(false),
            "Thursday 12 November\nMeetings: 2 today\n  09:30　Standup\n  All day　Company day\n\
             Tasks: 1 overdue, 2 due today\n  Overdue: 報稅表\n  Due today: 回覆客戶, 訂機票\nMail: 5 unread"
        );
        assert_eq!(brief.headline(true), "今天：2 個會議、1 項工作已逾期、2 項工作今天到期、5 封未讀電郵。");
        assert_eq!(brief.headline(false), "Today: 2 meetings, 1 overdue task, 2 tasks due today, 5 unread emails.");
    }

    /// Never synced is not the same claim as nothing there.
    #[test]
    fn an_unsynced_calendar_or_mailbox_is_not_reported_as_empty() {
        let unsynced = LocalBrief { meetings: None, unread: None, overdue: vec![], due_today: vec![], ..brief_of("2026-11-12") };
        assert_eq!(unsynced.text(true), "11 月 12 日（星期四）\n會議：尚未同步日曆\n工作：沒有已逾期或今天到期的工作\n電郵：尚未同步");
        let empty = LocalBrief { meetings: Some(vec![]), unread: Some(0), ..unsynced.clone() };
        assert_eq!(empty.text(true), "11 月 12 日（星期四）\n會議：今天沒有會議\n工作：沒有已逾期或今天到期的工作\n電郵：沒有未讀郵件");
        assert_eq!(empty.headline(true), "今天沒有會議，也沒有已逾期或今天到期的工作。");
        assert_eq!(empty.headline(false), "No meetings today, and nothing overdue or due.");
    }

    #[test]
    fn the_local_brief_is_gathered_from_the_database() {
        let db = crate::db::test_database();
        let today = chrono::Local::now().fixed_offset();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("INSERT INTO tasks (title, status, deadline) VALUES ('Tax form', 'pending', date('now', 'localtime', '-1 day'))", []).unwrap();
            conn.execute("INSERT INTO tasks (title, status, deadline) VALUES ('Reply to client', 'pending', date('now', 'localtime'))", []).unwrap();
            conn.execute("INSERT INTO tasks (title, status, deadline) VALUES ('Done already', 'completed', date('now', 'localtime'))", []).unwrap();
            conn.execute(
                "INSERT INTO calendar_events (google_id, summary, start_time, end_time) VALUES ('e1', 'Standup', ?1, ?2)",
                params![today.to_rfc3339(), (today + chrono::TimeDelta::minutes(30)).to_rfc3339()],
            )
            .unwrap();
        }
        let brief = LocalBrief::gather(&db, today).unwrap();
        assert_eq!(brief.overdue, ["Tax form"]);
        assert_eq!(brief.due_today, ["Reply to client"]);
        assert_eq!(brief.meetings, Some(vec![(today.format("%H:%M").to_string(), "Standup".to_string())]));
        assert_eq!(brief.unread, None, "no mail has ever been synced");
    }

    /// Something that happens to the Mac part way through a run.
    type Event = Box<dyn FnOnce(&FakeHost) + Send>;

    /// A host that records what the briefing did to the outside world.
    struct FakeHost {
        online: AtomicBool,
        /// The network is reported up but has only just come back.
        settling: AtomicBool,
        screen: Mutex<Screen>,
        clocks: Mutex<Reading>,
        summary: Mutex<Result<String, String>>,
        /// How long the AI takes to answer.
        summary_takes: Mutex<Duration>,
        /// What happens to the Mac while the AI summary is awaited.
        while_summarising: Mutex<Option<Event>>,
        /// What happens to the Mac once the first sentence has been spoken.
        after_the_first_sentence: Mutex<Option<Event>>,
        asked_for_summary: Mutex<u32>,
        notifications: Mutex<Vec<String>>,
        spoken: Mutex<Vec<String>>,
        shown: Mutex<Vec<Brief>>,
    }

    impl FakeHost {
        fn new(online: bool) -> FakeHost {
            FakeHost {
                online: AtomicBool::new(online),
                settling: AtomicBool::new(false),
                screen: Mutex::new(AWAKE_AND_UNLOCKED),
                clocks: Mutex::new(started()),
                summary: Mutex::new(Ok("You have one meeting and two things due.".to_string())),
                summary_takes: Mutex::new(Duration::ZERO),
                while_summarising: Mutex::new(None),
                after_the_first_sentence: Mutex::new(None),
                asked_for_summary: Mutex::new(0),
                notifications: Mutex::new(Vec::new()),
                spoken: Mutex::new(Vec::new()),
                shown: Mutex::new(Vec::new()),
            }
        }

        fn last_shown(&self) -> Brief {
            self.shown.lock().unwrap().last().unwrap().clone()
        }

        /// The Mac sleeps: the wall clock moves on and awake time does not.
        fn sleep(&self, secs: i64) {
            self.clocks.lock().unwrap().wall += TimeDelta::seconds(secs);
        }

        fn lock_screen(&self) {
            self.screen.lock().unwrap().locked = true;
        }
    }

    /// The clocks when the scheduler started the run under test.
    fn started() -> Reading {
        Reading { wall: hk(MORNING).to_utc(), awake: Duration::from_secs(3_600) }
    }

    /// A run with no scheduled time given. The tests about which day a run
    /// is for say so with `due`.
    fn on(trigger: Trigger) -> Occasion {
        Occasion { trigger, started: started(), slot: None }
    }

    /// A run for the scheduled time `slot`.
    fn due(trigger: Trigger, slot: &str) -> Occasion {
        Occasion { slot: Some(hk(slot)), ..on(trigger) }
    }

    #[async_trait::async_trait]
    impl BriefingHost for FakeHost {
        fn online(&self) -> bool {
            self.online.load(Ordering::SeqCst)
        }

        fn network_ready(&self) -> bool {
            self.online() && !self.settling.load(Ordering::SeqCst)
        }

        fn screen(&self) -> Screen {
            *self.screen.lock().unwrap()
        }

        fn clocks(&self) -> Reading {
            *self.clocks.lock().unwrap()
        }

        async fn summarise(&self) -> Result<String, String> {
            *self.asked_for_summary.lock().unwrap() += 1;
            let event = self.while_summarising.lock().unwrap().take();
            if let Some(event) = event {
                event(self);
            }
            let takes = *self.summary_takes.lock().unwrap();
            if !takes.is_zero() {
                tokio::time::sleep(takes).await;
            }
            self.summary.lock().unwrap().clone()
        }

        async fn notify(&self, _title: &str, body: &str) {
            self.notifications.lock().unwrap().push(body.to_string());
        }

        /// Sentence by sentence, as the real voice does. What is recorded is
        /// what was actually said of the utterance.
        async fn speak(&self, text: &str, may_go_on: &(dyn Fn() -> bool + Send + Sync)) {
            let mut said = String::new();
            for sentence in text.split_inclusive(". ") {
                if !may_go_on() {
                    break;
                }
                said.push_str(sentence);
                let event = self.after_the_first_sentence.lock().unwrap().take();
                if let Some(event) = event {
                    event(self);
                }
            }
            if !said.is_empty() {
                self.spoken.lock().unwrap().push(said);
            }
        }

        fn changed(&self, brief: &Brief) {
            self.shown.lock().unwrap().push(brief.clone());
        }
    }

    const MORNING: &str = "2026-11-12T08:30:01+08:00";

    #[tokio::test]
    async fn the_on_time_briefing_is_shown_summarised_and_spoken() {
        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        let report = run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
        assert_eq!(report, "Briefing shown; AI summary added");

        let shown = host.shown.lock().unwrap().clone();
        assert_eq!(shown.len(), 2, "first from local data, then updated in place");
        assert!(shown[0].summary.is_none() && shown[0].local.starts_with("Thursday 12 November"));
        assert_eq!(shown[1].summary.as_deref(), Some("You have one meeting and two things due."));
        assert!(!shown[1].summary_pending);
        assert_eq!(host.notifications.lock().unwrap().len(), 1);
        assert_eq!(*host.spoken.lock().unwrap(), ["You have one meeting and two things due."]);
        assert_eq!(todays_brief(&db, "2026-11-12").unwrap(), Some(host.last_shown()));
    }

    /// A Mac that slept from 08:25 to 08:35 shows the 08:30 briefing at 08:35
    /// without voice.
    #[tokio::test]
    async fn a_late_briefing_is_shown_once_and_never_spoken() {
        for trigger in [Trigger::CatchUp, Trigger::RetryInterrupted] {
            let db = crate::db::test_database();
            let host = FakeHost::new(true);
            run_with(&db, &host, due(trigger, "2026-11-12T08:30:00+08:00"), hk("2026-11-12T08:35:00+08:00")).await.unwrap();
            assert_eq!(host.notifications.lock().unwrap().len(), 1, "{trigger:?}: shown once");
            assert!(host.spoken.lock().unwrap().is_empty(), "{trigger:?}: never spoken");
            assert_eq!(host.last_shown().trigger, trigger.as_str());
        }
    }

    #[tokio::test]
    async fn an_on_time_briefing_is_silent_with_the_screen_locked_or_voice_off() {
        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        host.lock_screen();
        run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
        assert!(host.spoken.lock().unwrap().is_empty(), "locked");
        assert_eq!(host.notifications.lock().unwrap().len(), 1, "it is still shown");

        for (key, label) in [(VOICE_KEY, "the briefing's voice switch"), ("tts_enabled", "spoken replies switched off app-wide")] {
            let db = crate::db::test_database();
            set_preference(&db.conn.lock().unwrap(), key, "false").unwrap();
            let host = FakeHost::new(true);
            run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
            assert!(host.spoken.lock().unwrap().is_empty(), "{label}");
        }
    }

    /// `BriefingService::speak` cannot run in a test: it needs the running
    /// app, and the real voice makes a sound whatever voice it is given (`say`
    /// falls back to the default voice for a name it does not know). The fake
    /// host stands in for it everywhere else, so nothing above notices which
    /// of the voice's calls the real one makes. This reads the source instead.
    ///
    /// The briefing may reach the voice only through `speak_while`, the call
    /// that is cut when the Mac sleeps or the screen locks. `speak` runs an
    /// utterance to its end whatever happens to the Mac meanwhile.
    #[test]
    fn the_briefing_reaches_the_voice_only_through_the_call_that_can_be_stopped() {
        let shipped = include_str!("scheduled_briefing.rs").split("\n#[cfg(test)]\nmod tests {").next().unwrap();
        // Every call of a method whose name begins with `speak`, with what it
        // is called on.
        let calls: Vec<&str> = shipped
            .lines()
            .map(str::trim)
            .filter(|line| !line.starts_with("//"))
            .flat_map(|line| {
                line.match_indices(".speak").map(move |(dot, _)| {
                    let from = line[..dot].rfind(|c: char| !(c.is_alphanumeric() || c == '_')).map_or(0, |at| at + 1);
                    let to = line[dot..].find('(').map_or(line.len(), |at| dot + at);
                    &line[from..to]
                })
            })
            .collect();
        assert_eq!(
            calls,
            ["host.speak", "tts.speak_while"],
            "the briefing asks its host to speak, and the host speaks through `speak_while` and nothing else"
        );
    }

    /// Offline at briefing time: the local version is shown, and the AI
    /// summary replaces it in place when the network returns, with no second
    /// notification and no voice.
    #[tokio::test]
    async fn an_offline_briefing_is_completed_in_place_when_the_network_returns() {
        let db = crate::db::test_database();
        let host = FakeHost::new(false);
        let report = run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
        assert!(report.contains("follows when the network is ready"), "{report}");
        assert_eq!(*host.asked_for_summary.lock().unwrap(), 0, "no AI call into a dead network");
        assert!(host.last_shown().summary_pending);
        assert_eq!(host.notifications.lock().unwrap().len(), 1);
        assert_eq!(host.spoken.lock().unwrap().len(), 1, "the local version is spoken on time");
        assert!(host.spoken.lock().unwrap()[0].starts_with("Thursday 12 November"));

        // Still offline: nothing to add yet.
        *host.summary.lock().unwrap() = Err("connection failed".to_string());
        assert!(complete_pending_with(&db, &host, "2026-11-12").await.unwrap(), "still owed");

        host.online.store(true, Ordering::SeqCst);
        *host.summary.lock().unwrap() = Ok("One meeting today.".to_string());
        assert!(!complete_pending_with(&db, &host, "2026-11-12").await.unwrap());
        assert_eq!(host.last_shown().summary.as_deref(), Some("One meeting today."));
        assert_eq!(host.notifications.lock().unwrap().len(), 1, "no second notification");
        assert_eq!(host.spoken.lock().unwrap().len(), 1, "no voice for the update");

        // Nothing is owed any more.
        assert!(!complete_pending_with(&db, &host, "2026-11-12").await.unwrap());
        assert_eq!(*host.asked_for_summary.lock().unwrap(), 2);
    }

    /// A briefing that catches up in the first seconds after a wake does not
    /// start its AI step into a network that has only just come back; the
    /// summary is added once the network has settled, and nothing is reported
    /// as failed.
    #[tokio::test]
    async fn a_briefing_right_after_a_wake_waits_for_the_network_to_settle() {
        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        host.settling.store(true, Ordering::SeqCst);
        run_with(&db, &host, on(Trigger::CatchUp), hk("2026-11-12T08:35:00+08:00")).await.unwrap();
        assert_eq!(*host.asked_for_summary.lock().unwrap(), 0, "no AI call yet");
        let brief = host.last_shown();
        assert!(brief.summary_pending && brief.summary_error.is_none(), "owed, not failed");

        host.settling.store(false, Ordering::SeqCst);
        assert!(!complete_pending_with(&db, &host, "2026-11-12").await.unwrap());
        assert!(host.last_shown().summary.is_some());
        assert_eq!(host.notifications.lock().unwrap().len(), 1);
        assert!(host.spoken.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_summary_owed_from_yesterday_is_dropped() {
        let db = crate::db::test_database();
        let host = FakeHost::new(false);
        run_with(&db, &host, on(Trigger::CatchUp), hk(MORNING)).await.unwrap();
        host.online.store(true, Ordering::SeqCst);
        assert!(!complete_pending_with(&db, &host, "2026-11-13").await.unwrap());
        assert_eq!(*host.asked_for_summary.lock().unwrap(), 0);
        assert_eq!(todays_brief(&db, "2026-11-13").unwrap(), None, "yesterday's brief is not today's");
    }

    /// An AI error with the network up is not a reason to wait: the local
    /// brief stays, with the reason.
    #[tokio::test]
    async fn an_ai_failure_with_the_network_up_leaves_the_local_brief() {
        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        *host.summary.lock().unwrap() = Err("No AI provider is set up".to_string());
        let report = run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
        assert!(report.ends_with("the AI summary failed: No AI provider is set up"), "{report}");
        let brief = host.last_shown();
        assert!(!brief.summary_pending && brief.summary.is_none());
        assert_eq!(brief.summary_error.as_deref(), Some("No AI provider is set up"));
        assert_eq!(host.spoken.lock().unwrap().len(), 1, "the local text is spoken instead");
    }

    #[tokio::test]
    async fn the_schedule_gives_at_most_one_briefing_a_day() {
        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
        // The time is moved later the same morning and comes round again.
        let again = run_with(&db, &host, on(Trigger::Scheduled), hk("2026-11-12T10:00:00+08:00")).await.unwrap();
        assert_eq!(again, "Already shown today");
        assert_eq!(host.notifications.lock().unwrap().len(), 1);
        assert_eq!(host.spoken.lock().unwrap().len(), 1);

        // The next local day is a new briefing.
        run_with(&db, &host, on(Trigger::Scheduled), hk("2026-11-13T08:30:00+08:00")).await.unwrap();
        assert_eq!(host.notifications.lock().unwrap().len(), 2);
    }

    /// The Mac was asleep, or JARVIS closed, from before the briefing time on
    /// one day until some time on a later day. The old briefing is closed
    /// without a trace on the screen, so that it cannot stand in for the
    /// briefing of the day it is now.
    #[tokio::test]
    async fn a_briefing_whose_day_is_over_is_closed_without_showing_anything() {
        for trigger in [Trigger::CatchUp, Trigger::RetryInterrupted] {
            let db = crate::db::test_database();
            let host = FakeHost::new(true);
            // Sunday's briefing, when the Mac is opened on Monday at 07:00.
            let sunday = due(trigger, "2026-11-15T08:30:00+08:00");
            let report = run_with(&db, &host, sunday, hk("2026-11-16T07:00:00+08:00")).await.unwrap();
            assert_eq!(report, "Not shown: this briefing was for an earlier day", "{trigger:?}");
            assert!(host.shown.lock().unwrap().is_empty(), "{trigger:?}: nothing on the page");
            assert!(host.notifications.lock().unwrap().is_empty(), "{trigger:?}: no notification");
            assert!(host.spoken.lock().unwrap().is_empty(), "{trigger:?}: no voice");
            assert_eq!(*host.asked_for_summary.lock().unwrap(), 0, "{trigger:?}: no AI call");
            {
                let conn = db.conn.lock().unwrap();
                assert_eq!(load(&conn).unwrap(), None, "{trigger:?}: no brief is saved");
                assert_eq!(preference(&conn, LAST_DATE_KEY).unwrap(), None, "{trigger:?}: Monday is not marked as shown");
            }

            // Monday's own briefing, on time.
            let monday = Occasion { started: Reading { wall: hk("2026-11-16T08:30:01+08:00").to_utc(), ..started() }, ..due(Trigger::Scheduled, "2026-11-16T08:30:00+08:00") };
            *host.clocks.lock().unwrap() = monday.started;
            let report = run_with(&db, &host, monday, hk("2026-11-16T08:30:01+08:00")).await.unwrap();
            assert_eq!(report, "Briefing shown; AI summary added");
            assert_eq!(host.notifications.lock().unwrap().len(), 1);
            assert_eq!(host.spoken.lock().unwrap().len(), 1, "{trigger:?}: Monday's briefing is spoken");
            assert_eq!(host.last_shown().date, "2026-11-16");
        }
    }

    /// The briefing job under the real scheduler, on a simulated Mac in Hong
    /// Kong: the scheduler decides which scheduled time is run and how, and
    /// the briefing decides what to do with it.
    struct Mac {
        db: Arc<Database>,
        clock: Arc<TestClock>,
        host: Arc<FakeHost>,
        engine: Engine<TestClock>,
        job: i64,
    }

    struct BriefingRuns {
        db: Arc<Database>,
        clock: Arc<TestClock>,
        host: Arc<FakeHost>,
    }

    #[async_trait::async_trait]
    impl JobRunner for BriefingRuns {
        async fn run(&self, run: &Run) -> Result<String, String> {
            // The briefing reads the same clocks as the scheduler.
            *self.host.clocks.lock().unwrap() = Reading::of(self.clock.as_ref());
            let hong_kong = FixedOffset::east_opt(8 * 3600).unwrap();
            run_with(&self.db, self.host.as_ref(), Occasion::of(run), self.clock.now().with_timezone(&hong_kong)).await
        }
    }

    impl Mac {
        /// The briefing is turned on in Settings at `now`: 08:30, with voice.
        fn with_the_briefing_turned_on_at(now: &str) -> Mac {
            let db = Arc::new(crate::db::test_database());
            let clock = TestClock::hong_kong(now);
            let host = Arc::new(FakeHost::new(true));
            let saved = write_settings(&db.conn.lock().unwrap(), true, DEFAULT_TIME, true, clock.now()).unwrap();
            let runs = BriefingRuns { db: Arc::clone(&db), clock: Arc::clone(&clock), host: Arc::clone(&host) };
            let engine = Engine::new(Arc::clone(&db), Arc::clone(&clock), TestNetwork::up(), Arc::new(runs));
            engine.register(saved.job_id, JOB_NAME, &saved.schedule, ACTION_TYPE).unwrap();
            Mac { db, clock, host, engine, job: saved.job_id }
        }

        /// The Mac stays awake, the scheduler ticking once a second.
        async fn awake_until(&self, text: &str) {
            while self.clock.now() < at(text) {
                self.clock.pass(1);
                for run in self.engine.tick() {
                    self.engine.execute(run).await;
                }
            }
        }

        /// The briefing's run history, oldest first: "status trigger slot".
        fn history(&self) -> Vec<String> {
            let conn = self.db.conn.lock().unwrap();
            let mut stmt = conn
                .prepare("SELECT status, COALESCE(\"trigger\", '-'), COALESCE(slot, '-') FROM cron_runs WHERE job_id = ?1 ORDER BY id")
                .unwrap();
            let rows = stmt
                .query_map([self.job], |r| Ok(format!("{} {} {}", r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
                .unwrap();
            rows.collect::<Result<_, _>>().unwrap()
        }

        /// What the run for the scheduled time `slot` reported.
        fn report_of(&self, slot: &str) -> String {
            let conn = self.db.conn.lock().unwrap();
            conn.query_row("SELECT result FROM cron_runs WHERE job_id = ?1 AND slot = ?2 AND status = 'completed'", params![self.job, slot], |r| r.get(0))
                .unwrap()
        }
    }

    /// Friday's briefing is shown and spoken, and the lid is closed for the
    /// weekend. On Monday the Mac is opened at 07:00, before the briefing
    /// time. The latest missed briefing is Sunday's: it is closed with a line
    /// in the run history and nothing else. Monday's then comes at 08:30 as
    /// the on-time run, and is spoken.
    #[tokio::test]
    async fn after_days_asleep_the_old_briefing_is_closed_and_todays_comes_on_time_and_is_spoken() {
        let mac = Mac::with_the_briefing_turned_on_at("2026-11-13T08:00:00+08:00");
        mac.awake_until("2026-11-13T08:31:00+08:00").await;
        assert_eq!(mac.history(), ["completed scheduled 2026-11-13T08:30:00+08:00"]);
        assert_eq!(mac.host.spoken.lock().unwrap().len(), 1, "Friday's briefing, on time");

        mac.clock.sleep_until("2026-11-16T07:00:00+08:00");
        mac.awake_until("2026-11-16T07:01:00+08:00").await;
        assert_eq!(
            mac.history(),
            [
                "completed scheduled 2026-11-13T08:30:00+08:00",
                "completed catch_up 2026-11-15T08:30:00+08:00",
                "collapsed - 2026-11-14T08:30:00+08:00",
            ],
            "Sunday's slot is closed; Saturday's had already collapsed into it"
        );
        assert_eq!(mac.report_of("2026-11-15T08:30:00+08:00"), "Not shown: this briefing was for an earlier day");
        assert_eq!(mac.host.notifications.lock().unwrap().len(), 1, "no notification for Sunday's");
        assert_eq!(mac.host.shown.lock().unwrap().last().map(|brief| brief.date.clone()).as_deref(), Some("2026-11-13"), "nothing new on the page");
        assert_eq!(todays_brief(&mac.db, "2026-11-16").unwrap(), None);

        mac.awake_until("2026-11-16T08:31:00+08:00").await;
        assert_eq!(mac.history().last().map(String::as_str), Some("completed scheduled 2026-11-16T08:30:00+08:00"));
        assert_eq!(mac.report_of("2026-11-16T08:30:00+08:00"), "Briefing shown; AI summary added");
        assert_eq!(mac.host.notifications.lock().unwrap().len(), 2);
        assert_eq!(mac.host.spoken.lock().unwrap().len(), 2, "Monday's briefing is spoken");
        assert_eq!(todays_brief(&mac.db, "2026-11-16").unwrap().map(|brief| brief.trigger).as_deref(), Some("scheduled"));
    }

    /// The same weekend, but the Mac is opened on Monday at 10:00, after the
    /// briefing time. Now the latest missed briefing is Monday's own: it is
    /// shown once, without voice.
    #[tokio::test]
    async fn a_briefing_missed_earlier_the_same_day_is_still_shown_once_without_voice() {
        let mac = Mac::with_the_briefing_turned_on_at("2026-11-13T08:00:00+08:00");
        mac.awake_until("2026-11-13T08:31:00+08:00").await;

        mac.clock.sleep_until("2026-11-16T10:00:00+08:00");
        mac.awake_until("2026-11-16T10:05:00+08:00").await;
        assert_eq!(
            mac.history(),
            [
                "completed scheduled 2026-11-13T08:30:00+08:00",
                "completed catch_up 2026-11-16T08:30:00+08:00",
                "collapsed - 2026-11-15T08:30:00+08:00",
            ]
        );
        assert_eq!(mac.report_of("2026-11-16T08:30:00+08:00"), "Briefing shown; AI summary added");
        assert_eq!(mac.host.notifications.lock().unwrap().len(), 2, "shown once");
        assert_eq!(mac.host.spoken.lock().unwrap().len(), 1, "only Friday's was spoken");
        assert_eq!(todays_brief(&mac.db, "2026-11-16").unwrap().map(|brief| brief.trigger).as_deref(), Some("catch_up"));
    }

    /// "Show now" is the user's own request: always shown, never announced or
    /// spoken, and the day's scheduled briefing still comes.
    #[tokio::test]
    async fn a_briefing_asked_for_by_hand_does_not_use_up_the_scheduled_one() {
        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        run_with(&db, &host, on(Trigger::Manual), hk("2026-11-12T07:00:00+08:00")).await.unwrap();
        assert!(host.notifications.lock().unwrap().is_empty());
        assert!(host.spoken.lock().unwrap().is_empty());
        assert_eq!(host.last_shown().trigger, "manual");

        run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
        assert_eq!(host.notifications.lock().unwrap().len(), 1);
        assert_eq!(host.spoken.lock().unwrap().len(), 1);

        // And by hand again afterwards.
        run_with(&db, &host, on(Trigger::Manual), hk("2026-11-12T12:00:00+08:00")).await.unwrap();
        assert_eq!(host.last_shown().trigger, "manual");
    }

    const THREE_SENTENCES: &str = "One meeting at ten. Two things are due today. Nothing is overdue.";

    /// The run starts on time and unlocked, and the lid is closed while the
    /// AI summary is awaited. When the Mac is opened again, an hour and a half
    /// later and somewhere else, nothing is read aloud; and the summary that
    /// died with the sleep is owed, not failed.
    #[tokio::test]
    async fn a_briefing_whose_summary_wait_was_slept_through_is_not_spoken() {
        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        *host.summary.lock().unwrap() = Err("connection lost".to_string());
        *host.while_summarising.lock().unwrap() = Some(Box::new(|host| host.sleep(90 * 60)));

        let report = run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
        assert!(host.spoken.lock().unwrap().is_empty(), "not after a wake");
        assert!(report.contains("went to sleep before the AI summary arrived"), "{report}");
        assert_eq!(host.notifications.lock().unwrap().len(), 1, "it was still shown, on time");
        let brief = host.last_shown();
        assert!(brief.summary_pending && brief.summary_error.is_none(), "owed, not failed");

        // The summary is added in place afterwards, in silence.
        *host.summary.lock().unwrap() = Ok("One meeting today.".to_string());
        assert!(!complete_pending_with(&db, &host, "2026-11-12").await.unwrap());
        assert_eq!(host.last_shown().summary.as_deref(), Some("One meeting today."));
        assert!(host.spoken.lock().unwrap().is_empty());
        assert_eq!(host.notifications.lock().unwrap().len(), 1);
    }

    /// The same sleep, with a summary that did arrive: added in place, and
    /// still not spoken.
    #[tokio::test]
    async fn a_summary_that_arrives_after_a_sleep_is_shown_but_not_spoken() {
        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        *host.while_summarising.lock().unwrap() = Some(Box::new(|host| host.sleep(90 * 60)));
        let report = run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
        assert_eq!(report, "Briefing shown; AI summary added");
        assert_eq!(host.shown.lock().unwrap().len(), 2, "shown, then the summary in place");
        assert!(host.last_shown().summary.is_some());
        assert!(host.spoken.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_screen_locked_while_the_summary_is_awaited_silences_the_briefing() {
        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        *host.while_summarising.lock().unwrap() = Some(Box::new(|host| host.lock_screen()));
        run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
        assert!(host.spoken.lock().unwrap().is_empty(), "the screen is read again before speaking");
        assert_eq!(host.shown.lock().unwrap().len(), 2, "only the voice changes");
        assert_eq!(host.last_shown().summary.as_deref(), Some("You have one meeting and two things due."));
        assert_eq!(host.notifications.lock().unwrap().len(), 1);
    }

    /// Once the speech has started, a sleep or a lock stops the rest of it.
    #[tokio::test]
    async fn a_sleep_or_a_lock_part_way_through_the_speech_stops_the_rest() {
        let events: [(&str, Event); 2] = [
            ("sleep", Box::new(|host: &FakeHost| host.sleep(90 * 60))),
            ("lock", Box::new(|host: &FakeHost| host.lock_screen())),
        ];
        for (what, event) in events {
            let db = crate::db::test_database();
            let host = FakeHost::new(true);
            *host.summary.lock().unwrap() = Ok(THREE_SENTENCES.to_string());
            *host.after_the_first_sentence.lock().unwrap() = Some(event);
            run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
            assert_eq!(*host.spoken.lock().unwrap(), ["One meeting at ten. "], "{what}: the second and third sentences are not spoken");
            assert_eq!(host.last_shown().summary.as_deref(), Some(THREE_SENTENCES), "{what}: the brief on the page is whole");
        }

        // Nothing happens: all three are spoken.
        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        *host.summary.lock().unwrap() = Ok(THREE_SENTENCES.to_string());
        run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
        assert_eq!(*host.spoken.lock().unwrap(), [THREE_SENTENCES]);
    }

    /// A summary slower than the wait: the local text is spoken at the end of
    /// the wait and the summary replaces the brief in place when it comes.
    /// The same second look applies at the end of the wait.
    #[tokio::test]
    async fn a_slow_summary_leaves_the_local_text_to_be_spoken_if_that_is_still_allowed() {
        let slow = SUMMARY_WAIT_BEFORE_SPEAKING * 4;

        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        *host.summary_takes.lock().unwrap() = slow;
        let report = run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
        assert_eq!(report, "Briefing shown; AI summary added");
        assert_eq!(host.spoken.lock().unwrap().len(), 1);
        assert!(host.spoken.lock().unwrap()[0].starts_with("Thursday 12 November"), "the local text, not the summary");
        assert!(host.last_shown().summary.is_some(), "the summary still replaces it in place");

        // The Mac sleeps during the wait.
        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        *host.summary_takes.lock().unwrap() = slow;
        *host.while_summarising.lock().unwrap() = Some(Box::new(|host| host.sleep(90 * 60)));
        run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
        assert!(host.spoken.lock().unwrap().is_empty());
        assert!(host.last_shown().summary.is_some());
    }

    /// The clock is two days ahead by mistake when a briefing is shown, and
    /// is then put right. The briefing shown "on the 14th" must not stand in
    /// for the one on the real 14th.
    #[tokio::test]
    async fn a_briefing_shown_under_a_clock_that_was_ahead_does_not_block_the_real_day() {
        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        run_with(&db, &host, on(Trigger::CatchUp), hk("2026-11-14T10:00:00+08:00")).await.unwrap();
        assert!(todays_brief(&db, "2026-11-14").unwrap().is_some());

        // It is really the 12th. JARVIS notices when the clock is put right,
        // or at its next launch.
        let really = hk("2026-11-12T10:05:00+08:00").to_utc();
        assert!(forget_what_was_shown_ahead_of(&db.conn.lock().unwrap(), really).unwrap());
        assert_eq!(todays_brief(&db, "2026-11-14").unwrap(), None, "not kept to be shown as the 14th's brief");
        assert_eq!(preference(&db.conn.lock().unwrap(), LAST_DATE_KEY).unwrap(), None);
        assert!(!forget_what_was_shown_ahead_of(&db.conn.lock().unwrap(), really).unwrap(), "nothing left to remove");

        // The real 14th, opened later in the day than the wrong briefing was
        // written. Comparing times at this point alone would not tell.
        let report = run_with(&db, &host, on(Trigger::CatchUp), hk("2026-11-14T11:00:00+08:00")).await.unwrap();
        assert_ne!(report, ALREADY_SHOWN);
        assert_eq!(host.notifications.lock().unwrap().len(), 2);
    }

    /// Nobody was watching when the clock was put right, and the real day's
    /// briefing comes round: the run itself drops a record dated later than
    /// now. A record written earlier the same day is honest and still counts.
    #[tokio::test]
    async fn a_run_drops_a_shown_today_record_written_later_than_now() {
        let db = crate::db::test_database();
        let host = FakeHost::new(true);
        run_with(&db, &host, on(Trigger::CatchUp), hk("2026-11-14T10:00:00+08:00")).await.unwrap();

        let report = run_with(&db, &host, on(Trigger::Scheduled), hk("2026-11-14T08:30:01+08:00")).await.unwrap();
        assert_ne!(report, ALREADY_SHOWN, "the record is from 10:00 on a day that has only reached 08:30");
        assert_eq!(host.notifications.lock().unwrap().len(), 2);

        let later = hk("2026-11-14T09:00:00+08:00");
        assert!(!forget_what_was_shown_ahead_of(&db.conn.lock().unwrap(), later.to_utc()).unwrap(), "an honest record stays");
        assert_eq!(run_with(&db, &host, on(Trigger::Scheduled), later).await.unwrap(), ALREADY_SHOWN);
        assert_eq!(host.notifications.lock().unwrap().len(), 2);
    }

    /// The Google account the brief was drawn from is disconnected while its
    /// AI summary is on the way. The answer must not put the brief back.
    #[tokio::test]
    async fn a_summary_that_arrives_after_the_brief_was_removed_does_not_put_it_back() {
        let db = Arc::new(crate::db::test_database());
        let host = FakeHost::new(false);
        run_with(&db, &host, on(Trigger::Scheduled), hk(MORNING)).await.unwrap();
        host.online.store(true, Ordering::SeqCst);
        let drawn = host.shown.lock().unwrap().len();

        let disconnected = Arc::clone(&db);
        *host.while_summarising.lock().unwrap() = Some(Box::new(move |_| {
            let conn = disconnected.conn.lock().unwrap();
            conn.execute("DELETE FROM user_preferences WHERE key IN (?1, ?2)", [TODAY_KEY, LAST_DATE_KEY]).unwrap();
        }));
        assert!(!complete_pending_with(&db, &host, "2026-11-12").await.unwrap(), "nothing is owed for a brief that is gone");
        assert_eq!(todays_brief(&db, "2026-11-12").unwrap(), None);
        assert_eq!(host.shown.lock().unwrap().len(), drawn, "and the window is not told to draw it again");

        assert!(!complete_pending_with(&db, &host, "2026-11-12").await.unwrap());
        assert_eq!(*host.asked_for_summary.lock().unwrap(), 1, "no second AI call for it");
    }

    fn briefing_row(db: &Database) -> (String, String, String) {
        db.conn
            .lock()
            .unwrap()
            .query_row("SELECT schedule, status, baseline_at FROM cron_jobs WHERE action_type = 'daily_briefing'", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .unwrap()
    }

    #[test]
    fn the_briefing_is_off_by_default_at_0830_with_voice_on() {
        let db = crate::db::test_database();
        let settings = read_settings(&db.conn.lock().unwrap()).unwrap();
        assert_eq!(settings, BriefingSettings { enabled: false, time: "08:30".to_string(), voice: true, speech_enabled: true });
        let (schedule, status, _) = briefing_row(&db);
        assert_eq!((schedule.as_str(), status.as_str()), ("0 30 8 * * *", "paused"), "seeded by the migration, paused");
    }

    #[test]
    fn turning_it_on_or_moving_its_time_starts_from_the_next_slot() {
        let db = crate::db::test_database();
        let at = |text: &str| DateTime::parse_from_rfc3339(text).unwrap().with_timezone(&Utc);
        let conn = db.conn.lock().unwrap();
        conn.execute("UPDATE cron_jobs SET baseline_at = '2026-01-01T00:00:00Z' WHERE action_type = 'daily_briefing'", []).unwrap();

        let saved = write_settings(&conn, true, "08:30", true, at("2026-11-12T09:00:00+08:00")).unwrap();
        assert!(saved.active);
        assert_eq!(saved.schedule, "0 30 8 * * *");
        drop(conn);
        assert_eq!(briefing_row(&db), ("0 30 8 * * *".to_string(), "active".to_string(), "2026-11-12T01:00:00Z".to_string()));

        // Moved to 07:00 at 09:30: 07:00 today has passed and must not run now.
        let conn = db.conn.lock().unwrap();
        let saved = write_settings(&conn, true, "07:00", false, at("2026-11-12T09:30:00+08:00")).unwrap();
        assert_eq!(saved.schedule, "0 0 7 * * *");
        let settings = read_settings(&conn).unwrap();
        assert_eq!((settings.enabled, settings.time.as_str(), settings.voice), (true, "07:00", false));
        drop(conn);
        assert_eq!(briefing_row(&db).2, "2026-11-12T01:30:00Z");

        // Saving again with nothing changed leaves the baseline alone.
        let conn = db.conn.lock().unwrap();
        write_settings(&conn, true, "07:00", false, at("2026-11-12T10:00:00+08:00")).unwrap();
        assert!(write_settings(&conn, true, "25:00", false, at("2026-11-12T10:00:00+08:00")).is_err());
        drop(conn);
        assert_eq!(briefing_row(&db).2, "2026-11-12T01:30:00Z");
    }

    /// The job can be deleted from the Automations page like any other;
    /// Settings then puts it back.
    #[test]
    fn a_deleted_briefing_job_is_recreated_from_settings() {
        let db = crate::db::test_database();
        let conn = db.conn.lock().unwrap();
        conn.execute("DELETE FROM cron_jobs WHERE action_type = 'daily_briefing'", []).unwrap();
        assert!(!read_settings(&conn).unwrap().enabled);
        let saved = write_settings(&conn, true, "09:15", true, Utc::now()).unwrap();
        assert!(saved.job_id > 0);
        let settings = read_settings(&conn).unwrap();
        assert_eq!((settings.enabled, settings.time.as_str()), (true, "09:15"));
    }
}
