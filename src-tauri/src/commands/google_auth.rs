use crate::auth::google::{same_account, GoogleAuth, GMAIL_SCOPE, REVOKED, WRONG_ACCOUNT};
use crate::db::Database;
use crate::integrations::gmail;
use crate::mail::{additional, models::MailAccount, store};
use serde::Serialize;
use std::sync::Arc;
use tauri::State;

/// Returned when a live Google session already exists and the caller did not
/// ask to replace it. Stable so the UI can offer SWITCH ACCOUNT on this exact
/// result instead of treating it as success.
pub const ALREADY_CONNECTED: &str = "Already connected to Google";
/// Signed in, but Calendar was left unticked on Google's consent screen.
pub const CALENDAR_NOT_ALLOWED: &str = "Connected without Calendar";

/// Returned by `google_connect_gmail` when the account chosen in the browser
/// is not the main account. Stable so the UI can explain it in the user's
/// language; mirrored in src/lib/google-gmail.ts.
pub const GMAIL_WRONG_ACCOUNT: &str = "Gmail must be connected on the main Google account";

/// Returned by `google_connect_gmail` when the consent screen came back
/// without Gmail. Mirrored in src/lib/google-gmail.ts.
pub const GMAIL_NOT_GRANTED: &str = "Google did not grant Gmail access";

/// Returned when a sign-in finished but Google did not say which account it
/// was for, so it was not taken. Mirrored in src/lib/google-reconnect.ts.
pub const ACCOUNT_NOT_CONFIRMED: &str = "Could not confirm which Google account was chosen. Please try again.";

/// Scopes requested at the first connect. No Gmail scope: Gmail is
/// restricted and needs a CASA assessment, while these let the app be
/// verified for the sensitive Calendar scope alone. Gmail is asked for later,
/// only when the user turns on the Assistant's mail tools (`gmail_scopes`).
///
/// userinfo.profile is not decoration: `store_profile` reads the userinfo
/// endpoint, and a token without this scope is rejected there. Without it
/// user_name is never written and `util::display_name` greets every user as
/// "there" for the life of the install.
///
/// userinfo.email (non-sensitive) gives that same call the account's address.
/// Before Gmail became optional the address came from Gmail's profile; it
/// decides whether disconnecting revokes a grant a Mail mailbox shares.
const REQUESTED_SCOPES: &[&str] = &[
    // Events on the primary calendar are all JARVIS reads or writes.
    "https://www.googleapis.com/auth/calendar.events",
    "https://www.googleapis.com/auth/userinfo.profile",
    "https://www.googleapis.com/auth/userinfo.email",
];

/// Scopes for turning Gmail on: the first connect's, plus Gmail. Requested
/// together with include_granted_scopes, so the new token keeps Calendar.
fn gmail_scopes() -> Vec<String> {
    REQUESTED_SCOPES
        .iter()
        .chain([&GMAIL_SCOPE])
        .map(|s| s.to_string())
        .collect()
}

/// What `google_connect` asks for. A first connect, or a switch to another
/// account, never asks for Gmail. Repairing a grant Google stopped honouring
/// (weekly while the app is in Testing) asks again for what that grant had,
/// so a reconnect does not turn the user's mail tools off.
fn connect_scopes(had_gmail: bool) -> Vec<String> {
    if had_gmail {
        gmail_scopes()
    } else {
        REQUESTED_SCOPES.iter().map(|s| s.to_string()).collect()
    }
}

/// What `google_connect` should do for a given (linked, force) pair.
#[derive(Debug, PartialEq, Eq)]
enum ConnectPlan {
    /// A live session exists and the caller did not ask to replace it.
    Reuse,
    /// An account is linked and the caller asked to switch: unlink first, then
    /// run the OAuth flow. Without this branch the command dead-ended -- a user
    /// who linked the wrong Google account got "Already connected" forever and
    /// had no reachable way to change it.
    Relink,
    /// Nothing usable is linked: run the OAuth flow.
    Fresh,
}

fn connect_plan(linked: bool, force: bool) -> ConnectPlan {
    match (linked, force) {
        (true, true) => ConnectPlan::Relink,
        (true, false) => ConnectPlan::Reuse,
        (false, _) => ConnectPlan::Fresh,
    }
}

/// The account a connect is for. A plain connect that finds its grant dead
/// signs the recorded main account in again, and no other. Everything else
/// is None, any account Google's page offers: a first connect, a switch, a
/// live grant that only lacks Calendar, or no address on record.
fn reconnect_target(plan: &ConnectPlan, dead: bool, record: Option<String>) -> Option<String> {
    record.filter(|_| *plan == ConnectPlan::Reuse && dead)
}

/// What a sign-in that worked says when the Keychain refused its credential,
/// in the interface language. `gmail` is the Gmail step; otherwise the first
/// connect.
fn credential_not_saved(language: crate::ai::bedrock::UiLanguage, gmail: bool, error: &str) -> String {
    if gmail {
        language.pick(
            format!("Gmail is connected, but the credential could not be saved to your Keychain ({error}). You will have to connect again next launch."),
            format!("已連接 Gmail，但未能將憑證儲存至鑰匙圈（{error}）。下次啟動時需要重新連接。"),
        )
    } else {
        language.pick(
            format!("Signed in to Google, but the credential could not be saved to your Keychain ({error}). You will have to sign in again next launch."),
            format!("已登入 Google，但未能將憑證儲存至鑰匙圈（{error}）。下次啟動時需要重新登入。"),
        )
    }
}

