use std::path::Path;

use serde::Serialize;

use super::{GitService, HunkAction, GIT_IO_TIMEOUT};
use crate::i18n::{pick, AppLocale};

pub const MAX_DIFF_BYTES: usize = 1_048_576;
pub const MAX_DIFF_LINES: usize = 15_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DiffLineKind {
    Context,
    Add,
    Delete,
    NoNewline,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub id: String,
    pub header: String,
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub raw_patch: String,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    pub orig_path: Option<String>,
    pub staged: bool,
    pub is_untracked: bool,
    pub is_binary: bool,
    pub too_large: bool,
    pub byte_size: usize,
    pub additions: u32,
    pub deletions: u32,
    pub file_header: String,
    pub hunks: Vec<DiffHunk>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eol_change: Option<String>,
}

pub(super) fn empty_diff(path: &str, staged: bool, is_untracked: bool, byte_size: usize) -> FileDiff {
    FileDiff {
        path: path.to_string(),
        orig_path: None,
        staged,
        is_untracked,
        is_binary: false,
        too_large: false,
        byte_size,
        additions: 0,
        deletions: 0,
        file_header: String::new(),
        hunks: Vec::new(),
        old_mode: None,
        new_mode: None,
        eol_change: None,
    }
}

fn parse_range_token(token: &str) -> Option<(u32, u32)> {
    if let Some((start_s, count_s)) = token.split_once(',') {
        let start = start_s.parse::<u32>().ok()?;
        let count = count_s.parse::<u32>().ok()?;
        Some((start, count))
    } else {
        let start = token.parse::<u32>().ok()?;
        Some((start, 1))
    }
}

fn parse_hunk_header(line: &str) -> Option<(u32, u32, u32, u32, usize)> {
    let no_lf = line.strip_suffix('\n').unwrap_or(line);
    let trimmed = no_lf.strip_suffix('\r').unwrap_or(no_lf);
    let at_count = trimmed.bytes().take_while(|&b| b == b'@').count();
    if at_count < 2 {
        return None;
    }
    let after_prefix = trimmed[at_count..].strip_prefix(' ')?;
    let close_marker = format!(" {}", "@".repeat(at_count));
    let end_marker = after_prefix.find(&close_marker)?;
    let range_part = &after_prefix[..end_marker];

    let mut old_range: Option<(u32, u32)> = None;
    let mut new_range: Option<(u32, u32)> = None;
    for token in range_part.split_whitespace() {
        if old_range.is_none() {
            if let Some(old_tok) = token.strip_prefix('-') {
                old_range = parse_range_token(old_tok);
                continue;
            }
        }
        if new_range.is_none() {
            if let Some(new_tok) = token.strip_prefix('+') {
                new_range = parse_range_token(new_tok);
            }
        }
    }

    let (old_start, old_lines) = old_range?;
    let (new_start, new_lines) = new_range?;
    Some((old_start, old_lines, new_start, new_lines, at_count - 1))
}

/// 普通 Diff 只有一个标记，合并 Diff 每个父提交各有一个标记。
fn split_diff_line(line: &str, prefix_width: usize) -> (DiffLineKind, &str) {
    if line.starts_with('\\') {
        return (DiffLineKind::NoNewline, line);
    }
    if prefix_width == 1 && !line.starts_with(['+', '-', ' ']) {
        return (DiffLineKind::Context, line);
    }
    let (markers, content) = line.split_at_checked(prefix_width).unwrap_or((line, ""));
    let kind = if markers.contains('+') {
        DiffLineKind::Add
    } else if markers.contains('-') {
        DiffLineKind::Delete
    } else {
        DiffLineKind::Context
    };
    (kind, content)
}

/// 解析 `git diff --no-ext-diff --no-color --unified=3` 输出，保留完整 file_header 并按需保留各 hunk 的 raw_patch。
pub fn parse_unified_diff(raw: &str, path: &str, staged: bool) -> FileDiff {
    parse_unified_diff_with_options(raw, path, staged, true)
}

