# AGENTS.md

本文件是 MonoGit 的开发协作入口。技术约束以当前源码、工程配置与本文件为准。

## 项目定位

`MonoGit` 是面向开源的极简黑白桌面 Git 客户端，专为 AI 编程时代的代码审阅与仓库掌控打造，采用 Tauri 2 + Rust + SQLite + React 18 + TypeScript + Vite 6 + Tailwind CSS 4 + Framer Motion：

- 界面默认跟随系统主题（支持跟随系统 / 浅色 / 深色切换及界面/代码字号调节）与系统语言（支持跟随系统 / 简体中文 / English），同步更新 macOS 原生应用菜单与状态栏托盘菜单。
- 采用单主窗口桌面架构，支持关闭窗口退居后台、顶部状态栏常驻图标（含原生右键菜单，不包含状态栏悬浮小窗）与全应用快捷键自定义。
- 依赖由 `package-lock.json` 与 `src-tauri/Cargo.lock` 锁定；无外网 CDN、无本地 Node 桥接服务。

## 设计风格与 UI 规范

UI 设计、重构、组件样式调整与视觉审计前，**必须读取并遵循**以下共享指南（项目入口不重复抄写完整条款）：

- **Web 与桌面端主规范（优先）**：[Mono设计风格指南-Web与桌面端](DevelopDocument/开发指南/Mono设计风格指南-Web与桌面端.md)（`MW-*` 审计规则、`20px` 卡片圆角、`14px` 桌面字阶、键鼠六态、弹层与表格范式及 Web CSS Variables 模板）。
- **共享内核（色板与通用原则）**：[Mono设计风格指南](DevelopDocument/开发指南/Mono设计风格指南.md)（36 色基础色板、核心哲学 `MP1–MP4`、五色图表映射与中文混排边界）。
- **Git 场景适配与例外登记**：[产品设计文档](docs/PRODUCT_DESIGN.md) 与 `src/styles/tokens.css` 头部例外登记表是唯一权威记录；以 `src/styles/tokens.css` 头部正式登记的 **7 项** Git 桌面端例外为准（涵盖 Overlay 标题栏安全区、列表选中态分级、`RepoSwitcher`、高密度列表收敛与全幅专职审阅、Diff 语法/词级高亮与 `--chart-1..5` 分支泳道、图片审阅画布棋盘与 `--canvas-light`/`--canvas-dark` 固定底色、顶部仓库标签栏与总览台筛选）；除此之外，禁止硬编码 hex/rgb 与 Tailwind 裸彩色类。

## 版本号与发布

版本规划、发版、构建号分配、应用内版本日志与对外发布说明维护前，**必须读取并遵循** [版本号管理指南](DevelopDocument/开发指南/版本号管理指南.md)（含第 7 节版本日志与发布说明编写规范）。本应用采用产品里程碑规则：

- **版本号配置落位**：`package.json`（`version`）、`src-tauri/tauri.conf.json`（`version` 与 `bundle.macOS.bundleVersion` 构建号）、`src-tauri/Cargo.toml`（`package.version`）与 `CHANGELOG.md` 保持同步。
- **日志文本底线**：维护应用内版本日志或对外发布说明时严守共享指南底线：**单条一句话（中文约 15~30 字）、一条只说一件事、允许省略次要改动、不写工程术语与菜单路径、分类严格对应「新增 / 优化 / 修复」**。

## 架构、数据与性能红线

- **本地 SQLite 持久化**：生产数据库位于 Tauri `app_data_dir()` 下的 `monogit.sqlite`，通过版本化迁移表 `schema_migrations` 演进（当前包含 `app_kv`、`repo_groups`、`repositories`，已演进至迁移 `002_repo_groups_and_order`）；测试使用内存库（`:memory:`）或临时目录，不读写用户真实数据。
- **Rust Git CLI 执行约束**：
  - 统一经由 `src-tauri/src/git/mod.rs` 使用 `tokio::process::Command` 异步调用本机 `git`，强制附加 `-c core.quotepath=false`（保证中文路径不转义）与环境变量 `GIT_TERMINAL_PROMPT=0`（防止交互提示挂死子进程）。
  - 所有命令强制携带执行超时与双语错误映射，禁止在主线程或 UI 线程同步阻塞调用。
