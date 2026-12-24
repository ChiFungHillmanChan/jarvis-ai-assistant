//! Additional Google accounts: the user's second and third Google accounts,
//! connected as Mail mailboxes. Their mail syncs to the Mail page
//! (mail::sync), their calendar to the Calendar page (here), and the assistant
//! can read both. Everything here is read-only: creating, changing and
//! deleting events stays on the main account (Settings > Google).

use super::{models::MailAccount, store, sync};
use crate::db::Database;
use crate::integrations::{calendar, gmail};

/// Read-only access to a mailbox's events; nothing here can change a calendar.
pub const CALENDAR_SCOPE: &str = "https://www.googleapis.com/auth/calendar.events.readonly";

/// user_preferences key for the main account's address, so a mailbox on the
/// same Google account is not read a second time as an additional one.
pub const MAIN_EMAIL_KEY: &str = "google_account_email";

pub fn main_email(db: &Database) -> Option<String> {
    let conn = db.conn.lock().ok()?;
    conn.query_row(
        "SELECT value FROM user_preferences WHERE key = ?1",
        [MAIN_EMAIL_KEY],
        |r| r.get::<_, String>(0),
    )
    .ok()
    .filter(|email| !email.is_empty())
}

/// Learn the main account's address once, with its access token. Accounts
/// connected before this was recorded have no row until then.
pub async fn remember_main_email(db: &Database, main_token: &str) {
    if main_email(db).is_some() {
        return;
    }
    match gmail::profile_email(main_token).await {
        Ok(email) => {
            if let Ok(conn) = db.conn.lock() {
                let _ = conn.execute(
                    "INSERT INTO user_preferences (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
                     ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = datetime('now')",
                    rusqlite::params![MAIN_EMAIL_KEY, email],
                );
            }
        }
        Err(e) => log::warn!("[google] main account address not read: {}", e),
    }
}

/// What an additional account is read for.
#[derive(Clone, Copy)]
pub enum Reads {
    Mail,
    Calendar,
}

/// user_preferences key for the scopes Google granted the main account.
/// auth::google records them at sign-in and forgets them at disconnect.
const MAIN_SCOPES_KEY: &str = "google_granted_scopes";

/// Whether the main Google connection reads `what` itself. Gmail is asked for
/// only when the user turns on the Assistant's mail tools, and Calendar is a
/// box on Google's page that starts unticked, so a linked account can have
/// neither. No record at all is an account linked before scopes were
/// recorded, whose grant covers both.
fn main_reads(db: &Database, what: Reads) -> bool {
    use crate::auth::google::{CALENDAR_EVENTS_SCOPE, GMAIL_SCOPE};
    let recorded: Option<String> = db.conn.lock().ok().and_then(|conn| {
        conn.query_row("SELECT value FROM user_preferences WHERE key = ?1", [MAIN_SCOPES_KEY], |r| r.get(0)).ok()
    });
    let Some(recorded) = recorded else { return true };
    recorded.split_whitespace().any(|scope| match what {
        Reads::Mail => scope == GMAIL_SCOPE,
        Reads::Calendar => scope == CALENDAR_EVENTS_SCOPE || scope == "https://www.googleapis.com/auth/calendar",
    })
}

/// Connected mailboxes read as additional accounts for `what`: every one but
/// the main account's, and that one too while the main connection cannot read
/// `what` itself. Its own read-only grant is then the only one that can.
pub fn accounts(db: &Database, what: Reads) -> Result<Vec<MailAccount>, String> {
    let main = main_email(db).filter(|_| main_reads(db, what));
    Ok(others(store::list_accounts(db)?, main.as_deref()))
}

// Free includes Gmail and Calendar on one Google account; a second and any
// further mailbox is Pro (crate::plan). Free is ONE mailbox, whichever it is:
// the connected mailbox of the main Google account when there is one,
// otherwise the oldest connected mailbox. A user whose only mailbox is not
// the main account's keeps it in full. An extra mailbox is never deleted:
// without Pro it stays readable as synced and stops syncing.

