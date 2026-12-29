//! v0.3.0 §4.5 重复提醒纯规则引擎（时区、夏令时、月末回落恢复、发生键与中文摘要）。

use chrono::{Datelike, NaiveDate, NaiveDateTime, NaiveTime, TimeZone};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, Result};
use crate::util::{local_date, parse_tz};

fn default_repeat_interval() -> u32 {
    1
}

/// 持久化在 `items.repeat_rule` 的重复规则（原定本地基准时间与稍后提醒相互独立）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepeatRule {
    /// `"daily" | "weekdays" | "weekly" | "monthly"`
    pub freq: String,
    /// 重复间隔（默认 1，如 2 表示每 2 天/每 2 周/每 2 个月；1..=99）
    #[serde(default = "default_repeat_interval")]
    pub interval: u32,
    /// 重复计算基准：`None` / `"schedule"`（按原定计划日）或 `"completion"`（按实际完成日顺延）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub basis: Option<String>,
    /// 周重复时的星期列表（1=周一 .. 7=周日，升序去重）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub by_weekday: Vec<u8>,
    /// 月重复锚定日（1..=31；月末无对应日回落至当月最后一天，下月恢复原日）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by_monthday: Option<u8>,
    /// 原定本地时刻 `"HH:MM"`
    pub local_time: String,
    /// 系列时区（IANA 名称）
    pub tz: String,
    /// 计划日相对提醒日的偏移天数（默认 0）
    #[serde(default)]
    pub plan_day_offset: i64,
    /// 若有截止时刻：`due_at` 相对原定提醒时刻的偏移分钟数（与 snooze 独立）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_offset_min: Option<i64>,
    /// 若有全日期限：`due_day` 相对提醒日的偏移天数
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_day_offset: Option<i64>,
}

/// 单期计算结果。
#[derive(Debug, Clone, PartialEq)]
pub struct ScheduledOccurrence {
    pub day: String,
    pub occurrence_key: String,
    pub remind_at: i64,
}

impl RepeatRule {
    pub fn validate_and_normalize(&self) -> Result<Self> {
        let freq = self.freq.trim().to_ascii_lowercase();
        if !matches!(freq.as_str(), "daily" | "weekdays" | "weekly" | "monthly") {
            return Err(ApiError::validation(format!("不支持的重复频率：{}", self.freq)));
        }
        let local_time = normalize_hhmm(&self.local_time)?;
        let tz_trimmed = self.tz.trim();
        parse_tz(tz_trimmed)?;

        let interval = if self.interval == 0 { 1 } else { self.interval };
        if interval > 99 {
            return Err(ApiError::validation(format!("重复间隔必须在 1..=99，收到 {interval}")));
        }
        let normalized_interval = if freq == "weekdays" { 1 } else { interval };
        let basis = match self.basis.as_deref().map(str::trim) {
            None | Some("") | Some("schedule") => None,
            Some("completion") => Some("completion".to_string()),
            Some(other) => {
                return Err(ApiError::validation(format!(
                    "不支持的重复基准：{other}（仅支持 schedule / completion）"
                )));
            }
        };

        let mut by_weekday: Vec<u8> = Vec::new();
        let mut by_monthday: Option<u8> = None;

        match freq.as_str() {
            "weekly" => {
                if self.by_weekday.is_empty() {
                    return Err(ApiError::validation("每周重复必须至少选择一天"));
                }
                for &d in &self.by_weekday {
                    if !(1..=7).contains(&d) {
                        return Err(ApiError::validation(format!("星期值必须在 1..=7，收到 {d}")));
                    }
                    if !by_weekday.contains(&d) {
                        by_weekday.push(d);
                    }
                }
                by_weekday.sort_unstable();
            }
            "monthly" => {
                let day = self
                    .by_monthday
                    .ok_or_else(|| ApiError::validation("每月重复必须指定日期（1..=31）"))?;
                if !(1..=31).contains(&day) {
                    return Err(ApiError::validation(format!(
                        "每月重复日期必须在 1..=31，收到 {day}"
                    )));
                }
                by_monthday = Some(day);
            }
            _ => {}
        }

        if self.due_offset_min.is_some() && self.due_day_offset.is_some() {
            return Err(ApiError::validation("重复规则的截止时刻偏移与全日期限偏移互斥"));
        }

        Ok(Self {
            freq,
            interval: normalized_interval,
            basis,
            by_weekday,
            by_monthday,
            local_time,
            tz: tz_trimmed.to_string(),
            plan_day_offset: self.plan_day_offset,
            due_offset_min: self.due_offset_min,
            due_day_offset: self.due_day_offset,
        })
    }