/// 解析 unified diff；只读场景（提交/对比/储藏审阅）可关闭 `include_raw_patch` 以消除重复补丁文本占用。
pub fn parse_unified_diff_with_options(
    raw: &str,
    path: &str,
    staged: bool,
    include_raw_patch: bool,
) -> FileDiff {
    let byte_size = raw.len();
    if byte_size > MAX_DIFF_BYTES {
        let mut out = empty_diff(path, staged, false, byte_size);
        out.too_large = true;
        return out;
    }

    let mut file_header = String::new();
    let mut orig_path: Option<String> = None;
    let mut old_mode: Option<String> = None;
    let mut new_mode: Option<String> = None;
    let mut add_has_cr = false;
    let mut add_has_no_cr = false;
    let mut del_has_cr = false;
    let mut del_has_no_cr = false;
    let mut hunks: Vec<DiffHunk> = Vec::new();
    let mut additions: u32 = 0;
    let mut deletions: u32 = 0;
    let mut total_lines: usize = 0;

    let mut current_hunk: Option<(DiffHunk, u32, u32, usize)> = None;

    for raw_line in raw.split_inclusive('\n') {
        let no_lf = raw_line.strip_suffix('\n').unwrap_or(raw_line);
        let clean_line = no_lf.strip_suffix('\r').unwrap_or(no_lf);

        if current_hunk.is_none()
            && (clean_line.starts_with("Binary files ") || clean_line == "GIT binary patch")
        {
            let mut out = empty_diff(path, staged, false, byte_size);
            out.orig_path = orig_path;
            out.is_binary = true;
            return out;
        }

        if let Some((old_start, old_lines, new_start, new_lines, prefix_width)) =
            parse_hunk_header(clean_line)
        {
            if let Some((prev, _, _, _)) = current_hunk.take() {
                hunks.push(prev);
            }
            let hunk_idx = hunks.len();
            let hunk = DiffHunk {
                id: format!("hunk-{hunk_idx}-{old_start}-{new_start}"),
                header: clean_line.to_string(),
                old_start,
                old_lines,
                new_start,
                new_lines,
                raw_patch: if include_raw_patch {
                    raw_line.to_string()
                } else {
                    String::new()
                },
                lines: Vec::new(),
            };
            current_hunk = Some((hunk, old_start, new_start, prefix_width));
            continue;
        }

        if let Some((ref mut hunk, ref mut old_cur, ref mut new_cur, prefix_width)) = current_hunk
        {
            total_lines += 1;
            if total_lines > MAX_DIFF_LINES {
                let mut out = empty_diff(path, staged, false, byte_size);
                out.orig_path = orig_path;
                out.too_large = true;
                return out;
            }

            if include_raw_patch {
                hunk.raw_patch.push_str(raw_line);
            }

            let (kind, content) = split_diff_line(clean_line, prefix_width);
            let mut line = DiffLine {
                kind,
                old_line: None,
                new_line: None,
                content: content.to_string(),
            };
            if matches!(kind, DiffLineKind::Delete | DiffLineKind::Context) {
                line.old_line = Some(*old_cur);
                *old_cur += 1;
            }
            if matches!(kind, DiffLineKind::Add | DiffLineKind::Context) {
                line.new_line = Some(*new_cur);
                *new_cur += 1;
            }
            hunk.lines.push(line);

            let count_eol = prefix_width == 1 && raw_line.ends_with('\n');
            match kind {
                DiffLineKind::Add => {
                    additions += 1;
                    if count_eol {
                        add_has_cr |= no_lf.ends_with('\r');
                        add_has_no_cr |= !no_lf.ends_with('\r');
                    }
                }
                DiffLineKind::Delete => {
                    deletions += 1;
                    if count_eol {
                        del_has_cr |= no_lf.ends_with('\r');
                        del_has_no_cr |= !no_lf.ends_with('\r');
                    }
                }
                DiffLineKind::Context | DiffLineKind::NoNewline => {}
            }
        } else {
            if let Some(renamed_from) = clean_line.strip_prefix("rename from ") {
                orig_path = Some(super::log::decode_git_path(renamed_from));
            } else if let Some(mode) = clean_line.strip_prefix("old mode ") {
                old_mode = Some(mode.trim().to_string());
            } else if let Some(mode) = clean_line.strip_prefix("new mode ") {
                new_mode = Some(mode.trim().to_string());
            }
            file_header.push_str(raw_line);
        }
    }

    if let Some((last, _, _, _)) = current_hunk.take() {
        hunks.push(last);
    }

    let (resolved_old_mode, resolved_new_mode) = match (old_mode, new_mode) {
        (Some(old_m), Some(new_m))
            if !old_m.is_empty() && !new_m.is_empty() && old_m != new_m =>
        {
            (Some(old_m), Some(new_m))
        }
        _ => (None, None),
    };
    let eol_change = if del_has_no_cr && !del_has_cr && add_has_cr && !add_has_no_cr {
        Some("lf-to-crlf".to_string())
    } else if del_has_cr && !del_has_no_cr && add_has_no_cr && !add_has_cr {
        Some("crlf-to-lf".to_string())
    } else {
        None
    };

    FileDiff {
        path: path.to_string(),
        orig_path,
        staged,
        is_untracked: false,
        is_binary: false,
        too_large: false,
        byte_size,
        additions,
        deletions,
        file_header,
        hunks,
        old_mode: resolved_old_mode,
        new_mode: resolved_new_mode,
        eol_change,
    }
}

/// 将未跟踪文本文件构造为全量新增 Diff；若包含空字节或超限则安全拦截。
pub fn build_untracked_file_diff(bytes: &[u8], path: &str) -> FileDiff {
    let byte_size = bytes.len();
    if byte_size > MAX_DIFF_BYTES {
        let mut out = empty_diff(path, false, true, byte_size);
        out.too_large = true;
        return out;
    }

    let probe_len = byte_size.min(8192);
    if bytes[..probe_len].contains(&0) {
        let mut out = empty_diff(path, false, true, byte_size);
        out.is_binary = true;
        return out;
    }

    let text = String::from_utf8_lossy(bytes);
    let line_count = text.lines().take(MAX_DIFF_LINES + 1).count();
    if line_count == 0 {
        return empty_diff(path, false, true, byte_size);
    }

    if line_count > MAX_DIFF_LINES {
        let mut out = empty_diff(path, false, true, byte_size);
        out.too_large = true;
        return out;
    }

    let mut lines = Vec::with_capacity(line_count);
    let line_count = line_count as u32;

    for (idx, line) in text.lines().enumerate() {
        let clean = line.strip_suffix('\r').unwrap_or(line);
        lines.push(DiffLine {
            kind: DiffLineKind::Add,
            old_line: None,
            new_line: Some((idx + 1) as u32),
            content: clean.to_string(),
        });
    }

    let hunk = DiffHunk {
        id: "hunk-0-0-1".to_string(),
        header: format!("@@ -0,0 +1,{line_count} @@"),
        old_start: 0,
        old_lines: 0,
        new_start: 1,
        new_lines: line_count,
        raw_patch: String::new(),
        lines,
    };

    FileDiff {
        additions: line_count,
        hunks: vec![hunk],
        ..empty_diff(path, false, true, byte_size)
    }
}

