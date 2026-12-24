use crate::auth::google::GoogleAuth;
use crate::db::Database;
use crate::integrations::{calendar, gmail, notion};
use std::sync::Arc;

/// cron_runs is append-only otherwise: the seeded five-minute jobs add a row on
/// every tick, including ticks that skip immediately, and nothing else prunes
/// them. Keep a bounded history per job. Shared with the engine, which runs it
/// after every run, and with the test below.
pub(super) const CRON_RUNS_RETENTION_QUERY: &str = "DELETE FROM cron_runs WHERE job_id = ?1 AND id NOT IN \
     (SELECT id FROM cron_runs WHERE job_id = ?1 ORDER BY id DESC LIMIT 200)";

/// A cron_runs row still marked 'running' when the process starts cannot be
/// running -- the process that owned it is gone. Nothing else ever resolved
/// those rows, so quitting JARVIS mid-run left a permanently stuck entry in the
/// dashboard; the retention sweep above only evicted it after 200 later runs.
/// The reason goes in `error`, which CronTimeline already renders.
///
/// The status is 'interrupted' rather than 'failed' because the two are not the
/// same event and one of them is user-facing: FAILED_RUNS_ALERT_QUERY below
/// counts recent 'failed' runs and pushes an alert, so resolving these to
/// 'failed' turned an ordinary Cmd+Q during a five-minute sync into
/// "1 cron job(s) failed in the last hour" on the next launch. Nothing the job
/// did failed -- the process went away. `started_at` is deliberately left as it
/// was, so the dashboard still shows when the run began. Shared with the tests
/// below.
const RECONCILE_INTERRUPTED_RUNS_QUERY: &str = "UPDATE cron_runs SET status = 'interrupted', \
     finished_at = datetime('now'), \
     error = 'Interrupted: JARVIS exited while this run was in flight' \
     WHERE status = 'running'";

/// Resolve runs orphaned by an unclean exit. Idempotent, and safe only before
/// the first run of this process has inserted its own 'running' row: the
/// engine calls it when it is built.
pub fn reconcile_interrupted_runs(db: &Arc<Database>) -> Result<usize, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute(RECONCILE_INTERRUPTED_RUNS_QUERY, []).map_err(|e| e.to_string())
}

/// What a Pro-only job records for an account without Pro. The run is a
/// completed skip, never a failure (no failure alert), and the job itself is
/// left as it is: not deleted, not paused. It runs again after an upgrade.
pub const PRO_SKIP: &str = "Skipped: needs JARVIS Pro";

/// The jobs the app seeds itself (migrations V2, V3, V5, V21, V28, V33), by
/// name and action. They keep the free features working in the background:
/// mail and calendar sync, reminders, the briefing.
const BUILT_IN_JOBS: &[(&str, &str)] = &[
    ("Email Sync", "email_sync"),
    ("Calendar Sync", "calendar_sync"),
    ("Deadline Monitor", "deadline_monitor"),
    ("Notion Sync", "notion_sync"),
    ("GitHub Digest", "github_digest"),
    ("Proactive Check", "proactive_check"),
    ("Auto Archive", "auto_archive_emails"),
    ("Mail Workspace Sync", "mail_workspace_sync"),
    ("Daily Briefing", "daily_briefing"),
];

/// The jobs that sync a Pro integration, built in or not.
const PRO_ACTIONS: &[&str] = &["notion_sync", "github_digest"];

/// Whether a job needs Pro: the user's own automations (every row the
/// Automations page created) and the Notion and GitHub syncs. A built-in job
/// is the oldest row with a seeded name and action; a row the user created
/// later with the same name is still the user's.
pub fn needs_pro(conn: &rusqlite::Connection, job_id: i64, action_type: &str) -> Result<bool, String> {
    if PRO_ACTIONS.contains(&action_type) {
        return Ok(true);
    }
    is_users_job(conn, job_id, action_type)
}

/// Whether a job is one the user created (on the Automations page), not a
/// built-in one. A missing row is neither.
pub fn is_users_job(conn: &rusqlite::Connection, job_id: i64, action_type: &str) -> Result<bool, String> {
    use rusqlite::OptionalExtension;
    let row: Option<(String, i64)> = conn
        .query_row(
            "SELECT j.name, (SELECT MIN(k.id) FROM cron_jobs k WHERE k.name = j.name AND k.action_type = j.action_type) FROM cron_jobs j WHERE j.id = ?1",
            [job_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((name, oldest)) = row else { return Ok(false) };
    let built_in = oldest == job_id && BUILT_IN_JOBS.iter().any(|(seeded, action)| *seeded == name && *action == action_type);
    Ok(!built_in)
}

/// What a Notion or GitHub sync records when that integration is not
/// connected: a completed skip, as the sync itself records it, never a failure.
pub const NOTION_NOT_CONNECTED: &str = "Skipped: Notion not connected";
pub const GITHUB_NOT_CONNECTED: &str = "Skipped: GitHub not connected";
/// What a local-only Pro job records when the plan could not be read: a
/// quiet completed skip. It needs no network, so "offline" would be wrong,
/// and a failure would raise the "jobs failed" alert for a server outage.
pub const PLAN_UNKNOWN_SKIP: &str = "Skipped: the JARVIS plan could not be confirmed; this runs again at its next time";

/// The integration a Pro sync needs, when it is not stored on this Mac:
/// the run is skipped quietly before the plan is asked, as the sync itself
/// would skip it. For anyone who never connected Notion or GitHub, a JARVIS
/// server outage then cannot turn these ten-minute jobs into failures.
fn integration_missing(db: &Database, action_type: &str) -> Option<&'static str> {
    match action_type {
        "notion_sync" if !crate::integrations::notion_mcp::stored(db) => Some(NOTION_NOT_CONNECTED),
        "github_digest" if !crate::integrations::github_auth::stored() => Some(GITHUB_NOT_CONNECTED),
        _ => None,
    }
}

/// `Some(PRO_SKIP)` when the job needs Pro and the server said the account
/// does not have it. The plan is asked only for a Pro-only job, so the
/// five-minute mail sync never waits on `/me`. A Notion or GitHub sync whose
/// integration is not connected is skipped quietly first. When a signed-in
/// account's plan could not be read (no answer, no recent confirmation):
/// - a job that needs the network gets `Err(plan::PLAN_UNKNOWN)`. Offline it
///   stays owed; online it is recorded as failed, but the failure alert
///   leaves `PLAN_UNKNOWN` out (`FAILED_RUNS_ALERT_QUERY`), so a JARVIS server
///   outage alone never raises it.
/// - a local-only job is a quiet skip (`PLAN_UNKNOWN_SKIP`), never a failure.
pub async fn pro_skip(db: &Database, job_id: i64, action_type: &str) -> Result<Option<&'static str>, String> {
    let needs = {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        needs_pro(&conn, job_id, action_type)?
    };
    if !needs {
        return Ok(None);
    }
    if let Some(skip) = integration_missing(db, action_type) {
        return Ok(Some(skip));
    }
    let access = match crate::plan::checked_for_job().await {
        Ok(access) => access,
        Err(unknown) => {
            return match crate::scheduler::network::network_class(action_type) {
                crate::scheduler::network::NetworkClass::Required => Err(unknown),
                crate::scheduler::network::NetworkClass::Local => Ok(Some(PLAN_UNKNOWN_SKIP)),
            };
        }
    };
    if access.has_pro() {
        return Ok(None);
    }
    Ok(Some(PRO_SKIP))
}

/// Does the work of one job. Everything around it (the `cron_runs` row, the
/// handled slot, retention, whether the job is still active) belongs to the
/// engine.
pub async fn run_action(db: &Arc<Database>, auth: &Arc<GoogleAuth>, action_type: &str) -> Result<String, String> {
    match action_type {
        job if waits_for_an_encrypted_database(job) => Ok("Skipped: the database is not encrypted".to_string()),
        "email_sync" => run_email_sync(db, auth).await,
        "mail_workspace_sync" => run_mail_workspace_sync(db).await,
        "calendar_sync" => run_calendar_sync(db, auth).await,
        "deadline_monitor" => run_deadline_monitor(db).await,
        "notion_sync" => run_notion_sync(db).await,
        "github_digest" => run_github_digest(db).await,
        "auto_archive_emails" => run_auto_archive(db, auth).await,
        "proactive_check" => run_proactive_check(db).await,
        other => Err(format!("Unknown job type: {}", other)),
    }
}

/// The main account's token, or why the job does nothing. A grant Google
/// refused is a failed run the Cron page shows, not a quiet "skipped".
async fn main_token(auth: &Arc<GoogleAuth>) -> Result<Option<String>, String> {
    match auth.ensure_access_token().await {
        Ok(token) => Ok(Some(token)),
        Err(_) if auth.needs_reconnect() => Err(crate::auth::google::REVOKED.to_string()),
        Err(_) => Ok(None),
    }
}

/// What a Gmail job reports while the user has not turned on Gmail for the
/// Assistant: a completed run, not a failure on every tick.
const GMAIL_NOT_CONNECTED_SKIP: &str = "Skipped: Gmail not connected";

