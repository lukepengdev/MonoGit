use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Instant, UNIX_EPOCH};

use tokio::sync::Semaphore;

use crate::db::now_unix_millis;
use crate::git::watcher::{canonicalize_best_effort, resolve_git_watch_dirs};
use crate::git::worktree::WorktreeInfo;
use crate::git::{GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};
use crate::i18n::{pick, AppLocale};
use crate::runner::{cache_key_for_path, RunSessionSnapshot};

use super::rules::{
    collect_rules_for_dir, default_xcode_derived_data_dir, should_skip_anchor_descent,
    CacheRuleCandidate, DirAnchors,
};
use super::{
    CacheEcosystem, CacheEntryItem, CacheScanManager, CacheTier, OrphanDerivedDataItem,
    OrphanRunnerCacheItem, OverviewCacheScanResult, PrunableWorktreeItem, RepoCacheScanResult,
};

const MAX_PROBE_DEPTH: usize = 3;
const OVERVIEW_SCAN_CONCURRENCY: usize = 4;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DirSizeStats {
    pub logical_bytes: u64,
    pub disk_bytes: u64,
    pub reclaimable_bytes: u64,
    pub shared_hardlink_bytes: u64,
    pub has_shared_hardlinks: bool,
    pub file_count: u64,
}

/// 遍历目录并按 `(dev, ino)` 去重统计 APFS 实际块占用与外部硬链接共享字节。
/// 全程使用 `symlink_metadata` 且不跟随符号链接；遇到 `skip_subtrees` 中的子树直接跳过以免重复统计。
pub fn measure_dir_stats(
    root: &Path,
    skip_subtrees: &HashSet<PathBuf>,
    cancel_flag: Option<&AtomicBool>,
) -> DirSizeStats {
    let Ok(root_meta) = fs::symlink_metadata(root) else {
        return DirSizeStats::default();
    };
    if root_meta.file_type().is_symlink() {
        return DirSizeStats::default();
    }
    if root_meta.is_file() {
        let logical = root_meta.len();
        #[cfg(unix)]
        let (disk, reclaimable, shared, has_shared) = {
            use std::os::unix::fs::MetadataExt;
            let alloc = root_meta.blocks().saturating_mul(512);
            if root_meta.nlink() > 1 {
                (alloc, 0, alloc, true)
            } else {
                (alloc, alloc, 0, false)
            }
        };
        #[cfg(not(unix))]
        let (disk, reclaimable, shared, has_shared) = (logical, logical, 0, false);

        return DirSizeStats {
            logical_bytes: logical,
            disk_bytes: disk,
            reclaimable_bytes: reclaimable,
            shared_hardlink_bytes: shared,
            has_shared_hardlinks: has_shared,
            file_count: 1,
        };
    }
    if !root_meta.is_dir() {
        return DirSizeStats::default();
    }

    let mut logical_bytes = 0u64;
    let mut file_count = 0u64;
    #[cfg(unix)]
    let mut inodes: HashMap<(u64, u64), (u64, u64, usize)> = HashMap::new();
    #[cfg(not(unix))]
    let mut fallback_disk_bytes = 0u64;

    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if cancel_flag.is_some_and(|c| c.load(Ordering::Acquire)) {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if skip_subtrees.contains(&path) {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                logical_bytes = logical_bytes.saturating_add(meta.len());
                file_count = file_count.saturating_add(1);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    let key = (meta.dev(), meta.ino());
                    let alloc = meta.blocks().saturating_mul(512);
                    let nlink = meta.nlink();
                    let slot = inodes.entry(key).or_insert((alloc, nlink, 0));
                    slot.2 = slot.2.saturating_add(1);
                }
                #[cfg(not(unix))]
                {
                    fallback_disk_bytes = fallback_disk_bytes.saturating_add(meta.len());
                }
            }
        }
    }

    #[cfg(unix)]
    let (disk_bytes, reclaimable_bytes, shared_hardlink_bytes, has_shared_hardlinks) = {
        let mut disk = 0u64;
        let mut reclaimable = 0u64;
        let mut shared = 0u64;
        let mut has_shared = false;
        for (_, (alloc_bytes, nlink, local_links)) in inodes {
            disk = disk.saturating_add(alloc_bytes);
            if nlink > local_links as u64 {
                shared = shared.saturating_add(alloc_bytes);
                has_shared = true;
            } else {
                reclaimable = reclaimable.saturating_add(alloc_bytes);
            }
        }
        (disk, reclaimable, shared, has_shared)
    };

    #[cfg(not(unix))]
    let (disk_bytes, reclaimable_bytes, shared_hardlink_bytes, has_shared_hardlinks) =
        (fallback_disk_bytes, fallback_disk_bytes, 0u64, false);

    DirSizeStats {
        logical_bytes,
        disk_bytes,
        reclaimable_bytes,
        shared_hardlink_bytes,
        has_shared_hardlinks,
        file_count,
    }
}

#[derive(Debug, Clone)]
struct CandidateMatch {
    abs_path: PathBuf,
    rel_slash: String,
    rule: CacheRuleCandidate,
}

fn rel_path_to_slash(rel: &Path) -> String {
    rel.components()
        .filter_map(|c| match c {
            Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn probe_worktree_candidates(wt_canon: &Path, cancel: &AtomicBool) -> Vec<CandidateMatch> {
    let mut queue = VecDeque::new();
    queue.push_back((wt_canon.to_path_buf(), 0usize));

    let mut seen_paths: HashSet<PathBuf> = HashSet::new();
    let mut candidates = Vec::new();

    while let Some((dir, depth)) = queue.pop_front() {
        if cancel.load(Ordering::Acquire) {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };

        let mut files = HashSet::new();
        let mut subdirs = HashSet::new();
        let mut has_xcode_container = false;

        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if name.ends_with(".xcodeproj") || name.ends_with(".xcworkspace") {
                has_xcode_container = true;
            }
            if ft.is_dir() {
                subdirs.insert(name);
            } else if ft.is_file() {
                files.insert(name);
            }
        }

        let rules = collect_rules_for_dir(&DirAnchors {
            files: &files,
            subdirs: &subdirs,
            has_xcode_container,
        });

        let mut matched_top_subdirs: HashSet<String> = HashSet::new();
        for rule in rules {
            let cand_path = dir.join(rule.rel_path);
            let Ok(meta) = fs::symlink_metadata(&cand_path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                continue;
            }
            let Ok(rel) = cand_path.strip_prefix(wt_canon) else {
                continue;
            };
            let rel_slash = rel_path_to_slash(rel);
            if rel_slash.is_empty() {
                continue;
            }
            if let Some(first_comp) = rule.rel_path.split('/').next() {
                matched_top_subdirs.insert(first_comp.to_string());
            }
            if seen_paths.insert(cand_path.clone()) {
                candidates.push(CandidateMatch {
                    abs_path: cand_path,
                    rel_slash,
                    rule,
                });
            }
        }

        if depth < MAX_PROBE_DEPTH {
            let mut sorted_subdirs: Vec<String> = subdirs.into_iter().collect();
            sorted_subdirs.sort();
            for sub in sorted_subdirs {
                if matched_top_subdirs.contains(&sub) || should_skip_anchor_descent(&sub) {
                    continue;
                }
                queue.push_back((dir.join(sub), depth + 1));
            }
        }
    }

    candidates
}

fn build_tracked_lookup(ls_files_z: &[u8]) -> (HashSet<String>, HashSet<String>) {
    let mut tracked_files = HashSet::new();
    let mut tracked_prefixes = HashSet::new();

    for raw in ls_files_z.split(|&b| b == 0) {
        if raw.is_empty() {
            continue;
        }
        let path_str = String::from_utf8_lossy(raw);
        let clean = path_str.trim_end_matches('/');
        if clean.is_empty() {
            continue;
        }
        tracked_files.insert(clean.to_string());
        for (idx, _) in clean.match_indices('/') {
            if idx > 0 {
                tracked_prefixes.insert(clean[..idx].to_string());
            }
        }
    }

    (tracked_files, tracked_prefixes)
}

#[derive(Debug, Clone)]
pub(crate) struct DerivedDataMeta {
    pub abs_path: PathBuf,
    pub dir_name: String,
    pub workspace_path: Option<String>,
    pub workspace_canon: Option<PathBuf>,
    pub last_modified_at: Option<i64>,
}

pub(crate) fn collect_derived_data_entries(dd_root: &Path) -> Vec<DerivedDataMeta> {
    let Ok(entries) = fs::read_dir(dd_root) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let Some(dir_name) = path.file_name().and_then(|s| s.to_str()).map(str::to_string) else {
            continue;
        };
        let plist_path = if path.join("info.plist").is_file() {
            path.join("info.plist")
        } else if path.join("Info.plist").is_file() {
            path.join("Info.plist")
        } else {
            continue;
        };

        let workspace_path = plist::Value::from_file(&plist_path)
            .ok()
            .and_then(|val| {
                val.as_dictionary()
                    .and_then(|dict| dict.get("WorkspacePath"))
                    .and_then(|v| v.as_string())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            });

        let workspace_canon = workspace_path
            .as_deref()
            .map(|ws| canonicalize_best_effort(Path::new(ws)));

        let last_modified_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .and_then(|d| i64::try_from(d.as_secs()).ok());

        let abs_path = fs::canonicalize(&path).unwrap_or(path);
        out.push(DerivedDataMeta {
            abs_path,
            dir_name,
            workspace_path,
            workspace_canon,
            last_modified_at,
        });
    }
    out
}

fn match_derived_data_worktree<'a>(
    dd: &DerivedDataMeta,
    worktrees_desc: &'a [(PathBuf, WorktreeInfo)],
) -> Option<&'a WorktreeInfo> {
    let ws_canon = dd.workspace_canon.as_ref()?;
    for (wt_canon, wt_info) in worktrees_desc {
        if ws_canon.starts_with(wt_canon) {
            return Some(wt_info);
        }
    }
    None
}

