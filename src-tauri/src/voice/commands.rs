use crate::ai::bedrock::UiLanguage;
use crate::ai::{cost::Feature, AiRouter, Workload};
use crate::db::Database;
use crate::voice::tts::StreamingTts;
use crate::voice::{VoiceEngine, VoiceState};
use serde_json::json;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, State};

/// What the voice button tells the user when a press does not become a
/// request, in the interface language. The first three used to end the
/// recording with no message at all; the other two were written in one
/// language only.
#[derive(Clone, Copy)]
enum Notice {
    /// Nothing came from the microphone, or only silence.
    NoSound,
    /// Under half a second: usually a second press straight after the first.
    TooShort,
    /// There was sound, but the transcription holds no words.
    NoWords,
    /// macOS gives an app silence until the user allows it the microphone.
    MicrophoneDenied,
    /// Another task holds the assistant.
    AssistantBusy,
    /// Nobody pressed to finish before the recording reached its limit.
    TimeLimit,
}

impl Notice {
    fn text(self, language: UiLanguage) -> String {
        match self {
            Notice::NoSound => language.pick(
                "JARVIS did not hear anything. Speak after you press, or check the microphone, then try again.",
                "未能聽到任何聲音。請在按下後說話，或檢查麥克風，然後再試一次。",
            ),
            Notice::TooShort => language.pick(
                "That recording was too short. Press once, say your request, then press again to finish.",
                "錄音太短。請按一下開始，說出要求後再按一下完成。",
            ),
            Notice::NoWords => language.pick(
                "JARVIS could not make out any words. Say it again, or type your request.",
                "未能辨識本次內容，請重說一次或輸入文字。",
            ),
            Notice::MicrophoneDenied => language.pick(
                "Microphone permission denied. Grant access in System Settings > Privacy & Security > Microphone.",
                "尚未取得麥克風權限。請到「系統設定」>「私隱與保安」>「麥克風」允許 JARVIS 使用麥克風。",
            ),
            Notice::AssistantBusy => language.pick(
                "Another assistant task is running. Try again when it finishes.",
                "另一個助理任務進行中，請等完成後再試。",
            ),
            Notice::TimeLimit => language.pick(
                "The recording reached its time limit and was stopped. Nothing was sent. Press again and say it more briefly.",
                "錄音已達時間上限並已停止，沒有送出任何內容。請再按一次，並以較短的句子說出要求。",
            ),
        }
    }
}

#[tauri::command]
pub async fn start_listening(
    app_handle: tauri::AppHandle,
    engine: State<'_, Arc<VoiceEngine>>,
) -> Result<String, String> {
    if let Some(error) = engine.unavailable_reason() {
        engine.set_state_and_emit(VoiceState::Error(error.clone()));
        return Err(error);
    }
    if *engine.muted.lock().unwrap() {
        let error = "Voice is muted".to_string();
        engine.set_state_and_emit(VoiceState::Error(error.clone()));
        return Err(error);
    }

    // Ensure audio stream is alive -- reconnect if it died or failed at startup
    {
        let mut router = engine.audio_router.lock().map_err(|e| e.to_string())?;
        if !router.is_alive() {
            log::warn!("AudioRouter stream not alive, reconnecting...");
            router.reconnect().map_err(|e| {
                let error = UiLanguage::read(&engine.db).pick(
                    format!("The microphone could not be started ({e}). Check that one is connected, then try again."),
                    format!("未能啟用麥克風（{e}）。請確認已連接麥克風，然後再試一次。"),
                );
                engine.set_state_and_emit(VoiceState::Error(error.clone()));
                error
            })?;
        }
    }

    let recording = engine.begin_recording();
    engine.set_state_and_emit(VoiceState::Listening);
    let limit = {
        let router = engine.audio_router.lock().map_err(|e| e.to_string())?;
        router.start_ptt();
        router.ptt_limit()
    };
    engine.start_mic_emitter();
    end_at_limit(app_handle, engine.inner().clone(), recording, limit);
    Ok("Listening...".to_string())
}

/// Stops a recording that no second press ended, once it is as long as the
/// microphone buffer. Until this, the microphone stayed open until the next
/// press, with the window hidden too, and a longer recording lost its
/// beginning.
fn end_at_limit(app_handle: tauri::AppHandle, engine: Arc<VoiceEngine>, recording: u64, limit: std::time::Duration) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(limit).await;
        // No press waits for this: the reason is sent to the window, where
        // the voice button's error shows it.
        if let Some(error) = discard_recording(&engine, recording) {
            log::info!("PTT recording reached its limit ({}s), stopped and not sent", limit.as_secs());
            let _ = app_handle.emit("voice-error", json!({"error": error}));
        }
    });
}

