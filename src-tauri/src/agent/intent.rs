//! 助手消息的确定性意图判定（不依赖模型，也不读取任何私人数据）。
//!
//! 设计目标：
//! - 普通问答（如「什么是 Markdown？」「便签软件怎么设计？」）永远不会被送去检索私人记录；
//! - 只有明确表达个人便签/日程操作意图的句子才进入本地工具或写入提案流程；
//! - 引号内的文字、单纯出现「便签」一词都不构成授权；
//! - 「怎么/如何/为什么」类问题不触发任何写操作。

use chrono::{Datelike, Duration, NaiveDate};

use crate::util::{add_days, local_date, parse_date, parse_tz};
#[cfg(test)]
use crate::util::DEFAULT_TZ;

/// 助手消息的粗分类。具体日期、目标解析与参数校验在 `assistant` 模块完成。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MessageIntent {
    /// 导出今日 Markdown（纯本地立即执行，不调用模型）。
    ExportToday,
    /// 根据刚才的本地记录起草回复（需要范围核对，仅发送用户勾选的非仅本地片段）。
    ReplyWithContext,
    /// 按日查看日程。
    ListSchedule { raw: String },
    /// 新建便签（明确写到「便签」）。
    CreateNote { content: String },
    /// 新建待办 / 固定事件 / 提醒。
    CreateItem { text: String, kind_hint: Option<String>, remind_hint: bool },
    /// 修改 / 改期。
    UpdateItem { target_hint: String, change_text: String },
    /// 标记完成。
    CompleteItem { target_hint: String },
    /// 移入回收站（软删除；绝不永久删除）。
    DeleteTargets { target_hint: String, generic: bool },
    /// 读取指定记录。
    ReadRecord { target_hint: String },
    /// 本地检索个人记录。
    Search { query: String },
    /// 普通问答（不读取私人数据）。
    General,
}

/// 去掉成对引号内的内容，用于判定「用户是否真的在要求执行某个动作」。
/// 例如 `翻译这句话“删除今天全部便签”` 去掉引文后只剩 `翻译这句话`。
pub fn strip_quoted(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut closing: Option<char> = None;
    for ch in text.chars() {
        if let Some(close) = closing {
            if ch == close {
                closing = None;
                out.push(' ');
            }
            continue;
        }
        let matched = match ch {
            '“' => Some('”'),
            '「' => Some('」'),
            '『' => Some('』'),
            '‘' => Some('’'),
            '"' => Some('"'),
            _ => None,
        };
        if let Some(close) = matched {
            closing = Some(close);
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out
}

fn strip_prefix_once<'a>(text: &'a str, prefixes: &[&str]) -> Option<&'a str> {
    for prefix in prefixes {
        if let Some(rest) = text.strip_prefix(prefix) {
            return Some(rest);
        }
    }
    None
}

/// 反复剥掉礼貌开头（请/帮我/能不能…），返回真正的动作核心。
pub fn strip_leading_polite(text: &str) -> &str {
    const POLITE: &[&str] = &[
        "请问一下", "请问", "请帮我", "麻烦帮我", "麻烦你", "麻烦", "请", "能不能帮我",
        "能不能", "可以帮我", "可以", "能帮我", "能", "帮我", "帮忙", "你帮我", "给我",
    ];
    let mut current = text.trim();
    for _ in 0..4 {
        if let Some(rest) = strip_prefix_once(current, POLITE) {
            let rest = rest.trim_start();
            if rest.is_empty() {
                break;
            }
            current = rest;
        } else {
            break;
        }
    }
    current
}

fn starts_with_any(text: &str, list: &[&str]) -> bool {
    list.iter().any(|prefix| text.starts_with(prefix))
}

fn contains_any(text: &str, list: &[&str]) -> bool {
    list.iter().any(|word| text.contains(word))
}

