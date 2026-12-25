use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::SystemTime;

use serde_json::Value;
use tokio::process::Command;
use uuid::Uuid;

struct TempFileGuard(PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub fn parse_devicectl_launch_pid(raw_json: &str) -> Option<u32> {
    let root = serde_json::from_str::<Value>(raw_json).ok()?;
    let pid = root
        .get("result")?
        .get("process")?
        .get("processIdentifier")?
        .as_u64()?;
    u32::try_from(pid).ok()
}

use crate::external_tools::resolve_xcode_project_target;
use crate::i18n::{pick, AppLocale};
use crate::runner::bootstrap::sync_worktree_ignored_files;
use crate::runner::detect::inspect_repo_run_profiles;
use crate::runner::devices::list_devices;
use crate::runner::{
    cache_key_for_path, resolve_toolchain_env, ProjectKind, RunContext, RunPhase, RunRequest,
    SpawnCommandSpec,
};

fn build_xcode_error_hint(lines: &[String], locale: AppLocale) -> Option<String> {
    let joined = lines.join("\n").to_ascii_lowercase();
    if joined.contains("could not resolve package dependencies")
        || joined.contains("could not read username")
        || joined.contains("authentication failed")
    {
        return Some(
            pick(
                locale,
                "SwiftPM 私有仓库拉取失败：请确认已在系统钥匙串保存 HTTPS 凭据或改用 SSH 地址，也可以先点击「在 Xcode 打开」手动解析一次依赖。",
                "SwiftPM failed to resolve private package dependencies: verify macOS Keychain HTTPS credentials or SSH access, or click Open in Xcode once.",
            )
            .to_string(),
        );
    }
    if joined.contains("no profiles for")
        || joined.contains("requires a provisioning profile")
        || joined.contains("signing for")
        || joined.contains("no signing certificate")
    {
        return Some(
            pick(
                locale,
                "真机签名或描述文件缺失：请先点击「在 Xcode 打开」确认 Apple ID 登录与自动签名配置。",
                "Code signing or provisioning profile missing: click Open in Xcode once to verify your Apple ID & automatic signing.",
            )
            .to_string(),
        );
    }
    if joined.contains("device is locked") || joined.contains("passcode") {
        return Some(
            pick(
                locale,
                "目标真机处于锁屏状态，请先解锁设备后重试。",
                "The target device is locked; unlock it and retry.",
            )
            .to_string(),
        );
    }
    if joined.contains("developer mode") {
        return Some(
            pick(
                locale,
                "真机未开启「开发者模式」，请在设备系统设置 -> 隐私与安全性中开启。",
                "Developer Mode is disabled on the device; enable it in iOS Settings -> Privacy & Security.",
            )
            .to_string(),
        );
    }
    None
}

fn find_built_app(products_dir: &Path, scheme: &str) -> Option<PathBuf> {
    let expected = products_dir.join(format!("{scheme}.app"));
    if expected.is_dir() && expected.join("Info.plist").is_file() {
        return Some(expected);
    }

    let entries = std::fs::read_dir(products_dir).ok()?;
    let mut apps: Vec<(SystemTime, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !name.ends_with(".app") || name.contains("Tests") || !p.is_dir() {
            continue;
        }
        if !p.join("Info.plist").is_file() {
            continue;
        }
        let mtime = std::fs::metadata(&p)
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        apps.push((mtime, p));
    }
    apps.sort_by_key(|a| std::cmp::Reverse(a.0));
    apps.into_iter().next().map(|(_, p)| p)
}

fn read_bundle_id_from_app(app_path: &Path) -> Result<String, String> {
    let plist_path = app_path.join("Info.plist");
    let value = plist::Value::from_file(&plist_path)
        .map_err(|e| format!("读取 Info.plist 失败 ({}): {e}", plist_path.display()))?;
    let dict = value
        .as_dictionary()
        .ok_or_else(|| format!("Info.plist 格式异常: {}", plist_path.display()))?;
    dict.get("CFBundleIdentifier")
        .and_then(|v| v.as_string())
        .map(str::to_string)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("Info.plist 缺少 CFBundleIdentifier: {}", plist_path.display()))
}

