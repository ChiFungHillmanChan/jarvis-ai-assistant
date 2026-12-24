pub mod ai;
pub mod assistant;
pub mod aws;
pub mod auth;
pub mod commands;
pub mod chat_session;
pub mod db;
pub mod diagnostics;
pub mod integration_keys;
pub mod integrations;
pub mod mail;
// Tests reuse its 120 synthetic emails (mail::triage, the Gemini default test).
#[cfg(any(test, feature = "native-qa"))]
mod native_qa;
pub mod payments;
pub mod plan;
pub mod scheduler;
pub mod security;
pub mod system;
#[cfg(test)]
mod test_log;
pub mod tool_approval;
pub mod tray;
pub mod util;
pub mod voice;
pub mod wallpaper;

use ai::AiRouter;
use db::Database;
use tauri::Manager;

pub fn run() {
    // Development only. A release build must not take its OAuth client, account
    // domain or payment endpoint from a file anyone can drop next to the app;
    // those values are compiled in by scripts/release.sh.
    #[cfg(all(debug_assertions, not(feature = "native-qa")))]
    {
        if let Some(data_dir) = dirs::data_dir() {
            let env_path = data_dir.join("jarvis").join(".env");
            if env_path.exists() {
                dotenvy::from_path(&env_path).ok();
            }
        }
        dotenvy::dotenv().ok();
    }
    // The terminal log as before, and with it the log file on this Mac and
    // the record of panics: a packaged .app has no terminal.
    diagnostics::start();

    let builder = tauri::Builder::default();
    // Open at login. Registered only in the build that uses it: the released
    // app (system/login_item.rs). A development or QA build keeps the setting
    // in memory, and without the plugin nothing in it can write a LaunchAgent
    // that would start that build at every login.
    #[cfg(not(any(debug_assertions, feature = "native-qa")))]
    let builder = builder.plugin(tauri_plugin_autostart::init(
        tauri_plugin_autostart::MacosLauncher::LaunchAgent,
        None,
    ));
    builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // Reopen at the size and position the user left. Fullscreen is left
        // out: wallpaper mode is fullscreen, and wallpaper.rs restores the
        // normal frame itself when it ends.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        )
        // jarvis://billing/return from the website's payment pages brings the
        // app back after Stripe; see payments::return_link.
        .plugin(tauri_plugin_deep_link::init())
        .setup(|app| {
            // The model registry first: every model, price and default below
            // comes from it. Reads the cached copy (one small file, one
            // signature check) or uses the bundled copy; the network fetch
            // runs in the background and never holds startup.
            ai::registry::start();
            ai::disabled::init(app.handle().clone());
            ai::notify::init(app.handle().clone());
            {
                use tauri::Emitter;
                let handle = app.handle().clone();
                ai::registry::fetch::spawn(move |version| {
                    let _ = handle.emit("registry-updated", version);
                });
            }
            tool_approval::init(app.handle().clone());
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    payments::return_link::open_urls(&handle, &event.urls());
                });
            }
            // A failure here is total -- no database, no app -- and in a
            // packaged .app the panic message goes to a stderr nobody reads, so
            // JARVIS just fails to launch with no window and no explanation.
            // Name the file and the error before giving up.
            let db = match Database::new() {
                Ok(db) => db,
                Err(e) => {
                    #[cfg(feature = "native-qa")]
                    let db_path = std::env::var("JARVIS_NATIVE_QA_DIR")
                        .map(|d| std::path::PathBuf::from(d).join("jarvis.db").display().to_string())
                        .unwrap_or_else(|_| "JARVIS_NATIVE_QA_DIR is not configured".to_string());
                    #[cfg(not(feature = "native-qa"))]
                    let db_path = dirs::data_dir()
                        .map(|d| d.join("jarvis").join("jarvis.db").display().to_string())
                        .unwrap_or_else(|| "~/Library/Application Support/jarvis/jarvis.db".to_string());
                    let message = format!(
                        "JARVIS cannot start: its database could not be opened.\n\n{}\n\nDatabase file: {}\n\nIf that file is damaged, move it aside and launch JARVIS again to start with an empty database.",
                        e, db_path
                    );
                    log::error!("{}", message);
                    show_fatal_error(&message);
                    return Err(e);
                }
            };
            // Older builds wrote the GitHub, Notion, Obsidian and MiniMax
            // credentials into user_preferences in plaintext. Move anything
            // still sitting there into the Keychain before the first read.
            // Best effort: an unavailable Keychain must not block startup.
            integration_keys::migrate_plaintext_to_keychain(&db);

            // Bound what JARVIS keeps on disk before anything else starts
            // writing to it. Mail sync walks backwards through the mailbox
            // across restarts, so without this the database only ever grows.
            commands::storage::sweep_on_startup(&db);

            let ai_provider = {
                let conn = db.conn.lock().unwrap();
                // None saved: the registry's default preset (ai::preset_chain).
                conn.query_row("SELECT value FROM user_preferences WHERE key = 'ai_provider'", [], |row| row.get::<_, String>(0))
                    .unwrap_or_default()
            };
            log::info!("AI provider: {}", ai_provider);
            let mut router = AiRouter::new(&ai_provider);
            router.load_from_db(&db);
            router.reload_keys();
            router.append_default_fallbacks();
            // Before any job starts: the mail gate reads these.
            router.publish_keys();
            log::info!("Provider chain: {} entries, {} local endpoints",
                router.provider_chain().len(), router.local_endpoints().len());

            #[cfg(feature = "native-qa")]
            let google_auth = auth::google::GoogleAuth::new_empty();
            #[cfg(not(feature = "native-qa"))]
            let google_auth = auth::google::GoogleAuth::new()
                .unwrap_or_else(|| {
                    log::warn!("Google credentials not configured");
                    auth::google::GoogleAuth::new_empty()
                });
            google_auth.load_from_db(&db);

            let db_arc = std::sync::Arc::new(db);
            let auth_arc = std::sync::Arc::new(google_auth);

            // Before the scheduler starts: its first run of an automation
            // already asks which plan the account is on.
            let account = std::sync::Arc::new(
                auth::cognito::CognitoSession::new(auth::cognito::CognitoConfig::from_env())
                    .accounts_only(auth::cognito::accounts_only_build())
                    .with_plan_store(std::sync::Arc::clone(&db_arc)),
            );
            // JARVIS AI signs its requests with this account; a build without
            // account settings or the service's address offers none.
            ai::jarvis_proxy::init(std::sync::Arc::clone(&account));
            // The Pro features read the account's plan through this.
            plan::init(std::sync::Arc::clone(&account));

            // Warm the Google access token from the persisted refresh token so
            // background jobs and UI status work immediately after restart.
            if auth_arc.has_refresh_token() {
                let auth_warm = std::sync::Arc::clone(&auth_arc);
                tauri::async_runtime::spawn(async move {
                    match auth_warm.refresh_access_token().await {
                        Ok(()) => log::info!("Google access token warmed on startup"),
                        Err(e) => log::warn!("Google token warm-up failed: {}", e),
                    }
                });
            }

            // The scheduler handle is published into Tauri state so cron
            // commands can register and unregister jobs on the running
            // scheduler. Without it a job created in the dashboard never fired
            // until the next launch.
            let scheduler_handle = std::sync::Arc::new(scheduler::SchedulerHandle::new());
            let db_for_scheduler = std::sync::Arc::clone(&db_arc);
            let auth_for_scheduler = std::sync::Arc::clone(&auth_arc);
            let handle_for_scheduler = std::sync::Arc::clone(&scheduler_handle);
            let briefing = std::sync::Arc::new(scheduler::scheduled_briefing::BriefingService::new(
                std::sync::Arc::clone(&db_arc),
                std::sync::Arc::clone(&auth_arc),
                app.handle().clone(),
            ));
            tauri::async_runtime::spawn(async move {
                match scheduler::Scheduler::new(db_for_scheduler, auth_for_scheduler, briefing).await {
                    Ok(sched) => {
                        let sched = std::sync::Arc::new(sched);
                        if let Err(e) = sched.start().await {
                            log::error!("Scheduler start failed: {}", e);
                        }
                        handle_for_scheduler.set(sched);
                    }
                    Err(e) => log::error!("Scheduler init failed: {}", e),
                }
            });

            // Detect a locally-running Ollama on first boot. If reachable,
            // ensure an endpoint row exists so the user can wire it into the
            // provider chain from Settings without manual URL entry. We do
            // not auto-insert into provider_chain -- that stays a user choice.
            let db_for_ollama = std::sync::Arc::clone(&db_arc);
            let handle_for_ollama = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let client = match reqwest::Client::builder()
                    .timeout(std::time::Duration::from_secs(2))
                    .build()
                {
                    Ok(c) => c,
                    Err(_) => return,
                };
                let body = match client.get("http://localhost:11434/").send().await {
                    Ok(r) => r.text().await.unwrap_or_default(),
                    Err(_) => return,
                };
                if !body.contains("Ollama") {
                    return;
                }
                let inserted = match db_for_ollama.conn.lock() {
                    Ok(conn) => {
                        let res = conn.execute(
                            "INSERT OR IGNORE INTO local_endpoints
                                (id, name, url, backend_type, is_active)
                             VALUES ('ollama-local', 'Ollama (local)',
                                     'http://localhost:11434', 'ollama', 1)",
                            [],
                        );
                        match res {
                            Ok(0) => {
                                log::debug!("Ollama endpoint already registered");
                                false
                            }
                            Ok(_) => {
                                log::info!("Detected local Ollama at :11434, endpoint registered");
                                true
                            }
                            Err(e) => {
                                log::warn!("Ollama endpoint insert failed: {e}");
                                false
                            }
                        }
                    }
                    Err(_) => false,
                };
                // The managed router loaded its endpoints before this row
                // existed, so without a reload the freshly registered Ollama
                // could not be chained until the next relaunch -- the Settings
                // list showed it and selecting it did nothing. The lock is
                // taken only after the database guard above has been dropped.
                if inserted {
                    match handle_for_ollama.try_state::<std::sync::Mutex<AiRouter>>() {
                        Some(managed) => match managed.lock() {
                            Ok(mut router) => {
                                router.load_from_db(&db_for_ollama);
                                log::info!("Router endpoints reloaded after Ollama detection");
                            }
                            Err(e) => log::warn!("Router lock failed after Ollama detection: {e}"),
                        },
                        None => log::warn!("Router unavailable after Ollama detection"),
                    }
                }
            });

            let voice_engine = std::sync::Arc::new(voice::VoiceEngine::new(
                &db_arc,
                Some(app.handle().clone()),
            ));
            let wake_service = std::sync::Arc::new(voice::wake_word::WakeWordService::new(
                std::sync::Arc::clone(&voice_engine),
                std::sync::Arc::clone(&db_arc),
                std::sync::Arc::clone(&auth_arc),
                app.handle().clone(),
            ));

            let wake_word_enabled = {
                let conn = db_arc.conn.lock().unwrap();
                conn.query_row(
                    "SELECT value FROM user_preferences WHERE key = 'wake_word_enabled'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap_or_else(|_| "false".to_string())
                    == "true"
            };

            app.manage(std::sync::Arc::clone(&db_arc));
            app.manage(std::sync::Arc::clone(&auth_arc));
            app.manage(std::sync::Mutex::new(router));
            app.manage(voice_engine);
            app.manage(std::sync::Arc::clone(&wake_service));
            app.manage(commands::model_pull::ModelPullState::new());
            app.manage(commands::local_setup::LocalSetupState::new());
            app.manage(mail::sync::MailSyncState::new());
            app.manage(std::sync::Arc::clone(&scheduler_handle));

            // Open at login: on by default once onboarding has finished.
            // Someone who finished it in an earlier version gets the default
            // here, on the first launch after updating, and never again.
            let login_item = system::login_item::LoginItemState::for_this_build(app.handle());
            match system::login_item::apply_default(&db_arc, login_item.0.as_ref()) {
                Ok(true) => log::info!("Open at login turned on by default"),
                Ok(false) => {}
                Err(e) => log::warn!("Could not turn on open at login: {}", e),
            }
            app.manage(login_item);

            // Keep awake on mains power: off unless the user turned it on.
            let keep_awake = std::sync::Arc::new(system::keep_awake::KeepAwakeState::from_db(&db_arc));
            system::keep_awake::KeepAwakeState::watch(std::sync::Arc::clone(&keep_awake));
            app.manage(keep_awake);
            app.manage(account);
            // A tray that fails to build is a missing menu bar icon, not a
            // reason to abort startup with an invisible panic.
            if let Err(e) = tray::create_tray(app) {
                log::error!("System tray unavailable: {}", e);
            }

            if wake_word_enabled {
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = wake_service.enable().await {
                        log::warn!("Wake-word startup enable failed: {}", e);
                    }
                });
            }

            // Wallpaper mode: restore previous state
            let wallpaper_enabled = {
                let conn = db_arc.conn.lock().unwrap();
                conn.query_row(
                    "SELECT value FROM user_preferences WHERE key = 'wallpaper_mode_enabled'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap_or_else(|_| "false".to_string())
                    == "true"
            };

            if wallpaper_enabled {
                let app_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = wallpaper::enable_on_startup(app_handle).await {
                        log::warn!("Wallpaper mode startup failed: {}", e);
                    }
                });
            }

            log::info!(target: diagnostics::LIFECYCLE, "JARVIS started successfully");
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if crate::wallpaper::is_active() {
                    if let Err(e) = crate::wallpaper::lower_to_background(&window.app_handle()) {
                        log::warn!("Failed to lower wallpaper: {}", e);
                        let _ = window.hide();
                    }
                } else {
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::update::update_check,
            commands::update::update_download,
            commands::update::update_install,
            commands::mail::mail_workspace,
            commands::mail::mail_connect_account,
            commands::mail::mail_cancel_connect,
            commands::mail::mail_disconnect_account,
            commands::mail::mail_remove_account,
            commands::mail::mail_sync_account,
            commands::mail::mail_restart_sync,
            commands::mail::mail_list_messages,
            commands::mail::mail_get_message,
            commands::mail::mail_save_group,
            commands::mail::mail_delete_group,
            commands::mail::mail_set_group_members,
            commands::mail::mail_list_memories,
            commands::mail::mail_save_memory,
            commands::mail::mail_delete_memory,
            commands::mail::mail_save_settings,
            commands::mail::mail_analyze_group,
            commands::mail::mail_triage_run,
            commands::mail::mail_set_auto_triage,
            commands::mail::mail_retry_failed_triage,
            commands::mail::mail_list_items,
            commands::mail::mail_set_attention,
            commands::mail::mail_update_item,
            commands::mail::mail_item_to_calendar,
            commands::tasks::get_tasks,
            commands::tasks::create_task,
            commands::tasks::update_task,
            commands::settings::get_settings,
            commands::settings::update_setting,
            commands::settings::get_user_preference,
            commands::settings::set_user_preference,
            commands::settings::set_api_key,
            commands::settings::get_api_key_status,
            commands::chat::send_message,
            commands::chat::cancel_chat,
            commands::chat::get_conversations,
            commands::chat::clear_conversations,
            commands::chat::list_chat_sessions,
            commands::cost::get_cost_stats,
            commands::cost::get_blended_cost,
            commands::cost::get_usage_groups,
            commands::dashboard::get_dashboard_data,
            commands::email::get_emails,
            commands::email::sync_emails,
            commands::email::archive_email,
            commands::email::get_email_stats,
            commands::email::get_suggested_rules,
            commands::email::accept_email_rule,
            commands::email::dismiss_email_rule,
            commands::email::get_active_rules,
            commands::calendar::get_events,
            commands::calendar::sync_calendar,
            commands::calendar::create_event,
            commands::calendar::get_todays_events,
            commands::cron::get_cron_jobs,
            commands::cron::get_cron_runs,
            commands::cron::create_custom_cron,
            commands::cron::preview_custom_cron,
            commands::cron::create_reviewed_cron,
            commands::cron::set_cron_job_status,
            commands::cron::delete_cron_job,
            commands::cron::toggle_cron_job,
            commands::cron::get_upcoming_runs,
            commands::cron::run_cron_job_now,
            commands::google_auth::google_connect,
            commands::google_auth::google_connect_gmail,
            commands::google_auth::google_cancel_connect,
            commands::google_auth::google_status,
            commands::google_auth::google_accounts,
            commands::google_auth::google_disconnect,
            commands::notion::get_notion_pages,
            commands::notion::sync_notion,
            commands::notion::save_notion_token,
            commands::notion::get_notion_stats,
            commands::notion::notion_connect,
            commands::notion::notion_cancel_connect,
            commands::notion::notion_connection_status,
            commands::notion::notion_disconnect,
            commands::github::get_github_items,
            commands::github::sync_github,
            commands::github::save_github_token,
            commands::github::get_github_stats,
            commands::github::github_begin_connect,
            commands::github::github_complete_connect,
            commands::github::github_cancel_connect,
            commands::github::github_connection_status,
            commands::github::github_disconnect,
            commands::github::github_set_client_id,
            commands::launch::get_launch_readiness,
            commands::launch::save_beta_tester,
            commands::launch::submit_beta_feedback,
            commands::payments::payments_start_checkout,
            commands::payments::payments_open_portal,
            commands::payments::payments_reopen_url,
            commands::payments::payments_start_topup,
            commands::payments::jarvis_ai_usage,
            commands::payments::jarvis_ai_billing_history,
            commands::payments::jarvis_ai_request_access,
            commands::account::account_status,
            commands::account::account_sign_in,
            commands::account::account_cancel_sign_in,
            commands::account::account_sign_out,
            commands::account::pro_paused,
            voice::commands::start_listening,
            voice::commands::stop_listening,
            voice::commands::stop_speaking,
            voice::commands::get_voice_state,
            voice::commands::toggle_mute,
            voice::commands::get_voice_settings,
            voice::cloud_speech,
            voice::commands::get_voice_recording,
            voice::commands::set_voice_setting,
            voice::commands::list_tts_voices,
            voice::commands::preview_tts_voice,
            voice::wake_commands::get_wake_word_status,
            voice::wake_commands::enable_wake_word,
            voice::wake_commands::disable_wake_word,
            voice::wake_commands::is_model_downloaded,
            voice::wake_commands::download_model,
            commands::assistant::get_briefing,
            commands::assistant::speak_briefing,
            commands::assistant::ask_jarvis,
            commands::assistant::search_conversations,
            commands::obsidian::search_obsidian,
            commands::obsidian::get_obsidian_note,
            commands::obsidian::save_obsidian_note,
            commands::obsidian::list_obsidian_files,
            commands::obsidian::save_obsidian_key,
            commands::obsidian::obsidian_select_vault,
            commands::obsidian::obsidian_connection_status,
            commands::obsidian::obsidian_disconnect,
            commands::obsidian::open_obsidian,
            commands::aws::set_aws_credentials,
            commands::aws::get_aws_credentials_status,
            commands::aws::clear_aws_credentials,
            commands::aws::list_bedrock_models,
            commands::background::get_open_at_login,
            commands::background::set_open_at_login,
            commands::background::get_keep_awake,
            commands::background::set_keep_awake,
            commands::background::get_daily_briefing_settings,
            commands::background::set_daily_briefing_settings,
            commands::background::get_daily_briefing,
            commands::onboarding::check_onboarding_status,
            commands::onboarding::mark_onboarding_complete,
            commands::local_llm::list_local_endpoints,
            commands::local_llm::add_local_endpoint,
            commands::local_llm::update_local_endpoint,
            commands::local_llm::remove_local_endpoint,
            commands::local_llm::test_endpoint_connection,
            commands::local_llm::list_endpoint_models,
            commands::local_llm::get_provider_chain,
            commands::local_llm::update_provider_chain,
            commands::ai_choice::choose_ai,
            commands::ai_choice::current_ai,
            commands::ai_choice::jarvis_ai_status,
            commands::ai_choice::jarvis_ai_in_build,
            commands::ai_choice::list_ai_models,
            ai::models::ai_models,
            ai::disabled::disabled_models,
            ai::disabled::confirm_model_replacement,
            ai::consent::ai_consent_needed,
            ai::consent::ai_google_content_note,
            ai::consent::give_ai_consent,
            ai::consent::revoke_ai_consent,
            ai::consent::list_ai_consents,
            ai::capability::think_harder_offered,
            commands::local_llm::update_model_override,
            commands::system::open_url,
            tool_approval::resolve_tool_approval,
            wallpaper::enable_wallpaper,
            wallpaper::disable_wallpaper,
            wallpaper::toggle_wallpaper,
            wallpaper::get_wallpaper_status,
            wallpaper::raise_wallpaper,
            wallpaper::lower_wallpaper,
            wallpaper::is_wallpaper_raised,
            commands::system_check::check_system_compatibility,
            commands::system_check::check_backend_prerequisites,
            commands::system_check::get_recommended_models,
            commands::model_pull::pull_model,
            commands::setup::get_setup_status,
            commands::setup::test_mail_ai_connection,
            commands::setup::apply_tested_mail_settings,
            commands::local_setup::probe_local_setup,
            commands::local_setup::prepare_local_ai,
            commands::local_setup::cancel_local_setup,
            commands::model_pull::cancel_model_pull,
            commands::scheduler::trigger_daily_briefing,
            commands::voice_setup::enable_offline_voice,
            commands::voice_setup::check_cosyvoice_binary,
            commands::storage::database_unencrypted,
            commands::storage::get_storage_usage,
            commands::storage::run_storage_sweep,
            commands::storage::purge_storage,
            commands::storage::set_retention_policy,
            commands::erase::delete_all_data,
        ])
        .build(tauri::generate_context!())
        .expect("error while running JARVIS")
        .run(|app, event| match event {
            // A click on the Dock icon, or opening JARVIS again while it runs.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { has_visible_windows, .. } => bring_window_back(app, has_visible_windows),
            tauri::RunEvent::Exit => log::info!(target: diagnostics::LIFECYCLE, "JARVIS exited"),
            _ => {}
        });
}

