use std::collections::{HashMap, HashSet};

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitRef {
    pub name: String,
    pub kind: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitSummary {
    pub hash: String,
    pub short_hash: String,
    pub parents: Vec<String>,
    pub author_name: String,
    pub author_email: String,
    pub authored_at: i64,
    pub subject: String,
    pub body: String,
    pub refs: Vec<CommitRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature_signer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitLogPage {
    pub commits: Vec<CommitSummary>,
    pub has_more: bool,
    pub next_skip: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitFileChange {
    pub path: String,
    pub orig_path: Option<String>,
    pub status: String,
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogSearchMode {
    All,
    Subject,
    Author,
    Path,
    Pickaxe,
}

impl LogSearchMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "" | "all" => Some(Self::All),
            "subject" => Some(Self::Subject),
            "author" => Some(Self::Author),
            "path" => Some(Self::Path),
            "pickaxe" => Some(Self::Pickaxe),
            _ => None,
        }
    }
}

/// 将用户输入的路径检索词构造为安全的 Git 忽略大小写 pathspec，防止 pathspec magic 注入。
pub fn build_path_search_spec(query: &str) -> Option<String> {
    let trimmed = query.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    if trimmed.contains('*') || trimmed.contains('?') {
        if trimmed.starts_with(':') {
            return Some(format!(":(icase,literal){trimmed}"));
        }
        return Some(format!(":(icase){trimmed}"));
    }
    let mut escaped = String::with_capacity(trimmed.len() + 4);
    for ch in trimmed.chars() {
        match ch {
            '\\' | '[' | ']' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            _ => escaped.push(ch),
        }
    }
    Some(format!(":(icase)*{escaped}*"))
}

/// 校验提交哈希仅包含合法十六进制字符，防止选项注入。
pub fn validate_commit_hash(hash: &str) -> bool {
    let trimmed = hash.trim();
    !trimmed.is_empty()
        && trimmed.len() >= 4
        && trimmed.len() <= 64
        && trimmed.bytes().all(|b| b.is_ascii_hexdigit())
}

/// 解析 `git log --decorate=full` 的 `%D` 引用标签，完整保留含斜杠的分支名（如 `feat/m2`）。
pub fn parse_decorate_refs(raw: &str) -> Vec<CommitRef> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let mut refs = Vec::new();
    for part in trimmed.split(", ") {
        let token = part.trim();
        if token.is_empty() {
            continue;
        }

        if let Some(target) = token.strip_prefix("HEAD -> ") {
            let name = target
                .strip_prefix("refs/heads/")
                .unwrap_or(target)
                .to_string();
            if !name.is_empty() {
                refs.push(CommitRef {
                    name,
                    kind: "head".to_string(),
                });
            }
            continue;
        }

        if token == "HEAD" {
            refs.push(CommitRef {
                name: "HEAD".to_string(),
                kind: "head".to_string(),
            });
            continue;
        }

        if let Some(tag_target) = token.strip_prefix("tag: ") {
            let name = tag_target
                .strip_prefix("refs/tags/")
                .unwrap_or(tag_target)
                .to_string();
            if !name.is_empty() {
                refs.push(CommitRef {
                    name,
                    kind: "tag".to_string(),
                });
            }
            continue;
        }

        if let Some(tag_name) = token.strip_prefix("refs/tags/") {
            if !tag_name.is_empty() {
                refs.push(CommitRef {
                    name: tag_name.to_string(),
                    kind: "tag".to_string(),
                });
            }
            continue;
        }

        if token == "refs/stash" {
            continue;
        }

        if let Some(local) = token.strip_prefix("refs/heads/") {
            if !local.is_empty() {
                refs.push(CommitRef {
                    name: local.to_string(),
                    kind: "local".to_string(),
                });
            }
            continue;
        }

        if let Some(remote) = token.strip_prefix("refs/remotes/") {
            if remote.ends_with("/HEAD") || remote == "HEAD" {
                continue;
            }
            if !remote.is_empty() {
                refs.push(CommitRef {
                    name: remote.to_string(),
                    kind: "remote".to_string(),
                });
            }
            continue;
        }

        if !token.ends_with("/HEAD") {
            refs.push(CommitRef {
                name: token.to_string(),
                kind: "local".to_string(),
            });
        }
    }

    refs
}

