# MonoGit 架构与工程规范文档

## 1. 总体架构

MonoGit 采用前后端职责清晰分离的 Tauri 2 桌面架构：前端专注虚拟化渲染与 Mono 2.0 交互状态，Rust 后端负责异步调度系统 `git` CLI、SQLite 本地持久化、文件监听、外部工具安全拉起及系统托盘/原生菜单生命周期。

```mermaid
flowchart LR
  subgraph Frontend["Frontend (React 18 + Tailwind 4 + Vite :1421)"]
    Shell["AppShell 标签式壳层\nRepoTabStrip / CommandPalette / Overview / Sidebar / TopBar / Workspace"]
    Settings["SettingsDialog (⌘,)\n通用 / Git / 快捷键 / 环境"]
    Shortcuts["ShortcutsProvider\nsrc/lib/shortcuts/"]
    ExtToolsFE["ExternalTools\nsrc/lib/external-tools.ts"]
    I18n["I18nProvider\nzh-CN / en"]
    Theme["ThemeProvider\nsystem / light / dark + 字号缩放"]
    IPC["src/lib/tauri.ts\n类型化 invoke + 事件监听 + 浏览器降级"]
  end

  subgraph Backend["Backend (Tauri 2 + Rust)"]
    Commands["commands/mod.rs\n167 个 IPC Commands"]
    Git["git/{mod,auto_fetch,blame,blob,branch,commit_ops,compare,config,conflict,diff,import,init_ignore,log,patch,rebase,reflog,remote,stash,status,tag,watcher,worktree}.rs & git/stats/\nGitService (tokio::process)"]
    Runner["runner/{mod,detect,devices,bootstrap,xcode,android,harmony,script}.rs\nWorktree 全端运行与设备/缓存管理"]
    Cache["cache/{mod,rules,scanner,cleaner}.rs\n分级项目存储扫描 + 安全清理 + git gc"]
    ExtToolsBE["external_tools.rs\nIDE 与终端安全探测/参数数组拉起"]
    CliUpdater["cli.rs / updater.rs\n单实例 CLI 与双轨更新引擎"]
    Watcher["git/watcher.rs & git/auto_fetch.rs\nnotify v9 分级作用域监听 + 后台静默同步"]
    DB["db/mod.rs\nSQLite WAL + schema_migrations"]
    Locale["i18n.rs\nAtomicU8 LocaleState"]
    Tray["tray.rs\nmacOS 原生菜单 + 状态栏托盘 + DesktopBehavior"]
  end

  Shell --> IPC
  Settings --> IPC
  Shortcuts --> IPC
  ExtToolsFE --> IPC
  I18n --> IPC
  Theme --> IPC
  IPC <--> Commands
  Commands --> Git
  Commands --> Runner
  Commands --> Cache
  Commands --> ExtToolsBE
  Commands --> CliUpdater
  Commands --> Watcher
  Commands --> DB
  Commands --> Locale
  Commands --> Tray
```

---

## 2. Rust Git CLI 执行引擎设计（`src-tauri/src/git/mod.rs`）

### 2.1 为什么先用异步 `git` CLI 而不是直接重度依赖 `libgit2` / `gix`
1. **零配置兼容**：系统 `git` 天然继承用户的 `~/.ssh/config`、SSH Agent、GPG/SSH 签名、Git LFS、Credential Helper 与所有仓库 Hooks，无需在初期重复实现复杂的底层鉴权。
2. **演进路径清晰**：当前统一通过 `GitService` 封装所有 `git` 命令；未来若在数十万提交的大仓库中遇到高频只读读取瓶颈，仅需在 `GitService` 内部将只读路径局部替换为纯 Rust 的 `gix`（`gitoxide`），前端与 IPC 契约完全无感。

