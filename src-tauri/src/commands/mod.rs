use std::collections::HashMap;
use std::path::Path;

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::db::{KvEntry, RepoGroupRecord, RepoOrderItem, RepoRecord};
use crate::git::blob::BlobSource;
use crate::git::branch::{
    BranchInfo, ConflictResolution, MergePreview, MergeResult, MergeStrategy, PushBranchesResult,
    SyncResult,
};
use crate::git::diff::FileDiff;
use crate::git::log::{CommitFileChange, CommitLogPage, CommitSummary};
use crate::git::stash::StashEntry;
use crate::git::status::{RepoStatus, RepoStatusSummary};
use crate::git::tag::TagInfo;
use crate::git::worktree::WorktreeInfo;
use crate::git::{CommitResult, GitEnvironment, HunkAction, MAX_STATUS_SUMMARY_PATHS};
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
pub fn set_tray_settings_accelerator(
    app: AppHandle,
    accelerator: Option<String>,
) -> Result<(), String> {
    tray::update_tray_settings_accelerator(&app, accelerator.as_deref());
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
pub async fn repo_add(
    state: State<'_, AppState>,
    path: String,
    group_id: Option<String>,
) -> Result<RepoRecord, String> {
    let inspection = state.git.inspect_repo(Path::new(path.trim())).await?;
    state
        .db
        .repo_upsert_in_group(
            &inspection.root_path,
            &inspection.name,
            &inspection.head_label,
            group_id.as_deref(),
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
pub fn repo_set_pinned(
    state: State<'_, AppState>,
    id: String,
    pinned: bool,
) -> Result<RepoRecord, String> {
    state
        .db
        .repo_set_pinned(&id, pinned)
        .map_err(|e| e.to_localized_string(state.locale.current()))
}

#[tauri::command]
pub fn repo_group_list(state: State<'_, AppState>) -> Result<Vec<RepoGroupRecord>, String> {
    state
        .db
        .repo_group_list()
        .map_err(|e| e.to_localized_string(state.locale.current()))
}

#[tauri::command]
pub fn repo_group_create(
    state: State<'_, AppState>,
    name: String,
) -> Result<RepoGroupRecord, String> {
    state
        .db
        .repo_group_create(&name)
        .map_err(|e| e.to_localized_string(state.locale.current()))
}

#[tauri::command]
pub fn repo_group_rename(
    state: State<'_, AppState>,
    id: String,
    name: String,
) -> Result<RepoGroupRecord, String> {
    state
        .db
        .repo_group_rename(&id, &name)
        .map_err(|e| e.to_localized_string(state.locale.current()))
}

#[tauri::command]
pub fn repo_group_toggle_collapse(
    state: State<'_, AppState>,
    id: String,
    collapsed: bool,
) -> Result<(), String> {
    state
        .db
        .repo_group_toggle_collapse(&id, collapsed)
        .map_err(|e| e.to_localized_string(state.locale.current()))
}

#[tauri::command]
pub fn repo_group_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state
        .db
        .repo_group_delete(&id)
        .map_err(|e| e.to_localized_string(state.locale.current()))
}

#[tauri::command]
pub fn repo_reorder(
    state: State<'_, AppState>,
    group_ids: Vec<String>,
    repo_orders: Vec<RepoOrderItem>,
) -> Result<(), String> {
    state
        .db
        .repo_reorder(&group_ids, &repo_orders)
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
pub async fn repo_status_summary(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<Vec<RepoStatusSummary>, String> {
    let limited: Vec<String> = paths.into_iter().take(MAX_STATUS_SUMMARY_PATHS).collect();
    let summaries = state.git.status_summaries(&limited).await;
    for summary in summaries.iter().filter(|s| s.error.is_none()) {
        if let Some(branch) = summary.branch.as_deref() {
            let _ = state.db.repo_update_head(&summary.path, branch);
        }
    }
    Ok(summaries)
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

/// 以原始字节返回指定来源的文件内容（前端接收为 ArrayBuffer，用于图片预览）。
#[tauri::command]
pub async fn repo_file_blob(
    state: State<'_, AppState>,
    path: String,
    file_path: String,
    source: String,
    hash: Option<String>,
) -> Result<tauri::ipc::Response, String> {
    let parsed = BlobSource::parse(&source, hash.as_deref()).ok_or_else(|| {
        pick(
            state.locale.current(),
            "不支持的文件来源",
            "Unsupported file source",
        )
        .to_string()
    })?;
    let bytes = state
        .git
        .read_blob(Path::new(path.trim()), &file_path, &parsed)
        .await?;
    Ok(tauri::ipc::Response::new(bytes))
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

#[tauri::command]
pub async fn repo_log_page(
    state: State<'_, AppState>,
    path: String,
    skip: u32,
    limit: u32,
    current_only: Option<bool>,
) -> Result<CommitLogPage, String> {
    state
        .git
        .log_page(
            Path::new(path.trim()),
            skip,
            limit,
            current_only.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub async fn repo_commit_files(
    state: State<'_, AppState>,
    path: String,
    hash: String,
) -> Result<Vec<CommitFileChange>, String> {
    state
        .git
        .commit_files(Path::new(path.trim()), &hash)
        .await
}

#[tauri::command]
pub async fn repo_commit_diff_file(
    state: State<'_, AppState>,
    path: String,
    hash: String,
    file_path: String,
) -> Result<FileDiff, String> {
    state
        .git
        .commit_diff_file(Path::new(path.trim()), &hash, &file_path)
        .await
}

#[tauri::command]
pub async fn repo_branches(
    state: State<'_, AppState>,
    path: String,
) -> Result<Vec<BranchInfo>, String> {
    state.git.list_branches(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_checkout(
    state: State<'_, AppState>,
    path: String,
    branch: String,
) -> Result<(), String> {
    let trimmed = path.trim();
    let trimmed_branch = branch.trim();
    state
        .git
        .checkout_branch(Path::new(trimmed), trimmed_branch)
        .await?;
    let _ = state.db.repo_update_head(trimmed, trimmed_branch);
    Ok(())
}

#[tauri::command]
pub async fn repo_create_branch(
    state: State<'_, AppState>,
    path: String,
    name: String,
    start_point: Option<String>,
    checkout: Option<bool>,
) -> Result<(), String> {
    let trimmed = path.trim();
    let trimmed_name = name.trim();
    let should_checkout = checkout.unwrap_or(true);
    state
        .git
        .create_branch(
            Path::new(trimmed),
            trimmed_name,
            start_point.as_deref(),
            should_checkout,
        )
        .await?;
    if should_checkout {
        let _ = state.db.repo_update_head(trimmed, trimmed_name);
    }
    Ok(())
}

#[tauri::command]
pub async fn repo_rename_branch(
    state: State<'_, AppState>,
    path: String,
    old_name: String,
    new_name: String,
) -> Result<(), String> {
    let trimmed = path.trim();
    let old_trimmed = old_name.trim();
    let new_trimmed = new_name.trim();
    state
        .git
        .rename_branch(Path::new(trimmed), old_trimmed, new_trimmed)
        .await?;
    if let Ok(status) = state.git.status(Path::new(trimmed)).await {
        if !status.branch.is_empty() {
            let _ = state.db.repo_update_head(trimmed, &status.branch);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn repo_delete_branch(
    state: State<'_, AppState>,
    path: String,
    name: String,
    force: bool,
) -> Result<(), String> {
    state
        .git
        .delete_branch(Path::new(path.trim()), &name, force)
        .await
}

#[tauri::command]
pub async fn repo_checkout_remote_branch(
    state: State<'_, AppState>,
    path: String,
    remote_branch: String,
    local_name: Option<String>,
) -> Result<String, String> {
    let trimmed = path.trim();
    let checked = state
        .git
        .checkout_remote_branch(Path::new(trimmed), &remote_branch, local_name.as_deref())
        .await?;
    let _ = state.db.repo_update_head(trimmed, &checked);
    Ok(checked)
}

#[tauri::command]
pub async fn repo_delete_remote_branch(
    state: State<'_, AppState>,
    path: String,
    remote_branch: String,
) -> Result<SyncResult, String> {
    state
        .git
        .delete_remote_branch(Path::new(path.trim()), &remote_branch)
        .await
}

#[tauri::command]
pub async fn repo_push_branch(
    state: State<'_, AppState>,
    path: String,
    branch: String,
) -> Result<SyncResult, String> {
    state
        .git
        .push_branch(Path::new(path.trim()), &branch)
        .await
}

#[tauri::command]
pub async fn repo_push_branches(
    state: State<'_, AppState>,
    path: String,
    branches: Vec<String>,
) -> Result<PushBranchesResult, String> {
    state
        .git
        .push_branches(Path::new(path.trim()), &branches)
        .await
}

#[tauri::command]
pub async fn repo_checkout_commit(
    state: State<'_, AppState>,
    path: String,
    hash: String,
) -> Result<String, String> {
    let trimmed = path.trim();
    let short_hash = state
        .git
        .checkout_commit(Path::new(trimmed), &hash)
        .await?;
    let _ = state.db.repo_update_head(trimmed, &short_hash);
    Ok(short_hash)
}

#[tauri::command]
pub async fn repo_merge(
    state: State<'_, AppState>,
    path: String,
    target: String,
    strategy: Option<String>,
    no_commit: Option<bool>,
) -> Result<MergeResult, String> {
    let parsed_strategy = MergeStrategy::parse(strategy.as_deref().unwrap_or("")).ok_or_else(|| {
        pick(
            state.locale.current(),
            "不支持的合并策略",
            "Unsupported merge strategy",
        )
        .to_string()
    })?;
    state
        .git
        .merge_target(
            Path::new(path.trim()),
            &target,
            parsed_strategy,
            no_commit.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub async fn repo_merge_preview(
    state: State<'_, AppState>,
    path: String,
    target: String,
) -> Result<MergePreview, String> {
    state
        .git
        .merge_preview(Path::new(path.trim()), &target)
        .await
}

#[tauri::command]
pub async fn repo_merge_candidates(
    state: State<'_, AppState>,
    path: String,
    source_ref: Option<String>,
    skip: u32,
    limit: u32,
) -> Result<CommitLogPage, String> {
    state
        .git
        .log_merge_candidates(Path::new(path.trim()), source_ref.as_deref(), skip, limit)
        .await
}

#[tauri::command]
pub async fn repo_resolve_conflict(
    state: State<'_, AppState>,
    path: String,
    file_path: String,
    resolution: String,
) -> Result<(), String> {
    let parsed = ConflictResolution::parse(&resolution).ok_or_else(|| {
        pick(
            state.locale.current(),
            "不支持的冲突解决方式",
            "Unsupported conflict resolution",
        )
        .to_string()
    })?;
    state
        .git
        .resolve_conflict(Path::new(path.trim()), &file_path, parsed)
        .await
}

#[tauri::command]
pub async fn repo_merge_abort(state: State<'_, AppState>, path: String) -> Result<(), String> {
    state.git.merge_abort(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_merge_branch(
    state: State<'_, AppState>,
    path: String,
    branch: String,
) -> Result<SyncResult, String> {
    state
        .git
        .merge_branch(Path::new(path.trim()), &branch)
        .await
}

#[tauri::command]
pub async fn repo_fetch(
    state: State<'_, AppState>,
    path: String,
) -> Result<SyncResult, String> {
    state.git.fetch(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_pull(
    state: State<'_, AppState>,
    path: String,
) -> Result<SyncResult, String> {
    state.git.pull(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_push(
    state: State<'_, AppState>,
    path: String,
) -> Result<SyncResult, String> {
    state.git.push(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_stash_list(
    state: State<'_, AppState>,
    path: String,
) -> Result<Vec<StashEntry>, String> {
    state.git.stash_list(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_stash_push(
    state: State<'_, AppState>,
    path: String,
    message: Option<String>,
    include_untracked: bool,
) -> Result<(), String> {
    state
        .git
        .stash_push(Path::new(path.trim()), message.as_deref(), include_untracked)
        .await
}

#[tauri::command]
pub async fn repo_stash_apply(
    state: State<'_, AppState>,
    path: String,
    reference: String,
) -> Result<(), String> {
    state
        .git
        .stash_apply(Path::new(path.trim()), &reference)
        .await
}

#[tauri::command]
pub async fn repo_stash_pop(
    state: State<'_, AppState>,
    path: String,
    reference: String,
) -> Result<(), String> {
    state
        .git
        .stash_pop(Path::new(path.trim()), &reference)
        .await
}

#[tauri::command]
pub async fn repo_stash_drop(
    state: State<'_, AppState>,
    path: String,
    reference: String,
) -> Result<(), String> {
    state
        .git
        .stash_drop(Path::new(path.trim()), &reference)
        .await
}

#[tauri::command]
pub fn repo_watch_start(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<(), String> {
    state
        .watcher
        .start(app, Path::new(path.trim()), state.locale.current())
}

#[tauri::command]
pub fn repo_watch_stop(state: State<'_, AppState>) {
    state.watcher.stop();
}

#[tauri::command]
pub async fn repo_worktrees(
    state: State<'_, AppState>,
    path: String,
) -> Result<Vec<WorktreeInfo>, String> {
    state.git.list_worktrees(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_worktree_add(
    state: State<'_, AppState>,
    path: String,
    target_path: String,
    mode: String,
    branch_name: Option<String>,
    start_point: Option<String>,
) -> Result<WorktreeInfo, String> {
    state
        .git
        .add_worktree(
            Path::new(path.trim()),
            &target_path,
            &mode,
            branch_name.as_deref(),
            start_point.as_deref(),
        )
        .await
}

#[tauri::command]
pub async fn repo_worktree_remove(
    state: State<'_, AppState>,
    path: String,
    worktree_path: String,
    force: bool,
) -> Result<(), String> {
    state
        .git
        .remove_worktree(Path::new(path.trim()), &worktree_path, force)
        .await
}

#[tauri::command]
pub async fn repo_worktree_prune(
    state: State<'_, AppState>,
    path: String,
) -> Result<(), String> {
    state.git.prune_worktrees(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_tags(
    state: State<'_, AppState>,
    path: String,
) -> Result<Vec<TagInfo>, String> {
    state.git.list_tags(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_create_tag(
    state: State<'_, AppState>,
    path: String,
    name: String,
    target: Option<String>,
    message: Option<String>,
    force: Option<bool>,
) -> Result<(), String> {
    state
        .git
        .create_tag(
            Path::new(path.trim()),
            &name,
            target.as_deref(),
            message.as_deref(),
            force.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub async fn repo_delete_tag(
    state: State<'_, AppState>,
    path: String,
    name: String,
) -> Result<(), String> {
    state.git.delete_tag(Path::new(path.trim()), &name).await
}

#[tauri::command]
pub async fn repo_push_tag(
    state: State<'_, AppState>,
    path: String,
    name: String,
) -> Result<SyncResult, String> {
    state.git.push_tag(Path::new(path.trim()), &name).await
}

#[tauri::command]
pub async fn repo_push_tags(
    state: State<'_, AppState>,
    path: String,
) -> Result<SyncResult, String> {
    state.git.push_tags(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_delete_remote_tag(
    state: State<'_, AppState>,
    path: String,
    name: String,
) -> Result<SyncResult, String> {
    state
        .git
        .delete_remote_tag(Path::new(path.trim()), &name)
        .await
}

#[tauri::command]
pub async fn repo_commit_detail(
    state: State<'_, AppState>,
    path: String,
    hash: String,
) -> Result<Option<CommitSummary>, String> {
    state
        .git
        .commit_detail(Path::new(path.trim()), &hash)
        .await
}
