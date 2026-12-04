//! Which features this Mac may use: the one place the app decides whether
//! the signed-in account has Pro.
//!
//! Pro (HK$148 a month) adds the Notion, GitHub and Obsidian integrations,
//! the user's own automations and any Google mailbox after the first. Every
//! other feature is free. The tier is the server's (`GET /me`, see
//! `auth::cognito`); this module only reads it.
//!
//! The rules, in order:
//! - A build without account settings (the free build, a dev build without a
//!   `.env`) sells nothing, so nothing is held back: `Access::Open`.
//! - Not signed in: `Free`. Sign in first, then upgrade.
//! - Signed in, `/me` says pro or team: `Pro`. Team has everything Pro has.
//! - `/me` cannot be reached: the last paid plan the server confirmed counts
//!   for `auth::cognito::OFFLINE_GRACE_SECS` (72 hours) after that answer, so
//!   a paying user offline keeps their features. The confirmation is kept in
//!   the app's database (user_preferences), not the Keychain. Older than
//!   that, or never confirmed: `Free`.
//!
//! Nothing here deletes anything. A free user's Notion, GitHub and Obsidian
//! connections, automations and extra mailboxes stay stored, paused, and
//! work again on upgrade. Gating is not access control: it hides features,
//! and the server still decides what an account is billed for.

use serde::Serialize;
use std::sync::Arc;

use crate::auth::cognito::{AccountStatus, CognitoSession};

/// The error a Pro-only command returns for an account without Pro. The UI
/// answers it with the upgrade prompt (src/lib/plan.ts).
pub const PRO_REQUIRED: &str = "pro_required";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    /// No accounts in this build: nothing is sold and nothing is held back.
    #[default]
    Open,
    /// Pro or Team, confirmed by the server now or within the offline grace.
    Pro,
    /// Signed out, on the free plan, or no recent confirmation of a paid plan.
    Free,
}

impl Access {
    pub fn has_pro(self) -> bool {
        !matches!(self, Access::Free)
    }

    /// From a tier as `/me` names it. Anything that is not clearly a paid
    /// plan is Free, never Pro.
    pub fn of(available: bool, signed_in: bool, tier: Option<&str>) -> Access {
        match (available, signed_in, tier) {
            (false, _, _) => Access::Open,
            (true, true, Some("pro" | "team")) => Access::Pro,
            _ => Access::Free,
        }
    }

    pub fn of_status(status: &AccountStatus) -> Access {
        Access::of(status.available, status.signed_in, status.tier.as_deref())
    }
}

/// `Err(PRO_REQUIRED)` unless `access` includes Pro.
pub fn require(access: Access) -> Result<(), String> {
    if access.has_pro() {
        Ok(())
    } else {
        Err(PRO_REQUIRED.to_string())
    }
}

/// The account session, set once at launch, as `ai::jarvis_proxy` keeps it:
/// a background job or a tool deep in a chat has no app handle to ask.
#[cfg(not(test))]
static SESSION: std::sync::OnceLock<Arc<CognitoSession>> = std::sync::OnceLock::new();

pub fn init(session: Arc<CognitoSession>) {
    #[cfg(not(test))]
    let _ = SESSION.set(session);
    #[cfg(test)]
    let _ = session;
}

/// The last known access, without asking the server: the account's last
/// `/me` answer, or the saved confirmation within the grace. For the tool
/// list of a chat turn, where a network round trip on every message would
/// slow the reply. The app reads `/me` on launch and on focus, so this is at
/// most a few minutes behind.
pub fn known() -> Access {
    #[cfg(test)]
    {
        tests::current()
    }
    #[cfg(not(test))]
    {
        SESSION.get().map_or(Access::Open, |session| session.known_access())
    }
}

/// The access after asking `/me` when its last answer is older than a minute.
/// For commands the user starts and for background jobs.
pub async fn checked() -> Access {
    #[cfg(test)]
    {
        tests::current()
    }
    #[cfg(not(test))]
    {
        match SESSION.get() {
            Some(session) => checked_for(session).await,
            None => Access::Open,
        }
    }
}

pub async fn checked_for(session: &CognitoSession) -> Access {
    if !session.available() {
        return Access::Open;
    }
    session.status(false).await.plan_access
}

/// What a background job is told when a signed-in account's plan cannot be
/// known: `/me` was not reached and no paid plan was confirmed within the
/// grace. The run is an error, so its slot stays owed and is tried again,
/// rather than a skip that a free answer would justify.
pub const PLAN_UNKNOWN: &str = "Could not confirm the JARVIS plan: the JARVIS server could not be reached";

/// The access for a background job: like [`checked`], but `Err(PLAN_UNKNOWN)`
/// when the account is signed in and its plan could not be read.
pub async fn checked_for_job() -> Result<Access, String> {
    #[cfg(test)]
    {
        tests::current_for_job()
    }
    #[cfg(not(test))]
    {
        match SESSION.get() {
            Some(session) => job_access(session).await,
            None => Ok(Access::Open),
        }
    }
}

