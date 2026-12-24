use std::collections::HashSet;
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::Value;
use tokio::process::Command;
use tokio::time::timeout;
use uuid::Uuid;

use crate::i18n::{pick, AppLocale};
use crate::runner::{find_android_toolchain, find_deveco_toolchain, ProjectKind, RunDevice};

const DEVICE_CMD_TIMEOUT: Duration = Duration::from_secs(10);
const SHORT_DEVICE_QUERY_TIMEOUT: Duration = Duration::from_secs(3);

struct TempFileGuard(std::path::PathBuf);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn parse_os_version_tuple(version: Option<&str>) -> (u64, u64, u64) {
    let Some(v) = version else {
        return (0, 0, 0);
    };
    let mut parts = v.split('.').map(|p| p.parse::<u64>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

/// 解析 `xcrun devicectl list devices --json-output`（兼容 Xcode 27+ `properties` 与旧版字段）。
pub fn parse_devicectl_devices_json(raw_json: &str) -> Vec<RunDevice> {
    let Ok(root) = serde_json::from_str::<Value>(raw_json) else {
        return Vec::new();
    };
    let Some(devices) = root
        .get("result")
        .and_then(|r| r.get("devices"))
        .and_then(|d| d.as_array())
    else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for dev in devices {
        let props = dev.get("properties");
        let hw_new = props.and_then(|p| p.get("hardware"));
        let sw_new = props.and_then(|p| p.get("software"));
        let conn_new = props.and_then(|p| p.get("connection"));
        let state_new = props.and_then(|p| p.get("state"));

        let hw_old = dev.get("hardwareProperties");
        let dev_old = dev.get("deviceProperties");
        let conn_old = dev.get("connectionProperties");

        let fidelity = hw_new
            .and_then(|h| h.get("fidelity"))
            .and_then(|v| v.as_str())
            .or_else(|| hw_old.and_then(|h| h.get("reality")).and_then(|v| v.as_str()))
            .unwrap_or("");
        if fidelity != "physical" {
            continue;
        }

        let platform_raw = hw_new
            .and_then(|h| h.get("osPlatform").or_else(|| h.get("platform")))
            .and_then(|v| v.as_str())
            .or_else(|| {
                hw_old
                    .and_then(|h| h.get("osPlatform").or_else(|| h.get("platform")))
                    .and_then(|v| v.as_str())
            })
            .unwrap_or("iOS");
        let lower_plat = platform_raw.to_ascii_lowercase();
        if !lower_plat.contains("ios") && !lower_plat.contains("ipados") {
            continue;
        }

        let id = dev
            .get("identifier")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_default();
        let hardware_udid = hw_new
            .and_then(|h| h.get("udid"))
            .and_then(|v| v.as_str())
            .or_else(|| hw_old.and_then(|h| h.get("udid")).and_then(|v| v.as_str()))
            .map(str::to_string);
        let effective_id = if id.is_empty() {
            hardware_udid.clone().unwrap_or_default()
        } else {
            id
        };
        if effective_id.is_empty() {
            continue;
        }

        let display_name = state_new
            .and_then(|s| s.get("name"))
            .and_then(|v| v.as_str())
            .or_else(|| dev_old.and_then(|d| d.get("name")).and_then(|v| v.as_str()))
            .or_else(|| {
                hw_new
                    .and_then(|h| h.get("marketingName"))
                    .and_then(|v| v.as_str())
            })
            .unwrap_or("iOS Device")
            .to_string();

        let conn_state = conn_new
            .and_then(|c| c.get("state"))
            .and_then(|v| v.as_str())
            .or_else(|| {
                conn_old
                    .and_then(|c| c.get("tunnelState"))
                    .and_then(|v| v.as_str())
            })
            .unwrap_or("disconnected");
        let state = if conn_state == "connected" {
            "connected"
        } else {
            "disconnected"
        };

        let transport = conn_new
            .and_then(|c| c.get("transportType"))
            .and_then(|v| v.as_str())
            .or_else(|| {
                conn_old
                    .and_then(|c| c.get("transportType"))
                    .and_then(|v| v.as_str())
            })
            .map(|t| {
                if t == "localNetwork" || t == "wifi" {
                    "wifi".to_string()
                } else {
                    t.to_string()
                }
            });

        let os_version = sw_new
            .and_then(|s| s.get("osVersionNumber"))
            .and_then(|o| o.get("stringValue").or(Some(o)))
            .and_then(|v| v.as_str())
            .or_else(|| {
                dev_old
                    .and_then(|d| d.get("osVersionNumber"))
                    .and_then(|v| v.as_str())
            })
            .map(str::to_string);

        out.push(RunDevice {
            id: effective_id,
            display_name,
            platform: "ios".to_string(),
            kind: "physical".to_string(),
            state: state.to_string(),
            os_version,
            transport,
            hardware_udid,
        });
    }

    out
}

/// 解析 `xcrun simctl list devices available -j` 中可用的 iOS 模拟器。
pub fn parse_simctl_devices_json(raw_json: &str) -> Vec<RunDevice> {
    let Ok(root) = serde_json::from_str::<Value>(raw_json) else {
        return Vec::new();
    };
    let Some(runtimes) = root.get("devices").and_then(|d| d.as_object()) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for (runtime_key, list_val) in runtimes {
        if !runtime_key.contains("SimRuntime.iOS-") && !runtime_key.starts_with("iOS ") {
            continue;
        }
        let os_version = runtime_key
            .strip_prefix("com.apple.CoreSimulator.SimRuntime.iOS-")
            .map(|s| s.replace('-', "."))
            .or_else(|| runtime_key.strip_prefix("iOS ").map(str::to_string));

        let Some(items) = list_val.as_array() else {
            continue;
        };
        for dev in items {
            let available = dev
                .get("isAvailable")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            if !available {
                continue;
            }
            let Some(udid) = dev.get("udid").and_then(|v| v.as_str()) else {
                continue;
            };
            let name = dev
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("iPhone Simulator")
                .to_string();
            let raw_state = dev
                .get("state")
                .and_then(|v| v.as_str())
                .unwrap_or("Shutdown");
            let state = if raw_state.eq_ignore_ascii_case("Booted") {
                "booted"
            } else {
                "shutdown"
            };

            out.push(RunDevice {
                id: udid.to_string(),
                display_name: name,
                platform: "ios".to_string(),
                kind: "simulator".to_string(),
                state: state.to_string(),
                os_version: os_version.clone(),
                transport: Some("local".to_string()),
                hardware_udid: Some(udid.to_string()),
            });
        }
    }

    out
}

/// 解析 `adb devices -l` 输出。
pub fn parse_adb_devices_output(raw: &str) -> Vec<RunDevice> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("List of devices")
            || trimmed.starts_with('*')
        {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(serial) = parts.next() else {
            continue;
        };
        let Some(raw_state) = parts.next() else {
            continue;
        };

        let mut model: Option<String> = None;
        for token in parts {
            if let Some(m) = token.strip_prefix("model:") {
                model = Some(m.replace('_', " "));
                break;
            }
        }

        let is_emulator = serial.starts_with("emulator-");
        let kind = if is_emulator { "simulator" } else { "physical" };
        let state = match raw_state {
            "device" => {
                if is_emulator {
                    "booted"
                } else {
                    "connected"
                }
            }
            "unauthorized" => "unauthorized",
            _ => "offline",
        };
        let display_name = model.unwrap_or_else(|| serial.to_string());
        let transport = if serial.contains(':') {
            Some("wifi".to_string())
        } else if is_emulator {
            Some("local".to_string())
        } else {
            Some("wired".to_string())
        };

        out.push(RunDevice {
            id: serial.to_string(),
            display_name,
            platform: "android".to_string(),
            kind: kind.to_string(),
            state: state.to_string(),
            os_version: None,
            transport,
            hardware_udid: None,
        });
    }
    out
}

/// 解析 `hdc list targets` 输出。
pub fn parse_hdc_targets_output(raw: &str) -> Vec<String> {
    raw.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.eq_ignore_ascii_case("[Empty]"))
        .map(str::to_string)
        .collect()
}

