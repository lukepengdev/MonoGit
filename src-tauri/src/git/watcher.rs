use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use super::import::resolve_git_pointer_dirs;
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
    match resolve_git_pointer_dirs(repo_root, false) {
        Some((own, common)) => GitWatchDirs {
            own_git_dir: Some(own),
            common_git_dir: Some(common),
        },
        None => GitWatchDirs {
            own_git_dir: None,
            common_git_dir: None,
        },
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

pub(crate) fn canonicalize_best_effort(path: &Path) -> PathBuf {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return canon;
    }

    let mut normalized = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => normalized.push(p.as_os_str()),
            Component::RootDir => normalized.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    normalized.push(Component::ParentDir.as_os_str());
                }
            }
            Component::Normal(s) => normalized.push(s),
        }
    }

    let mut missing_parts: Vec<std::ffi::OsString> = Vec::new();
    let mut current = normalized.as_path();
    loop {
        if let Ok(canon) = std::fs::canonicalize(current) {
            let mut result = canon;
            for part in missing_parts.into_iter().rev() {
                result.push(part);
            }
            return result;
        }
        let Some(file_name) = current.file_name() else {
            return normalized;
        };
        missing_parts.push(file_name.to_os_string());
        let Some(parent) = current.parent() else {
            return normalized;
        };
        current = parent;
    }
}

enum BulkEmitTarget {
    App(AppHandle),
    #[cfg(test)]
    TestSink(Arc<Mutex<Vec<RepoChangedPayload>>>),
}

/// 批量文件操作（如缓存清理）期间用于静默仓库监听的 RAII 守卫。
/// 释放最后一层守卫时自动恢复监听，并在命中受监听仓库时派发一次工作区刷新事件。
#[must_use]
pub struct BulkWatchGuard {
    counter: Option<Arc<AtomicUsize>>,
    watched_path: Option<Arc<Mutex<Option<String>>>>,
    muted_reported_path: Option<String>,
    emit_target: Option<BulkEmitTarget>,
}

impl Drop for BulkWatchGuard {
    fn drop(&mut self) {
        let Some(counter) = self.counter.take() else {
            return;
        };
        let prev = counter.fetch_sub(1, Ordering::AcqRel);
        if prev != 1 {
            return;
        }
        let Some(muted_path) = self.muted_reported_path.take() else {
            return;
        };
        let still_watched = self
            .watched_path
            .as_ref()
            .and_then(|wp| wp.lock().ok())
            .is_some_and(|guard| guard.as_deref() == Some(muted_path.as_str()));
        if !still_watched {
            return;
        }
        let payload = RepoChangedPayload {
            path: muted_path,
            kind: "cache-clean".to_string(),
            scopes: vec![RepoChangeScope::Worktree],
        };
        match self.emit_target.take() {
            Some(BulkEmitTarget::App(app)) => {
                let _ = app.emit_to(MAIN_WINDOW_LABEL, REPO_CHANGED_EVENT, payload);
            }
            #[cfg(test)]
            Some(BulkEmitTarget::TestSink(sink)) => {
                if let Ok(mut guard) = sink.lock() {
                    guard.push(payload);
                }
            }
            None => {}
        }
    }
}