pub async fn job_access(session: &CognitoSession) -> Result<Access, String> {
    if !session.available() {
        return Ok(Access::Open);
    }
    let status = session.status(false).await;
    if status.signed_in && status.plan_checked == crate::auth::cognito::PlanChecked::NotChecked {
        return Err(PLAN_UNKNOWN.to_string());
    }
    Ok(status.plan_access)
}

/// The first line of every Pro-only command.
pub async fn require_pro() -> Result<(), String> {
    require(checked().await)
}

/// What an account without Pro has stored that is now paused, for the notice
/// shown once after the update that introduced Pro: the integrations still
/// connected, the user's own active automations, and the extra mailboxes.
/// Nothing here is deleted; it all resumes on upgrade.
#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct Paused {
    pub integrations: Vec<&'static str>,
    pub automations: usize,
    pub mailboxes: usize,
}

impl Paused {
    pub fn any(&self) -> bool {
        !self.integrations.is_empty() || self.automations > 0 || self.mailboxes > 0
    }
}

/// Read from this Mac only: the database, and the Keychain for the stored
/// Notion and GitHub connections. Nothing is asked of Notion, GitHub,
/// Obsidian or Google. Empty for an account that has Pro or a build without
/// accounts.
pub fn paused(db: &crate::db::Database) -> Result<Paused, String> {
    if known().has_pro() {
        return Ok(Paused::default());
    }
    let integrations = [
        ("Notion", crate::integrations::notion_mcp::stored(db)),
        ("GitHub", crate::integrations::github_auth::stored()),
        ("Obsidian", !matches!(crate::integrations::obsidian::connection(db), Ok(crate::integrations::obsidian::Connection::Disconnected))),
    ];
    paused_with(db, integrations.iter().filter(|(_, stored)| *stored).map(|(name, _)| *name).collect())
}