pub(crate) async fn run_email_sync(db: &Arc<Database>, auth: &Arc<GoogleAuth>) -> Result<String, String> {
    let Some(token) = main_token(auth).await? else {
        return Ok("Skipped: not authenticated".to_string());
    };
    if !auth.gmail_granted() {
        return Ok(GMAIL_NOT_CONNECTED_SKIP.to_string());
    }
    crate::mail::additional::remember_main_email(db, &token).await;
    // The detailed form: `save_to_db` reconciles the local mirror against the
    // batch, and a batch missing messages to failed detail fetches must not
    // archive mail that is still in the inbox.
    let (token, summary) = match gmail::fetch_inbox_detailed(&token, 20).await {
        Ok(f) => { let c = f.messages.len(); gmail::save_to_db(db, &f)?; (token, format!("Synced {} emails", c)) }
        Err(ref e) if e == "UNAUTHORIZED" => {
            auth.refresh_access_token().await?;
            let t = auth.get_access_token().ok_or("No token after refresh")?;
            let f = gmail::fetch_inbox_detailed(&t, 20).await?;
            let c = f.messages.len(); gmail::save_to_db(db, &f)?;
            (t, format!("Synced {} emails (refreshed)", c))
        }
        Err(e) => return Err(e),
    };
    // Older mail read elsewhere is outside the newest 20; settle its read
    // state too. Best effort: the sync above already succeeded.
    match gmail::unread_inbox_ids(&token).await {
        Ok(Some(unread)) => { gmail::mark_read_except(db, &unread)?; }
        Ok(None) => {}
        Err(e) => log::warn!("[gmail] unread reconciliation skipped: {}", e),
    }
    Ok(summary)
}

/// Triage runs per background tick, 100 messages each: the same bound as a
/// manual sync in the mail page.
const BACKGROUND_TRIAGE_RUNS: usize = 3;

/// Download new mail for every connected workspace mailbox, then sort it if
/// the user turned AI sorting on. Separate from `email_sync`, which fills the
/// assistant's inbox cache through the main Google connection.
pub(crate) async fn run_mail_workspace_sync(db: &Arc<Database>) -> Result<String, String> {
    let Some(crate::mail::sync::BackgroundSync { saved, gave_up, problems, notes }) = crate::mail::sync::sync_connected(db).await? else {
        return Ok("Skipped: a mail operation is in progress".to_string());
    };
    let mut summary = format!("Saved {} new emails", saved);
    if saved > 0 && crate::commands::mail::triage_ready(db) {
        let language = if crate::ai::tools::read_language_pref(db) == "en" { "en" } else { "zh-HK" };
        let mut sorted = 0;
        for _ in 0..BACKGROUND_TRIAGE_RUNS {
            match crate::commands::mail::triage_untriaged(db, Some(language)).await {
                Ok(run) => {
                    sorted += run.triaged;
                    // A failing message stays untriaged and would be sent
                    // and billed again by the next run; stop here instead.
                    if run.remaining == 0 || run.triaged == 0 || run.failed > 0 {
                        break;
                    }
                }
                Err(error) => {
                    summary.push_str(&format!("; sorting failed: {}", error));
                    break;
                }
            }
        }
        summary.push_str(&format!("; sorted {}", sorted));
    }
    mail_sync_outcome(summary, saved, gave_up, problems, notes)
}

/// What a mail workspace run is recorded as. It fails when a mailbox could
/// not be synced and nothing was saved, and when mail was given up on, which
/// no later run would report. A note (a download Gmail keeps failing, which
/// mail::sync retries for days) does not fail it: the mail that could be read
/// is stored, and there is nothing for the user to fix.
fn mail_sync_outcome(summary: String, saved: usize, gave_up: bool, mut problems: Vec<String>, notes: Vec<String>) -> Result<String, String> {
    let failed = !problems.is_empty() && saved == 0;
    problems.extend(notes);
    if problems.is_empty() {
        Ok(summary)
    } else if failed {
        Err(problems.join(" "))
    } else if gave_up {
        Err(format!("{}; {}", summary, problems.join(" ")))
    } else {
        Ok(format!("{}; {}", summary, problems.join(" ")))
    }
}

/// The main account's calendar, then each additional account's (read-only).
/// One failing does not stop the others.
pub(crate) async fn run_calendar_sync(db: &Arc<Database>, auth: &Arc<GoogleAuth>) -> Result<String, String> {
    let now = chrono::Utc::now();
    let time_min = now.to_rfc3339();
    let time_max = (now + chrono::TimeDelta::days(7)).to_rfc3339();
    let main = sync_main_calendar(db, auth, &time_min, &time_max).await;
    let (others, problems) = crate::mail::additional::sync_calendars(db, &time_min, &time_max).await?;
    calendar_sync_outcome(main, others, problems)
}

/// What a calendar run is recorded as: `others` is the number of events
/// synced from the additional accounts. src/lib/cron-runs.ts puts the lines
/// that name a skipped main account into the interface language.
fn calendar_sync_outcome(main: Result<String, String>, others: usize, problems: Vec<String>) -> Result<String, String> {
    let mut summary = match main {
        Ok(summary) => summary,
        Err(e) if others == 0 && problems.is_empty() => return Err(e),
        Err(e) => format!("Main calendar failed: {}", e),
    };
    if others > 0 {
        summary = match summary.strip_prefix("Skipped: ") {
            Some(reason) => format!("Synced {} events from other accounts; main account skipped: {}", others, reason),
            None => format!("{}; {} from other accounts", summary, others),
        };
    }
    if !problems.is_empty() {
        summary.push_str(&format!("; {}", problems.join(" ")));
    }
    Ok(summary)
}

/// The jobs that save Gmail or Calendar content. They are skipped, not run to
/// fail, while the database is not encrypted (see `db::stored_unencrypted`).
fn waits_for_an_encrypted_database(action_type: &str) -> bool {
    matches!(action_type, "email_sync" | "mail_workspace_sync" | "calendar_sync") && crate::db::stored_unencrypted()
}

/// What the calendar job reports for the main account while it is linked
/// with the Calendar box on Google's page left unticked: a completed run, not
/// Google's refusal as a failed run on every tick.
const CALENDAR_NOT_ALLOWED_SKIP: &str = "Skipped: Calendar not allowed";

async fn sync_main_calendar(db: &Arc<Database>, auth: &Arc<GoogleAuth>, time_min: &str, time_max: &str) -> Result<String, String> {
    use calendar::MAIN_ACCOUNT;
    let Some(token) = main_token(auth).await? else {
        return Ok("Skipped: not authenticated".to_string());
    };
    if !auth.calendar_granted() {
        // Said once per launch: the job stands down every five minutes.
        static NOTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if !NOTED.swap(true, std::sync::atomic::Ordering::Relaxed) {
            log::info!("[calendar] the main Google account is linked without the Calendar permission; its calendar is not synced until Calendar is allowed");
        }
        return Ok(CALENDAR_NOT_ALLOWED_SKIP.to_string());
    }
    // Before the additional calendars sync, so a mailbox on the main account
    // is not read a second time.
    crate::mail::additional::remember_main_email(db, &token).await;
    // The detailed form: `save_to_db` reconciles the local mirror against the
    // window, so it has to know whether the fetch actually reached the end.
    match calendar::fetch_events_detailed(&token, time_min, time_max).await {
        Ok(f) => { let c = f.events.len(); calendar::save_to_db(db, &f, time_min, time_max, MAIN_ACCOUNT)?; Ok(format!("Synced {} events", c)) }
        Err(ref e) if e == "UNAUTHORIZED" => {
            auth.refresh_access_token().await?;
            let t = auth.get_access_token().ok_or("No token after refresh")?;
            let f = calendar::fetch_events_detailed(&t, time_min, time_max).await?;
            let c = f.events.len(); calendar::save_to_db(db, &f, time_min, time_max, MAIN_ACCOUNT)?;
            Ok(format!("Synced {} events (refreshed)", c))
        }
        Err(e) => Err(e),
    }
}

async fn run_notion_sync(db: &Arc<Database>) -> Result<String, String> {
    if !notion::is_configured(db)? { return Ok("已略過：尚未連接 Notion。".into()); }
    notion::sync_connected(db).await
}

async fn run_github_digest(db: &Arc<Database>) -> Result<String, String> {
    // The detailed form: `save_to_db` only reconciles the halves of the fetch
    // that actually succeeded, and the warning is what tells it which.
    let fetched = match crate::integrations::github_auth::sync_connected(db).await {
        Ok(fetched) => fetched,
        // Same as the Google syncs: an integration the user never connected is
        // skipped, not failed. As a failure it tripped the "jobs failed" alert
        // every hour for anyone who does not use GitHub.
        Err(error) if error.starts_with("GitHub 尚未連接") => return Ok(GITHUB_NOT_CONNECTED.to_string()),
        Err(error) => return Err(error),
    };
    let count = fetched.items.len();
    Ok(format!("Synced {} GitHub items", count))
}

/// tasks.deadline is a plain local calendar date ("YYYY-MM-DD", see the
/// create_task tool schema in ai/tools.rs), so only the 'now' side takes the
/// modifier. date('now') on its own is UTC: for a UTC+8 user, between 00:00 and
/// 08:00 local the scheduler called today's tasks neither due nor overdue while
/// assistant::context called them due today, and yesterday's the reverse. Same
/// three definitions as assistant::context and commands::dashboard. Shared with
/// the tests below.
const DEADLINE_WINDOW_QUERY: &str = "SELECT id, title, deadline FROM tasks WHERE status != 'completed' AND deadline IS NOT NULL AND deadline <= date('now', 'localtime', '+3 days') ORDER BY deadline ASC";
pub(super) const OVERDUE_TASKS_QUERY: &str = "SELECT title FROM tasks WHERE status != 'completed' AND deadline IS NOT NULL AND deadline < date('now', 'localtime') ORDER BY deadline ASC, id ASC";
pub(super) const DUE_TODAY_QUERY: &str = "SELECT title FROM tasks WHERE status != 'completed' AND deadline = date('now', 'localtime') ORDER BY id ASC";

