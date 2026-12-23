//! 长文连续分段器（v0.2 §1.3）：
//! - 在模型 512 token 截断前，按真实词元单元与段落/句界连续切分；
//! - 默认每段最多 384 个正文 token，相邻重叠 48 个 token，首尾和中间全部覆盖；
//! - 每段记录原始文本的 UTF-8 字节左闭右开区间 `[start_byte, end_byte)`，并提供 UTF-16 转换供前端选区定位。

/// 当前分段索引策略版本号；变更切分参数或算法时递增，触发后台自动增量升级。
pub const CHUNK_STRATEGY_VERSION: i64 = 2;
pub const CHUNK_MAX_TOKENS: usize = 384;
pub const CHUNK_OVERLAP_TOKENS: usize = 48;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextChunk {
    pub chunk_index: i64,
    pub start_byte: usize,
    pub end_byte: usize,
    pub text: String,
}

#[derive(Debug, Clone, Copy)]
struct TokenSpan {
    start_byte: usize,
    end_byte: usize,
    /// 该单元之后是否是适合切分的段落/句子边界（权重越大越优先）。
    break_priority: u8,
}

fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x4E00..=0x9FFF
            | 0x3400..=0x4DBF
            | 0x20000..=0x2A6DF
            | 0x2A700..=0x2B73F
            | 0x2B740..=0x2B81F
            | 0x2B820..=0x2CEAF
            | 0xF900..=0xFAFF
            | 0x2F800..=0x2FA1F
    )
}

fn is_sentence_punct(ch: char) -> bool {
    matches!(ch, '。' | '！' | '？' | '；' | '.' | '!' | '?' | ';')
}

fn is_clause_punct(ch: char) -> bool {
    matches!(ch, '，' | '、' | '：' | ',' | ':')
}

/// 将原始文本扫描为带精确 UTF-8 字节区间的词元单元序列（不丢弃任何非空白字符）。
fn scan_token_spans(text: &str) -> Vec<TokenSpan> {
    let mut spans: Vec<TokenSpan> = Vec::new();
    let mut iter = text.char_indices().peekable();
    while let Some((start, ch)) = iter.next() {
        if ch.is_whitespace() {
            if ch == '\n' {
                if let Some(last) = spans.last_mut() {
                    let next_is_newline = matches!(iter.peek(), Some((_, '\n' | '\r')));
                    let prio = if next_is_newline { 4 } else { 3 };
                    if prio > last.break_priority {
                        last.break_priority = prio;
                    }
                }
            }
            continue;
        }
        let end = start + ch.len_utf8();
        if is_cjk(ch) {
            spans.push(TokenSpan {
                start_byte: start,
                end_byte: end,
                break_priority: 0,
            });
            continue;
        }
        if ch.is_ascii_alphanumeric() {
            let mut word_end = end;
            let mut chars = 1usize;
            while let Some(&(next_start, next_ch)) = iter.peek() {
                if next_ch.is_ascii_alphanumeric() {
                    // 估算 WordPiece 切分粒度：超长连续英文/数字按每 6 字符计作独立单元，避免单段超 512 token。
                    if chars >= 6 {
                        break;
                    }
                    word_end = next_start + next_ch.len_utf8();
                    chars += 1;
                    iter.next();
                } else {
                    break;
                }
            }
            spans.push(TokenSpan {
                start_byte: start,
                end_byte: word_end,
                break_priority: 0,
            });
            continue;
        }
        let prio = if is_sentence_punct(ch) {
            2
        } else if is_clause_punct(ch) {
            1
        } else {
            0
        };
        spans.push(TokenSpan {
            start_byte: start,
            end_byte: end,
            break_priority: prio,
        });
    }
    spans
}

/// 按默认策略（384 token / 重叠 48 token）连续切分文本。
pub fn chunk_text(text: &str) -> Vec<TextChunk> {
    chunk_text_with_limits(text, CHUNK_MAX_TOKENS, CHUNK_OVERLAP_TOKENS)
}

/// 按给定窗口大小与重叠 token 数连续切分文本；返回的所有 `[start_byte, end_byte)` 均为合法 UTF-8 字符边界。
pub fn chunk_text_with_limits(
    text: &str,
    max_tokens: usize,
    overlap_tokens: usize,
) -> Vec<TextChunk> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let max_tokens = max_tokens.max(1);
    let overlap_tokens = overlap_tokens.min(max_tokens.saturating_sub(1));
    let spans = scan_token_spans(text);
    if spans.is_empty() {
        return Vec::new();
    }
    if spans.len() <= max_tokens {
        let start_byte = spans[0].start_byte;
        let end_byte = spans[spans.len() - 1].end_byte;
        return vec![TextChunk {
            chunk_index: 0,
            start_byte,
            end_byte,
            text: text[start_byte..end_byte].to_string(),
        }];
    }

    let mut chunks = Vec::new();
    let mut start_idx = 0usize;
    let total = spans.len();
    let min_split_offset = (max_tokens * 3) / 4;

    while start_idx < total {
        let hard_end = (start_idx + max_tokens).min(total);
        let mut end_idx = hard_end;
        if hard_end < total {
            // 在窗口后 25% 内优先寻找段落/换行/句末边界，保证语义自然不断裂。
            let search_from = (start_idx + min_split_offset).min(hard_end);
            let mut best: Option<(u8, usize)> = None;
            for idx in search_from..hard_end {
                let prio = spans[idx].break_priority;
                if prio > 0 {
                    match best {
                        Some((best_prio, _)) if prio < best_prio => {}
                        _ => best = Some((prio, idx + 1)),
                    }
                }
            }
            if let Some((_, chosen)) = best {
                end_idx = chosen;
            }
        }

        let start_byte = spans[start_idx].start_byte;
        let end_byte = spans[end_idx - 1].end_byte;
        chunks.push(TextChunk {
            chunk_index: chunks.len() as i64,
            start_byte,
            end_byte,
            text: text[start_byte..end_byte].to_string(),
        });

        if end_idx >= total {
            break;
        }
        let next_start = end_idx.saturating_sub(overlap_tokens);
        start_idx = if next_start <= start_idx {
            end_idx
        } else {
            next_start
        };
    }

    chunks
}

