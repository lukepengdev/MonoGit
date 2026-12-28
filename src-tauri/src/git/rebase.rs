use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::git::branch::validate_git_ref;
use crate::git::commit_ops::{clean_git_commit_msg_text, compose_commit_message, CommitOpResult};
use crate::git::log::validate_commit_hash;
use crate::git::status::{count_changed_paths, RepoStatus};
use crate::git::{
    collect_conflict_paths_from_status, extract_git_failure_detail, summarize_sync_output,
    GitExecOptions, GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT,
};
use crate::i18n::{pick, AppLocale};

pub const INTERACTIVE_REBASE_TEMP_DIR: &str = "monogit-irebase";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RebaseProgress {
    pub current_step: u32,
    pub total_steps: u32,
    pub onto: String,
    pub branch_name: Option<String>,
    pub current_commit: Option<String>,
    pub current_subject: Option<String>,
    pub is_interactive: bool,
    pub current_action: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InteractiveRebaseAction {
    Pick,
    Reword,
    Squash,
    Fixup,
    Drop,
}

impl InteractiveRebaseAction {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "pick" => Some(Self::Pick),
            "reword" => Some(Self::Reword),
            "squash" => Some(Self::Squash),
            "fixup" => Some(Self::Fixup),
            "drop" => Some(Self::Drop),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pick => "pick",
            Self::Reword => "reword",
            Self::Squash => "squash",
            Self::Fixup => "fixup",
            Self::Drop => "drop",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveRebaseCommitItem {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub body: String,
    pub author_name: String,
    pub authored_at: i64,
    pub parent_count: u32,
    pub is_pushed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveRebasePreview {
    pub base_hash: Option<String>,
    pub base_short_hash: Option<String>,
    pub is_root: bool,
    pub current_branch: String,
    pub current_head_short_hash: String,
    pub is_detached: bool,
    pub is_protected_branch: bool,
    pub dirty_count: u32,
    pub has_merge_commits: bool,
    pub merge_commit_count: u32,
    pub commits: Vec<InteractiveRebaseCommitItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractiveRebasePlanEntry {
    pub hash: String,
    pub action: String,
    pub custom_message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InteractiveRebaseArtifacts {
    pub todo_content: String,
    pub message_files: Vec<(PathBuf, String)>,
    pub actions_tsv: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RebasePreview {
    pub onto_ref: String,
    pub onto_hash: String,
    pub onto_short_hash: String,
    pub onto_subject: String,
    pub current_branch: String,
    pub current_head_short_hash: String,
    pub is_detached: bool,
    pub is_same_as_head: bool,
    pub is_already_ancestor: bool,
    pub commits_to_replay: u32,
    pub pushed_commits_count: u32,
    pub onto_ahead_count: u32,
    pub dirty_count: u32,
    pub is_protected_branch: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PullStrategy {
    Merge,
    Rebase,
    FfOnly,
}

impl PullStrategy {
    pub fn parse(raw: Option<&str>) -> Option<Self> {
        match raw.map(str::trim).unwrap_or("") {
            "" | "merge" => Some(Self::Merge),
            "rebase" => Some(Self::Rebase),
            "ff-only" => Some(Self::FfOnly),
            _ => None,
        }
    }

    pub fn as_git_args(self, autostash: bool) -> Vec<&'static str> {
        let mut args = match self {
            Self::Merge => vec!["pull", "--no-rebase"],
            Self::Rebase => vec!["pull", "--rebase"],
            Self::FfOnly => vec!["pull", "--ff-only"],
        };
        if autostash {
            args.push("--autostash");
        }
        args
    }
}

/// 判断分支名是否为受保护的默认主分支（禁止执行 `--force-with-lease` 强推）。
pub fn is_protected_branch_name(name: &str) -> bool {
    let trimmed = name.trim();
    let short = trimmed.strip_prefix("refs/heads/").unwrap_or(trimmed);
    matches!(short, "main" | "master")
}

fn read_trimmed_file(path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn read_u32_file(path: &Path) -> Option<u32> {
    read_trimmed_file(path)?.parse::<u32>().ok()
}

fn parse_rebase_head_name(raw: Option<String>) -> Option<String> {
    let val = raw?;
    if val == "detached HEAD" {
        return None;
    }
    let short = val.strip_prefix("refs/heads/").unwrap_or(&val).trim();
    if short.is_empty() {
        None
    } else {
        Some(short.to_string())
    }
}

fn extract_subject_from_message(cleaned: Option<&str>) -> Option<String> {
    cleaned?
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(ToString::to_string)
}

/// 按 POSIX 单引号安全转义路径或参数字符串，防止空格与引号在 `/bin/sh` 中截断。
pub fn posix_single_quote(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('\'');
    for ch in raw.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

fn normalize_rebase_done_action(token: &str) -> Option<&'static str> {
    match token.trim() {
        "pick" | "p" => Some("pick"),
        "reword" | "r" => Some("reword"),
        "edit" | "e" => Some("edit"),
        "squash" | "s" => Some("squash"),
        "fixup" | "f" => Some("fixup"),
        "drop" | "d" => Some("drop"),
        "exec" | "x" => Some("exec"),
        _ => None,
    }
}

fn read_planned_action_for_sha(git_dir: &Path, sha: &str) -> Option<String> {
    let tsv = std::fs::read_to_string(
        git_dir
            .join(INTERACTIVE_REBASE_TEMP_DIR)
            .join("actions.tsv"),
    )
    .ok()?;
    let trimmed_sha = sha.trim();
    if trimmed_sha.is_empty() {
        return None;
    }
    for line in tsv.lines() {
        let Some((hash, action)) = line.split_once('\t') else {
            continue;
        };
        if hash == trimmed_sha || hash.starts_with(trimmed_sha) || trimmed_sha.starts_with(hash) {
            return Some(action.trim().to_string());
        }
    }
    None
}

fn parse_last_rebase_done_action(git_dir: &Path, done_path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(done_path).ok()?;
    for line in raw.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(cmd) = parts.next() else {
            continue;
        };
        let Some(action) = normalize_rebase_done_action(cmd) else {
            continue;
        };
        if action == "exec" {
            continue;
        }
        if let Some(sha) = parts.next() {
            if let Some(planned) = read_planned_action_for_sha(git_dir, sha) {
                return Some(planned);
            }
        }
        return Some(action.to_string());
    }
    None
}

/// 解析 `git log --format=%H%x1f%h%x1f%P%x1f%an%x1f%at%x1f%s%x1f%b%x1e` 输出为交互式变基待编排提交列表。
pub fn parse_interactive_commits_output(
    raw: &str,
    unpushed_hashes: &HashSet<String>,
    has_remote_refs: bool,
) -> Vec<InteractiveRebaseCommitItem> {
    let mut commits = Vec::new();

    for raw_record in raw.split('\x1e') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.trim().is_empty() {
            continue;
        }
        let fields: Vec<&str> = record.split('\x1f').collect();
        if fields.len() < 7 {
            continue;
        }

        let hash = fields[0].trim().to_string();
        if hash.is_empty() {
            continue;
        }
        let short_hash = fields[1].trim().to_string();
        let parent_count = fields[2]
            .split_whitespace()
            .filter(|p| !p.is_empty())
            .count() as u32;
        let author_name = fields[3].trim().to_string();
        let authored_at = fields[4].trim().parse::<i64>().unwrap_or(0);
        let subject = fields[5].trim().to_string();
        let body = fields[6..].join("\x1f").trim().to_string();
        let is_pushed = has_remote_refs && !unpushed_hashes.contains(&hash);

        commits.push(InteractiveRebaseCommitItem {
            hash,
            short_hash,
            subject,
            body,
            author_name,
            authored_at,
            parent_count,
            is_pushed,
        });
    }

    commits
}

/// 将前端「最新在前」的交互式变基编排计划转换为无交互弹窗阻塞的 Git `todo` 序列与 `.msg` 说明文件列表。
pub fn build_interactive_rebase_artifacts(
    plan_newest_first: &[InteractiveRebasePlanEntry],
    commit_messages_by_hash: &HashMap<String, String>,
    irebase_dir: &Path,
    locale: AppLocale,
) -> Result<InteractiveRebaseArtifacts, String> {
    if plan_newest_first.is_empty() {
        return Err(pick(
            locale,
            "变基提交清单不能为空",
            "Rebase commit plan cannot be empty",
        )
        .to_string());
    }

    struct ParsedEntry<'a> {
        hash: String,
        action: InteractiveRebaseAction,
        custom_message: Option<&'a str>,
    }

    let mut seen_hashes = HashSet::new();
    let mut oldest_first: Vec<ParsedEntry<'_>> = Vec::with_capacity(plan_newest_first.len());

    for item in plan_newest_first.iter().rev() {
        let hash = item.hash.trim().to_string();
        if !validate_commit_hash(&hash) {
            return Err(pick(locale, "变基计划包含无效的提交哈希", "Invalid commit hash in rebase plan").to_string());
        }
        if !seen_hashes.insert(hash.clone()) {
            return Err(pick(locale, "变基计划包含重复的提交哈希", "Duplicate commit hash in rebase plan").to_string());
        }
        let action = InteractiveRebaseAction::parse(&item.action).ok_or_else(|| {
            pick(locale, "不支持的交互式变基动作", "Unsupported interactive rebase action").to_string()
        })?;
        oldest_first.push(ParsedEntry {
            hash,
            action,
            custom_message: item.custom_message.as_deref(),
        });
    }

    let active_entries: Vec<&ParsedEntry<'_>> = oldest_first
        .iter()
        .filter(|entry| entry.action != InteractiveRebaseAction::Drop)
        .collect();

    if active_entries.is_empty() {
        return Err(pick(
            locale,
            "至少保留一条提交，不能全部丢弃",
            "Keep at least one commit; cannot drop every commit",
        )
        .to_string());
    }

    if matches!(
        active_entries[0].action,
        InteractiveRebaseAction::Squash | InteractiveRebaseAction::Fixup
    ) {
        return Err(pick(
            locale,
            "最早一条保留的提交不能设为「压缩」或「静默并入」",
            "The oldest kept commit cannot be set to Squash or Fixup",
        )
        .to_string());
    }

    struct Group<'a> {
        head: &'a ParsedEntry<'a>,
        followers: Vec<&'a ParsedEntry<'a>>,
    }

    let mut groups: Vec<Group<'_>> = Vec::new();
    for entry in active_entries {
        match entry.action {
            InteractiveRebaseAction::Pick | InteractiveRebaseAction::Reword => {
                groups.push(Group {
                    head: entry,
                    followers: Vec::new(),
                });
            }
            InteractiveRebaseAction::Squash | InteractiveRebaseAction::Fixup => {
                let Some(last_group) = groups.last_mut() else {
                    return Err(pick(
                        locale,
                        "压缩或静默并入必须挂在较早的保留提交之后",
                        "Squash or Fixup must follow an earlier kept commit",
                    )
                    .to_string());
                };
                last_group.followers.push(entry);
            }
            InteractiveRebaseAction::Drop => {}
        }
    }

    let mut todo_lines = Vec::new();
    let mut message_files = Vec::new();
    let mut action_rows = Vec::new();

    for entry in &oldest_first {
        action_rows.push(format!("{}\t{}", entry.hash, entry.action.as_str()));
    }

    for (group_idx, group) in groups.iter().enumerate() {
        todo_lines.push(format!("pick {}", group.head.hash));
        for follower in &group.followers {
            todo_lines.push(format!("fixup {}", follower.hash));
        }

        let has_reword = group.head.action == InteractiveRebaseAction::Reword;
        let has_squash = group
            .followers
            .iter()
            .any(|f| f.action == InteractiveRebaseAction::Squash);

        if has_reword || has_squash {
            let final_message = if let Some(custom) = group
                .head
                .custom_message
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                custom.to_string()
            } else {
                let mut parts = Vec::new();
                if let Some(head_msg) = commit_messages_by_hash
                    .get(&group.head.hash)
                    .map(|s| s.trim())
                    .filter(|s| !s.is_empty())
                {
                    parts.push(head_msg.to_string());
                }
                for follower in &group.followers {
                    if follower.action == InteractiveRebaseAction::Squash {
                        if let Some(sub_msg) = commit_messages_by_hash
                            .get(&follower.hash)
                            .map(|s| s.trim())
                            .filter(|s| !s.is_empty())
                        {
                            parts.push(sub_msg.to_string());
                        }
                    }
                }
                if parts.is_empty() {
                    return Err(pick(
                        locale,
                        "改写或压缩后的提交说明不能为空",
                        "Commit message after reword or squash cannot be empty",
                    )
                    .to_string());
                }
                parts.join("\n\n")
            };

            let msg_path = irebase_dir.join(format!("msg-{group_idx}.txt"));
            let quoted_msg_path = posix_single_quote(&msg_path.to_string_lossy());
            todo_lines.push(format!(
                "exec git commit --amend --no-verify --allow-empty -F {quoted_msg_path}"
            ));
            message_files.push((msg_path, format!("{final_message}\n")));
        }
    }

    let todo_content = format!("{}\n", todo_lines.join("\n"));
    let actions_tsv = action_rows.join("\n");

    Ok(InteractiveRebaseArtifacts {
        todo_content,
        message_files,
        actions_tsv,
    })
}

/// 清理 `<git_dir>/monogit-irebase` 临时编排目录（无报错静默回收）。
pub fn cleanup_interactive_rebase_dir(git_dir: &Path) {
    let dir = git_dir.join(INTERACTIVE_REBASE_TEMP_DIR);
    if dir.exists() {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// 构建多提交默认组合说明，供交互式变基与测试复用。
pub fn combine_commit_messages(messages: &[&str]) -> String {
    messages
        .iter()
        .map(|m| m.trim())
        .filter(|m| !m.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// 从真实 `.git` 目录（或 linked worktree 的 `git rev-parse --git-dir`）读取变基进度。
/// 同时兼容现代默认 `rebase-merge`（含交互式标记）与传统 `rebase-apply`（排除 `git am` 的 `applying` 状态）。
pub fn read_rebase_progress_from_git_dir(
    git_dir: &Path,
    rebase_head: Option<&str>,
) -> Option<(RebaseProgress, Option<String>)> {
    let normalized_rebase_head = rebase_head
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let rebase_merge = git_dir.join("rebase-merge");
    if rebase_merge.is_dir() {
        let current_step = read_u32_file(&rebase_merge.join("msgnum")).unwrap_or(1).max(1);
        let total_steps = read_u32_file(&rebase_merge.join("end"))
            .unwrap_or(current_step)
            .max(current_step);
        let onto = read_trimmed_file(&rebase_merge.join("onto")).unwrap_or_default();
        let branch_name = parse_rebase_head_name(read_trimmed_file(&rebase_merge.join("head-name")));
        let current_commit = normalized_rebase_head
            .or_else(|| read_trimmed_file(&rebase_merge.join("stopped-sha")));
        let cleaned_msg = std::fs::read_to_string(rebase_merge.join("message"))
            .ok()
            .and_then(|raw| clean_git_commit_msg_text(&raw));
        let current_subject = extract_subject_from_message(cleaned_msg.as_deref());
        let is_interactive = rebase_merge.join("interactive").exists()
            || git_dir.join(INTERACTIVE_REBASE_TEMP_DIR).is_dir();
        let current_action = if is_interactive {
            parse_last_rebase_done_action(git_dir, &rebase_merge.join("done"))
        } else {
            None
        };

        return Some((
            RebaseProgress {
                current_step,
                total_steps,
                onto,
                branch_name,
                current_commit,
                current_subject,
                is_interactive,
                current_action,
            },
            cleaned_msg,
        ));
    }

    let rebase_apply = git_dir.join("rebase-apply");
    if rebase_apply.is_dir()
        && (rebase_apply.join("rebasing").exists() || rebase_apply.join("head-name").exists())
    {
        let current_step = read_u32_file(&rebase_apply.join("next")).unwrap_or(1).max(1);
        let total_steps = read_u32_file(&rebase_apply.join("last"))
            .unwrap_or(current_step)
            .max(current_step);
        let onto = read_trimmed_file(&rebase_apply.join("onto")).unwrap_or_default();
        let branch_name = parse_rebase_head_name(read_trimmed_file(&rebase_apply.join("head-name")));
        let current_commit = normalized_rebase_head
            .or_else(|| read_trimmed_file(&rebase_apply.join("original-commit")));
        let cleaned_msg = std::fs::read_to_string(rebase_apply.join("msg-clean"))
            .or_else(|_| std::fs::read_to_string(rebase_apply.join("msg")))
            .ok()
            .and_then(|raw| clean_git_commit_msg_text(&raw));
        let current_subject = extract_subject_from_message(cleaned_msg.as_deref());

        return Some((
            RebaseProgress {
                current_step,
                total_steps,
                onto,
                branch_name,
                current_commit,
                current_subject,
                is_interactive: false,
                current_action: None,
            },
            cleaned_msg,
        ));
    }

    None
}

impl GitService {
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
                if let (_, Some(res)) = self
                    .inspect_rebase_error_status(repo_path, "interactive-rebase", false)
                    .await
                {
                    return Ok(res);
                }
                cleanup_interactive_rebase_dir(&git_dir);
                Err(extract_git_failure_detail(
                    &out.stderr,
                    &out.stdout,
                    pick(locale, "交互式变基执行失败", "Interactive rebase failed"),
                ))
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
        let info = self
            .inspect_target_vs_head_preview(
                repo_path,
                &onto_arg,
                pick(
                    locale,
                    "未找到指定的目标分支或提交",
                    "Target branch or commit not found",
                ),
                true,
            )
            .await?;
        let is_protected_branch = !info.is_detached && is_protected_branch_name(&info.current_branch);

        Ok(RebasePreview {
            onto_ref: trimmed.to_string(),
            onto_hash: info.target_hash,
            onto_short_hash: info.target_short_hash,
            onto_subject: info.target_subject,
            current_branch: info.current_branch,
            current_head_short_hash: info.current_head_short_hash,
            is_detached: info.is_detached,
            is_same_as_head: info.is_same_as_head,
            is_already_ancestor: info.is_target_ancestor,
            commits_to_replay: info.head_ahead_count,
            pushed_commits_count: info.pushed_commits_count,
            onto_ahead_count: info.target_ahead_count,
            dirty_count: info.dirty_count,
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
            return Err(extract_git_failure_detail(
                &output.stderr,
                &output.stdout,
                pick(locale, "Git 变基命令执行失败", "Git rebase command failed"),
            ));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    async fn inspect_rebase_error_status(
        &self,
        repo_path: &Path,
        action: &str,
        require_non_empty: bool,
    ) -> (bool, Option<CommitOpResult>) {
        let locale = self.locale.current();
        let Ok(st) = self.status(repo_path).await else {
            return (false, None);
        };
        let is_rebasing = st
            .in_progress_op
            .as_ref()
            .is_some_and(|op| op.kind == "rebase");
        if !is_rebasing {
            return (false, None);
        }
        let conflicted_files = collect_conflict_paths_from_status(&st);
        if require_non_empty && conflicted_files.is_empty() {
            return (true, None);
        }
        let summary = Self::format_rebase_conflict_summary(locale, &st, conflicted_files.len());
        (
            true,
            Some(CommitOpResult {
                action: action.to_string(),
                summary,
                has_conflicts: true,
                conflicted_files,
                pending_commit: true,
            }),
        )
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
                if let (_, Some(res)) = self
                    .inspect_rebase_error_status(repo_path, "rebase", false)
                    .await
                {
                    return Ok(res);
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

        let unresolved = collect_conflict_paths_from_status(&pre_status);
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
                let (still_rebasing, conflict_res) = self
                    .inspect_rebase_error_status(repo_path, "rebase-continue", true)
                    .await;
                if let Some(res) = conflict_res {
                    return Ok(res);
                }
                if still_rebasing {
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
                if let (_, Some(res)) = self
                    .inspect_rebase_error_status(repo_path, "rebase-skip", true)
                    .await
                {
                    return Ok(res);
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
}

#[cfg(test)]
mod tests {
    use std::process::Command as StdCommand;
    use std::sync::Arc;

    use super::*;
    use tempfile::tempdir;

    use crate::git::branch::MergeStrategy;
    use crate::git::tests::init_temp_repo;
    use crate::i18n::LocaleState;

    #[test]
    fn parses_pull_strategies_and_builds_git_args() {
        assert_eq!(PullStrategy::parse(None), Some(PullStrategy::Merge));
        assert_eq!(PullStrategy::parse(Some("")), Some(PullStrategy::Merge));
        assert_eq!(PullStrategy::parse(Some("merge")), Some(PullStrategy::Merge));
        assert_eq!(
            PullStrategy::parse(Some(" rebase ")),
            Some(PullStrategy::Rebase)
        );
        assert_eq!(
            PullStrategy::parse(Some("ff-only")),
            Some(PullStrategy::FfOnly)
        );
        assert_eq!(PullStrategy::parse(Some("squash")), None);

        assert_eq!(PullStrategy::Merge.as_git_args(false), vec!["pull", "--no-rebase"]);
        assert_eq!(
            PullStrategy::Merge.as_git_args(true),
            vec!["pull", "--no-rebase", "--autostash"]
        );
        assert_eq!(PullStrategy::Rebase.as_git_args(false), vec!["pull", "--rebase"]);
        assert_eq!(
            PullStrategy::Rebase.as_git_args(true),
            vec!["pull", "--rebase", "--autostash"]
        );
        assert_eq!(PullStrategy::FfOnly.as_git_args(false), vec!["pull", "--ff-only"]);
        assert_eq!(
            PullStrategy::FfOnly.as_git_args(true),
            vec!["pull", "--ff-only", "--autostash"]
        );
    }

    #[test]
    fn detects_protected_branch_names() {
        assert!(is_protected_branch_name("main"));
        assert!(is_protected_branch_name("master"));
        assert!(is_protected_branch_name("refs/heads/main"));
        assert!(is_protected_branch_name(" refs/heads/master "));
        assert!(!is_protected_branch_name("feat/main"));
        assert!(!is_protected_branch_name("main-v2"));
        assert!(!is_protected_branch_name("develop"));
    }

    #[test]
    fn reads_rebase_merge_progress_for_branch_and_detached_head() {
        let dir = tempdir().unwrap();
        let rm_dir = dir.path().join("rebase-merge");
        std::fs::create_dir(&rm_dir).unwrap();
        std::fs::write(rm_dir.join("msgnum"), "2\n").unwrap();
        std::fs::write(rm_dir.join("end"), "4\n").unwrap();
        std::fs::write(
            rm_dir.join("onto"),
            "1111111111111111111111111111111111111111\n",
        )
        .unwrap();
        std::fs::write(rm_dir.join("head-name"), "refs/heads/feat/rebase\n").unwrap();
        std::fs::write(
            rm_dir.join("stopped-sha"),
            "2222222222222222222222222222222222222222\n",
        )
        .unwrap();
        std::fs::write(
            rm_dir.join("message"),
            "feat: replay step two\n\nDetailed body\n# comment\n",
        )
        .unwrap();

        let (progress, msg) =
            read_rebase_progress_from_git_dir(dir.path(), None).expect("rebase-merge progress");
        assert_eq!(progress.current_step, 2);
        assert_eq!(progress.total_steps, 4);
        assert_eq!(progress.onto, "1111111111111111111111111111111111111111");
        assert_eq!(progress.branch_name.as_deref(), Some("feat/rebase"));
        assert_eq!(
            progress.current_commit.as_deref(),
            Some("2222222222222222222222222222222222222222")
        );
        assert_eq!(progress.current_subject.as_deref(), Some("feat: replay step two"));
        assert!(!progress.is_interactive);
        assert_eq!(progress.current_action, None);
        assert_eq!(msg.as_deref(), Some("feat: replay step two\n\nDetailed body"));

        // Interactive rebase detection via interactive file + done + actions.tsv
        std::fs::write(rm_dir.join("interactive"), "").unwrap();
        std::fs::write(
            rm_dir.join("done"),
            "pick aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nfixup 2222222222222222222222222222222222222222\n",
        )
        .unwrap();
        let irebase_dir = dir.path().join(INTERACTIVE_REBASE_TEMP_DIR);
        std::fs::create_dir(&irebase_dir).unwrap();
        std::fs::write(
            irebase_dir.join("actions.tsv"),
            "2222222222222222222222222222222222222222\tsquash\n",
        )
        .unwrap();
        let (interactive_prog, _) =
            read_rebase_progress_from_git_dir(dir.path(), None).expect("interactive progress");
        assert!(interactive_prog.is_interactive);
        assert_eq!(interactive_prog.current_action.as_deref(), Some("squash"));

        // Detached HEAD & explicit REBASE_HEAD override
        std::fs::write(rm_dir.join("head-name"), "detached HEAD\n").unwrap();
        let (detached_progress, _) = read_rebase_progress_from_git_dir(
            dir.path(),
            Some("3333333333333333333333333333333333333333"),
        )
        .expect("detached rebase progress");
        assert_eq!(detached_progress.branch_name, None);
        assert_eq!(
            detached_progress.current_commit.as_deref(),
            Some("3333333333333333333333333333333333333333")
        );
    }

    #[test]
    fn reads_rebase_apply_progress_and_ignores_git_am() {
        let dir = tempdir().unwrap();
        let ra_dir = dir.path().join("rebase-apply");
        std::fs::create_dir(&ra_dir).unwrap();
        std::fs::write(ra_dir.join("applying"), "").unwrap();
        std::fs::write(ra_dir.join("next"), "1\n").unwrap();
        std::fs::write(ra_dir.join("last"), "2\n").unwrap();

        // Plain `git am` (no `rebasing` or `head-name`) should not be misclassified as rebase
        assert!(read_rebase_progress_from_git_dir(dir.path(), None).is_none());

        std::fs::write(ra_dir.join("rebasing"), "").unwrap();
        std::fs::write(ra_dir.join("head-name"), "refs/heads/fix/apply\n").unwrap();
        std::fs::write(
            ra_dir.join("onto"),
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
        )
        .unwrap();
        std::fs::write(
            ra_dir.join("original-commit"),
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n",
        )
        .unwrap();
        std::fs::write(ra_dir.join("msg-clean"), "fix: apply backend commit\n").unwrap();

        let (progress, msg) =
            read_rebase_progress_from_git_dir(dir.path(), None).expect("rebase-apply progress");
        assert_eq!(progress.current_step, 1);
        assert_eq!(progress.total_steps, 2);
        assert_eq!(progress.onto, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        assert_eq!(progress.branch_name.as_deref(), Some("fix/apply"));
        assert_eq!(
            progress.current_commit.as_deref(),
            Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
        );
        assert_eq!(
            progress.current_subject.as_deref(),
            Some("fix: apply backend commit")
        );
        assert_eq!(msg.as_deref(), Some("fix: apply backend commit"));
    }

    #[test]
    fn builds_interactive_rebase_todo_and_validates_sequence_constraints() {
        let dir = tempdir().unwrap();
        let irebase_dir = dir.path().join("my repo").join(INTERACTIVE_REBASE_TEMP_DIR);

        let h1 = "1111111111111111111111111111111111111111";
        let h2 = "2222222222222222222222222222222222222222";
        let h3 = "3333333333333333333333333333333333333333";
        let h4 = "4444444444444444444444444444444444444444";

        let mut msgs = HashMap::new();
        msgs.insert(h1.to_string(), "chore: oldest".to_string());
        msgs.insert(h2.to_string(), "feat: second".to_string());
        msgs.insert(h3.to_string(), "wip: drop me".to_string());
        msgs.insert(h4.to_string(), "fix: newest".to_string());

        // Reject all-drop
        assert!(build_interactive_rebase_artifacts(
            &[InteractiveRebasePlanEntry {
                hash: h1.to_string(),
                action: "drop".to_string(),
                custom_message: None,
            }],
            &msgs,
            &irebase_dir,
            AppLocale::En,
        )
        .is_err());

        // Reject oldest kept commit set to squash/fixup
        assert!(build_interactive_rebase_artifacts(
            &[
                InteractiveRebasePlanEntry {
                    hash: h2.to_string(),
                    action: "pick".to_string(),
                    custom_message: None,
                },
                InteractiveRebasePlanEntry {
                    hash: h1.to_string(),
                    action: "squash".to_string(),
                    custom_message: None,
                },
            ],
            &msgs,
            &irebase_dir,
            AppLocale::En,
        )
        .is_err());

        // Plan newest-first: [h4 (fixup), h3 (drop), h2 (squash -> merges into h1), h1 (reword)]
        let artifacts = build_interactive_rebase_artifacts(
            &[
                InteractiveRebasePlanEntry {
                    hash: h4.to_string(),
                    action: "fixup".to_string(),
                    custom_message: None,
                },
                InteractiveRebasePlanEntry {
                    hash: h3.to_string(),
                    action: "drop".to_string(),
                    custom_message: None,
                },
                InteractiveRebasePlanEntry {
                    hash: h2.to_string(),
                    action: "squash".to_string(),
                    custom_message: None,
                },
                InteractiveRebasePlanEntry {
                    hash: h1.to_string(),
                    action: "reword".to_string(),
                    custom_message: Some("feat: combined & reworded".to_string()),
                },
            ],
            &msgs,
            &irebase_dir,
            AppLocale::ZhCn,
        )
        .expect("build artifacts");

        assert_eq!(artifacts.message_files.len(), 1);
        assert_eq!(
            artifacts.message_files[0].1,
            "feat: combined & reworded\n"
        );
        let lines: Vec<&str> = artifacts.todo_content.lines().collect();
        assert_eq!(lines[0], format!("pick {h1}"));
        assert_eq!(lines[1], format!("fixup {h2}"));
        assert_eq!(lines[2], format!("fixup {h4}"));
        assert!(lines[3].starts_with("exec git commit --amend --no-verify --allow-empty -F '"));
        assert!(!artifacts.todo_content.contains(h3));

        // Ensure single-quote escaping works
        assert_eq!(posix_single_quote("/tmp/a'b/c"), "'/tmp/a'\\''b/c'");
        assert_eq!(
            combine_commit_messages(&["  feat: a ", "", "fix: b\n"]),
            "feat: a\n\nfix: b"
        );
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
}
