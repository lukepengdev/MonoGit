use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::de::DeserializeOwned;
use serde::Serialize;
use tokio::sync::Semaphore;

use crate::db::{now_unix_millis, Database};
use crate::git::log::{decode_git_path, validate_date_ymd};
use crate::git::{is_unborn_or_missing_head_error, GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};
use crate::i18n::pick;

use super::analytics::{
    build_repo_overview_row, collect_code_stats_sync, collect_porcelain_dirty_fingerprint,
    collect_tracked_code_snapshot_sync, compute_loc_growth_weeks, compute_streaks,
    deterministic_fingerprint_hex, extract_emails_from_config_z, fallback_utc_today_ymd,
    normalize_email_filter, parse_churn_files_log, parse_day_commits_log, parse_heatmap_log,
    parse_numstat_totals, parse_overview_commits_log, TrackedCodeCandidate,
};
use super::{
    BloatRadarOptions, CachedOverviewCommit, GlobalAuthorEmailStat, GlobalDayCommitItem,
    HeatmapDayBucket, OverviewGlobalInsights, RepoActivityHeatmap, RepoBloatRadar, RepoCodeStats,
    RepoOverviewStatRow, StaleFileStat, BLOAT_RADAR_TOP_LIMIT, MAX_HEATMAP_DAYS,
    OVERVIEW_CONCURRENCY_LIMIT,
};

const CACHE_KIND_CODE_STATS: &str = "code_stats";
const CACHE_KIND_ACTIVITY_HEATMAP: &str = "activity_heatmap";
const CACHE_KIND_OVERVIEW_COMMITS: &str = "overview_commits";
const CACHE_KIND_BLOAT_RADAR: &str = "bloat_radar";

struct OverviewCommitsQuery<'a> {
    days_window: u32,
    year: Option<u32>,
    with_merges: bool,
    today_ymd: &'a str,
    force_refresh: bool,
}

trait TimedStatsResult {
    fn mark_cache_hit(&mut self, elapsed_ms: u64);
}

impl TimedStatsResult for RepoCodeStats {
    fn mark_cache_hit(&mut self, elapsed_ms: u64) {
        self.from_cache = true;
        self.elapsed_ms = elapsed_ms;
    }
}

impl TimedStatsResult for RepoActivityHeatmap {
    fn mark_cache_hit(&mut self, elapsed_ms: u64) {
        self.from_cache = true;
        self.elapsed_ms = elapsed_ms;
    }
}

impl TimedStatsResult for RepoBloatRadar {
    fn mark_cache_hit(&mut self, elapsed_ms: u64) {
        self.from_cache = true;
        self.elapsed_ms = elapsed_ms;
    }
}

fn read_stats_cache<T: DeserializeOwned>(
    db: Option<&Database>,
    force_refresh: bool,
    cache_key: &str,
    fingerprint: Option<&str>,
) -> Option<T> {
    if force_refresh {
        return None;
    }
    let (Some(database), Some(fp)) = (db, fingerprint) else {
        return None;
    };
    let payload_json = database.stats_cache_get(cache_key, fp).ok()??;
    serde_json::from_str::<T>(&payload_json).ok()
}

fn read_timed_stats_cache<T: DeserializeOwned + TimedStatsResult>(
    db: Option<&Database>,
    force_refresh: bool,
    cache_key: &str,
    fingerprint: Option<&str>,
    started: Instant,
) -> Option<T> {
    let mut cached = read_stats_cache::<T>(db, force_refresh, cache_key, fingerprint)?;
    cached.mark_cache_hit(started.elapsed().as_millis() as u64);
    Some(cached)
}

fn write_stats_cache<T: Serialize>(
    db: Option<&Database>,
    cache_key: &str,
    repo_key: &str,
    kind: &str,
    fingerprint: Option<&str>,
    value: &T,
) {
    let (Some(database), Some(fp)) = (db, fingerprint) else {
        return;
    };
    if let Ok(payload_json) = serde_json::to_string(value) {
        let _ = database.stats_cache_set(cache_key, repo_key, kind, fp, &payload_json);
    }
}

fn merge_config_email_lists<const N: usize>(outputs: [Option<Vec<u8>>; N]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut emails = Vec::new();
    for bytes in outputs.into_iter().flatten() {
        extract_emails_from_config_z(&bytes, &mut seen, &mut emails);
    }
    emails
}

async fn collect_dirty_worktree_fingerprint(
    repo_path: &Path,
    head_oid: &str,
    today_ymd: &str,
    extra_part: Option<&[u8]>,
    status_res: Result<Vec<u8>, String>,
) -> String {
    let status_bytes = status_res.unwrap_or_default();
    let repo_owned = repo_path.to_path_buf();
    let dirty_sig = tokio::task::spawn_blocking(move || {
        collect_porcelain_dirty_fingerprint(&repo_owned, &status_bytes)
    })
    .await
    .unwrap_or_else(|_| "err".to_string());

    match extra_part {
        Some(extra) => deterministic_fingerprint_hex(&[
            head_oid.as_bytes(),
            today_ymd.as_bytes(),
            extra,
            dirty_sig.as_bytes(),
        ]),
        None => deterministic_fingerprint_hex(&[
            head_oid.as_bytes(),
            today_ymd.as_bytes(),
            dirty_sig.as_bytes(),
        ]),
    }
}

async fn resolve_local_today_ymd() -> String {
    #[cfg(unix)]
    {
        use std::process::Stdio;
        use std::time::Duration;
        use tokio::process::Command;
        use tokio::time::timeout;

        let fut = async {
            let output = Command::new("date")
                .arg("+%Y-%m-%d")
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output()
                .await
                .ok()?;
            if !output.status.success() {
                return None;
            }
            let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
            crate::git::log::parse_date_ymd(&text)?;
            Some(text)
        };
        if let Ok(Some(ymd)) = timeout(Duration::from_secs(2), fut).await {
            return ymd;
        }
    }
    fallback_utc_today_ymd()
}

impl GitService {
    async fn resolve_head_full_oid(&self, repo_path: &Path) -> String {
        match self
            .run_git_raw_no_locks(Some(repo_path), &["rev-parse", "HEAD"], GIT_PROBE_TIMEOUT)
            .await
        {
            Ok(bytes) => {
                let trimmed = String::from_utf8_lossy(&bytes).trim().to_string();
                if trimmed.is_empty() {
                    "unborn".to_string()
                } else {
                    trimmed
                }
            }
            Err(_) => "unborn".to_string(),
        }
    }

    async fn resolve_head_short_hash(&self, repo_path: &Path) -> Option<String> {
        let bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--short", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .ok()?;
        let trimmed = String::from_utf8_lossy(&bytes).trim().to_string();
        (!trimmed.is_empty()).then_some(trimmed)
    }

    async fn read_config_list_z(
        &self,
        cwd: Option<&Path>,
        scope_flag: Option<&str>,
    ) -> Option<Vec<u8>> {
        let mut args = vec!["config"];
        if let Some(flag) = scope_flag {
            args.push(flag);
        }
        args.extend(["--list", "-z"]);
        self.run_git_raw_no_locks(cwd, &args, GIT_PROBE_TIMEOUT)
            .await
            .ok()
    }

    async fn collect_repo_config_emails(&self, repo_path: &Path) -> Vec<String> {
        let (local_res, effective_res) = tokio::join!(
            self.read_config_list_z(Some(repo_path), Some("--local")),
            self.read_config_list_z(Some(repo_path), None),
        );
        merge_config_email_lists([local_res, effective_res])
    }

    async fn collect_global_config_emails(&self) -> Vec<String> {
        let global_res = self.read_config_list_z(None, Some("--global")).await;
        merge_config_email_lists([global_res])
    }

    async fn collect_all_config_emails(&self, repo_path: &Path) -> Vec<String> {
        let (local_res, effective_res, global_res) = tokio::join!(
            self.read_config_list_z(Some(repo_path), Some("--local")),
            self.read_config_list_z(Some(repo_path), None),
            self.read_config_list_z(Some(repo_path), Some("--global")),
        );
        merge_config_email_lists([local_res, effective_res, global_res])
    }

    async fn run_porcelain_status(
        &self,
        repo_path: &Path,
        include_untracked: bool,
    ) -> Result<Vec<u8>, String> {
        let args: &[&str] = if include_untracked {
            &["status", "--porcelain=v1", "-z", "-uall"]
        } else {
            &["status", "--porcelain=v1", "-z", "-uno"]
        };
        self.run_git_raw_no_locks(Some(repo_path), args, GIT_IO_TIMEOUT)
            .await
    }

    async fn collect_repo_files(
        &self,
        repo_path: &Path,
        include_untracked: bool,
    ) -> Result<Vec<String>, String> {
        let tracked_fut =
            self.run_git_raw_no_locks(Some(repo_path), &["ls-files", "-z"], GIT_IO_TIMEOUT);
        let untracked_fut = async {
            if include_untracked {
                self.run_git_raw_no_locks(
                    Some(repo_path),
                    &["ls-files", "--others", "--exclude-standard", "-z"],
                    GIT_IO_TIMEOUT,
                )
                .await
            } else {
                Ok(Vec::new())
            }
        };

        let (tracked_res, untracked_res) = tokio::join!(tracked_fut, untracked_fut);
        let tracked_bytes = tracked_res?;
        let untracked_bytes = untracked_res?;

        let mut seen = HashSet::new();
        let mut paths = Vec::new();
        for raw in tracked_bytes
            .split(|&b| b == 0)
            .chain(untracked_bytes.split(|&b| b == 0))
        {
            if raw.is_empty() {
                continue;
            }
            let rel = String::from_utf8_lossy(raw).into_owned();
            if self.validate_repo_relative_path(&rel).is_ok() && seen.insert(rel.clone()) {
                paths.push(rel);
            }
        }
        Ok(paths)
    }