/// Ends recording `number` with no request made of it. Only a press says that
/// what was recorded is meant for JARVIS: a recording nobody ended can be a
/// press by accident, with half a minute of the room in it. The microphone
/// closes, the voice state goes back to Idle and nothing is read from the
/// buffer. Returns what the user is told, or None when a press has ended the
/// recording already or a later one has started.
fn discard_recording(engine: &VoiceEngine, number: u64) -> Option<String> {
    if !engine.is_recording(number) {
        return None;
    }
    {
        let mut current = engine.state.lock().unwrap();
        if *current != VoiceState::Listening {
            return None;
        }
        // Taken under this lock, as in `finish_listening`, so a press and the
        // limit cannot both end the same recording.
        *current = VoiceState::Processing;
    }
    engine.stop_mic_emitter();
    // The end of every voice turn, with no status of its own to clear.
    drop(TurnEnd { engine, emit: |_: &str, _: serde_json::Value| {}, status_shown: false, state: VoiceState::Idle });
    Some(Notice::TimeLimit.text(UiLanguage::read(&engine.db)))
}

/// How a push-to-talk turn ends, on every way out of `finish_listening`: a
/// plain return, a `?` and a panic alike. Capture goes back to rest, the
/// status the turn put on screen is cleared, and the voice state leaves
/// Processing or Speaking. Without it one failed step left the state there,
/// and the voice button did nothing until the app was restarted.
struct TurnEnd<'a, E: Fn(&str, serde_json::Value)> {
    engine: &'a VoiceEngine,
    emit: E,
    /// Set once the turn holds the assistant and shows its own status. Until
    /// then the status on screen may be another task's, and is left alone.
    status_shown: bool,
    /// The state to end in: Idle, or the error the user has to act on.
    state: VoiceState,
}

impl<E: Fn(&str, serde_json::Value)> Drop for TurnEnd<'_, E> {
    fn drop(&mut self) {
        let _ = self.engine.audio_router.lock().map(|mut r| r.rest());
        if self.status_shown {
            (self.emit)("chat-voice-active", json!({"active": false}));
            (self.emit)("chat-state", json!({"state": "idle"}));
        }
        self.engine.set_state_and_emit(std::mem::replace(&mut self.state, VoiceState::Idle));
    }
}

#[tauri::command]
pub async fn stop_listening(
    app_handle: tauri::AppHandle,
    engine: State<'_, Arc<VoiceEngine>>,
    router: State<'_, Mutex<AiRouter>>,
    db: State<'_, Arc<Database>>,
    google_auth: State<'_, Arc<crate::auth::google::GoogleAuth>>,
) -> Result<String, String> {
    finish_listening(&app_handle, &engine, &router, &db, &google_auth).await
}

