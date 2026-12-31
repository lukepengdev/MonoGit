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
pub mod platform;
pub mod rebase;
pub mod reflog;
pub mod remote;
pub mod stash;
pub mod stats;
pub mod status;
pub mod tag;
pub mod watcher;
pub mod worktree;

use std::env;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::time::timeout;

use crate::i18n::{pick, AppLocale, LocaleState};
use blob::BlobSource;
use branch::parse_rev_list_left_right_count;
use commit_ops::{
    clean_git_commit_msg_text, parse_head_commit_output, HeadCommitInfo, InProgressOperation,
};
pub use compare::{CompareMode, CompareSummary};
use diff::{parse_unified_diff_with_options, FileDiff, MAX_DIFF_BYTES};
use log::validate_commit_hash;
use rebase::read_rebase_progress_from_git_dir;
pub use remote::PreparedClone;
use status::{count_changed_paths, encode_repo_error, RepoErrorKind, RepoStatus};

pub(crate) const GIT_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
pub(crate) const GIT_IO_TIMEOUT: Duration = Duration::from_secs(30);
pub(super) const GIT_COMMIT_TIMEOUT: Duration = Duration::from_secs(120);
pub(super) const GIT_NETWORK_TIMEOUT: Duration = Duration::from_secs(60);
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

