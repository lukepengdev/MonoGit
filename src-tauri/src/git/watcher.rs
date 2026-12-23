use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use notify_debouncer_mini::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{
    new_debouncer, DebounceEventResult, DebouncedEventBatch, Debouncer,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::i18n::{pick, AppLocale};
use crate::tray::MAIN_WINDOW_LABEL;

pub const REPO_CHANGED_EVENT: &str = "monogit://repo-changed";
const WATCHER_DEBOUNCE_MS: u64 = 400;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoChangedPayload {
    pub path: String,
    pub kind: String,
}

struct ActiveWatch {
    canonical_root: PathBuf,
    _debouncer: Debouncer<RecommendedWatcher>,
}

/// 仓库文件系统监听器：
/// 内置 400ms 防抖、高频元数据路径过滤与主窗口失焦降频（失焦期间仅置位脏标记，重新聚焦时合并刷新一次）。
pub struct RepoWatcher {
    active: Mutex<Option<ActiveWatch>>,
    window_focused: Arc<AtomicBool>,
    dirty_while_unfocused: Arc<AtomicBool>,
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
            dirty_while_unfocused: Arc::new(AtomicBool::new(false)),
            watched_path: Arc::new(Mutex::new(None)),
        }
    }

    pub fn start(
        &self,
        app: AppHandle,
        repo_path: &Path,
        locale: AppLocale,
    ) -> Result<(), String> {
        let canonical_root = std::fs::canonicalize(repo_path).map_err(|err| match locale {
            AppLocale::ZhCn => format!("解析监听仓库路径失败: {err}"),
            AppLocale::En => format!("Failed to resolve repository watch path: {err}"),
        })?;

        let mut active_guard = self.active.lock().map_err(|_| {
            pick(locale, "监听状态锁异常", "File watcher lock poisoned").to_string()
        })?;

        if let Some(current) = active_guard.as_ref() {
            if current.canonical_root == canonical_root {
                return Ok(());
            }
        }

        // 先停止旧监听并清理失焦脏标记
        *active_guard = None;
        self.dirty_while_unfocused.store(false, Ordering::Release);

        let raw_path = canonical_root.to_string_lossy().into_owned();
        if let Ok(mut path_guard) = self.watched_path.lock() {
            *path_guard = Some(raw_path.clone());
        }

        let canonical_for_cb = canonical_root.clone();
        let focused_flag = self.window_focused.clone();
        let dirty_flag = self.dirty_while_unfocused.clone();
        let app_handle = app.clone();
        let raw_for_cb = raw_path.clone();

        let mut debouncer = new_debouncer(
            Duration::from_millis(WATCHER_DEBOUNCE_MS),
            move |res: DebounceEventResult| {
                let relevant = match res {
                    Ok(DebouncedEventBatch::Events(events)) => events
                        .iter()
                        .any(|ev| is_relevant_repo_event(&canonical_for_cb, &ev.path)),
                    Ok(DebouncedEventBatch::Rescan) => true,
                    Ok(_) | Err(_) => false,
                };

                if !relevant {
                    return;
                }

                if focused_flag.load(Ordering::Acquire) {
                    let _ = app_handle.emit_to(
                        MAIN_WINDOW_LABEL,
                        REPO_CHANGED_EVENT,
                        RepoChangedPayload {
                            path: raw_for_cb.clone(),
                            kind: "fs".to_string(),
                        },
                    );
                } else {
                    dirty_flag.store(true, Ordering::Release);
                }
            },
        )
        .map_err(|err| match locale {
            AppLocale::ZhCn => format!("启动文件监听失败: {err}"),
            AppLocale::En => format!("Failed to start file watcher: {err}"),
        })?;

        debouncer
            .watcher()
            .watch(&canonical_root, RecursiveMode::Recursive)
            .map_err(|err| match locale {
                AppLocale::ZhCn => format!("注册仓库监听目录失败: {err}"),
                AppLocale::En => format!("Failed to watch repository directory: {err}"),
            })?;

        *active_guard = Some(ActiveWatch {
            canonical_root,
            _debouncer: debouncer,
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
        self.dirty_while_unfocused.store(false, Ordering::Release);
    }

    pub fn set_window_focused(&self, app: &AppHandle, focused: bool) {
        self.window_focused.store(focused, Ordering::Release);
        if focused && self.dirty_while_unfocused.swap(false, Ordering::AcqRel) {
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
                        kind: "focus-flush".to_string(),
                    },
                );
            }
        }
    }
}

