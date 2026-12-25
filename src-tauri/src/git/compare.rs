use std::path::Path;

use serde::Serialize;

use super::branch::validate_git_ref;
use super::diff::{parse_unified_diff_with_options, FileDiff, MAX_DIFF_BYTES};
use super::log::{
    merge_numstat, parse_commit_files_z, parse_log_output, parse_numstat_z, CommitFileChange,
    CommitSummary,
};
use super::{BoundedGitStdout, GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};
use crate::i18n::pick;

/// 单次对比摘要最多加载的提交数（防止大跨度对比一次性返回过重 JSON）
pub const MAX_COMPARE_COMMITS: usize = 200;

const COMPARE_LOG_FORMAT: &str =
    "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f%b%x1e";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompareMode {
    /// `base...head`：以双方共同祖先（merge-base）为左侧基准，对齐 PR 审阅语义
    ThreeDot,
    /// `base..head`：直接以 `base` 提交树为左侧基准对比 `head`
    TwoDot,
}

impl CompareMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "" | "three-dot" | "..." => Some(Self::ThreeDot),
            "two-dot" | ".." => Some(Self::TwoDot),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::ThreeDot => "three-dot",
            Self::TwoDot => "two-dot",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareSummary {
    pub base_ref: String,
    pub head_ref: String,
    pub mode: String,
    pub base_short_hash: String,
    pub head_short_hash: String,
    pub merge_base_hash: Option<String>,
    pub merge_base_short_hash: Option<String>,
    pub commits: Vec<CommitSummary>,
    pub commits_truncated: bool,
    pub files: Vec<CommitFileChange>,
}

struct ResolvedComparePair {
    base_ref: String,
    head_ref: String,
    base_oid: String,
    head_oid: String,
    base_short_hash: String,
    head_short_hash: String,
    left_oid: String,
    merge_base_hash: Option<String>,
    merge_base_short_hash: Option<String>,
    effective_mode: CompareMode,
}

