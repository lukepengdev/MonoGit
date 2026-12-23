use serde::Serialize;

use super::branch::validate_git_ref;
use super::log::validate_commit_hash;
use super::stash::validate_stash_ref;

/// 单个文件预览读取上限（32 MB），超过后拒绝读取以守住低内存红线。
pub const MAX_BLOB_BYTES: u64 = 32 * 1024 * 1024;
/// Diff 上下文按需展开的源文件大小上限（1 MB）与单次最大行数上限（200 行）。
pub const MAX_CONTEXT_FILE_BYTES: usize = 1024 * 1024;
pub const MAX_CONTEXT_RANGE_LINES: u32 = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileLinesRangeResult {
    pub lines: Vec<String>,
    pub total_lines: u32,
    pub start_line: u32,
    pub end_line: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContextSliceError {
    TooLarge,
    Binary,
}

/// 文件内容来源：工作区磁盘、暂存区、HEAD、指定提交、第一父提交、任意 Git 引用或储藏对象。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlobSource {
    Worktree,
    Index,
    Head,
    Commit(String),
    Parent(String),
    Ref(String),
    Stash(String),
    StashParent(String),
    StashUntracked(String),
}

impl BlobSource {
    pub fn parse(kind: &str, hash: Option<&str>) -> Option<Self> {
        let valid_hash = || {
            hash.map(str::trim)
                .filter(|h| validate_commit_hash(h))
                .map(str::to_string)
        };
        let valid_ref = || {
            hash.map(str::trim)
                .filter(|r| validate_git_ref(r))
                .map(str::to_string)
        };
        let valid_stash_ref = || {
            hash.map(str::trim)
                .filter(|r| validate_stash_ref(r))
                .map(str::to_string)
        };
        match kind.trim() {
            "worktree" => Some(Self::Worktree),
            "index" => Some(Self::Index),
            "head" => Some(Self::Head),
            "commit" => valid_hash().map(Self::Commit),
            "parent" => valid_hash().map(Self::Parent),
            "ref" => valid_ref().map(Self::Ref),
            "stash" => valid_stash_ref().map(Self::Stash),
            "stash-parent" => valid_stash_ref().map(Self::StashParent),
            "stash-untracked" => valid_stash_ref().map(Self::StashUntracked),
            _ => None,
        }
    }

    /// `git cat-file` 对象规格；工作区来源直接读磁盘，返回 None。
    pub fn object_spec(&self, file_path: &str) -> Option<String> {
        match self {
            Self::Worktree => None,
            Self::Index => Some(format!(":0:{file_path}")),
            Self::Head => Some(format!("HEAD:{file_path}")),
            Self::Commit(hash) => Some(format!("{hash}:{file_path}")),
            Self::Parent(hash) => Some(format!("{hash}^:{file_path}")),
            Self::Ref(reference) => Some(format!("{reference}:{file_path}")),
            Self::Stash(reference) => Some(format!("{reference}:{file_path}")),
            Self::StashParent(reference) => Some(format!("{reference}^1:{file_path}")),
            Self::StashUntracked(reference) => Some(format!("{reference}^3:{file_path}")),
        }
    }
}

