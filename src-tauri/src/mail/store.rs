use super::models::*;
use crate::{db::Database, integrations::gmail::GmailMessage};
use rusqlite::{params, Connection, OptionalExtension, Row};

fn err(e: impl std::fmt::Display) -> String {
    format!("本機電郵資料操作失敗：{e}")
}
fn required(changed: usize) -> Result<(), String> {
    if changed == 0 {
        Err("找不到指定資料，請重新整理。".into())
    } else {
        Ok(())
    }
}
fn text(value: &str, max: usize, allow_empty: bool) -> Result<&str, String> {
    let value = value.trim();
    if (!allow_empty && value.is_empty()) || value.chars().count() > max {
        return Err(format!("內容不可留空或超過 {max} 字。"));
    }
    Ok(value)
}
const ACCOUNT_SELECT: &str = "SELECT a.id,a.email,a.connected,a.last_synced,a.next_page_token,(SELECT COUNT(*) FROM mail_messages m WHERE m.account_id=a.id),a.calendar FROM mail_accounts a";
fn account_row(r: &Row<'_>) -> rusqlite::Result<MailAccount> {
    Ok(MailAccount {
        id: r.get(0)?,
        email: r.get(1)?,
        connected: r.get(2)?,
        last_synced: r.get(3)?,
        next_page_token: r.get(4)?,
        message_count: r.get(5)?,
        calendar: r.get(6)?,
        extra: false,
    })
}
pub fn get_account(db: &Database, id: &str) -> Result<MailAccount, String> {
    db.conn
        .lock()
        .map_err(err)?
        .query_row(
            &format!("{ACCOUNT_SELECT} WHERE a.id=?1"),
            [id],
            account_row,
        )
        .map_err(err)
}
pub fn list_accounts(db: &Database) -> Result<Vec<MailAccount>, String> {
    let conn = db.conn.lock().map_err(err)?;
    let mut stmt = conn
        .prepare(&format!("{ACCOUNT_SELECT} ORDER BY a.email"))
        .map_err(err)?;
    let rows = stmt
        .query_map([], account_row)
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(rows)
}
pub fn find_account_by_email(db: &Database, email: &str) -> Result<Option<MailAccount>, String> {
    db.conn
        .lock()
        .map_err(err)?
        .query_row(
            &format!("{ACCOUNT_SELECT} WHERE a.email=?1"),
            [email],
            account_row,
        )
        .optional()
        .map_err(err)
}
pub fn upsert_account(
    db: &Database,
    id: &str,
    email: &str,
    connected: bool,
) -> Result<MailAccount, String> {
    let email = text(email, 320, false)?;
    db.conn.lock().map_err(err)?.execute("INSERT INTO mail_accounts(id,email,connected) VALUES (?1,?2,?3) ON CONFLICT(id) DO UPDATE SET email=excluded.email,connected=excluded.connected",params![id,email,connected]).map_err(err)?;
    get_account(db, id)
}
/// A disconnected mailbox also loses its calendar: with no credential to
/// refresh it, its events would stay on the Calendar page going stale.
pub fn set_connected(db: &Database, id: &str, connected: bool) -> Result<(), String> {
    let mut conn = db.conn.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    required(
        tx.execute(
            "UPDATE mail_accounts SET connected=?2,calendar=calendar AND ?2 WHERE id=?1",
            params![id, connected],
        )
        .map_err(err)?,
    )?;
    if !connected {
        tx.execute("DELETE FROM calendar_events WHERE account_id=?1", [id]).map_err(err)?;
    }
    tx.commit().map_err(err)
}
/// Whether the mailbox's credential carries Calendar access. Without it the
/// account's events are dropped instead of left to go stale.
pub fn set_calendar(db: &Database, id: &str, calendar: bool) -> Result<(), String> {
    let mut conn = db.conn.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    required(tx.execute("UPDATE mail_accounts SET calendar=?2 WHERE id=?1", params![id, calendar]).map_err(err)?)?;
    if !calendar {
        tx.execute("DELETE FROM calendar_events WHERE account_id=?1", [id]).map_err(err)?;
    }
    tx.commit().map_err(err)
}
/// Remove local copies of messages deleted, trashed or marked spam in Gmail.
/// Their triage and follow-ups go with them; notes that cite them are kept.
pub fn delete_messages(db: &Database, account_id: &str, provider_ids: &[String]) -> Result<usize, String> {
    let mut conn = db.conn.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    let mut removed = 0;
    for id in provider_ids {
        removed += tx
            .execute("DELETE FROM mail_messages WHERE account_id=?1 AND provider_id=?2", params![account_id, id])
            .map_err(err)?;
    }
    tx.commit().map_err(err)?;
    Ok(removed)
}
pub fn delete_account(db: &Database, id: &str) -> Result<(), String> {
    let mut conn = db.conn.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    // Explicit local deletion also removes notes sourced from that account.
    tx.execute("DELETE FROM mail_memories WHERE source_message_id IN (SELECT id FROM mail_messages WHERE account_id=?1)",[id]).map_err(err)?;
    tx.execute("DELETE FROM calendar_events WHERE account_id=?1", [id]).map_err(err)?;
    required(
        tx.execute("DELETE FROM mail_accounts WHERE id=?1", [id])
            .map_err(err)?,
    )?;
    tx.commit().map_err(err)
}
/// `touch_last_synced` must be true only when everything since the previous
/// last_synced is stored: the next normal sync lists mail from there, so
/// moving it early (after "load older", say) silently skips new mail.
pub fn finish_sync(
    db: &Database,
    id: &str,
    next_page_token: Option<&str>,
    advance_cursor: bool,
    touch_last_synced: bool,
) -> Result<(), String> {
    required(db.conn.lock().map_err(err)?.execute("UPDATE mail_accounts SET last_synced=CASE WHEN ?4 THEN datetime('now') ELSE last_synced END,next_page_token=CASE WHEN ?3 THEN ?2 ELSE next_page_token END WHERE id=?1",params![id,next_page_token,advance_cursor,touch_last_synced]).map_err(err)?)
}

/// Refresh Gmail's read and inbox state for a message already stored.
pub fn update_labels(db: &Database, account_id: &str, provider_id: &str, is_read: bool, is_inbox: bool) -> Result<(), String> {
    db.conn.lock().map_err(err)?
        .execute("UPDATE mail_messages SET is_read=?3,is_inbox=?4 WHERE account_id=?1 AND provider_id=?2", params![account_id, provider_id, is_read, is_inbox])
        .map_err(err)?;
    Ok(())
}

/// Gmail's history cursor for this account, if a complete sync has set one.
pub fn history_id(db: &Database, account_id: &str) -> Result<Option<String>, String> {
    db.conn.lock().map_err(err)?
        .query_row("SELECT history_id FROM mail_accounts WHERE id=?1", [account_id], |r| r.get(0))
        .map_err(err)
}
/// Set only once everything up to `history_id` is stored; None drops an
/// expired cursor so the next sync falls back to the date window.
pub fn set_history_id(db: &Database, account_id: &str, history_id: Option<&str>) -> Result<(), String> {
    required(db.conn.lock().map_err(err)?
        .execute("UPDATE mail_accounts SET history_id=?2 WHERE id=?1", params![account_id, history_id])
        .map_err(err)?)
}
/// Seconds since a complete window first failed to download a message,
/// starting the clock now if this is the first such sync.
pub fn retrying_for(db: &Database, account_id: &str) -> Result<i64, String> {
    let conn = db.conn.lock().map_err(err)?;
    conn.execute("UPDATE mail_accounts SET retry_since=COALESCE(retry_since,datetime('now')) WHERE id=?1", [account_id]).map_err(err)?;
    conn.query_row("SELECT CAST(strftime('%s','now') AS INTEGER)-CAST(strftime('%s',retry_since) AS INTEGER) FROM mail_accounts WHERE id=?1", [account_id], |r| r.get(0))
        .map_err(err)
}
pub fn clear_retry(db: &Database, account_id: &str) -> Result<(), String> {
    db.conn.lock().map_err(err)?
        .execute("UPDATE mail_accounts SET retry_since=NULL WHERE id=?1", [account_id])
        .map_err(err)?;
    Ok(())
}
/// Apply read and inbox changes reported by Gmail history. None leaves that
/// flag as stored.
pub fn apply_label_changes(db: &Database, account_id: &str, changes: &[(String, Option<bool>, Option<bool>)]) -> Result<(), String> {
    let mut conn = db.conn.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    for (provider_id, is_read, is_inbox) in changes {
        tx.execute("UPDATE mail_messages SET is_read=COALESCE(?3,is_read),is_inbox=COALESCE(?4,is_inbox) WHERE account_id=?1 AND provider_id=?2",
            params![account_id, provider_id, is_read, is_inbox]).map_err(err)?;
    }
    tx.commit().map_err(err)
}

/// The user's "handled" / "needs attention" override for one message.
pub fn set_attention(db: &Database, message_id: i64, attention: bool) -> Result<(), String> {
    required(db.conn.lock().map_err(err)?
        .execute("UPDATE mail_triage SET attention=?2 WHERE message_id=?1", params![message_id, attention])
        .map_err(err)?)
}
pub fn save_messages(
    db: &Database,
    account_id: &str,
    rows: &[(GmailMessage, String)],
) -> Result<usize, String> {
    let mut conn = db.conn.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    for (m, body) in rows {
        let attachments = serde_json::to_string(&m.attachments).map_err(err)?;
        tx.execute("INSERT INTO mail_messages(account_id,provider_id,thread_id,subject,sender,snippet,body,is_read,is_inbox,received_at,attachments)
          VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
          ON CONFLICT(account_id,provider_id) DO UPDATE SET thread_id=excluded.thread_id,subject=excluded.subject,sender=excluded.sender,snippet=excluded.snippet,body=excluded.body,is_read=excluded.is_read,is_inbox=excluded.is_inbox,received_at=excluded.received_at,attachments=excluded.attachments,saved_at=datetime('now')",
          params![account_id,m.id,m.thread_id,m.subject.as_deref().unwrap_or(""),m.sender.as_deref().unwrap_or(""),m.snippet.as_deref().unwrap_or(""),body,m.is_read,m.label_ids.iter().any(|l|l=="INBOX"),m.received_at.as_deref().unwrap_or(""),attachments]).map_err(err)?;
    }
    tx.commit().map_err(err)?;
    Ok(rows.len())
}
const MESSAGE_COLUMNS: &str =
    "m.id,m.account_id,a.email,m.provider_id,m.thread_id,m.subject,m.sender,m.snippet,m.attachments";
