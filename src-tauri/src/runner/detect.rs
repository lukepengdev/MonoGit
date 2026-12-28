use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::external_tools::detect_native_ide_for_dir;
use crate::runner::{ProjectKind, RepoRunInspection, RunProfile, RunTargetOption};

/// 清洗 JSON5 注释（`//`、`/* */`）与尾逗号，确保可由 `serde_json` 安全解析。
pub fn strip_json5_comments_and_trailing_commas(input: &str) -> String {
    let chars: Vec<char> = input.chars().collect();
    let len = chars.len();
    let mut no_comments = String::with_capacity(input.len());
    let mut i = 0;
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;

    while i < len {
        let ch = chars[i];
        if in_double {
            no_comments.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            i += 1;
            continue;
        }
        if in_single {
            no_comments.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '\'' {
                in_single = false;
            }
            i += 1;
            continue;
        }

        if ch == '"' {
            in_double = true;
            no_comments.push(ch);
            i += 1;
            continue;
        }
        if ch == '\'' {
            in_single = true;
            no_comments.push(ch);
            i += 1;
            continue;
        }
        if ch == '/' && i + 1 < len && chars[i + 1] == '/' {
            i += 2;
            while i < len && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if ch == '/' && i + 1 < len && chars[i + 1] == '*' {
            i += 2;
            while i + 1 < len && !(chars[i] == '*' && chars[i + 1] == '/') {
                if chars[i] == '\n' {
                    no_comments.push('\n');
                }
                i += 1;
            }
            if i + 1 < len {
                i += 2;
            } else {
                i = len;
            }
            continue;
        }

        no_comments.push(ch);
        i += 1;
    }

    // 去除对象或数组末尾的多余逗号
    let nc: Vec<char> = no_comments.chars().collect();
    let nlen = nc.len();
    let mut out = String::with_capacity(no_comments.len());
    let mut j = 0;
    in_double = false;
    in_single = false;
    escaped = false;

    while j < nlen {
        let ch = nc[j];
        if in_double {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            j += 1;
            continue;
        }
        if in_single {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '\'' {
                in_single = false;
            }
            j += 1;
            continue;
        }

        if ch == '"' {
            in_double = true;
            out.push(ch);
            j += 1;
            continue;
        }
        if ch == '\'' {
            in_single = true;
            out.push(ch);
            j += 1;
            continue;
        }
        if ch == ',' {
            let mut k = j + 1;
            while k < nlen && nc[k].is_whitespace() {
                k += 1;
            }
            if k < nlen && matches!(nc[k], '}' | ']') {
                j += 1;
                continue;
            }
        }
        out.push(ch);
        j += 1;
    }

    out
}

pub fn parse_json5_value(input: &str) -> Option<Value> {
    let cleaned = strip_json5_comments_and_trailing_commas(input);
    serde_json::from_str::<Value>(&cleaned).ok()
}

fn collect_existing_sync_files(main_repo: &Path, candidates: &[&str]) -> Vec<String> {
    candidates
        .iter()
        .filter(|rel| main_repo.join(rel).is_file())
        .map(|rel| (*rel).to_string())
        .collect()
}

fn extract_xml_attr(fragment: &str, attr: &str) -> Option<String> {
    let mut pos = 0;
    while let Some(found) = fragment[pos..].find(attr) {
        let idx = pos + found + attr.len();
        let rest = fragment[idx..].trim_start();
        if let Some(after_eq) = rest.strip_prefix('=') {
            let after_eq = after_eq.trim_start();
            if let Some(quoted) = after_eq.strip_prefix('"') {
                if let Some(end) = quoted.find('"') {
                    return Some(quoted[..end].to_string());
                }
            }
        }
        pos = idx;
    }
    None
}

#[derive(Debug, Clone)]
pub(crate) struct ParsedScheme {
    name: String,
    buildable_name: Option<String>,
    is_app: bool,
    is_test: bool,
}

pub(crate) fn parse_xcscheme_xml(scheme_name: &str, xml: &str) -> ParsedScheme {
    let search_scope = xml
        .find("<LaunchAction")
        .map(|idx| &xml[idx..])
        .unwrap_or(xml);
    let buildable_name = extract_xml_attr(search_scope, "BuildableName")
        .or_else(|| extract_xml_attr(xml, "BuildableName"));

    let lower_name = scheme_name.to_ascii_lowercase();
    let is_test = buildable_name
        .as_deref()
        .is_some_and(|b| b.ends_with(".xctest"))
        || lower_name.ends_with("tests")
        || lower_name.ends_with("uitests");
    let is_app = buildable_name
        .as_deref()
        .is_some_and(|b| b.ends_with(".app"))
        && !is_test;

    ParsedScheme {
        name: scheme_name.to_string(),
        buildable_name,
        is_app,
        is_test,
    }
}

fn collect_schemes_under_container(container: &Path, seen: &mut HashSet<String>, out: &mut Vec<ParsedScheme>) {
    let shared_dir = container.join("xcshareddata/xcschemes");
    let mut dirs = vec![shared_dir];

    let userdata_dir = container.join("xcuserdata");
    if let Ok(entries) = std::fs::read_dir(&userdata_dir) {
        for entry in entries.flatten() {
            let path = entry.path().join("xcschemes");
            if path.is_dir() {
                dirs.push(path);
            }
        }
    }

    for dir in dirs {
        let Ok(files) = std::fs::read_dir(dir) else {
            continue;
        };
        let mut scheme_paths: Vec<PathBuf> = files
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("xcscheme"))
            .collect();
        scheme_paths.sort();

        for path in scheme_paths {
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if !seen.insert(stem.to_string()) {
                continue;
            }
            if let Ok(xml) = std::fs::read_to_string(&path) {
                out.push(parse_xcscheme_xml(stem, &xml));
            }
        }
    }
}

