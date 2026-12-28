mod analytics;
mod cache;
mod sloc;

use serde::{Deserialize, Serialize};

pub use analytics::{compute_streaks, parse_iso8601_date_hour};

const MAX_STATS_FILE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_HEATMAP_DAYS: u32 = 3650;
const OVERVIEW_CONCURRENCY_LIMIT: usize = 4;
const BLOAT_RADAR_TOP_LIMIT: usize = 15;
const MAX_GROWTH_WEEKS: u32 = 104;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LanguageCategory {
    Code,
    ConfigDocs,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguageStat {
    pub key: String,
    pub name: String,
    pub category: LanguageCategory,
    pub files: u32,
    pub sloc: u64,
    pub comments: u64,
    pub blanks: u64,
    pub total_lines: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LargestFileStat {
    pub path: String,
    pub language_key: String,
    pub language_name: String,
    pub category: LanguageCategory,
    pub sloc: u64,
    pub comments: u64,
    pub blanks: u64,
    pub total_lines: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoCodeStats {
    pub head_short_hash: Option<String>,
    pub scanned_at: i64,
    pub from_cache: bool,
    pub elapsed_ms: u64,
    pub excluded_count: u32,
    pub languages: Vec<LanguageStat>,
    pub largest_files: Vec<LargestFileStat>,
    #[serde(rename = "recent30dAdded")]
    pub recent_30d_added: u64,
    #[serde(rename = "recent30dDeleted")]
    pub recent_30d_deleted: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeatmapDayBucket {
    pub date: String,
    pub commits: u32,
    pub additions: u64,
    pub deletions: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoActivityHeatmap {
    pub head_short_hash: Option<String>,
    pub scanned_at: i64,
    pub from_cache: bool,
    pub elapsed_ms: u64,
    pub total_commits: u32,
    pub current_streak_days: u32,
    pub longest_streak_days: u32,
    pub active_days: u32,
    pub days: Vec<HeatmapDayBucket>,
    pub hourly_counts: Vec<u32>,
    pub detected_emails: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalAuthorEmailStat {
    pub email: String,
    pub commits: u32,
    pub is_configured: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoOverviewStatRow {
    pub repo_path: String,
    pub primary_language_key: Option<String>,
    pub primary_language_name: Option<String>,
    pub secondary_language_name: Option<String>,
    pub sloc: u64,
    pub total_files: u32,
    #[serde(rename = "recent30dAdded")]
    pub recent_30d_added: u64,
    #[serde(rename = "recent30dDeleted")]
    pub recent_30d_deleted: u64,
    #[serde(rename = "recent30dNet")]
    pub recent_30d_net: i64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewGlobalInsights {
    pub scanned_at: i64,
    pub elapsed_ms: u64,
    pub cache_hits: u32,
    pub repo_count: u32,
    pub total_commits: u32,
    pub current_streak_days: u32,
    pub longest_streak_days: u32,
    pub today_commits: u32,
    pub total_sloc: u64,
    pub total_files: u32,
    #[serde(rename = "recent30dAdded")]
    pub recent_30d_added: u64,
    #[serde(rename = "recent30dDeleted")]
    pub recent_30d_deleted: u64,
    pub days: Vec<HeatmapDayBucket>,
    pub hourly_counts: Vec<u32>,
    pub author_emails: Vec<GlobalAuthorEmailStat>,
    pub repos: Vec<RepoOverviewStatRow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalDayCommitItem {
    pub repo_path: String,
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub author_email: String,
    pub time_hm: String,
    pub additions: u64,
    pub deletions: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChurnFileStat {
    pub path: String,
    pub language_key: String,
    pub language_name: String,
    pub commits: u32,
    pub additions: u64,
    pub deletions: u64,
    pub last_modified_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaleFileStat {
    pub path: String,
    pub language_key: String,
    pub language_name: String,
    pub sloc: u64,
    pub total_lines: u64,
    pub last_modified_at: i64,
    pub stale_days: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocGrowthWeekPoint {
    pub week_label: String,
    pub week_end_date: String,
    pub estimated_sloc: u64,
    pub delta: i64,
    pub commits: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoBloatRadar {
    pub head_short_hash: Option<String>,
    pub scanned_at: i64,
    pub from_cache: bool,
    pub elapsed_ms: u64,
    pub churn_days: u32,
    pub stale_days: u32,
    pub churn_files: Vec<ChurnFileStat>,
    pub stale_files: Vec<StaleFileStat>,
    pub growth_weeks: Vec<LocGrowthWeekPoint>,
}

#[derive(Debug, Clone, Copy)]
pub struct BloatRadarOptions {
    pub churn_days: u32,
    pub stale_days: u32,
    pub stale_min_sloc: u32,
    pub growth_weeks: u32,
    pub force_refresh: bool,
}

impl BloatRadarOptions {
    pub fn from_raw(
        churn_days: Option<u32>,
        stale_days: Option<u32>,
        stale_min_sloc: Option<u32>,
        growth_weeks: Option<u32>,
        force_refresh: Option<bool>,
    ) -> Self {
        Self {
            churn_days: churn_days.unwrap_or(90).clamp(1, MAX_HEATMAP_DAYS),
            stale_days: stale_days.unwrap_or(90).clamp(1, MAX_HEATMAP_DAYS),
            stale_min_sloc: stale_min_sloc.unwrap_or(200),
            growth_weeks: growth_weeks.unwrap_or(12).clamp(1, MAX_GROWTH_WEEKS),
            force_refresh: force_refresh.unwrap_or(false),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct CachedOverviewCommit {
    hash: String,
    date_ymd: String,
    hour: u8,
    author_email: String,
    additions: u64,
    deletions: u64,
}
