use std::collections::HashSet;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusFile {
    pub path: String,
    pub orig_path: Option<String>,
    pub status: String,
    pub staged: bool,
    /// HEAD / 暂存区对象哈希与工作区文件戳：供前端图片预览按内容缓存，避免无关刷新重复读取
    pub head_oid: Option<String>,
    pub index_oid: Option<String>,
    pub worktree_stamp: Option<String>,
}

impl StatusFile {
    fn new(path: String, orig_path: Option<String>, status: String, staged: bool) -> Self {
        Self {
            path,
            orig_path,
            status,
            staged,
            head_oid: None,
            index_oid: None,
            worktree_stamp: None,
        }
    }

    fn with_oids(mut self, head_oid: &str, index_oid: &str) -> Self {
        self.head_oid = Some(head_oid.to_string());
        self.index_oid = Some(index_oid.to_string());
        self
    }
}

/// 工作区文件戳（修改时间纳秒 + 字节数），文件不存在或非普通文件时返回 None。
pub fn worktree_stamp(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_nanos();
    Some(format!("{modified}-{}", meta.len()))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoStatus {
    pub branch: String,
    pub is_detached: bool,
    pub is_initial_commit: bool,
    pub is_merging: bool,
    pub merge_head: Option<String>,
    pub merge_message: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub staged: Vec<StatusFile>,
    pub unstaged: Vec<StatusFile>,
}

/// 总览台与仓库标签使用的轻量仓库状态摘要；单仓失败时以 error 字段返回，不影响同批其他仓库。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoStatusSummary {
    pub path: String,
    pub branch: Option<String>,
    pub is_detached: bool,
    pub ahead: u32,
    pub behind: u32,
    pub change_count: u32,
    pub last_commit_at: Option<i64>,
    pub has_remote: bool,
    pub error: Option<String>,
}

impl RepoStatusSummary {
    pub fn failed(path: &str, error: String) -> Self {
        Self {
            path: path.to_string(),
            branch: None,
            is_detached: false,
            ahead: 0,
            behind: 0,
            change_count: 0,
            last_commit_at: None,
            has_remote: false,
            error: Some(error),
        }
    }
}

/// 统计变更文件数：同一路径同时存在暂存与未暂存改动时只计一次。
pub fn count_changed_paths(status: &RepoStatus) -> u32 {
    let unique: HashSet<&str> = status
        .staged
        .iter()
        .chain(status.unstaged.iter())
        .map(|file| file.path.as_str())
        .collect();
    unique.len() as u32
}

/// 解析 `git log -1 --format=%ct%x1f%h` 输出为（提交时间戳, 短哈希）。
pub fn parse_last_commit_line(raw: &str) -> (Option<i64>, Option<String>) {
    let mut parts = raw.trim().splitn(2, '\u{1f}');
    let timestamp = parts
        .next()
        .and_then(|value| value.trim().parse::<i64>().ok())
        .filter(|value| *value > 0);
    let short_hash = parts
        .next()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    (timestamp, short_hash)
}

fn normalize_status_char(ch: char) -> String {
    match ch {
        'M' | 'T' => "M".to_string(),
        'A' => "A".to_string(),
        'D' => "D".to_string(),
        'R' => "R".to_string(),
        'C' => "C".to_string(),
        'U' => "U".to_string(),
        '?' => "?".to_string(),
        other => other.to_string(),
    }
}

