pub mod diff;
pub mod status;

use std::env;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::timeout;

use crate::i18n::{pick, AppLocale, LocaleState};
use diff::{
    build_hunk_patch, build_untracked_file_diff, parse_unified_diff, FileDiff, MAX_DIFF_BYTES,
};
use status::{parse_porcelain_v2_z, RepoStatus};

const GIT_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const GIT_IO_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitEnvironment {
    pub available: bool,
    pub version: Option<String>,
    pub executable_path: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoInspection {
    pub root_path: String,
    pub name: String,
    pub head_label: String,
    pub is_detached: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    pub hash: String,
    pub branch: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HunkAction {
    Stage,
    Unstage,
    Discard,
}

impl HunkAction {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "stage" => Some(Self::Stage),
            "unstage" => Some(Self::Unstage),
            "discard" => Some(Self::Discard),
            _ => None,
        }
    }
}

pub struct GitService {
    locale: Arc<LocaleState>,
}

impl GitService {
    pub fn with_locale(locale: Arc<LocaleState>) -> Self {
        Self { locale }
    }

    pub async fn check_environment(&self) -> GitEnvironment {
        let locale = self.locale.current();
        let executable_path = find_git_executable();

        match self.run_git(None, &["--version"], GIT_PROBE_TIMEOUT).await {
            Ok(stdout) => {
                let raw = stdout.trim();
                let version = raw
                    .strip_prefix("git version ")
                    .unwrap_or(raw)
                    .trim()
                    .to_string();
                let message = match locale {
                    AppLocale::ZhCn => format!("本机 Git 已就绪（{version}）"),
                    AppLocale::En => format!("Local Git ready ({version})"),
                };
                GitEnvironment {
                    available: true,
                    version: Some(version),
                    executable_path,
                    message,
                }
            }
            Err(err) => GitEnvironment {
                available: false,
                version: None,
                executable_path,
                message: err,
            },
        }
    }

