//! JARVIS account sign-in against the Cognito user pool (control plane part 1).
//!
//! The browser does the sign-in on Cognito's managed login page; this module
//! runs the authorization-code + PKCE handshake around it, keeps the refresh
//! token in the Keychain and the access token in memory, and calls the
//! control-plane API with it. Design:
//! docs/superpowers/specs/2026-09-18-aws-identity-entitlement-design.md

use base64::Engine;
use oauth2::{CsrfToken, PkceCodeChallenge, PkceCodeVerifier};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tokio::net::TcpListener;

use crate::auth::google::{constant_time_eq, extract_param};
use crate::security::keychain::KeychainStore;

/// Must match the callback URLs registered on the app client in
/// `infra/lib/auth-stack.ts`. Cognito compares them exactly, port included,
/// so the listener cannot use an ephemeral port the way the Google flow does.
pub const LOOPBACK_PORTS: [u16; 3] = [47821, 47822, 47823];
/// Registered as the app client's logout URL. A loopback logout URL would land
/// on a port nothing is listening on by the time the browser gets there.
pub const LOGOUT_REDIRECT: &str = "https://jarvis-automation.com/";
/// Error strings the frontend matches on.
pub const NOT_SIGNED_IN: &str = "not_signed_in";
pub const SIGN_IN_CANCELLED: &str = "sign_in_cancelled";
/// Why a sign-in ended with nobody signed in and no cancel, worded by the
/// frontend in the interface language.
pub const SIGN_IN_TIMED_OUT: &str = "sign_in_timed_out";
pub const SIGN_IN_PORTS_BUSY: &str = "sign_in_ports_busy";
pub const SIGN_IN_BROWSER_FAILED: &str = "sign_in_browser_failed";

const SCOPES: &str = "openid email profile";
const REFRESH_MARGIN_SECS: i64 = 60;
const PLAN_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(60);
/// Cognito's error text when a Google sign-in lands on a user the pre-sign-up
/// trigger linked a moment ago. Repeating the same sign-in succeeds.
const LINKED_RETRY_MARKER: &str = "Already found an entry for username";

#[derive(Clone, Debug, PartialEq)]
pub struct CognitoConfig {
    /// `https://<prefix>.auth.<region>.amazoncognito.com`, no trailing slash.
    pub domain: String,
    pub client_id: String,
    /// Control-plane API base; the same value as `JARVIS_PAYMENT_API`.
    pub api_base: String,
}

/// Runtime env var first, then the value baked in at compile time. Empty counts
/// as missing. Same rule as `resolve_credential` in `google.rs`.
pub(crate) fn resolve(runtime: Option<String>, compile_time: Option<&'static str>) -> Option<String> {
    runtime
        .filter(|v| !v.trim().is_empty())
        .or_else(|| compile_time.map(str::to_string).filter(|v| !v.trim().is_empty()))
}

/// The account settings a billing build compiles in.
const COMPILED_ACCOUNT_SETTINGS: [Option<&str>; 3] = [
    option_env!("JARVIS_COGNITO_DOMAIN"),
    option_env!("JARVIS_COGNITO_CLIENT_ID"),
    option_env!("JARVIS_PAYMENT_API"),
];

/// Whether launch-time env vars may replace the compiled-in account settings.
/// A release build compiled with all three ignores them: otherwise anyone
/// could point a paid build at another server, or at an invalid one that hides
/// accounts, and so skip the paywall. Debug builds, including the native QA
/// app, keep the override for sandbox testing.
fn overrides_allowed(debug_build: bool, compiled: [Option<&str>; 3]) -> bool {
    debug_build || !compiled.iter().all(|value| value.is_some_and(|v| !v.trim().is_empty()))
}

/// A launch-time account setting, or `None` when this build must ignore it.
pub(crate) fn runtime_env(name: &str) -> Option<String> {
    if overrides_allowed(cfg!(debug_assertions), COMPILED_ACCOUNT_SETTINGS) {
        std::env::var(name).ok()
    } else {
        None
    }
}

/// Whether this build has accounts without the paywall or checkout (the
/// JARVIS AI tester build, `JARVIS_ACCOUNTS_ONLY=1` at build time): signing in
/// is optional and a free account reaches the app. Anything but exactly "1"
/// keeps the paywall, and a paid build ignores the launch-time value like
/// every other account setting, so it cannot be used to skip paying.
pub fn accounts_only_build() -> bool {
    accounts_only_from(resolve(runtime_env("JARVIS_ACCOUNTS_ONLY"), option_env!("JARVIS_ACCOUNTS_ONLY")))
}

fn accounts_only_from(value: Option<String>) -> bool {
    value.as_deref().map(str::trim) == Some("1")
}

impl CognitoConfig {
    pub fn from_parts(
        domain: Option<String>,
        client_id: Option<String>,
        api_base: Option<String>,
    ) -> Option<Self> {
        let domain = domain?.trim().trim_end_matches('/').to_string();
        let domain = if domain.starts_with("https://") {
            domain
        } else {
            format!("https://{domain}")
        };
        Some(Self {
            domain,
            client_id: client_id?.trim().to_string(),
            api_base: api_base?.trim().trim_end_matches('/').to_string(),
        })
    }

    /// `None` when the build carries no account configuration; the UI then
    /// hides sign-in instead of offering a button that cannot work.
    pub fn from_env() -> Option<Self> {
        Self::from_parts(
            resolve(runtime_env("JARVIS_COGNITO_DOMAIN"), option_env!("JARVIS_COGNITO_DOMAIN")),
            resolve(runtime_env("JARVIS_COGNITO_CLIENT_ID"), option_env!("JARVIS_COGNITO_CLIENT_ID")),
            resolve(runtime_env("JARVIS_PAYMENT_API"), option_env!("JARVIS_PAYMENT_API")),
        )
    }
}

pub fn redirect_uri(port: u16) -> String {
    format!("http://127.0.0.1:{port}/callback")
}

pub fn authorize_url(
    cfg: &CognitoConfig,
    port: u16,
    state: &str,
    challenge: &str,
    provider: Option<&str>,
) -> String {
    use urlencoding::encode;
    let mut url = format!(
        "{}/oauth2/authorize?response_type=code&client_id={}&redirect_uri={}&scope={}&state={}&code_challenge={}&code_challenge_method=S256",
        cfg.domain,
        encode(&cfg.client_id),
        encode(&redirect_uri(port)),
        encode(SCOPES),
        encode(state),
        encode(challenge),
    );
    if let Some(provider) = provider {
        url.push_str("&identity_provider=");
        url.push_str(&encode(provider));
    }
    url
}

pub fn logout_url(cfg: &CognitoConfig) -> String {
    use urlencoding::encode;
    format!(
        "{}/logout?client_id={}&logout_uri={}",
        cfg.domain,
        encode(&cfg.client_id),
        encode(LOGOUT_REDIRECT)
    )
}

pub fn pkce_challenge_for(verifier: &str) -> String {
    PkceCodeChallenge::from_code_verifier_sha256(&PkceCodeVerifier::new(verifier.to_string()))
        .as_str()
        .to_string()
}

#[derive(Debug, PartialEq)]
pub enum Callback {
    Code(String),
    Denied(String),
    StateMismatch,
    Ignore,
}

/// Classify one HTTP request that reached the loopback listener. Anything that
/// is not a `/callback` carrying a code or an error is a probe and is ignored;
/// the state check comes before the error check so a forged error cannot end a
/// sign-in the user is still completing.
pub fn parse_callback(request: &str, expected_state: &str) -> Callback {
    let path = request
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("");
    if !(path == "/callback" || path.starts_with("/callback?")) {
        return Callback::Ignore;
    }
    let code = extract_param(request, "code");
    let error = extract_param(request, "error");
    if code.is_none() && error.is_none() {
        return Callback::Ignore;
    }
    let state_matches = extract_param(request, "state")
        .map(|state| constant_time_eq(&state, expected_state))
        .unwrap_or(false);
    if !state_matches {
        return Callback::StateMismatch;
    }
    if let Some(error) = error {
        let detail = extract_param(request, "error_description").unwrap_or(error);
        return Callback::Denied(decode_query_value(&detail));
    }
    Callback::Code(code.unwrap_or_default())
}

fn decode_query_value(raw: &str) -> String {
    let spaced = raw.replace('+', " ");
    urlencoding::decode(&spaced)
        .map(|s| s.into_owned())
        .unwrap_or(spaced)
}

pub fn is_linked_account_retry(description: &str) -> bool {
    description.contains(LINKED_RETRY_MARKER)
}

#[derive(Debug, Deserialize, PartialEq)]
pub struct TokenSet {
    pub access_token: String,
    #[serde(default)]
    pub id_token: Option<String>,
    /// Present on the authorization-code exchange, absent on a refresh.
    #[serde(default)]
    pub refresh_token: Option<String>,
    pub expires_in: i64,
}

#[derive(Debug, PartialEq)]
pub enum TokenError {
    /// The refresh token is expired or revoked: the only error that signs the
    /// user out.
    InvalidGrant,
    Rejected(String),
    Network(String),
    Malformed(String),
}

impl std::fmt::Display for TokenError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TokenError::InvalidGrant => write!(f, "invalid_grant"),
            TokenError::Rejected(m) => write!(f, "rejected: {m}"),
            TokenError::Network(m) => write!(f, "network: {m}"),
            TokenError::Malformed(m) => write!(f, "malformed response: {m}"),
        }
    }
}

pub fn parse_token_response(status: u16, body: &str) -> Result<TokenSet, TokenError> {
    if (200..300).contains(&status) {
        return serde_json::from_str(body).map_err(|e| TokenError::Malformed(e.to_string()));
    }
    let code = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_string));
    match code.as_deref() {
        Some("invalid_grant") => Err(TokenError::InvalidGrant),
        Some(other) => Err(TokenError::Rejected(other.to_string())),
        None => Err(TokenError::Rejected(format!("HTTP {status}"))),
    }
}

pub fn needs_refresh(expires_at: i64, now: i64) -> bool {
    expires_at - now < REFRESH_MARGIN_SECS
}

#[derive(Debug, Deserialize, PartialEq)]
pub struct IdClaims {
    pub sub: String,
    #[serde(default)]
    pub email: Option<String>,
}

/// Display-only: the token came straight from the token endpoint over TLS, and
/// every authorisation decision is made by API Gateway, which verifies the
/// signature. Nothing here trusts these claims for access.
pub fn id_token_claims(id_token: &str) -> Option<IdClaims> {
    let payload = id_token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

const KEYCHAIN_SERVICE: &str = "com.jarvis.account";
const KEYCHAIN_ACCOUNT: &str = "refresh_token";
/// Total time the user has to finish signing in in the browser.
const CALLBACK_DEADLINE: std::time::Duration = std::time::Duration::from_secs(300);
/// A peer that connects and says nothing must not hold up the listener.
const CALLBACK_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct Me {
    pub sub: String,
    #[serde(default)]
    pub email: Option<String>,
    pub tier: String,
    #[serde(rename = "subscriptionStatus", default)]
    pub subscription_status: Option<String>,
    #[serde(rename = "trialEndsAt", default)]
    pub trial_ends_at: Option<String>,
    #[serde(rename = "periodEndsAt", default)]
    pub period_ends_at: Option<String>,
    #[serde(rename = "cancelAtPeriodEnd", default)]
    pub cancel_at_period_end: bool,
    #[serde(rename = "trialDays", default)]
    pub trial_days: u32,
    /// The account's JARVIS AI credit, when the server reports one. Read
    /// leniently: a shape this build does not know is None, never a failed
    /// `/me` (the plan above must still load).
    #[serde(rename = "jarvisAi", default, deserialize_with = "lenient_jarvis_ai")]
    pub jarvis_ai: Option<JarvisAiCredit>,
}

/// What `GET /me` says about the account's JARVIS AI use (`jarvisAi`). Money
/// is whole micro-US$, as the server counts it; nothing here is worked out
/// on this Mac.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct JarvisAiCredit {
    /// Whether the account may use JARVIS AI now.
    #[serde(default)]
    pub entitled: bool,
    /// "grant_trial", "complimentary", "suspended" or "none"; with top-up
    /// credit also "topup" (no plan, credit to spend) and "debt" (an amount
    /// owing).
    #[serde(default)]
    pub state: String,
    #[serde(alias = "usedMicros", default)]
    pub used_micros: i64,
    #[serde(alias = "capMicros", default)]
    pub cap_micros: i64,
    /// The service is paused for everyone.
    #[serde(default)]
    pub paused: bool,
    #[serde(alias = "periodEndsAt", default)]
    pub period_ends_at: Option<String>,
    // Top-up credit (infra/README.md). A server without top-ups sends none
    // of the fields below. Each is read on its own: one that is missing or
    // of a shape this build does not know is left out, never read as zero,
    // and never costs the fields above or the plan. HK$ amounts are the
    // server's own strings ("63.20"); none is worked out on this Mac.
    // Each field is named here as the server names it, and reaches the
    // frontend under the same name: were the server to rename one, a
    // `#[serde(rename(deserialize = "..."))]` on it here is the one edit.
    /// Top-up credit not yet expired, without the allowance.
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub balance: Option<CreditBalance>,
    /// The monthly allowance (or the trial).
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub allowance: Option<CreditAllowance>,
    /// Each purchase of credit, in the server's order: spendable first.
    #[serde(default, deserialize_with = "lenient_list", skip_serializing_if = "Vec::is_empty")]
    pub lots: Vec<CreditLot>,
    /// What the account owes; 0 when nothing.
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub debt_usd_micros: Option<i64>,
    /// The same in HK$, rounded up: the least a top-up must be to clear it.
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub debt_hkd: Option<String>,
    /// This period's requests and billed amount, by the server's feature name.
    #[serde(default, deserialize_with = "lenient_features", skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub usage_by_feature: std::collections::BTreeMap<String, FeatureUsage>,
    /// The latest notices, newest first.
    #[serde(default, deserialize_with = "lenient_notices", skip_serializing_if = "Vec::is_empty")]
    pub notices: Vec<CreditNotice>,
    /// When the account last asked for free test credit (POST
    /// /me/ai-access-request), as the server wrote it; None when it never
    /// did. It stays after a request is approved.
    #[serde(alias = "accessRequestedAt", default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub access_requested_at: Option<String>,
}