async fn run_deadline_monitor(db: &Arc<Database>) -> Result<String, String> {
    let warnings: Vec<(i64, String, String)> = {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare(DEADLINE_WINDOW_QUERY).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    if warnings.is_empty() { return Ok("No upcoming deadlines".to_string()); }
    for (id, _, _) in &warnings {
        log::warn!("Deadline approaching: task id={}", id);
    }
    Ok(format!("{} tasks with deadlines within 3 days", warnings.len()))
}

/// calendar_events.start_time holds Google's raw RFC3339 value
/// ('2026-07-27T14:30:00+08:00'), which is TEXT with a 'T' where
/// datetime('now') has a space. Compared raw, SQLite does a byte compare and
/// 'T' > ' ', so the upper bound can never be satisfied and the reminder never
/// fires. Both sides are wrapped in datetime() so they are parsed instead.
/// Shared with the test below so it cannot drift back to a string compare.
const UPCOMING_MEETING_QUERY: &str = "SELECT summary, description, attendees FROM calendar_events WHERE datetime(start_time) > datetime('now') AND datetime(start_time) <= datetime('now', '+15 minutes') ORDER BY datetime(start_time) ASC LIMIT 1";

/// Every meeting whose 15-minute alert window is open: the window of
/// UPCOMING_MEETING_QUERY without its LIMIT. A check that runs inside a
/// meeting's window has not missed it, whether or not that meeting was the one
/// the alert named.
const MEETINGS_IN_ALERT_WINDOW_QUERY: &str = "SELECT id, start_time FROM calendar_events WHERE datetime(start_time) > datetime('now') AND datetime(start_time) <= datetime('now', '+15 minutes')";

/// Meetings that have started and not ended, from the calendar saved on this
/// Mac. An all-day event (a bare date, 10 characters; see
/// commands::calendar::TODAYS_EVENT_PREDICATE) is not a meeting anyone walks
/// into late, so it is left out.
const MEETINGS_IN_PROGRESS_QUERY: &str = "SELECT id, start_time, summary, end_time FROM calendar_events WHERE length(start_time) > 10 AND datetime(start_time) <= datetime('now') AND datetime(end_time) > datetime('now') ORDER BY datetime(start_time) ASC, id ASC";

/// The meetings a check has already seen, one token per line.
const MEETINGS_SEEN_KEY: &str = "meeting_alerts_seen";

/// A meeting at a particular start time. A meeting that is moved is a new one.
fn meeting_token(id: i64, start_time: &str) -> String {
    format!("{id}@{start_time}")
}

#[derive(Clone, Debug, PartialEq)]
struct MeetingInProgress {
    token: String,
    summary: String,
    end_time: String,
}

/// Which running meetings are owed an "in progress" notice, and the list to
/// remember for the next check.
///
/// A meeting is owed one when no check ran inside its alert window: the Mac
/// was asleep, or JARVIS was closed, from before the window opened until
/// after the meeting began. It gets one notice, on the first check that finds
/// it running. The list holds only meetings that are near or running, so a
/// meeting that has ended drops out of it by itself and is never announced.
fn meetings_to_announce<'a>(
    seen: &std::collections::HashSet<&str>,
    in_alert_window: &[String],
    in_progress: &'a [MeetingInProgress],
) -> (Vec<&'a MeetingInProgress>, Vec<String>) {
    let announce = in_progress.iter().filter(|meeting| !seen.contains(meeting.token.as_str())).collect();
    let remember = in_alert_window.iter().cloned().chain(in_progress.iter().map(|meeting| meeting.token.clone())).collect();
    (announce, remember)
}

fn meeting_in_progress_line<Tz>(zh: bool, meeting: &MeetingInProgress, tz: &Tz) -> String
where
    Tz: chrono::TimeZone,
    Tz::Offset: std::fmt::Display,
{
    let until = chrono::DateTime::parse_from_rfc3339(&meeting.end_time).ok().map(|end| end.with_timezone(tz).format("%H:%M").to_string());
    one_line(&match (zh, until) {
        (true, Some(until)) => format!("會議進行中：{}（至 {}）", meeting.summary, until),
        (true, None) => format!("會議進行中：{}", meeting.summary),
        (false, Some(until)) => format!("Meeting in progress: {} (until {})", meeting.summary, until),
        (false, None) => format!("Meeting in progress: {}", meeting.summary),
    })
}

/// Read the saved calendar, work out which running meetings were never
/// alerted, and remember what this check saw.
fn missed_meetings_in_progress(db: &Database) -> Result<Vec<MeetingInProgress>, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    let seen: String = conn
        .query_row("SELECT value FROM user_preferences WHERE key = ?1", [MEETINGS_SEEN_KEY], |r| r.get(0))
        .unwrap_or_default();
    let in_alert_window: Vec<String> = {
        let mut stmt = conn.prepare(MEETINGS_IN_ALERT_WINDOW_QUERY).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok(meeting_token(r.get(0)?, &r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    let in_progress: Vec<MeetingInProgress> = {
        let mut stmt = conn.prepare(MEETINGS_IN_PROGRESS_QUERY).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                Ok(MeetingInProgress { token: meeting_token(r.get(0)?, &r.get::<_, String>(1)?), summary: r.get(2)?, end_time: r.get(3)? })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    let (announce, remember) = meetings_to_announce(&seen.lines().collect(), &in_alert_window, &in_progress);
    let announce: Vec<MeetingInProgress> = announce.into_iter().cloned().collect();
    // Remembered before anything is shown, like last_alerts: a notice that
    // fails to post is not repeated at every check.
    conn.execute(
        "INSERT INTO user_preferences (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = datetime('now')",
        rusqlite::params![MEETINGS_SEEN_KEY, remember.join("\n")],
    )
    .map_err(|e| e.to_string())?;
    Ok(announce)
}

/// What raises the "cron job(s) failed" alert the user actually sees. Only
/// genuine failures count: a run resolved as 'interrupted' by
/// RECONCILE_INTERRUPTED_RUNS_QUERY means JARVIS was quit mid-run, which is not
/// something to alert anybody about. Shared with the test below.
///
/// "The last hour" has an end as well as a beginning. A run that failed while
/// the Mac's clock was ahead is dated in the future, and with no upper bound it
/// was "in the last hour" at every check until that date came. The minute of
/// slack is for a clock the time server has just nudged back.
///
/// `?1` is `plan::PLAN_UNKNOWN`: a Pro job that could not confirm the plan
/// because the JARVIS server did not answer is left out, so a server outage
/// alone never tells the user their jobs failed.
const FAILED_RUNS_ALERT_QUERY: &str = "SELECT COUNT(*) FROM cron_runs WHERE status = 'failed' \
     AND started_at > datetime('now', '-1 hour') AND started_at <= datetime('now', '+1 minute') \
     AND COALESCE(error, '') != ?1";

/// NotificationBanner renders whatever user_preferences.last_alerts holds, and
/// the check only ever wrote the key. A check that finds nothing has to remove
/// it, otherwise an alert from hours ago stays on screen until the user
/// dismisses it by hand. Shared with the test below.
const CLEAR_ALERTS_QUERY: &str = "DELETE FROM user_preferences WHERE key = 'last_alerts'";

/// Alerts are shown to the user as macOS notifications, so they follow the
/// interface language the frontend stores in user_preferences.ui_locale.
#[derive(Clone, Copy, Debug, PartialEq)]
enum AlertLocale { En, ZhHk }

impl AlertLocale {
    fn from_preference(value: Option<&str>) -> Self {
        if value == Some("zh-HK") { AlertLocale::ZhHk } else { AlertLocale::En }
    }
}

#[derive(Clone, Copy)]
enum TaskAlert { Overdue, DueToday }

/// A notification body is truncated by macOS well before this many names.
const ALERT_TASK_NAMES: usize = 3;

/// last_alerts holds one alert per line, so every alert has to be one line.
fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn task_alert(locale: AlertLocale, kind: TaskAlert, titles: &[String]) -> Option<String> {
    if titles.is_empty() { return None; }
    let shown: Vec<String> = titles.iter().take(ALERT_TASK_NAMES).map(|t| one_line(t)).collect();
    let more = titles.len() - shown.len();
    Some(match locale {
        AlertLocale::En => {
            let label = match kind { TaskAlert::Overdue => "Overdue", TaskAlert::DueToday => "Due today" };
            let extra = if more > 0 { format!(" and {more} more") } else { String::new() };
            format!("{label}: {}{extra}", shown.join(", "))
        }
        AlertLocale::ZhHk => {
            let label = match kind { TaskAlert::Overdue => "已逾期", TaskAlert::DueToday => "今天到期" };
            let extra = if more > 0 { format!(" 及另外 {more} 項") } else { String::new() };
            format!("{label}：{}{extra}", shown.join("、"))
        }
    })
}

/// The alert lines the previous check had not already stored. The check runs
/// every five minutes, so notifying on every line would repeat a reminder
/// until the task is done.
fn alerts_to_notify<'a>(previous: Option<&str>, current: &'a [String]) -> Vec<&'a str> {
    let seen: std::collections::HashSet<&str> = previous.unwrap_or("").lines().collect();
    current.iter().map(String::as_str).filter(|line| !seen.contains(line)).collect()
}

/// The "meeting in progress" lines of the check.
///
/// If they cannot be worked out, the check goes on without them: the failed
/// runs alert and the mail reminders come after this in the check, and the
/// task alerts gathered before it are only sent at its end. An error here
/// used to end the whole check and take all of those with it.
fn meetings_in_progress_lines(db: &Database, zh: bool) -> Vec<String> {
    match missed_meetings_in_progress(db) {
        Ok(meetings) => meetings.iter().map(|meeting| meeting_in_progress_line(zh, meeting, &chrono::Local)).collect(),
        Err(e) => {
            log::warn!("Proactive check: the meeting-in-progress notice was skipped: {}", e);
            Vec::new()
        }
    }
}

async fn run_proactive_check(db: &Arc<Database>) -> Result<String, String> {
    // Each query acquires and releases the lock independently to avoid blocking
    // other jobs and UI commands during the check.
    let mut alerts = Vec::new();

    let (locale, previous): (AlertLocale, Option<String>) = {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let pref = |key: &str| conn
            .query_row("SELECT value FROM user_preferences WHERE key = ?1", [key], |r| r.get::<_, String>(0))
            .ok();
        (AlertLocale::from_preference(pref("ui_locale").as_deref()), pref("last_alerts"))
    };
    let zh = locale == AlertLocale::ZhHk;

    for (query, kind) in [(OVERDUE_TASKS_QUERY, TaskAlert::Overdue), (DUE_TODAY_QUERY, TaskAlert::DueToday)] {
        let titles: Vec<String> = {
            let conn = db.conn.lock().map_err(|e| e.to_string())?;
            let mut stmt = conn.prepare(query).map_err(|e| e.to_string())?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        };
        alerts.extend(task_alert(locale, kind, &titles));
    }

    let upcoming_meeting: Option<(String, Option<String>, Option<String>)> = {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            UPCOMING_MEETING_QUERY,
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        ).ok()
    };
    if let Some((summary, description, attendees)) = upcoming_meeting {
        let mut prep = if zh { format!("15 分鐘後會議：{}", summary) } else { format!("Meeting in 15 min: {}", summary) };
        if let Some(desc) = description { if !desc.is_empty() { prep.push_str(&format!(" -- {}", desc)); } }
        if let Some(att) = attendees {
            if !att.is_empty() { prep.push_str(&if zh { format!(" [參與者：{}]", att) } else { format!(" [with: {}]", att) }); }
        }
        let related_tasks: Vec<String> = {
            let conn = db.conn.lock().map_err(|e| e.to_string())?;
            let mut stmt = conn.prepare(
                "SELECT title FROM tasks WHERE status != 'completed' AND (title LIKE ?1 OR description LIKE ?1) LIMIT 3"
            ).map_err(|e| e.to_string())?;
            let pattern = format!("%{}%", summary.split_whitespace().next().unwrap_or(&summary));
            let rows = stmt.query_map(rusqlite::params![pattern], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?
        };
        if !related_tasks.is_empty() {
            let label = if zh { "相關工作：" } else { "Related tasks: " };
            prep.push_str(&format!(" | {}{}", label, related_tasks.join(", ")));
        }
        alerts.push(one_line(&prep));
    }

    // A meeting whose alert window passed with nobody checking (the Mac was
    // asleep, or JARVIS was closed) gets one notice while it is still going
    // on. Nothing for a meeting that has already ended.
    alerts.extend(meetings_in_progress_lines(db, zh));

    let failed: i64 = {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(FAILED_RUNS_ALERT_QUERY, [crate::plan::PLAN_UNKNOWN], |r| r.get(0)).unwrap_or(0)
    };
    if failed > 0 {
        // No count in the line: the digest re-notifies whenever a line
        // changes, so "2 failed", "4 failed"... chimed every 5 minutes while
        // the Mac was offline.
        alerts.push(if zh { "過去一小時有排程執行失敗，請查看「自動排程」".to_string() } else { "Scheduled jobs failed in the last hour; see Automations".to_string() });
    }

    // Email follow-ups the user asked to be reminded about. Each fires once,
    // at its own time, independent of the digest lines above.
    let now_local = chrono::Local::now().format("%Y-%m-%dT%H:%M").to_string();
    for item in crate::mail::store::due_reminders(db, &now_local).unwrap_or_default() {
        let when = match (item.due_date.as_deref(), item.due_time.as_deref()) {
            (Some(date), Some(time)) => format!("{date} {time}"),
            (Some(date), None) => date.to_string(),
            _ => String::new(),
        };
        let body = match (zh, when.is_empty()) {
            (true, false) => format!("{}（{}）", item.title, when),
            (false, false) => format!("{} ({})", item.title, when),
            _ => item.title.clone(),
        };
        // Marked first, like last_alerts: a failed post is not retried forever.
        if crate::mail::store::mark_reminded(db, item.id).is_ok() {
            let title = if zh { "JARVIS 電郵提醒" } else { "JARVIS reminder" };
            if let Err(e) = crate::system::control::send_notification(title, &one_line(&body), true).await {
                log::warn!("Mail reminder could not post a notification: {}", crate::diagnostics::error_kind(&e));
            }
        }
    }

    if alerts.is_empty() {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(CLEAR_ALERTS_QUERY, []).map_err(|e| e.to_string())?;
        Ok("No alerts".to_string())
    } else {
        let alert_text = alerts.join("\n");
        {
            let conn = db.conn.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO user_preferences (key, value, updated_at) VALUES ('last_alerts', ?1, datetime('now'))
                 ON CONFLICT(key) DO UPDATE SET value = ?1, updated_at = datetime('now')",
                rusqlite::params![alert_text],
            ).map_err(|e| e.to_string())?;
        }
        // Stored first, so a notification that fails is not retried every tick.
        for line in alerts_to_notify(previous.as_deref(), &alerts) {
            if let Err(e) = crate::system::control::send_notification("JARVIS", line, true).await {
                log::warn!("Proactive check could not post a notification: {}", crate::diagnostics::error_kind(&e));
            }
        }
        Ok(format!("Alerts: {}", alerts.join("; ")))
    }
}

