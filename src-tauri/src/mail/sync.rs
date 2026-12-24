use futures_util::{stream, StreamExt};
use serde::{de::DeserializeOwned, Deserialize};

use super::{
    models::{LostMail, MailAccount, MailSyncResult},
    say, store,
};
use crate::{
    auth::google::{same_account, GoogleAuth, WRONG_ACCOUNT},
    db::Database,
    integrations::gmail,
    security::keychain::KeychainStore,
};

const KEYCHAIN_SERVICE: &str = "com.jarvis.mail";
const GMAIL_API: &str = "https://gmail.googleapis.com/gmail/v1/users/me";

// One lock covers OAuth, sync and deletion: a late response must never
// recreate an account or messages after the user removes it. Process-wide, so
// the background sync job and the commands exclude each other.
static OPERATION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The Mail lock, unless a sign-in, sync or removal holds it. For background
/// work that should skip a tick rather than wait behind a sign-in.
pub(crate) fn try_operation() -> Option<tokio::sync::MutexGuard<'static, ()>> {
    OPERATION.try_lock().ok()
}

/// A mailbox's Google grant: its mail and, read-only, its calendar, so a second
/// or third Google account brings both (mail::additional). JARVIS writes only
/// to the main account, so neither scope can change anything.
const MAILBOX_SCOPES: &[&str] = &[GMAIL_READ_SCOPE, super::additional::CALENDAR_SCOPE];

/// Read-only access to a mailbox's mail.
const GMAIL_READ_SCOPE: &str = "https://www.googleapis.com/auth/gmail.readonly";

/// Whether Google granted `scope` in the sign-in `auth` just finished.
fn granted(auth: &GoogleAuth, scope: &str) -> bool {
    auth.granted_scopes.lock().map(|granted| granted.iter().any(|s| s == scope)).unwrap_or(false)
}

/// Google's consent screen lists each permission as a box that starts
/// unticked. A sign-in that came back without Gmail has no mailbox to
/// connect, and says which box to tick: the profile read below would only
/// fail, with a sentence that sent the user back to the same sign-in.
fn require_gmail(db: &Database, auth: &GoogleAuth) -> Result<(), String> {
    if granted(auth, GMAIL_READ_SCOPE) {
        return Ok(());
    }
    Err(say(
        db,
        "Google did not grant Gmail access, so this mailbox was not connected and nothing was changed. Try again and tick the Gmail box on Google's page.",
        "Google 未授予 Gmail 存取權限，因此未有連接此信箱，亦沒有作出任何變更。請重試，並在 Google 頁面剔選 Gmail 方格。",
    ))
}

pub struct MailSyncState {
    operation: &'static tokio::sync::Mutex<()>,
}

impl MailSyncState {
    pub fn new() -> Self {
        Self {
            operation: &OPERATION,
        }
    }
}

fn auth_instance(db: &Database) -> Result<GoogleAuth, String> {
    #[cfg(feature = "native-qa")]
    return Err(say(db, "Google sign-in is turned off in native QA; test with synthetic mail.", "原生 QA 停用 Google 登入；請用合成郵件測試。"));
    #[cfg(not(feature = "native-qa"))]
    GoogleAuth::new().ok_or_else(|| say(db, "Google sign-in is not set up in this build. Please contact support.", "此版本尚未設定 Google 登入，請聯絡支援。"))
}

/// What a sign-in state that cannot be read says.
fn sign_in_state_unreadable(db: &Database) -> String {
    say(db, "The sign-in state could not be read just now. Please try again.", "暫時未能讀取登入狀態，請重試。")
}

fn persist_refresh(db: &Database, auth: &GoogleAuth, account_id: &str) -> Result<(), String> {
    let token = auth
        .refresh_token
        .lock()
        .map_err(|_| sign_in_state_unreadable(db))?
        .clone()
        .filter(|t| !t.is_empty())
        .ok_or_else(|| say(db, "Google did not return a lasting sign-in for this mailbox. Please reconnect the mailbox.", "Google 未提供持續登入授權，請重新連接信箱。"))?;
    KeychainStore::put(KEYCHAIN_SERVICE, account_id, &token)
        .map_err(|_| say(db, "The mailbox credential could not be saved. Unlock the macOS Keychain and try again.", "未能儲存信箱憑證，請解鎖 macOS 鑰匙圈後重試。"))
}

/// Pages listed per click when catching up on new mail, and the most new
/// messages downloaded per click. A larger backlog continues on the next
/// click, because last_synced only moves once its whole window is stored.
const CATCH_UP_PAGES: usize = 200;
const CATCH_UP_LIMIT: usize = 200;
/// Message ids per list page while catching up: Gmail's maximum. 200 pages of
/// 50 capped a window at 10,000 messages, and a longer one never completed.
const CATCH_UP_PAGE_SIZE: &str = "500";
/// A window that has been retried this long (one message that always fails
/// to download) is accepted as done, with a warning, instead of growing and
/// being re-listed forever.
const GIVE_UP_WINDOW_SECS: i64 = 8 * 86_400;
/// Newest stored messages whose read and inbox state each sync refreshes.
const LABEL_REFRESH: usize = 50;
/// History pages read per sync, up to 500 changes each at 2 quota units.
const HISTORY_PAGES: usize = 50;
/// Attempts, including the first, for one rate-limited Gmail request.
const MAX_ATTEMPTS: u32 = 3;

async fn refresh(db: &Database, auth: &GoogleAuth, account_id: &str) -> Result<String, String> {
    let before = auth.refresh_token.lock().ok().and_then(|t| t.clone());
    auth.refresh_access_token().await.map_err(|error| {
        if error.contains("invalid_grant") {
            // Only a new consent fixes this. Say so, and show the mailbox as
            // disconnected instead of "connected" with a dead credential.
            let _ = store::set_connected(db, account_id, false);
            say(db, "Google access for this mailbox has expired or was revoked. Choose Reconnect on this mailbox; the mail already on this Mac is kept.", "Google 授權已過期或已被撤銷。請按此信箱的「重新連接」；本機郵件會保留。")
        } else {
            say(db, "The mailbox sign-in could not be refreshed. Check your network and try again.", "信箱登入更新失敗，請檢查網絡後重試。")
        }
    })?;
    // Google can rotate a refresh token; persist a new one before using its
    // access token. An unchanged token is not rewritten: that was a Keychain
    // write on every sync, each one a chance for a password prompt.
    let after = auth.refresh_token.lock().ok().and_then(|t| t.clone());
    if after != before {
        persist_refresh(db, auth, account_id)?;
    }
    auth.get_access_token()
        .ok_or_else(|| say(db, "The mailbox sign-in did not finish. Please reconnect the mailbox.", "信箱登入未完成，請重新連接。"))
}

#[derive(Deserialize)]
struct Profile {
    #[serde(rename = "emailAddress")]
    email_address: String,
    #[serde(rename = "historyId")]
    history_id: Option<String>,
}

#[derive(Deserialize)]
struct MessageRef {
    id: String,
}

#[derive(Deserialize)]
struct MessagePage {
    #[serde(default)]
    messages: Vec<MessageRef>,
    #[serde(rename = "nextPageToken")]
    next_page_token: Option<String>,
}

async fn gmail_json<T: DeserializeOwned>(
    db: &Database,
    path: &str,
    token: &str,
    page: Option<&str>,
    query: Option<&str>,
) -> Result<T, String> {
    let mut params = Vec::new();
    if path == "messages" {
        // No INBOX restriction: archived and sent mail belong in this vault too.
        // A date-window catch-up only lists ids, so it takes the largest page.
        params.push(("maxResults", if query.is_some() { CATCH_UP_PAGE_SIZE } else { "50" }));
        if let Some(page) = page {
            params.push(("pageToken", page));
        }
        if let Some(query) = query {
            params.push(("q", query));
        }
    }
    gmail_get(db, path, token, &params).await
}

/// One Gmail read, retried with backoff when Gmail rate-limits it. Errors are
/// user-facing, in the interface language `db` holds, except the UNAUTHORIZED
/// and NOT_FOUND sentinels.
async fn gmail_get<T: DeserializeOwned>(db: &Database, path: &str, token: &str, params: &[(&str, &str)]) -> Result<T, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|_| say(db, "A network connection could not be set up. Please try again.", "未能建立網絡連線，請重試。"))?;
    let mut attempt = 0;
    loop {
        attempt += 1;
        let response = client
            .get(format!("{GMAIL_API}/{path}"))
            .bearer_auth(token)
            .query(params)
            .send()
            .await
            .map_err(|_| say(db, "Gmail could not be reached. Check your network and try again.", "未能連接 Gmail，請檢查網絡後重試。"))?;
        let status = response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err("UNAUTHORIZED".to_string());
        }
        if status == reqwest::StatusCode::NOT_FOUND {
            return Err("NOT_FOUND".to_string());
        }
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            if gmail::is_retryable_status(status.as_u16(), &body) && attempt < MAX_ATTEMPTS {
                tokio::time::sleep(gmail::retry_delay(attempt)).await;
                continue;
            }
            let code = status.as_u16();
            return Err(say(
                db,
                &format!("Gmail could not be read just now ({code}). Try again later; if it keeps failing, reconnect the mailbox."),
                &format!("暫時未能讀取 Gmail（{code}），請稍後重試；若持續失敗，請重新連接信箱。"),
            ));
        }
        return response
            .json()
            .await
            .map_err(|_| say(db, "Gmail's reply could not be read. Try again later.", "未能解析 Gmail 回覆格式，請稍後重試。"));
    }
}

