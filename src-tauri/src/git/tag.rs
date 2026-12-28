use std::path::Path;

use serde::Serialize;

use crate::git::branch::{validate_git_ref, SyncResult};
use crate::git::remote::{validate_remote_name, RemoteAuthInput};
use crate::git::{GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};
use crate::i18n::{pick, AppLocale};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagInfo {
    pub name: String,
    pub commit_hash: String,
    pub short_hash: String,
    pub is_annotated: bool,
    pub message: String,
    pub tagger_name: String,
    pub created_at: i64,
}

/// 校验标签名是否符合 Git check-ref-format 安全规则，防止选项注入或非法引用。
pub fn validate_tag_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed == "@"
        || trimmed.starts_with('-')
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.contains("/.")
        || trimmed.contains("..")
        || trimmed.contains("@{")
        || trimmed.contains("//")
    {
        return false;
    }

    if trimmed
        .split('/')
        .any(|seg| seg.is_empty() || seg.starts_with('.') || seg.ends_with(".lock"))
    {
        return false;
    }

    !trimmed.chars().any(|ch| {
        ch.is_control()
            || ch.is_whitespace()
            || matches!(ch, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
    })
}

/// 解析 `git for-each-ref --format=%(refname)%1f%(objecttype)%1f%(objectname)%1f%(objectname:short)%1f%(*objecttype)%1f%(*objectname)%1f%(*objectname:short)%1f%(creatordate:unix)%1f%(taggername)%1f%(contents:subject)%1f%(contents:body)%1e refs/tags` 输出。
pub fn parse_tags_output(raw: &str) -> Vec<TagInfo> {
    let mut tags = Vec::new();

    for raw_record in raw.split('\x1e') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.trim().is_empty() {
            continue;
        }

        let fields: Vec<&str> = record.split('\x1f').collect();
        if fields.len() < 11 {
            continue;
        }

        let raw_ref = fields[0].trim();
        let name = raw_ref
            .strip_prefix("refs/tags/")
            .unwrap_or(raw_ref)
            .to_string();
        if name.is_empty() {
            continue;
        }

        let object_type = fields[1].trim();
        let is_annotated = object_type == "tag";
        let obj_hash = fields[2].trim();
        let obj_short = fields[3].trim();
        let deref_hash = fields[5].trim();
        let deref_short = fields[6].trim();

        let (commit_hash, short_hash, tagger_name, message) = if is_annotated {
            let resolved_hash = if deref_hash.is_empty() {
                obj_hash
            } else {
                deref_hash
            };
            let resolved_short = if deref_short.is_empty() {
                obj_short
            } else {
                deref_short
            };
            let subject = fields[9].trim();
            let body_joined = fields[10..].join("\x1f");
            let body = body_joined.trim();
            let message = match (subject.is_empty(), body.is_empty()) {
                (false, false) => format!("{subject}\n\n{body}"),
                (false, true) => subject.to_string(),
                (true, false) => body.to_string(),
                (true, true) => String::new(),
            };
            (
                resolved_hash.to_string(),
                resolved_short.to_string(),
                fields[8].trim().to_string(),
                message,
            )
        } else {
            (
                obj_hash.to_string(),
                obj_short.to_string(),
                String::new(),
                String::new(),
            )
        };

        let created_at = fields[7].trim().parse::<i64>().unwrap_or(0);

        tags.push(TagInfo {
            name,
            commit_hash,
            short_hash,
            is_annotated,
            message,
            tagger_name,
            created_at,
        });
    }

    tags
}

impl GitService {
    pub async fn list_tags(&self, repo_path: &Path) -> Result<Vec<TagInfo>, String> {
        self.ensure_repo_dir(repo_path)?;
        let raw_bytes = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &[
                    "for-each-ref",
                    "--sort=-v:refname",
                    "--sort=-creatordate",
                    "--format=%(refname)%1f%(objecttype)%1f%(objectname)%1f%(objectname:short)%1f%(*objecttype)%1f%(*objectname)%1f%(*objectname:short)%1f%(creatordate:unix)%1f%(taggername)%1f%(contents:subject)%1f%(contents:body)%1e",
                    "refs/tags",
                ],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let raw = String::from_utf8_lossy(&raw_bytes);
        Ok(parse_tags_output(&raw))
    }