/// 将原始文本的 UTF-8 字节左闭右开区间 `[start_byte, end_byte)` 转换为前端 textarea / DOM 使用的 UTF-16 索引区间。
pub fn utf8_byte_range_to_utf16(
    text: &str,
    start_byte: usize,
    end_byte: usize,
) -> (usize, usize) {
    let clamped_start = clamp_to_char_boundary(text, start_byte.min(text.len()));
    let clamped_end = clamp_to_char_boundary(text, end_byte.min(text.len())).max(clamped_start);
    let start_utf16 = text[..clamped_start].encode_utf16().count();
    let end_utf16 = start_utf16 + text[clamped_start..clamped_end].encode_utf16().count();
    (start_utf16, end_utf16)
}

fn clamp_to_char_boundary(text: &str, mut byte_idx: usize) -> usize {
    if byte_idx >= text.len() {
        return text.len();
    }
    while byte_idx > 0 && !text.is_char_boundary(byte_idx) {
        byte_idx -= 1;
    }
    byte_idx
}

/// 计算多个段向量的 L2 归一化均值向量（用于向后兼容单向量关联/聚类入口）。
pub fn mean_normalize_embeddings(vectors: &[Vec<f32>], dim: usize) -> Option<Vec<f32>> {
    if vectors.is_empty() || dim == 0 {
        return None;
    }
    let mut sum = vec![0.0f32; dim];
    for vec in vectors {
        if vec.len() != dim {
            return None;
        }
        for (dst, &val) in sum.iter_mut().zip(vec.iter()) {
            if !val.is_finite() {
                return None;
            }
            *dst += val;
        }
    }
    let norm = sum.iter().map(|v| v * v).sum::<f32>().sqrt();
    if !norm.is_finite() || norm <= 1e-12 {
        return None;
    }
    for v in &mut sum {
        *v /= norm;
    }
    Some(sum)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_text_stays_single_chunk() {
        let text = "周五前请老王确认报价单，税率暂按 6%。";
        let chunks = chunk_text(text);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].chunk_index, 0);
        assert_eq!(&text[chunks[0].start_byte..chunks[0].end_byte], text);
    }

    #[test]
    fn long_text_covers_head_middle_and_tail_continuously_with_overlap() {
        let mut text = String::new();
        text.push_str("开头事实：财务报销审批由张经理负责。\n\n");
        for i in 0..45 {
            text.push_str(&format!("常规讨论段落编号{i}，记录季度例会例行同步内容与背景说明。"));
        }
        text.push_str("\n\n中间关键决定：新人带教导师制度下月起由李工牵头落实。\n\n");
        for i in 0..45 {
            text.push_str(&format!("补充背景信息段落编号{i}，用于拉长正文跨越多段窗口边界。"));
        }
        text.push_str("\n\n尾部结论：年度架构评审会议定于下周三下午举行。");

        let chunks = chunk_text(&text);
        assert!(chunks.len() >= 4, "应跨越至少 4 个连续分段，实际 {}", chunks.len());
        assert!(chunks.first().unwrap().text.contains("开头事实"));
        assert!(chunks.iter().any(|c| c.text.contains("新人带教导师制度")));
        assert!(chunks.last().unwrap().text.contains("尾部结论"));

        // 相邻分段必须重叠且字节区间严格合法
        for window in chunks.windows(2) {
            assert!(window[0].end_byte > window[1].start_byte, "相邻分段应存在重叠");
            assert!(text.is_char_boundary(window[0].start_byte));
            assert!(text.is_char_boundary(window[0].end_byte));
            assert!(text.is_char_boundary(window[1].start_byte));
            assert!(text.is_char_boundary(window[1].end_byte));
        }
    }

    #[test]
    fn ultra_long_unpunctuated_sentence_is_fully_covered() {
        let text = "甲".repeat(900);
        let chunks = chunk_text(&text);
        assert!(chunks.len() >= 3);
        assert_eq!(chunks.first().unwrap().start_byte, 0);
        assert_eq!(chunks.last().unwrap().end_byte, text.len());
    }

    #[test]
    fn utf8_to_utf16_handles_cjk_emoji_and_newlines() {
        let text = "中文🙂\r\n测试目标段落";
        let target = "目标";
        let start_byte = text.find(target).unwrap();
        let end_byte = start_byte + target.len();
        let (s16, e16) = utf8_byte_range_to_utf16(text, start_byte, end_byte);
        // "中文" (2) + "🙂" (2 UTF-16 code units) + "\r\n" (2) + "测试" (2) = 8
        assert_eq!((s16, e16), (8, 10));
    }
}
