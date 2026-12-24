# MonoGit

面向 AI 编程时代的极简黑白桌面 Git 客户端，基于 **Tauri 2 + Rust + SQLite + React 18 + TypeScript + Vite 6 + Tailwind CSS 4 + Framer Motion** 构建，遵循 **Mono 2.0（Web 与桌面端）** 设计规范。

## 设计定位

在 AI 高频修改代码与辅助提交的工作流下，Git 客户端的核心价值正从“填表提交”转向**高信噪比的代码变更审阅与分支掌控**。MonoGit 的目标：

- **去杂线、低噪音**：采用纯中性 Zinc 灰阶、大留白与克制的 1px 分层，把视觉焦点彻底留给 Diff 与分支脉络。
- **原生双语与中文友好**：内建简体中文与英文，随系统语言自动切换并在中文界面统一展示地道中文 Git 术语，同步更新 macOS 应用菜单与状态栏托盘菜单。
- **轻量常驻**：依托原生 WebView、虚拟化渲染与异步 Rust Git 执行器，拒绝浏览器内核常驻与无效轮询带来的内存和 CPU 飙升。

## 核心能力

- **多仓库标签与总览台**：顶部自适应仓库标签栏支持拖拽重排、溢出菜单与 `⌘P / ⌘K` 快速切换器；总览台支持分组、置顶、拖拽排序、按变更/待推送/待拉取筛选与批量「全部获取」。
- **高信噪比变更审阅**：支持 Unified / Split 虚拟化 Diff、18 种语言按需子集离线语法高亮、词级差异高亮、文件 / Hunk / 单行（含 Shift 连选）级暂存/取消暂存/丢弃、工作区全幅专职审阅，以及图片对比画布（并排 / 滑动 / 叠加、棋盘与固定浅深底色、SVG 源码切换）与图片画廊。
- **冲突块裁决与外部工具联动**：内联/双栏块级冲突裁决画布支持两路与 diff3 冲突标记，提供逐块 Ours / Theirs / Both / 自定义编辑与批量裁决；自动探测 Cursor、VS Code、Zed、Antigravity、Winc、Xcode、Sublime Text 等编辑器（含自定义命令模板）及 iTerm2、Terminal.app、Warp、Ghostty 等终端，支持定位行号打开并在保存后借 400ms 文件监听自动回流复检。
- **分支、历史检索与代码追溯**：提供多泳道 Commit Graph、5 模式全仓库历史检索（综合 / 提交说明 / 作者 / 路径 / 代码变更 `-S`，支持时间范围、隐藏合并与仅当前分支过滤）、单文件历史（`--follow` 追踪重命名、快照查看与恢复）与逐行 Blame 穿透追溯；覆盖分支与标签完整管理、主动选节点合并与预检、变基工作流、提交补救（Amend / Undo / Reset / Revert / Cherry-pick）以及精细储藏与全幅储藏审阅。
- **远端同步、克隆与初始化**：支持多远端配置与并行推送（主远端 upstream 保护与目标记忆）、Pull 策略选择（`merge` / `rebase` / `ff-only` 与 `--autostash`）、受保护主分支（`main` / `master`）`--force-with-lease` 后端硬拦截、一次性 `GIT_ASKPASS` HTTPS 凭据窗（支持可选交由系统钥匙串托管）、可取消流式克隆、本地仓库初始化（含多语言 `.gitignore` 模板）与快捷忽略规则闭环。
- **多 Agent Worktree 协同**：自动识别主工作树与 Codex / Antigravity / Claude / Cursor 等外部 Agent 工作树，支持无冲突切换工作区上下文、新建、移除与失效元数据清理。
- **原生桌面体验**：支持跟随系统 / 浅色 / 深色主题与界面/代码字号调节、22 项全应用快捷键自定义与冲突检测、关闭窗口后台驻留与 400ms 防抖/失焦降频监听。

## 技术栈

- **桌面宿主与后端**：Tauri 2、Rust（`tokio` 异步进程调度、`rusqlite` WAL 持久化、`notify` / `notify-debouncer-mini` 400ms 防抖文件监听、`tray-icon` 系统托盘）
- **前端界面**：React 18、TypeScript（strict）、Vite 6（开发端口 `1421`）、Tailwind CSS 4、Framer Motion、`@tanstack/react-virtual`（虚拟滚动）、`highlight.js`（按需子集离线语法高亮）、`lucide-react`
- **字体与离线能力**：本地打包 `JetBrains Mono` 字体，零外网 CDN、零本地 Node 桥接服务

## 目录概览

```text
MonoGit/
  index.html / vite.config.ts / vitest.config.ts        前端入口（零 CDN + 首帧防闪烁）、Vite 端口 1421 与 Vitest
  tsconfig*.json / package.json                         TypeScript 严格配置与脚本（含 npm run verify）
  docs/
    PRODUCT_DESIGN.md                                   产品定位、标签式工作台与三栏规范、Mono 2.0 适配细则与路线图
    ARCHITECTURE.md                                     Git CLI 引擎、低内存红线、SQLite 结构、109 个 IPC 契约与事件清单
  src/
    styles/tokens.css & index.css                       Mono 2.0 桌面端令牌（含 7 项例外登记）与 14 档字阶
    components/{layout,ui}/                             标签式多仓库壳层（标签栏/快速切换器/侧栏/顶栏）与 Mono 2.0 组件库
    lib/ & lib/{i18n,shortcuts}/                        Tauri IPC、主题与字号、快捷键自定义、外部工具、桌面驻留与双语体系
    modules/{overview,remote,workspace,settings}/       总览台、克隆/初始化/远端配置、三栏工作台与 4 类专职审阅、设置弹窗
  src-tauri/
    src/{lib.rs,commands/,db/,git/,external_tools.rs,i18n.rs,tray.rs}
                                                        Tauri 2 插件、109 个 IPC Commands、SQLite、Git CLI、外部工具与托盘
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
```

## 项目文档

- 开发协作与工程约束：[AGENTS.md](AGENTS.md)
- 产品设计与路线图：[docs/PRODUCT_DESIGN.md](docs/PRODUCT_DESIGN.md)
- 架构与性能红线：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 更新日志：[CHANGELOG.md](CHANGELOG.md)
- 开源协议：[LICENSE](LICENSE)
- Mono 2.0 桌面端规范：[Mono设计风格指南-Web与桌面端](DevelopDocument/开发指南/Mono设计风格指南-Web与桌面端.md)
- 版本号管理规范：[版本号管理指南](DevelopDocument/开发指南/版本号管理指南.md)