    pub async fn create_tag(
        &self,
        repo_path: &Path,
        name: &str,
        target: Option<&str>,
        message: Option<&str>,
        force: bool,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed_name = name.trim();
        if !validate_tag_name(trimmed_name) {
            return Err(pick(locale, "非法的标签名称", "Invalid tag name").to_string());
        }

        let cleaned_target = target.map(str::trim).filter(|s| !s.is_empty());
        if let Some(t) = cleaned_target {
            if !validate_git_ref(t) {
                return Err(pick(
                    locale,
                    "非法的目标提交或引用",
                    "Invalid target commit or ref",
                )
                .to_string());
            }
        } else {
            let has_head = self
                .run_git_raw_no_locks(
                    Some(repo_path),
                    &["rev-parse", "--verify", "--quiet", "HEAD"],
                    GIT_PROBE_TIMEOUT,
                )
                .await
                .is_ok();
            if !has_head {
                return Err(pick(
                    locale,
                    "仓库尚无提交，无法创建标签",
                    "Repository has no commits yet; cannot create a tag",
                )
                .to_string());
            }
        }

        let cleaned_msg = message.map(str::trim).filter(|s| !s.is_empty());
        if let Some(msg) = cleaned_msg {
            let mut args = vec!["tag", "-a"];
            if force {
                args.push("--force");
            }
            args.extend(["--cleanup=verbatim", "-F", "-", trimmed_name]);
            if let Some(t) = cleaned_target {
                args.push(t);
            }
            self.run_git_raw(Some(repo_path), &args, Some(msg.as_bytes()), GIT_IO_TIMEOUT)
                .await?;
        } else {
            let mut args = vec!["tag"];
            if force {
                args.push("--force");
            }
            args.push(trimmed_name);
            if let Some(t) = cleaned_target {
                args.push(t);
            }
            self.run_git(Some(repo_path), &args, GIT_IO_TIMEOUT).await?;
        }

        Ok(())
    }

