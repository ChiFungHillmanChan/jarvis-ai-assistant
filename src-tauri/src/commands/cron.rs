use crate::ai::{cost::Feature, AiRouter, Workload};
use crate::db::Database;
use crate::scheduler::engine::{format_baseline, write_status};
use crate::scheduler::jobs::needs_pro;
use crate::scheduler::slots::parse_schedule;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use tauri::State;

static CRON_MUTATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const VALID_ACTIONS: &[&str] = &["email_sync", "calendar_sync", "deadline_monitor", "notion_sync", "github_digest", "auto_archive_emails"];
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CronInterpretation { pub name: String, pub schedule: String, pub action_type: String, pub description: String }
fn validate_interpretation(value: &CronInterpretation) -> Result<(), String> {
    if value.name.trim().is_empty() || value.name.len() > 200 || value.description.len() > 4000 || value.schedule.len() > 200 { return Err("Invalid automation name, description or schedule length".into()); }
    if !VALID_ACTIONS.contains(&value.action_type.as_str()) { return Err("Unsupported automation action".into()); }
    parse_schedule(&value.schedule)?;
    Ok(())
}

/// Parse before touching the table. The insert used to happen first, so an
/// expression the scheduler cannot read reached `cron_jobs` and was only
/// undone by the registration failure path below -- and while the scheduler
/// was still booting there was no such path, leaving a permanently dead row
/// the dashboard called active.
fn insert_cron_job(
    conn: &rusqlite::Connection,
    name: &str,
    schedule: &str,
    action_type: &str,
    description: &str,
) -> Result<i64, String> {
    validate_interpretation(&CronInterpretation { name:name.into(),schedule:schedule.into(),action_type:action_type.into(),description:description.into() })?;
    // The baseline is the moment of creation: a new job first runs at its next
    // slot and owes nothing from before it existed.
    conn.execute(
        "INSERT INTO cron_jobs (name, schedule, action_type, status, description, baseline_at) VALUES (?1, ?2, ?3, 'active', ?4, ?5)",
        rusqlite::params![name, schedule, action_type, description, format_baseline(chrono::Utc::now())],
    ).map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

/// `needs_pro`: the user's own automation, or a Notion or GitHub sync
/// (scheduler::jobs::needs_pro). Without Pro it is kept but skipped.
#[derive(Serialize)]
pub struct CronJobView { pub id: i64, pub name: String, pub schedule: String, pub action_type: String, pub status: String, pub last_run: Option<String>, pub next_run: Option<String>, pub description: Option<String>, pub needs_pro: bool }

#[derive(Serialize)]
pub struct CronRunView { pub id: i64, pub job_id: i64, pub started_at: String, pub finished_at: Option<String>, pub status: String, pub result: Option<String>, pub error: Option<String>, pub trigger: Option<String>, pub slot: Option<String> }

#[tauri::command]
pub fn get_cron_jobs(db: State<Arc<Database>>) -> Result<Vec<CronJobView>, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn.prepare("SELECT id, name, schedule, action_type, status, last_run, next_run, description FROM cron_jobs ORDER BY id ASC").map_err(|e| e.to_string())?;
    let mut jobs = stmt.query_map([], |row| Ok(CronJobView { id: row.get(0)?, name: row.get(1)?, schedule: row.get(2)?, action_type: row.get(3)?, status: row.get(4)?, last_run: row.get(5)?, next_run: row.get(6)?, description: row.get(7)?, needs_pro: false }))
        .map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    for job in &mut jobs {
        job.needs_pro = needs_pro(&conn, job.id, &job.action_type)?;
    }
    Ok(jobs)
}