/// Connect a Google account. Pass `force: true` to switch accounts: the current
/// grant is revoked and the local mirror dropped before the OAuth flow re-runs.
#[tauri::command]
pub async fn google_connect(
    force: Option<bool>,
    auth: State<'_, Arc<GoogleAuth>>,
    db: State<'_, Arc<Database>>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let mut plan = connect_plan(auth.is_linked(), force.unwrap_or(false));
    let dead = plan == ConnectPlan::Reuse && auth.ensure_access_token().await.is_err();
    // The main account's address, while a grant that no longer yields a token
    // is being repaired: that sign-in is for this account and no other.
    let reconnecting = reconnect_target(&plan, dead, additional::main_email(&db));
    if plan == ConnectPlan::Reuse && (dead || !auth.calendar_granted()) {
        // Linked, but the stored grant no longer yields a token (revoked
        // at Google, refresh token expired), or Calendar was left unticked
        // on Google's consent screen. Re-running the flow is the repair.
        plan = ConnectPlan::Fresh;
    }
    match plan {
        ConnectPlan::Reuse => return Ok(ALREADY_CONNECTED.to_string()),
        ConnectPlan::Relink => unlink(&auth, &db, &app).await?,
        ConnectPlan::Fresh => {}
    }

    // After Relink the old grant's scopes are gone; after Fresh from a dead
    // grant they are still what the user had.
    let scopes = connect_scopes(auth.gmail_granted());
    match &reconnecting {
        Some(main) => reconnect_main(&auth, &db, &app, scopes, main).await?,
        None => {
            auth.start_auth_flow(scopes).await?;
            // Google's last page says JARVIS is back in front; make it so.
            crate::payments::return_link::bring_forward(&app);
        }
    }
    // A Keychain write that fails silently leaves the user looking connected
    // now and signed out on the next launch. Say so instead.
    auth.save_to_db(&db).map_err(|e| credential_not_saved(crate::ai::bedrock::UiLanguage::read(&db), false, &e))?;
    // Learn who the user is, so greetings and the system prompt address them
    // rather than whoever built the app. Best-effort: a failure here must not
    // fail an otherwise successful connection.
    if let Ok(token) = auth.ensure_access_token().await {
        // This may be a different account from the last one; learn it afresh.
        // A reconnect was confirmed to be the recorded account: its record
        // stays, also when the profile cannot be read just now.
        if reconnecting.is_none() {
            if let Ok(conn) = db.conn.lock() {
                let _ = conn.execute("DELETE FROM user_preferences WHERE key = ?1", [additional::MAIN_EMAIL_KEY]);
            }
        }
        if let Err(e) = store_profile(&token, &db).await {
            log::warn!("Could not read Google profile name: {}", e);
        }
        // Gmail's profile is the fallback for the address, and only with
        // Gmail granted: asking without it is a refused call on every connect.
        if auth.gmail_granted() {
            additional::remember_main_email(&db, &token).await;
        }
    }
    // Nothing used to sync on connect: the first mail and events arrived with
    // the scheduler's five-minute tick, and until then the injected [CONTEXT]
    // block reported the empty mirror. Pull one of each now. Best-effort and
    // off the connect path -- the account is linked either way, and the two run
    // in sequence so they cannot race each other refreshing the same token.
    let sync_auth = auth.inner().clone();
    let sync_db = db.inner().clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = crate::scheduler::jobs::run_email_sync(&sync_db, &sync_auth).await {
            log::warn!("First email sync after Google connect failed: {}", crate::diagnostics::error_kind(&e));
        }
        if let Err(e) = crate::scheduler::jobs::run_calendar_sync(&sync_db, &sync_auth).await {
            log::warn!("First calendar sync after Google connect failed: {}", crate::diagnostics::error_kind(&e));
        }
    });
    if !auth.calendar_granted() {
        return Ok(CALENDAR_NOT_ALLOWED.to_string());
    }
    Ok("Connected to Google".to_string())
}

/// Sign the main account in again after Google stopped honouring its grant.
/// Google's page opens on that account. The sign-in runs on a separate
/// session, as in `google_connect_gmail`, so choosing another account in the
/// browser cannot replace the main one: Switch account is how it changes, and
/// that also clears the old account's mail and events from this Mac.
async fn reconnect_main(
    auth: &GoogleAuth,
    db: &Database,
    app: &tauri::AppHandle,
    scopes: Vec<String>,
    main: &str,
) -> Result<(), String> {
    let session = auth.fresh_session();
    session.start_reconnect_flow(scopes, main).await?;
    // Google's last page says JARVIS is back in front; make it so before the
    // account is checked, because a refusal is explained in JARVIS.
    crate::payments::return_link::bring_forward(app);
    let token = session.ensure_access_token().await?;
    // As for Gmail: an account that cannot be confirmed is not taken.
    let chosen = signed_in_email(&session, &token).await.ok_or(ACCOUNT_NOT_CONFIRMED)?;
    // The record may be the address as Gmail spells it (`remember_main_email`)
    // while userinfo answered with another. Ask Gmail before refusing.
    let gmail = if !same_account(main, &chosen) && session.gmail_granted() {
        gmail::profile_email(&token).await.ok()
    } else {
        None
    };
    take_reconnect(auth, db, &session, token, main, &chosen, gmail.as_deref()).await
}

