use serde::Serialize;

pub const MAX_PATCH_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_IMPORT_PATCH_BYTES: usize = 10 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RawDiffScope {
    WorkingFile,
    StagedFile,
    WorkingAll,
    StagedAll,
    AllChanges,
    Commit,
}

impl RawDiffScope {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "working-file" => Some(Self::WorkingFile),
            "staged-file" => Some(Self::StagedFile),
            "working-all" => Some(Self::WorkingAll),
            "staged-all" => Some(Self::StagedAll),
            "all-changes" => Some(Self::AllChanges),
            "commit" => Some(Self::Commit),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchExportResult {
    pub output_path: String,
    pub byte_size: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchPreviewFile {
    pub path: String,
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchPreviewResult {
    pub patch_path: String,
    pub byte_size: usize,
    pub is_mailbox_patch: bool,
    pub can_apply_cleanly: bool,
    pub check_error: Option<String>,
    pub files: Vec<PatchPreviewFile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchApplyResult {
    pub applied: bool,
    pub has_conflicts: bool,
    pub summary: String,
}

/// 将未跟踪文本文件构造为可直接 `git apply` 的标准补丁。
pub fn build_untracked_raw_patch(bytes: &[u8], file_path: &str) -> Option<String> {
    String::from_utf8(build_untracked_patch_bytes(bytes, file_path, "100644")?).ok()
}

pub(super) fn build_untracked_patch_bytes(
    bytes: &[u8],
    file_path: &str,
    mode: &str,
) -> Option<Vec<u8>> {
    if bytes.len() > MAX_PATCH_BYTES {
        return None;
    }
    let probe_len = bytes.len().min(8192);
    if bytes[..probe_len].contains(&0) {
        return None;
    }

    let lines = bytes.split_inclusive(|&byte| byte == b'\n');
    let line_count = lines.clone().count();

    let old = patch_path('a', file_path);
    let new = patch_path('b', file_path);
    let mut out =
        format!("diff --git {old} {new}\nnew file mode {mode}\n--- /dev/null\n+++ {new}\n")
            .into_bytes();
    if line_count == 0 {
        return Some(out);
    }

    out.extend_from_slice(format!("@@ -0,0 +1,{line_count} @@\n").as_bytes());
    let suffix: &[u8] = if bytes.ends_with(b"\n") {
        b""
    } else {
        b"\n\\ No newline at end of file\n"
    };
    let body_size = bytes.len() + line_count + suffix.len();
    if out.len() + body_size > MAX_PATCH_BYTES {
        return None;
    }
    out.reserve_exact(body_size);
    for line in lines {
        out.push(b'+');
        out.extend_from_slice(line);
    }
    out.extend_from_slice(suffix);
    Some(out)
}

/// Git 补丁头使用 C 风格引号，文件名本身的制表符和换行不能作为字段分隔符。
fn patch_path(side: char, path: &str) -> String {
    if !path.contains(['\t', '\r', '\n', '"', '\\']) {
        return format!("{side}/{path}");
    }
    let escaped = path
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\t', "\\t")
        .replace('\r', "\\r")
        .replace('\n', "\\n");
    format!("\"{side}/{escaped}\"")
}

/// 判断补丁头部是否包含 `git format-patch` 邮件信封格式。
pub fn detect_mailbox_patch(head_bytes: &[u8]) -> bool {
    let head = String::from_utf8_lossy(&head_bytes[..head_bytes.len().min(4096)]);
    let mut has_from = false;
    let mut has_subject = false;
    for line in head.lines().take(20) {
        if line.starts_with("From ") {
            has_from = true;
        } else if line.starts_with("Subject:") {
            has_subject = true;
        }
    }
    has_from && has_subject
}

/// 解析 `git apply --numstat -z` 输出为文件统计清单。
pub fn parse_apply_numstat_z(bytes: &[u8]) -> Vec<PatchPreviewFile> {
    let parts: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    let mut files = Vec::new();
    let mut i = 0;

    while i < parts.len() {
        let raw = parts[i];
        i += 1;
        if raw.is_empty() {
            continue;
        }
        let line = String::from_utf8_lossy(raw);
        let mut cols = line.splitn(3, '\t');
        let (Some(add_s), Some(del_s), Some(path_s)) = (cols.next(), cols.next(), cols.next())
        else {
            continue;
        };
        let additions = add_s.trim().parse::<u32>().ok();
        let deletions = del_s.trim().parse::<u32>().ok();
        let path = if path_s.is_empty() {
            if i + 1 >= parts.len() {
                break;
            }
            let new_path = String::from_utf8_lossy(parts[i + 1]).into_owned();
            i += 2;
            new_path
        } else {
            path_s.to_string()
        };
        if !path.is_empty() {
            files.push(PatchPreviewFile {
                path,
                additions,
                deletions,
            });
        }
    }

    files
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_diff_scopes_and_mailbox_detection() {
        assert_eq!(RawDiffScope::parse("working-file"), Some(RawDiffScope::WorkingFile));
        assert_eq!(RawDiffScope::parse("staged-file"), Some(RawDiffScope::StagedFile));
        assert_eq!(RawDiffScope::parse("working-all"), Some(RawDiffScope::WorkingAll));
        assert_eq!(RawDiffScope::parse("staged-all"), Some(RawDiffScope::StagedAll));
        assert_eq!(RawDiffScope::parse("all-changes"), Some(RawDiffScope::AllChanges));
        assert_eq!(RawDiffScope::parse("commit"), Some(RawDiffScope::Commit));
        assert_eq!(RawDiffScope::parse("invalid"), None);

        let mailbox = b"From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001\nFrom: Dawn <dawn@monogit.dev>\nSubject: [PATCH] feat: demo\n\ndiff --git a/a.rs b/a.rs\n";
        assert!(detect_mailbox_patch(mailbox));
        assert!(!detect_mailbox_patch(b"diff --git a/a.rs b/a.rs\n"));
    }

    #[test]
    fn builds_untracked_raw_patch_and_parses_apply_numstat() {
        let patch = build_untracked_raw_patch(b"line1\nline2\n", "notes/demo.txt").unwrap();
        assert!(patch.contains("new file mode 100644"));
        assert!(patch.contains("@@ -0,0 +1,2 @@\n+line1\n+line2\n"));

        assert!(build_untracked_raw_patch(b"PNG\x00bin", "pic.png").is_none());
        assert!(build_untracked_raw_patch(b"\xff", "invalid.txt").is_none());
        // 行前缀也计入补丁体积，即使源文件未超限。
        assert!(build_untracked_raw_patch(&vec![b'\n'; MAX_PATCH_BYTES / 2], "lines").is_none());

        let numstat = b"10\t2\tsrc/a.rs\0-\t-\tassets/img.png\0";
        let files = parse_apply_numstat_z(numstat);
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].path, "src/a.rs");
        assert_eq!(files[0].additions, Some(10));
        assert_eq!(files[0].deletions, Some(2));
        assert_eq!(files[1].path, "assets/img.png");
        assert_eq!(files[1].additions, None);
    }
}
