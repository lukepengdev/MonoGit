use std::collections::HashMap;
use std::path::Path;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::cache::{
    cleaner as cache_cleaner, scanner as cache_scanner_impl, CacheCleanResult, CacheCleanTarget,
    GitGcResult, GlobalCacheScanResult, OverviewCacheScanResult, RepoCacheScanResult,
};
use crate::cli::{self, CliInstallResult, CliToolStatus};
use crate::db::{
    Database, KvEntry, RepoGroupRecord, RepoOrderItem, RepoRecord, ResolvedBatchImportItem,
};
use crate::external_tools::{self, DetectedExternalTools, NativeIdeInfo};
use crate::git::blame::{FileBlameResult, FileHistoryPage, FileSnapshotResult};
use crate::git::blob::{BlobSource, FileLinesRangeResult};
use crate::git::branch::{
    BranchInfo, ConflictResolution, MergePreview, MergeResult, MergeStrategy, PushBranchesResult,
    SyncResult,
};
use crate::git::commit_ops::{
    CommitOpResult, ResetMode, ResetPreview, UndoCommitResult,
};
use crate::git::compare::{CompareMode, CompareSummary};
use crate::git::config::{RepoGitConfig, UpdateRepoGitConfigRequest};
use crate::git::conflict::ConflictFileData;
use crate::git::rebase::{
    InteractiveRebasePlanEntry, InteractiveRebasePreview, PullStrategy, RebasePreview,
};
use crate::git::diff::FileDiff;
use crate::git::import::{
    classify_dropped_paths, scan_folder_for_repos, scan_sourcetree_repos, BatchImportFailure,
    BatchImportItem, BatchImportResult, ClassifiedDropResult, ScanFolderResult,
    SourceTreeScanResult, DEFAULT_SCAN_DEPTH,
};
use crate::git::init_ignore::{
    GitignoreAppendResult, GitignorePreviewResult, GitignoreTarget, GitignoreTemplate,
    GitignoreUndoSnapshot, InitPathCheck,
};
use crate::git::log::{CommitFileChange, CommitLogPage, CommitSummary, LogSearchMode};
use crate::git::patch::{PatchApplyResult, PatchExportResult, PatchPreviewResult};
use crate::git::platform::{detect_repo_platform, RepoPlatformInfo, RepoPlatformKind};
use crate::git::reflog::ReflogPage;
use crate::git::remote::{
    ClonePathCheck, CloneProgressPayload, CloneRepoRequest, CloneStartResult, RemoteAuthInput,
    RemoteErrorKind, RemoteInfo, RemoteProbeResult, CLONE_PROGRESS_EVENT,
    DEFAULT_CLONE_DIR_KV_KEY,
};
use crate::git::stash::{StashApplyResult, StashEntry, StashFileChange, StashPushMode};
use crate::git::stats::{
    BloatRadarOptions, GlobalDayCommitItem, OverviewGlobalInsights, RepoActivityHeatmap,
    RepoBloatRadar, RepoCodeStats,
};
use crate::git::status::{RepoStatus, RepoStatusSummary};
use crate::git::tag::TagInfo;
use crate::git::worktree::{
    MergedWorktreeOutcome, WorktreeInfo, WorktreeMergeCleanupResult, WorktreeRemoveResult,
};
use crate::git::{CommitResult, GitEnvironment, GitService, HunkAction, MAX_STATUS_SUMMARY_PATHS};
use crate::i18n::{pick, LocaleState, KEY_LOCALE};
use crate::runner::{
    bootstrap::sync_worktree_ignored_files,
    detect::inspect_repo_run_profiles,
    devices::list_devices,
    BootstrapSyncReport, ProjectKind, RepoRunInspection, RunCacheStats, RunDevice,
    RunLogsResponse, RunManager, RunRequest, RunSessionSnapshot, ShutdownEmulatorTarget,
};
use crate::tray;
use crate::updater::{
    UpdateCheckResult, UpdateDownloadProgress, UpdateInstallResult,
};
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
    state.auto_fetch.sync_kv(&key, Some(&value));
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
    state.auto_fetch.sync_kv(&key, None);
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

async fn enrich_repo_with_detected_platform(db: &Database, record: RepoRecord) -> RepoRecord {
    let detect_path = record.path.clone();
    match tokio::task::spawn_blocking(move || detect_repo_platform(Path::new(&detect_path))).await {
        Ok(detected) => db
            .repo_update_platform_auto(&record.id, &detected)
            .ok()
            .flatten()
            .unwrap_or(record),
        Err(_) => record,
    }
}

#[tauri::command]
pub async fn repo_add(
    state: State<'_, AppState>,
    path: String,
    group_id: Option<String>,
) -> Result<RepoRecord, String> {
    let locale = state.locale.current();
    let inspection = state.git.inspect_repo(Path::new(path.trim())).await?;
    let record = state
        .db
        .repo_upsert_in_group(
            &inspection.root_path,
            &inspection.name,
            &inspection.head_label,
            group_id.as_deref(),
        )
        .map_err(|e| e.to_localized_string(locale))?;

    Ok(enrich_repo_with_detected_platform(&state.db, record).await)
}

#[tauri::command]
pub fn repo_remove(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state
        .db
        .repo_remove(&id)
        .map_err(|e| e.to_localized_string(state.locale.current()))
}

#[tauri::command]
pub async fn repo_relocate(
    state: State<'_, AppState>,
    id: String,
    path: String,
) -> Result<RepoRecord, String> {
    let locale = state.locale.current();
    let inspection = state.git.inspect_repo(Path::new(path.trim())).await?;
    let record = state
        .db
        .repo_relocate(
            &id,
            &inspection.root_path,
            &inspection.name,
            &inspection.head_label,
        )
        .map_err(|e| e.to_localized_string(locale))?;

    Ok(enrich_repo_with_detected_platform(&state.db, record).await)
}

#[tauri::command]
pub async fn repo_set_platform(
    state: State<'_, AppState>,
    id: String,
    platform: Option<String>,
) -> Result<RepoRecord, String> {
    let locale = state.locale.current();
    let parsed = match platform
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"))
    {
        Some(raw) => Some(RepoPlatformKind::parse(raw).ok_or_else(|| {
            pick(
                locale,
                "不支持的项目平台类型",
                "Unsupported project platform kind",
            )
            .to_string()
        })?),
        None => None,
    };

    let updated = state
        .db
        .repo_set_platform_override(&id, parsed)
        .map_err(|e| e.to_localized_string(locale))?;

    if parsed.is_none() && updated.platform_auto.is_none() && Path::new(&updated.path).is_dir() {
        return Ok(enrich_repo_with_detected_platform(&state.db, updated).await);
    }

    Ok(updated)
}

#[tauri::command]
pub async fn repo_detect_platforms(
    state: State<'_, AppState>,
    ids: Option<Vec<String>>,
    force: Option<bool>,
) -> Result<Vec<RepoRecord>, String> {
    let locale = state.locale.current();
    let force_detect = force.unwrap_or(false);
    let id_filter: Option<std::collections::HashSet<String>> =
        ids.map(|list| list.into_iter().collect());

    let repos = state
        .db
        .repo_list()
        .map_err(|e| e.to_localized_string(locale))?;

    let candidates: Vec<(String, String)> = repos
        .into_iter()
        .filter(|repo| {
            if let Some(ref allowed) = id_filter {
                if !allowed.contains(&repo.id) {
                    return false;
                }
            }
            (force_detect || repo.platform_auto.is_none()) && Path::new(&repo.path).is_dir()
        })
        .take(MAX_STATUS_SUMMARY_PATHS)
        .map(|repo| (repo.id, repo.path))
        .collect();

    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    let semaphore = std::sync::Arc::new(tokio::sync::Semaphore::new(8));
    let mut handles = Vec::with_capacity(candidates.len());
    for (id, path) in candidates {
        let permit = semaphore.clone().acquire_owned().await.map_err(|_| {
            pick(
                locale,
                "平台识别并发队列异常",
                "Platform detection concurrency queue closed",
            )
            .to_string()
        })?;
        handles.push(tokio::spawn(async move {
            let _permit = permit;
            let detected =
                tokio::task::spawn_blocking(move || detect_repo_platform(Path::new(&path)))
                    .await
                    .ok()?;
            Some((id, detected))
        }));
    }

    let mut updates: Vec<(String, RepoPlatformInfo)> = Vec::new();
    for handle in handles {
        if let Ok(Some(item)) = handle.await {
            updates.push(item);
        }
    }

    state
        .db
        .repo_update_platform_auto_batch(&updates)
        .map_err(|e| e.to_localized_string(locale))
}

