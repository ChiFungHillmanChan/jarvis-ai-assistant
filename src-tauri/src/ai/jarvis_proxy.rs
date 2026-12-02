//! JARVIS AI on the provider interface (registry provider `jarvis_ai`, wire
//! `jarvis_proxy`): the managed service, for a user with no API key.
//!
//! A request goes to JARVIS's own server with the signed-in account's access
//! token. The server chooses the Bedrock model for the workload, streams the
//! reply back and says what the request was billed against the account's
//! credit. Nothing here names a model or a price, and nothing switches to
//! another AI when the server refuses: the refusal is shown.
//!
//! Where it is offered. Only in a build that has the account settings and
//! the server's address (`JARVIS_AI_PROXY_URL`, taken at build time like the
//! three account values, a launch-time value accepted where theirs is), and
//! only while the registry in use lists the provider. The registry holds no
//! address for it and never will: a fetched copy can stop the service being
//! offered or tighten its data terms, but it cannot name where requests go.
//! A chain row cannot either: a `jarvis_ai` row that carries an address or
//! an endpoint is not a JARVIS AI row (`is_row`), so it is sent nowhere.
//! In the free build none of this is present and every entry point below
//! answers "not offered".
//!
//! Never logged or stored: the access token, the request, the reply, and a
//! refusal's body (only the server's short error code is read from it).

use super::bedrock::{UiLanguage, FINAL_ROUND_NOTE, JSON_INSTRUCTION};
use super::complete::{Completion, Request as PlainRequest};
use super::cost::Feature;
use super::failure::Code;
use super::provider::{Call, ChatRequest, Event, Events, Metering, Outcome, Round, RoundError, Usage, Wire, SKIPPED};
use super::registry::Registry;
use super::ProviderChainEntry;
use crate::auth::cognito::AccountError;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::sync::Arc;

/// The registry's id for the service, and the `provider_type` of its chain row.
pub(crate) const PROVIDER: &str = "jarvis_ai";
/// The wire the registry must name for this build to speak to it.
const WIRE: &str = "jarvis_proxy";
const NAME: &str = "JARVIS AI";
/// The server's ceiling for one reply (`maxTokens`).
const MAX_TOKENS: u32 = 8_192;

/// Whose access token signs a request. The account module in the app; a
/// stand-in in tests, which never reach Cognito.
#[async_trait::async_trait]
pub(crate) trait Account: Send + Sync {
    /// A valid token, or `NotSignedIn`.
    async fn access_token(&self) -> Result<String, AccountError>;
    /// A newer token than the one the server just refused.
    async fn renewed_access_token(&self) -> Result<String, AccountError>;
}

#[async_trait::async_trait]
impl Account for crate::auth::cognito::CognitoSession {
    async fn access_token(&self) -> Result<String, AccountError> {
        crate::auth::cognito::CognitoSession::access_token(self).await
    }

    async fn renewed_access_token(&self) -> Result<String, AccountError> {
        crate::auth::cognito::CognitoSession::renewed_access_token(self).await
    }
}

/// Where requests go and whose token signs them.
#[derive(Clone)]
pub(crate) struct Endpoint {
    /// The server's base address, already checked: https, or http only on
    /// this Mac, with no credentials, query or fragment.
    url: String,
    account: Arc<dyn Account>,
}

/// The account session, set once at launch: a request deep in a job has no
/// app handle to ask for it (as `ai::notify`).
#[cfg(not(test))]
static ACCOUNT: std::sync::OnceLock<Arc<crate::auth::cognito::CognitoSession>> = std::sync::OnceLock::new();

/// Called once at setup with the session the account commands use.
pub fn init(session: Arc<crate::auth::cognito::CognitoSession>) {
    #[cfg(not(test))]
    let _ = ACCOUNT.set(session);
    #[cfg(test)]
    let _ = session;
}

/// The server's address from the build's setting, or None when there is
/// none or it is not an address the app may send messages to.
fn checked_url(value: Option<String>) -> Option<String> {
    super::compat::normalize_base_url(&value?).ok()
}

/// What this build needs to offer the service: account settings and the
/// address. Either missing, as in the free build, is None.
fn endpoint_from(session: Option<Arc<crate::auth::cognito::CognitoSession>>, url: Option<String>) -> Option<Endpoint> {
    let session = session.filter(|session| session.available())?;
    Some(Endpoint { url: checked_url(url)?, account: session })
}

