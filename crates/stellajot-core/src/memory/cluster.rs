//! 第三阶段（三 · 自然关联）：本地主题聚类与事项时间线。
//!
//! 纯本地只读聚合：每次按当前有效向量实时计算，随时可重建；
//! 绝不修改原件、自动合并记录或创建永久分类。用户的改名/隐藏选择保存在
//! `memory_topic_overrides`，忽略记录对保存在 `memory_feedback`，两者都会进入备份。

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, Result};
use crate::memory::hybrid::cosine_similarity;
use crate::memory::related::{
    first_line, is_pair_dismissed, load_dismissed_pairs, load_live_vector_records,
    read_memory_switches, truncate_chars, LiveVectorRecord, PairKey, RecordKey,
};
use crate::memory::MemoryService;
use crate::storage::models::DomainEvent;
use crate::storage::Database;
use crate::util::sha256_hex;

/// 簇内至少存在一条相似度达到此阈值的连边。
pub const CLUSTER_THRESHOLD: f32 = 0.62;
/// 两个簇之间的平均链接相似度达到此阈值才允许合并。
pub const CLUSTER_AVG_LINK_THRESHOLD: f32 = 0.58;

const CLUSTER_DEFAULT_LIMIT: i64 = 20;
const CLUSTER_MAX_LIMIT: i64 = 50;
const CLUSTER_CANDIDATE_LIMIT: i64 = 500;

/// 事项时间线条目（按日期升序展示）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryTimelineEntry {
    pub source_kind: String,
    pub source_id: String,
    pub note_id: Option<String>,
    pub title: String,
    pub snippet: String,
    pub date: Option<String>,
    pub created_at: i64,
    /// 待办状态（`open` / `done` / `archived`）；便签与附件为空。
    pub status: Option<String>,
}

/// 一个本地聚合主题（仅包含至少两条不同逻辑记录，无中心主题的碎片保持独立）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryCluster {
    pub cluster_key: String,
    pub title: String,
    pub record_count: i64,
    pub todo_count: i64,
    pub first_date: Option<String>,
    pub latest_date: Option<String>,
    pub latest_updated_at: i64,
    pub timeline: Vec<MemoryTimelineEntry>,
}

/// 主题脉络响应；关闭推荐或未安装增强包时 `enabled=false, clusters=[], mutedCount=0`。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryClustersResponse {
    pub enabled: bool,
    pub clusters: Vec<MemoryCluster>,
    pub muted_count: i64,
}