### 2.2 工程安全与中文环境强制约束
每次调用 `tokio::process::Command::new("git")` 必须满足：
- **强制禁用八进制路径转义**：参数头部固定注入 `-c core.quotepath=false`，确保中文文件名与路径直接以 UTF-8 原文返回；
- **强制禁止终端交互阻塞**：环境变量固定注入 `GIT_TERMINAL_PROMPT=0`；
- **分层执行超时与并发保护**：所有命令包裹 `tokio::time::timeout`（本地探测 `GIT_PROBE_TIMEOUT = 10s`、远端探测 `GIT_REMOTE_PROBE_TIMEOUT = 15s`、文件与工作区读写 `GIT_IO_TIMEOUT = 30s`、远端同步 `GIT_NETWORK_TIMEOUT = 60s`、提交执行 `GIT_COMMIT_TIMEOUT = 120s`、流式克隆无输出停滞 `GIT_CLONE_STALL_TIMEOUT = 120s`），避免坏网络、Hook 耗时或异常锁文件导致后台任务无限挂起；
- **多 Agent Worktree 与 Detached HEAD 兼容**：对 `status`、`list_remotes` 及只读历史/分支/工作树/统计探测命令统一注入 `--no-optional-locks` 避免与外部 AI Agent（Codex / Antigravity / Claude / Cursor）并发争抢 `.git/index.lock`；并发化 `list_branches` 与 `list_worktrees` 并移除 `log_page` 多余前置 `rev-parse` 子进程；`repo_log_page` 支持通过 `currentOnly` 参数在全部分支（`--all HEAD`）与仅当前分支（`HEAD`）间切换，让外部工作树或 Detached HEAD 提交在历史视图可见；当分支已被其他工作树占用时直接切换 MonoGit 活跃工作区上下文而非执行必败的 `git switch`；
- **未出生分支（Unborn HEAD）安全处理**：对于刚 `git init` 且尚无任何 commit 的仓库，`git rev-parse --abbrev-ref HEAD` 会报错；`inspect_repo` 采用「先 `git symbolic-ref --short HEAD`，再 `git rev-parse --short HEAD`，最终兜底 `"HEAD"`」的三级策略；
- **行/块级补丁与冲突块裁决护栏**：`repo_apply_hunk` 通过 `git apply --recount --whitespace=nowarn -` 从标准输入流按 Hunk 或单行补丁执行 `stage` / `unstage` / `discard`；`git/conflict.rs` 解析两路与 diff3 冲突标记（单文件上限 `2 MB`），写回前校验仓库路径边界、拒绝悬空符号链接并拦截任何残留冲突标记；
- **提交补救与变基护栏**：已推送至远端的提交在后端拦截 `amend` 与 `undo`；受保护主分支（`main` / `master`）在后端硬拦截 `--force-with-lease` 强推；`repo_rebase_continue` 注入 `GIT_EDITOR=true` 非交互继续变基，防止外部编辑器挂起；交互式变基通过零弹窗 `GIT_SEQUENCE_EDITOR` + `exec amend` 序列执行；
- **外部工具与原生 IDE 安全拉起（`src-tauri/src/external_tools.rs`）**：全部 9 款编辑器（Cursor / VS Code / Zed / Antigravity / Winc / Xcode / Sublime Text / Android Studio / DevEco Studio）与 4 款终端（iTerm2 / Terminal.app / Warp / Ghostty）及原生 IDE 直达均以参数数组拉起进程（零 Shell 拼接）；自定义编辑器命令模板通过黑名单拦截 `sh`、`bash`、`zsh`、`fish`、`dash`、`ksh`、`csh`、`tcsh`、`cmd`、`powershell`、`pwsh` 等 Shell 解释器，仅允许 `{file}` 与 `{line}` 白名单占位符展开；
- **批量扫描导入（`src-tauri/src/git/import.rs`）**：目录 BFS 扫描默认深度 `4`、最大深度 `8`、单次最多发现 `500` 个仓库及 `25,000` 目录访问保护；SourceTree 书签通过 `plist` 解析并同步还原原分组结构，URL 返回前脱敏凭据；
- **Worktree 全端运行与进程组隔离（`src-tauri/src/runner/`）**：支持 `XcodeIos` / `XcodeMacos` / `Android` / `Harmony` / `Tauri` / `Web` / `Custom` 七类工程探测、设备枚举与启动运行；采用 Unix 进程组强杀（`-TERM` + 2s 超时强杀兜底）、ANSI 转义清洗、`80ms` 日志批处理推送（单会话缓冲上限 `MAX_LOG_LINES = 2,000` / `MAX_LOG_BYTES = 512 KB`）及 `app_data_dir()/run-cache` 隔离构建缓存目录；
- **分级项目存储扫描与安全清理（`src-tauri/src/cache/`）**：识别跨生态构建产物（L1）、Xcode 归属/孤儿 DerivedData 与 Runner 外部缓存（L2）及可重装依赖目录（L3），支持全仓可取消扫描、硬链接共享空间去重估算、未命中 `.gitignore` 的通用目录预警、活跃运行会话硬锁定、禁止跟随符号链接的安全删目录与 `monogit://cache-clean-progress` 实时进度推送，并提供不执行 `--prune=now` 的安全 `git gc` 压缩；
- **远程仓库输入防护、凭据隔离与可取消克隆**：前后端双重校验远端名称（同分支安全命名）、URL（拦截 `-` 开头参数注入、控制字符及 `ext::` / `fd::` 危险传输协议）与目标文件夹名，所有命令参数经 `--` 隔离；错误返回前强制脱敏 `https://user:pass@` 并通过结构化前缀区分 `auth-required` / `host-key-unverified` / `ssh-key-rejected` 等错因；HTTPS 临时鉴权采用 `0o700` RAII `AskpassGuard` 通过子进程环境变量注入并在任务结束后立即销毁（可选调用 `git credential approve` 存入系统钥匙串，SQLite 零明文存密），前端通过 FIFO 串行凭据队列按 Host 隔离并发多远端 401 重试；多远端并发推送仅对主远端按需写入 `-u`，副远端绝不改写本地分支 upstream；`CloneManager` 为 `git clone --progress` 提供 `120s` 无输出停滞超时、按 `100ms` 节流推送 `monogit://clone-progress` 事件以及基于预创建标记的安全目录回滚清理。

---

## 3. 低内存（`< 200 MB`）与低 CPU 红线

为了彻底避免传统桌面客户端动辄占用数 GB 内存和后台空转吃满 CPU 的问题，开发与审计必须严守以下四条红线：

1. **DOM 虚拟化**：变更文件列表、提交历史时间轴、大文件 Diff、冲突块裁决画布与单文件历史/Blame 视图，一律通过 `@tanstack/react-virtual` 进行窗口化虚拟渲染，严禁全量挂载 DOM 节点。
2. **后端分页、容量上限与有界缓存**：
   - 提交历史与全仓检索按页拉取（默认每页 `100` 条；`repo_log_search` `all` 模式后端抓取上限 `5,000` 条；`repo_reflog` 单页上限 `200` 条）；
   - 单文件读取与 Diff 严格执行流式内存与行数保护：`MAX_DIFF_BYTES = 1 MB`（4 处 Diff 读取均接入 `1 MB` 流式截断保护，只读/未跟踪 Diff 省略冗余 `raw_patch`） / `MAX_DIFF_LINES = 15,000`、`MAX_CONTEXT_FILE_BYTES = 1 MB` / `MAX_CONTEXT_RANGE_LINES = 200`、`MAX_SNAPSHOT_BYTES = 1 MB`、`MAX_BLAME_BYTES = 1 MB` / `MAX_BLAME_LINES = 20,000`、`MAX_COMPARE_COMMITS = 200`、`MAX_CONFLICT_FILE_BYTES = 2 MB`、`MAX_PATCH_BYTES = 4 MB`、`MAX_IMPORT_PATCH_BYTES = 10 MB`、`MAX_BLOB_BYTES = 32 MB`；工作区未跟踪文件行数统计上限 `256` 个文件或总计 `16 MB`；
   - 代码统计与膨胀雷达（`git/stats/`）单文件统计上限 `MAX_STATS_FILE_BYTES = 5 MB`、`LARGEST_FILES_LIMIT = 30`、`BLOAT_RADAR_TOP_LIMIT = 15`、`STALE_CANDIDATES_LIMIT = 60`、`MAX_HEATMAP_DAYS = 3650`、`MAX_GROWTH_WEEKS = 104`，跨仓聚合并发上限 `OVERVIEW_CONCURRENCY_LIMIT = 4`，并经 `repo_stats_cache` SQLite 指纹缓存免除重复扫描；
   - 工作区变更 / 历史提交 / 储藏 / 区间对比四类全幅文档流审阅共享视口内按文件懒加载（并发上限 `3`），并对锁文件/生成产物、单文件超过 `300` 行及超过 `15` 个文件的提交自动折叠，仅在展开且进入视口时请求单文件 Diff；
   - 前端对 Diff 行构建使用 `WeakMap` 缓存、语法高亮使用 `2,000` 条有界 LRU 缓存（单行超 `600` 字符跳过）并对代码行启用 `memo`、`WorkspaceSnapshot` 采用有界 LRU（`MAX_CACHED_WORKSPACES = 16`、`MAX_CACHED_COMMITS_PER_WORKSPACE = 200`、`MAX_CACHED_DIFF_BYTES = 256 KB`）、单文件历史缓存上限 `16` 份 Diff / `6` 份快照、提交详情缓存上限 `200` 条、图片空闲缓存上限 `MAX_IDLE_FULL = 2` / `MAX_IDLE_THUMBS = 80`，窗口隐藏退居后台时自动清理非活跃仓库重型 Diff 与空闲缓存。