    pub fn summary(&self) -> String {
        let step = self.interval.max(1);
        let freq_text = match self.freq.as_str() {
            "daily" => {
                if step == 1 {
                    "每天".to_string()
                } else {
                    format!("每 {step} 天")
                }
            }
            "weekdays" => "工作日".to_string(),
            "weekly" => {
                const NAMES: [&str; 7] = ["一", "二", "三", "四", "五", "六", "日"];
                let days: Vec<&str> = self
                    .by_weekday
                    .iter()
                    .filter_map(|&d| NAMES.get(d.saturating_sub(1) as usize).copied())
                    .collect();
                let prefix = if step == 1 {
                    "每周".to_string()
                } else {
                    format!("每 {step} 周")
                };
                if days.is_empty() {
                    prefix
                } else {
                    format!("{prefix}{}", days.join("、"))
                }
            }
            "monthly" => {
                let day = self.by_monthday.unwrap_or(1);
                if step == 1 {
                    format!("每月 {day} 日")
                } else {
                    format!("每 {step} 个月 {day} 日")
                }
            }
            _ => "重复".to_string(),
        };
        let suffix = if self.basis.as_deref() == Some("completion") {
            "（按完成日）"
        } else {
            ""
        };
        format!("{freq_text} {}{suffix}", self.local_time)
    }

    pub fn markdown_note(&self) -> String {
        let step = self.interval.max(1);
        let base = match self.freq.as_str() {
            "daily" => {
                if step == 1 {
                    "每天重复".to_string()
                } else {
                    format!("每 {step} 天重复")
                }
            }
            "weekdays" => "工作日重复".to_string(),
            "weekly" => {
                const NAMES: [&str; 7] = ["一", "二", "三", "四", "五", "六", "日"];
                let days: Vec<&str> = self
                    .by_weekday
                    .iter()
                    .filter_map(|&d| NAMES.get(d.saturating_sub(1) as usize).copied())
                    .collect();
                let prefix = if step == 1 {
                    "每周".to_string()
                } else {
                    format!("每 {step} 周")
                };
                if days.is_empty() {
                    format!("{prefix}重复")
                } else {
                    format!("{prefix}{}重复", days.join("、"))
                }
            }
            "monthly" => {
                let day = self.by_monthday.unwrap_or(1);
                if step == 1 {
                    format!("每月 {day} 日重复")
                } else {
                    format!("每 {step} 个月 {day} 日重复")
                }
            }
            _ => "重复提醒".to_string(),
        };
        if self.basis.as_deref() == Some("completion") {
            format!("{base}（按完成日）")
        } else {
            base
        }
    }
}

pub fn normalize_hhmm(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    let mut parts = trimmed.split(':');
    let h: u32 = parts
        .next()
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| ApiError::validation(format!("无效时刻：{raw}")))?;
    let m: u32 = parts
        .next()
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| ApiError::validation(format!("无效时刻：{raw}")))?;
    if parts.next().is_some() || h > 23 || m > 59 {
        return Err(ApiError::validation(format!("时刻必须在 00:00..=23:59：{raw}")));
    }
    Ok(format!("{h:02}:{m:02}"))
}

