//! One interface for every AI provider's wire format (P07).
//!
//! A [`Wire`] knows one provider's request and reply format: it builds the
//! request from a normalised [`ChatRequest`], sends it, and reports what the
//! reply carried as [`Event`]s (text, thinking, tool calls, usage, done). An
//! error ends the round with its message.
//!
//! Everything else is here, once for every provider: the tool loop with its
//! rounds and its last round, the duplicate-call check, the status lines and
//! the voice, the approval path (`tools::execute_tool`, unchanged), the
//! side-effect ledger the router's "never resend after an action ran" rule
//! reads, and the usage rows. One wire serves several services: OpenAI's own
//! API, every OpenAI-compatible service and the servers on this Mac all speak
//! the OpenAI format.

use super::{tools, SideEffectLedger, Workload};
use crate::chat_session::ScopedEmitter;
use crate::voice::tts::TtsCommand;
use serde_json::{json, Value};
use std::collections::HashSet;

/// What a chat turn asks of a wire, whichever provider answers it.
pub(crate) struct ChatRequest {
    pub system: SystemPrompt,
    /// The stored conversation, oldest first, as `(role, text)`. Each wire
    /// drops the rows its provider refuses (empty text) and merges what it
    /// must.
    pub messages: Vec<(String, String)>,
    pub tools: Vec<tools::Tool>,
    /// "Think harder" (P06), as far as the model takes it.
    pub deeper: Option<super::capability::Deeper>,
}

/// The system prompt in its two parts: the cacheable rules, the same for
/// every request, and the part written for this request (the time, the
/// user's name, what JARVIS remembers).
pub(crate) struct SystemPrompt {
    pub cacheable: String,
    pub dynamic: String,
}

impl SystemPrompt {
    pub(crate) fn for_request(db: &crate::db::Database) -> Self {
        let user_name = crate::util::display_name(db);
        let language = tools::read_language_pref(db);
        SystemPrompt { cacheable: tools::build_cacheable_system_prompt(), dynamic: tools::build_dynamic_suffix(&user_name, chrono::Local::now(), &language, db) }
    }

    /// Both parts as one text, as `tools::build_system_prompt` writes it.
    pub(crate) fn joined(&self) -> String {
        format!("{}\n\n{}", self.cacheable, self.dynamic)
    }
}

/// One tool call the model asked for: arguments as JSON text.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Call {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

/// One request's usage. `input` counts every input token, cached ones
/// included, as the usage table does for every provider.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Usage {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
}

/// What a wire reports while one request streams.
pub(crate) enum Event {
    /// A piece of the answer, shown and spoken as it arrives.
    Text(String),
    /// A piece of the model's thinking (Claude, on Think harder turns).
    Thinking(String),
    /// The model began a tool call. `key` tells the calls of one round
    /// apart for the announcement: the call's position (OpenAI, Claude), or
    /// its name (Gemini announces each tool once).
    ToolStarted { key: String, name: String },
    /// A complete call.
    ToolCall(Call),
    /// The request's usage, once, at the end of the request or just before
    /// an error ends it. A wire that reports nothing for a request without
    /// figures (Bedrock) stores nothing for it.
    Usage(Usage),
    /// The request's usage as the service billed it itself (JARVIS AI):
    /// the model that ran, its tokens and the cost in micro-US$, all the
    /// server's figures. Sent in place of `Usage`, once, when the server
    /// reports them; a request that reports none stores nothing.
    Billed { model: String, usage: Usage, micro: i64 },
    /// The request finished; why, in the provider's words.
    Done { stop: Option<String> },
}

/// Why a round ended early.
pub(crate) struct RoundError {
    pub message: String,
    /// The stream broke after the reply began: the chat window is told the
    /// turn went idle.
    pub idle: bool,
}

impl RoundError {
    /// The request was refused or never reached the provider.
    pub(crate) fn refused(message: impl Into<String>) -> Self {
        RoundError { message: message.into(), idle: false }
    }

    /// The reply broke off part-way.
    pub(crate) fn broken(message: impl Into<String>) -> Self {
        RoundError { message: message.into(), idle: true }
    }
}

impl From<String> for RoundError {
    fn from(message: String) -> Self {
        RoundError::refused(message)
    }
}

/// How a wire's usage is stored (the one usage path).
pub(crate) enum Metering {
    /// One row per turn, each request priced on its own; on failure, what
    /// earlier requests were billed (OpenAI, compatible services, Claude,
    /// Gemini).
    Turn { provider: String, model: String },
    /// One row per turn, only when the turn succeeds (a model on this Mac:
    /// free, but each turn counts).
    AnsweredTurn { provider: String, model: String },
    /// One row per request, as soon as it is answered, against the model id
    /// it was sent with (Bedrock, the founder's P02 rule).
    Request { provider: String, model: String },
    /// One row per request the service billed itself ([`Event::Billed`]):
    /// stored with the model and the cost the server reported, never priced
    /// here (JARVIS AI). `model` names the service in an error; the row
    /// carries the model that ran.
    Billed { provider: String, model: String },
}

/// The outcome of one call the model asked for.
pub(crate) enum Outcome {
    /// It ran; what the tool returned.
    Ran(String),
    /// The same tool with the same arguments ran earlier in this round.
    Duplicate,
}

/// What the model sent back for the duplicate call of a round.
pub(crate) const SKIPPED: &str = "Skipped: already executed this tool with these arguments in this batch.";

/// What one request's reply carried, once it is complete.
pub(crate) struct Round {
    /// The answer's pieces, as they streamed.
    pub texts: Vec<String>,
    pub calls: Vec<Call>,
    pub stop: Option<String>,
}

