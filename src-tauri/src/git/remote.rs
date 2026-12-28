use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::db::RepoRecord;
use crate::git::branch::{
    default_remote_name, parse_local_upstreams_output, parse_push_porcelain_output,
    push_remote_names, split_remote_branch_name, validate_branch_name, PushBranchFailure,
    PushBranchesResult, PushRefOutcome, PushRefs, SyncResult,
};
use crate::git::rebase::{is_protected_branch_name, PullStrategy};
use crate::git::{
    extract_git_failure_detail, summarize_sync_output, GitExecOptions, GitService, GIT_IO_TIMEOUT,
    GIT_NETWORK_TIMEOUT, GIT_PROBE_TIMEOUT,
};
use crate::i18n::{pick, AppLocale};

pub const CLONE_PROGRESS_EVENT: &str = "monogit://clone-progress";
pub const DEFAULT_CLONE_DIR_KV_KEY: &str = "workspace.defaultCloneDir";
pub const GIT_REMOTE_PROBE_TIMEOUT: Duration = Duration::from_secs(15);
pub const GIT_CLONE_STALL_TIMEOUT: Duration = Duration::from_secs(120);
pub const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);
pub const ERR_TAG_PREFIX: &str = "[[MONOGIT_ERR:";
pub const ERR_TAG_SUFFIX: &str = "]]";
const MAX_REFSPECS_PER_PUSH: usize = 50;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteInfo {
    pub name: String,
    pub fetch_url: String,
    pub push_url: Option<String>,
    pub protocol: String,
    pub host: Option<String>,
    pub web_url: Option<String>,
    pub is_default: bool,
    pub tracked_branch_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProbeResult {
    pub reachable: bool,
    pub default_branch: Option<String>,
    pub branches: Vec<String>,
    pub latency_ms: u64,
    pub error_kind: Option<RemoteErrorKind>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RemoteErrorKind {
    AuthRequired,
    SshKeyRejected,
    HostKeyUnverified,
    RepoNotFound,
    NetworkError,
    InvalidInput,
    Cancelled,
    Unknown,
}

impl RemoteErrorKind {
    pub fn as_tag(self) -> &'static str {
        match self {
            Self::AuthRequired => "auth-required",
            Self::SshKeyRejected => "ssh-key-rejected",
            Self::HostKeyUnverified => "host-key-unverified",
            Self::RepoNotFound => "repo-not-found",
            Self::NetworkError => "network-error",
            Self::InvalidInput => "invalid-input",
            Self::Cancelled => "cancelled",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAuthInput {
    pub username: String,
    pub secret: String,
    pub save_to_keychain: bool,
}

impl std::fmt::Debug for RemoteAuthInput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteAuthInput")
            .field("username", &self.username)
            .field("secret", &"[REDACTED]")
            .field("save_to_keychain", &self.save_to_keychain)
            .finish()
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloneRepoRequest {
    pub url: String,
    pub parent_dir: String,
    pub folder_name: String,
    pub branch: Option<String>,
    pub depth: Option<u32>,
    pub recurse_submodules: bool,
    pub group_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloneProgressPayload {
    pub task_id: String,
    pub phase: String,
    pub percent: Option<u8>,
    pub message: String,
    pub error_kind: Option<RemoteErrorKind>,
    pub repo: Option<RepoRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloneStartResult {
    pub task_id: String,
    pub target_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClonePathCheck {
    pub target_path: String,
    pub status: String,
    pub existing_repo_id: Option<String>,
}

/// 活跃克隆任务注册表：负责向指定任务的异步流发送即时取消信号。
#[derive(Default)]
pub struct CloneManager {
    tasks: Mutex<HashMap<String, oneshot::Sender<()>>>,
}

impl CloneManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, task_id: String) -> oneshot::Receiver<()> {
        let (tx, rx) = oneshot::channel();
        if let Ok(mut guard) = self.tasks.lock() {
            guard.insert(task_id, tx);
        }
        rx
    }

    pub fn cancel(&self, task_id: &str) -> bool {
        let sender = self
            .tasks
            .lock()
            .ok()
            .and_then(|mut guard| guard.remove(task_id));
        match sender {
            Some(tx) => {
                let _ = tx.send(());
                true
            }
            None => false,
        }
    }

    pub fn finish(&self, task_id: &str) {
        if let Ok(mut guard) = self.tasks.lock() {
            guard.remove(task_id);
        }
    }
}

/// 临时 `GIT_ASKPASS` 凭据脚本守卫：仅以最小权限创建并在析构时立即清除，绝不在脚本中硬编码密码。
pub struct AskpassGuard {
    script_path: PathBuf,
    username: String,
    secret: String,
}

impl AskpassGuard {
    pub fn create(auth: &RemoteAuthInput) -> Result<Self, String> {
        if auth.username.chars().any(|c| c == '\r' || c == '\n' || c == '\0')
            || auth.secret.chars().any(|c| c == '\r' || c == '\n' || c == '\0')
        {
            return Err("Invalid control character in credentials".to_string());
        }

        let id = Uuid::new_v4();
        let file_name = if cfg!(windows) {
            format!("monogit-askpass-{id}.cmd")
        } else {
            format!("monogit-askpass-{id}.sh")
        };
        let script_path = std::env::temp_dir().join(file_name);

        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;

            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o700)
                .open(&script_path)
                .map_err(|err| format!("Failed to create askpass helper: {err}"))?;
            let script = "#!/bin/sh\ncase \"$1\" in\n  *sername*|*USER*) printf '%s\\n' \"$MONOGIT_ASKPASS_USER\" ;;\n  *) printf '%s\\n' \"$MONOGIT_ASKPASS_SECRET\" ;;\nesac\n";
            file.write_all(script.as_bytes())
                .map_err(|err| format!("Failed to write askpass helper: {err}"))?;
        }

        #[cfg(windows)]
        {
            use std::io::Write;

            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&script_path)
                .map_err(|err| format!("Failed to create askpass helper: {err}"))?;
            let script = "@echo off\r\necho %~1 | findstr /I \"Username\" >nul\r\nif %errorlevel%==0 (\r\n  echo %MONOGIT_ASKPASS_USER%\r\n) else (\r\n  echo %MONOGIT_ASKPASS_SECRET%\r\n)\r\n";
            file.write_all(script.as_bytes())
                .map_err(|err| format!("Failed to write askpass helper: {err}"))?;
        }

        Ok(Self {
            script_path,
            username: auth.username.clone(),
            secret: auth.secret.clone(),
        })
    }

    pub fn env_vars(&self) -> Vec<(String, String)> {
        vec![
            (
                "GIT_ASKPASS".to_string(),
                self.script_path.to_string_lossy().into_owned(),
            ),
            ("MONOGIT_ASKPASS_USER".to_string(), self.username.clone()),
            ("MONOGIT_ASKPASS_SECRET".to_string(), self.secret.clone()),
            ("SSH_ASKPASS_REQUIRE".to_string(), "never".to_string()),
            ("GCM_INTERACTIVE".to_string(), "never".to_string()),
        ]
    }
}

impl Drop for AskpassGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.script_path);
    }
}

/// 校验远端名称是否符合 Git ref-format 安全规则（禁止选项注入与保留字符）。
pub fn validate_remote_name(name: &str) -> bool {
    let trimmed = name.trim();
    !trimmed.is_empty() && validate_branch_name(trimmed)
}

/// 校验远程仓库 URL：阻断 `-` 开头参数注入、控制字符及 `ext::` / `fd::` 危险传输协议。
pub fn validate_remote_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return false;
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_control() || ch == '\r' || ch == '\n')
    {
        return false;
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("ext::")
        || lower.starts_with("fd::")
        || lower.contains("::ext::")
        || lower.contains("::fd::")
    {
        return false;
    }

    for scheme in ["https://", "http://", "ssh://", "git://"] {
        if let Some(rest) = lower.strip_prefix(scheme) {
            if rest.is_empty() || trimmed.chars().any(char::is_whitespace) {
                return false;
            }
            let authority = rest.split('/').next().unwrap_or("");
            let host_part = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
            return !host_part.is_empty();
        }
    }

    if let Some(rest) = lower.strip_prefix("file://") {
        return !rest.trim().is_empty();
    }

    if let Some((left, right)) = trimmed.split_once(':') {
        // 区分 Windows 盘符 (C:\...) 与 SCP 风格 (git@host:org/repo.git)
        let is_windows_drive = left.len() == 1
            && left.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            && (right.starts_with('\\') || right.starts_with('/'));
        if !is_windows_drive && !trimmed.contains("://") {
            return !left.is_empty()
                && !right.trim().is_empty()
                && !left.chars().any(char::is_whitespace)
                && !left.contains('/')
                && !left.contains('\\')
                && !trimmed.chars().any(char::is_whitespace);
        }
    }

    // 其余情况视为本地裸仓或工作区目录路径
    true
}

/// 校验克隆目标文件夹名称是否安全（单层目录名，不含路径分隔符或穿越标记）。
pub fn validate_folder_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." || trimmed.starts_with('-') {
        return false;
    }
    !trimmed
        .chars()
        .any(|ch| ch == '/' || ch == '\\' || ch == ':' || ch.is_control())
}

fn clean_web_repo_path(raw_path: &str) -> String {
    let without_query = raw_path
        .split(['?', '#'])
        .next()
        .unwrap_or(raw_path)
        .trim_matches('/');
    let stripped = without_query
        .strip_suffix(".git")
        .unwrap_or(without_query)
        .trim_matches('/');
    stripped.to_string()
}

fn strip_port_from_host(host_port: &str) -> String {
    if let Some(stripped) = host_port.strip_prefix('[') {
        if let Some((ipv6, _)) = stripped.split_once(']') {
            return ipv6.to_string();
        }
    }
    host_port
        .split_once(':')
        .map(|(h, _)| h)
        .unwrap_or(host_port)
        .to_string()
}

/// 从远程 URL 提取协议类型、主机名（不含凭据）及可安全在浏览器打开的 HTTPS 网页地址。
pub fn extract_url_meta(url: &str) -> (String, Option<String>, Option<String>) {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();

    for (scheme, protocol) in [
        ("https://", "https"),
        ("http://", "http"),
        ("ssh://", "ssh"),
        ("git://", "git"),
    ] {
        if lower.starts_with(scheme) {
            let rest = &trimmed[scheme.len()..];
            let (authority, path_part) = match rest.find('/') {
                Some(idx) => (&rest[..idx], &rest[idx..]),
                None => (rest, ""),
            };
            let host_port = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
            let host = strip_port_from_host(host_port);
            if host.is_empty() {
                return (protocol.to_string(), None, None);
            }
            let repo_path = clean_web_repo_path(path_part);
            let web_url = if repo_path.is_empty() {
                None
            } else if protocol == "http" {
                Some(format!("http://{host_port}/{repo_path}"))
            } else if protocol == "https" {
                Some(format!("https://{host_port}/{repo_path}"))
            } else if host.contains('.') || host.eq_ignore_ascii_case("localhost") {
                Some(format!("https://{host}/{repo_path}"))
            } else {
                None
            };
            return (protocol.to_string(), Some(host), web_url);
        }
    }

    if lower.starts_with("file://") {
        return ("file".to_string(), None, None);
    }

    if let Some((left, right)) = trimmed.split_once(':') {
        let is_windows_drive = left.len() == 1
            && left.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            && (right.starts_with('\\') || right.starts_with('/'));
        if !is_windows_drive && !trimmed.contains("://") && !left.contains('/') && !left.contains('\\') {
            let host = left.rsplit_once('@').map(|(_, h)| h).unwrap_or(left).trim();
            if !host.is_empty() {
                let repo_path = clean_web_repo_path(right);
                let web_url = if !repo_path.is_empty()
                    && (host.contains('.') || host.eq_ignore_ascii_case("localhost"))
                {
                    Some(format!("https://{host}/{repo_path}"))
                } else {
                    None
                };
                return ("ssh".to_string(), Some(host.to_string()), web_url);
            }
        }
    }

    if Path::new(trimmed).is_absolute()
        || trimmed.starts_with("./")
        || trimmed.starts_with("../")
        || trimmed.starts_with("~/")
    {
        return ("file".to_string(), None, None);
    }

    ("other".to_string(), None, None)
}

/// 从 HTTP/HTTPS URL 提取 `(protocol, host_port)` 用于 `git credential approve`。
pub fn extract_http_credential_target(url: &str) -> Option<(String, String)> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    let (scheme, protocol) = if lower.starts_with("https://") {
        ("https://", "https")
    } else if lower.starts_with("http://") {
        ("http://", "http")
    } else {
        return None;
    };

    let rest = &trimmed[scheme.len()..];
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
    if host_port.is_empty() {
        return None;
    }
    Some((protocol.to_string(), host_port.to_string()))
}

/// 解析 `git remote -v` 输出，聚合 Fetch / Push URL、`origin` 默认标记与跟踪分支计数。
pub fn parse_remotes_verbose(
    raw: &str,
    tracked_counts: &HashMap<String, u32>,
) -> Vec<RemoteInfo> {
    struct Entry {
        name: String,
        fetch_url: Option<String>,
        push_url: Option<String>,
    }

    let mut entries: Vec<Entry> = Vec::new();
    let mut index_by_name: HashMap<String, usize> = HashMap::new();

    for raw_line in raw.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.trim().is_empty() {
            continue;
        }
        let Some((name_raw, rest_raw)) = line.split_once('\t') else {
            continue;
        };
        let name = name_raw.trim();
        if name.is_empty() {
            continue;
        }
        let rest = rest_raw.trim();

        let (url, is_fetch, is_push) = if let Some(u) = rest.strip_suffix(" (fetch)") {
            (u.trim(), true, false)
        } else if let Some(u) = rest.strip_suffix(" (push)") {
            (u.trim(), false, true)
        } else {
            continue;
        };

        let idx = match index_by_name.get(name) {
            Some(&existing) => existing,
            None => {
                let next = entries.len();
                index_by_name.insert(name.to_string(), next);
                entries.push(Entry {
                    name: name.to_string(),
                    fetch_url: None,
                    push_url: None,
                });
                next
            }
        };

        if is_fetch && entries[idx].fetch_url.is_none() {
            entries[idx].fetch_url = Some(url.to_string());
        }
        if is_push && entries[idx].push_url.is_none() {
            entries[idx].push_url = Some(url.to_string());
        }
    }

    let default_name = if entries.iter().any(|e| e.name == "origin") {
        Some("origin".to_string())
    } else {
        entries.first().map(|e| e.name.clone())
    };

    let mut result: Vec<RemoteInfo> = entries
        .into_iter()
        .map(|e| {
            let fetch_url = e.fetch_url.or_else(|| e.push_url.clone()).unwrap_or_default();
            let push_url = e.push_url.filter(|p| !p.is_empty() && p != &fetch_url);
            let (protocol, host, web_url) = extract_url_meta(&fetch_url);
            let is_default = default_name.as_deref() == Some(e.name.as_str());
            let tracked_branch_count = tracked_counts.get(&e.name).copied().unwrap_or(0);

            RemoteInfo {
                name: e.name,
                fetch_url,
                push_url,
                protocol,
                host,
                web_url,
                is_default,
                tracked_branch_count,
            }
        })
        .collect();

    result.sort_by_key(|r| std::cmp::Reverse(r.is_default));
    result
}

