use std::net::TcpListener;
use std::path::Path;

use serde_json::Value;

use crate::i18n::{pick, AppLocale};
use crate::runner::bootstrap::sync_worktree_ignored_files;
use crate::runner::detect::{detect_package_manager, parse_port_from_url};
use crate::runner::{
    cache_key_for_path, find_program_in_path, resolve_toolchain_env, ProjectKind, RunContext,
    RunPhase, RunRequest, SpawnCommandSpec,
};

fn is_local_port_busy(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_err()
}

pub async fn run_script(ctx: &mut RunContext, req: &RunRequest) {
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
    let mut envs = vec![("PATH".to_string(), toolchain.path_var.clone())];

    if req.project_kind == ProjectKind::Custom {
        let Some(cmd_str) = req
            .custom_command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            ctx.finish_error(
                pick(
                    locale,
                    "请先在「运行与同步设置」中填写自定义命令",
                    "Configure a custom run command in Run & Sync Settings first",
                )
                .to_string(),
                None,
            );
            return;
        };

        ctx.update_phase(RunPhase::Running, Some(cmd_str.to_string()));
        let res = match ctx
            .spawn_cancellable_command(SpawnCommandSpec {
                program: "/bin/sh".to_string(),
                args: vec!["-c".to_string(), cmd_str.to_string()],
                cwd: wt.to_path_buf(),
                envs,
                env_removals: Vec::new(),
                detect_url: true,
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

        if res.cancelled {
            ctx.finish_stopped();
        } else if res.success {
            ctx.update_phase(RunPhase::Succeeded, None);
        } else {
            ctx.finish_error(
                pick(locale, "自定义命令执行失败", "Custom run command failed").to_string(),
                None,
            );
        }
        return;
    }

    let pkg_path = wt.join("package.json");
    let pkg_json = std::fs::read_to_string(&pkg_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let pm = detect_package_manager(wt, pkg_json.as_ref());

    let Some(pm_bin) = find_program_in_path(&toolchain.path_var, &pm) else {
        ctx.finish_error(
            match locale {
                AppLocale::ZhCn => format!("未在系统路径或 nvm 中检测到包管理器 {pm}"),
                AppLocale::En => format!("Package manager {pm} not found in PATH or nvm"),
            },
            None,
        );
        return;
    };
    let pm_str = pm_bin.to_string_lossy().into_owned();

    if req.auto_install_deps && pkg_path.is_file() && !wt.join("node_modules").exists() {
        let install_preview = format!("{pm} install");
        ctx.update_phase(RunPhase::InstallingDeps, Some(install_preview));
        let dep_res = match ctx
            .spawn_cancellable_command(SpawnCommandSpec {
                program: pm_str.clone(),
                args: vec!["install".to_string()],
                cwd: wt.to_path_buf(),
                envs: envs.clone(),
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
                format!("{pm} install {}", pick(locale, "执行失败", "failed")),
                None,
            );
            return;
        }
    }

    if req.project_kind == ProjectKind::Tauri {
        let tauri_conf = wt.join("src-tauri/tauri.conf.json");
        if let Some(port) = std::fs::read_to_string(&tauri_conf)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| {
                v.get("build")?
                    .get("devUrl")?
                    .as_str()
                    .and_then(parse_port_from_url)
            })
        {
            if is_local_port_busy(port) {
                ctx.finish_error(
                    match locale {
                        AppLocale::ZhCn => {
                            format!("本地开发端口 {port} 已被占用，无法启动 Tauri 开发服务")
                        }
                        AppLocale::En => format!("Local dev port {port} is already in use"),
                    },
                    Some(
                        pick(
                            locale,
                            "请先停止主工作树或终端中正在占用的 Vite 开发服务器后重试。",
                            "Stop the existing dev server in main repo or terminal and retry.",
                        )
                        .to_string(),
                    ),
                );
                return;
            }
        }

        if req.use_shared_cache {
            let cargo_dir = ctx
                .cache_root
                .join("cargo")
                .join(cache_key_for_path(main_repo));
            let _ = std::fs::create_dir_all(&cargo_dir);
            envs.push((
                "CARGO_TARGET_DIR".to_string(),
                cargo_dir.to_string_lossy().into_owned(),
            ));
        }
    }

    let script_name = req
        .target_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(if req.project_kind == ProjectKind::Tauri {
            "tauri:dev"
        } else {
            "dev"
        })
        .to_string();

    let preview = format!("{pm} run {script_name}");
    ctx.update_phase(RunPhase::Running, Some(preview));

    let run_res = match ctx
        .spawn_cancellable_command(SpawnCommandSpec {
            program: pm_str,
            args: vec!["run".to_string(), script_name.clone()],
            cwd: wt.to_path_buf(),
            envs,
            env_removals: Vec::new(),
            detect_url: true,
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

    if run_res.cancelled {
        ctx.finish_stopped();
    } else if run_res.success {
        ctx.update_phase(RunPhase::Succeeded, None);
    } else {
        ctx.finish_error(
            format!("{pm} run {script_name} {}", pick(locale, "异常退出", "exited with failure")),
            None,
        );
    }
}