/// This build's endpoint. A test has none unless it sets one for its own
/// thread (`tests::offer`): no test reads the environment or a real session.
fn endpoint() -> Option<Endpoint> {
    #[cfg(test)]
    {
        tests::ENDPOINT.with(|endpoint| endpoint.borrow().clone())
    }
    #[cfg(not(test))]
    {
        use crate::auth::cognito::{resolve, runtime_env};
        endpoint_from(ACCOUNT.get().cloned(), resolve(runtime_env("JARVIS_AI_PROXY_URL"), option_env!("JARVIS_AI_PROXY_URL")))
    }
}

/// Whether the registry lists the service on the wire this build speaks,
/// with a model for chat.
fn listed(registry: &Registry) -> bool {
    registry.provider(PROVIDER).is_some_and(|provider| provider.wire == WIRE) && !registry.default_model("chat", PROVIDER).is_empty()
}

/// Whether JARVIS AI can be chosen and used in this build, now.
pub(crate) fn offered() -> bool {
    endpoint().is_some() && listed(&super::registry::current())
}

/// Whether `entry` is the JARVIS AI row, in a build that offers it. A row
/// naming an address or an endpoint is not: requests go only to the address
/// this build was given.
pub(crate) fn is_row(entry: &ProviderChainEntry) -> bool {
    entry.provider_type == PROVIDER && entry.base_url.is_none() && entry.endpoint_id.is_none() && offered()
}

tokio::task_local! {
    /// Set for a spoken exchange (the voice button and the wake word).
    static VOICE_TURN: ();
}

/// Marks `turn` as a spoken exchange: its requests are sent as the server's
/// `voice` workload. Typed chat also streams to the voice, so the channel
/// alone cannot tell the two apart.
pub(crate) async fn voice_turn<T>(turn: impl std::future::Future<Output = T>) -> T {
    VOICE_TURN.scope((), turn).await
}

/// The server's workload for a request: it picks the model and the rate
/// limit. Mail analysis and sorting have their own; a spoken exchange is
/// `voice`; everything else that reaches a model is `chat`.
fn workload(feature: Feature, voice: bool) -> &'static str {
    match feature {
        Feature::MailAnalysis => "mail_analysis",
        Feature::MailSort => "mail_sort",
        _ if voice => "voice",
        _ => "chat",
    }
}

/// The start of every refusal this wire reports: the server's own short
/// code follows, or one of this wire's for a request that never got there.
const REFUSED: &str = "JARVIS AI refused: ";

fn refused(code: &str) -> String {
    format!("{REFUSED}{code}")
}

/// The failure a refusal from this wire carries, or None for any other
/// error. Read from the code alone.
pub(crate) fn refusal_code(error: &str) -> Option<Code> {
    Some(match error.strip_prefix(REFUSED)? {
        "signed_out" | "unauthenticated" => Code::SignedOut,
        "not_entitled" => Code::NotEntitled,
        "trial_credit_used" => Code::CreditUsed,
        "cap_reached" => Code::CapReached,
        "suspended" => Code::Suspended,
        "paused" => Code::Paused,
        "rate_limited" => Code::RateLimited,
        "bad_request" => Code::BadRequest,
        "not_found" => Code::NotFound,
        // The server could not check the token just now (503): passing
        // trouble, sent once more.
        "upstream_error" => Code::ServerError,
        // It tried, its second model included, and failed: sending again
        // would only repeat that.
        "model_unavailable" | "upstream_failed" => Code::Unavailable,
        "unreachable" => Code::Unreachable,
        // `duplicate_request`, a build without the service, and any code
        // this build does not know: not sent again.
        _ => Code::Failed,
    })
}

/// The codes the server refuses a request with (ai-proxy). Any other value
/// in a reply's `error` is not trusted to be one.
const SERVER_CODES: [&str; 12] = ["bad_request", "unauthenticated", "not_entitled", "cap_reached", "trial_credit_used", "suspended", "duplicate_request", "rate_limited", "model_unavailable", "upstream_error", "paused", "not_found"];