/// 归一化 `git log` 的 `%G?` 签名校验码；未签名（`N` 或空）返回 `None`。
pub fn normalize_signature_status(code: &str) -> Option<String> {
    match code.trim() {
        "G" => Some("good".to_string()),
        "U" => Some("untrusted".to_string()),
        "B" => Some("bad".to_string()),
        "X" => Some("expired".to_string()),
        "Y" => Some("expired-key".to_string()),
        "R" => Some("revoked".to_string()),
        "E" => Some("no-key".to_string()),
        _ => None,
    }
}

/// 解析 `--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f%b%x1e` 输出。
pub fn parse_log_output(raw: &str) -> Vec<CommitSummary> {
    let mut commits = Vec::new();

    for raw_record in raw.split('\x1e') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.trim().is_empty() {
            continue;
        }

        let fields: Vec<&str> = record.split('\x1f').collect();
        if fields.len() < 9 {
            continue;
        }

        let hash = fields[0].trim().to_string();
        if hash.is_empty() {
            continue;
        }

        let short_hash = fields[1].trim().to_string();
        let parents: Vec<String> = fields[2]
            .split_whitespace()
            .filter(|p| !p.is_empty())
            .map(ToString::to_string)
            .collect();
        let author_name = fields[3].trim().to_string();
        let author_email = fields[4].trim().to_string();
        let authored_at = fields[5].trim().parse::<i64>().unwrap_or(0);
        let refs = parse_decorate_refs(fields[6]);
        let subject = fields[7].trim().to_string();
        let body = fields[8..].join("\x1f").trim_end().to_string();

        commits.push(CommitSummary {
            hash,
            short_hash,
            parents,
            author_name,
            author_email,
            authored_at,
            subject,
            body,
            refs,
            signature_status: None,
            signature_signer: None,
            signature_key: None,
        });
    }

    commits
}

/// 解析含 GPG/SSH 签名字段的 12 列格式：`%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%G?%x1f%GS%x1f%GK%x1f%s%x1f%b%x1e`。
pub fn parse_log_output_with_signature(raw: &str) -> Vec<CommitSummary> {
    let mut commits = Vec::new();

    for raw_record in raw.split('\x1e') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.trim().is_empty() {
            continue;
        }

        let fields: Vec<&str> = record.split('\x1f').collect();
        if fields.len() < 12 {
            continue;
        }

        let hash = fields[0].trim().to_string();
        if hash.is_empty() {
            continue;
        }

        let short_hash = fields[1].trim().to_string();
        let parents: Vec<String> = fields[2]
            .split_whitespace()
            .filter(|p| !p.is_empty())
            .map(ToString::to_string)
            .collect();
        let author_name = fields[3].trim().to_string();
        let author_email = fields[4].trim().to_string();
        let authored_at = fields[5].trim().parse::<i64>().unwrap_or(0);
        let refs = parse_decorate_refs(fields[6]);
        let signature_status = normalize_signature_status(fields[7]);
        let signature_signer = if signature_status.is_some() {
            let s = fields[8].trim();
            if s.is_empty() {
                None
            } else {
                Some(s.to_string())
            }
        } else {
            None
        };
        let signature_key = if signature_status.is_some() {
            let k = fields[9].trim();
            if k.is_empty() {
                None
            } else {
                Some(k.to_string())
            }
        } else {
            None
        };
        let subject = fields[10].trim().to_string();
        let body = fields[11..].join("\x1f").trim_end().to_string();

        commits.push(CommitSummary {
            hash,
            short_hash,
            parents,
            author_name,
            author_email,
            authored_at,
            subject,
            body,
            refs,
            signature_status,
            signature_signer,
            signature_key,
        });
    }

    commits
}

