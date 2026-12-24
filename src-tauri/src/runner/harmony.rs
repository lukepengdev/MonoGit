use std::collections::{HashSet, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant, SystemTime};

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

use crate::i18n::{pick, AppLocale};
use crate::runner::bootstrap::{parse_dotenv_file_for_child_env, sync_worktree_ignored_files};
use crate::runner::detect::parse_json5_value;
use crate::runner::devices::{
    discover_harmony_emulators, list_devices, parse_hdc_targets_output,
};
use crate::runner::{
    resolve_toolchain_env, sanitize_terminal_line, ProjectKind, RunContext, RunPhase, RunRequest,
    SpawnCommandSpec,
};

const HARMONY_EMU_BOOT_TIMEOUT: Duration = Duration::from_secs(180);
const EMU_LOG_READ_CHUNK_BYTES: u64 = 64 * 1024;
const MAX_RECENT_EMU_LINES: usize = 60;

pub(crate) fn build_harmony_emulator_start_args(
    hvd_name: &str,
    instance_path: Option<&str>,
    image_root: Option<&str>,
) -> Vec<String> {
    let mut args = vec!["-start".to_string(), hvd_name.to_string()];

    let path_parent = instance_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|p| Path::new(p).parent())
        .map(|p| p.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::env::var_os("HOME")
                .map(|h| PathBuf::from(h).join(".Huawei/Emulator/deployed"))
                .filter(|p| p.is_dir())
                .map(|p| p.to_string_lossy().into_owned())
        });

    if let Some(dir) = path_parent {
        args.push("-path".to_string());
        args.push(dir);
    }

    if let Some(root) = image_root.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-imageRoot".to_string());
        args.push(root.to_string());
    }

    args
}

pub(crate) fn filter_harmony_emulator_log_line(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    const NOISY_SUBSTRINGS: [&str; 7] = [
        "Cannot open file ':/light/",
        "Populating font family aliases",
        "HiviewxClient",
        "Elapsed time :",
        "curFree =",
        "DeleteDirectoryIfUnoccupied",
        "QHostAddress",
    ];
    if NOISY_SUBSTRINGS.iter().any(|needle| trimmed.contains(needle)) {
        return None;
    }

    const KEEP_MARKERS: [&str; 11] = [
        "[Error]",
        "[Critical]",
        "[Warning]",
        "CheckImage",
        "ShowBootAnimation",
        "Guest OS Boot Completed",
        "StopBootAnimation",
        "HdcClient",
        "QuitEmulator",
        "System is reset",
        "MacTaskCall",
    ];
    if !KEEP_MARKERS.iter().any(|marker| trimmed.contains(marker)) {
        return None;
    }

    let body = ["[Error]", "[Critical]", "[Warning]", "[Info]"]
        .iter()
        .filter_map(|tag| trimmed.find(tag))
        .min()
        .map_or(trimmed, |idx| &trimmed[idx..]);

    let capped: String = body.chars().take(240).collect();
    Some(format!("[Emulator] {capped}"))
}

