//! JARVIS AI credit on the account API (infra/README.md): buying a top-up, and
//! the signed-in account's own request list and credit history. They are on
//! the address `GET /me` is read from. Nothing here adds credit: a paid top-up
//! is credited by the server, and the app reads `GET /me` again afterwards.
//!
//! Every error is one of a few fixed codes the frontend words; nothing a
//! server replied with is passed on as it came. The request list holds times,
//! features, models, token counts and amounts, never content.

use serde::{Deserialize, Serialize};

use crate::auth::cognito::{AccountError, CognitoSession};
use crate::payments::stripe::{validate_payment_url, PaymentLocale};

/// Rows asked for per page of the request list (the server allows 1 to 100).
const USAGE_PAGE_ROWS: u32 = 20;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum CreditError {
    #[error("not_signed_in")]
    NotSignedIn,
    /// Another payment for this account is in progress.
    #[error("billing_busy")]
    Busy,
    /// No credit is sold while the service is paused for everyone.
    #[error("paused")]
    Paused,
    /// The account's JARVIS AI is suspended, or a dispute is open.
    #[error("suspended")]
    Suspended,
    /// Top-ups are not on sale: this build, this amount, or the server's settings.
    #[error("topup_unavailable")]
    TopUpUnavailable,
    /// Anything else: the network, a reply of a shape not expected.
    #[error("credit_request_failed")]
    Failed,
}

#[derive(Debug, Deserialize)]
pub struct TopUpResponse {
    #[serde(rename = "checkoutUrl")]
    pub checkout_url: String,
}

/// One request as `GET /usage` lists it. Amounts are whole micro-US$.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct UsageRow {
    pub request_id: String,
    pub time: String,
    pub feature: String,
    pub model: String,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub billed_usd_micros: i64,
    /// The same in HK$, as the server worked it out; None from a server
    /// before it, or when it is not a string. Rounded for this request
    /// alone: rows are never added up.
    #[serde(default, deserialize_with = "crate::auth::cognito::lenient")]
    pub billed_hkd: Option<String>,
    /// "ok" or "error".
    pub status: String,
    /// "allowance", "topup", "mixed" or "none".
    pub funding_source: String,
    pub allowance_usd_micros: i64,
    pub topup_usd_micros: i64,
    /// Above 0 when the request's credit was refunded before it finished:
    /// that part of its cost is owed. A server from before this sends none.
    #[serde(default)]
    pub debt_usd_micros: i64,
    /// The request never finished and was charged an estimate.
    pub estimated: bool,
}

/// A page's rows, read one at a time: a row of a shape not expected is left
/// out and the others are shown. A page whose `items` is not a list is no
/// page at all.
fn readable_rows<'de, D: serde::Deserializer<'de>, T: serde::de::DeserializeOwned>(deserializer: D) -> Result<Vec<T>, D::Error> {
    let items = Vec::<serde_json::Value>::deserialize(deserializer)?;
    Ok(items.into_iter().filter_map(|item| serde_json::from_value(item).ok()).collect())
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct UsagePage {
    #[serde(deserialize_with = "readable_rows")]
    pub items: Vec<UsageRow>,
    /// None on the last page.
    pub next_cursor: Option<String>,
}

/// One line of `GET /billing/history`. The amount is always positive; `kind`
/// (the server's `type`) says whether credit was added or taken.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct HistoryRow {
    #[serde(rename(deserialize = "type"))]
    pub kind: String,
    pub at: String,
    /// The server's own string ("50.00"); None where no HK$ figure applies,
    /// and when it is not a string: the row is still read.
    #[serde(default, deserialize_with = "crate::auth::cognito::lenient")]
    pub hkd: Option<String>,
    pub usd_micros: i64,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
pub struct HistoryPage {
    #[serde(deserialize_with = "readable_rows")]
    pub items: Vec<HistoryRow>,
    pub next_cursor: Option<String>,
}

/// A refused top-up, as the code the frontend words.
fn rejection(status: reqwest::StatusCode, body: &str) -> CreditError {
    if status == reqwest::StatusCode::CONFLICT {
        return CreditError::Busy;
    }
    let code = serde_json::from_str::<serde_json::Value>(body).ok().and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_string));
    match code.as_deref() {
        Some("paused") => CreditError::Paused,
        Some("suspended") => CreditError::Suspended,
        Some("invalid_pack" | "topup_prices_not_configured" | "topup_unavailable") => CreditError::TopUpUnavailable,
        _ => CreditError::Failed,
    }
}