/// Appended after `m.received_at` in every message query; message_row reads
/// them from index 13. The last column is the earliest open follow-up date.
const TRIAGE_COLUMNS: &str = ",t.category,t.category_confidence,t.needs_reply,t.action_required,t.has_date,t.importance,t.sent_by_owner,t.attention,t.summary,t.decided_by,(SELECT MIN(i.due_date) FROM mail_items i WHERE i.message_id=m.id AND i.status='open' AND i.due_date IS NOT NULL)";
const TRIAGE_JOIN: &str = " LEFT JOIN mail_triage t ON t.message_id=m.id";
fn triage_from_row(r: &Row<'_>) -> rusqlite::Result<Option<MailTriage>> {
    let Some(category) = r.get::<_, Option<String>>(13)? else { return Ok(None) };
    Ok(Some(MailTriage {
        category,
        category_confidence: r.get(14)?,
        needs_reply: r.get(15)?,
        action_required: r.get(16)?,
        has_date: r.get(17)?,
        importance: r.get(18)?,
        sent_by_owner: r.get(19)?,
        attention: r.get(20)?,
        summary: r.get(21)?,
        decided_by: r.get(22)?,
    }))
}
fn message_row(r: &Row<'_>) -> rusqlite::Result<MailMessage> {
    Ok(MailMessage {
        triage: triage_from_row(r)?,
        next_due: r.get(23)?,
        id: r.get(0)?,
        account_id: r.get(1)?,
        account_email: r.get(2)?,
        provider_id: r.get(3)?,
        thread_id: r.get(4)?,
        subject: r.get(5)?,
        sender: r.get(6)?,
        snippet: r.get(7)?,
        attachments: r.get::<_, Option<String>>(8)?.map(|json| serde_json::from_str(&json).unwrap_or_default()),
        body: r.get(9)?,
        is_read: r.get(10)?,
        is_inbox: r.get(11)?,
        received_at: r.get(12)?,
    })
}
pub fn get_message(db: &Database, id: i64) -> Result<MailMessage, String> {
    db.conn.lock().map_err(err)?.query_row(&format!("SELECT {MESSAGE_COLUMNS},m.body,m.is_read,m.is_inbox,m.received_at{TRIAGE_COLUMNS} FROM mail_messages m JOIN mail_accounts a ON a.id=m.account_id{TRIAGE_JOIN} WHERE m.id=?1"),[id],message_row).map_err(err)
}
/// `view` narrows the list to a smart view: "attention", "due", "untriaged"
/// or one of MAIL_CATEGORIES. Anything else is rejected.
pub fn list_messages(
    db: &Database,
    account_id: Option<&str>,
    group_id: Option<i64>,
    query: &str,
    offset: u32,
    view: Option<&str>,
) -> Result<MailPage, String> {
    if let Some(view) = view {
        if !["attention", "due", "untriaged"].contains(&view) && !MAIL_CATEGORIES.contains(&view) {
            return Err("未知的郵件分類。".into());
        }
    }
    let query = text(query, 500, true)?;
    let pattern = format!(
        "%{}%",
        query
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_")
    );
    let filter=format!("FROM mail_messages m JOIN mail_accounts a ON a.id=m.account_id{TRIAGE_JOIN} WHERE (?1 IS NULL OR m.account_id=?1) AND (?2 IS NULL OR EXISTS(SELECT 1 FROM mail_group_members gm WHERE gm.group_id=?2 AND gm.message_id=m.id)) AND (?3='%%' OR m.subject LIKE ?3 ESCAPE '\\' OR m.sender LIKE ?3 ESCAPE '\\' OR m.body LIKE ?3 ESCAPE '\\' OR m.snippet LIKE ?3 ESCAPE '\\' OR t.summary LIKE ?3 ESCAPE '\\') AND (?5 IS NULL OR (?5='attention' AND t.attention=1) OR (?5='untriaged' AND t.message_id IS NULL) OR (?5='due' AND EXISTS(SELECT 1 FROM mail_items i WHERE i.message_id=m.id AND i.status='open')) OR t.category=?5)");
    let conn = db.conn.lock().map_err(err)?;
    // A search matches against every message body. Counting all the matches
    // would scan the bodies a second time on each keystroke, so a search
    // reads one extra row to tell whether another page exists instead.
    let total = if query.is_empty() {
        // SQLite counts parameters up to the highest index (?5), so the count
        // statement takes all five even though it never reads the offset.
        Some(
            conn.query_row(
                &format!("SELECT COUNT(*) {filter}"),
                params![account_id, group_id, pattern, offset, view],
                |r| r.get(0),
            )
            .map_err(err)?,
        )
    } else {
        None
    };
    let mut stmt=conn.prepare(&format!("SELECT {MESSAGE_COLUMNS},NULL,m.is_read,m.is_inbox,m.received_at{TRIAGE_COLUMNS} {filter} ORDER BY m.received_at DESC,m.id DESC LIMIT 51 OFFSET ?4")).map_err(err)?;
    let mut messages = stmt
        .query_map(params![account_id, group_id, pattern, offset, view], message_row)
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    let has_more = messages.len() > 50;
    messages.truncate(50);
    Ok(MailPage { messages, total, has_more })
}
const GROUP_SELECT: &str="SELECT g.id,g.name,g.instructions,(SELECT COUNT(*) FROM mail_group_members gm WHERE gm.group_id=g.id) FROM mail_groups g";
fn group_row(r: &Row<'_>) -> rusqlite::Result<MailGroup> {
    Ok(MailGroup {
        id: r.get(0)?,
        name: r.get(1)?,
        instructions: r.get(2)?,
        message_count: r.get(3)?,
    })
}
fn get_group_conn(conn: &Connection, id: i64) -> Result<MailGroup, String> {
    conn.query_row(&format!("{GROUP_SELECT} WHERE g.id=?1"), [id], group_row)
        .map_err(err)
}
pub fn list_groups(db: &Database) -> Result<Vec<MailGroup>, String> {
    let conn = db.conn.lock().map_err(err)?;
    let mut stmt = conn
        .prepare(&format!("{GROUP_SELECT} ORDER BY g.name"))
        .map_err(err)?;
    let rows = stmt
        .query_map([], group_row)
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(rows)
}
pub fn save_group(
    db: &Database,
    id: Option<i64>,
    name: &str,
    instructions: &str,
) -> Result<MailGroup, String> {
    let name = text(name, 100, false)?;
    let instructions = text(instructions, 8000, true)?;
    let conn = db.conn.lock().map_err(err)?;
    let id = if let Some(id) = id {
        required(conn.execute("UPDATE mail_groups SET name=?2,instructions=?3,updated_at=datetime('now') WHERE id=?1",params![id,name,instructions]).map_err(err)?)?;
        id
    } else {
        conn.execute(
            "INSERT INTO mail_groups(name,instructions) VALUES (?1,?2)",
            params![name, instructions],
        )
        .map_err(err)?;
        conn.last_insert_rowid()
    };
    get_group_conn(&conn, id)
}
pub fn delete_group(db: &Database, id: i64) -> Result<(), String> {
    required(
        db.conn
            .lock()
            .map_err(err)?
            .execute("DELETE FROM mail_groups WHERE id=?1", [id])
            .map_err(err)?,
    )
}
pub fn set_group_members(
    db: &Database,
    group_id: i64,
    message_ids: &[i64],
    add: bool,
) -> Result<(), String> {
    if message_ids.is_empty() || message_ids.len() > 500 {
        return Err("請選擇 1 至 500 封郵件。".into());
    }
    let mut conn = db.conn.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    get_group_conn(&tx, group_id)?;
    for id in message_ids {
        if add {
            tx.execute("INSERT INTO mail_group_members(group_id,message_id) VALUES (?1,?2) ON CONFLICT(group_id,message_id) DO NOTHING",params![group_id,id]).map_err(err)?;
        } else {
            tx.execute(
                "DELETE FROM mail_group_members WHERE group_id=?1 AND message_id=?2",
                params![group_id, id],
            )
            .map_err(err)?;
        }
    }
    tx.commit().map_err(err)
}
const MEMORY_SELECT:&str="SELECT id,group_id,content,kind,source_message_id,expires_at,status,updated_at FROM mail_memories";
fn memory_row(r: &Row<'_>) -> rusqlite::Result<MailMemory> {
    Ok(MailMemory {
        id: r.get(0)?,
        group_id: r.get(1)?,
        content: r.get(2)?,
        kind: r.get(3)?,
        source_message_id: r.get(4)?,
        expires_at: r.get(5)?,
        status: r.get(6)?,
        updated_at: r.get(7)?,
    })
}
pub fn list_memories(db: &Database, group_id: i64) -> Result<Vec<MailMemory>, String> {
    let conn = db.conn.lock().map_err(err)?;
    get_group_conn(&conn, group_id)?;
    let mut stmt = conn
        .prepare(&format!(
            "{MEMORY_SELECT} WHERE group_id=?1 ORDER BY id DESC"
        ))
        .map_err(err)?;
    let rows = stmt
        .query_map([group_id], memory_row)
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(rows)
}
pub fn save_memory(db: &Database, input: &MailMemoryInput) -> Result<MailMemory, String> {
    let content = text(&input.content, 2000, false)?;
    if !["fact", "preference", "commitment"].contains(&input.kind.as_str())
        || !["active", "done"].contains(&input.status.as_str())
    {
        return Err("記憶種類或狀態不正確。".into());
    }
    let expires = input.expires_at.as_deref().filter(|s| !s.is_empty());
    if let Some(date) = expires {
        if date.len() != 10
            || chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")
                .map(|d| d.to_string() != date)
                .unwrap_or(true)
        {
            return Err("到期日請使用 YYYY-MM-DD 格式。".into());
        }
    }
    let conn = db.conn.lock().map_err(err)?;
    get_group_conn(&conn, input.group_id)?;
    if let Some(source) = input.source_message_id {
        let valid:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM mail_group_members WHERE group_id=?1 AND message_id=?2)",params![input.group_id,source],|r|r.get(0)).map_err(err)?;
        if !valid {
            return Err("來源郵件必須屬於此群組。".into());
        }
    }
    let id = if let Some(id) = input.id {
        required(conn.execute("UPDATE mail_memories SET content=?3,kind=?4,source_message_id=?5,expires_at=?6,status=?7,updated_at=datetime('now') WHERE id=?1 AND group_id=?2",params![id,input.group_id,content,input.kind,input.source_message_id,expires,input.status]).map_err(err)?)?;
        id
    } else {
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM mail_memories WHERE group_id=?1",
                [input.group_id],
                |r| r.get(0),
            )
            .map_err(err)?;
        if count >= 200 {
            return Err("每組最多儲存 200 條記憶，請先整理。".into());
        }
        conn.execute("INSERT INTO mail_memories(group_id,content,kind,source_message_id,expires_at,status) VALUES (?1,?2,?3,?4,?5,?6)",params![input.group_id,content,input.kind,input.source_message_id,expires,input.status]).map_err(err)?;
        conn.last_insert_rowid()
    };
    conn.query_row(&format!("{MEMORY_SELECT} WHERE id=?1"), [id], memory_row)
        .map_err(err)
}
pub fn delete_memory(db: &Database, id: i64) -> Result<(), String> {
    required(
        db.conn
            .lock()
            .map_err(err)?
            .execute("DELETE FROM mail_memories WHERE id=?1", [id])
            .map_err(err)?,
    )
}
fn settings_conn(conn: &Connection) -> Result<MailSettings, String> {
    conn.query_row(
        "SELECT processing_mode,local_model,bedrock_model,openai_model FROM mail_settings WHERE id=1",
        [],
        |r| {
            Ok(MailSettings {
                processing_mode: r.get(0)?,
                local_model: r.get(1)?,
                bedrock_model: r.get(2)?,
                openai_model: r.get(3)?,
            })
        },
    )
    .map_err(err)
}
pub fn settings(db: &Database) -> Result<MailSettings, String> {
    let conn = db.conn.lock().map_err(err)?;
    settings_conn(&conn)
}
pub fn save_settings(db: &Database, input: &MailSettings) -> Result<(), String> {
    let (local, bedrock, openai) = validated_settings(input)?;
    db.conn.lock().map_err(err)?.execute("UPDATE mail_settings SET processing_mode=?1,local_model=?2,bedrock_model=?3,openai_model=?4 WHERE id=1",params![input.processing_mode,local,bedrock,openai]).map_err(err)?;
    Ok(())
}

fn validated_settings(input: &MailSettings) -> Result<(&str, &str, &str), String> {
    if !["local", "bedrock", "openai", "assistant"].contains(&input.processing_mode.as_str()) {
        return Err("請選擇本機、AWS Bedrock、OpenAI 或所選 AI。".into());
    }
    let local = text(&input.local_model, 200, true)?;
    let bedrock = text(&input.bedrock_model, 256, true)?;
    let openai = text(&input.openai_model, 200, true)?;
    Ok((local, bedrock, openai))
}

pub fn save_settings_if_unchanged(db: &Database, input: &MailSettings, expected: &MailSettings) -> Result<(), String> {
    let (local, bedrock, openai) = validated_settings(input)?;
    let changed = db.conn.lock().map_err(err)?.execute(
        "UPDATE mail_settings SET processing_mode=?1,local_model=?2,bedrock_model=?3,openai_model=?4 WHERE id=1 AND processing_mode=?5 AND local_model=?6 AND bedrock_model=?7 AND openai_model=?8",
        params![input.processing_mode,local,bedrock,openai,expected.processing_mode,expected.local_model,expected.bedrock_model,expected.openai_model],
    ).map_err(err)?;
    if changed == 1 { Ok(()) } else { Err("settings_changed".into()) }
}
pub fn context(db: &Database, group_id: i64) -> Result<MailContext, String> {
    let conn = db.conn.lock().map_err(err)?;
    let group = get_group_conn(&conn, group_id)?;
    let mut stmt=conn.prepare(&format!("SELECT {MESSAGE_COLUMNS},m.body,m.is_read,m.is_inbox,m.received_at{TRIAGE_COLUMNS} FROM mail_messages m JOIN mail_accounts a ON a.id=m.account_id{TRIAGE_JOIN} JOIN mail_group_members gm ON gm.message_id=m.id WHERE gm.group_id=?1 ORDER BY m.received_at DESC,m.id DESC LIMIT 100")).map_err(err)?;
    let messages = stmt
        .query_map([group_id], message_row)
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    let mut stmt=conn.prepare(&format!("{MEMORY_SELECT} WHERE group_id=?1 AND status='active' AND (expires_at IS NULL OR expires_at>=?2) AND (source_message_id IS NULL OR EXISTS(SELECT 1 FROM mail_group_members gm WHERE gm.group_id=mail_memories.group_id AND gm.message_id=mail_memories.source_message_id)) ORDER BY id DESC")).map_err(err)?;
    let today = chrono::Local::now().date_naive().to_string();
    let memories = stmt
        .query_map(params![group_id, today], memory_row)
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(MailContext {
        group,
        messages,
        memories,
        settings: settings_conn(&conn)?,
    })
}

/// What triage reads for one message. Body is the stored readable text.
#[derive(Debug, Clone)]
pub struct TriageInput {
    pub id: i64,
    pub thread_id: Option<String>,
    pub sender: String,
    pub subject: String,
    pub snippet: String,
    pub body: Option<String>,
    pub received_at: String,
}

/// A follow-up the extractor proposed, before it has an id.
#[derive(Debug, Clone, PartialEq)]
pub struct NewItem {
    pub kind: String,
    pub title: String,
    pub due_date: Option<String>,
    pub due_time: Option<String>,
    pub end_time: Option<String>,
    pub location: Option<String>,
    pub evidence: String,
    pub evidence_verified: bool,
    /// Known follow-ups from the same sender that the extractor says are the
    /// same obligation or event, possibly with a different date.
    pub same_as: Vec<i64>,
}

/// Paid attempts (a model answered, so the request was billed) after which a
/// message that still could not be sorted is no longer picked, so one bad
/// email cannot be charged on every run. "Try again" gives it as many more.
pub const MAX_PAID_ATTEMPTS: i64 = 3;

/// SQL: message `m` has used up its paid attempts.
fn gave_up() -> String {
    format!("EXISTS(SELECT 1 FROM mail_triage_failures f WHERE f.message_id=m.id AND f.paid_attempts>={MAX_PAID_ATTEMPTS})")
}

/// Newest untriaged messages first, so a capped run covers what the user is
/// most likely to be looking at. Messages that used up their paid attempts
/// are left out.
pub fn untriaged_messages(db: &Database, limit: usize) -> Result<Vec<TriageInput>, String> {
    let conn = db.conn.lock().map_err(err)?;
    let mut stmt = conn.prepare(&format!("SELECT m.id,m.thread_id,m.sender,m.subject,m.snippet,m.body,m.received_at FROM mail_messages m LEFT JOIN mail_triage t ON t.message_id=m.id WHERE t.message_id IS NULL AND NOT {} ORDER BY m.received_at DESC,m.id DESC LIMIT ?1", gave_up())).map_err(err)?;
    let rows = stmt
        .query_map([limit as i64], |r| {
            Ok(TriageInput {
                id: r.get(0)?,
                thread_id: r.get(1)?,
                sender: r.get(2)?,
                subject: r.get(3)?,
                snippet: r.get(4)?,
                body: r.get(5)?,
                received_at: r.get(6)?,
            })
        })
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(rows)
}

pub fn untriaged_count(db: &Database) -> Result<i64, String> {
    db.conn.lock().map_err(err)?
        .query_row(&format!("SELECT COUNT(*) FROM mail_messages m LEFT JOIN mail_triage t ON t.message_id=m.id WHERE t.message_id IS NULL AND NOT {}", gave_up()), [], |r| r.get(0))
        .map_err(err)
}

/// Counts one paid attempt that did not sort `message_id`. `error` is
/// JARVIS's own error text, never mail content; it is cut short.
pub fn record_paid_failure(db: &Database, message_id: i64, error: Option<&str>) -> Result<(), String> {
    let error: Option<String> = error.map(|e| e.chars().take(300).collect());
    db.conn.lock().map_err(err)?
        .execute(
            "INSERT INTO mail_triage_failures(message_id,paid_attempts,last_error,last_attempt_at) VALUES (?1,1,?2,datetime('now'))
             ON CONFLICT(message_id) DO UPDATE SET paid_attempts=paid_attempts+1,last_error=excluded.last_error,last_attempt_at=excluded.last_attempt_at",
            params![message_id, error],
        )
        .map(|_| ())
        .map_err(err)
}