/// The error for a reply that is not a stream: the server's code, or the
/// status when the reply names none (a gateway's own page). The body is read
/// for the code and dropped.
async fn refusal(response: reqwest::Response) -> String {
    let status = response.status().as_u16();
    let body = response.text().await.unwrap_or_default();
    let named = serde_json::from_str::<Value>(&body).ok().and_then(|value| value.get("error").and_then(Value::as_str).map(str::to_string));
    match (status, named.as_deref()) {
        // After the one retry with a newer token: the session is not accepted.
        (401, _) => refused("unauthenticated"),
        // `upstream_error` is passing trouble only as a 503. With any other
        // status, and for a bare 502, the request reached the models and
        // failed there: this wire's own `upstream_failed`.
        (status, Some("upstream_error")) if status != 503 => refused("upstream_failed"),
        (_, Some(code)) if SERVER_CODES.contains(&code) => refused(code),
        (502, _) => refused("upstream_failed"),
        // `failure::status_code` reads these: refused, limited or failing.
        (400 | 404 | 413 | 422 | 429 | 500..=599, _) => format!("{NAME} API error {status}: "),
        _ => refused("other"),
    }
}

fn account_refusal(error: AccountError) -> String {
    match error {
        AccountError::NotSignedIn => refused("signed_out"),
        AccountError::NotConfigured => refused("not_offered"),
        // The token could not be refreshed: the sign-in service was not
        // reached. Its message can name an address, so it is not kept.
        AccountError::Failed(_) => refused("unreachable"),
    }
}

impl Endpoint {
    /// One request with the account's token. A 401 gets one newer token and
    /// one more send; a second 401 is returned as the reply it is, and
    /// nobody is signed out for it. Each send carries a new `requestId`:
    /// the server refuses an id it has already seen.
    async fn send(&self, client: &reqwest::Client, body: &mut Value) -> Result<reqwest::Response, String> {
        let token = self.account.access_token().await.map_err(account_refusal)?;
        let response = self.post(client, &token, body).await?;
        if response.status() != reqwest::StatusCode::UNAUTHORIZED {
            return Ok(response);
        }
        let token = self.account.renewed_access_token().await.map_err(account_refusal)?;
        self.post(client, &token, body).await
    }

    async fn post(&self, client: &reqwest::Client, token: &str, body: &mut Value) -> Result<reqwest::Response, String> {
        body["requestId"] = json!(uuid::Uuid::new_v4().to_string());
        client
            .post(format!("{}/v1/converse", self.url))
            .bearer_auth(token)
            .header("x-jarvis-app-version", env!("CARGO_PKG_VERSION"))
            .json(body)
            .send()
            .await
            // reqwest's message names the address: not kept.
            .map_err(|_| refused("unreachable"))
    }
}

/// What the server said a request was billed, in its `done` event.
struct Billed {
    /// The Bedrock model that ran.
    model: String,
    usage: Usage,
    /// Micro-US$ taken from the account's credit.
    micro: i64,
}

/// One reply, once its stream has ended with `done`.
struct Reply {
    /// The assistant's message in Converse's blocks, in the order they
    /// came, to send back with the results of its calls.
    content: Vec<Value>,
    calls: Vec<Call>,
    stop: Option<String>,
    /// None when `done` carried no figures: nothing is stored then.
    billed: Option<Billed>,
}

impl Reply {
    fn text(&self) -> String {
        self.content.iter().filter_map(|block| block.get("text").and_then(Value::as_str)).collect()
    }
}

/// How long a mail sorting request waits before it is sent again after the
/// server said 429 (too many a minute, too many at once, or Bedrock
/// throttling). Sorting sends many requests in the background: without the
/// wait every later one in the run would be refused too. After the last
/// wait the refusal stands, and the email is sorted by the next run.
#[cfg(not(test))]
const SORT_BACKOFF: [std::time::Duration; 2] = [std::time::Duration::from_secs(2), std::time::Duration::from_secs(8)];
#[cfg(test)]
const SORT_BACKOFF: [std::time::Duration; 2] = [std::time::Duration::from_millis(1), std::time::Duration::from_millis(1)];

const BROKE_OFF: &str = "JARVIS AI stream ended before the reply was complete";

