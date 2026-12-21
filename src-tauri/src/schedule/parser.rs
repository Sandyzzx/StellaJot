use chrono::{Datelike, NaiveDate, Weekday};
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, Result};
use crate::storage::models::ItemKind;
use crate::util::{
    local_date, local_ms, local_time, normalize_text, now_ms, parse_date, parse_tz,
};

/// 单条时间解析候选。`raw` 始终保留用户原文，`matched_text` 标注命中的原文片段，
/// `is_ambiguous` 为 true 时界面必须展示具体候选日期/时间供用户核对，绝不静默写入。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedCandidate {
    pub kind: Option<ItemKind>,
    pub day: Option<String>,
    pub time: Option<String>,
    pub starts_at: Option<i64>,
    pub due_at: Option<i64>,
    pub remind_at: Option<i64>,
    pub is_ambiguous: bool,
    pub matched_text: String,
    pub reason: String,
    pub raw: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ParseResult {
    pub input: String,
    pub normalized_text: String,
    pub has_explicit_date: bool,
    pub has_explicit_time: bool,
    pub candidates: Vec<ParsedCandidate>,
}

#[derive(Debug, Clone)]
struct DateToken {
    day: Option<String>,
    vague: bool,
    ambiguous: bool,
    note: String,
    matched: String,
}

#[derive(Debug, Clone)]
struct TimeToken {
    hour: u32,
    minute: u32,
    start: usize,
    end: usize,
    ambiguous: bool,
    note: String,
}

#[derive(Debug, Clone)]
struct ReminderToken {
    offset_minutes: i64,
    matched: String,
}

const CN_NUMERALS: &str = "零〇一二两三四五六七八九十";

fn cn_digit(ch: char) -> Option<i64> {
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

/// 解析 0..=99 的中文数字：三 → 3，十 → 10，十五 → 15，二十 → 20，二十三 → 23。
fn parse_cn_number(slice: &[char]) -> Option<i64> {
    if slice.is_empty() {
        return None;
    }
    if let Some(pos) = slice.iter().position(|c| *c == '十') {
        let left = &slice[..pos];
        let right = &slice[pos + 1..];
        let tens = if left.is_empty() {
            1
        } else if left.len() == 1 {
            cn_digit(left[0])?
        } else {
            return None;
        };
        let ones = if right.is_empty() {
            0
        } else if right.len() == 1 {
            cn_digit(right[0])?
        } else {
            return None;
        };
        Some(tens * 10 + ones)
    } else if slice.len() == 1 {
        cn_digit(slice[0])
    } else {
        None
    }
}

fn starts_with(chars: &[char], at: usize, pat: &str) -> bool {
    let mut idx = at;
    for expected in pat.chars() {
        if idx >= chars.len() || chars[idx] != expected {
            return false;
        }
        idx += 1;
    }
    true
}

fn slice_string(chars: &[char], start: usize, end: usize) -> String {
    chars[start..end].iter().collect()
}

fn skip_spaces(chars: &[char], mut at: usize) -> usize {
    while at < chars.len() && chars[at] == ' ' {
        at += 1;
    }
    at
}

fn read_ascii_digits(chars: &[char], mut at: usize, max: usize) -> (Option<i64>, usize) {
    let start = at;
    let mut value: i64 = 0;
    while at < chars.len() && at - start < max && chars[at].is_ascii_digit() {
        value = value * 10 + (chars[at] as u8 - b'0') as i64;
        at += 1;
    }
    if at == start {
        (None, start)
    } else {
        (Some(value), at)
    }
}

fn weekday_from_char(ch: char) -> Option<u32> {
    match ch {
        '一' => Some(1),
        '二' => Some(2),
        '三' => Some(3),
        '四' => Some(4),
        '五' => Some(5),
        '六' => Some(6),
        '日' | '天' => Some(7),
        '1' => Some(1),
        '2' => Some(2),
        '3' => Some(3),
        '4' => Some(4),
        '5' => Some(5),
        '6' => Some(6),
        '7' => Some(7),
        _ => None,
    }
}

fn weekday_name(target: u32) -> &'static str {
    match target {
        1 => "周一",
        2 => "周二",
        3 => "周三",
        4 => "周四",
        5 => "周五",
        6 => "周六",
        _ => "周日",
    }
}

fn monday_of_week(day: NaiveDate) -> NaiveDate {
    let offset = day.weekday().num_days_from_monday() as i64;
    day - chrono::Duration::days(offset)
}

fn format_day(day: NaiveDate) -> String {
    day.format("%Y-%m-%d").to_string()
}