async fn run_command_stdout(program: &Path, args: &[&str], timeout_dur: Duration) -> Result<String, String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let output = timeout(timeout_dur, cmd.output())
        .await
        .map_err(|_| format!("执行设备查询超时: {}", program.display()))?
        .map_err(|e| format!("无法执行设备工具 ({}): {e}", program.display()))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("{} exited with {:?}", program.display(), output.status.code())
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

async fn list_ios_devices() -> Result<Vec<RunDevice>, String> {
    let tmp_path = std::env::temp_dir().join(format!("monogit-devicectl-{}.json", Uuid::new_v4()));
    let _guard = TempFileGuard(tmp_path.clone());
    let tmp_str = tmp_path.to_string_lossy().into_owned();

    let devicectl_fut = async {
        let mut cmd = Command::new("/usr/bin/xcrun");
        cmd.args(["devicectl", "list", "devices", "--json-output", &tmp_str])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let ok = timeout(DEVICE_CMD_TIMEOUT, cmd.output())
            .await
            .ok()
            .and_then(Result::ok)
            .is_some_and(|o| o.status.success());
        if ok {
            std::fs::read_to_string(&tmp_path)
                .map(|raw| parse_devicectl_devices_json(&raw))
                .unwrap_or_default()
        } else {
            Vec::new()
        }
    };

    let simctl_fut = async {
        run_command_stdout(
            Path::new("/usr/bin/xcrun"),
            &["simctl", "list", "devices", "available", "-j"],
            DEVICE_CMD_TIMEOUT,
        )
        .await
        .map(|raw| parse_simctl_devices_json(&raw))
        .unwrap_or_default()
    };

    let (physical, sims) = tokio::join!(devicectl_fut, simctl_fut);
    let mut all = Vec::with_capacity(physical.len() + sims.len());
    all.extend(physical);
    all.extend(sims);

    all.sort_by(|a, b| {
        let rank = |d: &RunDevice| -> u8 {
            match (d.kind.as_str(), d.state.as_str()) {
                ("physical", "connected") => 0,
                ("simulator", "booted") => 1,
                ("physical", _) => 2,
                _ => 3,
            }
        };
        rank(a)
            .cmp(&rank(b))
            .then_with(|| {
                parse_os_version_tuple(b.os_version.as_deref())
                    .cmp(&parse_os_version_tuple(a.os_version.as_deref()))
            })
            .then_with(|| a.display_name.cmp(&b.display_name))
    });

    Ok(all)
}

