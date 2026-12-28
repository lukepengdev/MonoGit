# 发布 macOS 通用版

本地开发和自行打包仍可用 `npm run tauri:build`，无需发布私钥。该构建通过 GitHub Releases 检查版本并下载 DMG，需手动替换应用。

## 制作正式包

1. 同步 `package.json`、锁文件、`src-tauri/Cargo.toml` 和 `src-tauri/tauri.conf.json` 的版本，递增 `bundle.macOS.bundleVersion`。在 `CHANGELOG.md` 顶部以 `## 版本号 (日期)` 编写本版说明。
2. 在 macOS 上安装两种架构的 Rust 标准库。使用 rustup 时执行 `rustup target add aarch64-apple-darwin x86_64-apple-darwin`。运行 `npm ci` 和 `npm run verify`。
3. 通过环境变量 `TAURI_SIGNING_PRIVATE_KEY` 提供发布私钥文件路径，通过 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 提供口令。运行 `npm run release:mac`。使用与 [发布配置](../src-tauri/tauri.release.conf.json) 公钥配对的原密钥，私钥与口令应分开备份，不得提交或上传。
4. 在 `release/<版本号>-<构建号>/` 中运行 `shasum -a 256 -c SHA256SUMS`，挂载 DMG 核对应用与更新包的版本、构建号和架构。当前使用本机临时签名，发布页需注明未通过 Apple 公证。应用内更新另行使用 [Tauri 签名](https://v2.tauri.app/plugin/updater/)。

## GitHub Releases

在对应源码提交上使用三段版本号标签（如 `0.5.0`，无 `v` 前缀）。创建 Release 草稿，填写安装说明和本版更新日志，上传本次输出目录中的全部五个文件。

| 附件 | 用途 |
| --- | --- |
| `MonoGit_universal.dmg` | README 直接下载的通用安装包 |
| `MonoGit.app.tar.gz`、`MonoGit.app.tar.gz.sig` | 应用内更新包及签名 |
| `latest.json` | 两种架构共用的更新清单，下载地址指向本次标签 |
| `SHA256SUMS` | 其余四个附件的 SHA-256 校验值 |

确认附件齐全后发布为 Latest 正式版。验证 [下载入口](https://github.com/lukepengdev/MonoGit/releases/latest/download/MonoGit_universal.dmg) 和 [更新清单](https://github.com/lukepengdev/MonoGit/releases/latest/download/latest.json) 与本地产物一致，用旧版本验证升级并确认同版本不重复提示。后续版本保留附件名，勿覆盖历史标签或替换已发布的安装包。
