use std::path::Path;

use serde::Serialize;

use crate::git::branch::SyncResult;
use crate::git::log::validate_commit_hash;
use crate::git::rebase::RebaseProgress;
use crate::git::{
    collect_conflict_paths_from_status, summarize_sync_output, CommitResult, GitService,
    GIT_COMMIT_TIMEOUT, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT,
};
use crate::i18n::{pick, AppLocale};

pub const COMMIT_ERR_PREFIX: &str = "[[MONOGIT_COMMIT_ERR:";
pub const COMMIT_ERR_SUFFIX: &str = "]]";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitErrorPayload {
    pub exit_code: Option<i32>,
    pub summary: String,
    pub stdout: String,
    pub stderr: String,
    pub is_hook_error: bool,
    pub can_bypass_with_no_verify: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InProgressOperation {
    /// 进行中的操作类型：`"merge"` | `"cherry-pick"` | `"revert"` | `"rebase"`
    pub kind: String,
    /// 对应 `MERGE_HEAD` / `CHERRY_PICK_HEAD` / `REVERT_HEAD` / `REBASE_HEAD` 的提交哈希
    pub head: String,
    /// 预设提交说明（通常来自 `.git/MERGE_MSG` 或变基当前提交说明）
    pub message: Option<String>,
    /// 变基进度元数据（仅 `kind == "rebase"` 时存在）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rebase_progress: Option<RebaseProgress>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadCommitInfo {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub body: String,
    pub parent_count: u32,
    pub is_merge: bool,
    pub is_pushed: bool,
    pub timestamp: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoCommitResult {
    pub undone_hash: String,
    pub undone_short_hash: String,
    pub message: String,
    pub was_root_commit: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResetMode {
    Soft,
    Mixed,
    Hard,
}

impl ResetMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "soft" => Some(Self::Soft),
            "mixed" => Some(Self::Mixed),
            "hard" => Some(Self::Hard),
            _ => None,
        }
    }

    pub fn as_flag(self) -> &'static str {
        match self {
            Self::Soft => "--soft",
            Self::Mixed => "--mixed",
            Self::Hard => "--hard",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetPreview {
    pub target_hash: String,
    pub target_short_hash: String,
    pub target_subject: String,
    pub current_branch: String,
    pub current_head_short_hash: String,
    pub is_same_as_head: bool,
    pub is_target_ancestor: bool,
    pub commits_to_rewind: u32,
    pub pushed_commits_count: u32,
    pub dirty_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitOpResult {
    pub action: String,
    pub summary: String,
    pub has_conflicts: bool,
    pub conflicted_files: Vec<String>,
    pub pending_commit: bool,
}

/// 拼接提交标题与正文为完整提交说明。
pub fn compose_commit_message(subject: &str, body: &str) -> String {
    let s = subject.trim();
    let b = body.trim();
    match (s.is_empty(), b.is_empty()) {
        (false, false) => format!("{s}\n\n{b}"),
        (false, true) => s.to_string(),
        (true, false) => b.to_string(),
        (true, true) => String::new(),
    }
}

/// 解析 `git log -1 --format=%H%x1f%h%x1f%P%x1f%ct%x1f%s%x1f%b HEAD` 输出。
pub fn parse_head_commit_output(raw: &str, is_pushed: bool) -> Option<HeadCommitInfo> {
    let trimmed = raw.trim_start_matches(['\r', '\n']);
    if trimmed.trim().is_empty() {
        return None;
    }

    let fields: Vec<&str> = trimmed.split('\x1f').collect();
    if fields.len() < 6 {
        return None;
    }

    let hash = fields[0].trim().to_string();
    if hash.is_empty() {
        return None;
    }
    let short_hash = fields[1].trim().to_string();
    let parent_count = fields[2]
        .split_whitespace()
        .filter(|p| !p.is_empty())
        .count() as u32;
    let timestamp = fields[3]
        .trim()
        .parse::<i64>()
        .ok()
        .filter(|value| *value > 0);
    let subject = fields[4].trim().to_string();
    let body = fields[5..].join("\x1f").trim().to_string();

    Some(HeadCommitInfo {
        hash,
        short_hash,
        subject,
        body,
        parent_count,
        is_merge: parent_count > 1,
        is_pushed,
        timestamp,
    })
}

/// 剥离终端 ANSI 颜色与光标控制转义码，确保 Hook 输出在等宽日志框中干净可读。
pub fn strip_ansi_codes(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if matches!(chars.peek(), Some('[')) {
                chars.next();
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

/// 将提交失败输出格式化为前端可解析的结构化错误（Hook 失败或多行诊断输出带完整 stdout/stderr）。
pub fn format_commit_failure(
    exit_code: Option<i32>,
    raw_stdout: &str,
    raw_stderr: &str,
    was_no_verify: bool,
    locale: AppLocale,
) -> String {
    let stdout = strip_ansi_codes(raw_stdout).trim().to_string();
    let stderr = strip_ansi_codes(raw_stderr).trim().to_string();

    if stdout.is_empty() && stderr.is_empty() {
        return pick(locale, "Git 提交失败", "Git commit failed").to_string();
    }

    let combined = match (stdout.is_empty(), stderr.is_empty()) {
        (false, false) => format!("{stderr}\n{stdout}"),
        (true, false) => stderr.clone(),
        (false, true) => stdout.clone(),
        (true, true) => String::new(),
    };
    let lower = combined.to_ascii_lowercase();

    let is_hook_error = lower.contains("hook")
        || lower.contains("husky")
        || lower.contains("lefthook")
        || lower.contains("pre-commit")
        || lower.contains("commit-msg")
        || lower.contains("prepare-commit-msg")
        || lower.contains("lint-staged");

    let line_count = combined.lines().count();
    let is_detailed = is_hook_error || (!stdout.is_empty() && !stderr.is_empty()) || line_count >= 3;

    if !is_detailed {
        return combined;
    }

    let summary_line = stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_else(|| pick(locale, "Git 提交失败", "Git commit failed"));
    let summary = if summary_line.chars().count() > 180 {
        let head: String = summary_line.chars().take(177).collect();
        format!("{head}...")
    } else {
        summary_line.to_string()
    };

    let payload = CommitErrorPayload {
        exit_code,
        summary: summary.clone(),
        stdout,
        stderr,
        is_hook_error,
        can_bypass_with_no_verify: !was_no_verify && is_hook_error,
    };

    match serde_json::to_string(&payload) {
        Ok(json) => format!("{COMMIT_ERR_PREFIX}{json}{COMMIT_ERR_SUFFIX}"),
        Err(_) => summary,
    }
}

/// 从 `.git/MERGE_MSG` 原文剥离 `#` 注释行并保留有效提交说明。
pub fn clean_git_commit_msg_text(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .lines()
        .filter(|line| !line.trim_start().starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

impl GitService {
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
        let info = self
            .inspect_target_vs_head_preview(
                repo_path,
                &target_arg,
                pick(locale, "未找到指定的目标提交", "Target commit not found"),
                false,
            )
            .await?;

        Ok(ResetPreview {
            target_hash: info.target_hash,
            target_short_hash: info.target_short_hash,
            target_subject: info.target_subject,
            current_branch: info.current_branch,
            current_head_short_hash: info.current_head_short_hash,
            is_same_as_head: info.is_same_as_head,
            is_target_ancestor: info.is_target_ancestor,
            commits_to_rewind: info.head_ahead_count,
            pushed_commits_count: info.pushed_commits_count,
            dirty_count: info.dirty_count,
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

    async fn prepare_commit_transfer<'a>(
        &self,
        repo_path: &Path,
        hash: &'a str,
    ) -> Result<&'a str, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = hash.trim();
        if !validate_commit_hash(trimmed) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }
        self.ensure_ready_for_commit_transfer(repo_path).await?;
        Ok(trimmed)
    }

    async fn resolve_mainline_arg(
        &self,
        repo_path: &Path,
        hash: &str,
        mainline: Option<u32>,
        missing_mainline_msg: &str,
    ) -> Result<Option<String>, String> {
        let locale = self.locale.current();
        let parent_count = self.read_commit_parent_count(repo_path, hash).await?;
        if parent_count <= 1 {
            return Ok(None);
        }
        let m = mainline.ok_or_else(|| missing_mainline_msg.to_string())?;
        if m == 0 || m > parent_count {
            return Err(pick(
                locale,
                "非法的父分支主线编号",
                "Invalid parent mainline number",
            )
            .to_string());
        }
        Ok(Some(m.to_string()))
    }

    async fn resolve_transfer_conflict_or_abort(
        &self,
        repo_path: &Path,
        action: &str,
        conflict_summary: impl FnOnce(usize) -> String,
    ) -> Option<CommitOpResult> {
        let (in_progress, conflicted_files) = match self.status(repo_path).await {
            Ok(st) => (
                st.in_progress_op.is_some(),
                collect_conflict_paths_from_status(&st),
            ),
            Err(_) => (false, Vec::new()),
        };

        if !conflicted_files.is_empty() {
            let summary = conflict_summary(conflicted_files.len());
            return Some(CommitOpResult {
                action: action.to_string(),
                summary,
                has_conflicts: true,
                conflicted_files,
                pending_commit: true,
            });
        }

        if in_progress {
            let _ = match action {
                "revert" => self.revert_abort(repo_path).await,
                _ => self.cherry_pick_abort(repo_path).await,
            };
        }
        None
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
        let trimmed = self.prepare_commit_transfer(repo_path, hash).await?;
        let mainline_str = self
            .resolve_mainline_arg(
                repo_path,
                trimmed,
                mainline,
                pick(
                    locale,
                    "还原合并提交时必须指定要保留的父分支主线",
                    "Must choose a parent mainline when reverting a merge commit",
                ),
            )
            .await?;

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
                if let Some(res) = self
                    .resolve_transfer_conflict_or_abort(repo_path, "revert", |count| match locale {
                        AppLocale::ZhCn => {
                            format!("还原 {short} 产生 {count} 处冲突，请在变更视图解决后提交或中止还原")
                        }
                        AppLocale::En => {
                            format!("Reverting {short} produced {count} conflict(s). Resolve and commit, or abort the revert.")
                        }
                    })
                    .await
                {
                    return Ok(res);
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
        let trimmed = self.prepare_commit_transfer(repo_path, hash).await?;
        let mainline_str = self
            .resolve_mainline_arg(
                repo_path,
                trimmed,
                mainline,
                pick(
                    locale,
                    "拣选合并提交时必须指定父分支主线",
                    "Must choose a parent mainline when cherry-picking a merge commit",
                ),
            )
            .await?;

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
                if let Some(res) = self
                    .resolve_transfer_conflict_or_abort(
                        repo_path,
                        "cherry-pick",
                        |count| match locale {
                            AppLocale::ZhCn => {
                                format!("拣选 {short} 产生 {count} 处冲突，请在变更视图解决后提交或中止拣选")
                            }
                            AppLocale::En => {
                                format!("Cherry-picking {short} produced {count} conflict(s). Resolve and commit, or abort.")
                            }
                        },
                    )
                    .await
                {
                    return Ok(res);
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
}

#[cfg(test)]
mod tests {
    use std::process::Command as StdCommand;
    use std::sync::Arc;

    use tempfile::tempdir;

    use super::*;
    use crate::git::branch::{ConflictResolution, MergeStrategy};
    use crate::git::tests::init_temp_repo;
    use crate::i18n::LocaleState;

    #[test]
    fn parses_reset_mode_variants() {
        assert_eq!(ResetMode::parse("soft"), Some(ResetMode::Soft));
        assert_eq!(ResetMode::parse(" mixed "), Some(ResetMode::Mixed));
        assert_eq!(ResetMode::parse("hard"), Some(ResetMode::Hard));
        assert_eq!(ResetMode::parse("unknown"), None);
        assert_eq!(ResetMode::Soft.as_flag(), "--soft");
        assert_eq!(ResetMode::Mixed.as_flag(), "--mixed");
        assert_eq!(ResetMode::Hard.as_flag(), "--hard");
    }

    #[test]
    fn composes_and_parses_head_commit_output() {
        assert_eq!(compose_commit_message("feat: a", ""), "feat: a");
        assert_eq!(
            compose_commit_message("feat: a", "line 1\nline 2\n"),
            "feat: a\n\nline 1\nline 2"
        );

        let raw = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1faaaaaaa\x1fbbbbbbb ccccccc\x1f1766448000\x1fMerge branch 'feat'\x1fBody line 1\nBody line 2\n";
        let info = parse_head_commit_output(raw, true).expect("parse head commit");
        assert_eq!(info.hash, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        assert_eq!(info.short_hash, "aaaaaaa");
        assert_eq!(info.parent_count, 2);
        assert!(info.is_merge);
        assert!(info.is_pushed);
        assert_eq!(info.timestamp, Some(1_766_448_000));
        assert_eq!(info.subject, "Merge branch 'feat'");
        assert_eq!(info.body, "Body line 1\nBody line 2");

        let root_raw = "1111111111111111111111111111111111111111\x1f1111111\x1f\x1f\x1finit\x1f";
        let root_info = parse_head_commit_output(root_raw, false).expect("parse root commit");
        assert_eq!(root_info.parent_count, 0);
        assert!(!root_info.is_merge);
        assert!(!root_info.is_pushed);
        assert_eq!(root_info.timestamp, None);
        assert_eq!(root_info.body, "");

        let bad_ts_raw = "1111111111111111111111111111111111111111\x1f1111111\x1f\x1fnot-a-ts\x1finit\x1f";
        let bad_ts_info = parse_head_commit_output(bad_ts_raw, false).expect("parse invalid ts");
        assert_eq!(bad_ts_info.timestamp, None);
    }

    #[test]
    fn cleans_git_msg_comments() {
        let raw = "Revert \"init\"\n\nThis reverts commit 1234.\n# Conflicts:\n#\tsrc/a.rs\n";
        assert_eq!(
            clean_git_commit_msg_text(raw).as_deref(),
            Some("Revert \"init\"\n\nThis reverts commit 1234.")
        );
        assert_eq!(clean_git_commit_msg_text("# only comments\n"), None);
    }

    #[test]
    fn strips_ansi_and_encodes_hook_failures() {
        let stripped = strip_ansi_codes("\x1b[31merror\x1b[0m: lint failed");
        assert_eq!(stripped, "error: lint failed");

        let encoded = format_commit_failure(
            Some(1),
            "\x1b[31mESLint error on line 12\x1b[0m\n",
            "husky - pre-commit script failed (code 1)",
            false,
            AppLocale::ZhCn,
        );
        assert!(encoded.starts_with(COMMIT_ERR_PREFIX));
        assert!(encoded.ends_with(COMMIT_ERR_SUFFIX));
        let json_str = encoded
            .strip_prefix(COMMIT_ERR_PREFIX)
            .and_then(|s| s.strip_suffix(COMMIT_ERR_SUFFIX))
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(json_str).unwrap();
        assert_eq!(parsed["exitCode"], 1);
        assert_eq!(parsed["isHookError"], true);
        assert_eq!(parsed["canBypassWithNoVerify"], true);
        assert_eq!(parsed["stdout"], "ESLint error on line 12");

        let simple = format_commit_failure(
            Some(1),
            "",
            "nothing to commit, working tree clean",
            false,
            AppLocale::En,
        );
        assert!(!simple.starts_with(COMMIT_ERR_PREFIX));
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
        assert!(err.starts_with(COMMIT_ERR_PREFIX));
        assert!(err.contains("lint error on line 42"));
        assert!(err.contains("canBypassWithNoVerify\":true"));

        let res = git
            .commit_with_options(dir.path(), "feat: bypass hook", true)
            .await
            .unwrap();
        assert!(!res.hash.is_empty());
    }
}