    pub async fn inspect_repo(&self, path: &Path) -> Result<RepoInspection, String> {
        let locale = self.locale.current();
        if !path.exists() {
            return Err(pick(
                locale,
                "目标目录不存在，请重新选择",
                "Target directory does not exist",
            )
            .to_string());
        }
        if !path.is_dir() {
            return Err(pick(
                locale,
                "请选择一个目录而不是单个文件",
                "Please select a directory rather than a file",
            )
            .to_string());
        }

        let toplevel = self
            .run_git(
                Some(path),
                &["rev-parse", "--show-toplevel"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .map_err(|err| {
                let lower = err.to_ascii_lowercase();
                if lower.contains("not a git repository") {
                    pick(
                        locale,
                        "所选目录不是有效的 Git 仓库",
                        "Selected directory is not a Git repository",
                    )
                    .to_string()
                } else {
                    err
                }
            })?;

        let raw_root = PathBuf::from(toplevel.trim());
        let root = std::fs::canonicalize(&raw_root).unwrap_or(raw_root);
        let root_path = root.to_string_lossy().into_owned();
        let name = root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| root_path.clone());

        let (head_label, is_detached) = self.resolve_head_label(&root).await;

        Ok(RepoInspection {
            root_path,
            name,
            head_label,
            is_detached,
        })
    }

    pub async fn status(&self, repo_path: &Path) -> Result<RepoStatus, String> {
        self.ensure_repo_dir(repo_path)?;
        let bytes = self
            .run_git_raw(
                Some(repo_path),
                &["status", "--porcelain=v2", "--branch", "-z", "-uall"],
                None,
                GIT_IO_TIMEOUT,
            )
            .await?;

        let mut status = parse_porcelain_v2_z(&bytes);
        if status.is_detached && status.branch.is_empty() {
            if let Ok(hash) = self
                .run_git(
                    Some(repo_path),
                    &["rev-parse", "--short", "HEAD"],
                    GIT_PROBE_TIMEOUT,
                )
                .await
            {
                let trimmed = hash.trim();
                if !trimmed.is_empty() {
                    status.branch = trimmed.to_string();
                }
            }
        }
        if status.branch.is_empty() {
            status.branch = "HEAD".to_string();
        }
        Ok(status)
    }

    pub async fn diff_file(
        &self,
        repo_path: &Path,
        file_path: &str,
        staged: bool,
        is_untracked: bool,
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
                    path: file_path.to_string(),
                    orig_path: None,
                    staged: false,
                    is_untracked: true,
                    is_binary: false,
                    too_large: true,
                    byte_size,
                    additions: 0,
                    deletions: 0,
                    file_header: String::new(),
                    hunks: Vec::new(),
                });
            }
            let bytes = std::fs::read(&target).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取文件内容失败: {err}"),
                AppLocale::En => format!("Failed to read file contents: {err}"),
            })?;
            return Ok(build_untracked_file_diff(&bytes, file_path));
        }

        let mut args = vec!["diff", "--no-ext-diff", "--no-color", "--unified=3"];
        if staged {
            args.push("--cached");
        }
        args.push("--");
        args.push(file_path);

        let raw_bytes = self
            .run_git_raw(Some(repo_path), &args, None, GIT_IO_TIMEOUT)
            .await?;
        let raw_text = String::from_utf8_lossy(&raw_bytes);
        Ok(parse_unified_diff(&raw_text, file_path, staged))
    }

    pub async fn stage_paths(&self, repo_path: &Path, paths: &[String]) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        let mut args: Vec<&str> = vec!["add", "-A"];
        if !paths.is_empty() {
            args.push("--");
            for path in paths {
                args.push(path.as_str());
            }
        }
        self.run_git_raw(Some(repo_path), &args, None, GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn unstage_paths(&self, repo_path: &Path, paths: &[String]) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        let has_head = self
            .run_git_raw(
                Some(repo_path),
                &["rev-parse", "--verify", "--quiet", "HEAD"],
                None,
                GIT_PROBE_TIMEOUT,
            )
            .await
            .is_ok();

        let mut args: Vec<&str> = if has_head {
            vec!["reset", "-q", "HEAD"]
        } else {
            vec!["rm", "--cached", "-r", "-f", "--ignore-unmatch"]
        };

        if paths.is_empty() {
            if !has_head {
                args.push(".");
            }
        } else {
            args.push("--");
            for path in paths {
                args.push(path.as_str());
            }
        }

        self.run_git_raw(Some(repo_path), &args, None, GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn discard_paths(
        &self,
        repo_path: &Path,
        tracked_paths: &[String],
        untracked_paths: &[String],
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        if !tracked_paths.is_empty() {
            let mut args: Vec<&str> = vec!["checkout", "--"];
            for path in tracked_paths {
                args.push(path.as_str());
            }
            self.run_git_raw(Some(repo_path), &args, None, GIT_IO_TIMEOUT)
                .await?;
        }

        for rel in untracked_paths {
            let target = self.resolve_safe_repo_subpath(repo_path, rel)?;
            if !target.exists() {
                continue;
            }
            let res = if target.is_dir() {
                std::fs::remove_dir_all(&target)
            } else {
                std::fs::remove_file(&target)
            };
            res.map_err(|err| match locale {
                AppLocale::ZhCn => format!("删除未跟踪文件失败: {err}"),
                AppLocale::En => format!("Failed to remove untracked path: {err}"),
            })?;
        }

        Ok(())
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
                "Hunk 补丁数据不完整，请刷新后重试",
                "Incomplete hunk patch data; please refresh and retry",
            )
            .to_string());
        }

        let patch = build_hunk_patch(file_header, hunk_raw_patch);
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

    pub async fn commit(&self, repo_path: &Path, message: &str) -> Result<CommitResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = message.trim();
        if trimmed.is_empty() {
            return Err(pick(
                locale,
                "提交说明不能为空",
                "Commit message cannot be empty",
            )
            .to_string());
        }

        self.run_git_raw(
            Some(repo_path),
            &["commit", "-F", "-"],
            Some(trimmed.as_bytes()),
            GIT_IO_TIMEOUT,
        )
        .await?;

        let hash = self
            .run_git(
                Some(repo_path),
                &["rev-parse", "--short", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|_| "HEAD".to_string());
        let (branch, _) = self.resolve_head_label(repo_path).await;

        Ok(CommitResult { hash, branch })
    }

    async fn resolve_head_label(&self, repo_root: &Path) -> (String, bool) {
        match self
            .run_git(
                Some(repo_root),
                &["symbolic-ref", "--short", "HEAD"],
                GIT_PROBE_TIMEOUT,
            )
            .await
        {
            Ok(branch) if !branch.trim().is_empty() => (branch.trim().to_string(), false),
            _ => match self
                .run_git(
                    Some(repo_root),
                    &["rev-parse", "--short", "HEAD"],
                    GIT_PROBE_TIMEOUT,
                )
                .await
            {
                Ok(hash) if !hash.trim().is_empty() => (hash.trim().to_string(), true),
                _ => ("HEAD".to_string(), false),
            },
        }
    }

    fn ensure_repo_dir(&self, repo_path: &Path) -> Result<(), String> {
        let locale = self.locale.current();
        if !repo_path.exists() || !repo_path.is_dir() {
            return Err(pick(
                locale,
                "仓库目录不存在或不可访问",
                "Repository directory does not exist or is inaccessible",
            )
            .to_string());
        }
        Ok(())
    }

    fn resolve_safe_repo_subpath(
        &self,
        repo_path: &Path,
        rel_path: &str,
    ) -> Result<PathBuf, String> {
        let locale = self.locale.current();
        let rel = Path::new(rel_path);
        if rel_path.trim().is_empty() || rel.is_absolute() {
            return Err(pick(
                locale,
                "非法的文件相对路径",
                "Invalid relative file path",
            )
            .to_string());
        }

        for comp in rel.components() {
            match comp {
                Component::Normal(seg) => {
                    if seg == ".git" {
                        return Err(pick(
                            locale,
                            "拒绝访问仓库元数据目录",
                            "Access to .git directory is forbidden",
                        )
                        .to_string());
                    }
                }
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(pick(
                        locale,
                        "不允许跨出仓库目录的路径",
                        "Path traversal outside repository root is forbidden",
                    )
                    .to_string());
                }
            }
        }

        let canonical_root = std::fs::canonicalize(repo_path).map_err(|err| match locale {
            AppLocale::ZhCn => format!("解析仓库路径失败: {err}"),
            AppLocale::En => format!("Failed to canonicalize repository path: {err}"),
        })?;
        let joined = canonical_root.join(rel);

        if joined.exists() {
            let canonical_target = std::fs::canonicalize(&joined).map_err(|err| match locale {
                AppLocale::ZhCn => format!("解析目标路径失败: {err}"),
                AppLocale::En => format!("Failed to canonicalize target path: {err}"),
            })?;
            if !canonical_target.starts_with(&canonical_root) {
                return Err(pick(
                    locale,
                    "目标路径超出仓库根目录范围",
                    "Target path escapes repository root",
                )
                .to_string());
            }
            return Ok(canonical_target);
        }

        Ok(joined)
    }

    async fn run_git(
        &self,
        cwd: Option<&Path>,
        args: &[&str],
        limit: Duration,
    ) -> Result<String, String> {
        let bytes = self.run_git_raw(cwd, args, None, limit).await?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    async fn run_git_raw(
        &self,
        cwd: Option<&Path>,
        args: &[&str],
        stdin_bytes: Option<&[u8]>,
        limit: Duration,
    ) -> Result<Vec<u8>, String> {
        let locale = self.locale.current();
        let mut cmd = Command::new("git");
        cmd.arg("-c").arg("core.quotepath=false");
        cmd.args(args);
        cmd.env("GIT_TERMINAL_PROMPT", "0");
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());
        if stdin_bytes.is_some() {
            cmd.stdin(Stdio::piped());
        } else {
            cmd.stdin(Stdio::null());
        }
        if let Some(dir) = cwd {
            cmd.current_dir(dir);
        }

        let mut child = cmd.spawn().map_err(|err| {
            if err.kind() == std::io::ErrorKind::NotFound {
                pick(
                    locale,
                    "未在本机 PATH 中找到 git 可执行文件",
                    "git executable not found in PATH",
                )
                .to_string()
            } else {
                match locale {
                    AppLocale::ZhCn => format!("启动 git 失败: {err}"),
                    AppLocale::En => format!("Failed to spawn git: {err}"),
                }
            }
        })?;

        if let Some(payload) = stdin_bytes {
            if let Some(mut stdin) = child.stdin.take() {
                stdin.write_all(payload).await.map_err(|err| match locale {
                    AppLocale::ZhCn => format!("写入 Git 输入流失败: {err}"),
                    AppLocale::En => format!("Failed to write to git stdin: {err}"),
                })?;
            }
        }

        let output = timeout(limit, child.wait_with_output())
            .await
            .map_err(|_| {
                pick(
                    locale,
                    "执行 Git 命令超时，请稍后重试",
                    "Git command timed out",
                )
                .to_string()
            })?
            .map_err(|err| match locale {
                AppLocale::ZhCn => format!("等待 git 进程失败: {err}"),
                AppLocale::En => format!("Failed waiting on git process: {err}"),
            })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            return Err(if detail.is_empty() {
                pick(locale, "Git 命令执行失败", "Git command failed").to_string()
            } else {
                detail
            });
        }

        Ok(output.stdout)
    }
}

