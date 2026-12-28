use std::path::{Component, Path};

use serde::Serialize;

use crate::git::log::validate_commit_hash;
use crate::git::{extract_git_failure_detail, GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};
use crate::i18n::{pick, AppLocale};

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

impl GitService {
    /// 读取指定范围（单文件/工作区/暂存区/全部改动/历史提交）的原始统一 Diff 或格式补丁文本。
    pub async fn get_raw_diff(
        &self,
        repo_path: &Path,
        scope: &str,
        file_path: Option<&str>,
        hash: Option<&str>,
    ) -> Result<String, String> {
        let bytes = self
            .raw_diff_bytes(repo_path, scope, file_path, hash)
            .await?;
        String::from_utf8(bytes).map_err(|_| {
            pick(
                self.locale.current(),
                "差异包含非 UTF-8 内容，无法复制为文本",
                "Diff contains non-UTF-8 data and cannot be copied as text",
            )
            .to_string()
        })
    }

    // 导出保留补丁原始字节，仅在复制到剪贴板时转换为文本。
    async fn raw_diff_bytes(
        &self,
        repo_path: &Path,
        scope: &str,
        file_path: Option<&str>,
        hash: Option<&str>,
    ) -> Result<Vec<u8>, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let parsed_scope = RawDiffScope::parse(scope).ok_or_else(|| {
            pick(locale, "不支持的 Diff 导出范围", "Unsupported diff scope").to_string()
        })?;

