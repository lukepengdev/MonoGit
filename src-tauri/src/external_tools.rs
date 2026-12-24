use std::env;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::process::Command;
use tokio::time::timeout;

use crate::i18n::{pick, AppLocale};

const LAUNCH_CHECK_TIMEOUT: Duration = Duration::from_secs(5);
const BLOCKED_SHELL_EXECUTABLES: &[&str] = &[
    "sh",
    "bash",
    "zsh",
    "fish",
    "dash",
    "ksh",
    "csh",
    "tcsh",
    "cmd",
    "cmd.exe",
    "powershell",
    "powershell.exe",
    "pwsh",
    "pwsh.exe",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalToolInfo {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub available: bool,
    pub command_preview: String,
    pub executable_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedExternalTools {
    pub editors: Vec<ExternalToolInfo>,
    pub terminals: Vec<ExternalToolInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchSpec {
    pub program: String,
    pub args: Vec<String>,
    pub wait_for_exit: bool,
}

#[derive(Debug, Clone, Copy)]
struct EditorDef {
    id: &'static str,
    name: &'static str,
    cli_names: &'static [&'static str],
    mac_app_names: &'static [&'static str],
    mac_bundled_rel_bins: &'static [&'static str],
    command_preview: &'static str,
}

#[derive(Debug, Clone, Copy)]
struct TerminalDef {
    id: &'static str,
    name: &'static str,
    cli_names: &'static [&'static str],
    mac_app_names: &'static [&'static str],
    command_preview: &'static str,
}

const EDITOR_DEFS: &[EditorDef] = &[
    EditorDef {
        id: "cursor",
        name: "Cursor",
        cli_names: &["cursor"],
        mac_app_names: &["Cursor"],
        mac_bundled_rel_bins: &["Contents/Resources/app/bin/cursor"],
        command_preview: "cursor --goto {file}:{line}",
    },
    EditorDef {
        id: "vscode",
        name: "VS Code",
        cli_names: &["code"],
        mac_app_names: &["Visual Studio Code"],
        mac_bundled_rel_bins: &["Contents/Resources/app/bin/code"],
        command_preview: "code --goto {file}:{line}",
    },
    EditorDef {
        id: "zed",
        name: "Zed",
        cli_names: &["zed"],
        mac_app_names: &["Zed"],
        mac_bundled_rel_bins: &["Contents/MacOS/cli"],
        command_preview: "zed {file}:{line}",
    },
    EditorDef {
        id: "antigravity",
        name: "Antigravity",
        cli_names: &["antigravity", "agy"],
        mac_app_names: &["Antigravity"],
        mac_bundled_rel_bins: &[
            "Contents/Resources/app/bin/antigravity",
            "Contents/Resources/app/bin/agy",
        ],
        command_preview: "antigravity --goto {file}:{line}",
    },
    EditorDef {
        id: "winc",
        name: "Winc",
        cli_names: &["winc"],
        mac_app_names: &["winc", "Winc"],
        mac_bundled_rel_bins: &["Contents/MacOS/winc"],
        command_preview: "winc {file}:{line}",
    },
    EditorDef {
        id: "xcode",
        name: "Xcode",
        cli_names: &["xed"],
        mac_app_names: &["Xcode"],
        mac_bundled_rel_bins: &[],
        command_preview: "xed --line {line} {file}",
    },
    EditorDef {
        id: "sublime",
        name: "Sublime Text",
        cli_names: &["subl"],
        mac_app_names: &["Sublime Text"],
        mac_bundled_rel_bins: &["Contents/SharedSupport/bin/subl"],
        command_preview: "subl {file}:{line}",
    },
    EditorDef {
        id: "android-studio",
        name: "Android Studio",
        cli_names: &["studio"],
        mac_app_names: &["Android Studio"],
        mac_bundled_rel_bins: &["Contents/MacOS/studio"],
        command_preview: "open -a \"Android Studio\" {file}",
    },
    EditorDef {
        id: "deveco-studio",
        name: "DevEco Studio",
        cli_names: &[],
        mac_app_names: &["DevEco-Studio", "DevEco Studio"],
        mac_bundled_rel_bins: &[],
        command_preview: "open -a DevEco-Studio {file}",
    },
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeIdeInfo {
    pub id: String,
    pub name: String,
    pub target_path: String,
    pub available: bool,
}

const TERMINAL_DEFS: &[TerminalDef] = &[
    TerminalDef {
        id: "iterm2",
        name: "iTerm2",
        cli_names: &[],
        mac_app_names: &["iTerm"],
        command_preview: "open -a iTerm {dir}",
    },
    TerminalDef {
        id: "terminal",
        name: "Terminal.app",
        cli_names: &[],
        mac_app_names: &["Terminal"],
        command_preview: "open -a Terminal {dir}",
    },
    TerminalDef {
        id: "warp",
        name: "Warp",
        cli_names: &[],
        mac_app_names: &["Warp"],
        command_preview: "open -a Warp {dir}",
    },
    TerminalDef {
        id: "ghostty",
        name: "Ghostty",
        cli_names: &["ghostty"],
        mac_app_names: &["Ghostty"],
        command_preview: "open -a Ghostty {dir}",
    },
];

fn search_path_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(path_var) = env::var_os("PATH") {
        dirs.extend(env::split_paths(&path_var));
    }
    #[cfg(target_os = "macos")]
    {
        for extra in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
            let p = PathBuf::from(extra);
            if !dirs.contains(&p) {
                dirs.push(p);
            }
        }
        if let Some(home) = env::var_os("HOME") {
            let local_bin = PathBuf::from(home).join(".local/bin");
            if !dirs.contains(&local_bin) {
                dirs.push(local_bin);
            }
        }
    }
    dirs
}

