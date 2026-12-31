# AGENTS.md

本文件是 MonoGit 的开发协作入口。技术约束以当前源码、工程配置与本文件为准。

## 项目定位

`MonoGit` 是采用 MITNC-1.1 源码可用协议的极简黑白桌面 Git 客户端，专为 AI 编程时代的代码审阅与仓库掌控打造，采用 Tauri 2 + Rust + SQLite + React 18 + TypeScript + Vite 6 + Tailwind CSS 4 + Framer Motion：

- 界面默认跟随系统主题（支持跟随系统 / 浅色 / 深色切换及界面/代码字号调节）与系统语言（支持跟随系统 / 简体中文 / English），同步更新 macOS 原生应用菜单与状态栏托盘菜单。
- 采用单主窗口桌面架构，支持关闭窗口退居后台、顶部状态栏常驻图标（含原生右键菜单，不包含状态栏悬浮小窗）与全应用快捷键自定义。
- 依赖由 `package-lock.json` 与 `src-tauri/Cargo.lock` 锁定；无外网 CDN、无本地 Node 桥接服务。

## 设计风格与 UI 规范

UI 设计、重构、组件样式调整与视觉审计前，**必须读取并遵循**以下共享指南（项目入口不重复抄写完整条款）：

- **Web 与桌面端主规范（优先）**：[Mono设计风格指南-Web与桌面端](DevelopDocument/开发指南/Mono设计风格指南-Web与桌面端.md)（`MW-*` 审计规则、`20px` 卡片圆角、`14px` 桌面字阶、键鼠六态、弹层与表格范式及 Web CSS Variables 模板）。
- **共享内核（色板与通用原则）**：[Mono设计风格指南](DevelopDocument/开发指南/Mono设计风格指南.md)（36 色基础色板、核心哲学 `MP1–MP4`、五色图表映射与中文混排边界）。
- **Git 场景适配与例外登记**：[产品设计文档](docs/PRODUCT_DESIGN.md) 与 `src/styles/tokens.css` 头部例外登记表是唯一权威记录；以 `src/styles/tokens.css` 头部正式登记的 **8 项** Git 桌面端例外为准（涵盖 Overlay 标题栏安全区、列表选中态分级、`RepoSwitcher`、高密度列表收敛与全幅专职审阅、Diff 语法/词级高亮与 `--chart-1..5` 分支泳道、图片审阅画布棋盘与 `--canvas-light`/`--canvas-dark` 固定底色、顶部仓库标签栏与总览台筛选及三档视图、提交活动热力图 `--heatmap-mono-0..4` / `--heatmap-emerald-0..4` 阶梯色）；除此之外，禁止硬编码 hex/rgb 与 Tailwind 裸彩色类。

## 版本号与发布

版本规划、发版、构建号分配、应用内版本日志与对外发布说明维护前，**必须读取并遵循** [版本号管理指南](DevelopDocument/开发指南/版本号管理指南.md)（含第 7 节版本日志与发布说明编写规范）。本应用采用产品里程碑规则：

- **版本号配置落位**：同步 `package.json`、`package-lock.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/tauri.conf.json` 与 `CHANGELOG.md`，核对设置页和浏览器预览的回退版本。构建号使用 `bundle.macOS.bundleVersion`。
- **日志文本底线**：维护应用内版本日志或对外发布说明时严守共享指南底线：**单条一句话（中文约 15~30 字）、一条只说一件事、允许省略次要改动、不写工程术语与菜单路径、分类严格对应「新增 / 优化 / 修复」**。

### 收到「发版」指令时

用户要求「发版」即明确授权执行以下完整流程，包括提交发版相关改动、推送 GitHub、公开正式版和实测升级，无需逐项确认。用户当次另有限定时按限定执行。仅讨论发版、修改流程或要求本地打包时，不触发正式发布。