/// Connect a mailbox. `reconnect` is the id of a mailbox to sign in again:
/// Google's page opens on its address instead of the account chooser, and a
/// sign-in that ends on any other account changes nothing (`WRONG_ACCOUNT`).
/// `main` is the Assistant's Google connection, which a revocation must spare.
pub async fn connect(
    db: &Database,
    state: &MailSyncState,
    main: &GoogleAuth,
    reconnect: Option<&str>,
) -> Result<MailAccount, String> {
    let _operation = state.operation.lock().await;
    let expected = reconnect.map(|id| store::get_account(db, id)).transpose()?;
    // Reconnecting a mailbox Free does not include needs Pro; asked before
    // the browser opens. A new mailbox is checked once its address is known.
    if let Some(account) = &expected {
        if super::additional::connection_needs_pro(db, &account.email, Some(&account.id))? {
            crate::plan::require_pro().await?;
        }
    }
    let auth = auth_instance(db)?;
    let scopes = MAILBOX_SCOPES.iter().map(|s| s.to_string()).collect();
    auth.start_mailbox_flow(scopes, expected.as_ref().map(|account| account.email.as_str()))
        .await
        .map_err(|_| say(db, "The Google sign-in did not finish or was cancelled. Please try again.", "Google 登入未完成或已取消，請重試。"))?;
    require_gmail(db, &auth)?;
    // Google's consent screen lets the user untick Calendar and keep mail.
    let calendar = granted(&auth, super::additional::CALENDAR_SCOPE);
    let token = auth
        .ensure_access_token()
        .await
        .map_err(|_| say(db, "The Google sign-in failed. Please try again.", "Google 登入失敗，請重試。"))?;
    let profile: Profile = gmail_json(db, "profile", &token, None, None)
        .await
        .map_err(|_| say(db, "The Gmail account details could not be read. Please connect the mailbox again.", "未能讀取 Gmail 帳戶資料，請重新連接信箱。"))?;
    let email = profile.email_address.trim().to_lowercase();
    if email.is_empty() {
        return Err(say(db, "Google did not give the mailbox address. Please connect the mailbox again.", "Google 未提供信箱地址，請重新連接。"));
    }
    store_connection(db, main, &auth, expected.as_ref(), &email, calendar).await
}

