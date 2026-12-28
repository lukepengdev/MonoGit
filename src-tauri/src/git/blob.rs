use std::path::Path;

use serde::Serialize;

use super::branch::validate_git_ref;
use super::log::validate_commit_hash;
use super::stash::validate_stash_ref;
use super::GitService;
use crate::i18n::pick;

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
            Self::Commit(reference) | Self::Ref(reference) | Self::Stash(reference) => {
                Some(format!("{reference}:{file_path}"))
            }
            Self::Parent(hash) => Some(format!("{hash}^:{file_path}")),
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
    let req_start = start_line.max(1);
    let req_end = end_line.min(req_start.saturating_add(MAX_CONTEXT_RANGE_LINES - 1));
    let mut total_lines = 0;
    let mut lines = Vec::new();
    for line in text.lines() {
        total_lines += 1;
        if (req_start..=req_end).contains(&total_lines) {
            lines.push(line.to_string());
        }
    }

    // 空范围也沿用闭区间约定，终点比起点小一。
    let start_line = req_start.min(total_lines.max(1));
    Ok(FileLinesRangeResult {
        start_line,
        end_line: start_line - 1 + lines.len() as u32,
        total_lines,
        lines,
    })
}

impl GitService {
    /// 按 1-indexed 闭区间读取只读上下文行（1 MB 与 200 行安全护栏）。
    pub async fn read_file_lines_range(
        &self,
        repo_path: &Path,
        file_path: &str,
        source: &BlobSource,
        start_line: u32,
        end_line: u32,
    ) -> Result<FileLinesRangeResult, String> {
        let locale = self.locale.current();
        let too_large_msg = pick(
            locale,
            "文件超过 1 MB，已跳过展开上下文",
            "File exceeds 1 MB; context expansion skipped",
        );
        let bytes = self
            .read_source_bytes_bounded(
                repo_path,
                file_path,
                source,
                MAX_CONTEXT_FILE_BYTES as u64,
                true,
                too_large_msg,
            )
            .await?;

        slice_text_lines_range(&bytes, start_line, end_line).map_err(|err| match err {
            ContextSliceError::TooLarge => too_large_msg.to_string(),
            ContextSliceError::Binary => pick(
                locale,
                "二进制文件不支持展开上下文",
                "Binary files do not support context expansion",
            )
            .to_string(),
        })
    }

    /// 读取指定来源的文件原始字节（供图片预览），超过 32 MB 时拒绝读取。
    pub async fn read_blob(
        &self,
        repo_path: &Path,
        file_path: &str,
        source: &BlobSource,
    ) -> Result<Vec<u8>, String> {
        let too_large_msg = pick(
            self.locale.current(),
            "文件超过 32 MB，已跳过预览",
            "File exceeds 32 MB; preview skipped",
        );
        self.read_source_bytes_bounded(
            repo_path,
            file_path,
            source,
            MAX_BLOB_BYTES,
            false,
            too_large_msg,
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::git::tests::init_temp_repo;
    use crate::i18n::{AppLocale, LocaleState};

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

        for (bytes, start, end, expected_start) in [
            ("", 1, 1, 1),
            ("a\nb", 2, 1, 2),
            ("a\nb\n", u32::MAX, u32::MAX, 2),
        ] {
            let range = slice_text_lines_range(bytes.as_bytes(), start, end).unwrap();
            assert!(range.lines.is_empty());
            assert_eq!(range.start_line, expected_start);
            assert_eq!(range.end_line, expected_start - 1);
        }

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

    #[tokio::test]
    async fn read_blob_covers_every_source_and_status_exposes_content_keys() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);
        let rel = "assets/图标.png";
        std::fs::create_dir_all(dir.path().join("assets")).unwrap();

        let v1: &[u8] = b"\x89PNG\r\n\x1a\nv1\x00\xff";
        std::fs::write(dir.path().join(rel), v1).unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        let c1 = git.commit(dir.path(), "feat: add icon").await.unwrap();

        let v2: &[u8] = b"\x89PNG\r\n\x1a\nv2-staged\x00";
        std::fs::write(dir.path().join(rel), v2).unwrap();
        git.stage_paths(dir.path(), &[rel.to_string()]).await.unwrap();
        let v3: &[u8] = b"\x89PNG\r\n\x1a\nv3-worktree";
        std::fs::write(dir.path().join(rel), v3).unwrap();

        let read = |source: BlobSource| {
            let git = &git;
            let path = dir.path().to_path_buf();
            async move { git.read_blob(&path, rel, &source).await }
        };
        assert_eq!(read(BlobSource::Head).await.unwrap(), v1);
        assert_eq!(read(BlobSource::Index).await.unwrap(), v2);
        assert_eq!(read(BlobSource::Worktree).await.unwrap(), v3);
        assert_eq!(read(BlobSource::Commit(c1.hash.clone())).await.unwrap(), v1);
        assert!(read(BlobSource::Parent(c1.hash.clone())).await.is_err());
        assert!(git
            .read_blob(dir.path(), "../outside.png", &BlobSource::Worktree)
            .await
            .is_err());

        let status = git.status(dir.path()).await.unwrap();
        let staged = status.staged.iter().find(|f| f.path == rel).unwrap();
        let unstaged = status.unstaged.iter().find(|f| f.path == rel).unwrap();
        assert!(staged.head_oid.is_some());
        assert_eq!(staged.index_oid, unstaged.index_oid);
        assert_ne!(staged.head_oid, staged.index_oid);
        assert!(staged.worktree_stamp.is_none());
        assert!(unstaged.worktree_stamp.as_deref().unwrap().ends_with(&format!("-{}", v3.len())));
    }
}
