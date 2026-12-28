use std::path::Path;

use serde::Serialize;

use crate::git::branch::ConflictResolution;
use crate::git::{GitService, GIT_IO_TIMEOUT, GIT_PROBE_TIMEOUT};
use crate::i18n::{pick, AppLocale};

/// 冲突解析单文件最大字节保护上限（2 MB）
pub const MAX_CONFLICT_FILE_BYTES: usize = 2 * 1024 * 1024;
const BINARY_PROBE_LEN: usize = 8192;
const MIN_MARKER_LEN: usize = 7;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ConflictSegment {
    #[serde(rename_all = "camelCase")]
    Context {
        start_line: u32,
        end_line: u32,
        lines: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Conflict {
        id: u32,
        start_line: u32,
        end_line: u32,
        ours_label: String,
        base_label: Option<String>,
        theirs_label: String,
        ours_lines: Vec<String>,
        base_lines: Option<Vec<String>>,
        theirs_lines: Vec<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFileData {
    pub path: String,
    pub exists: bool,
    pub is_binary: bool,
    pub too_large: bool,
    pub byte_size: usize,
    pub line_ending: String,
    pub trailing_newline: bool,
    pub has_conflict_markers: bool,
    pub has_malformed_markers: bool,
    pub conflict_count: u32,
    pub total_lines: u32,
    pub ours_label: Option<String>,
    pub theirs_label: Option<String>,
    pub segments: Vec<ConflictSegment>,
}

impl ConflictFileData {
    pub fn missing(path: &str) -> Self {
        Self {
            path: path.to_string(),
            exists: false,
            is_binary: false,
            too_large: false,
            byte_size: 0,
            line_ending: "\n".to_string(),
            trailing_newline: true,
            has_conflict_markers: false,
            has_malformed_markers: false,
            conflict_count: 0,
            total_lines: 0,
            ours_label: None,
            theirs_label: None,
            segments: Vec::new(),
        }
    }

    pub fn too_large(path: &str, byte_size: usize) -> Self {
        Self {
            path: path.to_string(),
            exists: true,
            is_binary: false,
            too_large: true,
            byte_size,
            line_ending: "\n".to_string(),
            trailing_newline: true,
            has_conflict_markers: false,
            has_malformed_markers: false,
            conflict_count: 0,
            total_lines: 0,
            ours_label: None,
            theirs_label: None,
            segments: Vec::new(),
        }
    }

    pub fn binary(path: &str, byte_size: usize) -> Self {
        Self {
            path: path.to_string(),
            exists: true,
            is_binary: true,
            too_large: false,
            byte_size,
            line_ending: "\n".to_string(),
            trailing_newline: true,
            has_conflict_markers: false,
            has_malformed_markers: false,
            conflict_count: 0,
            total_lines: 0,
            ours_label: None,
            theirs_label: None,
            segments: Vec::new(),
        }
    }
}

/// 匹配形如 `<<<<<<< label` / `||||||| label` / `>>>>>>> label` 的冲突标记，返回 `(标记长度, 标签文本)`。
fn parse_labeled_marker(line: &str, ch: u8) -> Option<(usize, String)> {
    let bytes = line.as_bytes();
    let count = bytes.iter().take_while(|&&b| b == ch).count();
    if count < MIN_MARKER_LEN {
        return None;
    }
    let rest = &line[count..];
    if rest.is_empty() {
        return Some((count, String::new()));
    }
    if let Some(after_space) = rest.strip_prefix(' ') {
        return Some((count, after_space.trim().to_string()));
    }
    None
}

/// 匹配形如 `=======` 的分隔标记（允许尾部空白），返回标记长度。
fn parse_separator_marker(line: &str, expected_len: usize) -> Option<usize> {
    let trimmed_end = line.trim_end_matches([' ', '\t']);
    if trimmed_end.len() == expected_len && trimmed_end.bytes().all(|b| b == b'=') {
        Some(expected_len)
    } else {
        None
    }
}

/// 检查文本中是否残留未解决的冲突起始/结束标记（避免对 Markdown `=======` 标题下划线误报）。
pub fn has_residual_conflict_markers(content: &str) -> bool {
    for raw_line in content.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if parse_labeled_marker(line, b'<').is_some() || parse_labeled_marker(line, b'>').is_some()
        {
            return true;
        }
    }
    false
}

fn split_lines_normalized(text: &str) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let trimmed = text.strip_suffix('\n').unwrap_or(text);
    let trimmed = trimmed.strip_suffix('\r').unwrap_or(trimmed);
    if trimmed.is_empty() && text.len() <= 2 {
        return vec![String::new()];
    }
    trimmed
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line).to_string())
        .collect()
}