impl Round {
    pub(crate) fn text(&self) -> String {
        self.texts.join("")
    }
}

/// One provider's request and reply format.
#[async_trait::async_trait]
pub(crate) trait Wire: Send + Sync {
    /// One turn's requests so far, in the provider's own format.
    type Conversation: Send;

    /// Tool rounds before the last one, whose answer is final (registry).
    fn max_rounds(&self) -> usize;

    fn metering(&self) -> Metering;

    /// The turn's first request, not yet sent.
    async fn start(&self, request: ChatRequest) -> Result<Self::Conversation, String>;

    /// Send the next request and report its reply.
    async fn round(&self, conversation: &mut Self::Conversation, final_round: bool, events: &mut Events<'_>) -> Result<(), RoundError>;

    /// Whether the wire itself sends a chat request once more after a rate
    /// limit or a server error (429, 5xx). The router then does not send it
    /// again ([`super::resends_inside`]). A completion is sent once by every
    /// wire, and once more by the router.
    fn resends_transient(&self) -> bool {
        false
    }

    /// Whether the round's calls run, before the last round: the loop runs
    /// none on the last round, nor in a round whose calls it refused (cut
    /// off, or stopped by the output limit), whatever the wire says.
    fn runs_calls(&self, _conversation: &Self::Conversation, round: &Round) -> bool {
        !round.calls.is_empty()
    }

    /// Whether the round's reply was stopped by the output limit, in the
    /// provider's own words. Its calls do not run, on every wire.
    fn stopped_at_limit(&self, round: &Round) -> bool;

    /// Add the round's reply and the outcome of each of its calls, for the
    /// next request. `next_is_final` is true when the next request is the
    /// last one allowed. Most wires replay the native copy of the reply
    /// they kept in the conversation; `round` serves a reply with no native
    /// form (the OpenAI wire's described-tools mode sends its text back).
    fn add_results(&self, conversation: &mut Self::Conversation, round: Round, results: Vec<(Call, Outcome)>, next_is_final: bool) -> Result<(), String>;

    /// Whether the turn ends with the round's text right after its calls ran
    /// (Claude, when the reply also said it was done).
    fn answers_after_tools(&self, _round: &Round) -> bool {
        false
    }

    /// The turn's answer from its last round. `final_round` here means the
    /// turn ran out of rounds after a tool round, when a blank reply gets
    /// the fallback; the loop passes false for a first round, even when it
    /// is also the last.
    fn reply(&self, conversation: &Self::Conversation, round: Round, final_round: bool, language: &str) -> Result<String, String> {
        let _ = conversation;
        let text = round.text();
        if final_round && text.trim().is_empty() {
            return Ok(tools::tool_limit_fallback(language).into());
        }
        Ok(text)
    }

    /// Whether the chat window shows this wire's thinking (and is told when
    /// it ends).
    fn shows_thinking(&self) -> bool {
        false
    }

    /// What this provider accepts in a tool's parameters.
    fn schema_rules(&self) -> &'static SchemaRules {
        &SchemaRules::JSON_SCHEMA
    }

    /// One plain request for a feature that is not a chat turn (mail
    /// analysis, mail sorting, the one-word check): no tools, not streamed,
    /// with this provider's body as it was before the interface. With
    /// `request.json` the reply is asked to be one JSON object, by the
    /// provider's own switch where it has one; the prompt says so too.
    /// `language` is that of the errors a user can see.
    async fn complete(&self, request: &super::complete::Request<'_>, language: super::bedrock::UiLanguage) -> Result<super::complete::Completion, String>;
}

/// What one provider accepts in a tool's parameters: P02's Gemini
/// sanitizer, made a rule of each wire. The tools are written in JSON
/// Schema, which OpenAI, Anthropic and Bedrock take as written. Gemini takes
/// an OpenAPI subset: only its fields, and no object without listed
/// properties, so such a field is asked for as JSON text and turned back
/// into the object before the tool runs.
pub(crate) struct SchemaRules {
    /// The schema fields the provider takes; None takes every field.
    pub fields: Option<&'static [&'static str]>,
    /// Added to the description of a field asked for as JSON text; None
    /// declares an open object as it is.
    pub json_text_note: Option<&'static str>,
}

impl SchemaRules {
    /// JSON Schema, as the tools are written.
    pub(crate) const JSON_SCHEMA: SchemaRules = SchemaRules { fields: None, json_text_note: None };

    /// A tool's parameters as the provider accepts them. The top level is
    /// left an object: system_info and list_memories take no arguments and
    /// have shipped with empty properties.
    pub(crate) fn sanitize(&self, schema: &Value) -> Value {
        if self.fields.is_none() && self.json_text_note.is_none() {
            return schema.clone();
        }
        self.sanitize_node(schema, true)
    }

    fn sanitize_node(&self, schema: &Value, top_level: bool) -> Value {
        let Some(fields) = schema.as_object() else { return schema.clone() };
        if let Some(note) = self.json_text_note {
            if !top_level && is_open_object(fields) {
                let description = fields.get("description").and_then(Value::as_str).unwrap_or_default();
                return json!({"type": "string", "description": format!("{description} {note}").trim()});
            }
        }
        let mut out = serde_json::Map::new();
        for (key, value) in fields.iter().filter(|(key, _)| self.fields.is_none_or(|kept| kept.contains(&key.as_str()))) {
            let value = match key.as_str() {
                "properties" => Value::Object(value.as_object().map(|p| p.iter().map(|(name, field)| (name.clone(), self.sanitize_node(field, false))).collect()).unwrap_or_default()),
                "items" => self.sanitize_node(value, false),
                "anyOf" => Value::Array(value.as_array().map(|options| options.iter().map(|option| self.sanitize_node(option, false)).collect()).unwrap_or_default()),
                _ => value.clone(),
            };
            out.insert(key.clone(), value);
        }
        // A required name that is not a property is another 400.
        if let Some(Value::Array(required)) = out.get("required") {
            let listed = out.get("properties").and_then(Value::as_object);
            let kept: Vec<Value> = required.iter().filter(|name| name.as_str().is_some_and(|n| listed.is_some_and(|p| p.contains_key(n)))).cloned().collect();
            out.insert("required".into(), Value::Array(kept));
        }
        Value::Object(out)
    }

