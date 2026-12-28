use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::git::commit_ops::{HeadCommitInfo, InProgressOperation};
use crate::git::diff::MAX_DIFF_BYTES;
use crate::git::log::parse_numstat_z;
use crate::git::{GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};
use crate::i18n::pick;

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

impl GitService {
    pub async fn status(&self, repo_path: &Path) -> Result<RepoStatus, String> {
        self.ensure_repo_root(repo_path)?;
        let bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["status", "--porcelain=v2", "--branch", "-z", "-uall"],
                GIT_IO_TIMEOUT,
            )
            .await
            .map_err(|err| {
                let (kind, msg) = self.classify_repo_git_error(repo_path, err);
                if matches!(kind, RepoErrorKind::Missing | RepoErrorKind::NotGit) {
                    encode_repo_error(kind, &msg)
                } else {
                    msg
                }
            })?;

        let mut status = parse_porcelain_v2_z(&bytes);
        if status.is_detached && status.branch.is_empty() {
            if let Ok(hash) = self
                .run_git(
                    Some(repo_path),
                    &["rev-parse", "--short", "HEAD"],
                    GIT_PROBE_TIMEOUT,
                )
                .await
            {
                let trimmed = hash.trim();
                if !trimmed.is_empty() {
                    status.branch = trimmed.to_string();
                }
            }
        }
        if status.branch.is_empty() {
            status.branch = "HEAD".to_string();
        }

        let need_staged_stats = !status.staged.is_empty();
        let need_unstaged_stats = status
            .unstaged
            .iter()
            .any(|f| f.status != "?" && f.status != "U");
        let worktree_inputs: Vec<(String, bool, bool)> = status
            .unstaged
            .iter()
            .map(|f| (f.path.clone(), f.status != "D", f.status == "?"))
            .collect();
        let repo_path_owned = repo_path.to_path_buf();

        let staged_stats_fut = async {
            if !need_staged_stats {
                return None;
            }
            self.run_git_raw_no_locks(
                Some(repo_path),
                &["diff", "--cached", "--no-ext-diff", "--numstat", "-M", "-z"],
                GIT_IO_TIMEOUT,
            )
            .await
            .ok()
            .map(|out| parse_numstat_z(&out))
        };

        let unstaged_stats_fut = async {
            if !need_unstaged_stats {
                return None;
            }
            self.run_git_raw_no_locks(
                Some(repo_path),
                &["diff", "--no-ext-diff", "--numstat", "-M", "-z"],
                GIT_IO_TIMEOUT,
            )
            .await
            .ok()
            .map(|out| parse_numstat_z(&out))
        };

        let worktree_meta_fut = async {
            if worktree_inputs.is_empty() {
                return Vec::new();
            }
            tokio::task::spawn_blocking(move || {
                collect_worktree_metadata(&repo_path_owned, &worktree_inputs)
            })
            .await
            .unwrap_or_default()
        };

        let (staged_stats, unstaged_stats, worktree_meta, in_progress_op, head_commit) = tokio::join!(
            staged_stats_fut,
            unstaged_stats_fut,
            worktree_meta_fut,
            self.read_in_progress_operation(repo_path),
            self.read_head_commit_info(repo_path, status.is_initial_commit),
        );

