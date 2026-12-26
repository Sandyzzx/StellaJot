use crate::error::{ApiError, Result};
use chrono::{Datelike, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Timelike};
use chrono_tz::Tz;
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_TZ: &str = "Asia/Shanghai";

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn parse_tz(name: &str) -> Result<Tz> {
    name.parse::<Tz>()
        .map_err(|_| ApiError::validation(format!("无法识别的 IANA 时区：{name}")))
}

pub fn local_datetime(ms: i64, tz: Tz) -> chrono::DateTime<Tz> {
    match tz.timestamp_millis_opt(ms) {
        LocalResult::Single(dt) => dt,
        LocalResult::Ambiguous(dt, _) => dt,
        LocalResult::None => tz.timestamp_millis_opt(0).single().unwrap_or_else(|| {
            tz.with_ymd_and_hms(1970, 1, 1, 0, 0, 0)
                .single()
                .expect("epoch 必须是合法本地时间")
        }),
    }
}

pub fn local_date(ms: i64, tz: Tz) -> String {
    local_datetime(ms, tz).format("%Y-%m-%d").to_string()
}

pub fn local_hour(ms: i64, tz: Tz) -> u32 {
    local_datetime(ms, tz).hour()
}

pub fn local_time(ms: i64, tz: Tz) -> String {
    local_datetime(ms, tz).format("%H:%M").to_string()
}

pub fn parse_date(date: &str) -> Result<NaiveDate> {
    NaiveDate::parse_from_str(date, "%Y-%m-%d")
        .map_err(|_| ApiError::validation(format!("日期必须为 YYYY-MM-DD：{date}")))
}

pub fn parse_time(time: &str) -> Result<NaiveTime> {
    NaiveTime::parse_from_str(time, "%H:%M")
        .or_else(|_| NaiveTime::parse_from_str(time, "%H:%M:%S"))
        .map_err(|_| ApiError::validation(format!("时刻必须为 HH:MM：{time}")))
}

pub fn local_ms(date: &str, time: Option<&str>, tz: Tz) -> Result<i64> {
    let day = parse_date(date)?;
    let clock = match time {
        Some(value) => parse_time(value)?,
        None => NaiveTime::from_hms_opt(0, 0, 0).expect("00:00 合法"),
    };
    let naive = NaiveDateTime::new(day, clock);
    match tz.from_local_datetime(&naive) {
        LocalResult::Single(dt) => Ok(dt.timestamp_millis()),
        LocalResult::Ambiguous(earlier, _) => Ok(earlier.timestamp_millis()),
        LocalResult::None => Err(ApiError::validation(format!(
            "本地时间不存在（夏令时跳变）：{date} {clock}"
        ))),
    }
}

pub fn add_days(date: &str, days: i64) -> Result<String> {
    let day = parse_date(date)?;
    let shifted = day
        .checked_add_signed(chrono::Duration::days(days))
        .ok_or_else(|| ApiError::validation("日期溢出"))?;
    Ok(shifted.format("%Y-%m-%d").to_string())
}

pub fn days_between(from: &str, to: &str) -> Result<i64> {
    let a = parse_date(from)?;
    let b = parse_date(to)?;
    Ok((b - a).num_days())
}

/// 统一全半角、大小写、OCR 换行与冗余空白。检索投影与查询词共用同一归一化器。
pub fn normalize_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut last_space = true;
    for ch in input.chars() {
        let mapped = match ch {
            '\u{3000}' => ' ',
            '\u{00A0}' => ' ',
            '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}' => continue,
            '，' | '、' | '；' => ',',
            '。' => '.',
            '！' => '!',
            '？' => '?',
            '：' => ':',
            '（' => '(',
            '）' => ')',
            '【' | '〔' => '[',
            '】' | '〕' => ']',
            '“' | '”' | '「' | '」' | '『' | '』' => '"',
            '‘' | '’' => '\'',
            '—' | '–' | '－' => '-',
            '…' => '.',
            '·' => '.',
            c if ('\u{FF01}'..='\u{FF5E}').contains(&c) => {
                char::from_u32(c as u32 - 0xFEE0).unwrap_or(c)
            }
            c => c,
        };
        if mapped.is_whitespace() {
            if !last_space {
                out.push(' ');
                last_space = true;
            }
        } else {
            for lower in mapped.to_lowercase() {
                out.push(lower);
            }
            last_space = false;
        }
    }
    out.trim().to_string()
}

/// 把查询拆成归一化后的词；保留重复词用于诊断，不用于 SQL 参数（避免重复条件）。
pub fn query_terms(query: &str) -> Vec<String> {
    let normalized = normalize_text(query);
    let mut terms = Vec::new();
    for term in normalized.split(' ').filter(|t| !t.is_empty()) {
        if !terms.iter().any(|existing| existing == term) {
            terms.push(term.to_string());
        }
    }
    terms
}