// The HK$ strings below are each read alone, like every other HK$ amount:
// one that is missing or not a string costs only itself, never the
// micro-US$ figure beside it (which the paywall reads) or the item it is in.

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct CreditBalance {
    pub usd_micros: i64,
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub hkd: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct CreditAllowance {
    pub included_usd_micros: i64,
    pub used_usd_micros: i64,
    /// None for an account with no plan.
    #[serde(default)]
    pub resets_at: Option<String>,
    /// HK$ per US$ for this period, as the server writes it ("7.8000").
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub hkd_rate: Option<String>,
    // The three amounts above in HK$ at that rate, as the server worked
    // them out. A server from before them sends none; each is read alone.
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub included_hkd: Option<String>,
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub used_hkd: Option<String>,
    /// `included_hkd` less `used_hkd`, never below "0.00".
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub remaining_hkd: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct CreditLot {
    pub id: String,
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub hkd_paid: Option<String>,
    pub remaining_usd_micros: i64,
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub remaining_hkd: Option<String>,
    pub purchased_at: String,
    pub expires_at: String,
    /// "active", "depleted", "expired" or "refunded" today; kept as sent.
    pub status: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct FeatureUsage {
    pub requests: i64,
    pub billed_usd_micros: i64,
    /// The same in HK$; none from a server before it.
    #[serde(default, deserialize_with = "lenient", skip_serializing_if = "Option::is_none")]
    pub billed_hkd: Option<String>,
}

/// One notice about the account's credit. `kind` is the server's word and
/// more kinds may come: one this build does not know is kept and shown as a
/// general line. Every other member is there only when the server sent it
/// as the type expected.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct CreditNotice {
    pub kind: String,
    pub at: Option<String>,
    pub lot_id: Option<String>,
    pub hkd: Option<String>,
    pub taken_hkd: Option<String>,
    pub debt_usd_micros: Option<i64>,
    pub debt_hkd: Option<String>,
}

fn lenient_jarvis_ai<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<JarvisAiCredit>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).ok())
}

/// A member read on its own: None when it is not the shape expected.
pub(crate) fn lenient<'de, D: serde::Deserializer<'de>, T: serde::de::DeserializeOwned>(deserializer: D) -> Result<Option<T>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).ok())
}

/// A list read item by item: the items of the shape expected, in order.
fn lenient_list<'de, D: serde::Deserializer<'de>, T: serde::de::DeserializeOwned>(deserializer: D) -> Result<Vec<T>, D::Error> {
    let serde_json::Value::Array(items) = serde_json::Value::deserialize(deserializer)? else { return Ok(Vec::new()) };
    Ok(items.into_iter().filter_map(|item| serde_json::from_value(item).ok()).collect())
}

fn lenient_features<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<std::collections::BTreeMap<String, FeatureUsage>, D::Error> {
    let serde_json::Value::Object(features) = serde_json::Value::deserialize(deserializer)? else { return Ok(Default::default()) };
    Ok(features.into_iter().filter_map(|(feature, usage)| Some((feature, serde_json::from_value(usage).ok()?))).collect())
}

/// Every notice that is an object is kept, whatever its kind: only its
/// members of the type expected are read.
fn lenient_notices<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Vec<CreditNotice>, D::Error> {
    let serde_json::Value::Array(items) = serde_json::Value::deserialize(deserializer)? else { return Ok(Vec::new()) };
    let notice = |item: serde_json::Value| {
        let item = item.as_object()?.clone();
        let text = |name: &str| item.get(name).and_then(|value| value.as_str()).map(str::to_string);
        Some(CreditNotice {
            kind: text("kind").unwrap_or_default(),
            at: text("at"),
            lot_id: text("lot_id"),
            hkd: text("hkd"),
            taken_hkd: text("taken_hkd"),
            debt_usd_micros: item.get("debt_usd_micros").and_then(|value| value.as_i64()),
            debt_hkd: text("debt_hkd"),
        })
    };
    Ok(items.into_iter().filter_map(notice).collect())
}

/// Where `AccountStatus::tier` came from.
#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq)]
pub enum PlanChecked {
    /// From `/me`, now or within the 60-second cache.
    #[serde(rename = "live")]
    Live,
    /// `/me` was unreachable; a paid plan confirmed in the last seven days.
    #[serde(rename = "saved")]
    Saved,
    /// No tier is known.
    #[default]
    #[serde(rename = "none")]
    NotChecked,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct AccountStatus {
    pub available: bool,
    pub signed_in: bool,
    pub email: Option<String>,
    /// `None` while signed in means the API could not be reached and no recent
    /// paid plan was saved. It is never guessed as a paid tier.
    pub tier: Option<String>,
    pub subscription_status: Option<String>,
    pub trial_ends_at: Option<String>,
    pub period_ends_at: Option<String>,
    pub cancel_at_period_end: bool,
    /// Free trial days a checkout would offer now; 0 once the account has subscribed.
    pub trial_days: u32,
    pub plan_checked: PlanChecked,
    /// Accounts without the paywall or checkout ([`accounts_only_build`]).
    /// False in every other build, where the gate behaves as before.
    pub accounts_only: bool,
    /// JARVIS AI credit as the server last reported it; None when it was not
    /// reported (signed out, offline, or a server without the service).
    pub jarvis_ai: Option<JarvisAiCredit>,
    /// Whether this Mac may use the Pro features, worked out from the fields
    /// above by `plan::Access::of_status` (the app's one rule).
    pub plan_access: crate::plan::Access,
}

impl AccountStatus {
    fn from_me(me: &Me, fallback_email: Option<String>) -> Self {
        Self {
            available: true,
            signed_in: true,
            email: me.email.clone().or(fallback_email),
            tier: Some(me.tier.clone()),
            subscription_status: me.subscription_status.clone(),
            trial_ends_at: me.trial_ends_at.clone(),
            period_ends_at: me.period_ends_at.clone(),
            cancel_at_period_end: me.cancel_at_period_end,
            trial_days: me.trial_days,
            plan_checked: PlanChecked::Live,
            accounts_only: false,
            jarvis_ai: me.jarvis_ai.clone(),
            plan_access: crate::plan::Access::of(true, true, Some(&me.tier)),
        }
    }
}

/// How long a paid plan confirmed by the server keeps its features while the
/// server cannot be reached: 72 hours after the last answer that said so.
pub const OFFLINE_GRACE_SECS: i64 = 72 * 60 * 60;
/// Where builds before v1.0.1 kept the confirmation, next to the refresh
/// token. Nothing reads it now; it is removed once (`LEGACY_PLAN_CLEARED`).
const PLAN_KEYCHAIN_ACCOUNT: &str = "plan_confirmation";
/// The user_preferences row that holds the last paid plan the server
/// confirmed, as JSON (`PlanConfirmation`).
pub const PLAN_PREFERENCE: &str = "account_plan_confirmation";
/// The user_preferences row that records that the Keychain copy older builds
/// kept was removed, so the Keychain is not touched again.
const LEGACY_PLAN_CLEARED: &str = "account_plan_keychain_cleared";
/// How far in the future a confirmation may be dated and still count: the
/// Mac's clock and the moment it was saved may disagree by a few minutes.
const CLOCK_SKEW_SECS: i64 = 5 * 60;

#[derive(Debug, Deserialize, Serialize, PartialEq)]
pub struct PlanConfirmation {
    pub tier: String,
    pub confirmed_at: i64,
}

/// The paid tier a saved confirmation still vouches for at `now`. A
/// confirmation dated more than five minutes in the future (the clock moved
/// back) vouches for nothing.
pub fn saved_plan(saved: Option<&PlanConfirmation>, now: i64) -> Option<String> {
    let saved = saved?;
    let age = now - saved.confirmed_at;
    (matches!(saved.tier.as_str(), "pro" | "team") && (-CLOCK_SKEW_SECS..=OFFLINE_GRACE_SECS).contains(&age)).then(|| saved.tier.clone())
}

/// Where the last paid plan the server confirmed is kept: the app's database
/// when the session has one (`with_plan_store`), otherwise memory only (a
/// session in a test). Never the Keychain.
#[derive(Default)]
struct PlanStore {
    db: Option<std::sync::Arc<crate::db::Database>>,
    memory: Mutex<Option<PlanConfirmation>>,
}

impl PlanStore {
    fn load(&self) -> Option<PlanConfirmation> {
        let Some(db) = &self.db else {
            let saved = self.memory.lock().unwrap_or_else(|e| e.into_inner());
            return saved.as_ref().map(|p| PlanConfirmation { tier: p.tier.clone(), confirmed_at: p.confirmed_at });
        };
        let conn = db.conn.lock().ok()?;
        let raw: String = conn.query_row("SELECT value FROM user_preferences WHERE key = ?1", [PLAN_PREFERENCE], |r| r.get(0)).ok()?;
        serde_json::from_str(&raw).ok()
    }

    fn save(&self, confirmation: PlanConfirmation) {
        let Some(db) = &self.db else {
            *self.memory.lock().unwrap_or_else(|e| e.into_inner()) = Some(confirmation);
            return;
        };
        let Ok(raw) = serde_json::to_string(&confirmation) else { return };
        let saved = db.conn.lock().map_err(|e| e.to_string()).and_then(|conn| {
            conn.execute(
                "INSERT INTO user_preferences (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
                 ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = datetime('now')",
                rusqlite::params![PLAN_PREFERENCE, raw],
            )
            .map_err(|e| e.to_string())
        });
        if let Err(e) = saved {
            log::warn!("plan confirmation not saved: {e}");
        }
    }

    fn forget(&self) {
        *self.memory.lock().unwrap_or_else(|e| e.into_inner()) = None;
        if let Some(db) = &self.db {
            if let Ok(conn) = db.conn.lock() {
                let _ = conn.execute("DELETE FROM user_preferences WHERE key = ?1", [PLAN_PREFERENCE]);
            }
        }
    }

    /// Removes the Keychain copy builds before v1.0.1 kept, once per
    /// database: after that a row says it is done and the Keychain is left alone.
    fn clear_legacy_keychain_once(&self) {
        let Some(db) = &self.db else { return };
        let Ok(conn) = db.conn.lock() else { return };
        let done = conn.query_row("SELECT 1 FROM user_preferences WHERE key = ?1", [LEGACY_PLAN_CLEARED], |_| Ok(())).is_ok();
        if done {
            return;
        }
        let _ = KeychainStore::delete(KEYCHAIN_SERVICE, PLAN_KEYCHAIN_ACCOUNT);
        let _ = conn.execute(
            "INSERT INTO user_preferences (key, value, updated_at) VALUES (?1, '1', datetime('now'))
             ON CONFLICT(key) DO NOTHING",
            [LEGACY_PLAN_CLEARED],
        );
    }

    /// A paid answer from the server is saved for the offline rule; any other
    /// answer removes the saved one, so the server always wins.
    fn remember(&self, tier: &str) {
        if matches!(tier, "pro" | "team") {
            self.save(PlanConfirmation { tier: tier.to_string(), confirmed_at: now() });
        } else {
            self.forget();
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum AccountError {
    NotConfigured,
    NotSignedIn,
    Failed(String),
}

impl std::fmt::Display for AccountError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AccountError::NotConfigured => write!(f, "Accounts are not configured for this build."),
            AccountError::NotSignedIn => write!(f, "{NOT_SIGNED_IN}"),
            AccountError::Failed(m) => write!(f, "{m}"),
        }
    }
}

enum FlowError {
    Denied(String),
    TimedOut,
    Other(String),
}

impl From<FlowError> for AccountError {
    fn from(e: FlowError) -> Self {
        match e {
            FlowError::Denied(m) => AccountError::Failed(format!("Sign-in did not complete: {m}")),
            FlowError::TimedOut => AccountError::Failed(SIGN_IN_TIMED_OUT.to_string()),
            FlowError::Other(m) => AccountError::Failed(m),
        }
    }
}

#[derive(Default)]
struct Tokens {
    access_token: Option<String>,
    expires_at: i64,
    email: Option<String>,
    me: Option<Me>,
    me_fetched_at: Option<std::time::Instant>,
    /// Bumped by `forget_local`. A write that was started before a sign-out
    /// (a refresh, a sign-in, or a `/me` fetch that is still in flight)
    /// captures this before its `.await` and only applies if it is still
    /// current, so a slow response landing after sign-out cannot resurrect a
    /// session the user just ended.
    generation: u64,
    auth_transition: bool,
}

pub struct CognitoSession {
    config: Option<CognitoConfig>,
    /// [`accounts_only_build`], for the status every caller reads.
    accounts_only: bool,
    /// Never held across an `.await`.
    tokens: Mutex<Tokens>,
    /// Serialises refreshes so concurrent callers produce one token request.
    refresh_lock: tokio::sync::Mutex<()>,
    /// Prevent concurrent /me responses from overwriting a newer result.
    status_lock: tokio::sync::Mutex<()>,
    /// Sign-ins waiting for the browser. Closing the tab tells JARVIS
    /// nothing, so without a cancel each one held its loopback port until
    /// CALLBACK_DEADLINE, and three of them left no port for the next.
    waiting: Mutex<Vec<tokio::sync::oneshot::Sender<()>>>,
    /// The last paid plan the server confirmed, for the offline rule.
    plans: PlanStore,
}

/// Opens the sign-in page in the browser.
type Browser = dyn Fn(&str) -> Result<(), String> + Send + Sync;

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

/// What a refresh token that could not be read from the Keychain means.
/// Only "no such item" is nobody signed in. Any other failure (a locked
/// Keychain, a refused read) is reported as a failure, so a signed-in user
/// is not told to sign in again.
fn refresh_token_unread(error: String) -> AccountError {
    if KeychainStore::is_not_found(&error) {
        AccountError::NotSignedIn
    } else {
        AccountError::Failed(error)
    }
}

pub async fn bind_first_free(ports: &[u16]) -> Option<(TcpListener, u16)> {
    for &port in ports {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)).await {
            return Some((listener, port));
        }
    }
    None
}

fn page(status: u16, reason: &str, message: &str) -> String {
    format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\n\r\n<html><body style=\"font-family:-apple-system,sans-serif;padding:40px\"><h1>JARVIS</h1><p>{message}</p></body></html>"
    )
}