fn resolve_weekday(day: NaiveDate, matched: String, prefix: Option<&str>, target: u32) -> DateToken {
    let today_dow = day.weekday().num_days_from_monday() as i64 + 1;
    let monday = monday_of_week(day);
    match prefix {
        None => {
            let delta = (target as i64 - today_dow + 7) % 7;
            let resolved = day + chrono::Duration::days(delta);
            let passed = (target as i64) < today_dow;
            let note = if passed {
                format!(
                    "本周{}已过，按最近的{} {} 解析，请核对具体日期",
                    weekday_name(target),
                    weekday_name(target),
                    format_day(resolved)
                )
            } else {
                String::new()
            };
            DateToken {
                day: Some(format_day(resolved)),
                vague: false,
                ambiguous: passed,
                note,
                matched,
            }
        }
        Some("本") | Some("这") => {
            let resolved = monday + chrono::Duration::days(target as i64 - 1);
            let passed = resolved < day;
            let note = if passed {
                format!(
                    "本周{}为 {}，早于参考日期，请核对",
                    weekday_name(target),
                    format_day(resolved)
                )
            } else {
                String::new()
            };
            DateToken {
                day: Some(format_day(resolved)),
                vague: false,
                ambiguous: passed,
                note,
                matched,
            }
        }
        Some("下") => {
            let resolved = monday + chrono::Duration::days(7 + target as i64 - 1);
            DateToken {
                day: Some(format_day(resolved)),
                vague: false,
                ambiguous: false,
                note: String::new(),
                matched,
            }
        }
        Some("下下") => {
            let resolved = monday + chrono::Duration::days(14 + target as i64 - 1);
            DateToken {
                day: Some(format_day(resolved)),
                vague: false,
                ambiguous: false,
                note: String::new(),
                matched,
            }
        }
        _ => {
            let resolved = monday + chrono::Duration::days(target as i64 - 1 - 7);
            DateToken {
                day: Some(format_day(resolved)),
                vague: false,
                ambiguous: true,
                note: format!(
                    "{}为过去日期 {}，请核对",
                    matched,
                    format_day(resolved)
                ),
                matched,
            }
        }
    }
}

fn find_date_token(chars: &[char], today: NaiveDate) -> Option<DateToken> {
    let len = chars.len();
    let mut i = 0;
    while i < len {
        // 1) 显式数字日期：YYYY-MM-DD / YYYY/MM/DD / YYYY年M月D日 / M月D日
        if chars[i].is_ascii_digit() && (i == 0 || !chars[i - 1].is_ascii_digit()) {
            if let Some(token) = try_numeric_date(chars, i, today) {
                return Some(token);
            }
        }

        // 2) 星期：周X / 星期X / 礼拜X，可带 下下/下/上/本/这 前缀
        let prefix = if starts_with(chars, i, "下下") {
            Some(("下下", 2))
        } else if starts_with(chars, i, "下") {
            Some(("下", 1))
        } else if starts_with(chars, i, "上") {
            Some(("上", 1))
        } else if starts_with(chars, i, "本") {
            Some(("本", 1))
        } else if starts_with(chars, i, "这") {
            Some(("这", 1))
        } else {
            None
        };
        let (pref_opt, pref_len) = match prefix {
            Some((p, l)) => (Some(p), l),
            None => (None, 0),
        };
        let mut cursor = i + pref_len;
        let wk_len = if starts_with(chars, cursor, "星期") {
            Some(2)
        } else if starts_with(chars, cursor, "礼拜") {
            Some(2)
        } else if starts_with(chars, cursor, "周") {
            Some(1)
        } else {
            None
        };
        if let Some(wk_len) = wk_len {
            let wd_at = cursor + wk_len;
            if wd_at < len {
                if let Some(target) = weekday_from_char(chars[wd_at]) {
                    // 「周1」这类数字仅在没有紧邻更多数字时成立
                    let numeric_boundary = wd_at + 1 >= len || !chars[wd_at + 1].is_ascii_digit();
                    if numeric_boundary {
                        let end = wd_at + 1;
                        let matched = slice_string(chars, i, end);
                        return Some(resolve_weekday(today, matched, pref_opt, target));
                    }
                }
            }
            // 「下周」「本周」等模糊表达
            if pref_opt.is_some() && (wk_len == 1 || starts_with(chars, cursor, "星期") || starts_with(chars, cursor, "礼拜")) {
                let end = cursor + wk_len;
                let matched = slice_string(chars, i, end);
                if matched == "下周" || matched == "下星期" || matched == "下礼拜" || matched == "下下周" {
                    return Some(DateToken {
                        day: None,
                        vague: true,
                        ambiguous: true,
                        note: format!("仅识别到模糊时间“{matched}”，不生成精确日期或时间"),
                        matched,
                    });
                }
            }
            let _ = &mut cursor;
        }

        // 3) 相对日
        for (word, delta) in [
            ("大后天", 3i64),
            ("后天", 2),
            ("明天", 1),
            ("明日", 1),
            ("明晚", 1),
            ("明早", 1),
            ("明晨", 1),
            ("今天", 0),
            ("今日", 0),
            ("今晚", 0),
            ("今早", 0),
            ("昨天", -1),
            ("昨日", -1),
            ("昨晚", -1),
            ("前天", -2),
        ] {
            if starts_with(chars, i, word) {
                let resolved = today + chrono::Duration::days(delta);
                let past = delta < 0;
                let matched = slice_string(chars, i, i + word.chars().count());
                return Some(DateToken {
                    day: Some(format_day(resolved)),
                    vague: false,
                    ambiguous: past,
                    note: if past {
                        format!("{word}是过去日期 {}，请核对", format_day(resolved))
                    } else {
                        String::new()
                    },
                    matched,
                });
            }
        }

        // 4) 其它模糊表达
        for word in [
            "下个月", "下月", "月底", "月初", "过几天", "改天", "回头", "找时间", "改天再说",
            "下周", "下星期", "下礼拜", "这周", "本周",
        ] {
            if starts_with(chars, i, word) {
                let matched = word.to_string();
                return Some(DateToken {
                    day: None,
                    vague: true,
                    ambiguous: true,
                    note: format!("仅识别到模糊时间“{matched}”，不生成精确日期或时间"),
                    matched,
                });
            }
        }
        i += 1;
    }
    None
}

