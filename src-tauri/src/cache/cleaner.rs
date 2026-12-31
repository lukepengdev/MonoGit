use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tauri::{AppHandle, Emitter};
use tokio::process::Command;
use uuid::Uuid;

use crate::db::Database;
use crate::git::watcher::{canonicalize_best_effort, resolve_git_watch_dirs, RepoWatcher};
use crate::git::{extract_git_failure_detail, GitService, GIT_IO_TIMEOUT};
use crate::i18n::{pick, AppLocale};
use crate::runner::{build_augmented_path, cache_key_for_path, find_program_in_path, RunSessionSnapshot};
use crate::tray::MAIN_WINDOW_LABEL;

use super::rules::{build_global_cache_defs, default_xcode_derived_data_dir};
use super::scanner::measure_dir_stats;
use super::{
    CacheCleanItemOutcome, CacheCleanProgressEvent, CacheCleanResult, CacheCleanTarget,
    CacheScanManager, GitGcResult, CACHE_CLEAN_PROGRESS_EVENT,
};

const CLEAN_CMD_TIMEOUT: Duration = Duration::from_secs(120);
const GIT_GC_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone)]
enum TargetScope {
    InWorktree {
        repo_canon: PathBuf,
        wt_canon: PathBuf,
        rel_slash: String,
    },
    RunnerCache,
    DerivedData,
}

#[derive(Debug, Clone)]
struct ValidatedTarget {
    orig_index: usize,
    raw_abs_path: String,
    canon_path: PathBuf,
    scope: TargetScope,
}

fn path_has_git_component(path: &Path) -> bool {
    path.components()
        .any(|c| matches!(c, Component::Normal(s) if s == ".git"))
}

/// 确认从 `allowed_root` 到 `raw_path` 之间（包含叶子）不存在任何符号链接组件，
/// 同时允许 `allowed_root` 之上的系统软链（如 macOS `/var -> /private/var`）。
fn has_no_symlink_inside_root(raw_path: &Path, allowed_root_canon: &Path) -> bool {
    for anc in raw_path.ancestors() {
        if fs::canonicalize(anc).ok().as_deref() == Some(allowed_root_canon) {
            return true;
        }
        let Ok(meta) = fs::symlink_metadata(anc) else {
            return false;
        };
        if meta.file_type().is_symlink() {
            return false;
        }
    }
    false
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

fn target_matches_active_session(
    target: &CacheCleanTarget,
    scope: &TargetScope,
    canon_target: &Path,
    sessions: &[RunSessionSnapshot],
) -> bool {
    let target_repo_canon = target
        .repo_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| canonicalize_best_effort(Path::new(s)));
    let target_wt_canon = target
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| canonicalize_best_effort(Path::new(s)));

    for session in sessions {
        if !session.is_active {
            continue;
        }
        let s_main = canonicalize_best_effort(Path::new(&session.main_repo_path));
        let s_wt = canonicalize_best_effort(Path::new(&session.worktree_path));

        if let Some(ref tr) = target_repo_canon {
            if tr == &s_main || tr == &s_wt {
                return true;
            }
        }
        if let Some(ref tw) = target_wt_canon {
            if tw == &s_wt || tw == &s_main {
                return true;
            }
        }

        match scope {
            TargetScope::InWorktree {
                repo_canon,
                wt_canon,
                ..
            } => {
                if wt_canon == &s_wt || repo_canon == &s_main {
                    return true;
                }
            }
            TargetScope::RunnerCache => {
                if let Some(folder_name) = canon_target.file_name().and_then(|s| s.to_str()) {
                    let wt_key = cache_key_for_path(&s_wt);
                    let main_key = cache_key_for_path(&s_main);
                    if folder_name == wt_key || folder_name == main_key {
                        return true;
                    }
                }
            }
            TargetScope::DerivedData => {}
        }
    }
    false
}

struct TargetValidationCtx<'a> {
    allowed_worktrees: &'a [(PathBuf, PathBuf)],
    derived_data_root_canon: Option<&'a Path>,
    run_cache_root_canon: Option<&'a Path>,
    sessions: &'a [RunSessionSnapshot],
    git: &'a GitService,
    locale: AppLocale,
}