    /// 扫描当前工作区代码体量统计（无缓存版本，主要供内部及无 DB 单测调用）。
    pub async fn repo_code_stats(
        &self,
        repo_path: &Path,
        include_untracked: Option<bool>,
        force_refresh: Option<bool>,
    ) -> Result<RepoCodeStats, String> {
        self.repo_code_stats_with_cache(repo_path, include_untracked, force_refresh, None)
            .await
    }

    /// 扫描当前工作区代码体量统计（接入 SQLite 轻量指纹缓存：干净仓秒命中，脏文件变更自动失效）。
    pub async fn repo_code_stats_with_cache(
        &self,
        repo_path: &Path,
        include_untracked: Option<bool>,
        force_refresh: Option<bool>,
        db: Option<&Database>,
    ) -> Result<RepoCodeStats, String> {
        self.ensure_repo_root(repo_path)?;
        let started = Instant::now();
        let scanned_at = now_unix_millis();
        let with_untracked = include_untracked.unwrap_or(true);
        let force = force_refresh.unwrap_or(false);
        let repo_key = repo_path.to_string_lossy().into_owned();
        let cache_key = format!("code_stats:{repo_key}:untracked={with_untracked}");

        let fingerprint = if db.is_some() {
            let (head_oid, status_res, today_ymd) = tokio::join!(
                self.resolve_head_full_oid(repo_path),
                self.run_porcelain_status(repo_path, with_untracked),
                resolve_local_today_ymd(),
            );
            Some(
                collect_dirty_worktree_fingerprint(
                    repo_path,
                    &head_oid,
                    &today_ymd,
                    None,
                    status_res,
                )
                .await,
            )
        } else {
            None
        };

        if let Some(cached) = read_timed_stats_cache::<RepoCodeStats>(
            db,
            force,
            &cache_key,
            fingerprint.as_deref(),
            started,
        ) {
            return Ok(cached);
        }

        let recent_numstat_fut = self.run_git_raw_no_locks(
            Some(repo_path),
            &[
                "log",
                "--since=30 days ago",
                "--no-merges",
                "--numstat",
                "--format=",
            ],
            GIT_IO_TIMEOUT,
        );

        let (paths_res, recent_res, head_short_hash) = tokio::join!(
            self.collect_repo_files(repo_path, with_untracked),
            recent_numstat_fut,
            self.resolve_head_short_hash(repo_path),
        );

        let paths = paths_res?;
        let (recent_30d_added, recent_30d_deleted) = match recent_res {
            Ok(bytes) => parse_numstat_totals(&String::from_utf8_lossy(&bytes)),
            Err(err) if is_unborn_or_missing_head_error(&err) => (0, 0),
            Err(err) => return Err(err),
        };

        let repo_owned = repo_path.to_path_buf();
        let (excluded_count, languages, largest_files) =
            tokio::task::spawn_blocking(move || collect_code_stats_sync(&repo_owned, paths))
                .await
                .map_err(|err| format!("Failed to scan repository code stats: {err}"))?;

        let result = RepoCodeStats {
            head_short_hash,
            scanned_at,
            from_cache: false,
            elapsed_ms: started.elapsed().as_millis() as u64,
            excluded_count,
            languages,
            largest_files,
            recent_30d_added,
            recent_30d_deleted,
        };

        write_stats_cache(
            db,
            &cache_key,
            &repo_key,
            CACHE_KIND_CODE_STATS,
            fingerprint.as_deref(),
            &result,
        );

        Ok(result)
    }

    /// 扫描单仓库提交活跃热力图（无缓存版本）。
    pub async fn repo_activity_heatmap(
        &self,
        repo_path: &Path,
        days: Option<u32>,
        include_merges: Option<bool>,
        author_emails: Option<Vec<String>>,
        force_refresh: Option<bool>,
    ) -> Result<RepoActivityHeatmap, String> {
        self.repo_activity_heatmap_with_cache(
            repo_path,
            days,
            include_merges,
            author_emails,
            force_refresh,
            None,
        )
        .await
    }

    /// 扫描单仓库提交活跃热力图（接入 SQLite 指纹缓存）。
    pub async fn repo_activity_heatmap_with_cache(
        &self,
        repo_path: &Path,
        days: Option<u32>,
        include_merges: Option<bool>,
        author_emails: Option<Vec<String>>,
        force_refresh: Option<bool>,
        db: Option<&Database>,
    ) -> Result<RepoActivityHeatmap, String> {
        self.ensure_repo_root(repo_path)?;
        let started = Instant::now();
        let scanned_at = now_unix_millis();

        let days_window = days.unwrap_or(365).clamp(1, MAX_HEATMAP_DAYS);
        let with_merges = include_merges.unwrap_or(true);
        let force = force_refresh.unwrap_or(false);

        let mut normalized_filter: Vec<String> = author_emails
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .map(|e| e.trim().to_ascii_lowercase())
            .filter(|e| !e.is_empty())
            .collect();
        normalized_filter.sort_unstable();
        normalized_filter.dedup();
        let email_key = if normalized_filter.is_empty() {
            "*".to_string()
        } else {
            normalized_filter.join(",")
        };
        let repo_key = repo_path.to_string_lossy().into_owned();
        let cache_key =
            format!("heatmap:{repo_key}:days={days_window}:merges={with_merges}:emails={email_key}");

        let (head_oid, detected_emails, today_ymd) = tokio::join!(
            self.resolve_head_full_oid(repo_path),
            self.collect_all_config_emails(repo_path),
            resolve_local_today_ymd(),
        );

        let detected_joined = detected_emails.join(",");
        let fingerprint = deterministic_fingerprint_hex(&[
            head_oid.as_bytes(),
            today_ymd.as_bytes(),
            detected_joined.as_bytes(),
        ]);

        if let Some(cached) = read_timed_stats_cache::<RepoActivityHeatmap>(
            db,
            force,
            &cache_key,
            Some(fingerprint.as_str()),
            started,
        ) {
            return Ok(cached);
        }

        let since_arg = format!("--since={days_window} days ago");
        let mut log_args = vec!["log", since_arg.as_str()];
        if !with_merges {
            log_args.push("--no-merges");
        }
        log_args.push("--format=---COMMIT%x1f%H%x1f%aI%x1f%ae");
        log_args.push("--numstat");

        let (log_res, head_short_hash) = tokio::join!(
            self.run_git_raw_no_locks(Some(repo_path), &log_args, GIT_IO_TIMEOUT),
            self.resolve_head_short_hash(repo_path),
        );

        let result = match log_res {
            Ok(log_bytes) => {
                let parsed = parse_heatmap_log(
                    &String::from_utf8_lossy(&log_bytes),
                    author_emails.as_deref(),
                );
                let day_list: Vec<HeatmapDayBucket> = parsed.days.into_values().collect();
                let active_date_keys: Vec<String> =
                    day_list.iter().map(|b| b.date.clone()).collect();
                let (current_streak_days, longest_streak_days) =
                    compute_streaks(&active_date_keys, &today_ymd);
                let active_days = day_list.len() as u32;

                RepoActivityHeatmap {
                    head_short_hash,
                    scanned_at,
                    from_cache: false,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    total_commits: parsed.total_commits,
                    current_streak_days,
                    longest_streak_days,
                    active_days,
                    days: day_list,
                    hourly_counts: parsed.hourly_counts,
                    detected_emails,
                }
            }
            Err(err) if is_unborn_or_missing_head_error(&err) => RepoActivityHeatmap {
                head_short_hash,
                scanned_at,
                from_cache: false,
                elapsed_ms: started.elapsed().as_millis() as u64,
                total_commits: 0,
                current_streak_days: 0,
                longest_streak_days: 0,
                active_days: 0,
                days: Vec::new(),
                hourly_counts: vec![0u32; 24],
                detected_emails,
            },
            Err(err) => return Err(err),
        };

        write_stats_cache(
            db,
            &cache_key,
            &repo_key,
            CACHE_KIND_ACTIVITY_HEATMAP,
            Some(fingerprint.as_str()),
            &result,
        );

        Ok(result)
    }