/// Serve loopback connections until one carries the redirect for this sign-in.
/// Same shape as the Google listener: probes and stray requests are answered
/// and skipped rather than ending the flow.
async fn wait_for_code(listener: TcpListener, expected_state: &str) -> Result<String, FlowError> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let deadline = tokio::time::Instant::now() + CALLBACK_DEADLINE;
    loop {
        let (mut stream, _) = match tokio::time::timeout_at(deadline, listener.accept()).await {
            Ok(Ok(accepted)) => accepted,
            Ok(Err(e)) => return Err(FlowError::Other(format!("Sign-in listener failed: {e}"))),
            Err(_) => return Err(FlowError::TimedOut),
        };
        let mut buf = [0u8; 8192];
        let n = match tokio::time::timeout(CALLBACK_READ_TIMEOUT, stream.read(&mut buf)).await {
            Ok(Ok(0)) | Err(_) | Ok(Err(_)) => continue,
            Ok(Ok(n)) => n,
        };
        let request = String::from_utf8_lossy(&buf[..n]).to_string();
        match parse_callback(&request, expected_state) {
            Callback::Ignore => {
                let _ = stream.write_all(page(404, "Not Found", "Nothing here.").as_bytes()).await;
            }
            Callback::StateMismatch => {
                log::warn!("Discarding account callback with a mismatched state parameter");
                let _ = stream
                    .write_all(page(400, "Bad Request", "This sign-in response did not come from the request JARVIS started. Please start again from JARVIS.").as_bytes())
                    .await;
            }
            Callback::Denied(description) => {
                let _ = stream
                    .write_all(page(200, "OK", "Sign-in did not complete. You can close this tab and return to JARVIS.").as_bytes())
                    .await;
                return Err(FlowError::Denied(description));
            }
            Callback::Code(code) => {
                let _ = stream
                    .write_all(page(200, "OK", "Signed in. You can close this tab and return to JARVIS.").as_bytes())
                    .await;
                return Ok(code);
            }
        }
    }
}

impl CognitoSession {
    pub fn new(config: Option<CognitoConfig>) -> Self {
        Self {
            config,
            accounts_only: false,
            tokens: Mutex::new(Tokens::default()),
            refresh_lock: tokio::sync::Mutex::new(()),
            status_lock: tokio::sync::Mutex::new(()),
            waiting: Mutex::new(Vec::new()),
            plans: PlanStore::default(),
        }
    }

    /// Keep the plan confirmation in the app's database, so it survives a
    /// restart. Without this it is kept in memory only.
    pub fn with_plan_store(mut self, db: std::sync::Arc<crate::db::Database>) -> Self {
        self.plans.db = Some(db);
        self.plans.clear_legacy_keychain_once();
        self
    }

    /// The access this Mac has by the last answer it holds, without asking
    /// the server (`plan::known`): the account's last `/me`, however old, or
    /// the saved confirmation of a paid plan within the grace.
    pub fn known_access(&self) -> crate::plan::Access {
        if !self.available() {
            return crate::plan::Access::Open;
        }
        let last = {
            let tokens = self.tokens();
            if tokens.auth_transition {
                return crate::plan::Access::Free;
            }
            tokens.me.as_ref().map(|me| me.tier.clone())
        };
        // The database is read with the token lock released.
        let tier = last.or_else(|| saved_plan(self.plans.load().as_ref(), now()));
        crate::plan::Access::of(true, true, tier.as_deref())
    }

    fn wait_for_cancel(&self) -> tokio::sync::oneshot::Receiver<()> {
        let (cancel, cancelled) = tokio::sync::oneshot::channel();
        let mut waiting = self.waiting.lock().unwrap_or_else(|e| e.into_inner());
        // A finished sign-in dropped its receiver; forget it.
        waiting.retain(|cancel| !cancel.is_closed());
        waiting.push(cancel);
        cancelled
    }

    /// Stop every sign-in that is waiting for the browser: each returns
    /// `SIGN_IN_CANCELLED` and lets go of its port at once. Nothing is
    /// stored and nobody is signed out. With none waiting, nothing happens.
    pub fn cancel_sign_in(&self) -> bool {
        let waiting = std::mem::take(&mut *self.waiting.lock().unwrap_or_else(|e| e.into_inner()));
        waiting.into_iter().fold(false, |any, cancel| cancel.send(()).is_ok() || any)
    }

    pub fn available(&self) -> bool {
        self.config.is_some()
    }

    /// The session of a build with accounts but no paywall or checkout.
    pub fn accounts_only(mut self, on: bool) -> Self {
        self.accounts_only = on;
        self
    }

    /// Whether checkout and the paywall are left out of this build.
    pub fn is_accounts_only(&self) -> bool {
        self.accounts_only && self.available()
    }

    fn config(&self) -> Result<&CognitoConfig, AccountError> {
        self.config.as_ref().ok_or(AccountError::NotConfigured)
    }

    /// The account API's address: `/me`, and the credit routes beside it.
    pub(crate) fn api_base(&self) -> Result<&str, AccountError> {
        Ok(&self.config()?.api_base)
    }

    /// A signed-in session whose account API is `api_base`, for other
    /// modules' tests: the access token is held in memory only.
    #[cfg(test)]
    pub(crate) fn signed_in_for_tests(api_base: &str) -> Self {
        let session = Self::new(Some(CognitoConfig { domain: "https://auth.example.test".into(), client_id: "client".into(), api_base: api_base.into() }));
        session.store(&TokenSet { access_token: "live".into(), id_token: None, refresh_token: None, expires_in: 3600 });
        session
    }

    /// Another sign-in has taken this session's place (a sign-out and a
    /// sign-in, done), for other modules' tests: a request started before
    /// it must count for nothing.
    #[cfg(test)]
    pub(crate) fn next_generation_for_tests(&self) {
        let mut tokens = self.tokens();
        tokens.generation = tokens.generation.wrapping_add(1);
    }

    fn tokens(&self) -> std::sync::MutexGuard<'_, Tokens> {
        self.tokens.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Snapshot to compare against after an `.await`; see `Tokens::generation`.
    pub(crate) fn generation(&self) -> u64 {
        self.tokens().generation
    }

    /// Runs a synchronous side effect only while its originating session is
    /// current. The token lock closes the check-to-browser-open race.
    pub(crate) fn with_current_generation<T>(&self, generation: u64, action: impl FnOnce() -> T) -> Result<T, AccountError> {
        let tokens = self.tokens();
        if tokens.generation != generation || tokens.auth_transition {
            return Err(AccountError::NotSignedIn);
        }
        Ok(action())
    }

    fn begin_auth_transition(&self) -> u64 {
        let mut tokens = self.tokens();
        tokens.generation = tokens.generation.wrapping_add(1);
        tokens.auth_transition = true;
        tokens.me = None;
        tokens.me_fetched_at = None;
        tokens.generation
    }

    fn finish_auth_transition(&self, generation: u64) {
        let mut tokens = self.tokens();
        if tokens.generation == generation { tokens.auth_transition = false; }
    }

    fn apply_token_set(tokens: &mut Tokens, set: &TokenSet) {
        let email = set.id_token.as_deref().and_then(id_token_claims).and_then(|c| c.email);
        tokens.access_token = Some(set.access_token.clone());
        tokens.expires_at = now() + set.expires_in;
        if email.is_some() { tokens.email = email; }
    }

    #[cfg(test)]
    fn store(&self, set: &TokenSet) {
        Self::apply_token_set(&mut self.tokens(), set);
    }

    fn complete_sign_in(&self, generation: u64, set: &TokenSet) -> Result<(), AccountError> {
        let mut tokens = self.tokens();
        if tokens.generation != generation { return Err(AccountError::NotSignedIn); }
        let refresh = set.refresh_token.as_deref().ok_or_else(|| AccountError::Failed("Cognito returned no refresh token".into()))?;
        // The same guard covers persistent and in-memory credentials. A late
        // browser flow cannot resurrect an account after sign-out.
        KeychainStore::put(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, refresh).map_err(AccountError::Failed)?;
        // A different account may be signing in; it must not inherit a saved plan.
        self.plans.forget();
        tokens.email = None;
        Self::apply_token_set(&mut tokens, set);
        tokens.me = None;
        tokens.me_fetched_at = None;
        tokens.auth_transition = false;
        Ok(())
    }

    fn live_access_token(&self) -> Option<String> {
        let tokens = self.tokens();
        if tokens.auth_transition { return None; }
        tokens.access_token.clone().filter(|_| !needs_refresh(tokens.expires_at, now()))
    }

    fn drop_access_token(&self, generation: u64) -> Result<(), AccountError> {
        let mut tokens = self.tokens();
        if tokens.generation != generation || tokens.auth_transition { return Err(AccountError::NotSignedIn); }
        tokens.access_token = None;
        Ok(())
    }

    fn forget_generation(&self, expected: Option<u64>) -> Result<(Option<String>, u64), AccountError> {
        let mut tokens = self.tokens();
        if expected.is_some_and(|generation| tokens.generation != generation) { return Err(AccountError::NotSignedIn); }
        let refresh = KeychainStore::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).ok();
        let next_generation = tokens.generation.wrapping_add(1);
        *tokens = Tokens::default();
        tokens.generation = next_generation;
        let _ = KeychainStore::delete(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
        self.plans.forget();
        Ok((refresh, next_generation))
    }

    #[cfg(test)]
    fn forget_local(&self) {
        let _ = self.forget_generation(None);
    }

    async fn token_request(&self, form: &[(&str, &str)]) -> Result<TokenSet, TokenError> {
        let cfg = self.config().map_err(|e| TokenError::Rejected(e.to_string()))?;
        let resp = crate::util::http_client()
            .post(format!("{}/oauth2/token", cfg.domain))
            .form(form)
            .send()
            .await
            .map_err(|e| TokenError::Network(e.to_string()))?;
        let status = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        parse_token_response(status, &body)
    }

