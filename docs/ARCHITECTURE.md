# MonoGit 架构与工程规范文档

## 1. 总体架构

MonoGit 采用前后端职责清晰分离的 Tauri 2 桌面架构：前端专注虚拟化渲染与 Mono 2.0 交互状态，Rust 后端负责异步调度系统 `git` CLI、SQLite 本地持久化、文件监听与系统托盘生命周期。

```mermaid
flowchart LR
  subgraph Frontend["Frontend (React 18 + Tailwind 4 + Vite :1421)"]
    Shell["AppShell 标签式壳层\nRepoTabStrip / Overview / Sidebar / TopBar / Workspace"]
    Settings["SettingsDialog (⌘,)"]
    I18n["I18nProvider\nzh-CN / en"]
    Theme["ThemeProvider\nsystem / light / dark"]
    IPC["src/lib/tauri.ts\n类型化 invoke + 浏览器降级"]
  end

  subgraph Backend["Backend (Tauri 2 + Rust)"]
    Commands["commands/mod.rs\n116 个 IPC Commands"]
    Git["git/{mod,status,diff,log,blame,branch,commit_ops,config,patch,rebase,reflog,conflict,init_ignore,remote,stash,tag,worktree}.rs\nGitService (tokio::process)"]
    ExtTools["external_tools.rs\nIDE 与终端安全探测/拉起"]
    Watcher["git/watcher.rs\nnotify-debouncer-mini (400ms)"]
    DB["db/mod.rs\nSQLite WAL + schema_migrations"]
    Locale["i18n.rs\nAtomicU8 LocaleState"]
    Tray["tray.rs\n状态栏托盘 + DesktopBehavior"]
  end

  Shell --> IPC
  Settings --> IPC
  I18n --> IPC
  Theme --> IPC
  IPC <--> Commands
  Commands --> Git
  Commands --> ExtTools
  Commands --> Watcher
  Commands --> DB
  Commands --> Locale
  Commands --> Tray
```

---

## 2. Rust Git CLI 执行引擎设计（`src-tauri/src/git/mod.rs`）

### 2.1 为什么先用异步 `git` CLI 而不是直接重度依赖 `libgit2` / `gix`
1. **零配置兼容**：系统 `git` 天然继承用户的 `~/.ssh/config`、SSH Agent、GPG/SSH 签名、Git LFS、Credential Helper 与所有仓库 Hooks，无需在初期重复实现复杂的底层鉴权。
2. **演进路径清晰**：M0–M2 统一通过 `GitService` 封装所有 `git` 命令；未来若在数十万提交的大仓库中遇到高频只读读取瓶颈，仅需在 `GitService` 内部将只读路径局部替换为纯 Rust 的 `gix`（`gitoxide`），前端与 IPC 契约完全无感。

### 2.2 工程安全与中文环境强制约束
每次调用 `tokio::process::Command::new("git")` 必须满足：
- **强制禁用八进制路径转义**：参数头部固定注入 `-c core.quotepath=false`，确保中文文件名与路径直接以 UTF-8 原文返回；
- **强制禁止终端交互阻塞**：环境变量固定注入 `GIT_TERMINAL_PROMPT=0`；
- **强制执行超时与并发保护**：所有命令包裹 `tokio::time::timeout`（M0 探测默认 `10s`），避免坏网络或异常锁文件导致后台任务无限挂起；
- **多 Agent Worktree 与 Detached HEAD 兼容**：对只读历史/分支/工作树探测命令统一注入 `--no-optional-locks` 避免与外部 AI Agent（Codex / Antigravity / Claude / Cursor）并发争抢 `.git/index.lock`；`repo_log_page` 使用 `git log --all HEAD` 让 Codex detached HEAD 上的提交在历史视图可见；当分支已被其他工作树占用时直接切换 MonoGit 活跃工作区上下文而非执行必败的 `git switch`。
- **未出生分支（Unborn HEAD）安全处理**：对于刚 `git init` 且尚无任何 commit 的仓库，`git rev-parse --abbrev-ref HEAD` 会报错；`inspect_repo` 采用「先 `git symbolic-ref --short HEAD`，再 `git rev-parse --short HEAD`，最终兜底 `"HEAD"`」的三级策略。
- **远程仓库输入防护、凭据隔离与可取消克隆**：前后端双重校验远端名称（同分支安全命名）、URL（拦截 `-` 开头参数注入、控制字符及 `ext::` / `fd::` 危险传输协议）与目标文件夹名，所有命令参数经 `--` 隔离；错误返回前强制脱敏 `https://user:pass@` 并通过结构化前缀区分 `auth-required` / `host-key-unverified` / `ssh-key-rejected` 等错因；HTTPS 临时鉴权采用 `0o700` RAII `AskpassGuard` 通过子进程环境变量注入并在任务结束后立即销毁（可选调用 `git credential approve` 存入系统钥匙串，SQLite 零明文存密），前端通过 FIFO 串行凭据队列按 Host 隔离并发多远端 401 重试；多远端并发推送仅对主远端按需写入 `-u`，副远端绝不改写本地分支 upstream；`CloneManager` 为 `git clone --progress` 提供 `120s` 无输出停滞超时、按 `100ms` 节流推送 `monogit://clone-progress` 事件以及基于预创建标记的安全目录回滚清理。