3. **非阻塞异步调度与运行时约束**：限制 Tokio 多线程运行时为 `worker_threads(4)`、`max_blocking_threads(16)`（Release 配置启用 `lto = "thin"`、`codegen-units = 1`、`strip = true`）；所有仓库探测与 Git 命令均在 `async` 命令中异步执行，避免卡死主线程或 WebView 渲染帧。
4. **受控的文件监听与后台静默同步（`src-tauri/src/git/watcher.rs`、`auto_fetch.rs`）**：
   - 基于原生 `notify` v9 与 Rust `monogit-watch-coalescer` 线程对当前激活仓库建立监听，前置过滤 `.git/objects/`、`.git/logs/`、`COMMIT_EDITMSG`、全部 `*.lock`、`.DS_Store`、`*.swp`、`*.swo`、`*~`、`node_modules/` 与 `target/{debug,release,doc,tmp,flycheck}`，并将放行路径分类为 `worktree` / `index` / `refs` / `config` 四个作用域；
   - **分级防抖 + 上限等待**：窗口聚焦态 `refs` 采用快速通道（`80ms` 防抖 / `200ms` 上限），`index/config` 为 `140ms / 350ms`，`worktree` 为 `280ms / 700ms`；主窗口可见但未聚焦（分屏）时保留即时引用刷新（`100ms / 250ms`）并将工作区文件变更降频为 `1000ms / 1500ms`；窗口隐藏或最小化时挂起为 `dirty_while_hidden` 位掩码并在恢复可见或聚焦时合并补发一次 `monogit://repo-changed`（`kind: "fs" | "rescan" | "focus-flush" | "visibility-flush"`）；
   - **Linked Worktree 感知与局部派发**：纯文件系统解析 `own_git_dir` 与 `common_git_dir`，额外监听共享 Git 目录并屏蔽同仓库其他工作树的 `index` 噪声；前端经 `resolveRepoRefreshPlan` 根据 `scopes` 精准刷新对应子域；
   - 多标签下仍只监听当前仓库；其他标签与总览台卡片的状态只在总览可见、标签变化与窗口重新聚焦时（`180ms` 防抖、最小间隔 `1.5s`、单次上限 `200` 个路径）通过 `repo_status_summary` 批量刷新；
   - 后台静默自动获取（`AutoFetchManager`）默认每 `3` 分钟（可在「设置 → Git」配置 `0 / 1 / 3 / 5 / 10` 分钟）按 `common_git_dir` 去重激活仓库与已打开标签，并发上限 `2`；窗口隐藏或前台正在执行 Git 操作时自动暂停，仅在远端引用实际变化时推送 `monogit://auto-fetch-updated`。

---

## 4. SQLite 数据模型（`monogit.sqlite`）

数据库位于 Tauri `app_data_dir()` 下，开启 `PRAGMA journal_mode = WAL`、`PRAGMA foreign_keys = ON` 与 `PRAGMA busy_timeout = 5000`，由 `schema_migrations` 管理版本化增量迁移（当前已迁移至 `003_repo_stats_cache`）：

| 表名 | 用途 | 核心字段 |
| :--- | :--- | :--- |
| `schema_migrations` | 版本化迁移记录 | `version` (PK), `name`, `applied_at` |
| `app_kv` | 应用与工作区键值配置（`monogit.theme`、`monogit.uiFontSize`、`monogit.codeFontSize`、`monogit.locale`、`monogit.shortcuts`、`monogit.externalEditor`、`monogit.externalTerminal`、`monogit.desktop.closeToTray`、`monogit.desktop.hideDockWhenClosed`、`monogit.git.autoFetchIntervalMinutes`、`monogit.updater.autoCheck`、`monogit.updater.ignoredVersion`、`overview.viewMode`、`run.repoConfigs`、`workspace.openTabs`、`workspace.defaultCloneDir`、`workspace.pushRemotesByRepo`、`workspace.pullStrategyByRepo`、`workspace.commitDrafts`、`workspace.changesViewMode`、`workspace.diffIgnoreWhitespace`、`workspace.diffWordWrap`、`workspace.sidebarCollapsed`） | `key` (PK), `value`, `is_raw`, `updated_at` |
| `repo_groups` | 总览台自定义仓库分组与折叠状态 | `id` (PK), `name`, `sort_order`, `collapsed`, `created_at`, `updated_at` |
| `repositories` | 本地 Git 仓库书签、所属分组、手动排序、置顶与最近访问 | `id` (PK), `path` (UNIQUE), `name`, `head_label`, `group_id` (FK → `repo_groups.id ON DELETE SET NULL`), `sort_order`, `pinned_at`, `last_opened_at`, `created_at` |
| `repo_stats_cache` | 单仓与跨仓代码统计、热力图及膨胀雷达按仓库指纹缓存（仓库移除或重定位时级联清理） | `cache_key` (PK), `repo_path`, `kind`, `fingerprint`, `payload_json`, `updated_at` |

---

## 5. IPC 契约清单

### 5.1 已注册 IPC Commands（共 167 个，参数为前端 invoke camelCase 键名）

#### 应用、托盘、命令行、更新与键值配置（15 个）

| Command | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `app_info` | 无 | `AppInfo` | 返回应用名、版本号、数据库路径与数据目录 |
| `set_app_locale` | `locale` | `()` | 同步前端已解析语言至 Rust 与 macOS 应用菜单/状态栏托盘菜单 |
| `set_tray_settings_accelerator` | `accelerator?` | `()` | 动态同步状态栏托盘「设置…」项快捷键显示 |
| `kv_get` | `key` | `Option<KvEntry>` | 读取单项键值配置 |
| `kv_set` | `key, value, isRaw` | `()` | 写入配置并实时同步桌面驻留、语言与后台自动获取原子状态 |
| `kv_get_all` | 无 | `HashMap<String, KvEntry>` | 读取全部键值配置 |
| `kv_delete` | `key` | `()` | 删除配置项并重置对应运行态偏好 |
| `take_pending_cli_paths` | 无 | `Vec<String>` | 拉取并清空冷启动时通过命令行参数传入的路径列表 |
| `cli_tool_status` | 无 | `CliToolStatus` | 检测 `monogit` 受管命令行脚本安装路径、托管标记与 `PATH` 状态 |
| `cli_tool_install` | `preferUserDir?` | `CliInstallResult` | 安装带 `# Managed by MonoGit` 标记的终端脚本（支持用户目录免 sudo 回退） |
| `cli_tool_uninstall` | 无 | `CliToolStatus` | 仅卸载带受管标记的 `monogit` 脚本 |
| `app_check_update` | 无 | `UpdateCheckResult` | 双轨检查更新（有效公钥时走 `tauri-plugin-updater`，否则通过异步 `curl` 查询 GitHub Releases） |
| `app_download_update` | 无 | `UpdateDownloadProgress` | 流式下载更新包并推送 `monogit://update-progress` 进度 |
| `app_cancel_update_download` | 无 | `()` | 取消进行中的更新包下载并清理 `.part` 临时文件 |
| `app_install_and_relaunch` | 无 | `UpdateInstallResult` | 先触发 `monogit://flush-drafts` 落盘，随后执行插件重启更新或打开已校验 `.dmg` 安装包 |