    async fn load_overview_repo_commits(
        &self,
        repo_path: &Path,
        query: &OverviewCommitsQuery<'_>,
        db: Option<&Database>,
    ) -> Result<(Vec<CachedOverviewCommit>, bool), String> {
        let head_oid = self.resolve_head_full_oid(repo_path).await;
        let window_key = match query.year {
            Some(y) => format!("y{y:04}"),
            None => format!("d{}", query.days_window),
        };
        let repo_key = repo_path.to_string_lossy().into_owned();
        let cache_key = format!(
            "overview_commits:{repo_key}:{window_key}:merges={}",
            query.with_merges
        );
        let fingerprint =
            deterministic_fingerprint_hex(&[head_oid.as_bytes(), query.today_ymd.as_bytes()]);

        if let Some(cached) = read_stats_cache::<Vec<CachedOverviewCommit>>(
            db,
            query.force_refresh,
            &cache_key,
            Some(fingerprint.as_str()),
        ) {
            return Ok((cached, true));
        }

        let mut args: Vec<String> = vec!["log".to_string()];
        if let Some(y) = query.year {
            args.push(format!("--after={y:04}-01-01 00:00:00"));
            args.push(format!("--before={y:04}-12-31 23:59:59"));
        } else {
            args.push(format!("--since={} days ago", query.days_window));
        }
        if !query.with_merges {
            args.push("--no-merges".to_string());
        }
        args.push("--format=---COMMIT%x1f%H%x1f%aI%x1f%ae".to_string());
        args.push("--numstat".to_string());

        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let commits = match self
            .run_git_raw_no_locks(Some(repo_path), &refs, GIT_IO_TIMEOUT)
            .await
        {
            Ok(bytes) => parse_overview_commits_log(&String::from_utf8_lossy(&bytes), query.year),
            Err(err) if is_unborn_or_missing_head_error(&err) => Vec::new(),
            Err(err) => return Err(err),
        };

        write_stats_cache(
            db,
            &cache_key,
            &repo_key,
            CACHE_KIND_OVERVIEW_COMMITS,
            Some(fingerprint.as_str()),
            &commits,
        );

        Ok((commits, false))
    }

    /// 跨仓库全局统计驾驶舱（并发限流 4、SHA 全局去重、邮箱自动采集与过滤、复用 SQLite 指纹缓存）。
    #[allow(clippy::too_many_arguments)]
    pub async fn overview_global_insights_with_cache(
        &self,
        repo_paths: &[String],
        days: Option<u32>,
        year: Option<u32>,
        author_emails: Option<Vec<String>>,
        include_all_authors: Option<bool>,
        include_merges: Option<bool>,
        force_refresh: Option<bool>,
        db: Option<&Database>,
    ) -> Result<OverviewGlobalInsights, String> {
        let locale = self.locale.current();
        if let Some(y) = year {
            if !(1900..=9999).contains(&y) {
                return Err(pick(
                    locale,
                    "统计年份超出有效范围（1900–9999）",
                    "Statistics year out of valid range (1900-9999)",
                )
                .to_string());
            }
        }

        let started = Instant::now();
        let scanned_at = now_unix_millis();
        let days_window = days.unwrap_or(365).clamp(1, MAX_HEATMAP_DAYS);
        let with_merges = include_merges.unwrap_or(true);
        let force = force_refresh.unwrap_or(false);

        let mut seen_repos = HashSet::new();
        let mut unique_paths: Vec<String> = Vec::new();
        for raw in repo_paths {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && seen_repos.insert(trimmed.to_string()) {
                unique_paths.push(trimmed.to_string());
            }
        }

        let (global_emails, today_ymd) = tokio::join!(
            self.collect_global_config_emails(),
            resolve_local_today_ymd(),
        );

        struct PerRepoResult {
            idx: usize,
            row: RepoOverviewStatRow,
            commits: Vec<CachedOverviewCommit>,
            local_emails: Vec<String>,
            cache_hit: bool,
        }

        let semaphore = Semaphore::new(OVERVIEW_CONCURRENCY_LIMIT);
        let next_idx = AtomicUsize::new(0);
        let worker = || async {
            let mut results: Vec<PerRepoResult> = Vec::new();
            loop {
                let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                let Some(repo_str) = unique_paths.get(idx) else {
                    break;
                };
                let Ok(_permit) = semaphore.acquire().await else {
                    break;
                };
                let repo_path = Path::new(repo_str);
                if let Err(err) = self.ensure_repo_root(repo_path) {
                    results.push(PerRepoResult {
                        idx,
                        row: RepoOverviewStatRow {
                            repo_path: repo_str.clone(),
                            primary_language_key: None,
                            primary_language_name: None,
                            secondary_language_name: None,
                            sloc: 0,
                            total_files: 0,
                            recent_30d_added: 0,
                            recent_30d_deleted: 0,
                            recent_30d_net: 0,
                            error: Some(err),
                        },
                        commits: Vec::new(),
                        local_emails: Vec::new(),
                        cache_hit: false,
                    });
                    continue;
                }

                let commits_query = OverviewCommitsQuery {
                    days_window,
                    year,
                    with_merges,
                    today_ymd: &today_ymd,
                    force_refresh: force,
                };
                let (code_res, commits_res, local_emails) = tokio::join!(
                    self.repo_code_stats_with_cache(repo_path, Some(true), Some(force), db),
                    self.load_overview_repo_commits(repo_path, &commits_query, db),
                    self.collect_repo_config_emails(repo_path),
                );

                match (code_res, commits_res) {
                    (Ok(code_stats), Ok((commits, commits_cached))) => {
                        let row = build_repo_overview_row(repo_str, &code_stats);
                        results.push(PerRepoResult {
                            idx,
                            row,
                            commits,
                            local_emails,
                            cache_hit: code_stats.from_cache && commits_cached,
                        });
                    }
                    (Err(err), _) | (_, Err(err)) => {
                        results.push(PerRepoResult {
                            idx,
                            row: RepoOverviewStatRow {
                                repo_path: repo_str.clone(),
                                primary_language_key: None,
                                primary_language_name: None,
                                secondary_language_name: None,
                                sloc: 0,
                                total_files: 0,
                                recent_30d_added: 0,
                                recent_30d_deleted: 0,
                                recent_30d_net: 0,
                                error: Some(err),
                            },
                            commits: Vec::new(),
                            local_emails,
                            cache_hit: false,
                        });
                    }
                }
            }
            results
        };

        let (w0, w1, w2, w3) = tokio::join!(worker(), worker(), worker(), worker());
        let mut combined: Vec<PerRepoResult> = Vec::with_capacity(unique_paths.len());
        combined.extend(w0);
        combined.extend(w1);
        combined.extend(w2);
        combined.extend(w3);
        combined.sort_by_key(|item| item.idx);

        let mut configured_lower: HashSet<String> = HashSet::new();
        let mut email_display: HashMap<String, String> = HashMap::new();
        for email in &global_emails {
            let norm = email.to_ascii_lowercase();
            if configured_lower.insert(norm.clone()) {
                email_display.entry(norm).or_insert_with(|| email.clone());
            }
        }

        let mut seen_hashes: HashSet<String> = HashSet::new();
        let mut deduped_commits: Vec<CachedOverviewCommit> = Vec::new();
        let mut email_commit_counts: HashMap<String, u32> = HashMap::new();

        let mut repos: Vec<RepoOverviewStatRow> = Vec::with_capacity(combined.len());
        let mut cache_hits: u32 = 0;

        for item in combined {
            if item.cache_hit {
                cache_hits = cache_hits.saturating_add(1);
            }
            for email in item.local_emails {
                let norm = email.to_ascii_lowercase();
                configured_lower.insert(norm.clone());
                email_display.entry(norm).or_insert(email);
            }
            for commit in item.commits {
                if seen_hashes.insert(commit.hash.clone()) {
                    let norm = commit.author_email.trim().to_ascii_lowercase();
                    if !norm.is_empty() {
                        *email_commit_counts.entry(norm.clone()).or_insert(0) += 1;
                        email_display
                            .entry(norm)
                            .or_insert_with(|| commit.author_email.trim().to_string());
                    }
                    deduped_commits.push(commit);
                }
            }
            repos.push(item.row);
        }

        let mut all_known_emails: HashSet<String> = configured_lower.clone();
        all_known_emails.extend(email_commit_counts.keys().cloned());
        let mut author_email_stats: Vec<GlobalAuthorEmailStat> = all_known_emails
            .into_iter()
            .map(|norm| GlobalAuthorEmailStat {
                email: email_display.get(&norm).cloned().unwrap_or_else(|| norm.clone()),
                commits: email_commit_counts.get(&norm).copied().unwrap_or(0),
                is_configured: configured_lower.contains(&norm),
            })
            .collect();
        author_email_stats.sort_by(|a, b| {
            b.is_configured
                .cmp(&a.is_configured)
                .then_with(|| b.commits.cmp(&a.commits))
                .then_with(|| a.email.cmp(&b.email))
        });

        let active_email_filter: Option<HashSet<String>> = if include_all_authors.unwrap_or(false) {
            None
        } else if let Some(requested) = author_emails.as_deref() {
            normalize_email_filter(Some(requested))
        } else {
            Some(configured_lower)
        };

        let mut total_commits: u32 = 0;
        let mut days_map: BTreeMap<String, HeatmapDayBucket> = BTreeMap::new();
        let mut hourly_counts = vec![0u32; 24];

        for commit in deduped_commits {
            if let Some(ref allowed) = active_email_filter {
                let norm = commit.author_email.trim().to_ascii_lowercase();
                if !allowed.contains(&norm) {
                    continue;
                }
            }
            total_commits = total_commits.saturating_add(1);
            if let Some(slot) = hourly_counts.get_mut(commit.hour as usize) {
                *slot = slot.saturating_add(1);
            }
            let bucket = days_map
                .entry(commit.date_ymd.clone())
                .or_insert_with(|| HeatmapDayBucket {
                    date: commit.date_ymd.clone(),
                    commits: 0,
                    additions: 0,
                    deletions: 0,
                });
            bucket.commits = bucket.commits.saturating_add(1);
            bucket.additions = bucket.additions.saturating_add(commit.additions);
            bucket.deletions = bucket.deletions.saturating_add(commit.deletions);
        }

        let today_commits = days_map.get(&today_ymd).map(|d| d.commits).unwrap_or(0);
        let day_list: Vec<HeatmapDayBucket> = days_map.into_values().collect();
        let active_date_keys: Vec<String> = day_list.iter().map(|b| b.date.clone()).collect();
        let (current_streak_days, longest_streak_days) =
            compute_streaks(&active_date_keys, &today_ymd);

        let repo_count = repos.iter().filter(|r| r.error.is_none()).count() as u32;
        let total_sloc: u64 = repos
            .iter()
            .filter(|r| r.error.is_none())
            .map(|r| r.sloc)
            .sum();
        let total_files: u32 = repos
            .iter()
            .filter(|r| r.error.is_none())
            .map(|r| r.total_files)
            .sum();
        let recent_30d_added: u64 = repos
            .iter()
            .filter(|r| r.error.is_none())
            .map(|r| r.recent_30d_added)
            .sum();
        let recent_30d_deleted: u64 = repos
            .iter()
            .filter(|r| r.error.is_none())
            .map(|r| r.recent_30d_deleted)
            .sum();

        Ok(OverviewGlobalInsights {
            scanned_at,
            elapsed_ms: started.elapsed().as_millis() as u64,
            cache_hits,
            repo_count,
            total_commits,
            current_streak_days,
            longest_streak_days,
            today_commits,
            total_sloc,
            total_files,
            recent_30d_added,
            recent_30d_deleted,
            days: day_list,
            hourly_counts,
            author_emails: author_email_stats,
            repos,
        })
    }