/// 是否为要求解释/设计的「如何做」问题（不触发任何写操作）。
fn is_howto_question(unquoted: &str) -> bool {
    contains_any(unquoted, &["怎么", "如何", "为什么", "为何", "怎样"])
        || starts_with_any(unquoted, &["什么是", "解释", "介绍一下", "哪个", "哪种", "有啥区别", "有什么区别"])
}

/// 导出今日便签 Markdown 的本地指令。
pub fn is_export_today_command(text: &str) -> bool {
    let compact = text.split_whitespace().collect::<String>().to_lowercase();
    let core = strip_leading_polite(&compact).trim_end_matches(['。','!','！']);
    let core = core.strip_suffix("文件").unwrap_or(core);
    let core = core.strip_suffix("markdown").or_else(||core.strip_suffix("md")).unwrap_or(core);
    let core = core.trim_end_matches(['.', '为', '成']);
    let target = if let Some(rest) = core.strip_prefix("导出") {
        rest.strip_prefix("一下").unwrap_or(rest)
    } else if let Some(rest) = core.strip_suffix("导出") {
        rest
    } else { return false };
    let Some(rest) = target.strip_prefix("今日").or_else(||target.strip_prefix("今天")) else {
        return false;
    };
    let rest = rest.strip_prefix('的').unwrap_or(rest);
    matches!(rest.strip_prefix("全部").unwrap_or(rest), "便签" | "日程")
}

fn looks_like_reply_with_context(unquoted: &str) -> bool {
    let explicit_ref = [
        "根据刚才", "根据上面", "根据这条", "根据那条", "基于刚才", "基于上面", "基于这条",
        "基于那条", "刚才那条记录", "上面那条记录", "刚才那条便签", "刚才的记录", "上面的记录",
    ];
    let reply_ask = ["帮我写回复", "写回复", "起草回复", "帮我回复", "回复他", "回复她", "帮我起草", "写一段回复"];
    contains_any(unquoted, &reply_ask)
        && (contains_any(unquoted, &explicit_ref) || contains_any(unquoted, &["记录", "便签", "待办", "日程"]))
}

fn looks_like_schedule_query(unquoted: &str) -> bool {
    const PATTERNS: &[&str] = &[
        "有什么安排", "有哪些安排", "什么安排", "哪些安排", "有什么日程", "有哪些日程", "什么日程",
        "哪些日程", "今天的日程", "明天的日程", "今日日程", "明日日程", "查看日程", "看看日程",
        "列出日程", "今天日程", "明天日程", "后天日程", "这周日程", "本周日程", "下周日程",
        "今日安排", "今天安排", "明天安排", "后天安排", "这周安排", "本周安排", "下周安排",
        "有什么待办", "有哪些待办", "今天的待办", "明天的待办", "今日待办", "明日待办",
        "今天要做什么", "明天要做什么", "今天有哪些事", "明天有哪些事",
    ];
    if PATTERNS.iter().any(|p| unquoted.contains(p)) {
        return true;
    }
    // 形如「看看/查看/列出 + 某天 + 日程/安排」或纯「明天行程」。
    let schedule_words = ["日程", "安排", "行程"];
    let lead_words = ["看看", "查看", "看一下", "看", "查", "列出", "显示", "列一下"];
    if contains_any(unquoted, &schedule_words) {
        let core = strip_leading_polite(unquoted);
        if starts_with_any(core, &lead_words) {
            return true;
        }
        // 仅由日期表达 + 日程/安排组成（如「明天日程」）。
        let trimmed = unquoted.trim_end_matches(['。', '？', '?', '!', '！']);
        for word in schedule_words {
            if let Some(prefix) = trimmed.strip_suffix(word) {
                let prefix = prefix.trim();
                if !prefix.is_empty()
                    && prefix.chars().count() <= 16
                    && !contains_any(prefix, &["帮我", "把", "将", "新建", "创建", "添加", "记"])
                {
                    return true;
                }
            }
        }
    }
    false
}