#### Git 环境、仓库书签、批量导入、重定位与分组排序（19 个）

| Command | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `git_environment` | 无 | `GitEnvironment` | 检测本机 `git` 可用性、版本号与可执行路径 |
| `repo_list` | 无 | `Vec<RepoRecord>` | 按置顶、组内排序与最近打开时间返回仓库列表 |
| `repo_add` | `path, groupId?` | `RepoRecord` | 校验并解析 Git 仓库根路径与分支后入库（可指定所属分组） |
| `repo_scan_folder` | `rootPath, maxDepth?` | `ScanFolderResult` | BFS 扫描本地目录发现 Git 仓库（深度上限 8、单次上限 500 仓） |
| `repo_scan_sourcetree` | `plistPath?` | `SourceTreeScanResult` | 读取 SourceTree 书签 plist 并保留原有分组映射与脱敏远端信息 |
| `repo_import_batch` | `items` | `BatchImportResult` | 并发探测并批量纳管仓库与分组（单批上限 500 项，自动跳过已收录仓库） |
| `repo_classify_paths` | `paths` | `ClassifiedDropResult` | 校验去重外部拖放或 CLI 传入路径并分类为新仓库、已收录仓库、非 Git 目录与忽略项 |
| `repo_remove` | `id` | `()` | 移除本地仓库书签（不删除磁盘文件，级联清理统计缓存） |
| `repo_relocate` | `id, path` | `RepoRecord` | 将失效仓库书签重新绑定至迁移后的目录，保留原分组、置顶与排序位 |
| `repo_suggest_relocate_dir` | `path` | `Option<String>` | 为失效仓库路径寻找最近的可用父级存在目录以辅助定位 |
| `repo_set_pinned` | `id, pinned` | `RepoRecord` | 置顶或取消置顶仓库并重排序列 |
| `repo_set_platform` | `id, platform?` | `RepoRecord` | 手动设置或重置仓库平台标识（传空或 `auto` 回退自动探测） |
| `repo_detect_platforms` | `ids?, force?` | `Vec<RepoRecord>` | 探测或强制刷新全部或指定仓库的平台与框架识别结果 |
| `repo_group_list` | 无 | `Vec<RepoGroupRecord>` | 按 `sort_order` 返回仓库分组列表 |
| `repo_group_create` | `name` | `RepoGroupRecord` | 创建新仓库分组（校验空名与大小写去重） |
| `repo_group_rename` | `id, name` | `RepoGroupRecord` | 重命名仓库分组（校验重名冲突） |
| `repo_group_toggle_collapse` | `id, collapsed` | `()` | 持久化分组折叠状态 |
| `repo_group_delete` | `id` | `()` | 删除分组并将组内仓库平滑移回未分组 |
| `repo_reorder` | `groupIds, repoOrders` | `()` | 在单次事务内原子更新分组顺序与仓库分组/排序/置顶态 |

#### 仓库初始化与快捷忽略（5 个）

| Command | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `repo_init_check_path` | `path` | `InitPathCheck` | 预检目标目录状态（空目录/既有条目数/已是 Git 仓库/已纳管 ID/无效路径） |
| `repo_init` | `path, defaultBranch?, gitignoreTemplate?, createReadme?, initialCommit?, groupId?` | `RepoRecord` | 初始化仓库（模板支持 `none`/`node`/`rust`/`python`/`swift`/`macos`）、可选 README 与初始提交并纳管 |
| `repo_gitignore_preview` | `repoPath, filePath, customPattern?` | `GitignorePreviewResult` | 计算 4 档忽略规则建议及当前未跟踪文件实时命中数与示例路径 |
| `repo_gitignore_append` | `repoPath, pattern, target` | `GitignoreAppendResult` | 安全追加忽略规则至 `.gitignore`（`gitignore`）或 Worktree 兼容的 `info/exclude`（`exclude`），返回字节级撤销快照 |
| `repo_gitignore_undo` | `repoPath, snapshot` | `()` | 按快照安全回滚刚写入的忽略规则 |

#### 工作区变更、行/块级暂存与提交补救（22 个）