        let raw = match parsed_scope {
            RawDiffScope::WorkingFile | RawDiffScope::StagedFile => {
                let rel = file_path.filter(|s| !s.is_empty()).ok_or_else(|| {
                    pick(locale, "文件路径不能为空", "File path cannot be empty").to_string()
                })?;
                self.validate_repo_relative_path(rel)?;
                let staged = parsed_scope == RawDiffScope::StagedFile;
                let untracked = !staged
                    && self
                        .run_git_raw_no_locks(
                            Some(repo_path),
                            &["--literal-pathspecs", "ls-files", "-z", "--", rel],
                            GIT_PROBE_TIMEOUT,
                        )
                        .await?
                        .is_empty();
                if untracked {
                    self.check_file_restore_target(repo_path, rel)?;
                    let abs = repo_path.join(rel);
                    let meta = abs.symlink_metadata().map_err(|err| match locale {
                        AppLocale::ZhCn => format!("读取文件信息失败: {err}"),
                        AppLocale::En => format!("Failed to inspect file: {err}"),
                    })?;
                    if meta.len() > MAX_PATCH_BYTES as u64 {
                        return Err(pick(
                            locale,
                            "差异内容超过 4 MB 限制，无法生成补丁",
                            "Diff exceeds 4 MB limit",
                        )
                        .to_string());
                    }
                    let read_error = |err| match locale {
                        AppLocale::ZhCn => format!("读取文件内容失败: {err}"),
                        AppLocale::En => format!("Failed to read file contents: {err}"),
                    };
                    let (bytes, mode) = if meta.is_symlink() {
                        let link = std::fs::read_link(&abs).map_err(read_error)?;
                        (link.into_os_string().into_encoded_bytes(), "120000")
                    } else if meta.is_file() {
                        #[cfg(unix)]
                        let executable = {
                            use std::os::unix::fs::PermissionsExt;
                            meta.permissions().mode() & 0o100 != 0
                        };
                        #[cfg(not(unix))]
                        let executable = false;
                        let mode = if executable { "100755" } else { "100644" };
                        (std::fs::read(&abs).map_err(read_error)?, mode)
                    } else {
                        return Err(
                            pick(locale, "目标不是普通文件", "Not a regular file").to_string()
                        );
                    };
                    build_untracked_patch_bytes(&bytes, rel, mode).ok_or_else(|| {
                        pick(
                            locale,
                            "二进制或超大未跟踪文件无法生成文本补丁",
                            "Cannot build text patch for binary or oversized untracked file",
                        )
                        .to_string()
                    })?
                } else {
                    let mut args =
                        vec!["--literal-pathspecs", "diff", "--no-ext-diff", "--no-color"];
                    if staged {
                        args.push("--cached");
                    }
                    args.extend(["--", rel]);
                    self.run_git_raw_no_locks(Some(repo_path), &args, GIT_IO_TIMEOUT)
                        .await?
                }
            }
            RawDiffScope::WorkingAll | RawDiffScope::StagedAll | RawDiffScope::AllChanges => {
                let against_head = parsed_scope == RawDiffScope::AllChanges
                    && self
                        .run_git_raw_no_locks(
                            Some(repo_path),
                            &["rev-parse", "--verify", "--quiet", "HEAD"],
                            GIT_PROBE_TIMEOUT,
                        )
                        .await
                        .is_ok();
                let args: &[&str] = if parsed_scope == RawDiffScope::WorkingAll {
                    &["diff", "--no-ext-diff", "--no-color"]
                } else if against_head {
                    &["diff", "HEAD", "--no-ext-diff", "--no-color"]
                } else {
                    &["diff", "--cached", "--no-ext-diff", "--no-color"]
                };
                self.run_git_raw_no_locks(Some(repo_path), args, GIT_IO_TIMEOUT)
                    .await?
            }
            RawDiffScope::Commit => {
                let raw_hash = hash
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        pick(locale, "无效的提交哈希", "Invalid commit hash").to_string()
                    })?;
                if !validate_commit_hash(raw_hash) {
                    return Err(pick(locale, "无效的提交哈希", "Invalid commit hash").to_string());
                }
                // format-patch 会跳过合并提交，禁止继续遍历到父提交，改用下方首父差异。
                let formatted = self
                    .run_git_raw_no_locks(
                        Some(repo_path),
                        &["format-patch", "-1", "--no-walk", "--stdout", raw_hash],
                        GIT_IO_TIMEOUT,
                    )
                    .await
                    .unwrap_or_default();
                if !formatted.trim_ascii().is_empty() {
                    formatted
                } else {
                    self.run_git_raw_no_locks(
                        Some(repo_path),
                        &[
                            "-c",
                            "log.diffMerges=separate",
                            "show",
                            "-m",
                            "--first-parent",
                            "--no-ext-diff",
                            "--no-color",
                            raw_hash,
                        ],
                        GIT_IO_TIMEOUT,
                    )
                    .await?
                }
            }
        };

        if raw.len() > MAX_PATCH_BYTES {
            return Err(pick(
                locale,
                "差异内容超过 4 MB 限制，已跳过导出",
                "Diff exceeds 4 MB limit",
            )
            .to_string());
        }
        if raw.trim_ascii().is_empty() {
            return Err(pick(
                locale,
                "当前范围没有可复制或导出的文本差异（未跟踪或二进制文件请先暂存或单独处理）",
                "No text diff available for the selected scope",
            )
            .to_string());
        }

        Ok(raw)
    }

    /// 将指定范围差异导出为本地 `.patch` 文件。
    pub async fn export_patch(
        &self,
        repo_path: &Path,
        output_path: &str,
        scope: &str,
        file_path: Option<&str>,
        hash: Option<&str>,
    ) -> Result<PatchExportResult, String> {
        let locale = self.locale.current();
        let trimmed_out = output_path.trim();
        if trimmed_out.is_empty() {
            return Err(pick(locale, "导出路径不能为空", "Output path cannot be empty").to_string());
        }
        let target = Path::new(trimmed_out);
        if target
            .components()
            .any(|c| matches!(c, Component::Normal(seg) if seg == ".git"))
        {
            return Err(pick(
                locale,
                "禁止写入仓库 .git 元数据目录",
                "Writing into .git metadata directory is forbidden",
            )
            .to_string());
        }

        let patch = self.raw_diff_bytes(repo_path, scope, file_path, hash).await?;
        let byte_size = patch.len();
        tokio::fs::write(target, patch)
            .await
            .map_err(|err| match locale {
                AppLocale::ZhCn => format!("写入补丁文件失败: {err}"),
                AppLocale::En => format!("Failed to write patch file: {err}"),
            })?;

        Ok(PatchExportResult {
            output_path: target.to_string_lossy().into_owned(),
            byte_size,
        })
    }

    /// 预检本地 `.patch` / `.diff` 文件：统计影响文件列表并校验是否可干净应用。
    pub async fn preview_apply_patch(
        &self,
        repo_path: &Path,
        patch_path: &str,
    ) -> Result<PatchPreviewResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = patch_path.trim();
        if trimmed.is_empty() {
            return Err(pick(locale, "请选择补丁文件", "Please select a patch file").to_string());
        }
        let patch_file = Path::new(trimmed);
        let meta = std::fs::metadata(patch_file).map_err(|err| match locale {
            AppLocale::ZhCn => format!("无法读取补丁文件: {err}"),
            AppLocale::En => format!("Failed to access patch file: {err}"),
        })?;
        if !meta.is_file() {
            return Err(pick(locale, "请选择普通补丁文件", "Selected path is not a file").to_string());
        }
        let byte_size = meta.len() as usize;
        if byte_size == 0 {
            return Err(pick(locale, "补丁文件内容为空", "Patch file is empty").to_string());
        }
        if byte_size > MAX_IMPORT_PATCH_BYTES {
            return Err(pick(
                locale,
                "补丁文件超过 10 MB 限制",
                "Patch file exceeds 10 MB limit",
            )
            .to_string());
        }

        let raw_bytes = tokio::fs::read(patch_file).await.map_err(|err| match locale {
            AppLocale::ZhCn => format!("读取补丁文件失败: {err}"),
            AppLocale::En => format!("Failed to read patch file: {err}"),
        })?;
        let is_mailbox_patch = detect_mailbox_patch(&raw_bytes);

        let numstat_args = ["apply", "--numstat", "-z", "--", trimmed];
        let check_args = ["apply", "--check", "--", trimmed];
        let (numstat_res, check_res) = tokio::join!(
            self.run_git_raw_no_locks(Some(repo_path), &numstat_args, GIT_IO_TIMEOUT),
            self.run_git_output_inner(Some(repo_path), true, &check_args, None, GIT_IO_TIMEOUT),
        );

        let files = numstat_res
            .ok()
            .map(|b| parse_apply_numstat_z(&b))
            .unwrap_or_default();

        let (can_apply_cleanly, check_error) = match check_res {
            Ok(out) if out.status.success() => (true, None),
            Ok(out) => {
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                let fallback = String::from_utf8_lossy(&out.stdout).trim().to_string();
                let msg = if !err.is_empty() { err } else { fallback };
                (false, if msg.is_empty() { None } else { Some(msg) })
            }
            Err(err) => (false, Some(err)),
        };

        Ok(PatchPreviewResult {
            patch_path: patch_file.to_string_lossy().into_owned(),
            byte_size,
            is_mailbox_patch,
            can_apply_cleanly,
            check_error,
            files,
        })
    }

    /// 将本地 `.patch` / `.diff` 文件应用至当前工作区（支持 `--3way` 容错与 `--reverse` 撤回）。
    pub async fn apply_patch(
        &self,
        repo_path: &Path,
        patch_path: &str,
        three_way: bool,
        reverse: bool,
    ) -> Result<PatchApplyResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = patch_path.trim();
        if trimmed.is_empty() {
            return Err(pick(locale, "请选择补丁文件", "Please select a patch file").to_string());
        }
        let meta = std::fs::metadata(trimmed).map_err(|err| match locale {
            AppLocale::ZhCn => format!("无法读取补丁文件: {err}"),
            AppLocale::En => format!("Failed to access patch file: {err}"),
        })?;
        if !meta.is_file() || meta.len() as usize > MAX_IMPORT_PATCH_BYTES {
            return Err(pick(
                locale,
                "补丁文件无效或超过 10 MB 限制",
                "Patch file is invalid or exceeds 10 MB limit",
            )
            .to_string());
        }

        let mut args = vec!["apply"];
        if three_way {
            args.push("--3way");
        }
        if reverse {
            args.push("--reverse");
        }
        args.push("--");
        args.push(trimmed);

        let output = self
            .run_git_output_inner(Some(repo_path), false, &args, None, GIT_IO_TIMEOUT)
            .await?;

        if output.status.success() {
            let summary = if reverse {
                pick(locale, "已反向撤回补丁变更", "Reversed patch changes").to_string()
            } else {
                pick(locale, "已将补丁应用到工作区", "Applied patch to working tree").to_string()
            };
            return Ok(PatchApplyResult {
                applied: true,
                has_conflicts: false,
                summary,
            });
        }

        if three_way {
            let has_conflict_hint = String::from_utf8_lossy(&output.stderr)
                .to_ascii_lowercase()
                .contains("with conflicts");
            let has_unmerged = self
                .status(repo_path)
                .await
                .map(|s| s.unstaged.iter().any(|f| f.status == "U"))
                .unwrap_or(false);
            if has_conflict_hint || has_unmerged {
                return Ok(PatchApplyResult {
                    applied: true,
                    has_conflicts: true,
                    summary: pick(
                        locale,
                        "补丁已应用，但部分文件存在冲突，请在工作区解决冲突",
                        "Patch applied with conflicts; resolve conflicts in Changes",
                    )
                    .to_string(),
                });
            }
        }

        Err(extract_git_failure_detail(
            &output.stderr,
            &output.stdout,
            pick(locale, "应用补丁失败", "Failed to apply patch"),
        ))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::git::tests::{fixture_git, init_temp_repo};
    use crate::i18n::{AppLocale, LocaleState};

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

    #[tokio::test]
    async fn commit_patch_uses_first_parent_for_merges_and_mailbox_for_normal_commits() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        fixture_git(root, &["commit", "--allow-empty", "-m", "base"]);
        fixture_git(root, &["switch", "-c", "topic"]);
        std::fs::write(root.join("topic.txt"), "from topic\n").unwrap();
        fixture_git(root, &["add", "topic.txt"]);
        fixture_git(root, &["commit", "-m", "topic change"]);
        fixture_git(root, &["switch", "main"]);
        std::fs::write(root.join("main.txt"), "from main\n").unwrap();
        fixture_git(root, &["add", "main.txt"]);
        fixture_git(root, &["commit", "-m", "main change"]);
        let ordinary = fixture_git(root, &["rev-parse", "HEAD"]);
        fixture_git(root, &["merge", "--no-ff", "topic", "-m", "merge topic"]);
        let merge = fixture_git(root, &["rev-parse", "HEAD"]);

        let normal = git
            .get_raw_diff(root, "commit", None, Some(&ordinary))
            .await
            .unwrap();
        assert!(detect_mailbox_patch(normal.as_bytes()));
        assert!(normal.contains(&ordinary));
        assert!(normal.contains("diff --git a/main.txt b/main.txt"));

        fixture_git(root, &["config", "log.diffMerges", "combined"]);
        let patch = git
            .get_raw_diff(root, "commit", None, Some(&merge))
            .await
            .unwrap();
        assert!(!detect_mailbox_patch(patch.as_bytes()));
        assert!(patch.contains(&merge));
        assert!(patch.contains("diff --git a/topic.txt b/topic.txt"));
        assert!(!patch.contains("diff --git a/main.txt b/main.txt"));
        let files = git.commit_files(root, &merge).await.unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "topic.txt");
        assert_eq!(files[0].additions, Some(1));
        let diff = git.commit_diff_file(root, &merge, "topic.txt").await.unwrap();
        assert_eq!(diff.additions, 1);
    }

    #[tokio::test]
    async fn patch_export_preserves_non_utf8_bytes_and_copy_rejects_lossy_text() {
        let dir = init_temp_repo();
        let root = dir.path();
        let dest = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let patch = dest.path().join("change.patch");
        let raw = b"\xd6\xd0\xce\xc4";
        std::fs::write(root.join("note"), raw).unwrap();

        for scope in ["working-file", "staged-file", "staged-all"] {
            if scope == "staged-file" {
                git.stage_paths(root, &[]).await.unwrap();
            }
            let file = (scope != "staged-all").then_some("note");
            let exported = git
                .export_patch(root, patch.to_str().unwrap(), scope, file, None)
                .await
                .unwrap();
            assert_eq!(exported.byte_size, std::fs::read(&patch).unwrap().len());
            git.apply_patch(dest.path(), patch.to_str().unwrap(), false, false)
                .await
                .unwrap();
            assert_eq!(std::fs::read(dest.path().join("note")).unwrap(), raw);
            std::fs::remove_file(dest.path().join("note")).unwrap();
            assert!(git
                .get_raw_diff(root, scope, file, None)
                .await
                .unwrap_err()
                .contains("UTF-8"));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn untracked_patch_preserves_symlinks_and_executable_files() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let dir = init_temp_repo();
        let root = dir.path();
        let dest = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join("target"), "private contents").unwrap();
        symlink("target", root.join("link")).unwrap();
        symlink("missing", root.join("broken")).unwrap();
        std::fs::write(root.join("run"), "echo test\r\n").unwrap();
        std::fs::set_permissions(root.join("run"), std::fs::Permissions::from_mode(0o755)).unwrap();
        for path in ["link", "broken", "run"] {
            let patch = git
                .get_raw_diff(root, "working-file", Some(path), None)
                .await
                .unwrap();
            assert!(!patch.contains("private contents"));
            git.run_git_raw(
                Some(dest.path()),
                &["apply", "-"],
                Some(patch.as_bytes()),
                GIT_IO_TIMEOUT,
            )
            .await
            .unwrap();
        }
        assert_eq!(
            std::fs::read_link(dest.path().join("link")).unwrap(),
            Path::new("target")
        );
        assert_eq!(
            std::fs::read_link(dest.path().join("broken")).unwrap(),
            Path::new("missing")
        );
        let script = dest.path().join("run");
        assert_ne!(script.metadata().unwrap().permissions().mode() & 0o111, 0);
        assert_eq!(std::fs::read(script).unwrap(), b"echo test\r\n");
    }

    #[tokio::test]
    async fn untracked_patch_roundtrip_preserves_empty_files_and_line_endings() {
        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        for (name, content) in [
            ("crlf.txt", "a\r\nb\r\n"),
            ("empty.txt", ""),
            (" no-eol.txt", "a\nb\r"),
            #[cfg(unix)]
            ("tab\tline\nfile.txt", "test"),
        ] {
            let path = root.join(name);
            std::fs::write(&path, content).unwrap();
            let raw = git.get_raw_diff(root, "working-file", Some(name), None).await.unwrap();
            if content.is_empty() {
                assert!(!raw.contains("@@"));
            }
            std::fs::remove_file(&path).unwrap();
            git.run_git_raw(Some(root), &["apply", "-"], Some(raw.as_bytes()), GIT_IO_TIMEOUT)
                .await
                .unwrap();
            assert_eq!(std::fs::read_to_string(&path).unwrap(), content);
        }
    }

    #[tokio::test]
    async fn patch_export_preview_and_apply_roundtrip() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        std::fs::write(dir.path().join("demo.txt"), "one\ntwo\n").unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "chore: init").await.unwrap();

        std::fs::write(dir.path().join("demo.txt"), "one\ntwo-edited\n").unwrap();
        let patch_path = dir.path().join("change.patch");
        let patch_path_str = patch_path.to_string_lossy().into_owned();

        let exported = git
            .export_patch(dir.path(), &patch_path_str, "working-file", Some("demo.txt"), None)
            .await
            .unwrap();
        assert!(exported.byte_size > 0);
        assert!(patch_path.exists());

        git.discard_paths(dir.path(), &["demo.txt".to_string()], &[])
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join("demo.txt")).unwrap(),
            "one\ntwo\n"
        );

        let preview = git
            .preview_apply_patch(dir.path(), &patch_path_str)
            .await
            .unwrap();
        assert!(preview.can_apply_cleanly);
        assert!(!preview.is_mailbox_patch);
        assert_eq!(preview.files.len(), 1);
        assert_eq!(preview.files[0].path, "demo.txt");

        let applied = git
            .apply_patch(dir.path(), &patch_path_str, false, false)
            .await
            .unwrap();
        assert!(applied.applied);
        assert!(!applied.has_conflicts);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("demo.txt")).unwrap(),
            "one\ntwo-edited\n"
        );
    }
}