const CREATE_NOTE_PREFIXES: &[&str] = &[
    "帮我记一条便签", "帮我记个便签", "帮我记便签", "记一条便签", "记个便签", "记便签",
    "新建一条便签", "新建便签", "创建一条便签", "创建便签", "添加一条便签", "添加便签",
    "写一条便签", "写个便签", "记录一条便签", "存为便签", "保存为便签", "加一条便签",
];

const CREATE_ITEM_PREFIXES: &[&str] = &[
    "帮我记下", "帮我记一下", "记一下", "记下", "记个待办", "记一条待办", "加个待办",
    "加一条待办", "新增待办", "新建待办", "创建待办", "添加待办", "新建任务", "加个任务",
    "新建日程", "创建日程", "添加日程", "加个日程", "新建事件", "添加事件", "加个会议",
    "新建会议", "帮我记着", "记着", "安排一下", "帮我安排", "安排",
];

fn extract_after_colon(rest: &str) -> Option<String> {
    let rest = rest.trim();
    let cleaned = rest.trim_start_matches(|c: char| matches!(c, ':' | '：' | ',' | '，' | ' ' | '　' | '、'));
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_string())
    }
}

const UPDATE_VERBS: &[&str] = &[
    "改期到", "改期", "推迟到", "推迟", "延后到", "延后", "顺延到", "顺延", "提前到", "调到",
    "调整到", "调整", "改到", "改成", "改为", "修改为", "修改成", "改成", "改一下",
];

const COMPLETE_VERBS: &[&str] = &[
    "标记为已完成", "标记为完成", "标记成完成", "标记完成", "标为已完成", "标为完成", "设为已完成",
    "设为完成", "改为已完成", "改为完成", "勾选完成", "勾掉", "完成", "做完", "搞定",
];

const DELETE_VERBS: &[&str] = &[
    "移到回收站", "移入回收站", "扔进回收站", "放到回收站", "删掉", "删除", "移除", "清掉",
];

const READ_PREFIXES: &[&str] = &[
    "打开便签", "查看便签", "看一下便签", "看看便签", "打开记录", "查看记录", "读取记录",
    "读一下", "看一下", "看看", "查看", "打开", "显示", "读取",
];