| Command | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `repo_status` | `path` | `RepoStatus` | 解析 `git status --porcelain=v2 --branch -z -uall`、增删行数、进行中操作与 HEAD 提交信息 |
| `repo_status_summary` | `paths` | `Vec<RepoStatusSummary>` | 总览台与仓库标签的批量轻量摘要（每批并发 4 个、单次上限 200 个，带 `--no-optional-locks`） |
| `repo_diff_file` | `path, filePath, staged, isUntracked, ignoreWhitespace?` | `FileDiff` | 结构化解析文件 Hunk、`oldMode/newMode` 与 `eolChange`，支持 `-w` 忽略空白、未跟踪文本预览及 1 MB 流式截断保护 |
| `repo_file_blob` | `path, filePath, source, hash?` | 原始字节（`tauri::ipc::Response`） | 读取 `worktree`/`index`/`head`/`commit`/`parent`/`ref`/`stash`/`stash-parent`/`stash-untracked` 原始内容供图片对比，上限 32 MB |
| `repo_file_lines_range` | `path, filePath, source, startLine, endLine, hash?` | `FileLinesRangeResult` | 按 1-indexed 闭区间读取只读上下文行（单文件 1 MB 与单次 200 行安全护栏）供 Diff 上下文按需展开 |
| `repo_stage` | `path, paths` | `()` | 暂存指定路径或全部变更 |
| `repo_unstage` | `path, paths` | `()` | 取消暂存（兼容无初始提交的 unborn HEAD 仓库） |
| `repo_discard` | `path, trackedPaths, untrackedPaths` | `()` | 还原工作区已跟踪文件或删除经安全校验的未跟踪路径 |
| `repo_apply_hunk` | `path, fileHeader, hunkRawPatch, action` | `()` | 通过 `git apply` 按 Hunk 或单行补丁执行 `stage` / `unstage` / `discard` |
| `repo_commit` | `path, message, noVerify?` | `CommitResult` | 通过标准输入流提交（支持 `--no-verify`、120s 超时与结构化 `CommitErrorPayload`）并更新仓库 HEAD 记录 |
| `repo_commit_amend` | `path, message, noVerify?` | `CommitResult` | 修改最近一次本地提交（已推送提交与进行中操作硬拦截，支持 `--no-verify`） |
| `repo_undo_last_commit` | `path` | `UndoCommitResult` | 撤回最近一次本地提交并保留暂存区改动（兼容唯一根提交，已推送提交硬拦截） |
| `repo_reset_preview` | `path, targetHash` | `ResetPreview` | 预检重置到目标提交的影响范围（回退提交数、是否含已推送提交、脏文件数） |
| `repo_reset` | `path, targetHash, mode` | `SyncResult` | 执行 `soft` / `mixed` / `hard` 重置（硬拦截进行中操作） |
| `repo_revert` | `path, hash, mainline?, noCommit?` | `CommitOpResult` | 创建反向还原提交（支持合并提交 `-m` 与 `--no-commit`），返回冲突状态 |
| `repo_revert_abort` | `path` | `()` | 中止进行中的 Revert 并还原工作区 |
| `repo_cherry_pick` | `path, hash, mainline?, noCommit?, appendOrigin?` | `CommitOpResult` | 跨分支拣选指定提交（支持 `-m`、`--no-commit` 与 `-x`），返回冲突状态 |
| `repo_cherry_pick_abort` | `path` | `()` | 中止进行中的 Cherry-pick 并还原工作区 |
| `repo_get_raw_diff` | `path, scope, filePath?, hash?` | `String` | 读取单文件/全工作区/暂存区/指定提交的原始统一 Diff 文本 |
| `repo_export_patch` | `path, outputPath, scope, filePath?, hash?` | `PatchExportResult` | 导出 `.patch` 补丁文件至用户选择路径 |
| `repo_apply_patch_preview` | `path, patchPath` | `PatchPreviewResult` | 预检补丁受影响文件与增删行数、`format-patch` 邮件格式识别及干跑冲突检测 |
| `repo_apply_patch` | `path, patchPath, threeWay?, reverse?` | `PatchApplyResult` | 应用本地 `.patch`/`.diff` 补丁文件（支持 `--3way` 与 `--reverse`） |

#### 变基、分支、合并与冲突裁决（24 个）

| Command | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `repo_rebase_preview` | `path, onto` | `RebasePreview` | 预检待重放提交数、已推送提交数、目标领先数、工作区脏文件数与主分支保护状态 |
| `repo_rebase` | `path, onto, autostash?` | `CommitOpResult` | 执行变基（支持 `--autostash` 与脏工作区拦截）并返回冲突状态 |
| `repo_rebase_continue` | `path` | `CommitOpResult` | 注入 `GIT_EDITOR=true` 非交互继续变基，未清冲突时拦截 |
| `repo_rebase_skip` | `path` | `CommitOpResult` | 跳过当前冲突提交继续变基 |
| `repo_rebase_abort` | `path` | `()` | 中止进行中的变基并还原原分支与 HEAD |
| `repo_interactive_rebase_preview` | `path, startCommitHash` | `InteractiveRebasePreview` | 预检交互式变基区间提交列表、已推送标记、合并提交阻断与根提交状态 |
| `repo_interactive_rebase` | `path, baseHash?, isRoot, entries, autostash?` | `CommitOpResult` | 构造零弹窗 `GIT_SEQUENCE_EDITOR` + `exec amend` 序列执行交互式变基并返回冲突态 |
| `repo_branches` | `path` | `Vec<BranchInfo>` | 并发列出本地分支、远程跟踪分支及上游 `ahead / behind` 状态 |
| `repo_checkout` | `path, branch` | `()` | 校验分支名后执行 `git switch` 并同步 HEAD 缓存 |
| `repo_create_branch` | `path, name, startPoint?, checkout?` | `()` | 新建分支并按需切换（兼容 unborn HEAD 与指定起止提交/标签） |
| `repo_rename_branch` | `path, oldName, newName` | `()` | 重命名本地分支并同步数据库 HEAD 缓存 |
| `repo_delete_branch` | `path, name, force` | `()` | 安全或强制删除本地分支（拦截当前分支与占用工作树分支） |
| `repo_checkout_remote_branch` | `path, remoteBranch, localName?` | `String` | 基于远程分支创建并切换本地跟踪分支，返回本地分支名 |
| `repo_delete_remote_branch` | `path, remoteBranch, auth?` | `SyncResult` | 删除远程分支（支持 `AskpassGuard` 临时 HTTPS 鉴权） |
| `repo_push_branch` | `path, branch, auth?` | `SyncResult` | 推送单个指定本地分支至其上游或默认远端 |
| `repo_push_branches` | `path, branches, remote?, setUpstream?, forceWithLease?, auth?` | `PushBranchesResult` | 批量推送多个本地分支（单批上限 50 个，含 `--force-with-lease` 主分支硬拦截） |
| `repo_checkout_commit` | `path, hash` | `String` | 以 Detached HEAD 检出指定历史提交，返回短哈希 |
| `repo_merge` | `path, target, strategy?, noCommit?` | `MergeResult` | 按策略（`default`/`no-ff`/`ff-only`/`squash`）合并目标分支或提交 |
| `repo_merge_preview` | `path, target` | `MergePreview` | 预检待合入提交数、是否支持快进及工作区脏状态 |
| `repo_merge_candidates` | `path, sourceRef?, skip, limit` | `CommitLogPage` | 分页返回可合并候选提交列表 |
| `repo_merge_abort` | `path` | `()` | 中止进行中的合并并回退至合并前状态 |
| `repo_resolve_conflict` | `path, filePath, resolution` | `()` | 按整文件策略（`ours` / `theirs` / `mark-resolved`）裁决冲突并暂存 |
| `repo_read_conflict_blocks` | `path, filePath` | `ConflictFileData` | 安全校验路径并结构化解析两路/diff3 冲突块（含 2 MB 与二进制保护） |
| `repo_write_resolved_file` | `path, filePath, content, stageAfter` | `()` | 拦截路径穿越、悬空符号链接与残留冲突标记，写回净文本并按需暂存 |

#### 历史图谱、Reflog 恢复、统计洞察、区间对比、单文件历史与 Blame（19 个）

