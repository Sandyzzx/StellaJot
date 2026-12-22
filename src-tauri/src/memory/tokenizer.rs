use std::collections::HashMap;
use std::path::Path;

use crate::error::{ApiError, Result};

/// BERT/BGE 特殊 token 的默认编号（与 `BAAI/bge-small-zh-v1.5` 的 vocab.txt 一致）。
pub const PAD_TOKEN_ID: i64 = 0;
pub const UNK_TOKEN_ID: i64 = 100;
pub const CLS_TOKEN_ID: i64 = 101;
pub const SEP_TOKEN_ID: i64 = 102;
pub const MAX_SEQ_LEN: usize = 512;
pub const MAX_CONTENT_TOKENS: usize = MAX_SEQ_LEN - 2;

/// 一次编码得到的模型输入（均为 `i64`，长度上限 512）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenizedInput {
    pub input_ids: Vec<i64>,
    pub attention_mask: Vec<i64>,
    pub token_type_ids: Vec<i64>,
}

impl TokenizedInput {
    pub fn len(&self) -> usize {
        self.input_ids.len()
    }

    pub fn is_empty(&self) -> bool {
        self.input_ids.is_empty()
    }
}

/// 纯 Rust 实现的 BERT 中文 WordPiece 分词器，兼容 `BAAI/bge-small-zh-v1.5`
/// 的 `vocab.txt`（21,128 词表）：
/// - 清理控制字符、空白规范化；
/// - CJK 字符前后加空格拆成单字；
/// - ASCII 小写化、标点拆分；
/// - 贪婪最长匹配 `##` 子词；
/// - 输出 `[CLS] + 最多 510 token + [SEP]`。
#[derive(Debug, Clone)]
pub struct WordPieceTokenizer {
    vocab: HashMap<String, i64>,
    cls_id: i64,
    sep_id: i64,
    unk_id: i64,
}

impl WordPieceTokenizer {
    pub fn from_vocab_file(path: &Path) -> Result<Self> {
        let content = std::fs::read_to_string(path).map_err(|error| {
            ApiError::new(
                "MEMORY_PACK_INVALID",
                format!("无法读取词表 {}：{error}", path.display()),
            )
        })?;
        Self::from_vocab_str(&content)
    }

    pub fn from_vocab_str(content: &str) -> Result<Self> {
        let mut vocab = HashMap::new();
        for (index, raw_line) in content.split('\n').enumerate() {
            let token = raw_line.trim_end_matches('\r');
            if token.is_empty() {
                continue;
            }
            vocab.entry(token.to_string()).or_insert(index as i64);
        }
        if vocab.is_empty() {
            return Err(ApiError::new("MEMORY_PACK_INVALID", "词表为空或格式非法"));
        }
        let cls_id = vocab
            .get("[CLS]")
            .copied()
            .unwrap_or(CLS_TOKEN_ID);
        let sep_id = vocab
            .get("[SEP]")
            .copied()
            .unwrap_or(SEP_TOKEN_ID);
        let unk_id = vocab
            .get("[UNK]")
            .copied()
            .unwrap_or(UNK_TOKEN_ID);
        Ok(Self {
            vocab,
            cls_id,
            sep_id,
            unk_id,
        })
    }

    pub fn vocab_size(&self) -> usize {
        self.vocab.len()
    }

    pub fn token_id(&self, token: &str) -> Option<i64> {
        self.vocab.get(token).copied()
    }

    pub fn encode(&self, text: &str) -> TokenizedInput {
        let mut content_ids: Vec<i64> = Vec::new();
        for word in basic_tokenize(text) {
            self.wordpiece(&word, &mut content_ids);
            if content_ids.len() >= MAX_CONTENT_TOKENS {
                break;
            }
        }
        content_ids.truncate(MAX_CONTENT_TOKENS);
        let mut input_ids = Vec::with_capacity(content_ids.len() + 2);
        input_ids.push(self.cls_id);
        input_ids.extend(content_ids);
        input_ids.push(self.sep_id);
        let len = input_ids.len();
        TokenizedInput {
            input_ids,
            attention_mask: vec![1; len],
            token_type_ids: vec![0; len],
        }
    }