pub(crate) fn read_new_emulator_log_lines(path: &Path, offset: &mut u64) -> Vec<String> {
    let Ok(mut file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let Ok(meta) = file.metadata() else {
        return Vec::new();
    };
    let file_len = meta.len();
    if file_len < *offset {
        *offset = 0;
    }
    if file_len == *offset {
        return Vec::new();
    }
    if file.seek(SeekFrom::Start(*offset)).is_err() {
        return Vec::new();
    }

    let mut buf = Vec::new();
    if file
        .by_ref()
        .take(EMU_LOG_READ_CHUNK_BYTES)
        .read_to_end(&mut buf)
        .is_err()
        || buf.is_empty()
    {
        return Vec::new();
    }

    let consume_len = match buf.iter().rposition(|&b| b == b'\n') {
        Some(pos) => pos + 1,
        None if (buf.len() as u64) >= EMU_LOG_READ_CHUNK_BYTES => buf.len(),
        None => return Vec::new(),
    };

    *offset = offset.saturating_add(consume_len as u64);
    String::from_utf8_lossy(&buf[..consume_len])
        .lines()
        .map(str::to_string)
        .collect()
}

pub(crate) fn build_harmony_launch_error_hint(
    lines: &[String],
    locale: AppLocale,
) -> Option<String> {
    let joined = lines.join("\n").to_ascii_lowercase();
    if joined.contains("lock")
        || joined.contains("screen")
        || joined.contains("keyguard")
        || joined.contains("2097177")
        || joined.contains("16000019")
        || joined.contains("background")
    {
        return Some(
            pick(
                locale,
                "模拟器或设备当前可能处于锁屏/熄屏状态，请先解锁并保持亮屏后重试。",
                "The emulator or device appears locked or screen-off; unlock it and keep the screen awake before retrying.",
            )
            .to_string(),
        );
    }

    if joined.contains("unable to find ability")
        || joined.contains("not found")
        || joined.contains("bundle")
    {
        return Some(
            pick(
                locale,
                "未能找到入口 Ability，请检查 AppScope/app.json5 的 bundleName 与 entry/src/main/module.json5 的 mainElement，并确认设备已解锁。",
                "Entry Ability not found; check bundleName / mainElement and verify the device screen is unlocked.",
            )
            .to_string(),
        );
    }

    Some(
        pick(
            locale,
            "请确认鸿蒙模拟器/设备已解锁且处于亮屏状态，然后再重试拉起应用。",
            "Ensure the HarmonyOS emulator or device is unlocked and awake, then retry launching the app.",
        )
        .to_string(),
    )
}

async fn query_hdc_targets(hdc: &Path, dur: Duration) -> Vec<String> {
    tokio::time::timeout(dur, Command::new(hdc).args(["list", "targets"]).output())
        .await
        .ok()
        .and_then(Result::ok)
        .map(|o| parse_hdc_targets_output(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or_default()
}

fn push_recent_emu_line(buf: &mut VecDeque<String>, line: String) {
    if line.is_empty() {
        return;
    }
    if buf.len() >= MAX_RECENT_EMU_LINES {
        buf.pop_front();
    }
    buf.push_back(line);
}

fn flush_emulator_logs(
    ctx: &RunContext,
    line_rx: &mut mpsc::Receiver<(String, String)>,
    log_path: Option<&Path>,
    log_offset: &mut u64,
    recent_emu_lines: &mut VecDeque<String>,
    guest_boot_completed: &mut bool,
) {
    while let Ok((stream, raw_line)) = line_rx.try_recv() {
        ctx.append_stream_log(&stream, &raw_line);
        let clean = sanitize_terminal_line(&raw_line);
        if !clean.is_empty() {
            push_recent_emu_line(recent_emu_lines, clean);
        }
    }

    if let Some(path) = log_path {
        for raw_line in read_new_emulator_log_lines(path, log_offset) {
            if raw_line.contains("Guest OS Boot Completed") {
                *guest_boot_completed = true;
            }
            if let Some(msg) = filter_harmony_emulator_log_line(&raw_line) {
                ctx.append_stream_log("stdout", &msg);
                if msg.contains("[Error]") || msg.contains("[Critical]") || msg.contains("[Warning]") {
                    push_recent_emu_line(recent_emu_lines, msg);
                }
            }
        }
    }
}

fn parse_harmony_target(raw: Option<&str>) -> (String, String) {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty());
    match trimmed.and_then(|s| s.split_once(':')) {
        Some((p, m)) if !p.is_empty() && !m.is_empty() => (p.to_string(), m.to_string()),
        _ => ("default".to_string(), "debug".to_string()),
    }
}

fn find_built_hap(outputs_dir: &Path) -> Option<PathBuf> {
    if !outputs_dir.is_dir() {
        return None;
    }
    let mut candidates: Vec<(SystemTime, PathBuf)> = Vec::new();
    let mut stack = vec![outputs_dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                stack.push(p);
                continue;
            }
            if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                if name.ends_with("-signed.hap") || name.ends_with(".hap") {
                    let mtime = std::fs::metadata(&p)
                        .and_then(|m| m.modified())
                        .unwrap_or(SystemTime::UNIX_EPOCH);
                    candidates.push((mtime, p));
                }
            }
        }
    }
    candidates.sort_by(|a, b| {
        let a_signed = a
            .1
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|n| n.ends_with("-signed.hap"));
        let b_signed = b
            .1
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|n| n.ends_with("-signed.hap"));
        b_signed.cmp(&a_signed).then_with(|| b.0.cmp(&a.0))
    });
    candidates.into_iter().next().map(|(_, p)| p)
}

