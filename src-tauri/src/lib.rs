pub mod commands;
pub mod db;
pub mod git;
pub mod i18n;
pub mod tray;

use std::sync::Arc;

use tauri::Manager;

use crate::db::Database;
use crate::git::GitService;
use crate::i18n::LocaleState;
use crate::tray::DesktopBehavior;

pub struct AppState {
    pub db: Database,
    pub git: GitService,
    pub desktop_behavior: DesktopBehavior,
    pub locale: Arc<LocaleState>,
    pub app_name: String,
    pub app_version: String,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("Failed to resolve app data directory: {e}"))?;
            let db_path = data_dir.join("monogit.sqlite");
            let mut db = Database::open(&db_path)?;
            let locale = Arc::new(LocaleState::from_db(&db));
            db.set_locale_state(locale.clone());
            let desktop_behavior = DesktopBehavior::from_db(&db);
            let pkg = app.package_info();
            let app_name = app
                .config()
                .product_name
                .clone()
                .unwrap_or_else(|| pkg.name.clone());

            app.manage(AppState {
                db,
                git: GitService::with_locale(locale.clone()),
                desktop_behavior,
                locale,
                app_name,
                app_version: pkg.version.to_string(),
            });

            tray::init_tray(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == tray::MAIN_WINDOW_LABEL {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    tray::handle_main_window_close_requested(window.app_handle(), api);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::set_app_locale,
            commands::kv_get,
            commands::kv_set,
            commands::kv_get_all,
            commands::kv_delete,
            commands::git_environment,
            commands::repo_list,
            commands::repo_add,
            commands::repo_remove,
            commands::repo_status,
            commands::repo_diff_file,
            commands::repo_stage,
            commands::repo_unstage,
            commands::repo_discard,
            commands::repo_apply_hunk,
            commands::repo_commit,
        ])
        .build(tauri::generate_context!())
        .expect("构建 MonoGit 桌面应用失败")
        .run(|app_handle, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                tray::show_main_window(app_handle);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app_handle, event);
        });
}
