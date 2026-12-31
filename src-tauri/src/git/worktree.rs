use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use serde::Serialize;

use crate::git::branch::{validate_branch_name, MergeResult, MergeStrategy};
use crate::git::{GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};
use crate::i18n::{pick, AppLocale};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    pub path: String,
    pub raw_path: String,
    pub name: String,
    pub agent: String,
    pub head: String,
    pub short_head: String,
    pub branch: Option<String>,
    pub is_main: bool,
    pub is_detached: bool,
    pub is_bare: bool,
    pub is_locked: bool,
    pub lock_reason: Option<String>,
    pub is_prunable: bool,
    pub prune_reason: Option<String>,
    pub exists: bool,
    pub change_count: u32,
    pub is_dirty: bool,
    pub ahead_of_main: u32,
    pub is_merged_into_main: bool,
    pub main_branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRemoveResult {
    pub worktree_removed: bool,
    pub branch_deleted: bool,
    pub branch_name: Option<String>,
    pub branch_delete_error: Option<String>,
    pub freed_cache_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeMergeCleanupResult {
    pub merge_result: MergeResult,
    pub main_branch: String,
    pub source_branch: String,
    pub worktree_removed: bool,
    pub branch_deleted: bool,
    pub branch_delete_error: Option<String>,
    pub freed_cache_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedWorktreeOutcome {
    pub main_wt: WorktreeInfo,
    pub source_wt: WorktreeInfo,
    pub main_branch: String,
    pub source_branch: String,
    pub merge_result: MergeResult,
}

/// 根据工作树路径特征识别来源（主工作树 / Codex / Antigravity / Claude Code / Cursor / 普通 Linked Worktree）。
pub fn detect_worktree_agent(path: &str, is_main: bool) -> String {
    if is_main {
        return "main".to_string();
    }
    let normalized = path.replace('\\', "/");
    if normalized.contains("/.codex/worktrees/") {
        return "codex".to_string();
    }
    if normalized.contains("/.gemini/antigravity/worktrees/") {
        return "antigravity".to_string();
    }
    if normalized.contains("/.claude/worktrees/") {
        return "claude".to_string();
    }
    if normalized.contains("/.cursor/worktrees/") {
        return "cursor".to_string();
    }
    "linked".to_string()
}

/// 生成易辨识的工作树短名：对于 `~/.codex/worktrees/<id>/<repo>` 返回会话 `<id>` 以防多个 Codex 副本重名。
pub fn derive_worktree_label(path: &str, agent: &str) -> String {
    let normalized = path.replace('\\', "/");
    let segments: Vec<&str> = normalized
        .split('/')
        .filter(|seg| !seg.is_empty())
        .collect();
    let Some(&last) = segments.last() else {
        return path.to_string();
    };

    if agent == "codex" && segments.len() >= 3 && segments[segments.len() - 3] == "worktrees" {
        let id = segments[segments.len() - 2];
        if !id.is_empty() {
            return id.to_string();
        }
    }

    last.to_string()
}

#[derive(Default)]
struct StanzaBuilder {
    raw_path: Option<String>,
    head: String,
    branch: Option<String>,
    is_detached: bool,
    is_bare: bool,
    is_locked: bool,
    lock_reason: Option<String>,
    is_prunable: bool,
    prune_reason: Option<String>,
}

impl StanzaBuilder {
    fn build(self, is_main: bool) -> Option<WorktreeInfo> {
        let raw_path = self.raw_path?;
        if raw_path.is_empty() {
            return None;
        }
        let agent = detect_worktree_agent(&raw_path, is_main);
        let name = derive_worktree_label(&raw_path, &agent);
        let short_head = if self.head.len() > 7 {
            self.head[..7].to_string()
        } else {
            self.head.clone()
        };

        Some(WorktreeInfo {
            path: raw_path.clone(),
            raw_path,
            name,
            agent,
            head: self.head,
            short_head,
            branch: self.branch,
            is_main,
            is_detached: self.is_detached,
            is_bare: self.is_bare,
            is_locked: self.is_locked,
            lock_reason: self.lock_reason,
            is_prunable: self.is_prunable,
            prune_reason: self.prune_reason,
            exists: true,
            change_count: 0,
            is_dirty: false,
            ahead_of_main: 0,
            is_merged_into_main: false,
            main_branch: None,
        })
    }
}

/// 解析 `git worktree list --porcelain -z` 的 NUL 分隔输出。
pub fn parse_worktree_list_porcelain_z(bytes: &[u8]) -> Vec<WorktreeInfo> {
    let mut worktrees = Vec::new();
    let mut current: Option<StanzaBuilder> = None;

    for raw_part in bytes.split(|&b| b == 0) {
        if raw_part.is_empty() {
            if let Some(stanza) = current.take() {
                if let Some(wt) = stanza.build(worktrees.is_empty()) {
                    worktrees.push(wt);
                }
            }
            continue;
        }

        let token = String::from_utf8_lossy(raw_part);
        let stanza = current.get_or_insert_with(StanzaBuilder::default);

        if let Some(path) = token.strip_prefix("worktree ") {
            stanza.raw_path = Some(path.to_string());
        } else if let Some(head) = token.strip_prefix("HEAD ") {
            stanza.head = head.trim().to_string();
        } else if let Some(branch_ref) = token.strip_prefix("branch ") {
            let short = branch_ref
                .trim()
                .strip_prefix("refs/heads/")
                .unwrap_or(branch_ref.trim())
                .to_string();
            if !short.is_empty() {
                stanza.branch = Some(short);
            }
        } else if token == "detached" {
            stanza.is_detached = true;
        } else if token == "bare" {
            stanza.is_bare = true;
        } else if token == "locked" {
            stanza.is_locked = true;
        } else if let Some(reason) = token.strip_prefix("locked ") {
            stanza.is_locked = true;
            let trimmed = reason.trim();
            if !trimmed.is_empty() {
                stanza.lock_reason = Some(trimmed.to_string());
            }
        } else if token == "prunable" {
            stanza.is_prunable = true;
        } else if let Some(reason) = token.strip_prefix("prunable ") {
            stanza.is_prunable = true;
            let trimmed = reason.trim();
            if !trimmed.is_empty() {
                stanza.prune_reason = Some(trimmed.to_string());
            }
        }
    }

    if let Some(stanza) = current.take() {
        if let Some(wt) = stanza.build(worktrees.is_empty()) {
            worktrees.push(wt);
        }
    }

    worktrees
}

/// 统计 `git status --porcelain=v1 -z -uall` 字节流中的有效变更条目数，正确跳过 `R`/`C` 附加的旧路径。
pub fn count_porcelain_v1_z_changes(bytes: &[u8]) -> u32 {
    let parts: Vec<&[u8]> = bytes.split(|&b| b == 0).collect();
    let mut count = 0u32;
    let mut i = 0;

    while i < parts.len() {
        let raw = parts[i];
        i += 1;
        if raw.is_empty() {
            continue;
        }
        count = count.saturating_add(1);

        if raw.len() >= 2
            && (matches!(raw[0], b'R' | b'C') || matches!(raw[1], b'R' | b'C'))
            && i < parts.len()
        {
            i += 1;
        }
    }

    count
}

impl GitService {
    pub(crate) async fn list_worktrees_raw(
        &self,
        repo_path: &Path,
    ) -> Result<Vec<WorktreeInfo>, String> {
        let bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["worktree", "list", "--porcelain", "-z"],
                GIT_PROBE_TIMEOUT,
            )
            .await?;

        let mut worktrees = parse_worktree_list_porcelain_z(&bytes);
        for wt in &mut worktrees {
            let dir = Path::new(&wt.raw_path);
            let exists = dir.is_dir();
            wt.exists = exists;
            if exists {
                if let Ok(canon) = std::fs::canonicalize(dir) {
                    wt.path = canon.to_string_lossy().into_owned();
                }
            }
        }
        Ok(worktrees)
    }

    pub async fn list_worktrees(&self, repo_path: &Path) -> Result<Vec<WorktreeInfo>, String> {
        self.ensure_repo_dir(repo_path)?;
        let mut worktrees = self.list_worktrees_raw(repo_path).await?;
        let main_branch = worktrees
            .iter()
            .find(|wt| wt.is_main)
            .and_then(|wt| wt.branch.clone());

        for wt in &mut worktrees {
            wt.main_branch = main_branch.clone();
        }

        let active_indices: Vec<usize> = worktrees
            .iter()
            .enumerate()
            .filter_map(|(idx, wt)| {
                (wt.exists && !wt.is_bare && !wt.is_prunable).then_some(idx)
            })
            .collect();

        if !active_indices.is_empty() {
            let next_pos = AtomicUsize::new(0);
            let worker = || async {
                let mut results = Vec::new();
                loop {
                    let pos = next_pos.fetch_add(1, Ordering::Relaxed);
                    let Some(&wt_idx) = active_indices.get(pos) else {
                        break;
                    };
                    let wt = &worktrees[wt_idx];
                    let wt_path = Path::new(&wt.path);

                    let status_fut = self.run_git_raw_no_locks(
                        Some(wt_path),
                        &["status", "--porcelain=v1", "-z", "-uall"],
                        Duration::from_secs(5),
                    );

                    let rev_list_range = (!wt.is_main)
                        .then_some(main_branch.as_deref())
                        .flatten()
                        .and_then(|mb| {
                            let target_ref = wt
                                .branch
                                .as_ref()
                                .filter(|_| !wt.is_detached)
                                .map(|b| format!("refs/heads/{b}"))
                                .or_else(|| (!wt.head.is_empty()).then(|| wt.head.clone()))?;
                            Some(format!("refs/heads/{mb}..{target_ref}"))
                        });

                    let ahead_fut = async {
                        if let Some(ref range) = rev_list_range {
                            if let Ok(raw) = self
                                .run_git_raw_no_locks(
                                    Some(repo_path),
                                    &["rev-list", "--count", range],
                                    Duration::from_secs(3),
                                )
                                .await
                            {
                                return String::from_utf8_lossy(&raw).trim().parse::<u32>().ok();
                            }
                        }
                        None
                    };

                    let (status_res, ahead_opt) = tokio::join!(status_fut, ahead_fut);
                    let count_opt = status_res
                        .ok()
                        .map(|bytes| count_porcelain_v1_z_changes(&bytes));
                    results.push((wt_idx, count_opt, ahead_opt));
                }
                results
            };
            let (r0, r1, r2, r3) = tokio::join!(worker(), worker(), worker(), worker());
            for (wt_idx, count_opt, ahead_opt) in r0.into_iter().chain(r1).chain(r2).chain(r3) {
                if let Some(wt) = worktrees.get_mut(wt_idx) {
                    if let Some(count) = count_opt {
                        wt.change_count = count;
                        wt.is_dirty = count > 0;
                    }
                    if let Some(ahead) = ahead_opt {
                        wt.ahead_of_main = ahead;
                        wt.is_merged_into_main = ahead == 0;
                    }
                }
            }
        }

        Ok(worktrees)
    }

    pub async fn add_worktree(
        &self,
        repo_path: &Path,
        target_path: &str,
        mode: &str,
        branch_name: Option<&str>,
        start_point: Option<&str>,
    ) -> Result<WorktreeInfo, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;

        let trimmed_target = target_path.trim();
        if trimmed_target.is_empty() || trimmed_target.starts_with('-') {
            return Err(pick(locale, "非法的目标工作树路径", "Invalid worktree target path").to_string());
        }

        let target = Path::new(trimmed_target);
        if target.exists() {
            if !target.is_dir() {
                return Err(pick(
                    locale,
                    "目标路径已存在且不是目录",
                    "Target path already exists and is not a directory",
                )
                .to_string());
            }
            let non_empty = std::fs::read_dir(target)
                .map_err(|err| match locale {
                    AppLocale::ZhCn => format!("检查目标目录失败: {err}"),
                    AppLocale::En => format!("Failed to inspect target directory: {err}"),
                })?
                .next()
                .is_some();
            if non_empty {
                return Err(pick(
                    locale,
                    "目标工作树目录非空，请换用空白或未创建的路径",
                    "Target worktree directory is not empty; choose an empty or new path",
                )
                .to_string());
            }
        } else if let Some(parent) = target.parent() {
            if !parent.as_os_str().is_empty() && !parent.exists() {
                std::fs::create_dir_all(parent).map_err(|err| match locale {
                    AppLocale::ZhCn => format!("创建父目录失败: {err}"),
                    AppLocale::En => format!("Failed to create parent directory: {err}"),
                })?;
            }
        }

        let cleaned_start = start_point.map(str::trim).filter(|s| !s.is_empty());
        if let Some(sp) = cleaned_start {
            if sp.starts_with('-') {
                return Err(pick(locale, "非法的起始引用", "Invalid start point").to_string());
            }
        }

        let mut args = vec!["worktree", "add"];
        match mode.trim() {
            "new-branch" => {
                let branch = branch_name.map(str::trim).unwrap_or_default();
                if !validate_branch_name(branch) {
                    return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
                }
                args.push("-b");
                args.push(branch);
                args.push(trimmed_target);
                if let Some(sp) = cleaned_start {
                    args.push(sp);
                }
            }
            "existing-branch" => {
                let branch = branch_name.map(str::trim).unwrap_or_default();
                if !validate_branch_name(branch) {
                    return Err(pick(locale, "非法的分支名称", "Invalid branch name").to_string());
                }
                if let Ok(existing) = self.list_worktrees_raw(repo_path).await {
                    if let Some(occupied) = existing
                        .iter()
                        .find(|wt| wt.branch.as_deref() == Some(branch) && wt.exists)
                    {
                        return Err(match locale {
                            AppLocale::ZhCn => format!(
                                "分支 “{branch}” 已被其他工作树检出（{}）",
                                occupied.path
                            ),
                            AppLocale::En => format!(
                                "Branch '{branch}' is already checked out at {}",
                                occupied.path
                            ),
                        });
                    }
                }
                args.push(trimmed_target);
                args.push(branch);
            }
            "detach" => {
                args.push("--detach");
                args.push(trimmed_target);
                if let Some(sp) = cleaned_start {
                    args.push(sp);
                }
            }
            _ => {
                return Err(pick(
                    locale,
                    "不支持的工作树创建模式",
                    "Unsupported worktree creation mode",
                )
                .to_string());
            }
        }

        self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await?;

        let canon_target = std::fs::canonicalize(target)
            .unwrap_or_else(|_| target.to_path_buf())
            .to_string_lossy()
            .into_owned();
        let all = self.list_worktrees(repo_path).await?;
        all.into_iter()
            .find(|wt| wt.path == canon_target || wt.raw_path == trimmed_target)
            .ok_or_else(|| {
                pick(
                    locale,
                    "已创建工作树但未能读取其元数据",
                    "Created worktree but failed to resolve its metadata",
                )
                .to_string()
            })
    }

    pub async fn find_worktree_entry(
        &self,
        repo_path: &Path,
        worktree_path: &str,
    ) -> Result<WorktreeInfo, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = worktree_path.trim();
        if trimmed.is_empty() {
            return Err(
                pick(locale, "工作树路径不能为空", "Worktree path cannot be empty").to_string(),
            );
        }

        let canon_req = std::fs::canonicalize(Path::new(trimmed))
            .ok()
            .map(|p| p.to_string_lossy().into_owned());

        let worktrees = self.list_worktrees_raw(repo_path).await?;
        worktrees
            .into_iter()
            .find(|wt| {
                wt.path == trimmed
                    || wt.raw_path == trimmed
                    || canon_req.as_deref() == Some(wt.path.as_str())
            })
            .ok_or_else(|| {
                pick(
                    locale,
                    "未找到指定的工作树条目",
                    "Target worktree entry not found",
                )
                .to_string()
            })
    }

    pub async fn lock_worktree(
        &self,
        repo_path: &Path,
        worktree_path: &str,
        reason: Option<&str>,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        let target = self.find_worktree_entry(repo_path, worktree_path).await?;
        if target.is_main {
            return Err(pick(
                locale,
                "不能锁定仓库的主工作树",
                "Cannot lock the main repository worktree",
            )
            .to_string());
        }
        if target.is_locked {
            return Err(pick(
                locale,
                "该工作树已处于锁定状态",
                "Worktree is already locked",
            )
            .to_string());
        }
        let cleaned_reason = reason.map(str::trim).filter(|s| !s.is_empty());
        let mut args = vec!["worktree", "lock"];
        if let Some(r) = cleaned_reason {
            args.push("--reason");
            args.push(r);
        }
        args.push(&target.raw_path);
        self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await?;
        Ok(())
    }

    pub async fn unlock_worktree(
        &self,
        repo_path: &Path,
        worktree_path: &str,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        let target = self.find_worktree_entry(repo_path, worktree_path).await?;
        if target.is_main {
            return Err(pick(
                locale,
                "主工作树不支持解锁操作",
                "Main worktree cannot be unlocked",
            )
            .to_string());
        }
        if !target.is_locked {
            return Ok(());
        }
        self.run_git(
            Some(repo_path),
            &["worktree", "unlock", &target.raw_path],
            GIT_IO_TIMEOUT,
        )
        .await?;
        Ok(())
    }

    pub async fn merge_worktree_into_main(
        &self,
        main_repo_path: &Path,
        worktree_path: &str,
        strategy: MergeStrategy,
        squash_commit_message: Option<&str>,
        will_remove_worktree: bool,
    ) -> Result<MergedWorktreeOutcome, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(main_repo_path)?;
        let trimmed = worktree_path.trim();
        if trimmed.is_empty() {
            return Err(
                pick(locale, "工作树路径不能为空", "Worktree path cannot be empty").to_string(),
            );
        }

        let canon_req = std::fs::canonicalize(Path::new(trimmed))
            .ok()
            .map(|p| p.to_string_lossy().into_owned());
        let worktrees = self.list_worktrees(main_repo_path).await?;

        let main_wt = worktrees
            .iter()
            .find(|wt| wt.is_main)
            .cloned()
            .ok_or_else(|| {
                pick(locale, "未找到主工作树", "Main worktree not found").to_string()
            })?;
        let source_wt = worktrees
            .into_iter()
            .find(|wt| {
                wt.path == trimmed
                    || wt.raw_path == trimmed
                    || canon_req.as_deref() == Some(wt.path.as_str())
            })
            .ok_or_else(|| {
                pick(
                    locale,
                    "未找到指定的工作树条目",
                    "Target worktree entry not found",
                )
                .to_string()
            })?;

        if source_wt.is_main {
            return Err(pick(
                locale,
                "无法将主工作树合入自身",
                "Cannot merge the main worktree into itself",
            )
            .to_string());
        }
        if !source_wt.exists || source_wt.is_bare || source_wt.is_prunable {
            return Err(pick(
                locale,
                "目标工作树目录不可用或已失效",
                "Target worktree is missing or invalid",
            )
            .to_string());
        }
        if will_remove_worktree && source_wt.is_locked {
            return Err(match (&source_wt.lock_reason, locale) {
                (Some(reason), AppLocale::ZhCn) => {
                    format!("工作树已锁定（{reason}），请先解锁再勾选合入后移除")
                }
                (Some(reason), AppLocale::En) => {
                    format!("Worktree is locked ({reason}); unlock it before merging with removal")
                }
                (None, AppLocale::ZhCn) => {
                    "工作树已锁定，请先解锁再勾选合入后移除".to_string()
                }
                (None, AppLocale::En) => {
                    "Worktree is locked; unlock it before merging with removal".to_string()
                }
            });
        }
        if source_wt.is_dirty || source_wt.change_count > 0 {
            return Err(match locale {
                AppLocale::ZhCn => format!(
                    "工作树「{}」仍有 {} 处未提交改动，请先审阅并提交或储藏后再合入",
                    source_wt.name, source_wt.change_count
                ),
                AppLocale::En => format!(
                    "Worktree \"{}\" has {} uncommitted change(s). Commit or stash them before merging.",
                    source_wt.name, source_wt.change_count
                ),
            });
        }
        if main_wt.is_dirty || main_wt.change_count > 0 {
            return Err(match locale {
                AppLocale::ZhCn => format!(
                    "主工作树仍有 {} 处未提交改动，请先处理后再合入分支",
                    main_wt.change_count
                ),
                AppLocale::En => format!(
                    "Main worktree has {} uncommitted change(s). Clean it before merging.",
                    main_wt.change_count
                ),
            });
        }

        let main_branch = main_wt.branch.clone().ok_or_else(|| {
            pick(
                locale,
                "主工作树处于游离 HEAD 状态，请先切回本地分支后再合入",
                "Main worktree is in detached HEAD state; checkout a local branch first",
            )
            .to_string()
        })?;
        let source_branch = source_wt
            .branch
            .clone()
            .filter(|_| !source_wt.is_detached)
            .ok_or_else(|| {
                pick(
                    locale,
                    "目标工作树处于游离 HEAD 状态，请先创建或切入本地分支后再合入",
                    "Target worktree is in detached HEAD state; attach a branch before merging",
                )
                .to_string()
            })?;
        if source_branch == main_branch {
            return Err(pick(
                locale,
                "目标工作树与主工作树处于同一分支",
                "Target worktree is already on the main branch",
            )
            .to_string());
        }

        let main_dir = Path::new(&main_wt.path);
        let mut merge_result = self
            .merge_target(main_dir, &source_branch, strategy, false)
            .await?;

        if merge_result.has_conflicts {
            return Ok(MergedWorktreeOutcome {
                main_wt,
                source_wt,
                main_branch,
                source_branch,
                merge_result,
            });
        }

        if strategy == MergeStrategy::Squash && merge_result.pending_commit {
            let msg = squash_commit_message
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("chore: squash merge {source_branch}"));
            let commit_res = self.commit_with_options(main_dir, &msg, false).await?;
            merge_result.pending_commit = false;
            merge_result.summary = match locale {
                AppLocale::ZhCn => {
                    format!("已将 {source_branch} 压缩合入 {main_branch}（{}）", commit_res.hash)
                }
                AppLocale::En => {
                    format!("Squashed {source_branch} into {main_branch} ({})", commit_res.hash)
                }
            };
        }

        Ok(MergedWorktreeOutcome {
            main_wt,
            source_wt,
            main_branch,
            source_branch,
            merge_result,
        })
    }

    pub async fn remove_worktree(
        &self,
        repo_path: &Path,
        worktree_path: &str,
        force: bool,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        let target = self.find_worktree_entry(repo_path, worktree_path).await?;

        if target.is_main {
            return Err(pick(
                locale,
                "不能移除仓库的主工作树",
                "Cannot remove the main repository worktree",
            )
            .to_string());
        }

        if target.is_locked {
            return Err(match (&target.lock_reason, locale) {
                (Some(reason), AppLocale::ZhCn) => {
                    format!("工作树处于锁定状态，已拒绝移除（原因: {reason}）")
                }
                (Some(reason), AppLocale::En) => {
                    format!("Worktree is locked and cannot be removed ({reason})")
                }
                (None, AppLocale::ZhCn) => "工作树处于锁定状态，请先解锁后再移除".to_string(),
                (None, AppLocale::En) => "Worktree is locked; unlock it before removing".to_string(),
            });
        }

        if target.is_prunable || !target.exists {
            self.run_git(Some(repo_path), &["worktree", "prune"], GIT_IO_TIMEOUT)
                .await?;
            return Ok(());
        }

        let mut args = vec!["worktree", "remove"];
        if force {
            args.push("--force");
        }
        args.push(&target.raw_path);
        self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await?;
        Ok(())
    }

    pub async fn prune_worktrees(&self, repo_path: &Path) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        self.run_git(Some(repo_path), &["worktree", "prune"], GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command as StdCommand;
    use std::sync::Arc;

    use tempfile::tempdir;

    use super::*;
    use crate::git::tests::init_temp_repo;
    use crate::i18n::LocaleState;

    #[test]
    fn detects_multi_agent_worktrees_and_derives_codex_session_labels() {
        let payload = [
            "worktree /Users/dev/Documents/ExpenseTracke",
            "HEAD 1b7af623b518106adedc7a7edcb0aee41bd3b7fe",
            "branch refs/heads/feat",
            "",
            "worktree /Users/dev/.codex/worktrees/4192/ExpenseTracke",
            "HEAD 268424b1f62d56693c0db2490fd298f22cb05acd",
            "detached",
            "",
            "worktree /Users/dev/.gemini/antigravity/worktrees/ExpenseTracke/credit_account_installment",
            "HEAD 1b7af623b518106adedc7a7edcb0aee41bd3b7fe",
            "branch refs/heads/credit_account_installment",
            "locked agent task in progress",
            "",
            "worktree /Users/dev/.claude/worktrees/fix-sync",
            "HEAD 9999999999999999999999999999999999999999",
            "branch refs/heads/fix-sync",
            "prunable gitdir file points to non-existent location",
            "",
            "worktree /Users/dev/.cursor/worktrees/review-diff",
            "HEAD 8888888888888888888888888888888888888888",
            "detached",
            "",
        ];
        let mut raw = Vec::new();
        for item in payload {
            raw.extend_from_slice(item.as_bytes());
            raw.push(0);
        }

        let parsed = parse_worktree_list_porcelain_z(&raw);
        assert_eq!(parsed.len(), 5);

        assert!(parsed[0].is_main);
        assert_eq!(parsed[0].agent, "main");
        assert_eq!(parsed[0].name, "ExpenseTracke");
        assert_eq!(parsed[0].branch.as_deref(), Some("feat"));

        assert!(!parsed[1].is_main);
        assert_eq!(parsed[1].agent, "codex");
        assert_eq!(parsed[1].name, "4192");
        assert!(parsed[1].is_detached);
        assert_eq!(parsed[1].branch, None);
        assert_eq!(parsed[1].short_head, "268424b");

        assert_eq!(parsed[2].agent, "antigravity");
        assert_eq!(parsed[2].name, "credit_account_installment");
        assert_eq!(parsed[2].branch.as_deref(), Some("credit_account_installment"));
        assert!(parsed[2].is_locked);
        assert_eq!(
            parsed[2].lock_reason.as_deref(),
            Some("agent task in progress")
        );

        assert_eq!(parsed[3].agent, "claude");
        assert_eq!(parsed[3].name, "fix-sync");
        assert!(parsed[3].is_prunable);
        assert_eq!(
            parsed[3].prune_reason.as_deref(),
            Some("gitdir file points to non-existent location")
        );

        assert_eq!(parsed[4].agent, "cursor");
        assert_eq!(parsed[4].name, "review-diff");
        assert!(parsed[4].is_detached);
    }

    #[test]
    fn counts_porcelain_v1_z_changes_skipping_rename_orig_paths() {
        let mut raw = Vec::new();
        for token in [
            " M src/核心模块.rs",
            "R  src/新名称.ts",
            "src/旧名称.ts",
            "?? notes/草稿.md",
        ] {
            raw.extend_from_slice(token.as_bytes());
            raw.push(0);
        }
        assert_eq!(count_porcelain_v1_z_changes(&raw), 3);
        assert_eq!(count_porcelain_v1_z_changes(b""), 0);
    }

    #[tokio::test]
    async fn worktree_multi_agent_list_occupation_detached_log_and_safe_remove() {
        let root_parent = tempdir().expect("create parent temp dir");
        let main_dir = root_parent.path().join("main-repo");
        std::fs::create_dir_all(&main_dir).unwrap();

        for args in [
            vec!["init", "-b", "main"],
            vec!["config", "user.name", "MonoGit Test"],
            vec!["config", "user.email", "test@monogit.local"],
        ] {
            assert!(StdCommand::new("git")
                .args(&args)
                .current_dir(&main_dir)
                .status()
                .unwrap()
                .success());
        }

        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        std::fs::write(main_dir.join("base.txt"), "base\n").unwrap();
        git.stage_paths(&main_dir, &[]).await.unwrap();
        git.commit(&main_dir, "chore: base").await.unwrap();

        let antigravity_wt_path = root_parent
            .path()
            .join(".gemini/antigravity/worktrees/demo/feat-wt");
        let antigravity_wt = git
            .add_worktree(
                &main_dir,
                antigravity_wt_path.to_str().unwrap(),
                "new-branch",
                Some("feat/wt"),
                None,
            )
            .await
            .unwrap();
        assert_eq!(antigravity_wt.agent, "antigravity");
        assert_eq!(antigravity_wt.branch.as_deref(), Some("feat/wt"));

        let codex_wt_path = root_parent.path().join(".codex/worktrees/99aa/main-repo");
        let codex_wt = git
            .add_worktree(
                &main_dir,
                codex_wt_path.to_str().unwrap(),
                "detach",
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(codex_wt.agent, "codex");
        assert_eq!(codex_wt.name, "99aa");
        assert!(codex_wt.is_detached);

        // 在 detached 的 Codex worktree 提交一次提交，验证 history 对 detached HEAD 可见
        std::fs::write(Path::new(&codex_wt.path).join("codex.txt"), "codex commit\n").unwrap();
        git.stage_paths(Path::new(&codex_wt.path), &[])
            .await
            .unwrap();
        let codex_commit = git
            .commit(Path::new(&codex_wt.path), "feat: codex detached commit")
            .await
            .unwrap();
        let codex_log = git
            .log_page(Path::new(&codex_wt.path), 0, 50, false)
            .await
            .unwrap();
        assert!(codex_log
            .commits
            .iter()
            .any(|c| c.short_hash == codex_commit.hash));

        // 在 Antigravity worktree 制造一条未提交变更，验证 list_worktrees 脏状态统计
        std::fs::write(Path::new(&antigravity_wt.path).join("wip.txt"), "dirty\n").unwrap();

        let listed = git.list_worktrees(&main_dir).await.unwrap();
        assert_eq!(listed.len(), 3);
        let listed_ag = listed.iter().find(|w| w.path == antigravity_wt.path).unwrap();
        assert!(listed_ag.is_dirty);
        assert_eq!(listed_ag.change_count, 1);

        // 分支列表反查工作树占用，且从主工作树 checkout 已占用分支会返回清晰错误
        let branches = git.list_branches(&main_dir).await.unwrap();
        let occupied_branch = branches.iter().find(|b| b.name == "feat/wt").unwrap();
        assert_eq!(
            occupied_branch.worktree_path.as_deref(),
            Some(antigravity_wt.path.as_str())
        );
        assert_eq!(occupied_branch.worktree_agent.as_deref(), Some("antigravity"));
        assert!(git.checkout_branch(&main_dir, "feat/wt").await.is_err());

        // 禁止移除主工作树；脏 linked worktree 需 force 才能移除
        assert!(git
            .remove_worktree(&main_dir, &listed[0].path, false)
            .await
            .is_err());
        assert!(git
            .remove_worktree(&main_dir, &antigravity_wt.path, false)
            .await
            .is_err());
        git.remove_worktree(&main_dir, &antigravity_wt.path, true)
            .await
            .unwrap();

        // 外部直接删除 Codex 目录后，通过 prune_worktrees 自动清理残留记录
        std::fs::remove_dir_all(&codex_wt.path).unwrap();
        git.prune_worktrees(&main_dir).await.unwrap();
        let final_list = git.list_worktrees(&main_dir).await.unwrap();
        assert_eq!(final_list.len(), 1);
    }

    #[tokio::test]
    async fn worktree_lock_ahead_status_and_merge_cleanup_handle_clean_and_conflict() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        let main_dir = std::fs::canonicalize(dir.path()).unwrap();
        let wt_root = tempfile::tempdir().unwrap();

        std::fs::write(main_dir.join("README.md"), "# MonoGit Test\n").unwrap();
        git.stage_paths(&main_dir, &[]).await.unwrap();
        git.commit(&main_dir, "chore: initial").await.unwrap();

        // 1. Add a worktree on feat/clean and commit a new file
        let wt_clean_path = wt_root.path().join("clean-branch");
        let wt_clean = git
            .add_worktree(
                &main_dir,
                wt_clean_path.to_str().unwrap(),
                "new-branch",
                Some("feat/clean"),
                None,
            )
            .await
            .unwrap();
        std::fs::write(Path::new(&wt_clean.path).join("feature.txt"), "clean feature\n").unwrap();
        git.stage_paths(Path::new(&wt_clean.path), &[])
            .await
            .unwrap();
        git.commit(Path::new(&wt_clean.path), "feat: clean addition")
            .await
            .unwrap();

        // Verify ahead_of_main and lock/unlock lifecycle
        let listed = git.list_worktrees(&main_dir).await.unwrap();
        let wt_entry = listed.iter().find(|w| w.path == wt_clean.path).unwrap();
        assert_eq!(wt_entry.ahead_of_main, 1);
        assert!(!wt_entry.is_merged_into_main);
        assert_eq!(wt_entry.main_branch.as_deref(), Some("main"));

        git.lock_worktree(&main_dir, &wt_clean.path, Some("agent testing"))
            .await
            .unwrap();
        assert!(git
            .remove_worktree(&main_dir, &wt_clean.path, false)
            .await
            .is_err());
        git.unlock_worktree(&main_dir, &wt_clean.path)
            .await
            .unwrap();

        // Squash merge & auto-commit + cleanup removes worktree and allows force branch deletion
        let outcome = git
            .merge_worktree_into_main(
                &main_dir,
                &wt_clean.path,
                MergeStrategy::Squash,
                Some("feat: squashed clean feature"),
                true,
            )
            .await
            .unwrap();
        assert!(!outcome.merge_result.has_conflicts);
        assert!(!outcome.merge_result.pending_commit);
        git.remove_worktree(&main_dir, &outcome.source_wt.path, false)
            .await
            .unwrap();
        git.delete_branch(&main_dir, &outcome.source_branch, true)
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(main_dir.join("feature.txt")).unwrap(),
            "clean feature\n"
        );

        // 2. Conflict guard: merge conflict preserves source worktree & branch intact
        let wt_conflict_path = wt_root.path().join("conflict-branch");
        let wt_conflict = git
            .add_worktree(
                &main_dir,
                wt_conflict_path.to_str().unwrap(),
                "new-branch",
                Some("feat/conflict"),
                None,
            )
            .await
            .unwrap();
        std::fs::write(main_dir.join("shared.txt"), "main line\n").unwrap();
        git.stage_paths(&main_dir, &[]).await.unwrap();
        git.commit(&main_dir, "main: shared change").await.unwrap();

        std::fs::write(Path::new(&wt_conflict.path).join("shared.txt"), "wt line\n").unwrap();
        git.stage_paths(Path::new(&wt_conflict.path), &[])
            .await
            .unwrap();
        git.commit(Path::new(&wt_conflict.path), "wt: shared change")
            .await
            .unwrap();

        let conflict_outcome = git
            .merge_worktree_into_main(
                &main_dir,
                &wt_conflict.path,
                MergeStrategy::Default,
                None,
                true,
            )
            .await
            .unwrap();
        assert!(conflict_outcome.merge_result.has_conflicts);
        assert!(Path::new(&wt_conflict.path).exists());
        assert!(git
            .list_worktrees(&main_dir)
            .await
            .unwrap()
            .iter()
            .any(|w| w.path == wt_conflict.path));
    }
}
