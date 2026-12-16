//! 「今日」页的提醒：数据模型和纯规则，一一移植自网页 `pages/reminders/model.ts`。

use std::collections::{HashMap, HashSet};

use serde_json::{Value, json};

use crate::todos::logic::{days_from_civil_pub, zoned};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reminder {
    pub id: String,
    pub kind: String,
    pub topic_id: Option<String>,
    pub topic_name: Option<String>,
    pub session_key: Option<String>,
    pub text: String,
    pub reply: Option<String>,
    pub digest_topic_ids: Option<Vec<String>>,
    /// 早报「昨天定下的」各行所在话题（`digestDecidedTopicIds`）。
    pub digest_decided_topic_ids: Option<Vec<String>>,
}

fn ids(value: &Value, key: &str) -> Option<Vec<String>> {
    value.get(key).and_then(Value::as_array).map(|ids| ids.iter().filter_map(|id| id.as_str().map(str::to_string)).collect())
}

fn optional(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

/// `/api/reminders`：`{ reminders: [...] }`，缺编号的丢弃。
pub fn parse_reminders(value: &Value) -> Vec<Reminder> {
    value
        .get("reminders")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    Some(Reminder {
                        id: item.get("reminderId")?.as_str()?.to_string(),
                        kind: optional(item, "kind").unwrap_or_default(),
                        topic_id: optional(item, "topicId"),
                        topic_name: optional(item, "topicName"),
                        session_key: optional(item, "sessionKey"),
                        text: optional(item, "text").unwrap_or_default(),
                        reply: optional(item, "reply"),
                        digest_topic_ids: ids(item, "digestFollowUpTopicIds"),
                        digest_decided_topic_ids: ids(item, "digestDecidedTopicIds"),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 早报类（含没有话题的）：只给「忽略（已读）」。
pub fn is_digest(reminder: &Reminder) -> bool {
    reminder.topic_id.is_none() || reminder.kind == "morning_digest" || reminder.kind == "weekly_review"
}

/// 因为正在聊它的话题而弹出的提醒，响或静音都算。
pub fn is_recall(reminder: &Reminder) -> bool {
    reminder.kind == "recall" || reminder.kind == "recall_quiet"
}

/// 稍后提醒的三个选项。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Snooze {
    Tomorrow,
    ThreeDays,
    NextWeek,
}

impl Snooze {
    pub const ALL: [Snooze; 3] = [Snooze::Tomorrow, Snooze::ThreeDays, Snooze::NextWeek];

    pub fn days(self) -> i64 {
        match self {
            Snooze::Tomorrow => 1,
            Snooze::ThreeDays => 3,
            Snooze::NextWeek => 7,
        }
    }

    pub fn text_key(self) -> &'static str {
        match self {
            Snooze::Tomorrow => "reminderSnoozeTomorrow",
            Snooze::ThreeDays => "reminderSnoozeThreeDays",
            Snooze::NextWeek => "reminderSnoozeNextWeek",
        }
    }
}

/// JS 的 `trim()`：空白加 BOM。
fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// 早报正文的结构（`packages/core/src/reminders/text.ts` 的固定句式）。
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Digest {
    /// 旧早报的结论数；现在的早报是 `decided` 的条数，只用来判断有没有结论可看。
    pub conclusions: u64,
    /// 现在的早报：昨天各话题定下的结论（话题名、结论），按正文顺序。
    pub decided: Option<Vec<(String, String)>>,
    pub todos: Option<u64>,
    pub suggestions: Vec<String>,
    pub items: bool,
    pub recent: bool,
    pub note: Option<String>,
}

fn number(digits: &str) -> u64 {
    digits.parse().unwrap_or(u64::MAX)
}

/// `^<前缀>(\d+)<后缀>`；后缀为 `None` 时只要求前缀后跟数字。
fn counted<'a>(line: &'a str, prefix: &str, suffix: &str, whole: bool) -> Option<u64> {
    let rest = line.strip_prefix(prefix)?;
    let end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
    if end == 0 {
        return None;
    }
    let tail = &rest[end..];
    let matched = if whole { tail == suffix } else { tail.starts_with(suffix) };
    matched.then(|| number(&rest[..end]))
}

/// `^\d+\. (.+)$` 的捕获；`allow_empty` 对应 `(.*)`。
fn numbered(line: &str, allow_empty: bool) -> Option<&str> {
    let end = line.find(|c: char| !c.is_ascii_digit())?;
    if end == 0 {
        return None;
    }
    let body = line[end..].strip_prefix(". ")?;
    (allow_empty || !body.is_empty()).then_some(body)
}

fn split_names(value: &str) -> Vec<String> {
    let value = value.strip_suffix('。').unwrap_or(value);
    value.split('、').map(|name| trim(name).to_string()).filter(|name| !name.is_empty()).collect()
}

/// 认不出句式（旧格式或改过文案）返回 `None`，卡片退回原文显示。
pub fn parse_digest(text: &str) -> Option<Digest> {
    let mut conclusions: Option<u64> = None;
    let mut todos: Option<u64> = None;
    let mut suggestions: Vec<String> = Vec::new();
    let mut items = false;
    let mut recent = false;
    let mut note: Option<String> = None;
    let mut decided: Option<Vec<(String, String)>> = None;
    // 正在读哪一段的列表行：「今日接续：」下的编号行，或「昨天定下的：」下的「· 」行。
    let mut listing_decided = false;
    let mut listing_items = false;
    let mut decided_header = false;
    for raw in text.replace("\r\n", "\n").split('\n') {
        let line = trim(raw);
        if line.is_empty() {
            continue;
        }
        if (line == "昨天定下的：" || line == "昨天没有新结论。") && conclusions.is_none() && decided.is_none() {
            decided = Some(Vec::new());
            listing_decided = line == "昨天定下的：";
            decided_header = listing_decided;
            listing_items = false;
            continue;
        }
        if listing_decided {
            let body = line.strip_prefix("· ").map(trim).unwrap_or("");
            let (topic, conclusion) = body.split_once('：')?;
            let (topic, conclusion) = (trim(topic), trim(conclusion));
            if topic.is_empty() || conclusion.is_empty() {
                return None;
            }
            decided.as_mut()?.push((topic.to_string(), conclusion.to_string()));
            continue;
        }
        let many = counted(line, "昨日结论 ", " 条：", false);
        let todo = counted(line, "未完成待办 ", " 件。", true);
        let recent_todo = counted(line, "昨日新增待办 ", " 件未完成。", true);
        let item = if listing_items { numbered(line, false) } else { None };
        if let Some(item) = item {
            suggestions.push(trim(item).to_string());
        } else if line == "昨日没有新结论。" {
            conclusions = Some(0);
        } else if let Some(count) = many {
            conclusions = Some(count);
        } else if line.starts_with("昨日结论：") {
            conclusions = Some(1);
        } else if line == "没有未完成的待办。" {
            todos = Some(0);
        } else if let Some(count) = todo {
            todos = Some(count);
        } else if let Some(count) = recent_todo {
            todos = Some(count);
            recent = true;
        } else if line == "今日接续：" && todos.is_none() {
            items = true;
            listing_items = true;
            recent = true;
            suggestions.clear();
        } else if line == "今天没有特别建议跟进的话题。" || line == "没有需要接续的昨日待办。" {
            suggestions.clear();
            if todos.is_none() {
                recent = true;
            }
        } else if let Some(names) = line.strip_prefix("建议跟进：") {
            suggestions = split_names(names);
        } else if let Some(names) = line.strip_prefix("今日接续：") {
            suggestions = split_names(names);
        } else if line.starts_with("数据不完整：") {
            note = Some(line.to_string());
        } else {
            return None;
        }
    }
    if let Some(decided) = &decided {
        // 现在的早报：没有结论数行，必须有今日接续段（列表或「没有需要接续」）。
        if conclusions.is_some() || todos.is_some() || !recent {
            return None;
        }
        // 列表段不能是空的，编号行之后也不能再说「没有需要接续」。
        if items != !suggestions.is_empty() || (decided_header && decided.is_empty()) {
            return None;
        }
        conclusions = Some(decided.len() as u64);
    }
    let conclusions = conclusions?;
    // 旧早报必有待办数；没有待办数的只能是现在的「今日接续」句式。
    if todos.is_none() && !recent {
        return None;
    }
    Some(Digest { conclusions, decided, todos, suggestions, items, recent, note })
}

/// 详情接口返回的结论全文，拆成列表项。
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct DigestDetail {
    pub conclusions: Vec<(String, Option<String>)>,
    pub note: Option<String>,
    pub suggestions: Vec<String>,
}

const TOPIC_MARK: &str = "  —— ";

pub fn parse_digest_detail(detail: &str) -> Option<DigestDetail> {
    let mut parsed = DigestDetail::default();
    for raw in detail.replace("\r\n", "\n").split('\n') {
        let line = trim(raw);
        if line.is_empty() || line == "建议跟进" || line == "今日接续" || line == "昨日没有新结论。" || counted(line, "昨日结论（", " 条）", true).is_some() {
            continue;
        }
        if let Some(body) = numbered(line, true) {
            match body.rfind(TOPIC_MARK) {
                None => parsed.conclusions.push((body.to_string(), None)),
                Some(cut) => {
                    let topic = trim(&body[cut + TOPIC_MARK.len()..]);
                    parsed.conclusions.push((trim(&body[..cut]).to_string(), (!topic.is_empty()).then(|| topic.to_string())));
                }
            }
        } else if let Some(item) = line.strip_prefix("· ") {
            parsed.suggestions.push(trim(item).to_string());
        } else if let Some(text) = line.strip_prefix("……") {
            parsed.note = Some(trim(text).to_string());
        } else {
            return None;
        }
    }
    Some(parsed)
}

/// 「昨天定下的」各行对应的话题：优先用早报存下的话题编号（按位置），
/// 没有编号的旧数据按名字找（正文里话题名的「：」换成了空格，被截短的以「…」结尾）。
pub fn digest_decided_links(decided: &[(String, String)], topic_ids: Option<&[String]>, topics: &[(String, String)]) -> Vec<Option<String>> {
    if let Some(ids) = topic_ids.filter(|ids| ids.len() == decided.len()) {
        let known: HashSet<&str> = topics.iter().map(|(id, _)| id.as_str()).collect();
        return ids.iter().map(|id| known.contains(id.as_str()).then(|| id.clone())).collect();
    }
    let by_name: Vec<(String, String)> = topics.iter().map(|(id, name)| (id.clone(), trim(name).replace('：', " "))).collect();
    let names: Vec<String> = decided.iter().map(|(topic, _)| topic.clone()).collect();
    digest_topic_links(&names, None, &by_name, false).into_iter().map(|(_, id)| id).collect()
}

/// 早报「建议跟进 / 今日接续」每一项对应的话题；对不上的 `topic_id` 为 `None`。
pub fn digest_topic_links(suggestions: &[String], topic_ids: Option<&[String]>, topics: &[(String, String)], items: bool) -> Vec<(String, Option<String>)> {
    if items {
        // 具体待办：文字保留原样，按位置对上所在话题。
        let known: HashSet<&str> = topics.iter().map(|(id, _)| id.as_str()).collect();
        return suggestions
            .iter()
            .enumerate()
            .map(|(index, name)| {
                let id = topic_ids.and_then(|ids| ids.get(index)).filter(|id| known.contains(id.as_str()));
                (name.clone(), id.cloned())
            })
            .collect();
    }
    if let Some(ids) = topic_ids {
        let by_id: HashMap<&str, &str> = topics.iter().map(|(id, name)| (id.as_str(), name.as_str())).collect();
        let resolved: Option<Vec<(String, Option<String>)>> = ids.iter().map(|id| by_id.get(id.as_str()).map(|name| (name.to_string(), Some(id.clone())))).collect();
        return resolved.unwrap_or_else(|| suggestions.iter().map(|name| (name.clone(), None)).collect());
    }
    suggestions
        .iter()
        .map(|name| {
            let prefix = name.strip_suffix('…').map(|rest| rest.trim_end().to_string()).unwrap_or_default();
            let mut matches = topics.iter().filter(|(_, topic)| {
                let candidate = trim(topic);
                candidate == name || (!prefix.is_empty() && candidate.starts_with(&prefix))
            });
            match (matches.next(), matches.next()) {
                (Some((id, topic)), None) => (topic.clone(), Some(id.clone())),
                _ => (name.clone(), None),
            }
        })
        .collect()
}

/// 当地日历日往后 `days` 天的 09:00，换成 UTC 的 ISO 时间（带毫秒，和 JS `toISOString` 同格式）。
/// `offset_secs(utc 秒)` 给出显示时区相对 UTC 的偏移。
pub fn snooze_until(now_ms: i64, offset_secs: impl Fn(i64) -> i64, days: i64) -> String {
    let offset = offset_secs(now_ms.div_euclid(1000));
    let today = zoned(now_ms, offset);
    let wall = (days_from_civil_pub(today.year, today.month, today.day) + days) * 86_400 + 9 * 3600;
    let mut instant = wall - offset;
    // 跨夏令时：按目标时刻的偏移再算一次。
    let shifted = offset_secs(instant);
    if shifted != offset {
        instant = wall - shifted;
    }
    iso_from_secs(instant)
}

fn iso_from_secs(secs: i64) -> String {
    let parts = zoned(secs * 1000, 0);
    let second = secs.rem_euclid(60);
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.000Z", parts.year, parts.month, parts.day, parts.hour, parts.minute, second)
}

const TODO_TITLE_MAX: usize = 180;
const DESCRIPTION_MAX: usize = 20_000;

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// 按 UTF-16 单位截到 `max`，不拆开代理对（网页 `slice` 按 UTF-16 单位）。
fn utf16_prefix(text: &str, max: usize) -> String {
    let mut used = 0;
    let mut out = String::new();
    for c in text.chars() {
        used += c.len_utf16();
        if used > max {
            break;
        }
        out.push(c);
    }
    out
}

/// 把提醒转成 `/api/tasks` 的新建请求体：不指定项目，只记下来跟进，不会自动派给 T3。
pub fn reminder_to_task(text: &str, topic_name: Option<&str>, note: Option<&str>) -> Value {
    let full = trim(text);
    let lines: Vec<String> = full.replace("\r\n", "\n").split('\n').map(|line| trim(line).to_string()).filter(|line| !line.is_empty()).collect();
    let first = lines.first().map_or(full, String::as_str);
    let collapsed = first.split(|c: char| c.is_whitespace() || c == '\u{feff}').filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ");
    let headline = if collapsed.is_empty() { "记忆提醒跟进".to_string() } else { collapsed };
    let topic = trim(topic_name.unwrap_or(""));
    let raw_title = if !topic.is_empty() && !headline.contains(topic) { format!("[{topic}] {headline}") } else { headline };
    let long = utf16_len(&raw_title) > TODO_TITLE_MAX;
    let title = if long { format!("{}…", utf16_prefix(&raw_title, TODO_TITLE_MAX - 1)) } else { raw_title };

    let mut parts: Vec<String> = Vec::new();
    if lines.len() > 1 || long {
        parts.push(full.to_string());
    }
    let clean_note = trim(note.unwrap_or(""));
    if !clean_note.is_empty() {
        parts.push(format!("备注：{clean_note}"));
    }
    parts.push(if topic.is_empty() { "来源：记忆提醒".to_string() } else { format!("来源：记忆提醒 · 话题「{topic}」") });
    json!({ "title": title, "description": utf16_prefix(&parts.join("\n\n"), DESCRIPTION_MAX), "projectId": null, "priority": 2 })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reminder(kind: &str, topic: Option<&str>) -> Reminder {
        Reminder { id: "r".into(), kind: kind.into(), topic_id: topic.map(str::to_string), topic_name: None, session_key: None, text: String::new(), reply: None, digest_topic_ids: None, digest_decided_topic_ids: None }
    }

    #[test]
    fn kinds() {
        assert!(is_digest(&reminder("recall", None)));
        assert!(is_digest(&reminder("morning_digest", Some("t"))));
        assert!(is_digest(&reminder("weekly_review", Some("t"))));
        assert!(!is_digest(&reminder("recall", Some("t"))));
        assert!(is_recall(&reminder("recall_quiet", None)) && !is_recall(&reminder("stale", None)));
    }

    #[test]
    fn parses_the_list() {
        let list = parse_reminders(&json!({ "reminders": [
            { "reminderId": "a", "kind": "recall", "topicId": "t1", "topicName": "话题", "sessionKey": "s", "text": "hi", "reply": "好", "digestFollowUpTopicIds": ["x", "y"] },
            { "kind": "no id" },
            { "reminderId": "b", "topicId": null, "text": "x" },
        ] }));
        assert_eq!(list.len(), 2);
        assert_eq!((list[0].topic_name.as_deref(), list[0].reply.as_deref(), list[0].digest_topic_ids.clone()), (Some("话题"), Some("好"), Some(vec!["x".to_string(), "y".to_string()])));
        assert_eq!((list[1].topic_id.clone(), list[1].kind.as_str()), (None, ""));
        assert!(parse_reminders(&json!({})).is_empty());
    }

    #[test]
    fn digest_old_format() {
        let digest = parse_digest("昨日结论 3 条：第一条被截短…\n未完成待办 5 件。\n建议跟进：话题甲、话题乙。").unwrap();
        assert_eq!((digest.conclusions, digest.todos, digest.recent, digest.items), (3, Some(5), false, false));
        assert_eq!(digest.suggestions, vec!["话题甲", "话题乙"]);
        let one = parse_digest("昨日结论：只有一条\n没有未完成的待办。\n今天没有特别建议跟进的话题。").unwrap();
        assert_eq!((one.conclusions, one.todos, one.recent), (1, Some(0), false), "有待办数时「没有建议」不置 recent（和网页一致）");
        assert!(parse_digest("昨日没有新结论。\n没有未完成的待办。").unwrap().suggestions.is_empty());
    }

    #[test]
    fn digest_new_format_lists_items() {
        assert_eq!(parse_digest("昨日结论 2 条：甲…\n昨日新增待办 4 件未完成。\n今日接续：\n1. 修登录"), None, "已有待办数时「今日接续：」按旧句式读，后面的编号行认不出（和网页一致）");
        let recent = parse_digest("昨日结论 2 条：甲…\n昨日新增待办 4 件未完成。\n今日接续：甲、乙。").unwrap();
        assert_eq!((recent.conclusions, recent.todos, recent.recent, recent.items), (2, Some(4), true, false));
        let digest = parse_digest("昨日没有新结论。\n今日接续：\n1. 修登录\n2. 写文档 \n数据不完整：缺一台设备").unwrap();
        assert_eq!((digest.items, digest.recent, digest.todos), (true, true, None));
        assert_eq!(digest.suggestions, vec!["修登录", "写文档"]);
        assert_eq!(digest.note.as_deref(), Some("数据不完整：缺一台设备"));
    }

    #[test]
    fn digest_lists_decisions_per_topic() {
        let digest = parse_digest("今日接续：\n1. 重跑任务\n昨天定下的：\n· 法务合同系统：只取表单客户名\n· U-Brain：远端优先").unwrap();
        assert_eq!((digest.conclusions, digest.items, digest.recent, digest.todos), (2, true, true, None));
        assert_eq!(digest.suggestions, vec!["重跑任务"]);
        assert_eq!(
            digest.decided,
            Some(vec![("法务合同系统".to_string(), "只取表单客户名".to_string()), ("U-Brain".to_string(), "远端优先".to_string())])
        );
        let empty = parse_digest("没有需要接续的昨日待办。\n昨天没有新结论。").unwrap();
        assert_eq!((empty.conclusions, empty.decided, empty.items), (0, Some(Vec::new()), false));
        assert_eq!(parse_digest("昨天定下的：\n· 甲：一条"), None, "缺今日接续段");
        assert_eq!(parse_digest("今日接续：\n1. 事\n昨天定下的：\n没有冒号的一行"), None);
        assert_eq!(parse_digest("今日接续：\n1. 事\n昨天定下的：\n· 甲："), None, "结论为空");
        assert_eq!(parse_digest("今日接续：\n昨天定下的：\n· 甲：一条"), None, "接续段是空的");
        assert_eq!(parse_digest("今日接续：\n1. 事\n昨天定下的："), None, "结论段是空的");
        assert_eq!(parse_digest("今日接续：\n1. 事\n没有需要接续的昨日待办。\n昨天没有新结论。"), None, "前后矛盾");
    }

    #[test]
    fn digest_decided_links_prefer_stored_ids() {
        let topics = vec![("t-legal".to_string(), "法务：合同".to_string()), ("t-ub".to_string(), "U-Brain".to_string())];
        let decided = vec![("法务 合同".to_string(), "甲".to_string()), ("U-Brain".to_string(), "乙".to_string())];
        let stored = vec!["t-legal".to_string(), "t-gone".to_string()];
        assert_eq!(digest_decided_links(&decided, Some(&stored), &topics), vec![Some("t-legal".to_string()), None]);
        assert_eq!(digest_decided_links(&decided, None, &topics), vec![Some("t-legal".to_string()), Some("t-ub".to_string())]);
    }

    #[test]
    fn digest_rejects_unknown_sentences() {
        assert_eq!(parse_digest("随便一句话"), None);
        assert_eq!(parse_digest("昨日结论 3 条：x\n未完成待办 5 件"), None, "少了句号");
        assert_eq!(parse_digest("未完成待办 5 件。"), None, "没有结论数");
        assert_eq!(parse_digest("昨日没有新结论。"), None, "没有待办数也不是接续句式");
    }

    #[test]
    fn detail_splits_conclusions_and_topics() {
        let detail = parse_digest_detail("昨日结论（2 条）\n1. 甲结论  —— 话题一\n2. 乙结论\n建议跟进\n· 话题二\n……还有 3 条").unwrap();
        assert_eq!(detail.conclusions, vec![("甲结论".to_string(), Some("话题一".to_string())), ("乙结论".to_string(), None)]);
        assert_eq!((detail.suggestions, detail.note.as_deref()), (vec!["话题二".to_string()], Some("还有 3 条")));
        assert_eq!(parse_digest_detail("1. 丙  —— ").unwrap().conclusions, vec![("丙  ——".to_string(), None)], "行尾空格先被去掉，找不到分隔（和网页一致）");
        assert_eq!(parse_digest_detail("不认识的行"), None);
        assert_eq!(parse_digest_detail("昨日没有新结论。").unwrap(), DigestDetail::default());
    }

    fn topics() -> Vec<(String, String)> {
        vec![("t1".into(), "法务合同系统".into()), ("t2".into(), "环世控制塔".into()), ("t3".into(), "法务合同系统二期".into())]
    }

    #[test]
    fn links_by_ids_names_and_items() {
        let names = vec!["甲".to_string(), "乙".to_string()];
        let ids = vec!["t2".to_string(), "t1".to_string()];
        assert_eq!(digest_topic_links(&names, Some(&ids), &topics(), false), vec![("环世控制塔".to_string(), Some("t2".to_string())), ("法务合同系统".to_string(), Some("t1".to_string()))]);
        let missing = vec!["t2".to_string(), "gone".to_string()];
        assert_eq!(digest_topic_links(&names, Some(&missing), &topics(), false), vec![("甲".to_string(), None), ("乙".to_string(), None)]);
        assert_eq!(digest_topic_links(&names, Some(&missing), &topics(), true), vec![("甲".to_string(), Some("t2".to_string())), ("乙".to_string(), None)]);
        let by_name = vec!["环世控制塔".to_string(), "法务合同系统".to_string(), "环世…".to_string(), "法务…".to_string(), "没有".to_string()];
        let links = digest_topic_links(&by_name, None, &topics(), false);
        assert_eq!(links[0].1.as_deref(), Some("t2"));
        assert_eq!(links[1].1.as_deref(), Some("t1"), "全名只匹配一个");
        assert_eq!(links[2], ("环世控制塔".to_string(), Some("t2".to_string())), "截短的名字按前缀补全");
        assert_eq!(links[3].1, None, "前缀对上两个话题就不猜");
        assert_eq!(links[4], ("没有".to_string(), None));
    }

    #[test]
    fn snooze_is_nine_in_the_morning() {
        let shanghai = |_| 8 * 3600;
        // 2026-12-09 18:00 上海 = 10:00 UTC
        let now = 1_796_810_400_000;
        assert_eq!(zoned(now, 8 * 3600).hour, 18);
        assert_eq!(snooze_until(now, shanghai, 1), "2026-12-10T01:00:00.000Z");
        assert_eq!(snooze_until(now, shanghai, 7), "2026-12-16T01:00:00.000Z");
        // 凌晨 1 点（上海）还是当地「今天」。
        let early = now - 17 * 3_600_000 + 0;
        assert_eq!(zoned(early, 8 * 3600).hour, 1);
        assert_eq!(snooze_until(early, shanghai, 1), "2026-12-10T01:00:00.000Z");
        // 西五区：上海的次日 09:00 是 14:00 UTC。
        assert_eq!(snooze_until(now, |_| -5 * 3600, 3), "2026-12-12T14:00:00.000Z");
        assert_eq!(Snooze::ALL.map(Snooze::days), [1, 3, 7]);
    }

    #[test]
    fn task_from_a_single_line_reminder() {
        let task = reminder_to_task("  该回头看看  登录页  ", Some("法务合同系统"), None);
        assert_eq!(task["title"], "[法务合同系统] 该回头看看 登录页");
        assert_eq!(task["description"], "来源：记忆提醒 · 话题「法务合同系统」");
        assert_eq!((task["priority"].clone(), task["projectId"].clone()), (json!(2), Value::Null));
        let named = reminder_to_task("法务合同系统有新进展", Some("法务合同系统"), Some(" 周五前 "));
        assert_eq!(named["title"], "法务合同系统有新进展", "标题里已有话题名就不再加前缀");
        assert_eq!(named["description"], "备注：周五前\n\n来源：记忆提醒 · 话题「法务合同系统」");
        assert_eq!(reminder_to_task("  ", None, None)["title"], "记忆提醒跟进");
        assert_eq!(reminder_to_task("x", None, None)["description"], "来源：记忆提醒");
    }

    #[test]
    fn task_keeps_full_text_for_multiline_and_long_titles() {
        let multi = reminder_to_task("第一行\n\n第二行", None, None);
        assert_eq!((multi["title"].clone(), multi["description"].clone()), (json!("第一行"), json!("第一行\n\n第二行\n\n来源：记忆提醒")));
        let long = "字".repeat(200);
        let task = reminder_to_task(&long, None, None);
        assert_eq!(task["title"].as_str().unwrap().chars().count(), 180);
        assert!(task["title"].as_str().unwrap().ends_with('…'));
        assert!(task["description"].as_str().unwrap().starts_with(&long));
    }
}
