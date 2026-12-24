use std::path::Path;

use serde::Serialize;

use crate::git::commit_ops::clean_git_commit_msg_text;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RebaseProgress {
    pub current_step: u32,
    pub total_steps: u32,
    pub onto: String,
    pub branch_name: Option<String>,
    pub current_commit: Option<String>,
    pub current_subject: Option<String>,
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

/// 从真实 `.git` 目录（或 linked worktree 的 `git rev-parse --git-dir`）读取变基进度。
/// 同时兼容现代默认 `rebase-merge` 与传统 `rebase-apply`（排除 `git am` 的 `applying` 状态）。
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

        return Some((
            RebaseProgress {
                current_step,
                total_steps,
                onto,
                branch_name,
                current_commit,
                current_subject,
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
        assert_eq!(msg.as_deref(), Some("feat: replay step two\n\nDetailed body"));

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
}
