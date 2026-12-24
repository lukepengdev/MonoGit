use std::collections::HashMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigValueDetail {
    pub local: Option<String>,
    pub global: Option<String>,
    pub effective: Option<String>,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoGitConfig {
    pub user_name: ConfigValueDetail,
    pub user_email: ConfigValueDetail,
    pub pull_rebase: ConfigValueDetail,
    pub core_autocrlf: ConfigValueDetail,
    pub commit_gpgsign: ConfigValueDetail,
    pub gpg_format: ConfigValueDetail,
    pub user_signingkey: ConfigValueDetail,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateRepoGitConfigRequest {
    pub scope: String,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub pull_rebase: Option<String>,
    pub core_autocrlf: Option<String>,
    pub commit_gpgsign: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitConfigScope {
    Local,
    Global,
}

impl GitConfigScope {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "local" => Some(Self::Local),
            "global" => Some(Self::Global),
            _ => None,
        }
    }

    pub fn flag(self) -> &'static str {
        match self {
            Self::Local => "--local",
            Self::Global => "--global",
        }
    }
}

/// 解析 `git config --list -z` 输出，保留后写入优先的键值对（key 小写化）。
pub fn parse_git_config_list_z(bytes: &[u8]) -> HashMap<String, String> {
    let mut map = HashMap::new();

    for raw_entry in bytes.split(|&b| b == 0) {
        if raw_entry.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(raw_entry);
        if let Some((k, v)) = text.split_once('\n') {
            let key = k.trim().to_ascii_lowercase();
            if !key.is_empty() {
                map.insert(key, v.to_string());
            }
        } else {
            let key = text.trim().to_ascii_lowercase();
            if !key.is_empty() {
                map.insert(key, "true".to_string());
            }
        }
    }

    map
}

fn detail_for(
    key: &str,
    local_map: &HashMap<String, String>,
    global_map: &HashMap<String, String>,
    effective_map: &HashMap<String, String>,
) -> ConfigValueDetail {
    let local = local_map.get(key).cloned();
    let global = global_map.get(key).cloned();
    let effective = effective_map
        .get(key)
        .cloned()
        .or_else(|| local.clone())
        .or_else(|| global.clone());

    let source = if local.is_some() {
        "local"
    } else if global.is_some() {
        "global"
    } else if effective.is_some() {
        "system"
    } else {
        "unset"
    };

    ConfigValueDetail {
        local,
        global,
        effective,
        source: source.to_string(),
    }
}

/// 组装仓库级 + 全局 + 生效来源的完整配置快照。
pub fn build_repo_git_config(
    local_map: &HashMap<String, String>,
    global_map: &HashMap<String, String>,
    effective_map: &HashMap<String, String>,
) -> RepoGitConfig {
    RepoGitConfig {
        user_name: detail_for("user.name", local_map, global_map, effective_map),
        user_email: detail_for("user.email", local_map, global_map, effective_map),
        pull_rebase: detail_for("pull.rebase", local_map, global_map, effective_map),
        core_autocrlf: detail_for("core.autocrlf", local_map, global_map, effective_map),
        commit_gpgsign: detail_for("commit.gpgsign", local_map, global_map, effective_map),
        gpg_format: detail_for("gpg.format", local_map, global_map, effective_map),
        user_signingkey: detail_for("user.signingkey", local_map, global_map, effective_map),
    }
}

/// 校验配置项值不包含控制字符（换行/空字符）。
pub fn has_invalid_config_chars(value: &str) -> bool {
    value.chars().any(|c| c == '\0' || c == '\r' || c == '\n')
}

pub fn validate_pull_rebase_value(value: &str) -> bool {
    matches!(value.trim(), "" | "false" | "true" | "merges")
}

pub fn validate_autocrlf_value(value: &str) -> bool {
    matches!(value.trim(), "" | "false" | "true" | "input")
}

pub fn validate_bool_config_value(value: &str) -> bool {
    matches!(value.trim(), "" | "true" | "false")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_git_config_list_z_and_builds_source_hierarchy() {
        let global_raw = b"user.name\nGlobal User\0user.email\nglobal@example.com\0pull.rebase\nfalse\0gpg.format\nssh\0";
        let local_raw = b"user.email\nwork@company.com\0commit.gpgsign\ntrue\0";
        let effective_raw = b"user.name\nGlobal User\0user.email\nwork@company.com\0pull.rebase\nfalse\0core.autocrlf\ninput\0commit.gpgsign\ntrue\0gpg.format\nssh\0";

        let global_map = parse_git_config_list_z(global_raw);
        let local_map = parse_git_config_list_z(local_raw);
        let effective_map = parse_git_config_list_z(effective_raw);

        let cfg = build_repo_git_config(&local_map, &global_map, &effective_map);
        assert_eq!(cfg.user_name.source, "global");
        assert_eq!(cfg.user_name.effective.as_deref(), Some("Global User"));
        assert_eq!(cfg.user_name.local, None);

        assert_eq!(cfg.user_email.source, "local");
        assert_eq!(cfg.user_email.effective.as_deref(), Some("work@company.com"));
        assert_eq!(cfg.user_email.global.as_deref(), Some("global@example.com"));

        assert_eq!(cfg.core_autocrlf.source, "system");
        assert_eq!(cfg.core_autocrlf.effective.as_deref(), Some("input"));

        assert_eq!(cfg.user_signingkey.source, "unset");
        assert_eq!(cfg.user_signingkey.effective, None);
    }

    #[test]
    fn validates_allowed_enum_values_and_control_chars() {
        assert_eq!(GitConfigScope::parse("local"), Some(GitConfigScope::Local));
        assert_eq!(GitConfigScope::parse("global"), Some(GitConfigScope::Global));
        assert_eq!(GitConfigScope::parse("system"), None);

        assert!(validate_pull_rebase_value(""));
        assert!(validate_pull_rebase_value("merges"));
        assert!(!validate_pull_rebase_value("interactive"));

        assert!(validate_autocrlf_value("input"));
        assert!(!validate_autocrlf_value("crlf"));

        assert!(validate_bool_config_value("true"));
        assert!(!validate_bool_config_value("yes"));

        assert!(has_invalid_config_chars("line1\nline2"));
        assert!(!has_invalid_config_chars("DeveloperDawn"));
    }
}