async fn check_ignored_candidates(
    git: &GitService,
    wt_canon: &Path,
    candidates: &[CandidateMatch],
) -> HashSet<String> {
    if candidates.is_empty() {
        return HashSet::new();
    }
    let mut stdin_bytes = Vec::new();
    for cand in candidates {
        stdin_bytes.extend_from_slice(cand.rel_slash.as_bytes());
        stdin_bytes.push(0);
    }
    let Ok(output) = git
        .run_git_output_inner(
            Some(wt_canon),
            true,
            &["check-ignore", "-z", "--stdin"],
            Some(&stdin_bytes),
            GIT_IO_TIMEOUT,
        )
        .await
    else {
        return HashSet::new();
    };
    if output.status.code() != Some(0) {
        return HashSet::new();
    }
    let mut ignored = HashSet::new();
    for raw in output.stdout.split(|&b| b == 0) {
        if !raw.is_empty() {
            ignored.insert(String::from_utf8_lossy(raw).into_owned());
        }
    }
    ignored
}

async fn read_last_commit_timestamp(git: &GitService, repo_canon: &Path) -> Option<i64> {
    let raw = git
        .run_git_raw_no_locks(
            Some(repo_canon),
            &["log", "-1", "--format=%ct", "HEAD"],
            GIT_PROBE_TIMEOUT,
        )
        .await
        .ok()?;
    String::from_utf8_lossy(&raw).trim().parse::<i64>().ok()
}

fn repo_has_active_run(
    sessions: &[RunSessionSnapshot],
    repo_canon_str: &str,
    worktrees: &[WorktreeInfo],
) -> bool {
    sessions.iter().any(|s| {
        if !s.is_active {
            return false;
        }
        s.main_repo_path == repo_canon_str
            || s.worktree_path == repo_canon_str
            || worktrees.iter().any(|w| w.path == s.worktree_path)
    })
}

pub(crate) struct RepoScanEnv<'a> {
    pub git: &'a GitService,
    pub run_cache_root: &'a Path,
    pub derived_data_dir: Option<&'a Path>,
    pub preloaded_dd: Option<&'a [DerivedDataMeta]>,
    pub sessions: &'a [RunSessionSnapshot],
    pub locale: AppLocale,
    pub cancel: &'a Arc<AtomicBool>,
}

struct ExternalMeasuredEntry {
    id: String,
    worktree_path: Option<String>,
    worktree_label: Option<String>,
    is_linked_worktree: bool,
    abs_path: PathBuf,
    display_path: String,
    rule_id: &'static str,
    ecosystem: CacheEcosystem,
    rebuild_hint: String,
    stats: DirSizeStats,
}

