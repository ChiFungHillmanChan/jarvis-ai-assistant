use std::sync::Arc;

use serde::Serialize;
use tauri::State;

use crate::auth::cognito::CognitoSession;
use crate::payments::{create_checkout_session, Tier};
use crate::payments::credit::{create_topup_session, history_page, request_ai_access, usage_page, AccessRequest, HistoryPage, UsagePage};
use crate::payments::stripe::{create_portal_session, validate_payment_url, PaymentLocale};

#[derive(Debug, Serialize)]
pub struct CheckoutPayload {
    pub url: String,
    pub session_id: String,
    pub already_subscribed: bool,
    pub browser_opened: bool,
    pub session_generation: u64,
}

#[derive(Debug, Serialize)]
pub struct PaymentPage {
    pub url: String,
    pub browser_opened: bool,
    pub session_generation: u64,
}

fn open_payment_page(url: String, session: &CognitoSession, generation: u64, opener: impl FnOnce(&str) -> Result<(), String>) -> Result<PaymentPage, String> {
    validate_payment_url(&url).map_err(|e| e.to_string())?;
    session.with_current_generation(generation, || {
        let browser_opened = opener(&url).is_ok();
        PaymentPage { url, browser_opened, session_generation: generation }
    }).map_err(|e| e.to_string())
}

fn open_browser(url: &str) -> Result<(), String> {
    open::that(url).map_err(|e| e.to_string())
}

/// A build with accounts but no paywall sells nothing and has no
/// subscription to manage: neither payment page is opened from it.
fn refused_without_a_paywall(session: &CognitoSession, code: &str) -> Result<(), String> {
    if session.is_accounts_only() {
        return Err(code.to_string());
    }
    Ok(())
}

/// Requires a signed-in JARVIS account: the checkout endpoint binds the Stripe
/// customer to the Cognito user in the access token. Returns `not_signed_in`
/// when there is no session, which the UI answers by starting sign-in.
/// `code` is an optional promotion code; a code Stripe does not recognise returns `invalid_code`.
#[tauri::command]
pub async fn payments_start_checkout(
    tier: String,
    locale: Option<PaymentLocale>,
    code: Option<String>,
    session: State<'_, Arc<CognitoSession>>,
) -> Result<CheckoutPayload, String> {
    refused_without_a_paywall(&session, "checkout_unavailable")?;
    let parsed_tier = match tier.as_str() {
        "pro" => Tier::Pro,
        "team" => Tier::Team,
        other => return Err(format!("invalid tier: {}", other)),
    };

    // A blank code is a normal checkout; the server trims and limits it again.
    let code = code.map(|c| c.trim().to_string()).filter(|c| !c.is_empty());
    let generation = session.generation();
    let resp = create_checkout_session(parsed_tier, locale.unwrap_or_default(), code, session.inner(), generation)
        .await
        .map_err(|e| e.to_string())?;

    let page = open_payment_page(resp.url, session.inner(), generation, open_browser)?;
    Ok(CheckoutPayload {
        url: page.url,
        session_id: resp.session_id,
        already_subscribed: resp.already_subscribed,
        browser_opened: page.browser_opened,
        session_generation: generation,
    })
}

#[tauri::command]
pub async fn payments_open_portal(locale: Option<PaymentLocale>, session: State<'_, Arc<CognitoSession>>) -> Result<PaymentPage, String> {
    refused_without_a_paywall(&session, "portal_unavailable")?;
    let generation = session.generation();
    let response = create_portal_session(locale.unwrap_or_default(), session.inner(), generation).await.map_err(|e| e.to_string())?;
    open_payment_page(response.url, session.inner(), generation, open_browser)
}

/// Top-up credit is for JARVIS AI: it is sold, and its usage and history
/// shown, by every build that offers JARVIS AI (with or without the
/// paywall), since an account with a top-up balance may use the service
/// without a subscription. A free build has no accounts and asks no server.
fn refused_without_jarvis_ai(session: &CognitoSession, code: &str) -> Result<(), String> {
    if !session.available() || !crate::ai::jarvis_proxy::offered() {
        return Err(code.to_string());
    }
    Ok(())
}

/// Opens Stripe Checkout for one top-up of `pack` HK$ in the browser, under
/// the checks the subscription checkout has: only a Stripe page, and only
/// for the session that asked. Nothing is credited here; the server credits
/// a paid top-up and the app reads the account again.
async fn start_topup(pack: u32, locale: PaymentLocale, session: &CognitoSession, opener: impl FnOnce(&str) -> Result<(), String>) -> Result<PaymentPage, String> {
    refused_without_jarvis_ai(session, "topup_unavailable")?;
    let generation = session.generation();
    let response = create_topup_session(pack, locale, session, generation).await.map_err(|e| e.to_string())?;
    open_payment_page(response.checkout_url, session, generation, opener)
}

#[tauri::command]
pub async fn payments_start_topup(pack: u32, locale: Option<PaymentLocale>, session: State<'_, Arc<CognitoSession>>) -> Result<PaymentPage, String> {
    start_topup(pack, locale.unwrap_or_default(), session.inner(), open_browser).await
}