async fn list_android_devices(
    worktree: &Path,
    main_repo: &Path,
    locale: AppLocale,
) -> Result<Vec<RunDevice>, String> {
    let Some(toolchain) = find_android_toolchain(worktree, main_repo) else {
        return Err(pick(
            locale,
            "未检测到 Android SDK，请检查 local.properties 或 ANDROID_HOME",
            "Android SDK not detected; check local.properties or ANDROID_HOME",
        )
        .to_string());
    };

    let mut devices = if let Some(ref adb) = toolchain.adb_path {
        run_command_stdout(adb, &["devices", "-l"], DEVICE_CMD_TIMEOUT)
            .await
            .map(|raw| parse_adb_devices_output(&raw))
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    let mut booted_avd_names = HashSet::new();
    if let Some(ref adb) = toolchain.adb_path {
        for dev in &mut devices {
            if dev.kind == "simulator" && dev.state == "booted" {
                if let Ok(avd_out) =
                    run_command_stdout(adb, &["-s", &dev.id, "emu", "avd", "name"], SHORT_DEVICE_QUERY_TIMEOUT)
                        .await
                {
                    if let Some(first_line) = avd_out.lines().next().map(str::trim).filter(|s| !s.is_empty() && *s != "OK") {
                        booted_avd_names.insert(first_line.to_string());
                        dev.display_name = first_line.replace('_', " ");
                    }
                }
            }
        }
    }

    if let Some(ref emulator) = toolchain.emulator_path {
        if let Ok(avd_raw) = run_command_stdout(emulator, &["-list-avds"], DEVICE_CMD_TIMEOUT).await {
            for avd in avd_raw.lines().map(str::trim).filter(|s| !s.is_empty()) {
                if booted_avd_names.contains(avd) {
                    continue;
                }
                devices.push(RunDevice {
                    id: format!("avd:{avd}"),
                    display_name: avd.replace('_', " "),
                    platform: "android".to_string(),
                    kind: "avd".to_string(),
                    state: "shutdown".to_string(),
                    os_version: None,
                    transport: Some("local".to_string()),
                    hardware_udid: None,
                });
            }
        }
    }

    devices.sort_by(|a, b| {
        let rank = |d: &RunDevice| -> u8 {
            match (d.kind.as_str(), d.state.as_str()) {
                ("physical", "connected") => 0,
                ("simulator", "booted") => 1,
                ("avd", _) => 2,
                _ => 3,
            }
        };
        rank(a)
            .cmp(&rank(b))
            .then_with(|| a.display_name.cmp(&b.display_name))
    });

    Ok(devices)
}

async fn list_harmony_devices(locale: AppLocale) -> Result<Vec<RunDevice>, String> {
    let Some(toolchain) = find_deveco_toolchain() else {
        return Err(pick(
            locale,
            "未检测到 DevEco Studio，无法枚举鸿蒙设备",
            "DevEco Studio not detected on this machine",
        )
        .to_string());
    };
    let Some(hdc) = toolchain.hdc_path else {
        return Err(pick(
            locale,
            "未在 DevEco Studio 中找到 hdc 工具",
            "hdc binary not found inside DevEco Studio",
        )
        .to_string());
    };

    let raw = run_command_stdout(&hdc, &["list", "targets"], DEVICE_CMD_TIMEOUT)
        .await
        .unwrap_or_default();
    let targets = parse_hdc_targets_output(&raw);

    let mut out = Vec::with_capacity(targets.len());
    for target in targets.into_iter().take(8) {
        let market_name = run_command_stdout(
            &hdc,
            &["-t", &target, "shell", "param", "get", "const.product.marketname"],
            SHORT_DEVICE_QUERY_TIMEOUT,
        )
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !s.starts_with("[Fail]"));

        out.push(RunDevice {
            id: target.clone(),
            display_name: market_name.unwrap_or_else(|| target.clone()),
            platform: "harmony".to_string(),
            kind: if target.starts_with("127.0.0.1:") {
                "simulator".to_string()
            } else {
                "physical".to_string()
            },
            state: "connected".to_string(),
            os_version: None,
            transport: Some(if target.contains(':') {
                "wifi".to_string()
            } else {
                "wired".to_string()
            }),
            hardware_udid: None,
        });
    }

    Ok(out)
}

