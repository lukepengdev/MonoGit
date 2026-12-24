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
const CONTROL_CMD_TIMEOUT: Duration = Duration::from_secs(20);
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
            emulator_name: None,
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
                display_name: name.clone(),
                platform: "ios".to_string(),
                kind: "simulator".to_string(),
                state: state.to_string(),
                os_version: os_version.clone(),
                transport: Some("local".to_string()),
                hardware_udid: Some(udid.to_string()),
                emulator_name: Some(name),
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
            emulator_name: None,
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarmonyEmulatorInfo {
    pub name: String,
    pub os_version: Option<String>,
    pub is_running: bool,
    pub device_type: Option<String>,
    pub instance_path: Option<String>,
    pub image_root: Option<String>,
    pub hdc_port: Option<u16>,
}

/// 解析 DevEco Studio `Emulator -list -details` 与 `~/.Huawei/Emulator/deployed/lists.json`。
pub fn parse_harmony_emulator_details_json(raw: &str) -> Vec<HarmonyEmulatorInfo> {
    let trimmed = raw.trim();
    let json_slice = match (trimmed.find('['), trimmed.rfind(']')) {
        (Some(start), Some(end)) if start <= end => &trimmed[start..=end],
        _ => return Vec::new(),
    };
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(json_slice) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for item in items {
        let Some(name) = item
            .get("name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
        else {
            continue;
        };

        let os_version = item
            .get("os.osVersion")
            .or_else(|| item.get("showVersion"))
            .or_else(|| item.get("hw.apiName"))
            .or_else(|| item.get("guestVersion"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let is_running = match item.get("isRunning") {
            Some(Value::Bool(b)) => *b,
            Some(Value::String(s)) => s.trim().eq_ignore_ascii_case("true"),
            _ => false,
        };

        let device_type = item
            .get("deviceType")
            .or_else(|| item.get("type"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let instance_path = item
            .get("instancePath")
            .or_else(|| item.get("path"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let image_root = item
            .get("imageRoot")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let hdc_port = item
            .get("hw.hdc.port")
            .and_then(|v| {
                v.as_u64()
                    .and_then(|n| u16::try_from(n).ok())
                    .or_else(|| v.as_str().and_then(|s| s.trim().parse::<u16>().ok()))
            })
            .filter(|&port| port > 0);

        out.push(HarmonyEmulatorInfo {
            name,
            os_version,
            is_running,
            device_type,
            instance_path,
            image_root,
            hdc_port,
        });
    }

    out
}

/// 兜底解析 `Emulator -list` 纯文本输出。
pub fn parse_harmony_emulator_list_names(raw: &str) -> Vec<HarmonyEmulatorInfo> {
    raw.lines()
        .map(str::trim)
        .filter(|line| {
            !line.is_empty()
                && !line.starts_with('[')
                && !line.starts_with('{')
                && !line.starts_with("Emulator:")
        })
        .map(|name| HarmonyEmulatorInfo {
            name: name.to_string(),
            os_version: None,
            is_running: false,
            device_type: None,
            instance_path: None,
            image_root: None,
            hdc_port: None,
        })
        .collect()
}

pub(crate) async fn discover_harmony_emulators(
    emulator_path: Option<&Path>,
) -> Vec<HarmonyEmulatorInfo> {
    if let Some(emulator) = emulator_path {
        if let Ok(details_raw) =
            run_command_stdout(emulator, &["-list", "-details"], DEVICE_CMD_TIMEOUT).await
        {
            let parsed = parse_harmony_emulator_details_json(&details_raw);
            if !parsed.is_empty() {
                return parsed;
            }
        }
        if let Ok(list_raw) = run_command_stdout(emulator, &["-list"], DEVICE_CMD_TIMEOUT).await {
            let parsed = parse_harmony_emulator_list_names(&list_raw);
            if !parsed.is_empty() {
                return parsed;
            }
        }
    }

    if let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) {
        let lists_path = home.join(".Huawei/Emulator/deployed/lists.json");
        if let Ok(raw) = std::fs::read_to_string(&lists_path) {
            let parsed = parse_harmony_emulator_details_json(&raw);
            if !parsed.is_empty() {
                return parsed;
            }
        }
    }

    Vec::new()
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
                        dev.emulator_name = Some(first_line.to_string());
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
                    emulator_name: Some(avd.to_string()),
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
    if toolchain.hdc_path.is_none() && toolchain.emulator_path.is_none() {
        return Err(pick(
            locale,
            "未在 DevEco Studio 中找到 hdc 或模拟器工具",
            "Neither hdc nor Emulator binary was found inside DevEco Studio",
        )
        .to_string());
    }

    let targets = if let Some(ref hdc) = toolchain.hdc_path {
        let raw = run_command_stdout(hdc, &["list", "targets"], DEVICE_CMD_TIMEOUT)
            .await
            .unwrap_or_default();
        parse_hdc_targets_output(&raw)
    } else {
        Vec::new()
    };

    let emulators = discover_harmony_emulators(toolchain.emulator_path.as_deref()).await;
    let mut represented_emulators = HashSet::new();
    let mut out = Vec::with_capacity(targets.len() + emulators.len());

    for target in targets.into_iter().take(8) {
        let is_emulator = target.starts_with("127.0.0.1:");
        let market_name = if let Some(ref hdc) = toolchain.hdc_path {
            run_command_stdout(
                hdc,
                &["-t", &target, "shell", "param", "get", "const.product.marketname"],
                SHORT_DEVICE_QUERY_TIMEOUT,
            )
            .await
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && !s.starts_with("[Fail]"))
        } else {
            None
        };

        if is_emulator {
            let matched = emulators
                .iter()
                .find(|e| e.is_running && !represented_emulators.contains(&e.name))
                .or_else(|| {
                    market_name.as_deref().and_then(|m| {
                        emulators
                            .iter()
                            .find(|e| !represented_emulators.contains(&e.name) && e.name == m)
                    })
                })
                .or_else(|| {
                    let unmatched: Vec<&HarmonyEmulatorInfo> = emulators
                        .iter()
                        .filter(|e| !represented_emulators.contains(&e.name))
                        .collect();
                    if unmatched.len() == 1 {
                        unmatched.into_iter().next()
                    } else {
                        None
                    }
                });

            if let Some(emu) = matched {
                represented_emulators.insert(emu.name.clone());
            }

            let display_name = matched
                .map(|e| e.name.clone())
                .or(market_name)
                .unwrap_or_else(|| target.clone());

            out.push(RunDevice {
                id: target,
                display_name,
                platform: "harmony".to_string(),
                kind: "simulator".to_string(),
                state: "booted".to_string(),
                os_version: matched.and_then(|e| e.os_version.clone()),
                transport: Some("local".to_string()),
                hardware_udid: None,
                emulator_name: matched.map(|e| e.name.clone()),
            });
        } else {
            out.push(RunDevice {
                id: target.clone(),
                display_name: market_name.unwrap_or_else(|| target.clone()),
                platform: "harmony".to_string(),
                kind: "physical".to_string(),
                state: "connected".to_string(),
                os_version: None,
                transport: Some(if target.contains(':') {
                    "wifi".to_string()
                } else {
                    "wired".to_string()
                }),
                hardware_udid: None,
                emulator_name: None,
            });
        }
    }

    for emu in emulators {
        if represented_emulators.contains(&emu.name) {
            continue;
        }
        let kind = if emu.is_running { "simulator" } else { "hvd" };
        let state = if emu.is_running { "booted" } else { "shutdown" };
        out.push(RunDevice {
            id: format!("hvd:{}", emu.name),
            display_name: emu.name.clone(),
            platform: "harmony".to_string(),
            kind: kind.to_string(),
            state: state.to_string(),
            os_version: emu.os_version,
            transport: Some("local".to_string()),
            hardware_udid: None,
            emulator_name: Some(emu.name),
        });
    }

    out.sort_by(|a, b| {
        let rank = |d: &RunDevice| -> u8 {
            match (d.kind.as_str(), d.state.as_str()) {
                ("physical", "connected") => 0,
                ("simulator", "booted") => 1,
                ("hvd", _) => 2,
                _ => 3,
            }
        };
        rank(a)
            .cmp(&rank(b))
            .then_with(|| a.display_name.cmp(&b.display_name))
    });

    Ok(out)
}

/// 关闭指定平台已启动的模拟器 / AVD / 鸿蒙 HVD 实例。
pub async fn shutdown_emulator_instance(
    project_kind: ProjectKind,
    device_id: &str,
    emulator_name: Option<&str>,
    worktree: &Path,
    main_repo: &Path,
    locale: AppLocale,
) -> Result<(), String> {
    match project_kind {
        ProjectKind::XcodeIos => {
            let output = timeout(
                CONTROL_CMD_TIMEOUT,
                Command::new("/usr/bin/xcrun")
                    .args(["simctl", "shutdown", device_id])
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .output(),
            )
            .await
            .map_err(|_| pick(locale, "关闭 iOS 模拟器超时", "Timed out shutting down iOS simulator").to_string())?
            .map_err(|e| format!("无法执行 simctl shutdown: {e}"))?;

            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                if !stderr.contains("current state: Shutdown") {
                    let msg = stderr.trim();
                    return Err(if msg.is_empty() {
                        pick(locale, "关闭 iOS 模拟器失败", "Failed to shut down iOS simulator")
                            .to_string()
                    } else {
                        msg.to_string()
                    });
                }
            }
            Ok(())
        }
        ProjectKind::Android => {
            let toolchain = find_android_toolchain(worktree, main_repo).ok_or_else(|| {
                pick(locale, "未检测到 Android SDK", "Android SDK not detected").to_string()
            })?;
            let adb = toolchain.adb_path.ok_or_else(|| {
                pick(locale, "未找到 adb 工具", "adb binary not found").to_string()
            })?;

            let serial = if device_id.starts_with("emulator-") {
                Some(device_id.to_string())
            } else {
                let wanted_avd = emulator_name
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| device_id.strip_prefix("avd:"));
                let raw = run_command_stdout(&adb, &["devices", "-l"], DEVICE_CMD_TIMEOUT)
                    .await
                    .unwrap_or_default();
                let mut found = None;
                for dev in parse_adb_devices_output(&raw) {
                    if dev.kind != "simulator" {
                        continue;
                    }
                    if let Some(target_avd) = wanted_avd {
                        if let Ok(avd_out) = run_command_stdout(
                            &adb,
                            &["-s", &dev.id, "emu", "avd", "name"],
                            SHORT_DEVICE_QUERY_TIMEOUT,
                        )
                        .await
                        {
                            let running_name = avd_out.lines().next().map(str::trim).unwrap_or("");
                            if running_name == target_avd {
                                found = Some(dev.id);
                                break;
                            }
                        }
                    } else {
                        found = Some(dev.id);
                        break;
                    }
                }
                found
            };

            let Some(serial) = serial else {
                return Ok(());
            };

            run_command_stdout(&adb, &["-s", &serial, "emu", "kill"], CONTROL_CMD_TIMEOUT).await?;

            for _ in 0..10 {
                tokio::time::sleep(Duration::from_millis(250)).await;
                let still_listed = run_command_stdout(&adb, &["devices"], SHORT_DEVICE_QUERY_TIMEOUT)
                    .await
                    .ok()
                    .is_some_and(|raw| {
                        parse_adb_devices_output(&raw)
                            .iter()
                            .any(|d| d.id == serial)
                    });
                if !still_listed {
                    break;
                }
            }
            Ok(())
        }
        ProjectKind::Harmony => {
            let toolchain = find_deveco_toolchain().ok_or_else(|| {
                pick(locale, "未检测到 DevEco Studio", "DevEco Studio not detected").to_string()
            })?;
            let emulator = toolchain.emulator_path.clone().ok_or_else(|| {
                pick(
                    locale,
                    "未在 DevEco Studio 中找到 Emulator 工具",
                    "DevEco Emulator binary not found",
                )
                .to_string()
            })?;

            let mut target_name = emulator_name
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    device_id
                        .strip_prefix("hvd:")
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                });

            if target_name.is_none() {
                let emus = discover_harmony_emulators(Some(&emulator)).await;
                target_name = emus
                    .iter()
                    .find(|e| e.is_running)
                    .or_else(|| if emus.len() == 1 { emus.first() } else { None })
                    .map(|e| e.name.clone());
            }

            let Some(name) = target_name else {
                return Err(pick(
                    locale,
                    "未能识别待关闭的鸿蒙模拟器实例名称",
                    "Could not resolve HarmonyOS emulator instance name",
                )
                .to_string());
            };

            let _ = run_command_stdout(&emulator, &["-stop", &name], CONTROL_CMD_TIMEOUT).await?;

            if device_id.starts_with("127.0.0.1:") {
                if let Some(ref hdc) = toolchain.hdc_path {
                    for _ in 0..10 {
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        let still_present =
                            run_command_stdout(hdc, &["list", "targets"], SHORT_DEVICE_QUERY_TIMEOUT)
                                .await
                                .ok()
                                .is_some_and(|raw| {
                                    parse_hdc_targets_output(&raw)
                                        .iter()
                                        .any(|t| t == device_id)
                                });
                        if !still_present {
                            break;
                        }
                    }
                }
            }
            Ok(())
        }
        _ => Err(pick(
            locale,
            "当前工程类型不支持关闭模拟器",
            "Emulator shutdown is not supported for this project type",
        )
        .to_string()),
    }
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
            emulator_name: None,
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
            emulator_name: None,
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

    #[test]
    fn parses_harmony_emulator_details_and_fallback_lists() {
        let details = r#"info: scanning deployed instances
[
  {
    "deviceType": "phone",
    "hw.hdc.port": "notset",
    "imageRoot": "/Users/demo/Library/Huawei/Sdk",
    "instancePath": "/Users/demo/.Huawei/Emulator/deployed/Demo Phone",
    "isRunning": "false",
    "name": "Demo Phone",
    "os.osVersion": "HarmonyOS 6.1.1(24)",
    "uuid": "00000000-1111-2222-3333-444444444444"
  },
  {
    "deviceType": "tablet",
    "hw.hdc.port": "5556",
    "isRunning": true,
    "name": "Demo Tablet",
    "os.osVersion": "HarmonyOS 6.0.0(20)"
  }
]"#;
        let parsed = parse_harmony_emulator_details_json(details);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].name, "Demo Phone");
        assert!(!parsed[0].is_running);
        assert_eq!(parsed[0].os_version.as_deref(), Some("HarmonyOS 6.1.1(24)"));
        assert_eq!(parsed[0].device_type.as_deref(), Some("phone"));
        assert_eq!(
            parsed[0].instance_path.as_deref(),
            Some("/Users/demo/.Huawei/Emulator/deployed/Demo Phone")
        );
        assert_eq!(parsed[0].image_root.as_deref(), Some("/Users/demo/Library/Huawei/Sdk"));
        assert_eq!(parsed[0].hdc_port, None);
        assert!(parsed[1].is_running);
        assert_eq!(parsed[1].hdc_port, Some(5556));

        let lists_json = r#"[
          {
            "name": "Fallback Phone",
            "path": "/Users/demo/.Huawei/Emulator/deployed/Fallback Phone",
            "type": "phone",
            "showVersion": "HarmonyOS 6.1.1(24)",
            "uuid": "00000000-1111-2222-3333-444444444445"
          }
        ]"#;
        let from_lists = parse_harmony_emulator_details_json(lists_json);
        assert_eq!(from_lists.len(), 1);
        assert_eq!(from_lists[0].name, "Fallback Phone");
        assert!(!from_lists[0].is_running);
        assert_eq!(
            from_lists[0].instance_path.as_deref(),
            Some("/Users/demo/.Huawei/Emulator/deployed/Fallback Phone")
        );
        assert_eq!(from_lists[0].image_root, None);
        assert_eq!(from_lists[0].hdc_port, None);

        let plain = parse_harmony_emulator_list_names("Emulator: log line\nDemo Phone\nDemo Tablet\n");
        assert_eq!(plain.len(), 2);
        assert_eq!(plain[0].name, "Demo Phone");
        assert_eq!(plain[1].name, "Demo Tablet");
    }
}