    /// 并行拉取多个仓库在指定日期 `YYYY-MM-DD` 的提交明细，全局按 commit SHA 去重并按时间降序返回。
    pub async fn overview_day_commits(
        &self,
        repo_paths: &[String],
        date_ymd: &str,
        author_emails: Option<Vec<String>>,
        include_all_authors: Option<bool>,
        include_merges: Option<bool>,
    ) -> Result<Vec<GlobalDayCommitItem>, String> {
        let locale = self.locale.current();
        let valid_date = validate_date_ymd(date_ymd).ok_or_else(|| {
            pick(
                locale,
                "非法的日期筛选格式，应为 YYYY-MM-DD",
                "Invalid date filter format; expected YYYY-MM-DD",
            )
            .to_string()
        })?;

        let all_authors = include_all_authors.unwrap_or(false);
        let explicit_filter = if all_authors {
            None
        } else {
            normalize_email_filter(author_emails.as_deref())
        };
        if let Some(ref set) = explicit_filter {
            if set.is_empty() {
                return Ok(Vec::new());
            }
        }

        let mut seen_repos = HashSet::new();
        let mut unique_paths: Vec<String> = Vec::new();
        for raw in repo_paths {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && seen_repos.insert(trimmed.to_string()) {
                unique_paths.push(trimmed.to_string());
            }
        }
        if unique_paths.is_empty() {
            return Ok(Vec::new());
        }

        let need_configured_emails = !all_authors && explicit_filter.is_none();
        let global_emails = if need_configured_emails {
            self.collect_global_config_emails().await
        } else {
            Vec::new()
        };

        let with_merges = include_merges.unwrap_or(true);
        let after_arg = format!("--after={valid_date} 00:00:00");
        let before_arg = format!("--before={valid_date} 23:59:59");
        let semaphore = Semaphore::new(OVERVIEW_CONCURRENCY_LIMIT);
        let next_idx = AtomicUsize::new(0);

        struct PerRepoDayResult {
            commits: Vec<super::analytics::ParsedDayCommit>,
            local_emails: Vec<String>,
        }

        let worker = || async {
            let mut results: Vec<PerRepoDayResult> = Vec::new();
            loop {
                let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                let Some(repo_str) = unique_paths.get(idx) else {
                    break;
                };
                let Ok(_permit) = semaphore.acquire().await else {
                    break;
                };
                let repo_path = Path::new(repo_str);
                if self.ensure_repo_root(repo_path).is_err() {
                    continue;
                }

                let mut args = vec!["log", after_arg.as_str(), before_arg.as_str()];
                if !with_merges {
                    args.push("--no-merges");
                }
                args.push("--format=---COMMIT%x1f%H%x1f%h%x1f%aI%x1f%ae%x1f%at%x1f%s");
                args.push("--numstat");

                let (log_res, local_emails) = tokio::join!(
                    self.run_git_raw_no_locks(Some(repo_path), &args, GIT_IO_TIMEOUT),
                    async {
                        if need_configured_emails {
                            self.collect_repo_config_emails(repo_path).await
                        } else {
                            Vec::new()
                        }
                    }
                );

                if let Ok(bytes) = log_res {
                    let commits = parse_day_commits_log(
                        repo_str,
                        &String::from_utf8_lossy(&bytes),
                        valid_date,
                    );
                    results.push(PerRepoDayResult {
                        commits,
                        local_emails,
                    });
                }
            }
            results
        };

        let (w0, w1, w2, w3) = tokio::join!(worker(), worker(), worker(), worker());
        let mut configured_lower: HashSet<String> = global_emails
            .into_iter()
            .map(|e| e.to_ascii_lowercase())
            .collect();
        let mut all_commits = Vec::new();

        for part in w0.into_iter().chain(w1).chain(w2).chain(w3) {
            for email in part.local_emails {
                configured_lower.insert(email.to_ascii_lowercase());
            }
            all_commits.extend(part.commits);
        }

        let active_filter: Option<HashSet<String>> = if all_authors {
            None
        } else if let Some(set) = explicit_filter {
            Some(set)
        } else {
            Some(configured_lower)
        };

        all_commits.sort_by(|a, b| {
            b.authored_ts
                .cmp(&a.authored_ts)
                .then_with(|| a.hash.cmp(&b.hash))
        });

        let mut seen_hashes = HashSet::new();
        let mut out = Vec::new();
        for commit in all_commits {
            if let Some(ref allowed) = active_filter {
                if !allowed.contains(&commit.author_email.trim().to_ascii_lowercase()) {
                    continue;
                }
            }
            if !seen_hashes.insert(commit.hash.clone()) {
                continue;
            }
            out.push(GlobalDayCommitItem {
                repo_path: commit.repo_path,
                hash: commit.hash,
                short_hash: commit.short_hash,
                subject: commit.subject,
                author_email: commit.author_email,
                time_hm: commit.time_hm,
                additions: commit.additions,
                deletions: commit.deletions,
            });
        }

        Ok(out)
    }