/// Adopt a finished reconnect of `main`. Google said the sign-in is for
/// `chosen`; `gmail` is the same sign-in's address as Gmail gives it, when
/// that was asked. Neither being `main` means another account was chosen.
async fn take_reconnect(
    auth: &GoogleAuth,
    db: &Database,
    session: &GoogleAuth,
    token: String,
    main: &str,
    chosen: &str,
    gmail: Option<&str>,
) -> Result<(), String> {
    let addresses: Vec<&str> = std::iter::once(chosen).chain(gmail).collect();
    if !addresses.iter().any(|address| same_account(main, address)) {
        discard_sign_in(db, session, token, &addresses).await;
        return Err(WRONG_ACCOUNT.to_string());
    }
    auth.adopt(session);
    Ok(())
}

/// The address a finished sign-in is for, or None when Google did not say.
async fn signed_in_email(session: &GoogleAuth, token: &str) -> Option<String> {
    let mut answer = userinfo(token).await;
    if answer.is_err() {
        // Once more: one dropped request should not cost a whole sign-in.
        answer = userinfo(token).await;
    }
    match answer.ok().as_ref().and_then(profile_email) {
        Some(email) => Some(email),
        // userinfo did not answer: Gmail's profile, if Gmail was granted.
        None if session.gmail_granted() => gmail::profile_email(token).await.ok(),
        None => None,
    }
}

/// A sign-in ended on `chosen` (every address Google gave for it), not the
/// account it was for, and JARVIS keeps no token from it. Revoke what it just
/// granted, unless a Mail mailbox is on that account: Google revokes per app
/// and account, and that would sign the mailbox out.
async fn discard_sign_in(db: &Database, session: &GoogleAuth, token: String, chosen: &[&str]) {
    let mailboxes = connected_mailboxes(db);
    if chosen.iter().any(|address| shares_grant(&mailboxes, Some(address))) {
        return;
    }
    let grant = session.refresh_token.lock().unwrap().clone().unwrap_or(token);
    if let Err(e) = crate::auth::google::revoke_grant(&grant).await {
        log::warn!("{}", e);
    }
}

/// Stop waiting for a browser sign-in the user abandoned, such as a closed
/// tab. `google_connect` then returns `SIGN_IN_CANCELLED`.
#[tauri::command]
pub fn google_cancel_connect() {
    crate::auth::google::cancel_sign_in(crate::auth::google::SignIn::Assistant);
}

/// Turn on the Assistant's mail tools for the main account: ask Google for
/// Gmail on top of the grant the user already gave. The sign-in runs on a
/// separate session and is adopted only when it is the main account and Gmail
/// was granted, so a wrong click in the browser changes nothing.
#[tauri::command]
pub async fn google_connect_gmail(
    auth: State<'_, Arc<GoogleAuth>>,
    db: State<'_, Arc<Database>>,
) -> Result<String, String> {
    if !auth.is_linked() {
        return Err("Connect Google first, then connect Gmail.".to_string());
    }
    // The main account's address, recorded at connect or read again now. It
    // is required: without it a different account chosen in the browser
    // could not be told apart, and would silently become the main account.
    let main = match additional::main_email(&db) {
        Some(email) => Some(email),
        None => match auth.ensure_access_token().await {
            Ok(token) => userinfo(&token).await.ok().as_ref().and_then(profile_email),
            Err(_) => None,
        },
    }
    .ok_or("Could not confirm the main Google account. Check your connection and try again.")?;
    let upgrade = auth.fresh_session();
    upgrade.start_incremental_auth_flow(gmail_scopes(), &main).await?;
    let token = upgrade.ensure_access_token().await?;
    let email = signed_in_email(&upgrade, &token).await.ok_or(ACCOUNT_NOT_CONFIRMED)?;
    if !same_account(&main, &email) {
        discard_sign_in(&db, &upgrade, token, &[&email]).await;
        return Err(GMAIL_WRONG_ACCOUNT.to_string());
    }
    if !upgrade.gmail_granted() {
        return Err(GMAIL_NOT_GRANTED.to_string());
    }
    auth.adopt(&upgrade);
    auth.save_to_db(&db).map_err(|e| credential_not_saved(crate::ai::bedrock::UiLanguage::read(&db), true, &e))?;
    additional::remember_main_email(&db, &token).await;
    let sync_auth = auth.inner().clone();
    let sync_db = db.inner().clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = crate::scheduler::jobs::run_email_sync(&sync_db, &sync_auth).await {
            log::warn!("First email sync after connecting Gmail failed: {}", crate::diagnostics::error_kind(&e));
        }
    });
    Ok("Gmail connected".to_string())
}

async fn userinfo(access_token: &str) -> Result<serde_json::Value, String> {
    let resp = crate::util::http_client()
        .get("https://www.googleapis.com/oauth2/v2/userinfo")
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("userinfo HTTP {}", resp.status()));
    }
    resp.json().await.map_err(|e| e.to_string())
}

/// The address in a userinfo response; present only with userinfo.email.
fn profile_email(body: &serde_json::Value) -> Option<String> {
    body.get("email")
        .and_then(|v| v.as_str())
        .map(|email| email.trim().to_lowercase())
        .filter(|email| !email.is_empty())
}

/// Fetch the signed-in user's profile and persist the given name as
/// `user_name` and, when granted, the address as the main account's.
async fn store_profile(access_token: &str, db: &Arc<Database>) -> Result<(), String> {
    save_profile(db, &userinfo(access_token).await?)
}

