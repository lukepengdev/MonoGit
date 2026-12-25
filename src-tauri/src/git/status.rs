use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::git::commit_ops::{HeadCommitInfo, InProgressOperation};
use crate::git::diff::MAX_DIFF_BYTES;

pub const MAX_UNTRACKED_STAT_FILES: usize = 256;
pub const MAX_UNTRACKED_STAT_TOTAL_BYTES: u64 = 16 * 1024 * 1024;
const BINARY_PROBE_LEN: usize = 8192;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusFile {
    pub path: String,
    pub orig_path: Option<String>,
    pub status: String,
    pub staged: bool,
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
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
            additions: None,
            deletions: None,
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

/// 按文件路径回填 `--numstat` 统计的增删行数（跳过未跟踪与冲突条目）。
pub fn merge_status_numstat(
    files: &mut [StatusFile],
    stats: &HashMap<String, (Option<u32>, Option<u32>)>,
) {
    for file in files {
        if file.status == "?" || file.status == "U" {
            continue;
        }
        if let Some(&(additions, deletions)) = stats.get(&file.path) {
            file.additions = additions;
            file.deletions = deletions;
        }
    }
}

/// 流式统计未跟踪文件行数与读取字节数；遇到二进制空字节、超限或非普通文件返回 None。
pub fn count_untracked_file_lines(path: &Path) -> (Option<u32>, u64) {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return (None, 0);
    };
    if meta.file_type().is_symlink() {
        return (Some(1), 0);
    }
    if !meta.is_file() {
        return (None, 0);
    }
    let len = meta.len();
    if len == 0 {
        return (Some(0), 0);
    }
    if len > MAX_DIFF_BYTES as u64 {
        return (None, 0);
    }

    let Ok(mut file) = File::open(path) else {
        return (None, 0);
    };

    let mut buf = [0u8; BINARY_PROBE_LEN];
    let mut total_read: u64 = 0;
    let mut newlines: u64 = 0;
    let mut last_byte: Option<u8> = None;

    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let next_total = total_read.saturating_add(n as u64);
                if next_total > MAX_DIFF_BYTES as u64 {
                    return (None, next_total);
                }
                if total_read < BINARY_PROBE_LEN as u64 {
                    let probe_end = (BINARY_PROBE_LEN as u64 - total_read).min(n as u64) as usize;
                    if buf[..probe_end].contains(&0) {
                        return (None, next_total);
                    }
                }
                newlines += buf[..n].iter().filter(|&&b| b == b'\n').count() as u64;
                last_byte = Some(buf[n - 1]);
                total_read = next_total;
            }
            Err(_) => return (None, total_read),
        }
    }

    if total_read == 0 {
        return (Some(0), 0);
    }

    let lines = newlines + u64::from(last_byte != Some(b'\n'));
    (Some(lines.min(u32::MAX as u64) as u32), total_read)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeMetaEntry {
    pub stamp: Option<String>,
    pub untracked_additions: Option<u32>,
}

/// 批量采集工作区文件戳与受预算保护的未跟踪文件行数（entries: `(rel_path, need_stamp, is_untracked)`）。
pub fn collect_worktree_metadata(
    repo_path: &Path,
    entries: &[(String, bool, bool)],
) -> Vec<WorktreeMetaEntry> {
    let mut results = Vec::with_capacity(entries.len());
    let mut untracked_files: usize = 0;
    let mut untracked_bytes: u64 = 0;

    for (rel_path, need_stamp, is_untracked) in entries {
        let full_path = repo_path.join(rel_path);
        let stamp = if *need_stamp {
            worktree_stamp(&full_path)
        } else {
            None
        };

        let untracked_additions = if *is_untracked
            && untracked_files < MAX_UNTRACKED_STAT_FILES
            && untracked_bytes < MAX_UNTRACKED_STAT_TOTAL_BYTES
        {
            untracked_files += 1;
            let (lines, bytes_read) = count_untracked_file_lines(&full_path);
            untracked_bytes = untracked_bytes.saturating_add(bytes_read);
            lines
        } else {
            None
        };

        results.push(WorktreeMetaEntry {
            stamp,
            untracked_additions,
        });
    }

    results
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
    pub in_progress_op: Option<InProgressOperation>,
    pub head_commit: Option<HeadCommitInfo>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub staged: Vec<StatusFile>,
    pub unstaged: Vec<StatusFile>,
}

pub const REPO_ERR_TAG_PREFIX: &str = "[[MONOGIT_REPO_ERR:";
pub const REPO_ERR_TAG_SUFFIX: &str = "]]";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RepoErrorKind {
    Missing,
    NotGit,
    Other,
}

impl RepoErrorKind {
    pub fn as_tag(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::NotGit => "not-git",
            Self::Other => "other",
        }
    }
}

pub fn encode_repo_error(kind: RepoErrorKind, message: &str) -> String {
    format!(
        "{REPO_ERR_TAG_PREFIX}{}{REPO_ERR_TAG_SUFFIX}{message}",
        kind.as_tag()
    )
}

/// 总览台与仓库标签使用的轻量仓库状态摘要；单仓失败时以 error / error_kind 字段返回，不影响同批其他仓库。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoStatusSummary {
    pub path: String,
    pub branch: Option<String>,
    pub is_detached: bool,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub change_count: u32,
    pub last_commit_at: Option<i64>,
    pub has_remote: bool,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<RepoErrorKind>,
}