/// 解析 `git status --porcelain=v2 --branch -z -uall` 字节输出。
/// 严格按 NUL 分隔消费重命名/复制条目紧随其后的原路径，天然支持中文与特殊字符路径。
pub fn parse_porcelain_v2_z(bytes: &[u8]) -> RepoStatus {
    let mut branch = String::new();
    let mut is_detached = false;
    let mut is_initial_commit = false;
    let mut upstream: Option<String> = None;
    let mut ahead: u32 = 0;
    let mut behind: u32 = 0;
    let mut staged: Vec<StatusFile> = Vec::new();
    let mut unstaged: Vec<StatusFile> = Vec::new();

    let parts: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    let mut i = 0;

    while i < parts.len() {
        let raw = parts[i];
        i += 1;
        if raw.is_empty() {
            continue;
        }

        let entry = String::from_utf8_lossy(raw);

        if let Some(rest) = entry.strip_prefix("# ") {
            if rest == "branch.oid (initial)" {
                is_initial_commit = true;
            } else if let Some(head) = rest.strip_prefix("branch.head ") {
                if head == "(detached)" {
                    is_detached = true;
                } else {
                    branch = head.to_string();
                }
            } else if let Some(up) = rest.strip_prefix("branch.upstream ") {
                if !up.is_empty() {
                    upstream = Some(up.to_string());
                }
            } else if let Some(ab) = rest.strip_prefix("branch.ab ") {
                for token in ab.split_whitespace() {
                    if let Some(plus) = token.strip_prefix('+') {
                        ahead = plus.parse::<u32>().unwrap_or(0);
                    } else if let Some(minus) = token.strip_prefix('-') {
                        behind = minus.parse::<u32>().unwrap_or(0);
                    }
                }
            }
            continue;
        }

        if entry.starts_with("1 ") {
            // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
            let fields: Vec<&str> = entry.splitn(9, ' ').collect();
            if fields.len() == 9 {
                let mut xy = fields[1].chars();
                let x = xy.next().unwrap_or('.');
                let y = xy.next().unwrap_or('.');
                let path = fields[8].to_string();
                let (head_oid, index_oid) = (fields[6], fields[7]);

                if x != '.' {
                    staged.push(
                        StatusFile::new(path.clone(), None, normalize_status_char(x), true)
                            .with_oids(head_oid, index_oid),
                    );
                }
                if y != '.' {
                    unstaged.push(
                        StatusFile::new(path, None, normalize_status_char(y), false)
                            .with_oids(head_oid, index_oid),
                    );
                }
            }
            continue;
        }

        if entry.starts_with("2 ") {
            // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\0<origPath>
            let fields: Vec<&str> = entry.splitn(10, ' ').collect();
            let orig_path = if i < parts.len() && !parts[i].is_empty() {
                let orig = String::from_utf8_lossy(parts[i]).into_owned();
                i += 1;
                Some(orig)
            } else {
                None
            };

            if fields.len() == 10 {
                let mut xy = fields[1].chars();
                let x = xy.next().unwrap_or('.');
                let y = xy.next().unwrap_or('.');
                let path = fields[9].to_string();
                let (head_oid, index_oid) = (fields[6], fields[7]);

                if x != '.' {
                    staged.push(
                        StatusFile::new(path.clone(), orig_path, normalize_status_char(x), true)
                            .with_oids(head_oid, index_oid),
                    );
                }
                if y != '.' {
                    unstaged.push(
                        StatusFile::new(path, None, normalize_status_char(y), false)
                            .with_oids(head_oid, index_oid),
                    );
                }
            }
            continue;
        }

        if entry.starts_with("u ") {
            // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
            let fields: Vec<&str> = entry.splitn(11, ' ').collect();
            if fields.len() == 11 {
                unstaged.push(StatusFile::new(
                    fields[10].to_string(),
                    None,
                    "U".to_string(),
                    false,
                ));
            }
            continue;
        }

        if let Some(path) = entry.strip_prefix("? ") {
            unstaged.push(StatusFile::new(
                path.to_string(),
                None,
                "?".to_string(),
                false,
            ));
        }
    }

    staged.sort_by(|a, b| a.path.cmp(&b.path).then_with(|| a.status.cmp(&b.status)));
    unstaged.sort_by(|a, b| a.path.cmp(&b.path).then_with(|| a.status.cmp(&b.status)));

    RepoStatus {
        branch,
        is_detached,
        is_initial_commit,
        is_merging: false,
        merge_head: None,
        merge_message: None,
        upstream,
        ahead,
        behind,
        staged,
        unstaged,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_initial_branch_dual_changes_rename_conflict_and_chinese_paths() {
        let records = [
            "# branch.oid (initial)",
            "# branch.head main",
            "# branch.upstream origin/main",
            "# branch.ab +2 -1",
            "1 MM N... 100644 100644 100644 abcdef0 1234567 src/文档 说明.md",
            "2 R. N... 100644 100644 100644 abcdef0 1234567 R100 src/新名字.ts",
            "src/旧名字.ts",
            "u UU N... 100644 100644 100644 100644 aaa bbb ccc src/conflict.rs",
            "? notes/草稿.txt",
        ];
        let mut raw = Vec::new();
        for rec in records {
            raw.extend_from_slice(rec.as_bytes());
            raw.push(0);
        }

        let status = parse_porcelain_v2_z(&raw);
        assert_eq!(status.branch, "main");
        assert!(!status.is_detached);
        assert!(status.is_initial_commit);
        assert_eq!(status.upstream.as_deref(), Some("origin/main"));
        assert_eq!(status.ahead, 2);
        assert_eq!(status.behind, 1);

        assert_eq!(status.staged.len(), 2);
        assert_eq!(status.staged[0].path, "src/文档 说明.md");
        assert_eq!(status.staged[0].status, "M");
        assert!(status.staged[0].staged);
        assert_eq!(status.staged[1].path, "src/新名字.ts");
        assert_eq!(status.staged[1].orig_path.as_deref(), Some("src/旧名字.ts"));
        assert_eq!(status.staged[1].status, "R");
        assert_eq!(status.staged[0].head_oid.as_deref(), Some("abcdef0"));
        assert_eq!(status.staged[0].index_oid.as_deref(), Some("1234567"));
        assert_eq!(status.staged[1].index_oid.as_deref(), Some("1234567"));

        assert_eq!(status.unstaged.len(), 3);
        assert_eq!(status.unstaged[0].path, "notes/草稿.txt");
        assert_eq!(status.unstaged[0].status, "?");
        assert_eq!(status.unstaged[1].path, "src/conflict.rs");
        assert_eq!(status.unstaged[1].status, "U");
        assert_eq!(status.unstaged[2].path, "src/文档 说明.md");
        assert_eq!(status.unstaged[2].status, "M");
        assert!(!status.unstaged[2].staged);
        assert_eq!(status.unstaged[2].index_oid.as_deref(), Some("1234567"));
        assert_eq!(status.unstaged[0].index_oid, None);
        assert_eq!(status.unstaged[1].head_oid, None);
        assert!(status.unstaged.iter().all(|f| f.worktree_stamp.is_none()));
    }

    #[test]
    fn worktree_stamp_tracks_file_content_changes() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("icon.png");
        assert_eq!(worktree_stamp(&file), None);
        std::fs::write(&file, b"one").unwrap();
        let first = worktree_stamp(&file).unwrap();
        std::fs::write(&file, b"three").unwrap();
        let second = worktree_stamp(&file).unwrap();
        assert_ne!(first, second);
        assert!(second.ends_with("-5"));
        assert_eq!(worktree_stamp(dir.path()), None);
    }

    #[test]
    fn counts_each_changed_path_once() {
        let records = [
            "# branch.head main",
            "1 MM N... 100644 100644 100644 abcdef0 1234567 src/a.ts",
            "1 .M N... 100644 100644 100644 abcdef0 1234567 src/b.ts",
            "? notes/草稿.txt",
        ];
        let mut raw = Vec::new();
        for rec in records {
            raw.extend_from_slice(rec.as_bytes());
            raw.push(0);
        }
        let status = parse_porcelain_v2_z(&raw);
        assert_eq!(status.staged.len() + status.unstaged.len(), 4);
        assert_eq!(count_changed_paths(&status), 3);
        assert_eq!(count_changed_paths(&parse_porcelain_v2_z(b"")), 0);
    }

    #[test]
    fn parses_last_commit_line_and_rejects_empty_output() {
        assert_eq!(
            parse_last_commit_line("1766448000\u{1f}a8c1651\n"),
            (Some(1_766_448_000), Some("a8c1651".to_string()))
        );
        assert_eq!(parse_last_commit_line(""), (None, None));
        assert_eq!(parse_last_commit_line("oops"), (None, None));
    }

    #[test]
    fn parses_detached_head() {
        let raw = b"# branch.oid 1234567890\0# branch.head (detached)\0";
        let status = parse_porcelain_v2_z(raw);
        assert!(status.is_detached);
        assert_eq!(status.branch, "");
    }
}
