pub mod cache;
pub mod cli;
pub mod commands;
pub mod db;
pub mod external_tools;
pub mod git;
pub mod i18n;
pub mod runner;
pub mod tray;
pub mod updater;

use std::path::Path;
use std::sync::{Arc, Mutex};

use tauri::{Emitter, Manager};

use crate::cache::CacheScanManager;
use crate::db::Database;
use crate::git::auto_fetch::AutoFetchManager;
use crate::git::remote::CloneManager;
use crate::git::watcher::RepoWatcher;
use crate::git::GitService;
use crate::i18n::LocaleState;
use crate::runner::RunManager;
use crate::tray::DesktopBehavior;
use crate::updater::UpdateManager;

pub struct AppState {
    pub db: Database,
    pub git: GitService,
    pub watcher: RepoWatcher,
    pub auto_fetch: AutoFetchManager,
    pub clone_manager: CloneManager,
    pub runner: RunManager,
    pub cache_scanner: CacheScanManager,
    pub desktop_behavior: DesktopBehavior,
    pub updater: UpdateManager,
    pub locale: Arc<LocaleState>,
    pub pending_cli_paths: Mutex<Vec<String>>,
    pub app_name: String,
    pub app_version: String,
}

fn has_configured_updater(config: &tauri::Config) -> bool {
    let Some(val) = config.plugins.0.get("updater") else {
        return false;
    };
    // 在 .app 外运行时，更新插件会把可执行文件的父目录当作安装目标。
    #[cfg(target_os = "macos")]
    if !std::env::current_exe().is_ok_and(|exe| {
        exe.parent().is_some_and(|dir| dir.ends_with("Contents/MacOS"))
            && exe.ancestors().nth(3).and_then(Path::extension) == Some("app".as_ref())
    }) {
        return false;
    }
    let pubkey_ok = val
        .get("pubkey")
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.trim().is_empty());
    let endpoints_ok = val
        .get("endpoints")
        .and_then(|v| v.as_array())
        .is_some_and(|a| !a.is_empty());
    pubkey_ok && endpoints_ok
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .max_blocking_threads(16)
        .enable_all()
        .build()
        .expect("初始化 Tokio 异步运行时失败");
    tauri::async_runtime::set(_runtime.handle().clone());

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            let paths = cli::extract_cli_paths_from_args(&argv, Some(Path::new(&cwd)));
            tray::show_main_window(app);
            if !paths.is_empty() {
                let _ = app.emit_to(tray::MAIN_WINDOW_LABEL, cli::CLI_OPEN_PATHS_EVENT, paths);
            }
        }))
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

            let raw_args: Vec<String> = std::env::args().collect();
            let current_dir = std::env::current_dir().ok();
            let startup_cli_paths =
                cli::extract_cli_paths_from_args(&raw_args, current_dir.as_deref());

            let updater_plugin_enabled = has_configured_updater(app.config());
            if updater_plugin_enabled {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }

            let cache_dir = data_dir.join("run-cache");
            let auto_fetch = AutoFetchManager::from_db(&db);
            auto_fetch.start(app.handle().clone(), GitService::with_locale(locale.clone()));
            app.manage(AppState {
                db,
                git: GitService::with_locale(locale.clone()),
                watcher: RepoWatcher::new(),
                auto_fetch,
                clone_manager: CloneManager::new(),
                runner: RunManager::new(cache_dir),
                cache_scanner: CacheScanManager::new(),
                desktop_behavior,
                updater: UpdateManager::new(updater_plugin_enabled),
                locale,
                pending_cli_paths: Mutex::new(startup_cli_paths),
                app_name,
                app_version: pkg.version.to_string(),
            });

            tray::init_app_menu(app)?;
            tray::init_tray(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == tray::MAIN_WINDOW_LABEL {
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        tray::handle_main_window_close_requested(window.app_handle(), api);
                    }
                    tauri::WindowEvent::Focused(focused) => {
                        if let Some(state) = window.app_handle().try_state::<AppState>() {
                            let visible = *focused
                                || (window.is_visible().unwrap_or(true)
                                    && !window.is_minimized().unwrap_or(false));
                            if *focused {
                                state
                                    .watcher
                                    .set_window_focused(window.app_handle(), true);
                            } else {
                                state
                                    .watcher
                                    .set_window_focused(window.app_handle(), false);
                                state
                                    .watcher
                                    .set_window_visible(window.app_handle(), visible);
                            }
                            state.auto_fetch.set_window_visible(visible);
                        }
                    }
                    tauri::WindowEvent::Resized(_) => {
                        if let Some(state) = window.app_handle().try_state::<AppState>() {
                            let visible = window.is_visible().unwrap_or(true)
                                && !window.is_minimized().unwrap_or(false);
                            state
                                .watcher
                                .set_window_visible(window.app_handle(), visible);
                            state.auto_fetch.set_window_visible(visible);
                        }
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::set_app_locale,
            commands::set_tray_settings_accelerator,
            commands::kv_get,
            commands::kv_set,
            commands::kv_get_all,
            commands::kv_delete,
            commands::git_environment,
            commands::repo_list,
            commands::repo_add,
            commands::repo_scan_folder,
            commands::repo_scan_sourcetree,
            commands::repo_import_batch,
            commands::repo_remove,
            commands::repo_relocate,
            commands::repo_suggest_relocate_dir,
            commands::repo_set_pinned,
            commands::repo_set_platform,
            commands::repo_detect_platforms,
            commands::repo_group_list,
            commands::repo_group_create,
            commands::repo_group_rename,
            commands::repo_group_toggle_collapse,
            commands::repo_group_delete,
            commands::repo_reorder,
            commands::repo_status,
            commands::repo_status_summary,
            commands::repo_diff_file,
            commands::repo_file_blob,
            commands::repo_file_lines_range,
            commands::repo_stage,
            commands::repo_unstage,
            commands::repo_discard,
            commands::repo_apply_hunk,
            commands::repo_commit,
            commands::repo_commit_amend,
            commands::repo_undo_last_commit,
            commands::repo_reset_preview,
            commands::repo_reset,
            commands::repo_revert,
            commands::repo_revert_abort,
            commands::repo_cherry_pick,
            commands::repo_cherry_pick_abort,
            commands::repo_rebase_preview,
            commands::repo_rebase,
            commands::repo_rebase_continue,
            commands::repo_rebase_skip,
            commands::repo_rebase_abort,
            commands::repo_interactive_rebase_preview,
            commands::repo_interactive_rebase,
            commands::repo_log_page,
            commands::repo_log_search,
            commands::repo_code_stats,
            commands::repo_activity_heatmap,
            commands::overview_global_insights,
            commands::overview_day_commits,
            commands::repo_bloat_radar,
            commands::repo_file_history,
            commands::repo_file_at_commit,
            commands::repo_restore_file_from_commit,
            commands::repo_file_blame,
            commands::repo_commit_files,
            commands::repo_commit_diff_file,
            commands::repo_branches,
            commands::repo_checkout,
            commands::repo_create_branch,
            commands::repo_rename_branch,
            commands::repo_delete_branch,
            commands::repo_checkout_remote_branch,
            commands::repo_delete_remote_branch,
            commands::repo_push_branch,
            commands::repo_push_branches,
            commands::repo_checkout_commit,
            commands::repo_merge,
            commands::repo_merge_preview,
            commands::repo_merge_candidates,
            commands::repo_resolve_conflict,
            commands::repo_read_conflict_blocks,
            commands::repo_write_resolved_file,
            commands::detect_external_tools,
            commands::open_in_external_editor,
            commands::open_in_terminal,
            commands::repo_merge_abort,
            commands::repo_fetch,
            commands::repo_pull,
            commands::repo_push,
            commands::repo_stash_list,
            commands::repo_stash_push,
            commands::repo_stash_apply,
            commands::repo_stash_pop,
            commands::repo_stash_drop,
            commands::repo_stash_clear,
            commands::repo_stash_branch,
            commands::repo_stash_files,
            commands::repo_stash_diff_file,
            commands::repo_stash_restore_file,
            commands::repo_watch_start,
            commands::repo_watch_stop,
            commands::repo_auto_fetch_set_targets,
            commands::repo_auto_fetch_set_paused,
            commands::repo_worktrees,
            commands::repo_worktree_add,
            commands::repo_worktree_remove,
            commands::repo_worktree_lock,
            commands::repo_worktree_unlock,
            commands::repo_worktree_merge_and_cleanup,
            commands::repo_worktree_prune,
            commands::repo_tags,
            commands::repo_create_tag,
            commands::repo_delete_tag,
            commands::repo_push_tag,
            commands::repo_push_tags,
            commands::repo_delete_remote_tag,
            commands::repo_commit_detail,
            commands::repo_remotes,
            commands::repo_remote_add,
            commands::repo_remote_update,
            commands::repo_remote_remove,
            commands::repo_remote_probe,
            commands::repo_clone_check_path,
            commands::repo_clone_start,
            commands::repo_clone_cancel,
            commands::default_clone_dir,
            commands::repo_init_check_path,
            commands::repo_init,
            commands::repo_gitignore_preview,
            commands::repo_gitignore_append,
            commands::repo_gitignore_undo,
            commands::repo_compare_summary,
            commands::repo_compare_diff_file,
            commands::repo_reflog,
            commands::repo_git_config_get,
            commands::repo_git_config_set,
            commands::repo_get_raw_diff,
            commands::repo_export_patch,
            commands::repo_apply_patch_preview,
            commands::repo_apply_patch,
            commands::open_in_native_ide,
            commands::run_inspect_project,
            commands::run_list_devices,
            commands::run_start,
            commands::run_stop,
            commands::run_list_sessions,
            commands::run_get_logs,
            commands::run_remove_session,
            commands::run_clear_sessions,
            commands::run_stop_device_app,
            commands::run_shutdown_emulator,
            commands::run_sync_worktree_files,
            commands::run_cache_stats,
            commands::run_cache_clear,
            commands::cache_scan_repo,
            commands::cache_scan_overview,
            commands::cache_scan_cancel,
            commands::cache_clean_items,
            commands::cache_scan_global,
            commands::cache_clean_global,
            commands::cache_git_gc,
            commands::repo_classify_paths,
            commands::take_pending_cli_paths,
            commands::cli_tool_status,
            commands::cli_tool_install,
            commands::cli_tool_uninstall,
            commands::app_check_update,
            commands::app_download_update,
            commands::app_cancel_update_download,
            commands::app_install_and_relaunch,
        ])
        .build(tauri::generate_context!())
        .expect("构建 MonoGit 桌面应用失败")
        .run(|app_handle, event| {
            match event {
                #[cfg(target_os = "macos")]
                tauri::RunEvent::Reopen { .. } => {
                    tray::show_main_window(app_handle);
                }
                tauri::RunEvent::Exit => {
                    if let Some(state) = app_handle.try_state::<AppState>() {
                        state.auto_fetch.stop();
                        state.runner.stop_all();
                    }
                }
                _ => {}
            }
        });
}
