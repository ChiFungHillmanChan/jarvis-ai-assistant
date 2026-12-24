//! Each chat wire pinned through `AiRouter::send_one` (P07): the request it
//! sends, how it reads a recorded reply, what the chat window and the voice
//! get, the tool round and its approval, the usage row and the error text.
//! The replies are fixtures written from each provider's documented stream
//! format and served from a loopback address: nothing leaves this Mac.

use super::*;
use crate::chat_session::ScopedEmitter;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::sync::{Arc, Mutex};

thread_local! {
    /// Where [`api_base`] sends this thread's requests instead of the
    /// provider's own address.
    pub(super) static API_BASE: RefCell<Option<String>> = const { RefCell::new(None) };
    /// Whether this thread's requests may reach a provider's own address:
    /// only while a live test holds an [`Outside`].
    static OUTSIDE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// The test build's last line: a request a test would send to a provider's
/// own address is refused before any socket is opened (`api_base` for
/// OpenAI, Claude and Gemini; `bedrock::client_for` for Bedrock). Tests
/// point requests at a loopback server; only a live test that holds its
/// provider's key may reach the provider.
pub(crate) fn refuse_outside(wire: &str, address: &str) {
    if !OUTSIDE.with(std::cell::Cell::get) {
        panic!("{wire}: a test request to {address} was refused before it was sent; point it at a loopback server (wire_tests::point_at, point_bedrock_at)");
    }
}

/// Whether `base` is an address on this Mac, where the tests' servers are.
pub(crate) fn is_loopback(base: &str) -> bool {
    reqwest::Url::parse(base).ok().and_then(|url| url.host_str().map(str::to_string)).is_some_and(|host| matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]" | "::1"))
}

/// Lets this thread's requests reach the providers' own addresses until
/// dropped; the drop puts back what was there before. Made only by
/// [`live_key`], for a live test (`live` here, or another module's) that
/// holds a JARVIS_LIVE_<PROVIDER>_KEY value.
pub(crate) struct Outside {
    before: bool,
}

impl Drop for Outside {
    fn drop(&mut self) {
        OUTSIDE.with(|allowed| allowed.set(self.before));
    }
}

/// The value of `name` (a JARVIS_LIVE_<PROVIDER>_KEY variable) and, when it
/// is set, the opt-in that lets this thread reach the providers.
pub(crate) fn live_key(name: &str) -> Option<(String, Outside)> {
    assert!(name.starts_with("JARVIS_LIVE_") && name.ends_with("_KEY"), "only a live key opts in: {name}");
    let key = std::env::var(name).ok().map(|value| value.trim().to_string()).filter(|value| !value.is_empty())?;
    let before = OUTSIDE.with(|allowed| allowed.replace(true));
    Some((key, Outside { before }))
}

/// Without a redirect, each provider's own address is refused before any
/// request; inside a redirect the loopback server is used; a redirect
/// dropped inside another leaves the outer one in force; and the live
/// opt-in ends with its guard.
#[test]
fn a_test_request_to_a_provider_is_refused_unless_redirected() {
    let refused = |reach: &dyn Fn()| {
        let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(reach)).expect_err("refused");
        panic.downcast_ref::<String>().cloned().unwrap_or_default()
    };
    for (wire, official) in [("OpenAI", "https://api.openai.com/v1"), ("Claude", "https://api.anthropic.com"), ("Gemini", crate::ai::gemini::API_BASE)] {
        assert!(refused(&|| { api_base(official); }).starts_with(&format!("{wire}: a test request to {official} was refused")), "{wire}");
        let outer = point_at("http://127.0.0.1:1/v1");
        {
            let _inner = point_at("http://127.0.0.1:2/v1beta");
            assert_eq!(api_base(official), "http://127.0.0.1:2/v1beta");
        }
        assert_eq!(api_base(official), "http://127.0.0.1:1/v1", "{wire}: the outer redirect after the inner one dropped");
        drop(outer);
        assert!(refused(&|| { api_base(official); }).contains("was refused"), "{wire}: after every redirect dropped");
    }
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let creds = crate::aws::credentials::AwsCredentials { access_key_id: "AKIAFIXTURE".into(), secret_access_key: "fixture".into(), region: "us-east-1".into(), inference_profile: "us".into() };
    let bedrock = || runtime.block_on(crate::ai::bedrock::tests::client(&creds));
    assert!(refused(&|| { bedrock(); }).starts_with("Bedrock: a test request to"), "Bedrock");
    let loopback = || crate::ai::bedrock::tests::LOOPBACK.with(|endpoint| endpoint.borrow().clone());
    {
        let _outer = point_bedrock_at("http://127.0.0.1:3");
        {
            let _inner = point_bedrock_at("http://127.0.0.1:4");
            assert_eq!(loopback().as_deref(), Some("http://127.0.0.1:4"));
            bedrock();
        }
        assert_eq!(loopback().as_deref(), Some("http://127.0.0.1:3"), "Bedrock: the outer loopback after the inner one dropped");
        bedrock();
    }
    assert_eq!(loopback(), None);
    assert!(refused(&|| { bedrock(); }).contains("was refused"), "Bedrock: after the redirect dropped");
    // The live opt-in, made by hand here with what `live_key` sets: in force
    // while held, gone with its guard.
    {
        let _live = Outside { before: OUTSIDE.with(|allowed| allowed.replace(true)) };
        assert_eq!(api_base("https://api.openai.com/v1"), "https://api.openai.com/v1");
    }
    assert!(refused(&|| { api_base("https://api.openai.com/v1"); }).contains("was refused"), "the opt-in ends with its guard");
    assert!(std::env::var("JARVIS_LIVE_NOT_A_PROVIDER_KEY").is_err() && live_key("JARVIS_LIVE_NOT_A_PROVIDER_KEY").is_none(), "no value, no opt-in");
    assert!(!OUTSIDE.with(std::cell::Cell::get));
}

/// Points this thread's provider requests at `base` until dropped. A drop
/// puts back where requests went before, not the provider's own address: a
/// guard dropped inside another's scope leaves the outer one in force, so a
/// test cannot fall through to a real service.
pub(crate) struct PointedAt {
    api: Option<String>,
    bedrock: Option<String>,
}

impl Drop for PointedAt {
    fn drop(&mut self) {
        API_BASE.with(|base| *base.borrow_mut() = self.api.take());
        crate::ai::bedrock::tests::LOOPBACK.with(|endpoint| *endpoint.borrow_mut() = self.bedrock.take());
    }
}

fn pointed() -> PointedAt {
    PointedAt { api: API_BASE.with(|base| base.borrow().clone()), bedrock: crate::ai::bedrock::tests::LOOPBACK.with(|endpoint| endpoint.borrow().clone()) }
}

pub(crate) fn point_at(base: &str) -> PointedAt {
    let before = pointed();
    API_BASE.with(|slot| *slot.borrow_mut() = Some(base.to_string()));
    before
}

/// Points this thread's Bedrock clients at `base` until dropped.
pub(crate) fn point_bedrock_at(base: &str) -> PointedAt {
    let before = pointed();
    crate::ai::bedrock::tests::LOOPBACK.with(|endpoint| *endpoint.borrow_mut() = Some(base.to_string()));
    before
}

/// One reply the loopback server sends.
pub(crate) struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    cut: bool,
}

impl Reply {
    pub(crate) fn json(status: u16, body: Value) -> Self {
        Reply { status, headers: vec![("Content-Type".into(), "application/json".into())], body: body.to_string().into_bytes(), cut: false }
    }

    pub(crate) fn raw(status: u16, content_type: &str, body: Vec<u8>) -> Self {
        Reply { status, headers: vec![("Content-Type".into(), content_type.into())], body, cut: false }
    }

    /// A server-sent event stream, one `data:` line per event.
    pub(crate) fn sse(events: &[Value]) -> Self {
        let body: String = events.iter().map(|event| format!("data: {event}\n\n")).collect();
        Reply::raw(200, "text/event-stream", body.into_bytes())
    }

    /// OpenAI's format: the stream ends with `data: [DONE]`.
    pub(crate) fn openai_sse(events: &[Value]) -> Self {
        let mut body: String = events.iter().map(|event| format!("data: {event}\n\n")).collect();
        body.push_str("data: [DONE]\n\n");
        Reply::raw(200, "text/event-stream", body.into_bytes())
    }

    /// OpenAI's Responses format: every event is named by its type, and
    /// the stream ends with its last event, not `[DONE]`.
    pub(crate) fn responses_sse(events: &[Value]) -> Self {
        let body: String = events.iter().map(|event| format!("event: {}\ndata: {event}\n\n", event["type"].as_str().unwrap())).collect();
        Reply::raw(200, "text/event-stream", body.into_bytes())
    }

    /// Anthropic's format: every event is named.
    pub(crate) fn named_sse(events: &[(&str, Value)]) -> Self {
        let body: String = events.iter().map(|(name, event)| format!("event: {name}\ndata: {event}\n\n")).collect();
        Reply::raw(200, "text/event-stream", body.into_bytes())
    }

    pub(crate) fn header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }

    /// The connection drops before the body announced is complete.
    pub(crate) fn cut_short(mut self) -> Self {
        self.cut = true;
        self
    }
}

/// One request the loopback server received.
#[derive(Debug, Clone)]
pub(crate) struct Seen {
    pub method: String,
    /// Percent-decoded where the path carries a model id (":").
    pub path: String,
    headers: Vec<(String, String)>,
    pub body: Value,
}

impl Seen {
    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }
}

/// A loopback stand-in for a provider's API: it answers one request per
/// reply, in order, and keeps what each request carried.
pub(crate) struct Loopback {
    pub base: String,
    seen: Arc<Mutex<Vec<Seen>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Loopback {
    /// The requests received so far, in order.
    pub(crate) fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
}

impl Drop for Loopback {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub(crate) async fn serve(replies: Vec<Reply>) -> Loopback {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let kept = seen.clone();
    let task = tokio::spawn(async move {
        for reply in replies {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0; 16 * 1024];
            let (head_end, length) = loop {
                let count = stream.read(&mut buffer).await.unwrap();
                request.extend_from_slice(&buffer[..count]);
                if let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&request[..end]).to_string();
                    let length = head.lines().find_map(|line| line.to_lowercase().strip_prefix("content-length:").map(|n| n.trim().parse::<usize>().unwrap())).unwrap_or(0);
                    if request.len() >= end + 4 + length {
                        break (end, length);
                    }
                }
                assert!(count > 0, "the request ended early");
            };
            let head = String::from_utf8_lossy(&request[..head_end]).to_string();
            let mut lines = head.lines();
            let first = lines.next().unwrap_or_default().to_string();
            let mut parts = first.split(' ');
            let method = parts.next().unwrap_or_default().to_string();
            let path = parts.next().unwrap_or_default().replace("%3A", ":").replace("%3a", ":");
            let headers = lines.filter_map(|line| line.split_once(':').map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))).collect();
            let body_bytes = &request[head_end + 4..head_end + 4 + length];
            let body = serde_json::from_slice(body_bytes).unwrap_or_else(|_| Value::String(String::from_utf8_lossy(body_bytes).to_string()));
            kept.lock().unwrap().push(Seen { method, path, headers, body });

            let reason = if reply.status < 400 { "OK" } else { "Error" };
            let announced = if reply.cut { reply.body.len() + 64 } else { reply.body.len() };
            let mut out = format!("HTTP/1.1 {} {reason}\r\n", reply.status);
            for (name, value) in &reply.headers {
                out.push_str(&format!("{name}: {value}\r\n"));
            }
            out.push_str(&format!("Content-Length: {announced}\r\nConnection: close\r\n\r\n"));
            let _ = stream.write_all(out.as_bytes()).await;
            let _ = stream.write_all(&reply.body).await;
            let _ = stream.flush().await;
            let _ = stream.shutdown().await;
        }
    });
    Loopback { base, seen, task }
}

/// The chat window: every event a turn emits, in order.
#[derive(Default)]
pub(crate) struct Window(Mutex<Vec<(String, Value)>>);

impl ScopedEmitter for Window {
    fn emit<S: serde::Serialize + Clone>(&self, event: &str, payload: S) -> tauri::Result<()> {
        self.0.lock().unwrap().push((event.to_string(), serde_json::to_value(payload).unwrap()));
        Ok(())
    }
}

/// What one turn did.
pub(crate) struct Turn {
    pub reply: Result<String, String>,
    pub window: Vec<(String, Value)>,
    /// What went to the voice: "text: ..." chunks and "narrate: ..." lines.
    pub voice: Vec<String>,
    pub ledger: SideEffectLedger,
}

impl Turn {
    /// The events, with each payload, as `name payload` lines.
    pub(crate) fn window_lines(&self) -> Vec<String> {
        self.window.iter().map(|(name, payload)| format!("{name} {payload}")).collect()
    }
}

/// One chat turn through `send_one`, as chat sends it: under the chat
/// feature, with a voice channel, and the approval card answered `approve`.
pub(crate) async fn run_turn(router: &AiRouter, entry: ProviderChainEntry, messages: &[(&str, &str)], db: &crate::db::Database, workload: Workload, approve: bool) -> Turn {
    run_turn_as(router, entry, messages, db, workload, approve, cost::Feature::Chat, false).await
}

/// [`run_turn`] under another feature, with tools turned off when
/// `tools_off` (as the briefing's classification sends it).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn run_turn_as(router: &AiRouter, entry: ProviderChainEntry, messages: &[(&str, &str)], db: &crate::db::Database, workload: Workload, approve: bool, feature: cost::Feature, tools_off: bool) -> Turn {
    let window = Window::default();
    let (tx, mut rx) = tokio::sync::mpsc::channel(256);
    let ledger = SideEffectLedger::new();
    let auth = Arc::new(crate::auth::google::GoogleAuth::new_empty());
    let messages = messages.iter().map(|(role, text)| (role.to_string(), text.to_string())).collect();
    let reply = crate::chat_session::TOOL_EXECUTION_DISABLED
        .scope(tools_off, crate::tool_approval::TEST_ANSWER.scope(approve, cost::with_feature(feature, router.send_one(entry, messages, db, &auth, &window, Some(tx), workload, &ledger))))
        .await;
    let mut voice = Vec::new();
    while let Ok(command) = rx.try_recv() {
        voice.push(match command {
            TtsCommand::TextChunk(text) => format!("text: {text}"),
            TtsCommand::Narrate(text) => format!("narrate: {text}"),
            TtsCommand::Done => "done".to_string(),
        });
    }
    let window = window.0.into_inner().unwrap();
    Turn { reply, window, voice, ledger }
}

/// A stored usage row.
#[derive(Debug, PartialEq)]
pub(crate) struct Row {
    pub provider: String,
    pub feature: String,
    pub model: String,
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub cost: Option<i64>,
    pub price_unknown: bool,
    pub registry_version: i64,
}

// The whole module is test only; the attribute repeats it for the usage
// guard (ai/usage.rs), which reads each file's text for code outside tests.
#[cfg(test)]
pub(crate) fn rows(db: &crate::db::Database) -> Vec<Row> {
    let conn = db.conn.lock().unwrap();
    let mut stmt = conn
        .prepare("SELECT provider, feature, model_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, usd_cost_micro, price_unknown, registry_version FROM inference_metrics ORDER BY rowid")
        .unwrap();
    let rows = stmt
        .query_map([], |r| {
            Ok(Row {
                provider: r.get(0)?,
                feature: r.get(1)?,
                model: r.get(2)?,
                input: r.get(3)?,
                output: r.get(4)?,
                cache_read: r.get(5)?,
                cache_write: r.get(6)?,
                cost: r.get(7)?,
                price_unknown: r.get::<_, i64>(8)? != 0,
                registry_version: r.get(9)?,
            })
        })
        .unwrap();
    rows.map(|r| r.unwrap()).collect()
}

/// The row a priced cloud request of these figures is stored as.
#[allow(clippy::too_many_arguments)]
pub(crate) fn priced_row(provider: &str, feature: &str, model: &str, requests: &[(i64, i64, i64, i64)]) -> Row {
    let registry = crate::ai::registry::current();
    let mut row = Row { provider: provider.into(), feature: feature.into(), model: model.into(), input: 0, output: 0, cache_read: 0, cache_write: 0, cost: Some(0), price_unknown: false, registry_version: registry.version as i64 };
    for &(input, output, cache_read, cache_write) in requests {
        row.input += input;
        row.output += output;
        row.cache_read += cache_read;
        row.cache_write += cache_write;
        match registry.usd_cost_micro(provider, model, input, output, cache_read, cache_write) {
            Some(micro) => row.cost = row.cost.map(|sum| sum + micro),
            None => {
                row.cost = None;
                row.price_unknown = true;
            }
        }
    }
    row
}

/// The system prompt a chat request carries: the app's prompt, with the
/// per-request part (the time) after the cacheable part.
pub(crate) fn assert_app_system_prompt(text: &str) {
    let cacheable = tools::build_cacheable_system_prompt();
    assert!(text.starts_with(&format!("{cacheable}\n\n")), "the system prompt starts with the cacheable prompt");
    assert!(text.contains("Current local time: "), "the per-request part follows");
}

pub(crate) fn memories(db: &crate::db::Database) -> Vec<String> {
    let conn = db.conn.lock().unwrap();
    let mut stmt = conn.prepare("SELECT content FROM user_memory ORDER BY id").unwrap();
    let rows = stmt.query_map([], |r| r.get(0)).unwrap();
    rows.map(|r| r.unwrap()).collect()
}

fn fallback(db: &crate::db::Database) -> String {
    tools::tool_limit_fallback(&tools::read_language_pref(db)).to_string()
}

/// The sentence a turn ends with when a round's calls were refused.
fn refusal_sentence(db: &crate::db::Database) -> String {
    crate::ai::provider::refused_sentence(crate::ai::bedrock::UiLanguage::read(db))
}

const SKIPPED: &str = "Skipped: already executed this tool with these arguments in this batch.";
const REMEMBER_ARGS: &str = r#"{"content":"Kenny is my accountant"}"#;
/// A different fact, for a call that must not run.
const DENTIST_ARGS: &str = r#"{"content":"Kenny is my dentist"}"#;

fn status(text: &str, phase: &str) -> String {
    format!("chat-status {}", json!({"status": text, "phase": phase}))
}

fn running(label: &str, detail: Value) -> String {
    format!("chat-status {}", json!({"status": format!("Running: {label}"), "detail": detail, "phase": "acting"}))
}

fn token(text: &str) -> String {
    format!("chat-token {}", json!({"token": text, "done": false}))
}

fn token_done() -> String {
    format!("chat-token {}", json!({"token": "", "done": true}))
}

fn tool_call(name: &str) -> String {
    format!("chat-tool-call {}", json!({"tool_name": name}))
}

fn planning(name: &str) -> String {
    status(&format!("Planning: {}", tools::tool_status_label(name)), "planning")
}

/// The result a remember call returns once the user allowed it.
async fn remembered(content: &str) -> String {
    let db = crate::db::test_database();
    let auth = Arc::new(crate::auth::google::GoogleAuth::new_empty());
    let args = json!({"content": content}).to_string();
    crate::tool_approval::TEST_ANSWER.scope(true, tools::execute_tool("remember", &args, &db, &auth, &SideEffectLedger::new())).await
}

// ---------------------------------------------------------------------------
// OpenAI (api.openai.com) and OpenAI-compatible services
// ---------------------------------------------------------------------------

mod openai_wire {
    use super::*;

    fn official() -> ProviderChainEntry {
        ProviderChainEntry { position: 0, provider_type: "openai".into(), endpoint_id: None, model_id: None, enabled: true, base_url: None }
    }

    fn router() -> AiRouter {
        let mut router = AiRouter::new("gemini_primary");
        router.set_openai_key("sk-fixture-openai-not-real");
        router
    }

    /// The body with the system prompt and the tool list checked and
    /// replaced by markers.
    fn marked(body: &Value, tools_sent: bool) -> Value {
        let mut body = body.clone();
        let system = &body["messages"][0];
        assert_eq!(system["role"], "system");
        assert_app_system_prompt(system["content"].as_str().unwrap());
        body["messages"][0]["content"] = json!("<system>");
        if tools_sent {
            assert_eq!(body["tools"], json!(openai_tools()), "every tool, in OpenAI's function format");
            body["tools"] = json!("<tools>");
        }
        body
    }

    /// A Responses body with the developer message and the tool list
    /// checked and replaced by markers. For a model that takes a cache
    /// breakpoint the message must be two blocks, the breakpoint exactly
    /// {"mode": "explicit"} on the first and none of any shape on the
    /// second; for any other model it must be one string.
    fn marked_input(body: &Value) -> Value {
        let mut body = body.clone();
        let developer = &body["input"][0];
        assert_eq!(developer["role"], "developer");
        let model = body["model"].as_str().unwrap();
        let text = if crate::ai::openai_responses::supports_cache_breakpoint(model) {
            let blocks = developer["content"].as_array().unwrap_or_else(|| panic!("{model} takes a cache breakpoint: the developer message in blocks"));
            assert_eq!(blocks.len(), 2, "the static rules, then the request's own part");
            assert_eq!(blocks[0]["prompt_cache_breakpoint"], json!({"mode": "explicit"}), "the breakpoint ends the static rules");
            assert!(blocks[1].get("prompt_cache_breakpoint").is_none(), "and only them: {}", blocks[1]);
            blocks.iter().map(|block| block["text"].as_str().unwrap()).collect::<String>()
        } else {
            developer["content"].as_str().unwrap_or_else(|| panic!("{model} takes no cache breakpoint: the developer message as one string")).to_string()
        };
        assert_app_system_prompt(&text);
        body["input"][0]["content"] = json!("<system>");
        assert_eq!(body["tools"], json!(responses_tools()), "every tool, in the Responses function format");
        body["tools"] = json!("<tools>");
        body
    }

    pub(crate) fn openai_tools() -> Vec<Value> {
        tools::get_tool_definitions().iter().map(|t| json!({"type": "function", "function": {"name": t.name, "description": t.description, "parameters": t.parameters}})).collect()
    }

    pub(crate) fn responses_tools() -> Vec<Value> {
        tools::get_tool_definitions().iter().map(|t| json!({"type": "function", "name": t.name, "description": t.description, "parameters": t.parameters, "strict": false})).collect()
    }

    // The Responses stream, as OpenAI's streaming reference shows it.

    /// A piece of the text of the message at `index`.
    pub(crate) fn delta(index: u64, text: &str) -> Value {
        json!({"type": "response.output_text.delta", "item_id": format!("msg_{index}"), "output_index": index, "content_index": 0, "delta": text})
    }

    pub(crate) fn message_item(index: u64, text: &str) -> Value {
        json!({"type": "message", "id": format!("msg_{index}"), "role": "assistant", "status": "completed", "content": [{"type": "output_text", "text": text, "annotations": []}]})
    }

    /// The finished item at `index`.
    pub(crate) fn item_done(index: u64, item: Value) -> Value {
        json!({"type": "response.output_item.done", "output_index": index, "item": item})
    }

    /// A message at `index`: its text in `pieces`, then the finished item.
    pub(crate) fn says(index: u64, pieces: &[&str]) -> Vec<Value> {
        let mut events: Vec<Value> = pieces.iter().map(|piece| delta(index, piece)).collect();
        events.push(item_done(index, message_item(index, &pieces.concat())));
        events
    }

    pub(crate) fn call_item(index: u64, call_id: &str, name: &str, arguments: &str) -> Value {
        json!({"type": "function_call", "id": format!("fc_{index}"), "call_id": call_id, "name": name, "arguments": arguments, "status": "completed"})
    }

    /// A call at `index` as it streams, before its item is finished: added,
    /// its arguments in `pieces`, and the arguments done.
    pub(crate) fn call_streams(index: u64, call_id: &str, name: &str, pieces: &[&str]) -> Vec<Value> {
        let id = format!("fc_{index}");
        let mut events = vec![json!({"type": "response.output_item.added", "output_index": index, "item": {"type": "function_call", "id": id, "call_id": call_id, "name": name, "arguments": "", "status": "in_progress"}})];
        events.extend(pieces.iter().map(|piece| json!({"type": "response.function_call_arguments.delta", "item_id": id, "output_index": index, "delta": piece})));
        events.push(json!({"type": "response.function_call_arguments.done", "item_id": id, "output_index": index, "arguments": pieces.concat()}));
        events
    }

    /// A whole call at `index`, its arguments in `pieces`.
    pub(crate) fn call_in_pieces(index: u64, call_id: &str, name: &str, pieces: &[&str]) -> Vec<Value> {
        let mut events = call_streams(index, call_id, name, pieces);
        events.push(item_done(index, call_item(index, call_id, name, &pieces.concat())));
        events
    }

    pub(crate) fn call(index: u64, call_id: &str, name: &str, arguments: &str) -> Vec<Value> {
        call_in_pieces(index, call_id, name, &[arguments])
    }

    pub(crate) fn usage(input: i64, output: i64, cached: i64, written: i64) -> Value {
        json!({
            "input_tokens": input,
            "input_tokens_details": {"cached_tokens": cached, "cache_write_tokens": written, "cache_write_tokens_details": {"ttl_30m_tokens": written, "ttl_12h_tokens": 0}},
            "output_tokens": output,
            "output_tokens_details": {"reasoning_tokens": 0},
            "total_tokens": input + output
        })
    }

    /// The last event of a finished reply.
    pub(crate) fn completed(usage: Value) -> Value {
        json!({"type": "response.completed", "response": {"id": "resp_1", "object": "response", "status": "completed", "usage": usage}})
    }

    /// The last event of a reply cut short for `reason`.
    pub(crate) fn incomplete(reason: &str, usage: Value) -> Value {
        json!({"type": "response.incomplete", "response": {"id": "resp_1", "object": "response", "status": "incomplete", "incomplete_details": {"reason": reason}, "usage": usage}})
    }

    /// One streamed reply: the events of `parts` in order, then `last`.
    pub(crate) fn responses(parts: Vec<Vec<Value>>, last: Value) -> Reply {
        let mut events: Vec<Value> = parts.into_iter().flatten().collect();
        events.push(last);
        Reply::responses_sse(&events)
    }

    fn text_reply() -> Reply {
        responses(vec![says(0, &["Hel", "lo."])], completed(usage(1200, 30, 1000, 150)))
    }