fn find_cli_in_paths(cli_names: &[&str]) -> Option<PathBuf> {
    let dirs = search_path_dirs();
    for name in cli_names {
        for dir in &dirs {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
            #[cfg(windows)]
            {
                let exe = dir.join(format!("{name}.exe"));
                if exe.is_file() {
                    return Some(exe);
                }
                let cmd = dir.join(format!("{name}.cmd"));
                if cmd.is_file() {
                    return Some(cmd);
                }
            }
        }
    }
    None
}

#[cfg(any(target_os = "macos", test))]
fn find_mac_app_bundle_in_roots(roots: &[PathBuf], app_names: &[&str]) -> Option<PathBuf> {
    for app_name in app_names {
        let bundle_name = format!("{app_name}.app");
        for root in roots {
            let candidate = root.join(&bundle_name);
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    None
}

fn find_mac_app_bundle(app_names: &[&str]) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let mut roots = vec![
            PathBuf::from("/Applications"),
            PathBuf::from("/System/Applications"),
            PathBuf::from("/System/Applications/Utilities"),
            PathBuf::from("/Applications/Utilities"),
        ];
        if let Some(home) = env::var_os("HOME") {
            roots.push(PathBuf::from(home).join("Applications"));
        }
        find_mac_app_bundle_in_roots(&roots, app_names)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app_names;
        None
    }
}

fn find_bundled_mac_bin(bundle: &Path, rel_bins: &[&str]) -> Option<PathBuf> {
    for rel in rel_bins {
        let bundled = bundle.join(rel);
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    None
}

fn resolve_editor_executable(def: &EditorDef) -> (Option<PathBuf>, Option<PathBuf>) {
    let app_bundle = find_mac_app_bundle(def.mac_app_names);
    if let Some(cli) = find_cli_in_paths(def.cli_names) {
        return (Some(cli), app_bundle);
    }
    if let Some(ref bundle) = app_bundle {
        if let Some(bundled) = find_bundled_mac_bin(bundle, def.mac_bundled_rel_bins) {
            return (Some(bundled), app_bundle);
        }
    }
    (None, app_bundle)
}

fn detect_editor(def: &EditorDef) -> ExternalToolInfo {
    let (cli_path, app_bundle) = resolve_editor_executable(def);
    let executable_path = cli_path
        .as_ref()
        .or(app_bundle.as_ref())
        .map(|p| p.to_string_lossy().into_owned());
    let available = executable_path.is_some();

    ExternalToolInfo {
        id: def.id.to_string(),
        name: def.name.to_string(),
        kind: "editor".to_string(),
        available,
        command_preview: def.command_preview.to_string(),
        executable_path,
    }
}

fn detect_terminal(def: &TerminalDef) -> ExternalToolInfo {
    let app_bundle = find_mac_app_bundle(def.mac_app_names);
    let cli_path = find_cli_in_paths(def.cli_names);
    let executable_path = app_bundle
        .as_ref()
        .or(cli_path.as_ref())
        .map(|p| p.to_string_lossy().into_owned());
    let available = executable_path.is_some();

    ExternalToolInfo {
        id: def.id.to_string(),
        name: def.name.to_string(),
        kind: "terminal".to_string(),
        available,
        command_preview: def.command_preview.to_string(),
        executable_path,
    }
}

/// 探测本机已安装的外部编辑器与终端（含系统默认编辑器兜底）。
pub fn detect_external_tools() -> DetectedExternalTools {
    let mut editors: Vec<ExternalToolInfo> = EDITOR_DEFS.iter().map(detect_editor).collect();

    #[cfg(target_os = "macos")]
    let system_preview = "open {file}";
    #[cfg(target_os = "linux")]
    let system_preview = "xdg-open {file}";
    #[cfg(target_os = "windows")]
    let system_preview = "explorer {file}";
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    let system_preview = "open {file}";

    editors.push(ExternalToolInfo {
        id: "system".to_string(),
        name: "System Default".to_string(),
        kind: "editor".to_string(),
        available: true,
        command_preview: system_preview.to_string(),
        executable_path: None,
    });

    let terminals: Vec<ExternalToolInfo> = TERMINAL_DEFS.iter().map(detect_terminal).collect();

    DetectedExternalTools { editors, terminals }
}

/// 安全的类 POSIX 命令分词器（不支持 shell 重定向/管道解释，仅做参数数组拆分）。
pub fn split_command_tokens(template: &str, locale: AppLocale) -> Result<Vec<String>, String> {
    if template.contains('\0') || template.contains('\n') || template.contains('\r') {
        return Err(pick(
            locale,
            "自定义命令不能包含换行或控制字符",
            "Custom command cannot contain newlines or control characters",
        )
        .to_string());
    }

    let mut tokens: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut has_token = false;

    for ch in template.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            has_token = true;
            continue;
        }
        if ch == '\\' && !in_single {
            escaped = true;
            has_token = true;
            continue;
        }
        if ch == '\'' && !in_double {
            in_single = !in_single;
            has_token = true;
            continue;
        }
        if ch == '"' && !in_single {
            in_double = !in_double;
            has_token = true;
            continue;
        }
        if ch.is_whitespace() && !in_single && !in_double {
            if has_token {
                tokens.push(std::mem::take(&mut current));
                has_token = false;
            }
            continue;
        }
        current.push(ch);
        has_token = true;
    }

    if escaped || in_single || in_double {
        return Err(pick(
            locale,
            "自定义命令包含未闭合的引号或转义符",
            "Custom command contains an unclosed quote or trailing escape",
        )
        .to_string());
    }
    if has_token {
        tokens.push(current);
    }
    if tokens.is_empty() {
        return Err(pick(
            locale,
            "自定义编辑器命令不能为空",
            "Custom editor command cannot be empty",
        )
        .to_string());
    }

    Ok(tokens)
}