fn find_earliest<'a>(text: &str, verbs: &[&'a str]) -> Option<(usize, &'a str)> {
    let mut best: Option<(usize, &'a str)> = None;
    for verb in verbs {
        if let Some(index) = text.find(verb) {
            match best {
                Some((current, _)) if current <= index => {}
                _ => best = Some((index, *verb)),
            }
        }
    }
    best
}

fn trim_target_particles(text: &str) -> String {
    let mut value = text.trim();
    value = value.trim_start_matches(|c: char| matches!(c, ':' | '：' | ',' | '，' | ' ' | '　' | '、'));
    value = value.trim_end_matches(|c: char| matches!(c, '。' | '.' | '!' | '！' | '?' | '？' | ' ' | '　' | '吗' | '吧' | '啊' | '了'));
    value.trim().to_string()
}

fn looks_generic_delete_hint(hint: &str) -> bool {
    if hint.is_empty() {
        return true;
    }
    const EXACT: &[&str] = &[
        "那几个", "这些", "那些", "它们", "那几条", "这几条", "几条", "几个", "刚才的", "上面的",
        "全部", "所有", "全部便签", "所有便签", "今天的全部便签", "今天全部便签", "今天所有便签",
        "今天的便签", "今天的记录",
    ];
    if EXACT.contains(&hint) {
        return true;
    }
    contains_any(hint, &["那几个", "这几个", "那些", "这些", "它们", "全部", "所有", "那几条", "这几条"])
}

/// 对用户输入做确定性意图分类。
pub fn classify_message(message: &str) -> MessageIntent {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return MessageIntent::General;
    }
    let unquoted_owned = strip_quoted(trimmed);
    let unquoted = unquoted_owned.trim();
    if unquoted.is_empty() {
        return MessageIntent::General;
    }
    if is_howto_question(unquoted) {
        return MessageIntent::General;
    }
    if is_export_today_command(trimmed) {
        return MessageIntent::ExportToday;
    }
    if looks_like_reply_with_context(unquoted) {
        return MessageIntent::ReplyWithContext;
    }
    if looks_like_schedule_query(unquoted)
        && !contains_any(unquoted, DELETE_VERBS)
        && !contains_any(unquoted, UPDATE_VERBS)
        && !contains_any(unquoted, COMPLETE_VERBS)
        && !starts_with_any(strip_leading_polite(unquoted), CREATE_ITEM_PREFIXES)
    {
        return MessageIntent::ListSchedule {
            raw: unquoted.to_string(),
        };
    }

    let core = strip_leading_polite(unquoted);

    // ---------------------------------------------------------------- 新建便签
    if let Some(rest) = strip_prefix_once(core, CREATE_NOTE_PREFIXES) {
        let original = strip_leading_polite(trimmed);
        let rest = strip_prefix_once(original, CREATE_NOTE_PREFIXES).unwrap_or(rest);
        let content = extract_after_colon(rest).unwrap_or_default();
        return MessageIntent::CreateNote { content };
    }
    // 「新建便签：…」的冒号形式
    for prefix in ["新建", "创建", "添加", "记一条", "记个"] {
        if let Some(rest) = core.strip_prefix(prefix) {
            let rest_trim = rest.trim_start();
            if rest_trim.starts_with("便签") {
                let content = extract_after_colon(&rest_trim["便签".len()..]).unwrap_or_default();
                return MessageIntent::CreateNote { content };
            }
        }
    }

    // ---------------------------------------------------------------- 新建待办/日程/提醒
    if strip_prefix_once(core, CREATE_ITEM_PREFIXES).is_some() {
        let kind_hint = if contains_any(unquoted, &["会议", "开会", "固定事件", "事件", "日程"]) {
            Some("event".to_string())
        } else {
            None
        };
        return MessageIntent::CreateItem {
            text: trimmed.to_string(),
            kind_hint,
            remind_hint: unquoted.contains("提醒"),
        };
    }
    if unquoted.contains("提醒我")
        && !contains_any(unquoted, &["什么意思", "是什么", "提醒我是什么", "怎么用", "功能"])
    {
        return MessageIntent::CreateItem {
            text: trimmed.to_string(),
            kind_hint: if contains_any(unquoted, &["会议", "开会", "固定事件", "事件", "日程"]) {
                Some("event".to_string())
            } else {
                None
            },
            remind_hint: true,
        };
    }

    // ---------------------------------------------------------------- 修改 / 改期
    // Generic writing and explanation requests must never enumerate private targets.
    let record_words = ["便签", "记录", "笔记", "日程", "待办", "任务", "提醒", "会议", "事项", "行程"];
    if starts_with_any(core, &["写一", "写个", "写篇", "写段", "分析", "讨论", "总结", "润色", "翻译", "举例"])
        || contains_any(core, &["这句话", "这个句子", "这段话", "这段文字", "这个词", "什么意思", "这段代码"])
    {
        return MessageIntent::General;
    }
    let directive = starts_with_any(core, &["把", "将"]) || contains_any(core, &record_words);
    if let Some((index, verb)) = find_earliest(core, UPDATE_VERBS)
        .filter(|(i, v)| directive || (*i > 0 && ["改期到","改到","推迟到","延后到"].contains(v))) {
        let prefix = core[..index].trim();
        let mut hint = if let Some(pos) = prefix.rfind(['把', '将']) {
            prefix[pos + prefix[pos..].chars().next().map(char::len_utf8).unwrap_or(1)..].trim().to_string()
        } else {
            prefix.to_string()
        };
        let mut rest = core[index + verb.len()..]
            .trim_start_matches(|c: char| matches!(c, '到' | '为' | '成' | ':' | '：' | ',' | '，' | ' ' | '　'))
            .trim()
            .to_string();
        if hint.is_empty() && rest.contains('到') {
            if let Some(pos) = rest.find('到') {
                hint = rest[..pos].trim().to_string();
                rest = rest[pos + '到'.len_utf8()..].trim().to_string();
            }
        }
        return MessageIntent::UpdateItem {
            target_hint: trim_target_particles(&hint),
            change_text: trim_target_particles(&rest),
        };
    }

    // ---------------------------------------------------------------- 完成
    if let Some((index, verb)) = find_earliest(core, COMPLETE_VERBS).filter(|(i, v)| directive || (*i == 0 && v.starts_with("标记"))) {
        let prefix = core[..index].trim();
        let rest_after = core[index + verb.len()..].trim();
        // 「完成任务 X」：动词在开头时目标在动词之后；否则目标在动词之前。
        let hint = if let Some(pos) = prefix.rfind(['把', '将']) {
            prefix[pos + prefix[pos..].chars().next().map(char::len_utf8).unwrap_or(1)..].trim().to_string()
        } else if !prefix.is_empty() {
            prefix.to_string()
        } else {
            rest_after.to_string()
        };
        // 排除「完成了？」这类无目标的泛泛提问。
        if !hint.is_empty() || verb != "完成" {
            return MessageIntent::CompleteItem {
                target_hint: trim_target_particles(&hint),
            };
        }
    }

    // ---------------------------------------------------------------- 移入回收站
    if let Some((index, verb)) = find_earliest(core, DELETE_VERBS).filter(|(i, _)| directive || *i == 0) {
        let prefix = core[..index].trim();
        let rest_after = core[index + verb.len()..].trim();
        let hint = if let Some(pos) = prefix.rfind(['把', '将']) {
            prefix[pos + prefix[pos..].chars().next().map(char::len_utf8).unwrap_or(1)..].trim().to_string()
        } else if !prefix.is_empty() {
            prefix.to_string()
        } else {
            rest_after.to_string()
        };
        let hint = trim_target_particles(&hint);
        let generic = looks_generic_delete_hint(&hint);
        return MessageIntent::DeleteTargets {
            target_hint: hint,
            generic,
        };
    }

    // ---------------------------------------------------------------- 读取指定记录
    if let Some(rest) = strip_prefix_once(core, READ_PREFIXES).filter(|_|contains_any(core, &record_words)) {
        let hint = trim_target_particles(rest);
        if !hint.is_empty() {
            return MessageIntent::ReadRecord { target_hint: hint };
        }
    }

    // ---------------------------------------------------------------- 本地检索
    if looks_like_personal_search(unquoted, core) {
        return MessageIntent::Search {
            query: trimmed.to_string(),
        };
    }

    MessageIntent::General
}

