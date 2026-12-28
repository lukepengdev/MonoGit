use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::i18n::{pick, AppLocale};

use super::log::{
    build_path_search_spec, decode_git_path, normalize_commit_file_status, parse_log_output,
    parse_log_record, validate_commit_hash, validate_date_ymd, CommitLogPage, CommitRef,
    CommitSummary, LogSearchMode,
};
use super::{GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};

/// 单文件历史快照最大读取字节数（1 MB），守住低内存红线。
pub const MAX_SNAPSHOT_BYTES: u64 = 1_048_576;
/// 单文件 Blame 最大读取字节数（1 MB）。
pub const MAX_BLAME_BYTES: u64 = 1_048_576;
/// 单文件 Blame 最大允许行数，避免超大生成文件拖垮前后端内存。
pub const MAX_BLAME_LINES: usize = 20_000;
const BINARY_PROBE_LEN: usize = 8_192;
const MAX_ALL_SEARCH_FETCH: u32 = 5_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHistoryEntry {
    pub hash: String,
    pub short_hash: String,
    pub parents: Vec<String>,
    pub author_name: String,
    pub author_email: String,
    pub authored_at: i64,
    pub subject: String,
    pub body: String,
    pub refs: Vec<CommitRef>,
    pub path_at_commit: String,
    pub orig_path: Option<String>,
    pub status: String,
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHistoryPage {
    pub entries: Vec<FileHistoryEntry>,
    pub has_more: bool,
    pub next_skip: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSnapshotResult {
    pub hash: String,
    pub file_path: String,
    pub content: String,
    pub line_count: usize,
    pub byte_size: usize,
    pub is_binary: bool,
    pub too_large: bool,
    pub not_found: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameLine {
    pub line_number: u32,
    pub content: String,
    pub commit_hash: String,
    pub short_hash: String,
    pub author: String,
    pub author_email: String,
    pub authored_at: i64,
    pub summary: String,
    pub is_uncommitted: bool,
    pub previous_commit: Option<String>,
    pub previous_filename: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBlameResult {
    pub file_path: String,
    pub rev: Option<String>,
    pub lines: Vec<BlameLine>,
    pub is_binary: bool,
    pub too_large: bool,
    pub byte_size: usize,
}

/// 判断字节切片前段是否含 NUL 字节以识别二进制文件。
pub fn is_binary_bytes(bytes: &[u8]) -> bool {
    let probe_len = bytes.len().min(BINARY_PROBE_LEN);
    bytes[..probe_len].contains(&0)
}

/// 校验 Blame rev 参数，允许 `HEAD`、十六进制提交哈希以及 `<hash>^` / `<hash>^N` / `<hash>~N`。
pub fn validate_blame_rev(rev: &str) -> bool {
    let trimmed = rev.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return false;
    }
    if trimmed == "HEAD" {
        return true;
    }
    if validate_commit_hash(trimmed) {
        return true;
    }
    if let Some((base, suffix)) = trimmed.split_once('^') {
        if !validate_commit_hash(base) {
            return false;
        }
        return suffix.is_empty()
            || (suffix.len() <= 4 && suffix.bytes().all(|b| b.is_ascii_digit()));
    }
    if let Some((base, suffix)) = trimmed.split_once('~') {
        if !validate_commit_hash(base) {
            return false;
        }
        return !suffix.is_empty()
            && suffix.len() <= 4
            && suffix.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

/// 解析单条 `git log --raw` 行，例如：
/// - `:100644 100644 sha1 sha2 M\tsrc/foo.rs`
/// - `:100644 100644 sha1 sha2 R100\tsrc/old.rs\tsrc/new.rs`
/// - `::100644 100644 100644 s1 s2 s3 MM\tsrc/foo.rs`
fn parse_raw_diff_line(line: &str) -> Option<(String, String, Option<String>)> {
    if !line.starts_with(':') {
        return None;
    }
    let mut tab_parts = line.split('\t');
    let meta = tab_parts.next()?;
    let status_token = meta.split_whitespace().last()?;
    let status = normalize_commit_file_status(status_token);
    let first_path = decode_git_path(tab_parts.next()?.trim_end_matches('\r'));
    if first_path.is_empty() {
        return None;
    }
    if status == "R" || status == "C" {
        if let Some(second_path) = tab_parts.next() {
            let new_path = decode_git_path(second_path.trim_end_matches('\r'));
            if !new_path.is_empty() {
                return Some((status, new_path, Some(first_path)));
            }
        }
    }
    Some((status, first_path, None))
}

/// 解析单条 `git log --numstat` 行（`add\tdel\tpath` 或 `-\t-\tpath`）。
fn parse_numstat_line(line: &str) -> Option<(Option<u32>, Option<u32>)> {
    let mut cols = line.splitn(3, '\t');
    let add_s = cols.next()?.trim();
    let del_s = cols.next()?.trim();
    let _path_s = cols.next()?;
    let is_valid_token = |s: &str| s == "-" || (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()));
    if !is_valid_token(add_s) || !is_valid_token(del_s) {
        return None;
    }
    let additions = add_s.parse::<u32>().ok();
    let deletions = del_s.parse::<u32>().ok();
    Some((additions, deletions))
}

/// 解析 `git log --follow -M --raw --numstat --decorate=full --format=%x1e%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f%b%x1d` 输出。
pub fn parse_file_history_output(raw: &str, fallback_path: &str) -> Vec<FileHistoryEntry> {
    let mut entries = Vec::new();

    for raw_record in raw.split('\x1e') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.trim().is_empty() {
            continue;
        }

        let (header_part, diff_part) = match record.split_once('\x1d') {
            Some((h, d)) => (h, d),
            None => (record, ""),
        };

        let Some(commit) = parse_log_record(header_part, false) else {
            continue;
        };

        let (status, path_at_commit, orig_path) = diff_part
            .lines()
            .find_map(parse_raw_diff_line)
            .unwrap_or_else(|| ("M".to_string(), fallback_path.to_string(), None));
        let (additions, deletions) = diff_part
            .lines()
            .find_map(parse_numstat_line)
            .unwrap_or_default();

        entries.push(FileHistoryEntry {
            hash: commit.hash,
            short_hash: commit.short_hash,
            parents: commit.parents,
            author_name: commit.author_name,
            author_email: commit.author_email,
            authored_at: commit.authored_at,
            subject: commit.subject,
            body: commit.body,
            refs: commit.refs,
            path_at_commit,
            orig_path,
            status,
            additions,
            deletions,
        });
    }

    entries
}

#[derive(Debug, Default, Clone)]
struct BlameCommitMeta {
    author: String,
    author_email: String,
    authored_at: i64,
    summary: String,
    previous_commit: Option<String>,
    previous_filename: Option<String>,
}

fn parse_blame_header_line(line: &str) -> Option<(&str, u32)> {
    let mut parts = line.split_whitespace();
    let hash = parts.next()?;
    if hash.len() < 40 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let _orig_line = parts.next()?.parse::<u32>().ok()?;
    let final_line = parts.next()?.parse::<u32>().ok()?;
    Some((hash, final_line))
}

fn strip_email_brackets(raw: &str) -> String {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .unwrap_or(trimmed)
        .to_string()
}

/// 解析 `git blame --porcelain` 输出为结构化行数组，自动复用同一提交的元数据缓存。
pub fn parse_blame_porcelain(raw: &str) -> Vec<BlameLine> {
    let mut lines = Vec::new();
    let mut cache: HashMap<String, BlameCommitMeta> = HashMap::new();
    let mut current_hash: Option<String> = None;
    let mut current_line_number: u32 = 0;

    for raw_line in raw.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if let Some(content) = line.strip_prefix('\t') {
            if let Some(hash) = current_hash.take() {
                let meta = cache.get(&hash).cloned().unwrap_or_default();
                let is_uncommitted = hash.bytes().all(|b| b == b'0');
                let short_hash = if is_uncommitted {
                    "0000000".to_string()
                } else {
                    hash.chars().take(7).collect()
                };
                let line_number = if current_line_number > 0 {
                    current_line_number
                } else {
                    (lines.len() as u32) + 1
                };
                lines.push(BlameLine {
                    line_number,
                    content: content.to_string(),
                    commit_hash: hash,
                    short_hash,
                    author: meta.author,
                    author_email: meta.author_email,
                    authored_at: meta.authored_at,
                    summary: meta.summary,
                    is_uncommitted,
                    previous_commit: meta.previous_commit,
                    previous_filename: meta.previous_filename,
                });
            }
            continue;
        }

        if current_hash.is_none() {
            if let Some((hash, final_line)) = parse_blame_header_line(line) {
                current_hash = Some(hash.to_string());
                current_line_number = final_line;
                cache.entry(hash.to_string()).or_default();
            }
            continue;
        }

        if let Some(hash) = current_hash.as_ref() {
            let entry = cache.entry(hash.clone()).or_default();
            if let Some(val) = line.strip_prefix("author ") {
                entry.author = val.to_string();
            } else if let Some(val) = line.strip_prefix("author-mail ") {
                entry.author_email = strip_email_brackets(val);
            } else if let Some(val) = line.strip_prefix("author-time ") {
                entry.authored_at = val.trim().parse::<i64>().unwrap_or(0);
            } else if let Some(val) = line.strip_prefix("summary ") {
                entry.summary = val.to_string();
            } else if let Some(val) = line.strip_prefix("previous ") {
                if let Some((prev_hash, prev_file)) = val.split_once(' ') {
                    if validate_commit_hash(prev_hash) {
                        entry.previous_commit = Some(prev_hash.to_string());
                        entry.previous_filename = Some(decode_git_path(prev_file));
                    }
                }
            }
        }
    }

    lines
}

fn is_empty_repo_log_err(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("does not have any commits yet") || lower.contains("bad default revision")
}

fn compute_since_unix(since_days: Option<u32>) -> Option<i64> {
    let days = since_days.filter(|&d| d > 0)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    Some(now.saturating_sub((days as i64).saturating_mul(86_400)).max(0))
}

impl GitService {
    /// 后端全仓库历史检索，支持 5 种检索维度、时间范围、单日日期过滤、隐藏合并提交与分页。
    #[allow(clippy::too_many_arguments)]
    pub async fn log_search(
        &self,
        repo_path: &Path,
        query: &str,
        mode: LogSearchMode,
        since_days: Option<u32>,
        date_ymd: Option<&str>,
        hide_merges: bool,
        current_only: bool,
        skip: u32,
        limit: u32,
    ) -> Result<CommitLogPage, String> {
        let locale = self.locale.current();
        self.ensure_repo_root(repo_path)?;
        let clamped_limit = limit.clamp(1, 200);
        let trimmed_query = query.trim();

        let date_range_args: Option<(String, String)> = match date_ymd {
            Some(raw) => {
                let valid = validate_date_ymd(raw).ok_or_else(|| {
                    pick(
                        locale,
                        "非法的日期筛选格式，应为 YYYY-MM-DD",
                        "Invalid date filter format; expected YYYY-MM-DD",
                    )
                    .to_string()
                })?;
                Some((
                    format!("--after={valid} 00:00:00"),
                    format!("--before={valid} 23:59:59"),
                ))
            }
            None => None,
        };

        let has_head = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--verify", "--quiet", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .is_ok();

        if current_only && !has_head {
            return Ok(CommitLogPage {
                commits: Vec::new(),
                has_more: false,
                next_skip: skip,
            });
        }

        let since_unix = compute_since_unix(since_days);
        let since_arg = since_unix.map(|ts| format!("--since={ts}"));
        let format_arg = "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f%b%x1e";

        let build_base_args = |skip_val: u32, max_val: u32| -> Vec<String> {
            let mut args = vec!["log".to_string()];
            if !current_only {
                args.push("--all".to_string());
            }
            if has_head {
                args.push("HEAD".to_string());
            }
            args.push("--topo-order".to_string());
            args.push("--date-order".to_string());
            args.push("--decorate=full".to_string());
            if hide_merges {
                args.push("--no-merges".to_string());
            }
            if let Some(ref s) = since_arg {
                args.push(s.clone());
            }
            if let Some((ref after_arg, ref before_arg)) = date_range_args {
                args.push(after_arg.clone());
                args.push(before_arg.clone());
            }
            if skip_val > 0 {
                args.push(format!("--skip={skip_val}"));
            }
            args.push(format!("--max-count={max_val}"));
            args.push(format_arg.to_string());
            args
        };

        let run_log_owned = |owned_args: Vec<String>| async move {
            let refs: Vec<&str> = owned_args.iter().map(String::as_str).collect();
            match self
                .run_git_raw_no_locks(Some(repo_path), &refs, GIT_IO_TIMEOUT)
                .await
            {
                Ok(bytes) => Ok(parse_log_output(&String::from_utf8_lossy(&bytes))),
                Err(err) if is_empty_repo_log_err(&err) => Ok(Vec::new()),
                Err(err) => Err(err),
            }
        };

        // 空关键词时按筛选条件直接分页返回
        if trimmed_query.is_empty() {
            let mut args = build_base_args(skip, clamped_limit + 1);
            args.push("--".to_string());
            let mut commits = run_log_owned(args).await?;
            let has_more = commits.len() > clamped_limit as usize;
            if has_more {
                commits.truncate(clamped_limit as usize);
            }
            let next_skip = skip.saturating_add(commits.len() as u32);
            return Ok(CommitLogPage {
                commits,
                has_more,
                next_skip,
            });
        }

        if mode == LogSearchMode::All {
            let fetch_window = skip
                .saturating_add(clamped_limit)
                .saturating_add(1)
                .min(MAX_ALL_SEARCH_FETCH);

            let mut grep_args = build_base_args(0, fetch_window);
            grep_args.push("--regexp-ignore-case".to_string());
            grep_args.push("--fixed-strings".to_string());
            grep_args.push(format!("--grep={trimmed_query}"));
            grep_args.push("--".to_string());

            let mut author_args = build_base_args(0, fetch_window);
            author_args.push("--regexp-ignore-case".to_string());
            author_args.push("--fixed-strings".to_string());
            author_args.push(format!("--author={trimmed_query}"));
            author_args.push("--".to_string());

            let hash_lookup_fut = async {
                if !validate_commit_hash(trimmed_query) {
                    return None;
                }
                let rev_spec = format!("{trimmed_query}^{{commit}}");
                let resolved_bytes = self
                    .run_git_raw_no_locks(
                        Some(repo_path),
                        &["rev-parse", "--verify", "--quiet", &rev_spec],
                        GIT_PROBE_TIMEOUT,
                    )
                    .await
                    .ok()?;
                let full_hash = String::from_utf8_lossy(&resolved_bytes).trim().to_string();
                if !validate_commit_hash(&full_hash) {
                    return None;
                }
                if current_only && has_head {
                    let is_anc = self
                        .run_git_raw_no_locks(
                            Some(repo_path),
                            &["merge-base", "--is-ancestor", &full_hash, "HEAD"],
                            GIT_PROBE_TIMEOUT,
                        )
                        .await
                        .is_ok();
                    if !is_anc {
                        return None;
                    }
                }
                let mut detail_args = vec!["log", "--no-walk", "-1", "--decorate=full", format_arg];
                if let Some((ref after_arg, ref before_arg)) = date_range_args {
                    detail_args.push(after_arg.as_str());
                    detail_args.push(before_arg.as_str());
                }
                detail_args.push(&full_hash);
                detail_args.push("--");
                let detail_bytes = self
                    .run_git_raw_no_locks(Some(repo_path), &detail_args, GIT_PROBE_TIMEOUT)
                    .await
                    .ok()?;
                let commit = parse_log_output(&String::from_utf8_lossy(&detail_bytes))
                    .into_iter()
                    .next()?;
                if commit.hash != full_hash {
                    return None;
                }
                if hide_merges && commit.parents.len() > 1 {
                    return None;
                }
                if let Some(min_ts) = since_unix {
                    if commit.authored_at < min_ts {
                        return None;
                    }
                }
                Some(commit)
            };

            let (grep_res, author_res, hash_match) =
                tokio::join!(run_log_owned(grep_args), run_log_owned(author_args), hash_lookup_fut);
            let grep_commits = grep_res?;
            let author_commits = author_res?;

            let mut seen = HashSet::new();
            let mut merged: Vec<CommitSummary> = Vec::new();

            if let Some(exact) = hash_match {
                seen.insert(exact.hash.clone());
                merged.push(exact);
            }

            let mut rest: Vec<CommitSummary> = Vec::new();
            for commit in grep_commits.into_iter().chain(author_commits) {
                if seen.insert(commit.hash.clone()) {
                    rest.push(commit);
                }
            }
            rest.sort_by_key(|c| std::cmp::Reverse(c.authored_at));
            merged.extend(rest);

            let start = (skip as usize).min(merged.len());
            let end = start.saturating_add(clamped_limit as usize).min(merged.len());
            let has_more = merged.len() > start.saturating_add(clamped_limit as usize);
            let commits = merged[start..end].to_vec();
            let next_skip = skip.saturating_add(commits.len() as u32);
            return Ok(CommitLogPage {
                commits,
                has_more,
                next_skip,
            });
        }

        let mut args = build_base_args(skip, clamped_limit + 1);
        match mode {
            LogSearchMode::Subject => {
                args.push("--regexp-ignore-case".to_string());
                args.push("--fixed-strings".to_string());
                args.push(format!("--grep={trimmed_query}"));
                args.push("--".to_string());
            }
            LogSearchMode::Author => {
                args.push("--regexp-ignore-case".to_string());
                args.push("--fixed-strings".to_string());
                args.push(format!("--author={trimmed_query}"));
                args.push("--".to_string());
            }
            LogSearchMode::Path => {
                let Some(pathspec) = build_path_search_spec(trimmed_query) else {
                    return Err(pick(
                        locale,
                        "无效的文件路径检索条件",
                        "Invalid file path search query",
                    )
                    .to_string());
                };
                args.push("--".to_string());
                args.push(pathspec);
            }
            LogSearchMode::Pickaxe => {
                // 使用紧贴 `-S<query>` 并显式附加 `--` 隔离，杜绝参数注入
                args.push(format!("-S{trimmed_query}"));
                args.push("--".to_string());
            }
            LogSearchMode::All => unreachable!(),
        }

        let mut commits = run_log_owned(args).await?;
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

    /// 读取单文件历史（自动 `--follow` 跟踪重命名轨迹并解析状态与增删行数）。
    pub async fn file_history(
        &self,
        repo_path: &Path,
        file_path: &str,
        skip: u32,
        limit: u32,
    ) -> Result<FileHistoryPage, String> {
        self.ensure_repo_dir(repo_path)?;
        self.resolve_safe_repo_subpath(repo_path, file_path)?;
        let clamped_limit = limit.clamp(1, 200);
        let fetch_limit = clamped_limit + 1;

        let has_head = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--verify", "--quiet", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .is_ok();
        if !has_head {
            return Ok(FileHistoryPage {
                entries: Vec::new(),
                has_more: false,
                next_skip: skip,
            });
        }

        let skip_arg = format!("--skip={skip}");
        let max_arg = format!("--max-count={fetch_limit}");
        let args = [
            "--literal-pathspecs",
            "log",
            "--follow",
            "-M",
            "--raw",
            "--numstat",
            "--decorate=full",
            &skip_arg,
            &max_arg,
            "--format=%x1e%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f%b%x1d",
            "HEAD",
            "--",
            file_path,
        ];

        let raw_bytes = match self
            .run_git_raw_no_locks(Some(repo_path), &args, GIT_IO_TIMEOUT)
            .await
        {
            Ok(bytes) => bytes,
            Err(err) if is_empty_repo_log_err(&err) => {
                return Ok(FileHistoryPage {
                    entries: Vec::new(),
                    has_more: false,
                    next_skip: skip,
                });
            }
            Err(err) => return Err(err),
        };

        let raw = String::from_utf8_lossy(&raw_bytes);
        let mut entries = parse_file_history_output(&raw, file_path);
        let has_more = entries.len() > clamped_limit as usize;
        if has_more {
            entries.truncate(clamped_limit as usize);
        }
        let next_skip = skip.saturating_add(entries.len() as u32);

        Ok(FileHistoryPage {
            entries,
            has_more,
            next_skip,
        })
    }

    /// 读取指定提交时的单文件文本快照（内置 1 MB 与二进制保护）。
    pub async fn file_at_commit(
        &self,
        repo_path: &Path,
        hash: &str,
        file_path: &str,
    ) -> Result<FileSnapshotResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_root(repo_path)?;
        let trimmed_hash = hash.trim();
        if !validate_commit_hash(trimmed_hash) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }
        self.resolve_safe_repo_subpath(repo_path, file_path)?;
        let spec = format!("{trimmed_hash}:{file_path}");

        let size_bytes = match self
            .run_git_raw_no_locks(Some(repo_path), &["cat-file", "-s", &spec], GIT_PROBE_TIMEOUT)
            .await
        {
            Ok(bytes) => bytes,
            Err(err) => {
                let lower = err.to_ascii_lowercase();
                if lower.contains("not a valid object name")
                    || lower.contains("does not exist")
                    || lower.contains("exists on disk, but not in")
                {
                    return Ok(FileSnapshotResult {
                        hash: trimmed_hash.to_string(),
                        file_path: file_path.to_string(),
                        content: String::new(),
                        line_count: 0,
                        byte_size: 0,
                        is_binary: false,
                        too_large: false,
                        not_found: true,
                    });
                }
                return Err(err);
            }
        };

        let size_u64 = String::from_utf8_lossy(&size_bytes)
            .trim()
            .parse::<u64>()
            .unwrap_or(0);
        if size_u64 > MAX_SNAPSHOT_BYTES {
            return Ok(FileSnapshotResult {
                hash: trimmed_hash.to_string(),
                file_path: file_path.to_string(),
                content: String::new(),
                line_count: 0,
                byte_size: size_u64 as usize,
                is_binary: false,
                too_large: true,
                not_found: false,
            });
        }

        let blob = self
            .run_git_raw_no_locks(Some(repo_path), &["cat-file", "blob", &spec], GIT_IO_TIMEOUT)
            .await?;
        if is_binary_bytes(&blob) {
            return Ok(FileSnapshotResult {
                hash: trimmed_hash.to_string(),
                file_path: file_path.to_string(),
                content: String::new(),
                line_count: 0,
                byte_size: blob.len(),
                is_binary: true,
                too_large: false,
                not_found: false,
            });
        }

        let content = String::from_utf8_lossy(&blob).into_owned();
        let line_count = if content.is_empty() {
            0
        } else {
            content.lines().count()
        };

        Ok(FileSnapshotResult {
            hash: trimmed_hash.to_string(),
            file_path: file_path.to_string(),
            content,
            line_count,
            byte_size: blob.len(),
            is_binary: false,
            too_large: false,
            not_found: false,
        })
    }

    /// 安全将指定历史提交的单文件版本恢复到当前工作区（`git checkout <hash> -- <file_path>`）。
    pub async fn restore_file_from_commit(
        &self,
        repo_path: &Path,
        hash: &str,
        file_path: &str,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_root(repo_path)?;
        let trimmed_hash = hash.trim();
        if !validate_commit_hash(trimmed_hash) {
            return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
        }
        self.check_file_restore_target(repo_path, file_path)?;
        if !self.has_restore_blob(repo_path, trimmed_hash, file_path).await? {
            return Err(pick(
                locale,
                "该历史版本中不存在此文件",
                "File does not exist at this revision",
            )
            .to_string());
        }

        // checkout 会同时更新索引。即使磁盘上已删除，也不能挤掉暂存的子文件或上级文件。
        // 仅在目标缺失时逐级检查，遇到索引已有的路径就停止，不枚举仓库根目录。
        for probe in Path::new(file_path).ancestors().filter_map(Path::to_str) {
            if probe.is_empty() || probe == "." {
                break;
            }
            let indexed = self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["--literal-pathspecs", "ls-files", "-z", "--", probe],
                    GIT_PROBE_TIMEOUT,
                )
                .await?;
            if indexed.is_empty() {
                continue;
            }
            let mut paths = indexed.split(|&b| b == 0).filter(|path| !path.is_empty());
            let conflict = if probe == file_path {
                paths.any(|path| path != file_path.as_bytes())
            } else {
                paths.any(|path| path == probe.as_bytes())
            };
            if conflict {
                return Err(pick(
                    locale,
                    "恢复将覆盖其他暂存文件，已取消操作",
                    "Restoring this file would overwrite other staged files",
                )
                .to_string());
            }
            break;
        }

        self.run_git_raw(
            Some(repo_path),
            &["--literal-pathspecs", "checkout", trimmed_hash, "--", file_path],
            None,
            GIT_IO_TIMEOUT,
        )
        .await?;
        Ok(())
    }

    /// 读取单文件逐行追溯（`git --no-optional-locks blame --porcelain`），支持指定 `rev`（如 `<hash>^`）穿透追溯。
    pub async fn file_blame(
        &self,
        repo_path: &Path,
        file_path: &str,
        rev: Option<&str>,
    ) -> Result<FileBlameResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_root(repo_path)?;
        let safe_target = self.resolve_safe_repo_subpath(repo_path, file_path)?;

        let cleaned_rev = rev.map(str::trim).filter(|s| !s.is_empty());
        if let Some(r) = cleaned_rev {
            if !validate_blame_rev(r) {
                return Err(pick(locale, "无效的追溯版本标识", "Invalid blame revision").to_string());
            }
        }

        // 前置大文件与二进制保护，避免对大体积或二进制文件执行 blame 阻塞
        let mut fallback_to_head = false;
        let byte_size: usize;
        if let Some(r) = cleaned_rev {
            let spec = format!("{r}:{file_path}");
            let size_bytes = self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["cat-file", "-s", &spec],
                    GIT_PROBE_TIMEOUT,
                )
                .await
                .map_err(|err| {
                    let lower = err.to_ascii_lowercase();
                    if lower.contains("not a valid object name")
                        || lower.contains("does not exist")
                        || lower.contains("unknown revision")
                    {
                        pick(
                            locale,
                            "该历史版本中不存在此文件，无法继续向前追溯",
                            "File does not exist at this revision",
                        )
                        .to_string()
                    } else {
                        err
                    }
                })?;
            let size_u64 = String::from_utf8_lossy(&size_bytes)
                .trim()
                .parse::<u64>()
                .unwrap_or(0);
            byte_size = size_u64 as usize;
            if size_u64 > MAX_BLAME_BYTES {
                return Ok(FileBlameResult {
                    file_path: file_path.to_string(),
                    rev: Some(r.to_string()),
                    lines: Vec::new(),
                    is_binary: false,
                    too_large: true,
                    byte_size,
                });
            }
            let blob = self
                .run_git_raw_no_locks(Some(repo_path), &["cat-file", "blob", &spec], GIT_IO_TIMEOUT)
                .await?;
            if is_binary_bytes(&blob) {
                return Ok(FileBlameResult {
                    file_path: file_path.to_string(),
                    rev: Some(r.to_string()),
                    lines: Vec::new(),
                    is_binary: true,
                    too_large: false,
                    byte_size: blob.len(),
                });
            }
        } else if safe_target.exists() && safe_target.is_file() {
            let meta = std::fs::metadata(&safe_target).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取文件信息失败: {err}"),
                AppLocale::En => format!("Failed to inspect file: {err}"),
            })?;
            byte_size = meta.len() as usize;
            if meta.len() > MAX_BLAME_BYTES {
                return Ok(FileBlameResult {
                    file_path: file_path.to_string(),
                    rev: None,
                    lines: Vec::new(),
                    is_binary: false,
                    too_large: true,
                    byte_size,
                });
            }
            let raw_file = std::fs::read(&safe_target).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取文件内容失败: {err}"),
                AppLocale::En => format!("Failed to read file contents: {err}"),
            })?;
            if is_binary_bytes(&raw_file) {
                return Ok(FileBlameResult {
                    file_path: file_path.to_string(),
                    rev: None,
                    lines: Vec::new(),
                    is_binary: true,
                    too_large: false,
                    byte_size: raw_file.len(),
                });
            }
        } else {
            fallback_to_head = true;
            let spec = format!("HEAD:{file_path}");
            let size_bytes = self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["cat-file", "-s", &spec],
                    GIT_PROBE_TIMEOUT,
                )
                .await?;
            let size_u64 = String::from_utf8_lossy(&size_bytes)
                .trim()
                .parse::<u64>()
                .unwrap_or(0);
            byte_size = size_u64 as usize;
            if size_u64 > MAX_BLAME_BYTES {
                return Ok(FileBlameResult {
                    file_path: file_path.to_string(),
                    rev: None,
                    lines: Vec::new(),
                    is_binary: false,
                    too_large: true,
                    byte_size,
                });
            }
            let blob = self
                .run_git_raw_no_locks(Some(repo_path), &["cat-file", "blob", &spec], GIT_IO_TIMEOUT)
                .await?;
            if is_binary_bytes(&blob) {
                return Ok(FileBlameResult {
                    file_path: file_path.to_string(),
                    rev: None,
                    lines: Vec::new(),
                    is_binary: true,
                    too_large: false,
                    byte_size: blob.len(),
                });
            }
        }

        let mut args = vec!["blame", "--porcelain"];
        if let Some(r) = cleaned_rev {
            args.push(r);
        } else if fallback_to_head {
            args.push("HEAD");
        }
        args.push("--");
        args.push(file_path);

        let raw_bytes = self
            .run_git_raw_no_locks(Some(repo_path), &args, GIT_IO_TIMEOUT)
            .await?;
        let raw = String::from_utf8_lossy(&raw_bytes);
        let lines = parse_blame_porcelain(&raw);

        if lines.len() > MAX_BLAME_LINES {
            return Ok(FileBlameResult {
                file_path: file_path.to_string(),
                rev: cleaned_rev.map(ToString::to_string),
                lines: Vec::new(),
                is_binary: false,
                too_large: true,
                byte_size,
            });
        }

        Ok(FileBlameResult {
            file_path: file_path.to_string(),
            rev: cleaned_rev.map(ToString::to_string),
            lines,
            is_binary: false,
            too_large: false,
            byte_size,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command as StdCommand;
    use std::sync::Arc;

    use tempfile::tempdir;

    use super::*;
    use crate::i18n::{AppLocale, LocaleState};

    fn init_temp_repo() -> tempfile::TempDir {
        let dir = tempdir().expect("create temp dir");
        assert!(StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.name", "DeveloperDawn"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.email", "dawn@monogit.local"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        dir
    }

    fn git_commit_as(
        dir: &Path,
        message: &str,
        author_name: &str,
        author_email: &str,
        date_iso: Option<&str>,
    ) -> String {
        assert!(StdCommand::new("git")
            .args(["add", "-A"])
            .current_dir(dir)
            .status()
            .unwrap()
            .success());
        let mut cmd = StdCommand::new("git");
        cmd.args(["commit", "-m", message])
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", author_name)
            .env("GIT_AUTHOR_EMAIL", author_email)
            .env("GIT_COMMITTER_NAME", author_name)
            .env("GIT_COMMITTER_EMAIL", author_email);
        if let Some(d) = date_iso {
            cmd.env("GIT_AUTHOR_DATE", d).env("GIT_COMMITTER_DATE", d);
        }
        assert!(cmd.status().unwrap().success());
        let out = StdCommand::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(dir)
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[test]
    fn validates_blame_revs_strictly() {
        assert!(validate_blame_rev("HEAD"));
        assert!(validate_blame_rev("a1b2c3d"));
        assert!(validate_blame_rev("a1b2c3d^"));
        assert!(validate_blame_rev("a1b2c3d^1"));
        assert!(validate_blame_rev("a1b2c3d~2"));
        assert!(!validate_blame_rev(""));
        assert!(!validate_blame_rev("--all"));
        assert!(!validate_blame_rev("a1b2c3d..HEAD"));
        assert!(!validate_blame_rev("a1b2c3d;rm -rf /"));
        assert!(!validate_blame_rev("abc"));
    }

    #[test]
    fn parses_file_history_output_with_renames_and_binary_numstat() {
        let raw = concat!(
            "\x1eaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1faaaaaaa\x1fbbbbbbb\x1fAlice\x1falice@test.dev\x1f1760000200\x1fHEAD -> refs/heads/main\x1frefactor: rename pane\x1f\x1d\n",
            ":100644 100644 1111111 2222222 R100\tsrc/old pane.tsx\tsrc/new pane.tsx\n",
            "12\t4\tsrc/{old pane.tsx => new pane.tsx}\n",
            "\x1ebbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\x1fbbbbbbb\x1f\x1fBob\x1fbob@test.dev\x1f1760000100\x1f\x1ffeat: add icon\x1fbody text\x1d\n",
            ":000000 100644 0000000 3333333 A\tassets/logo.png\n",
            "-\t-\tassets/logo.png\n"
        );
        let entries = parse_file_history_output(raw, "src/new pane.tsx");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].status, "R");
        assert_eq!(entries[0].orig_path.as_deref(), Some("src/old pane.tsx"));
        assert_eq!(entries[0].path_at_commit, "src/new pane.tsx");
        assert_eq!(entries[0].additions, Some(12));
        assert_eq!(entries[0].deletions, Some(4));
        assert_eq!(entries[0].refs[0].name, "main");

        assert_eq!(entries[1].status, "A");
        assert_eq!(entries[1].orig_path, None);
        assert_eq!(entries[1].path_at_commit, "assets/logo.png");
        assert_eq!(entries[1].additions, None);
        assert_eq!(entries[1].deletions, None);
        assert_eq!(entries[1].body, "body text");
    }

    #[test]
    fn parses_blame_porcelain_with_cache_uncommitted_and_previous() {
        let raw = concat!(
            "1111111111111111111111111111111111111111 1 1 2\n",
            "author DeveloperDawn\n",
            "author-mail <dawn@monogit.local>\n",
            "author-time 1760000100\n",
            "author-tz +0800\n",
            "summary feat: init file\n",
            "previous 2222222222222222222222222222222222222222 src/old name.rs\n",
            "filename src/new name.rs\n",
            "\tlet a = 1;\n",
            "1111111111111111111111111111111111111111 2 2\n",
            "\tlet b = 2;\n",
            "0000000000000000000000000000000000000000 3 3 1\n",
            "author Not Committed Yet\n",
            "author-mail <not.committed.yet>\n",
            "author-time 1760000900\n",
            "summary Version of src/new name.rs from index\n",
            "filename src/new name.rs\n",
            "\tlet c = 3;\n"
        );
        let parsed = parse_blame_porcelain(raw);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].line_number, 1);
        assert_eq!(parsed[0].content, "let a = 1;");
        assert_eq!(parsed[0].author, "DeveloperDawn");
        assert_eq!(parsed[0].author_email, "dawn@monogit.local");
        assert_eq!(parsed[0].short_hash, "1111111");
        assert!(!parsed[0].is_uncommitted);
        assert_eq!(
            parsed[0].previous_commit.as_deref(),
            Some("2222222222222222222222222222222222222222")
        );
        assert_eq!(parsed[0].previous_filename.as_deref(), Some("src/old name.rs"));

        // Second line reuses cached commit metadata
        assert_eq!(parsed[1].line_number, 2);
        assert_eq!(parsed[1].content, "let b = 2;");
        assert_eq!(parsed[1].author, "DeveloperDawn");
        assert_eq!(parsed[1].summary, "feat: init file");

        // Uncommitted line
        assert_eq!(parsed[2].line_number, 3);
        assert!(parsed[2].is_uncommitted);
        assert_eq!(parsed[2].short_hash, "0000000");
        assert_eq!(parsed[2].content, "let c = 3;");
    }

    #[tokio::test]
    async fn integration_log_search_all_five_modes_and_filters() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::ZhCn)));

        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(
            dir.path().join("src/engine.rs"),
            "fn init_engine() {\n    let token = \"alpha_seed\";\n}\n",
        )
        .unwrap();
        let c1 = git_commit_as(
            dir.path(),
            "feat: bootstrap core engine",
            "Alice",
            "alice@example.com",
            Some("2020-01-10T10:00:00Z"),
        );

        std::fs::write(
            dir.path().join("src/ui.tsx"),
            "export const title = 'MonoGit';\nconst magic_pickaxe_token = 42;\n",
        )
        .unwrap();
        let c2 = git_commit_as(
            dir.path(),
            "fix: resolve rendering glitch",
            "Bob",
            "bob@example.com",
            None,
        );

        // Create a merge commit so hide_merges can be verified
        assert!(StdCommand::new("git")
            .args(["checkout", "-b", "feat/branch"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        std::fs::write(dir.path().join("src/feature.rs"), "pub fn feat_fn() {}\n").unwrap();
        let _c3 = git_commit_as(
            dir.path(),
            "feat: branch work",
            "Carol",
            "carol@example.com",
            None,
        );
        assert!(StdCommand::new("git")
            .args(["checkout", "main"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["merge", "--no-ff", "feat/branch", "-m", "Merge feat/branch"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());

        // 1. Subject mode
        let subj = git
            .log_search(dir.path(), "rendering", LogSearchMode::Subject, None, None, false, false, 0, 50)
            .await
            .unwrap();
        assert_eq!(subj.commits.len(), 1);
        assert_eq!(subj.commits[0].hash, c2);

        // 2. Author mode
        let auth = git
            .log_search(dir.path(), "alice", LogSearchMode::Author, None, None, false, false, 0, 50)
            .await
            .unwrap();
        assert_eq!(auth.commits.len(), 1);
        assert_eq!(auth.commits[0].hash, c1);

        // 3. Path mode (partial filename + case-insensitive)
        let by_path = git
            .log_search(dir.path(), "ENGINE.RS", LogSearchMode::Path, None, None, false, false, 0, 50)
            .await
            .unwrap();
        assert_eq!(by_path.commits.len(), 1);
        assert_eq!(by_path.commits[0].hash, c1);

        // 4. Pickaxe mode (-S) including flag-like prefix safety test
        let pickaxe = git
            .log_search(
                dir.path(),
                "magic_pickaxe_token",
                LogSearchMode::Pickaxe,
                None,
                None,
                false,
                false,
                0,
                50,
            )
            .await
            .unwrap();
        assert_eq!(pickaxe.commits.len(), 1);
        assert_eq!(pickaxe.commits[0].hash, c2);

        // Flag-like pickaxe query must not inject options or fail
        let safe_pickaxe = git
            .log_search(
                dir.path(),
                "--help",
                LogSearchMode::Pickaxe,
                None,
                None,
                false,
                false,
                0,
                50,
            )
            .await
            .unwrap();
        assert!(safe_pickaxe.commits.is_empty());

        // 5. All mode: hash direct lookup + union of grep and author
        let short_c1 = &c1[..7];
        let by_hash = git
            .log_search(dir.path(), short_c1, LogSearchMode::All, None, None, false, false, 0, 50)
            .await
            .unwrap();
        assert!(!by_hash.commits.is_empty());
        assert_eq!(by_hash.commits[0].hash, c1);

        let all_author = git
            .log_search(dir.path(), "Bob", LogSearchMode::All, None, None, false, false, 0, 50)
            .await
            .unwrap();
        assert_eq!(all_author.commits.len(), 1);
        assert_eq!(all_author.commits[0].hash, c2);

        // 6. hide_merges filter & since_days filter
        let no_merges = git
            .log_search(dir.path(), "", LogSearchMode::All, None, None, true, true, 0, 50)
            .await
            .unwrap();
        assert!(no_merges.commits.iter().all(|c| c.parents.len() <= 1));
        assert_eq!(no_merges.commits.len(), 3);

        let recent_only = git
            .log_search(dir.path(), "", LogSearchMode::All, Some(7), None, true, true, 0, 50)
            .await
            .unwrap();
        assert!(recent_only.commits.iter().all(|c| c.hash != c1));
        assert_eq!(recent_only.commits.len(), 2);

        // 7. date_ymd valid filtering & strict rejection
        let by_date = git
            .log_search(
                dir.path(),
                "",
                LogSearchMode::All,
                None,
                Some("2020-01-10"),
                false,
                false,
                0,
                50,
            )
            .await
            .unwrap();
        assert_eq!(by_date.commits.len(), 1);
        assert_eq!(by_date.commits[0].hash, c1);

        let hash_outside_date = git
            .log_search(
                dir.path(),
                short_c1,
                LogSearchMode::All,
                None,
                Some("2020-01-11"),
                false,
                false,
                0,
                50,
            )
            .await
            .unwrap();
        assert!(hash_outside_date.commits.is_empty());

        // 子提交短 hash 搭配父提交日期查询时，不得沿祖先链回溯命中父提交
        let short_c2 = &c2[..7];
        let child_hash_with_parent_date = git
            .log_search(
                dir.path(),
                short_c2,
                LogSearchMode::All,
                None,
                Some("2020-01-10"),
                false,
                false,
                0,
                50,
            )
            .await
            .unwrap();
        assert!(child_hash_with_parent_date.commits.is_empty());

        for bad_date in ["2025-02-29", "2026-13-01", "2026-12-28 --exec", "bad"] {
            assert!(
                git.log_search(
                    dir.path(),
                    "",
                    LogSearchMode::All,
                    None,
                    Some(bad_date),
                    false,
                    false,
                    0,
                    50,
                )
                .await
                .is_err(),
                "expected invalid date_ymd rejection for {bad_date}"
            );
        }
    }

    #[tokio::test]
    async fn history_restore_preserves_directory_and_parent_file() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let root = dir.path();
        std::fs::create_dir(root.join("sub")).unwrap();
        std::fs::write(root.join("file"), "initial\n").unwrap();
        std::fs::write(root.join("sub/file"), "initial\n").unwrap();
        let first = git_commit_as(root, "initial", "Alice", "a@test.dev", None);
        std::fs::remove_file(root.join("file")).unwrap();
        std::fs::create_dir(root.join("file")).unwrap();
        std::fs::rename(root.join("sub/file"), root.join("file/other")).unwrap();
        std::fs::remove_dir(root.join("sub")).unwrap();
        std::fs::write(root.join("sub"), "unsaved\n").unwrap();

        for path in ["file", "sub/file"] {
            assert!(git.restore_file_from_commit(root, &first, path).await.is_err());
        }
        assert!(root.join("file/other").is_file());
        assert_eq!(std::fs::read_to_string(root.join("sub")).unwrap(), "unsaved\n");
    }

    #[tokio::test]
    async fn history_restore_never_removes_staged_children_or_parents() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let root = dir.path();
        std::fs::create_dir(root.join("sub")).unwrap();
        std::fs::write(root.join("file"), "original\n").unwrap();
        std::fs::write(root.join("sub/file"), "original\n").unwrap();
        let first = git_commit_as(root, "original", "Alice", "a@test.dev", None);

        std::fs::remove_file(root.join("sub/file")).unwrap();
        std::fs::remove_dir(root.join("sub")).unwrap();
        std::fs::remove_file(root.join("file")).unwrap();
        std::fs::create_dir(root.join("file")).unwrap();
        std::fs::write(root.join("file/child"), "staged child\n").unwrap();
        std::fs::write(root.join("sub"), "staged parent\n").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::remove_file(root.join("file/child")).unwrap();
        std::fs::remove_dir(root.join("file")).unwrap();
        std::fs::remove_file(root.join("sub")).unwrap();

        let before = git
            .run_git(Some(root), &["ls-files", "-s"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        let child = git.restore_file_from_commit(root, &first, "file").await;
        let parent = git.restore_file_from_commit(root, &first, "sub/file").await;
        let after = git
            .run_git(Some(root), &["ls-files", "-s"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(after, before);
        assert!(child.is_err() && parent.is_err());
        assert!(!root.join("file").exists() && !root.join("sub").exists());
    }

    #[tokio::test]
    async fn history_restore_uses_literal_filenames() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let root = dir.path();
        let selected = root.join("[a].txt");
        let other = root.join("a.txt");
        std::fs::write(&selected, "selected\n").unwrap();
        std::fs::write(&other, "other\n").unwrap();
        std::fs::write(root.join(" a.txt"), "space\n").unwrap();
        let first = git_commit_as(root, "initial", "Alice", "a@test.dev", None);
        std::fs::write(&other, "updated\n").unwrap();
        git_commit_as(root, "change sibling", "Alice", "a@test.dev", None);

        std::fs::write(&selected, "edit\n").unwrap();
        git.stage_paths(root, &["[a].txt".into()]).await.unwrap();
        std::fs::write(&other, "unsaved\n").unwrap();
        git.restore_file_from_commit(root, &first, "[a].txt").await.unwrap();
        assert_eq!(std::fs::read_to_string(selected).unwrap(), "selected\n");
        assert!(git.status(root).await.unwrap().staged.is_empty());
        assert_eq!(std::fs::read_to_string(other).unwrap(), "unsaved\n");
        let history = git.file_history(root, "[a].txt", 0, 10).await.unwrap();
        assert_eq!(history.entries.len(), 1);
        assert_eq!(history.entries[0].hash, first);
        let snapshot = git.file_at_commit(root, &first, " a.txt").await.unwrap();
        assert_eq!(snapshot.content, "space\n");
        let blame = git.file_blame(root, " a.txt", None).await.unwrap();
        assert_eq!(blame.lines[0].content, "space");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn file_history_preserves_quoted_filenames_across_renames() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let (old, new) = ("a\tb.txt", "new\n\"name\".txt");
        std::fs::write(dir.path().join(old), "original\n").unwrap();
        git_commit_as(dir.path(), "initial", "Alice", "a@test.dev", None);
        std::fs::rename(dir.path().join(old), dir.path().join(new)).unwrap();
        git_commit_as(dir.path(), "rename", "Alice", "a@test.dev", None);

        let history = git.file_history(dir.path(), new, 0, 10).await.unwrap();
        assert_eq!(history.entries[0].path_at_commit, new);
        assert_eq!(history.entries[0].orig_path.as_deref(), Some(old));
        assert_eq!(history.entries[1].path_at_commit, old);
        assert_eq!(history.entries[1].additions, Some(1));
    }

    #[tokio::test]
    async fn integration_file_history_follow_snapshot_restore_and_blame_parent() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::ZhCn)));

        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/old.rs"), "line one\nline two\n").unwrap();
        let c1 = git_commit_as(dir.path(), "feat: add old.rs", "Alice", "a@test.dev", None);

        std::fs::write(
            dir.path().join("src/old.rs"),
            "line one\nline two edited\nline three\n",
        )
        .unwrap();
        let c2 = git_commit_as(dir.path(), "fix: update old.rs", "Bob", "b@test.dev", None);

        // Rename old.rs -> new.rs and edit
        assert!(StdCommand::new("git")
            .args(["mv", "src/old.rs", "src/new.rs"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        let c3 = git_commit_as(
            dir.path(),
            "refactor: rename old.rs to new.rs",
            "Carol",
            "c@test.dev",
            None,
        );

        std::fs::write(
            dir.path().join("src/new.rs"),
            "line one\nline two edited\nline three\nline four\n",
        )
        .unwrap();
        let c4 = git_commit_as(dir.path(), "feat: add line four", "Dave", "d@test.dev", None);

        // File history with --follow must trace all 4 commits across rename
        let history = git
            .file_history(dir.path(), "src/new.rs", 0, 50)
            .await
            .unwrap();
        assert_eq!(history.entries.len(), 4);
        assert!(!history.has_more);
        assert_eq!(history.entries[0].hash, c4);
        assert_eq!(history.entries[0].path_at_commit, "src/new.rs");
        assert_eq!(history.entries[0].additions, Some(1));

        assert_eq!(history.entries[1].hash, c3);
        assert_eq!(history.entries[1].status, "R");
        assert_eq!(history.entries[1].orig_path.as_deref(), Some("src/old.rs"));
        assert_eq!(history.entries[1].path_at_commit, "src/new.rs");

        assert_eq!(history.entries[2].hash, c2);
        assert_eq!(history.entries[2].path_at_commit, "src/old.rs");

        assert_eq!(history.entries[3].hash, c1);
        assert_eq!(history.entries[3].status, "A");
        assert_eq!(history.entries[3].path_at_commit, "src/old.rs");

        // Snapshot at c1 using historical path
        let snap = git
            .file_at_commit(dir.path(), &c1, "src/old.rs")
            .await
            .unwrap();
        assert!(!snap.not_found && !snap.is_binary && !snap.too_large);
        assert_eq!(snap.content, "line one\nline two\n");
        assert_eq!(snap.line_count, 2);

        // Blame current HEAD (and verify parent trace with hash^)
        let blame_now = git
            .file_blame(dir.path(), "src/new.rs", None)
            .await
            .unwrap();
        assert_eq!(blame_now.lines.len(), 4);
        assert_eq!(blame_now.lines[0].commit_hash, c1);
        assert_eq!(blame_now.lines[1].commit_hash, c2);
        assert_eq!(blame_now.lines[3].commit_hash, c4);
        assert_eq!(blame_now.lines[3].author, "Dave");
        assert!(blame_now.lines[3].previous_commit.is_some());

        // Parent blame using `<c4>^` should show 3 lines before c4
        let parent_rev = format!("{c4}^");
        let blame_parent = git
            .file_blame(dir.path(), "src/new.rs", Some(&parent_rev))
            .await
            .unwrap();
        assert_eq!(blame_parent.lines.len(), 3);
        assert_eq!(blame_parent.lines[2].content, "line three");

        // Restore file from c3 (3 lines) back into working tree
        git.restore_file_from_commit(dir.path(), &c3, "src/new.rs")
            .await
            .unwrap();
        let restored = std::fs::read_to_string(dir.path().join("src/new.rs")).unwrap();
        assert_eq!(restored, "line one\nline two edited\nline three\n");

        // Binary protection for snapshot and blame + missing file snapshot handling
        std::fs::write(dir.path().join("src/blob.bin"), [0u8, 1, 2, 3, 0, 255]).unwrap();
        let c_bin = git_commit_as(dir.path(), "chore: add binary", "Alice", "a@test.dev", None);
        let bin_snap = git
            .file_at_commit(dir.path(), &c_bin, "src/blob.bin")
            .await
            .unwrap();
        assert!(bin_snap.is_binary);
        assert!(bin_snap.content.is_empty());

        let bin_blame = git
            .file_blame(dir.path(), "src/blob.bin", None)
            .await
            .unwrap();
        assert!(bin_blame.is_binary);
        assert!(bin_blame.lines.is_empty());

        let missing_snap = git
            .file_at_commit(dir.path(), &c1, "src/new.rs")
            .await
            .unwrap();
        assert!(missing_snap.not_found);

        // Path traversal must be rejected
        assert!(git
            .file_history(dir.path(), "../outside.txt", 0, 10)
            .await
            .is_err());
        assert!(git
            .restore_file_from_commit(dir.path(), &c1, "../outside.txt")
            .await
            .is_err());
    }
}