    /// Undo [`SchemaRules::sanitize`] on a call's arguments: a field asked
    /// for as JSON text goes back to the object the tool expects. A field
    /// sent as an object anyway, or text that is not a JSON object, is left
    /// as it is.
    pub(crate) fn restore(&self, schema: &Value, value: &mut Value) {
        if self.json_text_note.is_some() {
            restore_json_text(schema, value);
        }
    }

    /// A call's arguments as the tool takes them. Unchanged, byte for byte,
    /// under rules that ask for no JSON text.
    fn arguments(&self, tools: &[tools::Tool], call: Call) -> Call {
        if self.json_text_note.is_none() {
            return call;
        }
        let Some(tool) = tools.iter().find(|t| t.name == call.name) else { return call };
        let Ok(mut args) = serde_json::from_str::<Value>(&call.arguments) else { return call };
        self.restore(&tool.parameters, &mut args);
        Call { arguments: serde_json::to_string(&args).unwrap_or_default(), ..call }
    }
}

/// An object with no listed properties: JSON Schema's "any object".
fn is_open_object(schema: &serde_json::Map<String, Value>) -> bool {
    schema.get("type").and_then(Value::as_str) == Some("object") && schema.get("properties").and_then(Value::as_object).is_none_or(|p| p.is_empty())
}

fn restore_json_text(schema: &Value, value: &mut Value) {
    let Some(fields) = schema.as_object() else { return };
    if is_open_object(fields) {
        if let Some(Ok(parsed @ Value::Object(_))) = value.as_str().map(serde_json::from_str::<Value>) {
            *value = parsed;
        }
        return;
    }
    match value {
        Value::Object(args) => {
            if let Some(properties) = fields.get("properties").and_then(Value::as_object) {
                for (name, arg) in args.iter_mut() {
                    if let Some(field) = properties.get(name) {
                        restore_json_text(field, arg);
                    }
                }
            }
        }
        Value::Array(items) => {
            if let Some(item) = fields.get("items") {
                items.iter_mut().for_each(|value| restore_json_text(item, value));
            }
        }
        _ => {}
    }
}

/// The chat window, behind one object-safe call.
pub(crate) trait Window {
    fn send(&self, event: &str, payload: Value);
}

impl<T: ScopedEmitter> Window for T {
    fn send(&self, event: &str, payload: Value) {
        let _ = self.emit(event, payload);
    }
}

/// Where a round's events go: shown and spoken as they arrive, and kept for
/// the loop once the request is complete.
pub(crate) struct Events<'a> {
    window: &'a (dyn Window + Sync),
    speech: &'a mut Speech,
    responding: bool,
    announced: HashSet<String>,
    texts: Vec<String>,
    calls: Vec<Call>,
    usage: Option<Usage>,
    billed: Option<(String, Usage, i64)>,
    stop: Option<String>,
}

impl<'a> Events<'a> {
    fn new(window: &'a (dyn Window + Sync), speech: &'a mut Speech) -> Self {
        Events { window, speech, responding: false, announced: HashSet::new(), texts: Vec::new(), calls: Vec::new(), usage: None, billed: None, stop: None }
    }

    pub(crate) fn send(&mut self, event: Event) {
        match event {
            Event::Text(text) => {
                if !self.responding {
                    self.responding = true;
                    self.window.send("chat-status", json!({"status": "Composing response...", "phase": "responding"}));
                }
                self.window.send("chat-token", json!({"token": text, "done": false}));
                self.speech.say(&text);
                self.texts.push(text);
            }
            Event::Thinking(text) => self.window.send("chat-thinking", json!({"text": text, "done": false})),
            Event::ToolStarted { key, name } => {
                self.window.send("chat-status", json!({"status": format!("Planning: {}", tools::tool_status_label(&name)), "phase": "planning"}));
                if self.announced.insert(key) {
                    self.window.send("chat-tool-call", json!({"tool_name": name}));
                }
            }
            Event::ToolCall(call) => self.calls.push(call),
            Event::Usage(usage) => self.usage = Some(usage),
            Event::Billed { model, usage, micro } => self.billed = Some((model, usage, micro)),
            Event::Done { stop } => self.stop = stop,
        }
    }

    fn finish(self) -> (Round, Metered) {
        (Round { texts: self.texts, calls: self.calls, stop: self.stop }, Metered { usage: self.usage, billed: self.billed })
    }
}

/// A turn's words on their way to the voice. The speech queue has room for
/// 200 commands (`StreamingTts::new`) and the voice takes them a sentence at
/// a time, far slower than a reply streams. Each piece of text was one
/// command, and a piece that found the queue full was dropped: a long reply
/// was read aloud with parts missing, and one that came all at once only as
/// far as the queue held. A piece the queue has no room for now waits here
/// and goes with the next one, as one command.
struct Speech {
    voice: Option<tokio::sync::mpsc::Sender<TtsCommand>>,
    waiting: String,
    /// A place in the queue, taken while it has room and kept for the turn:
    /// what is still waiting when the turn ends goes there.
    place: Option<tokio::sync::mpsc::OwnedPermit<TtsCommand>>,
}

