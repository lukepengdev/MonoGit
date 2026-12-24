use std::path::{Path, PathBuf};
use std::time::SystemTime;

use crate::i18n::pick;
use crate::runner::bootstrap::{parse_dotenv_file_for_child_env, sync_worktree_ignored_files};
use crate::runner::detect::parse_json5_value;
use crate::runner::devices::list_devices;
use crate::runner::{
    resolve_toolchain_env, ProjectKind, RunContext, RunPhase, RunRequest, SpawnCommandSpec,
};

fn parse_harmony_target(raw: Option<&str>) -> (String, String) {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty());
    match trimmed.and_then(|s| s.split_once(':')) {
        Some((p, m)) if !p.is_empty() && !m.is_empty() => (p.to_string(), m.to_string()),
        _ => ("default".to_string(), "debug".to_string()),
    }
}

fn find_signed_hap(outputs_dir: &Path) -> Option<PathBuf> {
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
    let Some(target_dev) = device_id else {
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

    let path_with_deveco = match deveco.node_bin_dir {
        Some(ref node_dir) => format!("{}:{}", node_dir.display(), toolchain.path_var),
        None => toolchain.path_var.clone(),
    };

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
    let Some(hap_path) = find_signed_hap(&outputs_dir) else {
        ctx.finish_error(
            format!(
                "{}: {}",
                pick(locale, "未在输出目录找到签名后的 .hap 包", "Signed .hap artifact not found in"),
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
        ctx.finish_error(
            pick(locale, "hdc 安装 HAP 失败", "hdc app install failed").to_string(),
            None,
        );
        return;
    }

    let Some((bundle_name, ability)) = read_harmony_bundle_and_ability(wt) else {
        ctx.update_phase(RunPhase::Succeeded, None);
        return;
    };

    ctx.update_phase(RunPhase::Launching, None);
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
        ctx.finish_error(
            format!(
                "{} ({bundle_name}/{ability})",
                pick(locale, "拉起鸿蒙应用失败", "Failed to launch HarmonyOS app")
            ),
            None,
        );
        return;
    }

    ctx.append_system_log(
        "info",
        format!(
            "{} ({bundle_name}/{ability})",
            pick(locale, "已在鸿蒙设备上安装并启动", "Installed and launched on HarmonyOS device")
        ),
    );
    ctx.update_phase(RunPhase::Succeeded, None);
}