fn save_profile(db: &Database, body: &serde_json::Value) -> Result<(), String> {
    if let Some(email) = profile_email(body) {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO user_preferences (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
             ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = datetime('now')",
            rusqlite::params![additional::MAIN_EMAIL_KEY, email],
        )
        .map_err(|e| e.to_string())?;
    }
    let name = body
        .get("given_name")
        .or_else(|| body.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    if name.is_empty() {
        return Err("userinfo returned no name".to_string());
    }
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO user_preferences (key, value, updated_at) VALUES ('user_name', ?1, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = ?1, updated_at = datetime('now')",
        rusqlite::params![name],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Revoke the grant at Google, remove the refresh token from the Keychain,
/// clear the in-memory session and drop the local mirror of the account's mail
/// and calendar. Shared by `google_disconnect` and by the account switch in
/// `google_connect`, so switching cannot leave the previous account's mail on
/// disk.
async fn unlink(auth: &GoogleAuth, db: &Database, app: &tauri::AppHandle) -> Result<(), String> {
    let revoke = !mailbox_shares_grant(auth, db).await;
    auth.disconnect(db, revoke).await?;
    // `disconnect` removed today's stored brief; an Automation page that is
    // open is still showing it.
    crate::scheduler::scheduled_briefing::announce_removed(app);

    // The mail, events and briefings on disk are all derived from the account
    // we just unlinked. Leaving them would show a disconnected user their old
    // inbox, which is the opposite of what disconnect promises. Additional
    // accounts' events are theirs and stay.
    {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM emails", []).map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM calendar_events WHERE account_id = ?1",
            [crate::integrations::calendar::MAIN_ACCOUNT],
        )
        .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM daily_briefings", []).map_err(|e| e.to_string())?;
    }
    crate::commands::storage::reclaim_db(db);
    Ok(())
}

/// One call to Google for the main account, on a click. `ensure_access_token`
/// refreshes a token before it expires, but a token Google invalidates early
/// (the grant revoked at Google, a changed password) still answers 401. The
/// call is then made once more with a refreshed token, as the scheduled jobs
/// do; if Google refuses that too, the user reads the reconnect message
/// (`REVOKED`) and not the bare word "UNAUTHORIZED".
pub(crate) async fn with_main_token<T, C, Fut>(auth: &GoogleAuth, token: String, call: C) -> Result<T, String>
where
    C: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    retry_on_401(token, call, || refreshed_token(auth)).await
}

/// A new access token after a 401. Google's `invalid_grant` means only a new
/// sign-in helps, which is what `REVOKED` says.
async fn refreshed_token(auth: &GoogleAuth) -> Result<String, String> {
    auth.refresh_access_token().await.map_err(|error| if error.contains("invalid_grant") { REVOKED.to_string() } else { error })?;
    auth.get_access_token().ok_or_else(|| "No token after refresh".to_string())
}

async fn retry_on_401<T, C, CallFut, R, RefreshFut>(token: String, call: C, refresh: R) -> Result<T, String>
where
    C: Fn(String) -> CallFut,
    CallFut: std::future::Future<Output = Result<T, String>>,
    R: FnOnce() -> RefreshFut,
    RefreshFut: std::future::Future<Output = Result<String, String>>,
{
    match call(token).await {
        Err(error) if error == "UNAUTHORIZED" => {
            let refreshed = refresh().await?;
            call(refreshed).await.map_err(|error| if error == "UNAUTHORIZED" { REVOKED.to_string() } else { error })
        }
        result => result,
    }
}

/// Whether a connected Mail mailbox is on the main Google account. Google
/// revokes per app and account, so revoking the main grant would sign that
/// mailbox out too (mail::sync::revoke_unless_shared is the other direction).
async fn mailbox_shares_grant(auth: &GoogleAuth, db: &Database) -> bool {
    let mailboxes = connected_mailboxes(db);
    if mailboxes.is_empty() {
        return false;
    }
    let main = match additional::main_email(db) {
        Some(email) => Some(email),
        // Gmail's profile only answers a grant that includes Gmail.
        None if auth.gmail_granted() => match auth.ensure_access_token().await {
            Ok(token) => gmail::profile_email(&token).await.ok(),
            Err(_) => None,
        },
        None => None,
    };
    shares_grant(&mailboxes, main.as_deref())
}

fn connected_mailboxes(db: &Database) -> Vec<String> {
    store::list_accounts(db)
        .unwrap_or_default()
        .into_iter()
        .filter(|a| a.connected)
        .map(|a| a.email)
        .collect()
}

/// Unconfirmed (offline, say) counts as shared: keeping a grant JARVIS no
/// longer holds is harmless; revoking a mailbox's by mistake is not.
fn shares_grant(mailboxes: &[String], main: Option<&str>) -> bool {
    main.is_none_or(|main| mailboxes.iter().any(|mailbox| same_account(mailbox, main)))
}

/// Unlink the Google account. Until this existed there was no way to
/// disconnect, or to switch accounts, from inside the app at all.
#[tauri::command]
pub async fn google_disconnect(
    auth: State<'_, Arc<GoogleAuth>>,
    db: State<'_, Arc<Database>>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    unlink(&auth, &db, &app).await?;
    log::info!("Disconnected from Google");
    Ok("Disconnected from Google".to_string())
}

/// "connected", "reconnect" (Google refused the grant; only signing in again
/// fixes it) or "not_connected". A cached access token used to count as
/// connected even after it expired, so a revoked grant still showed as
/// connected until the app restarted.
async fn main_state(auth: &GoogleAuth) -> &'static str {
    if !auth.is_linked() {
        return "not_connected";
    }
    match auth.ensure_access_token().await {
        Ok(_) => "connected",
        Err(_) if auth.needs_reconnect() => "reconnect",
        // Offline or Google unavailable: still linked.
        Err(e) => {
            log::warn!("Google token refresh failed during status check: {}", e);
            "connected"
        }
    }
}

#[tauri::command]
pub async fn google_status(auth: State<'_, Arc<GoogleAuth>>) -> Result<bool, String> {
    Ok(main_state(&auth).await == "connected")
}