#[tauri::command]
pub fn repo_suggest_relocate_dir(path: String) -> Option<String> {
    crate::git::suggest_existing_ancestor_dir(&path)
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
    ignore_whitespace: Option<bool>,
) -> Result<FileDiff, String> {
    state
        .git
        .diff_file_with_options(
            Path::new(path.trim()),
            &file_path,
            staged,
            is_untracked,
            ignore_whitespace.unwrap_or(false),
        )
        .await
}

/// 按 1-indexed 闭区间读取文本上下文行（单次上限 200 行、源文件上限 1 MB）。
#[tauri::command]
pub async fn repo_file_lines_range(
    state: State<'_, AppState>,
    path: String,
    file_path: String,
    source: String,
    hash: Option<String>,
    start_line: u32,
    end_line: u32,
) -> Result<FileLinesRangeResult, String> {
    let parsed = BlobSource::parse(&source, hash.as_deref()).ok_or_else(|| {
        pick(
            state.locale.current(),
            "不支持的文件来源",
            "Unsupported file source",
        )
        .to_string()
    })?;
    state
        .git
        .read_file_lines_range(
            Path::new(path.trim()),
            &file_path,
            &parsed,
            start_line,
            end_line,
        )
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
            "不支持的变更块操作类型",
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
    no_verify: Option<bool>,
) -> Result<CommitResult, String> {
    let trimmed = path.trim();
    let res = state
        .git
        .commit_with_options(Path::new(trimmed), &message, no_verify.unwrap_or(false))
        .await?;
    if !res.branch.is_empty() {
        let _ = state.db.repo_update_head(trimmed, &res.branch);
    }
    Ok(res)
}

#[tauri::command]
pub async fn repo_commit_amend(
    state: State<'_, AppState>,
    path: String,
    message: String,
    no_verify: Option<bool>,
) -> Result<CommitResult, String> {
    let trimmed = path.trim();
    let res = state
        .git
        .commit_amend_with_options(Path::new(trimmed), &message, no_verify.unwrap_or(false))
        .await?;
    if !res.branch.is_empty() {
        let _ = state.db.repo_update_head(trimmed, &res.branch);
    }
    Ok(res)
}

