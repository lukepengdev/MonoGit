use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::Serialize;

use super::diff::FileDiff;
use super::status::{encode_repo_error, RepoErrorKind};
use super::{
    is_unborn_or_missing_head_error, GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT,
};
use crate::i18n::pick;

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

/// 即使设置了 core.quotepath=false，Git 的非 -z 输出仍会转义引号、反斜杠和控制字符。
pub(super) fn decode_git_path(raw: &str) -> String {
    let Some(inner) = raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else {
        return raw.to_string();
    };
    let mut bytes = inner.bytes();
    let mut path = Vec::with_capacity(inner.len());
    while let Some(byte) = bytes.next() {
        if byte != b'\\' {
            path.push(byte);
            continue;
        }
        path.push(match bytes.next() {
            Some(c @ (b'"' | b'\\')) => c,
            Some(b'a') => 7,
            Some(b'b') => 8,
            Some(b't') => b'\t',
            Some(b'n') => b'\n',
            Some(b'v') => 11,
            Some(b'f') => 12,
            Some(b'r') => b'\r',
            Some(a @ b'0'..=b'3') => match (bytes.next(), bytes.next()) {
                (Some(b @ b'0'..=b'7'), Some(c @ b'0'..=b'7')) => {
                    (a - b'0') * 64 + (b - b'0') * 8 + (c - b'0')
                }
                _ => return raw.to_string(),
            },
            _ => return raw.to_string(),
        });
    }
    String::from_utf8(path).unwrap_or_else(|_| raw.to_string())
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

/// 判断公历年份是否为闰年。
pub fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

/// 返回指定公历年月对应的最大天数；月份非法时返回 `None`。
pub fn days_in_month(year: i64, month: u32) -> Option<u32> {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => Some(31),
        4 | 6 | 9 | 11 => Some(30),
        2 => Some(if is_leap_year(year) { 29 } else { 28 }),
        _ => None,
    }
}

/// 严格校验 `YYYY-MM-DD` 日期字符串（10 位 ASCII、合法年月及闰年日、零注入字符）。
pub fn parse_date_ymd(raw: &str) -> Option<(i64, u32, u32)> {
    if raw.len() != 10 || !raw.is_ascii() {
        return None;
    }
    let bytes = raw.as_bytes();
    if bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    if !bytes[0..4].iter().all(u8::is_ascii_digit)
        || !bytes[5..7].iter().all(u8::is_ascii_digit)
        || !bytes[8..10].iter().all(u8::is_ascii_digit)
    {
        return None;
    }
    let year: i64 = raw[0..4].parse().ok()?;
    let month: u32 = raw[5..7].parse().ok()?;
    let day: u32 = raw[8..10].parse().ok()?;
    if !(1900..=9999).contains(&year) {
        return None;
    }
    let max_day = days_in_month(year, month)?;
    if !(1..=max_day).contains(&day) {
        return None;
    }
    Some((year, month, day))
}

/// 校验并返回合法的 `YYYY-MM-DD` 字符串切片。
pub fn validate_date_ymd(raw: &str) -> Option<&str> {
    parse_date_ymd(raw).map(|_| raw)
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
    raw.split('\x1e')
        .filter_map(|record| parse_log_record(record, false))
        .collect()
}

/// 解析含 GPG/SSH 签名字段的 12 列格式。
pub fn parse_log_output_with_signature(raw: &str) -> Vec<CommitSummary> {
    raw.split('\x1e')
        .filter_map(|record| parse_log_record(record, true))
        .collect()
}

pub(super) fn parse_log_record(record: &str, with_signature: bool) -> Option<CommitSummary> {
    // 仅分隔固定字段，保留正文中的分隔符。
    let count = if with_signature { 12 } else { 9 };
    let fields: Vec<_> = record.splitn(count, '\x1f').collect();
    if fields.len() != count || fields[0].trim().is_empty() {
        return None;
    }

    let signature_status = if with_signature {
        normalize_signature_status(fields[7])
    } else {
        None
    };
    let signature_field = |index: usize| {
        signature_status.as_ref()?;
        let value = fields[index].trim();
        (!value.is_empty()).then(|| value.to_string())
    };

    Some(CommitSummary {
        hash: fields[0].trim().to_string(),
        short_hash: fields[1].trim().to_string(),
        parents: fields[2].split_whitespace().map(str::to_string).collect(),
        author_name: fields[3].trim().to_string(),
        author_email: fields[4].trim().to_string(),
        authored_at: fields[5].trim().parse().unwrap_or(0),
        refs: parse_decorate_refs(fields[6]),
        subject: fields[count - 2].trim().to_string(),
        body: fields[count - 1].trim_end().to_string(),
        signature_signer: signature_field(8),
        signature_key: signature_field(9),
        signature_status,
    })
}