/// 过滤会引发高频循环或无意义刷新的 Git 内部对象、锁文件及编辑器临时产物。
pub fn is_relevant_repo_event(repo_root: &Path, event_path: &Path) -> bool {
    let rel = match event_path.strip_prefix(repo_root) {
        Ok(p) => p,
        Err(_) => return true,
    };

    let mut comps = rel.components();
    let Some(first) = comps.next() else {
        return false;
    };

    if first == Component::Normal(".git".as_ref()) {
        let Some(second) = comps.next() else {
            return false;
        };
        let second_name = second.as_os_str().to_string_lossy();
        if rel
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.ends_with(".lock"))
        {
            return false;
        }
        return matches!(
            second_name.as_ref(),
            "config"
                | "index"
                | "HEAD"
                | "packed-refs"
                | "MERGE_HEAD"
                | "REBASE_HEAD"
                | "CHERRY_PICK_HEAD"
                | "ORIG_HEAD"
                | "refs"
        );
    }

    let file_name = rel
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default();
    if file_name == ".DS_Store"
        || file_name.ends_with(".swp")
        || file_name.ends_with(".swo")
        || file_name.ends_with('~')
    {
        return false;
    }

    let comp_strs: Vec<String> = rel
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();

    if comp_strs.iter().any(|seg| seg == "node_modules") {
        return false;
    }

    for win in comp_strs.windows(2) {
        if win[0] == "target"
            && matches!(
                win[1].as_str(),
                "debug" | "release" | "doc" | "tmp" | "flycheck"
            )
        {
            return false;
        }
    }

    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_git_metadata_locks_and_noisy_build_artifacts() {
        let root = Path::new("/tmp/monogit-demo");

        // 应放行的变更路径
        assert!(is_relevant_repo_event(root, &root.join("src/App.tsx")));
        assert!(is_relevant_repo_event(root, &root.join(".git/config")));
        assert!(is_relevant_repo_event(root, &root.join(".git/index")));
        assert!(is_relevant_repo_event(root, &root.join(".git/HEAD")));
        assert!(is_relevant_repo_event(root, &root.join(".git/refs/heads/main")));
        assert!(is_relevant_repo_event(root, &root.join(".git/MERGE_HEAD")));

        // 应屏蔽的噪声路径
        assert!(!is_relevant_repo_event(root, root));
        assert!(!is_relevant_repo_event(
            root,
            &root.join(".git/objects/ab/123456")
        ));
        assert!(!is_relevant_repo_event(root, &root.join(".git/logs/HEAD")));
        assert!(!is_relevant_repo_event(root, &root.join(".git/index.lock")));
        assert!(!is_relevant_repo_event(
            root,
            &root.join(".git/refs/heads/main.lock")
        ));
        assert!(!is_relevant_repo_event(
            root,
            &root.join(".git/COMMIT_EDITMSG")
        ));
        assert!(!is_relevant_repo_event(root, &root.join(".DS_Store")));
        assert!(!is_relevant_repo_event(root, &root.join("src/.App.tsx.swp")));
        assert!(!is_relevant_repo_event(
            root,
            &root.join("node_modules/vite/dist/index.js")
        ));
        assert!(!is_relevant_repo_event(
            root,
            &root.join("src-tauri/target/debug/deps/app.d")
        ));
    }
}
