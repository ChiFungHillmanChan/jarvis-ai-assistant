use crate::auth::google::GoogleAuth;
use crate::db::Database;
use crate::integrations::gmail;
use serde::Serialize;
use std::sync::Arc;
use tauri::State;

#[derive(Serialize)]
pub struct EmailSummary { pub id: i64, pub gmail_id: String, pub subject: Option<String>, pub sender: String, pub snippet: Option<String>, pub is_read: bool, pub is_spam: bool, pub received_at: String }

#[derive(Serialize)]
pub struct EmailStats { pub unread: i64, pub total: i64, pub spam: i64 }

#[derive(Serialize)]
pub struct EmailRule {
    pub id: i64,
    pub sender: String,
    pub archive_count: i64,
    pub rule_status: String,
}

/// Archived mail is excluded everywhere it is counted or listed, so archiving
/// has a visible effect. Shared with the test below so the filter cannot drift.
const EMAIL_LIST_QUERY: &str = "SELECT id, gmail_id, subject, sender, snippet, is_read, is_spam, received_at \
     FROM emails WHERE is_archived = 0 ORDER BY received_at DESC LIMIT ?1";

#[tauri::command]
pub fn get_emails(db: State<Arc<Database>>, limit: Option<u32>) -> Result<Vec<EmailSummary>, String> {
    let limit = limit.unwrap_or(50);
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn.prepare(EMAIL_LIST_QUERY).map_err(|e| e.to_string())?;
    let emails = stmt.query_map(rusqlite::params![limit], |row| {
        Ok(EmailSummary { id: row.get(0)?, gmail_id: row.get(1)?, subject: row.get(2)?, sender: row.get(3)?, snippet: row.get(4)?, is_read: row.get::<_, i32>(5)? != 0, is_spam: row.get::<_, i32>(6)? != 0, received_at: row.get(7)? })
    }).map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    Ok(emails)
}

/// What the Assistant's mail commands return while Gmail is off for it.
const GMAIL_NOT_CONNECTED: &str = "Gmail is not connected for the Assistant. Choose Connect Gmail in Settings > Assistant Google.";

#[tauri::command]
pub async fn sync_emails(db: State<'_, Arc<Database>>, auth: State<'_, Arc<GoogleAuth>>) -> Result<String, String> {
    let token = auth.ensure_access_token().await?;
    if !auth.gmail_granted() {
        return Err(GMAIL_NOT_CONNECTED.to_string());
    }
    // The detailed form, because `save_to_db` reconciles the local mirror
    // against the batch and must not archive mail that a failed detail fetch
    // merely dropped from it.
    let fetched = match gmail::fetch_inbox_detailed(&token, 20).await {
        Ok(f) => f,
        // Backstop, matching the scheduler's sync job: `ensure_access_token`
        // now refreshes before the token expires, but a token Google
        // invalidates early still has to be recovered rather than surfaced to
        // the user as a bare "UNAUTHORIZED".
        Err(ref e) if e == "UNAUTHORIZED" => {
            auth.refresh_access_token().await?;
            let refreshed = auth.get_access_token().ok_or("No token after refresh")?;
            gmail::fetch_inbox_detailed(&refreshed, 20).await?
        }
        Err(e) => return Err(e),
    };
    let count = fetched.messages.len();
    gmail::save_to_db(&db, &fetched)?;
    Ok(format!("Synced {} emails", count))
}

/// Called after archiving an email -- increments the sender's archive count
/// and promotes to 'suggested' when threshold (3) is reached
fn track_archive(db: &Database, sender: &str) -> Result<(), String> {
    // A message saved without a sender teaches no rule: one on the empty
    // sender would archive every such message, whoever sent it.
    if sender.is_empty() {
        return Ok(());
    }
    let conn = db.conn.lock().map_err(|e| e.to_string())?;

    // Upsert: increment count or insert new
    conn.execute(
        "INSERT INTO email_rules (sender, archive_count, updated_at)
         VALUES (?1, 1, datetime('now'))
         ON CONFLICT(sender) DO UPDATE SET
            archive_count = archive_count + 1,
            updated_at = datetime('now')",
        rusqlite::params![sender],
    ).map_err(|e| e.to_string())?;

    // Promote to 'suggested' if count >= 3 and still 'pending'
    conn.execute(
        "UPDATE email_rules SET rule_status = 'suggested', updated_at = datetime('now')
         WHERE sender = ?1 AND archive_count >= 3 AND rule_status = 'pending'",
        rusqlite::params![sender],
    ).map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
pub async fn archive_email(
    auth: State<'_, Arc<GoogleAuth>>,
    db: State<'_, Arc<Database>>,
    gmail_id: String,
) -> Result<(), String> {
    let token = auth.ensure_access_token().await?;
    if !auth.gmail_granted() {
        return Err(GMAIL_NOT_CONNECTED.to_string());
    }
    gmail::archive_message(&token, &gmail_id).await?;

    // Mirror the archive locally, otherwise the message stays on screen and
    // the wedge's primary action looks like it did nothing.
    {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE emails SET is_archived = 1 WHERE gmail_id = ?1",
            rusqlite::params![gmail_id],
        )
        .map_err(|e| e.to_string())?;
    }

    // Track sender for rule learning
    let sender = {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT sender FROM emails WHERE gmail_id = ?1",
            rusqlite::params![gmail_id], |row| row.get::<_, String>(0),
        ).ok()
    };
    if let Some(sender) = sender {
        track_archive(&db, &sender)?;
    }

    Ok(())
}

