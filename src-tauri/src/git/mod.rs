pub mod auto_fetch;
pub mod blame;
pub mod blob;
pub mod branch;
pub mod commit_ops;
pub mod compare;
pub mod config;
pub mod conflict;
pub mod diff;
pub mod import;
pub mod init_ignore;
pub mod log;
pub mod patch;
pub mod rebase;
pub mod reflog;
pub mod remote;
pub mod stash;
pub mod stats;
pub mod status;
pub mod tag;
pub mod watcher;
pub mod worktree;

use std::collections::{HashMap, HashSet};
use std::env;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::oneshot;
use tokio::time::timeout;

use crate::i18n::{pick, AppLocale, LocaleState};
use blob::{
    slice_text_lines_range, BlobSource, ContextSliceError, FileLinesRangeResult, MAX_BLOB_BYTES,
    MAX_CONTEXT_FILE_BYTES,
};
use branch::{
    parse_branches_output, parse_local_upstreams_output, parse_push_porcelain_output,
    parse_remote_branches_output, parse_rev_list_left_right_count, split_remote_branch_name,
    validate_branch_name, validate_git_ref, BranchInfo, ConflictResolution, MergePreview,
    MergeResult, MergeStrategy, PushBranchFailure, PushBranchesResult, PushRefOutcome, SyncResult,
};
use commit_ops::{
    clean_git_commit_msg_text, compose_commit_message, format_commit_failure,
    parse_head_commit_output, CommitOpResult, HeadCommitInfo, InProgressOperation, ResetMode,
    ResetPreview, UndoCommitResult,
};
use config::{
    build_repo_git_config, has_invalid_config_chars, parse_git_config_list_z,
    validate_autocrlf_value, validate_bool_config_value, validate_pull_rebase_value,
    GitConfigScope, RepoGitConfig, UpdateRepoGitConfigRequest,
};
use conflict::{
    has_residual_conflict_markers, parse_conflict_content, ConflictFileData,
    MAX_CONFLICT_FILE_BYTES,
};
use diff::{
    build_hunk_patch, build_untracked_file_diff, parse_unified_diff,
    parse_unified_diff_with_options, FileDiff, MAX_DIFF_BYTES,
};
pub use compare::{CompareMode, CompareSummary};
use log::{
    merge_numstat, parse_commit_files_z, parse_log_output, parse_log_output_with_signature,
    parse_numstat_z, validate_commit_hash, CommitFileChange, CommitLogPage, CommitSummary,
};
use patch::{
    build_untracked_patch_bytes, detect_mailbox_patch, parse_apply_numstat_z, PatchApplyResult,
    PatchExportResult, PatchPreviewResult, RawDiffScope, MAX_IMPORT_PATCH_BYTES, MAX_PATCH_BYTES,
};
use rebase::{
    build_interactive_rebase_artifacts, cleanup_interactive_rebase_dir, is_protected_branch_name,
    parse_interactive_commits_output, posix_single_quote, read_rebase_progress_from_git_dir,
    InteractiveRebaseCommitItem, InteractiveRebasePlanEntry, InteractiveRebasePreview,
    PullStrategy, RebasePreview, INTERACTIVE_REBASE_TEMP_DIR,
};
use reflog::{
    parse_name_rev_orphans, parse_reflog_output, validate_reflog_target, ReflogPage,
    MAX_REFLOG_LIMIT,
};
use remote::{
    classify_remote_error, encode_tagged_error, extract_http_credential_target,
    parse_clone_progress_line, parse_ls_remote_output, parse_remotes_verbose,
    redact_url_credentials, validate_folder_name, validate_remote_name, validate_remote_url,
    AskpassGuard, ClonePathCheck, CloneProgressPayload, CloneRepoRequest, RemoteAuthInput,
    RemoteErrorKind, RemoteInfo, RemoteProbeResult, GIT_CLONE_STALL_TIMEOUT,
    GIT_REMOTE_PROBE_TIMEOUT, PROGRESS_EMIT_INTERVAL,
};
use stash::{
    parse_stash_list, validate_stash_ref, StashApplyResult, StashEntry, StashFileChange,
    StashPushMode,
};
use status::{
    collect_worktree_metadata, count_changed_paths, encode_repo_error, merge_status_numstat,
    parse_last_commit_line, parse_porcelain_v2_z, RepoErrorKind, RepoStatus, RepoStatusSummary,
};
use tag::{parse_tags_output, validate_tag_name, TagInfo};
use worktree::{
    count_porcelain_v1_z_changes, parse_worktree_list_porcelain_z, MergedWorktreeOutcome,
    WorktreeInfo,
};

pub(super) const GIT_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
pub(super) const GIT_IO_TIMEOUT: Duration = Duration::from_secs(30);
const GIT_COMMIT_TIMEOUT: Duration = Duration::from_secs(120);
const GIT_NETWORK_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_REFSPECS_PER_PUSH: usize = 50;
/// 单次批量状态摘要最多处理的仓库数
pub const MAX_STATUS_SUMMARY_PATHS: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitEnvironment {
    pub available: bool,
    pub version: Option<String>,
    pub executable_path: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoInspection {
    pub root_path: String,
    pub name: String,
    pub head_label: String,
    pub is_detached: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    pub hash: String,
    pub branch: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HunkAction {
    Stage,
    Unstage,
    Discard,
}

impl HunkAction {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "stage" => Some(Self::Stage),
            "unstage" => Some(Self::Unstage),
            "discard" => Some(Self::Discard),
            _ => None,
        }
    }
}

/// 沿给定路径的父级链向上寻找最近的现存目录，用作「变更文件夹」选择器的默认起始目录。
/// 若一路向上直至根目录都不存在其他可用目录，则返回 None 交由系统选择默认目录。
pub fn suggest_existing_ancestor_dir(raw_path: &str) -> Option<String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = Path::new(trimmed);
    for ancestor in path.ancestors().skip(1) {
        if ancestor.as_os_str().is_empty() || ancestor.parent().is_none() {
            break;
        }
        if ancestor.is_dir() {
            return Some(ancestor.to_string_lossy().into_owned());
        }
    }
    None
}

pub struct GitService {
    pub(super) locale: Arc<LocaleState>,
}

impl GitService {
    pub fn with_locale(locale: Arc<LocaleState>) -> Self {
        Self { locale }
    }

    pub async fn check_environment(&self) -> GitEnvironment {
        let locale = self.locale.current();
        let executable_path = find_git_executable();

        match self.run_git(None, &["--version"], GIT_PROBE_TIMEOUT).await {
            Ok(stdout) => {
                let raw = stdout.trim();
                let version = raw
                    .strip_prefix("git version ")
                    .unwrap_or(raw)
                    .trim()
                    .to_string();
                let message = match locale {
                    AppLocale::ZhCn => format!("本机 Git 已就绪（{version}）"),
                    AppLocale::En => format!("Local Git ready ({version})"),
                };
                GitEnvironment {
                    available: true,
                    version: Some(version),
                    executable_path,
                    message,
                }
            }
            Err(err) => GitEnvironment {
                available: false,
                version: None,
                executable_path,
                message: err,
            },
        }
    }

    pub async fn inspect_repo(&self, path: &Path) -> Result<RepoInspection, String> {
        let locale = self.locale.current();
        if !path.exists() {
            return Err(pick(
                locale,
                "目标目录不存在，请重新选择",
                "Target directory does not exist",
            )
            .to_string());
        }
        if !path.is_dir() {
            return Err(pick(
                locale,
                "请选择一个目录而不是单个文件",
                "Please select a directory rather than a file",
            )
            .to_string());
        }

        let toplevel = self
            .run_git(
                Some(path),
                &["rev-parse", "--show-toplevel"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .map_err(|err| {
                let lower = err.to_ascii_lowercase();
                if lower.contains("not a git repository") {
                    pick(
                        locale,
                        "所选目录不是有效的 Git 仓库",
                        "Selected directory is not a Git repository",
                    )
                    .to_string()
                } else {
                    err
                }
            })?;

        let raw_root = PathBuf::from(toplevel.trim());
        let root = std::fs::canonicalize(&raw_root).unwrap_or(raw_root);
        let root_path = root.to_string_lossy().into_owned();
        let name = root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| root_path.clone());

        let (head_label, is_detached) = self.resolve_head_label(&root).await;

        Ok(RepoInspection {
            root_path,
            name,
            head_label,
            is_detached,
        })
    }

    pub async fn status(&self, repo_path: &Path) -> Result<RepoStatus, String> {
        self.ensure_repo_root(repo_path)?;
        let bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["status", "--porcelain=v2", "--branch", "-z", "-uall"],
                GIT_IO_TIMEOUT,
            )
            .await
            .map_err(|err| {
                let (kind, msg) = self.classify_repo_git_error(repo_path, err);
                if matches!(kind, RepoErrorKind::Missing | RepoErrorKind::NotGit) {
                    encode_repo_error(kind, &msg)
                } else {
                    msg
                }
            })?;

        let mut status = parse_porcelain_v2_z(&bytes);
        if status.is_detached && status.branch.is_empty() {
            if let Ok(hash) = self
                .run_git(
                    Some(repo_path),
                    &["rev-parse", "--short", "HEAD"],
                    GIT_PROBE_TIMEOUT,
                )
                .await
            {
                let trimmed = hash.trim();
                if !trimmed.is_empty() {
                    status.branch = trimmed.to_string();
                }
            }
        }
        if status.branch.is_empty() {
            status.branch = "HEAD".to_string();
        }

        let need_staged_stats = !status.staged.is_empty();
        let need_unstaged_stats = status
            .unstaged
            .iter()
            .any(|f| f.status != "?" && f.status != "U");
        let worktree_inputs: Vec<(String, bool, bool)> = status
            .unstaged
            .iter()
            .map(|f| (f.path.clone(), f.status != "D", f.status == "?"))
            .collect();
        let repo_path_owned = repo_path.to_path_buf();

        let staged_stats_fut = async {
            if !need_staged_stats {
                return None;
            }
            self.run_git_raw_no_locks(
                Some(repo_path),
                &["diff", "--cached", "--no-ext-diff", "--numstat", "-M", "-z"],
                GIT_IO_TIMEOUT,
            )
            .await
            .ok()
            .map(|out| parse_numstat_z(&out))
        };

        let unstaged_stats_fut = async {
            if !need_unstaged_stats {
                return None;
            }
            self.run_git_raw_no_locks(
                Some(repo_path),
                &["diff", "--no-ext-diff", "--numstat", "-M", "-z"],
                GIT_IO_TIMEOUT,
            )
            .await
            .ok()
            .map(|out| parse_numstat_z(&out))
        };

        let worktree_meta_fut = async {
            if worktree_inputs.is_empty() {
                return Vec::new();
            }
            tokio::task::spawn_blocking(move || {
                collect_worktree_metadata(&repo_path_owned, &worktree_inputs)
            })
            .await
            .unwrap_or_default()
        };

        let (staged_stats, unstaged_stats, worktree_meta, in_progress_op, head_commit) = tokio::join!(
            staged_stats_fut,
            unstaged_stats_fut,
            worktree_meta_fut,
            self.read_in_progress_operation(repo_path),
            self.read_head_commit_info(repo_path, status.is_initial_commit),
        );

        if let Some(stats) = staged_stats.as_ref() {
            merge_status_numstat(&mut status.staged, stats);
        }
        if let Some(stats) = unstaged_stats.as_ref() {
            merge_status_numstat(&mut status.unstaged, stats);
        }
        for (file, meta) in status.unstaged.iter_mut().zip(worktree_meta) {
            file.worktree_stamp = meta.stamp;
            if file.status == "?" {
                if let Some(lines) = meta.untracked_additions {
                    file.additions = Some(lines);
                    file.deletions = Some(0);
                }
            }
        }
        if let Some(op) = in_progress_op {
            if op.kind == "merge" {
                status.is_merging = true;
                status.merge_head = Some(op.head.clone());
                status.merge_message = op.message.clone();
            }
            status.in_progress_op = Some(op);
        }
        status.head_commit = head_commit;
        Ok(status)
    }

    /// 批量读取仓库状态摘要：4 路动态并发池按需领取任务避免慢仓队头阻塞，单仓失败不影响其他仓库。
    pub async fn status_summaries(&self, paths: &[String]) -> Vec<RepoStatusSummary> {
        if paths.is_empty() {
            return Vec::new();
        }
        let next_idx = AtomicUsize::new(0);
        let (w0, w1, w2, w3) = tokio::join!(
            self.status_summary_worker(paths, &next_idx),
            self.status_summary_worker(paths, &next_idx),
            self.status_summary_worker(paths, &next_idx),
            self.status_summary_worker(paths, &next_idx),
        );
        let mut indexed = Vec::with_capacity(paths.len());
        indexed.extend(w0);
        indexed.extend(w1);
        indexed.extend(w2);
        indexed.extend(w3);
        indexed.sort_by_key(|(idx, _)| *idx);
        indexed.into_iter().map(|(_, summary)| summary).collect()
    }

    async fn status_summary_worker(
        &self,
        paths: &[String],
        next_idx: &AtomicUsize,
    ) -> Vec<(usize, RepoStatusSummary)> {
        let mut results = Vec::new();
        loop {
            let idx = next_idx.fetch_add(1, Ordering::Relaxed);
            let Some(path) = paths.get(idx) else {
                break;
            };
            results.push((idx, self.status_summary(path).await));
        }
        results
    }

    async fn status_summary(&self, raw_path: &str) -> RepoStatusSummary {
        let trimmed = raw_path.trim();
        let repo_path = Path::new(trimmed);
        if let Err((kind, err)) = self.check_repo_root(repo_path) {
            return RepoStatusSummary::failed_with_kind(trimmed, err, kind);
        }

        let (status_res, log_res, remote_res) = tokio::join!(
            self.run_git_raw_no_locks(
                Some(repo_path),
                &["status", "--porcelain=v2", "--branch", "-z", "-uall"],
                GIT_PROBE_TIMEOUT,
            ),
            self.run_git_raw_no_locks(
                Some(repo_path),
                &["log", "-1", "--format=%ct%x1f%h"],
                GIT_PROBE_TIMEOUT,
            ),
            self.run_git_raw_no_locks(Some(repo_path), &["remote"], GIT_PROBE_TIMEOUT),
        );

        let status_bytes = match status_res {
            Ok(bytes) => bytes,
            Err(err) => {
                let (kind, msg) = self.classify_repo_git_error(repo_path, err);
                return RepoStatusSummary::failed_with_kind(trimmed, msg, kind);
            }
        };
        let status = parse_porcelain_v2_z(&status_bytes);

        // 空仓库没有提交时 log 会失败，按无提交时间处理
        let (last_commit_at, short_hash) = match log_res {
            Ok(bytes) => parse_last_commit_line(&String::from_utf8_lossy(&bytes)),
            Err(_) => (None, None),
        };
        let has_remote = remote_res
            .map(|bytes| !String::from_utf8_lossy(&bytes).trim().is_empty())
            .unwrap_or(false);

        let branch = if status.is_detached {
            short_hash
        } else if status.branch.is_empty() {
            None
        } else {
            Some(status.branch.clone())
        };

        let change_count = count_changed_paths(&status);

        RepoStatusSummary {
            path: trimmed.to_string(),
            branch,
            is_detached: status.is_detached,
            upstream: status.upstream,
            ahead: status.ahead,
            behind: status.behind,
            change_count,
            last_commit_at,
            has_remote,
            error: None,
            error_kind: None,
        }
    }

    pub async fn diff_file(
        &self,
        repo_path: &Path,
        file_path: &str,
        staged: bool,
        is_untracked: bool,
    ) -> Result<FileDiff, String> {
        self.diff_file_with_options(repo_path, file_path, staged, is_untracked, false)
            .await
    }

    pub async fn diff_file_with_options(
        &self,
        repo_path: &Path,
        file_path: &str,
        staged: bool,
        is_untracked: bool,
        ignore_whitespace: bool,
    ) -> Result<FileDiff, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        if !staged && is_untracked {
            let target = self.resolve_safe_repo_subpath(repo_path, file_path)?;
            let meta = std::fs::metadata(&target).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取未跟踪文件信息失败: {err}"),
                AppLocale::En => format!("Failed to inspect untracked file: {err}"),
            })?;
            let byte_size = meta.len() as usize;
            if byte_size > MAX_DIFF_BYTES {
                return Ok(FileDiff {
                    too_large: true,
                    ..diff::empty_diff(file_path, false, true, byte_size)
                });
            }
            let bytes = std::fs::read(&target).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取文件内容失败: {err}"),
                AppLocale::En => format!("Failed to read file contents: {err}"),
            })?;
            return Ok(build_untracked_file_diff(&bytes, file_path));
        }

        let mut args = vec![
            "--literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "--no-color",
            "--unified=3",
        ];
        if ignore_whitespace {
            args.push("-w");
        }
        if staged {
            args.push("--cached");
        }
        args.push("--");
        args.push(file_path);

        let raw_bytes = match self
            .run_git_raw_bounded(
                Some(repo_path),
                false,
                &args,
                GIT_IO_TIMEOUT,
                MAX_DIFF_BYTES,
            )
            .await?
        {
            BoundedGitStdout::Complete(bytes) => bytes,
            BoundedGitStdout::ExceededLimit(bytes) => {
                return Ok(FileDiff {
                    too_large: true,
                    ..diff::empty_diff(file_path, staged, false, bytes)
                });
            }
        };
        let text = String::from_utf8_lossy(&raw_bytes);
        let mut diff = parse_unified_diff(&text, file_path, staged);
        if matches!(text, std::borrow::Cow::Owned(_)) {
            // 含无效字节时仍可预览，但不提供可写入索引或工作区的补丁头。
            diff.file_header.clear();
            diff.byte_size = raw_bytes.len();
        }
        Ok(diff)
    }

    pub async fn stage_paths(&self, repo_path: &Path, paths: &[String]) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        let mut args = vec!["--literal-pathspecs", "add", "-A"];
        if !paths.is_empty() {
            args.push("--");
            args.extend(paths.iter().map(String::as_str));
        }
        self.run_git_raw(Some(repo_path), &args, None, GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn unstage_paths(&self, repo_path: &Path, paths: &[String]) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        let has_head = self
            .run_git_raw(
                Some(repo_path),
                &["rev-parse", "--verify", "--quiet", "HEAD"],
                None,
                GIT_PROBE_TIMEOUT,
            )
            .await
            .is_ok();

        let mut args = if has_head {
            vec!["--literal-pathspecs", "reset", "-q", "HEAD"]
        } else {
            vec!["--literal-pathspecs", "rm", "--cached", "-r", "-f", "--ignore-unmatch"]
        };

        if paths.is_empty() {
            if !has_head {
                args.push(".");
            }
        } else {
            args.push("--");
            args.extend(paths.iter().map(String::as_str));
        }

        self.run_git_raw(Some(repo_path), &args, None, GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn discard_paths(
        &self,
        repo_path: &Path,
        tracked_paths: &[String],
        untracked_paths: &[String],
    ) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;

        if tracked_paths.is_empty() && untracked_paths.is_empty() {
            return Ok(());
        }

        let mut to_clean: Vec<_> = untracked_paths.iter().map(String::as_str).collect();
        self.check_discard_paths(repo_path, tracked_paths, &mut to_clean, false).await?;

        let mut clean = vec!["--literal-pathspecs", "clean", "-f"];
        if !tracked_paths.is_empty() {
            // checkout 可能因索引锁等失败，必须先成功还原，再删除未跟踪文件。
            let mut args = vec!["--literal-pathspecs", "checkout", "--"];
            args.extend(tracked_paths.iter().map(String::as_str));
            self.run_git_raw(Some(repo_path), &args, None, GIT_IO_TIMEOUT)
                .await?;

            if !to_clean.is_empty() {
                // checkout 钩子可能重写目录或索引。仅恢复忽略规则时沿用预检的文件名单。
                let restored_ignore = tracked_paths
                    .iter()
                    .any(|path| Path::new(path).ends_with(".gitignore"));
                self.check_discard_paths(repo_path, &[], &mut to_clean, restored_ignore).await?;
                if restored_ignore {
                    clean.push("-x");
                }
            }
        }

        if to_clean.is_empty() {
            return Ok(());
        }
        clean.push("--");
        clean.extend(to_clean.iter().copied());
        self.run_git_raw(Some(repo_path), &clean, None, GIT_IO_TIMEOUT).await?;
        // git clean 跳过已被跟踪或忽略的文件时仍会返回成功。
        if to_clean.iter().any(|rel| repo_path.join(rel).symlink_metadata().is_ok()) {
            return Err(pick(
                self.locale.current(),
                "部分文件未被删除，请刷新后重试",
                "Some files were not removed. Refresh and retry.",
            )
            .to_string());
        }
        Ok(())
    }

    // -t 区分可还原的索引项 H、未跟踪项 ? 和冲突项 M。已消失的未跟踪项无需清理。
    async fn check_discard_paths(
        &self,
        repo_path: &Path,
        tracked: &[String],
        untracked: &mut Vec<&str>,
        include_ignored: bool,
    ) -> Result<(), String> {
        let mut list = vec!["--literal-pathspecs", "ls-files", "-t", "-z", "--cached"];
        if !untracked.is_empty() {
            list.push("--others");
            if !include_ignored {
                list.push("--exclude-standard");
            }
        }
        list.push("--");
        for path in tracked.iter().map(String::as_str).chain(untracked.iter().copied()) {
            self.check_file_restore_target(repo_path, path)?;
            list.push(path);
        }
        let raw = self.run_git_raw_no_locks(Some(repo_path), &list, GIT_IO_TIMEOUT).await?;
        let files: HashMap<_, _> = raw
            .split(|&b| b == 0)
            .filter_map(|entry| entry.get(2..).map(|path| (path, entry[0])))
            .collect();
        untracked.retain(|rel| repo_path.join(rel).symlink_metadata().is_ok());
        if tracked.iter().any(|path| files.get(path.as_bytes()) != Some(&b'H'))
            || untracked.iter().any(|path| files.get(path.as_bytes()) != Some(&b'?'))
        {
            return Err(pick(
                self.locale.current(),
                "所选文件的状态已变化，请刷新后重试",
                "A selected file has changed status. Refresh and retry.",
            )
            .to_string());
        }
        Ok(())
    }

    pub async fn apply_hunk(
        &self,
        repo_path: &Path,
        file_header: &str,
        hunk_raw_patch: &str,
        action: HunkAction,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        if file_header.trim().is_empty() || hunk_raw_patch.trim().is_empty() {
            return Err(pick(
                locale,
                "变更块补丁数据不完整，请刷新后重试",
                "Incomplete hunk patch data; please refresh and retry",
            )
            .to_string());
        }

        let aligned = diff::align_hunk_for_apply(hunk_raw_patch, action);
        let patch = build_hunk_patch(file_header, aligned.as_deref().unwrap_or(hunk_raw_patch));
        let args: &[&str] = match action {
            HunkAction::Stage => &["apply", "--cached", "--recount", "--whitespace=nowarn", "-"],
            HunkAction::Unstage => &[
                "apply",
                "--cached",
                "--reverse",
                "--recount",
                "--whitespace=nowarn",
                "-",
            ],
            HunkAction::Discard => &["apply", "--reverse", "--recount", "--whitespace=nowarn", "-"],
        };

        self.run_git_raw(Some(repo_path), args, Some(patch.as_bytes()), GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn commit(&self, repo_path: &Path, message: &str) -> Result<CommitResult, String> {
        self.commit_with_options(repo_path, message, false).await
    }

    pub async fn commit_with_options(
        &self,
        repo_path: &Path,
        message: &str,
        no_verify: bool,
    ) -> Result<CommitResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = message.trim();
        if trimmed.is_empty() {
            return Err(pick(
                locale,
                "提交说明不能为空",
                "Commit message cannot be empty",
            )
            .to_string());
        }

        let mut args = vec!["commit"];
        if no_verify {
            args.push("--no-verify");
        }
        args.extend(["-F", "-"]);

        let output = self
            .run_git_output_inner(
                Some(repo_path),
                false,
                &args,
                Some(trimmed.as_bytes()),
                GIT_COMMIT_TIMEOUT,
            )
            .await?;

        if !output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            let lower = format!("{stderr}\n{stdout}").to_ascii_lowercase();
            if lower.contains("now empty") || lower.contains("nothing to commit") {
                if let Some(op) = self.read_in_progress_operation(repo_path).await {
                    if op.kind == "cherry-pick" || op.kind == "revert" {
                        return Err(match (locale, op.kind.as_str()) {
                            (AppLocale::ZhCn, "cherry-pick") => {
                                "冲突解决后工作区与当前分支完全一致，无新增改动可提交。请点击上方横幅的「中止拣选」退出当前状态。".to_string()
                            }
                            (AppLocale::En, "cherry-pick") => {
                                "Resolved changes match the current branch with nothing to commit. Click \"Abort Cherry-pick\" in the banner to finish cleanly.".to_string()
                            }
                            (AppLocale::ZhCn, _) => {
                                "冲突解决后工作区与当前分支完全一致，无新增改动可提交。请点击上方横幅的「中止还原」退出当前状态。".to_string()
                            }
                            (AppLocale::En, _) => {
                                "Resolved changes match the current branch with nothing to commit. Click \"Abort Revert\" in the banner to finish cleanly.".to_string()
                            }
                        });
                    }
                }
            }
            return Err(format_commit_failure(
                output.status.code(),
                &stdout,
                &stderr,
                no_verify,
                locale,
            ));
        }

        let hash = self
            .run_git(
                Some(repo_path),
                &["rev-parse", "--short", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|_| "HEAD".to_string());
        let (branch, _) = self.resolve_head_label(repo_path).await;

        Ok(CommitResult { hash, branch })
    }

    /// 修改最近一次本地提交（`git commit --amend`）；强防呆拦截已推送至远端、进行中操作与分离头指针。
    pub async fn commit_amend(
        &self,
        repo_path: &Path,
        message: &str,
    ) -> Result<CommitResult, String> {
        self.commit_amend_with_options(repo_path, message, false)
            .await
    }

    pub async fn commit_amend_with_options(
        &self,
        repo_path: &Path,
        message: &str,
        no_verify: bool,
    ) -> Result<CommitResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = message.trim();
        if trimmed.is_empty() {
            return Err(pick(
                locale,
                "提交说明不能为空",
                "Commit message cannot be empty",
            )
            .to_string());
        }

        self.ensure_ready_for_head_rewrite(repo_path).await?;
        if self.is_commit_pushed(repo_path, "HEAD").await {
            return Err(pick(
                locale,
                "上次提交已推送至远端，已禁用修改上次提交以防历史分叉；请新建提交或前往历史页使用安全还原",
                "The last commit has already been pushed to a remote. Amending is blocked to prevent history divergence; create a new commit or use Revert in History.",
            )
            .to_string());
        }

        let mut args = vec!["commit", "--amend"];
        if no_verify {
            args.push("--no-verify");
        }
        args.extend(["-F", "-"]);

        let output = self
            .run_git_output_inner(
                Some(repo_path),
                false,
                &args,
                Some(trimmed.as_bytes()),
                GIT_COMMIT_TIMEOUT,
            )
            .await?;

        if !output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format_commit_failure(
                output.status.code(),
                &stdout,
                &stderr,
                no_verify,
                locale,
            ));
        }

        let hash = self
            .run_git(
                Some(repo_path),
                &["rev-parse", "--short", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|_| "HEAD".to_string());
        let (branch, _) = self.resolve_head_label(repo_path).await;

        Ok(CommitResult { hash, branch })
    }

    /// 撤回最近一次本地提交（保留所有改动在暂存区）；兼容仓库唯一根提交并硬拦截已推送提交。
    pub async fn undo_last_commit(&self, repo_path: &Path) -> Result<UndoCommitResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        self.ensure_ready_for_head_rewrite(repo_path).await?;

        if self.is_commit_pushed(repo_path, "HEAD").await {
            return Err(pick(
                locale,
                "上次提交已推送至远端，已禁用撤回提交以防历史分叉；请前往历史页使用安全还原",
                "The last commit has already been pushed to a remote. Undoing is blocked to prevent history divergence; use Revert in History instead.",
            )
            .to_string());
        }

        let Some(head_info) = self.read_head_commit_info(repo_path, false).await else {
            return Err(pick(
                locale,
                "当前分支尚无提交记录，无法撤回",
                "Current branch has no commits to undo",
            )
            .to_string());
        };

        let message = compose_commit_message(&head_info.subject, &head_info.body);
        let was_root_commit = head_info.parent_count == 0;

        if was_root_commit {
            self.run_git(Some(repo_path), &["update-ref", "-d", "HEAD"], GIT_IO_TIMEOUT)
                .await?;
        } else {
            self.run_git(
                Some(repo_path),
                &["reset", "--soft", "HEAD~1"],
                GIT_IO_TIMEOUT,
            )
            .await?;
        }

        Ok(UndoCommitResult {
            undone_hash: head_info.hash,
            undone_short_hash: head_info.short_hash,
            message,
            was_root_commit,
        })
    }

    /// 预检将当前分支重置到指定提交的影响范围（回退提交数、是否含已推送提交、当前脏文件数）。
    pub async fn reset_preview(
        &self,
        repo_path: &Path,
        target_hash: &str,
    ) -> Result<ResetPreview, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = target_hash.trim();
        if !validate_commit_hash(trimmed) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }

        let target_arg = format!("{trimmed}^{{commit}}");
        let head_args = ["log", "-1", "--format=%H%x1f%h", "HEAD"];
        let target_args = ["log", "-1", "--format=%H%x1f%h%x1f%s", target_arg.as_str()];
        let remote_args = [
            "for-each-ref",
            "--count=1",
            "--format=%(refname)",
            "refs/remotes",
        ];
        let (head_res, target_res, status_res, remotes_res) = tokio::join!(
            self.run_git_raw_no_locks(Some(repo_path), &head_args, GIT_PROBE_TIMEOUT),
            self.run_git_raw_no_locks(Some(repo_path), &target_args, GIT_PROBE_TIMEOUT),
            self.status(repo_path),
            self.run_git_raw_no_locks(Some(repo_path), &remote_args, GIT_PROBE_TIMEOUT),
        );

        let head_raw = head_res.map_err(|_| {
            pick(locale, "当前分支尚无提交记录", "Current branch has no commits yet").to_string()
        })?;
        let head_line = String::from_utf8_lossy(&head_raw);
        let mut head_parts = head_line.trim().splitn(2, '\x1f');
        let head_full_hash = head_parts.next().unwrap_or("").trim().to_string();
        let current_head_short_hash = head_parts.next().unwrap_or("").trim().to_string();
        if head_full_hash.is_empty() {
            return Err(
                pick(locale, "无法定位当前 HEAD 提交", "Failed to resolve current HEAD commit")
                    .to_string(),
            );
        }

        let target_raw = target_res.map_err(|_| {
            pick(locale, "未找到指定的目标提交", "Target commit not found").to_string()
        })?;
        let target_line = String::from_utf8_lossy(&target_raw);
        let mut target_parts = target_line.trim().splitn(3, '\x1f');
        let resolved_target_hash = target_parts.next().unwrap_or("").trim().to_string();
        let target_short_hash = target_parts.next().unwrap_or("").trim().to_string();
        let target_subject = target_parts.next().unwrap_or("").trim().to_string();
        if resolved_target_hash.is_empty() {
            return Err(
                pick(locale, "未找到指定的目标提交", "Target commit not found").to_string(),
            );
        }

        let status = status_res?;
        let dirty_count = count_changed_paths(&status);
        let current_branch = status.branch;
        let has_remote_refs = remotes_res
            .map(|bytes| !String::from_utf8_lossy(&bytes).trim().is_empty())
            .unwrap_or(false);

        let is_same_as_head = resolved_target_hash == head_full_hash;
        let range = format!("{resolved_target_hash}..HEAD");
        let ancestor_args = [
            "merge-base",
            "--is-ancestor",
            resolved_target_hash.as_str(),
            "HEAD",
        ];
        let total_args = ["rev-list", "--count", range.as_str()];
        let (ancestor_res, total_res) = tokio::join!(
            self.run_git_raw_no_locks(Some(repo_path), &ancestor_args, GIT_PROBE_TIMEOUT),
            self.run_git_raw_no_locks(Some(repo_path), &total_args, GIT_PROBE_TIMEOUT),
        );

        let is_target_ancestor = ancestor_res.is_ok();
        let commits_to_rewind = if is_same_as_head {
            0
        } else {
            total_res
                .ok()
                .and_then(|bytes| String::from_utf8_lossy(&bytes).trim().parse::<u32>().ok())
                .unwrap_or(0)
        };

        let pushed_commits_count = if commits_to_rewind > 0 && has_remote_refs {
            let unpushed = self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["rev-list", "--count", &range, "--not", "--remotes"],
                    GIT_PROBE_TIMEOUT,
                )
                .await
                .ok()
                .and_then(|bytes| String::from_utf8_lossy(&bytes).trim().parse::<u32>().ok())
                .unwrap_or(0);
            commits_to_rewind.saturating_sub(unpushed)
        } else {
            0
        };

        Ok(ResetPreview {
            target_hash: resolved_target_hash,
            target_short_hash,
            target_subject,
            current_branch,
            current_head_short_hash,
            is_same_as_head,
            is_target_ancestor,
            commits_to_rewind,
            pushed_commits_count,
            dirty_count,
        })
    }

    /// 将当前分支重置到指定提交（支持 Soft / Mixed / Hard）；硬拦截已推送提交、进行中操作与分离头指针。
    pub async fn reset_branch(
        &self,
        repo_path: &Path,
        target_hash: &str,
        mode: ResetMode,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = target_hash.trim();
        if !validate_commit_hash(trimmed) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }

        self.ensure_ready_for_head_rewrite(repo_path).await?;
        let preview = self.reset_preview(repo_path, trimmed).await?;
        if preview.is_same_as_head {
            return Err(pick(
                locale,
                "目标提交已是当前 HEAD，无需重置",
                "Target commit is already the current HEAD",
            )
            .to_string());
        }
        if preview.pushed_commits_count > 0 {
            return Err(match locale {
                AppLocale::ZhCn => format!(
                    "待回退范围包含 {} 个已推送至远端的提交，已禁止重置以防历史分叉；请改用安全还原（Revert）",
                    preview.pushed_commits_count
                ),
                AppLocale::En => format!(
                    "{} commit(s) to rewind have already been pushed to a remote. Reset is blocked to prevent history divergence; use Revert instead.",
                    preview.pushed_commits_count
                ),
            });
        }

        self.run_git(
            Some(repo_path),
            &["reset", mode.as_flag(), &preview.target_hash],
            GIT_IO_TIMEOUT,
        )
        .await?;

        let short = &preview.target_short_hash;
        let summary = match (locale, mode) {
            (AppLocale::ZhCn, ResetMode::Soft) => {
                format!("已将分支重置至 {short}（改动保留在暂存区）")
            }
            (AppLocale::En, ResetMode::Soft) => {
                format!("Reset branch to {short} (changes kept staged)")
            }
            (AppLocale::ZhCn, ResetMode::Mixed) => {
                format!("已将分支重置至 {short}（改动保留在工作区）")
            }
            (AppLocale::En, ResetMode::Mixed) => {
                format!("Reset branch to {short} (changes kept in working tree)")
            }
            (AppLocale::ZhCn, ResetMode::Hard) => {
                format!("已硬重置分支至 {short}")
            }
            (AppLocale::En, ResetMode::Hard) => {
                format!("Hard reset branch to {short}")
            }
        };

        Ok(SyncResult {
            action: "reset".to_string(),
            summary,
        })
    }

    /// 安全还原指定提交（`git revert`）：自动拦截脏工作区、校验合并提交 `-m` 主线、返回冲突清单。
    pub async fn revert_commit(
        &self,
        repo_path: &Path,
        hash: &str,
        mainline: Option<u32>,
        no_commit: bool,
    ) -> Result<CommitOpResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = hash.trim();
        if !validate_commit_hash(trimmed) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }

        self.ensure_ready_for_commit_transfer(repo_path).await?;
        let parent_count = self.read_commit_parent_count(repo_path, trimmed).await?;
        let mainline_str = if parent_count > 1 {
            let m = mainline.ok_or_else(|| {
                pick(
                    locale,
                    "还原合并提交时必须指定要保留的父分支主线",
                    "Must choose a parent mainline when reverting a merge commit",
                )
                .to_string()
            })?;
            if m == 0 || m > parent_count {
                return Err(pick(
                    locale,
                    "非法的父分支主线编号",
                    "Invalid parent mainline number",
                )
                .to_string());
            }
            Some(m.to_string())
        } else {
            None
        };

        let mut args: Vec<&str> = vec!["revert"];
        if no_commit {
            args.push("--no-commit");
        } else {
            args.push("--no-edit");
        }
        if let Some(ref m) = mainline_str {
            args.push("-m");
            args.push(m.as_str());
        }
        args.push(trimmed);

        let short = &trimmed[..trimmed.len().min(7)];
        match self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await {
            Ok(output) => {
                let summary = summarize_sync_output(&output, || match (locale, no_commit) {
                    (AppLocale::ZhCn, true) => {
                        format!("已将提交 {short} 的反向改动写入暂存区，请审阅后提交")
                    }
                    (AppLocale::En, true) => {
                        format!("Staged revert changes for {short}; review and commit")
                    }
                    (AppLocale::ZhCn, false) => format!("已安全还原提交 {short}"),
                    (AppLocale::En, false) => format!("Reverted commit {short}"),
                });
                Ok(CommitOpResult {
                    action: "revert".to_string(),
                    summary,
                    has_conflicts: false,
                    conflicted_files: Vec::new(),
                    pending_commit: no_commit,
                })
            }
            Err(err) => {
                let (in_progress, conflicted_files) = match self.status(repo_path).await {
                    Ok(st) => (
                        st.in_progress_op.is_some(),
                        st.unstaged
                            .into_iter()
                            .filter(|f| f.status == "U")
                            .map(|f| f.path)
                            .collect::<Vec<_>>(),
                    ),
                    Err(_) => (false, Vec::new()),
                };

                if !conflicted_files.is_empty() {
                    let count = conflicted_files.len();
                    let summary = match locale {
                        AppLocale::ZhCn => {
                            format!("还原 {short} 产生 {count} 处冲突，请在变更视图解决后提交或中止还原")
                        }
                        AppLocale::En => {
                            format!("Reverting {short} produced {count} conflict(s). Resolve and commit, or abort the revert.")
                        }
                    };
                    return Ok(CommitOpResult {
                        action: "revert".to_string(),
                        summary,
                        has_conflicts: true,
                        conflicted_files,
                        pending_commit: true,
                    });
                }

                if in_progress {
                    let _ = self.revert_abort(repo_path).await;
                }
                let lower = err.to_ascii_lowercase();
                if lower.contains("nothing to commit") || lower.contains("empty") {
                    return Err(pick(
                        locale,
                        "该提交的改动已被后续提交抵消或移除，无需再次还原",
                        "Changes from this commit are already absent; nothing to revert",
                    )
                    .to_string());
                }
                Err(err)
            }
        }
    }

    pub async fn revert_abort(&self, repo_path: &Path) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        self.run_git(Some(repo_path), &["revert", "--abort"], GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    /// 拣选指定提交到当前分支（`git cherry-pick`）：自动拦截脏工作区、返回冲突清单并支持 `-x` 与 `--no-commit`。
    pub async fn cherry_pick(
        &self,
        repo_path: &Path,
        hash: &str,
        mainline: Option<u32>,
        no_commit: bool,
        append_origin: bool,
    ) -> Result<CommitOpResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = hash.trim();
        if !validate_commit_hash(trimmed) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }

        self.ensure_ready_for_commit_transfer(repo_path).await?;
        let parent_count = self.read_commit_parent_count(repo_path, trimmed).await?;
        let mainline_str = if parent_count > 1 {
            let m = mainline.ok_or_else(|| {
                pick(
                    locale,
                    "拣选合并提交时必须指定父分支主线",
                    "Must choose a parent mainline when cherry-picking a merge commit",
                )
                .to_string()
            })?;
            if m == 0 || m > parent_count {
                return Err(pick(
                    locale,
                    "非法的父分支主线编号",
                    "Invalid parent mainline number",
                )
                .to_string());
            }
            Some(m.to_string())
        } else {
            None
        };

        let mut args: Vec<&str> = vec!["cherry-pick"];
        if no_commit {
            args.push("--no-commit");
        } else if append_origin {
            args.push("-x");
        }
        if let Some(ref m) = mainline_str {
            args.push("-m");
            args.push(m.as_str());
        }
        args.push(trimmed);

        let short = &trimmed[..trimmed.len().min(7)];
        match self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await {
            Ok(output) => {
                let summary = summarize_sync_output(&output, || match (locale, no_commit) {
                    (AppLocale::ZhCn, true) => {
                        format!("已将提交 {short} 的改动拣选至暂存区，请审阅后提交")
                    }
                    (AppLocale::En, true) => {
                        format!("Staged cherry-picked changes from {short}; review and commit")
                    }
                    (AppLocale::ZhCn, false) => format!("已拣选提交 {short} 到当前分支"),
                    (AppLocale::En, false) => format!("Cherry-picked commit {short}"),
                });
                Ok(CommitOpResult {
                    action: "cherry-pick".to_string(),
                    summary,
                    has_conflicts: false,
                    conflicted_files: Vec::new(),
                    pending_commit: no_commit,
                })
            }
            Err(err) => {
                let (in_progress, conflicted_files) = match self.status(repo_path).await {
                    Ok(st) => (
                        st.in_progress_op.is_some(),
                        st.unstaged
                            .into_iter()
                            .filter(|f| f.status == "U")
                            .map(|f| f.path)
                            .collect::<Vec<_>>(),
                    ),
                    Err(_) => (false, Vec::new()),
                };

                if !conflicted_files.is_empty() {
                    let count = conflicted_files.len();
                    let summary = match locale {
                        AppLocale::ZhCn => {
                            format!("拣选 {short} 产生 {count} 处冲突，请在变更视图解决后提交或中止拣选")
                        }
                        AppLocale::En => {
                            format!("Cherry-picking {short} produced {count} conflict(s). Resolve and commit, or abort.")
                        }
                    };
                    return Ok(CommitOpResult {
                        action: "cherry-pick".to_string(),
                        summary,
                        has_conflicts: true,
                        conflicted_files,
                        pending_commit: true,
                    });
                }

                if in_progress {
                    let _ = self.cherry_pick_abort(repo_path).await;
                }
                let lower = err.to_ascii_lowercase();
                if lower.contains("now empty") || lower.contains("nothing to commit") {
                    return Err(pick(
                        locale,
                        "该提交的改动已存在于当前分支，无需重复拣选",
                        "Changes from this commit are already present on the current branch",
                    )
                    .to_string());
                }
                Err(err)
            }
        }
    }

    pub async fn cherry_pick_abort(&self, repo_path: &Path) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        self.run_git(Some(repo_path), &["cherry-pick", "--abort"], GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    /// 预览从指定提交到 HEAD 的交互式变基范围、各提交已推送状态与合并提交检测。
    pub async fn interactive_rebase_preview(
        &self,
        repo_path: &Path,
        start_commit_hash: &str,
    ) -> Result<InteractiveRebasePreview, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = start_commit_hash.trim();
        if !validate_commit_hash(trimmed) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }

        let resolved_bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--verify", &format!("{trimmed}^{{commit}}")],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .map_err(|_| pick(locale, "未找到指定提交", "Target commit not found").to_string())?;
        let start_full = String::from_utf8_lossy(&resolved_bytes).trim().to_string();

        if self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["merge-base", "--is-ancestor", &start_full, "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .is_err()
        {
            return Err(pick(
                locale,
                "只能对当前分支历史上的提交发起交互式变基",
                "Interactive rebase can only target commits in HEAD history",
            )
            .to_string());
        }

        let parents_bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-list", "--parents", "-n", "1", &start_full],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let parents_line = String::from_utf8_lossy(&parents_bytes);
        let mut parent_tokens = parents_line.split_whitespace();
        let _self_sha = parent_tokens.next();
        let first_parent = parent_tokens.next().map(ToString::to_string);
        let is_root = first_parent.is_none();

        let (base_hash, base_short_hash) = if let Some(ref p) = first_parent {
            let short = self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["rev-parse", "--short", p],
                    GIT_PROBE_TIMEOUT,
                )
                .await
                .ok()
                .map(|b| String::from_utf8_lossy(&b).trim().to_string())
                .filter(|s| !s.is_empty());
            (Some(p.clone()), short)
        } else {
            (None, None)
        };

        let rev_range = if let Some(ref base) = base_hash {
            format!("{base}..HEAD")
        } else {
            "HEAD".to_string()
        };

        let log_args = [
            "log",
            rev_range.as_str(),
            "--topo-order",
            "--format=%H%x1f%h%x1f%P%x1f%an%x1f%at%x1f%s%x1f%b%x1e",
        ];
        let remote_args = [
            "for-each-ref",
            "--count=1",
            "--format=%(refname)",
            "refs/remotes",
        ];
        let unpushed_args = ["rev-list", rev_range.as_str(), "--not", "--remotes"];

        let (status_res, log_res, remotes_res, unpushed_res) = tokio::join!(
            self.status(repo_path),
            self.run_git_raw_no_locks(Some(repo_path), &log_args, GIT_IO_TIMEOUT),
            self.run_git_raw_no_locks(Some(repo_path), &remote_args, GIT_PROBE_TIMEOUT),
            self.run_git_raw_no_locks(Some(repo_path), &unpushed_args, GIT_PROBE_TIMEOUT),
        );

        let status = status_res?;
        let dirty_count = count_changed_paths(&status);
        let is_detached = status.is_detached;
        let current_branch = status.branch;
        let current_head_short_hash = status
            .head_commit
            .as_ref()
            .map(|c| c.short_hash.clone())
            .unwrap_or_default();
        let is_protected_branch = !is_detached && is_protected_branch_name(&current_branch);
        let has_remote_refs = remotes_res
            .map(|bytes| !String::from_utf8_lossy(&bytes).trim().is_empty())
            .unwrap_or(false);

        let unpushed_hashes: HashSet<String> = unpushed_res
            .map(|bytes| {
                String::from_utf8_lossy(&bytes)
                    .lines()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .collect()
            })
            .unwrap_or_default();

        let log_raw = String::from_utf8_lossy(&log_res?).into_owned();
        let commits: Vec<InteractiveRebaseCommitItem> =
            parse_interactive_commits_output(&log_raw, &unpushed_hashes, has_remote_refs);

        let merge_commit_count = commits.iter().filter(|c| c.parent_count > 1).count() as u32;
        let has_merge_commits = merge_commit_count > 0;

        Ok(InteractiveRebasePreview {
            base_hash,
            base_short_hash,
            is_root,
            current_branch,
            current_head_short_hash,
            is_detached,
            is_protected_branch,
            dirty_count,
            has_merge_commits,
            merge_commit_count,
            commits,
        })
    }

    /// 执行预设序列的交互式变基（通过 `GIT_SEQUENCE_EDITOR` + `exec` 非交互完成重排/改写/压缩/静默并入/丢弃）。
    pub async fn interactive_rebase(
        &self,
        repo_path: &Path,
        base_hash: Option<&str>,
        is_root: bool,
        entries: Vec<InteractiveRebasePlanEntry>,
        autostash: bool,
    ) -> Result<CommitOpResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        let status = self.status(repo_path).await?;
        if status.in_progress_op.is_some() {
            return Err(pick(
                locale,
                "当前存在未完成的合并、变基、拣选或还原操作，请先完成或中止",
                "Another merge, rebase, cherry-pick, or revert operation is in progress",
            )
            .to_string());
        }
        if status.is_initial_commit {
            return Err(pick(
                locale,
                "当前分支尚无提交记录，无法执行变基",
                "Current branch has no commits yet",
            )
            .to_string());
        }
        if status.is_detached {
            return Err(pick(
                locale,
                "当前处于分离头指针状态，请先切回本地分支再执行变基",
                "HEAD is detached; switch to a local branch before rebasing",
            )
            .to_string());
        }

        let dirty_count = count_changed_paths(&status);
        if dirty_count > 0 && !autostash {
            return Err(match locale {
                AppLocale::ZhCn => format!(
                    "工作区存在 {dirty_count} 处未提交改动，请先储藏变更或勾选自动储藏（--autostash）后再变基"
                ),
                AppLocale::En => format!(
                    "Working tree has {dirty_count} uncommitted change(s); stash them or enable --autostash before rebasing"
                ),
            });
        }

        let rev_range = if is_root {
            "HEAD".to_string()
        } else {
            let base = base_hash
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    pick(locale, "缺少变基基准提交哈希", "Missing base commit hash").to_string()
                })?;
            if !validate_commit_hash(base) {
                return Err(pick(locale, "无效的变基基准提交", "Invalid rebase base commit").to_string());
            }
            if self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["merge-base", "--is-ancestor", base, "HEAD"],
                    GIT_PROBE_TIMEOUT,
                )
                .await
                .is_err()
            {
                return Err(pick(
                    locale,
                    "变基基准不在当前分支历史中",
                    "Rebase base is not an ancestor of HEAD",
                )
                .to_string());
            }
            format!("{base}..HEAD")
        };

        let merges_out = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-list", "--merges", "--count", rev_range.as_str()],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .ok()
            .and_then(|b| String::from_utf8_lossy(&b).trim().parse::<u32>().ok())
            .unwrap_or(0);
        if merges_out > 0 {
            return Err(pick(
                locale,
                "待整理区间包含合并提交，已拦截交互式变基以保护分支拓扑",
                "Range contains merge commits; interactive rebase is blocked to preserve topology",
            )
            .to_string());
        }

        let msg_raw = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["log", rev_range.as_str(), "--format=%H%x1f%s%x1f%b%x1e"],
                GIT_IO_TIMEOUT,
            )
            .await?;
        let mut commit_messages_by_hash = HashMap::new();
        for rec in String::from_utf8_lossy(&msg_raw).split('\x1e') {
            let trimmed = rec.trim_start_matches(['\r', '\n']);
            if trimmed.trim().is_empty() {
                continue;
            }
            let fields: Vec<&str> = trimmed.split('\x1f').collect();
            if fields.len() >= 3 {
                let h = fields[0].trim().to_string();
                let composed = compose_commit_message(fields[1], &fields[2..].join("\x1f"));
                commit_messages_by_hash.insert(h, composed);
            }
        }

        let git_dir = self.read_git_dir_path(repo_path).await.ok_or_else(|| {
            pick(locale, "无法定位仓库 .git 目录", "Failed to locate repository .git directory")
                .to_string()
        })?;
        cleanup_interactive_rebase_dir(&git_dir);

        let irebase_dir = git_dir.join(INTERACTIVE_REBASE_TEMP_DIR);
        std::fs::create_dir_all(&irebase_dir).map_err(|err| match locale {
            AppLocale::ZhCn => format!("创建变基临时目录失败: {err}"),
            AppLocale::En => format!("Failed to create temporary rebase directory: {err}"),
        })?;

        let artifacts = match build_interactive_rebase_artifacts(
            &entries,
            &commit_messages_by_hash,
            &irebase_dir,
            locale,
        ) {
            Ok(art) => art,
            Err(err) => {
                cleanup_interactive_rebase_dir(&git_dir);
                return Err(err);
            }
        };

        let todo_path = irebase_dir.join("todo");
        let actions_path = irebase_dir.join("actions.tsv");
        let seq_editor_path = irebase_dir.join("seq-editor.sh");

        let write_files_res: Result<(), std::io::Error> = (|| {
            std::fs::write(&todo_path, &artifacts.todo_content)?;
            std::fs::write(&actions_path, &artifacts.actions_tsv)?;
            for (path, content) in &artifacts.message_files {
                std::fs::write(path, content)?;
            }
            let script = format!(
                "#!/bin/sh\ncp {} \"$1\"\n",
                posix_single_quote(&todo_path.to_string_lossy())
            );
            std::fs::write(&seq_editor_path, script)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let perms = std::fs::Permissions::from_mode(0o700);
                std::fs::set_permissions(&seq_editor_path, perms)?;
            }
            Ok(())
        })();

        if let Err(err) = write_files_res {
            cleanup_interactive_rebase_dir(&git_dir);
            return Err(match locale {
                AppLocale::ZhCn => format!("写入变基编排脚本失败: {err}"),
                AppLocale::En => format!("Failed to write rebase sequence script: {err}"),
            });
        }

        let mut args: Vec<&str> = vec!["rebase", "-i"];
        if autostash {
            args.push("--autostash");
        }
        let target_arg = if is_root {
            "--root".to_string()
        } else {
            base_hash.unwrap_or("").trim().to_string()
        };
        args.push(&target_arg);

        let envs = [
            (
                "GIT_SEQUENCE_EDITOR".to_string(),
                posix_single_quote(&seq_editor_path.to_string_lossy()),
            ),
            ("GIT_EDITOR".to_string(), "true".to_string()),
            ("LC_MESSAGES".to_string(), "C".to_string()),
        ];

        let output = self
            .run_git_output_with_options(
                &args,
                GitExecOptions {
                    cwd: Some(repo_path),
                    extra_env: &envs,
                    limit: GIT_IO_TIMEOUT,
                    ..Default::default()
                },
            )
            .await;

        match output {
            Ok(out) if out.status.success() => {
                cleanup_interactive_rebase_dir(&git_dir);
                let stdout = String::from_utf8_lossy(&out.stdout);
                let summary = summarize_sync_output(&stdout, || {
                    pick(locale, "已完成交互式变基", "Interactive rebase completed").to_string()
                });
                Ok(CommitOpResult {
                    action: "interactive-rebase".to_string(),
                    summary,
                    has_conflicts: false,
                    conflicted_files: Vec::new(),
                    pending_commit: false,
                })
            }
            Ok(out) => {
                let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
                let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
                let detail = if !stderr.is_empty() { stderr } else { stdout };
                if let Ok(st) = self.status(repo_path).await {
                    let is_rebasing = st
                        .in_progress_op
                        .as_ref()
                        .map(|op| op.kind == "rebase")
                        .unwrap_or(false);
                    if is_rebasing {
                        let conflicted_files: Vec<String> = st
                            .unstaged
                            .iter()
                            .filter(|f| f.status == "U")
                            .map(|f| f.path.clone())
                            .collect();
                        let summary = Self::format_rebase_conflict_summary(
                            locale,
                            &st,
                            conflicted_files.len(),
                        );
                        return Ok(CommitOpResult {
                            action: "interactive-rebase".to_string(),
                            summary,
                            has_conflicts: true,
                            conflicted_files,
                            pending_commit: true,
                        });
                    }
                }
                cleanup_interactive_rebase_dir(&git_dir);
                Err(if detail.is_empty() {
                    pick(locale, "交互式变基执行失败", "Interactive rebase failed").to_string()
                } else {
                    detail
                })
            }
            Err(err) => {
                cleanup_interactive_rebase_dir(&git_dir);
                Err(err)
            }
        }
    }

    /// 预检将当前分支变基到目标分支/提交的影响范围（待重放提交数、其中已推送提交数、目标 ahead、是否已祖先、脏文件数、当前分支是否受保护）。
    pub async fn rebase_preview(
        &self,
        repo_path: &Path,
        onto: &str,
    ) -> Result<RebasePreview, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = onto.trim();
        if !validate_git_ref(trimmed) {
            return Err(
                pick(locale, "无效的变基目标引用", "Invalid rebase target reference").to_string(),
            );
        }

        let revision = self.branch_revision(repo_path, trimmed).await?;
        let onto_arg = format!("{revision}^{{commit}}");
        let head_args = ["log", "-1", "--format=%H%x1f%h", "HEAD"];
        let onto_args = ["log", "-1", "--format=%H%x1f%h%x1f%s", onto_arg.as_str()];
        let remote_args = [
            "for-each-ref",
            "--count=1",
            "--format=%(refname)",
            "refs/remotes",
        ];
        let (head_res, onto_res, status_res, remotes_res) = tokio::join!(
            self.run_git_raw_no_locks(Some(repo_path), &head_args, GIT_PROBE_TIMEOUT),
            self.run_git_raw_no_locks(Some(repo_path), &onto_args, GIT_PROBE_TIMEOUT),
            self.status(repo_path),
            self.run_git_raw_no_locks(Some(repo_path), &remote_args, GIT_PROBE_TIMEOUT),
        );

        let head_raw = head_res.map_err(|_| {
            pick(
                locale,
                "当前分支尚无提交记录",
                "Current branch has no commits yet",
            )
            .to_string()
        })?;
        let head_line = String::from_utf8_lossy(&head_raw);
        let mut head_parts = head_line.trim().splitn(2, '\x1f');
        let head_full_hash = head_parts.next().unwrap_or("").trim().to_string();
        let current_head_short_hash = head_parts.next().unwrap_or("").trim().to_string();
        if head_full_hash.is_empty() {
            return Err(pick(
                locale,
                "无法定位当前 HEAD 提交",
                "Failed to resolve current HEAD commit",
            )
            .to_string());
        }

        let onto_raw = onto_res.map_err(|_| {
            pick(
                locale,
                "未找到指定的目标分支或提交",
                "Target branch or commit not found",
            )
            .to_string()
        })?;
        let onto_line = String::from_utf8_lossy(&onto_raw);
        let mut onto_parts = onto_line.trim().splitn(3, '\x1f');
        let onto_hash = onto_parts.next().unwrap_or("").trim().to_string();
        let onto_short_hash = onto_parts.next().unwrap_or("").trim().to_string();
        let onto_subject = onto_parts.next().unwrap_or("").trim().to_string();
        if onto_hash.is_empty() {
            return Err(pick(
                locale,
                "未找到指定的目标分支或提交",
                "Target branch or commit not found",
            )
            .to_string());
        }

        let status = status_res?;
        let dirty_count = count_changed_paths(&status);
        let is_detached = status.is_detached;
        let current_branch = status.branch;
        let is_protected_branch = !is_detached && is_protected_branch_name(&current_branch);
        let has_remote_refs = remotes_res
            .map(|bytes| !String::from_utf8_lossy(&bytes).trim().is_empty())
            .unwrap_or(false);

        let is_same_as_head = onto_hash == head_full_hash;
        let lr_spec = format!("{onto_hash}...HEAD");
        let ancestor_args = ["merge-base", "--is-ancestor", onto_hash.as_str(), "HEAD"];
        let lr_args = ["rev-list", "--left-right", "--count", lr_spec.as_str()];
        let (ancestor_res, lr_res) = tokio::join!(
            self.run_git_raw_no_locks(Some(repo_path), &ancestor_args, GIT_PROBE_TIMEOUT),
            self.run_git_raw_no_locks(Some(repo_path), &lr_args, GIT_PROBE_TIMEOUT),
        );

        let is_already_ancestor = is_same_as_head || ancestor_res.is_ok();
        let (onto_ahead_count, commits_to_replay) = if is_already_ancestor {
            (0, 0)
        } else {
            lr_res
                .ok()
                .and_then(|bytes| parse_rev_list_left_right_count(&String::from_utf8_lossy(&bytes)))
                .unwrap_or((0, 0))
        };

        let pushed_commits_count = if commits_to_replay > 0 && has_remote_refs {
            let range = format!("{onto_hash}..HEAD");
            let unpushed = self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["rev-list", "--count", &range, "--not", "--remotes"],
                    GIT_PROBE_TIMEOUT,
                )
                .await
                .ok()
                .and_then(|bytes| String::from_utf8_lossy(&bytes).trim().parse::<u32>().ok())
                .unwrap_or(0);
            commits_to_replay.saturating_sub(unpushed)
        } else {
            0
        };

        Ok(RebasePreview {
            onto_ref: trimmed.to_string(),
            onto_hash,
            onto_short_hash,
            onto_subject,
            current_branch,
            current_head_short_hash,
            is_detached,
            is_same_as_head,
            is_already_ancestor,
            commits_to_replay,
            pushed_commits_count,
            onto_ahead_count,
            dirty_count,
            is_protected_branch,
        })
    }

    async fn run_git_rebase_non_interactive(
        &self,
        repo_path: &Path,
        args: &[&str],
    ) -> Result<String, String> {
        let locale = self.locale.current();
        let envs = [
            ("GIT_EDITOR".to_string(), "true".to_string()),
            ("GIT_SEQUENCE_EDITOR".to_string(), "true".to_string()),
            ("LC_MESSAGES".to_string(), "C".to_string()),
        ];
        let output = self
            .run_git_output_with_options(
                args,
                GitExecOptions {
                    cwd: Some(repo_path),
                    extra_env: &envs,
                    limit: GIT_IO_TIMEOUT,
                    ..Default::default()
                },
            )
            .await?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            return Err(if detail.is_empty() {
                pick(locale, "Git 变基命令执行失败", "Git rebase command failed").to_string()
            } else {
                detail
            });
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    fn format_rebase_conflict_summary(
        locale: AppLocale,
        status: &RepoStatus,
        conflict_count: usize,
    ) -> String {
        let step_text = status
            .in_progress_op
            .as_ref()
            .and_then(|op| op.rebase_progress.as_ref())
            .filter(|p| p.total_steps > 0)
            .map(|p| format!("{}/{}", p.current_step, p.total_steps));

        match (locale, step_text) {
            (AppLocale::ZhCn, Some(step)) => format!(
                "变基在第 {step} 步产生 {conflict_count} 处冲突，请在变更视图解决后继续变基、跳过或中止"
            ),
            (AppLocale::ZhCn, None) => format!(
                "变基产生 {conflict_count} 处冲突，请在变更视图解决后继续变基、跳过或中止"
            ),
            (AppLocale::En, Some(step)) => format!(
                "Rebase hit {conflict_count} conflict(s) at step {step}. Resolve and continue, skip, or abort."
            ),
            (AppLocale::En, None) => format!(
                "Rebase hit {conflict_count} conflict(s). Resolve and continue, skip, or abort."
            ),
        }
    }

    /// 执行变基（`git rebase [--autostash] <onto>`）；未开启 `--autostash` 且脏工作区时显式阻断，遇到冲突返回冲突清单并进入变基进行中状态。
    pub async fn rebase(
        &self,
        repo_path: &Path,
        onto: &str,
        autostash: bool,
    ) -> Result<CommitOpResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = onto.trim();
        if !validate_git_ref(trimmed) {
            return Err(
                pick(locale, "无效的变基目标引用", "Invalid rebase target reference").to_string(),
            );
        }

        let status = self.status(repo_path).await?;
        if status.in_progress_op.is_some() {
            return Err(pick(
                locale,
                "当前存在未完成的合并、变基、拣选或还原操作，请先完成或中止",
                "Another merge, rebase, cherry-pick, or revert operation is in progress",
            )
            .to_string());
        }
        if status.is_initial_commit {
            return Err(pick(
                locale,
                "当前分支尚无提交记录，无法执行变基",
                "Current branch has no commits yet",
            )
            .to_string());
        }
        if status.is_detached {
            return Err(pick(
                locale,
                "当前处于分离头指针状态，请先切回本地分支再执行变基",
                "HEAD is detached; switch to a local branch before rebasing",
            )
            .to_string());
        }

        let dirty_count = count_changed_paths(&status);
        if dirty_count > 0 && !autostash {
            return Err(match locale {
                AppLocale::ZhCn => format!(
                    "工作区存在 {dirty_count} 处未提交改动，请先储藏变更或勾选自动储藏（--autostash）后再变基"
                ),
                AppLocale::En => format!(
                    "Working tree has {dirty_count} uncommitted change(s); stash them or enable --autostash before rebasing"
                ),
            });
        }

        let mut args: Vec<&str> = vec!["rebase"];
        if autostash {
            args.push("--autostash");
        }
        let revision = self.branch_revision(repo_path, trimmed).await?;
        args.push(&revision);

        match self.run_git_rebase_non_interactive(repo_path, &args).await {
            Ok(output) => {
                let summary = summarize_sync_output(&output, || match locale {
                    AppLocale::ZhCn => format!("已将当前分支变基至 {trimmed}"),
                    AppLocale::En => format!("Rebased current branch onto {trimmed}"),
                });
                Ok(CommitOpResult {
                    action: "rebase".to_string(),
                    summary,
                    has_conflicts: false,
                    conflicted_files: Vec::new(),
                    pending_commit: false,
                })
            }
            Err(err) => {
                if let Ok(st) = self.status(repo_path).await {
                    let is_rebasing = st
                        .in_progress_op
                        .as_ref()
                        .map(|op| op.kind == "rebase")
                        .unwrap_or(false);
                    if is_rebasing {
                        let conflicted_files: Vec<String> = st
                            .unstaged
                            .iter()
                            .filter(|f| f.status == "U")
                            .map(|f| f.path.clone())
                            .collect();
                        let summary = Self::format_rebase_conflict_summary(
                            locale,
                            &st,
                            conflicted_files.len(),
                        );
                        return Ok(CommitOpResult {
                            action: "rebase".to_string(),
                            summary,
                            has_conflicts: true,
                            conflicted_files,
                            pending_commit: true,
                        });
                    }
                }
                Err(err)
            }
        }
    }

    /// 继续当前进行中的变基（强制注入 `GIT_EDITOR=true` 防止弹出编辑器挂死）。
    pub async fn rebase_continue(&self, repo_path: &Path) -> Result<CommitOpResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        let pre_status = self.status(repo_path).await?;
        let is_rebasing = pre_status
            .in_progress_op
            .as_ref()
            .map(|op| op.kind == "rebase")
            .unwrap_or(false);
        if !is_rebasing {
            return Err(pick(
                locale,
                "当前没有进行中的变基操作",
                "No rebase is currently in progress",
            )
            .to_string());
        }

        let unresolved: Vec<String> = pre_status
            .unstaged
            .iter()
            .filter(|f| f.status == "U")
            .map(|f| f.path.clone())
            .collect();
        if !unresolved.is_empty() {
            return Err(match locale {
                AppLocale::ZhCn => format!(
                    "仍有 {} 个冲突文件未解决，请全部解决并暂存后再继续变基",
                    unresolved.len()
                ),
                AppLocale::En => format!(
                    "{} conflicted file(s) remain unresolved; resolve and stage all conflicts before continuing",
                    unresolved.len()
                ),
            });
        }

        match self
            .run_git_rebase_non_interactive(repo_path, &["rebase", "--continue"])
            .await
        {
            Ok(output) => {
                if let Some(git_dir) = self.read_git_dir_path(repo_path).await {
                    cleanup_interactive_rebase_dir(&git_dir);
                }
                let summary = summarize_sync_output(&output, || {
                    pick(locale, "变基已完成", "Rebase completed").to_string()
                });
                Ok(CommitOpResult {
                    action: "rebase-continue".to_string(),
                    summary,
                    has_conflicts: false,
                    conflicted_files: Vec::new(),
                    pending_commit: false,
                })
            }
            Err(err) => {
                if let Ok(st) = self.status(repo_path).await {
                    let still_rebasing = st
                        .in_progress_op
                        .as_ref()
                        .map(|op| op.kind == "rebase")
                        .unwrap_or(false);
                    if still_rebasing {
                        let conflicted_files: Vec<String> = st
                            .unstaged
                            .iter()
                            .filter(|f| f.status == "U")
                            .map(|f| f.path.clone())
                            .collect();
                        if !conflicted_files.is_empty() {
                            let summary = Self::format_rebase_conflict_summary(
                                locale,
                                &st,
                                conflicted_files.len(),
                            );
                            return Ok(CommitOpResult {
                                action: "rebase-continue".to_string(),
                                summary,
                                has_conflicts: true,
                                conflicted_files,
                                pending_commit: true,
                            });
                        }
                        let lower = err.to_ascii_lowercase();
                        if lower.contains("now empty")
                            || lower.contains("no changes")
                            || lower.contains("nothing to commit")
                        {
                            return Err(pick(
                                locale,
                                "冲突解决后当前提交已无改动（空提交），请点击「跳过此提交」继续变基",
                                "This commit is now empty after conflict resolution. Click \"Skip Commit\" to continue rebasing.",
                            )
                            .to_string());
                        }
                    }
                }
                Err(err)
            }
        }
    }

    /// 跳过当前冲突提交并继续变基（`git rebase --skip`）。
    pub async fn rebase_skip(&self, repo_path: &Path) -> Result<CommitOpResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        let pre_status = self.status(repo_path).await?;
        let is_rebasing = pre_status
            .in_progress_op
            .as_ref()
            .map(|op| op.kind == "rebase")
            .unwrap_or(false);
        if !is_rebasing {
            return Err(pick(
                locale,
                "当前没有进行中的变基操作",
                "No rebase is currently in progress",
            )
            .to_string());
        }

        match self
            .run_git_rebase_non_interactive(repo_path, &["rebase", "--skip"])
            .await
        {
            Ok(output) => {
                if let Some(git_dir) = self.read_git_dir_path(repo_path).await {
                    cleanup_interactive_rebase_dir(&git_dir);
                }
                let summary = summarize_sync_output(&output, || {
                    pick(locale, "已跳过当前提交并完成变基", "Skipped commit and completed rebase")
                        .to_string()
                });
                Ok(CommitOpResult {
                    action: "rebase-skip".to_string(),
                    summary,
                    has_conflicts: false,
                    conflicted_files: Vec::new(),
                    pending_commit: false,
                })
            }
            Err(err) => {
                if let Ok(st) = self.status(repo_path).await {
                    let still_rebasing = st
                        .in_progress_op
                        .as_ref()
                        .map(|op| op.kind == "rebase")
                        .unwrap_or(false);
                    if still_rebasing {
                        let conflicted_files: Vec<String> = st
                            .unstaged
                            .iter()
                            .filter(|f| f.status == "U")
                            .map(|f| f.path.clone())
                            .collect();
                        if !conflicted_files.is_empty() {
                            let summary = Self::format_rebase_conflict_summary(
                                locale,
                                &st,
                                conflicted_files.len(),
                            );
                            return Ok(CommitOpResult {
                                action: "rebase-skip".to_string(),
                                summary,
                                has_conflicts: true,
                                conflicted_files,
                                pending_commit: true,
                            });
                        }
                    }
                }
                Err(err)
            }
        }
    }

    /// 中止当前变基并无损恢复变基前分支指针（`git rebase --abort`）。
    pub async fn rebase_abort(&self, repo_path: &Path) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        self.run_git(Some(repo_path), &["rebase", "--abort"], GIT_IO_TIMEOUT)
            .await?;
        if let Some(git_dir) = self.read_git_dir_path(repo_path).await {
            cleanup_interactive_rebase_dir(&git_dir);
        }
        Ok(())
    }

    pub async fn log_page(
        &self,
        repo_path: &Path,
        skip: u32,
        limit: u32,
        current_only: bool,
    ) -> Result<CommitLogPage, String> {
        self.ensure_repo_root(repo_path)?;
        let clamped_limit = limit.clamp(1, 200);
        let fetch_limit = clamped_limit + 1;
        let skip_arg = format!("--skip={skip}");
        let max_arg = format!("--max-count={fetch_limit}");

        let run_page = |include_all: bool, include_head: bool| {
            let mut args = vec!["log"];
            if include_all {
                args.push("--all");
            }
            if include_head {
                args.push("HEAD");
            }
            args.extend([
                "--topo-order",
                "--date-order",
                "--decorate=full",
                &skip_arg,
                &max_arg,
                "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f%b%x1e",
                "--",
            ]);
            async move {
                self.run_git_raw_no_locks(Some(repo_path), &args, GIT_IO_TIMEOUT)
                    .await
                    .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            }
        };

        let output = match run_page(!current_only, true).await {
            Ok(text) => Ok(text),
            Err(err) if is_unborn_or_missing_head_error(&err) => {
                if current_only {
                    return Ok(CommitLogPage {
                        commits: Vec::new(),
                        has_more: false,
                        next_skip: skip,
                    });
                }
                // `--all HEAD` 在孤儿分支（HEAD 尚无提交但其他分支已有提交）下会报错，回退到 `--all`。
                run_page(true, false).await
            }
            Err(err) => Err(err),
        };

        let raw = match output {
            Ok(text) => text,
            Err(err) => {
                if is_unborn_or_missing_head_error(&err) {
                    return Ok(CommitLogPage {
                        commits: Vec::new(),
                        has_more: false,
                        next_skip: skip,
                    });
                }
                let (kind, msg) = self.classify_repo_git_error(repo_path, err);
                if matches!(kind, RepoErrorKind::Missing | RepoErrorKind::NotGit) {
                    return Err(encode_repo_error(kind, &msg));
                }
                return Err(msg);
            }
        };

        let mut commits = parse_log_output(&raw);
        let has_more = commits.len() > clamped_limit as usize;
        if has_more {
            commits.truncate(clamped_limit as usize);
        }
        let next_skip = skip.saturating_add(commits.len() as u32);

        Ok(CommitLogPage {
            commits,
            has_more,
            next_skip,
        })
    }

    pub async fn commit_files(
        &self,
        repo_path: &Path,
        hash: &str,
    ) -> Result<Vec<CommitFileChange>, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = hash.trim();
        if !validate_commit_hash(trimmed) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }

        // diff-tree -m 会列出所有父提交的差异，清单和统计应与单文件审阅使用相同基准。
        let args = |format| [
            "-c", "log.diffMerges=separate", "show", "-m", "--first-parent", "--format=",
            "--root", format, "-r", "-M", "-z", trimmed, "--",
        ];
        let name_status_args = args("--name-status");
        let numstat_args = args("--numstat");
        let (bytes, stat_bytes) = tokio::try_join!(
            self.run_git_raw(Some(repo_path), &name_status_args, None, GIT_IO_TIMEOUT),
            self.run_git_raw(Some(repo_path), &numstat_args, None, GIT_IO_TIMEOUT),
        )?;
        let mut files = parse_commit_files_z(&bytes);
        merge_numstat(&mut files, &parse_numstat_z(&stat_bytes));
        Ok(files)
    }

    pub async fn commit_diff_file(
        &self,
        repo_path: &Path,
        hash: &str,
        file_path: &str,
    ) -> Result<FileDiff, String> {
        self.commit_diff_file_with_options(repo_path, hash, file_path, false)
            .await
    }

    pub async fn commit_diff_file_with_options(
        &self,
        repo_path: &Path,
        hash: &str,
        file_path: &str,
        ignore_whitespace: bool,
    ) -> Result<FileDiff, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed_hash = hash.trim();
        if !validate_commit_hash(trimmed_hash) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }
        if file_path.is_empty() {
            return Err(pick(locale, "文件路径不能为空", "File path cannot be empty").to_string());
        }

        let mut args = vec![
            "--literal-pathspecs",
            "-c",
            "log.diffMerges=separate",
            "show",
            "-m",
            "--first-parent",
            "--format=",
            "--no-ext-diff",
            "--no-color",
            "--unified=3",
        ];
        if ignore_whitespace {
            args.push("-w");
        }
        args.push(trimmed_hash);
        args.push("--");
        args.push(file_path);

        let raw_bytes = match self
            .run_git_raw_bounded(
                Some(repo_path),
                true,
                &args,
                GIT_IO_TIMEOUT,
                MAX_DIFF_BYTES,
            )
            .await?
        {
            BoundedGitStdout::Complete(bytes) => bytes,
            BoundedGitStdout::ExceededLimit(bytes) => {
                return Ok(FileDiff {
                    too_large: true,
                    ..diff::empty_diff(file_path, false, false, bytes)
                });
            }
        };
        let raw_text = String::from_utf8_lossy(&raw_bytes);
        Ok(parse_unified_diff_with_options(
            &raw_text, file_path, false, false,
        ))
    }

    async fn blob_spec(
        &self,
        repo_path: &Path,
        source: &BlobSource,
        file_path: &str,
    ) -> Result<Option<String>, String> {
        if let BlobSource::Ref(name) = source {
            let revision = self.branch_revision(repo_path, name).await?;
            return Ok(Some(format!("{revision}:{file_path}")));
        }
        Ok(source.object_spec(file_path))
    }

    /// 按 1-indexed 闭区间读取只读上下文行（1 MB 与 200 行安全护栏）。
    pub async fn read_file_lines_range(
        &self,
        repo_path: &Path,
        file_path: &str,
        source: &BlobSource,
        start_line: u32,
        end_line: u32,
    ) -> Result<FileLinesRangeResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let target = self.resolve_safe_repo_subpath(repo_path, file_path)?;
        let too_large = || {
            pick(
                locale,
                "文件超过 1 MB，已跳过展开上下文",
                "File exceeds 1 MB; context expansion skipped",
            )
            .to_string()
        };

        let bytes = match self.blob_spec(repo_path, source, file_path).await? {
            None => {
                let meta = std::fs::metadata(&target).map_err(|err| match locale {
                    AppLocale::ZhCn => format!("读取文件信息失败: {err}"),
                    AppLocale::En => format!("Failed to inspect file: {err}"),
                })?;
                if meta.len() > MAX_CONTEXT_FILE_BYTES as u64 {
                    return Err(too_large());
                }
                std::fs::read(&target).map_err(|err| match locale {
                    AppLocale::ZhCn => format!("读取文件内容失败: {err}"),
                    AppLocale::En => format!("Failed to read file contents: {err}"),
                })?
            }
            Some(spec) => {
                let size_raw = self
                    .run_git_raw_no_locks(
                        Some(repo_path),
                        &["cat-file", "-s", &spec],
                        GIT_IO_TIMEOUT,
                    )
                    .await?;
                let size = String::from_utf8_lossy(&size_raw)
                    .trim()
                    .parse::<u64>()
                    .unwrap_or(u64::MAX);
                if size > MAX_CONTEXT_FILE_BYTES as u64 {
                    return Err(too_large());
                }
                self.run_git_raw_no_locks(
                    Some(repo_path),
                    &["cat-file", "blob", &spec],
                    GIT_IO_TIMEOUT,
                )
                .await?
            }
        };

        slice_text_lines_range(&bytes, start_line, end_line).map_err(|err| match err {
            ContextSliceError::TooLarge => too_large(),
            ContextSliceError::Binary => pick(
                locale,
                "二进制文件不支持展开上下文",
                "Binary files do not support context expansion",
            )
            .to_string(),
        })
    }

    /// 读取指定来源的文件原始字节（供图片预览），超过 32 MB 时拒绝读取。
    pub async fn read_blob(
        &self,
        repo_path: &Path,
        file_path: &str,
        source: &BlobSource,
    ) -> Result<Vec<u8>, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let target = self.resolve_safe_repo_subpath(repo_path, file_path)?;
        let too_large = || {
            pick(
                locale,
                "文件超过 32 MB，已跳过预览",
                "File exceeds 32 MB; preview skipped",
            )
            .to_string()
        };

        let Some(spec) = self.blob_spec(repo_path, source, file_path).await? else {
            let meta = std::fs::metadata(&target).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取文件信息失败: {err}"),
                AppLocale::En => format!("Failed to inspect file: {err}"),
            })?;
            if meta.len() > MAX_BLOB_BYTES {
                return Err(too_large());
            }
            return std::fs::read(&target).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取文件内容失败: {err}"),
                AppLocale::En => format!("Failed to read file contents: {err}"),
            });
        };

        let size = self
            .run_git(Some(repo_path), &["cat-file", "-s", &spec], GIT_IO_TIMEOUT)
            .await?;
        if size.trim().parse::<u64>().unwrap_or(u64::MAX) > MAX_BLOB_BYTES {
            return Err(too_large());
        }
        self.run_git_raw(
            Some(repo_path),
            &["cat-file", "blob", &spec],
            None,
            GIT_IO_TIMEOUT,
        )
        .await
    }

    pub async fn list_branches(&self, repo_path: &Path) -> Result<Vec<BranchInfo>, String> {
        self.ensure_repo_dir(repo_path)?;
        let (local_res, merged_res, worktrees_res, remotes_res, remote_refs_res) = tokio::join!(
            self.run_git_raw_no_locks(
                Some(repo_path),
                &[
                    "for-each-ref",
                    "--sort=-HEAD",
                    "--sort=-committerdate",
                    "--format=%(HEAD)%1f%(refname:lstrip=2)%1f%(upstream:lstrip=2)%1f%(upstream:track)%1f%(objectname:short)%1f%(subject)%1e",
                    "refs/heads",
                ],
                GIT_PROBE_TIMEOUT,
            ),
            self.run_git_raw_no_locks(
                Some(repo_path),
                &["branch", "--merged", "HEAD", "--format=%(refname:lstrip=2)"],
                GIT_PROBE_TIMEOUT,
            ),
            self.list_worktrees_raw(repo_path),
            self.list_remotes(repo_path),
            self.run_git_raw_no_locks(
                Some(repo_path),
                &[
                    "for-each-ref",
                    "--sort=-committerdate",
                    "--format=%(refname)%1f%(refname:short)%1f%(objectname:short)%1f%(subject)%1e",
                    "refs/remotes",
                ],
                GIT_PROBE_TIMEOUT,
            ),
        );

        let raw_bytes = local_res?;
        let raw = String::from_utf8_lossy(&raw_bytes);

        let mut branches = parse_branches_output(&raw);
        if branches.is_empty() {
            let (head_label, is_detached) = self.resolve_head_label(repo_path).await;
            if !is_detached && !head_label.is_empty() && head_label != "HEAD" {
                branches.push(BranchInfo {
                    name: head_label,
                    is_current: true,
                    is_remote: false,
                    remote_name: None,
                    is_merged: false,
                    upstream: None,
                    ahead: 0,
                    behind: 0,
                    commit_hash: String::new(),
                    commit_subject: String::new(),
                    worktree_path: None,
                    worktree_agent: None,
                });
            }
        }

        if let Ok(merged_bytes) = merged_res {
            let merged_set: std::collections::HashSet<String> =
                String::from_utf8_lossy(&merged_bytes)
                    .lines()
                    .map(str::trim)
                    .filter(|line| !line.is_empty())
                    .map(ToString::to_string)
                    .collect();
            for branch in &mut branches {
                branch.is_merged = merged_set.contains(&branch.name);
            }
        }

        if let Ok(worktrees) = worktrees_res {
            for branch in &mut branches {
                if let Some(wt) = worktrees
                    .iter()
                    .find(|w| w.branch.as_deref() == Some(branch.name.as_str()))
                {
                    branch.worktree_path = Some(wt.path.clone());
                    branch.worktree_agent = Some(wt.agent.clone());
                }
            }
        }

        let remotes = remotes_res.unwrap_or_default();
        if let Ok(remote_bytes) = remote_refs_res {
            let remote_raw = String::from_utf8_lossy(&remote_bytes);
            branches.extend(parse_remote_branches_output(&remote_raw, &remotes));
        }

        Ok(branches)
    }

    pub async fn checkout_branch(&self, repo_path: &Path, branch: &str) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = branch.trim();
        if !validate_branch_name(trimmed) {
            return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
        }

        let canonical_current = std::fs::canonicalize(repo_path)
            .unwrap_or_else(|_| repo_path.to_path_buf())
            .to_string_lossy()
            .into_owned();

        if let Ok(worktrees) = self.list_worktrees_raw(repo_path).await {
            if let Some(occupied) = worktrees.iter().find(|wt| {
                wt.branch.as_deref() == Some(trimmed)
                    && wt.exists
                    && wt.path != canonical_current
            }) {
                return Err(match locale {
                    AppLocale::ZhCn => format!(
                        "分支 “{trimmed}” 已被工作树占用（{}），请直接切换至对应工作树查看",
                        occupied.path
                    ),
                    AppLocale::En => format!(
                        "Branch '{trimmed}' is already checked out in another worktree ({}). Switch to that worktree directly instead.",
                        occupied.path
                    ),
                });
            }
        }

        self.run_git(Some(repo_path), &["switch", trimmed], GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn create_branch(
        &self,
        repo_path: &Path,
        name: &str,
        start_point: Option<&str>,
        checkout: bool,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = name.trim();
        if !validate_branch_name(trimmed) {
            return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
        }

        let start_point = start_point.map(str::trim).filter(|s| !s.is_empty());
        if let Some(sp) = start_point {
            if !validate_git_ref(sp) {
                return Err(pick(locale, "非法的起始引用", "Invalid start point").to_string());
            }
        }

        let has_head = self
            .run_git_raw(
                Some(repo_path),
                &["rev-parse", "--verify", "--quiet", "HEAD"],
                None,
                GIT_PROBE_TIMEOUT,
            )
            .await
            .is_ok();

        if !has_head {
            if !checkout {
                return Err(pick(
                    locale,
                    "仓库尚无首次提交，无法在不切换分支的情况下创建",
                    "Repository has no commits yet; cannot create a branch without switching",
                )
                .to_string());
            }
            self.run_git(
                Some(repo_path),
                &["checkout", "-b", trimmed],
                GIT_IO_TIMEOUT,
            )
            .await?;
            return Ok(());
        }

        let mut args = if checkout {
            vec!["switch", "-c", trimmed]
        } else {
            vec!["branch", trimmed]
        };
        let revision;
        if let Some(sp) = start_point {
            revision = self.branch_revision(repo_path, sp).await?;
            args.push(&revision);
        }

        self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await?;
        Ok(())
    }

    pub async fn rename_branch(
        &self,
        repo_path: &Path,
        old_name: &str,
        new_name: &str,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let old_trimmed = old_name.trim();
        let new_trimmed = new_name.trim();
        if !validate_branch_name(old_trimmed) || !validate_branch_name(new_trimmed) {
            return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
        }
        if old_trimmed == new_trimmed {
            return Err(pick(
                locale,
                "新分支名称不能与原名称相同",
                "New branch name must be different from the current name",
            )
            .to_string());
        }

        let canonical_current = std::fs::canonicalize(repo_path)
            .unwrap_or_else(|_| repo_path.to_path_buf())
            .to_string_lossy()
            .into_owned();
        if let Ok(worktrees) = self.list_worktrees_raw(repo_path).await {
            if let Some(occupied) = worktrees.iter().find(|wt| {
                wt.branch.as_deref() == Some(old_trimmed)
                    && wt.exists
                    && wt.path != canonical_current
            }) {
                return Err(match locale {
                    AppLocale::ZhCn => format!(
                        "分支 “{old_trimmed}” 已被工作树占用（{}），请切换至该工作树后再重命名",
                        occupied.path
                    ),
                    AppLocale::En => format!(
                        "Branch '{old_trimmed}' is checked out in another worktree ({}). Switch there before renaming.",
                        occupied.path
                    ),
                });
            }
        }

        self.run_git(
            Some(repo_path),
            &["branch", "-m", old_trimmed, new_trimmed],
            GIT_IO_TIMEOUT,
        )
        .await?;
        Ok(())
    }

    pub async fn delete_branch(
        &self,
        repo_path: &Path,
        name: &str,
        force: bool,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = name.trim();
        if !validate_branch_name(trimmed) {
            return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
        }

        let (head_label, is_detached) = self.resolve_head_label(repo_path).await;
        if !is_detached && head_label == trimmed {
            return Err(pick(
                locale,
                "无法删除当前正在使用的分支，请先切换至其他分支",
                "Cannot delete the currently checked out branch",
            )
            .to_string());
        }

        if let Ok(worktrees) = self.list_worktrees_raw(repo_path).await {
            if let Some(occupied) = worktrees
                .iter()
                .find(|wt| wt.branch.as_deref() == Some(trimmed) && wt.exists)
            {
                return Err(match locale {
                    AppLocale::ZhCn => format!(
                        "分支 “{trimmed}” 正在工作树中使用（{}），请先移除或切换该工作树",
                        occupied.path
                    ),
                    AppLocale::En => format!(
                        "Branch '{trimmed}' is checked out in worktree ({}). Remove or switch that worktree first.",
                        occupied.path
                    ),
                });
            }
        }

        let flag = if force { "-D" } else { "-d" };
        self.run_git(Some(repo_path), &["branch", flag, trimmed], GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn checkout_remote_branch(
        &self,
        repo_path: &Path,
        remote_branch: &str,
        local_name: Option<&str>,
    ) -> Result<String, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed_remote = remote_branch.trim();
        let remotes = self.list_remotes(repo_path).await.unwrap_or_default();
        let (_remote, default_local) = split_remote_branch_name(trimmed_remote, &remotes)
            .ok_or_else(|| {
                pick(locale, "非法的远程分支名称", "Invalid remote branch name").to_string()
            })?;

        let target_local = local_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&default_local);
        if !validate_branch_name(target_local) {
            return Err(pick(locale, "非法的本地分支名称", "Invalid local branch name").to_string());
        }

        let remote_ref = format!("refs/remotes/{trimmed_remote}");
        self.run_git(
            Some(repo_path),
            &["switch", "-c", target_local, "--track", &remote_ref],
            GIT_IO_TIMEOUT,
        )
        .await?;
        Ok(target_local.to_string())
    }

    pub async fn delete_remote_branch(
        &self,
        repo_path: &Path,
        remote_branch: &str,
    ) -> Result<SyncResult, String> {
        self.delete_remote_branch_with_auth(repo_path, remote_branch, None)
            .await
    }

    pub async fn delete_remote_branch_with_auth(
        &self,
        repo_path: &Path,
        remote_branch: &str,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let remotes = self.list_remotes(repo_path).await?;
        if remotes.is_empty() {
            return Err(pick(
                locale,
                "当前仓库未配置远程仓库",
                "No remote repository configured",
            )
            .to_string());
        }

        let trimmed = remote_branch.trim();
        let (remote, branch_only) = split_remote_branch_name(trimmed, &remotes)
            .filter(|(remote, _)| remotes.iter().any(|r| r == remote))
            .ok_or_else(|| {
                pick(locale, "非法的远程分支名称", "Invalid remote branch name").to_string()
            })?;

        let refspec = format!(":refs/heads/{branch_only}");
        let output = self
            .run_git_remote_text(
                Some(repo_path),
                &["push", "--", &remote, &refspec],
                auth,
                GIT_NETWORK_TIMEOUT,
            )
            .await?;

        self.maybe_approve_remote_auth(repo_path, &remote, auth)
            .await;

        let summary = summarize_sync_output(&output, || match locale {
            AppLocale::ZhCn => format!("已删除远程分支 {trimmed}"),
            AppLocale::En => format!("Deleted remote branch {trimmed}"),
        });
        Ok(SyncResult {
            action: "delete-remote-branch".to_string(),
            summary,
        })
    }

    // @{u} 在跟踪分支被删除后无法解析。直接读取 Git 保存的上游及实际推送目标。
    async fn push_refs(
        &self,
        repo_path: &Path,
        branches: &[String],
    ) -> Result<HashMap<String, PushRefs>, String> {
        let prefix = match branches {
            [name] => format!("refs/heads/{name}"),
            _ => "refs/heads".to_string(),
        };
        let raw = self
            .run_git(
                Some(repo_path),
                &[
                    "for-each-ref",
                    "--format=%(refname:lstrip=2)%1f%(upstream)%1f%(upstream:remotename)%1f%(upstream:remoteref)%1f%(push:remotename)%1f%(push)",
                    &prefix,
                ],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let mut refs = HashMap::new();
        for row in raw.lines() {
            let fields: Vec<_> = row.split('\x1f').collect();
            if let [name, upstream, remote, merge, push_remote, push] = fields.as_slice() {
                refs.insert(
                    name.to_string(),
                    PushRefs {
                        upstream: upstream.to_string(),
                        remote: remote.to_string(),
                        merge: merge.to_string(),
                        push_remote: push_remote.to_string(),
                        push: push.to_string(),
                    },
                );
            }
        }
        // 仅抓取指定分支时，Git 对未映射的上游也返回空字段。批量补查配置，
        // 避免回退到默认远端并用 -u 改写原有跟踪关系。
        if branches
            .iter()
            .any(|name| refs.get(name).is_some_and(|r| r.upstream.is_empty()))
        {
            let config = self
                .run_git_output_inner(
                    Some(repo_path),
                    true,
                    &[
                        "config",
                        "-z",
                        "--get-regexp",
                        r"^branch\..*\.(remote|merge)$",
                    ],
                    None,
                    GIT_PROBE_TIMEOUT,
                )
                .await?;
            // --get-regexp 没有匹配项时退出码为 1。
            if !config.status.success() && config.status.code() != Some(1) {
                return Err(pick(
                    self.locale.current(),
                    "无法读取分支上游配置",
                    "Cannot read branch upstream configuration",
                )
                .to_string());
            }
            for row in String::from_utf8_lossy(&config.stdout).split('\0') {
                let Some((key, value)) = row.split_once('\n') else {
                    continue;
                };
                let Some((name, field)) =
                    key.strip_prefix("branch.").and_then(|k| k.rsplit_once('.'))
                else {
                    continue;
                };
                let Some(entry) = refs.get_mut(name).filter(|r| r.upstream.is_empty()) else {
                    continue;
                };
                // 分支名区分大小写，多个 merge 值中的第一项才是上游。
                match field {
                    "remote" => entry.remote = value.to_string(),
                    "merge" if entry.merge.is_empty() => entry.merge = value.to_string(),
                    _ => {}
                }
            }
        }
        Ok(refs)
    }

    async fn branch_push_refs(&self, repo_path: &Path, name: &str) -> Result<PushRefs, String> {
        self.push_refs(repo_path, &[name.to_string()])
            .await?
            .remove(name)
            .ok_or_else(|| {
                pick(
                    self.locale.current(),
                    "本地分支不存在或尚无提交",
                    "Local branch does not exist or has no commits yet",
                )
                .to_string()
            })
    }

    pub async fn push_branch(
        &self,
        repo_path: &Path,
        branch: &str,
    ) -> Result<SyncResult, String> {
        self.push_branch_with_auth(repo_path, branch, None).await
    }

    pub async fn push_branch_with_auth(
        &self,
        repo_path: &Path,
        branch: &str,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = branch.trim();
        if !validate_branch_name(trimmed) {
            return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
        }
        let remotes = self.list_remotes(repo_path).await?;
        let default_remote = default_remote_name(&remotes, locale)?;
        let refs = self.branch_push_refs(repo_path, trimmed).await?;
        let (used_remote, remote_branch) = refs.named_target(trimmed, None, &default_remote);
        let mut args = vec!["push"];
        if !refs.has_upstream(&remotes, None, locale)? {
            args.push("-u");
        }
        let refspec = format!("refs/heads/{trimmed}:refs/heads/{remote_branch}");
        args.extend(["--", used_remote, &refspec]);
        let output = self
            .run_git_remote_text(Some(repo_path), &args, auth, GIT_NETWORK_TIMEOUT)
            .await?;

        self.maybe_approve_remote_auth(repo_path, used_remote, auth)
            .await;

        let summary = summarize_sync_output(&output, || match locale {
            AppLocale::ZhCn => format!("已推送分支 {trimmed}"),
            AppLocale::En => format!("Pushed branch {trimmed}"),
        });
        Ok(SyncResult {
            action: "push".to_string(),
            summary,
        })
    }

    pub async fn checkout_commit(&self, repo_path: &Path, hash: &str) -> Result<String, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = hash.trim();
        if !validate_commit_hash(trimmed) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }

        self.run_git(
            Some(repo_path),
            &["switch", "--detach", trimmed],
            GIT_IO_TIMEOUT,
        )
        .await?;

        let short_hash = self
            .run_git(
                Some(repo_path),
                &["rev-parse", "--short", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|_| trimmed.chars().take(7).collect());
        Ok(short_hash)
    }

    pub async fn merge_target(
        &self,
        repo_path: &Path,
        target: &str,
        strategy: MergeStrategy,
        no_commit: bool,
    ) -> Result<MergeResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = target.trim();
        if !validate_git_ref(trimmed) {
            return Err(pick(locale, "非法的合并目标引用", "Invalid merge target").to_string());
        }

        let mut args = vec!["merge"];
        match (strategy, no_commit) {
            (MergeStrategy::Default, false) => {
                args.push("--no-edit");
            }
            (MergeStrategy::Default, true) | (MergeStrategy::NoFf, true) => {
                args.push("--no-ff");
                args.push("--no-commit");
            }
            (MergeStrategy::NoFf, false) => {
                args.push("--no-ff");
                args.push("--no-edit");
            }
            (MergeStrategy::FfOnly, _) => {
                args.push("--ff-only");
                args.push("--no-edit");
            }
            (MergeStrategy::Squash, _) => {
                args.push("--squash");
            }
        }
        let revision = self.branch_revision(repo_path, trimmed).await?;
        args.push(&revision);

        match self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await {
            Ok(output) => {
                let has_merge_head = self
                    .read_in_progress_operation(repo_path)
                    .await
                    .is_some_and(|op| op.kind == "merge");
                let already_up_to_date = output.to_ascii_lowercase().contains("already up to date");
                let pending_commit = if strategy == MergeStrategy::Squash {
                    !already_up_to_date
                } else {
                    no_commit && has_merge_head
                };

                let summary = summarize_sync_output(&output, || {
                    match (locale, strategy, pending_commit) {
                        (AppLocale::ZhCn, MergeStrategy::Squash, true) => {
                            format!("已将 {trimmed} 压缩暂存至工作区")
                        }
                        (AppLocale::En, MergeStrategy::Squash, true) => {
                            format!("Squashed {trimmed} into staging area")
                        }
                        (AppLocale::ZhCn, _, true) => {
                            format!("已将 {trimmed} 合并至暂存区，请审阅后提交")
                        }
                        (AppLocale::En, _, true) => {
                            format!("Merged {trimmed} into staging area; review and commit")
                        }
                        (AppLocale::ZhCn, _, false) => format!("已合并 {trimmed}"),
                        (AppLocale::En, _, false) => format!("Merged {trimmed}"),
                    }
                });
                Ok(MergeResult {
                    action: "merge".to_string(),
                    summary,
                    has_conflicts: false,
                    conflicted_files: Vec::new(),
                    pending_commit,
                })
            }
            Err(err) => {
                let (is_merging, conflicted_files) = match self.status(repo_path).await {
                    Ok(status) => (
                        status.is_merging,
                        status
                            .unstaged
                            .into_iter()
                            .filter(|f| f.status == "U")
                            .map(|f| f.path)
                            .collect::<Vec<_>>(),
                    ),
                    Err(_) => (false, Vec::new()),
                };

                if is_merging || !conflicted_files.is_empty() {
                    let count = conflicted_files.len();
                    let summary = match locale {
                        AppLocale::ZhCn => {
                            format!("合并 {trimmed} 产生 {count} 处冲突，请在变更视图解决后提交或中止合并")
                        }
                        AppLocale::En => {
                            format!("Merging {trimmed} produced {count} conflict(s). Resolve and commit, or abort the merge.")
                        }
                    };
                    return Ok(MergeResult {
                        action: "merge".to_string(),
                        summary,
                        has_conflicts: true,
                        conflicted_files,
                        pending_commit: true,
                    });
                }
                Err(err)
            }
        }
    }

    pub async fn merge_preview(
        &self,
        repo_path: &Path,
        target: &str,
    ) -> Result<MergePreview, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = target.trim();
        if !validate_git_ref(trimmed) {
            return Err(pick(locale, "非法的合并目标引用", "Invalid merge target").to_string());
        }

        let head_bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--verify", "--quiet", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .map_err(|_| {
                pick(
                    locale,
                    "当前分支尚无提交记录，无法预览合并",
                    "Current branch has no commits yet; merge preview unavailable",
                )
                .to_string()
            })?;
        let head_hash = String::from_utf8_lossy(&head_bytes).trim().to_string();
        if head_hash.is_empty() {
            return Err(pick(
                locale,
                "当前分支尚无提交记录，无法预览合并",
                "Current branch has no commits yet; merge preview unavailable",
            )
            .to_string());
        }

        let revision = self.branch_revision(repo_path, trimmed).await?;
        let target_spec = format!("{revision}^{{commit}}");
        let target_bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--verify", &target_spec],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let target_hash = String::from_utf8_lossy(&target_bytes).trim().to_string();
        if target_hash.is_empty() {
            return Err(pick(locale, "无法解析合并目标提交", "Unable to resolve target commit").to_string());
        }

        let meta_bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["log", "-1", "--format=%h%x1f%s", &target_hash],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let meta_raw = String::from_utf8_lossy(&meta_bytes);
        let mut meta_parts = meta_raw.trim_end_matches(['\r', '\n']).splitn(2, '\x1f');
        let target_short_hash = meta_parts
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| target_hash.chars().take(7).collect());
        let target_subject = meta_parts.next().map(str::trim).unwrap_or("").to_string();

        let range_spec = format!("{head_hash}...{target_hash}");
        let count_bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-list", "--left-right", "--count", &range_spec],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let count_raw = String::from_utf8_lossy(&count_bytes);
        let (head_ahead_count, incoming_count) =
            parse_rev_list_left_right_count(&count_raw).unwrap_or((0, 0));

        let merge_base_hash = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["merge-base", "HEAD", &target_hash],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .ok()
            .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string())
            .filter(|h| !h.is_empty());

        let already_merged = incoming_count == 0;
        let can_fast_forward = !already_merged
            && head_ahead_count == 0
            && merge_base_hash.as_deref() == Some(head_hash.as_str());
        let merge_base_short_hash = merge_base_hash.map(|h| h.chars().take(7).collect());

        Ok(MergePreview {
            target_ref: trimmed.to_string(),
            target_hash,
            target_short_hash,
            target_subject,
            current_head_hash: Some(head_hash),
            already_merged,
            can_fast_forward,
            incoming_count,
            head_ahead_count,
            merge_base_short_hash,
        })
    }

    pub async fn log_merge_candidates(
        &self,
        repo_path: &Path,
        source_ref: Option<&str>,
        skip: u32,
        limit: u32,
    ) -> Result<CommitLogPage, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let clamped_limit = limit.clamp(1, 200);
        let fetch_limit = clamped_limit + 1;
        let skip_arg = format!("--skip={skip}");
        let max_arg = format!("--max-count={fetch_limit}");

        let has_head = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--verify", "--quiet", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .is_ok();

        if !has_head {
            return Ok(CommitLogPage {
                commits: Vec::new(),
                has_more: false,
                next_skip: skip,
            });
        }

        let trimmed_source = source_ref.map(str::trim).filter(|s| !s.is_empty());
        if let Some(src) = trimmed_source {
            if !validate_git_ref(src) {
                return Err(pick(locale, "非法的来源引用", "Invalid source reference").to_string());
            }
        }

        let mut args: Vec<&str> = vec!["log"];
        let revision;
        if let Some(src) = trimmed_source {
            revision = self.branch_revision(repo_path, src).await?;
            args.push(&revision);
        } else {
            args.extend(["--branches", "--remotes", "--tags"]);
        }
        args.extend([
            "--not",
            "HEAD",
            "--topo-order",
            "--date-order",
            "--decorate=full",
            &skip_arg,
            &max_arg,
            "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f%b%x1e",
        ]);

        let raw_bytes = self
            .run_git_raw_no_locks(Some(repo_path), &args, GIT_IO_TIMEOUT)
            .await?;
        let raw = String::from_utf8_lossy(&raw_bytes);
        let mut commits = parse_log_output(&raw);
        let has_more = commits.len() > clamped_limit as usize;
        if has_more {
            commits.truncate(clamped_limit as usize);
        }
        let next_skip = skip.saturating_add(commits.len() as u32);

        Ok(CommitLogPage {
            commits,
            has_more,
            next_skip,
        })
    }

    pub async fn resolve_conflict(
        &self,
        repo_path: &Path,
        file_path: &str,
        resolution: ConflictResolution,
    ) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        self.check_file_restore_target(repo_path, file_path)?;

        let (stage, side) = match resolution {
            ConflictResolution::Ours => (" 2", "--ours"),
            ConflictResolution::Theirs => (" 3", "--theirs"),
            ConflictResolution::MarkResolved => {
                self.run_git_raw(
                    Some(repo_path),
                    &["--literal-pathspecs", "add", "-A", "--", file_path],
                    None,
                    GIT_IO_TIMEOUT,
                )
                .await?;
                return Ok(());
            }
        };

        // “所选一侧删除了文件”和“冲突已在外部解决”不能都按删除处理。
        let entries = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["--literal-pathspecs", "ls-files", "-u", "-z", "--", file_path],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let entries = String::from_utf8_lossy(&entries);
        let stages: Vec<_> = entries
            .split('\0')
            .filter_map(|record| record.split_once('\t'))
            .filter_map(|(metadata, path)| (path == file_path).then_some(metadata))
            .collect();
        if stages.is_empty() {
            return Err(pick(
                self.locale.current(),
                "文件已不处于冲突状态，请刷新后重试",
                "File is no longer conflicted. Refresh and retry.",
            )
            .to_string());
        }
        if stages.iter().any(|metadata| metadata.ends_with(stage)) {
            self.run_git_raw(
                Some(repo_path),
                &["--literal-pathspecs", "checkout", side, "--", file_path],
                None,
                GIT_IO_TIMEOUT,
            )
            .await?;
            self.run_git_raw(
                Some(repo_path),
                &["--literal-pathspecs", "add", "--", file_path],
                None,
                GIT_IO_TIMEOUT,
            )
            .await?;
        } else {
            self.run_git_raw(
                Some(repo_path),
                &["--literal-pathspecs", "rm", "-f", "--", file_path],
                None,
                GIT_IO_TIMEOUT,
            )
            .await?;
        }

        Ok(())
    }

    /// 读取并结构化解析工作区冲突文件的上下文段与冲突块（含 diff3 base、二进制与超大文件保护）。
    pub async fn read_conflict_blocks(
        &self,
        repo_path: &Path,
        file_path: &str,
    ) -> Result<ConflictFileData, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let target = self.resolve_safe_repo_subpath(repo_path, file_path)?;
        let file_path_owned = file_path.to_string();

        tokio::task::spawn_blocking(move || {
            let Ok(meta) = std::fs::metadata(&target) else {
                return Ok(ConflictFileData::missing(&file_path_owned));
            };
            if !meta.is_file() {
                return Ok(ConflictFileData::missing(&file_path_owned));
            }
            let byte_size = meta.len() as usize;
            if byte_size > MAX_CONFLICT_FILE_BYTES {
                return Ok(ConflictFileData::too_large(&file_path_owned, byte_size));
            }
            let bytes = std::fs::read(&target).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取冲突文件失败: {err}"),
                AppLocale::En => format!("Failed to read conflict file: {err}"),
            })?;
            Ok(parse_conflict_content(&file_path_owned, &bytes))
        })
        .await
        .map_err(|err| match locale {
            AppLocale::ZhCn => format!("读取冲突文件任务异常: {err}"),
            AppLocale::En => format!("Conflict file read task failed: {err}"),
        })?
    }

    /// 安全写回裁决后的冲突文件文本（阻断路径穿越与残留冲突标记），可选立即暂存标记已解决。
    pub async fn write_resolved_file(
        &self,
        repo_path: &Path,
        file_path: &str,
        content: &str,
        stage_after: bool,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        self.check_file_restore_target(repo_path, file_path)?;
        let target_for_write = repo_path.join(file_path);

        if has_residual_conflict_markers(content) {
            return Err(pick(
                locale,
                "文件中仍包含未解决的冲突标记，请裁决全部冲突块后再保存",
                "File still contains unresolved conflict markers; resolve all blocks before saving",
            )
            .to_string());
        }

        let canonical_root = std::fs::canonicalize(repo_path).map_err(|err| match locale {
            AppLocale::ZhCn => format!("解析仓库路径失败: {err}"),
            AppLocale::En => format!("Failed to canonicalize repository path: {err}"),
        })?;
        let bytes = content.as_bytes().to_vec();
        tokio::task::spawn_blocking(move || {
            if target_for_write.is_symlink() {
                return Err(pick(
                    locale,
                    "无法将冲突裁决结果写入符号链接",
                    "Cannot write resolved contents through a symbolic link",
                )
                .to_string());
            }
            if let Some(parent) = target_for_write.parent() {
                if !parent.exists() {
                    return Err(pick(
                        locale,
                        "目标文件所在目录不存在",
                        "Parent directory does not exist",
                    )
                    .to_string());
                }
                let canonical_parent = std::fs::canonicalize(parent).map_err(|err| match locale {
                    AppLocale::ZhCn => format!("解析目标目录路径失败: {err}"),
                    AppLocale::En => format!("Failed to canonicalize parent directory: {err}"),
                })?;
                if !canonical_parent.starts_with(&canonical_root) {
                    return Err(pick(
                        locale,
                        "目标路径超出仓库根目录范围",
                        "Target path escapes repository root",
                    )
                    .to_string());
                }
            }
            std::fs::write(&target_for_write, &bytes).map_err(|err| match locale {
                AppLocale::ZhCn => format!("写回冲突裁决结果失败: {err}"),
                AppLocale::En => format!("Failed to write resolved file: {err}"),
            })
        })
        .await
        .map_err(|err| match locale {
            AppLocale::ZhCn => format!("写入冲突文件任务异常: {err}"),
            AppLocale::En => format!("Conflict file write task failed: {err}"),
        })??;

        if stage_after {
            self.run_git_raw(
                Some(repo_path),
                &["--literal-pathspecs", "add", "--", file_path],
                None,
                GIT_IO_TIMEOUT,
            )
            .await?;
        }

        Ok(())
    }

    pub async fn merge_branch(
        &self,
        repo_path: &Path,
        branch: &str,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        let trimmed = branch.trim();
        if !validate_branch_name(trimmed) {
            return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
        }
        let res = self
            .merge_target(repo_path, trimmed, MergeStrategy::Default, false)
            .await?;
        if res.has_conflicts {
            return Err(res.summary);
        }
        Ok(SyncResult {
            action: res.action,
            summary: res.summary,
        })
    }

    pub async fn merge_abort(&self, repo_path: &Path) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        self.run_git(Some(repo_path), &["merge", "--abort"], GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn fetch(&self, repo_path: &Path) -> Result<SyncResult, String> {
        self.fetch_with_options(repo_path, None, None).await
    }

    pub async fn fetch_with_options(
        &self,
        repo_path: &Path,
        remote: Option<&str>,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let cleaned_remote = remote.map(str::trim).filter(|s| !s.is_empty());

        let (used_remote, output) = if let Some(remote_name) = cleaned_remote {
            if !validate_remote_name(remote_name) {
                return Err(pick(locale, "非法的远端名称", "Invalid remote name").to_string());
            }
            let remotes = self.list_remotes(repo_path).await?;
            if !remotes.iter().any(|r| r == remote_name) {
                return Err(match locale {
                    AppLocale::ZhCn => format!("远程仓库 “{remote_name}” 不存在"),
                    AppLocale::En => format!("Remote repository '{remote_name}' does not exist"),
                });
            }
            let out = self
                .run_git_remote_text(
                    Some(repo_path),
                    &["fetch", "--prune", "--", remote_name],
                    auth,
                    GIT_NETWORK_TIMEOUT,
                )
                .await?;
            (Some(remote_name.to_string()), out)
        } else {
            self.ensure_has_remote(repo_path).await?;
            let out = self
                .run_git_remote_text(
                    Some(repo_path),
                    &["fetch", "--all", "--prune"],
                    auth,
                    GIT_NETWORK_TIMEOUT,
                )
                .await?;
            let default_remote = self.resolve_default_remote(repo_path).await.ok();
            (default_remote, out)
        };

        if let Some(ref r) = used_remote {
            self.maybe_approve_remote_auth(repo_path, r, auth).await;
        }

        let summary = summarize_sync_output(&output, || match cleaned_remote {
            Some(name) => match locale {
                AppLocale::ZhCn => format!("已获取远端 {name}"),
                AppLocale::En => format!("Fetched remote {name}"),
            },
            None => pick(locale, "已同步远程引用", "Fetched remote refs").to_string(),
        });
        Ok(SyncResult {
            action: "fetch".to_string(),
            summary,
        })
    }

    pub async fn pull(&self, repo_path: &Path) -> Result<SyncResult, String> {
        self.pull_with_options(repo_path, PullStrategy::Merge, false, None)
            .await
    }

    pub async fn pull_with_auth(
        &self,
        repo_path: &Path,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        self.pull_with_options(repo_path, PullStrategy::Merge, false, auth)
            .await
    }

    pub async fn pull_with_options(
        &self,
        repo_path: &Path,
        strategy: PullStrategy,
        autostash: bool,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        self.ensure_has_remote(repo_path).await?;
        let remotes = self.list_remotes(repo_path).await.unwrap_or_default();
        let upstream_remote = self
            .run_git(
                Some(repo_path),
                &["rev-parse", "--symbolic-full-name", "@{u}"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .ok()
            .and_then(|u| remote_tracking_branch(&u, &remotes))
            .map(|(r, _)| r)
            .or_else(|| {
                if remotes.iter().any(|r| r == "origin") {
                    Some("origin".to_string())
                } else {
                    remotes.first().cloned()
                }
            });

        let args = strategy.as_git_args(autostash);
        let output = self
            .run_git_remote_text(Some(repo_path), &args, auth, GIT_NETWORK_TIMEOUT)
            .await?;

        if let Some(ref r) = upstream_remote {
            self.maybe_approve_remote_auth(repo_path, r, auth).await;
        }

        let summary = summarize_sync_output(&output, || {
            pick(locale, "已拉取远程更新", "Pulled remote updates").to_string()
        });
        Ok(SyncResult {
            action: "pull".to_string(),
            summary,
        })
    }

    pub async fn push(&self, repo_path: &Path) -> Result<SyncResult, String> {
        self.push_with_force_options(repo_path, None, None, false, None)
            .await
    }

    pub async fn push_with_options(
        &self,
        repo_path: &Path,
        target_remote: Option<&str>,
        set_upstream: Option<bool>,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        self.push_with_force_options(repo_path, target_remote, set_upstream, false, auth)
            .await
    }

    pub async fn push_with_force_options(
        &self,
        repo_path: &Path,
        target_remote: Option<&str>,
        set_upstream: Option<bool>,
        force_with_lease: bool,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        self.push_current_branch(repo_path, None, target_remote, set_upstream, force_with_lease, auth)
            .await
    }

    pub(crate) async fn push_current_branch(
        &self,
        repo_path: &Path,
        expected_branch: Option<&str>,
        target_remote: Option<&str>,
        set_upstream: Option<bool>,
        force_with_lease: bool,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let remotes = self.list_remotes(repo_path).await?;
        let (default_remote, explicit_remote) = push_remote_names(&remotes, target_remote, locale)?;

        let current = self.current_branch(repo_path).await.ok_or_else(|| {
            pick(locale, "无法确定当前分支", "Cannot determine the current branch").to_string()
        })?;
        // 批量任务排队或等待凭据期间，外部工具可能已经切走了用户确认的分支。
        if expected_branch.is_some_and(|name| name != current) {
            return Err(pick(
                locale,
                "当前分支已切换，请刷新后重新确认推送",
                "The current branch has changed. Refresh and confirm the push again.",
            )
            .to_string());
        }
        let refs = self.branch_push_refs(repo_path, &current).await?;
        let has_upstream = refs.has_upstream(&remotes, explicit_remote, locale)?;
        let implicit_upstream = explicit_remote.is_none() && has_upstream;
        let remote = if implicit_upstream {
            refs.push_remote.as_str()
        } else {
            explicit_remote.unwrap_or(&default_remote)
        };
        let mut args = vec!["push"];
        if force_with_lease {
            let blocked_branch = std::iter::once(current.as_str())
                .chain(refs.upstream_branch())
                .find(|name| is_protected_branch_name(name));
            if let Some(protected) = blocked_branch {
                return Err(match locale {
                    AppLocale::ZhCn => format!(
                        "禁止对受保护主分支「{protected}」执行安全强推（--force-with-lease），请先拉取合并或切换至功能分支"
                    ),
                    AppLocale::En => format!(
                        "Force push (--force-with-lease) is blocked on protected branch '{protected}'. Pull and merge, or push a feature branch instead."
                    ),
                });
            }
            args.push("--force-with-lease");
        }

        // 总览和强推只允许已确认的分支，防止 matching、remote.*.push 或 followTags 扩大范围。
        let single_branch = expected_branch.is_some() || force_with_lease;
        let refspec = if single_branch {
            let target = match (explicit_remote, has_upstream) {
                (Some(_), _) => Some(current.as_str()),
                (None, false) if refs.push_remote.is_empty() || refs.push_remote == remote => {
                    Some(current.as_str())
                }
                (None, true)
                    if !refs.upstream.is_empty()
                        && refs.push == refs.upstream
                        && refs.push_remote == refs.remote
                        && remotes.contains(&refs.remote) =>
                {
                    refs.upstream_branch()
                }
                _ => None,
            }
            .ok_or_else(|| {
                pick(
                    locale,
                    "无法确认推送目标，请检查远端和推送配置",
                    "Cannot verify the push target. Check the remote and push configuration.",
                )
                .to_string()
            })?;
            args.push("--no-follow-tags");
            format!("refs/heads/{current}:refs/heads/{target}")
        } else {
            "HEAD".to_string()
        };

        // 只有手动普通推送且已有上游时才交给 Git 选择默认目标。
        if single_branch || !implicit_upstream {
            if !has_upstream
                && (explicit_remote.is_none() || set_upstream.unwrap_or(remote == default_remote))
            {
                args.push("-u");
            }
            args.extend(["--", remote, &refspec]);
        }
        let output = self
            .run_git_remote_text(Some(repo_path), &args, auth, GIT_NETWORK_TIMEOUT)
            .await?;
        self.maybe_approve_remote_auth(repo_path, remote, auth).await;

        let summary = summarize_sync_output(&output, || {
            if force_with_lease {
                pick(
                    locale,
                    "已通过安全强推同步至远端",
                    "Force-pushed with lease to remote",
                )
                .to_string()
            } else {
                pick(locale, "已推送提交至远端", "Pushed commits to remote").to_string()
            }
        });
        Ok(SyncResult {
            action: "push".to_string(),
            summary,
        })
    }

    pub async fn push_branches(
        &self,
        repo_path: &Path,
        branches: &[String],
    ) -> Result<PushBranchesResult, String> {
        self.push_branches_with_force_options(repo_path, branches, None, None, false, None)
            .await
    }

    pub async fn push_branches_with_options(
        &self,
        repo_path: &Path,
        branches: &[String],
        target_remote: Option<&str>,
        set_upstream: Option<bool>,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<PushBranchesResult, String> {
        self.push_branches_with_force_options(
            repo_path,
            branches,
            target_remote,
            set_upstream,
            false,
            auth,
        )
        .await
    }

    pub async fn push_branches_with_force_options(
        &self,
        repo_path: &Path,
        branches: &[String],
        target_remote: Option<&str>,
        set_upstream: Option<bool>,
        force_with_lease: bool,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<PushBranchesResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        let mut unique_branches = Vec::new();
        let mut seen_branches = std::collections::HashSet::new();
        for raw in branches {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            if seen_branches.insert(trimmed.to_string()) {
                unique_branches.push(trimmed.to_string());
            }
        }

        if unique_branches.is_empty() {
            return Err(pick(
                locale,
                "请至少选择一个本地分支",
                "Select at least one local branch",
            )
            .to_string());
        }

        for branch in &unique_branches {
            if !validate_branch_name(branch) {
                return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
            }
        }

        let remotes = self.list_remotes(repo_path).await?;
        let (default_remote, explicit_remote) = push_remote_names(&remotes, target_remote, locale)?;

        let local_upstreams = self.push_refs(repo_path, &unique_branches).await?;

        struct PushTargetSpec {
            local_branch: String,
            remote_branch: String,
        }
        struct PushBatch {
            remote: String,
            set_upstream: bool,
            items: Vec<PushTargetSpec>,
        }

        let mut outcomes: std::collections::HashMap<String, PushRefOutcome> =
            std::collections::HashMap::new();
        let mut batches: Vec<PushBatch> = Vec::new();
        let mut batch_index: std::collections::HashMap<(String, bool), usize> =
            std::collections::HashMap::new();

        for branch in &unique_branches {
            let Some(refs) = local_upstreams.get(branch.as_str()) else {
                outcomes.insert(
                    branch.clone(),
                    PushRefOutcome::Failed(
                        pick(
                            locale,
                            "本地分支不存在或尚无提交",
                            "Local branch does not exist or has no commits yet",
                        )
                        .to_string(),
                    ),
                );
                continue;
            };

            let has_upstream = match refs.has_upstream(&remotes, explicit_remote, locale) {
                Ok(value) => value,
                Err(err) => {
                    outcomes.insert(branch.clone(), PushRefOutcome::Failed(err));
                    continue;
                }
            };
            let (remote, remote_branch) = refs.named_target(branch, explicit_remote, &default_remote);
            let should_set_upstream =
                !has_upstream && set_upstream.unwrap_or(remote == default_remote);
            let key = (remote.to_string(), should_set_upstream);
            let idx = match batch_index.get(&key) {
                Some(&existing) => existing,
                None => {
                    let next = batches.len();
                    batch_index.insert(key, next);
                    batches.push(PushBatch {
                        remote: remote.to_string(),
                        set_upstream: should_set_upstream,
                        items: Vec::new(),
                    });
                    next
                }
            };
            batches[idx].items.push(PushTargetSpec {
                local_branch: branch.clone(),
                remote_branch: remote_branch.to_string(),
            });
        }

        if force_with_lease {
            let mut protected_names: Vec<String> = Vec::new();
            for branch in &unique_branches {
                if is_protected_branch_name(branch) && !protected_names.contains(branch) {
                    protected_names.push(branch.clone());
                }
            }
            for batch in &batches {
                for item in &batch.items {
                    if is_protected_branch_name(&item.remote_branch)
                        && !protected_names.contains(&item.remote_branch)
                    {
                        protected_names.push(item.remote_branch.clone());
                    }
                }
            }
            if !protected_names.is_empty() {
                let joined = protected_names.join(", ");
                return Err(match locale {
                    AppLocale::ZhCn => format!(
                        "禁止对受保护主分支「{joined}」执行安全强推（--force-with-lease），请取消勾选主分支或改为常规推送"
                    ),
                    AppLocale::En => format!(
                        "Force push (--force-with-lease) is blocked on protected branch(es): {joined}. Deselect protected branches or push normally."
                    ),
                });
            }
        }

        let askpass_guard = match auth {
            Some(a) => Some(AskpassGuard::create(a)?),
            None => None,
        };
        let extra_env = askpass_guard
            .as_ref()
            .map(AskpassGuard::env_vars)
            .unwrap_or_default();
        let mut pushed_remotes = Vec::new();

        for batch in batches {
            let batch_remote = batch.remote.clone();
            for chunk in batch.items.chunks(MAX_REFSPECS_PER_PUSH) {
                let refspecs: Vec<String> = chunk
                    .iter()
                    .map(|item| {
                        format!("refs/heads/{}:refs/heads/{}", item.local_branch, item.remote_branch)
                    })
                    .collect();
                let mut args: Vec<&str> = vec!["push", "--porcelain"];
                if force_with_lease {
                    args.extend(["--force-with-lease", "--no-follow-tags"]);
                }
                if batch.set_upstream {
                    args.push("-u");
                }
                args.push("--");
                args.push(&batch.remote);
                for refspec in &refspecs {
                    args.push(refspec);
                }

                let mut exec_envs = extra_env.clone();
                exec_envs.push(("LC_MESSAGES".to_string(), "C".to_string()));

                match self
                    .run_git_output_with_options(
                        &args,
                        GitExecOptions {
                            cwd: Some(repo_path),
                            bypass_credential_helper: askpass_guard.is_some(),
                            extra_env: &exec_envs,
                            limit: GIT_NETWORK_TIMEOUT,
                            ..Default::default()
                        },
                    )
                    .await
                {
                    Err(exec_err) => {
                        let cleaned = redact_url_credentials(&exec_err);
                        for item in chunk {
                            outcomes.insert(
                                item.local_branch.clone(),
                                PushRefOutcome::Failed(cleaned.clone()),
                            );
                        }
                    }
                    Ok(output) => {
                        let stdout_text = String::from_utf8_lossy(&output.stdout);
                        for status in parse_push_porcelain_output(&stdout_text) {
                            outcomes.insert(status.local_branch, status.outcome);
                        }

                        if output.status.success() && !pushed_remotes.contains(&batch_remote) {
                            pushed_remotes.push(batch_remote.clone());
                        }

                        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                        let stdout_trimmed = stdout_text.trim().to_string();
                        let fallback_err = redact_url_credentials(if !stderr.is_empty() {
                            &stderr
                        } else if !stdout_trimmed.is_empty() {
                            &stdout_trimmed
                        } else {
                            pick(locale, "Git 命令执行失败", "Git command failed")
                        });

                        for item in chunk {
                            if !outcomes.contains_key(&item.local_branch) {
                                let outcome = if output.status.success() {
                                    PushRefOutcome::UpToDate
                                } else {
                                    PushRefOutcome::Failed(fallback_err.clone())
                                };
                                outcomes.insert(item.local_branch.clone(), outcome);
                            }
                        }
                    }
                }
            }
        }

        drop(askpass_guard);

        let mut pushed = Vec::new();
        let mut up_to_date = Vec::new();
        let mut failed = Vec::new();

        for branch in &unique_branches {
            match outcomes.remove(branch) {
                Some(PushRefOutcome::Pushed) => pushed.push(branch.clone()),
                Some(PushRefOutcome::UpToDate) => up_to_date.push(branch.clone()),
                Some(PushRefOutcome::Failed(reason)) => {
                    failed.push(PushBranchFailure {
                        branch: branch.clone(),
                        reason,
                    });
                }
                None => {
                    failed.push(PushBranchFailure {
                        branch: branch.clone(),
                        reason: pick(locale, "推送结果未知", "Unknown push result").to_string(),
                    });
                }
            }
        }

        if !pushed.is_empty() || !up_to_date.is_empty() {
            for r in &pushed_remotes {
                self.maybe_approve_remote_auth(repo_path, r, auth).await;
            }
        }

        if !failed.is_empty() && pushed.is_empty() && up_to_date.is_empty() {
            let first_reason = failed[0].reason.trim();
            let err_msg = if failed.len() > 1
                && !first_reason.is_empty()
                && failed.iter().all(|item| item.reason.trim() == first_reason)
            {
                first_reason.to_string()
            } else if failed.len() == 1 {
                let item = &failed[0];
                if item.reason.contains(&item.branch) {
                    item.reason.clone()
                } else {
                    format!("{}: {}", item.branch, item.reason)
                }
            } else {
                let preview: Vec<String> = failed
                    .iter()
                    .take(3)
                    .map(|item| format!("{}: {}", item.branch, item.reason))
                    .collect();
                let suffix = if failed.len() > 3 {
                    match locale {
                        AppLocale::ZhCn => " 等",
                        AppLocale::En => ", ...",
                    }
                } else {
                    ""
                };
                format!("{}{}", preview.join("; "), suffix)
            };
            let kind = classify_remote_error(&err_msg);
            if kind != RemoteErrorKind::Unknown {
                return Err(encode_tagged_error(kind, &err_msg));
            }
            return Err(err_msg);
        }

        let summary = format_push_branches_summary(locale, &pushed, &up_to_date, &failed);
        Ok(PushBranchesResult {
            action: "push".to_string(),
            pushed,
            up_to_date,
            failed,
            summary,
        })
    }

    pub async fn stash_list(&self, repo_path: &Path) -> Result<Vec<StashEntry>, String> {
        self.ensure_repo_dir(repo_path)?;
        let raw_bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["stash", "list", "--format=%gd%x1f%H%x1f%h%x1f%at%x1f%gs%x1e"],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let raw = String::from_utf8_lossy(&raw_bytes);
        Ok(parse_stash_list(&raw))
    }

    pub async fn stash_push(
        &self,
        repo_path: &Path,
        message: Option<&str>,
        include_untracked: bool,
        mode: StashPushMode,
        paths: &[String],
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        for path in paths {
            self.resolve_safe_repo_subpath(repo_path, path)?;
        }

        let mut args: Vec<&str> = vec!["stash", "push"];
        match mode {
            StashPushMode::All => {
                if include_untracked {
                    args.push("-u");
                }
            }
            StashPushMode::KeepIndex => {
                args.push("--keep-index");
                if include_untracked {
                    args.push("-u");
                }
            }
            StashPushMode::Staged => {
                // Git 不允许同时传入 --staged 与 -u
                args.push("--staged");
            }
        }

        let cleaned_msg = message.map(str::trim).filter(|s| !s.is_empty());
        if let Some(msg) = cleaned_msg {
            args.push("-m");
            args.push(msg);
        }

        if !paths.is_empty() {
            args.insert(0, "--literal-pathspecs");
            args.push("--");
            args.extend(paths.iter().map(String::as_str));
        }

        let stdout = match self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await {
            Ok(out) => out,
            Err(err) => {
                let lower = err.to_ascii_lowercase();
                if mode == StashPushMode::Staged
                    && lower.contains("unknown option")
                    && lower.contains("staged")
                {
                    return Err(pick(
                        locale,
                        "当前 Git 版本不支持仅储藏已暂存更改，请升级至 Git 2.35+",
                        "Your Git version does not support stashing staged changes only (requires Git 2.35+)",
                    )
                    .to_string());
                }
                return Err(err);
            }
        };

        if stdout
            .to_ascii_lowercase()
            .contains("no local changes to save")
        {
            return Err(pick(
                locale,
                "当前工作区没有可储藏的本地更改",
                "No local changes to stash",
            )
            .to_string());
        }
        Ok(())
    }

    async fn stash_apply_or_pop(
        &self,
        repo_path: &Path,
        reference: &str,
        is_pop: bool,
        restore_index: bool,
    ) -> Result<StashApplyResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = reference.trim();
        if !validate_stash_ref(trimmed) {
            return Err(pick(locale, "非法的储藏引用", "Invalid stash reference").to_string());
        }

        let mut args = vec!["stash", if is_pop { "pop" } else { "apply" }];
        if restore_index {
            args.push("--index");
        }
        args.push(trimmed);

        let output = self
            .run_git_output_inner(Some(repo_path), false, &args, None, GIT_IO_TIMEOUT)
            .await?;

        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let summary = if !stdout.is_empty() && !stderr.is_empty() {
            format!("{stdout}\n{stderr}")
        } else if !stderr.is_empty() {
            stderr
        } else {
            stdout
        };

        if output.status.success() {
            return Ok(StashApplyResult {
                reference: trimmed.to_string(),
                conflicts: false,
                dropped: is_pop,
                summary,
            });
        }

        let has_unmerged = self
            .run_git_raw_no_locks(Some(repo_path), &["ls-files", "-u"], GIT_PROBE_TIMEOUT)
            .await
            .map(|bytes| !bytes.is_empty())
            .unwrap_or(false);
        let mentions_conflict =
            summary.contains("CONFLICT (") || summary.to_ascii_lowercase().contains("merge conflict");

        if has_unmerged || mentions_conflict {
            return Ok(StashApplyResult {
                reference: trimmed.to_string(),
                conflicts: true,
                dropped: false,
                summary,
            });
        }

        Err(if summary.is_empty() {
            pick(locale, "储藏恢复失败", "Failed to apply stash").to_string()
        } else {
            summary
        })
    }

    pub async fn stash_apply(
        &self,
        repo_path: &Path,
        reference: &str,
        restore_index: bool,
    ) -> Result<StashApplyResult, String> {
        self.stash_apply_or_pop(repo_path, reference, false, restore_index)
            .await
    }

    pub async fn stash_pop(
        &self,
        repo_path: &Path,
        reference: &str,
        restore_index: bool,
    ) -> Result<StashApplyResult, String> {
        self.stash_apply_or_pop(repo_path, reference, true, restore_index)
            .await
    }

    pub async fn stash_drop(&self, repo_path: &Path, reference: &str) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = reference.trim();
        if !validate_stash_ref(trimmed) {
            return Err(pick(locale, "非法的储藏引用", "Invalid stash reference").to_string());
        }
        self.run_git(Some(repo_path), &["stash", "drop", trimmed], GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn stash_clear(&self, repo_path: &Path) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        self.run_git(Some(repo_path), &["stash", "clear"], GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn stash_branch(
        &self,
        repo_path: &Path,
        reference: &str,
        branch_name: &str,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed_ref = reference.trim();
        if !validate_stash_ref(trimmed_ref) {
            return Err(pick(locale, "非法的储藏引用", "Invalid stash reference").to_string());
        }
        let trimmed_branch = branch_name.trim();
        if !validate_branch_name(trimmed_branch) {
            return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
        }
        self.run_git(
            Some(repo_path),
            &["stash", "branch", trimmed_branch, trimmed_ref],
            GIT_IO_TIMEOUT,
        )
        .await?;
        Ok(())
    }

    pub async fn stash_files(
        &self,
        repo_path: &Path,
        reference: &str,
    ) -> Result<Vec<StashFileChange>, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = reference.trim();
        if !validate_stash_ref(trimmed) {
            return Err(pick(locale, "非法的储藏引用", "Invalid stash reference").to_string());
        }

        let base_ref = format!("{trimmed}^1");
        let untracked_ref = format!("{trimmed}^3");
        let name_status_args = [
            "diff-tree",
            "--no-commit-id",
            "--name-status",
            "-r",
            "-M",
            "-z",
            base_ref.as_str(),
            trimmed,
        ];
        let numstat_args = [
            "diff-tree",
            "--no-commit-id",
            "--numstat",
            "-r",
            "-M",
            "-z",
            base_ref.as_str(),
            trimmed,
        ];

        let untracked_probe_args = ["rev-parse", "--verify", "--quiet", untracked_ref.as_str()];

        let (tracked_bytes, tracked_stat_bytes, untracked_probe) = tokio::try_join!(
            self.run_git_raw_no_locks(Some(repo_path), &name_status_args, GIT_IO_TIMEOUT),
            self.run_git_raw_no_locks(Some(repo_path), &numstat_args, GIT_IO_TIMEOUT),
            self.run_git_output_inner(
                Some(repo_path),
                true,
                &untracked_probe_args,
                None,
                GIT_PROBE_TIMEOUT,
            ),
        )?;

        let mut tracked = parse_commit_files_z(&tracked_bytes);
        merge_numstat(&mut tracked, &parse_numstat_z(&tracked_stat_bytes));

        let mut result: Vec<StashFileChange> = tracked
            .into_iter()
            .map(|f| StashFileChange {
                path: f.path,
                orig_path: f.orig_path,
                status: f.status,
                additions: f.additions,
                deletions: f.deletions,
                is_untracked: false,
            })
            .collect();

        if untracked_probe.status.success() {
            let u_hash = String::from_utf8_lossy(&untracked_probe.stdout)
                .trim()
                .to_string();
            if validate_commit_hash(&u_hash) {
                let u_name_args = [
                    "diff-tree",
                    "--root",
                    "--no-commit-id",
                    "--name-status",
                    "-r",
                    "-z",
                    u_hash.as_str(),
                ];
                let u_stat_args = [
                    "diff-tree",
                    "--root",
                    "--no-commit-id",
                    "--numstat",
                    "-r",
                    "-z",
                    u_hash.as_str(),
                ];
                let (u_bytes, u_stat_bytes) = tokio::try_join!(
                    self.run_git_raw_no_locks(Some(repo_path), &u_name_args, GIT_IO_TIMEOUT),
                    self.run_git_raw_no_locks(Some(repo_path), &u_stat_args, GIT_IO_TIMEOUT),
                )?;
                let mut untracked = parse_commit_files_z(&u_bytes);
                merge_numstat(&mut untracked, &parse_numstat_z(&u_stat_bytes));
                for f in untracked {
                    result.push(StashFileChange {
                        path: f.path,
                        orig_path: f.orig_path,
                        status: "?".to_string(),
                        additions: f.additions,
                        deletions: f.deletions,
                        is_untracked: true,
                    });
                }
            }
        }

        Ok(result)
    }

    pub async fn stash_diff_file(
        &self,
        repo_path: &Path,
        reference: &str,
        file_path: &str,
        is_untracked: bool,
        orig_path: Option<&str>,
    ) -> Result<FileDiff, String> {
        self.stash_diff_file_with_options(
            repo_path,
            reference,
            file_path,
            is_untracked,
            orig_path,
            false,
        )
        .await
    }

    pub async fn stash_diff_file_with_options(
        &self,
        repo_path: &Path,
        reference: &str,
        file_path: &str,
        is_untracked: bool,
        orig_path: Option<&str>,
        ignore_whitespace: bool,
    ) -> Result<FileDiff, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = reference.trim();
        if !validate_stash_ref(trimmed) {
            return Err(pick(locale, "非法的储藏引用", "Invalid stash reference").to_string());
        }
        self.resolve_safe_repo_subpath(repo_path, file_path)?;
        let orig_path = orig_path.filter(|s| !s.is_empty() && *s != file_path);
        if let Some(orig) = orig_path {
            self.resolve_safe_repo_subpath(repo_path, orig)?;
        }

        if is_untracked {
            let spec = format!("{trimmed}^3:{file_path}");
            let size_raw = self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["cat-file", "-s", spec.as_str()],
                    GIT_IO_TIMEOUT,
                )
                .await?;
            let byte_size = String::from_utf8_lossy(&size_raw)
                .trim()
                .parse::<usize>()
                .unwrap_or(usize::MAX);
            if byte_size > MAX_DIFF_BYTES {
                return Ok(FileDiff {
                    too_large: true,
                    ..diff::empty_diff(file_path, false, true, byte_size)
                });
            }
            let bytes = self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["cat-file", "blob", spec.as_str()],
                    GIT_IO_TIMEOUT,
                )
                .await?;
            return Ok(build_untracked_file_diff(&bytes, file_path));
        }

        let base_ref = format!("{trimmed}^1");
        let mut args = vec![
            "--literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "--no-color",
            "--unified=3",
            "-M",
        ];
        if ignore_whitespace {
            args.push("-w");
        }
        args.push(base_ref.as_str());
        args.push(trimmed);
        args.push("--");
        args.extend(orig_path);
        args.push(file_path);

        let raw_bytes = match self
            .run_git_raw_bounded(
                Some(repo_path),
                true,
                &args,
                GIT_IO_TIMEOUT,
                MAX_DIFF_BYTES,
            )
            .await?
        {
            BoundedGitStdout::Complete(bytes) => bytes,
            BoundedGitStdout::ExceededLimit(bytes) => {
                return Ok(FileDiff {
                    too_large: true,
                    ..diff::empty_diff(file_path, false, false, bytes)
                });
            }
        };
        let raw_text = String::from_utf8_lossy(&raw_bytes);
        Ok(parse_unified_diff_with_options(
            &raw_text, file_path, false, false,
        ))
    }

    pub async fn stash_restore_file(
        &self,
        repo_path: &Path,
        reference: &str,
        file_path: &str,
        is_untracked: bool,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = reference.trim();
        if !validate_stash_ref(trimmed) {
            return Err(pick(locale, "非法的储藏引用", "Invalid stash reference").to_string());
        }
        self.check_file_restore_target(repo_path, file_path)?;
        let target = repo_path.join(file_path);

        // 由 Git 恢复工作区的文件类型、权限与换行，不改动现有暂存内容。
        let source = if is_untracked {
            if target.is_symlink() {
                return Err(pick(
                    locale,
                    "无法将未跟踪文件写入符号链接",
                    "Cannot write an untracked file through a symbolic link",
                )
                .to_string());
            }
            format!("{trimmed}^3")
        } else {
            trimmed.to_string()
        };

        if self.has_restore_blob(repo_path, &source, file_path).await? {
            let source_flag = format!("--source={source}");
            self.run_git(
                Some(repo_path),
                &["--literal-pathspecs", "restore", &source_flag, "--worktree", "--", file_path],
                GIT_IO_TIMEOUT,
            )
            .await?;
            return Ok(());
        }

        let parent = format!("{trimmed}^1");
        if !is_untracked && self.has_restore_blob(repo_path, &parent, file_path).await? {
            if target.exists() || target.is_symlink() {
                std::fs::remove_file(&target).map_err(|err| match locale {
                    AppLocale::ZhCn => format!("删除工作区文件失败: {err}"),
                    AppLocale::En => format!("Failed to remove working tree file: {err}"),
                })?;
            }
            return Ok(());
        }

        Err(pick(
            locale,
            "储藏中不包含指定文件",
            "File was not found in the selected stash",
        )
        .to_string())
    }

    async fn list_worktrees_raw(&self, repo_path: &Path) -> Result<Vec<WorktreeInfo>, String> {
        let bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["worktree", "list", "--porcelain", "-z"],
                GIT_PROBE_TIMEOUT,
            )
            .await?;

        let mut worktrees = parse_worktree_list_porcelain_z(&bytes);
        for wt in &mut worktrees {
            let dir = Path::new(&wt.raw_path);
            let exists = dir.is_dir();
            wt.exists = exists;
            if exists {
                if let Ok(canon) = std::fs::canonicalize(dir) {
                    wt.path = canon.to_string_lossy().into_owned();
                }
            }
        }
        Ok(worktrees)
    }

    pub async fn list_worktrees(&self, repo_path: &Path) -> Result<Vec<WorktreeInfo>, String> {
        self.ensure_repo_dir(repo_path)?;
        let mut worktrees = self.list_worktrees_raw(repo_path).await?;
        let main_branch = worktrees
            .iter()
            .find(|wt| wt.is_main)
            .and_then(|wt| wt.branch.clone());

        for wt in &mut worktrees {
            wt.main_branch = main_branch.clone();
        }

        let active_indices: Vec<usize> = worktrees
            .iter()
            .enumerate()
            .filter_map(|(idx, wt)| {
                (wt.exists && !wt.is_bare && !wt.is_prunable).then_some(idx)
            })
            .collect();

        if !active_indices.is_empty() {
            let next_pos = AtomicUsize::new(0);
            let worker = || async {
                let mut results = Vec::new();
                loop {
                    let pos = next_pos.fetch_add(1, Ordering::Relaxed);
                    let Some(&wt_idx) = active_indices.get(pos) else {
                        break;
                    };
                    let wt = &worktrees[wt_idx];
                    let wt_path = Path::new(&wt.path);

                    let status_fut = self.run_git_raw_no_locks(
                        Some(wt_path),
                        &["status", "--porcelain=v1", "-z", "-uall"],
                        Duration::from_secs(5),
                    );

                    let rev_list_range = (!wt.is_main)
                        .then_some(main_branch.as_deref())
                        .flatten()
                        .and_then(|mb| {
                            let target_ref = wt
                                .branch
                                .as_ref()
                                .filter(|_| !wt.is_detached)
                                .map(|b| format!("refs/heads/{b}"))
                                .or_else(|| (!wt.head.is_empty()).then(|| wt.head.clone()))?;
                            Some(format!("refs/heads/{mb}..{target_ref}"))
                        });

                    let ahead_fut = async {
                        if let Some(ref range) = rev_list_range {
                            if let Ok(raw) = self
                                .run_git_raw_no_locks(
                                    Some(repo_path),
                                    &["rev-list", "--count", range],
                                    Duration::from_secs(3),
                                )
                                .await
                            {
                                return String::from_utf8_lossy(&raw).trim().parse::<u32>().ok();
                            }
                        }
                        None
                    };

                    let (status_res, ahead_opt) = tokio::join!(status_fut, ahead_fut);
                    let count_opt = status_res
                        .ok()
                        .map(|bytes| count_porcelain_v1_z_changes(&bytes));
                    results.push((wt_idx, count_opt, ahead_opt));
                }
                results
            };
            let (r0, r1, r2, r3) = tokio::join!(worker(), worker(), worker(), worker());
            for (wt_idx, count_opt, ahead_opt) in r0.into_iter().chain(r1).chain(r2).chain(r3) {
                if let Some(wt) = worktrees.get_mut(wt_idx) {
                    if let Some(count) = count_opt {
                        wt.change_count = count;
                        wt.is_dirty = count > 0;
                    }
                    if let Some(ahead) = ahead_opt {
                        wt.ahead_of_main = ahead;
                        wt.is_merged_into_main = ahead == 0;
                    }
                }
            }
        }

        Ok(worktrees)
    }

    pub async fn add_worktree(
        &self,
        repo_path: &Path,
        target_path: &str,
        mode: &str,
        branch_name: Option<&str>,
        start_point: Option<&str>,
    ) -> Result<WorktreeInfo, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        let trimmed_target = target_path.trim();
        if trimmed_target.is_empty() || trimmed_target.starts_with('-') {
            return Err(pick(locale, "非法的目标工作树路径", "Invalid worktree target path").to_string());
        }

        let target = Path::new(trimmed_target);
        if target.exists() {
            if !target.is_dir() {
                return Err(pick(
                    locale,
                    "目标路径已存在且不是目录",
                    "Target path already exists and is not a directory",
                )
                .to_string());
            }
            let non_empty = std::fs::read_dir(target)
                .map_err(|err| match locale {
                    AppLocale::ZhCn => format!("检查目标目录失败: {err}"),
                    AppLocale::En => format!("Failed to inspect target directory: {err}"),
                })?
                .next()
                .is_some();
            if non_empty {
                return Err(pick(
                    locale,
                    "目标工作树目录非空，请换用空白或未创建的路径",
                    "Target worktree directory is not empty; choose an empty or new path",
                )
                .to_string());
            }
        } else if let Some(parent) = target.parent() {
            if !parent.as_os_str().is_empty() && !parent.exists() {
                std::fs::create_dir_all(parent).map_err(|err| match locale {
                    AppLocale::ZhCn => format!("创建父目录失败: {err}"),
                    AppLocale::En => format!("Failed to create parent directory: {err}"),
                })?;
            }
        }

        let cleaned_start = start_point.map(str::trim).filter(|s| !s.is_empty());
        if let Some(sp) = cleaned_start {
            if sp.starts_with('-') {
                return Err(pick(locale, "非法的起始引用", "Invalid start point").to_string());
            }
        }

        let mut args = vec!["worktree", "add"];
        match mode.trim() {
            "new-branch" => {
                let branch = branch_name.map(str::trim).unwrap_or_default();
                if !validate_branch_name(branch) {
                    return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
                }
                args.push("-b");
                args.push(branch);
                args.push(trimmed_target);
                if let Some(sp) = cleaned_start {
                    args.push(sp);
                }
            }
            "existing-branch" => {
                let branch = branch_name.map(str::trim).unwrap_or_default();
                if !validate_branch_name(branch) {
                    return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
                }
                if let Ok(existing) = self.list_worktrees_raw(repo_path).await {
                    if let Some(occupied) = existing
                        .iter()
                        .find(|wt| wt.branch.as_deref() == Some(branch) && wt.exists)
                    {
                        return Err(match locale {
                            AppLocale::ZhCn => format!(
                                "分支 “{branch}” 已被其他工作树检出（{}）",
                                occupied.path
                            ),
                            AppLocale::En => format!(
                                "Branch '{branch}' is already checked out at {}",
                                occupied.path
                            ),
                        });
                    }
                }
                args.push(trimmed_target);
                args.push(branch);
            }
            "detach" => {
                args.push("--detach");
                args.push(trimmed_target);
                if let Some(sp) = cleaned_start {
                    args.push(sp);
                }
            }
            _ => {
                return Err(pick(
                    locale,
                    "不支持的工作树创建模式",
                    "Unsupported worktree creation mode",
                )
                .to_string());
            }
        }

        self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await?;

        let canon_target = std::fs::canonicalize(target)
            .unwrap_or_else(|_| target.to_path_buf())
            .to_string_lossy()
            .into_owned();
        let all = self.list_worktrees(repo_path).await?;
        all.into_iter()
            .find(|wt| wt.path == canon_target || wt.raw_path == trimmed_target)
            .ok_or_else(|| {
                pick(
                    locale,
                    "已创建工作树但未能读取其元数据",
                    "Created worktree but failed to resolve its metadata",
                )
                .to_string()
            })
    }

    pub async fn find_worktree_entry(
        &self,
        repo_path: &Path,
        worktree_path: &str,
    ) -> Result<WorktreeInfo, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = worktree_path.trim();
        if trimmed.is_empty() {
            return Err(
                pick(locale, "工作树路径不能为空", "Worktree path cannot be empty").to_string(),
            );
        }

        let canon_req = std::fs::canonicalize(Path::new(trimmed))
            .ok()
            .map(|p| p.to_string_lossy().into_owned());

        let worktrees = self.list_worktrees_raw(repo_path).await?;
        worktrees
            .into_iter()
            .find(|wt| {
                wt.path == trimmed
                    || wt.raw_path == trimmed
                    || canon_req.as_deref() == Some(wt.path.as_str())
            })
            .ok_or_else(|| {
                pick(
                    locale,
                    "未找到指定的工作树条目",
                    "Target worktree entry not found",
                )
                .to_string()
            })
    }

    pub async fn lock_worktree(
        &self,
        repo_path: &Path,
        worktree_path: &str,
        reason: Option<&str>,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        let target = self.find_worktree_entry(repo_path, worktree_path).await?;
        if target.is_main {
            return Err(pick(
                locale,
                "不能锁定仓库的主工作树",
                "Cannot lock the main repository worktree",
            )
            .to_string());
        }
        if target.is_locked {
            return Err(pick(
                locale,
                "该工作树已处于锁定状态",
                "Worktree is already locked",
            )
            .to_string());
        }
        let cleaned_reason = reason.map(str::trim).filter(|s| !s.is_empty());
        let mut args = vec!["worktree", "lock"];
        if let Some(r) = cleaned_reason {
            args.push("--reason");
            args.push(r);
        }
        args.push(&target.raw_path);
        self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await?;
        Ok(())
    }

    pub async fn unlock_worktree(
        &self,
        repo_path: &Path,
        worktree_path: &str,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        let target = self.find_worktree_entry(repo_path, worktree_path).await?;
        if target.is_main {
            return Err(pick(
                locale,
                "主工作树不支持解锁操作",
                "Main worktree cannot be unlocked",
            )
            .to_string());
        }
        if !target.is_locked {
            return Ok(());
        }
        self.run_git(
            Some(repo_path),
            &["worktree", "unlock", &target.raw_path],
            GIT_IO_TIMEOUT,
        )
        .await?;
        Ok(())
    }

    pub async fn merge_worktree_into_main(
        &self,
        main_repo_path: &Path,
        worktree_path: &str,
        strategy: MergeStrategy,
        squash_commit_message: Option<&str>,
        will_remove_worktree: bool,
    ) -> Result<MergedWorktreeOutcome, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(main_repo_path)?;
        let trimmed = worktree_path.trim();
        if trimmed.is_empty() {
            return Err(
                pick(locale, "工作树路径不能为空", "Worktree path cannot be empty").to_string(),
            );
        }

        let canon_req = std::fs::canonicalize(Path::new(trimmed))
            .ok()
            .map(|p| p.to_string_lossy().into_owned());
        let worktrees = self.list_worktrees(main_repo_path).await?;

        let main_wt = worktrees
            .iter()
            .find(|wt| wt.is_main)
            .cloned()
            .ok_or_else(|| {
                pick(locale, "未找到主工作树", "Main worktree not found").to_string()
            })?;
        let source_wt = worktrees
            .into_iter()
            .find(|wt| {
                wt.path == trimmed
                    || wt.raw_path == trimmed
                    || canon_req.as_deref() == Some(wt.path.as_str())
            })
            .ok_or_else(|| {
                pick(
                    locale,
                    "未找到指定的工作树条目",
                    "Target worktree entry not found",
                )
                .to_string()
            })?;

        if source_wt.is_main {
            return Err(pick(
                locale,
                "无法将主工作树合入自身",
                "Cannot merge the main worktree into itself",
            )
            .to_string());
        }
        if !source_wt.exists || source_wt.is_bare || source_wt.is_prunable {
            return Err(pick(
                locale,
                "目标工作树目录不可用或已失效",
                "Target worktree is missing or invalid",
            )
            .to_string());
        }
        if will_remove_worktree && source_wt.is_locked {
            return Err(match (&source_wt.lock_reason, locale) {
                (Some(reason), AppLocale::ZhCn) => {
                    format!("工作树已锁定（{reason}），请先解锁再勾选合入后移除")
                }
                (Some(reason), AppLocale::En) => {
                    format!("Worktree is locked ({reason}); unlock it before merging with removal")
                }
                (None, AppLocale::ZhCn) => {
                    "工作树已锁定，请先解锁再勾选合入后移除".to_string()
                }
                (None, AppLocale::En) => {
                    "Worktree is locked; unlock it before merging with removal".to_string()
                }
            });
        }
        if source_wt.is_dirty || source_wt.change_count > 0 {
            return Err(match locale {
                AppLocale::ZhCn => format!(
                    "工作树「{}」仍有 {} 处未提交改动，请先审阅并提交或储藏后再合入",
                    source_wt.name, source_wt.change_count
                ),
                AppLocale::En => format!(
                    "Worktree \"{}\" has {} uncommitted change(s). Commit or stash them before merging.",
                    source_wt.name, source_wt.change_count
                ),
            });
        }
        if main_wt.is_dirty || main_wt.change_count > 0 {
            return Err(match locale {
                AppLocale::ZhCn => format!(
                    "主工作树仍有 {} 处未提交改动，请先处理后再合入分支",
                    main_wt.change_count
                ),
                AppLocale::En => format!(
                    "Main worktree has {} uncommitted change(s). Clean it before merging.",
                    main_wt.change_count
                ),
            });
        }

        let main_branch = main_wt.branch.clone().ok_or_else(|| {
            pick(
                locale,
                "主工作树处于游离 HEAD 状态，请先切回本地分支后再合入",
                "Main worktree is in detached HEAD state; checkout a local branch first",
            )
            .to_string()
        })?;
        let source_branch = source_wt
            .branch
            .clone()
            .filter(|_| !source_wt.is_detached)
            .ok_or_else(|| {
                pick(
                    locale,
                    "目标工作树处于游离 HEAD 状态，请先创建或切入本地分支后再合入",
                    "Target worktree is in detached HEAD state; attach a branch before merging",
                )
                .to_string()
            })?;
        if source_branch == main_branch {
            return Err(pick(
                locale,
                "目标工作树与主工作树处于同一分支",
                "Target worktree is already on the main branch",
            )
            .to_string());
        }

        let main_dir = Path::new(&main_wt.path);
        let mut merge_result = self
            .merge_target(main_dir, &source_branch, strategy, false)
            .await?;

        if merge_result.has_conflicts {
            return Ok(MergedWorktreeOutcome {
                main_wt,
                source_wt,
                main_branch,
                source_branch,
                merge_result,
            });
        }

        if strategy == MergeStrategy::Squash && merge_result.pending_commit {
            let msg = squash_commit_message
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("chore: squash merge {source_branch}"));
            let commit_res = self.commit_with_options(main_dir, &msg, false).await?;
            merge_result.pending_commit = false;
            merge_result.summary = match locale {
                AppLocale::ZhCn => {
                    format!("已将 {source_branch} 压缩合入 {main_branch}（{}）", commit_res.hash)
                }
                AppLocale::En => {
                    format!("Squashed {source_branch} into {main_branch} ({})", commit_res.hash)
                }
            };
        }

        Ok(MergedWorktreeOutcome {
            main_wt,
            source_wt,
            main_branch,
            source_branch,
            merge_result,
        })
    }

    pub async fn remove_worktree(
        &self,
        repo_path: &Path,
        worktree_path: &str,
        force: bool,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        let target = self.find_worktree_entry(repo_path, worktree_path).await?;

        if target.is_main {
            return Err(pick(
                locale,
                "不能移除仓库的主工作树",
                "Cannot remove the main repository worktree",
            )
            .to_string());
        }

        if target.is_locked {
            return Err(match (&target.lock_reason, locale) {
                (Some(reason), AppLocale::ZhCn) => {
                    format!("工作树处于锁定状态，已拒绝移除（原因: {reason}）")
                }
                (Some(reason), AppLocale::En) => {
                    format!("Worktree is locked and cannot be removed ({reason})")
                }
                (None, AppLocale::ZhCn) => "工作树处于锁定状态，请先解锁后再移除".to_string(),
                (None, AppLocale::En) => "Worktree is locked; unlock it before removing".to_string(),
            });
        }

        if target.is_prunable || !target.exists {
            self.run_git(Some(repo_path), &["worktree", "prune"], GIT_IO_TIMEOUT)
                .await?;
            return Ok(());
        }

        let mut args = vec!["worktree", "remove"];
        if force {
            args.push("--force");
        }
        args.push(&target.raw_path);
        self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await?;
        Ok(())
    }

    pub async fn prune_worktrees(&self, repo_path: &Path) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        self.run_git(Some(repo_path), &["worktree", "prune"], GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn commit_detail(
        &self,
        repo_path: &Path,
        hash: &str,
    ) -> Result<Option<CommitSummary>, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = hash.trim();
        if !validate_commit_hash(trimmed) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }
        let bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &[
                    "log",
                    "-1",
                    "--decorate=full",
                    "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%G?%x1f%GS%x1f%GK%x1f%s%x1f%b%x1e",
                    trimmed,
                ],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let raw = String::from_utf8_lossy(&bytes);
        Ok(parse_log_output_with_signature(&raw).into_iter().next())
    }

    pub async fn list_tags(&self, repo_path: &Path) -> Result<Vec<TagInfo>, String> {
        self.ensure_repo_dir(repo_path)?;
        let raw_bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &[
                    "for-each-ref",
                    "--sort=-v:refname",
                    "--sort=-creatordate",
                    "--format=%(refname)%1f%(objecttype)%1f%(objectname)%1f%(objectname:short)%1f%(*objecttype)%1f%(*objectname)%1f%(*objectname:short)%1f%(creatordate:unix)%1f%(taggername)%1f%(contents:subject)%1f%(contents:body)%1e",
                    "refs/tags",
                ],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let raw = String::from_utf8_lossy(&raw_bytes);
        Ok(parse_tags_output(&raw))
    }

    pub async fn create_tag(
        &self,
        repo_path: &Path,
        name: &str,
        target: Option<&str>,
        message: Option<&str>,
        force: bool,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed_name = name.trim();
        if !validate_tag_name(trimmed_name) {
            return Err(pick(locale, "非法的标签名称", "Invalid tag name").to_string());
        }

        let cleaned_target = target.map(str::trim).filter(|s| !s.is_empty());
        if let Some(t) = cleaned_target {
            if !validate_git_ref(t) {
                return Err(pick(
                    locale,
                    "非法的目标提交或引用",
                    "Invalid target commit or ref",
                )
                .to_string());
            }
        } else {
            let has_head = self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["rev-parse", "--verify", "--quiet", "HEAD"],
                    GIT_PROBE_TIMEOUT,
                )
                .await
                .is_ok();
            if !has_head {
                return Err(pick(
                    locale,
                    "仓库尚无提交，无法创建标签",
                    "Repository has no commits yet; cannot create a tag",
                )
                .to_string());
            }
        }

        let cleaned_msg = message.map(str::trim).filter(|s| !s.is_empty());
        if let Some(msg) = cleaned_msg {
            let mut args = vec!["tag", "-a"];
            if force {
                args.push("--force");
            }
            args.extend(["--cleanup=verbatim", "-F", "-", trimmed_name]);
            if let Some(t) = cleaned_target {
                args.push(t);
            }
            self.run_git_raw(Some(repo_path), &args, Some(msg.as_bytes()), GIT_IO_TIMEOUT)
                .await?;
        } else {
            let mut args = vec!["tag"];
            if force {
                args.push("--force");
            }
            args.push(trimmed_name);
            if let Some(t) = cleaned_target {
                args.push(t);
            }
            self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await?;
        }

        Ok(())
    }

    pub async fn delete_tag(&self, repo_path: &Path, name: &str) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = name.trim();
        if !validate_tag_name(trimmed) {
            return Err(pick(locale, "非法的标签名称", "Invalid tag name").to_string());
        }
        self.run_git(Some(repo_path), &["tag", "-d", trimmed], GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn push_tag(&self, repo_path: &Path, name: &str) -> Result<SyncResult, String> {
        self.push_tag_with_auth(repo_path, name, None).await
    }

    pub async fn push_tag_with_auth(
        &self,
        repo_path: &Path,
        name: &str,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = name.trim();
        if !validate_tag_name(trimmed) {
            return Err(pick(locale, "非法的标签名称", "Invalid tag name").to_string());
        }
        let remote = self.resolve_default_remote(repo_path).await?;
        let refspec = format!("refs/tags/{trimmed}:refs/tags/{trimmed}");
        let output = self
            .run_git_remote_text(
                Some(repo_path),
                &["push", &remote, &refspec],
                auth,
                GIT_NETWORK_TIMEOUT,
            )
            .await?;
        self.maybe_approve_remote_auth(repo_path, &remote, auth)
            .await;
        let summary = summarize_sync_output(&output, || match locale {
            AppLocale::ZhCn => format!("已推送标签 {trimmed}"),
            AppLocale::En => format!("Pushed tag {trimmed}"),
        });
        Ok(SyncResult {
            action: "push-tag".to_string(),
            summary,
        })
    }

    pub async fn push_tags(&self, repo_path: &Path) -> Result<SyncResult, String> {
        self.push_tags_with_options(repo_path, None, None).await
    }

    pub async fn push_tags_with_options(
        &self,
        repo_path: &Path,
        target_remote: Option<&str>,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let remote = if let Some(trimmed) = target_remote.map(str::trim).filter(|s| !s.is_empty()) {
            if !validate_remote_name(trimmed) {
                return Err(pick(locale, "非法的远端名称", "Invalid remote name").to_string());
            }
            let remotes = self.list_remotes(repo_path).await?;
            if !remotes.iter().any(|item| item == trimmed) {
                return Err(match locale {
                    AppLocale::ZhCn => format!("远程仓库 “{trimmed}” 不存在"),
                    AppLocale::En => format!("Remote '{trimmed}' does not exist"),
                });
            }
            trimmed.to_string()
        } else {
            self.resolve_default_remote(repo_path).await?
        };
        let output = self
            .run_git_remote_text(
                Some(repo_path),
                &["push", "--tags", "--", &remote],
                auth,
                GIT_NETWORK_TIMEOUT,
            )
            .await?;
        self.maybe_approve_remote_auth(repo_path, &remote, auth)
            .await;
        let summary = summarize_sync_output(&output, || {
            pick(locale, "已推送全部本地标签", "Pushed all local tags").to_string()
        });
        Ok(SyncResult {
            action: "push-tags".to_string(),
            summary,
        })
    }

    pub async fn delete_remote_tag(
        &self,
        repo_path: &Path,
        name: &str,
    ) -> Result<SyncResult, String> {
        self.delete_remote_tag_with_auth(repo_path, name, None).await
    }

    pub async fn delete_remote_tag_with_auth(
        &self,
        repo_path: &Path,
        name: &str,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = name.trim();
        if !validate_tag_name(trimmed) {
            return Err(pick(locale, "非法的标签名称", "Invalid tag name").to_string());
        }
        let remote = self.resolve_default_remote(repo_path).await?;
        let refspec = format!(":refs/tags/{trimmed}");
        let output = self
            .run_git_remote_text(
                Some(repo_path),
                &["push", &remote, &refspec],
                auth,
                GIT_NETWORK_TIMEOUT,
            )
            .await?;
        self.maybe_approve_remote_auth(repo_path, &remote, auth)
            .await;
        let summary = summarize_sync_output(&output, || match locale {
            AppLocale::ZhCn => format!("已删除远程标签 {trimmed}"),
            AppLocale::En => format!("Deleted remote tag {trimmed}"),
        });
        Ok(SyncResult {
            action: "delete-remote-tag".to_string(),
            summary,
        })
    }

    pub async fn list_remote_infos(&self, repo_path: &Path) -> Result<Vec<RemoteInfo>, String> {
        self.ensure_repo_dir(repo_path)?;
        let (verbose_bytes, upstream_bytes) = tokio::try_join!(
            self.run_git_raw_no_locks(Some(repo_path), &["remote", "-v"], GIT_PROBE_TIMEOUT),
            self.run_git_raw_no_locks(
                Some(repo_path),
                &[
                    "for-each-ref",
                    "--format=%(refname:lstrip=2)%1f%(upstream)%1e",
                    "refs/heads",
                ],
                GIT_PROBE_TIMEOUT,
            ),
        )?;

        let verbose_raw = String::from_utf8_lossy(&verbose_bytes);
        let preliminary = parse_remotes_verbose(&verbose_raw, &HashMap::new());
        let remote_names: Vec<String> = preliminary.iter().map(|r| r.name.clone()).collect();
        let upstreams = parse_local_upstreams_output(&String::from_utf8_lossy(&upstream_bytes));

        let mut tracked_counts: HashMap<String, u32> = HashMap::new();
        for raw_up in upstreams.values() {
            if let Some(rel) = raw_up.strip_prefix("refs/remotes/") {
                if let Some((remote_name, _)) = split_remote_branch_name(rel, &remote_names) {
                    *tracked_counts.entry(remote_name).or_insert(0) += 1;
                }
            }
        }

        Ok(parse_remotes_verbose(&verbose_raw, &tracked_counts))
    }

    pub async fn add_remote(
        &self,
        repo_path: &Path,
        name: &str,
        url: &str,
        push_url: Option<&str>,
        fetch_after: bool,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<RemoteInfo, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        let trimmed_name = name.trim();
        if !validate_remote_name(trimmed_name) {
            return Err(pick(locale, "非法的远端名称", "Invalid remote name").to_string());
        }
        let trimmed_url = url.trim();
        if !validate_remote_url(trimmed_url) {
            return Err(pick(locale, "非法的远程仓库地址", "Invalid remote URL").to_string());
        }
        let cleaned_push = push_url.map(str::trim).filter(|s| !s.is_empty());
        if let Some(p) = cleaned_push {
            if !validate_remote_url(p) {
                return Err(pick(locale, "非法的推送地址", "Invalid push URL").to_string());
            }
        }

        let existing = self.list_remotes(repo_path).await?;
        if existing.iter().any(|r| r == trimmed_name) {
            return Err(match locale {
                AppLocale::ZhCn => format!("远程仓库 “{trimmed_name}” 已存在"),
                AppLocale::En => format!("Remote '{trimmed_name}' already exists"),
            });
        }

        self.run_git(
            Some(repo_path),
            &["remote", "add", "--", trimmed_name, trimmed_url],
            GIT_IO_TIMEOUT,
        )
        .await?;

        if let Some(p) = cleaned_push {
            if p != trimmed_url {
                self.run_git(
                    Some(repo_path),
                    &["remote", "set-url", "--push", "--", trimmed_name, p],
                    GIT_IO_TIMEOUT,
                )
                .await?;
            }
        }

        if fetch_after {
            self.fetch_with_options(repo_path, Some(trimmed_name), auth)
                .await?;
        }

        let all = self.list_remote_infos(repo_path).await?;
        all.into_iter()
            .find(|r| r.name == trimmed_name)
            .ok_or_else(|| {
                pick(
                    locale,
                    "已添加远端但未能读取其配置",
                    "Added remote but failed to reload its configuration",
                )
                .to_string()
            })
    }

    pub async fn update_remote(
        &self,
        repo_path: &Path,
        old_name: &str,
        new_name: &str,
        fetch_url: &str,
        push_url: Option<&str>,
    ) -> Result<RemoteInfo, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        let old_trimmed = old_name.trim();
        let new_trimmed = new_name.trim();
        let url_trimmed = fetch_url.trim();
        if !validate_remote_name(old_trimmed) || !validate_remote_name(new_trimmed) {
            return Err(pick(locale, "非法的远端名称", "Invalid remote name").to_string());
        }
        if !validate_remote_url(url_trimmed) {
            return Err(pick(locale, "非法的远程仓库地址", "Invalid remote URL").to_string());
        }
        let cleaned_push = push_url.map(str::trim).filter(|s| !s.is_empty());
        if let Some(p) = cleaned_push {
            if !validate_remote_url(p) {
                return Err(pick(locale, "非法的推送地址", "Invalid push URL").to_string());
            }
        }

        let existing = self.list_remotes(repo_path).await?;
        if !existing.iter().any(|r| r == old_trimmed) {
            return Err(match locale {
                AppLocale::ZhCn => format!("远程仓库 “{old_trimmed}” 不存在"),
                AppLocale::En => format!("Remote '{old_trimmed}' does not exist"),
            });
        }
        if old_trimmed != new_trimmed && existing.iter().any(|r| r == new_trimmed) {
            return Err(match locale {
                AppLocale::ZhCn => format!("远程仓库 “{new_trimmed}” 已存在"),
                AppLocale::En => format!("Remote '{new_trimmed}' already exists"),
            });
        }

        if old_trimmed != new_trimmed {
            self.run_git(
                Some(repo_path),
                &["remote", "rename", "--", old_trimmed, new_trimmed],
                GIT_IO_TIMEOUT,
            )
            .await?;
        }

        self.run_git(
            Some(repo_path),
            &["remote", "set-url", "--", new_trimmed, url_trimmed],
            GIT_IO_TIMEOUT,
        )
        .await?;

        let push_cfg_key = format!("remote.{new_trimmed}.pushurl");
        if let Some(p) = cleaned_push.filter(|p| *p != url_trimmed) {
            self.run_git(
                Some(repo_path),
                &["remote", "set-url", "--push", "--", new_trimmed, p],
                GIT_IO_TIMEOUT,
            )
            .await?;
        } else {
            let _ = self
                .run_git(
                    Some(repo_path),
                    &["config", "--unset-all", &push_cfg_key],
                    GIT_PROBE_TIMEOUT,
                )
                .await;
        }

        let all = self.list_remote_infos(repo_path).await?;
        all.into_iter()
            .find(|r| r.name == new_trimmed)
            .ok_or_else(|| {
                pick(
                    locale,
                    "已更新远端但未能读取其配置",
                    "Updated remote but failed to reload its configuration",
                )
                .to_string()
            })
    }

    pub async fn remove_remote(&self, repo_path: &Path, name: &str) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = name.trim();
        if !validate_remote_name(trimmed) {
            return Err(pick(locale, "非法的远端名称", "Invalid remote name").to_string());
        }
        self.run_git(
            Some(repo_path),
            &["remote", "remove", "--", trimmed],
            GIT_IO_TIMEOUT,
        )
        .await?;
        Ok(())
    }

    pub async fn probe_remote(
        &self,
        url: &str,
        repo_path: Option<&Path>,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<RemoteProbeResult, String> {
        let locale = self.locale.current();
        let trimmed = url.trim();
        if trimmed.is_empty() {
            return Err(pick(locale, "远程仓库地址不能为空", "Remote URL cannot be empty").to_string());
        }

        let target = if let Some(dir) = repo_path {
            if self
                .list_remotes(dir)
                .await
                .is_ok_and(|list| list.iter().any(|r| r == trimmed))
            {
                self.resolve_remote_url(dir, trimmed)
                    .await
                    .unwrap_or_else(|| trimmed.to_string())
            } else {
                trimmed.to_string()
            }
        } else {
            trimmed.to_string()
        };

        if !validate_remote_url(&target) {
            return Err(encode_tagged_error(
                RemoteErrorKind::InvalidInput,
                pick(locale, "非法的远程仓库地址", "Invalid remote URL"),
            ));
        }

        let started = Instant::now();
        match self
            .run_git_remote_text(
                repo_path,
                &["ls-remote", "--symref", "--", &target, "HEAD", "refs/heads/*"],
                auth,
                GIT_REMOTE_PROBE_TIMEOUT,
            )
            .await
        {
            Ok(stdout) => {
                let latency_ms = started.elapsed().as_millis() as u64;
                if let Some(a) = auth.filter(|a| a.save_to_keychain) {
                    self.approve_git_credential(&target, a).await;
                }
                let (default_branch, branches) = parse_ls_remote_output(&stdout);
                Ok(RemoteProbeResult {
                    reachable: true,
                    default_branch,
                    branches,
                    latency_ms,
                    error_kind: None,
                    error_message: None,
                })
            }
            Err(tagged_err) => {
                let latency_ms = started.elapsed().as_millis() as u64;
                let (kind, clean_msg) = decode_tagged_error(&tagged_err);
                Ok(RemoteProbeResult {
                    reachable: false,
                    default_branch: None,
                    branches: Vec::new(),
                    latency_ms,
                    error_kind: Some(kind.unwrap_or_else(|| classify_remote_error(&clean_msg))),
                    error_message: Some(clean_msg),
                })
            }
        }
    }

    pub fn resolve_clone_candidate(&self, parent_dir: &str, folder_name: &str) -> Option<PathBuf> {
        let parent_trimmed = parent_dir.trim();
        let folder_trimmed = folder_name.trim();
        if parent_trimmed.is_empty() || !validate_folder_name(folder_trimmed) {
            return None;
        }
        let parent = Path::new(parent_trimmed);
        let base = std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
        Some(base.join(folder_trimmed))
    }

    pub fn check_clone_path(
        &self,
        parent_dir: &str,
        folder_name: &str,
        existing_repo_id: Option<String>,
    ) -> ClonePathCheck {
        let parent_trimmed = parent_dir.trim();
        let folder_trimmed = folder_name.trim();
        if parent_trimmed.is_empty()
            || parent_trimmed.starts_with('-')
            || !validate_folder_name(folder_trimmed)
        {
            return ClonePathCheck {
                target_path: String::new(),
                status: "invalid".to_string(),
                existing_repo_id: None,
            };
        }

        let parent = Path::new(parent_trimmed);
        if !parent.exists() || !parent.is_dir() {
            return ClonePathCheck {
                target_path: parent.join(folder_trimmed).to_string_lossy().into_owned(),
                status: "parent-missing".to_string(),
                existing_repo_id: None,
            };
        }

        let canon_parent = std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
        let target = canon_parent.join(folder_trimmed);
        let target_str = target.to_string_lossy().into_owned();

        if !target.exists() {
            return ClonePathCheck {
                target_path: target_str,
                status: "available".to_string(),
                existing_repo_id: None,
            };
        }

        if !target.is_dir() {
            return ClonePathCheck {
                target_path: target_str,
                status: "not-a-dir".to_string(),
                existing_repo_id: None,
            };
        }

        let is_non_empty = std::fs::read_dir(&target)
            .map(|mut entries| entries.next().is_some())
            .unwrap_or(true);

        ClonePathCheck {
            target_path: target_str,
            status: if is_non_empty {
                "non-empty".to_string()
            } else {
                "empty-dir".to_string()
            },
            existing_repo_id,
        }
    }

    pub fn resolve_default_clone_dir(&self, stored: Option<String>) -> Option<String> {
        if let Some(dir) = stored {
            let trimmed = dir.trim();
            if !trimmed.is_empty() && Path::new(trimmed).is_dir() {
                return Some(trimmed.to_string());
            }
        }

        let home = env::var_os("HOME")
            .or_else(|| env::var_os("USERPROFILE"))
            .map(PathBuf::from)?;
        let docs = home.join("Documents");
        if docs.is_dir() {
            return Some(docs.to_string_lossy().into_owned());
        }
        if home.is_dir() {
            return Some(home.to_string_lossy().into_owned());
        }
        None
    }

    pub fn prepare_clone(&self, request: CloneRepoRequest) -> Result<PreparedClone, String> {
        let locale = self.locale.current();
        let url = request.url.trim().to_string();
        if !validate_remote_url(&url) {
            return Err(encode_tagged_error(
                RemoteErrorKind::InvalidInput,
                pick(locale, "非法的远程仓库地址", "Invalid remote URL"),
            ));
        }

        let parent_trimmed = request.parent_dir.trim();
        let folder_trimmed = request.folder_name.trim();
        if parent_trimmed.is_empty() || !validate_folder_name(folder_trimmed) {
            return Err(pick(
                locale,
                "请填写合法的保存位置与文件夹名称",
                "Please provide a valid save directory and folder name",
            )
            .to_string());
        }

        let parent = Path::new(parent_trimmed);
        if !parent.exists() || !parent.is_dir() {
            return Err(pick(
                locale,
                "本地保存位置不存在，请重新选择目录",
                "Local save directory does not exist",
            )
            .to_string());
        }

        let branch = request
            .branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        if let Some(ref b) = branch {
            if !validate_branch_name(b) {
                return Err(pick(locale, "非法的目标分支名称", "Invalid target branch name").to_string());
            }
        }

        let canon_parent = std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
        let target_path = canon_parent.join(folder_trimmed);
        let dir_existed_before = target_path.exists();

        if dir_existed_before {
            if !target_path.is_dir() {
                return Err(pick(
                    locale,
                    "目标路径已存在且不是目录",
                    "Target path exists and is not a directory",
                )
                .to_string());
            }
            let non_empty = std::fs::read_dir(&target_path)
                .map_err(|err| match locale {
                    AppLocale::ZhCn => format!("检查目标目录失败: {err}"),
                    AppLocale::En => format!("Failed to inspect target directory: {err}"),
                })?
                .next()
                .is_some();
            if non_empty {
                return Err(pick(
                    locale,
                    "目标文件夹非空，请换用新的文件夹名称",
                    "Target folder is not empty; choose a different folder name",
                )
                .to_string());
            }
        }

        Ok(PreparedClone {
            task_id: uuid::Uuid::new_v4().to_string(),
            url,
            parent_dir_canon: canon_parent.to_string_lossy().into_owned(),
            target_path_str: target_path.to_string_lossy().into_owned(),
            target_path,
            dir_existed_before,
            branch,
            depth: request.depth.filter(|&d| d > 0),
            recurse_submodules: request.recurse_submodules,
            group_id: request
                .group_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
        })
    }

    pub async fn run_clone_process<F>(
        &self,
        prepared: &PreparedClone,
        auth: Option<&RemoteAuthInput>,
        mut cancel_rx: oneshot::Receiver<()>,
        mut emit: F,
    ) -> Result<(), (RemoteErrorKind, String)>
    where
        F: FnMut(CloneProgressPayload),
    {
        let locale = self.locale.current();
        let askpass_guard = match auth {
            Some(a) => Some(AskpassGuard::create(a).map_err(|e| (RemoteErrorKind::InvalidInput, e))?),
            None => None,
        };

        let mut cmd = Command::new("git");
        cmd.arg("-c").arg("core.quotepath=false");
        if askpass_guard.is_some() {
            cmd.arg("-c").arg("credential.helper=");
        }
        cmd.arg("clone").arg("--progress");
        if let Some(ref b) = prepared.branch {
            cmd.arg("--branch").arg(b);
        }
        if let Some(d) = prepared.depth {
            cmd.arg("--depth").arg(d.to_string());
        }
        if prepared.recurse_submodules {
            cmd.arg("--recurse-submodules");
        }
        cmd.arg("--")
            .arg(&prepared.url)
            .arg(&prepared.target_path_str);

        cmd.env("GIT_TERMINAL_PROMPT", "0");
        cmd.env("LC_MESSAGES", "C");
        if let Some(ref guard) = askpass_guard {
            for (k, v) in guard.env_vars() {
                cmd.env(k, v);
            }
        }
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::null());
        cmd.stderr(Stdio::piped());

        let mut child = cmd.spawn().map_err(|err| {
            let msg = if err.kind() == std::io::ErrorKind::NotFound {
                pick(
                    locale,
                    "未在本机 PATH 中找到 git 可执行文件",
                    "git executable not found in PATH",
                )
                .to_string()
            } else {
                match locale {
                    AppLocale::ZhCn => format!("启动 git clone 失败: {err}"),
                    AppLocale::En => format!("Failed to spawn git clone: {err}"),
                }
            };
            (RemoteErrorKind::Unknown, msg)
        })?;

        emit(CloneProgressPayload {
            task_id: prepared.task_id.clone(),
            phase: "starting".to_string(),
            percent: None,
            message: pick(locale, "正在连接远程仓库…", "Connecting to remote repository…")
                .to_string(),
            error_kind: None,
            repo: None,
        });

        let mut stderr = child.stderr.take().ok_or_else(|| {
            (
                RemoteErrorKind::Unknown,
                pick(locale, "无法读取克隆进程输出", "Failed to capture clone output").to_string(),
            )
        })?;

        let mut buf = [0u8; 4096];
        let mut pending: Vec<u8> = Vec::new();
        let mut recent_lines: std::collections::VecDeque<String> =
            std::collections::VecDeque::with_capacity(32);
        let mut last_phase = "starting".to_string();
        let mut last_percent: Option<u8> = None;
        let mut last_emit = Instant::now();
        let mut pending_emit: Option<(String, Option<u8>, String)> = None;

        let cleanup_new_dir = |prepared: &PreparedClone| {
            if !prepared.dir_existed_before && prepared.target_path.exists() {
                let _ = std::fs::remove_dir_all(&prepared.target_path);
            }
        };

        let mut process_segment = |segment: &[u8]| {
            let text = String::from_utf8_lossy(segment).trim().to_string();
            if text.is_empty() {
                return;
            }
            if recent_lines.len() >= 32 {
                recent_lines.pop_front();
            }
            recent_lines.push_back(text.clone());

            if let Some((phase, pct, clean_msg)) = parse_clone_progress_line(&text) {
                let phase_changed = phase != last_phase;
                last_phase = phase.clone();
                if phase_changed || pct.is_some() {
                    last_percent = pct;
                }
                pending_emit = Some((phase, last_percent, clean_msg));
                if phase_changed || last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
                    if let Some((p, pc, msg)) = pending_emit.take() {
                        emit(CloneProgressPayload {
                            task_id: prepared.task_id.clone(),
                            phase: p,
                            percent: pc,
                            message: msg,
                            error_kind: None,
                            repo: None,
                        });
                        last_emit = Instant::now();
                    }
                }
            }
        };

        loop {
            let stall_sleep = tokio::time::sleep(GIT_CLONE_STALL_TIMEOUT);
            tokio::pin!(stall_sleep);

            tokio::select! {
                _ = &mut cancel_rx => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    cleanup_new_dir(prepared);
                    return Err((
                        RemoteErrorKind::Cancelled,
                        pick(locale, "已取消克隆", "Clone cancelled").to_string(),
                    ));
                }
                () = &mut stall_sleep => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    cleanup_new_dir(prepared);
                    return Err((
                        RemoteErrorKind::NetworkError,
                        pick(
                            locale,
                            "克隆长时间无响应已超时，请检查网络连接",
                            "Clone timed out with no progress; check network connection",
                        )
                        .to_string(),
                    ));
                }
                read_res = stderr.read(&mut buf) => {
                    match read_res {
                        Ok(0) => {
                            if !pending.is_empty() {
                                process_segment(&pending);
                                pending.clear();
                            }
                            if let Some((p, pc, msg)) = pending_emit.take() {
                                emit(CloneProgressPayload {
                                    task_id: prepared.task_id.clone(),
                                    phase: p,
                                    percent: pc,
                                    message: msg,
                                    error_kind: None,
                                    repo: None,
                                });
                            }
                            break;
                        }
                        Ok(n) => {
                            pending.extend_from_slice(&buf[..n]);
                            let mut start = 0;
                            for idx in 0..pending.len() {
                                if pending[idx] == b'\r' || pending[idx] == b'\n' {
                                    process_segment(&pending[start..idx]);
                                    start = idx + 1;
                                }
                            }
                            if start > 0 {
                                pending.drain(..start);
                            }
                        }
                        Err(err) => {
                            let _ = child.kill().await;
                            let _ = child.wait().await;
                            cleanup_new_dir(prepared);
                            return Err((
                                RemoteErrorKind::Unknown,
                                redact_url_credentials(&err.to_string()),
                            ));
                        }
                    }
                }
            }
        }

        let wait_sleep = tokio::time::sleep(GIT_CLONE_STALL_TIMEOUT);
        tokio::pin!(wait_sleep);

        let status = tokio::select! {
            _ = &mut cancel_rx => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                cleanup_new_dir(prepared);
                return Err((
                    RemoteErrorKind::Cancelled,
                    pick(locale, "已取消克隆", "Clone cancelled").to_string(),
                ));
            }
            () = &mut wait_sleep => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                cleanup_new_dir(prepared);
                return Err((
                    RemoteErrorKind::NetworkError,
                    pick(locale, "等待克隆完成超时", "Timed out waiting for clone to finish").to_string(),
                ));
            }
            res = child.wait() => {
                res.map_err(|err| {
                    cleanup_new_dir(prepared);
                    (RemoteErrorKind::Unknown, redact_url_credentials(&err.to_string()))
                })?
            }
        };

        drop(askpass_guard);

        if !status.success() {
            cleanup_new_dir(prepared);
            let combined = recent_lines.into_iter().collect::<Vec<_>>().join("\n");
            let redacted = redact_url_credentials(&combined);
            let kind = classify_remote_error(&redacted);
            let msg = if redacted.trim().is_empty() {
                pick(locale, "克隆远程仓库失败", "Failed to clone remote repository").to_string()
            } else {
                redacted
            };
            return Err((kind, msg));
        }

        if let Some(a) = auth.filter(|a| a.save_to_keychain) {
            self.approve_git_credential(&prepared.url, a).await;
        }

        Ok(())
    }

    pub async fn approve_git_credential(&self, url: &str, auth: &RemoteAuthInput) {
        if !auth.save_to_keychain || auth.secret.is_empty() {
            return;
        }
        if auth.username.chars().any(|c| c == '\r' || c == '\n' || c == '\0')
            || auth.secret.chars().any(|c| c == '\r' || c == '\n' || c == '\0')
        {
            return;
        }
        let Some((protocol, host)) = extract_http_credential_target(url) else {
            return;
        };
        let payload = format!(
            "protocol={protocol}\nhost={host}\nusername={}\npassword={}\n\n",
            auth.username, auth.secret
        );
        let _ = self
            .run_git_output_with_options(
                &["credential", "approve"],
                GitExecOptions {
                    stdin_bytes: Some(payload.as_bytes()),
                    limit: GIT_PROBE_TIMEOUT,
                    ..Default::default()
                },
            )
            .await;
    }

    async fn resolve_remote_url(&self, repo_path: &Path, remote_name: &str) -> Option<String> {
        self.run_git(
            Some(repo_path),
            &["remote", "get-url", "--", remote_name],
            GIT_PROBE_TIMEOUT,
        )
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    }

    async fn maybe_approve_remote_auth(
        &self,
        repo_path: &Path,
        remote_name: &str,
        auth: Option<&RemoteAuthInput>,
    ) {
        if let Some(a) = auth.filter(|a| a.save_to_keychain) {
            if let Some(url) = self.resolve_remote_url(repo_path, remote_name).await {
                self.approve_git_credential(&url, a).await;
            }
        }
    }

    async fn run_git_remote_text(
        &self,
        cwd: Option<&Path>,
        args: &[&str],
        auth: Option<&RemoteAuthInput>,
        limit: Duration,
    ) -> Result<String, String> {
        let locale = self.locale.current();
        let guard = match auth {
            Some(a) => Some(AskpassGuard::create(a)?),
            None => None,
        };
        let mut envs = guard.as_ref().map(AskpassGuard::env_vars).unwrap_or_default();
        envs.push(("LC_MESSAGES".to_string(), "C".to_string()));
        envs.push(("GIT_EDITOR".to_string(), "true".to_string()));
        envs.push(("GIT_SEQUENCE_EDITOR".to_string(), "true".to_string()));

        let output = self
            .run_git_output_with_options(
                args,
                GitExecOptions {
                    cwd,
                    bypass_credential_helper: guard.is_some(),
                    extra_env: &envs,
                    limit,
                    ..Default::default()
                },
            )
            .await?;
        drop(guard);

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            let raw_msg = if detail.is_empty() {
                pick(locale, "Git 命令执行失败", "Git command failed")
            } else {
                &detail
            };
            let kind = classify_remote_error(raw_msg);
            return Err(encode_tagged_error(kind, raw_msg));
        }

        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    async fn resolve_default_remote(&self, repo_path: &Path) -> Result<String, String> {
        let locale = self.locale.current();
        let remotes = self.list_remotes(repo_path).await?;
        default_remote_name(&remotes, locale)
    }

    async fn list_remotes(&self, repo_path: &Path) -> Result<Vec<String>, String> {
        let bytes = self
            .run_git_raw_no_locks(Some(repo_path), &["remote"], GIT_PROBE_TIMEOUT)
            .await?;
        let raw = String::from_utf8_lossy(&bytes);
        Ok(raw
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(ToString::to_string)
            .collect())
    }

    async fn remote_refs_snapshot(&self, repo_path: &Path) -> Option<Vec<u8>> {
        self.run_git_raw_no_locks(
            Some(repo_path),
            &[
                "for-each-ref",
                "--format=%(refname)%00%(objectname)",
                "refs/remotes",
                "refs/tags",
            ],
            GIT_PROBE_TIMEOUT,
        )
        .await
        .ok()
    }

    /// 后台静默获取远程更新（不触发交互式认证提示，保留本机已保存凭据）：
    /// 若远端引用发生变化返回 `true`；无远端、无变化或静默失败返回 `false`。
    pub async fn fetch_unattended_if_changed(&self, repo_path: &Path) -> bool {
        if !repo_path.is_dir() {
            return false;
        }
        let Ok(remotes) = self.list_remotes(repo_path).await else {
            return false;
        };
        if remotes.is_empty() {
            return false;
        }

        let before = self.remote_refs_snapshot(repo_path).await;
        let envs = [
            ("GIT_TERMINAL_PROMPT".to_string(), "0".to_string()),
            ("GIT_ASKPASS".to_string(), String::new()),
            ("SSH_ASKPASS".to_string(), String::new()),
            ("GCM_INTERACTIVE".to_string(), "never".to_string()),
            ("SSH_ASKPASS_REQUIRE".to_string(), "never".to_string()),
            ("LC_MESSAGES".to_string(), "C".to_string()),
        ];

        let Ok(output) = self
            .run_git_output_with_options(
                &["-c", "core.askPass=", "fetch", "--all", "--prune"],
                GitExecOptions {
                    cwd: Some(repo_path),
                    extra_env: &envs,
                    limit: Duration::from_secs(30),
                    ..Default::default()
                },
            )
            .await
        else {
            return false;
        };

        if !output.status.success() {
            return false;
        }

        let after = self.remote_refs_snapshot(repo_path).await;
        match (before, after) {
            (Some(prev), Some(next)) => prev != next,
            (None, Some(next)) => !next.is_empty(),
            _ => false,
        }
    }

    async fn ensure_has_remote(&self, repo_path: &Path) -> Result<(), String> {
        let locale = self.locale.current();
        if self.list_remotes(repo_path).await?.is_empty() {
            return Err(pick(
                locale,
                "当前仓库未配置远程仓库",
                "No remote repository configured",
            )
            .to_string());
        }
        Ok(())
    }

    async fn read_head_file(&self, repo_path: &Path, name: &str) -> Option<String> {
        let bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--verify", "--quiet", name],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .ok()?;
        let val = String::from_utf8_lossy(&bytes).trim().to_string();
        if val.is_empty() {
            None
        } else {
            Some(val)
        }
    }

    async fn read_merge_msg_file(&self, repo_path: &Path) -> Option<String> {
        let path_bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--git-path", "MERGE_MSG"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .ok()?;
        let raw_path = String::from_utf8_lossy(&path_bytes).trim().to_string();
        if raw_path.is_empty() {
            return None;
        }
        let msg_path = {
            let p = PathBuf::from(&raw_path);
            if p.is_absolute() {
                p
            } else {
                repo_path.join(p)
            }
        };
        std::fs::read_to_string(&msg_path)
            .ok()
            .and_then(|text| clean_git_commit_msg_text(&text))
    }

    async fn read_git_dir_path(&self, repo_path: &Path) -> Option<PathBuf> {
        let bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--git-dir"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .ok()?;
        let raw = String::from_utf8_lossy(&bytes).trim().to_string();
        if raw.is_empty() {
            return None;
        }
        let path = PathBuf::from(&raw);
        Some(if path.is_absolute() {
            path
        } else {
            repo_path.join(path)
        })
    }

    async fn read_in_progress_operation(&self, repo_path: &Path) -> Option<InProgressOperation> {
        let (git_dir, rebase_head, merge_head, cherry_head, revert_head) = tokio::join!(
            self.read_git_dir_path(repo_path),
            self.read_head_file(repo_path, "REBASE_HEAD"),
            self.read_head_file(repo_path, "MERGE_HEAD"),
            self.read_head_file(repo_path, "CHERRY_PICK_HEAD"),
            self.read_head_file(repo_path, "REVERT_HEAD"),
        );

        if let Some(dir) = git_dir {
            if let Some((mut progress, msg)) =
                read_rebase_progress_from_git_dir(&dir, rebase_head.as_deref())
            {
                if progress.current_subject.is_none() {
                    if let Some(ref sha) = progress.current_commit {
                        if let Ok(bytes) = self
                            .run_git_raw_no_locks(
                                Some(repo_path),
                                &["log", "-1", "--format=%s", sha],
                                GIT_PROBE_TIMEOUT,
                            )
                            .await
                        {
                            let subject = String::from_utf8_lossy(&bytes).trim().to_string();
                            if !subject.is_empty() {
                                progress.current_subject = Some(subject);
                            }
                        }
                    }
                }
                let head = progress
                    .current_commit
                    .clone()
                    .unwrap_or_else(|| progress.onto.clone());
                let message = msg.or_else(|| progress.current_subject.clone());
                return Some(InProgressOperation {
                    kind: "rebase".to_string(),
                    head,
                    message,
                    rebase_progress: Some(progress),
                });
            }
        }

        let (kind, head) = if let Some(h) = merge_head {
            ("merge".to_string(), h)
        } else if let Some(h) = cherry_head {
            ("cherry-pick".to_string(), h)
        } else {
            ("revert".to_string(), revert_head?)
        };

        let message = self.read_merge_msg_file(repo_path).await;
        Some(InProgressOperation {
            kind,
            head,
            message,
            rebase_progress: None,
        })
    }

    async fn is_commit_pushed(&self, repo_path: &Path, commit_ref: &str) -> bool {
        let Ok(bytes) = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["branch", "-r", "--contains", commit_ref],
                GIT_PROBE_TIMEOUT,
            )
            .await
        else {
            return false;
        };
        !String::from_utf8_lossy(&bytes).trim().is_empty()
    }

    async fn read_head_commit_info(
        &self,
        repo_path: &Path,
        is_initial_commit: bool,
    ) -> Option<HeadCommitInfo> {
        if is_initial_commit {
            return None;
        }
        let (log_res, pushed) = tokio::join!(
            self.run_git_raw_no_locks(
                Some(repo_path),
                &["log", "-1", "--format=%H%x1f%h%x1f%P%x1f%ct%x1f%s%x1f%b", "HEAD"],
                GIT_PROBE_TIMEOUT,
            ),
            self.is_commit_pushed(repo_path, "HEAD"),
        );
        let bytes = log_res.ok()?;
        let raw = String::from_utf8_lossy(&bytes);
        parse_head_commit_output(&raw, pushed)
    }

    async fn ensure_ready_for_head_rewrite(&self, repo_path: &Path) -> Result<(), String> {
        let locale = self.locale.current();
        if self.read_in_progress_operation(repo_path).await.is_some() {
            return Err(pick(
                locale,
                "当前存在未完成的合并、变基、拣选或还原操作，请先完成或中止",
                "Another merge, rebase, cherry-pick, or revert operation is in progress",
            )
            .to_string());
        }
        if self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--verify", "--quiet", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .is_err()
        {
            return Err(pick(
                locale,
                "当前分支尚无提交记录",
                "Current branch has no commits yet",
            )
            .to_string());
        }
        if self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["symbolic-ref", "--quiet", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .is_err()
        {
            return Err(pick(
                locale,
                "当前处于分离头指针状态，请先切回本地分支再执行此操作",
                "HEAD is detached; switch to a local branch before rewriting history",
            )
            .to_string());
        }
        Ok(())
    }

    async fn ensure_ready_for_commit_transfer(&self, repo_path: &Path) -> Result<(), String> {
        let locale = self.locale.current();
        let status = self.status(repo_path).await?;
        if status.in_progress_op.is_some() {
            return Err(pick(
                locale,
                "当前存在未完成的合并、变基、拣选或还原操作，请先完成或中止",
                "Another merge, rebase, cherry-pick, or revert operation is in progress",
            )
            .to_string());
        }
        if status.is_detached {
            return Err(pick(
                locale,
                "当前处于分离头指针状态，请先切回本地分支再执行此操作",
                "HEAD is detached; switch to a local branch first",
            )
            .to_string());
        }
        if status.is_initial_commit {
            return Err(pick(
                locale,
                "当前分支尚无初始提交，请先完成首次提交",
                "Current branch has no commits yet",
            )
            .to_string());
        }
        if count_changed_paths(&status) > 0 {
            return Err(pick(
                locale,
                "工作区存在未提交变更，请先提交或储藏后再执行",
                "Working tree has uncommitted changes; commit or stash them first",
            )
            .to_string());
        }
        Ok(())
    }

    async fn read_commit_parent_count(
        &self,
        repo_path: &Path,
        hash: &str,
    ) -> Result<u32, String> {
        let locale = self.locale.current();
        let target_arg = format!("{hash}^{{commit}}");
        let bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["log", "-1", "--format=%P", &target_arg],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .map_err(|_| pick(locale, "未找到指定的目标提交", "Target commit not found").to_string())?;
        let line = String::from_utf8_lossy(&bytes);
        Ok(line.split_whitespace().count() as u32)
    }

    // Git 裸引用优先匹配标签。界面选择标签时传入 refs/tags/...，同名短引用代表分支。
    async fn branch_revision(&self, repo_path: &Path, name: &str) -> Result<String, String> {
        if name == "HEAD"
            || name.starts_with("refs/")
            || (name.len() >= 40 && validate_commit_hash(name))
        {
            return Ok(name.to_string());
        }
        let branch = format!("refs/heads/{name}");
        let remote = format!("refs/remotes/{name}");
        let tag = format!("refs/tags/{name}");
        // Git 还会先尝试 refs/<name>，例如 tags/v1 可能是分支名，也可能指向标签 v1。
        let shorthand = format!("refs/{name}");
        let mut args = vec!["for-each-ref", "--format=%(refname)", &branch, &remote, &tag];
        if name.contains('/') || name == "stash" {
            args.push(&shorthand);
        }
        let refs = self
            .run_git_raw_no_locks(Some(repo_path), &args, GIT_PROBE_TIMEOUT)
            .await?;
        let refs = String::from_utf8_lossy(&refs);
        if refs.lines().any(|r| r == tag || r == shorthand) {
            if refs.lines().any(|r| r == branch) {
                return Ok(branch);
            }
            if refs.lines().any(|r| r == remote) {
                return Ok(remote);
            }
        }
        Ok(name.to_string())
    }

    async fn current_branch(&self, repo_path: &Path) -> Option<String> {
        // 同名标签会让 symbolic-ref --short 把 main 写成 heads/main，影响主分支保护。
        let head = self
            .run_git(
                Some(repo_path),
                &["symbolic-ref", "--quiet", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .ok()?;
        head.trim().strip_prefix("refs/heads/").map(str::to_string)
    }

    async fn resolve_head_label(&self, repo_root: &Path) -> (String, bool) {
        if let Some(branch) = self.current_branch(repo_root).await {
            return (branch, false);
        }
        match self
            .run_git(
                Some(repo_root),
                &["rev-parse", "--short", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
        {
            Ok(hash) if !hash.trim().is_empty() => (hash.trim().to_string(), true),
            _ => ("HEAD".to_string(), false),
        }
    }

    pub(super) fn check_repo_root(&self, repo_path: &Path) -> Result<(), (RepoErrorKind, String)> {
        let locale = self.locale.current();
        if !repo_path.exists() || !repo_path.is_dir() {
            return Err((
                RepoErrorKind::Missing,
                pick(
                    locale,
                    "仓库目录不存在或不可访问",
                    "Repository directory does not exist or is inaccessible",
                )
                .to_string(),
            ));
        }
        if std::fs::symlink_metadata(repo_path.join(".git")).is_err() {
            return Err((
                RepoErrorKind::NotGit,
                pick(
                    locale,
                    "该目录已不再是有效的 Git 仓库",
                    "This directory is no longer a valid Git repository",
                )
                .to_string(),
            ));
        }
        Ok(())
    }

    pub(super) fn ensure_repo_root(&self, repo_path: &Path) -> Result<(), String> {
        self.check_repo_root(repo_path)
            .map_err(|(kind, msg)| encode_repo_error(kind, &msg))
    }

    fn classify_repo_git_error(&self, repo_path: &Path, err: String) -> (RepoErrorKind, String) {
        let locale = self.locale.current();
        if !repo_path.exists() || !repo_path.is_dir() {
            return (
                RepoErrorKind::Missing,
                pick(
                    locale,
                    "仓库目录不存在或不可访问",
                    "Repository directory does not exist or is inaccessible",
                )
                .to_string(),
            );
        }
        if err.to_ascii_lowercase().contains("not a git repository") {
            return (
                RepoErrorKind::NotGit,
                pick(
                    locale,
                    "该目录已不再是有效的 Git 仓库",
                    "This directory is no longer a valid Git repository",
                )
                .to_string(),
            );
        }
        (RepoErrorKind::Other, err)
    }

    pub(super) fn ensure_repo_dir(&self, repo_path: &Path) -> Result<(), String> {
        let locale = self.locale.current();
        if !repo_path.exists() || !repo_path.is_dir() {
            let msg = pick(
                locale,
                "仓库目录不存在或不可访问",
                "Repository directory does not exist or is inaccessible",
            );
            return Err(encode_repo_error(RepoErrorKind::Missing, msg));
        }
        Ok(())
    }

    /// 单文件恢复不能让 Git 把同名目录当作递归路径。查询失败也不能视作已删除。
    async fn has_restore_blob(
        &self,
        repo_path: &Path,
        revision: &str,
        file_path: &str,
    ) -> Result<bool, String> {
        let entry = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["--literal-pathspecs", "ls-tree", "-z", revision, "--", file_path],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        if entry.is_empty() {
            return Ok(false);
        }
        if entry.split(|&b| b == b' ').nth(1) != Some(b"blob") {
            return Err(pick(
                self.locale.current(),
                "所选版本中的路径不是文件",
                "Path is not a file in the selected revision",
            )
            .to_string());
        }
        Ok(true)
    }

    /// Git 可能为还原单个文件移除同名目录或替换上级文件，先检查实际目录项。
    fn check_file_restore_target(&self, repo_path: &Path, file_path: &str) -> Result<(), String> {
        self.validate_repo_relative_path(file_path)?;
        let target = Path::new(file_path);
        for path in target.ancestors().take_while(|path| !path.as_os_str().is_empty()) {
            match repo_path.join(path).symlink_metadata() {
                Ok(meta) if path == target && !meta.is_dir() => {}
                Ok(meta) if path != target && meta.is_dir() => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                _ => {
                    return Err(pick(
                        self.locale.current(),
                        "文件路径与目录冲突，已取消操作",
                        "File and directory paths conflict. Operation cancelled.",
                    )
                    .to_string());
                }
            }
        }
        Ok(())
    }

    fn validate_repo_relative_path(&self, rel_path: &str) -> Result<(), String> {
        let locale = self.locale.current();
        let rel = Path::new(rel_path);
        if rel_path.is_empty() || rel.is_absolute() {
            return Err(pick(
                locale,
                "非法的文件相对路径",
                "Invalid relative file path",
            )
            .to_string());
        }

        for comp in rel.components() {
            match comp {
                Component::Normal(seg) => {
                    if seg == ".git" {
                        return Err(pick(
                            locale,
                            "拒绝访问仓库元数据目录",
                            "Access to .git directory is forbidden",
                        )
                        .to_string());
                    }
                }
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(pick(
                        locale,
                        "不允许跨出仓库目录的路径",
                        "Path traversal outside repository root is forbidden",
                    )
                    .to_string());
                }
            }
        }

        Ok(())
    }

    pub(super) fn resolve_safe_repo_subpath(
        &self,
        repo_path: &Path,
        rel_path: &str,
    ) -> Result<PathBuf, String> {
        self.validate_repo_relative_path(rel_path)?;
        let locale = self.locale.current();
        let rel = Path::new(rel_path);
        let canonical_root = std::fs::canonicalize(repo_path).map_err(|err| match locale {
            AppLocale::ZhCn => format!("解析仓库路径失败: {err}"),
            AppLocale::En => format!("Failed to canonicalize repository path: {err}"),
        })?;
        let joined = canonical_root.join(rel);

        if joined.exists() {
            let canonical_target = std::fs::canonicalize(&joined).map_err(|err| match locale {
                AppLocale::ZhCn => format!("解析目标路径失败: {err}"),
                AppLocale::En => format!("Failed to canonicalize target path: {err}"),
            })?;
            if !canonical_target.starts_with(&canonical_root) {
                return Err(pick(
                    locale,
                    "目标路径超出仓库根目录范围",
                    "Target path escapes repository root",
                )
                .to_string());
            }
            return Ok(canonical_target);
        }

        Ok(joined)
    }

    async fn run_git(
        &self,
        cwd: Option<&Path>,
        args: &[&str],
        limit: Duration,
    ) -> Result<String, String> {
        let bytes = self.run_git_raw(cwd, args, None, limit).await?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    pub(super) async fn run_git_raw(
        &self,
        cwd: Option<&Path>,
        args: &[&str],
        stdin_bytes: Option<&[u8]>,
        limit: Duration,
    ) -> Result<Vec<u8>, String> {
        self.run_git_raw_inner(cwd, false, args, stdin_bytes, limit)
            .await
    }

    pub(super) async fn run_git_raw_no_locks(
        &self,
        cwd: Option<&Path>,
        args: &[&str],
        limit: Duration,
    ) -> Result<Vec<u8>, String> {
        self.run_git_raw_inner(cwd, true, args, None, limit).await
    }

    pub(super) async fn run_git_raw_bounded(
        &self,
        cwd: Option<&Path>,
        no_optional_locks: bool,
        args: &[&str],
        limit: Duration,
        max_stdout_bytes: usize,
    ) -> Result<BoundedGitStdout, String> {
        const MAX_BOUNDED_STDERR_BYTES: usize = 64 * 1024;
        enum BoundedReadErr {
            Exceeded(usize),
            Io(String),
        }

        let locale = self.locale.current();
        let mut cmd = Command::new("git");
        cmd.arg("-c").arg("core.quotepath=false");
        if no_optional_locks {
            cmd.arg("--no-optional-locks");
        }
        cmd.args(args);
        cmd.env("GIT_TERMINAL_PROMPT", "0");
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());
        cmd.stdin(Stdio::null());
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }

        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                pick(
                    locale,
                    "未在本机 PATH 中找到 git 可执行文件",
                    "git executable not found in PATH",
                )
                .to_string()
            } else {
                match locale {
                    AppLocale::ZhCn => format!("启动 git 失败: {err}"),
                    AppLocale::En => format!("Failed to spawn git: {err}"),
                }
            }
        })?;

        let mut stdout = child.stdout.take().ok_or_else(|| {
            pick(locale, "无法捕获 Git 输出流", "Failed to capture git stdout").to_string()
        })?;
        let mut stderr = child.stderr.take().ok_or_else(|| {
            pick(locale, "无法捕获 Git 错误流", "Failed to capture git stderr").to_string()
        })?;

        let read_stdout = async {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 16 * 1024];
            loop {
                let n = stdout.read(&mut chunk).await.map_err(|err| {
                    BoundedReadErr::Io(match locale {
                        AppLocale::ZhCn => format!("读取 Git 输出失败: {err}"),
                        AppLocale::En => format!("Failed to read git stdout: {err}"),
                    })
                })?;
                if n == 0 {
                    break;
                }
                let next_len = buf.len().saturating_add(n);
                if next_len > max_stdout_bytes {
                    return Err(BoundedReadErr::Exceeded(next_len));
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            Ok(buf)
        };

        let read_stderr = async {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let n = stderr.read(&mut chunk).await.map_err(|err| {
                    BoundedReadErr::Io(match locale {
                        AppLocale::ZhCn => format!("读取 Git 错误输出失败: {err}"),
                        AppLocale::En => format!("Failed to read git stderr: {err}"),
                    })
                })?;
                if n == 0 {
                    break;
                }
                if buf.len() < MAX_BOUNDED_STDERR_BYTES {
                    let keep = n.min(MAX_BOUNDED_STDERR_BYTES - buf.len());
                    buf.extend_from_slice(&chunk[..keep]);
                }
            }
            Ok(buf)
        };

        let (stdout_bytes, stderr_bytes) = match timeout(limit, async {
            tokio::try_join!(read_stdout, read_stderr)
        })
        .await
        {
            Ok(Ok(pair)) => pair,
            Ok(Err(BoundedReadErr::Exceeded(total))) => {
                let _ = child.start_kill();
                let _ = child.wait().await;
                return Ok(BoundedGitStdout::ExceededLimit(total));
            }
            Ok(Err(BoundedReadErr::Io(msg))) => {
                let _ = child.start_kill();
                let _ = child.wait().await;
                return Err(msg);
            }
            Err(_) => {
                let _ = child.start_kill();
                let _ = child.wait().await;
                return Err(pick(
                    locale,
                    "执行 Git 命令超时，请稍后重试",
                    "Git command timed out",
                )
                .to_string());
            }
        };

        let status = timeout(limit, child.wait())
            .await
            .map_err(|_| {
                let _ = child.start_kill();
                pick(
                    locale,
                    "执行 Git 命令超时，请稍后重试",
                    "Git command timed out",
                )
                .to_string()
            })?
            .map_err(|err| match locale {
                AppLocale::ZhCn => format!("等待 git 进程失败: {err}"),
                AppLocale::En => format!("Failed waiting on git process: {err}"),
            })?;

        if !status.success() {
            let stderr_text = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
            let stdout_text = String::from_utf8_lossy(&stdout_bytes).trim().to_string();
            let detail = if !stderr_text.is_empty() {
                stderr_text
            } else {
                stdout_text
            };
            return Err(if detail.is_empty() {
                pick(locale, "Git 命令执行失败", "Git command failed").to_string()
            } else {
                detail
            });
        }

        Ok(BoundedGitStdout::Complete(stdout_bytes))
    }

    async fn run_git_raw_inner(
        &self,
        cwd: Option<&Path>,
        no_optional_locks: bool,
        args: &[&str],
        stdin_bytes: Option<&[u8]>,
        limit: Duration,
    ) -> Result<Vec<u8>, String> {
        let locale = self.locale.current();
        let output = self
            .run_git_output_inner(cwd, no_optional_locks, args, stdin_bytes, limit)
            .await?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            return Err(if detail.is_empty() {
                pick(locale, "Git 命令执行失败", "Git command failed").to_string()
            } else {
                detail
            });
        }

        Ok(output.stdout)
    }

    async fn run_git_output_inner(
        &self,
        cwd: Option<&Path>,
        no_optional_locks: bool,
        args: &[&str],
        stdin_bytes: Option<&[u8]>,
        limit: Duration,
    ) -> Result<std::process::Output, String> {
        self.run_git_output_with_options(
            args,
            GitExecOptions {
                cwd,
                no_optional_locks,
                stdin_bytes,
                limit,
                ..Default::default()
            },
        )
        .await
    }

    async fn run_git_output_with_options(
        &self,
        args: &[&str],
        opts: GitExecOptions<'_>,
    ) -> Result<std::process::Output, String> {
        let locale = self.locale.current();
        let mut cmd = Command::new("git");
        cmd.arg("-c").arg("core.quotepath=false");
        if opts.bypass_credential_helper {
            cmd.arg("-c").arg("credential.helper=");
        }
        if opts.no_optional_locks {
            cmd.arg("--no-optional-locks");
        }
        cmd.args(args);
        cmd.env("GIT_TERMINAL_PROMPT", "0");
        for (k, v) in opts.extra_env {
            cmd.env(k, v);
        }
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());
        if opts.stdin_bytes.is_some() {
            cmd.stdin(Stdio::piped());
        } else {
            cmd.stdin(Stdio::null());
        }
        if let Some(dir) = opts.cwd {
            cmd.current_dir(dir);
        }

        cmd.kill_on_drop(true);
        let mut child = cmd.spawn().map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                pick(
                    locale,
                    "未在本机 PATH 中找到 git 可执行文件",
                    "git executable not found in PATH",
                )
                .to_string()
            } else {
                match locale {
                    AppLocale::ZhCn => format!("启动 git 失败: {err}"),
                    AppLocale::En => format!("Failed to spawn git: {err}"),
                }
            }
        })?;

        // 同时排空输出与写入输入，避免大补丁或 Hook 日志填满管道。超时覆盖整个通信过程。
        let stdin = child.stdin.take();
        let write_input = async move {
            if let (Some(payload), Some(mut stdin)) = (opts.stdin_bytes, stdin) {
                stdin.write_all(payload).await.map_err(|err| match locale {
                    AppLocale::ZhCn => format!("写入 Git 输入流失败: {err}"),
                    AppLocale::En => format!("Failed to write to git stdin: {err}"),
                })?;
            }
            Ok(())
        };
        let read_output = async move {
            child.wait_with_output().await.map_err(|err| match locale {
                AppLocale::ZhCn => format!("等待 git 进程失败: {err}"),
                AppLocale::En => format!("Failed waiting on git process: {err}"),
            })
        };

        let (_, output) = timeout(opts.limit, async { tokio::try_join!(write_input, read_output) })
            .await
            .map_err(|_| {
                pick(
                    locale,
                    "执行 Git 命令超时，请稍后重试",
                    "Git command timed out",
                )
                .to_string()
            })??;
        Ok(output)
    }

    /// 分页查询 Reflog 指针移动历史并探测孤立提交（`isOrphaned`）。
    pub async fn list_reflog(
        &self,
        repo_path: &Path,
        target_ref: Option<&str>,
        skip: u32,
        limit: u32,
    ) -> Result<ReflogPage, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let target = target_ref
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("HEAD");
        if !validate_reflog_target(target) {
            return Err(pick(locale, "非法的 Reflog 目标引用", "Invalid reflog target").to_string());
        }

        let log_ref = if target == "HEAD" {
            target.to_string()
        } else {
            let full_ref = format!("refs/heads/{target}");
            if self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["show-ref", "--verify", "--quiet", &full_ref],
                    GIT_PROBE_TIMEOUT,
                )
                .await
                .is_err()
            {
                return Err(match locale {
                    AppLocale::ZhCn => format!("未找到本地分支 “{target}”"),
                    AppLocale::En => format!("Local branch '{target}' not found"),
                });
            }
            full_ref
        };

        let head_hash = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--verify", "--quiet", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .ok()
            .map(|b| String::from_utf8_lossy(&b).trim().to_string())
            .filter(|s| !s.is_empty());

        let clamped_limit = limit.clamp(1, MAX_REFLOG_LIMIT);
        let fetch_limit = clamped_limit + 1;
        let skip_arg = format!("--skip={skip}");
        let max_arg = format!("--max-count={fetch_limit}");

        let output = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &[
                    "log",
                    "-g",
                    "--date=unix",
                    &skip_arg,
                    &max_arg,
                    "--format=%gd%x1f%H%x1f%h%x1f%gs%x1f%s%x1f%an%x1f%ae%x1f%at%x1e",
                    &log_ref,
                    "--",
                ],
                GIT_IO_TIMEOUT,
            )
            .await;

        let raw = match output {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(err) => {
                let lower = err.to_ascii_lowercase();
                if lower.contains("does not have any commits yet")
                    || lower.contains("bad default revision")
                    || lower.contains("does not have a reflog")
                    || lower.contains("no reflog")
                    || lower.contains("unknown revision")
                {
                    return Ok(ReflogPage {
                        target_ref: target.to_string(),
                        entries: Vec::new(),
                        has_more: false,
                        next_skip: skip,
                    });
                }
                return Err(err);
            }
        };

        let mut entries = parse_reflog_output(&raw, target, skip, head_hash.as_deref());
        let has_more = entries.len() > clamped_limit as usize;
        if has_more {
            entries.truncate(clamped_limit as usize);
        }
        let next_skip = skip.saturating_add(entries.len() as u32);

        if !entries.is_empty() {
            let mut seen = std::collections::HashSet::new();
            let mut unique_hashes = Vec::with_capacity(entries.len());
            for entry in &entries {
                if seen.insert(entry.hash.clone()) {
                    unique_hashes.push(entry.hash.clone());
                }
            }
            let stdin_payload = format!("{}\n", unique_hashes.join("\n"));
            if let Ok(out) = self
                .run_git_output_inner(
                    Some(repo_path),
                    true,
                    &[
                        "name-rev",
                        "--name-only",
                        "--refs=refs/heads/*",
                        "--refs=refs/remotes/*",
                        "--refs=refs/tags/*",
                        "--annotate-stdin",
                    ],
                    Some(stdin_payload.as_bytes()),
                    GIT_PROBE_TIMEOUT,
                )
                .await
            {
                if out.status.success() {
                    let stdout = String::from_utf8_lossy(&out.stdout);
                    let orphaned = parse_name_rev_orphans(&unique_hashes, &stdout);
                    for entry in &mut entries {
                        entry.is_orphaned = orphaned.contains(&entry.hash);
                    }
                }
            }
        }

        Ok(ReflogPage {
            target_ref: target.to_string(),
            entries,
            has_more,
            next_skip,
        })
    }

    /// 读取当前仓库（`--local`）、全局（`--global`）与最终生效的 Git 配置快照（空路径仅读取全局配置）。
    pub async fn get_repo_git_config(&self, repo_path: &Path) -> Result<RepoGitConfig, String> {
        let has_repo = !repo_path.as_os_str().is_empty();
        if has_repo {
            self.ensure_repo_dir(repo_path)?;
        }
        let cwd = has_repo.then_some(repo_path);
        let (local_res, global_res, effective_res) = tokio::join!(
            async {
                if has_repo {
                    self.run_git_raw_no_locks(
                        cwd,
                        &["config", "--local", "--list", "-z"],
                        GIT_PROBE_TIMEOUT,
                    )
                    .await
                } else {
                    Ok(Vec::new())
                }
            },
            self.run_git_raw_no_locks(
                cwd,
                &["config", "--global", "--list", "-z"],
                GIT_PROBE_TIMEOUT,
            ),
            async {
                if has_repo {
                    self.run_git_raw_no_locks(cwd, &["config", "--list", "-z"], GIT_PROBE_TIMEOUT)
                        .await
                } else {
                    self.run_git_raw_no_locks(
                        None,
                        &["config", "--global", "--list", "-z"],
                        GIT_PROBE_TIMEOUT,
                    )
                    .await
                }
            },
        );

        let local_map = local_res
            .ok()
            .map(|b| parse_git_config_list_z(&b))
            .unwrap_or_default();
        let global_map = global_res
            .ok()
            .map(|b| parse_git_config_list_z(&b))
            .unwrap_or_default();
        let effective_map = effective_res
            .ok()
            .map(|b| parse_git_config_list_z(&b))
            .unwrap_or_default();

        Ok(build_repo_git_config(&local_map, &global_map, &effective_map))
    }

    /// 更新当前仓库或全局白名单 Git 配置；传入空字符串时自动 `--unset-all` 恢复继承。
    pub async fn update_repo_git_config(
        &self,
        repo_path: &Path,
        req: UpdateRepoGitConfigRequest,
    ) -> Result<RepoGitConfig, String> {
        let locale = self.locale.current();
        let scope = GitConfigScope::parse(&req.scope).ok_or_else(|| {
            pick(locale, "不支持的配置作用域", "Unsupported config scope").to_string()
        })?;
        let has_repo = !repo_path.as_os_str().is_empty();
        if has_repo {
            self.ensure_repo_dir(repo_path)?;
        } else if scope == GitConfigScope::Local {
            return Err(pick(
                locale,
                "未打开本地仓库，仅支持修改全局 Git 配置",
                "No active repository; only global Git config can be updated",
            )
            .to_string());
        }
        let cwd = has_repo.then_some(repo_path);

        for val in [
            req.user_name.as_deref(),
            req.user_email.as_deref(),
            req.pull_rebase.as_deref(),
            req.core_autocrlf.as_deref(),
            req.commit_gpgsign.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if has_invalid_config_chars(val) {
                return Err(pick(
                    locale,
                    "配置值包含非法的换行或控制字符",
                    "Configuration value contains invalid control characters",
                )
                .to_string());
            }
        }

        if let Some(val) = req.pull_rebase.as_deref() {
            if !validate_pull_rebase_value(val) {
                return Err(pick(
                    locale,
                    "不支持的 pull.rebase 配置值",
                    "Unsupported pull.rebase value",
                )
                .to_string());
            }
        }
        if let Some(val) = req.core_autocrlf.as_deref() {
            if !validate_autocrlf_value(val) {
                return Err(pick(
                    locale,
                    "不支持的 core.autocrlf 配置值",
                    "Unsupported core.autocrlf value",
                )
                .to_string());
            }
        }
        if let Some(val) = req.commit_gpgsign.as_deref() {
            if !validate_bool_config_value(val) {
                return Err(pick(
                    locale,
                    "不支持的 commit.gpgsign 配置值",
                    "Unsupported commit.gpgsign value",
                )
                .to_string());
            }
        }

        let pairs: [(&str, Option<&str>); 5] = [
            ("user.name", req.user_name.as_deref()),
            ("user.email", req.user_email.as_deref()),
            ("pull.rebase", req.pull_rebase.as_deref()),
            ("core.autocrlf", req.core_autocrlf.as_deref()),
            ("commit.gpgsign", req.commit_gpgsign.as_deref()),
        ];

        for (key, value_opt) in pairs {
            if let Some(raw_val) = value_opt {
                self.apply_git_config_field(cwd, scope, key, raw_val)
                    .await?;
            }
        }

        self.get_repo_git_config(repo_path).await
    }

    async fn apply_git_config_field(
        &self,
        cwd: Option<&Path>,
        scope: GitConfigScope,
        key: &str,
        raw_value: &str,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        let trimmed = raw_value.trim();
        let scope_flag = scope.flag();

        if trimmed.is_empty() {
            let output = self
                .run_git_output_inner(
                    cwd,
                    false,
                    &["config", scope_flag, "--unset-all", "--", key],
                    None,
                    GIT_IO_TIMEOUT,
                )
                .await?;
            if !output.status.success() {
                // Git `config --unset-all` 在键不存在时返回退出码 5，全局文件尚不存在时返回无法读取提示
                let stderr = String::from_utf8_lossy(&output.stderr);
                let lower = stderr.to_ascii_lowercase();
                if output.status.code() == Some(5)
                    || lower.contains("no such file")
                    || lower.contains("unable to read config file")
                {
                    return Ok(());
                }
                let detail = stderr.trim();
                return Err(if detail.is_empty() {
                    pick(locale, "清除 Git 配置失败", "Failed to unset Git config").to_string()
                } else {
                    detail.to_string()
                });
            }
            return Ok(());
        }

        self.run_git_raw(
            cwd,
            &["config", scope_flag, "--replace-all", "--", key, trimmed],
            None,
            GIT_IO_TIMEOUT,
        )
        .await?;
        Ok(())
    }

    /// 读取指定范围（单文件/工作区/暂存区/全部改动/历史提交）的原始统一 Diff 或格式补丁文本。
    pub async fn get_raw_diff(
        &self,
        repo_path: &Path,
        scope: &str,
        file_path: Option<&str>,
        hash: Option<&str>,
    ) -> Result<String, String> {
        let bytes = self
            .raw_diff_bytes(repo_path, scope, file_path, hash)
            .await?;
        String::from_utf8(bytes).map_err(|_| {
            pick(
                self.locale.current(),
                "差异包含非 UTF-8 内容，无法复制为文本",
                "Diff contains non-UTF-8 data and cannot be copied as text",
            )
            .to_string()
        })
    }

    // 导出保留补丁原始字节，仅在复制到剪贴板时转换为文本。
    async fn raw_diff_bytes(
        &self,
        repo_path: &Path,
        scope: &str,
        file_path: Option<&str>,
        hash: Option<&str>,
    ) -> Result<Vec<u8>, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let parsed_scope = RawDiffScope::parse(scope).ok_or_else(|| {
            pick(locale, "不支持的 Diff 导出范围", "Unsupported diff scope").to_string()
        })?;

        let raw = match parsed_scope {
            RawDiffScope::WorkingFile | RawDiffScope::StagedFile => {
                let rel = file_path.filter(|s| !s.is_empty()).ok_or_else(|| {
                    pick(locale, "文件路径不能为空", "File path cannot be empty").to_string()
                })?;
                self.validate_repo_relative_path(rel)?;
                let staged = parsed_scope == RawDiffScope::StagedFile;
                let untracked = !staged
                    && self
                        .run_git_raw_no_locks(
                            Some(repo_path),
                            &["--literal-pathspecs", "ls-files", "-z", "--", rel],
                            GIT_PROBE_TIMEOUT,
                        )
                        .await?
                        .is_empty();
                if untracked {
                    self.check_file_restore_target(repo_path, rel)?;
                    let abs = repo_path.join(rel);
                    let meta = abs.symlink_metadata().map_err(|err| match locale {
                        AppLocale::ZhCn => format!("读取文件信息失败: {err}"),
                        AppLocale::En => format!("Failed to inspect file: {err}"),
                    })?;
                    if meta.len() > MAX_PATCH_BYTES as u64 {
                        return Err(pick(
                            locale,
                            "差异内容超过 4 MB 限制，无法生成补丁",
                            "Diff exceeds 4 MB limit",
                        )
                        .to_string());
                    }
                    let read_error = |err| match locale {
                        AppLocale::ZhCn => format!("读取文件内容失败: {err}"),
                        AppLocale::En => format!("Failed to read file contents: {err}"),
                    };
                    let (bytes, mode) = if meta.is_symlink() {
                        let link = std::fs::read_link(&abs).map_err(read_error)?;
                        (link.into_os_string().into_encoded_bytes(), "120000")
                    } else if meta.is_file() {
                        #[cfg(unix)]
                        let executable = {
                            use std::os::unix::fs::PermissionsExt;
                            meta.permissions().mode() & 0o100 != 0
                        };
                        #[cfg(not(unix))]
                        let executable = false;
                        let mode = if executable { "100755" } else { "100644" };
                        (std::fs::read(&abs).map_err(read_error)?, mode)
                    } else {
                        return Err(
                            pick(locale, "目标不是普通文件", "Not a regular file").to_string()
                        );
                    };
                    build_untracked_patch_bytes(&bytes, rel, mode).ok_or_else(|| {
                        pick(
                            locale,
                            "二进制或超大未跟踪文件无法生成文本补丁",
                            "Cannot build text patch for binary or oversized untracked file",
                        )
                        .to_string()
                    })?
                } else {
                    let mut args =
                        vec!["--literal-pathspecs", "diff", "--no-ext-diff", "--no-color"];
                    if staged {
                        args.push("--cached");
                    }
                    args.extend(["--", rel]);
                    self.run_git_raw_no_locks(Some(repo_path), &args, GIT_IO_TIMEOUT)
                        .await?
                }
            }
            RawDiffScope::WorkingAll | RawDiffScope::StagedAll | RawDiffScope::AllChanges => {
                let against_head = parsed_scope == RawDiffScope::AllChanges
                    && self
                        .run_git_raw_no_locks(
                            Some(repo_path),
                            &["rev-parse", "--verify", "--quiet", "HEAD"],
                            GIT_PROBE_TIMEOUT,
                        )
                        .await
                        .is_ok();
                let args: &[&str] = if parsed_scope == RawDiffScope::WorkingAll {
                    &["diff", "--no-ext-diff", "--no-color"]
                } else if against_head {
                    &["diff", "HEAD", "--no-ext-diff", "--no-color"]
                } else {
                    &["diff", "--cached", "--no-ext-diff", "--no-color"]
                };
                self.run_git_raw_no_locks(Some(repo_path), args, GIT_IO_TIMEOUT)
                    .await?
            }
            RawDiffScope::Commit => {
                let raw_hash = hash
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        pick(locale, "无效的提交哈希", "Invalid commit hash").to_string()
                    })?;
                if !validate_commit_hash(raw_hash) {
                    return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
                }
                // format-patch 会跳过合并提交，禁止继续遍历到父提交，改用下方首父差异。
                let formatted = self
                    .run_git_raw_no_locks(
                        Some(repo_path),
                        &["format-patch", "-1", "--no-walk", "--stdout", raw_hash],
                        GIT_IO_TIMEOUT,
                    )
                    .await
                    .unwrap_or_default();
                if !formatted.trim_ascii().is_empty() {
                    formatted
                } else {
                    self.run_git_raw_no_locks(
                        Some(repo_path),
                        &[
                            "-c",
                            "log.diffMerges=separate",
                            "show",
                            "-m",
                            "--first-parent",
                            "--no-ext-diff",
                            "--no-color",
                            raw_hash,
                        ],
                        GIT_IO_TIMEOUT,
                    )
                    .await?
                }
            }
        };

        if raw.len() > MAX_PATCH_BYTES {
            return Err(pick(
                locale,
                "差异内容超过 4 MB 限制，已跳过导出",
                "Diff exceeds 4 MB limit",
            )
            .to_string());
        }
        if raw.trim_ascii().is_empty() {
            return Err(pick(
                locale,
                "当前范围没有可复制或导出的文本差异（未跟踪或二进制文件请先暂存或单独处理）",
                "No text diff available for the selected scope",
            )
            .to_string());
        }

        Ok(raw)
    }

    /// 将指定范围差异导出为本地 `.patch` 文件。
    pub async fn export_patch(
        &self,
        repo_path: &Path,
        output_path: &str,
        scope: &str,
        file_path: Option<&str>,
        hash: Option<&str>,
    ) -> Result<PatchExportResult, String> {
        let locale = self.locale.current();
        let trimmed_out = output_path.trim();
        if trimmed_out.is_empty() {
            return Err(pick(locale, "导出路径不能为空", "Output path cannot be empty").to_string());
        }
        let target = Path::new(trimmed_out);
        if target
            .components()
            .any(|c| matches!(c, Component::Normal(seg) if seg == ".git"))
        {
            return Err(pick(
                locale,
                "禁止写入仓库 .git 元数据目录",
                "Writing into .git metadata directory is forbidden",
            )
            .to_string());
        }

        let patch = self.raw_diff_bytes(repo_path, scope, file_path, hash).await?;
        let byte_size = patch.len();
        tokio::fs::write(target, patch)
            .await
            .map_err(|err| match locale {
                AppLocale::ZhCn => format!("写入补丁文件失败: {err}"),
                AppLocale::En => format!("Failed to write patch file: {err}"),
            })?;

        Ok(PatchExportResult {
            output_path: target.to_string_lossy().into_owned(),
            byte_size,
        })
    }

    /// 预检本地 `.patch` / `.diff` 文件：统计影响文件列表并校验是否可干净应用。
    pub async fn preview_apply_patch(
        &self,
        repo_path: &Path,
        patch_path: &str,
    ) -> Result<PatchPreviewResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = patch_path.trim();
        if trimmed.is_empty() {
            return Err(pick(locale, "请选择补丁文件", "Please select a patch file").to_string());
        }
        let patch_file = Path::new(trimmed);
        let meta = std::fs::metadata(patch_file).map_err(|err| match locale {
            AppLocale::ZhCn => format!("无法读取补丁文件: {err}"),
            AppLocale::En => format!("Failed to access patch file: {err}"),
        })?;
        if !meta.is_file() {
            return Err(pick(locale, "请选择普通补丁文件", "Selected path is not a file").to_string());
        }
        let byte_size = meta.len() as usize;
        if byte_size == 0 {
            return Err(pick(locale, "补丁文件内容为空", "Patch file is empty").to_string());
        }
        if byte_size > MAX_IMPORT_PATCH_BYTES {
            return Err(pick(
                locale,
                "补丁文件超过 10 MB 限制",
                "Patch file exceeds 10 MB limit",
            )
            .to_string());
        }

        let raw_bytes = tokio::fs::read(patch_file).await.map_err(|err| match locale {
            AppLocale::ZhCn => format!("读取补丁文件失败: {err}"),
            AppLocale::En => format!("Failed to read patch file: {err}"),
        })?;
        let is_mailbox_patch = detect_mailbox_patch(&raw_bytes);

        let numstat_args = ["apply", "--numstat", "-z", "--", trimmed];
        let check_args = ["apply", "--check", "--", trimmed];
        let (numstat_res, check_res) = tokio::join!(
            self.run_git_raw_no_locks(Some(repo_path), &numstat_args, GIT_IO_TIMEOUT),
            self.run_git_output_inner(Some(repo_path), true, &check_args, None, GIT_IO_TIMEOUT),
        );

        let files = numstat_res
            .ok()
            .map(|b| parse_apply_numstat_z(&b))
            .unwrap_or_default();

        let (can_apply_cleanly, check_error) = match check_res {
            Ok(out) if out.status.success() => (true, None),
            Ok(out) => {
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                let fallback = String::from_utf8_lossy(&out.stdout).trim().to_string();
                let msg = if !err.is_empty() { err } else { fallback };
                (false, if msg.is_empty() { None } else { Some(msg) })
            }
            Err(err) => (false, Some(err)),
        };

        Ok(PatchPreviewResult {
            patch_path: patch_file.to_string_lossy().into_owned(),
            byte_size,
            is_mailbox_patch,
            can_apply_cleanly,
            check_error,
            files,
        })
    }

    /// 将本地 `.patch` / `.diff` 文件应用至当前工作区（支持 `--3way` 容错与 `--reverse` 撤回）。
    pub async fn apply_patch(
        &self,
        repo_path: &Path,
        patch_path: &str,
        three_way: bool,
        reverse: bool,
    ) -> Result<PatchApplyResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = patch_path.trim();
        if trimmed.is_empty() {
            return Err(pick(locale, "请选择补丁文件", "Please select a patch file").to_string());
        }
        let meta = std::fs::metadata(trimmed).map_err(|err| match locale {
            AppLocale::ZhCn => format!("无法读取补丁文件: {err}"),
            AppLocale::En => format!("Failed to access patch file: {err}"),
        })?;
        if !meta.is_file() || meta.len() as usize > MAX_IMPORT_PATCH_BYTES {
            return Err(pick(
                locale,
                "补丁文件无效或超过 10 MB 限制",
                "Patch file is invalid or exceeds 10 MB limit",
            )
            .to_string());
        }

        let mut args = vec!["apply"];
        if three_way {
            args.push("--3way");
        }
        if reverse {
            args.push("--reverse");
        }
        args.push("--");
        args.push(trimmed);

        let output = self
            .run_git_output_inner(Some(repo_path), false, &args, None, GIT_IO_TIMEOUT)
            .await?;

        if output.status.success() {
            let summary = if reverse {
                pick(locale, "已反向撤回补丁变更", "Reversed patch changes").to_string()
            } else {
                pick(locale, "已将补丁应用到工作区", "Applied patch to working tree").to_string()
            };
            return Ok(PatchApplyResult {
                applied: true,
                has_conflicts: false,
                summary,
            });
        }

        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if three_way {
            let has_conflict_hint = stderr.to_ascii_lowercase().contains("with conflicts");
            let has_unmerged = self
                .status(repo_path)
                .await
                .map(|s| s.unstaged.iter().any(|f| f.status == "U"))
                .unwrap_or(false);
            if has_conflict_hint || has_unmerged {
                return Ok(PatchApplyResult {
                    applied: true,
                    has_conflicts: true,
                    summary: pick(
                        locale,
                        "补丁已应用，但部分文件存在冲突，请在工作区解决冲突",
                        "Patch applied with conflicts; resolve conflicts in Changes",
                    )
                    .to_string(),
                });
            }
        }

        let detail = if !stderr.is_empty() { stderr } else { stdout };
        Err(if detail.is_empty() {
            pick(locale, "应用补丁失败", "Failed to apply patch").to_string()
        } else {
            detail
        })
    }
}

pub struct PreparedClone {
    pub task_id: String,
    pub url: String,
    pub parent_dir_canon: String,
    pub target_path: PathBuf,
    pub target_path_str: String,
    pub dir_existed_before: bool,
    pub branch: Option<String>,
    pub depth: Option<u32>,
    pub recurse_submodules: bool,
    pub group_id: Option<String>,
}

#[derive(Default)]
struct GitExecOptions<'a> {
    cwd: Option<&'a Path>,
    no_optional_locks: bool,
    bypass_credential_helper: bool,
    extra_env: &'a [(String, String)],
    stdin_bytes: Option<&'a [u8]>,
    limit: Duration,
}

pub(super) enum BoundedGitStdout {
    Complete(Vec<u8>),
    ExceededLimit(usize),
}

fn is_unborn_or_missing_head_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("does not have any commits yet")
        || lower.contains("bad default revision")
        || lower.contains("unknown revision")
        || lower.contains("ambiguous argument 'head'")
        || lower.contains("bad revision 'head'")
}

fn decode_tagged_error(raw: &str) -> (Option<RemoteErrorKind>, String) {
    if let Some(rest) = raw.strip_prefix(remote::ERR_TAG_PREFIX) {
        if let Some((tag, msg)) = rest.split_once(remote::ERR_TAG_SUFFIX) {
            let kind = match tag {
                "auth-required" => Some(RemoteErrorKind::AuthRequired),
                "ssh-key-rejected" => Some(RemoteErrorKind::SshKeyRejected),
                "host-key-unverified" => Some(RemoteErrorKind::HostKeyUnverified),
                "repo-not-found" => Some(RemoteErrorKind::RepoNotFound),
                "network-error" => Some(RemoteErrorKind::NetworkError),
                "invalid-input" => Some(RemoteErrorKind::InvalidInput),
                "cancelled" => Some(RemoteErrorKind::Cancelled),
                "unknown" => Some(RemoteErrorKind::Unknown),
                _ => None,
            };
            return (kind, msg.to_string());
        }
    }
    (None, raw.to_string())
}

struct PushRefs {
    upstream: String,
    remote: String,
    merge: String,
    push_remote: String,
    push: String,
}

impl PushRefs {
    fn upstream_branch(&self) -> Option<&str> {
        self.merge.strip_prefix("refs/heads/")
    }

    fn has_upstream(
        &self,
        remotes: &[String],
        explicit: Option<&str>,
        locale: AppLocale,
    ) -> Result<bool, String> {
        if !self.upstream.is_empty() {
            return Ok(true);
        }
        if self.merge.is_empty() {
            return Ok(false);
        }
        if explicit.is_some_and(|name| name != self.remote)
            || (remotes.contains(&self.remote)
                && self.upstream_branch().is_some_and(validate_branch_name))
        {
            return Ok(true);
        }
        Err(pick(
            locale,
            "无法确认分支上游，请检查远端和跟踪配置",
            "Cannot verify the upstream. Check the remote and tracking configuration.",
        )
        .to_string())
    }

    // 指定分支推送时使用远端实际分支名。推向副远端或跟踪本地分支时保持同名推送。
    fn named_target<'a>(
        &'a self,
        branch: &'a str,
        explicit: Option<&'a str>,
        default: &'a str,
    ) -> (&'a str, &'a str) {
        if self.remote != "." && explicit.is_none_or(|name| name == self.remote) {
            if let Some(target) = self.upstream_branch() {
                return (&self.remote, target);
            }
        }
        (explicit.unwrap_or(default), branch)
    }
}

fn default_remote_name(remotes: &[String], locale: AppLocale) -> Result<String, String> {
    remotes
        .iter()
        .find(|name| *name == "origin")
        .or_else(|| remotes.first())
        .cloned()
        .ok_or_else(|| {
            pick(locale, "当前仓库未配置远程仓库", "No remote repository configured").to_string()
        })
}

fn push_remote_names<'a>(
    remotes: &[String],
    target_remote: Option<&'a str>,
    locale: AppLocale,
) -> Result<(String, Option<&'a str>), String> {
    let default = default_remote_name(remotes, locale)?;
    let explicit = target_remote.map(str::trim).filter(|s| !s.is_empty());
    if let Some(name) = explicit {
        if !validate_remote_name(name) {
            return Err(pick(locale, "非法的远端名称", "Invalid remote name").to_string());
        }
        if !remotes.iter().any(|item| item == name) {
            return Err(match locale {
                AppLocale::ZhCn => format!("远程仓库 “{name}” 不存在"),
                AppLocale::En => format!("Remote '{name}' does not exist"),
            });
        }
    }
    Ok((default, explicit))
}

fn remote_tracking_branch(upstream: &str, remotes: &[String]) -> Option<(String, String)> {
    let relative = upstream.trim().strip_prefix("refs/remotes/")?;
    split_remote_branch_name(relative, remotes).filter(|(remote, _)| remotes.contains(remote))
}

fn format_push_branches_summary(
    locale: AppLocale,
    pushed: &[String],
    up_to_date: &[String],
    failed: &[PushBranchFailure],
) -> String {
    if failed.is_empty() {
        return match (locale, pushed.len(), up_to_date.len()) {
            (AppLocale::ZhCn, 1, 0) => format!("已推送分支 {}", pushed[0]),
            (AppLocale::En, 1, 0) => format!("Pushed branch {}", pushed[0]),
            (AppLocale::ZhCn, 0, 1) => format!("分支 {} 已是最新", up_to_date[0]),
            (AppLocale::En, 0, 1) => format!("Branch {} is already up to date", up_to_date[0]),
            (AppLocale::ZhCn, p, 0) => format!("已推送 {p} 个分支"),
            (AppLocale::En, p, 0) => format!("Pushed {p} branches"),
            (AppLocale::ZhCn, 0, u) => format!("所选 {u} 个分支均已是最新"),
            (AppLocale::En, 0, u) => format!("All {u} selected branches are already up to date"),
            (AppLocale::ZhCn, p, u) => format!("已推送 {p} 个分支，{u} 个已是最新"),
            (AppLocale::En, p, u) => {
                let unit = if p == 1 { "branch" } else { "branches" };
                format!("Pushed {p} {unit}, {u} already up to date")
            }
        };
    }

    let failed_preview = failed
        .iter()
        .take(2)
        .map(|item| format!("{}: {}", item.branch, item.reason))
        .collect::<Vec<_>>()
        .join("; ");
    let failed_suffix = if failed.len() > 2 {
        match locale {
            AppLocale::ZhCn => " 等",
            AppLocale::En => ", ...",
        }
    } else {
        ""
    };

    match locale {
        AppLocale::ZhCn => {
            let mut parts = Vec::new();
            if !pushed.is_empty() {
                parts.push(format!("已推送 {} 个", pushed.len()));
            }
            if !up_to_date.is_empty() {
                parts.push(format!("{} 个已是最新", up_to_date.len()));
            }
            parts.push(format!(
                "{} 个失败：{failed_preview}{failed_suffix}",
                failed.len()
            ));
            parts.join("，")
        }
        AppLocale::En => {
            let mut parts = Vec::new();
            if !pushed.is_empty() {
                parts.push(format!("{} pushed", pushed.len()));
            }
            if !up_to_date.is_empty() {
                parts.push(format!("{} up to date", up_to_date.len()));
            }
            parts.push(format!(
                "{} failed: {failed_preview}{failed_suffix}",
                failed.len()
            ));
            parts.join(", ")
        }
    }
}

fn summarize_sync_output(output: &str, fallback: impl FnOnce() -> String) -> String {
    output
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(fallback)
}

fn find_git_executable() -> Option<String> {
    let bin_name = if cfg!(windows) { "git.exe" } else { "git" };
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command as StdCommand;
    use tempfile::tempdir;

    fn init_temp_repo() -> tempfile::TempDir {
        let dir = tempdir().expect("create temp dir");
        assert!(StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.name", "MonoGit Test"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.email", "test@monogit.local"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        dir
    }

    #[tokio::test]
    async fn git_runner_drains_output_while_writing_large_input() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        // check-mailmap 会边读边输出，足够大的往返数据可填满两侧管道。
        let input = "DeveloperDawn <test@monogit.local>\n".repeat(65536);
        let result = timeout(
            Duration::from_secs(5),
            git.run_git_raw(
                Some(dir.path()),
                &["check-mailmap", "--stdin"],
                Some(input.as_bytes()),
                Duration::from_secs(3),
            ),
        )
        .await
        .expect("Git stdin blocked beyond the command timeout")
        .unwrap();
        assert_eq!(result.len(), input.len());
        assert!(result == input.as_bytes());
    }

    #[tokio::test]
    async fn check_environment_detects_local_git() {
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);
        let env_info = git.check_environment().await;
        assert!(env_info.available, "expected local git to be available");
        assert!(env_info.version.is_some());
        assert!(env_info.executable_path.is_some());
    }

    #[tokio::test]
    async fn inspect_repo_handles_unborn_head_and_subdirectory() {
        let dir = tempdir().expect("create temp dir");
        let repo_root = dir.path().join("sample-repo");
        std::fs::create_dir_all(&repo_root).unwrap();

        let status = StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(&repo_root)
            .status()
            .expect("run git init");
        assert!(status.success());

        let nested = repo_root.join("src").join("nested");
        std::fs::create_dir_all(&nested).unwrap();

        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);
        let inspection = git.inspect_repo(&nested).await.expect("inspect nested dir");

        let canonical_root = std::fs::canonicalize(&repo_root).unwrap();
        assert_eq!(
            inspection.root_path,
            canonical_root.to_string_lossy().as_ref()
        );
        assert_eq!(inspection.name, "sample-repo");
        assert_eq!(inspection.head_label, "main");
        assert!(!inspection.is_detached);
    }

    #[tokio::test]
    async fn inspect_repo_rejects_non_git_directory() {
        let dir = tempdir().expect("create temp dir");
        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);

        let err = git.inspect_repo(dir.path()).await.unwrap_err();
        assert_eq!(err, "Selected directory is not a Git repository");
    }

    #[tokio::test]
    async fn unborn_head_stage_unstage_diff_and_commit_flow() {
        let dir = init_temp_repo();
        let file_rel = "笔记.txt";
        std::fs::write(dir.path().join(file_rel), "第一行\n第二行\n").unwrap();

        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        let s1 = git.status(dir.path()).await.unwrap();
        assert!(s1.is_initial_commit);
        assert_eq!(s1.staged.len(), 0);
        assert_eq!(s1.unstaged.len(), 1);
        assert_eq!(s1.unstaged[0].path, file_rel);
        assert_eq!(s1.unstaged[0].status, "?");

        let untracked_diff = git.diff_file(dir.path(), file_rel, false, true).await.unwrap();
        assert!(untracked_diff.is_untracked);
        assert_eq!(untracked_diff.additions, 2);

        git.stage_paths(dir.path(), &[file_rel.to_string()])
            .await
            .unwrap();
        let s2 = git.status(dir.path()).await.unwrap();
        assert_eq!(s2.staged.len(), 1);
        assert_eq!(s2.staged[0].status, "A");
        assert_eq!(s2.unstaged.len(), 0);

        let staged_diff = git.diff_file(dir.path(), file_rel, true, false).await.unwrap();
        assert!(staged_diff.staged);
        assert_eq!(staged_diff.additions, 2);

        git.unstage_paths(dir.path(), &[file_rel.to_string()])
            .await
            .unwrap();
        let s3 = git.status(dir.path()).await.unwrap();
        assert_eq!(s3.staged.len(), 0);
        assert_eq!(s3.unstaged.len(), 1);
        assert_eq!(s3.unstaged[0].status, "?");

        git.stage_paths(dir.path(), &[file_rel.to_string()])
            .await
            .unwrap();
        let commit_res = git
            .commit(dir.path(), "feat: 初始化中文笔记\n\n支持多行提交说明")
            .await
            .unwrap();
        assert!(!commit_res.hash.is_empty());
        assert_eq!(commit_res.branch, "main");

        let s4 = git.status(dir.path()).await.unwrap();
        assert!(!s4.is_initial_commit);
        assert!(s4.staged.is_empty());
        assert!(s4.unstaged.is_empty());
    }

    #[tokio::test]
    async fn non_utf8_changes_cannot_be_applied_as_lossy_text_hunks() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let path = "legacy.txt";
        std::fs::write(root.join(path), b"base\n").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        git.commit(root, "initial").await.unwrap();

        let bytes = b"base\n\xd6\xd0\xce\xc4\n";
        std::fs::write(root.join(path), bytes).unwrap();
        for staged in [false, true] {
            let diff = git.diff_file(root, path, staged, false).await.unwrap();
            assert!(!diff.is_binary && !diff.hunks.is_empty());
            assert!(diff.file_header.is_empty());
            let action = if staged { HunkAction::Unstage } else { HunkAction::Stage };
            assert!(git.apply_hunk(root, &diff.file_header, &diff.hunks[0].raw_patch, action).await.is_err());
            if !staged {
                git.stage_paths(root, &[path.into()]).await.unwrap();
                assert_eq!(git.read_blob(root, path, &BlobSource::Index).await.unwrap(), bytes);
            }
        }
        git.unstage_paths(root, &[path.into()]).await.unwrap();
        std::fs::write(root.join(path), "base\n\u{fffd}\n").unwrap();
        assert_eq!(git.diff_file(root, path, false, false).await.unwrap().hunks.len(), 1);
    }

    #[tokio::test]
    async fn working_file_operations_only_touch_literal_paths() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let selected = "x[1].txt";
        let other = "x1.txt";
        let paths = [selected.to_string()];
        for name in [selected, other] {
            std::fs::write(root.join(name), "base\n").unwrap();
        }

        git.stage_paths(root, &paths).await.unwrap();
        assert_eq!(git.status(root).await.unwrap().staged.len(), 1);
        git.stage_paths(root, &[]).await.unwrap();
        git.unstage_paths(root, &paths).await.unwrap();
        assert_eq!(git.status(root).await.unwrap().staged[0].path, other);
        git.stage_paths(root, &paths).await.unwrap();
        git.commit(root, "initial").await.unwrap();

        for name in [selected, other] {
            std::fs::write(root.join(name), format!("{name}\n")).unwrap();
        }
        let diff = git.diff_file(root, selected, false, false).await.unwrap();
        assert_eq!(diff.additions, 1);
        let raw = git.get_raw_diff(root, "working-file", Some(selected), None).await.unwrap();
        assert!(!raw.contains(other));
        git.stage_paths(root, &[]).await.unwrap();
        let raw = git.get_raw_diff(root, "staged-file", Some(selected), None).await.unwrap();
        assert!(!raw.contains(other));
        git.unstage_paths(root, &paths).await.unwrap();
        assert_eq!(git.status(root).await.unwrap().staged[0].path, other);
        git.unstage_paths(root, &[]).await.unwrap();
        git.discard_paths(root, &paths, &[]).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join(selected)).unwrap(), "base\n");
        assert_eq!(std::fs::read_to_string(root.join(other)).unwrap(), "x1.txt\n");

        std::fs::write(root.join(selected), "resolved\n").unwrap();
        git.resolve_conflict(root, selected, ConflictResolution::MarkResolved).await.unwrap();
        assert_eq!(git.status(root).await.unwrap().staged.len(), 1);
        // A delayed resolution request must not remove a file already resolved elsewhere.
        assert!(git.resolve_conflict(root, selected, ConflictResolution::Theirs).await.is_err());
        assert_eq!(std::fs::read_to_string(root.join(selected)).unwrap(), "resolved\n");
        git.stash_push(root, None, false, StashPushMode::All, &paths).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join(selected)).unwrap(), "base\n");
        assert_eq!(std::fs::read_to_string(root.join(other)).unwrap(), "x1.txt\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn working_file_operations_do_not_write_through_symlinks() {
        use std::os::unix::fs::symlink;

        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join("other"), "keep").unwrap();
        symlink("other", root.join("link")).unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        git.commit(root, "init").await.unwrap();
        assert!(git.write_resolved_file(root, "link", "resolved", true).await.is_err());
        assert_eq!(std::fs::read_to_string(root.join("other")).unwrap(), "keep");

        let outside = tempdir().unwrap();
        let file = outside.path().join("file");
        std::fs::write(&file, "outside").unwrap();
        std::fs::remove_file(root.join("link")).unwrap();
        symlink(&file, root.join("link")).unwrap();
        git.discard_paths(root, &["link".into()], &[]).await.unwrap();
        assert_eq!(std::fs::read_link(root.join("link")).unwrap(), Path::new("other"));
        assert_eq!(std::fs::read_to_string(file).unwrap(), "outside");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn discard_untracked_links_never_removes_the_target() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join("keep"), "keep").unwrap();
        std::os::unix::fs::symlink("keep", root.join("link")).unwrap();
        std::os::unix::fs::symlink("missing", root.join("broken")).unwrap();
        git.discard_paths(root, &[], &["link".into(), "broken".into()])
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(root.join("keep")).unwrap(), "keep");
        assert!(!root.join("link").is_symlink());
        assert!(!root.join("broken").is_symlink());
    }

    #[tokio::test]
    async fn discard_rejects_a_selection_replaced_by_a_directory_in_the_index() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::create_dir(root.join("entry")).unwrap();
        std::fs::write(root.join("entry/child"), "indexed").unwrap();
        std::fs::write(root.join("other"), "indexed").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::remove_file(root.join("entry/child")).unwrap();
        std::fs::remove_dir(root.join("entry")).unwrap();
        std::fs::write(root.join("entry"), "unsaved").unwrap();
        std::fs::write(root.join("other"), "unsaved").unwrap();

        let selection = ["other".into(), "entry".into()];
        assert!(git.discard_paths(root, &selection, &[]).await.is_err());
        for path in selection {
            assert_eq!(std::fs::read_to_string(root.join(path)).unwrap(), "unsaved");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn whitespace_only_filename_is_not_an_empty_path() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join(" "), "base\n").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::write(root.join(" "), "edit\n").unwrap();
        let raw = git.get_raw_diff(root, "working-file", Some(" "), None).await.unwrap();
        assert!(raw.contains("+edit"));
        git.discard_paths(root, &[" ".into()], &[]).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join(" ")).unwrap(), "base\n");
        assert!(git.discard_paths(root, &[String::new()], &[]).await.is_err());
    }

    #[tokio::test]
    async fn discard_keeps_untracked_files_when_checkout_fails() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join("tracked"), "base").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::write(root.join("tracked"), "edit").unwrap();
        std::fs::write(root.join("new"), "keep").unwrap();
        std::fs::write(root.join(".git/index.lock"), "").unwrap();

        let result = git.discard_paths(root, &["tracked".into()], &["new".into()]).await;
        assert!(result.is_err());
        assert_eq!(std::fs::read_to_string(root.join("new")).unwrap(), "keep");
        assert_eq!(std::fs::read_to_string(root.join("tracked")).unwrap(), "edit");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn discard_rechecks_untracked_files_after_checkout_hooks() {
        use std::os::unix::fs::PermissionsExt;
        for script in ["git add -f -- new", "mv new saved && mkdir new && mv saved new/child"] {
            let dir = init_temp_repo();
            let root = dir.path();
            let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
            std::fs::write(root.join(".gitignore"), "new\n").unwrap();
            git.stage_paths(root, &[]).await.unwrap();
            git.commit(root, "base").await.unwrap();
            std::fs::write(root.join(".gitignore"), "").unwrap();
            std::fs::write(root.join("new"), "keep").unwrap();
            std::fs::write(root.join("other"), "keep").unwrap();
            let hook = root.join(".git/hooks/post-checkout");
            std::fs::write(&hook, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();

            let result = git.discard_paths(root, &[".gitignore".into()], &["new".into(), "other".into()]).await;
            assert!(result.is_err());
            let kept = if root.join("new").is_dir() { "new/child" } else { "new" };
            assert_eq!(std::fs::read_to_string(root.join(kept)).unwrap(), "keep");
            assert_eq!(std::fs::read_to_string(root.join("other")).unwrap(), "keep");
        }
    }

    #[tokio::test]
    async fn discard_mixed_selection_uses_ignore_rules_before_checkout() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let ignore = root.join(".gitignore");
        std::fs::write(&ignore, "notes.txt\n").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::write(&ignore, "").unwrap();
        std::fs::write(root.join("notes.txt"), "discard").unwrap();

        git.discard_paths(root, &[".gitignore".into()], &["notes.txt".into()])
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(ignore).unwrap(), "notes.txt\n");
        assert!(!root.join("notes.txt").exists());
    }

    #[tokio::test]
    async fn discard_mixed_selection_rejects_stale_paths_before_any_changes() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join(".gitignore"), "").unwrap();
        std::fs::write(root.join("tracked"), "keep").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::write(root.join(".gitignore"), "ignored\n").unwrap();
        for path in ["ignored", "new"] {
            std::fs::write(root.join(path), "keep").unwrap();
        }
        for stale in ["ignored", "tracked"] {
            assert!(git
                .discard_paths(root, &[".gitignore".into()], &["new".into(), stale.into()])
                .await
                .is_err());
            assert_eq!(std::fs::read_to_string(root.join(".gitignore")).unwrap(), "ignored\n");
            for path in ["ignored", "tracked", "new"] {
                assert!(root.join(path).is_file());
            }
        }
    }

    #[tokio::test]
    async fn discard_untracked_rejects_stale_or_unsafe_selections() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join("tracked"), "keep").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::write(root.join(".gitignore"), "ignored\n").unwrap();
        std::fs::write(root.join("ignored"), "keep").unwrap();
        std::fs::create_dir(root.join("directory")).unwrap();
        std::fs::write(root.join("directory/child"), "keep").unwrap();
        for path in ["tracked", "ignored", "directory", "."] {
            assert!(git.discard_paths(root, &[], &[path.into()]).await.is_err());
        }
        for path in ["tracked", "ignored", "directory/child"] {
            assert_eq!(std::fs::read_to_string(root.join(path)).unwrap(), "keep");
        }
        git.discard_paths(root, &[], &["missing".into()]).await.unwrap();
    }

    #[tokio::test]
    async fn multi_hunk_stage_unstage_discard_and_traversal_guard() {
        let dir = init_temp_repo();
        let file_rel = "code.txt";
        let file_abs = dir.path().join(file_rel);

        let initial_lines: Vec<String> = (1..=30).map(|n| format!("line-{n}")).collect();
        std::fs::write(&file_abs, format!("{}\n", initial_lines.join("\n"))).unwrap();

        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);
        git.stage_paths(dir.path(), &[file_rel.to_string()])
            .await
            .unwrap();
        git.commit(dir.path(), "chore: initial").await.unwrap();

        let mut modified = initial_lines;
        modified[1] = "line-2-edited".to_string();
        modified[27] = "line-28-edited".to_string();
        std::fs::write(&file_abs, format!("{}\n", modified.join("\n"))).unwrap();

        let unstaged_diff = git.diff_file(dir.path(), file_rel, false, false).await.unwrap();
        assert_eq!(unstaged_diff.hunks.len(), 2);

        git.apply_hunk(
            dir.path(),
            &unstaged_diff.file_header,
            &unstaged_diff.hunks[0].raw_patch,
            HunkAction::Stage,
        )
        .await
        .unwrap();

        let staged_diff = git.diff_file(dir.path(), file_rel, true, false).await.unwrap();
        assert_eq!(staged_diff.hunks.len(), 1);
        assert_eq!(staged_diff.additions, 1);

        let remaining_unstaged = git.diff_file(dir.path(), file_rel, false, false).await.unwrap();
        assert_eq!(remaining_unstaged.hunks.len(), 1);
        assert_eq!(remaining_unstaged.hunks[0].old_start, 25);

        git.apply_hunk(
            dir.path(),
            &staged_diff.file_header,
            &staged_diff.hunks[0].raw_patch,
            HunkAction::Unstage,
        )
        .await
        .unwrap();
        let both_unstaged = git.diff_file(dir.path(), file_rel, false, false).await.unwrap();
        assert_eq!(both_unstaged.hunks.len(), 2);

        git.apply_hunk(
            dir.path(),
            &both_unstaged.file_header,
            &both_unstaged.hunks[1].raw_patch,
            HunkAction::Discard,
        )
        .await
        .unwrap();
        let after_discard = std::fs::read_to_string(&file_abs).unwrap();
        assert!(after_discard.contains("line-2-edited"));
        assert!(!after_discard.contains("line-28-edited"));

        let untracked_file = dir.path().join("temp.txt");
        std::fs::write(&untracked_file, "tmp").unwrap();
        git.discard_paths(dir.path(), &[], &["temp.txt".to_string()])
            .await
            .unwrap();
        assert!(!untracked_file.exists());

        assert!(git
            .discard_paths(dir.path(), &[], &["../escape.txt".to_string()])
            .await
            .is_err());
        assert!(git
            .discard_paths(dir.path(), &[], &[".git/HEAD".to_string()])
            .await
            .is_err());
    }

    #[tokio::test]
    async fn single_hunk_ignores_earlier_edits_when_matching_repeated_context() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let repo = dir.path();
        let file = repo.join("repeat.txt");
        let paths = ["repeat.txt".to_string()];

        // 第一个 Hunk 增减的行数恰好等于一个重复块的长度。
        let base = format!(
            "{}{}end\n",
            "prefix\n".repeat(10),
            "A\nB\nC\nold\nD\nE\nF\n".repeat(3)
        );
        let edited = base.replacen("old", "new", 1);
        let shifted = format!("{}{edited}", "extra\n".repeat(7));
        std::fs::write(&file, &shifted).unwrap();
        git.stage_paths(repo, &paths).await.unwrap();
        git.commit(repo, "chore: seed shifted text").await.unwrap();

        for action in [HunkAction::Stage, HunkAction::Unstage, HunkAction::Discard] {
            let (index, worktree) = match action {
                HunkAction::Stage => (&base, &shifted),
                HunkAction::Unstage => (&base, &base),
                HunkAction::Discard => (&shifted, &base),
            };
            std::fs::write(&file, index).unwrap();
            git.stage_paths(repo, &paths).await.unwrap();
            std::fs::write(&file, worktree).unwrap();
            let diff = git
                .diff_file(repo, &paths[0], action == HunkAction::Unstage, false)
                .await
                .unwrap();
            let hunk = &diff.hunks[1];
            assert_eq!(hunk.old_start.abs_diff(hunk.new_start), 7);
            git.apply_hunk(repo, &diff.file_header, &hunk.raw_patch, action)
                .await
                .unwrap();

            let actual = if action == HunkAction::Discard {
                std::fs::read_to_string(&file).unwrap()
            } else {
                git.run_git(Some(repo), &["show", ":repeat.txt"], GIT_IO_TIMEOUT)
                    .await
                    .unwrap()
            };
            assert_eq!(actual, edited, "{action:?}");
        }
    }

    #[tokio::test]
    async fn partial_line_stage_unstage_and_discard_within_single_hunk() {
        let dir = init_temp_repo();
        let file_rel = "sync.ts";
        let file_abs = dir.path().join(file_rel);

        let initial = "\
export function build(items: Item[]) {
  const active = items.filter((i) => i.enabled)
  return active.map((item) => item.label)
}
";
        std::fs::write(&file_abs, initial).unwrap();

        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);
        git.stage_paths(dir.path(), &[file_rel.to_string()])
            .await
            .unwrap();
        git.commit(dir.path(), "chore: initial").await.unwrap();

        let edited = "\
export function build(items: Item[]) {
  const active = items.filter((item) => item.enabled && !item.skipped)
  console.log('[debug]', active.length)
  // TODO remove
  return active.map((item) => item.label)
    .filter(Boolean)
}
";
        std::fs::write(&file_abs, edited).unwrap();

        let diff = git.diff_file(dir.path(), file_rel, false, false).await.unwrap();
        assert_eq!(diff.hunks.len(), 1);

        // 1. Stage only the filter replacement (-old +new), leaving debug lines and .filter(Boolean) unstaged
        let stage_filter_patch = "\
@@ -1,4 +1,4 @@
 export function build(items: Item[]) {
-  const active = items.filter((i) => i.enabled)
+  const active = items.filter((item) => item.enabled && !item.skipped)
   return active.map((item) => item.label)
 }
";
        git.apply_hunk(
            dir.path(),
            &diff.file_header,
            stage_filter_patch,
            HunkAction::Stage,
        )
        .await
        .unwrap();

        let staged_content = git
            .run_git(Some(dir.path()), &["show", ":sync.ts"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(
            staged_content,
            "\
export function build(items: Item[]) {
  const active = items.filter((item) => item.enabled && !item.skipped)
  return active.map((item) => item.label)
}
"
        );

        // 2. Stage only `.filter(Boolean)` from remaining unstaged diff
        let diff_after_first = git.diff_file(dir.path(), file_rel, false, false).await.unwrap();
        let stage_tail_patch = "\
@@ -1,4 +1,5 @@
 export function build(items: Item[]) {
   const active = items.filter((item) => item.enabled && !item.skipped)
   return active.map((item) => item.label)
+    .filter(Boolean)
 }
";
        git.apply_hunk(
            dir.path(),
            &diff_after_first.file_header,
            stage_tail_patch,
            HunkAction::Stage,
        )
        .await
        .unwrap();

        let staged_after_second = git
            .run_git(Some(dir.path()), &["show", ":sync.ts"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert!(staged_after_second.contains(".filter(Boolean)"));
        assert!(!staged_after_second.contains("console.log"));

        // 3. Unstage only `.filter(Boolean)` while keeping the filter replacement staged
        let staged_diff = git.diff_file(dir.path(), file_rel, true, false).await.unwrap();
        let unstage_tail_patch = "\
@@ -1,4 +1,5 @@
 export function build(items: Item[]) {
   const active = items.filter((item) => item.enabled && !item.skipped)
   return active.map((item) => item.label)
+    .filter(Boolean)
 }
";
        git.apply_hunk(
            dir.path(),
            &staged_diff.file_header,
            unstage_tail_patch,
            HunkAction::Unstage,
        )
        .await
        .unwrap();

        let staged_after_unstage = git
            .run_git(Some(dir.path()), &["show", ":sync.ts"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert!(staged_after_unstage.contains("!item.skipped"));
        assert!(!staged_after_unstage.contains(".filter(Boolean)"));

        // 4. Discard only the two debug lines from working tree, keeping `.filter(Boolean)` untouched
        let unstaged_for_discard = git.diff_file(dir.path(), file_rel, false, false).await.unwrap();
        let discard_debug_patch = "\
@@ -1,5 +1,7 @@
 export function build(items: Item[]) {
   const active = items.filter((item) => item.enabled && !item.skipped)
+  console.log('[debug]', active.length)
+  // TODO remove
   return active.map((item) => item.label)
     .filter(Boolean)
 }
";
        git.apply_hunk(
            dir.path(),
            &unstaged_for_discard.file_header,
            discard_debug_patch,
            HunkAction::Discard,
        )
        .await
        .unwrap();

        let disk_after_discard = std::fs::read_to_string(&file_abs).unwrap();
        assert!(!disk_after_discard.contains("console.log"));
        assert!(!disk_after_discard.contains("TODO remove"));
        assert!(disk_after_discard.contains("!item.skipped"));
        assert!(disk_after_discard.contains(".filter(Boolean)"));
    }

    #[tokio::test]
    async fn partial_line_apply_handles_no_newline_eof_crlf_new_and_deleted_files() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);

        // Seed files: no-newline EOF, LF->no-newline EOF, CRLF, deleted file, single-line file
        std::fs::write(dir.path().join("no_eol.txt"), "first\nlast-old").unwrap();
        std::fs::write(dir.path().join("no_eol_add.txt"), "keep\n").unwrap();
        std::fs::write(dir.path().join("win.txt"), "line1\r\nold\r\n").unwrap();
        std::fs::write(dir.path().join("gone.txt"), "a\nb\nc\n").unwrap();
        std::fs::write(dir.path().join("single.txt"), "only\n").unwrap();

        git.stage_paths(
            dir.path(),
            &[
                "no_eol.txt".to_string(),
                "no_eol_add.txt".to_string(),
                "win.txt".to_string(),
                "gone.txt".to_string(),
                "single.txt".to_string(),
            ],
        )
        .await
        .unwrap();
        git.commit(dir.path(), "chore: seed edge cases").await.unwrap();

        // 1. No-newline old EOF + selected add in forward stage
        std::fs::write(dir.path().join("no_eol.txt"), "first\nlast-new\nextra\n").unwrap();
        let no_eol_diff = git.diff_file(dir.path(), "no_eol.txt", false, false).await.unwrap();
        let stage_extra_on_no_eol = "\
@@ -1,2 +1,3 @@
 first
-last-old
\\ No newline at end of file
+last-old
+extra
";
        git.apply_hunk(
            dir.path(),
            &no_eol_diff.file_header,
            stage_extra_on_no_eol,
            HunkAction::Stage,
        )
        .await
        .unwrap();
        let no_eol_index = git
            .run_git(Some(dir.path()), &["show", ":no_eol.txt"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(no_eol_index, "first\nlast-old\nextra\n");

        // 2. Added lines ending without trailing newline: partial discard first, partial stage second
        std::fs::write(dir.path().join("no_eol_add.txt"), "keep\nadded1\nadded2").unwrap();
        let no_eol_add_diff = git
            .diff_file(dir.path(), "no_eol_add.txt", false, false)
            .await
            .unwrap();
        let discard_added1 = "\
@@ -1,2 +1,3 @@
 keep
+added1
 added2
\\ No newline at end of file
";
        git.apply_hunk(
            dir.path(),
            &no_eol_add_diff.file_header,
            discard_added1,
            HunkAction::Discard,
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("no_eol_add.txt")).unwrap(),
            "keep\nadded2"
        );

        let no_eol_add_diff2 = git
            .diff_file(dir.path(), "no_eol_add.txt", false, false)
            .await
            .unwrap();
        let stage_added2 = "\
@@ -1,1 +1,2 @@
 keep
+added2
\\ No newline at end of file
";
        git.apply_hunk(
            dir.path(),
            &no_eol_add_diff2.file_header,
            stage_added2,
            HunkAction::Stage,
        )
        .await
        .unwrap();
        let no_eol_add_index = git
            .run_git(Some(dir.path()), &["show", ":no_eol_add.txt"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(no_eol_add_index, "keep\nadded2");

        // 3. Newly staged file: partial unstage keeps file with remaining lines, full unstage removes from index
        std::fs::write(dir.path().join("brand_new.txt"), "a\nb\nc\n").unwrap();
        git.stage_paths(dir.path(), &["brand_new.txt".to_string()])
            .await
            .unwrap();
        let normalized_new_header =
            "diff --git a/brand_new.txt b/brand_new.txt\n--- a/brand_new.txt\n+++ b/brand_new.txt\n";
        git.apply_hunk(
            dir.path(),
            normalized_new_header,
            "@@ -1,2 +1,3 @@\n a\n+b\n c\n",
            HunkAction::Unstage,
        )
        .await
        .unwrap();
        let new_index = git
            .run_git(Some(dir.path()), &["show", ":brand_new.txt"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(new_index, "a\nc\n");

        let remaining_new_staged = git
            .diff_file(dir.path(), "brand_new.txt", true, false)
            .await
            .unwrap();
        git.apply_hunk(
            dir.path(),
            &remaining_new_staged.file_header,
            "@@ -0,0 +1,2 @@\n+a\n+c\n",
            HunkAction::Unstage,
        )
        .await
        .unwrap();
        let status_after_full_unstage = git.status(dir.path()).await.unwrap();
        assert!(!status_after_full_unstage
            .staged
            .iter()
            .any(|f| f.path == "brand_new.txt"));

        // 4. Deleted working-tree file: partial stage removes only selected line from index;
        //    partial discard recreates working-tree file with only the selected restored line
        std::fs::remove_file(dir.path().join("gone.txt")).unwrap();
        let normalized_deleted_header =
            "diff --git a/gone.txt b/gone.txt\n--- a/gone.txt\n+++ b/gone.txt\n";
        git.apply_hunk(
            dir.path(),
            normalized_deleted_header,
            "@@ -1,3 +1,2 @@\n a\n-b\n c\n",
            HunkAction::Stage,
        )
        .await
        .unwrap();
        let gone_index = git
            .run_git(Some(dir.path()), &["show", ":gone.txt"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(gone_index, "a\nc\n");

        let gone_unstaged = git.diff_file(dir.path(), "gone.txt", false, false).await.unwrap();
        git.apply_hunk(
            dir.path(),
            &gone_unstaged.file_header,
            "@@ -1,1 +0,0 @@\n-c\n",
            HunkAction::Discard,
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("gone.txt")).unwrap(),
            "c\n"
        );

        // 5. CRLF file partial stage & discard
        std::fs::write(dir.path().join("win.txt"), "line1\r\nnew1\r\nnew2\r\n").unwrap();
        let win_diff = git.diff_file(dir.path(), "win.txt", false, false).await.unwrap();
        git.apply_hunk(
            dir.path(),
            &win_diff.file_header,
            "@@ -1,2 +1,2 @@\n line1\r\n-old\r\n+new1\r\n",
            HunkAction::Stage,
        )
        .await
        .unwrap();
        let win_index = git
            .run_git(Some(dir.path()), &["show", ":win.txt"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(win_index, "line1\r\nnew1\r\n");

        let win_unstaged = git.diff_file(dir.path(), "win.txt", false, false).await.unwrap();
        git.apply_hunk(
            dir.path(),
            &win_unstaged.file_header,
            "@@ -1,2 +1,3 @@\n line1\r\n new1\r\n+new2\r\n",
            HunkAction::Discard,
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("win.txt")).unwrap(),
            "line1\r\nnew1\r\n"
        );

        // 6. Single-line file (0 context) partial stage of pure deletion
        std::fs::write(dir.path().join("single.txt"), "next1\nnext2\n").unwrap();
        let single_diff = git.diff_file(dir.path(), "single.txt", false, false).await.unwrap();
        git.apply_hunk(
            dir.path(),
            &single_diff.file_header,
            "@@ -1,1 +0,0 @@\n-only\n",
            HunkAction::Stage,
        )
        .await
        .unwrap();
        let single_index = git
            .run_git(Some(dir.path()), &["show", ":single.txt"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(single_index, "");
    }

    #[tokio::test]
    async fn log_page_commit_files_diff_and_unborn_history() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        let unborn_page = git.log_page(dir.path(), 0, 100, false).await.unwrap();
        assert!(unborn_page.commits.is_empty());
        assert!(!unborn_page.has_more);

        std::fs::write(dir.path().join("alpha.txt"), "one\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let c1 = git.commit(dir.path(), "feat: first root commit").await.unwrap();

        std::fs::write(dir.path().join("beta.txt"), "two\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let c2 = git.commit(dir.path(), "feat: second commit").await.unwrap();

        let page1 = git.log_page(dir.path(), 0, 1, false).await.unwrap();
        assert_eq!(page1.commits.len(), 1);
        assert!(page1.has_more);
        assert_eq!(page1.next_skip, 1);
        assert_eq!(page1.commits[0].short_hash, c2.hash);

        let page2 = git.log_page(dir.path(), 1, 1, false).await.unwrap();
        assert_eq!(page2.commits.len(), 1);
        assert!(!page2.has_more);
        assert_eq!(page2.commits[0].short_hash, c1.hash);

        // 验证初始 commit（root commit）的文件清单与 Diff
        let root_files = git.commit_files(dir.path(), &c1.hash).await.unwrap();
        assert_eq!(root_files.len(), 1);
        assert_eq!(root_files[0].path, "alpha.txt");
        assert_eq!(root_files[0].status, "A");
        assert_eq!(root_files[0].additions, Some(1));
        assert_eq!(root_files[0].deletions, Some(0));

        let root_diff = git
            .commit_diff_file(dir.path(), &c1.hash, "alpha.txt")
            .await
            .unwrap();
        assert_eq!(root_diff.additions, 1);
        assert_eq!(root_diff.hunks.len(), 1);
    }

    #[tokio::test]
    async fn ignore_whitespace_diff_and_read_file_lines_range_work_together() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        let lines_content = (1..=30)
            .map(|i| format!("let v_{i} = {i};"))
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        std::fs::write(dir.path().join("code.rs"), &lines_content).unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let c1 = git.commit(dir.path(), "init code").await.unwrap();

        let indented = lines_content.replace("let v_15 = 15;", "  let v_15 = 15;  ");
        std::fs::write(dir.path().join("code.rs"), &indented).unwrap();

        let full_diff = git
            .diff_file_with_options(dir.path(), "code.rs", false, false, false)
            .await
            .unwrap();
        assert_eq!(full_diff.hunks.len(), 1);

        let no_ws_diff = git
            .diff_file_with_options(dir.path(), "code.rs", false, false, true)
            .await
            .unwrap();
        assert!(no_ws_diff.hunks.is_empty());

        let range = git
            .read_file_lines_range(
                dir.path(),
                "code.rs",
                &BlobSource::Commit(c1.hash.clone()),
                5,
                10,
            )
            .await
            .unwrap();
        assert_eq!(range.total_lines, 30);
        assert_eq!(range.start_line, 5);
        assert_eq!(range.end_line, 10);
        assert_eq!(range.lines[0], "let v_5 = 5;");
        assert_eq!(range.lines[5], "let v_10 = 10;");

        let head_range = git
            .read_file_lines_range(
                dir.path(),
                "code.rs",
                &BlobSource::Ref("HEAD".to_string()),
                1,
                3,
            )
            .await
            .unwrap();
        assert_eq!(head_range.lines.len(), 3);
    }

    #[tokio::test]
    async fn status_summaries_report_changes_commit_time_and_per_repo_errors() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        let empty = git
            .status_summaries(&[dir.path().to_string_lossy().into_owned()])
            .await;
        assert_eq!(empty.len(), 1);
        assert!(empty[0].error.is_none());
        assert_eq!(empty[0].last_commit_at, None);

        std::fs::write(dir.path().join("a.txt"), b"one").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: init").await.unwrap();
        std::fs::write(dir.path().join("a.txt"), b"two").unwrap();
        std::fs::write(dir.path().join("新文件.txt"), b"new").unwrap();

        let missing = dir.path().join("missing").to_string_lossy().into_owned();
        let repo = dir.path().to_string_lossy().into_owned();
        let paths = vec![repo.clone(), missing.clone(), repo.clone(), repo.clone(), repo.clone()];
        let summaries = git.status_summaries(&paths).await;
        assert_eq!(summaries.len(), paths.len());

        let ok = &summaries[0];
        assert_eq!(ok.path, repo);
        assert!(ok.error.is_none());
        assert!(!ok.is_detached);
        assert!(ok.branch.is_some());
        assert_eq!(ok.upstream, None);
        assert_eq!(ok.change_count, 2);
        assert!(ok.last_commit_at.unwrap_or(0) > 0);

        assert_eq!(summaries[1].path, missing);
        assert!(summaries[1].error.is_some());
        assert_eq!(summaries[1].upstream, None);
        assert_eq!(summaries[4], summaries[0]);
    }

    #[tokio::test]
    async fn read_blob_covers_every_source_and_status_exposes_content_keys() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);
        let rel = "assets/图标.png";
        std::fs::create_dir_all(dir.path().join("assets")).unwrap();

        let v1: &[u8] = b"\x89PNG\r\n\x1a\nv1\x00\xff";
        std::fs::write(dir.path().join(rel), v1).unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let c1 = git.commit(dir.path(), "feat: add icon").await.unwrap();

        let v2: &[u8] = b"\x89PNG\r\n\x1a\nv2-staged\x00";
        std::fs::write(dir.path().join(rel), v2).unwrap();
        git.stage_paths(dir.path(), &[rel.to_string()]).await.unwrap();
        let v3: &[u8] = b"\x89PNG\r\n\x1a\nv3-worktree";
        std::fs::write(dir.path().join(rel), v3).unwrap();

        let read = |source: BlobSource| {
            let git = &git;
            let path = dir.path().to_path_buf();
            async move { git.read_blob(&path, rel, &source).await }
        };
        assert_eq!(read(BlobSource::Head).await.unwrap(), v1);
        assert_eq!(read(BlobSource::Index).await.unwrap(), v2);
        assert_eq!(read(BlobSource::Worktree).await.unwrap(), v3);
        assert_eq!(read(BlobSource::Commit(c1.hash.clone())).await.unwrap(), v1);
        assert!(read(BlobSource::Parent(c1.hash.clone())).await.is_err());
        assert!(git
            .read_blob(dir.path(), "../outside.png", &BlobSource::Worktree)
            .await
            .is_err());

        let status = git.status(dir.path()).await.unwrap();
        let staged = status.staged.iter().find(|f| f.path == rel).unwrap();
        let unstaged = status.unstaged.iter().find(|f| f.path == rel).unwrap();
        assert!(staged.head_oid.is_some());
        assert_eq!(staged.index_oid, unstaged.index_oid);
        assert_ne!(staged.head_oid, staged.index_oid);
        assert!(staged.worktree_stamp.is_none());
        assert!(unstaged.worktree_stamp.as_deref().unwrap().ends_with(&format!("-{}", v3.len())));
    }

    #[tokio::test]
    async fn branch_create_checkout_merge_and_stash_flow() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);

        std::fs::write(dir.path().join("base.txt"), "v1\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "chore: base").await.unwrap();

        git.create_branch(dir.path(), "feat/m2", None, true)
            .await
            .unwrap();
        std::fs::write(dir.path().join("feat.txt"), "feature line\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: add feature file").await.unwrap();

        let branches = git.list_branches(dir.path()).await.unwrap();
        assert_eq!(branches.len(), 2);
        assert_eq!(branches[0].name, "feat/m2");
        assert!(branches[0].is_current);

        // 验证 Stash（含未跟踪文件）：push -> list -> apply -> pop -> drop
        std::fs::write(dir.path().join("scratch.txt"), "wip\n").unwrap();
        git.stash_push(
            dir.path(),
            Some("temp stash"),
            true,
            StashPushMode::All,
            &[],
        )
        .await
        .unwrap();
        assert!(!dir.path().join("scratch.txt").exists());

        let stashes = git.stash_list(dir.path()).await.unwrap();
        assert_eq!(stashes.len(), 1);
        assert_eq!(stashes[0].branch, "feat/m2");
        assert_eq!(stashes[0].message, "temp stash");
        assert!(!stashes[0].hash.is_empty());
        assert!(!stashes[0].short_hash.is_empty());

        let applied = git
            .stash_apply(dir.path(), &stashes[0].reference, false)
            .await
            .unwrap();
        assert!(!applied.conflicts);
        assert!(!applied.dropped);
        assert!(dir.path().join("scratch.txt").exists());
        std::fs::remove_file(dir.path().join("scratch.txt")).unwrap();

        let popped = git
            .stash_pop(dir.path(), &stashes[0].reference, false)
            .await
            .unwrap();
        assert!(!popped.conflicts);
        assert!(popped.dropped);
        assert!(dir.path().join("scratch.txt").exists());
        assert!(git.stash_list(dir.path()).await.unwrap().is_empty());

        git.stash_push(dir.path(), Some("drop me"), true, StashPushMode::All, &[])
            .await
            .unwrap();
        git.stash_drop(dir.path(), "stash@{0}").await.unwrap();
        assert!(git.stash_list(dir.path()).await.unwrap().is_empty());

        // 切换回 main 并合并 feat/m2，随后校验合并提交的文件清单
        git.checkout_branch(dir.path(), "main").await.unwrap();
        let merge_res = git.merge_branch(dir.path(), "feat/m2").await.unwrap();
        assert_eq!(merge_res.action, "merge");
        assert!(dir.path().join("feat.txt").exists());

        // 无效分支/储藏引用拦截
        assert!(git
            .create_branch(dir.path(), "--bad", None, true)
            .await
            .is_err());
        assert!(git.stash_drop(dir.path(), "stash@{bad}").await.is_err());
    }

    #[tokio::test]
    async fn full_branch_crud_remote_ops_commit_merge_strategies_and_conflict_abort() {
        let remote_dir = tempdir().expect("create bare remote");
        assert!(StdCommand::new("git")
            .args(["init", "--bare"])
            .current_dir(remote_dir.path())
            .status()
            .unwrap()
            .success());

        let dir = init_temp_repo();
        let remote_url = remote_dir.path().to_string_lossy().into_owned();
        assert!(StdCommand::new("git")
            .args(["remote", "add", "origin", &remote_url])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());

        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);

        std::fs::write(dir.path().join("shared.txt"), "base\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let base = git.commit(dir.path(), "chore: base").await.unwrap();

        // 在不切换分支的情况下基于提交哈希创建本地分支
        git.create_branch(dir.path(), "feat/no-switch", Some(&base.hash), false)
            .await
            .unwrap();
        let cur_status = git.status(dir.path()).await.unwrap();
        assert_eq!(cur_status.branch, "main");

        // 重命名并验证当前分支禁止删除
        git.rename_branch(dir.path(), "feat/no-switch", "feat/renamed")
            .await
            .unwrap();
        assert!(git.delete_branch(dir.path(), "main", false).await.is_err());

        // 在 feat/renamed 制造未合并提交：-d 拦截，-D 强制删除成功
        git.checkout_branch(dir.path(), "feat/renamed").await.unwrap();
        std::fs::write(dir.path().join("unmerged.txt"), "wip\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: unmerged commit").await.unwrap();
        git.checkout_branch(dir.path(), "main").await.unwrap();

        assert!(git
            .delete_branch(dir.path(), "feat/renamed", false)
            .await
            .is_err());
        git.delete_branch(dir.path(), "feat/renamed", true)
            .await
            .unwrap();

        // 推送与远程分支 CRUD（列出、检出为本地分支、删除远程分支）
        git.push_branch(dir.path(), "main").await.unwrap();
        git.create_branch(dir.path(), "feat/remote-demo", None, true)
            .await
            .unwrap();
        std::fs::write(dir.path().join("remote.txt"), "remote\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let remote_tip = git.commit(dir.path(), "feat: remote tip").await.unwrap();
        git.push_branch(dir.path(), "feat/remote-demo")
            .await
            .unwrap();

        git.checkout_branch(dir.path(), "main").await.unwrap();
        git.delete_branch(dir.path(), "feat/remote-demo", true)
            .await
            .unwrap();

        let listed = git.list_branches(dir.path()).await.unwrap();
        assert!(listed
            .iter()
            .any(|b| b.is_remote && b.name == "origin/feat/remote-demo"));
        assert!(!listed.iter().any(|b| b.name == "origin/HEAD"));

        // 按当前分支过滤日志应不包含 remote_tip
        let current_only_log = git.log_page(dir.path(), 0, 50, true).await.unwrap();
        assert!(!current_only_log
            .commits
            .iter()
            .any(|c| c.short_hash == remote_tip.hash));

        // 检出远程分支为本地分支并验证跟踪关系
        let checked_local = git
            .checkout_remote_branch(dir.path(), "origin/feat/remote-demo", Some("local/tracked"))
            .await
            .unwrap();
        assert_eq!(checked_local, "local/tracked");
        git.checkout_branch(dir.path(), "main").await.unwrap();

        // 使用 --no-ff 合并历史提交点并验证当前分支已包含该提交
        let no_ff_res = git
            .merge_target(dir.path(), &remote_tip.hash, MergeStrategy::NoFf, false)
            .await
            .unwrap();
        assert!(!no_ff_res.has_conflicts);
        assert!(!no_ff_res.pending_commit);
        let after_merge_log = git.log_page(dir.path(), 0, 50, true).await.unwrap();
        assert!(after_merge_log
            .commits
            .iter()
            .any(|c| c.short_hash == remote_tip.hash));

        // 合并后安全删除 (-d) 与删除远程分支
        git.delete_branch(dir.path(), "local/tracked", false)
            .await
            .unwrap();
        git.delete_remote_branch(dir.path(), "origin/feat/remote-demo")
            .await
            .unwrap();

        // --squash 合并分支改动到暂存区
        git.create_branch(dir.path(), "feat/squash-me", None, true)
            .await
            .unwrap();
        std::fs::write(dir.path().join("squashed.txt"), "sq\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: squash item").await.unwrap();
        git.checkout_branch(dir.path(), "main").await.unwrap();
        let sq_res = git
            .merge_target(dir.path(), "feat/squash-me", MergeStrategy::Squash, false)
            .await
            .unwrap();
        assert!(!sq_res.has_conflicts);
        assert!(sq_res.pending_commit);
        let sq_status = git.status(dir.path()).await.unwrap();
        assert!(sq_status.staged.iter().any(|f| f.path == "squashed.txt"));
        git.commit(dir.path(), "feat: commit squashed").await.unwrap();

        // 构造真实合并冲突 -> 验证 is_merging/merge_head/merge_message -> 中止合并
        git.create_branch(dir.path(), "feat/conflict", Some(&base.hash), true)
            .await
            .unwrap();
        std::fs::write(dir.path().join("shared.txt"), "from-conflict-branch\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: conflict side").await.unwrap();

        git.checkout_branch(dir.path(), "main").await.unwrap();
        std::fs::write(dir.path().join("shared.txt"), "from-main-branch\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: main side").await.unwrap();

        let conflict_res = git
            .merge_target(dir.path(), "feat/conflict", MergeStrategy::NoFf, false)
            .await
            .unwrap();
        assert!(conflict_res.has_conflicts);
        assert!(conflict_res.pending_commit);
        assert!(conflict_res
            .conflicted_files
            .contains(&"shared.txt".to_string()));

        let merging_status = git.status(dir.path()).await.unwrap();
        assert!(merging_status.is_merging);
        assert!(merging_status.merge_head.is_some());
        assert!(merging_status.merge_message.is_some());

        git.merge_abort(dir.path()).await.unwrap();
        let aborted_status = git.status(dir.path()).await.unwrap();
        assert!(!aborted_status.is_merging);
        assert!(aborted_status.merge_head.is_none());

        // 检出历史提交（分离头指针）
        let detached = git.checkout_commit(dir.path(), &base.hash).await.unwrap();
        assert_eq!(detached, base.hash);
        let detached_status = git.status(dir.path()).await.unwrap();
        assert!(detached_status.is_detached);
    }

    #[tokio::test]
    async fn push_fetch_and_pull_against_local_bare_remote() {
        let remote_dir = tempdir().expect("create bare remote dir");
        assert!(StdCommand::new("git")
            .args(["init", "--bare"])
            .current_dir(remote_dir.path())
            .status()
            .unwrap()
            .success());

        let local_a = init_temp_repo();
        let local_b = init_temp_repo();
        let remote_url = remote_dir.path().to_string_lossy().into_owned();

        for repo in [local_a.path(), local_b.path()] {
            assert!(StdCommand::new("git")
                .args(["remote", "add", "origin", &remote_url])
                .current_dir(repo)
                .status()
                .unwrap()
                .success());
        }

        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        std::fs::write(local_a.path().join("sync.txt"), "hello\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        git.commit(local_a.path(), "feat: sync test").await.unwrap();

        let push_res = git.push(local_a.path()).await.unwrap();
        assert_eq!(push_res.action, "push");

        let fetch_res = git.fetch(local_b.path()).await.unwrap();
        assert_eq!(fetch_res.action, "fetch");

        assert!(StdCommand::new("git")
            .args(["checkout", "-b", "main", "origin/main"])
            .current_dir(local_b.path())
            .status()
            .unwrap()
            .success());

        std::fs::write(local_a.path().join("sync.txt"), "hello world\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        git.commit(local_a.path(), "feat: second push").await.unwrap();
        git.push(local_a.path()).await.unwrap();

        let pull_res = git.pull(local_b.path()).await.unwrap();
        assert_eq!(pull_res.action, "pull");
        let synced_text = std::fs::read_to_string(local_b.path().join("sync.txt")).unwrap();
        assert_eq!(synced_text, "hello world\n");
    }

    #[tokio::test]
    async fn push_branches_handles_multiple_branches_up_to_date_new_and_partial_rejection() {
        let origin_dir = tempdir().expect("create bare origin dir");
        let mirror_dir = tempdir().expect("create bare mirror dir");
        for bare in [origin_dir.path(), mirror_dir.path()] {
            assert!(StdCommand::new("git")
                .args(["init", "--bare"])
                .current_dir(bare)
                .status()
                .unwrap()
                .success());
        }

        let local = init_temp_repo();
        let origin_url = origin_dir.path().to_string_lossy().into_owned();
        let mirror_url = mirror_dir.path().to_string_lossy().into_owned();
        for (name, url) in [("origin", &origin_url), ("mirror", &mirror_url)] {
            assert!(StdCommand::new("git")
                .args(["remote", "add", name, url])
                .current_dir(local.path())
                .status()
                .unwrap()
                .success());
        }

        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);

        // 1. 准备 main（领先待快进）、feat/synced（已同步）、feat/new（未发布）、feat/behind（分叉被拒）
        std::fs::write(local.path().join("base.txt"), "base\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "chore: base").await.unwrap();
        git.push_branch(local.path(), "main").await.unwrap();

        git.create_branch(local.path(), "feat/synced", None, true)
            .await
            .unwrap();
        std::fs::write(local.path().join("synced.txt"), "s1\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: synced").await.unwrap();
        git.push_branch(local.path(), "feat/synced").await.unwrap();

        git.create_branch(local.path(), "feat/behind", None, true)
            .await
            .unwrap();
        std::fs::write(local.path().join("behind.txt"), "remote-ahead\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: remote ahead").await.unwrap();
        git.push_branch(local.path(), "feat/behind").await.unwrap();
        // 本地回退并分叉，制造非快进拒绝
        assert!(StdCommand::new("git")
            .args(["reset", "--hard", "HEAD~1"])
            .current_dir(local.path())
            .status()
            .unwrap()
            .success());
        std::fs::write(local.path().join("behind-local.txt"), "diverged\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: diverged local")
            .await
            .unwrap();

        git.checkout_branch(local.path(), "main").await.unwrap();
        std::fs::write(local.path().join("base.txt"), "main-v2\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: main advance").await.unwrap();

        git.create_branch(local.path(), "feat/new", None, true)
            .await
            .unwrap();
        std::fs::write(local.path().join("new.txt"), "n1\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: new branch").await.unwrap();

        // 单次请求批量推送 4 个分支（含部分成功与部分拒绝），同时校验未发布分支自动绑定上游
        let res = git
            .push_branches(
                local.path(),
                &[
                    "main".to_string(),
                    "feat/synced".to_string(),
                    "feat/new".to_string(),
                    "feat/behind".to_string(),
                ],
            )
            .await
            .unwrap();
        assert_eq!(res.action, "push");
        assert_eq!(res.pushed, vec!["main".to_string(), "feat/new".to_string()]);
        assert_eq!(res.up_to_date, vec!["feat/synced".to_string()]);
        assert_eq!(res.failed.len(), 1);
        assert_eq!(res.failed[0].branch, "feat/behind");
        assert!(res.summary.contains("2 pushed"));
        assert!(res.summary.contains("1 up to date"));
        assert!(res.summary.contains("1 failed"));

        let new_upstream = StdCommand::new("git")
            .args([
                "rev-parse",
                "--abbrev-ref",
                "--symbolic-full-name",
                "feat/new@{u}",
            ])
            .current_dir(local.path())
            .output()
            .unwrap();
        assert!(new_upstream.status.success());
        assert_eq!(
            String::from_utf8_lossy(&new_upstream.stdout).trim(),
            "origin/feat/new"
        );

        // 2. 跨不同远端（origin 与 mirror）的分支在同一次调用中分别按批次推送成功
        git.create_branch(local.path(), "feat/mirror", Some("main"), true)
            .await
            .unwrap();
        std::fs::write(local.path().join("mirror.txt"), "m1\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: mirror commit")
            .await
            .unwrap();
        assert!(StdCommand::new("git")
            .args(["push", "-u", "mirror", "feat/mirror"])
            .current_dir(local.path())
            .status()
            .unwrap()
            .success());
        std::fs::write(local.path().join("mirror.txt"), "m2\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: mirror advance")
            .await
            .unwrap();

        git.checkout_branch(local.path(), "main").await.unwrap();
        std::fs::write(local.path().join("base.txt"), "main-v3\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: main v3").await.unwrap();

        let multi_remote_res = git
            .push_branches(
                local.path(),
                &["main".to_string(), "feat/mirror".to_string()],
            )
            .await
            .unwrap();
        assert!(multi_remote_res.failed.is_empty());
        assert_eq!(
            multi_remote_res.pushed,
            vec!["main".to_string(), "feat/mirror".to_string()]
        );

        // 3. 空列表、非法分支名、不存在分支与全失败返回 Err
        assert!(git.push_branches(local.path(), &[]).await.is_err());
        assert!(git
            .push_branches(local.path(), &["--bad".to_string()])
            .await
            .is_err());
        assert!(git
            .push_branches(local.path(), &["no-such-branch".to_string()])
            .await
            .is_err());
        assert!(git
            .push_branches(local.path(), &["feat/behind".to_string()])
            .await
            .is_err());
    }

    #[tokio::test]
    async fn push_branches_and_tags_to_multiple_remotes_preserves_primary_upstream() {
        let origin_dir = tempdir().expect("create bare origin dir");
        let github_dir = tempdir().expect("create bare github dir");
        for bare in [origin_dir.path(), github_dir.path()] {
            assert!(StdCommand::new("git")
                .args(["init", "--bare"])
                .current_dir(bare)
                .status()
                .unwrap()
                .success());
        }

        let local = init_temp_repo();
        let origin_url = origin_dir.path().to_string_lossy().into_owned();
        let github_url = github_dir.path().to_string_lossy().into_owned();
        for (name, url) in [("origin", &origin_url), ("github", &github_url)] {
            assert!(StdCommand::new("git")
                .args(["remote", "add", name, url])
                .current_dir(local.path())
                .status()
                .unwrap()
                .success());
        }

        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);

        std::fs::write(local.path().join("app.txt"), "v1\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "chore: init").await.unwrap();
        git.push_branch(local.path(), "main").await.unwrap();

        git.create_branch(local.path(), "feat/new", Some("main"), true)
            .await
            .unwrap();
        std::fs::write(local.path().join("feat.txt"), "feat\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: new feature").await.unwrap();
        git.create_tag(local.path(), "v1.0.0", None, None, false)
            .await
            .unwrap();

        let branch_list = vec!["main".to_string(), "feat/new".to_string()];
        let (origin_res, github_res) = tokio::try_join!(
            git.push_branches_with_options(
                local.path(),
                &branch_list,
                Some("origin"),
                Some(true),
                None,
            ),
            git.push_branches_with_options(
                local.path(),
                &branch_list,
                Some("github"),
                Some(false),
                None,
            ),
        )
        .unwrap();
        assert!(origin_res.failed.is_empty());
        assert!(github_res.failed.is_empty());

        let (origin_tags, github_tags) = tokio::try_join!(
            git.push_tags_with_options(local.path(), Some("origin"), None),
            git.push_tags_with_options(local.path(), Some("github"), None),
        )
        .unwrap();
        assert_eq!(origin_tags.action, "push-tags");
        assert_eq!(github_tags.action, "push-tags");

        // 两个裸仓均收到分支与标签
        for bare in [origin_dir.path(), github_dir.path()] {
            for ref_name in [
                "refs/heads/main",
                "refs/heads/feat/new",
                "refs/tags/v1.0.0",
            ] {
                assert!(StdCommand::new("git")
                    .args(["show-ref", "--verify", "--quiet", ref_name])
                    .current_dir(bare)
                    .status()
                    .unwrap()
                    .success());
            }
        }

        // 新分支上游只绑定 origin，不会被 github 覆盖
        let feat_upstream = StdCommand::new("git")
            .args([
                "rev-parse",
                "--abbrev-ref",
                "--symbolic-full-name",
                "feat/new@{u}",
            ])
            .current_dir(local.path())
            .output()
            .unwrap();
        assert!(feat_upstream.status.success());
        assert_eq!(
            String::from_utf8_lossy(&feat_upstream.stdout).trim(),
            "origin/feat/new"
        );

        // 仅推送未发布分支至副远端且 set_upstream=false 时不自动绑定 upstream
        git.create_branch(local.path(), "feat/gh-only", Some("main"), true)
            .await
            .unwrap();
        std::fs::write(local.path().join("gh.txt"), "gh\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: gh only").await.unwrap();

        let gh_only = git
            .push_branches_with_options(
                local.path(),
                &["feat/gh-only".to_string()],
                Some("github"),
                Some(false),
                None,
            )
            .await
            .unwrap();
        assert!(gh_only.failed.is_empty());

        let gh_upstream = StdCommand::new("git")
            .args([
                "rev-parse",
                "--abbrev-ref",
                "--symbolic-full-name",
                "feat/gh-only@{u}",
            ])
            .current_dir(local.path())
            .output()
            .unwrap();
        assert!(!gh_upstream.status.success());

        // 不存在的远端报错
        assert!(git
            .push_branches_with_options(
                local.path(),
                &["main".to_string()],
                Some("nonexistent"),
                Some(false),
                None,
            )
            .await
            .is_err());
    }

    #[tokio::test]
    async fn worktree_multi_agent_list_occupation_detached_log_and_safe_remove() {
        let root_parent = tempdir().expect("create parent temp dir");
        let main_dir = root_parent.path().join("main-repo");
        std::fs::create_dir_all(&main_dir).unwrap();

        for args in [
            vec!["init", "-b", "main"],
            vec!["config", "user.name", "MonoGit Test"],
            vec!["config", "user.email", "test@monogit.local"],
        ] {
            assert!(StdCommand::new("git")
                .args(&args)
                .current_dir(&main_dir)
                .status()
                .unwrap()
                .success());
        }

        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        std::fs::write(main_dir.join("base.txt"), "base\n").unwrap();
        git.stage_paths(&main_dir, &[]).await.unwrap();
        git.commit(&main_dir, "chore: base").await.unwrap();

        let antigravity_wt_path = root_parent
            .path()
            .join(".gemini/antigravity/worktrees/demo/feat-wt");
        let antigravity_wt = git
            .add_worktree(
                &main_dir,
                antigravity_wt_path.to_str().unwrap(),
                "new-branch",
                Some("feat/wt"),
                None,
            )
            .await
            .unwrap();
        assert_eq!(antigravity_wt.agent, "antigravity");
        assert_eq!(antigravity_wt.branch.as_deref(), Some("feat/wt"));

        let codex_wt_path = root_parent.path().join(".codex/worktrees/99aa/main-repo");
        let codex_wt = git
            .add_worktree(
                &main_dir,
                codex_wt_path.to_str().unwrap(),
                "detach",
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(codex_wt.agent, "codex");
        assert_eq!(codex_wt.name, "99aa");
        assert!(codex_wt.is_detached);

        // 在 detached 的 Codex worktree 提交一次提交，验证 history 对 detached HEAD 可见
        std::fs::write(Path::new(&codex_wt.path).join("codex.txt"), "codex commit\n").unwrap();
        git.stage_paths(Path::new(&codex_wt.path), &[])
            .await
            .unwrap();
        let codex_commit = git
            .commit(Path::new(&codex_wt.path), "feat: codex detached commit")
            .await
            .unwrap();
        let codex_log = git
            .log_page(Path::new(&codex_wt.path), 0, 50, false)
            .await
            .unwrap();
        assert!(codex_log
            .commits
            .iter()
            .any(|c| c.short_hash == codex_commit.hash));

        // 在 Antigravity worktree 制造一条未提交变更，验证 list_worktrees 脏状态统计
        std::fs::write(Path::new(&antigravity_wt.path).join("wip.txt"), "dirty\n").unwrap();

        let listed = git.list_worktrees(&main_dir).await.unwrap();
        assert_eq!(listed.len(), 3);
        let listed_ag = listed.iter().find(|w| w.path == antigravity_wt.path).unwrap();
        assert!(listed_ag.is_dirty);
        assert_eq!(listed_ag.change_count, 1);

        // 分支列表反查工作树占用，且从主工作树 checkout 已占用分支会返回清晰错误
        let branches = git.list_branches(&main_dir).await.unwrap();
        let occupied_branch = branches.iter().find(|b| b.name == "feat/wt").unwrap();
        assert_eq!(
            occupied_branch.worktree_path.as_deref(),
            Some(antigravity_wt.path.as_str())
        );
        assert_eq!(occupied_branch.worktree_agent.as_deref(), Some("antigravity"));
        assert!(git.checkout_branch(&main_dir, "feat/wt").await.is_err());

        // 禁止移除主工作树；脏 linked worktree 需 force 才能移除
        assert!(git
            .remove_worktree(&main_dir, &listed[0].path, false)
            .await
            .is_err());
        assert!(git
            .remove_worktree(&main_dir, &antigravity_wt.path, false)
            .await
            .is_err());
        git.remove_worktree(&main_dir, &antigravity_wt.path, true)
            .await
            .unwrap();

        // 外部直接删除 Codex 目录后，通过 prune_worktrees 自动清理残留记录
        std::fs::remove_dir_all(&codex_wt.path).unwrap();
        git.prune_worktrees(&main_dir).await.unwrap();
        let final_list = git.list_worktrees(&main_dir).await.unwrap();
        assert_eq!(final_list.len(), 1);
    }

    #[tokio::test]
    async fn worktree_lock_ahead_status_and_merge_cleanup_handle_clean_and_conflict() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let main_dir = std::fs::canonicalize(dir.path()).unwrap();
        let wt_root = tempfile::tempdir().unwrap();

        std::fs::write(main_dir.join("README.md"), "# MonoGit Test\n").unwrap();
        git.stage_paths(&main_dir, &[]).await.unwrap();
        git.commit(&main_dir, "chore: initial").await.unwrap();

        // 1. Add a worktree on feat/clean and commit a new file
        let wt_clean_path = wt_root.path().join("clean-branch");
        let wt_clean = git
            .add_worktree(
                &main_dir,
                wt_clean_path.to_str().unwrap(),
                "new-branch",
                Some("feat/clean"),
                None,
            )
            .await
            .unwrap();
        std::fs::write(Path::new(&wt_clean.path).join("feature.txt"), "clean feature\n").unwrap();
        git.stage_paths(Path::new(&wt_clean.path), &[])
            .await
            .unwrap();
        git.commit(Path::new(&wt_clean.path), "feat: clean addition")
            .await
            .unwrap();

        // Verify ahead_of_main and lock/unlock lifecycle
        let listed = git.list_worktrees(&main_dir).await.unwrap();
        let wt_entry = listed.iter().find(|w| w.path == wt_clean.path).unwrap();
        assert_eq!(wt_entry.ahead_of_main, 1);
        assert!(!wt_entry.is_merged_into_main);
        assert_eq!(wt_entry.main_branch.as_deref(), Some("main"));

        git.lock_worktree(&main_dir, &wt_clean.path, Some("agent testing"))
            .await
            .unwrap();
        assert!(git
            .remove_worktree(&main_dir, &wt_clean.path, false)
            .await
            .is_err());
        git.unlock_worktree(&main_dir, &wt_clean.path)
            .await
            .unwrap();

        // Squash merge & auto-commit + cleanup removes worktree and allows force branch deletion
        let outcome = git
            .merge_worktree_into_main(
                &main_dir,
                &wt_clean.path,
                MergeStrategy::Squash,
                Some("feat: squashed clean feature"),
                true,
            )
            .await
            .unwrap();
        assert!(!outcome.merge_result.has_conflicts);
        assert!(!outcome.merge_result.pending_commit);
        git.remove_worktree(&main_dir, &outcome.source_wt.path, false)
            .await
            .unwrap();
        git.delete_branch(&main_dir, &outcome.source_branch, true)
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(main_dir.join("feature.txt")).unwrap(),
            "clean feature\n"
        );

        // 2. Conflict guard: merge conflict preserves source worktree & branch intact
        let wt_conflict_path = wt_root.path().join("conflict-branch");
        let wt_conflict = git
            .add_worktree(
                &main_dir,
                wt_conflict_path.to_str().unwrap(),
                "new-branch",
                Some("feat/conflict"),
                None,
            )
            .await
            .unwrap();
        std::fs::write(main_dir.join("shared.txt"), "main line\n").unwrap();
        git.stage_paths(&main_dir, &[]).await.unwrap();
        git.commit(&main_dir, "main: shared change").await.unwrap();

        std::fs::write(Path::new(&wt_conflict.path).join("shared.txt"), "wt line\n").unwrap();
        git.stage_paths(Path::new(&wt_conflict.path), &[])
            .await
            .unwrap();
        git.commit(Path::new(&wt_conflict.path), "wt: shared change")
            .await
            .unwrap();

        let conflict_outcome = git
            .merge_worktree_into_main(
                &main_dir,
                &wt_conflict.path,
                MergeStrategy::Default,
                None,
                true,
            )
            .await
            .unwrap();
        assert!(conflict_outcome.merge_result.has_conflicts);
        assert!(Path::new(&wt_conflict.path).exists());
        assert!(git
            .list_worktrees(&main_dir)
            .await
            .unwrap()
            .iter()
            .any(|w| w.path == wt_conflict.path));
    }

    #[tokio::test]
    async fn tag_create_list_push_fetch_commit_detail_and_delete_flow() {
        let remote_dir = tempdir().expect("create bare remote dir");
        assert!(StdCommand::new("git")
            .args(["init", "--bare"])
            .current_dir(remote_dir.path())
            .status()
            .unwrap()
            .success());

        let local_a = init_temp_repo();
        let local_b = init_temp_repo();
        let remote_url = remote_dir.path().to_string_lossy().into_owned();
        for repo in [local_a.path(), local_b.path()] {
            assert!(StdCommand::new("git")
                .args(["remote", "add", "origin", &remote_url])
                .current_dir(repo)
                .status()
                .unwrap()
                .success());
        }

        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        // 无提交时列表为空且创建默认 HEAD 标签报错
        assert!(git.list_tags(local_a.path()).await.unwrap().is_empty());
        assert!(git
            .create_tag(local_a.path(), "v0.0.1", None, None, false)
            .await
            .is_err());

        std::fs::write(local_a.path().join("app.txt"), "v1\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        let c1 = git.commit(local_a.path(), "chore: initial").await.unwrap();
        git.push(local_a.path()).await.unwrap();

        // 轻量标签指向第一次提交
        git.create_tag(local_a.path(), "v0.1.0", Some(&c1.hash), None, false)
            .await
            .unwrap();

        std::fs::write(local_a.path().join("app.txt"), "v2\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        let c2 = git.commit(local_a.path(), "feat: release v1").await.unwrap();
        git.push(local_a.path()).await.unwrap();

        // 附注标签含多行说明及 # 开头文本，确保 --cleanup=verbatim 完整保留
        git.create_tag(
            local_a.path(),
            "v1.0.0",
            None,
            Some("Release 1.0\n\n# Changelog\n- line 1"),
            false,
        )
        .await
        .unwrap();

        let tags = git.list_tags(local_a.path()).await.unwrap();
        assert_eq!(tags.len(), 2);
        let annotated = tags.iter().find(|t| t.name == "v1.0.0").unwrap();
        assert!(annotated.is_annotated);
        assert_eq!(annotated.short_hash, c2.hash);
        assert_eq!(annotated.message, "Release 1.0\n\n# Changelog\n- line 1");

        let lightweight = tags.iter().find(|t| t.name == "v0.1.0").unwrap();
        assert!(!lightweight.is_annotated);
        assert_eq!(lightweight.short_hash, c1.hash);
        assert!(lightweight.message.is_empty());

        // 通过 commit_detail 读取指定提交完整详情与标签引用
        let detail = git
            .commit_detail(local_a.path(), &annotated.commit_hash)
            .await
            .unwrap()
            .expect("commit detail should exist");
        assert_eq!(detail.hash, annotated.commit_hash);
        assert!(detail
            .refs
            .iter()
            .any(|r| r.kind == "tag" && r.name == "v1.0.0"));

        // 推送单个标签 & 推送全部标签，然后在 local_b 中 fetch 验证可达标签自动拉取
        let push_one = git.push_tag(local_a.path(), "v0.1.0").await.unwrap();
        assert_eq!(push_one.action, "push-tag");
        let push_all = git.push_tags(local_a.path()).await.unwrap();
        assert_eq!(push_all.action, "push-tags");

        git.fetch(local_b.path()).await.unwrap();
        let fetched_tags = git.list_tags(local_b.path()).await.unwrap();
        assert_eq!(fetched_tags.len(), 2);

        // 本地删除与远端删除
        git.delete_tag(local_a.path(), "v0.1.0").await.unwrap();
        let del_remote = git.delete_remote_tag(local_a.path(), "v0.1.0").await.unwrap();
        assert_eq!(del_remote.action, "delete-remote-tag");

        let remaining = git.list_tags(local_a.path()).await.unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].name, "v1.0.0");
    }

    #[tokio::test]
    async fn merge_preview_candidates_no_commit_and_conflict_resolution_flow() {
        let dir = tempdir().expect("create temp repo");
        assert!(StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        for args in [
            ["config", "user.name", "DeveloperDawn"],
            ["config", "user.email", "dawn@monogit.dev"],
        ] {
            assert!(StdCommand::new("git")
                .args(args)
                .current_dir(dir.path())
                .status()
                .unwrap()
                .success());
        }

        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        std::fs::write(dir.path().join("base.txt"), "v0\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let base = git.commit(dir.path(), "chore: base").await.unwrap();

        // 在更新分支 feat/ahead 上连续提交两个节点
        git.create_branch(dir.path(), "feat/ahead", None, true)
            .await
            .unwrap();
        std::fs::write(dir.path().join("step1.txt"), "s1\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let step1 = git.commit(dir.path(), "feat: step 1").await.unwrap();

        std::fs::write(dir.path().join("step2.txt"), "s2\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let step2 = git.commit(dir.path(), "feat: step 2").await.unwrap();

        git.create_tag(
            dir.path(),
            "v1.1.0-rc",
            Some(&step2.hash),
            Some("Annotated RC tag"),
            false,
        )
        .await
        .unwrap();

        // 切回落后的 main 分支
        git.checkout_branch(dir.path(), "main").await.unwrap();

        // 候选查询：只应列出尚未合入 main 的节点（按分支与按全部分支一致）
        let branch_candidates = git
            .log_merge_candidates(dir.path(), Some("feat/ahead"), 0, 50)
            .await
            .unwrap();
        assert_eq!(branch_candidates.commits.len(), 2);
        assert_eq!(branch_candidates.commits[0].short_hash, step2.hash);
        assert_eq!(branch_candidates.commits[1].short_hash, step1.hash);

        let all_candidates = git
            .log_merge_candidates(dir.path(), None, 0, 50)
            .await
            .unwrap();
        assert_eq!(all_candidates.commits.len(), 2);

        // 对中间节点 step1 做合并预检：可快进，仅合入 1 个提交
        let mid_preview = git.merge_preview(dir.path(), &step1.hash).await.unwrap();
        assert!(!mid_preview.already_merged);
        assert!(mid_preview.can_fast_forward);
        assert_eq!(mid_preview.incoming_count, 1);
        assert_eq!(mid_preview.head_ahead_count, 0);
        assert_eq!(mid_preview.merge_base_short_hash.as_deref(), Some(base.hash.as_str()));

        // 对附注标签做合并预检：自动解包到 step2，合入 2 个提交
        let tag_preview = git
            .merge_preview(dir.path(), "refs/tags/v1.1.0-rc")
            .await
            .unwrap();
        assert!(!tag_preview.already_merged);
        assert!(tag_preview.can_fast_forward);
        assert_eq!(tag_preview.incoming_count, 2);
        assert_eq!(tag_preview.target_short_hash, step2.hash);

        // 使用 --no-commit 合并中间节点 step1：即使可快进也应暂停并写入 MERGE_HEAD
        let no_commit_res = git
            .merge_target(dir.path(), &step1.hash, MergeStrategy::Default, true)
            .await
            .unwrap();
        assert!(!no_commit_res.has_conflicts);
        assert!(no_commit_res.pending_commit);
        let no_commit_status = git.status(dir.path()).await.unwrap();
        assert!(no_commit_status.is_merging);
        assert!(no_commit_status.merge_head.is_some());
        assert!(no_commit_status.staged.iter().any(|f| f.path == "step1.txt"));

        // 提交完成 --no-commit 合并，随后校验候选仅剩 step2
        git.commit(dir.path(), "merge: step 1").await.unwrap();
        let after_step1_preview = git.merge_preview(dir.path(), &step1.hash).await.unwrap();
        assert!(after_step1_preview.already_merged);
        let remaining_candidates = git
            .log_merge_candidates(dir.path(), Some("feat/ahead"), 0, 50)
            .await
            .unwrap();
        assert_eq!(remaining_candidates.commits.len(), 1);
        assert_eq!(remaining_candidates.commits[0].short_hash, step2.hash);

        // 构造分叉 + 文本冲突 (UU) + 修改/删除冲突 (UD)
        git.create_branch(dir.path(), "feat/diverged", Some(&base.hash), true)
            .await
            .unwrap();
        std::fs::write(dir.path().join("conflict.txt"), "feature-line\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: diverged branch").await.unwrap();

        git.checkout_branch(dir.path(), "main").await.unwrap();
        std::fs::write(dir.path().join("conflict.txt"), "main-line\n").unwrap();
        std::fs::write(dir.path().join("drop-in-theirs.txt"), "keep-or-drop\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: main conflict setup").await.unwrap();

        // 在 feat/ud 分支删除 drop-in-theirs.txt 同时修改 conflict.txt
        git.create_branch(dir.path(), "feat/ud", Some("HEAD"), true)
            .await
            .unwrap();
        std::fs::remove_file(dir.path().join("drop-in-theirs.txt")).unwrap();
        std::fs::write(dir.path().join("conflict.txt"), "ud-theirs-line\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: delete file and edit conflict").await.unwrap();

        // 再切回 main 修改两个文件制造真实分叉
        git.checkout_branch(dir.path(), "main").await.unwrap();
        std::fs::write(dir.path().join("conflict.txt"), "main-ud-line\n").unwrap();
        std::fs::write(dir.path().join("drop-in-theirs.txt"), "modified-on-main\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: main diverged edits").await.unwrap();

        let diverged_preview = git.merge_preview(dir.path(), "feat/ud").await.unwrap();
        assert!(!diverged_preview.already_merged);
        assert!(!diverged_preview.can_fast_forward);
        assert_eq!(diverged_preview.incoming_count, 1);
        assert!(diverged_preview.head_ahead_count >= 1);
        assert!(diverged_preview.merge_base_short_hash.is_some());

        let conflict_res = git
            .merge_target(dir.path(), "feat/ud", MergeStrategy::Default, false)
            .await
            .unwrap();
        assert!(conflict_res.has_conflicts);
        assert!(conflict_res.pending_commit);
        assert!(conflict_res.conflicted_files.contains(&"conflict.txt".to_string()));
        assert!(conflict_res
            .conflicted_files
            .contains(&"drop-in-theirs.txt".to_string()));

        // 验证 UU 冲突文件 diff_file 能解析出非空 hunks（Combined Diff）
        let conflict_diff = git
            .diff_file(dir.path(), "conflict.txt", false, false)
            .await
            .unwrap();
        assert!(!conflict_diff.hunks.is_empty());

        // 用 Theirs 解决文本冲突 + 用 Theirs 解决 UD 删除冲突（自动 git rm）
        git.resolve_conflict(dir.path(), "conflict.txt", ConflictResolution::Theirs)
            .await
            .unwrap();
        git.resolve_conflict(dir.path(), "drop-in-theirs.txt", ConflictResolution::Theirs)
            .await
            .unwrap();

        let resolved_status = git.status(dir.path()).await.unwrap();
        assert!(!resolved_status.unstaged.iter().any(|f| f.status == "U"));
        assert_eq!(
            std::fs::read_to_string(dir.path().join("conflict.txt")).unwrap(),
            "ud-theirs-line\n"
        );
        assert!(!dir.path().join("drop-in-theirs.txt").exists());

        // 也能走 MarkResolved 流程并最终完成合并提交
        std::fs::write(dir.path().join("conflict.txt"), "manual-edit\n").unwrap();
        git.resolve_conflict(dir.path(), "conflict.txt", ConflictResolution::MarkResolved)
            .await
            .unwrap();
        git.commit(dir.path(), "merge: resolved conflicts").await.unwrap();
        let clean_status = git.status(dir.path()).await.unwrap();
        assert!(!clean_status.is_merging);

        // 也验证 Ours 在另一分叉分支上的表现
        let ours_conflict = git
            .merge_target(dir.path(), "feat/diverged", MergeStrategy::Default, false)
            .await
            .unwrap();
        assert!(ours_conflict.has_conflicts);
        git.resolve_conflict(dir.path(), "conflict.txt", ConflictResolution::Ours)
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("conflict.txt")).unwrap(),
            "manual-edit\n"
        );
        git.merge_abort(dir.path()).await.unwrap();
    }

    #[tokio::test]
    async fn remote_crud_probe_and_has_remote_summary_flow() {
        let bare_origin = tempdir().expect("create bare origin");
        let bare_upstream = tempdir().expect("create bare upstream");
        for bare in [bare_origin.path(), bare_upstream.path()] {
            assert!(StdCommand::new("git")
                .args(["init", "--bare", "-b", "main"])
                .current_dir(bare)
                .status()
                .unwrap()
                .success());
        }

        let seed = init_temp_repo();
        let origin_url = bare_origin.path().to_string_lossy().into_owned();
        let upstream_url = bare_upstream.path().to_string_lossy().into_owned();
        std::fs::write(seed.path().join("readme.md"), "seed\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "-A"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "chore: seed"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["remote", "add", "origin", &origin_url])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["push", "-u", "origin", "main"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());

        let local = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        // 1. 初始无远端：has_remote 为 false
        let initial_sum = git
            .status_summaries(&[local.path().to_string_lossy().into_owned()])
            .await;
        assert!(!initial_sum[0].has_remote);
        assert!(git.list_remote_infos(local.path()).await.unwrap().is_empty());

        // 2. probe_remote 探测远端可用分支与默认分支
        let probe = git.probe_remote(&origin_url, None, None).await.unwrap();
        assert!(probe.reachable);
        assert_eq!(probe.default_branch.as_deref(), Some("main"));
        assert!(probe.branches.contains(&"main".to_string()));

        // 3. add_remote 带独立 pushUrl 与 fetch_after
        let added = git
            .add_remote(
                local.path(),
                "origin",
                &origin_url,
                Some(&upstream_url),
                true,
                None,
            )
            .await
            .unwrap();
        assert_eq!(added.name, "origin");
        assert!(added.is_default);
        assert_eq!(added.push_url.as_deref(), Some(upstream_url.as_str()));

        let after_sum = git
            .status_summaries(&[local.path().to_string_lossy().into_owned()])
            .await;
        assert!(after_sum[0].has_remote);

        // 4. update_remote：重命名并清空独立 pushUrl
        let updated = git
            .update_remote(local.path(), "origin", "upstream", &origin_url, None)
            .await
            .unwrap();
        assert_eq!(updated.name, "upstream");
        assert_eq!(updated.push_url, None);

        // 5. remove_remote
        git.remove_remote(local.path(), "upstream").await.unwrap();
        assert!(git.list_remote_infos(local.path()).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn clone_normal_empty_shallow_and_cancel_cleanup_flow() {
        let workspace_parent = tempdir().expect("create clone parent");
        let bare_normal = tempdir().expect("create normal bare");
        let bare_empty = tempdir().expect("create empty bare");

        for bare in [bare_normal.path(), bare_empty.path()] {
            assert!(StdCommand::new("git")
                .args(["init", "--bare", "-b", "main"])
                .current_dir(bare)
                .status()
                .unwrap()
                .success());
        }

        let seed = init_temp_repo();
        let normal_url = bare_normal.path().to_string_lossy().into_owned();
        let empty_url = bare_empty.path().to_string_lossy().into_owned();

        std::fs::write(seed.path().join("a.txt"), "one\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "-A"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "c1"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        std::fs::write(seed.path().join("a.txt"), "two\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "-A"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "c2"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["remote", "add", "origin", &normal_url])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["push", "-u", "origin", "main"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());

        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);
        let parent_str = workspace_parent.path().to_string_lossy().into_owned();

        // 1. 路径预检 + 非法 URL / 非空目录拦截
        let check = git.check_clone_path(&parent_str, "cloned-normal", None);
        assert_eq!(check.status, "available");

        assert!(git
            .prepare_clone(CloneRepoRequest {
                url: "ext::sh -c echo".to_string(),
                parent_dir: parent_str.clone(),
                folder_name: "evil".to_string(),
                branch: None,
                depth: None,
                recurse_submodules: false,
                group_id: None,
            })
            .is_err());

        // 2. 浅克隆 (--depth 1) + 进度回调
        let shallow_req = CloneRepoRequest {
            url: format!("file://{normal_url}"),
            parent_dir: parent_str.clone(),
            folder_name: "cloned-shallow".to_string(),
            branch: Some("main".to_string()),
            depth: Some(1),
            recurse_submodules: false,
            group_id: None,
        };
        let prepared_shallow = git.prepare_clone(shallow_req).unwrap();
        let (_tx1, rx1) = oneshot::channel();
        let mut events = Vec::new();
        git.run_clone_process(&prepared_shallow, None, rx1, |ev| events.push(ev))
            .await
            .unwrap();
        assert!(!events.is_empty());
        let shallow_log = git.log_page(&prepared_shallow.target_path, 0, 10, false).await.unwrap();
        assert_eq!(shallow_log.commits.len(), 1);

        // 非空目录再次预检返回 non-empty 且 prepare_clone 拒绝覆盖
        let non_empty_check = git.check_clone_path(&parent_str, "cloned-shallow", None);
        assert_eq!(non_empty_check.status, "non-empty");
        assert!(git
            .prepare_clone(CloneRepoRequest {
                url: format!("file://{normal_url}"),
                parent_dir: parent_str.clone(),
                folder_name: "cloned-shallow".to_string(),
                branch: None,
                depth: None,
                recurse_submodules: false,
                group_id: None,
            })
            .is_err());

        // 3. 空仓库克隆成功且 inspect_repo 正常识别 Unborn HEAD
        let prepared_empty = git
            .prepare_clone(CloneRepoRequest {
                url: empty_url,
                parent_dir: parent_str.clone(),
                folder_name: "cloned-empty".to_string(),
                branch: None,
                depth: None,
                recurse_submodules: false,
                group_id: None,
            })
            .unwrap();
        let (_tx2, rx2) = oneshot::channel();
        git.run_clone_process(&prepared_empty, None, rx2, |_| {})
            .await
            .unwrap();
        let inspected_empty = git.inspect_repo(&prepared_empty.target_path).await.unwrap();
        assert_eq!(inspected_empty.name, "cloned-empty");
        assert!(!inspected_empty.head_label.is_empty());

        // 4. 取消克隆：立即中止且不残留新建半成品目录
        let prepared_cancel = git
            .prepare_clone(CloneRepoRequest {
                url: format!("file://{normal_url}"),
                parent_dir: parent_str.clone(),
                folder_name: "cloned-cancel".to_string(),
                branch: None,
                depth: None,
                recurse_submodules: false,
                group_id: None,
            })
            .unwrap();
        let (tx_cancel, rx_cancel) = oneshot::channel();
        let _ = tx_cancel.send(());
        let cancel_err = git
            .run_clone_process(&prepared_cancel, None, rx_cancel, |_| {})
            .await
            .unwrap_err();
        assert_eq!(cancel_err.0, RemoteErrorKind::Cancelled);
        assert!(!prepared_cancel.target_path.exists());
    }

    #[tokio::test]
    async fn status_reports_line_stats_for_staged_unstaged_dual_renamed_and_untracked() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        // 1. 初始提交前（unborn HEAD）暂存文件即可采集行数
        std::fs::write(dir.path().join("init.txt"), "one\ntwo\nthree\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let unborn_status = git.status(dir.path()).await.unwrap();
        assert_eq!(unborn_status.staged.len(), 1);
        assert_eq!(unborn_status.staged[0].additions, Some(3));
        assert_eq!(unborn_status.staged[0].deletions, Some(0));

        // 创建初始提交作为后续比较基线
        std::fs::write(dir.path().join("dual.txt"), "alpha\nbeta\ngamma\n").unwrap();
        std::fs::write(
            dir.path().join("rename_old.txt"),
            "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("delete_staged.txt"), "d1\nd2\n").unwrap();
        std::fs::write(dir.path().join("delete_unstaged.txt"), "u1\nu2\nu3\n").unwrap();
        std::fs::write(dir.path().join("bin.dat"), b"\x89PNG\x00\x01").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: seed").await.unwrap();

        // 2. 构造暂存变更：新增、重命名+修改、删除、二进制修改、MM 暂存部分
        std::fs::write(dir.path().join("staged_new.txt"), "n1\nn2\n").unwrap();
        std::fs::remove_file(dir.path().join("rename_old.txt")).unwrap();
        std::fs::write(
            dir.path().join("rename_new.txt"),
            "line1\nline2\nline3\nline4-edited\nline5\nline6\nline7\nline8\nline9\n",
        )
        .unwrap();
        std::fs::remove_file(dir.path().join("delete_staged.txt")).unwrap();
        std::fs::write(dir.path().join("bin.dat"), b"\x89PNG\x00\x02\x03").unwrap();
        std::fs::write(dir.path().join("dual.txt"), "alpha\nbeta-staged\ngamma\ndelta\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();

        // 3. 构造未暂存变更：MM 工作区部分、删除、中文路径无尾换行未跟踪文本、空未跟踪、二进制未跟踪
        std::fs::write(
            dir.path().join("dual.txt"),
            "alpha\nbeta-staged\ndelta\nepsilon\n",
        )
        .unwrap();
        std::fs::remove_file(dir.path().join("delete_unstaged.txt")).unwrap();
        std::fs::create_dir_all(dir.path().join("笔记")).unwrap();
        std::fs::write(dir.path().join("笔记/说明.md"), "第一行\r\n第二行").unwrap();
        std::fs::write(dir.path().join("empty.txt"), b"").unwrap();
        std::fs::write(dir.path().join("untracked.bin"), b"\x00\x01\x02").unwrap();

        let status = git.status(dir.path()).await.unwrap();

        fn find_file<'a>(list: &'a [status::StatusFile], path: &str) -> &'a status::StatusFile {
            list.iter()
                .find(|item| item.path == path)
                .unwrap_or_else(|| panic!("missing status file {path}"))
        }

        let staged_new = find_file(&status.staged, "staged_new.txt");
        assert_eq!((staged_new.additions, staged_new.deletions), (Some(2), Some(0)));

        let renamed = find_file(&status.staged, "rename_new.txt");
        assert_eq!(renamed.status, "R");
        assert_eq!((renamed.additions, renamed.deletions), (Some(2), Some(1)));

        let deleted_staged = find_file(&status.staged, "delete_staged.txt");
        assert_eq!(
            (deleted_staged.additions, deleted_staged.deletions),
            (Some(0), Some(2))
        );

        let bin_staged = find_file(&status.staged, "bin.dat");
        assert_eq!((bin_staged.additions, bin_staged.deletions), (None, None));

        let dual_staged = find_file(&status.staged, "dual.txt");
        assert_eq!(
            (dual_staged.additions, dual_staged.deletions),
            (Some(2), Some(1))
        );

        let dual_unstaged = find_file(&status.unstaged, "dual.txt");
        assert_eq!(
            (dual_unstaged.additions, dual_unstaged.deletions),
            (Some(1), Some(1))
        );

        let deleted_unstaged = find_file(&status.unstaged, "delete_unstaged.txt");
        assert_eq!(
            (deleted_unstaged.additions, deleted_unstaged.deletions),
            (Some(0), Some(3))
        );

        let untracked_zh = find_file(&status.unstaged, "笔记/说明.md");
        assert_eq!(
            (untracked_zh.additions, untracked_zh.deletions),
            (Some(2), Some(0))
        );

        let untracked_empty = find_file(&status.unstaged, "empty.txt");
        assert_eq!(
            (untracked_empty.additions, untracked_empty.deletions),
            (Some(0), Some(0))
        );

        let untracked_bin = find_file(&status.unstaged, "untracked.bin");
        assert_eq!(
            (untracked_bin.additions, untracked_bin.deletions),
            (None, None)
        );
    }

    #[tokio::test]
    async fn stash_restore_and_diff_use_literal_filenames() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let root = dir.path();
        for file in ["[a].txt", "a.txt"] {
            std::fs::write(root.join(file), "initial\n").unwrap();
        }
        git.stage_paths(root, &[]).await.unwrap();
        git.commit(root, "initial").await.unwrap();
        std::fs::write(root.join("[a].txt"), "selected\n").unwrap();
        std::fs::write(root.join("a.txt"), "other\n").unwrap();
        git.stash_push(root, None, false, StashPushMode::All, &[]).await.unwrap();

        std::fs::write(root.join("a.txt"), "unsaved\n").unwrap();
        git.stash_restore_file(root, "stash@{0}", "[a].txt", false).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join("[a].txt")).unwrap(), "selected\n");
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "unsaved\n");
        let diff = git.stash_diff_file(root, "stash@{0}", "[a].txt", false, None).await.unwrap();
        assert_eq!((diff.additions, diff.deletions), (1, 1));
    }

    #[tokio::test]
    async fn single_file_restore_never_checks_out_a_source_directory() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join("entry"), "initial").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        git.commit(root, "init").await.unwrap();
        std::fs::remove_file(root.join("entry")).unwrap();
        std::fs::create_dir(root.join("entry")).unwrap();
        std::fs::write(root.join("entry/child"), "new").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        git.stash_push(root, None, false, StashPushMode::All, &[]).await.unwrap();
        assert!(git.stash_restore_file(root, "stash@{0}", "entry", false).await.is_err());
        let hash = git.stash_list(root).await.unwrap()[0].hash.clone();
        assert!(git.restore_file_from_commit(root, &hash, "entry").await.is_err());
        assert_eq!(std::fs::read_to_string(root.join("entry")).unwrap(), "initial");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_untracked_stash_preserves_modes_line_endings_and_the_index() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join(".gitattributes"), "note text eol=crlf\n").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        git.commit(root, "init").await.unwrap();
        symlink("note", root.join("link")).unwrap();
        std::fs::write(root.join("note"), "line\r\n").unwrap();
        std::fs::create_dir(root.join("sub")).unwrap();
        let script = root.join("sub/run");
        std::fs::write(&script, "script\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        git.stash_push(root, None, true, StashPushMode::All, &[]).await.unwrap();

        std::fs::write(root.join("note"), "staged\r\n").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::write(root.join("sub"), "keep").unwrap();
        assert!(git.stash_restore_file(root, "stash@{0}", "sub/run", true).await.is_err());
        assert_eq!(std::fs::read_to_string(root.join("sub")).unwrap(), "keep");
        std::fs::remove_file(root.join("sub")).unwrap();
        for path in ["note", "link", "sub/run"] {
            git.stash_restore_file(root, "stash@{0}", path, true).await.unwrap();
        }
        assert_eq!(git.read_blob(root, "note", &BlobSource::Index).await.unwrap(), b"staged\n");
        assert_eq!(std::fs::read(root.join("note")).unwrap(), b"line\r\n");
        assert_eq!(std::fs::read_link(root.join("link")).unwrap(), Path::new("note"));
        assert_ne!(script.metadata().unwrap().permissions().mode() & 0o111, 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stash_restore_does_not_follow_symlink_destinations() {
        use std::os::unix::fs::symlink;

        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let root = dir.path();
        std::fs::write(root.join("deleted"), "original\n").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        git.commit(root, "initial").await.unwrap();
        std::fs::remove_file(root.join("deleted")).unwrap();
        std::fs::write(root.join("new"), "stashed\n").unwrap();
        git.stash_push(root, None, true, StashPushMode::All, &[]).await.unwrap();

        std::fs::remove_file(root.join("deleted")).unwrap();
        std::fs::write(root.join("other"), "unsaved\n").unwrap();
        symlink("other", root.join("deleted")).unwrap();
        git.stash_restore_file(root, "stash@{0}", "deleted", false)
            .await
            .unwrap();
        assert!(!root.join("deleted").is_symlink());

        symlink("other", root.join("new")).unwrap();
        assert!(git.stash_restore_file(root, "stash@{0}", "new", true).await.is_err());
        assert_eq!(std::fs::read_to_string(root.join("other")).unwrap(), "unsaved\n");
    }

    #[tokio::test]
    async fn full_stash_modes_inspect_restore_branch_conflict_and_clear() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);

        std::fs::write(dir.path().join("tracked.txt"), "line1\nline2\n").unwrap();
        std::fs::write(dir.path().join("remove_me.txt"), "bye\n").unwrap();
        std::fs::write(
            dir.path().join("rename_old.txt"),
            "alpha\nbeta\ngamma\ndelta\nepsilon\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("icon.png"), [0x89, 0x50, 0x4E, 0x47, 0x01]).unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "chore: initial").await.unwrap();

        // 1. StashPushMode::Staged 仅储藏已暂存更改，保留未暂存与未跟踪文件
        std::fs::write(dir.path().join("staged_only.txt"), "s1\n").unwrap();
        git.stage_paths(dir.path(), &["staged_only.txt".into()])
            .await
            .unwrap();
        std::fs::write(dir.path().join("tracked.txt"), "line1\nline2\nunstaged\n").unwrap();
        std::fs::write(dir.path().join("untracked_keep.txt"), "keep\n").unwrap();

        git.stash_push(
            dir.path(),
            Some("staged only"),
            true,
            StashPushMode::Staged,
            &[],
        )
        .await
        .unwrap();
        assert!(!dir.path().join("staged_only.txt").exists());
        assert_eq!(
            std::fs::read_to_string(dir.path().join("tracked.txt")).unwrap(),
            "line1\nline2\nunstaged\n"
        );
        assert!(dir.path().join("untracked_keep.txt").exists());

        // 2. StashPushMode::KeepIndex 保留暂存区内容在索引中，同时储藏全部更改
        std::fs::write(dir.path().join("keep_idx.txt"), "idx\n").unwrap();
        git.stage_paths(dir.path(), &["keep_idx.txt".into()])
            .await
            .unwrap();
        git.stash_push(
            dir.path(),
            Some("keep index"),
            false,
            StashPushMode::KeepIndex,
            &[],
        )
        .await
        .unwrap();
        assert!(dir.path().join("keep_idx.txt").exists());
        assert!(dir.path().join("untracked_keep.txt").exists());
        // 清理工作区和暂存区以便测试后续场景
        git.unstage_paths(dir.path(), &[]).await.unwrap();
        std::fs::remove_file(dir.path().join("keep_idx.txt")).unwrap();
        std::fs::remove_file(dir.path().join("untracked_keep.txt")).unwrap();

        // 3. 单文件储藏（paths）
        std::fs::write(dir.path().join("tracked.txt"), "line1\nline2\nonly_tracked\n").unwrap();
        std::fs::write(dir.path().join("other.txt"), "stay\n").unwrap();
        git.stash_push(
            dir.path(),
            Some("single file"),
            true,
            StashPushMode::All,
            &["tracked.txt".into()],
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("tracked.txt")).unwrap(),
            "line1\nline2\n"
        );
        assert!(dir.path().join("other.txt").exists());
        std::fs::remove_file(dir.path().join("other.txt")).unwrap();

        // 4. 综合储藏（修改、重命名、删除、图片、未跟踪文本与子目录未跟踪图片）
        std::fs::write(dir.path().join("tracked.txt"), "line1\nline2\nmodified\n").unwrap();
        std::fs::remove_file(dir.path().join("remove_me.txt")).unwrap();
        std::fs::remove_file(dir.path().join("rename_old.txt")).unwrap();
        std::fs::write(
            dir.path().join("rename_new.txt"),
            "alpha\nbeta\ngamma\ndelta\nepsilon\nrenamed\n",
        )
        .unwrap();
        git.stage_paths(
            dir.path(),
            &["rename_old.txt".into(), "rename_new.txt".into()],
        )
        .await
        .unwrap();
        std::fs::write(dir.path().join("icon.png"), [0x89, 0x50, 0x4E, 0x47, 0x02, 0x03]).unwrap();
        std::fs::write(dir.path().join("notes.txt"), "brand new\n").unwrap();
        std::fs::create_dir_all(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("assets/new.png"), [0x89, 0x50, 0x4E, 0x47, 0x09]).unwrap();

        git.stash_push(
            dir.path(),
            Some("mixed stash"),
            true,
            StashPushMode::All,
            &[],
        )
        .await
        .unwrap();

        let stashes = git.stash_list(dir.path()).await.unwrap();
        assert_eq!(stashes.len(), 4);
        assert_eq!(stashes[0].message, "mixed stash");

        // 检查文件清单与增删统计（包含 ^3 未跟踪文件）
        let files = git.stash_files(dir.path(), "stash@{0}").await.unwrap();
        let tracked_mod = files.iter().find(|f| f.path == "tracked.txt").unwrap();
        assert_eq!(tracked_mod.status, "M");
        assert!(!tracked_mod.is_untracked);
        assert_eq!((tracked_mod.additions, tracked_mod.deletions), (Some(1), Some(0)));

        let renamed = files.iter().find(|f| f.path == "rename_new.txt").unwrap();
        assert_eq!(renamed.status, "R");
        assert_eq!(renamed.orig_path.as_deref(), Some("rename_old.txt"));

        let removed = files.iter().find(|f| f.path == "remove_me.txt").unwrap();
        assert_eq!(removed.status, "D");

        let untracked_notes = files.iter().find(|f| f.path == "notes.txt").unwrap();
        assert_eq!(untracked_notes.status, "?");
        assert!(untracked_notes.is_untracked);
        assert_eq!((untracked_notes.additions, untracked_notes.deletions), (Some(1), Some(0)));

        // 检查单文件 Diff（含 rename 与未跟踪）
        let mod_diff = git
            .stash_diff_file(dir.path(), "stash@{0}", "tracked.txt", false, None)
            .await
            .unwrap();
        assert_eq!(mod_diff.additions, 1);

        let rename_diff = git
            .stash_diff_file(
                dir.path(),
                "stash@{0}",
                "rename_new.txt",
                false,
                Some("rename_old.txt"),
            )
            .await
            .unwrap();
        assert_eq!(rename_diff.orig_path.as_deref(), Some("rename_old.txt"));
        assert_eq!(rename_diff.additions, 1);

        let untracked_diff = git
            .stash_diff_file(dir.path(), "stash@{0}", "notes.txt", true, None)
            .await
            .unwrap();
        assert!(untracked_diff.is_untracked);
        assert_eq!(untracked_diff.additions, 1);

        // 检查图片 Blob 读取（stash / stash-parent / stash-untracked）
        let before_png = git
            .read_blob(
                dir.path(),
                "icon.png",
                &BlobSource::StashParent("stash@{0}".into()),
            )
            .await
            .unwrap();
        assert_eq!(before_png, vec![0x89, 0x50, 0x4E, 0x47, 0x01]);
        let after_png = git
            .read_blob(dir.path(), "icon.png", &BlobSource::Stash("stash@{0}".into()))
            .await
            .unwrap();
        assert_eq!(after_png, vec![0x89, 0x50, 0x4E, 0x47, 0x02, 0x03]);
        let untracked_png = git
            .read_blob(
                dir.path(),
                "assets/new.png",
                &BlobSource::StashUntracked("stash@{0}".into()),
            )
            .await
            .unwrap();
        assert_eq!(untracked_png, vec![0x89, 0x50, 0x4E, 0x47, 0x09]);

        // 5. 单文件恢复（含未跟踪文件与删除文件）
        git.stash_restore_file(dir.path(), "stash@{0}", "notes.txt", true)
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
            "brand new\n"
        );
        git.stash_restore_file(dir.path(), "stash@{0}", "remove_me.txt", false)
            .await
            .unwrap();
        assert!(!dir.path().join("remove_me.txt").exists());

        // 清理工作区以便后续 pop / branch 测试
        std::fs::remove_file(dir.path().join("notes.txt")).unwrap();
        git.discard_paths(dir.path(), &["remove_me.txt".into()], &[])
            .await
            .unwrap();

        // 6. stash_branch：从 stash@{0} 创建并检出新分支
        git.stash_branch(dir.path(), "stash@{0}", "feat/from-stash")
            .await
            .unwrap();
        let branches = git.list_branches(dir.path()).await.unwrap();
        assert!(branches
            .iter()
            .any(|b| b.name == "feat/from-stash" && b.is_current));
        assert!(dir.path().join("notes.txt").exists());
        assert_eq!(git.stash_list(dir.path()).await.unwrap().len(), 3);

        // 重置回干净状态再测冲突场景
        git.unstage_paths(dir.path(), &[]).await.unwrap();
        git.discard_paths(
            dir.path(),
            &[
                "tracked.txt".into(),
                "remove_me.txt".into(),
                "rename_old.txt".into(),
                "icon.png".into(),
            ],
            &[
                "rename_new.txt".into(),
                "notes.txt".into(),
                "assets/new.png".into(),
            ],
        )
        .await
        .unwrap();

        // 7. Pop 冲突测试：制造冲突，断言 conflicts == true && dropped == false 且储藏仍保留
        std::fs::write(dir.path().join("tracked.txt"), "conflict-stash\n").unwrap();
        git.stash_push(dir.path(), Some("conflict"), false, StashPushMode::All, &[])
            .await
            .unwrap();
        std::fs::write(dir.path().join("tracked.txt"), "conflict-head\n").unwrap();
        git.stage_paths(dir.path(), &["tracked.txt".into()])
            .await
            .unwrap();
        git.commit(dir.path(), "feat: diverge tracked.txt")
            .await
            .unwrap();

        let pop_res = git.stash_pop(dir.path(), "stash@{0}", false).await.unwrap();
        assert!(pop_res.conflicts);
        assert!(!pop_res.dropped);
        assert_eq!(git.stash_list(dir.path()).await.unwrap().len(), 4);
        let conflict_status = git.status(dir.path()).await.unwrap();
        assert!(conflict_status
            .unstaged
            .iter()
            .any(|f| f.path == "tracked.txt" && f.status == "U"));

        // 解决冲突后验证 stash_clear 与安全拦截
        git.resolve_conflict(dir.path(), "tracked.txt", ConflictResolution::Theirs)
            .await
            .unwrap();
        git.commit(dir.path(), "chore: resolve").await.unwrap();
        git.stash_clear(dir.path()).await.unwrap();
        assert!(git.stash_list(dir.path()).await.unwrap().is_empty());

        assert!(git
            .stash_diff_file(dir.path(), "stash@{0}", "../escape.txt", false, None)
            .await
            .is_err());
        assert!(git
            .stash_restore_file(dir.path(), "stash@{bad}", "tracked.txt", false)
            .await
            .is_err());
        assert!(git
            .stash_branch(dir.path(), "stash@{0}", "--bad-branch")
            .await
            .is_err());
    }

    #[tokio::test]
    async fn commit_amend_and_undo_last_commit_handle_root_local_and_pushed_guardrails() {
        let bare = tempdir().expect("create bare remote");
        assert!(StdCommand::new("git")
            .args(["init", "--bare"])
            .current_dir(bare.path())
            .status()
            .unwrap()
            .success());

        let dir = init_temp_repo();
        let remote_url = bare.path().to_string_lossy().into_owned();
        assert!(StdCommand::new("git")
            .args(["remote", "add", "origin", &remote_url])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());

        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        // 1. 根提交创建后：验证 head_commit 暴露且 is_pushed == false，支持 Amend（含仅改文案）
        std::fs::write(dir.path().join("init.txt"), "v1\n").unwrap();
        git.stage_paths(dir.path(), &["init.txt".into()])
            .await
            .unwrap();
        git.commit(dir.path(), "feat: init\n\ninitial body")
            .await
            .unwrap();

        let status_after_root = git.status(dir.path()).await.unwrap();
        let root_head = status_after_root.head_commit.expect("head_commit present");
        assert_eq!(root_head.subject, "feat: init");
        assert_eq!(root_head.body, "initial body");
        assert_eq!(root_head.parent_count, 0);
        assert!(!root_head.is_pushed);
        assert!(root_head.timestamp.unwrap_or(0) > 0);

        let amended = git
            .commit_amend(dir.path(), "feat: init amended\n\nupdated body")
            .await
            .unwrap();
        assert_ne!(amended.hash, root_head.short_hash);

        // 2. 撤回唯一根提交：代码安全保留在已暂存区，回到 unborn HEAD
        let undone_root = git.undo_last_commit(dir.path()).await.unwrap();
        assert!(undone_root.was_root_commit);
        assert_eq!(undone_root.message, "feat: init amended\n\nupdated body");
        let unborn_status = git.status(dir.path()).await.unwrap();
        assert!(unborn_status.is_initial_commit);
        assert!(unborn_status.head_commit.is_none());
        assert_eq!(unborn_status.staged.len(), 1);
        assert_eq!(unborn_status.staged[0].path, "init.txt");

        // 3. 重新提交并推送 -> 验证已推送硬拦截 Amend & Undo
        git.commit(dir.path(), "feat: init").await.unwrap();
        git.push_branch(dir.path(), "main").await.unwrap();

        let pushed_status = git.status(dir.path()).await.unwrap();
        assert!(pushed_status.head_commit.as_ref().unwrap().is_pushed);
        let pushed_sum = git
            .status_summaries(&[dir.path().to_string_lossy().into_owned()])
            .await;
        assert_eq!(pushed_sum[0].upstream.as_deref(), Some("origin/main"));
        assert!(pushed_sum[0].has_remote);
        assert!(git.commit_amend(dir.path(), "blocked amend").await.is_err());
        assert!(git.undo_last_commit(dir.path()).await.is_err());

        // 4. 在本地新增一条提交 -> 允许 Amend 合并新文件与 Undo 拆回暂存区
        std::fs::write(dir.path().join("local.txt"), "local 1\n").unwrap();
        git.stage_paths(dir.path(), &["local.txt".into()])
            .await
            .unwrap();
        git.commit(dir.path(), "feat: local work").await.unwrap();

        std::fs::write(dir.path().join("missed.txt"), "missed\n").unwrap();
        git.stage_paths(dir.path(), &["missed.txt".into()])
            .await
            .unwrap();
        git.commit_amend(dir.path(), "feat: local work + missed")
            .await
            .unwrap();

        let undone_local = git.undo_last_commit(dir.path()).await.unwrap();
        assert!(!undone_local.was_root_commit);
        assert_eq!(undone_local.message, "feat: local work + missed");
        let after_undo = git.status(dir.path()).await.unwrap();
        assert_eq!(after_undo.staged.len(), 2);
        assert!(after_undo.head_commit.as_ref().unwrap().is_pushed);
    }

    #[tokio::test]
    async fn reset_preview_and_branch_enforce_pushed_blocks_and_support_soft_mixed_hard() {
        let bare = tempdir().expect("create bare remote");
        assert!(StdCommand::new("git")
            .args(["init", "--bare"])
            .current_dir(bare.path())
            .status()
            .unwrap()
            .success());

        let dir = init_temp_repo();
        let remote_url = bare.path().to_string_lossy().into_owned();
        assert!(StdCommand::new("git")
            .args(["remote", "add", "origin", &remote_url])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());

        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);

        std::fs::write(dir.path().join("app.txt"), "c1\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "c1").await.unwrap();
        let c1_hash = git.status(dir.path()).await.unwrap().head_commit.unwrap().hash;

        std::fs::write(dir.path().join("app.txt"), "c2\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "c2").await.unwrap();
        git.push_branch(dir.path(), "main").await.unwrap();
        let c2_hash = git.status(dir.path()).await.unwrap().head_commit.unwrap().hash;

        std::fs::write(dir.path().join("app.txt"), "c3\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "c3").await.unwrap();

        std::fs::write(dir.path().join("extra.txt"), "c4\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "c4").await.unwrap();

        // 回退到 c1 会包含已推送的 c2 -> 预览报告 pushed_commits_count == 1 且 reset_branch 硬拦截
        let blocked_preview = git.reset_preview(dir.path(), &c1_hash).await.unwrap();
        assert_eq!(blocked_preview.commits_to_rewind, 3);
        assert_eq!(blocked_preview.pushed_commits_count, 1);
        assert!(git
            .reset_branch(dir.path(), &c1_hash, ResetMode::Mixed)
            .await
            .is_err());
        assert!(git
            .reset_branch(dir.path(), &c1_hash, ResetMode::Hard)
            .await
            .is_err());

        // 回退到 c2（仅回退本地 c3/c4）-> pushed_commits_count == 0，允许 Soft / Mixed / Hard
        let safe_preview = git.reset_preview(dir.path(), &c2_hash).await.unwrap();
        assert_eq!(safe_preview.commits_to_rewind, 2);
        assert_eq!(safe_preview.pushed_commits_count, 0);

        // Soft：改动留在 staged
        git.reset_branch(dir.path(), &c2_hash, ResetMode::Soft)
            .await
            .unwrap();
        let soft_st = git.status(dir.path()).await.unwrap();
        assert_eq!(soft_st.head_commit.unwrap().hash, c2_hash);
        assert!(!soft_st.staged.is_empty());

        // 重新提交再测 Mixed（改动留在 unstaged / untracked）
        git.commit(dir.path(), "c34").await.unwrap();
        git.reset_branch(dir.path(), &c2_hash, ResetMode::Mixed)
            .await
            .unwrap();
        let mixed_st = git.status(dir.path()).await.unwrap();
        assert!(mixed_st.staged.is_empty());
        assert_eq!(mixed_st.unstaged.len(), 2);

        // 再提交后测 Hard（抹除 tracked 变更并回退指针）
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "c34-again").await.unwrap();
        std::fs::write(dir.path().join("app.txt"), "dirty\n").unwrap();
        git.reset_branch(dir.path(), &c2_hash, ResetMode::Hard)
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("app.txt")).unwrap(),
            "c2\n"
        );
        assert!(!dir.path().join("extra.txt").exists());
    }

    #[tokio::test]
    async fn revert_and_cherry_pick_support_merge_commits_dirty_guards_and_conflict_loop() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        // main: c1 -> c2
        std::fs::write(dir.path().join("app.txt"), "line1\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "chore: c1").await.unwrap();

        // feat: f1 (修改 feature.txt) -> f2 (修改 app.txt 冲突点)
        git.create_branch(dir.path(), "feat", None, true)
            .await
            .unwrap();
        std::fs::write(dir.path().join("feature.txt"), "feature ok\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: add feature.txt")
            .await
            .unwrap();
        let f1_hash = git.status(dir.path()).await.unwrap().head_commit.unwrap().hash;

        std::fs::write(dir.path().join("app.txt"), "from feat\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: edit app.txt")
            .await
            .unwrap();
        let f2_hash = git.status(dir.path()).await.unwrap().head_commit.unwrap().hash;

        // 切回 main 改 app.txt 制造与 f2 的冲突
        git.checkout_branch(dir.path(), "main").await.unwrap();
        std::fs::write(dir.path().join("app.txt"), "from main\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "main: edit app.txt")
            .await
            .unwrap();

        // 1. 脏工作区硬拦截 Cherry-pick 与 Revert
        std::fs::write(dir.path().join("dirty.txt"), "dirty\n").unwrap();
        assert!(git
            .cherry_pick(dir.path(), &f1_hash, None, false, true)
            .await
            .is_err());
        assert!(git.revert_commit(dir.path(), &f1_hash, None, false).await.is_err());
        std::fs::remove_file(dir.path().join("dirty.txt")).unwrap();

        // 2. 无冲突 Cherry-pick f1（带 -x）
        let cp_ok = git
            .cherry_pick(dir.path(), &f1_hash, None, false, true)
            .await
            .unwrap();
        assert!(!cp_ok.has_conflicts);
        let head_after_cp = git.status(dir.path()).await.unwrap().head_commit.unwrap();
        assert!(head_after_cp.body.contains("cherry picked from commit"));

        // 3. 冲突 Cherry-pick f2 -> 验证 CHERRY_PICK_HEAD -> 解决冲突并提交闭环
        let cp_conflict = git
            .cherry_pick(dir.path(), &f2_hash, None, false, false)
            .await
            .unwrap();
        assert!(cp_conflict.has_conflicts);
        assert_eq!(cp_conflict.conflicted_files, vec!["app.txt".to_string()]);
        let cp_st = git.status(dir.path()).await.unwrap();
        let op = cp_st.in_progress_op.expect("cherry-pick in progress");
        assert_eq!(op.kind, "cherry-pick");
        assert!(!cp_st.is_merging);

        // 先测 Abort 无损恢复
        git.cherry_pick_abort(dir.path()).await.unwrap();
        assert!(git.status(dir.path()).await.unwrap().in_progress_op.is_none());

        // 再次冲突并采用 Theirs 完成提交
        let cp_conflict2 = git
            .cherry_pick(dir.path(), &f2_hash, None, false, false)
            .await
            .unwrap();
        assert!(cp_conflict2.has_conflicts);
        git.resolve_conflict(dir.path(), "app.txt", ConflictResolution::Theirs)
            .await
            .unwrap();
        git.commit(dir.path(), "feat: cherry-picked app.txt")
            .await
            .unwrap();
        assert!(git.status(dir.path()).await.unwrap().in_progress_op.is_none());
        assert_eq!(
            std::fs::read_to_string(dir.path().join("app.txt")).unwrap(),
            "from feat\n"
        );

        // 4. Revert 合并提交（必须传 mainline）与普通提交
        git.create_branch(dir.path(), "topic", None, true)
            .await
            .unwrap();
        std::fs::write(dir.path().join("topic.txt"), "topic\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "topic: add file").await.unwrap();
        git.checkout_branch(dir.path(), "main").await.unwrap();
        git.merge_target(dir.path(), "topic", MergeStrategy::NoFf, false)
            .await
            .unwrap();
        let merge_hash = git.status(dir.path()).await.unwrap().head_commit.unwrap().hash;

        // 未传 mainline 拒绝还原合并提交
        assert!(git
            .revert_commit(dir.path(), &merge_hash, None, false)
            .await
            .is_err());
        // 传入 mainline=1 成功还原合并提交
        let rev_merge = git
            .revert_commit(dir.path(), &merge_hash, Some(1), false)
            .await
            .unwrap();
        assert!(!rev_merge.has_conflicts);
        assert!(!dir.path().join("topic.txt").exists());

        // 5. Revert 产生冲突 + revert_abort 恢复
        // main 上把 feature.txt 改掉，再 revert earlier cp_ok (head_after_cp) 制造冲突
        std::fs::write(dir.path().join("feature.txt"), "modified on main\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "main: modify feature.txt")
            .await
            .unwrap();
        let rev_conflict = git
            .revert_commit(dir.path(), &head_after_cp.hash, None, false)
            .await
            .unwrap();
        assert!(rev_conflict.has_conflicts);
        let rev_st = git.status(dir.path()).await.unwrap();
        assert_eq!(rev_st.in_progress_op.unwrap().kind, "revert");
        git.revert_abort(dir.path()).await.unwrap();
        assert!(git.status(dir.path()).await.unwrap().in_progress_op.is_none());
    }

    #[tokio::test]
    async fn rebase_preview_and_clean_rebase_with_autostash_and_dirty_guardrail() {
        let remote_dir = tempdir().expect("create bare remote dir");
        assert!(StdCommand::new("git")
            .args(["init", "--bare"])
            .current_dir(remote_dir.path())
            .status()
            .unwrap()
            .success());

        let dir = init_temp_repo();
        let remote_url = remote_dir.path().to_string_lossy().into_owned();
        assert!(StdCommand::new("git")
            .args(["remote", "add", "origin", &remote_url])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::ZhCn)));

        // Base commit on main
        std::fs::write(dir.path().join("base.txt"), "base\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "chore: base").await.unwrap();
        git.push_branch(dir.path(), "main").await.unwrap();

        // Protected-branch check when previewing while on main
        git.create_branch(dir.path(), "feat/work", None, true)
            .await
            .unwrap();
        std::fs::write(dir.path().join("feat1.txt"), "f1\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: first pushed").await.unwrap();
        git.push_branch(dir.path(), "feat/work").await.unwrap();

        std::fs::write(dir.path().join("feat2.txt"), "f2\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: second local").await.unwrap();

        // Advance main by 1 commit
        git.checkout_branch(dir.path(), "main").await.unwrap();
        std::fs::write(dir.path().join("main_extra.txt"), "m1\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "chore: main advance").await.unwrap();

        let main_preview = git.rebase_preview(dir.path(), "feat/work").await.unwrap();
        assert!(main_preview.is_protected_branch);
        assert_eq!(main_preview.commits_to_replay, 1);
        assert_eq!(main_preview.onto_ahead_count, 2);

        // Switch back to feat/work and create a dirty modification
        git.checkout_branch(dir.path(), "feat/work").await.unwrap();
        std::fs::write(dir.path().join("feat2.txt"), "f2-dirty\n").unwrap();

        let preview = git.rebase_preview(dir.path(), "main").await.unwrap();
        assert!(!preview.is_protected_branch);
        assert!(!preview.is_already_ancestor);
        assert!(!preview.is_same_as_head);
        assert_eq!(preview.commits_to_replay, 2);
        assert_eq!(preview.pushed_commits_count, 1);
        assert_eq!(preview.onto_ahead_count, 1);
        assert_eq!(preview.dirty_count, 1);

        // Dirty worktree blocked without --autostash
        let blocked = git.rebase(dir.path(), "main", false).await;
        assert!(blocked.is_err());

        // Succeeds with --autostash and preserves dirty worktree edit
        let ok = git.rebase(dir.path(), "main", true).await.unwrap();
        assert!(!ok.has_conflicts);
        assert!(!ok.pending_commit);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("feat2.txt")).unwrap(),
            "f2-dirty\n"
        );
        assert!(dir.path().join("main_extra.txt").exists());

        // Now main is an ancestor of feat/work
        let after_preview = git.rebase_preview(dir.path(), "main").await.unwrap();
        assert!(after_preview.is_already_ancestor);
        assert_eq!(after_preview.commits_to_replay, 0);
        assert_eq!(after_preview.onto_ahead_count, 0);
    }

    #[tokio::test]
    async fn rebase_conflict_continue_skip_abort_and_worktree_progress() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        std::fs::write(dir.path().join("shared.txt"), "base\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "chore: init").await.unwrap();

        git.create_branch(dir.path(), "feat/conflict", None, true)
            .await
            .unwrap();
        std::fs::write(dir.path().join("shared.txt"), "from feat\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: conflict step one").await.unwrap();
        std::fs::write(dir.path().join("extra.txt"), "step two\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: clean step two").await.unwrap();
        let orig_feat_head = git.status(dir.path()).await.unwrap().head_commit.unwrap().hash;

        git.checkout_branch(dir.path(), "main").await.unwrap();
        std::fs::write(dir.path().join("shared.txt"), "from main\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "main: update shared").await.unwrap();

        // 1. Trigger conflict on feat/conflict and verify RebaseProgress
        git.checkout_branch(dir.path(), "feat/conflict").await.unwrap();
        let conflict_res = git.rebase(dir.path(), "main", false).await.unwrap();
        assert!(conflict_res.has_conflicts);
        assert_eq!(conflict_res.conflicted_files, vec!["shared.txt".to_string()]);

        let st = git.status(dir.path()).await.unwrap();
        let op = st.in_progress_op.expect("rebase in progress");
        assert_eq!(op.kind, "rebase");
        let prog = op.rebase_progress.expect("rebase progress metadata");
        assert_eq!(prog.current_step, 1);
        assert_eq!(prog.total_steps, 2);
        assert_eq!(prog.branch_name.as_deref(), Some("feat/conflict"));
        assert!(prog.current_commit.is_some());
        assert_eq!(prog.current_subject.as_deref(), Some("feat: conflict step one"));

        // Continue blocked while conflict remains unresolved
        assert!(git.rebase_continue(dir.path()).await.is_err());

        // 2. Abort restores original branch and HEAD
        git.rebase_abort(dir.path()).await.unwrap();
        let after_abort = git.status(dir.path()).await.unwrap();
        assert!(after_abort.in_progress_op.is_none());
        assert_eq!(after_abort.branch, "feat/conflict");
        assert_eq!(after_abort.head_commit.unwrap().hash, orig_feat_head);

        // 3. Rebase again -> resolve -> continue (non-interactive GIT_EDITOR=true)
        let conflict_res2 = git.rebase(dir.path(), "main", false).await.unwrap();
        assert!(conflict_res2.has_conflicts);
        std::fs::write(dir.path().join("shared.txt"), "resolved both\n").unwrap();
        git.stage_paths(dir.path(), &["shared.txt".to_string()])
            .await
            .unwrap();
        let cont_res = git.rebase_continue(dir.path()).await.unwrap();
        assert!(!cont_res.has_conflicts);
        assert!(!cont_res.pending_commit);

        let after_cont = git.status(dir.path()).await.unwrap();
        assert!(after_cont.in_progress_op.is_none());
        assert_eq!(after_cont.branch, "feat/conflict");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("shared.txt")).unwrap(),
            "resolved both\n"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("extra.txt")).unwrap(),
            "step two\n"
        );

        // 4. Test rebase_skip on a new branch that conflicts on step 1
        git.create_branch(dir.path(), "feat/skip", Some(&orig_feat_head), true)
            .await
            .unwrap();
        let skip_conflict = git.rebase(dir.path(), "main", false).await.unwrap();
        assert!(skip_conflict.has_conflicts);
        let skip_res = git.rebase_skip(dir.path()).await.unwrap();
        assert!(!skip_res.has_conflicts);
        assert!(git.status(dir.path()).await.unwrap().in_progress_op.is_none());
        assert_eq!(
            std::fs::read_to_string(dir.path().join("shared.txt")).unwrap(),
            "from main\n"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("extra.txt")).unwrap(),
            "step two\n"
        );

        // 5. Verify rebase_progress detection inside a linked worktree via `git rev-parse --git-dir`
        let wt_parent = tempdir().expect("create worktree parent");
        let wt_path = wt_parent.path().join("wt-rebase");
        git.create_branch(dir.path(), "feat/wt", Some(&orig_feat_head), false)
            .await
            .unwrap();
        assert!(StdCommand::new("git")
            .args([
                "worktree",
                "add",
                wt_path.to_str().unwrap(),
                "feat/wt",
            ])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());

        let wt_conflict = git.rebase(&wt_path, "main", false).await.unwrap();
        assert!(wt_conflict.has_conflicts);
        let wt_status = git.status(&wt_path).await.unwrap();
        let wt_op = wt_status.in_progress_op.expect("worktree rebase in progress");
        assert_eq!(wt_op.kind, "rebase");
        let wt_prog = wt_op.rebase_progress.expect("worktree rebase progress");
        assert_eq!(wt_prog.current_step, 1);
        assert_eq!(wt_prog.total_steps, 2);
        assert_eq!(wt_prog.branch_name.as_deref(), Some("feat/wt"));
        git.rebase_abort(&wt_path).await.unwrap();
        assert!(git.status(&wt_path).await.unwrap().in_progress_op.is_none());
    }

    #[tokio::test]
    async fn interactive_rebase_preview_executes_reorder_squash_reword_drop_root_and_conflict() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        std::fs::write(dir.path().join("f1.txt"), "root\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "chore: root").await.unwrap();

        std::fs::write(dir.path().join("f2.txt"), "a1\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: first").await.unwrap();

        std::fs::write(dir.path().join("f3.txt"), "drop\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "wip: remove me").await.unwrap();

        std::fs::write(dir.path().join("f4.txt"), "b1\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: second").await.unwrap();

        std::fs::write(dir.path().join("f5.txt"), "c1\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "fix: typo").await.unwrap();

        // Preview starting from `feat: first` (newest-first: c1, b1, drop, a1)
        let page = git.log_page(dir.path(), 0, 10, true).await.unwrap();
        let first_hash = page.commits[3].hash.clone();
        let preview = git
            .interactive_rebase_preview(dir.path(), &first_hash)
            .await
            .unwrap();
        assert!(!preview.is_root);
        assert!(!preview.has_merge_commits);
        assert_eq!(preview.commits.len(), 4);
        assert_eq!(preview.commits[0].subject, "fix: typo");
        assert_eq!(preview.commits[3].subject, "feat: first");

        // Reorder c1 below b1? Wait: newest-first [b1 (squash), drop, c1 (fixup), a1 (reword)]
        let plan = vec![
            InteractiveRebasePlanEntry {
                hash: preview.commits[1].hash.clone(), // feat: second
                action: "squash".to_string(),
                custom_message: None,
            },
            InteractiveRebasePlanEntry {
                hash: preview.commits[2].hash.clone(), // wip: remove me
                action: "drop".to_string(),
                custom_message: None,
            },
            InteractiveRebasePlanEntry {
                hash: preview.commits[0].hash.clone(), // fix: typo
                action: "fixup".to_string(),
                custom_message: None,
            },
            InteractiveRebasePlanEntry {
                hash: preview.commits[3].hash.clone(), // feat: first
                action: "reword".to_string(),
                custom_message: Some("feat: unified feature\n\nAll cleaned up".to_string()),
            },
        ];

        let res = git
            .interactive_rebase(
                dir.path(),
                preview.base_hash.as_deref(),
                preview.is_root,
                plan,
                false,
            )
            .await
            .unwrap();
        assert!(!res.has_conflicts);

        let after = git.log_page(dir.path(), 0, 10, true).await.unwrap();
        assert_eq!(after.commits.len(), 2);
        assert_eq!(after.commits[0].subject, "feat: unified feature");
        assert_eq!(after.commits[0].body, "All cleaned up");
        assert_eq!(after.commits[1].subject, "chore: root");
        assert!(!dir.path().join("f3.txt").exists());
        assert!(!dir.path().join(".git").join(INTERACTIVE_REBASE_TEMP_DIR).exists());

        // Root commit preview & reword
        let root_hash = after.commits[1].hash.clone();
        let root_preview = git
            .interactive_rebase_preview(dir.path(), &root_hash)
            .await
            .unwrap();
        assert!(root_preview.is_root);
        assert_eq!(root_preview.base_hash, None);
        assert_eq!(root_preview.commits.len(), 2);

        let root_plan = vec![
            InteractiveRebasePlanEntry {
                hash: root_preview.commits[0].hash.clone(),
                action: "pick".to_string(),
                custom_message: None,
            },
            InteractiveRebasePlanEntry {
                hash: root_preview.commits[1].hash.clone(),
                action: "reword".to_string(),
                custom_message: Some("chore: initial root updated".to_string()),
            },
        ];
        let root_res = git
            .interactive_rebase(dir.path(), None, true, root_plan, false)
            .await
            .unwrap();
        assert!(!root_res.has_conflicts);
        let after_root = git.log_page(dir.path(), 0, 10, true).await.unwrap();
        assert_eq!(after_root.commits.len(), 2);
        assert_eq!(after_root.commits[1].subject, "chore: initial root updated");

        // Conflict when dropping an earlier commit that modifies shared line, then continue with reword intact
        std::fs::write(dir.path().join("seq.txt"), "line1\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "c1: add seq").await.unwrap();

        std::fs::write(dir.path().join("seq.txt"), "line1\nline2\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "c2: touch seq").await.unwrap();

        std::fs::write(dir.path().join("seq.txt"), "line1\nline2\nline3\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "c3: extend seq").await.unwrap();

        let p_c1 = git.log_page(dir.path(), 0, 10, true).await.unwrap();
        let c1_hash = p_c1.commits[2].hash.clone();
        let c_prev = git.interactive_rebase_preview(dir.path(), &c1_hash).await.unwrap();
        let conflict_plan = vec![
            InteractiveRebasePlanEntry {
                hash: c_prev.commits[0].hash.clone(), // c3
                action: "reword".to_string(),
                custom_message: Some("c3: preserved reword after conflict".to_string()),
            },
            InteractiveRebasePlanEntry {
                hash: c_prev.commits[1].hash.clone(), // c2
                action: "drop".to_string(),
                custom_message: None,
            },
            InteractiveRebasePlanEntry {
                hash: c_prev.commits[2].hash.clone(), // c1
                action: "pick".to_string(),
                custom_message: None,
            },
        ];
        let c_res = git
            .interactive_rebase(
                dir.path(),
                c_prev.base_hash.as_deref(),
                false,
                conflict_plan,
                false,
            )
            .await
            .unwrap();
        assert!(c_res.has_conflicts);
        let st_mid = git.status(dir.path()).await.unwrap();
        let prog = st_mid.in_progress_op.unwrap().rebase_progress.unwrap();
        assert!(prog.is_interactive);

        std::fs::write(dir.path().join("seq.txt"), "line1\nline3\n").unwrap();
        git.stage_paths(dir.path(), &["seq.txt".to_string()])
            .await
            .unwrap();
        let cont = git.rebase_continue(dir.path()).await.unwrap();
        assert!(!cont.has_conflicts);
        let after_cont = git.log_page(dir.path(), 0, 10, true).await.unwrap();
        assert_eq!(after_cont.commits[0].subject, "c3: preserved reword after conflict");
        assert!(!dir.path().join(".git").join(INTERACTIVE_REBASE_TEMP_DIR).exists());

        // Merge commit in range must be flagged and blocked
        git.create_branch(dir.path(), "side", None, true).await.unwrap();
        std::fs::write(dir.path().join("side.txt"), "side\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "side commit").await.unwrap();
        git.checkout_branch(dir.path(), "main").await.unwrap();
        std::fs::write(dir.path().join("main_only.txt"), "m\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "main commit").await.unwrap();
        git.merge_target(dir.path(), "side", MergeStrategy::NoFf, false)
            .await
            .unwrap();

        let p_merge = git.log_page(dir.path(), 0, 10, true).await.unwrap();
        let merge_preview = git
            .interactive_rebase_preview(dir.path(), &p_merge.commits[0].hash)
            .await
            .unwrap();
        assert!(merge_preview.has_merge_commits);
        assert!(git
            .interactive_rebase(
                dir.path(),
                merge_preview.base_hash.as_deref(),
                false,
                vec![InteractiveRebasePlanEntry {
                    hash: p_merge.commits[0].hash.clone(),
                    action: "pick".to_string(),
                    custom_message: None,
                }],
                false,
            )
            .await
            .is_err());
    }

    #[tokio::test]
    async fn pull_strategies_merge_rebase_ff_only_and_autostash() {
        let remote_dir = tempdir().expect("create bare remote");
        assert!(StdCommand::new("git")
            .args(["init", "--bare"])
            .current_dir(remote_dir.path())
            .status()
            .unwrap()
            .success());

        let local_a = init_temp_repo();
        let local_b = init_temp_repo();
        let remote_url = remote_dir.path().to_string_lossy().into_owned();
        for repo in [local_a.path(), local_b.path()] {
            assert!(StdCommand::new("git")
                .args(["remote", "add", "origin", &remote_url])
                .current_dir(repo)
                .status()
                .unwrap()
                .success());
        }

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        std::fs::write(local_a.path().join("a.txt"), "v1\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        git.commit(local_a.path(), "chore: init").await.unwrap();
        git.push(local_a.path()).await.unwrap();

        git.fetch(local_b.path()).await.unwrap();
        assert!(StdCommand::new("git")
            .args(["checkout", "-b", "main", "origin/main"])
            .current_dir(local_b.path())
            .status()
            .unwrap()
            .success());

        // 1. FF-only succeeds when remote is strictly ahead
        std::fs::write(local_a.path().join("a.txt"), "v2\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        git.commit(local_a.path(), "feat: remote v2").await.unwrap();
        git.push(local_a.path()).await.unwrap();

        let ff_ok = git
            .pull_with_options(local_b.path(), PullStrategy::FfOnly, false, None)
            .await
            .unwrap();
        assert_eq!(ff_ok.action, "pull");
        assert_eq!(
            std::fs::read_to_string(local_b.path().join("a.txt")).unwrap(),
            "v2\n"
        );

        // 2. Diverge local_a and local_b -> FF-only must fail
        std::fs::write(local_a.path().join("remote_only.txt"), "r1\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        git.commit(local_a.path(), "feat: remote diverge")
            .await
            .unwrap();
        git.push(local_a.path()).await.unwrap();

        std::fs::write(local_b.path().join("local_only.txt"), "l1\n").unwrap();
        git.stage_paths(local_b.path(), &[]).await.unwrap();
        git.commit(local_b.path(), "feat: local diverge")
            .await
            .unwrap();

        assert!(git
            .pull_with_options(local_b.path(), PullStrategy::FfOnly, false, None)
            .await
            .is_err());

        // 3. Pull --rebase --autostash succeeds with dirty tree and keeps linear history (1 parent)
        std::fs::write(local_b.path().join("local_only.txt"), "l1-dirty\n").unwrap();
        let rebase_pull = git
            .pull_with_options(local_b.path(), PullStrategy::Rebase, true, None)
            .await
            .unwrap();
        assert_eq!(rebase_pull.action, "pull");
        let head_after_rebase = git.status(local_b.path()).await.unwrap().head_commit.unwrap();
        assert!(!head_after_rebase.is_merge);
        assert_eq!(head_after_rebase.parent_count, 1);
        assert_eq!(
            std::fs::read_to_string(local_b.path().join("local_only.txt")).unwrap(),
            "l1-dirty\n"
        );
        assert!(local_b.path().join("remote_only.txt").exists());
    }

    #[tokio::test]
    async fn prefixed_branch_names_resolve_without_shadowing_explicit_refs() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let dir = init_temp_repo();
        let repo = dir.path();
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        let base = fixture_git(repo, &["rev-parse", "HEAD"]);
        fixture_git(repo, &["tag", "v1"]);
        fixture_git(repo, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
        fixture_git(repo, &["update-ref", "refs/stash", "HEAD"]);
        fixture_git(repo, &["switch", "-c", "topic"]);
        fixture_git(repo, &["commit", "--allow-empty", "-m", "topic"]);
        let topic = fixture_git(repo, &["rev-parse", "HEAD"]);
        for name in ["tags/v1", "heads/main", "remotes/origin/main", "refs/tags/v1", "stash"] {
            fixture_git(repo, &["branch", name]);
        }

        for name in ["tags/v1", "heads/main", "remotes/origin/main", "refs/heads/refs/tags/v1", "stash"] {
            let preview = git.merge_preview(repo, name).await.unwrap();
            assert_eq!(preview.target_hash, topic, "{name}");
        }
        for name in ["refs/tags/v1", "refs/heads/main", "refs/remotes/origin/main", &base] {
            let preview = git.merge_preview(repo, name).await.unwrap();
            assert_eq!(preview.target_hash, base, "{name}");
        }
        // 不展开无歧义的分支名，避免改变 Git 自动生成的合并说明。
        fixture_git(repo, &["branch", "tags/free"]);
        for name in ["topic", "tags/free"] {
            assert_eq!(git.branch_revision(repo, name).await.unwrap(), name);
        }
    }

    #[tokio::test]
    async fn branch_operations_do_not_target_same_named_tags() {
        let local = init_temp_repo();
        let repo = local.path();
        let remote = tempdir().unwrap();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        git.run_git(Some(remote.path()), &["init", "--bare"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        git.run_git(
            Some(repo),
            &["remote", "add", "origin", remote.path().to_str().unwrap()],
            GIT_IO_TIMEOUT,
        )
        .await
        .unwrap();
        std::fs::write(repo.join("base.txt"), "v1\n").unwrap();
        git.stage_paths(repo, &[]).await.unwrap();
        git.commit(repo, "init").await.unwrap();
        git.create_tag(repo, "main", None, None, false).await.unwrap();

        let err = git
            .push_with_force_options(repo, None, None, true, None)
            .await
            .unwrap_err();
        assert!(err.contains("protected branch 'main'"), "{err}");
        let branches = git.list_branches(repo).await.unwrap();
        let current = branches.iter().find(|b| b.is_current).unwrap();
        assert_eq!(current.name, "main");
        assert!(current.is_merged);
        git.push_branch(repo, &current.name).await.unwrap();
        let result = git.push_branches(repo, &["main".into()]).await.unwrap();
        assert_eq!(result.up_to_date, ["main"]);

        std::fs::write(repo.join("base.txt"), "v2\n").unwrap();
        git.stage_paths(repo, &[]).await.unwrap();
        git.commit(repo, "second").await.unwrap();
        let preview = git.merge_preview(repo, &current.name).await.unwrap();
        assert_eq!(preview.current_head_hash.as_ref(), Some(&preview.target_hash));
        let tag = git.merge_preview(repo, "refs/tags/main").await.unwrap();
        assert_ne!(tag.target_hash, preview.target_hash);
        let rebase = git.rebase_preview(repo, &current.name).await.unwrap();
        assert!(rebase.is_same_as_head);
        let compare = git
            .compare_summary(repo, "refs/tags/main", &current.name, CompareMode::TwoDot)
            .await
            .unwrap();
        assert_eq!(compare.files.len(), 1);
        let source = BlobSource::Ref(current.name.clone());
        assert_eq!(git.read_blob(repo, "base.txt", &source).await.unwrap(), b"v2\n");
        let context = git
            .read_file_lines_range(repo, "base.txt", &source, 1, 1)
            .await
            .unwrap();
        assert_eq!(context.lines, ["v2"]);
        git.create_branch(repo, "topic", Some(&current.name), true).await.unwrap();
        let topic = git.merge_preview(repo, "topic").await.unwrap();
        assert_eq!(topic.target_hash, preview.target_hash);

        // The local tag is newer than the remote-tracking branch of the same name.
        git.create_tag(repo, "origin/main", None, None, false).await.unwrap();
        let remote_preview = git.merge_preview(repo, "origin/main").await.unwrap();
        assert_eq!(remote_preview.target_hash, tag.target_hash);
        git.checkout_remote_branch(repo, "origin/main", Some("from-remote"))
            .await
            .unwrap();
        assert_eq!(
            git.merge_preview(repo, "HEAD").await.unwrap().target_hash,
            tag.target_hash
        );

        // A stale remote branch can disappear while its same-named tag still exists.
        git.create_tag(repo, "stale", None, None, false).await.unwrap();
        git.push_tag(repo, "stale").await.unwrap();
        let _ = git.delete_remote_branch(repo, "origin/stale").await;
        git.run_git(
            Some(remote.path()),
            &["show-ref", "--verify", "refs/tags/stale"],
            GIT_PROBE_TIMEOUT,
        )
        .await
        .expect("the unrelated remote tag must still exist");
    }

    fn fixture_git(repo: &Path, args: &[&str]) -> String {
        let out = StdCommand::new("git").args(args).current_dir(repo).output().unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    fn add_bare_remote(repo: &Path, name: &str) -> tempfile::TempDir {
        let bare = tempdir().unwrap();
        fixture_git(bare.path(), &["init", "--bare"]);
        fixture_git(repo, &["remote", "add", name, bare.path().to_str().unwrap()]);
        bare
    }

    #[tokio::test]
    async fn queued_push_never_publishes_a_different_branch() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["switch", "-c", "confirmed"]);
        let selected = git.current_branch(repo).await.unwrap();
        fixture_git(repo, &["switch", "-c", "private"]);
        let result = git
            .push_current_branch(repo, Some(&selected), None, None, false, None)
            .await;
        assert!(fixture_git(origin.path(), &["for-each-ref", "refs/heads"]).is_empty());
        assert!(result.is_err(), "expected only {selected}");
        fixture_git(repo, &["switch", &selected]);
        git.push_current_branch(repo, Some(&selected), None, None, false, None)
            .await
            .unwrap();
        assert_eq!(
            fixture_git(origin.path(), &["for-each-ref", "--format=%(refname)", "refs/heads"]),
            "refs/heads/confirmed"
        );
    }

    #[tokio::test]
    async fn queued_first_push_does_not_guess_between_conflicting_remotes() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        let work = add_bare_remote(repo, "work");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["config", "branch.main.pushRemote", "work"]);
        assert!(git
            .push_current_branch(repo, Some("main"), None, None, false, None)
            .await
            .is_err());
        for remote in [origin.path(), work.path()] {
            assert!(fixture_git(remote, &["for-each-ref"]).is_empty());
        }
    }

    #[tokio::test]
    async fn queued_push_limits_matching_branches_and_implicit_tags() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        let work = add_bare_remote(repo, "work");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["switch", "-c", "topic"]);
        fixture_git(repo, &["push", "-u", "work", "main", "topic"]);
        let base = fixture_git(repo, &["rev-parse", "HEAD"]);
        fixture_git(repo, &["commit", "--allow-empty", "-m", "publish"]);
        fixture_git(repo, &["branch", "-f", "main", "HEAD"]);
        fixture_git(repo, &["tag", "-a", "private", "-m", "private tag"]);
        fixture_git(repo, &["config", "push.default", "matching"]);
        fixture_git(repo, &["config", "push.followTags", "true"]);

        git.push_current_branch(repo, Some("topic"), None, None, false, None)
            .await
            .unwrap();
        assert_eq!(fixture_git(work.path(), &["rev-parse", "main"]), base);
        assert!(fixture_git(origin.path(), &["for-each-ref"]).is_empty());
        git.push_current_branch(repo, Some("topic"), Some("origin"), Some(true), false, None)
            .await
            .unwrap();
        let head = fixture_git(repo, &["rev-parse", "HEAD"]);
        for remote in [work.path(), origin.path()] {
            assert_eq!(fixture_git(remote, &["rev-parse", "topic"]), head);
            assert!(fixture_git(remote, &["for-each-ref", "refs/tags"]).is_empty());
        }
        assert_eq!(fixture_git(repo, &["config", "branch.topic.remote"]), "work");
    }

    #[tokio::test]
    async fn queued_push_rejects_unrelated_refspec_while_manual_push_respects_it() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["push", "-u", "origin", "main"]);
        fixture_git(repo, &["branch", "private"]);
        fixture_git(repo, &["commit", "--allow-empty", "-m", "publish"]);
        fixture_git(
            repo,
            &["config", "remote.origin.push", "refs/heads/private:refs/heads/private"],
        );

        assert!(git
            .push_current_branch(repo, Some("main"), None, None, false, None)
            .await
            .is_err());
        assert!(fixture_git(origin.path(), &["for-each-ref", "refs/heads/private"]).is_empty());
        git.push(repo).await.unwrap();
        assert_eq!(
            fixture_git(origin.path(), &["rev-parse", "private"]),
            fixture_git(repo, &["rev-parse", "private"])
        );
    }

    #[tokio::test]
    async fn single_push_limits_force_to_the_confirmed_branch() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["switch", "-c", "topic"]);
        fixture_git(repo, &["push", "-u", "origin", "topic"]);
        fixture_git(repo, &["switch", "main"]);
        fixture_git(repo, &["commit", "--allow-empty", "-m", "keep remote main"]);
        fixture_git(repo, &["push", "-u", "origin", "main"]);
        let main = fixture_git(repo, &["rev-parse", "main"]);
        fixture_git(repo, &["switch", "topic"]);
        fixture_git(repo, &["branch", "-f", "main", "HEAD"]);
        fixture_git(repo, &["commit", "--allow-empty", "-m", "topic only"]);

        fixture_git(repo, &["config", "push.default", "matching"]);
        git.push_with_force_options(repo, None, None, true, None).await.unwrap();
        assert_eq!(fixture_git(origin.path(), &["rev-parse", "main"]), main);
        assert_eq!(
            fixture_git(origin.path(), &["rev-parse", "topic"]),
            fixture_git(repo, &["rev-parse", "topic"])
        );

        fixture_git(repo, &["config", "remote.origin.push", "refs/heads/topic:refs/heads/main"]);
        assert!(git.push_with_force_options(repo, None, None, true, None).await.is_err());
        assert_eq!(fixture_git(origin.path(), &["rev-parse", "main"]), main);
    }

    #[tokio::test]
    async fn single_push_respects_push_remote_and_requires_explicit_force_for_another_remote() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        let work = add_bare_remote(repo, "work");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["switch", "-c", "topic"]);
        fixture_git(repo, &["push", "-u", "work", "topic"]);
        let upstream = fixture_git(work.path(), &["rev-parse", "topic"]);
        fixture_git(repo, &["config", "branch.topic.pushRemote", "origin"]);
        fixture_git(repo, &["config", "push.default", "current"]);
        fixture_git(repo, &["commit", "--allow-empty", "-m", "publish"]);
        assert!(git
            .push_current_branch(repo, Some("topic"), None, None, false, None)
            .await
            .is_err());
        assert!(fixture_git(origin.path(), &["for-each-ref"]).is_empty());
        git.push(repo).await.unwrap();
        let published = fixture_git(repo, &["rev-parse", "topic"]);
        assert_eq!(fixture_git(origin.path(), &["rev-parse", "topic"]), published);

        fixture_git(repo, &["commit", "--allow-empty", "--amend", "-m", "rewrite"]);
        assert!(git.push_with_force_options(repo, None, None, true, None).await.is_err());
        assert_eq!(fixture_git(origin.path(), &["rev-parse", "topic"]), published);
        git.push_with_force_options(repo, Some("origin"), None, true, None)
            .await
            .unwrap();
        assert_eq!(
            fixture_git(origin.path(), &["rev-parse", "topic"]),
            fixture_git(repo, &["rev-parse", "topic"])
        );
        assert_eq!(fixture_git(work.path(), &["rev-parse", "topic"]), upstream);
        assert_eq!(fixture_git(repo, &["rev-parse", "--abbrev-ref", "@{u}"]), "work/topic");
    }

    #[tokio::test]
    async fn narrow_fetch_respects_configured_push_upstream() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        let work = add_bare_remote(repo, "work");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["switch", "-c", "Feature.v2"]);
        fixture_git(repo, &["push", "-u", "work", "Feature.v2:review"]);
        fixture_git(
            repo,
            &[
                "config",
                "remote.work.fetch",
                "+refs/heads/main:refs/remotes/work/main",
            ],
        );
        fixture_git(repo, &["config", "push.default", "upstream"]);
        // Git 的 branch 子节区分大小写，不能混用其他分支的目标。
        fixture_git(repo, &["config", "branch.feature.v2.remote", "origin"]);
        fixture_git(
            repo,
            &["config", "branch.feature.v2.merge", "refs/heads/wrong"],
        );

        for action in ["current", "named", "batch"] {
            fixture_git(repo, &["commit", "--allow-empty", "-m", action]);
            match action {
                "current" => {
                    git.push(repo).await.unwrap();
                }
                "named" => {
                    git.push_branch(repo, "Feature.v2").await.unwrap();
                }
                _ => {
                    git.push_branches(repo, &["Feature.v2".into()])
                        .await
                        .unwrap();
                }
            }
            assert_eq!(
                fixture_git(work.path(), &["rev-parse", "review"]),
                fixture_git(repo, &["rev-parse", "HEAD"])
            );
            assert!(fixture_git(origin.path(), &["for-each-ref", "refs/heads"]).is_empty());
        }
        let err = git
            .push_with_force_options(repo, None, None, true, None)
            .await
            .unwrap_err();
        assert!(err.contains("Cannot verify"), "{err}");
        assert!(git
            .push_current_branch(repo, Some("Feature.v2"), None, None, false, None)
            .await
            .is_err());
        git.push_with_options(repo, Some("origin"), Some(true), None)
            .await
            .unwrap();
        assert_eq!(
            fixture_git(repo, &["config", "branch.Feature.v2.remote"]),
            "work"
        );
        assert_eq!(
            fixture_git(repo, &["config", "branch.Feature.v2.merge"]),
            "refs/heads/review"
        );
    }

    #[tokio::test]
    async fn missing_upstream_remote_does_not_publish_to_origin() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["config", "branch.main.remote", "removed"]);
        fixture_git(repo, &["config", "branch.main.merge", "refs/heads/review"]);
        assert!(git.push_branch(repo, "main").await.is_err());
        assert!(git.push_branches(repo, &["main".into()]).await.is_err());
        assert!(git.push(repo).await.is_err());
        assert!(fixture_git(origin.path(), &["for-each-ref", "refs/heads"]).is_empty());
    }

    #[tokio::test]
    async fn single_push_preserves_gone_and_local_upstreams() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        let work = add_bare_remote(repo, "work");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["switch", "-c", "topic"]);
        fixture_git(repo, &["push", "-u", "work", "topic:feature"]);
        fixture_git(repo, &["push", "work", "--delete", "feature"]);
        git.push_branch(repo, "topic").await.unwrap();
        assert!(fixture_git(origin.path(), &["for-each-ref", "refs/heads"]).is_empty());
        assert_eq!(
            fixture_git(work.path(), &["rev-parse", "feature"]),
            fixture_git(repo, &["rev-parse", "topic"])
        );
        fixture_git(repo, &["push", "work", "--delete", "feature"]);
        fixture_git(repo, &["config", "push.default", "upstream"]);
        git.push(repo).await.unwrap();
        assert_eq!(fixture_git(repo, &["rev-parse", "--abbrev-ref", "@{u}"]), "work/feature");
        fixture_git(repo, &["push", "work", "--delete", "feature"]);
        git.push_current_branch(repo, Some("topic"), None, None, false, None)
            .await
            .unwrap();
        assert_eq!(fixture_git(repo, &["rev-parse", "--abbrev-ref", "@{u}"]), "work/feature");
        assert!(fixture_git(origin.path(), &["for-each-ref", "refs/heads"]).is_empty());

        fixture_git(repo, &["branch", "--set-upstream-to=main", "topic"]);
        assert!(git
            .push_current_branch(repo, Some("topic"), None, None, false, None)
            .await
            .is_err());
        git.push_branch(repo, "topic").await.unwrap();
        assert_eq!(fixture_git(repo, &["rev-parse", "--abbrev-ref", "@{u}"]), "main");
    }

    #[tokio::test]
    async fn force_with_lease_allows_diverged_feature_and_blocks_protected_branches() {
        let remote_dir = tempdir().expect("create bare remote");
        assert!(StdCommand::new("git")
            .args(["init", "--bare"])
            .current_dir(remote_dir.path())
            .status()
            .unwrap()
            .success());

        let local = init_temp_repo();
        let remote_url = remote_dir.path().to_string_lossy().into_owned();
        assert!(StdCommand::new("git")
            .args(["remote", "add", "origin", &remote_url])
            .current_dir(local.path())
            .status()
            .unwrap()
            .success());

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::ZhCn)));

        std::fs::write(local.path().join("base.txt"), "v1\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "chore: init").await.unwrap();
        git.push_branch(local.path(), "main").await.unwrap();

        // Create and push feature branch
        git.create_branch(local.path(), "feat/rebased", None, true)
            .await
            .unwrap();
        std::fs::write(local.path().join("feat.txt"), "f1\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: initial").await.unwrap();
        git.push_branch(local.path(), "feat/rebased").await.unwrap();

        // Rewrite feat/rebased so it diverges from origin/feat/rebased
        assert!(StdCommand::new("git")
            .args(["commit", "--amend", "-m", "feat: rewritten"])
            .current_dir(local.path())
            .status()
            .unwrap()
            .success());

        // Normal push fails (non-fast-forward)
        assert!(git
            .push_branches_with_force_options(
                local.path(),
                &["feat/rebased".to_string()],
                None,
                None,
                false,
                None,
            )
            .await
            .is_err());

        // Safe force-with-lease succeeds on feature branch via push_branches
        let fwl_branches = git
            .push_branches_with_force_options(
                local.path(),
                &["feat/rebased".to_string()],
                None,
                None,
                true,
                None,
            )
            .await
            .unwrap();
        assert_eq!(fwl_branches.pushed, vec!["feat/rebased".to_string()]);
        assert!(fwl_branches.failed.is_empty());

        // Rewrite again and verify repo_push (push_with_force_options) also succeeds on feature branch
        assert!(StdCommand::new("git")
            .args(["commit", "--amend", "-m", "feat: rewritten twice"])
            .current_dir(local.path())
            .status()
            .unwrap()
            .success());
        let fwl_single = git
            .push_with_force_options(local.path(), None, None, true, None)
            .await
            .unwrap();
        assert_eq!(fwl_single.action, "push");

        // Hard guardrail: push_branches rejects when ANY branch is protected (main / master)
        let mixed_err = git
            .push_branches_with_force_options(
                local.path(),
                &["feat/rebased".to_string(), "main".to_string()],
                None,
                None,
                true,
                None,
            )
            .await
            .unwrap_err();
        assert!(mixed_err.contains("main"));

        // Hard guardrail: single push on protected main branch is rejected
        git.checkout_branch(local.path(), "main").await.unwrap();
        let main_err = git
            .push_with_force_options(local.path(), None, None, true, None)
            .await
            .unwrap_err();
        assert!(main_err.contains("main"));

        // Hard guardrail: master is also protected
        git.create_branch(local.path(), "master", None, true)
            .await
            .unwrap();
        let master_err = git
            .push_with_force_options(local.path(), None, None, true, None)
            .await
            .unwrap_err();
        assert!(master_err.contains("master"));
    }

    #[tokio::test]
    async fn conflict_block_read_and_write_resolved_roundtrip() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        std::fs::write(dir.path().join("config.ts"), "export const A = 1\nexport const B = 2\n")
            .unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "init").await.unwrap();

        git.create_branch(dir.path(), "feat", None, true)
            .await
            .unwrap();
        std::fs::write(
            dir.path().join("config.ts"),
            "export const A = 20\nexport const B = 2\n",
        )
        .unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat change").await.unwrap();

        git.checkout_branch(dir.path(), "main").await.unwrap();
        std::fs::write(
            dir.path().join("config.ts"),
            "export const A = 10\nexport const B = 2\n",
        )
        .unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "main change").await.unwrap();

        let merged = git
            .merge_target(dir.path(), "feat", MergeStrategy::Default, false)
            .await
            .unwrap();
        assert!(merged.has_conflicts);

        // 1. 路径穿越、.git 访问与指向仓库外的悬空符号链接必须被拒绝
        assert!(git
            .read_conflict_blocks(dir.path(), "../outside.txt")
            .await
            .is_err());
        assert!(git
            .read_conflict_blocks(dir.path(), ".git/config")
            .await
            .is_err());
        assert!(git
            .write_resolved_file(dir.path(), "../outside.txt", "ok\n", false)
            .await
            .is_err());

        #[cfg(unix)]
        {
            let outside_dir = tempfile::tempdir().unwrap();
            let outside_target = outside_dir.path().join("escaped.txt");
            let dangling_link = dir.path().join("dangling.ts");
            std::os::unix::fs::symlink(&outside_target, &dangling_link).unwrap();
            assert!(git
                .write_resolved_file(dir.path(), "dangling.ts", "escaped\n", false)
                .await
                .is_err());
            assert!(!outside_target.exists());
            std::fs::remove_file(&dangling_link).unwrap();
        }

        // 2. 结构化读取冲突块
        let parsed = git
            .read_conflict_blocks(dir.path(), "config.ts")
            .await
            .unwrap();
        assert!(parsed.exists);
        assert!(parsed.has_conflict_markers);
        assert!(!parsed.has_malformed_markers);
        assert_eq!(parsed.conflict_count, 1);

        // 3. 含残留冲突标记的文本必须拦截
        assert!(git
            .write_resolved_file(
                dir.path(),
                "config.ts",
                "<<<<<<< HEAD\nexport const A = 10\n=======\nexport const A = 20\n>>>>>>> feat\n",
                true,
            )
            .await
            .is_err());

        // 4. 写回净文本并自动暂存
        git.write_resolved_file(
            dir.path(),
            "config.ts",
            "export const A = 10\nexport const A2 = 20\nexport const B = 2\n",
            true,
        )
        .await
        .unwrap();

        let after_read = git
            .read_conflict_blocks(dir.path(), "config.ts")
            .await
            .unwrap();
        assert!(!after_read.has_conflict_markers);
        assert_eq!(after_read.conflict_count, 0);

        let st = git.status(dir.path()).await.unwrap();
        assert!(st.unstaged.iter().all(|f| f.status != "U"));
        assert!(st.staged.iter().any(|f| f.path == "config.ts"));
    }

    #[tokio::test]
    async fn reflog_tracks_reset_amend_and_orphaned_commits() {
        let dir = init_temp_repo();

        std::fs::write(dir.path().join("a.txt"), "v1\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "-A"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "c1"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());

        std::fs::write(dir.path().join("a.txt"), "v2\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "-A"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "c2-will-be-orphaned"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        let out = StdCommand::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(dir.path())
            .output()
            .unwrap();
        let orphaned_hash = String::from_utf8_lossy(&out.stdout).trim().to_string();

        assert!(StdCommand::new("git")
            .args(["reset", "--hard", "HEAD~1"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let page = git
            .list_reflog(dir.path(), Some("HEAD"), 0, 20)
            .await
            .unwrap();
        assert_eq!(page.target_ref, "HEAD");
        assert!(page.entries.len() >= 3);
        assert_eq!(page.entries[0].action, "reset");
        assert!(page.entries[0].is_current_head);
        assert!(!page.entries[0].is_orphaned);

        let lost = page
            .entries
            .iter()
            .find(|e| e.hash == orphaned_hash)
            .expect("orphaned commit should remain in reflog");
        assert!(lost.is_orphaned);
        assert!(!lost.is_current_head);
    }

    #[tokio::test]
    async fn repo_git_config_reads_overrides_and_unsets_local_fields() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        let initial = git.get_repo_git_config(dir.path()).await.unwrap();
        assert_eq!(initial.user_name.source, "local");
        assert_eq!(initial.user_name.local.as_deref(), Some("MonoGit Test"));

        let updated = git
            .update_repo_git_config(
                dir.path(),
                UpdateRepoGitConfigRequest {
                    scope: "local".to_string(),
                    user_name: Some("Custom Author".to_string()),
                    user_email: Some("custom@monogit.dev".to_string()),
                    pull_rebase: Some("merges".to_string()),
                    core_autocrlf: Some("input".to_string()),
                    commit_gpgsign: Some("false".to_string()),
                },
            )
            .await
            .unwrap();
        assert_eq!(updated.user_name.local.as_deref(), Some("Custom Author"));
        assert_eq!(updated.user_email.local.as_deref(), Some("custom@monogit.dev"));
        assert_eq!(updated.pull_rebase.local.as_deref(), Some("merges"));
        assert_eq!(updated.core_autocrlf.local.as_deref(), Some("input"));
        assert_eq!(updated.commit_gpgsign.local.as_deref(), Some("false"));

        // 传入空串时 unset 本地配置（包含本来不存在的键值，退出码 5 也应视为成功）
        let cleared = git
            .update_repo_git_config(
                dir.path(),
                UpdateRepoGitConfigRequest {
                    scope: "local".to_string(),
                    user_name: Some(String::new()),
                    user_email: None,
                    pull_rebase: Some(String::new()),
                    core_autocrlf: Some(String::new()),
                    commit_gpgsign: Some(String::new()),
                },
            )
            .await
            .unwrap();
        assert_eq!(cleared.user_name.local, None);
        assert_eq!(cleared.pull_rebase.local, None);
    }

    #[tokio::test]
    async fn commit_patch_uses_first_parent_for_merges_and_mailbox_for_normal_commits() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        fixture_git(root, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(root, &["switch", "-c", "topic"]);
        std::fs::write(root.join("topic.txt"), "from topic\n").unwrap();
        fixture_git(root, &["add", "topic.txt"]);
        fixture_git(root, &["commit", "-m", "topic change"]);
        fixture_git(root, &["switch", "main"]);
        std::fs::write(root.join("main.txt"), "from main\n").unwrap();
        fixture_git(root, &["add", "main.txt"]);
        fixture_git(root, &["commit", "-m", "main change"]);
        let ordinary = fixture_git(root, &["rev-parse", "HEAD"]);
        fixture_git(root, &["merge", "--no-ff", "topic", "-m", "merge topic"]);
        let merge = fixture_git(root, &["rev-parse", "HEAD"]);

        let normal = git
            .get_raw_diff(root, "commit", None, Some(&ordinary))
            .await
            .unwrap();
        assert!(detect_mailbox_patch(normal.as_bytes()));
        assert!(normal.contains(&ordinary));
        assert!(normal.contains("diff --git a/main.txt b/main.txt"));

        fixture_git(root, &["config", "log.diffMerges", "combined"]);
        let patch = git
            .get_raw_diff(root, "commit", None, Some(&merge))
            .await
            .unwrap();
        assert!(!detect_mailbox_patch(patch.as_bytes()));
        assert!(patch.contains(&merge));
        assert!(patch.contains("diff --git a/topic.txt b/topic.txt"));
        assert!(!patch.contains("diff --git a/main.txt b/main.txt"));
        let files = git.commit_files(root, &merge).await.unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "topic.txt");
        assert_eq!(files[0].additions, Some(1));
        let diff = git.commit_diff_file(root, &merge, "topic.txt").await.unwrap();
        assert_eq!(diff.additions, 1);
    }

    #[tokio::test]
    async fn patch_export_preserves_non_utf8_bytes_and_copy_rejects_lossy_text() {
        let dir = init_temp_repo();
        let root = dir.path();
        let dest = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let patch = dest.path().join("change.patch");
        let raw = b"\xd6\xd0\xce\xc4";
        std::fs::write(root.join("note"), raw).unwrap();

        for scope in ["working-file", "staged-file", "staged-all"] {
            if scope == "staged-file" {
                git.stage_paths(root, &[]).await.unwrap();
            }
            let file = (scope != "staged-all").then_some("note");
            let exported = git
                .export_patch(root, patch.to_str().unwrap(), scope, file, None)
                .await
                .unwrap();
            assert_eq!(exported.byte_size, std::fs::read(&patch).unwrap().len());
            git.apply_patch(dest.path(), patch.to_str().unwrap(), false, false)
                .await
                .unwrap();
            assert_eq!(std::fs::read(dest.path().join("note")).unwrap(), raw);
            std::fs::remove_file(dest.path().join("note")).unwrap();
            assert!(git
                .get_raw_diff(root, scope, file, None)
                .await
                .unwrap_err()
                .contains("UTF-8"));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn untracked_patch_preserves_symlinks_and_executable_files() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let dir = init_temp_repo();
        let root = dir.path();
        let dest = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join("target"), "private contents").unwrap();
        symlink("target", root.join("link")).unwrap();
        symlink("missing", root.join("broken")).unwrap();
        std::fs::write(root.join("run"), "echo test\r\n").unwrap();
        std::fs::set_permissions(root.join("run"), std::fs::Permissions::from_mode(0o755)).unwrap();
        for path in ["link", "broken", "run"] {
            let patch = git
                .get_raw_diff(root, "working-file", Some(path), None)
                .await
                .unwrap();
            assert!(!patch.contains("private contents"));
            git.run_git_raw(
                Some(dest.path()),
                &["apply", "-"],
                Some(patch.as_bytes()),
                GIT_IO_TIMEOUT,
            )
            .await
            .unwrap();
        }
        assert_eq!(
            std::fs::read_link(dest.path().join("link")).unwrap(),
            Path::new("target")
        );
        assert_eq!(
            std::fs::read_link(dest.path().join("broken")).unwrap(),
            Path::new("missing")
        );
        let script = dest.path().join("run");
        assert_ne!(script.metadata().unwrap().permissions().mode() & 0o111, 0);
        assert_eq!(std::fs::read(script).unwrap(), b"echo test\r\n");
    }

    #[tokio::test]
    async fn untracked_patch_roundtrip_preserves_empty_files_and_line_endings() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        for (name, content) in [
            ("crlf.txt", "a\r\nb\r\n"),
            ("empty.txt", ""),
            (" no-eol.txt", "a\nb\r"),
            #[cfg(unix)]
            ("tab\tline\nfile.txt", "test"),
        ] {
            let path = root.join(name);
            std::fs::write(&path, content).unwrap();
            let raw = git.get_raw_diff(root, "working-file", Some(name), None).await.unwrap();
            if content.is_empty() {
                assert!(!raw.contains("@@"));
            }
            std::fs::remove_file(&path).unwrap();
            git.run_git_raw(Some(root), &["apply", "-"], Some(raw.as_bytes()), GIT_IO_TIMEOUT)
                .await
                .unwrap();
            assert_eq!(std::fs::read_to_string(&path).unwrap(), content);
        }
    }

    #[tokio::test]
    async fn patch_export_preview_and_apply_roundtrip() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        std::fs::write(dir.path().join("demo.txt"), "one\ntwo\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "chore: init").await.unwrap();

        std::fs::write(dir.path().join("demo.txt"), "one\ntwo-edited\n").unwrap();
        let patch_path = dir.path().join("change.patch");
        let patch_path_str = patch_path.to_string_lossy().into_owned();

        let exported = git
            .export_patch(dir.path(), &patch_path_str, "working-file", Some("demo.txt"), None)
            .await
            .unwrap();
        assert!(exported.byte_size > 0);
        assert!(patch_path.exists());

        git.discard_paths(dir.path(), &["demo.txt".to_string()], &[])
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("demo.txt")).unwrap(),
            "one\ntwo\n"
        );

        let preview = git
            .preview_apply_patch(dir.path(), &patch_path_str)
            .await
            .unwrap();
        assert!(preview.can_apply_cleanly);
        assert!(!preview.is_mailbox_patch);
        assert_eq!(preview.files.len(), 1);
        assert_eq!(preview.files[0].path, "demo.txt");

        let applied = git
            .apply_patch(dir.path(), &patch_path_str, false, false)
            .await
            .unwrap();
        assert!(applied.applied);
        assert!(!applied.has_conflicts);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("demo.txt")).unwrap(),
            "one\ntwo-edited\n"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn commit_captures_hook_stdout_stderr_and_allows_no_verify() {
        use std::os::unix::fs::PermissionsExt;

        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        let hook_path = dir.path().join(".git/hooks/pre-commit");
        std::fs::write(
            &hook_path,
            "#!/bin/sh\necho \"lint error on line 42\"\necho \"pre-commit hook aborted\" >&2\nexit 1\n",
        )
        .unwrap();
        std::fs::set_permissions(&hook_path, std::fs::Permissions::from_mode(0o755)).unwrap();

        std::fs::write(dir.path().join("hello.txt"), "hello\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();

        let err = git
            .commit_with_options(dir.path(), "feat: blocked by hook", false)
            .await
            .unwrap_err();
        assert!(err.starts_with(commit_ops::COMMIT_ERR_PREFIX));
        assert!(err.contains("lint error on line 42"));
        assert!(err.contains("canBypassWithNoVerify\":true"));

        let res = git
            .commit_with_options(dir.path(), "feat: bypass hook", true)
            .await
            .unwrap();
        assert!(!res.hash.is_empty());
    }

    #[tokio::test]
    async fn status_and_summary_classify_missing_and_not_git_repos() {
        let missing_holder = tempfile::tempdir().unwrap();
        let missing_path = missing_holder.path().join("moved-or-deleted");
        let plain_dir = tempfile::tempdir().unwrap();

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::ZhCn)));

        let summaries = git
            .status_summaries(&[
                missing_path.to_string_lossy().into_owned(),
                plain_dir.path().to_string_lossy().into_owned(),
            ])
            .await;
        assert_eq!(summaries.len(), 2);
        assert_eq!(summaries[0].error_kind, Some(RepoErrorKind::Missing));
        assert!(summaries[0].error.is_some());
        assert_eq!(summaries[1].error_kind, Some(RepoErrorKind::NotGit));
        assert!(summaries[1].error.is_some());

        let missing_err = git.status(&missing_path).await.unwrap_err();
        assert!(missing_err.starts_with("[[MONOGIT_REPO_ERR:missing]]"));

        let not_git_err = git.status(plain_dir.path()).await.unwrap_err();
        assert!(not_git_err.starts_with("[[MONOGIT_REPO_ERR:not-git]]"));

        let log_not_git_err = git.log_page(plain_dir.path(), 0, 20, false).await.unwrap_err();
        assert!(log_not_git_err.starts_with("[[MONOGIT_REPO_ERR:not-git]]"));

        // Broken .git file pointing to nonexistent gitdir still classifies as NotGit
        std::fs::write(
            plain_dir.path().join(".git"),
            "gitdir: /nonexistent/path/to/gitdir\n",
        )
        .unwrap();
        let broken_summary = git
            .status_summaries(&[plain_dir.path().to_string_lossy().into_owned()])
            .await;
        assert_eq!(broken_summary[0].error_kind, Some(RepoErrorKind::NotGit));
        let broken_status_err = git.status(plain_dir.path()).await.unwrap_err();
        assert!(broken_status_err.starts_with("[[MONOGIT_REPO_ERR:not-git]]"));
    }

    #[test]
    fn suggest_existing_ancestor_dir_walks_up_to_nearest_existing_parent() {
        let base = tempfile::tempdir().unwrap();
        let nested_missing = base.path().join("deleted-parent").join("missing-repo");
        let suggested =
            suggest_existing_ancestor_dir(&nested_missing.to_string_lossy()).unwrap();
        assert_eq!(Path::new(&suggested), base.path());

        assert_eq!(suggest_existing_ancestor_dir("   "), None);
        assert_eq!(suggest_existing_ancestor_dir("/definitely-not-here-xyz"), None);
    }

    #[tokio::test]
    async fn log_page_handles_empty_orphan_detached_and_normal_repos() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let empty_dir = init_temp_repo();

        let p_empty_all = git.log_page(empty_dir.path(), 0, 20, false).await.unwrap();
        assert!(p_empty_all.commits.is_empty());
        assert!(!p_empty_all.has_more);

        let p_empty_cur = git.log_page(empty_dir.path(), 0, 20, true).await.unwrap();
        assert!(p_empty_cur.commits.is_empty());

        std::fs::write(empty_dir.path().join("a.txt"), "one\n").unwrap();
        git.stage_paths(empty_dir.path(), &[]).await.unwrap();
        let c1 = git.commit(empty_dir.path(), "first").await.unwrap();

        let p_normal = git.log_page(empty_dir.path(), 0, 20, false).await.unwrap();
        assert_eq!(p_normal.commits.len(), 1);
        assert_eq!(p_normal.commits[0].subject, "first");

        // Detached HEAD with a commit not on any named branch still appears in `--all` log
        fixture_git(empty_dir.path(), &["checkout", "--detach", &c1.hash]);
        std::fs::write(empty_dir.path().join("b.txt"), "two\n").unwrap();
        git.stage_paths(empty_dir.path(), &[]).await.unwrap();
        let c2 = git.commit(empty_dir.path(), "detached commit").await.unwrap();

        let p_detached = git.log_page(empty_dir.path(), 0, 20, false).await.unwrap();
        assert!(p_detached
            .commits
            .iter()
            .any(|c| c.short_hash == c2.hash || c.hash.starts_with(&c2.hash)));
        assert!(p_detached
            .commits
            .iter()
            .any(|c| c.short_hash == c1.hash || c.hash.starts_with(&c1.hash)));

        // Orphan branch with unborn HEAD still falls back to `--all` cleanly
        fixture_git(empty_dir.path(), &["checkout", "--orphan", "unborn"]);
        let p_orphan_all = git.log_page(empty_dir.path(), 0, 20, false).await.unwrap();
        assert_eq!(p_orphan_all.commits.len(), 1);
        let p_orphan_cur = git.log_page(empty_dir.path(), 0, 20, true).await.unwrap();
        assert!(p_orphan_cur.commits.is_empty());
    }

    #[tokio::test]
    async fn fetch_unattended_if_changed_detects_new_remote_commits_once() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let base = tempfile::tempdir().unwrap();
        let remote = base.path().join("remote.git");
        let clone_a = base.path().join("clone-a");
        let clone_b = base.path().join("clone-b");

        fixture_git(base.path(), &["init", "--bare", remote.to_str().unwrap()]);
        fixture_git(
            base.path(),
            &["clone", remote.to_str().unwrap(), clone_a.to_str().unwrap()],
        );
        fixture_git(&clone_a, &["config", "user.name", "Tester"]);
        fixture_git(&clone_a, &["config", "user.email", "tester@example.com"]);
        std::fs::write(clone_a.join("file.txt"), "v1\n").unwrap();
        fixture_git(&clone_a, &["add", "."]);
        fixture_git(&clone_a, &["commit", "-m", "init"]);
        fixture_git(&clone_a, &["push", "-u", "origin", "HEAD"]);

        fixture_git(
            base.path(),
            &["clone", remote.to_str().unwrap(), clone_b.to_str().unwrap()],
        );
        fixture_git(&clone_b, &["config", "user.name", "Tester"]);
        fixture_git(&clone_b, &["config", "user.email", "tester@example.com"]);

        // Initially up to date
        assert!(!git.fetch_unattended_if_changed(&clone_b).await);

        // Push a new commit from clone_a -> clone_b detects change once, then clean
        std::fs::write(clone_a.join("file.txt"), "v2\n").unwrap();
        fixture_git(&clone_a, &["add", "."]);
        fixture_git(&clone_a, &["commit", "-m", "update"]);
        fixture_git(&clone_a, &["push"]);

        assert!(git.fetch_unattended_if_changed(&clone_b).await);
        assert!(!git.fetch_unattended_if_changed(&clone_b).await);
    }

    #[tokio::test]
    async fn large_diff_is_truncated_via_bounded_stdout_for_working_tree_and_commit() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let file_path = dir.path().join("large.txt");

        std::fs::write(&file_path, "seed\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let first_commit = git.commit(dir.path(), "init").await.unwrap();
        assert!(!first_commit.hash.is_empty());

        // 构造约 1.3 MB 变更文本，触发 MAX_DIFF_BYTES (1 MB) 流式截断保护。
        let large_body = "0123456789abcdef0123456789abcdef\n".repeat(42_000);
        std::fs::write(&file_path, &large_body).unwrap();

        let working_diff = git
            .diff_file(dir.path(), "large.txt", false, false)
            .await
            .unwrap();
        assert!(working_diff.too_large);
        assert!(working_diff.hunks.is_empty());
        assert!(working_diff.byte_size > MAX_DIFF_BYTES);

        git.stage_paths(dir.path(), &[]).await.unwrap();
        let large_commit = git.commit(dir.path(), "large change").await.unwrap();

        let commit_diff = git
            .commit_diff_file(dir.path(), &large_commit.hash, "large.txt")
            .await
            .unwrap();
        assert!(commit_diff.too_large);
        assert!(commit_diff.hunks.is_empty());
        assert!(commit_diff.byte_size > MAX_DIFF_BYTES);
    }
}
