use std::collections::HashSet;
use std::env;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::i18n::{pick, AppLocale};

pub const CLI_MANAGED_MARKER: &str = "# Managed by MonoGit";
pub const CLI_OPEN_PATHS_EVENT: &str = "monogit://cli-open-paths";
pub const SYSTEM_CLI_PATH: &str = "/usr/local/bin/monogit";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliToolStatus {
    pub installed: bool,
    pub install_path: Option<String>,
    pub managed_by_monogit: bool,
    pub in_path: bool,
    pub app_executable: String,
    pub recommended_path: String,
    pub user_fallback_path: String,
    pub path_export_hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliInstallResult {
    pub status: CliToolStatus,
    pub permission_denied: bool,
    pub message: String,
}

pub fn user_fallback_cli_path() -> PathBuf {
    if let Some(home) = env::var_os("HOME").filter(|h| !h.is_empty()) {
        return PathBuf::from(home).join(".local/bin/monogit");
    }
    PathBuf::from("~/.local/bin/monogit")
}

pub fn detect_app_bundle_path(exe: &Path) -> Option<String> {
    let macos_dir = exe.parent()?;
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name().and_then(|s| s.to_str()) != Some("Contents") {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    let bundle_name = bundle_dir.file_name().and_then(|s| s.to_str())?;
    if bundle_name.ends_with(".app") {
        return Some(bundle_dir.to_string_lossy().into_owned());
    }
    None
}

fn posix_single_quote(raw: &str) -> String {
    format!("'{}'", raw.replace('\'', "'\"'\"'"))
}

pub fn render_cli_wrapper_script(app_executable: &str, app_bundle_path: Option<&str>) -> String {
    let quoted_exe = posix_single_quote(app_executable);
    let quoted_bundle = posix_single_quote(app_bundle_path.unwrap_or(""));
    format!(
        r#"#!/bin/sh
{marker}
set -eu

APP_EXE={quoted_exe}
APP_BUNDLE={quoted_bundle}

resolve_path() {{
  target="$1"
  if [ -d "$target" ]; then
    (cd -- "$target" 2>/dev/null && pwd -P)
    return 0
  fi
  if [ -e "$target" ]; then
    parent_dir=$(dirname -- "$target")
    base_name=$(basename -- "$target")
    abs_parent=$(cd -- "$parent_dir" 2>/dev/null && pwd -P)
    printf '%s/%s\n' "$abs_parent" "$base_name"
    return 0
  fi
  return 1
}}

if [ $# -eq 0 ]; then
  set -- "."
fi

FIRST=1
for item in "$@"; do
  resolved=$(resolve_path "$item" || printf '%s' "$item")
  if [ "$FIRST" -eq 1 ]; then
    set -- "--open" "$resolved"
    FIRST=0
  else
    set -- "$@" "--open" "$resolved"
  fi
done

if [ -n "$APP_BUNDLE" ] && [ -d "$APP_BUNDLE" ]; then
  open -na "$APP_BUNDLE" --args "$@"
else
  ("$APP_EXE" "$@" >/dev/null 2>&1 &)
fi
"#,
        marker = CLI_MANAGED_MARKER,
    )
}

/// 从冷启动参数或单实例二次唤醒的 `argv` 中提取待打开的路径列表。
pub fn extract_cli_paths_from_args(args: &[String], cwd: Option<&Path>) -> Vec<String> {
    let base_dir = cwd.unwrap_or_else(|| Path::new("."));
    let mut results = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut expect_open_value = false;
    let mut end_of_flags = false;

    for raw in args.iter().skip(1) {
        let arg = raw.as_str();
        if expect_open_value {
            expect_open_value = false;
            push_resolved_cli_path(arg, base_dir, &mut seen, &mut results);
            continue;
        }
        if !end_of_flags {
            if arg == "--" {
                end_of_flags = true;
                continue;
            }
            if arg == "--open" {
                expect_open_value = true;
                continue;
            }
            if let Some(val) = arg.strip_prefix("--open=") {
                push_resolved_cli_path(val, base_dir, &mut seen, &mut results);
                continue;
            }
            if arg.starts_with('-') {
                // Skip flags such as macOS LaunchServices `-psn_0_...`
                continue;
            }
        }
        push_resolved_cli_path(arg, base_dir, &mut seen, &mut results);
    }

    results
}

fn push_resolved_cli_path(
    raw: &str,
    cwd: &Path,
    seen: &mut HashSet<String>,
    results: &mut Vec<String>,
) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    let candidate = Path::new(trimmed);
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        cwd.join(candidate)
    };
    if !joined.exists() {
        return;
    }
    let resolved = fs::canonicalize(&joined)
        .unwrap_or(joined)
        .to_string_lossy()
        .into_owned();
    if seen.insert(resolved.clone()) {
        results.push(resolved);
    }
}

fn is_file_managed_by_monogit(path: &Path) -> bool {
    let Ok(content) = fs::read_to_string(path) else {
        return false;
    };
    content.lines().any(|line| line.trim() == CLI_MANAGED_MARKER)
}

fn is_dir_in_path(dir: Option<&Path>, path_env: Option<&str>) -> bool {
    let Some(dir) = dir else {
        return false;
    };
    let Some(raw_path) = path_env else {
        return false;
    };
    let canon_dir = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    env::split_paths(raw_path).any(|entry| {
        if entry == dir {
            return true;
        }
        fs::canonicalize(&entry).is_ok_and(|c| c == canon_dir)
    })
}

pub fn get_cli_status_in(
    candidates: &[PathBuf],
    path_env: Option<&str>,
    app_executable: String,
    recommended_path: String,
    user_fallback_path: String,
) -> CliToolStatus {
    let found = candidates.iter().find(|p| p.exists() || p.is_symlink());
    let fallback_parent = Path::new(&user_fallback_path).parent();
    match found {
        Some(path) => {
            let managed = is_file_managed_by_monogit(path);
            let in_path = is_dir_in_path(path.parent(), path_env);
            let path_export_hint = (!in_path && path.parent() == fallback_parent).then(|| {
                let dir_str = fallback_parent
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "$HOME/.local/bin".to_string());
                format!("export PATH=\"{dir_str}:$PATH\"")
            });
            CliToolStatus {
                installed: true,
                install_path: Some(path.to_string_lossy().into_owned()),
                managed_by_monogit: managed,
                in_path,
                app_executable,
                recommended_path,
                user_fallback_path,
                path_export_hint,
            }
        }
        None => CliToolStatus {
            installed: false,
            install_path: None,
            managed_by_monogit: false,
            in_path: false,
            app_executable,
            recommended_path,
            user_fallback_path,
            path_export_hint: None,
        },
    }
}