pub(crate) async fn scan_repo_with_env(
    repo_path_raw: &str,
    env: &RepoScanEnv<'_>,
) -> RepoCacheScanResult {
    let git = env.git;
    let run_cache_root = env.run_cache_root;
    let derived_data_dir = env.derived_data_dir;
    let preloaded_dd = env.preloaded_dd;
    let sessions = env.sessions;
    let locale = env.locale;
    let cancel = env.cancel;
    let started = Instant::now();
    let trimmed_repo = repo_path_raw.trim().to_string();
    let input_path = Path::new(&trimmed_repo);
    let repo_name_fallback = input_path
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed_repo.as_str())
        .to_string();

    if !input_path.is_dir() {
        return RepoCacheScanResult {
            repo_path: trimmed_repo,
            repo_name: repo_name_fallback,
            last_commit_at: None,
            total_disk_bytes: 0,
            git_dir_bytes: 0,
            source_bytes: 0,
            build_reclaimable_bytes: 0,
            external_reclaimable_bytes: 0,
            dependency_reclaimable_bytes: 0,
            total_reclaimable_bytes: 0,
            total_logical_bytes: 0,
            worktree_count: 0,
            has_active_run: false,
            items: Vec::new(),
            prunable_worktrees: Vec::new(),
            scanned_at: now_unix_millis(),
            elapsed_ms: started.elapsed().as_millis() as u64,
            error: Some(
                pick(
                    locale,
                    "仓库目录不存在或不可访问",
                    "Repository directory does not exist or is inaccessible",
                )
                .to_string(),
            ),
        };
    }

    let repo_canon = fs::canonicalize(input_path).unwrap_or_else(|_| input_path.to_path_buf());
    let repo_canon_str = repo_canon.to_string_lossy().into_owned();
    let repo_name = repo_canon
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&repo_name_fallback)
        .to_string();

    let (worktrees_res, last_commit_at) = tokio::join!(
        git.list_worktrees_raw(&repo_canon),
        read_last_commit_timestamp(git, &repo_canon)
    );

    let worktrees_all = match worktrees_res {
        Ok(list) => list,
        Err(err) => {
            return RepoCacheScanResult {
                repo_path: trimmed_repo,
                repo_name,
                last_commit_at,
                total_disk_bytes: 0,
                git_dir_bytes: 0,
                source_bytes: 0,
                build_reclaimable_bytes: 0,
                external_reclaimable_bytes: 0,
                dependency_reclaimable_bytes: 0,
                total_reclaimable_bytes: 0,
                total_logical_bytes: 0,
                worktree_count: 0,
                has_active_run: false,
                items: Vec::new(),
                prunable_worktrees: Vec::new(),
                scanned_at: now_unix_millis(),
                elapsed_ms: started.elapsed().as_millis() as u64,
                error: Some(err),
            };
        }
    };

    let prunable_worktrees: Vec<PrunableWorktreeItem> = worktrees_all
        .iter()
        .filter(|wt| !wt.is_main && !wt.is_bare && !wt.is_locked && (wt.is_prunable || !wt.exists))
        .map(|wt| PrunableWorktreeItem {
            id: format!("prunable-wt::{}::{}", trimmed_repo, wt.raw_path),
            repo_path: trimmed_repo.clone(),
            repo_name: repo_name.clone(),
            worktree_path: wt.raw_path.clone(),
            worktree_label: wt.name.clone(),
            branch: wt.branch.clone(),
            agent: wt.agent.clone(),
            prune_reason: wt.prune_reason.clone(),
        })
        .collect();

    let active_worktrees: Vec<WorktreeInfo> = worktrees_all
        .into_iter()
        .filter(|wt| wt.exists && !wt.is_bare && !wt.is_prunable)
        .collect();
    let worktree_count = active_worktrees.len();
    let has_active_run = repo_has_active_run(sessions, &repo_canon_str, &active_worktrees);

    let main_repo_canon = active_worktrees
        .iter()
        .find(|wt| wt.is_main)
        .map(|wt| PathBuf::from(&wt.path))
        .unwrap_or_else(|| repo_canon.clone());

    let mut items: Vec<CacheEntryItem> = Vec::new();
    let mut source_bytes = 0u64;

    for wt in &active_worktrees {
        if cancel.load(Ordering::Acquire) {
            break;
        }
        let wt_canon = PathBuf::from(&wt.path);
        let wt_canon_for_probe = wt_canon.clone();
        let cancel_for_probe = Arc::clone(cancel);
        let raw_candidates = tokio::task::spawn_blocking(move || {
            probe_worktree_candidates(&wt_canon_for_probe, &cancel_for_probe)
        })
        .await
        .unwrap_or_default();

        // Git tracked guard: any tracked file inside a candidate directory excludes it completely.
        let ls_files_res = git
            .run_git_raw_no_locks(Some(&wt_canon), &["ls-files", "-z"], GIT_IO_TIMEOUT)
            .await;

        let surviving_candidates = match ls_files_res {
            Ok(bytes) => {
                let (tracked_files, tracked_prefixes) = build_tracked_lookup(&bytes);
                raw_candidates
                    .into_iter()
                    .filter(|c| {
                        !tracked_files.contains(&c.rel_slash)
                            && !tracked_prefixes.contains(&c.rel_slash)
                    })
                    .collect::<Vec<_>>()
            }
            Err(_) => Vec::new(),
        };

        let ignored_set = check_ignored_candidates(git, &wt_canon, &surviving_candidates).await;

        let all_cand_paths: HashSet<PathBuf> = surviving_candidates
            .iter()
            .map(|c| c.abs_path.clone())
            .collect();

        let wt_canon_for_size = wt_canon.clone();
        let cancel_for_size = Arc::clone(cancel);
        let cand_paths_for_source = all_cand_paths.clone();
        let sized = tokio::task::spawn_blocking(move || {
            let mut per_cand = Vec::with_capacity(surviving_candidates.len());
            for cand in surviving_candidates {
                if cancel_for_size.load(Ordering::Acquire) {
                    break;
                }
                let skip_subtrees: HashSet<PathBuf> = all_cand_paths
                    .iter()
                    .filter(|p| *p != &cand.abs_path && p.starts_with(&cand.abs_path))
                    .cloned()
                    .collect();
                let stats = measure_dir_stats(&cand.abs_path, &skip_subtrees, Some(&cancel_for_size));
                per_cand.push((cand, stats));
            }

            let mut source_skip = cand_paths_for_source;
            source_skip.insert(wt_canon_for_size.join(".git"));
            let source_stats =
                measure_dir_stats(&wt_canon_for_size, &source_skip, Some(&cancel_for_size));
            (per_cand, source_stats.disk_bytes)
        })
        .await
        .unwrap_or_default();

        source_bytes = source_bytes.saturating_add(sized.1);

        for (cand, stats) in sized.0 {
            let abs_str = cand.abs_path.to_string_lossy().into_owned();
            let unignored_warning =
                cand.rule.is_ambiguous() && !ignored_set.contains(&cand.rel_slash);
            items.push(CacheEntryItem {
                id: format!("{}::{}", cand.rule.rule_id, abs_str),
                repo_path: Some(trimmed_repo.clone()),
                worktree_path: Some(wt.path.clone()),
                worktree_label: Some(wt.name.clone()),
                is_linked_worktree: !wt.is_main,
                abs_path: abs_str,
                display_path: cand.rel_slash,
                rule_id: cand.rule.rule_id.to_string(),
                ecosystem: cand.rule.ecosystem,
                tier: cand.rule.tier,
                logical_bytes: stats.logical_bytes,
                disk_bytes: stats.disk_bytes,
                reclaimable_bytes: stats.reclaimable_bytes,
                shared_hardlink_bytes: stats.shared_hardlink_bytes,
                has_shared_hardlinks: stats.has_shared_hardlinks,
                unignored_warning,
                rebuild_hint: cand.rule.hint(locale),
                file_count: stats.file_count,
            });
        }
    }

    // .git 目录大小（公共 git 目录已涵盖全部 linked worktrees 元数据）
    let git_dir_path = resolve_git_watch_dirs(&repo_canon)
        .common_git_dir
        .unwrap_or_else(|| repo_canon.join(".git"));
    let cancel_for_git = Arc::clone(cancel);
    let git_dir_bytes = tokio::task::spawn_blocking(move || {
        measure_dir_stats(&git_dir_path, &HashSet::new(), Some(&cancel_for_git)).disk_bytes
    })
    .await
    .unwrap_or(0);

    // 外部 L2 归属：Xcode DerivedData 与 MonoGit Runner 共享缓存
    let mut worktrees_desc: Vec<(PathBuf, WorktreeInfo)> = active_worktrees
        .iter()
        .map(|wt| (canonicalize_best_effort(Path::new(&wt.path)), wt.clone()))
        .collect();
    worktrees_desc.sort_by(|a, b| {
        b.0.components()
            .count()
            .cmp(&a.0.components().count())
            .then_with(|| b.0.cmp(&a.0))
    });

    let owned_dd;
    let dd_entries: &[DerivedDataMeta] = if let Some(pre) = preloaded_dd {
        pre
    } else if let Some(dd_dir) = derived_data_dir {
        let dd_dir_owned = dd_dir.to_path_buf();
        owned_dd = tokio::task::spawn_blocking(move || collect_derived_data_entries(&dd_dir_owned))
            .await
            .unwrap_or_default();
        &owned_dd
    } else {
        &[]
    };

    let matched_dd: Vec<(DerivedDataMeta, WorktreeInfo)> = dd_entries
        .iter()
        .filter_map(|dd| {
            match_derived_data_worktree(dd, &worktrees_desc)
                .map(|wt| (dd.clone(), wt.clone()))
        })
        .collect();

    let run_cache_owned = run_cache_root.to_path_buf();
    let main_repo_owned = main_repo_canon.clone();
    let wt_for_runner = active_worktrees.clone();
    let cancel_for_ext = Arc::clone(cancel);
    let ext_measured = tokio::task::spawn_blocking(move || {
        let mut out: Vec<ExternalMeasuredEntry> = Vec::new();
        let empty_skip = HashSet::new();

        for (dd, wt) in matched_dd {
            if cancel_for_ext.load(Ordering::Acquire) {
                break;
            }
            let stats = measure_dir_stats(&dd.abs_path, &empty_skip, Some(&cancel_for_ext));
            let abs_str = dd.abs_path.to_string_lossy().into_owned();
            out.push(ExternalMeasuredEntry {
                id: format!("xcode-derived-data::{abs_str}"),
                worktree_path: Some(wt.path.clone()),
                worktree_label: Some(wt.name.clone()),
                is_linked_worktree: !wt.is_main,
                abs_path: dd.abs_path,
                display_path: format!("DerivedData/{}", dd.dir_name),
                rule_id: "xcode-derived-data",
                ecosystem: CacheEcosystem::Xcode,
                rebuild_hint: pick(
                    locale,
                    "下次 Xcode 构建或索引时自动重新生成 DerivedData",
                    "Xcode will re-index and rebuild DerivedData on next build",
                )
                .to_string(),
                stats,
            });
        }

        for wt in &wt_for_runner {
            if cancel_for_ext.load(Ordering::Acquire) {
                break;
            }
            let wt_path = Path::new(&wt.path);
            let key = cache_key_for_path(wt_path);
            let dd_path = run_cache_owned.join("derived-data").join(&key);
            if let Ok(meta) = fs::symlink_metadata(&dd_path) {
                if !meta.file_type().is_symlink() && meta.is_dir() {
                    let canon = fs::canonicalize(&dd_path).unwrap_or(dd_path);
                    let stats = measure_dir_stats(&canon, &empty_skip, Some(&cancel_for_ext));
                    let abs_str = canon.to_string_lossy().into_owned();
                    out.push(ExternalMeasuredEntry {
                        id: format!("monogit-runner-derived-data::{abs_str}"),
                        worktree_path: Some(wt.path.clone()),
                        worktree_label: Some(wt.name.clone()),
                        is_linked_worktree: !wt.is_main,
                        abs_path: canon,
                        display_path: format!("run-cache/derived-data/{key}"),
                        rule_id: "monogit-runner-derived-data",
                        ecosystem: CacheEcosystem::MonogitRunner,
                        rebuild_hint: pick(
                            locale,
                            "下次通过 MonoGit 运行器构建 Xcode 时重新生成",
                            "Rebuilt on next Xcode build via MonoGit Runner",
                        )
                        .to_string(),
                        stats,
                    });
                }
            }
        }

        let main_key = cache_key_for_path(&main_repo_owned);
        let spm_path = run_cache_owned.join("spm").join(&main_key);
        if let Ok(meta) = fs::symlink_metadata(&spm_path) {
            if !meta.file_type().is_symlink() && meta.is_dir() {
                let canon = fs::canonicalize(&spm_path).unwrap_or(spm_path);
                let stats = measure_dir_stats(&canon, &empty_skip, Some(&cancel_for_ext));
                let abs_str = canon.to_string_lossy().into_owned();
                out.push(ExternalMeasuredEntry {
                    id: format!("monogit-runner-spm::{abs_str}"),
                    worktree_path: None,
                    worktree_label: None,
                    is_linked_worktree: false,
                    abs_path: canon,
                    display_path: format!("run-cache/spm/{main_key}"),
                    rule_id: "monogit-runner-spm",
                    ecosystem: CacheEcosystem::MonogitRunner,
                    rebuild_hint: pick(
                        locale,
                        "下次通过 MonoGit 运行器解析 SwiftPM 包时重新拉取",
                        "Re-fetched on next SwiftPM resolution via MonoGit Runner",
                    )
                    .to_string(),
                    stats,
                });
            }
        }

        let cargo_path = run_cache_owned.join("cargo").join(&main_key);
        if let Ok(meta) = fs::symlink_metadata(&cargo_path) {
            if !meta.file_type().is_symlink() && meta.is_dir() {
                let canon = fs::canonicalize(&cargo_path).unwrap_or(cargo_path);
                let stats = measure_dir_stats(&canon, &empty_skip, Some(&cancel_for_ext));
                let abs_str = canon.to_string_lossy().into_owned();
                out.push(ExternalMeasuredEntry {
                    id: format!("monogit-runner-cargo::{abs_str}"),
                    worktree_path: None,
                    worktree_label: None,
                    is_linked_worktree: false,
                    abs_path: canon,
                    display_path: format!("run-cache/cargo/{main_key}"),
                    rule_id: "monogit-runner-cargo",
                    ecosystem: CacheEcosystem::MonogitRunner,
                    rebuild_hint: pick(
                        locale,
                        "下次通过 MonoGit 运行器启动 Tauri 时重新编译 Rust 依赖",
                        "Rebuilt on next Tauri run via MonoGit Runner",
                    )
                    .to_string(),
                    stats,
                });
            }
        }

        out
    })
    .await
    .unwrap_or_default();

    for entry in ext_measured {
        items.push(CacheEntryItem {
            id: entry.id,
            repo_path: Some(trimmed_repo.clone()),
            worktree_path: entry.worktree_path,
            worktree_label: entry.worktree_label,
            is_linked_worktree: entry.is_linked_worktree,
            abs_path: entry.abs_path.to_string_lossy().into_owned(),
            display_path: entry.display_path,
            rule_id: entry.rule_id.to_string(),
            ecosystem: entry.ecosystem,
            tier: CacheTier::ExternalAttributed,
            logical_bytes: entry.stats.logical_bytes,
            disk_bytes: entry.stats.disk_bytes,
            reclaimable_bytes: entry.stats.reclaimable_bytes,
            shared_hardlink_bytes: entry.stats.shared_hardlink_bytes,
            has_shared_hardlinks: entry.stats.has_shared_hardlinks,
            unignored_warning: false,
            rebuild_hint: entry.rebuild_hint,
            file_count: entry.stats.file_count,
        });
    }

    items.sort_by(|a, b| {
        b.reclaimable_bytes
            .cmp(&a.reclaimable_bytes)
            .then_with(|| a.abs_path.cmp(&b.abs_path))
    });

    let mut build_reclaimable_bytes = 0u64;
    let mut external_reclaimable_bytes = 0u64;
    let mut dependency_reclaimable_bytes = 0u64;
    let mut total_logical_bytes = 0u64;
    let mut items_disk_bytes = 0u64;

    for item in &items {
        total_logical_bytes = total_logical_bytes.saturating_add(item.logical_bytes);
        items_disk_bytes = items_disk_bytes.saturating_add(item.disk_bytes);
        match item.tier {
            CacheTier::BuildArtifact => {
                build_reclaimable_bytes =
                    build_reclaimable_bytes.saturating_add(item.reclaimable_bytes);
            }
            CacheTier::ExternalAttributed => {
                external_reclaimable_bytes =
                    external_reclaimable_bytes.saturating_add(item.reclaimable_bytes);
            }
            CacheTier::Dependency => {
                dependency_reclaimable_bytes =
                    dependency_reclaimable_bytes.saturating_add(item.reclaimable_bytes);
            }
        }
    }

    let total_reclaimable_bytes = build_reclaimable_bytes
        .saturating_add(external_reclaimable_bytes)
        .saturating_add(dependency_reclaimable_bytes);
    let total_disk_bytes = source_bytes
        .saturating_add(git_dir_bytes)
        .saturating_add(items_disk_bytes);

    RepoCacheScanResult {
        repo_path: trimmed_repo,
        repo_name,
        last_commit_at,
        total_disk_bytes,
        git_dir_bytes,
        source_bytes,
        build_reclaimable_bytes,
        external_reclaimable_bytes,
        dependency_reclaimable_bytes,
        total_reclaimable_bytes,
        total_logical_bytes,
        worktree_count,
        has_active_run,
        items,
        prunable_worktrees,
        scanned_at: now_unix_millis(),
        elapsed_ms: started.elapsed().as_millis() as u64,
        error: None,
    }
}