/// Whether Cmd+Shift+W has to be taken (`Some(true)`) or given back
/// (`Some(false)`), from whether wallpaper mode is on and whether JARVIS holds
/// the shortcut now.
fn wallpaper_shortcut_change(wallpaper_on: bool, held: bool) -> Option<bool> {
    (wallpaper_on != held).then_some(wallpaper_on)
}

/// Global shortcut Cmd+Shift+W: raise/lower wallpaper for interaction.
/// This works at the OS level, bypassing setIgnoresMouseEvents_.
///
/// A global shortcut is taken from every other app on the Mac, so JARVIS
/// holds it only while wallpaper mode is on: wallpaper.rs calls this where it
/// turns the mode on and off. Never from the shortcut's own handler, which the
/// plugin runs with its lock held.
pub(crate) fn sync_wallpaper_shortcut(app: &tauri::AppHandle) {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, Code, Modifiers};
    let shortcut = Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyW);
    let shortcuts = app.global_shortcut();
    match wallpaper_shortcut_change(wallpaper::is_active(), shortcuts.is_registered(shortcut)) {
        Some(true) => {
            let app_handle = app.clone();
            let registered = shortcuts.on_shortcut(shortcut, move |_app, _shortcut, event| {
                if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                    if !wallpaper::is_active() {
                        return;
                    }
                    if wallpaper::is_raised() {
                        if let Err(e) = wallpaper::lower_to_background(&app_handle) {
                            log::error!("Failed to lower wallpaper via shortcut: {}", e);
                        }
                    } else {
                        if let Err(e) = wallpaper::raise_for_interaction(&app_handle) {
                            log::error!("Failed to raise wallpaper via shortcut: {}", e);
                        }
                    }
                }
            });
            // A conflict here used to abort setup() entirely, so JARVIS
            // silently refused to launch on any Mac where another app
            // already owned Cmd+Shift+W. The shortcut only toggles an
            // optional wallpaper mode -- never worth failing over.
            match registered {
                Ok(()) => log::info!("Global shortcut Cmd+Shift+W registered for wallpaper interaction"),
                Err(e) => log::warn!("Cmd+Shift+W unavailable (another app owns it): {}", e),
            }
        }
        Some(false) => {
            if let Err(e) = shortcuts.unregister(shortcut) {
                log::warn!("Cmd+Shift+W could not be given back: {}", e);
            }
        }
        None => {}
    }
}