/// One signed-in request to the account API: a POST when `body` is given, a
/// GET with `query` otherwise. Like every account request it counts only for
/// the session it was started in.
async fn request<T: serde::de::DeserializeOwned>(
    path: &str,
    query: &[(&str, String)],
    body: Option<serde_json::Value>,
    session: &CognitoSession,
    generation: u64,
) -> Result<T, CreditError> {
    let url = format!("{}/{}", session.api_base().map_err(|_| CreditError::Failed)?, path);
    let client = crate::util::http_client();
    let resp = session
        .send_authed_in_generation(generation, |token| {
            let request = match &body {
                Some(body) => client.post(&url).json(body),
                None => client.get(&url).query(query),
            };
            request.bearer_auth(token)
        })
        .await
        .map_err(|e| match e {
            AccountError::NotSignedIn => CreditError::NotSignedIn,
            _ => CreditError::Failed,
        })?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(rejection(status, &body));
    }
    let parsed = resp.json().await.map_err(|_| CreditError::Failed)?;
    session.with_current_generation(generation, || ()).map_err(|_| CreditError::NotSignedIn)?;
    Ok(parsed)
}

/// Asks for the Stripe Checkout page of one top-up of `pack` HK$. The server
/// decides which amounts are on sale.
pub async fn create_topup_session(pack: u32, locale: PaymentLocale, session: &CognitoSession, generation: u64) -> Result<TopUpResponse, CreditError> {
    let parsed: TopUpResponse = request("topup", &[], Some(serde_json::json!({ "pack": pack, "locale": locale })), session, generation).await?;
    validate_payment_url(&parsed.checkout_url).map_err(|_| CreditError::Failed)?;
    Ok(parsed)
}

/// One page of the account's requests, newest first; `cursor` is the page before's `next_cursor`.
pub async fn usage_page(cursor: Option<String>, session: &CognitoSession, generation: u64) -> Result<UsagePage, CreditError> {
    let mut query = vec![("limit", USAGE_PAGE_ROWS.to_string())];
    query.extend(cursor.map(|cursor| ("cursor", cursor)));
    request("usage", &query, None, session, generation).await
}

/// One page of the account's credit history, newest first.
pub async fn history_page(cursor: Option<String>, session: &CognitoSession, generation: u64) -> Result<HistoryPage, CreditError> {
    let query: Vec<(&str, String)> = cursor.map(|cursor| ("cursor", cursor)).into_iter().collect();
    request("billing/history", &query, None, session, generation).await
}

/// What `POST /me/ai-access-request` answered: the time of the request the
/// server holds for this account. Within 24 hours of an earlier request the
/// server keeps that one and answers with its time, so a time older than
/// the click is a request already sent. None when the reply did not say.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct AccessRequest {
    pub requested_at: Option<String>,
}

