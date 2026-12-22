# MonoGit

面向 AI 编程时代的极简黑白桌面 Git 客户端，基于 **Tauri 2 + Rust + SQLite + React 18 + TypeScript + Vite 6 + Tailwind CSS 4 + Framer Motion** 构建，遵循 **Mono 2.0（Web 与桌面端）** 设计规范。

## 设计定位

在 AI 高频修改代码与辅助提交的工作流下，Git 客户端的核心价值正从“填表提交”转向**高信噪比的代码变更审阅与分支掌控**。MonoGit 的目标：

- **去杂线、低噪音**：采用纯中性 Zinc 灰阶、大留白与克制的 1px 分层，把视觉焦点彻底留给 Diff 与分支脉络。
- **原生双语与中文友好**：内建简体中文与英文，并在中文环境下支持「全中文」或「中文界面 + 英文核心 Git 动词（如 `Stage` / `Stash` / `Rebase`）」，兼顾阅读效率与术语准确度。
- **轻量常驻**：依托原生 WKWebView 与异步 Rust Git 执行器，拒绝浏览器内核常驻与无效轮询带来的内存和 CPU 飙升。

## 技术栈

- **桌面宿主与后端**：Tauri 2、Rust（`tokio` 异步进程调度、`rusqlite` WAL 持久化、`tray-icon` 系统托盘）
- **前端界面**：React 18、TypeScript（strict）、Vite 6（开发端口 `1421`）、Tailwind CSS 4、Framer Motion、`lucide-react`
- **字体与离线能力**：本地打包 `JetBrains Mono` 字体，零外网 CDN、零本地 Node 桥接服务

## 目录概览

```text
MonoGit/
  index.html / vite.config.ts / vitest.config.ts  前端入口（零 CDN + 首帧防闪烁）、Vite 端口 1421 与 Vitest
  tsconfig*.json / package.json                   TypeScript 严格配置与脚本（含 npm run verify）
  docs/
    PRODUCT_DESIGN.md                             产品定位、三栏规范、Mono 2.0 适配细则与路线图
    ARCHITECTURE.md                               Git CLI 引擎、低内存红线、SQLite 结构与 IPC 契约
  src/
    styles/tokens.css & index.css                 Mono 2.0 桌面端令牌（含例外登记）与 14 档字阶
    components/{layout,ui}/                       三栏工作台壳层与精简 Mono 2.0 组件库
    lib/ & lib/i18n/                              Tauri IPC 封装、主题、动效与中英双语/术语模式
    modules/{workspace,settings}/                 变更/历史三栏视图与居中双栏设置弹窗
  src-tauri/
    src/{lib.rs,commands/,db/,git/,i18n.rs,tray.rs} Tauri 2 插件、IPC Commands、SQLite、Git CLI 与托盘
    tauri.conf.json & capabilities/default.json   macOS Overlay 标题栏窗口配置与最小权限集
```

## 环境要求

- Node.js 20+ 与 npm
- Rust 工具链（`rustc` / `cargo`）
- 本机已安装 `git` CLI
- macOS 下需安装 Xcode Command Line Tools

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