#[derive(Serialize)]
pub struct MainGoogleAccount {
    state: &'static str,
    name: Option<String>,
    email: Option<String>,
    /// Whether the Assistant's mail tools are on; Settings offers Connect
    /// Gmail while they are off.
    gmail: bool,
    /// Whether Google granted Calendar; Settings asks to allow it when not.
    calendar: bool,
    /// Whether, without that grant, this account's own Mail mailbox supplies
    /// its calendar (mail::additional::accounts). That mailbox is not among
    /// `others`, so the Calendar page could not tell.
    mailbox_calendar: bool,
}

/// The main account and the additional ones, for Settings > Google.
#[derive(Serialize)]
pub struct GoogleAccounts {
    main: MainGoogleAccount,
    /// Every Mail mailbox except the main account's, disconnected ones too
    /// so they can be reconnected.
    others: Vec<MailAccount>,
}

#[tauri::command]
pub async fn google_accounts(
    auth: State<'_, Arc<GoogleAuth>>,
    db: State<'_, Arc<Database>>,
) -> Result<GoogleAccounts, String> {
    read_accounts(&auth, &db).await
}

async fn read_accounts(auth: &GoogleAuth, db: &Database) -> Result<GoogleAccounts, String> {
    let state = main_state(auth).await;
    if state == "connected" && auth.gmail_granted() {
        if let Ok(token) = auth.ensure_access_token().await {
            additional::remember_main_email(db, &token).await;
        }
    }
    let email = if state == "not_connected" { None } else { additional::main_email(db) };
    let name = {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row("SELECT value FROM user_preferences WHERE key = 'user_name'", [], |r| r.get::<_, String>(0))
            .ok()
            .filter(|name| !name.trim().is_empty())
    };
    let mut others: Vec<MailAccount> = store::list_accounts(db)?
        .into_iter()
        .filter(|a| email.as_deref().is_none_or(|main| !main.eq_ignore_ascii_case(&a.email)))
        .collect();
    additional::mark_extra(db, &mut others)?;
    // `accounts` holds the main account's mailbox only while the main
    // connection cannot read Calendar itself.
    let mailbox_calendar = additional::accounts(db, additional::Reads::Calendar)?
        .iter()
        .any(|a| a.calendar && email.as_deref().is_some_and(|main| main.eq_ignore_ascii_case(&a.email)));
    Ok(GoogleAccounts {
        main: MainGoogleAccount {
            state,
            name: name.filter(|_| state != "not_connected"),
            email,
            gmail: state != "not_connected" && auth.gmail_granted(),
            calendar: state != "not_connected" && auth.calendar_granted(),
            mailbox_calendar,
        },
        others,
    })
}

#[cfg(test)]
mod tests {
    use super::{connect_plan, connect_scopes, gmail_scopes, mailbox_shares_grant, reconnect_target, save_profile, shares_grant, take_reconnect, ConnectPlan, REQUESTED_SCOPES};
    use crate::auth::google::{GoogleAuth, CALENDAR_EVENTS_SCOPE, GMAIL_SCOPE, REVOKED_IN_TESTS, WRONG_ACCOUNT};

    /// The bug: a click (sync the calendar, create an event, archive a mail)
    /// made while Google had invalidated the token early showed the word
    /// "UNAUTHORIZED". The call is made once more with a refreshed token; a
    /// second refusal reads as the reconnect message.
    #[tokio::test]
    async fn a_401_on_a_click_is_retried_once_with_a_refreshed_token() {
        use std::sync::Mutex;
        let unauthorized = || Err::<String, String>("UNAUTHORIZED".to_string());
        // What the call saw: the token of each attempt.
        let run = |answers: Vec<Result<String, String>>, refresh: Result<String, String>| async move {
            let (seen, answers) = (Mutex::new(Vec::new()), Mutex::new(answers.into_iter()));
            let result = super::retry_on_401(
                "stale".to_string(),
                |token| {
                    seen.lock().unwrap().push(token);
                    let answer = answers.lock().unwrap().next().expect("no third attempt");
                    async move { answer }
                },
                || async move { refresh },
            )
            .await;
            (result, seen.into_inner().unwrap())
        };
        let fresh = || Ok("fresh".to_string());

        // Google accepts the token: one call, no refresh.
        assert_eq!(run(vec![Ok("done".into())], Err("not asked".into())).await, (Ok("done".to_string()), vec!["stale".to_string()]));
        // A 401, then the refreshed token works.
        assert_eq!(run(vec![unauthorized(), Ok("done".into())], fresh()).await, (Ok("done".to_string()), vec!["stale".to_string(), "fresh".to_string()]));
        // Google refuses the refreshed token too: only a new sign-in helps.
        assert_eq!(run(vec![unauthorized(), unauthorized()], fresh()).await.0, Err(crate::auth::google::REVOKED.to_string()));
        // The refresh itself fails: its reason, and no second call.
        assert_eq!(run(vec![unauthorized()], Err("offline".into())).await, (Err("offline".to_string()), vec!["stale".to_string()]));
        // Any other failure is not retried.
        assert_eq!(run(vec![Err("Calendar API error: 500".into())], fresh()).await, (Err("Calendar API error: 500".to_string()), vec!["stale".to_string()]));
    }

