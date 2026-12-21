//! 本地确定性事实差异检测（WP-04 §1.4 / v1.2 §7.1，覆盖 A04）。
//!
//! 对短句润色前后的原文与建议文做纯本地、无模型的确定性比对，提取并核对：
//! - 否定词（不、不要、不能、不得、没、没有、未、别、勿、非）
//! - 限定/不确定词（暂按、暂定、未确认、待确认、可能、大概、左右、预计）
//! - 数字与金额（12,800.50 / 12800）
//! - 百分比（6%）
//! - 日期与时间（16:00、周五、12月25日、2026-12-18、下午四点 等）
//!
//! 若润色稿删改、弱化或改变了上述关键事实，返回结构化 [`FactWarning`] 列表。

use chrono::NaiveDate;

use super::types::FactWarning;

const NEGATION_TOKENS: &[&str] = &[
    "不要", "不能", "不得", "没有", "不", "没", "未", "别", "勿", "非",
];
const HEDGE_TOKENS: &[&str] = &[
    "未确认", "待确认", "暂按", "暂定", "可能", "大概", "左右", "预计",
];
/// 增强提示用：当限定词被删且建议稿出现这些确定性情态词时，说明“不确定被写成确定”。
const CERTAINTY_TOKENS: &[&str] = &["已确定", "确定", "保证", "一定", "肯定", "必须", "务必"];

fn normalize_chars(input: &str) -> Vec<char> {
    input
        .chars()
        .map(|ch| match ch {
            '０'..='９' => char::from_u32('0' as u32 + (ch as u32 - '０' as u32)).unwrap_or(ch),
            '％' => '%',
            '：' => ':',
            '．' => '.',
            '－' => '-',
            '／' => '/',
            '，' => ',',
            other => {
                if other.is_ascii_uppercase() {
                    other.to_ascii_lowercase()
                } else {
                    other
                }
            }
        })
        .collect()
}

fn digits_to_string(chars: &[char]) -> String {
    chars.iter().collect()
}

fn ascii_digit(ch: char) -> Option<u32> {
    if ch.is_ascii_digit() {
        Some(ch as u32 - '0' as u32)
    } else {
        None
    }
}

/// 读取 `min..=max` 个连续数字；返回 (数值, 数字个数)。
fn read_digits(c: &[char], start: usize, min: usize, max: usize) -> Option<(u32, usize)> {
    let mut value: u32 = 0;
    let mut count = 0usize;
    while count < max && start + count < c.len() {
        let Some(d) = ascii_digit(c[start + count]) else {
            break;
        };
        value = value * 10 + d;
        count += 1;
    }
    if count >= min {
        Some((value, count))
    } else {
        None
    }
}

fn valid_ymd(year: u32, month: u32, day: u32) -> bool {
    i32::try_from(year)
        .ok()
        .and_then(|y| NaiveDate::from_ymd_opt(y, month, day))
        .is_some()
}

fn cn_digit(ch: char) -> Option<u32> {
    match ch {
        '零' | '〇' => Some(0),
        '一' => Some(1),
        '二' | '两' => Some(2),
        '三' => Some(3),
        '四' => Some(4),
        '五' => Some(5),
        '六' => Some(6),
        '七' => Some(7),
        '八' => Some(8),
        '九' => Some(9),
        _ => None,
    }
}

/// 解析 0..=59 的中文数字（含「十」「二十」「二十三」与单个数字）。
fn parse_cn_number(text: &str) -> Option<u32> {
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() || chars.len() > 3 {
        return None;
    }
    if let Some(pos) = chars.iter().position(|&ch| ch == '十') {
        let tens = if pos == 0 {
            1
        } else if pos == 1 {
            cn_digit(chars[0])?
        } else {
            return None;
        };
        let ones = if pos + 1 == chars.len() {
            0
        } else if pos + 2 == chars.len() {
            cn_digit(chars[pos + 1])?
        } else {
            return None;
        };
        return Some(tens * 10 + ones);
    }
    if chars.len() == 1 {
        return cn_digit(chars[0]);
    }
    None
}

fn is_cn_numeral(ch: char) -> bool {
    cn_digit(ch).is_some() || ch == '十'
}