    pub async fn delete_tag(&self, repo_path: &Path, name: &str) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = name.trim();
        if !validate_tag_name(trimmed) {
            return Err(pick(locale, "非法的标签名称", "Invalid tag name").to_string());
        }
        self.run_git(Some(repo_path), &["tag", "-d", trimmed], GIT_IO_TIMEOUT)
            .await?;
        Ok(())
    }

    pub async fn push_tag(&self, repo_path: &Path, name: &str) -> Result<SyncResult, String> {
        self.push_tag_with_auth(repo_path, name, None).await
    }

    pub async fn push_tag_with_auth(
        &self,
        repo_path: &Path,
        name: &str,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = name.trim();
        if !validate_tag_name(trimmed) {
            return Err(pick(locale, "非法的标签名称", "Invalid tag name").to_string());
        }
        let remote = self.resolve_default_remote(repo_path).await?;
        let refspec = format!("refs/tags/{trimmed}:refs/tags/{trimmed}");
        self.run_remote_sync_action(
            repo_path,
            Some(&remote),
            &["push", &remote, &refspec],
            auth,
            "push-tag",
            || match locale {
                AppLocale::ZhCn => format!("已推送标签 {trimmed}"),
                AppLocale::En => format!("Pushed tag {trimmed}"),
            },
        )
        .await
    }

    pub async fn push_tags(&self, repo_path: &Path) -> Result<SyncResult, String> {
        self.push_tags_with_options(repo_path, None, None).await
    }

    pub async fn push_tags_with_options(
        &self,
        repo_path: &Path,
        target_remote: Option<&str>,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let remote = if let Some(trimmed) = target_remote.map(str::trim).filter(|s| !s.is_empty()) {
            if !validate_remote_name(trimmed) {
                return Err(pick(locale, "非法的远端名称", "Invalid remote name").to_string());
            }
            let remotes = self.list_remotes(repo_path).await?;
            if !remotes.iter().any(|item| item == trimmed) {
                return Err(match locale {
                    AppLocale::ZhCn => format!("远程仓库 “{trimmed}” 不存在"),
                    AppLocale::En => format!("Remote '{trimmed}' does not exist"),
                });
            }
            trimmed.to_string()
        } else {
            self.resolve_default_remote(repo_path).await?
        };
        self.run_remote_sync_action(
            repo_path,
            Some(&remote),
            &["push", "--tags", "--", &remote],
            auth,
            "push-tags",
            || pick(locale, "已推送全部本地标签", "Pushed all local tags").to_string(),
        )
        .await
    }

    pub async fn delete_remote_tag(
        &self,
        repo_path: &Path,
        name: &str,
    ) -> Result<SyncResult, String> {
        self.delete_remote_tag_with_auth(repo_path, name, None).await
    }

    pub async fn delete_remote_tag_with_auth(
        &self,
        repo_path: &Path,
        name: &str,
        auth: Option<&RemoteAuthInput>,
    ) -> Result<SyncResult, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let trimmed = name.trim();
        if !validate_tag_name(trimmed) {
            return Err(pick(locale, "非法的标签名称", "Invalid tag name").to_string());
        }
        let remote = self.resolve_default_remote(repo_path).await?;
        let refspec = format!(":refs/tags/{trimmed}");
        self.run_remote_sync_action(
            repo_path,
            Some(&remote),
            &["push", &remote, &refspec],
            auth,
            "delete-remote-tag",
            || match locale {
                AppLocale::ZhCn => format!("已删除远程标签 {trimmed}"),
                AppLocale::En => format!("Deleted remote tag {trimmed}"),
            },
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command as StdCommand;
    use std::sync::Arc;

    use tempfile::tempdir;

    use super::*;
    use crate::git::tests::init_temp_repo;
    use crate::i18n::LocaleState;

    #[test]
    fn validates_git_tag_names() {
        assert!(validate_tag_name("v1.0.0"));
        assert!(validate_tag_name("v1.2.0-rc.1"));
        assert!(validate_tag_name("release/2026.12"));
        assert!(validate_tag_name("版本/v1"));

        assert!(!validate_tag_name(""));
        assert!(!validate_tag_name("   "));
        assert!(!validate_tag_name("@"));
        assert!(!validate_tag_name("-v1.0.0"));
        assert!(!validate_tag_name("/v1.0.0"));
        assert!(!validate_tag_name("v1.0.0/"));
        assert!(!validate_tag_name(".hidden"));
        assert!(!validate_tag_name("v1.0.0."));
        assert!(!validate_tag_name("release/.hidden"));
        assert!(!validate_tag_name("v1.lock"));
        assert!(!validate_tag_name("a.lock/b"));
        assert!(!validate_tag_name("v1..v2"));
        assert!(!validate_tag_name("v1@{0}"));
        assert!(!validate_tag_name("release//v1"));
        assert!(!validate_tag_name("v1 0"));
        assert!(!validate_tag_name("v1~2"));
        assert!(!validate_tag_name("v1^2"));
        assert!(!validate_tag_name("v1:2"));
        assert!(!validate_tag_name("v1?"));
        assert!(!validate_tag_name("v1*"));
        assert!(!validate_tag_name("v1[0]"));
        assert!(!validate_tag_name("v1\\2"));
    }

    #[test]
    fn parses_annotated_and_lightweight_tags_and_multiline_messages() {
        let raw = concat!(
            "refs/tags/v1.2.0\x1ftag\x1ftagobj1111111111111111111111111111111111\x1ftag1111\x1fcommit\x1fcommit2222222222222222222222222222222222\x1fcomm222\x1f1766000200\x1fDeveloperDawn\x1fRelease v1.2.0\x1fLine 1\nLine 2\x1e\n",
            "refs/tags/release/中文\x1ftag\x1ftagobj333\x1ftag333\x1f\x1f\x1f\x1f1766000150\x1fDawn\x1f\x1fOnly body\x1e\n",
            "refs/tags/v1.0.0\x1fcommit\x1fcommit1111111111111111111111111111111111\x1fcomm111\x1f\x1f\x1f\x1f1766000100\x1f\x1fCommit subject ignored for lightweight\x1fCommit body ignored\x1e\n",
            "refs/tags/bad-fields\x1fcommit\x1e"
        );

        let tags = parse_tags_output(raw);
        assert_eq!(tags.len(), 3);

        assert_eq!(tags[0].name, "v1.2.0");
        assert!(tags[0].is_annotated);
        assert_eq!(
            tags[0].commit_hash,
            "commit2222222222222222222222222222222222"
        );
        assert_eq!(tags[0].short_hash, "comm222");
        assert_eq!(tags[0].tagger_name, "DeveloperDawn");
        assert_eq!(tags[0].message, "Release v1.2.0\n\nLine 1\nLine 2");
        assert_eq!(tags[0].created_at, 1766000200);

        // 附注标签若 %(*objectname) 为空（如嵌套或非提交对象），回退至 %(objectname)
        assert_eq!(tags[1].name, "release/中文");
        assert!(tags[1].is_annotated);
        assert_eq!(tags[1].commit_hash, "tagobj333");
        assert_eq!(tags[1].short_hash, "tag333");
        assert_eq!(tags[1].message, "Only body");

        // 轻量标签不把提交说明误当成标签附注，也不设置 tagger_name
        assert_eq!(tags[2].name, "v1.0.0");
        assert!(!tags[2].is_annotated);
        assert_eq!(
            tags[2].commit_hash,
            "commit1111111111111111111111111111111111"
        );
        assert_eq!(tags[2].short_hash, "comm111");
        assert_eq!(tags[2].tagger_name, "");
        assert_eq!(tags[2].message, "");
    }

    #[tokio::test]
    async fn tag_create_list_push_fetch_commit_detail_and_delete_flow() {
        let remote_dir = tempdir().expect("create bare remote dir");
        assert!(StdCommand::new("git")
            .args(["init", "--bare"])
            .current_dir(remote_dir.path())
            .status()
            .unwrap()
            .success());

        let local_a = init_temp_repo();
        let local_b = init_temp_repo();
        let remote_url = remote_dir.path().to_string_lossy().into_owned();
        for repo in [local_a.path(), local_b.path()] {
            assert!(StdCommand::new("git")
                .args(["remote", "add", "origin", &remote_url])
                .current_dir(repo)
                .status()
                .unwrap()
                .success());
        }

        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        // 无提交时列表为空且创建默认 HEAD 标签报错
        assert!(git.list_tags(local_a.path()).await.unwrap().is_empty());
        assert!(git
            .create_tag(local_a.path(), "v0.0.1", None, None, false)
            .await
            .is_err());

        std::fs::write(local_a.path().join("app.txt"), "v1\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        let c1 = git.commit(local_a.path(), "chore: initial").await.unwrap();
        git.push(local_a.path()).await.unwrap();

        // 轻量标签指向第一次提交
        git.create_tag(local_a.path(), "v0.1.0", Some(&c1.hash), None, false)
            .await
            .unwrap();

        std::fs::write(local_a.path().join("app.txt"), "v2\n").unwrap();
        git.stage_paths(local_a.path(), &[]).await.unwrap();
        let c2 = git.commit(local_a.path(), "feat: release v1").await.unwrap();
        git.push(local_a.path()).await.unwrap();

        // 附注标签含多行说明及 # 开头文本，确保 --cleanup=verbatim 完整保留
        git.create_tag(
            local_a.path(),
            "v1.0.0",
            None,
            Some("Release 1.0\n\n# Changelog\n- line 1"),
            false,
        )
        .await
        .unwrap();

        let tags = git.list_tags(local_a.path()).await.unwrap();
        assert_eq!(tags.len(), 2);
        let annotated = tags.iter().find(|t| t.name == "v1.0.0").unwrap();
        assert!(annotated.is_annotated);
        assert_eq!(annotated.short_hash, c2.hash);
        assert_eq!(annotated.message, "Release 1.0\n\n# Changelog\n- line 1");

        let lightweight = tags.iter().find(|t| t.name == "v0.1.0").unwrap();
        assert!(!lightweight.is_annotated);
        assert_eq!(lightweight.short_hash, c1.hash);
        assert!(lightweight.message.is_empty());

        // 通过 commit_detail 读取指定提交完整详情与标签引用
        let detail = git
            .commit_detail(local_a.path(), &annotated.commit_hash)
            .await
            .unwrap()
            .expect("commit detail should exist");
        assert_eq!(detail.hash, annotated.commit_hash);
        assert!(detail
            .refs
            .iter()
            .any(|r| r.kind == "tag" && r.name == "v1.0.0"));

        // 推送单个标签 & 推送全部标签，然后在 local_b 中 fetch 验证可达标签自动拉取
        let push_one = git.push_tag(local_a.path(), "v0.1.0").await.unwrap();
        assert_eq!(push_one.action, "push-tag");
        let push_all = git.push_tags(local_a.path()).await.unwrap();
        assert_eq!(push_all.action, "push-tags");

        git.fetch(local_b.path()).await.unwrap();
        let fetched_tags = git.list_tags(local_b.path()).await.unwrap();
        assert_eq!(fetched_tags.len(), 2);

        // 本地删除与远端删除
        git.delete_tag(local_a.path(), "v0.1.0").await.unwrap();
        let del_remote = git.delete_remote_tag(local_a.path(), "v0.1.0").await.unwrap();
        assert_eq!(del_remote.action, "delete-remote-tag");

        let remaining = git.list_tags(local_a.path()).await.unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].name, "v1.0.0");
    }
}