/// 解析 `git ls-remote --heads --symref` 输出，提取默认分支与分支名清单。
pub fn parse_ls_remote_output(raw: &str) -> (Option<String>, Vec<String>) {
    let mut default_branch: Option<String> = None;
    let mut branches: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for raw_line in raw.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("ref: ") {
            if let Some((target_ref, sym_name)) = rest.split_once('\t') {
                if sym_name.trim() == "HEAD" {
                    if let Some(branch) = target_ref.trim().strip_prefix("refs/heads/") {
                        if !branch.is_empty() {
                            default_branch = Some(branch.to_string());
                        }
                    }
                }
            }
            continue;
        }

        if let Some((_oid, ref_name)) = line.split_once('\t') {
            if let Some(branch) = ref_name.trim().strip_prefix("refs/heads/") {
                if !branch.is_empty() && seen.insert(branch.to_string()) {
                    branches.push(branch.to_string());
                }
            }
        }
    }

    if let Some(ref def) = default_branch {
        if let Some(pos) = branches.iter().position(|b| b == def) {
            let item = branches.remove(pos);
            branches.insert(0, item);
        }
    }

    (default_branch, branches)
}

fn extract_percent(text: &str) -> Option<u8> {
    let bytes = text.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        if b != b'%' || idx == 0 {
            continue;
        }
        let mut start = idx;
        while start > 0 && bytes[start - 1].is_ascii_digit() && idx - start < 3 {
            start -= 1;
        }
        if start < idx {
            if let Ok(val) = text[start..idx].parse::<u8>() {
                return Some(val.min(100));
            }
        }
    }
    None
}

/// 解析 `git clone --progress` 输出行，提取阶段标识、百分比与干净说明文案。
pub fn parse_clone_progress_line(line: &str) -> Option<(String, Option<u8>, String)> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let clean = trimmed
        .strip_prefix("remote:")
        .map(str::trim)
        .unwrap_or(trimmed);
    if clean.is_empty() {
        return None;
    }

    let lower = clean.to_ascii_lowercase();
    let percent = extract_percent(clean);

    let phase = if lower.contains("counting objects") {
        "counting"
    } else if lower.contains("compressing objects") {
        "compressing"
    } else if lower.contains("receiving objects") {
        "receiving"
    } else if lower.contains("resolving deltas") {
        "resolving"
    } else if lower.contains("updating files") || lower.contains("checking out files") {
        "finishing"
    } else if lower.contains("submodule") {
        "submodules"
    } else if lower.starts_with("cloning into") {
        "starting"
    } else {
        return None;
    };

    Some((phase.to_string(), percent, clean.to_string()))
}

/// 将错误输出中可能内嵌的 `https://user:pass@host` 凭据段脱敏为 `https://***@host`。
pub fn redact_url_credentials(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;

    while let Some(pos) = find_http_scheme_pos(rest) {
        let scheme_len = if rest[pos..].to_ascii_lowercase().starts_with("https://") {
            8
        } else {
            7
        };
        out.push_str(&rest[..pos + scheme_len]);
        let after_scheme = &rest[pos + scheme_len..];

        let auth_end = after_scheme
            .find(|c: char| {
                c.is_whitespace() || matches!(c, '/' | '?' | '#' | '\'' | '"' | ')' | '>')
            })
            .unwrap_or(after_scheme.len());

        let authority = &after_scheme[..auth_end];
        if let Some(at_idx) = authority.rfind('@') {
            out.push_str("***@");
            out.push_str(&authority[at_idx + 1..]);
        } else {
            out.push_str(authority);
        }
        rest = &after_scheme[auth_end..];
    }

    out.push_str(rest);
    out
}

fn find_http_scheme_pos(text: &str) -> Option<usize> {
    let lower = text.to_ascii_lowercase();
    let https_pos = lower.find("https://");
    let http_pos = lower.find("http://");
    match (https_pos, http_pos) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

/// 根据 Git 远端命令输出分类错误原因。
pub fn classify_remote_error(raw: &str) -> RemoteErrorKind {
    let lower = raw.to_ascii_lowercase();

    if lower.contains("host key verification failed")
        || lower.contains("are you sure you want to continue connecting")
        || lower.contains("authenticity of host")
    {
        return RemoteErrorKind::HostKeyUnverified;
    }

    if lower.contains("permission denied (publickey")
        || lower.contains("permission denied (keyboard-interactive")
        || lower.contains("no such identity")
        || lower.contains("agent refused operation")
        || (lower.contains("could not read from remote repository") && lower.contains("ssh"))
    {
        return RemoteErrorKind::SshKeyRejected;
    }

    if lower.contains("authentication failed")
        || lower.contains("could not read username")
        || lower.contains("could not read password")
        || lower.contains("terminal prompts disabled")
        || lower.contains("invalid username or password")
        || lower.contains("invalid username or token")
        || lower.contains("http basic: access denied")
        || lower.contains("returned error: 401")
        || lower.contains("returned error: 403")
    {
        return RemoteErrorKind::AuthRequired;
    }

    if lower.contains("repository not found")
        || lower.contains("does not appear to be a git repository")
        || lower.contains("returned error: 404")
        || (lower.contains("repository") && lower.contains("not found"))
    {
        return RemoteErrorKind::RepoNotFound;
    }

    if lower.contains("could not resolve host")
        || lower.contains("failed to connect")
        || lower.contains("connection refused")
        || lower.contains("connection timed out")
        || lower.contains("operation timed out")
        || lower.contains("network is unreachable")
        || lower.contains("ssl certificate problem")
        || lower.contains("unable to access")
    {
        return RemoteErrorKind::NetworkError;
    }

    RemoteErrorKind::Unknown
}

/// 将结构化错因前缀附加到已脱敏的错误信息中，方便前端精准拉起鉴权或诊断提示。
pub fn encode_tagged_error(kind: RemoteErrorKind, message: &str) -> String {
    let cleaned = redact_url_credentials(message);
    format!("{ERR_TAG_PREFIX}{}{ERR_TAG_SUFFIX}{cleaned}", kind.as_tag())
}

pub struct PreparedClone {
    pub task_id: String,
    pub url: String,
    pub parent_dir_canon: String,
    pub target_path: PathBuf,
    pub target_path_str: String,
    pub dir_existed_before: bool,
    pub branch: Option<String>,
    pub depth: Option<u32>,
    pub recurse_submodules: bool,
    pub group_id: Option<String>,
}

struct PushTargetSpec {
    local_branch: String,
    remote_branch: String,
}

struct PushBatch {
    remote: String,
    set_upstream: bool,
    items: Vec<PushTargetSpec>,
}

struct PlannedBranchPush {
    batches: Vec<PushBatch>,
    outcomes: HashMap<String, PushRefOutcome>,
}

fn validate_unique_push_branches(
    branches: &[String],
    locale: AppLocale,
) -> Result<Vec<String>, String> {
    let mut unique_branches = Vec::new();
    let mut seen_branches = HashSet::new();
    for raw in branches {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen_branches.insert(trimmed.to_string()) {
            unique_branches.push(trimmed.to_string());
        }
    }

    if unique_branches.is_empty() {
        return Err(pick(
            locale,
            "请至少选择一个本地分支",
            "Select at least one local branch",
        )
        .to_string());
    }

    for branch in &unique_branches {
        if !validate_branch_name(branch) {
            return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
        }
    }

    Ok(unique_branches)
}

#[allow(clippy::too_many_arguments)]
fn plan_branch_push_batches(
    unique_branches: &[String],
    local_upstreams: &HashMap<String, PushRefs>,
    remotes: &[String],
    default_remote: &str,
    explicit_remote: Option<&str>,
    set_upstream: Option<bool>,
    force_with_lease: bool,
    locale: AppLocale,
) -> Result<PlannedBranchPush, String> {
    let mut outcomes: HashMap<String, PushRefOutcome> = HashMap::new();
    let mut batches: Vec<PushBatch> = Vec::new();
    let mut batch_index: HashMap<(String, bool), usize> = HashMap::new();

    for branch in unique_branches {
        let Some(refs) = local_upstreams.get(branch.as_str()) else {
            outcomes.insert(
                branch.clone(),
                PushRefOutcome::Failed(
                    pick(
                        locale,
                        "本地分支不存在或尚无提交",
                        "Local branch does not exist or has no commits yet",
                    )
                    .to_string(),
                ),
            );
            continue;
        };

        let has_upstream = match refs.has_upstream(remotes, explicit_remote, locale) {
            Ok(value) => value,
            Err(err) => {
                outcomes.insert(branch.clone(), PushRefOutcome::Failed(err));
                continue;
            }
        };
        let (remote, remote_branch) = refs.named_target(branch, explicit_remote, default_remote);
        let should_set_upstream =
            !has_upstream && set_upstream.unwrap_or(remote == default_remote);
        let key = (remote.to_string(), should_set_upstream);
        let idx = match batch_index.get(&key) {
            Some(&existing) => existing,
            None => {
                let next = batches.len();
                batch_index.insert(key, next);
                batches.push(PushBatch {
                    remote: remote.to_string(),
                    set_upstream: should_set_upstream,
                    items: Vec::new(),
                });
                next
            }
        };
        batches[idx].items.push(PushTargetSpec {
            local_branch: branch.clone(),
            remote_branch: remote_branch.to_string(),
        });
    }

    if force_with_lease {
        let mut protected_names: Vec<String> = Vec::new();
        for branch in unique_branches {
            if is_protected_branch_name(branch) && !protected_names.contains(branch) {
                protected_names.push(branch.clone());
            }
        }
        for batch in &batches {
            for item in &batch.items {
                if is_protected_branch_name(&item.remote_branch)
                    && !protected_names.contains(&item.remote_branch)
                {
                    protected_names.push(item.remote_branch.clone());
                }
            }
        }
        if !protected_names.is_empty() {
            let joined = protected_names.join(", ");
            return Err(match locale {
                AppLocale::ZhCn => format!(
                    "禁止对受保护主分支「{joined}」执行安全强推（--force-with-lease），请取消勾选主分支或改为常规推送"
                ),
                AppLocale::En => format!(
                    "Force push (--force-with-lease) is blocked on protected branch(es): {joined}. Deselect protected branches or push normally."
                ),
            });
        }
    }

    Ok(PlannedBranchPush { batches, outcomes })
}

fn collect_push_branch_outcomes(
    unique_branches: &[String],
    outcomes: &mut HashMap<String, PushRefOutcome>,
    locale: AppLocale,
) -> (Vec<String>, Vec<String>, Vec<PushBranchFailure>) {
    let mut pushed = Vec::new();
    let mut up_to_date = Vec::new();
    let mut failed = Vec::new();

    for branch in unique_branches {
        match outcomes.remove(branch) {
            Some(PushRefOutcome::Pushed) => pushed.push(branch.clone()),
            Some(PushRefOutcome::UpToDate) => up_to_date.push(branch.clone()),
            Some(PushRefOutcome::Failed(reason)) => {
                failed.push(PushBranchFailure {
                    branch: branch.clone(),
                    reason,
                });
            }
            None => {
                failed.push(PushBranchFailure {
                    branch: branch.clone(),
                    reason: pick(locale, "推送结果未知", "Unknown push result").to_string(),
                });
            }
        }
    }

    (pushed, up_to_date, failed)
}

fn finalize_push_branches_result(
    locale: AppLocale,
    pushed: Vec<String>,
    up_to_date: Vec<String>,
    failed: Vec<PushBranchFailure>,
) -> Result<PushBranchesResult, String> {
    if !failed.is_empty() && pushed.is_empty() && up_to_date.is_empty() {
        let first_reason = failed[0].reason.trim();
        let err_msg = if failed.len() > 1
            && !first_reason.is_empty()
            && failed.iter().all(|item| item.reason.trim() == first_reason)
        {
            first_reason.to_string()
        } else if failed.len() == 1 {
            let item = &failed[0];
            if item.reason.contains(&item.branch) {
                item.reason.clone()
            } else {
                format!("{}: {}", item.branch, item.reason)
            }
        } else {
            let preview: Vec<String> = failed
                .iter()
                .take(3)
                .map(|item| format!("{}: {}", item.branch, item.reason))
                .collect();
            let suffix = if failed.len() > 3 {
                match locale {
                    AppLocale::ZhCn => " 等",
                    AppLocale::En => ", ...",
                }
            } else {
                ""
            };
            format!("{}{}", preview.join("; "), suffix)
        };
        let kind = classify_remote_error(&err_msg);
        if kind != RemoteErrorKind::Unknown {
            return Err(encode_tagged_error(kind, &err_msg));
        }
        return Err(err_msg);
    }

    let summary = format_push_branches_summary(locale, &pushed, &up_to_date, &failed);
    Ok(PushBranchesResult {
        action: "push".to_string(),
        pushed,
        up_to_date,
        failed,
        summary,
    })
}

fn cleanup_clone_dir(prepared: &PreparedClone) {
    if !prepared.dir_existed_before && prepared.target_path.exists() {
        let _ = std::fs::remove_dir_all(&prepared.target_path);
    }
}

struct CloneProgressTracker {
    task_id: String,
    recent_lines: VecDeque<String>,
    last_phase: String,
    last_percent: Option<u8>,
    last_emit: Instant,
    pending_emit: Option<(String, Option<u8>, String)>,
}

impl CloneProgressTracker {
    fn new(task_id: &str) -> Self {
        Self {
            task_id: task_id.to_string(),
            recent_lines: VecDeque::with_capacity(32),
            last_phase: "starting".to_string(),
            last_percent: None,
            last_emit: Instant::now(),
            pending_emit: None,
        }
    }

    fn push_segment<F: FnMut(CloneProgressPayload)>(&mut self, segment: &[u8], emit: &mut F) {
        let text = String::from_utf8_lossy(segment).trim().to_string();
        if text.is_empty() {
            return;
        }
        if self.recent_lines.len() >= 32 {
            self.recent_lines.pop_front();
        }
        self.recent_lines.push_back(text.clone());

        if let Some((phase, pct, clean_msg)) = parse_clone_progress_line(&text) {
            let phase_changed = phase != self.last_phase;
            self.last_phase = phase.clone();
            if phase_changed || pct.is_some() {
                self.last_percent = pct;
            }
            self.pending_emit = Some((phase, self.last_percent, clean_msg));
            if phase_changed || self.last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
                if let Some((p, pc, msg)) = self.pending_emit.take() {
                    emit(CloneProgressPayload {
                        task_id: self.task_id.clone(),
                        phase: p,
                        percent: pc,
                        message: msg,
                        error_kind: None,
                        repo: None,
                    });
                    self.last_emit = Instant::now();
                }
            }
        }
    }

    fn flush_pending<F: FnMut(CloneProgressPayload)>(&mut self, emit: &mut F) {
        if let Some((p, pc, msg)) = self.pending_emit.take() {
            emit(CloneProgressPayload {
                task_id: self.task_id.clone(),
                phase: p,
                percent: pc,
                message: msg,
                error_kind: None,
                repo: None,
            });
        }
    }

    fn recent_stderr(&self) -> String {
        self.recent_lines.iter().cloned().collect::<Vec<_>>().join("\n")
    }
}