fn is_blocked_shell_program(program: &str) -> bool {
    let base = Path::new(program)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(program)
        .to_ascii_lowercase();
    BLOCKED_SHELL_EXECUTABLES.contains(&base.as_str())
}

/// 将自定义命令模板按白名单 token（仅 `{file}` 与 `{line}`）展开为安全参数数组。
pub fn build_custom_editor_launch_spec(
    template: &str,
    canonical_file: &str,
    line: Option<u32>,
    locale: AppLocale,
) -> Result<LaunchSpec, String> {
    let tokens = split_command_tokens(template.trim(), locale)?;
    let program = tokens[0].clone();

    if program.contains("{file}") || program.contains("{line}") {
        return Err(pick(
            locale,
            "自定义命令的可执行程序不能使用占位符",
            "Custom command executable cannot contain placeholders",
        )
        .to_string());
    }

    if is_blocked_shell_program(&program) {
        return Err(pick(
            locale,
            "出于安全限制，自定义命令禁止直接调用 Shell 解释器，请直接指定编辑器可执行文件",
            "For security, custom commands cannot invoke a shell interpreter directly; specify the editor binary instead",
        )
        .to_string());
    }

    let mut args = Vec::with_capacity(tokens.len());
    let mut file_injected = false;

    for raw in &tokens[1..] {
        if raw.contains("{file}") {
            file_injected = true;
        }
        let replaced = match line {
            Some(l) => raw
                .replace("{file}", canonical_file)
                .replace("{line}", &l.max(1).to_string()),
            None => {
                // 当未提供行号时，自动裁去 `:{line}` 后缀，避免传入 `:1` 或破坏目录打开
                let stripped = raw.replace(":{line}", "");
                stripped
                    .replace("{file}", canonical_file)
                    .replace("{line}", "1")
            }
        };
        if !replaced.is_empty() {
            args.push(replaced);
        }
    }

    if !file_injected {
        args.push(canonical_file.to_string());
    }

    Ok(LaunchSpec {
        program,
        args,
        wait_for_exit: false,
    })
}