pub async fn scan_repo(
    git: &GitService,
    manager: &CacheScanManager,
    run_cache_root: &Path,
    sessions: &[RunSessionSnapshot],
    repo_path: &str,
    force_refresh: bool,
    locale: AppLocale,
) -> RepoCacheScanResult {
    if !force_refresh {
        if let Some(cached) = manager.get_cached_repo(repo_path, locale, sessions) {
            return cached;
        }
    }
    let cancel = manager.begin_scan();
    let dd_dir = default_xcode_derived_data_dir();
    let res = scan_repo_with_env(
        repo_path,
        &RepoScanEnv {
            git,
            run_cache_root,
            derived_data_dir: dd_dir.as_deref(),
            preloaded_dd: None,
            sessions,
            locale,
            cancel: &cancel,
        },
    )
    .await;
    if !cancel.load(Ordering::Acquire) {
        manager.store_cached_repo(locale, &res);
    }
    res
}

pub(crate) struct OverviewScanEnv<'a> {
    pub git: &'a GitService,
    pub manager: &'a CacheScanManager,
    pub run_cache_root: &'a Path,
    pub derived_data_dir: Option<&'a Path>,
    pub sessions: &'a [RunSessionSnapshot],
    pub force_refresh: bool,
    pub locale: AppLocale,
}

