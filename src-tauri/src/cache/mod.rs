pub mod cleaner;
pub mod rules;
pub mod scanner;

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};

use serde::{Deserialize, Serialize};

use crate::git::watcher::canonicalize_best_effort;
use crate::i18n::AppLocale;
use crate::runner::RunSessionSnapshot;

pub const CACHE_CLEAN_PROGRESS_EVENT: &str = "monogit://cache-clean-progress";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CacheTier {
    BuildArtifact,
    ExternalAttributed,
    Dependency,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CacheEcosystem {
    Rust,
    Node,
    Xcode,
    Android,
    Harmony,
    Python,
    Cmake,
    Java,
    Flutter,
    MonogitRunner,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheEntryItem {
    pub id: String,
    pub repo_path: Option<String>,
    pub worktree_path: Option<String>,
    pub worktree_label: Option<String>,
    pub is_linked_worktree: bool,
    pub abs_path: String,
    pub display_path: String,
    pub rule_id: String,
    pub ecosystem: CacheEcosystem,
    pub tier: CacheTier,
    pub logical_bytes: u64,
    pub disk_bytes: u64,
    pub reclaimable_bytes: u64,
    pub shared_hardlink_bytes: u64,
    pub has_shared_hardlinks: bool,
    pub unignored_warning: bool,
    pub rebuild_hint: String,
    pub file_count: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrunableWorktreeItem {
    pub id: String,
    pub repo_path: String,
    pub repo_name: String,
    pub worktree_path: String,
    pub worktree_label: String,
    pub branch: Option<String>,
    pub agent: String,
    pub prune_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoCacheScanResult {
    pub repo_path: String,
    pub repo_name: String,
    pub last_commit_at: Option<i64>,
    pub total_disk_bytes: u64,
    pub git_dir_bytes: u64,
    pub source_bytes: u64,
    pub build_reclaimable_bytes: u64,
    pub external_reclaimable_bytes: u64,
    pub dependency_reclaimable_bytes: u64,
    pub total_reclaimable_bytes: u64,
    pub total_logical_bytes: u64,
    pub worktree_count: usize,
    pub has_active_run: bool,
    pub items: Vec<CacheEntryItem>,
    #[serde(default)]
    pub prunable_worktrees: Vec<PrunableWorktreeItem>,
    pub scanned_at: i64,
    pub elapsed_ms: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrphanDerivedDataItem {
    pub id: String,
    pub abs_path: String,
    pub dir_name: String,
    pub workspace_path: Option<String>,
    pub disk_bytes: u64,
    pub reclaimable_bytes: u64,
    pub file_count: u64,
    pub last_modified_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrphanRunnerCacheItem {
    pub id: String,
    pub abs_path: String,
    pub dir_name: String,
    pub category: String,
    pub disk_bytes: u64,
    pub reclaimable_bytes: u64,
    pub file_count: u64,
    pub last_modified_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewCacheScanResult {
    pub repos: Vec<RepoCacheScanResult>,
    pub orphan_derived_data: Vec<OrphanDerivedDataItem>,
    pub orphan_runner_caches: Vec<OrphanRunnerCacheItem>,
    pub prunable_worktrees: Vec<PrunableWorktreeItem>,
    pub total_build_reclaimable_bytes: u64,
    pub total_external_reclaimable_bytes: u64,
    pub total_dependency_reclaimable_bytes: u64,
    pub total_orphan_bytes: u64,
    pub total_git_dir_bytes: u64,
    pub scanned_at: i64,
    pub elapsed_ms: u64,
    pub cancelled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheCleanTarget {
    pub abs_path: String,
    pub repo_path: Option<String>,
    pub worktree_path: Option<String>,
    pub tier: CacheTier,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheCleanItemOutcome {
    pub abs_path: String,
    pub ok: bool,
    pub freed_bytes: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheCleanResult {
    pub succeeded_count: usize,
    pub failed_count: usize,
    pub freed_bytes: u64,
    pub outcomes: Vec<CacheCleanItemOutcome>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheCleanProgressEvent {
    pub job_id: String,
    pub completed: usize,
    pub total: usize,
    pub current_path: String,
    pub freed_bytes: u64,
    pub done: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitGcResult {
    pub repo_path: String,
    pub before_bytes: u64,
    pub after_bytes: u64,
    pub freed_bytes: u64,
}

#[derive(Default)]
pub struct CacheScanManager {
    active_tokens: Mutex<Vec<Weak<AtomicBool>>>,
    repo_cache: Mutex<HashMap<String, (AppLocale, RepoCacheScanResult)>>,
}

impl CacheScanManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn begin_scan(&self) -> Arc<AtomicBool> {
        let token = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.active_tokens.lock() {
            guard.retain(|w| w.strong_count() > 0);
            guard.push(Arc::downgrade(&token));
        }
        token
    }

    pub fn cancel_all(&self) {
        if let Ok(mut guard) = self.active_tokens.lock() {
            guard.retain(|w| {
                if let Some(arc) = w.upgrade() {
                    arc.store(true, Ordering::Release);
                    true
                } else {
                    false
                }
            });
        }
    }

    pub fn get_cached_repo(
        &self,
        repo_path: &str,
        locale: AppLocale,
        sessions: &[RunSessionSnapshot],
    ) -> Option<RepoCacheScanResult> {
        let key = cache_map_key(Path::new(repo_path.trim()));
        let guard = self.repo_cache.lock().ok()?;
        let (cached_locale, result) = guard.get(&key)?;
        if *cached_locale != locale {
            return None;
        }
        let mut cloned = result.clone();
        let normalized_repo = repo_path.trim().to_string();
        cloned.repo_path = normalized_repo.clone();
        for wt in &mut cloned.prunable_worktrees {
            wt.repo_path = normalized_repo.clone();
        }
        let repo_canon_str = canonicalize_best_effort(Path::new(repo_path.trim()))
            .to_string_lossy()
            .into_owned();
        let worktree_paths: Vec<String> = cloned
            .items
            .iter()
            .filter_map(|item| item.worktree_path.clone())
            .collect();
        cloned.has_active_run = sessions.iter().any(|s| {
            s.is_active
                && (s.main_repo_path == repo_canon_str
                    || s.worktree_path == repo_canon_str
                    || worktree_paths.iter().any(|w| w == &s.worktree_path))
        });
        cloned.elapsed_ms = 0;
        Some(cloned)
    }

    pub fn store_cached_repo(&self, locale: AppLocale, result: &RepoCacheScanResult) {
        if result.error.is_some() {
            return;
        }
        let key = cache_map_key(Path::new(&result.repo_path));
        if let Ok(mut guard) = self.repo_cache.lock() {
            if guard.len() >= 128 && !guard.contains_key(&key) {
                guard.clear();
            }
            guard.insert(key, (locale, result.clone()));
        }
    }

    pub fn invalidate_repo(&self, repo_path: &Path) {
        let key = cache_map_key(repo_path);
        if let Ok(mut guard) = self.repo_cache.lock() {
            guard.remove(&key);
        }
    }

    pub fn invalidate_all(&self) {
        if let Ok(mut guard) = self.repo_cache.lock() {
            guard.clear();
        }
    }
}

fn cache_map_key(path: &Path) -> String {
    canonicalize_best_effort(path)
        .to_string_lossy()
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serde_enums_and_structs_match_exact_contract() {
        assert_eq!(
            serde_json::to_string(&CacheTier::BuildArtifact).unwrap(),
            "\"build-artifact\""
        );
        assert_eq!(
            serde_json::to_string(&CacheTier::ExternalAttributed).unwrap(),
            "\"external-attributed\""
        );
        assert_eq!(
            serde_json::to_string(&CacheTier::Dependency).unwrap(),
            "\"dependency\""
        );

        assert_eq!(
            serde_json::to_string(&CacheEcosystem::MonogitRunner).unwrap(),
            "\"monogit-runner\""
        );
        assert_eq!(
            serde_json::to_string(&CacheEcosystem::Cmake).unwrap(),
            "\"cmake\""
        );

        let entry = CacheEntryItem {
            id: "1".into(),
            repo_path: Some("/repo".into()),
            worktree_path: Some("/repo".into()),
            worktree_label: Some("repo".into()),
            is_linked_worktree: false,
            abs_path: "/repo/target".into(),
            display_path: "target".into(),
            rule_id: "rust-target".into(),
            ecosystem: CacheEcosystem::Rust,
            tier: CacheTier::BuildArtifact,
            logical_bytes: 100,
            disk_bytes: 4096,
            reclaimable_bytes: 4096,
            shared_hardlink_bytes: 0,
            has_shared_hardlinks: false,
            unignored_warning: false,
            rebuild_hint: "cargo build".into(),
            file_count: 1,
        };
        let json = serde_json::to_value(&entry).unwrap();
        assert!(json.get("repoPath").is_some());
        assert!(json.get("worktreePath").is_some());
        assert!(json.get("worktreeLabel").is_some());
        assert!(json.get("isLinkedWorktree").is_some());
        assert!(json.get("absPath").is_some());
        assert!(json.get("displayPath").is_some());
        assert!(json.get("ruleId").is_some());
        assert!(json.get("logicalBytes").is_some());
        assert!(json.get("diskBytes").is_some());
        assert!(json.get("reclaimableBytes").is_some());
        assert!(json.get("sharedHardlinkBytes").is_some());
        assert!(json.get("hasSharedHardlinks").is_some());
        assert!(json.get("unignoredWarning").is_some());
        assert!(json.get("rebuildHint").is_some());
        assert!(json.get("fileCount").is_some());
    }

    #[test]
    fn scan_manager_cancels_active_tokens_and_starts_fresh_on_next_scan() {
        let mgr = CacheScanManager::new();
        let t1 = mgr.begin_scan();
        assert!(!t1.load(Ordering::Acquire));
        mgr.cancel_all();
        assert!(t1.load(Ordering::Acquire));

        let t2 = mgr.begin_scan();
        assert!(!t2.load(Ordering::Acquire));
    }
}