/// 根据编辑器 ID、目标路径与行号构造安全参数数组（纯函数便于单测）。
pub fn build_builtin_editor_launch_spec(
    tool_id: &str,
    cli_path: Option<&Path>,
    mac_app_name: Option<&str>,
    target_path: &str,
    is_dir: bool,
    line: Option<u32>,
) -> LaunchSpec {
    let valid_line = if is_dir { None } else { line.filter(|&l| l > 0) };

    if let Some(cli) = cli_path {
        let program = cli.to_string_lossy().into_owned();
        let args = match tool_id {
            "cursor" | "vscode" | "antigravity" => match valid_line {
                Some(l) => vec!["--goto".to_string(), format!("{target_path}:{l}")],
                None => vec![target_path.to_string()],
            },
            "zed" | "sublime" | "winc" => match valid_line {
                Some(l) => vec![format!("{target_path}:{l}")],
                None => vec![target_path.to_string()],
            },
            "xcode" => match valid_line {
                Some(l) => vec![
                    "--line".to_string(),
                    l.to_string(),
                    target_path.to_string(),
                ],
                None => vec![target_path.to_string()],
            },
            _ => vec![target_path.to_string()],
        };
        return LaunchSpec {
            program,
            args,
            wait_for_exit: false,
        };
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(app_name) = mac_app_name {
            return LaunchSpec {
                program: "/usr/bin/open".to_string(),
                args: vec![
                    "-a".to_string(),
                    app_name.to_string(),
                    target_path.to_string(),
                ],
                wait_for_exit: true,
            };
        }
        LaunchSpec {
            program: "/usr/bin/open".to_string(),
            args: vec![target_path.to_string()],
            wait_for_exit: true,
        }
    }
    #[cfg(target_os = "linux")]
    {
        let _ = mac_app_name;
        LaunchSpec {
            program: "xdg-open".to_string(),
            args: vec![target_path.to_string()],
            wait_for_exit: false,
        }
    }
    #[cfg(target_os = "windows")]
    {
        let _ = mac_app_name;
        LaunchSpec {
            program: "explorer".to_string(),
            args: vec![target_path.to_string()],
            wait_for_exit: false,
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = mac_app_name;
        LaunchSpec {
            program: "open".to_string(),
            args: vec![target_path.to_string()],
            wait_for_exit: true,
        }
    }
}

/// 根据终端 ID 与目录路径构造安全参数数组。
pub fn build_terminal_launch_spec(
    tool_id: &str,
    cli_path: Option<&Path>,
    mac_app_name: Option<&str>,
    dir_path: &str,
) -> LaunchSpec {
    #[cfg(target_os = "macos")]
    {
        let _ = (tool_id, cli_path);
        let app = mac_app_name.unwrap_or("Terminal");
        LaunchSpec {
            program: "/usr/bin/open".to_string(),
            args: vec!["-a".to_string(), app.to_string(), dir_path.to_string()],
            wait_for_exit: true,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = mac_app_name;
        if let Some(cli) = cli_path {
            let program = cli.to_string_lossy().into_owned();
            if tool_id == "ghostty" {
                return LaunchSpec {
                    program,
                    args: vec![format!("--working-directory={dir_path}")],
                    wait_for_exit: false,
                };
            }
            return LaunchSpec {
                program,
                args: vec![dir_path.to_string()],
                wait_for_exit: false,
            };
        }
        LaunchSpec {
            program: "open".to_string(),
            args: vec![dir_path.to_string()],
            wait_for_exit: false,
        }
    }
}

fn validate_existing_path(raw: &str, must_be_dir: bool, locale: AppLocale) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(pick(locale, "目标路径无效", "Invalid target path").to_string());
    }
    let path = Path::new(trimmed);
    if !path.exists() {
        return Err(pick(
            locale,
            "目标路径不存在，无法打开",
            "Target path does not exist",
        )
        .to_string());
    }
    if must_be_dir && !path.is_dir() {
        return Err(pick(
            locale,
            "终端仅支持打开有效目录路径",
            "Terminal can only be opened on an existing directory",
        )
        .to_string());
    }
    Ok(std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()))
}

async fn execute_launch_spec(spec: LaunchSpec, locale: AppLocale) -> Result<(), String> {
    let mut cmd = Command::new(&spec.program);
    cmd.args(&spec.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    if spec.wait_for_exit {
        let output = timeout(LAUNCH_CHECK_TIMEOUT, cmd.output())
            .await
            .map_err(|_| {
                pick(
                    locale,
                    "启动外部工具超时，请检查工具配置",
                    "Timed out launching external tool",
                )
                .to_string()
            })?
            .map_err(|err| match locale {
                AppLocale::ZhCn => format!("无法启动外部工具（{}）: {err}", spec.program),
                AppLocale::En => format!("Failed to launch external tool ({}): {err}", spec.program),
            })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(match (locale, stderr.is_empty()) {
                (AppLocale::ZhCn, true) => format!("外部工具启动失败（{}）", spec.program),
                (AppLocale::ZhCn, false) => format!("外部工具启动失败: {stderr}"),
                (AppLocale::En, true) => format!("External tool failed to launch ({})", spec.program),
                (AppLocale::En, false) => format!("Failed to launch external tool: {stderr}"),
            });
        }
        return Ok(());
    }

    let mut child = cmd.spawn().map_err(|err| match locale {
        AppLocale::ZhCn => format!("无法启动外部工具（{}）: {err}", spec.program),
        AppLocale::En => format!("Failed to launch external tool ({}): {err}", spec.program),
    })?;

    // 短暂检查是否立即异常退出（不阻塞前台长驻应用）
    tokio::time::sleep(Duration::from_millis(80)).await;
    if let Ok(Some(status)) = child.try_wait() {
        if !status.success() {
            let mut stderr_msg = String::new();
            if let Some(mut stderr) = child.stderr.take() {
                use tokio::io::AsyncReadExt;
                let mut buf = Vec::new();
                let _ = stderr.read_to_end(&mut buf).await;
                stderr_msg = String::from_utf8_lossy(&buf).trim().to_string();
            }
            return Err(match (locale, stderr_msg.is_empty()) {
                (AppLocale::ZhCn, true) => format!("外部工具启动失败（{}）", spec.program),
                (AppLocale::ZhCn, false) => format!("外部工具启动失败: {stderr_msg}"),
                (AppLocale::En, true) => format!("External tool failed to launch ({})", spec.program),
                (AppLocale::En, false) => format!("Failed to launch external tool: {stderr_msg}"),
            });
        }
    }

    Ok(())
}