/// 单独应用一个 Hunk 时，目标行号不能包含前面未应用的 Hunk 的增删量。
/// Git 从目标行号附近匹配上下文，重复代码可能让它命中另一处。
pub(super) fn align_hunk_for_apply(raw: &str, action: HunkAction) -> Option<String> {
    let (ranges, tail) = raw.strip_prefix("@@ -")?.split_once(" @@")?;
    let (old, new) = ranges.split_once(" +")?;
    let (old_start, old_count) = parse_range_token(old)?;
    let (new_start, new_count) = parse_range_token(new)?;

    // 空区间的起点指向前一行，非空区间指向第一行。
    let old_offset = old_start.checked_sub(u32::from(old_count > 0))?;
    let new_offset = new_start.checked_sub(u32::from(new_count > 0))?;
    if old_offset == new_offset {
        return None;
    }
    let offset = match action {
        HunkAction::Stage => old_offset,
        HunkAction::Unstage | HunkAction::Discard => new_offset,
    };
    let old_start = offset.checked_add(u32::from(old_count > 0))?;
    let new_start = offset.checked_add(u32::from(new_count > 0))?;
    Some(format!(
        "@@ -{old_start},{old_count} +{new_start},{new_count} @@{tail}"
    ))
}

/// 拼装可直接传入 `git apply` 的单 Hunk 补丁文本。
pub fn build_hunk_patch(file_header: &str, hunk_raw_patch: &str) -> String {
    let mut patch = String::with_capacity(file_header.len() + hunk_raw_patch.len() + 2);
    // 按行或块只应用文本，保留独立的 chmod 变更。新增、删除文件仍需原有模式。
    for line in file_header.trim_end_matches('\n').split('\n') {
        if line.starts_with("old mode ") || line.starts_with("new mode ") {
            continue;
        }
        patch.push_str(line);
        patch.push('\n');
    }
    patch.push_str(hunk_raw_patch.trim_end_matches('\n'));
    patch.push('\n');
    patch
}

impl GitService {
    pub async fn diff_file(
        &self,
        repo_path: &Path,
        file_path: &str,
        staged: bool,
        is_untracked: bool,
    ) -> Result<FileDiff, String> {
        self.diff_file_with_options(repo_path, file_path, staged, is_untracked, false)
            .await
    }

