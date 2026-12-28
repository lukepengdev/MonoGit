use std::path::Path;

use serde::Serialize;

use crate::git::branch::validate_branch_name;
use crate::git::diff::{build_untracked_file_diff, empty_diff, FileDiff, MAX_DIFF_BYTES};
use crate::git::log::{merge_numstat, parse_commit_files_z, parse_numstat_z, validate_commit_hash};
use crate::git::{GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};
use crate::i18n::{pick, AppLocale};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashEntry {
    pub index: u32,
    pub reference: String,
    pub hash: String,
    pub short_hash: String,
    pub message: String,
    pub branch: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashFileChange {
    pub path: String,
    pub orig_path: Option<String>,
    pub status: String,
    pub additions: Option<u32>,
    pub deletions: Option<u32>,
    pub is_untracked: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StashPushMode {
    All,
    KeepIndex,
    Staged,
}

impl StashPushMode {
    pub fn parse(raw: Option<&str>) -> Option<Self> {
        match raw.map(str::trim) {
            None | Some("") | Some("all") => Some(Self::All),
            Some("keep-index") => Some(Self::KeepIndex),
            Some("staged") => Some(Self::Staged),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashApplyResult {
    pub reference: String,
    pub conflicts: bool,
    pub dropped: bool,
    pub summary: String,
}

/// 严格校验储藏引用格式（如 `stash@{0}`），防止注入非法参数。
pub fn validate_stash_ref(reference: &str) -> bool {
    stash_index_digits(reference).is_some()
}

fn stash_index_digits(reference: &str) -> Option<&str> {
    let digits = reference.trim().strip_prefix("stash@{")?.strip_suffix('}')?;
    (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())).then_some(digits)
}

fn parse_stash_subject(raw_subject: &str) -> (String, String) {
    let trimmed = raw_subject.trim();
    for prefix in ["WIP on ", "On "] {
        if let Some(after_prefix) = trimmed.strip_prefix(prefix) {
            if let Some((branch_part, rest)) = after_prefix.split_once(':') {
                let branch = branch_part.trim().to_string();
                let msg = rest.trim();
                let display_msg = if msg.is_empty() {
                    trimmed.to_string()
                } else {
                    msg.to_string()
                };
                return (branch, display_msg);
            }
        }
    }
    (String::new(), trimmed.to_string())
}

/// 解析 `git stash list --format=%gd%x1f%H%x1f%h%x1f%at%x1f%gs%x1e` 输出。
pub fn parse_stash_list(raw: &str) -> Vec<StashEntry> {
    let mut entries = Vec::new();

    for raw_record in raw.split('\x1e') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.trim().is_empty() {
            continue;
        }

        let fields: Vec<&str> = record.splitn(5, '\x1f').collect();
        if fields.len() < 5 {
            continue;
        }

        let reference = fields[0].trim().to_string();
        let Some(digits) = stash_index_digits(&reference) else {
            continue;
        };
        let index = digits.parse().unwrap_or(0);
        let hash = fields[1].trim().to_string();
        let short_hash = fields[2].trim().to_string();
        let created_at = fields[3].trim().parse::<i64>().unwrap_or(0);
        let (branch, message) = parse_stash_subject(fields[4]);

        entries.push(StashEntry {
            index,
            reference,
            hash,
            short_hash,
            message,
            branch,
            created_at,
        });
    }

    entries
}

impl GitService {
    pub async fn stash_list(&self, repo_path: &Path) -> Result<Vec<StashEntry>, String> {
        self.ensure_repo_dir(repo_path)?;
        let raw_bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["stash", "list", "--format=%gd%x1f%H%x1f%h%x1f%at%x1f%gs%x1e"],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let raw = String::from_utf8_lossy(&raw_bytes);
        Ok(parse_stash_list(&raw))
    }

    pub async fn stash_push(
        &self,
        repo_path: &Path,
        message: Option<&str>,
        include_untracked: bool,
        mode: StashPushMode,
        paths: &[String],
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        for path in paths {
            self.resolve_safe_repo_subpath(repo_path, path)?;
        }

        let mut args: Vec<&str> = vec!["stash", "push"];
        match mode {
            StashPushMode::All => {
                if include_untracked {
                    args.push("-u");
                }
            }
            StashPushMode::KeepIndex => {
                args.push("--keep-index");
                if include_untracked {
                    args.push("-u");
                }
            }
            StashPushMode::Staged => {
                // Git 不允许同时传入 --staged 与 -u
                args.push("--staged");
            }
        }

        let cleaned_msg = message.map(str::trim).filter(|s| !s.is_empty());
        if let Some(msg) = cleaned_msg {
            args.push("-m");
            args.push(msg);
        }

        if !paths.is_empty() {
            args.insert(0, "--literal-pathspecs");
            args.push("--");
            args.extend(paths.iter().map(String::as_str));
        }

        let stdout = match self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await {
            Ok(out) => out,
            Err(err) => {
                let lower = err.to_ascii_lowercase();
                if mode == StashPushMode::Staged
                    && lower.contains("unknown option")
                    && lower.contains("staged")
                {
                    return Err(pick(
                        locale,
                        "当前 Git 版本不支持仅储藏已暂存更改，请升级至 Git 2.35+",
                        "Your Git version does not support stashing staged changes only (requires Git 2.35+)",
                    )
                    .to_string());
                }
                return Err(err);
            }
        };

        if stdout
            .to_ascii_lowercase()
            .contains("no local changes to save")
        {
            return Err(pick(
                locale,
                "当前工作区没有可储藏的本地更改",
                "No local changes to stash",
            )
            .to_string());
        }
        Ok(())
    }

    async fn stash_apply_or_pop(
        &self,
        repo_path: &Path,
        reference: &str,
        is_pop: bool,
        restore_index: bool,
    ) -> Result<StashApplyResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = reference.trim();
        if !validate_stash_ref(trimmed) {
            return Err(pick(locale, "非法的储藏引用", "Invalid stash reference").to_string());
        }

        let mut args = vec!["stash", if is_pop { "pop" } else { "apply" }];
        if restore_index {
            args.push("--index");
        }
        args.push(trimmed);

        let output = self
            .run_git_output_inner(Some(repo_path), false, &args, None, GIT_IO_TIMEOUT)
            .await?;

        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let summary = if !stdout.is_empty() && !stderr.is_empty() {
            format!("{stdout}\n{stderr}")
        } else if !stderr.is_empty() {
            stderr
        } else {
            stdout
        };

        if output.status.success() {
            return Ok(StashApplyResult {
                reference: trimmed.to_string(),
                conflicts: false,
                dropped: is_pop,
                summary,
            });
        }

        let has_unmerged = self
            .run_git_raw_no_locks(Some(repo_path), &["ls-files", "-u"], GIT_PROBE_TIMEOUT)
            .await
            .map(|bytes| !bytes.is_empty())
            .unwrap_or(false);
        let mentions_conflict =
            summary.contains("CONFLICT (") || summary.to_ascii_lowercase().contains("merge conflict");

        if has_unmerged || mentions_conflict {
            return Ok(StashApplyResult {
                reference: trimmed.to_string(),
                conflicts: true,
                dropped: false,
                summary,
            });
        }

        Err(if summary.is_empty() {
            pick(locale, "储藏恢复失败", "Failed to apply stash").to_string()
        } else {
            summary
        })
    }

    pub async fn stash_apply(
        &self,
        repo_path: &Path,
        reference: &str,
        restore_index: bool,
    ) -> Result<StashApplyResult, String> {
        self.stash_apply_or_pop(repo_path, reference, false, restore_index)
            .await
    }

    pub async fn stash_pop(
        &self,
        repo_path: &Path,
        reference: &str,
        restore_index: bool,
    ) -> Result<StashApplyResult, String> {
        self.stash_apply_or_pop(repo_path, reference, true, restore_index)
            .await
    }

    pub async fn stash_drop(&self, repo_path: &Path, reference: &str) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = reference.trim();
        if !validate_stash_ref(trimmed) {
            return Err(pick(locale, "非法的储藏引用", "Invalid stash reference").to_string());
        }
        self.run_git(Some(repo_path), &["stash", "drop", trimmed], GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn stash_clear(&self, repo_path: &Path) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        self.run_git(Some(repo_path), &["stash", "clear"], GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn stash_branch(
        &self,
        repo_path: &Path,
        reference: &str,
        branch_name: &str,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed_ref = reference.trim();
        if !validate_stash_ref(trimmed_ref) {
            return Err(pick(locale, "非法的储藏引用", "Invalid stash reference").to_string());
        }
        let trimmed_branch = branch_name.trim();
        if !validate_branch_name(trimmed_branch) {
            return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
        }
        self.run_git(
            Some(repo_path),
            &["stash", "branch", trimmed_branch, trimmed_ref],
            GIT_IO_TIMEOUT,
        )
        .await?;
        Ok(())
    }

    pub async fn stash_files(
        &self,
        repo_path: &Path,
        reference: &str,
    ) -> Result<Vec<StashFileChange>, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = reference.trim();
        if !validate_stash_ref(trimmed) {
            return Err(pick(locale, "非法的储藏引用", "Invalid stash reference").to_string());
        }

        let base_ref = format!("{trimmed}^1");
        let untracked_ref = format!("{trimmed}^3");
        let name_status_args = [
            "diff-tree",
            "--no-commit-id",
            "--name-status",
            "-r",
            "-M",
            "-z",
            base_ref.as_str(),
            trimmed,
        ];
        let numstat_args = [
            "diff-tree",
            "--no-commit-id",
            "--numstat",
            "-r",
            "-M",
            "-z",
            base_ref.as_str(),
            trimmed,
        ];

        let untracked_probe_args = ["rev-parse", "--verify", "--quiet", untracked_ref.as_str()];

        let (tracked_bytes, tracked_stat_bytes, untracked_probe) = tokio::try_join!(
            self.run_git_raw_no_locks(Some(repo_path), &name_status_args, GIT_IO_TIMEOUT),
            self.run_git_raw_no_locks(Some(repo_path), &numstat_args, GIT_IO_TIMEOUT),
            self.run_git_output_inner(
                Some(repo_path),
                true,
                &untracked_probe_args,
                None,
                GIT_PROBE_TIMEOUT,
            ),
        )?;

        let mut tracked = parse_commit_files_z(&tracked_bytes);
        merge_numstat(&mut tracked, &parse_numstat_z(&tracked_stat_bytes));

        let mut result: Vec<StashFileChange> = tracked
            .into_iter()
            .map(|f| StashFileChange {
                path: f.path,
                orig_path: f.orig_path,
                status: f.status,
                additions: f.additions,
                deletions: f.deletions,
                is_untracked: false,
            })
            .collect();

        if untracked_probe.status.success() {
            let u_hash = String::from_utf8_lossy(&untracked_probe.stdout)
                .trim()
                .to_string();
            if validate_commit_hash(&u_hash) {
                let u_name_args = [
                    "diff-tree",
                    "--root",
                    "--no-commit-id",
                    "--name-status",
                    "-r",
                    "-z",
                    u_hash.as_str(),
                ];
                let u_stat_args = [
                    "diff-tree",
                    "--root",
                    "--no-commit-id",
                    "--numstat",
                    "-r",
                    "-z",
                    u_hash.as_str(),
                ];
                let (u_bytes, u_stat_bytes) = tokio::try_join!(
                    self.run_git_raw_no_locks(Some(repo_path), &u_name_args, GIT_IO_TIMEOUT),
                    self.run_git_raw_no_locks(Some(repo_path), &u_stat_args, GIT_IO_TIMEOUT),
                )?;
                let mut untracked = parse_commit_files_z(&u_bytes);
                merge_numstat(&mut untracked, &parse_numstat_z(&u_stat_bytes));
                for f in untracked {
                    result.push(StashFileChange {
                        path: f.path,
                        orig_path: f.orig_path,
                        status: "?".to_string(),
                        additions: f.additions,
                        deletions: f.deletions,
                        is_untracked: true,
                    });
                }
            }
        }

        Ok(result)
    }

    pub async fn stash_diff_file(
        &self,
        repo_path: &Path,
        reference: &str,
        file_path: &str,
        is_untracked: bool,
        orig_path: Option<&str>,
    ) -> Result<FileDiff, String> {
        self.stash_diff_file_with_options(
            repo_path,
            reference,
            file_path,
            is_untracked,
            orig_path,
            false,
        )
        .await
    }

    pub async fn stash_diff_file_with_options(
        &self,
        repo_path: &Path,
        reference: &str,
        file_path: &str,
        is_untracked: bool,
        orig_path: Option<&str>,
        ignore_whitespace: bool,
    ) -> Result<FileDiff, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = reference.trim();
        if !validate_stash_ref(trimmed) {
            return Err(pick(locale, "非法的储藏引用", "Invalid stash reference").to_string());
        }
        self.resolve_safe_repo_subpath(repo_path, file_path)?;
        let orig_path = orig_path.filter(|s| !s.is_empty() && *s != file_path);
        if let Some(orig) = orig_path {
            self.resolve_safe_repo_subpath(repo_path, orig)?;
        }

        if is_untracked {
            let spec = format!("{trimmed}^3:{file_path}");
            let size_raw = self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["cat-file", "-s", spec.as_str()],
                    GIT_IO_TIMEOUT,
                )
                .await?;
            let byte_size = String::from_utf8_lossy(&size_raw)
                .trim()
                .parse::<usize>()
                .unwrap_or(usize::MAX);
            if byte_size > MAX_DIFF_BYTES {
                return Ok(FileDiff {
                    too_large: true,
                    ..empty_diff(file_path, false, true, byte_size)
                });
            }
            let bytes = self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["cat-file", "blob", spec.as_str()],
                    GIT_IO_TIMEOUT,
                )
                .await?;
            return Ok(build_untracked_file_diff(&bytes, file_path));
        }

        let base_ref = format!("{trimmed}^1");
        let mut args = vec![
            "--literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "--no-color",
            "--unified=3",
            "-M",
        ];
        if ignore_whitespace {
            args.push("-w");
        }
        args.push(base_ref.as_str());
        args.push(trimmed);
        args.push("--");
        args.extend(orig_path);
        args.push(file_path);

        self.run_bounded_diff(repo_path, true, &args, file_path, false, false)
            .await
    }

    pub async fn stash_restore_file(
        &self,
        repo_path: &Path,
        reference: &str,
        file_path: &str,
        is_untracked: bool,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = reference.trim();
        if !validate_stash_ref(trimmed) {
            return Err(pick(locale, "非法的储藏引用", "Invalid stash reference").to_string());
        }
        self.check_file_restore_target(repo_path, file_path)?;
        let target = repo_path.join(file_path);

        // 由 Git 恢复工作区的文件类型、权限与换行，不改动现有暂存内容。
        let source = if is_untracked {
            if target.is_symlink() {
                return Err(pick(
                    locale,
                    "无法将未跟踪文件写入符号链接",
                    "Cannot write an untracked file through a symbolic link",
                )
                .to_string());
            }
            format!("{trimmed}^3")
        } else {
            trimmed.to_string()
        };

        if self.has_restore_blob(repo_path, &source, file_path).await? {
            let source_flag = format!("--source={source}");
            self.run_git(
                Some(repo_path),
                &["--literal-pathspecs", "restore", &source_flag, "--worktree", "--", file_path],
                GIT_IO_TIMEOUT,
            )
            .await?;
            return Ok(());
        }

        let parent = format!("{trimmed}^1");
        if !is_untracked && self.has_restore_blob(repo_path, &parent, file_path).await? {
            if target.exists() || target.is_symlink() {
                std::fs::remove_file(&target).map_err(|err| match locale {
                    AppLocale::ZhCn => format!("删除工作区文件失败: {err}"),
                    AppLocale::En => format!("Failed to remove working tree file: {err}"),
                })?;
            }
            return Ok(());
        }

        Err(pick(
            locale,
            "储藏中不包含指定文件",
            "File was not found in the selected stash",
        )
        .to_string())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::git::blob::BlobSource;
    use crate::git::branch::ConflictResolution;
    use crate::git::tests::init_temp_repo;
    use crate::i18n::LocaleState;

    #[test]
    fn validates_stash_references() {
        assert!(validate_stash_ref("stash@{0}"));
        assert!(validate_stash_ref("stash@{12}"));
        assert!(!validate_stash_ref("stash@{}"));
        assert!(!validate_stash_ref("stash@{abc}"));
        assert!(!validate_stash_ref("--all"));
        assert!(!validate_stash_ref("HEAD"));
    }

    #[test]
    fn parses_stash_push_modes() {
        assert_eq!(StashPushMode::parse(None), Some(StashPushMode::All));
        assert_eq!(StashPushMode::parse(Some("")), Some(StashPushMode::All));
        assert_eq!(StashPushMode::parse(Some("all")), Some(StashPushMode::All));
        assert_eq!(
            StashPushMode::parse(Some("keep-index")),
            Some(StashPushMode::KeepIndex)
        );
        assert_eq!(
            StashPushMode::parse(Some("staged")),
            Some(StashPushMode::Staged)
        );
        assert_eq!(StashPushMode::parse(Some("invalid")), None);
    }

    #[test]
    fn parses_stash_list_entries() {
        let raw = concat!(
            "stash@{0}\x1f1111111111111111111111111111111111111111\x1f1111111\x1f1760000200\x1fOn feat/m2: 暂存局部调整\x1e\n",
            "stash@{1}\x1f2222222222222222222222222222222222222222\x1f2222222\x1f1760000100\x1fWIP on main: e9e6fd3 init repo\x1e\n"
        );
        let entries = parse_stash_list(raw);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].index, 0);
        assert_eq!(entries[0].reference, "stash@{0}");
        assert_eq!(
            entries[0].hash,
            "1111111111111111111111111111111111111111"
        );
        assert_eq!(entries[0].short_hash, "1111111");
        assert_eq!(entries[0].branch, "feat/m2");
        assert_eq!(entries[0].message, "暂存局部调整");
        assert_eq!(entries[0].created_at, 1760000200);

        assert_eq!(entries[1].index, 1);
        assert_eq!(entries[1].short_hash, "2222222");
        assert_eq!(entries[1].branch, "main");
        assert_eq!(entries[1].message, "e9e6fd3 init repo");
    }

    #[tokio::test]
    async fn stash_restore_and_diff_use_literal_filenames() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let root = dir.path();
        for file in ["[a].txt", "a.txt"] {
            std::fs::write(root.join(file), "initial\n").unwrap();
        }
        git.stage_paths(root, &[]).await.unwrap();
        git.commit(root, "initial").await.unwrap();
        std::fs::write(root.join("[a].txt"), "selected\n").unwrap();
        std::fs::write(root.join("a.txt"), "other\n").unwrap();
        git.stash_push(root, None, false, StashPushMode::All, &[]).await.unwrap();

        std::fs::write(root.join("a.txt"), "unsaved\n").unwrap();
        git.stash_restore_file(root, "stash@{0}", "[a].txt", false).await.unwrap();
        assert_eq!(std::fs::read_to_string(root.join("[a].txt")).unwrap(), "selected\n");
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "unsaved\n");
        let diff = git.stash_diff_file(root, "stash@{0}", "[a].txt", false, None).await.unwrap();
        assert_eq!((diff.additions, diff.deletions), (1, 1));
    }

    #[tokio::test]
    async fn single_file_restore_never_checks_out_a_source_directory() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join("entry"), "initial").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        git.commit(root, "init").await.unwrap();
        std::fs::remove_file(root.join("entry")).unwrap();
        std::fs::create_dir(root.join("entry")).unwrap();
        std::fs::write(root.join("entry/child"), "new").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        git.stash_push(root, None, false, StashPushMode::All, &[]).await.unwrap();
        assert!(git.stash_restore_file(root, "stash@{0}", "entry", false).await.is_err());
        let hash = git.stash_list(root).await.unwrap()[0].hash.clone();
        assert!(git.restore_file_from_commit(root, &hash, "entry").await.is_err());
        assert_eq!(std::fs::read_to_string(root.join("entry")).unwrap(), "initial");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn restore_untracked_stash_preserves_modes_line_endings_and_the_index() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join(".gitattributes"), "note text eol=crlf\n").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        git.commit(root, "init").await.unwrap();
        symlink("note", root.join("link")).unwrap();
        std::fs::write(root.join("note"), "line\r\n").unwrap();
        std::fs::create_dir(root.join("sub")).unwrap();
        let script = root.join("sub/run");
        std::fs::write(&script, "script\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        git.stash_push(root, None, true, StashPushMode::All, &[]).await.unwrap();

        std::fs::write(root.join("note"), "staged\r\n").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        std::fs::write(root.join("sub"), "keep").unwrap();
        assert!(git.stash_restore_file(root, "stash@{0}", "sub/run", true).await.is_err());
        assert_eq!(std::fs::read_to_string(root.join("sub")).unwrap(), "keep");
        std::fs::remove_file(root.join("sub")).unwrap();
        for path in ["note", "link", "sub/run"] {
            git.stash_restore_file(root, "stash@{0}", path, true).await.unwrap();
        }
        assert_eq!(git.read_blob(root, "note", &BlobSource::Index).await.unwrap(), b"staged\n");
        assert_eq!(std::fs::read(root.join("note")).unwrap(), b"line\r\n");
        assert_eq!(std::fs::read_link(root.join("link")).unwrap(), Path::new("note"));
        assert_ne!(script.metadata().unwrap().permissions().mode() & 0o111, 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stash_restore_does_not_follow_symlink_destinations() {
        use std::os::unix::fs::symlink;

        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let root = dir.path();
        std::fs::write(root.join("deleted"), "original\n").unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        git.commit(root, "initial").await.unwrap();
        std::fs::remove_file(root.join("deleted")).unwrap();
        std::fs::write(root.join("new"), "stashed\n").unwrap();
        git.stash_push(root, None, true, StashPushMode::All, &[]).await.unwrap();

        std::fs::remove_file(root.join("deleted")).unwrap();
        std::fs::write(root.join("other"), "unsaved\n").unwrap();
        symlink("other", root.join("deleted")).unwrap();
        git.stash_restore_file(root, "stash@{0}", "deleted", false)
            .await
            .unwrap();
        assert!(!root.join("deleted").is_symlink());

        symlink("other", root.join("new")).unwrap();
        assert!(git.stash_restore_file(root, "stash@{0}", "new", true).await.is_err());
        assert_eq!(std::fs::read_to_string(root.join("other")).unwrap(), "unsaved\n");
    }

    #[tokio::test]
    async fn full_stash_modes_inspect_restore_branch_conflict_and_clear() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);

        std::fs::write(dir.path().join("tracked.txt"), "line1\nline2\n").unwrap();
        std::fs::write(dir.path().join("remove_me.txt"), "bye\n").unwrap();
        std::fs::write(
            dir.path().join("rename_old.txt"),
            "alpha\nbeta\ngamma\ndelta\nepsilon\n",
        )
        .unwrap();
        std::fs::write(dir.path().join("icon.png"), [0x89, 0x50, 0x4E, 0x47, 0x01]).unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "chore: initial").await.unwrap();

        // 1. StashPushMode::Staged 仅储藏已暂存更改，保留未暂存与未跟踪文件
        std::fs::write(dir.path().join("staged_only.txt"), "s1\n").unwrap();
        git.stage_paths(dir.path(), &["staged_only.txt".into()])
            .await
            .unwrap();
        std::fs::write(dir.path().join("tracked.txt"), "line1\nline2\nunstaged\n").unwrap();
        std::fs::write(dir.path().join("untracked_keep.txt"), "keep\n").unwrap();

        git.stash_push(
            dir.path(),
            Some("staged only"),
            true,
            StashPushMode::Staged,
            &[],
        )
        .await
        .unwrap();
        assert!(!dir.path().join("staged_only.txt").exists());
        assert_eq!(
            std::fs::read_to_string(dir.path().join("tracked.txt")).unwrap(),
            "line1\nline2\nunstaged\n"
        );
        assert!(dir.path().join("untracked_keep.txt").exists());

        // 2. StashPushMode::KeepIndex 保留暂存区内容在索引中，同时储藏全部更改
        std::fs::write(dir.path().join("keep_idx.txt"), "idx\n").unwrap();
        git.stage_paths(dir.path(), &["keep_idx.txt".into()])
            .await
            .unwrap();
        git.stash_push(
            dir.path(),
            Some("keep index"),
            false,
            StashPushMode::KeepIndex,
            &[],
        )
        .await
        .unwrap();
        assert!(dir.path().join("keep_idx.txt").exists());
        assert!(dir.path().join("untracked_keep.txt").exists());
        // 清理工作区和暂存区以便测试后续场景
        git.unstage_paths(dir.path(), &[]).await.unwrap();
        std::fs::remove_file(dir.path().join("keep_idx.txt")).unwrap();
        std::fs::remove_file(dir.path().join("untracked_keep.txt")).unwrap();

        // 3. 单文件储藏（paths）
        std::fs::write(dir.path().join("tracked.txt"), "line1\nline2\nonly_tracked\n").unwrap();
        std::fs::write(dir.path().join("other.txt"), "stay\n").unwrap();
        git.stash_push(
            dir.path(),
            Some("single file"),
            true,
            StashPushMode::All,
            &["tracked.txt".into()],
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("tracked.txt")).unwrap(),
            "line1\nline2\n"
        );
        assert!(dir.path().join("other.txt").exists());
        std::fs::remove_file(dir.path().join("other.txt")).unwrap();

        // 4. 综合储藏（修改、重命名、删除、图片、未跟踪文本与子目录未跟踪图片）
        std::fs::write(dir.path().join("tracked.txt"), "line1\nline2\nmodified\n").unwrap();
        std::fs::remove_file(dir.path().join("remove_me.txt")).unwrap();
        std::fs::remove_file(dir.path().join("rename_old.txt")).unwrap();
        std::fs::write(
            dir.path().join("rename_new.txt"),
            "alpha\nbeta\ngamma\ndelta\nepsilon\nrenamed\n",
        )
        .unwrap();
        git.stage_paths(
            dir.path(),
            &["rename_old.txt".into(), "rename_new.txt".into()],
        )
        .await
        .unwrap();
        std::fs::write(dir.path().join("icon.png"), [0x89, 0x50, 0x4E, 0x47, 0x02, 0x03]).unwrap();
        std::fs::write(dir.path().join("notes.txt"), "brand new\n").unwrap();
        std::fs::create_dir_all(dir.path().join("assets")).unwrap();
        std::fs::write(dir.path().join("assets/new.png"), [0x89, 0x50, 0x4E, 0x47, 0x09]).unwrap();

        git.stash_push(
            dir.path(),
            Some("mixed stash"),
            true,
            StashPushMode::All,
            &[],
        )
        .await
        .unwrap();

        let stashes = git.stash_list(dir.path()).await.unwrap();
        assert_eq!(stashes.len(), 4);
        assert_eq!(stashes[0].message, "mixed stash");

        // 检查文件清单与增删统计（包含 ^3 未跟踪文件）
        let files = git.stash_files(dir.path(), "stash@{0}").await.unwrap();
        let tracked_mod = files.iter().find(|f| f.path == "tracked.txt").unwrap();
        assert_eq!(tracked_mod.status, "M");
        assert!(!tracked_mod.is_untracked);
        assert_eq!((tracked_mod.additions, tracked_mod.deletions), (Some(1), Some(0)));

        let renamed = files.iter().find(|f| f.path == "rename_new.txt").unwrap();
        assert_eq!(renamed.status, "R");
        assert_eq!(renamed.orig_path.as_deref(), Some("rename_old.txt"));

        let removed = files.iter().find(|f| f.path == "remove_me.txt").unwrap();
        assert_eq!(removed.status, "D");

        let untracked_notes = files.iter().find(|f| f.path == "notes.txt").unwrap();
        assert_eq!(untracked_notes.status, "?");
        assert!(untracked_notes.is_untracked);
        assert_eq!((untracked_notes.additions, untracked_notes.deletions), (Some(1), Some(0)));

        // 检查单文件 Diff（含 rename 与未跟踪）
        let mod_diff = git
            .stash_diff_file(dir.path(), "stash@{0}", "tracked.txt", false, None)
            .await
            .unwrap();
        assert_eq!(mod_diff.additions, 1);

        let rename_diff = git
            .stash_diff_file(
                dir.path(),
                "stash@{0}",
                "rename_new.txt",
                false,
                Some("rename_old.txt"),
            )
            .await
            .unwrap();
        assert_eq!(rename_diff.orig_path.as_deref(), Some("rename_old.txt"));
        assert_eq!(rename_diff.additions, 1);

        let untracked_diff = git
            .stash_diff_file(dir.path(), "stash@{0}", "notes.txt", true, None)
            .await
            .unwrap();
        assert!(untracked_diff.is_untracked);
        assert_eq!(untracked_diff.additions, 1);

        // 检查图片 Blob 读取（stash / stash-parent / stash-untracked）
        let before_png = git
            .read_blob(
                dir.path(),
                "icon.png",
                &BlobSource::StashParent("stash@{0}".into()),
            )
            .await
            .unwrap();
        assert_eq!(before_png, vec![0x89, 0x50, 0x4E, 0x47, 0x01]);
        let after_png = git
            .read_blob(dir.path(), "icon.png", &BlobSource::Stash("stash@{0}".into()))
            .await
            .unwrap();
        assert_eq!(after_png, vec![0x89, 0x50, 0x4E, 0x47, 0x02, 0x03]);
        let untracked_png = git
            .read_blob(
                dir.path(),
                "assets/new.png",
                &BlobSource::StashUntracked("stash@{0}".into()),
            )
            .await
            .unwrap();
        assert_eq!(untracked_png, vec![0x89, 0x50, 0x4E, 0x47, 0x09]);

        // 5. 单文件恢复（含未跟踪文件与删除文件）
        git.stash_restore_file(dir.path(), "stash@{0}", "notes.txt", true)
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("notes.txt")).unwrap(),
            "brand new\n"
        );
        git.stash_restore_file(dir.path(), "stash@{0}", "remove_me.txt", false)
            .await
            .unwrap();
        assert!(!dir.path().join("remove_me.txt").exists());

        // 清理工作区以便后续 pop / branch 测试
        std::fs::remove_file(dir.path().join("notes.txt")).unwrap();
        git.discard_paths(dir.path(), &["remove_me.txt".into()], &[])
            .await
            .unwrap();

        // 6. stash_branch：从 stash@{0} 创建并检出新分支
        git.stash_branch(dir.path(), "stash@{0}", "feat/from-stash")
            .await
            .unwrap();
        let branches = git.list_branches(dir.path()).await.unwrap();
        assert!(branches
            .iter()
            .any(|b| b.name == "feat/from-stash" && b.is_current));
        assert!(dir.path().join("notes.txt").exists());
        assert_eq!(git.stash_list(dir.path()).await.unwrap().len(), 3);

        // 重置回干净状态再测冲突场景
        git.unstage_paths(dir.path(), &[]).await.unwrap();
        git.discard_paths(
            dir.path(),
            &[
                "tracked.txt".into(),
                "remove_me.txt".into(),
                "rename_old.txt".into(),
                "icon.png".into(),
            ],
            &[
                "rename_new.txt".into(),
                "notes.txt".into(),
                "assets/new.png".into(),
            ],
        )
        .await
        .unwrap();

        // 7. Pop 冲突测试：制造冲突，断言 conflicts == true && dropped == false 且储藏仍保留
        std::fs::write(dir.path().join("tracked.txt"), "conflict-stash\n").unwrap();
        git.stash_push(dir.path(), Some("conflict"), false, StashPushMode::All, &[])
            .await
            .unwrap();
        std::fs::write(dir.path().join("tracked.txt"), "conflict-head\n").unwrap();
        git.stage_paths(dir.path(), &["tracked.txt".into()])
            .await
            .unwrap();
        git.commit(dir.path(), "feat: diverge tracked.txt")
            .await
            .unwrap();

        let pop_res = git.stash_pop(dir.path(), "stash@{0}", false).await.unwrap();
        assert!(pop_res.conflicts);
        assert!(!pop_res.dropped);
        assert_eq!(git.stash_list(dir.path()).await.unwrap().len(), 4);
        let conflict_status = git.status(dir.path()).await.unwrap();
        assert!(conflict_status
            .unstaged
            .iter()
            .any(|f| f.path == "tracked.txt" && f.status == "U"));

        // 解决冲突后验证 stash_clear 与安全拦截
        git.resolve_conflict(dir.path(), "tracked.txt", ConflictResolution::Theirs)
            .await
            .unwrap();
        git.commit(dir.path(), "chore: resolve").await.unwrap();
        git.stash_clear(dir.path()).await.unwrap();
        assert!(git.stash_list(dir.path()).await.unwrap().is_empty());

        assert!(git
            .stash_diff_file(dir.path(), "stash@{0}", "../escape.txt", false, None)
            .await
            .is_err());
        assert!(git
            .stash_restore_file(dir.path(), "stash@{bad}", "tracked.txt", false)
            .await
            .is_err());
        assert!(git
            .stash_branch(dir.path(), "stash@{0}", "--bad-branch")
            .await
            .is_err());
    }
}
