# 发布 macOS 通用版

本地开发和自行打包仍可用 `npm run tauri:build`，无需发布私钥。该构建通过 GitHub Releases 检查版本并下载 DMG，需手动替换应用。

## 配置签名和自动公证

在 macOS 14 或更高版本上安装 Xcode，在登录钥匙串中安装带私钥的 [Developer ID Application 证书](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/)。可用 `security find-identity -v -p codesigning` 查看完整签名名称。

运行发布命令前，通过本机环境或 CI 的受保护变量提供以下配置。证书私钥、API 密钥文件和口令均不得提交至仓库或作为发布附件上传。

| 环境变量 | 内容 |
| --- | --- |
| `APPLE_SIGNING_IDENTITY` | 包含团队 ID 的完整 Developer ID Application 签名名称 |
| `APPLE_API_KEY`、`APPLE_API_ISSUER` | 同一团队的 App Store Connect API 密钥 ID 和 Issuer ID |
| `APPLE_API_KEY_PATH` | 该团队密钥的 `.p8` 文件绝对路径 |
| `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 应用内更新的私钥路径和口令，须与[发布配置](../src-tauri/tauri.release.conf.json)中的公钥匹配 |

## 制作正式包

1. 同步 `package.json`、锁文件、`src-tauri/Cargo.toml` 和 `src-tauri/tauri.conf.json` 的版本，递增 `bundle.macOS.bundleVersion`。在 `CHANGELOG.md` 顶部以 `## 版本号 (日期)` 编写本版说明。
2. 在 macOS 上安装两种架构的 Rust 标准库。使用 rustup 时执行 `rustup target add aarch64-apple-darwin x86_64-apple-darwin`。运行 `npm ci` 和 `npm run verify`。
3. 运行 `npm run release:mac`。[Tauri](https://v2.tauri.app/distribute/sign/macos/) 签名并公证应用，脚本验证应用票据和分发状态后，单独提交 DMG 公证。DMG 附加票据并验证成功后才会生成校验文件和正式输出目录。
4. 在 `release/<版本号>-<构建号>/` 中运行 `shasum -a 256 -c SHA256SUMS`，挂载 DMG 核对应用与更新包的版本、构建号和架构。上传此目录中的 DMG，构建缓存中的 DMG 尚未附加公证票据。

## GitHub Releases

在对应源码提交上使用三段版本号标签（如 `0.5.0`，无 `v` 前缀）。创建 Release 草稿，填写安装说明和本版更新日志，上传本次输出目录中的全部五个文件。

| 附件 | 用途 |
| --- | --- |
| `MonoGit_universal.dmg` | README 直接下载的通用安装包 |
| `MonoGit.app.tar.gz`、`MonoGit.app.tar.gz.sig` | 应用内更新包及签名 |
| `latest.json` | 两种架构共用的更新清单，下载地址指向本次标签 |
| `SHA256SUMS` | 其余四个附件的 SHA-256 校验值 |

确认附件齐全后发布为 Latest 正式版。验证 [下载入口](https://github.com/lukepengdev/MonoGit/releases/latest/download/MonoGit_universal.dmg) 和 [更新清单](https://github.com/lukepengdev/MonoGit/releases/latest/download/latest.json) 与本地产物一致，用旧版本验证升级并确认同版本不重复提示。后续版本保留附件名，勿覆盖历史标签或替换已发布的安装包。
