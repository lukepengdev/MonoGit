use std::collections::HashMap;
use std::path::Path;

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::db::{KvEntry, RepoRecord};
use crate::git::diff::FileDiff;
use crate::git::status::RepoStatus;
use crate::git::{CommitResult, GitEnvironment, HunkAction};
use crate::i18n::{pick, LocaleState, KEY_LOCALE};
use crate::tray;
use crate::AppState;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub db_path: String,
    pub data_dir: String,
}

#[tauri::command]
pub fn app_info(state: State<'_, AppState>) -> AppInfo {
    AppInfo {
        name: state.app_name.clone(),
        version: state.app_version.clone(),
        db_path: state.db.db_path().to_string(),
        data_dir: state.db.data_dir().to_string(),
    }
}

#[tauri::command]
pub fn set_app_locale(
    app: AppHandle,
    state: State<'_, AppState>,
    locale: String,
) -> Result<(), String> {
    let parsed = LocaleState::parse_locale(&locale).ok_or_else(|| {
        pick(
            state.locale.current(),
            "不支持的语言代码",
            "Unsupported locale code",
        )
        .to_string()
    })?;
    state.locale.set(parsed);
    tray::update_tray_locale(&app, parsed);
    Ok(())
}

#[tauri::command]
pub fn kv_get(state: State<'_, AppState>, key: String) -> Result<Option<KvEntry>, String> {
    state
        .db
        .kv_get(&key)
        .map_err(|e| e.to_localized_string(state.locale.current()))
}

#[tauri::command]
pub fn kv_set(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
    value: String,
    is_raw: bool,
) -> Result<(), String> {
    state
        .db
        .kv_set(&key, &value, is_raw)
        .map_err(|e| e.to_localized_string(state.locale.current()))?;
    state.desktop_behavior.sync_kv(&key, Some(&value));
    if key == KEY_LOCALE {
        state.locale.sync_kv(&key, Some(&value));
        tray::update_tray_locale(&app, state.locale.current());
    }
    Ok(())
}

#[tauri::command]
pub fn kv_get_all(state: State<'_, AppState>) -> Result<HashMap<String, KvEntry>, String> {
    state
        .db
        .kv_get_all()
        .map_err(|e| e.to_localized_string(state.locale.current()))
}

#[tauri::command]
pub fn kv_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    key: String,
) -> Result<(), String> {
    state
        .db
        .kv_delete(&key)
        .map_err(|e| e.to_localized_string(state.locale.current()))?;
    state.desktop_behavior.sync_kv(&key, None);
    if key == KEY_LOCALE {
        state.locale.sync_kv(&key, None);
        tray::update_tray_locale(&app, state.locale.current());
    }
    Ok(())
}

#[tauri::command]
pub async fn git_environment(state: State<'_, AppState>) -> Result<GitEnvironment, String> {
    Ok(state.git.check_environment().await)
}

#[tauri::command]
pub fn repo_list(state: State<'_, AppState>) -> Result<Vec<RepoRecord>, String> {
    state
        .db
        .repo_list()
        .map_err(|e| e.to_localized_string(state.locale.current()))
}

#[tauri::command]
pub async fn repo_add(state: State<'_, AppState>, path: String) -> Result<RepoRecord, String> {
    let inspection = state.git.inspect_repo(Path::new(path.trim())).await?;
    state
        .db
        .repo_upsert(
            &inspection.root_path,
            &inspection.name,
            &inspection.head_label,
        )
        .map_err(|e| e.to_localized_string(state.locale.current()))
}

#[tauri::command]
pub fn repo_remove(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state
        .db
        .repo_remove(&id)
        .map_err(|e| e.to_localized_string(state.locale.current()))
}

#[tauri::command]
pub async fn repo_status(state: State<'_, AppState>, path: String) -> Result<RepoStatus, String> {
    let trimmed = path.trim();
    let status = state.git.status(Path::new(trimmed)).await?;
    if !status.branch.is_empty() {
        let _ = state.db.repo_update_head(trimmed, &status.branch);
    }
    Ok(status)
}

#[tauri::command]
pub async fn repo_diff_file(
    state: State<'_, AppState>,
    path: String,
    file_path: String,
    staged: bool,
    is_untracked: bool,
) -> Result<FileDiff, String> {
    state
        .git
        .diff_file(Path::new(path.trim()), &file_path, staged, is_untracked)
        .await
}

#[tauri::command]
pub async fn repo_stage(
    state: State<'_, AppState>,
    path: String,
    paths: Vec<String>,
) -> Result<(), String> {
    state
        .git
        .stage_paths(Path::new(path.trim()), &paths)
        .await
}

#[tauri::command]
pub async fn repo_unstage(
    state: State<'_, AppState>,
    path: String,
    paths: Vec<String>,
) -> Result<(), String> {
    state
        .git
        .unstage_paths(Path::new(path.trim()), &paths)
        .await
}

#[tauri::command]
pub async fn repo_discard(
    state: State<'_, AppState>,
    path: String,
    tracked_paths: Vec<String>,
    untracked_paths: Vec<String>,
) -> Result<(), String> {
    state
        .git
        .discard_paths(Path::new(path.trim()), &tracked_paths, &untracked_paths)
        .await
}

#[tauri::command]
pub async fn repo_apply_hunk(
    state: State<'_, AppState>,
    path: String,
    file_header: String,
    hunk_raw_patch: String,
    action: String,
) -> Result<(), String> {
    let parsed_action = HunkAction::parse(&action).ok_or_else(|| {
        pick(
            state.locale.current(),
            "不支持的 Hunk 操作类型",
            "Unsupported hunk action",
        )
        .to_string()
    })?;
    state
        .git
        .apply_hunk(
            Path::new(path.trim()),
            &file_header,
            &hunk_raw_patch,
            parsed_action,
        )
        .await
}

#[tauri::command]
pub async fn repo_commit(
    state: State<'_, AppState>,
    path: String,
    message: String,
) -> Result<CommitResult, String> {
    let trimmed = path.trim();
    let res = state.git.commit(Path::new(trimmed), &message).await?;
    if !res.branch.is_empty() {
        let _ = state.db.repo_update_head(trimmed, &res.branch);
    }
    Ok(res)
}