    fn wordpiece(&self, token: &str, out: &mut Vec<i64>) {
        let chars: Vec<char> = token.chars().collect();
        if chars.is_empty() {
            return;
        }
        if chars.len() > 100 {
            out.push(self.unk_id);
            return;
        }
        let mut start = 0usize;
        let mut pieces: Vec<i64> = Vec::new();
        while start < chars.len() {
            let mut end = chars.len();
            let mut matched: Option<i64> = None;
            while start < end {
                let piece: String = if start > 0 {
                    let mut prefixed = String::with_capacity(end - start + 2);
                    prefixed.push_str("##");
                    prefixed.extend(&chars[start..end]);
                    prefixed
                } else {
                    chars[start..end].iter().collect()
                };
                if let Some(id) = self.vocab.get(&piece) {
                    matched = Some(*id);
                    break;
                }
                end -= 1;
            }
            match matched {
                Some(id) => {
                    pieces.push(id);
                    start = end;
                }
                None => {
                    // 标准 BERT 行为：整个词无法完整切分时退化为单个 [UNK]。
                    out.push(self.unk_id);
                    return;
                }
            }
        }
        out.extend(pieces);
    }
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

fn is_punctuation(ch: char) -> bool {
    if ch.is_ascii_punctuation() {
        return true;
    }
    matches!(
        ch,
        '，' | '。'
            | '、'
            | '；'
            | '：'
            | '？'
            | '！'
            | '（'
            | '）'
            | '【'
            | '】'
            | '〔'
            | '〕'
            | '《'
            | '》'
            | '〈'
            | '〉'
            | '「'
            | '」'
            | '『'
            | '』'
            | '“'
            | '”'
            | '‘'
            | '’'
            | '…'
            | '—'
            | '–'
            | '·'
            | '～'
            | '－'
    ) || matches!(
        ch as u32,
        0x3000..=0x303F
            | 0xFF01..=0xFF0F
            | 0xFF1A..=0xFF20
            | 0xFF3B..=0xFF40
            | 0xFF5B..=0xFF65
            | 0x2000..=0x206F
    )
}

fn is_control(ch: char) -> bool {
    if matches!(ch, '\t' | '\n' | '\r') {
        return false;
    }
    if ch == '\u{FFFD}' || ch == '\u{0000}' || ch == '\u{200B}' || ch == '\u{FEFF}' {
        return true;
    }
    // 常见 C0/C1 控制字符与零宽字符。
    ch.is_control() || matches!(ch as u32, 0x200C..=0x200D | 0x2060..=0x2064)
}

fn is_combining_mark(ch: char) -> bool {
    matches!(ch as u32, 0x0300..=0x036F | 0x1AB0..=0x1AFF | 0x1DC0..=0x1DFF | 0x20D0..=0x20FF | 0xFE20..=0xFE2F)
}

/// BERT BasicTokenizer 的纯文本部分：清理 → 空白规范化 → CJK 拆字 →
/// 小写化/去重音 → 标点拆分。
fn basic_tokenize(text: &str) -> Vec<String> {
    let mut cleaned = String::with_capacity(text.len() + 16);
    let mut last_space = true;
    for ch in text.chars() {
        if is_control(ch) {
            continue;
        }
        let mapped = if ch.is_whitespace() { ' ' } else { ch };
        if mapped == ' ' {
            if !last_space {
                cleaned.push(' ');
                last_space = true;
            }
        } else if is_cjk(mapped) {
            if !last_space {
                cleaned.push(' ');
            }
            cleaned.push(mapped);
            cleaned.push(' ');
            last_space = true;
        } else {
            cleaned.push(mapped);
            last_space = false;
        }
    }
    let cleaned = cleaned.trim().to_string();
    if cleaned.is_empty() {
        return Vec::new();
    }

    let mut words = Vec::new();
    for segment in cleaned.split_whitespace() {
        let mut normalized = String::new();
        for ch in segment.chars() {
            if is_combining_mark(ch) {
                continue;
            }
            for lower in ch.to_lowercase() {
                normalized.push(lower);
            }
        }
        let mut current = String::new();
        for ch in normalized.chars() {
            if is_punctuation(ch) {
                if !current.is_empty() {
                    words.push(std::mem::take(&mut current));
                }
                words.push(ch.to_string());
            } else {
                current.push(ch);
            }
        }
        if !current.is_empty() {
            words.push(current);
        }
    }
    words
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_vocab() -> String {
        let mut lines: Vec<String> = (0..104).map(|i| format!("[unused{i}]")).collect();
        lines[0] = "[PAD]".into();
        lines[100] = "[UNK]".into();
        lines[101] = "[CLS]".into();
        lines[102] = "[SEP]".into();
        lines[103] = "[MASK]".into();
        let extra = [
            "星", "便", "签", "记", "录", "周", "四", "把", "高", "铁", "票", "和", "酒", "店",
            "发", "交", "给", "财", "务", "，", "。", "：", "？", "！", "（", "）", "-", "ht",
            "2026", "089", "8362", "b2", "365", "stella", "##jot", "re", "##port", "##ing",
            "中", "英", "混", "排", "合", "同", "编", "号", "报", "价", "单", "出", "差",
            "测", "试",
        ];
        for token in extra {
            lines.push(token.to_string());
        }
        lines.join("\n")
    }

    fn tokenizer() -> WordPieceTokenizer {
        WordPieceTokenizer::from_vocab_str(&test_vocab()).unwrap()
    }

    #[test]
    fn chinese_short_sentence_is_split_into_single_chars_with_special_tokens() {
        let tokenizer = tokenizer();
        let encoded = tokenizer.encode("周四把高铁票和酒店发票交给财务");
        assert_eq!(encoded.input_ids.first(), Some(&101));
        assert_eq!(encoded.input_ids.last(), Some(&102));
        // 15 个中文字符 + [CLS] + [SEP]
        assert_eq!(encoded.len(), 17);
        assert!(encoded.attention_mask.iter().all(|v| *v == 1));
        assert!(encoded.token_type_ids.iter().all(|v| *v == 0));
        let id_of = |token: &str| tokenizer.token_id(token).unwrap();
        assert_eq!(encoded.input_ids[1], id_of("周"));
        assert_eq!(encoded.input_ids[2], id_of("四"));
        assert_eq!(encoded.input_ids[3], id_of("把"));
        assert_eq!(encoded.input_ids[15], id_of("务"));
    }

    #[test]
    fn mixed_chinese_english_and_wordpiece_subwords_are_lowercased() {
        let tokenizer = tokenizer();
        let encoded = tokenizer.encode("StellaJot 星便签 reporting 报价单");
        let id_of = |token: &str| tokenizer.token_id(token).unwrap();
        let ids = &encoded.input_ids;
        assert_eq!(ids[1], id_of("stella"));
        assert_eq!(ids[2], id_of("##jot"));
        assert_eq!(ids[3], id_of("星"));
        assert_eq!(ids[4], id_of("便"));
        assert_eq!(ids[5], id_of("签"));
        assert!(ids.contains(&id_of("re")));
        assert!(ids.contains(&id_of("##port")));
        assert!(ids.contains(&id_of("##ing")));
        assert!(ids.contains(&id_of("报")));
        assert!(ids.contains(&id_of("价")));
        assert!(ids.contains(&id_of("单")));
    }

    #[test]
    fn contract_number_and_digits_are_split_on_punctuation() {
        let tokenizer = tokenizer();
        let encoded = tokenizer.encode("合同编号 HT-2026-089，取件码 8362，车位 B2-365");
        let id_of = |token: &str| tokenizer.token_id(token).unwrap();
        let ids = &encoded.input_ids;
        assert!(ids.windows(5).any(|window| window
            == [id_of("ht"), id_of("-"), id_of("2026"), id_of("-"), id_of("089")]));
        assert!(ids.contains(&id_of("8362")));
        assert!(ids.windows(3).any(|window| window == [id_of("b2"), id_of("-"), id_of("365")]));
        assert!(ids.contains(&id_of("，")));
    }

    #[test]
    fn punctuation_and_whitespace_are_normalized() {
        let tokenizer = tokenizer();
        let encoded = tokenizer.encode("  星便签，\t记 录！\r\n（测试）  ");
        let id_of = |token: &str| tokenizer.token_id(token).unwrap();
        let ids = &encoded.input_ids;
        assert!(ids.contains(&id_of("，")));
        assert!(ids.contains(&id_of("！")));
        assert!(ids.contains(&id_of("（")));
        assert!(ids.contains(&id_of("）")));
        assert!(ids.iter().all(|id| *id != UNK_TOKEN_ID));
    }

    #[test]
    fn overlong_text_is_truncated_to_512_tokens_with_cls_and_sep() {
        let tokenizer = tokenizer();
        let long = "星".repeat(900);
        let encoded = tokenizer.encode(&long);
        assert_eq!(encoded.len(), MAX_SEQ_LEN);
        assert_eq!(encoded.input_ids[0], 101);
        assert_eq!(encoded.input_ids[511], 102);
        assert_eq!(encoded.attention_mask.len(), 512);
        assert_eq!(encoded.token_type_ids.len(), 512);
        let id_of = |token: &str| tokenizer.token_id(token).unwrap();
        assert!(encoded.input_ids[1..511].iter().all(|id| *id == id_of("星")));
    }

    #[test]
    fn unknown_characters_fall_back_to_unk_token() {
        let tokenizer = tokenizer();
        let encoded = tokenizer.encode("星龘便签");
        let id_of = |token: &str| tokenizer.token_id(token).unwrap();
        assert_eq!(
            encoded.input_ids,
            vec![
                101,
                id_of("星"),
                UNK_TOKEN_ID,
                id_of("便"),
                id_of("签"),
                102
            ]
        );
    }

    #[test]
    fn partially_known_word_falls_back_to_single_unk() {
        let tokenizer = tokenizer();
        let encoded = tokenizer.encode("星stellaZZZ");
        let id_of = |token: &str| tokenizer.token_id(token).unwrap();
        assert_eq!(
            encoded.input_ids,
            vec![101, id_of("星"), UNK_TOKEN_ID, 102]
        );
    }

    #[test]
    fn empty_and_control_only_text_yields_cls_sep() {
        let tokenizer = tokenizer();
        let encoded = tokenizer.encode("\u{0000}\u{0007} \t\n");
        assert_eq!(encoded.input_ids, vec![101, 102]);
        assert_eq!(encoded.attention_mask, vec![1, 1]);
    }

    #[test]
    fn vocabulary_file_roundtrip_and_empty_vocab_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vocab.txt");
        std::fs::write(&path, test_vocab()).unwrap();
        let tokenizer = WordPieceTokenizer::from_vocab_file(&path).unwrap();
        assert_eq!(tokenizer.token_id("[CLS]"), Some(101));
        assert_eq!(tokenizer.token_id("[SEP]"), Some(102));
        assert_eq!(tokenizer.token_id("[UNK]"), Some(100));
        assert!(WordPieceTokenizer::from_vocab_str("\n\n").is_err());
    }
}