fn is_editor_available_by_id(id: &str) -> bool {
    EDITOR_DEFS
        .iter()
        .find(|def| def.id == id)
        .is_some_and(|def| {
            let (cli, app) = resolve_editor_executable(def);
            cli.is_some() || app.is_some()
        })
}

/// 在目录顶层按 `.xcworkspace` > `.xcodeproj` > `Package.swift` 优先级定位 Xcode 工程入口。
pub fn resolve_xcode_project_target(dir: &Path) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    let mut workspaces: Vec<PathBuf> = Vec::new();
    let mut projects: Vec<PathBuf> = Vec::new();
    let mut package_swift: Option<PathBuf> = None;

    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        if name.ends_with(".xcworkspace") && path.is_dir() {
            workspaces.push(path);
        } else if name.ends_with(".xcodeproj") && path.is_dir() {
            projects.push(path);
        } else if name == "Package.swift" && path.is_file() {
            package_swift = Some(path);
        }
    }

    workspaces.sort();
    projects.sort();
    workspaces
        .into_iter()
        .next()
        .or_else(|| projects.into_iter().next())
        .or(package_swift)
}

/// 根据目录特征识别匹配的原生 IDE（Xcode / DevEco Studio / Android Studio）。
pub fn detect_native_ide_for_dir(dir: &Path) -> Option<NativeIdeInfo> {
    if !dir.is_dir() {
        return None;
    }
    if let Some(xcode_target) = resolve_xcode_project_target(dir) {
        return Some(NativeIdeInfo {
            id: "xcode".to_string(),
            name: "Xcode".to_string(),
            target_path: xcode_target.to_string_lossy().into_owned(),
            available: is_editor_available_by_id("xcode"),
        });
    }
    if dir.join("AppScope/app.json5").is_file()
        || dir.join("hvigorfile.ts").is_file()
        || dir.join("build-profile.json5").is_file()
    {
        return Some(NativeIdeInfo {
            id: "deveco-studio".to_string(),
            name: "DevEco Studio".to_string(),
            target_path: dir.to_string_lossy().into_owned(),
            available: is_editor_available_by_id("deveco-studio"),
        });
    }
    if dir.join("gradlew").is_file()
        || dir.join("settings.gradle.kts").is_file()
        || dir.join("settings.gradle").is_file()
    {
        return Some(NativeIdeInfo {
            id: "android-studio".to_string(),
            name: "Android Studio".to_string(),
            target_path: dir.to_string_lossy().into_owned(),
            available: is_editor_available_by_id("android-studio"),
        });
    }
    None
}

/// 使用项目匹配的原生 IDE 打开仓库/工作树目录或工程文件。
pub async fn open_in_native_ide(
    dir_path: &str,
    locale: AppLocale,
) -> Result<NativeIdeInfo, String> {
    let canonical = validate_existing_path(dir_path, true, locale)?;
    let info = detect_native_ide_for_dir(&canonical).ok_or_else(|| {
        pick(
            locale,
            "当前工作树未识别到 Xcode、Android Studio 或 DevEco Studio 工程特征",
            "No Xcode, Android Studio, or DevEco Studio project markers were detected in this directory",
        )
        .to_string()
    })?;

    if !info.available {
        return Err(match locale {
            AppLocale::ZhCn => format!("未在本机检测到 {}，请先安装对应原生 IDE", info.name),
            AppLocale::En => format!("{} was not detected on this machine", info.name),
        });
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(def) = EDITOR_DEFS.iter().find(|d| d.id == info.id) {
            if let Some(bundle) = find_mac_app_bundle(def.mac_app_names) {
                let app_name = bundle
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .or_else(|| def.mac_app_names.first().copied())
                    .unwrap_or(&info.name);
                let spec = LaunchSpec {
                    program: "/usr/bin/open".to_string(),
                    args: vec![
                        "-a".to_string(),
                        app_name.to_string(),
                        info.target_path.clone(),
                    ],
                    wait_for_exit: true,
                };
                execute_launch_spec(spec, locale).await?;
                return Ok(info);
            }
        }
    }

    open_in_external_editor(&info.target_path, None, Some(&info.id), None, locale).await?;
    Ok(info)
}