/// Read the server's event stream: `delta` text and `tool_use` calls are
/// reported to `on` as they come; `done` ends the reply with its figures.
/// An `error` event, or a stream that ends without `done`, is a broken
/// reply. A line that does not parse is skipped and logged by position,
/// never by content.
async fn read_stream(response: reqwest::Response, mut on: impl FnMut(Event)) -> Result<Reply, RoundError> {
    let mut stream = response.bytes_stream();
    let mut buffer = super::SseByteBuffer::new();
    let mut reply = Reply { content: Vec::new(), calls: Vec::new(), stop: None, billed: None };
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| RoundError::broken(BROKE_OFF))?;
        buffer.extend(&chunk);
        while let Some(block) = buffer.next_event() {
            for data in block.lines().filter_map(|line| line.strip_prefix("data:")) {
                let event: Value = match serde_json::from_str(data.trim_start()) {
                    Ok(event) => event,
                    Err(error) => {
                        log::warn!("{}", super::failure::unparsed_event_line(NAME, &error, data.len()));
                        continue;
                    }
                };
                let text = |key: &str| event.get(key).and_then(Value::as_str);
                match text("type") {
                    Some("delta") => {
                        let Some(piece) = text("text").filter(|piece| !piece.is_empty()) else { continue };
                        // A run of deltas is one text block.
                        match reply.content.last_mut().and_then(|block| block.get_mut("text")) {
                            Some(Value::String(sofar)) => sofar.push_str(piece),
                            _ => reply.content.push(json!({ "text": piece })),
                        }
                        on(Event::Text(piece.to_string()));
                    }
                    Some("tool_use") => {
                        let (Some(id), Some(name)) = (text("toolUseId"), text("name")) else {
                            log::warn!("{NAME} stream: a tool call without an id or a name was ignored");
                            continue;
                        };
                        on(Event::ToolStarted { key: reply.calls.len().to_string(), name: name.to_string() });
                        // The server sends the input parsed. Only an object
                        // is a call's arguments: anything else goes to the
                        // loop as it came, and the call does not run
                        // (`provider::one_request`).
                        let input = event.get("input").cloned().unwrap_or_else(|| json!({}));
                        reply.calls.push(Call { id: id.to_string(), name: name.to_string(), arguments: input.to_string() });
                        let kept = if input.is_object() { input } else { json!({}) };
                        reply.content.push(json!({ "toolUse": { "toolUseId": id, "name": name, "input": kept } }));
                    }
                    Some("done") => {
                        reply.stop = text("stopReason").map(str::to_string);
                        let number = |key: &str| event.get(key).and_then(Value::as_i64);
                        if let (Some(model), Some(input), Some(output), Some(micro)) = (text("modelId"), number("inputTokens"), number("outputTokens"), number("billedMicros")) {
                            reply.billed = Some(Billed { model: model.to_string(), usage: Usage { input, output, cache_read: 0, cache_write: 0 }, micro });
                        }
                        return Ok(reply);
                    }
                    Some("error") => {
                        let code = text("code").filter(|code| SERVER_CODES.contains(code)).unwrap_or("other");
                        log::error!("{NAME} stream error: {code}");
                        // Not a refusal: part of the reply may have been
                        // billed, so this is not sent again by itself.
                        return Err(RoundError::broken(format!("{NAME} stream error: {code}")));
                    }
                    _ => {}
                }
            }
        }
    }
    Err(RoundError::broken(BROKE_OFF))
}

/// JARVIS's server on the provider interface.
pub(crate) struct JarvisWire {
    endpoint: Endpoint,
    workload: &'static str,
}

impl JarvisWire {
    /// The wire for a request made under `feature`, or the refusal in a
    /// build that does not offer the service.
    pub(crate) fn new(feature: Feature) -> Result<Self, String> {
        let endpoint = endpoint().ok_or_else(|| refused("not_offered"))?;
        Ok(JarvisWire { endpoint, workload: workload(feature, VOICE_TURN.try_with(|_| ()).is_ok()) })
    }
}

/// The registry's name for the service's model, which stands for whichever
/// model the server picks: used where the server has not said which ran.
fn service_model() -> String {
    super::registry::current().default_model("chat", PROVIDER)
}

/// The service's own limits where the registry gives them. It gives none
/// today, and the service is Bedrock's Converse behind JARVIS's server, so
/// Bedrock's stand in.
fn limits() -> super::registry::doc::Limits {
    let mut limits = super::models::limits(PROVIDER);
    limits.fill_from(&super::models::limits("bedrock"));
    limits
}

/// One chat turn's requests to the server.
pub(crate) struct Conversation {
    client: reqwest::Client,
    system: String,
    /// Converse messages, as JSON.
    messages: Vec<Value>,
    /// Converse's tool configuration, or None for a workload that takes no
    /// tools (the server refuses them there).
    tools: Option<Value>,
    max_tokens: u32,
    /// The reply of the round in progress, sent back with the results of
    /// its calls.
    reply: Option<Value>,
}