pub fn classify_xcode_platform_from_pbxproj(pbxproj: &str) -> ProjectKind {
    let mut has_macosx = false;
    let mut has_ios = false;

    for line in pbxproj.lines() {
        let trimmed = line.trim();
        if trimmed.contains("SDKROOT = macosx") || trimmed.contains("SDKROOT = \"macosx\"") {
            has_macosx = true;
        }
        if trimmed.contains("SDKROOT = iphoneos")
            || trimmed.contains("SDKROOT = \"iphoneos\"")
            || trimmed.contains("IPHONEOS_DEPLOYMENT_TARGET")
            || (trimmed.contains("SUPPORTED_PLATFORMS") && trimmed.contains("iphone"))
        {
            has_ios = true;
        }
    }

    if has_macosx && !has_ios {
        ProjectKind::XcodeMacos
    } else {
        ProjectKind::XcodeIos
    }
}

fn detect_xcode_profile(main_repo: &Path, worktree: &Path) -> Option<RunProfile> {
    let entries = std::fs::read_dir(worktree).ok()?;
    let mut workspaces: Vec<PathBuf> = Vec::new();
    let mut projects: Vec<PathBuf> = Vec::new();

    for entry in entries.flatten() {
        let p = entry.path();
        let Some(name) = p.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        if name.ends_with(".xcworkspace") && p.is_dir() {
            workspaces.push(p);
        } else if name.ends_with(".xcodeproj") && p.is_dir() {
            projects.push(p);
        }
    }
    workspaces.sort();
    projects.sort();

    let primary_workspace = workspaces.into_iter().next();
    let primary_project = projects.into_iter().next();
    if primary_workspace.is_none() && primary_project.is_none() {
        return None;
    }

    let mut schemes = Vec::new();
    let mut seen = HashSet::new();
    if let Some(ref ws) = primary_workspace {
        collect_schemes_under_container(ws, &mut seen, &mut schemes);
    }
    if let Some(ref proj) = primary_project {
        collect_schemes_under_container(proj, &mut seen, &mut schemes);
    }

    let pbx_content = primary_project
        .as_ref()
        .and_then(|proj| std::fs::read_to_string(proj.join("project.pbxproj")).ok())
        .unwrap_or_default();
    let kind = classify_xcode_platform_from_pbxproj(&pbx_content);

    let container_stem = primary_workspace
        .as_ref()
        .or(primary_project.as_ref())
        .and_then(|p| p.file_stem())
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();

    schemes.sort_by(|a, b| {
        let a_exact = a.name == container_stem;
        let b_exact = b.name == container_stem;
        b_exact
            .cmp(&a_exact)
            .then_with(|| b.is_app.cmp(&a.is_app))
            .then_with(|| a.is_test.cmp(&b.is_test))
            .then_with(|| a.name.cmp(&b.name))
    });

    let mut targets: Vec<RunTargetOption> = schemes
        .into_iter()
        .filter(|s| !s.is_test)
        .map(|s| RunTargetOption {
            id: s.name.clone(),
            label: s.name,
            description: s.buildable_name,
            is_default: false,
        })
        .collect();

    if targets.is_empty() && !container_stem.is_empty() {
        targets.push(RunTargetOption {
            id: container_stem.clone(),
            label: container_stem,
            description: None,
            is_default: true,
        });
    } else if let Some(first) = targets.first_mut() {
        first.is_default = true;
    }

    let default_target = targets.first().map(|t| t.id.clone());
    let entry_path = primary_workspace
        .as_ref()
        .or(primary_project.as_ref())
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let suggested_sync_files = collect_existing_sync_files(
        main_repo,
        &[
            "LocalSecrets.xcconfig",
            ".env",
            "fastlane/.env",
            "GoogleService-Info.plist",
        ],
    );

    let label = match kind {
        ProjectKind::XcodeMacos => "macOS · Xcode".to_string(),
        _ => "iOS · Xcode".to_string(),
    };

    Some(RunProfile {
        kind,
        label,
        entry_path,
        targets,
        default_target,
        package_manager: None,
        dev_port: None,
        suggested_sync_files,
        missing_deps_hint: None,
        signing_ready: None,
    })
}