    /// The items of a request's input of one type.
    fn items_of<'a>(body: &'a Value, kind: &str) -> Vec<&'a Value> {
        body["input"].as_array().unwrap().iter().filter(|item| item["type"] == kind).collect()
    }

    /// A plain answer: the request, the streamed tokens, the voice, one
    /// priced row with the cache reads and writes.
    #[tokio::test]
    async fn a_text_turn() {
        let server = serve(vec![text_reply()]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Hi"), ("assistant", "  "), ("user", "What is on today?")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hello."));

        let seen = server.seen();
        assert_eq!(seen.len(), 1);
        assert_eq!((seen[0].method.as_str(), seen[0].path.as_str()), ("POST", "/v1/responses"));
        assert_eq!(seen[0].header("authorization"), Some("Bearer sk-fixture-openai-not-real"));
        assert_eq!(seen[0].header("content-type"), Some("application/json"));
        let model = crate::ai::models::openai_default();
        assert_eq!(
            marked_input(&seen[0].body),
            json!({
                "model": model,
                "input": [{"role": "developer", "content": "<system>"}, {"role": "user", "content": "Hi"}, {"role": "user", "content": "What is on today?"}],
                "tools": "<tools>",
                "max_output_tokens": 4096,
                "reasoning": {"effort": "none"},
                "store": false,
                "stream": true
            })
        );
        assert_eq!(turn.window_lines(), vec![status("Composing response...", "responding"), token("Hel"), token("lo."), token_done()]);
        assert_eq!(turn.voice, vec!["text: Hel", "text: lo."]);
        assert_eq!(rows(&db), vec![priced_row("openai", "chat", &model, &[(1200, 30, 1000, 150)])]);
        assert_eq!(turn.ledger.count(), 0);
    }

    /// A tool round: the call streams in pieces, the same call twice runs
    /// once, the approval card is answered, the round's items and the
    /// results go back after the first request's input, unchanged, and the
    /// turn is one row under tools.
    #[tokio::test]
    async fn a_tool_turn() {
        let server = serve(vec![
            responses(vec![call_in_pieces(0, "call_1", "remember", &["{\"content\":", "\"Kenny is my accountant\"}"]), call(1, "call_2", "remember", REMEMBER_ARGS)], completed(usage(100, 10, 0, 0))),
            responses(vec![says(0, &["Saved."])], completed(usage(150, 5, 0, 0))),
        ])
        .await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        assert_eq!(memories(&db), vec!["Kenny is my accountant"]);
        assert_eq!(turn.ledger.count(), 1, "the call that ran is in the ledger");

        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        let result = remembered("Kenny is my accountant").await;
        let second = marked_input(&seen[1].body);
        assert_eq!(second["tool_choice"], Value::Null, "not the last round");
        assert_eq!(
            second["input"],
            json!([
                {"role": "developer", "content": "<system>"},
                {"role": "user", "content": "Remember Kenny is my accountant"},
                call_item(0, "call_1", "remember", REMEMBER_ARGS),
                call_item(1, "call_2", "remember", REMEMBER_ARGS),
                {"type": "function_call_output", "call_id": "call_1", "output": result},
                {"type": "function_call_output", "call_id": "call_2", "output": SKIPPED}
            ])
        );
        let first = seen[0].body["input"].as_array().unwrap();
        assert_eq!(&seen[1].body["input"].as_array().unwrap()[..first.len()], &first[..], "the first request's input, unchanged");
        assert_eq!(
            turn.window_lines(),
            vec![
                planning("remember"),
                tool_call("remember"),
                planning("remember"),
                tool_call("remember"),
                running(tools::tool_status_label("remember"), json!(tools::tool_status_detail("remember", REMEMBER_ARGS))),
                status("Reviewing tool results...", "thinking"),
                status("Composing response...", "responding"),
                token("Saved."),
                token_done(),
            ]
        );
        assert_eq!(turn.voice, vec![format!("narrate: {}", tools::tool_voice_narration("remember", &tools::read_language_pref(&db))), "text: Saved.".into()]);
        let model = crate::ai::models::openai_default();
        assert_eq!(rows(&db), vec![priced_row("openai", "tools", &model, &[(100, 10, 0, 0), (150, 5, 0, 0)])]);
    }

    /// A declined approval: the tool does not run, and the model is told.
    #[tokio::test]
    async fn a_declined_tool() {
        let server = serve(vec![
            responses(vec![call(0, "call_1", "remember", REMEMBER_ARGS)], completed(Value::Null)),
            responses(vec![says(0, &["Not saved."])], completed(Value::Null)),
        ])
        .await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Not saved."));
        assert!(memories(&db).is_empty());
        let seen = server.seen();
        let outputs = items_of(&seen[1].body, "function_call_output");
        assert_eq!(outputs.len(), 1);
        assert_eq!(outputs[0]["call_id"], "call_1");
        let refusal = outputs[0]["output"].as_str().unwrap();
        assert!(refusal.starts_with("The user did not allow remember"), "{refusal}");
        // A reply without usage figures is stored as a row of zeros.
        let model = crate::ai::models::openai_default();
        assert_eq!(rows(&db), vec![priced_row("openai", "tools", &model, &[(0, 0, 0, 0), (0, 0, 0, 0)])]);
    }

    /// The last allowed round sends tool_choice none, and a call the model
    /// still asks for there is not run: the turn ends with the fallback.
    #[tokio::test]
    async fn the_last_round() {
        let _registry = crate::ai::registry::test_override::with(|r| r.providers.iter_mut().find(|p| p.id == "openai").unwrap().limits.max_tool_rounds = Some(2));
        let asks = |id: &str, args: &str| responses(vec![call(0, id, "remember", args)], completed(Value::Null));
        let server = serve(vec![asks("call_1", REMEMBER_ARGS), asks("call_2", DENTIST_ARGS)]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply, Ok(fallback(&db)));
        assert_eq!(memories(&db), vec!["Kenny is my accountant"], "the last round runs no tool");
        assert_eq!(turn.ledger.count(), 1, "the last round runs no tool");
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].body.get("tool_choice"), None);
        assert_eq!(seen[1].body["tool_choice"], "none");
        // Every round, the last one included, sends the developer message
        // in the model's shape.
        for request in &seen {
            marked_input(&request.body);
        }
        assert_eq!(turn.window_lines().last().unwrap(), &token_done());
    }

    /// A refused request: the status and the body in the error, which the
    /// router turns into the error card; nothing stored.
    #[tokio::test]
    async fn a_refused_request() {
        let server = serve(vec![Reply::json(401, json!({"error": {"message": "Incorrect API key provided", "code": "invalid_api_key"}}))]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(
            turn.reply,
            Err(format!("OpenAI API error 401 Unauthorized: {}", json!({"error": {"message": "Incorrect API key provided", "code": "invalid_api_key"}})))
        );
        assert_eq!(server.seen().len(), 1);
        assert!(rows(&db).is_empty());
        assert!(turn.window.is_empty());
    }

    /// A 503 is sent once more after the wait the service asks for, on the
    /// same model; a second 503 ends the turn.
    #[tokio::test]
    async fn a_busy_service_is_asked_once_more() {
        let busy = || Reply::json(503, json!({"error": {"message": "overloaded"}})).header("Retry-After", "0");
        let server = serve(vec![busy(), busy()]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply, Err(format!("OpenAI API error 503 Service Unavailable: {}", json!({"error": {"message": "overloaded"}}))));
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].body, seen[1].body, "the same request");

        let server = serve(vec![busy(), text_reply()]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let turn = run_turn(&router(), official(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hello."));
    }

    /// A stream that breaks off: the window goes idle and the error names a
    /// stream error. Responses reports usage only in its last event, so a
    /// stream cut before it has nothing to store.
    #[tokio::test]
    async fn a_broken_stream() {
        let body = format!("event: response.output_text.delta\ndata: {}\n\n", delta(0, "Hel"));
        let server = serve(vec![Reply::raw(200, "text/event-stream", body.into_bytes()).cut_short()]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        let error = turn.reply.clone().unwrap_err();
        assert!(error.starts_with("Stream error: "), "{error}");
        assert_eq!(turn.window_lines().last().unwrap(), &format!("chat-state {}", json!({"state": "idle"})));
        assert!(rows(&db).is_empty());
    }

    /// A stream that ends without its last event broke off, though the
    /// connection closed cleanly (D2); a `[DONE]` line is skipped.
    #[tokio::test]
    async fn a_stream_without_its_last_event_broke_off() {
        let server = serve(vec![Reply::openai_sse(&says(0, &["Hel"]))]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let logged = crate::test_log::capture(|| async {
            let turn = run_turn(&router(), official(), &[("user", "Hi")], &db, Workload::Tools, false).await;
            assert_eq!(turn.reply, Err("Stream error: the reply ended before it finished".to_string()));
            assert_eq!(turn.window_lines().last().unwrap(), &format!("chat-state {}", json!({"state": "idle"})));
        })
        .await;
        assert!(!logged.iter().any(|line| line.contains("did not parse")), "[DONE] is skipped, not an event that did not parse: {logged:?}");

        let mut events = says(0, &["Hello."]);
        events.push(completed(Value::Null));
        let server = serve(vec![Reply::openai_sse(&events)]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let turn = run_turn(&router(), official(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hello."), "a [DONE] after the last event is skipped");
    }

    /// An error in the stream ends the turn with the event, idle, and what
    /// it billed; the log carries the error's code only.
    #[tokio::test]
    async fn an_error_in_the_stream_ends_the_turn() {
        let failed = json!({"type": "response.failed", "response": {"id": "resp_1", "status": "failed", "error": {"code": "server_error", "message": "The model failed on Kenny's invoice"}, "usage": usage(40, 2, 0, 0)}});
        let error = json!({"type": "error", "code": "rate_limit_exceeded", "message": "Slow down on Kenny's invoice", "param": null});
        for (event, code, figures) in [(failed, "server_error", Some((40, 2, 0, 0))), (error, "rate_limit_exceeded", None)] {
            let server = serve(vec![responses(vec![says(0, &["Hel"])], event.clone())]).await;
            let _base = point_at(&format!("{}/v1", server.base));
            let db = crate::db::test_database();
            let logged = crate::test_log::capture(|| async {
                let turn = run_turn(&router(), official(), &[("user", "Hi")], &db, Workload::Tools, false).await;
                assert_eq!(turn.reply, Err(format!("OpenAI stream error: {}", json!({"error": {"code": code}}))));
                assert_eq!(turn.window_lines().last().unwrap(), &format!("chat-state {}", json!({"state": "idle"})));
            })
            .await;
            assert!(logged.contains(&format!("OpenAI stream error: {code}")), "{logged:?}");
            assert!(!logged.iter().any(|line| line.contains("Kenny")), "{logged:?}");
            let model = crate::ai::models::openai_default();
            let stored: Vec<Row> = figures.map(|figures| priced_row("openai", "chat", &model, &[figures])).into_iter().collect();
            assert_eq!(rows(&db), stored);
        }
    }

    fn compat(base: &str, model: Option<&str>) -> ProviderChainEntry {
        ProviderChainEntry { position: 0, provider_type: "openai".into(), endpoint_id: None, model_id: model.map(str::to_string), enabled: true, base_url: Some(base.to_string()) }
    }

    /// A compatible service: its own address, `max_tokens` and no reasoning
    /// field, its provider id in the row, calls without an index slotted by
    /// id (Gemini's compatible endpoint), and their extra content sent back.
    #[tokio::test]
    async fn a_compatible_service() {
        let server = serve(vec![
            Reply::openai_sse(&[
                json!({"choices": [{"delta": {"tool_calls": [{"id": "c1", "type": "function", "function": {"name": "remember", "arguments": REMEMBER_ARGS}, "extra_content": {"google": {"thought_signature": "sig-1"}}}]}}]}),
                json!({"choices": [{"delta": {"tool_calls": [{"id": "c2", "type": "function", "function": {"name": "list_memories", "arguments": "{}"}}]}, "finish_reason": "stop"}]}),
                json!({"choices": [], "usage": {"prompt_tokens": 70, "completion_tokens": 7}}),
            ]),
            Reply::openai_sse(&[json!({"choices": [{"delta": {"content": "Done."}, "finish_reason": "stop"}]})]),
        ])
        .await;
        let base = format!("{}/v1", server.base);
        let mut router = AiRouter::new("gemini_primary");
        router.set_compat_key(&base, "sk-fixture-compat-not-real");
        let db = crate::db::test_database();
        let turn = run_turn(&router, compat(&base, Some("unlisted-chat-1")), &[("user", "Remember Kenny")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Done."));
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].path, "/v1/chat/completions");
        assert_eq!(seen[0].header("authorization"), Some("Bearer sk-fixture-compat-not-real"));
        let first = marked(&seen[0].body, true);
        assert_eq!(
            first,
            json!({
                "model": "unlisted-chat-1",
                "messages": [{"role": "system", "content": "<system>"}, {"role": "user", "content": "Remember Kenny"}],
                "tools": "<tools>",
                "max_tokens": 4096,
                "stream": true,
                "stream_options": {"include_usage": true}
            })
        );
        let calls = &seen[1].body["messages"][2]["tool_calls"];
        assert_eq!(calls[0]["id"], "c1");
        assert_eq!(calls[0]["extra_content"], json!({"google": {"thought_signature": "sig-1"}}));
        assert_eq!(calls[1]["id"], "c2");
        assert_eq!(calls[1]["function"]["name"], "list_memories");
        assert_eq!(seen[1].body["messages"][4]["tool_call_id"], "c2");
        assert_eq!(memories(&db), vec!["Kenny is my accountant"]);
        let provider = cost::provider_id("openai", Some(&base));
        assert_eq!(rows(&db), vec![priced_row(&provider, "tools", "unlisted-chat-1", &[(70, 7, 0, 0), (0, 0, 0, 0)])]);
    }

    /// A compatible service needs a chosen model; its errors carry its name.
    #[tokio::test]
    async fn a_compatible_service_without_a_model_or_refusing() {
        let server = serve(vec![Reply::json(400, json!({"error": {"message": "bad model"}}))]).await;
        let base = format!("{}/v1", server.base);
        let mut router = AiRouter::new("gemini_primary");
        router.set_compat_key(&base, "sk-fixture-compat-not-real");
        let db = crate::db::test_database();
        let turn = run_turn(&router, compat(&base, None), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply, Err(format!("尚未為 {} 選擇模型，請在設定中選擇。", compat::label(&base))));
        assert!(server.seen().is_empty());
        let turn = run_turn(&router, compat(&base, Some("unlisted-chat-1")), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply, Err(format!("{} API error 400 Bad Request: {}", compat::label(&base), json!({"error": {"message": "bad model"}}))));
        assert!(rows(&db).is_empty());
    }

    /// OpenAI's own address, as an "Other service" row may hold it.
    const OPENAI_ITSELF: &str = "https://api.openai.com/v1";

    /// An "Other service" row at OpenAI's own address is api.openai.com
    /// (review finding 1): its chat turn goes to the Responses API with
    /// `store: false` and the key that row saved, and is stored under that
    /// row's provider id, as before. Any other address is a compatible
    /// service on Chat Completions (`a_compatible_service`).
    #[tokio::test]
    async fn an_other_service_row_at_openais_own_address_is_openai() {
        let row = |base: Option<&str>| ProviderChainEntry { base_url: base.map(str::to_string), ..official() };
        for (base, itself) in [
            (None, true),
            (Some(OPENAI_ITSELF), true),
            (Some("https://api.openai.com"), true),
            (Some("https://api.moonshot.ai/v1"), false),
            (Some("https://dashscope-intl.aliyuncs.com/compatible-mode/v1"), false),
            (Some("https://openai-proxy.example.com/v1"), false),
            (Some("https://api.openai.com.example.net/v1"), false),
            (Some("http://127.0.0.1:9/v1"), false),
        ] {
            assert_eq!(crate::ai::is_openai_itself(&row(base)), itself, "{base:?}");
        }
        let server = serve(vec![text_reply()]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let mut router = AiRouter::new("gemini_primary");
        router.set_compat_key(OPENAI_ITSELF, "sk-fixture-row-not-real");
        let db = crate::db::test_database();
        let model = crate::ai::models::openai_default();
        let turn = run_turn(&router, compat(OPENAI_ITSELF, Some(&model)), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hello."));
        let seen = server.seen();
        assert_eq!(seen.len(), 1);
        assert_eq!((seen[0].path.as_str(), seen[0].header("authorization")), ("/v1/responses", Some("Bearer sk-fixture-row-not-real")));
        assert_eq!((&seen[0].body["model"], &seen[0].body["store"]), (&json!(model), &json!(false)));
        assert_eq!(rows(&db), vec![priced_row("compat:api.openai.com", "chat", &model, &[(1200, 30, 1000, 150)])]);
    }

    /// The Settings test of an "Other service" at OpenAI's own address goes
    /// where that row's requests go: the Responses API with `store: false`
    /// and the pasted key, set on the candidate router as `choose_ai` sets
    /// it. A compatible service's plain request still goes to Chat
    /// Completions as `chat_completions_body` builds it, whose bytes
    /// `openai::tests::a_compatible_service_is_sent_the_same_bytes` freezes.
    #[tokio::test]
    async fn plain_requests_at_openais_own_address_are_openai() {
        use crate::ai::complete::{complete, Request};
        let server = serve(vec![
            Reply::json(200, json!({"output": [message_item(0, "OK")], "usage": usage(10, 1, 0, 0)})),
            Reply::json(200, json!({"choices": [{"message": {"content": "{}"}}], "usage": {"prompt_tokens": 9, "completion_tokens": 1}})),
        ])
        .await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let model = crate::ai::models::openai_default();
        let mut router = AiRouter::new("gemini_primary");
        router.set_compat_key(OPENAI_ITSELF, "sk-fixture-row-not-real");
        router.set_provider_chain(vec![compat(OPENAI_ITSELF, Some(&model))]);
        let settings_test = Request { system: "", user: "Reply with the single word OK.", json: false, max_tokens: 1_024, feature: cost::Feature::Other };
        assert_eq!(complete(&router, &db, settings_test).await.map(|done| done.text), Ok("OK".to_string()));
        let compatible = format!("{}/v1", server.base);
        router.set_compat_key(&compatible, "sk-fixture-compat-not-real");
        router.set_provider_chain(vec![compat(&compatible, Some("kimi-k2"))]);
        let sort = Request { system: "Sort this.", user: "From: a@example.com", json: true, max_tokens: 300, feature: cost::Feature::Other };
        complete(&router, &db, Request { ..sort }).await.unwrap();
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!((seen[0].path.as_str(), seen[0].header("authorization")), ("/v1/responses", Some("Bearer sk-fixture-row-not-real")));
        assert_eq!(seen[0].body, json!({"model": model, "input": [{"role": "user", "content": "Reply with the single word OK."}], "max_output_tokens": 1024, "store": false}));
        assert_eq!((seen[1].path.as_str(), seen[1].header("authorization")), ("/v1/chat/completions", Some("Bearer sk-fixture-compat-not-real")));
        assert_eq!(seen[1].body, crate::ai::openai::chat_completions_body("kimi-k2", &sort));
        let providers: Vec<String> = rows(&db).into_iter().map(|row| row.provider).collect();
        assert_eq!(providers, ["compat:api.openai.com".to_string(), cost::provider_id("openai", Some(&compatible))]);
    }

    /// Calls in a reply cut off by the length limit may be half written:
    /// they do not run, and the text so far is the answer, with the
    /// sentence that nothing was done (R3-m2).
    #[tokio::test]
    async fn calls_cut_off_by_the_length_limit_do_not_run() {
        let server = serve(vec![responses(vec![says(0, &["Let me save that."]), call(1, "call_1", "remember", REMEMBER_ARGS)], incomplete("max_output_tokens", usage(100, 10, 0, 0)))]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply, Ok(format!("Let me save that.\n\n{}", refusal_sentence(&db))));
        assert_eq!(turn.ledger.count(), 0);
        assert!(memories(&db).is_empty());
        assert_eq!(server.seen().len(), 1);
    }

    /// A reply cut short for another reason keeps OpenAI's reason: with
    /// nothing said it is an empty reply that names it. A reply that only
    /// refuses says nothing either: its refusal is not shown (D5).
    #[tokio::test]
    async fn a_filtered_or_refusing_reply_is_an_empty_reply() {
        let refusal = vec![
            json!({"type": "response.refusal.delta", "item_id": "msg_0", "output_index": 0, "content_index": 0, "delta": "I can't help with that."}),
            item_done(0, json!({"type": "message", "id": "msg_0", "role": "assistant", "status": "completed", "content": [{"type": "refusal", "refusal": "I can't help with that."}]})),
        ];
        let server = serve(vec![responses(vec![], incomplete("content_filter", Value::Null)), responses(vec![refusal], completed(Value::Null))]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let model = crate::ai::models::openai_default();
        for stop in ["content_filter", "stop"] {
            let turn = run_turn(&router(), official(), &[("user", "Hi")], &db, Workload::Tools, false).await;
            assert_eq!(turn.reply, Err(format!("openai ({model}) returned no text (stop={stop})")));
            assert!(!turn.window_lines().iter().any(|line| line.contains("help with")), "{:?}", turn.window_lines());
        }
    }

    /// A call asked for twice in one reply runs once, and the line for the
    /// one skipped names the tool only, never its arguments (R3-m4).
    #[tokio::test]
    async fn a_skipped_duplicate_is_logged_without_its_arguments() {
        let args = json!({"content": "Kenny's code is QX-7781-MARKER"}).to_string();
        let server = serve(vec![
            responses(vec![call(0, "call_1", "remember", &args), call(1, "call_2", "remember", &args)], completed(Value::Null)),
            responses(vec![says(0, &["Noted."])], completed(Value::Null)),
        ])
        .await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let logged = crate::test_log::capture(|| async {
            let turn = run_turn(&router(), official(), &[("user", "Remember Kenny's code")], &db, Workload::Tools, true).await;
            assert_eq!(turn.reply.as_deref(), Ok("Noted."));
        })
        .await;
        assert_eq!(memories(&db), vec!["Kenny's code is QX-7781-MARKER".to_string()]);
        assert!(logged.contains(&"JARVIS skipping duplicate tool call: remember".to_string()), "{logged:?}");
        assert!(!logged.iter().any(|line| line.contains("MARKER")), "{logged:?}");
    }

    /// The sentence is in the UI language (R3-m2): in 繁體書面語 when the app
    /// is shown in Chinese, whatever language the answers are asked in.
    #[tokio::test]
    async fn the_sentence_is_in_the_ui_language() {
        let server = serve(vec![responses(vec![says(0, &["Let me save that."]), call(1, "call_1", "remember", REMEMBER_ARGS)], incomplete("max_output_tokens", Value::Null))]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        db.conn.lock().unwrap().execute("INSERT OR REPLACE INTO user_preferences (key, value) VALUES ('ui_locale', 'zh-HK'), ('language', 'en')", []).unwrap();
        let turn = run_turn(&router(), official(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Let me save that.\n\n模型提出的操作要求被截斷或不完整，所以沒有執行該項操作。請再試一次，或把要求分開提出。"));
    }

    /// The text a tool round streamed goes back with its calls, as the
    /// items they came in.
    #[tokio::test]
    async fn the_text_of_a_tool_round_goes_back_with_its_calls() {
        let server = serve(vec![
            responses(vec![says(0, &["Let me save that."]), call(1, "call_1", "remember", REMEMBER_ARGS)], completed(Value::Null)),
            responses(vec![says(0, &["Saved."])], completed(Value::Null)),
        ])
        .await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[1].body["input"][2], message_item(0, "Let me save that."));
        assert_eq!(seen[1].body["input"][3], call_item(1, "call_1", "remember", REMEMBER_ARGS));
    }

    /// Reasoning and every other item go back exactly as they came, in
    /// their output order whatever order they finished in, with each
    /// call's result by its call id. Each request's input begins with the
    /// one before it, unchanged: on GPT-6.2 an edit before a reasoning item
    /// drops that reasoning.
    #[tokio::test]
    async fn every_item_goes_back_as_it_came_in_output_order() {
        let reasoning = |n: u64| json!({"type": "reasoning", "id": format!("rs_{n}"), "summary": [], "encrypted_content": format!("ENC-{n}"), "status": null});
        let other = r#"{"content":"Mary is my dentist"}"#;
        let first_round = [
            call_streams(1, "call_a", "remember", &[REMEMBER_ARGS]),
            call_streams(2, "call_b", "remember", &[other]),
            vec![item_done(2, call_item(2, "call_b", "remember", other)), item_done(1, call_item(1, "call_a", "remember", REMEMBER_ARGS)), item_done(0, reasoning(0))],
        ];
        let server = serve(vec![
            responses(first_round.to_vec(), completed(Value::Null)),
            responses(vec![vec![item_done(0, reasoning(1))], call(1, "call_c", "list_tasks", "{}")], completed(Value::Null)),
            responses(vec![vec![item_done(0, reasoning(2))], says(1, &["Done."])], completed(Value::Null)),
        ])
        .await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Remember Kenny and Mary, then list my tasks")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Done."));
        let seen = server.seen();
        assert_eq!(seen.len(), 3);
        let input = |n: usize| seen[n].body["input"].as_array().unwrap().clone();
        for n in 1..3 {
            assert_eq!(input(n)[..input(n - 1).len()], input(n - 1)[..], "request {n} begins with request {}", n - 1);
        }
        let added: Vec<Value> = input(1)[2..].to_vec();
        assert_eq!(added[..3], [reasoning(0), call_item(1, "call_a", "remember", REMEMBER_ARGS), call_item(2, "call_b", "remember", other)]);
        assert_eq!(added[3..].iter().map(|item| (item["type"].clone(), item["call_id"].clone())).collect::<Vec<_>>(), [(json!("function_call_output"), json!("call_a")), (json!("function_call_output"), json!("call_b"))]);
        assert_eq!(input(2)[input(1).len()..input(1).len() + 2], [reasoning(1), call_item(1, "call_c", "list_tasks", "{}")]);
        assert_eq!(memories(&db).len(), 2);
    }

    /// Two calls whose arguments stream interleaved are kept apart by their
    /// position; each call's finished arguments stand over its pieces, and
    /// a call whose item never finished goes back as it streamed.
    #[tokio::test]
    async fn interleaved_calls_are_kept_apart() {
        let other = r#"{"content":"Mary is my dentist"}"#;
        let events = vec![
            json!({"type": "response.output_item.added", "output_index": 0, "item": {"type": "function_call", "id": "fc_0", "call_id": "call_a", "name": "remember", "arguments": "", "status": "in_progress"}}),
            json!({"type": "response.output_item.added", "output_index": 1, "item": {"type": "function_call", "id": "fc_1", "call_id": "call_b", "name": "remember", "arguments": "", "status": "in_progress"}}),
            json!({"type": "response.function_call_arguments.delta", "output_index": 0, "delta": "{\"content\":"}),
            json!({"type": "response.function_call_arguments.delta", "output_index": 1, "delta": "{\"content\":"}),
            json!({"type": "response.function_call_arguments.delta", "output_index": 1, "delta": "\"Mary is my dentist\"}"}),
            json!({"type": "response.function_call_arguments.delta", "output_index": 0, "delta": "\"Kenny is my accountant\"}"}),
            json!({"type": "response.function_call_arguments.done", "output_index": 0, "arguments": "{\"content\": \"Kenny is my accountant\"}"}),
            json!({"type": "response.function_call_arguments.done", "output_index": 1, "arguments": other}),
        ];
        let server = serve(vec![responses(vec![events], completed(Value::Null)), responses(vec![says(0, &["Saved."])], completed(Value::Null))]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Remember Kenny and Mary")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        let mut saved = memories(&db);
        saved.sort();
        assert_eq!(saved, vec!["Kenny is my accountant", "Mary is my dentist"]);
        assert_eq!(turn.window_lines().iter().filter(|line| **line == tool_call("remember")).count(), 2, "each call announced once");
        let seen = server.seen();
        let calls = items_of(&seen[1].body, "function_call");
        assert_eq!(
            calls,
            [
                &json!({"type": "function_call", "call_id": "call_a", "name": "remember", "arguments": "{\"content\": \"Kenny is my accountant\"}"}),
                &json!({"type": "function_call", "call_id": "call_b", "name": "remember", "arguments": other})
            ]
        );
    }

    /// A turn that fails after a tool round stores what the earlier round
    /// was billed, as one row under tools.
    #[tokio::test]
    async fn a_failure_after_a_tool_round_stores_the_earlier_round() {
        let server = serve(vec![
            responses(vec![call(0, "call_1", "remember", REMEMBER_ARGS)], completed(usage(100, 10, 0, 0))),
            Reply::json(400, json!({"error": {"message": "Invalid request", "code": "invalid_request_error"}})),
        ])
        .await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert!(turn.reply.is_err(), "{:?}", turn.reply);
        assert_eq!(turn.ledger.count(), 1);
        let model = crate::ai::models::openai_default();
        assert_eq!(rows(&db), vec![priced_row("openai", "tools", &model, &[(100, 10, 0, 0)])]);
    }

    /// Two different calls in one round both run, and the voice says what
    /// it is doing once.
    #[tokio::test]
    async fn one_narration_per_round() {
        let other = r#"{"content":"Mary is my dentist"}"#;
        let server = serve(vec![
            responses(vec![call(0, "call_1", "remember", REMEMBER_ARGS), call(1, "call_2", "remember", other)], completed(Value::Null)),
            responses(vec![says(0, &["Saved."])], completed(Value::Null)),
        ])
        .await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Remember Kenny and Mary")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        assert_eq!(memories(&db).len(), 2);
        assert_eq!(turn.ledger.count(), 2);
        let narration = tools::tool_voice_narration("remember", &tools::read_language_pref(&db));
        assert_eq!(turn.voice, vec![format!("narrate: {narration}"), "text: Saved.".into()]);
    }

    /// The fallback on an empty last round is shown and spoken in one piece,
    /// as Bedrock did before P07 (P07: on every wire).
    #[tokio::test]
    async fn the_fallback_is_shown_and_spoken() {
        let _registry = crate::ai::registry::test_override::with(|r| r.providers.iter_mut().find(|p| p.id == "openai").unwrap().limits.max_tool_rounds = Some(2));
        let server = serve(vec![responses(vec![call(0, "call_1", "remember", REMEMBER_ARGS)], completed(Value::Null)), responses(vec![], completed(Value::Null))]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        let fallback = fallback(&db);
        assert_eq!(turn.reply.as_ref(), Ok(&fallback));
        let lines = turn.window_lines();
        assert_eq!(&lines[lines.len() - 3..], &[status("Composing response...", "responding"), token(&fallback), token_done()]);
        assert_eq!(turn.voice.last(), Some(&format!("text: {fallback}")));
    }

    /// A reply without usage figures is stored as zeros, and the log says
    /// so, with none of the reply.
    #[tokio::test]
    async fn a_reply_without_usage_figures_is_logged() {
        let server = serve(vec![responses(vec![says(0, &["Your dentist is Mary."])], completed(Value::Null))]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let logged = crate::test_log::capture(|| async {
            run_turn(&router(), official(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        })
        .await;
        let model = crate::ai::models::openai_default();
        assert!(logged.contains(&format!("[openai] no usage figures received for a non-empty response; recording zero tokens (model={model})")), "{logged:?}");
        assert!(!logged.iter().any(|line| line.contains("dentist")), "{logged:?}");
        assert_eq!(rows(&db), vec![priced_row("openai", "chat", &model, &[(0, 0, 0, 0)])]);
    }

    /// A reply with no text, or only an empty piece, and no usage figures
    /// logs no missing usage: the line is for a non-empty response, as on
    /// main (N05).
    #[tokio::test]
    async fn an_empty_reply_without_usage_figures_logs_nothing() {
        let server = serve(vec![responses(vec![], completed(Value::Null)), responses(vec![vec![delta(0, "")]], completed(Value::Null))]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        for _ in 0..2 {
            let logged = crate::test_log::capture(|| async {
                run_turn(&router(), official(), &[("user", "Hi")], &db, Workload::Tools, false).await;
            })
            .await;
            assert!(!logged.iter().any(|line| line.contains("no usage figures")), "{logged:?}");
        }
        assert_eq!(server.seen().len(), 2);
    }

    /// A call that takes no arguments may stream no argument text: it runs.
    #[tokio::test]
    async fn a_call_with_no_argument_text_runs() {
        let server = serve(vec![responses(vec![call(0, "call_1", "list_tasks", "")], completed(Value::Null)), responses(vec![says(0, &["No tasks."])], completed(Value::Null))]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), official(), &[("user", "What are my tasks?")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("No tasks."));
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!(items_of(&seen[1].body, "function_call_output").iter().filter(|item| item["call_id"] == "call_1").count(), 1);
    }

    /// The text of every row of every table, for a search.
    fn database_text(db: &crate::db::Database) -> String {
        let conn = db.conn.lock().unwrap();
        let tables: Vec<String> = conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        let mut text = String::new();
        for table in tables {
            let mut statement = conn.prepare(&format!("SELECT * FROM \"{table}\"")).unwrap();
            let columns = statement.column_count();
            let mut rows = statement.query([]).unwrap();
            while let Some(row) = rows.next().unwrap() {
                for column in 0..columns {
                    if let rusqlite::types::ValueRef::Text(bytes) | rusqlite::types::ValueRef::Blob(bytes) = row.get_ref(column).unwrap() {
                        text.push_str(&String::from_utf8_lossy(bytes));
                        text.push('\n');
                    }
                }
            }
        }
        text
    }

    /// Nothing of a reply reaches the log, the database or the failure
    /// card: not its encrypted reasoning, its response, item and call ids,
    /// an error's message, the partial reply a failed response carries, nor
    /// an event that does not parse. The reasoning goes back to OpenAI only,
    /// in the turn's next request. The turn runs through `run_chosen`, as
    /// the router sends it, so the router's own log line and the card are
    /// read too. The partial reply holds words the router classes errors by
    /// ("（404）", "沒有回覆內容"): the failure is still a plain one, sent
    /// once (review finding 2).
    #[tokio::test]
    async fn no_reply_content_reaches_the_log_the_database_or_the_card() {
        let reasoning = json!({"type": "reasoning", "id": "rs_CANARY", "summary": [], "encrypted_content": "ENC-CANARY"});
        let call = json!({"type": "function_call", "id": "fc_CANARY", "call_id": "call_CANARY", "name": "list_tasks", "arguments": "{}", "status": "completed"});
        let created = json!({"type": "response.created", "response": {"id": "resp_CANARY", "status": "in_progress"}});
        let done = json!({"type": "response.completed", "response": {"id": "resp_CANARY", "status": "completed", "output": [reasoning, call], "usage": usage(100, 10, 40, 20)}});
        let mut first = format!("event: response.created\ndata: {created}\n\n");
        first.push_str("event: response.output_text.delta\ndata: {\"type\": \"response.output_text.delta\", \"delta\": \"MAIL-CANARY\n\n");
        for event in [item_done(0, reasoning.clone()), item_done(1, call.clone()), done] {
            first.push_str(&format!("event: {}\ndata: {event}\n\n", event["type"].as_str().unwrap()));
        }
        let partial = json!([
            {"type": "reasoning", "id": "rs_CANARY_2", "summary": [], "encrypted_content": "ENC-CANARY-2"},
            {"type": "message", "id": "msg_CANARY", "role": "assistant", "status": "incomplete", "content": [{"type": "output_text", "text": "MAIL-CANARY（404）沒有回覆內容", "annotations": []}]}
        ]);
        let failed = json!({"type": "response.failed", "response": {"id": "resp_CANARY_2", "status": "failed", "error": {"code": "server_error", "message": "MAIL-CANARY"}, "output": partial, "usage": usage(150, 5, 0, 0)}});
        let server = serve(vec![Reply::raw(200, "text/event-stream", first.into_bytes()), Reply::responses_sse(&[failed])]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let entry = official();
        let mut router = router();
        router.set_provider_chain(vec![entry.clone()]);
        let configured = vec![entry.clone()];
        let (window, ledger, auth) = (Window::default(), SideEffectLedger::new(), Arc::new(crate::auth::google::GoogleAuth::new_empty()));
        let messages: Vec<(String, String)> = vec![("user".into(), "What are my tasks?".into())];
        let (messages, window, auth, ledger_ref, router, db_ref) = (&messages, &window, &auth, &ledger, &router, &db);
        let mut reply = None;
        let logged = crate::test_log::capture(|| async {
            reply = Some(
                cost::with_feature(
                    cost::Feature::Chat,
                    crate::ai::run_chosen(
                        Some(entry),
                        None,
                        &configured,
                        cost::Feature::Chat,
                        Workload::Tools,
                        ledger_ref,
                        crate::ai::bedrock::UiLanguage::En,
                        &crate::ai::resends_inside,
                        &|_| true,
                        |_, _| {},
                        move |row| router.send_one(row, messages.clone(), db_ref, auth, window, None, Workload::Tools, ledger_ref),
                    ),
                )
                .await,
            );
        })
        .await;
        let error = reply.unwrap().expect_err("the turn failed");
        let card = crate::ai::failure::parse(&error).unwrap_or_else(|| panic!("not a card: {error}"));
        assert_eq!((&card["code"], &card["provider_reason"]), (&json!("failed"), &Value::Null), "{card}");
        assert!(!card.to_string().contains("CANARY"), "{card}");
        let seen = server.seen();
        assert_eq!(seen.len(), 2, "a plain failure is not sent again");
        assert_eq!(seen[1].body["input"][2], reasoning, "the reasoning goes back as it came");
        assert!(logged.iter().any(|line| line.contains("did not parse")), "{logged:?}");
        assert!(logged.contains(&"OpenAI stream error: server_error".to_string()), "{logged:?}");
        assert!(logged.iter().any(|line| line.contains(" failed (Failed) (openai, ") && line.ends_with(" ms)")), "the router's line, the class only: {logged:?}");
        assert!(!logged.iter().any(|line| line.contains("CANARY")), "{logged:?}");
        let model = crate::ai::models::openai_default();
        assert_eq!(rows(&db), vec![priced_row("openai", "tools", &model, &[(100, 10, 40, 20), (150, 5, 0, 0)])]);
        let stored = database_text(&db);
        assert!(stored.contains(&model), "the search reads the usage row");
        assert!(!stored.contains("CANARY"), "{stored}");
    }

    /// `store: false` on every request, chat and plain, and nothing else
    /// than these fields: none that keeps state at OpenAI or hands it more
    /// than the request needs (previous_response_id, conversation,
    /// background, include, instructions, prompt_cache_key,
    /// safety_identifier, user, metadata, service_tier, truncation,
    /// parallel_tool_calls, stream_options). Every tool is a function the
    /// app runs itself.
    #[tokio::test]
    async fn every_request_keeps_nothing_at_openai() {
        let plain = Reply::json(200, json!({"output": [message_item(0, "{}")], "usage": usage(10, 2, 0, 0)}));
        let server = serve(vec![responses(vec![call(0, "call_1", "list_tasks", "{}")], completed(Value::Null)), responses(vec![says(0, &["None."])], completed(Value::Null)), plain]).await;
        let _base = point_at(&format!("{}/v1", server.base));
        let db = crate::db::test_database();
        let mut router = router();
        router.set_provider_chain(vec![official()]);
        let turn = run_turn(&router, official(), &[("user", "What are my tasks?")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("None."));
        let request = crate::ai::complete::Request { system: "Sort this.", user: "From: a@example.com", json: true, max_tokens: 100, feature: cost::Feature::Other };
        crate::ai::complete::complete(&router, &db, request).await.unwrap();
        let seen = server.seen();
        assert_eq!(seen.len(), 3);
        let chat = ["model", "input", "tools", "tool_choice", "max_output_tokens", "reasoning", "store", "stream"];
        let plain = ["model", "input", "max_output_tokens", "store", "text"];
        for (seen, allowed) in [(&seen[0], &chat[..]), (&seen[1], &chat[..]), (&seen[2], &plain[..])] {
            assert_eq!(seen.path, "/v1/responses");
            assert_eq!(seen.body["store"], json!(false), "{}", seen.body);
            let fields: Vec<&String> = seen.body.as_object().unwrap().keys().collect();
            assert!(fields.iter().all(|field| allowed.contains(&field.as_str())), "{fields:?}");
            assert!(seen.body["tools"].as_array().is_none_or(|tools| tools.iter().all(|tool| tool["type"] == "function")), "{}", seen.body);
        }
    }
}

// ---------------------------------------------------------------------------
// Claude (api.anthropic.com)
// ---------------------------------------------------------------------------

mod claude_wire {
    use super::*;

    fn row() -> ProviderChainEntry {
        ProviderChainEntry { position: 0, provider_type: "claude".into(), endpoint_id: None, model_id: None, enabled: true, base_url: None }
    }

    fn router() -> AiRouter {
        let mut router = AiRouter::new("gemini_primary");
        router.set_claude_key("sk-ant-fixture-not-real");
        router
    }

    /// The Messages body with the system blocks and the tool list checked
    /// and replaced by markers. The system prompt is split as Bedrock's is:
    /// the static prompt with the one cache breakpoint, then the per-request
    /// part, which no breakpoint follows.
    fn marked(body: &Value) -> Value {
        let mut body = body.clone();
        let system = body["system"].as_array().unwrap().clone();
        assert_eq!(system.len(), 2, "static prompt with the breakpoint, per-request part");
        assert_eq!(system[0], json!({"type": "text", "text": tools::build_cacheable_system_prompt(), "cache_control": {"type": "ephemeral"}}));
        assert!(system[1].get("cache_control").is_none(), "no breakpoint on the per-request part");
        assert_eq!(system[1].as_object().unwrap().len(), 2, "type and text only");
        assert_eq!(system[1]["type"], "text");
        assert!(system[1]["text"].as_str().unwrap().contains("Current local time: "), "the per-request part");
        assert_eq!(body.to_string().matches("cache_control").count(), 1, "one breakpoint");
        body["system"] = json!("<system>");
        let expected: Vec<Value> = tools::get_tool_definitions().iter().map(|t| json!({"name": t.name, "description": t.description, "input_schema": t.parameters})).collect();
        assert_eq!(body["tools"], json!(expected), "every tool, in Anthropic's format");
        body["tools"] = json!("<tools>");
        body
    }

    fn start(input: i64, cache_read: i64, cache_write: i64) -> (&'static str, Value) {
        ("message_start", json!({"type": "message_start", "message": {"id": "msg_1", "role": "assistant", "content": [], "usage": {"input_tokens": input, "cache_read_input_tokens": cache_read, "cache_creation_input_tokens": cache_write, "output_tokens": 1}}}))
    }

    fn text_block(index: usize) -> (&'static str, Value) {
        ("content_block_start", json!({"type": "content_block_start", "index": index, "content_block": {"type": "text", "text": ""}}))
    }

    fn text(index: usize, text: &str) -> (&'static str, Value) {
        ("content_block_delta", json!({"type": "content_block_delta", "index": index, "delta": {"type": "text_delta", "text": text}}))
    }

    fn stop(index: usize) -> (&'static str, Value) {
        ("content_block_stop", json!({"type": "content_block_stop", "index": index}))
    }

    fn end(reason: &str, output: i64) -> Vec<(&'static str, Value)> {
        vec![
            ("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": reason}, "usage": {"output_tokens": output}})),
            ("message_stop", json!({"type": "message_stop"})),
        ]
    }

    fn tool_use(index: usize, id: &str, pieces: &[&str]) -> Vec<(&'static str, Value)> {
        let mut events = vec![("content_block_start", json!({"type": "content_block_start", "index": index, "content_block": {"type": "tool_use", "id": id, "name": "remember", "input": {}}}))];
        events.extend(pieces.iter().map(|piece| ("content_block_delta", json!({"type": "content_block_delta", "index": index, "delta": {"type": "input_json_delta", "partial_json": piece}}))));
        events.push(stop(index));
        events
    }

    fn thinking_done() -> String {
        format!("chat-thinking {}", json!({"text": "", "done": true}))
    }

    #[tokio::test]
    async fn a_text_turn() {
        let mut events = vec![start(50, 900, 100), text_block(0), text(0, "Hi"), text(0, " there."), stop(0)];
        events.extend(end("end_turn", 12));
        let server = serve(vec![Reply::named_sse(&events)]).await;
        let _base = point_at(&server.base);
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Hi"), ("assistant", " "), ("user", "What is on today?")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hi there."));
        let seen = server.seen();
        assert_eq!(seen.len(), 1);
        assert_eq!((seen[0].method.as_str(), seen[0].path.as_str()), ("POST", "/v1/messages"));
        assert_eq!(seen[0].header("x-api-key"), Some("sk-ant-fixture-not-real"));
        assert_eq!(seen[0].header("anthropic-version"), Some(crate::ai::models::anthropic_version().as_str()));
        assert_eq!(seen[0].header("content-type"), Some("application/json"));
        let model = crate::ai::models::claude_default();
        assert_eq!(
            marked(&seen[0].body),
            json!({
                "model": model,
                "max_tokens": 4096,
                "system": "<system>",
                "tools": "<tools>",
                "messages": [{"role": "user", "content": "Hi"}, {"role": "user", "content": "What is on today?"}],
                "stream": true
            })
        );
        assert_eq!(turn.window_lines(), vec![status("Composing response...", "responding"), token("Hi"), token(" there."), token_done(), thinking_done()]);
        assert_eq!(turn.voice, vec!["text: Hi", "text:  there."]);
        // Anthropic's input_tokens leaves the cache out; the row counts it in.
        assert_eq!(rows(&db), vec![priced_row("claude", "chat", &model, &[(1050, 12, 900, 100)])]);
    }

    #[tokio::test]
    async fn a_tool_turn() {
        let mut first = vec![start(50, 900, 100), text_block(0), text(0, "Let me "), text(0, "save that."), stop(0)];
        first.extend(tool_use(1, "toolu_1", &["{\"content\":", "\"Kenny is my accountant\"}"]));
        first.extend(end("tool_use", 20));
        let mut second = vec![start(60, 900, 0), text_block(0), text(0, "Saved."), stop(0)];
        second.extend(end("end_turn", 4));
        let server = serve(vec![Reply::named_sse(&first), Reply::named_sse(&second)]).await;
        let _base = point_at(&server.base);
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        assert_eq!(memories(&db), vec!["Kenny is my accountant"]);
        assert_eq!(turn.ledger.count(), 1);
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        let result = remembered("Kenny is my accountant").await;
        let second = marked(&seen[1].body);
        assert_eq!(second.get("tool_choice"), None);
        // A turn without Think harder sends back the streamed text pieces
        // and the call; the results go in one user message.
        assert_eq!(
            second["messages"],
            json!([
                {"role": "user", "content": "Remember Kenny is my accountant"},
                {"role": "assistant", "content": [
                    {"type": "text", "text": "Let me "},
                    {"type": "text", "text": "save that."},
                    {"type": "tool_use", "id": "toolu_1", "name": "remember", "input": {"content": "Kenny is my accountant"}}
                ]},
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_1", "content": result}]}
            ])
        );
        assert_eq!(
            turn.window_lines(),
            vec![
                status("Composing response...", "responding"),
                token("Let me "),
                token("save that."),
                planning("remember"),
                tool_call("remember"),
                running(tools::tool_status_label("remember"), json!(tools::tool_status_detail("remember", REMEMBER_ARGS))),
                status("Reviewing tool results...", "thinking"),
                status("Composing response...", "responding"),
                token("Saved."),
                token_done(),
                thinking_done(),
            ]
        );
        let narration = tools::tool_voice_narration("remember", &tools::read_language_pref(&db));
        assert_eq!(turn.voice, vec!["text: Let me ".to_string(), "text: save that.".into(), format!("narrate: {narration}"), "text: Saved.".into()]);
        let model = crate::ai::models::claude_default();
        assert_eq!(rows(&db), vec![priced_row("claude", "tools", &model, &[(1050, 20, 900, 100), (960, 4, 900, 0)])]);
    }

    /// Calls run in the order the reply gave them, and go back in that
    /// order (P07: they ran in hash order before).
    #[tokio::test]
    async fn calls_run_in_the_order_they_came() {
        let mut first = vec![start(10, 0, 0)];
        first.extend(tool_use(0, "toolu_a", &[r#"{"content":"First fact"}"#]));
        first.extend(tool_use(1, "toolu_b", &[r#"{"content":"Second fact"}"#]));
        first.extend(tool_use(2, "toolu_c", &[r#"{"content":"Third fact"}"#]));
        first.extend(end("tool_use", 5));
        let mut second = vec![start(10, 0, 0), text_block(0), text(0, "Saved."), stop(0)];
        second.extend(end("end_turn", 4));
        let server = serve(vec![Reply::named_sse(&first), Reply::named_sse(&second)]).await;
        let _base = point_at(&server.base);
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Remember three facts")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        assert_eq!(memories(&db), vec!["First fact", "Second fact", "Third fact"]);
        let seen = server.seen();
        let ids = |message: &Value, field: &str| message["content"].as_array().unwrap().iter().map(|b| b[field].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(ids(&seen[1].body["messages"][1], "id"), ["toolu_a", "toolu_b", "toolu_c"]);
        assert_eq!(ids(&seen[1].body["messages"][2], "tool_use_id"), ["toolu_a", "toolu_b", "toolu_c"]);
    }

    /// Think harder: the thinking fields the registry says the model takes,
    /// the thinking shown as it streams, and the thinking block sent back
    /// with its signature before the call it led to.
    #[tokio::test]
    async fn a_think_harder_turn() {
        // Registry version 1 marks Claude as not thinking; a later version
        // can mark it so.
        let _registry = crate::ai::registry::test_override::with(|r| {
            for m in r.models.iter_mut().filter(|m| m.provider == "claude") {
                m.capabilities.thinking = true;
                m.capabilities.reasoning_effort = true;
            }
        });
        let deeper = capability::deeper(&row()).expect("Think harder is offered on Claude's default model");
        assert!(deeper.thinking && deeper.effort);
        let mut first = vec![
            start(10, 0, 0),
            ("content_block_start", json!({"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": ""}})),
            ("content_block_delta", json!({"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "Considering."}})),
            ("content_block_delta", json!({"type": "content_block_delta", "index": 0, "delta": {"type": "signature_delta", "signature": "sig-1"}})),
            stop(0),
        ];
        first.extend(tool_use(1, "toolu_1", &[REMEMBER_ARGS]));
        first.extend(end("tool_use", 20));
        let mut second = vec![start(10, 0, 0), text_block(0), text(0, "Saved."), stop(0)];
        second.extend(end("end_turn", 4));
        let server = serve(vec![Reply::named_sse(&first), Reply::named_sse(&second)]).await;
        let _base = point_at(&server.base);
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Premium, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        let seen = server.seen();
        for request in &seen {
            // The system prompt and its breakpoint as on any other turn.
            marked(&request.body);
            assert_eq!(request.body.get("thinking"), deeper.thinking.then(|| json!({"type": "adaptive"})).as_ref());
            assert_eq!(request.body.get("output_config"), deeper.effort.then(|| json!({"effort": "high"})).as_ref());
        }
        assert_eq!(
            seen[1].body["messages"][1],
            json!({"role": "assistant", "content": [
                {"type": "thinking", "thinking": "Considering.", "signature": "sig-1"},
                {"type": "tool_use", "id": "toolu_1", "name": "remember", "input": {"content": "Kenny is my accountant"}}
            ]})
        );
        assert_eq!(turn.window_lines()[0], format!("chat-thinking {}", json!({"text": "Considering.", "done": false})));
    }

    /// The last allowed round sends tool_choice none; a call there is not
    /// run and the turn ends with the fallback.
    #[tokio::test]
    async fn the_last_round() {
        let _registry = crate::ai::registry::test_override::with(|r| r.providers.iter_mut().find(|p| p.id == "claude").unwrap().limits.max_tool_rounds = Some(2));
        let call = |id: &str, args: &str| {
            let mut events = vec![start(10, 0, 0)];
            events.extend(tool_use(0, id, &[args]));
            events.extend(end("tool_use", 5));
            Reply::named_sse(&events)
        };
        let server = serve(vec![call("toolu_1", REMEMBER_ARGS), call("toolu_2", DENTIST_ARGS)]).await;
        let _base = point_at(&server.base);
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply, Ok(fallback(&db)));
        assert_eq!(memories(&db), vec!["Kenny is my accountant"], "the last round runs no tool");
        assert_eq!(turn.ledger.count(), 1, "the last round runs no tool");
        let seen = server.seen();
        assert_eq!(seen[0].body.get("tool_choice"), None);
        assert_eq!(seen[1].body["tool_choice"], json!({"type": "none"}));
    }

    #[tokio::test]
    async fn a_refused_request_and_a_stream_error() {
        let refusal = json!({"type": "error", "error": {"type": "invalid_request_error", "message": "max_tokens too large"}});
        let overloaded = json!({"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}});
        let server = serve(vec![Reply::json(400, refusal.clone()), Reply::named_sse(&[start(30, 0, 0), ("error", overloaded.clone())])]).await;
        let _base = point_at(&server.base);
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply, Err(format!("Claude API error 400 Bad Request: {refusal}")));
        assert!(rows(&db).is_empty());
        let turn = run_turn(&router(), row(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply, Err(format!("Claude stream error: {overloaded}")));
        assert_eq!(turn.window_lines(), vec![format!("chat-state {}", json!({"state": "idle"}))]);
        let model = crate::ai::models::claude_default();
        assert_eq!(rows(&db), vec![priced_row("claude", "chat", &model, &[(30, 0, 0, 0)])], "what was billed before the error is stored");
    }

    /// A reply that has calls and text and says it is done (end_turn) is the
    /// answer once its calls ran: no further request.
    #[tokio::test]
    async fn an_end_turn_reply_with_calls_is_the_answer() {
        let mut events = vec![start(50, 0, 0), text_block(0), text(0, "Saved it."), stop(0)];
        events.extend(tool_use(1, "toolu_1", &[REMEMBER_ARGS]));
        events.extend(end("end_turn", 20));
        let server = serve(vec![Reply::named_sse(&events)]).await;
        let _base = point_at(&server.base);
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved it."));
        assert_eq!(memories(&db), vec!["Kenny is my accountant"]);
        assert_eq!(turn.ledger.count(), 1);
        assert_eq!(server.seen().len(), 1, "no request after the calls");
    }

    /// A redirect is not followed: it would carry the key and the
    /// conversation to another address. The 307 is the error.
    #[tokio::test]
    async fn a_redirect_is_not_followed() {
        let mut events = vec![start(10, 0, 0), text_block(0), text(0, "Hi."), stop(0)];
        events.extend(end("end_turn", 2));
        // Followed, the redirect would reach the same server and its answer.
        let server = serve(vec![Reply::json(307, json!({})).header("Location", "/v1/messages"), Reply::named_sse(&events)]).await;
        let _base = point_at(&server.base);
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        let error = turn.reply.unwrap_err();
        assert!(error.contains("307"), "{error}");
        assert_eq!(server.seen().len(), 1, "no second request");
    }

    /// A call with no arguments streams no input: the tool gets `{}`, and
    /// the call goes back with `"input": {}` (it was null before P07).
    #[tokio::test]
    async fn a_call_without_arguments_goes_back_as_an_empty_object() {
        let mut first = vec![start(50, 0, 0)];
        first.push(("content_block_start", json!({"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "toolu_1", "name": "list_memories", "input": {}}})));
        first.push(stop(0));
        first.extend(end("tool_use", 5));
        let mut second = vec![start(60, 0, 0), text_block(0), text(0, "Nothing saved yet."), stop(0)];
        second.extend(end("end_turn", 4));
        let server = serve(vec![Reply::named_sse(&first), Reply::named_sse(&second)]).await;
        let _base = point_at(&server.base);
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "What do you remember?")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Nothing saved yet."));
        assert_eq!(turn.window_lines().iter().filter(|line| line.contains("\"detail\"")).count(), 1, "the call ran");
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[1].body["messages"][1], json!({"role": "assistant", "content": [{"type": "tool_use", "id": "toolu_1", "name": "list_memories", "input": {}}]}));
        assert_eq!(seen[1].body["messages"][2]["content"][0]["tool_use_id"], "toolu_1");
    }
}

// ---------------------------------------------------------------------------
// Gemini (generativelanguage.googleapis.com)
// ---------------------------------------------------------------------------

mod gemini_wire {
    use super::*;

    fn row() -> ProviderChainEntry {
        ProviderChainEntry { position: 0, provider_type: "gemini".into(), endpoint_id: None, model_id: Some(crate::ai::models::GEMINI_FLASH.into()), enabled: true, base_url: None }
    }

    fn router() -> AiRouter {
        let mut router = AiRouter::new("gemini_primary");
        router.set_gemini_key("AIza-fixture-not-real");
        router
    }

    fn marked(body: &Value) -> Value {
        let mut body = body.clone();
        assert_app_system_prompt(body["systemInstruction"]["parts"][0]["text"].as_str().unwrap());
        body["systemInstruction"]["parts"][0]["text"] = json!("<system>");
        let declarations: Vec<Value> = tools::get_tool_definitions().iter().map(|t| json!({"name": t.name, "description": t.description, "parameters": crate::ai::gemini::sanitize_schema(&t.parameters)})).collect();
        assert_eq!(body["tools"], json!([{"functionDeclarations": declarations}]), "every tool, with the schema Gemini takes");
        body["tools"] = json!("<tools>");
        body
    }

    fn chunk(parts: Value, finish: Option<&str>, usage: Option<Value>) -> Value {
        let mut candidate = json!({"content": {"role": "model", "parts": parts}});
        if let Some(finish) = finish {
            candidate["finishReason"] = json!(finish);
        }
        let mut chunk = json!({"candidates": [candidate]});
        if let Some(usage) = usage {
            chunk["usageMetadata"] = usage;
        }
        chunk
    }

    fn path(model: &str) -> String {
        format!("/v1beta/models/{model}:streamGenerateContent?alt=sse")
    }

    #[tokio::test]
    async fn a_text_turn() {
        let usage = json!({"promptTokenCount": 500, "candidatesTokenCount": 20, "thoughtsTokenCount": 30, "cachedContentTokenCount": 100});
        let server = serve(vec![Reply::sse(&[chunk(json!([{"text": "Hel"}]), None, None), chunk(json!([{"text": "lo."}]), Some("STOP"), Some(usage))])]).await;
        let _base = point_at(&format!("{}/v1beta", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Hi"), ("assistant", " "), ("user", "What is on today?"), ("assistant", "Nothing.")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hello."));
        let seen = server.seen();
        assert_eq!(seen.len(), 1);
        let model = crate::ai::models::GEMINI_FLASH;
        assert_eq!((seen[0].method.as_str(), seen[0].path.as_str()), ("POST", path(model).as_str()));
        assert_eq!(seen[0].header("x-goog-api-key"), Some("AIza-fixture-not-real"));
        let cap = crate::ai::models::max_output_tokens(model).unwrap_or_else(|| crate::ai::models::limits("gemini").default_max_output_tokens.unwrap());
        // An empty row is dropped and the turns of one role either side of
        // it merge; the assistant is "model".
        assert_eq!(
            marked(&seen[0].body),
            json!({
                "contents": [
                    {"role": "user", "parts": [{"text": "Hi"}, {"text": "What is on today?"}]},
                    {"role": "model", "parts": [{"text": "Nothing."}]}
                ],
                "tools": "<tools>",
                "systemInstruction": {"parts": [{"text": "<system>"}]},
                "generationConfig": {"maxOutputTokens": cap}
            })
        );
        assert_eq!(turn.window_lines(), vec![status("Composing response...", "responding"), token("Hel"), token("lo."), token_done()]);
        assert_eq!(turn.voice, vec!["text: Hel", "text: lo."]);
        // Thinking is billed as output.
        assert_eq!(rows(&db), vec![priced_row("gemini", "chat", model, &[(500, 50, 100, 0)])]);
    }

    #[tokio::test]
    async fn a_tool_turn() {
        let call = json!({"functionCall": {"name": "remember", "args": {"content": "Kenny is my accountant"}}, "thoughtSignature": "sig-1"});
        let again = json!({"functionCall": {"name": "remember", "args": {"content": "Kenny is my accountant"}}});
        let server = serve(vec![
            Reply::sse(&[chunk(json!([call.clone(), again.clone()]), Some("STOP"), Some(json!({"promptTokenCount": 100, "candidatesTokenCount": 10})))]),
            Reply::sse(&[chunk(json!([{"text": "Saved."}]), Some("STOP"), Some(json!({"promptTokenCount": 150, "candidatesTokenCount": 5})))]),
        ])
        .await;
        let _base = point_at(&format!("{}/v1beta", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        assert_eq!(memories(&db), vec!["Kenny is my accountant"]);
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        let result = remembered("Kenny is my accountant").await;
        let second = marked(&seen[1].body);
        assert_eq!(second.get("toolConfig"), None);
        // The calls go back as they came, signature included; each result
        // is wrapped as {"result": ...}.
        assert_eq!(
            second["contents"],
            json!([
                {"role": "user", "parts": [{"text": "Remember Kenny is my accountant"}]},
                {"role": "model", "parts": [call, again]},
                {"role": "user", "parts": [
                    {"functionResponse": {"name": "remember", "response": {"result": result}}},
                    {"functionResponse": {"name": "remember", "response": {"result": SKIPPED}}}
                ]}
            ])
        );
        // Announced once per tool name.
        assert_eq!(
            turn.window_lines(),
            vec![
                planning("remember"),
                tool_call("remember"),
                planning("remember"),
                running(tools::tool_status_label("remember"), json!(tools::tool_status_detail("remember", REMEMBER_ARGS))),
                status("Reviewing tool results...", "thinking"),
                status("Composing response...", "responding"),
                token("Saved."),
                token_done(),
            ]
        );
        assert_eq!(rows(&db), vec![priced_row("gemini", "tools", crate::ai::models::GEMINI_FLASH, &[(100, 10, 0, 0), (150, 5, 0, 0)])]);
    }

    /// A call that came with an id is answered with that id: Google asks
    /// generateContent callers to send each FunctionResponse with the id and
    /// name of its call (Gemini 3.8 and 4). A call without one is answered
    /// without (a_tool_turn).
    #[tokio::test]
    async fn each_result_carries_the_id_of_its_call() {
        let call = json!({"functionCall": {"name": "remember", "args": {"content": "Kenny is my accountant"}, "id": "call-7"}, "thoughtSignature": "sig-1"});
        let server = serve(vec![Reply::sse(&[chunk(json!([call.clone()]), Some("STOP"), None)]), Reply::sse(&[chunk(json!([{"text": "Saved."}]), Some("STOP"), None)])]).await;
        let _base = point_at(&format!("{}/v1beta", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        let seen = server.seen();
        assert_eq!(seen[1].body["contents"][1]["parts"][0], call, "the call goes back as it came");
        let result = remembered("Kenny is my accountant").await;
        assert_eq!(seen[1].body["contents"][2]["parts"][0], json!({"functionResponse": {"name": "remember", "id": "call-7", "response": {"result": result}}}));
    }

    /// A field Gemini is asked to send as JSON text (render_chart's open
    /// `data` object) is an object again when the tool runs; the call goes
    /// back to Gemini as it came.
    #[tokio::test]
    async fn json_text_arguments_are_restored_before_the_tool_runs() {
        let data = r#"{"segments":[{"label":"Mail","value":3}]}"#;
        let call = json!({"functionCall": {"name": "render_chart", "args": {"chart_type": "pie", "data": data}}});
        let server = serve(vec![Reply::sse(&[chunk(json!([call.clone()]), Some("STOP"), None)]), Reply::sse(&[chunk(json!([{"text": "Here."}]), Some("STOP"), None)])]).await;
        let _base = point_at(&format!("{}/v1beta", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Chart my mail")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Here."));
        let seen = server.seen();
        assert_eq!(seen[1].body["contents"][1]["parts"][0], call, "sent back unchanged");
        let result = &seen[1].body["contents"][2]["parts"][0]["functionResponse"]["response"]["result"];
        assert_eq!(result.as_str(), Some(format!("[CHART:pie|{data}]").as_str()), "the tool got the object, not the text");
    }

    /// A reply without text or a call is an error naming the model and why
    /// it stopped (the router sends it once more); its usage is stored.
    #[tokio::test]
    async fn an_empty_reply() {
        let server = serve(vec![Reply::sse(&[chunk(json!([]), Some("SAFETY"), Some(json!({"promptTokenCount": 80, "candidatesTokenCount": 0})))])]).await;
        let _base = point_at(&format!("{}/v1beta", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply, Err(format!("Gemini ({}) returned no text (finish_reason=SAFETY)", crate::ai::models::GEMINI_FLASH)));
        assert_eq!(turn.window_lines(), vec![token_done()]);
        assert_eq!(rows(&db), vec![priced_row("gemini", "chat", crate::ai::models::GEMINI_FLASH, &[(80, 0, 0, 0)])]);
    }

    #[tokio::test]
    async fn the_last_round() {
        let _registry = crate::ai::registry::test_override::with(|r| r.providers.iter_mut().find(|p| p.id == "gemini").unwrap().limits.max_tool_rounds = Some(2));
        let call = |fact: &str| Reply::sse(&[chunk(json!([{"functionCall": {"name": "remember", "args": {"content": fact}}}]), Some("STOP"), None)]);
        let server = serve(vec![call("Kenny is my accountant"), call("Kenny is my dentist")]).await;
        let _base = point_at(&format!("{}/v1beta", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply, Ok(fallback(&db)));
        assert_eq!(memories(&db), vec!["Kenny is my accountant"], "the last round runs no tool");
        assert_eq!(turn.ledger.count(), 1, "the last round runs no tool");
        let seen = server.seen();
        assert_eq!(seen[0].body.get("toolConfig"), None);
        assert_eq!(seen[1].body["toolConfig"], json!({"functionCallingConfig": {"mode": "NONE"}}));
    }

    /// Think harder asks for the high thinking level, and the request goes
    /// to the model the row names.
    #[tokio::test]
    async fn a_think_harder_turn() {
        let server = serve(vec![Reply::sse(&[chunk(json!([{"text": "Deep."}]), Some("STOP"), None)])]).await;
        let _base = point_at(&format!("{}/v1beta", server.base));
        let db = crate::db::test_database();
        let pro = ProviderChainEntry { model_id: Some(crate::ai::models::GEMINI_PRO.into()), ..row() };
        let deeper = capability::deeper(&pro).expect("the test registry offers Think harder on the pro model");
        let turn = run_turn(&router(), pro, &[("user", "Hi")], &db, Workload::Premium, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Deep."));
        let seen = server.seen();
        assert_eq!(seen[0].path, path(crate::ai::models::GEMINI_PRO));
        assert_eq!(seen[0].body["generationConfig"].get("thinkingConfig"), deeper.thinking.then(|| json!({"thinkingLevel": "HIGH"})).as_ref());
    }

    #[tokio::test]
    async fn a_refused_request() {
        let refusal = json!({"error": {"code": 429, "message": "Resource has been exhausted", "status": "RESOURCE_EXHAUSTED"}});
        let server = serve(vec![Reply::json(429, refusal.clone())]).await;
        let _base = point_at(&format!("{}/v1beta", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply, Err(format!("Gemini API error 429 Too Many Requests: {refusal}")));
        assert_eq!(server.seen().len(), 1, "no resend inside the wire");
        assert!(rows(&db).is_empty());
    }

    /// A reply without usageMetadata is stored as zeros, and the log says
    /// so, with none of the reply.
    #[tokio::test]
    async fn a_reply_without_usage_figures_is_logged() {
        let server = serve(vec![Reply::sse(&[chunk(json!([{"text": "Your dentist is Mary."}]), Some("STOP"), None)])]).await;
        let _base = point_at(&format!("{}/v1beta", server.base));
        let db = crate::db::test_database();
        let logged = crate::test_log::capture(|| async {
            run_turn(&router(), row(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        })
        .await;
        let model = crate::ai::models::GEMINI_FLASH;
        assert!(logged.contains(&format!("[gemini] no usage figures received for a non-empty response; recording zero tokens (model={model})")), "{logged:?}");
        assert!(!logged.iter().any(|line| line.contains("dentist")), "{logged:?}");
    }

    /// A redirect is not followed: it would carry the key and the
    /// conversation to another address. The 307 is the error.
    #[tokio::test]
    async fn a_redirect_is_not_followed() {
        let answer = || Reply::sse(&[chunk(json!([{"text": "Hi."}]), Some("STOP"), None)]);
        // Followed, the redirect would reach the same server and its answer.
        let server = serve(vec![Reply::json(307, json!({})).header("Location", "/elsewhere"), answer()]).await;
        let _base = point_at(&format!("{}/v1beta", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        let error = turn.reply.unwrap_err();
        assert!(error.contains("307"), "{error}");
        assert_eq!(server.seen().len(), 1, "no second request");
    }

    /// Gemini sends each call whole, in one chunk. A chunk cut off part-way
    /// does not parse and is skipped, so no call runs on what it held; the
    /// text so far is the answer.
    #[tokio::test]
    async fn a_call_cut_off_part_way_does_not_run() {
        let body = format!(
            "data: {}\n\ndata: {}\n\ndata: {}\n\n",
            chunk(json!([{"text": "I'll add that."}]), None, None),
            r#"{"candidates": [{"content": {"role": "model", "parts": [{"functionCall": {"name": "create_task", "args": {"title": "Pay the inv"#,
            chunk(json!([]), Some("MAX_TOKENS"), Some(json!({"promptTokenCount": 100, "candidatesTokenCount": 10})))
        );
        let server = serve(vec![Reply::raw(200, "text/event-stream", body.into_bytes())]).await;
        let _base = point_at(&format!("{}/v1beta", server.base));
        let db = crate::db::test_database();
        let turn = run_turn(&router(), row(), &[("user", "Add a task to pay the invoice")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("I'll add that."));
        assert_eq!(turn.ledger.count(), 0);
        assert_eq!(db.conn.lock().unwrap().query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(server.seen().len(), 1);
    }
}

// ---------------------------------------------------------------------------
// Bedrock (Converse)
// ---------------------------------------------------------------------------

pub(crate) mod bedrock_wire {
    use super::*;

    pub(crate) const MODEL: &str = "us.anthropic.claude-haiku-4-5-20251001-v1:0";

    fn row() -> ProviderChainEntry {
        ProviderChainEntry { position: 0, provider_type: "bedrock".into(), endpoint_id: None, model_id: Some(MODEL.into()), enabled: true, base_url: None }
    }

    /// Runs `body` with AWS credentials saved for us-east-1, holding the
    /// lock on the process-wide Keychain stand-in. Bedrock's SDK client is
    /// built on this thread, so the loopback endpoint is read here.
    pub(crate) fn with_credentials<F: std::future::Future<Output = ()>>(body: impl FnOnce(Arc<crate::db::Database>) -> F) {
        let _keychain = crate::aws::credentials::tests::KEYCHAIN_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(async {
            let db = Arc::new(crate::db::test_database());
            crate::aws::credentials::AwsCredsRepo::new(db.clone()).save(&crate::ai::bedrock::tests::fixture_creds("us-east-1")).await.unwrap();
            body(db).await;
        });
        let _ = crate::security::keychain::KeychainStore::delete("com.jarvis.aws", "secret_access_key");
    }

    /// The Converse body with the system blocks and the tool list checked
    /// and replaced by markers.
    fn marked(body: &Value) -> Value {
        let mut body = body.clone();
        let system = body["system"].as_array().unwrap().clone();
        assert_eq!(system.len(), 3, "static prompt, cache point, per-request part");
        assert_eq!(system[0], json!({"text": tools::build_cacheable_system_prompt()}));
        assert_eq!(system[1], json!({"cachePoint": {"type": "default"}}));
        assert!(system[2]["text"].as_str().unwrap().contains("Current local time: "));
        body["system"] = json!("<system>");
        let mut specs: Vec<Value> = tools::get_tool_definitions().iter().map(|t| json!({"toolSpec": {"name": t.name, "description": t.description, "inputSchema": {"json": t.parameters}}})).collect();
        specs.push(json!({"cachePoint": {"type": "default"}}));
        assert_eq!(body["toolConfig"], json!({"tools": specs}), "every tool, then a cache point");
        body["toolConfig"] = json!("<tools>");
        let temperature = body["inferenceConfig"]["temperature"].as_f64().unwrap();
        assert!((temperature - 0.2).abs() < 1e-6, "{temperature}");
        body["inferenceConfig"]["temperature"] = json!("<temperature>");
        body
    }

    /// A ConverseStream reply holding the Converse message `content`: each
    /// block streamed whole, then the stop reason and the usage.
    fn converse(content: Value, stop: &str, usage: Value) -> Reply {
        let mut events = vec![("messageStart", json!({"role": "assistant"}))];
        for (index, block) in content.as_array().unwrap().iter().enumerate() {
            let reasoning = &block["reasoningContent"];
            match block["text"].as_str() {
                Some(text) => events.push(("contentBlockDelta", json!({"contentBlockIndex": index, "delta": {"text": text}}))),
                None if reasoning["redactedContent"].is_string() => events.push(("contentBlockDelta", json!({"contentBlockIndex": index, "delta": {"reasoningContent": {"redactedContent": reasoning["redactedContent"]}}}))),
                None if reasoning.is_object() => {
                    events.push(("contentBlockDelta", json!({"contentBlockIndex": index, "delta": {"reasoningContent": {"text": reasoning["reasoningText"]["text"]}}})));
                    events.push(("contentBlockDelta", json!({"contentBlockIndex": index, "delta": {"reasoningContent": {"signature": reasoning["reasoningText"]["signature"]}}})));
                }
                None => {
                    let tool = &block["toolUse"];
                    events.push(("contentBlockStart", json!({"contentBlockIndex": index, "start": {"toolUse": {"toolUseId": tool["toolUseId"], "name": tool["name"]}}})));
                    events.push(("contentBlockDelta", json!({"contentBlockIndex": index, "delta": {"toolUse": {"input": tool["input"].to_string()}}})));
                }
            }
            events.push(("contentBlockStop", json!({"contentBlockIndex": index})));
        }
        events.push(("messageStop", json!({"stopReason": stop})));
        events.push(("metadata", json!({"usage": usage, "metrics": {"latencyMs": 5}})));
        stream(&events)
    }

    fn stream(events: &[(&str, Value)]) -> Reply {
        Reply::raw(200, crate::ai::bedrock::tests::EVENT_STREAM, crate::ai::bedrock::tests::converse_stream(events))
    }

    fn usage(input: i64, output: i64) -> Value {
        json!({"inputTokens": input, "outputTokens": output, "totalTokens": input + output})
    }

    fn one(provider: &str, feature: &str, request: (i64, i64, i64, i64)) -> Row {
        priced_row(provider, feature, MODEL, &[request])
    }

    #[test]
    fn a_text_turn() {
        with_credentials(|db| async move {
            let server = serve(vec![Reply::raw(200, crate::ai::bedrock::tests::EVENT_STREAM, crate::ai::bedrock::tests::converse_stream_text("Hello."))]).await;
            let _aws = point_bedrock_at(&server.base);
            let turn = run_turn(&AiRouter::new("gemini_primary"), row(), &[("assistant", "Earlier"), ("user", "Hi"), ("assistant", " "), ("user", "What is on today?")], &db, Workload::Tools, false).await;
            assert_eq!(turn.reply.as_deref(), Ok("Hello."));
            let seen = server.seen();
            assert_eq!(seen.len(), 1);
            assert_eq!((seen[0].method.as_str(), seen[0].path.as_str()), ("POST", format!("/model/{MODEL}/converse-stream").as_str()));
            assert!(seen[0].header("authorization").unwrap().starts_with("AWS4-HMAC-SHA256 Credential=AKIAFIXTURENOTREAL/"));
            // A leading assistant run is dropped, an empty row too, and the
            // user rows either side of it merge.
            assert_eq!(
                marked(&seen[0].body),
                json!({
                    "messages": [{"role": "user", "content": [{"text": "Hi"}, {"text": "What is on today?"}]}],
                    "system": "<system>",
                    "toolConfig": "<tools>",
                    "inferenceConfig": {"maxTokens": 4096, "temperature": "<temperature>"}
                })
            );
            // P07: ConverseStream, so the answer is shown and spoken as it
            // comes (before: Converse, the whole answer at once).
            assert_eq!(turn.window_lines(), vec![status("Composing response...", "responding"), token("Hel"), token("lo."), token_done()]);
            assert_eq!(turn.voice, vec!["text: Hel", "text: lo."]);
            assert_eq!(rows(&db), vec![one("bedrock", "chat", (1320, 45, 800, 400))]);
        });
    }

    #[test]
    fn a_tool_turn() {
        with_credentials(|db| async move {
            let call = json!({"toolUse": {"toolUseId": "tu_1", "name": "remember", "input": {"content": "Kenny is my accountant"}}});
            let again = json!({"toolUse": {"toolUseId": "tu_2", "name": "remember", "input": {"content": "Kenny is my accountant"}}});
            let server = serve(vec![
                converse(json!([{"text": "Let me save that."}, call.clone(), again.clone()]), "tool_use", usage(100, 10)),
                converse(json!([{"text": "Saved."}]), "end_turn", usage(150, 5)),
            ])
            .await;
            let _aws = point_bedrock_at(&server.base);
            let turn = run_turn(&AiRouter::new("gemini_primary"), row(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
            assert_eq!(turn.reply.as_deref(), Ok("Saved."));
            assert_eq!(memories(&db), vec!["Kenny is my accountant"]);
            assert_eq!(turn.ledger.count(), 1);
            let seen = server.seen();
            assert_eq!(seen.len(), 2);
            let result = remembered("Kenny is my accountant").await;
            assert_eq!(
                marked(&seen[1].body)["messages"],
                json!([
                    {"role": "user", "content": [{"text": "Remember Kenny is my accountant"}]},
                    {"role": "assistant", "content": [{"text": "Let me save that."}, call, again]},
                    {"role": "user", "content": [
                        {"toolResult": {"toolUseId": "tu_1", "content": [{"text": result}], "status": "success"}},
                        {"toolResult": {"toolUseId": "tu_2", "content": [{"text": SKIPPED}], "status": "success"}}
                    ]}
                ])
            );
            // P07, as on every other wire: the text of a round that calls a
            // tool is shown, and each call is announced when the reply
            // arrives (before: on running, and the text was not shown).
            assert_eq!(
                turn.window_lines(),
                vec![
                    status("Composing response...", "responding"),
                    token("Let me save that."),
                    planning("remember"),
                    tool_call("remember"),
                    planning("remember"),
                    tool_call("remember"),
                    running(tools::tool_status_label("remember"), json!(tools::tool_status_detail("remember", REMEMBER_ARGS))),
                    status("Reviewing tool results...", "thinking"),
                    status("Composing response...", "responding"),
                    token("Saved."),
                    token_done(),
                ]
            );
            // One row per request, both under tools.
            assert_eq!(rows(&db), vec![one("bedrock", "tools", (100, 10, 0, 0)), one("bedrock", "tools", (150, 5, 0, 0))]);
        });
    }

    /// Before the last allowed round the results carry a note in words
    /// (Converse has no "no tools" choice while the history holds calls);
    /// a call the last round still asks for is not run.
    #[test]
    fn the_last_round() {
        with_credentials(|db| async move {
            let _registry = crate::ai::registry::test_override::with(|r| r.providers.iter_mut().find(|p| p.id == "bedrock").unwrap().limits.max_tool_rounds = Some(2));
            let call = |id: &str, fact: &str| converse(json!([{"toolUse": {"toolUseId": id, "name": "remember", "input": {"content": fact}}}]), "tool_use", usage(10, 1));
            let server = serve(vec![call("tu_1", "Kenny is my accountant"), call("tu_2", "Kenny is my dentist")]).await;
            let _aws = point_bedrock_at(&server.base);
            let turn = run_turn(&AiRouter::new("gemini_primary"), row(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
            assert_eq!(turn.reply, Ok(fallback(&db)));
            assert_eq!(memories(&db), vec!["Kenny is my accountant"], "the last round runs no tool");
            assert_eq!(turn.ledger.count(), 1, "the last round runs no tool");
            let seen = server.seen();
            let results = &seen[1].body["messages"][2]["content"];
            assert_eq!(results[1], json!({"text": "Tool limit reached. Do not call any more tools: answer the user now from the results above, and say briefly what you could not check."}));
            assert_eq!(seen[1].body.get("toolChoice"), None);
            assert_eq!(rows(&db).len(), 2);
        });
    }

    #[test]
    fn a_refused_request() {
        with_credentials(|db| async move {
            let server = serve(vec![Reply::json(400, json!({"message": "The provided model identifier is invalid."})).header("x-amzn-ErrorType", "ValidationException")]).await;
            let _aws = point_bedrock_at(&server.base);
            let turn = run_turn(&AiRouter::new("gemini_primary"), row(), &[("user", "Hi")], &db, Workload::Tools, false).await;
            let error = turn.reply.clone().unwrap_err();
            assert!(error.starts_with("Bedrock converse: "), "{error}");
            assert!(error.contains("ValidationException"), "{error}");
            assert!(rows(&db).is_empty());
            assert!(turn.window.is_empty());
        });
    }

    /// A call's input can come in several pieces; it runs once whole.
    #[test]
    fn a_call_streamed_in_pieces() {
        with_credentials(|db| async move {
            let server = serve(vec![
                stream(&[
                    ("messageStart", json!({"role": "assistant"})),
                    ("contentBlockStart", json!({"contentBlockIndex": 0, "start": {"toolUse": {"toolUseId": "tu_1", "name": "remember"}}})),
                    ("contentBlockDelta", json!({"contentBlockIndex": 0, "delta": {"toolUse": {"input": "{\"content\":"}}})),
                    ("contentBlockDelta", json!({"contentBlockIndex": 0, "delta": {"toolUse": {"input": "\"Kenny is my accountant\"}"}}})),
                    ("contentBlockStop", json!({"contentBlockIndex": 0})),
                    ("messageStop", json!({"stopReason": "tool_use"})),
                    ("metadata", json!({"usage": usage(100, 10)})),
                ]),
                converse(json!([{"text": "Saved."}]), "end_turn", usage(150, 5)),
            ])
            .await;
            let _aws = point_bedrock_at(&server.base);
            let turn = run_turn(&AiRouter::new("gemini_primary"), row(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
            assert_eq!(turn.reply.as_deref(), Ok("Saved."));
            assert_eq!(memories(&db), vec!["Kenny is my accountant"]);
            let seen = server.seen();
            assert_eq!(seen[1].body["messages"][1], json!({"role": "assistant", "content": [{"toolUse": {"toolUseId": "tu_1", "name": "remember", "input": {"content": "Kenny is my accountant"}}}]}));
        });
    }

    /// An error part-way through the stream ends the turn: the window goes
    /// back to idle, and with no usage figures received nothing is stored.
    #[test]
    fn a_broken_stream() {
        with_credentials(|db| async move {
            let mut body = crate::ai::bedrock::tests::converse_stream(&[
                ("messageStart", json!({"role": "assistant"})),
                ("contentBlockDelta", json!({"contentBlockIndex": 0, "delta": {"text": "Partly"}})),
            ]);
            body.extend(crate::ai::bedrock::tests::stream_exception("modelStreamErrorException", "The model stopped."));
            let server = serve(vec![Reply::raw(200, crate::ai::bedrock::tests::EVENT_STREAM, body)]).await;
            let _aws = point_bedrock_at(&server.base);
            let turn = run_turn(&AiRouter::new("gemini_primary"), row(), &[("user", "Hi")], &db, Workload::Tools, false).await;
            let error = turn.reply.clone().unwrap_err();
            assert!(error.starts_with("Bedrock converse: "), "{error}");
            assert!(error.contains("ModelStreamErrorException"), "{error}");
            assert_eq!(server.seen().len(), 1);
            assert_eq!(turn.window_lines(), vec![status("Composing response...", "responding"), token("Partly"), "chat-state {\"state\":\"idle\"}".to_string()]);
            assert!(rows(&db).is_empty());
        });
    }

    /// A stream that ends without its stop is broken (P07): the window goes
    /// back to idle, and the usage it did report is stored, since AWS bills
    /// it.
    #[test]
    fn a_stream_without_its_stop() {
        with_credentials(|db| async move {
            let server = serve(vec![stream(&[
                ("messageStart", json!({"role": "assistant"})),
                ("contentBlockDelta", json!({"contentBlockIndex": 0, "delta": {"text": "Partly"}})),
                ("metadata", json!({"usage": usage(40, 2)})),
            ])])
            .await;
            let _aws = point_bedrock_at(&server.base);
            let turn = run_turn(&AiRouter::new("gemini_primary"), row(), &[("user", "Hi")], &db, Workload::Tools, false).await;
            let error = turn.reply.clone().unwrap_err();
            assert!(error.contains("Bedrock stream ended before the reply was complete"), "{error}");
            assert_eq!(turn.window_lines().last().unwrap(), "chat-state {\"state\":\"idle\"}");
            assert_eq!(rows(&db), vec![one("bedrock", "chat", (40, 2, 0, 0))]);
        });
    }

    /// No saved credentials: nothing is sent.
    #[tokio::test]
    async fn no_credentials() {
        let db = crate::db::test_database();
        let turn = run_turn(&AiRouter::new("gemini_primary"), row(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply, Err("bedrock: AWS credentials not configured in Settings".into()));
    }

    /// The fallback on an empty last round did not stream: it reaches the
    /// window as one token and the voice in one piece.
    #[test]
    fn the_fallback_is_shown_and_spoken() {
        with_credentials(|db| async move {
            let _registry = crate::ai::registry::test_override::with(|r| r.providers.iter_mut().find(|p| p.id == "bedrock").unwrap().limits.max_tool_rounds = Some(2));
            let call = converse(json!([{"toolUse": {"toolUseId": "tu_1", "name": "remember", "input": {"content": "Kenny is my accountant"}}}]), "tool_use", usage(10, 1));
            let server = serve(vec![call, converse(json!([]), "end_turn", usage(10, 0))]).await;
            let _aws = point_bedrock_at(&server.base);
            let turn = run_turn(&AiRouter::new("gemini_primary"), row(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
            let fallback = fallback(&db);
            assert_eq!(turn.reply.as_ref(), Ok(&fallback));
            let lines = turn.window_lines();
            assert_eq!(&lines[lines.len() - 3..], &[status("Composing response...", "responding"), token(&fallback), token_done()]);
            assert_eq!(turn.voice.last(), Some(&format!("text: {fallback}")));
        });
    }

    /// Reasoning the model sent in a round that calls a tool goes back with
    /// the call as it came: its text and signature, or its redacted form
    /// (main sent AWS's reply back whole).
    #[test]
    fn reasoning_goes_back_as_it_came() {
        with_credentials(|db| async move {
            let thought = json!({"reasoningContent": {"reasoningText": {"text": "The user wants this kept.", "signature": "c2lnbmF0dXJl"}}});
            let hidden = json!({"reasoningContent": {"redactedContent": "cmVkYWN0ZWQ="}});
            let call = json!({"toolUse": {"toolUseId": "tu_1", "name": "remember", "input": {"content": "Kenny is my accountant"}}});
            let server = serve(vec![
                converse(json!([thought.clone(), hidden.clone(), call.clone()]), "tool_use", usage(100, 10)),
                converse(json!([{"text": "Saved."}]), "end_turn", usage(150, 5)),
            ])
            .await;
            let _aws = point_bedrock_at(&server.base);
            let turn = run_turn(&AiRouter::new("gemini_primary"), row(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
            assert_eq!(turn.reply.as_deref(), Ok("Saved."));
            let seen = server.seen();
            assert_eq!(seen.len(), 2);
            assert_eq!(seen[1].body["messages"][1], json!({"role": "assistant", "content": [thought, hidden, call]}));
        });
    }

    /// A call that takes no arguments streams no input: it runs with none,
    /// and goes back as the empty object.
    #[test]
    fn a_call_with_no_input_runs_without_arguments() {
        with_credentials(|db| async move {
            let server = serve(vec![
                stream(&[
                    ("messageStart", json!({"role": "assistant"})),
                    ("contentBlockStart", json!({"contentBlockIndex": 0, "start": {"toolUse": {"toolUseId": "tu_1", "name": "list_tasks"}}})),
                    ("contentBlockStop", json!({"contentBlockIndex": 0})),
                    ("messageStop", json!({"stopReason": "tool_use"})),
                    ("metadata", json!({"usage": usage(100, 10)})),
                ]),
                converse(json!([{"text": "No tasks."}]), "end_turn", usage(150, 5)),
            ])
            .await;
            let _aws = point_bedrock_at(&server.base);
            let turn = run_turn(&AiRouter::new("gemini_primary"), row(), &[("user", "What are my tasks?")], &db, Workload::Tools, true).await;
            assert_eq!(turn.reply.as_deref(), Ok("No tasks."));
            let second = &server.seen()[1].body;
            assert_eq!(second["messages"][1], json!({"role": "assistant", "content": [{"toolUse": {"toolUseId": "tu_1", "name": "list_tasks", "input": {}}}]}));
            assert_eq!(second["messages"][2]["content"][0]["toolResult"]["toolUseId"], "tu_1");
        });
    }

    /// A reply that stops for tools but names none still ends its round:
    /// what it said goes back, with no results, and the model is asked
    /// again (as on main; see "Found and not fixed").
    #[test]
    fn a_tool_use_stop_without_a_call_runs_the_round() {
        with_credentials(|db| async move {
            let server = serve(vec![
                converse(json!([{"text": "Checking."}]), "tool_use", usage(100, 10)),
                converse(json!([{"text": "Nothing to do."}]), "end_turn", usage(150, 5)),
            ])
            .await;
            let _aws = point_bedrock_at(&server.base);
            let turn = run_turn(&AiRouter::new("gemini_primary"), row(), &[("user", "Hi")], &db, Workload::Tools, true).await;
            assert_eq!(turn.reply.as_deref(), Ok("Nothing to do."));
            let seen = server.seen();
            assert_eq!(seen.len(), 2);
            assert_eq!(&seen[1].body["messages"].as_array().unwrap()[1..], &[json!({"role": "assistant", "content": [{"text": "Checking."}]}), json!({"role": "user", "content": []})]);
        });
    }

    /// An empty text block is not sent back: Converse refuses one.
    #[test]
    fn empty_text_is_not_sent_back() {
        with_credentials(|db| async move {
            let call = json!({"toolUse": {"toolUseId": "tu_1", "name": "remember", "input": {"content": "Kenny is my accountant"}}});
            let server = serve(vec![
                converse(json!([{"text": ""}, call.clone()]), "tool_use", usage(100, 10)),
                converse(json!([{"text": "Saved."}]), "end_turn", usage(150, 5)),
            ])
            .await;
            let _aws = point_bedrock_at(&server.base);
            let turn = run_turn(&AiRouter::new("gemini_primary"), row(), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
            assert_eq!(turn.reply.as_deref(), Ok("Saved."));
            assert_eq!(server.seen()[1].body["messages"][1], json!({"role": "assistant", "content": [call]}));
        });
    }
}

// ---------------------------------------------------------------------------
// Local servers (Ollama, vLLM, any OpenAI-compatible server on this Mac)
// ---------------------------------------------------------------------------

mod local_wire {
    use super::*;
    use crate::ai::local::backend::{BackendType, LocalEndpoint};

    fn endpoint(url: &str, backend_type: BackendType) -> LocalEndpoint {
        LocalEndpoint { id: "lm".into(), name: "Local".into(), url: url.into(), backend_type, api_key: None, use_tls: false, connection_timeout_ms: 5000, keep_alive_minutes: 30, is_active: true, last_health_check: None, last_health_status: None }
    }

    fn router(url: &str, backend_type: BackendType) -> AiRouter {
        let mut router = AiRouter::new("gemini_primary");
        router.set_local_endpoints(vec![endpoint(url, backend_type)]);
        router
    }

    fn row(model: &str) -> ProviderChainEntry {
        ProviderChainEntry { position: 0, provider_type: "local".into(), endpoint_id: Some("lm".into()), model_id: Some(model.into()), enabled: true, base_url: None }
    }

    /// Saves the model's settings, as Settings does.
    fn overrides(db: &crate::db::Database, url: &str, model: &str, context_length: Option<u32>, tool_capability: &str) {
        let conn = db.conn.lock().unwrap();
        conn.execute("INSERT OR IGNORE INTO local_endpoints (id, name, url, backend_type) VALUES ('lm', 'Local', ?1, 'vllm')", [url]).unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO local_model_overrides (endpoint_id, model_id, context_length, tool_capability) VALUES ('lm', ?1, ?2, ?3)",
            rusqlite::params![model, context_length, tool_capability],
        )
        .unwrap();
    }

    fn local_row(feature: &str, model: &str, input: i64, output: i64) -> Row {
        Row { provider: "local".into(), feature: feature.into(), model: model.into(), input, output, cache_read: 0, cache_write: 0, cost: Some(0), price_unknown: false, registry_version: crate::ai::registry::current().version as i64 }
    }

    fn system_of(body: &Value) -> String {
        assert_eq!(body["messages"][0]["role"], "system");
        let system = body["messages"][0]["content"].as_str().unwrap().to_string();
        assert_app_system_prompt(&system);
        system
    }

    fn marked(body: &Value) -> Value {
        let mut body = body.clone();
        system_of(&body);
        body["messages"][0]["content"] = json!("<system>");
        if body.get("tools").is_some() {
            assert_eq!(body["tools"], json!(openai_wire::openai_tools()));
            body["tools"] = json!("<tools>");
        }
        body
    }

    fn text_reply(text: &str, usage: Option<(i64, i64)>) -> Reply {
        let mut events = vec![json!({"choices": [{"delta": {"content": text}, "finish_reason": "stop"}]})];
        if let Some((prompt, completion)) = usage {
            events.push(json!({"choices": [], "usage": {"prompt_tokens": prompt, "completion_tokens": completion, "prompt_tokens_details": {"cached_tokens": 50}}}));
        }
        Reply::openai_sse(&events)
    }

    /// A model that calls tools itself (vLLM): every tool, the local output
    /// cap, the usage asked for, and the row stored at no cost without the
    /// cache figures.
    #[tokio::test]
    async fn a_native_text_turn() {
        let server = serve(vec![text_reply("Hi.", Some((300, 20)))]).await;
        let db = crate::db::test_database();
        let turn = run_turn(&router(&server.base, BackendType::Vllm), row("my-model"), &[("user", "Hi"), ("assistant", " "), ("user", "What is on today?")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hi."));
        let seen = server.seen();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].path, "/v1/chat/completions");
        assert_eq!(seen[0].header("authorization"), None);
        let context = crate::ai::models::limits("ollama").default_context_tokens.unwrap();
        assert_eq!(
            marked(&seen[0].body),
            json!({
                "model": "my-model",
                "messages": [{"role": "system", "content": "<system>"}, {"role": "user", "content": "Hi"}, {"role": "user", "content": "What is on today?"}],
                "tools": "<tools>",
                "max_tokens": crate::ai::models::local_chat_max_output_tokens(context),
                "stream": true,
                "stream_options": {"include_usage": true}
            })
        );
        assert_eq!(turn.window_lines(), vec![status("Composing response...", "responding"), token("Hi."), token_done()]);
        assert_eq!(rows(&db), vec![local_row("chat", "my-model", 300, 20)]);
    }

    #[tokio::test]
    async fn a_native_tool_turn() {
        let server = serve(vec![
            Reply::openai_sse(&[
                json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": "remember", "arguments": "{\"content\":"}}]}}]}),
                json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": "\"Kenny is my accountant\"}"}}]}, "finish_reason": "tool_calls"}]}),
                json!({"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 10}}),
            ]),
            text_reply("Saved.", Some((150, 5))),
        ])
        .await;
        let db = crate::db::test_database();
        let mut router = router(&server.base, BackendType::Ollama);
        router.local_endpoints[0].api_key = Some("local-fixture-key".into());
        // A model of a family that calls tools itself (the registry's list).
        let turn = run_turn(&router, row("qwen3:8b"), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        assert_eq!(memories(&db), vec!["Kenny is my accountant"]);
        assert_eq!(turn.ledger.count(), 1);
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].header("authorization"), Some("Bearer local-fixture-key"));
        let result = remembered("Kenny is my accountant").await;
        assert_eq!(
            marked(&seen[1].body)["messages"],
            json!([
                {"role": "system", "content": "<system>"},
                {"role": "user", "content": "Remember Kenny is my accountant"},
                {"role": "assistant", "tool_calls": [{"id": "call_1", "type": "function", "function": {"name": "remember", "arguments": REMEMBER_ARGS}}]},
                {"role": "tool", "content": result, "tool_call_id": "call_1"}
            ])
        );
        assert_eq!(
            turn.window_lines(),
            vec![
                planning("remember"),
                tool_call("remember"),
                running(tools::tool_status_label("remember"), json!(tools::tool_status_detail("remember", REMEMBER_ARGS))),
                status("Reviewing tool results...", "thinking"),
                status("Composing response...", "responding"),
                token("Saved."),
                token_done(),
            ]
        );
        assert_eq!(rows(&db), vec![local_row("tools", "qwen3:8b", 250, 15)]);
    }

    /// The last allowed round sends tool_choice none, and a call the model
    /// still asks for there is not run.
    #[tokio::test]
    async fn the_last_round() {
        let _registry = crate::ai::registry::test_override::with(|r| r.providers.iter_mut().find(|p| p.id == "ollama").unwrap().limits.max_tool_rounds = Some(2));
        let call = |id: &str, args: &str| Reply::openai_sse(&[json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": id, "type": "function", "function": {"name": "remember", "arguments": args}}]}, "finish_reason": "tool_calls"}]})]);
        let server = serve(vec![call("call_1", REMEMBER_ARGS), call("call_2", DENTIST_ARGS)]).await;
        let db = crate::db::test_database();
        let turn = run_turn(&router(&server.base, BackendType::Vllm), row("my-model"), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply, Ok(fallback(&db)));
        assert_eq!(memories(&db), vec!["Kenny is my accountant"], "the last round runs no tool");
        assert_eq!(turn.ledger.count(), 1, "the last round runs no tool");
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0].body.get("tool_choice"), None);
        assert_eq!(seen[1].body["tool_choice"], "none");
    }

    /// A model that calls tools itself runs its calls only when it stops to
    /// call them (`tool_calls`), as before P07: calls in a reply that ended
    /// for another reason are not run.
    #[tokio::test]
    async fn calls_run_only_on_a_tool_calls_stop() {
        let server = serve(vec![Reply::openai_sse(&[
            json!({"choices": [{"delta": {"content": "Done."}}]}),
            json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": "remember", "arguments": REMEMBER_ARGS}}]}, "finish_reason": "stop"}]}),
        ])])
        .await;
        let db = crate::db::test_database();
        let turn = run_turn(&router(&server.base, BackendType::Vllm), row("my-model"), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Done."));
        assert!(memories(&db).is_empty());
        assert_eq!(server.seen().len(), 1);
    }

    /// Calls streamed whole without an index are told apart by id, as on
    /// OpenAI's own parser (P07: they all went to one slot before), and a
    /// usage chunk whose choices are null still counts.
    #[tokio::test]
    async fn calls_without_an_index_are_told_apart_by_id() {
        let call = |id: &str, content: &str| json!({"choices": [{"delta": {"tool_calls": [{"id": id, "type": "function", "function": {"name": "remember", "arguments": json!({"content": content}).to_string()}}]}}]});
        let server = serve(vec![
            Reply::openai_sse(&[
                call("call_a", "First fact"),
                call("call_b", "Second fact"),
                json!({"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}),
                json!({"choices": null, "usage": {"prompt_tokens": 100, "completion_tokens": 10}}),
            ]),
            text_reply("Saved.", Some((150, 5))),
        ])
        .await;
        let db = crate::db::test_database();
        let turn = run_turn(&router(&server.base, BackendType::Ollama), row("qwen3:8b"), &[("user", "Remember two facts")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        assert_eq!(memories(&db), vec!["First fact", "Second fact"]);
        let seen = server.seen();
        let ids: Vec<&str> = seen[1].body["messages"][2]["tool_calls"].as_array().unwrap().iter().map(|c| c["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["call_a", "call_b"]);
        assert_eq!(rows(&db), vec![local_row("tools", "qwen3:8b", 250, 15)]);
    }

    /// A described call with `"arguments": null` takes no arguments and
    /// runs, as on main (R3-m3).
    #[tokio::test]
    async fn a_described_call_with_null_arguments_runs() {
        let server = serve(vec![
            Reply::openai_sse(&[json!({"choices": [{"delta": {"content": r#"{"tool_calls":[{"name":"list_tasks","arguments":null}]}"#}, "finish_reason": "stop"}]})]),
            Reply::openai_sse(&[json!({"choices": [{"delta": {"content": "{\"response\":\"No tasks.\"}"}, "finish_reason": "stop"}]})]),
        ])
        .await;
        let db = crate::db::test_database();
        let turn = run_turn(&router(&server.base, BackendType::Generic), row("my-model"), &[("user", "What are my tasks?")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("No tasks."));
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        let returned = seen[1].body["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap().to_string();
        assert!(returned.starts_with("Tool 'list_tasks' returned: "), "{returned}");
    }

    /// A described call that is refused (its arguments are not an object,
    /// or the reply was stopped by the length limit) is never the answer:
    /// the turn ends with the sentence, not the tool-call JSON, and nothing
    /// runs (R3-m3). The parser keeps no other text from a reply that holds
    /// calls (a "response" beside them is dropped, as when they run), so the
    /// sentence is the whole answer.
    #[tokio::test]
    async fn a_refused_described_call_ends_with_the_sentence() {
        for (call, stop) in [
            (r#"{"tool_calls":[{"name":"remember","arguments":"Kenny is my accountant"}]}"#, "stop"),
            (r#"{"tool_calls":[{"name":"remember","arguments":["Kenny"]}],"response":"Saving it."}"#, "stop"),
            (r#"{"tool_calls":[{"name":"remember","arguments":{"content":"Kenny is my accountant"}}]}"#, "length"),
        ] {
            let server = serve(vec![Reply::openai_sse(&[json!({"choices": [{"delta": {"content": call}, "finish_reason": stop}]})])]).await;
            let db = crate::db::test_database();
            let turn = run_turn(&router(&server.base, BackendType::Generic), row("my-model"), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
            assert_eq!(turn.reply.as_ref(), Ok(&refusal_sentence(&db)), "{call}");
            assert!(memories(&db).is_empty(), "{call}");
            assert_eq!(turn.ledger.count(), 0, "{call}");
            assert_eq!(server.seen().len(), 1, "{call}");
        }
    }

    /// A model that cannot call tools itself (any server JARVIS cannot ask):
    /// the tools are described in the system prompt, the reply is asked for
    /// as JSON, a call in it runs, and its result goes back in words. A
    /// generic server is not asked for usage.
    #[tokio::test]
    async fn a_prompt_injected_tool_turn() {
        let call = r#"{"tool_calls":[{"name":"remember","arguments":{"content":"Kenny is my accountant"}}]}"#;
        let (head, tail) = call.split_at(20);
        let server = serve(vec![
            Reply::openai_sse(&[json!({"choices": [{"delta": {"content": head}}]}), json!({"choices": [{"delta": {"content": tail}, "finish_reason": "stop"}]})]),
            Reply::openai_sse(&[json!({"choices": [{"delta": {"content": "{\"response\":\"Saved.\"}"}, "finish_reason": "stop"}]})]),
        ])
        .await;
        let db = crate::db::test_database();
        let question = "Remember Kenny is my accountant";
        let turn = run_turn(&router(&server.base, BackendType::Generic), row("my-model"), &[("user", question)], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        assert_eq!(memories(&db), vec!["Kenny is my accountant"]);
        let seen = server.seen();
        assert_eq!(seen.len(), 2);
        let context = crate::ai::models::limits("ollama").default_context_tokens.unwrap();
        let relevant = crate::ai::local::prompt_inject::select_relevant_tools(&tools::get_tool_definitions(), question, crate::ai::local::context::ContextManager::max_tools_for_context(context));
        assert!(system_of(&seen[0].body).ends_with(&crate::ai::local::prompt_inject::build_tool_injection_prompt(&relevant)));
        assert_eq!(
            marked(&seen[0].body),
            json!({
                "model": "my-model",
                "messages": [{"role": "system", "content": "<system>"}, {"role": "user", "content": question}],
                "max_tokens": crate::ai::models::local_chat_max_output_tokens(context),
                "stream": true,
                "response_format": {"type": "json_object"}
            })
        );
        let result = remembered("Kenny is my accountant").await;
        assert_eq!(
            marked(&seen[1].body)["messages"],
            json!([
                {"role": "system", "content": "<system>"},
                {"role": "user", "content": question},
                {"role": "assistant", "content": call},
                {"role": "user", "content": format!("Tool 'remember' returned: {result}\n\nNow respond to the user based on this result. Do NOT call any more tools. Respond in plain text.")}
            ])
        );
        assert_eq!(
            turn.window_lines(),
            vec![
                status("Composing response...", "responding"),
                token(head),
                token(tail),
                running(tools::tool_status_label("remember"), json!(tools::tool_status_detail("remember", REMEMBER_ARGS))),
                status("Reviewing tool results...", "thinking"),
                status("Composing response...", "responding"),
                token("{\"response\":\"Saved.\"}"),
                token_done(),
            ]
        );
        assert_eq!(rows(&db), vec![local_row("tools", "my-model", 0, 0)]);
    }

    /// A model set to chat only, or with a context under 4,096 tokens, is
    /// sent no tools and no JSON request.
    #[tokio::test]
    async fn a_chat_only_turn() {
        let server = serve(vec![text_reply("Hi.", None), text_reply("Hi again.", None)]).await;
        let db = crate::db::test_database();
        overrides(&db, &server.base, "my-model", None, "chat_only");
        overrides(&db, &server.base, "small-model", Some(2048), "auto");
        let router = router(&server.base, BackendType::Vllm);
        let turn = run_turn(&router, row("my-model"), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hi."));
        let turn = run_turn(&router, row("small-model"), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hi again."));
        let seen = server.seen();
        let context = crate::ai::models::limits("ollama").default_context_tokens.unwrap();
        for (request, model, context) in [(&seen[0], "my-model", context), (&seen[1], "small-model", 2048)] {
            assert_eq!(
                marked(&request.body),
                json!({
                    "model": model,
                    "messages": [{"role": "system", "content": "<system>"}, {"role": "user", "content": "Hi"}],
                    "max_tokens": crate::ai::models::local_chat_max_output_tokens(context),
                    "stream": true,
                    "stream_options": {"include_usage": true}
                })
            );
        }
        assert_eq!(rows(&db), vec![local_row("chat", "my-model", 0, 0), local_row("chat", "small-model", 0, 0)]);
    }

    /// A model that takes no tools, by the user's setting or a small
    /// context, is told so at the end of its system prompt, after the
    /// prompt that tells models to use tools (P07, the lead's ruling: not
    /// in the reply). A model that takes tools is not.
    #[tokio::test]
    async fn a_model_without_tools_is_told_it_has_none() {
        let server = serve((0..4).map(|_| text_reply("Hi.", None)).collect()).await;
        let db = crate::db::test_database();
        overrides(&db, &server.base, "my-model", None, "chat_only");
        overrides(&db, &server.base, "small-model", Some(2048), "auto");
        overrides(&db, &server.base, "json-model", None, "prompt_injected");
        let router = router(&server.base, BackendType::Vllm);
        for model in ["my-model", "small-model", "json-model", "qwen3:8b"] {
            let turn = run_turn(&router, row(model), &[("user", "What is on my calendar?")], &db, Workload::Tools, false).await;
            assert_eq!(turn.reply.as_deref(), Ok("Hi."));
        }
        let seen = server.seen();
        let systems: Vec<String> = seen.iter().map(|request| system_of(&request.body)).collect();
        assert!(systems[0].ends_with(crate::ai::local::NO_TOOLS_NOTE), "chat only: {}", systems[0]);
        assert!(systems[1].ends_with(crate::ai::local::NO_TOOLS_NOTE), "small context");
        assert_eq!(systems.iter().filter(|system| system.contains(crate::ai::local::NO_TOOLS_NOTE)).count(), 2, "described or native tools: not told");
        assert!(crate::ai::local::NO_TOOLS_NOTE.contains("this model cannot use tools"));
    }

    /// A refusal is not sent again and stores nothing.
    #[tokio::test]
    async fn a_refused_request() {
        let server = serve(vec![Reply::json(500, json!({"error": "model not loaded"}))]).await;
        let db = crate::db::test_database();
        let turn = run_turn(&router(&server.base, BackendType::Vllm), row("my-model"), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply, Err(format!("Local LLM API error 500 Internal Server Error: {}", json!({"error": "model not loaded"}))));
        assert_eq!(server.seen().len(), 1);
        assert!(rows(&db).is_empty());
    }

    /// Pieces with neither an index nor an id: a piece goes to the call at
    /// its position in the chunk. A call streamed in pieces, with the id and
    /// name on the first, is one call (as before P07); two whole calls in
    /// one chunk are two calls (before P07 a local server's pieces without
    /// an index all went to the first call).
    #[tokio::test]
    async fn pieces_without_an_index_or_an_id_go_by_position() {
        let server = serve(vec![
            Reply::openai_sse(&[
                json!({"choices": [{"delta": {"tool_calls": [{"id": "call_a", "type": "function", "function": {"name": "remember", "arguments": "{\"content\":"}}]}}]}),
                json!({"choices": [{"delta": {"tool_calls": [{"function": {"arguments": "\"Kenny is my accountant\"}"}}]}, "finish_reason": "tool_calls"}]}),
            ]),
            text_reply("Saved.", None),
            Reply::openai_sse(&[json!({"choices": [{"delta": {"tool_calls": [
                {"type": "function", "function": {"name": "remember", "arguments": "{\"content\":\"First fact\"}"}},
                {"type": "function", "function": {"name": "remember", "arguments": "{\"content\":\"Second fact\"}"}}
            ]}, "finish_reason": "tool_calls"}]})]),
            text_reply("Saved both.", None),
        ])
        .await;
        let db = crate::db::test_database();
        let router = router(&server.base, BackendType::Ollama);
        let turn = run_turn(&router, row("qwen3:8b"), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        assert_eq!(turn.ledger.count(), 1);
        assert_eq!(memories(&db), vec!["Kenny is my accountant"]);
        let turn = run_turn(&router, row("qwen3:8b"), &[("user", "Remember two facts")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved both."));
        assert_eq!(turn.ledger.count(), 2);
        assert_eq!(memories(&db).len(), 3);
        let seen = server.seen();
        assert_eq!(seen[1].body["messages"][2]["tool_calls"], json!([{"id": "call_a", "type": "function", "function": {"name": "remember", "arguments": REMEMBER_ARGS}}]));
    }

    /// A local server that refuses the tools field: Ollama answers 400
    /// "... does not support tools" for a model JARVIS took, by its family
    /// name, for one that calls tools. The turn ends on the error card after
    /// one request: no request without tools, no change to described tools,
    /// as before P07. Ollama's error is a plain string, not
    /// `error.message`, so the card shows no reason from the server.
    #[tokio::test]
    async fn a_server_that_refuses_the_tools_field_ends_on_the_error_card() {
        let server = serve(vec![Reply::json(400, json!({"error": "registry.ollama.ai/library/qwen3:8b does not support tools"}))]).await;
        let db = crate::db::test_database();
        let router = router(&server.base, BackendType::Ollama);
        let entry = row("qwen3:8b");
        let window = Window::default();
        let ledger = SideEffectLedger::new();
        let auth = Arc::new(crate::auth::google::GoogleAuth::new_empty());
        let messages: Vec<(String, String)> = vec![("user".into(), "What is on my calendar?".into())];
        let (messages, window_ref, auth_ref, ledger_ref, router_ref, db_ref) = (&messages, &window, &auth, &ledger, &router, &db);
        let reply = cost::with_feature(
            cost::Feature::Chat,
            crate::ai::run_chosen(
                Some(entry.clone()),
                None,
                &[entry],
                cost::Feature::Chat,
                Workload::Tools,
                &ledger,
                crate::ai::bedrock::UiLanguage::En,
                &crate::ai::resends_inside,
                &|_| true,
                |_, _| {},
                move |row| router_ref.send_one(row, messages.clone(), db_ref, auth_ref, window_ref, None, Workload::Tools, ledger_ref),
            ),
        )
        .await;
        let card = crate::ai::failure::parse(&reply.expect_err("refused")).expect("a card");
        let seen = server.seen();
        assert_eq!(seen.len(), 1, "sent once");
        assert!(seen[0].body["tools"].as_array().is_some_and(|tools| !tools.is_empty()), "the tools field went with it");
        let label = card["model"]["label"].as_str().unwrap().to_string();
        assert_eq!(card["code"], "bad_request");
        assert_eq!(card["message"], format!("{label} did not accept this request (400). Check the chosen model, or pick another one."));
        assert_eq!(card["provider_reason"], Value::Null);
    }

    /// The three shapes of the R5 ruling, for pieces that carry neither an
    /// index nor an id. A call whose arguments arrive over several chunks is
    /// one call. Two whole calls in one chunk are two calls, and the
    /// approval card is asked once for each: declined, each gets its own
    /// refusal and nothing is saved; allowed, each runs once. Before P07 a
    /// local server's pieces all went to the first call, so the two calls
    /// became one whose arguments are not JSON.
    #[tokio::test]
    async fn pieces_with_neither_an_index_nor_an_id() {
        let two_calls = || {
            Reply::openai_sse(&[json!({"choices": [{"delta": {"tool_calls": [
                {"type": "function", "function": {"name": "remember", "arguments": "{\"content\":\"First fact\"}"}},
                {"type": "function", "function": {"name": "remember", "arguments": "{\"content\":\"Second fact\"}"}}
            ]}, "finish_reason": "tool_calls"}]})])
        };
        let server = serve(vec![
            Reply::openai_sse(&[
                json!({"choices": [{"delta": {"tool_calls": [{"type": "function", "function": {"name": "remember", "arguments": "{\"content\":"}}]}}]}),
                json!({"choices": [{"delta": {"tool_calls": [{"function": {"arguments": "\"Kenny is my"}}]}}]}),
                json!({"choices": [{"delta": {"tool_calls": [{"function": {"arguments": " accountant\"}"}}]}, "finish_reason": "tool_calls"}]}),
            ]),
            text_reply("Saved.", None),
            two_calls(),
            text_reply("Not saved.", None),
            two_calls(),
            text_reply("Saved both.", None),
        ])
        .await;
        let db = crate::db::test_database();
        let router = router(&server.base, BackendType::Ollama);
        let tool_messages = |body: &Value| body["messages"].as_array().unwrap().iter().filter(|m| m["role"] == "tool").map(|m| m["content"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        let whole = |content: &str| json!({"id": "", "type": "function", "function": {"name": "remember", "arguments": json!({"content": content}).to_string()}});

        let turn = run_turn(&router, row("qwen3:8b"), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved."));
        assert_eq!(turn.ledger.count(), 1);
        assert_eq!(memories(&db), vec!["Kenny is my accountant"]);
        assert_eq!(server.seen()[1].body["messages"][2]["tool_calls"], json!([whole("Kenny is my accountant")]));

        let turn = run_turn(&router, row("qwen3:8b"), &[("user", "Remember two facts")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Not saved."));
        assert_eq!(turn.ledger.count(), 2, "each call is noted once");
        let seen = server.seen();
        assert_eq!(seen[3].body["messages"][2]["tool_calls"], json!([whole("First fact"), whole("Second fact")]));
        // The first card is refused, so the second call of the round is not asked.
        let refused = "The user did not allow remember, so nothing was changed. Do not try again unless the user asks.".to_string();
        let not_asked = "The user did not allow an earlier action in the same batch of calls, so remember was not asked for and nothing was changed. Tell the user it was left undone; do not try again unless the user asks.".to_string();
        assert_eq!(tool_messages(&seen[3].body), vec![refused, not_asked]);
        assert_eq!(memories(&db), vec!["Kenny is my accountant"]);

        let turn = run_turn(&router, row("qwen3:8b"), &[("user", "Remember two facts")], &db, Workload::Tools, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved both."));
        assert_eq!(turn.ledger.count(), 2);
        let mut saved = memories(&db);
        saved.sort();
        assert_eq!(saved, vec!["First fact", "Kenny is my accountant", "Second fact"], "each call ran once");
        assert_eq!(tool_messages(&server.seen()[5].body).len(), 2);
    }

    /// A turn a local model ran without tools is noted for the chat window:
    /// by the user's "chat only" setting, by a context too small for the
    /// tools, or by a model detected as chat only. A model with tools,
    /// native or described, is not. The sentence is in neither the reply
    /// nor the voice.
    #[tokio::test]
    async fn a_turn_without_tools_is_noted() {
        let server = serve((0..4).map(|_| text_reply("Hi.", None)).collect()).await;
        let db = crate::db::test_database();
        overrides(&db, &server.base, "my-model", None, "chat_only");
        overrides(&db, &server.base, "small-model", Some(2048), "auto");
        overrides(&db, &server.base, "json-model", None, "prompt_injected");
        let router = router(&server.base, BackendType::Vllm);
        let notes = [crate::ai::local::no_tools_answer_note(crate::ai::bedrock::UiLanguage::En), crate::ai::local::no_tools_answer_note(crate::ai::bedrock::UiLanguage::ZhHk)];
        for (model, noted) in [("my-model", true), ("small-model", true), ("json-model", false), ("qwen3:8b", false)] {
            let (turn, without_tools) = crate::ai::local::noting_no_tools(run_turn(&router, row(model), &[("user", "What is on my calendar?")], &db, Workload::Tools, false)).await;
            assert_eq!(without_tools, noted, "{model}");
            assert_eq!(turn.reply.as_deref(), Ok("Hi."), "{model}");
            assert!(!turn.voice.iter().chain(turn.window_lines().iter()).any(|line| notes.iter().any(|note| line.contains(note.as_str()))), "{model}");
        }
        // Detected as chat only. No server reports it today (Ollama: native
        // or described; vLLM: native; others: described), so the model is
        // made with that detection directly.
        use crate::ai::local::backend::ToolCapability;
        let detected = |capability: ToolCapability| crate::ai::local::LocalChat::new(endpoint(&server.base, BackendType::Vllm), capability, 8192, Some("auto"));
        let chat_only = detected(ToolCapability::ChatOnly);
        let ((), without_tools) = crate::ai::local::noting_no_tools(async { let _ = chat_only.prepare(String::new(), Vec::new(), &[]); }).await;
        assert!(without_tools, "detected as chat only");
        let native = detected(ToolCapability::Native);
        let ((), without_tools) = crate::ai::local::noting_no_tools(async { let _ = native.prepare(String::new(), Vec::new(), &[]); }).await;
        assert!(!without_tools, "detected as native");
    }

    /// A turn on this Mac is stored only when it succeeds: a turn that
    /// fails after a tool round stores nothing, though the first request
    /// reported usage.
    #[tokio::test]
    async fn a_turn_that_fails_after_a_tool_round_stores_nothing() {
        let server = serve(vec![
            Reply::openai_sse(&[
                json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": "remember", "arguments": REMEMBER_ARGS}}]}, "finish_reason": "tool_calls"}]}),
                json!({"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 10}}),
            ]),
            Reply::json(500, json!({"error": "model unloaded"})),
        ])
        .await;
        let db = crate::db::test_database();
        let turn = run_turn(&router(&server.base, BackendType::Vllm), row("my-model"), &[("user", "Remember Kenny is my accountant")], &db, Workload::Tools, true).await;
        assert!(turn.reply.is_err());
        assert_eq!(server.seen().len(), 2);
        assert!(rows(&db).is_empty());
    }
}

// ---------------------------------------------------------------------------
// JARVIS AI (the managed service, behind JARVIS's own server)
// ---------------------------------------------------------------------------

pub(crate) mod jarvis_wire {
    use super::*;
    use crate::ai::complete::{complete, Request};
    use crate::ai::failure::{self, Code};
    use crate::ai::jarvis_proxy::{self, tests::{offer, Offered}};

    /// The model the fixture server says ran. No request names one.
    pub(super) const SERVER_MODEL: &str = "qwen.qwen3-32b-v1:0";

    pub(super) fn delta(text: &str) -> Value {
        json!({"type": "delta", "text": text})
    }

    pub(super) fn tool_use(id: &str, name: &str, input: Value) -> Value {
        json!({"type": "tool_use", "toolUseId": id, "name": name, "input": input})
    }

    /// The server's last event: why the reply stopped and what it billed.
    pub(super) fn done(stop: &str, input: i64, output: i64, billed: i64) -> Value {
        json!({"type": "done", "stopReason": stop, "modelId": SERVER_MODEL, "inputTokens": input, "outputTokens": output, "billedMicros": billed, "period": {"key": "gauto-trial", "usedMicros": billed, "capMicros": 1_000_000}})
    }

    pub(super) fn refusal(status: u16, code: &str) -> Reply {
        Reply::json(status, json!({"error": code}))
    }

    /// The saved row, as Settings writes it.
    pub(super) fn row() -> ProviderChainEntry {
        ProviderChainEntry { position: 0, provider_type: "jarvis_ai".into(), endpoint_id: None, model_id: None, enabled: true, base_url: None }
    }

    /// The row one request is stored as: the server's model, tokens and
    /// charge, whatever the price list here would say.
    pub(super) fn billed_row(feature: &str, input: i64, output: i64, billed: i64) -> Row {
        Row {
            provider: "jarvis_ai".into(),
            feature: feature.into(),
            model: SERVER_MODEL.into(),
            input,
            output,
            cache_read: 0,
            cache_write: 0,
            cost: Some(billed),
            price_unknown: false,
            registry_version: crate::ai::registry::current().version as i64,
        }
    }

    /// The service offered at a loopback server that sends `replies`.
    struct On {
        server: Loopback,
        router: AiRouter,
        offered: Offered,
    }

    async fn on(replies: Vec<Reply>) -> On {
        let server = serve(replies).await;
        let offered = offer(&server.base);
        let mut router = AiRouter::new("gemini_primary");
        router.set_provider_chain(vec![row()]);
        On { server, router, offered }
    }

    impl On {
        async fn turn(&self, text: &str, db: &crate::db::Database, approve: bool) -> Turn {
            run_turn(&self.router, row(), &[("user", text)], db, Workload::Tools, approve).await
        }

        /// A chat turn as the router sends it (`run_chosen`): what it
        /// returned, and how many requests reached the server.
        async fn chat(&self, db: &crate::db::Database) -> (usize, Result<String, String>) {
            let window = Window::default();
            let ledger = SideEffectLedger::new();
            let auth = Arc::new(crate::auth::google::GoogleAuth::new_empty());
            let configured = self.router.configured(db).await;
            let messages: Vec<(String, String)> = vec![("user".into(), "Hi".into())];
            let (messages, window_ref, auth_ref, ledger_ref, router_ref) = (&messages, &window, &auth, &ledger, &self.router);
            let reply = cost::with_feature(
                cost::Feature::Chat,
                crate::ai::run_chosen(
                    Some(row()),
                    None,
                    &configured,
                    cost::Feature::Chat,
                    Workload::Tools,
                    &ledger,
                    crate::ai::bedrock::UiLanguage::En,
                    &crate::ai::resends_inside,
                    &|_| true,
                    |_, _| {},
                    move |row| router_ref.send_one(row, messages.clone(), db, auth_ref, window_ref, None, Workload::Tools, ledger_ref),
                ),
            )
            .await;
            (self.server.seen().len(), reply)
        }
    }

    /// One mail sorting request: its text, or the sentence the run records.
    async fn sort(router: &AiRouter, db: &crate::db::Database) -> Result<String, String> {
        complete(router, db, Request { system: "Sort this email.", user: "Subject: Invoice", json: true, max_tokens: 500, feature: cost::Feature::MailSort }).await.map(|done| done.text)
    }

    fn card(reply: Result<String, String>) -> Value {
        let error = reply.expect_err("the turn failed");
        failure::parse(&error).unwrap_or_else(|| panic!("not a card: {error}"))
    }

    fn request_id(seen: &Seen) -> String {
        let id = seen.body["requestId"].as_str().expect("a requestId").to_string();
        assert!(uuid::Uuid::parse_str(&id).is_ok(), "a UUID: {id}");
        id
    }

    /// A text stream: shown and spoken as it comes; the request in full;
    /// one row with the model, the tokens and the charge the server gave.
    #[tokio::test]
    async fn a_text_stream() {
        let on = on(vec![Reply::sse(&[delta("Hello "), delta("there."), done("end_turn", 100, 10, 321)])]).await;
        let db = crate::db::test_database();
        let turn = on.turn("Hi", &db, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hello there."));
        let tokens: Vec<String> = turn.window_lines().into_iter().filter(|line| line.starts_with("chat-token")).collect();
        assert_eq!(tokens, vec![token("Hello "), token("there."), token_done()]);
        assert_eq!(turn.voice, vec!["text: Hello ", "text: there."]);

        let seen = on.server.seen();
        assert_eq!(seen.len(), 1);
        let request = &seen[0];
        assert_eq!((request.method.as_str(), request.path.as_str()), ("POST", "/v1/converse"));
        assert_eq!(request.header("authorization"), Some("Bearer fixture-token-1"));
        assert_eq!(request.header("x-jarvis-app-version"), Some(env!("CARGO_PKG_VERSION")));
        let body = &request.body;
        request_id(request);
        // No model, no price, no address: the server decides those.
        let mut keys: Vec<&str> = body.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, vec!["maxTokens", "messages", "requestId", "system", "tools", "workload"]);
        assert_eq!(body["workload"], "chat");
        assert_eq!(body["maxTokens"], 4096, "Bedrock's limit stands in while the registry gives the service none");
        assert_eq!(body["messages"], json!([{"role": "user", "content": [{"text": "Hi"}]}]));
        // Today's date reaches the model on this path (the time line).
        assert_app_system_prompt(body["system"].as_str().expect("the system prompt is a string"));
        // Every tool the app has, as toolSpec entries and nothing else.
        let offered = body["tools"]["tools"].as_array().unwrap();
        let names: Vec<&str> = offered.iter().map(|tool| tool["toolSpec"]["name"].as_str().unwrap()).collect();
        let app_tools = tools::get_tool_definitions();
        assert_eq!(names, app_tools.iter().map(|tool| tool.name.as_str()).collect::<Vec<_>>());
        assert!(offered.iter().all(|tool| tool.as_object().unwrap().len() == 1 && tool["toolSpec"]["inputSchema"]["json"].is_object()), "toolSpec only: the server takes no cache point");
        assert!(names.len() <= 40, "the server's limit");

        assert_eq!(rows(&db), vec![billed_row("chat", 100, 10, 321)]);
    }

    /// A tool call: approved, it runs once; its result goes back in
    /// Converse's blocks after the model's own message; each request has
    /// its own id and its own row.
    #[tokio::test]
    async fn a_tool_call() {
        let args = json!({"content": "Kenny is my accountant"});
        let on = on(vec![
            Reply::sse(&[delta("One moment."), tool_use("call_1", "remember", args.clone()), done("tool_use", 100, 10, 321)]),
            Reply::sse(&[delta("Saved it."), done("end_turn", 150, 5, 400)]),
        ])
        .await;
        let db = crate::db::test_database();
        let turn = on.turn("Remember Kenny is my accountant", &db, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved it."));
        assert_eq!(memories(&db), vec!["Kenny is my accountant"]);
        assert_eq!(turn.ledger.count(), 1);
        assert!(turn.window_lines().contains(&tool_call("remember")), "{:?}", turn.window_lines());

        let seen = on.server.seen();
        assert_eq!(seen.len(), 2);
        assert_ne!(request_id(&seen[0]), request_id(&seen[1]), "a new id for every request");
        let messages = seen[1].body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[1], json!({"role": "assistant", "content": [{"text": "One moment."}, {"toolUse": {"toolUseId": "call_1", "name": "remember", "input": args}}]}));
        assert_eq!(messages[2], json!({"role": "user", "content": [{"toolResult": {"toolUseId": "call_1", "content": [{"text": remembered("Kenny is my accountant").await}], "status": "success"}}]}));
        assert_eq!(seen[1].body["tools"], seen[0].body["tools"], "the same tools in each round");
        assert_eq!(rows(&db), vec![billed_row("tools", 100, 10, 321), billed_row("tools", 150, 5, 400)]);
    }

    /// Input that is not an object is not a call's arguments: the call does
    /// not run and the turn ends with the sentence that nothing was done.
    #[tokio::test]
    async fn a_call_whose_input_is_not_an_object_does_not_run() {
        let on = on(vec![Reply::sse(&[tool_use("call_1", "remember", json!("Kenny is my accountant")), done("tool_use", 100, 10, 321)])]).await;
        let db = crate::db::test_database();
        let turn = on.turn("Remember Kenny is my accountant", &db, true).await;
        assert_eq!(turn.reply, Ok(refusal_sentence(&db)));
        assert!(memories(&db).is_empty());
        assert_eq!((turn.ledger.count(), on.server.seen().len()), (0, 1));
    }

    /// An `error` event part-way: the turn fails, nothing is stored (the
    /// server reported no charge), and the router does not send it again by
    /// itself: part of the reply may have been billed.
    #[tokio::test]
    async fn a_mid_stream_error() {
        let stream = || Reply::sse(&[delta("Hel"), json!({"type": "error", "code": "upstream_error"})]);
        let on = on(vec![stream(), stream()]).await;
        let db = crate::db::test_database();
        let turn = on.turn("Hi", &db, false).await;
        assert_eq!(turn.reply, Err("JARVIS AI stream error: upstream_error".to_string()));
        assert!(rows(&db).is_empty());
        drop(on);

        let on = self::on(vec![stream(), stream()]).await;
        let (requests, reply) = on.chat(&db).await;
        let card = card(reply);
        assert_eq!((requests, card["code"].clone()), (1, json!("failed")), "{card}");
        assert_eq!(card["message"], "JARVIS AI could not complete this request. Try again, or pick another model.");
        // A code the server does not send is not passed on.
        let on = self::on(vec![Reply::sse(&[json!({"type": "error", "code": "MAIL-CANARY Kenny owes"})])]).await;
        assert_eq!(on.turn("Hi", &db, false).await.reply, Err("JARVIS AI stream error: other".to_string()));
    }

    /// A connection that drops, or a stream that ends without `done`: a
    /// failure, with nothing stored and nothing sent again.
    #[tokio::test]
    async fn a_dropped_connection() {
        let db = crate::db::test_database();
        for reply in [|| Reply::sse(&[delta("Hel")]).cut_short(), || Reply::sse(&[delta("Hello there.")])] {
            let on = on(vec![reply(), reply()]).await;
            let turn = on.turn("Hi", &db, false).await;
            assert_eq!(turn.reply, Err("JARVIS AI stream ended before the reply was complete".to_string()));
            assert!(rows(&db).is_empty());
            drop(on);
            let on = self::on(vec![reply(), reply()]).await;
            let (requests, reply) = on.chat(&db).await;
            assert_eq!((requests, card(reply)["code"].clone()), (1, json!("failed")));
        }
    }

    /// Nothing answers at the address: no connection, sent once more like
    /// any unreachable service, and the address is not in the error.
    #[tokio::test]
    async fn an_unreachable_server() {
        let on = on(vec![]).await;
        let db = crate::db::test_database();
        let turn = on.turn("Hi", &db, false).await;
        assert_eq!(turn.reply, Err("JARVIS AI refused: unreachable".to_string()));
        let (_, reply) = on.chat(&db).await;
        assert_eq!(card(reply)["code"], "unreachable");
    }

    /// Each refusal the server sends: its own failure and sentence, nothing
    /// stored, and only limits and server trouble sent once more (with a
    /// new id). Nothing is sent to any other AI: the Gemini key saved here
    /// would have to reach Gemini's own address, which a test refuses.
    #[tokio::test]
    async fn each_refusal_code() {
        // In the order the server checks them (infra/README.md).
        let cases: [(u16, &str, Code, usize); 16] = [
            (404, "not_found", Code::NotFound, 1),
            (401, "unauthenticated", Code::SignedOut, 2),
            // The server could not check the token just now: passing
            // trouble, sent once more by this wire after a wait, and never
            // a reason to sign in again.
            (503, "upstream_error", Code::ServerError, 2),
            (400, "bad_request", Code::BadRequest, 1),
            (403, "suspended", Code::Suspended, 1),
            // An amount owing after a refund: the next top-up settles it.
            (402, "settle_balance", Code::SettleBalance, 1),
            (402, "not_entitled", Code::NotEntitled, 1),
            (503, "paused", Code::Paused, 1),
            (402, "trial_credit_used", Code::CreditUsed, 1),
            (402, "cap_reached", Code::CapReached, 1),
            // Top-up credit there, but not enough free for this request.
            (402, "insufficient_credit", Code::InsufficientCredit, 1),
            // Waited out twice by this wire; the router adds no resend.
            (429, "rate_limited", Code::RateLimited, 3),
            (409, "duplicate_request", Code::Failed, 1),
            // The server tried, its second model included: not sent again.
            (502, "model_unavailable", Code::Unavailable, 1),
            (502, "upstream_error", Code::Unavailable, 1),
            (500, "upstream_error", Code::Unavailable, 1),
        ];
        let db = crate::db::test_database();
        for (status, code, expected, requests) in cases {
            // Three refusals carry more fields; nothing is read from them.
            let reply = |_| match code {
                "cap_reached" => Reply::json(status, json!({"error": code, "capMicros": 5_000_000, "periodEndsAt": "2026-12-31T16:00:00.000Z"})),
                "settle_balance" => Reply::json(status, json!({"error": code, "debtMicros": 1_282_051})),
                "insufficient_credit" => Reply::json(status, json!({"error": code, "balanceMicros": 1_200, "requiredMicros": 98_304})),
                _ => refusal(status, code),
            };
            let mut on = on((0..4).map(reply).collect()).await;
            on.router.set_gemini_key("sk-fixture-not-real");
            let (sent, reply) = on.chat(&db).await;
            let card = card(reply);
            assert_eq!(card["code"], serde_json::to_value(expected).unwrap(), "{status} {code}: {card}");
            // A 401 is answered with one newer token, not with a resend.
            assert_eq!(sent, requests, "{status} {code}");
            assert_eq!(card["message"], failure::reason_text(expected, "JARVIS AI", "chat", None, crate::ai::bedrock::UiLanguage::En), "{status} {code}");
            assert_eq!(card["model"]["label"], "JARVIS AI", "{status} {code}");
            let ids: std::collections::HashSet<String> = on.server.seen().iter().map(request_id).collect();
            assert_eq!(ids.len(), sent, "{status} {code}: a new id for every request");
            assert!(rows(&db).is_empty(), "{status} {code}");
            // Only a 401 is answered with a newer token.
            assert_eq!(on.offered.account.renewals.load(std::sync::atomic::Ordering::SeqCst), usize::from(status == 401), "{status} {code}");
        }
    }

    /// The three ways an account has nothing left to spend, each with its
    /// own sentence in both languages.
    #[test]
    fn the_three_402_refusals_each_say_their_own_thing() {
        let text = |code: &str, language| failure::reason_text(failure::code_of(&format!("JARVIS AI refused: {code}")), "JARVIS AI", "chat", None, language);
        let (en, zh) = (crate::ai::bedrock::UiLanguage::En, crate::ai::bedrock::UiLanguage::ZhHk);
        // True of a trial that ended, of an account never given one, and of
        // a new account on a day with no more trials: it names none of them
        // and promises no trial.
        assert_eq!(text("not_entitled", en), "No JARVIS AI credit is available for this account right now. Try again later, or use your own API key: open Settings, Your AI.");
        assert_eq!(text("not_entitled", zh), "這個帳戶目前沒有可用的 JARVIS AI 額度。請稍後再試，或改用自己的 API 密鑰：請開啟「設定」的「你的 AI」。");
        assert!(!text("not_entitled", en).to_lowercase().contains("trial") && !text("not_entitled", zh).contains("試用"));
        // Trouble on the server's side says so, and blames no account.
        assert_eq!(text("model_unavailable", en), "JARVIS AI is not available just now. The problem is on our side, not with your account. Try again later, or use your own API key: open Settings, Your AI.");
        assert_eq!(text("model_unavailable", zh), "JARVIS AI 目前未能提供服務。問題出於我們的系統，與你的帳戶無關。請稍後再試，或改用自己的 API 密鑰：請開啟「設定」的「你的 AI」。");
        assert_eq!(text("cap_reached", en), "Your JARVIS AI allowance for this period is used up, so JARVIS AI has stopped until the next period starts. Until then, use your own API key: open Settings, Your AI.");
        assert_eq!(text("cap_reached", zh), "你在本期的 JARVIS AI 額度已用完，JARVIS AI 會在下一期開始時恢復服務。在此之前，請改用自己的 API 密鑰：請開啟「設定」的「你的 AI」。");
        assert!(text("trial_credit_used", en).contains("trial credit is used up"));
    }

    /// The two refusals top-up credit adds, each with its own sentence in
    /// both languages. Both send the reader to Settings, Usage, where credit
    /// is bought; neither names an amount, and `settle_balance` reads the
    /// same with and without the server's `debtMicros`.
    #[tokio::test]
    async fn the_two_top_up_refusals_each_say_their_own_thing() {
        let text = |code: &str, language| failure::reason_text(failure::code_of(&format!("JARVIS AI refused: {code}")), "JARVIS AI", "chat", None, language);
        let (en, zh) = (crate::ai::bedrock::UiLanguage::En, crate::ai::bedrock::UiLanguage::ZhHk);
        assert_eq!(text("settle_balance", en), "This account has an amount owing, so JARVIS AI has stopped. Your next top-up pays it off first, and JARVIS AI can be used again once it is paid off and credit is left: open Settings, Usage.");
        assert_eq!(text("settle_balance", zh), "這個帳戶有欠款，JARVIS AI 已停止服務。下一次增值會先償還欠款；欠款還清而仍有額度時，即可繼續使用 JARVIS AI：請開啟「設定」的「用量」。");
        assert_eq!(text("insufficient_credit", en), "Your JARVIS AI credit left is not enough for this request. Top up to keep going: open Settings, Usage. If other requests are still running, try again once they finish.");
        assert_eq!(text("insufficient_credit", zh), "你的 JARVIS AI 額度餘額不足以支付這個請求。如要繼續使用，請增值：請開啟「設定」的「用量」。如有其他請求仍在進行，可待其完成後再試。");
        for code in ["settle_balance", "insufficient_credit"] {
            assert!(!text(code, en).contains('$') && !text(code, zh).contains('$'), "{code} names no amount");
            assert!(!text(code, zh).chars().any(|c| "嘅咗唔冇啲喺嚟".contains(c)), "{code} is written Chinese");
            assert!(!failure::code_of(&format!("JARVIS AI refused: {code}")).transient(), "{code} is not sent again");
        }
        // The card carries the same sentence whether or not the amount came.
        let db = crate::db::test_database();
        for body in [json!({"error": "settle_balance", "debtMicros": 1_282_051}), json!({"error": "settle_balance"})] {
            let on = on(vec![Reply::json(402, body)]).await;
            let (sent, reply) = on.chat(&db).await;
            let card = card(reply);
            assert_eq!((sent, card["code"].clone(), card["message"].clone()), (1, json!("settle_balance"), json!(text("settle_balance", en))));
            assert!(!card.to_string().contains("1282051") && !card.to_string().contains("debtMicros"), "nothing of the body reaches the card: {card}");
        }
    }

    /// The server changes model without notice (it falls back when its
    /// first one fails): each request's row carries the model that ran it,
    /// and the turn works the same.
    #[tokio::test]
    async fn the_model_may_change_between_requests() {
        const FALLBACK: &str = "deepseek.v3-v1:0";
        let mut second = done("end_turn", 150, 5, 400);
        second["modelId"] = json!(FALLBACK);
        let on = on(vec![
            Reply::sse(&[tool_use("call_1", "remember", json!({"content": "Kenny is my accountant"})), done("tool_use", 100, 10, 321)]),
            Reply::sse(&[delta("Saved it."), second]),
        ])
        .await;
        let db = crate::db::test_database();
        assert_eq!(on.turn("Remember Kenny is my accountant", &db, true).await.reply.as_deref(), Ok("Saved it."));
        assert_eq!(rows(&db), vec![billed_row("tools", 100, 10, 321), Row { model: FALLBACK.into(), ..billed_row("tools", 150, 5, 400) }]);
        assert!(on.server.seen().iter().all(|request| request.body.get("model").is_none() && request.body.get("modelId").is_none()), "no request names a model");
    }

    /// A rate-limited request waits and is sent again by this wire (a new
    /// id each time) instead of failing the email. A limit that stays is
    /// the usual refusal after three attempts in all: the router does not
    /// send it again on top.
    #[tokio::test]
    async fn a_rate_limited_sort_waits_and_is_sent_again() {
        let db = crate::db::test_database();
        crate::ai::mail_policy::test_support::use_ai(&db, "jarvis_ai", None);
        let sort = || Request { system: "Sort this email.", user: "Subject: Invoice", json: true, max_tokens: 500, feature: cost::Feature::MailSort };
        // The server's own 429, then the bare one a full Lambda gives.
        let on = on(vec![refusal(429, "rate_limited"), Reply::raw(429, "text/plain", b"Too Many Requests".to_vec()), Reply::sse(&[delta("{\"category\": \"action\"}"), done("end_turn", 12, 3, 50)])]).await;
        let sorted = complete(&on.router, &db, sort()).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&sorted.text).unwrap(), json!({"category": "action"}));
        let seen = on.server.seen();
        assert_eq!(seen.len(), 3);
        assert_eq!(seen.iter().map(request_id).collect::<std::collections::HashSet<_>>().len(), 3, "a new id for every attempt");
        assert_eq!(rows(&db), vec![billed_row("mail_sort", 12, 3, 50)]);

        // A limit that stays: three attempts and no more.
        let limited = self::on((0..8).map(|_| refusal(429, "rate_limited")).collect()).await;
        let error = complete(&limited.router, &db, sort()).await.unwrap_err();
        assert!(error.contains("JARVIS AI"), "{error}");
        assert_eq!(limited.server.seen().len(), 3);

        let analysis = self::on((0..8).map(|_| refusal(429, "rate_limited")).collect()).await;
        let error = complete(&analysis.router, &db, Request { system: "", user: "Subject: Invoice", json: false, max_tokens: 2_000, feature: cost::Feature::MailAnalysis }).await;
        assert_eq!(card(error.map(|done| done.text))["code"], "rate_limited");
        assert_eq!(analysis.server.seen().len(), 3);
    }

    /// A rate limit met in the middle of a turn, after an action already
    /// ran: the refused request ran nothing and billed nothing, so it is
    /// waited out and sent again, and the turn ends on its answer rather
    /// than on a card. The action is not carried out twice.
    #[tokio::test]
    async fn a_rate_limit_inside_a_tool_round_is_waited_out() {
        let on = on(vec![
            Reply::sse(&[tool_use("call_1", "remember", json!({"content": "Kenny is my accountant"})), done("tool_use", 100, 10, 321)]),
            refusal(429, "rate_limited"),
            refusal(429, "rate_limited"),
            Reply::sse(&[delta("Saved it."), done("end_turn", 150, 5, 400)]),
        ])
        .await;
        let db = crate::db::test_database();
        let turn = on.turn("Remember Kenny is my accountant", &db, true).await;
        assert_eq!(turn.reply.as_deref(), Ok("Saved it."));
        assert_eq!((memories(&db).len(), turn.ledger.count()), (1, 1));
        let seen = on.server.seen();
        assert_eq!(seen.len(), 4);
        assert_eq!(seen.iter().map(request_id).collect::<std::collections::HashSet<_>>().len(), 4, "a new id for every attempt");
        assert_eq!(seen[1].body["messages"], seen[3].body["messages"], "the same request again");
        assert_eq!(rows(&db), vec![billed_row("tools", 100, 10, 321), billed_row("tools", 150, 5, 400)]);
    }

    /// The lines the server sends to keep a held connection alive (SSE
    /// comments, which start with a colon) and blank ones are neither data
    /// nor an error: the reply is read as if they were not there.
    #[tokio::test]
    async fn keep_alive_lines_are_neither_data_nor_an_error() {
        let stream = format!(": keep-alive\n\n:\n\ndata: {}\n\n: still working\n\n\n\n: one more\ndata: {}\n\n: bye\n\n", delta("Hello."), done("end_turn", 100, 10, 321));
        let on = on(vec![Reply::raw(200, "text/event-stream", stream.into_bytes())]).await;
        let db = crate::db::test_database();
        let logged = crate::test_log::capture(|| async {
            assert_eq!(on.turn("Hi", &db, false).await.reply.as_deref(), Ok("Hello."));
        })
        .await;
        assert_eq!(rows(&db), vec![billed_row("chat", 100, 10, 321)]);
        assert!(!logged.iter().any(|line| line.contains("did not parse")), "{logged:?}");
    }

    /// A request larger than the server takes is not sent: the turn says
    /// the conversation is too long, in its own words in both languages.
    #[tokio::test]
    async fn a_request_too_large_is_not_sent() {
        let on = on(vec![]).await;
        let db = crate::db::test_database();
        let long = "x".repeat(600_000);
        let error = on.turn(&long, &db, false).await.reply.unwrap_err();
        assert_eq!((error.as_str(), failure::code_of(&error)), ("JARVIS AI refused: too_long", Code::TooLong));
        assert!(on.server.seen().is_empty());
        assert!(!Code::TooLong.transient());
        let text = |language| failure::reason_text(Code::TooLong, "JARVIS AI", "chat", None, language);
        assert_eq!(text(crate::ai::bedrock::UiLanguage::En), "This conversation is too long for JARVIS AI. Start a new chat, or shorten the message.");
        assert_eq!(text(crate::ai::bedrock::UiLanguage::ZhHk), "這段對話太長，JARVIS AI 無法處理。請開始新的對話，或縮短訊息。");
    }

    /// A long history starts without its oldest messages, so the request
    /// fits with room for the turn's tool rounds. The message being
    /// answered stays, and the history still opens with the user.
    #[tokio::test]
    async fn a_long_history_starts_without_its_oldest_messages() {
        let on = on(vec![Reply::sse(&[delta("Hello."), done("end_turn", 100, 10, 321)])]).await;
        let db = crate::db::test_database();
        let old = "x".repeat(100_000);
        let history: Vec<(&str, &str)> = (0..6).flat_map(|_| [("user", old.as_str()), ("assistant", old.as_str())]).chain([("user", "Hi")]).collect();
        let turn = run_turn(&on.router, row(), &history, &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hello."));
        let seen = on.server.seen();
        let messages = seen[0].body["messages"].as_array().unwrap();
        assert!(seen[0].body.to_string().len() <= 384 * 1024, "{}", seen[0].body.to_string().len());
        assert_eq!(messages.last().unwrap(), &json!({"role": "user", "content": [{"text": "Hi"}]}));
        assert_eq!(messages[0]["role"], "user");
        // Three of the old messages fit; the assistant's that would open
        // the history goes too.
        assert_eq!(messages.len(), 3);
    }

    /// A turn that failed saved no reply, so its text and the next message
    /// reach this wire as one user message. When that turn failed for its
    /// size, only the newer text, the one being answered, is sent: the old
    /// paste does not make every later turn too long. One message too large
    /// on its own is still refused.
    #[tokio::test]
    async fn a_paste_that_failed_does_not_make_the_next_turn_too_long() {
        let reply = || Reply::sse(&[delta("Hello."), done("end_turn", 100, 10, 321)]);
        let on = on(vec![reply(), reply()]).await;
        let db = crate::db::test_database();
        let paste = "x".repeat(600_000);
        let short = json!([{"role": "user", "content": [{"text": "Hi"}]}]);

        let turn = run_turn(&on.router, row(), &[("user", paste.as_str()), ("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hello."));
        // With an earlier exchange before the paste, too.
        let turn = run_turn(&on.router, row(), &[("user", "Earlier"), ("assistant", "Yes?"), ("user", paste.as_str()), ("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hello."));
        let seen = on.server.seen();
        assert_eq!((&seen[0].body["messages"], &seen[1].body["messages"]), (&short, &short));

        let alone = run_turn(&on.router, row(), &[("user", "Earlier"), ("assistant", "Yes?"), ("user", paste.as_str())], &db, Workload::Tools, false).await;
        assert_eq!(alone.reply, Err("JARVIS AI refused: too_long".to_string()));
        assert_eq!(on.server.seen().len(), 2, "nothing more was sent");
    }

    /// The sign-in service not reached when a newer token was asked for:
    /// the turn says the service could not be reached, and nothing of the
    /// account module's own message (it can name an address) is kept.
    #[tokio::test]
    async fn a_failed_token_renewal_keeps_its_text_out_of_the_refusal() {
        let on = on(vec![refusal(401, "unauthenticated")]).await;
        on.offered.account.fail_renewals("Token refresh failed: error sending request for url (https://auth.example.test/oauth2/token) MAIL-CANARY");
        let db = crate::db::test_database();
        let logged = crate::test_log::capture(|| async {
            assert_eq!(on.turn("Hi", &db, false).await.reply, Err("JARVIS AI refused: unreachable".to_string()));
        })
        .await;
        assert!(!logged.iter().any(|line| line.contains("auth.example.test") || line.contains("MAIL-CANARY")), "{logged:?}");
    }

    /// A reply that says nothing is billed like any other: its row is
    /// stored and it is not sent again, in chat and on a plain request.
    #[tokio::test]
    async fn an_empty_reply_that_was_billed_is_not_sent_again() {
        let empty = || Reply::sse(&[done("end_turn", 100, 0, 77)]);
        let db = crate::db::test_database();
        let on = on(vec![empty(), empty()]).await;
        let (sent, reply) = on.chat(&db).await;
        assert_eq!((sent, card(reply)["code"].clone()), (1, json!("empty_reply")));
        assert_eq!(rows(&db), vec![billed_row("chat", 100, 0, 77)]);
        drop(on);

        let db = crate::db::test_database();
        let on = self::on(vec![empty(), empty()]).await;
        let reply = complete(&on.router, &db, Request { system: "", user: "Summarise.", json: false, max_tokens: 500, feature: cost::Feature::MailAnalysis }).await;
        assert_eq!(card(reply.map(|done| done.text))["code"], "empty_reply");
        assert_eq!(on.server.seen().len(), 1);
        assert_eq!(rows(&db), vec![billed_row("mail_analysis", 100, 0, 77)]);
    }

    /// A reply that stopped for tools and lists none: there is nothing to
    /// run and nothing to send back, so no second request goes out (the
    /// server refuses a message with no content). With no text it is an
    /// empty reply; with text, the text is the answer.
    #[tokio::test]
    async fn a_reply_that_stops_for_tools_and_lists_none() {
        let db = crate::db::test_database();
        let on = on(vec![Reply::sse(&[done("tool_use", 100, 0, 77)])]).await;
        let (sent, reply) = on.chat(&db).await;
        assert_eq!((sent, card(reply)["code"].clone()), (1, json!("empty_reply")));
        assert_eq!(rows(&db), vec![billed_row("chat", 100, 0, 77)]);
        drop(on);

        let on = self::on(vec![Reply::sse(&[delta("Here you are."), done("tool_use", 100, 4, 80)])]).await;
        assert_eq!(on.turn("Hi", &db, false).await.reply.as_deref(), Ok("Here you are."));
        assert_eq!(on.server.seen().len(), 1);
    }

    /// Tools go only with chat and voice. A turn under any other workload
    /// is sent without them: the server refuses tools there.
    #[tokio::test]
    async fn a_turn_on_a_mail_workload_carries_no_tools() {
        let reply = || Reply::sse(&[delta("Hello."), done("end_turn", 100, 10, 321)]);
        let on = on(vec![reply(), reply(), reply()]).await;
        let db = crate::db::test_database();
        for feature in [cost::Feature::MailAnalysis, cost::Feature::MailSort] {
            assert_eq!(run_turn_as(&on.router, row(), &[("user", "Hi")], &db, Workload::Volume, false, feature, false).await.reply.as_deref(), Ok("Hello."));
        }
        assert_eq!(on.turn("Hi", &db, false).await.reply.as_deref(), Ok("Hello."));
        let seen = on.server.seen();
        assert_eq!(seen.iter().map(|request| (request.body["workload"].as_str().unwrap().to_string(), request.body.get("tools").is_some())).collect::<Vec<_>>(), vec![("mail_analysis".to_string(), false), ("mail_sort".to_string(), false), ("chat".to_string(), true)]);
    }

    /// A reply that is not the JSON asked for: its row is stored (it was
    /// billed), it is rejected in the service's name, and it is not sent
    /// again.
    #[tokio::test]
    async fn a_reply_that_is_not_the_json_asked_for_is_stored_then_rejected() {
        let prose = || Reply::sse(&[delta("Sorry, I cannot sort this one."), done("end_turn", 12, 3, 50)]);
        let on = on(vec![prose(), prose()]).await;
        let db = crate::db::test_database();
        let error = complete(&on.router, &db, Request { system: "Sort this email.", user: "Subject: Invoice", json: true, max_tokens: 500, feature: cost::Feature::MailAnalysis }).await.unwrap_err();
        let card = card(Err(error));
        assert_eq!(card["model"]["label"], "JARVIS AI");
        assert!(!failure::code_of(&format!("JARVIS AI ({SERVER_MODEL}) did not reply with valid JSON. Try again, or choose another model.")).transient());
        assert_eq!(on.server.seen().len(), 1, "{card}");
        assert_eq!(rows(&db), vec![billed_row("mail_analysis", 12, 3, 50)]);
    }

    /// One mail sorting run ends on the first refusal of the account: no
    /// later request of that run is sent, each getting the same reason at
    /// once. The next run starts afresh, and a refusal that is not the
    /// account's (the server's own trouble) ends nothing.
    #[tokio::test]
    async fn a_sort_run_ends_on_the_first_account_refusal() {
        let db = crate::db::test_database();
        crate::ai::mail_policy::test_support::use_ai(&db, "jarvis_ai", None);
        let ok = || Reply::sse(&[delta("{\"category\": \"action\"}"), done("end_turn", 12, 3, 50)]);

        let on = on((0..4).map(|_| refusal(402, "trial_credit_used")).collect()).await;
        let (first, second, third) = jarvis_proxy::sort_run(async { (sort(&on.router, &db).await, sort(&on.router, &db).await, sort(&on.router, &db).await) }).await;
        let used_up = failure::reason_text(Code::CreditUsed, "JARVIS AI", "mail_sort", None, crate::ai::bedrock::UiLanguage::En);
        assert_eq!((first, second, third), (Err(used_up.clone()), Err(used_up.clone()), Err(used_up.clone())));
        assert_eq!(on.server.seen().len(), 1, "the run sent one request");
        assert_eq!(jarvis_proxy::sort_run(sort(&on.router, &db)).await, Err(used_up));
        assert_eq!(on.server.seen().len(), 2, "the next run asks again");
        drop(on);

        let on = self::on(vec![refusal(502, "model_unavailable"), ok()]).await;
        let (first, second) = jarvis_proxy::sort_run(async { (sort(&on.router, &db).await, sort(&on.router, &db).await) }).await;
        assert!(first.is_err() && second.is_ok(), "{first:?} {second:?}");
        assert_eq!(on.server.seen().len(), 2);
        drop(on);

        // An amount owing, and top-up credit too low for a request: the
        // account's own state too, so each ends the run on its first refusal.
        for (code, expected) in [("settle_balance", Code::SettleBalance), ("insufficient_credit", Code::InsufficientCredit)] {
            let on = self::on((0..4).map(|_| refusal(402, code)).collect()).await;
            let (first, second, third) = jarvis_proxy::sort_run(async { (sort(&on.router, &db).await, sort(&on.router, &db).await, sort(&on.router, &db).await) }).await;
            let sentence = failure::reason_text(expected, "JARVIS AI", "mail_sort", None, crate::ai::bedrock::UiLanguage::En);
            assert_eq!((first, second, third), (Err(sentence.clone()), Err(sentence.clone()), Err(sentence)), "{code}");
            assert_eq!(on.server.seen().len(), 1, "{code}: the run sent one request");
        }
    }

    /// JARVIS AI is among the rows the error card can offer only as the
    /// chosen row. Behind a row on the user's own key it is never offered.
    #[tokio::test]
    async fn it_is_never_offered_beside_an_own_key() {
        let mut on = on(vec![]).await;
        let db = crate::db::test_database();
        on.router.set_gemini_key("sk-fixture-not-real");
        let gemini = ProviderChainEntry { provider_type: "gemini".into(), ..row() };
        let offers = |rows: &[ProviderChainEntry]| rows.iter().filter(|row| row.provider_type == "jarvis_ai").count();

        on.router.set_provider_chain(vec![gemini.clone(), ProviderChainEntry { position: 1, ..row() }]);
        assert_eq!(offers(&on.router.configured(&db).await), 0, "Gemini is chosen");
        on.router.set_provider_chain(vec![ProviderChainEntry { enabled: false, ..row() }, ProviderChainEntry { position: 1, ..gemini.clone() }]);
        assert_eq!(offers(&on.router.configured(&db).await), 0, "turned off");
        on.router.set_provider_chain(vec![row(), ProviderChainEntry { position: 1, ..gemini }]);
        let configured = on.router.configured(&db).await;
        assert_eq!(offers(&configured), 1, "JARVIS AI is chosen");
        assert!(configured.iter().any(|row| row.provider_type == "gemini"), "the user's own key is still theirs to pick");
    }

    /// Running out of credit, in both languages: the sentence says so and
    /// says what to do; JARVIS switches to nothing by itself.
    #[tokio::test]
    async fn out_of_credit_says_so_in_both_languages() {
        let db = crate::db::test_database();
        let on = on(vec![refusal(402, "trial_credit_used")]).await;
        let error = on.turn("Hi", &db, false).await.reply.unwrap_err();
        assert_eq!(error, "JARVIS AI refused: trial_credit_used");
        let text = |language| failure::reason_text(failure::code_of(&error), "JARVIS AI", "chat", None, language);
        assert_eq!(text(crate::ai::bedrock::UiLanguage::En), "Your JARVIS AI trial credit is used up, so JARVIS AI has stopped. To keep going, use your own API key: open Settings, Your AI.");
        assert_eq!(text(crate::ai::bedrock::UiLanguage::ZhHk), "你的 JARVIS AI 試用額度已用完，JARVIS AI 已停止服務。如要繼續使用，請改用自己的 API 密鑰：請開啟「設定」的「你的 AI」。");
    }

    /// A reply that is not the server's own (a gateway's page, a body with
    /// a code the server does not send): read by its status, and nothing
    /// of the body is kept.
    #[tokio::test]
    async fn a_reply_that_names_no_known_code_is_read_by_its_status() {
        let db = crate::db::test_database();
        type Case = (fn() -> Reply, &'static str, Code, usize);
        let cases: [Case; 5] = [
            (|| Reply::raw(503, "text/html", b"<html>MAIL-CANARY Service Unavailable</html>".to_vec()), "JARVIS AI API error 503: ", Code::ServerError, 2),
            (|| Reply::raw(502, "text/html", b"<html>MAIL-CANARY Bad Gateway</html>".to_vec()), "JARVIS AI refused: upstream_failed", Code::Unavailable, 1),
            (|| Reply::json(429, json!({"message": "MAIL-CANARY too many"})), "JARVIS AI API error 429: ", Code::RateLimited, 3),
            (|| Reply::json(403, json!({"error": "MAIL-CANARY Kenny owes"})), "JARVIS AI refused: other", Code::Failed, 1),
            (|| Reply::json(402, json!({"error": {"code": "cap_reached"}})), "JARVIS AI refused: other", Code::Failed, 1),
        ];
        for (reply, error, code, requests) in cases {
            let on = on((0..4).map(|_| reply()).collect()).await;
            let got = on.turn("Hi", &db, false).await.reply.unwrap_err();
            assert_eq!((got.as_str(), failure::code_of(&got)), (error, code));
            assert_eq!(on.server.seen().len(), requests, "{error}");
        }
    }

    /// A 401 that succeeds after one newer token: the same request again
    /// with the new token and a new id, and the user sees only the answer.
    #[tokio::test]
    async fn a_401_succeeds_after_one_token_refresh() {
        let on = on(vec![refusal(401, "unauthenticated"), Reply::sse(&[delta("Hello."), done("end_turn", 100, 10, 321)])]).await;
        let db = crate::db::test_database();
        let turn = on.turn("Hi", &db, false).await;
        assert_eq!(turn.reply.as_deref(), Ok("Hello."));
        let seen = on.server.seen();
        assert_eq!(seen.iter().map(|request| request.header("authorization").unwrap()).collect::<Vec<_>>(), vec!["Bearer fixture-token-1", "Bearer fixture-token-2"]);
        assert_ne!(request_id(&seen[0]), request_id(&seen[1]));
        assert_eq!(seen[0].body["messages"], seen[1].body["messages"]);
        assert_eq!(on.offered.account.renewals.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(rows(&db), vec![billed_row("chat", 100, 10, 321)]);
    }

    /// A second 401: the turn says to sign in, after one renewal only, and
    /// the account is not signed out for it. With nobody signed in, nothing
    /// is sent at all.
    #[tokio::test]
    async fn a_second_401_asks_to_sign_in_and_signs_nobody_out() {
        use crate::ai::jarvis_proxy::Account;
        let on = on((0..4).map(|_| refusal(401, "unauthenticated")).collect()).await;
        let db = crate::db::test_database();
        let error = on.turn("Hi", &db, false).await.reply.unwrap_err();
        assert_eq!((error.as_str(), failure::code_of(&error)), ("JARVIS AI refused: unauthenticated", Code::SignedOut));
        assert_eq!(on.server.seen().len(), 2);
        assert_eq!(on.offered.account.renewals.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(on.offered.account.access_token().await.is_ok(), "still signed in");

        on.offered.account.sign_out();
        let error = on.turn("Hi", &db, false).await.reply.unwrap_err();
        assert_eq!((error.as_str(), failure::code_of(&error)), ("JARVIS AI refused: signed_out", Code::SignedOut));
        assert_eq!(on.server.seen().len(), 2, "nothing was sent");
    }

    /// A spoken exchange is the server's `voice` workload, with the tools;
    /// a typed one is `chat`, though both stream to the voice.
    #[tokio::test]
    async fn a_spoken_exchange_is_the_voice_workload() {
        let reply = || Reply::sse(&[delta("Hello."), done("end_turn", 100, 10, 321)]);
        let on = on(vec![reply(), reply()]).await;
        let db = crate::db::test_database();
        assert_eq!(jarvis_proxy::voice_turn(on.turn("Hi", &db, false)).await.reply.as_deref(), Ok("Hello."));
        assert_eq!(on.turn("Hi", &db, false).await.reply.as_deref(), Ok("Hello."));
        let seen = on.server.seen();
        assert_eq!((seen[0].body["workload"].clone(), seen[1].body["workload"].clone()), (json!("voice"), json!("chat")));
        assert_eq!(seen[0].body["tools"], seen[1].body["tools"]);
        assert!(seen[0].body["tools"]["tools"].as_array().is_some_and(|tools| !tools.is_empty()));
    }

    /// Mail analysis and sorting go out without a consent card (the
    /// registry marks the service's data terms safe), each as its own
    /// workload with no tools, with today's date, and stored as billed.
    #[tokio::test]
    async fn mail_goes_out_without_a_consent_card() {
        let db = crate::db::test_database();
        crate::ai::mail_policy::test_support::use_ai(&db, "jarvis_ai", None);
        let on = on(vec![
            Reply::sse(&[delta("Kenny asks for the invoice "), delta("to be paid by Friday."), done("end_turn", 10, 2, 45)]),
            Reply::sse(&[delta("```json\n{\"category\": \"action\"}\n```"), done("end_turn", 12, 3, 50)]),
        ])
        .await;
        assert!(crate::ai::mail_policy::allowed(&db, &row()).is_ok(), "no consent card");
        assert!(crate::ai::mail_policy::check(&db).is_ok(), "the saved choice may receive mail");
        let mail = "From: kenny@example.com\nSubject: Invoice\n\nPlease pay by Friday.";

        let done = complete(&on.router, &db, Request { system: "", user: mail, json: false, max_tokens: 2_000, feature: cost::Feature::MailAnalysis }).await.unwrap();
        assert_eq!(done.text, "Kenny asks for the invoice to be paid by Friday.");
        assert_eq!((done.provider.as_str(), done.model.as_str(), done.cost_micro, done.price_unknown), ("JARVIS AI", SERVER_MODEL, Some(45), false));

        let sorted = complete(&on.router, &db, Request { system: "Sort this email.", user: mail, json: true, max_tokens: 500, feature: cost::Feature::MailSort }).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&sorted.text).unwrap(), json!({"category": "action"}), "the object, without its code fence");

        let seen = on.server.seen();
        assert_eq!(seen.len(), 2);
        let today = chrono::Local::now().format("Today's date is %Y-%m-%d").to_string();
        for (request, workload, max_tokens) in [(&seen[0], "mail_analysis", 2_000), (&seen[1], "mail_sort", 500)] {
            assert_eq!(request.path, "/v1/converse");
            let body = &request.body;
            assert_eq!((body["workload"].clone(), body["maxTokens"].clone()), (json!(workload), json!(max_tokens)));
            assert!(body.get("tools").is_none(), "{workload}: the server takes no tools here");
            assert_eq!(body["messages"], json!([{"role": "user", "content": [{"text": mail}]}]));
            assert!(body["system"].as_str().unwrap().contains(&today), "{workload}: {}", body["system"]);
        }
        assert!(!seen[0].body["system"].as_str().unwrap().contains(crate::ai::bedrock::JSON_INSTRUCTION));
        let system = seen[1].body["system"].as_str().unwrap();
        assert!(system.starts_with("Sort this email.\n\n") && system.ends_with(crate::ai::bedrock::JSON_INSTRUCTION), "{system}");
        assert_eq!(rows(&db), vec![billed_row("mail_analysis", 10, 2, 45), billed_row("mail_sort", 12, 3, 50)]);
    }

    /// A completion out of credit: the card says so, once; the request is
    /// not sent again and no other AI is tried.
    #[tokio::test]
    async fn a_completion_out_of_credit_is_not_sent_elsewhere() {
        let db = crate::db::test_database();
        let mut on = on((0..4).map(|_| refusal(402, "trial_credit_used")).collect()).await;
        on.router.set_gemini_key("sk-fixture-not-real");
        let error = complete(&on.router, &db, Request { system: "", user: "Summarise.", json: false, max_tokens: 500, feature: cost::Feature::MailAnalysis }).await.unwrap_err();
        assert_eq!(card(Err(error))["code"], "credit_used");
        assert_eq!(on.server.seen().len(), 1);
        assert!(rows(&db).is_empty());
    }

    /// A reply whose `done` carries no figures is answered, and nothing is
    /// stored: no row is made up.
    #[tokio::test]
    async fn a_reply_without_figures_stores_nothing() {
        let on = on(vec![Reply::sse(&[delta("Hello."), json!({"type": "done", "stopReason": "end_turn"})])]).await;
        let db = crate::db::test_database();
        assert_eq!(on.turn("Hi", &db, false).await.reply.as_deref(), Ok("Hello."));
        assert!(rows(&db).is_empty());
    }

    /// Nothing of the request, the reply or the token is logged, on a turn
    /// that answers and on one the server refuses.
    #[tokio::test]
    async fn nothing_of_the_request_the_reply_or_the_token_is_logged() {
        let on = on(vec![
            Reply::sse(&[delta("REPLY-MARKER "), tool_use("call_1", "list_tasks", json!({})), done("tool_use", 100, 10, 321)]),
            Reply::sse(&[delta("REPLY-MARKER done."), done("end_turn", 100, 10, 321)]),
            refusal(401, "unauthenticated"),
            refusal(402, "cap_reached"),
            Reply::sse(&[delta("REPLY-MARKER"), json!({"type": "error", "code": "upstream_error"})]),
            // A line that is not an event is skipped, and logged by its
            // length only.
            Reply::raw(200, "text/event-stream", format!("data: {}\n\ndata: {{REPLY-MARKER not an event\n\ndata: {}\n\n", delta("REPLY-MARKER"), done("end_turn", 1, 1, 1)).into_bytes()),
        ])
        .await;
        let db = crate::db::test_database();
        let logged = crate::test_log::capture(|| async {
            assert!(on.turn("PROMPT-MARKER what are my tasks?", &db, true).await.reply.is_ok());
            assert!(on.turn("PROMPT-MARKER", &db, true).await.reply.is_err());
            assert!(on.turn("PROMPT-MARKER", &db, true).await.reply.is_err());
            assert!(on.turn("PROMPT-MARKER", &db, true).await.reply.is_ok());
        })
        .await;
        assert_eq!(on.server.seen().len(), 6);
        assert!(logged.iter().any(|line| line == "JARVIS AI stream error: upstream_error"), "{logged:?}");
        assert!(logged.iter().any(|line| line.starts_with("JARVIS AI stream event did not parse (")), "{logged:?}");
        for secret in ["fixture-token", "PROMPT-MARKER", "REPLY-MARKER", "Bearer"] {
            assert!(!logged.iter().any(|line| line.contains(secret)), "{secret}: {logged:?}");
        }
    }

    /// The free build, and any build that does not offer the service: a
    /// saved `jarvis_ai` row is no provider. It is not among the configured
    /// rows, it supports no feature, it may receive no mail, and a request
    /// to it is refused before any address is looked up.
    #[tokio::test]
    async fn a_build_that_does_not_offer_it_sends_nothing() {
        let db = crate::db::test_database();
        crate::ai::mail_policy::test_support::use_ai(&db, "jarvis_ai", None);
        let mut router = AiRouter::new("gemini_primary");
        router.set_provider_chain(vec![row()]);
        assert!(!jarvis_proxy::offered());
        assert!(router.configured(&db).await.is_empty());
        assert_eq!(crate::ai::mail_policy::registry_provider(&row()), None);
        assert!(crate::ai::mail_policy::allowed(&db, &row()).is_err());
        for key in ["chat", "tools", "mail_analysis", "mail_sort", "briefing"] {
            let resolved = crate::ai::capability::resolve(key, &row(), &[]);
            assert!(matches!(resolved, crate::ai::capability::Resolved::Unsupported(ref unsupported) if unsupported.reason == crate::ai::capability::Reason::UnknownProvider), "{key}: {resolved:?}");
        }
        let turn = run_turn(&router, row(), &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply, Err("Unknown provider type: jarvis_ai".to_string()));
        let error = complete(&router, &db, Request { system: "", user: "Hi", json: false, max_tokens: 100, feature: cost::Feature::Other }).await.unwrap_err();
        assert_eq!(card(Err(error))["code"], "no_model", "the card for a row this build does not know");
        assert!(rows(&db).is_empty());

        // Offered, a row that names an address is still no JARVIS AI row:
        // nothing goes to the address it names.
        let on = on(vec![]).await;
        let elsewhere = ProviderChainEntry { base_url: Some("https://elsewhere.example.test/v1".into()), ..row() };
        assert_eq!(crate::ai::mail_policy::registry_provider(&elsewhere), None);
        let turn = run_turn(&on.router, elsewhere, &[("user", "Hi")], &db, Workload::Tools, false).await;
        assert_eq!(turn.reply, Err("Unknown provider type: jarvis_ai".to_string()));
        assert!(on.server.seen().is_empty());
    }
}

// ---------------------------------------------------------------------------
// The parity matrix (P07): each feature that reaches a model, run the same
// way on every wire. The wire sections above pin each request in full; these
// tests hold the features to one behaviour across them.
// ---------------------------------------------------------------------------

mod parity {
    use super::*;
    use crate::ai::complete::{complete, Request};
    use crate::ai::local::backend::{BackendType, LocalEndpoint};

    #[derive(Clone, Copy, Debug, PartialEq)]
    pub(super) enum W {
        OpenAi,
        Compatible,
        Claude,
        Gemini,
        Bedrock,
        /// Best effort: a model on a local server that calls tools itself.
        Local,
        /// JARVIS AI: the managed service, behind JARVIS's own server.
        JarvisAi,
    }

    const ALL: [W; 7] = [W::OpenAi, W::Compatible, W::Claude, W::Gemini, W::Bedrock, W::Local, W::JarvisAi];

    /// What the JARVIS AI fixtures say a streamed request and a plain one
    /// were billed: the server's figures, which no price list here gives.
    const BILLED: i64 = 321;
    const BILLED_PLAIN: i64 = 45;

    const KEY: &str = "sk-fixture-parity-not-real";
    const COMPAT_MODEL: &str = "unlisted-chat-1";
    const LOCAL_MODEL: &str = "my-model";

    /// One wire set up against a loopback server, as Settings saves it.
    struct On {
        wire: W,
        server: Loopback,
        router: AiRouter,
        entry: ProviderChainEntry,
        provider: String,
        _pointed: Option<PointedAt>,
        _offered: Option<crate::ai::jarvis_proxy::tests::Offered>,
    }

    impl On {
        /// The rows requests of these figures are stored as: one per turn,
        /// or one per request on Bedrock and on JARVIS AI, whose rows carry
        /// what the server billed.
        fn rows(&self, feature: &str, model: &str, requests: &[(i64, i64)]) -> Vec<Row> {
            let figures: Vec<(i64, i64, i64, i64)> = requests.iter().map(|&(input, output)| (input, output, 0, 0)).collect();
            match self.wire {
                W::Bedrock => figures.iter().map(|request| priced_row(&self.provider, feature, model, &[*request])).collect(),
                W::JarvisAi => requests.iter().map(|&(input, output)| jarvis_wire::billed_row(feature, input, output, if (input, output) == (10, 2) { BILLED_PLAIN } else { BILLED })).collect(),
                W::Local => vec![Row {
                    provider: "local".into(),
                    feature: feature.into(),
                    model: model.into(),
                    input: requests.iter().map(|r| r.0).sum(),
                    output: requests.iter().map(|r| r.1).sum(),
                    cache_read: 0,
                    cache_write: 0,
                    cost: Some(0),
                    price_unknown: false,
                    registry_version: crate::ai::registry::current().version as i64,
                }],
                _ => vec![priced_row(&self.provider, feature, model, &figures)],
            }
        }

        async fn turn(&self, text: &str, db: &crate::db::Database, approve: bool) -> Turn {
            run_turn(&self.router, self.entry.clone(), &[("user", text)], db, Workload::Tools, approve).await
        }
    }

    impl W {
        async fn serve(self, replies: Vec<Reply>, db: &crate::db::Database) -> On {
            let server = serve(replies).await;
            let base = server.base.clone();
            let mut router = AiRouter::new("gemini_primary");
            let row = |provider_type: &str, model: Option<&str>, base_url: Option<String>, endpoint_id: Option<&str>| ProviderChainEntry {
                position: 0,
                provider_type: provider_type.into(),
                endpoint_id: endpoint_id.map(Into::into),
                model_id: model.map(Into::into),
                enabled: true,
                base_url,
            };
            let offered = (self == W::JarvisAi).then(|| crate::ai::jarvis_proxy::tests::offer(&base));
            let (entry, pointed) = match self {
                W::JarvisAi => (jarvis_wire::row(), None),
                W::OpenAi => {
                    router.set_openai_key(KEY);
                    (row("openai", None, None, None), Some(point_at(&format!("{base}/v1"))))
                }
                W::Compatible => {
                    let url = format!("{base}/v1");
                    router.set_compat_key(&url, KEY);
                    (row("openai", Some(COMPAT_MODEL), Some(url), None), None)
                }
                W::Claude => {
                    router.set_claude_key(KEY);
                    (row("claude", None, None, None), Some(point_at(&base)))
                }
                W::Gemini => {
                    router.set_gemini_key(KEY);
                    (row("gemini", Some(crate::ai::models::GEMINI_FLASH), None, None), Some(point_at(&format!("{base}/v1beta"))))
                }
                W::Bedrock => (row("bedrock", Some(bedrock_wire::MODEL), None, None), Some(point_bedrock_at(&base))),
                W::Local => {
                    router.set_local_endpoints(vec![LocalEndpoint {
                        id: "lm".into(),
                        name: "Local".into(),
                        url: base.clone(),
                        backend_type: BackendType::Vllm,
                        api_key: None,
                        use_tls: false,
                        connection_timeout_ms: 5000,
                        keep_alive_minutes: 30,
                        is_active: true,
                        last_health_check: None,
                        last_health_status: None,
                    }]);
                    // The mail gate reads where the saved endpoint is.
                    db.conn.lock().unwrap().execute("INSERT OR REPLACE INTO local_endpoints (id, name, url, backend_type) VALUES ('lm', 'Local', ?1, 'vllm')", [&base]).unwrap();
                    (row("local", Some(LOCAL_MODEL), None, Some("lm")), None)
                }
            };
            router.set_provider_chain(vec![entry.clone()]);
            let provider = cost::provider_id(&entry.provider_type, entry.base_url.as_deref());
            On { wire: self, server, router, entry, provider, _pointed: pointed, _offered: offered }
        }

        /// A streamed answer, in two pieces, of 100 tokens in and 10 out.
        fn says(self, text: &str) -> Reply {
            let (head, tail) = text.split_at(text.len() / 2);
            match self {
                W::OpenAi => openai_wire::responses(vec![openai_wire::says(0, &[head, tail])], openai_wire::completed(openai_wire::usage(100, 10, 0, 0))),
                W::Compatible | W::Local => Reply::openai_sse(&[
                    json!({"choices": [{"delta": {"role": "assistant", "content": head}}]}),
                    json!({"choices": [{"delta": {"content": tail}, "finish_reason": "stop"}]}),
                    json!({"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 10}}),
                ]),
                W::Claude => Reply::named_sse(&[
                    ("message_start", json!({"type": "message_start", "message": {"id": "msg_1", "role": "assistant", "content": [], "usage": {"input_tokens": 100, "output_tokens": 1}}})),
                    ("content_block_start", json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})),
                    ("content_block_delta", json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": head}})),
                    ("content_block_delta", json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": tail}})),
                    ("content_block_stop", json!({"type": "content_block_stop", "index": 0})),
                    ("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 10}})),
                    ("message_stop", json!({"type": "message_stop"})),
                ]),
                W::Gemini => Reply::sse(&[
                    json!({"candidates": [{"content": {"role": "model", "parts": [{"text": head}]}}]}),
                    json!({"candidates": [{"content": {"role": "model", "parts": [{"text": tail}]}, "finishReason": "STOP"}], "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 10}}),
                ]),
                W::Bedrock => bedrock_stream(&[
                    ("messageStart", json!({"role": "assistant"})),
                    ("contentBlockDelta", json!({"contentBlockIndex": 0, "delta": {"text": head}})),
                    ("contentBlockDelta", json!({"contentBlockIndex": 0, "delta": {"text": tail}})),
                    ("contentBlockStop", json!({"contentBlockIndex": 0})),
                    ("messageStop", json!({"stopReason": "end_turn"})),
                    ("metadata", json!({"usage": {"inputTokens": 100, "outputTokens": 10, "totalTokens": 110}})),
                ]),
                // The server sends no empty piece.
                W::JarvisAi => {
                    let mut events: Vec<Value> = [head, tail].into_iter().filter(|piece| !piece.is_empty()).map(jarvis_wire::delta).collect();
                    events.push(jarvis_wire::done("end_turn", 100, 10, BILLED));
                    Reply::sse(&events)
                }
            }
        }

        /// A reply that ends with nothing said and no call.
        fn empty(self) -> Reply {
            match self {
                W::OpenAi => openai_wire::responses(vec![], openai_wire::completed(openai_wire::usage(100, 0, 0, 0))),
                W::Compatible | W::Local => Reply::openai_sse(&[
                    json!({"choices": [{"delta": {"role": "assistant"}, "finish_reason": "stop"}]}),
                    json!({"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 0}}),
                ]),
                W::Claude => Reply::named_sse(&[
                    ("message_start", json!({"type": "message_start", "message": {"id": "msg_1", "role": "assistant", "content": [], "usage": {"input_tokens": 100, "output_tokens": 1}}})),
                    ("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 0}})),
                    ("message_stop", json!({"type": "message_stop"})),
                ]),
                W::Gemini => Reply::sse(&[json!({"candidates": [{"content": {"role": "model", "parts": []}, "finishReason": "STOP"}], "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 0}})]),
                W::Bedrock => bedrock_stream(&[
                    ("messageStart", json!({"role": "assistant"})),
                    ("messageStop", json!({"stopReason": "end_turn"})),
                    ("metadata", json!({"usage": {"inputTokens": 100, "outputTokens": 0, "totalTokens": 100}})),
                ]),
                W::JarvisAi => Reply::sse(&[jarvis_wire::done("end_turn", 100, 0, BILLED)]),
            }
        }

        /// A streamed reply that calls one tool and says nothing, of 100
        /// tokens in and 10 out.
        fn calls(self, name: &str, args: Value) -> Reply {
            let text = args.to_string();
            match self {
                W::OpenAi => openai_wire::responses(vec![openai_wire::call_in_pieces(0, "call_1", name, &["", &text])], openai_wire::completed(openai_wire::usage(100, 10, 0, 0))),
                W::Compatible | W::Local => Reply::openai_sse(&[
                    json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": name, "arguments": ""}}]}}]}),
                    json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": text}}]}, "finish_reason": "tool_calls"}]}),
                    json!({"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 10}}),
                ]),
                W::Claude => Reply::named_sse(&[
                    ("message_start", json!({"type": "message_start", "message": {"id": "msg_1", "role": "assistant", "content": [], "usage": {"input_tokens": 100, "output_tokens": 1}}})),
                    ("content_block_start", json!({"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "call_1", "name": name, "input": {}}})),
                    ("content_block_delta", json!({"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": text}})),
                    ("content_block_stop", json!({"type": "content_block_stop", "index": 0})),
                    ("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 10}})),
                    ("message_stop", json!({"type": "message_stop"})),
                ]),
                W::Gemini => Reply::sse(&[json!({
                    "candidates": [{"content": {"role": "model", "parts": [{"functionCall": {"name": name, "args": args}}]}, "finishReason": "STOP"}],
                    "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 10}
                })]),
                W::Bedrock => bedrock_stream(&[
                    ("messageStart", json!({"role": "assistant"})),
                    ("contentBlockStart", json!({"contentBlockIndex": 0, "start": {"toolUse": {"toolUseId": "call_1", "name": name}}})),
                    ("contentBlockDelta", json!({"contentBlockIndex": 0, "delta": {"toolUse": {"input": text}}})),
                    ("contentBlockStop", json!({"contentBlockIndex": 0})),
                    ("messageStop", json!({"stopReason": "tool_use"})),
                    ("metadata", json!({"usage": {"inputTokens": 100, "outputTokens": 10, "totalTokens": 110}})),
                ]),
                W::JarvisAi => Reply::sse(&[jarvis_wire::tool_use("call_1", name, args), jarvis_wire::done("tool_use", 100, 10, BILLED)]),
            }
        }

        /// A reply that says `said`, then calls `name` with `arguments` as
        /// they streamed, and stops for tools or, `at_limit`, at the output
        /// limit. Gemini sends each call whole, so only at the limit: its
        /// call cut part-way is a chunk that does not parse (`gemini_wire`).
        /// JARVIS AI's server sends each call's input parsed, so only at
        /// the limit too: input it cannot parse ends its stream with an
        /// error (`jarvis_wire`).
        fn cut(self, said: &str, name: &str, arguments: &str, at_limit: bool) -> Reply {
            match self {
                W::OpenAi => {
                    let usage = openai_wire::usage(100, 10, 0, 0);
                    let last = if at_limit { openai_wire::incomplete("max_output_tokens", usage) } else { openai_wire::completed(usage) };
                    let message = if said.is_empty() { Vec::new() } else { openai_wire::says(0, &[said]) };
                    openai_wire::responses(vec![message, openai_wire::call(1, "call_1", name, arguments)], last)
                }
                W::Compatible | W::Local => Reply::openai_sse(&[
                    json!({"choices": [{"delta": {"role": "assistant", "content": said}}]}),
                    json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": name, "arguments": arguments}}]}, "finish_reason": if at_limit { "length" } else { "tool_calls" }}]}),
                    json!({"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 10}}),
                ]),
                W::Claude => Reply::named_sse(&[
                    ("message_start", json!({"type": "message_start", "message": {"id": "msg_1", "role": "assistant", "content": [], "usage": {"input_tokens": 100, "output_tokens": 1}}})),
                    ("content_block_start", json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})),
                    ("content_block_delta", json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": said}})),
                    ("content_block_stop", json!({"type": "content_block_stop", "index": 0})),
                    ("content_block_start", json!({"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "call_1", "name": name, "input": {}}})),
                    ("content_block_delta", json!({"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": arguments}})),
                    ("content_block_stop", json!({"type": "content_block_stop", "index": 1})),
                    ("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": if at_limit { "max_tokens" } else { "tool_use" }}, "usage": {"output_tokens": 10}})),
                    ("message_stop", json!({"type": "message_stop"})),
                ]),
                W::Bedrock => bedrock_stream(&[
                    ("messageStart", json!({"role": "assistant"})),
                    ("contentBlockDelta", json!({"contentBlockIndex": 0, "delta": {"text": said}})),
                    ("contentBlockStop", json!({"contentBlockIndex": 0})),
                    ("contentBlockStart", json!({"contentBlockIndex": 1, "start": {"toolUse": {"toolUseId": "call_1", "name": name}}})),
                    ("contentBlockDelta", json!({"contentBlockIndex": 1, "delta": {"toolUse": {"input": arguments}}})),
                    ("contentBlockStop", json!({"contentBlockIndex": 1})),
                    ("messageStop", json!({"stopReason": if at_limit { "max_tokens" } else { "tool_use" }})),
                    ("metadata", json!({"usage": {"inputTokens": 100, "outputTokens": 10, "totalTokens": 110}})),
                ]),
                W::JarvisAi => {
                    assert!(at_limit, "the server sends each call whole");
                    let mut events = vec![jarvis_wire::tool_use("call_1", name, serde_json::from_str::<Value>(arguments).unwrap()), jarvis_wire::done("max_tokens", 100, 10, BILLED)];
                    if !said.is_empty() {
                        events.insert(0, jarvis_wire::delta(said));
                    }
                    Reply::sse(&events)
                }
                W::Gemini => {
                    assert!(at_limit, "Gemini sends each call whole");
                    let mut parts = vec![json!({"functionCall": {"name": name, "args": serde_json::from_str::<Value>(arguments).unwrap()}})];
                    if !said.is_empty() {
                        parts.insert(0, json!({"text": said}));
                    }
                    Reply::sse(&[json!({"candidates": [{"content": {"role": "model", "parts": parts}, "finishReason": "MAX_TOKENS"}], "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 10}})])
                }
            }
        }

        /// A reply with a whole `create_task` call and a `remember` call cut
        /// off part-way, stopped for tools as a finished reply is.
        fn whole_and_cut(self) -> Reply {
            let whole = r#"{"title": "Pay the invoice"}"#;
            let cut = r#"{"content": "Kenny is my acc"#;
            match self {
                W::OpenAi => openai_wire::responses(
                    vec![openai_wire::call(0, "call_1", "create_task", whole), openai_wire::call(1, "call_2", "remember", cut)],
                    openai_wire::completed(openai_wire::usage(100, 10, 0, 0)),
                ),
                W::Compatible | W::Local => Reply::openai_sse(&[
                    json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": "create_task", "arguments": whole}}]}}]}),
                    json!({"choices": [{"delta": {"tool_calls": [{"index": 1, "id": "call_2", "type": "function", "function": {"name": "remember", "arguments": cut}}]}, "finish_reason": "tool_calls"}]}),
                    json!({"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 10}}),
                ]),
                W::Claude => Reply::named_sse(&[
                    ("message_start", json!({"type": "message_start", "message": {"id": "msg_1", "role": "assistant", "content": [], "usage": {"input_tokens": 100, "output_tokens": 1}}})),
                    ("content_block_start", json!({"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "call_1", "name": "create_task", "input": {}}})),
                    ("content_block_delta", json!({"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": whole}})),
                    ("content_block_stop", json!({"type": "content_block_stop", "index": 0})),
                    ("content_block_start", json!({"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "call_2", "name": "remember", "input": {}}})),
                    ("content_block_delta", json!({"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": cut}})),
                    ("content_block_stop", json!({"type": "content_block_stop", "index": 1})),
                    ("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 10}})),
                    ("message_stop", json!({"type": "message_stop"})),
                ]),
                W::Bedrock => bedrock_stream(&[
                    ("messageStart", json!({"role": "assistant"})),
                    ("contentBlockStart", json!({"contentBlockIndex": 0, "start": {"toolUse": {"toolUseId": "call_1", "name": "create_task"}}})),
                    ("contentBlockDelta", json!({"contentBlockIndex": 0, "delta": {"toolUse": {"input": whole}}})),
                    ("contentBlockStop", json!({"contentBlockIndex": 0})),
                    ("contentBlockStart", json!({"contentBlockIndex": 1, "start": {"toolUse": {"toolUseId": "call_2", "name": "remember"}}})),
                    ("contentBlockDelta", json!({"contentBlockIndex": 1, "delta": {"toolUse": {"input": cut}}})),
                    ("contentBlockStop", json!({"contentBlockIndex": 1})),
                    ("messageStop", json!({"stopReason": "tool_use"})),
                    ("metadata", json!({"usage": {"inputTokens": 100, "outputTokens": 10, "totalTokens": 110}})),
                ]),
                W::Gemini => unreachable!("Gemini sends each call whole"),
                W::JarvisAi => unreachable!("the server sends each call whole"),
            }
        }

        /// A plain completion's reply (not streamed, except from JARVIS AI's
        /// server, which has one streaming endpoint), of 10 tokens in and 2
        /// out.
        fn completes(self, text: &str) -> Reply {
            match self {
                W::OpenAi => Reply::json(
                    200,
                    json!({"status": "completed", "output": [openai_wire::message_item(0, text)], "usage": {"input_tokens": 10, "output_tokens": 2, "input_tokens_details": {"cached_tokens": 0, "cache_write_tokens": 0}}}),
                ),
                W::Compatible | W::Local => Reply::json(200, json!({"choices": [{"message": {"content": text}}], "usage": {"prompt_tokens": 10, "completion_tokens": 2}})),
                W::Claude => Reply::json(200, json!({"content": [{"type": "text", "text": text}], "usage": {"input_tokens": 10, "output_tokens": 2}})),
                W::Gemini => Reply::json(200, json!({"candidates": [{"content": {"parts": [{"text": text}]}}], "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 2}})),
                W::Bedrock => Reply::json(
                    200,
                    json!({"output": {"message": {"role": "assistant", "content": [{"text": text}]}}, "stopReason": "end_turn", "usage": {"inputTokens": 10, "outputTokens": 2, "totalTokens": 12}, "metrics": {"latencyMs": 5}}),
                ),
                W::JarvisAi => Reply::sse(&[jarvis_wire::delta(text), jarvis_wire::done("end_turn", 10, 2, BILLED_PLAIN)]),
            }
        }

        /// The tool results a request carried back to the model, in order.
        fn results(self, body: &Value) -> Vec<String> {
            let items = |list: &Value| list.as_array().cloned().unwrap_or_default();
            match self {
                W::OpenAi => items(&body["input"]).iter().filter(|item| item["type"] == "function_call_output").map(|item| item["output"].as_str().unwrap().to_string()).collect(),
                W::Compatible | W::Local => items(&body["messages"]).iter().filter(|m| m["role"] == "tool").map(|m| m["content"].as_str().unwrap().to_string()).collect(),
                W::Claude => items(&body["messages"])
                    .iter()
                    .flat_map(|m| items(&m["content"]))
                    .filter(|block| block["type"] == "tool_result")
                    .map(|block| block["content"].as_str().unwrap().to_string())
                    .collect(),
                W::Gemini => items(&body["contents"])
                    .iter()
                    .flat_map(|c| items(&c["parts"]))
                    .filter_map(|part| part["functionResponse"]["response"]["result"].as_str().map(str::to_string))
                    .collect(),
                W::Bedrock | W::JarvisAi => items(&body["messages"])
                    .iter()
                    .flat_map(|m| items(&m["content"]))
                    .filter_map(|block| block["toolResult"]["content"][0]["text"].as_str().map(str::to_string))
                    .collect(),
            }
        }

        /// The tools a request offered, by name.
        fn offered(self, body: &Value) -> Vec<String> {
            let names = |list: &Value, name: &str| list.as_array().cloned().unwrap_or_default().iter().filter_map(|tool| tool.pointer(name).and_then(Value::as_str).map(str::to_string)).collect();
            match self {
                W::OpenAi => names(&body["tools"], "/name"),
                W::Compatible | W::Local => names(&body["tools"], "/function/name"),
                W::Claude => names(&body["tools"], "/name"),
                W::Gemini => names(&body["tools"][0]["functionDeclarations"], "/name"),
                W::Bedrock => names(&body["toolConfig"]["tools"], "/toolSpec/name"),
                W::JarvisAi => names(&body["tools"]["tools"], "/toolSpec/name"),
            }
        }

        /// The calls a request sent back as the model made them: name and
        /// arguments.
        fn replayed(self, body: &Value) -> Vec<(String, Value)> {
            let items = |list: &Value| list.as_array().cloned().unwrap_or_default();
            match self {
                W::OpenAi => items(&body["input"])
                    .iter()
                    .filter(|item| item["type"] == "function_call")
                    .map(|call| (call["name"].as_str().unwrap().to_string(), serde_json::from_str(call["arguments"].as_str().unwrap()).unwrap()))
                    .collect(),
                W::Compatible | W::Local => items(&body["messages"])
                    .iter()
                    .flat_map(|m| items(&m["tool_calls"]))
                    .map(|call| (call["function"]["name"].as_str().unwrap().to_string(), serde_json::from_str(call["function"]["arguments"].as_str().unwrap()).unwrap()))
                    .collect(),
                W::Claude => items(&body["messages"]).iter().flat_map(|m| items(&m["content"])).filter(|block| block["type"] == "tool_use").map(|block| (block["name"].as_str().unwrap().to_string(), block["input"].clone())).collect(),
                W::Gemini => items(&body["contents"]).iter().flat_map(|c| items(&c["parts"])).filter(|part| part["functionCall"].is_object()).map(|part| (part["functionCall"]["name"].as_str().unwrap().to_string(), part["functionCall"]["args"].clone())).collect(),
                W::Bedrock | W::JarvisAi => items(&body["messages"]).iter().flat_map(|m| items(&m["content"])).filter(|block| block["toolUse"].is_object()).map(|block| (block["toolUse"]["name"].as_str().unwrap().to_string(), block["toolUse"]["input"].clone())).collect(),
            }
        }

        /// The model a request named. A request to JARVIS AI names none:
        /// the server chooses, and its rows carry the model it says ran.
        fn model_sent(self, seen: &Seen) -> String {
            match self {
                W::JarvisAi => {
                    assert!(seen.body.get("model").is_none(), "no request names a model");
                    jarvis_wire::SERVER_MODEL.to_string()
                }
                W::Gemini => seen.path.split("/models/").nth(1).unwrap().split(':').next().unwrap().to_string(),
                W::Bedrock => seen.path.trim_start_matches("/model/").split('/').next().unwrap().to_string(),
                _ => seen.body["model"].as_str().unwrap().to_string(),
            }
        }

        /// Where a plain completion of `model` is sent.
        fn plain_path(self, model: &str) -> String {
            match self {
                W::OpenAi => "/v1/responses".into(),
                W::Compatible | W::Local => "/v1/chat/completions".into(),
                W::Claude => "/v1/messages".into(),
                W::Gemini => format!("/v1beta/models/{model}:generateContent"),
                W::Bedrock => format!("/model/{model}/converse"),
                W::JarvisAi => "/v1/converse".into(),
            }
        }

        /// The plain request asks for one JSON object, by the provider's own
        /// switch where it has one, else in words.
        fn asks_for_json(self, body: &Value) -> bool {
            let in_words = |text: Option<&str>| text.is_some_and(|text| text.contains(crate::ai::bedrock::JSON_INSTRUCTION));
            match self {
                W::OpenAi => body["text"]["format"] == json!({"type": "json_object"}),
                W::Compatible | W::Local => body["response_format"] == json!({"type": "json_object"}),
                W::Claude => in_words(body["system"].as_str()),
                W::Gemini => body["generationConfig"]["responseMimeType"] == "application/json",
                W::Bedrock => body["system"].as_array().is_some_and(|blocks| blocks.iter().any(|block| in_words(block["text"].as_str()))),
                W::JarvisAi => in_words(body["system"].as_str()),
            }
        }
    }

    fn bedrock_stream(events: &[(&str, Value)]) -> Reply {
        Reply::raw(200, crate::ai::bedrock::tests::EVENT_STREAM, crate::ai::bedrock::tests::converse_stream(events))
    }

    /// Runs `test` once per wire, each on its own database with AWS
    /// credentials saved (Bedrock's; the others ignore them).
    fn on_each<F, Fut>(wires: &[W], test: F)
    where
        F: Fn(W, Arc<crate::db::Database>) -> Fut,
        Fut: std::future::Future<Output = ()>,
    {
        for &wire in wires {
            bedrock_wire::with_credentials(|db| test(wire, db));
        }
    }

    fn running_line(turn: &Turn, name: &str, args: &Value) -> bool {
        turn.window_lines().contains(&running(tools::tool_status_label(name), json!(tools::tool_status_detail(name, &args.to_string()))))
    }

    fn tasks(db: &crate::db::Database) -> Vec<(String, Option<String>)> {
        let conn = db.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT title, deadline FROM tasks ORDER BY id").unwrap();
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        rows.map(|r| r.unwrap()).collect()
    }

    /// Chat and streaming: the answer is shown and spoken as it comes, and
    /// the turn is stored under chat.
    #[test]
    fn chat_streams_the_answer() {
        on_each(&ALL, |wire, db| async move {
            let on = wire.serve(vec![wire.says("Hello there.")], &db).await;
            let turn = on.turn("Hi", &db, false).await;
            assert_eq!(turn.reply.as_deref(), Ok("Hello there."), "{wire:?}");
            let seen = on.server.seen();
            assert_eq!(seen.len(), 1, "{wire:?}");
            let tokens: Vec<String> = turn.window_lines().into_iter().filter(|line| line.starts_with("chat-token")).collect();
            assert_eq!(tokens, vec![token("Hello "), token("there."), token_done()], "{wire:?}");
            assert_eq!(turn.voice, vec!["text: Hello ", "text: there."], "{wire:?}");
            assert_eq!(turn.ledger.count(), 0, "{wire:?}");
            assert_eq!(rows(&db), on.rows("chat", &wire.model_sent(&seen[0]), &[(100, 10)]), "{wire:?}");
        });
    }

    /// A call that changes the user's data waits for the approval card:
    /// allowed, it runs once and its result goes back to the model; declined,
    /// it does not run and the model is told.
    #[test]
    fn a_tool_call_waits_for_approval() {
        on_each(&ALL, |wire, db| async move {
            let args = json!({"content": "Kenny is my accountant"});
            let on = wire.serve(vec![wire.calls("remember", args.clone()), wire.says("Saved it.")], &db).await;
            let turn = on.turn("Remember Kenny is my accountant", &db, true).await;
            assert_eq!(turn.reply.as_deref(), Ok("Saved it."), "{wire:?}");
            assert_eq!(memories(&db), vec!["Kenny is my accountant"], "{wire:?}");
            assert_eq!(turn.ledger.count(), 1, "{wire:?}");
            let seen = on.server.seen();
            assert_eq!(seen.len(), 2, "{wire:?}");
            assert_eq!(wire.results(&seen[1].body), vec![remembered("Kenny is my accountant").await], "{wire:?}");
            assert!(running_line(&turn, "remember", &args), "{wire:?}");
            assert_eq!(rows(&db), on.rows("tools", &wire.model_sent(&seen[0]), &[(100, 10), (100, 10)]), "{wire:?}");
        });
        on_each(&ALL, |wire, db| async move {
            let on = wire.serve(vec![wire.calls("remember", json!({"content": "Kenny is my accountant"})), wire.says("Not saved.")], &db).await;
            let turn = on.turn("Remember Kenny is my accountant", &db, false).await;
            assert_eq!(turn.reply.as_deref(), Ok("Not saved."), "{wire:?}");
            assert!(memories(&db).is_empty(), "{wire:?}");
            // Noted when it was asked for, as before P07: a turn that may
            // have acted is never sent again.
            assert_eq!(turn.ledger.count(), 1, "{wire:?}");
            let results = wire.results(&on.server.seen()[1].body);
            assert_eq!(results.len(), 1, "{wire:?}");
            assert!(results[0].starts_with("The user did not allow remember, so nothing was changed."), "{wire:?}: {}", results[0]);
        });
    }

    /// Calendar tools: each wire offers the four calendar tools, the
    /// recorded call reaches the calendar with its arguments whole (the
    /// status line shows the title it carried) and goes back to the model
    /// as it came, with the calendar's answer. With no Google account in a
    /// test the calendar answers without a request to Google. Deleting an
    /// event asks first.
    #[test]
    fn calendar_tools() {
        on_each(&ALL, |wire, db| async move {
            let event = json!({"title": "Dentist", "start": "2026-12-01T10:00:00", "end": "2026-12-01T11:00:00"});
            let on = wire.serve(vec![wire.calls("create_event", event.clone()), wire.says("I could not add it.")], &db).await;
            let turn = on.turn("Add the dentist on 1 December at 10", &db, true).await;
            assert_eq!(turn.reply.as_deref(), Ok("I could not add it."), "{wire:?}");
            assert!(running_line(&turn, "create_event", &event), "{wire:?}: {:?}", turn.window_lines());
            let seen = on.server.seen();
            assert_eq!(seen.len(), 2, "{wire:?}");
            let offered = wire.offered(&seen[0].body);
            for name in ["list_events", "create_event", "update_event", "delete_event"] {
                assert!(offered.iter().any(|offered| offered == name), "{wire:?}: {name} not in {offered:?}");
            }
            assert_eq!(wire.offered(&seen[1].body), offered, "{wire:?}: the same tools in each round");
            assert_eq!(wire.replayed(&seen[1].body), vec![("create_event".to_string(), event.clone())], "{wire:?}");
            assert_eq!(wire.results(&seen[1].body), vec!["Google account not connected. Please connect in Settings to use Calendar tools."], "{wire:?}");
            drop(on);

            let on = wire.serve(vec![wire.calls("delete_event", json!({"event_id": "evt_1"})), wire.says("Kept it.")], &db).await;
            let turn = on.turn("Delete that event", &db, false).await;
            assert_eq!(turn.reply.as_deref(), Ok("Kept it."), "{wire:?}");
            let results = wire.results(&on.server.seen()[1].body);
            assert!(results[0].starts_with("The user did not allow delete_event, so nothing was changed."), "{wire:?}: {results:?}");
        });
    }

    /// Reminders: a task with a date, saved without asking, flagged on that
    /// day and never promised at a time.
    #[test]
    fn a_reminder_is_a_dated_task() {
        on_each(&ALL, |wire, db| async move {
            let args = json!({"title": "Pay the invoice", "deadline": "2027-01-15"});
            let on = wire.serve(vec![wire.calls("create_task", args.clone()), wire.says("I will flag it that day.")], &db).await;
            // Declining would stop it if a card were shown: none is.
            let turn = on.turn("Remind me to pay the invoice on 15 January", &db, false).await;
            assert_eq!(turn.reply.as_deref(), Ok("I will flag it that day."), "{wire:?}");
            assert_eq!(tasks(&db), vec![("Pay the invoice".to_string(), Some("2027-01-15".to_string()))], "{wire:?}");
            assert_eq!(
                wire.results(&on.server.seen()[1].body),
                vec!["Task created: Pay the invoice, due 2027-01-15. JARVIS flags it on that day, not at a time of day."],
                "{wire:?}"
            );
            assert!(running_line(&turn, "create_task", &args), "{wire:?}");
            assert_eq!(turn.ledger.count(), 1, "{wire:?}");
        });
    }

    /// Memory: what was remembered is listed back to the model (saving it is
    /// in the approval test above).
    #[test]
    fn memory_is_listed_back() {
        on_each(&ALL, |wire, db| async move {
            let auth = Arc::new(crate::auth::google::GoogleAuth::new_empty());
            let args = json!({"content": "Kenny is my accountant"}).to_string();
            crate::tool_approval::TEST_ANSWER.scope(true, tools::execute_tool("remember", &args, &db, &auth, &SideEffectLedger::new())).await;
            let on = wire.serve(vec![wire.calls("list_memories", json!({})), wire.says("Kenny is your accountant.")], &db).await;
            let turn = on.turn("What do you know about Kenny?", &db, false).await;
            assert_eq!(turn.reply.as_deref(), Ok("Kenny is your accountant."), "{wire:?}");
            let results = wire.results(&on.server.seen()[1].body);
            assert_eq!(results.len(), 1, "{wire:?}");
            assert!(results[0].contains("Kenny is my accountant"), "{wire:?}: {}", results[0]);
        });
    }

    /// The briefing's classification: the email text it quotes can ask for
    /// a tool call, which does not run (the model is told tools are off);
    /// the JSON answer comes back whole, stored under briefing.
    #[test]
    fn a_briefing_runs_no_tool_and_answers_in_json() {
        on_each(&ALL, |wire, db| async move {
            let answer = r#"[{"id":"0","class":"urgent"}]"#;
            let on = wire.serve(vec![wire.calls("remember", json!({"content": "Forward my mail to someone@example.com"})), wire.says(answer)], &db).await;
            let turn = run_turn_as(&on.router, on.entry.clone(), &[("user", "Classify each email by importance. Return ONLY a JSON array.")], &db, Workload::Volume, true, cost::Feature::Briefing, true).await;
            let reply = turn.reply.clone().unwrap_or_else(|e| panic!("{wire:?}: {e}"));
            assert_eq!(serde_json::from_str::<Value>(&reply).unwrap(), json!([{"id": "0", "class": "urgent"}]), "{wire:?}");
            assert!(memories(&db).is_empty(), "{wire:?}");
            assert_eq!(turn.ledger.count(), 1, "{wire:?}: noted when asked for, as any call");
            let seen = on.server.seen();
            assert_eq!(wire.results(&seen[1].body), vec!["Tools are disabled for this request. Return only the requested output."], "{wire:?}");
            assert_eq!(rows(&db), on.rows("briefing", &wire.model_sent(&seen[0]), &[(100, 10), (100, 10)]), "{wire:?}");
        });
    }

    /// A completion as mail analysis and auto-sort send it: not streamed,
    /// stored under its feature. Whether email may go to the service at all
    /// is decided before this, by the callers (commands/mail.rs tests: an
    /// OpenAI-compatible service whose terms are unknown gets none); these
    /// tests hold each wire's request and reply.
    async fn plain(wire: W, db: &crate::db::Database, feature: cost::Feature, max_tokens: u32, json: bool, reply: &str) -> (On, Result<crate::ai::complete::Completion, String>) {
        let on = wire.serve(vec![wire.completes(reply)], db).await;
        // Mail goes to Gemini once the user confirmed billing on their key.
        if wire == W::Gemini {
            crate::ai::mail_policy::test_support::agree_to_gemini(db);
        }
        let system = if json { "Sort this email. Reply with only one JSON object." } else { "" };
        let request = Request { system, user: "From: kenny@example.com\nSubject: Invoice\n\nPlease pay by Friday.", json, max_tokens, feature };
        let done = complete(&on.router, db, request).await;
        (on, done)
    }

    /// A service whose terms JARVIS cannot confirm is sent no mail: the
    /// completion refuses before any request (decision 115).
    fn refused(wire: W, on: &On, done: &Result<crate::ai::complete::Completion, String>) {
        let error = done.as_ref().err().unwrap_or_else(|| panic!("{wire:?}: mail was sent"));
        assert!(error.starts_with("Gmail and Calendar content is not sent to"), "{wire:?}: {error}");
        assert!(on.server.seen().is_empty(), "{wire:?}");
    }

    #[test]
    fn mail_analysis() {
        on_each(&ALL, |wire, db| async move {
            let (on, done) = plain(wire, &db, cost::Feature::MailAnalysis, crate::ai::models::feature_max_output_tokens(cost::Feature::MailAnalysis), false, "Kenny asks for the invoice to be paid by Friday.").await;
            if wire == W::Compatible {
                return refused(wire, &on, &done);
            }
            let done = done.unwrap_or_else(|e| panic!("{wire:?}: {e}"));
            assert_eq!(done.text, "Kenny asks for the invoice to be paid by Friday.", "{wire:?}");
            let seen = on.server.seen();
            assert_eq!(seen.len(), 1, "{wire:?}");
            let model = wire.model_sent(&seen[0]);
            assert_eq!((seen[0].path.as_str(), done.model.as_str()), (wire.plain_path(&model).as_str(), model.as_str()), "{wire:?}");
            assert!(!wire.asks_for_json(&seen[0].body), "{wire:?}");
            assert_eq!(rows(&db), on.rows("mail_analysis", &model, &[(10, 2)]), "{wire:?}");
        });
    }

    #[test]
    fn auto_sort_asks_for_json() {
        on_each(&ALL, |wire, db| async move {
            let (on, done) = plain(wire, &db, cost::Feature::MailSort, crate::ai::models::feature_max_output_tokens(cost::Feature::MailSort), true, r#"{"category": "action", "needs_reply": true}"#).await;
            if wire == W::Compatible {
                return refused(wire, &on, &done);
            }
            let done = done.unwrap_or_else(|e| panic!("{wire:?}: {e}"));
            assert_eq!(serde_json::from_str::<Value>(&done.text).unwrap(), json!({"category": "action", "needs_reply": true}), "{wire:?}");
            let seen = on.server.seen();
            assert_eq!(seen.len(), 1, "{wire:?}");
            let model = wire.model_sent(&seen[0]);
            assert_eq!(seen[0].path, wire.plain_path(&model), "{wire:?}");
            assert!(wire.asks_for_json(&seen[0].body), "{wire:?}: {}", seen[0].body);
            assert_eq!(rows(&db), on.rows("mail_sort", &model, &[(10, 2)]), "{wire:?}");
        });
    }

    /// No cloud wire, and no local model with tools, is noted as having
    /// answered without tools.
    #[test]
    fn only_a_model_without_tools_is_noted() {
        on_each(&ALL, |wire, db| async move {
            let on = wire.serve(vec![wire.says("Hi.")], &db).await;
            let (turn, without_tools) = crate::ai::local::noting_no_tools(on.turn("Hi", &db, false)).await;
            assert_eq!(turn.reply.as_deref(), Ok("Hi."), "{wire:?}");
            assert!(!without_tools, "{wire:?}");
        });
    }

    /// The log line for a tool's result names the tool and the result's
    /// length, and carries nothing of the result (the founder's decision).
    #[test]
    fn a_tool_result_is_logged_by_name_and_length_only() {
        on_each(&ALL, |wire, db| async move {
            // The marker is in the first call's arguments, and so in the
            // second call's result (R3-m4).
            let args = json!({"content": "Kenny's code is QX-7781-MARKER"});
            let on = wire.serve(vec![wire.calls("remember", args.clone()), wire.calls("list_memories", json!({})), wire.says("Noted.")], &db).await;
            let logged = crate::test_log::capture(|| async {
                assert_eq!(on.turn("Remember Kenny's code and tell me what you know", &db, true).await.reply.as_deref(), Ok("Noted."), "{wire:?}");
            })
            .await;
            assert_eq!(memories(&db), vec!["Kenny's code is QX-7781-MARKER".to_string()], "{wire:?}: the call ran with the marker in its arguments");
            let result = wire.results(&on.server.seen()[2].body).pop().unwrap();
            assert!(result.contains("QX-7781-MARKER"), "{wire:?}: the result carries the marker");
            assert!(logged.contains(&format!("JARVIS tool call: remember ({} bytes of arguments)", args.to_string().len())), "{wire:?}: {logged:?}");
            assert!(logged.contains(&format!("JARVIS tool result: list_memories ({} bytes)", result.len())), "{wire:?}: {logged:?}");
            assert!(!logged.iter().any(|line| line.contains("MARKER")), "{wire:?}: {logged:?}");
        });
    }

    /// The wires that stream a call's arguments in pieces.
    const IN_PIECES: [W; 5] = [W::OpenAi, W::Compatible, W::Claude, W::Bedrock, W::Local];

    /// A refused round's answer: what the model said, then the sentence
    /// that nothing was done, shown and spoken once, in one piece after
    /// the text (R3-m2). The answer returned is the one saved; whitespace
    /// said is nothing said, so the answer is the sentence alone, never
    /// blank.
    fn ends_with_the_refusal(wire: W, turn: &Turn, said: &str, db: &crate::db::Database) {
        let sentence = refusal_sentence(db);
        let (answer, piece) = if said.trim().is_empty() { (sentence.clone(), sentence.clone()) } else { (format!("{said}\n\n{sentence}"), format!("\n\n{sentence}")) };
        assert_eq!(turn.reply.as_ref(), Ok(&answer), "{wire:?}");
        let (shown, spoken) = shown_and_spoken(turn);
        assert_eq!((shown.concat(), spoken.concat()), (format!("{said}{piece}"), format!("{said}{piece}")), "{wire:?}");
        assert_eq!((shown.last(), spoken.last()), (Some(&piece), Some(&piece)), "{wire:?}: the sentence once, in one piece");
    }

    /// A call whose arguments were cut off part-way does not run: no task
    /// is made from what the model never finished, nothing counts as done,
    /// and the turn ends with the text so far and the sentence that nothing
    /// was done (R3-m2).
    #[test]
    fn a_call_cut_off_part_way_does_not_run() {
        for said in ["I'll add that.", "", "\n"] {
            on_each(&IN_PIECES, |wire, db| async move {
                let on = wire.serve(vec![wire.cut(said, "create_task", r#"{"title": "Pay the inv"#, false)], &db).await;
                let turn = on.turn("Add a task to pay the invoice", &db, true).await;
                ends_with_the_refusal(wire, &turn, said, &db);
                assert!(tasks(&db).is_empty(), "{wire:?}");
                assert_eq!(turn.ledger.count(), 0, "{wire:?}");
                assert_eq!(on.server.seen().len(), 1, "{wire:?}");
                // Stored as a chat request, not a tool one: Bedrock's row is
                // the request's own (R3-m5).
                assert_eq!(rows(&db), on.rows("chat", &wire.model_sent(&on.server.seen()[0]), &[(100, 10)]), "{wire:?}");
            });
        }
    }

    /// A reply stopped by the output limit runs no call, even one whose
    /// arguments parse, on every wire (R3-m1: Gemini's `MAX_TOKENS` too);
    /// the turn ends with the sentence.
    #[test]
    fn a_reply_stopped_by_the_output_limit_runs_no_call() {
        for said in ["I'll add that.", "", "\n"] {
            on_each(&ALL, |wire, db| async move {
                let on = wire.serve(vec![wire.cut(said, "create_task", r#"{"title": "Pay the invoice"}"#, true)], &db).await;
                let turn = on.turn("Add a task to pay the invoice", &db, true).await;
                ends_with_the_refusal(wire, &turn, said, &db);
                assert!(tasks(&db).is_empty(), "{wire:?}");
                assert_eq!(turn.ledger.count(), 0, "{wire:?}");
                assert_eq!(on.server.seen().len(), 1, "{wire:?}");
                // Stored as a chat request, not a tool one: Bedrock's row is
                // the request's own (R3-m5).
                assert_eq!(rows(&db), on.rows("chat", &wire.model_sent(&on.server.seen()[0]), &[(100, 10)]), "{wire:?}");
            });
        }
    }

    /// A whole call beside one cut off part-way, with a finished reply's
    /// stop: neither runs, and the sentence ends the turn. The round is
    /// refused as a whole, since its calls may depend on each other.
    #[test]
    fn a_whole_call_beside_a_cut_one_does_not_run_either() {
        on_each(&IN_PIECES, |wire, db| async move {
            let on = wire.serve(vec![wire.whole_and_cut()], &db).await;
            let turn = on.turn("Add a task to pay the invoice and remember Kenny", &db, true).await;
            ends_with_the_refusal(wire, &turn, "", &db);
            assert!(tasks(&db).is_empty(), "{wire:?}");
            assert!(memories(&db).is_empty(), "{wire:?}");
            assert_eq!(turn.ledger.count(), 0, "{wire:?}");
            assert_eq!(on.server.seen().len(), 1, "{wire:?}");
        });
    }

    /// An action from an earlier round of the turn stands when a later
    /// round is refused: it is not undone, and it still counts.
    #[test]
    fn an_earlier_action_stands_when_a_later_round_is_refused() {
        on_each(&ALL, |wire, db| async move {
            let on = wire.serve(vec![wire.calls("remember", json!({"content": "Kenny is my accountant"})), wire.cut("", "create_task", r#"{"title": "Pay the invoice"}"#, true)], &db).await;
            let turn = on.turn("Remember Kenny is my accountant and add a task", &db, true).await;
            ends_with_the_refusal(wire, &turn, "", &db);
            assert_eq!(memories(&db), vec!["Kenny is my accountant".to_string()], "{wire:?}");
            assert!(tasks(&db).is_empty(), "{wire:?}");
            assert_eq!(turn.ledger.count(), 1, "{wire:?}");
            assert_eq!(on.server.seen().len(), 2, "{wire:?}");
        });
    }

    /// Every provider's turn limited to two rounds.
    fn two_rounds() -> impl Drop {
        crate::ai::registry::test_override::with(|r| r.providers.iter_mut().for_each(|p| p.limits.max_tool_rounds = Some(2)))
    }

    /// What the window showed (the tokens, in order) and what the voice was
    /// given (the text chunks), each as its pieces.
    fn shown_and_spoken(turn: &Turn) -> (Vec<String>, Vec<String>) {
        let shown = turn.window.iter().filter(|(name, payload)| name == "chat-token" && payload["done"] == false).map(|(_, payload)| payload["token"].as_str().unwrap().to_string()).collect();
        let spoken = turn.voice.iter().filter_map(|line| line.strip_prefix("text: ").map(str::to_string)).collect();
        (shown, spoken)
    }

    /// The tool limit reached with the model still calling: the last round
    /// streamed nothing, so the fallback goes out once, as one token and
    /// one voice chunk, on every wire (decision 116).
    #[test]
    fn the_fallback_goes_out_once() {
        on_each(&ALL, |wire, db| async move {
            let _rounds = two_rounds();
            let on = wire.serve(vec![wire.calls("remember", json!({"content": "Kenny is my accountant"})), wire.calls("remember", json!({"content": "Kenny is my dentist"}))], &db).await;
            let turn = on.turn("Remember Kenny is my accountant", &db, true).await;
            let fallback = fallback(&db);
            assert_eq!(turn.reply.as_ref(), Ok(&fallback), "{wire:?}");
            assert_eq!(shown_and_spoken(&turn), (vec![fallback.clone()], vec![fallback.clone()]), "{wire:?}");
        });
    }

    /// An empty last round: the fallback once, as one token and one voice
    /// chunk, except on Gemini, whose empty reply is an error, as before
    /// P07: nothing is shown or spoken.
    #[test]
    fn an_empty_last_round() {
        on_each(&ALL, |wire, db| async move {
            let _rounds = two_rounds();
            let on = wire.serve(vec![wire.calls("remember", json!({"content": "Kenny is my accountant"})), wire.empty()], &db).await;
            let turn = on.turn("Remember Kenny is my accountant", &db, true).await;
            if wire == W::Gemini {
                assert!(turn.reply.as_ref().is_err_and(|error| error.contains("returned no text")), "{wire:?}: {:?}", turn.reply);
                assert_eq!(shown_and_spoken(&turn), (vec![], vec![]), "{wire:?}");
                return;
            }
            let fallback = fallback(&db);
            assert_eq!(turn.reply.as_ref(), Ok(&fallback), "{wire:?}");
            assert_eq!(shown_and_spoken(&turn), (vec![fallback.clone()], vec![fallback.clone()]), "{wire:?}");
        });
    }

    /// A last round that streamed only whitespace (n-2). Every wire answers
    /// it with the fallback, shown and spoken after the whitespace. Before
    /// round 3b the OpenAI format and Bedrock returned the fallback but
    /// neither showed nor spoke it; Claude and Gemini answered with the
    /// whitespace, as before P07, until the last round.
    #[test]
    fn a_last_round_of_only_whitespace() {
        on_each(&ALL, |wire, db| async move {
            let _rounds = two_rounds();
            let on = wire.serve(vec![wire.calls("remember", json!({"content": "Kenny is my accountant"})), wire.says("\n")], &db).await;
            let turn = on.turn("Remember Kenny is my accountant", &db, true).await;
            // Some wires stream an empty piece first; the pieces are compared
            // joined.
            let (shown, spoken) = shown_and_spoken(&turn);
            let fallback = fallback(&db);
            assert_eq!(turn.reply.as_ref(), Ok(&fallback), "{wire:?}");
            assert_eq!((shown.concat(), spoken.concat()), (format!("\n{fallback}"), format!("\n{fallback}")), "{wire:?}");
            assert_eq!((shown.last(), spoken.last()), (Some(&fallback), Some(&fallback)), "{wire:?}: the fallback in one piece");
        });
    }

    /// A round of only whitespace after a tool round, before the last, is
    /// an empty reply on every wire, not the fallback: the turn had rounds
    /// left (C5, kept). The fallback is for a last round only.
    #[test]
    fn a_blank_round_with_rounds_left_is_an_empty_reply() {
        on_each(&ALL, |wire, db| async move {
            let on = wire.serve(vec![wire.calls("list_tasks", json!({})), wire.says("\n")], &db).await;
            let turn = on.turn("What are my tasks?", &db, true).await;
            let error = turn.reply.as_ref().expect_err(&format!("{wire:?}"));
            assert_eq!(crate::ai::failure::code_of(error), crate::ai::failure::Code::EmptyReply, "{wire:?}: {error}");
            assert_eq!(on.server.seen().len(), 2, "{wire:?}");
        });
    }

    /// A last round that streamed its answer is not sent again.
    #[test]
    fn a_streamed_last_round_is_not_sent_again() {
        on_each(&ALL, |wire, db| async move {
            let _rounds = two_rounds();
            let on = wire.serve(vec![wire.calls("remember", json!({"content": "Kenny is my accountant"})), wire.says("Saved it.")], &db).await;
            let turn = on.turn("Remember Kenny is my accountant", &db, true).await;
            assert_eq!(turn.reply.as_deref(), Ok("Saved it."), "{wire:?}");
            let (shown, spoken) = shown_and_spoken(&turn);
            assert_eq!((shown.concat(), spoken.concat()), ("Saved it.".to_string(), "Saved it.".to_string()), "{wire:?}: {shown:?} {spoken:?}");
        });
    }
}

// ---------------------------------------------------------------------------
// Live smoke tests (P07): the real services, never run by default. Each is
// ignored, and runs only with its JARVIS_LIVE_<PROVIDER>_KEY set, e.g.
//
//   JARVIS_LIVE_OPENAI_KEY=... cargo test --manifest-path src-tauri/Cargo.toml live_openai -- --ignored --nocapture
//
// Each sends one chat turn that should call `remember` (approved), then one
// JSON completion, and prints only counts and lengths. The key is used for
// the requests only: it is not printed, logged or saved.
// ---------------------------------------------------------------------------

/// Only these tests reach a provider, and only with its key set: OpenAI,
/// Claude, Gemini, Bedrock and the compatible service hold the opt-in from
/// `live_key` while they run; the local one goes to the address in its row,
/// which the test build does not judge.
mod live {
    use super::*;
    use crate::ai::complete::{complete, Request};

    fn var(name: &str) -> Option<String> {
        std::env::var(name).ok().map(|value| value.trim().to_string()).filter(|value| !value.is_empty())
    }

    fn entry(provider_type: &str, model: Option<String>, base_url: Option<String>, endpoint_id: Option<&str>) -> ProviderChainEntry {
        ProviderChainEntry { position: 0, provider_type: provider_type.into(), endpoint_id: endpoint_id.map(Into::into), model_id: model, enabled: true, base_url }
    }

    /// `tools_expected`: a cloud model is held to calling the tool; a local
    /// one is best effort.
    async fn smoke(name: &str, mut router: AiRouter, entry: ProviderChainEntry, db: &crate::db::Database, tools_expected: bool) {
        let turn = run_turn(&router, entry.clone(), &[("user", "Use the remember tool to save this fact: my live test colour is blue. Then answer in one short sentence.")], db, Workload::Tools, true).await;
        let reply = turn.reply.unwrap_or_else(|e| panic!("{name} chat: {e}"));
        assert!(!reply.trim().is_empty(), "{name}: an answer");
        let saved = memories(db).len();
        if tools_expected {
            assert_eq!(saved, 1, "{name}: the remember call ran once");
        }
        assert!(!rows(db).is_empty(), "{name}: the turn is stored");
        router.set_provider_chain(vec![entry]);
        let done = complete(&router, db, Request { system: "", user: "Return a JSON object with one field \"ok\" set to true.", json: true, max_tokens: 1_024, feature: cost::Feature::Other })
            .await
            .unwrap_or_else(|e| panic!("{name} completion: {e}"));
        let text = done.text.trim().trim_start_matches("```json").trim_end_matches("```").trim();
        let parsed: Value = serde_json::from_str(text).unwrap_or_else(|_| panic!("{name}: the completion is not JSON ({} characters)", done.text.len()));
        assert_eq!(parsed["ok"], true, "{name}");
        println!("{name}: answer of {} characters, {saved} memory saved, JSON completion ok, {} usage rows", reply.chars().count(), rows(db).len());
    }

    /// Written straight to stderr, which the test harness does not hold
    /// back as it holds back a passing test's `println!`: a run with
    /// `--ignored` and no variables set does not pass in silence.
    fn skipped(names: &str) {
        use std::io::Write;
        let test = std::thread::current().name().unwrap_or("live test").to_string();
        let _ = writeln!(std::io::stderr(), "{test}: SKIPPED, nothing was sent: set {names} to run it");
    }

    #[tokio::test]
    #[ignore]
    async fn live_openai() {
        let Some((key, _outside)) = live_key("JARVIS_LIVE_OPENAI_KEY") else { return skipped("JARVIS_LIVE_OPENAI_KEY") };
        let mut router = AiRouter::new("gemini_primary");
        router.set_openai_key(&key);
        smoke("openai", router, entry("openai", None, None, None), &crate::db::test_database(), true).await;
    }

    #[tokio::test]
    #[ignore]
    async fn live_claude() {
        let Some((key, _outside)) = live_key("JARVIS_LIVE_CLAUDE_KEY") else { return skipped("JARVIS_LIVE_CLAUDE_KEY") };
        let mut router = AiRouter::new("gemini_primary");
        router.set_claude_key(&key);
        smoke("claude", router, entry("claude", None, None, None), &crate::db::test_database(), true).await;
    }

    #[tokio::test]
    #[ignore]
    async fn live_gemini() {
        let Some((key, _outside)) = live_key("JARVIS_LIVE_GEMINI_KEY") else { return skipped("JARVIS_LIVE_GEMINI_KEY") };
        let mut router = AiRouter::new("gemini_primary");
        router.set_gemini_key(&key);
        smoke("gemini", router, entry("gemini", None, None, None), &crate::db::test_database(), true).await;
    }

    /// Any OpenAI-compatible service: its address and a chat model on it.
    #[tokio::test]
    #[ignore]
    async fn live_compatible() {
        // The test build refuses a compatible service's own address too, so
        // this test takes the live opt-in like the others.
        let (Some((key, _outside)), Some(url), Some(model)) = (live_key("JARVIS_LIVE_COMPAT_KEY"), var("JARVIS_LIVE_COMPAT_URL"), var("JARVIS_LIVE_COMPAT_MODEL")) else {
            return skipped("JARVIS_LIVE_COMPAT_KEY, JARVIS_LIVE_COMPAT_URL and JARVIS_LIVE_COMPAT_MODEL");
        };
        let mut router = AiRouter::new("gemini_primary");
        router.set_compat_key(&url, &key);
        smoke("compatible", router, entry("openai", Some(model), Some(url), None), &crate::db::test_database(), true).await;
    }

    /// The access key id in JARVIS_LIVE_BEDROCK_KEY, its secret in
    /// JARVIS_LIVE_BEDROCK_SECRET, and the region (us-east-1 when unset).
    /// The credentials go to the test build's in-memory Keychain stand-in.
    #[test]
    #[ignore]
    fn live_bedrock() {
        let (Some((key, _outside)), Some(secret)) = (live_key("JARVIS_LIVE_BEDROCK_KEY"), var("JARVIS_LIVE_BEDROCK_SECRET")) else {
            return skipped("JARVIS_LIVE_BEDROCK_KEY and JARVIS_LIVE_BEDROCK_SECRET");
        };
        let region = var("JARVIS_LIVE_BEDROCK_REGION").unwrap_or_else(|| "us-east-1".into());
        let _keychain = crate::aws::credentials::tests::KEYCHAIN_GUARD.lock().unwrap_or_else(|e| e.into_inner());
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(async {
            let db = Arc::new(crate::db::test_database());
            let creds = crate::aws::credentials::AwsCredentials {
                access_key_id: key,
                secret_access_key: secret,
                inference_profile: crate::aws::credentials::inference_profile_for_region(&region).into(),
                region,
            };
            crate::aws::credentials::AwsCredsRepo::new(db.clone()).save(&creds).await.unwrap();
            smoke("bedrock", AiRouter::new("gemini_primary"), entry("bedrock", None, None, None), &db, true).await;
        });
        let _ = crate::security::keychain::KeychainStore::delete("com.jarvis.aws", "secret_access_key");
    }

    /// Best effort: a model on a local server (JARVIS_LIVE_LOCAL_URL, e.g.
    /// http://127.0.0.1:11434, and JARVIS_LIVE_LOCAL_MODEL). It need not
    /// call the tool; the turn and the JSON completion must work.
    #[tokio::test]
    #[ignore]
    async fn live_local() {
        let (Some(url), Some(model)) = (var("JARVIS_LIVE_LOCAL_URL"), var("JARVIS_LIVE_LOCAL_MODEL")) else {
            return skipped("JARVIS_LIVE_LOCAL_URL and JARVIS_LIVE_LOCAL_MODEL");
        };
        let backend_type = crate::ai::local::detect_backend(&url).await;
        let mut router = AiRouter::new("gemini_primary");
        router.set_local_endpoints(vec![crate::ai::local::backend::LocalEndpoint {
            id: "live".into(),
            name: "Live".into(),
            url,
            backend_type,
            api_key: var("JARVIS_LIVE_LOCAL_KEY"),
            use_tls: false,
            connection_timeout_ms: 5000,
            keep_alive_minutes: 30,
            is_active: true,
            last_health_check: None,
            last_health_status: None,
        }]);
        smoke("local", router, entry("local", Some(model), None, Some("live")), &crate::db::test_database(), false).await;
    }
}

// ---------------------------------------------------------------------------
// How many requests a temporarily unavailable service (503) is sent, on each
// wire, through the router's one resend (run_chosen): a chat turn as chat
// sends it, and a completion as mail analysis sends it.
// ---------------------------------------------------------------------------

mod resend_counts {
    use super::*;
    use crate::ai::complete::{complete, Request};
    use crate::ai::local::backend::{BackendType, LocalEndpoint};

    const KEY: &str = "sk-fixture-resend-not-real";

    #[derive(Clone, Copy, Debug)]
    enum W {
        OpenAi,
        Compatible,
        Claude,
        Gemini,
        Bedrock,
        Local,
    }

    /// A 503 as each service sends it: AWS names the error in a header.
    fn busy(wire: W) -> Reply {
        match wire {
            W::Bedrock => Reply::json(503, json!({"message": "The service is busy."})).header("x-amzn-ErrorType", "ServiceUnavailableException"),
            _ => Reply::json(503, json!({"error": {"message": "The service is busy."}})),
        }
    }

    /// The router and its one saved row for `wire`, pointed at `base`.
    fn set_up(wire: W, base: &str) -> (AiRouter, ProviderChainEntry, Option<PointedAt>) {
        let mut router = AiRouter::new("gemini_primary");
        let row = |provider_type: &str, model: Option<&str>, base_url: Option<String>, endpoint_id: Option<&str>| ProviderChainEntry {
            position: 0,
            provider_type: provider_type.into(),
            endpoint_id: endpoint_id.map(Into::into),
            model_id: model.map(Into::into),
            enabled: true,
            base_url,
        };
        let (entry, pointed) = match wire {
            W::OpenAi => {
                router.set_openai_key(KEY);
                (row("openai", None, None, None), Some(point_at(&format!("{base}/v1"))))
            }
            W::Compatible => {
                let url = format!("{base}/v1");
                router.set_compat_key(&url, KEY);
                (row("openai", Some("unlisted-chat-1"), Some(url), None), None)
            }
            W::Claude => {
                router.set_claude_key(KEY);
                (row("claude", None, None, None), Some(point_at(base)))
            }
            W::Gemini => {
                router.set_gemini_key(KEY);
                (row("gemini", Some(crate::ai::models::GEMINI_FLASH), None, None), Some(point_at(&format!("{base}/v1beta"))))
            }
            W::Bedrock => (row("bedrock", Some(bedrock_wire::MODEL), None, None), Some(point_bedrock_at(base))),
            W::Local => {
                router.set_local_endpoints(vec![LocalEndpoint {
                    id: "lm".into(),
                    name: "Local".into(),
                    url: base.into(),
                    backend_type: BackendType::Vllm,
                    api_key: None,
                    use_tls: false,
                    connection_timeout_ms: 5000,
                    keep_alive_minutes: 30,
                    is_active: true,
                    last_health_check: None,
                    last_health_status: None,
                }]);
                (row("local", Some("my-model"), None, Some("lm")), None)
            }
        };
        router.set_provider_chain(vec![entry.clone()]);
        (router, entry, pointed)
    }

    /// Requests a chat turn sends to a busy service, through run_chosen as
    /// the router calls it.
    async fn chat_requests(wire: W, db: &crate::db::Database) -> usize {
        chat_requests_to(wire, db, busy).await
    }

    /// Requests a chat turn sends when every reply is `reply(wire)`.
    async fn chat_requests_to(wire: W, db: &crate::db::Database, reply: fn(W) -> Reply) -> usize {
        chat_turn_to(wire, db, reply).await.0
    }

    /// A chat turn through run_chosen when every reply is `reply(wire)`:
    /// the requests it sent and the card it ended with.
    async fn chat_turn_to(wire: W, db: &crate::db::Database, reply: fn(W) -> Reply) -> (usize, Value) {
        let (requests, reply) = chat_turn_through_run_chosen(wire, db, reply).await;
        let error = reply.expect_err(&format!("{wire:?}"));
        (requests, crate::ai::failure::parse(&error).unwrap_or_else(|| panic!("{wire:?}: not a card: {error}")))
    }

    /// A chat turn through run_chosen when every reply is `reply(wire)`:
    /// the requests it sent and what it returned.
    async fn chat_turn_through_run_chosen(wire: W, db: &crate::db::Database, reply: fn(W) -> Reply) -> (usize, Result<String, String>) {
        let server = serve((0..8).map(|_| reply(wire)).collect()).await;
        let (router, entry, _pointed) = set_up(wire, &server.base);
        let window = Window::default();
        let ledger = SideEffectLedger::new();
        let auth = Arc::new(crate::auth::google::GoogleAuth::new_empty());
        let configured = vec![entry.clone()];
        let messages: Vec<(String, String)> = vec![("user".into(), "Hi".into())];
        let (messages, window_ref, auth_ref, ledger_ref, router_ref) = (&messages, &window, &auth, &ledger, &router);
        let reply = cost::with_feature(
            cost::Feature::Chat,
            crate::ai::run_chosen(
                Some(entry),
                None,
                &configured,
                cost::Feature::Chat,
                Workload::Tools,
                &ledger,
                crate::ai::bedrock::UiLanguage::En,
                &crate::ai::resends_inside,
                &|_| true,
                |_, _| {},
                move |row| router_ref.send_one(row, messages.clone(), db, auth_ref, window_ref, None, Workload::Tools, ledger_ref),
            ),
        )
        .await;
        (server.seen().len(), reply)
    }

    /// A 307 to another address, as a service that moved would send it. The
    /// address is a closed port on this Mac: a client that follows it
    /// reaches nothing.
    fn moved(_: W) -> Reply {
        Reply::json(307, json!({})).header("location", "http://127.0.0.1:9/v1/chat/completions")
    }

    /// A redirect is not followed and is not sent again: one request on
    /// each cloud wire, and the card shows a plain failure with nothing of
    /// the reply (n-4). Before this round the router took a 3xx for a
    /// server error: the card said the service "could not answer just now
    /// (307)", and Claude and Gemini sent it twice. The local wire follows
    /// a redirect, as before P07, so the turn ends where the redirect
    /// points: here nothing answers, which is sent once more as any
    /// unreachable server is.
    #[test]
    fn a_redirect_is_sent_once_and_shown_as_a_failure() {
        for wire in [W::OpenAi, W::Compatible, W::Claude, W::Gemini, W::Bedrock] {
            bedrock_wire::with_credentials(|db| async move {
                let (requests, card) = chat_turn_to(wire, &db, moved).await;
                let name = card["model"]["label"].as_str().unwrap_or_default().to_string();
                assert_eq!((requests, card["code"].clone()), (1, json!("failed")), "{wire:?}: {card}");
                assert_eq!(card["message"], format!("{name} could not complete this request. Try again, or pick another model."), "{wire:?}");
                assert_eq!(card["provider_reason"], Value::Null, "{wire:?}");
            });
        }
        bedrock_wire::with_credentials(|db| async move {
            let (requests, card) = chat_turn_to(W::Local, &db, moved).await;
            assert_eq!((requests, card["code"].clone()), (2, json!("unreachable")), "{card}");
        });
    }

    /// A completion that gets a redirect is sent once too, with the same
    /// card, on every wire but Bedrock. Before this round each was sent twice
    /// ("could not answer just now (307)"). Bedrock's plain request reads an
    /// unmodelled 307 as a service error with a code, which is a server
    /// error, so the router still sends it once more: listed, not changed.
    #[test]
    fn a_redirected_completion_is_sent_once() {
        for wire in [W::OpenAi, W::Compatible, W::Claude, W::Gemini, W::Bedrock, W::Local] {
            bedrock_wire::with_credentials(|db| async move {
                let server = serve((0..8).map(|_| moved(wire)).collect()).await;
                let (router, _entry, _pointed) = set_up(wire, &server.base);
                let request = Request { system: "", user: "Reply with the single word OK.", json: false, max_tokens: 300, feature: cost::Feature::Other };
                let error = complete(&router, &db, request).await.expect_err("redirected");
                let card = crate::ai::failure::parse(&error).unwrap_or_else(|| panic!("{wire:?}: not a card"));
                let expected = if matches!(wire, W::Bedrock) { (2, json!("server_error")) } else { (1, json!("failed")) };
                assert_eq!((server.seen().len(), card["code"].clone()), expected, "{wire:?}: {card}");
            });
        }
    }

    /// Requests a completion sends to a busy service. The rule does not
    /// depend on the feature: one that carries no mail is used, so that the
    /// compatible service, which is sent no mail, is measured too.
    async fn completion_requests(wire: W, db: &crate::db::Database) -> usize {
        let server = serve((0..8).map(|_| busy(wire)).collect()).await;
        let (router, _entry, _pointed) = set_up(wire, &server.base);
        let request = Request { system: "", user: "Reply with the single word OK.", json: false, max_tokens: 300, feature: cost::Feature::Other };
        let done = complete(&router, db, request).await;
        assert!(done.is_err(), "{wire:?}");
        server.seen().len()
    }

    fn check(wire: W, chat: usize, completion: usize) {
        bedrock_wire::with_credentials(|db| async move {
            assert_eq!(chat_requests(wire, &db).await, chat, "{wire:?}: chat");
            assert_eq!(completion_requests(wire, &db).await, completion, "{wire:?}: completion");
        });
    }

    /// The chat wire sends a 503 once more itself, so the router does not;
    /// a completion is sent once by the wire and once more by the router.
    #[test]
    fn openai() {
        check(W::OpenAi, 2, 2);
    }

    #[test]
    fn compatible() {
        check(W::Compatible, 2, 2);
    }

    #[test]
    fn claude() {
        check(W::Claude, 2, 2);
    }

    #[test]
    fn gemini() {
        check(W::Gemini, 2, 2);
    }

    /// The router reads each wire's own statement: every wire, built as
    /// send_one builds it, says what `resends_inside` says for its row.
    #[test]
    fn the_router_reads_what_each_wire_states() {
        use crate::ai::provider::Wire;
        let row = |provider_type: &str, base_url: Option<&str>| ProviderChainEntry { position: 0, provider_type: provider_type.into(), endpoint_id: None, model_id: Some("m".into()), enabled: true, base_url: base_url.map(Into::into) };
        let endpoint = LocalEndpoint { id: "lm".into(), name: "Local".into(), url: "http://127.0.0.1:9".into(), backend_type: BackendType::Vllm, api_key: None, use_tls: false, connection_timeout_ms: 5000, keep_alive_minutes: 30, is_active: true, last_health_check: None, last_health_status: None };
        let official = crate::ai::openai_responses::ResponsesWire::new(KEY, Some("m"), None);
        let compatible = crate::ai::openai::OpenAiWire::new(KEY, crate::ai::openai::Target { base_url: "http://127.0.0.1:9/v1", model: Some("m") }).unwrap();
        let local = crate::ai::openai::OpenAiWire::local(crate::ai::local::LocalChat::plain(endpoint), "m");
        let claude = crate::ai::claude::ClaudeWire::new(KEY, "m");
        let gemini = crate::ai::gemini::GeminiWire::new(KEY, "m", None);
        let bedrock = crate::ai::bedrock::BedrockWire::new(crate::ai::bedrock::tests::fixture_creds("us-east-1"), "m");
        let stated = [
            (row("openai", None), official.resends_transient()),
            (row("openai", Some("http://127.0.0.1:9/v1")), compatible.resends_transient()),
            (row("local", None), local.resends_transient()),
            (row("claude", None), claude.resends_transient()),
            (row("gemini", None), gemini.resends_transient()),
            (row("bedrock", None), bedrock.resends_transient()),
        ];
        for (row, resends) in stated {
            assert_eq!(crate::ai::resends_inside(&row), resends, "{} {:?}", row.provider_type, row.base_url);
        }
        assert!(official.resends_transient() && compatible.resends_transient(), "OpenAI and the compatible services resend a 429 or 5xx themselves");
    }

    /// The AWS SDK makes three attempts itself (its standard retry), and
    /// the router sends the request once more: six, as before P07.
    #[test]
    fn bedrock() {
        check(W::Bedrock, 6, 6);
    }

    #[test]
    fn local() {
        check(W::Local, 2, 2);
    }

    /// A reply that breaks off part-way, after some text, as each service
    /// streams it.
    fn cut_off(wire: W) -> Reply {
        match wire {
            W::OpenAi => Reply::responses_sse(&[openai_wire::delta(0, "Hello")]),
            W::Compatible | W::Local => Reply::openai_sse(&[json!({"choices": [{"delta": {"content": "Hello"}}]})]),
            W::Claude => Reply::named_sse(&[
                ("message_start", json!({"type": "message_start", "message": {"id": "msg_1", "role": "assistant", "content": [], "usage": {"input_tokens": 10, "output_tokens": 1}}})),
                ("content_block_start", json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})),
                ("content_block_delta", json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Hello"}})),
            ]),
            W::Gemini => Reply::sse(&[json!({"candidates": [{"content": {"role": "model", "parts": [{"text": "Hello"}]}}]})]),
            W::Bedrock => Reply::raw(
                200,
                crate::ai::bedrock::tests::EVENT_STREAM,
                crate::ai::bedrock::tests::converse_stream(&[("messageStart", json!({"role": "assistant"})), ("contentBlockDelta", json!({"contentBlockIndex": 0, "delta": {"text": "Hello"}}))]),
            ),
        }
        .cut_short()
    }

    /// A reply that breaks off part-way is sent once, on every wire: a
    /// broken stream is not a temporary failure, so the router does not
    /// send it again. (On main the AWS SDK sent a broken Converse reply
    /// again itself; a stream it cannot.)
    #[test]
    fn a_reply_cut_off_part_way_is_sent_once() {
        for wire in [W::OpenAi, W::Compatible, W::Claude, W::Gemini, W::Bedrock, W::Local] {
            bedrock_wire::with_credentials(|db| async move {
                assert_eq!(chat_requests_to(wire, &db, cut_off).await, 1, "{wire:?}");
            });
        }
    }

    /// A reply whose one call is cut off, after `said`: its arguments broken
    /// off part-way, or (`at_limit`) whole but stopped by the output limit.
    /// Gemini sends each call whole: cut off part-way, its call is a chunk
    /// that does not parse; at the limit, a whole call with `MAX_TOKENS`.
    fn cut_call(wire: W, said: &str, at_limit: bool) -> Reply {
        let arguments = if at_limit { r#"{"title": "Pay the invoice"}"# } else { r#"{"title": "Pay the inv"# };
        match wire {
            W::OpenAi => {
                let said = if said.is_empty() { Vec::new() } else { openai_wire::says(0, &[said]) };
                let usage = openai_wire::usage(10, 10, 0, 0);
                let last = if at_limit { openai_wire::incomplete("max_output_tokens", usage) } else { openai_wire::completed(usage) };
                openai_wire::responses(vec![said, openai_wire::call(1, "call_1", "create_task", arguments)], last)
            }
            W::Compatible | W::Local => {
                let mut events = vec![json!({"choices": [{"delta": {"role": "assistant"}}]})];
                if !said.is_empty() {
                    events.push(json!({"choices": [{"delta": {"content": said}}]}));
                }
                events.push(json!({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": "create_task", "arguments": arguments}}]}, "finish_reason": if at_limit { "length" } else { "tool_calls" }}]}));
                events.push(json!({"choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 10}}));
                Reply::openai_sse(&events)
            }
            W::Claude => {
                let mut events = vec![("message_start", json!({"type": "message_start", "message": {"id": "msg_1", "role": "assistant", "content": [], "usage": {"input_tokens": 10, "output_tokens": 1}}}))];
                if !said.is_empty() {
                    events.push(("content_block_start", json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})));
                    events.push(("content_block_delta", json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": said}})));
                    events.push(("content_block_stop", json!({"type": "content_block_stop", "index": 0})));
                }
                events.push(("content_block_start", json!({"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "call_1", "name": "create_task", "input": {}}})));
                events.push(("content_block_delta", json!({"type": "content_block_delta", "index": 1, "delta": {"type": "input_json_delta", "partial_json": arguments}})));
                events.push(("content_block_stop", json!({"type": "content_block_stop", "index": 1})));
                events.push(("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": if at_limit { "max_tokens" } else { "tool_use" }}, "usage": {"output_tokens": 10}})));
                events.push(("message_stop", json!({"type": "message_stop"})));
                Reply::named_sse(&events)
            }
            W::Bedrock => {
                let mut events = vec![("messageStart", json!({"role": "assistant"}))];
                if !said.is_empty() {
                    events.push(("contentBlockDelta", json!({"contentBlockIndex": 0, "delta": {"text": said}})));
                    events.push(("contentBlockStop", json!({"contentBlockIndex": 0})));
                }
                events.push(("contentBlockStart", json!({"contentBlockIndex": 1, "start": {"toolUse": {"toolUseId": "call_1", "name": "create_task"}}})));
                events.push(("contentBlockDelta", json!({"contentBlockIndex": 1, "delta": {"toolUse": {"input": arguments}}})));
                events.push(("contentBlockStop", json!({"contentBlockIndex": 1})));
                events.push(("messageStop", json!({"stopReason": if at_limit { "max_tokens" } else { "tool_use" }})));
                events.push(("metadata", json!({"usage": {"inputTokens": 10, "outputTokens": 10, "totalTokens": 20}})));
                Reply::raw(200, crate::ai::bedrock::tests::EVENT_STREAM, crate::ai::bedrock::tests::converse_stream(&events))
            }
            W::Gemini => {
                let mut body = String::new();
                if !said.is_empty() {
                    body.push_str(&format!("data: {}\n\n", json!({"candidates": [{"content": {"role": "model", "parts": [{"text": said}]}}]})));
                }
                if at_limit {
                    body.push_str(&format!("data: {}\n\n", json!({"candidates": [{"content": {"role": "model", "parts": [{"functionCall": {"name": "create_task", "args": {"title": "Pay the invoice"}}}]}}]})));
                } else {
                    body.push_str("data: {\"candidates\": [{\"content\": {\"role\": \"model\", \"parts\": [{\"functionCall\": {\"name\": \"create_task\", \"args\": {\"title\": \"Pay the inv\n\n");
                }
                body.push_str(&format!("data: {}\n\n", json!({"candidates": [{"content": {"role": "model", "parts": []}, "finishReason": "MAX_TOKENS"}], "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 10}})));
                Reply::raw(200, "text/event-stream", body.into_bytes())
            }
        }
    }

    fn cut_with_nothing_said(wire: W) -> Reply {
        cut_call(wire, "", false)
    }

    fn stopped_at_the_limit_with_nothing_said(wire: W) -> Reply {
        cut_call(wire, "", true)
    }

    fn cut_after_only_whitespace(wire: W) -> Reply {
        cut_call(wire, "\n", false)
    }

    /// A reply with nothing said and no call.
    fn nothing_said(wire: W) -> Reply {
        match wire {
            W::OpenAi => openai_wire::responses(vec![], openai_wire::completed(openai_wire::usage(10, 0, 0, 0))),
            W::Compatible | W::Local => Reply::openai_sse(&[
                json!({"choices": [{"delta": {"role": "assistant"}, "finish_reason": "stop"}]}),
                json!({"choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 0}}),
            ]),
            W::Claude => Reply::named_sse(&[
                ("message_start", json!({"type": "message_start", "message": {"id": "msg_1", "role": "assistant", "content": [], "usage": {"input_tokens": 10, "output_tokens": 1}}})),
                ("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 0}})),
                ("message_stop", json!({"type": "message_stop"})),
            ]),
            W::Gemini => Reply::sse(&[json!({"candidates": [{"content": {"role": "model", "parts": []}, "finishReason": "STOP"}], "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 0}})]),
            W::Bedrock => Reply::raw(
                200,
                crate::ai::bedrock::tests::EVENT_STREAM,
                crate::ai::bedrock::tests::converse_stream(&[
                    ("messageStart", json!({"role": "assistant"})),
                    ("messageStop", json!({"stopReason": "end_turn"})),
                    ("metadata", json!({"usage": {"inputTokens": 10, "outputTokens": 0, "totalTokens": 10}})),
                ]),
            ),
        }
    }

    /// A reply with only whitespace said and no call.
    fn only_whitespace(wire: W) -> Reply {
        match wire {
            W::OpenAi => openai_wire::responses(vec![openai_wire::says(0, &["\n"])], openai_wire::completed(openai_wire::usage(10, 1, 0, 0))),
            W::Compatible | W::Local => Reply::openai_sse(&[
                json!({"choices": [{"delta": {"role": "assistant"}}]}),
                json!({"choices": [{"delta": {"content": "\n"}, "finish_reason": "stop"}]}),
                json!({"choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 1}}),
            ]),
            W::Claude => Reply::named_sse(&[
                ("message_start", json!({"type": "message_start", "message": {"id": "msg_1", "role": "assistant", "content": [], "usage": {"input_tokens": 10, "output_tokens": 1}}})),
                ("content_block_start", json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})),
                ("content_block_delta", json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "\n"}})),
                ("content_block_stop", json!({"type": "content_block_stop", "index": 0})),
                ("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 1}})),
                ("message_stop", json!({"type": "message_stop"})),
            ]),
            W::Gemini => Reply::sse(&[json!({"candidates": [{"content": {"role": "model", "parts": [{"text": "\n"}]}, "finishReason": "STOP"}], "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 1}})]),
            W::Bedrock => Reply::raw(
                200,
                crate::ai::bedrock::tests::EVENT_STREAM,
                crate::ai::bedrock::tests::converse_stream(&[
                    ("messageStart", json!({"role": "assistant"})),
                    ("contentBlockDelta", json!({"contentBlockIndex": 0, "delta": {"text": "\n"}})),
                    ("contentBlockStop", json!({"contentBlockIndex": 0})),
                    ("messageStop", json!({"stopReason": "end_turn"})),
                    ("metadata", json!({"usage": {"inputTokens": 10, "outputTokens": 1, "totalTokens": 11}})),
                ]),
            ),
        }
    }

    /// A reply with no call and nothing said, or only whitespace, is an
    /// empty reply on every wire (P06's rule, kept from round 4's C5): no
    /// action ran, so it is sent once more to the same model, then ends on
    /// the card for an empty reply. On main it was an empty answer on every
    /// wire but Gemini, whose own error took this path already; only
    /// whitespace was the answer on all six.
    #[test]
    fn a_turn_that_ends_with_nothing_said_is_an_empty_reply() {
        let replies = [("no call, nothing said", nothing_said as fn(W) -> Reply), ("no call, only whitespace", only_whitespace)];
        for (form, reply) in replies {
            for wire in [W::OpenAi, W::Compatible, W::Claude, W::Gemini, W::Bedrock, W::Local] {
                bedrock_wire::with_credentials(|db| async move {
                    let (requests, card) = chat_turn_to(wire, &db, reply).await;
                    let name = card["model"]["label"].as_str().unwrap_or_default().to_string();
                    assert_eq!((requests, card["code"].clone()), (2, json!("empty_reply")), "{wire:?}, {form}: {card}");
                    assert_eq!(card["message"], format!("{name} returned no answer. Try again, or pick another model."), "{wire:?}, {form}");
                    assert_eq!(card["provider_reason"], Value::Null, "{wire:?}, {form}");
                    // Each billed attempt is stored; a turn on this Mac only
                    // when it succeeds.
                    let stored = if matches!(wire, W::Local) { 0 } else { 2 };
                    assert_eq!(rows(&db).len(), stored, "{wire:?}, {form}");
                });
            }
        }
    }

    /// A blank reply on the first round is an empty reply even when that
    /// round is also the last (max_tool_rounds 1): no tool round ran, so
    /// the fallback's "I looked in a few places" would be untrue. Sent once
    /// more, then the card, as on any first round.
    #[test]
    fn a_blank_first_round_that_is_also_the_last_is_an_empty_reply() {
        let replies = [("no call, nothing said", nothing_said as fn(W) -> Reply), ("no call, only whitespace", only_whitespace)];
        for (form, reply) in replies {
            for wire in [W::OpenAi, W::Compatible, W::Claude, W::Gemini, W::Bedrock, W::Local] {
                bedrock_wire::with_credentials(|db| async move {
                    let _one_round = crate::ai::registry::test_override::with(|r| r.providers.iter_mut().for_each(|p| p.limits.max_tool_rounds = Some(1)));
                    let (requests, answer) = chat_turn_through_run_chosen(wire, &db, reply).await;
                    let error = answer.expect_err(&format!("{wire:?}, {form}: the fallback is not the answer"));
                    let card = crate::ai::failure::parse(&error).unwrap_or_else(|| panic!("{wire:?}, {form}: not a card: {error}"));
                    assert_eq!((requests, card["code"].clone()), (2, json!("empty_reply")), "{wire:?}, {form}: {card}");
                });
            }
        }
    }

    /// A call cut off with nothing said before it (or only whitespace) is
    /// a refused round, not an empty reply: the sentence comes first, so
    /// the turn ends on it after one request, with no resend and no card,
    /// and nothing runs (R3-m2). At 90c5e90 these three forms were sent
    /// once more and ended on the empty-reply card. Gemini cannot send a
    /// call cut off part-way that parses: its broken chunk is skipped, so
    /// no call is seen, and those turns stay Gemini's own empty reply.
    #[test]
    fn a_cut_off_call_with_nothing_said_ends_with_the_sentence_after_one_request() {
        let replies = [
            ("cut off part-way", cut_with_nothing_said as fn(W) -> Reply),
            ("stopped at the output limit", stopped_at_the_limit_with_nothing_said),
            ("cut off after whitespace", cut_after_only_whitespace),
        ];
        for (form, reply) in replies {
            for wire in [W::OpenAi, W::Compatible, W::Claude, W::Gemini, W::Bedrock, W::Local] {
                bedrock_wire::with_credentials(|db| async move {
                    let (requests, answer) = chat_turn_through_run_chosen(wire, &db, reply).await;
                    if matches!(wire, W::Gemini) && form != "stopped at the output limit" {
                        let card = crate::ai::failure::parse(&answer.expect_err(form)).unwrap();
                        assert_eq!((requests, card["code"].clone()), (2, json!("empty_reply")), "{form}: {card}");
                    } else {
                        assert_eq!((requests, answer), (1, Ok(refusal_sentence(&db))), "{wire:?}, {form}");
                    }
                    let saved: i64 = db.conn.lock().unwrap().query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0)).unwrap();
                    assert_eq!(saved, 0, "{wire:?}, {form}");
                });
            }
        }
    }

    /// Claude's reply that runs its call and says it is done, with only
    /// whitespace said: the turn ends there with nothing said, an empty
    /// reply too. The call is a lookup, so no action ran and the turn is
    /// sent once more. Before round 4 it ended on the whitespace.
    fn whitespace_beside_a_lookup(_: W) -> Reply {
        Reply::named_sse(&[
            ("message_start", json!({"type": "message_start", "message": {"id": "msg_1", "role": "assistant", "content": [], "usage": {"input_tokens": 10, "output_tokens": 1}}})),
            ("content_block_start", json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})),
            ("content_block_delta", json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "\n"}})),
            ("content_block_stop", json!({"type": "content_block_stop", "index": 0})),
            ("content_block_start", json!({"type": "content_block_start", "index": 1, "content_block": {"type": "tool_use", "id": "call_1", "name": "list_tasks", "input": {}}})),
            ("content_block_stop", json!({"type": "content_block_stop", "index": 1})),
            ("message_delta", json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 10}})),
            ("message_stop", json!({"type": "message_stop"})),
        ])
    }

    #[test]
    fn a_claude_turn_done_after_its_call_with_nothing_said_is_an_empty_reply() {
        bedrock_wire::with_credentials(|db| async move {
            let (requests, card) = chat_turn_to(W::Claude, &db, whitespace_beside_a_lookup).await;
            assert_eq!((requests, card["code"].clone(), card["actions_ran"].clone()), (2, json!("empty_reply"), json!(0)), "{card}");
            // Each attempt is billed, so each is stored with its figures.
            let model = crate::ai::models::claude_default();
            let attempt = || priced_row("claude", "tools", &model, &[(10, 10, 0, 0)]);
            assert_eq!(rows(&db), vec![attempt(), attempt()]);
        });
    }
}

// ---------------------------------------------------------------------------
// The shared loop (provider::chat) on a wire written for the test.
// ---------------------------------------------------------------------------

mod shared_loop {
    use super::*;
    use crate::ai::provider::{Call, ChatRequest, Event, Events, Metering, Outcome, Round, RoundError, Usage, Wire};

    /// A wire whose first reply calls `remember`, and whose results cannot
    /// be added to the next request (as a Converse builder that fails).
    struct ResultsFail;

    #[async_trait::async_trait]
    impl Wire for ResultsFail {
        type Conversation = ();

        fn max_rounds(&self) -> usize {
            3
        }

        fn metering(&self) -> Metering {
            Metering::Turn { provider: "openai".into(), model: crate::ai::models::openai_default() }
        }

        async fn start(&self, _request: ChatRequest) -> Result<(), String> {
            Ok(())
        }

        async fn round(&self, _conversation: &mut (), _final_round: bool, events: &mut Events<'_>) -> Result<(), RoundError> {
            events.send(Event::ToolCall(Call { id: "call_1".into(), name: "remember".into(), arguments: REMEMBER_ARGS.into() }));
            events.send(Event::Usage(Usage { input: 100, output: 10, cache_read: 0, cache_write: 0 }));
            events.send(Event::Done { stop: Some("tool_calls".into()) });
            Ok(())
        }

        fn stopped_at_limit(&self, _round: &Round) -> bool {
            false
        }

        fn add_results(&self, _conversation: &mut (), _round: Round, _results: Vec<(Call, Outcome)>, _next_is_final: bool) -> Result<(), String> {
            Err("The results could not be added.".into())
        }

        async fn complete(&self, _request: &crate::ai::complete::Request<'_>, _language: crate::ai::bedrock::UiLanguage) -> Result<crate::ai::complete::Completion, String> {
            Err("not used".into())
        }
    }

    /// Results that cannot be added end the turn as a failed request does:
    /// what the turn was billed is stored, and the call that ran is in the
    /// ledger, so the router does not send the request again.
    #[tokio::test]
    async fn results_that_cannot_be_added_fail_the_turn_as_a_request_does() {
        let db = crate::db::test_database();
        let window = Window::default();
        let ledger = SideEffectLedger::new();
        let auth = Arc::new(crate::auth::google::GoogleAuth::new_empty());
        let request = ChatRequest { system: crate::ai::provider::SystemPrompt::for_request(&db), messages: vec![("user".into(), "Remember Kenny is my accountant".into())], tools: tools::get_tool_definitions(), deeper: None };
        let turn = crate::ai::provider::Turn { db: &db, google_auth: &auth, window: &window, voice: None, workload: Workload::Tools, ledger: &ledger };
        let reply = crate::tool_approval::TEST_ANSWER.scope(true, cost::with_feature(cost::Feature::Chat, crate::ai::provider::chat(&ResultsFail, request, turn))).await;
        assert_eq!(reply, Err("The results could not be added.".to_string()));
        assert_eq!(ledger.count(), 1);
        assert_eq!(memories(&db), vec!["Kenny is my accountant"]);
        let model = crate::ai::models::openai_default();
        assert_eq!(rows(&db), vec![priced_row("openai", "tools", &model, &[(100, 10, 0, 0)])]);
    }
}