fn push_context_lines(
    segments: &mut Vec<ConflictSegment>,
    start_line: u32,
    lines: Vec<String>,
) {
    if lines.is_empty() {
        return;
    }
    let end_line = start_line.saturating_add(lines.len().saturating_sub(1) as u32);
    if let Some(ConflictSegment::Context {
        end_line: prev_end,
        lines: prev_lines,
        ..
    }) = segments.last_mut()
    {
        if prev_end.saturating_add(1) == start_line {
            prev_lines.extend(lines);
            *prev_end = end_line;
            return;
        }
    }
    segments.push(ConflictSegment::Context {
        start_line,
        end_line,
        lines,
    });
}

enum ParseState {
    Normal,
    InOurs {
        marker_len: usize,
        start_line: u32,
        ours_label: String,
        ours_lines: Vec<String>,
        raw_lines: Vec<String>,
    },
    InBase {
        marker_len: usize,
        start_line: u32,
        ours_label: String,
        base_label: String,
        ours_lines: Vec<String>,
        base_lines: Vec<String>,
        raw_lines: Vec<String>,
    },
    InTheirs {
        marker_len: usize,
        start_line: u32,
        ours_label: String,
        base_label: Option<String>,
        ours_lines: Vec<String>,
        base_lines: Option<Vec<String>>,
        theirs_lines: Vec<String>,
        raw_lines: Vec<String>,
    },
}