fn find_android_app_module(worktree: &Path) -> String {
    if worktree.join("app/build.gradle.kts").is_file() || worktree.join("app/build.gradle").is_file() {
        return "app".to_string();
    }
    for settings_name in ["settings.gradle.kts", "settings.gradle"] {
        if let Ok(content) = std::fs::read_to_string(worktree.join(settings_name)) {
            for line in content.lines() {
                if let Some(start) = line.find("\":") {
                    if let Some(end) = line[start + 2..].find('"') {
                        let module = line[start + 2..start + 2 + end].trim();
                        if !module.is_empty()
                            && (worktree.join(module).join("build.gradle.kts").is_file()
                                || worktree.join(module).join("build.gradle").is_file())
                        {
                            return module.to_string();
                        }
                    }
                }
            }
        }
    }
    "app".to_string()
}

fn capitalize_first(raw: &str) -> String {
    let mut chars = raw.chars();
    match chars.next() {
        Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
        None => String::new(),
    }
}

fn detect_android_profile(main_repo: &Path, worktree: &Path) -> Option<RunProfile> {
    let has_gradle = worktree.join("gradlew").is_file()
        || worktree.join("settings.gradle.kts").is_file()
        || worktree.join("settings.gradle").is_file();
    if !has_gradle {
        return None;
    }

    let module = find_android_app_module(worktree);
    let mut build_types = vec!["Debug".to_string(), "Release".to_string()];
    let gradle_file = [
        worktree.join(&module).join("build.gradle.kts"),
        worktree.join(&module).join("build.gradle"),
    ]
    .into_iter()
    .find(|p| p.is_file());

    if let Some(ref gf) = gradle_file {
        if let Ok(text) = std::fs::read_to_string(gf) {
            if text.contains("staging") && !build_types.iter().any(|t| t == "Staging") {
                build_types.push(capitalize_first("staging"));
            }
        }
    }

    let targets: Vec<RunTargetOption> = build_types
        .into_iter()
        .enumerate()
        .map(|(idx, variant)| {
            let task = format!(":{module}:install{variant}");
            RunTargetOption {
                id: task.clone(),
                label: format!("{module} · {variant}"),
                description: Some(task),
                is_default: idx == 0,
            }
        })
        .collect();

    let default_target = targets.first().map(|t| t.id.clone());
    let entry_path = worktree.join("gradlew").to_string_lossy().into_owned();
    let suggested_sync_files = collect_existing_sync_files(
        main_repo,
        &["local.properties", "keystore.properties", ".env", ".env.local"],
    );

    Some(RunProfile {
        kind: ProjectKind::Android,
        label: "Android · Gradle".to_string(),
        entry_path,
        targets,
        default_target,
        package_manager: Some("gradle".to_string()),
        dev_port: None,
        suggested_sync_files,
        missing_deps_hint: None,
        signing_ready: None,
    })
}