fn paused_with(db: &crate::db::Database, integrations: Vec<&'static str>) -> Result<Paused, String> {
    let automations = {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn.prepare("SELECT id, action_type FROM cron_jobs WHERE status = 'active'").map_err(|e| e.to_string())?;
        let jobs = stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        let mut mine = 0;
        for (id, action) in jobs {
            if crate::scheduler::jobs::is_users_job(&conn, id, &action)? {
                mine += 1;
            }
        }
        mine
    };
    let mut accounts = crate::mail::store::list_accounts(db)?;
    crate::mail::additional::mark_extra(db, &mut accounts)?;
    let mailboxes = accounts.iter().filter(|a| a.connected && a.extra).count();
    Ok(Paused { integrations, automations, mailboxes })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::cell::Cell;

    thread_local! {
        /// This thread's access. Open, as in a build without accounts, unless
        /// a test sets another ([`set`]), so tests that are not about plans
        /// see every feature as before.
        static ACCESS: Cell<Access> = const { Cell::new(Access::Open) };
    }

    pub(crate) fn current() -> Access {
        ACCESS.with(Cell::get)
    }

    thread_local! {
        /// Set by [`unreachable`]: a signed-in account whose plan could not be read.
        static UNREACHABLE: Cell<bool> = const { Cell::new(false) };
    }

    pub(crate) fn current_for_job() -> Result<Access, String> {
        if UNREACHABLE.with(Cell::get) { Err(PLAN_UNKNOWN.to_string()) } else { Ok(current()) }
    }

    /// `/me` unreachable with no grace, on this thread, until the guard is dropped.
    pub(crate) struct Unreachable(bool);

    impl Drop for Unreachable {
        fn drop(&mut self) {
            UNREACHABLE.with(|flag| flag.set(self.0));
        }
    }

    #[must_use]
    pub(crate) fn unreachable() -> Unreachable {
        Unreachable(UNREACHABLE.with(|flag| flag.replace(true)))
    }

    /// The access on this thread until the guard is dropped.
    pub(crate) struct Plan(Access);

    impl Drop for Plan {
        fn drop(&mut self) {
            ACCESS.with(|access| access.set(self.0));
        }
    }

    #[must_use]
    pub(crate) fn set(access: Access) -> Plan {
        Plan(ACCESS.with(|current| current.replace(access)))
    }

    #[test]
    fn only_a_clearly_paid_plan_is_pro() {
        assert_eq!(Access::of(false, false, None), Access::Open, "no accounts in this build");
        assert_eq!(Access::of(false, true, Some("free")), Access::Open);
        assert_eq!(Access::of(true, false, None), Access::Free, "signed out");
        assert_eq!(Access::of(true, false, Some("pro")), Access::Free, "a tier without a session counts for nothing");
        assert_eq!(Access::of(true, true, Some("pro")), Access::Pro);
        assert_eq!(Access::of(true, true, Some("team")), Access::Pro, "Team has everything Pro has");
        for tier in [None, Some("free"), Some(""), Some("PRO"), Some("enterprise")] {
            assert_eq!(Access::of(true, true, tier), Access::Free, "{tier:?}");
        }
    }

    #[test]
    fn require_refuses_with_the_code_the_ui_maps() {
        assert_eq!(require(Access::Open), Ok(()));
        assert_eq!(require(Access::Pro), Ok(()));
        assert_eq!(require(Access::Free), Err("pro_required".to_string()));
    }

    #[test]
    fn access_serialises_to_the_names_the_app_matches() {
        let names: Vec<String> = [Access::Open, Access::Pro, Access::Free].iter().map(|a| serde_json::to_string(a).unwrap()).collect();
        assert_eq!(names, [r#""open""#, r#""pro""#, r#""free""#]);
    }

    #[tokio::test]
    async fn a_build_without_accounts_holds_nothing_back() {
        assert_eq!(checked_for(&CognitoSession::new(None)).await, Access::Open);
        assert_eq!(CognitoSession::new(None).known_access(), Access::Open);
    }

    /// Every Notion, GitHub and Obsidian command that connects, syncs or
    /// reaches the service asks for Pro before it awaits anything else; the
    /// ones that read what is stored, show the status or disconnect do not.
    #[test]
    fn every_pro_integration_command_asks_first() {
        let files = [
            ("notion", include_str!("commands/notion.rs")),
            ("github", include_str!("commands/github.rs")),
            ("obsidian", include_str!("commands/obsidian.rs")),
        ];
        let body = |code: &'static str, command: &str| -> &'static str {
            let start = code.split_once(&format!("pub async fn {command}(")).unwrap_or_else(|| panic!("{command} is async")).1;
            start.split_once("\n}\n").unwrap().0
        };
        let gated = [
            ("notion", "sync_notion"), ("notion", "save_notion_token"), ("notion", "notion_connect"),
            ("github", "sync_github"), ("github", "save_github_token"), ("github", "github_begin_connect"), ("github", "github_complete_connect"),
            ("obsidian", "obsidian_select_vault"), ("obsidian", "search_obsidian"), ("obsidian", "get_obsidian_note"),
            ("obsidian", "save_obsidian_note"), ("obsidian", "list_obsidian_files"), ("obsidian", "save_obsidian_key"),
        ];
        for (service, command) in gated {
            let code = files.iter().find(|(name, _)| *name == service).unwrap().1;
            let body = body(code, command);
            let gate = body.find("crate::plan::require_pro().await?").unwrap_or_else(|| panic!("{command} does not ask for Pro"));
            let first_await = body.find(".await").unwrap();
            assert_eq!(first_await, gate + "crate::plan::require_pro()".len(), "{command} awaits something before asking");
        }
        for (service, command) in [("notion", "notion_disconnect"), ("notion", "notion_connection_status"), ("github", "github_disconnect"), ("github", "github_connection_status"), ("obsidian", "obsidian_connection_status")] {
            let code = files.iter().find(|(name, _)| *name == service).unwrap().1;
            assert!(!body(code, command).contains("require_pro"), "{command} stays open so stored data can be seen and removed");
        }
        // A blank token or key removes a saved one, which is always allowed.
        assert!(body(files[0].1, "save_notion_token").contains("if !token.trim().is_empty() { crate::plan::require_pro().await?; }"));
        assert!(body(files[2].1, "save_obsidian_key").contains("if !key.trim().is_empty() { crate::plan::require_pro().await?; }"));
    }

    /// The post-update notice counts only what is the user's and paused:
    /// built-in jobs and a single mailbox are free and never counted, and
    /// an account with Pro has nothing paused.
    #[test]
    fn paused_counts_the_users_automations_and_extra_mailboxes_only() {
        let db = crate::db::test_database();
        let _free = set(Access::Free);
        assert_eq!(paused_with(&db, vec![]).unwrap(), Paused::default(), "the seeded built-in jobs are not the user's");
        assert!(!paused_with(&db, vec![]).unwrap().any());

        crate::mail::store::upsert_account(&db, "a", "one@example.com", true).unwrap();
        assert_eq!(paused_with(&db, vec![]).unwrap().mailboxes, 0, "one mailbox is free");
        crate::mail::store::upsert_account(&db, "b", "two@example.com", true).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("INSERT INTO cron_jobs (name, schedule, action_type, status) VALUES ('Mine', '0 0 9 * * *', 'calendar_sync', 'active')", []).unwrap();
            conn.execute("INSERT INTO cron_jobs (name, schedule, action_type, status) VALUES ('Mine paused', '0 0 9 * * *', 'calendar_sync', 'paused')", []).unwrap();
        }
        let paused = paused_with(&db, vec!["Notion"]).unwrap();
        assert_eq!(paused, Paused { integrations: vec!["Notion"], automations: 1, mailboxes: 1 });
        assert!(paused.any());
        let names = serde_json::to_value(&paused).unwrap();
        assert_eq!(names, serde_json::json!({ "integrations": ["Notion"], "automations": 1, "mailboxes": 1 }));

        let _pro = set(Access::Pro);
        assert_eq!(super::paused(&db).unwrap(), Paused::default());
    }

    #[tokio::test]
    async fn the_test_override_is_scoped() {
        assert_eq!(checked().await, Access::Open);
        {
            let _free = set(Access::Free);
            assert_eq!((known(), checked().await), (Access::Free, Access::Free));
            assert_eq!(require_pro().await, Err(PRO_REQUIRED.to_string()));
        }
        assert_eq!(known(), Access::Open);
    }
}