fn date_asc_cmp(left: &Option<String>, right: &Option<String>) -> Ordering {
    match (left, right) {
        (Some(left), Some(right)) => left.cmp(right),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

fn date_desc_cmp(left: &Option<String>, right: &Option<String>) -> Ordering {
    match (left, right) {
        (Some(left), Some(right)) => right.cmp(left),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

fn logical_owner(record: &LiveVectorRecord) -> RecordKey {
    match &record.note_id {
        Some(note_id) if !note_id.trim().is_empty() => ("note".to_string(), note_id.clone()),
        _ => (record.source_kind.clone(), record.source_id.clone()),
    }
}

const AUTO_TITLE_FALLBACK_MAX_CHARS: usize = 18;
const AUTO_TITLE_COMPOSED_MAX_CHARS: usize = 14;

/// 高频口语/连接/时间停用词；按长度降序处理，避免拆坏有意义的复合词。
const CJK_STOP_WORDS: &[&str] = &[
    "今天", "明天", "后天", "昨天", "今晚", "明早", "上午", "下午", "中午", "晚上", "凌晨",
    "待会", "一会", "现在", "之前", "之后", "以后", "以前", "时候", "尽快", "别忘了", "别忘",
    "记得", "需要", "关于", "一下", "已经", "准备", "目前", "测试", "检查", "确认", "安排",
    "处理", "完成", "整理", "提交", "记录", "看看", "一些", "一个", "这个", "那个", "我们",
    "大家", "可以", "应该", "必须", "不要", "没有", "以及", "还有", "然后", "所以", "因为",
    "如果", "但是", "或者", "并且", "而且", "就是", "还是", "只是", "不过", "不是", "这里",
    "那里", "部分", "相关", "进行", "通过", "使用", "对应", "主要", "其他", "其中", "包括",
    "等等", "左右", "大概", "可能", "应该", "务必", "及时", "顺便", "另外", "同时", "此外",
    "我们", "你好", "谢谢", "麻烦", "的", "了", "着", "过", "和", "与", "及", "并", "把",
    "被", "将", "让", "再", "也", "都", "就", "很", "更", "最", "又", "还", "才", "只", "不",
    "没", "请", "先", "但", "或", "而", "则", "即",
];

const EN_STOP_WORDS: &[&str] = &[
    "the", "and", "for", "to", "of", "in", "on", "at", "with", "is", "are", "be", "we", "you",
    "it", "this", "that", "from", "by", "or", "an", "as", "not", "no", "ok", "test", "todo",
    "png", "jpg", "jpeg", "webp", "gif", "pdf", "http", "https", "www", "com", "cn",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PhraseKind {
    Entity,
    Mixed,
    Cjk,
}

#[derive(Debug, Clone)]
struct PhraseStat {
    text: String,
    kind: PhraseKind,
    owners: HashSet<RecordKey>,
    hits: u32,
    whole_hits: u32,
}

impl PhraseStat {
    fn owner_df(&self) -> usize {
        self.owners.len()
    }

    fn char_len(&self) -> usize {
        self.text.chars().filter(|c| !c.is_whitespace()).count()
    }

    fn score(&self) -> f64 {
        let df = self.owner_df() as f64;
        let (kind_mult, len_mult) = match self.kind {
            PhraseKind::Entity => {
                let len = self.char_len();
                (1.8, if len <= 4 { 1.15 } else { 1.05 })
            }
            PhraseKind::Mixed => (1.55, 1.15),
            PhraseKind::Cjk => {
                let len = self.char_len();
                let mult = match len {
                    0 | 1 => 0.0,
                    2 => 1.0,
                    3 => 1.25,
                    4 => 1.45,
                    5 => 1.35,
                    6 => 1.25,
                    _ => 0.9,
                };
                (1.0, mult)
            }
        };
        df * kind_mult * len_mult
            + if self.whole_hits > 0 { 0.7 } else { 0.0 }
            + (self.hits.min(50) as f64) * 0.002
    }
}

fn is_cjk_char(ch: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&ch)
}

fn is_clause_boundary(ch: char) -> bool {
    matches!(
        ch,
        '，' | ',' | '。' | '.' | ';' | '；' | '!' | '！' | '?' | '？' | '、' | '|' | '｜'
            | ':' | '：' | '(' | '（' | ')' | '）' | '[' | '【' | ']' | '】' | '《' | '》'
            | '<' | '>' | '“' | '”' | '‘' | '’' | '"' | '\'' | '\n' | '\r' | '\t' | '\u{3000}'
            | '/' | '\\' | '—' | '–' | '~' | '`'
    )
}

/// 去掉 URL 链接，避免域名/路径噪声进入主题标题。
fn strip_urls(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < chars.len() {
        let rest: String = chars[i..].iter().take(8).collect();
        let lower = rest.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("www.") {
            while i < chars.len() {
                let ch = chars[i];
                if ch.is_whitespace() || is_cjk_char(ch) || matches!(ch, '，' | '。' | '；' | '）' | ')' | ']' | '】') {
                    break;
                }
                i += 1;
            }
            out.push(' ');
            continue;
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn consume_digits(chars: &[char], start: usize, min: usize, max: usize) -> Option<usize> {
    let mut end = start;
    while end < chars.len() && end - start < max && chars[end].is_ascii_digit() {
        end += 1;
    }
    if end - start >= min {
        Some(end)
    } else {
        None
    }
}

/// 去掉日期/时间前缀（2026-12-22、12月21日、下午3点、15:30 等）、Markdown 符号与项目符号。
fn strip_datetime_and_markdown(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        // Markdown 强调/标题/引用与列表符号
        if matches!(ch, '#' | '*' | '`' | '>' | '•') {
            out.push(' ');
            i += 1;
            continue;
        }
        if ch == '-' && (i + 1 >= chars.len() || chars[i + 1].is_whitespace()) {
            out.push(' ');
            i += 1;
            continue;
        }
        if ch.is_ascii_digit() {
            // YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD / YYYY年MM月DD日
            if let Some(y_end) = consume_digits(&chars, i, 4, 4) {
                if y_end < chars.len() && matches!(chars[y_end], '-' | '/' | '.' | '年') {
                    let sep = chars[y_end];
                    if sep == '年' {
                        if let Some(m_end) = consume_digits(&chars, y_end + 1, 1, 2) {
                            if m_end < chars.len() && chars[m_end] == '月' {
                                if let Some(d_end) = consume_digits(&chars, m_end + 1, 1, 2) {
                                    let mut end = d_end;
                                    if end < chars.len() && matches!(chars[end], '日' | '号') {
                                        end += 1;
                                    }
                                    out.push(' ');
                                    i = end;
                                    continue;
                                }
                            }
                        }
                    } else {
                        if let Some(m_end) = consume_digits(&chars, y_end + 1, 1, 2) {
                            if m_end < chars.len() && chars[m_end] == sep {
                                if let Some(d_end) = consume_digits(&chars, m_end + 1, 1, 2) {
                                    out.push(' ');
                                    i = d_end;
                                    continue;
                                }
                            }
                        }
                    }
                }
            }
            // MM月DD日
            if let Some(m_end) = consume_digits(&chars, i, 1, 2) {
                if m_end < chars.len() && chars[m_end] == '月' {
                    if let Some(d_end) = consume_digits(&chars, m_end + 1, 1, 2) {
                        let mut end = d_end;
                        if end < chars.len() && matches!(chars[end], '日' | '号') {
                            end += 1;
                        }
                        out.push(' ');
                        i = end;
                        continue;
                    }
                }
                // HH:MM / HH：MM
                if m_end < chars.len() && matches!(chars[m_end], ':' | '：') {
                    if let Some(min_end) = consume_digits(&chars, m_end + 1, 2, 2) {
                        out.push(' ');
                        i = min_end;
                        continue;
                    }
                }
                // 3点 / 3点半 / 3点20分 / 3时
                if m_end < chars.len() && matches!(chars[m_end], '点' | '时') {
                    let mut end = m_end + 1;
                    if end < chars.len() && chars[end] == '半' {
                        end += 1;
                    } else if let Some(min_end) = consume_digits(&chars, end, 1, 2) {
                        end = min_end;
                        if end < chars.len() && chars[end] == '分' {
                            end += 1;
                        }
                    }
                    out.push(' ');
                    i = end;
                    continue;
                }
            }
        }
        out.push(ch);
        i += 1;
    }
    out
}

fn clean_text_for_candidates(text: &str) -> String {
    let without_urls = strip_urls(text);
    strip_datetime_and_markdown(&without_urls)
}

/// 按停用词切分 CJK 串（最长优先匹配），返回仍有意义的连续片段。
fn split_cjk_fragments(run: &str) -> Vec<String> {
    let mut words: Vec<&str> = CJK_STOP_WORDS.to_vec();
    words.sort_by(|a, b| b.chars().count().cmp(&a.chars().count()).then_with(|| a.cmp(b)));
    let chars: Vec<char> = run.chars().collect();
    let mut fragments = Vec::new();
    let mut current = String::new();
    let mut i = 0usize;
    while i < chars.len() {
        let mut matched = 0usize;
        for word in &words {
            let wlen = word.chars().count();
            if wlen == 0 || i + wlen > chars.len() {
                continue;
            }
            let candidate: String = chars[i..i + wlen].iter().collect();
            if candidate == *word {
                matched = wlen;
                break;
            }
        }
        if matched > 0 {
            if current.chars().count() >= 2 {
                fragments.push(std::mem::take(&mut current));
            } else {
                current.clear();
            }
            i += matched;
            continue;
        }
        current.push(chars[i]);
        i += 1;
    }
    if current.chars().count() >= 2 {
        fragments.push(current);
    }
    fragments
}

fn normalize_entity_token(token: &str) -> Option<String> {
    let trimmed = token.trim_matches(|c: char| !c.is_alphanumeric() && c != '+' && c != '#');
    if trimmed.chars().count() < 2 || trimmed.chars().count() > 12 {
        return None;
    }
    if trimmed.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if EN_STOP_WORDS.contains(&lower.as_str()) {
        return None;
    }
    let has_upper = trimmed.chars().any(|c| c.is_ascii_uppercase());
    let has_lower = trimmed.chars().any(|c| c.is_ascii_lowercase());
    if !has_lower {
        // 纯大写缩写或含数字（MCP / OCR / CI / BGE / API / K8S）
        return Some(trimmed.to_string());
    }
    if has_upper {
        // CamelCase 产品/项目名
        return Some(trimmed.to_string());
    }
    let len = trimmed.chars().count();
    if len >= 4 {
        return Some(trimmed.to_string());
    }
    if len <= 4 {
        return Some(trimmed.to_ascii_uppercase());
    }
    None
}

#[derive(Debug)]
enum TextToken {
    Ascii(String),
    Cjk(String),
}

fn tokenize_clause(clause: &str) -> Vec<TextToken> {
    let chars: Vec<char> = clause.chars().collect();
    let mut tokens = Vec::new();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_ascii_alphanumeric() {
            let start = i;
            while i < chars.len() {
                let c = chars[i];
                if c.is_ascii_alphanumeric() || matches!(c, '+' | '#' | '_' | '-' | '.') {
                    i += 1;
                } else {
                    break;
                }
            }
            let token: String = chars[start..i].iter().collect();
            tokens.push(TextToken::Ascii(token));
            continue;
        }
        if is_cjk_char(ch) {
            let start = i;
            while i < chars.len() && is_cjk_char(chars[i]) {
                i += 1;
            }
            let token: String = chars[start..i].iter().collect();
            tokens.push(TextToken::Cjk(token));
            continue;
        }
        i += 1;
    }
    tokens
}

fn record_title_text(record: &LiveVectorRecord) -> String {
    let title_line = first_line(&record.raw_title);
    let body = record.raw_text.trim();
    let body_head: String = body.chars().take(240).collect();
    if title_line.is_empty() {
        body_head
    } else if body_head.is_empty() || body_head == title_line {
        title_line
    } else if body_head.contains(&title_line) {
        body_head
    } else {
        format!("{title_line}。{body_head}")
    }
}

fn add_candidate(
    stats: &mut HashMap<String, PhraseStat>,
    owner: &RecordKey,
    text: &str,
    kind: PhraseKind,
    whole: bool,
) {
    let display = text.trim();
    if display.is_empty() {
        return;
    }
    let key = display.to_ascii_lowercase();
    let entry = stats.entry(key).or_insert_with(|| PhraseStat {
        text: display.to_string(),
        kind,
        owners: HashSet::new(),
        hits: 0,
        whole_hits: 0,
    });
    // 同一短语若既是实体名又被整体命中，保留更强的类型
    if entry.kind != kind && kind == PhraseKind::Mixed {
        entry.kind = kind;
    }
    entry.owners.insert(owner.clone());
    entry.hits += 1;
    if whole {
        entry.whole_hits += 1;
    }
}

fn collect_phrase_stats(records: &[LiveVectorRecord], members: &[usize]) -> HashMap<String, PhraseStat> {
    let mut stats: HashMap<String, PhraseStat> = HashMap::new();
    for &index in members {
        let record = &records[index];
        let owner = logical_owner(record);
        let cleaned = clean_text_for_candidates(&record_title_text(record));
        for clause in cleaned.split(is_clause_boundary) {
            let tokens = tokenize_clause(clause);
            let mut ti = 0usize;
            while ti < tokens.len() {
                match &tokens[ti] {
                    TextToken::Ascii(raw) => {
                        if let Some(entity) = normalize_entity_token(raw) {
                            add_candidate(&mut stats, &owner, &entity, PhraseKind::Entity, true);
                            // 英文缩写 + 紧邻中文短语形成「MCP 接入」类焦点词
                            if let Some(TextToken::Cjk(next_run)) = tokens.get(ti + 1) {
                                let fragments = split_cjk_fragments(next_run);
                                if let Some(first) = fragments.first() {
                                    let chars: Vec<char> = first.chars().collect();
                                    let max_prefix = 4.min(chars.len());
                                    if max_prefix >= 2 {
                                        for len in 2..=max_prefix {
                                            let prefix: String = chars[..len].iter().collect();
                                            let mixed = format!("{entity} {prefix}");
                                            add_candidate(
                                                &mut stats,
                                                &owner,
                                                &mixed,
                                                PhraseKind::Mixed,
                                                len == chars.len(),
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                    TextToken::Cjk(run) => {
                        for fragment in split_cjk_fragments(run) {
                            let chars: Vec<char> = fragment.chars().collect();
                            let max_len = 6.min(chars.len());
                            for len in 2..=max_len {
                                for start in 0..=(chars.len() - len) {
                                    let gram: String = chars[start..start + len].iter().collect();
                                    let whole = len == chars.len();
                                    add_candidate(&mut stats, &owner, &gram, PhraseKind::Cjk, whole);
                                }
                            }
                        }
                    }
                }
                ti += 1;
            }
        }
    }
    stats
}

fn cjk_chars(text: &str) -> HashSet<char> {
    text.chars().filter(|c| is_cjk_char(*c)).collect()
}

fn phrases_overlap(a: &PhraseStat, b: &PhraseStat) -> bool {
    let al = a.text.to_ascii_lowercase();
    let bl = b.text.to_ascii_lowercase();
    if al == bl || al.contains(&bl) || bl.contains(&al) {
        return true;
    }
    match (a.kind, b.kind) {
        (PhraseKind::Entity, PhraseKind::Mixed) | (PhraseKind::Mixed, PhraseKind::Entity) => {
            // 实体缩写已包含在混合短语中（MCP 与 MCP 接入）
            al.split_whitespace().any(|part| bl.split_whitespace().any(|other| part == other))
                || bl.contains(&al)
                || al.contains(&bl)
        }
        (PhraseKind::Cjk, PhraseKind::Cjk) => {
            let ac = cjk_chars(&a.text);
            let bc = cjk_chars(&b.text);
            !ac.is_disjoint(&bc)
        }
        (PhraseKind::Mixed, PhraseKind::Cjk) | (PhraseKind::Cjk, PhraseKind::Mixed) => {
            let mixed = if a.kind == PhraseKind::Mixed { &a.text } else { &b.text };
            let cjk = if a.kind == PhraseKind::Cjk { &a.text } else { &b.text };
            mixed.contains(cjk.as_str())
        }
        _ => false,
    }
}

fn clean_fallback_text(raw: &str) -> String {
    let cleaned = clean_text_for_candidates(raw);
    cleaned
        .split(is_clause_boundary)
        .map(|clause| {
            let mut out = String::new();
            for part in clause.split_whitespace() {
                let lowered = part.to_ascii_lowercase();
                if EN_STOP_WORDS.contains(&lowered.as_str()) {
                    continue;
                }
                if !out.is_empty() {
                    out.push(' ');
                }
                out.push_str(part);
            }
            // 去掉 CJK 停用词（保留英文实体与数字含义）
            let chars: Vec<char> = out.chars().collect();
            let mut words: Vec<&str> = CJK_STOP_WORDS.to_vec();
            words.sort_by(|a, b| b.chars().count().cmp(&a.chars().count()));
            let mut result = String::new();
            let mut i = 0usize;
            while i < chars.len() {
                let mut matched = 0usize;
                for word in &words {
                    let wlen = word.chars().count();
                    if wlen == 0 || i + wlen > chars.len() {
                        continue;
                    }
                    let candidate: String = chars[i..i + wlen].iter().collect();
                    if candidate == *word {
                        matched = wlen;
                        break;
                    }
                }
                if matched > 0 {
                    i += matched;
                    continue;
                }
                result.push(chars[i]);
                i += 1;
            }
            result
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .trim_matches(|c: char| c.is_whitespace() || is_clause_boundary(c) || matches!(c, '-' | '*' | '#'))
                .to_string()
        })
        .find(|clause| clause.chars().filter(|c| !c.is_whitespace()).count() >= 2)
        .unwrap_or_default()
}

fn fallback_title(representative: &LiveVectorRecord) -> String {
    let source = if !first_line(&representative.raw_title).is_empty() {
        first_line(&representative.raw_title)
    } else if !first_line(&representative.raw_text).is_empty() {
        first_line(&representative.raw_text)
    } else if !representative.title.trim().is_empty() {
        representative.title.trim().to_string()
    } else {
        String::new()
    };
    if source.is_empty() {
        return "相关记录".to_string();
    }
    let cleaned = clean_fallback_text(&source);
    if cleaned.trim().is_empty() {
        return "相关记录".to_string();
    }
    let title = truncate_chars(cleaned.trim(), AUTO_TITLE_FALLBACK_MAX_CHARS);
    if title.trim().is_empty() {
        "相关记录".to_string()
    } else {
        title
    }
}

/// 离线多级主题标题提炼：逻辑记录去重计权 → 跨 ≥2 条独立记录清理共现短语 → 组合「主体 · 焦点」或单主题词；
/// 无可靠共现时回退到代表记录清洗后的第一个完整短分句。
fn extract_cluster_title(
    records: &[LiveVectorRecord],
    members: &[usize],
    representative: usize,
) -> String {
    let stats = collect_phrase_stats(records, members);
    let mut candidates: Vec<PhraseStat> = stats
        .values()
        .filter(|stat| stat.owner_df() >= 2 && stat.char_len() >= 2)
        .cloned()
        .collect();
    // 若独立英文实体已被同频混合短语（MCP → MCP 接入）吸收，不再单独竞争标题。
    let mixed_texts: Vec<String> = candidates
        .iter()
        .filter(|stat| stat.kind == PhraseKind::Mixed)
        .map(|stat| stat.text.to_ascii_lowercase())
        .collect();
    candidates.retain(|stat| {
        if stat.kind != PhraseKind::Entity {
            return true;
        }
        let lower = stat.text.to_ascii_lowercase();
        !mixed_texts.iter().any(|mixed| {
            mixed
                .split_whitespace()
                .next()
                .map(|first| first == lower)
                .unwrap_or(false)
        })
    });
    candidates.sort_by(|a, b| {
        b.score()
            .total_cmp(&a.score())
            .then_with(|| b.owner_df().cmp(&a.owner_df()))
            .then_with(|| a.text.cmp(&b.text))
    });

    if let Some(top) = candidates.first() {
        let top_is_cjk = top.kind == PhraseKind::Cjk;
        let subject: PhraseStat = if top_is_cjk {
            top.clone()
        } else if let Some(cjk_subject) = candidates.iter().find(|stat| {
            stat.kind == PhraseKind::Cjk
                && (2..=4).contains(&stat.char_len())
                && !phrases_overlap(stat, top)
        }) {
            // 英文缩写/混合焦点配中文主体（星便签 · MCP 接入）
            let focus = top.clone();
            let composed = format!("{} · {}", cjk_subject.text, focus.text);
            if composed.chars().count() <= AUTO_TITLE_COMPOSED_MAX_CHARS
                && composed.chars().count() >= 2
            {
                return composed;
            }
            cjk_subject.clone()
        } else {
            top.clone()
        };

        let focus = candidates.iter().find(|stat| {
            stat.text != subject.text
                && !phrases_overlap(stat, &subject)
                && (stat.kind != PhraseKind::Cjk || (2..=6).contains(&stat.char_len()))
        });
        if let Some(focus) = focus {
            let composed = format!("{} · {}", subject.text, focus.text);
            let len = composed.chars().count();
            if len >= 2 && len <= AUTO_TITLE_COMPOSED_MAX_CHARS {
                return composed;
            }
        }
        let single = subject.text.trim();
        if !single.is_empty() {
            return truncate_chars(single, AUTO_TITLE_FALLBACK_MAX_CHARS);
        }
    }
    fallback_title(&records[representative])
}

fn auto_title(
    records: &[LiveVectorRecord],
    members: &[usize],
    representative: usize,
) -> String {
    extract_cluster_title(records, members, representative)
}

fn centrality(members: &[usize], index: usize, sim: &[Vec<f32>]) -> f32 {
    members
        .iter()
        .filter(|&&other| other != index)
        .map(|&other| sim[index][other].max(0.0))
        .sum()
}

fn representative_index(
    members: &[usize],
    records: &[LiveVectorRecord],
    sim: &[Vec<f32>],
) -> usize {
    let mut best = members[0];
    let mut best_score = f32::NEG_INFINITY;
    for &index in members {
        let score = centrality(members, index, sim);
        let replace = match score.total_cmp(&best_score) {
            Ordering::Greater => true,
            Ordering::Equal => {
                let current_key = (&records[index].source_kind, &records[index].source_id);
                let best_key = (&records[best].source_kind, &records[best].source_id);
                current_key < best_key
            }
            Ordering::Less => false,
        };
        if replace {
            best = index;
            best_score = score;
        }
    }
    best
}

fn deterministic_cluster_key(
    members: &[usize],
    records: &[LiveVectorRecord],
    sim: &[Vec<f32>],
) -> String {
    let mut core: Vec<(f32, String)> = members
        .iter()
        .map(|&index| {
            let record = &records[index];
            (
                centrality(members, index, sim),
                format!("{}:{}", record.source_kind, record.source_id),
            )
        })
        .collect();
    core.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    core.truncate(5);
    let mut ids: Vec<String> = core.into_iter().map(|(_, key)| key).collect();
    ids.sort();
    let digest = sha256_hex(ids.join("|").as_bytes());
    format!("topic-{}", &digest[..16])
}

struct BuiltCluster {
    cluster_key: String,
    auto_title: String,
    record_count: i64,
    todo_count: i64,
    first_date: Option<String>,
    latest_date: Option<String>,
    latest_updated_at: i64,
    timeline: Vec<MemoryTimelineEntry>,
}

/// v0.4.0 时间窗口衰减：14 天内保持全权重，超过 14 天平滑衰减至 0.86，避免跨年度同名周期（如去年与今年报销）串台。
fn time_decay_factor(ts_a: i64, ts_b: i64) -> f32 {
    const MIN_REAL_UTC_MS: i64 = 1_000_000_000_000;
    if ts_a < MIN_REAL_UTC_MS || ts_b < MIN_REAL_UTC_MS {
        return 1.0;
    }
    let delta_days = ((ts_a - ts_b).abs() as f32) / 86_400_000.0;
    if delta_days <= 14.0 {
        1.0
    } else if delta_days >= 90.0 {
        0.86
    } else {
        1.0 - ((delta_days - 14.0) / 76.0) * 0.14
    }
}

fn agglomerate(records: &[LiveVectorRecord], dismissed: &HashSet<PairKey>) -> Vec<BuiltCluster> {
    let n = records.len();
    if n < 2 {
        return Vec::new();
    }
    let mut sim = vec![vec![-2.0f32; n]; n];
    for i in 0..n {
        sim[i][i] = 1.0;
        for j in (i + 1)..n {
            let raw = cosine_similarity(&records[i].vector, &records[j].vector).unwrap_or(-2.0);
            let value = if raw > 0.0 {
                raw * time_decay_factor(records[i].created_at, records[j].created_at)
            } else {
                raw
            };
            sim[i][j] = value;
            sim[j][i] = value;
        }
    }
    let mut members: Vec<Vec<usize>> = (0..n).map(|index| vec![index]).collect();
    let mut active: Vec<usize> = (0..n).collect();
    let mut sum = vec![vec![0.0f32; n]; n];
    let mut max_edge = vec![vec![-2.0f32; n]; n];
    let mut dismissed_cross = vec![vec![0u32; n]; n];
    for i in 0..n {
        let left_key: RecordKey = (records[i].source_kind.clone(), records[i].source_id.clone());
        for j in (i + 1)..n {
            sum[i][j] = sim[i][j];
            sum[j][i] = sim[i][j];
            max_edge[i][j] = sim[i][j];
            max_edge[j][i] = sim[i][j];
            let right_key: RecordKey =
                (records[j].source_kind.clone(), records[j].source_id.clone());
            if is_pair_dismissed(dismissed, &left_key, &right_key) {
                dismissed_cross[i][j] = 1;
                dismissed_cross[j][i] = 1;
            }
        }
    }

    loop {
        let mut best: Option<(usize, usize, f32)> = None;
        for ai in 0..active.len() {
            for bi in (ai + 1)..active.len() {
                let left = active[ai];
                let right = active[bi];
                if dismissed_cross[left][right] > 0 {
                    continue;
                }
                let pair_count = (members[left].len() * members[right].len()) as f32;
                if pair_count <= 0.0 {
                    continue;
                }
                let average = sum[left][right] / pair_count;
                if average < CLUSTER_AVG_LINK_THRESHOLD
                    || max_edge[left][right] < CLUSTER_THRESHOLD
                {
                    continue;
                }
                let better = match best {
                    None => true,
                    Some((best_left, best_right, best_avg)) => {
                        match average.total_cmp(&best_avg) {
                            Ordering::Greater => true,
                            Ordering::Equal => (left, right) < (best_left, best_right),
                            Ordering::Less => false,
                        }
                    }
                };
                if better {
                    best = Some((left, right, average));
                }
            }
        }
        let Some((left, right, _)) = best else {
            break;
        };
        let right_members = std::mem::take(&mut members[right]);
        members[left].extend(right_members);
        for &other in &active {
            if other == left || other == right {
                continue;
            }
            sum[left][other] += sum[right][other];
            sum[other][left] = sum[left][other];
            max_edge[left][other] = max_edge[left][other].max(max_edge[right][other]);
            max_edge[other][left] = max_edge[left][other];
            dismissed_cross[left][other] += dismissed_cross[right][other];
            dismissed_cross[other][left] = dismissed_cross[left][other];
        }
        active.retain(|&cluster| cluster != right);
    }

    let mut built = Vec::new();
    for root in active {
        let cluster_members = &members[root];
        if cluster_members.len() < 2 {
            continue;
        }
        // 只保留至少两条不同逻辑记录的簇：一条便签与其自身附件/待办不算跨记录主题。
        let mut owners: HashSet<RecordKey> = HashSet::new();
        for &index in cluster_members {
            owners.insert(logical_owner(&records[index]));
        }
        if owners.len() < 2 {
            continue;
        }
        let representative = representative_index(cluster_members, records, &sim);
        let cluster_key = deterministic_cluster_key(cluster_members, records, &sim);
        let auto_title = auto_title(records, cluster_members, representative);
        let mut ordered = cluster_members.clone();
        ordered.sort_by(|&a, &b| {
            date_asc_cmp(&records[a].date, &records[b].date)
                .then_with(|| records[a].created_at.cmp(&records[b].created_at))
                .then_with(|| records[a].source_kind.cmp(&records[b].source_kind))
                .then_with(|| records[a].source_id.cmp(&records[b].source_id))
        });
        let mut first_date: Option<String> = None;
        let mut latest_date: Option<String> = None;
        let mut latest_updated_at = 0i64;
        let mut todo_count = 0i64;
        let mut timeline = Vec::with_capacity(ordered.len());
        for &index in &ordered {
            let record = &records[index];
            if let Some(date) = &record.date {
                if first_date
                    .as_ref()
                    .map(|current| date < current)
                    .unwrap_or(true)
                {
                    first_date = Some(date.clone());
                }
                if latest_date
                    .as_ref()
                    .map(|current| date > current)
                    .unwrap_or(true)
                {
                    latest_date = Some(date.clone());
                }
            }
            latest_updated_at = latest_updated_at.max(record.activity_at);
            if record.source_kind == "item" && record.item_kind.as_deref() == Some("todo") {
                todo_count += 1;
            }
            timeline.push(MemoryTimelineEntry {
                source_kind: record.source_kind.clone(),
                source_id: record.source_id.clone(),
                note_id: record.note_id.clone(),
                title: record.title.clone(),
                snippet: record.snippet.clone(),
                date: record.date.clone(),
                created_at: record.created_at,
                status: record.status.clone(),
            });
        }
        built.push(BuiltCluster {
            cluster_key,
            auto_title,
            record_count: cluster_members.len() as i64,
            todo_count,
            first_date,
            latest_date,
            latest_updated_at,
            timeline,
        });
    }
    built
}

/// 列出本地主题聚类与事项时间线（只读、可随时重建）。
pub fn list_memory_clusters(
    db: &Database,
    memory: &MemoryService,
    limit: Option<i64>,
) -> Result<MemoryClustersResponse> {
    let disabled = MemoryClustersResponse {
        enabled: false,
        clusters: Vec::new(),
        muted_count: 0,
    };
    if !memory.pack_installed() {
        return Ok(disabled);
    }
    let (memory_enabled, recommend_enabled, _) = read_memory_switches(db)?;
    if !memory_enabled || !recommend_enabled {
        return Ok(disabled);
    }
    let (model_id, dim) = memory.model_identity(db)?;
    if dim == 0 {
        return Ok(MemoryClustersResponse {
            enabled: true,
            clusters: Vec::new(),
            muted_count: 0,
        });
    }
    let (records, dismissed, overrides) = db.with_conn(|conn| {
        let mut records = load_live_vector_records(
            conn,
            &model_id,
            dim,
            "activity_at DESC, d.id DESC",
            Some(CLUSTER_CANDIDATE_LIMIT),
        )?;
        // 智能脉络只聚合零散便签素材，不将已整理完成的正式笔记重复吸收为待整理素材。
        records.retain(|record| !record.pinned_to_library);
        let dismissed = load_dismissed_pairs(conn)?;
        let mut overrides: HashMap<String, (Option<String>, bool)> = HashMap::new();
        let mut stmt =
            conn.prepare("SELECT cluster_key, custom_title, muted FROM memory_topic_overrides")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        for row in rows {
            let (key, title, muted) = row?;
            overrides.insert(key, (title, muted != 0));
        }
        Ok((records, dismissed, overrides))
    })?;

    let raw_clusters = agglomerate(&records, &dismissed);
    let mut muted_count = 0i64;
    let mut clusters: Vec<MemoryCluster> = Vec::new();
    for built in raw_clusters {
        let override_entry = overrides.get(&built.cluster_key);
        if override_entry.map(|(_, muted)| *muted).unwrap_or(false) {
            muted_count += 1;
            continue;
        }
        let title = override_entry
            .and_then(|(custom_title, _)| custom_title.as_ref())
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or(built.auto_title);
        clusters.push(MemoryCluster {
            cluster_key: built.cluster_key,
            title,
            record_count: built.record_count,
            todo_count: built.todo_count,
            first_date: built.first_date,
            latest_date: built.latest_date,
            latest_updated_at: built.latest_updated_at,
            timeline: built.timeline,
        });
    }
    clusters.sort_by(|a, b| {
        date_desc_cmp(&a.latest_date, &b.latest_date)
            .then_with(|| b.latest_updated_at.cmp(&a.latest_updated_at))
            .then_with(|| a.cluster_key.cmp(&b.cluster_key))
    });
    let limit = limit
        .unwrap_or(CLUSTER_DEFAULT_LIMIT)
        .clamp(1, CLUSTER_MAX_LIMIT) as usize;
    clusters.truncate(limit);
    Ok(MemoryClustersResponse {
        enabled: true,
        clusters,
        muted_count,
    })
}

/// 保存用户对某个主题的内联改名或隐藏选择（幂等 operationId）。
pub fn update_memory_cluster(
    db: &Database,
    operation_id: &str,
    cluster_key: &str,
    custom_title: Option<String>,
    muted: Option<bool>,
) -> Result<bool> {
    let key = cluster_key.trim();
    if key.is_empty() {
        return Err(ApiError::validation("clusterKey 不能为空"));
    }
    let key = key.to_string();
    // None = 保留原值；Some("") = 清除自定义标题恢复自动标题。
    let custom: Option<Option<String>> = custom_title.map(|value| {
        let trimmed = value.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    });
    db.execute_idempotent::<bool, _>(operation_id, "user", move |tx, _op, _batch| {
        let existing: Option<(Option<String>, i64)> = tx
            .query_row(
                "SELECT custom_title, muted FROM memory_topic_overrides WHERE cluster_key = ?1",
                params![key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let (existing_title, existing_muted) = match existing {
            Some((title, muted)) => (title, muted != 0),
            None => (None, false),
        };
        let next_title = match &custom {
            Some(value) => value.clone(),
            None => existing_title,
        };
        let next_muted = muted.unwrap_or(existing_muted);
        let events: Vec<DomainEvent> = Vec::new();
        if next_title.is_none() && !next_muted {
            tx.execute(
                "DELETE FROM memory_topic_overrides WHERE cluster_key = ?1",
                params![key],
            )?;
            return Ok((true, events));
        }
        tx.execute(
            "INSERT INTO memory_topic_overrides(cluster_key, custom_title, muted, updated_at)
             VALUES(?1, ?2, ?3, ?4)
             ON CONFLICT(cluster_key) DO UPDATE SET
               custom_title = excluded.custom_title,
               muted = excluded.muted,
               updated_at = excluded.updated_at",
            params![
                key,
                next_title,
                if next_muted { 1i64 } else { 0i64 },
                crate::util::now_ms()
            ],
        )?;
        Ok((true, events))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn record(
        source_kind: &str,
        source_id: &str,
        note_id: Option<&str>,
        title: &str,
        body: &str,
        vector: Vec<f32>,
    ) -> LiveVectorRecord {
        LiveVectorRecord {
            source_kind: source_kind.to_string(),
            source_id: source_id.to_string(),
            note_id: note_id.map(str::to_string),
            raw_title: title.to_string(),
            title: title.to_string(),
            raw_text: body.to_string(),
            snippet: body.chars().take(24).collect(),
            normalized: body.to_string(),
            date: None,
            created_at: 1,
            activity_at: 1,
            source_version: 1,
            status: None,
            item_kind: None,
            pinned_to_library: false,
            vector,
        }
    }

    fn similarity(records: &[LiveVectorRecord]) -> Vec<Vec<f32>> {
        let n = records.len();
        let mut sim = vec![vec![-2.0f32; n]; n];
        for i in 0..n {
            sim[i][i] = 1.0;
            for j in (i + 1)..n {
                let value = cosine_similarity(&records[i].vector, &records[j].vector).unwrap_or(-2.0);
                sim[i][j] = value;
                sim[j][i] = value;
            }
        }
        sim
    }

    fn title_of(records: &[LiveVectorRecord]) -> String {
        let members: Vec<usize> = (0..records.len()).collect();
        let rep = representative_index(&members, records, &similarity(records));
        extract_cluster_title(records, &members, rep)
    }

    #[test]
    fn title_combines_chinese_subject_with_english_acronym_focus() {
        let records = vec![
            record(
                "note",
                "n1",
                Some("n1"),
                "",
                "星便签 MCP 接入方案整理，需要确认客户端配置",
                vec![1.0, 0.0, 0.0, 0.0],
            ),
            record(
                "note",
                "n2",
                Some("n2"),
                "",
                "星便签：MCP 接入 客户端配置说明",
                vec![0.98, 0.1, 0.0, 0.0],
            ),
        ];
        assert_eq!(title_of(&records), "星便签 · MCP 接入");
    }

    #[test]
    fn title_combines_subject_and_focus_for_reimbursement_topic() {
        let records = vec![
            record(
                "note",
                "n1",
                Some("n1"),
                "",
                "差旅报销：整理发票与行程单",
                vec![0.9, 0.2, 0.0, 0.0],
            ),
            record(
                "note",
                "n2",
                Some("n2"),
                "",
                "差旅报销发票提交审批",
                vec![0.88, 0.25, 0.0, 0.0],
            ),
        ];
        assert_eq!(title_of(&records), "差旅报销 · 发票");
    }

    #[test]
    fn title_prefers_single_full_topic_phrase_and_keeps_short_acronyms() {
        let annual = vec![
            record(
                "note",
                "a1",
                Some("a1"),
                "",
                "年度工作总结：完成部门汇报",
                vec![1.0, 0.0, 0.0],
            ),
            record(
                "note",
                "a2",
                Some("a2"),
                "",
                "年度工作总结需要补充数据",
                vec![1.0, 0.05, 0.0],
            ),
        ];
        assert_eq!(title_of(&annual), "年度工作总结");

        let mcp = vec![
            record("note", "m1", Some("m1"), "", "MCP 服务配置完成", vec![1.0, 0.0, 0.0]),
            record("note", "m2", Some("m2"), "", "MCP 客户端调试", vec![1.0, 0.0, 0.05]),
        ];
        assert_eq!(title_of(&mcp), "MCP");

        let ocr_ci = vec![
            record("note", "c1", Some("c1"), "", "CI 流水线检查 OCR 识别结果", vec![1.0, 0.0]),
            record("note", "c2", Some("c2"), "", "OCR 识别结果接入 CI 校验", vec![1.0, 0.02]),
        ];
        let acronym_title = title_of(&ocr_ci);
        assert!(
            acronym_title.contains("OCR") || acronym_title.contains("CI"),
            "short acronym should be preserved: {acronym_title}"
        );
    }

    #[test]
    fn title_falls_back_to_first_clean_short_clause_without_cooccurrence() {
        let records = vec![
            record(
                "note",
                "f1",
                Some("f1"),
                "",
                "今天下午3点记得核对报销单，明天交给财务",
                vec![1.0, 0.0],
            ),
            record(
                "note",
                "f2",
                Some("f2"),
                "",
                "刚才那件事已经办妥了",
                vec![0.99, 0.05],
            ),
        ];
        let members = vec![0usize, 1usize];
        let title = extract_cluster_title(&records, &members, 0);
        assert_eq!(title, "核对报销单");
    }

    #[test]
    fn logical_owner_dedupe_prevents_single_note_with_attachments_from_dominating_title() {
        // 同一条便签 + 两张截图 + 关联待办都归并到同一 logical_owner，只计 1 次文档频次。
        let records = vec![
            record("note", "n-a", Some("n-a"), "", "星便签 MCP 接入方案", vec![1.0, 0.0, 0.0]),
            record("attachment", "att-1", Some("n-a"), "", "截图 OCR 识别 截图 OCR 识别", vec![0.98, 0.05, 0.0]),
            record("attachment", "att-2", Some("n-a"), "", "截图 OCR 识别 截图 OCR 识别", vec![0.97, 0.08, 0.0]),
            record("item", "it-1", Some("n-a"), "", "截图 OCR 识别 待办", vec![0.96, 0.1, 0.0]),
            record("note", "n-b", Some("n-b"), "", "星便签 MCP 接入 客户端配置", vec![0.95, 0.12, 0.0]),
            record("note", "n-c", Some("n-c"), "", "星便签 MCP 接入 联调", vec![0.94, 0.14, 0.0]),
        ];
        let title = title_of(&records);
        assert_eq!(title, "星便签 · MCP 接入");
        assert!(!title.contains("截图"));
        assert!(!title.contains("OCR"));
    }

    #[test]
    fn agglomerate_uses_refined_title_and_cluster_key_stays_stable_for_overrides() {
        let records = vec![
            record("note", "n1", Some("n1"), "", "星便签 MCP 接入方案", vec![1.0, 0.0, 0.0, 0.0]),
            record("note", "n2", Some("n2"), "", "星便签 MCP 接入联调", vec![0.99, 0.05, 0.0, 0.0]),
        ];
        let clusters = agglomerate(&records, &HashSet::new());
        assert_eq!(clusters.len(), 1);
        assert_eq!(clusters[0].auto_title, "星便签 · MCP 接入");
        let key = clusters[0].cluster_key.clone();
        assert!(key.starts_with("topic-"));
        assert_eq!(key.len(), 6 + 16);

        // cluster_key 仅由前 5 个中心成员决定，不受标题提炼影响：重复计算结果稳定。
        let sim = similarity(&records);
        let members = vec![0usize, 1usize];
        assert_eq!(deterministic_cluster_key(&members, &records, &sim), key);
        // 历史改名与忽略记录仍绑定同一 cluster_key。
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("cluster.db"), dir.path()).unwrap();
        update_memory_cluster(&db, "op-rename", &key, Some("我的星便签主题".into()), None).unwrap();
        let row: (Option<String>, i64) = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT custom_title, muted FROM memory_topic_overrides WHERE cluster_key = ?1",
                    params![key],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?)
            })
            .unwrap();
        assert_eq!(row, (Some("我的星便签主题".to_string()), 0));
        update_memory_cluster(&db, "op-mute", &key, None, Some(true)).unwrap();
        let muted: i64 = db
            .with_conn(|conn| {
                Ok(conn.query_row(
                    "SELECT muted FROM memory_topic_overrides WHERE cluster_key = ?1",
                    params![key],
                    |row| row.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(muted, 1);
        assert_eq!(deterministic_cluster_key(&members, &records, &sim), key);
    }
}