/// 日期时间事实：`(归一化值, 原始片段, 结束位置)`。
fn try_iso_date(c: &[char], i: usize) -> Option<(String, String, usize)> {
    let (year, y_len) = read_digits(c, i, 4, 4)?;
    let sep = *c.get(i + y_len)?;
    if !matches!(sep, '-' | '/' | '.') {
        return None;
    }
    let (month, m_len) = read_digits(c, i + y_len + 1, 1, 2)?;
    if *c.get(i + y_len + 1 + m_len)? != sep {
        return None;
    }
    let day_start = i + y_len + 1 + m_len + 1;
    let (day, d_len) = read_digits(c, day_start, 1, 2)?;
    let end = day_start + d_len;
    if c.get(end).and_then(|&ch| ascii_digit(ch)).is_some() {
        return None;
    }
    if !valid_ymd(year, month, day) {
        return None;
    }
    Some((
        format!("{year:04}-{month:02}-{day:02}"),
        digits_to_string(&c[i..end]),
        end,
    ))
}

fn try_ymd_cn(c: &[char], i: usize) -> Option<(String, String, usize)> {
    let (year, y_len) = read_digits(c, i, 4, 4)?;
    if *c.get(i + y_len)? != '年' {
        return None;
    }
    let m_start = i + y_len + 1;
    let (month, m_len) = read_digits(c, m_start, 1, 2)?;
    if *c.get(m_start + m_len)? != '月' {
        return None;
    }
    let d_start = m_start + m_len + 1;
    let (day, d_len) = read_digits(c, d_start, 1, 2)?;
    let mut end = d_start + d_len;
    if matches!(c.get(end), Some('日') | Some('号')) {
        end += 1;
    }
    if !valid_ymd(year, month, day) {
        return None;
    }
    Some((
        format!("{year:04}-{month:02}-{day:02}"),
        digits_to_string(&c[i..end]),
        end,
    ))
}

fn try_month_day(c: &[char], i: usize) -> Option<(String, String, usize)> {
    let (month, m_len) = read_digits(c, i, 1, 2)?;
    if *c.get(i + m_len)? != '月' {
        return None;
    }
    let d_start = i + m_len + 1;
    let (day, d_len) = read_digits(c, d_start, 1, 2)?;
    let mut end = d_start + d_len;
    if matches!(c.get(end), Some('日') | Some('号')) {
        end += 1;
    }
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // 与闰年无关的粗校验：2 月不超过 29，4/6/9/11 月不超过 30。
    if month == 2 && day > 29 {
        return None;
    }
    if matches!(month, 4 | 6 | 9 | 11) && day > 30 {
        return None;
    }
    Some((
        format!("{month}月{day}日"),
        digits_to_string(&c[i..end]),
        end,
    ))
}

fn try_weekday(c: &[char], i: usize) -> Option<(String, String, usize)> {
    let rest: String = c[i..].iter().take(3).collect();
    let (prefix_len, day_char) = if let Some(prefix) = rest.strip_prefix("星期") {
        let day = prefix.chars().next()?;
        (2usize, day)
    } else if let Some(prefix) = rest.strip_prefix("礼拜") {
        let day = prefix.chars().next()?;
        (2usize, day)
    } else if let Some(prefix) = rest.strip_prefix('周') {
        let day = prefix.chars().next()?;
        (1usize, day)
    } else {
        return None;
    };
    let normalized_day = match day_char {
        '一' => '一',
        '二' => '二',
        '三' => '三',
        '四' => '四',
        '五' => '五',
        '六' => '六',
        '日' | '天' => '日',
        _ => return None,
    };
    let end = i + prefix_len + 1;
    Some((
        format!("周{normalized_day}"),
        digits_to_string(&c[i..end]),
        end,
    ))
}

/// 识别时刻前的“下午/晚上/傍晚”等时段前缀并累加 12 小时。
fn apply_period_prefix(c: &[char], start: usize, hour: u32) -> u32 {
    let prefix: String = c[start.saturating_sub(2)..start].iter().collect();
    let mut h = hour;
    if (prefix.contains("下午") || prefix.contains("晚上") || prefix.contains("傍晚")) && h < 12 {
        h += 12;
    } else if prefix.contains("中午") && h < 11 {
        h += 12;
    } else if prefix.contains("凌晨") && h == 12 {
        h = 0;
    }
    h
}

