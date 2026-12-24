use serde::Serialize;

use crate::git::rebase::RebaseProgress;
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