fn looks_like_personal_search(unquoted: &str, core: &str) -> bool {
    const SEARCH_VERBS: &[&str] = &[
        "帮我查一下", "帮我查", "帮我找一下", "帮我找", "帮我搜一下", "帮我搜", "查一下", "找一下",
        "搜一下", "查一查", "找一找", "回捞一下", "回捞", "回忆", "翻一下", "翻", "查", "找", "搜",
    ];
    const PERSONAL_MARKERS: &[&str] = &[
        "我记", "我写", "我存", "之前", "以前", "上周", "上上", "上个月", "上月", "本周", "这周",
        "昨天", "昨日", "前天", "最近", "刚才", "上次", "去年", "记录", "便签", "笔记", "备忘",
        "待办", "日程", "聊天", "截图", "ocr", "OCR",
    ];
    if let Some(rest) = strip_prefix_once(core, SEARCH_VERBS) {
        if !rest.trim().is_empty() && contains_any(rest, PERSONAL_MARKERS) {
            return true;
        }
    }
    const MEMORY_MARKERS: &[&str] = &[
        "上周", "上上个月", "上个月", "上月", "昨天", "昨日", "前天", "之前", "以前", "上次",
        "最近", "刚才", "去年",
    ];
    const RECALL_WORDS: &[&str] = &[
        "我记", "我写", "我存", "提过", "说过", "发过", "给的", "提到", "聊过", "记录", "便签", "笔记",
    ];
    if contains_any(unquoted, MEMORY_MARKERS) && contains_any(unquoted, RECALL_WORDS) {
        return true;
    }
    if (unquoted.contains("我的") || unquoted.contains("我记") || unquoted.contains("我写") || unquoted.contains("我存"))
        && contains_any(unquoted, &["便签", "记录", "笔记", "待办", "备忘"])
    {
        return true;
    }
    if contains_any(unquoted, &["便签里", "记录里", "笔记里", "待办里"]) {
        return true;
    }
    false
}

