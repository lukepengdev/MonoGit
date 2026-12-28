use std::collections::HashSet;
use std::path::Path;

use serde::Serialize;

use crate::git::branch::validate_branch_name;
use crate::git::{GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};
use crate::i18n::{pick, AppLocale};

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

impl GitService {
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
            let mut seen = HashSet::new();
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
}

#[cfg(test)]
mod tests {
    use std::process::Command as StdCommand;
    use std::sync::Arc;

    use super::*;
    use crate::git::tests::init_temp_repo;
    use crate::i18n::LocaleState;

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
}