    /// The Keychain message was English whatever the interface language. Its
    /// English is unchanged.
    #[test]
    fn a_credential_the_keychain_refused_is_said_in_the_interface_language() {
        use crate::ai::bedrock::UiLanguage::{En, ZhHk};
        assert_eq!(super::credential_not_saved(En, false, "locked"), "Signed in to Google, but the credential could not be saved to your Keychain (locked). You will have to sign in again next launch.");
        assert_eq!(super::credential_not_saved(En, true, "locked"), "Gmail is connected, but the credential could not be saved to your Keychain (locked). You will have to connect again next launch.");
        assert_eq!(super::credential_not_saved(ZhHk, false, "locked"), "已登入 Google，但未能將憑證儲存至鑰匙圈（locked）。下次啟動時需要重新登入。");
        assert_eq!(super::credential_not_saved(ZhHk, true, "locked"), "已連接 Gmail，但未能將憑證儲存至鑰匙圈（locked）。下次啟動時需要重新連接。");
    }

    /// Google OAuth verification, stage 1: the first connect is reviewed for
    /// the sensitive Calendar scope only. Any Gmail scope here is restricted
    /// and needs the CASA assessment, so none may appear.
    #[test]
    fn first_connect_asks_for_no_gmail_scope() {
        assert!(
            !REQUESTED_SCOPES.iter().any(|scope| scope.contains("gmail") || scope.contains("mail.google.com")),
            "first connect must not ask for Gmail: {:?}",
            REQUESTED_SCOPES
        );
        // Non-sensitive: the address that tells a Mail mailbox on this same
        // account apart from another account, now that Gmail's profile is not
        // available to every user.
        assert!(REQUESTED_SCOPES.contains(&"https://www.googleapis.com/auth/userinfo.email"));
    }

    /// Turning Gmail on asks for it on top of everything the first connect
    /// granted, so the new token still covers Calendar and the profile.
    #[test]
    fn connecting_gmail_keeps_the_first_connect_scopes() {
        let scopes = gmail_scopes();
        assert!(scopes.iter().any(|s| s == GMAIL_SCOPE));
        for base in REQUESTED_SCOPES {
            assert!(scopes.iter().any(|s| s == base), "{base} would be dropped");
        }
    }

    /// Without Gmail, the main address comes from the userinfo call. It must
    /// still decide revocation: a mailbox on another account does not hold
    /// the main grant back, a mailbox on the same account does.
    #[tokio::test]
    async fn the_userinfo_address_decides_whether_disconnect_revokes() {
        let db = crate::db::test_database();
        save_profile(&db, &serde_json::json!({"given_name": "Alex", "email": "Me@Example.com"})).unwrap();
        crate::mail::store::upsert_account(&db, "work", "work@example.com", true).unwrap();
        // Calendar only: nothing may fall back to Gmail's profile.
        let calendar_only = GoogleAuth::new_empty();
        assert!(!mailbox_shares_grant(&calendar_only, &db).await, "another account's mailbox: revoke");

        crate::mail::store::upsert_account(&db, "me", "me@example.com", true).unwrap();
        assert!(mailbox_shares_grant(&calendar_only, &db).await, "the main account's own mailbox: keep");
        assert_eq!(crate::util::display_name(&db), "Alex");
    }

    /// The bug: Calendar was left unticked for the main account, its own Mail
    /// mailbox supplied the calendar, and the Calendar page, told of neither,
    /// said it could not read the calendar whose events it was showing.
    #[tokio::test]
    async fn the_accounts_say_when_the_main_accounts_own_mailbox_supplies_the_calendar() {
        const PROFILE: &str = "https://www.googleapis.com/auth/userinfo.profile";
        let db = crate::db::test_database();
        save_profile(&db, &serde_json::json!({"given_name": "Alex", "email": "me@example.com"})).unwrap();
        crate::mail::store::upsert_account(&db, "m", "Me@Example.com", true).unwrap();
        crate::mail::store::upsert_account(&db, "w", "work@example.com", true).unwrap();
        let answer = |scopes: &'static [&'static str]| {
            // As a sign-in records what Google granted.
            db.conn.lock().unwrap().execute(
                "INSERT OR REPLACE INTO user_preferences (key, value) VALUES ('google_granted_scopes', ?1)",
                [scopes.join(" ")],
            ).unwrap();
            let db = &db;
            async move { serde_json::to_value(super::read_accounts(&GoogleAuth::signed_in_for_tests(scopes), db).await.unwrap()).unwrap() }
        };

        let main = &answer(&[PROFILE]).await["main"];
        assert_eq!((&main["calendar"], &main["mailbox_calendar"]), (&false.into(), &false.into()), "that mailbox has no Calendar permission either");

        crate::mail::store::set_calendar(&db, "w", true).unwrap();
        assert_eq!(answer(&[PROFILE]).await["main"]["mailbox_calendar"], false, "another account's calendar is not this account's");

        crate::mail::store::set_calendar(&db, "m", true).unwrap();
        let accounts = answer(&[PROFILE]).await;
        assert_eq!((&accounts["main"]["calendar"], &accounts["main"]["mailbox_calendar"]), (&false.into(), &true.into()));
        let others: Vec<&str> = accounts["others"].as_array().unwrap().iter().map(|a| a["email"].as_str().unwrap()).collect();
        assert_eq!(others, ["work@example.com"], "who is listed does not change");