#[tauri::command]
pub fn get_email_stats(db: State<Arc<Database>>) -> Result<EmailStats, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    let unread: i64 = conn.query_row("SELECT COUNT(*) FROM emails WHERE is_read = 0 AND is_archived = 0", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    let total: i64 = conn.query_row("SELECT COUNT(*) FROM emails WHERE is_archived = 0", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    let spam: i64 = conn.query_row("SELECT COUNT(*) FROM emails WHERE is_spam = 1 AND is_archived = 0", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    Ok(EmailStats { unread, total, spam })
}

#[tauri::command]
pub fn get_suggested_rules(db: State<Arc<Database>>) -> Result<Vec<EmailRule>, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn.prepare(
        "SELECT id, sender, archive_count, rule_status FROM email_rules
         WHERE rule_status = 'suggested' ORDER BY archive_count DESC"
    ).map_err(|e| e.to_string())?;

    let rules = stmt.query_map([], |row| {
        Ok(EmailRule { id: row.get(0)?, sender: row.get(1)?, archive_count: row.get(2)?, rule_status: row.get(3)? })
    }).map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;

    Ok(rules)
}

#[tauri::command]
pub fn accept_email_rule(db: State<Arc<Database>>, rule_id: i64) -> Result<(), String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE email_rules SET rule_status = 'active', updated_at = datetime('now') WHERE id = ?1",
        rusqlite::params![rule_id],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn dismiss_email_rule(db: State<Arc<Database>>, rule_id: i64) -> Result<(), String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "UPDATE email_rules SET rule_status = 'dismissed', updated_at = datetime('now') WHERE id = ?1",
        rusqlite::params![rule_id],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn get_active_rules(db: State<Arc<Database>>) -> Result<Vec<EmailRule>, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn.prepare(
        "SELECT id, sender, archive_count, rule_status FROM email_rules
         WHERE rule_status = 'active' ORDER BY sender ASC"
    ).map_err(|e| e.to_string())?;

    let rules = stmt.query_map([], |row| {
        Ok(EmailRule { id: row.get(0)?, sender: row.get(1)?, archive_count: row.get(2)?, rule_status: row.get(3)? })
    }).map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;

    Ok(rules)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    /// The list query must exclude archived rows. Without this the wedge's
    /// primary action -- archiving -- has no visible effect at all.
    #[test]
    fn archived_mail_leaves_the_list() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE emails (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 gmail_id TEXT UNIQUE NOT NULL,
                 subject TEXT,
                 sender TEXT NOT NULL,
                 snippet TEXT,
                 is_read INTEGER DEFAULT 0,
                 is_spam INTEGER DEFAULT 0,
                 received_at TEXT NOT NULL,
                 is_archived INTEGER NOT NULL DEFAULT 0);
             INSERT INTO emails (gmail_id, sender, received_at, is_archived)
                 VALUES ('kept', 'a@b.c', '2026-07-26', 0),
                        ('archived', 'a@b.c', '2026-07-26', 1);",
        )
        .unwrap();

        let mut stmt = conn.prepare(EMAIL_LIST_QUERY).unwrap();
        let ids: Vec<String> = stmt
            .query_map(rusqlite::params![50], |r| r.get::<_, String>(1))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();

        assert_eq!(ids, vec!["kept".to_string()], "archived mail must not be listed");
    }

    /// A message with no sender header is stored with an empty sender.
    /// Archiving it must not start a rule for "nobody".
    #[test]
    fn archiving_mail_without_a_sender_learns_no_rule() {
        let db = crate::db::test_database();
        let rules = || -> i64 { db.conn.lock().unwrap().query_row("SELECT COUNT(*) FROM email_rules", [], |r| r.get(0)).unwrap() };
        track_archive(&db, "").unwrap();
        assert_eq!(rules(), 0);
        track_archive(&db, "news@example.com").unwrap();
        assert_eq!(rules(), 1);
    }

    /// `received_at` is compared with bytewise TEXT collation, so it must be
    /// normalised to a chronologically-sortable form before it is stored.
    /// These two headers fall on different weekdays -- "Sun" sorts before
    /// "Wed" bytewise even though the Sunday is chronologically later -- so a
    /// raw-header sort would put the older message first. Normalised RFC 3339
    /// values must sort correctly regardless of weekday name.
    #[test]
    fn two_headers_from_different_weekdays_sort_chronologically() {
        let earlier = gmail::normalise_received_at(None, Some("Wed, 2 Sep 2026 09:00:00 +0000"))
            .unwrap();
        let later = gmail::normalise_received_at(None, Some("Sun, 6 Sep 2026 09:00:00 +0000"))
            .unwrap();

        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE emails (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 gmail_id TEXT UNIQUE NOT NULL,
                 subject TEXT,
                 sender TEXT NOT NULL,
                 snippet TEXT,
                 is_read INTEGER DEFAULT 0,
                 is_spam INTEGER DEFAULT 0,
                 received_at TEXT NOT NULL,
                 is_archived INTEGER NOT NULL DEFAULT 0);",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO emails (gmail_id, sender, received_at, is_archived) VALUES (?1, 'a@b.c', ?2, 0)",
            rusqlite::params!["earlier", earlier],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO emails (gmail_id, sender, received_at, is_archived) VALUES (?1, 'a@b.c', ?2, 0)",
            rusqlite::params!["later", later],
        )
        .unwrap();

        let mut stmt = conn.prepare(EMAIL_LIST_QUERY).unwrap();
        let ids: Vec<String> = stmt
            .query_map(rusqlite::params![50], |r| r.get::<_, String>(1))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();

        assert_eq!(
            ids,
            vec!["later".to_string(), "earlier".to_string()],
            "newest message must sort first regardless of weekday name"
        );
    }
}