#[derive(Debug, Clone, PartialEq, Eq)]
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

    pub(super) async fn run_bounded_diff(
        &self,
        repo_path: &Path,
        no_optional_locks: bool,
        args: &[&str],
        file_path: &str,
        staged: bool,
        include_raw_patch: bool,
    ) -> Result<FileDiff, String> {
        let raw_bytes = match self
            .run_git_raw_bounded(
                Some(repo_path),
                no_optional_locks,
                args,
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
        let mut diff = parse_unified_diff_with_options(&text, file_path, staged, include_raw_patch);
        if include_raw_patch && matches!(text, std::borrow::Cow::Owned(_)) {
            // 含无效字节时仍可预览，但不提供可写入索引或工作区的补丁头。
            diff.file_header.clear();
            diff.byte_size = raw_bytes.len();
        }
        Ok(diff)
    }

    pub(super) async fn inspect_target_vs_head_preview(
        &self,
        repo_path: &Path,
        target_arg: &str,
        not_found_msg: &str,
        count_left_right: bool,
    ) -> Result<TargetVsHeadPreview, String> {
        let locale = self.locale.current();
        let head_args = ["log", "-1", "--format=%H%x1f%h", "HEAD"];
        let target_args = ["log", "-1", "--format=%H%x1f%h%x1f%s", target_arg];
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

        let target_raw = target_res.map_err(|_| not_found_msg.to_string())?;
        let target_line = String::from_utf8_lossy(&target_raw);
        let mut target_parts = target_line.trim().splitn(3, '\x1f');
        let target_hash = target_parts.next().unwrap_or("").trim().to_string();
        let target_short_hash = target_parts.next().unwrap_or("").trim().to_string();
        let target_subject = target_parts.next().unwrap_or("").trim().to_string();
        if target_hash.is_empty() {
            return Err(not_found_msg.to_string());
        }

        let status = status_res?;
        let dirty_count = count_changed_paths(&status);
        let is_detached = status.is_detached;
        let current_branch = status.branch;
        let has_remote_refs = remotes_res
            .map(|bytes| !String::from_utf8_lossy(&bytes).trim().is_empty())
            .unwrap_or(false);

        let is_same_as_head = target_hash == head_full_hash;
        let ancestor_args = ["merge-base", "--is-ancestor", target_hash.as_str(), "HEAD"];
        let range = format!("{target_hash}..HEAD");
        let lr_spec = format!("{target_hash}...HEAD");
        let lr_args = ["rev-list", "--left-right", "--count", lr_spec.as_str()];
        let total_args = ["rev-list", "--count", range.as_str()];
        let count_args: &[&str] = if count_left_right {
            &lr_args
        } else {
            &total_args
        };
        let (ancestor_res, count_res) = tokio::join!(
            self.run_git_raw_no_locks(Some(repo_path), &ancestor_args, GIT_PROBE_TIMEOUT),
            self.run_git_raw_no_locks(Some(repo_path), count_args, GIT_PROBE_TIMEOUT),
        );

        let is_target_ancestor = if count_left_right {
            is_same_as_head || ancestor_res.is_ok()
        } else {
            ancestor_res.is_ok()
        };

        let (target_ahead_count, head_ahead_count) = if count_left_right {
            if is_target_ancestor {
                (0, 0)
            } else {
                count_res
                    .ok()
                    .and_then(|bytes| {
                        parse_rev_list_left_right_count(&String::from_utf8_lossy(&bytes))
                    })
                    .unwrap_or((0, 0))
            }
        } else if is_same_as_head {
            (0, 0)
        } else {
            let count = count_res
                .ok()
                .and_then(|bytes| String::from_utf8_lossy(&bytes).trim().parse::<u32>().ok())
                .unwrap_or(0);
            (0, count)
        };

        let pushed_commits_count = if head_ahead_count > 0 && has_remote_refs {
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
            head_ahead_count.saturating_sub(unpushed)
        } else {
            0
        };

        Ok(TargetVsHeadPreview {
            target_hash,
            target_short_hash,
            target_subject,
            current_branch,
            current_head_short_hash,
            is_detached,
            is_same_as_head,
            is_target_ancestor,
            target_ahead_count,
            head_ahead_count,
            pushed_commits_count,
            dirty_count,
        })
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

    pub(super) async fn read_source_bytes_bounded(
        &self,
        repo_path: &Path,
        file_path: &str,
        source: &BlobSource,
        max_bytes: u64,
        no_optional_locks: bool,
        too_large_msg: &str,
    ) -> Result<Vec<u8>, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let target = self.resolve_safe_repo_subpath(repo_path, file_path)?;

        let Some(spec) = self.blob_spec(repo_path, source, file_path).await? else {
            let meta = std::fs::metadata(&target).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取文件信息失败: {err}"),
                AppLocale::En => format!("Failed to inspect file: {err}"),
            })?;
            if meta.len() > max_bytes {
                return Err(too_large_msg.to_string());
            }
            return std::fs::read(&target).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取文件内容失败: {err}"),
                AppLocale::En => format!("Failed to read file contents: {err}"),
            });
        };

        let size_raw = self
            .run_git_raw_inner(
                Some(repo_path),
                no_optional_locks,
                &["cat-file", "-s", &spec],
                None,
                GIT_IO_TIMEOUT,
            )
            .await?;
        let size = String::from_utf8_lossy(&size_raw)
            .trim()
            .parse::<u64>()
            .unwrap_or(u64::MAX);
        if size > max_bytes {
            return Err(too_large_msg.to_string());
        }
        self.run_git_raw_inner(
            Some(repo_path),
            no_optional_locks,
            &["cat-file", "blob", &spec],
            None,
            GIT_IO_TIMEOUT,
        )
        .await
    }

    pub(super) async fn read_head_file(&self, repo_path: &Path, name: &str) -> Option<String> {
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

    pub(super) async fn read_merge_msg_file(&self, repo_path: &Path) -> Option<String> {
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

    pub(super) async fn read_git_dir_path(&self, repo_path: &Path) -> Option<PathBuf> {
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

    pub(super) async fn read_in_progress_operation(
        &self,
        repo_path: &Path,
    ) -> Option<InProgressOperation> {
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

    pub(super) async fn is_commit_pushed(&self, repo_path: &Path, commit_ref: &str) -> bool {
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

    pub(super) async fn read_head_commit_info(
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

    pub(super) async fn ensure_ready_for_head_rewrite(&self, repo_path: &Path) -> Result<(), String> {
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

    pub(super) async fn ensure_ready_for_commit_transfer(
        &self,
        repo_path: &Path,
    ) -> Result<(), String> {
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

    pub(super) async fn read_commit_parent_count(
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
    pub(super) async fn branch_revision(
        &self,
        repo_path: &Path,
        name: &str,
    ) -> Result<String, String> {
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

    pub(super) async fn current_branch(&self, repo_path: &Path) -> Option<String> {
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

    pub(super) async fn resolve_head_label(&self, repo_root: &Path) -> (String, bool) {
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

    pub(super) fn classify_repo_git_error(
        &self,
        repo_path: &Path,
        err: String,
    ) -> (RepoErrorKind, String) {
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
    pub(super) async fn has_restore_blob(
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
    pub(super) fn check_file_restore_target(
        &self,
        repo_path: &Path,
        file_path: &str,
    ) -> Result<(), String> {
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

    pub(super) fn validate_repo_relative_path(&self, rel_path: &str) -> Result<(), String> {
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

    pub(super) async fn run_git(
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

    pub(crate) async fn run_git_raw_no_locks(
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
        let mut child = spawn_git_command(
            locale,
            args,
            &GitExecOptions {
                cwd,
                no_optional_locks,
                limit,
                ..Default::default()
            },
        )?;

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
            return Err(extract_git_failure_detail(
                &stderr_bytes,
                &stdout_bytes,
                pick(locale, "Git 命令执行失败", "Git command failed"),
            ));
        }

        Ok(BoundedGitStdout::Complete(stdout_bytes))
    }

    pub(super) async fn run_git_raw_inner(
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
            return Err(extract_git_failure_detail(
                &output.stderr,
                &output.stdout,
                pick(locale, "Git 命令执行失败", "Git command failed"),
            ));
        }

        Ok(output.stdout)
    }

    pub(crate) async fn run_git_output_inner(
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

    pub(super) async fn run_git_output_with_options(
        &self,
        args: &[&str],
        opts: GitExecOptions<'_>,
    ) -> Result<std::process::Output, String> {
        let locale = self.locale.current();
        let mut child = spawn_git_command(locale, args, &opts)?;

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
}

pub(super) struct TargetVsHeadPreview {
    pub(super) target_hash: String,
    pub(super) target_short_hash: String,
    pub(super) target_subject: String,
    pub(super) current_branch: String,
    pub(super) current_head_short_hash: String,
    pub(super) is_detached: bool,
    pub(super) is_same_as_head: bool,
    pub(super) is_target_ancestor: bool,
    pub(super) target_ahead_count: u32,
    pub(super) head_ahead_count: u32,
    pub(super) pushed_commits_count: u32,
    pub(super) dirty_count: u32,
}

pub(super) fn collect_conflict_paths_from_status(status: &RepoStatus) -> Vec<String> {
    status
        .unstaged
        .iter()
        .filter(|f| f.status == "U")
        .map(|f| f.path.clone())
        .collect()
}

pub(super) fn spawn_git_command(
    locale: AppLocale,
    args: &[&str],
    opts: &GitExecOptions<'_>,
) -> Result<tokio::process::Child, String> {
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
    cmd.spawn().map_err(|err| {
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
    })
}

pub(super) fn extract_git_failure_detail(stderr: &[u8], stdout: &[u8], fallback: &str) -> String {
    let stderr_text = String::from_utf8_lossy(stderr).trim().to_string();
    if !stderr_text.is_empty() {
        return stderr_text;
    }
    let stdout_text = String::from_utf8_lossy(stdout).trim().to_string();
    if !stdout_text.is_empty() {
        return stdout_text;
    }
    fallback.to_string()
}

#[derive(Default)]
pub(super) struct GitExecOptions<'a> {
    pub(super) cwd: Option<&'a Path>,
    pub(super) no_optional_locks: bool,
    pub(super) bypass_credential_helper: bool,
    pub(super) extra_env: &'a [(String, String)],
    pub(super) stdin_bytes: Option<&'a [u8]>,
    pub(super) limit: Duration,
}

pub(super) enum BoundedGitStdout {
    Complete(Vec<u8>),
    ExceededLimit(usize),
}

pub(super) fn is_unborn_or_missing_head_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("does not have any commits yet")
        || lower.contains("bad default revision")
        || lower.contains("unknown revision")
        || lower.contains("ambiguous argument 'head'")
        || lower.contains("bad revision 'head'")
}

pub(super) fn summarize_sync_output(output: &str, fallback: impl FnOnce() -> String) -> String {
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
pub(super) mod tests {
    use super::*;
    use std::process::Command as StdCommand;
    use tempfile::tempdir;

    pub(super) fn init_temp_repo() -> tempfile::TempDir {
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

    pub(super) fn fixture_git(repo: &Path, args: &[&str]) -> String {
        let out = StdCommand::new("git").args(args).current_dir(repo).output().unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    pub(super) fn add_bare_remote(repo: &Path, name: &str) -> tempfile::TempDir {
        let bare = tempdir().unwrap();
        fixture_git(bare.path(), &["init", "--bare"]);
        fixture_git(repo, &["remote", "add", name, bare.path().to_str().unwrap()]);
        bare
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
}