enum WatchdogOutcome<T> {
    Ready(T),
    Cancelled,
    TimedOut,
}

async fn select_cancel_or_stall<F, T>(
    cancel_rx: &mut oneshot::Receiver<()>,
    fut: F,
) -> WatchdogOutcome<T>
where
    F: std::future::Future<Output = T>,
{
    let stall_sleep = tokio::time::sleep(GIT_CLONE_STALL_TIMEOUT);
    tokio::pin!(stall_sleep);
    tokio::select! {
        _ = &mut *cancel_rx => WatchdogOutcome::Cancelled,
        () = &mut stall_sleep => WatchdogOutcome::TimedOut,
        res = fut => WatchdogOutcome::Ready(res),
    }
}

async fn abort_clone_child(child: &mut tokio::process::Child, prepared: &PreparedClone) {
    let _ = child.kill().await;
    let _ = child.wait().await;
    cleanup_clone_dir(prepared);
}

async fn stream_clone_stderr<F>(
    child: &mut tokio::process::Child,
    mut stderr: tokio::process::ChildStderr,
    prepared: &PreparedClone,
    locale: AppLocale,
    cancel_rx: &mut oneshot::Receiver<()>,
    emit: &mut F,
) -> Result<String, (RemoteErrorKind, String)>
where
    F: FnMut(CloneProgressPayload),
{
    let mut buf = [0u8; 4096];
    let mut pending: Vec<u8> = Vec::new();
    let mut tracker = CloneProgressTracker::new(&prepared.task_id);

    loop {
        match select_cancel_or_stall(cancel_rx, stderr.read(&mut buf)).await {
            WatchdogOutcome::Cancelled => {
                abort_clone_child(child, prepared).await;
                return Err((
                    RemoteErrorKind::Cancelled,
                    pick(locale, "已取消克隆", "Clone cancelled").to_string(),
                ));
            }
            WatchdogOutcome::TimedOut => {
                abort_clone_child(child, prepared).await;
                return Err((
                    RemoteErrorKind::NetworkError,
                    pick(
                        locale,
                        "克隆长时间无响应已超时，请检查网络连接",
                        "Clone timed out with no progress; check network connection",
                    )
                    .to_string(),
                ));
            }
            WatchdogOutcome::Ready(Ok(0)) => {
                if !pending.is_empty() {
                    tracker.push_segment(&pending, emit);
                    pending.clear();
                }
                tracker.flush_pending(emit);
                return Ok(tracker.recent_stderr());
            }
            WatchdogOutcome::Ready(Ok(n)) => {
                pending.extend_from_slice(&buf[..n]);
                let mut start = 0;
                for idx in 0..pending.len() {
                    if pending[idx] == b'\r' || pending[idx] == b'\n' {
                        tracker.push_segment(&pending[start..idx], emit);
                        start = idx + 1;
                    }
                }
                if start > 0 {
                    pending.drain(..start);
                }
            }
            WatchdogOutcome::Ready(Err(err)) => {
                abort_clone_child(child, prepared).await;
                return Err((
                    RemoteErrorKind::Unknown,
                    redact_url_credentials(&err.to_string()),
                ));
            }
        }
    }
}

async fn await_clone_exit(
    child: &mut tokio::process::Child,
    prepared: &PreparedClone,
    locale: AppLocale,
    cancel_rx: &mut oneshot::Receiver<()>,
) -> Result<std::process::ExitStatus, (RemoteErrorKind, String)> {
    match select_cancel_or_stall(cancel_rx, child.wait()).await {
        WatchdogOutcome::Cancelled => {
            abort_clone_child(child, prepared).await;
            Err((
                RemoteErrorKind::Cancelled,
                pick(locale, "已取消克隆", "Clone cancelled").to_string(),
            ))
        }
        WatchdogOutcome::TimedOut => {
            abort_clone_child(child, prepared).await;
            Err((
                RemoteErrorKind::NetworkError,
                pick(locale, "等待克隆完成超时", "Timed out waiting for clone to finish").to_string(),
            ))
        }
        WatchdogOutcome::Ready(res) => res.map_err(|err| {
            cleanup_clone_dir(prepared);
            (
                RemoteErrorKind::Unknown,
                redact_url_credentials(&err.to_string()),
            )
        }),
    }
}

fn decode_tagged_error(raw: &str) -> (Option<RemoteErrorKind>, String) {
    if let Some(rest) = raw.strip_prefix(ERR_TAG_PREFIX) {
        if let Some((tag, msg)) = rest.split_once(ERR_TAG_SUFFIX) {
            let kind = match tag {
                "auth-required" => Some(RemoteErrorKind::AuthRequired),
                "ssh-key-rejected" => Some(RemoteErrorKind::SshKeyRejected),
                "host-key-unverified" => Some(RemoteErrorKind::HostKeyUnverified),
                "repo-not-found" => Some(RemoteErrorKind::RepoNotFound),
                "network-error" => Some(RemoteErrorKind::NetworkError),
                "invalid-input" => Some(RemoteErrorKind::InvalidInput),
                "cancelled" => Some(RemoteErrorKind::Cancelled),
                "unknown" => Some(RemoteErrorKind::Unknown),
                _ => None,
            };
            return (kind, msg.to_string());
        }
    }
    (None, raw.to_string())
}

fn remote_tracking_branch(upstream: &str, remotes: &[String]) -> Option<(String, String)> {
    let relative = upstream.trim().strip_prefix("refs/remotes/")?;
    split_remote_branch_name(relative, remotes).filter(|(remote, _)| remotes.contains(remote))
}

fn format_push_branches_summary(
    locale: AppLocale,
    pushed: &[String],
    up_to_date: &[String],
    failed: &[PushBranchFailure],
) -> String {
    if failed.is_empty() {
        return match (locale, pushed.len(), up_to_date.len()) {
            (AppLocale::ZhCn, 1, 0) => format!("已推送分支 {}", pushed[0]),
            (AppLocale::En, 1, 0) => format!("Pushed branch {}", pushed[0]),
            (AppLocale::ZhCn, 0, 1) => format!("分支 {} 已是最新", up_to_date[0]),
            (AppLocale::En, 0, 1) => format!("Branch {} is already up to date", up_to_date[0]),
            (AppLocale::ZhCn, p, 0) => format!("已推送 {p} 个分支"),
            (AppLocale::En, p, 0) => format!("Pushed {p} branches"),
            (AppLocale::ZhCn, 0, u) => format!("所选 {u} 个分支均已是最新"),
            (AppLocale::En, 0, u) => format!("All {u} selected branches are already up to date"),
            (AppLocale::ZhCn, p, u) => format!("已推送 {p} 个分支，{u} 个已是最新"),
            (AppLocale::En, p, u) => {
                let unit = if p == 1 { "branch" } else { "branches" };
                format!("Pushed {p} {unit}, {u} already up to date")
            }
        };
    }

    let failed_preview = failed
        .iter()
        .take(2)
        .map(|item| format!("{}: {}", item.branch, item.reason))
        .collect::<Vec<_>>()
        .join("; ");
    let failed_suffix = if failed.len() > 2 {
        match locale {
            AppLocale::ZhCn => " 等",
            AppLocale::En => ", ...",
        }
    } else {
        ""
    };

    match locale {
        AppLocale::ZhCn => {
            let mut parts = Vec::new();
            if !pushed.is_empty() {
                parts.push(format!("已推送 {} 个", pushed.len()));
            }
            if !up_to_date.is_empty() {
                parts.push(format!("{} 个已是最新", up_to_date.len()));
            }
            parts.push(format!(
                "{} 个失败：{failed_preview}{failed_suffix}",
                failed.len()
            ));
            parts.join("，")
        }
        AppLocale::En => {
            let mut parts = Vec::new();
            if !pushed.is_empty() {
                parts.push(format!("{} pushed", pushed.len()));
            }
            if !up_to_date.is_empty() {
                parts.push(format!("{} up to date", up_to_date.len()));
            }
            parts.push(format!(
                "{} failed: {failed_preview}{failed_suffix}",
                failed.len()
            ));
            parts.join(", ")
        }
    }
}

impl GitService {
    pub async fn fetch(&self, repo_path: &Path) -> Result<SyncResult, String> {
        self.fetch_with_options(repo_path, None, None).await
    }

    pub async fn fetch_with_options(
        &self,
        repo_path: &Path,
        remote: Option<&str>,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let cleaned_remote = remote.map(str::trim).filter(|s| !s.is_empty());

        if let Some(remote_name) = cleaned_remote {
            if !validate_remote_name(remote_name) {
                return Err(pick(locale, "非法的远端名称", "Invalid remote name").to_string());
            }
        }
        let remotes = self.list_remotes(repo_path).await?;

        let (used_remote, args): (Option<String>, Vec<&str>) =
            if let Some(remote_name) = cleaned_remote {
                if !remotes.iter().any(|r| r == remote_name) {
                    return Err(match locale {
                        AppLocale::ZhCn => format!("远程仓库 “{remote_name}” 不存在"),
                        AppLocale::En => format!("Remote repository '{remote_name}' does not exist"),
                    });
                }
                (
                    Some(remote_name.to_string()),
                    vec!["fetch", "--prune", "--", remote_name],
                )
            } else {
                if remotes.is_empty() {
                    return Err(pick(
                        locale,
                        "当前仓库未配置远程仓库",
                        "No remote repository configured",
                    )
                    .to_string());
                }
                (
                    default_remote_name(&remotes, locale).ok(),
                    vec!["fetch", "--all", "--prune"],
                )
            };

        self.run_remote_sync_action(
            repo_path,
            used_remote.as_deref(),
            &args,
            auth,
            "fetch",
            || match cleaned_remote {
                Some(name) => match locale {
                    AppLocale::ZhCn => format!("已获取远端 {name}"),
                    AppLocale::En => format!("Fetched remote {name}"),
                },
                None => pick(locale, "已同步远程引用", "Fetched remote refs").to_string(),
            },
        )
        .await
    }

    pub async fn pull(&self, repo_path: &Path) -> Result<SyncResult, String> {
        self.pull_with_options(repo_path, PullStrategy::Merge, false, None)
            .await
    }