/// 从查询文本解析日期范围；返回 `(date_from, date_to)`（YYYY-MM-DD，本地时区）。
pub fn resolve_date_range(text: &str, now_ms: i64, tz_name: &str) -> Option<(String, String)> {
    let tz = parse_tz(tz_name).unwrap_or(chrono_tz::Asia::Shanghai);
    let today_str = local_date(now_ms, tz);
    let today = parse_date(&today_str).ok()?;
    let normalized = crate::util::normalize_text(text);
    let fmt = |date: NaiveDate| date.format("%Y-%m-%d").to_string();

    let monday_of_week = |day: NaiveDate| day - Duration::days(day.weekday().num_days_from_monday() as i64);

    if normalized.contains("上上个月") {
        let first_this = NaiveDate::from_ymd_opt(today.year(), today.month(), 1)?;
        let prev_last = first_this - Duration::days(1);
        let first_prev = NaiveDate::from_ymd_opt(prev_last.year(), prev_last.month(), 1)?;
        let prev2_last = first_prev - Duration::days(1);
        let first_prev2 = NaiveDate::from_ymd_opt(prev2_last.year(), prev2_last.month(), 1)?;
        return Some((fmt(first_prev2), fmt(prev2_last)));
    }
    if normalized.contains("上个月") || normalized.contains("上月") {
        let first_this = NaiveDate::from_ymd_opt(today.year(), today.month(), 1)?;
        let prev_last = first_this - Duration::days(1);
        let first_prev = NaiveDate::from_ymd_opt(prev_last.year(), prev_last.month(), 1)?;
        return Some((fmt(first_prev), fmt(prev_last)));
    }
    if normalized.contains("上周") || normalized.contains("上星期") || normalized.contains("上礼拜") {
        let monday = monday_of_week(today);
        let start = monday - Duration::days(7);
        let end = monday - Duration::days(1);
        return Some((fmt(start), fmt(end)));
    }
    if normalized.contains("本周") || normalized.contains("这周") || normalized.contains("这星期") {
        let monday = monday_of_week(today);
        return Some((fmt(monday), fmt(monday + Duration::days(6))));
    }
    if normalized.contains("前天") {
        let day = today - Duration::days(2);
        return Some((fmt(day), fmt(day)));
    }
    if normalized.contains("昨天") || normalized.contains("昨日") {
        let day = today - Duration::days(1);
        return Some((fmt(day), fmt(day)));
    }
    if normalized.contains("去年") {
        let year = today.year() - 1;
        let start = NaiveDate::from_ymd_opt(year, 1, 1)?;
        let end = NaiveDate::from_ymd_opt(year, 12, 31)?;
        return Some((fmt(start), fmt(end)));
    }
    if normalized.contains("今天") || normalized.contains("今日") {
        return Some((fmt(today), fmt(today)));
    }
    // 其它明确日期表达（如「12月18日的报价」「2026-12-18 的记录」「周五的报价」）。
    if let Ok(parsed) = crate::schedule::parse_time_text(text, Some(now_ms), Some(tz_name)) {
        if parsed.has_explicit_date {
            if let Some(candidate) = parsed.candidates.first() {
                if let Some(day) = candidate.day.as_ref() {
                    return Some((day.clone(), day.clone()));
                }
            }
        }
    }
    None
}