/// Ends the recording in progress and answers it. Only a press runs it,
/// through `stop_listening`: a recording that reaches its limit is not a
/// request (`discard_recording`).
async fn finish_listening(
    app_handle: &tauri::AppHandle,
    engine: &VoiceEngine,
    router: &Mutex<AiRouter>,
    db: &Arc<Database>,
    google_auth: &Arc<crate::auth::google::GoogleAuth>,
) -> Result<String, String> {
    // Guard: only proceed if currently Listening (prevents concurrent calls)
    {
        let mut current = engine.state.lock().map_err(|e| e.to_string())?;
        if *current != VoiceState::Listening {
            log::warn!(
                "stop_listening called but state is {:?}, ignoring",
                *current
            );
            return Ok(String::new());
        }
        // Taken under this lock, so a press and the recording's limit cannot
        // both end the same recording.
        *current = VoiceState::Processing;
    }
    // Immediately transition to Processing so duplicate calls are rejected
    engine.set_state_and_emit(VoiceState::Processing);
    engine.stop_mic_emitter();
    // Declared before `end`, so released after it: the assistant is free for
    // the next task only once this turn has cleared its status.
    let _assistant_guard;
    let mut end = TurnEnd {
        engine,
        emit: |event: &str, payload: serde_json::Value| {
            let _ = app_handle.emit(event, payload);
        },
        status_shown: false,
        state: VoiceState::Idle,
    };

    let samples = {
        let mut router = engine.audio_router.lock().map_err(|e| e.to_string())?;
        let samples = router.stop_ptt();
        // Release the device now. Every path below is either an early return or
        // an AI turn -- none of them capture again -- and holding the stream
        // open leaves the macOS recording indicator lit.
        router.rest();
        samples
    };

    let duration_secs = samples.len() as f32 / 16000.0;
    let rms = if samples.is_empty() {
        0.0
    } else {
        (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
    };

    log::info!(
        "PTT captured: {:.2}s, {} samples, RMS {:.6}",
        duration_secs,
        samples.len(),
        rms
    );

    // Read only where a reason is given: it takes the database lock.
    let language = || UiLanguage::read(&db);

    if samples.is_empty() {
        log::warn!("PTT returned empty buffer -- audio stream may have died");
        return Err(Notice::NoSound.text(language()));
    }

    if samples.len() < 8000 {
        log::warn!(
            "Audio too short ({:.2}s), skipping transcription",
            duration_secs
        );
        return Err(Notice::TooShort.text(language()));
    }

    if rms < 0.001 {
        log::warn!("Audio is silence (RMS {:.6}), skipping transcription", rms);
        if rms == 0.0 && samples.len() > 16000 {
            let error = Notice::MicrophoneDenied.text(language());
            end.state = VoiceState::Error(error.clone());
            return Err(error);
        }
        return Err(Notice::NoSound.text(language()));
    }

    _assistant_guard = match crate::chat_session::FOREGROUND.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            return Err(Notice::AssistantBusy.text(language()));
        }
    };

    // Signal that voice initiated this AI request (frontend uses this to skip token events)
    let _ = app_handle.emit("chat-voice-active", json!({"active": true}));
    let _ = app_handle.emit(
        "chat-status",
        json!({
            "status": "Transcribing your request...",
            "phase": "transcribing"
        }),
    );
    end.status_shown = true;

    let text = engine.transcribe_command(&samples).await?;

    if text.is_empty() {
        return Err(Notice::NoWords.text(language()));
    }

    // Save user message and notify chat panel
    let (spoken, messages) = super::recordings::save_spoken_turn(&db, &text, &samples)?;
    let spoken_today = super::recordings::spoken_today(&db);
    let _ = app_handle.emit("chat-new-message", spoken);
    let _ = app_handle.emit("chat-state", json!({"state": "thinking"}));
    let _ = app_handle.emit(
        "chat-status",
        json!({
            "status": "Understanding your request...",
            "phase": "thinking"
        }),
    );

    // Mute capture before AI call -- streaming TTS will speak during processing
    engine
        .audio_router
        .lock()
        .map_err(|e| e.to_string())?
        .mute();
    engine.set_state_and_emit(VoiceState::Speaking);

    // Create streaming TTS -- speaks sentences as AI tokens arrive
    let streaming_tts = {
        let tts = engine.tts.lock().map_err(|e| e.to_string())?.clone();
        StreamingTts::new(tts, app_handle.clone())
    };
    let tts_tx = Some(streaming_tts.sender());

    let router = router.lock().map_err(|e| e.to_string())?.clone();
    // A spoken exchange: JARVIS AI sends it as its `voice` workload.
    // The user's own words, so the dates they name are counted by the app (ai::dates).
    let response = match crate::ai::dates::TYPED_TODAY.scope(spoken_today, crate::ai::jarvis_proxy::voice_turn(router.send(messages, &db, &google_auth, &app_handle, tts_tx, Workload::Tools, Feature::Chat))).await {
        Ok(response) => response,
        Err(e) => {
            // The toast shows a sentence, not the error card's data.
            return Err(crate::ai::failure::plain(&e, crate::ai::bedrock::UiLanguage::read(&db)));
        }
    };

    // Save assistant response and notify chat panel
    {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        crate::commands::chat::persist_assistant_reply(&conn, &response)
            .map_err(|e| e.to_string())?;
    }
    let _ = app_handle.emit(
        "chat-new-message",
        json!({
            "role": "assistant", "content": response
        }),
    );

    // Finish streaming TTS -- speaks any remaining buffered text
    streaming_tts.finish().await;

    // `end` restores audio and state here, as on every earlier way out
    Ok(response)
}