impl Speech {
    fn new(voice: Option<&tokio::sync::mpsc::Sender<TtsCommand>>) -> Self {
        Speech { voice: voice.cloned(), waiting: String::new(), place: None }
    }

    /// A piece of the answer, spoken after all that came before it.
    fn say(&mut self, text: &str) {
        if self.voice.is_some() {
            self.waiting.push_str(text);
            self.send_waiting();
        }
    }

    /// A tool's line, spoken as soon as the voice reaches it. It is left out
    /// while text is still waiting here: the voice is far behind then, and
    /// the line would be spoken ahead of the words that led to it.
    fn narrate(&mut self, line: String) {
        if self.send_waiting() {
            if let Some(voice) = &self.voice {
                let _ = voice.try_send(TtsCommand::Narrate(line));
            }
        }
    }

    /// Hand the waiting text to the queue when it has room besides the place
    /// kept for the end of the turn. Returns whether nothing waits any more.
    fn send_waiting(&mut self) -> bool {
        let Some(voice) = &self.voice else { return true };
        if self.waiting.is_empty() {
            return true;
        }
        if self.place.is_none() {
            self.place = voice.clone().try_reserve_owned().ok();
        }
        if self.place.is_some() {
            if let Err(tokio::sync::mpsc::error::TrySendError::Full(TtsCommand::TextChunk(text))) = voice.try_send(TtsCommand::TextChunk(std::mem::take(&mut self.waiting))) {
                self.waiting = text;
            }
        }
        self.waiting.is_empty()
    }
}

impl Drop for Speech {
    /// The turn is over: what is still waiting takes the place kept for it.
    fn drop(&mut self) {
        if let (false, Some(place)) = (self.send_waiting(), self.place.take()) {
            place.send(TtsCommand::TextChunk(std::mem::take(&mut self.waiting)));
        }
    }
}

/// What one request reported of its usage: the figures to price here, or
/// what the service billed itself (model, usage, micro-US$).
struct Metered {
    usage: Option<Usage>,
    billed: Option<(String, Usage, i64)>,
}

/// What a chat turn runs with, besides the request.
pub(crate) struct Turn<'a> {
    pub db: &'a crate::db::Database,
    pub google_auth: &'a std::sync::Arc<crate::auth::google::GoogleAuth>,
    pub window: &'a (dyn Window + Sync),
    pub voice: Option<tokio::sync::mpsc::Sender<TtsCommand>>,
    pub workload: Workload,
    pub ledger: &'a SideEffectLedger,
}

/// The usage of the turn in progress, stored as the wire's metering says.
struct Meter {
    metering: Metering,
    turn: Option<super::cost::TurnUsage>,
    started_at: std::time::Instant,
}

impl Meter {
    fn new(metering: Metering) -> Self {
        let turn = match &metering {
            Metering::Turn { provider, model } | Metering::AnsweredTurn { provider, model } => Some(super::cost::TurnUsage::new(provider, model)),
            Metering::Request { .. } | Metering::Billed { .. } => None,
        };
        Meter { metering, turn, started_at: std::time::Instant::now() }
    }

    fn elapsed(&self) -> i64 {
        self.started_at.elapsed().as_millis() as i64
    }

    /// One request answered. A per-request wire stores it now, as a tool
    /// request when its calls will run (`tools::execute_tool` marks the turn
    /// only once a tool runs, after this row).
    fn request(&mut self, db: &crate::db::Database, workload: Workload, metered: Metered, calls: usize, final_round: bool, latency_ms: i64) {
        let Metered { usage, billed } = metered;
        if let Some(turn) = self.turn.as_mut() {
            let usage = usage.unwrap_or_default();
            turn.add_request(usage.input, usage.output, usage.cache_read, usage.cache_write);
            return;
        }
        match &self.metering {
            Metering::Request { provider, model } => {
                note_tools_to_run(calls, final_round);
                match usage {
                    Some(usage) => record_request(db, provider, workload, model, usage, latency_ms),
                    None => log::warn!("{provider} reply carried no usage figures; no usage row stored"),
                }
            }
            Metering::Billed { provider, .. } => {
                note_tools_to_run(calls, final_round);
                match billed {
                    Some(billed) => record_billed(db, provider, workload, billed, latency_ms),
                    None => log::warn!("{provider} reply carried no usage figures; no usage row stored"),
                }
            }
            _ => {}
        }
    }

    /// A request failed part-way: its usage so far, then what the turn was
    /// billed. A turn on this Mac is stored only when it succeeds. A request
    /// stored on its own is stored when its reply carried usage (AWS bills a
    /// reply that holds no message); a refused one carries none.
    fn failed(&mut self, db: &crate::db::Database, workload: Workload, metered: Option<Metered>, latency_ms: i64) {
        let Metered { usage, billed } = metered.unwrap_or(Metered { usage: None, billed: None });
        let turn_latency = self.elapsed();
        match (&self.metering, self.turn.take()) {
            (Metering::Turn { .. }, Some(mut turn)) => {
                if let Some(usage) = usage {
                    turn.add_request(usage.input, usage.output, usage.cache_read, usage.cache_write);
                }
                turn.record_if_billed(db, workload, turn_latency);
            }
            (Metering::Request { provider, model }, _) => {
                if let Some(usage) = usage {
                    record_request(db, provider, workload, model, usage, latency_ms);
                }
            }
            (Metering::Billed { provider, .. }, _) => {
                if let Some(billed) = billed {
                    record_billed(db, provider, workload, billed, latency_ms);
                }
            }
            _ => {}
        }
    }