/// Rows already archived must not be selected again -- fetch_inbox only ever
/// returns INBOX messages, so the local `labels` value of an archived message is
/// frozen with INBOX in it forever and cannot narrow the set on its own.
/// Built here so the test below exercises the predicate the job actually runs.
fn auto_archive_select_sql(sender_count: usize) -> String {
    let placeholders: Vec<String> = (1..=sender_count).map(|i| format!("?{}", i)).collect();
    format!(
        "SELECT gmail_id FROM emails WHERE sender IN ({}) AND labels LIKE '%INBOX%' AND is_archived = 0",
        placeholders.join(",")
    )
}

/// Refresh the Google token and retry one archive call, mirroring the
/// refresh-and-retry arm run_email_sync and run_calendar_sync already have.
/// `gmail::archive_message` returns the "UNAUTHORIZED" sentinel on a 401 and
/// the archive loop consumed nothing, so a revoked grant was reported as a
/// completed run that archived zero mail. Returns the refreshed token.
async fn refresh_and_archive(auth: &Arc<GoogleAuth>, gmail_id: &str) -> Result<String, String> {
    auth.refresh_access_token().await?;
    let token = auth.get_access_token().ok_or("No token after refresh")?;
    gmail::archive_message(&token, gmail_id).await?;
    Ok(token)
}