    /// A valid access token, refreshed from the Keychain when needed. Only an
    /// `invalid_grant` signs the user out; a network failure is reported as a
    /// failure so a flaky connection never logs anyone out.
    pub async fn access_token(&self) -> Result<String, AccountError> {
        let client_id = self.config()?.client_id.clone();
        let generation = self.generation();
        self.with_current_generation(generation, || ())?;
        if let Some(token) = self.live_access_token() {
            return Ok(token);
        }
        let _guard = self.refresh_lock.lock().await;
        self.with_current_generation(generation, || ())?;
        if let Some(token) = self.live_access_token() {
            return Ok(token);
        }
        let refresh = KeychainStore::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).map_err(refresh_token_unread)?;
        match self
            .token_request(&[
                ("grant_type", "refresh_token"),
                ("client_id", client_id.as_str()),
                ("refresh_token", refresh.as_str()),
            ])
            .await
        {
            Ok(set) => {
                // A sign-out that ran while this refresh was in flight must
                // not be undone by writing the token it fetched.
                let mut tokens = self.tokens();
                if tokens.generation != generation || tokens.auth_transition { return Err(AccountError::NotSignedIn); }
                Self::apply_token_set(&mut tokens, &set);
                Ok(set.access_token)
            }
            Err(TokenError::InvalidGrant) => {
                self.forget_generation(Some(generation))?;
                Err(AccountError::NotSignedIn)
            }
            Err(e) => Err(AccountError::Failed(format!("Token refresh failed: {e}"))),
        }
    }

    /// A token newer than `refused`, the one a server just answered with a
    /// 401: it is dropped from memory and the refresh token asked for
    /// another. Only while it is still the one in memory: several requests
    /// refused together renew once, the rest finding the newer token there.
    /// Unlike [`send_authed`](Self::send_authed) a second refusal signs
    /// nobody out; only Cognito refusing the refresh token does
    /// (`access_token`).
    pub async fn renewed_access_token(&self, refused: &str) -> Result<String, AccountError> {
        {
            let mut tokens = self.tokens();
            if tokens.auth_transition { return Err(AccountError::NotSignedIn); }
            if tokens.access_token.as_deref() == Some(refused) {
                tokens.access_token = None;
            }
        }
        self.access_token().await
    }

    /// Send a request with the bearer token. A 401 gets one forced refresh and
    /// one retry; a second 401 means the session is gone.
    pub async fn send_authed<F>(&self, build: F) -> Result<reqwest::Response, AccountError>
    where
        F: Fn(&str) -> reqwest::RequestBuilder,
    {
        self.send_authed_in_generation(self.generation(), build).await
    }

    pub(crate) async fn send_authed_in_generation<F>(&self, generation: u64, build: F) -> Result<reqwest::Response, AccountError>
    where
        F: Fn(&str) -> reqwest::RequestBuilder,
    {
        self.with_current_generation(generation, || ())?;
        let token = self.access_token().await?;
        self.with_current_generation(generation, || ())?;
        let resp = build(&token)
            .send()
            .await
            .map_err(|e| AccountError::Failed(format!("network: {e}")))?;
        self.with_current_generation(generation, || ())?;
        if resp.status() != reqwest::StatusCode::UNAUTHORIZED {
            return Ok(resp);
        }
        self.drop_access_token(generation)?;
        let token = self.access_token().await?;
        self.with_current_generation(generation, || ())?;
        let resp = build(&token)
            .send()
            .await
            .map_err(|e| AccountError::Failed(format!("network: {e}")))?;
        self.with_current_generation(generation, || ())?;
        if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
            self.forget_generation(Some(generation))?;
            return Err(AccountError::NotSignedIn);
        }
        Ok(resp)
    }

    /// How many mailboxes are connected on this Mac, for `/me`: a number
    /// only, never an address, and at most the 50 the server accepts. None
    /// without a database (a session in a test) or when it cannot be read;
    /// nothing is sent then.
    fn mailbox_count(&self) -> Option<i64> {
        let conn = self.plans.db.as_ref()?.conn.lock().ok()?;
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM mail_accounts WHERE connected = 1", [], |row| row.get(0)).ok()?;
        Some(count.min(50))
    }

    pub async fn fetch_me(&self) -> Result<Me, AccountError> {
        let url = format!("{}/me", self.config()?.api_base);
        let client = crate::util::http_client();
        let generation = self.generation();
        // What the server keeps beside the account (infra/lambda/me/body.ts):
        // this build's version and how many mailboxes are connected.
        let mailboxes = self.mailbox_count();
        let resp = self
            .send_authed(|token| {
                let request = client.get(&url).bearer_auth(token).header("x-jarvis-app-version", env!("CARGO_PKG_VERSION"));
                match mailboxes {
                    Some(count) => request.header("x-jarvis-mailbox-count", count.to_string()),
                    None => request,
                }
            })
            .await?;
        if !resp.status().is_success() {
            return Err(AccountError::Failed(format!("GET /me returned {}", resp.status())));
        }
        let me: Me = resp
            .json()
            .await
            .map_err(|e| AccountError::Failed(format!("GET /me: {e}")))?;
        // A sign-out that ran while this fetch was in flight must not leave a
        // cached `me` behind for the next `status(false)` to serve.
        let mut tokens = self.tokens();
        if tokens.generation != generation {
            return Err(AccountError::NotSignedIn);
        }
        tokens.me = Some(me.clone());
        tokens.me_fetched_at = Some(std::time::Instant::now());
        Ok(me)
    }

    fn cached_status(&self) -> Option<AccountStatus> {
        let tokens = self.tokens();
        if tokens.me_fetched_at?.elapsed() >= PLAN_CACHE_TTL {
            return None;
        }
        let me = tokens.me.as_ref()?;
        Some(AccountStatus::from_me(me, tokens.email.clone()))
    }

    pub async fn status(&self, force: bool) -> AccountStatus {
        let mut status = self.plan_status(force).await;
        status.accounts_only = self.is_accounts_only();
        status.plan_access = crate::plan::Access::of_status(&status);
        status
    }

    async fn plan_status(&self, force: bool) -> AccountStatus {
        if !self.available() {
            return AccountStatus::default();
        }
        // Also serialise reads with forced refreshes: a normal focus read must
        // not return the old cached tier while a refresh is discovering failure.
        let _guard = self.status_lock.lock().await;
        if !force {
            if let Some(cached) = self.cached_status() {
                return cached;
            }
        }
        let generation = self.generation();
        let result = self.fetch_me().await;
        let mut tokens = self.tokens();
        if tokens.generation != generation {
            return AccountStatus { available: true, ..AccountStatus::default() };
        }
        match result {
            Ok(me) => {
                self.plans.remember(&me.tier);
                AccountStatus::from_me(&me, tokens.email.clone())
            }
            Err(AccountError::Failed(e)) => {
                log::warn!("account status: {e}");
                // Never let a follow-up cached read disguise an unsuccessful
                // refresh as a verified paid plan. Keep the login token.
                tokens.me = None;
                tokens.me_fetched_at = None;
                // The server could not answer. Only a paid plan it confirmed in
                // the last OFFLINE_GRACE_SECS keeps the app open.
                let saved = saved_plan(self.plans.load().as_ref(), now());
                AccountStatus {
                    available: true,
                    signed_in: true,
                    email: tokens.email.clone(),
                    plan_checked: if saved.is_some() { PlanChecked::Saved } else { PlanChecked::NotChecked },
                    tier: saved,
                    ..AccountStatus::default()
                }
            }
            Err(_) => {
                tokens.me = None;
                tokens.me_fetched_at = None;
                AccountStatus { available: true, ..AccountStatus::default() }
            }
        }
    }

    async fn run_browser_flow(
        &self,
        cfg: &CognitoConfig,
        provider: Option<&str>,
        ports: &[u16],
        open: &Browser,
    ) -> Result<TokenSet, FlowError> {
        let (listener, port) = bind_first_free(ports).await.ok_or_else(|| FlowError::Other(SIGN_IN_PORTS_BUSY.to_string()))?;
        let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
        let state = CsrfToken::new_random().secret().clone();
        let url = authorize_url(cfg, port, &state, challenge.as_str(), provider);
        open(&url).map_err(|e| {
            log::warn!("could not open the browser for the sign-in: {e}");
            FlowError::Other(SIGN_IN_BROWSER_FAILED.to_string())
        })?;
        let code = wait_for_code(listener, &state).await?;
        let redirect = redirect_uri(port);
        self.token_request(&[
            ("grant_type", "authorization_code"),
            ("client_id", cfg.client_id.as_str()),
            ("code", code.as_str()),
            ("redirect_uri", redirect.as_str()),
            ("code_verifier", verifier.secret().as_str()),
        ])
        .await
        .map_err(|e| FlowError::Other(format!("Token exchange failed: {e}")))
    }

    /// `provider` is `Some("Google")` to go straight to Google, `None` for the
    /// hosted page (which offers both email and Google).
    pub async fn sign_in(&self, provider: Option<&str>) -> Result<AccountStatus, AccountError> {
        self.sign_in_with(provider, &LOOPBACK_PORTS, &|url| open::that(url).map_err(|e| e.to_string())).await
    }

    async fn sign_in_with(&self, provider: Option<&str>, ports: &[u16], open: &Browser) -> Result<AccountStatus, AccountError> {
        let cfg = self.config()?.clone();
        let generation = self.begin_auth_transition();
        // A sign-in still waiting can no longer finish (the generation just
        // moved on): end it, so it lets go of its port now.
        self.cancel_sign_in();
        let cancelled = self.wait_for_cancel();
        let flow = async {
            let mut result = self.run_browser_flow(&cfg, provider, ports, open).await;
            if let Err(FlowError::Denied(description)) = &result {
                if is_linked_account_retry(description) {
                    log::info!("Google identity was just linked to an existing account; retrying sign-in once");
                    result = self.run_browser_flow(&cfg, provider, ports, open).await;
                }
            }
            result
        };
        // A cancel drops the flow where it stands, and its listener with it:
        // the port is free at once, and a code that arrived is not kept.
        let result = tokio::select! {
            result = flow => result,
            Ok(()) = cancelled => {
                self.finish_auth_transition(generation);
                return Err(AccountError::Failed(SIGN_IN_CANCELLED.to_string()));
            }
        };
        let set = match result {
            Ok(set) => set,
            Err(error) => { self.finish_auth_transition(generation); return Err(error.into()); }
        };
        if let Err(error) = self.complete_sign_in(generation, &set) {
            self.finish_auth_transition(generation);
            return Err(error);
        }
        Ok(self.status(true).await)
    }

    pub async fn sign_out(&self) -> Result<(), AccountError> {
        let cfg = self.config()?.clone();
        // End the local session before waiting for the best-effort revoke.
        let (refresh, generation) = self.forget_generation(None)?;
        if let Some(refresh) = refresh {
            let revoke = crate::util::http_client()
                .post(format!("{}/oauth2/revoke", cfg.domain))
                .form(&[("token", refresh.as_str()), ("client_id", cfg.client_id.as_str())])
                .send()
                .await;
            if let Err(e) = revoke { log::warn!("refresh token revoke failed: {e}"); }
        }
        // A newer sign-in must not have its browser cookie cleared by this
        // older sign-out completing late.
        let _ = self.with_current_generation(generation, || {
            if let Err(e) = open::that(logout_url(&cfg)) {
                log::warn!("could not open the logout page: {e}");
            }
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> CognitoConfig {
        CognitoConfig {
            domain: "https://jarvis-automation-sandbox.auth.ap-southeast-1.amazoncognito.com".into(),
            client_id: "client123".into(),
            api_base: "https://api.example.com".into(),
        }
    }

    #[test]
    fn config_needs_all_three_values_and_normalises_them() {
        assert_eq!(CognitoConfig::from_parts(None, Some("c".into()), Some("a".into())), None);
        assert_eq!(CognitoConfig::from_parts(Some("d".into()), None, Some("a".into())), None);
        assert_eq!(CognitoConfig::from_parts(Some("d".into()), Some("c".into()), None), None);
        let c = CognitoConfig::from_parts(
            Some("jarvis.auth.ap-southeast-1.amazoncognito.com/".into()),
            Some(" client ".into()),
            Some("https://api.example.com/".into()),
        )
        .unwrap();
        assert_eq!(c.domain, "https://jarvis.auth.ap-southeast-1.amazoncognito.com");
        assert_eq!(c.client_id, "client");
        assert_eq!(c.api_base, "https://api.example.com");
    }

    #[test]
    fn a_release_billing_build_ignores_launch_time_overrides() {
        let billing = [Some("jarvis.auth.example.com"), Some("client"), Some("https://api.example.com")];
        assert!(!overrides_allowed(false, billing), "release + billing: only the compiled values count");
        assert!(overrides_allowed(true, billing), "debug builds, including the native QA app, keep the override");
        assert!(overrides_allowed(false, [None, None, None]), "a free build has no paywall to protect");
        assert!(overrides_allowed(false, [Some("d"), Some("  "), Some("https://api.example.com")]), "a blank compiled value is not a billing build");
    }

    #[test]
    fn pkce_matches_the_rfc_7636_appendix_b_vector() {
        assert_eq!(
            pkce_challenge_for("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn authorize_url_carries_every_required_parameter() {
        let url = authorize_url(&cfg(), 47822, "st4te", "ch4llenge", None);
        assert!(url.starts_with(
            "https://jarvis-automation-sandbox.auth.ap-southeast-1.amazoncognito.com/oauth2/authorize?"
        ));
        for part in [
            "response_type=code",
            "client_id=client123",
            "redirect_uri=http%3A%2F%2F127.0.0.1%3A47822%2Fcallback",
            "scope=openid%20email%20profile",
            "state=st4te",
            "code_challenge=ch4llenge",
            "code_challenge_method=S256",
        ] {
            assert!(url.contains(part), "missing {part} in {url}");
        }
        assert!(!url.contains("identity_provider"));
    }

    #[test]
    fn google_sign_in_skips_the_hosted_page() {
        let url = authorize_url(&cfg(), 47821, "s", "c", Some("Google"));
        assert!(url.ends_with("&identity_provider=Google"));
    }

    #[test]
    fn logout_url_returns_to_the_website() {
        assert_eq!(
            logout_url(&cfg()),
            "https://jarvis-automation-sandbox.auth.ap-southeast-1.amazoncognito.com/logout?client_id=client123&logout_uri=https%3A%2F%2Fjarvis-automation.com%2F"
        );
    }

    fn req(path: &str) -> String {
        format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
    }

    #[test]
    fn callback_with_matching_state_yields_the_code() {
        assert_eq!(
            parse_callback(&req("/callback?code=abc-123&state=s1"), "s1"),
            Callback::Code("abc-123".into())
        );
    }

    #[test]
    fn callback_with_a_different_state_is_rejected() {
        assert_eq!(
            parse_callback(&req("/callback?code=abc&state=other"), "s1"),
            Callback::StateMismatch
        );
        assert_eq!(parse_callback(&req("/callback?code=abc"), "s1"), Callback::StateMismatch);
    }

    #[test]
    fn cognito_errors_surface_their_decoded_description() {
        let got = parse_callback(
            &req("/callback?error_description=Already+found+an+entry+for+username+Google_1%2B2&state=s1&error=invalid_request"),
            "s1",
        );
        assert_eq!(got, Callback::Denied("Already found an entry for username Google_1+2".into()));
        assert_eq!(
            parse_callback(&req("/callback?error=access_denied&state=s1"), "s1"),
            Callback::Denied("access_denied".into())
        );
    }

    #[test]
    fn probes_and_other_paths_are_ignored() {
        assert_eq!(parse_callback(&req("/favicon.ico"), "s1"), Callback::Ignore);
        assert_eq!(parse_callback(&req("/callback"), "s1"), Callback::Ignore);
        assert_eq!(parse_callback(&req("/other?code=abc&state=s1"), "s1"), Callback::Ignore);
        assert_eq!(parse_callback("", "s1"), Callback::Ignore);
    }

    #[test]
    fn only_the_linking_message_triggers_a_retry() {
        assert!(is_linked_account_retry("Already found an entry for username Google_123"));
        assert!(!is_linked_account_retry("access_denied"));
    }

    #[test]
    fn token_responses_are_parsed_and_errors_classified() {
        let ok = parse_token_response(
            200,
            r#"{"access_token":"a","id_token":"i","refresh_token":"r","expires_in":3600,"token_type":"Bearer"}"#,
        )
        .unwrap();
        assert_eq!(ok.access_token, "a");
        assert_eq!(ok.id_token.as_deref(), Some("i"));
        assert_eq!(ok.refresh_token.as_deref(), Some("r"));
        assert_eq!(ok.expires_in, 3600);

        let refreshed = parse_token_response(200, r#"{"access_token":"a2","id_token":"i2","expires_in":3600}"#).unwrap();
        assert_eq!(refreshed.refresh_token, None);

        assert_eq!(parse_token_response(400, r#"{"error":"invalid_grant"}"#), Err(TokenError::InvalidGrant));
        assert_eq!(
            parse_token_response(400, r#"{"error":"invalid_client"}"#),
            Err(TokenError::Rejected("invalid_client".into()))
        );
        assert_eq!(parse_token_response(502, "<html>"), Err(TokenError::Rejected("HTTP 502".into())));
        assert!(matches!(parse_token_response(200, "{}"), Err(TokenError::Malformed(_))));
    }

    #[test]
    fn refresh_happens_inside_the_last_minute() {
        assert!(!needs_refresh(1_000, 1_000 - 61));
        assert!(!needs_refresh(1_000, 1_000 - 60));
        assert!(needs_refresh(1_000, 1_000 - 59));
        assert!(needs_refresh(1_000, 1_000));
        assert!(needs_refresh(1_000, 2_000));
    }

    #[test]
    fn id_token_claims_are_read_from_the_payload() {
        use base64::Engine;
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(r#"{"sub":"abc-sub","email":"a@b.com","email_verified":true}"#);
        let token = format!("eyJhbGciOiJSUzI1NiJ9.{payload}.sig");
        let claims = id_token_claims(&token).unwrap();
        assert_eq!(claims.sub, "abc-sub");
        assert_eq!(claims.email.as_deref(), Some("a@b.com"));
        assert_eq!(id_token_claims("not-a-jwt"), None);
    }

    /// The cfg(test) keychain is one process-global map; every test that
    /// writes this module's (service, account) entry holds this guard.
    static KEYCHAIN_GUARD: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Status tests that sign in write the refresh token to the
    /// process-global test keychain: hold the guard.
    fn plan_guard() -> std::sync::MutexGuard<'static, ()> {
        KEYCHAIN_GUARD.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A session whose account API is a closed port: `/me` cannot be reached.
    async fn offline_session(db: &std::sync::Arc<crate::db::Database>) -> CognitoSession {
        let closed_port = {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            listener.local_addr().unwrap().port()
        };
        let session = CognitoSession::new(Some(CognitoConfig { domain: "https://auth.example.com".into(), client_id: "test".into(), api_base: format!("http://127.0.0.1:{closed_port}") }))
            .with_plan_store(std::sync::Arc::clone(db));
        session.store(&TokenSet { access_token: "live".into(), id_token: None, refresh_token: None, expires_in: 3600 });
        session
    }

    fn saved_row(db: &crate::db::Database) -> Option<PlanConfirmation> {
        let raw: String = db.conn.lock().unwrap().query_row("SELECT value FROM user_preferences WHERE key = ?1", [PLAN_PREFERENCE], |r| r.get(0)).ok()?;
        serde_json::from_str(&raw).ok()
    }

    fn write_row(db: &crate::db::Database, confirmation: &PlanConfirmation) {
        db.conn.lock().unwrap().execute(
            "INSERT INTO user_preferences (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2",
            rusqlite::params![PLAN_PREFERENCE, serde_json::to_string(confirmation).unwrap()],
        ).unwrap();
    }

    #[test]
    fn a_saved_plan_vouches_only_for_a_paid_tier_confirmed_in_the_last_72_hours() {
        assert_eq!(OFFLINE_GRACE_SECS, 72 * 60 * 60);
        let at = |tier: &str, confirmed_at: i64| PlanConfirmation { tier: tier.into(), confirmed_at };
        let now = 1_800_000_000;
        assert_eq!(saved_plan(Some(&at("pro", now)), now).as_deref(), Some("pro"));
        assert_eq!(saved_plan(Some(&at("team", now - OFFLINE_GRACE_SECS)), now).as_deref(), Some("team"));
        assert_eq!(saved_plan(Some(&at("pro", now - OFFLINE_GRACE_SECS - 1)), now), None, "older than 72 hours");
        assert_eq!(saved_plan(Some(&at("pro", now + 60)), now).as_deref(), Some("pro"), "a minute of clock skew is allowed");
        assert_eq!(saved_plan(Some(&at("pro", now + CLOCK_SKEW_SECS)), now).as_deref(), Some("pro"));
        assert_eq!(saved_plan(Some(&at("pro", now + CLOCK_SKEW_SECS + 1)), now), None, "dated further in the future: the clock moved back");
        assert_eq!(saved_plan(Some(&at("free", now)), now), None);
        assert_eq!(saved_plan(None, now), None);
    }

    /// The offline grace: a paying user whose Mac cannot reach `/me` keeps
    /// Pro for 72 hours after the server last said so, and not after.
    #[tokio::test]
    async fn an_unreachable_server_keeps_pro_on_a_recent_saved_plan_only() {
        let db = std::sync::Arc::new(crate::db::test_database());
        let session = offline_session(&db).await;

        let status = session.status(true).await;
        assert_eq!((status.tier.clone(), status.plan_checked, status.plan_access), (None, PlanChecked::NotChecked, crate::plan::Access::Free));
        assert_eq!(session.known_access(), crate::plan::Access::Free);

        // Confirmed 71 hours ago: still Pro, read from the database.
        write_row(&db, &PlanConfirmation { tier: "pro".into(), confirmed_at: now() - 71 * 60 * 60 });
        let status = session.status(true).await;
        assert_eq!(status.tier.as_deref(), Some("pro"));
        assert_eq!(status.plan_checked, PlanChecked::Saved);
        assert_eq!(status.plan_access, crate::plan::Access::Pro);
        assert_eq!(session.known_access(), crate::plan::Access::Pro);
        assert_eq!(crate::plan::checked_for(&session).await, crate::plan::Access::Pro);

        // A failed read never deletes the confirmation it relies on.
        assert!(saved_row(&db).is_some());

        // Past the grace: Free, with the saved row left as it was.
        write_row(&db, &PlanConfirmation { tier: "pro".into(), confirmed_at: now() - OFFLINE_GRACE_SECS - 1 });
        let status = session.status(true).await;
        assert_eq!((status.tier, status.plan_access), (None, crate::plan::Access::Free));
        assert_eq!(session.known_access(), crate::plan::Access::Free);
    }

    /// The confirmation is in the database, so it survives a restart (a new
    /// session over the same file), and never in the Keychain.
    #[tokio::test]
    async fn the_servers_answer_carries_plan_details_and_replaces_the_saved_plan() {
        let _guard = plan_guard();
        let db = std::sync::Arc::new(crate::db::test_database());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(fake_server(listener, vec![
            (200, "OK", r#"{"sub":"test","tier":"pro","subscriptionStatus":"active","periodEndsAt":"2027-01-04T00:00:00.000Z","cancelAtPeriodEnd":false,"trialDays":0}"#.into()),
            (200, "OK", r#"{"sub":"test","tier":"free","trialDays":0}"#.into()),
        ]));
        let config = CognitoConfig { domain: "https://auth.example.com".into(), client_id: "test".into(), api_base: format!("http://127.0.0.1:{port}") };
        let session = CognitoSession::new(Some(config)).with_plan_store(std::sync::Arc::clone(&db));
        session.store(&TokenSet { access_token: "live".into(), id_token: None, refresh_token: None, expires_in: 3600 });
        let _ = KeychainStore::delete(KEYCHAIN_SERVICE, PLAN_KEYCHAIN_ACCOUNT);

        let paid = session.status(true).await;
        assert_eq!(paid.plan_checked, PlanChecked::Live);
        assert_eq!(paid.subscription_status.as_deref(), Some("active"));
        assert_eq!(paid.period_ends_at.as_deref(), Some("2027-01-04T00:00:00.000Z"));
        assert_eq!(paid.plan_access, crate::plan::Access::Pro);
        let saved = saved_row(&db).unwrap();
        assert_eq!(saved.tier, "pro");
        assert!((now() - saved.confirmed_at).abs() < 5);
        assert!(KeychainStore::get(KEYCHAIN_SERVICE, PLAN_KEYCHAIN_ACCOUNT).is_err(), "the Keychain holds no plan");

        // A restart: a new session over the same database, before any /me.
        let restarted = CognitoSession::new(Some(cfg())).with_plan_store(std::sync::Arc::clone(&db));
        assert_eq!(restarted.known_access(), crate::plan::Access::Pro);

        assert_eq!(session.status(true).await.tier.as_deref(), Some("free"));
        assert!(saved_row(&db).is_none(), "the server's free answer wins over the saved plan");
        assert_eq!(session.known_access(), crate::plan::Access::Free);
        assert_eq!(restarted.known_access(), crate::plan::Access::Free);
        server.await.unwrap();
    }

    #[test]
    fn signing_in_or_out_drops_the_saved_plan() {
        let _guard = plan_guard();
        let db = std::sync::Arc::new(crate::db::test_database());
        let session = CognitoSession::new(Some(cfg())).with_plan_store(std::sync::Arc::clone(&db));
        session.plans.remember("pro");
        assert!(saved_row(&db).is_some());
        let generation = session.begin_auth_transition();
        session.complete_sign_in(generation, &TokenSet { access_token: "a".into(), id_token: None, refresh_token: Some("r".into()), expires_in: 3600 }).unwrap();
        assert!(saved_row(&db).is_none(), "a new sign-in must not inherit another account's plan");
        session.plans.remember("pro");
        session.forget_local();
        assert!(saved_row(&db).is_none(), "sign-out removes the saved plan");
        assert_eq!(session.known_access(), crate::plan::Access::Free);
    }

    /// The Keychain copy older builds kept is removed once per database, at
    /// launch; a free answer from `/me` never touches the Keychain.
    #[test]
    fn the_legacy_keychain_copy_is_removed_once() {
        let _guard = plan_guard();
        let db = std::sync::Arc::new(crate::db::test_database());
        KeychainStore::put(KEYCHAIN_SERVICE, PLAN_KEYCHAIN_ACCOUNT, "old").unwrap();
        let session = CognitoSession::new(Some(cfg())).with_plan_store(std::sync::Arc::clone(&db));
        assert!(KeychainStore::get(KEYCHAIN_SERVICE, PLAN_KEYCHAIN_ACCOUNT).is_err(), "removed at launch");

        KeychainStore::put(KEYCHAIN_SERVICE, PLAN_KEYCHAIN_ACCOUNT, "again").unwrap();
        session.plans.remember("free");
        session.forget_local();
        let _relaunch = CognitoSession::new(Some(cfg())).with_plan_store(std::sync::Arc::clone(&db));
        assert!(KeychainStore::get(KEYCHAIN_SERVICE, PLAN_KEYCHAIN_ACCOUNT).is_ok(), "not touched again");
        let _ = KeychainStore::delete(KEYCHAIN_SERVICE, PLAN_KEYCHAIN_ACCOUNT);
    }

    #[test]
    fn plan_checked_serialises_to_the_names_the_app_matches() {
        assert_eq!(serde_json::to_value(PlanChecked::Live).unwrap(), "live");
        assert_eq!(serde_json::to_value(PlanChecked::Saved).unwrap(), "saved");
        assert_eq!(serde_json::to_value(PlanChecked::default()).unwrap(), "none");
    }

    #[tokio::test]
    async fn the_first_free_port_is_used() {
        let held = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let busy = held.local_addr().unwrap().port();
        let free = {
            let probe = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            probe.local_addr().unwrap().port()
        };
        let (_listener, port) = bind_first_free(&[busy, free]).await.expect("one port is free");
        assert_eq!(port, free);
        assert!(bind_first_free(&[busy]).await.is_none());
    }

    #[tokio::test]
    async fn an_unconfigured_build_reports_accounts_unavailable() {
        let session = CognitoSession::new(None);
        assert!(!session.available());
        assert_eq!(session.status(false).await, AccountStatus::default());
        assert_eq!(session.access_token().await, Err(AccountError::NotConfigured));
    }

    #[tokio::test]
    async fn no_refresh_token_means_signed_out_without_a_network_call() {
        let _guard = KEYCHAIN_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let _ = KeychainStore::delete(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
        let session = CognitoSession::new(Some(cfg()));
        assert_eq!(session.access_token().await, Err(AccountError::NotSignedIn));
        let status = session.status(false).await;
        assert!(status.available);
        assert!(!status.signed_in);
    }

    /// Only a Keychain with no such item means nobody is signed in. A read
    /// that failed for another reason (a locked Keychain, a refused read)
    /// is a failure to report: the account is still there, and nobody is
    /// told to sign in again.
    #[test]
    fn a_keychain_read_that_failed_is_not_a_sign_out() {
        let missing = KeychainStore::get("com.jarvis.test.account.never-saved", KEYCHAIN_ACCOUNT).unwrap_err();
        assert_eq!(refresh_token_unread(missing), AccountError::NotSignedIn);
        for failed in ["keychain get: User interaction is not allowed.", "keychain get: The user name or passphrase you entered is not correct.", "utf8: invalid utf-8 sequence of 1 bytes from index 0"] {
            assert_eq!(refresh_token_unread(failed.to_string()), AccountError::Failed(failed.to_string()), "{failed}");
        }
    }

    #[tokio::test]
    async fn a_live_access_token_is_served_from_memory() {
        let session = CognitoSession::new(Some(cfg()));
        session.store(&TokenSet {
            access_token: "live".into(),
            id_token: None,
            refresh_token: None,
            expires_in: 3600,
        });
        assert_eq!(session.access_token().await.as_deref(), Ok("live"));
    }

    #[test]
    fn forgetting_clears_memory_and_the_keychain() {
        let _guard = KEYCHAIN_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        KeychainStore::put(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, "r").unwrap();
        let session = CognitoSession::new(Some(cfg()));
        session.store(&TokenSet { access_token: "a".into(), id_token: None, refresh_token: None, expires_in: 3600 });
        session.forget_local();
        assert!(session.live_access_token().is_none());
        assert!(KeychainStore::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).is_err());
    }

    #[test]
    fn not_signed_in_has_a_stable_message() {
        assert_eq!(AccountError::NotSignedIn.to_string(), NOT_SIGNED_IN);
    }

    /// Sends one raw HTTP/1.1 request line to a loopback listener under test
    /// and reads (and discards) whatever comes back, so the caller knows the
    /// other side has actually read the request before the next one is sent.
    async fn send_and_drain(port: u16, request: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut buf = [0u8; 512];
        let read = stream.read(&mut buf).await.unwrap_or(0);
        String::from_utf8_lossy(&buf[..read]).to_string()
    }

    /// A port nothing is listening on.
    async fn free_port() -> u16 {
        tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port()
    }

    type Waiting = tokio::task::JoinHandle<Result<AccountStatus, AccountError>>;

    /// A sign-in waiting on `port`, with a browser that only hands the page
    /// it was asked to open to the test.
    fn start_sign_in(session: &std::sync::Arc<CognitoSession>, port: u16) -> (Waiting, tokio::sync::mpsc::UnboundedReceiver<String>) {
        let (opened, pages) = tokio::sync::mpsc::unbounded_channel();
        let session = std::sync::Arc::clone(session);
        let waiting = tokio::spawn(async move {
            session
                .sign_in_with(None, &[port], &move |url| {
                    let _ = opened.send(url.to_string());
                    Ok(())
                })
                .await
        });
        (waiting, pages)
    }

    /// The port can be bound again, within moments of the cancel and not at
    /// the five-minute deadline. Not asserted on the first try: a child
    /// process another test is starting holds a copy of every open socket
    /// for the few milliseconds between its fork and its exec.
    async fn freed(port: u16) {
        let since = std::time::Instant::now();
        while tokio::net::TcpListener::bind(("127.0.0.1", port)).await.is_err() {
            assert!(since.elapsed() < std::time::Duration::from_secs(1), "port {port} is still held a second after the cancel");
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
    }

    fn state_of(page: &str) -> String {
        page.split_once("&state=").unwrap().1.split('&').next().unwrap().to_string()
    }

    async fn ended(waiting: Waiting) -> Result<AccountStatus, AccountError> {
        tokio::time::timeout(std::time::Duration::from_secs(2), waiting).await.expect("the sign-in ends at once").unwrap()
    }

    /// Closing the browser tab tells JARVIS nothing, so an abandoned sign-in
    /// held its port for five minutes, and three of them left none. A
    /// cancel ends the wait at once with the usual sentinel and frees the
    /// port. Whoever was signed in still is, and nothing was stored.
    #[tokio::test]
    async fn cancelling_a_waiting_sign_in_ends_it_and_frees_its_port() {
        let _guard = plan_guard();
        let closed = free_port().await;
        let session = std::sync::Arc::new(CognitoSession::new(Some(CognitoConfig { domain: format!("http://127.0.0.1:{closed}"), client_id: "client123".into(), api_base: format!("http://127.0.0.1:{closed}") })));
        let generation = session.begin_auth_transition();
        session.complete_sign_in(generation, &TokenSet { access_token: "kept-access".into(), id_token: None, refresh_token: Some("kept-refresh".into()), expires_in: 3600 }).unwrap();

        let port = free_port().await;
        let (waiting, mut pages) = start_sign_in(&session, port);
        let page = pages.recv().await.expect("the browser was opened");
        assert!(page.contains(&format!("redirect_uri=http%3A%2F%2F127.0.0.1%3A{port}%2Fcallback")), "{page}");
        assert!(tokio::net::TcpListener::bind(("127.0.0.1", port)).await.is_err(), "the port is held while waiting");

        assert!(session.cancel_sign_in());
        assert_eq!(ended(waiting).await, Err(AccountError::Failed(SIGN_IN_CANCELLED.to_string())));
        freed(port).await;
        assert_eq!(KeychainStore::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).as_deref(), Ok("kept-refresh"));
        assert_eq!(session.access_token().await, Ok("kept-access".to_string()));
        assert!(!session.cancel_sign_in(), "nothing is left waiting");
        let _ = KeychainStore::delete(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
    }

    /// A sign-in started while an older one still waits (its tab was closed,
    /// and nobody pressed cancel) ends the older one: it could no longer
    /// finish, and it would have held its port to the deadline. The new one
    /// goes on to complete.
    #[tokio::test]
    async fn a_new_sign_in_ends_an_older_one_that_still_waits() {
        let _guard = plan_guard();
        let _ = KeychainStore::delete(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
        let token_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let token_port = token_listener.local_addr().unwrap().port();
        let server = tokio::spawn(fake_server(token_listener, vec![(200, "OK", r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":3600}"#.to_string())]));
        let closed = free_port().await;
        let session = std::sync::Arc::new(CognitoSession::new(Some(CognitoConfig { domain: format!("http://127.0.0.1:{token_port}"), client_id: "client123".into(), api_base: format!("http://127.0.0.1:{closed}") })));

        let older_port = free_port().await;
        let (older, mut older_pages) = start_sign_in(&session, older_port);
        older_pages.recv().await.expect("the older sign-in is waiting");

        let port = free_port().await;
        let (newer, mut pages) = start_sign_in(&session, port);
        let state = state_of(&pages.recv().await.expect("the newer sign-in is waiting"));
        assert_eq!(ended(older).await, Err(AccountError::Failed(SIGN_IN_CANCELLED.to_string())));
        freed(older_port).await;
        assert!(!newer.is_finished(), "the newer one was not ended with it");

        send_and_drain(port, &req(&format!("/callback?code=good-code&state={state}"))).await;
        assert!(ended(newer).await.expect("signed in").signed_in);
        assert_eq!(KeychainStore::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).as_deref(), Ok("new-refresh"));
        server.await.unwrap();
        let _ = KeychainStore::delete(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
    }

    #[test]
    fn a_cancel_with_no_sign_in_waiting_does_nothing() {
        assert!(!CognitoSession::new(Some(cfg())).cancel_sign_in());
        assert!(!CognitoSession::new(None).cancel_sign_in());
    }

    /// After a cancel the next sign-in works, on the port just freed. The
    /// browser tab of the cancelled attempt finishing late is refused: its
    /// state is not the new attempt's, so its code is never exchanged.
    #[tokio::test]
    async fn a_sign_in_after_a_cancel_works_and_refuses_the_cancelled_ones_callback() {
        let _guard = plan_guard();
        let _ = KeychainStore::delete(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
        let token_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let token_port = token_listener.local_addr().unwrap().port();
        // One token request is answered: a second one would be the stale code's.
        let server = tokio::spawn(fake_server(token_listener, vec![(200, "OK", r#"{"access_token":"new-access","refresh_token":"new-refresh","expires_in":3600}"#.to_string())]));
        let closed = free_port().await;
        let session = std::sync::Arc::new(CognitoSession::new(Some(CognitoConfig { domain: format!("http://127.0.0.1:{token_port}"), client_id: "client123".into(), api_base: format!("http://127.0.0.1:{closed}") })));

        let port = free_port().await;
        let (cancelled, mut pages) = start_sign_in(&session, port);
        let stale = state_of(&pages.recv().await.unwrap());
        assert!(session.cancel_sign_in());
        assert_eq!(ended(cancelled).await, Err(AccountError::Failed(SIGN_IN_CANCELLED.to_string())));
        freed(port).await;

        let (waiting, mut pages) = start_sign_in(&session, port);
        let state = state_of(&pages.recv().await.expect("the port was free for the next sign-in"));
        assert_ne!(state, stale);
        let answer = send_and_drain(port, &req(&format!("/callback?code=stale-code&state={stale}"))).await;
        assert!(answer.starts_with("HTTP/1.1 400 "), "{answer}");
        assert!(!waiting.is_finished(), "still waiting for its own callback");

        send_and_drain(port, &req(&format!("/callback?code=good-code&state={state}"))).await;
        let status = ended(waiting).await.expect("signed in");
        assert!(status.signed_in);
        assert_eq!(KeychainStore::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).as_deref(), Ok("new-refresh"));
        assert!(!session.cancel_sign_in(), "a finished sign-in is not waiting");
        server.await.unwrap();
        let _ = KeychainStore::delete(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
    }

    /// Each end of a sign-in the user did not cancel has its own code, which
    /// the frontend words in the interface language. Before, running out of
    /// time read as a cancel, so nothing was shown, and the other two were
    /// English sentences.
    #[tokio::test]
    async fn a_sign_in_that_could_not_finish_says_why_by_code() {
        assert_eq!(AccountError::from(FlowError::TimedOut), AccountError::Failed("sign_in_timed_out".into()));

        let session = CognitoSession::new(Some(cfg()));
        let held = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let busy = held.local_addr().unwrap().port();
        assert_eq!(session.sign_in_with(None, &[busy], &|_| panic!("no port, so no browser")).await, Err(AccountError::Failed("sign_in_ports_busy".into())));
        assert_eq!(session.sign_in_with(None, &[free_port().await], &|_| Err("no browser".into())).await, Err(AccountError::Failed("sign_in_browser_failed".into())));
    }

    #[tokio::test]
    async fn wait_for_code_skips_a_probe_and_a_mismatched_state_then_returns_the_code() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(wait_for_code(listener, "s1"));

        send_and_drain(port, &req("/favicon.ico")).await;
        send_and_drain(port, &req("/callback?code=abc&state=other")).await;
        send_and_drain(port, &req("/callback?code=abc-123&state=s1")).await;

        match handle.await.unwrap() {
            Ok(code) => assert_eq!(code, "abc-123"),
            Err(FlowError::Denied(_)) => panic!("expected a code, got Denied"),
            Err(FlowError::TimedOut) => panic!("expected a code, got TimedOut"),
            Err(FlowError::Other(_)) => panic!("expected a code, got Other"),
        }
    }

    #[tokio::test]
    async fn wait_for_code_returns_denied_for_a_matching_state_error() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(wait_for_code(listener, "s1"));

        send_and_drain(port, &req("/callback?error=access_denied&state=s1")).await;

        match handle.await.unwrap() {
            Err(FlowError::Denied(description)) => assert_eq!(description, "access_denied"),
            Ok(_) => panic!("expected Denied, got a code"),
            Err(FlowError::TimedOut) => panic!("expected Denied, got TimedOut"),
            Err(FlowError::Other(_)) => panic!("expected Denied, got Other"),
        }
    }

    /// A network failure while refreshing must be reported, not treated as a
    /// sign-out. Constructed directly rather than through `from_parts` (which
    /// forces `https://`) so the domain can point at a closed loopback port.
    #[tokio::test]
    async fn a_refresh_network_failure_is_reported_and_never_signs_out() {
        let _guard = KEYCHAIN_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let closed_port = {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            listener.local_addr().unwrap().port()
            // `listener` drops here, so the port is bound to nothing by the
            // time `access_token` connects to it.
        };
        let cfg = CognitoConfig {
            domain: format!("http://127.0.0.1:{closed_port}"),
            client_id: "client123".into(),
            api_base: "https://api.example.com".into(),
        };
        KeychainStore::put(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, "refresh-token-value").unwrap();
        let session = CognitoSession::new(Some(cfg));

        let result = session.access_token().await;

        assert!(matches!(result, Err(AccountError::Failed(_))), "got {result:?}");
        assert_eq!(
            KeychainStore::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).unwrap(),
            "refresh-token-value"
        );
    }

    /// Minimal fake HTTP server for these tests: accepts one connection per
    /// entry in `responses`, in order, ignores the request content beyond
    /// reading it off the socket, and writes back the paired canned
    /// HTTP/1.1 response. The tests that use it know the exact request
    /// sequence `CognitoSession` will make, so responses are matched
    /// positionally rather than by path.
    async fn fake_server(listener: tokio::net::TcpListener, responses: Vec<(u16, &'static str, String)>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for (status, reason, body) in responses {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 8192];
            let _ = stream.read(&mut buf).await;
            let response = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes()).await;
        }
    }

    fn token_json() -> String {
        r#"{"access_token":"fresh-token","expires_in":3600}"#.to_string()
    }

    #[tokio::test]
    async fn an_invalid_grant_signs_the_user_out() {
        let _guard = KEYCHAIN_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(fake_server(
            listener,
            vec![(400, "Bad Request", r#"{"error":"invalid_grant"}"#.to_string())],
        ));
        let cfg = CognitoConfig {
            domain: format!("http://127.0.0.1:{port}"),
            client_id: "client123".into(),
            api_base: "https://api.example.com".into(),
        };
        KeychainStore::put(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, "refresh-token-value").unwrap();
        let session = CognitoSession::new(Some(cfg));

        let result = session.access_token().await;

        assert_eq!(result, Err(AccountError::NotSignedIn));
        assert!(KeychainStore::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).is_err());
        server.await.unwrap();
    }

    /// JARVIS AI's server refused a token: the one in memory is dropped and
    /// a newer one fetched with the refresh token. Nobody is signed out for
    /// it, however many times the server refuses.
    #[tokio::test]
    async fn a_renewed_access_token_is_a_new_one_and_signs_nobody_out() {
        let _guard = KEYCHAIN_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        // Two refreshes are answered, and no third: the six requests
        // refused together below must share the first.
        let server = tokio::spawn(fake_server(listener, vec![(200, "OK", token_json()), (200, "OK", token_json())]));
        let cfg = CognitoConfig { domain: format!("http://127.0.0.1:{port}"), client_id: "client123".into(), api_base: "https://api.example.com".into() };
        KeychainStore::put(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, "refresh-token-value").unwrap();
        let session = CognitoSession::new(Some(cfg));
        session.store(&TokenSet { access_token: "refused-token".into(), id_token: None, refresh_token: None, expires_in: 3600 });
        assert_eq!(session.access_token().await.as_deref(), Ok("refused-token"), "served from memory");

        let renewed = futures_util::future::join_all((0..6).map(|_| session.renewed_access_token("refused-token"))).await;
        assert!(renewed.iter().all(|token| token.as_deref() == Ok("fresh-token")), "{renewed:?}");
        assert_eq!(session.renewed_access_token("refused-token").await.as_deref(), Ok("fresh-token"), "an old refusal renews nothing");
        // The newer token refused in its turn is renewed again.
        assert_eq!(session.renewed_access_token("fresh-token").await.as_deref(), Ok("fresh-token"));
        assert!(KeychainStore::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).is_ok(), "still signed in");
        server.await.unwrap();
        session.forget_local();

        assert_eq!(session.renewed_access_token("fresh-token").await, Err(AccountError::NotSignedIn), "signed out: nothing to renew");
        assert_eq!(CognitoSession::new(None).renewed_access_token("any").await, Err(AccountError::NotConfigured));
    }

    /// `/me` with the account's JARVIS AI credit: read as the server sent
    /// it. A shape this build does not know is no credit, and the plan
    /// still loads; a server without the service sends none.
    #[tokio::test]
    async fn the_servers_answer_carries_the_jarvis_ai_credit() {
        let _guard = plan_guard();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(fake_server(listener, vec![
            (200, "OK", r#"{"sub":"test","tier":"free","trialDays":0,"jarvisAi":{"entitled":true,"source":"grant","state":"grant_trial","periodKey":"gauto-trial","periodEndsAt":"2027-01-01T09:30:00.000Z","usedMicros":250000,"includedMicros":1000000,"capMicros":1000000,"hardStop":true,"paused":false,"accessRequestedAt":null}}"#.into()),
            // A trial that ended.
            (200, "OK", r#"{"sub":"test","tier":"free","trialDays":0,"jarvisAi":{"entitled":false,"source":null,"state":"none","periodKey":null,"periodEndsAt":null,"usedMicros":0,"includedMicros":0,"capMicros":0,"hardStop":true,"paused":false,"accessRequestedAt":null}}"#.into()),
            (200, "OK", r#"{"sub":"test","tier":"free","trialDays":0,"jarvisAi":{"usedMicros":"a lot"}}"#.into()),
            (200, "OK", r#"{"sub":"test","tier":"free","trialDays":0,"jarvisAi":null}"#.into()),
            (200, "OK", r#"{"sub":"test","tier":"free","trialDays":0}"#.into()),
        ]));
        let session = CognitoSession::new(Some(CognitoConfig { domain: "https://auth.example.com".into(), client_id: "test".into(), api_base: format!("http://127.0.0.1:{port}") }));
        session.store(&TokenSet { access_token: "live".into(), id_token: None, refresh_token: None, expires_in: 3600 });

        let status = session.status(true).await;
        let ends = "2027-01-01T09:30:00.000Z";
        assert_eq!(status.jarvis_ai, Some(JarvisAiCredit { entitled: true, state: "grant_trial".into(), used_micros: 250_000, cap_micros: 1_000_000, paused: false, period_ends_at: Some(ends.into()), ..JarvisAiCredit::default() }));
        assert_eq!(serde_json::to_value(&status).unwrap()["jarvis_ai"], serde_json::json!({"entitled": true, "state": "grant_trial", "used_micros": 250_000, "cap_micros": 1_000_000, "paused": false, "period_ends_at": ends}));
        assert_eq!(session.status(true).await.jarvis_ai, Some(JarvisAiCredit { state: "none".into(), ..JarvisAiCredit::default() }), "a trial that ended");
        for shape in ["one this build does not know", "null", "none sent"] {
            let status = session.status(true).await;
            assert_eq!((status.tier.as_deref(), status.jarvis_ai.clone()), (Some("free"), None), "{shape}");
        }
        server.await.unwrap();
    }

    /// `/me` from a server with top-up credit: the six new fields are read
    /// as sent (HK$ amounts stay the server's strings) beside the old ones,
    /// which keep their meaning, and reach the frontend under the server's
    /// own names.
    #[tokio::test]
    // The guard serialises the process-wide keychain stand-in across tests;
    // this test's runtime has one thread, so holding it over an await
    // cannot deadlock (as in aws::model_list).
    #[allow(clippy::await_holding_lock)]
    async fn the_servers_answer_carries_top_up_credit() {
        let _guard = plan_guard();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let body = serde_json::json!({"sub": "test", "tier": "free", "trialDays": 0, "jarvisAi": {
            "entitled": true, "source": "grant", "state": "complimentary", "periodKey": "m2026-12", "periodEndsAt": "2026-12-31T16:00:00.000Z",
            "usedMicros": 20_000_000, "includedMicros": 20_000_000, "capMicros": 20_000_000, "hardStop": true, "paused": false, "accessRequestedAt": null,
            "balance": {"usd_micros": 8_102_564, "hkd": "63.20"},
            "allowance": {"included_usd_micros": 20_000_000, "used_usd_micros": 20_000_000, "resets_at": "2026-12-31T16:00:00.000Z", "hkd_rate": "7.8000", "included_hkd": "156.00", "used_hkd": "156.00", "remaining_hkd": "0.00"},
            "lots": [
                {"id": "cs_test_a", "hkd_paid": "50.00", "remaining_usd_micros": 1_692_308, "remaining_hkd": "13.20", "purchased_at": "2026-11-01T04:00:00.000Z", "expires_at": "2027-11-01T04:00:00.000Z", "status": "active"},
                {"id": "cs_test_b", "hkd_paid": "50.00", "remaining_usd_micros": 6_410_256, "remaining_hkd": "50.00", "purchased_at": "2026-12-01T04:00:00.000Z", "expires_at": "2027-12-01T04:00:00.000Z", "status": "active"},
            ],
            "debt_usd_micros": 0, "debt_hkd": "0.00",
            "usage_by_feature": {"chat": {"requests": 12, "billed_usd_micros": 13_080, "billed_hkd": "0.10"}, "mail_analysis": {"requests": 0, "billed_usd_micros": 0, "billed_hkd": "0.00"}, "mail_sort": {"requests": 240, "billed_usd_micros": 9_600, "billed_hkd": "0.07"}, "voice": {"requests": 1, "billed_usd_micros": 1_090, "billed_hkd": "0.01"}},
            "notices": [{"kind": "refund", "at": "2026-12-02T04:00:00.000Z", "lot_id": "cs_test_a", "hkd": "20.00", "taken_hkd": "5.00", "debt_usd_micros": 0, "debt_hkd": "0.00"}],
        }});
        let server = tokio::spawn(fake_server(listener, vec![(200, "OK", body.to_string())]));
        let session = CognitoSession::new(Some(CognitoConfig { domain: "https://auth.example.com".into(), client_id: "test".into(), api_base: format!("http://127.0.0.1:{port}") }));
        session.store(&TokenSet { access_token: "live".into(), id_token: None, refresh_token: None, expires_in: 3600 });

        let status = session.status(true).await;
        let credit = status.jarvis_ai.clone().expect("the credit is read");
        assert_eq!((credit.entitled, credit.state.as_str(), credit.used_micros, credit.cap_micros, credit.paused), (true, "complimentary", 20_000_000, 20_000_000, false));
        assert_eq!(credit.balance, Some(CreditBalance { usd_micros: 8_102_564, hkd: Some("63.20".into()) }));
        assert_eq!(credit.allowance, Some(CreditAllowance { included_usd_micros: 20_000_000, used_usd_micros: 20_000_000, resets_at: Some("2026-12-31T16:00:00.000Z".into()), hkd_rate: Some("7.8000".into()), included_hkd: Some("156.00".into()), used_hkd: Some("156.00".into()), remaining_hkd: Some("0.00".into()) }));
        assert_eq!(credit.lots.iter().map(|lot| (lot.id.as_str(), lot.remaining_hkd.as_deref(), lot.status.as_str())).collect::<Vec<_>>(), [("cs_test_a", Some("13.20"), "active"), ("cs_test_b", Some("50.00"), "active")], "in the server's order");
        assert_eq!((credit.debt_usd_micros, credit.debt_hkd.as_deref()), (Some(0), Some("0.00")));
        assert_eq!(credit.usage_by_feature.get("mail_sort"), Some(&FeatureUsage { requests: 240, billed_usd_micros: 9_600, billed_hkd: Some("0.07".into()) }));
        assert_eq!(credit.notices, vec![CreditNotice { kind: "refund".into(), at: Some("2026-12-02T04:00:00.000Z".into()), lot_id: Some("cs_test_a".into()), hkd: Some("20.00".into()), taken_hkd: Some("5.00".into()), debt_usd_micros: Some(0), debt_hkd: Some("0.00".into()) }]);
        // The frontend gets the new fields under the server's names, the old ones as before.
        let sent = serde_json::to_value(&status).unwrap()["jarvis_ai"].clone();
        for field in ["balance", "allowance", "lots", "debt_usd_micros", "debt_hkd", "usage_by_feature", "notices"] {
            assert_eq!(sent[field], body["jarvisAi"][field], "{field}");
        }
        assert_eq!((sent["used_micros"].clone(), sent["cap_micros"].clone(), sent["state"].clone()), (serde_json::json!(20_000_000), serde_json::json!(20_000_000), serde_json::json!("complimentary")));
        server.await.unwrap();
    }

    /// A new field that is missing or malformed is left out by itself: the
    /// plan loads, the old credit fields are read, and nothing unknown is
    /// shown as zero. A list keeps its readable items; a notice of a kind
    /// this build does not know is kept, to be shown as a general line.
    #[tokio::test]
    // The guard serialises the process-wide keychain stand-in across tests;
    // this test's runtime has one thread, so holding it over an await
    // cannot deadlock (as in aws::model_list).
    #[allow(clippy::await_holding_lock)]
    async fn a_malformed_top_up_field_never_breaks_me_or_hides_the_plan() {
        let _guard = plan_guard();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let old = r#""entitled":true,"source":"topup","state":"topup","periodKey":"m2026-12","periodEndsAt":"2026-12-31T16:00:00.000Z","usedMicros":0,"includedMicros":0,"capMicros":0,"hardStop":true,"paused":false,"accessRequestedAt":null"#;
        let me = |new_fields: &str| format!(r#"{{"sub":"test","tier":"pro","trialDays":0,"jarvisAi":{{{old},{new_fields}}}}}"#);
        let server = tokio::spawn(fake_server(listener, vec![
            // Every new field of the wrong type.
            (200, "OK", me(r#""balance":"63.20","allowance":7,"lots":{"id":"cs_test_a"},"debt_usd_micros":"none","usage_by_feature":[1,2],"notices":"refund""#)),
            // Objects with a wrong or missing member; lists with unreadable items among readable ones.
            (200, "OK", me(r#""balance":{"usd_micros":"8102564","hkd":"63.20"},"allowance":{"included_usd_micros":1},"lots":[{"id":"cs_test_a"},7,{"id":"cs_test_b","hkd_paid":"50.00","remaining_usd_micros":6410256,"remaining_hkd":"50.00","purchased_at":"2026-12-01T04:00:00.000Z","expires_at":"2027-12-01T04:00:00.000Z","status":"on_hold"}],"debt_usd_micros":1.5,"usage_by_feature":{"chat":{"requests":3,"billed_usd_micros":3270},"voice":"some","video":{"requests":1,"billed_usd_micros":5}},"notices":[{"kind":"chargeback_review","at":"2026-12-02T04:00:00.000Z","hkd":20},"refund",{"at":"2026-12-01T04:00:00.000Z"},{"kind":"expiry","hkd":"13.20"}]"#)),
        ]));
        let session = CognitoSession::new(Some(CognitoConfig { domain: "https://auth.example.com".into(), client_id: "test".into(), api_base: format!("http://127.0.0.1:{port}") }));
        session.store(&TokenSet { access_token: "live".into(), id_token: None, refresh_token: None, expires_in: 3600 });
        let read_as_before = JarvisAiCredit { entitled: true, state: "topup".into(), period_ends_at: Some("2026-12-31T16:00:00.000Z".into()), ..JarvisAiCredit::default() };

        let status = session.status(true).await;
        assert_eq!(status.tier.as_deref(), Some("pro"), "the plan loads");
        assert_eq!(status.jarvis_ai, Some(read_as_before.clone()), "wrong types: each new field is left out, the old ones are read");
        assert_eq!(serde_json::to_value(&status).unwrap()["jarvis_ai"].as_object().unwrap().len(), 6, "and nothing more reaches the frontend than before top-ups");

        let status = session.status(true).await;
        assert_eq!(status.tier.as_deref(), Some("pro"));
        let credit = status.jarvis_ai.expect("the credit is read");
        assert_eq!((credit.balance.clone(), credit.allowance.clone(), credit.debt_usd_micros), (None, None, None), "an amount that is not a whole number is not guessed");
        assert_eq!(credit.lots.iter().map(|lot| (lot.id.as_str(), lot.status.as_str())).collect::<Vec<_>>(), [("cs_test_b", "on_hold")], "the readable lot, with a status this build does not know kept as sent");
        assert_eq!(credit.usage_by_feature.keys().map(String::as_str).collect::<Vec<_>>(), ["chat", "video"], "readable features, a new one included");
        assert_eq!(credit.notices, vec![
            // A kind this build does not know, its amount of the wrong type: kept, the amount left out.
            CreditNotice { kind: "chargeback_review".into(), at: Some("2026-12-02T04:00:00.000Z".into()), ..CreditNotice::default() },
            // No kind at all: kept as a notice of no known kind.
            CreditNotice { at: Some("2026-12-01T04:00:00.000Z".into()), ..CreditNotice::default() },
            CreditNotice { kind: "expiry".into(), hkd: Some("13.20".into()), ..CreditNotice::default() },
        ], "only what is not an object is dropped");
        assert_eq!(JarvisAiCredit { balance: None, allowance: None, lots: Vec::new(), debt_usd_micros: None, usage_by_feature: Default::default(), notices: Vec::new(), ..credit }, read_as_before);
        server.await.unwrap();
    }

    /// When the account asked for free test credit reaches the frontend as
    /// the server wrote it; null, a missing member or a wrong type is none,
    /// and costs nothing else.
    #[test]
    fn the_time_of_an_access_request_is_read_alone() {
        let read = |requested: serde_json::Value| -> JarvisAiCredit {
            serde_json::from_value(serde_json::json!({ "entitled": false, "state": "none", "usedMicros": 0, "capMicros": 0, "paused": false, "accessRequestedAt": requested })).unwrap()
        };
        let asked = read(serde_json::json!("2026-12-03T04:00:00.000Z"));
        assert_eq!(asked.access_requested_at.as_deref(), Some("2026-12-03T04:00:00.000Z"));
        assert_eq!(serde_json::to_value(&asked).unwrap()["access_requested_at"], "2026-12-03T04:00:00.000Z");
        for none in [serde_json::json!(null), serde_json::json!(7), serde_json::json!({ "at": "x" })] {
            let credit = read(none.clone());
            assert_eq!((credit.access_requested_at.clone(), credit.state.as_str()), (None, "none"), "{none}");
            assert!(serde_json::to_value(&credit).unwrap().get("access_requested_at").is_none(), "{none}: not sent on as null");
        }
    }

    /// The balance's, the allowance's and each purchase's HK$ strings are
    /// read alone too: one that is not a string costs only itself, and the
    /// micro-US$ figure beside it, which the paywall reads, is kept.
    #[test]
    fn a_malformed_hk_dollar_string_never_costs_the_balance_or_a_purchase() {
        let lot = |paid: serde_json::Value, left: serde_json::Value| serde_json::json!({"id": "cs_test_a", "hkd_paid": paid, "remaining_usd_micros": 1_692_308, "remaining_hkd": left, "purchased_at": "2026-11-01T04:00:00.000Z", "expires_at": "2027-11-01T04:00:00.000Z", "status": "active"});
        for bad in [serde_json::json!(63.2), serde_json::json!(null), serde_json::json!(["63.20"]), serde_json::json!({"hkd": "63.20"}), serde_json::json!(true)] {
            let credit: JarvisAiCredit = serde_json::from_value(serde_json::json!({
                "entitled": true, "state": "topup", "usedMicros": 0, "capMicros": 0, "paused": false,
                "balance": {"usd_micros": 8_102_564, "hkd": bad},
                "allowance": {"included_usd_micros": 0, "used_usd_micros": 0, "resets_at": null, "hkd_rate": bad},
                "lots": [lot(bad.clone(), bad.clone()), lot(serde_json::json!("50.00"), bad.clone())],
            })).unwrap();
            assert_eq!(credit.balance, Some(CreditBalance { usd_micros: 8_102_564, hkd: None }), "{bad}: the balance's micro-US$ figure is kept");
            assert_eq!(credit.allowance.as_ref().map(|allowance| (allowance.included_usd_micros, allowance.hkd_rate.clone())), Some((0, None)), "{bad}");
            assert_eq!(credit.lots.iter().map(|lot| (lot.hkd_paid.as_deref(), lot.remaining_usd_micros, lot.remaining_hkd.as_deref())).collect::<Vec<_>>(), [(None, 1_692_308, None), (Some("50.00"), 1_692_308, None)], "{bad}: both purchases are kept");
            // Nothing is sent on as null: the frontend sees the member missing, as from a server before it.
            let sent = serde_json::to_value(&credit).unwrap();
            assert_eq!(sent["balance"], serde_json::json!({"usd_micros": 8_102_564}), "{bad}");
            assert!(sent["allowance"].get("hkd_rate").is_none() && sent["lots"][0].get("hkd_paid").is_none() && sent["lots"][0].get("remaining_hkd").is_none(), "{bad}");
        }
    }

    /// The HK$ amounts beside the micro-US$ ones are each read alone too. A
    /// server from before them sends none, and then nothing more reaches
    /// the frontend than before; one of the wrong type is left out, and the
    /// figure it stood beside is still read.
    #[tokio::test]
    // The guard serialises the process-wide keychain stand-in across tests;
    // this test's runtime has one thread, so holding it over an await
    // cannot deadlock (as in aws::model_list).
    #[allow(clippy::await_holding_lock)]
    async fn an_hk_dollar_amount_that_is_missing_or_malformed_costs_only_itself() {
        let _guard = plan_guard();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let old = r#""entitled":false,"source":"grant","state":"debt","periodKey":"m2026-12","periodEndsAt":"2026-12-31T16:00:00.000Z","usedMicros":15800000,"includedMicros":20000000,"capMicros":20000000,"hardStop":true,"paused":false,"accessRequestedAt":null"#;
        let me = |new_fields: &str| format!(r#"{{"sub":"test","tier":"pro","trialDays":0,"jarvisAi":{{{old},{new_fields}}}}}"#);
        let before = r#""allowance":{"included_usd_micros":20000000,"used_usd_micros":15800000,"resets_at":"2026-12-31T16:00:00.000Z","hkd_rate":"7.8000"},"debt_usd_micros":1282051,"usage_by_feature":{"chat":{"requests":3,"billed_usd_micros":3270}}"#;
        let server = tokio::spawn(fake_server(listener, vec![
            (200, "OK", me(before)),
            (200, "OK", me(r#""allowance":{"included_usd_micros":20000000,"used_usd_micros":15800000,"resets_at":"2026-12-31T16:00:00.000Z","hkd_rate":"7.8000","included_hkd":156,"used_hkd":"123.24","remaining_hkd":null},"debt_usd_micros":1282051,"debt_hkd":10.01,"usage_by_feature":{"chat":{"requests":3,"billed_usd_micros":3270,"billed_hkd":["0.03"]},"voice":{"requests":1,"billed_usd_micros":1090,"billed_hkd":"0.01"}}"#)),
        ]));
        let session = CognitoSession::new(Some(CognitoConfig { domain: "https://auth.example.com".into(), client_id: "test".into(), api_base: format!("http://127.0.0.1:{port}") }));
        session.store(&TokenSet { access_token: "live".into(), id_token: None, refresh_token: None, expires_in: 3600 });

        let status = session.status(true).await;
        let credit = status.jarvis_ai.clone().expect("the credit is read");
        let allowance = credit.allowance.clone().expect("the allowance is read");
        assert_eq!((allowance.included_hkd, allowance.used_hkd, allowance.remaining_hkd, credit.debt_hkd.clone()), (None, None, None, None));
        assert_eq!(credit.usage_by_feature["chat"], FeatureUsage { requests: 3, billed_usd_micros: 3_270, billed_hkd: None });
        let sent = serde_json::to_value(&status).unwrap()["jarvis_ai"].clone();
        assert_eq!(sent["allowance"], serde_json::json!({"included_usd_micros": 20_000_000, "used_usd_micros": 15_800_000, "resets_at": "2026-12-31T16:00:00.000Z", "hkd_rate": "7.8000"}), "no HK$ member is sent on as null");
        assert_eq!(sent["usage_by_feature"]["chat"], serde_json::json!({"requests": 3, "billed_usd_micros": 3_270}));
        assert!(sent.get("debt_hkd").is_none());

        let status = session.status(true).await;
        assert_eq!(status.tier.as_deref(), Some("pro"), "the plan loads");
        let credit = status.jarvis_ai.expect("the credit is read");
        let allowance = credit.allowance.expect("the allowance is read, whatever its HK$ members are");
        assert_eq!((allowance.included_usd_micros, allowance.used_usd_micros), (20_000_000, 15_800_000));
        assert_eq!((allowance.included_hkd, allowance.used_hkd.as_deref(), allowance.remaining_hkd), (None, Some("123.24"), None));
        assert_eq!((credit.debt_usd_micros, credit.debt_hkd), (Some(1_282_051), None), "an amount that is not a string is not shown");
        assert_eq!(credit.usage_by_feature["chat"], FeatureUsage { requests: 3, billed_usd_micros: 3_270, billed_hkd: None });
        assert_eq!(credit.usage_by_feature["voice"], FeatureUsage { requests: 1, billed_usd_micros: 1_090, billed_hkd: Some("0.01".into()) });
        server.await.unwrap();
    }

    /// Accounts without the paywall: only a build made with exactly "1",
    /// and only where accounts exist at all. Every other build reports
    /// false, so its gate behaves as before.
    #[tokio::test]
    async fn accounts_only_is_reported_only_by_a_build_made_for_it() {
        assert!(accounts_only_from(Some("1".into())) && accounts_only_from(Some(" 1 ".into())));
        for other in [None, Some(""), Some("0"), Some("true"), Some("yes"), Some("11")] {
            assert!(!accounts_only_from(other.map(str::to_string)), "{other:?}");
        }
        assert!(!CognitoSession::new(Some(cfg())).status(false).await.accounts_only, "the billing build: paywall as before");
        assert!(!CognitoSession::new(Some(cfg())).is_accounts_only());
        let _guard = KEYCHAIN_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let tester = CognitoSession::new(Some(cfg())).accounts_only(true);
        tester.forget_local();
        let status = tester.status(false).await;
        assert!(status.available && !status.signed_in && status.accounts_only);
        let free = CognitoSession::new(None).accounts_only(true);
        assert!(!free.is_accounts_only() && !free.status(false).await.accounts_only, "no accounts, nothing to open");
    }

    /// `/me` tells the server which build asks and how many mailboxes are
    /// connected on this Mac; the server keeps both beside the account
    /// (infra/lambda/me/body.ts). A version of the shape it accepts and a
    /// number, never an address. A session with no database to count in
    /// sends no count.
    #[tokio::test]
    async fn me_carries_the_app_version_and_the_number_of_connected_mailboxes() {
        use crate::ai::wire_tests::{serve, Reply};
        let me = || Reply::json(200, serde_json::json!({ "sub": "test", "tier": "free" }));
        let server = serve(vec![me(), me()]).await;
        let db = std::sync::Arc::new(crate::db::test_database());
        for (id, email, connected) in [("primary", "one@example.com", true), ("work", "two@example.com", true), ("old", "three@example.com", false)] {
            crate::mail::store::upsert_account(&db, id, email, connected).unwrap();
        }
        let config = || CognitoConfig { domain: "https://auth.example.com".into(), client_id: "test".into(), api_base: server.base.clone() };
        let live = TokenSet { access_token: "live".into(), id_token: None, refresh_token: None, expires_in: 3600 };
        let counting = {
            let _guard = plan_guard();
            CognitoSession::new(Some(config())).with_plan_store(std::sync::Arc::clone(&db))
        };
        counting.store(&live);
        counting.fetch_me().await.unwrap();
        let bare = CognitoSession::new(Some(config()));
        bare.store(&live);
        bare.fetch_me().await.unwrap();

        let seen = server.seen();
        assert_eq!(seen.iter().map(|request| (request.method.as_str(), request.path.as_str())).collect::<Vec<_>>(), [("GET", "/me"), ("GET", "/me")]);
        let version = env!("CARGO_PKG_VERSION");
        let core = version.split(['-', '+']).next().unwrap();
        assert!(core.split('.').count() == 3 && core.split('.').all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit())), "{version}: digits.digits.digits, as the server accepts");
        assert_eq!(seen[0].header("x-jarvis-app-version"), Some(version));
        assert_eq!(seen[0].header("x-jarvis-mailbox-count"), Some("2"), "the two connected, not the one disconnected");
        assert_eq!(seen[1].header("x-jarvis-app-version"), Some(version));
        assert_eq!(seen[1].header("x-jarvis-mailbox-count"), None, "nothing to count in: nothing is sent");
    }

    #[tokio::test]
    async fn two_consecutive_401s_from_me_sign_the_user_out() {
        let _guard = KEYCHAIN_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(fake_server(
            listener,
            vec![
                (200, "OK", token_json()),
                (401, "Unauthorized", "{}".to_string()),
                (200, "OK", token_json()),
                (401, "Unauthorized", "{}".to_string()),
            ],
        ));
        let cfg = CognitoConfig {
            domain: format!("http://127.0.0.1:{port}"),
            client_id: "client123".into(),
            api_base: format!("http://127.0.0.1:{port}"),
        };
        KeychainStore::put(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, "refresh-token-value").unwrap();
        let session = CognitoSession::new(Some(cfg));

        let result = session.fetch_me().await;

        assert_eq!(result, Err(AccountError::NotSignedIn));
        assert!(KeychainStore::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).is_err());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_500_from_me_keeps_signed_in_true_with_an_unknown_tier() {
        let _guard = plan_guard();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(fake_server(
            listener,
            vec![(500, "Internal Server Error", "{}".to_string())],
        ));
        let cfg = CognitoConfig {
            domain: "https://auth.example.com".into(),
            client_id: "client123".into(),
            api_base: format!("http://127.0.0.1:{port}"),
        };
        let session = CognitoSession::new(Some(cfg));
        session.store(&TokenSet {
            access_token: "live".into(),
            id_token: None,
            refresh_token: None,
            expires_in: 3600,
        });

        let status = session.status(true).await;

        assert!(status.signed_in);
        assert_eq!(status.tier, None);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn an_expired_plan_cache_is_refreshed_without_a_forced_read() {
        let _guard = plan_guard();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(fake_server(listener, vec![(200, "OK", r#"{"sub":"test","tier":"free"}"#.into())]));
        let session = CognitoSession::new(Some(CognitoConfig { domain: "https://auth.example.com".into(), client_id: "test".into(), api_base: format!("http://127.0.0.1:{port}") }));
        session.store(&TokenSet { access_token: "live".into(), id_token: None, refresh_token: None, expires_in: 3600 });
        {
            let mut tokens = session.tokens();
            tokens.me = Some(Me { sub: "test".into(), email: None, tier: "pro".into(), subscription_status: None, ..Me::default() });
            tokens.me_fetched_at = Some(std::time::Instant::now() - std::time::Duration::from_secs(61));
        }
        assert_eq!(session.status(false).await.tier.as_deref(), Some("free"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_failed_refresh_cannot_resurface_a_previously_cached_paid_plan() {
        let _guard = plan_guard();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(fake_server(listener, vec![(500, "Error", "{}".into()), (500, "Error", "{}".into())]));
        let session = CognitoSession::new(Some(CognitoConfig { domain: "https://auth.example.com".into(), client_id: "test".into(), api_base: format!("http://127.0.0.1:{port}") }));
        session.store(&TokenSet { access_token: "live".into(), id_token: None, refresh_token: None, expires_in: 3600 });
        {
            let mut tokens = session.tokens();
            tokens.me = Some(Me { sub: "test".into(), email: None, tier: "pro".into(), subscription_status: None, ..Me::default() });
            tokens.me_fetched_at = Some(std::time::Instant::now());
        }
        assert_eq!(session.status(true).await.tier, None);
        assert_eq!(session.status(false).await.tier, None);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_restarted_session_restores_the_server_plan_from_its_refresh_token() {
        let _guard = plan_guard();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(fake_server(listener, vec![(200, "OK", token_json()), (200, "OK", r#"{"sub":"test","tier":"pro","email":"test@example.com"}"#.into())]));
        KeychainStore::put(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, "saved-refresh").unwrap();
        let session = CognitoSession::new(Some(CognitoConfig { domain: format!("http://127.0.0.1:{port}"), client_id: "test".into(), api_base: format!("http://127.0.0.1:{port}") }));
        let status = session.status(false).await;
        assert!(status.signed_in);
        assert_eq!(status.tier.as_deref(), Some("pro"));
        assert_eq!(status.email.as_deref(), Some("test@example.com"));
        server.await.unwrap();
        // No second network request is needed during the normal-focus TTL.
        assert_eq!(session.status(false).await, status);
        assert_eq!(KeychainStore::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).unwrap(), "saved-refresh");
    }

    #[test]
    fn a_late_sign_in_cannot_restore_tokens_after_logout_or_replace_a_newer_account() {
        let _guard = KEYCHAIN_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let session = CognitoSession::new(Some(cfg()));
        let old = session.begin_auth_transition();
        session.forget_local();
        let current = session.begin_auth_transition();
        let newer = TokenSet { access_token: "new-user".into(), id_token: None, refresh_token: Some("new-refresh".into()), expires_in: 3600 };
        session.complete_sign_in(current, &newer).unwrap();
        let stale = TokenSet { access_token: "old-user".into(), id_token: None, refresh_token: Some("old-refresh".into()), expires_in: 3600 };
        assert_eq!(session.complete_sign_in(old, &stale), Err(AccountError::NotSignedIn));
        assert_eq!(session.live_access_token().as_deref(), Some("new-user"));
        assert_eq!(KeychainStore::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).unwrap(), "new-refresh");
    }

    #[tokio::test]
    async fn a_deferred_authorized_response_is_rejected_after_session_change() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (arrived, request_arrived) = tokio::sync::oneshot::channel();
        let (release, released) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buffer = [0; 4096];
            let _ = stream.read(&mut buffer).await.unwrap();
            arrived.send(()).unwrap();
            released.await.unwrap();
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").await.unwrap();
        });
        let session = std::sync::Arc::new(CognitoSession::new(Some(cfg())));
        session.store(&TokenSet { access_token: "old-user".into(), id_token: None, refresh_token: None, expires_in: 3600 });
        let pending_session = session.clone();
        let pending = tokio::spawn(async move { pending_session.send_authed(|token| crate::util::http_client().post(format!("http://{address}/checkout")).bearer_auth(token)).await });
        request_arrived.await.unwrap();
        session.begin_auth_transition();
        release.send(()).unwrap();
        assert!(matches!(pending.await.unwrap(), Err(AccountError::NotSignedIn)));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_deferred_token_refresh_cannot_return_an_old_accounts_token() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let _guard = KEYCHAIN_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (arrived, request_arrived) = tokio::sync::oneshot::channel();
        let (release, released) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buffer = [0; 4096];
            let _ = stream.read(&mut buffer).await.unwrap();
            arrived.send(()).unwrap();
            released.await.unwrap();
            let body = token_json();
            stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        });
        KeychainStore::put(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, "old-refresh").unwrap();
        let session = std::sync::Arc::new(CognitoSession::new(Some(CognitoConfig { domain: format!("http://{address}"), ..cfg() })));
        let pending_session = session.clone();
        let pending = tokio::spawn(async move { pending_session.access_token().await });
        request_arrived.await.unwrap();
        let newer = session.begin_auth_transition();
        session.complete_sign_in(newer, &TokenSet { access_token: "new-account".into(), id_token: None, refresh_token: Some("new-refresh".into()), expires_in: 3600 }).unwrap();
        release.send(()).unwrap();
        assert_eq!(pending.await.unwrap(), Err(AccountError::NotSignedIn));
        assert_eq!(session.live_access_token().as_deref(), Some("new-account"));
        assert_eq!(KeychainStore::get(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).unwrap(), "new-refresh");
        server.await.unwrap();
    }

    /// Exercises the generation guard directly (no network, no browser): the
    /// same check `access_token`, `sign_in` and `fetch_me` each do after
    /// their `.await` before writing a token or `me` back into `Tokens`.
    #[test]
    fn a_write_guarded_by_a_stale_generation_is_not_applied() {
        let _guard = KEYCHAIN_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let session = CognitoSession::new(Some(cfg()));
        let generation = session.generation();

        session.forget_local();
        assert_ne!(session.generation(), generation);

        // What the guarded call sites do: capture the generation before the
        // await, then only apply the write if it is still current.
        if session.generation() == generation {
            session.store(&TokenSet {
                access_token: "late".into(),
                id_token: None,
                refresh_token: None,
                expires_in: 3600,
            });
        }
        assert!(session.live_access_token().is_none());
    }
}