/// 将工作区文件内容解析为结构化的上下文段与冲突块（支持标准两路与 diff3 三路 `|||||||`）。
pub fn parse_conflict_content(path: &str, raw_bytes: &[u8]) -> ConflictFileData {
    let byte_size = raw_bytes.len();
    if byte_size > MAX_CONFLICT_FILE_BYTES {
        return ConflictFileData::too_large(path, byte_size);
    }
    if raw_bytes.iter().take(BINARY_PROBE_LEN).any(|&b| b == 0) {
        return ConflictFileData::binary(path, byte_size);
    }
    let Ok(text) = std::str::from_utf8(raw_bytes) else {
        return ConflictFileData::binary(path, byte_size);
    };

    let line_ending = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let trailing_newline = text.ends_with('\n');
    let lines = split_lines_normalized(text);
    let total_lines = lines.len() as u32;

    let mut segments: Vec<ConflictSegment> = Vec::new();
    let mut ctx_buf: Vec<String> = Vec::new();
    let mut ctx_start_line: u32 = 1;
    let mut state = ParseState::Normal;
    let mut next_block_id: u32 = 1;
    let mut has_malformed_markers = false;
    let mut first_ours_label: Option<String> = None;
    let mut first_theirs_label: Option<String> = None;

    for (idx, line) in lines.into_iter().enumerate() {
        let line_no = (idx as u32) + 1;

        match &mut state {
            ParseState::Normal => {
                if let Some((marker_len, label)) = parse_labeled_marker(&line, b'<') {
                    if !ctx_buf.is_empty() {
                        let flushed = std::mem::take(&mut ctx_buf);
                        push_context_lines(&mut segments, ctx_start_line, flushed);
                    }
                    state = ParseState::InOurs {
                        marker_len,
                        start_line: line_no,
                        ours_label: label,
                        ours_lines: Vec::new(),
                        raw_lines: vec![line],
                    };
                } else {
                    if parse_labeled_marker(&line, b'>').is_some() {
                        has_malformed_markers = true;
                    }
                    if ctx_buf.is_empty() {
                        ctx_start_line = line_no;
                    }
                    ctx_buf.push(line);
                }
            }
            ParseState::InOurs {
                marker_len,
                start_line,
                ours_label,
                ours_lines,
                raw_lines,
            } => {
                if let Some((base_len, base_label)) = parse_labeled_marker(&line, b'|') {
                    if base_len == *marker_len {
                        let mlen = *marker_len;
                        let sline = *start_line;
                        let olabel = std::mem::take(ours_label);
                        let olines = std::mem::take(ours_lines);
                        let mut rlines = std::mem::take(raw_lines);
                        rlines.push(line);
                        state = ParseState::InBase {
                            marker_len: mlen,
                            start_line: sline,
                            ours_label: olabel,
                            base_label,
                            ours_lines: olines,
                            base_lines: Vec::new(),
                            raw_lines: rlines,
                        };
                        continue;
                    }
                }
                if parse_separator_marker(&line, *marker_len).is_some() {
                    let mlen = *marker_len;
                    let sline = *start_line;
                    let olabel = std::mem::take(ours_label);
                    let olines = std::mem::take(ours_lines);
                    let mut rlines = std::mem::take(raw_lines);
                    rlines.push(line);
                    state = ParseState::InTheirs {
                        marker_len: mlen,
                        start_line: sline,
                        ours_label: olabel,
                        base_label: None,
                        ours_lines: olines,
                        base_lines: None,
                        theirs_lines: Vec::new(),
                        raw_lines: rlines,
                    };
                    continue;
                }
                if parse_labeled_marker(&line, b'<').is_some()
                    || parse_labeled_marker(&line, b'>').is_some()
                {
                    // 嵌套或异常关闭：将未闭合片段退回上下文并标记畸形
                    has_malformed_markers = true;
                    let sline = *start_line;
                    let mut rlines = std::mem::take(raw_lines);
                    rlines.push(line);
                    push_context_lines(&mut segments, sline, rlines);
                    state = ParseState::Normal;
                    continue;
                }
                raw_lines.push(line.clone());
                ours_lines.push(line);
            }
            ParseState::InBase {
                marker_len,
                start_line,
                ours_label,
                base_label,
                ours_lines,
                base_lines,
                raw_lines,
            } => {
                if parse_separator_marker(&line, *marker_len).is_some() {
                    let mlen = *marker_len;
                    let sline = *start_line;
                    let olabel = std::mem::take(ours_label);
                    let blabel = std::mem::take(base_label);
                    let olines = std::mem::take(ours_lines);
                    let blines = std::mem::take(base_lines);
                    let mut rlines = std::mem::take(raw_lines);
                    rlines.push(line);
                    state = ParseState::InTheirs {
                        marker_len: mlen,
                        start_line: sline,
                        ours_label: olabel,
                        base_label: Some(blabel),
                        ours_lines: olines,
                        base_lines: Some(blines),
                        theirs_lines: Vec::new(),
                        raw_lines: rlines,
                    };
                    continue;
                }
                if parse_labeled_marker(&line, b'<').is_some()
                    || parse_labeled_marker(&line, b'>').is_some()
                {
                    has_malformed_markers = true;
                    let sline = *start_line;
                    let mut rlines = std::mem::take(raw_lines);
                    rlines.push(line);
                    push_context_lines(&mut segments, sline, rlines);
                    state = ParseState::Normal;
                    continue;
                }
                raw_lines.push(line.clone());
                base_lines.push(line);
            }
            ParseState::InTheirs {
                marker_len,
                start_line,
                ours_label,
                base_label,
                ours_lines,
                base_lines,
                theirs_lines,
                raw_lines,
            } => {
                if let Some((end_len, theirs_label)) = parse_labeled_marker(&line, b'>') {
                    if end_len == *marker_len {
                        let block_id = next_block_id;
                        next_block_id += 1;
                        let sline = *start_line;
                        let olabel = std::mem::take(ours_label);
                        let blabel = base_label.take();
                        let olines = std::mem::take(ours_lines);
                        let blines = base_lines.take();
                        let tlines = std::mem::take(theirs_lines);

                        if first_ours_label.is_none() && !olabel.is_empty() {
                            first_ours_label = Some(olabel.clone());
                        }
                        if first_theirs_label.is_none() && !theirs_label.is_empty() {
                            first_theirs_label = Some(theirs_label.clone());
                        }

                        segments.push(ConflictSegment::Conflict {
                            id: block_id,
                            start_line: sline,
                            end_line: line_no,
                            ours_label: olabel,
                            base_label: blabel,
                            theirs_label,
                            ours_lines: olines,
                            base_lines: blines,
                            theirs_lines: tlines,
                        });
                        state = ParseState::Normal;
                        continue;
                    }
                }
                if parse_labeled_marker(&line, b'<').is_some() {
                    has_malformed_markers = true;
                    let sline = *start_line;
                    let mut rlines = std::mem::take(raw_lines);
                    rlines.push(line);
                    push_context_lines(&mut segments, sline, rlines);
                    state = ParseState::Normal;
                    continue;
                }
                raw_lines.push(line.clone());
                theirs_lines.push(line);
            }
        }
    }

    // 处理 EOF 时剩余的缓冲与未闭合冲突块
    match state {
        ParseState::Normal => {
            if !ctx_buf.is_empty() {
                push_context_lines(&mut segments, ctx_start_line, ctx_buf);
            }
        }
        ParseState::InOurs {
            start_line,
            raw_lines,
            ..
        }
        | ParseState::InBase {
            start_line,
            raw_lines,
            ..
        }
        | ParseState::InTheirs {
            start_line,
            raw_lines,
            ..
        } => {
            has_malformed_markers = true;
            push_context_lines(&mut segments, start_line, raw_lines);
        }
    }

    let conflict_count = next_block_id.saturating_sub(1);
    let has_conflict_markers = conflict_count > 0 || has_malformed_markers;

    ConflictFileData {
        path: path.to_string(),
        exists: true,
        is_binary: false,
        too_large: false,
        byte_size,
        line_ending: line_ending.to_string(),
        trailing_newline,
        has_conflict_markers,
        has_malformed_markers,
        conflict_count,
        total_lines,
        ours_label: first_ours_label,
        theirs_label: first_theirs_label,
        segments,
    }
}