/// Record a finished mailbox sign-in for `email`. `expected` is the mailbox
/// being reconnected, if any: a sign-in for another account stores nothing,
/// so a wrong click in the browser cannot add a second mailbox and leave the
/// first one dead.
async fn store_connection(
    db: &Database,
    main: &GoogleAuth,
    auth: &GoogleAuth,
    expected: Option<&MailAccount>,
    email: &str,
    calendar: bool,
) -> Result<MailAccount, String> {
    if expected.is_some_and(|account| !same_account(&account.email, email)) {
        drop_grant(db, main, auth, email).await;
        return Err(WRONG_ACCOUNT.to_string());
    }
    let previous = match expected {
        Some(account) => Some(account.clone()),
        None => store::find_account_by_email(db, email)?,
    };
    // A second Google mailbox is Pro. Nothing is stored for it, and the
    // grant just given is revoked unless JARVIS still uses that account.
    if super::additional::connection_needs_pro(db, email, previous.as_ref().map(|a| a.id.as_str()))? && !crate::plan::checked().await.has_pro() {
        drop_grant(db, main, auth, email).await;
        return Err(crate::plan::PRO_REQUIRED.to_string());
    }
    // A reconnected mailbox keeps its address as stored.
    let email = previous.as_ref().map_or(email, |account| account.email.as_str());
    let id = previous
        .as_ref()
        .map(|account| account.id.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    persist_refresh(db, auth, &id)?;
    match store::upsert_account(db, &id, email, true)
        .and_then(|_| store::set_calendar(db, &id, calendar))
        .and_then(|_| store::get_account(db, &id))
    {
        Ok(account) => Ok(account),
        Err(error) => {
            // A failed new DB insert must not strand a credential. Existing
            // account credentials are preserved if reconnect storage fails.
            if previous.is_none() {
                let _ = KeychainStore::delete(KEYCHAIN_SERVICE, &id);
            }
            Err(error)
        }
    }
}

/// JARVIS keeps no token from a sign-in it refused. Revoke what it just
/// granted, unless JARVIS still uses that account.
async fn drop_grant(db: &Database, main: &GoogleAuth, auth: &GoogleAuth, email: &str) {
    let grant = auth.refresh_token.lock().ok().and_then(|t| t.clone()).or_else(|| auth.get_access_token());
    if let Some(grant) = grant.filter(|_| !grant_in_use(db, main, email)) {
        if let Err(e) = crate::auth::google::revoke_grant(&grant).await {
            log::warn!("[mail] {}", e);
        }
    }
}

/// Whether JARVIS still depends on its grant for `email`: a connected mailbox
/// is on that account, or it is the Assistant's. Google revokes per OAuth
/// client and account, so revoking there would sign that out as well. What
/// cannot be confirmed counts as in use, as in `revoke_unless_shared`.
fn grant_in_use(db: &Database, main: &GoogleAuth, email: &str) -> bool {
    let mailbox = store::list_accounts(db)
        .map(|accounts| accounts.iter().any(|a| a.connected && same_account(&a.email, email)))
        .unwrap_or(true);
    mailbox || (main.is_linked() && super::additional::main_email(db).is_none_or(|m| same_account(&m, email)))
}

/// Revoke a mailbox's grant at Google before its credential is deleted, so a
/// disconnected mailbox does not stay authorised in the user's Google account.
/// Google revokes per OAuth client and account, and the assistant's main Google
/// connection uses the same client, so a mailbox on that same account is left
/// alone: revoking it would also sign out Calendar and chat. When the main
/// account cannot be confirmed (offline, say), nothing is revoked.
async fn revoke_unless_shared(db: &Database, main: &GoogleAuth, account_id: &str) {
    let Ok(account) = store::get_account(db, account_id) else { return };
    let refresh = match KeychainStore::get(KEYCHAIN_SERVICE, account_id) {
        Ok(token) if !token.is_empty() => token,
        _ => return,
    };
    if main.is_linked() {
        let main_email = match super::additional::main_email(db) {
            Some(email) => Some(email),
            // Gmail's profile only answers a main grant that includes Gmail.
            None if main.gmail_granted() => match main.ensure_access_token().await {
                Ok(token) => gmail_get::<Profile>(db, "profile", &token, &[])
                    .await
                    .ok()
                    .map(|p| p.email_address),
                Err(_) => None,
            },
            None => None,
        };
        match main_email {
            Some(email) if !same_account(&email, &account.email) => {}
            Some(_) => {
                log::info!("[mail] mailbox is the assistant's Google account; grant kept");
                return;
            }
            None => {
                log::warn!("[mail] assistant's Google account not confirmed; mailbox grant kept");
                return;
            }
        }
    }
    if let Err(e) = crate::auth::google::revoke_grant(&refresh).await {
        log::warn!("[mail] {}", e);
    }
}

fn disconnect_locked(db: &Database, account_id: &str) -> Result<(), String> {
    store::get_account(db, account_id)?;
    // Revocation at Google happens first, in `revoke_unless_shared`.
    if let Err(error) = KeychainStore::delete(KEYCHAIN_SERVICE, account_id) {
        if !KeychainStore::is_not_found(&error) {
            return Err(say(db, "The mailbox credential could not be deleted. Unlock the macOS Keychain and try again.", "未能刪除信箱憑證，請解鎖 macOS 鑰匙圈後重試。"));
        }
    }
    store::set_connected(db, account_id, false)
}

pub async fn disconnect(
    db: &Database,
    state: &MailSyncState,
    main: &GoogleAuth,
    account_id: &str,
) -> Result<(), String> {
    let _operation = state.operation.lock().await;
    revoke_unless_shared(db, main, account_id).await;
    disconnect_locked(db, account_id)
}

pub async fn remove(
    db: &Database,
    state: &MailSyncState,
    main: &GoogleAuth,
    account_id: &str,
) -> Result<(), String> {
    let _operation = state.operation.lock().await;
    revoke_unless_shared(db, main, account_id).await;
    disconnect_locked(db, account_id)?;
    store::delete_account(db, account_id)?;
    // Deleted mail would otherwise stay readable in free pages until the next
    // retention sweep.
    crate::commands::storage::reclaim_db(db);
    Ok(())
}

pub async fn sync_account(
    db: &Database,
    state: &MailSyncState,
    account_id: &str,
    older: bool,
) -> Result<MailSyncResult, String> {
    sync_account_inner(db, state, account_id, older, false).await
}

/// Restart traversal from the newest page without deleting any local data.
/// This can recover the gap when more than one page arrived since last sync.
pub async fn restart_sync(
    db: &Database,
    state: &MailSyncState,
    account_id: &str,
) -> Result<MailSyncResult, String> {
    sync_account_inner(db, state, account_id, false, true).await
}

async fn sync_account_inner(
    db: &Database,
    state: &MailSyncState,
    account_id: &str,
    older: bool,
    restart: bool,
) -> Result<MailSyncResult, String> {
    // A mailbox Free does not include stays readable but does not sync.
    if super::additional::needs_pro(db, account_id)? {
        crate::plan::require_pro().await?;
    }
    let _operation = state.operation.lock().await;
    sync_locked(db, account_id, older, restart).await
}

/// What a background sync of every connected mailbox did. A problem is a
/// mailbox that could not be synced, one whose mail could not be downloaded
/// at all, or mail given up on (`gave_up`). A note comes from a sync that
/// worked: a download Gmail keeps failing, which is retried for days, or a
/// backlog that continues on the next tick.
#[derive(Default)]
pub struct BackgroundSync {
    pub saved: usize,
    pub gave_up: bool,
    pub problems: Vec<String>,
    pub notes: Vec<String>,
}

impl BackgroundSync {
    /// Add one mailbox's sync. `mailbox` names it at the start of its line.
    fn add(&mut self, mailbox: &str, result: Result<MailSyncResult, String>) {
        match result {
            Ok(result) => {
                self.saved += result.saved;
                self.gave_up |= result.lost == LostMail::GaveUp;
                if let Some(warning) = result.warning {
                    let list = if result.lost == LostMail::Nothing { &mut self.notes } else { &mut self.problems };
                    list.push(format!("{mailbox}{warning}"));
                }
            }
            Err(error) => self.problems.push(format!("{mailbox}{error}")),
        }
    }
}

/// Background sync of every connected mailbox, one after another. None when a
/// manual sync, sign-in or removal holds the lock: the tick is skipped rather
/// than queued behind a Google sign-in window the user left open. Each
/// mailbox's error is reported without stopping the others.
pub async fn sync_connected(db: &Database) -> Result<Option<BackgroundSync>, String> {
    let Ok(_operation) = OPERATION.try_lock() else {
        return Ok(None);
    };
    let mut run = BackgroundSync::default();
    // Without Pro only the mailbox Free includes syncs; the others are
    // skipped quietly (not a problem to report) and keep their mail. With one
    // mailbox connected nothing is extra, so /me is not asked under the lock.
    let several = super::additional::connected_count(db)? > 1;
    let included = if !several || crate::plan::checked().await.has_pro() { None } else { Some(super::additional::included_mailbox(db)?) };
    let colon = say(db, ": ", "：");
    for account in store::list_accounts(db)?.into_iter().filter(|a| a.connected) {
        if included.as_ref().is_some_and(|id| id.as_deref() != Some(account.id.as_str())) {
            continue;
        }
        run.add(&format!("{}{colon}", account.email), sync_locked(db, &account.id, false, false).await);
    }
    Ok(Some(run))
}

/// A mailbox's Google session from its Keychain credential: the auth, kept
/// for refreshing after a 401, and a fresh access token.
pub(crate) async fn mailbox_session(db: &Database, account_id: &str) -> Result<(GoogleAuth, String), String> {
    let secret = KeychainStore::get(KEYCHAIN_SERVICE, account_id).map_err(|error| {
        if KeychainStore::is_not_found(&error) {
            // Only reconnecting brings a missing credential back. Show the
            // mailbox as disconnected, or the background sync fails on it
            // every tick.
            let _ = store::set_connected(db, account_id, false);
            say(db, "The credential for this mailbox was not found. Choose Reconnect on this mailbox; the mail already on this Mac is kept.", "找不到此信箱的憑證，請按此信箱的「重新連接」；本機郵件會保留。")
        } else {
            say(db, "The mailbox credential could not be read. Unlock the macOS Keychain, or reconnect the mailbox.", "未能讀取信箱憑證，請解鎖 macOS 鑰匙圈或重新連接。")
        }
    })?;
    let auth = auth_instance(db)?;
    *auth
        .refresh_token
        .lock()
        .map_err(|_| sign_in_state_unreadable(db))? = Some(secret);
    let token = refresh(db, &auth, account_id).await?;
    Ok((auth, token))
}

async fn sync_locked(
    db: &Database,
    account_id: &str,
    older: bool,
    restart: bool,
) -> Result<MailSyncResult, String> {
    crate::db::require_encrypted_for_google_data()?;
    let account = store::get_account(db, account_id)?;
    if !account.connected {
        return Err(say(db, "This mailbox is disconnected. Reconnect it first.", "此信箱已斷開，請先重新連接。"));
    }
    if older && account.last_synced.is_some() && account.next_page_token.is_none() {
        return Ok(MailSyncResult {
            saved: 0,
            has_more: false,
            warning: None,
            lost: LostMail::Nothing,
        });
    }
    let (auth, mut token) = mailbox_session(db, account_id).await?;
    if !older && !restart && account.last_synced.is_some() {
        if let Some(start) = store::history_id(db, account_id)? {
            if let Some(result) = history_sync(db, &auth, account_id, &mut token, &start).await? {
                return Ok(result);
            }
        }
    }
    // Read before listing, so mail that arrives during this sync is still
    // after the cursor. Best effort: without one, the next sync uses the date
    // window again.
    let cursor = if older {
        None
    } else {
        gmail_get::<Profile>(db, "profile", &token, &[]).await.ok().and_then(|p| p.history_id)
    };
    if !older && !restart {
        if let Some(after) = account.last_synced.as_deref().and_then(window_start) {
            return catch_up(db, &auth, account_id, token, after, cursor).await;
        }
    }
    let page_token = if older {
        account.next_page_token.as_deref()
    } else {
        None
    };
    let page = list_page(db, &auth, account_id, &mut token, page_token, None).await?;
    let mut ids: Vec<String> = page.messages.into_iter().map(|m| m.id).collect();
    // The first sync of a mailbox, until its page has been accepted.
    let first = !older && !restart && account.last_synced.is_none();
    if older || first {
        // Older pages are rarely stored already; skipping any that are saves
        // a full download each. A rescan still re-reads everything. A first
        // sync that lost a download is repeated by every background tick, and
        // downloads only what it has not stored yet.
        let known = store::known_provider_ids(db, account_id, &ids)?;
        ids.retain(|id| !known.contains(id));
    }
    let (rows, failures) = download(db, &auth, account_id, &token, ids).await;
    let saved = store::save_messages(db, account_id, &rows)?;
    let finished = page_finished(db, account_id, first, failures)?;
    let advance = advance_cursor(older, account.next_page_token.is_some(), restart, if finished { 0 } else { failures });
    // Partial pages must not initialize pagination or move past missing rows.
    if finished {
        // Only the very first sync sets last_synced here; "load older" and
        // "rescan" must not move it, or the next normal sync skips new mail.
        store::finish_sync(db, account_id, page.next_page_token.as_deref(), advance, account.last_synced.is_none())?;
        // The first page is everything new up to the cursor; older mail comes
        // through "load older" pagination, which the cursor does not cover.
        if account.last_synced.is_none() {
            if let Some(cursor) = cursor.as_deref() {
                store::set_history_id(db, account_id, Some(cursor))?;
            }
        }
    }
    let current = store::get_account(db, account_id)?;
    Ok(MailSyncResult {
        saved,
        has_more: current.next_page_token.is_some(),
        warning: if finished {
            // None, or what a first sync that gave up on a download says.
            window_warning(db, true, failures, saved)
        } else {
            Some(say(
                db,
                &format!("{failures} message(s) could not be downloaded; {saved} downloaded and saved. Run the same sync again; if it keeps failing, reconnect the mailbox."),
                &format!("有 {failures} 封郵件未能下載，成功下載的 {saved} 封已儲存。請重試相同的同步操作；若持續失敗，請重新連接信箱。"),
            ))
        },
        lost: lost_mail(finished, failures, rows.len(), current.connected),
    })
}

/// The start of the next catch-up window: one day before the last complete
/// sync (SQLite UTC "YYYY-MM-DD HH:MM:SS"), as Unix seconds for Gmail's
/// `after:`. The overlap absorbs clock skew and late-delivered mail.
fn window_start(last_synced: &str) -> Option<i64> {
    chrono::NaiveDateTime::parse_from_str(last_synced, "%Y-%m-%d %H:%M:%S")
        .ok()
        .map(|at| at.and_utc().timestamp() - 86_400)
}

async fn list_page(
    db: &Database,
    auth: &GoogleAuth,
    account_id: &str,
    token: &mut String,
    page: Option<&str>,
    query: Option<&str>,
) -> Result<MessagePage, String> {
    match gmail_json::<MessagePage>(db, "messages", token, page, query).await {
        Err(error) if error == "UNAUTHORIZED" => {
            *token = refresh(db, auth, account_id).await?;
            gmail_json::<MessagePage>(db, "messages", token, page, query)
                .await
                .map_err(|error| {
                    if error == "UNAUTHORIZED" {
                        access_no_longer_valid(db)
                    } else {
                        error
                    }
                })
        }
        result => result,
    }
}

/// What a second 401, after a refresh, says.
fn access_no_longer_valid(db: &Database) -> String {
    say(db, "Access to this mailbox is no longer valid. Please reconnect it.", "信箱授權已失效，請重新連接。")
}

/// A message deleted after it was listed (a draft, an emptied trash). Not a
/// failure: it can never be downloaded, and counting it held the window open.
fn is_gone(error: &str) -> bool {
    error.starts_with("Gmail API error: 404")
}

/// Download full messages, retrying only the ones that failed with 401 after
/// one refresh, so a mid-page token expiry keeps every body already read.
async fn download(
    db: &Database,
    auth: &GoogleAuth,
    account_id: &str,
    token: &str,
    ids: Vec<String>,
) -> (Vec<(gmail::GmailMessage, String)>, usize) {
    let results = stream::iter(ids.into_iter().map(|id| {
        let token = token.to_string();
        async move {
            let result = gmail::get_message_full(&token, &id).await;
            (id, result)
        }
    }))
    .buffer_unordered(4)
    .collect::<Vec<_>>()
    .await;
    let mut rows = Vec::new();
    let mut unauthorized = Vec::new();
    let mut failures = 0;
    for (id, result) in results {
        match result {
            Ok(row) => rows.push(row),
            Err(error) if error == "UNAUTHORIZED" => unauthorized.push(id),
            Err(error) if is_gone(&error) => {}
            Err(_) => failures += 1,
        }
    }
    if !unauthorized.is_empty() {
        match refresh(db, auth, account_id).await {
            Ok(refreshed) => {
                let retries = stream::iter(unauthorized.into_iter().map(|id| {
                    let token = refreshed.clone();
                    async move { gmail::get_message_full(&token, &id).await }
                }))
                .buffer_unordered(4)
                .collect::<Vec<_>>()
                .await;
                for result in retries {
                    match result {
                        Ok(row) => rows.push(row),
                        Err(error) if is_gone(&error) => {}
                        Err(_) => failures += 1,
                    }
                }
            }
            Err(_) => failures += unauthorized.len(),
        }
    }
    (rows, failures)
}

#[derive(Deserialize)]
struct MinimalMessage {
    #[serde(rename = "labelIds", default)]
    label_ids: Vec<String>,
}

/// Mail read or archived in Gmail should look the same here. A catch-up only
/// downloads new messages, so re-read the labels of the newest stored ones
/// (format=minimal, a few hundred bytes each). Best effort: failures are
/// ignored and retried on the next sync.
async fn refresh_labels(db: &Database, account_id: &str, token: &str, ids: Vec<String>) {
    let results = stream::iter(ids.into_iter().map(|id| async move {
        let found = gmail_json::<MinimalMessage>(db, &format!("messages/{id}?format=minimal"), token, None, None).await;
        (id, found)
    }))
    .buffer_unordered(8)
    .collect::<Vec<_>>()
    .await;
    for (id, found) in results {
        if let Ok(message) = found {
            let is_read = !message.label_ids.iter().any(|l| l == "UNREAD");
            let is_inbox = message.label_ids.iter().any(|l| l == "INBOX");
            let _ = store::update_labels(db, account_id, &id, is_read, is_inbox);
        }
    }
}

/// Normal sync once an account has history: list every message since the
/// last complete sync (not just the newest page of 50, which silently skipped
/// anything beyond it) and download only the ones not stored yet.
async fn catch_up(
    db: &Database,
    auth: &GoogleAuth,
    account_id: &str,
    mut token: String,
    after: i64,
    cursor: Option<String>,
) -> Result<MailSyncResult, String> {
    let query = format!("after:{after}");
    let mut page_token: Option<String> = None;
    let mut new_ids = Vec::new();
    let mut stored_recent = Vec::new();
    let mut complete = false;
    for _ in 0..CATCH_UP_PAGES {
        let page = list_page(db, auth, account_id, &mut token, page_token.as_deref(), Some(&query)).await?;
        let ids: Vec<String> = page.messages.into_iter().map(|m| m.id).collect();
        let known = store::known_provider_ids(db, account_id, &ids)?;
        for id in ids {
            if !known.contains(&id) {
                new_ids.push(id);
            } else if stored_recent.len() < LABEL_REFRESH {
                stored_recent.push(id);
            }
        }
        page_token = page.next_page_token;
        if page_token.is_none() {
            complete = true;
            break;
        }
        if new_ids.len() >= CATCH_UP_LIMIT {
            break;
        }
    }
    if new_ids.len() > CATCH_UP_LIMIT {
        new_ids.truncate(CATCH_UP_LIMIT);
        complete = false;
    }
    let (rows, failures) = download(db, auth, account_id, &token, new_ids).await;
    let saved = store::save_messages(db, account_id, &rows)?;
    refresh_labels(db, account_id, &token, stored_recent).await;
    let finished = window_finished(db, account_id, complete, failures)?;
    if finished {
        store::finish_sync(db, account_id, None, false, true)?;
        if let Some(cursor) = cursor.as_deref() {
            store::set_history_id(db, account_id, Some(cursor))?;
        }
    }
    let current = store::get_account(db, account_id)?;
    Ok(MailSyncResult {
        saved,
        has_more: current.next_page_token.is_some(),
        warning: window_warning(db, finished, failures, saved),
        lost: lost_mail(finished, failures, rows.len(), current.connected),
    })
}

/// Whether the page a sync just downloaded is accepted, so that the sync
/// moves on. The very first sync of a mailbox is repeated by every
/// background tick until it is, so its lost downloads get the give-up window
/// of a catch-up (`window_finished`). "Load older" and "rescan" run only on a
/// click and stay on a page that lost a download.
fn page_finished(db: &Database, account_id: &str, first: bool, failures: usize) -> Result<bool, String> {
    if first {
        window_finished(db, account_id, true, failures)
    } else {
        Ok(failures == 0)
    }
}

/// Whether a sync covered its whole window. A window whose listing completed
/// but lost downloads stays open until it has been retried for
/// GIVE_UP_WINDOW_SECS, then is accepted with a warning.
fn window_finished(db: &Database, account_id: &str, complete: bool, failures: usize) -> Result<bool, String> {
    if !complete {
        return Ok(false);
    }
    if failures == 0 || store::retrying_for(db, account_id)? > GIVE_UP_WINDOW_SECS {
        store::clear_retry(db, account_id)?;
        return Ok(true);
    }
    Ok(false)
}

/// What the failed downloads of one sync mean for the mailbox. A single
/// message is not "everything" even when nothing else was downloaded: once
/// the mail around it is stored, the one message Gmail keeps refusing is all
/// that every sync for the next days has left to download. It is when Google
/// withdrew the mailbox meanwhile, because no later run will try it.
fn lost_mail(finished: bool, failures: usize, downloaded: usize, connected: bool) -> LostMail {
    if finished && failures > 0 {
        LostMail::GaveUp
    } else if downloaded == 0 && (failures > 1 || (failures == 1 && !connected)) {
        LostMail::Everything
    } else {
        LostMail::Nothing
    }
}

fn window_warning(db: &Database, finished: bool, failures: usize, saved: usize) -> Option<String> {
    if failures > 0 && finished {
        Some(say(
            db,
            &format!("{failures} message(s) could not be downloaded for several days and were skipped. To get them back, choose Manage on the mailbox, then Rescan from newest."),
            &format!("有 {failures} 封郵件多日未能下載，已略過；如需補回，請在信箱「管理」選擇「由最新郵件重新掃描」。"),
        ))
    } else if failures > 0 {
        Some(say(
            db,
            &format!("{failures} message(s) could not be downloaded; {saved} downloaded and saved. Choose Sync to try again."),
            &format!("有 {failures} 封郵件未能下載，成功下載的 {saved} 封已儲存。請再按「同步」重試。"),
        ))
    } else if !finished {
        Some(say(db, "Newer mail is still waiting to be downloaded. Choose Sync again to continue.", "仍有較新的郵件未下載，請再按「同步」繼續。"))
    } else {
        None
    }
}

#[derive(Deserialize)]
struct HistoryPage {
    #[serde(default)]
    history: Vec<HistoryRecord>,
    #[serde(rename = "nextPageToken")]
    next_page_token: Option<String>,
    #[serde(rename = "historyId")]
    history_id: Option<String>,
}

#[derive(Deserialize)]
struct HistoryRecord {
    #[serde(rename = "messagesAdded", default)]
    messages_added: Vec<HistoryChange>,
    #[serde(rename = "messagesDeleted", default)]
    messages_deleted: Vec<HistoryChange>,
    #[serde(rename = "labelsAdded", default)]
    labels_added: Vec<HistoryChange>,
    #[serde(rename = "labelsRemoved", default)]
    labels_removed: Vec<HistoryChange>,
}

/// One entry of messagesAdded, labelsAdded or labelsRemoved. `label_ids` is
/// the labels that changed; it is empty for messagesAdded.
#[derive(Deserialize)]
struct HistoryChange {
    message: HistoryMessage,
    #[serde(rename = "labelIds", default)]
    label_ids: Vec<String>,
}

#[derive(Deserialize)]
struct HistoryMessage {
    id: String,
    #[serde(rename = "labelIds", default)]
    label_ids: Vec<String>,
}

type LabelChange = (String, Option<bool>, Option<bool>);

/// What a run of history records means here: messages to download, oldest
/// first, each message's final read and inbox change, and messages to remove.
/// Spam, trash and drafts are skipped, as the date-window listing skips them;
/// a draft being edited would otherwise add a message on every autosave. Mail
/// deleted, trashed or marked spam is removed, and mail taken back out of the
/// trash or spam is downloaded again; a message's last event decides.
fn collect_history(records: Vec<HistoryRecord>) -> (Vec<String>, Vec<LabelChange>, Vec<String>) {
    let mut order = Vec::new();
    let mut present = std::collections::HashMap::new();
    let mut mark = |id: String, keep: bool| {
        if present.insert(id.clone(), keep).is_none() {
            order.push(id);
        }
    };
    let mut changes: Vec<LabelChange> = Vec::new();
    let mut index = std::collections::HashMap::new();
    let mut note = |id: String, labels: &[String], present: bool, changes: &mut Vec<LabelChange>| {
        let read = labels.iter().any(|l| l == "UNREAD").then_some(!present);
        let inbox = labels.iter().any(|l| l == "INBOX").then_some(present);
        if read.is_none() && inbox.is_none() {
            return;
        }
        let at = *index.entry(id.clone()).or_insert_with(|| {
            changes.push((id, None, None));
            changes.len() - 1
        });
        let entry = &mut changes[at];
        entry.1 = read.or(entry.1);
        entry.2 = inbox.or(entry.2);
    };
    let binned = |labels: &[String]| labels.iter().any(|l| l == "SPAM" || l == "TRASH");
    for record in records {
        for change in record.messages_added {
            let skip = change.message.label_ids.iter().any(|l| l == "SPAM" || l == "TRASH" || l == "DRAFT");
            if !skip {
                mark(change.message.id, true);
            }
        }
        for change in record.messages_deleted {
            mark(change.message.id, false);
        }
        for change in record.labels_added {
            if binned(&change.label_ids) {
                mark(change.message.id.clone(), false);
            }
            note(change.message.id, &change.label_ids, true, &mut changes);
        }
        for change in record.labels_removed {
            if binned(&change.label_ids) {
                mark(change.message.id.clone(), true);
            }
            note(change.message.id, &change.label_ids, false, &mut changes);
        }
    }
    let (added, removed): (Vec<String>, Vec<String>) = order.into_iter().partition(|id| present[id]);
    (added, changes, removed)
}

async fn history_page(
    db: &Database,
    auth: &GoogleAuth,
    account_id: &str,
    token: &mut String,
    start: &str,
    page: Option<&str>,
) -> Result<HistoryPage, String> {
    let mut params = vec![
        ("startHistoryId", start),
        ("maxResults", "500"),
        ("historyTypes", "messageAdded"),
        ("historyTypes", "messageDeleted"),
        ("historyTypes", "labelAdded"),
        ("historyTypes", "labelRemoved"),
    ];
    if let Some(page) = page {
        params.push(("pageToken", page));
    }
    match gmail_get::<HistoryPage>(db, "history", token, &params).await {
        Err(error) if error == "UNAUTHORIZED" => {
            *token = refresh(db, auth, account_id).await?;
            gmail_get::<HistoryPage>(db, "history", token, &params).await.map_err(|error| {
                if error == "UNAUTHORIZED" {
                    access_no_longer_valid(db)
                } else {
                    error
                }
            })
        }
        result => result,
    }
}

/// Normal sync once a cursor exists: read only what changed since it (2
/// units a page) instead of re-listing a day of mail and re-reading 50
/// messages' labels (about 1,000 units). None when Gmail no longer keeps
/// history that far back; the cursor is dropped and the caller falls back to
/// the date window, which sets a new one.
async fn history_sync(
    db: &Database,
    auth: &GoogleAuth,
    account_id: &str,
    token: &mut String,
    start: &str,
) -> Result<Option<MailSyncResult>, String> {
    let mut page_token: Option<String> = None;
    let mut records = Vec::new();
    let mut latest: Option<String> = None;
    let mut complete = false;
    for _ in 0..HISTORY_PAGES {
        let page = match history_page(db, auth, account_id, token, start, page_token.as_deref()).await {
            Err(error) if error == "NOT_FOUND" => {
                store::set_history_id(db, account_id, None)?;
                return Ok(None);
            }
            result => result?,
        };
        records.extend(page.history);
        latest = page.history_id.or(latest);
        page_token = page.next_page_token;
        if page_token.is_none() {
            complete = true;
            break;
        }
    }
    let (added, labels, removed) = collect_history(records);
    log::info!("[mail] history sync: {} added, {} label changes, {} removed", added.len(), labels.len(), removed.len());
    store::delete_messages(db, account_id, &removed)?;
    let known = store::known_provider_ids(db, account_id, &added)?;
    let mut new_ids: Vec<String> = added.into_iter().filter(|id| !known.contains(id)).collect();
    if new_ids.len() > CATCH_UP_LIMIT {
        // Oldest first; the rest are listed again from the same cursor.
        new_ids.truncate(CATCH_UP_LIMIT);
        complete = false;
    }
    let fresh: std::collections::HashSet<String> = new_ids.iter().cloned().collect();
    let (rows, failures) = download(db, auth, account_id, token, new_ids).await;
    let saved = store::save_messages(db, account_id, &rows)?;
    // Just-downloaded messages already carry their current labels.
    let changes: Vec<LabelChange> = labels.into_iter().filter(|(id, ..)| !fresh.contains(id)).collect();
    store::apply_label_changes(db, account_id, &changes)?;
    let finished = window_finished(db, account_id, complete, failures)?;
    if finished {
        store::finish_sync(db, account_id, None, false, true)?;
        if let Some(latest) = latest.as_deref() {
            store::set_history_id(db, account_id, Some(latest))?;
        }
    }
    let current = store::get_account(db, account_id)?;
    Ok(Some(MailSyncResult {
        saved,
        has_more: current.next_page_token.is_some(),
        warning: window_warning(db, finished, failures, saved),
        lost: lost_mail(finished, failures, rows.len(), current.connected),
    }))
}

// Ordinary refreshes preserve active older-mail traversal; an exhausted
// traversal can start again, and an explicit restart replaces an active cursor.
fn advance_cursor(older: bool, has_cursor: bool, restart: bool, failures: usize) -> bool {
    failures == 0 && (older || restart || !has_cursor)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// If the Keychain refused the database key, the database is plain
    /// SQLite on disk. Mail is not downloaded into it.
    #[tokio::test]
    async fn sync_is_paused_while_the_database_is_stored_unencrypted() {
        let (db, a, _) = two_accounts();
        let state = MailSyncState::new();
        let error = crate::db::TEST_STORED_UNENCRYPTED.scope(true, sync_account(&db, &state, &a, false)).await.err();
        assert_eq!(error.as_deref(), Some(crate::db::UNENCRYPTED_SYNC_PAUSED));
    }

    fn two_accounts() -> (Database, String, String) {
        let db = crate::db::test_database();
        let a = uuid::Uuid::new_v4().to_string();
        let b = uuid::Uuid::new_v4().to_string();
        store::upsert_account(&db, &a, "first@example.com", true).unwrap();
        store::upsert_account(&db, &b, "second@example.com", true).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO mail_messages(id,account_id,provider_id,body,received_at) VALUES
                (1,?1,'same-id','First account private body','2026-09-10'),
                (2,?2,'same-id','Second account private body','2026-09-10')",
                rusqlite::params![a, b],
            )
            .unwrap();
            conn.execute_batch(
                "INSERT INTO mail_groups(id,name) VALUES (1,'Shared group');
                INSERT INTO mail_group_members(group_id,message_id) VALUES (1,1),(1,2);
                INSERT INTO mail_memories(id,group_id,content,kind,source_message_id) VALUES
                (1,1,'First account sourced note','fact',1),
                (2,1,'Second account sourced note','fact',2),
                (3,1,'Independent user preference','preference',NULL);",
            )
            .unwrap();
        }
        // KeychainStore uses its memory backend in tests, never macOS secrets.
        KeychainStore::put(KEYCHAIN_SERVICE, &a, "first-test-refresh").unwrap();
        KeychainStore::put(KEYCHAIN_SERVICE, &b, "second-test-refresh").unwrap();
        (db, a, b)
    }

    #[tokio::test]
    async fn disconnect_keeps_local_mail_and_other_account_credentials() {
        let (db, a, b) = two_accounts();
        let state = MailSyncState::new();
        // No assistant Google connection: nothing is shared, so the grant is revoked.
        let main = GoogleAuth::new_empty();
        disconnect(&db, &state, &main, &a).await.unwrap();
        assert!(crate::auth::google::REVOKED_IN_TESTS
            .lock()
            .unwrap()
            .contains(&"first-test-refresh".to_string()));
        assert!(!store::get_account(&db, &a).unwrap().connected);
        assert_eq!(store::get_account(&db, &a).unwrap().message_count, 1);
        assert!(KeychainStore::is_not_found(
            &KeychainStore::get(KEYCHAIN_SERVICE, &a).unwrap_err()
        ));
        assert!(store::get_account(&db, &b).unwrap().connected);
        assert_eq!(
            KeychainStore::get(KEYCHAIN_SERVICE, &b).unwrap(),
            "second-test-refresh"
        );
        let notes: i64 = db
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT count(*) FROM mail_memories", [], |row| row.get(0))
            .unwrap();
        assert_eq!(notes, 3);
        // Repeated disconnect is valid even when its credential is already gone.
        disconnect(&db, &state, &main, &a).await.unwrap();
        KeychainStore::delete(KEYCHAIN_SERVICE, &b).unwrap();
    }

    /// A mailbox sign-in as it comes back from Google, with its own grant.
    fn signed_in(refresh: &str) -> GoogleAuth {
        let auth = GoogleAuth::new_empty();
        *auth.refresh_token.lock().unwrap() = Some(refresh.to_string());
        auth
    }

    /// The bug: a dead or disconnected mailbox could only be brought back
    /// through the generic connect. Reconnecting it restores that mailbox:
    /// same id, local mail kept, a new credential, and no second mailbox.
    #[tokio::test]
    async fn reconnecting_a_mailbox_restores_the_same_one_with_its_mail() {
        let (db, a, b) = two_accounts();
        let (state, main) = (MailSyncState::new(), GoogleAuth::new_empty());
        disconnect(&db, &state, &main, &a).await.unwrap();
        let expected = store::get_account(&db, &a).unwrap();
        assert!(!expected.connected);

        let grant = uuid::Uuid::new_v4().to_string();
        let account = store_connection(&db, &main, &signed_in(&grant), Some(&expected), "First@Example.com", true).await.unwrap();
        assert_eq!((account.id.as_str(), account.email.as_str()), (a.as_str(), "first@example.com"));
        assert!(account.connected && account.calendar);
        assert_eq!(account.message_count, 1, "local mail is kept");
        assert_eq!(KeychainStore::get(KEYCHAIN_SERVICE, &a).unwrap(), grant);
        assert_eq!(store::list_accounts(&db).unwrap().len(), 2, "no second mailbox");
        assert!(!crate::auth::google::REVOKED_IN_TESTS.lock().unwrap().contains(&grant));
        for id in [a, b] {
            KeychainStore::delete(KEYCHAIN_SERVICE, &id).unwrap();
        }
    }

    /// Free includes one Google mailbox. Without Pro a second one is refused
    /// after sign-in: nothing stored, the grant revoked; the extra mailbox
    /// already stored keeps its mail but is neither synced nor reconnected.
    #[tokio::test]
    async fn without_pro_a_second_mailbox_is_refused_and_an_extra_one_stops_syncing() {
        use crate::plan::{tests::set as plan, Access, PRO_REQUIRED};
        let (db, a, b) = two_accounts();
        let (state, main) = (MailSyncState::new(), GoogleAuth::new_empty());
        let _free = plan(Access::Free);

        let grant = uuid::Uuid::new_v4().to_string();
        let result = store_connection(&db, &main, &signed_in(&grant), None, "third@example.com", true).await;
        assert_eq!(result.err().as_deref(), Some(PRO_REQUIRED));
        assert_eq!(store::list_accounts(&db).unwrap().len(), 2, "nothing stored");
        assert!(crate::auth::google::REVOKED_IN_TESTS.lock().unwrap().contains(&grant));

        // `a` is the one Free includes (first connected); `b` is extra.
        assert_eq!(sync_account_inner(&db, &state, &b, false, false).await.err().as_deref(), Some(PRO_REQUIRED));
        let extra = store::get_account(&db, &b).unwrap();
        assert!(extra.connected && extra.message_count == 1, "kept, readable");
        let grant = uuid::Uuid::new_v4().to_string();
        assert_eq!(store_connection(&db, &main, &signed_in(&grant), Some(&extra), "second@example.com", true).await.err().as_deref(), Some(PRO_REQUIRED));
        // Reconnecting the included mailbox stays free.
        let included = store::get_account(&db, &a).unwrap();
        assert!(store_connection(&db, &main, &signed_in(&uuid::Uuid::new_v4().to_string()), Some(&included), "first@example.com", true).await.is_ok());

        let _pro = plan(Access::Pro);
        let grant = uuid::Uuid::new_v4().to_string();
        assert!(store_connection(&db, &main, &signed_in(&grant), None, "third@example.com", true).await.is_ok());
        assert_eq!(store::list_accounts(&db).unwrap().len(), 3);
        for account in store::list_accounts(&db).unwrap() {
            let _ = KeychainStore::delete(KEYCHAIN_SERVICE, &account.id);
        }
    }

    /// Google's page opens on the mailbox's address, but the user can still
    /// pick another account there. Then nothing changes: no second mailbox,
    /// no credential, and the grant just given is revoked.
    #[tokio::test]
    async fn a_reconnect_that_ended_on_another_account_changes_nothing() {
        let (db, a, b) = two_accounts();
        let (state, main) = (MailSyncState::new(), GoogleAuth::new_empty());
        disconnect(&db, &state, &main, &a).await.unwrap();
        let expected = store::get_account(&db, &a).unwrap();

        let grant = uuid::Uuid::new_v4().to_string();
        let result = store_connection(&db, &main, &signed_in(&grant), Some(&expected), "stranger@example.com", true).await;
        assert_eq!(result.err().as_deref(), Some(WRONG_ACCOUNT));
        assert_eq!(store::list_accounts(&db).unwrap().len(), 2, "no second mailbox");
        assert!(!store::get_account(&db, &a).unwrap().connected, "still the one to reconnect");
        assert!(KeychainStore::is_not_found(&KeychainStore::get(KEYCHAIN_SERVICE, &a).unwrap_err()), "no credential stored");
        assert!(crate::auth::google::REVOKED_IN_TESTS.lock().unwrap().contains(&grant), "JARVIS keeps no grant for that account");
        KeychainStore::delete(KEYCHAIN_SERVICE, &b).unwrap();
    }

    /// Google revokes per app and account. When the account chosen by
    /// mistake is one JARVIS still uses (another connected mailbox, or the
    /// Assistant's account), revoking would sign that out, so it is left.
    #[tokio::test]
    async fn a_wrong_account_that_jarvis_still_uses_is_not_revoked() {
        let (db, a, b) = two_accounts();
        let state = MailSyncState::new();
        disconnect(&db, &state, &GoogleAuth::new_empty(), &a).await.unwrap();
        let expected = store::get_account(&db, &a).unwrap();
        let revoked = |grant: &String| crate::auth::google::REVOKED_IN_TESTS.lock().unwrap().contains(grant);

        // Another connected mailbox.
        let grant = uuid::Uuid::new_v4().to_string();
        let result = store_connection(&db, &GoogleAuth::new_empty(), &signed_in(&grant), Some(&expected), "second@example.com", true).await;
        assert_eq!(result.err().as_deref(), Some(WRONG_ACCOUNT));
        assert!(!revoked(&grant));
        assert_eq!(KeychainStore::get(KEYCHAIN_SERVICE, &b).unwrap(), "second-test-refresh", "its credential is untouched");

        // The Assistant's account, and one whose address is not on record.
        let main = GoogleAuth::signed_in_for_tests(&["https://www.googleapis.com/auth/calendar.events"]);
        let grant = uuid::Uuid::new_v4().to_string();
        let result = store_connection(&db, &main, &signed_in(&grant), Some(&expected), "me@example.com", true).await;
        assert_eq!(result.err().as_deref(), Some(WRONG_ACCOUNT));
        assert!(!revoked(&grant), "the Assistant's address is unconfirmed: keep");
        db.conn.lock().unwrap().execute(
            "INSERT INTO user_preferences (key, value) VALUES (?1, 'me@example.com')",
            [super::super::additional::MAIN_EMAIL_KEY],
        ).unwrap();
        let _ = store_connection(&db, &main, &signed_in(&grant), Some(&expected), "ME@example.com", true).await;
        assert!(!revoked(&grant), "the Assistant's own account");
        let _ = store_connection(&db, &main, &signed_in(&grant), Some(&expected), "stranger@example.com", true).await;
        assert!(revoked(&grant), "an account JARVIS does not use");
        assert_eq!(store::list_accounts(&db).unwrap().len(), 2);
        KeychainStore::delete(KEYCHAIN_SERVICE, &b).unwrap();
    }

    /// Google can spell one account two ways (googlemail.com and gmail.com).
    /// That is the mailbox being reconnected, not another account: refusing
    /// it would also revoke the grant the user had just given. The same goes
    /// for every revocation guard.
    #[tokio::test]
    async fn one_account_under_two_spellings_is_reconnected_and_never_revoked() {
        let db = crate::db::test_database();
        let (alex, other) = (uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string());
        store::upsert_account(&db, &alex, "alex@googlemail.com", false).unwrap();
        store::upsert_account(&db, &other, "other@example.com", false).unwrap();
        let revoked = |grant: &String| crate::auth::google::REVOKED_IN_TESTS.lock().unwrap().contains(grant);

        let expected = store::get_account(&db, &alex).unwrap();
        let grant = uuid::Uuid::new_v4().to_string();
        let account = store_connection(&db, &GoogleAuth::new_empty(), &signed_in(&grant), Some(&expected), "alex@gmail.com", true).await.unwrap();
        assert_eq!((account.id.as_str(), account.email.as_str()), (alex.as_str(), "alex@googlemail.com"));
        assert!(account.connected);
        assert!(!revoked(&grant));
        assert_eq!(store::list_accounts(&db).unwrap().len(), 2, "no second mailbox");

        // Reconnecting the other mailbox ends on Alex's account by mistake:
        // refused, but the grant Alex's connected mailbox uses is kept.
        let expected = store::get_account(&db, &other).unwrap();
        let grant = uuid::Uuid::new_v4().to_string();
        let result = store_connection(&db, &GoogleAuth::new_empty(), &signed_in(&grant), Some(&expected), "Alex@Gmail.com", true).await;
        assert_eq!(result.err().as_deref(), Some(WRONG_ACCOUNT));
        assert!(!revoked(&grant), "a connected mailbox is on that account");

        // Likewise the Assistant's account, recorded under the other spelling.
        let main = GoogleAuth::signed_in_for_tests(&["https://www.googleapis.com/auth/calendar.events"]);
        db.conn.lock().unwrap().execute(
            "INSERT INTO user_preferences (key, value) VALUES (?1, 'me@googlemail.com')",
            [super::super::additional::MAIN_EMAIL_KEY],
        ).unwrap();
        let result = store_connection(&db, &main, &signed_in(&grant), Some(&expected), "me@gmail.com", true).await;
        assert_eq!(result.err().as_deref(), Some(WRONG_ACCOUNT));
        assert!(!revoked(&grant), "the Assistant's own account");
        KeychainStore::delete(KEYCHAIN_SERVICE, &alex).unwrap();
    }

    /// The generic connect keeps its behaviour: any account may be chosen. A
    /// new address is a new mailbox; a known one is that mailbox again.
    #[tokio::test]
    async fn connecting_without_a_mailbox_in_mind_accepts_any_account() {
        let (db, a, b) = two_accounts();
        let main = GoogleAuth::new_empty();
        let added = store_connection(&db, &main, &signed_in("third-test-refresh"), None, "third@example.com", false).await.unwrap();
        assert!(added.connected && !added.calendar);
        assert_eq!(store::list_accounts(&db).unwrap().len(), 3);
        let again = store_connection(&db, &main, &signed_in("first-again"), None, "first@example.com", true).await.unwrap();
        assert_eq!(again.id, a);
        assert_eq!(store::list_accounts(&db).unwrap().len(), 3);
        for id in [a, b, added.id] {
            KeychainStore::delete(KEYCHAIN_SERVICE, &id).unwrap();
        }
    }

    /// Gmail is optional for the Assistant now, so its address may come from
    /// the userinfo call alone. That still decides whether disconnecting a
    /// mailbox revokes its grant.
    #[tokio::test]
    async fn a_calendar_only_main_account_still_decides_mailbox_revocation() {
        let (db, a, b) = two_accounts();
        let (kept, revoked) = (uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string());
        KeychainStore::put(KEYCHAIN_SERVICE, &a, &kept).unwrap();
        KeychainStore::put(KEYCHAIN_SERVICE, &b, &revoked).unwrap();
        db.conn.lock().unwrap().execute(
            "INSERT INTO user_preferences (key, value) VALUES (?1, 'first@example.com')",
            [super::super::additional::MAIN_EMAIL_KEY],
        ).unwrap();
        let main = GoogleAuth::signed_in_for_tests(&["https://www.googleapis.com/auth/calendar.events"]);
        let state = MailSyncState::new();
        disconnect(&db, &state, &main, &a).await.unwrap();
        disconnect(&db, &state, &main, &b).await.unwrap();
        let sent = crate::auth::google::REVOKED_IN_TESTS.lock().unwrap().clone();
        assert!(!sent.contains(&kept), "the main account's own mailbox shares its grant");
        assert!(sent.contains(&revoked), "another account's mailbox is revoked");
    }

    #[tokio::test]
    async fn remove_deletes_only_selected_mail_and_its_sourced_notes() {
        let (db, a, b) = two_accounts();
        remove(&db, &MailSyncState::new(), &GoogleAuth::new_empty(), &a).await.unwrap();
        assert!(store::get_account(&db, &a).is_err());
        assert!(KeychainStore::is_not_found(
            &KeychainStore::get(KEYCHAIN_SERVICE, &a).unwrap_err()
        ));
        assert_eq!(store::get_account(&db, &b).unwrap().message_count, 1);
        assert_eq!(
            KeychainStore::get(KEYCHAIN_SERVICE, &b).unwrap(),
            "second-test-refresh"
        );
        let conn = db.conn.lock().unwrap();
        let body: String = conn
            .query_row("SELECT body FROM mail_messages", [], |row| row.get(0))
            .unwrap();
        assert_eq!(body, "Second account private body");
        let mut statement = conn
            .prepare("SELECT id FROM mail_memories ORDER BY id")
            .unwrap();
        let notes = statement
            .query_map([], |row| row.get::<_, i64>(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(notes, vec![2, 3]);
        let memberships: i64 = conn
            .query_row(
                "SELECT count(*) FROM mail_group_members WHERE message_id=2",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(memberships, 1);
        let groups: i64 = conn
            .query_row("SELECT count(*) FROM mail_groups", [], |row| row.get(0))
            .unwrap();
        assert_eq!(groups, 1);
        KeychainStore::delete(KEYCHAIN_SERVICE, &b).unwrap();
    }

    #[test]
    fn catch_up_window_starts_a_day_before_the_last_complete_sync() {
        assert_eq!(window_start("2026-09-25 18:01:23"), Some(1_790_359_283 - 86_400));
        assert_eq!(window_start("not a date"), None);
    }

    fn history(json: &str) -> Vec<HistoryRecord> {
        serde_json::from_str::<HistoryPage>(json).unwrap().history
    }

    #[test]
    fn history_lists_new_mail_once_and_skips_spam_trash_and_drafts() {
        let (added, _, _) = collect_history(history(r#"{"history":[
            {"messagesAdded":[{"message":{"id":"a","labelIds":["INBOX","UNREAD"]}}]},
            {"messagesAdded":[{"message":{"id":"s","labelIds":["SPAM"]}},{"message":{"id":"t","labelIds":["TRASH"]}}]},
            {"messagesAdded":[{"message":{"id":"d","labelIds":["DRAFT"]}},{"message":{"id":"b","labelIds":["SENT"]}}]},
            {"messagesAdded":[{"message":{"id":"a","labelIds":["INBOX"]}}]}
        ],"historyId":"99"}"#));
        assert_eq!(added, vec!["a", "b"]);
    }

    /// Mail deleted, trashed or marked spam in Gmail used to stay on this Mac
    /// for good; mail taken back out of the trash comes back.
    #[test]
    fn history_removes_deleted_trashed_and_spam_mail_and_restores_untrashed_mail() {
        let (added, _, removed) = collect_history(history(r#"{"history":[
            {"messagesDeleted":[{"message":{"id":"deleted"}}]},
            {"labelsAdded":[{"message":{"id":"trashed"},"labelIds":["TRASH"]}]},
            {"labelsAdded":[{"message":{"id":"spam"},"labelIds":["SPAM","UNREAD"]}]},
            {"labelsAdded":[{"message":{"id":"back"},"labelIds":["TRASH"]}]},
            {"labelsRemoved":[{"message":{"id":"back"},"labelIds":["TRASH"]}]},
            {"messagesAdded":[{"message":{"id":"brief","labelIds":["INBOX"]}}]},
            {"messagesDeleted":[{"message":{"id":"brief"}}]}
        ]}"#));
        assert_eq!(removed, vec!["deleted", "trashed", "spam", "brief"]);
        assert_eq!(added, vec!["back"]);
    }

    #[test]
    fn history_label_changes_keep_the_last_state_of_each_flag() {
        let (_, changes, _) = collect_history(history(r#"{"history":[
            {"labelsRemoved":[{"message":{"id":"m"},"labelIds":["UNREAD"]}]},
            {"labelsRemoved":[{"message":{"id":"m"},"labelIds":["INBOX"]}]},
            {"labelsAdded":[{"message":{"id":"m"},"labelIds":["UNREAD"]}]},
            {"labelsAdded":[{"message":{"id":"n"},"labelIds":["STARRED"]}]},
            {"labelsAdded":[{"message":{"id":"o"},"labelIds":["INBOX"]}]}
        ]}"#));
        // m: read, then archived, then marked unread again. n: no tracked flag.
        assert_eq!(changes, vec![
            ("m".to_string(), Some(false), Some(false)),
            ("o".to_string(), None, Some(true)),
        ]);
    }

    #[test]
    fn history_changes_update_only_the_named_flags() {
        let (db, a, b) = two_accounts();
        db.conn.lock().unwrap().execute("UPDATE mail_messages SET is_read=0,is_inbox=1", []).unwrap();
        store::apply_label_changes(&db, &a, &[("same-id".to_string(), Some(true), None)]).unwrap();
        let conn = db.conn.lock().unwrap();
        let flags = |account: &str| conn.query_row("SELECT is_read,is_inbox FROM mail_messages WHERE account_id=?1", [account], |r| Ok((r.get::<_, bool>(0)?, r.get::<_, bool>(1)?))).unwrap();
        assert_eq!(flags(&a), (true, true));
        assert_eq!(flags(&b), (false, true), "the other mailbox's copy is untouched");
        drop(conn);
        KeychainStore::delete(KEYCHAIN_SERVICE, &a).unwrap();
        KeychainStore::delete(KEYCHAIN_SERVICE, &b).unwrap();
    }

    #[test]
    fn a_failed_download_is_retried_for_days_even_after_a_long_idle() {
        let (db, a, b) = two_accounts();
        // Incomplete listing never finishes, failures or not.
        assert!(!window_finished(&db, &a, false, 0).unwrap());
        // A week away used to give up on the first failure; the clock now
        // starts at the first failing sync.
        assert!(!window_finished(&db, &a, true, 1).unwrap());
        assert!(!window_finished(&db, &a, true, 1).unwrap());
        db.conn.lock().unwrap().execute("UPDATE mail_accounts SET retry_since=datetime('now','-9 days') WHERE id=?1", [&a]).unwrap();
        assert!(window_finished(&db, &a, true, 1).unwrap());
        // Giving up, or a clean window, resets the clock.
        assert!(!window_finished(&db, &a, true, 1).unwrap());
        assert!(window_finished(&db, &a, true, 0).unwrap());
        let since: Option<String> = db.conn.lock().unwrap().query_row("SELECT retry_since FROM mail_accounts WHERE id=?1", [&a], |r| r.get(0)).unwrap();
        assert_eq!(since, None);
        KeychainStore::delete(KEYCHAIN_SERVICE, &a).unwrap();
        KeychainStore::delete(KEYCHAIN_SERVICE, &b).unwrap();
    }

    /// The bug: the very first sync had no give-up window. One message that
    /// never downloads kept `last_synced` unset, so every background tick
    /// listed and downloaded the first page again, for good.
    #[test]
    fn a_first_sync_gives_up_on_a_lost_download_like_any_window() {
        let (db, a, b) = two_accounts();
        let nine_days_in = |id: &str| db.conn.lock().unwrap().execute("UPDATE mail_accounts SET retry_since=datetime('now','-9 days') WHERE id=?1", [id]).unwrap();
        assert!(!page_finished(&db, &a, true, 1).unwrap(), "retried at first");
        nine_days_in(&a);
        assert!(page_finished(&db, &a, true, 1).unwrap(), "accepted once the window has passed");
        assert!(page_finished(&db, &a, true, 0).unwrap());
        // "Load older" and "rescan" run on a click and stay on a partial page.
        nine_days_in(&b);
        assert!(!page_finished(&db, &b, false, 1).unwrap());
        assert!(page_finished(&db, &b, false, 0).unwrap());
        KeychainStore::delete(KEYCHAIN_SERVICE, &a).unwrap();
        KeychainStore::delete(KEYCHAIN_SERVICE, &b).unwrap();
    }

    /// The bug: a run whose every download failed, and the run that gave up
    /// on mail for good, were recorded as completed with a note, so nobody
    /// was told and the mail was skipped in silence.
    #[test]
    fn mail_lost_for_good_or_none_downloaded_is_a_problem_and_one_stuck_message_a_note() {
        let sync = |finished, failures, downloaded, connected| {
            let mut run = BackgroundSync::default();
            run.add("a@example.com: ", Ok(MailSyncResult {
                saved: downloaded,
                has_more: false,
                warning: Some("not downloaded".to_string()),
                lost: lost_mail(finished, failures, downloaded, connected),
            }));
            run
        };
        let line = || vec!["a@example.com: not downloaded".to_string()];
        let is_problem = |run: &BackgroundSync| run.problems == line() && run.notes.is_empty();
        let is_note = |run: &BackgroundSync| run.notes == line() && run.problems.is_empty() && !run.gave_up;

        // One message Gmail keeps refusing: first among others that were
        // saved, then, with those stored, alone on every tick for days.
        assert!(is_note(&sync(false, 1, 49, true)));
        assert!(is_note(&sync(false, 1, 0, true)));
        // A backlog that continues on the next tick.
        assert!(is_note(&sync(false, 0, 200, true)));
        // Nothing comes through any more.
        let none = sync(false, 12, 0, true);
        assert!(is_problem(&none) && !none.gave_up);
        // Google withdrew the mailbox during the download: later runs leave
        // it out, so this is the only one that can say so.
        assert!(is_problem(&sync(false, 1, 0, false)));
        // Given up on, also when newer mail was saved in the same run.
        for downloaded in [0, 5] {
            let skipped = sync(true, 1, downloaded, true);
            assert!(is_problem(&skipped) && skipped.gave_up, "{downloaded} saved");
        }
    }

    #[test]
    fn history_cursor_is_stored_per_account_and_can_be_dropped() {
        let (db, a, b) = two_accounts();
        assert_eq!(store::history_id(&db, &a).unwrap(), None);
        store::set_history_id(&db, &a, Some("123")).unwrap();
        assert_eq!(store::history_id(&db, &a).unwrap().as_deref(), Some("123"));
        assert_eq!(store::history_id(&db, &b).unwrap(), None);
        store::set_history_id(&db, &a, None).unwrap();
        assert_eq!(store::history_id(&db, &a).unwrap(), None);
        KeychainStore::delete(KEYCHAIN_SERVICE, &a).unwrap();
        KeychainStore::delete(KEYCHAIN_SERVICE, &b).unwrap();
    }

    #[test]
    fn background_sync_job_is_seeded_once_and_offset_from_the_inbox_sync() {
        let db = crate::db::test_database();
        let rows: Vec<(String, String)> = db.conn.lock().unwrap()
            .prepare("SELECT schedule,status FROM cron_jobs WHERE action_type='mail_workspace_sync'").unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
            .collect::<Result<_, _>>().unwrap();
        assert_eq!(rows, vec![("30 */5 * * * *".to_string(), "active".to_string())]);
    }

    #[tokio::test]
    async fn a_mailbox_without_a_stored_credential_is_marked_for_reconnection() {
        let (db, a, b) = two_accounts();
        KeychainStore::delete(KEYCHAIN_SERVICE, &a).unwrap();
        let Err(error) = sync_account(&db, &MailSyncState::new(), &a, false).await else {
            panic!("a mailbox with no credential cannot sync");
        };
        assert!(error.contains("Choose Reconnect on this mailbox"), "{error}");
        assert!(!store::get_account(&db, &a).unwrap().connected);
        assert!(store::get_account(&db, &b).unwrap().connected);
        // The Chinese interface reads what it always read.
        chinese_interface(&db);
        KeychainStore::delete(KEYCHAIN_SERVICE, &b).unwrap();
        let Err(error) = sync_account(&db, &MailSyncState::new(), &b, false).await else {
            panic!("a mailbox with no credential cannot sync");
        };
        assert_eq!(error, "找不到此信箱的憑證，請按此信箱的「重新連接」；本機郵件會保留。");
    }

    fn chinese_interface(db: &Database) {
        db.conn.lock().unwrap().execute("INSERT OR REPLACE INTO user_preferences (key, value) VALUES ('ui_locale', 'zh-HK')", []).unwrap();
    }

    /// Google's page lists Gmail and Calendar as boxes that start unticked.
    /// A sign-in that came back with Calendar only connects nothing, and says
    /// which box to tick instead of "could not read the Gmail account".
    #[test]
    fn a_mailbox_sign_in_without_the_gmail_box_says_which_box_to_tick() {
        let db = crate::db::test_database();
        let calendar_only = GoogleAuth::signed_in_for_tests(&[super::super::additional::CALENDAR_SCOPE]);
        let said = require_gmail(&db, &calendar_only).unwrap_err();
        assert!(said.contains("tick the Gmail box on Google's page"), "{said}");
        chinese_interface(&db);
        let said = require_gmail(&db, &calendar_only).unwrap_err();
        assert!(said.contains("在 Google 頁面剔選 Gmail 方格"), "{said}");
        assert_eq!(require_gmail(&db, &GoogleAuth::signed_in_for_tests(MAILBOX_SCOPES)), Ok(()));
    }

    /// Sync warnings were Chinese whatever the interface language.
    #[test]
    fn sync_warnings_follow_the_interface_language() {
        let db = crate::db::test_database();
        for warning in [window_warning(&db, true, 2, 0), window_warning(&db, false, 2, 5), window_warning(&db, false, 0, 0)] {
            let warning = warning.expect("each of these states has something to say");
            assert!(warning.is_ascii(), "{warning}");
        }
        assert_eq!(window_warning(&db, true, 0, 3), None);
        chinese_interface(&db);
        assert_eq!(window_warning(&db, false, 2, 5).as_deref(), Some("有 2 封郵件未能下載，成功下載的 5 封已儲存。請再按「同步」重試。"));
        assert_eq!(window_warning(&db, false, 0, 0).as_deref(), Some("仍有較新的郵件未下載，請再按「同步」繼續。"));
    }

    #[test]
    fn deleted_messages_are_not_download_failures() {
        assert!(is_gone("Gmail API error: 404 Not Found"));
        assert!(!is_gone("Gmail API error: 500 Internal Server Error"));
        assert!(!is_gone("UNAUTHORIZED"));
    }

    #[test]
    fn fresh_page_reopens_exhausted_older_traversal() {
        assert!(advance_cursor(false, false, false, 0));
    }

    #[test]
    fn explicit_restart_replaces_existing_cursor_only_after_complete_page() {
        assert!(advance_cursor(false, true, true, 0));
        assert!(!advance_cursor(false, true, true, 1));
    }

    #[test]
    fn partial_download_keeps_the_retry_page() {
        assert!(!advance_cursor(true, true, false, 1));
        assert!(!advance_cursor(false, false, false, 1));
    }

    #[test]
    fn recent_refresh_preserves_older_progress() {
        assert!(!advance_cursor(false, true, false, 0));
        assert!(advance_cursor(false, false, false, 0));
        assert!(advance_cursor(true, true, false, 0));
    }
}