1. **确认基线。** 先读 [macOS 发布指南](docs/RELEASE.md)，核对分支、远端、工作区和未跟踪文件。以 [GitHub 最新正式版](https://github.com/lukepengdev/MonoGit/releases/latest) 及对应标签提交为基线，检查本次完整差异。发布前下载并校验上一正式版 DMG，留作升级测试。
2. **确定版本。** 优先采用用户指定的版本和构建号。未指定时按共享指南自行定级，构建号取最高已分配值加一，计入测试和作废候选包。同步版本配置，在 `CHANGELOG.md` 顶部写入实际变更，准备中英文发布说明。不得复用已发布版本、移动旧标签或覆盖历史附件。
3. **构建与公证。** 运行 `npm ci` 和 `npm run verify`。确认本机脚本指向本次发布目录后执行 `"$HOME/.tauri/monogit-release.command"`，或按发布指南配置环境后运行 `npm run release:mac`。构建 Apple 芯片和 Intel 通用包，沿用原 Tauri 更新密钥。应用与 DMG 均须通过 Developer ID 签名、Apple 公证（`Accepted`）和公证票据验证。禁止将私钥、口令或本机凭据写入仓库、日志或附件。
4. **验收产物。** 只使用 `release/<版本号>-<构建号>/` 的最终文件。在该目录执行 `shasum -a 256 -c SHA256SUMS`，挂载 DMG 并解开更新包，核对两份应用的内容、标识、版本、构建号、双架构、签名及票据。确认 `latest.json` 的两种架构均指向本次标签下的更新包，并用旧版公钥验证更新签名与版本。发布前检查失败时先修复并复验。
5. **提交并发布。** 确认构建源码与待发布提交一致，仅提交本次相关改动。为发布提交创建无 `v` 前缀的三段版本标签，只向 `github`（`lukepengdev/MonoGit`）推送 `main` 和本次标签，核对远端提交，不推 Gitee。创建 GitHub Release 草稿，填写中英文说明及安装、升级和校验指引。逐项确认 `MonoGit_universal.dmg`、`MonoGit.app.tar.gz`、`MonoGit.app.tar.gz.sig`、`latest.json`、`SHA256SUMS` 上传完整，再发布为 **Latest 正式版**。
6. **验证线上自动更新。** 从 GitHub 的 `releases/latest/download/` 重新下载五个附件并与本地逐一比对。用第 1 步留存的旧版原始应用和临时数据库创建测试分组，隔离单实例通信和重启路径，不操作用户日常副本。确认旧版启动后自动提示新版，实际点击下载、完成验签并重启升级。核对新进程版本、构建号、签名、票据和测试分组，手动复查同版本不再提示。仅检查清单或模拟升级不能代替客户端实测。
7. **回报结果。** 给出 Release、下载和提交链接，分别报告构建、测试、两份公证回执、公开附件及旧版升级结果。遇到登录验证或确需用户决定的阻塞时说明具体原因。若已发布但升级未通过，明确区分发布状态与验收结果，保留现场排查，不覆盖已发布文件。

## 架构、数据与性能红线

- **本地 SQLite 持久化**：生产数据库位于 Tauri `app_data_dir()` 下的 `monogit.sqlite`，通过版本化迁移表 `schema_migrations` 演进（当前包含 `app_kv`、`repo_groups`、`repositories`、`repo_stats_cache`，已演进至迁移 `003_repo_stats_cache`）；测试使用内存库（`:memory:`）或临时目录，不读写用户真实数据。
- **Rust Git CLI 执行约束**：
  - 统一经由 `src-tauri/src/git/mod.rs` 使用 `tokio::process::Command` 异步调用本机 `git`，强制附加 `-c core.quotepath=false`（保证中文路径不转义）与环境变量 `GIT_TERMINAL_PROMPT=0`（防止交互提示挂死子进程）。
  - 所有命令强制携带执行超时与双语错误映射，禁止在主线程或 UI 线程同步阻塞调用。
- **低内存与低 CPU 红线（目标稳态 `< 200 MB`）**：
  - 限制 Tokio 异步运行时为 `worker_threads(4)` 与 `max_blocking_threads(16)`；严禁将万级提交历史或大文件 Diff 全量渲染进 DOM；变更文件列表、提交历史时间轴、大文件 Diff、冲突块裁决画布与单文件历史/Blame 均使用 `@tanstack/react-virtual` 虚拟滚动配合后端分页；历史/工作区变更/储藏/区间对比四类文档流审阅采用视口内按文件懒加载（并发上限 `3`）。
  - Diff 4 处读取接入 `1 MB` 流式截断保护且只读/未跟踪 Diff 省略冗余 `raw_patch`；前端采用 Diff 行 `WeakMap` 缓存、`2,000` 条语法高亮 LRU 缓存与 `WorkspaceSnapshot` 有界 LRU（上限 `16` 个仓库），并在窗口隐藏退居后台时释放非当前仓库的重型 Diff 与空闲缓存。
  - 工作区文件监听（`src-tauri/src/git/watcher.rs`）基于原生 `notify` v9 与 Rust 作用域分级合并线程（`refs` 80ms / `index,config` 140ms / `worktree` 280ms 防抖与上限等待，支持 Linked Worktree 共享 Git 目录监听、分屏可见降频与隐藏/最小化挂起补刷），避免 AI 高频修改工作区时后台空转飙升 CPU。
  - 后台静默自动获取（`src-tauri/src/git/auto_fetch.rs`）默认每 `3` 分钟（可在「设置 → Git」配置 `关闭 / 1 / 3 / 5 / 10` 分钟）按公共 Git 目录去重静默拉取已打开仓库（并发上限 `2`），窗口隐藏或前台正在执行 Git 操作时自动暂停，仅远端引用实际变化时推送 `monogit://auto-fetch-updated`。
  - 多仓库标签只监听当前仓库；其余标签与总览台状态仅在总览可见、标签变化与窗口重新聚焦时经 `repo_status_summary` 批量刷新，禁止为后台仓库开启常驻监听或轮询。
- **Rust / Tauri 后端（167 个 Commands）**：
  - 应用、托盘、命令行与更新：`app_info`、`set_app_locale`、`set_tray_settings_accelerator`、`kv_get`、`kv_set`、`kv_get_all`、`kv_delete`、`take_pending_cli_paths`、`cli_tool_status`、`cli_tool_install`、`cli_tool_uninstall`、`app_check_update`、`app_download_update`、`app_cancel_update_download`、`app_install_and_relaunch`。
  - Git 环境、仓库书签、批量导入与分组排序：`git_environment`、`repo_list`、`repo_add`、`repo_scan_folder`、`repo_scan_sourcetree`、`repo_import_batch`、`repo_classify_paths`、`repo_remove`、`repo_relocate`、`repo_suggest_relocate_dir`、`repo_set_pinned`、`repo_set_platform`、`repo_detect_platforms`、`repo_group_list`、`repo_group_create`、`repo_group_rename`、`repo_group_toggle_collapse`、`repo_group_delete`、`repo_reorder`。
  - 仓库初始化与快捷忽略：`repo_init_check_path`、`repo_init`、`repo_gitignore_preview`、`repo_gitignore_append`、`repo_gitignore_undo`。
  - 工作区变更、行/块级暂存与提交补救：`repo_status`、`repo_status_summary`、`repo_diff_file`、`repo_file_blob`、`repo_file_lines_range`、`repo_stage`、`repo_unstage`、`repo_discard`、`repo_apply_hunk`、`repo_commit`、`repo_commit_amend`、`repo_undo_last_commit`、`repo_reset_preview`、`repo_reset`、`repo_revert`、`repo_revert_abort`、`repo_cherry_pick`、`repo_cherry_pick_abort`、`repo_get_raw_diff`、`repo_export_patch`、`repo_apply_patch_preview`、`repo_apply_patch`。
  - 变基（含交互式变基）、分支、合并与冲突裁决：`repo_rebase_preview`、`repo_rebase`、`repo_rebase_continue`、`repo_rebase_skip`、`repo_rebase_abort`、`repo_interactive_rebase_preview`、`repo_interactive_rebase`、`repo_branches`、`repo_checkout`、`repo_create_branch`、`repo_rename_branch`、`repo_delete_branch`、`repo_checkout_remote_branch`、`repo_delete_remote_branch`、`repo_push_branch`、`repo_push_branches`、`repo_checkout_commit`、`repo_merge`、`repo_merge_preview`、`repo_merge_candidates`、`repo_merge_abort`、`repo_resolve_conflict`、`repo_read_conflict_blocks`、`repo_write_resolved_file`。
  - 历史图谱、Reflog 恢复、统计洞察、区间对比、单文件历史与 Blame：`repo_log_page`、`repo_log_search`、`repo_reflog`、`repo_code_stats`、`repo_activity_heatmap`、`overview_global_insights`、`overview_day_commits`、`repo_bloat_radar`、`repo_file_history`、`repo_file_at_commit`、`repo_restore_file_from_commit`、`repo_file_blame`、`repo_commit_files`、`repo_commit_diff_file`、`repo_commit_detail`、`repo_git_config_get`、`repo_git_config_set`、`repo_compare_summary`、`repo_compare_diff_file`。
  - 远端同步、远端配置与可取消克隆：`repo_fetch`、`repo_pull`、`repo_push`、`repo_remotes`、`repo_remote_add`、`repo_remote_update`、`repo_remote_remove`、`repo_remote_probe`、`repo_clone_check_path`、`repo_clone_start`、`repo_clone_cancel`、`default_clone_dir`。
  - 标签、储藏、文件监听、后台同步、多 Agent Worktree 与外部工具：`repo_tags`、`repo_create_tag`、`repo_delete_tag`、`repo_push_tag`、`repo_push_tags`、`repo_delete_remote_tag`、`repo_stash_list`、`repo_stash_push`、`repo_stash_apply`、`repo_stash_pop`、`repo_stash_drop`、`repo_stash_clear`、`repo_stash_branch`、`repo_stash_files`、`repo_stash_diff_file`、`repo_stash_restore_file`、`repo_watch_start`、`repo_watch_stop`、`repo_auto_fetch_set_targets`、`repo_auto_fetch_set_paused`、`repo_worktrees`、`repo_worktree_add`、`repo_worktree_remove`、`repo_worktree_lock`、`repo_worktree_unlock`、`repo_worktree_merge_and_cleanup`、`repo_worktree_prune`、`detect_external_tools`、`open_in_external_editor`、`open_in_terminal`、`open_in_native_ide`。
  - Worktree 全端运行、项目存储与缓存管理：`run_inspect_project`、`run_list_devices`、`run_start`、`run_stop`、`run_list_sessions`、`run_get_logs`、`run_remove_session`、`run_clear_sessions`、`run_stop_device_app`、`run_shutdown_emulator`、`run_sync_worktree_files`、`run_cache_stats`、`run_cache_clear`、`cache_scan_repo`、`cache_scan_overview`、`cache_scan_cancel`、`cache_clean_items`、`cache_scan_global`、`cache_clean_global`、`cache_git_gc`。
  - 后端推送事件：`monogit://repo-changed`、`monogit://auto-fetch-updated`、`monogit://clone-progress`、`monogit://open-settings`、`monogit://flush-drafts`、`monogit://run-event`、`monogit://cli-open-paths`、`monogit://open-updater`、`monogit://update-progress`、`monogit://cache-clean-progress`。
- **无外网 CDN 与无 Node 桥接**：字体（`src/assets/fonts/JetBrainsMono-*.woff2`）与前端库均通过本地依赖打包，禁止在 `index.html` 或源码中引入外网 CDN；Vite 开发服务器固定端口 **`1421`**。

## 目录结构

| 位置 | 职责 |
| --- | --- |
| `index.html`、`vite.config.ts`、`vitest.config.ts`、`tsconfig*.json`、`clean-cache.command` | 前端入口（零 CDN + 首帧主题/语言脚本）、Vite 6（端口 `1421`）、Vitest、TypeScript 严格模式配置与本地构建缓存清理脚本（`npm run clean`） |
| `LICENSE`、`CHANGELOG.md`、`README.md`、`docs/` | MITNC-1.1 许可协议、更新日志、项目说明、产品设计文档（`PRODUCT_DESIGN.md`）与架构文档（`ARCHITECTURE.md`） |
| `DevelopDocument` | 相对软链接至 `../SharedDevelopDocument`，提供共享设计指南与版本号管理规范 |
| `src/styles/tokens.css`、`src/index.css` | Mono 2.0 桌面端设计令牌（含 Git 例外登记表）与 14 档桌面字阶样式 |
| `src/components/layout/`、`src/components/ui/` | 标签式壳层（`AppShell`/`RepoTabStrip`/`CommandPalette`/`Sidebar`/`TopBar`/`repo-tabs-core`/`repo-tab-drag-core`/`command-palette-core`/`repo-switcher-core`/`repo-sidebar-core`/`sidebar-prefs`/`useSidebarRepoDnd`）与精简 Mono 2.0 共享组件库 |
| `src/lib/`、`src/lib/i18n/`、`src/lib/shortcuts/` | Tauri IPC 封装（含存储/缓存 IPC `cache-api.ts`）、主题三态与界面/代码字号缩放（`theme.tsx`）、桌面关闭驻留与菜单定位（`desktop-behavior.ts`）、外部编辑器/终端偏好（`external-tools.ts`）、动效曲线（`motion.ts`）、可自定义快捷键核心与 Provider（`lib/shortcuts/`）及前后端同步双语 i18n（`lib/i18n/`） |
| `src/modules/overview/`、`src/modules/remote/`、`src/modules/storage/` | 仓库总览台（`OverviewView`/`OverviewInsightsView`/`OverviewContextMenu`/`ImportReposDialog`/`BatchPushDialog`/`RepoMissingDialog`/`DropReposOverlay`/`DropReposSummaryDialog`/`overview-helpers`/`overview-insights-helpers`/`import-repos-helpers`/`batch-push-helpers`/`repo-relocate-helpers`/`drop-repos-helpers`/`useRepoSummaries`）、项目存储与构建缓存清理（`OverviewStorageView`/`RepoCacheDialog`/`RepoDiskCacheCard`/`StorageSharedBlocks`/`storage-helpers`）、托管平台链接（`hosting-links`）与远端/克隆/初始化/凭据弹窗（`InitRepoDialog`/`CloneRepoDialog`/`RemoteConfigDialog`/`CredentialPromptDialog`/`remote-helpers`） |
| `src/modules/workspace/`、`src/modules/runner/`、`src/modules/settings/` | Git 三栏工作台与全幅专职审阅/恢复/统计模式（含变更搜索/筛选/压缩目录树/`⌘⇧`多选/草稿持久化 `changes-tree-helpers`/`commit-drafts`、安全批量丢弃 `DiscardConfirmDialog`、分支与工作树浮窗 `BranchPopover`/`WorktreePopover`、Diff 查找/上下文展开/`-w`/软换行 `DiffFindBar`/`DiffDisplayOptions`、补丁导入导出与配置诊断 `ApplyPatchDialog`/`RepoGitConfigDialog`/`GitConfigForm`/`CommitErrorDialog`/`CommitSignatureBadge`、单仓统计与膨胀雷达 `InsightsView`/`InsightsCharts`/`insights-helpers`/`insights-report`、Reflog 恢复中心 `ReflogDedicatedView`、工作区变更与行级暂存 `ChangesDedicatedReviewView`/`diff-line-patch`、提交审阅 `CommitDedicatedReviewView`、储藏审阅 `StashDedicatedReviewView`、单文件历史与 Blame `FileHistoryDedicatedView`、分支/工作树/双提交区间对比 `CompareDedicatedReviewView`/`CompareReviewPane`、冲突块裁决 `ConflictResolverCanvas`/`conflict-parser`、快照缓存与按域刷新 `workspace-snapshot-cache`/`refresh-helpers`/`useReviewFileDiffs`、提交补救与交互弹窗 `CommitActionDialogs`/`MergeDialog`/`RebaseDialog`/`InteractiveRebaseDialog`/`GitignoreDialog`/`SyncConfirmDialog`/`GitContextMenu`、`WorktreesView`/`WorktreeActionDialogs`、`ImageCompareCanvas` 等）、Worktree 全端运行管理（`useRunManager`/`run-config`/`RunConfigPopover`/`RunSettingsDialog`/`RunLogDrawer`）与居中双栏设置/更新弹窗（`SettingsDialog`/`ShortcutsSection`/`UpdateDialog`/`useAppUpdater`/`updater-helpers`） |
| `src-tauri/src/lib.rs`、`commands/mod.rs`、`tray.rs`、`external_tools.rs`、`cli.rs`、`updater.rs`、`runner/` | Tauri 2 应用启动、原生插件与单实例注册、167 个 IPC Commands、macOS 原生菜单/状态栏与窗口驻留生命周期、外部编辑器/原生 IDE/终端安全拉起、命令行工具管理（`monogit .`）、应用内双轨更新器以及 Worktree 全端探测/设备枚举/进程组构建运行引擎（`runner/{mod,detect,devices,bootstrap,xcode,android,harmony,script}.rs`） |
| `src-tauri/src/db/mod.rs`、`git/{mod,auto_fetch,blame,blob,branch,commit_ops,compare,config,conflict,diff,import,init_ignore,log,patch,rebase,reflog,remote,stash,status,tag,watcher,worktree}.rs`、`git/stats/{mod,sloc,analytics,cache}.rs`、`cache/{mod,rules,scanner,cleaner}.rs`、`i18n.rs` | SQLite WAL 持久化与迁移、异步 Git CLI（状态/Diff/Blob/上下文读取/补丁/仓库配置/区间对比/行与块补丁/提交补救/变基/Reflog 恢复/冲突块解析/历史检索与 Blame/初始化与快捷忽略/远端与克隆/储藏/标签/多 Agent Worktree）、分级作用域文件监听、后台静默拉取、批量扫描导入、代码统计洞察、分级项目存储与构建缓存清理及 Rust 双语本地化 |
| `src-tauri/tauri.conf.json`、`capabilities/default.json`、`locales/` | 窗口元数据（`Overlay` 标题栏、`macOS.minimumSystemVersion: 14.0`）、本地 CSP、最小权限集与 macOS 原生中英本地化（`locales/{zh-Hans,en}.lproj/InfoPlist.strings`） |

`node_modules/`、`dist/`、`src-tauri/target/` 属于生成产物，已被 Git 忽略，禁止直接修改构建产物。

## 本地开发与验证

在项目根目录执行：

```bash
npm install
npm run test
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --all-targets --manifest-path src-tauri/Cargo.toml -- -D warnings
cargo build --manifest-path src-tauri/Cargo.toml
npm run verify
npm run clean
npm run tauri:dev
npm run tauri:build
```

- `npm run verify`：一键串行执行前端单元测试、TypeScript 类型检查与 Vite 构建、Rust 单元测试及 Clippy 零告警检查。
- `npm run clean`：执行 `./clean-cache.command` 一键清理 `src-tauri/target` 与 `dist` 本地构建缓存（支持 `--debug` 参数仅清理调试产物）。
- `npm run tauri:dev`：启动 Tauri 2 桌面开发环境（Vite 端口 `1421`）。

## 工作方式

- 默认使用简体中文沟通；需要代码署名时使用 `Luke Peng`。
- 动手前核对 `git status`、源码与配置文件，保留用户已有未提交改动；存在需求歧义时先澄清，多步任务先说明计划与验证标准。
- 只做与当前需求直接相关的最小改动，遵循既有代码与令牌风格；不顺手重构、格式化或删除无关代码，只清理本次改动产生的孤立内容。
- 只在用户明确要求时执行 `git commit`、`git push` 或发布操作。「发版」指令包含上文正式发布流程所需的提交和推送。提交信息使用中文并符合 Conventional Commits 风格（如 `chore(工程): 初始化仓库与骨架`），不使用 emoji。
- 不在文档中固定测试数量或覆盖率；完成后分别如实说明构建、自动化测试与交互验收的实际执行范围，未执行的验证不得宣称已通过。
