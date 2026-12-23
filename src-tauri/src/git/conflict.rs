use serde::Serialize;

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

#[cfg(test)]
mod tests {
    use super::*;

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
}