    pub async fn diff_file_with_options(
        &self,
        repo_path: &Path,
        file_path: &str,
        staged: bool,
        is_untracked: bool,
        ignore_whitespace: bool,
    ) -> Result<FileDiff, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        if !staged && is_untracked {
            let target = self.resolve_safe_repo_subpath(repo_path, file_path)?;
            let meta = std::fs::metadata(&target).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取未跟踪文件信息失败: {err}"),
                AppLocale::En => format!("Failed to inspect untracked file: {err}"),
            })?;
            let byte_size = meta.len() as usize;
            if byte_size > MAX_DIFF_BYTES {
                return Ok(FileDiff {
                    too_large: true,
                    ..empty_diff(file_path, false, true, byte_size)
                });
            }
            let bytes = std::fs::read(&target).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取文件内容失败: {err}"),
                AppLocale::En => format!("Failed to read file contents: {err}"),
            })?;
            return Ok(build_untracked_file_diff(&bytes, file_path));
        }

        let mut args = vec![
            "--literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "--no-color",
            "--unified=3",
        ];
        if ignore_whitespace {
            args.push("-w");
        }
        if staged {
            args.push("--cached");
        }
        args.push("--");
        args.push(file_path);

        self.run_bounded_diff(repo_path, false, &args, file_path, staged, true)
            .await
    }

    pub async fn apply_hunk(
        &self,
        repo_path: &Path,
        file_header: &str,
        hunk_raw_patch: &str,
        action: HunkAction,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        if file_header.trim().is_empty() || hunk_raw_patch.trim().is_empty() {
            return Err(pick(
                locale,
                "变更块补丁数据不完整，请刷新后重试",
                "Incomplete hunk patch data; please refresh and retry",
            )
            .to_string());
        }

        let aligned = align_hunk_for_apply(hunk_raw_patch, action);
        let patch = build_hunk_patch(file_header, aligned.as_deref().unwrap_or(hunk_raw_patch));
        let args: &[&str] = match action {
            HunkAction::Stage => &["apply", "--cached", "--recount", "--whitespace=nowarn", "-"],
            HunkAction::Unstage => &[
                "apply",
                "--cached",
                "--reverse",
                "--recount",
                "--whitespace=nowarn",
                "-",
            ],
            HunkAction::Discard => &["apply", "--reverse", "--recount", "--whitespace=nowarn", "-"],
        };

        self.run_git_raw(Some(repo_path), args, Some(patch.as_bytes()), GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::git::blob::BlobSource;
    use crate::git::tests::init_temp_repo;
    use crate::i18n::LocaleState;

    #[test]
    fn decodes_git_quoted_rename_source() {
        let diff = parse_unified_diff(
            "diff --git \"a/tab\\tfile\" b/new\nrename from \"tab\\tfile\"\nrename to new\n",
            "new",
            false,
        );
        assert_eq!(diff.orig_path.as_deref(), Some("tab\tfile"));
    }

    #[test]
    fn parses_multi_hunk_diff_and_omitted_counts_and_no_newline() {
        let raw = "\
diff --git a/src/lib.rs b/src/lib.rs
index 1111111..2222222 100644
--- a/src/lib.rs
+++ b/src/lib.rs
@@ -1 +1,2 @@ fn init()
-let a = 1;
+let a = 2;
+let b = 3;
@@ -10,2 +11,2 @@ fn tail()
 let x = 10;
-let y = 20;
+let y = 21;
\\ No newline at end of file
";
        let diff = parse_unified_diff(raw, "src/lib.rs", false);
        assert!(!diff.is_binary);
        assert!(!diff.too_large);
        assert_eq!(diff.additions, 3);
        assert_eq!(diff.deletions, 2);
        assert_eq!(diff.hunks.len(), 2);

        let h0 = &diff.hunks[0];
        assert_eq!(h0.old_start, 1);
        assert_eq!(h0.old_lines, 1);
        assert_eq!(h0.new_start, 1);
        assert_eq!(h0.new_lines, 2);
        assert_eq!(h0.lines[0].old_line, Some(1));
        assert_eq!(h0.lines[1].new_line, Some(1));
        assert_eq!(h0.lines[2].new_line, Some(2));

        let h1 = &diff.hunks[1];
        assert_eq!(h1.lines.last().unwrap().kind, DiffLineKind::NoNewline);

        let patch = build_hunk_patch(&diff.file_header, &h1.raw_patch);
        assert!(patch.starts_with("diff --git a/src/lib.rs b/src/lib.rs\n"));
        assert!(patch.contains("@@ -10,2 +11,2 @@ fn tail()"));
        assert!(patch.ends_with("\\ No newline at end of file\n"));
    }

    #[test]
    fn aligns_only_shifted_hunks_and_preserves_empty_ranges_and_body() {
        let insertion = "@@ -9,0 +13 @@ fn foo()\n+line\r\n";
        assert_eq!(
            align_hunk_for_apply(insertion, HunkAction::Stage).as_deref(),
            Some("@@ -9,0 +10,1 @@ fn foo()\n+line\r\n")
        );
        let deletion = "@@ -13 +9,0 @@\n-line\n";
        assert_eq!(
            align_hunk_for_apply(deletion, HunkAction::Unstage).as_deref(),
            Some("@@ -10,1 +9,0 @@\n-line\n")
        );
        assert!(align_hunk_for_apply("@@ -0,0 +1 @@\n+line\n", HunkAction::Discard).is_none());
        assert!(align_hunk_for_apply("@@ -1 +0,0 @@\n-line\n", HunkAction::Stage).is_none());
    }

    #[test]
    fn detects_binary_and_size_guardrails() {
        let bin_raw = "diff --git a/img.png b/img.png\nBinary files a/img.png and b/img.png differ\n";
        let bin_diff = parse_unified_diff(bin_raw, "img.png", false);
        assert!(bin_diff.is_binary);

        let huge = "a".repeat(MAX_DIFF_BYTES + 10);
        let huge_diff = parse_unified_diff(&huge, "huge.txt", false);
        assert!(huge_diff.too_large);
    }

    #[test]
    fn builds_untracked_text_and_binary_diffs() {
        let text_diff = build_untracked_file_diff("第一行\r\n第二行\n".as_bytes(), "notes/中文.md");
        assert!(text_diff.is_untracked);
        assert!(!text_diff.is_binary);
        assert_eq!(text_diff.additions, 2);
        assert!(text_diff.hunks[0].raw_patch.is_empty());
        assert_eq!(text_diff.hunks[0].lines[0].content, "第一行");
        assert_eq!(text_diff.hunks[0].lines[1].content, "第二行");

        let bin_diff = build_untracked_file_diff(&[0x89, 0x50, 0x4e, 0x47, 0x00, 0x01], "pic.png");
        assert!(bin_diff.is_binary);
        assert!(bin_diff.is_untracked);
    }

    #[test]
    fn omits_raw_patch_for_readonly_diffs_while_preserving_header_and_lines() {
        let raw = "\
diff --git a/src/lib.rs b/src/lib.rs
index 1111111..2222222 100644
--- a/src/lib.rs
+++ b/src/lib.rs
@@ -1 +1,2 @@ fn init()
-let a = 1;
+let a = 2;
+let b = 3;
";
        let full = parse_unified_diff(raw, "src/lib.rs", false);
        let compact = parse_unified_diff_with_options(raw, "src/lib.rs", false, false);

        assert_eq!(compact.file_header, full.file_header);
        assert_eq!(compact.additions, full.additions);
        assert_eq!(compact.deletions, full.deletions);
        assert_eq!(compact.hunks.len(), full.hunks.len());
        assert!(compact.hunks[0].raw_patch.is_empty());
        assert_eq!(compact.hunks[0].lines, full.hunks[0].lines);
    }

    #[test]
    fn parses_combined_conflict_diff_headers_and_lines() {
        let raw = "\
diff --cc shared.txt
index 1111111,2222222..0000000
--- a/shared.txt
+++ b/shared.txt
@@@ -1,3 -1,3 +1,7 @@@
  header
++<<<<<<< HEAD
 +from-main
++=======
+ from-feature
++>>>>>>> feat/conflict
- dropped-both
  footer
";
        let diff = parse_unified_diff(raw, "shared.txt", false);
        assert!(!diff.is_binary);
        assert!(!diff.too_large);
        assert_eq!(diff.hunks.len(), 1);
        let h0 = &diff.hunks[0];
        assert_eq!(h0.old_start, 1);
        assert_eq!(h0.old_lines, 3);
        assert_eq!(h0.new_start, 1);
        assert_eq!(h0.new_lines, 7);
        assert_eq!(h0.lines[0].kind, DiffLineKind::Context);
        assert_eq!(h0.lines[0].content, "header");
        assert_eq!(h0.lines[1].kind, DiffLineKind::Add);
        assert_eq!(h0.lines[1].content, "<<<<<<< HEAD");
        assert_eq!(h0.lines[2].kind, DiffLineKind::Add);
        assert_eq!(h0.lines[2].content, "from-main");
        assert_eq!(h0.lines[4].kind, DiffLineKind::Add);
        assert_eq!(h0.lines[4].content, "from-feature");
        assert_eq!(h0.lines[6].kind, DiffLineKind::Delete);
        assert_eq!(h0.lines[6].content, "dropped-both");
        assert_eq!(h0.lines[7].kind, DiffLineKind::Context);
        assert_eq!(h0.lines[7].content, "footer");
    }

    #[test]
    fn parses_mode_changes_and_skips_regular_new_file_mode() {
        let mode_only = "diff --git a/script.sh b/script.sh\nold mode 100644\nnew mode 100755\n";
        let diff = parse_unified_diff(mode_only, "script.sh", false);
        assert!(diff.hunks.is_empty());
        assert_eq!(diff.file_header, mode_only);
        assert_eq!(diff.new_mode.as_deref(), Some("100755"));

        let chmod_raw = "\
diff --git a/script.sh b/script.sh
old mode 100644
new mode 100755
index 1111111..2222222
--- a/script.sh
+++ b/script.sh
@@ -1 +1 @@
-echo old
+echo hi
";
        let chmod_diff = parse_unified_diff(chmod_raw, "script.sh", false);
        assert_eq!(chmod_diff.old_mode.as_deref(), Some("100644"));
        assert_eq!(chmod_diff.new_mode.as_deref(), Some("100755"));
        assert_eq!(chmod_diff.eol_change, None);
        let patch = build_hunk_patch(&chmod_diff.file_header, &chmod_diff.hunks[0].raw_patch);
        assert_eq!(
            patch,
            chmod_raw.replace("old mode 100644\nnew mode 100755\n", "")
        );

        let new_file_raw = "\
diff --git a/fresh.sh b/fresh.sh
new file mode 100755
index 0000000..2222222
--- /dev/null
+++ b/fresh.sh
@@ -0,0 +1 @@
+echo hi
";
        let new_diff = parse_unified_diff(new_file_raw, "fresh.sh", true);
        assert_eq!(new_diff.old_mode, None);
        assert_eq!(new_diff.new_mode, None);
        assert_eq!(
            build_hunk_patch(&new_diff.file_header, &new_diff.hunks[0].raw_patch),
            new_file_raw
        );
    }

    #[test]
    fn detects_uniform_eol_changes() {
        let to_crlf = "diff --git a/a.txt b/a.txt\nindex 111..222 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-hello\n+hello\r\n";
        let diff_crlf = parse_unified_diff(to_crlf, "a.txt", false);
        assert_eq!(diff_crlf.eol_change.as_deref(), Some("lf-to-crlf"));

        let to_lf = "diff --git a/a.txt b/a.txt\nindex 111..222 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-hello\r\n+hello\n";
        let diff_lf = parse_unified_diff(to_lf, "a.txt", false);
        assert_eq!(diff_lf.eol_change.as_deref(), Some("crlf-to-lf"));

        let mixed = "diff --git a/a.txt b/a.txt\nindex 111..222 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n-a\r\n-b\n+a\n+b\n";
        let diff_mixed = parse_unified_diff(mixed, "a.txt", false);
        assert_eq!(diff_mixed.eol_change, None);
    }

    #[tokio::test]
    async fn non_utf8_changes_cannot_be_applied_as_lossy_text_hunks() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let path = "legacy.txt";
        std::fs::write(root.join(path), b"base\n").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        git.commit(root, "initial").await.unwrap();

        let bytes = b"base\n\xd6\xd0\xce\xc4\n";
        std::fs::write(root.join(path), bytes).unwrap();
        for staged in [false, true] {
            let diff = git.diff_file(root, path, staged, false).await.unwrap();
            assert!(!diff.is_binary && !diff.hunks.is_empty());
            assert!(diff.file_header.is_empty());
            let action = if staged { HunkAction::Unstage } else { HunkAction::Stage };
            assert!(git.apply_hunk(root, &diff.file_header, &diff.hunks[0].raw_patch, action).await.is_err());
            if !staged {
                git.stage_paths(root, &[path.into()]).await.unwrap();
                assert_eq!(git.read_blob(root, path, &BlobSource::Index).await.unwrap(), bytes);
            }
        }
        git.unstage_paths(root, &[path.into()]).await.unwrap();
        std::fs::write(root.join(path), "base\n\u{fffd}\n").unwrap();
        assert_eq!(git.diff_file(root, path, false, false).await.unwrap().hunks.len(), 1);
    }

    #[tokio::test]
    async fn multi_hunk_stage_unstage_discard_and_traversal_guard() {
        let dir = init_temp_repo();
        let file_rel = "code.txt";
        let file_abs = dir.path().join(file_rel);

        let initial_lines: Vec<String> = (1..=30).map(|n| format!("line-{n}")).collect();
        std::fs::write(&file_abs, format!("{}\n", initial_lines.join("\n"))).unwrap();

        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);
        git.stage_paths(dir.path(), &[file_rel.to_string()])
            .await
            .unwrap();
        git.commit(dir.path(), "chore: initial").await.unwrap();

        let mut modified = initial_lines;
        modified[1] = "line-2-edited".to_string();
        modified[27] = "line-28-edited".to_string();
        std::fs::write(&file_abs, format!("{}\n", modified.join("\n"))).unwrap();

        let unstaged_diff = git.diff_file(dir.path(), file_rel, false, false).await.unwrap();
        assert_eq!(unstaged_diff.hunks.len(), 2);

        git.apply_hunk(
            dir.path(),
            &unstaged_diff.file_header,
            &unstaged_diff.hunks[0].raw_patch,
            HunkAction::Stage,
        )
        .await
        .unwrap();

        let staged_diff = git.diff_file(dir.path(), file_rel, true, false).await.unwrap();
        assert_eq!(staged_diff.hunks.len(), 1);
        assert_eq!(staged_diff.additions, 1);

        let remaining_unstaged = git.diff_file(dir.path(), file_rel, false, false).await.unwrap();
        assert_eq!(remaining_unstaged.hunks.len(), 1);
        assert_eq!(remaining_unstaged.hunks[0].old_start, 25);

        git.apply_hunk(
            dir.path(),
            &staged_diff.file_header,
            &staged_diff.hunks[0].raw_patch,
            HunkAction::Unstage,
        )
        .await
        .unwrap();
        let both_unstaged = git.diff_file(dir.path(), file_rel, false, false).await.unwrap();
        assert_eq!(both_unstaged.hunks.len(), 2);

        git.apply_hunk(
            dir.path(),
            &both_unstaged.file_header,
            &both_unstaged.hunks[1].raw_patch,
            HunkAction::Discard,
        )
        .await
        .unwrap();
        let after_discard = std::fs::read_to_string(&file_abs).unwrap();
        assert!(after_discard.contains("line-2-edited"));
        assert!(!after_discard.contains("line-28-edited"));

        let untracked_file = dir.path().join("temp.txt");
        std::fs::write(&untracked_file, "tmp").unwrap();
        git.discard_paths(dir.path(), &[], &["temp.txt".to_string()])
            .await
            .unwrap();
        assert!(!untracked_file.exists());

        assert!(git
            .discard_paths(dir.path(), &[], &["../escape.txt".to_string()])
            .await
            .is_err());
        assert!(git
            .discard_paths(dir.path(), &[], &[".git/HEAD".to_string()])
            .await
            .is_err());
    }

    #[tokio::test]
    async fn single_hunk_ignores_earlier_edits_when_matching_repeated_context() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let repo = dir.path();
        let file = repo.join("repeat.txt");
        let paths = ["repeat.txt".to_string()];

        // 第一个 Hunk 增减的行数恰好等于一个重复块的长度。
        let base = format!(
            "{}{}end\n",
            "prefix\n".repeat(10),
            "A\nB\nC\nold\nD\nE\nF\n".repeat(3)
        );
        let edited = base.replacen("old", "new", 1);
        let shifted = format!("{}{edited}", "extra\n".repeat(7));
        std::fs::write(&file, &shifted).unwrap();
        git.stage_paths(repo, &paths).await.unwrap();
        git.commit(repo, "chore: seed shifted text").await.unwrap();

        for action in [HunkAction::Stage, HunkAction::Unstage, HunkAction::Discard] {
            let (index, worktree) = match action {
                HunkAction::Stage => (&base, &shifted),
                HunkAction::Unstage => (&base, &base),
                HunkAction::Discard => (&shifted, &base),
            };
            std::fs::write(&file, index).unwrap();
            git.stage_paths(repo, &paths).await.unwrap();
            std::fs::write(&file, worktree).unwrap();
            let diff = git
                .diff_file(repo, &paths[0], action == HunkAction::Unstage, false)
                .await
                .unwrap();
            let hunk = &diff.hunks[1];
            assert_eq!(hunk.old_start.abs_diff(hunk.new_start), 7);
            git.apply_hunk(repo, &diff.file_header, &hunk.raw_patch, action)
                .await
                .unwrap();

            let actual = if action == HunkAction::Discard {
                std::fs::read_to_string(&file).unwrap()
            } else {
                git.run_git(Some(repo), &["show", ":repeat.txt"], GIT_IO_TIMEOUT)
                    .await
                    .unwrap()
            };
            assert_eq!(actual, edited, "{action:?}");
        }
    }

    #[tokio::test]
    async fn partial_line_stage_unstage_and_discard_within_single_hunk() {
        let dir = init_temp_repo();
        let file_rel = "sync.ts";
        let file_abs = dir.path().join(file_rel);

        let initial = "\
export function build(items: Item[]) {
  const active = items.filter((i) => i.enabled)
  return active.map((item) => item.label)
}
";
        std::fs::write(&file_abs, initial).unwrap();

        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);
        git.stage_paths(dir.path(), &[file_rel.to_string()])
            .await
            .unwrap();
        git.commit(dir.path(), "chore: initial").await.unwrap();

        let edited = "\
export function build(items: Item[]) {
  const active = items.filter((item) => item.enabled && !item.skipped)
  console.log('[debug]', active.length)
  // TODO remove
  return active.map((item) => item.label)
    .filter(Boolean)
}
";
        std::fs::write(&file_abs, edited).unwrap();

        let diff = git.diff_file(dir.path(), file_rel, false, false).await.unwrap();
        assert_eq!(diff.hunks.len(), 1);

        // 1. Stage only the filter replacement (-old +new), leaving debug lines and .filter(Boolean) unstaged
        let stage_filter_patch = "\
@@ -1,4 +1,4 @@
 export function build(items: Item[]) {
-  const active = items.filter((i) => i.enabled)
+  const active = items.filter((item) => item.enabled && !item.skipped)
   return active.map((item) => item.label)
 }