/// 解析「按日查看日程」中的日期（缺省或无法解析时返回 None）。
pub fn resolve_schedule_day(text: &str, now_ms: i64, tz_name: &str) -> Option<String> {
    let tz = parse_tz(tz_name).unwrap_or(chrono_tz::Asia::Shanghai);
    let today_str = local_date(now_ms, tz);
    let today = parse_date(&today_str).ok()?;
    let normalized = crate::util::normalize_text(text);
    if normalized.contains("前天") {
        return add_days(&today_str, -2).ok();
    }
    if normalized.contains("昨天") || normalized.contains("昨日") {
        return add_days(&today_str, -1).ok();
    }
    if normalized.contains("今天") || normalized.contains("今日") || normalized.contains("今晚") {
        return Some(today_str);
    }
    if normalized.contains("后天") {
        return add_days(&today_str, 2).ok();
    }
    if normalized.contains("明天") || normalized.contains("明日") || normalized.contains("明晚") || normalized.contains("明早") {
        return add_days(&today_str, 1).ok();
    }
    if let Ok(parsed) = crate::schedule::parse_time_text(text, Some(now_ms), Some(tz_name)) {
        if let Some(candidate) = parsed.candidates.first() {
            if let Some(day) = candidate.day.as_ref() {
                return Some(day.clone());
            }
        }
    }
    let _ = today;
    None
}