/// The id of the mailbox Free includes, if any.
pub fn included_mailbox(db: &Database) -> Result<Option<String>, String> {
    use rusqlite::OptionalExtension;
    let main = main_email(db);
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    // `email` is COLLATE NOCASE.
    let of_main: Option<String> = match &main {
        Some(main) => conn
            .query_row("SELECT id FROM mail_accounts WHERE email = ?1 AND connected = 1", [main.trim()], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?,
        None => None,
    };
    if of_main.is_some() {
        return Ok(of_main);
    }
    conn.query_row("SELECT id FROM mail_accounts WHERE connected = 1 ORDER BY rowid LIMIT 1", [], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())
}

/// Whether the mailbox `account_id` is one Free does not include. With at
/// most one mailbox connected it never is.
pub fn needs_pro(db: &Database, account_id: &str) -> Result<bool, String> {
    Ok(included_mailbox(db)?.is_some_and(|included| included != account_id))
}

/// How many mailboxes are connected. With one or none, no mailbox is extra
/// and the plan need not be asked at all.
pub fn connected_count(db: &Database) -> Result<usize, String> {
    Ok(store::list_accounts(db)?.into_iter().filter(|a| a.connected).count())
}

/// Whether connecting `email` (as the mailbox `existing`, when it is one
/// already stored) would add a mailbox Free does not include: it does when
/// another mailbox is connected, unless this one is already the included
/// one or is the main Google account's own mailbox (which then becomes the
/// included one).
pub fn connection_needs_pro(db: &Database, email: &str, existing: Option<&str>) -> Result<bool, String> {
    if existing.is_some() && included_mailbox(db)?.as_deref() == existing {
        return Ok(false);
    }
    if main_email(db).is_some_and(|main| main.trim().eq_ignore_ascii_case(email.trim())) {
        return Ok(false);
    }
    let others = store::list_accounts(db)?
        .into_iter()
        .any(|a| a.connected && Some(a.id.as_str()) != existing && !a.email.eq_ignore_ascii_case(email.trim()));
    Ok(others)
}

/// Marks each mailbox Free does not include, for the app's lists.
pub fn mark_extra(db: &Database, accounts: &mut [MailAccount]) -> Result<(), String> {
    let included = included_mailbox(db)?;
    for account in accounts {
        account.extra = included.as_ref().is_some_and(|id| *id != account.id);
    }
    Ok(())
}

/// The additional mailboxes this account may still read live for `what`: all
/// of them with Pro, without it only the one Free includes (when it is one
/// of them).
fn usable(db: &Database, pro: bool, what: Reads) -> Result<Vec<MailAccount>, String> {
    let all = accounts(db, what)?;
    if pro {
        return Ok(all);
    }
    let included = included_mailbox(db)?;
    Ok(all.into_iter().filter(|a| included.as_deref() == Some(a.id.as_str())).collect())
}

fn others(accounts: Vec<MailAccount>, main: Option<&str>) -> Vec<MailAccount> {
    accounts
        .into_iter()
        .filter(|a| a.connected)
        .filter(|a| main.is_none_or(|m| !m.eq_ignore_ascii_case(&a.email)))
        .collect()
}

/// Sync each additional calendar for the window; returns the number of
/// events and one note per account that failed. Skipped while the Mail lock
/// is held (a sign-in waiting in the browser, say), like the background mail
/// sync, so a mailbox removed meanwhile cannot get its events back.
pub async fn sync_calendars(db: &Database, time_min: &str, time_max: &str) -> Result<(usize, Vec<String>), String> {
    let Some(_operation) = sync::try_operation() else {
        return Ok((0, vec![super::say(db, "Calendars of your other accounts will sync once the mail operation in progress has finished.", "其他帳戶的日曆會在郵件操作完成後同步。")]));
    };
    drop_events_the_main_calendar_holds(db)?;
    let mut count = 0;
    let mut problems = Vec::new();
    // With one mailbox connected nothing is extra, and /me is not asked.
    let pro = connected_count(db)? <= 1 || crate::plan::checked().await.has_pro();
    for account in usable(db, pro, Reads::Calendar)?.into_iter().filter(|a| a.calendar) {
        let fetched = async {
            let (_, token) = sync::mailbox_session(db, &account.id).await?;
            calendar::fetch_events_detailed(&token, time_min, time_max).await
        }
        .await;
        match fetched {
            Ok(fetched) => {
                count += fetched.events.len();
                calendar::save_to_db(db, &fetched, time_min, time_max, &account.id).map_err(|e| super::in_ui_language(db, e))?;
            }
            Err(e) => problems.push(format!("{}{}{}", account.email, super::say(db, ": ", "："), e)),
        }
    }
    Ok((count, problems))
}

/// The mailbox on the main account supplies its calendar only while the main
/// connection has no Calendar access. Once it has, the main calendar holds
/// those events: the mailbox's copies would never be refreshed again, and
/// each event would show twice.
fn drop_events_the_main_calendar_holds(db: &Database) -> Result<(), String> {
    let Some(main) = main_email(db).filter(|_| main_reads(db, Reads::Calendar)) else {
        return Ok(());
    };
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    // `email` is COLLATE NOCASE.
    conn.execute(
        "DELETE FROM calendar_events WHERE account_id IN (SELECT id FROM mail_accounts WHERE email = ?1)",
        [main.trim()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Events on every additional calendar in the window, one line each, for the
/// assistant's list_events. Read live, like the main account's.
pub async fn event_lines(db: &Database, time_min: &str, time_max: &str) -> Vec<String> {
    let mut lines = Vec::new();
    for account in usable(db, crate::plan::known().has_pro(), Reads::Calendar).unwrap_or_default().into_iter().filter(|a| a.calendar) {
        let events = async {
            let (_, token) = sync::mailbox_session(db, &account.id).await?;
            calendar::fetch_events(&token, time_min, time_max).await
        }
        .await;
        match events {
            Ok(events) => lines.extend(events.iter().map(|e| {
                format!(
                    "Account: {} | {}",
                    account.email,
                    crate::ai::tools::event_line(e, &chrono::Local),
                )
            })),
            Err(e) => lines.push(format!("Account: {} | Calendar unavailable: {}", account.email, e)),
        }
    }
    lines
}

/// Gmail search across every additional mailbox, one line per message.
pub async fn search_lines(db: &Database, query: &str) -> Vec<String> {
    let mut lines = Vec::new();
    for account in usable(db, crate::plan::known().has_pro(), Reads::Mail).unwrap_or_default() {
        let found = async {
            let (_, token) = sync::mailbox_session(db, &account.id).await?;
            gmail::search_messages(&token, query).await
        }
        .await;
        match found {
            Ok(messages) => lines.extend(messages.iter().map(|m| {
                format!(
                    "Account: {} | ID: {} | From: {} | Subject: {} | Date: {}",
                    account.email,
                    m.id,
                    m.sender.as_deref().unwrap_or("unknown"),
                    m.subject.as_deref().unwrap_or("(no subject)"),
                    m.received_at.as_deref().unwrap_or("unknown"),
                )
            })),
            Err(e) => lines.push(format!("Account: {} | Search unavailable: {}", account.email, e)),
        }
    }
    lines
}

/// One message's full text from the additional mailbox at `email`, or None
/// when `email` is not one (it is the main account's and the main connection
/// reads Gmail itself, or it is unknown).
pub async fn read_message(db: &Database, email: &str, message_id: &str) -> Option<Result<String, String>> {
    let account = usable(db, crate::plan::known().has_pro(), Reads::Mail)
        .ok()?
        .into_iter()
        .find(|a| a.email.eq_ignore_ascii_case(email.trim()))?;
    Some(
        async {
            let (_, token) = sync::mailbox_session(db, &account.id).await?;
            gmail::get_message_full(&token, message_id).await.map(|(_, text)| text)
        }
        .await,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(email: &str, connected: bool) -> MailAccount {
        MailAccount {
            id: email.into(),
            email: email.into(),
            connected,
            last_synced: None,
            next_page_token: None,
            message_count: 0,
            calendar: true,
            extra: false,
        }
    }

    /// The main account's mail and calendar are already read through the
    /// main connection; its mailbox must not be read a second time.
    #[test]
    fn the_main_account_and_disconnected_mailboxes_are_not_additional() {
        let all = vec![
            account("Me@Example.com", true),
            account("work@example.com", true),
            account("old@example.com", false),
        ];
        let emails: Vec<String> = others(all.clone(), Some("me@example.com")).into_iter().map(|a| a.email).collect();
        assert_eq!(emails, vec!["work@example.com"]);
        assert_eq!(others(all, None).len(), 2, "unknown main address: every connected mailbox");
    }

    fn set_main(db: &Database, email: &str) {
        db.conn.lock().unwrap().execute(
            "INSERT INTO user_preferences (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2",
            [MAIN_EMAIL_KEY, email],
        ).unwrap();
    }

    /// Free includes one Google mailbox: the main account's when it is a
    /// connected mailbox, otherwise the first one connected. Every other is extra.
    #[test]
    fn free_includes_the_main_accounts_mailbox_or_else_the_first_connected() {
        let db = crate::db::test_database();
        assert_eq!(included_mailbox(&db).unwrap(), None);
        assert!(!connection_needs_pro(&db, "first@example.com", None).unwrap(), "the first mailbox is free");
        store::upsert_account(&db, "a", "first@example.com", true).unwrap();
        store::upsert_account(&db, "b", "second@example.com", true).unwrap();

        // No main address: the oldest connected row.
        assert_eq!(included_mailbox(&db).unwrap().as_deref(), Some("a"));
        assert!(!needs_pro(&db, "a").unwrap() && needs_pro(&db, "b").unwrap());
        assert!(connection_needs_pro(&db, "third@example.com", None).unwrap(), "a second mailbox is Pro");
        assert!(!connection_needs_pro(&db, "First@Example.com", Some("a")).unwrap(), "reconnecting the included one is free");

        // The main account's own mailbox connected: that one, wherever it sits.
        set_main(&db, "Second@Example.com");
        assert_eq!(included_mailbox(&db).unwrap().as_deref(), Some("b"));
        assert!(needs_pro(&db, "a").unwrap() && !needs_pro(&db, "b").unwrap());
        assert!(connection_needs_pro(&db, "first@example.com", Some("a")).unwrap());
        assert!(!connection_needs_pro(&db, "second@example.com", None).unwrap());

        let mut listed = store::list_accounts(&db).unwrap();
        mark_extra(&db, &mut listed).unwrap();
        let extra: Vec<(&str, bool)> = listed.iter().map(|a| (a.id.as_str(), a.extra)).collect();
        assert_eq!(extra, [("a", true), ("b", false)]);

        // The main account's mailbox disconnected: the free one is the oldest still connected.
        store::upsert_account(&db, "b", "second@example.com", false).unwrap();
        assert_eq!(included_mailbox(&db).unwrap().as_deref(), Some("a"));
        assert!(!needs_pro(&db, "a").unwrap());
    }

    /// The review's case: the main Google account is one address and the only
    /// Mail mailbox is another. That mailbox is the free one, in full; only a
    /// second one is Pro.
    #[test]
    fn a_single_mailbox_that_is_not_the_main_account_is_the_free_one() {
        let db = crate::db::test_database();
        set_main(&db, "me@example.com");
        assert!(!connection_needs_pro(&db, "work@example.com", None).unwrap(), "a new free user with this setup is not refused");
        store::upsert_account(&db, "w", "work@example.com", true).unwrap();
        assert_eq!(included_mailbox(&db).unwrap().as_deref(), Some("w"));
        assert!(!needs_pro(&db, "w").unwrap(), "it syncs");
        assert!(!connection_needs_pro(&db, "work@example.com", Some("w")).unwrap(), "it reconnects");
        for what in [Reads::Mail, Reads::Calendar] {
            assert_eq!(usable(&db, false, what).unwrap().into_iter().map(|a| a.id).collect::<Vec<_>>(), ["w"], "live search and calendar");
        }
        let mut listed = store::list_accounts(&db).unwrap();
        mark_extra(&db, &mut listed).unwrap();
        assert!(!listed[0].extra);
        // Adding a second one is Pro.
        assert!(connection_needs_pro(&db, "other@example.com", None).unwrap());
        // A disconnected mailbox alone is not extra either.
        store::upsert_account(&db, "w", "work@example.com", false).unwrap();
        assert!(!needs_pro(&db, "w").unwrap());
        assert!(!connection_needs_pro(&db, "work@example.com", Some("w")).unwrap());
    }

    /// Without Pro the assistant no longer reads an extra mailbox live; the
    /// mail already synced stays in the Mail page.
    #[test]
    fn without_pro_only_the_included_mailbox_is_read_live() {
        let db = crate::db::test_database();
        store::upsert_account(&db, "a", "first@example.com", true).unwrap();
        store::upsert_account(&db, "b", "second@example.com", true).unwrap();
        let ids = |pro| usable(&db, pro, Reads::Mail).unwrap().into_iter().map(|a| a.id).collect::<Vec<_>>();
        assert_eq!(ids(true), ["a", "b"]);
        assert_eq!(ids(false), ["a"]);
        set_main(&db, "first@example.com");
        assert_eq!(ids(true), ["b"], "the main account is read through its own connection");
        assert!(ids(false).is_empty());
    }

    fn set_main_scopes(db: &Database, scopes: &[&str]) {
        db.conn.lock().unwrap().execute(
            "INSERT INTO user_preferences (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2",
            [MAIN_SCOPES_KEY, scopes.join(" ").as_str()],
        ).unwrap();
    }

    const PROFILE: &str = "https://www.googleapis.com/auth/userinfo.profile";

    /// The main account is linked for Calendar only, which is what the first
    /// connect asks for, and the same Google account is a mailbox on the Mail
    /// page. The main connection cannot read that mail, so the mailbox's own
    /// read-only grant does: the assistant can search and open it. The same
    /// holds for its calendar while the Calendar box was left unticked.
    #[test]
    fn the_main_accounts_mailbox_is_read_for_what_the_main_connection_cannot_read() {
        use crate::auth::google::{CALENDAR_EVENTS_SCOPE, GMAIL_SCOPE};
        let db = crate::db::test_database();
        store::upsert_account(&db, "m", "Me@Example.com", true).unwrap();
        store::upsert_account(&db, "w", "work@example.com", true).unwrap();
        set_main(&db, "me@example.com");
        let ids = |pro, what| usable(&db, pro, what).unwrap().into_iter().map(|a| a.id).collect::<Vec<_>>();

        // Linked before scopes were recorded: that grant covers both.
        assert_eq!(ids(true, Reads::Mail), ["w"]);
        assert_eq!(ids(true, Reads::Calendar), ["w"]);

        set_main_scopes(&db, &[CALENDAR_EVENTS_SCOPE, PROFILE]);
        assert_eq!(ids(true, Reads::Mail), ["m", "w"], "no Gmail on the main connection: its mailbox is read");
        assert_eq!(ids(false, Reads::Mail), ["m"], "and it is the mailbox Free includes");
        assert_eq!(ids(true, Reads::Calendar), ["w"], "its calendar still comes through the main connection");

        set_main_scopes(&db, &[PROFILE]);
        assert_eq!(ids(true, Reads::Calendar), ["m", "w"], "Calendar left unticked: the mailbox supplies it");
        assert_eq!(ids(false, Reads::Calendar), ["m"]);

        set_main_scopes(&db, &[CALENDAR_EVENTS_SCOPE, GMAIL_SCOPE, PROFILE]);
        assert_eq!(ids(true, Reads::Mail), ["w"], "the main connection reads both: never read twice");
        assert_eq!(ids(true, Reads::Calendar), ["w"]);
    }

    /// The scopes are read from the row auth::google writes. Its key is
    /// private to that file; this fails if the two ever disagree.
    #[test]
    fn the_main_scopes_are_read_from_the_row_the_sign_in_writes() {
        let recorded = format!("const GRANTED_SCOPES_KEY: &str = \"{MAIN_SCOPES_KEY}\";");
        assert!(include_str!("../auth/google.rs").contains(&recorded));
    }

    /// While the mailbox supplied the main account's calendar its events sit
    /// under the mailbox. Once Calendar is allowed on the main connection the
    /// same events arrive there, and the mailbox's copies must go: nothing
    /// would refresh them, and every event would show twice.
    #[test]
    fn the_mailboxs_copy_of_the_main_calendar_goes_once_the_main_connection_reads_it() {
        use crate::auth::google::CALENDAR_EVENTS_SCOPE;
        let db = crate::db::test_database();
        store::upsert_account(&db, "m", "Me@Example.com", true).unwrap();
        store::upsert_account(&db, "w", "work@example.com", true).unwrap();
        set_main(&db, "me@example.com");
        for (account, event) in [("m", "e1"), ("w", "e2"), (calendar::MAIN_ACCOUNT, "e3")] {
            db.conn.lock().unwrap().execute(
                "INSERT INTO calendar_events (account_id, google_id, summary, start_time, end_time)
                 VALUES (?1, ?2, 'meeting', '2026-12-24T09:00:00Z', '2026-12-24T10:00:00Z')",
                [account, event],
            ).unwrap();
        }
        let stored = || {
            let conn = db.conn.lock().unwrap();
            let mut rows = conn.prepare("SELECT google_id FROM calendar_events ORDER BY google_id").unwrap();
            let ids = rows.query_map([], |r| r.get::<_, String>(0)).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
            ids
        };

        set_main_scopes(&db, &[PROFILE]);
        drop_events_the_main_calendar_holds(&db).unwrap();
        assert_eq!(stored(), ["e1", "e2", "e3"], "the mailbox is the only source of the main calendar");

        set_main_scopes(&db, &[CALENDAR_EVENTS_SCOPE, PROFILE]);
        drop_events_the_main_calendar_holds(&db).unwrap();
        assert_eq!(stored(), ["e2", "e3"], "only the copies under the main account's mailbox go");
    }

    #[test]
    fn the_main_address_is_read_back_once_stored() {
        let db = crate::db::test_database();
        assert_eq!(main_email(&db), None);
        db.conn.lock().unwrap().execute(
            "INSERT INTO user_preferences (key, value) VALUES (?1, 'me@example.com')",
            [MAIN_EMAIL_KEY],
        ).unwrap();
        assert_eq!(main_email(&db).as_deref(), Some("me@example.com"));
    }
}