impl GitService {
    pub async fn resolve_conflict(
        &self,
        repo_path: &Path,
        file_path: &str,
        resolution: ConflictResolution,
    ) -> Result<(), String> {
        self.ensure_repo_dir(repo_path)?;
        self.check_file_restore_target(repo_path, file_path)?;

        let (stage, side) = match resolution {
            ConflictResolution::Ours => (" 2", "--ours"),
            ConflictResolution::Theirs => (" 3", "--theirs"),
            ConflictResolution::MarkResolved => {
                self.run_git_raw(
                    Some(repo_path),
                    &["--literal-pathspecs", "add", "-A", "--", file_path],
                    None,
                    GIT_IO_TIMEOUT,
                )
                .await?;
                return Ok(());
            }
        };

        // “所选一侧删除了文件”和“冲突已在外部解决”不能都按删除处理。
        let entries = self
            .run_git_raw_no_locks(
                Some(repo_path),
                &["--literal-pathspecs", "ls-files", "-u", "-z", "--", file_path],
                GIT_PROBE_TIMEOUT,
            )
            .await?;
        let entries = String::from_utf8_lossy(&entries);
        let stages: Vec<_> = entries
            .split('\0')
            .filter_map(|record| record.split_once('\t'))
            .filter_map(|(metadata, path)| (path == file_path).then_some(metadata))
            .collect();
        if stages.is_empty() {
            return Err(pick(
                self.locale.current(),
                "文件已不处于冲突状态，请刷新后重试",
                "File is no longer conflicted. Refresh and retry.",
            )
            .to_string());
        }
        if stages.iter().any(|metadata| metadata.ends_with(stage)) {
            self.run_git_raw(
                Some(repo_path),
                &["--literal-pathspecs", "checkout", side, "--", file_path],
                None,
                GIT_IO_TIMEOUT,
            )
            .await?;
            self.run_git_raw(
                Some(repo_path),
                &["--literal-pathspecs", "add", "--", file_path],
                None,
                GIT_IO_TIMEOUT,
            )
            .await?;
        } else {
            self.run_git_raw(
                Some(repo_path),
                &["--literal-pathspecs", "rm", "-f", "--", file_path],
                None,
                GIT_IO_TIMEOUT,
            )
            .await?;
        }

        Ok(())
    }

