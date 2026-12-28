use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::Serialize;

use crate::git::log::{parse_log_output, validate_commit_hash, CommitLogPage};
use crate::git::remote::{validate_remote_name, RemoteAuthInput};
use crate::git::{
    collect_conflict_paths_from_status, summarize_sync_output, GitService, GIT_IO_TIMEOUT,
    GIT_PROBE_TIMEOUT,
};
use crate::i18n::{pick, AppLocale};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchInfo {
    pub name: String,
    pub is_current: bool,
    pub is_remote: bool,
    pub remote_name: Option<String>,
    pub is_merged: bool,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub commit_hash: String,
    pub commit_subject: String,
    pub worktree_path: Option<String>,
    pub worktree_agent: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MergeStrategy {
    Default,
    NoFf,
    FfOnly,
    Squash,
}

impl MergeStrategy {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "" | "default" => Some(Self::Default),
            "no-ff" => Some(Self::NoFf),
            "ff-only" => Some(Self::FfOnly),
            "squash" => Some(Self::Squash),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeResult {
    pub action: String,
    pub summary: String,
    pub has_conflicts: bool,
    pub conflicted_files: Vec<String>,
    pub pending_commit: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePreview {
    pub target_ref: String,
    pub target_hash: String,
    pub target_short_hash: String,
    pub target_subject: String,
    pub current_head_hash: Option<String>,
    pub already_merged: bool,
    pub can_fast_forward: bool,
    pub incoming_count: u32,
    pub head_ahead_count: u32,
    pub merge_base_short_hash: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictResolution {
    Ours,
    Theirs,
    MarkResolved,
}

impl ConflictResolution {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "ours" => Some(Self::Ours),
            "theirs" => Some(Self::Theirs),
            "mark-resolved" => Some(Self::MarkResolved),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    pub action: String,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushBranchFailure {
    pub branch: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushBranchesResult {
    pub action: String,
    pub pushed: Vec<String>,
    pub up_to_date: Vec<String>,
    pub failed: Vec<PushBranchFailure>,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PushRefOutcome {
    Pushed,
    UpToDate,
    Failed(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedPushRefStatus {
    pub local_branch: String,
    pub outcome: PushRefOutcome,
}

/// 校验本地分支名是否符合 Git ref-format 安全规则，防止选项注入或非法引用。
pub fn validate_branch_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed == "@"
        || trimmed.starts_with('-')
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.ends_with('.')
        || trimmed.ends_with(".lock")
        || trimmed.contains("..")
        || trimmed.contains("@{")
        || trimmed.contains("//")
    {
        return false;
    }

    !trimmed.chars().any(|ch| {
        ch.is_control()
            || ch.is_whitespace()
            || matches!(ch, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
    })
}

/// 校验分支引用或提交哈希是否合法，用于新建分支起点与合并目标。
pub fn validate_git_ref(reference: &str) -> bool {
    let trimmed = reference.trim();
    validate_commit_hash(trimmed) || validate_branch_name(trimmed)
}

/// 拆分远程分支短名（如 `origin/feat/ui` -> `("origin", "feat/ui")`）。
pub fn split_remote_branch_name(
    full_short: &str,
    remotes: &[String],
) -> Option<(String, String)> {
    let trimmed = full_short.trim();
    if trimmed.is_empty() || !validate_branch_name(trimmed) {
        return None;
    }

    let mut sorted_remotes: Vec<&str> = remotes
        .iter()
        .map(String::as_str)
        .filter(|r| !r.is_empty())
        .collect();
    sorted_remotes.sort_by_key(|r| std::cmp::Reverse(r.len()));

    for remote in sorted_remotes {
        if let Some(rest) = trimmed.strip_prefix(remote).and_then(|s| s.strip_prefix('/')) {
            if !rest.is_empty() && validate_branch_name(rest) {
                return Some((remote.to_string(), rest.to_string()));
            }
        }
    }

    let (remote, rest) = trimmed.split_once('/')?;
    if remote.is_empty() || rest.is_empty() || !validate_branch_name(rest) {
        return None;
    }
    Some((remote.to_string(), rest.to_string()))
}

/// 解析 `git for-each-ref` 中 `%(upstream:track)` 输出的 `[ahead X, behind Y]` 计数。
pub fn parse_upstream_track(track: &str) -> (u32, u32) {
    let trimmed = track.trim().trim_start_matches('[').trim_end_matches(']');
    if trimmed.is_empty() {
        return (0, 0);
    }

    let mut ahead = 0u32;
    let mut behind = 0u32;

    for segment in trimmed.split([',', '，']) {
        let seg = segment.trim();
        let num = seg
            .split_whitespace()
            .find_map(|tok| tok.parse::<u32>().ok());
        let Some(count) = num else {
            continue;
        };
        let lower = seg.to_ascii_lowercase();
        if lower.contains("ahead") || seg.contains("领先") || seg.contains("超前") {
            ahead = count;
        } else if lower.contains("behind") || seg.contains("落后") {
            behind = count;
        }
    }

    (ahead, behind)
}

/// 解析 `git for-each-ref --sort=-HEAD --sort=-committerdate --format=%(HEAD)%1f%(refname:lstrip=2)%1f%(upstream:lstrip=2)%1f%(upstream:track)%1f%(objectname:short)%1f%(subject)%1e refs/heads` 输出。
pub fn parse_branches_output(raw: &str) -> Vec<BranchInfo> {
    let mut branches = Vec::new();

    for raw_record in raw.split('\x1e') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.trim().is_empty() {
            continue;
        }

        let fields: Vec<&str> = record.split('\x1f').collect();
        if fields.len() < 6 {
            continue;
        }

        let is_current = fields[0].trim() == "*";
        let name = fields[1].trim().to_string();
        if name.is_empty() {
            continue;
        }
        let upstream_raw = fields[2].trim();
        let upstream = if upstream_raw.is_empty() {
            None
        } else {
            Some(upstream_raw.to_string())
        };
        let (ahead, behind) = parse_upstream_track(fields[3]);
        let commit_hash = fields[4].trim().to_string();
        let commit_subject = fields[5..].join("\x1f").trim().to_string();

        branches.push(BranchInfo {
            name,
            is_current,
            is_remote: false,
            remote_name: None,
            is_merged: false,
            upstream,
            ahead,
            behind,
            commit_hash,
            commit_subject,
            worktree_path: None,
            worktree_agent: None,
        });
    }

    branches.sort_by_key(|a| std::cmp::Reverse(a.is_current));
    branches
}

/// 解析 `git for-each-ref --sort=-committerdate --format=%(refname)%1f%(refname:short)%1f%(objectname:short)%1f%(subject)%1e refs/remotes` 输出。
pub fn parse_remote_branches_output(raw: &str, remotes: &[String]) -> Vec<BranchInfo> {
    let mut branches = Vec::new();

    for raw_record in raw.split('\x1e') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.trim().is_empty() {
            continue;
        }

        let fields: Vec<&str> = record.split('\x1f').collect();
        if fields.len() < 4 {
            continue;
        }

        let full_ref = fields[0].trim();
        let short_name = fields[1].trim();
        if full_ref.ends_with("/HEAD")
            || short_name.is_empty()
            || short_name == "HEAD"
            || short_name.ends_with("/HEAD")
        {
            continue;
        }

        let rel = full_ref.strip_prefix("refs/remotes/").unwrap_or(short_name);
        let Some((remote_name, _branch_only)) = split_remote_branch_name(rel, remotes) else {
            continue;
        };

        let commit_hash = fields[2].trim().to_string();
        let commit_subject = fields[3..].join("\x1f").trim().to_string();

        branches.push(BranchInfo {
            name: rel.to_string(),
            is_current: false,
            is_remote: true,
            remote_name: Some(remote_name),
            is_merged: false,
            upstream: None,
            ahead: 0,
            behind: 0,
            commit_hash,
            commit_subject,
            worktree_path: None,
            worktree_agent: None,
        });
    }

    branches
}

/// 解析 `git for-each-ref --format=%(refname:lstrip=2)%1f%(upstream)%1e refs/heads` 输出，返回本地分支到完整上游引用的映射。
pub fn parse_local_upstreams_output(raw: &str) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();

    for raw_record in raw.split('\x1e') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.trim().is_empty() {
            continue;
        }
        let mut fields = record.splitn(2, '\x1f');
        let Some(name_raw) = fields.next() else {
            continue;
        };
        let name = name_raw.trim();
        if name.is_empty() {
            continue;
        }
        let upstream = fields.next().unwrap_or("").trim().to_string();
        map.insert(name.to_string(), upstream);
    }

    map
}

/// 解析 `git rev-list --left-right --count <left>...<right>` 输出的 `"<left>\t<right>"` 计数。
pub fn parse_rev_list_left_right_count(raw: &str) -> Option<(u32, u32)> {
    let mut parts = raw.split_whitespace();
    let left = parts.next()?.parse::<u32>().ok()?;
    let right = parts.next()?.parse::<u32>().ok()?;
    Some((left, right))
}

/// 解析 `git push --porcelain` 标准输出中的单分支推送状态行（保留行首空格标记）。
pub fn parse_push_porcelain_output(raw: &str) -> Vec<ParsedPushRefStatus> {
    let mut statuses = Vec::new();

    for raw_line in raw.lines() {
        let line = raw_line.trim_end_matches('\r');
        let parts: Vec<&str> = line.split('\t').collect();
        if parts.len() < 3 || parts[0].len() != 1 {
            continue;
        }

        let outcome = match parts[0] {
            " " | "+" | "*" | "-" => PushRefOutcome::Pushed,
            "=" => PushRefOutcome::UpToDate,
            "!" => PushRefOutcome::Failed(parts[2].trim().to_string()),
            _ => continue,
        };

        let Some((from_raw, _to_raw)) = parts[1].split_once(':') else {
            continue;
        };
        let from = from_raw.trim();
        let local_branch = from.strip_prefix("refs/heads/").unwrap_or(from).trim();
        if local_branch.is_empty() {
            continue;
        }

        statuses.push(ParsedPushRefStatus {
            local_branch: local_branch.to_string(),
            outcome,
        });
    }

    statuses
}

pub(super) struct PushRefs {
    pub(super) upstream: String,
    pub(super) remote: String,
    pub(super) merge: String,
    pub(super) push_remote: String,
    pub(super) push: String,
}

impl PushRefs {
    pub(super) fn upstream_branch(&self) -> Option<&str> {
        self.merge.strip_prefix("refs/heads/")
    }

    pub(super) fn has_upstream(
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
    pub(super) fn named_target<'a>(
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

pub(super) fn default_remote_name(remotes: &[String], locale: AppLocale) -> Result<String, String> {
    remotes
        .iter()
        .find(|name| *name == "origin")
        .or_else(|| remotes.first())
        .cloned()
        .ok_or_else(|| {
            pick(locale, "当前仓库未配置远程仓库", "No remote repository configured").to_string()
        })
}

pub(super) fn push_remote_names<'a>(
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

impl GitService {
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
            let merged_set: HashSet<String> = String::from_utf8_lossy(&merged_bytes)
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
        self.run_remote_sync_action(
            repo_path,
            Some(&remote),
            &["push", "--", &remote, &refspec],
            auth,
            "delete-remote-branch",
            || match locale {
                AppLocale::ZhCn => format!("已删除远程分支 {trimmed}"),
                AppLocale::En => format!("Deleted remote branch {trimmed}"),
            },
        )
        .await
    }

    // @{u} 在跟踪分支被删除后无法解析。直接读取 Git 保存的上游及实际推送目标。
    pub(super) async fn push_refs(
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

    pub(super) async fn branch_push_refs(
        &self,
        repo_path: &Path,
        name: &str,
    ) -> Result<PushRefs, String> {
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
        self.run_remote_sync_action(
            repo_path,
            Some(used_remote),
            &args,
            auth,
            "push",
            || match locale {
                AppLocale::ZhCn => format!("已推送分支 {trimmed}"),
                AppLocale::En => format!("Pushed branch {trimmed}"),
            },
        )
        .await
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
                        collect_conflict_paths_from_status(&status),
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

    pub async fn merge_abort(&self, repo_path: &Path) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        self.run_git(Some(repo_path), &["merge", "--abort"], GIT_IO_TIMEOUT)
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
    use crate::git::blob::BlobSource;
    use crate::git::compare::CompareMode;
    use crate::git::stash::StashPushMode;
    use crate::git::tests::{fixture_git, init_temp_repo};
    use crate::i18n::LocaleState;

    #[test]
    fn validates_git_branch_names() {
        assert!(validate_branch_name("main"));
        assert!(validate_branch_name("feat/m2-history"));
        assert!(validate_branch_name("fix/v1.0.2"));
        assert!(validate_branch_name("功能/中文分支"));

        assert!(!validate_branch_name(""));
        assert!(!validate_branch_name("--track"));
        assert!(!validate_branch_name("feat branch"));
        assert!(!validate_branch_name("feat..main"));
        assert!(!validate_branch_name("feat/.lock"));
        assert!(!validate_branch_name("feat.lock"));
        assert!(!validate_branch_name("/leading"));
        assert!(!validate_branch_name("trailing/"));
        assert!(!validate_branch_name("bad~1"));
        assert!(!validate_branch_name("@"));
    }

    #[test]
    fn parses_upstream_track_variants() {
        assert_eq!(parse_upstream_track(""), (0, 0));
        assert_eq!(parse_upstream_track("[ahead 3]"), (3, 0));
        assert_eq!(parse_upstream_track("[behind 5]"), (0, 5));
        assert_eq!(parse_upstream_track("[ahead 2, behind 4]"), (2, 4));
        assert_eq!(parse_upstream_track("[gone]"), (0, 0));
    }

    #[test]
    fn parses_branches_output_and_keeps_current_first() {
        let raw = concat!(
            " \x1ffeat/m2\x1forigin/feat/m2\x1f[ahead 1]\x1f1112223\x1fWIP commit\x1e\n",
            "*\x1fmain\x1forigin/main\x1f[ahead 2, behind 1]\x1fe9e6fd3\x1fInit repo\x1e\n"
        );
        let list = parse_branches_output(raw);
        assert_eq!(list.len(), 2);
        assert!(list[0].is_current);
        assert_eq!(list[0].name, "main");
        assert_eq!(list[0].ahead, 2);
        assert_eq!(list[0].behind, 1);
        assert_eq!(list[0].upstream.as_deref(), Some("origin/main"));

        assert!(!list[1].is_current);
        assert_eq!(list[1].name, "feat/m2");
        assert_eq!(list[1].ahead, 1);
        assert_eq!(list[1].behind, 0);
    }

    #[test]
    fn splits_and_parses_remote_branches_and_validates_refs() {
        let remotes = vec!["origin".to_string(), "origin-mirror".to_string()];
        assert_eq!(
            split_remote_branch_name("origin/feat/m2", &remotes),
            Some(("origin".to_string(), "feat/m2".to_string()))
        );
        assert_eq!(
            split_remote_branch_name("origin-mirror/main", &remotes),
            Some(("origin-mirror".to_string(), "main".to_string()))
        );
        assert_eq!(split_remote_branch_name("main", &remotes), None);

        let raw = concat!(
            "refs/remotes/origin/HEAD\x1forigin/HEAD\x1f1112223\x1fSymbolic HEAD\x1e\n",
            "refs/remotes/origin/main\x1forigin/main\x1f2223334\x1fMain tip\x1e\n",
            "refs/remotes/origin-mirror/feat/ui\x1forigin-mirror/feat/ui\x1f3334445\x1fMirror tip\x1e"
        );
        let parsed = parse_remote_branches_output(raw, &remotes);
        assert_eq!(parsed.len(), 2);
        assert!(parsed[0].is_remote);
        assert_eq!(parsed[0].name, "origin/main");
        assert_eq!(parsed[0].remote_name.as_deref(), Some("origin"));
        assert_eq!(parsed[1].name, "origin-mirror/feat/ui");
        assert_eq!(parsed[1].remote_name.as_deref(), Some("origin-mirror"));

        assert!(validate_git_ref("a92c41e"));
        assert!(validate_git_ref("origin/feat/m2"));
        assert!(!validate_git_ref("--exec=bad"));
        assert!(!validate_git_ref("bad..ref"));
    }

    #[test]
    fn parses_local_upstreams_output() {
        let raw = concat!(
            "main\x1frefs/remotes/origin/main\x1e\n",
            "feat/new\x1f\x1e\n",
            "feat/local-track\x1frefs/heads/main\x1e\n",
            "功能/中文分支\x1frefs/remotes/origin-mirror/功能/中文分支\x1e"
        );
        let parsed = parse_local_upstreams_output(raw);
        assert_eq!(parsed.len(), 4);
        assert_eq!(
            parsed.get("main").map(String::as_str),
            Some("refs/remotes/origin/main")
        );
        assert_eq!(parsed.get("feat/new").map(String::as_str), Some(""));
        assert_eq!(
            parsed.get("feat/local-track").map(String::as_str),
            Some("refs/heads/main")
        );
        assert_eq!(
            parsed.get("功能/中文分支").map(String::as_str),
            Some("refs/remotes/origin-mirror/功能/中文分支")
        );
    }

    #[test]
    fn parses_push_porcelain_output_including_leading_space_fast_forward() {
        let raw = concat!(
            "To /tmp/remote.git\n",
            " \trefs/heads/main:refs/heads/main\tcd2b3a0..224816e\n",
            "*\trefs/heads/feat/new:refs/heads/feat/new\t[new branch]\n",
            "=\trefs/heads/feat/synced:refs/heads/feat/synced\t[up to date]\n",
            "+\trefs/heads/feat/force:refs/heads/feat/force\t1112223...4445556 (forced update)\n",
            "!\trefs/heads/feat/behind:refs/heads/feat/behind\t[rejected] (non-fast-forward)\n",
            "branch 'feat/new' set up to track 'origin/feat/new'.\n",
            "Done\n"
        );
        let parsed = parse_push_porcelain_output(raw);
        assert_eq!(
            parsed,
            vec![
                ParsedPushRefStatus {
                    local_branch: "main".to_string(),
                    outcome: PushRefOutcome::Pushed,
                },
                ParsedPushRefStatus {
                    local_branch: "feat/new".to_string(),
                    outcome: PushRefOutcome::Pushed,
                },
                ParsedPushRefStatus {
                    local_branch: "feat/synced".to_string(),
                    outcome: PushRefOutcome::UpToDate,
                },
                ParsedPushRefStatus {
                    local_branch: "feat/force".to_string(),
                    outcome: PushRefOutcome::Pushed,
                },
                ParsedPushRefStatus {
                    local_branch: "feat/behind".to_string(),
                    outcome: PushRefOutcome::Failed("[rejected] (non-fast-forward)".to_string()),
                },
            ]
        );
    }

    #[test]
    fn parses_rev_list_left_right_counts_and_conflict_resolutions() {
        assert_eq!(parse_rev_list_left_right_count("3\t7\n"), Some((3, 7)));
        assert_eq!(parse_rev_list_left_right_count("0 12"), Some((0, 12)));
        assert_eq!(parse_rev_list_left_right_count("invalid"), None);

        assert_eq!(ConflictResolution::parse("ours"), Some(ConflictResolution::Ours));
        assert_eq!(
            ConflictResolution::parse(" theirs "),
            Some(ConflictResolution::Theirs)
        );
        assert_eq!(
            ConflictResolution::parse("mark-resolved"),
            Some(ConflictResolution::MarkResolved)
        );
        assert_eq!(ConflictResolution::parse("unknown"), None);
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
        let merge_res = git
            .merge_target(dir.path(), "feat/m2", MergeStrategy::Default, false)
            .await
            .unwrap();
        assert!(!merge_res.has_conflicts);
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
}
