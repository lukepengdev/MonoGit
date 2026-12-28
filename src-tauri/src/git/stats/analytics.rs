use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::git::log::{decode_git_path, parse_date_ymd};

use super::sloc::{
    detect_language, is_excluded_by_name, is_lockfile_name, probe_contains_nul, scan_file_lines,
    FileScanOutcome, LanguageSpec,
};
use super::{
    CachedOverviewCommit, ChurnFileStat, HeatmapDayBucket, LanguageCategory, LanguageStat,
    LargestFileStat, LocGrowthWeekPoint, RepoCodeStats, RepoOverviewStatRow,
    BLOAT_RADAR_TOP_LIMIT, MAX_GROWTH_WEEKS, MAX_STATS_FILE_BYTES,
};

const LARGEST_FILES_LIMIT: usize = 30;
const STALE_CANDIDATES_LIMIT: usize = 60;

fn join_rename_segments(prefix: &str, middle: &str, suffix: &str) -> String {
    let mut joined = String::with_capacity(prefix.len() + middle.len() + suffix.len());
    joined.push_str(prefix);
    joined.push_str(middle);
    joined.push_str(suffix);
    while joined.contains("//") {
        joined = joined.replace("//", "/");
    }
    joined.trim_start_matches('/').to_string()
}

/// 解析 Git `--numstat` 路径（兼容 `{old => new}`、`old => new` 及引号转义），返回 `(old_path, new_path)`。
pub(super) fn resolve_numstat_old_new_paths(raw_path: &str) -> (Option<String>, String) {
    let decoded = decode_git_path(raw_path.trim());
    if let (Some(open), Some(close)) = (decoded.find('{'), decoded.rfind('}')) {
        if open < close {
            let inside = &decoded[open + 1..close];
            if let Some((old_mid, new_mid)) = inside.split_once(" => ") {
                let prefix = &decoded[..open];
                let suffix = &decoded[close + 1..];
                let old_full = join_rename_segments(prefix, old_mid, suffix);
                let new_full = join_rename_segments(prefix, new_mid, suffix);
                return (Some(old_full), new_full);
            }
        }
    }

    if let Some((old_path, new_path)) = decoded.split_once(" => ") {
        return (
            Some(old_path.trim().to_string()),
            new_path.trim().to_string(),
        );
    }

    (None, decoded)
}

/// 解析类似 `src/{old.rs => new.rs}` 或 `old.rs => new.rs` 的 numstat 重命名路径并判断是否涉及锁文件。
fn numstat_path_is_lockfile(raw_path: &str) -> bool {
    let (old_opt, new_path) = resolve_numstat_old_new_paths(raw_path);
    is_lockfile_in_path(&new_path) || old_opt.as_deref().is_some_and(is_lockfile_in_path)
}

fn is_lockfile_in_path(path: &str) -> bool {
    Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(is_lockfile_name)
}

fn parse_numstat_raw_row(line: &str) -> Option<(u64, u64, &str)> {
    let mut cols = line.splitn(3, '\t');
    let (Some(add_s), Some(del_s), Some(path_s)) = (cols.next(), cols.next(), cols.next()) else {
        return None;
    };
    let add = add_s.trim().parse::<u64>().ok()?;
    let del = del_s.trim().parse::<u64>().ok()?;
    Some((add, del, path_s))
}

fn parse_numstat_line_counts(line: &str) -> Option<(u64, u64)> {
    parse_numstat_raw_row(line).map(|(add, del, _)| (add, del))
}

fn parse_numstat_line_with_path(line: &str) -> Option<(u64, u64, String)> {
    parse_numstat_raw_row(line)
        .map(|(add, del, path_s)| (add, del, resolve_numstat_old_new_paths(path_s).1))
}