    /// The turn answered; `answered` when its last reply streamed text.
    fn succeeded(mut self, db: &crate::db::Database, workload: Workload, answered: bool) {
        let latency = self.elapsed();
        if let Some(turn) = self.turn.take() {
            if let Metering::Turn { provider, model } = &self.metering {
                if answered && turn.is_empty() {
                    log::warn!("[{provider}] no usage figures received for a non-empty response; recording zero tokens (model={model})");
                }
            }
            turn.record(db, workload, latency);
        }
    }
}

/// A request stored on its own is stored as a tool request when the calls
/// it asks for will run: `tools::execute_tool` marks the turn only once a
/// tool runs, after this request's row. The last round runs no tools, and
/// some requests turn tools off.
pub(crate) fn note_tools_to_run(calls: usize, final_round: bool) {
    let disabled = crate::chat_session::TOOL_EXECUTION_DISABLED.try_with(|v| *v).unwrap_or(false);
    if calls > 0 && !final_round && !disabled {
        super::cost::note_tool_call();
    }
}

/// One request's row, under the feature of the request that started the
/// turn.
pub(crate) fn record_request(db: &crate::db::Database, provider: &str, workload: Workload, model: &str, usage: Usage, latency_ms: i64) {
    super::cost::record_inference(db, provider, super::cost::current_feature(), workload, model, usage.input, usage.output, usage.cache_read, usage.cache_write, latency_ms);
}

/// One request's row as the service billed it, under the feature of the
/// request that started the turn.
fn record_billed(db: &crate::db::Database, provider: &str, workload: Workload, (model, usage, micro): (String, Usage, i64), latency_ms: i64) {
    super::cost::record_billed(db, provider, super::cost::current_feature(), workload, &model, usage.input, usage.output, micro, latency_ms);
}

/// One chat turn on `wire`: rounds of requests and tool calls until the
/// model answers or the last round is reached.
pub(crate) async fn chat<W: Wire>(wire: &W, request: ChatRequest, turn: Turn<'_>) -> Result<String, String> {
    let mut meter = Meter::new(wire.metering());
    let mut speech = Speech::new(turn.voice.as_ref());
    let tools = request.tools.clone();
    let mut conversation = wire.start(request).await?;
    let max_rounds = wire.max_rounds();
    for number in 0..max_rounds {
        let final_round = number + 1 == max_rounds;
        let (round, runs, refused) = one_request(wire, &mut conversation, &tools, final_round, &turn, &mut meter, &mut speech).await?;
        if runs {
            let results = tools::UNANSWERED_IN_ROUND.scope(std::cell::Cell::new(false), run_calls(&round.calls, &turn, &mut speech)).await;
            let answers = wire.answers_after_tools(&round);
            let text = round.text();
            let stop = round.stop.clone();
            // The results not added is a failed request: what the turn was
            // billed is stored, and the router sees the calls that ran.
            if let Err(error) = wire.add_results(&mut conversation, round, results, number + 2 == max_rounds) {
                meter.failed(turn.db, turn.workload, None, 0);
                return Err(error);
            }
            if answers {
                finish(wire, &turn);
                if text.trim().is_empty() {
                    meter.failed(turn.db, turn.workload, None, 0);
                    return Err(nothing_said(wire, stop.as_deref()));
                }
                meter.succeeded(turn.db, turn.workload, !text.is_empty());
                return Ok(text);
            }
            turn.window.send("chat-status", json!({"status": "Reviewing tool results...", "phase": "thinking"}));
            continue;
        }
        // Whitespace is not an answer, and logs no missing usage (main logged
        // it for a non-empty response only).
        let streamed = !round.text().trim().is_empty();
        let stop = round.stop.clone();
        // The fallback ("I looked in a few places...") is for a turn that ran
        // out of rounds after a tool round. A blank first round is an empty
        // reply even when it is also the last.
        let ran_out = final_round && number > 0;
        let reply = match wire.reply(&conversation, round, ran_out, &tools::read_language_pref(turn.db)) {
            // A round whose calls were refused ends with what the model said
            // and the sentence that nothing was done (R3-m2): shown and
            // spoken once, and part of the answer saved. It comes before the
            // empty-reply rule, so it is never blank.
            Ok(said) if refused => {
                let sentence = refused_sentence(super::bedrock::UiLanguage::read(turn.db));
                let (piece, answer) = if said.trim().is_empty() { (sentence.clone(), sentence) } else { (format!("\n\n{sentence}"), format!("{said}\n\n{sentence}")) };
                Events::new(turn.window, &mut speech).send(Event::Text(piece));
                Ok(answer)
            }
            // Otherwise nothing said is an empty reply on every wire (C5).
            Ok(text) if text.trim().is_empty() => {
                finish(wire, &turn);
                meter.failed(turn.db, turn.workload, None, 0);
                return Err(nothing_said(wire, stop.as_deref()));
            }
            reply => {
                // An answer that did not stream (the fallback on an empty
                // last round) is shown and spoken in one piece.
                if let Ok(text) = &reply {
                    if !streamed {
                        Events::new(turn.window, &mut speech).send(Event::Text(text.clone()));
                    }
                }
                reply
            }
        };
        finish(wire, &turn);
        meter.succeeded(turn.db, turn.workload, streamed);
        return reply;
    }
    // Only when the registry allows no round at all.
    finish(wire, &turn);
    meter.succeeded(turn.db, turn.workload, false);
    Ok(tools::tool_limit_fallback(&tools::read_language_pref(turn.db)).into())
}

/// The end of a turn whose last request's calls were refused: in the UI
/// language, the lead's wording (R3-m2).
pub(crate) fn refused_sentence(language: super::bedrock::UiLanguage) -> String {
    language.pick(
        "The model's request for an action was cut off or incomplete, so that action was not carried out. Please ask again, or ask for less at once.",
        "模型提出的操作要求被截斷或不完整，所以沒有執行該項操作。請再試一次，或把要求分開提出。",
    )
}