pub fn occurrence_key_for(day: &str, local_time: &str) -> String {
    format!("{day}T{local_time}")
}

/// 从 `occurrence_key`（`YYYY-MM-DDTHH:MM`）解析出原定发生时刻毫秒数；失败时返回 None。
pub fn scheduled_ms_from_occurrence_key(key: &str, tz_name: &str) -> Option<i64> {
    let (day, time) = key.split_once('T')?;
    let zone = parse_tz(tz_name).ok()?;
    let date = NaiveDate::parse_from_str(day, "%Y-%m-%d").ok()?;
    resolve_local_occurrence_ms(date, time, zone).ok()
}

pub fn days_in_month(year: i32, month: u32) -> u32 {
    let (next_y, next_m) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    let next_first = NaiveDate::from_ymd_opt(next_y, next_m, 1).expect("有效年月");
    next_first
        .pred_opt()
        .expect("有效月末")
        .day()
}

/// 解析某自然日 + 本地时刻在目标时区的 UTC 毫秒时间戳：
/// - 正常唯一时刻：直接返回；
/// - 夏令时回拨重复时刻：取首次（earliest），避免重复触发；
/// - 夏令时春跳缺失时刻：按分钟顺推到该日首个有效本地时刻。
pub fn resolve_local_occurrence_ms(date: NaiveDate, local_time: &str, zone: Tz) -> Result<i64> {
    let norm = normalize_hhmm(local_time)?;
    let h: u32 = norm[0..2].parse().unwrap_or(0);
    let m: u32 = norm[3..5].parse().unwrap_or(0);
    let time = NaiveTime::from_hms_opt(h, m, 0)
        .ok_or_else(|| ApiError::validation("无效本地时刻"))?;
    let dt = NaiveDateTime::new(date, time);
    match zone.from_local_datetime(&dt) {
        chrono::LocalResult::Single(value) => Ok(value.timestamp_millis()),
        chrono::LocalResult::Ambiguous(earliest, _) => Ok(earliest.timestamp_millis()),
        chrono::LocalResult::None => {
            // 夏令时跳变空洞：向后搜索当日首个合法时刻
            let mut probe = dt;
            for _ in 0..180 {
                probe += chrono::Duration::minutes(1);
                match zone.from_local_datetime(&probe) {
                    chrono::LocalResult::Single(v) => return Ok(v.timestamp_millis()),
                    chrono::LocalResult::Ambiguous(v, _) => return Ok(v.timestamp_millis()),
                    chrono::LocalResult::None => continue,
                }
            }
            Err(ApiError::validation("无法解析目标夏令时本地时刻"))
        }
    }
}

fn date_matches_rule(rule: &RepeatRule, date: NaiveDate) -> bool {
    let wd = date.weekday().number_from_monday() as u8;
    match rule.freq.as_str() {
        "daily" => true,
        "weekdays" => (1..=5).contains(&wd),
        "weekly" => rule.by_weekday.contains(&wd),
        "monthly" => {
            let target = rule.by_monthday.unwrap_or(1) as u32;
            let last = days_in_month(date.year(), date.month());
            date.day() == target.min(last)
        }
        _ => false,
    }
}

fn add_months_clamped(date: NaiveDate, months: i32, anchor_day: u32) -> NaiveDate {
    let total_months = date.year() * 12 + (date.month() as i32 - 1) + months;
    let year = total_months.div_euclid(12);
    let month = (total_months.rem_euclid(12) + 1) as u32;
    let last = days_in_month(year, month);
    NaiveDate::from_ymd_opt(year, month, anchor_day.min(last)).expect("有效目标月日")
}

