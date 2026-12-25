use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::Notify;

use crate::db::Database;
use crate::git::watcher::resolve_git_watch_dirs;
use crate::git::GitService;
use crate::tray::MAIN_WINDOW_LABEL;

pub const AUTO_FETCH_UPDATED_EVENT: &str = "monogit://auto-fetch-updated";
pub const KEY_AUTO_FETCH_INTERVAL_MINS: &str = "monogit.git.autoFetchIntervalMinutes";
pub const DEFAULT_AUTO_FETCH_INTERVAL_MINS: u64 = 3;

const INITIAL_GRACE_DELAY: Duration = Duration::from_secs(6);
const TARGET_CHANGE_GRACE_DELAY: Duration = Duration::from_secs(1);
const RESUME_GRACE_DELAY: Duration = Duration::from_secs(2);
const MAX_CONCURRENCY: usize = 2;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoFetchUpdatedPayload {
    pub changed_paths: Vec<String>,
    pub fetched_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeduplicatedFetchTarget {
    pub repo_path: PathBuf,
    pub common_key: PathBuf,
    pub reported_paths: Vec<String>,
}

/// 解析后台自动获取间隔（分钟）：仅接受 `0 / 1 / 3 / 5 / 10`，其余回退默认值 `3`。
pub fn parse_interval_minutes(raw: Option<&str>) -> u64 {
    match raw.map(str::trim) {
        Some("0") => 0,
        Some("1") => 1,
        Some("3") => 3,
        Some("5") => 5,
        Some("10") => 10,
        _ => DEFAULT_AUTO_FETCH_INTERVAL_MINS,
    }
}

/// 按公共 Git 目录（`common_git_dir`）对激活仓库与已打开标签路径去重：
/// - 激活仓库优先排在最前
/// - 同一仓库的主目录与附属 Worktree 仅执行一次 `fetch`，但保留所有关联路径用于前端精确刷新
pub fn deduplicate_fetch_targets(
    active_path: Option<&str>,
    open_paths: &[String],
) -> Vec<DeduplicatedFetchTarget> {
    let mut index_by_common: HashMap<PathBuf, usize> = HashMap::new();
    let mut targets: Vec<DeduplicatedFetchTarget> = Vec::new();

    for raw in active_path
        .into_iter()
        .chain(open_paths.iter().map(String::as_str))
    {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let repo_path = PathBuf::from(trimmed);
        let common_key = resolve_git_watch_dirs(&repo_path)
            .common_git_dir
            .unwrap_or_else(|| {
                std::fs::canonicalize(&repo_path).unwrap_or_else(|_| repo_path.clone())
            });

        if let Some(&idx) = index_by_common.get(&common_key) {
            if !targets[idx].reported_paths.iter().any(|p| p == trimmed) {
                targets[idx].reported_paths.push(trimmed.to_string());
            }
            continue;
        }

        index_by_common.insert(common_key.clone(), targets.len());
        targets.push(DeduplicatedFetchTarget {
            repo_path,
            common_key,
            reported_paths: vec![trimmed.to_string()],
        });
    }

    targets
}

#[derive(Default)]
struct AutoFetchTargetsState {
    active_path: Option<String>,
    open_paths: Vec<String>,
    last_fetched: HashMap<PathBuf, Instant>,
    next_earliest: Option<Instant>,
    has_ever_set_targets: bool,
}

struct AutoFetchInner {
    interval_mins: AtomicU64,
    window_visible: AtomicBool,
    paused: AtomicBool,
    stopped: AtomicBool,
    started: AtomicBool,
    state: Mutex<AutoFetchTargetsState>,
    notify: Notify,
}

/// 后台静默自动 Fetch 调度器：
/// - 默认每 3 分钟检查已打开标签与当前仓库的远端更新（受设置开关控制）
/// - 窗口隐藏/最小化或前台正在执行 Git 操作时自动暂停，避免抢锁与无效唤醒
/// - 仅在远端引用实际发生变化时向前端发送 `monogit://auto-fetch-updated`
pub struct AutoFetchManager {
    inner: Arc<AutoFetchInner>,
}

impl Default for AutoFetchManager {
    fn default() -> Self {
        Self::new(DEFAULT_AUTO_FETCH_INTERVAL_MINS)
    }
}

impl AutoFetchManager {
    pub fn new(initial_interval_mins: u64) -> Self {
        Self {
            inner: Arc::new(AutoFetchInner {
                interval_mins: AtomicU64::new(initial_interval_mins),
                window_visible: AtomicBool::new(true),
                paused: AtomicBool::new(false),
                stopped: AtomicBool::new(false),
                started: AtomicBool::new(false),
                state: Mutex::new(AutoFetchTargetsState::default()),
                notify: Notify::new(),
            }),
        }
    }

    pub fn from_db(db: &Database) -> Self {
        let raw = db
            .kv_get(KEY_AUTO_FETCH_INTERVAL_MINS)
            .ok()
            .flatten()
            .map(|entry| entry.value);
        Self::new(parse_interval_minutes(raw.as_deref()))
    }

    pub fn start(&self, app: AppHandle, git: GitService) {
        if self.inner.started.swap(true, Ordering::AcqRel) {
            return;
        }
        let inner = Arc::clone(&self.inner);
        tauri::async_runtime::spawn(async move {
            run_auto_fetch_loop(inner, app, git).await;
        });
    }

    pub fn sync_kv(&self, key: &str, value: Option<&str>) {
        if key != KEY_AUTO_FETCH_INTERVAL_MINS {
            return;
        }
        let next_mins = parse_interval_minutes(value);
        let prev_mins = self.inner.interval_mins.swap(next_mins, Ordering::AcqRel);
        if prev_mins == 0 && next_mins > 0 {
            if let Ok(mut guard) = self.inner.state.lock() {
                guard.next_earliest = Some(Instant::now() + TARGET_CHANGE_GRACE_DELAY);
            }
        }
        self.inner.notify.notify_one();
    }

    pub fn set_targets(&self, open_paths: Vec<String>, active_path: Option<String>) {
        if let Ok(mut guard) = self.inner.state.lock() {
            let normalized_active = active_path
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty());
            let normalized_open: Vec<String> = open_paths
                .into_iter()
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty())
                .collect();

            if guard.active_path == normalized_active && guard.open_paths == normalized_open {
                return;
            }

            let first_setup = !guard.has_ever_set_targets;
            guard.has_ever_set_targets = true;
            guard.active_path = normalized_active;
            guard.open_paths = normalized_open;

            let targets = deduplicate_fetch_targets(
                guard.active_path.as_deref(),
                &guard.open_paths,
            );
            let live_keys: HashSet<PathBuf> =
                targets.iter().map(|t| t.common_key.clone()).collect();
            guard.last_fetched.retain(|k, _| live_keys.contains(k));

            let has_unfetched = targets
                .iter()
                .any(|t| !guard.last_fetched.contains_key(&t.common_key));
            if has_unfetched {
                let grace = if first_setup {
                    INITIAL_GRACE_DELAY
                } else {
                    TARGET_CHANGE_GRACE_DELAY
                };
                let candidate = Instant::now() + grace;
                guard.next_earliest = Some(match guard.next_earliest {
                    Some(prev) => prev.min(candidate),
                    None => candidate,
                });
            }
        }
        self.inner.notify.notify_one();
    }

    pub fn set_paused(&self, paused: bool) {
        let prev = self.inner.paused.swap(paused, Ordering::AcqRel);
        if prev && !paused {
            self.inner.notify.notify_one();
        }
    }

    pub fn set_window_visible(&self, visible: bool) {
        let prev = self.inner.window_visible.swap(visible, Ordering::AcqRel);
        if !prev && visible {
            if let Ok(mut guard) = self.inner.state.lock() {
                guard.next_earliest = Some(Instant::now() + RESUME_GRACE_DELAY);
            }
            self.inner.notify.notify_one();
        }
    }

    pub fn stop(&self) {
        self.inner.stopped.store(true, Ordering::Release);
        self.inner.notify.notify_one();
    }
}