/// What a click on the Dock icon, or opening JARVIS again while it runs, does
/// to the main window.
#[derive(Debug, PartialEq)]
enum Reopen {
    /// The window is on screen: macOS brings the app forward by itself.
    Nothing,
    /// Closed or minimised: show it and give it the keyboard.
    Show,
    /// Wallpaper mode: bring the wallpaper up for interaction, as the menu bar
    /// icon does.
    Raise,
    /// Wallpaper mode with the window hidden: show it, then bring it up.
    ShowAndRaise,
}

/// macOS counts a hidden window and a minimised one alike as not visible.
fn reopen(has_visible_windows: bool, wallpaper_on: bool) -> Reopen {
    match (has_visible_windows, wallpaper_on) {
        (true, false) => Reopen::Nothing,
        (false, false) => Reopen::Show,
        (true, true) => Reopen::Raise,
        (false, true) => Reopen::ShowAndRaise,
    }
}

/// The close button only hides the window (`on_window_event` in `run`), so
/// this is what brings it back.
fn bring_window_back(app: &tauri::AppHandle, has_visible_windows: bool) {
    let Some(window) = app.get_webview_window("main") else { return };
    let step = reopen(has_visible_windows, wallpaper::is_active());
    if matches!(step, Reopen::Show | Reopen::ShowAndRaise) {
        let _ = window.unminimize();
        let _ = window.show();
    }
    match step {
        Reopen::Nothing => {}
        Reopen::Show => {
            let _ = window.set_focus();
        }
        Reopen::Raise | Reopen::ShowAndRaise => {
            if let Err(e) = wallpaper::raise_for_interaction(app) {
                log::warn!("Failed to raise wallpaper from the Dock: {}", e);
            }
        }
    }
}

