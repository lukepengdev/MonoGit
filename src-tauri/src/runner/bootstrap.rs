use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

use crate::runner::BootstrapSyncReport;

/// 校验 Worktree 相对同步路径：只允许干净的相对常规路径，拒绝越界遍历与绝对路径。
pub fn validate_rel_sync_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("同步文件路径不能为空或包含非法字符".to_string());
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') || trimmed.starts_with('~') {
        return Err(format!("不允许使用绝对或主目录路径: {trimmed}"));
    }

    let path = Path::new(trimmed);
    let mut normalized = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(part) => normalized.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("同步路径不能跳出仓库根目录: {trimmed}"));
            }
        }
    }
    if normalized.as_os_str().is_empty() {
        return Err(format!("同步路径无效: {trimmed}"));
    }
    Ok(normalized)
}

/// 将主工作树中被忽略的本地运行配置文件同步到目标 Linked Worktree。
pub fn sync_worktree_ignored_files(
    main_repo: &Path,
    worktree: &Path,
    rel_paths: &[String],
    overwrite: bool,
) -> Result<BootstrapSyncReport, String> {
    let canon_main = std::fs::canonicalize(main_repo).unwrap_or_else(|_| main_repo.to_path_buf());
    let canon_wt = std::fs::canonicalize(worktree).unwrap_or_else(|_| worktree.to_path_buf());

    if canon_main == canon_wt {
        return Ok(BootstrapSyncReport::default());
    }

    let mut report = BootstrapSyncReport::default();
    let mut seen = HashSet::new();

    for raw in rel_paths {
        let rel = validate_rel_sync_path(raw)?;
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if !seen.insert(rel_str.clone()) {
            continue;
        }

        let src = canon_main.join(&rel);
        let dst = canon_wt.join(&rel);

        if !src.is_file() {
            report.missing_in_main.push(rel_str);
            continue;
        }

        if dst.exists() && !overwrite {
            report.skipped_existing.push(rel_str);
            continue;
        }

        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建目标目录失败 ({}): {e}", parent.display()))?;
        }
        std::fs::copy(&src, &dst)
            .map_err(|e| format!("同步本地配置文件失败 ({rel_str}): {e}"))?;
        report.copied.push(rel_str);
    }

    Ok(report)
}

/// 解析 `.env` / `.env.signing` 为子进程环境变量键值对（仅内存传递，绝不写入日志）。
pub fn parse_dotenv_file_for_child_env(path: &Path) -> Result<Vec<(String, String)>, String> {
    let content = std::fs::read_to_string(path)
        .map_err(|e| format!("读取环境文件失败 ({}): {e}", path.display()))?;

    let mut pairs = Vec::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let body = line.strip_prefix("export ").map(str::trim_start).unwrap_or(line);
        let Some((raw_key, raw_val)) = body.split_once('=') else {
            continue;
        };
        let key = raw_key.trim();
        if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            continue;
        }

        let val_trimmed = raw_val.trim();
        let value = if val_trimmed.starts_with('"') && val_trimmed.len() >= 2 {
            if let Some(end_idx) = val_trimmed[1..].find('"') {
                val_trimmed[1..=end_idx].to_string()
            } else {
                val_trimmed.trim_matches('"').to_string()
            }
        } else if val_trimmed.starts_with('\'') && val_trimmed.len() >= 2 {
            if let Some(end_idx) = val_trimmed[1..].find('\'') {
                val_trimmed[1..=end_idx].to_string()
            } else {
                val_trimmed.trim_matches('\'').to_string()
            }
        } else {
            // 未加引号时裁剪尾部 ` # comment`
            match val_trimmed.find(" #") {
                Some(idx) => val_trimmed[..idx].trim_end().to_string(),
                None => val_trimmed.to_string(),
            }
        };

        if !value.is_empty() {
            pairs.push((key.to_string(), value));
        }
    }

    Ok(pairs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_path_traversal_and_absolute_paths() {
        assert!(validate_rel_sync_path("").is_err());
        assert!(validate_rel_sync_path("/etc/passwd").is_err());
        assert!(validate_rel_sync_path("~/secret.env").is_err());
        assert!(validate_rel_sync_path("../outside.properties").is_err());
        assert!(validate_rel_sync_path("app/../../escape").is_err());

        let ok = validate_rel_sync_path("./fastlane/.env").expect("valid rel path");
        assert_eq!(ok, PathBuf::from("fastlane/.env"));
    }

    #[test]
    fn syncs_missing_files_and_respects_overwrite_flag() {
        let main_dir = tempfile::tempdir().expect("main dir");
        let wt_dir = tempfile::tempdir().expect("wt dir");

        std::fs::write(main_dir.path().join("local.properties"), "sdk.dir=/sdk\n").unwrap();
        std::fs::create_dir_all(main_dir.path().join("fastlane")).unwrap();
        std::fs::write(main_dir.path().join("fastlane/.env"), "KEY=from_main\n").unwrap();

        std::fs::write(wt_dir.path().join("local.properties"), "sdk.dir=/custom\n").unwrap();

        let paths = vec![
            "local.properties".to_string(),
            "fastlane/.env".to_string(),
            "missing.xcconfig".to_string(),
            "local.properties".to_string(),
        ];

        let report = sync_worktree_ignored_files(main_dir.path(), wt_dir.path(), &paths, false)
            .expect("sync should succeed");
        assert_eq!(report.copied, vec!["fastlane/.env"]);
        assert_eq!(report.skipped_existing, vec!["local.properties"]);
        assert_eq!(report.missing_in_main, vec!["missing.xcconfig"]);
        assert_eq!(
            std::fs::read_to_string(wt_dir.path().join("local.properties")).unwrap(),
            "sdk.dir=/custom\n"
        );
        assert_eq!(
            std::fs::read_to_string(wt_dir.path().join("fastlane/.env")).unwrap(),
            "KEY=from_main\n"
        );

        let overwrite_report =
            sync_worktree_ignored_files(main_dir.path(), wt_dir.path(), &paths, true)
                .expect("overwrite sync should succeed");
        assert_eq!(
            overwrite_report.copied,
            vec!["local.properties", "fastlane/.env"]
        );
        assert_eq!(
            std::fs::read_to_string(wt_dir.path().join("local.properties")).unwrap(),
            "sdk.dir=/sdk\n"
        );
    }

    #[test]
    fn parses_dotenv_signing_file_cleanly() {
        let dir = tempfile::tempdir().expect("temp dir");
        let env_path = dir.path().join(".env.signing");
        std::fs::write(
            &env_path,
            r#"
# Signing config
export APP_SIGN_STORE_PASSWORD="p@ss word"
APP_SIGN_CERT_PATH='/Users/dev/cert.cer'
APP_SIGN_KEY_ALIAS=debug_key # inline comment
APP_SIGN_EMPTY=
"#,
        )
        .unwrap();

        let parsed = parse_dotenv_file_for_child_env(&env_path).expect("parse dotenv");
        assert_eq!(
            parsed,
            vec![
                (
                    "APP_SIGN_STORE_PASSWORD".to_string(),
                    "p@ss word".to_string()
                ),
                (
                    "APP_SIGN_CERT_PATH".to_string(),
                    "/Users/dev/cert.cer".to_string()
                ),
                ("APP_SIGN_KEY_ALIAS".to_string(), "debug_key".to_string()),
            ]
        );
    }
}