async fn validate_clean_target(
    orig_index: usize,
    target: &CacheCleanTarget,
    ctx: &TargetValidationCtx<'_>,
) -> Result<ValidatedTarget, String> {
    let allowed_worktrees = ctx.allowed_worktrees;
    let derived_data_root_canon = ctx.derived_data_root_canon;
    let run_cache_root_canon = ctx.run_cache_root_canon;
    let sessions = ctx.sessions;
    let git = ctx.git;
    let locale = ctx.locale;
    let trimmed = target.abs_path.trim();
    if trimmed.is_empty() {
        return Err(pick(locale, "清理目标路径不能为空", "Clean target path cannot be empty").to_string());
    }

    let raw_path = Path::new(trimmed);
    if path_has_git_component(raw_path) {
        return Err(pick(
            locale,
            "安全拒绝：禁止删除 .git 元数据目录",
            "Security refusal: cannot delete .git metadata directory",
        )
        .to_string());
    }

    let meta = fs::symlink_metadata(raw_path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            pick(locale, "目标目录不存在", "Target directory does not exist").to_string()
        } else {
            match locale {
                AppLocale::ZhCn => format!("检查目标路径失败: {err}"),
                AppLocale::En => format!("Failed to inspect target path: {err}"),
            }
        }
    })?;

    if meta.file_type().is_symlink() {
        return Err(pick(
            locale,
            "安全拒绝：禁止删除符号链接",
            "Security refusal: cannot delete symlink",
        )
        .to_string());
    }
    if !meta.is_dir() {
        return Err(pick(
            locale,
            "安全拒绝：仅允许清理目录",
            "Security refusal: only cache directories can be deleted",
        )
        .to_string());
    }

    let canon_target = fs::canonicalize(raw_path).map_err(|err| match locale {
        AppLocale::ZhCn => format!("解析目标路径失败: {err}"),
        AppLocale::En => format!("Failed to canonicalize target path: {err}"),
    })?;

    if path_has_git_component(&canon_target) {
        return Err(pick(
            locale,
            "安全拒绝：禁止删除 .git 元数据目录",
            "Security refusal: cannot delete .git metadata directory",
        )
        .to_string());
    }

    let scope = if let Some((repo_canon, wt_canon)) = allowed_worktrees
        .iter()
        .find(|(_, wt_canon)| canon_target.starts_with(wt_canon))
    {
        if canon_target == *wt_canon || canon_target == *repo_canon {
            return Err(pick(
                locale,
                "安全拒绝：禁止删除仓库或工作树根目录",
                "Security refusal: cannot delete repository or worktree root",
            )
            .to_string());
        }
        if !has_no_symlink_inside_root(raw_path, wt_canon) {
            return Err(pick(
                locale,
                "安全拒绝：路径中包含符号链接",
                "Security refusal: path traverses a symlink",
            )
            .to_string());
        }
        let rel = canon_target.strip_prefix(wt_canon).map_err(|_| {
            pick(
                locale,
                "安全拒绝：目标路径越界",
                "Security refusal: target path escapes worktree",
            )
            .to_string()
        })?;
        let rel_slash = rel_path_to_slash(rel);
        if rel_slash.is_empty() {
            return Err(pick(
                locale,
                "安全拒绝：禁止删除工作树根目录",
                "Security refusal: cannot delete worktree root",
            )
            .to_string());
        }
        TargetScope::InWorktree {
            repo_canon: repo_canon.clone(),
            wt_canon: wt_canon.clone(),
            rel_slash,
        }
    } else if let Some(rc_canon) = run_cache_root_canon.filter(|rc| canon_target.starts_with(rc)) {
        if canon_target == rc_canon {
            return Err(pick(
                locale,
                "安全拒绝：禁止直接删除 run-cache 根目录",
                "Security refusal: cannot delete run-cache root directly",
            )
            .to_string());
        }
        if !has_no_symlink_inside_root(raw_path, rc_canon) {
            return Err(pick(
                locale,
                "安全拒绝：路径中包含符号链接",
                "Security refusal: path traverses a symlink",
            )
            .to_string());
        }
        TargetScope::RunnerCache
    } else if let Some(dd_canon) =
        derived_data_root_canon.filter(|dd| canon_target.parent() == Some(dd))
    {
        if !has_no_symlink_inside_root(raw_path, dd_canon) {
            return Err(pick(
                locale,
                "安全拒绝：路径中包含符号链接",
                "Security refusal: path traverses a symlink",
            )
            .to_string());
        }
        TargetScope::DerivedData
    } else {
        return Err(pick(
            locale,
            "安全拒绝：目标路径不在已注册仓库或受管缓存目录白名单内",
            "Security refusal: path is outside registered repositories and allowed cache roots",
        )
        .to_string());
    };

    if target_matches_active_session(target, &scope, &canon_target, sessions) {
        return Err(pick(
            locale,
            "该项目或工作树有正在运行的任务，请先停止后再清理缓存",
            "Cannot clean cache while a build or dev session is active for this repository or worktree",
        )
        .to_string());
    }

    if let TargetScope::InWorktree {
        ref wt_canon,
        ref rel_slash,
        ..
    } = scope
    {
        let tracked = git
            .run_git_raw_no_locks(
                Some(wt_canon),
                &["--literal-pathspecs", "ls-files", "-z", "--", rel_slash],
                GIT_IO_TIMEOUT,
            )
            .await
            .map_err(|err| match locale {
                AppLocale::ZhCn => format!("校验 Git 跟踪状态失败，已拒绝删除: {err}"),
                AppLocale::En => format!("Failed to verify Git tracked guard: {err}"),
            })?;
        if !tracked.is_empty() {
            return Err(pick(
                locale,
                "安全拒绝：目标目录包含 Git 已跟踪文件，请先检查或移出版本控制",
                "Security refusal: target directory contains Git-tracked files",
            )
            .to_string());
        }
    }

    Ok(ValidatedTarget {
        orig_index,
        raw_abs_path: trimmed.to_string(),
        canon_path: canon_target,
        scope,
    })
}

fn delete_dir_atomic_with_fallback(canon_path: &Path) -> Result<(), std::io::Error> {
    if let Some(parent) = canon_path.parent() {
        let temp_path = parent.join(format!(".monogit-clean-{}", Uuid::new_v4()));
        if fs::rename(canon_path, &temp_path).is_ok() {
            return fs::remove_dir_all(&temp_path);
        }
    }
    fs::remove_dir_all(canon_path)
}

async fn collect_allowed_worktrees(
    git: &GitService,
    registered_repo_paths: &[String],
) -> Vec<(PathBuf, PathBuf)> {
    let mut worktrees: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut seen_wt = HashSet::new();

    for repo_raw in registered_repo_paths {
        let p = Path::new(repo_raw.trim());
        if !p.is_dir() {
            continue;
        }
        let Ok(repo_canon) = fs::canonicalize(p) else {
            continue;
        };
        if seen_wt.insert(repo_canon.clone()) {
            worktrees.push((repo_canon.clone(), repo_canon.clone()));
        }
        if let Ok(list) = git.list_worktrees_raw(&repo_canon).await {
            for wt in list {
                if !wt.exists || wt.is_bare {
                    continue;
                }
                let wt_p = Path::new(&wt.path);
                if let Ok(wt_canon) = fs::canonicalize(wt_p) {
                    if seen_wt.insert(wt_canon.clone()) {
                        worktrees.push((repo_canon.clone(), wt_canon));
                    }
                }
            }
        }
    }

    // 最深工作树优先匹配（例如嵌套工作树场景）
    worktrees.sort_by(|a, b| {
        b.1.components()
            .count()
            .cmp(&a.1.components().count())
            .then_with(|| b.1.cmp(&a.1))
    });
    worktrees
}

