use std::fs::File;
use std::io::{BufReader, Cursor, Read};
use std::path::Path;

use super::LanguageCategory;

const BINARY_PROBE_BYTES: usize = 8192;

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

#[derive(Debug, Clone, Copy)]
pub(super) struct CommentSyntax {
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
pub(super) struct LanguageSpec {
    pub(super) key: &'static str,
    pub(super) name: &'static str,
    pub(super) category: LanguageCategory,
    pub(super) syntax: CommentSyntax,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct LineCounts {
    pub(super) sloc: u64,
    pub(super) comments: u64,
    pub(super) blanks: u64,
}

impl LineCounts {
    pub(super) fn total(self) -> u64 {
        self.sloc + self.comments + self.blanks
    }
}

pub(super) enum FileScanOutcome {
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

pub(super) fn is_lockfile_name(file_name: &str) -> bool {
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

pub(super) fn is_excluded_by_name(rel_path: &str) -> bool {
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

pub(super) fn detect_language(rel_path: &str) -> Option<LanguageSpec> {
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

pub(super) fn probe_contains_nul(path: &Path) -> std::io::Result<bool> {
    let mut file = File::open(path)?;
    let mut probe = [0u8; BINARY_PROBE_BYTES];
    let n = read_probe(&mut file, &mut probe)?;
    Ok(probe[..n].contains(&0))
}

pub(super) fn scan_file_lines(
    path: &Path,
    syntax: CommentSyntax,
) -> std::io::Result<FileScanOutcome> {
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

pub(super) fn count_reader_lines<R: std::io::BufRead>(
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