fn read_harmony_bundle_and_ability(wt: &Path) -> Option<(String, String)> {
    let app_raw = std::fs::read_to_string(wt.join("AppScope/app.json5")).ok()?;
    let app_json = parse_json5_value(&app_raw)?;
    let bundle_name = app_json
        .get("app")?
        .get("bundleName")?
        .as_str()?
        .to_string();

    let ability = std::fs::read_to_string(wt.join("entry/src/main/module.json5"))
        .ok()
        .and_then(|raw| parse_json5_value(&raw))
        .and_then(|v| {
            v.get("module")?
                .get("mainElement")?
                .as_str()
                .map(str::to_string)
        })
        .unwrap_or_else(|| "EntryAbility".to_string());

    Some((bundle_name, ability))
}

pub async fn run_harmony(ctx: &mut RunContext, req: &RunRequest) {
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
    let Some(deveco) = toolchain.deveco else {
        ctx.finish_error(
            pick(
                locale,
                "未检测到 DevEco Studio，请先在 /Applications 安装 DevEco Studio",
                "DevEco Studio not detected in /Applications",
            )
            .to_string(),
            None,
        );
        return;
    };

    let Some(hvigorw) = deveco.hvigorw_path else {
        ctx.finish_error(
            pick(
                locale,
                "未在 DevEco Studio 中找到 hvigorw 工具",
                "hvigorw binary not found inside DevEco Studio",
            )
            .to_string(),
            None,
        );
        return;
    };
    let Some(hdc) = deveco.hdc_path else {
        ctx.finish_error(
            pick(
                locale,
                "未在 DevEco Studio 中找到 hdc 工具",
                "hdc binary not found inside DevEco Studio",
            )
            .to_string(),
            None,
        );
        return;
    };

    let mut device_id = req
        .device_id
        .clone()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if device_id.is_none() {
        if let Ok(devs) = list_devices(ProjectKind::Harmony, wt, main_repo, locale).await {
            device_id = devs.into_iter().next().map(|d| d.id);
        }
    }
    let Some(mut target_dev) = device_id else {
        ctx.finish_error(
            pick(
                locale,
                "未检测到在线鸿蒙真机或模拟器，请确认 hdc 已连接设备",
                "No connected HarmonyOS device or emulator found via hdc",
            )
            .to_string(),
            None,
        );
        return;
    };

    let mut emulator_name = req
        .emulator_name
        .clone()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let path_with_deveco = {
        let mut parts: Vec<String> = Vec::new();
        if let Some(ref node_dir) = deveco.node_bin_dir {
            parts.push(node_dir.to_string_lossy().into_owned());
        }
        if let Some(hdc_dir) = hdc.parent() {
            parts.push(hdc_dir.to_string_lossy().into_owned());
        }
        if parts.is_empty() {
            toolchain.path_var.clone()
        } else {
            format!("{}:{}", parts.join(":"), toolchain.path_var)
        }
    };

    if let Some(hvd_name) = target_dev.strip_prefix("hvd:").map(str::to_string) {
        let Some(ref emulator) = deveco.emulator_path else {
            ctx.finish_error(
                pick(
                    locale,
                    "未在 DevEco Studio 中找到 Emulator 工具",
                    "DevEco Emulator binary not found inside DevEco Studio",
                )
                .to_string(),
                None,
            );
            return;
        };
        emulator_name = Some(hvd_name.clone());

        let _ = tokio::time::timeout(
            Duration::from_secs(5),
            Command::new(&hdc)
                .arg("start")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status(),
        )
        .await;

        let emu_info = discover_harmony_emulators(Some(emulator))
            .await
            .into_iter()
            .find(|e| e.name == hvd_name);
        let start_args = build_harmony_emulator_start_args(
            &hvd_name,
            emu_info.as_ref().and_then(|i| i.instance_path.as_deref()),
            emu_info.as_ref().and_then(|i| i.image_root.as_deref()),
        );
        let hdc_port = emu_info.as_ref().and_then(|i| i.hdc_port).unwrap_or(5555);
        let emulator_log_path = emu_info
            .as_ref()
            .and_then(|i| i.instance_path.as_deref())
            .map(|p| PathBuf::from(p).join("Log/Emulator.log"))
            .or_else(|| {
                std::env::var_os("HOME").map(|h| {
                    PathBuf::from(h)
                        .join(".Huawei/Emulator/deployed")
                        .join(&hvd_name)
                        .join("Log/Emulator.log")
                })
            });
        let mut log_offset = emulator_log_path
            .as_deref()
            .and_then(|p| std::fs::metadata(p).ok())
            .map(|m| m.len())
            .unwrap_or(0);

        let before_targets: HashSet<String> = query_hdc_targets(&hdc, Duration::from_secs(5))
            .await
            .into_iter()
            .collect();
        let before_has_emu = before_targets.iter().any(|t| t.starts_with("127.0.0.1:"));

        ctx.update_phase(
            RunPhase::Launching,
            Some(format!("Emulator {}", start_args.join(" "))),
        );
        ctx.append_system_log(
            "info",
            format!(
                "{}: {hvd_name}",
                pick(locale, "正在启动鸿蒙模拟器", "Starting HarmonyOS emulator")
            ),
        );

        let mut emu_cmd = Command::new(emulator);
        emu_cmd
            .args(&start_args)
            .env("PATH", &path_with_deveco)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(ref sdk) = deveco.sdk_home {
            emu_cmd.env("DEVECO_SDK_HOME", sdk);
        }

        let mut emu_child = match emu_cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                ctx.finish_error(
                    format!(
                        "{}: {err}",
                        pick(locale, "启动鸿蒙模拟器失败", "Failed to start HarmonyOS emulator")
                    ),
                    None,
                );
                return;
            }
        };

        let (emu_line_tx, mut emu_line_rx) = mpsc::channel::<(String, String)>(128);
        if let Some(stdout) = emu_child.stdout.take() {
            let tx = emu_line_tx.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    if tx.send(("stdout".to_string(), line)).await.is_err() {
                        break;
                    }
                }
            });
        }
        if let Some(stderr) = emu_child.stderr.take() {
            let tx = emu_line_tx.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    if tx.send(("stderr".to_string(), line)).await.is_err() {
                        break;
                    }
                }
            });
        }
        drop(emu_line_tx);

        let boot_start = Instant::now();
        let deadline = boot_start + HARMONY_EMU_BOOT_TIMEOUT;
        let mut first_seen_at: Option<Instant> = None;
        let mut booted_target: Option<String> = None;
        let mut recent_emu_lines: VecDeque<String> = VecDeque::with_capacity(MAX_RECENT_EMU_LINES);
        let mut guest_boot_completed = false;
        let mut last_tconn_attempt: Option<Instant> = None;
        let mut logged_tconn = false;
        let mut logged_target_detected = false;
        let mut exited_zero_at: Option<Instant> = None;

        while Instant::now() < deadline {
            if !ctx.sleep_cancellable(Duration::from_millis(1500)).await {
                let _ = tokio::time::timeout(
                    Duration::from_secs(10),
                    Command::new(emulator).args(["-stop", &hvd_name]).status(),
                )
                .await;
                let _ = emu_child.kill().await;
                ctx.finish_stopped();
                return;
            }

            flush_emulator_logs(
                ctx,
                &mut emu_line_rx,
                emulator_log_path.as_deref(),
                &mut log_offset,
                &mut recent_emu_lines,
                &mut guest_boot_completed,
            );

            let mut cur_targets = query_hdc_targets(&hdc, Duration::from_secs(3)).await;
            let mut candidate = cur_targets.iter().find(|t| {
                t.starts_with("127.0.0.1:") && (!before_targets.contains(*t) || !before_has_emu)
            });

            if candidate.is_none()
                && (guest_boot_completed || boot_start.elapsed() >= Duration::from_secs(12))
                && last_tconn_attempt.is_none_or(|t| t.elapsed() >= Duration::from_secs(6))
            {
                last_tconn_attempt = Some(Instant::now());
                let port_open = tokio::task::spawn_blocking(move || {
                    let addr = SocketAddr::from(([127, 0, 0, 1], hdc_port));
                    TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
                })
                .await
                .unwrap_or(false);
                if port_open {
                    let addr = format!("127.0.0.1:{hdc_port}");
                    if !logged_tconn {
                        logged_tconn = true;
                        ctx.append_system_log(
                            "info",
                            format!(
                                "{} ({addr})…",
                                pick(locale, "正在主动连接 hdc", "Connecting hdc target")
                            ),
                        );
                    }
                    let _ = tokio::time::timeout(
                        Duration::from_secs(3),
                        Command::new(&hdc)
                            .args(["tconn", &addr])
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .output(),
                    )
                    .await;
                    cur_targets = query_hdc_targets(&hdc, Duration::from_secs(3)).await;
                    candidate = cur_targets.iter().find(|t| {
                        t.starts_with("127.0.0.1:")
                            && (!before_targets.contains(*t) || !before_has_emu)
                    });
                }
            }

            if let Some(cand) = candidate.cloned() {
                if !logged_target_detected {
                    logged_target_detected = true;
                    ctx.append_system_log(
                        "info",
                        format!(
                            "{} ({cand})",
                            pick(
                                locale,
                                "已检测到鸿蒙模拟器，等待系统就绪…",
                                "Detected HarmonyOS emulator; waiting for system ready…",
                            )
                        ),
                    );
                }
                let seen = *first_seen_at.get_or_insert_with(Instant::now);
                let boot_event_ok = tokio::time::timeout(
                    Duration::from_secs(2),
                    Command::new(&hdc)
                        .args(["-t", &cand, "shell", "param", "get", "bootevent.boot.completed"])
                        .output(),
                )
                .await
                .ok()
                .and_then(Result::ok)
                .is_some_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "true");

                let sys_boot_ok = if !boot_event_ok {
                    tokio::time::timeout(
                        Duration::from_secs(2),
                        Command::new(&hdc)
                            .args(["-t", &cand, "shell", "param", "get", "sys.boot_completed"])
                            .output(),
                    )
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .is_some_and(|o| String::from_utf8_lossy(&o.stdout).trim() == "1")
                } else {
                    false
                };

                let fallback_shell_ok = if !boot_event_ok
                    && !sys_boot_ok
                    && (guest_boot_completed || seen.elapsed() >= Duration::from_secs(10))
                {
                    tokio::time::timeout(
                        Duration::from_secs(2),
                        Command::new(&hdc)
                            .args(["-t", &cand, "shell", "echo", "ok"])
                            .output(),
                    )
                    .await
                    .ok()
                    .and_then(Result::ok)
                    .is_some_and(|o| o.status.success())
                } else {
                    false
                };

                if boot_event_ok || sys_boot_ok || fallback_shell_ok {
                    booted_target = Some(cand);
                    break;
                }
            } else if let Ok(Some(exit_status)) = emu_child.try_wait() {
                if !exit_status.success() {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    flush_emulator_logs(
                        ctx,
                        &mut emu_line_rx,
                        emulator_log_path.as_deref(),
                        &mut log_offset,
                        &mut recent_emu_lines,
                        &mut guest_boot_completed,
                    );
                    let detail = recent_emu_lines.back().cloned().unwrap_or_default();
                    let lower = recent_emu_lines
                        .iter()
                        .cloned()
                        .collect::<Vec<_>>()
                        .join("\n")
                        .to_ascii_lowercase();
                    let hint = if lower.contains("license") || lower.contains("agreement") {
                        Some(
                            pick(
                                locale,
                                "请先在 DevEco Studio 中启动一次模拟器或执行 Emulator -license accept 以同意服务协议。",
                                "Open the emulator once in DevEco Studio or run Emulator -license accept.",
                            )
                            .to_string(),
                        )
                    } else {
                        None
                    };
                    let msg = if detail.is_empty() {
                        format!(
                            "{}: {hvd_name}",
                            pick(locale, "启动鸿蒙模拟器失败", "Failed to start HarmonyOS emulator")
                        )
                    } else {
                        format!(
                            "{} ({detail})",
                            pick(locale, "启动鸿蒙模拟器失败", "Failed to start HarmonyOS emulator")
                        )
                    };
                    ctx.finish_error(msg, hint);
                    return;
                }

                let zero_since = *exited_zero_at.get_or_insert_with(Instant::now);
                if zero_since.elapsed() >= Duration::from_secs(5) {
                    let still_running = discover_harmony_emulators(Some(emulator))
                        .await
                        .into_iter()
                        .find(|e| e.name == hvd_name)
                        .is_some_and(|e| e.is_running);
                    if !still_running {
                        flush_emulator_logs(
                            ctx,
                            &mut emu_line_rx,
                            emulator_log_path.as_deref(),
                            &mut log_offset,
                            &mut recent_emu_lines,
                            &mut guest_boot_completed,
                        );
                        let detail = recent_emu_lines.back().cloned().unwrap_or_default();
                        let msg = if detail.is_empty() {
                            format!(
                                "{}: {hvd_name}",
                                pick(
                                    locale,
                                    "鸿蒙模拟器进程提前退出，未检测到在线实例",
                                    "HarmonyOS emulator exited early without coming online",
                                )
                            )
                        } else {
                            format!(
                                "{} ({detail})",
                                pick(
                                    locale,
                                    "鸿蒙模拟器进程提前退出",
                                    "HarmonyOS emulator exited early",
                                )
                            )
                        };
                        ctx.finish_error(
                            msg,
                            Some(
                                pick(
                                    locale,
                                    "请查看上方 Emulator 日志，或先在 DevEco Studio 启动一次该模拟器确认状态。",
                                    "Inspect the Emulator logs above or launch this emulator once in DevEco Studio.",
                                )
                                .to_string(),
                            ),
                        );
                        return;
                    }
                }
            }
        }

        let Some(booted) = booted_target else {
            flush_emulator_logs(
                ctx,
                &mut emu_line_rx,
                emulator_log_path.as_deref(),
                &mut log_offset,
                &mut recent_emu_lines,
                &mut guest_boot_completed,
            );
            let _ = tokio::time::timeout(
                Duration::from_secs(10),
                Command::new(emulator).args(["-stop", &hvd_name]).status(),
            )
            .await;
            let _ = emu_child.kill().await;
            ctx.finish_error(
                pick(
                    locale,
                    "等待鸿蒙模拟器启动超时，请先手动拉起后重试",
                    "Timed out waiting for HarmonyOS emulator to finish booting",
                )
                .to_string(),
                Some(
                    pick(
                        locale,
                        "可检查模拟器窗口是否已弹出、是否停留在锁屏界面，或先在 DevEco Studio 打开一次确认首次启动与协议授权。",
                        "Check whether the emulator window opened or is at the lock screen, or open it once in DevEco Studio.",
                    )
                    .to_string(),
                ),
            );
            return;
        };
        target_dev = booted;
    } else if target_dev.starts_with("127.0.0.1:") && emulator_name.is_none() {
        let emus = discover_harmony_emulators(deveco.emulator_path.as_deref()).await;
        emulator_name = emus
            .iter()
            .find(|e| e.is_running)
            .or_else(|| if emus.len() == 1 { emus.first() } else { None })
            .map(|e| e.name.clone());
    }

    let is_emulator = target_dev.starts_with("127.0.0.1:");
    ctx.update_runtime_target(
        Some(target_dev.clone()),
        Some(if is_emulator { "simulator" } else { "physical" }.to_string()),
        emulator_name,
        is_emulator,
    );

    let mut base_envs = vec![("PATH".to_string(), path_with_deveco)];
    if let Some(ref sdk) = deveco.sdk_home {
        base_envs.push((
            "DEVECO_SDK_HOME".to_string(),
            sdk.to_string_lossy().into_owned(),
        ));
    }

    if req.auto_install_deps
        && wt.join("oh-package.json5").is_file()
        && !wt.join("oh_modules").exists()
    {
        let Some(ref ohpm) = deveco.ohpm_path else {
            ctx.finish_error(
                pick(locale, "缺失 oh_modules 且未找到 ohpm 工具", "oh_modules missing and ohpm not found")
                    .to_string(),
                None,
            );
            return;
        };
        ctx.update_phase(RunPhase::InstallingDeps, Some("ohpm install".to_string()));
        let dep_res = match ctx
            .spawn_cancellable_command(SpawnCommandSpec {
                program: ohpm.to_string_lossy().into_owned(),
                args: vec!["install".to_string()],
                cwd: wt.to_path_buf(),
                envs: base_envs.clone(),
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
        if dep_res.cancelled {
            ctx.finish_stopped();
            return;
        }
        if !dep_res.success {
            ctx.finish_error(
                pick(locale, "ohpm install 执行失败", "ohpm install failed").to_string(),
                None,
            );
            return;
        }
    }

    // 签名模式双兼容：build-profile.json5 signingConfigs 或内存安全加载 .env.signing / 环境变量
    let has_profile_signing = std::fs::read_to_string(wt.join("build-profile.json5"))
        .ok()
        .and_then(|s| parse_json5_value(&s))
        .and_then(|v| {
            v.get("app")?
                .get("signingConfigs")?
                .as_array()
                .map(|arr| !arr.is_empty())
        })
        .unwrap_or(false);

    let env_signing_file = if wt.join(".env.signing").is_file() {
        Some(wt.join(".env.signing"))
    } else if main_repo.join(".env.signing").is_file() {
        Some(main_repo.join(".env.signing"))
    } else {
        None
    };

    let mut signing_envs: Vec<(String, String)> = Vec::new();
    if let Some(ref env_path) = env_signing_file {
        match parse_dotenv_file_for_child_env(env_path) {
            Ok(pairs) if !pairs.is_empty() => {
                ctx.append_system_log(
                    "info",
                    format!(
                        "{} ({} keys)",
                        pick(
                            locale,
                            "已安全注入 .env.signing 签名环境变量（值已脱敏）",
                            "Loaded signing env variables from .env.signing (values redacted)",
                        ),
                        pairs.len()
                    ),
                );
                signing_envs.extend(pairs);
            }
            Ok(_) => {}
            Err(err) => {
                ctx.finish_error(err, None);
                return;
            }
        }
    }

    let has_env_signing =
        !signing_envs.is_empty() || crate::runner::detect::has_signing_env_vars_in_process();

    if !has_profile_signing && !has_env_signing {
        if is_emulator {
            ctx.append_system_log(
                "info",
                pick(
                    locale,
                    "未配置签名，将构建调试包并尝试安装到鸿蒙模拟器",
                    "No signing config; building debug HAP for HarmonyOS emulator",
                ),
            );
        } else {
            ctx.finish_error(
                pick(
                    locale,
                    "当前鸿蒙工程缺少签名配置，无法安装到真机",
                    "HarmonyOS signing configuration is missing; cannot build signed HAP",
                )
                .to_string(),
                Some(
                    pick(
                        locale,
                        "请先点击「在 DevEco Studio 打开」完成一次自动签名，或在主仓根目录创建 .env.signing 后重新同步运行。",
                        "Click Open in DevEco Studio once to configure automatic signing, or add .env.signing in the main repository.",
                    )
                    .to_string(),
                ),
            );
            return;
        }
    }

    let (product, build_mode) = parse_harmony_target(req.target_name.as_deref());
    let mut build_envs = base_envs;
    build_envs.extend(signing_envs);

    let hvigor_args = vec![
        "assembleHap".to_string(),
        "--mode".to_string(),
        "module".to_string(),
        "-p".to_string(),
        format!("product={product}"),
        "-p".to_string(),
        format!("buildMode={build_mode}"),
        "--no-daemon".to_string(),
    ];
    let preview = format!("hvigorw {}", hvigor_args.join(" "));
    ctx.update_phase(RunPhase::Building, Some(preview));

    let build_res = match ctx
        .spawn_cancellable_command(SpawnCommandSpec {
            program: hvigorw.to_string_lossy().into_owned(),
            args: hvigor_args,
            cwd: wt.to_path_buf(),
            envs: build_envs,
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
                "Hvigor 构建失败，请查看下方日志",
                "Hvigor build failed; inspect logs below",
            )
            .to_string(),
            None,
        );
        return;
    }

    let outputs_dir = wt.join("entry/build").join(&product).join("outputs");
    let Some(hap_path) = find_built_hap(&outputs_dir) else {
        ctx.finish_error(
            format!(
                "{}: {}",
                pick(locale, "未在输出目录找到 .hap 构建产物", "Built .hap artifact not found in"),
                outputs_dir.display()
            ),
            None,
        );
        return;
    };

    let hdc_str = hdc.to_string_lossy().into_owned();
    let hap_str = hap_path.to_string_lossy().into_owned();
    ctx.update_phase(RunPhase::Installing, None);

    let install_res = match ctx
        .spawn_cancellable_command(SpawnCommandSpec {
            program: hdc_str.clone(),
            args: vec![
                "-t".to_string(),
                target_dev.clone(),
                "app".to_string(),
                "install".to_string(),
                "-r".to_string(),
                hap_str,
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
        let joined = install_res
            .tail_lines
            .iter()
            .chain(install_res.recent_error_lines.iter())
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
            .to_ascii_lowercase();
        let hint = if joined.contains("signature")
            || joined.contains("sign")
            || joined.contains("verify")
            || joined.contains("9568320")
        {
            Some(
                pick(
                    locale,
                    "安装失败可能与未签名调试包校验有关：请点击「在 DevEco Studio 打开」完成一次自动签名，或在主仓根目录创建 .env.signing。",
                    "HAP install may require signing: click Open in DevEco Studio once to configure automatic signing, or add .env.signing in the main repository.",
                )
                .to_string(),
            )
        } else {
            None
        };
        ctx.finish_error(
            pick(locale, "hdc 安装 HAP 失败", "hdc app install failed").to_string(),
            hint,
        );
        return;
    }

    let Some((bundle_name, ability)) = read_harmony_bundle_and_ability(wt) else {
        ctx.update_phase(RunPhase::Succeeded, None);
        return;
    };

    ctx.update_phase(RunPhase::Launching, None);
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        Command::new(&hdc)
            .args(["-t", &target_dev, "shell", "power-shell", "wakeup"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status(),
    )
    .await;

    let launch_res = match ctx
        .spawn_cancellable_command(SpawnCommandSpec {
            program: hdc_str,
            args: vec![
                "-t".to_string(),
                target_dev,
                "shell".to_string(),
                "aa".to_string(),
                "start".to_string(),
                "-a".to_string(),
                ability.clone(),
                "-b".to_string(),
                bundle_name.clone(),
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
        let combined: Vec<String> = launch_res
            .recent_error_lines
            .iter()
            .chain(launch_res.tail_lines.iter())
            .cloned()
            .collect();
        let hint = build_harmony_launch_error_hint(&combined, locale);
        ctx.finish_error(
            format!(
                "{} ({bundle_name}/{ability})",
                pick(locale, "拉起鸿蒙应用失败", "Failed to launch HarmonyOS app")
            ),
            hint,
        );
        return;
    }

    ctx.set_launched_app(bundle_name.clone(), None);
    ctx.append_system_log(
        "info",
        format!(
            "{} ({bundle_name}/{ability})",
            pick(locale, "已在鸿蒙设备上安装并启动", "Installed and launched on HarmonyOS device")
        ),
    );
    ctx.update_phase(RunPhase::Succeeded, None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_harmony_emulator_start_args_matching_ide_layout() {
        let full = build_harmony_emulator_start_args(
            "Demo Phone",
            Some("/Users/demo/.Huawei/Emulator/deployed/Demo Phone"),
            Some("/Users/demo/Library/Huawei/Sdk"),
        );
        assert_eq!(
            full,
            vec![
                "-start",
                "Demo Phone",
                "-path",
                "/Users/demo/.Huawei/Emulator/deployed",
                "-imageRoot",
                "/Users/demo/Library/Huawei/Sdk",
            ]
        );

        let minimal = build_harmony_emulator_start_args("Demo Phone", None, Some(" "));
        assert_eq!(minimal[0], "-start");
        assert_eq!(minimal[1], "Demo Phone");
        assert!(!minimal.contains(&"-imageRoot".to_string()));
    }

    #[test]
    fn filters_harmony_emulator_log_lines_cleanly() {
        let boot_line = "2026-12-24 16:43:42.551 486138 [Info] [QemuManager.cpp(EmitGuestOSBootComplete:137)]Guest OS Boot Completed!!";
        assert_eq!(
            filter_harmony_emulator_log_line(boot_line).as_deref(),
            Some("[Emulator] [Info] [QemuManager.cpp(EmitGuestOSBootComplete:137)]Guest OS Boot Completed!!")
        );

        let hdc_warn = "2026-12-24 16:44:42.713 617193 [Warning] [HdcClient.cpp(IsHdcConnected:111)]hdc is not connected, hdc not init";
        assert_eq!(
            filter_harmony_emulator_log_line(hdc_warn).as_deref(),
            Some("[Emulator] [Warning] [HdcClient.cpp(IsHdcConnected:111)]hdc is not connected, hdc not init")
        );

        let qt_noise = "2026-12-24 16:44:20.384 837865 [Warning] [(:0)]Cannot open file ':/light/charging-off.svg'";
        assert_eq!(filter_harmony_emulator_log_line(qt_noise), None);
    }

    #[test]
    fn detects_lock_screen_hint_for_harmony_launch_failures() {
        let lines = vec!["error: start ability failed due to screen locked".to_string()];
        let hint_zh = build_harmony_launch_error_hint(&lines, AppLocale::ZhCn).unwrap();
        assert!(hint_zh.contains("锁屏"));
        let hint_en = build_harmony_launch_error_hint(&lines, AppLocale::En).unwrap();
        assert!(hint_en.contains("locked"));
    }
}