pub(super) fn parse_numstat_totals(raw: &str) -> (u64, u64) {
    let mut added: u64 = 0;
    let mut deleted: u64 = 0;

    for line in raw.lines() {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.is_empty() {
            continue;
        }
        let Some((add, del, path_s)) = parse_numstat_raw_row(trimmed) else {
            continue;
        };
        if numstat_path_is_lockfile(path_s) {
            continue;
        }
        added = added.saturating_add(add);
        deleted = deleted.saturating_add(del);
    }

    (added, deleted)
}

/// 将合法公历年月日转换为自 1970-01-01 起的整数天数（Howard Hinnant 算法）。
pub(super) fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = month as i64;
    let d = day as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d)
}

fn ymd_to_epoch_days(ymd: &str) -> Option<i64> {
    let (year, month, day) = parse_date_ymd(ymd)?;
    Some(days_from_civil(year, month, day))
}

pub(super) fn fallback_utc_today_ymd() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let days = secs.div_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

fn parse_iso8601_date_hour_prefix(trimmed: &str) -> Option<(&str, u8)> {
    let bytes = trimmed.as_bytes();
    if bytes.len() < 13 || !bytes[..13].is_ascii() {
        return None;
    }
    let date_part = &trimmed[..10];
    parse_date_ymd(date_part)?;
    if !matches!(bytes[10], b'T' | b't') {
        return None;
    }
    if !bytes[11].is_ascii_digit() || !bytes[12].is_ascii_digit() {
        return None;
    }
    let hour: u8 = trimmed[11..13].parse().ok()?;
    (hour <= 23).then_some((date_part, hour))
}

/// 直接从 Git `%aI`（如 `2026-12-28T08:53:37+08:00`）提取本地日历日 `YYYY-MM-DD` 与小时 `0..23`。
pub fn parse_iso8601_date_hour(iso: &str) -> Option<(String, u8)> {
    let (date_part, hour) = parse_iso8601_date_hour_prefix(iso.trim())?;
    Some((date_part.to_string(), hour))
}

fn parse_iso8601_date_hm(iso: &str) -> Option<(String, u8, String)> {
    let trimmed = iso.trim();
    let (date_part, hour) = parse_iso8601_date_hour_prefix(trimmed)?;
    let bytes = trimmed.as_bytes();
    if bytes.len() < 16
        || bytes[13] != b':'
        || !bytes[14].is_ascii_digit()
        || !bytes[15].is_ascii_digit()
    {
        return None;
    }
    let minute: u8 = trimmed[14..16].parse().ok()?;
    if minute > 59 {
        return None;
    }
    Some((date_part.to_string(), hour, trimmed[11..16].to_string()))
}

/// 基于排序去重的活跃日期列表计算 `(currentStreakDays, longestStreakDays)`。
/// `currentStreakDays` 以今天或昨天为起点向前回溯连续活跃天数。
pub fn compute_streaks(sorted_active_dates: &[String], today_ymd: &str) -> (u32, u32) {
    let mut epoch_days: Vec<i64> = sorted_active_dates
        .iter()
        .filter_map(|d| ymd_to_epoch_days(d))
        .collect();
    epoch_days.sort_unstable();
    epoch_days.dedup();

    if epoch_days.is_empty() {
        return (0, 0);
    }

    let mut longest = 1u32;
    let mut run = 1u32;
    for pair in epoch_days.windows(2) {
        if pair[1] == pair[0] + 1 {
            run += 1;
            longest = longest.max(run);
        } else {
            run = 1;
        }
    }

    let current = match ymd_to_epoch_days(today_ymd) {
        Some(today_day) => {
            let active_set: HashSet<i64> = epoch_days.iter().copied().collect();
            let mut cursor = if active_set.contains(&today_day) {
                Some(today_day)
            } else if active_set.contains(&(today_day - 1)) {
                Some(today_day - 1)
            } else {
                None
            };
            let mut streak = 0u32;
            while let Some(day) = cursor {
                if active_set.contains(&day) {
                    streak += 1;
                    cursor = Some(day - 1);
                } else {
                    break;
                }
            }
            streak
        }
        None => 0,
    };

    (current, longest)
}