/// Escape a message for use inside an AppleScript string literal. A literal
/// cannot span lines, so newlines become the `\n` escape rather than real ones.
fn applescript_escape(message: &str) -> String {
    message
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
}

/// Show a blocking native alert for a failure that happens before any window
/// exists. Nothing else on that path is visible to a user running a packaged
/// .app, where stderr goes nowhere they will ever look.
fn show_fatal_error(message: &str) {
    let script = format!(
        "display dialog \"{}\" with title \"JARVIS\" buttons {{\"Quit\"}} default button 1 with icon stop",
        applescript_escape(message)
    );
    if let Err(e) = std::process::Command::new("osascript")
        .arg("-e")
        .arg(&script)
        .status()
    {
        log::error!("Could not display the fatal error dialog: {}", e);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The fatal-error dialog is the only thing a user sees when the database
    /// will not open. A quote or a newline in the sqlite error message must not
    /// break the script and take the message down with it.
    #[test]
    fn fatal_error_messages_survive_applescript_quoting() {
        let escaped = applescript_escape("file is not a \"database\"\nC:\\path");
        assert_eq!(escaped, "file is not a \\\"database\\\"\\nC:\\\\path");
        assert!(!escaped.contains('\n'), "a literal newline would break the script");
    }

    /// The shipped .app is hardened-runtime, so an empty entitlement set means
    /// macOS never shows the microphone prompt and voice captures silence. The
    /// bundle must point at the entitlements file, and that file must carry the
    /// microphone and Apple Events entitlements; Info.plist must explain the
    /// Apple Events use or the automation prompt is denied without being shown.
    #[test]
    fn release_bundle_carries_the_microphone_entitlement() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("tauri.conf.json is valid JSON");
        assert_eq!(
            conf["bundle"]["macOS"]["entitlements"],
            "Entitlements.plist",
            "bundle.macOS.entitlements must point at the entitlements file"
        );

        let entitlements = include_str!("../Entitlements.plist");
        assert!(
            entitlements.contains("com.apple.security.device.audio-input"),
            "Entitlements.plist must carry the microphone entitlement"
        );
        assert!(
            entitlements.contains("com.apple.security.automation.apple-events"),
            "Entitlements.plist must carry the Apple Events entitlement"
        );

        let info_plist = include_str!("../Info.plist");
        assert!(
            info_plist.contains("NSAppleEventsUsageDescription"),
            "Info.plist must declare why JARVIS sends Apple Events"
        );
    }

    /// `stop_speaking` used to exist only in an old git stash: the frontend
    /// called `invoke("stop_speaking")` (`src/lib/commands.ts`) against a
    /// command that was neither implemented nor registered, so Escape did
    /// nothing. A `pub fn` left out of `generate_handler!` still compiles
    /// clean -- it is public API surface on this lib crate, not dead code --
    /// so the compiler cannot catch a dropped registration; this checks the
    /// wiring as a property of the source text instead, the same way
    /// `settings_page_offers_the_same_model_ids_as_gemini_rs` in
    /// `ai/gemini.rs` guards a fact the compiler has no way to see.
    #[test]
    fn stop_speaking_is_registered() {
        let lib_rs = include_str!("lib.rs");
        let handler_start = lib_rs
            .find("tauri::generate_handler![")
            .expect("generate_handler! block must exist in lib.rs");
        // Stop at the macro's own closing bracket. Left unbounded the slice ran
        // to end of file and swallowed this test's own source, so the assertion
        // message below matched itself and the test could never fail.
        let handler_len = lib_rs[handler_start..]
            .find(']')
            .expect("generate_handler! block must be closed");
        let handler_block = &lib_rs[handler_start..handler_start + handler_len];
        assert!(
            handler_block.contains("voice::commands::stop_speaking"),
            "voice::commands::stop_speaking must be registered in generate_handler!"
        );
    }

    #[test]
    fn account_commands_are_registered() {
        let lib_rs = include_str!("lib.rs");
        let handler_start = lib_rs
            .find("tauri::generate_handler![")
            .expect("generate_handler! block must exist in lib.rs");
        let handler_len = lib_rs[handler_start..]
            .find(']')
            .expect("generate_handler! block must be closed");
        let handler_block = &lib_rs[handler_start..handler_start + handler_len];
        for command in [
            "commands::account::account_status",
            "commands::account::account_sign_in",
            "commands::account::account_cancel_sign_in",
            "commands::account::account_sign_out",
            "commands::account::pro_paused",
            "commands::ai_choice::jarvis_ai_status",
            "commands::ai_choice::jarvis_ai_in_build",
            "commands::payments::payments_start_topup",
            "commands::payments::jarvis_ai_usage",
            "commands::payments::jarvis_ai_billing_history",
            "commands::payments::jarvis_ai_request_access",
        ] {
            assert!(handler_block.contains(command), "{command} must be registered in generate_handler!");
        }
    }

    /// The update toast is the only way to update JARVIS; an unregistered
    /// command would leave every user on the version they have.
    #[test]
    fn update_commands_are_registered() {
        let lib_rs = include_str!("lib.rs");
        let handler_start = lib_rs.find("tauri::generate_handler![").expect("generate_handler! block must exist in lib.rs");
        let handler_len = lib_rs[handler_start..].find(']').expect("generate_handler! block must be closed");
        let handler_block = &lib_rs[handler_start..handler_start + handler_len];
        for command in ["commands::update::update_check", "commands::update::update_download", "commands::update::update_install"] {
            assert!(handler_block.contains(command), "{command} must be registered in generate_handler!");
        }
    }

    /// The body of `run`, without the rest of the file: these tests quote the
    /// lines they look for, and must not find them in themselves.
    fn run_body() -> &'static str {
        include_str!("lib.rs").split_once("pub fn run() {").expect("run exists").1.split_once("\n}\n").expect("run ends").0
    }

    /// The close button hides the window and JARVIS keeps running, so a click
    /// on the Dock icon has to bring the window back. `Builder::run` installs
    /// an event callback that does nothing: the click reached no code, and the
    /// window stayed hidden until the user found the menu bar icon.
    #[test]
    fn a_dock_click_brings_the_window_back() {
        let run = run_body();
        assert!(!run.contains(".run(tauri::generate_context!())"), "Builder::run drops every run event, the Dock click included");
        assert!(
            run.contains("tauri::RunEvent::Reopen { has_visible_windows, .. } => bring_window_back(app, has_visible_windows),"),
            "the Dock click must reach bring_window_back"
        );

        assert_eq!(reopen(false, false), Reopen::Show, "closed or minimised");
        assert_eq!(reopen(true, false), Reopen::Nothing, "already on screen: macOS brings the app forward");
        assert_eq!(reopen(true, true), Reopen::Raise, "wallpaper mode: as the menu bar icon does");
        assert_eq!(reopen(false, true), Reopen::ShowAndRaise);
    }

    /// A global shortcut is taken from every other app on the Mac. JARVIS took
    /// Cmd+Shift+W at every launch and kept it until it quit, also for the
    /// many users who never turn wallpaper mode on, the only thing it is for.
    #[test]
    fn cmd_shift_w_is_held_only_while_wallpaper_mode_is_on() {
        assert!(!run_body().contains("on_shortcut("), "launching JARVIS must not take the shortcut");

        assert_eq!(wallpaper_shortcut_change(true, false), Some(true), "wallpaper mode turned on: take it");
        assert_eq!(wallpaper_shortcut_change(false, true), Some(false), "turned off: give it back");
        assert_eq!(wallpaper_shortcut_change(true, true), None);
        assert_eq!(wallpaper_shortcut_change(false, false), None);

        // Wallpaper mode is turned on in one place and off in one, and the
        // shortcut follows it in both.
        let wallpaper_rs = include_str!("wallpaper.rs");
        let changes: Vec<&str> = wallpaper_rs.split("WALLPAPER_ACTIVE.store(").skip(1).collect();
        assert_eq!(changes.len(), 2, "wallpaper mode is turned on in one place and off in one");
        for after in changes {
            let rest_of_function = after.split_once("\n}\n").expect("the function ends").0;
            assert!(rest_of_function.contains("crate::sync_wallpaper_shortcut(app_handle);"), "the shortcut must follow wallpaper mode");
        }
        // The shortcut's own handler raises and lowers the wallpaper, and the
        // plugin calls it with its lock held: asking the plugin anything on
        // that path would wait on that lock for ever, on the main thread.
        for function in ["fn emit_wallpaper_state(", "pub fn raise_for_interaction(", "pub fn lower_to_background("] {
            let body = wallpaper_rs.split_once(function).expect(function).1.split_once("\n}\n").expect("it ends").0;
            assert!(!body.contains("sync_wallpaper_shortcut"), "{function} runs inside the shortcut's handler");
        }
    }
}