/// Automations are Pro: refuse to create, resume or run one now for an
/// account without it. Pausing, deleting and reading history stay open, and
/// built-in jobs (mail and calendar sync, the briefing) are never asked.
async fn require_pro_for(db: &Database, job_id: i64) -> Result<(), String> {
    let needs = {
        use rusqlite::OptionalExtension;
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let action = conn
            .query_row("SELECT action_type FROM cron_jobs WHERE id = ?1", [job_id], |r| r.get::<_, String>(0))
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or_else(|| "Automation not found".to_string())?;
        needs_pro(&conn, job_id, &action)?
    };
    if needs { crate::plan::require_pro().await } else { Ok(()) }
}

#[tauri::command]
pub fn get_cron_runs(db: State<Arc<Database>>, job_id: i64, limit: Option<u32>) -> Result<Vec<CronRunView>, String> {
    let limit = limit.unwrap_or(10);
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    // `id` breaks ties: two rows written in the same second otherwise come
    // back in no particular order.
    let mut stmt = conn.prepare("SELECT id, job_id, started_at, finished_at, status, result, error, \"trigger\", slot FROM cron_runs WHERE job_id = ?1 ORDER BY started_at DESC, id DESC LIMIT ?2").map_err(|e| e.to_string())?;
    let runs = stmt.query_map(rusqlite::params![job_id, limit], |row| Ok(CronRunView { id: row.get(0)?, job_id: row.get(1)?, started_at: row.get(2)?, finished_at: row.get(3)?, status: row.get(4)?, result: row.get(5)?, error: row.get(6)?, trigger: row.get(7)?, slot: row.get(8)? }))
        .map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    Ok(runs)
}

#[tauri::command]
pub async fn create_custom_cron(
    app_handle: tauri::AppHandle,
    db: State<'_, Arc<Database>>,
    router: State<'_, Mutex<AiRouter>>,
    google_auth: State<'_, Arc<crate::auth::google::GoogleAuth>>,
    scheduler: State<'_, Arc<crate::scheduler::SchedulerHandle>>,
    description: String,
) -> Result<CronJobView, String> {
    let interpretation = preview_custom_cron(app_handle, db.clone(), router, google_auth, description).await?;
    save_interpretation(&db, &scheduler, interpretation).await
}

#[tauri::command]
pub async fn preview_custom_cron(
    app_handle: tauri::AppHandle,
    db: State<'_, Arc<Database>>,
    router: State<'_, Mutex<AiRouter>>,
    google_auth: State<'_, Arc<crate::auth::google::GoogleAuth>>,
    description: String,
) -> Result<CronInterpretation, String> {
    crate::plan::require_pro().await?;
    if description.trim().is_empty() || description.len() > 4000 { return Err("Describe an automation in at most 4000 bytes".into()); }
    // Ask AI to parse natural language into cron schedule + action
    let prompt = format!(
        "Parse this scheduling request into a JSON object. Supported schedule patterns: daily, weekly, monthly, every N hours/days. \
         Supported action_types: email_sync, calendar_sync, deadline_monitor, notion_sync, github_digest, auto_archive_emails. \
         Return ONLY valid JSON with these fields: \
         {{\"name\": \"short name\", \"schedule\": \"cron expression (6-field: sec min hour day month weekday)\", \"action_type\": \"one of the supported types\", \"description\": \"human-readable schedule like 'Every Friday at midnight'\"}} \
         \nRequest: \"{}\"", description
    );

    let messages = vec![("user".to_string(), prompt)];
    let router = router.lock().map_err(|e| e.to_string())?.clone();
    let _guard = crate::chat_session::FOREGROUND.try_lock().map_err(|_| "另一個助理任務進行中，請等完成後再試。".to_string())?;
    let response = crate::chat_session::TOOL_EXECUTION_DISABLED.scope(true,
        router.send(messages, &db, &google_auth, &app_handle, None, Workload::Volume, Feature::Other)).await?;

    parse_interpretation(&response)
}

fn parse_interpretation(response: &str) -> Result<CronInterpretation, String> {
    let value: CronInterpretation = serde_json::from_str(response.trim().trim_start_matches("```json").trim_end_matches("```").trim())
        .map_err(|_| "Could not interpret this schedule. Please clarify the timing and action.".to_string())?;
    validate_interpretation(&value)?;
    Ok(value)
}