pub fn current_app_executable() -> (String, Option<String>) {
    match env::current_exe() {
        Ok(exe) => {
            let canon = fs::canonicalize(&exe).unwrap_or(exe);
            let bundle = detect_app_bundle_path(&canon);
            (canon.to_string_lossy().into_owned(), bundle)
        }
        Err(_) => ("monogit".to_string(), None),
    }
}

pub fn cli_candidates() -> Vec<PathBuf> {
    vec![PathBuf::from(SYSTEM_CLI_PATH), user_fallback_cli_path()]
}

pub fn get_cli_status() -> CliToolStatus {
    let (exe, _) = current_app_executable();
    let fallback = user_fallback_cli_path();
    let path_env = env::var("PATH").ok();
    get_cli_status_in(
        &cli_candidates(),
        path_env.as_deref(),
        exe,
        SYSTEM_CLI_PATH.to_string(),
        fallback.to_string_lossy().into_owned(),
    )
}

pub fn install_cli_tool_at(
    target_path: &Path,
    script_body: &str,
    locale: AppLocale,
) -> Result<(), (bool, String)> {
    if target_path.exists() && !is_file_managed_by_monogit(target_path) {
        return Err((
            false,
            pick(
                locale,
                "目标路径已存在非 MonoGit 托管的同名命令行工具，已取消覆盖",
                "An existing non-MonoGit binary is at this path; refusing to overwrite",
            )
            .to_string(),
        ));
    }

    if let Some(parent) = target_path.parent() {
        if !parent.exists() {
            fs::create_dir_all(parent).map_err(|err| {
                let perm = err.kind() == ErrorKind::PermissionDenied;
                (perm, err.to_string())
            })?;
        }
    }

    fs::write(target_path, script_body).map_err(|err| {
        let perm = err.kind() == ErrorKind::PermissionDenied;
        (perm, err.to_string())
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(target_path, fs::Permissions::from_mode(0o755)).map_err(|err| {
            let perm = err.kind() == ErrorKind::PermissionDenied;
            (perm, err.to_string())
        })?;
    }

    Ok(())
}

pub fn install_cli_tool(prefer_user_dir: bool, locale: AppLocale) -> CliInstallResult {
    let (exe, bundle) = current_app_executable();
    let script = render_cli_wrapper_script(&exe, bundle.as_deref());
    let target = if prefer_user_dir {
        user_fallback_cli_path()
    } else {
        PathBuf::from(SYSTEM_CLI_PATH)
    };

    match install_cli_tool_at(&target, &script, locale) {
        Ok(()) => {
            let status = get_cli_status();
            let message = match locale {
                AppLocale::ZhCn => format!("已安装命令行工具至 {}", target.display()),
                AppLocale::En => format!("Installed CLI wrapper at {}", target.display()),
            };
            CliInstallResult {
                status,
                permission_denied: false,
                message,
            }
        }
        Err((permission_denied, err_detail)) => CliInstallResult {
            status: get_cli_status(),
            permission_denied,
            message: if permission_denied {
                match locale {
                    AppLocale::ZhCn => format!(
                        "无权限写入 {}，可改为免 sudo 安装至用户目录",
                        target.display()
                    ),
                    AppLocale::En => format!(
                        "Permission denied writing {}; install to user directory instead",
                        target.display()
                    ),
                }
            } else {
                err_detail
            },
        },
    }
}

pub fn uninstall_cli_tool_in(candidates: &[PathBuf], locale: AppLocale) -> Result<(), String> {
    let mut removed_any = false;
    for path in candidates {
        if !path.exists() && !path.is_symlink() {
            continue;
        }
        if !is_file_managed_by_monogit(path) {
            return Err(match locale {
                AppLocale::ZhCn => format!(
                    "{} 不是由 MonoGit 管理的脚本，已拒绝删除",
                    path.display()
                ),
                AppLocale::En => format!(
                    "{} is not managed by MonoGit; refusing to remove",
                    path.display()
                ),
            });
        }
        fs::remove_file(path).map_err(|err| err.to_string())?;
        removed_any = true;
    }

    if !removed_any {
        return Err(pick(
            locale,
            "未检测到由 MonoGit 安装的命令行工具",
            "No MonoGit-managed CLI wrapper was found",
        )
        .to_string());
    }
    Ok(())
}

pub fn uninstall_cli_tool(locale: AppLocale) -> Result<CliToolStatus, String> {
    uninstall_cli_tool_in(&cli_candidates(), locale)?;
    Ok(get_cli_status())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn extracts_cli_paths_handling_open_flags_relative_paths_and_launchservices_flags() {
        let tmp = tempdir().unwrap();
        let repo_a = tmp.path().join("repo-a");
        let repo_b = tmp.path().join("repo b");
        fs::create_dir_all(&repo_a).unwrap();
        fs::create_dir_all(&repo_b).unwrap();

        let args = vec![
            "/Applications/MonoGit.app/Contents/MacOS/MonoGit".to_string(),
            "-psn_0_12345".to_string(),
            "--open".to_string(),
            "repo-a".to_string(),
            format!("--open={}", repo_b.display()),
            "./repo-a".to_string(), // duplicate of repo-a
            "nonexistent-dir".to_string(),
        ];

        let parsed = extract_cli_paths_from_args(&args, Some(tmp.path()));
        assert_eq!(parsed.len(), 2);
        assert_eq!(
            PathBuf::from(&parsed[0]),
            fs::canonicalize(&repo_a).unwrap()
        );
        assert_eq!(
            PathBuf::from(&parsed[1]),
            fs::canonicalize(&repo_b).unwrap()
        );
    }

    #[test]
    fn detects_macos_app_bundle_and_renders_managed_wrapper() {
        let bundle = detect_app_bundle_path(Path::new(
            "/Applications/MonoGit.app/Contents/MacOS/MonoGit",
        ));
        assert_eq!(bundle.as_deref(), Some("/Applications/MonoGit.app"));
        assert_eq!(
            detect_app_bundle_path(Path::new("/usr/local/cargo/bin/monogit")),
            None
        );

        let script = render_cli_wrapper_script(
            "/Applications/MonoGit.app/Contents/MacOS/MonoGit",
            bundle.as_deref(),
        );
        assert!(script.contains(CLI_MANAGED_MARKER));
        assert!(script.contains("MonoGit.app"));
    }

    #[test]
    fn installs_inspects_and_safely_uninstalls_managed_cli_only() {
        let tmp = tempdir().unwrap();
        let bin_dir = tmp.path().join("bin");
        let cli_path = bin_dir.join("monogit");
        let script = render_cli_wrapper_script("/tmp/MonoGit", None);

        install_cli_tool_at(&cli_path, &script, AppLocale::En).unwrap();
        let status = get_cli_status_in(
            std::slice::from_ref(&cli_path),
            Some(bin_dir.to_str().unwrap()),
            "/tmp/MonoGit".to_string(),
            SYSTEM_CLI_PATH.to_string(),
            cli_path.to_string_lossy().into_owned(),
        );
        assert!(status.installed);
        assert!(status.managed_by_monogit);
        assert!(status.in_path);
        assert_eq!(status.path_export_hint, None);

        uninstall_cli_tool_in(std::slice::from_ref(&cli_path), AppLocale::En).unwrap();
        assert!(!cli_path.exists());

        // Refuses to remove third-party unmanaged binary
        fs::create_dir_all(&bin_dir).unwrap();
        fs::write(&cli_path, "#!/bin/sh\necho custom\n").unwrap();
        assert!(uninstall_cli_tool_in(std::slice::from_ref(&cli_path), AppLocale::En).is_err());
        assert!(cli_path.exists());
    }
}