/// Asks the founder for free JARVIS AI test credit for the signed-in account.
/// Nothing is sent but the account's token: no body, no content. Whether
/// and how much credit is given is decided by hand on the server's side; the
/// reply says only that the request is recorded. Any success counts as
/// recorded, a body of a shape not expected included; a reply that arrives
/// after the account changed is not handed on.
pub async fn request_ai_access(session: &CognitoSession, generation: u64) -> Result<AccessRequest, CreditError> {
    let url = format!("{}/me/ai-access-request", session.api_base().map_err(|_| CreditError::Failed)?);
    let client = crate::util::http_client();
    let resp = session
        .send_authed_in_generation(generation, |token| client.post(&url).bearer_auth(token))
        .await
        .map_err(|e| match e {
            AccountError::NotSignedIn => CreditError::NotSignedIn,
            _ => CreditError::Failed,
        })?;
    if !resp.status().is_success() {
        return Err(CreditError::Failed);
    }
    let body = resp.text().await.map_err(|_| CreditError::Failed)?;
    session.with_current_generation(generation, || ()).map_err(|_| CreditError::NotSignedIn)?;
    let requested_at = serde_json::from_str::<serde_json::Value>(&body).ok().and_then(|reply| reply.get("requestedAt")?.as_str().map(str::to_string));
    Ok(AccessRequest { requested_at })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::wire_tests::{serve, Reply};
    use serde_json::json;

    #[test]
    fn a_refused_top_up_maps_to_the_codes_the_app_words() {
        use reqwest::StatusCode;
        let refused = |status: u16, code: &str| rejection(StatusCode::from_u16(status).unwrap(), &json!({ "error": code }).to_string());
        assert_eq!(refused(409, "billing_busy"), CreditError::Busy);
        assert_eq!(refused(503, "paused"), CreditError::Paused);
        assert_eq!(refused(403, "suspended"), CreditError::Suspended);
        for (status, code) in [(400, "invalid_pack"), (503, "topup_prices_not_configured"), (503, "topup_unavailable")] {
            assert_eq!(refused(status, code), CreditError::TopUpUnavailable, "{code}");
        }
        // A code this build does not know, and a reply that is not JSON: never shown as they came.
        assert_eq!(refused(500, "internal"), CreditError::Failed);
        assert_eq!(rejection(StatusCode::BAD_GATEWAY, "<html>"), CreditError::Failed);
        let codes = [CreditError::NotSignedIn, CreditError::Busy, CreditError::Paused, CreditError::Suspended, CreditError::TopUpUnavailable, CreditError::Failed].map(|e| e.to_string());
        assert_eq!(codes, ["not_signed_in", "billing_busy", "paused", "suspended", "topup_unavailable", "credit_request_failed"]);
    }

    #[tokio::test]
    async fn a_top_up_sends_the_pack_and_locale_and_takes_only_a_stripe_page() {
        let server = serve(vec![
            Reply::json(200, json!({ "checkoutUrl": "https://checkout.stripe.com/c/pay/cs_test_topup" })),
            Reply::json(200, json!({ "checkoutUrl": "https://evil.test/pay" })),
            Reply::json(200, json!({ "url": "https://checkout.stripe.com/c/pay/cs_test_topup" })),
            Reply::json(403, json!({ "error": "suspended" })),
        ])
        .await;
        let session = CognitoSession::signed_in_for_tests(&server.base);
        let generation = session.generation();

        let page = create_topup_session(100, PaymentLocale::TraditionalChinese, &session, generation).await.unwrap();
        assert_eq!(page.checkout_url, "https://checkout.stripe.com/c/pay/cs_test_topup");
        let sent = &server.seen()[0];
        assert_eq!((sent.method.as_str(), sent.path.as_str(), sent.header("authorization")), ("POST", "/topup", Some("Bearer live")));
        assert_eq!(sent.body, json!({ "pack": 100, "locale": "zh-HK" }), "nothing but the amount and the language");

        assert_eq!(create_topup_session(50, PaymentLocale::English, &session, generation).await.unwrap_err(), CreditError::Failed, "a page that is not Stripe's");
        assert_eq!(create_topup_session(50, PaymentLocale::English, &session, generation).await.unwrap_err(), CreditError::Failed, "a reply without the page");
        assert_eq!(create_topup_session(50, PaymentLocale::English, &session, generation).await.unwrap_err(), CreditError::Suspended);
        assert_eq!(server.seen()[1].body, json!({ "pack": 50, "locale": "en" }));
        // Signed out, and no account settings at all: nothing is sent.
        assert_eq!(create_topup_session(50, PaymentLocale::English, &session, generation.wrapping_add(1)).await.unwrap_err(), CreditError::NotSignedIn);
        assert_eq!(create_topup_session(50, PaymentLocale::English, &CognitoSession::new(None), 0).await.unwrap_err(), CreditError::Failed);
        assert_eq!(server.seen().len(), 4);
    }

    #[tokio::test]
    async fn the_request_list_is_read_a_page_at_a_time_by_the_servers_cursor() {
        let row = json!({
            "request_id": "req-1", "time": "2026-12-02T04:00:00.000Z", "feature": "chat", "model": "qwen.qwen3-32b-v1:0",
            "input_tokens": 1000, "output_tokens": 500, "billed_usd_micros": 1090, "billed_hkd": "0.01", "status": "ok",
            "funding_source": "mixed", "allowance_usd_micros": 300, "topup_usd_micros": 790, "debt_usd_micros": 0, "estimated": false
        });
        let mut row_3 = row.clone();
        row_3["request_id"] = json!("req-3");
        let server = serve(vec![
            Reply::json(200, json!({ "items": [row], "next_cursor": "eyJ0IjoiMjAyNi0xMi0wMiJ9+/=" })),
            // A row from before the server reported what is owed, or an HK$ amount: read, with nothing owed and no HK$ figure.
            Reply::json(200, json!({ "items": [{
                "request_id": "req-0", "time": "2026-12-01T04:00:00.000Z", "feature": "voice", "model": "amazon.nova-lite-v1:0", "input_tokens": 10, "output_tokens": 0,
                "billed_usd_micros": 5, "status": "error", "funding_source": "topup", "allowance_usd_micros": 0, "topup_usd_micros": 5, "estimated": true
            }], "next_cursor": null })),
            Reply::json(500, json!({ "error": "history_unavailable" })),
            // One row of a shape not expected among readable ones: that row is left out, never the page.
            Reply::json(200, json!({ "items": [row, { "request_id": "req-2" }, { "request_id": "req-3", "model": null }, 7, row_3], "next_cursor": "c3" })),
            Reply::json(200, json!({ "items": { "request_id": "req-1" }, "next_cursor": null })),
        ])
        .await;
        let session = CognitoSession::signed_in_for_tests(&server.base);
        let generation = session.generation();

        let first = usage_page(None, &session, generation).await.unwrap();
        assert_eq!(first.items, vec![UsageRow {
            request_id: "req-1".into(), time: "2026-12-02T04:00:00.000Z".into(), feature: "chat".into(), model: "qwen.qwen3-32b-v1:0".into(),
            input_tokens: 1000, output_tokens: 500, billed_usd_micros: 1090, billed_hkd: Some("0.01".into()), status: "ok".into(),
            funding_source: "mixed".into(), allowance_usd_micros: 300, topup_usd_micros: 790, debt_usd_micros: 0, estimated: false,
        }]);
        let last = usage_page(first.next_cursor.clone(), &session, generation).await.unwrap();
        assert_eq!((last.items.len(), last.items[0].debt_usd_micros, last.items[0].billed_hkd.clone(), last.items[0].estimated, last.next_cursor), (1, 0, None, true, None), "the last page");
        assert_eq!(usage_page(None, &session, generation).await.unwrap_err(), CreditError::Failed);
        let mixed = usage_page(None, &session, generation).await.unwrap();
        assert_eq!(mixed.items.iter().map(|row| row.request_id.as_str()).collect::<Vec<_>>(), ["req-1", "req-3"], "a row of a shape not expected is left out, not shown as zeros");
        assert_eq!(mixed.next_cursor.as_deref(), Some("c3"), "and the list goes on");
        assert_eq!(usage_page(None, &session, generation).await.unwrap_err(), CreditError::Failed, "a page whose items are not a list");

        let seen = server.seen();
        assert_eq!((seen[0].method.as_str(), seen[0].path.as_str(), seen[0].header("authorization")), ("GET", "/usage?limit=20", Some("Bearer live")));
        // The cursor goes back as the server gave it, encoded for the address.
        assert_eq!(seen[1].path, "/usage?limit=20&cursor=eyJ0IjoiMjAyNi0xMi0wMiJ9%2B%2F%3D");
    }

    /// A sign-out or an account switch that lands while a page is on its
    /// way: the page arrives whole, but it belongs to the session before,
    /// so it is never handed on. The server here sends the reply's head,
    /// lets the app pass every check made on receiving it, switches the
    /// account, and only then sends the body.
    #[tokio::test]
    async fn a_page_that_arrives_after_the_account_changed_is_not_shown() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let session = std::sync::Arc::new(CognitoSession::signed_in_for_tests(&base));
        let switched = session.clone();
        let server = tokio::spawn(async move {
            for body in [json!({ "items": [], "next_cursor": null }), json!({ "items": [], "next_cursor": "page-2" })] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buffer = [0; 4096];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    let count = stream.read(&mut buffer).await.unwrap();
                    assert!(count > 0, "the request ended early");
                    request.extend_from_slice(&buffer[..count]);
                }
                let body = body.to_string();
                stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes()).await.unwrap();
                stream.flush().await.unwrap();
                // The head is out: the app has checked the session on receiving it and waits for the body.
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                switched.next_generation_for_tests();
                stream.write_all(body.as_bytes()).await.unwrap();
                stream.flush().await.unwrap();
                let _ = stream.shutdown().await;
            }
        });
        assert_eq!(usage_page(None, &session, session.generation()).await.unwrap_err(), CreditError::NotSignedIn);
        assert_eq!(history_page(None, &session, session.generation()).await.unwrap_err(), CreditError::NotSignedIn);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn the_credit_history_keeps_the_servers_hk_dollar_strings() {
        let server = serve(vec![
            Reply::json(200, json!({ "items": [
                { "type": "refund", "at": "2026-12-02T04:00:00.000Z", "lot_id": "cs_test_a", "hkd": "20.00", "usd_micros": 2_564_102, "reference": "re_test_1" },
                { "type": "debt_settlement", "at": "2026-12-01T05:00:00.000Z", "lot_id": null, "hkd": null, "usd_micros": 1_282_051, "reference": "cs_test_b" },
                { "type": "purchase", "at": "2026-12-01T04:00:00.000Z", "lot_id": "cs_test_a", "hkd": "50.00", "usd_micros": 6_410_256, "reference": "cs_test_a" },
            ], "next_cursor": "page-2" })),
            Reply::json(200, json!({ "items": [], "next_cursor": null })),
            // A row of a shape not expected among readable ones, and an HK$ amount that is not a string.
            Reply::json(200, json!({ "items": [
                { "type": "purchase", "at": "2026-12-01T04:00:00.000Z", "lot_id": "cs_test_a", "hkd": "50.00", "usd_micros": 6_410_256, "reference": "cs_test_a" },
                { "type": "expiry", "usd_micros": "525641" },
                "refund",
                { "type": "refund", "at": "2026-12-02T04:00:00.000Z", "lot_id": "cs_test_a", "hkd": 20, "usd_micros": 2_564_102, "reference": "re_test_1" },
            ], "next_cursor": null })),
        ])
        .await;
        let session = CognitoSession::signed_in_for_tests(&server.base);
        let generation = session.generation();

        let first = history_page(None, &session, generation).await.unwrap();
        assert_eq!(first.items.iter().map(|row| (row.kind.as_str(), row.hkd.as_deref(), row.usd_micros)).collect::<Vec<_>>(), [("refund", Some("20.00"), 2_564_102), ("debt_settlement", None, 1_282_051), ("purchase", Some("50.00"), 6_410_256)]);
        // What reaches the frontend: the kind, the time and the amount, and no Stripe id.
        let sent = serde_json::to_value(&first).unwrap();
        assert_eq!(sent["items"][0], json!({ "kind": "refund", "at": "2026-12-02T04:00:00.000Z", "hkd": "20.00", "usd_micros": 2_564_102 }));
        assert_eq!(history_page(first.next_cursor, &session, generation).await.unwrap().next_cursor, None);
        let mixed = history_page(None, &session, generation).await.unwrap();
        assert_eq!(mixed.items.iter().map(|row| (row.kind.as_str(), row.hkd.as_deref(), row.usd_micros)).collect::<Vec<_>>(), [("purchase", Some("50.00"), 6_410_256), ("refund", None, 2_564_102)], "the unreadable rows are left out; an HK$ amount that is not a string costs only itself");
        let seen = server.seen();
        assert_eq!((seen[0].method.as_str(), seen[0].path.as_str()), ("GET", "/billing/history"));
        assert_eq!(seen[1].path, "/billing/history?cursor=page-2");
    }

    /// The free test credit request: a POST with the token and nothing else,
    /// the server's time read leniently, and the honest codes for the rest.
    #[tokio::test]
    async fn an_access_request_sends_nothing_but_the_token_and_reads_the_servers_time() {
        let server = serve(vec![
            Reply::json(200, json!({ "requestedAt": "2026-12-03T04:00:00.000Z" })),
            // Already asked within 24 hours: the server answers with the first request's time.
            Reply::json(200, json!({ "requestedAt": "2026-12-02T09:00:00.000Z" })),
            // A success of a shape not expected is still a recorded request, with no time.
            Reply::json(200, json!({ "requestedAt": 7 })),
            Reply::json(200, json!(["ok"])),
            Reply::json(500, json!({ "message": "Internal Server Error" })),
            Reply::json(429, json!({ "message": "Too Many Requests" })),
        ])
        .await;
        let session = CognitoSession::signed_in_for_tests(&server.base);
        let generation = session.generation();

        assert_eq!(request_ai_access(&session, generation).await.unwrap().requested_at.as_deref(), Some("2026-12-03T04:00:00.000Z"));
        let sent = &server.seen()[0];
        assert_eq!((sent.method.as_str(), sent.path.as_str(), sent.header("authorization")), ("POST", "/me/ai-access-request", Some("Bearer live")));
        assert_eq!(sent.body, json!(""), "no body, so no content of any kind");
        assert_eq!(request_ai_access(&session, generation).await.unwrap().requested_at.as_deref(), Some("2026-12-02T09:00:00.000Z"));
        assert_eq!(request_ai_access(&session, generation).await.unwrap(), AccessRequest { requested_at: None });
        assert_eq!(request_ai_access(&session, generation).await.unwrap(), AccessRequest { requested_at: None });
        assert_eq!(request_ai_access(&session, generation).await.unwrap_err(), CreditError::Failed, "a server error");
        assert_eq!(request_ai_access(&session, generation).await.unwrap_err(), CreditError::Failed, "throttled");
        // Signed out since, and no account settings at all: nothing is sent.
        assert_eq!(request_ai_access(&session, generation.wrapping_add(1)).await.unwrap_err(), CreditError::NotSignedIn);
        assert_eq!(request_ai_access(&CognitoSession::new(None), 0).await.unwrap_err(), CreditError::Failed);
        assert_eq!(server.seen().len(), 6);
        // What reaches the frontend.
        assert_eq!(serde_json::to_value(AccessRequest { requested_at: Some("t".into()) }).unwrap(), json!({ "requested_at": "t" }));
    }

    /// The account changed while the reply was on its way: the request was
    /// recorded for the account before, so this one is told it is signed out.
    #[tokio::test]
    async fn an_access_request_answered_after_the_account_changed_is_not_handed_on() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let session = std::sync::Arc::new(CognitoSession::signed_in_for_tests(&base));
        let switched = session.clone();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0; 4096];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let count = stream.read(&mut buffer).await.unwrap();
                assert!(count > 0, "the request ended early");
                request.extend_from_slice(&buffer[..count]);
            }
            let body = json!({ "requestedAt": "2026-12-03T04:00:00.000Z" }).to_string();
            stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes()).await.unwrap();
            stream.flush().await.unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            switched.next_generation_for_tests();
            stream.write_all(body.as_bytes()).await.unwrap();
            stream.flush().await.unwrap();
            let _ = stream.shutdown().await;
        });
        assert_eq!(request_ai_access(&session, session.generation()).await.unwrap_err(), CreditError::NotSignedIn);
        server.await.unwrap();
    }
}