- **低内存与低 CPU 红线（目标稳态 `< 200 MB`）**：
  - 严禁将万级提交历史或大文件 Diff 全量渲染进 DOM；变更文件列表、提交历史时间轴、大文件 Diff、冲突块裁决画布与单文件历史/Blame 均使用 `@tanstack/react-virtual` 虚拟滚动配合后端分页；历史/工作区变更/储藏/区间对比四类文档流审阅采用视口内按文件懒加载（并发上限 `3`）。
  - 工作区文件监听（`notify` + `notify-debouncer-mini`）采用 `400ms` 防抖、高频元数据过滤与窗口失焦降频策略，避免 AI 高频修改工作区时后台空转飙升 CPU。
  - 多仓库标签只监听当前仓库；其余标签与总览台状态仅在总览可见、标签变化与窗口重新聚焦时经 `repo_status_summary` 批量刷新，禁止为后台仓库开启常驻监听或轮询。
- **Rust / Tauri 后端（152 个 Commands）**：
  - 应用、托盘、命令行与更新：`app_info`、`set_app_locale`、`set_tray_settings_accelerator`、`kv_get`、`kv_set`、`kv_get_all`、`kv_delete`、`take_pending_cli_paths`、`cli_tool_status`、`cli_tool_install`、`cli_tool_uninstall`、`app_check_update`、`app_download_update`、`app_cancel_update_download`、`app_install_and_relaunch`。
  - Git 环境、仓库书签、批量导入与分组排序：`git_environment`、`repo_list`、`repo_add`、`repo_scan_folder`、`repo_scan_sourcetree`、`repo_import_batch`、`repo_classify_paths`、`repo_remove`、`repo_relocate`、`repo_suggest_relocate_dir`、`repo_set_pinned`、`repo_group_list`、`repo_group_create`、`repo_group_rename`、`repo_group_toggle_collapse`、`repo_group_delete`、`repo_reorder`。
  - 仓库初始化与快捷忽略：`repo_init_check_path`、`repo_init`、`repo_gitignore_preview`、`repo_gitignore_append`、`repo_gitignore_undo`。
  - 工作区变更、行/块级暂存与提交补救：`repo_status`、`repo_status_summary`、`repo_diff_file`、`repo_file_blob`、`repo_file_lines_range`、`repo_stage`、`repo_unstage`、`repo_discard`、`repo_apply_hunk`、`repo_commit`、`repo_commit_amend`、`repo_undo_last_commit`、`repo_reset_preview`、`repo_reset`、`repo_revert`、`repo_revert_abort`、`repo_cherry_pick`、`repo_cherry_pick_abort`、`repo_get_raw_diff`、`repo_export_patch`、`repo_apply_patch_preview`、`repo_apply_patch`。
  - 变基（含交互式变基）、分支、合并与冲突裁决：`repo_rebase_preview`、`repo_rebase`、`repo_rebase_continue`、`repo_rebase_skip`、`repo_rebase_abort`、`repo_interactive_rebase_preview`、`repo_interactive_rebase`、`repo_branches`、`repo_checkout`、`repo_create_branch`、`repo_rename_branch`、`repo_delete_branch`、`repo_checkout_remote_branch`、`repo_delete_remote_branch`、`repo_push_branch`、`repo_push_branches`、`repo_checkout_commit`、`repo_merge`、`repo_merge_preview`、`repo_merge_candidates`、`repo_merge_abort`、`repo_merge_branch`、`repo_resolve_conflict`、`repo_read_conflict_blocks`、`repo_write_resolved_file`。
  - 历史图谱、Reflog 恢复、区间对比、单文件历史与 Blame：`repo_log_page`、`repo_log_search`、`repo_reflog`、`repo_file_history`、`repo_file_at_commit`、`repo_restore_file_from_commit`、`repo_file_blame`、`repo_commit_files`、`repo_commit_diff_file`、`repo_commit_detail`、`repo_git_config_get`、`repo_git_config_set`、`repo_compare_summary`、`repo_compare_diff_file`。
  - 远端同步、远端配置与可取消克隆：`repo_fetch`、`repo_pull`、`repo_push`、`repo_remotes`、`repo_remote_add`、`repo_remote_update`、`repo_remote_remove`、`repo_remote_probe`、`repo_clone_check_path`、`repo_clone_start`、`repo_clone_cancel`、`default_clone_dir`。
  - 标签、储藏、文件监听、多 Agent Worktree 与外部工具：`repo_tags`、`repo_create_tag`、`repo_delete_tag`、`repo_push_tag`、`repo_push_tags`、`repo_delete_remote_tag`、`repo_stash_list`、`repo_stash_push`、`repo_stash_apply`、`repo_stash_pop`、`repo_stash_drop`、`repo_stash_clear`、`repo_stash_branch`、`repo_stash_files`、`repo_stash_diff_file`、`repo_stash_restore_file`、`repo_watch_start`、`repo_watch_stop`、`repo_worktrees`、`repo_worktree_add`、`repo_worktree_remove`、`repo_worktree_lock`、`repo_worktree_unlock`、`repo_worktree_merge_and_cleanup`、`repo_worktree_prune`、`detect_external_tools`、`open_in_external_editor`、`open_in_terminal`、`open_in_native_ide`。
  - Worktree 全端运行与缓存管理：`run_inspect_project`、`run_list_devices`、`run_start`、`run_stop`、`run_list_sessions`、`run_get_logs`、`run_remove_session`、`run_clear_sessions`、`run_stop_device_app`、`run_shutdown_emulator`、`run_sync_worktree_files`、`run_cache_stats`、`run_cache_clear`。
  - 后端推送事件：`monogit://repo-changed`、`monogit://clone-progress`、`monogit://open-settings`、`monogit://flush-drafts`、`monogit://run-event`、`monogit://cli-open-paths`、`monogit://open-updater`、`monogit://update-progress`。
