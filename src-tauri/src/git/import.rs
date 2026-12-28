use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use plist::Value;
use serde::{Deserialize, Serialize};

use crate::db::{RepoGroupRecord, RepoRecord};
use crate::git::remote::redact_url_credentials;
use crate::i18n::{pick, AppLocale};

pub const DEFAULT_SCAN_DEPTH: usize = 4;
pub const MAX_SCAN_DEPTH: usize = 8;
pub const MAX_DISCOVERED_REPOS: usize = 500;
const MAX_DIRS_VISITED: usize = 25_000;
const MAX_HEAD_FILE_BYTES: u64 = 1024;
const MAX_GITDIR_FILE_BYTES: u64 = 4096;
const MAX_CONFIG_FILE_BYTES: u64 = 512 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ImportCandidateStatus {
    Available,
    AlreadyAdded,
    Missing,
    NotGit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredRepo {
    pub path: String,
    pub name: String,
    pub branch: Option<String>,
    pub primary_remote_name: Option<String>,
    pub primary_remote_url: Option<String>,
    pub has_remote: bool,
    pub source_group: Option<String>,
    pub status: ImportCandidateStatus,
    pub existing_repo_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanFolderResult {
    pub root_path: String,
    pub max_depth: usize,
    pub truncated: bool,
    pub items: Vec<DiscoveredRepo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceTreeScanResult {
    pub detected: bool,
    pub plist_path: String,
    pub items: Vec<DiscoveredRepo>,
    pub skipped_non_git_count: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchImportItem {
    pub path: String,
    pub name: Option<String>,
    pub group_id: Option<String>,
    pub group_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchImportFailure {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchImportResult {
    pub imported_repos: Vec<RepoRecord>,
    pub created_groups: Vec<RepoGroupRecord>,
    pub skipped_existing_count: usize,
    pub failed: Vec<BatchImportFailure>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DropNewRepoCandidate {
    pub path: String,
    pub name: String,
    pub head_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DropExistingRepoMatch {
    pub path: String,
    pub repo_id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DropNonGitDir {
    pub path: String,
    pub name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClassifiedDropResult {
    pub new_repos: Vec<DropNewRepoCandidate>,
    pub existing_repos: Vec<DropExistingRepoMatch>,
    pub non_git_dirs: Vec<DropNonGitDir>,
    pub ignored_files: Vec<String>,
}

/// 将外部拖放或 CLI 传入路径列表批量去重，并分类为未收录 Git 仓库、已收录仓库、非 Git 目录与被忽略项。
pub fn classify_dropped_paths(
    paths: &[String],
    existing_repos: &[RepoRecord],
) -> ClassifiedDropResult {
    let mut existing_by_path: HashMap<PathBuf, &RepoRecord> = HashMap::new();
    for repo in existing_repos {
        let raw_buf = PathBuf::from(&repo.path);
        if let Ok(canon) = fs::canonicalize(&raw_buf) {
            existing_by_path.insert(canon, repo);
        }
        existing_by_path.entry(raw_buf).or_insert(repo);
    }

    let mut result = ClassifiedDropResult::default();
    let mut seen_dirs: HashSet<PathBuf> = HashSet::new();

    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let path = Path::new(trimmed);
        if !path.is_dir() {
            result.ignored_files.push(trimmed.to_string());
            continue;
        }

        let canon = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        if !seen_dirs.insert(canon.clone()) {
            continue;
        }

        let canon_str = canon.to_string_lossy().into_owned();
        let fallback_name = canon
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| canon_str.clone());

        if let Some((git_dir, _common_dir)) = resolve_git_dirs(&canon) {
            if let Some(existing) = existing_by_path
                .get(&canon)
                .or_else(|| existing_by_path.get(path))
            {
                result.existing_repos.push(DropExistingRepoMatch {
                    path: canon_str,
                    repo_id: existing.id.clone(),
                    name: existing.name.clone(),
                });
            } else {
                result.new_repos.push(DropNewRepoCandidate {
                    path: canon_str,
                    name: fallback_name,
                    head_label: read_head_label_from_git_dir(&git_dir),
                });
            }
        } else {
            result.non_git_dirs.push(DropNonGitDir {
                path: canon_str,
                name: fallback_name,
            });
        }
    }

    result
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawSourceTreeBookmark {
    pub name: String,
    pub path: String,
    pub source_group: Option<String>,
}

pub fn default_sourcetree_plist_path() -> Option<PathBuf> {
    let home = env::var_os("HOME")?;
    Some(
        PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("SourceTree")
            .join("browser.plist"),
    )
}

fn expand_tilde_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        if let Some(home) = env::var_os("HOME") {
            return PathBuf::from(home);
        }
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        if let Some(home) = env::var_os("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(trimmed)
}

fn read_bounded_utf8(path: &Path, max_bytes: u64) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut buf = Vec::new();
    file.take(max_bytes).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// 解析仓库的 `(git_dir, common_dir)`；支持常规 `.git` 目录与 `.git` 文件（worktree / submodule）。
/// `require_head = true` 时校验 `HEAD` 文件存在（用于仓库导入/发现门控）；
/// `require_head = false` 时放宽门控并对 `.git` 目录做规范化，以保障监听与 `auto_fetch` 去重。
pub(super) fn resolve_git_pointer_dirs(
    root: &Path,
    require_head: bool,
) -> Option<(PathBuf, PathBuf)> {
    let dot_git = root.join(".git");
    let meta = fs::symlink_metadata(&dot_git).ok()?;
    if meta.file_type().is_dir() {
        if require_head && !dot_git.join("HEAD").is_file() {
            return None;
        }
        let canonical = fs::canonicalize(&dot_git).unwrap_or(dot_git);
        return Some((canonical.clone(), canonical));
    }

    if !meta.file_type().is_file() {
        return None;
    }

    let content = read_bounded_utf8(&dot_git, MAX_GITDIR_FILE_BYTES)?;
    let raw_gitdir = content
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .and_then(|line| line.strip_prefix("gitdir:"))
        .map(str::trim)
        .filter(|path| !path.is_empty())?;

    let raw_path = PathBuf::from(raw_gitdir);
    let joined = if raw_path.is_absolute() {
        raw_path
    } else {
        root.join(raw_path)
    };
    let git_dir = fs::canonicalize(&joined).unwrap_or(joined);
    if require_head && !git_dir.join("HEAD").is_file() {
        return None;
    }

    let common_dir = read_bounded_utf8(&git_dir.join("commondir"), MAX_GITDIR_FILE_BYTES)
        .and_then(|raw| {
            let rel = raw.trim();
            if rel.is_empty() {
                return None;
            }
            let p = PathBuf::from(rel);
            let resolved = if p.is_absolute() { p } else { git_dir.join(p) };
            let canon = fs::canonicalize(&resolved).unwrap_or(resolved);
            canon.is_dir().then_some(canon)
        })
        .unwrap_or_else(|| git_dir.clone());

    Some((git_dir, common_dir))
}

/// 解析仓库的 `(git_dir, common_dir)`；支持常规 `.git` 目录与 `.git` 文件（worktree / submodule）。
pub fn resolve_git_dirs(repo_path: &Path) -> Option<(PathBuf, PathBuf)> {
    resolve_git_pointer_dirs(repo_path, true)
}

pub fn read_head_label_from_git_dir(git_dir: &Path) -> Option<String> {
    let raw = read_bounded_utf8(&git_dir.join("HEAD"), MAX_HEAD_FILE_BYTES)?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix("ref:") {
        let ref_name = rest.trim();
        if let Some(branch) = ref_name.strip_prefix("refs/heads/") {
            return (!branch.is_empty()).then(|| branch.to_string());
        }
        if let Some(short) = ref_name.strip_prefix("refs/") {
            return (!short.is_empty()).then(|| short.to_string());
        }
        return (!ref_name.is_empty()).then(|| ref_name.to_string());
    }
    if trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
        return Some(trimmed.chars().take(7).collect());
    }
    Some(trimmed.chars().take(12).collect())
}

fn parse_remote_section_header(line: &str) -> Option<String> {
    let after_open = line.strip_prefix('[')?;
    let end_idx = after_open.find(']')?;
    let inside = after_open[..end_idx].trim();
    let mut parts = inside.splitn(2, |c: char| c.is_whitespace());
    let section = parts.next()?.trim();
    if !section.eq_ignore_ascii_case("remote") {
        return None;
    }
    let rest = parts.next()?.trim();
    if rest.is_empty() {
        return None;
    }
    if let Some(stripped) = rest.strip_prefix('"') {
        let mut name = String::new();
        let mut chars = stripped.chars();
        while let Some(ch) = chars.next() {
            match ch {
                '\\' => {
                    if let Some(escaped) = chars.next() {
                        name.push(escaped);
                    }
                }
                '"' => return (!name.is_empty()).then_some(name),
                _ => name.push(ch),
            }
        }
        None
    } else {
        Some(rest.to_string())
    }
}

fn parse_git_config_value(raw_val: &str) -> String {
    let trimmed = raw_val.trim();
    if let Some(after_quote) = trimmed.strip_prefix('"') {
        let mut out = String::new();
        let mut chars = after_quote.chars();
        while let Some(ch) = chars.next() {
            match ch {
                '\\' => {
                    if let Some(escaped) = chars.next() {
                        out.push(escaped);
                    }
                }
                '"' => break,
                _ => out.push(ch),
            }
        }
        return out.trim().to_string();
    }

    let mut out = String::new();
    for ch in trimmed.chars() {
        if ch == '#' || ch == ';' {
            break;
        }
        out.push(ch);
    }
    out.trim().to_string()
}

pub fn read_primary_remote_from_git_config(common_dir: &Path) -> (Option<String>, Option<String>) {
    let Some(content) = read_bounded_utf8(&common_dir.join("config"), MAX_CONFIG_FILE_BYTES) else {
        return (None, None);
    };

    let mut current_remote: Option<String> = None;
    let mut first_remote: Option<(String, String)> = None;
    let mut origin_remote: Option<(String, String)> = None;

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') {
            current_remote = parse_remote_section_header(line);
            continue;
        }

        let Some(ref remote_name) = current_remote else {
            continue;
        };
        let Some((key, val)) = line.split_once('=') else {
            continue;
        };
        if !key.trim().eq_ignore_ascii_case("url") {
            continue;
        }
        let cleaned = parse_git_config_value(val);
        if cleaned.is_empty() {
            continue;
        }
        let redacted = redact_url_credentials(&cleaned);
        if remote_name == "origin" && origin_remote.is_none() {
            origin_remote = Some((remote_name.clone(), redacted));
            break;
        }
        if first_remote.is_none() {
            first_remote = Some((remote_name.clone(), redacted));
        }
    }

    if let Some((name, url)) = origin_remote.or(first_remote) {
        (Some(name), Some(url))
    } else {
        (None, None)
    }
}

fn should_skip_dir_name(name: &str) -> bool {
    if name.is_empty() || name.starts_with('.') {
        return true;
    }
    if matches!(
        name,
        "node_modules"
            | "target"
            | "dist"
            | "build"
            | "out"
            | "vendor"
            | "Pods"
            | "Carthage"
            | "DerivedData"
            | "venv"
            | "__pycache__"
            | "Library"
            | "Applications"
            | "Movies"
            | "Music"
            | "Pictures"
    ) {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    [
        ".app",
        ".framework",
        ".xcodeproj",
        ".xcworkspace",
        ".playground",
        ".bundle",
        ".kext",
        ".plugin",
        ".pkg",
        ".dmg",
        ".photoslibrary",
        ".appex",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

fn find_existing_repo_id(
    path: &Path,
    existing_by_path: &HashMap<String, String>,
) -> Option<String> {
    let raw = path.to_string_lossy();
    if let Some(id) = existing_by_path.get(raw.as_ref()) {
        return Some(id.clone());
    }
    if let Ok(canon) = fs::canonicalize(path) {
        let canon_str = canon.to_string_lossy();
        if let Some(id) = existing_by_path.get(canon_str.as_ref()) {
            return Some(id.clone());
        }
    }
    None
}

fn fallback_dir_name(path: &Path, fallback: &str) -> String {
    path.file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

pub fn scan_folder_for_repos(
    root: &Path,
    max_depth: usize,
    existing_by_path: &HashMap<String, String>,
    locale: AppLocale,
) -> Result<ScanFolderResult, String> {
    if !root.exists() {
        return Err(pick(
            locale,
            "目标目录不存在，请重新选择",
            "Target directory does not exist",
        )
        .to_string());
    }
    if !root.is_dir() {
        return Err(pick(
            locale,
            "请选择一个目录而不是单个文件",
            "Please select a directory rather than a file",
        )
        .to_string());
    }

    let effective_depth = max_depth.clamp(1, MAX_SCAN_DEPTH);
    let canonical_root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let root_path_str = canonical_root.to_string_lossy().into_owned();

    let mut queue = VecDeque::new();
    queue.push_back((canonical_root, 0usize));

    let mut items = Vec::new();
    let mut seen_repo_paths = HashSet::new();
    let mut dirs_visited = 0usize;
    let mut truncated = false;

    while let Some((dir, depth)) = queue.pop_front() {
        dirs_visited += 1;
        if dirs_visited > MAX_DIRS_VISITED {
            truncated = true;
            break;
        }

        let dot_git = dir.join(".git");
        if let Ok(meta) = fs::symlink_metadata(&dot_git) {
            if meta.file_type().is_dir() && dot_git.join("HEAD").is_file() {
                let canon = fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
                let path_str = canon.to_string_lossy().into_owned();
                if seen_repo_paths.insert(path_str.clone()) {
                    let name = fallback_dir_name(&canon, &path_str);
                    let branch = read_head_label_from_git_dir(&dot_git);
                    let (primary_remote_name, primary_remote_url) =
                        read_primary_remote_from_git_config(&dot_git);
                    let has_remote = primary_remote_url.is_some();
                    let existing_repo_id = find_existing_repo_id(&canon, existing_by_path);
                    let status = if existing_repo_id.is_some() {
                        ImportCandidateStatus::AlreadyAdded
                    } else {
                        ImportCandidateStatus::Available
                    };
                    items.push(DiscoveredRepo {
                        path: path_str,
                        name,
                        branch,
                        primary_remote_name,
                        primary_remote_url,
                        has_remote,
                        source_group: None,
                        status,
                        existing_repo_id,
                    });
                    if items.len() >= MAX_DISCOVERED_REPOS {
                        truncated = true;
                        break;
                    }
                }
                if depth > 0 {
                    continue;
                }
            } else if meta.file_type().is_file() || meta.file_type().is_symlink() {
                // Linked worktree / submodule / symlinked .git: skip as standalone repo and stop recursing inward.
                if depth > 0 {
                    continue;
                }
            }
        }

        if depth >= effective_depth {
            continue;
        }

        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut child_dirs = Vec::new();
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_dir() || ft.is_symlink() {
                continue;
            }
            let file_name = entry.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            if should_skip_dir_name(name_str) {
                continue;
            }
            child_dirs.push(entry.path());
        }
        child_dirs.sort();
        for child in child_dirs {
            queue.push_back((child, depth + 1));
        }
    }

    items.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.path.cmp(&b.path))
    });

    Ok(ScanFolderResult {
        root_path: root_path_str,
        max_depth: effective_depth,
        truncated,
        items,
    })
}

fn deref_plist<'a>(objects: &'a [Value], val: &'a Value) -> &'a Value {
    match val {
        Value::Uid(uid) => objects.get(uid.get() as usize).unwrap_or(val),
        other => other,
    }
}

fn plist_string(objects: &[Value], val: &Value) -> Option<String> {
    match deref_plist(objects, val) {
        Value::String(s) if s != "$null" => {
            let trimmed = s.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        }
        _ => None,
    }
}

fn plist_bool(objects: &[Value], val: &Value) -> Option<bool> {
    match deref_plist(objects, val) {
        Value::Boolean(b) => Some(*b),
        Value::Integer(n) => n.as_signed().map(|v| v != 0),
        _ => None,
    }
}

fn plist_int(objects: &[Value], val: &Value) -> Option<i64> {
    match deref_plist(objects, val) {
        Value::Integer(n) => n.as_signed().or_else(|| n.as_unsigned().and_then(|u| i64::try_from(u).ok())),
        _ => None,
    }
}

fn plist_array<'a>(objects: &'a [Value], val: &'a Value) -> Option<&'a [Value]> {
    match deref_plist(objects, val) {
        Value::Array(arr) => Some(arr.as_slice()),
        Value::Dictionary(dict) => dict
            .get("NS.objects")
            .and_then(|inner| match deref_plist(objects, inner) {
                Value::Array(arr) => Some(arr.as_slice()),
                _ => None,
            }),
        _ => None,
    }
}

fn walk_sourcetree_node(
    objects: &[Value],
    node_val: &Value,
    group_stack: &mut Vec<String>,
    visited_uids: &mut HashSet<u64>,
    out: &mut Vec<RawSourceTreeBookmark>,
) {
    if let Value::Uid(uid) = node_val {
        if !visited_uids.insert(uid.get()) {
            return;
        }
    }

    let Some(dict) = deref_plist(objects, node_val).as_dictionary() else {
        return;
    };

    let name = dict
        .get("name")
        .and_then(|v| plist_string(objects, v));
    let path = dict
        .get("path")
        .and_then(|v| plist_string(objects, v));
    let is_leaf = dict.get("isLeaf").and_then(|v| plist_bool(objects, v));
    let repository_type = dict
        .get("repositoryType")
        .and_then(|v| plist_int(objects, v));
    let children = dict
        .get("children")
        .and_then(|v| plist_array(objects, v));

    let is_group = is_leaf == Some(false)
        || repository_type == Some(255)
        || (path.is_none() && children.is_some());

    if is_group {
        let pushed = if let Some(group_name) = name {
            group_stack.push(group_name);
            true
        } else {
            false
        };
        if let Some(items) = children {
            for child in items {
                walk_sourcetree_node(objects, child, group_stack, visited_uids, out);
            }
        }
        if pushed {
            group_stack.pop();
        }
        return;
    }

    if let Some(repo_path) = path {
        let source_group = (!group_stack.is_empty()).then(|| group_stack.join(" / "));
        let display_name = name.unwrap_or_else(|| {
            fallback_dir_name(Path::new(&repo_path), &repo_path)
        });
        out.push(RawSourceTreeBookmark {
            name: display_name,
            path: repo_path,
            source_group,
        });
    }
}

pub fn parse_sourcetree_plist_value(
    root_val: &Value,
    locale: AppLocale,
) -> Result<Vec<RawSourceTreeBookmark>, String> {
    let invalid_err = || {
        pick(
            locale,
            "无法解析 SourceTree 书签文件，请确认文件格式有效",
            "Failed to parse SourceTree bookmarks file; please verify the file is valid",
        )
        .to_string()
    };

    let root_dict = root_val.as_dictionary().ok_or_else(invalid_err)?;
    let archiver = root_dict
        .get("$archiver")
        .and_then(|v| v.as_string())
        .unwrap_or("");
    let objects = root_dict
        .get("$objects")
        .and_then(|v| v.as_array())
        .ok_or_else(invalid_err)?;
    let top_dict = root_dict
        .get("$top")
        .and_then(|v| v.as_dictionary())
        .ok_or_else(invalid_err)?;

    if !archiver.is_empty() && archiver != "NSKeyedArchiver" {
        return Err(invalid_err());
    }

    let root_ref = top_dict
        .get("root")
        .or_else(|| top_dict.values().next())
        .ok_or_else(invalid_err)?;

    let mut out = Vec::new();
    let mut group_stack = Vec::new();
    let mut visited_uids = HashSet::new();

    if let Some(top_items) = plist_array(objects, root_ref) {
        for item in top_items {
            walk_sourcetree_node(objects, item, &mut group_stack, &mut visited_uids, &mut out);
        }
    } else {
        walk_sourcetree_node(
            objects,
            root_ref,
            &mut group_stack,
            &mut visited_uids,
            &mut out,
        );
    }

    Ok(out)
}

pub fn scan_sourcetree_repos(
    plist_path: Option<&Path>,
    existing_by_path: &HashMap<String, String>,
    locale: AppLocale,
) -> Result<SourceTreeScanResult, String> {
    let explicit = plist_path.is_some();
    let target_path = match plist_path {
        Some(path) => path.to_path_buf(),
        None => default_sourcetree_plist_path().ok_or_else(|| {
            pick(
                locale,
                "无法定位用户主目录",
                "Failed to resolve user home directory",
            )
            .to_string()
        })?,
    };
    let plist_path_str = target_path.to_string_lossy().into_owned();

    if !target_path.exists() {
        if explicit {
            return Err(pick(
                locale,
                "所选 SourceTree 书签文件不存在",
                "Selected SourceTree bookmarks file does not exist",
            )
            .to_string());
        }
        return Ok(SourceTreeScanResult {
            detected: false,
            plist_path: plist_path_str,
            items: Vec::new(),
            skipped_non_git_count: 0,
        });
    }

    let value = Value::from_file(&target_path).map_err(|err| match locale {
        AppLocale::ZhCn => format!("读取 SourceTree 书签失败: {err}"),
        AppLocale::En => format!("Failed to read SourceTree bookmarks: {err}"),
    })?;
    let bookmarks = parse_sourcetree_plist_value(&value, locale)?;

    let mut seen_paths = HashSet::new();
    let mut items = Vec::new();
    let mut skipped_non_git_count = 0usize;

    for bookmark in bookmarks {
        let expanded = expand_tilde_path(&bookmark.path);
        let exists = expanded.exists() && expanded.is_dir();
        let resolved_path = if exists {
            fs::canonicalize(&expanded).unwrap_or(expanded)
        } else {
            expanded
        };
        let path_str = resolved_path.to_string_lossy().into_owned();
        if !seen_paths.insert(path_str.clone()) {
            continue;
        }

        let display_name = if !bookmark.name.trim().is_empty() {
            bookmark.name.trim().to_string()
        } else {
            fallback_dir_name(&resolved_path, &path_str)
        };

        if !exists {
            items.push(DiscoveredRepo {
                path: path_str,
                name: display_name,
                branch: None,
                primary_remote_name: None,
                primary_remote_url: None,
                has_remote: false,
                source_group: bookmark.source_group,
                status: ImportCandidateStatus::Missing,
                existing_repo_id: None,
            });
            continue;
        }

        let Some((git_dir, common_dir)) = resolve_git_dirs(&resolved_path) else {
            skipped_non_git_count += 1;
            items.push(DiscoveredRepo {
                path: path_str,
                name: display_name,
                branch: None,
                primary_remote_name: None,
                primary_remote_url: None,
                has_remote: false,
                source_group: bookmark.source_group,
                status: ImportCandidateStatus::NotGit,
                existing_repo_id: None,
            });
            continue;
        };

        let branch = read_head_label_from_git_dir(&git_dir);
        let (primary_remote_name, primary_remote_url) =
            read_primary_remote_from_git_config(&common_dir);
        let has_remote = primary_remote_url.is_some();
        let existing_repo_id = find_existing_repo_id(&resolved_path, existing_by_path);
        let status = if existing_repo_id.is_some() {
            ImportCandidateStatus::AlreadyAdded
        } else {
            ImportCandidateStatus::Available
        };

        items.push(DiscoveredRepo {
            path: path_str,
            name: display_name,
            branch,
            primary_remote_name,
            primary_remote_url,
            has_remote,
            source_group: bookmark.source_group,
            status,
            existing_repo_id,
        });
    }

    Ok(SourceTreeScanResult {
        detected: true,
        plist_path: plist_path_str,
        items,
        skipped_non_git_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use plist::{Dictionary, Uid};
    use tempfile::tempdir;

    fn make_fake_git_repo(dir: &Path, branch: &str, config: Option<&str>) {
        let dot_git = dir.join(".git");
        fs::create_dir_all(&dot_git).unwrap();
        fs::write(dot_git.join("HEAD"), format!("ref: refs/heads/{branch}\n")).unwrap();
        if let Some(cfg) = config {
            fs::write(dot_git.join("config"), cfg).unwrap();
        }
    }

    #[test]
    fn scan_folder_discovers_repos_skips_noise_worktrees_and_redacts_urls() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();

        let repo_alpha = root.join("alpha");
        make_fake_git_repo(
            &repo_alpha,
            "main",
            Some(
                "[remote \"upstream\"]\n\turl = https://github.com/org/upstream.git\n\
                 [remote \"origin\"]\n\turl = https://user:secret@github.com/org/alpha.git\n",
            ),
        );
        // Nested repo inside alpha must NOT be discovered because scanning stops at repo root
        let nested_in_alpha = repo_alpha.join("packages/sub-repo");
        make_fake_git_repo(&nested_in_alpha, "dev", None);

        let repo_local = root.join("nested/local-only");
        make_fake_git_repo(&repo_local, "feat/local", None);

        // Multi-remote without origin falls back to first non-empty remote
        let repo_gitlab = root.join("nested/beta");
        make_fake_git_repo(
            &repo_gitlab,
            "develop",
            Some("[remote \"gitlab\"]\n\turl = git@gitlab.com:team/beta.git\n"),
        );

        // Worktree / submodule (.git as file) must be skipped
        let worktree_dir = root.join("nested/wt-feature");
        fs::create_dir_all(&worktree_dir).unwrap();
        fs::write(worktree_dir.join(".git"), "gitdir: /tmp/somewhere/.git/worktrees/wt\n").unwrap();

        // Noisy / bundle / hidden dirs must be skipped
        make_fake_git_repo(&root.join("node_modules/pkg"), "main", None);
        make_fake_git_repo(&root.join("target/debug"), "main", None);
        make_fake_git_repo(&root.join("MyApp.app/Contents"), "main", None);
        make_fake_git_repo(&root.join(".hidden/secret"), "main", None);

        // Deeper than max_depth=2 (depth 0=root, 1=a, 2=b, 3=deep)
        make_fake_git_repo(&root.join("a/b/deep"), "main", None);

        let canon_gitlab = fs::canonicalize(&repo_gitlab).unwrap();
        let mut existing = HashMap::new();
        existing.insert(
            canon_gitlab.to_string_lossy().into_owned(),
            "existing-beta-id".to_string(),
        );

        let res = scan_folder_for_repos(root, 2, &existing, AppLocale::En).unwrap();
        assert!(!res.truncated);
        assert_eq!(res.items.len(), 3);

        let by_name: HashMap<&str, &DiscoveredRepo> = res
            .items
            .iter()
            .map(|r| (r.name.as_str(), r))
            .collect();

        let alpha = by_name["alpha"];
        assert_eq!(alpha.branch.as_deref(), Some("main"));
        assert_eq!(alpha.primary_remote_name.as_deref(), Some("origin"));
        assert_eq!(
            alpha.primary_remote_url.as_deref(),
            Some("https://***@github.com/org/alpha.git")
        );
        assert!(alpha.has_remote);
        assert_eq!(alpha.status, ImportCandidateStatus::Available);

        let beta = by_name["beta"];
        assert_eq!(beta.primary_remote_name.as_deref(), Some("gitlab"));
        assert_eq!(beta.status, ImportCandidateStatus::AlreadyAdded);
        assert_eq!(beta.existing_repo_id.as_deref(), Some("existing-beta-id"));

        let local = by_name["local-only"];
        assert!(!local.has_remote);
        assert_eq!(local.primary_remote_url, None);
        assert_eq!(local.status, ImportCandidateStatus::Available);
    }

    #[test]
    fn scan_folder_continues_into_children_when_selected_root_has_dot_git() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("Documents");
        make_fake_git_repo(&root, "main", None);

        let proj_a = root.join("project-a");
        make_fake_git_repo(
            &proj_a,
            "main",
            Some("[remote \"origin\"]\n\turl = https://github.com/org/project-a.git\n"),
        );

        // Nested repo inside project-a (depth=1) must still be skipped
        make_fake_git_repo(&proj_a.join("nested"), "dev", None);

        let proj_b = root.join("workspace/project-b");
        make_fake_git_repo(
            &proj_b,
            "develop",
            Some("[remote \"origin\"]\n\turl = git@github.com:org/project-b.git\n"),
        );

        let res = scan_folder_for_repos(&root, 4, &HashMap::new(), AppLocale::En).unwrap();
        let names: Vec<&str> = res.items.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, vec!["Documents", "project-a", "project-b"]);

        let by_name: HashMap<&str, &DiscoveredRepo> = res
            .items
            .iter()
            .map(|r| (r.name.as_str(), r))
            .collect();
        assert!(!by_name["Documents"].has_remote);
        assert!(by_name["project-a"].has_remote);
        assert!(by_name["project-b"].has_remote);
    }

    #[test]
    fn parse_sourcetree_nskeyedarchiver_handles_nested_groups_parent_cycles_and_disk_status() {
        let tmp = tempdir().unwrap();
        let repo_git = tmp.path().join("client-ios");
        make_fake_git_repo(
            &repo_git,
            "main",
            Some("[remote \"origin\"]\n\turl = git@github.com:acme/client-ios.git\n"),
        );

        let repo_hg = tmp.path().join("legacy-hg");
        fs::create_dir_all(repo_hg.join(".hg")).unwrap();

        let repo_missing = tmp.path().join("deleted-repo");

        // Construct NSKeyedArchiver objects table with Uid references and parent cycle:
        // 0: "$null"
        // 1: root NSMutableArray { NS.objects: [Uid(2), Uid(8)] }
        // 2: Group "Work" (isLeaf=Uid(10)=false, repositoryType=Uid(11)=255, children=Uid(3))
        // 3: children NSMutableArray { NS.objects: [Uid(4)] }
        // 4: SubGroup "Mobile" (isLeaf=Uid(10)=false, repositoryType=Uid(11)=255, parent=Uid(2), children=Uid(5))
        // 5: children NSMutableArray { NS.objects: [Uid(6), Uid(7)] }
        // 6: Bookmark "Client iOS" -> repo_git (parent=Uid(4))
        // 7: Duplicate Bookmark "Client iOS Dup" -> repo_git
        // 8: Bookmark "Legacy Hg" -> repo_hg
        // 9: Bookmark "Ghost" -> repo_missing
        // 10: false
        // 11: 255
        // 12: true
        // 13: 1
        // 14: 0
        let mut objects: Vec<Value> = vec![Value::String("$null".into())];
        for _ in 1..=14 {
            objects.push(Value::String("$null".into()));
        }

        objects[10] = Value::Boolean(false);
        objects[11] = Value::Integer(255.into());
        objects[12] = Value::Boolean(true);
        objects[13] = Value::Integer(1.into());
        objects[14] = Value::Integer(0.into());

        let mut root_arr = Dictionary::new();
        root_arr.insert(
            "NS.objects".into(),
            Value::Array(vec![Value::Uid(Uid::new(2)), Value::Uid(Uid::new(8)), Value::Uid(Uid::new(9))]),
        );
        objects[1] = Value::Dictionary(root_arr);

        let mut work_group = Dictionary::new();
        work_group.insert("name".into(), Value::String("Work".into()));
        work_group.insert("isLeaf".into(), Value::Uid(Uid::new(10)));
        work_group.insert("repositoryType".into(), Value::Uid(Uid::new(11)));
        work_group.insert("path".into(), Value::Uid(Uid::new(0)));
        work_group.insert("children".into(), Value::Uid(Uid::new(3)));
        objects[2] = Value::Dictionary(work_group);

        let mut work_children = Dictionary::new();
        work_children.insert("NS.objects".into(), Value::Array(vec![Value::Uid(Uid::new(4))]));
        objects[3] = Value::Dictionary(work_children);

        let mut mobile_group = Dictionary::new();
        mobile_group.insert("name".into(), Value::String("Mobile".into()));
        mobile_group.insert("isLeaf".into(), Value::Uid(Uid::new(10)));
        mobile_group.insert("repositoryType".into(), Value::Uid(Uid::new(11)));
        mobile_group.insert("parent".into(), Value::Uid(Uid::new(2)));
        mobile_group.insert("children".into(), Value::Uid(Uid::new(5)));
        objects[4] = Value::Dictionary(mobile_group);

        let mut mobile_children = Dictionary::new();
        mobile_children.insert(
            "NS.objects".into(),
            Value::Array(vec![Value::Uid(Uid::new(6)), Value::Uid(Uid::new(7))]),
        );
        objects[5] = Value::Dictionary(mobile_children);

        let mut bm_git = Dictionary::new();
        bm_git.insert("name".into(), Value::String("Client iOS".into()));
        bm_git.insert(
            "path".into(),
            Value::String(repo_git.to_string_lossy().into_owned()),
        );
        bm_git.insert("isLeaf".into(), Value::Uid(Uid::new(12)));
        bm_git.insert("repositoryType".into(), Value::Uid(Uid::new(13)));
        bm_git.insert("parent".into(), Value::Uid(Uid::new(4)));
        objects[6] = Value::Dictionary(bm_git);

        let mut bm_dup = Dictionary::new();
        bm_dup.insert("name".into(), Value::String("Client iOS Dup".into()));
        bm_dup.insert(
            "path".into(),
            Value::String(repo_git.to_string_lossy().into_owned()),
        );
        bm_dup.insert("isLeaf".into(), Value::Uid(Uid::new(12)));
        bm_dup.insert("repositoryType".into(), Value::Uid(Uid::new(13)));
        objects[7] = Value::Dictionary(bm_dup);

        let mut bm_hg = Dictionary::new();
        bm_hg.insert("name".into(), Value::String("Legacy Hg".into()));
        bm_hg.insert(
            "path".into(),
            Value::String(repo_hg.to_string_lossy().into_owned()),
        );
        bm_hg.insert("isLeaf".into(), Value::Uid(Uid::new(12)));
        bm_hg.insert("repositoryType".into(), Value::Uid(Uid::new(14)));
        objects[8] = Value::Dictionary(bm_hg);

        let mut bm_missing = Dictionary::new();
        bm_missing.insert("name".into(), Value::String("Ghost".into()));
        bm_missing.insert(
            "path".into(),
            Value::String(repo_missing.to_string_lossy().into_owned()),
        );
        bm_missing.insert("isLeaf".into(), Value::Uid(Uid::new(12)));
        bm_missing.insert("repositoryType".into(), Value::Uid(Uid::new(13)));
        objects[9] = Value::Dictionary(bm_missing);

        let mut top = Dictionary::new();
        top.insert("root".into(), Value::Uid(Uid::new(1)));

        let mut root_plist = Dictionary::new();
        root_plist.insert("$archiver".into(), Value::String("NSKeyedArchiver".into()));
        root_plist.insert("$objects".into(), Value::Array(objects));
        root_plist.insert("$top".into(), Value::Dictionary(top));

        let plist_file = tmp.path().join("browser.plist");
        Value::Dictionary(root_plist)
            .to_file_binary(&plist_file)
            .unwrap();

        let res = scan_sourcetree_repos(Some(&plist_file), &HashMap::new(), AppLocale::En).unwrap();
        assert!(res.detected);
        assert_eq!(res.skipped_non_git_count, 1);
        // Duplicate path was deduplicated -> 3 items remain
        assert_eq!(res.items.len(), 3);

        assert_eq!(res.items[0].name, "Client iOS");
        assert_eq!(res.items[0].source_group.as_deref(), Some("Work / Mobile"));
        assert_eq!(res.items[0].status, ImportCandidateStatus::Available);
        assert!(res.items[0].has_remote);
        assert_eq!(res.items[0].branch.as_deref(), Some("main"));

        assert_eq!(res.items[1].name, "Legacy Hg");
        assert_eq!(res.items[1].source_group, None);
        assert_eq!(res.items[1].status, ImportCandidateStatus::NotGit);

        assert_eq!(res.items[2].name, "Ghost");
        assert_eq!(res.items[2].status, ImportCandidateStatus::Missing);
    }

    #[test]
    fn missing_default_sourcetree_plist_returns_not_detected() {
        let tmp = tempdir().unwrap();
        let non_existent = tmp.path().join("browser.plist");
        assert!(scan_sourcetree_repos(Some(&non_existent), &HashMap::new(), AppLocale::En).is_err());
    }

    #[test]
    fn classifies_dropped_paths_into_new_existing_non_git_and_ignored() {
        let tmp = tempdir().unwrap();
        let existing_dir = tmp.path().join("existing-repo");
        let new_dir = tmp.path().join("new-repo");
        let plain_dir = tmp.path().join("plain-folder");
        let regular_file = tmp.path().join("notes.txt");

        fs::create_dir_all(existing_dir.join(".git")).unwrap();
        fs::write(existing_dir.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::create_dir_all(new_dir.join(".git")).unwrap();
        fs::write(new_dir.join(".git/HEAD"), "ref: refs/heads/feat/drop\n").unwrap();
        fs::create_dir_all(&plain_dir).unwrap();
        fs::write(&regular_file, "hello").unwrap();

        let existing_record = RepoRecord {
            id: "repo-1".to_string(),
            path: fs::canonicalize(&existing_dir)
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            name: "Existing Bookmark".to_string(),
            head_label: Some("main".to_string()),
            group_id: None,
            sort_order: 0,
            pinned_at: None,
            last_opened_at: 0,
            created_at: 0,
            platform_auto: None,
            platform_override: None,
        };

        let inputs = vec![
            existing_dir.to_string_lossy().into_owned(),
            new_dir.to_string_lossy().into_owned(),
            new_dir.to_string_lossy().into_owned(), // duplicate should be deduped
            plain_dir.to_string_lossy().into_owned(),
            regular_file.to_string_lossy().into_owned(),
            tmp.path().join("missing-dir").to_string_lossy().into_owned(),
        ];

        let classified = classify_dropped_paths(&inputs, &[existing_record]);
        assert_eq!(classified.existing_repos.len(), 1);
        assert_eq!(classified.existing_repos[0].repo_id, "repo-1");
        assert_eq!(classified.existing_repos[0].name, "Existing Bookmark");

        assert_eq!(classified.new_repos.len(), 1);
        assert_eq!(classified.new_repos[0].name, "new-repo");
        assert_eq!(
            classified.new_repos[0].head_label.as_deref(),
            Some("feat/drop")
        );

        assert_eq!(classified.non_git_dirs.len(), 1);
        assert_eq!(classified.non_git_dirs[0].name, "plain-folder");

        assert_eq!(classified.ignored_files.len(), 2);
    }

    #[test]
    fn resolve_git_pointer_dirs_enforces_head_gate_when_required() {
        let tmp = tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let wt = tmp.path().join("wt");
        let wt_git = repo.join(".git/worktrees/wt");
        fs::create_dir_all(&wt_git).unwrap();
        fs::create_dir_all(&wt).unwrap();
        fs::write(wt_git.join("commondir"), "../..\n").unwrap();
        fs::write(wt.join(".git"), format!("gitdir: {}\n", wt_git.display())).unwrap();

        // Missing HEAD: strict import gate rejects, relaxed watcher mode succeeds with canonical dir
        assert_eq!(resolve_git_dirs(&repo), None);
        assert_eq!(resolve_git_dirs(&wt), None);
        let canon_repo_git = fs::canonicalize(repo.join(".git")).unwrap();
        assert_eq!(
            resolve_git_pointer_dirs(&repo, false),
            Some((canon_repo_git.clone(), canon_repo_git.clone()))
        );

        // Once HEAD exists, linked worktree resolves own git_dir and shared common_dir
        fs::write(wt_git.join("HEAD"), "ref: refs/heads/feat\n").unwrap();
        let canon_wt_git = fs::canonicalize(&wt_git).unwrap();
        assert_eq!(resolve_git_dirs(&wt), Some((canon_wt_git, canon_repo_git)));
    }
}