pub(crate) async fn scan_overview_with_env(
    repo_paths: &[String],
    env: &OverviewScanEnv<'_>,
) -> OverviewCacheScanResult {
    let git = env.git;
    let manager = env.manager;
    let run_cache_root = env.run_cache_root;
    let derived_data_dir = env.derived_data_dir;
    let sessions = env.sessions;
    let force_refresh = env.force_refresh;
    let locale = env.locale;
    let started = Instant::now();
    let cancel = manager.begin_scan();

    let dd_entries = match derived_data_dir {
        Some(dir) => {
            let owned = dir.to_path_buf();
            Arc::new(
                tokio::task::spawn_blocking(move || collect_derived_data_entries(&owned))
                    .await
                    .unwrap_or_default(),
            )
        }
        None => Arc::new(Vec::new()),
    };

    let semaphore = Arc::new(Semaphore::new(OVERVIEW_SCAN_CONCURRENCY));
    let mut handles = Vec::with_capacity(repo_paths.len());

    // 保留顺序并去重标准化路径
    let mut seen = HashSet::new();
    let mut unique_paths = Vec::with_capacity(repo_paths.len());
    for raw in repo_paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let key = canonicalize_best_effort(Path::new(trimmed))
            .to_string_lossy()
            .into_owned();
        if seen.insert(key) {
            unique_paths.push(trimmed.to_string());
        }
    }

    for repo_path in unique_paths {
        if cancel.load(Ordering::Acquire) {
            break;
        }
        let sem = Arc::clone(&semaphore);
        let cancel_clone = Arc::clone(&cancel);
        let dd_clone = Arc::clone(&dd_entries);
        let run_cache_owned = run_cache_root.to_path_buf();
        let sessions_owned = sessions.to_vec();
        let cached_opt = if !force_refresh {
            manager.get_cached_repo(&repo_path, locale, sessions)
        } else {
            None
        };
        let git_svc = GitService::with_locale(git.locale.clone());

        handles.push(tokio::spawn(async move {
            if let Some(cached) = cached_opt {
                return Some(cached);
            }
            let Ok(_permit) = sem.acquire_owned().await else {
                return None;
            };
            if cancel_clone.load(Ordering::Acquire) {
                return None;
            }
            let res = scan_repo_with_env(
                &repo_path,
                &RepoScanEnv {
                    git: &git_svc,
                    run_cache_root: &run_cache_owned,
                    derived_data_dir: None,
                    preloaded_dd: Some(dd_clone.as_slice()),
                    sessions: &sessions_owned,
                    locale,
                    cancel: &cancel_clone,
                },
            )
            .await;
            Some(res)
        }));
    }

    let mut repos = Vec::new();
    for handle in handles {
        if let Ok(Some(res)) = handle.await {
            if !cancel.load(Ordering::Acquire) {
                manager.store_cached_repo(locale, &res);
            }
            repos.push(res);
        }
    }

    let cancelled = cancel.load(Ordering::Acquire);

    // 收集所有已被扫描仓库归属的 DerivedData / Runner 绝对路径以及全部工作树路径前缀，避免将已知仓缓存误判为孤立缓存
    let mut attributed_dd_paths: HashSet<String> = HashSet::new();
    let mut attributed_runner_paths: HashSet<String> = HashSet::new();
    let mut all_repo_prefixes: Vec<PathBuf> = Vec::new();
    let mut prunable_worktrees: Vec<PrunableWorktreeItem> = Vec::new();
    let mut seen_prunable: HashSet<(String, String)> = HashSet::new();
    let mut protected_runner_keys: HashSet<String> = HashSet::new();

    for session in sessions.iter().filter(|s| s.is_active) {
        protected_runner_keys.insert(cache_key_for_path(Path::new(&session.worktree_path)));
        protected_runner_keys.insert(cache_key_for_path(Path::new(&session.main_repo_path)));
    }

    for repo in &repos {
        all_repo_prefixes.push(canonicalize_best_effort(Path::new(&repo.repo_path)));
        if repo.error.is_some() && Path::new(&repo.repo_path).is_dir() {
            protected_runner_keys.insert(cache_key_for_path(Path::new(&repo.repo_path)));
        }
        for item in &repo.items {
            if item.rule_id == "xcode-derived-data" {
                attributed_dd_paths.insert(item.abs_path.clone());
            } else if item.rule_id.starts_with("monogit-runner-") {
                attributed_runner_paths.insert(item.abs_path.clone());
            }
            if let Some(ref wt) = item.worktree_path {
                all_repo_prefixes.push(canonicalize_best_effort(Path::new(wt)));
            }
        }
        for wt in &repo.prunable_worktrees {
            let repo_key = canonicalize_best_effort(Path::new(&wt.repo_path))
                .to_string_lossy()
                .into_owned();
            if seen_prunable.insert((repo_key, wt.worktree_path.clone())) {
                prunable_worktrees.push(wt.clone());
            }
        }
    }

    prunable_worktrees.sort_by(|a, b| {
        a.repo_name
            .to_lowercase()
            .cmp(&b.repo_name.to_lowercase())
            .then_with(|| {
                a.worktree_label
                    .to_lowercase()
                    .cmp(&b.worktree_label.to_lowercase())
            })
            .then_with(|| a.worktree_path.cmp(&b.worktree_path))
    });

    let dd_for_orphan = Arc::clone(&dd_entries);
    let cancel_for_orphan = Arc::clone(&cancel);
    let run_cache_for_orphan = run_cache_root.to_path_buf();
    let cancel_for_runner = Arc::clone(&cancel);
    let (orphan_derived_data, orphan_runner_caches) = if cancelled {
        (Vec::new(), Vec::new())
    } else {
        let dd_fut = tokio::task::spawn_blocking(move || {
            let mut orphans = Vec::new();
            let empty_skip = HashSet::new();
            for entry in dd_for_orphan.iter() {
                if cancel_for_orphan.load(Ordering::Acquire) {
                    break;
                }
                let abs_str = entry.abs_path.to_string_lossy().into_owned();
                if attributed_dd_paths.contains(&abs_str) {
                    continue;
                }
                let matched_any_repo = entry.workspace_canon.as_ref().is_some_and(|ws| {
                    all_repo_prefixes.iter().any(|pref| ws.starts_with(pref))
                });
                if matched_any_repo {
                    continue;
                }
                // 仅当 WorkspacePath 对应的工程目录/工作区已从磁盘消失时才判为孤立 DerivedData
                let workspace_missing = entry
                    .workspace_path
                    .as_deref()
                    .is_some_and(|ws| !Path::new(ws).exists());
                if !workspace_missing {
                    continue;
                }
                let stats = measure_dir_stats(&entry.abs_path, &empty_skip, Some(&cancel_for_orphan));
                orphans.push(OrphanDerivedDataItem {
                    id: format!("orphan-derived-data::{abs_str}"),
                    abs_path: abs_str,
                    dir_name: entry.dir_name.clone(),
                    workspace_path: entry.workspace_path.clone(),
                    disk_bytes: stats.disk_bytes,
                    reclaimable_bytes: stats.reclaimable_bytes,
                    file_count: stats.file_count,
                    last_modified_at: entry.last_modified_at,
                });
            }
            orphans.sort_by(|a, b| {
                b.reclaimable_bytes
                    .cmp(&a.reclaimable_bytes)
                    .then_with(|| a.dir_name.cmp(&b.dir_name))
            });
            orphans
        });

        let runner_fut = tokio::task::spawn_blocking(move || {
            let mut orphans = Vec::new();
            let empty_skip = HashSet::new();
            for category in ["derived-data", "spm", "cargo"] {
                if cancel_for_runner.load(Ordering::Acquire) {
                    break;
                }
                let bucket_dir = run_cache_for_orphan.join(category);
                let Ok(entries) = fs::read_dir(&bucket_dir) else {
                    continue;
                };
                for entry in entries.flatten() {
                    if cancel_for_runner.load(Ordering::Acquire) {
                        break;
                    }
                    let path = entry.path();
                    let Ok(meta) = fs::symlink_metadata(&path) else {
                        continue;
                    };
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        continue;
                    }
                    let Some(dir_name) = path.file_name().and_then(|s| s.to_str()).map(str::to_string) else {
                        continue;
                    };
                    if dir_name.is_empty() || dir_name.starts_with(".monogit-clean-") {
                        continue;
                    }
                    if protected_runner_keys.contains(&dir_name) {
                        continue;
                    }
                    let canon = fs::canonicalize(&path).unwrap_or(path);
                    let abs_str = canon.to_string_lossy().into_owned();
                    if attributed_runner_paths.contains(&abs_str) {
                        continue;
                    }
                    let last_modified_at = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .and_then(|d| i64::try_from(d.as_secs()).ok());
                    let stats = measure_dir_stats(&canon, &empty_skip, Some(&cancel_for_runner));
                    orphans.push(OrphanRunnerCacheItem {
                        id: format!("orphan-runner-cache::{abs_str}"),
                        abs_path: abs_str,
                        dir_name,
                        category: category.to_string(),
                        disk_bytes: stats.disk_bytes,
                        reclaimable_bytes: stats.reclaimable_bytes,
                        file_count: stats.file_count,
                        last_modified_at,
                    });
                }
            }
            orphans.sort_by(|a, b| {
                b.reclaimable_bytes
                    .cmp(&a.reclaimable_bytes)
                    .then_with(|| a.dir_name.cmp(&b.dir_name))
            });
            orphans
        });

        let (dd_res, runner_res) = tokio::join!(dd_fut, runner_fut);
        (dd_res.unwrap_or_default(), runner_res.unwrap_or_default())
    };

    repos.sort_by(|a, b| {
        b.total_reclaimable_bytes
            .cmp(&a.total_reclaimable_bytes)
            .then_with(|| a.repo_name.to_lowercase().cmp(&b.repo_name.to_lowercase()))
    });

    let mut total_build_reclaimable_bytes = 0u64;
    let mut total_external_reclaimable_bytes = 0u64;
    let mut total_dependency_reclaimable_bytes = 0u64;
    let mut total_git_dir_bytes = 0u64;

    for repo in &repos {
        total_build_reclaimable_bytes =
            total_build_reclaimable_bytes.saturating_add(repo.build_reclaimable_bytes);
        total_external_reclaimable_bytes =
            total_external_reclaimable_bytes.saturating_add(repo.external_reclaimable_bytes);
        total_dependency_reclaimable_bytes =
            total_dependency_reclaimable_bytes.saturating_add(repo.dependency_reclaimable_bytes);
        total_git_dir_bytes = total_git_dir_bytes.saturating_add(repo.git_dir_bytes);
    }
    let total_orphan_bytes: u64 = orphan_derived_data
        .iter()
        .map(|o| o.reclaimable_bytes)
        .chain(orphan_runner_caches.iter().map(|o| o.reclaimable_bytes))
        .fold(0u64, u64::saturating_add);

    OverviewCacheScanResult {
        repos,
        orphan_derived_data,
        orphan_runner_caches,
        prunable_worktrees,
        total_build_reclaimable_bytes,
        total_external_reclaimable_bytes,
        total_dependency_reclaimable_bytes,
        total_orphan_bytes,
        total_git_dir_bytes,
        scanned_at: now_unix_millis(),
        elapsed_ms: started.elapsed().as_millis() as u64,
        cancelled,
    }
}

