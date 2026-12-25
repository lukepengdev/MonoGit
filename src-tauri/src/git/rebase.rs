use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::git::commit_ops::clean_git_commit_msg_text;
use crate::git::log::validate_commit_hash;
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

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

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
}