/// Cancel whatever is currently speaking and return the HUD to idle.
///
/// The frontend's Escape handler has called `invoke("stop_speaking")`
/// (`src/lib/commands.ts`) since it was written, but no Rust command of that
/// name was ever registered -- it existed only in an old git stash -- so
/// Escape silently did nothing.
#[tauri::command]
pub fn stop_speaking(
    engine: State<Arc<VoiceEngine>>,
    app_handle: tauri::AppHandle,
) -> Result<(), String> {
    let tts = engine.tts.lock().map_err(|e| e.to_string())?.clone();
    tts.cancel();
    let _ = app_handle.emit("chat-state", json!({"state": "idle"}));
    let _ = app_handle.emit("tts-amplitude", json!({"amplitude": 0.0}));
    Ok(())
}

#[tauri::command]
pub fn get_voice_state(engine: State<Arc<VoiceEngine>>) -> VoiceState {
    engine.get_state()
}

#[tauri::command]
pub fn toggle_mute(engine: State<Arc<VoiceEngine>>) -> bool {
    engine.toggle_mute()
}

/// The kept recording of a voice request, as a WAV file for the chat to play.
#[tauri::command]
pub fn get_voice_recording(db: State<Arc<Database>>, conversation_id: i64) -> Result<tauri::ipc::Response, String> {
    super::recordings::load(&db, conversation_id)?
        .map(tauri::ipc::Response::new)
        .ok_or_else(|| "這則訊息沒有保存錄音。".to_string())
}

#[tauri::command]
pub fn get_voice_settings(db: State<Arc<Database>>) -> Result<VoiceSettings, String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    let get = |key: &str, default: &str| -> String {
        conn.query_row(
            "SELECT value FROM user_preferences WHERE key = ?1",
            rusqlite::params![key],
            |row| row.get(0),
        )
        .unwrap_or_else(|_| default.to_string())
    };
    Ok(VoiceSettings {
        enabled: get("voice_enabled", "true") == "true",
        tts_voice: get("tts_voice", "Samantha"),
        // The same default as TextToSpeech::from_db, which speaks with it.
        tts_voice_yue: get("tts_voice_yue", "Sinji"),
        tts_rate: get("tts_rate", "200").parse().unwrap_or(200),
        tts_enabled: get("tts_enabled", "true") == "true",
        keep_recordings: get(super::recordings::KEEP_PREFERENCE, "true") != "false",
    })
}

#[tauri::command]
pub fn set_voice_setting(
    db: State<Arc<Database>>,
    engine: State<Arc<VoiceEngine>>,
    key: String,
    value: String,
) -> Result<(), String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO user_preferences (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = ?2, updated_at = datetime('now')",
        rusqlite::params![key, value],
    )
    .map_err(|e| e.to_string())?;
    drop(conn);
    super::recordings::setting_changed(&db, &key, &value)?;

    // Sync in-memory TTS with the new setting
    match key.as_str() {
        "tts_voice" => engine
            .tts
            .lock()
            .map_err(|e| e.to_string())?
            .set_voice(value),
        "tts_voice_yue" => engine
            .tts
            .lock()
            .map_err(|e| e.to_string())?
            .set_voice_yue(value),
        "tts_rate" => engine
            .tts
            .lock()
            .map_err(|e| e.to_string())?
            .set_rate(value.parse().unwrap_or(200)),
        "tts_enabled" => engine
            .tts
            .lock()
            .map_err(|e| e.to_string())?
            .set_enabled(value == "true"),
        _ => {}
    }
    Ok(())
}

#[tauri::command]
pub async fn list_tts_voices() -> Result<Vec<crate::voice::tts::VoiceInfo>, String> {
    crate::voice::tts::TextToSpeech::list_voices().await
}

/// Settings > Voice, Play sample: one fixed sentence in the chosen voice and
/// speed. The text is fixed here, so this cannot be used to speak anything else.
#[tauri::command]
pub async fn preview_tts_voice(voice: String, rate: u32, cantonese: bool) -> Result<(), String> {
    if voice.trim().is_empty() { return Err("No voice chosen.".into()); }
    let sample = if cantonese { "你好，我是 JARVIS。這是我朗讀回覆的聲音。" } else { "Hello, I'm JARVIS. This is how I will read your replies." };
    crate::voice::tts::TextToSpeech::preview(&voice, rate, sample).await
}