pub(crate) fn has_signing_env_vars_in_process() -> bool {
    let mut has_store = false;
    let mut has_profile = false;
    for (k, v) in std::env::vars() {
        if v.trim().is_empty() {
            continue;
        }
        if k == "SIGN_STORE_FILE" || k.ends_with("_SIGN_STORE_FILE") {
            has_store = true;
        }
        if k == "SIGN_PROFILE_PATH" || k.ends_with("_SIGN_PROFILE_PATH") {
            has_profile = true;
        }
    }
    has_store && has_profile
}

pub(crate) fn profile_has_signing_configs(profile: &Value) -> bool {
    profile
        .get("app")
        .and_then(|app| app.get("signingConfigs"))
        .and_then(|sc| sc.as_array())
        .is_some_and(|arr| !arr.is_empty())
}

pub(crate) fn has_harmony_profile_signing(worktree: &Path) -> bool {
    std::fs::read_to_string(worktree.join("build-profile.json5"))
        .ok()
        .and_then(|s| parse_json5_value(&s))
        .as_ref()
        .is_some_and(profile_has_signing_configs)
}

fn detect_harmony_profile(main_repo: &Path, worktree: &Path) -> Option<RunProfile> {
    let app_json5 = worktree.join("AppScope/app.json5");
    if !app_json5.is_file()
        && !worktree.join("hvigorfile.ts").is_file()
        && !worktree.join("build-profile.json5").is_file()
    {
        return None;
    }

    let build_profile_path = if worktree.join("build-profile.json5").is_file() {
        Some(worktree.join("build-profile.json5"))
    } else if main_repo.join("build-profile.json5").is_file() {
        Some(main_repo.join("build-profile.json5"))
    } else {
        None
    };

    let parsed_profile = build_profile_path
        .as_ref()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| parse_json5_value(&s));

    let products: Vec<String> = parsed_profile
        .as_ref()
        .and_then(|v| v.get("app")?.get("products")?.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("name")?.as_str().map(str::to_string))
                .collect()
        })
        .filter(|v: &Vec<String>| !v.is_empty())
        .unwrap_or_else(|| vec!["default".to_string()]);

    let build_modes: Vec<String> = parsed_profile
        .as_ref()
        .and_then(|v| v.get("app")?.get("buildModeSet")?.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.get("name")?.as_str().map(str::to_string))
                .collect()
        })
        .filter(|v: &Vec<String>| !v.is_empty())
        .unwrap_or_else(|| vec!["debug".to_string(), "release".to_string()]);

    let has_profile_signing = parsed_profile
        .as_ref()
        .is_some_and(profile_has_signing_configs);
    let has_env_signing_file =
        worktree.join(".env.signing").is_file() || main_repo.join(".env.signing").is_file();
    let has_env_signing_vars = has_signing_env_vars_in_process();

    let mut targets = Vec::new();
    for product in &products {
        for mode in &build_modes {
            let id = format!("{product}:{mode}");
            let is_default = targets.is_empty();
            targets.push(RunTargetOption {
                id,
                label: format!("{product} ({mode})"),
                description: None,
                is_default,
            });
        }
    }

    let missing_deps_hint = if worktree.join("oh-package.json5").is_file()
        && !worktree.join("oh_modules").exists()
    {
        Some("oh_modules 缺失，首次运行将自动执行 ohpm install".to_string())
    } else {
        None
    };

    let suggested_sync_files = collect_existing_sync_files(
        main_repo,
        &["build-profile.json5", "local.properties", ".env.signing", ".env"],
    );

    Some(RunProfile {
        kind: ProjectKind::Harmony,
        label: "HarmonyOS · DevEco".to_string(),
        entry_path: worktree.join("hvigorfile.ts").to_string_lossy().into_owned(),
        default_target: targets.first().map(|t| t.id.clone()),
        targets,
        package_manager: Some("ohpm".to_string()),
        dev_port: None,
        suggested_sync_files,
        missing_deps_hint,
        signing_ready: Some(has_profile_signing || has_env_signing_file || has_env_signing_vars),
    })
}