#[tauri::command]
pub async fn create_reviewed_cron(
    db: State<'_, Arc<Database>>,
    scheduler: State<'_, Arc<crate::scheduler::SchedulerHandle>>,
    interpretation: CronInterpretation,
) -> Result<CronJobView, String> {
    crate::plan::require_pro().await?;
    validate_interpretation(&interpretation)?;
    save_interpretation(&db, &scheduler, interpretation).await
}

async fn save_interpretation(
    db: &Database,
    scheduler: &crate::scheduler::SchedulerHandle,
    interpretation: CronInterpretation,
) -> Result<CronJobView, String> {
    let _guard = CRON_MUTATION.lock().await;
    let CronInterpretation {name,schedule,action_type,description:desc} = interpretation;
    // Validate the model-produced schedule, then insert
    let job_id = {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        insert_cron_job(&conn, &name, &schedule, &action_type, &desc)?
    };

    // Register with the live scheduler now. The scheduler only reads the table
    // at startup, so without this the job sits there reporting "active" and
    // never fires until the app is relaunched.
    match scheduler.get() {
        Some(sched) => {
            if let Err(err) = sched.register(job_id, &name, &schedule, &action_type).await {
                // Never leave behind a row the dashboard calls active that
                // nothing can run -- and that would fail scheduler init on the
                // next launch.
                {
                    let conn = db.conn.lock().map_err(|e| e.to_string())?;
                    let _ = conn.execute(
                        "DELETE FROM cron_jobs WHERE id = ?1",
                        rusqlite::params![job_id],
                    );
                }
                return Err(format!("Could not schedule '{}': {}", name, err));
            }
        }
        None => log::warn!(
            "Scheduler not started yet; cron job {} will be registered on the next launch",
            job_id
        ),
    }

    log::info!("Created custom cron job: {} ({}) -> {}", name, schedule, action_type);

    Ok(CronJobView {
        id: job_id,
        name,
        schedule,
        action_type,
        status: "active".to_string(),
        last_run: None,
        next_run: None,
        description: Some(desc),
        // Every automation the user creates is theirs, so Pro.
        needs_pro: true,
    })
}