/// A turn that ended with nothing said, or only whitespace: an empty reply,
/// which the router sends once more to the same model when no action ran,
/// then shows on the card (`failure::code_of`, P06). Gemini's wire returns
/// its own for a reply with neither text nor a call. Its usage is stored as
/// a failed turn's: what was billed, and nothing for a model on this Mac.
fn nothing_said<W: Wire>(wire: &W, stop: Option<&str>) -> String {
    let (Metering::Turn { provider, model } | Metering::AnsweredTurn { provider, model } | Metering::Request { provider, model } | Metering::Billed { provider, model }) = wire.metering();
    format!("{provider} ({model}) returned no text (stop={})", stop.unwrap_or("none"))
}

/// One request of a turn: its events shown as they come, its calls'
/// arguments as the tools take them, and its usage stored as the wire's
/// metering says. Returns the round, whether its calls run, and whether
/// they were refused: a call cut off part-way, or a reply stopped by the
/// output limit, before the last round. A refused round runs none of its
/// calls, so no action is noted for it.
async fn one_request<W: Wire>(wire: &W, conversation: &mut W::Conversation, tools: &[tools::Tool], final_round: bool, turn: &Turn<'_>, meter: &mut Meter, speech: &mut Speech) -> Result<(Round, bool, bool), String> {
    let sent_at = std::time::Instant::now();
    let mut events = Events::new(turn.window, speech);
    let result = wire.round(conversation, final_round, &mut events).await;
    let (mut round, metered) = events.finish();
    let rules = wire.schema_rules();
    round.calls = round.calls.into_iter().map(|call| rules.arguments(tools, call)).collect();
    let latency_ms = sent_at.elapsed().as_millis() as i64;
    if let Err(error) = result {
        if error.idle {
            turn.window.send("chat-state", json!({"state": "idle"}));
        }
        meter.failed(turn.db, turn.workload, Some(metered), latency_ms);
        return Err(error.message);
    }
    // The last round runs no tool, on every wire; nor does a round with a
    // call whose arguments were cut off part-way, or one stopped by the
    // output limit.
    let unfinished = round.calls.iter().filter(|call| !whole(&call.arguments)).count();
    if unfinished > 0 {
        log::warn!("JARVIS tool calls not run: {unfinished} with arguments cut off part-way");
    }
    let at_limit = !final_round && !round.calls.is_empty() && wire.stopped_at_limit(&round);
    if at_limit {
        log::warn!("JARVIS tool calls not run: {} in a reply stopped by the output limit", round.calls.len());
    }
    let refused = at_limit || (!final_round && unfinished > 0);
    let runs = !final_round && !refused && wire.runs_calls(conversation, &round);
    meter.request(turn.db, turn.workload, metered, if runs { round.calls.len() } else { 0 }, final_round, latency_ms);
    Ok((round, runs, refused))
}

/// Whether a call's arguments came whole: none at all (a call that takes
/// none), or one JSON object. Arguments cut off part-way are neither.
fn whole(arguments: &str) -> bool {
    arguments.trim().is_empty() || serde_json::from_str::<Value>(arguments).is_ok_and(|arguments| arguments.is_object())
}

/// The first request of a chat turn as `chat` sends it, with its usage
/// stored, and its calls not run: for tests of a wire's usage rows.
#[cfg(test)]
pub(crate) async fn first_request<W: Wire>(wire: &W, chat_request: ChatRequest, db: &crate::db::Database, window: &(dyn Window + Sync)) -> Result<Round, String> {
    let google_auth = std::sync::Arc::new(crate::auth::google::GoogleAuth::new_empty());
    let ledger = SideEffectLedger::new();
    let turn = Turn { db, google_auth: &google_auth, window, voice: None, workload: Workload::Tools, ledger: &ledger };
    let mut meter = Meter::new(wire.metering());
    let tools = chat_request.tools.clone();
    let mut conversation = wire.start(chat_request).await?;
    one_request(wire, &mut conversation, &tools, false, &turn, &mut meter, &mut Speech::new(None)).await.map(|(round, _, _)| round)
}

/// The chat window is told the answer is complete.
fn finish<W: Wire>(wire: &W, turn: &Turn<'_>) {
    turn.window.send("chat-token", json!({"token": "", "done": true}));
    if wire.shows_thinking() {
        turn.window.send("chat-thinking", json!({"text": "", "done": true}));
    }
}

/// Run a round's calls in order. The same tool with the same arguments runs
/// once (a model can ask for one open_url four times); calls that differ all
/// run. Each call goes through `tools::execute_tool`, which asks the user
/// first where an action needs it.
async fn run_calls(calls: &[Call], turn: &Turn<'_>, speech: &mut Speech) -> Vec<(Call, Outcome)> {
    let mut ran: HashSet<String> = HashSet::new();
    let mut narrated = false;
    let mut results = Vec::new();
    for call in calls {
        if !ran.insert(super::tool_call_key(&call.name, &call.arguments)) {
            log::info!("JARVIS skipping duplicate tool call: {}", call.name);
            results.push((call.clone(), Outcome::Duplicate));
            continue;
        }
        log::info!("JARVIS tool call: {} ({} bytes of arguments)", call.name, call.arguments.len());
        turn.window.send(
            "chat-status",
            json!({
                "status": format!("Running: {}", tools::tool_status_label(&call.name)),
                "detail": tools::tool_status_detail(&call.name, &call.arguments),
                "phase": "acting"
            }),
        );
        if !narrated {
            if turn.voice.is_some() {
                // Spoken at once; this also flushes the text spoken so far.
                let narration = tools::tool_voice_narration(&call.name, &tools::read_language_pref(turn.db));
                speech.narrate(narration.to_string());
                narrated = true;
            }
        }
        turn.ledger.note(&call.name);
        let result = tools::execute_tool(&call.name, &call.arguments, turn.db, turn.google_auth, turn.ledger).await;
        // The founder's rule: the tool's name and the result's length, none of
        // the result (it can hold mail, events or memories).
        log::info!("JARVIS tool result: {} ({} bytes)", call.name, result.len());
        results.push((call.clone(), Outcome::Ran(result)));
    }
    results
}