pub(crate) struct CleanItemsEnv<'a> {
    pub git: &'a GitService,
    pub scan_manager: &'a CacheScanManager,
    pub registered_repo_paths: &'a [String],
    pub derived_data_root: Option<&'a Path>,
    pub run_cache_root: Option<&'a Path>,
    pub sessions: &'a [RunSessionSnapshot],
    pub watcher_and_app: Option<(&'a RepoWatcher, &'a AppHandle)>,
    pub locale: AppLocale,
}

pub(crate) async fn clean_items_core(
    env: &CleanItemsEnv<'_>,
    targets: Vec<CacheCleanTarget>,
    job_id: Option<String>,
    mut on_progress: impl FnMut(CacheCleanProgressEvent),
) -> CacheCleanResult {
    let git = env.git;
    let scan_manager = env.scan_manager;
    let registered_repo_paths = env.registered_repo_paths;
    let derived_data_root = env.derived_data_root;
    let run_cache_root = env.run_cache_root;
    let sessions = env.sessions;
    let watcher_and_app = env.watcher_and_app;
    let locale = env.locale;
    let effective_job_id = job_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    if targets.is_empty() {
        on_progress(CacheCleanProgressEvent {
            job_id: effective_job_id,
            completed: 0,
            total: 0,
            current_path: String::new(),
            freed_bytes: 0,
            done: true,
        });
        return CacheCleanResult::default();
    }

    let allowed_worktrees = collect_allowed_worktrees(git, registered_repo_paths).await;
    let dd_canon = derived_data_root.and_then(|p| fs::canonicalize(p).ok());
    let rc_canon = run_cache_root.and_then(|p| fs::canonicalize(p).ok());

    let mut outcomes: Vec<Option<CacheCleanItemOutcome>> = vec![None; targets.len()];
    let mut valid_entries: Vec<ValidatedTarget> = Vec::new();

    let validation_ctx = TargetValidationCtx {
        allowed_worktrees: &allowed_worktrees,
        derived_data_root_canon: dd_canon.as_deref(),
        run_cache_root_canon: rc_canon.as_deref(),
        sessions,
        git,
        locale,
    };
    for (idx, target) in targets.iter().enumerate() {
        match validate_clean_target(idx, target, &validation_ctx).await {
            Ok(valid) => valid_entries.push(valid),
            Err(err) => {
                outcomes[idx] = Some(CacheCleanItemOutcome {
                    abs_path: target.abs_path.clone(),
                    ok: false,
                    freed_bytes: 0,
                    error: Some(err),
                });
            }
        }
    }

    // 去重并折叠父子目录（如 node_modules 与 node_modules/.cache 同时选中时只删祖先 node_modules）
    valid_entries.sort_by(|a, b| {
        a.canon_path
            .components()
            .count()
            .cmp(&b.canon_path.components().count())
            .then_with(|| a.orig_index.cmp(&b.orig_index))
    });

    let mut collapsed: Vec<ValidatedTarget> = Vec::new();
    let mut collapsed_children: Vec<(usize, usize, String)> = Vec::new();

    for entry in valid_entries {
        if let Some(anc) = collapsed
            .iter()
            .find(|c| entry.canon_path == c.canon_path || entry.canon_path.starts_with(&c.canon_path))
        {
            collapsed_children.push((entry.orig_index, anc.orig_index, entry.raw_abs_path));
        } else {
            collapsed.push(entry);
        }
    }

    let total_ops = collapsed.len();
    let mut total_freed = 0u64;
    let mut invalidate_all = false;
    let mut invalidated_repos: Vec<PathBuf> = Vec::new();

    for (step_idx, item) in collapsed.into_iter().enumerate() {
        let canon_for_measure = item.canon_path.clone();
        let est_freed = tokio::task::spawn_blocking(move || {
            measure_dir_stats(&canon_for_measure, &HashSet::new(), None).reclaimable_bytes
        })
        .await
        .unwrap_or(0);

        let _watch_guard = watcher_and_app
            .map(|(watcher, app)| watcher.suspend_for_bulk_op(app.clone(), &item.canon_path));

        let canon_for_delete = item.canon_path.clone();
        let delete_res =
            tokio::task::spawn_blocking(move || delete_dir_atomic_with_fallback(&canon_for_delete))
                .await;

        drop(_watch_guard);

        match delete_res {
            Ok(Ok(())) => {
                total_freed = total_freed.saturating_add(est_freed);
                match &item.scope {
                    TargetScope::InWorktree { repo_canon, .. } => {
                        invalidated_repos.push(repo_canon.clone());
                    }
                    TargetScope::RunnerCache | TargetScope::DerivedData => {
                        invalidate_all = true;
                    }
                }
                outcomes[item.orig_index] = Some(CacheCleanItemOutcome {
                    abs_path: item.raw_abs_path.clone(),
                    ok: true,
                    freed_bytes: est_freed,
                    error: None,
                });
            }
            Ok(Err(err)) => {
                outcomes[item.orig_index] = Some(CacheCleanItemOutcome {
                    abs_path: item.raw_abs_path.clone(),
                    ok: false,
                    freed_bytes: 0,
                    error: Some(match locale {
                        AppLocale::ZhCn => format!("删除缓存目录失败: {err}"),
                        AppLocale::En => format!("Failed to delete cache directory: {err}"),
                    }),
                });
            }
            Err(join_err) => {
                outcomes[item.orig_index] = Some(CacheCleanItemOutcome {
                    abs_path: item.raw_abs_path.clone(),
                    ok: false,
                    freed_bytes: 0,
                    error: Some(join_err.to_string()),
                });
            }
        }

        on_progress(CacheCleanProgressEvent {
            job_id: effective_job_id.clone(),
            completed: step_idx + 1,
            total: total_ops,
            current_path: item.raw_abs_path,
            freed_bytes: total_freed,
            done: false,
        });
    }

    for (child_idx, anc_idx, raw_abs_path) in collapsed_children {
        let anc_ok = outcomes[anc_idx].as_ref().is_some_and(|o| o.ok);
        let anc_err = outcomes[anc_idx]
            .as_ref()
            .and_then(|o| o.error.clone());
        outcomes[child_idx] = Some(CacheCleanItemOutcome {
            abs_path: raw_abs_path,
            ok: anc_ok,
            freed_bytes: 0,
            error: if anc_ok { None } else { anc_err },
        });
    }

    let final_outcomes: Vec<CacheCleanItemOutcome> = outcomes
        .into_iter()
        .enumerate()
        .map(|(i, opt)| {
            opt.unwrap_or_else(|| CacheCleanItemOutcome {
                abs_path: targets[i].abs_path.clone(),
                ok: false,
                freed_bytes: 0,
                error: Some("Internal outcome missing".to_string()),
            })
        })
        .collect();

    if invalidate_all {
        scan_manager.invalidate_all();
    } else {
        for repo in invalidated_repos {
            scan_manager.invalidate_repo(&repo);
        }
    }

    on_progress(CacheCleanProgressEvent {
        job_id: effective_job_id,
        completed: total_ops,
        total: total_ops,
        current_path: String::new(),
        freed_bytes: total_freed,
        done: true,
    });

    let succeeded_count = final_outcomes.iter().filter(|o| o.ok).count();
    let failed_count = final_outcomes.len().saturating_sub(succeeded_count);

    CacheCleanResult {
        succeeded_count,
        failed_count,
        freed_bytes: total_freed,
        outcomes: final_outcomes,
    }
}