    pub async fn pull_with_options(
        &self,
        repo_path: &Path,
        strategy: PullStrategy,
        autostash: bool,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        self.ensure_has_remote(repo_path).await?;
        let remotes = self.list_remotes(repo_path).await.unwrap_or_default();
        let upstream_remote = self
            .run_git(
                Some(repo_path),
                &["rev-parse", "--symbolic-full-name", "@{u}"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .ok()
            .and_then(|u| remote_tracking_branch(&u, &remotes))
            .map(|(r, _)| r)
            .or_else(|| {
                if remotes.iter().any(|r| r == "origin") {
                    Some("origin".to_string())
                } else {
                    remotes.first().cloned()
                }
            });

        let args = strategy.as_git_args(autostash);
        self.run_remote_sync_action(
            repo_path,
            upstream_remote.as_deref(),
            &args,
            auth,
            "pull",
            || pick(locale, "已拉取远程更新", "Pulled remote updates").to_string(),
        )
        .await
    }

    pub async fn push(&self, repo_path: &Path) -> Result<SyncResult, String> {
        self.push_with_force_options(repo_path, None, None, false, None)
            .await
    }

    pub async fn push_with_options(
        &self,
        repo_path: &Path,
        target_remote: Option<&str>,
        set_upstream: Option<bool>,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        self.push_with_force_options(repo_path, target_remote, set_upstream, false, auth)
            .await
    }

    pub async fn push_with_force_options(
        &self,
        repo_path: &Path,
        target_remote: Option<&str>,
        set_upstream: Option<bool>,
        force_with_lease: bool,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        self.push_current_branch(repo_path, None, target_remote, set_upstream, force_with_lease, auth)
            .await
    }

    pub(crate) async fn push_current_branch(
        &self,
        repo_path: &Path,
        expected_branch: Option<&str>,
        target_remote: Option<&str>,
        set_upstream: Option<bool>,
        force_with_lease: bool,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let remotes = self.list_remotes(repo_path).await?;
        let (default_remote, explicit_remote) = push_remote_names(&remotes, target_remote, locale)?;

        let current = self.current_branch(repo_path).await.ok_or_else(|| {
            pick(locale, "无法确定当前分支", "Cannot determine the current branch").to_string()
        })?;
        // 批量任务排队或等待凭据期间，外部工具可能已经切走了用户确认的分支。
        if expected_branch.is_some_and(|name| name != current) {
            return Err(pick(
                locale,
                "当前分支已切换，请刷新后重新确认推送",
                "The current branch has changed. Refresh and confirm the push again.",
            )
            .to_string());
        }
        let refs = self.branch_push_refs(repo_path, &current).await?;
        let has_upstream = refs.has_upstream(&remotes, explicit_remote, locale)?;
        let implicit_upstream = explicit_remote.is_none() && has_upstream;
        let remote = if implicit_upstream {
            refs.push_remote.as_str()
        } else {
            explicit_remote.unwrap_or(&default_remote)
        };
        let mut args = vec!["push"];
        if force_with_lease {
            let blocked_branch = std::iter::once(current.as_str())
                .chain(refs.upstream_branch())
                .find(|name| is_protected_branch_name(name));
            if let Some(protected) = blocked_branch {
                return Err(match locale {
                    AppLocale::ZhCn => format!(
                        "禁止对受保护主分支「{protected}」执行安全强推（--force-with-lease），请先拉取合并或切换至功能分支"
                    ),
                    AppLocale::En => format!(
                        "Force push (--force-with-lease) is blocked on protected branch '{protected}'. Pull and merge, or push a feature branch instead."
                    ),
                });
            }
            args.push("--force-with-lease");
        }

        // 总览和强推只允许已确认的分支，防止 matching、remote.*.push 或 followTags 扩大范围。
        let single_branch = expected_branch.is_some() || force_with_lease;
        let refspec = if single_branch {
            let target = match (explicit_remote, has_upstream) {
                (Some(_), _) => Some(current.as_str()),
                (None, false) if refs.push_remote.is_empty() || refs.push_remote == remote => {
                    Some(current.as_str())
                }
                (None, true)
                    if !refs.upstream.is_empty()
                        && refs.push == refs.upstream
                        && refs.push_remote == refs.remote
                        && remotes.contains(&refs.remote) =>
                {
                    refs.upstream_branch()
                }
                _ => None,
            }
            .ok_or_else(|| {
                pick(
                    locale,
                    "无法确认推送目标，请检查远端和推送配置",
                    "Cannot verify the push target. Check the remote and push configuration.",
                )
                .to_string()
            })?;
            args.push("--no-follow-tags");
            format!("refs/heads/{current}:refs/heads/{target}")
        } else {
            "HEAD".to_string()
        };

        // 只有手动普通推送且已有上游时才交给 Git 选择默认目标。
        if single_branch || !implicit_upstream {
            if !has_upstream
                && (explicit_remote.is_none() || set_upstream.unwrap_or(remote == default_remote))
            {
                args.push("-u");
            }
            args.extend(["--", remote, &refspec]);
        }
        self.run_remote_sync_action(
            repo_path,
            Some(remote),
            &args,
            auth,
            "push",
            || {
                if force_with_lease {
                    pick(
                        locale,
                        "已通过安全强推同步至远端",
                        "Force-pushed with lease to remote",
                    )
                    .to_string()
                } else {
                    pick(locale, "已推送提交至远端", "Pushed commits to remote").to_string()
                }
            },
        )
        .await
    }

    pub async fn push_branches(
        &self,
        repo_path: &Path,
        branches: &[String],
    ) -> Result<PushBranchesResult, String> {
        self.push_branches_with_force_options(repo_path, branches, None, None, false, None)
            .await
    }

    pub async fn push_branches_with_options(
        &self,
        repo_path: &Path,
        branches: &[String],
        target_remote: Option<&str>,
        set_upstream: Option<bool>,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<PushBranchesResult, String> {
        self.push_branches_with_force_options(
            repo_path,
            branches,
            target_remote,
            set_upstream,
            false,
            auth,
        )
        .await
    }

    pub async fn push_branches_with_force_options(
        &self,
        repo_path: &Path,
        branches: &[String],
        target_remote: Option<&str>,
        set_upstream: Option<bool>,
        force_with_lease: bool,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<PushBranchesResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        let unique_branches = validate_unique_push_branches(branches, locale)?;
        let remotes = self.list_remotes(repo_path).await?;
        let (default_remote, explicit_remote) = push_remote_names(&remotes, target_remote, locale)?;
        let local_upstreams = self.push_refs(repo_path, &unique_branches).await?;

        let PlannedBranchPush {
            batches,
            mut outcomes,
        } = plan_branch_push_batches(
            &unique_branches,
            &local_upstreams,
            &remotes,
            &default_remote,
            explicit_remote,
            set_upstream,
            force_with_lease,
            locale,
        )?;

        let pushed_remotes = self
            .execute_push_batches(repo_path, batches, force_with_lease, auth, &mut outcomes)
            .await?;

        let (pushed, up_to_date, failed) =
            collect_push_branch_outcomes(&unique_branches, &mut outcomes, locale);

        if !pushed.is_empty() || !up_to_date.is_empty() {
            for r in &pushed_remotes {
                self.maybe_approve_remote_auth(repo_path, r, auth).await;
            }
        }

        finalize_push_branches_result(locale, pushed, up_to_date, failed)
    }

    async fn execute_push_batches(
        &self,
        repo_path: &Path,
        batches: Vec<PushBatch>,
        force_with_lease: bool,
        auth: Option<&RemoteAuthInput>,
        outcomes: &mut HashMap<String, PushRefOutcome>,
    ) -> Result<Vec<String>, String> {
        let locale = self.locale.current();
        let askpass_guard = match auth {
            Some(a) => Some(AskpassGuard::create(a)?),
            None => None,
        };
        let extra_env = askpass_guard
            .as_ref()
            .map(AskpassGuard::env_vars)
            .unwrap_or_default();
        let mut pushed_remotes = Vec::new();

        for batch in batches {
            let batch_remote = batch.remote.clone();
            for chunk in batch.items.chunks(MAX_REFSPECS_PER_PUSH) {
                let refspecs: Vec<String> = chunk
                    .iter()
                    .map(|item| {
                        format!("refs/heads/{}:refs/heads/{}", item.local_branch, item.remote_branch)
                    })
                    .collect();
                let mut args: Vec<&str> = vec!["push", "--porcelain"];
                if force_with_lease {
                    args.extend(["--force-with-lease", "--no-follow-tags"]);
                }
                if batch.set_upstream {
                    args.push("-u");
                }
                args.push("--");
                args.push(&batch.remote);
                for refspec in &refspecs {
                    args.push(refspec);
                }

                let mut exec_envs = extra_env.clone();
                exec_envs.push(("LC_MESSAGES".to_string(), "C".to_string()));

                match self
                    .run_git_output_with_options(
                        &args,
                        GitExecOptions {
                            cwd: Some(repo_path),
                            bypass_credential_helper: askpass_guard.is_some(),
                            extra_env: &exec_envs,
                            limit: GIT_NETWORK_TIMEOUT,
                            ..Default::default()
                        },
                    )
                    .await
                {
                    Err(exec_err) => {
                        let cleaned = redact_url_credentials(&exec_err);
                        for item in chunk {
                            outcomes.insert(
                                item.local_branch.clone(),
                                PushRefOutcome::Failed(cleaned.clone()),
                            );
                        }
                    }
                    Ok(output) => {
                        let stdout_text = String::from_utf8_lossy(&output.stdout);
                        for status in parse_push_porcelain_output(&stdout_text) {
                            outcomes.insert(status.local_branch, status.outcome);
                        }

                        if output.status.success() && !pushed_remotes.contains(&batch_remote) {
                            pushed_remotes.push(batch_remote.clone());
                        }

                        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                        let stdout_trimmed = stdout_text.trim().to_string();
                        let fallback_err = redact_url_credentials(if !stderr.is_empty() {
                            &stderr
                        } else if !stdout_trimmed.is_empty() {
                            &stdout_trimmed
                        } else {
                            pick(locale, "Git 命令执行失败", "Git command failed")
                        });

                        for item in chunk {
                            if !outcomes.contains_key(&item.local_branch) {
                                let outcome = if output.status.success() {
                                    PushRefOutcome::UpToDate
                                } else {
                                    PushRefOutcome::Failed(fallback_err.clone())
                                };
                                outcomes.insert(item.local_branch.clone(), outcome);
                            }
                        }
                    }
                }
            }
        }

        drop(askpass_guard);
        Ok(pushed_remotes)
    }

    pub async fn list_remote_infos(&self, repo_path: &Path) -> Result<Vec<RemoteInfo>, String> {
        self.ensure_repo_dir(repo_path)?;
        let (verbose_bytes, upstream_bytes) = tokio::try_join!(
            self.run_git_raw_no_locks(Some(repo_path), &["remote", "-v"], GIT_PROBE_TIMEOUT),
            self.run_git_raw_no_locks(
                Some(repo_path),
                &[
                    "for-each-ref",
                    "--format=%(refname:lstrip=2)%1f%(upstream)%1e",
                    "refs/heads",
                ],
                GIT_PROBE_TIMEOUT,
            ),
        )?;

        let verbose_raw = String::from_utf8_lossy(&verbose_bytes);
        let preliminary = parse_remotes_verbose(&verbose_raw, &HashMap::new());
        let remote_names: Vec<String> = preliminary.iter().map(|r| r.name.clone()).collect();
        let upstreams = parse_local_upstreams_output(&String::from_utf8_lossy(&upstream_bytes));

        let mut tracked_counts: HashMap<String, u32> = HashMap::new();
        for raw_up in upstreams.values() {
            if let Some(rel) = raw_up.strip_prefix("refs/remotes/") {
                if let Some((remote_name, _)) = split_remote_branch_name(rel, &remote_names) {
                    *tracked_counts.entry(remote_name).or_insert(0) += 1;
                }
            }
        }

        Ok(parse_remotes_verbose(&verbose_raw, &tracked_counts))
    }

    pub async fn add_remote(
        &self,
        repo_path: &Path,
        name: &str,
        url: &str,
        push_url: Option<&str>,
        fetch_after: bool,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<RemoteInfo, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        let trimmed_name = name.trim();
        if !validate_remote_name(trimmed_name) {
            return Err(pick(locale, "非法的远端名称", "Invalid remote name").to_string());
        }
        let trimmed_url = url.trim();
        if !validate_remote_url(trimmed_url) {
            return Err(pick(locale, "非法的远程仓库地址", "Invalid remote URL").to_string());
        }
        let cleaned_push = push_url.map(str::trim).filter(|s| !s.is_empty());
        if let Some(p) = cleaned_push {
            if !validate_remote_url(p) {
                return Err(pick(locale, "非法的推送地址", "Invalid push URL").to_string());
            }
        }

        let existing = self.list_remotes(repo_path).await?;
        if existing.iter().any(|r| r == trimmed_name) {
            return Err(match locale {
                AppLocale::ZhCn => format!("远程仓库 “{trimmed_name}” 已存在"),
                AppLocale::En => format!("Remote '{trimmed_name}' already exists"),
            });
        }

        self.run_git(
            Some(repo_path),
            &["remote", "add", "--", trimmed_name, trimmed_url],
            GIT_IO_TIMEOUT,
        )
        .await?;

        if let Some(p) = cleaned_push {
            if p != trimmed_url {
                self.run_git(
                    Some(repo_path),
                    &["remote", "set-url", "--push", "--", trimmed_name, p],
                    GIT_IO_TIMEOUT,
                )
                .await?;
            }
        }

        if fetch_after {
            self.fetch_with_options(repo_path, Some(trimmed_name), auth)
                .await?;
        }

        let all = self.list_remote_infos(repo_path).await?;
        all.into_iter()
            .find(|r| r.name == trimmed_name)
            .ok_or_else(|| {
                pick(
                    locale,
                    "已添加远端但未能读取其配置",
                    "Added remote but failed to reload its configuration",
                )
                .to_string()
            })
    }

    pub async fn update_remote(
        &self,
        repo_path: &Path,
        old_name: &str,
        new_name: &str,
        fetch_url: &str,
        push_url: Option<&str>,
    ) -> Result<RemoteInfo, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        let old_trimmed = old_name.trim();
        let new_trimmed = new_name.trim();
        let url_trimmed = fetch_url.trim();
        if !validate_remote_name(old_trimmed) || !validate_remote_name(new_trimmed) {
            return Err(pick(locale, "非法的远端名称", "Invalid remote name").to_string());
        }
        if !validate_remote_url(url_trimmed) {
            return Err(pick(locale, "非法的远程仓库地址", "Invalid remote URL").to_string());
        }
        let cleaned_push = push_url.map(str::trim).filter(|s| !s.is_empty());
        if let Some(p) = cleaned_push {
            if !validate_remote_url(p) {
                return Err(pick(locale, "非法的推送地址", "Invalid push URL").to_string());
            }
        }

        let existing = self.list_remotes(repo_path).await?;
        if !existing.iter().any(|r| r == old_trimmed) {
            return Err(match locale {
                AppLocale::ZhCn => format!("远程仓库 “{old_trimmed}” 不存在"),
                AppLocale::En => format!("Remote '{old_trimmed}' does not exist"),
            });
        }
        if old_trimmed != new_trimmed && existing.iter().any(|r| r == new_trimmed) {
            return Err(match locale {
                AppLocale::ZhCn => format!("远程仓库 “{new_trimmed}” 已存在"),
                AppLocale::En => format!("Remote '{new_trimmed}' already exists"),
            });
        }

        if old_trimmed != new_trimmed {
            self.run_git(
                Some(repo_path),
                &["remote", "rename", "--", old_trimmed, new_trimmed],
                GIT_IO_TIMEOUT,
            )
            .await?;
        }

        self.run_git(
            Some(repo_path),
            &["remote", "set-url", "--", new_trimmed, url_trimmed],
            GIT_IO_TIMEOUT,
        )
        .await?;

        let push_cfg_key = format!("remote.{new_trimmed}.pushurl");
        if let Some(p) = cleaned_push.filter(|p| *p != url_trimmed) {
            self.run_git(
                Some(repo_path),
                &["remote", "set-url", "--push", "--", new_trimmed, p],
                GIT_IO_TIMEOUT,
            )
            .await?;
        } else {
            let _ = self
                .run_git(
                    Some(repo_path),
                    &["config", "--unset-all", &push_cfg_key],
                    GIT_PROBE_TIMEOUT,
                )
                .await;
        }

        let all = self.list_remote_infos(repo_path).await?;
        all.into_iter()
            .find(|r| r.name == new_trimmed)
            .ok_or_else(|| {
                pick(
                    locale,
                    "已更新远端但未能读取其配置",
                    "Updated remote but failed to reload its configuration",
                )
                .to_string()
            })
    }

    pub async fn remove_remote(&self, repo_path: &Path, name: &str) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = name.trim();
        if !validate_remote_name(trimmed) {
            return Err(pick(locale, "非法的远端名称", "Invalid remote name").to_string());
        }
        self.run_git(
            Some(repo_path),
            &["remote", "remove", "--", trimmed],
            GIT_IO_TIMEOUT,
        )
        .await?;
        Ok(())
    }

    pub async fn probe_remote(
        &self,
        url: &str,
        repo_path: Option<&Path>,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<RemoteProbeResult, String> {
        let locale = self.locale.current();
        let trimmed = url.trim();
        if trimmed.is_empty() {
            return Err(pick(locale, "远程仓库地址不能为空", "Remote URL cannot be empty").to_string());
        }

        let target = if let Some(dir) = repo_path {
            if self
                .list_remotes(dir)
                .await
                .is_ok_and(|list| list.iter().any(|r| r == trimmed))
            {
                self.resolve_remote_url(dir, trimmed)
                    .await
                    .unwrap_or_else(|| trimmed.to_string())
            } else {
                trimmed.to_string()
            }
        } else {
            trimmed.to_string()
        };

        if !validate_remote_url(&target) {
            return Err(encode_tagged_error(
                RemoteErrorKind::InvalidInput,
                pick(locale, "非法的远程仓库地址", "Invalid remote URL"),
            ));
        }

        let started = Instant::now();
        match self
            .run_git_remote_text(
                repo_path,
                &["ls-remote", "--symref", "--", &target, "HEAD", "refs/heads/*"],
                auth,
                GIT_REMOTE_PROBE_TIMEOUT,
            )
            .await
        {
            Ok(stdout) => {
                let latency_ms = started.elapsed().as_millis() as u64;
                if let Some(a) = auth.filter(|a| a.save_to_keychain) {
                    self.approve_git_credential(&target, a).await;
                }
                let (default_branch, branches) = parse_ls_remote_output(&stdout);
                Ok(RemoteProbeResult {
                    reachable: true,
                    default_branch,
                    branches,
                    latency_ms,
                    error_kind: None,
                    error_message: None,
                })
            }
            Err(tagged_err) => {
                let latency_ms = started.elapsed().as_millis() as u64;
                let (kind, clean_msg) = decode_tagged_error(&tagged_err);
                Ok(RemoteProbeResult {
                    reachable: false,
                    default_branch: None,
                    branches: Vec::new(),
                    latency_ms,
                    error_kind: Some(kind.unwrap_or_else(|| classify_remote_error(&clean_msg))),
                    error_message: Some(clean_msg),
                })
            }
        }
    }

    pub fn resolve_clone_candidate(&self, parent_dir: &str, folder_name: &str) -> Option<PathBuf> {
        let parent_trimmed = parent_dir.trim();
        let folder_trimmed = folder_name.trim();
        if parent_trimmed.is_empty() || !validate_folder_name(folder_trimmed) {
            return None;
        }
        let parent = Path::new(parent_trimmed);
        let base = std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
        Some(base.join(folder_trimmed))
    }

    pub fn check_clone_path(
        &self,
        parent_dir: &str,
        folder_name: &str,
        existing_repo_id: Option<String>,
    ) -> ClonePathCheck {
        let parent_trimmed = parent_dir.trim();
        let folder_trimmed = folder_name.trim();
        if parent_trimmed.is_empty()
            || parent_trimmed.starts_with('-')
            || !validate_folder_name(folder_trimmed)
        {
            return ClonePathCheck {
                target_path: String::new(),
                status: "invalid".to_string(),
                existing_repo_id: None,
            };
        }

        let parent = Path::new(parent_trimmed);
        if !parent.exists() || !parent.is_dir() {
            return ClonePathCheck {
                target_path: parent.join(folder_trimmed).to_string_lossy().into_owned(),
                status: "parent-missing".to_string(),
                existing_repo_id: None,
            };
        }

        let canon_parent = std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
        let target = canon_parent.join(folder_trimmed);
        let target_str = target.to_string_lossy().into_owned();

        if !target.exists() {
            return ClonePathCheck {
                target_path: target_str,
                status: "available".to_string(),
                existing_repo_id: None,
            };
        }

        if !target.is_dir() {
            return ClonePathCheck {
                target_path: target_str,
                status: "not-a-dir".to_string(),
                existing_repo_id: None,
            };
        }

        let is_non_empty = std::fs::read_dir(&target)
            .map(|mut entries| entries.next().is_some())
            .unwrap_or(true);

        ClonePathCheck {
            target_path: target_str,
            status: if is_non_empty {
                "non-empty".to_string()
            } else {
                "empty-dir".to_string()
            },
            existing_repo_id,
        }
    }

    pub fn resolve_default_clone_dir(&self, stored: Option<String>) -> Option<String> {
        if let Some(dir) = stored {
            let trimmed = dir.trim();
            if !trimmed.is_empty() && Path::new(trimmed).is_dir() {
                return Some(trimmed.to_string());
            }
        }

        let home = env::var_os("HOME")
            .or_else(|| env::var_os("USERPROFILE"))
            .map(PathBuf::from)?;
        let docs = home.join("Documents");
        if docs.is_dir() {
            return Some(docs.to_string_lossy().into_owned());
        }
        if home.is_dir() {
            return Some(home.to_string_lossy().into_owned());
        }
        None
    }

    pub fn prepare_clone(&self, request: CloneRepoRequest) -> Result<PreparedClone, String> {
        let locale = self.locale.current();
        let url = request.url.trim().to_string();
        if !validate_remote_url(&url) {
            return Err(encode_tagged_error(
                RemoteErrorKind::InvalidInput,
                pick(locale, "非法的远程仓库地址", "Invalid remote URL"),
            ));
        }

        let parent_trimmed = request.parent_dir.trim();
        let folder_trimmed = request.folder_name.trim();
        if parent_trimmed.is_empty() || !validate_folder_name(folder_trimmed) {
            return Err(pick(
                locale,
                "请填写合法的保存位置与文件夹名称",
                "Please provide a valid save directory and folder name",
            )
            .to_string());
        }

        let parent = Path::new(parent_trimmed);
        if !parent.exists() || !parent.is_dir() {
            return Err(pick(
                locale,
                "本地保存位置不存在，请重新选择目录",
                "Local save directory does not exist",
            )
            .to_string());
        }

        let branch = request
            .branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        if let Some(ref b) = branch {
            if !validate_branch_name(b) {
                return Err(pick(locale, "非法的目标分支名称", "Invalid target branch name").to_string());
            }
        }

        let canon_parent = std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
        let target_path = canon_parent.join(folder_trimmed);
        let dir_existed_before = target_path.exists();

        if dir_existed_before {
            if !target_path.is_dir() {
                return Err(pick(
                    locale,
                    "目标路径已存在且不是目录",
                    "Target path exists and is not a directory",
                )
                .to_string());
            }
            let non_empty = std::fs::read_dir(&target_path)
                .map_err(|err| match locale {
                    AppLocale::ZhCn => format!("检查目标目录失败: {err}"),
                    AppLocale::En => format!("Failed to inspect target directory: {err}"),
                })?
                .next()
                .is_some();
            if non_empty {
                return Err(pick(
                    locale,
                    "目标文件夹非空，请换用新的文件夹名称",
                    "Target folder is not empty; choose a different folder name",
                )
                .to_string());
            }
        }

        Ok(PreparedClone {
            task_id: Uuid::new_v4().to_string(),
            url,
            parent_dir_canon: canon_parent.to_string_lossy().into_owned(),
            target_path_str: target_path.to_string_lossy().into_owned(),
            target_path,
            dir_existed_before,
            branch,
            depth: request.depth.filter(|&d| d > 0),
            recurse_submodules: request.recurse_submodules,
            group_id: request
                .group_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
        })
    }

    pub async fn run_clone_process<F>(
        &self,
        prepared: &PreparedClone,
        auth: Option<&RemoteAuthInput>,
        mut cancel_rx: oneshot::Receiver<()>,
        mut emit: F,
    ) -> Result<(), (RemoteErrorKind, String)>
    where
        F: FnMut(CloneProgressPayload),
    {
        let locale = self.locale.current();
        let askpass_guard = match auth {
            Some(a) => Some(AskpassGuard::create(a).map_err(|e| (RemoteErrorKind::InvalidInput, e))?),
            None => None,
        };

        let mut cmd = Command::new("git");
        cmd.arg("-c").arg("core.quotepath=false");
        if askpass_guard.is_some() {
            cmd.arg("-c").arg("credential.helper=");
        }
        cmd.arg("clone").arg("--progress");
        if let Some(ref b) = prepared.branch {
            cmd.arg("--branch").arg(b);
        }
        if let Some(d) = prepared.depth {
            cmd.arg("--depth").arg(d.to_string());
        }
        if prepared.recurse_submodules {
            cmd.arg("--recurse-submodules");
        }
        cmd.arg("--")
            .arg(&prepared.url)
            .arg(&prepared.target_path_str);

        cmd.env("GIT_TERMINAL_PROMPT", "0");
        cmd.env("LC_MESSAGES", "C");
        if let Some(ref guard) = askpass_guard {
            for (k, v) in guard.env_vars() {
                cmd.env(k, v);
            }
        }
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::null());
        cmd.stderr(Stdio::piped());

        let mut child = cmd.spawn().map_err(|err| {
            let msg = if err.kind() == std::io::ErrorKind::NotFound {
                pick(
                    locale,
                    "未在本机 PATH 中找到 git 可执行文件",
                    "git executable not found in PATH",
                )
                .to_string()
            } else {
                match locale {
                    AppLocale::ZhCn => format!("启动 git clone 失败: {err}"),
                    AppLocale::En => format!("Failed to spawn git clone: {err}"),
                }
            };
            (RemoteErrorKind::Unknown, msg)
        })?;

        emit(CloneProgressPayload {
            task_id: prepared.task_id.clone(),
            phase: "starting".to_string(),
            percent: None,
            message: pick(locale, "正在连接远程仓库…", "Connecting to remote repository…")
                .to_string(),
            error_kind: None,
            repo: None,
        });

        let stderr = child.stderr.take().ok_or_else(|| {
            (
                RemoteErrorKind::Unknown,
                pick(locale, "无法读取克隆进程输出", "Failed to capture clone output").to_string(),
            )
        })?;

        let recent_stderr = stream_clone_stderr(
            &mut child,
            stderr,
            prepared,
            locale,
            &mut cancel_rx,
            &mut emit,
        )
        .await?;

        let status = await_clone_exit(&mut child, prepared, locale, &mut cancel_rx).await?;
        drop(askpass_guard);

        if !status.success() {
            cleanup_clone_dir(prepared);
            let redacted = redact_url_credentials(&recent_stderr);
            let kind = classify_remote_error(&redacted);
            let msg = if redacted.trim().is_empty() {
                pick(locale, "克隆远程仓库失败", "Failed to clone remote repository").to_string()
            } else {
                redacted
            };
            return Err((kind, msg));
        }

        if let Some(a) = auth.filter(|a| a.save_to_keychain) {
            self.approve_git_credential(&prepared.url, a).await;
        }

        Ok(())
    }

    pub async fn approve_git_credential(&self, url: &str, auth: &RemoteAuthInput) {
        if !auth.save_to_keychain || auth.secret.is_empty() {
            return;
        }
        if auth.username.chars().any(|c| c == '\r' || c == '\n' || c == '\0')
            || auth.secret.chars().any(|c| c == '\r' || c == '\n' || c == '\0')
        {
            return;
        }
        let Some((protocol, host)) = extract_http_credential_target(url) else {
            return;
        };
        let payload = format!(
            "protocol={protocol}\nhost={host}\nusername={}\npassword={}\n\n",
            auth.username, auth.secret
        );
        let _ = self
            .run_git_output_with_options(
                &["credential", "approve"],
                GitExecOptions {
                    stdin_bytes: Some(payload.as_bytes()),
                    limit: GIT_PROBE_TIMEOUT,
                    ..Default::default()
                },
            )
            .await;
    }

    async fn resolve_remote_url(&self, repo_path: &Path, remote_name: &str) -> Option<String> {
        self.run_git(
            Some(repo_path),
            &["remote", "get-url", "--", remote_name],
            GIT_PROBE_TIMEOUT,
        )
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    }

    async fn maybe_approve_remote_auth(
        &self,
        repo_path: &Path,
        remote_name: &str,
        auth: Option<&RemoteAuthInput>,
    ) {
        if let Some(a) = auth.filter(|a| a.save_to_keychain) {
            if let Some(url) = self.resolve_remote_url(repo_path, remote_name).await {
                self.approve_git_credential(&url, a).await;
            }
        }
    }

    async fn run_git_remote_text(
        &self,
        cwd: Option<&Path>,
        args: &[&str],
        auth: Option<&RemoteAuthInput>,
        limit: Duration,
    ) -> Result<String, String> {
        let locale = self.locale.current();
        let guard = match auth {
            Some(a) => Some(AskpassGuard::create(a)?),
            None => None,
        };
        let mut envs = guard.as_ref().map(AskpassGuard::env_vars).unwrap_or_default();
        envs.push(("LC_MESSAGES".to_string(), "C".to_string()));
        envs.push(("GIT_EDITOR".to_string(), "true".to_string()));
        envs.push(("GIT_SEQUENCE_EDITOR".to_string(), "true".to_string()));

        let output = self
            .run_git_output_with_options(
                args,
                GitExecOptions {
                    cwd,
                    bypass_credential_helper: guard.is_some(),
                    extra_env: &envs,
                    limit,
                    ..Default::default()
                },
            )
            .await?;
        drop(guard);

        if !output.status.success() {
            let raw_msg = extract_git_failure_detail(
                &output.stderr,
                &output.stdout,
                pick(locale, "Git 命令执行失败", "Git command failed"),
            );
            let kind = classify_remote_error(&raw_msg);
            return Err(encode_tagged_error(kind, &raw_msg));
        }

        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    pub(super) async fn run_remote_sync_action(
        &self,
        repo_path: &Path,
        remote_name: Option<&str>,
        args: &[&str],
        auth: Option<&RemoteAuthInput>,
        action: &str,
        fallback: impl FnOnce() -> String,
    ) -> Result<SyncResult, String> {
        let output = self
            .run_git_remote_text(Some(repo_path), args, auth, GIT_NETWORK_TIMEOUT)
            .await?;
        if let Some(remote) = remote_name {
            self.maybe_approve_remote_auth(repo_path, remote, auth)
                .await;
        }
        Ok(SyncResult {
            action: action.to_string(),
            summary: summarize_sync_output(&output, fallback),
        })
    }

    pub(super) async fn resolve_default_remote(&self, repo_path: &Path) -> Result<String, String> {
        let locale = self.locale.current();
        let remotes = self.list_remotes(repo_path).await?;
        default_remote_name(&remotes, locale)
    }

    pub(super) async fn list_remotes(&self, repo_path: &Path) -> Result<Vec<String>, String> {
        let bytes = self
            .run_git_raw_no_locks(Some(repo_path), &["remote"], GIT_PROBE_TIMEOUT)
            .await?;
        let raw = String::from_utf8_lossy(&bytes);
        Ok(raw
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(ToString::to_string)
            .collect())
    }

    async fn remote_refs_snapshot(&self, repo_path: &Path) -> Option<Vec<u8>> {
        self.run_git_raw_no_locks(
            Some(repo_path),
            &[
                "for-each-ref",
                "--format=%(refname)%00%(objectname)",
                "refs/remotes",
                "refs/tags",
            ],
            GIT_PROBE_TIMEOUT,
        )
        .await
        .ok()
    }

    /// 后台静默获取远程更新（不触发交互式认证提示，保留本机已保存凭据）：
    /// 若远端引用发生变化返回 `true`；无远端、无变化或静默失败返回 `false`。
    pub async fn fetch_unattended_if_changed(&self, repo_path: &Path) -> bool {
        if !repo_path.is_dir() {
            return false;
        }
        let Ok(remotes) = self.list_remotes(repo_path).await else {
            return false;
        };
        if remotes.is_empty() {
            return false;
        }

        let before = self.remote_refs_snapshot(repo_path).await;
        let envs = [
            ("GIT_TERMINAL_PROMPT".to_string(), "0".to_string()),
            ("GIT_ASKPASS".to_string(), String::new()),
            ("SSH_ASKPASS".to_string(), String::new()),
            ("GCM_INTERACTIVE".to_string(), "never".to_string()),
            ("SSH_ASKPASS_REQUIRE".to_string(), "never".to_string()),
            ("LC_MESSAGES".to_string(), "C".to_string()),
        ];

        let Ok(output) = self
            .run_git_output_with_options(
                &["-c", "core.askPass=", "fetch", "--all", "--prune"],
                GitExecOptions {
                    cwd: Some(repo_path),
                    extra_env: &envs,
                    limit: Duration::from_secs(30),
                    ..Default::default()
                },
            )
            .await
        else {
            return false;
        };

        if !output.status.success() {
            return false;
        }

        let after = self.remote_refs_snapshot(repo_path).await;
        match (before, after) {
            (Some(prev), Some(next)) => prev != next,
            (None, Some(next)) => !next.is_empty(),
            _ => false,
        }
    }

    async fn ensure_has_remote(&self, repo_path: &Path) -> Result<(), String> {
        let locale = self.locale.current();
        if self.list_remotes(repo_path).await?.is_empty() {
            return Err(pick(
                locale,
                "当前仓库未配置远程仓库",
                "No remote repository configured",
            )
            .to_string());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command as StdCommand;
    use std::sync::Arc;

    use tempfile::tempdir;

    use super::*;
    use crate::git::tests::{add_bare_remote, fixture_git, init_temp_repo};
    use crate::i18n::LocaleState;

    #[test]
    fn validates_remote_names_urls_and_folder_names() {
        assert!(validate_remote_name("origin"));
        assert!(validate_remote_name("upstream-mirror"));
        assert!(!validate_remote_name(""));
        assert!(!validate_remote_name("--exec"));
        assert!(!validate_remote_name("bad name"));

        assert!(validate_remote_url("https://github.com/DeveloperDawn/MonoGit.git"));
        assert!(validate_remote_url("git@github.com:DeveloperDawn/MonoGit.git"));
        assert!(validate_remote_url("ssh://git@git.example.com:2222/team/app.git"));
        assert!(validate_remote_url("file:///tmp/bare-repo.git"));
        assert!(validate_remote_url("/tmp/My Repos/demo.git"));

        assert!(!validate_remote_url(""));
        assert!(!validate_remote_url("--upload-pack=evil"));
        assert!(!validate_remote_url("ext::sh -c touch% /tmp/pwn"));
        assert!(!validate_remote_url("FD::1"));
        assert!(!validate_remote_url("https://github.com/bad\nurl"));
        assert!(!validate_remote_url("https://"));

        assert!(validate_folder_name("MonoGit"));
        assert!(validate_folder_name("my-app.v2"));
        assert!(!validate_folder_name(""));
        assert!(!validate_folder_name(".."));
        assert!(!validate_folder_name("a/b"));
        assert!(!validate_folder_name("-bad"));
    }

    #[test]
    fn extracts_url_meta_and_http_credential_targets() {
        assert_eq!(
            extract_url_meta("https://token@github.com/DeveloperDawn/MonoGit.git"),
            (
                "https".to_string(),
                Some("github.com".to_string()),
                Some("https://github.com/DeveloperDawn/MonoGit".to_string()),
            )
        );
        assert_eq!(
            extract_url_meta("git@github.com:DeveloperDawn/MonoGit.git"),
            (
                "ssh".to_string(),
                Some("github.com".to_string()),
                Some("https://github.com/DeveloperDawn/MonoGit".to_string()),
            )
        );
        assert_eq!(
            extract_url_meta("ssh://git@gitlab.corp.local:2222/team/app.git"),
            (
                "ssh".to_string(),
                Some("gitlab.corp.local".to_string()),
                Some("https://gitlab.corp.local/team/app".to_string()),
            )
        );
        assert_eq!(
            extract_url_meta("git@work-alias:team/app.git"),
            ("ssh".to_string(), Some("work-alias".to_string()), None)
        );
        assert_eq!(
            extract_url_meta("/tmp/local-bare.git"),
            ("file".to_string(), None, None)
        );

        assert_eq!(
            extract_http_credential_target("https://user:pass@git.corp.local:8443/org/repo.git"),
            Some(("https".to_string(), "git.corp.local:8443".to_string()))
        );
        assert_eq!(
            extract_http_credential_target("git@github.com:org/repo.git"),
            None
        );
    }

    #[test]
    fn parses_remotes_verbose_with_separate_push_url_and_default_origin() {
        let raw = concat!(
            "upstream\thttps://github.com/org/MonoGit.git (fetch)\n",
            "upstream\thttps://github.com/org/MonoGit.git (push)\n",
            "origin\thttps://github.com/me/MonoGit.git (fetch)\n",
            "origin\tgit@github.com:me/MonoGit.git (push)\n",
        );
        let mut tracked = HashMap::new();
        tracked.insert("origin".to_string(), 2);

        let parsed = parse_remotes_verbose(raw, &tracked);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].name, "origin");
        assert!(parsed[0].is_default);
        assert_eq!(parsed[0].tracked_branch_count, 2);
        assert_eq!(
            parsed[0].push_url.as_deref(),
            Some("git@github.com:me/MonoGit.git")
        );

        assert_eq!(parsed[1].name, "upstream");
        assert!(!parsed[1].is_default);
        assert_eq!(parsed[1].push_url, None);
    }

    #[test]
    fn parses_ls_remote_and_clone_progress() {
        let ls = concat!(
            "ref: refs/heads/main\tHEAD\n",
            "1111111111111111111111111111111111111111\tHEAD\n",
            "2222222222222222222222222222222222222222\trefs/heads/develop\n",
            "1111111111111111111111111111111111111111\trefs/heads/main\n",
        );
        let (def, branches) = parse_ls_remote_output(ls);
        assert_eq!(def.as_deref(), Some("main"));
        assert_eq!(branches, vec!["main".to_string(), "develop".to_string()]);

        assert_eq!(
            parse_clone_progress_line("remote: Compressing objects:  45% (90/200)"),
            Some((
                "compressing".to_string(),
                Some(45),
                "Compressing objects:  45% (90/200)".to_string(),
            ))
        );
        assert_eq!(
            parse_clone_progress_line("Receiving objects: 100% (200/200), 1.50 MiB | 3.00 MiB/s, done."),
            Some((
                "receiving".to_string(),
                Some(100),
                "Receiving objects: 100% (200/200), 1.50 MiB | 3.00 MiB/s, done.".to_string(),
            ))
        );
    }

    #[test]
    fn redacts_credentials_and_classifies_remote_errors() {
        assert_eq!(
            redact_url_credentials(
                "fatal: Authentication failed for 'https://alice:secret_tok@github.com/org/repo.git/'"
            ),
            "fatal: Authentication failed for 'https://***@github.com/org/repo.git/'"
        );

        assert_eq!(
            classify_remote_error("Host key verification failed.\nfatal: Could not read from remote repository."),
            RemoteErrorKind::HostKeyUnverified
        );
        assert_eq!(
            classify_remote_error("git@github.com: Permission denied (publickey)."),
            RemoteErrorKind::SshKeyRejected
        );
        assert_eq!(
            classify_remote_error("fatal: could not read Username for 'https://github.com': terminal prompts disabled"),
            RemoteErrorKind::AuthRequired
        );
        assert_eq!(
            classify_remote_error("remote: Repository not found."),
            RemoteErrorKind::RepoNotFound
        );
        assert_eq!(
            classify_remote_error("fatal: unable to access 'https://x/': Could not resolve host: x"),
            RemoteErrorKind::NetworkError
        );
    }

    #[tokio::test]
    async fn push_fetch_and_pull_against_local_bare_remote() {
        let remote_dir = tempdir().expect("create bare remote dir");
        assert!(StdCommand::new("git")
            .args(["init", "--bare"])
            .current_dir(remote_dir.path())
            .status()
            .unwrap()
            .success());

        let local_a = init_temp_repo();
        let local_b = init_temp_repo();
        let remote_url = remote_dir.path().to_string_lossy().into_owned();

        for repo in [local_a.path(), local_b.path()] {
            assert!(StdCommand::new("git")
                .args(["remote", "add", "origin", &remote_url])
                .current_dir(repo)
                .status()
                .unwrap()
                .success());
        }

        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        std::fs::write(local_a.path().join("sync.txt"), "hello\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        git.commit(local_a.path(), "feat: sync test").await.unwrap();

        let push_res = git.push(local_a.path()).await.unwrap();
        assert_eq!(push_res.action, "push");

        let fetch_res = git.fetch(local_b.path()).await.unwrap();
        assert_eq!(fetch_res.action, "fetch");

        assert!(StdCommand::new("git")
            .args(["checkout", "-b", "main", "origin/main"])
            .current_dir(local_b.path())
            .status()
            .unwrap()
            .success());

        std::fs::write(local_a.path().join("sync.txt"), "hello world\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        git.commit(local_a.path(), "feat: second push").await.unwrap();
        git.push(local_a.path()).await.unwrap();

        let pull_res = git.pull(local_b.path()).await.unwrap();
        assert_eq!(pull_res.action, "pull");
        let synced_text = std::fs::read_to_string(local_b.path().join("sync.txt")).unwrap();
        assert_eq!(synced_text, "hello world\n");
    }

    #[tokio::test]
    async fn push_branches_handles_multiple_branches_up_to_date_new_and_partial_rejection() {
        let origin_dir = tempdir().expect("create bare origin dir");
        let mirror_dir = tempdir().expect("create bare mirror dir");
        for bare in [origin_dir.path(), mirror_dir.path()] {
            assert!(StdCommand::new("git")
                .args(["init", "--bare"])
                .current_dir(bare)
                .status()
                .unwrap()
                .success());
        }

        let local = init_temp_repo();
        let origin_url = origin_dir.path().to_string_lossy().into_owned();
        let mirror_url = mirror_dir.path().to_string_lossy().into_owned();
        for (name, url) in [("origin", &origin_url), ("mirror", &mirror_url)] {
            assert!(StdCommand::new("git")
                .args(["remote", "add", name, url])
                .current_dir(local.path())
                .status()
                .unwrap()
                .success());
        }

        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);

        // 1. 准备 main（领先待快进）、feat/synced（已同步）、feat/new（未发布）、feat/behind（分叉被拒）
        std::fs::write(local.path().join("base.txt"), "base\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "chore: base").await.unwrap();
        git.push_branch(local.path(), "main").await.unwrap();

        git.create_branch(local.path(), "feat/synced", None, true)
            .await
            .unwrap();
        std::fs::write(local.path().join("synced.txt"), "s1\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: synced").await.unwrap();
        git.push_branch(local.path(), "feat/synced").await.unwrap();

        git.create_branch(local.path(), "feat/behind", None, true)
            .await
            .unwrap();
        std::fs::write(local.path().join("behind.txt"), "remote-ahead\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: remote ahead").await.unwrap();
        git.push_branch(local.path(), "feat/behind").await.unwrap();
        // 本地回退并分叉，制造非快进拒绝
        assert!(StdCommand::new("git")
            .args(["reset", "--hard", "HEAD~1"])
            .current_dir(local.path())
            .status()
            .unwrap()
            .success());
        std::fs::write(local.path().join("behind-local.txt"), "diverged\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: diverged local")
            .await
            .unwrap();

        git.checkout_branch(local.path(), "main").await.unwrap();
        std::fs::write(local.path().join("base.txt"), "main-v2\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: main advance").await.unwrap();

        git.create_branch(local.path(), "feat/new", None, true)
            .await
            .unwrap();
        std::fs::write(local.path().join("new.txt"), "n1\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: new branch").await.unwrap();

        // 单次请求批量推送 4 个分支（含部分成功与部分拒绝），同时校验未发布分支自动绑定上游
        let res = git
            .push_branches(
                local.path(),
                &[
                    "main".to_string(),
                    "feat/synced".to_string(),
                    "feat/new".to_string(),
                    "feat/behind".to_string(),
                ],
            )
            .await
            .unwrap();
        assert_eq!(res.action, "push");
        assert_eq!(res.pushed, vec!["main".to_string(), "feat/new".to_string()]);
        assert_eq!(res.up_to_date, vec!["feat/synced".to_string()]);
        assert_eq!(res.failed.len(), 1);
        assert_eq!(res.failed[0].branch, "feat/behind");
        assert!(res.summary.contains("2 pushed"));
        assert!(res.summary.contains("1 up to date"));
        assert!(res.summary.contains("1 failed"));

        let new_upstream = StdCommand::new("git")
            .args([
                "rev-parse",
                "--abbrev-ref",
                "--symbolic-full-name",
                "feat/new@{u}",
            ])
            .current_dir(local.path())
            .output()
            .unwrap();
        assert!(new_upstream.status.success());
        assert_eq!(
            String::from_utf8_lossy(&new_upstream.stdout).trim(),
            "origin/feat/new"
        );

        // 2. 跨不同远端（origin 与 mirror）的分支在同一次调用中分别按批次推送成功
        git.create_branch(local.path(), "feat/mirror", Some("main"), true)
            .await
            .unwrap();
        std::fs::write(local.path().join("mirror.txt"), "m1\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: mirror commit")
            .await
            .unwrap();
        assert!(StdCommand::new("git")
            .args(["push", "-u", "mirror", "feat/mirror"])
            .current_dir(local.path())
            .status()
            .unwrap()
            .success());
        std::fs::write(local.path().join("mirror.txt"), "m2\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: mirror advance")
            .await
            .unwrap();

        git.checkout_branch(local.path(), "main").await.unwrap();
        std::fs::write(local.path().join("base.txt"), "main-v3\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: main v3").await.unwrap();

        let multi_remote_res = git
            .push_branches(
                local.path(),
                &["main".to_string(), "feat/mirror".to_string()],
            )
            .await
            .unwrap();
        assert!(multi_remote_res.failed.is_empty());
        assert_eq!(
            multi_remote_res.pushed,
            vec!["main".to_string(), "feat/mirror".to_string()]
        );

        // 3. 空列表、非法分支名、不存在分支与全失败返回 Err
        assert!(git.push_branches(local.path(), &[]).await.is_err());
        assert!(git
            .push_branches(local.path(), &["--bad".to_string()])
            .await
            .is_err());
        assert!(git
            .push_branches(local.path(), &["no-such-branch".to_string()])
            .await
            .is_err());
        assert!(git
            .push_branches(local.path(), &["feat/behind".to_string()])
            .await
            .is_err());
    }

    #[tokio::test]
    async fn push_branches_and_tags_to_multiple_remotes_preserves_primary_upstream() {
        let origin_dir = tempdir().expect("create bare origin dir");
        let github_dir = tempdir().expect("create bare github dir");
        for bare in [origin_dir.path(), github_dir.path()] {
            assert!(StdCommand::new("git")
                .args(["init", "--bare"])
                .current_dir(bare)
                .status()
                .unwrap()
                .success());
        }

        let local = init_temp_repo();
        let origin_url = origin_dir.path().to_string_lossy().into_owned();
        let github_url = github_dir.path().to_string_lossy().into_owned();
        for (name, url) in [("origin", &origin_url), ("github", &github_url)] {
            assert!(StdCommand::new("git")
                .args(["remote", "add", name, url])
                .current_dir(local.path())
                .status()
                .unwrap()
                .success());
        }

        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);

        std::fs::write(local.path().join("app.txt"), "v1\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "chore: init").await.unwrap();
        git.push_branch(local.path(), "main").await.unwrap();

        git.create_branch(local.path(), "feat/new", Some("main"), true)
            .await
            .unwrap();
        std::fs::write(local.path().join("feat.txt"), "feat\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: new feature").await.unwrap();
        git.create_tag(local.path(), "v1.0.0", None, None, false)
            .await
            .unwrap();

        let branch_list = vec!["main".to_string(), "feat/new".to_string()];
        let (origin_res, github_res) = tokio::try_join!(
            git.push_branches_with_options(
                local.path(),
                &branch_list,
                Some("origin"),
                Some(true),
                None,
            ),
            git.push_branches_with_options(
                local.path(),
                &branch_list,
                Some("github"),
                Some(false),
                None,
            ),
        )
        .unwrap();
        assert!(origin_res.failed.is_empty());
        assert!(github_res.failed.is_empty());

        let (origin_tags, github_tags) = tokio::try_join!(
            git.push_tags_with_options(local.path(), Some("origin"), None),
            git.push_tags_with_options(local.path(), Some("github"), None),
        )
        .unwrap();
        assert_eq!(origin_tags.action, "push-tags");
        assert_eq!(github_tags.action, "push-tags");

        // 两个裸仓均收到分支与标签
        for bare in [origin_dir.path(), github_dir.path()] {
            for ref_name in [
                "refs/heads/main",
                "refs/heads/feat/new",
                "refs/tags/v1.0.0",
            ] {
                assert!(StdCommand::new("git")
                    .args(["show-ref", "--verify", "--quiet", ref_name])
                    .current_dir(bare)
                    .status()
                    .unwrap()
                    .success());
            }
        }

        // 新分支上游只绑定 origin，不会被 github 覆盖
        let feat_upstream = StdCommand::new("git")
            .args([
                "rev-parse",
                "--abbrev-ref",
                "--symbolic-full-name",
                "feat/new@{u}",
            ])
            .current_dir(local.path())
            .output()
            .unwrap();
        assert!(feat_upstream.status.success());
        assert_eq!(
            String::from_utf8_lossy(&feat_upstream.stdout).trim(),
            "origin/feat/new"
        );

        // 仅推送未发布分支至副远端且 set_upstream=false 时不自动绑定 upstream
        git.create_branch(local.path(), "feat/gh-only", Some("main"), true)
            .await
            .unwrap();
        std::fs::write(local.path().join("gh.txt"), "gh\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: gh only").await.unwrap();

        let gh_only = git
            .push_branches_with_options(
                local.path(),
                &["feat/gh-only".to_string()],
                Some("github"),
                Some(false),
                None,
            )
            .await
            .unwrap();
        assert!(gh_only.failed.is_empty());

        let gh_upstream = StdCommand::new("git")
            .args([
                "rev-parse",
                "--abbrev-ref",
                "--symbolic-full-name",
                "feat/gh-only@{u}",
            ])
            .current_dir(local.path())
            .output()
            .unwrap();
        assert!(!gh_upstream.status.success());

        // 不存在的远端报错
        assert!(git
            .push_branches_with_options(
                local.path(),
                &["main".to_string()],
                Some("nonexistent"),
                Some(false),
                None,
            )
            .await
            .is_err());
    }

    #[tokio::test]
    async fn remote_crud_probe_and_has_remote_summary_flow() {
        let bare_origin = tempdir().expect("create bare origin");
        let bare_upstream = tempdir().expect("create bare upstream");
        for bare in [bare_origin.path(), bare_upstream.path()] {
            assert!(StdCommand::new("git")
                .args(["init", "--bare", "-b", "main"])
                .current_dir(bare)
                .status()
                .unwrap()
                .success());
        }

        let seed = init_temp_repo();
        let origin_url = bare_origin.path().to_string_lossy().into_owned();
        let upstream_url = bare_upstream.path().to_string_lossy().into_owned();
        std::fs::write(seed.path().join("readme.md"), "seed\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "-A"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "chore: seed"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["remote", "add", "origin", &origin_url])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["push", "-u", "origin", "main"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());

        let local = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        // 1. 初始无远端：has_remote 为 false
        let initial_sum = git
            .status_summaries(&[local.path().to_string_lossy().into_owned()])
            .await;
        assert!(!initial_sum[0].has_remote);
        assert!(git.list_remote_infos(local.path()).await.unwrap().is_empty());

        // 2. probe_remote 探测远端可用分支与默认分支
        let probe = git.probe_remote(&origin_url, None, None).await.unwrap();
        assert!(probe.reachable);
        assert_eq!(probe.default_branch.as_deref(), Some("main"));
        assert!(probe.branches.contains(&"main".to_string()));

        // 3. add_remote 带独立 pushUrl 与 fetch_after
        let added = git
            .add_remote(
                local.path(),
                "origin",
                &origin_url,
                Some(&upstream_url),
                true,
                None,
            )
            .await
            .unwrap();
        assert_eq!(added.name, "origin");
        assert!(added.is_default);
        assert_eq!(added.push_url.as_deref(), Some(upstream_url.as_str()));

        let after_sum = git
            .status_summaries(&[local.path().to_string_lossy().into_owned()])
            .await;
        assert!(after_sum[0].has_remote);

        // 4. update_remote：重命名并清空独立 pushUrl
        let updated = git
            .update_remote(local.path(), "origin", "upstream", &origin_url, None)
            .await
            .unwrap();
        assert_eq!(updated.name, "upstream");
        assert_eq!(updated.push_url, None);

        // 5. remove_remote
        git.remove_remote(local.path(), "upstream").await.unwrap();
        assert!(git.list_remote_infos(local.path()).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn clone_normal_empty_shallow_and_cancel_cleanup_flow() {
        let workspace_parent = tempdir().expect("create clone parent");
        let bare_normal = tempdir().expect("create normal bare");
        let bare_empty = tempdir().expect("create empty bare");

        for bare in [bare_normal.path(), bare_empty.path()] {
            assert!(StdCommand::new("git")
                .args(["init", "--bare", "-b", "main"])
                .current_dir(bare)
                .status()
                .unwrap()
                .success());
        }

        let seed = init_temp_repo();
        let normal_url = bare_normal.path().to_string_lossy().into_owned();
        let empty_url = bare_empty.path().to_string_lossy().into_owned();

        std::fs::write(seed.path().join("a.txt"), "one\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "-A"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "c1"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        std::fs::write(seed.path().join("a.txt"), "two\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "-A"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "c2"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["remote", "add", "origin", &normal_url])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["push", "-u", "origin", "main"])
            .current_dir(seed.path())
            .status()
            .unwrap()
            .success());

        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);
        let parent_str = workspace_parent.path().to_string_lossy().into_owned();

        // 1. 路径预检 + 非法 URL / 非空目录拦截
        let check = git.check_clone_path(&parent_str, "cloned-normal", None);
        assert_eq!(check.status, "available");

        assert!(git
            .prepare_clone(CloneRepoRequest {
                url: "ext::sh -c echo".to_string(),
                parent_dir: parent_str.clone(),
                folder_name: "evil".to_string(),
                branch: None,
                depth: None,
                recurse_submodules: false,
                group_id: None,
            })
            .is_err());

        // 2. 浅克隆 (--depth 1) + 进度回调
        let shallow_req = CloneRepoRequest {
            url: format!("file://{normal_url}"),
            parent_dir: parent_str.clone(),
            folder_name: "cloned-shallow".to_string(),
            branch: Some("main".to_string()),
            depth: Some(1),
            recurse_submodules: false,
            group_id: None,
        };
        let prepared_shallow = git.prepare_clone(shallow_req).unwrap();
        let (_tx1, rx1) = oneshot::channel();
        let mut events = Vec::new();
        git.run_clone_process(&prepared_shallow, None, rx1, |ev| events.push(ev))
            .await
            .unwrap();
        assert!(!events.is_empty());
        let shallow_log = git.log_page(&prepared_shallow.target_path, 0, 10, false).await.unwrap();
        assert_eq!(shallow_log.commits.len(), 1);

        // 非空目录再次预检返回 non-empty 且 prepare_clone 拒绝覆盖
        let non_empty_check = git.check_clone_path(&parent_str, "cloned-shallow", None);
        assert_eq!(non_empty_check.status, "non-empty");
        assert!(git
            .prepare_clone(CloneRepoRequest {
                url: format!("file://{normal_url}"),
                parent_dir: parent_str.clone(),
                folder_name: "cloned-shallow".to_string(),
                branch: None,
                depth: None,
                recurse_submodules: false,
                group_id: None,
            })
            .is_err());

        // 3. 空仓库克隆成功且 inspect_repo 正常识别 Unborn HEAD
        let prepared_empty = git
            .prepare_clone(CloneRepoRequest {
                url: empty_url,
                parent_dir: parent_str.clone(),
                folder_name: "cloned-empty".to_string(),
                branch: None,
                depth: None,
                recurse_submodules: false,
                group_id: None,
            })
            .unwrap();
        let (_tx2, rx2) = oneshot::channel();
        git.run_clone_process(&prepared_empty, None, rx2, |_| {})
            .await
            .unwrap();
        let inspected_empty = git.inspect_repo(&prepared_empty.target_path).await.unwrap();
        assert_eq!(inspected_empty.name, "cloned-empty");
        assert!(!inspected_empty.head_label.is_empty());

        // 4. 取消克隆：立即中止且不残留新建半成品目录
        let prepared_cancel = git
            .prepare_clone(CloneRepoRequest {
                url: format!("file://{normal_url}"),
                parent_dir: parent_str.clone(),
                folder_name: "cloned-cancel".to_string(),
                branch: None,
                depth: None,
                recurse_submodules: false,
                group_id: None,
            })
            .unwrap();
        let (tx_cancel, rx_cancel) = oneshot::channel();
        let _ = tx_cancel.send(());
        let cancel_err = git
            .run_clone_process(&prepared_cancel, None, rx_cancel, |_| {})
            .await
            .unwrap_err();
        assert_eq!(cancel_err.0, RemoteErrorKind::Cancelled);
        assert!(!prepared_cancel.target_path.exists());
    }

    #[tokio::test]
    async fn pull_strategies_merge_rebase_ff_only_and_autostash() {
        let remote_dir = tempdir().expect("create bare remote");
        assert!(StdCommand::new("git")
            .args(["init", "--bare"])
            .current_dir(remote_dir.path())
            .status()
            .unwrap()
            .success());

        let local_a = init_temp_repo();
        let local_b = init_temp_repo();
        let remote_url = remote_dir.path().to_string_lossy().into_owned();
        for repo in [local_a.path(), local_b.path()] {
            assert!(StdCommand::new("git")
                .args(["remote", "add", "origin", &remote_url])
                .current_dir(repo)
                .status()
                .unwrap()
                .success());
        }

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        std::fs::write(local_a.path().join("a.txt"), "v1\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        git.commit(local_a.path(), "chore: init").await.unwrap();
        git.push(local_a.path()).await.unwrap();

        git.fetch(local_b.path()).await.unwrap();
        assert!(StdCommand::new("git")
            .args(["checkout", "-b", "main", "origin/main"])
            .current_dir(local_b.path())
            .status()
            .unwrap()
            .success());

        // 1. FF-only succeeds when remote is strictly ahead
        std::fs::write(local_a.path().join("a.txt"), "v2\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        git.commit(local_a.path(), "feat: remote v2").await.unwrap();
        git.push(local_a.path()).await.unwrap();

        let ff_ok = git
            .pull_with_options(local_b.path(), PullStrategy::FfOnly, false, None)
            .await
            .unwrap();
        assert_eq!(ff_ok.action, "pull");
        assert_eq!(
            std::fs::read_to_string(local_b.path().join("a.txt")).unwrap(),
            "v2\n"
        );

        // 2. Diverge local_a and local_b -> FF-only must fail
        std::fs::write(local_a.path().join("remote_only.txt"), "r1\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        git.commit(local_a.path(), "feat: remote diverge")
            .await
            .unwrap();
        git.push(local_a.path()).await.unwrap();

        std::fs::write(local_b.path().join("local_only.txt"), "l1\n").unwrap();
        git.stage_paths(local_b.path(), &[]).await.unwrap();
        git.commit(local_b.path(), "feat: local diverge")
            .await
            .unwrap();

        assert!(git
            .pull_with_options(local_b.path(), PullStrategy::FfOnly, false, None)
            .await
            .is_err());

        // 3. Pull --rebase --autostash succeeds with dirty tree and keeps linear history (1 parent)
        std::fs::write(local_b.path().join("local_only.txt"), "l1-dirty\n").unwrap();
        let rebase_pull = git
            .pull_with_options(local_b.path(), PullStrategy::Rebase, true, None)
            .await
            .unwrap();
        assert_eq!(rebase_pull.action, "pull");
        let head_after_rebase = git.status(local_b.path()).await.unwrap().head_commit.unwrap();
        assert!(!head_after_rebase.is_merge);
        assert_eq!(head_after_rebase.parent_count, 1);
        assert_eq!(
            std::fs::read_to_string(local_b.path().join("local_only.txt")).unwrap(),
            "l1-dirty\n"
        );
        assert!(local_b.path().join("remote_only.txt").exists());
    }

    #[tokio::test]
    async fn queued_push_never_publishes_a_different_branch() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["switch", "-c", "confirmed"]);
        let selected = git.current_branch(repo).await.unwrap();
        fixture_git(repo, &["switch", "-c", "private"]);
        let result = git
            .push_current_branch(repo, Some(&selected), None, None, false, None)
            .await;
        assert!(fixture_git(origin.path(), &["for-each-ref", "refs/heads"]).is_empty());
        assert!(result.is_err(), "expected only {selected}");
        fixture_git(repo, &["switch", &selected]);
        git.push_current_branch(repo, Some(&selected), None, None, false, None)
            .await
            .unwrap();
        assert_eq!(
            fixture_git(origin.path(), &["for-each-ref", "--format=%(refname)", "refs/heads"]),
            "refs/heads/confirmed"
        );
    }

    #[tokio::test]
    async fn queued_first_push_does_not_guess_between_conflicting_remotes() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        let work = add_bare_remote(repo, "work");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["config", "branch.main.pushRemote", "work"]);
        assert!(git
            .push_current_branch(repo, Some("main"), None, None, false, None)
            .await
            .is_err());
        for remote in [origin.path(), work.path()] {
            assert!(fixture_git(remote, &["for-each-ref"]).is_empty());
        }
    }

    #[tokio::test]
    async fn queued_push_limits_matching_branches_and_implicit_tags() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        let work = add_bare_remote(repo, "work");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["switch", "-c", "topic"]);
        fixture_git(repo, &["push", "-u", "work", "main", "topic"]);
        let base = fixture_git(repo, &["rev-parse", "HEAD"]);
        fixture_git(repo, &["commit", "--allow-empty", "-m", "publish"]);
        fixture_git(repo, &["branch", "-f", "main", "HEAD"]);
        fixture_git(repo, &["tag", "-a", "private", "-m", "private tag"]);
        fixture_git(repo, &["config", "push.default", "matching"]);
        fixture_git(repo, &["config", "push.followTags", "true"]);

        git.push_current_branch(repo, Some("topic"), None, None, false, None)
            .await
            .unwrap();
        assert_eq!(fixture_git(work.path(), &["rev-parse", "main"]), base);
        assert!(fixture_git(origin.path(), &["for-each-ref"]).is_empty());
        git.push_current_branch(repo, Some("topic"), Some("origin"), Some(true), false, None)
            .await
            .unwrap();
        let head = fixture_git(repo, &["rev-parse", "HEAD"]);
        for remote in [work.path(), origin.path()] {
            assert_eq!(fixture_git(remote, &["rev-parse", "topic"]), head);
            assert!(fixture_git(remote, &["for-each-ref", "refs/tags"]).is_empty());
        }
        assert_eq!(fixture_git(repo, &["config", "branch.topic.remote"]), "work");
    }

    #[tokio::test]
    async fn queued_push_rejects_unrelated_refspec_while_manual_push_respects_it() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["push", "-u", "origin", "main"]);
        fixture_git(repo, &["branch", "private"]);
        fixture_git(repo, &["commit", "--allow-empty", "-m", "publish"]);
        fixture_git(
            repo,
            &["config", "remote.origin.push", "refs/heads/private:refs/heads/private"],
        );