#[cfg(test)]
mod speech_tests {
    use super::*;
    use crate::ai::wire_tests::Window as ChatWindow;

    /// What the voice has been handed and not yet taken, in order.
    fn queued(queue: &mut tokio::sync::mpsc::Receiver<TtsCommand>) -> Vec<String> {
        let mut commands = Vec::new();
        while let Ok(command) = queue.try_recv() {
            commands.push(match command {
                TtsCommand::TextChunk(text) => format!("text: {text}"),
                TtsCommand::Narrate(line) => format!("narrate: {line}"),
                TtsCommand::Done => "done".to_string(),
            });
        }
        commands
    }

    /// The speech queue holds 200 commands and the voice takes them a
    /// sentence at a time. Each piece of a reply was one command and was
    /// dropped when the queue was full, so a reply that came faster than it
    /// was spoken (or all at once, as the fallback model's does) was read
    /// aloud only as far as the queue held. Here the queue holds 4 and
    /// nothing is taken from it before the turn ends.
    #[test]
    fn a_reply_longer_than_the_speech_queue_is_spoken_to_its_end() {
        let window = ChatWindow::default();
        let (voice, mut queue) = tokio::sync::mpsc::channel(4);
        let pieces: Vec<String> = (1..=40).map(|n| format!("Sentence {n}. ")).collect();
        {
            let mut speech = Speech::new(Some(&voice));
            let mut events = Events::new(&window, &mut speech);
            for piece in &pieces {
                events.send(Event::Text(piece.clone()));
            }
            assert_eq!(events.finish().0.text(), pieces.concat(), "the text on screen was always whole");
        }
        let commands = queued(&mut queue);
        let spoken: String = commands.iter().map(|command| command.strip_prefix("text: ").expect("only text was sent").to_string()).collect();
        assert_eq!(spoken, pieces.concat());
        assert_eq!(commands.len(), 4, "what waited went as one command, in the place kept for it");
    }

    /// Text the queue had no room for goes with the next piece once the voice
    /// has taken something: in order, and once. A tool's line is not spoken
    /// ahead of text that is still waiting.
    #[test]
    fn text_that_waited_goes_with_the_next_piece_in_order() {
        let (voice, mut queue) = tokio::sync::mpsc::channel(3);
        let mut speech = Speech::new(Some(&voice));
        for piece in ["One. ", "Two. ", "Three. ", "Four. "] {
            speech.say(piece);
        }
        // Two pieces are in the queue beside the place kept for the end of
        // the turn, and two wait. The voice takes the first.
        assert!(matches!(queue.try_recv(), Ok(TtsCommand::TextChunk(text)) if text == "One. "));
        speech.say("Five. ");
        speech.say("Six. ");
        speech.narrate("Checking your calendar.".to_string());
        assert_eq!(queued(&mut queue), ["text: Two. ", "text: Three. Four. Five. "]);

        // The voice has caught up: the line follows the text that waited.
        speech.narrate("Checking your calendar.".to_string());
        speech.say("Seven.");
        drop(speech);
        assert_eq!(queued(&mut queue), ["text: Six. ", "narrate: Checking your calendar.", "text: Seven."]);
    }

    /// A wire whose first reply says thirty sentences and looks something up,
    /// and whose second answers in thirty more: each reply comes at once.
    struct LongWinded;

    fn sentences(round: usize) -> Vec<String> {
        (1..=30).map(|n| format!("Round {round}, sentence {n}. ")).collect()
    }

    #[async_trait::async_trait]
    impl Wire for LongWinded {
        type Conversation = usize;

        fn max_rounds(&self) -> usize {
            3
        }

        fn metering(&self) -> Metering {
            Metering::Turn { provider: "openai".into(), model: crate::ai::models::openai_default() }
        }

        async fn start(&self, _request: ChatRequest) -> Result<usize, String> {
            Ok(0)
        }

        async fn round(&self, sent: &mut usize, _final_round: bool, events: &mut Events<'_>) -> Result<(), RoundError> {
            *sent += 1;
            for sentence in sentences(*sent) {
                events.send(Event::Text(sentence));
            }
            if *sent == 1 {
                events.send(Event::ToolCall(Call { id: "call_1".into(), name: "list_memories".into(), arguments: "{}".into() }));
            }
            events.send(Event::Done { stop: None });
            Ok(())
        }

        fn stopped_at_limit(&self, _round: &Round) -> bool {
            false
        }

        fn add_results(&self, _sent: &mut usize, _round: Round, _results: Vec<(Call, Outcome)>, _next_is_final: bool) -> Result<(), String> {
            Ok(())
        }

        async fn complete(&self, _request: &crate::ai::complete::Request<'_>, _language: crate::ai::bedrock::UiLanguage) -> Result<crate::ai::complete::Completion, String> {
            Err("not used".into())
        }
    }