fn try_clock(c: &[char], i: usize) -> Option<(String, String, usize)> {
    let (hour_raw, h_len) = read_digits(c, i, 1, 2)?;
    if *c.get(i + h_len)? != ':' {
        return None;
    }
    let m_start = i + h_len + 1;
    let (minute, m_len) = read_digits(c, m_start, 2, 2)?;
    let end = m_start + m_len;
    if c.get(end).and_then(|&ch| ascii_digit(ch)).is_some() {
        return None;
    }
    if hour_raw > 23 || minute > 59 {
        return None;
    }
    let hour = apply_period_prefix(c, i, hour_raw);
    Some((format!("{hour:02}:{minute:02}"), digits_to_string(&c[i..end]), end))
}

fn try_cn_time(c: &[char], i: usize) -> Option<(String, String, usize)> {
    if !is_cn_numeral(*c.get(i)?) {
        return None;
    }
    // 最多 3 个中文数字字符后接「点/時/时」。
    let mut cursor = i;
    while cursor < c.len() && cursor - i < 3 && is_cn_numeral(c[cursor]) {
        cursor += 1;
    }
    let mut matched_len = 0usize;
    let mut hour_value: Option<u32> = None;
    for len in (1..=cursor - i).rev() {
        let text: String = c[i..i + len].iter().collect();
        let after = i + len;
        if matches!(c.get(after), Some('点') | Some('時') | Some('时')) {
            if let Some(value) = parse_cn_number(&text) {
                matched_len = len;
                hour_value = Some(value);
                break;
            }
        }
    }
    let hour_raw = hour_value?;
    let mut end = i + matched_len + 1; // 跳过「点」
    if hour_raw > 23 {
        return None;
    }
    let mut minute = 0u32;
    if c.get(end) == Some(&'半') {
        minute = 30;
        end += 1;
    } else {
        // 点后分钟：数字或中文数字 + 「分」
        let mut m_cursor = end;
        if c.get(m_cursor).and_then(|&ch| ascii_digit(ch)).is_some() {
            let (value, len) = read_digits(c, m_cursor, 1, 2)?;
            m_cursor += len;
            if c.get(m_cursor) == Some(&'分') {
                minute = value;
                end = m_cursor + 1;
            }
        } else if c.get(m_cursor).map(|&ch| is_cn_numeral(ch)).unwrap_or(false) {
            let start = m_cursor;
            while m_cursor < c.len() && m_cursor - start < 3 && is_cn_numeral(c[m_cursor]) {
                m_cursor += 1;
            }
            if c.get(m_cursor) == Some(&'分') {
                let text: String = c[start..m_cursor].iter().collect();
                if let Some(value) = parse_cn_number(&text) {
                    minute = value;
                    end = m_cursor + 1;
                }
            }
        }
    }
    if minute > 59 {
        return None;
    }
    let hour = apply_period_prefix(c, i, hour_raw);
    Some((format!("{hour:02}:{minute:02}"), digits_to_string(&c[i..end]), end))
}

/// 解析数字字面量：支持千分位逗号与小数，返回 (归一化数值字符串, 结束位置)。
fn parse_number_literal(c: &[char], start: usize) -> Option<(String, usize, bool)> {
    // 返回 (归一化, end, is_plain_integer_without_decoration)
    let mut cursor = start;
    let mut int_digits = String::new();
    while cursor < c.len() && ascii_digit(c[cursor]).is_some() {
        int_digits.push(c[cursor]);
        cursor += 1;
    }
    if int_digits.is_empty() {
        return None;
    }
    // 千分位逗号：仅当后面恰好还有 3 位数字时纳入。
    let mut saw_comma = false;
    while cursor < c.len() && c[cursor] == ',' {
        let mut probe = cursor + 1;
        let mut group = 0usize;
        while probe < c.len() && ascii_digit(c[probe]).is_some() && group < 4 {
            probe += 1;
            group += 1;
        }
        if group == 3 {
            saw_comma = true;
            for idx in cursor + 1..probe {
                int_digits.push(c[idx]);
            }
            cursor = probe;
        } else {
            break;
        }
    }
    let mut frac_digits = String::new();
    if cursor + 1 < c.len() && c[cursor] == '.' && ascii_digit(c[cursor + 1]).is_some() {
        cursor += 1;
        while cursor < c.len() && ascii_digit(c[cursor]).is_some() {
            frac_digits.push(c[cursor]);
            cursor += 1;
        }
    }
    // 归一化整数部分：去前导零（保留单个 0）。
    let trimmed_int = int_digits.trim_start_matches('0');
    let int_part = if trimmed_int.is_empty() {
        "0".to_string()
    } else {
        trimmed_int.to_string()
    };
    let mut normalized = int_part;
    let trimmed_frac = frac_digits.trim_end_matches('0');
    if !trimmed_frac.is_empty() {
        normalized.push('.');
        normalized.push_str(trimmed_frac);
    }
    let _ = saw_comma;
    Some((normalized, cursor, frac_digits.is_empty()))
}

