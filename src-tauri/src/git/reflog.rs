use serde::Serialize;

use crate::git::branch::validate_branch_name;

pub const MAX_REFLOG_LIMIT: u32 = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflogEntry {
    pub index: u32,
    pub selector: String,
    pub hash: String,
    pub short_hash: String,
    pub action: String,
    pub raw_action: String,
    pub message: String,
    pub commit_subject: String,
    pub author_name: String,
    pub author_email: String,
    pub authored_at: i64,
    pub recorded_at: i64,
    pub is_current_head: bool,
    pub is_orphaned: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflogPage {
    pub target_ref: String,
    pub entries: Vec<ReflogEntry>,
    pub has_more: bool,
    pub next_skip: u32,
}

/// 校验 Reflog 查询目标引用：仅允许 `"HEAD"` 或合法本地分支名，防止参数注入。
pub fn validate_reflog_target(target: &str) -> bool {
    let trimmed = target.trim();
    trimmed == "HEAD" || validate_branch_name(trimmed)
}

/// 归类 `%gs` Reflog 动作描述为 `(action_category, raw_action, message)`。
pub fn classify_reflog_action(gs: &str) -> (String, String, String) {
    let trimmed = gs.trim();
    if trimmed.is_empty() {
        return ("other".to_string(), "other".to_string(), String::new());
    }

    let (raw_action, message) = match trimmed.split_once(':') {
        Some((head, tail)) => (head.trim().to_string(), tail.trim().to_string()),
        None => (trimmed.to_string(), trimmed.to_string()),
    };

    let lower = raw_action.to_ascii_lowercase();
    let action = if lower.contains("(amend)") {
        "amend"
    } else if lower.contains("(merge)") || lower == "merge" || lower.starts_with("merge ") {
        "merge"
    } else if lower == "reset" || lower.starts_with("reset ") {
        "reset"
    } else if lower == "rebase" || lower.starts_with("rebase ") || lower.starts_with("rebase-") {
        "rebase"
    } else if lower == "checkout" || lower.starts_with("checkout ") {
        "checkout"
    } else if lower == "cherry-pick" || lower.starts_with("cherry-pick ") {
        "cherry-pick"
    } else if lower == "pull" || lower.starts_with("pull ") {
        "pull"
    } else if lower == "branch" || lower.starts_with("branch ") {
        "branch"
    } else if lower == "commit" || lower.starts_with("commit ") {
        "commit"
    } else {
        "other"
    };

    (action.to_string(), raw_action, message)
}

/// 从 `git log -g --date=unix` 生成的 `%gd`（如 `HEAD@{1766448000}`）提取 Unix 记录时间。
pub fn extract_recorded_at_from_gd(gd: &str) -> Option<i64> {
    let trimmed = gd.trim();
    let (_, tail) = trimmed.rsplit_once("@{")?;
    let inner = tail.strip_suffix('}')?.trim();
    inner.parse::<i64>().ok()
}

/// 解析 `git log -g --date=unix --format=%gd%x1f%H%x1f%h%x1f%gs%x1f%s%x1f%an%x1f%ae%x1f%at%x1e` 输出。
pub fn parse_reflog_output(
    raw: &str,
    target_ref: &str,
    skip: u32,
    head_hash: Option<&str>,
) -> Vec<ReflogEntry> {
    let mut entries = Vec::new();
    let clean_head = head_hash.map(str::trim).filter(|h| !h.is_empty());

    for raw_record in raw.split('\x1e') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.trim().is_empty() {
            continue;
        }

        let fields: Vec<&str> = record.split('\x1f').collect();
        if fields.len() < 8 {
            continue;
        }

        let gd = fields[0].trim();
        let hash = fields[1].trim().to_string();
        if hash.is_empty() {
            continue;
        }
        let short_hash = fields[2].trim().to_string();
        let gs = fields[3].trim();
        let commit_subject = fields[4].trim().to_string();
        let author_name = fields[5].trim().to_string();
        let author_email = fields[6].trim().to_string();
        let authored_at = fields[7].trim().parse::<i64>().unwrap_or(0);
        let recorded_at = extract_recorded_at_from_gd(gd).unwrap_or(authored_at);

        let (action, raw_action, message) = classify_reflog_action(gs);
        let index = skip.saturating_add(entries.len() as u32);
        let selector = format!("{target_ref}@{{{index}}}");
        let is_current_head = clean_head.is_some_and(|h| h == hash);

        entries.push(ReflogEntry {
            index,
            selector,
            hash,
            short_hash,
            action,
            raw_action,
            message,
            commit_subject,
            author_name,
            author_email,
            authored_at,
            recorded_at,
            is_current_head,
            is_orphaned: false,
        });
    }

    entries
}

