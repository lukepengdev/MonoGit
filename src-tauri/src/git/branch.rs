use serde::Serialize;

use crate::git::log::validate_commit_hash;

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

#[cfg(test)]
mod tests {
    use super::*;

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
}