fn extract_date_times(c: &[char], occupied: &mut [bool]) -> Vec<(String, String)> {
    let mut facts = Vec::new();
    let mut i = 0usize;
    while i < c.len() {
        let found = try_iso_date(c, i)
            .or_else(|| try_ymd_cn(c, i))
            .or_else(|| try_month_day(c, i))
            .or_else(|| try_weekday(c, i))
            .or_else(|| try_clock(c, i))
            .or_else(|| try_cn_time(c, i));
        if let Some((normalized, raw, end)) = found {
            for slot in occupied.iter_mut().take(end).skip(i) {
                *slot = true;
            }
            facts.push((normalized, raw));
            i = end;
        } else {
            i += 1;
        }
    }
    facts
}

fn extract_percents(c: &[char], occupied: &mut [bool]) -> Vec<(String, String)> {
    let mut facts = Vec::new();
    let mut i = 0usize;
    while i < c.len() {
        if !occupied[i] && ascii_digit(c[i]).is_some() {
            if let Some((normalized, end, _)) = parse_number_literal(c, i) {
                if c.get(end) == Some(&'%') && !occupied.get(end).copied().unwrap_or(true) {
                    for slot in occupied.iter_mut().take(end + 1).skip(i) {
                        *slot = true;
                    }
                    facts.push((format!("{normalized}%"), digits_to_string(&c[i..end + 1])));
                    i = end + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    facts
}

fn extract_numbers(c: &[char], occupied: &[bool]) -> Vec<(String, String)> {
    let mut facts = Vec::new();
    let mut i = 0usize;
    while i < c.len() {
        if !occupied[i] && ascii_digit(c[i]).is_some() {
            if let Some((normalized, end, _)) = parse_number_literal(c, i) {
                // 若该数字片段完全落在已占用区间（日期/时间/百分比）则跳过。
                facts.push((normalized, digits_to_string(&c[i..end])));
                i = end;
                continue;
            }
        }
        i += 1;
    }
    facts
}

fn scan_tokens(c: &[char], tokens: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < c.len() {
        let mut matched: Option<&str> = None;
        for token in tokens {
            let token_chars: Vec<char> = token.chars().collect();
            if i + token_chars.len() <= c.len() && c[i..i + token_chars.len()] == token_chars[..] {
                matched = Some(token);
                break;
            }
        }
        if let Some(token) = matched {
            out.push(token.to_string());
            i += token.chars().count();
        } else {
            i += 1;
        }
    }
    out
}

const CATEGORY_ORDER: &[&str] = &["negation", "hedge", "number", "percent", "dateTime"];

fn count_in(facts: &[String], token: &str) -> usize {
    facts.iter().filter(|item| item.as_str() == token).count()
}

fn unique_in_order(facts: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in facts {
        if !out.iter().any(|existing| existing == item) {
            out.push(item.clone());
        }
    }
    out
}

fn push_category_warnings(
    warnings: &mut Vec<FactWarning>,
    category: &str,
    original_facts: &[String],
    suggested_facts: &[String],
    certainty_added: bool,
) {
    let mut missing: Vec<String> = Vec::new();
    for token in unique_in_order(original_facts) {
        let orig_count = count_in(original_facts, &token);
        let sugg_count = count_in(suggested_facts, &token);
        for _ in 0..orig_count.saturating_sub(sugg_count) {
            missing.push(token.clone());
        }
    }
    let mut added: Vec<String> = Vec::new();
    for token in unique_in_order(suggested_facts) {
        let orig_count = count_in(original_facts, &token);
        let sugg_count = count_in(suggested_facts, &token);
        for _ in 0..sugg_count.saturating_sub(orig_count) {
            added.push(token.clone());
        }
    }
    let pair_count = missing.len().min(added.len());
    for idx in 0..pair_count {
        let o = &missing[idx];
        let s = &added[idx];
        let message = match category {
            "negation" => format!("否定词由「{o}」变为「{s}」，可能改变原意，请核对"),
            "hedge" => format!("限定/不确定词由「{o}」变为「{s}」，请核对承诺程度"),
            "number" => format!("数字/金额由「{o}」变为「{s}」，请复核"),
            "percent" => format!("百分比由「{o}」变为「{s}」，请复核"),
            _ => format!("日期/时间由「{o}」变为「{s}」，请复核"),
        };
        warnings.push(FactWarning {
            category: category.to_string(),
            kind: "changed".to_string(),
            original: Some(o.clone()),
            suggested: Some(s.clone()),
            message,
        });
    }
    for o in missing.iter().skip(pair_count) {
        let message = match category {
            "negation" => format!("建议稿删除了否定词「{o}」，可能把原意说反，请复核"),
            "hedge" if certainty_added => format!(
                "限定/不确定词「{o}」被删除，并被改写为确定表述，属于事实风险，请复核"
            ),
            "hedge" => format!("限定/不确定词「{o}」被删除，可能把不确定写成确定，请复核"),
            "number" => format!("原文中的数字/金额「{o}」在建议稿中缺失，请复核"),
            "percent" => format!("原文中的百分比「{o}」在建议稿中缺失，请复核"),
            _ => format!("原文中的日期/时间「{o}」在建议稿中缺失，请复核"),
        };
        warnings.push(FactWarning {
            category: category.to_string(),
            kind: "removed".to_string(),
            original: Some(o.clone()),
            suggested: None,
            message,
        });
    }
    for s in added.iter().skip(pair_count) {
        let message = match category {
            "negation" => format!("建议稿新增了否定词「{s}」，可能改变原意，请复核"),
            "hedge" => format!("建议稿新增了限定/不确定词「{s}」，可能削弱原意，请复核"),
            "number" => format!("建议稿新增了原文没有的数字/金额「{s}」，请复核"),
            "percent" => format!("建议稿新增了原文没有的百分比「{s}」，请复核"),
            _ => format!("建议稿新增或改动了日期/时间「{s}」，请对照原文复核"),
        };
        warnings.push(FactWarning {
            category: category.to_string(),
            kind: "added".to_string(),
            original: None,
            suggested: Some(s.clone()),
            message,
        });
    }
}

/// 对比原文与润色稿的关键事实，返回结构化警告列表（无差异返回空数组）。
pub fn compare_facts(original: &str, suggested: &str) -> Vec<FactWarning> {
    let orig_chars = normalize_chars(original);
    let sugg_chars = normalize_chars(suggested);

    let mut orig_occupied = vec![false; orig_chars.len()];
    let mut sugg_occupied = vec![false; sugg_chars.len()];

    let orig_dt = extract_date_times(&orig_chars, &mut orig_occupied);
    let sugg_dt = extract_date_times(&sugg_chars, &mut sugg_occupied);
    let orig_pct = extract_percents(&orig_chars, &mut orig_occupied);
    let sugg_pct = extract_percents(&sugg_chars, &mut sugg_occupied);
    let orig_num = extract_numbers(&orig_chars, &orig_occupied);
    let sugg_num = extract_numbers(&sugg_chars, &sugg_occupied);

    let orig_neg = scan_tokens(&orig_chars, NEGATION_TOKENS);
    let sugg_neg = scan_tokens(&sugg_chars, NEGATION_TOKENS);
    let orig_hedge = scan_tokens(&orig_chars, HEDGE_TOKENS);
    let sugg_hedge = scan_tokens(&sugg_chars, HEDGE_TOKENS);
    let sugg_certainty = scan_tokens(&sugg_chars, CERTAINTY_TOKENS);

    let mut warnings = Vec::new();
    for category in CATEGORY_ORDER {
        let (orig_facts, sugg_facts): (Vec<String>, Vec<String>) = match *category {
            "negation" => (orig_neg.clone(), sugg_neg.clone()),
            "hedge" => (orig_hedge.clone(), sugg_hedge.clone()),
            "number" => (
                orig_num.iter().map(|(v, _)| v.clone()).collect(),
                sugg_num.iter().map(|(v, _)| v.clone()).collect(),
            ),
            "percent" => (
                orig_pct.iter().map(|(v, _)| v.clone()).collect(),
                sugg_pct.iter().map(|(v, _)| v.clone()).collect(),
            ),
            _ => (
                orig_dt.iter().map(|(v, _)| v.clone()).collect(),
                sugg_dt.iter().map(|(v, _)| v.clone()).collect(),
            ),
        };
        let certainty_added =
            category == &"hedge" && !sugg_certainty.is_empty() && orig_facts != sugg_facts;
        push_category_warnings(
            &mut warnings,
            category,
            &orig_facts,
            &sugg_facts,
            certainty_added,
        );
    }
    warnings
}

#[cfg(test)]
mod tests {
    use super::*;

    fn categories(warnings: &[FactWarning]) -> Vec<(&str, &str, Option<&str>, Option<&str>)> {
        warnings
            .iter()
            .map(|w| {
                (
                    w.category.as_str(),
                    w.kind.as_str(),
                    w.original.as_deref(),
                    w.suggested.as_deref(),
                )
            })
            .collect()
    }

    #[test]
    fn identical_facts_produce_no_warnings() {
        let text = "老王，报价单今天16:00前能确认吗？税率暂按 6%，不要对外说。";
        assert!(compare_facts(text, text).is_empty());
        // 格式等价：星期五 ≡ 周五；12,800.50 ≡ 12800.5；2026年12月18日 ≡ 2026-12-18
        assert!(compare_facts("周五前确认 12,800.50 元", "星期五前确认 12800.5 元").is_empty());
        assert!(compare_facts("2026年12月18日交付", "2026-12-18 交付").is_empty());
        assert!(compare_facts("下午四点开会", "16:00 开会").is_empty());
    }

    #[test]
    fn captures_hedge_negation_percent_time_changes() {
        let original = "老王，报价单今天16:00前能确认吗？税率暂按 6%，不要对外说。";
        let suggested = "老王，报价单今天18:00前能确认吗？税率已确定 8%，对外说。";
        let warnings = compare_facts(original, suggested);
        let cats = categories(&warnings);
        assert!(cats.contains(&("percent", "changed", Some("6%"), Some("8%"))), "{cats:?}");
        assert!(cats.contains(&("dateTime", "changed", Some("16:00"), Some("18:00"))), "{cats:?}");
        assert!(cats.contains(&("negation", "removed", Some("不要"), None)), "{cats:?}");
        assert!(cats.contains(&("hedge", "removed", Some("暂按"), None)), "{cats:?}");
        let hedge = warnings.iter().find(|w| w.category == "hedge").unwrap();
        assert!(hedge.message.contains("确定表述"), "{}", hedge.message);
    }

    #[test]
    fn captures_added_negation_amounts_and_dates() {
        let warnings = compare_facts(
            "周五前把报价单发给老王，金额 12,800.50 元",
            "周一前不要把报价单发给老王，金额 13,000 元",
        );
        let cats = categories(&warnings);
        assert!(cats.contains(&("negation", "added", None, Some("不要"))), "{cats:?}");
        assert!(cats.contains(&("dateTime", "changed", Some("周五"), Some("周一"))), "{cats:?}");
        assert!(
            cats.contains(&("number", "changed", Some("12800.5"), Some("13000"))),
            "{cats:?}"
        );
    }

    #[test]
    fn detects_time_from_chinese_numeral_and_month_day() {
        let warnings = compare_facts("12月25日前下午四点交付", "12月26日前18:00前交付");
        let cats = categories(&warnings);
        assert!(cats.contains(&("dateTime", "changed", Some("16:00"), Some("18:00"))), "{cats:?}");
        assert!(
            cats.contains(&("dateTime", "changed", Some("12月25日"), Some("12月26日"))),
            "{cats:?}"
        );
    }
}