pub fn detect_package_manager(worktree: &Path, pkg_json: Option<&Value>) -> String {
    if let Some(pm) = pkg_json
        .and_then(|v| v.get("packageManager"))
        .and_then(|v| v.as_str())
    {
        let lower = pm.to_ascii_lowercase();
        if lower.starts_with("pnpm@") {
            return "pnpm".to_string();
        }
        if lower.starts_with("yarn@") {
            return "yarn".to_string();
        }
        if lower.starts_with("bun@") {
            return "bun".to_string();
        }
        if lower.starts_with("npm@") {
            return "npm".to_string();
        }
    }
    if worktree.join("pnpm-lock.yaml").is_file() {
        return "pnpm".to_string();
    }
    if worktree.join("yarn.lock").is_file() {
        return "yarn".to_string();
    }
    if worktree.join("bun.lock").is_file() || worktree.join("bun.lockb").is_file() {
        return "bun".to_string();
    }
    "npm".to_string()
}

pub fn parse_port_from_url(url: &str) -> Option<u16> {
    let after_scheme = url
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(url);
    let authority = after_scheme.split('/').next()?;
    let port_str = authority.rsplit_once(':')?.1;
    port_str.parse::<u16>().ok()
}

pub(crate) fn parse_tauri_dev_port(worktree: &Path) -> Option<u16> {
    let tauri_conf_path = worktree.join("src-tauri/tauri.conf.json");
    std::fs::read_to_string(tauri_conf_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| {
            v.get("build")?
                .get("devUrl")?
                .as_str()
                .and_then(parse_port_from_url)
        })
}