async fn run_auto_archive(db: &Arc<Database>, auth: &Arc<GoogleAuth>) -> Result<String, String> {
    let Some(mut token) = main_token(auth).await? else {
        return Ok("Skipped: not authenticated".to_string());
    };
    if !auth.gmail_granted() {
        return Ok(GMAIL_NOT_CONNECTED_SKIP.to_string());
    }

    // Get active rules (senders to auto-archive)
    let active_senders: Vec<String> = {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare("SELECT sender FROM email_rules WHERE rule_status = 'active'")
            .map_err(|e| e.to_string())?;
        let result = stmt.query_map([], |row| row.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        result
    };

    if active_senders.is_empty() {
        return Ok("No active archive rules".to_string());
    }

    // Find unarchived emails from those senders
    let to_archive: Vec<String> = {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let sql = auto_archive_select_sql(active_senders.len());
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let params: Vec<&dyn rusqlite::types::ToSql> = active_senders.iter().map(|s| s as &dyn rusqlite::types::ToSql).collect();
        let result = stmt.query_map(params.as_slice(), |row| row.get(0))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        result
    };

    let mut archived: Vec<&str> = Vec::new();
    let mut refreshed = false;
    // A 401 that survives one refresh means the grant is gone, not the token.
    // Recorded rather than returned immediately so the messages already
    // archived at Gmail are still mirrored locally below.
    let mut auth_error: Option<String> = None;
    for gmail_id in &to_archive {
        // Bound to a local so the borrow of `token` ends before an arm can
        // replace it with a refreshed one.
        let outcome = gmail::archive_message(&token, gmail_id).await;
        match outcome {
            Ok(_) => archived.push(gmail_id.as_str()),
            Err(ref e) if e == "UNAUTHORIZED" && !refreshed => {
                refreshed = true;
                match refresh_and_archive(auth, gmail_id).await {
                    Ok(t) => { token = t; archived.push(gmail_id.as_str()); }
                    Err(e) => { auth_error = Some(e); break; }
                }
            }
            Err(ref e) if e == "UNAUTHORIZED" => { auth_error = Some(e.clone()); break; }
            Err(e) => log::warn!("Failed to auto-archive {}: {}", gmail_id, e),
        }
    }

    // Mirror the archive locally, the way commands::email::archive_email does
    // for the manual path. Without this the rows stay visible in the app and
    // the next tick re-sends the same messages to Gmail. One transaction after
    // the loop rather than one statement per message.
    if !archived.is_empty() {
        let mut conn = db.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        {
            let mut stmt = tx.prepare("UPDATE emails SET is_archived = 1 WHERE gmail_id = ?1").map_err(|e| e.to_string())?;
            for gmail_id in &archived {
                stmt.execute(rusqlite::params![gmail_id]).map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
    }

    if let Some(e) = auth_error {
        return Err(e);
    }

    Ok(format!("Auto-archived {} emails from {} rules", archived.len(), active_senders.len()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use crate::plan::{tests::set as plan, Access};

    fn job_id(db: &Database, action: &str) -> i64 {
        db.conn.lock().unwrap().query_row("SELECT MIN(id) FROM cron_jobs WHERE action_type = ?1", [action], |r| r.get(0)).unwrap()
    }

    fn user_job(db: &Database, name: &str, action: &str) -> i64 {
        let conn = db.conn.lock().unwrap();
        conn.execute("INSERT INTO cron_jobs (name, schedule, action_type, status) VALUES (?1, '0 0 9 * * *', ?2, 'active')", [name, action]).unwrap();
        conn.last_insert_rowid()
    }

    /// The built-in jobs keep the free features running; the user's own
    /// automations and the Notion and GitHub syncs are Pro.
    #[test]
    fn the_users_automations_and_the_pro_syncs_need_pro_and_built_in_jobs_do_not() {
        let db = crate::db::test_database();
        let conn_free = |id: i64, action: &str| needs_pro(&db.conn.lock().unwrap(), id, action).unwrap();
        for action in ["email_sync", "calendar_sync", "deadline_monitor", "proactive_check", "auto_archive_emails", "mail_workspace_sync", "daily_briefing"] {
            assert!(!conn_free(job_id(&db, action), action), "built-in {action}");
        }
        for action in ["notion_sync", "github_digest"] {
            assert!(conn_free(job_id(&db, action), action), "{action} syncs a Pro integration");
        }
        // Created on the Automations page: Pro whatever it runs, even under a seeded name.
        let friday = user_job(&db, "Friday mail", "email_sync");
        let copy = user_job(&db, "Email Sync", "email_sync");
        assert!(conn_free(friday, "email_sync") && conn_free(copy, "email_sync"));
        assert!(!conn_free(i64::MAX, "email_sync"), "a row that is gone runs nothing");
    }

    /// The scheduler skips a Pro job for a free account as a completed run,
    /// and leaves the job as it was: not deleted, not paused.
    #[tokio::test]
    async fn without_pro_the_scheduler_skips_automations_and_keeps_them() {
        let db = crate::db::test_database();
        let mine = user_job(&db, "Weekday calendar", "calendar_sync");
        let notion = job_id(&db, "notion_sync");
        let mail = job_id(&db, "email_sync");
        notion_method(&db, "mcp");

        let _free = plan(Access::Free);
        assert_eq!(pro_skip(&db, mine, "calendar_sync").await, Ok(Some(PRO_SKIP)));
        assert_eq!(pro_skip(&db, notion, "notion_sync").await, Ok(Some(PRO_SKIP)));
        assert_eq!(pro_skip(&db, mail, "email_sync").await, Ok(None), "free mail sync still runs");
        let (count, status): (i64, String) = db.conn.lock().unwrap()
            .query_row("SELECT COUNT(*), MIN(status) FROM cron_jobs WHERE id IN (?1, ?2)", [mine, notion], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((count, status.as_str()), (2, "active"), "kept, and still active for when the account upgrades");

        for access in [Access::Pro, Access::Open] {
            let _paid = plan(access);
            assert_eq!(pro_skip(&db, mine, "calendar_sync").await, Ok(None), "{access:?}");
            assert_eq!(pro_skip(&db, notion, "notion_sync").await, Ok(None), "{access:?}");
        }
    }

    fn notion_method(db: &Database, method: &str) {
        db.conn.lock().unwrap().execute(
            "INSERT INTO user_preferences (key, value) VALUES ('notion_connection_method', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1",
            [method],
        ).unwrap();
    }

    /// A failed run as the engine records it, for the alert query.
    fn failed_run(db: &Database, job: i64, error: &str) {
        db.conn.lock().unwrap().execute(
            "INSERT INTO cron_runs (job_id, status, started_at, finished_at, error) VALUES (?1, 'failed', datetime('now', '-1 minute'), datetime('now'), ?2)",
            rusqlite::params![job, error],
        ).unwrap();
    }

    fn alerted(db: &Database) -> i64 {
        db.conn.lock().unwrap().query_row(FAILED_RUNS_ALERT_QUERY, [crate::plan::PLAN_UNKNOWN], |r| r.get(0)).unwrap()
    }

    /// A free user, signed in, Mac online, the JARVIS server down, Notion
    /// never connected: the ten-minute Notion Sync is a quiet completed skip,
    /// decided before the plan is asked, and nothing counts toward the alert.
    #[tokio::test]
    async fn an_unconnected_notion_sync_is_skipped_quietly_before_the_plan_is_asked() {
        let db = crate::db::test_database();
        let notion = job_id(&db, "notion_sync");
        notion_method(&db, "disconnected");
        let _offline = crate::plan::tests::unreachable();
        assert_eq!(pro_skip(&db, notion, "notion_sync").await, Ok(Some(NOTION_NOT_CONNECTED)));
        {
            let _free = plan(Access::Free);
            assert_eq!(pro_skip(&db, notion, "notion_sync").await, Ok(Some(NOTION_NOT_CONNECTED)));
        }
        assert_eq!(alerted(&db), 0);
        // Connected, the plan is asked again: unknown on a network job is an error.
        notion_method(&db, "mcp");
        assert_eq!(pro_skip(&db, notion, "notion_sync").await, Err(crate::plan::PLAN_UNKNOWN.to_string()));
    }

    /// Signed in, `/me` not reached and no paid plan confirmed in the grace:
    /// the plan is unknown, not free. A job that needs the network fails
    /// (offline, its slot stays owed), but the failure alert leaves it out.
    /// Free jobs are not affected.
    #[tokio::test]
    async fn an_unknown_plan_fails_a_network_automation_without_an_alert() {
        let db = crate::db::test_database();
        let mine = user_job(&db, "Weekday calendar", "calendar_sync");
        let mail = job_id(&db, "email_sync");
        let _offline = crate::plan::tests::unreachable();
        assert_eq!(pro_skip(&db, mine, "calendar_sync").await, Err(crate::plan::PLAN_UNKNOWN.to_string()));
        assert_eq!(pro_skip(&db, mail, "email_sync").await, Ok(None), "the plan is not asked for a free job");

        failed_run(&db, mine, crate::plan::PLAN_UNKNOWN);
        assert_eq!(alerted(&db), 0, "a JARVIS server outage alone raises no alert");
        failed_run(&db, mine, "Calendar API error: 500");
        assert_eq!(alerted(&db), 1, "a real failure still does");
    }

    /// A local-only automation (it reads what is on this Mac) with an unknown
    /// plan is a quiet skip, never a failure.
    #[tokio::test]
    async fn an_unknown_plan_skips_a_local_automation_quietly() {
        let db = crate::db::test_database();
        let mine = user_job(&db, "Morning deadlines", "deadline_monitor");
        let _offline = crate::plan::tests::unreachable();
        assert_eq!(pro_skip(&db, mine, "deadline_monitor").await, Ok(Some(PLAN_UNKNOWN_SKIP)));
    }

    /// The app's runner asks before any job's work, the briefing's included.
    #[test]
    fn the_app_runner_asks_the_plan_first() {
        let code = include_str!("mod.rs");
        let body = code.split_once("async fn run(&self, run: &Run)").unwrap().1;
        let gate = body.find("jobs::pro_skip(").unwrap();
        assert!(gate < body.find("self.briefing.run(").unwrap() && gate < body.find("jobs::run_action(").unwrap());
    }

    /// A Calendar-only grant is the normal state now that Gmail is opt-in.
    /// The Gmail jobs skip it as a completed run: no Gmail call, no failed run
    /// on the Cron page every five minutes, no consent prompt.
    #[tokio::test]
    async fn gmail_jobs_skip_quietly_without_the_gmail_grant() {
        let db = Arc::new(crate::db::test_database());
        let calendar_only = Arc::new(GoogleAuth::signed_in_for_tests(&["https://www.googleapis.com/auth/calendar.events"]));
        assert_eq!(run_email_sync(&db, &calendar_only).await, Ok(GMAIL_NOT_CONNECTED_SKIP.to_string()));
        assert_eq!(run_auto_archive(&db, &calendar_only).await, Ok(GMAIL_NOT_CONNECTED_SKIP.to_string()));
    }

    /// Google's consent screen lists Calendar as a box that starts unticked,
    /// so an account linked with only its name and address is a supported
    /// state. The calendar job skips it as a completed run: no Calendar call
    /// for Google to refuse, and no failed run every five minutes.
    #[tokio::test]
    async fn the_calendar_job_skips_quietly_without_the_calendar_grant() {
        let db = Arc::new(crate::db::test_database());
        let no_calendar = Arc::new(GoogleAuth::signed_in_for_tests(&[
            "https://www.googleapis.com/auth/userinfo.profile",
            "https://www.googleapis.com/auth/userinfo.email",
        ]));
        let skipped = sync_main_calendar(&db, &no_calendar, "2026-12-24T00:00:00Z", "2026-12-31T00:00:00Z").await;
        assert_eq!(skipped, Ok(CALENDAR_NOT_ALLOWED_SKIP.to_string()));
    }

    /// A notification's text is private (a follow-up's title, a meeting, the
    /// briefing) and is part of the command that posts it, so what that
    /// command prints when it fails is not written to the log file.
    #[test]
    fn a_notification_that_could_not_be_posted_logs_only_the_kind_of_error() {
        for (file, source, posts) in [("jobs.rs", include_str!("jobs.rs"), 2), ("scheduled_briefing.rs", include_str!("scheduled_briefing.rs"), 1)] {
            let shipped = source.split("\nmod tests {").next().unwrap();
            let lines: Vec<&str> = shipped.lines().filter(|line| line.contains("could not post a notification")).collect();
            assert_eq!(lines.len(), posts, "{file}");
            for line in lines {
                assert!(line.contains("crate::diagnostics::error_kind(&e)"), "{file}: {line}");
            }
        }
    }

    /// The bug: with the main account skipped and three events synced from
    /// another account, the record began with "Skipped". What was synced comes
    /// first. The lines are the ones tests/cron-runs.test.ts translates.
    #[test]
    fn a_calendar_run_that_synced_other_accounts_does_not_read_as_skipped() {
        let skipped = || Ok(CALENDAR_NOT_ALLOWED_SKIP.to_string());
        let problem = || vec!["work@example.com: offline".to_string()];
        let synced = "Synced 3 events from other accounts; main account skipped: Calendar not allowed";
        assert_eq!(calendar_sync_outcome(skipped(), 3, Vec::new()), Ok(synced.to_string()));
        assert_eq!(calendar_sync_outcome(skipped(), 3, problem()), Ok(format!("{synced}; work@example.com: offline")));
        assert_eq!(calendar_sync_outcome(Ok("Skipped: not authenticated".to_string()), 3, Vec::new()), Ok("Synced 3 events from other accounts; main account skipped: not authenticated".to_string()));
        // Nothing was synced: skipped is what the run was.
        assert_eq!(calendar_sync_outcome(skipped(), 0, Vec::new()), skipped());
        assert_eq!(calendar_sync_outcome(skipped(), 0, problem()), Ok("Skipped: Calendar not allowed; work@example.com: offline".to_string()));
        // The other records are as they were.
        assert_eq!(calendar_sync_outcome(Ok("Synced 5 events".into()), 3, Vec::new()), Ok("Synced 5 events; 3 from other accounts".to_string()));
        assert_eq!(calendar_sync_outcome(Err("offline".into()), 0, Vec::new()), Err("offline".to_string()));
        assert_eq!(calendar_sync_outcome(Err("offline".into()), 3, Vec::new()), Ok("Main calendar failed: offline; 3 from other accounts".to_string()));
    }

    /// The bug: one message that Gmail keeps failing to return made every
    /// run a failed run, with its banner, for the eight days the download is
    /// retried, although the mailbox was otherwise in sync and there was
    /// nothing for the user to fix. Such a run completes and says so; a
    /// mailbox that could not be synced at all still fails the run.
    #[test]
    fn a_download_still_being_retried_does_not_fail_the_mail_run() {
        let summary = || "Saved 0 new emails".to_string();
        let retrying = || vec!["a@example.com: 1 message(s) could not be downloaded".to_string()];
        let unreachable = || vec!["b@example.com: Gmail could not be reached".to_string()];
        assert_eq!(mail_sync_outcome(summary(), 0, false, Vec::new(), Vec::new()), Ok(summary()));
        assert_eq!(mail_sync_outcome(summary(), 0, false, Vec::new(), retrying()), Ok(format!("{}; {}", summary(), retrying()[0])));
        assert_eq!(mail_sync_outcome(summary(), 0, false, unreachable(), retrying()), Err(format!("{} {}", unreachable()[0], retrying()[0])));
        assert_eq!(mail_sync_outcome("Saved 3 new emails".into(), 3, false, unreachable(), Vec::new()), Ok(format!("Saved 3 new emails; {}", unreachable()[0])));
    }

    /// Mail given up on is skipped from then on, so the run that gives up is
    /// the only one that can say so. It fails also when it saved other mail:
    /// the first run after a week away gives up and saves the week's mail.
    #[test]
    fn a_mail_run_that_gave_up_on_mail_fails_whatever_else_it_saved() {
        let skipped = || vec!["a@example.com: 1 message(s) were skipped".to_string()];
        assert_eq!(mail_sync_outcome("Saved 0 new emails".into(), 0, true, skipped(), Vec::new()), Err(skipped()[0].clone()));
        assert_eq!(mail_sync_outcome("Saved 3 new emails".into(), 3, true, skipped(), Vec::new()), Err(format!("Saved 3 new emails; {}", skipped()[0])));
    }

    /// While the database is not encrypted the jobs that save Gmail or
    /// Calendar content are skipped, not failed every few minutes.
    #[test]
    fn google_sync_jobs_wait_while_the_database_is_stored_unencrypted() {
        let waits = |job: &str| crate::db::TEST_STORED_UNENCRYPTED.sync_scope(true, || waits_for_an_encrypted_database(job));
        assert!(waits("email_sync") && waits("mail_workspace_sync") && waits("calendar_sync"));
        assert!(!waits("deadline_monitor") && !waits("notion_sync"));
        assert!(!waits_for_an_encrypted_database("calendar_sync"));
    }

    /// The reminder window must compare instants, not raw text. Before the fix
    /// the upper bound was unsatisfiable for every timed event, so the
    /// "Meeting in 15 min" alert never fired.
    #[test]
    fn meeting_reminder_window_matches_rfc3339_events() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE calendar_events (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 google_id TEXT UNIQUE NOT NULL,
                 summary TEXT NOT NULL,
                 description TEXT,
                 location TEXT,
                 start_time TEXT NOT NULL,
                 end_time TEXT NOT NULL,
                 attendees TEXT,
                 status TEXT DEFAULT 'confirmed');
             INSERT INTO calendar_events (google_id, summary, start_time, end_time)
                 VALUES ('soon', 'Mentor sync', '2026-07-27T14:40:00+08:00', '2026-07-27T15:00:00+08:00'),
                        ('past', 'Standup', '2026-07-27T09:00:00+08:00', '2026-07-27T09:30:00+08:00');",
        )
        .unwrap();

        // Pin the clock to 2026-07-27 06:30:00 UTC (14:30 in HK) so the
        // assertions do not depend on when the test runs.
        let pinned = UPCOMING_MEETING_QUERY.replace("'now'", "'2026-07-27 06:30:00'");
        let found: Option<String> = conn.query_row(&pinned, [], |r| r.get(0)).ok();
        assert_eq!(found.as_deref(), Some("Mentor sync"), "a meeting 10 minutes out must be found");

        // The pre-fix predicate compared the stored TEXT directly, where
        // 'T' > ' ', so no timed event could ever satisfy the upper bound.
        let old = "SELECT summary FROM calendar_events \
                   WHERE start_time > datetime('2026-07-27 06:30:00') \
                   AND start_time <= datetime('2026-07-27 06:30:00', '+15 minutes') \
                   ORDER BY start_time ASC LIMIT 1";
        let old_found: Option<String> = conn.query_row(old, [], |r| r.get(0)).ok();
        assert_eq!(old_found, None, "the raw TEXT comparison never matched a timed event");
    }

    /// A message already archived must not be re-selected, otherwise every tick
    /// re-sends the same ids to Gmail and the rule looks inert.
    #[test]
    fn auto_archive_skips_rows_already_archived() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE emails (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 gmail_id TEXT UNIQUE NOT NULL,
                 sender TEXT NOT NULL,
                 labels TEXT,
                 received_at TEXT NOT NULL,
                 is_archived INTEGER NOT NULL DEFAULT 0);
             INSERT INTO emails (gmail_id, sender, labels, received_at, is_archived)
                 VALUES ('new', 'news@example.com', 'INBOX,UNREAD', '2026-07-27', 0),
                        ('done', 'news@example.com', 'INBOX,UNREAD', '2026-07-26', 1);",
        )
        .unwrap();

        let sql = auto_archive_select_sql(1);
        let mut stmt = conn.prepare(&sql).unwrap();
        let ids: Vec<String> = stmt
            .query_map(rusqlite::params!["news@example.com"], |r| r.get::<_, String>(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();

        assert_eq!(ids, vec!["new".to_string()], "already-archived mail must not be sent to Gmail again");
    }

    fn meeting(id: i64, start: &str, end: &str) -> MeetingInProgress {
        MeetingInProgress { token: meeting_token(id, start), summary: "Mentor sync".to_string(), end_time: end.to_string() }
    }

    /// Woken at 10:05 with a 10:00-11:00 meeting nobody was alerted about: one
    /// notice, on that check and no later one.
    #[test]
    fn a_meeting_whose_alert_window_was_slept_through_is_announced_once() {
        let running = [meeting(7, "2026-11-12T10:00:00+08:00", "2026-11-12T11:00:00+08:00")];
        let (announce, remember) = meetings_to_announce(&Default::default(), &[], &running);
        assert_eq!(announce, [&running[0]]);
        assert_eq!(remember, ["7@2026-11-12T10:00:00+08:00"]);

        let seen = remember.iter().map(String::as_str).collect();
        let (announce, remember) = meetings_to_announce(&seen, &[], &running);
        assert!(announce.is_empty(), "the next check, five minutes later");
        assert_eq!(remember.len(), 1);

        // The meeting has ended: it is in neither list, and is forgotten.
        let (announce, remember) = meetings_to_announce(&seen, &[], &[]);
        assert!(announce.is_empty() && remember.is_empty());
    }

    /// Awake through the alert window: the ordinary "in 15 minutes" alert
    /// covered it, so nothing more is said when the meeting starts.
    #[test]
    fn a_meeting_that_was_alerted_on_time_gets_no_second_notice() {
        let start = "2026-11-12T10:00:00+08:00";
        let (announce, remember) = meetings_to_announce(&Default::default(), &[meeting_token(7, start)], &[]);
        assert!(announce.is_empty());

        let seen = remember.iter().map(String::as_str).collect();
        let running = [meeting(7, start, "2026-11-12T11:00:00+08:00")];
        let (announce, _) = meetings_to_announce(&seen, &[], &running);
        assert!(announce.is_empty());

        // Moved to a new time, it is a new meeting.
        let moved = [meeting(7, "2026-11-12T10:30:00+08:00", "2026-11-12T11:30:00+08:00")];
        let (announce, _) = meetings_to_announce(&seen, &[], &moved);
        assert_eq!(announce.len(), 1);
    }

    #[test]
    fn the_in_progress_notice_names_the_meeting_and_when_it_ends() {
        let hkt = chrono::FixedOffset::east_opt(8 * 3600).unwrap();
        let running = meeting(7, "2026-11-12T02:00:00Z", "2026-11-12T03:00:00Z");
        assert_eq!(meeting_in_progress_line(false, &running, &hkt), "Meeting in progress: Mentor sync (until 11:00)");
        assert_eq!(meeting_in_progress_line(true, &running, &hkt), "會議進行中：Mentor sync（至 11:00）");
        let odd = MeetingInProgress { end_time: "soon".to_string(), ..running };
        assert_eq!(meeting_in_progress_line(false, &odd, &hkt), "Meeting in progress: Mentor sync");
    }

    /// The whole path against the saved calendar: only a meeting that is
    /// running now is found, and it is announced once.
    #[test]
    fn only_a_running_meeting_is_announced_from_the_saved_calendar() {
        let db = crate::db::test_database();
        let add = |google_id: &str, summary: &str, start_minutes: i64, end_minutes: i64| {
            let at = |minutes: i64| (chrono::Utc::now() + chrono::TimeDelta::minutes(minutes)).to_rfc3339();
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "INSERT INTO calendar_events (google_id, summary, start_time, end_time) VALUES (?1, ?2, ?3, ?4)",
                    rusqlite::params![google_id, summary, at(start_minutes), at(end_minutes)],
                )
                .unwrap();
        };
        add("ended", "Ended already", -90, -30);
        add("running", "Mentor sync", -5, 55);
        add("soon", "Starts in ten minutes", 10, 40);
        add("later", "This afternoon", 180, 240);
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO calendar_events (google_id, summary, start_time, end_time) VALUES ('allday', 'Company day', date('now'), date('now', '+1 day'))",
                [],
            )
            .unwrap();

        let announced = missed_meetings_in_progress(&db).unwrap();
        assert_eq!(announced.iter().map(|m| m.summary.as_str()).collect::<Vec<_>>(), ["Mentor sync"]);
        assert!(missed_meetings_in_progress(&db).unwrap().is_empty(), "once only");

        let seen: String = db
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT value FROM user_preferences WHERE key = 'meeting_alerts_seen'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(seen.lines().count(), 2, "the running meeting and the one whose alert window is open: {seen}");
    }

    /// A calendar the notice cannot read costs the check its meeting lines
    /// and nothing else: the task alerts, the failed-runs alert and the mail
    /// reminders of the same check still go out.
    #[test]
    fn a_meeting_notice_that_cannot_be_worked_out_is_left_out_of_the_check() {
        let db = crate::db::test_database();
        let at = |minutes: i64| (chrono::Utc::now() + chrono::TimeDelta::minutes(minutes)).to_rfc3339();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO calendar_events (google_id, summary, start_time, end_time) VALUES ('running', 'Mentor sync', ?1, ?2)",
                rusqlite::params![at(-5), at(55)],
            )
            .unwrap();
        let lines = meetings_in_progress_lines(&db, false);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].starts_with("Meeting in progress: Mentor sync"), "{}", lines[0]);

        db.conn.lock().unwrap().execute_batch("DROP TABLE calendar_events").unwrap();
        assert!(missed_meetings_in_progress(&db).is_err(), "the notice itself cannot be worked out");
        assert!(meetings_in_progress_lines(&db, false).is_empty(), "left out, and the check goes on");
    }

    fn cron_runs_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE cron_runs (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 job_id INTEGER NOT NULL,
                 started_at TEXT NOT NULL DEFAULT (datetime('now')),
                 finished_at TEXT,
                 status TEXT NOT NULL DEFAULT 'running',
                 result TEXT,
                 error TEXT);",
        )
        .unwrap();
        conn
    }

    fn tasks_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE tasks (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 title TEXT NOT NULL,
                 description TEXT,
                 deadline TEXT,
                 priority INTEGER DEFAULT 2,
                 status TEXT DEFAULT 'pending');
             INSERT INTO tasks (title, deadline, status) VALUES
                 ('File HKSTP milestone', '2026-07-27', 'pending'),
                 ('Call mentor', '2026-07-27', 'pending'),
                 ('Yesterday invoice', '2026-07-26', 'pending'),
                 ('Older chase-up', '2026-07-20', 'pending'),
                 ('Board deck', '2026-07-30', 'pending'),
                 ('Already sent', '2026-07-27', 'completed');",
        )
        .unwrap();
        conn
    }

    /// The scheduler's idea of "today" has to be the same local day
    /// assistant::context and commands::dashboard use, otherwise the proactive
    /// alert and the briefing report different overdue/due-today counts for the
    /// same tasks during the local morning.
    #[test]
    fn scheduler_task_deadlines_follow_the_local_day() {
        let conn = tasks_db();

        // 'localtime' resolves against whatever machine runs the test, so pin
        // it to +08:00. Clock: 07:00 HK on 2026-07-27, still 07-26 in UTC.
        let pin = |q: &str| {
            q.replace("'localtime'", "'+8 hours'")
                .replace("'now'", "'2026-07-26 23:00:00'")
        };

        let titles_for = |q: &str| -> Vec<String> {
            let mut stmt = conn.prepare(&pin(q)).unwrap();
            stmt.query_map([], |r| r.get::<_, String>(0)).unwrap().map(|r| r.unwrap()).collect()
        };
        assert_eq!(
            titles_for(OVERDUE_TASKS_QUERY),
            vec!["Older chase-up".to_string(), "Yesterday invoice".to_string()],
            "yesterday's and older open tasks are overdue, oldest first"
        );
        assert_eq!(
            titles_for(DUE_TODAY_QUERY),
            vec!["File HKSTP milestone".to_string(), "Call mentor".to_string()],
            "tasks dated today must count as due today"
        );

        let mut stmt = conn.prepare(&pin(DEADLINE_WINDOW_QUERY)).unwrap();
        let titles: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert!(
            titles.contains(&"Board deck".to_string()),
            "the 3-day window is measured from the local day"
        );

        // The pre-fix predicates used the UTC day, which was still 2026-07-26:
        // one overdue and one due today instead of two and two.
        let utc_overdue: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM tasks WHERE status != 'completed' \
                 AND deadline IS NOT NULL AND deadline < date('2026-07-26 23:00:00')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(utc_overdue, 1);
        let utc_due_today: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM tasks WHERE status != 'completed' \
                 AND deadline = date('2026-07-26 23:00:00')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(utc_due_today, 1);
    }

    /// A row left at 'running' by an unclean exit must be resolved at startup.
    /// Nothing else ever closes it, so it rendered as a permanently stuck run.
    #[test]
    fn interrupted_runs_are_resolved_not_left_running() {
        let conn = cron_runs_db();
        conn.execute_batch(
            "INSERT INTO cron_runs (job_id, status, finished_at, result) VALUES
                 (1, 'completed', datetime('now'), 'Synced 3 emails');
             INSERT INTO cron_runs (job_id, status) VALUES (1, 'running');
             INSERT INTO cron_runs (job_id, status) VALUES (2, 'running');
             INSERT INTO cron_runs (job_id, status, finished_at, error) VALUES
                 (2, 'failed', datetime('now'), 'Gmail API error: 500');",
        )
        .unwrap();

        let resolved = conn.execute(RECONCILE_INTERRUPTED_RUNS_QUERY, []).unwrap();
        assert_eq!(resolved, 2, "both orphans are resolved, across jobs");

        let still_running: i64 = conn
            .query_row("SELECT COUNT(*) FROM cron_runs WHERE status = 'running'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(still_running, 0);

        let unfinished: i64 = conn
            .query_row("SELECT COUNT(*) FROM cron_runs WHERE finished_at IS NULL", [], |r| r.get(0))
            .unwrap();
        assert_eq!(unfinished, 0, "a resolved run has an end time");

        let reason: String = conn
            .query_row("SELECT error FROM cron_runs WHERE id = 2", [], |r| r.get(0))
            .unwrap();
        assert!(reason.starts_with("Interrupted:"), "the dashboard has to say why: {}", reason);

        // Already-resolved rows are untouched, and a second pass is a no-op.
        let kept: String = conn
            .query_row("SELECT result FROM cron_runs WHERE id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(kept, "Synced 3 emails");
        assert_eq!(conn.execute(RECONCILE_INTERRUPTED_RUNS_QUERY, []).unwrap(), 0);
    }

    /// R2-02: quitting the app during a run must not look like a job failure.
    /// The orphan is still resolved so the dashboard is not stuck on 'running',
    /// but the proactive check alerts only on runs that actually failed --
    /// otherwise every Cmd+Q during the five-minute email sync greeted the user
    /// with "1 cron job(s) failed in the last hour" on the next launch.
    #[test]
    fn an_interrupted_run_does_not_raise_a_failure_alert() {
        let conn = cron_runs_db();
        conn.execute(
            "INSERT INTO cron_runs (job_id, status, started_at) VALUES \
             (1, 'running', datetime('now', '-20 minutes'))",
            [],
        )
        .unwrap();

        assert_eq!(conn.execute(RECONCILE_INTERRUPTED_RUNS_QUERY, []).unwrap(), 1);
        let status: String = conn
            .query_row("SELECT status FROM cron_runs WHERE id = 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(status, "interrupted", "an unclean exit is not a failure");

        let alerted: i64 = conn.query_row(FAILED_RUNS_ALERT_QUERY, [crate::plan::PLAN_UNKNOWN], |r| r.get(0)).unwrap();
        assert_eq!(alerted, 0, "an ordinary quit must not alert the user");

        // A run that genuinely failed inside the same window still does.
        conn.execute(
            "INSERT INTO cron_runs (job_id, status, started_at, finished_at, error) VALUES \
             (1, 'failed', datetime('now', '-10 minutes'), datetime('now'), 'Gmail API error: 500')",
            [],
        )
        .unwrap();
        let alerted: i64 = conn.query_row(FAILED_RUNS_ALERT_QUERY, [crate::plan::PLAN_UNKNOWN], |r| r.get(0)).unwrap();
        assert_eq!(alerted, 1, "a real failure must still surface");
    }

    /// The clock was set a month ahead by mistake; under a wrong date TLS
    /// fails, so a sync ended `failed`, dated next month. With the clock put
    /// right, that row is not a failure "in the last hour", now or at any
    /// check between now and next month.
    #[test]
    fn a_failure_dated_ahead_of_now_does_not_raise_a_failure_alert() {
        let conn = cron_runs_db();
        let alerted = || -> i64 { conn.query_row(FAILED_RUNS_ALERT_QUERY, [crate::plan::PLAN_UNKNOWN], |r| r.get(0)).unwrap() };
        conn.execute(
            "INSERT INTO cron_runs (job_id, status, started_at, finished_at, error) VALUES \
             (1, 'failed', datetime('now', '+30 days'), datetime('now', '+30 days'), 'certificate is not valid yet')",
            [],
        )
        .unwrap();
        assert_eq!(alerted(), 0, "a run dated next month did not fail in the last hour");

        // One the time server's correction left a few seconds ahead still counts.
        conn.execute(
            "INSERT INTO cron_runs (job_id, status, started_at, finished_at, error) VALUES \
             (1, 'failed', datetime('now', '+5 seconds'), datetime('now', '+5 seconds'), 'Gmail API error: 500')",
            [],
        )
        .unwrap();
        assert_eq!(alerted(), 1, "a real failure must still surface");
    }

    /// A sync that the lid keeps closing on has not failed. However many
    /// times sleep cuts one slot's run short, no row of it becomes `failed`,
    /// so "Scheduled jobs failed in the last hour" is never posted for it.
    /// The rows here are written by the real engine, on a simulated Mac.
    #[tokio::test]
    async fn a_run_that_sleep_keeps_cutting_short_does_not_raise_a_failure_alert() {
        use crate::scheduler::engine::tests::Sim;
        let alerted = |sim: &Sim| -> i64 { sim.db.conn.lock().unwrap().query_row(FAILED_RUNS_ALERT_QUERY, [crate::plan::PLAN_UNKNOWN], |r| r.get(0)).unwrap() };

        let sim = Sim::start("2026-11-12T08:54:00+08:00");
        let job = sim.add_job("notion_sync", "0 */10 * * * *");
        sim.awake_until("2026-11-12T08:55:00+08:00").await;
        sim.clock.sleep_until("2026-11-12T09:02:00+08:00");
        sim.next_run_is_cut_short_by_a_sleep_until("2026-11-12T09:05:00+08:00");
        sim.next_run_is_cut_short_by_a_sleep_until("2026-11-12T09:08:00+08:00");

        // The third wake. Both attempts at the 09:00 slot are behind it.
        sim.awake_until("2026-11-12T09:08:04+08:00").await;
        assert_eq!(sim.history(job).len(), 2);
        assert_eq!(alerted(&sim), 0, "two runs cut short by sleep are not a failure");

        sim.awake_until("2026-11-12T09:09:00+08:00").await;
        assert_eq!(sim.history(job).len(), 3, "the slot was run again and finished");
        assert_eq!(alerted(&sim), 0);
    }

    /// An alert has to say which task it is about: "1 overdue task(s)" gave the
    /// user nothing to act on, and the app has no task list to look it up in.
    #[test]
    fn task_alerts_name_the_tasks_in_the_interface_language() {
        let titles = vec!["Send invoice".to_string(), "Call Brian".to_string()];
        assert_eq!(
            task_alert(AlertLocale::En, TaskAlert::Overdue, &titles).as_deref(),
            Some("Overdue: Send invoice, Call Brian")
        );
        assert_eq!(
            task_alert(AlertLocale::ZhHk, TaskAlert::DueToday, &titles).as_deref(),
            Some("今天到期：Send invoice、Call Brian")
        );
        assert_eq!(task_alert(AlertLocale::En, TaskAlert::Overdue, &[]), None);
    }

    #[test]
    fn task_alerts_cap_the_names_and_stay_on_one_line() {
        let titles: Vec<String> = ["A", "B", "C", "D", "E"].iter().map(|s| s.to_string()).collect();
        assert_eq!(
            task_alert(AlertLocale::En, TaskAlert::DueToday, &titles).as_deref(),
            Some("Due today: A, B, C and 2 more")
        );
        assert_eq!(
            task_alert(AlertLocale::ZhHk, TaskAlert::Overdue, &titles).as_deref(),
            Some("已逾期：A、B、C 及另外 2 項")
        );
        // A title with a line break would split one alert into two lines of
        // last_alerts and defeat the comparison in alerts_to_notify.
        let multiline = vec!["Reply to\nlandlord".to_string()];
        assert_eq!(
            task_alert(AlertLocale::En, TaskAlert::Overdue, &multiline).as_deref(),
            Some("Overdue: Reply to landlord")
        );
    }

    /// The check runs every five minutes. Notifying on every alert line would
    /// repeat the same reminder until the task is done, so only lines the
    /// previous check did not already store are sent.
    #[test]
    fn only_alerts_new_since_the_last_check_are_notified() {
        let current = vec!["Overdue: A".to_string(), "Due today: B".to_string()];
        assert_eq!(alerts_to_notify(None, &current), vec!["Overdue: A", "Due today: B"]);
        assert_eq!(alerts_to_notify(Some("Overdue: A\nDue today: B"), &current), Vec::<&str>::new());
        assert_eq!(alerts_to_notify(Some("Overdue: A"), &current), vec!["Due today: B"]);
        // A changed line is a new alert: another task became overdue.
        let grown = vec!["Overdue: A, C".to_string()];
        assert_eq!(alerts_to_notify(Some("Overdue: A"), &grown), vec!["Overdue: A, C"]);
    }

    #[test]
    fn interface_locale_defaults_to_english() {
        assert_eq!(AlertLocale::from_preference(Some("zh-HK")), AlertLocale::ZhHk);
        assert_eq!(AlertLocale::from_preference(Some("en")), AlertLocale::En);
        assert_eq!(AlertLocale::from_preference(None), AlertLocale::En);
    }

    /// A resolved alert must disappear from the banner on the next check.
    #[test]
    fn no_alerts_clears_last_alerts() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE user_preferences (
                 key TEXT PRIMARY KEY,
                 value TEXT NOT NULL,
                 updated_at TEXT NOT NULL DEFAULT (datetime('now')));
             INSERT INTO user_preferences (key, value) VALUES
                 ('last_alerts', '2 overdue task(s)'),
                 ('ai_provider', 'gemini_primary');",
        )
        .unwrap();

        assert_eq!(conn.execute(CLEAR_ALERTS_QUERY, []).unwrap(), 1);

        let stale: i64 = conn
            .query_row("SELECT COUNT(*) FROM user_preferences WHERE key = 'last_alerts'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(stale, 0, "a check with no alerts must clear the banner");

        let others: i64 = conn
            .query_row("SELECT COUNT(*) FROM user_preferences", [], |r| r.get(0))
            .unwrap();
        assert_eq!(others, 1, "no other preference may be touched");
    }

    /// Without retention the seeded five-minute jobs grow cron_runs forever.
    #[test]
    fn cron_runs_retention_bounds_the_history() {
        let conn = cron_runs_db();
        for _ in 0..250 {
            conn.execute("INSERT INTO cron_runs (job_id, status) VALUES (1, 'completed')", []).unwrap();
        }
        for _ in 0..5 {
            conn.execute("INSERT INTO cron_runs (job_id, status) VALUES (2, 'completed')", []).unwrap();
        }

        conn.execute(CRON_RUNS_RETENTION_QUERY, rusqlite::params![1i64]).unwrap();

        let kept: i64 = conn.query_row("SELECT COUNT(*) FROM cron_runs WHERE job_id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 200, "history for the job must be bounded");
        let oldest_kept: i64 = conn.query_row("SELECT MIN(id) FROM cron_runs WHERE job_id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(oldest_kept, 51, "the runs kept must be the most recent ones");
        let other: i64 = conn.query_row("SELECT COUNT(*) FROM cron_runs WHERE job_id = 2", [], |r| r.get(0)).unwrap();
        assert_eq!(other, 5, "other jobs must not be pruned");
    }


    /// The deadline monitor logs a task by its id alone: neither its title
    /// nor its date is written to the log. What the job returns is unchanged.
    #[tokio::test]
    async fn the_deadline_monitor_logs_a_task_by_its_id_only() {
        let db = Arc::new(crate::db::test_database());
        let id = {
            let conn = db.conn.lock().unwrap();
            conn.execute("INSERT INTO tasks (title, deadline, status) VALUES ('Pay MARKER-7Q invoice', date('now', 'localtime'), 'pending')", []).unwrap();
            conn.last_insert_rowid()
        };
        let mut returned = None;
        let logged = crate::test_log::capture(|| async { returned = Some(run_deadline_monitor(&db).await) }).await;
        assert_eq!(returned.unwrap().unwrap(), "1 tasks with deadlines within 3 days");
        assert_eq!(logged, vec![format!("Deadline approaching: task id={id}")]);
    }
}