/// 返回严格晚于 `after_ms` 的第一个按规则应发生的期次（支持 `interval > 1` 与 `basis = "completion"`）。
pub fn next_occurrence_after(rule: &RepeatRule, after_ms: i64) -> Result<ScheduledOccurrence> {
    let norm = rule.validate_and_normalize()?;
    let zone = parse_tz(&norm.tz)?;
    let anchor_day_str = local_date(after_ms, zone);
    let start_date = NaiveDate::parse_from_str(&anchor_day_str, "%Y-%m-%d")
        .map_err(|_| ApiError::validation("无效锚定日期"))?;
    let step = norm.interval.max(1) as i64;
    let is_completion_basis = norm.basis.as_deref() == Some("completion");

    if step > 1 || is_completion_basis {
        match norm.freq.as_str() {
            "daily" => {
                let mut candidate = start_date + chrono::Duration::days(step);
                for _ in 0..8 {
                    let ms = resolve_local_occurrence_ms(candidate, &norm.local_time, zone)?;
                    if ms > after_ms {
                        let day = candidate.format("%Y-%m-%d").to_string();
                        return Ok(ScheduledOccurrence {
                            occurrence_key: occurrence_key_for(&day, &norm.local_time),
                            day,
                            remind_at: ms,
                        });
                    }
                    candidate += chrono::Duration::days(step);
                }
            }
            "weekly" => {
                let start_wd = start_date.weekday().number_from_monday() as i64;
                let week_monday = start_date - chrono::Duration::days(start_wd - 1);
                // 仅按计划日循环且同周内还有后续已选星期时先命中本周剩余日；按完成日则直接推迟 step 周
                if !is_completion_basis {
                    for &wd in &norm.by_weekday {
                        let cand = week_monday + chrono::Duration::days(wd as i64 - 1);
                        if cand >= start_date {
                            let ms = resolve_local_occurrence_ms(cand, &norm.local_time, zone)?;
                            if ms > after_ms {
                                let day = cand.format("%Y-%m-%d").to_string();
                                return Ok(ScheduledOccurrence {
                                    occurrence_key: occurrence_key_for(&day, &norm.local_time),
                                    day,
                                    remind_at: ms,
                                });
                            }
                        }
                    }
                }
                let next_week_base = if is_completion_basis {
                    start_date + chrono::Duration::days(step * 7)
                } else {
                    week_monday + chrono::Duration::days(step * 7)
                };
                if is_completion_basis {
                    // 按完成日：从完成日 + N 周起寻找最近的匹配星期
                    for delta in 0..=14 {
                        let cand = next_week_base + chrono::Duration::days(delta);
                        let wd = cand.weekday().number_from_monday() as u8;
                        if norm.by_weekday.contains(&wd) {
                            let ms = resolve_local_occurrence_ms(cand, &norm.local_time, zone)?;
                            if ms > after_ms {
                                let day = cand.format("%Y-%m-%d").to_string();
                                return Ok(ScheduledOccurrence {
                                    occurrence_key: occurrence_key_for(&day, &norm.local_time),
                                    day,
                                    remind_at: ms,
                                });
                            }
                        }
                    }
                } else {
                    let first_wd = norm.by_weekday[0] as i64;
                    let cand = next_week_base + chrono::Duration::days(first_wd - 1);
                    let ms = resolve_local_occurrence_ms(cand, &norm.local_time, zone)?;
                    let day = cand.format("%Y-%m-%d").to_string();
                    return Ok(ScheduledOccurrence {
                        occurrence_key: occurrence_key_for(&day, &norm.local_time),
                        day,
                        remind_at: ms,
                    });
                }
            }
            "monthly" => {
                let target_day = if is_completion_basis {
                    start_date.day()
                } else {
                    norm.by_monthday.unwrap_or(1) as u32
                };
                let mut offset_months = step as i32;
                for _ in 0..8 {
                    let cand = add_months_clamped(start_date, offset_months, target_day);
                    let ms = resolve_local_occurrence_ms(cand, &norm.local_time, zone)?;
                    if ms > after_ms {
                        let day = cand.format("%Y-%m-%d").to_string();
                        return Ok(ScheduledOccurrence {
                            occurrence_key: occurrence_key_for(&day, &norm.local_time),
                            day,
                            remind_at: ms,
                        });
                    }
                    offset_months += step as i32;
                }
            }
            _ => {}
        }
    }

    // 默认单步按计划日扫描：从前一天开始兼容跨时区/夏令时边界，确保不错过当天晚些时候的发生时刻。
    let scan_start = start_date - chrono::Duration::days(1);
    for delta in 0..=400 {
        let candidate = scan_start + chrono::Duration::days(delta);
        if !date_matches_rule(&norm, candidate) {
            continue;
        }
        let ms = resolve_local_occurrence_ms(candidate, &norm.local_time, zone)?;
        if ms > after_ms {
            let day = candidate.format("%Y-%m-%d").to_string();
            return Ok(ScheduledOccurrence {
                occurrence_key: occurrence_key_for(&day, &norm.local_time),
                day,
                remind_at: ms,
            });
        }
    }
    Err(ApiError::internal("未能在合理周期内计算出下一次重复时间"))
}