        assert!(git
            .push_current_branch(repo, Some("main"), None, None, false, None)
            .await
            .is_err());
        assert!(fixture_git(origin.path(), &["for-each-ref", "refs/heads/private"]).is_empty());
        git.push(repo).await.unwrap();
        assert_eq!(
            fixture_git(origin.path(), &["rev-parse", "private"]),
            fixture_git(repo, &["rev-parse", "private"])
        );
    }

    #[tokio::test]
    async fn single_push_limits_force_to_the_confirmed_branch() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["switch", "-c", "topic"]);
        fixture_git(repo, &["push", "-u", "origin", "topic"]);
        fixture_git(repo, &["switch", "main"]);
        fixture_git(repo, &["commit", "--allow-empty", "-m", "keep remote main"]);
        fixture_git(repo, &["push", "-u", "origin", "main"]);
        let main = fixture_git(repo, &["rev-parse", "main"]);
        fixture_git(repo, &["switch", "topic"]);
        fixture_git(repo, &["branch", "-f", "main", "HEAD"]);
        fixture_git(repo, &["commit", "--allow-empty", "-m", "topic only"]);

        fixture_git(repo, &["config", "push.default", "matching"]);
        git.push_with_force_options(repo, None, None, true, None).await.unwrap();
        assert_eq!(fixture_git(origin.path(), &["rev-parse", "main"]), main);
        assert_eq!(
            fixture_git(origin.path(), &["rev-parse", "topic"]),
            fixture_git(repo, &["rev-parse", "topic"])
        );

        fixture_git(repo, &["config", "remote.origin.push", "refs/heads/topic:refs/heads/main"]);
        assert!(git.push_with_force_options(repo, None, None, true, None).await.is_err());
        assert_eq!(fixture_git(origin.path(), &["rev-parse", "main"]), main);
    }

    #[tokio::test]
    async fn single_push_respects_push_remote_and_requires_explicit_force_for_another_remote() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        let work = add_bare_remote(repo, "work");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["switch", "-c", "topic"]);
        fixture_git(repo, &["push", "-u", "work", "topic"]);
        let upstream = fixture_git(work.path(), &["rev-parse", "topic"]);
        fixture_git(repo, &["config", "branch.topic.pushRemote", "origin"]);
        fixture_git(repo, &["config", "push.default", "current"]);
        fixture_git(repo, &["commit", "--allow-empty", "-m", "publish"]);
        assert!(git
            .push_current_branch(repo, Some("topic"), None, None, false, None)
            .await
            .is_err());
        assert!(fixture_git(origin.path(), &["for-each-ref"]).is_empty());
        git.push(repo).await.unwrap();
        let published = fixture_git(repo, &["rev-parse", "topic"]);
        assert_eq!(fixture_git(origin.path(), &["rev-parse", "topic"]), published);

        fixture_git(repo, &["commit", "--allow-empty", "--amend", "-m", "rewrite"]);
        assert!(git.push_with_force_options(repo, None, None, true, None).await.is_err());
        assert_eq!(fixture_git(origin.path(), &["rev-parse", "topic"]), published);
        git.push_with_force_options(repo, Some("origin"), None, true, None)
            .await
            .unwrap();
        assert_eq!(
            fixture_git(origin.path(), &["rev-parse", "topic"]),
            fixture_git(repo, &["rev-parse", "topic"])
        );
        assert_eq!(fixture_git(work.path(), &["rev-parse", "topic"]), upstream);
        assert_eq!(fixture_git(repo, &["rev-parse", "--abbrev-ref", "@{u}"]), "work/topic");
    }

    #[tokio::test]
    async fn narrow_fetch_respects_configured_push_upstream() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        let work = add_bare_remote(repo, "work");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["switch", "-c", "Feature.v2"]);
        fixture_git(repo, &["push", "-u", "work", "Feature.v2:review"]);
        fixture_git(
            repo,
            &[
                "config",
                "remote.work.fetch",
                "+refs/heads/main:refs/remotes/work/main",
            ],
        );
        fixture_git(repo, &["config", "push.default", "upstream"]);
        // Git 的 branch 子节区分大小写，不能混用其他分支的目标。
        fixture_git(repo, &["config", "branch.feature.v2.remote", "origin"]);
        fixture_git(
            repo,
            &["config", "branch.feature.v2.merge", "refs/heads/wrong"],
        );

        for action in ["current", "named", "batch"] {
            fixture_git(repo, &["commit", "--allow-empty", "-m", action]);
            match action {
                "current" => {
                    git.push(repo).await.unwrap();
                }
                "named" => {
                    git.push_branch(repo, "Feature.v2").await.unwrap();
                }
                _ => {
                    git.push_branches(repo, &["Feature.v2".into()])
                        .await
                        .unwrap();
                }
            }
            assert_eq!(
                fixture_git(work.path(), &["rev-parse", "review"]),
                fixture_git(repo, &["rev-parse", "HEAD"])
            );
            assert!(fixture_git(origin.path(), &["for-each-ref", "refs/heads"]).is_empty());
        }
        let err = git
            .push_with_force_options(repo, None, None, true, None)
            .await
            .unwrap_err();
        assert!(err.contains("Cannot verify"), "{err}");
        assert!(git
            .push_current_branch(repo, Some("Feature.v2"), None, None, false, None)
            .await
            .is_err());
        git.push_with_options(repo, Some("origin"), Some(true), None)
            .await
            .unwrap();
        assert_eq!(
            fixture_git(repo, &["config", "branch.Feature.v2.remote"]),
            "work"
        );
        assert_eq!(
            fixture_git(repo, &["config", "branch.Feature.v2.merge"]),
            "refs/heads/review"
        );
    }

    #[tokio::test]
    async fn missing_upstream_remote_does_not_publish_to_origin() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["config", "branch.main.remote", "removed"]);
        fixture_git(repo, &["config", "branch.main.merge", "refs/heads/review"]);
        assert!(git.push_branch(repo, "main").await.is_err());
        assert!(git.push_branches(repo, &["main".into()]).await.is_err());
        assert!(git.push(repo).await.is_err());
        assert!(fixture_git(origin.path(), &["for-each-ref", "refs/heads"]).is_empty());
    }

    #[tokio::test]
    async fn single_push_preserves_gone_and_local_upstreams() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let local = init_temp_repo();
        let repo = local.path();
        let origin = add_bare_remote(repo, "origin");
        let work = add_bare_remote(repo, "work");
        fixture_git(repo, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(repo, &["switch", "-c", "topic"]);
        fixture_git(repo, &["push", "-u", "work", "topic:feature"]);
        fixture_git(repo, &["push", "work", "--delete", "feature"]);
        git.push_branch(repo, "topic").await.unwrap();
        assert!(fixture_git(origin.path(), &["for-each-ref", "refs/heads"]).is_empty());
        assert_eq!(
            fixture_git(work.path(), &["rev-parse", "feature"]),
            fixture_git(repo, &["rev-parse", "topic"])
        );
        fixture_git(repo, &["push", "work", "--delete", "feature"]);
        fixture_git(repo, &["config", "push.default", "upstream"]);
        git.push(repo).await.unwrap();
        assert_eq!(fixture_git(repo, &["rev-parse", "--abbrev-ref", "@{u}"]), "work/feature");
        fixture_git(repo, &["push", "work", "--delete", "feature"]);
        git.push_current_branch(repo, Some("topic"), None, None, false, None)
            .await
            .unwrap();
        assert_eq!(fixture_git(repo, &["rev-parse", "--abbrev-ref", "@{u}"]), "work/feature");
        assert!(fixture_git(origin.path(), &["for-each-ref", "refs/heads"]).is_empty());

        fixture_git(repo, &["branch", "--set-upstream-to=main", "topic"]);
        assert!(git
            .push_current_branch(repo, Some("topic"), None, None, false, None)
            .await
            .is_err());
        git.push_branch(repo, "topic").await.unwrap();
        assert_eq!(fixture_git(repo, &["rev-parse", "--abbrev-ref", "@{u}"]), "main");
    }

    #[tokio::test]
    async fn force_with_lease_allows_diverged_feature_and_blocks_protected_branches() {
        let remote_dir = tempdir().expect("create bare remote");
        assert!(StdCommand::new("git")
            .args(["init", "--bare"])
            .current_dir(remote_dir.path())
            .status()
            .unwrap()
            .success());

        let local = init_temp_repo();
        let remote_url = remote_dir.path().to_string_lossy().into_owned();
        assert!(StdCommand::new("git")
            .args(["remote", "add", "origin", &remote_url])
            .current_dir(local.path())
            .status()
            .unwrap()
            .success());

        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::ZhCn)));

        std::fs::write(local.path().join("base.txt"), "v1\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "chore: init").await.unwrap();
        git.push_branch(local.path(), "main").await.unwrap();

        // Create and push feature branch
        git.create_branch(local.path(), "feat/rebased", None, true)
            .await
            .unwrap();
        std::fs::write(local.path().join("feat.txt"), "f1\n").unwrap();
        git.stage_paths(local.path(), &[]).await.unwrap();
        git.commit(local.path(), "feat: initial").await.unwrap();
        git.push_branch(local.path(), "feat/rebased").await.unwrap();

        // Rewrite feat/rebased so it diverges from origin/feat/rebased
        assert!(StdCommand::new("git")
            .args(["commit", "--amend", "-m", "feat: rewritten"])
            .current_dir(local.path())
            .status()
            .unwrap()
            .success());

        // Normal push fails (non-fast-forward)
        assert!(git
            .push_branches_with_force_options(
                local.path(),
                &["feat/rebased".to_string()],
                None,
                None,
                false,
                None,
            )
            .await
            .is_err());

        // Safe force-with-lease succeeds on feature branch via push_branches
        let fwl_branches = git
            .push_branches_with_force_options(
                local.path(),
                &["feat/rebased".to_string()],
                None,
                None,
                true,
                None,
            )
            .await
            .unwrap();
        assert_eq!(fwl_branches.pushed, vec!["feat/rebased".to_string()]);
        assert!(fwl_branches.failed.is_empty());

        // Rewrite again and verify repo_push (push_with_force_options) also succeeds on feature branch
        assert!(StdCommand::new("git")
            .args(["commit", "--amend", "-m", "feat: rewritten twice"])
            .current_dir(local.path())
            .status()
            .unwrap()
            .success());
        let fwl_single = git
            .push_with_force_options(local.path(), None, None, true, None)
            .await
            .unwrap();
        assert_eq!(fwl_single.action, "push");

        // Hard guardrail: push_branches rejects when ANY branch is protected (main / master)
        let mixed_err = git
            .push_branches_with_force_options(
                local.path(),
                &["feat/rebased".to_string(), "main".to_string()],
                None,
                None,
                true,
                None,
            )
            .await
            .unwrap_err();
        assert!(mixed_err.contains("main"));

        // Hard guardrail: single push on protected main branch is rejected
        git.checkout_branch(local.path(), "main").await.unwrap();
        let main_err = git
            .push_with_force_options(local.path(), None, None, true, None)
            .await
            .unwrap_err();
        assert!(main_err.contains("main"));

        // Hard guardrail: master is also protected
        git.create_branch(local.path(), "master", None, true)
            .await
            .unwrap();
        let master_err = git
            .push_with_force_options(local.path(), None, None, true, None)
            .await
            .unwrap_err();
        assert!(master_err.contains("master"));
    }

    #[tokio::test]
    async fn fetch_unattended_if_changed_detects_new_remote_commits_once() {
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let base = tempfile::tempdir().unwrap();
        let remote = base.path().join("remote.git");
        let clone_a = base.path().join("clone-a");
        let clone_b = base.path().join("clone-b");

        fixture_git(base.path(), &["init", "--bare", remote.to_str().unwrap()]);
        fixture_git(
            base.path(),
            &["clone", remote.to_str().unwrap(), clone_a.to_str().unwrap()],
        );
        fixture_git(&clone_a, &["config", "user.name", "Tester"]);
        fixture_git(&clone_a, &["config", "user.email", "tester@example.com"]);
        std::fs::write(clone_a.join("file.txt"), "v1\n").unwrap();
        fixture_git(&clone_a, &["add", "."]);
        fixture_git(&clone_a, &["commit", "-m", "init"]);
        fixture_git(&clone_a, &["push", "-u", "origin", "HEAD"]);

        fixture_git(
            base.path(),
            &["clone", remote.to_str().unwrap(), clone_b.to_str().unwrap()],
        );
        fixture_git(&clone_b, &["config", "user.name", "Tester"]);
        fixture_git(&clone_b, &["config", "user.email", "tester@example.com"]);

        // Initially up to date
        assert!(!git.fetch_unattended_if_changed(&clone_b).await);

        // Push a new commit from clone_a -> clone_b detects change once, then clean
        std::fs::write(clone_a.join("file.txt"), "v2\n").unwrap();
        fixture_git(&clone_a, &["add", "."]);
        fixture_git(&clone_a, &["commit", "-m", "update"]);
        fixture_git(&clone_a, &["push"]);

        assert!(git.fetch_unattended_if_changed(&clone_b).await);
        assert!(!git.fetch_unattended_if_changed(&clone_b).await);
    }
}