---

## 3. 低内存（`< 200 MB`）与低 CPU 红线

为了彻底避免传统桌面客户端动辄占用数 GB 内存和后台空转吃满 CPU 的问题，后续模块开发必须严守以下四条红线：

1. **DOM 虚拟化**：超过 100 行的变更文件列表、提交历史列表与大文件 Diff 行视图，一律通过 `@tanstack/react-virtual` 进行窗口化虚拟渲染，严禁全量挂载 DOM 节点。
2. **后端分页与懒加载**：提交历史按页拉取（默认每页 `100` 条）；大文件（例如 `> 1 MB` 或超长单行产物）默认拦截预览或分片按需加载，不在切换仓库时预加载全部 Diff。历史视图的文档流审阅采用视口内按文件懒加载（并发上限 `3`），并对锁文件/生成产物、单文件超过 `300` 行及超过 `15` 个文件的提交自动折叠，仅在展开且进入视口时请求单文件 Diff。
3. **非阻塞异步调度**：所有仓库探测与 Git 命令均在 `async` 命令中异步执行，避免卡死主线程或 WebView 渲染帧。
4. **受控的文件监听（M2 已接入）**：
   - 使用 `notify` + `notify-debouncer-mini` 对当前激活仓库建立监听；
   - 默认屏蔽 `.git/objects/`、`.git/logs/`、`COMMIT_EDITMSG`、`*.lock` 与编辑器临时文件，同时放行 `.git/config` 远端配置变更事件，设置 **400ms 防抖窗口**；
   - 主窗口失去焦点或隐藏到后台时自动降频为低开销脏标记，仅在窗口重新聚焦时合并发送一次 `monogit://repo-changed` 事件，根治 AI 编码高频写入文件导致的 CPU 飙升。
   - 多标签下仍只监听当前仓库；其他标签与总览台卡片的状态只在总览可见、标签变化与窗口重新聚焦时（`400ms` 防抖、最小间隔 `3s`）通过 `repo_status_summary` 批量刷新。

---

## 4. SQLite 数据模型（`monogit.sqlite`）

数据库位于 Tauri `app_data_dir()` 下，开启 `PRAGMA journal_mode = WAL`、`PRAGMA foreign_keys = ON` 与 `PRAGMA busy_timeout = 5000`，由 `schema_migrations` 管理版本化增量迁移：

| 表名 | 用途 | 核心字段 |
| :--- | :--- | :--- |
| `schema_migrations` | 版本化迁移记录 | `version` (PK), `name`, `applied_at` |
| `app_kv` | 主题、语言、后台驻留、`workspace.defaultCloneDir` 与 `workspace.pushRemotesByRepo` 等键值配置 | `key` (PK), `value`, `is_raw`, `updated_at` |
| `repositories` | 本地 Git 仓库书签与最近访问排序 | `id` (PK), `path` (UNIQUE), `name`, `head_label`, `pinned_at`, `last_opened_at`, `created_at` |

---

## 5. IPC 契约清单

### 5.1 已落地 Commands（M0–M2 + Worktree + 远端与克隆）