/// 解析 `git name-rev --name-only --annotate-stdin` 输出判断哈希是否已脱离所有分支/标签成为孤立提交。
/// 当提交无法被任何引用命名时，`--annotate-stdin` 会原样保留哈希本身（或旧版 `--stdin` 输出 `undefined`）。
pub fn parse_name_rev_orphans(hashes: &[String], output: &str) -> std::collections::HashSet<String> {
    let mut orphaned = std::collections::HashSet::new();
    for (hash, line) in hashes.iter().zip(output.lines()) {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed == "undefined" || trimmed == hash {
            orphaned.insert(hash.clone());
        }
    }
    orphaned
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_reflog_targets() {
        assert!(validate_reflog_target("HEAD"));
        assert!(validate_reflog_target("main"));
        assert!(validate_reflog_target("feat/phase-2"));
        assert!(!validate_reflog_target(""));
        assert!(!validate_reflog_target("--all"));
        assert!(!validate_reflog_target("bad..ref"));
    }

    #[test]
    fn classifies_reflog_actions_and_extracts_timestamps() {
        assert_eq!(
            classify_reflog_action("commit (amend): fix typo"),
            (
                "amend".to_string(),
                "commit (amend)".to_string(),
                "fix typo".to_string()
            )
        );
        assert_eq!(
            classify_reflog_action("reset: moving to HEAD~2"),
            (
                "reset".to_string(),
                "reset".to_string(),
                "moving to HEAD~2".to_string()
            )
        );
        assert_eq!(
            classify_reflog_action("rebase (finish): returning to refs/heads/main"),
            (
                "rebase".to_string(),
                "rebase (finish)".to_string(),
                "returning to refs/heads/main".to_string()
            )
        );
        assert_eq!(
            classify_reflog_action("checkout: moving from feat/a to main"),
            (
                "checkout".to_string(),
                "checkout".to_string(),
                "moving from feat/a to main".to_string()
            )
        );
        assert_eq!(
            extract_recorded_at_from_gd("HEAD@{1766448000}"),
            Some(1_766_448_000)
        );
        assert_eq!(
            extract_recorded_at_from_gd("refs/heads/feat/ui@{1766448123}"),
            Some(1_766_448_123)
        );
        assert_eq!(extract_recorded_at_from_gd("HEAD@{0}"), Some(0));
        assert_eq!(extract_recorded_at_from_gd("invalid"), None);
    }

    #[test]
    fn parses_reflog_output_and_orphan_detection() {
        let raw = concat!(
            "HEAD@{1766448200}\x1faaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1faaaaaaa\x1freset: moving to aaaaaaa\x1finit\x1fDawn\x1fdawn@dev\x1f1766448000\x1e\n",
            "HEAD@{1766448100}\x1fbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\x1fbbbbbbb\x1fcommit (amend): lost wip\x1flost wip\x1fDawn\x1fdawn@dev\x1f1766448050\x1e"
        );
        let entries = parse_reflog_output(
            raw,
            "HEAD",
            2,
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        );
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].index, 2);
        assert_eq!(entries[0].selector, "HEAD@{2}");
        assert_eq!(entries[0].action, "reset");
        assert_eq!(entries[0].recorded_at, 1_766_448_200);
        assert!(entries[0].is_current_head);

        assert_eq!(entries[1].index, 3);
        assert_eq!(entries[1].selector, "HEAD@{3}");
        assert_eq!(entries[1].action, "amend");
        assert!(!entries[1].is_current_head);

        let hashes = vec![
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string(),
            "cccccccccccccccccccccccccccccccccccccccc".to_string(),
        ];
        let orphaned = parse_name_rev_orphans(
            &hashes,
            "heads/main\nundefined\ncccccccccccccccccccccccccccccccccccccccc\n",
        );
        assert!(!orphaned.contains(&hashes[0]));
        assert!(orphaned.contains(&hashes[1]));
        assert!(orphaned.contains(&hashes[2]));
    }
}