    /// 读取并结构化解析工作区冲突文件的上下文段与冲突块（含 diff3 base、二进制与超大文件保护）。
    pub async fn read_conflict_blocks(
        &self,
        repo_path: &Path,
        file_path: &str,
    ) -> Result<ConflictFileData, String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        let target = self.resolve_safe_repo_subpath(repo_path, file_path)?;
        let file_path_owned = file_path.to_string();

        tokio::task::spawn_blocking(move || {
            let Ok(meta) = std::fs::metadata(&target) else {
                return Ok(ConflictFileData::missing(&file_path_owned));
            };
            if !meta.is_file() {
                return Ok(ConflictFileData::missing(&file_path_owned));
            }
            let byte_size = meta.len() as usize;
            if byte_size > MAX_CONFLICT_FILE_BYTES {
                return Ok(ConflictFileData::too_large(&file_path_owned, byte_size));
            }
            let bytes = std::fs::read(&target).map_err(|err| match locale {
                AppLocale::ZhCn => format!("读取冲突文件失败: {err}"),
                AppLocale::En => format!("Failed to read conflict file: {err}"),
            })?;
            Ok(parse_conflict_content(&file_path_owned, &bytes))
        })
        .await
        .map_err(|err| match locale {
            AppLocale::ZhCn => format!("读取冲突文件任务异常: {err}"),
            AppLocale::En => format!("Conflict file read task failed: {err}"),
        })?
    }

    /// 安全写回裁决后的冲突文件文本（阻断路径穿越与残留冲突标记），可选立即暂存标记已解决。
    pub async fn write_resolved_file(
        &self,
        repo_path: &Path,
        file_path: &str,
        content: &str,
        stage_after: bool,
    ) -> Result<(), String> {
        let locale = self.locale.current();
        self.ensure_repo_dir(repo_path)?;
        self.check_file_restore_target(repo_path, file_path)?;
        let target_for_write = repo_path.join(file_path);

        if has_residual_conflict_markers(content) {
            return Err(pick(
                locale,
                "文件中仍包含未解决的冲突标记，请裁决全部冲突块后再保存",
                "File still contains unresolved conflict markers; resolve all blocks before saving",
            )
            .to_string());
        }

        let canonical_root = std::fs::canonicalize(repo_path).map_err(|err| match locale {
            AppLocale::ZhCn => format!("解析仓库路径失败: {err}"),
            AppLocale::En => format!("Failed to canonicalize repository path: {err}"),
        })?;
        let bytes = content.as_bytes().to_vec();
        tokio::task::spawn_blocking(move || {
            if target_for_write.is_symlink() {
                return Err(pick(
                    locale,
                    "无法将冲突裁决结果写入符号链接",
                    "Cannot write resolved contents through a symbolic link",
                )
                .to_string());
            }
            if let Some(parent) = target_for_write.parent() {
                if !parent.exists() {
                    return Err(pick(
                        locale,
                        "目标文件所在目录不存在",
                        "Parent directory does not exist",
                    )
                    .to_string());
                }
                let canonical_parent = std::fs::canonicalize(parent).map_err(|err| match locale {
                    AppLocale::ZhCn => format!("解析目标目录路径失败: {err}"),
                    AppLocale::En => format!("Failed to canonicalize parent directory: {err}"),
                })?;
                if !canonical_parent.starts_with(&canonical_root) {
                    return Err(pick(
                        locale,
                        "目标路径超出仓库根目录范围",
                        "Target path escapes repository root",
                    )
                    .to_string());
                }
            }
            std::fs::write(&target_for_write, &bytes).map_err(|err| match locale {
                AppLocale::ZhCn => format!("写回冲突裁决结果失败: {err}"),
                AppLocale::En => format!("Failed to write resolved file: {err}"),
            })
        })
        .await
        .map_err(|err| match locale {
            AppLocale::ZhCn => format!("写入冲突文件任务异常: {err}"),
            AppLocale::En => format!("Conflict file write task failed: {err}"),
        })??;

        if stage_after {
            self.run_git_raw(
                Some(repo_path),
                &["--literal-pathspecs", "add", "--", file_path],
                None,
                GIT_IO_TIMEOUT,
            )
            .await?;
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::git::branch::MergeStrategy;
    use crate::git::tests::init_temp_repo;
    use crate::i18n::LocaleState;

    #[test]
    fn parses_standard_two_way_conflicts_with_context() {
        let content = concat!(
            "line 1\n",
            "<<<<<<< HEAD\n",
            "const a = 1;\n",
            "const b = 2;\n",
            "=======\n",
            "const a = 10;\n",
            ">>>>>>> feat/branch\n",
            "line 8\n",
            "<<<<<<< HEAD\n",
            "=======\n",
            "only theirs\n",
            ">>>>>>> feat/branch\n",
        );

        let parsed = parse_conflict_content("src/demo.ts", content.as_bytes());
        assert!(parsed.exists);
        assert!(!parsed.is_binary);
        assert!(!parsed.too_large);
        assert!(parsed.has_conflict_markers);
        assert!(!parsed.has_malformed_markers);
        assert_eq!(parsed.conflict_count, 2);
        assert_eq!(parsed.total_lines, 12);
        assert_eq!(parsed.line_ending, "\n");
        assert!(parsed.trailing_newline);
        assert_eq!(parsed.ours_label.as_deref(), Some("HEAD"));
        assert_eq!(parsed.theirs_label.as_deref(), Some("feat/branch"));
        assert_eq!(parsed.segments.len(), 4);

        assert_eq!(
            parsed.segments[0],
            ConflictSegment::Context {
                start_line: 1,
                end_line: 1,
                lines: vec!["line 1".to_string()],
            }
        );
        assert_eq!(
            parsed.segments[1],
            ConflictSegment::Conflict {
                id: 1,
                start_line: 2,
                end_line: 7,
                ours_label: "HEAD".to_string(),
                base_label: None,
                theirs_label: "feat/branch".to_string(),
                ours_lines: vec!["const a = 1;".to_string(), "const b = 2;".to_string()],
                base_lines: None,
                theirs_lines: vec!["const a = 10;".to_string()],
            }
        );
        assert_eq!(
            parsed.segments[2],
            ConflictSegment::Context {
                start_line: 8,
                end_line: 8,
                lines: vec!["line 8".to_string()],
            }
        );
        assert_eq!(
            parsed.segments[3],
            ConflictSegment::Conflict {
                id: 2,
                start_line: 9,
                end_line: 12,
                ours_label: "HEAD".to_string(),
                base_label: None,
                theirs_label: "feat/branch".to_string(),
                ours_lines: Vec::new(),
                base_lines: None,
                theirs_lines: vec!["only theirs".to_string()],
            }
        );
    }

    #[test]
    fn parses_diff3_conflict_with_base_section_and_crlf() {
        let content = concat!(
            "<<<<<<< HEAD\r\n",
            "ours value\r\n",
            "||||||| merged common ancestors\r\n",
            "base value\r\n",
            "=======\r\n",
            "theirs value\r\n",
            ">>>>>>> topic\r\n",
        );

        let parsed = parse_conflict_content("a.txt", content.as_bytes());
        assert_eq!(parsed.conflict_count, 1);
        assert_eq!(parsed.line_ending, "\r\n");
        assert!(parsed.trailing_newline);
        assert!(!parsed.has_malformed_markers);
        assert_eq!(
            parsed.segments[0],
            ConflictSegment::Conflict {
                id: 1,
                start_line: 1,
                end_line: 7,
                ours_label: "HEAD".to_string(),
                base_label: Some("merged common ancestors".to_string()),
                theirs_label: "topic".to_string(),
                ours_lines: vec!["ours value".to_string()],
                base_lines: Some(vec!["base value".to_string()]),
                theirs_lines: vec!["theirs value".to_string()],
            }
        );
    }

    #[test]
    fn detects_clean_file_after_external_edit_without_false_positive_on_markdown() {
        let content = "Heading\n=======\n\nBody text\n";
        let parsed = parse_conflict_content("README.md", content.as_bytes());
        assert!(!parsed.has_conflict_markers);
        assert!(!parsed.has_malformed_markers);
        assert_eq!(parsed.conflict_count, 0);
        assert!(!has_residual_conflict_markers(content));
    }

    #[test]
    fn flags_unclosed_and_stray_markers_as_malformed() {
        let unclosed = "before\n<<<<<<< HEAD\nours only\n=======\nmissing end";
        let parsed = parse_conflict_content("broken.ts", unclosed.as_bytes());
        assert!(parsed.has_conflict_markers);
        assert!(parsed.has_malformed_markers);
        assert_eq!(parsed.conflict_count, 0);
        assert!(has_residual_conflict_markers(unclosed));

        let stray_end = "clean\n>>>>>>> branch\n";
        let parsed_stray = parse_conflict_content("broken2.ts", stray_end.as_bytes());
        assert!(parsed_stray.has_conflict_markers);
        assert!(parsed_stray.has_malformed_markers);
        assert!(has_residual_conflict_markers(stray_end));
    }

    #[test]
    fn guards_binary_and_too_large_files() {
        let bin = b"PNG\0\x01\x02";
        let parsed_bin = parse_conflict_content("logo.png", bin);
        assert!(parsed_bin.is_binary);
        assert!(!parsed_bin.too_large);
        assert_eq!(parsed_bin.conflict_count, 0);

        let huge = vec![b'a'; MAX_CONFLICT_FILE_BYTES + 1];
        let parsed_huge = parse_conflict_content("big.log", &huge);
        assert!(parsed_huge.too_large);
        assert!(!parsed_huge.is_binary);
        assert_eq!(parsed_huge.conflict_count, 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn working_file_operations_do_not_write_through_symlinks() {
        use std::os::unix::fs::symlink;

        let dir = init_temp_repo();
        let root = dir.path();
        let git = GitService::with_locale(Arc::new(LocaleState::new(AppLocale::En)));
        std::fs::write(root.join("other"), "keep").unwrap();
        symlink("other", root.join("link")).unwrap();
        git.stage_paths(root, &[]).await.unwrap();
        git.commit(root, "init").await.unwrap();
        assert!(git.write_resolved_file(root, "link", "resolved", true).await.is_err());
        assert_eq!(std::fs::read_to_string(root.join("other")).unwrap(), "keep");

        let outside = tempfile::tempdir().unwrap();
        let file = outside.path().join("file");
        std::fs::write(&file, "outside").unwrap();
        std::fs::remove_file(root.join("link")).unwrap();
        symlink(&file, root.join("link")).unwrap();
        git.discard_paths(root, &["link".into()], &[]).await.unwrap();
        assert_eq!(std::fs::read_link(root.join("link")).unwrap(), Path::new("other"));
        assert_eq!(std::fs::read_to_string(file).unwrap(), "outside");
    }

    #[tokio::test]
    async fn conflict_block_read_and_write_resolved_roundtrip() {
        let dir = init_temp_repo();
        let locale = Arc::new(LocaleState::new(AppLocale::ZhCn));
        let git = GitService::with_locale(locale);

        std::fs::write(dir.path().join("config.ts"), "export const A = 1\nexport const B = 2\n")
            .unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "init").await.unwrap();

        git.create_branch(dir.path(), "feat", None, true)
            .await
            .unwrap();
        std::fs::write(
            dir.path().join("config.ts"),
            "export const A = 20\nexport const B = 2\n",
        )
        .unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "feat change").await.unwrap();

        git.checkout_branch(dir.path(), "main").await.unwrap();
        std::fs::write(
            dir.path().join("config.ts"),
            "export const A = 10\nexport const B = 2\n",
        )
        .unwrap();
        git.stage_paths(dir.path(), &[]).await.unwrap();
        git.commit(dir.path(), "main change").await.unwrap();

        let merged = git
            .merge_target(dir.path(), "feat", MergeStrategy::Default, false)
            .await
            .unwrap();
        assert!(merged.has_conflicts);

        // 1. 路径穿越、.git 访问与指向仓库外的悬空符号链接必须被拒绝
        assert!(git
            .read_conflict_blocks(dir.path(), "../outside.txt")
            .await
            .is_err());
        assert!(git
            .read_conflict_blocks(dir.path(), ".git/config")
            .await
            .is_err());
        assert!(git
            .write_resolved_file(dir.path(), "../outside.txt", "ok\n", false)
            .await
            .is_err());

        #[cfg(unix)]
        {
            let outside_dir = tempfile::tempdir().unwrap();
            let outside_target = outside_dir.path().join("escaped.txt");
            let dangling_link = dir.path().join("dangling.ts");
            std::os::unix::fs::symlink(&outside_target, &dangling_link).unwrap();
            assert!(git
                .write_resolved_file(dir.path(), "dangling.ts", "escaped\n", false)
                .await
                .is_err());
            assert!(!outside_target.exists());
            std::fs::remove_file(&dangling_link).unwrap();
        }

        // 2. 结构化读取冲突块
        let parsed = git
            .read_conflict_blocks(dir.path(), "config.ts")
            .await
            .unwrap();
        assert!(parsed.exists);
        assert!(parsed.has_conflict_markers);
        assert!(!parsed.has_malformed_markers);
        assert_eq!(parsed.conflict_count, 1);

        // 3. 含残留冲突标记的文本必须拦截
        assert!(git
            .write_resolved_file(
                dir.path(),
                "config.ts",
                "<<<<<<< HEAD\nexport const A = 10\n=======\nexport const A = 20\n>>>>>>> feat\n",
                true,
            )
            .await
            .is_err());

        // 4. 写回净文本并自动暂存
        git.write_resolved_file(
            dir.path(),
            "config.ts",
            "export const A = 10\nexport const A2 = 20\nexport const B = 2\n",
            true,
        )
        .await
        .unwrap();

        let after_read = git
            .read_conflict_blocks(dir.path(), "config.ts")
            .await
            .unwrap();
        assert!(!after_read.has_conflict_markers);
        assert_eq!(after_read.conflict_count, 0);

        let st = git.status(dir.path()).await.unwrap();
        assert!(st.unstaged.iter().all(|f| f.status != "U"));
        assert!(st.staged.iter().any(|f| f.path == "config.ts"));
    }
}