impl RepoStatusSummary {
    pub fn failed_with_kind(path: &str, error: String, kind: RepoErrorKind) -> Self {
        Self {
            path: path.to_string(),
            branch: None,
            is_detached: false,
            upstream: None,
            ahead: 0,
            behind: 0,
            change_count: 0,
            last_commit_at: None,
            has_remote: false,
            error: Some(error),
            error_kind: Some(kind),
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
        'T' => "M".to_string(),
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

    let mut parts = bytes.split(|&b| b == 0);
    while let Some(raw) = parts.next() {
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

        let has_orig_path = entry.starts_with("2 ");
        if has_orig_path || entry.starts_with("1 ") {
            // 1/2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> [<Xscore>] <path>[\0<origPath>]
            let field_count = if has_orig_path { 10 } else { 9 };
            let fields: Vec<&str> = entry.splitn(field_count, ' ').collect();
            let orig_path = if has_orig_path {
                parts
                    .next()
                    .filter(|path| !path.is_empty())
                    .map(|path| String::from_utf8_lossy(path).into_owned())
            } else {
                None
            };

            if fields.len() == field_count {
                let mut xy = fields[1].chars();
                let x = xy.next().unwrap_or('.');
                let y = xy.next().unwrap_or('.');
                let path = fields[field_count - 1];
                let (head_oid, index_oid) = (fields[6], fields[7]);

                if x != '.' {
                    staged.push(
                        StatusFile::new(path.to_string(), orig_path, normalize_status_char(x), true)
                            .with_oids(head_oid, index_oid),
                    );
                }
                if y != '.' {
                    unstaged.push(
                        StatusFile::new(path.to_string(), None, normalize_status_char(y), false)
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
        in_progress_op: None,
        head_commit: None,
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
    fn preserves_special_paths_and_only_attaches_the_copy_source_to_the_index() {
        let raw = b"2 CT N... 100644 100644 120000 abc def C100  new name\0? original\0? next\0";
        let status = parse_porcelain_v2_z(raw);
        assert_eq!(status.staged[0].path, " new name");
        assert_eq!(status.staged[0].orig_path.as_deref(), Some("? original"));
        assert_eq!(status.staged[0].status, "C");
        assert_eq!(status.unstaged[0].path, " new name");
        assert_eq!(status.unstaged[0].orig_path, None);
        assert_eq!(status.unstaged[0].status, "M");
        assert_eq!(status.unstaged[1].path, "next");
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

    #[test]
    fn counts_untracked_file_lines_across_text_binary_size_and_special_entries() {
        let dir = tempfile::tempdir().unwrap();

        let empty = dir.path().join("empty.txt");
        std::fs::write(&empty, b"").unwrap();
        assert_eq!(count_untracked_file_lines(&empty), (Some(0), 0));

        let lf = dir.path().join("lf.txt");
        std::fs::write(&lf, b"line1\nline2\n").unwrap();
        assert_eq!(count_untracked_file_lines(&lf), (Some(2), 12));

        let crlf = dir.path().join("crlf.txt");
        std::fs::write(&crlf, b"a\r\nb\r\n").unwrap();
        assert_eq!(count_untracked_file_lines(&crlf), (Some(2), 6));

        let no_eol = dir.path().join("no_eol.txt");
        std::fs::write(&no_eol, b"first\nsecond").unwrap();
        assert_eq!(count_untracked_file_lines(&no_eol), (Some(2), 12));

        let bin = dir.path().join("bin.dat");
        std::fs::write(&bin, b"PNG\x00data").unwrap();
        assert_eq!(count_untracked_file_lines(&bin).0, None);

        let too_large = dir.path().join("huge.txt");
        std::fs::write(&too_large, vec![b'a'; MAX_DIFF_BYTES + 1]).unwrap();
        assert_eq!(count_untracked_file_lines(&too_large), (None, 0));

        let sub_dir = dir.path().join("subdir");
        std::fs::create_dir(&sub_dir).unwrap();
        assert_eq!(count_untracked_file_lines(&sub_dir), (None, 0));
        assert_eq!(count_untracked_file_lines(&dir.path().join("missing.txt")), (None, 0));

        #[cfg(unix)]
        {
            let link = dir.path().join("link.txt");
            std::os::unix::fs::symlink(&lf, &link).unwrap();
            assert_eq!(count_untracked_file_lines(&link), (Some(1), 0));
        }
    }

    #[test]
    fn merges_numstat_into_status_files_including_binary_reset() {
        let mut files = vec![
            StatusFile::new("src/a.rs".to_string(), None, "M".to_string(), true),
            StatusFile::new("assets/logo.png".to_string(), None, "M".to_string(), false),
            StatusFile::new("notes/todo.txt".to_string(), None, "?".to_string(), false),
        ];
        files[1].additions = Some(3);
        files[1].deletions = Some(1);

        let mut stats = HashMap::new();
        stats.insert("src/a.rs".to_string(), (Some(12), Some(4)));
        stats.insert("assets/logo.png".to_string(), (None, None));
        stats.insert("notes/todo.txt".to_string(), (Some(99), Some(0)));

        merge_status_numstat(&mut files, &stats);

        assert_eq!(files[0].additions, Some(12));
        assert_eq!(files[0].deletions, Some(4));
        assert_eq!(files[1].additions, None);
        assert_eq!(files[1].deletions, None);
        assert_eq!(files[2].additions, None);
        assert_eq!(files[2].deletions, None);
    }
}
