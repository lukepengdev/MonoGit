use std::collections::HashMap;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::db::RepoRecord;
use crate::git::branch::validate_branch_name;

pub const CLONE_PROGRESS_EVENT: &str = "monogit://clone-progress";
pub const DEFAULT_CLONE_DIR_KV_KEY: &str = "workspace.defaultCloneDir";
pub const GIT_REMOTE_PROBE_TIMEOUT: Duration = Duration::from_secs(15);
pub const GIT_CLONE_STALL_TIMEOUT: Duration = Duration::from_secs(120);
pub const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);
pub const ERR_TAG_PREFIX: &str = "[[MONOGIT_ERR:";
pub const ERR_TAG_SUFFIX: &str = "]]";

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

#[cfg(test)]
mod tests {
    use super::*;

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
}