    /// 单仓库 AI 膨胀雷达与 12 周净规模历史曲线（接入 SQLite 指纹缓存）。
    pub async fn repo_bloat_radar_with_cache(
        &self,
        repo_path: &Path,
        opts: BloatRadarOptions,
        db: Option<&Database>,
    ) -> Result<RepoBloatRadar, String> {
        self.ensure_repo_root(repo_path)?;
        let started = Instant::now();
        let scanned_at = now_unix_millis();

        let (head_oid, head_short_hash, status_res, today_ymd) = tokio::join!(
            self.resolve_head_full_oid(repo_path),
            self.resolve_head_short_hash(repo_path),
            self.run_porcelain_status(repo_path, false),
            resolve_local_today_ymd(),
        );

        if head_oid == "unborn" {
            return Ok(RepoBloatRadar {
                head_short_hash: None,
                scanned_at,
                from_cache: false,
                elapsed_ms: started.elapsed().as_millis() as u64,
                churn_days: opts.churn_days,
                stale_days: opts.stale_days,
                churn_files: Vec::new(),
                stale_files: Vec::new(),
                growth_weeks: Vec::new(),
            });
        }

        let repo_key = repo_path.to_string_lossy().into_owned();
        let cache_key = format!(
            "bloat_radar:{repo_key}:c={}:s={}:m={}:g={}",
            opts.churn_days, opts.stale_days, opts.stale_min_sloc, opts.growth_weeks
        );
        let fingerprint = if db.is_some() {
            let param_sig = format!(
                "{}:{}:{}:{}",
                opts.churn_days, opts.stale_days, opts.stale_min_sloc, opts.growth_weeks
            );
            Some(
                collect_dirty_worktree_fingerprint(
                    repo_path,
                    &head_oid,
                    &today_ymd,
                    Some(param_sig.as_bytes()),
                    status_res,
                )
                .await,
            )
        } else {
            None
        };

        if let Some(cached) = read_timed_stats_cache::<RepoBloatRadar>(
            db,
            opts.force_refresh,
            &cache_key,
            fingerprint.as_deref(),
            started,
        ) {
            return Ok(cached);
        }

        let churn_since = format!("--since={} days ago", opts.churn_days);
        let stale_since = format!("--since={} days ago", opts.stale_days);
        let growth_lookback_days = opts.growth_weeks.saturating_mul(7).saturating_add(7);
        let growth_since = format!("--since={growth_lookback_days} days ago");

        let churn_args = [
            "log",
            churn_since.as_str(),
            "--no-merges",
            "--numstat",
            "--format=---COMMIT%x1f%ct",
        ];
        let stale_args = [
            "log",
            stale_since.as_str(),
            "--no-merges",
            "--name-only",
            "--format=",
        ];
        let growth_args = [
            "log",
            growth_since.as_str(),
            "--no-merges",
            "--numstat",
            "--format=---COMMIT%x1f%ct",
        ];

        let (tracked_paths_res, churn_log_res, recent_names_res, growth_log_res) = tokio::join!(
            self.collect_repo_files(repo_path, false),
            self.run_git_raw_no_locks(Some(repo_path), &churn_args, GIT_IO_TIMEOUT),
            self.run_git_raw_no_locks(Some(repo_path), &stale_args, GIT_IO_TIMEOUT),
            self.run_git_raw_no_locks(Some(repo_path), &growth_args, GIT_IO_TIMEOUT),
        );

        let tracked_paths = tracked_paths_res?;
        let repo_owned = repo_path.to_path_buf();
        let tracked_snapshot = tokio::task::spawn_blocking(move || {
            collect_tracked_code_snapshot_sync(&repo_owned, tracked_paths, opts.stale_min_sloc)
        })
        .await
        .map_err(|err| format!("Failed to scan tracked source files: {err}"))?;

        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;

        let churn_files = match churn_log_res {
            Ok(bytes) => parse_churn_files_log(
                &String::from_utf8_lossy(&bytes),
                &tracked_snapshot.existing_code_langs,
            ),
            Err(err) if is_unborn_or_missing_head_error(&err) => Vec::new(),
            Err(err) => return Err(err),
        };

        let growth_weeks = match growth_log_res {
            Ok(bytes) => compute_loc_growth_weeks(
                &String::from_utf8_lossy(&bytes),
                tracked_snapshot.total_code_sloc,
                opts.growth_weeks,
                now_secs,
                &today_ymd,
            ),
            Err(err) if is_unborn_or_missing_head_error(&err) => Vec::new(),
            Err(err) => return Err(err),
        };

        let recent_touched: HashSet<String> = match recent_names_res {
            Ok(bytes) => String::from_utf8_lossy(&bytes)
                .lines()
                .map(|l| decode_git_path(l.trim()))
                .filter(|l| !l.is_empty())
                .collect(),
            Err(err) if is_unborn_or_missing_head_error(&err) => HashSet::new(),
            Err(err) => return Err(err),
        };

        let remaining_candidates: Vec<TrackedCodeCandidate> = tracked_snapshot
            .stale_candidates
            .into_iter()
            .filter(|c| !recent_touched.contains(&c.path))
            .collect();

        let stale_files = self
            .resolve_stale_files(repo_path, &remaining_candidates, opts.stale_days, now_secs)
            .await;

        let result = RepoBloatRadar {
            head_short_hash,
            scanned_at,
            from_cache: false,
            elapsed_ms: started.elapsed().as_millis() as u64,
            churn_days: opts.churn_days,
            stale_days: opts.stale_days,
            churn_files,
            stale_files,
            growth_weeks,
        };

        write_stats_cache(
            db,
            &cache_key,
            &repo_key,
            CACHE_KIND_BLOAT_RADAR,
            fingerprint.as_deref(),
            &result,
        );

        Ok(result)
    }

    async fn resolve_stale_files(
        &self,
        repo_path: &Path,
        candidates: &[TrackedCodeCandidate],
        min_stale_days: u32,
        now_secs: i64,
    ) -> Vec<StaleFileStat> {
        if candidates.is_empty() {
            return Vec::new();
        }
        let semaphore = Semaphore::new(OVERVIEW_CONCURRENCY_LIMIT);
        let next_idx = AtomicUsize::new(0);

        let worker = || async {
            let mut found: Vec<StaleFileStat> = Vec::new();
            loop {
                let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                let Some(cand) = candidates.get(idx) else {
                    break;
                };
                let Ok(_permit) = semaphore.acquire().await else {
                    break;
                };
                let Ok(bytes) = self
                    .run_git_raw_no_locks(
                        Some(repo_path),
                        &[
                            "--literal-pathspecs",
                            "log",
                            "-1",
                            "--format=%ct",
                            "--",
                            cand.path.as_str(),
                        ],
                        GIT_PROBE_TIMEOUT,
                    )
                    .await
                else {
                    continue;
                };
                let Ok(last_modified_at) = String::from_utf8_lossy(&bytes).trim().parse::<i64>()
                else {
                    continue;
                };
                let age_secs = now_secs.saturating_sub(last_modified_at).max(0);
                let stale_days = (age_secs / 86_400) as u32;
                if stale_days >= min_stale_days {
                    found.push(StaleFileStat {
                        path: cand.path.clone(),
                        language_key: cand.language_key.to_string(),
                        language_name: cand.language_name.to_string(),
                        sloc: cand.sloc,
                        total_lines: cand.total_lines,
                        last_modified_at,
                        stale_days,
                    });
                }
            }
            found
        };

        let (w0, w1, w2, w3) = tokio::join!(worker(), worker(), worker(), worker());
        let mut stale_files: Vec<StaleFileStat> = w0
            .into_iter()
            .chain(w1)
            .chain(w2)
            .chain(w3)
            .collect();
        stale_files.sort_by(|a, b| {
            b.sloc
                .cmp(&a.sloc)
                .then_with(|| b.stale_days.cmp(&a.stale_days))
                .then_with(|| a.path.cmp(&b.path))
        });
        stale_files.truncate(BLOAT_RADAR_TOP_LIMIT);
        stale_files
    }
}

#[cfg(test)]
mod tests {
    use super::super::analytics::{
        compute_loc_growth_weeks, compute_streaks, days_from_civil, parse_heatmap_log,
        parse_iso8601_date_hour, parse_numstat_totals, resolve_numstat_old_new_paths,
    };
    use super::super::sloc::{
        count_reader_lines, detect_language, is_excluded_by_name, CommentSyntax, LineCounts,
    };
    use super::super::{LanguageCategory, LanguageStat};
    use super::*;
    use crate::i18n::{AppLocale, LocaleState};
    use std::io::BufReader;
    use std::process::Command as StdCommand;
    use std::sync::Arc;
    use tempfile::tempdir;

    fn count_str(src: &str, syntax: CommentSyntax) -> LineCounts {
        let mut reader = BufReader::new(src.as_bytes());
        count_reader_lines(&mut reader, syntax).unwrap()
    }