/// "Try again": forgets every failed attempt, so the next run picks those
/// messages again, each with MAX_PAID_ATTEMPTS more. Returns how many.
pub fn clear_triage_failures(db: &Database) -> Result<usize, String> {
    db.conn.lock().map_err(err)?
        .execute("DELETE FROM mail_triage_failures", [])
        .map_err(err)
}

/// Senders of messages that arrived later in the same thread. Used to tell
/// whether the owner has already replied.
pub fn later_senders_in_thread(db: &Database, thread_id: &str, received_at: &str) -> Result<Vec<String>, String> {
    let conn = db.conn.lock().map_err(err)?;
    let mut stmt = conn.prepare("SELECT sender FROM mail_messages WHERE thread_id=?1 AND received_at>?2").map_err(err)?;
    let rows = stmt
        .query_map(params![thread_id, received_at], |r| r.get(0))
        .map_err(err)?
        .collect::<Result<Vec<String>, _>>()
        .map_err(err)?;
    Ok(rows)
}

/// Every connected or disconnected mailbox address, lower-cased. Mail from
/// one of these was written by the user, so it never "needs a reply".
pub fn owner_addresses(db: &Database) -> Result<Vec<String>, String> {
    let conn = db.conn.lock().map_err(err)?;
    let mut stmt = conn.prepare("SELECT lower(email) FROM mail_accounts").map_err(err)?;
    let rows = stmt
        .query_map([], |r| r.get(0))
        .map_err(err)?
        .collect::<Result<Vec<String>, _>>()
        .map_err(err)?;
    Ok(rows)
}

/// The domain of a From header's address, lower-cased, for duplicate checks.
fn sender_domain(sender: &str) -> String {
    let address = sender
        .rsplit_once('<')
        .and_then(|(_, rest)| rest.split_once('>'))
        .map(|(address, _)| address)
        .unwrap_or(sender);
    address.rsplit_once('@').map(|(_, domain)| domain.trim().trim_matches('"').to_lowercase()).unwrap_or_default()
}

/// Mailbox providers anyone can sign up to. Two senders on one of these share
/// the domain and nothing else.
const FREE_MAIL_DOMAINS: &[&str] = &[
    "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.co.uk", "live.com", "msn.com",
    "yahoo.com", "yahoo.com.hk", "yahoo.co.uk", "icloud.com", "me.com", "mac.com", "aol.com",
    "proton.me", "protonmail.com", "gmx.com", "mail.com", "zoho.com", "yandex.com",
    "qq.com", "foxmail.com", "163.com", "126.com", "sina.com", "netvigator.com",
];

/// Who counts as the same sender for duplicate checks: the organisation's
/// domain, so a booking and its confirmation from two addresses merge, but the
/// whole address on a free mail domain, where a domain is not one sender.
fn sender_key(sender: &str) -> String {
    let domain = sender_domain(sender);
    if !FREE_MAIL_DOMAINS.contains(&domain.as_str()) {
        return domain;
    }
    let address = sender
        .rsplit_once('<')
        .and_then(|(_, rest)| rest.split_once('>'))
        .map(|(address, _)| address)
        .unwrap_or(sender);
    address.trim().trim_matches('"').to_lowercase()
}

/// An open follow-up from another email by the same sender, shown to the
/// extractor so it can tell a repeat or a correction from something new.
#[derive(Debug, Clone, PartialEq)]
pub struct KnownItem {
    pub id: i64,
    pub kind: String,
    pub title: String,
    pub due_date: Option<String>,
    pub due_time: Option<String>,
    pub subject: String,
    /// The other email arrived after this one.
    pub later: bool,
    /// From this same email: an item the user acted on in an earlier triage.
    pub this_email: bool,
}

/// How far either side of a message its sender's other follow-ups are shown.
const KNOWN_WINDOW_DAYS: i64 = 120;

