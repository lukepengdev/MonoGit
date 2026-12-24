use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashEntry {
    pub index: u32,
    pub reference: String,
    pub hash: String,
    pub short_hash: String,
    pub message: String,
    pub branch: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashFileChange {
    pub path: String,
    pub orig_path: Option<String>,
    pub status: String,
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
    pub is_untracked: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StashPushMode {
    All,
    KeepIndex,
    Staged,
}

impl StashPushMode {
    pub fn parse(raw: Option<&str>) -> Option<Self> {
        match raw.map(str::trim) {
            None | Some("") | Some("all") => Some(Self::All),
            Some("keep-index") => Some(Self::KeepIndex),
            Some("staged") => Some(Self::Staged),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashApplyResult {
    pub reference: String,
    pub conflicts: bool,
    pub dropped: bool,
    pub summary: String,
}

/// 严格校验储藏引用格式（如 `stash@{0}`），防止注入非法参数。
pub fn validate_stash_ref(reference: &str) -> bool {
    let trimmed = reference.trim();
    let Some(inner) = trimmed
        .strip_prefix("stash@{")
        .and_then(|s| s.strip_suffix('}'))
    else {
        return false;
    };
    !inner.is_empty() && inner.bytes().all(|b| b.is_ascii_digit())
}

fn parse_stash_subject(raw_subject: &str) -> (String, String) {
    let trimmed = raw_subject.trim();
    for prefix in ["WIP on ", "On "] {
        if let Some(after_prefix) = trimmed.strip_prefix(prefix) {
            if let Some((branch_part, rest)) = after_prefix.split_once(':') {
                let branch = branch_part.trim().to_string();
                let msg = rest.trim();
                let display_msg = if msg.is_empty() {
                    trimmed.to_string()
                } else {
                    msg.to_string()
                };
                return (branch, display_msg);
            }
        }
    }
    (String::new(), trimmed.to_string())
}

/// 解析 `git stash list --format=%gd%x1f%H%x1f%h%x1f%at%x1f%gs%x1e` 输出。
pub fn parse_stash_list(raw: &str) -> Vec<StashEntry> {
    let mut entries = Vec::new();

    for raw_record in raw.split('\x1e') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.trim().is_empty() {
            continue;
        }

        let fields: Vec<&str> = record.split('\x1f').collect();
        if fields.len() < 5 {
            continue;
        }

        let reference = fields[0].trim().to_string();
        if !validate_stash_ref(&reference) {
            continue;
        }
        let index = reference
            .strip_prefix("stash@{")
            .and_then(|s| s.strip_suffix('}'))
            .and_then(|n| n.parse::<u32>().ok())
            .unwrap_or(0);
        let hash = fields[1].trim().to_string();
        let short_hash = fields[2].trim().to_string();
        let created_at = fields[3].trim().parse::<i64>().unwrap_or(0);
        let raw_subject = fields[4..].join("\x1f");
        let (branch, message) = parse_stash_subject(&raw_subject);

        entries.push(StashEntry {
            index,
            reference,
            hash,
            short_hash,
            message,
            branch,
            created_at,
        });
    }

    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_stash_references() {
        assert!(validate_stash_ref("stash@{0}"));
        assert!(validate_stash_ref("stash@{12}"));
        assert!(!validate_stash_ref("stash@{}"));
        assert!(!validate_stash_ref("stash@{abc}"));
        assert!(!validate_stash_ref("--all"));
        assert!(!validate_stash_ref("HEAD"));
    }

    #[test]
    fn parses_stash_push_modes() {
        assert_eq!(StashPushMode::parse(None), Some(StashPushMode::All));
        assert_eq!(StashPushMode::parse(Some("")), Some(StashPushMode::All));
        assert_eq!(StashPushMode::parse(Some("all")), Some(StashPushMode::All));
        assert_eq!(
            StashPushMode::parse(Some("keep-index")),
            Some(StashPushMode::KeepIndex)
        );
        assert_eq!(
            StashPushMode::parse(Some("staged")),
            Some(StashPushMode::Staged)
        );
        assert_eq!(StashPushMode::parse(Some("invalid")), None);
    }

    #[test]
    fn parses_stash_list_entries() {
        let raw = concat!(
            "stash@{0}\x1f1111111111111111111111111111111111111111\x1f1111111\x1f1760000200\x1fOn feat/m2: 暂存局部调整\x1e\n",
            "stash@{1}\x1f2222222222222222222222222222222222222222\x1f2222222\x1f1760000100\x1fWIP on main: e9e6fd3 init repo\x1e\n"
        );
        let entries = parse_stash_list(raw);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].index, 0);
        assert_eq!(entries[0].reference, "stash@{0}");
        assert_eq!(
            entries[0].hash,
            "1111111111111111111111111111111111111111"
        );
        assert_eq!(entries[0].short_hash, "1111111");
        assert_eq!(entries[0].branch, "feat/m2");
        assert_eq!(entries[0].message, "暂存局部调整");
        assert_eq!(entries[0].created_at, 1760000200);

        assert_eq!(entries[1].index, 1);
        assert_eq!(entries[1].short_hash, "2222222");
        assert_eq!(entries[1].branch, "main");
        assert_eq!(entries[1].message, "e9e6fd3 init repo");
    }
}