impl GitService {
    async fn resolve_short_hash(&self, repo_path: &Path, oid: &str) -> String {
        self.run_git_raw_no_locks(
            Some(repo_path),
            &["rev-parse", "--short=7", oid],
            GIT_PROBE_TIMEOUT,
        )
        .await
        .ok()
        .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string())
        .filter(|hash| !hash.is_empty())
        .unwrap_or_else(|| oid.chars().take(7).collect())
    }

    async fn resolve_commit_oid(
        &self,
        repo_path: &Path,
        reference: &str,
        is_base: bool,
    ) -> Result<(String, String), String> {
        let locale = self.locale.current();
        let trimmed = reference.trim();
        if !validate_git_ref(trimmed) {
            return Err(if is_base {
                pick(locale, "非法的对比基准引用", "Invalid compare base reference").to_string()
            } else {
                pick(locale, "非法的对比目标引用", "Invalid compare head reference").to_string()
            });
        }

        let revision = self.branch_revision(repo_path, trimmed).await?;
        let commit_spec = format!("{revision}^{{commit}}");
        let oid_bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["rev-parse", "--verify", commit_spec.as_str()],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .map_err(|_| {
                if is_base {
                    pick(
                        locale,
                        "无法解析对比基准引用，请确认分支或提交存在",
                        "Cannot resolve compare base reference",
                    )
                    .to_string()
                } else {
                    pick(
                        locale,
                        "无法解析对比目标引用，请确认分支或提交存在",
                        "Cannot resolve compare head reference",
                    )
                    .to_string()
                }
            })?;

        let oid = String::from_utf8_lossy(&oid_bytes).trim().to_string();
        if oid.is_empty() {
            return Err(pick(
                locale,
                "目标引用未能指向有效提交对象",
                "Reference does not resolve to a valid commit",
            )
            .to_string());
        }

        let short_hash = self.resolve_short_hash(repo_path, &oid).await;
        Ok((oid, short_hash))
    }

    async fn resolve_compare_pair(
        &self,
        repo_path: &Path,
        base_ref: &str,
        head_ref: &str,
        mode: CompareMode,
    ) -> Result<ResolvedComparePair, String> {
        self.ensure_repo_dir(repo_path)?;
        let cleaned_base = base_ref.trim().to_string();
        let cleaned_head = head_ref.trim().to_string();

        let ((base_oid, base_short_hash), (head_oid, head_short_hash)) = tokio::try_join!(
            self.resolve_commit_oid(repo_path, &cleaned_base, true),
            self.resolve_commit_oid(repo_path, &cleaned_head, false),
        )?;

        if mode == CompareMode::ThreeDot {
            if let Ok(mb_bytes) = self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["merge-base", base_oid.as_str(), head_oid.as_str()],
                    GIT_PROBE_TIMEOUT,
                )
                .await
            {
                let mb_oid = String::from_utf8_lossy(&mb_bytes).trim().to_string();
                if !mb_oid.is_empty() {
                    let mb_short = self.resolve_short_hash(repo_path, &mb_oid).await;

                    return Ok(ResolvedComparePair {
                        base_ref: cleaned_base,
                        head_ref: cleaned_head,
                        base_oid,
                        head_oid,
                        base_short_hash,
                        head_short_hash,
                        left_oid: mb_oid.clone(),
                        merge_base_hash: Some(mb_oid),
                        merge_base_short_hash: Some(mb_short),
                        effective_mode: CompareMode::ThreeDot,
                    });
                }
            }
        }

        // 两点模式或孤儿分支无共同祖先时：安全回退到直接比较 base_oid 与 head_oid
        Ok(ResolvedComparePair {
            base_ref: cleaned_base,
            head_ref: cleaned_head,
            left_oid: base_oid.clone(),
            base_oid,
            head_oid,
            base_short_hash,
            head_short_hash,
            merge_base_hash: None,
            merge_base_short_hash: None,
            effective_mode: CompareMode::TwoDot,
        })
    }

    async fn compare_summary_with_limit(
        &self,
        repo_path: &Path,
        base_ref: &str,
        head_ref: &str,
        mode: CompareMode,
        max_commits: usize,
    ) -> Result<CompareSummary, String> {
        let pair = self
            .resolve_compare_pair(repo_path, base_ref, head_ref, mode)
            .await?;

        let log_range = format!("{}..{}", pair.base_oid, pair.head_oid);
        let max_count_arg = format!("--max-count={}", max_commits.saturating_add(1));
        let log_args = [
            "log",
            "--topo-order",
            "--date-order",
            "--decorate=full",
            max_count_arg.as_str(),
            COMPARE_LOG_FORMAT,
            log_range.as_str(),
        ];

        let name_status_args = [
            "diff",
            "--no-ext-diff",
            "--no-color",
            "--name-status",
            "-M",
            "-z",
            pair.left_oid.as_str(),
            pair.head_oid.as_str(),
        ];

        let numstat_args = [
            "diff",
            "--no-ext-diff",
            "--no-color",
            "--numstat",
            "-M",
            "-z",
            pair.left_oid.as_str(),
            pair.head_oid.as_str(),
        ];

        let (log_bytes, name_status_bytes, numstat_bytes) = tokio::try_join!(
            self.run_git_raw_no_locks(Some(repo_path), &log_args, GIT_IO_TIMEOUT),
            self.run_git_raw_no_locks(Some(repo_path), &name_status_args, GIT_IO_TIMEOUT),
            self.run_git_raw_no_locks(Some(repo_path), &numstat_args, GIT_IO_TIMEOUT),
        )?;

        let log_text = String::from_utf8_lossy(&log_bytes);
        let mut commits = parse_log_output(&log_text);
        let commits_truncated = commits.len() > max_commits;
        if commits_truncated {
            commits.truncate(max_commits);
        }

        let mut files = parse_commit_files_z(&name_status_bytes);
        merge_numstat(&mut files, &parse_numstat_z(&numstat_bytes));

        Ok(CompareSummary {
            base_ref: pair.base_ref,
            head_ref: pair.head_ref,
            mode: pair.effective_mode.as_str().to_string(),
            base_short_hash: pair.base_short_hash,
            head_short_hash: pair.head_short_hash,
            merge_base_hash: pair.merge_base_hash,
            merge_base_short_hash: pair.merge_base_short_hash,
            commits,
            commits_truncated,
            files,
        })
    }

    pub async fn compare_summary(
        &self,
        repo_path: &Path,
        base_ref: &str,
        head_ref: &str,
        mode: CompareMode,
    ) -> Result<CompareSummary, String> {
        self.compare_summary_with_limit(
            repo_path,
            base_ref,
            head_ref,
            mode,
            MAX_COMPARE_COMMITS,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn compare_diff_file(
        &self,
        repo_path: &Path,
        base_ref: &str,
        head_ref: &str,
        mode: CompareMode,
        file_path: &str,
        orig_path: Option<&str>,
        ignore_whitespace: bool,
    ) -> Result<FileDiff, String> {
        self.ensure_repo_dir(repo_path)?;
        self.resolve_safe_repo_subpath(repo_path, file_path)?;
        let orig_path = orig_path.filter(|s| !s.is_empty() && *s != file_path);
        if let Some(orig) = orig_path {
            self.resolve_safe_repo_subpath(repo_path, orig)?;
        }

        let pair = self
            .resolve_compare_pair(repo_path, base_ref, head_ref, mode)
            .await?;

        let mut args = vec![
            "--literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "--no-color",
            "-M",
            "--unified=3",
        ];
        if ignore_whitespace {
            args.push("-w");
        }
        args.push(pair.left_oid.as_str());
        args.push(pair.head_oid.as_str());
        args.push("--");
        args.extend(orig_path);
        args.push(file_path);

        let raw_bytes = match self
            .run_git_raw_bounded(
                Some(repo_path),
                true,
                &args,
                GIT_IO_TIMEOUT,
                MAX_DIFF_BYTES,
            )
            .await?
        {
            BoundedGitStdout::Complete(bytes) => bytes,
            BoundedGitStdout::ExceededLimit(bytes) => {
                return Ok(FileDiff {
                    too_large: true,
                    ..super::diff::empty_diff(file_path, false, false, bytes)
                });
            }
        };
        let raw_text = String::from_utf8_lossy(&raw_bytes);
        Ok(parse_unified_diff_with_options(
            &raw_text, file_path, false, false,
        ))
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command as StdCommand;
    use std::sync::Arc;

    use tempfile::TempDir;

    use super::*;
    use crate::i18n::{AppLocale, LocaleState};

    fn init_temp_repo() -> TempDir {
        let dir = tempfile::tempdir().unwrap();
        assert!(StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.name", "DeveloperDawn"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["config", "user.email", "dawn@monogit.local"])
            .current_dir(dir.path())
            .status()
            .unwrap()
            .success());
        dir
    }

    fn git_commit(dir: &Path, message: &str) -> String {
        assert!(StdCommand::new("git")
            .args(["add", "-A"])
            .current_dir(dir)
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", message])
            .current_dir(dir)
            .status()
            .unwrap()
            .success());
        let out = StdCommand::new("git")
            .args(["rev-parse", "HEAD"])
            .current_dir(dir)
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn git_ok(dir: &Path, args: &[&str]) {
        assert!(StdCommand::new("git")
            .args(args)
            .current_dir(dir)
            .status()
            .unwrap()
            .success());
    }

    #[test]
    fn parses_compare_mode() {
        assert_eq!(CompareMode::parse(""), Some(CompareMode::ThreeDot));
        assert_eq!(CompareMode::parse("three-dot"), Some(CompareMode::ThreeDot));
        assert_eq!(CompareMode::parse("..."), Some(CompareMode::ThreeDot));
        assert_eq!(CompareMode::parse("two-dot"), Some(CompareMode::TwoDot));
        assert_eq!(CompareMode::parse(".."), Some(CompareMode::TwoDot));
        assert_eq!(CompareMode::parse("invalid"), None);
    }

    #[tokio::test]
    async fn commit_and_compare_diffs_use_literal_filenames() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(dir.path().join("a.txt"), "first\n").unwrap();
        let base = git_commit(dir.path(), "initial");
        std::fs::write(dir.path().join("[a].txt"), "selected\n").unwrap();
        std::fs::write(dir.path().join("a.txt"), "second\n").unwrap();
        let head = git_commit(dir.path(), "change both");

        let commit = git
            .commit_diff_file(dir.path(), &head, "[a].txt")
            .await
            .unwrap();
        let compare = git
            .compare_diff_file(
                dir.path(),
                &base,
                &head,
                CompareMode::TwoDot,
                "[a].txt",
                None,
                false,
            )
            .await
            .unwrap();
        for diff in [commit, compare] {
            assert_eq!((diff.additions, diff.deletions), (1, 0));
        }
    }

    #[tokio::test]
    async fn three_dot_vs_two_dot_and_diff_options() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::ZhCn)));

        std::fs::write(dir.path().join("base_only.txt"), "v1\n").unwrap();
        std::fs::write(
            dir.path().join("feature.txt"),
            "fn demo() {\n  let k1 = 1;\n  let k2 = 2;\n  let k3 = 3;\n  let k4 = 4;\n  let a = 1;\n}\n",
        )
        .unwrap();
        let c_base_fork = git_commit(dir.path(), "chore: init base");

        git_ok(dir.path(), &["checkout", "-b", "feat/compare"]);
        std::fs::write(
            dir.path().join("feature.txt"),
            "fn demo() {\n  let k1 = 1;\n  let k2 = 2;\n  let k3 = 3;\n  let k4 = 4;\n    let a = 1;\n  let b = 2;\n}\n",
        )
        .unwrap();
        git_commit(dir.path(), "feat: change feature");

        std::fs::rename(
            dir.path().join("feature.txt"),
            dir.path().join("feature_renamed.txt"),
        )
        .unwrap();
        git_commit(dir.path(), "refactor: rename feature");

        // Advance main after branch point so three-dot excludes base_only.txt changes on main
        git_ok(dir.path(), &["checkout", "main"]);
        std::fs::write(dir.path().join("base_only.txt"), "v2 on main\n").unwrap();
        git_commit(dir.path(), "chore: advance main");

        let three_dot = git
            .compare_summary(dir.path(), "main", "feat/compare", CompareMode::ThreeDot)
            .await
            .unwrap();
        assert_eq!(three_dot.mode, "three-dot");
        assert_eq!(three_dot.merge_base_hash.as_deref(), Some(c_base_fork.as_str()));
        assert_eq!(three_dot.commits.len(), 2);
        assert!(!three_dot.commits_truncated);
        assert_eq!(three_dot.files.len(), 1);
        assert_eq!(three_dot.files[0].status, "R");
        assert_eq!(three_dot.files[0].orig_path.as_deref(), Some("feature.txt"));
        assert_eq!(three_dot.files[0].path, "feature_renamed.txt");

        let two_dot = git
            .compare_summary(dir.path(), "main", "feat/compare", CompareMode::TwoDot)
            .await
            .unwrap();
        assert_eq!(two_dot.mode, "two-dot");
        assert_eq!(two_dot.merge_base_hash, None);
        assert!(two_dot.files.iter().any(|f| f.path == "base_only.txt"));
        assert!(two_dot.files.iter().any(|f| f.path == "feature_renamed.txt"));

        // Verify rename orig_path + -w ignore whitespace diff
        let normal_diff = git
            .compare_diff_file(
                dir.path(),
                "main",
                "feat/compare",
                CompareMode::ThreeDot,
                "feature_renamed.txt",
                Some("feature.txt"),
                false,
            )
            .await
            .unwrap();
        assert_eq!(normal_diff.orig_path.as_deref(), Some("feature.txt"));
        assert_eq!(normal_diff.additions, 2);
        assert_eq!(normal_diff.deletions, 1);

        let ws_diff = git
            .compare_diff_file(
                dir.path(),
                "main",
                "feat/compare",
                CompareMode::ThreeDot,
                "feature_renamed.txt",
                Some("feature.txt"),
                true,
            )
            .await
            .unwrap();
        assert_eq!(ws_diff.additions, 1);
        assert_eq!(ws_diff.deletions, 0);
    }

    #[tokio::test]
    async fn handles_orphan_branch_truncation_and_injection_guards() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        std::fs::write(dir.path().join("a.txt"), "one\n").unwrap();
        git_commit(dir.path(), "c1");
        std::fs::write(dir.path().join("a.txt"), "two\n").unwrap();
        git_commit(dir.path(), "c2");
        std::fs::write(dir.path().join("a.txt"), "three\n").unwrap();
        git_commit(dir.path(), "c3");

        let truncated = git
            .compare_summary_with_limit(dir.path(), "HEAD~2", "HEAD", CompareMode::ThreeDot, 1)
            .await;
        // Wait: validate_git_ref blocks `~` safely; verify hash/branch refs with truncation
        assert!(truncated.is_err());

        let c1_out = StdCommand::new("git")
            .args(["rev-parse", "HEAD~2"])
            .current_dir(dir.path())
            .output()
            .unwrap();
        let c1 = String::from_utf8_lossy(&c1_out.stdout).trim().to_string();
        let truncated_ok = git
            .compare_summary_with_limit(dir.path(), &c1, "HEAD", CompareMode::ThreeDot, 1)
            .await
            .unwrap();
        assert_eq!(truncated_ok.commits.len(), 1);
        assert!(truncated_ok.commits_truncated);

        // Orphan branch safely falls back from ThreeDot to TwoDot with merge_base_hash = None
        git_ok(dir.path(), &["checkout", "--orphan", "orphan/docs"]);
        std::fs::write(dir.path().join("orphan.md"), "hello\n").unwrap();
        git_commit(dir.path(), "orphan commit");

        let orphan_cmp = git
            .compare_summary(dir.path(), "main", "orphan/docs", CompareMode::ThreeDot)
            .await
            .unwrap();
        assert_eq!(orphan_cmp.mode, "two-dot");
        assert_eq!(orphan_cmp.merge_base_hash, None);
        assert!(orphan_cmp.files.iter().any(|f| f.path == "orphan.md"));

        // Injection rejection
        assert!(git
            .compare_summary(dir.path(), "--exec=evil", "HEAD", CompareMode::ThreeDot)
            .await
            .is_err());
        assert!(git
            .compare_summary(dir.path(), "main", "a..b", CompareMode::ThreeDot)
            .await
            .is_err());
        assert!(git
            .compare_diff_file(
                dir.path(),
                "main",
                "orphan/docs",
                CompareMode::TwoDot,
                "../secret.txt",
                None,
                false,
            )
            .await
            .is_err());
    }
}
