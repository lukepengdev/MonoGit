use serde::Serialize;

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

#[cfg(test)]
mod tests {
    use super::*;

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
}