pub async fn run_xcode(ctx: &mut RunContext, req: &RunRequest) {
    let main_repo = Path::new(&req.main_repo_path);
    let wt = Path::new(&req.worktree_path);
    let locale = ctx.locale;

    ctx.update_phase(RunPhase::Bootstrapping, None);
    if !req.sync_files.is_empty() {
        match sync_worktree_ignored_files(main_repo, wt, &req.sync_files, false) {
            Ok(report) if !report.copied.is_empty() => {
                ctx.append_system_log(
                    "info",
                    format!(
                        "{}: {}",
                        pick(locale, "已同步本地配置文件", "Synced local config files"),
                        report.copied.join(", ")
                    ),
                );
            }
            Ok(_) => {}
            Err(err) => {
                ctx.finish_error(err, None);
                return;
            }
        }
    }

    let Some(entry_path) = resolve_xcode_project_target(wt) else {
        ctx.finish_error(
            pick(
                locale,
                "当前工作树未找到 .xcworkspace 或 .xcodeproj 工程",
                "No .xcworkspace or .xcodeproj found in worktree",
            )
            .to_string(),
            None,
        );
        return;
    };

    let scheme = match req
        .target_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(s) => s.to_string(),
        None => {
            let inspection = inspect_repo_run_profiles(main_repo, wt);
            match inspection
                .profiles
                .iter()
                .find(|p| p.kind == req.project_kind)
                .and_then(|p| p.default_target.clone())
            {
                Some(def) => def,
                None => {
                    ctx.finish_error(
                        pick(locale, "未能识别默认 Xcode Scheme", "Could not determine default Xcode scheme")
                            .to_string(),
                        None,
                    );
                    return;
                }
            }
        }
    };

    let is_macos = req.project_kind == ProjectKind::XcodeMacos;
    let mut device_id = req
        .device_id
        .clone()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let mut hardware_udid = req
        .hardware_udid
        .clone()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let mut device_kind = req
        .device_kind
        .clone()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if !is_macos
        && (device_id.is_none()
            || device_kind.is_none()
            || (device_kind.as_deref() != Some("simulator") && hardware_udid.is_none()))
    {
        if let Ok(devs) = list_devices(ProjectKind::XcodeIos, wt, main_repo, locale).await {
            let matched = if let Some(ref wanted) = device_id {
                devs.into_iter().find(|d| &d.id == wanted)
            } else {
                devs.into_iter().next()
            };
            if let Some(dev) = matched {
                device_id = Some(dev.id);
                hardware_udid = dev.hardware_udid.or(hardware_udid);
                device_kind = Some(dev.kind);
            }
        }
    }

    if !is_macos && device_id.is_none() {
        ctx.finish_error(
            pick(
                locale,
                "未检测到可用 iOS 设备或模拟器，请连接真机或在运行配置中选择设备",
                "No iOS device or simulator available; connect a device or choose one in Run Config",
            )
            .to_string(),
            None,
        );
        return;
    }

    let is_simulator = !is_macos && device_kind.as_deref() == Some("simulator");
    if !is_macos {
        ctx.update_runtime_target(
            device_id.clone(),
            Some(if is_simulator { "simulator" } else { "physical" }.to_string()),
            req.device_label.clone(),
            is_simulator,
        );
    }

    let derived_data = ctx
        .cache_root
        .join("derived-data")
        .join(cache_key_for_path(wt));
    let spm_dir = ctx
        .cache_root
        .join("spm")
        .join(cache_key_for_path(main_repo));

    if let Err(err) = std::fs::create_dir_all(&derived_data) {
        ctx.finish_error(format!("创建 DerivedData 缓存目录失败: {err}"), None);
        return;
    }
    if req.use_shared_cache {
        let _ = std::fs::create_dir_all(&spm_dir);
    }

    if is_simulator {
        if ctx.is_cancelled() {
            ctx.finish_stopped();
            return;
        }
        if let Some(ref sim_udid) = device_id {
            ctx.append_system_log(
                "info",
                pick(locale, "正在准备 iOS 模拟器…", "Booting iOS simulator…"),
            );
            let _ = Command::new("/usr/bin/xcrun")
                .args(["simctl", "boot", sim_udid])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
            let _ = Command::new("/usr/bin/open")
                .args(["-a", "Simulator"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .await;
        }
        if ctx.is_cancelled() {
            ctx.finish_stopped();
            return;
        }
    }

    let container_flag = if entry_path
        .extension()
        .and_then(|s| s.to_str())
        == Some("xcworkspace")
    {
        "-workspace"
    } else {
        "-project"
    };

    let destination = if is_macos {
        "platform=macOS".to_string()
    } else if is_simulator {
        format!("id={}", device_id.as_deref().unwrap_or_default())
    } else {
        let udid = hardware_udid
            .as_deref()
            .or(device_id.as_deref())
            .unwrap_or_default();
        format!("id={udid}")
    };

    let dd_str = derived_data.to_string_lossy().into_owned();
    let spm_str = spm_dir.to_string_lossy().into_owned();
    let entry_str = entry_path.to_string_lossy().into_owned();

    let mut args = vec![
        container_flag.to_string(),
        entry_str,
        "-scheme".to_string(),
        scheme.clone(),
        "-configuration".to_string(),
        "Debug".to_string(),
        "-destination".to_string(),
        destination,
        "-derivedDataPath".to_string(),
        dd_str,
    ];
    if req.use_shared_cache {
        args.push("-clonedSourcePackagesDirPath".to_string());
        args.push(spm_str);
    }
    if !is_macos && !is_simulator {
        args.push("-allowProvisioningUpdates".to_string());
    }
    args.push("build".to_string());

    let preview = format!("xcodebuild {}", args.join(" "));
    ctx.update_phase(RunPhase::Building, Some(preview));
    let toolchain = resolve_toolchain_env(wt, main_repo);

    let build_res = match ctx
        .spawn_cancellable_command(SpawnCommandSpec {
            program: "/usr/bin/xcodebuild".to_string(),
            args,
            cwd: wt.to_path_buf(),
            envs: vec![("PATH".to_string(), toolchain.path_var.clone())],
            env_removals: Vec::new(),
            detect_url: false,
            use_process_group: true,
        })
        .await
    {
        Ok(r) => r,
        Err(err) => {
            ctx.finish_error(err, None);
            return;
        }
    };

    if build_res.cancelled {
        ctx.finish_stopped();
        return;
    }
    if !build_res.success {
        let hint_source = if build_res.recent_error_lines.is_empty() {
            &build_res.tail_lines
        } else {
            &build_res.recent_error_lines
        };
        let hint = build_xcode_error_hint(hint_source, locale);
        let msg = pick(
            locale,
            "Xcode 构建失败，请检查下方构建日志",
            "Xcode build failed; inspect the build output below",
        )
        .to_string();
        ctx.finish_error(msg, hint);
        return;
    }

    let products_subdir = if is_macos {
        "Build/Products/Debug"
    } else if is_simulator {
        "Build/Products/Debug-iphonesimulator"
    } else {
        "Build/Products/Debug-iphoneos"
    };
    let products_dir = derived_data.join(products_subdir);
    let Some(app_path) = find_built_app(&products_dir, &scheme) else {
        ctx.finish_error(
            format!(
                "{}: {}",
                pick(locale, "未在产物目录找到编译后的 .app", "Built .app not found in"),
                products_dir.display()
            ),
            None,
        );
        return;
    };

    let bundle_id = match read_bundle_id_from_app(&app_path) {
        Ok(id) => id,
        Err(err) => {
            ctx.finish_error(err, None);
            return;
        }
    };
    let app_str = app_path.to_string_lossy().into_owned();

    if is_macos {
        ctx.update_phase(RunPhase::Launching, None);
        let launch_res = match ctx
            .spawn_cancellable_command(SpawnCommandSpec {
                program: "/usr/bin/open".to_string(),
                args: vec!["-n".to_string(), app_str],
                cwd: wt.to_path_buf(),
                envs: Vec::new(),
                env_removals: Vec::new(),
                detect_url: false,
                use_process_group: false,
            })
            .await
        {
            Ok(r) => r,
            Err(err) => {
                ctx.finish_error(err, None);
                return;
            }
        };
        if launch_res.cancelled {
            ctx.finish_stopped();
            return;
        }
        if !launch_res.success {
            ctx.finish_error(
                pick(locale, "启动 macOS 应用失败", "Failed to launch macOS app").to_string(),
                None,
            );
            return;
        }
        ctx.append_system_log(
            "info",
            format!("{} ({bundle_id})", pick(locale, "已启动应用", "Launched app")),
        );
        ctx.update_phase(RunPhase::Succeeded, None);
        return;
    }

    let target_dev = device_id.unwrap_or_default();
    ctx.update_phase(RunPhase::Installing, None);

    if is_simulator {
        let install_res = match ctx
            .spawn_cancellable_command(SpawnCommandSpec {
                program: "/usr/bin/xcrun".to_string(),
                args: vec!["simctl".to_string(), "install".to_string(), target_dev.clone(), app_str],
                cwd: wt.to_path_buf(),
                envs: Vec::new(),
                env_removals: Vec::new(),
                detect_url: false,
                use_process_group: true,
            })
            .await
        {
            Ok(r) => r,
            Err(err) => {
                ctx.finish_error(err, None);
                return;
            }
        };
        if install_res.cancelled {
            ctx.finish_stopped();
            return;
        }
        if !install_res.success {
            ctx.finish_error(
                pick(locale, "安装到 iOS 模拟器失败", "Failed to install app onto iOS simulator")
                    .to_string(),
                None,
            );
            return;
        }

        ctx.update_phase(RunPhase::Launching, None);
        let launch_res = match ctx
            .spawn_cancellable_command(SpawnCommandSpec {
                program: "/usr/bin/xcrun".to_string(),
                args: vec![
                    "simctl".to_string(),
                    "launch".to_string(),
                    "--terminate-running-process".to_string(),
                    target_dev,
                    bundle_id.clone(),
                ],
                cwd: wt.to_path_buf(),
                envs: Vec::new(),
                env_removals: Vec::new(),
                detect_url: false,
                use_process_group: true,
            })
            .await
        {
            Ok(r) => r,
            Err(err) => {
                ctx.finish_error(err, None);
                return;
            }
        };
        if launch_res.cancelled {
            ctx.finish_stopped();
            return;
        }
        if !launch_res.success {
            ctx.finish_error(
                pick(locale, "拉起 iOS 模拟器应用失败", "Failed to launch app on iOS simulator")
                    .to_string(),
                None,
            );
            return;
        }
        ctx.set_launched_app(bundle_id.clone(), None);
    } else {
        let install_res = match ctx
            .spawn_cancellable_command(SpawnCommandSpec {
                program: "/usr/bin/xcrun".to_string(),
                args: vec![
                    "devicectl".to_string(),
                    "device".to_string(),
                    "install".to_string(),
                    "app".to_string(),
                    "--device".to_string(),
                    target_dev.clone(),
                    app_str,
                ],
                cwd: wt.to_path_buf(),
                envs: Vec::new(),
                env_removals: Vec::new(),
                detect_url: false,
                use_process_group: true,
            })
            .await
        {
            Ok(r) => r,
            Err(err) => {
                ctx.finish_error(err, None);
                return;
            }
        };
        if install_res.cancelled {
            ctx.finish_stopped();
            return;
        }
        if !install_res.success {
            let hint = build_xcode_error_hint(&install_res.tail_lines, locale);
            ctx.finish_error(
                pick(locale, "安装应用到真机失败", "Failed to install app onto physical device")
                    .to_string(),
                hint,
            );
            return;
        }

        ctx.update_phase(RunPhase::Launching, None);
        let launch_json_path =
            std::env::temp_dir().join(format!("monogit-devicectl-launch-{}.json", Uuid::new_v4()));
        let _launch_guard = TempFileGuard(launch_json_path.clone());
        let launch_json_str = launch_json_path.to_string_lossy().into_owned();
        let launch_res = match ctx
            .spawn_cancellable_command(SpawnCommandSpec {
                program: "/usr/bin/xcrun".to_string(),
                args: vec![
                    "devicectl".to_string(),
                    "device".to_string(),
                    "process".to_string(),
                    "launch".to_string(),
                    "--device".to_string(),
                    target_dev,
                    "--terminate-existing".to_string(),
                    "--json-output".to_string(),
                    launch_json_str,
                    bundle_id.clone(),
                ],
                cwd: wt.to_path_buf(),
                envs: Vec::new(),
                env_removals: Vec::new(),
                detect_url: false,
                use_process_group: true,
            })
            .await
        {
            Ok(r) => r,
            Err(err) => {
                ctx.finish_error(err, None);
                return;
            }
        };
        if launch_res.cancelled {
            ctx.finish_stopped();
            return;
        }
        if !launch_res.success {
            let hint = build_xcode_error_hint(&launch_res.tail_lines, locale);
            ctx.finish_error(
                pick(locale, "在真机上拉起应用失败", "Failed to launch app on physical device")
                    .to_string(),
                hint,
            );
            return;
        }
        let launched_pid = std::fs::read_to_string(&launch_json_path)
            .ok()
            .and_then(|raw| parse_devicectl_launch_pid(&raw));
        ctx.set_launched_app(bundle_id.clone(), launched_pid);
    }

    ctx.append_system_log(
        "info",
        format!(
            "{} ({bundle_id})",
            pick(locale, "已在设备上安装并启动", "Installed and launched on device")
        ),
    );
    ctx.update_phase(RunPhase::Succeeded, None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_devicectl_launch_process_identifier() {
        let sample = r#"{
          "info": { "jsonVersion": 2 },
          "result": {
            "process": {
              "processIdentifier": 10684
            }
          }
        }"#;
        assert_eq!(parse_devicectl_launch_pid(sample), Some(10684));
        assert_eq!(parse_devicectl_launch_pid("{}"), None);
    }
}