pub struct CleanRequestContext<'a> {
    pub app: &'a AppHandle,
    pub db: &'a Database,
    pub git: &'a GitService,
    pub watcher: &'a RepoWatcher,
    pub scan_manager: &'a CacheScanManager,
    pub run_cache_root: &'a Path,
    pub sessions: &'a [RunSessionSnapshot],
    pub locale: AppLocale,
}

pub async fn clean_items(
    ctx: &CleanRequestContext<'_>,
    targets: Vec<CacheCleanTarget>,
    job_id: Option<String>,
) -> Result<CacheCleanResult, String> {
    let repos = ctx
        .db
        .repo_list()
        .map_err(|e| e.to_localized_string(ctx.locale))?;
    let registered_repo_paths: Vec<String> = repos.into_iter().map(|r| r.path).collect();
    let dd_root = default_xcode_derived_data_dir();
    let app = ctx.app;

    Ok(clean_items_core(
        &CleanItemsEnv {
            git: ctx.git,
            scan_manager: ctx.scan_manager,
            registered_repo_paths: &registered_repo_paths,
            derived_data_root: dd_root.as_deref(),
            run_cache_root: Some(ctx.run_cache_root),
            sessions: ctx.sessions,
            watcher_and_app: Some((ctx.watcher, app)),
            locale: ctx.locale,
        },
        targets,
        job_id,
        |evt| {
            let _ = app.emit_to(MAIN_WINDOW_LABEL, CACHE_CLEAN_PROGRESS_EVENT, evt);
        },
    )
    .await)
}

async fn run_global_clean_command(program: &Path, args: &[&str], path_var: &str) -> Result<(), String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .env("PATH", path_var)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("NONINTERACTIVE", "1")
        .env("CI", "true")
        .env("HOMEBREW_NO_AUTO_UPDATE", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let output = tokio::time::timeout(CLEAN_CMD_TIMEOUT, cmd.output())
        .await
        .map_err(|_| "Command timed out".to_string())?
        .map_err(|e| e.to_string())?;

    if !output.status.success() {
        return Err(extract_git_failure_detail(
            &output.stderr,
            &output.stdout,
            "Global cache clean command failed",
        ));
    }
    Ok(())
}

fn measure_paths_stats(paths: &[PathBuf]) -> (u64, u64) {
    let empty = HashSet::new();
    let mut disk = 0u64;
    let mut reclaimable = 0u64;
    for path in paths {
        if let Ok(meta) = fs::symlink_metadata(path) {
            if !meta.file_type().is_symlink() && meta.is_dir() {
                let stats = measure_dir_stats(path, &empty, None);
                disk = disk.saturating_add(stats.disk_bytes);
                reclaimable = reclaimable.saturating_add(stats.reclaimable_bytes);
            }
        }
    }
    (disk, reclaimable)
}

fn remove_whitelisted_dirs(paths: &[PathBuf], locale: AppLocale) -> Result<u64, String> {
    let mut freed = 0u64;
    let empty = HashSet::new();
    for path in paths {
        let meta = match fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => {
                return Err(match locale {
                    AppLocale::ZhCn => format!("检查缓存目录失败: {err}"),
                    AppLocale::En => format!("Failed to inspect cache directory: {err}"),
                })
            }
        };
        if meta.file_type().is_symlink() {
            return Err(pick(
                locale,
                "安全拒绝：禁止删除符号链接缓存目录",
                "Security refusal: cannot delete symlinked cache directory",
            )
            .to_string());
        }
        if !meta.is_dir() {
            continue;
        }
        let est = measure_dir_stats(path, &empty, None).reclaimable_bytes;
        let canon = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        delete_dir_atomic_with_fallback(&canon).map_err(|err| match locale {
            AppLocale::ZhCn => format!("清理缓存目录失败: {err}"),
            AppLocale::En => format!("Failed to clean cache directory: {err}"),
        })?;
        freed = freed.saturating_add(est);
    }
    Ok(freed)
}

pub(crate) struct GlobalCleanEnv<'a> {
    pub home_dir: Option<&'a Path>,
    pub run_cache_root: &'a Path,
    pub scan_manager: &'a CacheScanManager,
    pub sessions: &'a [RunSessionSnapshot],
    pub locale: AppLocale,
}