pub fn char_count(text: &str) -> usize {
    text.chars().count()
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

pub fn safe_filename(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if !ch.is_control() && (ch.is_alphanumeric() || matches!(ch, '-' | '_' | ' ' | '.' | '·')) {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    let truncated: String = out
        .trim()
        .trim_matches('.')
        .trim()
        .chars()
        .take(60)
        .collect();
    let cleaned = truncated.trim().trim_matches('.').trim();
    if cleaned.is_empty() {
        return "untitled".to_string();
    }
    let stem = cleaned.split('.').next().unwrap_or(cleaned).to_ascii_uppercase();
    let is_windows_reserved = matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if is_windows_reserved {
        format!("_{cleaned}")
    } else {
        cleaned.to_string()
    }
}

pub fn bool_int(value: bool) -> i64 {
    if value {
        1
    } else {
        0
    }
}

pub fn date_of_ms_or(ms: Option<i64>, tz: Tz, fallback: &str) -> String {
    ms.map(|value| local_date(value, tz))
        .unwrap_or_else(|| fallback.to_string())
}

pub fn json_number(value: &serde_json::Value) -> Option<i64> {
    value.as_i64().or_else(|| value.as_u64().map(|v| v as i64))
}

pub fn json_bool(value: &serde_json::Value) -> Option<bool> {
    value.as_bool()
}

/// 标准 Base64 编码（带 `=` 填充），用于安全预览与字节附件传输。
pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = chunk.get(1).copied().unwrap_or(0);
        let b2 = chunk.get(2).copied().unwrap_or(0);
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn b64_value(byte: u8) -> Option<u32> {
    match byte {
        b'A'..=b'Z' => Some((byte - b'A') as u32),
        b'a'..=b'z' => Some((byte - b'a' + 26) as u32),
        b'0'..=b'9' => Some((byte - b'0' + 52) as u32),
        b'+' | b'-' => Some(62),
        b'/' | b'_' => Some(63),
        _ => None,
    }
}

/// 严格标准 Base64 解码：忽略 ASCII 空白，拒绝非法字符、错误长度与非法填充。
pub fn base64_decode(input: &str) -> std::result::Result<Vec<u8>, String> {
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.is_empty() {
        return Ok(Vec::new());
    }
    if clean.len() % 4 != 0 {
        return Err("base64 长度必须是 4 的倍数".to_string());
    }
    let total_chunks = clean.len() / 4;
    let mut out = Vec::with_capacity(total_chunks * 3);
    for (index, chunk) in clean.chunks(4).enumerate() {
        let is_last = index + 1 == total_chunks;
        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        if !is_last && (pad2 || pad3) {
            return Err("base64 填充只允许出现在末尾".to_string());
        }
        if chunk[0] == b'=' || chunk[1] == b'=' || (pad2 && !pad3) {
            return Err("base64 填充格式非法".to_string());
        }
        let c0 = b64_value(chunk[0]).ok_or_else(|| "base64 含非法字符".to_string())?;
        let c1 = b64_value(chunk[1]).ok_or_else(|| "base64 含非法字符".to_string())?;
        let c2 = if pad2 {
            0
        } else {
            b64_value(chunk[2]).ok_or_else(|| "base64 含非法字符".to_string())?
        };
        let c3 = if pad3 {
            0
        } else {
            b64_value(chunk[3]).ok_or_else(|| "base64 含非法字符".to_string())?
        };
        out.push(((c0 << 2) | (c1 >> 4)) as u8);
        if !pad2 {
            out.push((((c1 & 0x0f) << 4) | (c2 >> 2)) as u8);
        }
        if !pad3 {
            out.push((((c2 & 0x03) << 6) | c3) as u8);
        }
    }
    Ok(out)
}

pub fn weekday_cn(day: NaiveDate) -> &'static str {
    match day.weekday() {
        chrono::Weekday::Mon => "周一",
        chrono::Weekday::Tue => "周二",
        chrono::Weekday::Wed => "周三",
        chrono::Weekday::Thu => "周四",
        chrono::Weekday::Fri => "周五",
        chrono::Weekday::Sat => "周六",
        chrono::Weekday::Sun => "周日",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_fullwidth_and_whitespace() {
        let input = "周五 16:00 前请老王确认报价单\n\n税率暂按 ６％";
        let normalized = normalize_text(input);
        assert_eq!(normalized, "周五 16:00 前请老王确认报价单 税率暂按 6%");
    }

    #[test]
    fn date_math_is_stable() {
        assert_eq!(add_days("2026-12-31", 1).unwrap(), "2027-01-01");
        assert_eq!(days_between("2026-12-20", "2026-12-23").unwrap(), 3);
    }

    #[test]
    fn base64_roundtrip_and_rejects_invalid_input() {
        for sample in [&b""[..], b"a", b"ab", b"abc", b"hello world", &[0u8, 255, 128, 1, 2][..]] {
            let encoded = base64_encode(sample);
            assert_eq!(base64_decode(&encoded).unwrap(), sample);
        }
        assert_eq!(base64_encode(b"hello"), "aGVsbG8=");
        assert_eq!(base64_decode("aGVs bG8=").unwrap(), b"hello");
        assert!(base64_decode("abc").is_err());
        assert!(base64_decode("ab=c").is_err());
        assert!(base64_decode("a===").is_err());
        assert!(base64_decode("@@@@").is_err());
    }

    #[test]
    fn safe_filename_sanitizes_reserved_names_and_trailing_dots() {
        assert_eq!(safe_filename("CON"), "_CON");
        assert_eq!(safe_filename("nul.txt"), "_nul.txt");
        assert_eq!(safe_filename("COM1"), "_COM1");
        assert_eq!(safe_filename("   ...  "), "untitled");
        assert!(!safe_filename(&format!("{}...", "a".repeat(59))).ends_with('.'));
    }
}
