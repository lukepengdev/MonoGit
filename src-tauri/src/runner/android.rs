use std::collections::HashSet;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::i18n::pick;
use crate::runner::bootstrap::sync_worktree_ignored_files;
use crate::runner::devices::{list_devices, parse_adb_devices_output};
use crate::runner::{
    resolve_toolchain_env, ProjectKind, RunContext, RunPhase, RunRequest, SpawnCommandSpec,
};

fn parse_gradle_task_parts(task: &str) -> (String, String) {
    let trimmed = task.trim();
    let mut module = "app".to_string();
    let mut variant = "debug".to_string();

    if let Some(last_colon) = trimmed.rfind(':') {
        let mod_part = trimmed[..last_colon].trim_start_matches(':');
        if !mod_part.is_empty() {
            module = mod_part.to_string();
        }
        let task_name = &trimmed[last_colon + 1..];
        if let Some(v) = task_name.strip_prefix("install") {
            if !v.is_empty() {
                variant = v.to_ascii_lowercase();
            }
        }
    } else if let Some(v) = trimmed.strip_prefix("install") {
        if !v.is_empty() {
            variant = v.to_ascii_lowercase();
        }
    }

    (module, variant)
}

/// 从 AGP 产物 `output-metadata.json` 提取最终 `applicationId`（精准兼容 `applicationIdSuffix = ".debug"`）。
pub fn parse_application_id_from_output_metadata(raw: &str) -> Option<String> {
    let root = serde_json::from_str::<Value>(raw).ok()?;
    if let Some(id) = root.get("applicationId").and_then(|v| v.as_str()) {
        if !id.is_empty() {
            return Some(id.to_string());
        }
    }
    root.get("elements")?
        .as_array()?
        .first()?
        .get("applicationId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn resolve_android_application_id(wt: &Path, module: &str, variant: &str) -> Option<String> {
    let metadata_path = wt
        .join(module)
        .join("build/outputs/apk")
        .join(variant)
        .join("output-metadata.json");

    if metadata_path.is_file() {
        if let Ok(raw) = std::fs::read_to_string(&metadata_path) {
            if let Some(id) = parse_application_id_from_output_metadata(&raw) {
                return Some(id);
            }
        }
    }

    // 兜底：从 build.gradle(.kts) 提取基础 applicationId + debug 后缀
    let gradle_text = std::fs::read_to_string(wt.join(module).join("build.gradle.kts"))
        .or_else(|_| std::fs::read_to_string(wt.join(module).join("build.gradle")))
        .ok()?;
    let mut base_id: Option<String> = None;
    let mut debug_suffix: Option<String> = None;
    for line in gradle_text.lines() {
        let trimmed = line.trim();
        if base_id.is_none() && trimmed.starts_with("applicationId") && !trimmed.contains("Suffix") {
            if let Some(val) = trimmed.split('"').nth(1) {
                base_id = Some(val.to_string());
            }
        }
        if trimmed.contains("applicationIdSuffix") {
            if let Some(val) = trimmed.split('"').nth(1) {
                debug_suffix = Some(val.to_string());
            }
        }
    }

    base_id.map(|id| {
        if variant == "debug" {
            if let Some(suffix) = debug_suffix {
                return format!("{id}{suffix}");
            }
        }
        id
    })
}

pub async fn run_android(ctx: &mut RunContext, req: &RunRequest) {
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

    let toolchain = resolve_toolchain_env(wt, main_repo);
    let Some(android) = toolchain.android else {
        ctx.finish_error(
            pick(
                locale,
                "未检测到 Android SDK，请确认 local.properties 或 ANDROID_HOME 配置",
                "Android SDK not detected; check local.properties or ANDROID_HOME",
            )
            .to_string(),
            None,
        );
        return;
    };
    let Some(adb) = android.adb_path else {
        ctx.finish_error(
            pick(locale, "未在 Android SDK 中找到 adb 工具", "adb binary not found in Android SDK")
                .to_string(),
            None,
        );
        return;
    };

    let gradlew = wt.join("gradlew");
    if !gradlew.is_file() {
        ctx.finish_error(
            pick(locale, "工作树缺少 gradlew 构建脚本", "gradlew script missing in worktree")
                .to_string(),
            None,
        );
        return;
    }

    let mut device_id = req
        .device_id
        .clone()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if device_id.is_none() {
        if let Ok(devs) = list_devices(ProjectKind::Android, wt, main_repo, locale).await {
            device_id = devs.into_iter().next().map(|d| d.id);
        }
    }

    let Some(mut serial) = device_id else {
        ctx.finish_error(
            pick(
                locale,
                "未检测到可用 Android 真机或模拟器，请连接设备或创建 AVD",
                "No Android device or AVD found; connect a device or create an AVD",
            )
            .to_string(),
            None,
        );
        return;
    };

    let mut avd_name = req
        .emulator_name
        .clone()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if let Some(avd) = serial.strip_prefix("avd:").map(str::to_string) {
        let Some(ref emulator) = android.emulator_path else {
            ctx.finish_error(
                pick(locale, "未在 Android SDK 中找到 emulator 工具", "Android emulator binary not found")
                    .to_string(),
                None,
            );
            return;
        };
        avd_name = Some(avd.clone());

        ctx.update_phase(RunPhase::Launching, Some(format!("emulator -avd {avd}")));
        ctx.append_system_log(
            "info",
            format!(
                "{}: {avd}",
                pick(locale, "正在冷启动 Android 模拟器", "Booting Android emulator")
            ),
        );

        let before_serials: HashSet<String> = Command::new(&adb)
            .arg("devices")
            .output()
            .await
            .ok()
            .map(|o| {
                parse_adb_devices_output(&String::from_utf8_lossy(&o.stdout))
                    .into_iter()
                    .map(|d| d.id)
                    .collect()
            })
            .unwrap_or_default();

        let mut emu_cmd = Command::new(emulator);
        emu_cmd
            .args(["-avd", &avd])
            .env("ANDROID_HOME", &android.sdk_dir)
            .env("ANDROID_SDK_ROOT", &android.sdk_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        emu_cmd.process_group(0);

        let mut emu_child = match emu_cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                ctx.finish_error(format!("启动 Android 模拟器失败: {err}"), None);
                return;
            }
        };
        let emu_pgid = emu_child
            .id()
            .and_then(|id| i32::try_from(id).ok())
            .unwrap_or(0);

        let deadline = Instant::now() + Duration::from_secs(120);
        let mut booted_serial: Option<String> = None;
        while Instant::now() < deadline {
            if !ctx.sleep_cancellable(Duration::from_millis(1500)).await {
                #[cfg(unix)]
                if emu_pgid > 0 {
                    let neg = format!("-{emu_pgid}");
                    let _ = Command::new("/bin/kill")
                        .args(["-TERM", "--", &neg])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status()
                        .await;
                }
                let _ = emu_child.kill().await;
                if let Ok(out) = Command::new(&adb).arg("devices").output().await {
                    let parsed = parse_adb_devices_output(&String::from_utf8_lossy(&out.stdout));
                    for dev in parsed {
                        if dev.kind == "simulator" && !before_serials.contains(&dev.id) {
                            let _ = Command::new(&adb)
                                .args(["-s", &dev.id, "emu", "kill"])
                                .stdin(Stdio::null())
                                .stdout(Stdio::null())
                                .stderr(Stdio::null())
                                .status()
                                .await;
                        }
                    }
                }
                ctx.finish_stopped();
                return;
            }

            if let Ok(Some(exit_status)) = emu_child.try_wait() {
                if !exit_status.success() {
                    let mut stderr_buf = String::new();
                    if let Some(mut stderr) = emu_child.stderr.take() {
                        let _ = tokio::time::timeout(
                            Duration::from_millis(500),
                            stderr.read_to_string(&mut stderr_buf),
                        )
                        .await;
                    }
                    let detail = stderr_buf.trim();
                    let msg = if detail.is_empty() {
                        format!(
                            "{}: {avd}",
                            pick(locale, "启动 Android 模拟器失败", "Android emulator exited unexpectedly")
                        )
                    } else {
                        format!(
                            "{} ({detail})",
                            pick(locale, "启动 Android 模拟器失败", "Failed to start Android emulator")
                        )
                    };
                    ctx.finish_error(msg, None);
                    return;
                }
            }

            if let Ok(out) = Command::new(&adb).arg("devices").output().await {
                let parsed = parse_adb_devices_output(&String::from_utf8_lossy(&out.stdout));
                for dev in parsed {
                    if dev.kind == "simulator"
                        && dev.state == "booted"
                        && (!before_serials.contains(&dev.id) || before_serials.is_empty())
                    {
                        let boot_done = Command::new(&adb)
                            .args(["-s", &dev.id, "shell", "getprop", "sys.boot_completed"])
                            .output()
                            .await
                            .ok()
                            .is_some_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "1");
                        if boot_done {
                            booted_serial = Some(dev.id);
                            break;
                        }
                    }
                }
            }
            if booted_serial.is_some() {
                break;
            }
        }

        let Some(new_serial) = booted_serial else {
            #[cfg(unix)]
            if emu_pgid > 0 {
                let neg = format!("-{emu_pgid}");
                let _ = Command::new("/bin/kill")
                    .args(["-TERM", "--", &neg])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .await;
            }
            let _ = emu_child.kill().await;
            ctx.finish_error(
                pick(
                    locale,
                    "等待 Android 模拟器启动超时，请先手动拉起后重试",
                    "Timed out waiting for Android emulator to finish booting",
                )
                .to_string(),
                None,
            );
            return;
        };
        serial = new_serial;
    } else if serial.starts_with("emulator-") && avd_name.is_none() {
        if let Ok(Ok(out)) = tokio::time::timeout(
            Duration::from_secs(2),
            Command::new(&adb)
                .args(["-s", &serial, "emu", "avd", "name"])
                .output(),
        )
        .await
        {
            if let Some(first_line) = String::from_utf8_lossy(&out.stdout)
                .lines()
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "OK")
            {
                avd_name = Some(first_line.to_string());
            }
        }
    }

    let is_emulator = serial.starts_with("emulator-");
    ctx.update_runtime_target(
        Some(serial.clone()),
        Some(if is_emulator { "simulator" } else { "physical" }.to_string()),
        avd_name,
        is_emulator,
    );

    let task = req
        .target_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(":app:installDebug")
        .to_string();
    let (module, variant) = parse_gradle_task_parts(&task);

    let mut envs = vec![
        ("PATH".to_string(), toolchain.path_var),
        ("ANDROID_SERIAL".to_string(), serial.clone()),
        (
            "ANDROID_HOME".to_string(),
            android.sdk_dir.to_string_lossy().into_owned(),
        ),
        (
            "ANDROID_SDK_ROOT".to_string(),
            android.sdk_dir.to_string_lossy().into_owned(),
        ),
    ];
    if let Some(ref java_home) = android.java_home {
        envs.push((
            "JAVA_HOME".to_string(),
            java_home.to_string_lossy().into_owned(),
        ));
    }

    let gradlew_str = gradlew.to_string_lossy().into_owned();
    let preview = format!("./gradlew {task}");
    ctx.update_phase(RunPhase::Building, Some(preview));

    let build_res = match ctx
        .spawn_cancellable_command(SpawnCommandSpec {
            program: "/bin/sh".to_string(),
            args: vec![gradlew_str, task.clone()],
            cwd: wt.to_path_buf(),
            envs,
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
        ctx.finish_error(
            pick(
                locale,
                "Gradle 构建或安装失败，请查看下方日志",
                "Gradle build/install failed; inspect logs below",
            )
            .to_string(),
            None,
        );
        return;
    }

    let Some(app_id) = resolve_android_application_id(wt, &module, &variant) else {
        ctx.append_system_log(
            "warn",
            pick(
                locale,
                "APK 已安装完成，但未能自动解析 applicationId 以拉起入口 Activity",
                "APK installed, but applicationId could not be resolved to auto-launch",
            ),
        );
        ctx.update_phase(RunPhase::Succeeded, None);
        return;
    };

    ctx.update_phase(RunPhase::Launching, None);
    let adb_str = adb.to_string_lossy().into_owned();

    let resolved_component = Command::new(&adb)
        .args([
            "-s",
            &serial,
            "shell",
            "cmd",
            "package",
            "resolve-activity",
            "--brief",
            &app_id,
        ])
        .output()
        .await
        .ok()
        .and_then(|out| {
            let text = String::from_utf8_lossy(&out.stdout);
            text.lines()
                .rev()
                .map(str::trim)
                .find(|line| !line.is_empty() && line.contains('/') && !line.starts_with("No activity"))
                .map(str::to_string)
        });

    let launch_args = if let Some(component) = resolved_component {
        vec![
            "-s".to_string(),
            serial,
            "shell".to_string(),
            "am".to_string(),
            "start".to_string(),
            "-S".to_string(),
            "-n".to_string(),
            component,
        ]
    } else {
        vec![
            "-s".to_string(),
            serial,
            "shell".to_string(),
            "monkey".to_string(),
            "-p".to_string(),
            app_id.clone(),
            "-c".to_string(),
            "android.intent.category.LAUNCHER".to_string(),
            "1".to_string(),
        ]
    };

    let launch_res = match ctx
        .spawn_cancellable_command(SpawnCommandSpec {
            program: adb_str,
            args: launch_args,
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
            format!(
                "{} ({app_id})",
                pick(locale, "拉起 Android 应用失败", "Failed to launch Android app")
            ),
            None,
        );
        return;
    }

    ctx.set_launched_app(app_id.clone(), None);
    ctx.append_system_log(
        "info",
        format!(
            "{} ({app_id})",
            pick(locale, "已安装并启动 Android 应用", "Installed and launched Android app")
        ),
    );
    ctx.update_phase(RunPhase::Succeeded, None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_agp_output_metadata_with_debug_suffix() {
        let json = r#"{
          "version": 3,
          "artifactType": { "type": "APK", "kind": "Directory" },
          "applicationId": "com.example.demo.debug",
          "variantName": "debug",
          "elements": [{ "type": "SINGLE", "outputFile": "app-debug.apk" }]
        }"#;
        assert_eq!(
            parse_application_id_from_output_metadata(json).as_deref(),
            Some("com.example.demo.debug")
        );
        assert_eq!(
            parse_gradle_task_parts(":app:installDebug"),
            ("app".to_string(), "debug".to_string())
        );
    }
}