| Command | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `repo_log_page` | `path, skip, limit, currentOnly?` | `CommitLogPage` | 分页拉取 `--topo-order --date-order --decorate=full` 提交历史（支持全分支或仅当前分支） |
| `repo_log_search` | `path, query, mode, sinceDays?, hideMerges?, currentOnly?, dateYmd?, skip, limit` | `CommitLogPage` | 后端 `--no-optional-locks` 分页全仓检索（`all`/`subject`/`author`/`path`/`pickaxe` 5 模式，支持按日期精准过滤） |
| `repo_reflog` | `path, targetRef?, skip, limit` | `ReflogPage` | 读取 `HEAD` 或指定本地分支指针移动轨迹，并经 `name-rev --annotate-stdin` 标出可抢救孤立提交 |
| `repo_code_stats` | `path, includeUntracked?, forceRefresh?` | `RepoCodeStats` | 统计仓库各语言 SLOC/注释/空行、Top 30 大文件与近 30 天增删（含 5 MB 单文件上限与指纹缓存） |
| `repo_activity_heatmap` | `path, days?, includeMerges?, authorEmails?, forceRefresh?` | `RepoActivityHeatmap` | 聚合单仓 52 周提交热力图、连续提交天数、24 小时分布与作者邮箱（含指纹缓存） |
| `overview_global_insights` | `repoPaths, days?, year?, authorEmails?, includeAllAuthors?, includeMerges?, forceRefresh?` | `OverviewGlobalInsights` | 并发（上限 4）聚合跨仓 SHA 去重提交热力图、编码节律、邮箱汇总与各仓体量明细 |
| `overview_day_commits` | `repoPaths, dateYmd, authorEmails?, includeAllAuthors?, includeMerges?` | `Vec<GlobalDayCommitItem>` | 查询指定日期（`YYYY-MM-DD`）的跨仓去重提交明细 |
| `repo_bloat_radar` | `path, churnDays?, staleDays?, staleMinSloc?, growthWeeks?, forceRefresh?` | `RepoBloatRadar` | 扫描高频震荡文件、沉睡大文件及按周净代码规模趋势曲线（含指纹缓存） |
| `repo_file_history` | `path, filePath, skip, limit` | `FileHistoryPage` | 执行 `git log --follow --name-status --numstat` 返回单文件含重命名轨迹的分页提交历史 |
| `repo_file_at_commit` | `path, hash, filePath` | `FileSnapshotResult` | 读取指定提交时的单文件文本快照（含 1 MB 与二进制保护） |
| `repo_restore_file_from_commit` | `path, hash, filePath` | `()` | 将指定历史提交的单文件安全恢复至当前工作区 |
| `repo_file_blame` | `path, filePath, rev?` | `FileBlameResult` | 解析 `git blame --porcelain`（支持 `rev` 穿透追溯与 1 MB / 20,000 行及二进制保护） |
| `repo_commit_files` | `path, hash` | `Vec<CommitFileChange>` | 解析单条提交（含根提交与合并提交）的文件变更清单及 `--numstat` 增删行数 |
| `repo_commit_diff_file` | `path, hash, filePath, ignoreWhitespace?` | `FileDiff` | 读取单条提交中指定文件的只读紧凑 Diff（省略冗余 `raw_patch`，可选 `-w` 忽略空白） |
| `repo_commit_detail` | `path, hash` | `Option<CommitSummary>` | 查询单条提交的完整元数据（作者、时间、父节点、引用与 GPG/SSH 签名状态） |
| `repo_git_config_get` | `path` | `RepoGitConfig` | 读取仓库局部（`.git/config`）、全局（`~/.gitconfig`）与最终生效的签名身份、拉取与换行符配置及来源标注 |
| `repo_git_config_set` | `path, request` | `RepoGitConfig` | 按作用域修改或清除 Git 配置项并防注入校验枚举值与控制字符 |
| `repo_compare_summary` | `path, baseRef, headRef, mode?` | `CompareSummary` | 执行区间对比（默认 `base...head` 共同祖先语义，孤儿分支安全回退 `base..head`；最多返回 200 条提交与完整文件汇总） |
| `repo_compare_diff_file` | `path, baseRef, headRef, filePath, mode?, origPath?, ignoreWhitespace?` | `FileDiff` | 按指定对比模式与 `-w` 选项加载区间单文件只读紧凑 Diff（支持重命名 `origPath` 与 1 MB / 15,000 行保护） |

#### 远端同步、远端配置与可取消克隆（12 个）

| Command | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `repo_fetch` | `path, remote?, auth?` | `SyncResult` | 支持全远端 `--all --prune` 或指定 `remote` 获取，兼容 `AskpassGuard` 临时 HTTPS 鉴权 |
| `repo_pull` | `path, strategy?, autostash?, auth?` | `SyncResult` | 拉取当前分支远端更新（支持 `merge`/`rebase`/`ff-only`、`--autostash` 与 `AskpassGuard`） |
| `repo_push` | `path, expectedBranch?, remote?, setUpstream?, forceWithLease?, auth?` | `SyncResult` | 推送本地提交至指定或默认远端，批量任务校验已确认的分支，保留主分支强推拦截和主上游保护 |
| `repo_remotes` | `path` | `Vec<RemoteInfo>` | 聚合 `git remote -v` 与跟踪分支数，解析协议、主机、网页地址与默认标记 |
| `repo_remote_add` | `path, name, url, pushUrl?, fetchAfter?, auth?` | `RemoteInfo` | 安全新增远端（可配置独立 Push URL 与新增后立即 Fetch） |
| `repo_remote_update` | `path, oldName, newName, fetchUrl, pushUrl?` | `RemoteInfo` | 重命名远端并更新拉取 / 推送 URL |
| `repo_remote_remove` | `path, name` | `()` | 从 `.git/config` 安全移除远端配置 |
| `repo_remote_probe` | `url, repoPath?, auth?` | `RemoteProbeResult` | 执行 `git ls-remote --symref -- <target> HEAD refs/heads/*` 探测连通性、延迟与默认分支 |
| `repo_clone_check_path` | `parentDir, folderName` | `ClonePathCheck` | 校验克隆目标路径可用性（空闲/空目录/非空/已纳管/无效） |
| `repo_clone_start` | `request, auth?` | `CloneStartResult` | 后台启动 `git clone --progress` 任务并通过 `monogit://clone-progress` 推送流式进度与纳管结果 |
| `repo_clone_cancel` | `taskId` | `bool` | 向指定克隆任务发送即时取消信号并在新建目录下执行安全回滚清理 |
| `default_clone_dir` | 无 | `Option<String>` | 读取最近记忆的克隆父目录或回退至系统用户文档目录 |

#### 标签、储藏、文件监听、后台同步、多 Agent Worktree 与外部工具（31 个）