";
        git.apply_hunk(
            dir.path(),
            &diff.file_header,
            stage_filter_patch,
            HunkAction::Stage,
        )
        .await
        .unwrap();

        let staged_content = git
            .run_git(Some(dir.path()), &["show", ":sync.ts"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(
            staged_content,
            "\
export function build(items: Item[]) {
  const active = items.filter((item) => item.enabled && !item.skipped)
  return active.map((item) => item.label)
}
"
        );

        // 2. Stage only `.filter(Boolean)` from remaining unstaged diff
        let diff_after_first = git.diff_file(dir.path(), file_rel, false, false).await.unwrap();
        let stage_tail_patch = "\
@@ -1,4 +1,5 @@
 export function build(items: Item[]) {
   const active = items.filter((item) => item.enabled && !item.skipped)
   return active.map((item) => item.label)
+    .filter(Boolean)
 }
";
        git.apply_hunk(
            dir.path(),
            &diff_after_first.file_header,
            stage_tail_patch,
            HunkAction::Stage,
        )
        .await
        .unwrap();

        let staged_after_second = git
            .run_git(Some(dir.path()), &["show", ":sync.ts"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert!(staged_after_second.contains(".filter(Boolean)"));
        assert!(!staged_after_second.contains("console.log"));

        // 3. Unstage only `.filter(Boolean)` while keeping the filter replacement staged
        let staged_diff = git.diff_file(dir.path(), file_rel, true, false).await.unwrap();
        let unstage_tail_patch = "\
@@ -1,4 +1,5 @@
 export function build(items: Item[]) {
   const active = items.filter((item) => item.enabled && !item.skipped)
   return active.map((item) => item.label)
+    .filter(Boolean)
 }
";
        git.apply_hunk(
            dir.path(),
            &staged_diff.file_header,
            unstage_tail_patch,
            HunkAction::Unstage,
        )
        .await
        .unwrap();

        let staged_after_unstage = git
            .run_git(Some(dir.path()), &["show", ":sync.ts"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert!(staged_after_unstage.contains("!item.skipped"));
        assert!(!staged_after_unstage.contains(".filter(Boolean)"));

        // 4. Discard only the two debug lines from working tree, keeping `.filter(Boolean)` untouched
        let unstaged_for_discard = git.diff_file(dir.path(), file_rel, false, false).await.unwrap();
        let discard_debug_patch = "\
@@ -1,5 +1,7 @@
 export function build(items: Item[]) {
   const active = items.filter((item) => item.enabled && !item.skipped)
+  console.log('[debug]', active.length)
+  // TODO remove
   return active.map((item) => item.label)
     .filter(Boolean)
 }
";
        git.apply_hunk(
            dir.path(),
            &unstaged_for_discard.file_header,
            discard_debug_patch,
            HunkAction::Discard,
        )
        .await
        .unwrap();

        let disk_after_discard = std::fs::read_to_string(&file_abs).unwrap();
        assert!(!disk_after_discard.contains("console.log"));
        assert!(!disk_after_discard.contains("TODO remove"));
        assert!(disk_after_discard.contains("!item.skipped"));
        assert!(disk_after_discard.contains(".filter(Boolean)"));
    }

    #[tokio::test]
    async fn partial_line_apply_handles_no_newline_eof_crlf_new_and_deleted_files() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);

        // Seed files: no-newline EOF, LF->no-newline EOF, CRLF, deleted file, single-line file
        std::fs::write(dir.path().join("no_eol.txt"), "first\nlast-old").unwrap();
        std::fs::write(dir.path().join("no_eol_add.txt"), "keep\n").unwrap();
        std::fs::write(dir.path().join("win.txt"), "line1\r\nold\r\n").unwrap();
        std::fs::write(dir.path().join("gone.txt"), "a\nb\nc\n").unwrap();
        std::fs::write(dir.path().join("single.txt"), "only\n").unwrap();

        git.stage_paths(
            dir.path(),
            &[
                "no_eol.txt".to_string(),
                "no_eol_add.txt".to_string(),
                "win.txt".to_string(),
                "gone.txt".to_string(),
                "single.txt".to_string(),
            ],
        )
        .await
        .unwrap();
        git.commit(dir.path(), "chore: seed edge cases").await.unwrap();

        // 1. No-newline old EOF + selected add in forward stage
        std::fs::write(dir.path().join("no_eol.txt"), "first\nlast-new\nextra\n").unwrap();
        let no_eol_diff = git.diff_file(dir.path(), "no_eol.txt", false, false).await.unwrap();
        let stage_extra_on_no_eol = "\
@@ -1,2 +1,3 @@
 first
-last-old
\\ No newline at end of file
+last-old
+extra
";
        git.apply_hunk(
            dir.path(),
            &no_eol_diff.file_header,
            stage_extra_on_no_eol,
            HunkAction::Stage,
        )
        .await
        .unwrap();
        let no_eol_index = git
            .run_git(Some(dir.path()), &["show", ":no_eol.txt"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(no_eol_index, "first\nlast-old\nextra\n");

        // 2. Added lines ending without trailing newline: partial discard first, partial stage second
        std::fs::write(dir.path().join("no_eol_add.txt"), "keep\nadded1\nadded2").unwrap();
        let no_eol_add_diff = git
            .diff_file(dir.path(), "no_eol_add.txt", false, false)
            .await
            .unwrap();
        let discard_added1 = "\
@@ -1,2 +1,3 @@
 keep
+added1
 added2
\\ No newline at end of file
";
        git.apply_hunk(
            dir.path(),
            &no_eol_add_diff.file_header,
            discard_added1,
            HunkAction::Discard,
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("no_eol_add.txt")).unwrap(),
            "keep\nadded2"
        );

        let no_eol_add_diff2 = git
            .diff_file(dir.path(), "no_eol_add.txt", false, false)
            .await
            .unwrap();
        let stage_added2 = "\
@@ -1,1 +1,2 @@
 keep
+added2
\\ No newline at end of file
";
        git.apply_hunk(
            dir.path(),
            &no_eol_add_diff2.file_header,
            stage_added2,
            HunkAction::Stage,
        )
        .await
        .unwrap();
        let no_eol_add_index = git
            .run_git(Some(dir.path()), &["show", ":no_eol_add.txt"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(no_eol_add_index, "keep\nadded2");

        // 3. Newly staged file: partial unstage keeps file with remaining lines, full unstage removes from index
        std::fs::write(dir.path().join("brand_new.txt"), "a\nb\nc\n").unwrap();
        git.stage_paths(dir.path(), &["brand_new.txt".to_string()])
            .await
            .unwrap();
        let normalized_new_header =
            "diff --git a/brand_new.txt b/brand_new.txt\n--- a/brand_new.txt\n+++ b/brand_new.txt\n";
        git.apply_hunk(
            dir.path(),
            normalized_new_header,
            "@@ -1,2 +1,3 @@\n a\n+b\n c\n",
            HunkAction::Unstage,
        )
        .await
        .unwrap();
        let new_index = git
            .run_git(Some(dir.path()), &["show", ":brand_new.txt"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(new_index, "a\nc\n");

        let remaining_new_staged = git
            .diff_file(dir.path(), "brand_new.txt", true, false)
            .await
            .unwrap();
        git.apply_hunk(
            dir.path(),
            &remaining_new_staged.file_header,
            "@@ -0,0 +1,2 @@\n+a\n+c\n",
            HunkAction::Unstage,
        )
        .await
        .unwrap();
        let status_after_full_unstage = git.status(dir.path()).await.unwrap();
        assert!(!status_after_full_unstage
            .staged
            .iter()
            .any(|f| f.path == "brand_new.txt"));

        // 4. Deleted working-tree file: partial stage removes only selected line from index;
        //    partial discard recreates working-tree file with only the selected restored line
        std::fs::remove_file(dir.path().join("gone.txt")).unwrap();
        let normalized_deleted_header =
            "diff --git a/gone.txt b/gone.txt\n--- a/gone.txt\n+++ b/gone.txt\n";
        git.apply_hunk(
            dir.path(),
            normalized_deleted_header,
            "@@ -1,3 +1,2 @@\n a\n-b\n c\n",
            HunkAction::Stage,
        )
        .await
        .unwrap();
        let gone_index = git
            .run_git(Some(dir.path()), &["show", ":gone.txt"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(gone_index, "a\nc\n");

        let gone_unstaged = git.diff_file(dir.path(), "gone.txt", false, false).await.unwrap();
        git.apply_hunk(
            dir.path(),
            &gone_unstaged.file_header,
            "@@ -1,1 +0,0 @@\n-c\n",
            HunkAction::Discard,
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("gone.txt")).unwrap(),
            "c\n"
        );

        // 5. CRLF file partial stage & discard
        std::fs::write(dir.path().join("win.txt"), "line1\r\nnew1\r\nnew2\r\n").unwrap();
        let win_diff = git.diff_file(dir.path(), "win.txt", false, false).await.unwrap();
        git.apply_hunk(
            dir.path(),
            &win_diff.file_header,
            "@@ -1,2 +1,2 @@\n line1\r\n-old\r\n+new1\r\n",
            HunkAction::Stage,
        )
        .await
        .unwrap();
        let win_index = git
            .run_git(Some(dir.path()), &["show", ":win.txt"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(win_index, "line1\r\nnew1\r\n");

        let win_unstaged = git.diff_file(dir.path(), "win.txt", false, false).await.unwrap();
        git.apply_hunk(
            dir.path(),
            &win_unstaged.file_header,
            "@@ -1,2 +1,3 @@\n line1\r\n new1\r\n+new2\r\n",
            HunkAction::Discard,
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("win.txt")).unwrap(),
            "line1\r\nnew1\r\n"
        );

        // 6. Single-line file (0 context) partial stage of pure deletion
        std::fs::write(dir.path().join("single.txt"), "next1\nnext2\n").unwrap();
        let single_diff = git.diff_file(dir.path(), "single.txt", false, false).await.unwrap();
        git.apply_hunk(
            dir.path(),
            &single_diff.file_header,
            "@@ -1,1 +0,0 @@\n-only\n",
            HunkAction::Stage,
        )
        .await
        .unwrap();
        let single_index = git
            .run_git(Some(dir.path()), &["show", ":single.txt"], GIT_IO_TIMEOUT)
            .await
            .unwrap();
        assert_eq!(single_index, "");
    }

    #[tokio::test]
    async fn ignore_whitespace_diff_and_read_file_lines_range_work_together() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        let lines_content = (1..=30)
            .map(|i| format!("let v_{i} = {i};"))
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        std::fs::write(dir.path().join("code.rs"), &lines_content).unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let c1 = git.commit(dir.path(), "init code").await.unwrap();

        let indented = lines_content.replace("let v_15 = 15;", "  let v_15 = 15;  ");
        std::fs::write(dir.path().join("code.rs"), &indented).unwrap();

        let full_diff = git
            .diff_file_with_options(dir.path(), "code.rs", false, false, false)
            .await
            .unwrap();
        assert_eq!(full_diff.hunks.len(), 1);

        let no_ws_diff = git
            .diff_file_with_options(dir.path(), "code.rs", false, false, true)
            .await
            .unwrap();
        assert!(no_ws_diff.hunks.is_empty());

        let range = git
            .read_file_lines_range(
                dir.path(),
                "code.rs",
                &BlobSource::Commit(c1.hash.clone()),
                5,
                10,
            )
            .await
            .unwrap();
        assert_eq!(range.total_lines, 30);
        assert_eq!(range.start_line, 5);
        assert_eq!(range.end_line, 10);
        assert_eq!(range.lines[0], "let v_5 = 5;");
        assert_eq!(range.lines[5], "let v_10 = 10;");

        let head_range = git
            .read_file_lines_range(
                dir.path(),
                "code.rs",
                &BlobSource::Ref("HEAD".to_string()),
                1,
                3,
            )
            .await
            .unwrap();
        assert_eq!(head_range.lines.len(), 3);
    }

    #[tokio::test]
    async fn large_diff_is_truncated_via_bounded_stdout_for_working_tree_and_commit() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let file_path = dir.path().join("large.txt");

        std::fs::write(&file_path, "seed\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let first_commit = git.commit(dir.path(), "init").await.unwrap();
        assert!(!first_commit.hash.is_empty());

        // 构造约 1.3 MB 变更文本，触发 MAX_DIFF_BYTES (1 MB) 流式截断保护。
        let large_body = "0123456789abcdef0123456789abcdef\n".repeat(42_000);
        std::fs::write(&file_path, &large_body).unwrap();

        let working_diff = git
            .diff_file(dir.path(), "large.txt", false, false)
            .await
            .unwrap();
        assert!(working_diff.too_large);
        assert!(working_diff.hunks.is_empty());
        assert!(working_diff.byte_size > MAX_DIFF_BYTES);

        git.stage_paths(dir.path(), &[]).await.unwrap();
        let large_commit = git.commit(dir.path(), "large change").await.unwrap();

        let commit_diff = git
            .commit_diff_file(dir.path(), &large_commit.hash, "large.txt")
            .await
            .unwrap();
        assert!(commit_diff.too_large);
        assert!(commit_diff.hunks.is_empty());
        assert!(commit_diff.byte_size > MAX_DIFF_BYTES);
    }
}