        let main = &answer(&[PROFILE, CALENDAR_EVENTS_SCOPE]).await["main"];
        assert_eq!((&main["calendar"], &main["mailbox_calendar"]), (&true.into(), &false.into()), "the main connection reads it itself");
    }

    /// Disconnecting the Assistant's Google used to revoke the grant a Mail
    /// mailbox on the same account also depends on.
    #[test]
    fn the_main_grant_is_kept_while_a_mailbox_on_that_account_uses_it() {
        let mailboxes = vec!["Me@Example.com".to_string(), "work@example.com".to_string()];
        assert!(shares_grant(&mailboxes, Some("me@example.com")));
        assert!(!shares_grant(&mailboxes, Some("other@example.com")));
        assert!(shares_grant(&mailboxes, None), "unconfirmed: keep it");
        // One account, two spellings: still in use.
        assert!(shares_grant(&["alex@googlemail.com".to_string()], Some("Alex@gmail.com ")));
    }

    #[test]
    fn profile_scope_is_requested() {
        // store_profile_name reads https://www.googleapis.com/oauth2/v2/userinfo.
        // A token carrying only gmail.modify and calendar is rejected there, so
        // user_name was never written and display_name greeted every user as
        // "there" for the life of the install.
        assert!(
            REQUESTED_SCOPES.contains(&"https://www.googleapis.com/auth/userinfo.profile"),
            "the userinfo call needs its own scope: {:?}",
            REQUESTED_SCOPES
        );
    }

    #[test]
    fn calendar_access_is_limited_to_events() {
        // Google's review asks for the narrowest scope; JARVIS only touches
        // events on the primary calendar.
        assert!(REQUESTED_SCOPES.contains(&"https://www.googleapis.com/auth/calendar.events"));
        assert!(!REQUESTED_SCOPES.contains(&"https://www.googleapis.com/auth/calendar"));
    }

    /// Only a reconnect of a grant that already had Gmail asks for it again.
    /// A first connect (nothing granted) and a switch (unlink clears the old
    /// grant's scopes first) both ask for Calendar only.
    #[tokio::test]
    async fn only_a_reconnect_of_a_gmail_grant_asks_for_gmail_again() {
        let has_gmail = |scopes: &[String]| scopes.iter().any(|s| s.contains("gmail"));
        assert!(!has_gmail(&connect_scopes(GoogleAuth::new_empty().gmail_granted())), "first connect");
        assert_eq!(connect_scopes(true), gmail_scopes(), "reconnect after Gmail was on");

        let db = crate::db::test_database();
        let switching = GoogleAuth::signed_in_for_tests(&[GMAIL_SCOPE]);
        switching.disconnect(&db, false).await.unwrap();
        assert!(!has_gmail(&connect_scopes(switching.gmail_granted())), "switch account");
    }

    /// Google refuses a Testing app's grant every week. The reconnect asks
    /// again for what that grant had, so the mail tools come back with it;
    /// auth::google's tests show the scopes also survive a restart.
    #[test]
    fn a_grant_google_refused_asks_again_for_what_it_had() {
        let has_gmail = |scopes: &[String]| scopes.iter().any(|s| s.contains("gmail"));
        let with_gmail = GoogleAuth::signed_in_for_tests(&[CALENDAR_EVENTS_SCOPE, GMAIL_SCOPE]);
        with_gmail.refuse_for_tests();
        assert!(with_gmail.needs_reconnect());
        assert_eq!(connect_scopes(with_gmail.gmail_granted()), gmail_scopes());

        let calendar_only = GoogleAuth::signed_in_for_tests(&[CALENDAR_EVENTS_SCOPE]);
        calendar_only.refuse_for_tests();
        assert!(!has_gmail(&connect_scopes(calendar_only.gmail_granted())), "Gmail is never added by a reconnect");
    }

    /// A finished reconnect, as it comes back from Google: a session of its
    /// own with a new grant.
    fn reconnected(refresh: &str, scopes: &[&str]) -> GoogleAuth {
        let session = GoogleAuth::signed_in_for_tests(scopes);
        *session.refresh_token.lock().unwrap() = Some(refresh.to_string());
        session
    }

    #[tokio::test]
    async fn a_reconnect_of_the_main_account_is_taken_and_brings_gmail_back() {
        let db = crate::db::test_database();
        let auth = GoogleAuth::signed_in_for_tests(&[CALENDAR_EVENTS_SCOPE, GMAIL_SCOPE]);
        auth.refuse_for_tests();
        let session = reconnected("1//new-grant", &[CALENDAR_EVENTS_SCOPE, GMAIL_SCOPE]);

        take_reconnect(&auth, &db, &session, "token".to_string(), "me@example.com", "Me@Example.com", None).await.unwrap();
        assert!(!auth.needs_reconnect());
        assert!(auth.gmail_granted());
        assert_eq!(auth.refresh_token.lock().unwrap().as_deref(), Some("1//new-grant"));
    }

    /// The same account can come back spelled differently from the record.
    /// Refusing it would also revoke the grant it had just given: the user
    /// chose the right account and ended up signed out.
    #[tokio::test]
    async fn a_reconnect_of_the_same_account_under_another_spelling_is_taken_not_revoked() {
        let db = crate::db::test_database();
        // googlemail.com and gmail.com are one account.
        let auth = GoogleAuth::signed_in_for_tests(&[CALENDAR_EVENTS_SCOPE]);
        auth.refuse_for_tests();
        let grant = uuid::Uuid::new_v4().to_string();
        let session = reconnected(&grant, &[CALENDAR_EVENTS_SCOPE]);
        take_reconnect(&auth, &db, &session, "token".to_string(), "alex@googlemail.com", "Alex@gmail.com", None).await.unwrap();
        assert_eq!(auth.refresh_token.lock().unwrap().as_deref(), Some(grant.as_str()));
        assert!(!REVOKED_IN_TESTS.lock().unwrap().contains(&grant));

        // The record is Gmail's address; userinfo answered with another one
        // for the same sign-in. Gmail's own answer settles it.
        let auth = GoogleAuth::signed_in_for_tests(&[CALENDAR_EVENTS_SCOPE, GMAIL_SCOPE]);
        auth.refuse_for_tests();
        let grant = uuid::Uuid::new_v4().to_string();
        let session = reconnected(&grant, &[CALENDAR_EVENTS_SCOPE, GMAIL_SCOPE]);
        take_reconnect(&auth, &db, &session, "token".to_string(), "me@example.com", "alias@example.org", Some("me@example.com"))
            .await
            .unwrap();
        assert!(!auth.needs_reconnect());
        assert_eq!(auth.refresh_token.lock().unwrap().as_deref(), Some(grant.as_str()));
        assert!(!REVOKED_IN_TESTS.lock().unwrap().contains(&grant));
    }

    /// Which account a connect is for. Only a plain connect on a dead grant
    /// with an address on record is a reconnect of that account; without a
    /// record it is the ordinary sign-in, as before.
    #[test]
    fn only_a_dead_grant_with_a_recorded_address_is_reconnected_as_that_account() {
        let record = || Some("me@example.com".to_string());
        assert_eq!(reconnect_target(&ConnectPlan::Reuse, true, record()), record());
        assert_eq!(reconnect_target(&ConnectPlan::Reuse, true, None), None, "no record: the ordinary sign-in");
        assert_eq!(reconnect_target(&ConnectPlan::Reuse, false, record()), None, "a live grant is not reconnected");
        assert_eq!(reconnect_target(&ConnectPlan::Relink, false, record()), None, "Switch account may choose any account");
        assert_eq!(reconnect_target(&ConnectPlan::Fresh, false, record()), None, "a first connect may choose any account");
    }

    /// The bug: Reconnect answered "Already connected" for up to an hour after
    /// Google withdrew the connection, because the cached token's hour was not
    /// over. It must sign the main account in again, and Settings must offer
    /// the same.
    #[tokio::test]
    async fn reconnect_signs_in_again_although_the_refused_token_had_time_left() {
        let auth = GoogleAuth::signed_in_for_tests(&[CALENDAR_EVENTS_SCOPE]);
        assert_eq!(super::main_state(&auth).await, "connected");
        auth.refuse_for_tests();

        // As `google_connect(false)` decides.
        let plan = connect_plan(auth.is_linked(), false);
        assert_eq!(plan, ConnectPlan::Reuse);
        let dead = auth.ensure_access_token().await.is_err();
        assert!(dead, "a live grant would be answered with ALREADY_CONNECTED");
        assert_eq!(reconnect_target(&plan, dead, Some("me@example.com".to_string())).as_deref(), Some("me@example.com"));
        assert_eq!(super::main_state(&auth).await, "reconnect");
    }

    /// Another account chosen in the browser must not become the main
    /// account: the dead grant stays as it was, and what was just granted is
    /// revoked unless a Mail mailbox still uses that account.
    #[tokio::test]
    async fn a_reconnect_that_ended_on_another_account_changes_nothing() {
        let db = crate::db::test_database();
        crate::mail::store::upsert_account(&db, "work", "work@example.com", true).unwrap();
        let auth = GoogleAuth::signed_in_for_tests(&[CALENDAR_EVENTS_SCOPE, GMAIL_SCOPE]);
        auth.refuse_for_tests();
        let (stranger, mailbox) = (uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string());

        let session = reconnected(&stranger, &[CALENDAR_EVENTS_SCOPE, GMAIL_SCOPE]);
        let result = take_reconnect(&auth, &db, &session, "token".to_string(), "me@example.com", "other@example.com", Some("other@example.com")).await;
        assert_eq!(result, Err(WRONG_ACCOUNT.to_string()));
        assert!(auth.needs_reconnect(), "the main account is still the one to reconnect");
        assert_eq!(auth.refresh_token.lock().unwrap().as_deref(), Some("1//test"));
        assert!(REVOKED_IN_TESTS.lock().unwrap().contains(&stranger), "JARVIS keeps no grant for that account");

        let session = reconnected(&mailbox, &[CALENDAR_EVENTS_SCOPE, GMAIL_SCOPE]);
        let result = take_reconnect(&auth, &db, &session, "token".to_string(), "me@example.com", "work@example.com", None).await;
        assert_eq!(result, Err(WRONG_ACCOUNT.to_string()));
        assert!(!REVOKED_IN_TESTS.lock().unwrap().contains(&mailbox), "a connected mailbox is on that account");

        // Also when only Gmail's spelling of the address is the mailbox's.
        let session = reconnected(&mailbox, &[CALENDAR_EVENTS_SCOPE, GMAIL_SCOPE]);
        let result = take_reconnect(&auth, &db, &session, "token".to_string(), "me@example.com", "alias@example.org", Some("Work@Example.com")).await;
        assert_eq!(result, Err(WRONG_ACCOUNT.to_string()));
        assert!(!REVOKED_IN_TESTS.lock().unwrap().contains(&mailbox), "the grant a mailbox uses is never revoked");
    }

    #[test]
    fn force_relinks_rather_than_dead_ending() {
        // The original defect: someone who authorised the wrong Google account
        // hit "Already connected" on every retry and could not switch.
        assert_eq!(connect_plan(true, true), ConnectPlan::Relink);
    }

    #[test]
    fn plain_connect_reuses_a_live_session() {
        assert_eq!(connect_plan(true, false), ConnectPlan::Reuse);
    }

    #[test]
    fn nothing_linked_always_runs_the_flow() {
        assert_eq!(connect_plan(false, false), ConnectPlan::Fresh);
        assert_eq!(connect_plan(false, true), ConnectPlan::Fresh);
    }
}