fn try_numeric_date(chars: &[char], i: usize, today: NaiveDate) -> Option<DateToken> {
    let len = chars.len();
    // 纯数字 年-月-日 / 年/月/日
    if i + 10 <= len && chars[i + 4] == '-' || (i + 10 <= len && chars[i + 4] == '/') {
        let sep = chars[i + 4];
        let valid_pattern = chars[i..i + 4].iter().all(|c| c.is_ascii_digit())
            && chars[i + 5..i + 7].iter().all(|c| c.is_ascii_digit())
            && chars[i + 7] == sep
            && chars[i + 8..i + 10].iter().all(|c| c.is_ascii_digit());
        if valid_pattern {
            let year: i32 = slice_string(chars, i, i + 4).parse().ok()?;
            let month: u32 = slice_string(chars, i + 5, i + 7).parse().ok()?;
            let day: u32 = slice_string(chars, i + 8, i + 10).parse().ok()?;
            let resolved = NaiveDate::from_ymd_opt(year, month, day)?;
            let matched = slice_string(chars, i, i + 10);
            let past = resolved < today;
            return Some(DateToken {
                day: Some(format_day(resolved)),
                vague: false,
                ambiguous: past,
                note: if past {
                    format!("{matched} 早于参考日期，请核对")
                } else {
                    String::new()
                },
                matched,
            });
        }
    }

    // 支持 YYYY/M/D（月日不补零）
    if i + 8 <= len && chars[i..i + 4].iter().all(|c| c.is_ascii_digit()) {
        let sep = chars[i + 4];
        if sep == '-' || sep == '/' {
            let (month, after_month) = read_ascii_digits(chars, i + 5, 2);
            if let Some(month) = month {
                if after_month < len && chars[after_month] == sep {
                    let (day, end) = read_ascii_digits(chars, after_month + 1, 2);
                    if let Some(day) = day {
                        let boundary = end >= len || !chars[end].is_ascii_digit();
                        if boundary {
                            let year: i32 = slice_string(chars, i, i + 4).parse().ok()?;
                            if let Some(resolved) =
                                NaiveDate::from_ymd_opt(year, month as u32, day as u32)
                            {
                                let matched = slice_string(chars, i, end);
                                let past = resolved < today;
                                return Some(DateToken {
                                    day: Some(format_day(resolved)),
                                    vague: false,
                                    ambiguous: past,
                                    note: if past {
                                        format!("{matched} 早于参考日期，请核对")
                                    } else {
                                        String::new()
                                    },
                                    matched,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    // YYYY年M月D日 / M月D日
    let (year_opt, after_year) = if i + 5 <= len
        && chars[i..i + 4].iter().all(|c| c.is_ascii_digit())
        && chars[i + 4] == '年'
    {
        let year: i32 = slice_string(chars, i, i + 4).parse().ok()?;
        (Some(year), i + 5)
    } else {
        (None, i)
    };
    let (month, after_month) = read_ascii_digits(chars, after_year, 2);
    let month = month?;
    if after_month >= len || chars[after_month] != '月' {
        return None;
    }
    let (day, after_day) = read_ascii_digits(chars, after_month + 1, 2);
    let day = day?;
    if after_day >= len || (chars[after_day] != '日' && chars[after_day] != '号') {
        return None;
    }
    let end = after_day + 1;
    let matched = slice_string(chars, i, end);
    match year_opt {
        Some(year) => {
            let resolved = NaiveDate::from_ymd_opt(year, month as u32, day as u32)?;
            let past = resolved < today;
            Some(DateToken {
                day: Some(format_day(resolved)),
                vague: false,
                ambiguous: past,
                note: if past {
                    format!("{matched} 早于参考日期，请核对")
                } else {
                    String::new()
                },
                matched,
            })
        }
        None => {
            let mut year = today.year();
            let mut resolved = NaiveDate::from_ymd_opt(year, month as u32, day as u32)?;
            let mut rolled = false;
            if resolved < today {
                year += 1;
                resolved = NaiveDate::from_ymd_opt(year, month as u32, day as u32)?;
                rolled = true;
            }
            Some(DateToken {
                day: Some(format_day(resolved)),
                vague: false,
                ambiguous: rolled,
                note: if rolled {
                    format!(
                        "今年 {month}月{day}日已过，按 {} 解析，请核对",
                        format_day(resolved)
                    )
                } else {
                    String::new()
                },
                matched,
            })
        }
    }
}

/// 解析“点/时”之后的分钟部分：半 / 一刻 / 三刻 / N分 / 整 / 缺省。
fn parse_minutes(chars: &[char], at: usize) -> (u32, usize) {
    let len = chars.len();
    let j = skip_spaces(chars, at);
    if j < len {
        if chars[j] == '半' {
            return (30, j + 1);
        }
        if starts_with(chars, j, "一刻") {
            return (15, j + 2);
        }
        if starts_with(chars, j, "三刻") {
            return (45, j + 2);
        }
        if chars[j] == '整' {
            return (0, j + 1);
        }
        // 数字分钟
        if chars[j].is_ascii_digit() {
            let (minute, after) = read_ascii_digits(chars, j, 2);
            if let Some(minute) = minute {
                if minute <= 59 {
                    let mut end = after;
                    if end < len && chars[end] == '分' {
                        end += 1;
                    }
                    return (minute as u32, end);
                }
            }
        }
        // 中文数字分钟，必须带“分”避免误吃后面的正文
        if CN_NUMERALS.contains(chars[j]) {
            let mut k = j;
            while k < len && k - j < 3 && CN_NUMERALS.contains(chars[k]) {
                k += 1;
            }
            if k < len && chars[k] == '分' {
                if let Some(minute) = parse_cn_number(&chars[j..k]) {
                    if (0..=59).contains(&minute) {
                        return (minute as u32, k + 1);
                    }
                }
            }
        }
    }
    (0, at)
}

/// 在 `at` 处解析一个钟点：`16:00`、`16 点`、`三点`、`3点30分`、`3点半` 等。
/// 返回 (hour, minute, end, matched)。
fn parse_clock(chars: &[char], at: usize) -> Option<(u32, u32, usize, String)> {
    let len = chars.len();
    if at >= len {
        return None;
    }
    let prev = if at > 0 { Some(chars[at - 1]) } else { None };
    // 日期或更长数字/中文数字的后半段不能被误认为钟点
    if let Some(p) = prev {
        if p.is_ascii_digit() || p == ':' || CN_NUMERALS.contains(p) {
            return None;
        }
    }

    // 分支 A：HH:MM
    if chars[at].is_ascii_digit() {
        let (hour_opt, after_hour) = read_ascii_digits(chars, at, 2);
        let hour = hour_opt?;
        if after_hour < len && chars[after_hour] == ':' {
            let (minute_opt, after_min) = read_ascii_digits(chars, after_hour + 1, 2);
            if let Some(minute) = minute_opt {
                // 恰好两位分钟且后面不再紧跟数字
                let two_digits = after_min == after_hour + 3;
                let boundary = after_min >= len || !chars[after_min].is_ascii_digit();
                if two_digits && boundary && hour <= 23 && minute <= 59 {
                    let matched = slice_string(chars, at, after_min);
                    return Some((hour as u32, minute as u32, after_min, matched));
                }
            }
        }
        // 分支 B：数字 + 点/时（允许“16 点”中间有空格）
        let after_space = skip_spaces(chars, after_hour);
        if after_space < len && (chars[after_space] == '点' || chars[after_space] == '时') {
            if hour <= 23 {
                let (minute, end) = parse_minutes(chars, after_space + 1);
                let matched = slice_string(chars, at, end);
                return Some((hour as u32, minute, end, matched));
            }
        }
        return None;
    }

    // 分支 C：中文数字 + 点/时
    if CN_NUMERALS.contains(chars[at]) {
        let mut k = at;
        while k < len && k - at < 3 && CN_NUMERALS.contains(chars[k]) {
            k += 1;
        }
        // 找到“点/时”之前的最后一个位置（中文数字串中不会含点/时，因此直接看 k）
        if k < len && (chars[k] == '点' || chars[k] == '时') {
            // 尝试所有可能的前缀长度？中文数字最多 3 字，如“二十三”
            let hour_val = parse_cn_number(&chars[at..k])?;
            if (0..=23).contains(&hour_val) {
                let (minute, end) = parse_minutes(chars, k + 1);
                let matched = slice_string(chars, at, end);
                return Some((hour_val as u32, minute, end, matched));
            }
        }
    }
    None
}

const PERIODS: [&str; 15] = [
    "上午", "早上", "早晨", "凌晨", "下午", "傍晚", "晚上", "夜里", "中午", "今晚", "明晚",
    "明早", "今早", "明晨", "晚上",
];

fn find_time_token(chars: &[char]) -> Option<TimeToken> {
    let len = chars.len();
    let mut i = 0;
    while i < len {
        // 时段前缀 + 钟点
        for period in PERIODS {
            if starts_with(chars, i, period) {
                let after_period = skip_spaces(chars, i + period.chars().count());
                if let Some((mut hour, minute, end, _clock_matched)) = parse_clock(chars, after_period) {
                    let mut ambiguous = false;
                    let mut note = String::new();
                    match period {
                        "下午" | "傍晚" | "晚上" | "夜里" | "今晚" | "明晚" => {
                            if hour < 12 {
                                hour += 12;
                            } else if hour == 12 && (period == "晚上" || period == "夜里") {
                                ambiguous = true;
                                note = "“晚上12点”存在跨日歧义，请核对具体日期".to_string();
                            }
                        }
                        "中午" => {
                            if hour < 12 {
                                hour += 12;
                            }
                        }
                        "凌晨" => {
                            if hour == 12 {
                                hour = 0;
                            }
                        }
                        "上午" | "早上" | "早晨" | "明早" | "今早" | "明晨" => {
                            if hour == 12 {
                                ambiguous = true;
                                note = "“上午12点”存在正午/午夜歧义，请核对".to_string();
                            }
                        }
                        _ => {}
                    }
                    if hour <= 23 && minute <= 59 {
                        return Some(TimeToken {
                            hour,
                            minute,
                            start: i,
                            end,
                            ambiguous,
                            note,
                        });
                    }
                }
            }
        }

        // 无时段前缀的钟点
        if let Some((mut hour, minute, end, _clock_matched)) = parse_clock(chars, i) {
            let mut ambiguous = false;
            let mut note = String::new();
            if (1..=6).contains(&hour) {
                hour += 12;
                ambiguous = true;
                note = format!(
                    "未指明上午或下午，暂按下午 {hour:02}:{minute:02} 解析，请核对"
                );
            }
            return Some(TimeToken {
                hour,
                minute,
                start: i,
                end,
                ambiguous,
                note,
            });
        }
        i += 1;
    }
    None
}

fn find_reminder_token(chars: &[char]) -> Option<ReminderToken> {
    let len = chars.len();
    let mut i = 0;
    while i < len {
        if starts_with(chars, i, "提前") {
            let j = skip_spaces(chars, i + 2);
            let mut cursor = j;
            let mut amount: Option<i64> = None;
            let mut half = false;

            if cursor < len && chars[cursor] == '半' {
                half = true;
                cursor += 1;
            } else if cursor < len && chars[cursor].is_ascii_digit() {
                if let (Some(v), after) = read_ascii_digits(chars, cursor, 3) {
                    amount = Some(v);
                    cursor = after;
                }
            } else if cursor < len && CN_NUMERALS.contains(chars[cursor]) {
                let mut k = cursor;
                while k < len && k - cursor < 3 && CN_NUMERALS.contains(chars[k]) {
                    k += 1;
                }
                if let Some(v) = parse_cn_number(&chars[cursor..k]) {
                    amount = Some(v);
                    cursor = k;
                }
            }

            let mut unit_minutes: Option<i64> = None;
            let mut after_unit = cursor;
            let unit_start = skip_spaces(chars, cursor);
            // 可选的量词“个”
            let had_ge = unit_start < len && chars[unit_start] == '个';
            if half {
                let unit_at = if had_ge { unit_start + 1 } else { unit_start };
                if starts_with(chars, unit_at, "小时") || starts_with(chars, unit_at, "钟头") {
                    amount = Some(30);
                    half = false;
                    after_unit = unit_at + 2;
                    unit_minutes = None; // 已按 30 分钟计
                }
            }
            if half {
                // “提前半”后没有合法单位，忽略
                i += 1;
                continue;
            }
            if after_unit == cursor {
                let unit_at = if had_ge { unit_start + 1 } else { unit_start };
                if starts_with(chars, unit_at, "分钟") {
                    unit_minutes = Some(1);
                    after_unit = unit_at + 2;
                } else if starts_with(chars, unit_at, "分") {
                    unit_minutes = Some(1);
                    after_unit = unit_at + 1;
                } else if starts_with(chars, unit_at, "小时") {
                    unit_minutes = Some(60);
                    after_unit = unit_at + 2;
                } else if starts_with(chars, unit_at, "钟头") {
                    unit_minutes = Some(60);
                    after_unit = unit_at + 2;
                } else if starts_with(chars, unit_at, "天") {
                    unit_minutes = Some(1440);
                    after_unit = unit_at + 1;
                } else if starts_with(chars, unit_at, "周") || starts_with(chars, unit_at, "星期") {
                    unit_minutes = Some(7 * 1440);
                    after_unit = unit_at
                        + if starts_with(chars, unit_at, "星期") { 2 } else { 1 };
                } else {
                    i += 1;
                    continue;
                }
            }
            let Some(amount) = amount else {
                i += 1;
                continue;
            };
            if amount <= 0 {
                i += 1;
                continue;
            }
            let minutes = if half {
                30
            } else {
                match unit_minutes {
                    Some(unit) => amount.saturating_mul(unit),
                    None => 30, // 半小时已在上面折算
                }
            };
            let mut end = after_unit;
            if starts_with(chars, end, "提醒") {
                end += 2;
            }
            let matched = slice_string(chars, i, end);
            return Some(ReminderToken {
                offset_minutes: minutes,
                matched,
            });
        }
        i += 1;
    }
    None
}

fn deadline_after(chars: &[char], end: usize) -> bool {
    let at = skip_spaces(chars, end);
    if starts_with(chars, at, "之前") || starts_with(chars, at, "以前") || starts_with(chars, at, "截止")
    {
        return true;
    }
    // 单独“前”表示截止，但排除“前往/前面/前后/前提/提前”等非截止用法；
    // “前提交/前提出”等是“前”+动词，仍按截止处理。
    if at < chars.len() && chars[at] == '前' {
        let next = chars.get(at + 1).copied();
        let after_next = chars.get(at + 2).copied();
        let noun_qianti = next == Some('提')
            && !matches!(
                after_next,
                Some('交') | Some('出') | Some('供') | Some('议') | Some('醒') | Some('到')
            );
        if !noun_qianti
            && !matches!(next, Some('往') | Some('面') | Some('后') | Some('台') | Some('天') | Some('年'))
        {
            return true;
        }
    }
    false
}

/// 解析自然语言日期与时间，返回可核对候选；绝不写入数据库，也不擅自推断含糊表达。
///
/// `reference_ms` 是相对日期的基准时刻（用户输入或截图采集时刻），默认当前时刻。
pub fn parse_time_text(input: &str, reference_ms: Option<i64>, tz_name: Option<&str>) -> Result<ParseResult> {
    let normalized = normalize_text(input);
    let zone = parse_tz(tz_name.unwrap_or(crate::util::DEFAULT_TZ))?;
    let reference = reference_ms.unwrap_or_else(now_ms);
    let today_str = local_date(reference, zone);
    let today = parse_date(&today_str)?;
    if normalized.is_empty() {
        return Ok(ParseResult {
            input: input.to_string(),
            normalized_text: normalized,
            has_explicit_date: false,
            has_explicit_time: false,
            candidates: Vec::new(),
        });
    }
    let chars: Vec<char> = normalized.chars().collect();

    let date_token = find_date_token(&chars, today);
    let time_token = find_time_token(&chars);
    let reminder = find_reminder_token(&chars);

    let has_explicit_date = date_token.as_ref().map(|t| t.day.is_some()).unwrap_or(false);
    let has_explicit_time = time_token.is_some();

    // 仅识别到模糊日期（如“下周找时间看看”）：不生成精确日期或时间
    if let Some(token) = date_token.as_ref() {
        if token.vague && time_token.is_none() {
            let raw = input.to_string();
            return Ok(ParseResult {
                input: input.to_string(),
                normalized_text: normalized,
                has_explicit_date: false,
                has_explicit_time: false,
                candidates: vec![ParsedCandidate {
                    kind: None,
                    day: None,
                    time: None,
                    starts_at: None,
                    due_at: None,
                    remind_at: None,
                    is_ambiguous: true,
                    matched_text: token.matched.clone(),
                    reason: token.note.clone(),
                    raw,
                }],
            });
        }
    }

    if date_token.is_none() && time_token.is_none() {
        return Ok(ParseResult {
            input: input.to_string(),
            normalized_text: normalized,
            has_explicit_date: false,
            has_explicit_time: false,
            candidates: Vec::new(),
        });
    }

    let mut notes: Vec<String> = Vec::new();
    let mut ambiguous = false;

    // 1) 确定日期
    let (day, day_explicit): (String, bool) = match date_token.as_ref().and_then(|t| t.day.clone()) {
        Some(day) => {
            if let Some(token) = date_token.as_ref() {
                if token.ambiguous {
                    ambiguous = true;
                }
                if !token.note.is_empty() {
                    notes.push(token.note.clone());
                }
            }
            (day, true)
        }
        None => {
            // 只有时刻没有日期：按最近的未来时刻解析，并标记需核对
            let tt = time_token.as_ref().expect("无日期时必然存在时刻");
            let current_hhmm = local_time(reference, zone);
            let current_date = today_str.clone();
            let candidate_hhmm = format!("{:02}:{:02}", tt.hour, tt.minute);
            let day = if candidate_hhmm.as_str() > current_hhmm.as_str() {
                current_date
            } else {
                format_day(today + chrono::Duration::days(1))
            };
            ambiguous = true;
            notes.push(format!(
                "未指定日期，按最近的 {day} {candidate_hhmm} 解析，请核对"
            ));
            (day, false)
        }
    };
    let _ = day_explicit;

    // 2) 时刻与截止标记
    let time_string = time_token
        .as_ref()
        .map(|t| format!("{:02}:{:02}", t.hour, t.minute));
    if let Some(t) = time_token.as_ref() {
        if t.ambiguous {
            ambiguous = true;
        }
        if !t.note.is_empty() {
            notes.push(t.note.clone());
        }
    }

    let deadline_from_time = time_token
        .as_ref()
        .map(|t| deadline_after(&chars, t.end))
        .unwrap_or(false);
    let deadline_from_date = date_token
        .as_ref()
        .map(|t| {
            let end = find_subslice(&chars, &t.matched)
                .map(|pos| pos + t.matched.chars().count())
                .unwrap_or(chars.len());
            deadline_after(&chars, end)
        })
        .unwrap_or(false);

    let anchor_ms = match (&time_string, &day) {
        (Some(time), day) => Some(local_ms(day, Some(time), zone)?),
        _ => None,
    };

    let (kind, starts_at, due_at, reason) = if deadline_from_time && anchor_ms.is_some() {
        (
            Some(ItemKind::Todo),
            None,
            anchor_ms,
            "截止待办候选（含具体截止时刻），加入前请核对",
        )
    } else if deadline_from_date && !deadline_from_time {
        // 仅有日期 + “前”：不推断 23:59 或 17:00
        ambiguous = true;
        notes.push(format!(
            "“前”只给出日期 {day}，未指定具体截止时刻；不推断为 23:59 或 17:00，请补充时间或另设计划日"
        ));
        (
            Some(ItemKind::Todo),
            None,
            None,
            "截止待办候选（仅日期，无具体时刻）",
        )
    } else if let Some(anchor) = anchor_ms {
        (
            Some(ItemKind::Event),
            Some(anchor),
            None,
            "固定事件候选（展示具体日期与时间）；未要求时不自动开启提醒",
        )
    } else {
        (
            Some(ItemKind::Todo),
            None,
            None,
            "待办候选（计划日，无具体时刻）",
        )
    };

    // 3) 提前提醒
    let mut remind_at: Option<i64> = None;
    if let Some(r) = reminder.as_ref() {
        if let Some(anchor) = starts_at.or(due_at) {
            let remind_ms = anchor - r.offset_minutes * 60_000;
            remind_at = Some(remind_ms);
            let clock = local_time(remind_ms, zone);
            let day_text = local_date(remind_ms, zone);
            notes.push(format!(
                "识别到“{}”：提醒时间 {day_text} {clock}（提前 {} 分钟）",
                r.matched, r.offset_minutes
            ));
        } else {
            ambiguous = true;
            notes.push(format!(
                "识别到“{}”，但缺少具体时刻，未计算提醒时间",
                r.matched
            ));
        }
    }

    // 4) 命中片段：覆盖日期、时刻与“前/提醒”所在区间
    let mut span_start = usize::MAX;
    let mut span_end = 0usize;
    if let Some(t) = date_token.as_ref() {
        if let Some(pos) = find_subslice(&chars, &t.matched) {
            span_start = span_start.min(pos);
            span_end = span_end.max(pos + t.matched.chars().count());
        }
    }
    if let Some(t) = time_token.as_ref() {
        span_start = span_start.min(t.start);
        span_end = span_end.max(t.end);
    }
    if deadline_from_time || deadline_from_date {
        let base = if deadline_from_time {
            time_token.as_ref().map(|t| t.end).unwrap_or(0)
        } else {
            date_token
                .as_ref()
                .map(|t| {
                    let pos = find_subslice(&chars, &t.matched).unwrap_or(0);
                    pos + t.matched.chars().count()
                })
                .unwrap_or(0)
        };
        let at = skip_spaces(&chars, base);
        let mut end = at;
        for w in ["之前", "以前", "截止", "前"] {
            if starts_with(&chars, at, w) {
                end = at + w.chars().count();
                break;
            }
        }
        span_end = span_end.max(end);
    }
    if let Some(r) = reminder.as_ref() {
        if let Some(pos) = find_subslice(&chars, &r.matched) {
            span_start = span_start.min(pos);
            span_end = span_end.max(pos + r.matched.chars().count());
        }
    }
    let matched_text = if span_start != usize::MAX && span_end > span_start {
        slice_string(&chars, span_start, span_end)
    } else {
        String::new()
    };

    let mut full_reason = reason.to_string();
    for note in &notes {
        if note.is_empty() {
            continue;
        }
        full_reason.push_str("；");
        full_reason.push_str(note);
    }

    let raw = input.to_string();
    let candidate = ParsedCandidate {
        kind,
        day: Some(day),
        time: time_string,
        starts_at,
        due_at,
        remind_at,
        is_ambiguous: ambiguous,
        matched_text,
        reason: full_reason,
        raw,
    };

    Ok(ParseResult {
        input: input.to_string(),
        normalized_text: normalized,
        has_explicit_date,
        has_explicit_time,
        candidates: vec![candidate],
    })
}

fn find_subslice(haystack: &[char], needle: &str) -> Option<usize> {
    let target: Vec<char> = needle.chars().collect();
    if target.is_empty() || target.len() > haystack.len() {
        return None;
    }
    (0..=haystack.len() - target.len()).find(|&i| haystack[i..i + target.len()] == target[..])
}

/// 供测试与诊断：默认时区解析（不依赖系统时钟的参考时刻由调用方传入）。
pub fn parse_time_at(input: &str, reference_date: &str, reference_time: &str) -> Result<ParseResult> {
    let tz = crate::util::DEFAULT_TZ;
    let ms = local_ms(reference_date, Some(reference_time), parse_tz(tz)?)?;
    parse_time_text(input, Some(ms), Some(tz))
}

pub fn ensure_timezone(name: &str) -> Result<()> {
    parse_tz(name).map(|_| ()).map_err(|_| ApiError::validation(format!("无法识别的时区：{name}")))
}

#[allow(dead_code)]
fn weekday_of(day: NaiveDate) -> Weekday {
    day.weekday()
}

#[cfg(test)]
mod tests {
    use super::*;

    // 参考时刻：2026-12-20（周日）10:00，Asia/Shanghai
    fn parse(input: &str) -> ParseResult {
        parse_time_at(input, "2026-12-20", "10:00").unwrap()
    }

    #[test]
    fn tomorrow_15_event_without_reminder() {
        let result = parse("明天 15 点开会");
        assert!(result.has_explicit_date);
        assert!(result.has_explicit_time);
        let c = &result.candidates[0];
        assert_eq!(c.kind, Some(ItemKind::Event));
        assert_eq!(c.day.as_deref(), Some("2026-12-21"));
        assert_eq!(c.time.as_deref(), Some("15:00"));
        let expected = local_ms("2026-12-21", Some("15:00"), parse_tz("Asia/Shanghai").unwrap()).unwrap();
        assert_eq!(c.starts_at, Some(expected));
        assert_eq!(c.due_at, None);
        assert_eq!(c.remind_at, None, "没有提醒指令时不擅自开启闹钟");
        assert!(!c.is_ambiguous);
    }

    #[test]
    fn explicit_command_event_with_30_min_reminder() {
        let result = parse("明天下午三点开会，提前半小时提醒我");
        let c = &result.candidates[0];
        assert_eq!(c.kind, Some(ItemKind::Event));
        assert_eq!(c.day.as_deref(), Some("2026-12-21"));
        assert_eq!(c.time.as_deref(), Some("15:00"));
        let zone = parse_tz("Asia/Shanghai").unwrap();
        let start = local_ms("2026-12-21", Some("15:00"), zone).unwrap();
        assert_eq!(c.starts_at, Some(start));
        assert_eq!(c.remind_at, Some(start - 30 * 60_000));
        assert_eq!(local_time(c.remind_at.unwrap(), zone), "14:30");
    }

    #[test]
    fn friday_16_deadline_todo() {
        // 2026-12-20 是周日，最近的周五是 2026-12-25
        let result = parse("周五 16 点前交报价");
        let c = &result.candidates[0];
        assert_eq!(c.kind, Some(ItemKind::Todo));
        assert_eq!(c.day.as_deref(), Some("2026-12-25"));
        assert_eq!(c.time.as_deref(), Some("16:00"));
        assert_eq!(c.starts_at, None);
        let zone = parse_tz("Asia/Shanghai").unwrap();
        assert_eq!(
            c.due_at,
            Some(local_ms("2026-12-25", Some("16:00"), zone).unwrap())
        );
        // 本周五已过 → 必须标记歧义并给出具体候选日
        assert!(c.is_ambiguous);
        assert!(c.reason.contains("2026-12-25"));
    }

    #[test]
    fn friday_deadline_without_time_keeps_date_only() {
        let result = parse("周五前问老王");
        assert!(result.has_explicit_date);
        assert!(!result.has_explicit_time);
        let c = &result.candidates[0];
        assert_eq!(c.kind, Some(ItemKind::Todo));
        assert_eq!(c.day.as_deref(), Some("2026-12-25"));
        assert_eq!(c.time, None);
        assert_eq!(c.due_at, None, "不得推断周四 23:59 或周五 17:00");
        assert_eq!(c.starts_at, None);
        assert!(c.is_ambiguous);
        assert!(c.reason.contains("23:59"));
        assert!(c.reason.contains("17:00"));
    }

    #[test]
    fn next_week_vague_does_not_invent_precise_time() {
        let result = parse("下周找时间看看");
        assert!(!result.has_explicit_date);
        assert!(!result.has_explicit_time);
        assert_eq!(result.candidates.len(), 1);
        let c = &result.candidates[0];
        assert_eq!(c.kind, None);
        assert_eq!(c.day, None);
        assert_eq!(c.time, None);
        assert_eq!(c.starts_at, None);
        assert_eq!(c.due_at, None);
        assert!(c.is_ambiguous);
        assert_eq!(c.matched_text, "下周");
    }

    #[test]
    fn plain_text_returns_no_candidates() {
        let result = parse("老王说税率暂按 6% 不要对外说");
        assert!(result.candidates.is_empty());
        assert!(!result.has_explicit_date);
        assert!(!result.has_explicit_time);
    }

    #[test]
    fn weekday_on_monday_is_not_ambiguous() {
        let zone = parse_tz("Asia/Shanghai").unwrap();
        let reference = local_ms("2026-12-21", Some("09:00"), zone).unwrap(); // 周一
        let result = parse_time_text("周五 16 点前交报价", Some(reference), Some("Asia/Shanghai")).unwrap();
        let c = &result.candidates[0];
        assert_eq!(c.day.as_deref(), Some("2026-12-25"));
        assert!(!c.is_ambiguous);
    }

    #[test]
    fn explicit_date_and_clock() {
        let result = parse("12月25日 16:00 前提交");
        let c = &result.candidates[0];
        assert_eq!(c.kind, Some(ItemKind::Todo));
        assert_eq!(c.day.as_deref(), Some("2026-12-25"));
        assert_eq!(c.time.as_deref(), Some("16:00"));
        assert_eq!(c.due_at.is_some(), true);
    }

    #[test]
    fn passed_month_day_rolls_to_next_year_and_flags() {
        let result = parse("3月5日交房租");
        let c = &result.candidates[0];
        assert_eq!(c.day.as_deref(), Some("2027-03-05"));
        assert!(c.is_ambiguous);
        assert!(c.reason.contains("2027-03-05"));
    }

    #[test]
    fn time_only_resolves_to_nearest_future_and_flags() {
        // 参考 10:00，16:00 尚未到 → 今天
        let result = parse("16:00 前交报价");
        let c = &result.candidates[0];
        assert_eq!(c.kind, Some(ItemKind::Todo));
        assert_eq!(c.day.as_deref(), Some("2026-12-20"));
        assert!(c.is_ambiguous);
        // 参考 10:00，09:00 已过 → 明天
        let result = parse("9 点前交报价");
        let c = &result.candidates[0];
        assert_eq!(c.day.as_deref(), Some("2026-12-21"));
        assert_eq!(c.time.as_deref(), Some("09:00"));
    }

    #[test]
    fn bare_early_hour_is_ambiguous_pm() {
        let result = parse("明天3点开会");
        let c = &result.candidates[0];
        assert_eq!(c.time.as_deref(), Some("15:00"));
        assert!(c.is_ambiguous);
        assert!(c.reason.contains("未指明上午或下午"));
    }

    #[test]
    fn never_matches_amounts_as_clock() {
        let result = parse("报价单金额 12,800.50 元，税率 6%，12月25日确认");
        let c = &result.candidates[0];
        assert_eq!(c.day.as_deref(), Some("2026-12-25"));
        assert_eq!(c.time, None, "金额与百分比不是时刻");
    }

    #[test]
    fn chinese_minutes_and_half() {
        let zone = parse_tz("Asia/Shanghai").unwrap();
        let result = parse("明天下午三点半开会");
        assert_eq!(
            result.candidates[0].starts_at,
            Some(local_ms("2026-12-21", Some("15:30"), zone).unwrap())
        );
        let result = parse("明天上午九点二十分出发");
        assert_eq!(result.candidates[0].time.as_deref(), Some("09:20"));
        let result = parse("明早八点一刻出发");
        assert_eq!(result.candidates[0].time.as_deref(), Some("08:15"));
    }

    #[test]
    fn next_friday_and_this_friday() {
        // 参考日 2026-12-20 是周日（本周 12-14 ~ 12-20），下周五为 2026-12-25。
        let result = parse("下周五交报告");
        assert_eq!(result.candidates[0].day.as_deref(), Some("2026-12-25"));
        assert!(!result.candidates[0].is_ambiguous);
        let result = parse("本周五交报告");
        assert_eq!(result.candidates[0].day.as_deref(), Some("2026-12-18"));
        assert!(result.candidates[0].is_ambiguous);
    }

    #[test]
    fn reminder_kept_original_text_on_candidate() {
        let result = parse("//明天下午三点开会，提前半小时提醒我");
        let c = &result.candidates[0];
        assert_eq!(c.raw, "//明天下午三点开会，提前半小时提醒我");
        assert!(c.matched_text.contains("明天"));
        assert!(c.matched_text.contains("提前半小时"));
        assert!(c.remind_at.is_some());
    }
}