| Command | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `repo_tags` | `path` | `Vec<TagInfo>` | 读取仓库全部标签（轻量标签与附注标签、指向提交及说明） |
| `repo_create_tag` | `path, name, target?, message?, force?` | `()` | 创建轻量或附注标签（支持强制覆写） |
| `repo_delete_tag` | `path, name` | `()` | 删除本地标签 |
| `repo_push_tag` | `path, name, auth?` | `SyncResult` | 推送指定标签至默认远端 |
| `repo_push_tags` | `path, remote?, auth?` | `SyncResult` | 批量推送全部本地标签至指定或默认远端 |
| `repo_delete_remote_tag` | `path, name, auth?` | `SyncResult` | 删除远端指定标签 |
| `repo_stash_list` | `path` | `Vec<StashEntry>` | 读取当前仓库储藏条目列表 |
| `repo_stash_push` | `path, message?, includeUntracked, mode?, paths?` | `()` | 创建储藏（支持 `all`/`keep-index`/`staged` 与指定路径精细储藏） |
| `repo_stash_apply` | `path, reference, restoreIndex?` | `StashApplyResult` | 校验 `stash@{N}` 后应用储藏（可选 `--index`，返回冲突提示） |
| `repo_stash_pop` | `path, reference, restoreIndex?` | `StashApplyResult` | 校验 `stash@{N}` 后弹出储藏（可选 `--index`，冲突时保留条目） |
| `repo_stash_drop` | `path, reference` | `()` | 校验 `stash@{N}` 后删除单条储藏 |
| `repo_stash_clear` | `path` | `()` | 清空当前仓库全部储藏条目 |
| `repo_stash_branch` | `path, reference, branchName` | `()` | 基于指定储藏节点创建并检出新分支 |
| `repo_stash_files` | `path, reference` | `Vec<StashFileChange>` | 列出指定储藏条目包含的已跟踪与未跟踪变更文件及增删行数 |
| `repo_stash_diff_file` | `path, reference, filePath, isUntracked, origPath?, ignoreWhitespace?` | `FileDiff` | 读取储藏条目中指定文件的只读紧凑 Diff（可选 `-w` 忽略空白） |
| `repo_stash_restore_file` | `path, reference, filePath, isUntracked` | `()` | 将储藏中的单个文件恢复到当前工作区 |
| `repo_watch_start` | `path` | `()` | 启动原生 `notify` v9 分级作用域实时监听（含 Linked Worktree 支持与隐藏挂起） |
| `repo_watch_stop` | 无 | `()` | 停止当前仓库文件监听 |
| `repo_auto_fetch_set_targets` | `paths, activePath?` | `()` | 更新后台静默自动获取监听的已打开标签仓库与当前活跃仓库 |
| `repo_auto_fetch_set_paused` | `paused` | `()` | 在前台执行写操作期间暂停或恢复后台静默自动获取调度 |
| `repo_worktrees` | `path` | `Vec<WorktreeInfo>` | 并发枚举全部主/外部 Agent 工作树（识别 Codex / Antigravity / Claude / Cursor、脏状态与领先/合入状态） |
| `repo_worktree_add` | `path, targetPath, mode, branchName?, startPoint?` | `WorktreeInfo` | 创建工作树（`mode` 支持 `new-branch` / `existing-branch` / `detached`） |
| `repo_worktree_remove` | `path, worktreePath, force, unlockIfLocked?, deleteBranch?, forceDeleteBranch?` | `WorktreeRemoveResult` | 安全移除工作树，支持解锁确认、清理运行缓存与可选联动删除本地分支 |
| `repo_worktree_lock` | `path, worktreePath, reason?` | `()` | 锁定非主工作树并记录可选锁定原因 |
| `repo_worktree_unlock` | `path, worktreePath` | `()` | 解锁已锁定的非主工作树 |
| `repo_worktree_merge_and_cleanup` | `mainRepoPath, worktreePath, strategy?, squashCommitMessage?, removeWorktree, deleteBranch` | `WorktreeMergeCleanupResult` | 将工作树分支合入主分支（支持 `--squash` 自动提交），仅在零冲突后按需清理工作树、缓存与本地分支 |
| `repo_worktree_prune` | `path` | `()` | 清理已丢失磁盘目录的失效 Worktree 元数据 |
| `detect_external_tools` | 无 | `DetectedExternalTools` | 探测本机已安装代码编辑器（9 款含 Android Studio / DevEco Studio）与终端（iTerm2/Terminal.app/Warp/Ghostty） |
| `open_in_external_editor` | `filePath, line?, toolId?, customCommand?` | `()` | 参数数组安全拉起外部编辑器并按需定位行号（零 Shell 拼接注入） |
| `open_in_terminal` | `dirPath, toolId?` | `()` | 参数数组安全在指定仓库或 Worktree 目录打开外部终端 |
| `open_in_native_ide` | `dirPath` | `NativeIdeInfo` | 自动识别工程类型并在匹配的 Xcode / Android Studio / DevEco Studio 中打开 |

#### Worktree 全端运行、项目存储与缓存管理（20 个）

| Command | 参数 | 返回值 | 说明 |
| :--- | :--- | :--- | :--- |
| `run_inspect_project` | `mainRepoPath, worktreePath` | `RepoRunInspection` | 探测工作树项目类型（Xcode / Android / Harmony / Tauri / Web / Custom）、运行方案与待同步被忽略文件 |
| `run_list_devices` | `projectKind, worktreePath, mainRepoPath` | `Vec<RunDevice>` | 枚举可用真机与 iOS / Android / 鸿蒙模拟器设备列表 |
| `run_start` | `request` | `RunSessionSnapshot` | 按配置异步启动构建/安装/运行流水线并通过 `monogit://run-event` 推送阶段与日志 |
| `run_stop` | `runId` | `bool` | 向指定运行会话的进程组发送终止信号并标记已停止 |
| `run_list_sessions` | 无 | `Vec<RunSessionSnapshot>` | 读取全部当前及历史运行会话快照 |
| `run_get_logs` | `runId` | `Option<RunLogsResponse>` | 读取指定运行会话的缓冲日志行与元信息 |
| `run_remove_session` | `runId` | `bool` | 移除单条已结束的运行会话记录 |
| `run_clear_sessions` | 无 | `usize` | 一键清空全部已结束的运行会话记录并返回清除数量 |
| `run_stop_device_app` | `runId` | `()` | 强行停止已启动在真机或模拟器上的目标应用进程 |
| `run_shutdown_emulator` | `projectKind, deviceId, emulatorName?, worktreePath, mainRepoPath` | `()` | 关闭已启动的 iOS / Android / 鸿蒙模拟器实例 |
| `run_sync_worktree_files` | `mainRepoPath, worktreePath, relPaths, overwrite` | `BootstrapSyncReport` | 将主工作树中被 `.gitignore` 忽略的本地配置文件安全同步至附属工作树 |
| `run_cache_stats` | 无 | `RunCacheStats` | 统计 `app_data_dir()/run-cache` 下各平台隔离构建缓存体积与条目 |
| `run_cache_clear` | `scope?` | `u64` | 清理全部或指定工作树的隔离构建缓存并返回释放字节数 |
| `cache_scan_repo` | `repoPath, forceRefresh?` | `RepoCacheScanResult` | 扫描单仓源码 / `.git` / 工作树分级缓存（L1/L2/L3）与硬链接/未忽略标记 |
| `cache_scan_overview` | `repoPaths, forceRefresh?` | `OverviewCacheScanResult` | 并发扫描全仓构建缓存、休眠仓与孤儿 Xcode `DerivedData`（单次上限 500 仓，可取消） |
| `cache_scan_cancel` | 无 | `()` | 中止进行中的磁盘缓存扫描任务 |
| `cache_clean_items` | `targets, jobId?` | `CacheCleanResult` | 按目标列表安全清理项目构建/外部/依赖缓存并推送 `monogit://cache-clean-progress` |
| `cache_scan_global` | 无 | `GlobalCacheScanResult` | 扫描本机全局包管理器与构建工具共享缓存占用 |
| `cache_clean_global` | `cacheIds, jobId?` | `CacheCleanResult` | 按白名单清理所选全局工具链共享缓存并推送 `monogit://cache-clean-progress` |
| `cache_git_gc` | `repoPath` | `GitGcResult` | 对指定仓库执行安全的 `git gc` 压缩松散对象并返回压缩前后体积差 |

