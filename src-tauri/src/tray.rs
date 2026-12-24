use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Manager,
};

pub fn create_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let show = MenuItem::with_id(app, "show", "Show JARVIS", true, None::<&str>)?;
    let wallpaper = MenuItem::with_id(app, "wallpaper", "Toggle Wallpaper", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &wallpaper, &quit])?;

    TrayIconBuilder::new()
        .icon(app.default_window_icon().unwrap().clone())
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if crate::wallpaper::is_active() {
                    let _ = crate::wallpaper::raise_for_interaction(app);
                } else {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            }
            "wallpaper" => {
                match crate::wallpaper::toggle_wallpaper(app.clone()) {
                    Ok(active) => {
                        let db = app.state::<std::sync::Arc<crate::db::Database>>();
                        if let Err(e) = remember_wallpaper_mode(&db, active) {
                            log::warn!("Wallpaper mode choice not saved: {}", e);
                        }
                    }
                    Err(e) => {
                        log::error!("Failed to toggle wallpaper: {}", e);
                    }
                }
            }
            "quit" => {
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click { .. } = event {
                let app = tray.app_handle();
                if crate::wallpaper::is_active() {
                    let _ = crate::wallpaper::raise_for_interaction(app);
                } else {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            }
        })
        .build(app)?;
    Ok(())
}

/// Saves the menu's Toggle Wallpaper choice where Settings saves its switch,
/// which is what the next launch reads (lib.rs). Unsaved, wallpaper mode
/// turned off here came back at the next launch, as a window that clicks
/// pass through.
fn remember_wallpaper_mode(db: &crate::db::Database, on: bool) -> Result<(), String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO user_preferences (key, value, updated_at) VALUES ('wallpaper_mode_enabled', ?1, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = ?1, updated_at = datetime('now')",
        rusqlite::params![on.to_string()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::remember_wallpaper_mode;

    /// The question lib.rs asks at launch, with its own query.
    fn next_launch_is_wallpaper(db: &crate::db::Database) -> bool {
        let lib_rs = include_str!("lib.rs");
        let query = "SELECT value FROM user_preferences WHERE key = 'wallpaper_mode_enabled'";
        assert!(lib_rs.contains(query), "lib.rs reads the saved wallpaper mode with this query");
        let conn = db.conn.lock().unwrap();
        conn.query_row(query, [], |row| row.get::<_, String>(0)).unwrap_or_else(|_| "false".to_string()) == "true"
    }

    #[test]
    fn the_menu_choice_is_what_the_next_launch_reads() {
        let db = crate::db::test_database();
        assert!(!next_launch_is_wallpaper(&db));
        remember_wallpaper_mode(&db, true).unwrap();
        assert!(next_launch_is_wallpaper(&db));
        // Turned on in Settings, then off from the menu: off is what stays.
        remember_wallpaper_mode(&db, false).unwrap();
        assert!(!next_launch_is_wallpaper(&db), "the next launch must not come back as a wallpaper");
    }

    /// Toggle Wallpaper changed the mode and saved nothing.
    #[test]
    fn toggle_wallpaper_saves_its_choice() {
        let menu = include_str!("tray.rs").split_once("\"wallpaper\" => {").expect("the menu item").1.split_once("\"quit\" => {").expect("the next item").0;
        assert!(menu.contains("Ok(active) =>") && menu.contains("remember_wallpaper_mode(&db, active)"), "{menu}");
    }
}
