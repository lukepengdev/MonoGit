# MonoGit

面向 AI 编程时代的极简黑白桌面 Git 客户端，基于 **Tauri 2 + Rust + SQLite + React 18 + TypeScript + Vite 6 + Tailwind CSS 4 + Framer Motion** 构建，遵循 **Mono 2.0（Web 与桌面端）** 设计规范。

**[下载 macOS 通用版](https://github.com/lukepengdev/MonoGit/releases/latest/download/MonoGit_universal.dmg)** · [版本说明与校验文件](https://github.com/lukepengdev/MonoGit/releases/latest) · [演示视频 (MP4)](docs/media/monogit-demo.mp4) · [反馈问题](https://github.com/lukepengdev/MonoGit/issues)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/hero-changes-diff-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/hero-changes-diff-light.png" />
  <img alt="MonoGit 工作区变更与分栏 Diff 审阅视图" src="docs/media/hero-changes-diff-light.png" />
</picture>

## 界面预览

![MonoGit 实机功能演示](docs/media/monogit-demo.gif)

> 完整 1080p 演示视频：[docs/media/monogit-demo.mp4](docs/media/monogit-demo.mp4)（涵盖多仓库总览、分栏 Diff 审阅、提交历史图谱、多 Agent Worktree 协同、代码统计与命令面板浅/深色实时切换；以下截图支持随 GitHub 外观自动切换浅色 / 深色）。

### 多仓库总览与平台识别

按「置顶 / 分组」纳管本地仓库，自动识别 iOS、macOS、Android、HarmonyOS、Desktop、Web、Backend、SDK、CLI 等 14 类交付平台单色图标，并聚合变更数与领先/落后状态。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/overview-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/overview-light.png" />
  <img alt="MonoGit 多仓库总览台与 14 类平台单色图标" src="docs/media/overview-light.png" />
</picture>

### 多泳道提交图谱与检查器

1.5px 低饱和五色泳道分支图配合右侧提交检查器与 5 模式全仓库检索，支持 `J`/`K` 快速浏览与一键进入全幅审阅。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/history-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/history-light.png" />
  <img alt="MonoGit 多泳道提交图谱与右侧提交检查器" src="docs/media/history-light.png" />
</picture>

### 多 Agent Worktree 协同

自动识别主工作树与 Codex、Claude Code、Antigravity、Cursor 等外部 Agent 工作树，支持无冲突切换、运行项目与合并回主分支后一键清理。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/worktrees-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/worktrees-light.png" />
  <img alt="MonoGit 多 Agent Worktree 协同视图" src="docs/media/worktrees-light.png" />
</picture>

### 代码统计与 AI 膨胀雷达

呈现代码体量概览、五色语言占比、52 周提交热力图、12 周净规模曲线，以及超大文件 / 高频震荡 / 沉睡大文件三维度膨胀雷达。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/insights-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/insights-light.png" />
  <img alt="MonoGit 代码统计与 AI 膨胀雷达视图" src="docs/media/insights-light.png" />
</picture>

### 块级冲突裁决画布

面对合并冲突自动切换块级裁决画布，支持内联 / 分栏对比、逐块选择 Ours / Theirs / Both 与外部编辑器保存回流复检。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/conflict-resolver-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/media/conflict-resolver-light.png" />
  <img alt="MonoGit 块级冲突裁决画布" src="docs/media/conflict-resolver-light.png" />
</picture>

## 安装与更新

支持 **macOS 14 及以上** 的 Apple 芯片与 Intel Mac，需已安装 Git。打开 DMG，将 MonoGit 拖到“应用程序”文件夹，从那里启动。

从 0.5.1 起，应用和 DMG 安装包均使用 Developer ID 签名并通过 Apple 公证。可在下载目录运行 `shasum -a 256 MonoGit_universal.dmg`，与同一版本的 `SHA256SUMS` 核对。有关首次打开时的系统提示，请参阅 [Apple 的安全打开说明](https://support.apple.com/zh-cn/102445)。

正式版默认在启动时检查更新。发现新版本后，点击顶部的更新提示即可下载，签名及版本校验通过后可选择重启安装。在设置的“环境”页可关闭自动检查或手动检查。

## 设计定位

在 AI 高频修改代码与辅助提交的工作流下，Git 客户端的核心价值正从“填表提交”转向**高信噪比的代码变更审阅与分支掌控**。MonoGit 的目标：

- **去杂线、低噪音**：采用纯中性 Zinc 灰阶、大留白与克制的 1px 分层，把视觉焦点彻底留给 Diff 与分支脉络。
- **原生双语与中文友好**：内建简体中文与英文，随系统语言自动切换并在中文界面统一展示地道中文 Git 术语，同步更新 macOS 应用菜单与状态栏托盘菜单。
- **轻量常驻**：依托原生 WebView、虚拟化渲染与异步 Rust Git 执行器，拒绝浏览器内核常驻与无效轮询带来的内存和 CPU 飙升。

## 核心能力

- **多仓库标签、总览台与批量纳管**：顶部自适应仓库标签栏支持物理拖拽排序、溢出菜单与窗口快捷切换；自动识别 14 类项目平台并展示单色矢量图标（支持手动覆写与关键字检索）；`⌘P` 快速切换仓库，`⌘K` 打开统一命令面板（支持 `>` 操作、`@` 分支、`#` 仓库前缀过滤）；总览台支持「大卡片 / 紧凑卡片 / 高密度列表」三档视图、分组与置顶排序、状态筛选、批量「全部获取」与「批量推送」；支持从 SourceTree 书签与本地目录批量扫描导入、全局拖放文件夹自动归类、终端 `monogit .` 单实例唤起以及失效仓库目录重新定位恢复。
- **高信噪比变更审阅与精细操作**：支持 Unified / Split 虚拟化 Diff、18 种语言按需子集离线语法高亮、词级差异高亮、页内查找（`⌘F`）、上下文按需展开、`-w` 忽略空白、软换行与 `chmod`/EOL 标识；支持变更搜索/筛选/压缩目录树/`⌘⇧` 多选与分仓库草稿持久化，提供文件 / Hunk / 单行（含 Shift 连选）级暂存/取消暂存、安全批量丢弃（核对文件清单、可选保留未跟踪文件或改为储藏）与工作区全幅专职审阅；内置图片对比画布（并排 / 滑动 / 叠加、棋盘与固定浅深底色、SVG 源码切换）与图片画廊，支持 `.patch` 补丁预检导入（含 `--3way`/`--reverse`）与导出。
- **块级冲突裁决与外部工具联动**：内联/双栏块级冲突裁决画布支持两路与 diff3 冲突标记，提供逐块 Ours / Theirs / Both / 自定义编辑与批量裁决；自动探测 Cursor、VS Code、Zed、Antigravity、Winc、Xcode、Sublime Text、Android Studio、DevEco Studio（含系统默认与自定义命令模板）及 iTerm2、Terminal.app、Warp、Ghostty 终端，支持定位行号打开并在保存后借实时文件监听自动回流复检。
- **分支、历史图谱、区间对比与恢复中心**：提供多泳道 Commit Graph、5 模式全仓库历史检索（综合 / 提交说明 / 作者 / 路径 / 代码变更 `-S`，支持时间范围、按日期定位、隐藏合并与仅当前分支过滤）、单文件历史（`--follow` 追踪重命名、快照查看与恢复）与逐行 Blame 穿透追溯；支持分支/工作树/双提交区间对比全幅审阅（`...` / `..`）；覆盖分支与标签完整管理、主动选节点合并与预检、变基与交互式变基（`Pick / Reword / Squash / Fixup / Drop`）、提交补救（Amend / Undo / Reset / Revert / Cherry-pick）、Reflog 恢复中心（标出可抢救孤立提交）、GPG/SSH 签名徽章与精细储藏/全幅储藏审阅。
- **代码统计与 AI 代码膨胀雷达**：单仓「统计」视图（`⌘4`）提供核心代码体量与近 30 天净增删、五色语言构成、52 周提交热力图（Zinc 墨灰/翠绿双色阶，点击按日跳转历史）、12 周净规模曲线，以及「超大文件 Top 20 / 高频震荡 / 沉睡大文件」三维度膨胀雷达与一键复制 AI 瘦身诊断 Markdown 摘要；总览台「统计」子视图聚合跨仓去重贡献热力图、24 小时编码节律与多作者邮箱筛选，由 SQLite 指纹缓存加速。
- **多 Agent Worktree 协同与全端一键运行**：自动识别主工作树与 Codex / Antigravity / Claude / Cursor 等外部 Agent 工作树，支持无冲突切换上下文、新建、锁定/解锁、合并回主分支并一键清理及失效目录自动回退；无需切分支即可直接运行任意工作树中的 Xcode（iOS / macOS）、Android、HarmonyOS、Tauri、Web 或自定义命令项目，支持真机与模拟器选择/启停、忽略文件白名单同步、右侧流式日志抽屉（支持复制报错给 AI）、原生 IDE 直达与隔离构建缓存管理。
- **远端同步、克隆、初始化与 Git 配置**：支持多远端配置与并行推送（主远端 upstream 保护与目标记忆）、Pull 策略选择（`merge` / `rebase` / `ff-only` 与 `--autostash`）、后台定时静默自动获取（默认 3 分钟，可在设置中配置周期）、受保护主分支（`main` / `master`）`--force-with-lease` 后端硬拦截、一次性 `GIT_ASKPASS` HTTPS 凭据窗（可选交由系统钥匙串托管）、可取消流式克隆、本地仓库初始化（多语言 `.gitignore` 模板）、快捷忽略规则闭环、托管平台直达以及仓库/全局 Git 配置管理。
- **原生桌面体验与轻量常驻**：支持跟随系统 / 浅色 / 深色主题与界面/代码字号调节、5 组共 27 项全应用快捷键自定义与冲突检测、关闭窗口后台驻留、基于原生 `notify` 的分级作用域实时监听（含分屏降频与隐藏挂起），以及应用内双轨更新检查与安装包下载。

## 技术栈

- **桌面宿主与后端**：Tauri 2、Rust（`tokio` 异步进程调度、`rusqlite` WAL 持久化、`notify` 分级作用域文件监听、`plist` SourceTree 书签解析、`tray-icon` 系统托盘、`tauri-plugin-updater` 双轨更新与 `tauri-plugin-single-instance` 单实例）
- **前端界面**：React 18、TypeScript（strict）、Vite 6（开发端口 `1421`）、Tailwind CSS 4、Framer Motion、`@tanstack/react-virtual`（虚拟滚动）、`highlight.js`（按需子集离线语法高亮）、`lucide-react`
- **字体与离线能力**：本地打包 `JetBrains Mono` 字体，零外网 CDN、零本地 Node 桥接服务

## 目录概览

```text
MonoGit/
  index.html / vite.config.ts / vitest.config.ts        前端入口（零 CDN + 首帧防闪烁）、Vite 端口 1421 与 Vitest
  tsconfig*.json / package.json / clean-cache.command   TypeScript 严格配置、脚本（verify/clean）与构建缓存清理
  docs/
    PRODUCT_DESIGN.md                                   产品定位、标签式工作台与三栏规范、Mono 2.0 适配细则与路线图
    ARCHITECTURE.md                                     Git CLI 引擎、低内存红线、SQLite 结构、159 个 IPC 契约与事件清单
  src/
    styles/tokens.css & index.css                       Mono 2.0 桌面端令牌（含 8 项例外登记）与 14 档字阶
    components/{layout,ui}/                             标签式多仓库壳层（标签栏/命令面板/侧栏/顶栏）与 Mono 2.0 组件库
    lib/ & lib/{i18n,shortcuts}/                        Tauri IPC、主题与字号、快捷键自定义、外部工具、桌面驻留与双语体系
    modules/{overview,remote,runner,workspace,settings}/
                                                        总览台与跨仓统计、克隆/初始化/远端配置、Worktree 全端运行、三栏工作台与统计/审阅/恢复视图、设置与更新弹窗
  src-tauri/
    src/{lib.rs,commands/,db/,git/,runner/,cli.rs,updater.rs,external_tools.rs,i18n.rs,tray.rs}
                                                        Tauri 2 插件、159 个 IPC Commands、SQLite、Git CLI、全端运行、CLI 工具、更新器、外部工具与托盘
    tauri.conf.json, capabilities/default.json & locales/
                                                        macOS 14.0+ Overlay 窗口配置、最小权限集与原生中英本地化
```

## 环境要求

- macOS 14.0+（需安装 Xcode Command Line Tools；其他平台需对应 Tauri 2 构建环境）
- Node.js 20+ 与 npm
- Rust 工具链（`rustc` / `cargo`）
- 本机已安装 `git` CLI

## 本地开发与验证

```bash
# 1. 安装前端依赖
npm install

# 2. 一键全链路验收（前端单测 + 类型检查/构建 + Rust 单测 + Clippy 零告警）
npm run verify

# 3. 验证带 dist/ 的 Rust 完整编译
cargo build --manifest-path src-tauri/Cargo.toml

# 4. 启动桌面端开发环境（Vite 端口 1421）
npm run tauri:dev

# 5. 打包桌面安装包
npm run tauri:build

# 6. 清理本地构建缓存（支持 --debug 仅清理调试产物）
npm run clean
```

## 项目文档

- 正式版打包与更新发布：[docs/RELEASE.md](docs/RELEASE.md)
- 开发协作与工程约束：[AGENTS.md](AGENTS.md)
- 产品设计与路线图：[docs/PRODUCT_DESIGN.md](docs/PRODUCT_DESIGN.md)
- 架构与性能红线：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 更新日志：[CHANGELOG.md](CHANGELOG.md)
- 许可协议：[MITNC-1.1（MIT + No Capture，源码可用协议）](LICENSE)
- Mono 2.0 桌面端规范：[Mono设计风格指南-Web与桌面端](DevelopDocument/开发指南/Mono设计风格指南-Web与桌面端.md)
- 版本号管理规范：[版本号管理指南](DevelopDocument/开发指南/版本号管理指南.md)