fn detect_js_profiles(main_repo: &Path, worktree: &Path) -> Option<RunProfile> {
    let pkg_path = worktree.join("package.json");
    if !pkg_path.is_file() {
        return None;
    }
    let pkg_text = std::fs::read_to_string(&pkg_path).ok()?;
    let pkg_json = serde_json::from_str::<Value>(&pkg_text).ok()?;
    let pm = detect_package_manager(worktree, Some(&pkg_json));
    let scripts_obj = pkg_json.get("scripts").and_then(|v| v.as_object());

    let tauri_conf_path = worktree.join("src-tauri/tauri.conf.json");
    let is_tauri = tauri_conf_path.is_file();
    let dev_port = if is_tauri {
        parse_tauri_dev_port(worktree)
    } else {
        None
    };

    let preferred_order: &[&str] = if is_tauri {
        &["tauri:dev", "dev", "preview", "start"]
    } else {
        &["dev", "start", "preview", "serve"]
    };

    let mut targets: Vec<RunTargetOption> = Vec::new();
    if let Some(scripts) = scripts_obj {
        for key in preferred_order {
            if let Some(cmd) = scripts.get(*key).and_then(|v| v.as_str()) {
                targets.push(RunTargetOption {
                    id: (*key).to_string(),
                    label: (*key).to_string(),
                    description: Some(cmd.to_string()),
                    is_default: targets.is_empty(),
                });
            }
        }
        if targets.is_empty() {
            let mut keys: Vec<&String> = scripts.keys().collect();
            keys.sort();
            for key in keys.into_iter().take(6) {
                let cmd = scripts.get(key).and_then(|v| v.as_str()).unwrap_or("");
                targets.push(RunTargetOption {
                    id: key.clone(),
                    label: key.clone(),
                    description: Some(cmd.to_string()),
                    is_default: targets.is_empty(),
                });
            }
        }
    }

    let suggested_sync_files =
        collect_existing_sync_files(main_repo, &[".env", ".env.local", ".env.development.local"]);
    let missing_deps_hint = if !worktree.join("node_modules").exists() {
        Some(format!("node_modules 缺失，首次运行将自动执行 {pm} install"))
    } else {
        None
    };

    let kind = if is_tauri {
        ProjectKind::Tauri
    } else {
        ProjectKind::Web
    };
    let label = if is_tauri {
        format!("Tauri · {pm}")
    } else {
        format!("Web · {pm}")
    };

    Some(RunProfile {
        kind,
        label,
        entry_path: if is_tauri {
            tauri_conf_path.to_string_lossy().into_owned()
        } else {
            pkg_path.to_string_lossy().into_owned()
        },
        default_target: targets.first().map(|t| t.id.clone()),
        targets,
        package_manager: Some(pm),
        dev_port,
        suggested_sync_files,
        missing_deps_hint,
        signing_ready: None,
    })
}