    fn init_temp_repo() -> tempfile::TempDir {
        let dir = tempdir().expect("create temp dir");
        assert!(StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.name", "MonoGit Test"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.email", "test@monogit.local"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        dir
    }

    fn commit_as(dir: &Path, msg: &str, author: &str, email: &str, date_iso: Option<&str>) {
        assert!(StdCommand::new("git")
            .args(["add", "-A"])
            .current_dir(dir)
            .status()
            .unwrap()
            .success());
        let mut cmd = StdCommand::new("git");
        cmd.args(["commit", "-m", msg])
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", author)
            .env("GIT_AUTHOR_EMAIL", email)
            .env("GIT_COMMITTER_NAME", author)
            .env("GIT_COMMITTER_EMAIL", email);
        if let Some(dt) = date_iso {
            cmd.env("GIT_AUTHOR_DATE", dt).env("GIT_COMMITTER_DATE", dt);
        }
        assert!(cmd.status().unwrap().success());
    }

    #[test]
    fn counts_rust_nested_block_comments_lifetimes_and_strings() {
        let src = concat!(
            "// top comment\n",
            "\n",
            "/* outer\n",
            "   /* nested inner */\n",
            "   still inside outer\n",
            "*/\n",
            "#[derive(Debug)]\n",
            "fn parse<'a>(s: &'a str) -> &'a str {\n",
            "    let url = \"https://example.com /* not comment */\"; // trailing\n",
            "    let raw = r#\"// raw string\"#;\n",
            "    let slash = '/'; /* inline block */\n",
            "    s\n",
            "}\n",
        );
        let counts = count_str(src, detect_language("src/lib.rs").unwrap().syntax);
        assert_eq!(counts.blanks, 1);
        assert_eq!(counts.comments, 5);
        assert_eq!(counts.sloc, 7);
        assert_eq!(counts.total(), 13);
    }

    #[test]
    fn distinguishes_nested_vs_non_nested_block_comments() {
        let src = "/* outer /* inner */ let x = 1;\n";
        let rust_counts = count_str(src, detect_language("a.rs").unwrap().syntax);
        assert_eq!(rust_counts.comments, 1);
        assert_eq!(rust_counts.sloc, 0);

        let swift_counts = count_str(src, detect_language("a.swift").unwrap().syntax);
        assert_eq!(swift_counts.comments, 1);
        assert_eq!(swift_counts.sloc, 0);

        let kt_counts = count_str(src, detect_language("a.kt").unwrap().syntax);
        assert_eq!(kt_counts.comments, 1);
        assert_eq!(kt_counts.sloc, 0);

        let ts_counts = count_str(src, detect_language("a.ts").unwrap().syntax);
        assert_eq!(ts_counts.sloc, 1);
        assert_eq!(ts_counts.comments, 0);
    }

    #[test]
    fn counts_sql_hash_and_html_comments_with_bom() {
        let sql = "\u{FEFF}-- sql comment\nSELECT '-- not comment', 'a' FROM t;\n/* multi\nline */\n\n";
        let sql_counts = count_str(sql, detect_language("query.sql").unwrap().syntax);
        assert_eq!(sql_counts.comments, 3);
        assert_eq!(sql_counts.sloc, 1);
        assert_eq!(sql_counts.blanks, 1);

        let html = "<!-- header\n  comment -->\n<div><!-- inline -->ok</div>\n";
        let html_counts = count_str(html, detect_language("index.html").unwrap().syntax);
        assert_eq!(html_counts.comments, 2);
        assert_eq!(html_counts.sloc, 1);

        let md = "# Heading\n\n<!-- hidden note -->\nBody\n";
        let md_counts = count_str(md, detect_language("README.md").unwrap().syntax);
        assert_eq!(md_counts.sloc, 2);
        assert_eq!(md_counts.comments, 1);
        assert_eq!(md_counts.blanks, 1);

        let css = "#app { color: #fff; }\n/* comment */\n";
        let css_counts = count_str(css, detect_language("app.css").unwrap().syntax);
        assert_eq!(css_counts.sloc, 1);
        assert_eq!(css_counts.comments, 1);
    }

    #[test]
    fn excludes_lockfiles_generated_and_binary_extensions() {
        for path in [
            "package-lock.json",
            "web/pnpm-lock.yaml",
            "Cargo.lock",
            "ios/Podfile.lock",
            "Package.resolved",
            "go.sum",
            "dist/app.min.js",
            "dist/app.min.css",
            "dist/app.js.map",
            "App.xcodeproj/project.pbxproj",
            "App.xcworkspace/contents.xcworkspacedata",
            "assets/logo.svg",
            "src/api.generated.ts",
            "lib/model.g.dart",
            "proto/svc.pb.go",
            "assets/icon.png",
            "assets/font.woff2",
        ] {
            assert!(is_excluded_by_name(path), "expected excluded: {path}");
        }
        assert!(!is_excluded_by_name("src/App.tsx"));
        assert!(!is_excluded_by_name(".env.example"));
        assert!(!is_excluded_by_name("Localizable.strings"));
    }

    #[test]
    fn parses_numstat_totals_skipping_lockfiles_and_binary_rows() {
        let raw = concat!(
            "12\t3\tsrc/main.rs\n",
            "5000\t1200\tpackage-lock.json\n",
            "42\t8\tsrc/{old => new}/Cargo.lock\n",
            "-\t-\tassets/banner.png\n",
            "10\t4\tsrc/lib.ts\n",
        );
        assert_eq!(parse_numstat_totals(raw), (22, 7));
    }

    #[test]
    fn deduplicates_commits_and_filters_emails_in_heatmap_parser() {
        let raw = concat!(
            "---COMMIT\x1f1111111111111111111111111111111111111111\x1f2026-12-28T09:15:00+08:00\x1fAlice@Example.com\n\n",
            "10\t2\tsrc/a.rs\n",
            "-\t-\tassets/logo.png\n",
            "---COMMIT\x1f1111111111111111111111111111111111111111\x1f2026-12-28T09:15:00+08:00\x1fAlice@Example.com\n\n",
            "10\t2\tsrc/a.rs\n",
            "---COMMIT\x1f2222222222222222222222222222222222222222\x1f2026-12-28T23:45:00+08:00\x1fbob@example.com\n\n",
            "5\t1\tsrc/b.rs\n",
        );

        let all = parse_heatmap_log(raw, None);
        assert_eq!(all.total_commits, 2);
        assert_eq!(all.hourly_counts.len(), 24);
        assert_eq!(all.hourly_counts[9], 1);
        assert_eq!(all.hourly_counts[23], 1);
        let day = all.days.get("2026-12-28").unwrap();
        assert_eq!(day.commits, 2);
        assert_eq!(day.additions, 15);
        assert_eq!(day.deletions, 3);

        let filtered = parse_heatmap_log(raw, Some(&["alice@example.com".to_string()]));
        assert_eq!(filtered.total_commits, 1);
        assert_eq!(filtered.hourly_counts[9], 1);
        assert_eq!(filtered.hourly_counts[23], 0);
        assert_eq!(filtered.days.get("2026-12-28").unwrap().additions, 10);
    }

    #[test]
    fn computes_streaks_across_today_yesterday_leap_and_year_boundaries() {
        assert_eq!(compute_streaks(&[], "2026-12-28"), (0, 0));

        // 昨天有提交但今天尚未提交，仍保持连续
        let yesterday_active = vec![
            "2026-12-25".to_string(),
            "2026-12-26".to_string(),
            "2026-12-27".to_string(),
        ];
        assert_eq!(compute_streaks(&yesterday_active, "2026-12-28"), (3, 3));

        // 中断 2 天以上则当前连续归零，历史最长保留
        assert_eq!(compute_streaks(&yesterday_active, "2026-12-29"), (0, 3));

        // 跨闰年 2024-02-28 -> 2024-02-29 -> 2024-03-01
        let leap = vec![
            "2024-02-28".to_string(),
            "2024-02-29".to_string(),
            "2024-03-01".to_string(),
        ];
        assert_eq!(compute_streaks(&leap, "2024-03-01"), (3, 3));

        // 跨年 2026-12-30 -> 2026-12-31 -> 2027-01-01
        let new_year = vec![
            "2026-12-20".to_string(),
            "2026-12-21".to_string(),
            "2026-12-22".to_string(),
            "2026-12-23".to_string(),
            "2026-12-30".to_string(),
            "2026-12-31".to_string(),
            "2027-01-01".to_string(),
        ];
        assert_eq!(compute_streaks(&new_year, "2027-01-01"), (3, 4));
    }

    #[test]
    fn parses_iso8601_date_hour_safely_with_non_ascii_inputs() {
        assert_eq!(
            parse_iso8601_date_hour("2026-12-28T08:53:37+08:00"),
            Some(("2026-12-28".to_string(), 8))
        );
        assert_eq!(
            parse_iso8601_date_hour("2026-12-28t23:59:59Z"),
            Some(("2026-12-28".to_string(), 23))
        );
        // 多字节 UTF-8 跨边界输入不能 panic
        assert_eq!(parse_iso8601_date_hour("中文测试字符串超十三字节"), None);
        assert_eq!(parse_iso8601_date_hour("2026-12-28中文08:00"), None);
        assert_eq!(parse_iso8601_date_hour("2026-12-28T24:00:00Z"), None);
        assert_eq!(parse_iso8601_date_hour("2026-12-28"), None);
    }

    #[test]
    fn serializes_camel_case_json_contract() {
        let stats = RepoCodeStats {
            head_short_hash: Some("abc1234".to_string()),
            scanned_at: 1700000000,
            from_cache: false,
            elapsed_ms: 12,
            excluded_count: 2,
            languages: vec![LanguageStat {
                key: "json".to_string(),
                name: "JSON".to_string(),
                category: LanguageCategory::ConfigDocs,
                files: 1,
                sloc: 10,
                comments: 0,
                blanks: 0,
                total_lines: 10,
            }],
            largest_files: vec![],
            recent_30d_added: 50,
            recent_30d_deleted: 12,
        };
        let v = serde_json::to_value(&stats).unwrap();
        assert_eq!(v["languages"][0]["category"], "configDocs");
        assert_eq!(v["recent30dAdded"], 50);
        assert_eq!(v["recent30dDeleted"], 12);
        assert_eq!(v["fromCache"], false);
    }

    #[tokio::test]
    async fn handles_unborn_empty_repo_safely() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        let code = git
            .repo_code_stats(dir.path(), Some(true), None)
            .await
            .unwrap();
        assert_eq!(code.head_short_hash, None);
        assert_eq!(code.recent_30d_added, 0);
        assert_eq!(code.recent_30d_deleted, 0);
        assert!(code.languages.is_empty());

        let heatmap = git
            .repo_activity_heatmap(dir.path(), None, None, None, None)
            .await
            .unwrap();
        assert_eq!(heatmap.head_short_hash, None);
        assert_eq!(heatmap.total_commits, 0);
        assert_eq!(heatmap.current_streak_days, 0);
        assert_eq!(heatmap.longest_streak_days, 0);
        assert_eq!(heatmap.active_days, 0);
        assert!(heatmap.days.is_empty());
        assert_eq!(heatmap.hourly_counts.len(), 24);
        assert!(heatmap.hourly_counts.iter().all(|&c| c == 0));
        assert!(heatmap
            .detected_emails
            .iter()
            .any(|e| e == "test@monogit.local"));
    }

    #[tokio::test]
    async fn integration_code_stats_and_heatmap_respect_exclusions_and_filters() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(
            dir.path().join("src/main.rs"),
            "// comment\nfn main() {\n    println!(\"// keep\");\n}\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("Cargo.lock"), "[[package]]\nname = \"x\"\n").unwrap();
        std::fs::write(dir.path().join("src/fake_bin.rs"), b"fn a()\0\x01\x02").unwrap();
        std::fs::write(dir.path().join("logo.svg"), "<svg></svg>\n").unwrap();
        std::fs::write(
            dir.path().join("oversized.txt"),
            vec![b'a'; 5 * 1024 * 1024 + 1],
        )
        .unwrap();
        commit_as(dir.path(), "feat: initial", "Alice", "test@monogit.local", None);

