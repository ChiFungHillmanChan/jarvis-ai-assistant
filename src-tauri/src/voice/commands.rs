use crate::ai::{cost::Feature, AiRouter, Workload};
use crate::db::Database;
use crate::voice::tts::StreamingTts;
use crate::voice::{VoiceEngine, VoiceState};
use serde_json::json;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, State};

#[tauri::command]
pub async fn start_listening(engine: State<'_, Arc<VoiceEngine>>) -> Result<String, String> {
    if !engine.is_available() {
        let error =
            "Voice not available. Add a Gemini API key in Settings or download the local Whisper model."
                .to_string();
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
                let error = format!("Microphone unavailable: {}", e);
                engine.set_state_and_emit(VoiceState::Error(error.clone()));
                error
            })?;
        }
    }

    engine.set_state_and_emit(VoiceState::Listening);
    engine
        .audio_router
        .lock()
        .map_err(|e| e.to_string())?
        .start_ptt();
    engine.start_mic_emitter();
    Ok("Listening...".to_string())
}

#[tauri::command]
pub async fn stop_listening(
    app_handle: tauri::AppHandle,
    engine: State<'_, Arc<VoiceEngine>>,
    router: State<'_, Mutex<AiRouter>>,
    db: State<'_, Arc<Database>>,
    google_auth: State<'_, Arc<crate::auth::google::GoogleAuth>>,
) -> Result<String, String> {
    // Guard: only proceed if currently Listening (prevents concurrent calls)
    {
        let current = engine.state.lock().map_err(|e| e.to_string())?;
        if *current != VoiceState::Listening {
            log::warn!(
                "stop_listening called but state is {:?}, ignoring",
                *current
            );
            return Ok(String::new());
        }
    }
    // Immediately transition to Processing so duplicate calls are rejected
    engine.set_state_and_emit(VoiceState::Processing);
    engine.stop_mic_emitter();
    let _ = app_handle.emit(
        "chat-status",
        json!({
            "status": "Transcribing your request...",
            "phase": "transcribing"
        }),
    );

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

    if samples.is_empty() {
        log::warn!("PTT returned empty buffer -- audio stream may have died");
        engine.set_state_and_emit(VoiceState::Idle);
        return Ok(String::new());
    }

    if samples.len() < 8000 {
        log::warn!(
            "Audio too short ({:.2}s), skipping transcription",
            duration_secs
        );
        engine.set_state_and_emit(VoiceState::Idle);
        return Ok(String::new());
    }

    if rms < 0.001 {
        log::warn!("Audio is silence (RMS {:.6}), skipping transcription", rms);
        if rms == 0.0 && samples.len() > 16000 {
            let error = "Microphone permission denied. Grant access in System Settings > Privacy & Security > Microphone.".to_string();
            engine.set_state_and_emit(VoiceState::Error(error.clone()));
            let _ = app_handle.emit("voice-error", json!({"error": error}));
            return Err(error);
        }
        engine.set_state_and_emit(VoiceState::Idle);
        return Ok(String::new());
    }

    let _assistant_guard = match crate::chat_session::FOREGROUND.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            engine.set_state_and_emit(VoiceState::Idle);
            return Err("另一個助理任務進行中，請等完成後再試。".into());
        }
    };

    // Signal that voice initiated this AI request (frontend uses this to skip token events)
    let _ = app_handle.emit("chat-voice-active", json!({"active": true}));

    let text = match engine.transcribe_command(&samples).await {
        Ok(text) => text,
        Err(e) => {
            let _ = app_handle.emit("chat-voice-active", json!({"active": false}));
            engine.set_state_and_emit(VoiceState::Idle);
            return Err(e);
        }
    };

    if text.is_empty() {
        let _ = app_handle.emit("chat-voice-active", json!({"active": false}));
        engine.set_state_and_emit(VoiceState::Idle);
        return Ok(String::new());
    }

    // Save user message and notify chat panel
    let (spoken, messages) = super::recordings::save_spoken_turn(&db, &text, &samples)?;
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
    let response = match crate::ai::jarvis_proxy::voice_turn(router.send(messages, &db, &google_auth, &app_handle, tts_tx, Workload::Tools, Feature::Chat)).await {
        Ok(response) => response,
        Err(e) => {
            // Always clean up on error -- return the mic to rest, reset state,
            // signal frontend
            let _ = engine.audio_router.lock().map(|mut r| r.rest());
            let _ = app_handle.emit("chat-voice-active", json!({"active": false}));
            let _ = app_handle.emit("chat-state", json!({"state": "idle"}));
            engine.set_state_and_emit(VoiceState::Idle);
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

    // Clean up -- always restore audio and state
    let _ = engine.audio_router.lock().map(|mut r| r.rest());
    let _ = app_handle.emit("chat-voice-active", json!({"active": false}));
    let _ = app_handle.emit("chat-state", json!({"state": "idle"}));
    engine.set_state_and_emit(VoiceState::Idle);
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