fn normalize_commit_file_status(raw: &str) -> String {
    match raw.chars().next() {
        Some('R') => "R".to_string(),
        Some('C') => "C".to_string(),
        Some('A') => "A".to_string(),
        Some('D') => "D".to_string(),
        Some('M') | Some('T') => "M".to_string(),
        Some('U') => "U".to_string(),
        Some(other) => other.to_string(),
        None => "M".to_string(),
    }
}

/// 解析 `git diff-tree --root -m --first-parent --no-commit-id --name-status -r -M -z <hash>` 字节输出。
pub fn parse_commit_files_z(bytes: &[u8]) -> Vec<CommitFileChange> {
    let parts: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    let mut files = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut i = 0;

    while i < parts.len() {
        let raw_status = parts[i];
        i += 1;
        if raw_status.is_empty() {
            continue;
        }

        let status_token = String::from_utf8_lossy(raw_status).trim().to_string();
        let status = normalize_commit_file_status(&status_token);

        if status == "R" || status == "C" {
            if i + 1 >= parts.len() {
                break;
            }
            let orig_path = String::from_utf8_lossy(parts[i]).into_owned();
            let path = String::from_utf8_lossy(parts[i + 1]).into_owned();
            i += 2;
            if !path.is_empty() && seen.insert((path.clone(), status.clone())) {
                files.push(CommitFileChange {
                    path,
                    orig_path: Some(orig_path),
                    status,
                    additions: None,
                    deletions: None,
                });
            }
        } else {
            if i >= parts.len() {
                break;
            }
            let path = String::from_utf8_lossy(parts[i]).into_owned();
            i += 1;
            if !path.is_empty() && seen.insert((path.clone(), status.clone())) {
                files.push(CommitFileChange {
                    path,
                    orig_path: None,
                    status,
                    additions: None,
                    deletions: None,
                });
            }
        }
    }

    files
}

/// 解析 `git diff-tree --root -m --first-parent --no-commit-id --numstat -r -M -z <hash>` 输出。
pub fn parse_numstat_z(bytes: &[u8]) -> HashMap<String, (Option<u32>, Option<u32>)> {
    let parts: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    let mut stats = HashMap::new();
    let mut i = 0;

    while i < parts.len() {
        let raw = parts[i];
        i += 1;
        if raw.is_empty() {
            continue;
        }

        let line = String::from_utf8_lossy(raw);
        let mut cols = line.splitn(3, '\t');
        let (Some(add_s), Some(del_s), Some(path_s)) = (cols.next(), cols.next(), cols.next())
        else {
            continue;
        };

        let additions = add_s.trim().parse::<u32>().ok();
        let deletions = del_s.trim().parse::<u32>().ok();

        let path = if path_s.is_empty() {
            if i + 1 >= parts.len() {
                break;
            }
            let new_path = String::from_utf8_lossy(parts[i + 1]).into_owned();
            i += 2;
            new_path
        } else {
            path_s.to_string()
        };

        if !path.is_empty() {
            stats.entry(path).or_insert((additions, deletions));
        }
    }

    stats
}