/// 在外部代码编辑器中打开指定文件或目录（支持可选行号与自定义命令模板）。
pub async fn open_in_external_editor(
    file_path: &str,
    line: Option<u32>,
    tool_id: Option<&str>,
    custom_command: Option<&str>,
    locale: AppLocale,
) -> Result<(), String> {
    let canonical = validate_existing_path(file_path, false, locale)?;
    let is_dir = canonical.is_dir();
    let canonical_str = canonical.to_string_lossy().into_owned();

    let requested_id = tool_id.map(str::trim).filter(|s| !s.is_empty());

    let spec = if requested_id == Some("custom")
        || (requested_id.is_none()
            && custom_command
                .map(str::trim)
                .is_some_and(|cmd| !cmd.is_empty()))
    {
        let template = custom_command
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                pick(
                    locale,
                    "请先在设置中填写自定义编辑器命令模板",
                    "Please configure a custom editor command template in Settings first",
                )
                .to_string()
            })?;
        build_custom_editor_launch_spec(template, &canonical_str, if is_dir { None } else { line }, locale)?
    } else if requested_id == Some("system") {
        build_builtin_editor_launch_spec("system", None, None, &canonical_str, is_dir, line)
    } else {
        let selected_def = if let Some(id) = requested_id.filter(|&id| id != "auto") {
            EDITOR_DEFS.iter().find(|def| def.id == id).ok_or_else(|| {
                pick(locale, "不支持的编辑器类型", "Unsupported editor identifier").to_string()
            })?
        } else {
            // 自动选择第一个本机可用的内置编辑器
            match EDITOR_DEFS
                .iter()
                .find(|def| {
                    let (cli, app) = resolve_editor_executable(def);
                    cli.is_some() || app.is_some()
                }) {
                Some(def) => def,
                None => {
                    let fallback = build_builtin_editor_launch_spec(
                        "system",
                        None,
                        None,
                        &canonical_str,
                        is_dir,
                        line,
                    );
                    return execute_launch_spec(fallback, locale).await;
                }
            }
        };

        let (cli_path, app_bundle) = resolve_editor_executable(selected_def);
        if cli_path.is_none() && app_bundle.is_none() {
            return Err(match locale {
                AppLocale::ZhCn => format!("未在本机检测到 {}，请在设置中切换其他编辑器", selected_def.name),
                AppLocale::En => format!("{} was not detected on this machine; pick another editor in Settings", selected_def.name),
            });
        }
        let mac_app = app_bundle.as_deref().and_then(|bundle| {
            bundle
                .file_stem()
                .and_then(|s| s.to_str())
                .or_else(|| selected_def.mac_app_names.first().copied())
        });
        let xcode_dir_project = if selected_def.id == "xcode" && is_dir {
            resolve_xcode_project_target(&canonical)
        } else {
            None
        };
        let (effective_target, effective_cli) = if let Some(proj_path) = xcode_dir_project {
            (
                proj_path.to_string_lossy().into_owned(),
                if cfg!(target_os = "macos") && mac_app.is_some() {
                    None
                } else {
                    cli_path.as_deref()
                },
            )
        } else {
            (canonical_str.clone(), cli_path.as_deref())
        };
        build_builtin_editor_launch_spec(
            selected_def.id,
            effective_cli,
            mac_app,
            &effective_target,
            is_dir,
            line,
        )
    };

    execute_launch_spec(spec, locale).await
}