pub async fn scan_overview(
    git: &GitService,
    manager: &CacheScanManager,
    run_cache_root: &Path,
    sessions: &[RunSessionSnapshot],
    repo_paths: &[String],
    force_refresh: bool,
    locale: AppLocale,
) -> OverviewCacheScanResult {
    let dd_dir = default_xcode_derived_data_dir();
    scan_overview_with_env(
        repo_paths,
        &OverviewScanEnv {
            git,
            manager,
            run_cache_root,
            derived_data_dir: dd_dir.as_deref(),
            sessions,
            force_refresh,
            locale,
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::i18n::LocaleState;
    use std::process::Command as StdCommand;

    fn init_repo_dir(dir: &Path) {
        assert!(StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(dir)
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.name", "MonoGit Cache Test"])
            .current_dir(dir)
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.email", "cache@monogit.local"])
            .current_dir(dir)
            .status()
            .unwrap()
            .success());
    }

    #[tokio::test]
    async fn anchor_rules_exclude_unanchored_dirs_and_find_nested_modules() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("polyglot");
        fs::create_dir_all(&repo).unwrap();
        init_repo_dir(&repo);

        // 无锚点目录：虽然叫 target/build，但不应匹配
        fs::create_dir_all(repo.join("random/target")).unwrap();
        fs::write(repo.join("random/target/a.bin"), vec![1u8; 4096]).unwrap();

        // Rust/Tauri 嵌套 src-tauri/Cargo.toml -> src-tauri/target
        fs::create_dir_all(repo.join("src-tauri/target/debug")).unwrap();
        fs::write(repo.join("src-tauri/target/debug/app"), vec![2u8; 8192]).unwrap();
        fs::write(repo.join("src-tauri/Cargo.toml"), "[package]\nname=\"demo\"\n").unwrap();

        // Android 子模块 android/build.gradle.kts -> android/.gradle, android/build
        fs::create_dir_all(repo.join("android/.gradle")).unwrap();
        fs::create_dir_all(repo.join("android/build")).unwrap();
        fs::write(repo.join("android/build.gradle.kts"), "").unwrap();
        fs::write(repo.join("android/.gradle/state.bin"), vec![3u8; 4096]).unwrap();
        fs::write(repo.join("android/build/out.apk"), vec![4u8; 4096]).unwrap();

        // Harmony 子模块 harmony/hvigorfile.ts -> harmony/.hvigor/cache, harmony/oh_modules
        fs::create_dir_all(repo.join("harmony/.hvigor/cache")).unwrap();
        fs::create_dir_all(repo.join("harmony/oh_modules")).unwrap();
        fs::write(repo.join("harmony/hvigorfile.ts"), "").unwrap();
        fs::write(repo.join("harmony/.hvigor/cache/c.bin"), vec![5u8; 4096]).unwrap();
        fs::write(repo.join("harmony/oh_modules/lib.ets"), vec![6u8; 4096]).unwrap();

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let cancel = Arc::new(AtomicBool::new(false));
        let res = scan_repo_with_env(
            repo.to_str().unwrap(),
            &RepoScanEnv {
                git: &git,
                run_cache_root: &tmp.path().join("run-cache"),
                derived_data_dir: None,
                preloaded_dd: None,
                sessions: &[],
                locale: AppLocale::En,
                cancel: &cancel,
            },
        )
        .await;

        assert!(res.error.is_none());
        assert_eq!(res.last_commit_at, None); // 空仓库无提交时优雅返回 None
        let display_paths: HashSet<&str> =
            res.items.iter().map(|i| i.display_path.as_str()).collect();
        assert!(!display_paths.contains("random/target"));
        assert!(display_paths.contains("src-tauri/target"));
        assert!(display_paths.contains("android/.gradle"));
        assert!(display_paths.contains("android/build"));
        assert!(display_paths.contains("harmony/.hvigor/cache"));
        assert!(display_paths.contains("harmony/oh_modules"));
    }

    #[tokio::test]
    async fn git_tracked_guard_excludes_tracked_dist_and_flags_unignored_ambiguous_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("web-rust");
        fs::create_dir_all(&repo).unwrap();
        init_repo_dir(&repo);

        fs::write(repo.join(".gitignore"), "target/\n").unwrap();
        fs::write(repo.join("Cargo.toml"), "[package]\nname=\"x\"\n").unwrap();
        fs::write(repo.join("package.json"), "{}").unwrap();

        // dist 被强制 git add 并提交 -> 必须被彻底排除！
        fs::create_dir_all(repo.join("dist")).unwrap();
        fs::write(repo.join("dist/app.js"), "console.log(1);\n").unwrap();
        // target 被 .gitignore 忽略 -> 匹配且 unignored_warning == false
        fs::create_dir_all(repo.join("target")).unwrap();
        fs::write(repo.join("target/bin.dat"), vec![7u8; 4096]).unwrap();
        // build 未在 .gitignore 且未被跟踪 -> 匹配且 unignored_warning == true
        fs::create_dir_all(repo.join("build")).unwrap();
        fs::write(repo.join("build/out.js"), vec![8u8; 4096]).unwrap();

        assert!(StdCommand::new("git")
            .args(["add", "-f", ".gitignore", "Cargo.toml", "package.json", "dist/app.js"])
            .current_dir(&repo)
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "init"])
            .current_dir(&repo)
            .status()
            .unwrap()
            .success());

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let cancel = Arc::new(AtomicBool::new(false));
        let res = scan_repo_with_env(
            repo.to_str().unwrap(),
            &RepoScanEnv {
                git: &git,
                run_cache_root: &tmp.path().join("run-cache"),
                derived_data_dir: None,
                preloaded_dd: None,
                sessions: &[],
                locale: AppLocale::En,
                cancel: &cancel,
            },
        )
        .await;

        assert!(res.last_commit_at.is_some());
        assert!(!res.items.iter().any(|i| i.display_path == "dist"));
        let target = res
            .items
            .iter()
            .find(|i| i.display_path == "target")
            .expect("target matched");
        assert!(!target.unignored_warning);

        let build = res
            .items
            .iter()
            .find(|i| i.display_path == "build")
            .expect("build matched");
        assert!(build.unignored_warning);
    }

    #[cfg(unix)]
    #[test]
    fn hardlink_accounting_separates_external_shared_links_from_reclaimable_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        let store_dir = tmp.path().join("pnpm-store");
        let nm_dir = tmp.path().join("node_modules");
        fs::create_dir_all(&store_dir).unwrap();
        fs::create_dir_all(&nm_dir).unwrap();

        // 外部共享硬链接文件（nlink == 2, local == 1）-> 不可回收
        let shared_src = store_dir.join("shared.bin");
        fs::write(&shared_src, vec![1u8; 32 * 1024]).unwrap();
        fs::hard_link(&shared_src, nm_dir.join("shared.bin")).unwrap();

        // 内部独立文件（nlink == 1, local == 1）-> 可回收
        fs::write(nm_dir.join("local.bin"), vec![2u8; 16 * 1024]).unwrap();

        // 内部自链接双份（nlink == 2, local == 2）-> 仅计一次磁盘占用且全额可回收
        let intra = nm_dir.join("intra_a.bin");
        fs::write(&intra, vec![3u8; 16 * 1024]).unwrap();
        fs::hard_link(&intra, nm_dir.join("intra_b.bin")).unwrap();

        let stats = measure_dir_stats(&nm_dir, &HashSet::new(), None);
        assert_eq!(stats.file_count, 4);
        assert!(stats.has_shared_hardlinks);
        assert!(stats.shared_hardlink_bytes > 0);
        assert!(stats.reclaimable_bytes > 0);
        assert_eq!(
            stats.disk_bytes,
            stats.reclaimable_bytes + stats.shared_hardlink_bytes
        );
        // 逻辑体积大于内部去重后的物理块体积
        assert!(stats.logical_bytes >= 80 * 1024);
    }

    #[tokio::test]
    async fn node_modules_and_dot_cache_do_not_double_count() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("node-app");
        fs::create_dir_all(&repo).unwrap();
        init_repo_dir(&repo);

        fs::write(repo.join("package.json"), "{}").unwrap();
        fs::create_dir_all(repo.join("node_modules/.cache/vite")).unwrap();
        fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
        fs::write(
            repo.join("node_modules/.cache/vite/dep.js"),
            vec![1u8; 32 * 1024],
        )
        .unwrap();
        fs::write(repo.join("node_modules/pkg/index.js"), vec![2u8; 16 * 1024]).unwrap();

        let whole_nm = measure_dir_stats(&repo.join("node_modules"), &HashSet::new(), None);

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let cancel = Arc::new(AtomicBool::new(false));
        let res = scan_repo_with_env(
            repo.to_str().unwrap(),
            &RepoScanEnv {
                git: &git,
                run_cache_root: &tmp.path().join("run-cache"),
                derived_data_dir: None,
                preloaded_dd: None,
                sessions: &[],
                locale: AppLocale::En,
                cancel: &cancel,
            },
        )
        .await;

        let cache_item = res
            .items
            .iter()
            .find(|i| i.display_path == "node_modules/.cache")
            .unwrap();
        let nm_item = res
            .items
            .iter()
            .find(|i| i.display_path == "node_modules")
            .unwrap();

        assert_eq!(cache_item.tier, CacheTier::BuildArtifact);
        assert_eq!(nm_item.tier, CacheTier::Dependency);
        assert_eq!(
            res.build_reclaimable_bytes + res.dependency_reclaimable_bytes,
            whole_nm.reclaimable_bytes
        );
        assert_eq!(
            cache_item.disk_bytes + nm_item.disk_bytes,
            whole_nm.disk_bytes
        );
    }

    #[tokio::test]
    async fn derived_data_info_plist_attributes_repo_and_detects_orphans() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("ios-app");
        let existing_other = tmp.path().join("other-existing-app");
        let dd_root = tmp.path().join("DerivedData");
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&existing_other).unwrap();
        fs::create_dir_all(&dd_root).unwrap();
        init_repo_dir(&repo);

        // 1. 属于当前仓库的 DerivedData
        let dd_matched = dd_root.join("IosApp-111");
        fs::create_dir_all(&dd_matched).unwrap();
        fs::write(dd_matched.join("build.o"), vec![1u8; 16 * 1024]).unwrap();
        let mut dict1 = plist::Dictionary::new();
        dict1.insert(
            "WorkspacePath".into(),
            plist::Value::String(repo.join("IosApp.xcodeproj").to_string_lossy().into_owned()),
        );
        plist::Value::Dictionary(dict1)
            .to_file_xml(dd_matched.join("info.plist"))
            .unwrap();

        // 2. 孤立的 DerivedData（WorkspacePath 已不存在于磁盘）
        let dd_orphan = dd_root.join("DeletedApp-222");
        fs::create_dir_all(&dd_orphan).unwrap();
        fs::write(dd_orphan.join("old.o"), vec![2u8; 12 * 1024]).unwrap();
        let mut dict2 = plist::Dictionary::new();
        dict2.insert(
            "WorkspacePath".into(),
            plist::Value::String(
                tmp.path()
                    .join("gone-repo/GoneApp.xcworkspace")
                    .to_string_lossy()
                    .into_owned(),
            ),
        );
        plist::Value::Dictionary(dict2)
            .to_file_xml(dd_orphan.join("info.plist"))
            .unwrap();

        // 3. 属于磁盘上存在但未收录于 MonoGit 的项目 -> 不应判为孤立！
        let dd_other = dd_root.join("OtherApp-333");
        fs::create_dir_all(&dd_other).unwrap();
        fs::write(dd_other.join("keep.o"), vec![3u8; 8 * 1024]).unwrap();
        let other_proj = existing_other.join("Other.xcodeproj");
        fs::create_dir_all(&other_proj).unwrap();
        let mut dict3 = plist::Dictionary::new();
        dict3.insert(
            "WorkspacePath".into(),
            plist::Value::String(other_proj.to_string_lossy().into_owned()),
        );
        plist::Value::Dictionary(dict3)
            .to_file_xml(dd_other.join("info.plist"))
            .unwrap();

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let mgr = CacheScanManager::new();
        let overview = scan_overview_with_env(
            &[repo.to_string_lossy().into_owned()],
            &OverviewScanEnv {
                git: &git,
                manager: &mgr,
                run_cache_root: &tmp.path().join("run-cache"),
                derived_data_dir: Some(&dd_root),
                sessions: &[],
                force_refresh: true,
                locale: AppLocale::En,
            },
        )
        .await;

        assert_eq!(overview.repos.len(), 1);
        assert!(overview.repos[0]
            .items
            .iter()
            .any(|i| i.rule_id == "xcode-derived-data" && i.tier == CacheTier::ExternalAttributed));
        assert!(overview.repos[0].external_reclaimable_bytes > 0);

        assert_eq!(overview.orphan_derived_data.len(), 1);
        assert_eq!(overview.orphan_derived_data[0].dir_name, "DeletedApp-222");
        assert!(overview.total_orphan_bytes > 0);
    }

    #[tokio::test]
    async fn linked_worktree_and_runner_cache_attribution_and_cache_hit_work() {
        let tmp = tempfile::tempdir().unwrap();
        let main_repo = tmp.path().join("main-repo");
        let linked_wt = tmp.path().join(".codex/worktrees/ab12/main-repo");
        let run_cache = tmp.path().join("run-cache");
        fs::create_dir_all(&main_repo).unwrap();
        init_repo_dir(&main_repo);

        fs::write(main_repo.join("Cargo.toml"), "[package]\nname=\"demo\"\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "Cargo.toml"])
            .current_dir(&main_repo)
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "init"])
            .current_dir(&main_repo)
            .status()
            .unwrap()
            .success());

        assert!(StdCommand::new("git")
            .args(["worktree", "add", "-b", "feat/wt", linked_wt.to_str().unwrap()])
            .current_dir(&main_repo)
            .status()
            .unwrap()
            .success());

        fs::create_dir_all(linked_wt.join("target")).unwrap();
        fs::write(linked_wt.join("target/wt.bin"), vec![1u8; 8192]).unwrap();

        let runner_dd = run_cache
            .join("derived-data")
            .join(cache_key_for_path(&linked_wt));
        let runner_spm = run_cache.join("spm").join(cache_key_for_path(&main_repo));
        fs::create_dir_all(&runner_dd).unwrap();
        fs::create_dir_all(&runner_spm).unwrap();
        fs::write(runner_dd.join("app.o"), vec![2u8; 4096]).unwrap();
        fs::write(runner_spm.join("pkg.o"), vec![3u8; 4096]).unwrap();

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let mgr = CacheScanManager::new();
        let res = scan_repo(
            &git,
            &mgr,
            &run_cache,
            &[],
            main_repo.to_str().unwrap(),
            true,
            AppLocale::En,
        )
        .await;

        assert_eq!(res.worktree_count, 2);
        assert!(res
            .items
            .iter()
            .any(|i| i.is_linked_worktree && i.worktree_label.as_deref() == Some("ab12")));
        assert!(res
            .items
            .iter()
            .any(|i| i.rule_id == "monogit-runner-derived-data" && i.is_linked_worktree));
        assert!(res
            .items
            .iter()
            .any(|i| i.rule_id == "monogit-runner-spm" && !i.is_linked_worktree));

        let cached = scan_repo(
            &git,
            &mgr,
            &run_cache,
            &[],
            main_repo.to_str().unwrap(),
            false,
            AppLocale::En,
        )
        .await;
        assert_eq!(cached.items.len(), res.items.len());
        assert_eq!(cached.elapsed_ms, 0);
    }

    #[tokio::test]
    async fn detects_prunable_worktrees_and_excludes_locked_or_existing_ones() {
        let tmp = tempfile::tempdir().unwrap();
        let main_repo = tmp.path().join("main-repo");
        let gone_wt = tmp.path().join("wt-gone");
        let locked_gone_wt = tmp.path().join("wt-locked-gone");
        let active_wt = tmp.path().join("wt-active");
        fs::create_dir_all(&main_repo).unwrap();
        init_repo_dir(&main_repo);

        fs::write(main_repo.join("README.md"), "hello\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "README.md"])
            .current_dir(&main_repo)
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "init"])
            .current_dir(&main_repo)
            .status()
            .unwrap()
            .success());

        for (wt, branch) in [
            (&gone_wt, "feat/gone"),
            (&locked_gone_wt, "feat/locked-gone"),
            (&active_wt, "feat/active"),
        ] {
            assert!(StdCommand::new("git")
                .args(["worktree", "add", "-b", branch, wt.to_str().unwrap()])
                .current_dir(&main_repo)
                .status()
                .unwrap()
                .success());
        }

        assert!(StdCommand::new("git")
            .args(["worktree", "lock", locked_gone_wt.to_str().unwrap()])
            .current_dir(&main_repo)
            .status()
            .unwrap()
            .success());

        fs::remove_dir_all(&gone_wt).unwrap();
        fs::remove_dir_all(&locked_gone_wt).unwrap();

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let mgr = CacheScanManager::new();
        let repo_str = main_repo.to_string_lossy().into_owned();
        let run_cache = tmp.path().join("run-cache");

        let single = scan_repo(&git, &mgr, &run_cache, &[], &repo_str, true, AppLocale::En).await;
        assert_eq!(single.prunable_worktrees.len(), 1);
        assert_eq!(single.prunable_worktrees[0].worktree_label, "wt-gone");
        assert_eq!(single.prunable_worktrees[0].branch.as_deref(), Some("feat/gone"));

        let overview = scan_overview_with_env(
            &[repo_str],
            &OverviewScanEnv {
                git: &git,
                manager: &mgr,
                run_cache_root: &run_cache,
                derived_data_dir: None,
                sessions: &[],
                force_refresh: false,
                locale: AppLocale::En,
            },
        )
        .await;
        assert_eq!(overview.prunable_worktrees.len(), 1);
        assert_eq!(overview.prunable_worktrees[0].worktree_label, "wt-gone");
    }

    #[tokio::test]
    async fn detects_orphan_runner_caches_excluding_attributed_and_active_sessions() {
        use crate::runner::{ProjectKind, RunPhase};

        let tmp = tempfile::tempdir().unwrap();
        let main_repo = tmp.path().join("main-repo");
        let active_session_wt = tmp.path().join("session-wt");
        let run_cache = tmp.path().join("run-cache");
        fs::create_dir_all(&main_repo).unwrap();
        fs::create_dir_all(&active_session_wt).unwrap();
        init_repo_dir(&main_repo);

        fs::write(main_repo.join("Cargo.toml"), "[package]\nname=\"demo\"\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "Cargo.toml"])
            .current_dir(&main_repo)
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "init"])
            .current_dir(&main_repo)
            .status()
            .unwrap()
            .success());

        // 归属到当前仓库的 runner 缓存（不应算作孤儿）
        let attributed_spm = run_cache.join("spm").join(cache_key_for_path(&main_repo));
        fs::create_dir_all(&attributed_spm).unwrap();
        fs::write(attributed_spm.join("pkg.o"), vec![1u8; 4096]).unwrap();

        // 正在运行会话对应的 runner 缓存（不应算作孤儿）
        let session_dd = run_cache
            .join("derived-data")
            .join(cache_key_for_path(&active_session_wt));
        fs::create_dir_all(&session_dd).unwrap();
        fs::write(session_dd.join("active.o"), vec![2u8; 4096]).unwrap();

        // 真正孤立的 runner 缓存
        let orphan_dd = run_cache.join("derived-data").join("gone-wt-1234");
        let orphan_cargo = run_cache.join("cargo").join("gone-repo-5678");
        fs::create_dir_all(&orphan_dd).unwrap();
        fs::create_dir_all(&orphan_cargo).unwrap();
        fs::write(orphan_dd.join("stale.o"), vec![3u8; 8192]).unwrap();
        fs::write(orphan_cargo.join("stale.rlib"), vec![4u8; 8192]).unwrap();

        let active_session = RunSessionSnapshot {
            run_id: "run-1".into(),
            main_repo_path: main_repo.to_string_lossy().into_owned(),
            worktree_path: active_session_wt.to_string_lossy().into_owned(),
            worktree_label: "session-wt".into(),
            branch: Some("main".into()),
            project_kind: ProjectKind::XcodeIos,
            target_name: None,
            device_id: None,
            device_label: None,
            runtime_device_id: None,
            runtime_device_kind: None,
            emulator_name: None,
            launched_bundle_id: None,
            launched_pid: None,
            emulator_running: false,
            phase: RunPhase::Running,
            detected_url: None,
            error_message: None,
            error_hint: None,
            started_at_ms: 1,
            ended_at_ms: None,
            command_preview: "xcodebuild".into(),
            is_active: true,
        };

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let mgr = CacheScanManager::new();
        let overview = scan_overview_with_env(
            &[main_repo.to_string_lossy().into_owned()],
            &OverviewScanEnv {
                git: &git,
                manager: &mgr,
                run_cache_root: &run_cache,
                derived_data_dir: None,
                sessions: &[active_session],
                force_refresh: true,
                locale: AppLocale::En,
            },
        )
        .await;

        let names: HashSet<&str> = overview
            .orphan_runner_caches
            .iter()
            .map(|c| c.dir_name.as_str())
            .collect();
        assert_eq!(names, HashSet::from(["gone-wt-1234", "gone-repo-5678"]));
        let expected_orphan_bytes: u64 = overview
            .orphan_runner_caches
            .iter()
            .map(|c| c.reclaimable_bytes)
            .sum();
        assert!(expected_orphan_bytes > 0);
        assert_eq!(overview.total_orphan_bytes, expected_orphan_bytes);
    }
}