impl Conversation {
    fn body(&self, workload: &str) -> Value {
        let mut body = json!({ "workload": workload, "messages": self.messages, "maxTokens": self.max_tokens });
        // Left out, never null: the server refuses a null.
        if !self.system.is_empty() {
            body["system"] = json!(self.system);
        }
        if let Some(tools) = &self.tools {
            body["tools"] = tools.clone();
        }
        body
    }
}

#[async_trait::async_trait]
impl Wire for JarvisWire {
    type Conversation = Conversation;

    fn max_rounds(&self) -> usize {
        limits().max_tool_rounds.unwrap_or_default() as usize
    }

    /// A row per request, with the model and the cost the server reported
    /// for it.
    fn metering(&self) -> Metering {
        Metering::Billed { provider: PROVIDER.into(), model: service_model() }
    }

    async fn start(&self, request: ChatRequest) -> Result<Conversation, String> {
        // Converse's rules for a history, as Bedrock's wire applies them.
        let messages = super::bedrock::merge_history(request.messages)
            .into_iter()
            .map(|(role, texts)| json!({ "role": role.as_str(), "content": texts.into_iter().map(|text| json!({ "text": text })).collect::<Vec<_>>() }))
            .collect();
        // Every tool the app has, as `toolSpec` entries only (the server
        // takes no cache point).
        let specs: Vec<Value> = request.tools.iter().map(|tool| json!({ "toolSpec": { "name": tool.name, "description": tool.description, "inputSchema": { "json": tool.parameters } } })).collect();
        let tools = (matches!(self.workload, "chat" | "voice") && !specs.is_empty()).then(|| json!({ "tools": specs }));
        let max_tokens = limits().chat_max_output_tokens.unwrap_or(super::models::OUTPUT_TOKENS_WHEN_UNSET).min(MAX_TOKENS);
        Ok(Conversation { client: super::compat::client()?, system: request.system.joined(), messages, tools, max_tokens, reply: None })
    }

    async fn round(&self, conversation: &mut Conversation, _final_round: bool, events: &mut Events<'_>) -> Result<(), RoundError> {
        let mut body = conversation.body(self.workload);
        let response = self.endpoint.send(&conversation.client, &mut body).await.map_err(RoundError::refused)?;
        if !response.status().is_success() {
            return Err(RoundError::refused(refusal(response).await));
        }
        let reply = read_stream(response, |event| events.send(event)).await?;
        for call in &reply.calls {
            events.send(Event::ToolCall(call.clone()));
        }
        if let Some(Billed { model, usage, micro }) = reply.billed {
            events.send(Event::Billed { model, usage, micro });
        }
        conversation.reply = Some(json!({ "role": "assistant", "content": reply.content }));
        events.send(Event::Done { stop: reply.stop });
        Ok(())
    }

    /// Converse's stop reasons, as on Bedrock's wire: a reply that stopped
    /// for tools runs them even when it lists none.
    fn runs_calls(&self, _conversation: &Conversation, round: &Round) -> bool {
        !round.calls.is_empty() || round.stop.as_deref() == Some("tool_use")
    }

    fn stopped_at_limit(&self, round: &Round) -> bool {
        round.stop.as_deref() == Some("max_tokens")
    }

    fn add_results(&self, conversation: &mut Conversation, _round: Round, results: Vec<(Call, Outcome)>, next_is_final: bool) -> Result<(), String> {
        conversation.messages.extend(conversation.reply.take());
        let mut blocks: Vec<Value> = results
            .into_iter()
            .map(|(call, outcome)| {
                let content = match outcome {
                    Outcome::Ran(result) => result,
                    Outcome::Duplicate => SKIPPED.to_string(),
                };
                json!({ "toolResult": { "toolUseId": call.id, "content": [{ "text": content }], "status": "success" } })
            })
            .collect();
        // Converse has no "no tools" choice while the history holds tool
        // calls, so the next, last round is told in words.
        if next_is_final {
            blocks.push(json!({ "text": FINAL_ROUND_NOTE }));
        }
        conversation.messages.push(json!({ "role": "user", "content": blocks }));
        Ok(())
    }