- **无外网 CDN 与无 Node 桥接**：字体（`src/assets/fonts/JetBrainsMono-*.woff2`）与前端库均通过本地依赖打包，禁止在 `index.html` 或源码中引入外网 CDN；Vite 开发服务器固定端口 **`1421`**。

## 目录结构

| 位置 | 职责 |
| --- | --- |
| `index.html`、`vite.config.ts`、`vitest.config.ts`、`tsconfig*.json` | 前端入口（零 CDN + 首帧主题/语言脚本）、Vite 6（端口 `1421`）、Vitest 与 TypeScript 严格模式配置 |
| `LICENSE`、`CHANGELOG.md`、`README.md`、`docs/` | MIT 协议、更新日志、项目说明、产品设计文档（`PRODUCT_DESIGN.md`）与架构文档（`ARCHITECTURE.md`） |
| `DevelopDocument` | 相对软链接至 `../SharedDevelopDocument`，提供共享设计指南与版本号管理规范 |
| `src/styles/tokens.css`、`src/index.css` | Mono 2.0 桌面端设计令牌（含 Git 例外登记表）与 14 档桌面字阶样式 |
| `src/components/layout/`、`src/components/ui/` | 标签式壳层（`AppShell`/`RepoTabStrip`/`CommandPalette`/`Sidebar`/`TopBar`/`repo-tabs-core`/`command-palette-core`/`repo-switcher-core`/`repo-sidebar-core`/`useSidebarRepoDnd`）与精简 Mono 2.0 共享组件库 |
| `src/lib/`、`src/lib/i18n/`、`src/lib/shortcuts/` | Tauri IPC 封装、主题三态与界面/代码字号缩放（`theme.tsx`）、桌面关闭驻留与菜单定位（`desktop-behavior.ts`）、外部编辑器/终端偏好（`external-tools.ts`）、动效曲线（`motion.ts`）、可自定义快捷键核心与 Provider（`lib/shortcuts/`）及前后端同步双语 i18n（`lib/i18n/`） |
| `src/modules/overview/`、`src/modules/remote/` | 仓库总览台（`OverviewView`/`OverviewContextMenu`/`DropReposOverlay`/`DropReposSummaryDialog`/`overview-helpers`/`drop-repos-helpers`/`useRepoSummaries`）、托管平台链接（`hosting-links`）与远端/克隆/初始化/凭据弹窗（`InitRepoDialog`/`CloneRepoDialog`/`RemoteConfigDialog`/`CredentialPromptDialog`/`remote-helpers`） |
| `src/modules/workspace/`、`src/modules/runner/`、`src/modules/settings/` | Git 三栏工作台与全幅专职审阅/恢复模式（含变更搜索/筛选/压缩目录树/`⌘⇧`多选/草稿持久化 `changes-tree-helpers`/`commit-drafts`、Diff 查找/上下文展开/`-w`/软换行 `DiffFindBar`/`DiffDisplayOptions`、补丁导入导出与诊断 `ApplyPatchDialog`/`RepoGitConfigDialog`/`CommitErrorDialog`/`CommitSignatureBadge`、Reflog 恢复中心 `ReflogDedicatedView`、工作区变更与行级暂存 `ChangesDedicatedReviewView`/`diff-line-patch`、提交审阅 `CommitDedicatedReviewView`、储藏审阅 `StashDedicatedReviewView`、单文件历史与 Blame `FileHistoryDedicatedView`、分支/工作树/双提交区间对比 `CompareDedicatedReviewView`/`CompareReviewPane`、冲突块裁决 `ConflictResolverCanvas`/`conflict-parser`、提交补救与交互弹窗 `CommitActionDialogs`/`MergeDialog`/`RebaseDialog`/`InteractiveRebaseDialog`/`GitignoreDialog`/`SyncConfirmDialog`/`GitContextMenu`、`WorktreesView`/`WorktreeActionDialogs`、`ImageCompareCanvas` 等）、Worktree 全端运行管理（`useRunManager`/`run-config`/`RunConfigPopover`/`RunSettingsDialog`/`RunLogDrawer`）与居中双栏设置/更新弹窗（`SettingsDialog`/`ShortcutsSection`/`UpdateDialog`/`useAppUpdater`/`updater-helpers`） |
| `src-tauri/src/lib.rs`、`commands/mod.rs`、`tray.rs`、`external_tools.rs`、`cli.rs`、`updater.rs`、`runner/` | Tauri 2 应用启动、原生插件与单实例注册、152 个 IPC Commands、macOS 原生菜单/状态栏与窗口驻留生命周期、外部编辑器/原生 IDE/终端安全拉起、命令行工具管理（`monogit .`）、应用内双轨更新器以及 Worktree 全端探测/设备枚举/进程组构建运行引擎（`runner/{mod,detect,devices,bootstrap,xcode,android,harmony,script}.rs`） |
| `src-tauri/src/db/mod.rs`、`git/{mod,blame,blob,branch,commit_ops,compare,config,conflict,diff,init_ignore,log,patch,rebase,reflog,remote,stash,status,tag,watcher,worktree}.rs`、`i18n.rs` | SQLite WAL 持久化与迁移、异步 Git CLI（状态/Diff/Blob/上下文读取/补丁/仓库配置/区间对比/行与块补丁/提交补救/变基/Reflog 恢复/冲突块解析/历史检索与 Blame/初始化与快捷忽略/远端与克隆/储藏/标签/多 Agent Worktree）、防抖文件监听与 Rust 双语本地化 |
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
npm run tauri:dev
npm run tauri:build
```

- `npm run verify`：一键串行执行前端单元测试、TypeScript 类型检查与 Vite 构建、Rust 单元测试及 Clippy 零告警检查。
- `npm run tauri:dev`：启动 Tauri 2 桌面开发环境（Vite 端口 `1421`）。

## 工作方式

- 默认使用简体中文沟通；需要代码署名时使用 `DeveloperDawn`。
- 动手前核对 `git status`、源码与配置文件，保留用户已有未提交改动；存在需求歧义时先澄清，多步任务先说明计划与验证标准。
- 只做与当前需求直接相关的最小改动，遵循既有代码与令牌风格；不顺手重构、格式化或删除无关代码，只清理本次改动产生的孤立内容。
- 只在用户明确要求时执行 `git commit`、`git push` 或发布操作；提交信息使用中文并符合 Conventional Commits 风格（如 `chore(工程): 初始化仓库与骨架`），不使用 emoji。
- 不在文档中固定测试数量或覆盖率；完成后分别如实说明构建、自动化测试与交互验收的实际执行范围，未执行的验证不得宣称已通过。