| Command | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `app_info` | 无 | `AppInfo` | 返回应用名、版本号、数据库路径与数据目录 |
| `set_app_locale` | `locale: String` | `()` | 同步前端已解析语言至 Rust 与系统托盘菜单 |
| `kv_get` | `key: String` | `Option<KvEntry>` | 读取单项键值配置 |
| `kv_set` | `key, value, isRaw` | `()` | 写入配置并同步桌面驻留/语言原子状态 |
| `kv_get_all` | 无 | `HashMap<String, KvEntry>` | 读取全部键值配置 |
| `kv_delete` | `key: String` | `()` | 删除配置项并重置对应运行态偏好 |
| `git_environment` | 无 | `GitEnvironment` | 检测本机 `git` 可用性、版本号与路径 |
| `repo_list` | 无 | `Vec<RepoRecord>` | 按置顶与最近打开时间排序返回仓库列表 |
| `repo_add` | `path: String` | `RepoRecord` | 校验并解析 Git 仓库根路径与分支后入库 |
| `repo_remove` | `id: String` | `()` | 移除本地仓库书签（不删除磁盘文件） |
| `repo_status` | `path: String` | `RepoStatus` | 解析 `git status --porcelain=v2 --branch -z -uall` 并同步 HEAD |
| `repo_status_summary` | `paths: Vec<String>` | `Vec<RepoStatusSummary>` | 总览台与仓库标签的批量轻量摘要（分支、变更文件数、领先 / 落后、最近提交时间、`hasRemote` 标记）；每批并发 4 个、单次最多 200 个，只读命令带 `--no-optional-locks`，单仓失败以 `error` 字段返回 |
| `repo_diff_file` | `path, filePath, staged, isUntracked` | `FileDiff` | 结构化解析文件 Hunk 与行号，支持未跟踪文本文件预览及二进制/大文件保护 |
| `repo_file_blob` | `path, filePath, source, hash?` | 原始字节（`ArrayBuffer`） | 读取工作区 / 暂存区 / HEAD / 指定提交及其第一父提交中的文件原始内容供图片预览，单文件上限 32 MB |
| `repo_stage` | `path, paths` | `()` | 暂存指定路径或全部变更 |
| `repo_unstage` | `path, paths` | `()` | 取消暂存（兼容无初始提交的 unborn HEAD 仓库） |
| `repo_discard` | `path, trackedPaths, untrackedPaths` | `()` | 还原工作区已跟踪文件或删除经安全校验的未跟踪路径 |
| `repo_apply_hunk` | `path, fileHeader, hunkRawPatch, action` | `()` | 通过 `git apply` 按 Hunk 执行 `stage / unstage / discard` |
| `repo_commit` | `path, message, noVerify?` | `CommitResult` | 通过标准输入流提交（支持 `--no-verify`、120s 超时与结构化 `CommitErrorPayload`）并更新仓库 HEAD 记录 |
| `repo_log_page` | `path, skip, limit` | `CommitLogPage` | 分页拉取 `--all --topo-order --date-order --decorate=full` 提交历史 |
| `repo_commit_files` | `path, hash` | `Vec<CommitFileChange>` | 解析单条提交（含根提交与合并提交）的文件变更清单及 `--numstat` 增删行数 |
| `repo_commit_diff_file` | `path, hash, filePath` | `FileDiff` | 读取单条提交中指定文件的只读 Diff |
| `repo_branches` | `path: String` | `Vec<BranchInfo>` | 列出本地分支及上游跟踪 `ahead / behind` 状态 |
| `repo_checkout` | `path, branch` | `()` | 校验分支名后执行 `git switch` 并同步 HEAD 缓存 |
| `repo_create_branch` | `path, name, startPoint` | `()` | 新建并切换本地分支（兼容 unborn HEAD） |
| `repo_merge_branch` | `path, branch` | `SyncResult` | 执行 `git merge --no-edit <branch>` 合并本地分支 |
| `repo_fetch` | `path, remote?, auth?` | `SyncResult` | 支持全远端 `--all --prune` 或指定 `remote` 获取，兼容 `AskpassGuard` 临时 HTTPS 鉴权 |
| `repo_pull` | `path, strategy?, autostash?, auth?` | `SyncResult` | 拉取当前分支远端更新（支持 `merge`/`rebase`/`ff-only`、`--autostash` 与 `AskpassGuard` 临时 HTTPS 鉴权） |
| `repo_push` | `path, remote?, setUpstream?, forceWithLease?, auth?` | `SyncResult` | 推送本地提交至指定或默认远端（支持 `--force-with-lease` 及受保护主分支后端硬拦截、主上游保护与 `AskpassGuard`） |
| `repo_stash_list` | `path: String` | `Vec<StashEntry>` | 读取当前仓库储藏条目列表 |
| `repo_stash_push` | `path, message, includeUntracked` | `()` | 储藏工作区本地变更（可选包含未跟踪文件） |
| `repo_stash_apply` | `path, reference` | `()` | 校验 `stash@{N}` 后应用储藏 |
| `repo_stash_pop` | `path, reference` | `()` | 校验 `stash@{N}` 后弹出储藏 |
| `repo_stash_drop` | `path, reference` | `()` | 校验 `stash@{N}` 后删除储藏 |
| `repo_watch_start` | `path: String` | `()` | 启动 `notify-debouncer-mini`（400ms 防抖 + 失焦降频）监听 |
| `repo_watch_stop` | 无 | `()` | 停止当前仓库文件监听 |
| `repo_worktrees` | `path: String` | `Vec<WorktreeInfo>` | 枚举全部主/外部 Agent 工作树（识别 Codex / Antigravity / Claude / Cursor 与各目录脏状态） |
| `repo_worktree_add` | `path, targetPath, mode, branchName, startPoint` | `WorktreeInfo` | 支持新建分支、检出未占用分支与 Detached HEAD 创建工作树 |
| `repo_worktree_remove` | `path, worktreePath, force` | `()` | 安全移除工作树（禁止主工作树，拒绝锁定工作树，脏目录支持确认后 `--force`） |
| `repo_worktree_prune` | `path: String` | `()` | 清理已丢失磁盘目录的失效 Worktree 元数据 |
| `repo_remotes` | `path: String` | `Vec<RemoteInfo>` | 聚合 `git remote -v` 与跟踪分支数，解析协议、主机、网页地址与默认标记 |
| `repo_remote_add` | `path, name, url, pushUrl?, fetchAfter?, auth?` | `RemoteInfo` | 安全新增远端（可配置独立 Push URL 与新增后立即 Fetch） |
| `repo_remote_update` | `path, oldName, newName, fetchUrl, pushUrl?` | `RemoteInfo` | 重命名远端并更新拉取 / 推送 URL |
| `repo_remote_remove` | `path, name` | `()` | 从 `.git/config` 安全移除远端配置 |
| `repo_remote_probe` | `url, repoPath?, auth?` | `RemoteProbeResult` | 执行 `git ls-remote --symref -- <target> HEAD refs/heads/*` 探测连通性、延迟与默认分支 |
| `repo_clone_check_path` | `parentDir, folderName` | `ClonePathCheck` | 校验克隆目标路径可用性（空闲/空目录/非空/已纳管/无效） |
| `repo_clone_start` | `request, auth?` | `CloneStartResult` | 后台启动 `git clone --progress` 任务并通过 `monogit://clone-progress` 推送流式进度与纳管结果 |
| `repo_clone_cancel` | `taskId: String` | `bool` | 向指定克隆任务发送即时取消信号并在新建目录下执行安全回滚清理 |
| `default_clone_dir` | 无 | `Option<String>` | 读取最近记忆的克隆父目录或回退至系统用户文档目录 |
| `repo_init_check_path` | `path: String` | `InitPathCheck` | 预检目标目录状态（空目录/既有条目数/已是 Git 仓库/已纳管 ID/无效路径） |
| `repo_init` | `path, defaultBranch, gitignoreTemplate, createReadme, initialCommit, groupId?` | `RepoRecord` | 校验分支与路径并初始化仓库、按需生成 `.gitignore` 模板与 README 及初始提交并纳管 |
| `repo_gitignore_preview` | `repoPath, filePath, customPattern?` | `GitignorePreviewResult` | 计算 4 档忽略规则建议及当前未跟踪文件实时命中数 |
| `repo_gitignore_append` | `repoPath, pattern, target` | `GitignoreAppendResult` | 安全追加忽略规则至 `.gitignore` 或兼容 Worktree 的 `info/exclude`，返回字节级撤销快照 |
| `repo_gitignore_undo` | `repoPath, snapshot` | `()` | 按快照安全回滚刚写入的忽略规则 |
| `repo_rebase_preview` | `path, onto` | `RebasePreview` | 预检待重放提交数、已推送提交数、目标领先数、工作区脏文件数与主分支保护状态 |
| `repo_rebase` | `path, onto, autostash` | `CommitOpResult` | 执行变基（支持 `--autostash` 与脏工作区拦截）并返回冲突状态 |
| `repo_rebase_continue` | `path: String` | `CommitOpResult` | 注入 `GIT_EDITOR=true` 非交互继续变基，未清冲突时拦截 |
| `repo_rebase_skip` | `path: String` | `CommitOpResult` | 跳过当前冲突提交继续变基 |
| `repo_rebase_abort` | `path: String` | `()` | 中止进行中的变基并还原原分支与 HEAD |
| `repo_log_search` | `path, query, mode, sinceDays?, hideMerges?, currentOnly?, skip, limit` | `CommitLogPage` | 后端 `--no-optional-locks` 分页全仓检索（`all`/`subject`/`author`/`path`/`pickaxe -S` 5 模式） |
| `repo_file_history` | `path, filePath, skip, limit` | `FileHistoryPage` | 执行 `git log --follow --name-status --numstat` 返回单文件含重命名轨迹的分页提交历史 |
| `repo_file_at_commit` | `path, hash, filePath` | `FileSnapshotResult` | 读取指定提交时的单文件文本快照（含 1 MB 与二进制保护） |
| `repo_restore_file_from_commit` | `path, hash, filePath` | `()` | 将指定历史提交的单文件安全恢复至当前工作区 |
| `repo_file_blame` | `path, filePath, rev?` | `FileBlameResult` | 解析 `git blame --porcelain`（支持 `rev` 穿透追溯与大文件/二进制保护） |
| `repo_read_conflict_blocks` | `path, filePath` | `ConflictFileData` | 安全校验路径并结构化解析两路/diff3 冲突块（含二进制与过大保护） |
| `repo_write_resolved_file` | `path, filePath, content, stageAfter` | `()` | 拦截路径穿越、悬空符号链接与残留冲突标记，写回净文本并按需暂存 |
| `detect_external_tools` | 无 | `DetectedExternalTools` | 探测本机已安装代码编辑器（Cursor/VS Code/Zed/Antigravity/Xcode/Sublime Text）与终端 |
| `repo_reflog` | `path, targetRef?, skip, limit` | `ReflogPage` | 读取 `HEAD` 或指定本地分支指针移动轨迹，并经 `name-rev --annotate-stdin` 标出可抢救孤立提交 |
| `repo_git_config_get` | `path: String` | `RepoGitConfig` | 读取仓库局部（`.git/config`）、全局（`~/.gitconfig`）与最终生效的签名身份、拉取与换行符配置及来源标注 |
| `repo_git_config_set` | `path, request` | `RepoGitConfig` | 按作用域修改或清除 Git 配置项并防注入校验枚举值与控制字符 |
| `repo_get_raw_diff` | `path, scope, filePath?, hash?` | `String` | 读取单文件/全工作区/暂存区/指定提交的原始统一 Diff 文本 |
| `repo_export_patch` | `path, outputPath, scope, filePath?, hash?` | `PatchExportResult` | 导出 `.patch` 补丁文件至用户选择路径 |
| `repo_apply_patch_preview` | `path, patchPath` | `PatchPreviewResult` | 预检补丁受影响文件与增删行数、`format-patch` 邮件格式识别及干跑冲突检测 |
| `repo_apply_patch` | `path, patchPath, threeWay, reverse` | `PatchApplyResult` | 应用本地 `.patch`/`.diff` 补丁文件（支持 `--3way` 与 `--reverse`） |
| `open_in_external_editor` | `filePath, line?, toolId?, customCommand?` | `()` | 参数数组安全拉起外部编辑器并按需定位行号（零 Shell 拼接注入） |
| `open_in_terminal` | `dirPath, toolId?` | `()` | 参数数组安全在指定仓库或 Worktree 目录打开外部终端 |