/// 离线快速探测仓库或 Worktree 的可运行工程类型、Targets 与建议同步的忽略文件（耗时 < 20ms，零网络调用）。
pub fn inspect_repo_run_profiles(main_repo: &Path, worktree: &Path) -> RepoRunInspection {
    let canon_main = std::fs::canonicalize(main_repo).unwrap_or_else(|_| main_repo.to_path_buf());
    let canon_wt = std::fs::canonicalize(worktree).unwrap_or_else(|_| worktree.to_path_buf());

    let mut profiles = Vec::new();
    if let Some(p) = detect_xcode_profile(&canon_main, &canon_wt) {
        profiles.push(p);
    }
    if let Some(p) = detect_harmony_profile(&canon_main, &canon_wt) {
        profiles.push(p);
    }
    if let Some(p) = detect_android_profile(&canon_main, &canon_wt) {
        profiles.push(p);
    }
    if let Some(p) = detect_js_profiles(&canon_main, &canon_wt) {
        profiles.push(p);
    }

    let primary_kind = profiles.first().map(|p| p.kind);

    let mut seen_sync = HashSet::new();
    let mut suggested_sync_files = Vec::new();
    for profile in &profiles {
        for file in &profile.suggested_sync_files {
            if seen_sync.insert(file.clone()) {
                suggested_sync_files.push(file.clone());
            }
        }
    }

    let native_ide = detect_native_ide_for_dir(&canon_wt);

    RepoRunInspection {
        main_repo_path: canon_main.to_string_lossy().into_owned(),
        worktree_path: canon_wt.to_string_lossy().into_owned(),
        profiles,
        primary_kind,
        native_ide,
        suggested_sync_files,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_json5_comments_and_trailing_commas_while_keeping_urls() {
        let raw = r#"
        {
          // line comment
          "app": {
            "url": "https://example.com/a//b", /* block comment */
            "products": [
              { "name": "default", },
            ],
          },
        }
        "#;
        let val = parse_json5_value(raw).expect("valid json5");
        assert_eq!(val["app"]["url"], "https://example.com/a//b");
        assert_eq!(val["app"]["products"][0]["name"], "default");
    }

    #[test]
    fn parses_xcscheme_and_pbxproj_for_ios_vs_macos() {
        let ios_xml = r#"
        <Scheme LastUpgradeVersion="1600" version="1.7">
          <LaunchAction selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB">
            <BuildableProductRunnable>
              <BuildableReference BuildableName="DemoApp.app" BlueprintName="DemoApp"/>
            </BuildableProductRunnable>
          </LaunchAction>
        </Scheme>"#;
        let parsed = parse_xcscheme_xml("DemoApp", ios_xml);
        assert!(parsed.is_app);
        assert!(!parsed.is_test);

        let test_xml = r#"<Scheme><LaunchAction><BuildableReference BuildableName="DemoAppTests.xctest"/></LaunchAction></Scheme>"#;
        let parsed_test = parse_xcscheme_xml("DemoAppTests", test_xml);
        assert!(parsed_test.is_test);

        assert_eq!(
            classify_xcode_platform_from_pbxproj("SDKROOT = macosx;\n"),
            ProjectKind::XcodeMacos
        );
        assert_eq!(
            classify_xcode_platform_from_pbxproj("SDKROOT = iphoneos;\n"),
            ProjectKind::XcodeIos
        );
    }

    #[test]
    fn inspects_android_harmony_and_tauri_profiles_offline() {
        let android_dir = tempfile::tempdir().unwrap();
        std::fs::write(android_dir.path().join("gradlew"), "#!/bin/sh\n").unwrap();
        std::fs::write(android_dir.path().join("settings.gradle.kts"), "include(\":app\")").unwrap();
        std::fs::write(android_dir.path().join("local.properties"), "sdk.dir=/tmp/sdk").unwrap();
        let a_res = inspect_repo_run_profiles(android_dir.path(), android_dir.path());
        assert_eq!(a_res.primary_kind, Some(ProjectKind::Android));
        assert_eq!(a_res.suggested_sync_files, vec!["local.properties"]);
        assert_eq!(
            a_res.profiles[0].default_target.as_deref(),
            Some(":app:installDebug")
        );

        let harmony_main = tempfile::tempdir().unwrap();
        let harmony_wt = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(harmony_main.path().join("AppScope")).unwrap();
        std::fs::write(harmony_main.path().join("AppScope/app.json5"), "{}").unwrap();
        std::fs::write(
            harmony_main.path().join("build-profile.json5"),
            r#"{ "app": { "products": [{ "name": "default" }], "buildModeSet": [{ "name": "debug" }] } }"#,
        )
        .unwrap();
        std::fs::write(harmony_main.path().join(".env.signing"), "APP_SIGN_KEY_ALIAS=k\n").unwrap();
        std::fs::create_dir_all(harmony_wt.path().join("AppScope")).unwrap();
        std::fs::write(harmony_wt.path().join("AppScope/app.json5"), "{}").unwrap();
        std::fs::write(harmony_wt.path().join("hvigorfile.ts"), "export default {}").unwrap();

        let h_res = inspect_repo_run_profiles(harmony_main.path(), harmony_wt.path());
        assert_eq!(h_res.primary_kind, Some(ProjectKind::Harmony));
        assert_eq!(h_res.profiles[0].signing_ready, Some(true));
        assert_eq!(
            h_res.profiles[0].default_target.as_deref(),
            Some("default:debug")
        );
        assert!(h_res.suggested_sync_files.contains(&"build-profile.json5".to_string()));
        assert!(h_res.suggested_sync_files.contains(&".env.signing".to_string()));

        let tauri_dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tauri_dir.path().join("src-tauri")).unwrap();
        std::fs::write(
            tauri_dir.path().join("src-tauri/tauri.conf.json"),
            r#"{ "build": { "devUrl": "http://localhost:1420" } }"#,
        )
        .unwrap();
        std::fs::write(
            tauri_dir.path().join("package.json"),
            r#"{ "scripts": { "dev": "vite", "tauri:dev": "tauri dev" } }"#,
        )
        .unwrap();
        let t_res = inspect_repo_run_profiles(tauri_dir.path(), tauri_dir.path());
        assert_eq!(t_res.primary_kind, Some(ProjectKind::Tauri));
        assert_eq!(t_res.profiles[0].dev_port, Some(1420));
        assert_eq!(t_res.profiles[0].default_target.as_deref(), Some("tauri:dev"));
    }
}