fn should_skip_notify_for_bulk(
    muted_for_bulk: &AtomicUsize,
    window_visible: &AtomicBool,
    dirty_while_hidden: &AtomicU8,
) -> bool {
    if muted_for_bulk.load(Ordering::Acquire) > 0 {
        if !window_visible.load(Ordering::Acquire) {
            dirty_while_hidden.fetch_or(ScopeMask::WORKTREE.bits(), Ordering::AcqRel);
        }
        return true;
    }
    false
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
    muted_for_bulk: Arc<AtomicUsize>,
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
            muted_for_bulk: Arc::new(AtomicUsize::new(0)),
            watched_path: Arc::new(Mutex::new(None)),
        }
    }

    pub fn suspend_for_bulk_op(&self, app: AppHandle, target_path: &Path) -> BulkWatchGuard {
        self.suspend_for_bulk_op_inner(BulkEmitTarget::App(app), target_path)
    }

    fn suspend_for_bulk_op_inner(
        &self,
        emit_target: BulkEmitTarget,
        target_path: &Path,
    ) -> BulkWatchGuard {
        let canonical_target = canonicalize_best_effort(target_path);
        let matched_reported = self
            .active
            .lock()
            .ok()
            .and_then(|guard| {
                guard.as_ref().and_then(|active| {
                    let overlaps = canonical_target.starts_with(&active.canonical_root)
                        || active.canonical_root.starts_with(&canonical_target);
                    overlaps.then(|| active.reported_path.clone())
                })
            });

        let Some(reported_path) = matched_reported else {
            return BulkWatchGuard {
                counter: None,
                watched_path: None,
                muted_reported_path: None,
                emit_target: None,
            };
        };

        self.muted_for_bulk.fetch_add(1, Ordering::AcqRel);
        BulkWatchGuard {
            counter: Some(Arc::clone(&self.muted_for_bulk)),
            watched_path: Some(Arc::clone(&self.watched_path)),
            muted_reported_path: Some(reported_path),
            emit_target: Some(emit_target),
        }
    }

    #[cfg(test)]
    pub(crate) fn bulk_mute_count(&self) -> usize {
        self.muted_for_bulk.load(Ordering::Acquire)
    }

    #[cfg(test)]
    pub(crate) fn set_watched_root_for_test(
        &self,
        canonical_root: PathBuf,
        reported_path: String,
    ) {
        if let Ok(mut wp) = self.watched_path.lock() {
            *wp = Some(reported_path.clone());
        }
        if let Ok(mut active) = self.active.lock() {
            *active = Some(ActiveWatch {
                canonical_root,
                reported_path,
                watcher: None,
                coalescer: CoalescerHandle {
                    state: Arc::new((Mutex::new(PendingBatch::default()), Condvar::new())),
                    thread: None,
                },
            });
        }
    }

    #[cfg(test)]
    pub(crate) fn suspend_for_bulk_op_for_test(
        &self,
        sink: Arc<Mutex<Vec<RepoChangedPayload>>>,
        target_path: &Path,
    ) -> BulkWatchGuard {
        self.suspend_for_bulk_op_inner(BulkEmitTarget::TestSink(sink), target_path)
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
        let muted_for_cb = Arc::clone(&self.muted_for_bulk);

        let mut watcher =
            notify::recommended_watcher(move |res: notify::Result<Event>| {
                if let Ok(event) = res {
                    if matches!(event.kind, EventKind::Access(_)) && !event.need_rescan() {
                        return;
                    }
                    if should_skip_notify_for_bulk(
                        &muted_for_cb,
                        &visible_for_cb,
                        &hidden_dirty_for_cb,
                    ) {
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

    #[test]
    fn suspend_for_bulk_op_refcounts_and_emits_cache_clean_on_final_drop() {
        let dir = tempfile::tempdir().unwrap();
        let repo_root = dir.path().join("repo");
        let target_a = repo_root.join("target");
        let target_b = repo_root.join("node_modules");
        std::fs::create_dir_all(&target_a).unwrap();
        std::fs::create_dir_all(&target_b).unwrap();

        let canonical_root = std::fs::canonicalize(&repo_root).unwrap();
        let reported_path = repo_root.to_string_lossy().into_owned();

        let watcher = RepoWatcher::new();
        watcher.set_watched_root_for_test(canonical_root, reported_path.clone());
        let sink = Arc::new(Mutex::new(Vec::new()));

        assert_eq!(watcher.bulk_mute_count(), 0);
        assert!(!should_skip_notify_for_bulk(
            &watcher.muted_for_bulk,
            &watcher.window_visible,
            &watcher.dirty_while_hidden
        ));

        let guard1 = watcher.suspend_for_bulk_op_for_test(Arc::clone(&sink), &target_a);
        assert_eq!(watcher.bulk_mute_count(), 1);
        assert!(should_skip_notify_for_bulk(
            &watcher.muted_for_bulk,
            &watcher.window_visible,
            &watcher.dirty_while_hidden
        ));

        let guard2 = watcher.suspend_for_bulk_op_for_test(Arc::clone(&sink), &target_b);
        assert_eq!(watcher.bulk_mute_count(), 2);

        drop(guard1);
        assert_eq!(watcher.bulk_mute_count(), 1);
        assert!(sink.lock().unwrap().is_empty());

        drop(guard2);
        assert_eq!(watcher.bulk_mute_count(), 0);
        assert!(!should_skip_notify_for_bulk(
            &watcher.muted_for_bulk,
            &watcher.window_visible,
            &watcher.dirty_while_hidden
        ));

        let events = sink.lock().unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].path, reported_path);
        assert_eq!(events[0].kind, "cache-clean");
        assert_eq!(events[0].scopes, vec![RepoChangeScope::Worktree]);
    }

    #[test]
    fn suspend_for_bulk_op_isolates_non_matching_paths_and_restores_on_panic() {
        let dir = tempfile::tempdir().unwrap();
        let watched_repo = dir.path().join("watched");
        let other_repo = dir.path().join("other");
        std::fs::create_dir_all(&watched_repo).unwrap();
        std::fs::create_dir_all(&other_repo).unwrap();

        let canonical_root = std::fs::canonicalize(&watched_repo).unwrap();
        let reported_path = watched_repo.to_string_lossy().into_owned();

        let watcher = RepoWatcher::new();
        watcher.set_watched_root_for_test(canonical_root.clone(), reported_path);
        let sink = Arc::new(Mutex::new(Vec::new()));

        // 非匹配路径不应开启静默，也不应触发事件
        let unrelated_guard =
            watcher.suspend_for_bulk_op_for_test(Arc::clone(&sink), &other_repo.join("target"));
        assert_eq!(watcher.bulk_mute_count(), 0);
        drop(unrelated_guard);
        assert_eq!(watcher.bulk_mute_count(), 0);
        assert!(sink.lock().unwrap().is_empty());

        // 反向包含（target 为已删除子路径或父级路径）与 RAII unwind 恢复
        let deleted_child = watched_repo.join("dist");
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = watcher.suspend_for_bulk_op_for_test(Arc::clone(&sink), &deleted_child);
            assert_eq!(watcher.bulk_mute_count(), 1);
            panic!("simulated panic");
        }));
        assert!(res.is_err());
        assert_eq!(watcher.bulk_mute_count(), 0);
        assert_eq!(sink.lock().unwrap().len(), 1);

        // macOS /var vs /private/var 等符号链接路径规范化兼容
        #[cfg(unix)]
        {
            let link_parent = dir.path().join("symlink-parent");
            std::os::unix::fs::symlink(&watched_repo, &link_parent).unwrap();
            let guard = watcher
                .suspend_for_bulk_op_for_test(Arc::clone(&sink), &link_parent.join("target"));
            assert_eq!(watcher.bulk_mute_count(), 1);
            drop(guard);
            assert_eq!(watcher.bulk_mute_count(), 0);
            assert_eq!(sink.lock().unwrap().len(), 2);
        }
    }
}