/// 按 1-indexed 闭区间安全截取文本文件行，严格执行 1 MB 体积、NUL 二进制与 200 行上限保护。
pub fn slice_text_lines_range(
    bytes: &[u8],
    start_line: u32,
    end_line: u32,
) -> Result<FileLinesRangeResult, ContextSliceError> {
    if bytes.len() > MAX_CONTEXT_FILE_BYTES {
        return Err(ContextSliceError::TooLarge);
    }
    if bytes.contains(&0) {
        return Err(ContextSliceError::Binary);
    }

    let text = String::from_utf8_lossy(bytes);
    let all_lines: Vec<&str> = text.lines().collect();
    let total_lines = all_lines.len() as u32;
    if total_lines == 0 {
        return Ok(FileLinesRangeResult {
            lines: Vec::new(),
            total_lines: 0,
            start_line: 1,
            end_line: 0,
        });
    }

    let req_start = start_line.max(1);
    if req_start > total_lines || end_line < req_start {
        let clamped = req_start.min(total_lines);
        return Ok(FileLinesRangeResult {
            lines: Vec::new(),
            total_lines,
            start_line: clamped,
            end_line: clamped.saturating_sub(1),
        });
    }

    let max_end = req_start.saturating_add(MAX_CONTEXT_RANGE_LINES - 1);
    let clamped_end = end_line.min(total_lines).min(max_end);
    let sliced = all_lines[(req_start - 1) as usize..clamped_end as usize]
        .iter()
        .map(|line| (*line).to_string())
        .collect();

    Ok(FileLinesRangeResult {
        lines: sliced,
        total_lines,
        start_line: req_start,
        end_line: clamped_end,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sources_and_rejects_invalid_hashes() {
        assert_eq!(BlobSource::parse("worktree", None), Some(BlobSource::Worktree));
        assert_eq!(BlobSource::parse(" index ", None), Some(BlobSource::Index));
        assert_eq!(BlobSource::parse("head", Some("ignored")), Some(BlobSource::Head));
        assert_eq!(
            BlobSource::parse("commit", Some("abc1234")),
            Some(BlobSource::Commit("abc1234".to_string()))
        );
        assert_eq!(
            BlobSource::parse("parent", Some(" abc1234 ")),
            Some(BlobSource::Parent("abc1234".to_string()))
        );
        assert_eq!(
            BlobSource::parse("ref", Some("origin/main")),
            Some(BlobSource::Ref("origin/main".to_string()))
        );
        assert_eq!(
            BlobSource::parse("ref", Some("HEAD")),
            Some(BlobSource::Ref("HEAD".to_string()))
        );
        assert_eq!(BlobSource::parse("ref", Some("--exec=bad")), None);
        assert_eq!(BlobSource::parse("ref", Some("a..b")), None);
        assert_eq!(
            BlobSource::parse("stash", Some(" stash@{0} ")),
            Some(BlobSource::Stash("stash@{0}".to_string()))
        );
        assert_eq!(
            BlobSource::parse("stash-parent", Some("stash@{2}")),
            Some(BlobSource::StashParent("stash@{2}".to_string()))
        );
        assert_eq!(
            BlobSource::parse("stash-untracked", Some("stash@{1}")),
            Some(BlobSource::StashUntracked("stash@{1}".to_string()))
        );
        assert_eq!(BlobSource::parse("commit", None), None);
        assert_eq!(BlobSource::parse("commit", Some("HEAD~1")), None);
        assert_eq!(BlobSource::parse("parent", Some("--output=x")), None);
        assert_eq!(BlobSource::parse("stash", None), None);
        assert_eq!(BlobSource::parse("stash", Some("HEAD")), None);
        assert_eq!(BlobSource::parse("stash-parent", Some("--all")), None);
        assert_eq!(BlobSource::parse("stash-untracked", Some("stash@{bad}")), None);
    }

    #[test]
    fn builds_object_specs() {
        let path = "assets/图标 icon.png";
        assert_eq!(BlobSource::Worktree.object_spec(path), None);
        assert_eq!(
            BlobSource::Index.object_spec(path).as_deref(),
            Some(":0:assets/图标 icon.png")
        );
        assert_eq!(
            BlobSource::Head.object_spec(path).as_deref(),
            Some("HEAD:assets/图标 icon.png")
        );
        assert_eq!(
            BlobSource::Commit("abc1234".into()).object_spec(path).as_deref(),
            Some("abc1234:assets/图标 icon.png")
        );
        assert_eq!(
            BlobSource::Parent("abc1234".into()).object_spec(path).as_deref(),
            Some("abc1234^:assets/图标 icon.png")
        );
        assert_eq!(
            BlobSource::Ref("main".into()).object_spec(path).as_deref(),
            Some("main:assets/图标 icon.png")
        );
        assert_eq!(
            BlobSource::Stash("stash@{0}".into()).object_spec(path).as_deref(),
            Some("stash@{0}:assets/图标 icon.png")
        );
        assert_eq!(
            BlobSource::StashParent("stash@{0}".into()).object_spec(path).as_deref(),
            Some("stash@{0}^1:assets/图标 icon.png")
        );
        assert_eq!(
            BlobSource::StashUntracked("stash@{0}".into()).object_spec(path).as_deref(),
            Some("stash@{0}^3:assets/图标 icon.png")
        );
    }

    #[test]
    fn slices_lines_with_bounds_and_200_line_cap_and_guards() {
        let content = (1..=250)
            .map(|n| format!("line-{n}"))
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";

        let res = slice_text_lines_range(content.as_bytes(), 1, 250).unwrap();
        assert_eq!(res.total_lines, 250);
        assert_eq!(res.start_line, 1);
        assert_eq!(res.end_line, 200);
        assert_eq!(res.lines.len(), 200);
        assert_eq!(res.lines.first().map(String::as_str), Some("line-1"));
        assert_eq!(res.lines.last().map(String::as_str), Some("line-200"));

        let tail = slice_text_lines_range(content.as_bytes(), 240, 999).unwrap();
        assert_eq!(tail.start_line, 240);
        assert_eq!(tail.end_line, 250);
        assert_eq!(tail.lines.len(), 11);

        let crlf = slice_text_lines_range(b"alpha\r\nbeta\r\n", 1, 2).unwrap();
        assert_eq!(crlf.lines, vec!["alpha", "beta"]);
        assert_eq!(crlf.total_lines, 2);

        assert_eq!(
            slice_text_lines_range(b"abc\0def", 1, 10),
            Err(ContextSliceError::Binary)
        );

        let oversized = vec![b'a'; MAX_CONTEXT_FILE_BYTES + 1];
        assert_eq!(
            slice_text_lines_range(&oversized, 1, 10),
            Err(ContextSliceError::TooLarge)
        );
    }
}
