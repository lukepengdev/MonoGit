use std::env;
use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::git::branch::validate_branch_name;
use crate::git::{GitService, RepoInspection, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};
use crate::i18n::{pick, AppLocale};

const MAX_INIT_SCAN_ENTRIES: u64 = 10_000;
const MAX_PATTERN_BYTES: usize = 512;
const MAX_MATCHED_PREVIEW_SAMPLES: usize = 5;

const TEMPLATE_NODE: &str = "\
# Dependencies
node_modules/

# Build outputs
dist/
build/
.next/
.nuxt/
.vite/
coverage/

# Environment & logs
.env
.env.local
.env.*.local
*.log
npm-debug.log*
yarn-debug.log*
pnpm-debug.log*

# OS
.DS_Store
";

const TEMPLATE_RUST: &str = "\
# Build artifacts
/target/
**/*.rs.bk
*.pdb

# Environment & OS
.env
.DS_Store
";

const TEMPLATE_PYTHON: &str = "\
# Byte-compiled / caches
__pycache__/
*.py[cod]
*$py.class
.pytest_cache/
.mypy_cache/
.ruff_cache/

# Virtual environments
.venv/
venv/
ENV/

# Distribution / packaging
build/
dist/
*.egg-info/

# Environment & OS
.env
.DS_Store
";

const TEMPLATE_SWIFT: &str = "\
# Swift Package Manager & Xcode
.build/
.swiftpm/
DerivedData/
*.xcuserdata
*.xcworkspace/xcuserdata/
*.xcodeproj/xcuserdata/
*.hmap
*.ipa
*.dSYM.zip
*.dSYM

# OS
.DS_Store
";

const TEMPLATE_MACOS: &str = "\
# macOS metadata
.DS_Store
.AppleDouble
.LSOverride
._*
.Spotlight-V100
.Trashes
.TemporaryItems
.fseventsd
.VolumeIcon.icns
.com.apple.timemachine.donotpresent
";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitignoreTemplate {
    None,
    Node,
    Rust,
    Python,
    Swift,
    MacOs,
}

impl GitignoreTemplate {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "none" => Some(Self::None),
            "node" => Some(Self::Node),
            "rust" => Some(Self::Rust),
            "python" => Some(Self::Python),
            "swift" => Some(Self::Swift),
            "macos" => Some(Self::MacOs),
            _ => None,
        }
    }

    pub fn content(self) -> Option<&'static str> {
        match self {
            Self::None => None,
            Self::Node => Some(TEMPLATE_NODE),
            Self::Rust => Some(TEMPLATE_RUST),
            Self::Python => Some(TEMPLATE_PYTHON),
            Self::Swift => Some(TEMPLATE_SWIFT),
            Self::MacOs => Some(TEMPLATE_MACOS),
        }
    }

    fn header_label(self) -> &'static str {
        match self {
            Self::None => "",
            Self::Node => "Node / TypeScript",
            Self::Rust => "Rust",
            Self::Python => "Python",
            Self::Swift => "Swift",
            Self::MacOs => "macOS",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitPathCheck {
    pub path: String,
    pub status: String,
    pub file_count: u64,
    pub has_gitignore: bool,
    pub has_readme: bool,
    pub existing_repo_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitignoreTarget {
    Gitignore,
    Exclude,
}

impl GitignoreTarget {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "gitignore" => Some(Self::Gitignore),
            "exclude" => Some(Self::Exclude),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Gitignore => "gitignore",
            Self::Exclude => "exclude",
        }
    }

    pub fn display_path(self) -> &'static str {
        match self {
            Self::Gitignore => ".gitignore",
            Self::Exclude => ".git/info/exclude",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitignoreRulePreview {
    pub kind: String,
    pub pattern: String,
    pub match_count: usize,
    pub matched_files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitignorePreviewResult {
    pub file_path: String,
    pub is_tracked: bool,
    pub total_untracked_count: usize,
    pub options: Vec<GitignoreRulePreview>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitignoreUndoSnapshot {
    pub target: String,
    pub pattern: String,
    pub existed_before: bool,
    pub previous_byte_len: usize,
    pub appended_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitignoreAppendResult {
    pub target: String,
    pub target_display_path: String,
    pub pattern: String,
    pub already_present: bool,
    pub snapshot: GitignoreUndoSnapshot,
}

fn is_bare_git_dir(dir: &Path) -> bool {
    dir.join("HEAD").is_file() && dir.join("objects").is_dir() && dir.join("refs").is_dir()
}

fn has_git_metadata(dir: &Path) -> bool {
    dir.join(".git").symlink_metadata().is_ok() || is_bare_git_dir(dir)
}

fn has_readme_file(dir: &Path) -> bool {
    dir.join("README.md").exists()
        || dir.join("readme.md").exists()
        || dir.join("Readme.md").exists()
}

/// 规范化并校验仓库内相对路径（拒绝绝对路径、父级逃逸、`.git` 目录与控制字符）。
pub fn normalize_repo_rel_path(raw: &str, locale: AppLocale) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.contains('\r')
        || trimmed.contains('\n')
    {
        return Err(pick(locale, "非法的文件相对路径", "Invalid relative file path").to_string());
    }

    let unified = trimmed.replace('\\', "/");
    let path = Path::new(&unified);
    if path.is_absolute() {
        return Err(pick(locale, "非法的文件相对路径", "Invalid relative file path").to_string());
    }

    let mut segments: Vec<String> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Normal(seg) => {
                if seg == OsStr::new(".git") {
                    return Err(pick(
                        locale,
                        "拒绝访问仓库元数据目录",
                        "Access to .git directory is forbidden",
                    )
                    .to_string());
                }
                segments.push(seg.to_string_lossy().into_owned());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(pick(
                    locale,
                    "不允许跨出仓库目录的路径",
                    "Path traversal outside repository root is forbidden",
                )
                .to_string());
            }
        }
    }

    if segments.is_empty() {
        return Err(pick(locale, "非法的文件相对路径", "Invalid relative file path").to_string());
    }

    Ok(segments.join("/"))
}

/// 校验并清理单条 `.gitignore` 规则，阻止换行/空字符注入与注释空行。
pub fn validate_gitignore_pattern(raw: &str, locale: AppLocale) -> Result<String, String> {
    if raw.contains('\0') || raw.contains('\r') || raw.contains('\n') {
        return Err(pick(
            locale,
            "忽略规则不能包含换行符或控制字符",
            "Ignore pattern cannot contain newlines or control characters",
        )
        .to_string());
    }

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(pick(
            locale,
            "忽略规则不能为空",
            "Ignore pattern cannot be empty",
        )
        .to_string());
    }

    if trimmed.len() > MAX_PATTERN_BYTES {
        return Err(pick(
            locale,
            "忽略规则过长，请控制在 512 字节以内",
            "Ignore pattern is too long (max 512 bytes)",
        )
        .to_string());
    }

    if trimmed.chars().any(char::is_control) {
        return Err(pick(
            locale,
            "忽略规则不能包含控制字符",
            "Ignore pattern cannot contain control characters",
        )
        .to_string());
    }

    if trimmed.starts_with('#') {
        return Err(pick(
            locale,
            "注释行不能作为忽略规则，如需匹配 # 开头的文件请使用 \\# 转义",
            "Comment lines cannot be used as ignore patterns; escape a leading # as \\#",
        )
        .to_string());
    }

    Ok(trimmed.to_string())
}

fn escape_gitignore_leading(pattern: &str) -> String {
    if pattern.starts_with('#') || pattern.starts_with('!') {
        format!("\\{pattern}")
    } else {
        pattern.to_string()
    }
}

fn escape_gitignore_literal(path: &str) -> String {
    let mut out = String::with_capacity(path.len() + 2);
    for (idx, ch) in path.chars().enumerate() {
        if (idx == 0 && (ch == '#' || ch == '!')) || matches!(ch, '*' | '?' | '[' | ']' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// 为指定相对路径生成「仅此文件 / 同扩展名 / 所在目录」建议规则。
pub fn build_suggested_patterns(rel_path: &str) -> (String, Option<String>, Option<String>) {
    let escaped_full = escape_gitignore_literal(rel_path);
    let file_pattern = if rel_path.contains('/') {
        escaped_full
    } else {
        format!("/{escaped_full}")
    };

    let (dir_pattern, file_name) = match rel_path.rsplit_once('/') {
        Some((parent, name)) if !parent.is_empty() => {
            (Some(format!("{}/", escape_gitignore_literal(parent))), name)
        }
        _ => (None, rel_path),
    };

    let ext_pattern = extract_file_extension(file_name)
        .map(|ext| format!("*.{}", escape_gitignore_leading(ext)));

    (file_pattern, ext_pattern, dir_pattern)
}

fn extract_file_extension(file_name: &str) -> Option<&str> {
    let dot_idx = file_name.rfind('.')?;
    // 跳过如 `.env`、`.DS_Store` 等仅以点开头的隐藏文件，以及以点结尾的文件名
    if dot_idx == 0 || dot_idx + 1 >= file_name.len() {
        return None;
    }
    let ext = &file_name[dot_idx + 1..];
    if ext.is_empty() {
        None
    } else {
        Some(ext)
    }
}

/// 基于标准 `.gitignore` 语义判断单条规则是否命中给定仓库相对文件路径（记忆化 O(P×T) 无回溯风险）。
pub fn match_gitignore_pattern(raw_pattern: &str, rel_path: &str) -> bool {
    let trimmed = strip_unescaped_trailing_spaces(raw_pattern.trim_start_matches(['\r', '\n']));
    if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('!') {
        return false;
    }

    let dir_only = trimmed.ends_with('/') && !trimmed.ends_with("\\/");
    let body = if dir_only {
        &trimmed[..trimmed.len() - 1]
    } else {
        trimmed
    };
    if body.is_empty() {
        return false;
    }

    let (anchored, pat) = if let Some(rest) = body.strip_prefix('/') {
        (true, rest)
    } else if body.contains('/') {
        (true, body)
    } else {
        (false, body)
    };
    if pat.is_empty() {
        return false;
    }

    let segments: Vec<&str> = rel_path.split('/').filter(|s| !s.is_empty()).collect();
    if segments.is_empty() {
        return false;
    }

    let dir_count = segments.len().saturating_sub(1);

    if dir_only {
        if dir_count == 0 {
            return false;
        }
        if anchored {
            for end in 1..=dir_count {
                let prefix = segments[..end].join("/");
                if glob_match_accurate(pat, &prefix) {
                    return true;
                }
            }
            false
        } else {
            segments[..dir_count]
                .iter()
                .any(|seg| glob_match_accurate(pat, seg))
        }
    } else if anchored {
        if glob_match_accurate(pat, rel_path) {
            return true;
        }
        for end in 1..=dir_count {
            let prefix = segments[..end].join("/");
            if glob_match_accurate(pat, &prefix) {
                return true;
            }
        }
        false
    } else {
        // 无斜杠规则既可命中文件名，也可命中任意层级目录名（命中目录即忽略其下全部文件）
        segments.iter().any(|seg| glob_match_accurate(pat, seg))
    }
}

fn strip_unescaped_trailing_spaces(s: &str) -> &str {
    let bytes = s.as_bytes();
    let mut end = bytes.len();
    while end > 0 && bytes[end - 1] == b' ' {
        let mut backslashes = 0usize;
        let mut i = end - 1;
        while i > 0 && bytes[i - 1] == b'\\' {
            backslashes += 1;
            i -= 1;
        }
        if backslashes % 2 == 1 {
            break;
        }
        end -= 1;
    }
    &s[..end]
}

#[derive(Debug, Clone)]
enum GlobToken {
    Literal(char),
    AnySingle,
    Star,
    DoubleStar,
    DoubleStarSlash,
    CharClass { negated: bool, ranges: Vec<(char, char)> },
}

fn parse_glob_tokens(pattern: &str) -> Vec<GlobToken> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut tokens = Vec::with_capacity(chars.len());
    let mut i = 0;

    while i < chars.len() {
        match chars[i] {
            '\\' => {
                if i + 1 < chars.len() {
                    tokens.push(GlobToken::Literal(chars[i + 1]));
                    i += 2;
                } else {
                    tokens.push(GlobToken::Literal('\\'));
                    i += 1;
                }
            }
            '*' => {
                if i + 1 < chars.len() && chars[i + 1] == '*' {
                    // 折叠连续多个 *
                    while i < chars.len() && chars[i] == '*' {
                        i += 1;
                    }
                    if i < chars.len() && chars[i] == '/' {
                        tokens.push(GlobToken::DoubleStarSlash);
                        i += 1;
                    } else {
                        tokens.push(GlobToken::DoubleStar);
                    }
                } else {
                    tokens.push(GlobToken::Star);
                    i += 1;
                }
            }
            '?' => {
                tokens.push(GlobToken::AnySingle);
                i += 1;
            }
            '[' => {
                if let Some((tok, next_idx)) = parse_char_class(&chars, i) {
                    tokens.push(tok);
                    i = next_idx;
                } else {
                    tokens.push(GlobToken::Literal('['));
                    i += 1;
                }
            }
            ch => {
                tokens.push(GlobToken::Literal(ch));
                i += 1;
            }
        }
    }

    tokens
}

fn parse_char_class(chars: &[char], start: usize) -> Option<(GlobToken, usize)> {
    let mut i = start + 1;
    if i >= chars.len() {
        return None;
    }
    let negated = if chars[i] == '!' || chars[i] == '^' {
        i += 1;
        true
    } else {
        false
    };

    let mut ranges = Vec::new();
    let first_content = i;
    while i < chars.len() {
        if chars[i] == ']' && i > first_content {
            return Some((GlobToken::CharClass { negated, ranges }, i + 1));
        }
        let ch = if chars[i] == '\\' && i + 1 < chars.len() {
            i += 1;
            chars[i]
        } else {
            chars[i]
        };
        if i + 2 < chars.len() && chars[i + 1] == '-' && chars[i + 2] != ']' {
            let end_ch = if chars[i + 2] == '\\' && i + 3 < chars.len() {
                i += 3;
                chars[i]
            } else {
                i += 2;
                chars[i]
            };
            ranges.push((ch, end_ch));
        } else {
            ranges.push((ch, ch));
        }
        i += 1;
    }
    None
}

/// 记忆化零回溯 Glob 匹配，精确支持 `*`、`?`、`[...]`、`**` 与 `**/`。
fn glob_match_accurate(pattern: &str, text: &str) -> bool {
    let tokens = parse_glob_tokens(pattern);
    let chars: Vec<char> = text.chars().collect();
    let p_len = tokens.len();
    let t_len = chars.len();

    let mut memo: Vec<Vec<Option<bool>>> = vec![vec![None; t_len + 1]; p_len + 1];

    fn solve(
        pi: usize,
        ti: usize,
        tokens: &[GlobToken],
        chars: &[char],
        memo: &mut [Vec<Option<bool>>],
    ) -> bool {
        if let Some(cached) = memo[pi][ti] {
            return cached;
        }
        let res = if pi == tokens.len() {
            ti == chars.len()
        } else {
            match &tokens[pi] {
                GlobToken::Literal(c) => {
                    ti < chars.len() && chars[ti] == *c && solve(pi + 1, ti + 1, tokens, chars, memo)
                }
                GlobToken::AnySingle => {
                    ti < chars.len()
                        && chars[ti] != '/'
                        && solve(pi + 1, ti + 1, tokens, chars, memo)
                }
                GlobToken::CharClass { negated, ranges } => {
                    if ti < chars.len() && chars[ti] != '/' {
                        let ch = chars[ti];
                        let matched = ranges.iter().any(|(a, b)| ch >= *a && ch <= *b);
                        let ok = if *negated { !matched } else { matched };
                        ok && solve(pi + 1, ti + 1, tokens, chars, memo)
                    } else {
                        false
                    }
                }
                GlobToken::Star => {
                    solve(pi + 1, ti, tokens, chars, memo)
                        || (ti < chars.len()
                            && chars[ti] != '/'
                            && solve(pi, ti + 1, tokens, chars, memo))
                }
                GlobToken::DoubleStar => {
                    solve(pi + 1, ti, tokens, chars, memo)
                        || (ti < chars.len() && solve(pi, ti + 1, tokens, chars, memo))
                }
                GlobToken::DoubleStarSlash => {
                    // 匹配 0 个目录（直接跳过 `**/`）或匹配任意非空前缀加一个 `/`
                    if solve(pi + 1, ti, tokens, chars, memo) {
                        true
                    } else {
                        let mut matched = false;
                        let mut k = ti;
                        while k < chars.len() {
                            if chars[k] == '/' && solve(pi + 1, k + 1, tokens, chars, memo) {
                                matched = true;
                                break;
                            }
                            k += 1;
                        }
                        matched
                    }
                }
            }
        };
        memo[pi][ti] = Some(res);
        res
    }

    solve(0, 0, &tokens, &chars, &mut memo)
}

fn collect_rule_matches(pattern: &str, untracked_files: &[String]) -> (usize, Vec<String>) {
    let mut count = 0usize;
    let mut samples = Vec::new();
    for file in untracked_files {
        if match_gitignore_pattern(pattern, file) {
            count += 1;
            if samples.len() < MAX_MATCHED_PREVIEW_SAMPLES {
                samples.push(file.clone());
            }
        }
    }
    (count, samples)
}

fn ensure_safe_file_within_root(
    file_path: &Path,
    allowed_root: &Path,
    locale: AppLocale,
) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(file_path) {
        if meta.is_dir() {
            return Err(pick(
                locale,
                "目标忽略路径是一个目录，无法写入",
                "Target ignore path is a directory and cannot be written",
            )
            .to_string());
        }
        if meta.file_type().is_symlink() {
            let canonical_target = fs::canonicalize(file_path).map_err(|err| match locale {
                AppLocale::ZhCn => format!("解析目标忽略文件失败: {err}"),
                AppLocale::En => format!("Failed to resolve target ignore file: {err}"),
            })?;
            if !canonical_target.starts_with(allowed_root) {
                return Err(pick(
                    locale,
                    "目标忽略文件超出仓库目录边界，已拒绝写入",
                    "Target ignore file escapes repository boundary",
                )
                .to_string());
            }
        }
    }
    Ok(())
}

impl GitService {
    /// 检测本地目录是否适合执行 `git init`，并返回目录状态、已有条目数与已纳管仓库 ID。
    pub fn check_init_path<F>(&self, raw_path: &str, find_existing_id: F) -> InitPathCheck
    where
        F: FnOnce(&str) -> Option<String>,
    {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return InitPathCheck {
                path: String::new(),
                status: "invalid".to_string(),
                file_count: 0,
                has_gitignore: false,
                has_readme: false,
                existing_repo_id: None,
            };
        }

        let target = Path::new(trimmed);
        if !target.exists() {
            return InitPathCheck {
                path: trimmed.to_string(),
                status: "not-found".to_string(),
                file_count: 0,
                has_gitignore: false,
                has_readme: false,
                existing_repo_id: None,
            };
        }

        if !target.is_dir() {
            return InitPathCheck {
                path: trimmed.to_string(),
                status: "not-a-dir".to_string(),
                file_count: 0,
                has_gitignore: false,
                has_readme: false,
                existing_repo_id: None,
            };
        }

        let canonical = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
        let canonical_str = canonical.to_string_lossy().into_owned();

        // 拒绝将文件系统根目录初始化为 Git 仓库
        if canonical.parent().is_none() {
            return InitPathCheck {
                path: canonical_str,
                status: "invalid".to_string(),
                file_count: 0,
                has_gitignore: false,
                has_readme: false,
                existing_repo_id: None,
            };
        }

        let has_gitignore = canonical.join(".gitignore").exists();
        let has_readme = has_readme_file(&canonical);

        if has_git_metadata(&canonical) {
            let existing_repo_id = find_existing_id(&canonical_str);
            return InitPathCheck {
                path: canonical_str,
                status: "already-git".to_string(),
                file_count: 0,
                has_gitignore,
                has_readme,
                existing_repo_id,
            };
        }

        let mut file_count = 0u64;
        if let Ok(entries) = fs::read_dir(&canonical) {
            for entry in entries.flatten() {
                if entry.file_name() == OsStr::new(".git") {
                    continue;
                }
                file_count += 1;
                if file_count >= MAX_INIT_SCAN_ENTRIES {
                    break;
                }
            }
        }

        let status = if file_count == 0 {
            "empty"
        } else {
            "existing-files"
        };

        InitPathCheck {
            path: canonical_str,
            status: status.to_string(),
            file_count,
            has_gitignore,
            has_readme,
            existing_repo_id: None,
        }
    }

    /// 在指定目录执行 `git init`，按需生成 `.gitignore` 模板、`README.md` 与初始提交。
    pub async fn init_repo(
        &self,
        raw_path: &str,
        default_branch: &str,
        template: GitignoreTemplate,
        create_readme: bool,
        initial_commit: bool,
    ) -> Result<RepoInspection, String> {
        let locale = self.locale.current();
        let trimmed_path = raw_path.trim();
        if trimmed_path.is_empty() {
            return Err(pick(
                locale,
                "请选择目标目录",
                "Please select a target directory",
            )
            .to_string());
        }

        let target = Path::new(trimmed_path);
        if !target.exists() {
            return Err(pick(
                locale,
                "目标目录不存在，请重新选择",
                "Target directory does not exist",
            )
            .to_string());
        }
        if !target.is_dir() {
            return Err(pick(
                locale,
                "请选择一个目录而不是单个文件",
                "Please select a directory rather than a file",
            )
            .to_string());
        }

        let canonical = fs::canonicalize(target).map_err(|err| match locale {
            AppLocale::ZhCn => format!("解析目标目录失败: {err}"),
            AppLocale::En => format!("Failed to resolve target directory: {err}"),
        })?;

        if canonical.parent().is_none() {
            return Err(pick(
                locale,
                "不允许在系统根目录初始化 Git 仓库",
                "Cannot initialize a Git repository at filesystem root",
            )
            .to_string());
        }

        if has_git_metadata(&canonical) {
            return Err(pick(
                locale,
                "该目录已包含 .git，为防止覆盖历史已阻止重复初始化",
                "Directory already contains .git; re-initialization is blocked to protect history",
            )
            .to_string());
        }

        let branch = {
            let trimmed = default_branch.trim();
            if trimmed.is_empty() {
                "main"
            } else {
                trimmed
            }
        };
        if !validate_branch_name(branch) {
            return Err(pick(
                locale,
                "默认分支名不合法，请避免空格、特殊字符或以连字符开头",
                "Invalid default branch name; avoid spaces, special characters, or leading dashes",
            )
            .to_string());
        }

        // 若勾选了初始提交，先预检 Git 身份信息，避免初始化后提交失败残留半成品目录
        if initial_commit {
            self.ensure_git_commit_identity(&canonical).await?;
        }

        // 优先使用 git init -b <branch>，兼容旧版 Git (< 2.28) 降级为 git init + symbolic-ref
        if let Err(err) = self
            .run_git(Some(&canonical), &["init", "-b", branch], GIT_IO_TIMEOUT)
            .await
        {
            let lower = err.to_ascii_lowercase();
            let unsupported_flag = lower.contains("unknown switch")
                || lower.contains("invalid option")
                || lower.contains("usage: git init");
            if !unsupported_flag {
                return Err(err);
            }
            self.run_git(Some(&canonical), &["init"], GIT_IO_TIMEOUT)
                .await?;
            let full_ref = format!("refs/heads/{branch}");
            self.run_git(
                Some(&canonical),
                &["symbolic-ref", "HEAD", &full_ref],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        }

        // 按需写入内置 .gitignore 模板（若已有 .gitignore 则安全追加而不覆盖用户既有规则）
        if let Some(tpl_content) = template.content() {
            let gitignore_path = canonical.join(".gitignore");
            ensure_safe_file_within_root(&gitignore_path, &canonical, locale)?;
            if gitignore_path.exists() {
                let existing = fs::read_to_string(&gitignore_path).unwrap_or_default();
                let mut appended = String::new();
                if !existing.is_empty() && !existing.ends_with('\n') {
                    appended.push('\n');
                }
                if !existing.is_empty() {
                    appended.push('\n');
                }
                appended.push_str(&format!("# MonoGit ({})\n", template.header_label()));
                appended.push_str(tpl_content);
                let mut file = OpenOptions::new()
                    .append(true)
                    .open(&gitignore_path)
                    .map_err(|err| match locale {
                        AppLocale::ZhCn => format!("追加 .gitignore 模板失败: {err}"),
                        AppLocale::En => format!("Failed to append .gitignore template: {err}"),
                    })?;
                file.write_all(appended.as_bytes()).map_err(|err| match locale {
                    AppLocale::ZhCn => format!("写入 .gitignore 失败: {err}"),
                    AppLocale::En => format!("Failed to write .gitignore: {err}"),
                })?;
            } else {
                fs::write(&gitignore_path, tpl_content).map_err(|err| match locale {
                    AppLocale::ZhCn => format!("创建 .gitignore 失败: {err}"),
                    AppLocale::En => format!("Failed to create .gitignore: {err}"),
                })?;
            }
        }

        // 按需创建初始 README.md（不覆盖既有 README）
        if create_readme && !has_readme_file(&canonical) {
            let readme_path = canonical.join("README.md");
            ensure_safe_file_within_root(&readme_path, &canonical, locale)?;
            let dir_name = canonical
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .filter(|n| !n.is_empty())
                .unwrap_or_else(|| "Repository".to_string());
            let readme_content = format!("# {dir_name}\n");
            fs::write(&readme_path, readme_content).map_err(|err| match locale {
                AppLocale::ZhCn => format!("创建 README.md 失败: {err}"),
                AppLocale::En => format!("Failed to create README.md: {err}"),
            })?;
        }

        if initial_commit {
            self.run_git_raw(Some(&canonical), &["add", "-A"], None, GIT_IO_TIMEOUT)
                .await?;
            let diff_check = self
                .run_git_output_inner(
                    Some(&canonical),
                    true,
                    &["diff", "--cached", "--quiet"],
                    None,
                    GIT_PROBE_TIMEOUT,
                )
                .await?;
            let commit_args: &[&str] = if diff_check.status.success() {
                // 空目录且未勾选模板/README：创建空初始提交以确保分支立即就绪
                &["commit", "--allow-empty", "-m", "Initial commit"]
            } else {
                &["commit", "-m", "Initial commit"]
            };
            self.run_git_raw(Some(&canonical), commit_args, None, GIT_IO_TIMEOUT)
                .await?;
        }

        self.inspect_repo(&canonical).await
    }

    async fn ensure_git_commit_identity(&self, cwd: &Path) -> Result<(), String> {
        let locale = self.locale.current();
        let has_env_name = env::var_os("GIT_AUTHOR_NAME")
            .filter(|v| !v.is_empty())
            .is_some()
            || env::var_os("GIT_COMMITTER_NAME")
                .filter(|v| !v.is_empty())
                .is_some();
        let has_env_email = env::var_os("GIT_AUTHOR_EMAIL")
            .filter(|v| !v.is_empty())
            .is_some()
            || env::var_os("GIT_COMMITTER_EMAIL")
                .filter(|v| !v.is_empty())
                .is_some();

        let (name_ok, email_ok) = tokio::join!(
            async {
                if has_env_name {
                    return true;
                }
                self.run_git_raw_no_locks(
                    Some(cwd),
                    &["config", "--get", "user.name"],
                    GIT_PROBE_TIMEOUT,
                )
                .await
                .map(|v| !String::from_utf8_lossy(&v).trim().is_empty())
                .unwrap_or(false)
            },
            async {
                if has_env_email {
                    return true;
                }
                self.run_git_raw_no_locks(
                    Some(cwd),
                    &["config", "--get", "user.email"],
                    GIT_PROBE_TIMEOUT,
                )
                .await
                .map(|v| !String::from_utf8_lossy(&v).trim().is_empty())
                .unwrap_or(false)
            }
        );

        if !name_ok || !email_ok {
            return Err(pick(
                locale,
                "未配置 Git 用户名或邮箱，无法执行初始提交；请先配置 git user.name 和 user.email，或取消勾选初始提交",
                "Git user.name or user.email is not configured; configure them first or uncheck Initial commit",
            )
            .to_string());
        }
        Ok(())
    }

    /// 预览指定文件的 4 档 `.gitignore` 规则建议，并实时统计各规则对当前未跟踪文件的命中数。
    pub async fn gitignore_preview(
        &self,
        repo_path: &Path,
        file_path: &str,
        custom_pattern: Option<&str>,
    ) -> Result<GitignorePreviewResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let rel_path = normalize_repo_rel_path(file_path, locale)?;

        let tracked_args = ["ls-files", "--error-unmatch", "--", rel_path.as_str()];
        let (untracked_res, tracked_res) = tokio::join!(
            self.run_git_raw_no_locks(
                Some(repo_path),
                &["ls-files", "--others", "--exclude-standard", "-z"],
                GIT_IO_TIMEOUT,
            ),
            self.run_git_output_inner(
                Some(repo_path),
                true,
                &tracked_args,
                None,
                GIT_PROBE_TIMEOUT,
            )
        );

        let untracked_bytes = untracked_res?;
        let untracked_files: Vec<String> = untracked_bytes
            .split(|b| *b == 0)
            .filter(|slice| !slice.is_empty())
            .map(|slice| String::from_utf8_lossy(slice).into_owned())
            .collect();

        let is_tracked = tracked_res.map(|out| out.status.success()).unwrap_or(false);

        let (file_pat, ext_pat, dir_pat) = build_suggested_patterns(&rel_path);
        let mut options = Vec::with_capacity(4);

        let (file_count, file_samples) = collect_rule_matches(&file_pat, &untracked_files);
        options.push(GitignoreRulePreview {
            kind: "file".to_string(),
            pattern: file_pat,
            match_count: file_count,
            matched_files: file_samples,
        });

        if let Some(pat) = ext_pat {
            let (count, samples) = collect_rule_matches(&pat, &untracked_files);
            options.push(GitignoreRulePreview {
                kind: "ext".to_string(),
                pattern: pat,
                match_count: count,
                matched_files: samples,
            });
        }

        if let Some(pat) = dir_pat {
            let (count, samples) = collect_rule_matches(&pat, &untracked_files);
            options.push(GitignoreRulePreview {
                kind: "dir".to_string(),
                pattern: pat,
                match_count: count,
                matched_files: samples,
            });
        }

        let custom_pat = custom_pattern
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.contains('\r') && !s.contains('\n') && !s.contains('\0'))
            .unwrap_or("")
            .to_string();
        let (custom_count, custom_samples) = if custom_pat.is_empty() {
            (0, Vec::new())
        } else {
            collect_rule_matches(&custom_pat, &untracked_files)
        };
        options.push(GitignoreRulePreview {
            kind: "custom".to_string(),
            pattern: custom_pat,
            match_count: custom_count,
            matched_files: custom_samples,
        });

        Ok(GitignorePreviewResult {
            file_path: rel_path,
            is_tracked,
            total_untracked_count: untracked_files.len(),
            options,
        })
    }

    /// 将规则安全追加至 `<repo>/.gitignore` 或 `<git-common-dir>/info/exclude`（完整兼容 Worktree），并返回可撤销快照。
    pub async fn gitignore_append(
        &self,
        repo_path: &Path,
        raw_pattern: &str,
        target: GitignoreTarget,
    ) -> Result<GitignoreAppendResult, String> {
        let locale = self.locale.current();
        let pattern = validate_gitignore_pattern(raw_pattern, locale)?;
        let target_file = self.resolve_gitignore_target_file(repo_path, target).await?;

        let existed_before = target_file.exists();
        let existing_bytes = if existed_before {
            fs::read(&target_file).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取忽略文件失败: {err}"),
                AppLocale::En => format!("Failed to read ignore file: {err}"),
            })?
        } else {
            Vec::new()
        };

        let existing_text = String::from_utf8_lossy(&existing_bytes);
        let already_present = existing_text
            .lines()
            .any(|line| line.trim_end_matches('\r') == pattern);

        if already_present {
            return Ok(GitignoreAppendResult {
                target: target.as_str().to_string(),
                target_display_path: target.display_path().to_string(),
                pattern: pattern.clone(),
                already_present: true,
                snapshot: GitignoreUndoSnapshot {
                    target: target.as_str().to_string(),
                    pattern,
                    existed_before,
                    previous_byte_len: existing_bytes.len(),
                    appended_text: String::new(),
                },
            });
        }

        let mut appended_text = String::with_capacity(pattern.len() + 2);
        if !existing_bytes.is_empty() && !existing_bytes.ends_with(b"\n") {
            appended_text.push('\n');
        }
        appended_text.push_str(&pattern);
        appended_text.push('\n');

        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&target_file)
            .map_err(|err| match locale {
                AppLocale::ZhCn => format!("打开忽略文件失败: {err}"),
                AppLocale::En => format!("Failed to open ignore file: {err}"),
            })?;
        file.write_all(appended_text.as_bytes())
            .map_err(|err| match locale {
                AppLocale::ZhCn => format!("写入忽略规则失败: {err}"),
                AppLocale::En => format!("Failed to write ignore rule: {err}"),
            })?;

        Ok(GitignoreAppendResult {
            target: target.as_str().to_string(),
            target_display_path: target.display_path().to_string(),
            pattern: pattern.clone(),
            already_present: false,
            snapshot: GitignoreUndoSnapshot {
                target: target.as_str().to_string(),
                pattern,
                existed_before,
                previous_byte_len: existing_bytes.len(),
                appended_text,
            },
        })
    }

    /// 撤销最近一次 `gitignore_append` 写入（校验尾部字节与长度，避免误覆盖外部人工修改）。
    pub async fn gitignore_undo(
        &self,
        repo_path: &Path,
        snapshot: &GitignoreUndoSnapshot,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        let target = GitignoreTarget::parse(&snapshot.target).ok_or_else(|| {
            pick(locale, "不支持的忽略目标类型", "Unsupported ignore target").to_string()
        })?;
        if snapshot.appended_text.is_empty() {
            return Ok(());
        }

        let target_file = self.resolve_gitignore_target_file(repo_path, target).await?;
        if !target_file.exists() {
            return Err(pick(
                locale,
                "目标忽略文件已不存在，无法撤销",
                "Ignore file no longer exists; cannot undo",
            )
            .to_string());
        }

        let current_bytes = fs::read(&target_file).map_err(|err| match locale {
            AppLocale::ZhCn => format!("读取忽略文件失败: {err}"),
            AppLocale::En => format!("Failed to read ignore file: {err}"),
        })?;

        let appended = snapshot.appended_text.as_bytes();
        let expected_len = snapshot
            .previous_byte_len
            .checked_add(appended.len())
            .ok_or_else(|| {
                pick(locale, "无效的撤销快照数据", "Invalid undo snapshot").to_string()
            })?;

        if current_bytes.len() != expected_len || !current_bytes.ends_with(appended) {
            return Err(pick(
                locale,
                "忽略文件已被外部修改，无法安全撤销本次写入",
                "Ignore file was modified externally; cannot safely undo",
            )
            .to_string());
        }

        if !snapshot.existed_before && snapshot.previous_byte_len == 0 {
            fs::remove_file(&target_file).map_err(|err| match locale {
                AppLocale::ZhCn => format!("删除新建的忽略文件失败: {err}"),
                AppLocale::En => format!("Failed to remove created ignore file: {err}"),
            })?;
        } else {
            fs::write(&target_file, &current_bytes[..snapshot.previous_byte_len]).map_err(
                |err| match locale {
                    AppLocale::ZhCn => format!("恢复忽略文件失败: {err}"),
                    AppLocale::En => format!("Failed to restore ignore file: {err}"),
                },
            )?;
        }

        Ok(())
    }

    async fn resolve_gitignore_target_file(
        &self,
        repo_path: &Path,
        target: GitignoreTarget,
    ) -> Result<PathBuf, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        let toplevel_bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--show-toplevel"],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let toplevel_raw = String::from_utf8_lossy(&toplevel_bytes);
        let raw_root = PathBuf::from(toplevel_raw.trim());
        let canonical_root = fs::canonicalize(&raw_root).map_err(|err| match locale {
            AppLocale::ZhCn => format!("解析仓库根目录失败: {err}"),
            AppLocale::En => format!("Failed to canonicalize repository root: {err}"),
        })?;

        match target {
            GitignoreTarget::Gitignore => {
                let candidate = canonical_root.join(".gitignore");
                ensure_safe_file_within_root(&candidate, &canonical_root, locale)?;
                Ok(candidate)
            }
            GitignoreTarget::Exclude => {
                let (exclude_raw, common_dir_raw) = tokio::join!(
                    self.run_git_raw_no_locks(
                        Some(&canonical_root),
                        &["rev-parse", "--git-path", "info/exclude"],
                        GIT_PROBE_TIMEOUT,
                    ),
                    self.run_git_raw_no_locks(
                        Some(&canonical_root),
                        &["rev-parse", "--git-common-dir"],
                        GIT_PROBE_TIMEOUT,
                    )
                );

                let exclude_bytes = exclude_raw?;
                let common_bytes = common_dir_raw?;
                let exclude_str = String::from_utf8_lossy(&exclude_bytes).trim().to_string();
                let common_str = String::from_utf8_lossy(&common_bytes).trim().to_string();
                if exclude_str.is_empty() || common_str.is_empty() {
                    return Err(pick(
                        locale,
                        "无法解析仓库 info/exclude 路径",
                        "Failed to resolve repository info/exclude path",
                    )
                    .to_string());
                }

                let common_path = {
                    let p = PathBuf::from(&common_str);
                    if p.is_absolute() {
                        p
                    } else {
                        canonical_root.join(p)
                    }
                };
                let canonical_common = fs::canonicalize(&common_path).map_err(|err| match locale {
                    AppLocale::ZhCn => format!("解析 Git 元数据目录失败: {err}"),
                    AppLocale::En => format!("Failed to canonicalize git common dir: {err}"),
                })?;

                let exclude_path = {
                    let p = PathBuf::from(&exclude_str);
                    if p.is_absolute() {
                        p
                    } else {
                        canonical_root.join(p)
                    }
                };

                let parent_info = exclude_path.parent().ok_or_else(|| {
                    pick(
                        locale,
                        "无效的 info/exclude 路径",
                        "Invalid info/exclude path",
                    )
                    .to_string()
                })?;

                if exclude_path.file_name() != Some(OsStr::new("exclude"))
                    || parent_info.file_name() != Some(OsStr::new("info"))
                {
                    return Err(pick(
                        locale,
                        "info/exclude 路径校验失败",
                        "info/exclude path validation failed",
                    )
                    .to_string());
                }

                let grandparent = parent_info.parent().ok_or_else(|| {
                    pick(
                        locale,
                        "无效的 info/exclude 父目录",
                        "Invalid info/exclude parent directory",
                    )
                    .to_string()
                })?;
                let canonical_grandparent = fs::canonicalize(grandparent).map_err(|err| match locale {
                    AppLocale::ZhCn => format!("解析 Git 目录边界失败: {err}"),
                    AppLocale::En => format!("Failed to resolve git directory boundary: {err}"),
                })?;
                if canonical_grandparent != canonical_common {
                    return Err(pick(
                        locale,
                        "info/exclude 超出仓库 Git 目录边界",
                        "info/exclude escapes git common directory boundary",
                    )
                    .to_string());
                }

                if !parent_info.exists() {
                    fs::create_dir_all(parent_info).map_err(|err| match locale {
                        AppLocale::ZhCn => format!("创建 .git/info 目录失败: {err}"),
                        AppLocale::En => format!("Failed to create .git/info directory: {err}"),
                    })?;
                }
                let canonical_info = fs::canonicalize(parent_info).map_err(|err| match locale {
                    AppLocale::ZhCn => format!("解析 .git/info 目录失败: {err}"),
                    AppLocale::En => format!("Failed to canonicalize .git/info directory: {err}"),
                })?;
                if !canonical_info.starts_with(&canonical_common) {
                    return Err(pick(
                        locale,
                        ".git/info 路径超出仓库边界",
                        ".git/info escapes repository git boundary",
                    )
                    .to_string());
                }

                let safe_exclude = canonical_info.join("exclude");
                ensure_safe_file_within_root(&safe_exclude, &canonical_common, locale)?;
                Ok(safe_exclude)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::i18n::LocaleState;
    use std::process::Command as StdCommand;
    use std::sync::Arc;
    use tempfile::tempdir;

    fn test_git() -> GitService {
        GitService::with_locale(Arc::new(LocaleState::new(AppLocale::ZhCn)))
    }

    fn init_repo_with_commit() -> tempfile::TempDir {
        let dir = tempdir().expect("tempdir");
        assert!(StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.name", "MonoGit Test"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.email", "test@monogit.local"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        fs::write(dir.path().join("README.md"), "# demo\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "."])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "initial"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        dir
    }

    #[test]
    fn suggested_patterns_handle_nested_root_and_extensionless_files() {
        let (f, ext, dir) = build_suggested_patterns("tmp/cache/a.json");
        assert_eq!(f, "tmp/cache/a.json");
        assert_eq!(ext.as_deref(), Some("*.json"));
        assert_eq!(dir.as_deref(), Some("tmp/cache/"));

        let (f2, ext2, dir2) = build_suggested_patterns("debug.log");
        assert_eq!(f2, "/debug.log");
        assert_eq!(ext2.as_deref(), Some("*.log"));
        assert_eq!(dir2, None);

        let (f3, ext3, dir3) = build_suggested_patterns(".env");
        assert_eq!(f3, "/.env");
        assert_eq!(ext3, None);
        assert_eq!(dir3, None);

        let (f4, ext4, dir4) = build_suggested_patterns("scripts/Makefile");
        assert_eq!(f4, "scripts/Makefile");
        assert_eq!(ext4, None);
        assert_eq!(dir4.as_deref(), Some("scripts/"));
    }

    #[test]
    fn gitignore_pattern_matcher_covers_standard_rules() {
        assert!(match_gitignore_pattern("/debug.log", "debug.log"));
        assert!(!match_gitignore_pattern("/debug.log", "sub/debug.log"));
        assert!(match_gitignore_pattern("*.json", "tmp/cache/a.json"));
        assert!(match_gitignore_pattern("*.json", "a.json"));
        assert!(!match_gitignore_pattern("*.json", "tmp/cache/b.log"));
        assert!(match_gitignore_pattern("tmp/cache/", "tmp/cache/a.json"));
        assert!(match_gitignore_pattern("tmp/cache/", "tmp/cache/deep/b.log"));
        assert!(!match_gitignore_pattern("tmp/cache/", "other/tmp/cache/a.json"));
        assert!(match_gitignore_pattern("cache/", "tmp/cache/a.json"));
        assert!(match_gitignore_pattern("scripts/tmp-*.mjs", "scripts/tmp-bench.mjs"));
        assert!(match_gitignore_pattern("a/**/b.txt", "a/b.txt"));
        assert!(match_gitignore_pattern("a/**/b.txt", "a/x/y/b.txt"));
        assert!(match_gitignore_pattern("**/dist/**", "apps/web/dist/index.js"));
        assert!(!match_gitignore_pattern("# comment", "comment"));
        assert!(!match_gitignore_pattern("!keep.log", "keep.log"));
    }

    #[test]
    fn validate_pattern_and_rel_path_block_injection_and_traversal() {
        assert!(validate_gitignore_pattern("*.log", AppLocale::En).is_ok());
        assert!(validate_gitignore_pattern("", AppLocale::En).is_err());
        assert!(validate_gitignore_pattern("   ", AppLocale::En).is_err());
        assert!(validate_gitignore_pattern("# comment", AppLocale::En).is_err());
        assert!(validate_gitignore_pattern("a\nb", AppLocale::En).is_err());
        assert!(validate_gitignore_pattern("a\rb", AppLocale::En).is_err());
        assert!(validate_gitignore_pattern("a\0b", AppLocale::En).is_err());

        assert_eq!(
            normalize_repo_rel_path("./tmp/cache/a.json", AppLocale::En).unwrap(),
            "tmp/cache/a.json"
        );
        assert!(normalize_repo_rel_path("../secret.txt", AppLocale::En).is_err());
        assert!(normalize_repo_rel_path("/etc/passwd", AppLocale::En).is_err());
        assert!(normalize_repo_rel_path(".git/config", AppLocale::En).is_err());
    }

    #[test]
    fn check_init_path_reports_all_directory_states() {
        let git = test_git();

        // 空路径 / 不存在 / 文件
        assert_eq!(git.check_init_path("  ", |_| None).status, "invalid");
        let missing = tempdir().unwrap();
        let missing_path = missing.path().join("does-not-exist");
        assert_eq!(
            git.check_init_path(missing_path.to_str().unwrap(), |_| None).status,
            "not-found"
        );

        let file_dir = tempdir().unwrap();
        let file_path = file_dir.path().join("a.txt");
        fs::write(&file_path, "hi").unwrap();
        assert_eq!(
            git.check_init_path(file_path.to_str().unwrap(), |_| None).status,
            "not-a-dir"
        );

        // 空目录
        let empty = tempdir().unwrap();
        let res_empty = git.check_init_path(empty.path().to_str().unwrap(), |_| None);
        assert_eq!(res_empty.status, "empty");
        assert_eq!(res_empty.file_count, 0);

        // 已有文件目录
        let with_files = tempdir().unwrap();
        fs::write(with_files.path().join("index.ts"), "export {}\n").unwrap();
        fs::write(with_files.path().join("README.md"), "# hi\n").unwrap();
        let res_files = git.check_init_path(with_files.path().to_str().unwrap(), |_| None);
        assert_eq!(res_files.status, "existing-files");
        assert_eq!(res_files.file_count, 2);
        assert!(res_files.has_readme);
        assert!(!res_files.has_gitignore);

        // 已是 Git 仓库 + 纳管 ID 透传
        let existing_git = init_repo_with_commit();
        let res_git = git.check_init_path(existing_git.path().to_str().unwrap(), |_| {
            Some("repo-123".to_string())
        });
        assert_eq!(res_git.status, "already-git");
        assert_eq!(res_git.existing_repo_id.as_deref(), Some("repo-123"));
    }

    #[tokio::test]
    async fn init_repo_creates_branch_template_readme_and_blocks_reinit() {
        let git = test_git();
        let dir = tempdir().unwrap();

        // 非法分支名拦截
        assert!(git
            .init_repo(
                dir.path().to_str().unwrap(),
                "-bad-branch",
                GitignoreTemplate::None,
                false,
                false
            )
            .await
            .is_err());

        // 正常初始化（不强依赖全局 git user.name，initial_commit = false）
        let inspection = git
            .init_repo(
                dir.path().to_str().unwrap(),
                "develop",
                GitignoreTemplate::Node,
                true,
                false,
            )
            .await
            .unwrap();
        assert_eq!(inspection.head_label, "develop");
        assert!(!inspection.is_detached);
        assert!(dir.path().join(".git").is_dir());
        assert!(fs::read_to_string(dir.path().join(".gitignore"))
            .unwrap()
            .contains("node_modules/"));
        assert!(fs::read_to_string(dir.path().join("README.md"))
            .unwrap()
            .starts_with("# "));

        // 再次初始化同一目录必须被拦截
        let reinit_err = git
            .init_repo(
                dir.path().to_str().unwrap(),
                "main",
                GitignoreTemplate::None,
                false,
                false,
            )
            .await
            .unwrap_err();
        assert!(reinit_err.contains(".git"));
    }

    #[tokio::test]
    async fn init_repo_preserves_existing_gitignore_and_readme() {
        let git = test_git();
        let dir = tempdir().unwrap();
        fs::write(dir.path().join(".gitignore"), "custom.tmp").unwrap();
        fs::write(dir.path().join("README.md"), "# Custom Readme\n").unwrap();

        let inspection = git
            .init_repo(
                dir.path().to_str().unwrap(),
                "main",
                GitignoreTemplate::Rust,
                true,
                false,
            )
            .await
            .unwrap();
        assert_eq!(inspection.head_label, "main");
        let gi = fs::read_to_string(dir.path().join(".gitignore")).unwrap();
        assert!(gi.starts_with("custom.tmp\n"));
        assert!(gi.contains("/target/"));
        assert_eq!(
            fs::read_to_string(dir.path().join("README.md")).unwrap(),
            "# Custom Readme\n"
        );
    }

    #[tokio::test]
    async fn gitignore_preview_append_and_undo_work_in_repo_and_worktree() {
        let git = test_git();
        let repo = init_repo_with_commit();

        fs::create_dir_all(repo.path().join("tmp/cache")).unwrap();
        fs::create_dir_all(repo.path().join("scripts")).unwrap();
        fs::write(repo.path().join("tmp/cache/a.json"), "{}").unwrap();
        fs::write(repo.path().join("tmp/cache/b.log"), "log").unwrap();
        fs::write(repo.path().join("tmp/cache/manifest.json"), "{}").unwrap();
        fs::write(repo.path().join("scripts/tmp-bench.mjs"), "").unwrap();

        let preview = git
            .gitignore_preview(repo.path(), "tmp/cache/a.json", Some("scripts/tmp-*.mjs"))
            .await
            .unwrap();
        assert!(!preview.is_tracked);
        assert_eq!(preview.total_untracked_count, 4);
        assert_eq!(preview.options.len(), 4);
        assert_eq!(preview.options[0].kind, "file");
        assert_eq!(preview.options[0].match_count, 1);
        assert_eq!(preview.options[1].kind, "ext");
        assert_eq!(preview.options[1].pattern, "*.json");
        assert_eq!(preview.options[1].match_count, 2);
        assert_eq!(preview.options[2].kind, "dir");
        assert_eq!(preview.options[2].pattern, "tmp/cache/");
        assert_eq!(preview.options[2].match_count, 3);
        assert_eq!(preview.options[3].kind, "custom");
        assert_eq!(preview.options[3].match_count, 1);

        // 已跟踪文件提示
        let tracked_preview = git
            .gitignore_preview(repo.path(), "README.md", None)
            .await
            .unwrap();
        assert!(tracked_preview.is_tracked);

        // 追加至 .gitignore（文件原本不存在）→ 撤销应直接删除 .gitignore
        let append1 = git
            .gitignore_append(repo.path(), "tmp/cache/", GitignoreTarget::Gitignore)
            .await
            .unwrap();
        assert!(!append1.already_present);
        assert!(!append1.snapshot.existed_before);
        assert_eq!(
            fs::read_to_string(repo.path().join(".gitignore")).unwrap(),
            "tmp/cache/\n"
        );
        // 确认 git 确实忽略了 tmp/cache/ 下 3 个文件（剩余未跟踪为 scripts/tmp-bench.mjs 与新建的 .gitignore）
        let preview_after = git
            .gitignore_preview(repo.path(), "scripts/tmp-bench.mjs", Some("tmp/cache/*"))
            .await
            .unwrap();
        assert_eq!(preview_after.total_untracked_count, 2);
        let custom_after = preview_after
            .options
            .iter()
            .find(|o| o.kind == "custom")
            .unwrap();
        assert_eq!(custom_after.match_count, 0);

        // 重复追加同一规则 -> already_present = true 且不重复写入
        let dup = git
            .gitignore_append(repo.path(), "tmp/cache/", GitignoreTarget::Gitignore)
            .await
            .unwrap();
        assert!(dup.already_present);
        assert_eq!(
            fs::read_to_string(repo.path().join(".gitignore")).unwrap(),
            "tmp/cache/\n"
        );

        // 撤销新建的 .gitignore
        git.gitignore_undo(repo.path(), &append1.snapshot)
            .await
            .unwrap();
        assert!(!repo.path().join(".gitignore").exists());

        // 已有 .gitignore（无尾部换行）追加并撤销，验证字节级无损还原
        fs::write(repo.path().join(".gitignore"), "*.bak").unwrap();
        let append2 = git
            .gitignore_append(repo.path(), "*.log", GitignoreTarget::Gitignore)
            .await
            .unwrap();
        assert!(append2.snapshot.existed_before);
        assert_eq!(
            fs::read_to_string(repo.path().join(".gitignore")).unwrap(),
            "*.bak\n*.log\n"
        );
        git.gitignore_undo(repo.path(), &append2.snapshot)
            .await
            .unwrap();
        assert_eq!(
            fs::read_to_string(repo.path().join(".gitignore")).unwrap(),
            "*.bak"
        );

        // 外部修改后拒绝撤销
        let append3 = git
            .gitignore_append(repo.path(), "*.tmp", GitignoreTarget::Gitignore)
            .await
            .unwrap();
        fs::write(repo.path().join(".gitignore"), "*.bak\n*.tmp\nmanual\n").unwrap();
        assert!(git.gitignore_undo(repo.path(), &append3.snapshot).await.is_err());

        // 兼容 linked worktree：写入 info/exclude 必须解析至共享 git-common-dir 的 info/exclude
        let wt_parent = tempdir().unwrap();
        let wt_path = wt_parent.path().join("linked-wt");
        assert!(StdCommand::new("git")
            .args([
                "worktree",
                "add",
                "-b",
                "wt-branch",
                wt_path.to_str().unwrap(),
            ])
            .current_dir(repo.path())
            .status()
            .unwrap()
            .success());
        assert!(wt_path.join(".git").is_file());

        let wt_append = git
            .gitignore_append(&wt_path, "local-scratch/", GitignoreTarget::Exclude)
            .await
            .unwrap();
        assert!(!wt_append.already_present);
        let common_exclude = fs::read_to_string(repo.path().join(".git/info/exclude")).unwrap();
        assert!(common_exclude.contains("local-scratch/"));

        git.gitignore_undo(&wt_path, &wt_append.snapshot)
            .await
            .unwrap();
        let common_exclude_after =
            fs::read_to_string(repo.path().join(".git/info/exclude")).unwrap();
        assert!(!common_exclude_after.contains("local-scratch/"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn gitignore_append_blocks_symlink_escape() {
        let git = test_git();
        let repo = init_repo_with_commit();
        let outside = tempdir().unwrap();
        let secret = outside.path().join("outside-file");
        fs::write(&secret, "keep\n").unwrap();

        std::os::unix::fs::symlink(&secret, repo.path().join(".gitignore")).unwrap();
        let err = git
            .gitignore_append(repo.path(), "*.log", GitignoreTarget::Gitignore)
            .await
            .unwrap_err();
        assert!(!err.is_empty());
        assert_eq!(fs::read_to_string(&secret).unwrap(), "keep\n");
    }

    #[tokio::test]
    async fn init_repo_with_initial_commit_creates_root_commit_when_identity_available() {
        let git = test_git();
        let dir = tempdir().unwrap();
        if git.ensure_git_commit_identity(dir.path()).await.is_err() {
            // 仅在无全局 Git 身份的环境跳过提交断言，验证缺少身份时不会留下 .git 目录
            assert!(git
                .init_repo(
                    dir.path().to_str().unwrap(),
                    "main",
                    GitignoreTemplate::None,
                    true,
                    true,
                )
                .await
                .is_err());
            assert!(!dir.path().join(".git").exists());
            return;
        }

        let inspection = git
            .init_repo(
                dir.path().to_str().unwrap(),
                "main",
                GitignoreTemplate::MacOs,
                true,
                true,
            )
            .await
            .unwrap();
        assert_eq!(inspection.head_label, "main");
        let status = git.status(dir.path()).await.unwrap();
        assert!(!status.is_initial_commit);
        assert!(status.staged.is_empty());
        assert!(status.unstaged.is_empty());
        assert_eq!(
            status.head_commit.unwrap().subject,
            "Initial commit"
        );
    }
}