fn scan_commit_numstat_log<C, T>(
    raw: &str,
    ctx: &mut C,
    mut on_commit: impl FnMut(&mut C, &str) -> Option<T>,
    mut on_numstat: impl FnMut(&mut C, &mut T, &str),
) {
    let mut active: Option<T> = None;
    for line in raw.lines() {
        let trimmed = line.trim_end_matches('\r');
        if let Some(header) = trimmed.strip_prefix("---COMMIT\x1f") {
            active = on_commit(ctx, header);
            continue;
        }
        if trimmed.is_empty() {
            continue;
        }
        if let Some(state) = active.as_mut() {
            on_numstat(ctx, state, trimmed);
        }
    }
}

fn scan_commit_add_del_log<C, T>(
    raw: &str,
    ctx: &mut C,
    on_commit: impl FnMut(&mut C, &str) -> Option<T>,
    mut on_counts: impl FnMut(&mut C, &mut T, u64, u64),
) {
    scan_commit_numstat_log(raw, ctx, on_commit, |ctx, state, line| {
        if let Some((add, del)) = parse_numstat_line_counts(line) {
            on_counts(ctx, state, add, del);
        }
    });
}

fn scan_commit_path_numstat_log<C, T>(
    raw: &str,
    ctx: &mut C,
    on_commit: impl FnMut(&mut C, &str) -> Option<T>,
    mut on_entry: impl FnMut(&mut C, &mut T, u64, u64, String),
) {
    scan_commit_numstat_log(raw, ctx, on_commit, |ctx, state, line| {
        if let Some((add, del, path)) = parse_numstat_line_with_path(line) {
            on_entry(ctx, state, add, del, path);
        }
    });
}

fn claim_unique_commit_hash(seen_hashes: &mut HashSet<String>, raw_hash: &str) -> Option<String> {
    let hash = raw_hash.trim();
    if hash.is_empty() || !seen_hashes.insert(hash.to_string()) {
        return None;
    }
    Some(hash.to_string())
}

#[derive(Debug, Default)]
pub(super) struct ParsedHeatmapData {
    pub(super) total_commits: u32,
    pub(super) days: BTreeMap<String, HeatmapDayBucket>,
    pub(super) hourly_counts: Vec<u32>,
}

pub(super) fn parse_heatmap_log(
    raw: &str,
    author_emails: Option<&[String]>,
) -> ParsedHeatmapData {
    let email_filter: Option<HashSet<String>> = author_emails.and_then(|list| {
        let set: HashSet<String> = list
            .iter()
            .map(|e| e.trim().to_ascii_lowercase())
            .filter(|e| !e.is_empty())
            .collect();
        (!set.is_empty()).then_some(set)
    });

    struct HeatmapAcc {
        seen_hashes: HashSet<String>,
        data: ParsedHeatmapData,
    }

    let mut acc = HeatmapAcc {
        seen_hashes: HashSet::new(),
        data: ParsedHeatmapData {
            total_commits: 0,
            days: BTreeMap::new(),
            hourly_counts: vec![0u32; 24],
        },
    };

    scan_commit_add_del_log(
        raw,
        &mut acc,
        |acc, header| {
            let mut parts = header.splitn(3, '\x1f');
            let (Some(raw_hash), Some(iso), Some(email)) =
                (parts.next(), parts.next(), parts.next())
            else {
                return None;
            };
            claim_unique_commit_hash(&mut acc.seen_hashes, raw_hash)?;
            if let Some(filter) = email_filter.as_ref() {
                let norm_email = email.trim().to_ascii_lowercase();
                if !filter.contains(&norm_email) {
                    return None;
                }
            }
            let (date_ymd, hour) = parse_iso8601_date_hour(iso)?;
            acc.data.total_commits = acc.data.total_commits.saturating_add(1);
            if let Some(slot) = acc.data.hourly_counts.get_mut(hour as usize) {
                *slot = slot.saturating_add(1);
            }
            let bucket = acc
                .data
                .days
                .entry(date_ymd.clone())
                .or_insert_with(|| HeatmapDayBucket {
                    date: date_ymd.clone(),
                    commits: 0,
                    additions: 0,
                    deletions: 0,
                });
            bucket.commits = bucket.commits.saturating_add(1);
            Some(date_ymd)
        },
        |acc, date_key, add, del| {
            if let Some(bucket) = acc.data.days.get_mut(date_key) {
                bucket.additions = bucket.additions.saturating_add(add);
                bucket.deletions = bucket.deletions.saturating_add(del);
            }
        },
    );

    acc.data
}

