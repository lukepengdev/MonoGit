use serde::Serialize;

use super::HunkAction;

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

#[cfg(test)]
mod tests {
    use super::*;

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
}