/// 按项目类型枚举真机、模拟器/AVD 或本机环境（仅在用户打开配置/点击刷新时按需触发，无后台轮询）。
pub async fn list_devices(
    project_kind: ProjectKind,
    worktree: &Path,
    main_repo: &Path,
    locale: AppLocale,
) -> Result<Vec<RunDevice>, String> {
    match project_kind {
        ProjectKind::XcodeIos => list_ios_devices().await,
        ProjectKind::XcodeMacos => Ok(vec![RunDevice {
            id: "macos-local".to_string(),
            display_name: pick(locale, "本机 Mac (macOS)", "This Mac (macOS)").to_string(),
            platform: "macos".to_string(),
            kind: "local".to_string(),
            state: "connected".to_string(),
            os_version: None,
            transport: Some("local".to_string()),
            hardware_udid: None,
        }]),
        ProjectKind::Android => list_android_devices(worktree, main_repo, locale).await,
        ProjectKind::Harmony => list_harmony_devices(locale).await,
        ProjectKind::Web | ProjectKind::Tauri | ProjectKind::Custom => Ok(vec![RunDevice {
            id: "local".to_string(),
            display_name: pick(locale, "本机环境", "Local Machine").to_string(),
            platform: "local".to_string(),
            kind: "local".to_string(),
            state: "connected".to_string(),
            os_version: None,
            transport: Some("local".to_string()),
            hardware_udid: None,
        }]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_devicectl_v6_and_legacy_physical_ios_devices() {
        let sample = r#"{
          "info": { "jsonVersion": 6 },
          "result": {
            "devices": [
              {
                "identifier": "00000000-1111-2222-3333-444444444444",
                "properties": {
                  "connection": { "state": "connected", "transportType": "wired" },
                  "hardware": { "fidelity": "physical", "osPlatform": "iOS", "udid": "00008150-0000000000000000" },
                  "software": { "osVersionNumber": { "stringValue": "27.3" } },
                  "state": { "name": "Test iPhone 17" }
                }
              },
              {
                "identifier": "SIM-ONLY",
                "properties": {
                  "connection": { "state": "disconnected", "transportType": "sameMachine" },
                  "hardware": { "fidelity": "simulated", "osPlatform": "iOS", "udid": "SIM-UDID" },
                  "state": { "name": "iPhone 17 Pro" }
                }
              },
              {
                "identifier": "LEGACY-PHYS",
                "connectionProperties": { "tunnelState": "connected", "transportType": "localNetwork" },
                "deviceProperties": { "name": "Legacy iPhone", "osVersionNumber": "18.1" },
                "hardwareProperties": { "reality": "physical", "platform": "iOS", "udid": "LEGACY-UDID" }
              }
            ]
          }
        }"#;

        let parsed = parse_devicectl_devices_json(sample);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].id, "00000000-1111-2222-3333-444444444444");
        assert_eq!(parsed[0].hardware_udid.as_deref(), Some("00008150-0000000000000000"));
        assert_eq!(parsed[0].display_name, "Test iPhone 17");
        assert_eq!(parsed[0].state, "connected");
        assert_eq!(parsed[0].os_version.as_deref(), Some("27.3"));

        assert_eq!(parsed[1].id, "LEGACY-PHYS");
        assert_eq!(parsed[1].transport.as_deref(), Some("wifi"));
        assert_eq!(parsed[1].hardware_udid.as_deref(), Some("LEGACY-UDID"));
    }

    #[test]
    fn parses_simctl_adb_and_hdc_outputs() {
        let simctl = r#"{
          "devices": {
            "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
              { "udid": "U1", "name": "iPhone 17 Pro", "state": "Booted", "isAvailable": true },
              { "udid": "U2", "name": "Old", "state": "Shutdown", "isAvailable": false }
            ],
            "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [
              { "udid": "W1", "name": "Watch", "state": "Shutdown", "isAvailable": true }
            ]
          }
        }"#;
        let sims = parse_simctl_devices_json(simctl);
        assert_eq!(sims.len(), 1);
        assert_eq!(sims[0].id, "U1");
        assert_eq!(sims[0].state, "booted");
        assert_eq!(sims[0].os_version.as_deref(), Some("26.0"));

        let adb = "List of devices attached\nR5CX123 device usb:1-1 product:dm1q model:SM_S911B device:dm1q\nemulator-5554 device product:sdk_gphone64\nABC unauthorized\n";
        let adevices = parse_adb_devices_output(adb);
        assert_eq!(adevices.len(), 3);
        assert_eq!(adevices[0].kind, "physical");
        assert_eq!(adevices[0].display_name, "SM S911B");
        assert_eq!(adevices[1].kind, "simulator");
        assert_eq!(adevices[1].state, "booted");
        assert_eq!(adevices[2].state, "unauthorized");

        assert_eq!(parse_hdc_targets_output("[Empty]\n"), Vec::<String>::new());
        assert_eq!(
            parse_hdc_targets_output("FMR022401\n127.0.0.1:5555\n"),
            vec!["FMR022401", "127.0.0.1:5555"]
        );
    }
}