pub(crate) async fn clean_global_core(
    env: &GlobalCleanEnv<'_>,
    cache_ids: Vec<String>,
    job_id: Option<String>,
    mut on_progress: impl FnMut(CacheCleanProgressEvent),
) -> CacheCleanResult {
    let home_dir = env.home_dir;
    let run_cache_root = env.run_cache_root;
    let scan_manager = env.scan_manager;
    let sessions = env.sessions;
    let locale = env.locale;
    let effective_job_id = job_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| Uuid::new_v4().to_string());

    let mut unique_ids = Vec::new();
    let mut seen = HashSet::new();
    for raw in cache_ids {
        let trimmed = raw.trim().to_string();
        if !trimmed.is_empty() && seen.insert(trimmed.clone()) {
            unique_ids.push(trimmed);
        }
    }

    if unique_ids.is_empty() {
        on_progress(CacheCleanProgressEvent {
            job_id: effective_job_id,
            completed: 0,
            total: 0,
            current_path: String::new(),
            freed_bytes: 0,
            done: true,
        });
        return CacheCleanResult::default();
    }

    let defs = build_global_cache_defs(home_dir, run_cache_root, locale);
    let total = unique_ids.len();
    let mut outcomes = Vec::with_capacity(total);
    let mut total_freed = 0u64;
    let path_var = build_augmented_path();
    let has_any_active_run = sessions.iter().any(|s| s.is_active);

    for (idx, cache_id) in unique_ids.iter().enumerate() {
        let Some(def) = defs.iter().find(|d| d.id == cache_id) else {
            let err_msg = match locale {
                AppLocale::ZhCn => format!("不支持的全局缓存项: {cache_id}"),
                AppLocale::En => format!("Unsupported global cache ID: {cache_id}"),
            };
            outcomes.push(CacheCleanItemOutcome {
                abs_path: cache_id.clone(),
                ok: false,
                freed_bytes: 0,
                error: Some(err_msg),
            });
            on_progress(CacheCleanProgressEvent {
                job_id: effective_job_id.clone(),
                completed: idx + 1,
                total,
                current_path: cache_id.clone(),
                freed_bytes: total_freed,
                done: false,
            });
            continue;
        };

        let abs_str = def.primary_path.to_string_lossy().into_owned();

        if def.id == "monogit-runner-cache" && has_any_active_run {
            outcomes.push(CacheCleanItemOutcome {
                abs_path: abs_str.clone(),
                ok: false,
                freed_bytes: 0,
                error: Some(
                    pick(
                        locale,
                        "当前有正在运行的构建/开发任务，请先停止后再清理 MonoGit 运行器缓存",
                        "Cannot clean MonoGit Runner cache while an active run session is in progress",
                    )
                    .to_string(),
                ),
            });
            on_progress(CacheCleanProgressEvent {
                job_id: effective_job_id.clone(),
                completed: idx + 1,
                total,
                current_path: abs_str,
                freed_bytes: total_freed,
                done: false,
            });
            continue;
        }

        let outcome = if def.clean_method == "command" {
            let paths_for_before = def.clean_paths.clone();
            let (before_disk, _) =
                tokio::task::spawn_blocking(move || measure_paths_stats(&paths_for_before))
                    .await
                    .unwrap_or((0, 0));

            let cmd_res: Result<u64, String> = match def.id {
                "pnpm-store" => {
                    // pnpm store 绝不使用 rm -rf，仅允许官方 pnpm store prune
                    if let Some(bin) = find_program_in_path(&path_var, "pnpm") {
                        match run_global_clean_command(&bin, &["store", "prune"], &path_var).await {
                            Ok(()) => {
                                let paths_for_after = def.clean_paths.clone();
                                let (after_disk, _) = tokio::task::spawn_blocking(move || {
                                    measure_paths_stats(&paths_for_after)
                                })
                                .await
                                .unwrap_or((0, 0));
                                Ok(before_disk.saturating_sub(after_disk))
                            }
                            Err(err) => Err(err),
                        }
                    } else {
                        Err(pick(
                            locale,
                            "未检测到 pnpm 可执行文件，已安全跳过（不会直接删除 store 目录）",
                            "pnpm executable not found; skipped safely without removing store",
                        )
                        .to_string())
                    }
                }
                "uv-cache" => {
                    let ran_ok = if let Some(bin) = find_program_in_path(&path_var, "uv") {
                        run_global_clean_command(&bin, &["cache", "clean"], &path_var)
                            .await
                            .is_ok()
                    } else {
                        false
                    };
                    if ran_ok {
                        let paths_for_after = def.clean_paths.clone();
                        let (after_disk, _) = tokio::task::spawn_blocking(move || {
                            measure_paths_stats(&paths_for_after)
                        })
                        .await
                        .unwrap_or((0, 0));
                        Ok(before_disk.saturating_sub(after_disk))
                    } else {
                        let paths = def.clean_paths.clone();
                        tokio::task::spawn_blocking(move || remove_whitelisted_dirs(&paths, locale))
                            .await
                            .unwrap_or_else(|e| Err(e.to_string()))
                    }
                }
                "homebrew-cache" => {
                    let ran_ok = if let Some(bin) = find_program_in_path(&path_var, "brew") {
                        run_global_clean_command(&bin, &["cleanup", "-s"], &path_var)
                            .await
                            .is_ok()
                    } else {
                        false
                    };
                    if ran_ok {
                        let paths_for_after = def.clean_paths.clone();
                        let (after_disk, _) = tokio::task::spawn_blocking(move || {
                            measure_paths_stats(&paths_for_after)
                        })
                        .await
                        .unwrap_or((0, 0));
                        Ok(before_disk.saturating_sub(after_disk))
                    } else {
                        let paths = def.clean_paths.clone();
                        tokio::task::spawn_blocking(move || remove_whitelisted_dirs(&paths, locale))
                            .await
                            .unwrap_or_else(|e| Err(e.to_string()))
                    }
                }
                _ => Err("Unsupported command cache".to_string()),
            };

            match cmd_res {
                Ok(freed) => CacheCleanItemOutcome {
                    abs_path: abs_str.clone(),
                    ok: true,
                    freed_bytes: freed,
                    error: None,
                },
                Err(err) => CacheCleanItemOutcome {
                    abs_path: abs_str.clone(),
                    ok: false,
                    freed_bytes: 0,
                    error: Some(err),
                },
            }
        } else {
            let paths = def.clean_paths.clone();
            let res = tokio::task::spawn_blocking(move || remove_whitelisted_dirs(&paths, locale))
                .await
                .unwrap_or_else(|e| Err(e.to_string()));
            match res {
                Ok(freed) => {
                    if def.id == "monogit-runner-cache" {
                        scan_manager.invalidate_all();
                    }
                    CacheCleanItemOutcome {
                        abs_path: abs_str.clone(),
                        ok: true,
                        freed_bytes: freed,
                        error: None,
                    }
                }
                Err(err) => CacheCleanItemOutcome {
                    abs_path: abs_str.clone(),
                    ok: false,
                    freed_bytes: 0,
                    error: Some(err),
                },
            }
        };

        if outcome.ok {
            total_freed = total_freed.saturating_add(outcome.freed_bytes);
        }
        outcomes.push(outcome);

        on_progress(CacheCleanProgressEvent {
            job_id: effective_job_id.clone(),
            completed: idx + 1,
            total,
            current_path: abs_str,
            freed_bytes: total_freed,
            done: false,
        });
    }

    on_progress(CacheCleanProgressEvent {
        job_id: effective_job_id,
        completed: total,
        total,
        current_path: String::new(),
        freed_bytes: total_freed,
        done: true,
    });

    let succeeded_count = outcomes.iter().filter(|o| o.ok).count();
    let failed_count = outcomes.len().saturating_sub(succeeded_count);

    CacheCleanResult {
        succeeded_count,
        failed_count,
        freed_bytes: total_freed,
        outcomes,
    }
}