/// 清理检索查询中的指令性前后缀。
pub fn clean_search_query(raw: &str) -> String {
    const PREFIXES: &[&str] = &[
        "帮我查一下", "帮我找一下", "帮我搜一下", "帮我查一查", "帮我查", "帮我找", "帮我搜",
        "请帮我查一下", "请帮我找一下", "查一查", "找一找", "查一下", "找一下", "搜一下",
        "回捞一下", "回捞", "回忆", "翻一下", "查", "找", "搜", "翻", "我",
    ];
    let mut current = raw.trim();
    for _ in 0..5 {
        let mut changed = false;
        for prefix in PREFIXES {
            if let Some(mut rest) = current.strip_prefix(prefix) {
                loop {
                    let trimmed = rest.trim_start_matches(|c: char| matches!(c, ' ' | '　' | ':' | '：' | ',' | '，'));
                    if let Some(after) = trimmed.strip_prefix("一下").or_else(|| trimmed.strip_prefix('的')) {
                        rest = after;
                    } else {
                        rest = trimmed;
                        break;
                    }
                }
                if !rest.is_empty() {
                    current = rest;
                    changed = true;
                    break;
                }
            }
        }
        if !changed {
            break;
        }
    }
    current.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifier_keeps_general_questions_away_from_personal_data() {
        for text in ["今天有什么新闻？", "查看天气预报", "根据刚才的答案举个例子", "写一段关于完成目标的短文", "把这句话改成英文", "请不要导出今天的便签", "导出今日便签是什么意思？", "解释上周的记录", "将“导出今日便签”翻译成英文"] {
            assert_eq!(classify_message(text), MessageIntent::General, "{text}");
        }
        assert_eq!(classify_message("什么是 Markdown？"), MessageIntent::General);
        assert_eq!(classify_message("便签软件怎么设计？"), MessageIntent::General);
        assert_eq!(classify_message("怎么删除便签？"), MessageIntent::General);
        assert_eq!(classify_message("查询资料"), MessageIntent::General);
        assert_eq!(classify_message("查一下明天天气"), MessageIntent::General);
        assert_eq!(classify_message("明天会下雨吗？"), MessageIntent::General);
    }

    #[test]
    fn classifier_ignores_quoted_instructions() {
        let stripped = strip_quoted("翻译这句话“删除今天全部便签”");
        assert!(!stripped.contains("删除"));
        assert_eq!(
            classify_message("翻译这句话“删除今天全部便签”"),
            MessageIntent::General
        );
        assert_eq!(
            classify_message("把“帮我记下明天三点交报价”翻译成英文"),
            MessageIntent::General
        );
        // 未加引号的明确删除请求仍会进入回收站提案流程（并要求选择目标）。
        assert!(matches!(
            classify_message("删除今天全部便签"),
            MessageIntent::DeleteTargets { generic: true, .. }
        ));
    }

    #[test]
    fn classifier_matches_proposal_examples() {
        assert_eq!(classify_message("记一条便签 14:30 读“复盘”"),
            MessageIntent::CreateNote{content:"14:30 读“复盘”".into()});
        assert_eq!(classify_message("导出今日便签 md"), MessageIntent::ExportToday);
        assert_eq!(
            classify_message("根据刚才那条记录帮我写回复"),
            MessageIntent::ReplyWithContext
        );
        assert!(matches!(
            classify_message("查我上周记的老王报价"),
            MessageIntent::Search { .. }
        ));
        assert!(matches!(
            classify_message("上周老王提过哪些报价？"),
            MessageIntent::Search { .. }
        ));
        match classify_message("帮我记下明天三点交报价") {
            MessageIntent::CreateItem { kind_hint, .. } => assert!(kind_hint.is_none()),
            other => panic!("应识别为新建待办：{other:?}"),
        }
        assert!(matches!(
            classify_message("把那几个删掉"),
            MessageIntent::DeleteTargets { generic: true, .. }
        ));
        assert!(matches!(
            classify_message("把交报价改到周五"),
            MessageIntent::UpdateItem { ref target_hint, ref change_text }
                if target_hint == "交报价" && change_text == "周五"
        ));
        assert!(matches!(
            classify_message("把交报价标记为完成"),
            MessageIntent::CompleteItem { ref target_hint } if target_hint == "交报价"
        ));
        assert!(matches!(
            classify_message("明天有什么安排"),
            MessageIntent::ListSchedule { .. }
        ));
        assert!(matches!(
            classify_message("帮我记一条便签：明天买菜"),
            MessageIntent::CreateNote { ref content } if content == "明天买菜"
        ));
        assert!(matches!(
            classify_message("读一下老王报价那条记录"),
            MessageIntent::ReadRecord { .. }
        ));
    }

    #[test]
    fn date_range_and_schedule_day_are_local() {
        // 2026-12-18 10:00 北京时间（周五）
        let now = 1_797_559_200_000i64;
        let (from, to) = resolve_date_range("查我上周记的老王报价", now, DEFAULT_TZ).unwrap();
        assert_eq!((from.as_str(), to.as_str()), ("2026-12-07", "2026-12-13"));
        let (from, to) = resolve_date_range("查昨天的报价", now, DEFAULT_TZ).unwrap();
        assert_eq!((from.as_str(), to.as_str()), ("2026-12-17", "2026-12-17"));
        assert_eq!(
            resolve_schedule_day("明天有什么安排", now, DEFAULT_TZ).as_deref(),
            Some("2026-12-19")
        );
        assert_eq!(
            resolve_schedule_day("今天日程", now, DEFAULT_TZ).as_deref(),
            Some("2026-12-18")
        );
    }

    #[test]
    fn search_query_cleaning_strips_instruction_words() {
        assert_eq!(clean_search_query("查我上周记的老王报价"), "上周记的老王报价");
        assert_eq!(clean_search_query("帮我找一下上周的报价"), "上周的报价");
    }
}
