use std::collections::HashMap;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::git::{GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};
use crate::i18n::pick;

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

impl GitService {
    /// 读取当前仓库（`--local`）、全局（`--global`）与最终生效的 Git 配置快照（空路径仅读取全局配置）。
    pub async fn get_repo_git_config(&self, repo_path: &Path) -> Result<RepoGitConfig, String> {
        let has_repo = !repo_path.as_os_str().is_empty();
        if !has_repo {
            let global_map = self
                .run_git_raw_no_locks(
                    None,
                    &["config", "--global", "--list", "-z"],
                    GIT_PROBE_TIMEOUT,
                )
                .await
                .ok()
                .map(|b| parse_git_config_list_z(&b))
                .unwrap_or_default();
            return Ok(build_repo_git_config(
                &HashMap::new(),
                &global_map,
                &global_map,
            ));
        }

        self.ensure_repo_dir(repo_path)?;
        let cwd = Some(repo_path);
        let (local_res, global_res, effective_res) = tokio::join!(
            self.run_git_raw_no_locks(
                cwd,
                &["config", "--local", "--list", "-z"],
                GIT_PROBE_TIMEOUT,
            ),
            self.run_git_raw_no_locks(
                cwd,
                &["config", "--global", "--list", "-z"],
                GIT_PROBE_TIMEOUT,
            ),
            self.run_git_raw_no_locks(cwd, &["config", "--list", "-z"], GIT_PROBE_TIMEOUT),
        );

        let local_map = local_res
            .ok()
            .map(|b| parse_git_config_list_z(&b))
            .unwrap_or_default();
        let global_map = global_res
            .ok()
            .map(|b| parse_git_config_list_z(&b))
            .unwrap_or_default();
        let effective_map = effective_res
            .ok()
            .map(|b| parse_git_config_list_z(&b))
            .unwrap_or_default();

        Ok(build_repo_git_config(&local_map, &global_map, &effective_map))
    }

    /// 更新当前仓库或全局白名单 Git 配置；传入空字符串时自动 `--unset-all` 恢复继承。
    pub async fn update_repo_git_config(
        &self,
        repo_path: &Path,
        req: UpdateRepoGitConfigRequest,
    ) -> Result<RepoGitConfig, String> {
        let locale = self.locale.current();
        let scope = GitConfigScope::parse(&req.scope).ok_or_else(|| {
            pick(locale, "不支持的配置作用域", "Unsupported config scope").to_string()
        })?;
        let has_repo = !repo_path.as_os_str().is_empty();
        if has_repo {
            self.ensure_repo_dir(repo_path)?;
        } else if scope == GitConfigScope::Local {
            return Err(pick(
                locale,
                "未打开本地仓库，仅支持修改全局 Git 配置",
                "No active repository; only global Git config can be updated",
            )
            .to_string());
        }
        let cwd = has_repo.then_some(repo_path);

        for val in [
            req.user_name.as_deref(),
            req.user_email.as_deref(),
            req.pull_rebase.as_deref(),
            req.core_autocrlf.as_deref(),
            req.commit_gpgsign.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            if has_invalid_config_chars(val) {
                return Err(pick(
                    locale,
                    "配置值包含非法的换行或控制字符",
                    "Configuration value contains invalid control characters",
                )
                .to_string());
            }
        }

        if let Some(val) = req.pull_rebase.as_deref() {
            if !validate_pull_rebase_value(val) {
                return Err(pick(
                    locale,
                    "不支持的 pull.rebase 配置值",
                    "Unsupported pull.rebase value",
                )
                .to_string());
            }
        }
        if let Some(val) = req.core_autocrlf.as_deref() {
            if !validate_autocrlf_value(val) {
                return Err(pick(
                    locale,
                    "不支持的 core.autocrlf 配置值",
                    "Unsupported core.autocrlf value",
                )
                .to_string());
            }
        }
        if let Some(val) = req.commit_gpgsign.as_deref() {
            if !validate_bool_config_value(val) {
                return Err(pick(
                    locale,
                    "不支持的 commit.gpgsign 配置值",
                    "Unsupported commit.gpgsign value",
                )
                .to_string());
            }
        }

        let pairs: [(&str, Option<&str>); 5] = [
            ("user.name", req.user_name.as_deref()),
            ("user.email", req.user_email.as_deref()),
            ("pull.rebase", req.pull_rebase.as_deref()),
            ("core.autocrlf", req.core_autocrlf.as_deref()),
            ("commit.gpgsign", req.commit_gpgsign.as_deref()),
        ];

        for (key, value_opt) in pairs {
            if let Some(raw_val) = value_opt {
                self.apply_git_config_field(cwd, scope, key, raw_val)
                    .await?;
            }
        }

        self.get_repo_git_config(repo_path).await
    }