pub(super) fn extract_emails_from_config_z(
    bytes: &[u8],
    seen_lower: &mut HashSet<String>,
    out: &mut Vec<String>,
) {
    for raw_entry in bytes.split(|&b| b == 0) {
        if raw_entry.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(raw_entry);
        let Some((key, val)) = text.split_once('\n') else {
            continue;
        };
        if key.trim().eq_ignore_ascii_case("user.email") {
            let trimmed = val.trim();
            if !trimmed.is_empty() && seen_lower.insert(trimmed.to_ascii_lowercase()) {
                out.push(trimmed.to_string());
            }
        }
    }
}

pub(super) fn collect_code_stats_sync(
    repo_path: &Path,
    paths: Vec<String>,
) -> (u32, Vec<LanguageStat>, Vec<LargestFileStat>) {
    let mut excluded_count: u32 = 0;

    struct LangAcc {
        spec: LanguageSpec,
        files: u32,
        sloc: u64,
        comments: u64,
        blanks: u64,
        total_lines: u64,
    }

    let mut lang_map: HashMap<&'static str, LangAcc> = HashMap::new();
    let mut all_files: Vec<LargestFileStat> = Vec::new();

    for rel_path in paths {
        if is_excluded_by_name(&rel_path) {
            excluded_count = excluded_count.saturating_add(1);
            continue;
        }

        let full_path = repo_path.join(&rel_path);
        let Ok(meta) = std::fs::symlink_metadata(&full_path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        if meta.len() > MAX_STATS_FILE_BYTES {
            excluded_count = excluded_count.saturating_add(1);
            continue;
        }

        let Some(spec) = detect_language(&rel_path) else {
            if matches!(probe_contains_nul(&full_path), Ok(true)) {
                excluded_count = excluded_count.saturating_add(1);
            }
            continue;
        };

        let counts = match scan_file_lines(&full_path, spec.syntax) {
            Ok(FileScanOutcome::Counted(counts)) => counts,
            Ok(FileScanOutcome::Binary) => {
                excluded_count = excluded_count.saturating_add(1);
                continue;
            }
            Err(_) => continue,
        };

        let total_lines = counts.total();
        let entry = lang_map.entry(spec.key).or_insert_with(|| LangAcc {
            spec,
            files: 0,
            sloc: 0,
            comments: 0,
            blanks: 0,
            total_lines: 0,
        });
        entry.files = entry.files.saturating_add(1);
        entry.sloc = entry.sloc.saturating_add(counts.sloc);
        entry.comments = entry.comments.saturating_add(counts.comments);
        entry.blanks = entry.blanks.saturating_add(counts.blanks);
        entry.total_lines = entry.total_lines.saturating_add(total_lines);

        all_files.push(LargestFileStat {
            path: rel_path,
            language_key: spec.key.to_string(),
            language_name: spec.name.to_string(),
            category: spec.category,
            sloc: counts.sloc,
            comments: counts.comments,
            blanks: counts.blanks,
            total_lines,
        });
    }

    let mut languages: Vec<LanguageStat> = lang_map
        .into_values()
        .map(|acc| LanguageStat {
            key: acc.spec.key.to_string(),
            name: acc.spec.name.to_string(),
            category: acc.spec.category,
            files: acc.files,
            sloc: acc.sloc,
            comments: acc.comments,
            blanks: acc.blanks,
            total_lines: acc.total_lines,
        })
        .collect();

    languages.sort_by(|a, b| {
        b.sloc
            .cmp(&a.sloc)
            .then_with(|| b.total_lines.cmp(&a.total_lines))
            .then_with(|| b.files.cmp(&a.files))
            .then_with(|| a.key.cmp(&b.key))
    });

    all_files.sort_by(|a, b| {
        b.total_lines
            .cmp(&a.total_lines)
            .then_with(|| b.sloc.cmp(&a.sloc))
            .then_with(|| a.path.cmp(&b.path))
    });
    all_files.truncate(LARGEST_FILES_LIMIT);

    (excluded_count, languages, all_files)
}

/// 确定性 128 位指纹哈希（跨进程稳定，用于 SQLite 缓存指纹比对）。
pub(super) fn deterministic_fingerprint_hex(parts: &[&[u8]]) -> String {
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0xaf63bd4c8601b7df;
    for part in parts {
        for &b in *part {
            h1 ^= b as u64;
            h1 = h1.wrapping_mul(0x100000001b3);
            h2 = h2.wrapping_mul(0x9e3779b97f4a7c15) ^ (b as u64).wrapping_add(1);
        }
        h1 ^= 0xff;
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 = h2.wrapping_mul(0x9e3779b97f4a7c15) ^ 0xff;
    }
    format!("{h1:016x}{h2:016x}")
}

/// 解析 `git status --porcelain=v1 -z` 并采集工作区脏文件的 `(len, mtime)` 摘要。
pub(super) fn collect_porcelain_dirty_fingerprint(repo_path: &Path, status_bytes: &[u8]) -> String {
    if status_bytes.is_empty() {
        return "clean".to_string();
    }
    let parts: Vec<&[u8]> = status_bytes.split(|&b| b == 0).collect();
    let mut entries: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < parts.len() {
        let raw = parts[i];
        i += 1;
        if raw.len() < 4 {
            continue;
        }
        let status_xy = String::from_utf8_lossy(&raw[..2]);
        let rel_path = String::from_utf8_lossy(&raw[3..]);
        let meta_sig = match std::fs::symlink_metadata(repo_path.join(rel_path.as_ref())) {
            Ok(meta) => {
                let len = meta.len();
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                format!("{len}:{mtime}")
            }
            Err(_) => "missing".to_string(),
        };
        entries.push(format!("{status_xy}:{rel_path}:{meta_sig}"));

        if (matches!(raw[0], b'R' | b'C') || matches!(raw[1], b'R' | b'C')) && i < parts.len() {
            i += 1;
        }
    }
    entries.sort_unstable();
    let joined = entries.join("\n");
    deterministic_fingerprint_hex(&[joined.as_bytes()])
}

pub(super) fn parse_overview_commits_log(
    raw: &str,
    year_filter: Option<u32>,
) -> Vec<CachedOverviewCommit> {
    let year_prefix = year_filter.map(|y| format!("{y:04}-"));
    let mut state = (HashSet::<String>::new(), Vec::<CachedOverviewCommit>::new());

    scan_commit_add_del_log(
        raw,
        &mut state,
        |(seen_hashes, commits), header| {
            let mut parts = header.splitn(3, '\x1f');
            let (Some(raw_hash), Some(iso), Some(email)) =
                (parts.next(), parts.next(), parts.next())
            else {
                return None;
            };
            let hash = claim_unique_commit_hash(seen_hashes, raw_hash)?;
            let (date_ymd, hour, _) = parse_iso8601_date_hm(iso)?;
            if let Some(ref prefix) = year_prefix {
                if !date_ymd.starts_with(prefix) {
                    return None;
                }
            }
            commits.push(CachedOverviewCommit {
                hash,
                date_ymd,
                hour,
                author_email: email.trim().to_string(),
                additions: 0,
                deletions: 0,
            });
            Some(commits.len() - 1)
        },
        |(_, commits), idx, add, del| {
            commits[*idx].additions = commits[*idx].additions.saturating_add(add);
            commits[*idx].deletions = commits[*idx].deletions.saturating_add(del);
        },
    );

    state.1
}

#[derive(Debug, Clone)]
pub(super) struct ParsedDayCommit {
    pub(super) repo_path: String,
    pub(super) hash: String,
    pub(super) short_hash: String,
    pub(super) subject: String,
    pub(super) author_email: String,
    pub(super) time_hm: String,
    pub(super) authored_ts: i64,
    pub(super) additions: u64,
    pub(super) deletions: u64,
}

pub(super) fn parse_day_commits_log(
    repo_path: &str,
    raw: &str,
    target_date: &str,
) -> Vec<ParsedDayCommit> {
    let mut state = (HashSet::<String>::new(), Vec::<ParsedDayCommit>::new());

    scan_commit_add_del_log(
        raw,
        &mut state,
        |(seen_hashes, commits), header| {
            let mut parts = header.splitn(6, '\x1f');
            let (
                Some(raw_hash),
                Some(short_hash),
                Some(iso),
                Some(email),
                Some(ts_raw),
                Some(subject),
            ) = (
                parts.next(),
                parts.next(),
                parts.next(),
                parts.next(),
                parts.next(),
                parts.next(),
            )
            else {
                return None;
            };
            let hash = claim_unique_commit_hash(seen_hashes, raw_hash)?;
            let (date_ymd, _, time_hm) = parse_iso8601_date_hm(iso)?;
            if date_ymd != target_date {
                return None;
            }
            let authored_ts = ts_raw.trim().parse::<i64>().unwrap_or(0);
            commits.push(ParsedDayCommit {
                repo_path: repo_path.to_string(),
                hash,
                short_hash: short_hash.trim().to_string(),
                subject: subject.trim().to_string(),
                author_email: email.trim().to_string(),
                time_hm,
                authored_ts,
                additions: 0,
                deletions: 0,
            });
            Some(commits.len() - 1)
        },
        |(_, commits), idx, add, del| {
            commits[*idx].additions = commits[*idx].additions.saturating_add(add);
            commits[*idx].deletions = commits[*idx].deletions.saturating_add(del);
        },
    );

    state.1
}

pub(super) fn build_repo_overview_row(repo_path: &str, stats: &RepoCodeStats) -> RepoOverviewStatRow {
    let code_langs: Vec<&LanguageStat> = stats
        .languages
        .iter()
        .filter(|l| l.category == LanguageCategory::Code)
        .collect();
    let active_langs: Vec<&LanguageStat> = if code_langs.is_empty() {
        stats.languages.iter().collect()
    } else {
        code_langs
    };
    let primary = active_langs.first().copied();
    let secondary = active_langs.get(1).copied();
    let sloc: u64 = active_langs.iter().map(|l| l.sloc).sum();
    let total_files: u32 = active_langs.iter().map(|l| l.files).sum();
    let recent_30d_net =
        (stats.recent_30d_added as i64).saturating_sub(stats.recent_30d_deleted as i64);

    RepoOverviewStatRow {
        repo_path: repo_path.to_string(),
        primary_language_key: primary.map(|l| l.key.clone()),
        primary_language_name: primary.map(|l| l.name.clone()),
        secondary_language_name: secondary.map(|l| l.name.clone()),
        sloc,
        total_files,
        recent_30d_added: stats.recent_30d_added,
        recent_30d_deleted: stats.recent_30d_deleted,
        recent_30d_net,
        error: None,
    }
}

pub(super) fn normalize_email_filter(author_emails: Option<&[String]>) -> Option<HashSet<String>> {
    author_emails.map(|list| {
        list.iter()
            .map(|e| e.trim().to_ascii_lowercase())
            .filter(|e| !e.is_empty())
            .collect()
    })
}

#[derive(Debug, Clone)]
pub(super) struct TrackedCodeCandidate {
    pub(super) path: String,
    pub(super) language_key: &'static str,
    pub(super) language_name: &'static str,
    pub(super) sloc: u64,
    pub(super) total_lines: u64,
}

#[derive(Debug, Default)]
pub(super) struct TrackedCodeSnapshot {
    pub(super) total_code_sloc: u64,
    pub(super) existing_code_langs: HashMap<String, (&'static str, &'static str)>,
    pub(super) stale_candidates: Vec<TrackedCodeCandidate>,
}

pub(super) fn collect_tracked_code_snapshot_sync(
    repo_path: &Path,
    tracked_paths: Vec<String>,
    stale_min_sloc: u32,
) -> TrackedCodeSnapshot {
    let mut snapshot = TrackedCodeSnapshot::default();
    let min_sloc = u64::from(stale_min_sloc);

    for rel_path in tracked_paths {
        if is_excluded_by_name(&rel_path) {
            continue;
        }
        let Some(spec) = detect_language(&rel_path) else {
            continue;
        };
        if spec.category != LanguageCategory::Code {
            continue;
        }
        let full_path = repo_path.join(&rel_path);
        let Ok(meta) = std::fs::symlink_metadata(&full_path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_STATS_FILE_BYTES {
            continue;
        }
        let Ok(FileScanOutcome::Counted(counts)) = scan_file_lines(&full_path, spec.syntax) else {
            continue;
        };

        snapshot.total_code_sloc = snapshot.total_code_sloc.saturating_add(counts.sloc);
        snapshot
            .existing_code_langs
            .insert(rel_path.clone(), (spec.key, spec.name));

        if counts.sloc >= min_sloc {
            snapshot.stale_candidates.push(TrackedCodeCandidate {
                path: rel_path,
                language_key: spec.key,
                language_name: spec.name,
                sloc: counts.sloc,
                total_lines: counts.total(),
            });
        }
    }

    snapshot.stale_candidates.sort_by(|a, b| {
        b.sloc
            .cmp(&a.sloc)
            .then_with(|| b.total_lines.cmp(&a.total_lines))
            .then_with(|| a.path.cmp(&b.path))
    });
    snapshot.stale_candidates.truncate(STALE_CANDIDATES_LIMIT);
    snapshot
}

pub(super) fn parse_churn_files_log(
    raw: &str,
    existing_code_langs: &HashMap<String, (&'static str, &'static str)>,
) -> Vec<ChurnFileStat> {
    struct ChurnAcc {
        language_key: &'static str,
        language_name: &'static str,
        commits: u32,
        additions: u64,
        deletions: u64,
        last_modified_at: i64,
    }

    struct ChurnState<'a> {
        existing_code_langs: &'a HashMap<String, (&'static str, &'static str)>,
        map: HashMap<String, ChurnAcc>,
        seen_in_commit: HashSet<String>,
    }

    let mut state = ChurnState {
        existing_code_langs,
        map: HashMap::new(),
        seen_in_commit: HashSet::new(),
    };

    scan_commit_path_numstat_log(
        raw,
        &mut state,
        |state, header| {
            state.seen_in_commit.clear();
            header.trim().parse::<i64>().ok()
        },
        |state, ts, add, del, path| {
            let Some(&(language_key, language_name)) = state.existing_code_langs.get(&path) else {
                return;
            };
            let entry = state.map.entry(path.clone()).or_insert_with(|| ChurnAcc {
                language_key,
                language_name,
                commits: 0,
                additions: 0,
                deletions: 0,
                last_modified_at: *ts,
            });
            if state.seen_in_commit.insert(path) {
                entry.commits = entry.commits.saturating_add(1);
            }
            entry.additions = entry.additions.saturating_add(add);
            entry.deletions = entry.deletions.saturating_add(del);
            entry.last_modified_at = entry.last_modified_at.max(*ts);
        },
    );

    let mut items: Vec<ChurnFileStat> = state
        .map
        .into_iter()
        .map(|(path, acc)| ChurnFileStat {
            path,
            language_key: acc.language_key.to_string(),
            language_name: acc.language_name.to_string(),
            commits: acc.commits,
            additions: acc.additions,
            deletions: acc.deletions,
            last_modified_at: acc.last_modified_at,
        })
        .collect();

    items.sort_by(|a, b| {
        b.commits
            .cmp(&a.commits)
            .then_with(|| (b.additions + b.deletions).cmp(&(a.additions + a.deletions)))
            .then_with(|| b.last_modified_at.cmp(&a.last_modified_at))
            .then_with(|| a.path.cmp(&b.path))
    });
    items.truncate(BLOAT_RADAR_TOP_LIMIT);
    items
}

fn is_source_code_path_for_growth(path: &str) -> bool {
    !path.is_empty()
        && !is_excluded_by_name(path)
        && detect_language(path).is_some_and(|spec| spec.category == LanguageCategory::Code)
}

pub(super) fn compute_loc_growth_weeks(
    raw: &str,
    current_code_sloc: u64,
    growth_weeks: u32,
    now_secs: i64,
    today_ymd: &str,
) -> Vec<LocGrowthWeekPoint> {
    let week_count = growth_weeks.clamp(1, MAX_GROWTH_WEEKS) as usize;
    let today_epoch_day =
        ymd_to_epoch_days(today_ymd).unwrap_or_else(|| now_secs.div_euclid(86_400));

    struct GrowthAcc {
        week_added: Vec<u64>,
        week_deleted: Vec<u64>,
        week_commits: Vec<u32>,
    }

    let mut acc = GrowthAcc {
        week_added: vec![0u64; week_count],
        week_deleted: vec![0u64; week_count],
        week_commits: vec![0u32; week_count],
    };

    scan_commit_path_numstat_log(
        raw,
        &mut acc,
        |_, header| {
            let ts = header.trim().parse::<i64>().ok()?;
            let age_secs = now_secs.saturating_sub(ts).max(0);
            let weeks_ago = (age_secs / (7 * 86_400)) as usize;
            if weeks_ago < week_count {
                Some((week_count - 1 - weeks_ago, false))
            } else {
                None
            }
        },
        |acc, state, add, del, path| {
            if !is_source_code_path_for_growth(&path) {
                return;
            }
            let (idx, commit_counted) = state;
            if !*commit_counted {
                acc.week_commits[*idx] = acc.week_commits[*idx].saturating_add(1);
                *commit_counted = true;
            }
            acc.week_added[*idx] = acc.week_added[*idx].saturating_add(add);
            acc.week_deleted[*idx] = acc.week_deleted[*idx].saturating_add(del);
        },
    );

    let mut deltas = vec![0i64; week_count];
    let mut estimated_slocs = vec![0u64; week_count];
    let mut running_sloc = current_code_sloc as i64;

    for idx in (0..week_count).rev() {
        let delta = (acc.week_added[idx] as i64).saturating_sub(acc.week_deleted[idx] as i64);
        deltas[idx] = delta;
        estimated_slocs[idx] = running_sloc.max(0) as u64;
        running_sloc = running_sloc.saturating_sub(delta);
    }

    (0..week_count)
        .map(|idx| {
            let weeks_ago = (week_count - 1 - idx) as i64;
            let week_end_day = today_epoch_day - weeks_ago * 7;
            let (year, month, day) = civil_from_days(week_end_day);
            let doy = week_end_day - days_from_civil(year, 1, 1) + 1;
            let week_num = ((doy - 1) / 7) + 1;
            LocGrowthWeekPoint {
                week_label: format!("W{week_num:02}"),
                week_end_date: format!("{year:04}-{month:02}-{day:02}"),
                estimated_sloc: estimated_slocs[idx],
                delta: deltas[idx],
                commits: acc.week_commits[idx],
            }
        })
        .collect()
}