pub async fn clean_global(
    app: &AppHandle,
    scan_manager: &CacheScanManager,
    run_cache_root: &Path,
    sessions: &[RunSessionSnapshot],
    cache_ids: Vec<String>,
    job_id: Option<String>,
    locale: AppLocale,
) -> CacheCleanResult {
    clean_global_core(
        &GlobalCleanEnv {
            home_dir: None,
            run_cache_root,
            scan_manager,
            sessions,
            locale,
        },
        cache_ids,
        job_id,
        |evt| {
            let _ = app.emit_to(MAIN_WINDOW_LABEL, CACHE_CLEAN_PROGRESS_EVENT, evt);
        },
    )
    .await
}

pub async fn git_gc(
    git: &GitService,
    scan_manager: &CacheScanManager,
    repo_path: &str,
    locale: AppLocale,
) -> Result<GitGcResult, String> {
    let trimmed = repo_path.trim();
    if trimmed.is_empty() {
        return Err(pick(locale, "仓库路径不能为空", "Repository path cannot be empty").to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_dir() {
        return Err(pick(
            locale,
            "仓库目录不存在或不可访问",
            "Repository directory does not exist or is inaccessible",
        )
        .to_string());
    }
    let repo_canon = fs::canonicalize(path).map_err(|err| match locale {
        AppLocale::ZhCn => format!("解析仓库路径失败: {err}"),
        AppLocale::En => format!("Failed to canonicalize repository path: {err}"),
    })?;

    // 确认是有效的 Git 仓库
    let watch_dirs = resolve_git_watch_dirs(&repo_canon);
    let git_dir = watch_dirs.common_git_dir.ok_or_else(|| {
        pick(
            locale,
            "目标目录不是有效的 Git 仓库",
            "Target directory is not a valid Git repository",
        )
        .to_string()
    })?;

    let git_dir_before = git_dir.clone();
    let before_bytes = tokio::task::spawn_blocking(move || {
        measure_dir_stats(&git_dir_before, &HashSet::new(), None).disk_bytes
    })
    .await
    .unwrap_or(0);

    // 严格仅执行安全的 `git gc`（绝不附带 `--prune=now`）
    let output = git
        .run_git_output_inner(Some(&repo_canon), false, &["gc"], None, GIT_GC_TIMEOUT)
        .await?;
    if !output.status.success() {
        return Err(extract_git_failure_detail(
            &output.stderr,
            &output.stdout,
            pick(locale, "执行 git gc 失败", "git gc failed"),
        ));
    }

    let git_dir_after = git_dir.clone();
    let after_bytes = tokio::task::spawn_blocking(move || {
        measure_dir_stats(&git_dir_after, &HashSet::new(), None).disk_bytes
    })
    .await
    .unwrap_or(before_bytes);

    scan_manager.invalidate_repo(&repo_canon);

    Ok(GitGcResult {
        repo_path: trimmed.to_string(),
        before_bytes,
        after_bytes,
        freed_bytes: before_bytes.saturating_sub(after_bytes),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cache::CacheTier;
    use crate::i18n::LocaleState;
    use crate::runner::{ProjectKind, RunPhase};
    use std::process::Command as StdCommand;
    use std::sync::Arc;

    fn init_repo(dir: &Path) {
        assert!(StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(dir)
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.name", "Cleaner Test"])
            .current_dir(dir)
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.email", "cleaner@monogit.local"])
            .current_dir(dir)
            .status()
            .unwrap()
            .success());
    }

    fn make_active_session(repo: &Path, wt: &Path) -> RunSessionSnapshot {
        RunSessionSnapshot {
            run_id: "run-1".into(),
            main_repo_path: fs::canonicalize(repo).unwrap().to_string_lossy().into_owned(),
            worktree_path: fs::canonicalize(wt).unwrap().to_string_lossy().into_owned(),
            worktree_label: "main".into(),
            branch: Some("main".into()),
            project_kind: ProjectKind::Web,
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
            command_preview: "pnpm dev".into(),
            is_active: true,
        }
    }

    #[tokio::test]
    async fn cleaner_rejects_escape_git_dir_symlink_and_tracked_files_and_deletes_valid() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let outside = tmp.path().join("outside-secret");
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "keep").unwrap();
        init_repo(&repo);

        // 1. 合法缓存目录 target/
        fs::create_dir_all(repo.join("target")).unwrap();
        fs::write(repo.join("target/bin.dat"), vec![1u8; 16 * 1024]).unwrap();

        // 2. 被跟踪目录 dist/
        fs::create_dir_all(repo.join("dist")).unwrap();
        fs::write(repo.join("dist/app.js"), "tracked").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "-f", "dist/app.js"])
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

        // 3. 符号链接攻击（指向仓外 & 指向仓内）
        #[cfg(unix)]
        let symlink_cache = {
            let link = repo.join("evil_link");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            link
        };

        let mut targets = vec![
            // 仓外越界目录
            CacheCleanTarget {
                abs_path: outside.to_string_lossy().into_owned(),
                repo_path: Some(repo.to_string_lossy().into_owned()),
                worktree_path: Some(repo.to_string_lossy().into_owned()),
                tier: CacheTier::BuildArtifact,
            },
            // .git 目录本身
            CacheCleanTarget {
                abs_path: repo.join(".git").to_string_lossy().into_owned(),
                repo_path: Some(repo.to_string_lossy().into_owned()),
                worktree_path: Some(repo.to_string_lossy().into_owned()),
                tier: CacheTier::BuildArtifact,
            },
            // .git 子目录
            CacheCleanTarget {
                abs_path: repo.join(".git/objects").to_string_lossy().into_owned(),
                repo_path: Some(repo.to_string_lossy().into_owned()),
                worktree_path: Some(repo.to_string_lossy().into_owned()),
                tier: CacheTier::BuildArtifact,
            },
            // 仓库根目录本身
            CacheCleanTarget {
                abs_path: repo.to_string_lossy().into_owned(),
                repo_path: Some(repo.to_string_lossy().into_owned()),
                worktree_path: Some(repo.to_string_lossy().into_owned()),
                tier: CacheTier::BuildArtifact,
            },
            // 已跟踪目录 dist/
            CacheCleanTarget {
                abs_path: repo.join("dist").to_string_lossy().into_owned(),
                repo_path: Some(repo.to_string_lossy().into_owned()),
                worktree_path: Some(repo.to_string_lossy().into_owned()),
                tier: CacheTier::BuildArtifact,
            },
            // 合法缓存 target/
            CacheCleanTarget {
                abs_path: repo.join("target").to_string_lossy().into_owned(),
                repo_path: Some(repo.to_string_lossy().into_owned()),
                worktree_path: Some(repo.to_string_lossy().into_owned()),
                tier: CacheTier::BuildArtifact,
            },
        ];

        #[cfg(unix)]
        targets.push(CacheCleanTarget {
            abs_path: symlink_cache.to_string_lossy().into_owned(),
            repo_path: Some(repo.to_string_lossy().into_owned()),
            worktree_path: Some(repo.to_string_lossy().into_owned()),
            tier: CacheTier::BuildArtifact,
        });

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let mgr = CacheScanManager::new();
        let registered = vec![repo.to_string_lossy().into_owned()];
        let mut progress = Vec::new();

        let res = clean_items_core(
            &CleanItemsEnv {
                git: &git,
                scan_manager: &mgr,
                registered_repo_paths: &registered,
                derived_data_root: None,
                run_cache_root: None,
                sessions: &[],
                watcher_and_app: None,
                locale: AppLocale::En,
            },
            targets,
            Some("job-1".into()),
            |evt| progress.push(evt),
        )
        .await;

        assert_eq!(res.succeeded_count, 1);
        #[cfg(unix)]
        assert_eq!(res.failed_count, 6);
        assert!(res.freed_bytes > 0);

        assert!(!repo.join("target").exists());
        assert!(outside.join("secret.txt").exists());
        assert!(repo.join(".git/objects").exists());
        assert!(repo.join("dist/app.js").exists());
        assert!(progress.last().is_some_and(|e| e.done));
    }

    #[tokio::test]
    async fn cleaner_collapses_ancestor_descendant_targets_and_blocks_active_run() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("node-repo");
        fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);

        fs::create_dir_all(repo.join("node_modules/.cache")).unwrap();
        fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
        fs::write(repo.join("node_modules/.cache/a.bin"), vec![1u8; 16 * 1024]).unwrap();
        fs::write(repo.join("node_modules/pkg/b.js"), vec![2u8; 16 * 1024]).unwrap();

        let whole_nm = measure_dir_stats(&repo.join("node_modules"), &HashSet::new(), None);
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::ZhCn)));
        let mgr = CacheScanManager::new();
        let registered = vec![repo.to_string_lossy().into_owned()];

        let targets = vec![
            CacheCleanTarget {
                abs_path: repo.join("node_modules/.cache").to_string_lossy().into_owned(),
                repo_path: Some(repo.to_string_lossy().into_owned()),
                worktree_path: Some(repo.to_string_lossy().into_owned()),
                tier: CacheTier::BuildArtifact,
            },
            CacheCleanTarget {
                abs_path: repo.join("node_modules").to_string_lossy().into_owned(),
                repo_path: Some(repo.to_string_lossy().into_owned()),
                worktree_path: Some(repo.to_string_lossy().into_owned()),
                tier: CacheTier::Dependency,
            },
        ];

        // 活动运行会话存在时必须拦截
        let active_session = make_active_session(&repo, &repo);
        let blocked = clean_items_core(
            &CleanItemsEnv {
                git: &git,
                scan_manager: &mgr,
                registered_repo_paths: &registered,
                derived_data_root: None,
                run_cache_root: None,
                sessions: &[active_session],
                watcher_and_app: None,
                locale: AppLocale::ZhCn,
            },
            targets.clone(),
            None,
            |_| {},
        )
        .await;
        assert_eq!(blocked.succeeded_count, 0);
        assert_eq!(blocked.failed_count, 2);
        assert!(repo.join("node_modules/.cache/a.bin").exists());

        // 停止运行会话后执行折叠清理，应一次删除且绝不重复累计 freed_bytes
        let res = clean_items_core(
            &CleanItemsEnv {
                git: &git,
                scan_manager: &mgr,
                registered_repo_paths: &registered,
                derived_data_root: None,
                run_cache_root: None,
                sessions: &[],
                watcher_and_app: None,
                locale: AppLocale::ZhCn,
            },
            targets,
            None,
            |_| {},
        )
        .await;
        assert_eq!(res.succeeded_count, 2);
        assert_eq!(res.failed_count, 0);
        assert_eq!(res.freed_bytes, whole_nm.reclaimable_bytes);
        assert!(!repo.join("node_modules").exists());
    }

    #[tokio::test]
    async fn git_gc_runs_safely_and_returns_before_after_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("gc-repo");
        fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);

        fs::write(repo.join("hello.txt"), "hello world\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "hello.txt"])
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
        let mgr = CacheScanManager::new();
        let res = git_gc(&git, &mgr, repo.to_str().unwrap(), AppLocale::En)
            .await
            .unwrap();
        assert!(res.before_bytes > 0);
        assert!(res.after_bytes > 0);
    }

    #[tokio::test]
    async fn global_clean_whitelist_only_cleans_allowed_subdirs_and_preserves_configs() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let run_cache = tmp.path().join("run-cache");
        fs::create_dir_all(home.join(".cargo/bin")).unwrap();
        fs::create_dir_all(home.join(".cargo/registry/cache")).unwrap();
        fs::create_dir_all(home.join(".ohpm/cache")).unwrap();
        fs::write(home.join(".cargo/bin/cargo"), "keep").unwrap();
        fs::write(home.join(".cargo/config.toml"), "keep").unwrap();
        fs::write(home.join(".cargo/registry/cache/a.crate"), vec![1u8; 8192]).unwrap();
        fs::write(home.join(".ohpm/.ohpmrc"), "registry=keep").unwrap();
        fs::write(home.join(".ohpm/cache/pkg.har"), vec![2u8; 8192]).unwrap();

        let mgr = CacheScanManager::new();
        let res = clean_global_core(
            &GlobalCleanEnv {
                home_dir: Some(&home),
                run_cache_root: &run_cache,
                scan_manager: &mgr,
                sessions: &[],
                locale: AppLocale::En,
            },
            vec![
                "cargo-registry".into(),
                "ohpm-cache".into(),
                "unknown-id".into(),
            ],
            None,
            |_| {},
        )
        .await;

        assert_eq!(res.succeeded_count, 2);
        assert_eq!(res.failed_count, 1);
        assert!(res.freed_bytes > 0);
        assert!(home.join(".cargo/bin/cargo").exists());
        assert!(home.join(".cargo/config.toml").exists());
        assert!(home.join(".ohpm/.ohpmrc").exists());
        assert!(!home.join(".cargo/registry/cache").exists());
        assert!(!home.join(".ohpm/cache").exists());
    }

    #[tokio::test]
    async fn cleaner_blocks_intermediate_symlinks_and_allows_direct_derived_data_children() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let real_src = repo.join("src");
        let dd_root = tmp.path().join("DerivedData");
        let dd_entry = dd_root.join("OldApp-123");
        fs::create_dir_all(&real_src).unwrap();
        fs::create_dir_all(real_src.join("keep")).unwrap();
        fs::create_dir_all(&dd_entry).unwrap();
        fs::write(real_src.join("keep/file.rs"), "keep").unwrap();
        fs::write(dd_entry.join("build.o"), vec![1u8; 8192]).unwrap();
        init_repo(&repo);

        #[cfg(unix)]
        let via_intermediate_link = {
            let link_dir = repo.join("link_to_src");
            std::os::unix::fs::symlink(&real_src, &link_dir).unwrap();
            link_dir.join("keep")
        };

        let mut targets = vec![
            // DerivedData 根本身应被拒绝
            CacheCleanTarget {
                abs_path: dd_root.to_string_lossy().into_owned(),
                repo_path: None,
                worktree_path: None,
                tier: CacheTier::ExternalAttributed,
            },
            // DerivedData 直接子目录应放行并删除
            CacheCleanTarget {
                abs_path: dd_entry.to_string_lossy().into_owned(),
                repo_path: None,
                worktree_path: None,
                tier: CacheTier::ExternalAttributed,
            },
        ];

        #[cfg(unix)]
        targets.push(CacheCleanTarget {
            abs_path: via_intermediate_link.to_string_lossy().into_owned(),
            repo_path: Some(repo.to_string_lossy().into_owned()),
            worktree_path: Some(repo.to_string_lossy().into_owned()),
            tier: CacheTier::BuildArtifact,
        });

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let mgr = CacheScanManager::new();
        let registered = vec![repo.to_string_lossy().into_owned()];
        let res = clean_items_core(
            &CleanItemsEnv {
                git: &git,
                scan_manager: &mgr,
                registered_repo_paths: &registered,
                derived_data_root: Some(&dd_root),
                run_cache_root: None,
                sessions: &[],
                watcher_and_app: None,
                locale: AppLocale::En,
            },
            targets,
            None,
            |_| {},
        )
        .await;

        assert_eq!(res.succeeded_count, 1);
        #[cfg(unix)]
        assert_eq!(res.failed_count, 2);
        assert!(!dd_entry.exists());
        assert!(real_src.join("keep/file.rs").exists());
    }
}