    async fn apply_git_config_field(
        &self,
        cwd: Option<&Path>,
        scope: GitConfigScope,
        key: &str,
        raw_value: &str,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        let trimmed = raw_value.trim();
        let scope_flag = scope.flag();

        if trimmed.is_empty() {
            let output = self
                .run_git_output_inner(
                    cwd,
                    false,
                    &["config", scope_flag, "--unset-all", "--", key],
                    None,
                    GIT_IO_TIMEOUT,
                )
                .await?;
            if !output.status.success() {
                // Git `config --unset-all` 在键不存在时返回退出码 5，全局文件尚不存在时返回无法读取提示
                let stderr = String::from_utf8_lossy(&output.stderr);
                let lower = stderr.to_ascii_lowercase();
                if output.status.code() == Some(5)
                    || lower.contains("no such file")
                    || lower.contains("unable to read config file")
                {
                    return Ok(());
                }
                let detail = stderr.trim();
                return Err(if detail.is_empty() {
                    pick(locale, "清除 Git 配置失败", "Failed to unset Git config").to_string()
                } else {
                    detail.to_string()
                });
            }
            return Ok(());
        }

        self.run_git_raw(
            cwd,
            &["config", scope_flag, "--replace-all", "--", key, trimmed],
            None,
            GIT_IO_TIMEOUT,
        )
        .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::git::tests::init_temp_repo;
    use crate::i18n::{AppLocale, LocaleState};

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

    #[tokio::test]
    async fn repo_git_config_reads_overrides_and_unsets_local_fields() {
        let dir = init_temp_repo();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));

        let initial = git.get_repo_git_config(dir.path()).await.unwrap();
        assert_eq!(initial.user_name.source, "local");
        assert_eq!(initial.user_name.local.as_deref(), Some("MonoGit Test"));

        let updated = git
            .update_repo_git_config(
                dir.path(),
                UpdateRepoGitConfigRequest {
                    scope: "local".to_string(),
                    user_name: Some("Custom Author".to_string()),
                    user_email: Some("custom@monogit.dev".to_string()),
                    pull_rebase: Some("merges".to_string()),
                    core_autocrlf: Some("input".to_string()),
                    commit_gpgsign: Some("false".to_string()),
                },
            )
            .await
            .unwrap();
        assert_eq!(updated.user_name.local.as_deref(), Some("Custom Author"));
        assert_eq!(updated.user_email.local.as_deref(), Some("custom@monogit.dev"));
        assert_eq!(updated.pull_rebase.local.as_deref(), Some("merges"));
        assert_eq!(updated.core_autocrlf.local.as_deref(), Some("input"));
        assert_eq!(updated.commit_gpgsign.local.as_deref(), Some("false"));

        // 传入空串时 unset 本地配置（包含本来不存在的键值，退出码 5 也应视为成功）
        let cleared = git
            .update_repo_git_config(
                dir.path(),
                UpdateRepoGitConfigRequest {
                    scope: "local".to_string(),
                    user_name: Some(String::new()),
                    user_email: None,
                    pull_rebase: Some(String::new()),
                    core_autocrlf: Some(String::new()),
                    commit_gpgsign: Some(String::new()),
                },
            )
            .await
            .unwrap();
        assert_eq!(cleared.user_name.local, None);
        assert_eq!(cleared.pull_rebase.local, None);

        // 空路径只读全局配置，不返回 local，effective 与 global 一致
        let global_only = git.get_repo_git_config(Path::new("")).await.unwrap();
        assert_eq!(global_only.user_name.local, None);
        assert_eq!(global_only.user_name.effective, global_only.user_name.global);
        assert_eq!(global_only.user_email.local, None);
        assert_eq!(global_only.user_email.effective, global_only.user_email.global);
    }
}