        // 添加未跟踪源码文件，验证 include_untracked 开关
        std::fs::write(dir.path().join("README.md"), "# MonoGit\n").unwrap();

        let with_untracked = git
            .repo_code_stats(dir.path(), Some(true), Some(true))
            .await
            .unwrap();
        assert!(with_untracked.head_short_hash.is_some());
        // Cargo.lock + fake_bin.rs + logo.svg + oversized.txt = 4 excluded
        assert_eq!(with_untracked.excluded_count, 4);
        // main.rs (4) + logo.svg (1) + oversized.txt (1) = 6; Cargo.lock (2) 与 fake_bin.rs (-) 被排除
        assert_eq!(with_untracked.recent_30d_added, 6);
        assert_eq!(with_untracked.recent_30d_deleted, 0);
        assert!(!with_untracked
            .largest_files
            .iter()
            .any(|f| f.path == "oversized.txt" || f.path == "logo.svg" || f.path == "Cargo.lock"));
        let rs_stat = with_untracked
            .languages
            .iter()
            .find(|l| l.key == "rust")
            .unwrap();
        assert_eq!(rs_stat.files, 1);
        assert_eq!(rs_stat.sloc, 3);
        assert_eq!(rs_stat.comments, 1);
        assert!(with_untracked
            .languages
            .iter()
            .any(|l| l.key == "markdown" && l.category == LanguageCategory::ConfigDocs));

        let tracked_only = git
            .repo_code_stats(dir.path(), Some(false), None)
            .await
            .unwrap();
        assert!(!tracked_only
            .languages
            .iter()
            .any(|l| l.key == "markdown"));

        // 再加一个不同作者的历史提交验证 heatmap 过滤
        std::fs::write(dir.path().join("src/extra.ts"), "export const x = 1;\n").unwrap();
        commit_as(dir.path(), "feat: add ts", "Bob", "bob@example.com", None);

        let full_heatmap = git
            .repo_activity_heatmap(dir.path(), Some(30), Some(true), None, None)
            .await
            .unwrap();
        assert_eq!(full_heatmap.total_commits, 2);
        assert_eq!(full_heatmap.active_days, 1);
        assert_eq!(full_heatmap.current_streak_days, 1);

