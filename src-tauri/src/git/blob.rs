use super::log::validate_commit_hash;

/// 单个文件预览读取上限（32 MB），超过后拒绝读取以守住低内存红线。
pub const MAX_BLOB_BYTES: u64 = 32 * 1024 * 1024;

/// 文件内容来源：工作区磁盘、暂存区、HEAD、指定提交或其第一父提交。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BlobSource {
    Worktree,
    Index,
    Head,
    Commit(String),
    Parent(String),
}

impl BlobSource {
    pub fn parse(kind: &str, hash: Option<&str>) -> Option<Self> {
        let valid_hash = || {
            hash.map(str::trim)
                .filter(|h| validate_commit_hash(h))
                .map(str::to_string)
        };
        match kind.trim() {
            "worktree" => Some(Self::Worktree),
            "index" => Some(Self::Index),
            "head" => Some(Self::Head),
            "commit" => valid_hash().map(Self::Commit),
            "parent" => valid_hash().map(Self::Parent),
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
        }
    }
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
        assert_eq!(BlobSource::parse("commit", None), None);
        assert_eq!(BlobSource::parse("commit", Some("HEAD~1")), None);
        assert_eq!(BlobSource::parse("parent", Some("--output=x")), None);
        assert_eq!(BlobSource::parse("stash", None), None);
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
    }
}