/// Open follow-ups from other emails sent by exactly `address`, nearest in
/// time first, plus the items of this email that a re-triage keeps because
/// the user acted on them. Only the same address: a correction must never
/// let one sender close another sender's items.
pub fn known_items_from_sender(db: &Database, message_id: i64, address: &str, received_at: &str) -> Result<Vec<KnownItem>, String> {
    let conn = db.conn.lock().map_err(err)?;
    let mut stmt = conn.prepare("SELECT i.id,i.kind,i.title,i.due_date,i.due_time,COALESCE(m.subject,''),m.received_at>?3,i.message_id=?1 FROM mail_items i JOIN mail_messages m ON m.id=i.message_id
        WHERE (i.message_id=?1 AND (i.status!='open' OR i.remind_at IS NOT NULL OR i.calendar_event_id IS NOT NULL))
           OR (?2!='' AND i.message_id!=?1 AND i.status='open' AND i.superseded_by IS NULL
               AND (instr(lower(m.sender),'<'||?2||'>')>0 OR lower(trim(m.sender))=?2)
               AND abs(julianday(m.received_at)-julianday(?3))<=?4)
        ORDER BY i.message_id=?1 DESC,abs(julianday(m.received_at)-julianday(?3)),i.id LIMIT 20").map_err(err)?;
    let rows = stmt
        .query_map(params![message_id, address, received_at, KNOWN_WINDOW_DAYS], |r| {
            Ok(KnownItem { id: r.get(0)?, kind: r.get(1)?, title: r.get(2)?, due_date: r.get(3)?, due_time: r.get(4)?, subject: r.get(5)?, later: r.get(6)?, this_email: r.get(7)? })
        })
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(rows)
}

/// A known follow-up the extractor linked a new item to.
struct Linked {
    id: i64,
    due_date: Option<String>,
    due_time: Option<String>,
    /// Its email arrived after the one being saved.
    later: bool,
    /// Its email says it corrects an earlier one.
    corrects_earlier: bool,
}

impl Linked {
    /// Same date, and the same time where both give one.
    fn same_moment(&self, item: &NewItem) -> bool {
        self.due_date == item.due_date && (self.due_time.is_none() || item.due_time.is_none() || self.due_time == item.due_time)
    }
}

/// Close `old` in favour of `new`, which comes from an email that says it
/// corrects the earlier one. An item the user acted on (calendar, reminder)
/// stays open but carries the link, so the reader can say its date changed;
/// JARVIS never edits the user's calendar on its own.
fn replace_item(conn: &Connection, old: i64, new: i64) -> Result<(), String> {
    conn.execute(
        "UPDATE mail_items SET superseded_by=?2, status=CASE WHEN remind_at IS NULL AND calendar_event_id IS NULL THEN 'dismissed' ELSE status END WHERE id=?1 AND status='open' AND superseded_by IS NULL",
        params![old, new],
    ).map_err(err)?;
    clear_attention_when_done(conn, old)
}

/// As when the user finishes the last follow-up: the email stops asking.
fn clear_attention_when_done(conn: &Connection, item: i64) -> Result<(), String> {
    conn.execute(
        "UPDATE mail_triage SET attention=0 WHERE message_id=(SELECT message_id FROM mail_items WHERE id=?1) AND NOT EXISTS(SELECT 1 FROM mail_items o WHERE o.message_id=mail_triage.message_id AND o.status='open')",
        [item],
    ).map_err(err)?;
    Ok(())
}

/// Saves one message's triage and follow-ups. Each new item is reconciled
/// with the known follow-ups the extractor linked it to:
/// - same date: a reminder or resend, so the existing item stands;
/// - different date, and this email says it corrects the earlier one: the
///   earlier item is replaced;
/// - different date, and a later email already said it corrects this one:
///   saved as replaced, so it shows on this email but not on the agenda;
/// - different date with no stated correction: both stay. Closing a real
///   deadline is worse than showing one twice.
pub fn save_triage(
    db: &Database,
    message_id: i64,
    sender: &str,
    triage: &MailTriage,
    luna_model: Option<&str>,
    corrects_earlier: bool,
    items: &[NewItem],
) -> Result<(), String> {
    let mut conn = db.conn.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    // jev_model (NOT NULL, V27) is no longer used: new rows store ''.
    tx.execute("INSERT INTO mail_triage(message_id,category,category_confidence,needs_reply,action_required,has_date,importance,sent_by_owner,attention,summary,decided_by,jev_model,luna_model,corrects_earlier) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
      ON CONFLICT(message_id) DO UPDATE SET category=excluded.category,category_confidence=excluded.category_confidence,needs_reply=excluded.needs_reply,action_required=excluded.action_required,has_date=excluded.has_date,importance=excluded.importance,sent_by_owner=excluded.sent_by_owner,attention=excluded.attention,summary=excluded.summary,decided_by=excluded.decided_by,jev_model=excluded.jev_model,luna_model=excluded.luna_model,corrects_earlier=excluded.corrects_earlier,triaged_at=datetime('now')",
      params![message_id,triage.category,triage.category_confidence,triage.needs_reply,triage.action_required,triage.has_date,triage.importance,triage.sent_by_owner,triage.attention,triage.summary,triage.decided_by,"",luna_model,corrects_earlier]).map_err(err)?;
    // Sorted: earlier failed attempts no longer matter.
    tx.execute("DELETE FROM mail_triage_failures WHERE message_id=?1", [message_id]).map_err(err)?;
    // A re-triage replaces untouched suggestions but keeps anything the user
    // has acted on (done, dismissed, reminded or added to the calendar).
    tx.execute("DELETE FROM mail_items WHERE message_id=?1 AND status='open' AND remind_at IS NULL AND calendar_event_id IS NULL", [message_id]).map_err(err)?;
    let received: String = tx.query_row("SELECT received_at FROM mail_messages WHERE id=?1", [message_id], |r| r.get(0)).map_err(err)?;
    // What survived the delete is what the user acted on: (id, due_date, is_event).
    let kept_items: Vec<(i64, Option<String>, bool)> = {
        let mut stmt = tx.prepare("SELECT id,due_date,kind='event' FROM mail_items WHERE message_id=?1").map_err(err)?;
        let rows = stmt.query_map([message_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(err)?.collect::<Result<Vec<_>, _>>().map_err(err)?;
        rows
    };
    let same_slot = |a: &NewItem, date: &Option<String>, event: bool| a.due_date.is_some() && &a.due_date == date && (a.kind == "event") == event;
    let sender = sender_key(sender);
    for item in items {
        let mut links = Vec::new();
        for id in &item.same_as {
            let linked = tx.query_row(
                "SELECT i.id,i.due_date,i.due_time,m.received_at>?3,COALESCE(t.corrects_earlier,0) FROM mail_items i JOIN mail_messages m ON m.id=i.message_id LEFT JOIN mail_triage t ON t.message_id=m.id WHERE i.id=?1 AND i.message_id!=?2 AND i.status='open' AND i.superseded_by IS NULL",
                params![id, message_id, received],
                |r| Ok(Linked { id: r.get(0)?, due_date: r.get(1)?, due_time: r.get(2)?, later: r.get(3)?, corrects_earlier: r.get(4)? }),
            ).optional().map_err(err)?;
            links.extend(linked);
        }
        // A re-triage finds an item the user kept again; that item stands in.
        // The extractor links it; without a link, only a match that cannot be
        // wrong counts (one kept and one new item on that date).
        let kept: Option<i64> = item.same_as.iter().copied().find(|id| kept_items.iter().any(|(k, _, _)| k == id)).or_else(|| {
            let event = item.kind == "event";
            let candidates: Vec<i64> = kept_items.iter().filter(|(_, date, e)| same_slot(item, date, *e)).map(|(id, _, _)| *id).collect();
            let rivals = items.iter().filter(|other| same_slot(other, &item.due_date, event)).count();
            match (candidates.as_slice(), rivals) {
                ([only], 1) => Some(*only),
                _ => None,
            }
        });
        if let Some(newer) = links.iter().find(|l| l.later && l.corrects_earlier && !l.same_moment(item)) {
            if let Some(kept) = kept {
                replace_item(&tx, kept, newer.id)?;
            } else {
                tx.execute("INSERT INTO mail_items(message_id,kind,title,due_date,due_time,end_time,location,evidence,evidence_verified,status,superseded_by) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,'dismissed',?10)",
                  params![message_id,item.kind,item.title,item.due_date,item.due_time,item.end_time,item.location,item.evidence,item.evidence_verified,newer.id]).map_err(err)?;
                clear_attention_when_done(&tx, tx.last_insert_rowid())?;
            }
            continue;
        }
        let replaced: Vec<i64> = if corrects_earlier { links.iter().filter(|l| !l.later && !l.same_moment(item)).map(|l| l.id).collect() } else { Vec::new() };
        let repeat = links.iter().find(|l| l.same_moment(item)).map(|l| l.id);
        if links.is_empty() && kept.is_none() && is_same_day_duplicate(&tx, message_id, &sender, item)? {
            continue;
        }
        let id = match kept.or(repeat) {
            Some(id) => id,
            None => {
                tx.execute("INSERT INTO mail_items(message_id,kind,title,due_date,due_time,end_time,location,evidence,evidence_verified) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                  params![message_id,item.kind,item.title,item.due_date,item.due_time,item.end_time,item.location,item.evidence,item.evidence_verified]).map_err(err)?;
                tx.last_insert_rowid()
            }
        };
        for old in replaced {
            replace_item(&tx, old, id)?;
        }
    }
    tx.commit().map_err(err)
}

/// A booking and its confirmation arrive as two emails from the same sender
/// for the same moment; keep one follow-up. Untimed items only merge when
/// kind and title also match, so two different things due the same day from
/// one organisation both survive. `sender` is a `sender_key`.
fn is_same_day_duplicate(conn: &Connection, message_id: i64, sender: &str, item: &NewItem) -> Result<bool, String> {
    let Some(due_date) = item.due_date.as_deref() else { return Ok(false) };
    if sender.is_empty() {
        return Ok(false);
    }
    let mut stmt = conn.prepare("SELECT i.kind,i.title,i.due_time,m.sender FROM mail_items i JOIN mail_messages m ON m.id=i.message_id WHERE i.message_id!=?1 AND i.due_date=?2 AND i.status!='dismissed'").map_err(err)?;
    let candidates = stmt
        .query_map(params![message_id, due_date], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, String>(3)?)))
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(candidates.iter().any(|(kind, title, due_time, other)| {
        sender_key(other) == sender
            && match (&item.due_time, due_time) {
                (Some(a), Some(b)) => a == b,
                (None, None) => kind == &item.kind && title.trim() == item.title.trim(),
                _ => false,
            }
    }))
}

pub fn auto_triage_enabled(db: &Database) -> Result<bool, String> {
    db.conn.lock().map_err(err)?
        .query_row("SELECT auto_triage FROM mail_settings WHERE id=1", [], |r| r.get(0))
        .map_err(err)
}

pub fn set_auto_triage(db: &Database, enabled: bool) -> Result<(), String> {
    required(db.conn.lock().map_err(err)?
        .execute("UPDATE mail_settings SET auto_triage=?1 WHERE id=1", [enabled])
        .map_err(err)?)
}

/// Counts for the sidebar. With `account_id`, they match what the message
/// list shows for that mailbox; without it, every mailbox.
pub fn triage_status(db: &Database, account_id: Option<&str>, openai_key: bool, chosen_ai: Option<String>) -> Result<MailTriageStatus, String> {
    let conn = db.conn.lock().map_err(err)?;
    let count = |sql: &str| -> Result<i64, String> { conn.query_row(sql, [account_id], |r| r.get(0)).map_err(err) };
    let enabled: bool = conn.query_row("SELECT auto_triage FROM mail_settings WHERE id=1", [], |r| r.get(0)).map_err(err)?;
    let untriaged = count(&format!("SELECT COUNT(*) FROM mail_messages m LEFT JOIN mail_triage t ON t.message_id=m.id WHERE t.message_id IS NULL AND NOT {} AND (?1 IS NULL OR m.account_id=?1)", gave_up()))?;
    let given_up = count(&format!("SELECT COUNT(*) FROM mail_messages m LEFT JOIN mail_triage t ON t.message_id=m.id WHERE t.message_id IS NULL AND {} AND (?1 IS NULL OR m.account_id=?1)", gave_up()))?;
    let attention = count("SELECT COUNT(*) FROM mail_triage t JOIN mail_messages m ON m.id=t.message_id WHERE t.attention=1 AND (?1 IS NULL OR m.account_id=?1)")?;
    let open_items = count("SELECT COUNT(*) FROM mail_items i JOIN mail_messages m ON m.id=i.message_id WHERE i.status='open' AND (?1 IS NULL OR m.account_id=?1)")?;
    let mut categories = Vec::with_capacity(MAIL_CATEGORIES.len());
    for category in MAIL_CATEGORIES {
        let n: i64 = conn.query_row("SELECT COUNT(*) FROM mail_triage t JOIN mail_messages m ON m.id=t.message_id WHERE t.category=?1 AND (?2 IS NULL OR m.account_id=?2)", params![category, account_id], |r| r.get(0)).map_err(err)?;
        categories.push((category.to_string(), n));
    }
    Ok(MailTriageStatus { enabled, openai_key, chosen_ai, untriaged, given_up, attention, open_items, categories })
}

const ITEM_SELECT: &str = "SELECT i.id,i.message_id,i.kind,i.title,i.due_date,i.due_time,i.end_time,i.location,i.evidence,i.evidence_verified,i.status,i.remind_at,i.reminded_at,i.calendar_event_id,m.subject,m.sender,i.superseded_by FROM mail_items i JOIN mail_messages m ON m.id=i.message_id";
fn item_row(r: &Row<'_>) -> rusqlite::Result<MailItem> {
    Ok(MailItem {
        id: r.get(0)?,
        message_id: r.get(1)?,
        kind: r.get(2)?,
        title: r.get(3)?,
        due_date: r.get(4)?,
        due_time: r.get(5)?,
        end_time: r.get(6)?,
        location: r.get(7)?,
        evidence: r.get(8)?,
        evidence_verified: r.get(9)?,
        status: r.get(10)?,
        remind_at: r.get(11)?,
        reminded_at: r.get(12)?,
        calendar_event_id: r.get(13)?,
        subject: r.get(14)?,
        sender: r.get(15)?,
        superseded_by: r.get(16)?,
    })
}

/// Open items first by due date (undated last); with `message_id`, only that
/// message's items in any status.
pub fn list_items(db: &Database, message_id: Option<i64>, include_closed: bool) -> Result<Vec<MailItem>, String> {
    let conn = db.conn.lock().map_err(err)?;
    let mut stmt = conn.prepare(&format!("{ITEM_SELECT} WHERE (?1 IS NULL OR i.message_id=?1) AND (?2 OR i.status='open') ORDER BY i.status!='open', i.due_date IS NULL, i.due_date, i.due_time IS NULL, i.due_time, i.id LIMIT 500")).map_err(err)?;
    let rows = stmt
        .query_map(params![message_id, include_closed], item_row)
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(rows)
}

pub fn get_item(db: &Database, id: i64) -> Result<MailItem, String> {
    db.conn.lock().map_err(err)?
        .query_row(&format!("{ITEM_SELECT} WHERE i.id=?1"), [id], item_row)
        .map_err(err)
}

/// `remind_at` is a local "YYYY-MM-DDTHH:MM" wall-clock time, or None to clear.
pub fn update_item(db: &Database, id: i64, status: &str, remind_at: Option<&str>) -> Result<MailItem, String> {
    if !["open", "done", "dismissed"].contains(&status) {
        return Err("項目狀態不正確。".into());
    }
    if let Some(at) = remind_at {
        chrono::NaiveDateTime::parse_from_str(at, "%Y-%m-%dT%H:%M")
            .map_err(|_| "提醒時間格式不正確。".to_string())?;
    }
    required(db.conn.lock().map_err(err)?.execute(
        // Moving the reminder re-arms it; clearing it forgets it was sent.
        "UPDATE mail_items SET status=?2, reminded_at=CASE WHEN remind_at IS ?3 THEN reminded_at ELSE NULL END, remind_at=?3 WHERE id=?1",
        params![id, status, remind_at],
    ).map_err(err)?)?;
    if status != "open" {
        // Finishing the last follow-up takes the message out of "Needs attention".
        db.conn.lock().map_err(err)?.execute(
            "UPDATE mail_triage SET attention=0 WHERE message_id=(SELECT message_id FROM mail_items WHERE id=?1) AND NOT EXISTS(SELECT 1 FROM mail_items o WHERE o.message_id=mail_triage.message_id AND o.status='open')",
            [id],
        ).map_err(err)?;
    }
    get_item(db, id)
}

pub fn set_item_calendar_event(db: &Database, id: i64, event_id: &str) -> Result<(), String> {
    required(db.conn.lock().map_err(err)?
        .execute("UPDATE mail_items SET calendar_event_id=?2 WHERE id=?1", params![id, event_id])
        .map_err(err)?)
}

/// Open items whose reminder time (local wall clock) has arrived and that
/// have not been announced yet. Each item is announced once.
pub fn due_reminders(db: &Database, now_local: &str) -> Result<Vec<MailItem>, String> {
    let conn = db.conn.lock().map_err(err)?;
    let mut stmt = conn.prepare(&format!("{ITEM_SELECT} WHERE i.status='open' AND i.remind_at IS NOT NULL AND i.remind_at<=?1 AND i.reminded_at IS NULL ORDER BY i.remind_at LIMIT 20")).map_err(err)?;
    let rows = stmt
        .query_map([now_local], item_row)
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    Ok(rows)
}

pub fn mark_reminded(db: &Database, id: i64) -> Result<(), String> {
    db.conn.lock().map_err(err)?
        .execute("UPDATE mail_items SET reminded_at=datetime('now') WHERE id=?1", [id])
        .map_err(err)?;
    Ok(())
}

/// Which of `provider_ids` this account already has locally.
pub fn known_provider_ids(db: &Database, account_id: &str, provider_ids: &[String]) -> Result<std::collections::HashSet<String>, String> {
    let conn = db.conn.lock().map_err(err)?;
    let mut stmt = conn.prepare("SELECT 1 FROM mail_messages WHERE account_id=?1 AND provider_id=?2").map_err(err)?;
    let mut known = std::collections::HashSet::new();
    for id in provider_ids {
        if stmt.exists(params![account_id, id]).map_err(err)? {
            known.insert(id.clone());
        }
    }
    Ok(known)
}

/// The newest received_at stored for this account (RFC 3339), if any.
pub fn latest_received(db: &Database, account_id: &str) -> Result<Option<String>, String> {
    db.conn.lock().map_err(err)?
        .query_row("SELECT MAX(received_at) FROM mail_messages WHERE account_id=?1 AND received_at LIKE '____-__-__T%'", [account_id], |r| r.get(0))
        .map_err(err)
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_booking_and_its_confirmation_yield_one_follow_up() {
        let db = crate::db::test_database();
        upsert_account(&db, "a", "me@example.com", true).unwrap();
        db.conn.lock().unwrap().execute_batch("INSERT INTO mail_messages(id,account_id,provider_id,sender,received_at) VALUES
            (1,'a','p1','Airbnb <express@airbnb.com>','2026-09-20T10:00:00Z'),
            (2,'a','p2','Airbnb <automated@airbnb.com>','2026-09-20T10:05:00Z'),
            (3,'a','p3','Other <x@other.com>','2026-09-20T10:05:00Z');").unwrap();
        let triage = MailTriage { category: "schedule".into(), category_confidence: 0.9, needs_reply: 0.0, action_required: 0.2, has_date: 0.9, importance: 1.6, sent_by_owner: false, attention: true, summary: None, decided_by: "ai".into() };
        let check_in = NewItem { kind: "event".into(), title: "Check in".into(), due_date: Some("2026-10-02".into()), due_time: Some("15:00".into()), end_time: None, location: None, evidence: String::new(), evidence_verified: true, same_as: vec![] };
        save_triage(&db, 1, "Airbnb <express@airbnb.com>", &triage, None,false, &[check_in.clone()]).unwrap();
        save_triage(&db, 2, "Airbnb <automated@airbnb.com>", &triage, None,false, &[check_in.clone()]).unwrap();
        save_triage(&db, 3, "Other <x@other.com>", &triage, None,false, &[check_in]).unwrap();
        assert_eq!(list_items(&db, None, false).unwrap().len(), 2);
        // Re-triaging the first message replaces its own item, not a duplicate.
        assert_eq!(list_items(&db, Some(1), true).unwrap().len(), 1);
        // Two different untimed things due the same day from one domain both stay.
        db.conn.lock().unwrap().execute_batch("INSERT INTO mail_messages(id,account_id,provider_id,sender,received_at) VALUES
            (4,'a','p4','\"a@hkstp.org\" <a@hkstp.org>','2026-09-20T10:00:00Z'),
            (5,'a','p5','Ideation <b@hkstp.org>','2026-09-20T11:00:00Z');").unwrap();
        let session = NewItem { kind: "event".into(), title: "Mentor session".into(), due_date: Some("2026-10-02".into()), due_time: None, end_time: None, location: None, evidence: String::new(), evidence_verified: true, same_as: vec![] };
        let report = NewItem { kind: "deadline".into(), title: "Submit report".into(), ..session.clone() };
        save_triage(&db, 4, "\"a@hkstp.org\" <a@hkstp.org>", &triage, None,false, &[session.clone()]).unwrap();
        save_triage(&db, 5, "Ideation <b@hkstp.org>", &triage, None,false, &[report, session]).unwrap();
        assert_eq!(list_items(&db, Some(5), true).unwrap().len(), 1, "the repeated session merges, the report stays");
        assert_eq!(sender_domain("\"alice@corp.com\" <alice@corp.com>"), "corp.com");
    }

    /// Two friends on gmail.com share a domain and nothing else. Each one's
    /// follow-up at the same hour is kept: dropping the second as a duplicate
    /// of the first was a missed commitment with nothing to say so. The same
    /// person writing twice still merges.
    #[test]
    fn different_people_on_a_free_mail_domain_keep_their_own_follow_ups() {
        let db = crate::db::test_database();
        upsert_account(&db, "a", "me@example.com", true).unwrap();
        db.conn.lock().unwrap().execute_batch("INSERT INTO mail_messages(id,account_id,provider_id,sender,received_at) VALUES
            (1,'a','p1','Friend A <a.friend@gmail.com>','2026-09-20T10:00:00Z'),
            (2,'a','p2','Friend B <b.friend@Gmail.com>','2026-09-20T10:05:00Z'),
            (3,'a','p3','\"a.friend@gmail.com\" <A.Friend@gmail.com>','2026-09-20T10:10:00Z');").unwrap();
        let triage = MailTriage { category: "schedule".into(), category_confidence: 0.9, needs_reply: 0.0, action_required: 0.2, has_date: 0.9, importance: 1.6, sent_by_owner: false, attention: true, summary: None, decided_by: "ai".into() };
        let coffee = NewItem { kind: "event".into(), title: "Coffee".into(), due_date: Some("2026-10-02".into()), due_time: Some("15:00".into()), end_time: None, location: None, evidence: String::new(), evidence_verified: true, same_as: vec![] };
        let call = NewItem { title: "Call".into(), ..coffee.clone() };
        save_triage(&db, 1, "Friend A <a.friend@gmail.com>", &triage, None, false, &[coffee.clone()]).unwrap();
        save_triage(&db, 2, "Friend B <b.friend@Gmail.com>", &triage, None, false, &[call]).unwrap();
        assert_eq!(list_items(&db, None, false).unwrap().len(), 2, "two people, two follow-ups");
        save_triage(&db, 3, "\"a.friend@gmail.com\" <A.Friend@gmail.com>", &triage, None, false, &[coffee]).unwrap();
        assert_eq!(list_items(&db, None, false).unwrap().len(), 2, "the same person again is still a repeat");
        assert_eq!(sender_key("Airbnb <Express@Airbnb.com>"), "airbnb.com", "an organisation is one sender whatever the address");
    }

    const AWS: &str = "AWS Startups Hong Kong <aws-startups-hk@amazon.com>";

    /// Message 1 is the original, 2 the correction 43 minutes later, 3 a
    /// reply three days later restating the corrected date.
    fn correction_db() -> Database {
        let db = crate::db::test_database();
        upsert_account(&db, "a", "me@example.com", true).unwrap();
        db.conn.lock().unwrap().execute(
            "INSERT INTO mail_messages(id,account_id,provider_id,thread_id,sender,subject,received_at) VALUES
            (1,'a','p1','t1',?1,'Submission of 2nd Milestone (Due 28 Sept 2026)','2026-09-18T07:38:28Z'),
            (2,'a','p2','t2',?1,'Submission of 2nd Milestone (Due 16 Oct 2026)','2026-09-18T08:21:57Z'),
            (3,'a','p3','t3',?1,'Re: Gold Badge Milestone: deadlines and format','2026-09-21T04:01:55Z')",
            [AWS],
        ).unwrap();
        db
    }

    fn deadline(title: &str, due: &str, same_as: &[i64]) -> NewItem {
        NewItem { kind: "deadline".into(), title: title.into(), due_date: Some(due.into()), due_time: None, end_time: None, location: None, evidence: String::new(), evidence_verified: true, same_as: same_as.to_vec() }
    }

    fn work_triage() -> MailTriage {
        MailTriage { category: "work".into(), category_confidence: 0.9, needs_reply: 0.0, action_required: 0.9, has_date: 0.9, importance: 2.5, sent_by_owner: false, attention: true, summary: None, decided_by: "ai".into() }
    }

    fn only_item(db: &Database, message_id: i64) -> MailItem {
        let items = list_items(db, Some(message_id), true).unwrap();
        assert_eq!(items.len(), 1, "message {message_id}: {items:?}");
        items.into_iter().next().unwrap()
    }

    fn known_ids(db: &Database, message_id: i64) -> Vec<i64> {
        let received: String = db.conn.lock().unwrap().query_row("SELECT received_at FROM mail_messages WHERE id=?1", [message_id], |r| r.get(0)).unwrap();
        known_items_from_sender(db, message_id, "aws-startups-hk@amazon.com", &received).unwrap().into_iter().map(|k| k.id).collect()
    }

    #[test]
    fn a_correction_replaces_the_date_it_changes() {
        let db = correction_db();
        save_triage(&db, 1, AWS, &work_triage(), None,false, &[deadline("提交 Ideation 第二里程碑所需文件", "2026-09-28", &[])]).unwrap();
        let original = only_item(&db, 1).id;
        assert_eq!(known_ids(&db, 2), [original]);
        save_triage(&db, 2, AWS, &work_triage(), None,true, &[deadline("提交第二階段金章評核材料", "2026-10-16", &[original])]).unwrap();
        let corrected = only_item(&db, 2);
        let replaced = only_item(&db, 1);
        assert_eq!((replaced.status.as_str(), replaced.superseded_by), ("dismissed", Some(corrected.id)));
        assert_eq!(list_items(&db, None, false).unwrap().iter().map(|i| i.id).collect::<Vec<_>>(), [corrected.id]);
        assert_eq!(triage_status(&db, None, true, None).unwrap().attention, 1, "the corrected email stops asking");
        // The later reply restates the new date: still one follow-up.
        assert_eq!(known_ids(&db, 3), [corrected.id], "a replaced item is not offered again");
        save_triage(&db, 3, AWS, &work_triage(), None,false, &[deadline("提交第二階段里程碑材料", "2026-10-16", &[corrected.id])]).unwrap();
        assert!(list_items(&db, Some(3), true).unwrap().is_empty());
        assert_eq!(list_items(&db, None, false).unwrap().len(), 1);
        // Restoring the replaced item is final: it is not offered or replaced again.
        update_item(&db, replaced.id, "open", None).unwrap();
        assert!(!known_ids(&db, 2).contains(&replaced.id));
    }

    #[test]
    fn a_correction_triaged_before_its_original_still_wins() {
        let db = correction_db();
        save_triage(&db, 2, AWS, &work_triage(), None,true, &[deadline("Submit", "2026-10-16", &[])]).unwrap();
        let corrected = only_item(&db, 2).id;
        let known = known_items_from_sender(&db, 1, "aws-startups-hk@amazon.com", "2026-09-18T07:38:28Z").unwrap();
        assert!(known[0].later);
        save_triage(&db, 1, AWS, &work_triage(), None,false, &[deadline("Submit", "2026-09-28", &[corrected])]).unwrap();
        let original = only_item(&db, 1);
        assert_eq!((original.status.as_str(), original.superseded_by), ("dismissed", Some(corrected)));
        assert_eq!(list_items(&db, None, false).unwrap().len(), 1);
        // An original the user already put in the calendar keeps its place
        // but is marked as changed when it is checked again.
        update_item(&db, original.id, "open", None).unwrap();
        db.conn.lock().unwrap().execute("UPDATE mail_items SET superseded_by=NULL WHERE id=?1", [original.id]).unwrap();
        set_item_calendar_event(&db, original.id, "evt").unwrap();
        save_triage(&db, 1, AWS, &work_triage(), None,false, &[deadline("Submit", "2026-09-28", &[original.id, corrected])]).unwrap();
        let kept = only_item(&db, 1);
        assert_eq!((kept.id, kept.status.as_str(), kept.superseded_by), (original.id, "open", Some(corrected)));
    }

    #[test]
    fn a_new_date_without_a_stated_correction_keeps_both() {
        let db = correction_db();
        save_triage(&db, 1, AWS, &work_triage(), None,false, &[deadline("Submit", "2026-09-28", &[])]).unwrap();
        let original = only_item(&db, 1).id;
        save_triage(&db, 2, AWS, &work_triage(), None,false, &[deadline("Submit", "2026-10-16", &[original])]).unwrap();
        assert_eq!(list_items(&db, None, false).unwrap().len(), 2);
        // An id from another sender, or from this message, is not a link.
        db.conn.lock().unwrap().execute("INSERT INTO mail_messages(id,account_id,provider_id,sender,received_at) VALUES (4,'a','p4','Someone <x@example.org>','2026-09-19T00:00:00Z')", []).unwrap();
        assert!(!known_items_from_sender(&db, 4, "x@example.org", "2026-09-19T00:00:00Z").unwrap().iter().any(|k| k.id == original));
        assert!(!known_ids(&db, 1).contains(&original));
    }

    #[test]
    fn an_item_the_user_acted_on_stays_open_but_is_marked_changed() {
        let db = correction_db();
        save_triage(&db, 1, AWS, &work_triage(), None,false, &[deadline("Submit", "2026-09-28", &[])]).unwrap();
        let original = only_item(&db, 1).id;
        set_item_calendar_event(&db, original, "evt").unwrap();
        save_triage(&db, 2, AWS, &work_triage(), None,true, &[deadline("Submit", "2026-10-16", &[original])]).unwrap();
        let corrected = only_item(&db, 2).id;
        let kept = only_item(&db, 1);
        assert_eq!((kept.status.as_str(), kept.superseded_by), ("open", Some(corrected)));
    }

    #[test]
    fn re_triage_reuses_what_the_user_kept_and_still_applies_the_correction() {
        let db = correction_db();
        save_triage(&db, 2, AWS, &work_triage(), None,true, &[deadline("Submit", "2026-10-16", &[]), deadline("Quiz", "2026-10-16", &[])]).unwrap();
        assert_eq!(list_items(&db, Some(2), true).unwrap().len(), 2, "two things due the same day both save");
        let in_calendar = list_items(&db, Some(2), true).unwrap()[0].id;
        set_item_calendar_event(&db, in_calendar, "evt").unwrap();
        // The original is processed later, before the correction's re-check.
        save_triage(&db, 1, AWS, &work_triage(), None,false, &[deadline("Submit", "2026-09-28", &[])]).unwrap();
        let original = only_item(&db, 1).id;
        save_triage(&db, 2, AWS, &work_triage(), None,true, &[deadline("Submit again", "2026-10-16", &[original])]).unwrap();
        assert_eq!(list_items(&db, Some(2), true).unwrap().iter().map(|i| i.id).collect::<Vec<_>>(), [in_calendar], "no second copy of the kept item");
        assert_eq!(only_item(&db, 1).superseded_by, Some(in_calendar));
    }

    #[test]
    fn a_kept_item_stands_in_only_for_the_item_it_matches() {
        // The correction lists three things due 16 Oct; the user put the
        // submission in the calendar before the re-check.
        let db = correction_db();
        let items = |submit: &[i64], watch: &[i64], quiz: &[i64]| vec![deadline("Submit", "2026-10-16", submit), deadline("Watch curriculum 2", "2026-10-16", watch), deadline("Quiz", "2026-10-16", quiz)];
        save_triage(&db, 1, AWS, &work_triage(), None,false, &[deadline("Submit", "2026-09-28", &[]), deadline("Watch curriculum 2", "2026-09-28", &[]), deadline("Quiz", "2026-09-28", &[])]).unwrap();
        let old: Vec<i64> = list_items(&db, Some(1), true).unwrap().iter().map(|i| i.id).collect();
        save_triage(&db, 2, AWS, &work_triage(), None,true, &items(&[old[0]], &[old[1]], &[old[2]])).unwrap();
        let submit = list_items(&db, Some(2), true).unwrap().into_iter().find(|i| i.title == "Submit").unwrap().id;
        set_item_calendar_event(&db, submit, "evt").unwrap();
        let received = "2026-09-18T08:21:57Z";
        let own: Vec<KnownItem> = known_items_from_sender(&db, 2, "aws-startups-hk@amazon.com", received).unwrap().into_iter().filter(|k| k.this_email).collect();
        assert_eq!(own.iter().map(|k| k.id).collect::<Vec<_>>(), [submit], "only what the user acted on is offered from this email");
        // Re-check: the model links the submission to the kept item.
        save_triage(&db, 2, AWS, &work_triage(), None,true, &items(&[submit], &[], &[])).unwrap();
        let titles: Vec<String> = list_items(&db, Some(2), false).unwrap().into_iter().map(|i| i.title).collect();
        assert_eq!(titles.len(), 3, "{titles:?}");
        assert_eq!(list_items(&db, None, false).unwrap().len(), 3, "the 28 Sept versions stay replaced");
        // Without a link and with three candidates, nothing is folded into the kept item.
        save_triage(&db, 2, AWS, &work_triage(), None,true, &items(&[], &[], &[])).unwrap();
        assert_eq!(list_items(&db, Some(2), false).unwrap().len(), 4, "a duplicate is better than a lost task");
    }

    #[test]
    fn finishing_the_last_follow_up_clears_needs_attention() {
        let db = crate::db::test_database();
        upsert_account(&db, "a", "me@example.com", true).unwrap();
        db.conn.lock().unwrap().execute("INSERT INTO mail_messages(id,account_id,provider_id,sender,received_at) VALUES (1,'a','p1','x@y.com','2026-09-20T10:00:00Z')", []).unwrap();
        let triage = MailTriage { category: "work".into(), category_confidence: 0.9, needs_reply: 0.9, action_required: 0.9, has_date: 0.0, importance: 2.5, sent_by_owner: false, attention: true, summary: None, decided_by: "ai".into() };
        let task = NewItem { kind: "task".into(), title: "A".into(), due_date: None, due_time: None, end_time: None, location: None, evidence: String::new(), evidence_verified: true, same_as: vec![] };
        save_triage(&db, 1, "x@y.com", &triage, None,false, &[task.clone(), NewItem { title: "B".into(), ..task }]).unwrap();
        let items = list_items(&db, Some(1), true).unwrap();
        update_item(&db, items[0].id, "done", None).unwrap();
        assert_eq!(triage_status(&db, None, true, None).unwrap().attention, 1);
        update_item(&db, items[1].id, "dismissed", None).unwrap();
        assert_eq!(triage_status(&db, None, true, None).unwrap().attention, 0);
    }

    /// Mail sorting gives up on a message after MAX_PAID_ATTEMPTS paid
    /// failures: it is no longer picked or counted as remaining, the status
    /// counts it as given up, and "Try again" or a successful save clears it.
    #[test]
    fn mail_that_failed_its_paid_attempts_is_no_longer_picked_until_try_again() {
        let db = crate::db::test_database();
        upsert_account(&db, "a", "me@example.com", true).unwrap();
        db.conn.lock().unwrap().execute_batch("INSERT INTO mail_messages(id,account_id,provider_id,sender,received_at) VALUES
            (1,'a','p1','x@y.com','2026-09-20T10:00:00Z'),
            (2,'a','p2','x@y.com','2026-09-21T10:00:00Z');").unwrap();
        let picked = || untriaged_messages(&db, 100).unwrap().iter().map(|m| m.id).collect::<Vec<_>>();
        let counts = || { let s = triage_status(&db, None, false, None).unwrap(); (untriaged_count(&db).unwrap(), s.untriaged, s.given_up) };

        for _ in 1..MAX_PAID_ATTEMPTS {
            record_paid_failure(&db, 1, Some("did not reply with valid JSON")).unwrap();
        }
        assert_eq!(picked(), [2, 1], "still picked below the cap");
        assert_eq!(counts(), (2, 2, 0));
        record_paid_failure(&db, 1, Some("did not reply with valid JSON")).unwrap();
        assert_eq!(picked(), [2], "not picked at the cap");
        assert_eq!(counts(), (1, 1, 1));
        assert_eq!(triage_status(&db, Some("other"), false, None).unwrap().given_up, 0, "per mailbox");
        // The "Not sorted yet" list still shows it: it is not sorted.
        assert_eq!(message_ids(&list_messages(&db, None, None, "", 0, Some("untriaged")).unwrap()), [2, 1]);

        // "Try again": picked again, with as many paid attempts again.
        assert_eq!(clear_triage_failures(&db).unwrap(), 1);
        assert_eq!(picked(), [2, 1]);
        assert_eq!(counts(), (2, 2, 0));

        // A successful save clears the count.
        record_paid_failure(&db, 2, None).unwrap();
        let triage = MailTriage { category: "work".into(), category_confidence: 0.9, needs_reply: 0.1, action_required: 0.1, has_date: 0.0, importance: 1.0, sent_by_owner: false, attention: false, summary: None, decided_by: "ai".into() };
        save_triage(&db, 2, "x@y.com", &triage, None,false, &[]).unwrap();
        let rows: i64 = db.conn.lock().unwrap().query_row("SELECT COUNT(*) FROM mail_triage_failures", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 0);
        assert_eq!(picked(), [1]);
    }

    /// V38 on a database from before it: existing mail is still waiting to
    /// be sorted, and failed attempts can be counted on it.
    #[test]
    fn file_triage_failures_migration_applies_to_an_existing_database() {
        let file = FileWorkspace::new();
        let db = crate::db::test_database_at_version(&file.path(), 37);
        upsert_account(&db, "a", "me@example.com", true).unwrap();
        db.conn.lock().unwrap().execute("INSERT INTO mail_messages(id,account_id,provider_id,sender,received_at) VALUES (5,'a','p5','x@y.com','2026-09-20T10:00:00Z')", []).unwrap();
        drop(db);

        let db = file.open();
        assert_eq!(untriaged_count(&db).unwrap(), 1);
        for _ in 0..MAX_PAID_ATTEMPTS {
            record_paid_failure(&db, 5, None).unwrap();
        }
        assert_eq!(triage_status(&db, None, false, None).unwrap().given_up, 1);
        // Removing the message removes its count.
        db.conn.lock().unwrap().execute("DELETE FROM mail_messages WHERE id=5", []).unwrap();
        let rows: i64 = db.conn.lock().unwrap().query_row("SELECT COUNT(*) FROM mail_triage_failures", [], |r| r.get(0)).unwrap();
        assert_eq!(rows, 0);
    }

    use super::*;

    struct FileWorkspace {
        directory: std::path::PathBuf,
    }

    impl FileWorkspace {
        fn new() -> Self {
            let directory =
                std::env::temp_dir().join(format!("jarvis-mail-store-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&directory).unwrap();
            Self { directory }
        }

        fn path(&self) -> std::path::PathBuf {
            self.directory.join("workspace.db")
        }

        fn open(&self) -> Database {
            crate::db::test_database_at(&self.path())
        }
    }

    impl Drop for FileWorkspace {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.directory).unwrap();
        }
    }

    fn message(provider_id: &str, subject: &str) -> GmailMessage {
        GmailMessage {
            id: provider_id.into(),
            thread_id: Some("thread-one".into()),
            subject: Some(subject.into()),
            sender: Some("Client <client@example.com>".into()),
            snippet: Some("Preview text".into()),
            label_ids: vec!["INBOX".into()],
            is_read: true,
            received_at: Some("2026-09-10T09:30:00Z".into()),
            attachments: Vec::new(),
        }
    }

    fn message_ids(page: &MailPage) -> Vec<i64> {
        page.messages.iter().map(|message| message.id).collect()
    }

    #[test]
    fn file_openai_upgrade_preserves_v22_local_and_bedrock_workspaces() {
        for mode in ["local", "bedrock"] {
            let file = FileWorkspace::new();
            let db = crate::db::test_database_at_version(&file.path(), 22);
            {
                let conn = db.conn.lock().unwrap();
                conn.execute(
                    "UPDATE mail_settings SET processing_mode=?1,local_model='saved-local-model',bedrock_model='saved-bedrock-model' WHERE id=1",
                    [mode],
                ).unwrap();
                conn.execute_batch("INSERT INTO emails(id,gmail_id,sender,received_at,is_archived) VALUES (7,'legacy-inbox','legacy@example.com','2026-08-01',1);
                    INSERT INTO mail_accounts(id,email,connected,last_synced,next_page_token) VALUES ('a','a@example.com',0,'2026-09-10 09:00:00','saved-cursor');
                    INSERT INTO mail_messages(id,account_id,provider_id,subject,body,received_at) VALUES (11,'a','provider-one','Saved subject','Saved body','2026-09-10');
                    INSERT INTO mail_groups(id,name,instructions) VALUES (13,'Saved project','Keep instructions');
                    INSERT INTO mail_group_members(group_id,message_id) VALUES (13,11);
                    INSERT INTO mail_memories(id,group_id,content,kind,source_message_id,status) VALUES (17,13,'Confirmed fact','fact',11,'active');").unwrap();
            }
            drop(db);

            let db = file.open();
            let retained = context(&db, 13).unwrap();
            assert_eq!(retained.settings.processing_mode, mode);
            assert_eq!(retained.settings.local_model, "saved-local-model");
            assert_eq!(retained.settings.bedrock_model, "saved-bedrock-model");
            assert_eq!(
                serde_json::to_value(&retained.settings).unwrap()["openai_model"],
                "gpt-6-luna"
            );
            assert_eq!(retained.group.name, "Saved project");
            assert_eq!(retained.group.instructions, "Keep instructions");
            assert_eq!(retained.group.message_count, 1);
            assert_eq!(retained.messages.len(), 1);
            assert_eq!(retained.messages[0].id, 11);
            assert_eq!(retained.messages[0].subject, "Saved subject");
            assert_eq!(retained.messages[0].body.as_deref(), Some("Saved body"));
            assert_eq!(retained.memories.len(), 1);
            assert_eq!(retained.memories[0].id, 17);
            assert_eq!(retained.memories[0].content, "Confirmed fact");
            assert_eq!(retained.memories[0].source_message_id, Some(11));
            let account = get_account(&db, "a").unwrap();
            assert!(!account.connected);
            assert_eq!(account.last_synced.as_deref(), Some("2026-09-10 09:00:00"));
            assert_eq!(account.next_page_token.as_deref(), Some("saved-cursor"));
            assert_eq!(db.conn.lock().unwrap().query_row("SELECT COUNT(*) FROM emails WHERE id=7 AND gmail_id='legacy-inbox' AND is_archived=1", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
            drop(db);
            let db = file.open();
            assert_eq!(settings(&db).unwrap().processing_mode, mode);
        }
    }

    #[test]
    fn file_openai_settings_are_trimmed_saved_and_reloaded() {
        let file = FileWorkspace::new();
        let db = file.open();
        let input: MailSettings = serde_json::from_value(serde_json::json!({
            "processing_mode": "openai",
            "local_model": " saved-local ",
            "bedrock_model": " saved-bedrock ",
            "openai_model": " gpt-5.6-luna "
        }))
        .unwrap();
        let result = save_settings(&db, &input);
        assert!(
            result.is_ok(),
            "OpenAI settings must be accepted: {result:?}"
        );
        drop(db);
        let db = file.open();
        let saved = serde_json::to_value(settings(&db).unwrap()).unwrap();
        assert_eq!(
            saved,
            serde_json::json!({
                "processing_mode": "openai",
                "local_model": "saved-local",
                "bedrock_model": "saved-bedrock",
                "openai_model": "gpt-5.6-luna"
            })
        );
    }

    #[test]
    fn file_openai_legacy_ipc_defaults_the_model_without_changing_selected_route() {
        let file = FileWorkspace::new();
        let db = file.open();
        let input: MailSettings = serde_json::from_value(serde_json::json!({
            "processing_mode": "local",
            "local_model": "existing-local-model",
            "bedrock_model": "existing-bedrock-model"
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&input).unwrap()["openai_model"],
            "gpt-6-luna"
        );
        save_settings(&db, &input).unwrap();
        drop(db);
        let db = file.open();
        assert_eq!(settings(&db).unwrap().processing_mode, "local");
        assert_eq!(
            serde_json::to_value(settings(&db).unwrap()).unwrap()["openai_model"],
            "gpt-6-luna"
        );
    }

    #[test]
    fn file_openai_model_validation_preserves_saved_settings_on_error() {
        let file = FileWorkspace::new();
        let db = file.open();
        let valid = serde_json::json!({
            "processing_mode": "openai",
            "local_model": "local-model",
            "bedrock_model": "bedrock-model",
            "openai_model": "gpt-5.6-luna"
        });
        save_settings(&db, &serde_json::from_value(valid.clone()).unwrap()).unwrap();
        let mut invalid_model = valid.clone();
        invalid_model["openai_model"] = serde_json::json!("x".repeat(201));
        assert!(save_settings(&db, &serde_json::from_value(invalid_model).unwrap()).is_err());
        let mut invalid_mode = valid.clone();
        invalid_mode["processing_mode"] = serde_json::json!("unknown");
        assert!(save_settings(&db, &serde_json::from_value(invalid_mode).unwrap()).is_err());
        drop(db);
        let db = file.open();
        assert_eq!(serde_json::to_value(settings(&db).unwrap()).unwrap(), valid);
        let mut maximum = valid.clone();
        maximum["openai_model"] = serde_json::json!("x".repeat(200));
        save_settings(&db, &serde_json::from_value(maximum).unwrap()).unwrap();
        let mut empty = valid;
        empty["openai_model"] = serde_json::json!("   ");
        save_settings(&db, &serde_json::from_value(empty).unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(settings(&db).unwrap()).unwrap()["openai_model"],
            ""
        );
    }

    // Catches writes that only update process state, lost sync cursors, and UPSERT
    // replacing the local row that group memberships and source notes refer to.
    #[test]
    fn file_workspace_survives_reopening_and_resync_preserves_local_references() {
        let file = FileWorkspace::new();
        let db = file.open();
        upsert_account(&db, "a", "owner@example.com", true).unwrap();
        save_messages(
            &db,
            "a",
            &[(
                message("provider-one", "客戶期限"),
                "Friday deadline".into(),
            )],
        )
        .unwrap();
        let source_id = list_messages(&db, None, None, "", 0, None).unwrap().messages[0].id;
        let group = save_group(&db, None, "客戶工作", "列出已確認嘅期限").unwrap();
        set_group_members(&db, group.id, &[source_id], true).unwrap();
        let memory = save_memory(&db, &note(group.id, Some(source_id))).unwrap();
        finish_sync(&db, "a", Some("page-after-50"), true, true).unwrap();
        finish_sync(&db, "a", Some("recent-page"), false, true).unwrap();
        set_connected(&db, "a", false).unwrap();
        save_settings(
            &db,
            &MailSettings {
                processing_mode: "bedrock".into(),
                local_model: "qwen3:8b".into(),
                bedrock_model: "selected-bedrock-model".into(),
                openai_model: "gpt-5.6-luna".into(),
            },
        )
        .unwrap();
        drop(db);

        let db = file.open();
        let account = get_account(&db, "a").unwrap();
        assert_eq!(account.email, "owner@example.com");
        assert!(!account.connected);
        assert_eq!(account.next_page_token.as_deref(), Some("page-after-50"));
        assert!(account.last_synced.is_some());
        assert_eq!(account.message_count, 1);
        let saved = context(&db, group.id).unwrap();
        assert_eq!(saved.group.name, "客戶工作");
        assert_eq!(saved.group.instructions, "列出已確認嘅期限");
        assert_eq!(saved.group.message_count, 1);
        assert_eq!(saved.memories[0].id, memory.id);
        assert_eq!(saved.memories[0].source_message_id, Some(source_id));
        assert_eq!(saved.settings.processing_mode, "bedrock");
        assert_eq!(saved.settings.local_model, "qwen3:8b");
        assert_eq!(saved.settings.bedrock_model, "selected-bedrock-model");
        let saved_message = &saved.messages[0];
        assert_eq!(saved_message.subject, "客戶期限");
        assert_eq!(saved_message.body.as_deref(), Some("Friday deadline"));
        assert_eq!(saved_message.thread_id.as_deref(), Some("thread-one"));
        assert!(saved_message.is_read && saved_message.is_inbox);

        let mut refreshed = message("provider-one", "Updated deadline");
        refreshed.label_ids.clear();
        refreshed.is_read = false;
        save_messages(&db, "a", &[(refreshed, "Monday deadline".into())]).unwrap();
        finish_sync(&db, "a", None, true, true).unwrap();
        drop(db);

        let db = file.open();
        let saved = context(&db, group.id).unwrap();
        assert_eq!(saved.messages.len(), 1);
        assert_eq!(saved.messages[0].id, source_id);
        assert_eq!(saved.messages[0].subject, "Updated deadline");
        assert_eq!(saved.messages[0].body.as_deref(), Some("Monday deadline"));
        assert!(!saved.messages[0].is_read);
        assert!(!saved.messages[0].is_inbox);
        assert_eq!(saved.memories[0].source_message_id, Some(source_id));
        assert_eq!(get_account(&db, "a").unwrap().next_page_token, None);
    }

    // Catches filters applied after LIMIT, a count query with different filters,
    // duplicate membership joins, and unstable ordering when dates are equal.
    #[test]
    fn file_search_paginates_account_and_group_intersections_without_gaps() {
        let file = FileWorkspace::new();
        let db = file.open();
        upsert_account(&db, "a", "a@example.com", true).unwrap();
        upsert_account(&db, "b", "b@example.com", true).unwrap();
        let project = save_group(&db, None, "Project", "").unwrap();
        let overlap = save_group(&db, None, "Overlap", "").unwrap();
        {
            let mut conn = db.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            for id in 1..=120 {
                tx.execute(
                    "INSERT INTO mail_messages(id,account_id,provider_id,subject,body,received_at) VALUES (?1,?2,?3,'Project needle','Saved body','2026-09-10')",
                    params![id, if id <= 60 { "a" } else { "b" }, format!("provider-{id}")],
                ).unwrap();
            }
            tx.execute_batch("INSERT INTO mail_messages(id,account_id,provider_id,subject,received_at) VALUES (121,'a','unrelated-a','Other work','2026-09-11'),(122,'b','unrelated-b','Other work','2026-09-11');").unwrap();
            tx.commit().unwrap();
        }
        let project_ids: Vec<_> = (1..=55).chain(61..=115).collect();
        set_group_members(&db, project.id, &project_ids, true).unwrap();
        set_group_members(
            &db,
            overlap.id,
            &[1, 2, 3, 4, 5, 116, 117, 118, 119, 120],
            true,
        )
        .unwrap();
        drop(db);
        let db = file.open();

        let cases = [
            (None, None, 120, (1..=120).rev().collect::<Vec<_>>()),
            (Some("a"), None, 60, (1..=60).rev().collect()),
            (Some("b"), None, 60, (61..=120).rev().collect()),
            (
                None,
                Some(project.id),
                110,
                (61..=115).rev().chain((1..=55).rev()).collect(),
            ),
            (Some("a"), Some(project.id), 55, (1..=55).rev().collect()),
            (Some("b"), Some(project.id), 55, (61..=115).rev().collect()),
            (
                None,
                Some(overlap.id),
                10,
                vec![120, 119, 118, 117, 116, 5, 4, 3, 2, 1],
            ),
            (Some("missing"), Some(project.id), 0, vec![]),
        ];
        for (account_id, group_id, total, expected_ids) in cases {
            let mut actual_ids = Vec::new();
            for offset in [0, 50, 100, 150] {
                let page = list_messages(&db, account_id, group_id, "needle", offset, None).unwrap();
                let left = total - i64::from(offset);
                assert_eq!(
                    (page.total, page.has_more),
                    (None, left > 50),
                    "account={account_id:?}, group={group_id:?}"
                );
                assert_eq!(page.messages.len(), left.clamp(0, 50) as usize);
                assert!(page.messages.iter().all(|message| message.body.is_none()));
                actual_ids.extend(message_ids(&page));
            }
            assert_eq!(
                actual_ids, expected_ids,
                "account={account_id:?}, group={group_id:?}"
            );
            // Browsing counts. Messages 121 and 122 miss the search and are in
            // no group, so only the account and unscoped counts include them.
            let unmatched = if group_id.is_some() { 0 } else if account_id.is_some() { 1 } else { 2 };
            assert_eq!(
                list_messages(&db, account_id, group_id, "", 0, None).unwrap().total,
                Some(total + unmatched),
                "account={account_id:?}, group={group_id:?}"
            );
        }
        let empty_tail = list_messages(&db, None, None, "needle", u32::MAX, None).unwrap();
        assert_eq!((empty_tail.total, empty_tail.has_more), (None, false));
        assert!(empty_tail.messages.is_empty());
        let browse_tail = list_messages(&db, None, None, "", u32::MAX, None).unwrap();
        assert_eq!(browse_tail.total, Some(122));
        assert!(browse_tail.messages.is_empty());
    }

    // A wildcard escape regression or omission of any searchable field must fail.
    #[test]
    fn file_search_matches_literal_wildcards_backslashes_and_all_text_fields() {
        let file = FileWorkspace::new();
        let db = file.open();
        upsert_account(&db, "a", "a@example.com", true).unwrap();
        db.conn.lock().unwrap().execute_batch(
            r#"INSERT INTO mail_messages(id,account_id,provider_id,subject,sender,snippet,body,received_at) VALUES
            (1,'a','subject','100%_paid\invoice','','','','2026-09-10'),
            (2,'a','sender','','100%_paid\invoice@example.com','','','2026-09-10'),
            (3,'a','snippet','','','100%_paid\invoice','','2026-09-10'),
            (4,'a','body','','','','100%_paid\invoice','2026-09-10'),
            (5,'a','near-match','100Xpaidinvoice','','','','2026-09-10');"#,
        ).unwrap();
        let page = list_messages(&db, Some("a"), None, r"  100%_paid\invoice  ", 0, None).unwrap();
        assert_eq!(message_ids(&page), vec![4, 3, 2, 1]);
        assert!(!page.has_more);
        assert!(list_messages(&db, None, None, "' OR 1=1 --", 0, None)
            .unwrap()
            .messages
            .is_empty());
        assert_eq!(list_messages(&db, None, None, "   ", 0, None).unwrap().total, Some(5));
        assert!(list_messages(&db, None, None, &"字".repeat(500), 0, None).is_ok());
        assert!(list_messages(&db, None, None, &"字".repeat(501), 0, None).is_err());
    }

    // Catches partial bulk writes in both directions. The trigger represents a
    // real SQLite write error on the second removal, after the first succeeded.
    #[test]
    fn file_group_membership_rolls_back_failed_additions_and_removals() {
        let file = FileWorkspace::new();
        let db = file.open();
        upsert_account(&db, "a", "a@example.com", true).unwrap();
        for id in ["one", "two", "three"] {
            save_messages(&db, "a", &[(message(id, id), "body".into())]).unwrap();
        }
        let group = save_group(&db, None, "Project", "").unwrap();
        set_group_members(&db, group.id, &[1], true).unwrap();
        assert!(set_group_members(&db, group.id, &[2, 999, 3], true).is_err());
        drop(db);
        let db = file.open();
        assert_eq!(
            message_ids(&list_messages(&db, None, Some(group.id), "", 0, None).unwrap()),
            vec![1]
        );
        set_group_members(&db, group.id, &[2, 2, 3], true).unwrap();
        db.conn.lock().unwrap().execute_batch("CREATE TRIGGER reject_second_removal BEFORE DELETE ON mail_group_members WHEN OLD.message_id=2 BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;").unwrap();
        assert!(set_group_members(&db, group.id, &[1, 2], false).is_err());
        drop(db);
        let db = file.open();
        assert_eq!(
            message_ids(&list_messages(&db, None, Some(group.id), "", 0, None).unwrap()),
            vec![3, 2, 1]
        );
        db.conn
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER reject_second_removal;")
            .unwrap();
        set_group_members(&db, group.id, &[1, 2], false).unwrap();
        assert_eq!(
            message_ids(&list_messages(&db, None, Some(group.id), "", 0, None).unwrap()),
            vec![3]
        );
        assert_eq!(list_messages(&db, None, None, "", 0, None).unwrap().total, Some(3));
    }

    // Catches notes lost during editing, the expiry date being treated as already
    // expired today, and removed sources continuing to influence analysis.
    #[test]
    fn file_memory_edits_expiry_and_source_membership_survive_reopening() {
        let file = FileWorkspace::new();
        let db = file.open();
        upsert_account(&db, "a", "a@example.com", true).unwrap();
        save_messages(&db, "a", &[(message("one", "Project"), "body".into())]).unwrap();
        let group = save_group(&db, None, "Project", "").unwrap();
        set_group_members(&db, group.id, &[1], true).unwrap();
        let today = chrono::Local::now().date_naive();
        let mut input = note(group.id, Some(1));
        input.expires_at = Some(today.to_string());
        let saved = save_memory(&db, &input).unwrap();
        input.id = Some(saved.id);
        input.content = "Updated confirmed deadline".into();
        input.kind = "fact".into();
        save_memory(&db, &input).unwrap();
        drop(db);
        let db = file.open();
        let active = context(&db, group.id).unwrap().memories;
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, saved.id);
        assert_eq!(active[0].content, "Updated confirmed deadline");
        assert_eq!(active[0].kind, "fact");
        assert_eq!(
            active[0].expires_at.as_deref(),
            Some(today.to_string().as_str())
        );

        input.expires_at = Some(today.pred_opt().unwrap().to_string());
        save_memory(&db, &input).unwrap();
        assert!(context(&db, group.id).unwrap().memories.is_empty());
        assert_eq!(list_memories(&db, group.id).unwrap().len(), 1);
        input.expires_at = Some(today.succ_opt().unwrap().to_string());
        input.status = "done".into();
        save_memory(&db, &input).unwrap();
        assert!(context(&db, group.id).unwrap().memories.is_empty());
        input.status = "active".into();
        save_memory(&db, &input).unwrap();
        set_group_members(&db, group.id, &[1], false).unwrap();
        drop(db);
        let db = file.open();
        assert!(context(&db, group.id).unwrap().memories.is_empty());
        let retained = list_memories(&db, group.id).unwrap();
        assert_eq!(retained[0].source_message_id, Some(1));
        assert_eq!(retained[0].content, "Updated confirmed deadline");
        set_group_members(&db, group.id, &[1], true).unwrap();
        assert_eq!(context(&db, group.id).unwrap().memories[0].id, saved.id);

        for bad_date in ["2026-02-29", "2026-9-10", "2026-09-10T00:00:00Z"] {
            input.expires_at = Some(bad_date.into());
            assert!(save_memory(&db, &input).is_err());
            assert_eq!(
                list_memories(&db, group.id).unwrap()[0].expires_at,
                Some(today.succ_opt().unwrap().to_string())
            );
        }
        input.source_message_id = None;
        input.expires_at = Some(String::new());
        save_memory(&db, &input).unwrap();
        set_group_members(&db, group.id, &[1], false).unwrap();
        drop(db);
        let db = file.open();
        let active = context(&db, group.id).unwrap().memories;
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].source_message_id, None);
        assert_eq!(active[0].expires_at, None);
        delete_memory(&db, saved.id).unwrap();
        drop(db);
        let db = file.open();
        assert!(list_memories(&db, group.id).unwrap().is_empty());
    }

    // Catches a shared provider-id key, overbroad account deletion, lost manual
    // notes, or deleting notes before a failed account deletion can roll back.
    #[test]
    fn file_account_deletion_is_atomic_and_preserves_other_account_data() {
        let file = FileWorkspace::new();
        let db = file.open();
        upsert_account(&db, "a", "a@example.com", true).unwrap();
        upsert_account(&db, "b", "b@example.com", true).unwrap();
        save_messages(
            &db,
            "a",
            &[(message("same-id", "Account A"), "Body A".into())],
        )
        .unwrap();
        save_messages(
            &db,
            "b",
            &[(message("same-id", "Account B"), "Body B".into())],
        )
        .unwrap();
        save_messages(
            &db,
            "a",
            &[(
                message("same-id", "Updated account A"),
                "Updated body A".into(),
            )],
        )
        .unwrap();
        let group = save_group(&db, None, "Shared project", "Retain instructions").unwrap();
        let other = save_group(&db, None, "Other project", "").unwrap();
        set_group_members(&db, group.id, &[1, 2], true).unwrap();
        set_group_members(&db, other.id, &[2], true).unwrap();
        let from_a = save_memory(&db, &note(group.id, Some(1))).unwrap();
        let from_b = save_memory(&db, &note(group.id, Some(2))).unwrap();
        let manual = save_memory(&db, &note(group.id, None)).unwrap();
        let other_note = save_memory(&db, &note(other.id, Some(2))).unwrap();
        db.conn.lock().unwrap().execute_batch("CREATE TRIGGER reject_account_deletion BEFORE DELETE ON mail_accounts WHEN OLD.id='a' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;").unwrap();
        assert!(delete_account(&db, "a").is_err());
        drop(db);

        let db = file.open();
        assert_eq!(
            get_message(&db, 1).unwrap().body.as_deref(),
            Some("Updated body A")
        );
        assert_eq!(get_message(&db, 2).unwrap().body.as_deref(), Some("Body B"));
        assert_eq!(
            list_memories(&db, group.id)
                .unwrap()
                .iter()
                .map(|memory| memory.id)
                .collect::<Vec<_>>(),
            vec![manual.id, from_b.id, from_a.id]
        );
        assert_eq!(context(&db, group.id).unwrap().group.message_count, 2);
        db.conn
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER reject_account_deletion;")
            .unwrap();
        delete_account(&db, "a").unwrap();
        drop(db);

        let db = file.open();
        assert!(get_account(&db, "a").is_err());
        assert!(get_message(&db, 1).is_err());
        assert_eq!(list_accounts(&db).unwrap().len(), 1);
        assert_eq!(get_account(&db, "b").unwrap().message_count, 1);
        assert_eq!(get_message(&db, 2).unwrap().subject, "Account B");
        assert_eq!(get_message(&db, 2).unwrap().body.as_deref(), Some("Body B"));
        let retained = context(&db, group.id).unwrap();
        assert_eq!(retained.group.message_count, 1);
        assert_eq!(retained.group.instructions, "Retain instructions");
        assert_eq!(
            retained
                .memories
                .iter()
                .map(|memory| memory.id)
                .collect::<Vec<_>>(),
            vec![manual.id, from_b.id]
        );
        assert_eq!(
            context(&db, other.id).unwrap().memories[0].id,
            other_note.id
        );
        delete_group(&db, group.id).unwrap();
        drop(db);
        let db = file.open();
        assert_eq!(list_groups(&db).unwrap().len(), 1);
        assert_eq!(context(&db, other.id).unwrap().messages[0].id, 2);
        assert!(list_memories(&db, group.id).is_err());
        assert_eq!(list_messages(&db, None, None, "", 0, None).unwrap().total, Some(1));
        let conn = db.conn.lock().unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM mail_memories WHERE group_id=?1",
                [group.id],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM mail_group_members WHERE group_id=?1",
                [group.id],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
    }

    // Catches applying the creation cap to edits, or validating by UTF-8 bytes
    // instead of characters, which rejects valid Cantonese notes prematurely.
    #[test]
    fn file_memory_limit_allows_editing_and_freeing_capacity_at_the_boundary() {
        let file = FileWorkspace::new();
        let db = file.open();
        let group = save_group(&db, None, &"組".repeat(100), "").unwrap();
        assert!(save_group(&db, None, &"組".repeat(101), "").is_err());
        let mut input = note(group.id, None);
        input.content = "字".repeat(2000);
        let first = save_memory(&db, &input).unwrap();
        {
            let mut conn = db.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            for _ in 1..200 {
                tx.execute("INSERT INTO mail_memories(group_id,content,kind,status) VALUES (?1,'Existing note','fact','done')", [group.id]).unwrap();
            }
            tx.commit().unwrap();
        }
        assert!(save_memory(&db, &note(group.id, None)).is_err());
        input.id = Some(first.id);
        input.content = "Edited at full capacity".into();
        save_memory(&db, &input).unwrap();
        input.content = "字".repeat(2001);
        assert!(save_memory(&db, &input).is_err());
        drop(db);
        let db = file.open();
        let memories = list_memories(&db, group.id).unwrap();
        assert_eq!(memories.len(), 200);
        assert_eq!(
            memories
                .iter()
                .find(|memory| memory.id == first.id)
                .unwrap()
                .content,
            "Edited at full capacity"
        );
        delete_memory(&db, first.id).unwrap();
        save_memory(&db, &note(group.id, None)).unwrap();
        assert_eq!(list_memories(&db, group.id).unwrap().len(), 200);
    }

    #[test]
    fn expired_notes_remain_editable_but_removed_sources_leave_analysis() {
        let db = seeded();
        let group = save_group(&db, None, "Source", "").unwrap();
        set_group_members(&db, group.id, &[1, 2], true).unwrap();
        let saved = save_memory(&db, &note(group.id, Some(1))).unwrap();
        set_group_members(&db, group.id, &[1], false).unwrap();
        assert_eq!(list_memories(&db, group.id).unwrap().len(), 1);
        assert!(context(&db, group.id).unwrap().memories.is_empty());
        let mut input = note(group.id, Some(2));
        input.id = Some(saved.id);
        input.expires_at = Some("2000-01-01".into());
        save_memory(&db, &input).unwrap();
        assert!(context(&db, group.id).unwrap().memories.is_empty());
        input.expires_at = None;
        save_memory(&db, &input).unwrap();
        assert_eq!(context(&db, group.id).unwrap().memories.len(), 1);
    }
    #[test]
    fn settings_reject_unknown_routes_without_overwriting_local_preference() {
        let db = seeded();
        assert!(save_settings(
            &db,
            &MailSettings {
                processing_mode: "gemini".into(),
                local_model: "local".into(),
                bedrock_model: "cloud".into(),
                openai_model: "gpt-5.6-luna".into(),
            }
        )
        .is_err());
        assert_eq!(settings(&db).unwrap().processing_mode, "local");
        save_settings(
            &db,
            &MailSettings {
                processing_mode: "bedrock".into(),
                local_model: "qwen3:8b".into(),
                bedrock_model: "model".into(),
                openai_model: "gpt-5.6-luna".into(),
            },
        )
        .unwrap();
        assert_eq!(settings(&db).unwrap().local_model, "qwen3:8b");
        assert_eq!(settings(&db).unwrap().processing_mode, "bedrock");
    }
    fn seeded() -> Database {
        let db = crate::db::test_database();
        db.conn.lock().unwrap().execute_batch("INSERT INTO mail_accounts(id,email) VALUES ('a','a@example.com'),('b','b@example.com');
          INSERT INTO mail_messages(id,account_id,provider_id,subject,sender,body,received_at) VALUES
          (1,'a','same','100% paid','one','Budget 100% approved','2026-09-10'),
          (2,'b','same','Second project','two','Private second project','2026-09-09');").unwrap();
        db
    }
    // A search reads every message body. Counting all matches would read them
    // a second time on each keystroke, so the page fetches one extra row instead.
    #[test]
    fn search_pages_report_more_without_counting_and_browsing_keeps_the_total() {
        let db = crate::db::test_database();
        {
            let mut conn = db.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute("INSERT INTO mail_accounts(id,email) VALUES ('a','a@example.com')", []).unwrap();
            for id in 1..=51 {
                tx.execute(
                    "INSERT INTO mail_messages(id,account_id,provider_id,subject,received_at) VALUES (?1,'a',?2,'Invoice','2026-09-10')",
                    params![id, format!("provider-{id}")],
                ).unwrap();
            }
            tx.commit().unwrap();
        }
        let first = list_messages(&db, None, None, "invoice", 0, None).unwrap();
        assert_eq!((first.messages.len(), first.has_more, first.total), (50, true, None));
        let last = list_messages(&db, None, None, "invoice", 50, None).unwrap();
        assert_eq!((last.messages.len(), last.has_more, last.total), (1, false, None));
        let browse = list_messages(&db, None, None, "", 0, None).unwrap();
        assert_eq!((browse.messages.len(), browse.has_more, browse.total), (50, true, Some(51)));
    }
    #[test]
    fn deleting_a_group_keeps_mail_and_other_groups() {
        let db = seeded();
        let first = save_group(&db, None, "工作", "Deadline first").unwrap();
        let second = save_group(&db, None, "另一組", "").unwrap();
        set_group_members(&db, first.id, &[1, 2], true).unwrap();
        set_group_members(&db, second.id, &[1], true).unwrap();
        delete_group(&db, first.id).unwrap();
        assert_eq!(list_messages(&db, None, None, "", 0, None).unwrap().total, Some(2));
        assert_eq!(
            list_messages(&db, None, Some(second.id), "", 0, None)
                .unwrap()
                .messages[0]
                .id,
            1
        );
    }
    #[test]
    fn invalid_bulk_selection_rolls_back_and_repeated_add_is_idempotent() {
        let db = seeded();
        let group = save_group(&db, None, "Project", "").unwrap();
        assert!(set_group_members(&db, group.id, &[1, 999], true).is_err());
        assert_eq!(
            list_messages(&db, None, Some(group.id), "", 0, None)
                .unwrap()
                .total,
            Some(0)
        );
        set_group_members(&db, group.id, &[1, 1], true).unwrap();
        set_group_members(&db, group.id, &[1], true).unwrap();
        assert_eq!(
            list_messages(&db, None, Some(group.id), "", 0, None)
                .unwrap()
                .total,
            Some(1)
        );
    }
    #[test]
    fn search_treats_wildcards_literally_and_scopes_account_and_group() {
        let db = seeded();
        assert_eq!(list_messages(&db, None, None, "%", 0, None).unwrap().messages.len(), 1);
        assert!(list_messages(&db, Some("b"), None, "100%", 0, None)
            .unwrap()
            .messages
            .is_empty());
        assert_eq!(
            list_messages(&db, None, None, "Private", 0, None)
                .unwrap()
                .messages[0]
                .id,
            2
        );
        assert!(list_messages(&db, None, None, "", 0, None).unwrap().messages[0]
            .body
            .is_none());
    }
    fn note(group_id: i64, source: Option<i64>) -> MailMemoryInput {
        MailMemoryInput {
            id: None,
            group_id,
            content: "Client deadline".into(),
            kind: "commitment".into(),
            source_message_id: source,
            expires_at: None,
            status: "active".into(),
        }
    }
    #[test]
    fn memory_sources_must_belong_to_the_group_and_edits_cannot_move_between_groups() {
        let db = seeded();
        let a = save_group(&db, None, "A", "").unwrap();
        let b = save_group(&db, None, "B", "").unwrap();
        set_group_members(&db, a.id, &[1], true).unwrap();
        assert!(save_memory(&db, &note(a.id, Some(2))).is_err());
        let saved = save_memory(&db, &note(a.id, Some(1))).unwrap();
        let mut edit = note(b.id, None);
        edit.id = Some(saved.id);
        assert!(save_memory(&db, &edit).is_err());
    }
    #[test]
    fn analysis_context_excludes_other_group_done_and_expired_memories() {
        let db = seeded();
        let a = save_group(&db, None, "A", "User instruction").unwrap();
        let b = save_group(&db, None, "B", "").unwrap();
        set_group_members(&db, a.id, &[1], true).unwrap();
        set_group_members(&db, b.id, &[2], true).unwrap();
        save_memory(&db, &note(a.id, Some(1))).unwrap();
        let mut expired = note(a.id, None);
        expired.expires_at = Some("2000-01-01".into());
        save_memory(&db, &expired).unwrap();
        let mut done = note(a.id, None);
        done.status = "done".into();
        save_memory(&db, &done).unwrap();
        save_memory(&db, &note(b.id, Some(2))).unwrap();
        let context = context(&db, a.id).unwrap();
        assert_eq!(
            context.messages.iter().map(|m| m.id).collect::<Vec<_>>(),
            vec![1]
        );
        assert_eq!(context.memories.len(), 1);
        assert_eq!(context.settings.processing_mode, "local");
        assert_eq!(context.group.instructions, "User instruction");
    }
    /// Messages saved before attachments were recorded only gain them when a
    /// rescan saves them again, so the upsert has to replace the list.
    #[test]
    fn attachments_are_saved_read_back_and_replaced_by_a_rescan() {
        let db = seeded();
        let mut msg = message("with-file", "Invoice");
        msg.attachments = vec![MailAttachment { filename: "Invoice 0925.pdf".into(), mime_type: "application/pdf".into(), size: 184320 }];
        save_messages(&db, "a", &[(msg.clone(), "body".into())]).unwrap();

        let listed = list_messages(&db, Some("a"), None, "Invoice", 0, None).unwrap();
        assert_eq!(listed.messages[0].attachments.as_ref(), Some(&msg.attachments), "the inbox list needs the paperclip without opening the message");
        let opened = get_message(&db, listed.messages[0].id).unwrap();
        assert_eq!(opened.attachments.as_ref(), Some(&msg.attachments));

        msg.attachments.clear();
        save_messages(&db, "a", &[(msg, "body".into())]).unwrap();
        assert_eq!(get_message(&db, opened.id).unwrap().attachments, Some(Vec::new()), "a rescan that finds none records none");

        // Rows written before V26 are unknown, not empty.
        assert_eq!(get_message(&db, 1).unwrap().attachments, None);
    }

    #[test]
    fn sync_updates_body_without_replacing_local_message_identity_or_membership() {
        let db = seeded();
        let group = save_group(&db, None, "Project", "").unwrap();
        set_group_members(&db, group.id, &[1], true).unwrap();
        let msg = GmailMessage {
            id: "same".into(),
            thread_id: None,
            subject: Some("Updated".into()),
            sender: Some("one".into()),
            snippet: None,
            label_ids: vec!["INBOX".into()],
            is_read: true,
            received_at: Some("2026-09-10".into()),
            attachments: Vec::new(),
        };
        save_messages(&db, "a", &[(msg.clone(), "new body".into())]).unwrap();
        save_messages(&db, "a", &[(msg, "new body".into())]).unwrap();
        let context = context(&db, group.id).unwrap();
        assert_eq!(context.messages[0].id, 1);
        assert_eq!(context.messages[0].body.as_deref(), Some("new body"));
        assert_eq!(list_messages(&db, None, None, "", 0, None).unwrap().total, Some(2));
    }
    // Unlike inserting an old-format row after all migrations, this catches an
    // upgrade that drops or rewrites a pre-existing inbox or user preference.
    #[test]
    fn file_upgrade_from_v21_preserves_existing_inbox_and_preferences() {
        let file = FileWorkspace::new();
        let db = crate::db::test_database_at_version(&file.path(), 21);
        {
            let conn = db.conn.lock().unwrap();
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE name='mail_accounts'",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
                0
            );
            conn.execute_batch("INSERT INTO emails(id,gmail_id,thread_id,subject,sender,snippet,is_read,is_archived,received_at) VALUES (7,'legacy','old-thread','舊信件','old@example.com','Keep this preview',1,1,'2026-08-01');
                UPDATE user_preferences SET value='gemini_primary' WHERE key='ai_provider';
                INSERT INTO user_preferences(key,value) VALUES ('mail-upgrade-fixture','User preference');").unwrap();
        }
        drop(db);

        let db = file.open();
        {
            let conn = db.conn.lock().unwrap();
            let old = conn.query_row("SELECT id,gmail_id,thread_id,subject,sender,snippet,is_read,is_archived,received_at FROM emails", [], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?, row.get::<_, String>(5)?, row.get::<_, bool>(6)?, row.get::<_, bool>(7)?, row.get::<_, String>(8)?))
            }).unwrap();
            assert_eq!(
                old,
                (
                    7,
                    "legacy".into(),
                    "old-thread".into(),
                    "舊信件".into(),
                    "old@example.com".into(),
                    "Keep this preview".into(),
                    true,
                    true,
                    "2026-08-01".into()
                )
            );
            assert_eq!(
                conn.query_row(
                    "SELECT value FROM user_preferences WHERE key='ai_provider'",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
                "gemini_primary"
            );
            assert_eq!(
                conn.query_row(
                    "SELECT value FROM user_preferences WHERE key='mail-upgrade-fixture'",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
                "User preference"
            );
        }
        assert!(list_accounts(&db).unwrap().is_empty());
        assert_eq!(list_messages(&db, None, None, "", 0, None).unwrap().total, Some(0));
        assert_eq!(settings(&db).unwrap().processing_mode, "local");
        let group = save_group(&db, None, "Created after upgrade", "").unwrap();
        drop(db);
        let db = file.open();
        assert_eq!(list_groups(&db).unwrap()[0].id, group.id);
        assert_eq!(
            db.conn
                .lock()
                .unwrap()
                .query_row(
                    "SELECT COUNT(*) FROM emails WHERE gmail_id='legacy' AND is_archived=1",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            1
        );
    }

    // Catches source validation accidentally being limited to the fetched body
    // window instead of all current members of this group.
    #[test]
    fn file_context_retains_active_memory_from_a_source_beyond_the_message_window() {
        let file = FileWorkspace::new();
        let db = file.open();
        upsert_account(&db, "a", "a@example.com", true).unwrap();
        let group = save_group(&db, None, "Large project", "").unwrap();
        {
            let mut conn = db.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            for id in 1..=101 {
                tx.execute("INSERT INTO mail_messages(id,account_id,provider_id,subject,body,received_at) VALUES (?1,'a',?2,'Project mail','Saved body','2026-09-10')", params![id, format!("provider-{id}")]).unwrap();
            }
            tx.commit().unwrap();
        }
        set_group_members(&db, group.id, &(1..=101).collect::<Vec<_>>(), true).unwrap();
        let memory = save_memory(&db, &note(group.id, Some(1))).unwrap();
        drop(db);
        let db = file.open();
        let loaded = context(&db, group.id).unwrap();
        assert_eq!(loaded.group.message_count, 101);
        assert_eq!(loaded.messages.len(), 100);
        assert_eq!(loaded.messages.first().unwrap().id, 101);
        assert_eq!(loaded.messages.last().unwrap().id, 2);
        assert_eq!(loaded.memories.len(), 1);
        assert_eq!(loaded.memories[0].id, memory.id);
        assert_eq!(loaded.memories[0].source_message_id, Some(1));
    }

    fn calendar_rows(db: &Database, account_id: &str) -> i64 {
        db.conn.lock().unwrap()
            .query_row("SELECT COUNT(*) FROM calendar_events WHERE account_id=?1", [account_id], |r| r.get(0))
            .unwrap()
    }

    /// A disconnected mailbox has no credential to refresh its calendar with,
    /// so its events would sit on the Calendar page going stale.
    #[test]
    fn disconnecting_a_mailbox_drops_its_calendar_and_only_its_calendar() {
        let db = crate::db::test_database();
        upsert_account(&db, "work", "work@example.com", true).unwrap();
        set_calendar(&db, "work", true).unwrap();
        assert!(get_account(&db, "work").unwrap().calendar);
        db.conn.lock().unwrap().execute_batch("INSERT INTO calendar_events(account_id,google_id,summary,start_time,end_time) VALUES
            ('work','w1','Work meeting','2026-09-30T09:00:00Z','2026-09-30T10:00:00Z'),
            ('','m1','Main meeting','2026-09-30T09:00:00Z','2026-09-30T10:00:00Z');").unwrap();
        set_connected(&db, "work", false).unwrap();
        assert!(!get_account(&db, "work").unwrap().calendar, "no credential, no calendar");
        assert_eq!(calendar_rows(&db, "work"), 0);
        assert_eq!(calendar_rows(&db, ""), 1, "the main account's events stay");
    }

    #[test]
    fn deleting_messages_removes_only_that_mailboxs_copies_and_their_triage() {
        let db = crate::db::test_database();
        upsert_account(&db, "a", "a@example.com", true).unwrap();
        upsert_account(&db, "b", "b@example.com", true).unwrap();
        db.conn.lock().unwrap().execute_batch("INSERT INTO mail_messages(id,account_id,provider_id,received_at) VALUES
            (1,'a','gone','2026-09-20T10:00:00Z'),(2,'a','kept','2026-09-20T10:00:00Z'),(3,'b','gone','2026-09-20T10:00:00Z');
            INSERT INTO mail_items(message_id,kind,title,evidence) VALUES (1,'task','Reply to client','');").unwrap();
        assert_eq!(delete_messages(&db, "a", &["gone".to_string(), "never-stored".to_string()]).unwrap(), 1);
        let left: Vec<(String, String)> = {
            let conn = db.conn.lock().unwrap();
            let mut stmt = conn.prepare("SELECT account_id,provider_id FROM mail_messages ORDER BY id").unwrap();
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().collect::<Result<_, _>>().unwrap();
            rows
        };
        assert_eq!(left, vec![("a".into(), "kept".into()), ("b".into(), "gone".into())]);
        assert!(list_items(&db, None, true).unwrap().is_empty(), "the deleted email's follow-up goes with it");
    }
}