pub(super) fn normalize_commit_file_status(raw: &str) -> String {
    match raw.chars().next() {
        Some('T') | None => "M".to_string(),
        Some(status) => status.to_string(),
    }
}

/// 解析 Git 的 `--name-status -M -z` 字节输出。
pub fn parse_commit_files_z(bytes: &[u8]) -> Vec<CommitFileChange> {
    let mut parts = bytes.split(|&b| b == 0);
    let mut files = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();

    while let Some(raw_status) = parts.next() {
        if raw_status.is_empty() {
            continue;
        }

        let status = normalize_commit_file_status(String::from_utf8_lossy(raw_status).trim());
        let orig_path = if status == "R" || status == "C" {
            let Some(raw) = parts.next() else { break };
            Some(String::from_utf8_lossy(raw).into_owned())
        } else {
            None
        };
        let Some(raw_path) = parts.next() else { break };
        let path = String::from_utf8_lossy(raw_path).into_owned();
        if !path.is_empty() && seen.insert((path.clone(), status.clone())) {
            files.push(CommitFileChange {
                path,
                orig_path,
                status,
                additions: None,
                deletions: None,
            });
        }
    }

    files
}

/// 解析 Git 的 `--numstat -M -z` 输出。
pub fn parse_numstat_z(bytes: &[u8]) -> HashMap<String, (Option<u32>, Option<u32>)> {
    let mut parts = bytes.split(|&b| b == 0);
    let mut stats = HashMap::new();

    while let Some(raw) = parts.next() {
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
            // 重命名或复制时，旧路径和新路径分别紧随统计字段。
            let Some(new_path) = parts.nth(1) else { break };
            String::from_utf8_lossy(new_path).into_owned()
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

impl GitService {
    pub async fn log_page(
        &self,
        repo_path: &Path,
        skip: u32,
        limit: u32,
        current_only: bool,
    ) -> Result<CommitLogPage, String> {
        self.ensure_repo_root(repo_path)?;
        let clamped_limit = limit.clamp(1, 200);
        let fetch_limit = clamped_limit + 1;
        let skip_arg = format!("--skip={skip}");
        let max_arg = format!("--max-count={fetch_limit}");

        let run_page = |include_all: bool, include_head: bool| {
            let mut args = vec!["log"];
            if include_all {
                args.push("--all");
            }
            if include_head {
                args.push("HEAD");
            }
            args.extend([
                "--topo-order",
                "--date-order",
                "--decorate=full",
                &skip_arg,
                &max_arg,
                "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f%b%x1e",
                "--",
            ]);
            async move {
                self.run_git_raw_no_locks(Some(repo_path), &args, GIT_IO_TIMEOUT)
                    .await
                    .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            }
        };

        let output = match run_page(!current_only, true).await {
            Ok(text) => Ok(text),
            Err(err) if is_unborn_or_missing_head_error(&err) => {
                if current_only {
                    return Ok(CommitLogPage {
                        commits: Vec::new(),
                        has_more: false,
                        next_skip: skip,
                    });
                }
                // `--all HEAD` 在孤儿分支（HEAD 尚无提交但其他分支已有提交）下会报错，回退到 `--all`。
                run_page(true, false).await
            }
            Err(err) => Err(err),
        };

        let raw = match output {
            Ok(text) => text,
            Err(err) => {
                if is_unborn_or_missing_head_error(&err) {
                    return Ok(CommitLogPage {
                        commits: Vec::new(),
                        has_more: false,
                        next_skip: skip,
                    });
                }
                let (kind, msg) = self.classify_repo_git_error(repo_path, err);
                if matches!(kind, RepoErrorKind::Missing | RepoErrorKind::NotGit) {
                    return Err(encode_repo_error(kind, &msg));
                }
                return Err(msg);
            }
        };

        let mut commits = parse_log_output(&raw);
        let has_more = commits.len() > clamped_limit as usize;
        if has_more {
            commits.truncate(clamped_limit as usize);
        }
        let next_skip = skip.saturating_add(commits.len() as u32);

        Ok(CommitLogPage {
            commits,
            has_more,
            next_skip,
        })
    }

    pub async fn commit_files(
        &self,
        repo_path: &Path,
        hash: &str,
    ) -> Result<Vec<CommitFileChange>, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = hash.trim();
        if !validate_commit_hash(trimmed) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }

        // diff-tree -m 会列出所有父提交的差异，清单和统计应与单文件审阅使用相同基准。
        let args = |format| [
            "-c", "log.diffMerges=separate", "show", "-m", "--first-parent", "--format=",
            "--root", format, "-r", "-M", "-z", trimmed, "--",
        ];
        let name_status_args = args("--name-status");
        let numstat_args = args("--numstat");
        let (bytes, stat_bytes) = tokio::try_join!(
            self.run_git_raw(Some(repo_path), &name_status_args, None, GIT_IO_TIMEOUT),
            self.run_git_raw(Some(repo_path), &numstat_args, None, GIT_IO_TIMEOUT),
        )?;
        let mut files = parse_commit_files_z(&bytes);
        merge_numstat(&mut files, &parse_numstat_z(&stat_bytes));
        Ok(files)
    }

    pub async fn commit_diff_file(
        &self,
        repo_path: &Path,
        hash: &str,
        file_path: &str,
    ) -> Result<FileDiff, String> {
        self.commit_diff_file_with_options(repo_path, hash, file_path, false)
            .await
    }

    pub async fn commit_diff_file_with_options(
        &self,
        repo_path: &Path,
        hash: &str,
        file_path: &str,
        ignore_whitespace: bool,
    ) -> Result<FileDiff, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed_hash = hash.trim();
        if !validate_commit_hash(trimmed_hash) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }
        if file_path.is_empty() {
            return Err(pick(locale, "文件路径不能为空", "File path cannot be empty").to_string());
        }

        let mut args = vec![
            "--literal-pathspecs",
            "-c",
            "log.diffMerges=separate",
            "show",
            "-m",
            "--first-parent",
            "--format=",
            "--no-ext-diff",
            "--no-color",
            "--unified=3",
        ];
        if ignore_whitespace {
            args.push("-w");
        }
        args.push(trimmed_hash);
        args.push("--");
        args.push(file_path);

        self.run_bounded_diff(repo_path, true, &args, file_path, false, false)
            .await
    }

    pub async fn commit_detail(
        &self,
        repo_path: &Path,
        hash: &str,
    ) -> Result<Option<CommitSummary>, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = hash.trim();
        if !validate_commit_hash(trimmed) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }
        let bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &[
                    "log",
                    "-1",
                    "--decorate=full",
                    "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%G?%x1f%GS%x1f%GK%x1f%s%x1f%b%x1e",
                    trimmed,
                ],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let raw = String::from_utf8_lossy(&bytes);
        Ok(parse_log_output_with_signature(&raw).into_iter().next())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::git::tests::{fixture_git, init_temp_repo};
    use crate::i18n::{AppLocale, LocaleState};

    #[test]
    fn decodes_only_git_quoted_paths() {
        assert_eq!(decode_git_path("a\\tb"), "a\\tb");
        assert_eq!(decode_git_path("\"a\\\\b\\\"\\t\\n\\037\""), "a\\b\"\t\n\x1f");
        assert_eq!(decode_git_path("\"\\344\\270\\255\""), "中");
        assert_eq!(decode_git_path("\"\\37\""), "\"\\37\"");
    }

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
    fn skips_incomplete_records_and_preserves_body_separators() {
        let base = "abcd\x1fabcd\x1f\x1fAlice\x1fa@test.dev\x1f123\x1f\x1f";
        let body = "line 1\x1fline 2";
        let plain = format!("{base}no body\x1e\n{base}subject\x1f{body}\n\x1e");
        let signed = format!(
            "{base}N\x1f\x1f\x1fno body\x1e\n{base}N\x1fignored\x1fignored\x1fsubject\x1f{body}\n\x1e"
        );
        let commits = parse_log_output(&plain);
        assert_eq!(commits.len(), 1);
        assert_eq!(commits[0].body, body);
        assert_eq!(parse_log_output_with_signature(&signed), commits);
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
    fn validates_date_ymd_strictly() {
        assert_eq!(validate_date_ymd("2026-12-28"), Some("2026-12-28"));
        assert_eq!(validate_date_ymd("2024-02-29"), Some("2024-02-29"));
        assert_eq!(validate_date_ymd("2000-02-29"), Some("2000-02-29"));

        assert_eq!(validate_date_ymd("1900-02-29"), None);
        assert_eq!(validate_date_ymd("2025-02-29"), None);
        assert_eq!(validate_date_ymd("2026-04-31"), None);
        assert_eq!(validate_date_ymd("2026-00-10"), None);
        assert_eq!(validate_date_ymd("2026-13-01"), None);
        assert_eq!(validate_date_ymd("2026-12-00"), None);
        assert_eq!(validate_date_ymd("2026-1-1"), None);
        assert_eq!(validate_date_ymd("2026/12/28"), None);
        assert_eq!(validate_date_ymd(" 2026-12-28"), None);
        assert_eq!(validate_date_ymd("2026-12-28 "), None);
        assert_eq!(validate_date_ymd("2026-12-28\n--exec"), None);
        assert_eq!(validate_date_ymd("2026-12-28;ls"), None);
        assert_eq!(validate_date_ymd(""), None);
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

    #[tokio::test]
    async fn log_page_commit_files_diff_and_unborn_history() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        let unborn_page = git.log_page(dir.path(), 0, 100, false).await.unwrap();
        assert!(unborn_page.commits.is_empty());
        assert!(!unborn_page.has_more);

        std::fs::write(dir.path().join("alpha.txt"), "one\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let c1 = git.commit(dir.path(), "feat: first root commit").await.unwrap();

        std::fs::write(dir.path().join("beta.txt"), "two\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let c2 = git.commit(dir.path(), "feat: second commit").await.unwrap();

        let page1 = git.log_page(dir.path(), 0, 1, false).await.unwrap();
        assert_eq!(page1.commits.len(), 1);
        assert!(page1.has_more);
        assert_eq!(page1.next_skip, 1);
        assert_eq!(page1.commits[0].short_hash, c2.hash);

        let page2 = git.log_page(dir.path(), 1, 1, false).await.unwrap();
        assert_eq!(page2.commits.len(), 1);
        assert!(!page2.has_more);
        assert_eq!(page2.commits[0].short_hash, c1.hash);

        // 验证初始 commit（root commit）的文件清单与 Diff
        let root_files = git.commit_files(dir.path(), &c1.hash).await.unwrap();
        assert_eq!(root_files.len(), 1);
        assert_eq!(root_files[0].path, "alpha.txt");
        assert_eq!(root_files[0].status, "A");
        assert_eq!(root_files[0].additions, Some(1));
        assert_eq!(root_files[0].deletions, Some(0));

        let root_diff = git
            .commit_diff_file(dir.path(), &c1.hash, "alpha.txt")
            .await
            .unwrap();
        assert_eq!(root_diff.additions, 1);
        assert_eq!(root_diff.hunks.len(), 1);
    }

    #[tokio::test]
    async fn log_page_handles_empty_orphan_detached_and_normal_repos() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let empty_dir = init_temp_repo();

        let p_empty_all = git.log_page(empty_dir.path(), 0, 20, false).await.unwrap();
        assert!(p_empty_all.commits.is_empty());
        assert!(!p_empty_all.has_more);

        let p_empty_cur = git.log_page(empty_dir.path(), 0, 20, true).await.unwrap();
        assert!(p_empty_cur.commits.is_empty());

        std::fs::write(empty_dir.path().join("a.txt"), "one\n").unwrap();
        git.stage_paths(empty_dir.path(), &[]).await.unwrap();
        let c1 = git.commit(empty_dir.path(), "first").await.unwrap();

        let p_normal = git.log_page(empty_dir.path(), 0, 20, false).await.unwrap();
        assert_eq!(p_normal.commits.len(), 1);
        assert_eq!(p_normal.commits[0].subject, "first");

        // Detached HEAD with a commit not on any named branch still appears in `--all` log
        fixture_git(empty_dir.path(), &["checkout", "--detach", &c1.hash]);
        std::fs::write(empty_dir.path().join("b.txt"), "two\n").unwrap();
        git.stage_paths(empty_dir.path(), &[]).await.unwrap();
        let c2 = git.commit(empty_dir.path(), "detached commit").await.unwrap();

        let p_detached = git.log_page(empty_dir.path(), 0, 20, false).await.unwrap();
        assert!(p_detached
            .commits
            .iter()
            .any(|c| c.short_hash == c2.hash || c.hash.starts_with(&c2.hash)));
        assert!(p_detached
            .commits
            .iter()
            .any(|c| c.short_hash == c1.hash || c.hash.starts_with(&c1.hash)));

        // Orphan branch with unborn HEAD still falls back to `--all` cleanly
        fixture_git(empty_dir.path(), &["checkout", "--orphan", "unborn"]);
        let p_orphan_all = git.log_page(empty_dir.path(), 0, 20, false).await.unwrap();
        assert_eq!(p_orphan_all.commits.len(), 1);
        let p_orphan_cur = git.log_page(empty_dir.path(), 0, 20, true).await.unwrap();
        assert!(p_orphan_cur.commits.is_empty());
    }
}