    /// A plain request: no tools, on the same streaming endpoint (the
    /// server has one), its text collected. The reply is checked after its
    /// row is stored (`complete::store_then_check`): the server bills a
    /// reply whatever it says.
    async fn complete(&self, request: &PlainRequest<'_>, _language: UiLanguage) -> Result<Completion, String> {
        let client = super::compat::client()?;
        let mut body = json!({
            "workload": self.workload,
            "system": plain_system(request, chrono::Local::now()),
            "messages": [{ "role": "user", "content": [{ "text": request.user }] }],
            "maxTokens": request.max_tokens.min(MAX_TOKENS),
        });
        let waits: &[std::time::Duration] = if self.workload == "mail_sort" { &SORT_BACKOFF } else { &[] };
        let mut waits = waits.iter();
        let response = loop {
            let response = self.endpoint.send(&client, &mut body).await?;
            match waits.next() {
                Some(wait) if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS => tokio::time::sleep(*wait).await,
                _ => break response,
            }
        };
        if !response.status().is_success() {
            return Err(refusal(response).await);
        }
        let reply = read_stream(response, |_| {}).await.map_err(|error| error.message)?;
        let text = reply.text();
        let usage_missing = reply.billed.is_none();
        let billed = reply.billed.unwrap_or_else(|| Billed { model: service_model(), usage: Usage::default(), micro: 0 });
        Ok(Completion {
            text,
            provider: NAME.into(),
            model: billed.model,
            input_tokens: billed.usage.input,
            output_tokens: billed.usage.output,
            cached_tokens: 0,
            cache_write_tokens: 0,
            usage_missing,
            // What the server billed, stored as it is (`store_then_check`).
            cost_micro: (!usage_missing).then_some(billed.micro),
            price_unknown: false,
        })
    }
}