    /// The whole turn reaches the voice, in order, when the queue is full
    /// from the first reply on: what the first reply could not hand over is
    /// kept through the tool call and goes with the answer.
    #[tokio::test]
    async fn a_turn_with_a_tool_call_is_spoken_to_its_end_when_the_queue_is_full() {
        let db = crate::db::test_database();
        let window = ChatWindow::default();
        let ledger = SideEffectLedger::new();
        let auth = std::sync::Arc::new(crate::auth::google::GoogleAuth::new_empty());
        let (voice, mut queue) = tokio::sync::mpsc::channel(8);
        let request = ChatRequest { system: SystemPrompt::for_request(&db), messages: vec![("user".into(), "What do you remember about me?".into())], tools: tools::get_tool_definitions(), deeper: None };
        let turn = Turn { db: &db, google_auth: &auth, window: &window, voice: Some(voice), workload: Workload::Tools, ledger: &ledger };
        let reply = crate::ai::cost::with_feature(crate::ai::cost::Feature::Chat, chat(&LongWinded, request, turn)).await;
        assert_eq!(reply, Ok(sentences(2).concat()), "the lookup ran and the second reply answered");

        let commands = queued(&mut queue);
        let spoken: String = commands.iter().map(|command| command.strip_prefix("text: ").expect("the tool's line is left out while text waits").to_string()).collect();
        assert_eq!(spoken, format!("{}{}", sentences(1).concat(), sentences(2).concat()));
    }
}

#[cfg(test)]
mod refusal_tests {
    use super::*;

    /// A wire whose first reply asks to save two facts, whose second asks to
    /// save a third, and whose last answers. What each call returned is kept.
    #[derive(Default)]
    struct SavesThree {
        returned: std::sync::Mutex<Vec<String>>,
    }

    #[async_trait::async_trait]
    impl Wire for SavesThree {
        type Conversation = usize;

        fn max_rounds(&self) -> usize {
            3
        }

        fn metering(&self) -> Metering {
            Metering::Turn { provider: "openai".into(), model: crate::ai::models::openai_default() }
        }

        async fn start(&self, _request: ChatRequest) -> Result<usize, String> {
            Ok(0)
        }

        async fn round(&self, sent: &mut usize, _final_round: bool, events: &mut Events<'_>) -> Result<(), RoundError> {
            *sent += 1;
            let remember = |fact: &str| Event::ToolCall(Call { id: fact.into(), name: "remember".into(), arguments: json!({ "content": fact }).to_string() });
            match *sent {
                1 => {
                    events.send(remember("First fact"));
                    events.send(remember("Second fact"));
                }
                2 => events.send(remember("Third fact")),
                _ => events.send(Event::Text("Nothing was saved.".into())),
            }
            events.send(Event::Done { stop: None });
            Ok(())
        }

        fn stopped_at_limit(&self, _round: &Round) -> bool {
            false
        }

        fn add_results(&self, _sent: &mut usize, _round: Round, results: Vec<(Call, Outcome)>, _next_is_final: bool) -> Result<(), String> {
            let returned = results.into_iter().map(|(_, outcome)| match outcome {
                Outcome::Ran(result) => result,
                Outcome::Duplicate => SKIPPED.to_string(),
            });
            self.returned.lock().unwrap().extend(returned);
            Ok(())
        }

        async fn complete(&self, _request: &crate::ai::complete::Request<'_>, _language: crate::ai::bedrock::UiLanguage) -> Result<crate::ai::complete::Completion, String> {
            Err("not used".into())
        }
    }

    /// What the calls of [`SavesThree`] returned when every card came back
    /// refused (`Some(false)`), or with no answer (None: a test has no
    /// window for anyone to answer in).
    async fn returned_when(answer: Option<bool>) -> Vec<String> {
        let db = crate::db::test_database();
        let window = crate::ai::wire_tests::Window::default();
        let ledger = SideEffectLedger::new();
        let auth = std::sync::Arc::new(crate::auth::google::GoogleAuth::new_empty());
        let request = ChatRequest { system: SystemPrompt::for_request(&db), messages: vec![("user".into(), "Remember three facts".into())], tools: tools::get_tool_definitions(), deeper: None };
        let turn = Turn { db: &db, google_auth: &auth, window: &window, voice: None, workload: Workload::Tools, ledger: &ledger };
        let wire = SavesThree::default();
        let chatted = crate::ai::cost::with_feature(crate::ai::cost::Feature::Chat, chat(&wire, request, turn));
        let reply = match answer {
            Some(allowed) => crate::tool_approval::TEST_ANSWER.scope(allowed, chatted).await,
            None => chatted.await,
        };
        assert_eq!(reply.as_deref(), Ok("Nothing was saved."));
        wire.returned.into_inner().unwrap()
    }

    const NOT_ALLOWED: &str = "The user did not allow remember, so nothing was changed. Do not try again unless the user asks.";

    /// A round's cards are asked one after another, each waiting up to two
    /// minutes for a click. Every call of a round was asked whatever became
    /// of the one before, so five actions whose card nobody saw held the
    /// assistant for ten minutes. A card with no answer now ends the cards of
    /// that round; the next round asks again.
    #[tokio::test]
    async fn a_card_nobody_answered_ends_the_cards_of_its_round_and_the_next_round_asks_again() {
        let not_asked = "An earlier request in this round of calls got no answer from the user, so remember was not asked for and was not carried out. Tell the user it was left undone; do not try again unless the user asks.";
        assert_eq!(returned_when(None).await, [NOT_ALLOWED, not_asked, NOT_ALLOWED]);
    }

    /// Each refusal is for its own action: somebody is there to answer.
    #[tokio::test]
    async fn a_refused_card_does_not_end_the_cards_of_its_round() {
        assert_eq!(returned_when(Some(false)).await, [NOT_ALLOWED, NOT_ALLOWED, NOT_ALLOWED]);
    }
}