fn find_git_executable() -> Option<String> {
    let bin_name = if cfg!(windows) { "git.exe" } else { "git" };
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command as StdCommand;
    use tempfile::tempdir;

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

    #[tokio::test]
    async fn check_environment_detects_local_git() {
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);
        let env_info = git.check_environment().await;
        assert!(env_info.available, "expected local git to be available");
        assert!(env_info.version.is_some());
        assert!(env_info.executable_path.is_some());
    }

    #[tokio::test]
    async fn inspect_repo_handles_unborn_head_and_subdirectory() {
        let dir = tempdir().expect("create temp dir");
        let repo_root = dir.path().join("sample-repo");
        std::fs::create_dir_all(&repo_root).unwrap();

        let status = StdCommand::new("git")
            .args(["init", "-b", "main"])
            .current_dir(&repo_root)
            .status()
            .expect("run git init");
        assert!(status.success());

        let nested = repo_root.join("src").join("nested");
        std::fs::create_dir_all(&nested).unwrap();

        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);
        let inspection = git.inspect_repo(&nested).await.expect("inspect nested dir");

        let canonical_root = std::fs::canonicalize(&repo_root).unwrap();
        assert_eq!(
            inspection.root_path,
            canonical_root.to_string_lossy().as_ref()
        );
        assert_eq!(inspection.name, "sample-repo");
        assert_eq!(inspection.head_label, "main");
        assert!(!inspection.is_detached);
    }

    #[tokio::test]
    async fn inspect_repo_rejects_non_git_directory() {
        let dir = tempdir().expect("create temp dir");
        let locale = Arc::new(LocaleState::new(AppLocale::En));
        let git = GitService::with_locale(locale);

        let err = git.inspect_repo(dir.path()).await.unwrap_err();
        assert_eq!(err, "Selected directory is not a Git repository");
    }

    #[tokio::test]
    async fn unborn_head_stage_unstage_diff_and_commit_flow() {
        let dir = init_temp_repo();
        let file_rel = "笔记.txt";
        std::fs::write(dir.path().join(file_rel), "第一行\n第二行\n").unwrap();

        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        let s1 = git.status(dir.path()).await.unwrap();
        assert!(s1.is_initial_commit);
        assert_eq!(s1.staged.len(), 0);
        assert_eq!(s1.unstaged.len(), 1);
        assert_eq!(s1.unstaged[0].path, file_rel);
        assert_eq!(s1.unstaged[0].status, "?");

        let untracked_diff = git.diff_file(dir.path(), file_rel, false, true).await.unwrap();
        assert!(untracked_diff.is_untracked);
        assert_eq!(untracked_diff.additions, 2);

        git.stage_paths(dir.path(), &[file_rel.to_string()])
            .await
            .unwrap();
        let s2 = git.status(dir.path()).await.unwrap();
        assert_eq!(s2.staged.len(), 1);
        assert_eq!(s2.staged[0].status, "A");
        assert_eq!(s2.unstaged.len(), 0);

        let staged_diff = git.diff_file(dir.path(), file_rel, true, false).await.unwrap();
        assert!(staged_diff.staged);
        assert_eq!(staged_diff.additions, 2);

        git.unstage_paths(dir.path(), &[file_rel.to_string()])
            .await
            .unwrap();
        let s3 = git.status(dir.path()).await.unwrap();
        assert_eq!(s3.staged.len(), 0);
        assert_eq!(s3.unstaged.len(), 1);
        assert_eq!(s3.unstaged[0].status, "?");

        git.stage_paths(dir.path(), &[file_rel.to_string()])
            .await
            .unwrap();
        let commit_res = git
            .commit(dir.path(), "feat: 初始化中文笔记\n\n支持多行提交说明")
            .await
            .unwrap();
        assert!(!commit_res.hash.is_empty());
        assert_eq!(commit_res.branch, "main");

        let s4 = git.status(dir.path()).await.unwrap();
        assert!(!s4.is_initial_commit);
        assert!(s4.staged.is_empty());
        assert!(s4.unstaged.is_empty());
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
}
