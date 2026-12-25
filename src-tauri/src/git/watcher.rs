use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::i18n::{pick, AppLocale};
use crate::tray::MAIN_WINDOW_LABEL;

pub const REPO_CHANGED_EVENT: &str = "monogit://repo-changed";

const REFS_DEBOUNCE: Duration = Duration::from_millis(80);
const REFS_MAX_WAIT: Duration = Duration::from_millis(200);
const INDEX_CONFIG_DEBOUNCE: Duration = Duration::from_millis(140);
const INDEX_CONFIG_MAX_WAIT: Duration = Duration::from_millis(350);
const WORKTREE_DEBOUNCE: Duration = Duration::from_millis(280);
const WORKTREE_MAX_WAIT: Duration = Duration::from_millis(700);
const UNFOCUSED_VISIBLE_REFS_DEBOUNCE: Duration = Duration::from_millis(100);
const UNFOCUSED_VISIBLE_REFS_MAX_WAIT: Duration = Duration::from_millis(250);
const UNFOCUSED_VISIBLE_WORKTREE_DEBOUNCE: Duration = Duration::from_millis(1000);
const UNFOCUSED_VISIBLE_WORKTREE_MAX_WAIT: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RepoChangeScope {
    Worktree,
    Index,
    Refs,
    Config,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ScopeMask(u8);

impl ScopeMask {
    pub const NONE: Self = Self(0);
    pub const WORKTREE: Self = Self(1 << 0);
    pub const INDEX: Self = Self(1 << 1);
    pub const REFS: Self = Self(1 << 2);
    pub const CONFIG: Self = Self(1 << 3);
    pub const ALL: Self = Self(Self::WORKTREE.0 | Self::INDEX.0 | Self::REFS.0 | Self::CONFIG.0);

    pub const fn from_bits(bits: u8) -> Self {
        Self(bits & Self::ALL.0)
    }

    pub const fn bits(self) -> u8 {
        self.0
    }

    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }

    pub const fn contains(self, other: Self) -> bool {
        (self.0 & other.0) == other.0
    }

    pub const fn union(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }

    pub fn to_scopes(self) -> Vec<RepoChangeScope> {
        let mut scopes = Vec::with_capacity(4);
        if self.contains(Self::WORKTREE) {
            scopes.push(RepoChangeScope::Worktree);
        }
        if self.contains(Self::INDEX) {
            scopes.push(RepoChangeScope::Index);
        }
        if self.contains(Self::REFS) {
            scopes.push(RepoChangeScope::Refs);
        }
        if self.contains(Self::CONFIG) {
            scopes.push(RepoChangeScope::Config);
        }
        scopes
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoChangedPayload {
    pub path: String,
    pub kind: String,
    pub scopes: Vec<RepoChangeScope>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitWatchDirs {
    pub own_git_dir: Option<PathBuf>,
    pub common_git_dir: Option<PathBuf>,
}

/// 纯文件系统解析仓库自身的 Git 目录（`own_git_dir`）与公共 Git 目录（`common_git_dir`），
/// 零子进程开销，用于支持 Linked Worktree 监听与同仓后台去重。
pub fn resolve_git_watch_dirs(repo_root: &Path) -> GitWatchDirs {
    let dot_git = repo_root.join(".git");
    let Ok(meta) = std::fs::symlink_metadata(&dot_git) else {
        return GitWatchDirs {
            own_git_dir: None,
            common_git_dir: None,
        };
    };

    if meta.is_dir() {
        let canonical = std::fs::canonicalize(&dot_git).unwrap_or(dot_git);
        return GitWatchDirs {
            own_git_dir: Some(canonical.clone()),
            common_git_dir: Some(canonical),
        };
    }

    if !meta.is_file() {
        return GitWatchDirs {
            own_git_dir: None,
            common_git_dir: None,
        };
    }

    let Ok(content) = std::fs::read_to_string(&dot_git) else {
        return GitWatchDirs {
            own_git_dir: None,
            common_git_dir: None,
        };
    };

    let Some(raw_gitdir) = content
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .and_then(|line| line.strip_prefix("gitdir:"))
        .map(str::trim)
        .filter(|path| !path.is_empty())
    else {
        return GitWatchDirs {
            own_git_dir: None,
            common_git_dir: None,
        };
    };

    let gitdir_path = Path::new(raw_gitdir);
    let resolved_own = if gitdir_path.is_absolute() {
        gitdir_path.to_path_buf()
    } else {
        repo_root.join(gitdir_path)
    };
    let own = std::fs::canonicalize(&resolved_own).unwrap_or(resolved_own);

    let commondir_file = own.join("commondir");
    let common = if let Ok(raw_common) = std::fs::read_to_string(&commondir_file) {
        let trimmed = raw_common.trim();
        if trimmed.is_empty() {
            own.clone()
        } else {
            let common_rel = Path::new(trimmed);
            let joined = if common_rel.is_absolute() {
                common_rel.to_path_buf()
            } else {
                own.join(common_rel)
            };
            std::fs::canonicalize(&joined).unwrap_or(joined)
        }
    } else {
        own.clone()
    };

    GitWatchDirs {
        own_git_dir: Some(own),
        common_git_dir: Some(common),
    }
}

#[derive(Default)]
struct PendingBatch {
    mask: ScopeMask,
    rescan: bool,
    first_at: Option<Instant>,
    last_at: Option<Instant>,
    flush_now: bool,
    shutdown: bool,
}

struct CoalescerHandle {
    state: Arc<(Mutex<PendingBatch>, Condvar)>,
    thread: Option<JoinHandle<()>>,
}

impl CoalescerHandle {
    fn wake_flush_now(&self) {
        let (lock, cvar) = &*self.state;
        if let Ok(mut pending) = lock.lock() {
            if !pending.mask.is_empty() || pending.rescan {
                pending.flush_now = true;
                cvar.notify_one();
            }
        }
    }

    fn shutdown(&mut self) {
        let (lock, cvar) = &*self.state;
        if let Ok(mut pending) = lock.lock() {
            pending.shutdown = true;
            cvar.notify_one();
        }
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

struct ActiveWatch {
    canonical_root: PathBuf,
    reported_path: String,
    watcher: Option<RecommendedWatcher>,
    coalescer: CoalescerHandle,
}

impl Drop for ActiveWatch {
    fn drop(&mut self) {
        // 先停止底层文件系统流，再关闭合并线程，避免回调继续向已关闭的通道写入。
        self.watcher = None;
        self.coalescer.shutdown();
    }
}

/// 仓库文件系统监听器：
/// - 前置路径过滤与语义作用域分级（`worktree` / `index` / `refs` / `config`）
/// - 分级防抖 + 上限等待时间（`refs` 快速通道 ~80ms，普通文件 ~280ms）
/// - 主窗口可见但未聚焦（分屏）时保留即时引用刷新并降频合并普通文件变更；隐藏/最小化时挂起并在恢复时补刷
/// - 兼容 Linked Worktree：额外监听 `common_git_dir` 并屏蔽同仓库其他工作树的 `index` 噪声
pub struct RepoWatcher {
    active: Mutex<Option<ActiveWatch>>,
    window_focused: Arc<AtomicBool>,
    window_visible: Arc<AtomicBool>,
    dirty_while_hidden: Arc<AtomicU8>,
    watched_path: Arc<Mutex<Option<String>>>,
}

impl Default for RepoWatcher {
    fn default() -> Self {
        Self::new()
    }
}

impl RepoWatcher {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(None),
            window_focused: Arc::new(AtomicBool::new(true)),
            window_visible: Arc::new(AtomicBool::new(true)),
            dirty_while_hidden: Arc::new(AtomicU8::new(0)),
            watched_path: Arc::new(Mutex::new(None)),
        }
    }

    pub fn start(
        &self,
        app: AppHandle,
        repo_path: &Path,
        locale: AppLocale,
    ) -> Result<(), String> {
        let reported_path = repo_path.to_string_lossy().into_owned();
        let canonical_root = std::fs::canonicalize(repo_path).map_err(|err| match locale {
            AppLocale::ZhCn => format!("解析监听仓库路径失败: {err}"),
            AppLocale::En => format!("Failed to resolve repository watch path: {err}"),
        })?;

        let mut active_guard = self.active.lock().map_err(|_| {
            pick(locale, "监听状态锁异常", "File watcher lock poisoned").to_string()
        })?;

        if let Some(current) = active_guard.as_ref() {
            if current.canonical_root == canonical_root && current.reported_path == reported_path
            {
                return Ok(());
            }
        }

        // 先停止旧监听并清理隐藏期脏标记
        *active_guard = None;
        self.dirty_while_hidden.store(0, Ordering::Release);

        if let Ok(mut path_guard) = self.watched_path.lock() {
            *path_guard = Some(reported_path.clone());
        }

        let watch_dirs = resolve_git_watch_dirs(&canonical_root);
        let coalescer_state = Arc::new((Mutex::new(PendingBatch::default()), Condvar::new()));

        let thread_state = Arc::clone(&coalescer_state);
        let focused_for_thread = Arc::clone(&self.window_focused);
        let visible_for_thread = Arc::clone(&self.window_visible);
        let hidden_dirty_for_thread = Arc::clone(&self.dirty_while_hidden);
        let app_for_thread = app.clone();
        let path_for_thread = reported_path.clone();

        let thread = std::thread::Builder::new()
            .name("monogit-watch-coalescer".to_string())
            .spawn(move || {
                run_coalescer_loop(
                    thread_state,
                    focused_for_thread,
                    visible_for_thread,
                    hidden_dirty_for_thread,
                    app_for_thread,
                    path_for_thread,
                );
            })
            .map_err(|err| match locale {
                AppLocale::ZhCn => format!("启动监听合并线程失败: {err}"),
                AppLocale::En => format!("Failed to start watcher coalescer thread: {err}"),
            })?;

        let canonical_for_cb = canonical_root.clone();
        let own_for_cb = watch_dirs.own_git_dir.clone();
        let common_for_cb = watch_dirs.common_git_dir.clone();
        let cb_state = Arc::clone(&coalescer_state);
        let visible_for_cb = Arc::clone(&self.window_visible);
        let hidden_dirty_for_cb = Arc::clone(&self.dirty_while_hidden);

        let mut watcher =
            notify::recommended_watcher(move |res: notify::Result<Event>| {
                if let Ok(event) = res {
                    if matches!(event.kind, EventKind::Access(_)) && !event.need_rescan() {
                        return;
                    }

                    let mut mask = ScopeMask::NONE;
                    let rescan = event.need_rescan();
                    if rescan {
                        mask = ScopeMask::ALL;
                    } else {
                        for path in &event.paths {
                            mask = mask.union(classify_repo_event(
                                &canonical_for_cb,
                                own_for_cb.as_deref(),
                                common_for_cb.as_deref(),
                                path,
                            ));
                        }
                    }

                    if mask.is_empty() {
                        return;
                    }

                    if !visible_for_cb.load(Ordering::Acquire) {
                        hidden_dirty_for_cb.fetch_or(mask.bits(), Ordering::AcqRel);
                        return;
                    }

                    let now = Instant::now();
                    let (lock, cvar) = &*cb_state;
                    if let Ok(mut pending) = lock.lock() {
                        pending.mask = pending.mask.union(mask);
                        pending.rescan |= rescan;
                        if pending.first_at.is_none() {
                            pending.first_at = Some(now);
                        }
                        pending.last_at = Some(now);
                        cvar.notify_one();
                    }
                }
            })
            .map_err(|err| match locale {
                AppLocale::ZhCn => format!("启动文件监听失败: {err}"),
                AppLocale::En => format!("Failed to start file watcher: {err}"),
            })?;

        if let Err(err) = watcher.watch(&canonical_root, RecursiveMode::Recursive) {
            let mut handle = CoalescerHandle {
                state: coalescer_state,
                thread: Some(thread),
            };
            handle.shutdown();
            return Err(match locale {
                AppLocale::ZhCn => format!("注册仓库监听目录失败: {err}"),
                AppLocale::En => format!("Failed to watch repository directory: {err}"),
            });
        }

        if let Some(common_dir) = watch_dirs.common_git_dir.as_ref() {
            if !common_dir.starts_with(&canonical_root) && common_dir.exists() {
                let _ = watcher.watch(common_dir, RecursiveMode::Recursive);
            }
        }
        if let Some(own_dir) = watch_dirs.own_git_dir.as_ref() {
            let covered_by_common = watch_dirs
                .common_git_dir
                .as_ref()
                .is_some_and(|common| own_dir.starts_with(common));
            if !own_dir.starts_with(&canonical_root) && !covered_by_common && own_dir.exists() {
                let _ = watcher.watch(own_dir, RecursiveMode::Recursive);
            }
        }

        *active_guard = Some(ActiveWatch {
            canonical_root,
            reported_path,
            watcher: Some(watcher),
            coalescer: CoalescerHandle {
                state: coalescer_state,
                thread: Some(thread),
            },
        });

        Ok(())
    }

    pub fn stop(&self) {
        if let Ok(mut active_guard) = self.active.lock() {
            *active_guard = None;
        }
        if let Ok(mut path_guard) = self.watched_path.lock() {
            *path_guard = None;
        }
        self.dirty_while_hidden.store(0, Ordering::Release);
    }

    pub fn set_window_focused(&self, app: &AppHandle, focused: bool) {
        self.window_focused.store(focused, Ordering::Release);
        if focused {
            self.window_visible.store(true, Ordering::Release);
            self.flush_hidden_dirty(app, "focus-flush");
            if let Ok(active_guard) = self.active.lock() {
                if let Some(active) = active_guard.as_ref() {
                    active.coalescer.wake_flush_now();
                }
            }
        }
    }

    pub fn set_window_visible(&self, app: &AppHandle, visible: bool) {
        self.window_visible.store(visible, Ordering::Release);
        if !visible {
            self.window_focused.store(false, Ordering::Release);
        } else {
            self.flush_hidden_dirty(app, "visibility-flush");
            if let Ok(active_guard) = self.active.lock() {
                if let Some(active) = active_guard.as_ref() {
                    if self.window_focused.load(Ordering::Acquire) {
                        active.coalescer.wake_flush_now();
                    }
                }
            }
        }
    }

    fn flush_hidden_dirty(&self, app: &AppHandle, kind: &str) {
        let bits = self.dirty_while_hidden.swap(0, Ordering::AcqRel);
        let mask = ScopeMask::from_bits(bits);
        if mask.is_empty() {
            return;
        }
        let watched = self
            .watched_path
            .lock()
            .ok()
            .and_then(|guard| guard.clone());
        if let Some(path) = watched {
            let _ = app.emit_to(
                MAIN_WINDOW_LABEL,
                REPO_CHANGED_EVENT,
                RepoChangedPayload {
                    path,
                    kind: kind.to_string(),
                    scopes: mask.to_scopes(),
                },
            );
        }
    }
}

fn compute_window_delays(mask: ScopeMask, focused: bool) -> (Duration, Duration) {
    if mask.contains(ScopeMask::REFS) {
        if focused {
            (REFS_DEBOUNCE, REFS_MAX_WAIT)
        } else {
            (UNFOCUSED_VISIBLE_REFS_DEBOUNCE, UNFOCUSED_VISIBLE_REFS_MAX_WAIT)
        }
    } else if !focused {
        (
            UNFOCUSED_VISIBLE_WORKTREE_DEBOUNCE,
            UNFOCUSED_VISIBLE_WORKTREE_MAX_WAIT,
        )
    } else if mask.contains(ScopeMask::INDEX) || mask.contains(ScopeMask::CONFIG) {
        (INDEX_CONFIG_DEBOUNCE, INDEX_CONFIG_MAX_WAIT)
    } else {
        (WORKTREE_DEBOUNCE, WORKTREE_MAX_WAIT)
    }
}

fn run_coalescer_loop(
    state: Arc<(Mutex<PendingBatch>, Condvar)>,
    focused_flag: Arc<AtomicBool>,
    visible_flag: Arc<AtomicBool>,
    hidden_dirty_flag: Arc<AtomicU8>,
    app: AppHandle,
    reported_path: String,
) {
    let (lock, cvar) = &*state;
    let Ok(mut pending) = lock.lock() else {
        return;
    };

    loop {
        if pending.shutdown {
            break;
        }

        if pending.mask.is_empty() && !pending.rescan {
            pending = match cvar.wait(pending) {
                Ok(guard) => guard,
                Err(_) => break,
            };
            continue;
        }

        let focused = focused_flag.load(Ordering::Acquire);
        let (debounce, max_wait) = compute_window_delays(pending.mask, focused);
        let now = Instant::now();
        let first_at = pending.first_at.unwrap_or(now);
        let last_at = pending.last_at.unwrap_or(now);
        let deadline = (last_at + debounce).min(first_at + max_wait);

        if !pending.flush_now && now < deadline {
            let wait_for = deadline.saturating_duration_since(now);
            let (guard, _) = match cvar.wait_timeout(pending, wait_for) {
                Ok(res) => res,
                Err(_) => break,
            };
            pending = guard;
            continue;
        }

        let mask = pending.mask;
        let rescan = pending.rescan;
        pending.mask = ScopeMask::NONE;
        pending.rescan = false;
        pending.first_at = None;
        pending.last_at = None;
        pending.flush_now = false;

        if !visible_flag.load(Ordering::Acquire) {
            hidden_dirty_flag.fetch_or(mask.bits(), Ordering::AcqRel);
            continue;
        }

        drop(pending);

        let _ = app.emit_to(
            MAIN_WINDOW_LABEL,
            REPO_CHANGED_EVENT,
            RepoChangedPayload {
                path: reported_path.clone(),
                kind: if rescan {
                    "rescan".to_string()
                } else {
                    "fs".to_string()
                },
                scopes: mask.to_scopes(),
            },
        );

        pending = match lock.lock() {
            Ok(guard) => guard,
            Err(_) => break,
        };
    }
}

fn classify_git_dir_rel(
    rel: &Path,
    is_common_root: bool,
    own_git_dir: Option<&Path>,
    common_git_dir: Option<&Path>,
    event_path: &Path,
) -> ScopeMask {
    if rel
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.ends_with(".lock"))
    {
        return ScopeMask::NONE;
    }

    let mut comps = rel.components().filter_map(|c| match c {
        Component::Normal(s) => s.to_str(),
        _ => None,
    });
    let Some(first) = comps.next() else {
        return ScopeMask::NONE;
    };

    match first {
        "config" if comps.next().is_none() => ScopeMask::CONFIG,
        "packed-refs" | "HEAD" | "FETCH_HEAD" | "MERGE_HEAD" | "REBASE_HEAD"
        | "CHERRY_PICK_HEAD" | "REVERT_HEAD" | "ORIG_HEAD" | "MERGE_MSG" | "SQUASH_MSG"
            if comps.next().is_none() =>
        {
            ScopeMask::REFS
        }
        "refs" | "rebase-merge" | "rebase-apply" => ScopeMask::REFS,
        "index" if comps.next().is_none() => {
            if is_common_root
                && own_git_dir.is_some_and(|own| common_git_dir.is_some_and(|c| own != c))
            {
                ScopeMask::NONE
            } else {
                ScopeMask::INDEX
            }
        }
        "worktrees" => {
            let Some(_wt_name) = comps.next() else {
                return ScopeMask::NONE;
            };
            let Some(entry) = comps.next() else {
                return ScopeMask::REFS;
            };
            match entry {
                "HEAD" | "MERGE_HEAD" | "REBASE_HEAD" | "CHERRY_PICK_HEAD" | "REVERT_HEAD"
                | "ORIG_HEAD" | "gitdir" | "locked"
                    if comps.next().is_none() =>
                {
                    ScopeMask::REFS
                }
                "rebase-merge" | "rebase-apply" => ScopeMask::REFS,
                "index" if comps.next().is_none() => {
                    if own_git_dir.is_some_and(|own| event_path.parent() == Some(own)) {
                        ScopeMask::INDEX
                    } else {
                        ScopeMask::NONE
                    }
                }
                _ => ScopeMask::NONE,
            }
        }
        _ => ScopeMask::NONE,
    }
}

/// 将文件系统路径事件在前置过滤阶段分类为精确的变更作用域掩码。
pub fn classify_repo_event(
    repo_root: &Path,
    own_git_dir: Option<&Path>,
    common_git_dir: Option<&Path>,
    event_path: &Path,
) -> ScopeMask {
    if event_path
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.ends_with(".lock"))
    {
        return ScopeMask::NONE;
    }

    let dot_git = repo_root.join(".git");
    if event_path == dot_git
        || common_git_dir.is_some_and(|common| event_path == common)
        || own_git_dir.is_some_and(|own| event_path == own)
    {
        return ScopeMask::REFS.union(ScopeMask::CONFIG);
    }

    if let Some(common) = common_git_dir {
        if let Ok(rel) = event_path.strip_prefix(common) {
            return classify_git_dir_rel(rel, true, own_git_dir, common_git_dir, event_path);
        }
    }

    if let Some(own) = own_git_dir {
        if let Ok(rel) = event_path.strip_prefix(own) {
            return classify_git_dir_rel(rel, false, own_git_dir, common_git_dir, event_path);
        }
    }

    if let Ok(rel) = event_path.strip_prefix(&dot_git) {
        return classify_git_dir_rel(rel, true, own_git_dir, common_git_dir, event_path);
    }

    let Ok(rel) = event_path.strip_prefix(repo_root) else {
        return ScopeMask::WORKTREE;
    };

    if rel.as_os_str().is_empty() {
        return ScopeMask::NONE;
    }

    let file_name = rel
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    if file_name == ".DS_Store"
        || file_name.ends_with(".swp")
        || file_name.ends_with(".swo")
        || file_name.ends_with('~')
        || file_name.starts_with(".#")
    {
        return ScopeMask::NONE;
    }

    let comp_strs: Vec<&str> = rel
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect();

    if comp_strs.contains(&"node_modules") {
        return ScopeMask::NONE;
    }

    for win in comp_strs.windows(2) {
        if win[0] == "target"
            && matches!(win[1], "debug" | "release" | "doc" | "tmp" | "flycheck")
        {
            return ScopeMask::NONE;
        }
    }

    ScopeMask::WORKTREE
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_git_metadata_locks_and_noisy_build_artifacts() {
        let root = Path::new("/tmp/monogit-demo");

        // 应放行的变更路径与作用域分类
        assert_eq!(
            classify_repo_event(root, None, None, &root.join("src/App.tsx")),
            ScopeMask::WORKTREE
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".git/config")),
            ScopeMask::CONFIG
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".git/index")),
            ScopeMask::INDEX
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".git/HEAD")),
            ScopeMask::REFS
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".git/refs/heads/main")),
            ScopeMask::REFS
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".git/MERGE_HEAD")),
            ScopeMask::REFS
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".git/REVERT_HEAD")),
            ScopeMask::REFS
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".git/FETCH_HEAD")),
            ScopeMask::REFS
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".git/rebase-merge/msgnum")),
            ScopeMask::REFS
        );

        // 应屏蔽的噪声路径
        assert_eq!(
            classify_repo_event(root, None, None, root),
            ScopeMask::NONE
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".git/objects/ab/123456")),
            ScopeMask::NONE
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".git/logs/HEAD")),
            ScopeMask::NONE
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".git/index.lock")),
            ScopeMask::NONE
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".git/refs/heads/main.lock")),
            ScopeMask::NONE
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".git/COMMIT_EDITMSG")),
            ScopeMask::NONE
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join(".DS_Store")),
            ScopeMask::NONE
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join("src/.App.tsx.swp")),
            ScopeMask::NONE
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join("src/.#App.tsx")),
            ScopeMask::NONE
        );
        assert_eq!(
            classify_repo_event(root, None, None, &root.join("node_modules/vite/dist/index.js")),
            ScopeMask::NONE
        );
        assert_eq!(
            classify_repo_event(
                root,
                None,
                None,
                &root.join("src-tauri/target/debug/deps/app.d")
            ),
            ScopeMask::NONE
        );
    }

    #[test]
    fn resolves_normal_and_linked_worktree_git_dirs_and_filters_sibling_index_noise() {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("main");
        let wt_a = dir.path().join("wt-a");
        let wt_a_git = main.join(".git/worktrees/wt-a");
        let wt_b_git = main.join(".git/worktrees/wt-b");
        std::fs::create_dir_all(main.join(".git/refs/heads")).unwrap();
        std::fs::create_dir_all(&wt_a_git).unwrap();
        std::fs::create_dir_all(&wt_b_git).unwrap();
        std::fs::create_dir_all(&wt_a).unwrap();
        std::fs::write(wt_a_git.join("commondir"), "../..\n").unwrap();
        std::fs::write(
            wt_a.join(".git"),
            format!("gitdir: {}\n", wt_a_git.display()),
        )
        .unwrap();

        let main_dirs = resolve_git_watch_dirs(&main);
        let canon_main_git = std::fs::canonicalize(main.join(".git")).unwrap();
        assert_eq!(main_dirs.own_git_dir.as_ref(), Some(&canon_main_git));
        assert_eq!(main_dirs.common_git_dir.as_ref(), Some(&canon_main_git));

        let wt_dirs = resolve_git_watch_dirs(&wt_a);
        let canon_wt_a_git = std::fs::canonicalize(&wt_a_git).unwrap();
        assert_eq!(wt_dirs.own_git_dir.as_ref(), Some(&canon_wt_a_git));
        assert_eq!(wt_dirs.common_git_dir.as_ref(), Some(&canon_main_git));

        let wt_root = std::fs::canonicalize(&wt_a).unwrap();
        let own = wt_dirs.own_git_dir.as_deref();
        let common = wt_dirs.common_git_dir.as_deref();

        // 附属工作树：自身 index 与共享 refs/config/其他 worktree HEAD 生效；主仓及兄弟 index 屏蔽
        assert_eq!(
            classify_repo_event(&wt_root, own, common, &canon_wt_a_git.join("index")),
            ScopeMask::INDEX
        );
        assert_eq!(
            classify_repo_event(&wt_root, own, common, &canon_main_git.join("index")),
            ScopeMask::NONE
        );
        assert_eq!(
            classify_repo_event(
                &wt_root,
                own,
                common,
                &canon_main_git.join("worktrees/wt-b/index")
            ),
            ScopeMask::NONE
        );
        assert_eq!(
            classify_repo_event(
                &wt_root,
                own,
                common,
                &canon_main_git.join("worktrees/wt-b/HEAD")
            ),
            ScopeMask::REFS
        );
        assert_eq!(
            classify_repo_event(&wt_root, own, common, &canon_main_git.join("refs/heads/main")),
            ScopeMask::REFS
        );
        assert_eq!(
            classify_repo_event(&wt_root, own, common, &canon_main_git.join("config")),
            ScopeMask::CONFIG
        );
    }

    #[test]
    fn scope_mask_serializes_in_deterministic_order_and_computes_tiered_delays() {
        let mask = ScopeMask::CONFIG
            .union(ScopeMask::WORKTREE)
            .union(ScopeMask::REFS);
        assert_eq!(
            mask.to_scopes(),
            vec![
                RepoChangeScope::Worktree,
                RepoChangeScope::Refs,
                RepoChangeScope::Config
            ]
        );
        assert_eq!(
            compute_window_delays(mask, true),
            (REFS_DEBOUNCE, REFS_MAX_WAIT)
        );
        assert_eq!(
            compute_window_delays(mask, false),
            (UNFOCUSED_VISIBLE_REFS_DEBOUNCE, UNFOCUSED_VISIBLE_REFS_MAX_WAIT)
        );
        assert_eq!(
            compute_window_delays(ScopeMask::WORKTREE, false),
            (
                UNFOCUSED_VISIBLE_WORKTREE_DEBOUNCE,
                UNFOCUSED_VISIBLE_WORKTREE_MAX_WAIT
            )
        );
    }
}