        let filtered_heatmap = git
            .repo_activity_heatmap(
                dir.path(),
                Some(30),
                Some(true),
                Some(vec!["BOB@EXAMPLE.COM".to_string()]),
                None,
            )
            .await
            .unwrap();
        assert_eq!(filtered_heatmap.total_commits, 1);
    }

    #[tokio::test]
    async fn cached_code_stats_and_heatmap_hit_invalidate_on_dirty_and_respect_force_refresh() {
        let dir = init_temp_repo();
        let db = Database::open_in_memory().unwrap();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        std::fs::write(dir.path().join("lib.rs"), "pub fn a() -> i32 { 1 }\n").unwrap();
        commit_as(dir.path(), "feat: init", "Alice", "test@monogit.local", None);

        // 首次冷扫描
        let first = git
            .repo_code_stats_with_cache(dir.path(), Some(true), Some(false), Some(&db))
            .await
            .unwrap();
        assert!(!first.from_cache);
        assert_eq!(first.languages[0].sloc, 1);

        // 干净仓库再次调用应秒命中缓存
        let second = git
            .repo_code_stats_with_cache(dir.path(), Some(true), Some(false), Some(&db))
            .await
            .unwrap();
        assert!(second.from_cache);
        assert_eq!(second.languages[0].sloc, 1);

        // force_refresh=true 强制重算
        let forced = git
            .repo_code_stats_with_cache(dir.path(), Some(true), Some(true), Some(&db))
            .await
            .unwrap();
        assert!(!forced.from_cache);

        // 修改工作区文件但不提交，指纹必须失效并反映新行数
        std::fs::write(
            dir.path().join("lib.rs"),
            "pub fn a() -> i32 { 1 }\npub fn b() -> i32 { 2 }\n",
        )
        .unwrap();
        let dirty = git
            .repo_code_stats_with_cache(dir.path(), Some(true), Some(false), Some(&db))
            .await
            .unwrap();
        assert!(!dirty.from_cache);
        assert_eq!(dirty.languages[0].sloc, 2);

        // 再次查询命中脏状态缓存
        let dirty_cached = git
            .repo_code_stats_with_cache(dir.path(), Some(true), Some(false), Some(&db))
            .await
            .unwrap();
        assert!(dirty_cached.from_cache);
        assert_eq!(dirty_cached.languages[0].sloc, 2);

        // 单仓热力图缓存命中与新提交后失效
        let heat1 = git
            .repo_activity_heatmap_with_cache(
                dir.path(),
                Some(30),
                Some(true),
                None,
                None,
                Some(&db),
            )
            .await
            .unwrap();
        assert!(!heat1.from_cache);
        assert_eq!(heat1.total_commits, 1);

        let heat2 = git
            .repo_activity_heatmap_with_cache(
                dir.path(),
                Some(30),
                Some(true),
                None,
                None,
                Some(&db),
            )
            .await
            .unwrap();
        assert!(heat2.from_cache);

        commit_as(dir.path(), "feat: second", "Alice", "test@monogit.local", None);
        let heat3 = git
            .repo_activity_heatmap_with_cache(
                dir.path(),
                Some(30),
                Some(true),
                None,
                None,
                Some(&db),
            )
            .await
            .unwrap();
        assert!(!heat3.from_cache);
        assert_eq!(heat3.total_commits, 2);
    }

    #[tokio::test]
    async fn overview_global_insights_deduplicates_sha_across_worktrees_filters_emails_and_tolerates_missing_repos() {
        let root_tmp = tempdir().unwrap();
        let repo_a = root_tmp.path().join("repo-a");
        let worktree_a = root_tmp.path().join("repo-a-wt");
        let repo_b = root_tmp.path().join("repo-b");
        let missing_repo = root_tmp.path().join("does-not-exist");
        std::fs::create_dir_all(&repo_a).unwrap();
        std::fs::create_dir_all(&repo_b).unwrap();

        for (p, email) in [(&repo_a, "me@monogit.dev"), (&repo_b, "me@monogit.dev")] {
            assert!(StdCommand::new("git")
                .args(["init", "-b", "main"])
                .current_dir(p)
                .status()
                .unwrap()
                .success());
            assert!(StdCommand::new("git")
                .args(["config", "user.name", "Me"])
                .current_dir(p)
                .status()
                .unwrap()
                .success());
            assert!(StdCommand::new("git")
                .args(["config", "user.email", email])
                .current_dir(p)
                .status()
                .unwrap()
                .success());
        }

        let today = resolve_local_today_ymd().await;
        let today_morning = format!("{today}T10:15:00+08:00");
        let today_evening = format!("{today}T21:40:00+08:00");

        std::fs::write(
            repo_a.join("app.ts"),
            "export const a = 1;\nexport const b = 2;\n",
        )
        .unwrap();
        commit_as(
            &repo_a,
            "feat: repo a init",
            "Me",
            "me@monogit.dev",
            Some(&today_morning),
        );
        // 挂载 worktree 共享同一历史（用于验证跨 Worktree Commit SHA 全局去重）
        assert!(StdCommand::new("git")
            .args([
                "worktree",
                "add",
                worktree_a.to_str().unwrap(),
                "-b",
                "feat/wt",
            ])
            .current_dir(&repo_a)
            .status()
            .unwrap()
            .success());

        // repo_b 中既有我的提交，也有协作者 Bob 的提交
        std::fs::write(repo_b.join("lib.rs"), "pub fn run() {}\n").unwrap();
        commit_as(
            &repo_b,
            "feat: repo b mine",
            "Me",
            "me@monogit.dev",
            Some(&today_evening),
        );
        std::fs::write(repo_b.join("other.rs"), "pub fn bob() {}\n").unwrap();
        commit_as(
            &repo_b,
            "chore: bob work",
            "Bob",
            "bob@collab.dev",
            Some(&today_evening),
        );

        let db = Database::open_in_memory().unwrap();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let paths = vec![
            repo_a.to_string_lossy().into_owned(),
            worktree_a.to_string_lossy().into_owned(),
            repo_b.to_string_lossy().into_owned(),
            missing_repo.to_string_lossy().into_owned(),
        ];

        // 1. 默认仅包含已配置邮箱（应自动把 repo_a 与 worktree_a 的同一 SHA 去重为 1，加上 repo_b 的 1 条 = 2）
        let mine_only = git
            .overview_global_insights_with_cache(
                &paths,
                Some(365),
                None,
                None,
                Some(false),
                Some(true),
                Some(false),
                Some(&db),
            )
            .await
            .unwrap();
        assert_eq!(mine_only.cache_hits, 0);
        assert_eq!(mine_only.repo_count, 3);
        assert_eq!(mine_only.repos.len(), 4);
        assert!(mine_only.repos[3].error.is_some());
        assert_eq!(mine_only.total_commits, 2);
        assert_eq!(mine_only.today_commits, 2);
        assert_eq!(mine_only.current_streak_days, 1);
        assert!(mine_only
            .author_emails
            .iter()
            .any(|e| e.email == "me@monogit.dev" && e.is_configured));
        assert!(mine_only
            .author_emails
            .iter()
            .any(|e| e.email == "bob@collab.dev" && !e.is_configured && e.commits == 1));

        // 验证 camelCase 序列化字段
        let json_val = serde_json::to_value(&mine_only).unwrap();
        assert!(json_val.get("recent30dAdded").is_some());
        assert!(json_val.get("recent30dDeleted").is_some());
        assert!(json_val["repos"][0].get("recent30dNet").is_some());

        // 2. 第二次请求全部作者（应命中 SQLite 缓存 3 仓，并计入 Bob 的提交，共 3 条）
        let all_authors = git
            .overview_global_insights_with_cache(
                &paths,
                Some(365),
                None,
                None,
                Some(true),
                Some(true),
                Some(false),
                Some(&db),
            )
            .await
            .unwrap();
        assert_eq!(all_authors.cache_hits, 3);
        assert_eq!(all_authors.total_commits, 3);

        // 3. include_all_authors=false 且 author_emails=Some([]) 必须严格返回 0 提交
        let empty_filter = git
            .overview_global_insights_with_cache(
                &paths,
                Some(365),
                None,
                Some(vec![]),
                Some(false),
                Some(true),
                Some(false),
                Some(&db),
            )
            .await
            .unwrap();
        assert_eq!(empty_filter.total_commits, 0);
        assert!(empty_filter.days.is_empty());

        // 4. overview_day_commits 验证当天明细、SHA 去重、降序排列与非法 date_ymd 拒绝
        let day_mine = git
            .overview_day_commits(&paths, &today, None, Some(false), Some(true))
            .await
            .unwrap();
        assert_eq!(day_mine.len(), 2);
        assert_eq!(day_mine[0].time_hm, "21:40");
        assert_eq!(day_mine[1].time_hm, "10:15");

        let day_all = git
            .overview_day_commits(&paths, &today, None, Some(true), Some(true))
            .await
            .unwrap();
        assert_eq!(day_all.len(), 3);

        assert!(git
            .overview_day_commits(&paths, "2025-02-29", None, Some(true), Some(true))
            .await
            .is_err());

        // 5. year 按自然年筛选与非法年份拒绝
        let current_year: u32 = today[..4].parse().unwrap();
        let this_year = git
            .overview_global_insights_with_cache(
                &paths,
                None,
                Some(current_year),
                None,
                Some(true),
                Some(true),
                Some(false),
                Some(&db),
            )
            .await
            .unwrap();
        assert_eq!(this_year.total_commits, 3);

        let past_year = git
            .overview_global_insights_with_cache(
                &paths,
                None,
                Some(2021),
                None,
                Some(true),
                Some(true),
                Some(false),
                Some(&db),
            )
            .await
            .unwrap();
        assert_eq!(past_year.total_commits, 0);

        assert!(git
            .overview_global_insights_with_cache(
                &paths,
                None,
                Some(1800),
                None,
                Some(true),
                Some(true),
                Some(false),
                Some(&db),
            )
            .await
            .is_err());
    }

    #[test]
    fn resolves_numstat_rename_paths_and_computes_growth_weeks_backward() {
        assert_eq!(
            resolve_numstat_old_new_paths("src/{old.rs => new.rs}"),
            (Some("src/old.rs".to_string()), "src/new.rs".to_string())
        );
        assert_eq!(
            resolve_numstat_old_new_paths("{ => sub}/app.ts"),
            (Some("app.ts".to_string()), "sub/app.ts".to_string())
        );
        assert_eq!(
            resolve_numstat_old_new_paths("pkg/{sub => }/mod.rs"),
            (Some("pkg/sub/mod.rs".to_string()), "pkg/mod.rs".to_string())
        );

        let now_secs = days_from_civil(2026, 12, 28) * 86_400 + 3600;
        let last_week_ts = now_secs - 8 * 86_400;
        let this_week_ts = now_secs - 2 * 86_400;
        let raw_log = format!(
            "---COMMIT\x1f{this_week_ts}\n\n50\t10\tsrc/main.rs\n999\t0\tCargo.lock\n---COMMIT\x1f{last_week_ts}\n\n30\t5\tsrc/lib.ts\n10\t200\tsrc/deleted.rs\n"
        );
        // 当前 total_code_sloc = 200，本周净增 +40，上周净增 30+10 - (5+200) = -165
        let weeks = compute_loc_growth_weeks(&raw_log, 200, 12, now_secs, "2026-12-28");
        assert_eq!(weeks.len(), 12);
        assert_eq!(weeks[0].week_end_date, "2026-10-12");
        assert_eq!(weeks[0].week_label, "W41");
        assert_eq!(weeks[11].week_end_date, "2026-12-28");
        assert_eq!(weeks[11].week_label, "W52");
        assert_eq!(weeks[11].estimated_sloc, 200);
        assert_eq!(weeks[11].delta, 40);
        assert_eq!(weeks[11].commits, 1);
        assert_eq!(weeks[10].estimated_sloc, 160);
        assert_eq!(weeks[10].delta, -165);
        assert_eq!(weeks[10].commits, 1);
        // 更早之前推算为 160 - (-165) = 325
        assert_eq!(weeks[9].estimated_sloc, 325);
    }

    #[tokio::test]
    async fn repo_bloat_radar_handles_unborn_churn_stale_growth_and_sqlite_cache() {
        let dir = init_temp_repo();
        let db = Database::open_in_memory().unwrap();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        // 1. 空仓 unborn HEAD 安全降级
        let unborn = git
            .repo_bloat_radar_with_cache(
                dir.path(),
                BloatRadarOptions::from_raw(None, None, None, None, None),
                Some(&db),
            )
            .await
            .unwrap();
        assert_eq!(unborn.head_short_hash, None);
        assert!(!unborn.from_cache);
        assert!(unborn.churn_files.is_empty());
        assert!(unborn.stale_files.is_empty());
        assert!(unborn.growth_weeks.is_empty());

        // 2. 构造沉睡大文件（120 天前，>= 10 行）与近期高频震荡文件（今天 2 次提交）
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        let legacy_code: String = (0..12)
            .map(|i| format!("pub fn legacy_{i}() -> usize {{ {i} }}\n"))
            .collect();
        std::fs::write(dir.path().join("src/legacy.rs"), &legacy_code).unwrap();
        let old_ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
            - 120 * 86_400;
        let old_date = format!("@{old_ts} +0000");
        commit_as(
            dir.path(),
            "feat: legacy module",
            "Alice",
            "test@monogit.local",
            Some(&old_date),
        );

        std::fs::write(dir.path().join("src/hot.ts"), "export const v = 1;\n").unwrap();
        std::fs::write(dir.path().join("Cargo.lock"), "lock = 1\n").unwrap();
        commit_as(dir.path(), "feat: hot 1", "Alice", "test@monogit.local", None);

        std::fs::write(
            dir.path().join("src/hot.ts"),
            "export const v = 2;\nexport const w = 3;\n",
        )
        .unwrap();
        commit_as(dir.path(), "fix: hot 2", "Alice", "test@monogit.local", None);

        let radar = git
            .repo_bloat_radar_with_cache(
                dir.path(),
                BloatRadarOptions::from_raw(Some(90), Some(90), Some(10), Some(12), Some(false)),
                Some(&db),
            )
            .await
            .unwrap();
        assert!(!radar.from_cache);
        assert!(radar.head_short_hash.is_some());
        assert_eq!(radar.growth_weeks.len(), 12);

        // hot.ts 应在 churnFiles 首位（2 commits），且不包含 Cargo.lock
        assert_eq!(radar.churn_files.len(), 1);
        assert_eq!(radar.churn_files[0].path, "src/hot.ts");
        assert_eq!(radar.churn_files[0].commits, 2);
        assert_eq!(radar.churn_files[0].additions, 3);
        assert_eq!(radar.churn_files[0].deletions, 1);

        // legacy.rs 应在 staleFiles 中（12 SLOC >= 10，静默 >= 90 天）
        assert_eq!(radar.stale_files.len(), 1);
        assert_eq!(radar.stale_files[0].path, "src/legacy.rs");
        assert_eq!(radar.stale_files[0].sloc, 12);
        assert!(radar.stale_files[0].stale_days >= 119);

        // 校验 camelCase JSON 字段
        let json_val = serde_json::to_value(&radar).unwrap();
        assert!(json_val["churnFiles"][0].get("lastModifiedAt").is_some());
        assert!(json_val["staleFiles"][0].get("staleDays").is_some());
        assert!(json_val["growthWeeks"][0].get("estimatedSloc").is_some());

        // 3. 第二次相同参数调用应命中 SQLite 缓存，force_refresh=true 强制重算
        let cached = git
            .repo_bloat_radar_with_cache(
                dir.path(),
                BloatRadarOptions::from_raw(Some(90), Some(90), Some(10), Some(12), Some(false)),
                Some(&db),
            )
            .await
            .unwrap();
        assert!(cached.from_cache);

        let forced = git
            .repo_bloat_radar_with_cache(
                dir.path(),
                BloatRadarOptions::from_raw(Some(90), Some(90), Some(10), Some(12), Some(true)),
                Some(&db),
            )
            .await
            .unwrap();
        assert!(!forced.from_cache);
    }
}