/// A plain request's system text: the caller's, today's date, and for a
/// JSON request the instruction in words (the models have no JSON switch,
/// as on Bedrock). A chat turn's prompt already carries the time
/// (`tools::build_dynamic_suffix`); a plain request's did not, and a model
/// with no date guesses the year of its training.
fn plain_system(request: &PlainRequest<'_>, now: chrono::DateTime<chrono::Local>) -> String {
    let today = format!("Today's date is {} ({}).", now.format("%Y-%m-%d"), now.format("%A"));
    let caller = (!request.system.is_empty()).then(|| request.system.to_string());
    let json_only = request.json.then(|| JSON_INSTRUCTION.to_string());
    [caller, Some(today), json_only].into_iter().flatten().collect::<Vec<_>>().join("\n\n")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    thread_local! {
        /// This thread's endpoint: None, as in the free build, unless a
        /// test offers the service ([`offer`]).
        pub(super) static ENDPOINT: RefCell<Option<Endpoint>> = const { RefCell::new(None) };
    }

    /// A stand-in for the signed-in account: `fixture-token-1`, then
    /// `fixture-token-2` after the first renewal, and so on. Signed out
    /// when `token` is None.
    pub(crate) struct FakeAccount {
        token: Mutex<Option<String>>,
        pub renewals: AtomicUsize,
    }

    impl FakeAccount {
        pub(crate) fn sign_out(&self) {
            *self.token.lock().unwrap() = None;
        }
    }

    #[async_trait::async_trait]
    impl Account for FakeAccount {
        async fn access_token(&self) -> Result<String, AccountError> {
            self.token.lock().unwrap().clone().ok_or(AccountError::NotSignedIn)
        }

        async fn renewed_access_token(&self) -> Result<String, AccountError> {
            let mut token = self.token.lock().unwrap();
            if token.is_none() {
                return Err(AccountError::NotSignedIn);
            }
            let renewals = self.renewals.fetch_add(1, Ordering::SeqCst) + 1;
            *token = Some(format!("fixture-token-{}", renewals + 1));
            Ok(token.clone().unwrap())
        }
    }

    /// The service offered on this thread until dropped, at a loopback
    /// server standing in for JARVIS's.
    pub(crate) struct Offered {
        pub account: Arc<FakeAccount>,
        before: Option<Endpoint>,
    }

    impl Drop for Offered {
        fn drop(&mut self) {
            ENDPOINT.with(|endpoint| *endpoint.borrow_mut() = self.before.take());
        }
    }

    pub(crate) fn offer(base: &str) -> Offered {
        assert!(crate::ai::wire_tests::is_loopback(base), "a test offers JARVIS AI only at a loopback server: {base}");
        let account = Arc::new(FakeAccount { token: Mutex::new(Some("fixture-token-1".into())), renewals: AtomicUsize::new(0) });
        let endpoint = Endpoint { url: base.trim_end_matches('/').to_string(), account: account.clone() };
        let before = ENDPOINT.with(|slot| slot.borrow_mut().replace(endpoint));
        Offered { account, before }
    }

    fn row() -> ProviderChainEntry {
        ProviderChainEntry { position: 0, provider_type: PROVIDER.into(), endpoint_id: None, model_id: None, enabled: true, base_url: None }
    }

    /// The free build: no account settings, or no address, is no endpoint,
    /// so the service is not offered whatever the registry lists. An
    /// address the app would not send messages to counts as none.
    #[test]
    fn a_build_without_account_settings_or_the_address_has_no_endpoint() {
        use crate::auth::cognito::{CognitoConfig, CognitoSession};
        let config = || CognitoConfig { domain: "https://auth.example.test".into(), client_id: "client".into(), api_base: "https://api.example.test".into() };
        let with_accounts = || Some(Arc::new(CognitoSession::new(Some(config()))));
        let url = || Some("https://ai.example.test/".to_string());
        assert!(endpoint_from(None, url()).is_none(), "no session");
        assert!(endpoint_from(Some(Arc::new(CognitoSession::new(None))), url()).is_none(), "the free build: no account settings");
        assert!(endpoint_from(with_accounts(), None).is_none(), "accounts but no address (the billing build)");
        for bad in ["", "   ", "http://ai.example.test", "https://user:secret@ai.example.test", "https://ai.example.test/?x=1", "not an address"] {
            assert!(endpoint_from(with_accounts(), Some(bad.to_string())).is_none(), "{bad:?}");
        }
        assert_eq!(endpoint_from(with_accounts(), url()).map(|endpoint| endpoint.url).as_deref(), Some("https://ai.example.test"));
        // The server's own address ends in a slash; the path is added to it once.
        assert_eq!(endpoint_from(with_accounts(), Some("https://ai.example.test/".into())).map(|endpoint| endpoint.url).as_deref(), Some("https://ai.example.test"));
    }

    /// Nothing is offered by default in a test, as in the free build; and
    /// with an endpoint, only while the registry lists the provider on this
    /// wire with a chat model.
    #[test]
    fn offered_needs_the_endpoint_and_the_registry() {
        assert!(!offered(), "no endpoint");
        assert!(!is_row(&row()));
        assert_eq!(JarvisWire::new(Feature::Chat).err().as_deref(), Some("JARVIS AI refused: not_offered"));
        let _offered = offer("http://127.0.0.1:9");
        assert!(offered());
        assert!(is_row(&row()));
        {
            let _registry = crate::ai::registry::test_override::with(|registry| registry.providers.retain(|provider| provider.id != PROVIDER));
            assert!(!offered(), "a registry that no longer lists it");
            assert!(!is_row(&row()));
        }
        {
            let _registry = crate::ai::registry::test_override::with(|registry| registry.providers.iter_mut().find(|provider| provider.id == PROVIDER).unwrap().wire = "jarvis_proxy_v2".into());
            assert!(!offered(), "a wire this build does not speak");
        }
        {
            let _registry = crate::ai::registry::test_override::with(|registry| {
                for defaults in registry.features.values_mut() {
                    defaults.remove(PROVIDER);
                }
            });
            assert!(!offered(), "no model for chat");
        }
        assert!(offered());
    }

    /// A row that names an address or an endpoint is not a JARVIS AI row:
    /// requests go only where this build was told.
    #[test]
    fn a_row_with_an_address_is_not_a_jarvis_ai_row() {
        let _offered = offer("http://127.0.0.1:9");
        assert!(!is_row(&ProviderChainEntry { base_url: Some("https://elsewhere.example.test/v1".into()), ..row() }));
        assert!(!is_row(&ProviderChainEntry { endpoint_id: Some("lm".into()), ..row() }));
        assert!(!is_row(&ProviderChainEntry { provider_type: "openai".into(), ..row() }));
    }

    #[test]
    fn each_feature_has_its_workload() {
        assert_eq!(workload(Feature::Chat, false), "chat");
        assert_eq!(workload(Feature::Tools, false), "chat");
        assert_eq!(workload(Feature::Briefing, false), "chat");
        assert_eq!(workload(Feature::Memory, false), "chat");
        assert_eq!(workload(Feature::Other, false), "chat");
        assert_eq!(workload(Feature::Chat, true), "voice");
        assert_eq!(workload(Feature::MailAnalysis, false), "mail_analysis");
        assert_eq!(workload(Feature::MailSort, false), "mail_sort");
        // Mail is never a spoken exchange's own request.
        assert_eq!(workload(Feature::MailAnalysis, true), "mail_analysis");
    }

    /// The server's codes and this wire's own, each to one failure; a code
    /// this build does not know is a plain failure, never a guess. Only
    /// limits, server trouble and no connection are sent once more.
    #[test]
    fn each_refusal_code_is_one_failure() {
        let code = |code: &str| crate::ai::failure::code_of(&refused(code));
        assert_eq!(code("signed_out"), Code::SignedOut);
        assert_eq!(code("unauthenticated"), Code::SignedOut);
        assert_eq!(code("not_entitled"), Code::NotEntitled);
        assert_eq!(code("cap_reached"), Code::CapReached);
        assert_eq!(code("trial_credit_used"), Code::CreditUsed);
        assert_eq!(code("suspended"), Code::Suspended);
        assert_eq!(code("paused"), Code::Paused);
        assert_eq!(code("rate_limited"), Code::RateLimited);
        assert_eq!(code("bad_request"), Code::BadRequest);
        assert_eq!(code("not_found"), Code::NotFound);
        assert_eq!(code("model_unavailable"), Code::Unavailable);
        assert_eq!(code("upstream_failed"), Code::Unavailable);
        assert_eq!(code("upstream_error"), Code::ServerError);
        assert_eq!(code("unreachable"), Code::Unreachable);
        assert_eq!(code("duplicate_request"), Code::Failed);
        assert_eq!(code("not_offered"), Code::Failed);
        assert_eq!(code("something_new"), Code::Failed);
        for stops in [Code::SignedOut, Code::NotEntitled, Code::CreditUsed, Code::CapReached, Code::Suspended, Code::Paused, Code::Unavailable] {
            assert!(!stops.transient(), "{stops:?} is not sent again");
        }
        assert_eq!(crate::ai::failure::code_of("Bedrock converse: ThrottlingException"), Code::RateLimited, "other providers' errors are read as before");
        assert_eq!(refusal_code("OpenAI API error 401: {}"), None);
    }

    /// Each refusal reads the same in English and in written Chinese, names
    /// the service, and never offers another model by itself.
    #[test]
    fn each_refusal_has_its_sentence_in_both_languages() {
        for code in [Code::SignedOut, Code::NotEntitled, Code::CreditUsed, Code::CapReached, Code::Suspended, Code::Paused, Code::Unavailable] {
            let en = crate::ai::failure::reason_text(code, NAME, "chat", None, UiLanguage::En);
            let zh = crate::ai::failure::reason_text(code, NAME, "chat", None, UiLanguage::ZhHk);
            assert!(en.contains(NAME) && zh.contains(NAME), "{code:?}");
            assert!(en.is_ascii(), "{code:?}: {en}");
            assert!(zh.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)), "{code:?}: {zh}");
            assert!(!zh.chars().any(|c| "嘅咗唔係冇啲喺嚟".contains(c)), "{code:?} is written Chinese: {zh}");
        }
        assert!(crate::ai::failure::reason_text(Code::CreditUsed, NAME, "chat", None, UiLanguage::En).contains("trial credit is used up"));
        assert!(crate::ai::failure::reason_text(Code::SignedOut, NAME, "chat", None, UiLanguage::En).starts_with("Sign in"));
    }

    /// A plain request carries today's date after the caller's text, and
    /// the JSON instruction last.
    #[test]
    fn a_plain_request_carries_todays_date() {
        use chrono::TimeZone;
        let now = chrono::Local.with_ymd_and_hms(2026, 12, 2, 9, 30, 0).unwrap();
        let request = |system: &'static str, json: bool| PlainRequest { system, user: "hi", json, max_tokens: 100, feature: Feature::MailSort };
        assert_eq!(plain_system(&request("", false), now), "Today's date is 2026-12-02 (Wednesday).");
        assert_eq!(plain_system(&request("Sort this email.", true), now), format!("Sort this email.\n\nToday's date is 2026-12-02 (Wednesday).\n\n{JSON_INSTRUCTION}"));
    }

    /// The server takes at most 40 tools, and the app sends them all: more
    /// than that needs a decision, not a silent cut.
    #[test]
    fn every_tool_fits_the_servers_limit() {
        let tools = crate::ai::tools::get_tool_definitions().len();
        assert!(tools <= 40, "{tools} tools: the server refuses more than 40");
    }
}
