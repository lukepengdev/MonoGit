use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{BufReader, Cursor, Read};
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tokio::process::Command;
use tokio::time::timeout;

use crate::db::now_unix_millis;
use super::log::{decode_git_path, parse_date_ymd};
use super::{is_unborn_or_missing_head_error, GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};

const MAX_STATS_FILE_BYTES: u64 = 5 * 1024 * 1024;
const BINARY_PROBE_BYTES: usize = 8192;
const LARGEST_FILES_LIMIT: usize = 30;
const MAX_HEATMAP_DAYS: u32 = 3650;

const LOCK_FILES: &[&str] = &[
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "Cargo.lock",
    "Podfile.lock",
    "Package.resolved",
    "Gemfile.lock",
    "poetry.lock",
    "composer.lock",
    "gradle.lockfile",
    "go.sum",
    "flake.lock",
];

const GENERATED_SUFFIXES: &[&str] = &[
    ".min.js",
    ".min.css",
    ".map",
    ".pbxproj",
    ".xcworkspacedata",
    ".svg",
    ".g.dart",
    ".pb.go",
];

const BINARY_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "ico", "icns", "bmp", "tiff", "tif", "heic", "heif",
    "avif", "psd", "raw", "dng", "exr", "tga", "mp3", "wav", "ogg", "flac", "aac", "m4a", "opus",
    "wma", "mp4", "mov", "avi", "mkv", "webm", "m4v", "flv", "wmv", "woff", "woff2", "ttf", "otf",
    "eot", "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst", "lz4", "jar", "war", "ear",
    "apk", "aab", "ipa", "dmg", "iso", "pkg", "deb", "rpm", "msi", "exe", "dll", "so", "dylib",
    "a", "lib", "o", "obj", "bin", "dat", "class", "pyc", "pyo", "wasm", "node", "pdf", "doc",
    "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "sqlite", "sqlite3", "db", "rdb",
    "nib", "car", "assets", "sketch", "fig", "ai", "eps",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LanguageCategory {
    Code,
    ConfigDocs,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguageStat {
    pub key: String,
    pub name: String,
    pub category: LanguageCategory,
    pub files: u32,
    pub sloc: u64,
    pub comments: u64,
    pub blanks: u64,
    pub total_lines: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LargestFileStat {
    pub path: String,
    pub language_key: String,
    pub language_name: String,
    pub category: LanguageCategory,
    pub sloc: u64,
    pub comments: u64,
    pub blanks: u64,
    pub total_lines: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoCodeStats {
    pub head_short_hash: Option<String>,
    pub scanned_at: i64,
    pub from_cache: bool,
    pub elapsed_ms: u64,
    pub excluded_count: u32,
    pub languages: Vec<LanguageStat>,
    pub largest_files: Vec<LargestFileStat>,
    #[serde(rename = "recent30dAdded")]
    pub recent_30d_added: u64,
    #[serde(rename = "recent30dDeleted")]
    pub recent_30d_deleted: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeatmapDayBucket {
    pub date: String,
    pub commits: u32,
    pub additions: u64,
    pub deletions: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoActivityHeatmap {
    pub head_short_hash: Option<String>,
    pub scanned_at: i64,
    pub from_cache: bool,
    pub elapsed_ms: u64,
    pub total_commits: u32,
    pub current_streak_days: u32,
    pub longest_streak_days: u32,
    pub active_days: u32,
    pub days: Vec<HeatmapDayBucket>,
    pub hourly_counts: Vec<u32>,
    pub detected_emails: Vec<String>,
}

#[derive(Debug, Clone, Copy)]
struct CommentSyntax {
    line_slash: bool,
    line_hash: bool,
    hash_requires_boundary: bool,
    line_dash: bool,
    c_block: bool,
    nested_block: bool,
    html_block: bool,
    double_quotes: bool,
    single_quotes: SingleQuoteMode,
    backtick_quotes: bool,
    rust_raw_strings: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SingleQuoteMode {
    None,
    StringLiteral,
    CharLiteralOrLifetime,
}

#[derive(Debug, Clone, Copy)]
struct LanguageSpec {
    key: &'static str,
    name: &'static str,
    category: LanguageCategory,
    syntax: CommentSyntax,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct LineCounts {
    sloc: u64,
    comments: u64,
    blanks: u64,
}

impl LineCounts {
    fn total(self) -> u64 {
        self.sloc + self.comments + self.blanks
    }
}

enum FileScanOutcome {
    Counted(LineCounts),
    Binary,
}

const fn c_like_syntax(nested_block: bool, backtick_quotes: bool, rust_mode: bool) -> CommentSyntax {
    CommentSyntax {
        line_slash: true,
        line_hash: false,
        hash_requires_boundary: false,
        line_dash: false,
        c_block: true,
        nested_block,
        html_block: false,
        double_quotes: true,
        single_quotes: if rust_mode {
            SingleQuoteMode::CharLiteralOrLifetime
        } else {
            SingleQuoteMode::StringLiteral
        },
        backtick_quotes,
        rust_raw_strings: rust_mode,
    }
}

const HASH_LINE_SYNTAX: CommentSyntax = CommentSyntax {
    line_slash: false,
    line_hash: true,
    hash_requires_boundary: false,
    line_dash: false,
    c_block: false,
    nested_block: false,
    html_block: false,
    double_quotes: true,
    single_quotes: SingleQuoteMode::StringLiteral,
    backtick_quotes: false,
    rust_raw_strings: false,
};

const HASH_BOUNDARY_SYNTAX: CommentSyntax = CommentSyntax {
    line_slash: false,
    line_hash: true,
    hash_requires_boundary: true,
    line_dash: false,
    c_block: false,
    nested_block: false,
    html_block: false,
    double_quotes: true,
    single_quotes: SingleQuoteMode::StringLiteral,
    backtick_quotes: false,
    rust_raw_strings: false,
};

const PLAIN_TEXT_SYNTAX: CommentSyntax = CommentSyntax {
    line_slash: false,
    line_hash: false,
    hash_requires_boundary: false,
    line_dash: false,
    c_block: false,
    nested_block: false,
    html_block: false,
    double_quotes: false,
    single_quotes: SingleQuoteMode::None,
    backtick_quotes: false,
    rust_raw_strings: false,
};

fn is_lockfile_name(file_name: &str) -> bool {
    LOCK_FILES
        .iter()
        .any(|lock| lock.eq_ignore_ascii_case(file_name))
}

fn is_generated_or_minified_name(lower_name: &str) -> bool {
    if GENERATED_SUFFIXES
        .iter()
        .any(|suffix| lower_name.ends_with(suffix))
    {
        return true;
    }
    lower_name
        .find(".generated.")
        .is_some_and(|idx| idx + ".generated.".len() < lower_name.len())
}

fn is_binary_extension(lower_ext: &str) -> bool {
    BINARY_EXTENSIONS.contains(&lower_ext)
}

fn is_excluded_by_name(rel_path: &str) -> bool {
    let Some(file_name) = Path::new(rel_path).file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    if is_lockfile_name(file_name) {
        return true;
    }
    let lower_name = file_name.to_ascii_lowercase();
    if is_generated_or_minified_name(&lower_name) {
        return true;
    }
    if let Some(ext) = Path::new(&lower_name).extension().and_then(|e| e.to_str()) {
        return is_binary_extension(ext);
    }
    false
}

fn detect_language(rel_path: &str) -> Option<LanguageSpec> {
    let file_name = Path::new(rel_path).file_name()?.to_str()?;
    let lower_name = file_name.to_ascii_lowercase();
    if lower_name.ends_with(".env.example") {
        return Some(LanguageSpec {
            key: "config_text",
            name: "Config / Text",
            category: LanguageCategory::ConfigDocs,
            syntax: HASH_BOUNDARY_SYNTAX,
        });
    }

    let ext = Path::new(&lower_name).extension()?.to_str()?;
    match ext {
        "ts" | "tsx" | "mts" | "cts" => Some(LanguageSpec {
            key: "typescript",
            name: "TypeScript / TSX",
            category: LanguageCategory::Code,
            syntax: c_like_syntax(false, true, false),
        }),
        "js" | "jsx" | "mjs" | "cjs" => Some(LanguageSpec {
            key: "javascript",
            name: "JavaScript / JSX",
            category: LanguageCategory::Code,
            syntax: c_like_syntax(false, true, false),
        }),
        "rs" => Some(LanguageSpec {
            key: "rust",
            name: "Rust",
            category: LanguageCategory::Code,
            syntax: c_like_syntax(true, false, true),
        }),
        "swift" => Some(LanguageSpec {
            key: "swift",
            name: "Swift",
            category: LanguageCategory::Code,
            syntax: CommentSyntax {
                single_quotes: SingleQuoteMode::None,
                ..c_like_syntax(true, false, false)
            },
        }),
        "kt" | "kts" => Some(LanguageSpec {
            key: "kotlin",
            name: "Kotlin",
            category: LanguageCategory::Code,
            syntax: c_like_syntax(true, false, false),
        }),
        "ets" => Some(LanguageSpec {
            key: "arkts",
            name: "ArkTS",
            category: LanguageCategory::Code,
            syntax: c_like_syntax(false, true, false),
        }),
        "java" => Some(LanguageSpec {
            key: "java",
            name: "Java",
            category: LanguageCategory::Code,
            syntax: c_like_syntax(false, false, false),
        }),
        "go" => Some(LanguageSpec {
            key: "go",
            name: "Go",
            category: LanguageCategory::Code,
            syntax: c_like_syntax(false, true, false),
        }),
        "py" => Some(LanguageSpec {
            key: "python",
            name: "Python",
            category: LanguageCategory::Code,
            syntax: HASH_LINE_SYNTAX,
        }),
        "c" | "h" | "cpp" | "hpp" | "cc" | "cxx" | "m" | "mm" => Some(LanguageSpec {
            key: "c_cpp",
            name: "C / C++ / ObjC",
            category: LanguageCategory::Code,
            syntax: c_like_syntax(false, false, false),
        }),
        "dart" => Some(LanguageSpec {
            key: "dart",
            name: "Dart",
            category: LanguageCategory::Code,
            syntax: c_like_syntax(false, false, false),
        }),
        "cs" => Some(LanguageSpec {
            key: "csharp",
            name: "C#",
            category: LanguageCategory::Code,
            syntax: c_like_syntax(false, false, false),
        }),
        "rb" => Some(LanguageSpec {
            key: "ruby",
            name: "Ruby",
            category: LanguageCategory::Code,
            syntax: HASH_LINE_SYNTAX,
        }),
        "php" => Some(LanguageSpec {
            key: "php",
            name: "PHP",
            category: LanguageCategory::Code,
            syntax: CommentSyntax {
                line_hash: true,
                ..c_like_syntax(false, false, false)
            },
        }),
        "sh" | "bash" | "zsh" | "command" => Some(LanguageSpec {
            key: "shell",
            name: "Shell",
            category: LanguageCategory::Code,
            syntax: HASH_BOUNDARY_SYNTAX,
        }),
        "sql" => Some(LanguageSpec {
            key: "sql",
            name: "SQL",
            category: LanguageCategory::Code,
            syntax: CommentSyntax {
                line_slash: false,
                line_hash: false,
                hash_requires_boundary: false,
                line_dash: true,
                c_block: true,
                nested_block: false,
                html_block: false,
                double_quotes: true,
                single_quotes: SingleQuoteMode::StringLiteral,
                backtick_quotes: true,
                rust_raw_strings: false,
            },
        }),
        "css" => Some(LanguageSpec {
            key: "css",
            name: "CSS / SCSS / Less",
            category: LanguageCategory::Code,
            syntax: CommentSyntax {
                line_slash: false,
                ..c_like_syntax(false, false, false)
            },
        }),
        "scss" | "less" => Some(LanguageSpec {
            key: "css",
            name: "CSS / SCSS / Less",
            category: LanguageCategory::Code,
            syntax: c_like_syntax(false, false, false),
        }),
        "html" | "htm" | "vue" | "svelte" => Some(LanguageSpec {
            key: "html_web",
            name: "HTML / Vue / Svelte",
            category: LanguageCategory::Code,
            syntax: CommentSyntax {
                line_slash: false,
                line_hash: false,
                hash_requires_boundary: false,
                line_dash: false,
                c_block: false,
                nested_block: false,
                html_block: true,
                double_quotes: true,
                single_quotes: SingleQuoteMode::StringLiteral,
                backtick_quotes: false,
                rust_raw_strings: false,
            },
        }),
        "md" | "mdx" => Some(LanguageSpec {
            key: "markdown",
            name: "Markdown",
            category: LanguageCategory::ConfigDocs,
            syntax: CommentSyntax {
                html_block: true,
                backtick_quotes: true,
                ..PLAIN_TEXT_SYNTAX
            },
        }),
        "json" => Some(LanguageSpec {
            key: "json",
            name: "JSON",
            category: LanguageCategory::ConfigDocs,
            syntax: CommentSyntax {
                double_quotes: true,
                ..PLAIN_TEXT_SYNTAX
            },
        }),
        "jsonc" => Some(LanguageSpec {
            key: "json",
            name: "JSON",
            category: LanguageCategory::ConfigDocs,
            syntax: CommentSyntax {
                single_quotes: SingleQuoteMode::None,
                ..c_like_syntax(false, false, false)
            },
        }),
        "yml" | "yaml" => Some(LanguageSpec {
            key: "yaml",
            name: "YAML",
            category: LanguageCategory::ConfigDocs,
            syntax: HASH_BOUNDARY_SYNTAX,
        }),
        "toml" => Some(LanguageSpec {
            key: "toml",
            name: "TOML",
            category: LanguageCategory::ConfigDocs,
            syntax: HASH_LINE_SYNTAX,
        }),
        "xml" | "plist" => Some(LanguageSpec {
            key: "xml_plist",
            name: "XML / Plist / Strings",
            category: LanguageCategory::ConfigDocs,
            syntax: CommentSyntax {
                html_block: true,
                double_quotes: true,
                single_quotes: SingleQuoteMode::StringLiteral,
                ..PLAIN_TEXT_SYNTAX
            },
        }),
        "strings" => Some(LanguageSpec {
            key: "xml_plist",
            name: "XML / Plist / Strings",
            category: LanguageCategory::ConfigDocs,
            syntax: c_like_syntax(false, false, false),
        }),
        "ini" | "cfg" | "conf" => Some(LanguageSpec {
            key: "config_text",
            name: "Config / Text",
            category: LanguageCategory::ConfigDocs,
            syntax: HASH_BOUNDARY_SYNTAX,
        }),
        "txt" => Some(LanguageSpec {
            key: "config_text",
            name: "Config / Text",
            category: LanguageCategory::ConfigDocs,
            syntax: PLAIN_TEXT_SYNTAX,
        }),
        _ => None,
    }
}

fn read_probe(file: &mut File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut total = 0;
    while total < buf.len() {
        let n = file.read(&mut buf[total..])?;
        if n == 0 {
            break;
        }
        total += n;
    }
    Ok(total)
}

fn probe_contains_nul(path: &Path) -> std::io::Result<bool> {
    let mut file = File::open(path)?;
    let mut probe = [0u8; BINARY_PROBE_BYTES];
    let n = read_probe(&mut file, &mut probe)?;
    Ok(probe[..n].contains(&0))
}

fn scan_file_lines(path: &Path, syntax: CommentSyntax) -> std::io::Result<FileScanOutcome> {
    let mut file = File::open(path)?;
    let mut probe = [0u8; BINARY_PROBE_BYTES];
    let n = read_probe(&mut file, &mut probe)?;
    if probe[..n].contains(&0) {
        return Ok(FileScanOutcome::Binary);
    }

    let chained = Cursor::new(&probe[..n]).chain(file);
    let mut reader = BufReader::new(chained);
    Ok(FileScanOutcome::Counted(count_reader_lines(
        &mut reader,
        syntax,
    )?))
}

fn count_reader_lines<R: std::io::BufRead>(
    reader: &mut R,
    syntax: CommentSyntax,
) -> std::io::Result<LineCounts> {
    let mut counts = LineCounts::default();
    let mut buf = Vec::with_capacity(256);
    let mut block_depth: usize = 0;
    let mut in_html_comment = false;
    let mut is_first_line = true;

    loop {
        buf.clear();
        let bytes_read = reader.read_until(b'\n', &mut buf)?;
        if bytes_read == 0 {
            break;
        }

        let mut slice = buf.as_slice();
        if is_first_line {
            is_first_line = false;
            if let Some(stripped) = slice.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
                slice = stripped;
            }
        }
        while let Some(&last) = slice.last() {
            if last == b'\n' || last == b'\r' {
                slice = &slice[..slice.len() - 1];
            } else {
                break;
            }
        }

        classify_line(slice, syntax, &mut block_depth, &mut in_html_comment, &mut counts);
    }

    Ok(counts)
}

fn is_blank_line(line: &[u8]) -> bool {
    line.iter()
        .all(|&b| matches!(b, b' ' | b'\t' | 0x0B | 0x0C))
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// 若 `line[pos]` 是合法引号字符串起点，返回跳过该引号字面量后的下标（仅单行内匹配）。
fn advance_quoted_literal(line: &[u8], pos: usize, quote: u8) -> usize {
    let mut i = pos + 1;
    while i < line.len() {
        if line[i] == b'\\' {
            i = (i + 2).min(line.len());
            continue;
        }
        if line[i] == quote {
            return i + 1;
        }
        i += 1;
    }
    line.len()
}

/// 尝试从 `line[pos]` 跳过单行内闭合的反引号字符串；若未在本行闭合则只跳过当前反引号。
fn advance_backtick_if_closed(line: &[u8], pos: usize) -> usize {
    let mut i = pos + 1;
    while i < line.len() {
        if line[i] == b'\\' {
            i += 2;
            continue;
        }
        if line[i] == b'`' {
            return i + 1;
        }
        i += 1;
    }
    pos + 1
}

/// 处理 Rust 字符字面量 `'x'` / `'\n'` / `'\u{...}'`；若是生命周期 `'a` 则仅前进 1 字节。
fn advance_rust_single_quote(line: &[u8], pos: usize) -> usize {
    let rest = &line[pos + 1..];
    if rest.is_empty() {
        return pos + 1;
    }
    if rest[0] == b'\\' {
        if rest.get(1) == Some(&b'u') && rest.get(2) == Some(&b'{') {
            if let Some(close_brace) = rest[3..].iter().take(10).position(|&b| b == b'}') {
                let quote_idx = 3 + close_brace + 1;
                if rest.get(quote_idx) == Some(&b'\'') {
                    return pos + 1 + quote_idx + 1;
                }
            }
        } else if rest.len() >= 3 && rest[2] == b'\'' {
            return pos + 4;
        } else if rest.get(1) == Some(&b'x') && rest.len() >= 5 && rest[4] == b'\'' {
            return pos + 6;
        }
        return pos + 1;
    }

    if let Ok(s) = std::str::from_utf8(rest) {
        if let Some(ch) = s.chars().next() {
            let char_len = ch.len_utf8();
            if ch != '\'' && rest.get(char_len) == Some(&b'\'') {
                return pos + 1 + char_len + 1;
            }
        }
    }
    pos + 1
}

/// 尝试从 `line[pos]` 匹配单行内闭合的 Rust 原始字符串 `r"..."` / `r#"..."#`。
fn try_advance_rust_raw_string(line: &[u8], pos: usize) -> Option<usize> {
    if line[pos] != b'r' || (pos > 0 && is_ident_byte(line[pos - 1])) {
        return None;
    }
    let mut i = pos + 1;
    let mut hashes = 0usize;
    while i < line.len() && line[i] == b'#' {
        hashes += 1;
        i += 1;
    }
    if line.get(i) != Some(&b'"') {
        return None;
    }
    i += 1;
    while i < line.len() {
        if line[i] == b'"' {
            let after_quote = i + 1;
            if after_quote + hashes <= line.len()
                && line[after_quote..after_quote + hashes]
                    .iter()
                    .all(|&b| b == b'#')
            {
                return Some(after_quote + hashes);
            }
        }
        i += 1;
    }
    None
}

fn classify_line(
    line: &[u8],
    syntax: CommentSyntax,
    block_depth: &mut usize,
    in_html_comment: &mut bool,
    counts: &mut LineCounts,
) {
    if is_blank_line(line) {
        counts.blanks += 1;
        return;
    }

    let mut has_code = false;
    let mut has_comment = false;
    let mut i = 0usize;

    while i < line.len() {
        if *in_html_comment {
            has_comment = true;
            if line[i..].starts_with(b"-->") {
                *in_html_comment = false;
                i += 3;
            } else {
                i += 1;
            }
            continue;
        }

        if *block_depth > 0 {
            has_comment = true;
            if syntax.nested_block && line[i..].starts_with(b"/*") {
                *block_depth += 1;
                i += 2;
            } else if line[i..].starts_with(b"*/") {
                *block_depth -= 1;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }

        if matches!(line[i], b' ' | b'\t' | 0x0B | 0x0C) {
            i += 1;
            continue;
        }

        if syntax.line_slash && line[i..].starts_with(b"//") {
            has_comment = true;
            break;
        }

        if syntax.line_hash && line[i] == b'#' {
            let is_comment = if syntax.hash_requires_boundary {
                i == 0
                    || matches!(
                        line[i - 1],
                        b' ' | b'\t' | b';' | b'(' | b')' | b'{' | b'}'
                    )
            } else {
                true
            };
            if is_comment {
                has_comment = true;
                break;
            }
        }

        if syntax.line_dash && line[i..].starts_with(b"--") {
            has_comment = true;
            break;
        }

        if syntax.c_block && line[i..].starts_with(b"/*") {
            has_comment = true;
            *block_depth = 1;
            i += 2;
            continue;
        }

        if syntax.html_block && line[i..].starts_with(b"<!--") {
            has_comment = true;
            *in_html_comment = true;
            i += 4;
            continue;
        }

        if syntax.rust_raw_strings {
            if let Some(next_i) = try_advance_rust_raw_string(line, i) {
                has_code = true;
                i = next_i;
                continue;
            }
        }

        if syntax.double_quotes && line[i] == b'"' {
            has_code = true;
            i = advance_quoted_literal(line, i, b'"');
            continue;
        }

        if line[i] == b'\'' {
            match syntax.single_quotes {
                SingleQuoteMode::StringLiteral => {
                    has_code = true;
                    i = advance_quoted_literal(line, i, b'\'');
                    continue;
                }
                SingleQuoteMode::CharLiteralOrLifetime => {
                    has_code = true;
                    i = advance_rust_single_quote(line, i);
                    continue;
                }
                SingleQuoteMode::None => {}
            }
        }

        if syntax.backtick_quotes && line[i] == b'`' {
            has_code = true;
            i = advance_backtick_if_closed(line, i);
            continue;
        }

        has_code = true;
        i += 1;
    }

    if has_code {
        counts.sloc += 1;
    } else if has_comment {
        counts.comments += 1;
    } else {
        counts.blanks += 1;
    }
}

/// 解析类似 `src/{old.rs => new.rs}` 或 `old.rs => new.rs` 的 numstat 重命名路径并判断是否涉及锁文件。
fn numstat_path_is_lockfile(raw_path: &str) -> bool {
    let decoded = decode_git_path(raw_path.trim());
    if let Some(file_name) = Path::new(&decoded).file_name().and_then(|n| n.to_str()) {
        if is_lockfile_name(file_name) {
            return true;
        }
    }

    if let (Some(open), Some(close)) = (decoded.find('{'), decoded.rfind('}')) {
        if open < close {
            let inside = &decoded[open + 1..close];
            if let Some((old_mid, new_mid)) = inside.split_once(" => ") {
                let prefix = &decoded[..open];
                let suffix = &decoded[close + 1..];
                let old_full = format!("{prefix}{old_mid}{suffix}");
                let new_full = format!("{prefix}{new_mid}{suffix}");
                return is_lockfile_in_path(&old_full) || is_lockfile_in_path(&new_full);
            }
        }
    }

    if let Some((old_path, new_path)) = decoded.split_once(" => ") {
        return is_lockfile_in_path(old_path.trim()) || is_lockfile_in_path(new_path.trim());
    }

    false
}

fn is_lockfile_in_path(path: &str) -> bool {
    Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(is_lockfile_name)
}

fn parse_numstat_totals(raw: &str) -> (u64, u64) {
    let mut added: u64 = 0;
    let mut deleted: u64 = 0;

    for line in raw.lines() {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.is_empty() {
            continue;
        }
        let mut cols = trimmed.splitn(3, '\t');
        let (Some(add_s), Some(del_s), Some(path_s)) = (cols.next(), cols.next(), cols.next())
        else {
            continue;
        };
        let Ok(add) = add_s.trim().parse::<u64>() else {
            continue;
        };
        let Ok(del) = del_s.trim().parse::<u64>() else {
            continue;
        };
        if numstat_path_is_lockfile(path_s) {
            continue;
        }
        added = added.saturating_add(add);
        deleted = deleted.saturating_add(del);
    }

    (added, deleted)
}

/// 将合法公历年月日转换为自 1970-01-01 起的整数天数（Howard Hinnant 算法）。
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = month as i64;
    let d = day as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d)
}

fn ymd_to_epoch_days(ymd: &str) -> Option<i64> {
    let (year, month, day) = parse_date_ymd(ymd)?;
    Some(days_from_civil(year, month, day))
}

/// 直接从 Git `%aI`（如 `2026-12-28T08:53:37+08:00`）提取本地日历日 `YYYY-MM-DD` 与小时 `0..23`。
pub fn parse_iso8601_date_hour(iso: &str) -> Option<(String, u8)> {
    let trimmed = iso.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 13 || !bytes[..13].is_ascii() {
        return None;
    }
    let date_part = &trimmed[..10];
    parse_date_ymd(date_part)?;
    if bytes[10] != b'T' && bytes[10] != b't' {
        return None;
    }
    if !bytes[11].is_ascii_digit() || !bytes[12].is_ascii_digit() {
        return None;
    }
    let hour: u8 = trimmed[11..13].parse().ok()?;
    if hour > 23 {
        return None;
    }
    Some((date_part.to_string(), hour))
}

/// 基于排序去重的活跃日期列表计算 `(currentStreakDays, longestStreakDays)`。
/// `currentStreakDays` 以今天或昨天为起点向前回溯连续活跃天数。
pub fn compute_streaks(sorted_active_dates: &[String], today_ymd: &str) -> (u32, u32) {
    let mut epoch_days: Vec<i64> = sorted_active_dates
        .iter()
        .filter_map(|d| ymd_to_epoch_days(d))
        .collect();
    epoch_days.sort_unstable();
    epoch_days.dedup();

    if epoch_days.is_empty() {
        return (0, 0);
    }

    let mut longest = 1u32;
    let mut run = 1u32;
    for pair in epoch_days.windows(2) {
        if pair[1] == pair[0] + 1 {
            run += 1;
            longest = longest.max(run);
        } else {
            run = 1;
        }
    }

    let current = match ymd_to_epoch_days(today_ymd) {
        Some(today_day) => {
            let active_set: HashSet<i64> = epoch_days.iter().copied().collect();
            let mut cursor = if active_set.contains(&today_day) {
                Some(today_day)
            } else if active_set.contains(&(today_day - 1)) {
                Some(today_day - 1)
            } else {
                None
            };
            let mut streak = 0u32;
            while let Some(day) = cursor {
                if active_set.contains(&day) {
                    streak += 1;
                    cursor = Some(day - 1);
                } else {
                    break;
                }
            }
            streak
        }
        None => 0,
    };

    (current, longest)
}

#[derive(Debug, Default)]
struct ParsedHeatmapData {
    total_commits: u32,
    days: BTreeMap<String, HeatmapDayBucket>,
    hourly_counts: Vec<u32>,
}

fn parse_heatmap_log(
    raw: &str,
    author_emails: Option<&[String]>,
) -> ParsedHeatmapData {
    let email_filter: Option<HashSet<String>> = author_emails.and_then(|list| {
        let set: HashSet<String> = list
            .iter()
            .map(|e| e.trim().to_ascii_lowercase())
            .filter(|e| !e.is_empty())
            .collect();
        if set.is_empty() {
            None
        } else {
            Some(set)
        }
    });

    let mut seen_hashes: HashSet<String> = HashSet::new();
    let mut total_commits: u32 = 0;
    let mut days: BTreeMap<String, HeatmapDayBucket> = BTreeMap::new();
    let mut hourly_counts = vec![0u32; 24];
    let mut active_date: Option<String> = None;

    for line in raw.lines() {
        let trimmed = line.trim_end_matches('\r');
        if let Some(rest) = trimmed.strip_prefix("---COMMIT\x1f") {
            active_date = None;
            let mut parts = rest.splitn(3, '\x1f');
            let (Some(hash), Some(iso), Some(email)) = (parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            let hash = hash.trim();
            if hash.is_empty() || !seen_hashes.insert(hash.to_string()) {
                continue;
            }
            if let Some(filter) = email_filter.as_ref() {
                let norm_email = email.trim().to_ascii_lowercase();
                if !filter.contains(&norm_email) {
                    continue;
                }
            }
            let Some((date_ymd, hour)) = parse_iso8601_date_hour(iso) else {
                continue;
            };
            total_commits = total_commits.saturating_add(1);
            if let Some(slot) = hourly_counts.get_mut(hour as usize) {
                *slot = slot.saturating_add(1);
            }
            let bucket = days.entry(date_ymd.clone()).or_insert_with(|| HeatmapDayBucket {
                date: date_ymd.clone(),
                commits: 0,
                additions: 0,
                deletions: 0,
            });
            bucket.commits = bucket.commits.saturating_add(1);
            active_date = Some(date_ymd);
            continue;
        }

        if trimmed.is_empty() {
            continue;
        }

        let Some(ref date_key) = active_date else {
            continue;
        };
        let mut cols = trimmed.splitn(3, '\t');
        let (Some(add_s), Some(del_s), Some(_path_s)) = (cols.next(), cols.next(), cols.next())
        else {
            continue;
        };
        let (Ok(add), Ok(del)) = (add_s.trim().parse::<u64>(), del_s.trim().parse::<u64>()) else {
            continue;
        };
        if let Some(bucket) = days.get_mut(date_key) {
            bucket.additions = bucket.additions.saturating_add(add);
            bucket.deletions = bucket.deletions.saturating_add(del);
        }
    }

    ParsedHeatmapData {
        total_commits,
        days,
        hourly_counts,
    }
}

fn extract_emails_from_config_z(bytes: &[u8], seen_lower: &mut HashSet<String>, out: &mut Vec<String>) {
    for raw_entry in bytes.split(|&b| b == 0) {
        if raw_entry.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(raw_entry);
        let Some((key, val)) = text.split_once('\n') else {
            continue;
        };
        if key.trim().eq_ignore_ascii_case("user.email") {
            let trimmed = val.trim();
            if !trimmed.is_empty() && seen_lower.insert(trimmed.to_ascii_lowercase()) {
                out.push(trimmed.to_string());
            }
        }
    }
}

fn fallback_utc_today_ymd() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    let days = secs.div_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

async fn resolve_local_today_ymd() -> String {
    #[cfg(unix)]
    {
        let fut = async {
            let output = Command::new("date")
                .arg("+%Y-%m-%d")
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .stdin(Stdio::null())
                .kill_on_drop(true)
                .output()
                .await
                .ok()?;
            if !output.status.success() {
                return None;
            }
            let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
            parse_date_ymd(&text)?;
            Some(text)
        };
        if let Ok(Some(ymd)) = timeout(Duration::from_secs(2), fut).await {
            return ymd;
        }
    }
    fallback_utc_today_ymd()
}

fn collect_code_stats_sync(repo_path: &Path, paths: Vec<String>) -> (u32, Vec<LanguageStat>, Vec<LargestFileStat>) {
    let mut excluded_count: u32 = 0;

    struct LangAcc {
        spec: LanguageSpec,
        files: u32,
        sloc: u64,
        comments: u64,
        blanks: u64,
        total_lines: u64,
    }

    let mut lang_map: HashMap<&'static str, LangAcc> = HashMap::new();
    let mut all_files: Vec<LargestFileStat> = Vec::new();

    for rel_path in paths {
        if is_excluded_by_name(&rel_path) {
            excluded_count = excluded_count.saturating_add(1);
            continue;
        }

        let full_path = repo_path.join(&rel_path);
        let Ok(meta) = std::fs::symlink_metadata(&full_path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            continue;
        }
        if meta.len() > MAX_STATS_FILE_BYTES {
            excluded_count = excluded_count.saturating_add(1);
            continue;
        }

        let Some(spec) = detect_language(&rel_path) else {
            if matches!(probe_contains_nul(&full_path), Ok(true)) {
                excluded_count = excluded_count.saturating_add(1);
            }
            continue;
        };

        let counts = match scan_file_lines(&full_path, spec.syntax) {
            Ok(FileScanOutcome::Counted(counts)) => counts,
            Ok(FileScanOutcome::Binary) => {
                excluded_count = excluded_count.saturating_add(1);
                continue;
            }
            Err(_) => continue,
        };

        let total_lines = counts.total();
        let entry = lang_map.entry(spec.key).or_insert_with(|| LangAcc {
            spec,
            files: 0,
            sloc: 0,
            comments: 0,
            blanks: 0,
            total_lines: 0,
        });
        entry.files = entry.files.saturating_add(1);
        entry.sloc = entry.sloc.saturating_add(counts.sloc);
        entry.comments = entry.comments.saturating_add(counts.comments);
        entry.blanks = entry.blanks.saturating_add(counts.blanks);
        entry.total_lines = entry.total_lines.saturating_add(total_lines);

        all_files.push(LargestFileStat {
            path: rel_path,
            language_key: spec.key.to_string(),
            language_name: spec.name.to_string(),
            category: spec.category,
            sloc: counts.sloc,
            comments: counts.comments,
            blanks: counts.blanks,
            total_lines,
        });
    }

    let mut languages: Vec<LanguageStat> = lang_map
        .into_values()
        .map(|acc| LanguageStat {
            key: acc.spec.key.to_string(),
            name: acc.spec.name.to_string(),
            category: acc.spec.category,
            files: acc.files,
            sloc: acc.sloc,
            comments: acc.comments,
            blanks: acc.blanks,
            total_lines: acc.total_lines,
        })
        .collect();

    languages.sort_by(|a, b| {
        b.sloc
            .cmp(&a.sloc)
            .then_with(|| b.total_lines.cmp(&a.total_lines))
            .then_with(|| b.files.cmp(&a.files))
            .then_with(|| a.key.cmp(&b.key))
    });

    all_files.sort_by(|a, b| {
        b.total_lines
            .cmp(&a.total_lines)
            .then_with(|| b.sloc.cmp(&a.sloc))
            .then_with(|| a.path.cmp(&b.path))
    });
    all_files.truncate(LARGEST_FILES_LIMIT);

    (excluded_count, languages, all_files)
}

impl GitService {
    async fn resolve_head_short_hash(&self, repo_path: &Path) -> Option<String> {
        let bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--short", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .ok()?;
        let trimmed = String::from_utf8_lossy(&bytes).trim().to_string();
        (!trimmed.is_empty()).then_some(trimmed)
    }

    /// 扫描当前工作区代码体量统计（语言分布、SLOC/注释/空行、Top 30 大文件与近 30 天增删行）。
    pub async fn repo_code_stats(
        &self,
        repo_path: &Path,
        include_untracked: Option<bool>,
        _force_refresh: Option<bool>,
    ) -> Result<RepoCodeStats, String> {
        self.ensure_repo_root(repo_path)?;
        let started = Instant::now();
        let scanned_at = now_unix_millis();
        let with_untracked = include_untracked.unwrap_or(true);

        let tracked_fut = self.run_git_raw_no_locks(
            Some(repo_path),
            &["ls-files", "-z"],
            GIT_IO_TIMEOUT,
        );
        let untracked_fut = async {
            if with_untracked {
                self.run_git_raw_no_locks(
                    Some(repo_path),
                    &["ls-files", "--others", "--exclude-standard", "-z"],
                    GIT_IO_TIMEOUT,
                )
                .await
            } else {
                Ok(Vec::new())
            }
        };
        let recent_numstat_fut = self.run_git_raw_no_locks(
            Some(repo_path),
            &[
                "log",
                "--since=30 days ago",
                "--no-merges",
                "--numstat",
                "--format=",
            ],
            GIT_IO_TIMEOUT,
        );
        let head_fut = self.resolve_head_short_hash(repo_path);

        let (tracked_res, untracked_res, recent_res, head_short_hash) =
            tokio::join!(tracked_fut, untracked_fut, recent_numstat_fut, head_fut);

        let tracked_bytes = tracked_res?;
        let untracked_bytes = untracked_res?;

        let (recent_30d_added, recent_30d_deleted) = match recent_res {
            Ok(bytes) => parse_numstat_totals(&String::from_utf8_lossy(&bytes)),
            Err(err) if is_unborn_or_missing_head_error(&err) => (0, 0),
            Err(err) => return Err(err),
        };

        let mut seen = HashSet::new();
        let mut paths = Vec::new();
        for raw in tracked_bytes
            .split(|&b| b == 0)
            .chain(untracked_bytes.split(|&b| b == 0))
        {
            if raw.is_empty() {
                continue;
            }
            let rel = String::from_utf8_lossy(raw).into_owned();
            if self.validate_repo_relative_path(&rel).is_ok() && seen.insert(rel.clone()) {
                paths.push(rel);
            }
        }

        let repo_owned = repo_path.to_path_buf();
        let (excluded_count, languages, largest_files) =
            tokio::task::spawn_blocking(move || collect_code_stats_sync(&repo_owned, paths))
                .await
                .map_err(|err| format!("Failed to scan repository code stats: {err}"))?;

        Ok(RepoCodeStats {
            head_short_hash,
            scanned_at,
            from_cache: false,
            elapsed_ms: started.elapsed().as_millis() as u64,
            excluded_count,
            languages,
            largest_files,
            recent_30d_added,
            recent_30d_deleted,
        })
    }

    /// 扫描单仓库提交活跃热力图（按 commit hash 去重、支持作者邮箱过滤、Streak 与 24h 分布）。
    pub async fn repo_activity_heatmap(
        &self,
        repo_path: &Path,
        days: Option<u32>,
        include_merges: Option<bool>,
        author_emails: Option<Vec<String>>,
        _force_refresh: Option<bool>,
    ) -> Result<RepoActivityHeatmap, String> {
        self.ensure_repo_root(repo_path)?;
        let started = Instant::now();
        let scanned_at = now_unix_millis();

        let days_window = days.unwrap_or(365).clamp(1, MAX_HEATMAP_DAYS);
        let since_arg = format!("--since={days_window} days ago");
        let with_merges = include_merges.unwrap_or(true);

        let mut log_args = vec!["log", since_arg.as_str()];
        if !with_merges {
            log_args.push("--no-merges");
        }
        log_args.push("--format=---COMMIT%x1f%H%x1f%aI%x1f%ae");
        log_args.push("--numstat");

        let log_fut = self.run_git_raw_no_locks(Some(repo_path), &log_args, GIT_IO_TIMEOUT);
        let local_cfg_fut = self.run_git_raw_no_locks(
            Some(repo_path),
            &["config", "--local", "--list", "-z"],
            GIT_PROBE_TIMEOUT,
        );
        let global_cfg_fut = self.run_git_raw_no_locks(
            Some(repo_path),
            &["config", "--global", "--list", "-z"],
            GIT_PROBE_TIMEOUT,
        );
        let effective_cfg_fut = self.run_git_raw_no_locks(
            Some(repo_path),
            &["config", "--list", "-z"],
            GIT_PROBE_TIMEOUT,
        );
        let head_fut = self.resolve_head_short_hash(repo_path);
        let today_fut = resolve_local_today_ymd();

        let (log_res, local_cfg_res, global_cfg_res, effective_cfg_res, head_short_hash, today_ymd) =
            tokio::join!(
                log_fut,
                local_cfg_fut,
                global_cfg_fut,
                effective_cfg_fut,
                head_fut,
                today_fut,
            );

        let mut seen_emails = HashSet::new();
        let mut detected_emails = Vec::new();
        for bytes in [local_cfg_res, effective_cfg_res, global_cfg_res]
            .into_iter()
            .flatten()
        {
            extract_emails_from_config_z(&bytes, &mut seen_emails, &mut detected_emails);
        }

        let log_bytes = match log_res {
            Ok(bytes) => bytes,
            Err(err) if is_unborn_or_missing_head_error(&err) => {
                return Ok(RepoActivityHeatmap {
                    head_short_hash,
                    scanned_at,
                    from_cache: false,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    total_commits: 0,
                    current_streak_days: 0,
                    longest_streak_days: 0,
                    active_days: 0,
                    days: Vec::new(),
                    hourly_counts: vec![0u32; 24],
                    detected_emails,
                });
            }
            Err(err) => return Err(err),
        };

        let parsed = parse_heatmap_log(
            &String::from_utf8_lossy(&log_bytes),
            author_emails.as_deref(),
        );
        let day_list: Vec<HeatmapDayBucket> = parsed.days.into_values().collect();
        let active_date_keys: Vec<String> = day_list.iter().map(|b| b.date.clone()).collect();
        let (current_streak_days, longest_streak_days) =
            compute_streaks(&active_date_keys, &today_ymd);
        let active_days = day_list.len() as u32;

        Ok(RepoActivityHeatmap {
            head_short_hash,
            scanned_at,
            from_cache: false,
            elapsed_ms: started.elapsed().as_millis() as u64,
            total_commits: parsed.total_commits,
            current_streak_days,
            longest_streak_days,
            active_days,
            days: day_list,
            hourly_counts: parsed.hourly_counts,
            detected_emails,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::i18n::{AppLocale, LocaleState};
    use std::io::BufReader;
    use std::process::Command as StdCommand;
    use std::sync::Arc;
    use tempfile::tempdir;

    fn count_str(src: &str, syntax: CommentSyntax) -> LineCounts {
        let mut reader = BufReader::new(src.as_bytes());
        count_reader_lines(&mut reader, syntax).unwrap()
    }

    fn init_temp_repo() -> tempfile::TempDir {
        let dir = tempdir().expect("create temp dir");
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
        dir
    }

    fn commit_as(dir: &Path, msg: &str, author: &str, email: &str, date_iso: Option<&str>) {
        assert!(StdCommand::new("git")
            .args(["add", "-A"])
            .current_dir(dir)
            .status()
            .unwrap()
            .success());
        let mut cmd = StdCommand::new("git");
        cmd.args(["commit", "-m", msg])
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", author)
            .env("GIT_AUTHOR_EMAIL", email)
            .env("GIT_COMMITTER_NAME", author)
            .env("GIT_COMMITTER_EMAIL", email);
        if let Some(dt) = date_iso {
            cmd.env("GIT_AUTHOR_DATE", dt).env("GIT_COMMITTER_DATE", dt);
        }
        assert!(cmd.status().unwrap().success());
    }

    #[test]
    fn counts_rust_nested_block_comments_lifetimes_and_strings() {
        let src = concat!(
            "// top comment\n",
            "\n",
            "/* outer\n",
            "   /* nested inner */\n",
            "   still inside outer\n",
            "*/\n",
            "#[derive(Debug)]\n",
            "fn parse<'a>(s: &'a str) -> &'a str {\n",
            "    let url = \"https://example.com /* not comment */\"; // trailing\n",
            "    let raw = r#\"// raw string\"#;\n",
            "    let slash = '/'; /* inline block */\n",
            "    s\n",
            "}\n",
        );
        let counts = count_str(src, detect_language("src/lib.rs").unwrap().syntax);
        assert_eq!(counts.blanks, 1);
        assert_eq!(counts.comments, 5);
        assert_eq!(counts.sloc, 7);
        assert_eq!(counts.total(), 13);
    }

    #[test]
    fn distinguishes_nested_vs_non_nested_block_comments() {
        let src = "/* outer /* inner */ let x = 1;\n";
        let rust_counts = count_str(src, detect_language("a.rs").unwrap().syntax);
        assert_eq!(rust_counts.comments, 1);
        assert_eq!(rust_counts.sloc, 0);

        let swift_counts = count_str(src, detect_language("a.swift").unwrap().syntax);
        assert_eq!(swift_counts.comments, 1);
        assert_eq!(swift_counts.sloc, 0);

        let kt_counts = count_str(src, detect_language("a.kt").unwrap().syntax);
        assert_eq!(kt_counts.comments, 1);
        assert_eq!(kt_counts.sloc, 0);

        let ts_counts = count_str(src, detect_language("a.ts").unwrap().syntax);
        assert_eq!(ts_counts.sloc, 1);
        assert_eq!(ts_counts.comments, 0);
    }

    #[test]
    fn counts_sql_hash_and_html_comments_with_bom() {
        let sql = "\u{FEFF}-- sql comment\nSELECT '-- not comment', 'a' FROM t;\n/* multi\nline */\n\n";
        let sql_counts = count_str(sql, detect_language("query.sql").unwrap().syntax);
        assert_eq!(sql_counts.comments, 3);
        assert_eq!(sql_counts.sloc, 1);
        assert_eq!(sql_counts.blanks, 1);

        let html = "<!-- header\n  comment -->\n<div><!-- inline -->ok</div>\n";
        let html_counts = count_str(html, detect_language("index.html").unwrap().syntax);
        assert_eq!(html_counts.comments, 2);
        assert_eq!(html_counts.sloc, 1);

        let md = "# Heading\n\n<!-- hidden note -->\nBody\n";
        let md_counts = count_str(md, detect_language("README.md").unwrap().syntax);
        assert_eq!(md_counts.sloc, 2);
        assert_eq!(md_counts.comments, 1);
        assert_eq!(md_counts.blanks, 1);

        let css = "#app { color: #fff; }\n/* comment */\n";
        let css_counts = count_str(css, detect_language("app.css").unwrap().syntax);
        assert_eq!(css_counts.sloc, 1);
        assert_eq!(css_counts.comments, 1);
    }

    #[test]
    fn excludes_lockfiles_generated_and_binary_extensions() {
        for path in [
            "package-lock.json",
            "web/pnpm-lock.yaml",
            "Cargo.lock",
            "ios/Podfile.lock",
            "Package.resolved",
            "go.sum",
            "dist/app.min.js",
            "dist/app.min.css",
            "dist/app.js.map",
            "App.xcodeproj/project.pbxproj",
            "App.xcworkspace/contents.xcworkspacedata",
            "assets/logo.svg",
            "src/api.generated.ts",
            "lib/model.g.dart",
            "proto/svc.pb.go",
            "assets/icon.png",
            "assets/font.woff2",
        ] {
            assert!(is_excluded_by_name(path), "expected excluded: {path}");
        }
        assert!(!is_excluded_by_name("src/App.tsx"));
        assert!(!is_excluded_by_name(".env.example"));
        assert!(!is_excluded_by_name("Localizable.strings"));
    }

    #[test]
    fn parses_numstat_totals_skipping_lockfiles_and_binary_rows() {
        let raw = concat!(
            "12\t3\tsrc/main.rs\n",
            "5000\t1200\tpackage-lock.json\n",
            "42\t8\tsrc/{old => new}/Cargo.lock\n",
            "-\t-\tassets/banner.png\n",
            "10\t4\tsrc/lib.ts\n",
        );
        assert_eq!(parse_numstat_totals(raw), (22, 7));
    }

    #[test]
    fn deduplicates_commits_and_filters_emails_in_heatmap_parser() {
        let raw = concat!(
            "---COMMIT\x1f1111111111111111111111111111111111111111\x1f2026-12-28T09:15:00+08:00\x1fAlice@Example.com\n\n",
            "10\t2\tsrc/a.rs\n",
            "-\t-\tassets/logo.png\n",
            "---COMMIT\x1f1111111111111111111111111111111111111111\x1f2026-12-28T09:15:00+08:00\x1fAlice@Example.com\n\n",
            "10\t2\tsrc/a.rs\n",
            "---COMMIT\x1f2222222222222222222222222222222222222222\x1f2026-12-28T23:45:00+08:00\x1fbob@example.com\n\n",
            "5\t1\tsrc/b.rs\n",
        );

        let all = parse_heatmap_log(raw, None);
        assert_eq!(all.total_commits, 2);
        assert_eq!(all.hourly_counts.len(), 24);
        assert_eq!(all.hourly_counts[9], 1);
        assert_eq!(all.hourly_counts[23], 1);
        let day = all.days.get("2026-12-28").unwrap();
        assert_eq!(day.commits, 2);
        assert_eq!(day.additions, 15);
        assert_eq!(day.deletions, 3);

        let filtered = parse_heatmap_log(raw, Some(&["alice@example.com".to_string()]));
        assert_eq!(filtered.total_commits, 1);
        assert_eq!(filtered.hourly_counts[9], 1);
        assert_eq!(filtered.hourly_counts[23], 0);
        assert_eq!(filtered.days.get("2026-12-28").unwrap().additions, 10);
    }

    #[test]
    fn computes_streaks_across_today_yesterday_leap_and_year_boundaries() {
        assert_eq!(compute_streaks(&[], "2026-12-28"), (0, 0));

        // 昨天有提交但今天尚未提交，仍保持连续
        let yesterday_active = vec![
            "2026-12-25".to_string(),
            "2026-12-26".to_string(),
            "2026-12-27".to_string(),
        ];
        assert_eq!(compute_streaks(&yesterday_active, "2026-12-28"), (3, 3));

        // 中断 2 天以上则当前连续归零，历史最长保留
        assert_eq!(compute_streaks(&yesterday_active, "2026-12-29"), (0, 3));

        // 跨闰年 2024-02-28 -> 2024-02-29 -> 2024-03-01
        let leap = vec![
            "2024-02-28".to_string(),
            "2024-02-29".to_string(),
            "2024-03-01".to_string(),
        ];
        assert_eq!(compute_streaks(&leap, "2024-03-01"), (3, 3));

        // 跨年 2026-12-30 -> 2026-12-31 -> 2027-01-01
        let new_year = vec![
            "2026-12-20".to_string(),
            "2026-12-21".to_string(),
            "2026-12-22".to_string(),
            "2026-12-23".to_string(),
            "2026-12-30".to_string(),
            "2026-12-31".to_string(),
            "2027-01-01".to_string(),
        ];
        assert_eq!(compute_streaks(&new_year, "2027-01-01"), (3, 4));
    }

    #[test]
    fn parses_iso8601_date_hour_safely_with_non_ascii_inputs() {
        assert_eq!(
            parse_iso8601_date_hour("2026-12-28T08:53:37+08:00"),
            Some(("2026-12-28".to_string(), 8))
        );
        assert_eq!(
            parse_iso8601_date_hour("2026-12-28t23:59:59Z"),
            Some(("2026-12-28".to_string(), 23))
        );
        // 多字节 UTF-8 跨边界输入不能 panic
        assert_eq!(parse_iso8601_date_hour("中文测试字符串超十三字节"), None);
        assert_eq!(parse_iso8601_date_hour("2026-12-28中文08:00"), None);
        assert_eq!(parse_iso8601_date_hour("2026-12-28T24:00:00Z"), None);
        assert_eq!(parse_iso8601_date_hour("2026-12-28"), None);
    }

    #[test]
    fn serializes_camel_case_json_contract() {
        let stats = RepoCodeStats {
            head_short_hash: Some("abc1234".to_string()),
            scanned_at: 1700000000,
            from_cache: false,
            elapsed_ms: 12,
            excluded_count: 2,
            languages: vec![LanguageStat {
                key: "json".to_string(),
                name: "JSON".to_string(),
                category: LanguageCategory::ConfigDocs,
                files: 1,
                sloc: 10,
                comments: 0,
                blanks: 0,
                total_lines: 10,
            }],
            largest_files: vec![],
            recent_30d_added: 50,
            recent_30d_deleted: 12,
        };
        let v = serde_json::to_value(&stats).unwrap();
        assert_eq!(v["languages"][0]["category"], "configDocs");
        assert_eq!(v["recent30dAdded"], 50);
        assert_eq!(v["recent30dDeleted"], 12);
        assert_eq!(v["fromCache"], false);
    }

    #[tokio::test]
    async fn handles_unborn_empty_repo_safely() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        let code = git
            .repo_code_stats(dir.path(), Some(true), None)
            .await
            .unwrap();
        assert_eq!(code.head_short_hash, None);
        assert_eq!(code.recent_30d_added, 0);
        assert_eq!(code.recent_30d_deleted, 0);
        assert!(code.languages.is_empty());

        let heatmap = git
            .repo_activity_heatmap(dir.path(), None, None, None, None)
            .await
            .unwrap();
        assert_eq!(heatmap.head_short_hash, None);
        assert_eq!(heatmap.total_commits, 0);
        assert_eq!(heatmap.current_streak_days, 0);
        assert_eq!(heatmap.longest_streak_days, 0);
        assert_eq!(heatmap.active_days, 0);
        assert!(heatmap.days.is_empty());
        assert_eq!(heatmap.hourly_counts.len(), 24);
        assert!(heatmap.hourly_counts.iter().all(|&c| c == 0));
        assert!(heatmap
            .detected_emails
            .iter()
            .any(|e| e == "test@monogit.local"));
    }

    #[tokio::test]
    async fn integration_code_stats_and_heatmap_respect_exclusions_and_filters() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(
            dir.path().join("src/main.rs"),
            "// comment\nfn main() {\n    println!(\"// keep\");\n}\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("Cargo.lock"), "[[package]]\nname = \"x\"\n").unwrap();
        std::fs::write(dir.path().join("src/fake_bin.rs"), b"fn a()\0\x01\x02").unwrap();
        std::fs::write(dir.path().join("logo.svg"), "<svg></svg>\n").unwrap();
        std::fs::write(dir.path().join("oversized.txt"), vec![b'a'; 5 * 1024 * 1024 + 1]).unwrap();
        commit_as(dir.path(), "feat: initial", "Alice", "test@monogit.local", None);

        // 添加未跟踪源码文件，验证 include_untracked 开关
        std::fs::write(dir.path().join("README.md"), "# MonoGit\n").unwrap();

        let with_untracked = git
            .repo_code_stats(dir.path(), Some(true), Some(true))
            .await
            .unwrap();
        assert!(with_untracked.head_short_hash.is_some());
        // Cargo.lock + fake_bin.rs + logo.svg + oversized.txt = 4 excluded
        assert_eq!(with_untracked.excluded_count, 4);
        // main.rs (4) + logo.svg (1) + oversized.txt (1) = 6; Cargo.lock (2) 与 fake_bin.rs (-) 被排除
        assert_eq!(with_untracked.recent_30d_added, 6);
        assert_eq!(with_untracked.recent_30d_deleted, 0);
        assert!(!with_untracked
            .largest_files
            .iter()
            .any(|f| f.path == "oversized.txt" || f.path == "logo.svg" || f.path == "Cargo.lock"));
        let rs_stat = with_untracked
            .languages
            .iter()
            .find(|l| l.key == "rust")
            .unwrap();
        assert_eq!(rs_stat.files, 1);
        assert_eq!(rs_stat.sloc, 3);
        assert_eq!(rs_stat.comments, 1);
        assert!(with_untracked
            .languages
            .iter()
            .any(|l| l.key == "markdown" && l.category == LanguageCategory::ConfigDocs));

        let tracked_only = git
            .repo_code_stats(dir.path(), Some(false), None)
            .await
            .unwrap();
        assert!(!tracked_only
            .languages
            .iter()
            .any(|l| l.key == "markdown"));

        // 再加一个不同作者的历史提交验证 heatmap 过滤
        std::fs::write(dir.path().join("src/extra.ts"), "export const x = 1;\n").unwrap();
        commit_as(dir.path(), "feat: add ts", "Bob", "bob@example.com", None);

        let full_heatmap = git
            .repo_activity_heatmap(dir.path(), Some(30), Some(true), None, None)
            .await
            .unwrap();
        assert_eq!(full_heatmap.total_commits, 2);
        assert_eq!(full_heatmap.active_days, 1);
        assert_eq!(full_heatmap.current_streak_days, 1);

        let filtered_heatmap = git
            .repo_activity_heatmap(
                dir.path(),
                Some(30),
                Some(true),
                Some(vec!["BOB@EXAMPLE.COM".to_string()]),
                None,
            )
            .await
            .unwrap();
        assert_eq!(filtered_heatmap.total_commits, 1);
    }
}