/// 按新文件路径回填 `--numstat` 统计的增删行数。
pub fn merge_numstat(
    files: &mut [CommitFileChange],
    stats: &HashMap<String, (Option<u32>, Option<u32>)>,
) {
    for file in files {
        if let Some(&(additions, deletions)) = stats.get(&file.path) {
            file.additions = additions;
            file.deletions = deletions;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_decorate_refs_preserving_slashed_names_and_ignoring_remote_head() {
        let refs = parse_decorate_refs(
            "HEAD -> refs/heads/feat/m2-graph, tag: refs/tags/v0.1.0, refs/remotes/origin/HEAD, refs/remotes/origin/main, refs/heads/dev, refs/stash",
        );
        assert_eq!(
            refs,
            vec![
                CommitRef {
                    name: "feat/m2-graph".to_string(),
                    kind: "head".to_string(),
                },
                CommitRef {
                    name: "v0.1.0".to_string(),
                    kind: "tag".to_string(),
                },
                CommitRef {
                    name: "origin/main".to_string(),
                    kind: "remote".to_string(),
                },
                CommitRef {
                    name: "dev".to_string(),
                    kind: "local".to_string(),
                },
            ]
        );
    }

    #[test]
    fn parses_log_output_with_multiline_bodies_and_multiple_parents() {
        let raw = concat!(
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1faaaaaaa\x1fbbbbbbb ccccccc\x1fAlice\x1falice@example.com\x1f1760000100\x1fHEAD -> refs/heads/main\x1fMerge branch 'feat/ui'\x1fLine 1\nLine 2\x1e\n",
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\x1fbbbbbbb\x1f\x1fBob\x1fbob@example.com\x1f1760000000\x1f\x1finit repo\x1f\x1e"
        );
        let commits = parse_log_output(raw);
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0].parents, vec!["bbbbbbb", "ccccccc"]);
        assert_eq!(commits[0].body, "Line 1\nLine 2");
        assert_eq!(commits[0].refs[0].name, "main");
        assert_eq!(commits[0].refs[0].kind, "head");
        assert!(commits[1].parents.is_empty());
        assert_eq!(commits[1].subject, "init repo");
    }

    #[test]
    fn parses_commit_files_z_with_renames_and_utf8_paths() {
        let records: [&[u8]; 7] = [
            b"A",
            "src/新建.ts".as_bytes(),
            b"R100",
            b"src/old.rs",
            b"src/new.rs",
            b"M",
            b"README.md",
        ];
        let mut raw = Vec::new();
        for rec in records {
            raw.extend_from_slice(rec);
            raw.push(0);
        }
        let files = parse_commit_files_z(&raw);
        assert_eq!(files.len(), 3);
        assert_eq!(files[0].path, "src/新建.ts");
        assert_eq!(files[0].status, "A");
        assert_eq!(files[1].status, "R");
        assert_eq!(files[1].orig_path.as_deref(), Some("src/old.rs"));
        assert_eq!(files[1].path, "src/new.rs");
        assert_eq!(files[2].status, "M");
        assert_eq!(files[2].path, "README.md");
    }

    #[test]
    fn parses_log_search_modes_and_builds_safe_pathspecs() {
        assert_eq!(LogSearchMode::parse("all"), Some(LogSearchMode::All));
        assert_eq!(LogSearchMode::parse(""), Some(LogSearchMode::All));
        assert_eq!(LogSearchMode::parse("subject"), Some(LogSearchMode::Subject));
        assert_eq!(LogSearchMode::parse("author"), Some(LogSearchMode::Author));
        assert_eq!(LogSearchMode::parse("path"), Some(LogSearchMode::Path));
        assert_eq!(LogSearchMode::parse("pickaxe"), Some(LogSearchMode::Pickaxe));
        assert_eq!(LogSearchMode::parse("unknown"), None);

        assert_eq!(
            build_path_search_spec("HistoryView.tsx").as_deref(),
            Some(":(icase)*HistoryView.tsx*")
        );
        assert_eq!(
            build_path_search_spec("*.rs").as_deref(),
            Some(":(icase)*.rs")
        );
        assert_eq!(
            build_path_search_spec("src/[id]/page.tsx").as_deref(),
            Some(":(icase)*src/\\[id\\]/page.tsx*")
        );
        assert_eq!(
            build_path_search_spec(":(exclude)*.rs").as_deref(),
            Some(":(icase,literal):(exclude)*.rs")
        );
        assert_eq!(build_path_search_spec("   "), None);
    }

    #[test]
    fn validates_commit_hashes() {
        assert!(validate_commit_hash("e9e6fd3"));
        assert!(validate_commit_hash("e9e6fd3b9f958b3f7a67e714c25bbab9879abc95"));
        assert!(!validate_commit_hash("--help"));
        assert!(!validate_commit_hash("abc"));
        assert!(!validate_commit_hash("zzzzzzz"));
    }

    #[test]
    fn parses_numstat_z_and_merges_into_commit_files() {
        let name_status_records: [&[u8]; 9] = [
            b"A",
            "src/新建.ts".as_bytes(),
            b"R100",
            b"src/old.rs",
            b"src/new.rs",
            b"M",
            b"assets/logo.png",
            b"M",
            b"README.md",
        ];
        let mut name_status_raw = Vec::new();
        for rec in name_status_records {
            name_status_raw.extend_from_slice(rec);
            name_status_raw.push(0);
        }

        let numstat_records: [&[u8]; 6] = [
            "12\t0\tsrc/新建.ts".as_bytes(),
            b"8\t3\t",
            b"src/old.rs",
            b"src/new.rs",
            b"-\t-\tassets/logo.png",
            b"4\t2\tREADME.md",
        ];
        let mut numstat_raw = Vec::new();
        for rec in numstat_records {
            numstat_raw.extend_from_slice(rec);
            numstat_raw.push(0);
        }

        let mut files = parse_commit_files_z(&name_status_raw);
        let stats = parse_numstat_z(&numstat_raw);
        merge_numstat(&mut files, &stats);

        assert_eq!(files[0].additions, Some(12));
        assert_eq!(files[0].deletions, Some(0));
        assert_eq!(files[1].additions, Some(8));
        assert_eq!(files[1].deletions, Some(3));
        assert_eq!(files[2].additions, None);
        assert_eq!(files[2].deletions, None);
        assert_eq!(files[3].additions, Some(4));
        assert_eq!(files[3].deletions, Some(2));
    }

    #[test]
    fn parses_signature_status_and_12_field_commit_detail() {
        assert_eq!(normalize_signature_status("G").as_deref(), Some("good"));
        assert_eq!(normalize_signature_status("U").as_deref(), Some("untrusted"));
        assert_eq!(normalize_signature_status("B").as_deref(), Some("bad"));
        assert_eq!(normalize_signature_status("X").as_deref(), Some("expired"));
        assert_eq!(normalize_signature_status("Y").as_deref(), Some("expired-key"));
        assert_eq!(normalize_signature_status("R").as_deref(), Some("revoked"));
        assert_eq!(normalize_signature_status("E").as_deref(), Some("no-key"));
        assert_eq!(normalize_signature_status("N"), None);

        let raw = concat!(
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1faaaaaaa\x1fbbbbbbb\x1fDawn\x1fdawn@dev\x1f1766000000\x1fHEAD -> refs/heads/main\x1fG\x1fDeveloperDawn\x1fKEY123456\x1ffeat: signed\x1fBody text\x1e\n",
            "cccccccccccccccccccccccccccccccccccccccc\x1fccccccc\x1f\x1fDawn\x1fdawn@dev\x1f1766000001\x1f\x1fN\x1f\x1f\x1ffeat: unsigned\x1f\x1e"
        );
        let parsed = parse_log_output_with_signature(raw);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].signature_status.as_deref(), Some("good"));
        assert_eq!(parsed[0].signature_signer.as_deref(), Some("DeveloperDawn"));
        assert_eq!(parsed[0].signature_key.as_deref(), Some("KEY123456"));
        assert_eq!(parsed[0].subject, "feat: signed");
        assert_eq!(parsed[0].body, "Body text");

        assert_eq!(parsed[1].signature_status, None);
        assert_eq!(parsed[1].signature_signer, None);
        assert_eq!(parsed[1].signature_key, None);
    }
}
