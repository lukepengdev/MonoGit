pub mod android;
pub mod bootstrap;
pub mod detect;
pub mod devices;
pub mod harmony;
pub mod script;
pub mod xcode;

use std::collections::{HashMap, VecDeque};
use std::env;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

use crate::external_tools::NativeIdeInfo;
use crate::i18n::{pick, AppLocale};
use crate::tray;

pub const RUN_EVENT_NAME: &str = "monogit://run-event";
pub const MAX_LOG_LINES: usize = 2000;
pub const MAX_LOG_BYTES: usize = 512 * 1024;
const LOG_EMIT_INTERVAL: Duration = Duration::from_millis(80);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProjectKind {
    XcodeIos,
    XcodeMacos,
    Android,
    Harmony,
    Tauri,
    Web,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RunPhase {
    Bootstrapping,
    InstallingDeps,
    Building,
    Installing,
    Launching,
    Running,
    Succeeded,
    Failed,
    Stopped,
}

impl RunPhase {
    pub fn is_active(self) -> bool {
        matches!(
            self,
            Self::Bootstrapping
                | Self::InstallingDeps
                | Self::Building
                | Self::Installing
                | Self::Launching
                | Self::Running
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTargetOption {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunProfile {
    pub kind: ProjectKind,
    pub label: String,
    pub entry_path: String,
    pub targets: Vec<RunTargetOption>,
    pub default_target: Option<String>,
    pub package_manager: Option<String>,
    pub dev_port: Option<u16>,
    pub suggested_sync_files: Vec<String>,
    pub missing_deps_hint: Option<String>,
    pub signing_ready: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoRunInspection {
    pub main_repo_path: String,
    pub worktree_path: String,
    pub profiles: Vec<RunProfile>,
    pub primary_kind: Option<ProjectKind>,
    pub native_ide: Option<NativeIdeInfo>,
    pub suggested_sync_files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunDevice {
    pub id: String,
    pub display_name: String,
    pub platform: String,
    pub kind: String,
    pub state: String,
    pub os_version: Option<String>,
    pub transport: Option<String>,
    pub hardware_udid: Option<String>,
    pub emulator_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRequest {
    pub main_repo_path: String,
    pub worktree_path: String,
    pub worktree_label: Option<String>,
    pub branch: Option<String>,
    pub project_kind: ProjectKind,
    pub target_name: Option<String>,
    pub device_id: Option<String>,
    pub hardware_udid: Option<String>,
    pub device_kind: Option<String>,
    pub device_label: Option<String>,
    #[serde(default)]
    pub emulator_name: Option<String>,
    #[serde(default)]
    pub sync_files: Vec<String>,
    #[serde(default = "default_true")]
    pub auto_install_deps: bool,
    #[serde(default = "default_true")]
    pub use_shared_cache: bool,
    pub custom_command: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunLogLine {
    pub seq: u64,
    pub stream: String,
    pub text: String,
    pub level: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSessionSnapshot {
    pub run_id: String,
    pub main_repo_path: String,
    pub worktree_path: String,
    pub worktree_label: String,
    pub branch: Option<String>,
    pub project_kind: ProjectKind,
    pub target_name: Option<String>,
    pub device_id: Option<String>,
    pub device_label: Option<String>,
    pub runtime_device_id: Option<String>,
    pub runtime_device_kind: Option<String>,
    pub emulator_name: Option<String>,
    pub launched_bundle_id: Option<String>,
    pub launched_pid: Option<u32>,
    pub emulator_running: bool,
    pub phase: RunPhase,
    pub detected_url: Option<String>,
    pub error_message: Option<String>,
    pub error_hint: Option<String>,
    pub started_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub command_preview: String,
    pub is_active: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunEventPayload {
    pub session: RunSessionSnapshot,
    pub appended_logs: Vec<RunLogLine>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunLogsResponse {
    pub session: RunSessionSnapshot,
    pub logs: Vec<RunLogLine>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCacheStats {
    pub root_path: String,
    pub total_bytes: u64,
    pub spm_bytes: u64,
    pub derived_data_bytes: u64,
    pub cargo_bytes: u64,
    pub derived_data_entries: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapSyncReport {
    pub copied: Vec<String>,
    pub skipped_existing: Vec<String>,
    pub missing_in_main: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ShutdownEmulatorTarget<'a> {
    pub project_kind: ProjectKind,
    pub device_id: &'a str,
    pub emulator_name: Option<&'a str>,
    pub worktree_path: &'a Path,
    pub main_repo_path: &'a Path,
}

#[derive(Debug, Clone)]
pub struct AndroidToolchain {
    pub sdk_dir: PathBuf,
    pub adb_path: Option<PathBuf>,
    pub emulator_path: Option<PathBuf>,
    pub java_home: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct DevEcoToolchain {
    pub app_contents: PathBuf,
    pub sdk_home: Option<PathBuf>,
    pub hvigorw_path: Option<PathBuf>,
    pub ohpm_path: Option<PathBuf>,
    pub node_bin_dir: Option<PathBuf>,
    pub hdc_path: Option<PathBuf>,
    pub emulator_path: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct ToolchainEnv {
    pub path_var: String,
    pub android: Option<AndroidToolchain>,
    pub deveco: Option<DevEcoToolchain>,
}

pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 生成确定性路径缓存键（`<basename>-<fnv1a64>`），保证多 Worktree 互不冲突。
pub fn cache_key_for_path(path: &Path) -> String {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let raw = canonical.to_string_lossy();
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in raw.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }

    let base = canonical
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("worktree");
    let mut slug = String::with_capacity(base.len().min(28));
    for ch in base.chars() {
        if slug.len() >= 28 {
            break;
        }
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            slug.push(ch);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let clean_slug = slug.trim_matches('-');
    let prefix = if clean_slug.is_empty() {
        "repo"
    } else {
        clean_slug
    };
    format!("{prefix}-{hash:016x}")
}

/// 去除终端 ANSI 控制序列，并取 `\r` 回车覆盖后的最新片段。
pub fn sanitize_terminal_line(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut stripped = String::with_capacity(raw.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == 0x1b {
            i += 1;
            if i < bytes.len() && bytes[i] == b'[' {
                i += 1;
                while i < bytes.len() {
                    let b = bytes[i];
                    i += 1;
                    if (0x40..=0x7e).contains(&b) {
                        break;
                    }
                }
                continue;
            }
            if i < bytes.len() && bytes[i] == b']' {
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == 0x07 {
                        i += 1;
                        break;
                    }
                    if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
            continue;
        }

        let rest = &raw[i..];
        if let Some(ch) = rest.chars().next() {
            if ch != '\u{0008}' {
                stripped.push(ch);
            }
            i += ch.len_utf8();
        } else {
            break;
        }
    }

    if let Some(last) = stripped.rsplit('\r').find(|seg| !seg.trim().is_empty()) {
        last.trim_end().to_string()
    } else {
        stripped.trim_end_matches('\r').trim_end().to_string()
    }
}

pub fn classify_log_level(stream: &str, text: &str) -> &'static str {
    let lower = text.to_ascii_lowercase();
    if lower.contains("error:")
        || lower.contains("** build failed **")
        || lower.contains("fatal error")
        || lower.contains("failure: build failed")
        || lower.contains("compilation failed")
        || lower.contains("could not resolve package dependencies")
        || lower.contains("eaddrinuse")
        || lower.contains("err_pnpx")
        || (stream == "stderr"
            && (lower.contains("error") || lower.contains("failed") || lower.contains("exception")))
    {
        return "error";
    }
    if lower.contains("warning:") || lower.contains("warn ") || lower.starts_with("warn:") {
        return "warn";
    }
    "info"
}

pub fn extract_local_url(text: &str) -> Option<String> {
    for prefix in ["http://", "https://"] {
        let mut start_idx = 0;
        while let Some(rel) = text[start_idx..].find(prefix) {
            let abs = start_idx + rel;
            let candidate = &text[abs..];
            let end = candidate
                .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | ')' | ']'))
                .unwrap_or(candidate.len());
            let url = candidate[..end].trim_end_matches([',', '.']);
            let after_scheme = &url[prefix.len()..];
            if (after_scheme.starts_with("localhost:")
                || after_scheme.starts_with("127.0.0.1:")
                || after_scheme.starts_with("[::1]:"))
                && after_scheme.len() > "localhost:".len()
            {
                return Some(url.to_string());
            }
            start_idx = abs + prefix.len();
        }
    }
    None
}

fn parse_nvm_version_tuple(name: &str) -> (u64, u64, u64) {
    let trimmed = name.trim().trim_start_matches('v');
    let mut parts = trimmed.split('.').map(|p| p.parse::<u64>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

fn discover_nvm_bin(home: &Path) -> Option<PathBuf> {
    let nvm_versions = home.join(".nvm/versions/node");
    if !nvm_versions.is_dir() {
        return None;
    }

    let alias_default = home.join(".nvm/alias/default");
    if let Ok(raw_alias) = std::fs::read_to_string(&alias_default) {
        let alias = raw_alias.trim();
        if !alias.is_empty() {
            let exact = nvm_versions.join(alias).join("bin");
            if exact.is_dir() {
                return Some(exact);
            }
            let with_v = nvm_versions.join(format!("v{}", alias.trim_start_matches('v'))).join("bin");
            if with_v.is_dir() {
                return Some(with_v);
            }
        }
    }

    let mut versions: Vec<PathBuf> = std::fs::read_dir(&nvm_versions)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir() && path.join("bin").is_dir())
        .collect();
    versions.sort_by(|a, b| {
        let ka = a
            .file_name()
            .and_then(|s| s.to_str())
            .map(parse_nvm_version_tuple)
            .unwrap_or((0, 0, 0));
        let kb = b
            .file_name()
            .and_then(|s| s.to_str())
            .map(parse_nvm_version_tuple)
            .unwrap_or((0, 0, 0));
        kb.cmp(&ka)
    });
    versions.into_iter().next().map(|dir| dir.join("bin"))
}

fn build_augmented_path() -> String {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(existing) = env::var_os("PATH") {
        dirs.extend(env::split_paths(&existing));
    }

    if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
        for candidate in [
            discover_nvm_bin(&home),
            Some(home.join(".volta/bin")),
            Some(home.join(".fnm/aliases/default/bin")),
            Some(home.join(".local/share/fnm/aliases/default/bin")),
            Some(home.join(".cargo/bin")),
            Some(home.join(".local/bin")),
            Some(home.join("Library/pnpm")),
        ]
        .into_iter()
        .flatten()
        {
            if candidate.is_dir() && !dirs.contains(&candidate) {
                dirs.push(candidate);
            }
        }
    }

    for sys in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
        let p = PathBuf::from(sys);
        if p.is_dir() && !dirs.contains(&p) {
            dirs.push(p);
        }
    }

    env::join_paths(dirs)
        .unwrap_or_else(|_| env::var_os("PATH").unwrap_or_default())
        .to_string_lossy()
        .into_owned()
}

fn parse_sdk_dir_from_local_properties(dir: &Path) -> Option<PathBuf> {
    let file = dir.join("local.properties");
    let text = std::fs::read_to_string(file).ok()?;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(val) = trimmed.strip_prefix("sdk.dir=") {
            let unescaped = val.trim().replace("\\:", ":").replace("\\\\", "\\");
            let candidate = PathBuf::from(unescaped);
            if candidate.is_dir() {
                return Some(candidate);
            }
        }
    }
    None
}

fn find_java_home() -> Option<PathBuf> {
    if let Some(raw) = env::var_os("JAVA_HOME") {
        let p = PathBuf::from(raw);
        if p.join("bin/java").is_file() {
            return Some(p);
        }
    }

    let mut studio_jbrs = vec![PathBuf::from(
        "/Applications/Android Studio.app/Contents/jbr/Contents/Home",
    )];
    if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
        studio_jbrs.push(home.join("Applications/Android Studio.app/Contents/jbr/Contents/Home"));
    }
    for jbr in studio_jbrs {
        if jbr.join("bin/java").is_file() {
            return Some(jbr);
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("/usr/libexec/java_home").output() {
            if out.status.success() {
                let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !raw.is_empty() {
                    let p = PathBuf::from(raw);
                    if p.join("bin/java").is_file() {
                        return Some(p);
                    }
                }
            }
        }
    }

    None
}

pub fn find_android_toolchain(worktree: &Path, main_repo: &Path) -> Option<AndroidToolchain> {
    let mut sdk_candidates: Vec<PathBuf> = Vec::new();
    if let Some(p) = parse_sdk_dir_from_local_properties(worktree) {
        sdk_candidates.push(p);
    }
    if let Some(p) = parse_sdk_dir_from_local_properties(main_repo) {
        sdk_candidates.push(p);
    }
    for env_key in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
        if let Some(val) = env::var_os(env_key) {
            sdk_candidates.push(PathBuf::from(val));
        }
    }
    if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
        sdk_candidates.push(home.join("Library/Android/sdk"));
    }

    let sdk_dir = sdk_candidates.into_iter().find(|p| p.is_dir())?;
    let adb_candidate = sdk_dir.join("platform-tools/adb");
    let emulator_candidate = sdk_dir.join("emulator/emulator");
    Some(AndroidToolchain {
        sdk_dir,
        adb_path: adb_candidate.is_file().then_some(adb_candidate),
        emulator_path: emulator_candidate.is_file().then_some(emulator_candidate),
        java_home: find_java_home(),
    })
}

pub fn find_deveco_toolchain() -> Option<DevEcoToolchain> {
    let mut app_roots = vec![
        PathBuf::from("/Applications/DevEco-Studio.app/Contents"),
        PathBuf::from("/Applications/DevEco Studio.app/Contents"),
    ];
    if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
        app_roots.push(home.join("Applications/DevEco-Studio.app/Contents"));
    }

    let app_contents = app_roots.into_iter().find(|p| p.is_dir())?;
    let sdk_home = {
        let p = env::var_os("DEVECO_SDK_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| app_contents.join("sdk"));
        p.is_dir().then_some(p)
    };
    let hvigorw = app_contents.join("tools/hvigor/bin/hvigorw");
    let ohpm = app_contents.join("tools/ohpm/bin/ohpm");
    let node_bin = app_contents.join("tools/node/bin");
    let hdc_bundled = app_contents.join("sdk/default/openharmony/toolchains/hdc");
    let hdc_path = if hdc_bundled.is_file() {
        Some(hdc_bundled)
    } else {
        sdk_home
            .as_ref()
            .map(|s| s.join("default/openharmony/toolchains/hdc"))
            .filter(|p| p.is_file())
    };
    let emulator = app_contents.join("tools/emulator/Emulator");

    Some(DevEcoToolchain {
        app_contents,
        sdk_home,
        hvigorw_path: hvigorw.is_file().then_some(hvigorw),
        ohpm_path: ohpm.is_file().then_some(ohpm),
        node_bin_dir: node_bin.is_dir().then_some(node_bin),
        hdc_path,
        emulator_path: emulator.is_file().then_some(emulator),
    })
}

pub fn resolve_toolchain_env(worktree: &Path, main_repo: &Path) -> ToolchainEnv {
    ToolchainEnv {
        path_var: build_augmented_path(),
        android: find_android_toolchain(worktree, main_repo),
        deveco: find_deveco_toolchain(),
    }
}

pub fn find_program_in_path(path_var: &str, name: &str) -> Option<PathBuf> {
    for dir in env::split_paths(path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

struct StoredSession {
    snapshot: RunSessionSnapshot,
    logs: VecDeque<RunLogLine>,
    log_bytes: usize,
    next_seq: u64,
    cancel_tx: watch::Sender<bool>,
    active_pgid: Arc<AtomicI32>,
    cancelled: Arc<AtomicBool>,
}

#[derive(Clone)]
pub struct RunContext {
    pub run_id: String,
    pub cache_root: PathBuf,
    pub locale: AppLocale,
    app_handle: AppHandle,
    sessions: Arc<Mutex<HashMap<String, StoredSession>>>,
    cancel_rx: watch::Receiver<bool>,
    active_pgid: Arc<AtomicI32>,
    cancelled: Arc<AtomicBool>,
}

pub struct SpawnCommandSpec {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub envs: Vec<(String, String)>,
    pub env_removals: Vec<String>,
    pub detect_url: bool,
    pub use_process_group: bool,
}

pub struct SpawnCommandResult {
    pub exit_code: Option<i32>,
    pub success: bool,
    pub cancelled: bool,
    pub recent_error_lines: Vec<String>,
    pub tail_lines: Vec<String>,
}

impl RunContext {
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire) || *self.cancel_rx.borrow()
    }

    pub fn update_phase(&self, phase: RunPhase, command_preview: Option<String>) {
        let snapshot = {
            let Ok(mut guard) = self.sessions.lock() else {
                return;
            };
            let Some(session) = guard.get_mut(&self.run_id) else {
                return;
            };
            session.snapshot.phase = phase;
            session.snapshot.is_active = phase.is_active();
            if !phase.is_active() && session.snapshot.ended_at_ms.is_none() {
                session.snapshot.ended_at_ms = Some(now_millis());
            }
            if let Some(preview) = command_preview {
                session.snapshot.command_preview = preview;
            }
            session.snapshot.clone()
        };
        let _ = self.app_handle.emit_to(
            tray::MAIN_WINDOW_LABEL,
            RUN_EVENT_NAME,
            RunEventPayload {
                session: snapshot,
                appended_logs: Vec::new(),
            },
        );
    }

    pub fn update_runtime_target(
        &self,
        device_id: Option<String>,
        device_kind: Option<String>,
        emulator_name: Option<String>,
        emulator_running: bool,
    ) {
        let snapshot = {
            let Ok(mut guard) = self.sessions.lock() else {
                return;
            };
            let Some(session) = guard.get_mut(&self.run_id) else {
                return;
            };
            if session.snapshot.device_id.is_none() {
                session.snapshot.device_id = device_id.clone();
            }
            if let Some(dev_id) = device_id {
                session.snapshot.runtime_device_id = Some(dev_id);
            }
            if let Some(kind) = device_kind {
                session.snapshot.runtime_device_kind = Some(kind);
            }
            if let Some(emu_name) = emulator_name {
                session.snapshot.emulator_name = Some(emu_name);
            }
            session.snapshot.emulator_running = emulator_running;
            session.snapshot.clone()
        };
        let _ = self.app_handle.emit_to(
            tray::MAIN_WINDOW_LABEL,
            RUN_EVENT_NAME,
            RunEventPayload {
                session: snapshot,
                appended_logs: Vec::new(),
            },
        );
    }

    pub fn set_launched_app(&self, bundle_id: String, pid: Option<u32>) {
        let snapshot = {
            let Ok(mut guard) = self.sessions.lock() else {
                return;
            };
            let Some(session) = guard.get_mut(&self.run_id) else {
                return;
            };
            session.snapshot.launched_bundle_id = Some(bundle_id);
            session.snapshot.launched_pid = pid;
            session.snapshot.clone()
        };
        let _ = self.app_handle.emit_to(
            tray::MAIN_WINDOW_LABEL,
            RUN_EVENT_NAME,
            RunEventPayload {
                session: snapshot,
                appended_logs: Vec::new(),
            },
        );
    }

    pub fn append_system_log(&self, level: &str, text: impl Into<String>) {
        let line_text = text.into();
        if line_text.trim().is_empty() {
            return;
        }
        let payload = {
            let Ok(mut guard) = self.sessions.lock() else {
                return;
            };
            let Some(session) = guard.get_mut(&self.run_id) else {
                return;
            };
            let line = push_session_log_line(session, "system", level, line_text);
            RunEventPayload {
                session: session.snapshot.clone(),
                appended_logs: vec![line],
            }
        };
        let _ = self
            .app_handle
            .emit_to(tray::MAIN_WINDOW_LABEL, RUN_EVENT_NAME, payload);
    }

    pub fn append_stream_log(&self, stream: &str, raw_text: &str) {
        let clean = sanitize_terminal_line(raw_text);
        if clean.trim().is_empty() {
            return;
        }
        let level = classify_log_level(stream, &clean);
        let payload = {
            let Ok(mut guard) = self.sessions.lock() else {
                return;
            };
            let Some(session) = guard.get_mut(&self.run_id) else {
                return;
            };
            let line = push_session_log_line(session, stream, level, clean);
            RunEventPayload {
                session: session.snapshot.clone(),
                appended_logs: vec![line],
            }
        };
        let _ = self
            .app_handle
            .emit_to(tray::MAIN_WINDOW_LABEL, RUN_EVENT_NAME, payload);
    }

    pub fn finish_error(&self, message: String, hint: Option<String>) {
        let snapshot = {
            let Ok(mut guard) = self.sessions.lock() else {
                return;
            };
            let Some(session) = guard.get_mut(&self.run_id) else {
                return;
            };
            session.snapshot.phase = RunPhase::Failed;
            session.snapshot.is_active = false;
            session.snapshot.ended_at_ms = Some(now_millis());
            session.snapshot.error_message = Some(message);
            session.snapshot.error_hint = hint;
            session.snapshot.clone()
        };
        let _ = self.app_handle.emit_to(
            tray::MAIN_WINDOW_LABEL,
            RUN_EVENT_NAME,
            RunEventPayload {
                session: snapshot,
                appended_logs: Vec::new(),
            },
        );
    }

    pub fn finish_stopped(&self) {
        let snapshot = {
            let Ok(mut guard) = self.sessions.lock() else {
                return;
            };
            let Some(session) = guard.get_mut(&self.run_id) else {
                return;
            };
            session.snapshot.phase = RunPhase::Stopped;
            session.snapshot.is_active = false;
            session.snapshot.ended_at_ms = Some(now_millis());
            session.snapshot.clone()
        };
        let _ = self.app_handle.emit_to(
            tray::MAIN_WINDOW_LABEL,
            RUN_EVENT_NAME,
            RunEventPayload {
                session: snapshot,
                appended_logs: Vec::new(),
            },
        );
    }

    pub async fn sleep_cancellable(&mut self, dur: Duration) -> bool {
        if self.is_cancelled() {
            return false;
        }
        tokio::select! {
            _ = tokio::time::sleep(dur) => !self.is_cancelled(),
            _ = self.cancel_rx.changed() => false,
        }
    }

    /// 启动支持进程组强杀、ANSI 清洗与 80ms 批处理事件推送的异步子进程。
    pub async fn spawn_cancellable_command(
        &mut self,
        spec: SpawnCommandSpec,
    ) -> Result<SpawnCommandResult, String> {
        if self.is_cancelled() {
            return Ok(SpawnCommandResult {
                exit_code: None,
                success: false,
                cancelled: true,
                recent_error_lines: Vec::new(),
                tail_lines: Vec::new(),
            });
        }

        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args)
            .current_dir(&spec.cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        for key in &spec.env_removals {
            cmd.env_remove(key);
        }
        for (key, val) in &spec.envs {
            cmd.env(key, val);
        }

        #[cfg(unix)]
        if spec.use_process_group {
            cmd.process_group(0);
        }

        let mut child = cmd.spawn().map_err(|err| match self.locale {
            AppLocale::ZhCn => format!("启动命令失败 ({}): {err}", spec.program),
            AppLocale::En => format!("Failed to spawn ({}): {err}", spec.program),
        })?;

        let pid_i32 = child.id().and_then(|id| i32::try_from(id).ok()).unwrap_or(0);
        if spec.use_process_group && pid_i32 > 0 {
            self.active_pgid.store(pid_i32, Ordering::Release);
        }

        let (line_tx, mut line_rx) = mpsc::channel::<(String, String)>(256);
        if let Some(stdout) = child.stdout.take() {
            let tx = line_tx.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    if tx.send(("stdout".to_string(), line)).await.is_err() {
                        break;
                    }
                }
            });
        }
        if let Some(stderr) = child.stderr.take() {
            let tx = line_tx.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    if tx.send(("stderr".to_string(), line)).await.is_err() {
                        break;
                    }
                }
            });
        }
        drop(line_tx);

        let mut pending: Vec<RunLogLine> = Vec::new();
        let mut recent_errors: VecDeque<String> = VecDeque::with_capacity(40);
        let mut tail_lines: VecDeque<String> = VecDeque::with_capacity(80);
        let mut ticker = tokio::time::interval(LOG_EMIT_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        let mut was_cancelled = false;
        let mut stream_open = true;

        while stream_open {
            tokio::select! {
                maybe_line = line_rx.recv() => {
                    match maybe_line {
                        Some((stream, raw_text)) => {
                            let clean = sanitize_terminal_line(&raw_text);
                            if clean.is_empty() {
                                continue;
                            }
                            let level = classify_log_level(&stream, &clean);
                            if level == "error" {
                                if recent_errors.len() >= 40 {
                                    recent_errors.pop_front();
                                }
                                recent_errors.push_back(clean.clone());
                            }
                            if tail_lines.len() >= 80 {
                                tail_lines.pop_front();
                            }
                            tail_lines.push_back(clean.clone());

                            let detected = if spec.detect_url {
                                extract_local_url(&clean)
                            } else {
                                None
                            };

                            if let Ok(mut guard) = self.sessions.lock() {
                                if let Some(session) = guard.get_mut(&self.run_id) {
                                    if let Some(ref url) = detected {
                                        if session.snapshot.detected_url.is_none() {
                                            session.snapshot.detected_url = Some(url.clone());
                                        }
                                    }
                                    let entry = push_session_log_line(session, &stream, level, clean);
                                    pending.push(entry);
                                }
                            }
                            if detected.is_some() || pending.len() >= 64 {
                                self.flush_pending_logs(&mut pending);
                            }
                        }
                        None => {
                            stream_open = false;
                        }
                    }
                }
                _ = ticker.tick() => {
                    if !pending.is_empty() {
                        self.flush_pending_logs(&mut pending);
                    }
                }
                _ = self.cancel_rx.changed(), if !was_cancelled => {
                    was_cancelled = true;
                    terminate_child_and_group(&mut child, pid_i32, spec.use_process_group).await;
                    stream_open = false;
                }
            }
        }

        while let Ok((stream, raw_text)) = line_rx.try_recv() {
            let clean = sanitize_terminal_line(&raw_text);
            if clean.is_empty() {
                continue;
            }
            let level = classify_log_level(&stream, &clean);
            if level == "error" {
                if recent_errors.len() >= 40 {
                    recent_errors.pop_front();
                }
                recent_errors.push_back(clean.clone());
            }
            if tail_lines.len() >= 80 {
                tail_lines.pop_front();
            }
            tail_lines.push_back(clean.clone());
            if let Ok(mut guard) = self.sessions.lock() {
                if let Some(session) = guard.get_mut(&self.run_id) {
                    let entry = push_session_log_line(session, &stream, level, clean);
                    pending.push(entry);
                }
            }
        }

        self.flush_pending_logs(&mut pending);

        let status = if was_cancelled || self.is_cancelled() {
            was_cancelled = true;
            None
        } else {
            tokio::select! {
                res = child.wait() => res.ok(),
                _ = self.cancel_rx.changed() => {
                    was_cancelled = true;
                    terminate_child_and_group(&mut child, pid_i32, spec.use_process_group).await;
                    None
                }
            }
        };

        self.active_pgid.store(0, Ordering::Release);

        Ok(SpawnCommandResult {
            exit_code: status.and_then(|s| s.code()),
            success: !was_cancelled && status.is_some_and(|s| s.success()),
            cancelled: was_cancelled,
            recent_error_lines: recent_errors.into_iter().collect(),
            tail_lines: tail_lines.into_iter().collect(),
        })
    }

    fn flush_pending_logs(&self, pending: &mut Vec<RunLogLine>) {
        if pending.is_empty() {
            return;
        }
        let batch = std::mem::take(pending);
        let snapshot = {
            let Ok(guard) = self.sessions.lock() else {
                return;
            };
            let Some(session) = guard.get(&self.run_id) else {
                return;
            };
            session.snapshot.clone()
        };
        let _ = self.app_handle.emit_to(
            tray::MAIN_WINDOW_LABEL,
            RUN_EVENT_NAME,
            RunEventPayload {
                session: snapshot,
                appended_logs: batch,
            },
        );
    }
}

async fn terminate_child_and_group(
    child: &mut tokio::process::Child,
    pgid: i32,
    use_process_group: bool,
) {
    #[cfg(unix)]
    if use_process_group && pgid > 0 {
        let neg_pgid = format!("-{pgid}");
        let _ = Command::new("/bin/kill")
            .args(["-TERM", "--", &neg_pgid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;

        let exited = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
        if exited.is_ok() {
            return;
        }
        let _ = Command::new("/bin/kill")
            .args(["-KILL", "--", &neg_pgid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }

    #[cfg(not(unix))]
    let _ = (pgid, use_process_group);

    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
}

fn push_session_log_line(
    session: &mut StoredSession,
    stream: &str,
    level: &str,
    text: String,
) -> RunLogLine {
    session.next_seq = session.next_seq.saturating_add(1);
    let line = RunLogLine {
        seq: session.next_seq,
        stream: stream.to_string(),
        text,
        level: level.to_string(),
    };
    session.log_bytes = session.log_bytes.saturating_add(line.text.len());
    session.logs.push_back(line.clone());

    while session.logs.len() > MAX_LOG_LINES || session.log_bytes > MAX_LOG_BYTES {
        if let Some(removed) = session.logs.pop_front() {
            session.log_bytes = session.log_bytes.saturating_sub(removed.text.len());
        } else {
            break;
        }
    }

    line
}

pub struct RunManager {
    cache_root: PathBuf,
    sessions: Arc<Mutex<HashMap<String, StoredSession>>>,
}

impl RunManager {
    pub fn new(cache_root: PathBuf) -> Self {
        Self {
            cache_root,
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn cache_root(&self) -> &Path {
        &self.cache_root
    }

    pub fn list_sessions(&self) -> Vec<RunSessionSnapshot> {
        let Ok(guard) = self.sessions.lock() else {
            return Vec::new();
        };
        let mut items: Vec<RunSessionSnapshot> =
            guard.values().map(|s| s.snapshot.clone()).collect();
        items.sort_by(|a, b| {
            b.is_active
                .cmp(&a.is_active)
                .then_with(|| b.started_at_ms.cmp(&a.started_at_ms))
        });
        items
    }

    pub fn get_logs(&self, run_id: &str) -> Option<RunLogsResponse> {
        let Ok(guard) = self.sessions.lock() else {
            return None;
        };
        let session = guard.get(run_id)?;
        Some(RunLogsResponse {
            session: session.snapshot.clone(),
            logs: session.logs.iter().cloned().collect(),
        })
    }

    pub async fn start_run(
        &self,
        app_handle: AppHandle,
        req: RunRequest,
        locale: AppLocale,
    ) -> Result<RunSessionSnapshot, String> {
        let main_canon = std::fs::canonicalize(Path::new(req.main_repo_path.trim()))
            .unwrap_or_else(|_| PathBuf::from(req.main_repo_path.trim()));
        let wt_canon = std::fs::canonicalize(Path::new(req.worktree_path.trim()))
            .unwrap_or_else(|_| PathBuf::from(req.worktree_path.trim()));
        if !wt_canon.is_dir() {
            return Err(pick(
                locale,
                "目标工作树目录不存在，无法运行",
                "Target worktree directory does not exist",
            )
            .to_string());
        }

        let main_str = main_canon.to_string_lossy().into_owned();
        let wt_str = wt_canon.to_string_lossy().into_owned();

        // 并发策略：同一主仓库或同一移动端物理/模拟器设备自动停掉先前活动会话
        let conflicting_ids: Vec<String> = {
            let guard = self
                .sessions
                .lock()
                .map_err(|_| "Run session lock poisoned".to_string())?;
            guard
                .values()
                .filter(|s| {
                    if !s.snapshot.is_active {
                        return false;
                    }
                    if s.snapshot.main_repo_path == main_str {
                        return true;
                    }
                    let req_is_local = req.device_kind.as_deref() == Some("local");
                    if !req_is_local {
                        if let (Some(req_dev), Some(cur_dev)) =
                            (req.device_id.as_deref(), s.snapshot.device_id.as_deref())
                        {
                            if !req_dev.is_empty() && req_dev == cur_dev {
                                return true;
                            }
                        }
                    }
                    false
                })
                .map(|s| s.snapshot.run_id.clone())
                .collect()
        };

        for old_id in conflicting_ids {
            let _ = self.stop_run(&old_id).await;
        }

        let run_id = Uuid::new_v4().to_string();
        let label = req
            .worktree_label
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                wt_canon
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("worktree")
                    .to_string()
            });

        let runtime_device_id = req
            .device_id
            .clone()
            .filter(|id| !id.starts_with("avd:") && !id.starts_with("hvd:"));
        let runtime_device_kind = req.device_kind.clone().map(|k| {
            if k == "avd" || k == "hvd" {
                "simulator".to_string()
            } else {
                k
            }
        });

        let snapshot = RunSessionSnapshot {
            run_id: run_id.clone(),
            main_repo_path: main_str.clone(),
            worktree_path: wt_str.clone(),
            worktree_label: label,
            branch: req.branch.clone(),
            project_kind: req.project_kind,
            target_name: req.target_name.clone(),
            device_id: req.device_id.clone(),
            device_label: req.device_label.clone(),
            runtime_device_id,
            runtime_device_kind,
            emulator_name: req.emulator_name.clone(),
            launched_bundle_id: None,
            launched_pid: None,
            emulator_running: false,
            phase: RunPhase::Bootstrapping,
            detected_url: None,
            error_message: None,
            error_hint: None,
            started_at_ms: now_millis(),
            ended_at_ms: None,
            command_preview: String::new(),
            is_active: true,
        };

        let (cancel_tx, cancel_rx) = watch::channel(false);
        let active_pgid = Arc::new(AtomicI32::new(0));
        let cancelled = Arc::new(AtomicBool::new(false));

        {
            let mut guard = self
                .sessions
                .lock()
                .map_err(|_| "Run session lock poisoned".to_string())?;
            // 控制总历史会话数量，避免内存无限增长
            if guard.len() >= 24 {
                let mut inactive: Vec<(String, i64)> = guard
                    .iter()
                    .filter(|(_, s)| !s.snapshot.is_active)
                    .map(|(k, s)| (k.clone(), s.snapshot.started_at_ms))
                    .collect();
                inactive.sort_by_key(|(_, ts)| *ts);
                for (old_k, _) in inactive.into_iter().take(guard.len().saturating_sub(16)) {
                    guard.remove(&old_k);
                }
            }
            guard.insert(
                run_id.clone(),
                StoredSession {
                    snapshot: snapshot.clone(),
                    logs: VecDeque::new(),
                    log_bytes: 0,
                    next_seq: 0,
                    cancel_tx,
                    active_pgid: active_pgid.clone(),
                    cancelled: cancelled.clone(),
                },
            );
        }

        let _ = app_handle.emit_to(
            tray::MAIN_WINDOW_LABEL,
            RUN_EVENT_NAME,
            RunEventPayload {
                session: snapshot.clone(),
                appended_logs: Vec::new(),
            },
        );

        let ctx = RunContext {
            run_id: run_id.clone(),
            cache_root: self.cache_root.clone(),
            locale,
            app_handle,
            sessions: self.sessions.clone(),
            cancel_rx,
            active_pgid,
            cancelled,
        };

        let mut normalized_req = req;
        normalized_req.main_repo_path = main_str;
        normalized_req.worktree_path = wt_str;

        tauri::async_runtime::spawn(async move {
            execute_run_pipeline(ctx, normalized_req).await;
        });

        Ok(snapshot)
    }

    pub async fn stop_run(&self, run_id: &str) -> Result<bool, String> {
        let found = {
            let guard = self
                .sessions
                .lock()
                .map_err(|_| "Run session lock poisoned".to_string())?;
            if let Some(session) = guard.get(run_id) {
                session.cancelled.store(true, Ordering::Release);
                let _ = session.cancel_tx.send(true);
                let pgid = session.active_pgid.load(Ordering::Acquire);
                Some((session.snapshot.is_active, pgid))
            } else {
                None
            }
        };

        let Some((was_active, pgid)) = found else {
            return Ok(false);
        };
        if !was_active {
            return Ok(false);
        }

        #[cfg(unix)]
        if pgid > 0 {
            let neg = format!("-{pgid}");
            let _ = Command::new("/bin/kill")
                .args(["-TERM", "--", &neg])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
        }
        #[cfg(not(unix))]
        let _ = pgid;

        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            let still_active = {
                let guard = self.sessions.lock().ok();
                guard
                    .and_then(|g| g.get(run_id).map(|s| s.snapshot.is_active))
                    .unwrap_or(false)
            };
            if !still_active {
                break;
            }
            tokio::time::sleep(Duration::from_millis(60)).await;
        }

        Ok(true)
    }

    pub fn remove_session(&self, run_id: &str) -> Result<bool, String> {
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| "Run session lock poisoned".to_string())?;
        let Some(entry) = guard.get(run_id) else {
            return Ok(false);
        };
        if entry.snapshot.is_active {
            return Ok(false);
        }
        guard.remove(run_id);
        Ok(true)
    }

    pub fn clear_finished_sessions(&self) -> Result<usize, String> {
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| "Run session lock poisoned".to_string())?;
        let before = guard.len();
        guard.retain(|_, s| s.snapshot.is_active);
        Ok(before.saturating_sub(guard.len()))
    }

    pub fn mark_emulator_stopped(
        &self,
        app_handle: &AppHandle,
        project_kind: ProjectKind,
        device_id: &str,
        emulator_name: Option<&str>,
    ) {
        let updated: Vec<RunSessionSnapshot> = {
            let Ok(mut guard) = self.sessions.lock() else {
                return;
            };
            let mut changed = Vec::new();
            for session in guard.values_mut() {
                if session.snapshot.project_kind != project_kind
                    || !session.snapshot.emulator_running
                {
                    continue;
                }
                let matches_id = session.snapshot.runtime_device_id.as_deref() == Some(device_id)
                    || session.snapshot.device_id.as_deref() == Some(device_id);
                let matches_emu = emulator_name.is_some_and(|name| {
                    session.snapshot.emulator_name.as_deref() == Some(name)
                });
                if matches_id || matches_emu {
                    session.snapshot.emulator_running = false;
                    changed.push(session.snapshot.clone());
                }
            }
            changed
        };

        for snapshot in updated {
            let _ = app_handle.emit_to(
                tray::MAIN_WINDOW_LABEL,
                RUN_EVENT_NAME,
                RunEventPayload {
                    session: snapshot,
                    appended_logs: Vec::new(),
                },
            );
        }
    }

    pub async fn stop_device_app(
        &self,
        app_handle: &AppHandle,
        run_id: &str,
        locale: AppLocale,
    ) -> Result<(), String> {
        let (
            project_kind,
            runtime_device_id,
            runtime_device_kind,
            launched_bundle_id,
            launched_pid,
            worktree_path,
            main_repo_path,
        ) = {
            let guard = self
                .sessions
                .lock()
                .map_err(|_| "Run session lock poisoned".to_string())?;
            let Some(session) = guard.get(run_id) else {
                return Err(pick(locale, "未找到对应的运行记录", "Run session not found").to_string());
            };
            (
                session.snapshot.project_kind,
                session.snapshot.runtime_device_id.clone(),
                session.snapshot.runtime_device_kind.clone(),
                session.snapshot.launched_bundle_id.clone(),
                session.snapshot.launched_pid,
                session.snapshot.worktree_path.clone(),
                session.snapshot.main_repo_path.clone(),
            )
        };

        let Some(target_device_id) = runtime_device_id.filter(|s| !s.is_empty()) else {
            return Err(
                pick(locale, "未记录运行目标设备，无法停止应用", "Target runtime device unknown")
                    .to_string(),
            );
        };
        let Some(bundle_id) = launched_bundle_id.filter(|s| !s.is_empty()) else {
            return Err(
                pick(locale, "未记录已启动的应用包名，无法停止应用", "Launched bundle identifier unknown")
                    .to_string(),
            );
        };

        match project_kind {
            ProjectKind::Android => {
                let toolchain =
                    find_android_toolchain(Path::new(&worktree_path), Path::new(&main_repo_path))
                        .ok_or_else(|| {
                            pick(locale, "未检测到 Android SDK", "Android SDK not detected")
                                .to_string()
                        })?;
                let adb = toolchain.adb_path.ok_or_else(|| {
                    pick(locale, "未找到 adb 工具", "adb binary not found").to_string()
                })?;
                run_control_command(
                    &adb,
                    &["-s", &target_device_id, "shell", "am", "force-stop", &bundle_id],
                )
                .await?;
            }
            ProjectKind::XcodeIos => {
                if runtime_device_kind.as_deref() == Some("simulator") {
                    run_control_command(
                        Path::new("/usr/bin/xcrun"),
                        &["simctl", "terminate", &target_device_id, &bundle_id],
                    )
                    .await?;
                } else if let Some(pid) = launched_pid {
                    let pid_str = pid.to_string();
                    run_control_command(
                        Path::new("/usr/bin/xcrun"),
                        &[
                            "devicectl",
                            "device",
                            "process",
                            "terminate",
                            "--device",
                            &target_device_id,
                            "--pid",
                            &pid_str,
                        ],
                    )
                    .await?;
                } else {
                    return Err(pick(
                        locale,
                        "未能获取真机应用进程 PID，请直接在设备上切换或关闭应用",
                        "Physical iOS app PID unavailable; close the app on device directly",
                    )
                    .to_string());
                }
            }
            ProjectKind::Harmony => {
                let toolchain = find_deveco_toolchain().ok_or_else(|| {
                    pick(locale, "未检测到 DevEco Studio", "DevEco Studio not detected").to_string()
                })?;
                let hdc = toolchain.hdc_path.ok_or_else(|| {
                    pick(locale, "未在 DevEco Studio 中找到 hdc 工具", "hdc binary not found")
                        .to_string()
                })?;
                run_control_command(
                    &hdc,
                    &["-t", &target_device_id, "shell", "aa", "force-stop", &bundle_id],
                )
                .await?;
            }
            _ => {
                return Err(pick(
                    locale,
                    "当前工程类型不支持远程停止设备应用",
                    "Remote device app termination is not supported for this project type",
                )
                .to_string());
            }
        }

        let log_text = format!(
            "{} ({bundle_id})",
            pick(locale, "已停止设备上的应用", "Stopped app on device")
        );
        let payload = {
            let Ok(mut guard) = self.sessions.lock() else {
                return Ok(());
            };
            guard.get_mut(run_id).map(|session| {
                let line = push_session_log_line(session, "system", "info", log_text);
                RunEventPayload {
                    session: session.snapshot.clone(),
                    appended_logs: vec![line],
                }
            })
        };
        if let Some(payload) = payload {
            let _ = app_handle.emit_to(tray::MAIN_WINDOW_LABEL, RUN_EVENT_NAME, payload);
        }

        Ok(())
    }

    pub async fn shutdown_emulator(
        &self,
        app_handle: &AppHandle,
        target: ShutdownEmulatorTarget<'_>,
        locale: AppLocale,
    ) -> Result<(), String> {
        devices::shutdown_emulator_instance(
            target.project_kind,
            target.device_id,
            target.emulator_name,
            target.worktree_path,
            target.main_repo_path,
            locale,
        )
        .await?;
        self.mark_emulator_stopped(
            app_handle,
            target.project_kind,
            target.device_id,
            target.emulator_name,
        );
        Ok(())
    }

    pub async fn stop_for_worktree(&self, worktree_path: &Path) {
        let target_canon =
            std::fs::canonicalize(worktree_path).unwrap_or_else(|_| worktree_path.to_path_buf());
        let target_str = target_canon.to_string_lossy().into_owned();
        let raw_str = worktree_path.to_string_lossy().into_owned();

        let ids: Vec<String> = {
            let Ok(guard) = self.sessions.lock() else {
                return;
            };
            guard
                .values()
                .filter(|s| {
                    s.snapshot.is_active
                        && (s.snapshot.worktree_path == target_str
                            || s.snapshot.worktree_path == raw_str)
                })
                .map(|s| s.snapshot.run_id.clone())
                .collect()
        };

        for id in ids {
            let _ = self.stop_run(&id).await;
        }
    }

    pub fn stop_all(&self) {
        let pgids: Vec<i32> = {
            let Ok(guard) = self.sessions.lock() else {
                return;
            };
            guard
                .values()
                .filter_map(|s| {
                    s.cancelled.store(true, Ordering::Release);
                    let _ = s.cancel_tx.send(true);
                    let pgid = s.active_pgid.load(Ordering::Acquire);
                    (s.snapshot.is_active && pgid > 0).then_some(pgid)
                })
                .collect()
        };

        #[cfg(unix)]
        for pgid in pgids {
            let neg = format!("-{pgid}");
            let _ = std::process::Command::new("/bin/kill")
                .args(["-TERM", "--", &neg])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        #[cfg(not(unix))]
        let _ = pgids;
    }

    pub fn cleanup_worktree_cache(&self, worktree_path: &Path) -> u64 {
        let dd_dir = self
            .cache_root
            .join("derived-data")
            .join(cache_key_for_path(worktree_path));
        if !dd_dir.exists() {
            return 0;
        }
        let reclaimed = dir_size_bytes(&dd_dir);
        if std::fs::remove_dir_all(&dd_dir).is_ok() {
            reclaimed
        } else {
            0
        }
    }

    pub fn cache_stats(&self) -> RunCacheStats {
        let spm_dir = self.cache_root.join("spm");
        let dd_dir = self.cache_root.join("derived-data");
        let cargo_dir = self.cache_root.join("cargo");

        let spm_bytes = dir_size_bytes(&spm_dir);
        let derived_data_bytes = dir_size_bytes(&dd_dir);
        let cargo_bytes = dir_size_bytes(&cargo_dir);
        let derived_data_entries = std::fs::read_dir(&dd_dir)
            .map(|rd| {
                rd.flatten()
                    .filter(|entry| entry.path().is_dir())
                    .count()
            })
            .unwrap_or(0);

        RunCacheStats {
            root_path: self.cache_root.to_string_lossy().into_owned(),
            total_bytes: spm_bytes + derived_data_bytes + cargo_bytes,
            spm_bytes,
            derived_data_bytes,
            cargo_bytes,
            derived_data_entries,
        }
    }

    pub fn clear_cache(&self, scope: Option<&str>) -> Result<u64, String> {
        let normalized = scope.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("all");
        let targets: Vec<PathBuf> = match normalized {
            "all" => vec![
                self.cache_root.join("derived-data"),
                self.cache_root.join("spm"),
                self.cache_root.join("cargo"),
            ],
            "derived-data" => vec![self.cache_root.join("derived-data")],
            "spm" => vec![self.cache_root.join("spm")],
            "cargo" => vec![self.cache_root.join("cargo")],
            other => return Err(format!("Unsupported cache scope: {other}")),
        };

        let mut reclaimed = 0u64;
        for dir in targets {
            if dir.exists() {
                reclaimed = reclaimed.saturating_add(dir_size_bytes(&dir));
                std::fs::remove_dir_all(&dir)
                    .map_err(|e| format!("清理缓存目录失败 ({}): {e}", dir.display()))?;
            }
        }
        Ok(reclaimed)
    }
}

fn dir_size_bytes(root: &Path) -> u64 {
    if !root.exists() {
        return 0;
    }
    if root.is_file() {
        return std::fs::metadata(root).map(|m| m.len()).unwrap_or(0);
    }
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

async fn run_control_command(program: &Path, args: &[&str]) -> Result<(), String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let output = tokio::time::timeout(Duration::from_secs(15), cmd.output())
        .await
        .map_err(|_| format!("执行设备控制命令超时: {}", program.display()))?
        .map_err(|e| format!("无法执行设备控制命令 ({}): {e}", program.display()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(if detail.is_empty() {
            format!("{} exited with {:?}", program.display(), output.status.code())
        } else {
            detail
        });
    }
    Ok(())
}

async fn execute_run_pipeline(mut ctx: RunContext, req: RunRequest) {
    match req.project_kind {
        ProjectKind::XcodeIos | ProjectKind::XcodeMacos => {
            xcode::run_xcode(&mut ctx, &req).await;
        }
        ProjectKind::Android => {
            android::run_android(&mut ctx, &req).await;
        }
        ProjectKind::Harmony => {
            harmony::run_harmony(&mut ctx, &req).await;
        }
        ProjectKind::Web | ProjectKind::Tauri | ProjectKind::Custom => {
            script::run_script(&mut ctx, &req).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_cache_key_distinguishes_worktrees() {
        let k1 = cache_key_for_path(Path::new("/tmp/repo-a"));
        let k2 = cache_key_for_path(Path::new("/tmp/repo-b"));
        assert_ne!(k1, k2);
        assert!(k1.starts_with("repo-a-"));
        assert_eq!(k1, cache_key_for_path(Path::new("/tmp/repo-a")));
    }

    #[test]
    fn strips_ansi_codes_and_extracts_local_urls() {
        let raw = "\x1b[32m  ➜  Local:\x1b[39m   \x1b[36mhttp://localhost:1420/\x1b[0m";
        let clean = sanitize_terminal_line(raw);
        assert_eq!(clean, "  ➜  Local:   http://localhost:1420/");
        assert_eq!(
            extract_local_url(&clean).as_deref(),
            Some("http://localhost:1420/")
        );
        assert_eq!(extract_local_url("visit https://example.com"), None);
    }

    #[test]
    fn manages_worktree_cache_stats_and_cleanup() {
        let root = tempfile::tempdir().expect("temp cache root");
        let manager = RunManager::new(root.path().to_path_buf());
        let wt = root.path().join("wt-demo");
        std::fs::create_dir_all(&wt).unwrap();

        let dd_dir = root
            .path()
            .join("derived-data")
            .join(cache_key_for_path(&wt));
        let spm_dir = root.path().join("spm").join("repo-1");
        std::fs::create_dir_all(&dd_dir).unwrap();
        std::fs::create_dir_all(&spm_dir).unwrap();
        std::fs::write(dd_dir.join("app.o"), vec![1u8; 1024]).unwrap();
        std::fs::write(spm_dir.join("pkg.swift"), vec![2u8; 512]).unwrap();

        let stats = manager.cache_stats();
        assert_eq!(stats.derived_data_bytes, 1024);
        assert_eq!(stats.spm_bytes, 512);
        assert_eq!(stats.total_bytes, 1536);
        assert_eq!(stats.derived_data_entries, 1);

        let reclaimed = manager.cleanup_worktree_cache(&wt);
        assert_eq!(reclaimed, 1024);
        assert!(!dd_dir.exists());
        assert!(spm_dir.exists());

        let cleared = manager.clear_cache(Some("all")).expect("clear all");
        assert_eq!(cleared, 512);
        assert_eq!(manager.cache_stats().total_bytes, 0);
    }

    fn dummy_session(run_id: &str, phase: RunPhase, started_at_ms: i64) -> StoredSession {
        let (cancel_tx, _cancel_rx) = watch::channel(false);
        StoredSession {
            snapshot: RunSessionSnapshot {
                run_id: run_id.to_string(),
                main_repo_path: "/tmp/repo".to_string(),
                worktree_path: "/tmp/repo".to_string(),
                worktree_label: "main".to_string(),
                branch: Some("main".to_string()),
                project_kind: ProjectKind::Web,
                target_name: Some("dev".to_string()),
                device_id: None,
                device_label: None,
                runtime_device_id: None,
                runtime_device_kind: None,
                emulator_name: None,
                launched_bundle_id: None,
                launched_pid: None,
                emulator_running: false,
                phase,
                detected_url: None,
                error_message: None,
                error_hint: None,
                started_at_ms,
                ended_at_ms: if phase.is_active() {
                    None
                } else {
                    Some(started_at_ms + 100)
                },
                command_preview: "pnpm dev".to_string(),
                is_active: phase.is_active(),
            },
            logs: VecDeque::new(),
            log_bytes: 0,
            next_seq: 0,
            cancel_tx,
            active_pgid: Arc::new(AtomicI32::new(0)),
            cancelled: Arc::new(AtomicBool::new(false)),
        }
    }

    #[test]
    fn removes_only_inactive_sessions_and_clears_finished() {
        let root = tempfile::tempdir().expect("temp cache root");
        let manager = RunManager::new(root.path().to_path_buf());
        {
            let mut guard = manager.sessions.lock().unwrap();
            guard.insert("r-active".into(), dummy_session("r-active", RunPhase::Running, 3));
            guard.insert("r-done".into(), dummy_session("r-done", RunPhase::Succeeded, 1));
            guard.insert("r-fail".into(), dummy_session("r-fail", RunPhase::Failed, 2));
        }

        assert!(!manager.remove_session("r-active").unwrap());
        assert!(!manager.remove_session("missing").unwrap());
        assert!(manager.remove_session("r-done").unwrap());
        assert_eq!(manager.list_sessions().len(), 2);

        let cleared = manager.clear_finished_sessions().unwrap();
        assert_eq!(cleared, 1);
        let remaining = manager.list_sessions();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].run_id, "r-active");
    }
}