/// 当未完成重复待办的下一期已到或已过（`now_ms >= next_ms`）时，
/// 一步推进到 `<= now_ms` 的最近一期，跳过中间所有离线未响期次。
pub fn latest_due_occurrence(
    rule: &RepeatRule,
    current_occ_ms: i64,
    now_ms: i64,
) -> Result<Option<ScheduledOccurrence>> {
    let norm = rule.validate_and_normalize()?;
    // 按完成日顺延的习惯不自动跳期，始终等待用户完成当前期后再生成下一期
    if norm.basis.as_deref() == Some("completion") {
        return Ok(None);
    }
    let first_next = next_occurrence_after(&norm, current_occ_ms)?;
    if first_next.remind_at > now_ms {
        return Ok(None);
    }
    if norm.interval > 1 {
        let mut latest = first_next;
        for _ in 0..5000 {
            let candidate = next_occurrence_after(&norm, latest.remind_at)?;
            if candidate.remind_at > now_ms {
                break;
            }
            latest = candidate;
        }
        return Ok(Some(latest));
    }
    let zone = parse_tz(&norm.tz)?;
    let now_day_str = local_date(now_ms, zone);
    let end_date = NaiveDate::parse_from_str(&now_day_str, "%Y-%m-%d")
        .map_err(|_| ApiError::validation("无效当前日期"))?;

    // 从 now_day + 1 往前逆查，O(1) ~ O(31) 即可直接命中最近一期（即使离线 10 年也只需扫最多 1 个月！）
    let scan_end = end_date + chrono::Duration::days(1);
    for back in 0..=400 {
        let candidate = scan_end - chrono::Duration::days(back);
        if !date_matches_rule(&norm, candidate) {
            continue;
        }
        let ms = resolve_local_occurrence_ms(candidate, &norm.local_time, zone)?;
        if ms <= now_ms && ms > current_occ_ms {
            let day = candidate.format("%Y-%m-%d").to_string();
            return Ok(Some(ScheduledOccurrence {
                occurrence_key: occurrence_key_for(&day, &norm.local_time),
                day,
                remind_at: ms,
            }));
        }
    }
    Ok(Some(first_next))
}

/// 根据某期发生时刻与重复规则，重建该期的 `plan_day` / `due_day` / `due_at`。
pub fn derive_occurrence_dates(
    rule: &RepeatRule,
    occ: &ScheduledOccurrence,
) -> Result<(Option<String>, Option<String>, Option<i64>)> {
    let plan_day = Some(crate::util::add_days(&occ.day, rule.plan_day_offset)?);
    let due_day = match rule.due_day_offset {
        Some(offset) => Some(crate::util::add_days(&occ.day, offset)?),
        None => None,
    };
    let due_at = rule
        .due_offset_min
        .map(|min| occ.remind_at.saturating_add(min.saturating_mul(60_000)));
    Ok((plan_day, due_day, due_at))
}
