use serde::Serialize;

use crate::git::branch::MergeResult;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub path: String,
    pub raw_path: String,
    pub name: String,
    pub agent: String,
    pub head: String,
    pub short_head: String,
    pub branch: Option<String>,
    pub is_main: bool,
    pub is_detached: bool,
    pub is_bare: bool,
    pub is_locked: bool,
    pub lock_reason: Option<String>,
    pub is_prunable: bool,
    pub prune_reason: Option<String>,
    pub exists: bool,
    pub change_count: u32,
    pub is_dirty: bool,
    pub ahead_of_main: u32,
    pub is_merged_into_main: bool,
    pub main_branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRemoveResult {
    pub worktree_removed: bool,
    pub branch_deleted: bool,
    pub branch_name: Option<String>,
    pub branch_delete_error: Option<String>,
    pub freed_cache_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeMergeCleanupResult {
    pub merge_result: MergeResult,
    pub main_branch: String,
    pub source_branch: String,
    pub worktree_removed: bool,
    pub branch_deleted: bool,
    pub branch_delete_error: Option<String>,
    pub freed_cache_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedWorktreeOutcome {
    pub main_wt: WorktreeInfo,
    pub source_wt: WorktreeInfo,
    pub main_branch: String,
    pub source_branch: String,
    pub merge_result: MergeResult,
}

/// 根据工作树路径特征识别来源（主工作树 / Codex / Antigravity / Claude Code / Cursor / 普通 Linked Worktree）。
pub fn detect_worktree_agent(path: &str, is_main: bool) -> String {
    if is_main {
        return "main".to_string();
    }
    let normalized = path.replace('\\', "/");
    if normalized.contains("/.codex/worktrees/") {
        return "codex".to_string();
    }
    if normalized.contains("/.gemini/antigravity/worktrees/") {
        return "antigravity".to_string();
    }
    if normalized.contains("/.claude/worktrees/") {
        return "claude".to_string();
    }
    if normalized.contains("/.cursor/worktrees/") {
        return "cursor".to_string();
    }
    "linked".to_string()
}

/// 生成易辨识的工作树短名：对于 `~/.codex/worktrees/<id>/<repo>` 返回会话 `<id>` 以防多个 Codex 副本重名。
pub fn derive_worktree_label(path: &str, agent: &str) -> String {
    let normalized = path.replace('\\', "/");
    let segments: Vec<&str> = normalized
        .split('/')
        .filter(|seg| !seg.is_empty())
        .collect();
    let Some(&last) = segments.last() else {
        return path.to_string();
    };

    if agent == "codex" && segments.len() >= 3 && segments[segments.len() - 3] == "worktrees" {
        let id = segments[segments.len() - 2];
        if !id.is_empty() {
            return id.to_string();
        }
    }

    last.to_string()
}

#[derive(Default)]
struct StanzaBuilder {
    raw_path: Option<String>,
    head: String,
    branch: Option<String>,
    is_detached: bool,
    is_bare: bool,
    is_locked: bool,
    lock_reason: Option<String>,
    is_prunable: bool,
    prune_reason: Option<String>,
}

impl StanzaBuilder {
    fn build(self, is_main: bool) -> Option<WorktreeInfo> {
        let raw_path = self.raw_path?;
        if raw_path.is_empty() {
            return None;
        }
        let agent = detect_worktree_agent(&raw_path, is_main);
        let name = derive_worktree_label(&raw_path, &agent);
        let short_head = if self.head.len() > 7 {
            self.head[..7].to_string()
        } else {
            self.head.clone()
        };

        Some(WorktreeInfo {
            path: raw_path.clone(),
            raw_path,
            name,
            agent,
            head: self.head,
            short_head,
            branch: self.branch,
            is_main,
            is_detached: self.is_detached,
            is_bare: self.is_bare,
            is_locked: self.is_locked,
            lock_reason: self.lock_reason,
            is_prunable: self.is_prunable,
            prune_reason: self.prune_reason,
            exists: true,
            change_count: 0,
            is_dirty: false,
            ahead_of_main: 0,
            is_merged_into_main: false,
            main_branch: None,
        })
    }
}

/// 解析 `git worktree list --porcelain -z` 的 NUL 分隔输出。
pub fn parse_worktree_list_porcelain_z(bytes: &[u8]) -> Vec<WorktreeInfo> {
    let mut worktrees = Vec::new();
    let mut current: Option<StanzaBuilder> = None;

    for raw_part in bytes.split(|&b| b == 0) {
        if raw_part.is_empty() {
            if let Some(stanza) = current.take() {
                if let Some(wt) = stanza.build(worktrees.is_empty()) {
                    worktrees.push(wt);
                }
            }
            continue;
        }

        let token = String::from_utf8_lossy(raw_part);
        let stanza = current.get_or_insert_with(StanzaBuilder::default);

        if let Some(path) = token.strip_prefix("worktree ") {
            stanza.raw_path = Some(path.to_string());
        } else if let Some(head) = token.strip_prefix("HEAD ") {
            stanza.head = head.trim().to_string();
        } else if let Some(branch_ref) = token.strip_prefix("branch ") {
            let short = branch_ref
                .trim()
                .strip_prefix("refs/heads/")
                .unwrap_or(branch_ref.trim())
                .to_string();
            if !short.is_empty() {
                stanza.branch = Some(short);
            }
        } else if token == "detached" {
            stanza.is_detached = true;
        } else if token == "bare" {
            stanza.is_bare = true;
        } else if token == "locked" {
            stanza.is_locked = true;
        } else if let Some(reason) = token.strip_prefix("locked ") {
            stanza.is_locked = true;
            let trimmed = reason.trim();
            if !trimmed.is_empty() {
                stanza.lock_reason = Some(trimmed.to_string());
            }
        } else if token == "prunable" {
            stanza.is_prunable = true;
        } else if let Some(reason) = token.strip_prefix("prunable ") {
            stanza.is_prunable = true;
            let trimmed = reason.trim();
            if !trimmed.is_empty() {
                stanza.prune_reason = Some(trimmed.to_string());
            }
        }
    }

    if let Some(stanza) = current.take() {
        if let Some(wt) = stanza.build(worktrees.is_empty()) {
            worktrees.push(wt);
        }
    }

    worktrees
}

/// 统计 `git status --porcelain=v1 -z -uall` 字节流中的有效变更条目数，正确跳过 `R`/`C` 附加的旧路径。
pub fn count_porcelain_v1_z_changes(bytes: &[u8]) -> u32 {
    let parts: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    let mut count = 0u32;
    let mut i = 0;

    while i < parts.len() {
        let raw = parts[i];
        i += 1;
        if raw.is_empty() {
            continue;
        }
        count = count.saturating_add(1);

        if raw.len() >= 2
            && (matches!(raw[0], b'R' | b'C') || matches!(raw[1], b'R' | b'C'))
            && i < parts.len()
        {
            i += 1;
        }
    }

    count
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_multi_agent_worktrees_and_derives_codex_session_labels() {
        let payload = [
            "worktree /Users/dev/Documents/ExpenseTracke",
            "HEAD 1b7af623b518106adedc7a7edcb0aee41bd3b7fe",
            "branch refs/heads/feat",
            "",
            "worktree /Users/dev/.codex/worktrees/4192/ExpenseTracke",
            "HEAD 268424b1f62d56693c0db2490fd298f22cb05acd",
            "detached",
            "",
            "worktree /Users/dev/.gemini/antigravity/worktrees/ExpenseTracke/credit_account_installment",
            "HEAD 1b7af623b518106adedc7a7edcb0aee41bd3b7fe",
            "branch refs/heads/credit_account_installment",
            "locked agent task in progress",
            "",
            "worktree /Users/dev/.claude/worktrees/fix-sync",
            "HEAD 9999999999999999999999999999999999999999",
            "branch refs/heads/fix-sync",
            "prunable gitdir file points to non-existent location",
            "",
            "worktree /Users/dev/.cursor/worktrees/review-diff",
            "HEAD 8888888888888888888888888888888888888888",
            "detached",
            "",
        ];
        let mut raw = Vec::new();
        for item in payload {
            raw.extend_from_slice(item.as_bytes());
            raw.push(0);
        }

        let parsed = parse_worktree_list_porcelain_z(&raw);
        assert_eq!(parsed.len(), 5);

        assert!(parsed[0].is_main);
        assert_eq!(parsed[0].agent, "main");
        assert_eq!(parsed[0].name, "ExpenseTracke");
        assert_eq!(parsed[0].branch.as_deref(), Some("feat"));

        assert!(!parsed[1].is_main);
        assert_eq!(parsed[1].agent, "codex");
        assert_eq!(parsed[1].name, "4192");
        assert!(parsed[1].is_detached);
        assert_eq!(parsed[1].branch, None);
        assert_eq!(parsed[1].short_head, "268424b");

        assert_eq!(parsed[2].agent, "antigravity");
        assert_eq!(parsed[2].name, "credit_account_installment");
        assert_eq!(parsed[2].branch.as_deref(), Some("credit_account_installment"));
        assert!(parsed[2].is_locked);
        assert_eq!(
            parsed[2].lock_reason.as_deref(),
            Some("agent task in progress")
        );

        assert_eq!(parsed[3].agent, "claude");
        assert_eq!(parsed[3].name, "fix-sync");
        assert!(parsed[3].is_prunable);
        assert_eq!(
            parsed[3].prune_reason.as_deref(),
            Some("gitdir file points to non-existent location")
        );

        assert_eq!(parsed[4].agent, "cursor");
        assert_eq!(parsed[4].name, "review-diff");
        assert!(parsed[4].is_detached);
    }

    #[test]
    fn counts_porcelain_v1_z_changes_skipping_rename_orig_paths() {
        let mut raw = Vec::new();
        for token in [
            " M src/核心模块.rs",
            "R  src/新名称.ts",
            "src/旧名称.ts",
            "?? notes/草稿.md",
        ] {
            raw.extend_from_slice(token.as_bytes());
            raw.push(0);
        }
        assert_eq!(count_porcelain_v1_z_changes(&raw), 3);
        assert_eq!(count_porcelain_v1_z_changes(b""), 0);
    }
}