#[derive(serde::Serialize)]
pub struct VoiceSettings {
    pub enabled: bool,
    pub tts_voice: String,
    pub tts_voice_yue: String,
    pub tts_rate: u32,
    pub tts_enabled: bool,
    pub keep_recordings: bool,
}

#[cfg(test)]
mod tests {
    use super::{Notice, TurnEnd, UiLanguage, VoiceEngine, VoiceState};
    use serde_json::json;
    use std::sync::{Arc, Mutex};

    /// A voice turn used to leave the state in Processing or Speaking when a
    /// step failed with `?` (saving the request, a lock, saving the reply) or
    /// panicked: the voice button and the shortcut then did nothing until the
    /// app was restarted. Every way out now ends the turn the same way: the
    /// state it should end in, and the status it showed cleared, in the order
    /// the end of a finished turn always had.
    #[test]
    fn a_voice_turn_ends_idle_with_its_status_cleared_on_every_way_out() {
        let engine = VoiceEngine::new(&Arc::new(crate::db::test_database()), None);
        let events = Mutex::new(Vec::new());
        let emit = |event: &str, payload: serde_json::Value| events.lock().unwrap().push((event.to_string(), payload));
        let turn = |status_shown: bool| TurnEnd { engine: &engine, emit: &emit, status_shown, state: VoiceState::Idle };
        let cleared = vec![("chat-voice-active".to_string(), json!({"active": false})), ("chat-state".to_string(), json!({"state": "idle"}))];

        // A `?` after the reply started: the state was left in Speaking.
        engine.set_state_and_emit(VoiceState::Speaking);
        let failed: Result<String, String> = (|| {
            let _end = turn(true);
            Err("the reply could not be saved".to_string())?;
            Ok(String::new())
        })();
        assert_eq!(failed, Err("the reply could not be saved".to_string()), "the reason still reaches the user");
        assert_eq!(engine.get_state(), VoiceState::Idle);
        assert_eq!(std::mem::take(&mut *events.lock().unwrap()), cleared);

        // A panic in the turn: the release build unwinds, so the end still runs.
        engine.set_state_and_emit(VoiceState::Processing);
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _end = turn(true);
            panic!("the turn panicked");
        }));
        assert!(panicked.is_err());
        assert_eq!(engine.get_state(), VoiceState::Idle);
        assert_eq!(std::mem::take(&mut *events.lock().unwrap()), cleared);

        // A recording that ends before the turn showed a status (too short,
        // silent, another task running) leaves the status on screen alone.
        engine.set_state_and_emit(VoiceState::Processing);
        drop(turn(false));
        assert_eq!(engine.get_state(), VoiceState::Idle);
        assert_eq!(*events.lock().unwrap(), vec![], "that status may be another task's");

        // An error the user has to act on is the state the turn ends in.
        engine.set_state_and_emit(VoiceState::Processing);
        let mut end = turn(false);
        end.state = VoiceState::Error("no microphone access".into());
        drop(end);
        assert_eq!(engine.get_state(), VoiceState::Error("no microphone access".into()));
    }

    /// The stop path as written. The command needs a running app, so what it
    /// does in order is checked in the source, like the wake-word guard.
    fn stop_path() -> &'static str {
        let code = include_str!("commands.rs").split("#[cfg(test)]").next().unwrap();
        let from = code.find("async fn finish_listening(").expect("finish_listening");
        let to = code.find("pub fn stop_speaking(").expect("stop_speaking");
        &code[from..to]
    }

    /// "Transcribing your request..." stayed under the ask bar after a
    /// recording that ended early: it was shown on every stop and cleared only
    /// by a turn that reached its end. It is now shown once the turn holds the
    /// assistant and is about to transcribe, and from there every way out
    /// clears it. A recording that is empty, too short or silent, and one
    /// that finds another task running, never shows it, so the status of that
    /// other task stays as it is.
    #[test]
    fn the_transcribing_status_is_shown_only_by_a_turn_that_clears_it() {
        let body = stop_path();
        let at = |needle: &str| body.find(needle).unwrap_or_else(|| panic!("the stop path has no {needle}"));
        let status = at("\"Transcribing your request...\"");
        assert!(at("crate::chat_session::FOREGROUND.try_lock()") < status, "shown only once this turn holds the assistant");
        assert!(at("if rms < 0.001 {") < status, "and only for a recording that is transcribed");
        let cleared = at("end.status_shown = true;");
        assert!(status < cleared && cleared < at("engine.transcribe_command(&samples)"), "cleared from the first step that can fail");
        assert!(!body.contains("engine.set_state_and_emit(VoiceState::Idle)"), "no way out resets the state by hand and so none can forget to");
    }

    /// A recording with no sound, one under half a second and one with no
    /// words in it used to end with no message: the user spoke and nothing
    /// happened. Each now says what happened and what to do next. Those
    /// reasons, and the ones that were written in one language only (no
    /// microphone access, another task running, the microphone not
    /// starting), are in the interface language.
    #[test]
    fn a_press_that_does_not_become_a_request_says_why_in_the_interface_language() {
        let body = stop_path();
        assert_eq!(body.matches("return Ok(String::new())").count(), 1, "only a stop with no recording in progress ends without a word");
        for (notice, name) in [
            (Notice::NoSound, "Notice::NoSound"),
            (Notice::TooShort, "Notice::TooShort"),
            (Notice::NoWords, "Notice::NoWords"),
            (Notice::MicrophoneDenied, "Notice::MicrophoneDenied"),
            (Notice::AssistantBusy, "Notice::AssistantBusy"),
        ] {
            assert!(body.contains(&format!("{name}.text(language())")), "the stop path gives {name} in the interface language");
            let (english, chinese) = (notice.text(UiLanguage::En), notice.text(UiLanguage::ZhHk));
            assert!(english.is_ascii() && english.ends_with('.'), "{english}");
            assert!(chinese.ends_with('。') && !chinese.contains(['.', ',', '!', '?', ':', ';']), "written Chinese, full-width punctuation: {chinese}");
        }
        assert_eq!(Notice::NoWords.text(UiLanguage::ZhHk), "未能辨識本次內容，請重說一次或輸入文字。", "the copybook's sentence");
        assert!(Notice::MicrophoneDenied.text(UiLanguage::ZhHk).starts_with("尚未取得麥克風權限。"), "the copybook's sentence, then where to allow it");

        let code = include_str!("commands.rs").split("#[cfg(test)]").next().unwrap();
        assert!(!code.contains("Microphone unavailable: "), "a microphone that does not start is reported in the interface language too");
        assert!(code.contains("未能啟用麥克風（{e}）。"));
    }

    /// Nothing ended a recording but a second press: the microphone stayed
    /// open, with the window hidden too, and past what its buffer holds (30
    /// seconds at 48 kHz) each new second of sound replaced the start of the
    /// request. Every recording now has a limit, the length of that buffer.
    /// When it passes with the recording still running, the recording is
    /// stopped and goes nowhere: nobody confirmed it, and it may be a press by
    /// accident with half a minute of the room in it. It used to be
    /// transcribed, sent to the AI and answered aloud. The reason is sent to
    /// the window, where the voice button's error shows it. The task needs a
    /// running app, so its steps are checked in the source; the limit and
    /// which recording it applies to are tested where they live
    /// (audio_router.rs, mod.rs).
    #[test]
    fn a_recording_nobody_finishes_is_stopped_at_its_limit_and_goes_nowhere() {
        let code = include_str!("commands.rs").split("#[cfg(test)]").next().unwrap();
        let between = |from: &str, to: &str| {
            let start = code.find(from).unwrap_or_else(|| panic!("commands.rs has no {from}"));
            &code[start..start + code[start..].find(to).unwrap_or_else(|| panic!("no {to} after {from}"))]
        };
        let start = between("pub async fn start_listening(", "\n}\n");
        let numbered = start.find("engine.begin_recording()").expect("the recording is numbered");
        assert!(numbered < start.find("VoiceState::Listening").unwrap(), "numbered before it starts, so an earlier limit cannot take it for its own");
        assert!(start.contains("end_at_limit(app_handle, engine.inner().clone(), recording, limit);"), "every recording gets its limit");

        let limit = between("fn end_at_limit(", "\n}\n");
        let at = |needle: &str| limit.find(needle).unwrap_or_else(|| panic!("end_at_limit has no {needle}"));
        assert!(at("tokio::time::sleep(limit).await;") < at("discard_recording(&engine, recording)"), "stopped once the limit has passed");
        assert!(at("discard_recording(&engine, recording)") < at("app_handle.emit(\"voice-error\", json!({\"error\": error}))"), "the reason reaches the window");

        // What was recorded is not even read, and no step of a request runs.
        let discard = between("fn discard_recording(", "\n}\n");
        for step in ["finish_listening(", "stop_ptt", "peek_ptt", "transcribe", "save_spoken_turn", "AiRouter", "router.send", "StreamingTts"] {
            assert!(!limit.contains(step) && !discard.contains(step), "a recording at its limit reaches {step}");
        }
        assert_eq!(code.matches("finish_listening(").count(), 2, "its definition and the press: nothing else turns a recording into a request");

        let press = between("pub async fn stop_listening(", "\n}\n");
        assert!(press.contains("finish_listening(&app_handle, &engine, &router, &db, &google_auth)"), "a press ends it and answers it");
        let body = stop_path();
        assert!(body.contains("*current = VoiceState::Processing;"), "taken under the state lock: a press and the limit cannot both end one recording");
        assert!(!body.contains("\"voice-error\""), "a press gets the failure as the command's error, not twice");
    }

    /// At its limit a recording ends with the voice state idle, the reason in
    /// the interface language, and nothing of it saved, transcribed or sent:
    /// no message in the conversation, no kept recording, no request to an
    /// AI. A recording a press ended first, or a later one, is left alone.
    #[test]
    fn at_its_limit_a_recording_is_neither_saved_nor_sent() {
        use super::discard_recording;
        let db = Arc::new(crate::db::test_database());
        let engine = VoiceEngine::new(&db, None);
        let record = || {
            let number = engine.begin_recording();
            engine.set_state_and_emit(VoiceState::Listening);
            engine.audio_router.lock().unwrap().start_ptt();
            number
        };
        let rows = |table: &str| -> i64 { db.conn.lock().unwrap().query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row.get(0)).unwrap() };

        let told = discard_recording(&engine, record());
        assert_eq!(told.as_deref(), Some("The recording reached its time limit and was stopped. Nothing was sent. Press again and say it more briefly."));
        assert_eq!(engine.get_state(), VoiceState::Idle, "the voice button works again");
        db.conn.lock().unwrap().execute("INSERT OR REPLACE INTO user_preferences (key, value) VALUES ('ui_locale', 'zh-HK')", []).unwrap();
        let told = discard_recording(&engine, record());
        assert_eq!(told.as_deref(), Some("錄音已達時間上限並已停止，沒有送出任何內容。請再按一次，並以較短的句子說出要求。"));
        assert_eq!(engine.get_state(), VoiceState::Idle);
        for table in ["conversations", "voice_recordings", "inference_metrics"] {
            assert_eq!(rows(table), 0, "{table}");
        }

        let ended_by_a_press = record();
        engine.set_state_and_emit(VoiceState::Processing);
        assert_eq!(discard_recording(&engine, ended_by_a_press), None);
        assert_eq!(engine.get_state(), VoiceState::Processing, "the press answers it");
        record();
        assert_eq!(discard_recording(&engine, ended_by_a_press), None);
        assert_eq!(engine.get_state(), VoiceState::Listening, "a later recording goes on");
    }

    /// The size of a future, read from its type: nothing is called, so this
    /// needs no running app (as in commands/chat.rs).
    fn future_size<A, B, C, D, E, F: std::future::Future>(_: impl FnOnce(A, B, C, D, E) -> F) -> usize {
        std::mem::size_of::<F>()
    }

    /// The command holds the stop path once, and that holds the spoken
    /// exchange on the heap (`voice_turn`), so neither comes near the size
    /// that overflowed the stack of a debug build (commands/chat.rs).
    #[test]
    fn ending_a_recording_holds_a_small_future() {
        use super::{finish_listening, stop_listening, AiRouter, Database};
        use tauri::State;
        let turn = future_size(|app: &'static tauri::AppHandle, engine: &'static VoiceEngine, router: &'static Mutex<AiRouter>, db: &'static Arc<Database>, auth: &'static Arc<crate::auth::google::GoogleAuth>| {
            finish_listening(app, engine, router, db, auth)
        });
        let command = future_size(|app: tauri::AppHandle, engine: State<'static, Arc<VoiceEngine>>, router: State<'static, Mutex<AiRouter>>, db: State<'static, Arc<Database>>, auth: State<'static, Arc<crate::auth::google::GoogleAuth>>| {
            stop_listening(app, engine, router, db, auth)
        });
        assert!(turn < 16 * 1024, "finish_listening's future is {turn} bytes");
        assert!(command < 16 * 1024, "stop_listening's future is {command} bytes");
    }
}