> 当前 `src-tauri/src/lib.rs` 共注册 **116 个 IPC Commands**（除上表外还涵盖仓库分组排序、提交补救 `amend/undo/reset/revert/cherry-pick`、完整分支/标签/储藏操作及多远端 `push_branches`/`push_tags` 鉴权与 `--force-with-lease` 扩展）。

### 5.2 M3 后续预留扩展接口（规划）
- **M3 后续**：本地 AI 提交摘要与变更审阅命令

---

## 6. 依赖分期清单

为保证 M0 阶段零冗余依赖与 `cargo clippy -- -D warnings` 洁净，重型渲染与监听库按阶段接入：

| 阶段 | Rust 新增依赖 | 前端新增依赖 | 接入触发条件 |
| :--- | :--- | :--- | :--- |
| **M0** | `tauri`、`tauri-plugin-{dialog,clipboard-manager,opener}`、`rusqlite`、`tokio`、`serde`、`serde_json`、`uuid` | `react`、`react-dom`、`framer-motion`、`lucide-react`、`clsx`、`tailwind-merge`、`tailwindcss` | 基础壳层、持久化与仓库管理 |
| **M1** | 启用 `tokio` `io-util`（标准输入管道，零新增 crate） | `@tanstack/react-virtual`、`highlight.js`（按需子集注册） | 变更文件列表、Unified/Split 虚拟化 Diff 与 Hunk 级操作 |
| **M2（当前）** | `notify`、`notify-debouncer-mini`（`tokio` 启用内置 `sync` 特性支持克隆即时取消） | 复用 `@tanstack/react-virtual` | 工作区自动刷新（400ms 防抖 + 失焦降频）、万级提交历史图与远程仓库克隆/配置闭环 |