#[tauri::command]
pub async fn delete_cron_job(
    db: State<'_, Arc<Database>>,
    scheduler: State<'_, Arc<crate::scheduler::SchedulerHandle>>,
    job_id: i64,
) -> Result<(), String> {
    let _guard = CRON_MUTATION.lock().await;
    {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        // Delete child run rows before the parent job: cron_runs.job_id has a
        // foreign key to cron_jobs(id) (with foreign_keys=ON), so removing the
        // parent first fails the constraint and the job can never be deleted. Wrap
        // both in one transaction so a failure can't leave orphaned run rows.
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM cron_runs WHERE job_id = ?1", rusqlite::params![job_id])
            .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM cron_jobs WHERE id = ?1", rusqlite::params![job_id])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
    }

    // The row is gone; tear down its live registration too, otherwise the tick
    // keeps firing for a job that no longer exists.
    if let Some(sched) = scheduler.get() {
        sched.unregister(job_id).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn toggle_cron_job(
    db: State<'_, Arc<Database>>,
    scheduler: State<'_, Arc<crate::scheduler::SchedulerHandle>>,
    job_id: i64,
) -> Result<String, String> {
    change_cron_status(&db, &scheduler, job_id, None).await
}

#[tauri::command]
pub async fn set_cron_job_status(
    db: State<'_, Arc<Database>>,
    scheduler: State<'_, Arc<crate::scheduler::SchedulerHandle>>,
    job_id: i64,
    status: String,
) -> Result<String, String> {
    if status != "active" && status != "paused" { return Err("Status must be active or paused".into()); }
    change_cron_status(&db, &scheduler, job_id, Some(status)).await
}

async fn change_cron_status(db: &Database, scheduler: &crate::scheduler::SchedulerHandle, job_id: i64, desired: Option<String>) -> Result<String, String> {
    // Resuming a Pro-only job needs Pro; pausing never does.
    let resuming = match desired.as_deref() {
        Some(status) => status == "active",
        None => db.conn.lock().map_err(|e| e.to_string())?
            .query_row("SELECT status FROM cron_jobs WHERE id = ?1", [job_id], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())? != "active",
    };
    if resuming { require_pro_for(db, job_id).await?; }
    let _guard = CRON_MUTATION.lock().await;
    let (new_status, name, schedule, action_type) = {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let (current, name, schedule, action_type): (String, String, String, String) = conn.query_row(
            "SELECT status, name, schedule, action_type FROM cron_jobs WHERE id = ?1",
            rusqlite::params![job_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        ).map_err(|e| e.to_string())?;

        let new_status = desired.as_deref().unwrap_or(if current == "active" { "paused" } else { "active" });
        if new_status == current { return Ok(current); }
        // Resuming resets the baseline: nothing that came due while the job
        // was paused is caught up.
        write_status(&conn, job_id, new_status == "active", chrono::Utc::now())?;

        (new_status.to_string(), name, schedule, action_type)
    };

    // Keep the live scheduler in step with the row. Pausing used to leave the
    // job registered (it still ticked, and only run_job's status re-check made
    // it a no-op) and resuming left it dead until the next launch.
    if let Some(sched) = scheduler.get() {
        if new_status == "active" {
            if let Err(e) = sched.register(job_id, &name, &schedule, &action_type).await {
                // Put the row back where it was rather than report active for a
                // job the scheduler refused.
                {
                    let conn = db.conn.lock().map_err(|le| le.to_string())?;
                    let _ = conn.execute(
                        "UPDATE cron_jobs SET status = 'paused' WHERE id = ?1",
                        rusqlite::params![job_id],
                    );
                }
                return Err(format!("Could not resume '{}': {}", name, e));
            }
        } else {
            sched.unregister(job_id).await;
        }
    }

    Ok(new_status)
}

/// Run an automation now, outside its schedule. The run is recorded with the
/// trigger `manual` and leaves the schedule as it was: whatever occurrence is
/// due next still runs at its time.
#[tauri::command]
pub async fn run_cron_job_now(
    db: State<'_, Arc<Database>>,
    scheduler: State<'_, Arc<crate::scheduler::SchedulerHandle>>,
    job_id: i64,
) -> Result<(), String> {
    require_pro_for(&db, job_id).await?;
    let sched = scheduler.get().ok_or("The scheduler is still starting. Try again in a moment.")?;
    sched.run_now(job_id)
}

#[tauri::command]
pub fn get_upcoming_runs(schedule: String, count: Option<usize>) -> Result<Vec<String>, String> {
    let n = count.unwrap_or(3);

    let cron = parse_schedule(&schedule)?;

    let runs: Vec<String> = cron
        .iter_from(chrono::Local::now())
        .take(n)
        .map(|dt| dt.format("%Y-%m-%d %H:%M").to_string())
        .collect();

    Ok(runs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Datelike, NaiveDateTime, Weekday};

    /// An expression the scheduler cannot read must never reach `cron_jobs`.
    #[test]
    fn bad_schedule_is_rejected_before_insert() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE cron_jobs (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 name TEXT NOT NULL,
                 schedule TEXT NOT NULL,
                 action_type TEXT NOT NULL,
                 status TEXT DEFAULT 'active',
                 description TEXT,
                 baseline_at TEXT);",
        )
        .unwrap();

        let err = insert_cron_job(&conn, "Friday digest", "every friday", "email_sync", "Every Friday")
            .unwrap_err();
        assert!(err.contains("Invalid cron expression"), "the parse error must reach the caller: {}", err);

        let rows: i64 = conn.query_row("SELECT COUNT(*) FROM cron_jobs", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 0, "a job the scheduler would refuse must not be inserted");

        let id = insert_cron_job(&conn, "Friday digest", "0 0 9 * * 5", "email_sync", "Fridays at 9am").unwrap();
        assert_eq!(id, 1, "a schedule the scheduler accepts is still inserted");
        let baseline: String = conn.query_row("SELECT baseline_at FROM cron_jobs WHERE id = 1", [], |r| r.get(0)).unwrap();
        let age = chrono::Utc::now() - chrono::DateTime::parse_from_rfc3339(&baseline).unwrap().with_timezone(&chrono::Utc);
        assert!((0..5).contains(&age.num_seconds()), "a new job's baseline is the moment it was created: {}", baseline);
    }

    #[test]
    fn unsupported_reviewed_action_is_rejected_before_insert() {
        let db = crate::db::test_database();
        let conn = db.conn.lock().unwrap();
        assert!(insert_cron_job(&conn,"Bad","0 0 9 * * *","send_email","Bad").is_err());
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM cron_jobs WHERE name='Bad'",[],|r|r.get(0)).unwrap();
        assert_eq!(count,0);
    }

    #[tokio::test]
    async fn reviewed_schedule_is_not_saved_until_create_and_status_is_idempotent() {
        let db = crate::db::test_database();
        let scheduler = crate::scheduler::SchedulerHandle::new();
        let before: i64 = db.conn.lock().unwrap().query_row("SELECT COUNT(*) FROM cron_jobs",[],|r|r.get(0)).unwrap();
        let interpretation = parse_interpretation(r#"{"name":"Reviewed","schedule":"0 0 9 * * 1","action_type":"calendar_sync","description":"Monday at 9"}"#).unwrap();
        assert_eq!(db.conn.lock().unwrap().query_row("SELECT COUNT(*) FROM cron_jobs",[],|r|r.get::<_,i64>(0)).unwrap(),before);
        let job = save_interpretation(&db,&scheduler,interpretation).await.unwrap();
        assert_eq!(job.schedule,"0 0 9 * * 1");
        assert_eq!(change_cron_status(&db,&scheduler,job.id,Some("paused".into())).await.unwrap(),"paused");
        assert_eq!(change_cron_status(&db,&scheduler,job.id,Some("paused".into())).await.unwrap(),"paused");
        // Re-enabling moves the baseline, so the paused period is never caught up.
        db.conn.lock().unwrap().execute("UPDATE cron_jobs SET baseline_at = '2026-01-01T00:00:00Z' WHERE id = ?1", [job.id]).unwrap();
        assert_eq!(change_cron_status(&db,&scheduler,job.id,Some("active".into())).await.unwrap(),"active");
        let baseline: String = db.conn.lock().unwrap().query_row("SELECT baseline_at FROM cron_jobs WHERE id = ?1", [job.id], |r| r.get(0)).unwrap();
        assert!(baseline.as_str() > "2026-11-01", "paused to active resets the baseline: {}", baseline);
    }
    /// Without Pro an automation can be paused or deleted but not resumed or
    /// run now; a built-in job is never asked. Nothing is deleted.
    #[tokio::test]
    async fn without_pro_automations_can_be_paused_but_not_resumed_or_run() {
        use crate::plan::{tests::set as plan, Access, PRO_REQUIRED};
        let db = crate::db::test_database();
        let scheduler = crate::scheduler::SchedulerHandle::new();
        let job = save_interpretation(&db, &scheduler, CronInterpretation { name: "Mine".into(), schedule: "0 0 9 * * 1".into(), action_type: "calendar_sync".into(), description: "Mondays".into() }).await.unwrap();
        assert!(job.needs_pro);
        let built_in: i64 = db.conn.lock().unwrap().query_row("SELECT MIN(id) FROM cron_jobs WHERE action_type = 'email_sync'", [], |r| r.get(0)).unwrap();

        let _free = plan(Access::Free);
        assert_eq!(change_cron_status(&db, &scheduler, job.id, Some("paused".into())).await, Ok("paused".into()));
        assert_eq!(change_cron_status(&db, &scheduler, job.id, Some("active".into())).await, Err(PRO_REQUIRED.into()));
        assert_eq!(change_cron_status(&db, &scheduler, job.id, None).await, Err(PRO_REQUIRED.into()), "a toggle that would resume");
        assert_eq!(require_pro_for(&db, job.id).await, Err(PRO_REQUIRED.into()), "run now");
        let status: String = db.conn.lock().unwrap().query_row("SELECT status FROM cron_jobs WHERE id = ?1", [job.id], |r| r.get(0)).unwrap();
        assert_eq!(status, "paused", "kept as the user left it");
        // The free mail sync is the user's to pause, resume and run.
        assert_eq!(change_cron_status(&db, &scheduler, built_in, Some("paused".into())).await, Ok("paused".into()));
        assert_eq!(change_cron_status(&db, &scheduler, built_in, Some("active".into())).await, Ok("active".into()));
        assert_eq!(require_pro_for(&db, built_in).await, Ok(()));

        let _pro = plan(Access::Pro);
        assert_eq!(change_cron_status(&db, &scheduler, job.id, Some("active".into())).await, Ok("active".into()));
        assert_eq!(require_pro_for(&db, job.id).await, Ok(()));
        assert_eq!(require_pro_for(&db, 999_999).await, Err("Automation not found".into()), "not a raw SQL error");
    }

    /// Creating an automation asks for Pro before anything else, the AI
    /// interpretation included.
    #[test]
    fn creating_an_automation_asks_for_pro_first() {
        let code = include_str!("cron.rs");
        for command in ["preview_custom_cron", "create_reviewed_cron"] {
            let body = code.split_once(&format!("pub async fn {command}(")).unwrap().1.split_once(") -> Result<").unwrap().1;
            assert_eq!(body.lines().nth(1).unwrap().trim(), "crate::plan::require_pro().await?;", "{command}");
        }
        let run_now = code.split_once("pub async fn run_cron_job_now(").unwrap().1.split_once(") -> Result<").unwrap().1;
        assert_eq!(run_now.lines().nth(1).unwrap().trim(), "require_pro_for(&db, job_id).await?;");
    }

    #[tokio::test]
    async fn preview_context_blocks_tools_before_database_side_effects() {
        let db = crate::db::test_database();
        let auth = Arc::new(crate::auth::google::GoogleAuth::new_empty());
        let ledger = crate::ai::SideEffectLedger::new();
        let output = crate::chat_session::TOOL_EXECUTION_DISABLED.scope(true,
            crate::ai::tools::execute_tool("create_task",r#"{"title":"Must not exist"}"#,&db,&auth,&ledger)).await;
        assert!(output.contains("disabled"));
        assert_eq!(db.conn.lock().unwrap().query_row("SELECT COUNT(*) FROM tasks WHERE title='Must not exist'",[],|r|r.get::<_,i64>(0)).unwrap(),0);
    }

    /// The preview and the scheduler must agree on which day fires. The `cron`
    /// crate numbered weekdays Sunday = 1, so '0 0 9 * * 1' previewed as Sunday
    /// while the scheduler (croner, Sunday = 0) ran it on Monday.
    #[test]
    fn upcoming_runs_use_croner_weekdays() {
        let runs = get_upcoming_runs("0 0 9 * * 1".to_string(), Some(3)).unwrap();
        assert_eq!(runs.len(), 3);
        for run in &runs {
            let dt = NaiveDateTime::parse_from_str(run, "%Y-%m-%d %H:%M")
                .unwrap_or_else(|e| panic!("unexpected format '{}': {}", run, e));
            assert_eq!(dt.weekday(), Weekday::Mon, "weekday 1 is Monday: {}", run);
            assert_eq!(dt.format("%H:%M").to_string(), "09:00", "hour field must be honoured: {}", run);
        }
    }
}