/// 在外部终端中打开指定目录。
pub async fn open_in_terminal(
    dir_path: &str,
    tool_id: Option<&str>,
    locale: AppLocale,
) -> Result<(), String> {
    let canonical = validate_existing_path(dir_path, true, locale)?;
    let canonical_str = canonical.to_string_lossy().into_owned();
    let requested_id = tool_id.map(str::trim).filter(|s| !s.is_empty() && *s != "auto");

    let selected_def = if let Some(id) = requested_id {
        TERMINAL_DEFS
            .iter()
            .find(|def| def.id == id)
            .ok_or_else(|| {
                pick(locale, "不支持的终端类型", "Unsupported terminal identifier").to_string()
            })?
    } else {
        TERMINAL_DEFS
            .iter()
            .find(|def| {
                find_mac_app_bundle(def.mac_app_names).is_some()
                    || find_cli_in_paths(def.cli_names).is_some()
            })
            .unwrap_or(&TERMINAL_DEFS[1])
    };

    let app_bundle = find_mac_app_bundle(selected_def.mac_app_names);
    let cli_path = find_cli_in_paths(selected_def.cli_names);
    if app_bundle.is_none() && cli_path.is_none() {
        return Err(match locale {
            AppLocale::ZhCn => format!("未在本机检测到 {}，请在设置中切换其他终端", selected_def.name),
            AppLocale::En => format!("{} was not detected on this machine; pick another terminal in Settings", selected_def.name),
        });
    }

    let mac_app = app_bundle
        .as_ref()
        .and_then(|_| selected_def.mac_app_names.first().copied());
    let spec = build_terminal_launch_spec(
        selected_def.id,
        cli_path.as_deref(),
        mac_app,
        &canonical_str,
    );

    execute_launch_spec(spec, locale).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_builtin_editor_args_with_and_without_line() {
        let cli = Path::new("/usr/local/bin/cursor");
        let with_line = build_builtin_editor_launch_spec(
            "cursor",
            Some(cli),
            Some("Cursor"),
            "/tmp/repo/src/a b.ts",
            false,
            Some(42),
        );
        assert_eq!(with_line.program, "/usr/local/bin/cursor");
        assert_eq!(with_line.args, vec!["--goto", "/tmp/repo/src/a b.ts:42"]);

        let for_dir = build_builtin_editor_launch_spec(
            "cursor",
            Some(cli),
            Some("Cursor"),
            "/tmp/repo",
            true,
            Some(42),
        );
        assert_eq!(for_dir.args, vec!["/tmp/repo"]);

        let zed = build_builtin_editor_launch_spec(
            "zed",
            Some(Path::new("/usr/local/bin/zed")),
            Some("Zed"),
            "/tmp/repo/a.rs",
            false,
            Some(12),
        );
        assert_eq!(zed.args, vec!["/tmp/repo/a.rs:12"]);

        let xed = build_builtin_editor_launch_spec(
            "xcode",
            Some(Path::new("/usr/bin/xed")),
            Some("Xcode"),
            "/tmp/repo/App.swift",
            false,
            Some(88),
        );
        assert_eq!(xed.args, vec!["--line", "88", "/tmp/repo/App.swift"]);
    }

    #[test]
    fn builds_winc_launch_spec_with_line_dir_and_mac_app_fallback() {
        let cli = Path::new("/Applications/winc.app/Contents/MacOS/winc");
        let with_line = build_builtin_editor_launch_spec(
            "winc",
            Some(cli),
            Some("winc"),
            "/tmp/repo/src/main.rs",
            false,
            Some(27),
        );
        assert_eq!(with_line.program, "/Applications/winc.app/Contents/MacOS/winc");
        assert_eq!(with_line.args, vec!["/tmp/repo/src/main.rs:27"]);
        assert!(!with_line.wait_for_exit);

        let without_line = build_builtin_editor_launch_spec(
            "winc",
            Some(cli),
            Some("winc"),
            "/tmp/repo/src/main.rs",
            false,
            None,
        );
        assert_eq!(without_line.args, vec!["/tmp/repo/src/main.rs"]);

        let for_dir = build_builtin_editor_launch_spec(
            "winc",
            Some(cli),
            Some("winc"),
            "/tmp/repo",
            true,
            Some(27),
        );
        assert_eq!(for_dir.args, vec!["/tmp/repo"]);

        #[cfg(target_os = "macos")]
        {
            let fallback = build_builtin_editor_launch_spec(
                "winc",
                None,
                Some("winc"),
                "/tmp/repo/src/main.rs",
                false,
                Some(27),
            );
            assert_eq!(fallback.program, "/usr/bin/open");
            assert_eq!(fallback.args, vec!["-a", "winc", "/tmp/repo/src/main.rs"]);
            assert!(fallback.wait_for_exit);
        }
    }

    #[test]
    fn detects_winc_app_bundle_and_bundled_cli_in_custom_roots() {
        let winc_def = EDITOR_DEFS
            .iter()
            .find(|def| def.id == "winc")
            .expect("winc should be registered");

        for app_dir_name in ["winc.app", "Winc.app"] {
            let root = tempfile::tempdir().expect("temp dir");
            let bundled_bin = root
                .path()
                .join(app_dir_name)
                .join("Contents/MacOS/winc");
            std::fs::create_dir_all(bundled_bin.parent().expect("bin parent"))
                .expect("create bundle dir");
            std::fs::File::create(&bundled_bin).expect("create stub winc binary");

            let roots = vec![root.path().to_path_buf()];
            let found_bundle = find_mac_app_bundle_in_roots(&roots, winc_def.mac_app_names)
                .expect("winc bundle should be detected");
            assert!(found_bundle.is_dir());
            assert_eq!(
                found_bundle
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(str::to_ascii_lowercase)
                    .as_deref(),
                Some("winc.app"),
            );

            let found_bin = find_bundled_mac_bin(&found_bundle, winc_def.mac_bundled_rel_bins)
                .expect("bundled winc cli should be detected");
            assert!(found_bin.is_file());
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                assert_eq!(
                    std::fs::metadata(&found_bundle).expect("found meta").ino(),
                    std::fs::metadata(root.path().join(app_dir_name))
                        .expect("expected meta")
                        .ino(),
                );
                assert_eq!(
                    std::fs::metadata(&found_bin).expect("found bin meta").ino(),
                    std::fs::metadata(&bundled_bin)
                        .expect("expected bin meta")
                        .ino(),
                );
            }
        }
    }

    #[test]
    fn splits_and_substitutes_custom_command_safely_without_shell() {
        let spec = build_custom_editor_launch_spec(
            "\"/Applications/My Editor/bin/ed\" --goto {file}:{line}",
            "/tmp/my repo/file;rm -rf.ts",
            Some(19),
            AppLocale::En,
        )
        .expect("custom command should parse");

        assert_eq!(spec.program, "/Applications/My Editor/bin/ed");
        assert_eq!(
            spec.args,
            vec!["--goto", "/tmp/my repo/file;rm -rf.ts:19"]
        );

        let no_line = build_custom_editor_launch_spec(
            "code --goto {file}:{line}",
            "/tmp/repo",
            None,
            AppLocale::En,
        )
        .expect("custom command without line should parse");
        assert_eq!(no_line.args, vec!["--goto", "/tmp/repo"]);

        // 缺少 {file} 占位符时自动追加路径为独立参数
        let appended = build_custom_editor_launch_spec(
            "subl -n",
            "/tmp/repo/a.txt",
            None,
            AppLocale::En,
        )
        .expect("append file");
        assert_eq!(appended.args, vec!["-n", "/tmp/repo/a.txt"]);
    }

    #[test]
    fn rejects_shell_interpreters_and_malformed_custom_templates() {
        assert!(build_custom_editor_launch_spec(
            "sh -c 'cursor {file}'",
            "/tmp/a.ts",
            Some(1),
            AppLocale::En,
        )
        .is_err());
        assert!(build_custom_editor_launch_spec(
            "/bin/zsh -c 'echo {file}'",
            "/tmp/a.ts",
            Some(1),
            AppLocale::En,
        )
        .is_err());
        assert!(build_custom_editor_launch_spec(
            "cursor \"unclosed {file}",
            "/tmp/a.ts",
            Some(1),
            AppLocale::En,
        )
        .is_err());
        assert!(build_custom_editor_launch_spec(
            "cursor\nrm -rf /",
            "/tmp/a.ts",
            Some(1),
            AppLocale::En,
        )
        .is_err());
        assert!(build_custom_editor_launch_spec(
            "{file} --flag",
            "/tmp/a.ts",
            Some(1),
            AppLocale::En,
        )
        .is_err());
    }

    #[test]
    fn detect_external_tools_includes_system_fallback_and_expected_catalog() {
        let detected = detect_external_tools();
        let editor_ids: Vec<&str> = detected.editors.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(
            editor_ids,
            vec![
                "cursor",
                "vscode",
                "zed",
                "antigravity",
                "winc",
                "xcode",
                "sublime",
                "android-studio",
                "deveco-studio",
                "system",
            ]
        );
        let winc = detected
            .editors
            .iter()
            .find(|e| e.id == "winc")
            .expect("winc entry should exist");
        assert_eq!(winc.name, "Winc");
        assert_eq!(winc.command_preview, "winc {file}:{line}");
        if Path::new("/Applications/winc.app/Contents/MacOS/winc").is_file() {
            assert!(winc.available);
            assert!(winc.executable_path.is_some());
        }
        assert!(detected
            .editors
            .iter()
            .find(|e| e.id == "system")
            .is_some_and(|e| e.available));

        let term_ids: Vec<&str> = detected.terminals.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(term_ids, vec!["iterm2", "terminal", "warp", "ghostty"]);
    }

    #[test]
    fn validates_missing_paths_before_launch() {
        let res = validate_existing_path(
            "/nonexistent/monogit/path/does/not/exist",
            false,
            AppLocale::En,
        );
        assert!(res.is_err());

        let tmp = tempfile::NamedTempFile::new().expect("temp file");
        let dir_err = validate_existing_path(
            &tmp.path().to_string_lossy(),
            true,
            AppLocale::En,
        );
        assert!(dir_err.is_err());
    }

    #[test]
    fn resolves_xcode_project_target_with_workspace_priority() {
        let dir = tempfile::tempdir().expect("temp dir");
        std::fs::write(dir.path().join("Package.swift"), "// swift-tools-version:6.0")
            .expect("write Package.swift");
        assert_eq!(
            resolve_xcode_project_target(dir.path()),
            Some(dir.path().join("Package.swift"))
        );

        std::fs::create_dir_all(dir.path().join("Demo.xcodeproj")).expect("create xcodeproj");
        assert_eq!(
            resolve_xcode_project_target(dir.path()),
            Some(dir.path().join("Demo.xcodeproj"))
        );

        std::fs::create_dir_all(dir.path().join("Demo.xcworkspace")).expect("create xcworkspace");
        assert_eq!(
            resolve_xcode_project_target(dir.path()),
            Some(dir.path().join("Demo.xcworkspace"))
        );
    }

    #[test]
    fn detects_native_ide_markers_for_xcode_harmony_and_android() {
        let xcode_dir = tempfile::tempdir().expect("xcode dir");
        std::fs::create_dir_all(xcode_dir.path().join("App.xcodeproj")).expect("xcodeproj");
        let xcode_ide = detect_native_ide_for_dir(xcode_dir.path()).expect("xcode ide");
        assert_eq!(xcode_ide.id, "xcode");
        assert!(xcode_ide.target_path.ends_with("App.xcodeproj"));

        let harmony_dir = tempfile::tempdir().expect("harmony dir");
        std::fs::create_dir_all(harmony_dir.path().join("AppScope")).expect("AppScope");
        std::fs::write(harmony_dir.path().join("AppScope/app.json5"), "{}").expect("app.json5");
        let harmony_ide = detect_native_ide_for_dir(harmony_dir.path()).expect("harmony ide");
        assert_eq!(harmony_ide.id, "deveco-studio");

        let android_dir = tempfile::tempdir().expect("android dir");
        std::fs::write(android_dir.path().join("settings.gradle.kts"), "").expect("gradle");
        let android_ide = detect_native_ide_for_dir(android_dir.path()).expect("android ide");
        assert_eq!(android_ide.id, "android-studio");

        let web_dir = tempfile::tempdir().expect("web dir");
        std::fs::write(web_dir.path().join("package.json"), "{}").expect("package.json");
        assert!(detect_native_ide_for_dir(web_dir.path()).is_none());
    }
}