        if let Some(stats) = staged_stats.as_ref() {
            merge_status_numstat(&mut status.staged, stats);
        }
        if let Some(stats) = unstaged_stats.as_ref() {
            merge_status_numstat(&mut status.unstaged, stats);
        }
        for (file, meta) in status.unstaged.iter_mut().zip(worktree_meta) {
            file.worktree_stamp = meta.stamp;
            if file.status == "?" {
                if let Some(lines) = meta.untracked_additions {
                    file.additions = Some(lines);
                    file.deletions = Some(0);
                }
            }
        }
        if let Some(op) = in_progress_op {
            if op.kind == "merge" {
                status.is_merging = true;
                status.merge_head = Some(op.head.clone());
                status.merge_message = op.message.clone();
            }
            status.in_progress_op = Some(op);
        }
        status.head_commit = head_commit;
        Ok(status)
    }

    /// 批量读取仓库状态摘要：4 路动态并发池按需领取任务避免慢仓队头阻塞，单仓失败不影响其他仓库。
    pub async fn status_summaries(&self, paths: &[String]) -> Vec<RepoStatusSummary> {
        if paths.is_empty() {
            return Vec::new();
        }
        let next_idx = AtomicUsize::new(0);
        let (w0, w1, w2, w3) = tokio::join!(
            self.status_summary_worker(paths, &next_idx),
            self.status_summary_worker(paths, &next_idx),
            self.status_summary_worker(paths, &next_idx),
            self.status_summary_worker(paths, &next_idx),
        );
        let mut indexed = Vec::with_capacity(paths.len());
        indexed.extend(w0);
        indexed.extend(w1);
        indexed.extend(w2);
        indexed.extend(w3);
        indexed.sort_by_key(|(idx, _)| *idx);
        indexed.into_iter().map(|(_, summary)| summary).collect()
    }

    async fn status_summary_worker(
        &self,
        paths: &[String],
        next_idx: &AtomicUsize,
    ) -> Vec<(usize, RepoStatusSummary)> {
        let mut results = Vec::new();
        loop {
            let idx = next_idx.fetch_add(1, Ordering::Relaxed);
            let Some(path) = paths.get(idx) else {
                break;
            };
            results.push((idx, self.status_summary(path).await));
        }
        results
    }

    async fn status_summary(&self, raw_path: &str) -> RepoStatusSummary {
        let trimmed = raw_path.trim();
        let repo_path = Path::new(trimmed);
        if let Err((kind, err)) = self.check_repo_root(repo_path) {
            return RepoStatusSummary::failed_with_kind(trimmed, err, kind);
        }

        let (status_res, log_res, remote_res) = tokio::join!(
            self.run_git_raw_no_locks(
                Some(repo_path),
                &["status", "--porcelain=v2", "--branch", "-z", "-uall"],
                GIT_PROBE_TIMEOUT,
            ),
            self.run_git_raw_no_locks(
                Some(repo_path),
                &["log", "-1", "--format=%ct%x1f%h"],
                GIT_PROBE_TIMEOUT,
            ),
            self.run_git_raw_no_locks(Some(repo_path), &["remote"], GIT_PROBE_TIMEOUT),
        );

        let status_bytes = match status_res {
            Ok(bytes) => bytes,
            Err(err) => {
                let (kind, msg) = self.classify_repo_git_error(repo_path, err);
                return RepoStatusSummary::failed_with_kind(trimmed, msg, kind);
            }
        };
        let status = parse_porcelain_v2_z(&status_bytes);

        // 空仓库没有提交时 log 会失败，按无提交时间处理
        let (last_commit_at, short_hash) = match log_res {
            Ok(bytes) => parse_last_commit_line(&String::from_utf8_lossy(&bytes)),
            Err(_) => (None, None),
        };
        let has_remote = remote_res
            .map(|bytes| !String::from_utf8_lossy(&bytes).trim().is_empty())
            .unwrap_or(false);

        let branch = if status.is_detached {
            short_hash
        } else if status.branch.is_empty() {
            None
        } else {
            Some(status.branch.clone())
        };

        let change_count = count_changed_paths(&status);

        RepoStatusSummary {
            path: trimmed.to_string(),
            branch,
            is_detached: status.is_detached,
            upstream: status.upstream,
            ahead: status.ahead,
            behind: status.behind,
            change_count,
            last_commit_at,
            has_remote,
            error: None,
            error_kind: None,
        }
    }

    pub async fn stage_paths(&self, repo_path: &Path, paths: &[String]) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        let mut args = vec!["--literal-pathspecs", "add", "-A"];
        if !paths.is_empty() {
            args.push("--");
            args.extend(paths.iter().map(String::as_str));
        }
        self.run_git_raw(Some(repo_path), &args, None, GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn unstage_paths(&self, repo_path: &Path, paths: &[String]) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        let has_head = self
            .run_git_raw(
                Some(repo_path),
                &["rev-parse", "--verify", "--quiet", "HEAD"],
                None,
                GIT_PROBE_TIMEOUT,
            )
            .await
            .is_ok();

        let mut args = if has_head {
            vec!["--literal-pathspecs", "reset", "-q", "HEAD"]
        } else {
            vec!["--literal-pathspecs", "rm", "--cached", "-r", "-f", "--ignore-unmatch"]
        };

        if paths.is_empty() {
            if !has_head {
                args.push(".");
            }
        } else {
            args.push("--");
            args.extend(paths.iter().map(String::as_str));
        }

        self.run_git_raw(Some(repo_path), &args, None, GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn discard_paths(
        &self,
        repo_path: &Path,
        tracked_paths: &[String],
        untracked_paths: &[String],
    ) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;

        if tracked_paths.is_empty() && untracked_paths.is_empty() {
            return Ok(());
        }

        let mut to_clean: Vec<_> = untracked_paths.iter().map(String::as_str).collect();
        self.check_discard_paths(repo_path, tracked_paths, &mut to_clean, false).await?;

        let mut clean = vec!["--literal-pathspecs", "clean", "-f"];
        if !tracked_paths.is_empty() {
            // checkout 可能因索引锁等失败，必须先成功还原，再删除未跟踪文件。
            let mut args = vec!["--literal-pathspecs", "checkout", "--"];
            args.extend(tracked_paths.iter().map(String::as_str));
            self.run_git_raw(Some(repo_path), &args, None, GIT_IO_TIMEOUT)
                .await?;

            if !to_clean.is_empty() {
                // checkout 钩子可能重写目录或索引。仅恢复忽略规则时沿用预检的文件名单。
                let restored_ignore = tracked_paths
                    .iter()
                    .any(|path| Path::new(path).ends_with(".gitignore"));
                self.check_discard_paths(repo_path, &[], &mut to_clean, restored_ignore).await?;
                if restored_ignore {
                    clean.push("-x");
                }
            }
        }

        if to_clean.is_empty() {
            return Ok(());
        }
        clean.push("--");
        clean.extend(to_clean.iter().copied());
        self.run_git_raw(Some(repo_path), &clean, None, GIT_IO_TIMEOUT).await?;
        // git clean 跳过已被跟踪或忽略的文件时仍会返回成功。
        if to_clean.iter().any(|rel| repo_path.join(rel).symlink_metadata().is_ok()) {
            return Err(pick(
                self.locale.current(),
                "部分文件未被删除，请刷新后重试",
                "Some files were not removed. Refresh and retry.",
            )
            .to_string());
        }
        Ok(())
    }

    // -t 区分可还原的索引项 H、未跟踪项 ? 和冲突项 M。已消失的未跟踪项无需清理。
    async fn check_discard_paths(
        &self,
        repo_path: &Path,
        tracked: &[String],
        untracked: &mut Vec<&str>,
        include_ignored: bool,
    ) -> Result<(), String> {
        let mut list = vec!["--literal-pathspecs", "ls-files", "-t", "-z", "--cached"];
        if !untracked.is_empty() {
            list.push("--others");
            if !include_ignored {
                list.push("--exclude-standard");
            }
        }
        list.push("--");
        for path in tracked.iter().map(String::as_str).chain(untracked.iter().copied()) {
            self.check_file_restore_target(repo_path, path)?;
            list.push(path);
        }
        let raw = self.run_git_raw_no_locks(Some(repo_path), &list, GIT_IO_TIMEOUT).await?;
        let files: HashMap<_, _> = raw
            .split(|&b| b == 0)
            .filter_map(|entry| entry.get(2..).map(|path| (path, entry[0])))
            .collect();
        untracked.retain(|rel| repo_path.join(rel).symlink_metadata().is_ok());
        if tracked.iter().any(|path| files.get(path.as_bytes()) != Some(&b'H'))
            || untracked.iter().any(|path| files.get(path.as_bytes()) != Some(&b'?'))
        {
            return Err(pick(
                self.locale.current(),
                "所选文件的状态已变化，请刷新后重试",
                "A selected file has changed status. Refresh and retry.",
            )
            .to_string());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::git::branch::ConflictResolution;
    use crate::git::stash::StashPushMode;
    use crate::git::tests::init_temp_repo;
    use crate::i18n::{AppLocale, LocaleState};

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

    #[tokio::test]
    async fn unborn_head_stage_unstage_diff_and_commit_flow() {
        let dir = init_temp_repo();
        let file_rel = "笔记.txt";
        std::fs::write(dir.path().join(file_rel), "第一行\n第二行\n").unwrap();

        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        let s1 = git.status(dir.path()).await.unwrap();
        assert!(s1.is_initial_commit);
        assert_eq!(s1.staged.len(), 0);
        assert_eq!(s1.unstaged.len(), 1);
        assert_eq!(s1.unstaged[0].path, file_rel);
        assert_eq!(s1.unstaged[0].status, "?");

        let untracked_diff = git.diff_file(dir.path(), file_rel, false, true).await.unwrap();
        assert!(untracked_diff.is_untracked);
        assert_eq!(untracked_diff.additions, 2);

        git.stage_paths(dir.path(), &[file_rel.to_string()])
            .await
            .unwrap();
        let s2 = git.status(dir.path()).await.unwrap();
        assert_eq!(s2.staged.len(), 1);
        assert_eq!(s2.staged[0].status, "A");
        assert_eq!(s2.unstaged.len(), 0);

        let staged_diff = git.diff_file(dir.path(), file_rel, true, false).await.unwrap();
        assert!(staged_diff.staged);
        assert_eq!(staged_diff.additions, 2);

        git.unstage_paths(dir.path(), &[file_rel.to_string()])
            .await
            .unwrap();
        let s3 = git.status(dir.path()).await.unwrap();
        assert_eq!(s3.staged.len(), 0);
        assert_eq!(s3.unstaged.len(), 1);
        assert_eq!(s3.unstaged[0].status, "?");

        git.stage_paths(dir.path(), &[file_rel.to_string()])
            .await
            .unwrap();
        let commit_res = git
            .commit(dir.path(), "feat: 初始化中文笔记\n\n支持多行提交说明")
            .await
            .unwrap();
        assert!(!commit_res.hash.is_empty());
        assert_eq!(commit_res.branch, "main");

        let s4 = git.status(dir.path()).await.unwrap();
        assert!(!s4.is_initial_commit);
        assert!(s4.staged.is_empty());
        assert!(s4.unstaged.is_empty());
    }

    #[tokio::test]
    async fn working_file_operations_only_touch_literal_paths() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let selected = "x[1].txt";
        let other = "x1.txt";
        let paths = [selected.to_string()];
        for name in [selected, other] {
            std::fs::write(root.join(name), "base\n").unwrap();
        }

        git.stage_paths(root, &paths).await.unwrap();
        assert_eq!(git.status(root).await.unwrap().staged.len(), 1);
        git.stage_paths(root, &[]).await.unwrap();
        git.unstage_paths(root, &paths).await.unwrap();
        assert_eq!(git.status(root).await.unwrap().staged[0].path, other);
        git.stage_paths(root, &paths).await.unwrap();
        git.commit(root, "initial").await.unwrap();

        for name in [selected, other] {
            std::fs::write(root.join(name), format!("{name}\n")).unwrap();
        }
        let diff = git.diff_file(root, selected, false, false).await.unwrap();
        assert_eq!(diff.additions, 1);
        let raw = git.get_raw_diff(root, "working-file", Some(selected), None).await.unwrap();
        assert!(!raw.contains(other));
        git.stage_paths(root, &[]).await.unwrap();
        let raw = git.get_raw_diff(root, "staged-file", Some(selected), None).await.unwrap();
        assert!(!raw.contains(other));
        git.unstage_paths(root, &paths).await.unwrap();
        assert_eq!(git.status(root).await.unwrap().staged[0].path, other);
        git.unstage_paths(root, &[]).await.unwrap();
        git.discard_paths(root, &paths, &[]).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join(selected)).unwrap(), "base\n");
        assert_eq!(std::fs::read_to_string(root.join(other)).unwrap(), "x1.txt\n");

        std::fs::write(root.join(selected), "resolved\n").unwrap();
        git.resolve_conflict(root, selected, ConflictResolution::MarkResolved).await.unwrap();
        assert_eq!(git.status(root).await.unwrap().staged.len(), 1);
        // A delayed resolution request must not remove a file already resolved elsewhere.
        assert!(git.resolve_conflict(root, selected, ConflictResolution::Theirs).await.is_err());
        assert_eq!(std::fs::read_to_string(root.join(selected)).unwrap(), "resolved\n");
        git.stash_push(root, None, false, StashPushMode::All, &paths).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join(selected)).unwrap(), "base\n");
        assert_eq!(std::fs::read_to_string(root.join(other)).unwrap(), "x1.txt\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn discard_untracked_links_never_removes_the_target() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join("keep"), "keep").unwrap();
        std::os::unix::fs::symlink("keep", root.join("link")).unwrap();
        std::os::unix::fs::symlink("missing", root.join("broken")).unwrap();
        git.discard_paths(root, &[], &["link".into(), "broken".into()])
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(root.join("keep")).unwrap(), "keep");
        assert!(!root.join("link").is_symlink());
        assert!(!root.join("broken").is_symlink());
    }

    #[tokio::test]
    async fn discard_rejects_a_selection_replaced_by_a_directory_in_the_index() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::create_dir(root.join("entry")).unwrap();
        std::fs::write(root.join("entry/child"), "indexed").unwrap();
        std::fs::write(root.join("other"), "indexed").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::remove_file(root.join("entry/child")).unwrap();
        std::fs::remove_dir(root.join("entry")).unwrap();
        std::fs::write(root.join("entry"), "unsaved").unwrap();
        std::fs::write(root.join("other"), "unsaved").unwrap();

        let selection = ["other".into(), "entry".into()];
        assert!(git.discard_paths(root, &selection, &[]).await.is_err());
        for path in selection {
            assert_eq!(std::fs::read_to_string(root.join(path)).unwrap(), "unsaved");
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn whitespace_only_filename_is_not_an_empty_path() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join(" "), "base\n").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::write(root.join(" "), "edit\n").unwrap();
        let raw = git.get_raw_diff(root, "working-file", Some(" "), None).await.unwrap();
        assert!(raw.contains("+edit"));
        git.discard_paths(root, &[" ".into()], &[]).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join(" ")).unwrap(), "base\n");
        assert!(git.discard_paths(root, &[String::new()], &[]).await.is_err());
    }

    #[tokio::test]
    async fn discard_keeps_untracked_files_when_checkout_fails() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join("tracked"), "base").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::write(root.join("tracked"), "edit").unwrap();
        std::fs::write(root.join("new"), "keep").unwrap();
        std::fs::write(root.join(".git/index.lock"), "").unwrap();

        let result = git.discard_paths(root, &["tracked".into()], &["new".into()]).await;
        assert!(result.is_err());
        assert_eq!(std::fs::read_to_string(root.join("new")).unwrap(), "keep");
        assert_eq!(std::fs::read_to_string(root.join("tracked")).unwrap(), "edit");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn discard_rechecks_untracked_files_after_checkout_hooks() {
        use std::os::unix::fs::PermissionsExt;
        for script in ["git add -f -- new", "mv new saved && mkdir new && mv saved new/child"] {
            let dir = init_temp_repo();
            let root = dir.path();
            let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
            std::fs::write(root.join(".gitignore"), "new\n").unwrap();
            git.stage_paths(root, &[]).await.unwrap();
            git.commit(root, "base").await.unwrap();
            std::fs::write(root.join(".gitignore"), "").unwrap();
            std::fs::write(root.join("new"), "keep").unwrap();
            std::fs::write(root.join("other"), "keep").unwrap();
            let hook = root.join(".git/hooks/post-checkout");
            std::fs::write(&hook, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();

            let result = git.discard_paths(root, &[".gitignore".into()], &["new".into(), "other".into()]).await;
            assert!(result.is_err());
            let kept = if root.join("new").is_dir() { "new/child" } else { "new" };
            assert_eq!(std::fs::read_to_string(root.join(kept)).unwrap(), "keep");
            assert_eq!(std::fs::read_to_string(root.join("other")).unwrap(), "keep");
        }
    }

    #[tokio::test]
    async fn discard_mixed_selection_uses_ignore_rules_before_checkout() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let ignore = root.join(".gitignore");
        std::fs::write(&ignore, "notes.txt\n").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::write(&ignore, "").unwrap();
        std::fs::write(root.join("notes.txt"), "discard").unwrap();

        git.discard_paths(root, &[".gitignore".into()], &["notes.txt".into()])
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(ignore).unwrap(), "notes.txt\n");
        assert!(!root.join("notes.txt").exists());
    }

    #[tokio::test]
    async fn discard_mixed_selection_rejects_stale_paths_before_any_changes() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join(".gitignore"), "").unwrap();
        std::fs::write(root.join("tracked"), "keep").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::write(root.join(".gitignore"), "ignored\n").unwrap();
        for path in ["ignored", "new"] {
            std::fs::write(root.join(path), "keep").unwrap();
        }
        for stale in ["ignored", "tracked"] {
            assert!(git
                .discard_paths(root, &[".gitignore".into()], &["new".into(), stale.into()])
                .await
                .is_err());
            assert_eq!(std::fs::read_to_string(root.join(".gitignore")).unwrap(), "ignored\n");
            for path in ["ignored", "tracked", "new"] {
                assert!(root.join(path).is_file());
            }
        }
    }

    #[tokio::test]
    async fn discard_untracked_rejects_stale_or_unsafe_selections() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join("tracked"), "keep").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::write(root.join(".gitignore"), "ignored\n").unwrap();
        std::fs::write(root.join("ignored"), "keep").unwrap();
        std::fs::create_dir(root.join("directory")).unwrap();
        std::fs::write(root.join("directory/child"), "keep").unwrap();
        for path in ["tracked", "ignored", "directory", "."] {
            assert!(git.discard_paths(root, &[], &[path.into()]).await.is_err());
        }
        for path in ["tracked", "ignored", "directory/child"] {
            assert_eq!(std::fs::read_to_string(root.join(path)).unwrap(), "keep");
        }
        git.discard_paths(root, &[], &["missing".into()]).await.unwrap();
    }

    #[tokio::test]
    async fn status_summaries_report_changes_commit_time_and_per_repo_errors() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        let empty = git
            .status_summaries(&[dir.path().to_string_lossy().into_owned()])
            .await;
        assert_eq!(empty.len(), 1);
        assert!(empty[0].error.is_none());
        assert_eq!(empty[0].last_commit_at, None);

        std::fs::write(dir.path().join("a.txt"), b"one").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: init").await.unwrap();
        std::fs::write(dir.path().join("a.txt"), b"two").unwrap();
        std::fs::write(dir.path().join("新文件.txt"), b"new").unwrap();

        let missing = dir.path().join("missing").to_string_lossy().into_owned();
        let repo = dir.path().to_string_lossy().into_owned();
        let paths = vec![repo.clone(), missing.clone(), repo.clone(), repo.clone(), repo.clone()];
        let summaries = git.status_summaries(&paths).await;
        assert_eq!(summaries.len(), paths.len());

        let ok = &summaries[0];
        assert_eq!(ok.path, repo);
        assert!(ok.error.is_none());
        assert!(!ok.is_detached);
        assert!(ok.branch.is_some());
        assert_eq!(ok.upstream, None);
        assert_eq!(ok.change_count, 2);
        assert!(ok.last_commit_at.unwrap_or(0) > 0);

        assert_eq!(summaries[1].path, missing);
        assert!(summaries[1].error.is_some());
        assert_eq!(summaries[1].upstream, None);
        assert_eq!(summaries[4], summaries[0]);
    }

    #[tokio::test]
    async fn status_reports_line_stats_for_staged_unstaged_dual_renamed_and_untracked() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        // 1. 初始提交前（unborn HEAD）暂存文件即可采集行数
        std::fs::write(dir.path().join("init.txt"), "one\ntwo\nthree\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let unborn_status = git.status(dir.path()).await.unwrap();
        assert_eq!(unborn_status.staged.len(), 1);
        assert_eq!(unborn_status.staged[0].additions, Some(3));
        assert_eq!(unborn_status.staged[0].deletions, Some(0));

        // 创建初始提交作为后续比较基线
        std::fs::write(dir.path().join("dual.txt"), "alpha\nbeta\ngamma\n").unwrap();
        std::fs::write(
            dir.path().join("rename_old.txt"),
            "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("delete_staged.txt"), "d1\nd2\n").unwrap();
        std::fs::write(dir.path().join("delete_unstaged.txt"), "u1\nu2\nu3\n").unwrap();
        std::fs::write(dir.path().join("bin.dat"), b"\x89PNG\x00\x01").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat: seed").await.unwrap();

        // 2. 构造暂存变更：新增、重命名+修改、删除、二进制修改、MM 暂存部分
        std::fs::write(dir.path().join("staged_new.txt"), "n1\nn2\n").unwrap();
        std::fs::remove_file(dir.path().join("rename_old.txt")).unwrap();
        std::fs::write(
            dir.path().join("rename_new.txt"),
            "line1\nline2\nline3\nline4-edited\nline5\nline6\nline7\nline8\nline9\n",
        )
        .unwrap();
        std::fs::remove_file(dir.path().join("delete_staged.txt")).unwrap();
        std::fs::write(dir.path().join("bin.dat"), b"\x89PNG\x00\x02\x03").unwrap();
        std::fs::write(dir.path().join("dual.txt"), "alpha\nbeta-staged\ngamma\ndelta\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();

        // 3. 构造未暂存变更：MM 工作区部分、删除、中文路径无尾换行未跟踪文本、空未跟踪、二进制未跟踪
        std::fs::write(
            dir.path().join("dual.txt"),
            "alpha\nbeta-staged\ndelta\nepsilon\n",
        )
        .unwrap();
        std::fs::remove_file(dir.path().join("delete_unstaged.txt")).unwrap();
        std::fs::create_dir_all(dir.path().join("笔记")).unwrap();
        std::fs::write(dir.path().join("笔记/说明.md"), "第一行\r\n第二行").unwrap();
        std::fs::write(dir.path().join("empty.txt"), b"").unwrap();
        std::fs::write(dir.path().join("untracked.bin"), b"\x00\x01\x02").unwrap();

        let status = git.status(dir.path()).await.unwrap();

        fn find_file<'a>(list: &'a [StatusFile], path: &str) -> &'a StatusFile {
            list.iter()
                .find(|item| item.path == path)
                .unwrap_or_else(|| panic!("missing status file {path}"))
        }

        let staged_new = find_file(&status.staged, "staged_new.txt");
        assert_eq!((staged_new.additions, staged_new.deletions), (Some(2), Some(0)));

        let renamed = find_file(&status.staged, "rename_new.txt");
        assert_eq!(renamed.status, "R");
        assert_eq!((renamed.additions, renamed.deletions), (Some(2), Some(1)));

        let deleted_staged = find_file(&status.staged, "delete_staged.txt");
        assert_eq!(
            (deleted_staged.additions, deleted_staged.deletions),
            (Some(0), Some(2))
        );

        let bin_staged = find_file(&status.staged, "bin.dat");
        assert_eq!((bin_staged.additions, bin_staged.deletions), (None, None));

        let dual_staged = find_file(&status.staged, "dual.txt");
        assert_eq!(
            (dual_staged.additions, dual_staged.deletions),
            (Some(2), Some(1))
        );

        let dual_unstaged = find_file(&status.unstaged, "dual.txt");
        assert_eq!(
            (dual_unstaged.additions, dual_unstaged.deletions),
            (Some(1), Some(1))
        );

        let deleted_unstaged = find_file(&status.unstaged, "delete_unstaged.txt");
        assert_eq!(
            (deleted_unstaged.additions, deleted_unstaged.deletions),
            (Some(0), Some(3))
        );

        let untracked_zh = find_file(&status.unstaged, "笔记/说明.md");
        assert_eq!(
            (untracked_zh.additions, untracked_zh.deletions),
            (Some(2), Some(0))
        );

        let untracked_empty = find_file(&status.unstaged, "empty.txt");
        assert_eq!(
            (untracked_empty.additions, untracked_empty.deletions),
            (Some(0), Some(0))
        );

        let untracked_bin = find_file(&status.unstaged, "untracked.bin");
        assert_eq!(
            (untracked_bin.additions, untracked_bin.deletions),
            (None, None)
        );
    }

    #[tokio::test]
    async fn status_and_summary_classify_missing_and_not_git_repos() {
        let missing_holder = tempfile::tempdir().unwrap();
        let missing_path = missing_holder.path().join("moved-or-deleted");
        let plain_dir = tempfile::tempdir().unwrap();

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::ZhCn)));

        let summaries = git
            .status_summaries(&[
                missing_path.to_string_lossy().into_owned(),
                plain_dir.path().to_string_lossy().into_owned(),
            ])
            .await;
        assert_eq!(summaries.len(), 2);
        assert_eq!(summaries[0].error_kind, Some(RepoErrorKind::Missing));
        assert!(summaries[0].error.is_some());
        assert_eq!(summaries[1].error_kind, Some(RepoErrorKind::NotGit));
        assert!(summaries[1].error.is_some());

        let missing_err = git.status(&missing_path).await.unwrap_err();
        assert!(missing_err.starts_with("[[MONOGIT_REPO_ERR:missing]]"));

        let not_git_err = git.status(plain_dir.path()).await.unwrap_err();
        assert!(not_git_err.starts_with("[[MONOGIT_REPO_ERR:not-git]]"));

        let log_not_git_err = git.log_page(plain_dir.path(), 0, 20, false).await.unwrap_err();
        assert!(log_not_git_err.starts_with("[[MONOGIT_REPO_ERR:not-git]]"));

        // Broken .git file pointing to nonexistent gitdir still classifies as NotGit
        std::fs::write(
            plain_dir.path().join(".git"),
            "gitdir: /nonexistent/path/to/gitdir\n",
        )
        .unwrap();
        let broken_summary = git
            .status_summaries(&[plain_dir.path().to_string_lossy().into_owned()])
            .await;
        assert_eq!(broken_summary[0].error_kind, Some(RepoErrorKind::NotGit));
        let broken_status_err = git.status(plain_dir.path()).await.unwrap_err();
        assert!(broken_status_err.starts_with("[[MONOGIT_REPO_ERR:not-git]]"));
    }
}