#[tauri::command]
pub async fn repo_undo_last_commit(
    state: State<'_, AppState>,
    path: String,
) -> Result<UndoCommitResult, String> {
    state.git.undo_last_commit(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_reset_preview(
    state: State<'_, AppState>,
    path: String,
    target_hash: String,
) -> Result<ResetPreview, String> {
    state
        .git
        .reset_preview(Path::new(path.trim()), &target_hash)
        .await
}

#[tauri::command]
pub async fn repo_reset(
    state: State<'_, AppState>,
    path: String,
    target_hash: String,
    mode: String,
) -> Result<SyncResult, String> {
    let parsed_mode = ResetMode::parse(&mode).ok_or_else(|| {
        pick(
            state.locale.current(),
            "不支持的重置模式",
            "Unsupported reset mode",
        )
        .to_string()
    })?;
    state
        .git
        .reset_branch(Path::new(path.trim()), &target_hash, parsed_mode)
        .await
}

#[tauri::command]
pub async fn repo_revert(
    state: State<'_, AppState>,
    path: String,
    hash: String,
    mainline: Option<u32>,
    no_commit: Option<bool>,
) -> Result<CommitOpResult, String> {
    state
        .git
        .revert_commit(
            Path::new(path.trim()),
            &hash,
            mainline,
            no_commit.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub async fn repo_revert_abort(state: State<'_, AppState>, path: String) -> Result<(), String> {
    state.git.revert_abort(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_cherry_pick(
    state: State<'_, AppState>,
    path: String,
    hash: String,
    mainline: Option<u32>,
    no_commit: Option<bool>,
    append_origin: Option<bool>,
) -> Result<CommitOpResult, String> {
    state
        .git
        .cherry_pick(
            Path::new(path.trim()),
            &hash,
            mainline,
            no_commit.unwrap_or(false),
            append_origin.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub async fn repo_cherry_pick_abort(
    state: State<'_, AppState>,
    path: String,
) -> Result<(), String> {
    state.git.cherry_pick_abort(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_rebase_preview(
    state: State<'_, AppState>,
    path: String,
    onto: String,
) -> Result<RebasePreview, String> {
    state
        .git
        .rebase_preview(Path::new(path.trim()), &onto)
        .await
}

#[tauri::command]
pub async fn repo_rebase(
    state: State<'_, AppState>,
    path: String,
    onto: String,
    autostash: Option<bool>,
) -> Result<CommitOpResult, String> {
    state
        .git
        .rebase(Path::new(path.trim()), &onto, autostash.unwrap_or(false))
        .await
}

#[tauri::command]
pub async fn repo_rebase_continue(
    state: State<'_, AppState>,
    path: String,
) -> Result<CommitOpResult, String> {
    state.git.rebase_continue(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_rebase_skip(
    state: State<'_, AppState>,
    path: String,
) -> Result<CommitOpResult, String> {
    state.git.rebase_skip(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_rebase_abort(
    state: State<'_, AppState>,
    path: String,
) -> Result<(), String> {
    state.git.rebase_abort(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_interactive_rebase_preview(
    state: State<'_, AppState>,
    path: String,
    start_commit_hash: String,
) -> Result<InteractiveRebasePreview, String> {
    state
        .git
        .interactive_rebase_preview(Path::new(path.trim()), &start_commit_hash)
        .await
}

#[tauri::command]
pub async fn repo_interactive_rebase(
    state: State<'_, AppState>,
    path: String,
    base_hash: Option<String>,
    is_root: bool,
    entries: Vec<InteractiveRebasePlanEntry>,
    autostash: Option<bool>,
) -> Result<CommitOpResult, String> {
    state
        .git
        .interactive_rebase(
            Path::new(path.trim()),
            base_hash.as_deref(),
            is_root,
            entries,
            autostash.unwrap_or(false),
        )
        .await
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
#[allow(clippy::too_many_arguments)]
pub async fn repo_log_search(
    state: State<'_, AppState>,
    path: String,
    query: String,
    mode: String,
    since_days: Option<u32>,
    date_ymd: Option<String>,
    hide_merges: Option<bool>,
    current_only: Option<bool>,
    skip: u32,
    limit: u32,
) -> Result<CommitLogPage, String> {
    let parsed_mode = LogSearchMode::parse(&mode).ok_or_else(|| {
        pick(
            state.locale.current(),
            "不支持的历史检索维度",
            "Unsupported history search mode",
        )
        .to_string()
    })?;
    state
        .git
        .log_search(
            Path::new(path.trim()),
            &query,
            parsed_mode,
            since_days,
            date_ymd.as_deref(),
            hide_merges.unwrap_or(false),
            current_only.unwrap_or(false),
            skip,
            limit,
        )
        .await
}

#[tauri::command]
pub async fn repo_code_stats(
    state: State<'_, AppState>,
    path: String,
    include_untracked: Option<bool>,
    force_refresh: Option<bool>,
) -> Result<RepoCodeStats, String> {
    state
        .git
        .repo_code_stats_with_cache(
            Path::new(path.trim()),
            include_untracked,
            force_refresh,
            Some(&state.db),
        )
        .await
}

#[tauri::command]
pub async fn repo_activity_heatmap(
    state: State<'_, AppState>,
    path: String,
    days: Option<u32>,
    include_merges: Option<bool>,
    author_emails: Option<Vec<String>>,
    force_refresh: Option<bool>,
) -> Result<RepoActivityHeatmap, String> {
    state
        .git
        .repo_activity_heatmap_with_cache(
            Path::new(path.trim()),
            days,
            include_merges,
            author_emails,
            force_refresh,
            Some(&state.db),
        )
        .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn overview_global_insights(
    state: State<'_, AppState>,
    repo_paths: Vec<String>,
    days: Option<u32>,
    year: Option<u32>,
    author_emails: Option<Vec<String>>,
    include_all_authors: Option<bool>,
    include_merges: Option<bool>,
    force_refresh: Option<bool>,
) -> Result<OverviewGlobalInsights, String> {
    state
        .git
        .overview_global_insights_with_cache(
            &repo_paths,
            days,
            year,
            author_emails,
            include_all_authors,
            include_merges,
            force_refresh,
            Some(&state.db),
        )
        .await
}

#[tauri::command]
pub async fn overview_day_commits(
    state: State<'_, AppState>,
    repo_paths: Vec<String>,
    date_ymd: String,
    author_emails: Option<Vec<String>>,
    include_all_authors: Option<bool>,
    include_merges: Option<bool>,
) -> Result<Vec<GlobalDayCommitItem>, String> {
    state
        .git
        .overview_day_commits(
            &repo_paths,
            &date_ymd,
            author_emails,
            include_all_authors,
            include_merges,
        )
        .await
}

#[tauri::command]
pub async fn repo_bloat_radar(
    state: State<'_, AppState>,
    path: String,
    churn_days: Option<u32>,
    stale_days: Option<u32>,
    stale_min_sloc: Option<u32>,
    growth_weeks: Option<u32>,
    force_refresh: Option<bool>,
) -> Result<RepoBloatRadar, String> {
    let opts = BloatRadarOptions::from_raw(
        churn_days,
        stale_days,
        stale_min_sloc,
        growth_weeks,
        force_refresh,
    );
    state
        .git
        .repo_bloat_radar_with_cache(Path::new(path.trim()), opts, Some(&state.db))
        .await
}

#[tauri::command]
pub async fn repo_file_history(
    state: State<'_, AppState>,
    path: String,
    file_path: String,
    skip: u32,
    limit: u32,
) -> Result<FileHistoryPage, String> {
    state
        .git
        .file_history(Path::new(path.trim()), &file_path, skip, limit)
        .await
}

#[tauri::command]
pub async fn repo_file_at_commit(
    state: State<'_, AppState>,
    path: String,
    hash: String,
    file_path: String,
) -> Result<FileSnapshotResult, String> {
    state
        .git
        .file_at_commit(Path::new(path.trim()), &hash, &file_path)
        .await
}

#[tauri::command]
pub async fn repo_restore_file_from_commit(
    state: State<'_, AppState>,
    path: String,
    hash: String,
    file_path: String,
) -> Result<(), String> {
    state
        .git
        .restore_file_from_commit(Path::new(path.trim()), &hash, &file_path)
        .await
}

#[tauri::command]
pub async fn repo_file_blame(
    state: State<'_, AppState>,
    path: String,
    file_path: String,
    rev: Option<String>,
) -> Result<FileBlameResult, String> {
    state
        .git
        .file_blame(Path::new(path.trim()), &file_path, rev.as_deref())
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
    ignore_whitespace: Option<bool>,
) -> Result<FileDiff, String> {
    state
        .git
        .commit_diff_file_with_options(
            Path::new(path.trim()),
            &hash,
            &file_path,
            ignore_whitespace.unwrap_or(false),
        )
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
    auth: Option<RemoteAuthInput>,
) -> Result<SyncResult, String> {
    state
        .git
        .delete_remote_branch_with_auth(Path::new(path.trim()), &remote_branch, auth.as_ref())
        .await
}

#[tauri::command]
pub async fn repo_push_branch(
    state: State<'_, AppState>,
    path: String,
    branch: String,
    auth: Option<RemoteAuthInput>,
) -> Result<SyncResult, String> {
    state
        .git
        .push_branch_with_auth(Path::new(path.trim()), &branch, auth.as_ref())
        .await
}

#[tauri::command]
pub async fn repo_push_branches(
    state: State<'_, AppState>,
    path: String,
    branches: Vec<String>,
    remote: Option<String>,
    set_upstream: Option<bool>,
    force_with_lease: Option<bool>,
    auth: Option<RemoteAuthInput>,
) -> Result<PushBranchesResult, String> {
    state
        .git
        .push_branches_with_force_options(
            Path::new(path.trim()),
            &branches,
            remote.as_deref(),
            set_upstream,
            force_with_lease.unwrap_or(false),
            auth.as_ref(),
        )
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
pub async fn repo_read_conflict_blocks(
    state: State<'_, AppState>,
    path: String,
    file_path: String,
) -> Result<ConflictFileData, String> {
    state
        .git
        .read_conflict_blocks(Path::new(path.trim()), &file_path)
        .await
}

#[tauri::command]
pub async fn repo_write_resolved_file(
    state: State<'_, AppState>,
    path: String,
    file_path: String,
    content: String,
    stage_after: bool,
) -> Result<(), String> {
    state
        .git
        .write_resolved_file(Path::new(path.trim()), &file_path, &content, stage_after)
        .await
}

#[tauri::command]
pub async fn detect_external_tools() -> Result<DetectedExternalTools, String> {
    tokio::task::spawn_blocking(external_tools::detect_external_tools)
        .await
        .map_err(|err| format!("Failed to detect external tools: {err}"))
}

#[tauri::command]
pub async fn open_in_external_editor(
    state: State<'_, AppState>,
    file_path: String,
    line: Option<u32>,
    tool_id: Option<String>,
    custom_command: Option<String>,
) -> Result<(), String> {
    external_tools::open_in_external_editor(
        &file_path,
        line,
        tool_id.as_deref(),
        custom_command.as_deref(),
        state.locale.current(),
    )
    .await
}

#[tauri::command]
pub async fn open_in_terminal(
    state: State<'_, AppState>,
    dir_path: String,
    tool_id: Option<String>,
) -> Result<(), String> {
    external_tools::open_in_terminal(&dir_path, tool_id.as_deref(), state.locale.current()).await
}

#[tauri::command]
pub async fn repo_merge_abort(state: State<'_, AppState>, path: String) -> Result<(), String> {
    state.git.merge_abort(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_fetch(
    state: State<'_, AppState>,
    path: String,
    remote: Option<String>,
    auth: Option<RemoteAuthInput>,
) -> Result<SyncResult, String> {
    state
        .git
        .fetch_with_options(Path::new(path.trim()), remote.as_deref(), auth.as_ref())
        .await
}

#[tauri::command]
pub async fn repo_pull(
    state: State<'_, AppState>,
    path: String,
    strategy: Option<String>,
    autostash: Option<bool>,
    auth: Option<RemoteAuthInput>,
) -> Result<SyncResult, String> {
    let parsed_strategy = PullStrategy::parse(strategy.as_deref()).ok_or_else(|| {
        pick(
            state.locale.current(),
            "不支持的拉取策略",
            "Unsupported pull strategy",
        )
        .to_string()
    })?;
    state
        .git
        .pull_with_options(
            Path::new(path.trim()),
            parsed_strategy,
            autostash.unwrap_or(false),
            auth.as_ref(),
        )
        .await
}

#[tauri::command]
pub async fn repo_push(
    state: State<'_, AppState>,
    path: String,
    expected_branch: Option<String>,
    remote: Option<String>,
    set_upstream: Option<bool>,
    force_with_lease: Option<bool>,
    auth: Option<RemoteAuthInput>,
) -> Result<SyncResult, String> {
    state
        .git
        .push_current_branch(
            Path::new(path.trim()),
            expected_branch.as_deref(),
            remote.as_deref(),
            set_upstream,
            force_with_lease.unwrap_or(false),
            auth.as_ref(),
        )
        .await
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
    mode: Option<String>,
    paths: Option<Vec<String>>,
) -> Result<(), String> {
    let parsed_mode = StashPushMode::parse(mode.as_deref()).ok_or_else(|| {
        pick(
            state.locale.current(),
            "不支持的储藏模式",
            "Unsupported stash mode",
        )
        .to_string()
    })?;
    let path_list = paths.unwrap_or_default();
    state
        .git
        .stash_push(
            Path::new(path.trim()),
            message.as_deref(),
            include_untracked,
            parsed_mode,
            &path_list,
        )
        .await
}

#[tauri::command]
pub async fn repo_stash_apply(
    state: State<'_, AppState>,
    path: String,
    reference: String,
    restore_index: Option<bool>,
) -> Result<StashApplyResult, String> {
    state
        .git
        .stash_apply(
            Path::new(path.trim()),
            &reference,
            restore_index.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub async fn repo_stash_pop(
    state: State<'_, AppState>,
    path: String,
    reference: String,
    restore_index: Option<bool>,
) -> Result<StashApplyResult, String> {
    state
        .git
        .stash_pop(
            Path::new(path.trim()),
            &reference,
            restore_index.unwrap_or(false),
        )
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
pub async fn repo_stash_clear(state: State<'_, AppState>, path: String) -> Result<(), String> {
    state.git.stash_clear(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_stash_branch(
    state: State<'_, AppState>,
    path: String,
    reference: String,
    branch_name: String,
) -> Result<(), String> {
    state
        .git
        .stash_branch(Path::new(path.trim()), &reference, &branch_name)
        .await
}

#[tauri::command]
pub async fn repo_stash_files(
    state: State<'_, AppState>,
    path: String,
    reference: String,
) -> Result<Vec<StashFileChange>, String> {
    state
        .git
        .stash_files(Path::new(path.trim()), &reference)
        .await
}

#[tauri::command]
pub async fn repo_stash_diff_file(
    state: State<'_, AppState>,
    path: String,
    reference: String,
    file_path: String,
    is_untracked: bool,
    orig_path: Option<String>,
    ignore_whitespace: Option<bool>,
) -> Result<FileDiff, String> {
    state
        .git
        .stash_diff_file_with_options(
            Path::new(path.trim()),
            &reference,
            &file_path,
            is_untracked,
            orig_path.as_deref(),
            ignore_whitespace.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub async fn repo_stash_restore_file(
    state: State<'_, AppState>,
    path: String,
    reference: String,
    file_path: String,
    is_untracked: bool,
) -> Result<(), String> {
    state
        .git
        .stash_restore_file(Path::new(path.trim()), &reference, &file_path, is_untracked)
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
pub fn repo_auto_fetch_set_targets(
    state: State<'_, AppState>,
    paths: Vec<String>,
    active_path: Option<String>,
) {
    state.auto_fetch.set_targets(paths, active_path);
}

#[tauri::command]
pub fn repo_auto_fetch_set_paused(state: State<'_, AppState>, paused: bool) {
    state.auto_fetch.set_paused(paused);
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
    unlock_if_locked: Option<bool>,
    delete_branch: Option<bool>,
    force_delete_branch: Option<bool>,
) -> Result<WorktreeRemoveResult, String> {
    let repo_dir = Path::new(path.trim());
    let wt_trimmed = worktree_path.trim().to_string();
    let entry = state.git.find_worktree_entry(repo_dir, &wt_trimmed).await?;
    let branch_name = entry.branch.clone().filter(|_| !entry.is_detached);

    if unlock_if_locked.unwrap_or(false) && entry.is_locked {
        state.git.unlock_worktree(repo_dir, &wt_trimmed).await?;
    }

    state.runner.stop_for_worktree(Path::new(&wt_trimmed)).await;
    state
        .git
        .remove_worktree(repo_dir, &wt_trimmed, force)
        .await?;
    let freed_cache_bytes = state.runner.cleanup_worktree_cache(Path::new(&wt_trimmed));

    let mut branch_deleted = false;
    let mut branch_delete_error = None;
    if delete_branch.unwrap_or(false) {
        if let Some(ref b_name) = branch_name {
            match state
                .git
                .delete_branch(repo_dir, b_name, force_delete_branch.unwrap_or(false))
                .await
            {
                Ok(()) => branch_deleted = true,
                Err(err) => branch_delete_error = Some(err),
            }
        }
    }

    Ok(WorktreeRemoveResult {
        worktree_removed: true,
        branch_deleted,
        branch_name,
        branch_delete_error,
        freed_cache_bytes,
    })
}

#[tauri::command]
pub async fn repo_worktree_lock(
    state: State<'_, AppState>,
    path: String,
    worktree_path: String,
    reason: Option<String>,
) -> Result<(), String> {
    state
        .git
        .lock_worktree(Path::new(path.trim()), worktree_path.trim(), reason.as_deref())
        .await
}

#[tauri::command]
pub async fn repo_worktree_unlock(
    state: State<'_, AppState>,
    path: String,
    worktree_path: String,
) -> Result<(), String> {
    state
        .git
        .unlock_worktree(Path::new(path.trim()), worktree_path.trim())
        .await
}

#[tauri::command]
pub async fn repo_worktree_merge_and_cleanup(
    state: State<'_, AppState>,
    main_repo_path: String,
    worktree_path: String,
    strategy: Option<String>,
    squash_commit_message: Option<String>,
    remove_worktree: bool,
    delete_branch: bool,
) -> Result<WorktreeMergeCleanupResult, String> {
    let parsed_strategy =
        MergeStrategy::parse(strategy.as_deref().unwrap_or("")).ok_or_else(|| {
            pick(
                state.locale.current(),
                "不支持的合并策略",
                "Unsupported merge strategy",
            )
            .to_string()
        })?;
    let main_dir = Path::new(main_repo_path.trim());
    let MergedWorktreeOutcome {
        main_wt,
        source_wt,
        main_branch,
        source_branch,
        merge_result,
    } = state
        .git
        .merge_worktree_into_main(
            main_dir,
            worktree_path.trim(),
            parsed_strategy,
            squash_commit_message.as_deref(),
            remove_worktree,
        )
        .await?;

    if merge_result.has_conflicts {
        return Ok(WorktreeMergeCleanupResult {
            merge_result,
            main_branch,
            source_branch,
            worktree_removed: false,
            branch_deleted: false,
            branch_delete_error: None,
            freed_cache_bytes: 0,
        });
    }

    let main_wt_dir = Path::new(&main_wt.path);
    let mut worktree_removed = false;
    let mut freed_cache_bytes = 0u64;
    if remove_worktree {
        let src_dir = Path::new(&source_wt.path);
        state.runner.stop_for_worktree(src_dir).await;
        state
            .git
            .remove_worktree(main_wt_dir, &source_wt.path, false)
            .await?;
        freed_cache_bytes = state.runner.cleanup_worktree_cache(src_dir);
        worktree_removed = true;
    }

    let mut branch_deleted = false;
    let mut branch_delete_error = None;
    if delete_branch {
        let force_del = parsed_strategy == MergeStrategy::Squash;
        match state
            .git
            .delete_branch(main_wt_dir, &source_branch, force_del)
            .await
        {
            Ok(()) => branch_deleted = true,
            Err(err) => branch_delete_error = Some(err),
        }
    }

    Ok(WorktreeMergeCleanupResult {
        merge_result,
        main_branch,
        source_branch,
        worktree_removed,
        branch_deleted,
        branch_delete_error,
        freed_cache_bytes,
    })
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
    auth: Option<RemoteAuthInput>,
) -> Result<SyncResult, String> {
    state
        .git
        .push_tag_with_auth(Path::new(path.trim()), &name, auth.as_ref())
        .await
}

#[tauri::command]
pub async fn repo_push_tags(
    state: State<'_, AppState>,
    path: String,
    remote: Option<String>,
    auth: Option<RemoteAuthInput>,
) -> Result<SyncResult, String> {
    state
        .git
        .push_tags_with_options(Path::new(path.trim()), remote.as_deref(), auth.as_ref())
        .await
}

#[tauri::command]
pub async fn repo_delete_remote_tag(
    state: State<'_, AppState>,
    path: String,
    name: String,
    auth: Option<RemoteAuthInput>,
) -> Result<SyncResult, String> {
    state
        .git
        .delete_remote_tag_with_auth(Path::new(path.trim()), &name, auth.as_ref())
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

#[tauri::command]
pub async fn repo_remotes(
    state: State<'_, AppState>,
    path: String,
) -> Result<Vec<RemoteInfo>, String> {
    state.git.list_remote_infos(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_remote_add(
    state: State<'_, AppState>,
    path: String,
    name: String,
    url: String,
    push_url: Option<String>,
    fetch_after: Option<bool>,
    auth: Option<RemoteAuthInput>,
) -> Result<RemoteInfo, String> {
    state
        .git
        .add_remote(
            Path::new(path.trim()),
            &name,
            &url,
            push_url.as_deref(),
            fetch_after.unwrap_or(false),
            auth.as_ref(),
        )
        .await
}

#[tauri::command]
pub async fn repo_remote_update(
    state: State<'_, AppState>,
    path: String,
    old_name: String,
    new_name: String,
    fetch_url: String,
    push_url: Option<String>,
) -> Result<RemoteInfo, String> {
    state
        .git
        .update_remote(
            Path::new(path.trim()),
            &old_name,
            &new_name,
            &fetch_url,
            push_url.as_deref(),
        )
        .await
}

#[tauri::command]
pub async fn repo_remote_remove(
    state: State<'_, AppState>,
    path: String,
    name: String,
) -> Result<(), String> {
    state.git.remove_remote(Path::new(path.trim()), &name).await
}

#[tauri::command]
pub async fn repo_remote_probe(
    state: State<'_, AppState>,
    url: String,
    repo_path: Option<String>,
    auth: Option<RemoteAuthInput>,
) -> Result<RemoteProbeResult, String> {
    let dir = repo_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Path::new);
    state.git.probe_remote(&url, dir, auth.as_ref()).await
}

#[tauri::command]
pub fn repo_clone_check_path(
    state: State<'_, AppState>,
    parent_dir: String,
    folder_name: String,
) -> ClonePathCheck {
    let existing_id = state
        .git
        .resolve_clone_candidate(&parent_dir, &folder_name)
        .and_then(|cand| {
            let s = cand.to_string_lossy().into_owned();
            state.db.repo_find_id_by_path(&s).ok().flatten()
        });
    state
        .git
        .check_clone_path(&parent_dir, &folder_name, existing_id)
}

#[tauri::command]
pub fn default_clone_dir(state: State<'_, AppState>) -> Option<String> {
    let stored = state
        .db
        .kv_get(DEFAULT_CLONE_DIR_KV_KEY)
        .ok()
        .flatten()
        .map(|entry| entry.value);
    state.git.resolve_default_clone_dir(stored)
}

#[tauri::command]
pub fn repo_clone_start(
    app: AppHandle,
    state: State<'_, AppState>,
    request: CloneRepoRequest,
    auth: Option<RemoteAuthInput>,
) -> Result<CloneStartResult, String> {
    let prepared = state.git.prepare_clone(request)?;
    let task_id = prepared.task_id.clone();
    let target_path = prepared.target_path_str.clone();
    let cancel_rx = state.clone_manager.register(task_id.clone());
    let locale = state.locale.clone();
    let app_handle = app.clone();

    tauri::async_runtime::spawn(async move {
        let git = GitService::with_locale(locale.clone());
        let run_res = git
            .run_clone_process(&prepared, auth.as_ref(), cancel_rx, |payload| {
                let _ = app_handle.emit_to(
                    tray::MAIN_WINDOW_LABEL,
                    CLONE_PROGRESS_EVENT,
                    payload,
                );
            })
            .await;

        match run_res {
            Ok(()) => match git.inspect_repo(&prepared.target_path).await {
                Ok(inspection) => {
                    let upsert_res = {
                        let st = app_handle.state::<AppState>();
                        let res = st.db.repo_upsert_in_group(
                            &inspection.root_path,
                            &inspection.name,
                            &inspection.head_label,
                            prepared.group_id.as_deref(),
                        );
                        let _ = st.db.kv_set(
                            DEFAULT_CLONE_DIR_KV_KEY,
                            &prepared.parent_dir_canon,
                            true,
                        );
                        st.clone_manager.finish(&prepared.task_id);
                        res
                    };

                    match upsert_res {
                        Ok(record) => {
                            let detect_path = record.path.clone();
                            let final_record = match tokio::task::spawn_blocking(move || {
                                detect_repo_platform(Path::new(&detect_path))
                            })
                            .await
                            {
                                Ok(detected) => {
                                    let st = app_handle.state::<AppState>();
                                    st.db
                                        .repo_update_platform_auto(&record.id, &detected)
                                        .ok()
                                        .flatten()
                                        .unwrap_or(record)
                                }
                                Err(_) => record,
                            };
                            let msg = pick(
                                locale.current(),
                                "克隆完成",
                                "Clone completed",
                            )
                            .to_string();
                            let _ = app_handle.emit_to(
                                tray::MAIN_WINDOW_LABEL,
                                CLONE_PROGRESS_EVENT,
                                CloneProgressPayload {
                                    task_id: prepared.task_id.clone(),
                                    phase: "done".to_string(),
                                    percent: Some(100),
                                    message: msg,
                                    error_kind: None,
                                    repo: Some(final_record),
                                },
                            );
                        }
                        Err(db_err) => {
                            let msg = db_err.to_localized_string(locale.current());
                            let _ = app_handle.emit_to(
                                tray::MAIN_WINDOW_LABEL,
                                CLONE_PROGRESS_EVENT,
                                CloneProgressPayload {
                                    task_id: prepared.task_id.clone(),
                                    phase: "failed".to_string(),
                                    percent: None,
                                    message: msg,
                                    error_kind: Some(RemoteErrorKind::Unknown),
                                    repo: None,
                                },
                            );
                        }
                    }
                }
                Err(inspect_err) => {
                    {
                        app_handle.state::<AppState>().clone_manager.finish(&prepared.task_id);
                    }
                    let _ = app_handle.emit_to(
                        tray::MAIN_WINDOW_LABEL,
                        CLONE_PROGRESS_EVENT,
                        CloneProgressPayload {
                            task_id: prepared.task_id.clone(),
                            phase: "failed".to_string(),
                            percent: None,
                            message: inspect_err,
                            error_kind: Some(RemoteErrorKind::Unknown),
                            repo: None,
                        },
                    );
                }
            },
            Err((kind, msg)) => {
                {
                    app_handle.state::<AppState>().clone_manager.finish(&prepared.task_id);
                }
                let phase = if kind == RemoteErrorKind::Cancelled {
                    "cancelled"
                } else {
                    "failed"
                };
                let _ = app_handle.emit_to(
                    tray::MAIN_WINDOW_LABEL,
                    CLONE_PROGRESS_EVENT,
                    CloneProgressPayload {
                        task_id: prepared.task_id.clone(),
                        phase: phase.to_string(),
                        percent: None,
                        message: msg,
                        error_kind: Some(kind),
                        repo: None,
                    },
                );
            }
        }
    });

    Ok(CloneStartResult {
        task_id,
        target_path,
    })
}

#[tauri::command]
pub fn repo_clone_cancel(state: State<'_, AppState>, task_id: String) -> bool {
    state.clone_manager.cancel(task_id.trim())
}

#[tauri::command]
pub fn repo_init_check_path(state: State<'_, AppState>, path: String) -> InitPathCheck {
    state.git.check_init_path(&path, |canonical| {
        state.db.repo_find_id_by_path(canonical).ok().flatten()
    })
}

#[tauri::command]
pub async fn repo_init(
    state: State<'_, AppState>,
    path: String,
    default_branch: Option<String>,
    gitignore_template: Option<String>,
    create_readme: Option<bool>,
    initial_commit: Option<bool>,
    group_id: Option<String>,
) -> Result<RepoRecord, String> {
    let template = GitignoreTemplate::parse(gitignore_template.as_deref().unwrap_or("none"))
        .ok_or_else(|| {
            pick(
                state.locale.current(),
                "不支持的 .gitignore 模板类型",
                "Unsupported .gitignore template",
            )
            .to_string()
        })?;

    let inspection = state
        .git
        .init_repo(
            &path,
            default_branch.as_deref().unwrap_or("main"),
            template,
            create_readme.unwrap_or(false),
            initial_commit.unwrap_or(false),
        )
        .await?;

    let record = state
        .db
        .repo_upsert_in_group(
            &inspection.root_path,
            &inspection.name,
            &inspection.head_label,
            group_id.as_deref(),
        )
        .map_err(|e| e.to_localized_string(state.locale.current()))?;

    Ok(enrich_repo_with_detected_platform(&state.db, record).await)
}

#[tauri::command]
pub async fn repo_gitignore_preview(
    state: State<'_, AppState>,
    repo_path: String,
    file_path: String,
    custom_pattern: Option<String>,
) -> Result<GitignorePreviewResult, String> {
    state
        .git
        .gitignore_preview(
            Path::new(repo_path.trim()),
            &file_path,
            custom_pattern.as_deref(),
        )
        .await
}

#[tauri::command]
pub async fn repo_gitignore_append(
    state: State<'_, AppState>,
    repo_path: String,
    pattern: String,
    target: String,
) -> Result<GitignoreAppendResult, String> {
    let parsed_target = GitignoreTarget::parse(&target).ok_or_else(|| {
        pick(
            state.locale.current(),
            "不支持的忽略目标类型",
            "Unsupported ignore target",
        )
        .to_string()
    })?;
    state
        .git
        .gitignore_append(Path::new(repo_path.trim()), &pattern, parsed_target)
        .await
}

#[tauri::command]
pub async fn repo_gitignore_undo(
    state: State<'_, AppState>,
    repo_path: String,
    snapshot: GitignoreUndoSnapshot,
) -> Result<(), String> {
    state
        .git
        .gitignore_undo(Path::new(repo_path.trim()), &snapshot)
        .await
}

#[tauri::command]
pub async fn repo_compare_summary(
    state: State<'_, AppState>,
    path: String,
    base_ref: String,
    head_ref: String,
    mode: Option<String>,
) -> Result<CompareSummary, String> {
    let parsed_mode = CompareMode::parse(mode.as_deref().unwrap_or("")).ok_or_else(|| {
        pick(
            state.locale.current(),
            "不支持的对比模式（仅支持 three-dot 或 two-dot）",
            "Unsupported compare mode (expected three-dot or two-dot)",
        )
        .to_string()
    })?;
    state
        .git
        .compare_summary(Path::new(path.trim()), &base_ref, &head_ref, parsed_mode)
        .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn repo_compare_diff_file(
    state: State<'_, AppState>,
    path: String,
    base_ref: String,
    head_ref: String,
    file_path: String,
    mode: Option<String>,
    orig_path: Option<String>,
    ignore_whitespace: Option<bool>,
) -> Result<FileDiff, String> {
    let parsed_mode = CompareMode::parse(mode.as_deref().unwrap_or("")).ok_or_else(|| {
        pick(
            state.locale.current(),
            "不支持的对比模式（仅支持 three-dot 或 two-dot）",
            "Unsupported compare mode (expected three-dot or two-dot)",
        )
        .to_string()
    })?;
    state
        .git
        .compare_diff_file(
            Path::new(path.trim()),
            &base_ref,
            &head_ref,
            parsed_mode,
            &file_path,
            orig_path.as_deref(),
            ignore_whitespace.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub async fn repo_reflog(
    state: State<'_, AppState>,
    path: String,
    target_ref: Option<String>,
    skip: u32,
    limit: u32,
) -> Result<ReflogPage, String> {
    state
        .git
        .list_reflog(Path::new(path.trim()), target_ref.as_deref(), skip, limit)
        .await
}

#[tauri::command]
pub async fn repo_git_config_get(
    state: State<'_, AppState>,
    path: String,
) -> Result<RepoGitConfig, String> {
    state.git.get_repo_git_config(Path::new(path.trim())).await
}

#[tauri::command]
pub async fn repo_git_config_set(
    state: State<'_, AppState>,
    path: String,
    request: UpdateRepoGitConfigRequest,
) -> Result<RepoGitConfig, String> {
    state
        .git
        .update_repo_git_config(Path::new(path.trim()), request)
        .await
}

#[tauri::command]
pub async fn repo_get_raw_diff(
    state: State<'_, AppState>,
    path: String,
    scope: String,
    file_path: Option<String>,
    hash: Option<String>,
) -> Result<String, String> {
    state
        .git
        .get_raw_diff(
            Path::new(path.trim()),
            &scope,
            file_path.as_deref(),
            hash.as_deref(),
        )
        .await
}

#[tauri::command]
pub async fn repo_export_patch(
    state: State<'_, AppState>,
    path: String,
    output_path: String,
    scope: String,
    file_path: Option<String>,
    hash: Option<String>,
) -> Result<PatchExportResult, String> {
    state
        .git
        .export_patch(
            Path::new(path.trim()),
            &output_path,
            &scope,
            file_path.as_deref(),
            hash.as_deref(),
        )
        .await
}

#[tauri::command]
pub async fn repo_apply_patch_preview(
    state: State<'_, AppState>,
    path: String,
    patch_path: String,
) -> Result<PatchPreviewResult, String> {
    state
        .git
        .preview_apply_patch(Path::new(path.trim()), &patch_path)
        .await
}

#[tauri::command]
pub async fn repo_apply_patch(
    state: State<'_, AppState>,
    path: String,
    patch_path: String,
    three_way: Option<bool>,
    reverse: Option<bool>,
) -> Result<PatchApplyResult, String> {
    state
        .git
        .apply_patch(
            Path::new(path.trim()),
            &patch_path,
            three_way.unwrap_or(false),
            reverse.unwrap_or(false),
        )
        .await
}

const MAX_IMPORT_BATCH_ITEMS: usize = 500;
const IMPORT_INSPECT_CONCURRENCY: usize = 6;

fn build_existing_repo_map(db: &crate::db::Database) -> Result<HashMap<String, String>, String> {
    let locale = db.locale();
    let repos = db.repo_list().map_err(|e| e.to_localized_string(locale))?;
    let mut map = HashMap::with_capacity(repos.len() * 2);
    for repo in repos {
        map.insert(repo.path.clone(), repo.id.clone());
        if let Ok(canon) = std::fs::canonicalize(&repo.path) {
            map.entry(canon.to_string_lossy().into_owned())
                .or_insert_with(|| repo.id.clone());
        }
    }
    Ok(map)
}

#[tauri::command]
pub async fn repo_scan_folder(
    state: State<'_, AppState>,
    root_path: String,
    max_depth: Option<usize>,
) -> Result<ScanFolderResult, String> {
    let locale = state.locale.current();
    let existing = build_existing_repo_map(&state.db)?;
    let trimmed = root_path.trim().to_string();
    let depth = max_depth.unwrap_or(DEFAULT_SCAN_DEPTH);
    tokio::task::spawn_blocking(move || {
        scan_folder_for_repos(Path::new(&trimmed), depth, &existing, locale)
    })
    .await
    .map_err(|e| match locale {
        crate::i18n::AppLocale::ZhCn => format!("扫描文件夹任务异常终止: {e}"),
        crate::i18n::AppLocale::En => format!("Folder scan task failed: {e}"),
    })?
}

#[tauri::command]
pub async fn repo_scan_sourcetree(
    state: State<'_, AppState>,
    plist_path: Option<String>,
) -> Result<SourceTreeScanResult, String> {
    let locale = state.locale.current();
    let existing = build_existing_repo_map(&state.db)?;
    let custom_path = plist_path
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    tokio::task::spawn_blocking(move || {
        scan_sourcetree_repos(custom_path.as_deref().map(Path::new), &existing, locale)
    })
    .await
    .map_err(|e| match locale {
        crate::i18n::AppLocale::ZhCn => format!("读取 SourceTree 书签任务异常终止: {e}"),
        crate::i18n::AppLocale::En => format!("SourceTree scan task failed: {e}"),
    })?
}

#[tauri::command]
pub async fn repo_import_batch(
    state: State<'_, AppState>,
    items: Vec<BatchImportItem>,
) -> Result<BatchImportResult, String> {
    let locale = state.locale.current();
    if items.is_empty() {
        return Ok(BatchImportResult::default());
    }
    if items.len() > MAX_IMPORT_BATCH_ITEMS {
        return Err(match locale {
            crate::i18n::AppLocale::ZhCn => {
                format!("单次最多导入 {MAX_IMPORT_BATCH_ITEMS} 个仓库")
            }
            crate::i18n::AppLocale::En => {
                format!("At most {MAX_IMPORT_BATCH_ITEMS} repositories can be imported at once")
            }
        });
    }

    let semaphore = std::sync::Arc::new(tokio::sync::Semaphore::new(IMPORT_INSPECT_CONCURRENCY));
    let mut handles = Vec::with_capacity(items.len());

    for item in items {
        let permit = semaphore.clone().acquire_owned().await.map_err(|_| {
            pick(
                locale,
                "导入并发队列异常",
                "Import concurrency queue closed",
            )
            .to_string()
        })?;
        let git = GitService::with_locale(state.locale.clone());
        let raw_path = item.path.clone();
        let trimmed = raw_path.trim().to_string();
        let handle = tokio::spawn(async move {
            let _permit = permit;
            if trimmed.is_empty() {
                return Err(BatchImportFailure {
                    path: raw_path,
                    reason: pick(
                        locale,
                        "仓库路径不能为空",
                        "Repository path cannot be empty",
                    )
                    .to_string(),
                });
            }
            match git.inspect_repo(Path::new(&trimmed)).await {
                Ok(inspection) => {
                    let custom_name = item
                        .name
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or(inspection.name);
                    let detect_path = inspection.root_path.clone();
                    let platform_auto = tokio::task::spawn_blocking(move || {
                        detect_repo_platform(Path::new(&detect_path))
                    })
                    .await
                    .ok();
                    Ok(ResolvedBatchImportItem {
                        root_path: inspection.root_path,
                        name: custom_name,
                        head_label: inspection.head_label,
                        group_id: item.group_id,
                        group_name: item.group_name,
                        platform_auto,
                    })
                }
                Err(reason) => Err(BatchImportFailure {
                    path: trimmed,
                    reason,
                }),
            }
        });
        handles.push(handle);
    }

    let mut resolved = Vec::new();
    let mut failed = Vec::new();
    for handle in handles {
        match handle.await {
            Ok(Ok(item)) => resolved.push(item),
            Ok(Err(failure)) => failed.push(failure),
            Err(join_err) => failed.push(BatchImportFailure {
                path: String::new(),
                reason: join_err.to_string(),
            }),
        }
    }

    let db_res = state
        .db
        .repo_import_batch(&resolved)
        .map_err(|e| e.to_localized_string(locale))?;

    Ok(BatchImportResult {
        imported_repos: db_res.imported_repos,
        created_groups: db_res.created_groups,
        skipped_existing_count: db_res.skipped_existing_count,
        failed,
    })
}

#[tauri::command]
pub async fn open_in_native_ide(
    state: State<'_, AppState>,
    dir_path: String,
) -> Result<NativeIdeInfo, String> {
    external_tools::open_in_native_ide(&dir_path, state.locale.current()).await
}

#[tauri::command]
pub async fn run_inspect_project(
    main_repo_path: String,
    worktree_path: String,
) -> Result<RepoRunInspection, String> {
    tokio::task::spawn_blocking(move || {
        inspect_repo_run_profiles(
            Path::new(main_repo_path.trim()),
            Path::new(worktree_path.trim()),
        )
    })
    .await
    .map_err(|err| format!("Failed to inspect project run profiles: {err}"))
}

#[tauri::command]
pub async fn run_list_devices(
    state: State<'_, AppState>,
    project_kind: ProjectKind,
    worktree_path: String,
    main_repo_path: String,
) -> Result<Vec<RunDevice>, String> {
    list_devices(
        project_kind,
        Path::new(worktree_path.trim()),
        Path::new(main_repo_path.trim()),
        state.locale.current(),
    )
    .await
}

#[tauri::command]
pub async fn run_start(
    app: AppHandle,
    state: State<'_, AppState>,
    request: RunRequest,
) -> Result<RunSessionSnapshot, String> {
    state
        .runner
        .start_run(app, request, state.locale.current())
        .await
}

#[tauri::command]
pub async fn run_stop(state: State<'_, AppState>, run_id: String) -> Result<bool, String> {
    state.runner.stop_run(run_id.trim()).await
}

#[tauri::command]
pub fn run_list_sessions(state: State<'_, AppState>) -> Vec<RunSessionSnapshot> {
    state.runner.list_sessions()
}

#[tauri::command]
pub fn run_get_logs(state: State<'_, AppState>, run_id: String) -> Option<RunLogsResponse> {
    state.runner.get_logs(run_id.trim())
}

#[tauri::command]
pub fn run_remove_session(state: State<'_, AppState>, run_id: String) -> Result<bool, String> {
    state.runner.remove_session(run_id.trim())
}

#[tauri::command]
pub fn run_clear_sessions(state: State<'_, AppState>) -> Result<usize, String> {
    state.runner.clear_finished_sessions()
}

#[tauri::command]
pub async fn run_stop_device_app(
    app: AppHandle,
    state: State<'_, AppState>,
    run_id: String,
) -> Result<(), String> {
    state
        .runner
        .stop_device_app(&app, run_id.trim(), state.locale.current())
        .await
}

#[tauri::command]
pub async fn run_shutdown_emulator(
    app: AppHandle,
    state: State<'_, AppState>,
    project_kind: ProjectKind,
    device_id: String,
    emulator_name: Option<String>,
    worktree_path: String,
    main_repo_path: String,
) -> Result<(), String> {
    state
        .runner
        .shutdown_emulator(
            &app,
            ShutdownEmulatorTarget {
                project_kind,
                device_id: device_id.trim(),
                emulator_name: emulator_name.as_deref(),
                worktree_path: Path::new(worktree_path.trim()),
                main_repo_path: Path::new(main_repo_path.trim()),
            },
            state.locale.current(),
        )
        .await
}

#[tauri::command]
pub async fn run_sync_worktree_files(
    main_repo_path: String,
    worktree_path: String,
    rel_paths: Vec<String>,
    overwrite: bool,
) -> Result<BootstrapSyncReport, String> {
    tokio::task::spawn_blocking(move || {
        sync_worktree_ignored_files(
            Path::new(main_repo_path.trim()),
            Path::new(worktree_path.trim()),
            &rel_paths,
            overwrite,
        )
    })
    .await
    .map_err(|err| format!("Failed to sync worktree files: {err}"))?
}

#[tauri::command]
pub async fn run_cache_stats(state: State<'_, AppState>) -> Result<RunCacheStats, String> {
    let cache_root = state.runner.cache_root().to_path_buf();
    tokio::task::spawn_blocking(move || RunManager::cache_stats_at(&cache_root))
        .await
        .map_err(|err| format!("Failed to inspect run cache stats: {err}"))
}

#[tauri::command]
pub async fn run_cache_clear(
    state: State<'_, AppState>,
    scope: Option<String>,
) -> Result<u64, String> {
    let cache_root = state.runner.cache_root().to_path_buf();
    tokio::task::spawn_blocking(move || RunManager::clear_cache_at(&cache_root, scope.as_deref()))
        .await
        .map_err(|err| format!("Failed to clear run cache: {err}"))?
}

#[tauri::command]
pub async fn repo_classify_paths(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<ClassifiedDropResult, String> {
    let locale = state.locale.current();
    let existing = state
        .db
        .repo_list()
        .map_err(|e| e.to_localized_string(locale))?;
    tokio::task::spawn_blocking(move || classify_dropped_paths(&paths, &existing))
        .await
        .map_err(|err| format!("Failed to classify paths: {err}"))
}

#[tauri::command]
pub fn take_pending_cli_paths(state: State<'_, AppState>) -> Vec<String> {
    let Ok(mut pending) = state.pending_cli_paths.lock() else {
        return Vec::new();
    };
    std::mem::take(&mut *pending)
}

#[tauri::command]
pub async fn cli_tool_status() -> Result<CliToolStatus, String> {
    tokio::task::spawn_blocking(cli::get_cli_status)
        .await
        .map_err(|err| format!("Failed to inspect CLI status: {err}"))
}

#[tauri::command]
pub async fn cli_tool_install(
    state: State<'_, AppState>,
    prefer_user_dir: Option<bool>,
) -> Result<CliInstallResult, String> {
    let locale = state.locale.current();
    let prefer_user = prefer_user_dir.unwrap_or(false);
    tokio::task::spawn_blocking(move || cli::install_cli_tool(prefer_user, locale))
        .await
        .map_err(|err| format!("Failed to install CLI tool: {err}"))
}

#[tauri::command]
pub async fn cli_tool_uninstall(state: State<'_, AppState>) -> Result<CliToolStatus, String> {
    let locale = state.locale.current();
    tokio::task::spawn_blocking(move || cli::uninstall_cli_tool(locale))
        .await
        .map_err(|err| format!("Failed to uninstall CLI tool: {err}"))?
}

#[tauri::command]
pub async fn app_check_update(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<UpdateCheckResult, String> {
    state
        .updater
        .check_update(&app, &state.app_version, state.locale.current())
        .await
}

#[tauri::command]
pub async fn app_download_update(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<UpdateDownloadProgress, String> {
    state
        .updater
        .download_update(&app, state.locale.current())
        .await
}

#[tauri::command]
pub fn app_cancel_update_download(state: State<'_, AppState>) {
    state.updater.cancel_download();
}

#[tauri::command]
pub async fn app_install_and_relaunch(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<UpdateInstallResult, String> {
    state
        .updater
        .install_and_relaunch(&app, state.locale.current())
        .await
}

#[tauri::command]
pub async fn cache_scan_repo(
    state: State<'_, AppState>,
    repo_path: String,
    force_refresh: Option<bool>,
) -> Result<RepoCacheScanResult, String> {
    let locale = state.locale.current();
    let sessions = state.runner.list_sessions();
    let run_cache_root = state.runner.cache_root().to_path_buf();
    Ok(cache_scanner_impl::scan_repo(
        &state.git,
        &state.cache_scanner,
        &run_cache_root,
        &sessions,
        &repo_path,
        force_refresh.unwrap_or(false),
        locale,
    )
    .await)
}

#[tauri::command]
pub async fn cache_scan_overview(
    state: State<'_, AppState>,
    repo_paths: Vec<String>,
    force_refresh: Option<bool>,
) -> Result<OverviewCacheScanResult, String> {
    let locale = state.locale.current();
    let sessions = state.runner.list_sessions();
    let run_cache_root = state.runner.cache_root().to_path_buf();
    let limited: Vec<String> = repo_paths.into_iter().take(500).collect();
    Ok(cache_scanner_impl::scan_overview(
        &state.git,
        &state.cache_scanner,
        &run_cache_root,
        &sessions,
        &limited,
        force_refresh.unwrap_or(false),
        locale,
    )
    .await)
}

#[tauri::command]
pub fn cache_scan_cancel(state: State<'_, AppState>) -> Result<(), String> {
    state.cache_scanner.cancel_all();
    Ok(())
}

#[tauri::command]
pub async fn cache_clean_items(
    app: AppHandle,
    state: State<'_, AppState>,
    targets: Vec<CacheCleanTarget>,
    job_id: Option<String>,
) -> Result<CacheCleanResult, String> {
    let locale = state.locale.current();
    let sessions = state.runner.list_sessions();
    let run_cache_root = state.runner.cache_root().to_path_buf();
    cache_cleaner::clean_items(
        &cache_cleaner::CleanRequestContext {
            app: &app,
            db: &state.db,
            git: &state.git,
            watcher: &state.watcher,
            scan_manager: &state.cache_scanner,
            run_cache_root: &run_cache_root,
            sessions: &sessions,
            locale,
        },
        targets,
        job_id,
    )
    .await
}

#[tauri::command]
pub async fn cache_scan_global(
    state: State<'_, AppState>,
) -> Result<GlobalCacheScanResult, String> {
    let locale = state.locale.current();
    let run_cache_root = state.runner.cache_root().to_path_buf();
    Ok(cache_scanner_impl::scan_global(&run_cache_root, locale).await)
}

#[tauri::command]
pub async fn cache_clean_global(
    app: AppHandle,
    state: State<'_, AppState>,
    cache_ids: Vec<String>,
    job_id: Option<String>,
) -> Result<CacheCleanResult, String> {
    let locale = state.locale.current();
    let sessions = state.runner.list_sessions();
    let run_cache_root = state.runner.cache_root().to_path_buf();
    Ok(cache_cleaner::clean_global(
        &app,
        &state.cache_scanner,
        &run_cache_root,
        &sessions,
        cache_ids,
        job_id,
        locale,
    )
    .await)
}

#[tauri::command]
pub async fn cache_git_gc(
    state: State<'_, AppState>,
    repo_path: String,
) -> Result<GitGcResult, String> {
    let locale = state.locale.current();
    cache_cleaner::git_gc(&state.git, &state.cache_scanner, &repo_path, locale).await
}