### 5.2 Tauri 后端事件清单

| Event | 触发源 | Payload / 用途 |
| :--- | :--- | :--- |
| `monogit://repo-changed` | `src-tauri/src/git/watcher.rs` | `{ path, kind, scopes }`（`kind` 为 `"fs"` / `"rescan"` / `"focus-flush"` / `"visibility-flush"`，`scopes` 为 `worktree` / `index` / `refs` / `config` 子集），驱动前端按作用域精准局部刷新 |
| `monogit://auto-fetch-updated` | `src-tauri/src/git/auto_fetch.rs` | `{ changedPaths, fetchedCount }`，后台静默获取发现远端引用实际变化时推送前端局部刷新 |
| `monogit://clone-progress` | `src-tauri/src/git/remote.rs` | `CloneProgressPayload`，以 `100ms` 节流推送克隆进度、阶段、完成纳管记录或错误/取消态 |
| `monogit://open-settings` | `src-tauri/src/tray.rs` | 由原生应用菜单或状态栏托盘菜单「设置…」触发，唤起主窗口并打开设置弹窗 |
| `monogit://flush-drafts` | `src-tauri/src/tray.rs` / `updater.rs` | 窗口隐藏至后台、退出应用或更新重启前触发前端草稿落盘 |
| `monogit://run-event` | `src-tauri/src/runner/mod.rs` | `{ session, appendedLogs }`，以 `80ms` 批处理推送 Worktree 运行阶段切换、服务链接与实时日志 |
| `monogit://cli-open-paths` | `src-tauri/src/lib.rs` | 单实例二次唤醒时向已运行主窗口发送 `Vec<String>` 传入路径 |
| `monogit://open-updater` | `src-tauri/src/tray.rs` | macOS 原生应用菜单「检查更新…」触发，唤起主窗口并打开更新弹窗 |
| `monogit://update-progress` | `src-tauri/src/updater.rs` | `UpdateDownloadProgress`，实时推送更新下载进度、校验阶段与就绪/取消状态 |
| `monogit://cache-clean-progress` | `src-tauri/src/cache/cleaner.rs` | `CacheCleanProgressEvent`（`{ jobId, completed, total, currentPath, freedBytes, done }`），实时推送项目与全局缓存清理进度 |

### 5.3 M3 后续预留扩展接口（规划）
- **M3 后续**：本地 AI 提交摘要与变更审阅命令

---

## 6. 依赖分期清单

为保证零冗余依赖与 `cargo clippy -- -D warnings` 洁净，重型渲染与监听库按阶段接入：

| 阶段 | Rust 依赖 | 前端依赖 | 接入范围 |
| :--- | :--- | :--- | :--- |
| **M0** | `tauri`、`tauri-plugin-{dialog,clipboard-manager,opener}`、`rusqlite`、`tokio`、`serde`、`serde_json`、`uuid` | `react`、`react-dom`、`framer-motion`、`lucide-react`、`clsx`、`tailwind-merge`、`tailwindcss` | 基础壳层、SQLite 持久化、托盘与仓库管理 |
| **M1** | 启用 `tokio` `io-util`（标准输入管道，零新增 crate） | `@tanstack/react-virtual`、`highlight.js`（按需注册 18 种常用语言） | 变更文件列表、Unified/Split 虚拟化 Diff 与 Hunk 级操作 |
| **M2** | `notify`（`tokio` 启用 `sync` 特性支持克隆即时取消） | 复用 `@tanstack/react-virtual` | 工作区自动刷新（M3 升级为原生 `notify` v9 分级作用域实时监听）、提交历史图与远程仓库克隆/配置闭环 |
| **M3（当前）** | 新增 `tauri-plugin-{single-instance,updater}`、`plist` 与 `tokio` `macros`/`time` | 复用 `@tanstack/react-virtual` 与 `@tauri-apps/api/webview` | 多 Agent Worktree 协同、收口与全端一键运行（`lock/unlock`、合入主分支清理、设备枚举与构建缓存管理）、SourceTree/本地目录批量导入、失效仓库重定位、交互式变基（`Pick / Reword / Squash / Fixup / Drop`）、全局拖放文件夹归类与 `monogit .` 命令行工具、应用内双轨检查更新、后台静默自动获取、单仓/跨仓代码统计与膨胀雷达（`repo_stats_cache`）、全仓与单仓项目存储及构建缓存分级扫描清理（`cache/*` + `RepoCacheDialog` + `RepoDiskCacheCard` + 安全 `git gc`）、Diff 流式截断与渲染缓存优化、块级冲突裁决画布、行级暂存/取消/丢弃、全仓历史检索与单文件历史/Blame、变更目录树/多选/草稿持久化与安全批量丢弃、Diff 查找/上下文展开/`-w`/软换行、区间对比审阅、Reflog 恢复中心、仓库/全局 Git 配置、补丁导入/导出、GPG/SSH 签名徽章、托管平台直达、统一命令面板（`⌘K`）、提交补救与变基闭环、外部编辑器/终端/原生 IDE 联动及 27 项快捷键自定义 |