async fn run_auto_fetch_loop(inner: Arc<AutoFetchInner>, app: AppHandle, git: GitService) {
    loop {
        if inner.stopped.load(Ordering::Acquire) {
            break;
        }

        let interval_mins = inner.interval_mins.load(Ordering::Acquire);
        let visible = inner.window_visible.load(Ordering::Acquire);
        let paused = inner.paused.load(Ordering::Acquire);

        if interval_mins == 0 || !visible || paused {
            inner.notify.notified().await;
            continue;
        }

        let interval = Duration::from_secs(interval_mins * 60);
        let now = Instant::now();
        let (due_targets, next_wake) = {
            let Ok(mut guard) = inner.state.lock() else {
                break;
            };
            let targets = deduplicate_fetch_targets(
                guard.active_path.as_deref(),
                &guard.open_paths,
            );
            if targets.is_empty() {
                (Vec::new(), None)
            } else {
                let earliest_gate = guard.next_earliest.filter(|&gate| gate > now);
                if guard.next_earliest.is_some_and(|gate| gate <= now) {
                    guard.next_earliest = None;
                }

                let mut due = Vec::new();
                let mut earliest_wake: Option<Instant> = None;

                for target in targets {
                    let target_due_at = match guard.last_fetched.get(&target.common_key) {
                        Some(&last) => last + interval,
                        None => now,
                    };
                    let gated_due_at = match earliest_gate {
                        Some(gate) => target_due_at.max(gate),
                        None => target_due_at,
                    };

                    if gated_due_at <= now {
                        due.push(target);
                    } else {
                        earliest_wake = Some(match earliest_wake {
                            Some(prev) => prev.min(gated_due_at),
                            None => gated_due_at,
                        });
                    }
                }

                (due, earliest_wake)
            }
        };

        if due_targets.is_empty() {
            match next_wake {
                Some(wake_at) => {
                    let wait_for = wake_at.saturating_duration_since(Instant::now());
                    if !wait_for.is_zero() {
                        tokio::select! {
                            _ = tokio::time::sleep(wait_for) => {}
                            _ = inner.notify.notified() => {}
                        }
                    }
                }
                None => {
                    inner.notify.notified().await;
                }
            }
            continue;
        }

        let fetched_count = due_targets.len();
        let queue = Mutex::new(VecDeque::from(due_targets));
        let worker_count = MAX_CONCURRENCY.min(fetched_count).max(1);

        let worker = || async {
            let mut ran_keys: Vec<PathBuf> = Vec::new();
            let mut changed_paths: Vec<String> = Vec::new();
            loop {
                if inner.stopped.load(Ordering::Acquire)
                    || inner.interval_mins.load(Ordering::Acquire) == 0
                    || !inner.window_visible.load(Ordering::Acquire)
                    || inner.paused.load(Ordering::Acquire)
                {
                    break;
                }
                let next = queue.lock().ok().and_then(|mut q| q.pop_front());
                let Some(target) = next else {
                    break;
                };
                ran_keys.push(target.common_key.clone());
                if git.fetch_unattended_if_changed(&target.repo_path).await {
                    changed_paths.extend(target.reported_paths);
                }
            }
            (ran_keys, changed_paths)
        };

        let (r0, r1) = if worker_count > 1 {
            tokio::join!(worker(), worker())
        } else {
            (worker().await, (Vec::new(), Vec::new()))
        };

        let completed_at = Instant::now();
        if let Ok(mut guard) = inner.state.lock() {
            for key in r0.0.into_iter().chain(r1.0) {
                guard.last_fetched.insert(key, completed_at);
            }
        }

        let mut seen = HashSet::new();
        let mut changed_paths = Vec::new();
        for path in r0.1.into_iter().chain(r1.1) {
            if seen.insert(path.clone()) {
                changed_paths.push(path);
            }
        }

        if !changed_paths.is_empty() && !inner.stopped.load(Ordering::Acquire) {
            let _ = app.emit_to(
                MAIN_WINDOW_LABEL,
                AUTO_FETCH_UPDATED_EVENT,
                AutoFetchUpdatedPayload {
                    changed_paths,
                    fetched_count,
                },
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_interval_minutes_accepts_allowed_options_and_falls_back_to_default() {
        assert_eq!(parse_interval_minutes(None), 3);
        assert_eq!(parse_interval_minutes(Some("")), 3);
        assert_eq!(parse_interval_minutes(Some("0")), 0);
        assert_eq!(parse_interval_minutes(Some(" 1 ")), 1);
        assert_eq!(parse_interval_minutes(Some("3")), 3);
        assert_eq!(parse_interval_minutes(Some("5")), 5);
        assert_eq!(parse_interval_minutes(Some("10")), 10);
        assert_eq!(parse_interval_minutes(Some("42")), 3);
        assert_eq!(parse_interval_minutes(Some("invalid")), 3);
    }

    #[test]
    fn deduplicate_fetch_targets_prioritizes_active_and_collapses_shared_worktrees() {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("main");
        let wt_a = dir.path().join("wt-a");
        let other = dir.path().join("other");
        let wt_a_git = main.join(".git/worktrees/wt-a");

        std::fs::create_dir_all(main.join(".git")).unwrap();
        std::fs::create_dir_all(&wt_a_git).unwrap();
        std::fs::create_dir_all(&wt_a).unwrap();
        std::fs::create_dir_all(other.join(".git")).unwrap();
        std::fs::write(wt_a_git.join("commondir"), "../..\n").unwrap();
        std::fs::write(
            wt_a.join(".git"),
            format!("gitdir: {}\n", wt_a_git.display()),
        )
        .unwrap();

        let main_str = main.to_string_lossy().into_owned();
        let wt_a_str = wt_a.to_string_lossy().into_owned();
        let other_str = other.to_string_lossy().into_owned();

        let targets = deduplicate_fetch_targets(
            Some(&wt_a_str),
            &[main_str.clone(), other_str.clone(), wt_a_str.clone()],
        );

        assert_eq!(targets.len(), 2);
        assert_eq!(targets[0].repo_path, wt_a);
        assert_eq!(targets[0].reported_paths, vec![wt_a_str, main_str]);
        assert_eq!(targets[1].repo_path, other);
        assert_eq!(targets[1].reported_paths, vec![other_str]);
    }
}