/// One page of the account's JARVIS AI requests, as the server lists them.
#[tauri::command]
pub async fn jarvis_ai_usage(cursor: Option<String>, session: State<'_, Arc<CognitoSession>>) -> Result<UsagePage, String> {
    refused_without_jarvis_ai(&session, "credit_request_failed")?;
    usage_page(cursor, session.inner(), session.generation()).await.map_err(|e| e.to_string())
}

/// One page of the account's credit history (purchases, refunds, expiries).
#[tauri::command]
pub async fn jarvis_ai_billing_history(cursor: Option<String>, session: State<'_, Arc<CognitoSession>>) -> Result<HistoryPage, String> {
    refused_without_jarvis_ai(&session, "credit_request_failed")?;
    history_page(cursor, session.inner(), session.generation()).await.map_err(|e| e.to_string())
}

/// Asks for free JARVIS AI test credit for the signed-in account (POST
/// /me/ai-access-request). Credit is given only when the founder approves;
/// the reply says only that the request is recorded, and when.
#[tauri::command]
pub async fn jarvis_ai_request_access(session: State<'_, Arc<CognitoSession>>) -> Result<AccessRequest, String> {
    refused_without_jarvis_ai(&session, "credit_request_failed")?;
    request_ai_access(session.inner(), session.generation()).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn payments_reopen_url(url: String, session_generation: u64, session: State<'_, Arc<CognitoSession>>) -> Result<PaymentPage, String> {
    session.with_current_generation(session_generation, || ()).map_err(|e| e.to_string())?;
    session.access_token().await.map_err(|e| e.to_string())?;
    open_payment_page(url, session.inner(), session_generation, open_browser)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A build with accounts but no paywall opens neither payment page;
    /// every other build is asked nothing more than before.
    #[test]
    fn a_build_without_a_paywall_opens_no_payment_page() {
        let config = crate::auth::cognito::CognitoConfig { domain: "https://auth.example.test".into(), client_id: "client".into(), api_base: "https://api.example.test".into() };
        let accounts_only = CognitoSession::new(Some(config.clone())).accounts_only(true);
        assert_eq!(refused_without_a_paywall(&CognitoSession::new(Some(config)), "checkout_unavailable"), Ok(()), "a paid build");
        assert_eq!(refused_without_a_paywall(&accounts_only, "checkout_unavailable"), Err("checkout_unavailable".to_string()));
        assert_eq!(refused_without_a_paywall(&accounts_only, "portal_unavailable"), Err("portal_unavailable".to_string()));
        assert_eq!(refused_without_a_paywall(&CognitoSession::new(None), "checkout_unavailable"), Ok(()));
        // Both commands ask, before anything else.
        let code = include_str!("payments.rs");
        let body = |command: &str| code.split_once(&format!("pub async fn {command}(")).unwrap().1.split_once(") -> Result<").unwrap().1.lines().nth(1).unwrap().trim().to_string();
        assert_eq!(body("payments_start_checkout"), r#"refused_without_a_paywall(&session, "checkout_unavailable")?;"#);
        assert_eq!(body("payments_open_portal"), r#"refused_without_a_paywall(&session, "portal_unavailable")?;"#);
    }

    /// A top-up in each kind of build. With JARVIS AI offered, an accounts
    /// build and a billing build both open Stripe's page; a free build and
    /// a build without JARVIS AI ask no server and open nothing.
    #[tokio::test]
    async fn a_top_up_starts_in_every_build_that_offers_jarvis_ai_and_in_no_other() {
        use crate::ai::wire_tests::{serve, Reply};
        let page = || Reply::json(200, serde_json::json!({ "checkoutUrl": "https://checkout.stripe.com/c/pay/cs_test_topup" }));
        let server = serve(vec![page(), page()]).await;
        let never = |_: &str| -> Result<(), String> { panic!("no browser is opened") };

        // No JARVIS AI in this build: a billing build made without its address, an accounts build likewise, and the free build.
        let billing = CognitoSession::signed_in_for_tests(&server.base);
        let accounts = CognitoSession::signed_in_for_tests(&server.base).accounts_only(true);
        for session in [&billing, &accounts, &CognitoSession::new(None)] {
            assert_eq!(start_topup(50, PaymentLocale::English, session, never).await.unwrap_err(), "topup_unavailable");
            assert_eq!(refused_without_jarvis_ai(session, "credit_request_failed"), Err("credit_request_failed".to_string()));
        }
        assert!(server.seen().is_empty(), "and no server is asked");

        let _offered = crate::ai::jarvis_proxy::tests::offer(&server.base);
        // The free build has no account settings, whatever else is so.
        assert_eq!(start_topup(50, PaymentLocale::English, &CognitoSession::new(None), never).await.unwrap_err(), "topup_unavailable");
        assert!(server.seen().is_empty());
        for (session, pack) in [(&accounts, 50), (&billing, 200)] {
            let mut opened = Vec::new();
            let result = start_topup(pack, PaymentLocale::TraditionalChinese, session, |url| { opened.push(url.to_string()); Ok(()) }).await.unwrap();
            assert_eq!(opened, ["https://checkout.stripe.com/c/pay/cs_test_topup"]);
            assert_eq!((result.url.as_str(), result.browser_opened, result.session_generation), ("https://checkout.stripe.com/c/pay/cs_test_topup", true, session.generation()));
            assert_eq!(refused_without_jarvis_ai(session, "credit_request_failed"), Ok(()));
        }
        let sent: Vec<_> = server.seen().iter().map(|request| (request.path.clone(), request.body.clone())).collect();
        assert_eq!(sent, [("/topup".to_string(), serde_json::json!({ "pack": 50, "locale": "zh-HK" })), ("/topup".to_string(), serde_json::json!({ "pack": 200, "locale": "zh-HK" }))]);
        // Each command asks before anything else.
        let code = include_str!("payments.rs");
        let body = |command: &str| code.split_once(&format!("fn {command}(")).unwrap().1.split_once(") -> Result<").unwrap().1.lines().nth(1).unwrap().trim().to_string();
        assert_eq!(body("start_topup"), r#"refused_without_jarvis_ai(session, "topup_unavailable")?;"#);
        assert_eq!(body("jarvis_ai_usage"), r#"refused_without_jarvis_ai(&session, "credit_request_failed")?;"#);
        assert_eq!(body("jarvis_ai_billing_history"), r#"refused_without_jarvis_ai(&session, "credit_request_failed")?;"#);
        assert_eq!(body("jarvis_ai_request_access"), r#"refused_without_jarvis_ai(&session, "credit_request_failed")?;"#);
        assert!(code.contains("    start_topup(pack, locale.unwrap_or_default(), session.inner(), open_browser).await\n}"), "the command is that function and nothing else");
    }

    /// The page a top-up opens is checked like the subscription's: HTTPS,
    /// Stripe's own host, and the session that asked still signed in.
    #[tokio::test]
    async fn a_top_up_opens_only_stripes_page_for_the_session_that_asked() {
        use crate::ai::wire_tests::{serve, Reply};
        let unsafe_pages = ["http://checkout.stripe.com/c/pay/cs_test", "https://checkout.stripe.com.evil.test/pay", "https://evil.test/?checkout.stripe.com", "https://user@checkout.stripe.com/pay", "https://checkout.stripe.com:8443/pay", "file:///tmp/pay", "not a url"];
        let mut replies: Vec<Reply> = unsafe_pages.iter().map(|url| Reply::json(200, serde_json::json!({ "checkoutUrl": url }))).collect();
        replies.push(Reply::json(409, serde_json::json!({ "error": "billing_busy" })));
        replies.push(Reply::json(503, serde_json::json!({ "error": "paused" })));
        replies.push(Reply::json(200, serde_json::json!({ "checkoutUrl": "https://checkout.stripe.com/c/pay/cs_test_topup" })));
        let server = serve(replies).await;
        let _offered = crate::ai::jarvis_proxy::tests::offer(&server.base);
        let session = CognitoSession::signed_in_for_tests(&server.base);
        let never = |_: &str| -> Result<(), String> { panic!("no browser is opened") };

        for url in unsafe_pages {
            assert_eq!(start_topup(50, PaymentLocale::English, &session, never).await.unwrap_err(), "credit_request_failed", "{url}");
        }
        assert_eq!(start_topup(50, PaymentLocale::English, &session, never).await.unwrap_err(), "billing_busy");
        assert_eq!(start_topup(50, PaymentLocale::English, &session, never).await.unwrap_err(), "paused");
        // The browser would not open: the checked page is kept, to be opened again.
        let kept = start_topup(50, PaymentLocale::English, &session, |_| Err("no browser".into())).await.unwrap();
        assert_eq!((kept.url.as_str(), kept.browser_opened), ("https://checkout.stripe.com/c/pay/cs_test_topup", false));
        assert_eq!(server.seen().len(), unsafe_pages.len() + 3);

        // A page fetched for another session is not opened.
        assert_eq!(open_payment_page(kept.url, &session, session.generation().wrapping_add(1), never).unwrap_err(), "not_signed_in");
    }

    #[test]
    fn browser_failure_preserves_a_validated_url_and_reports_not_opened() {
        let session = CognitoSession::new(None);
        let result = open_payment_page("https://checkout.stripe.com/c/pay/test".into(), &session, session.generation(), |_| Err("no browser".into())).unwrap();
        assert!(!result.browser_opened);
        assert_eq!(result.url, "https://checkout.stripe.com/c/pay/test");
    }

    #[test]
    fn unsafe_url_never_reaches_the_browser_opener() {
        let session = CognitoSession::new(None);
        let result = open_payment_page("https://evil.test/".into(), &session, session.generation(), |_| panic!("must not open"));
        assert!(result.is_err());
    }

    #[test]
    fn a_page_from_another_session_never_reaches_the_browser_opener() {
        let session = CognitoSession::new(None);
        let result = open_payment_page("https://billing.stripe.com/p/session/old".into(), &session, session.generation().wrapping_add(1), |_| panic!("stale page must not open"));
        assert_eq!(result.unwrap_err(), "not_signed_in");
    }
}
