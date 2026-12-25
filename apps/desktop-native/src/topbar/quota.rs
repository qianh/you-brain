//! 顶栏用量条：和网页 `apps/web/src/pages/panel/quota.ts` 同一套规则：显示哪些模型、
//! 按什么顺序、每个窗口怎么写、什么时候变色。

use std::collections::HashSet;

use serde_json::Value;

use super::Language;

/// 设置里勾选要显示哪些模型的偏好键（网页 `use-quota-selection.ts` 的 `KEY`）。
pub const DISPLAY_PREF: &str = "you-brain.quota-display";

/// 没勾选过时，7 天内采集过会话的来源算在用。
const RECENT_MS: i64 = 7 * 24 * 60 * 60_000;

/// 认识的模型：标签和默认采集来源，顺序就是显示顺序。
const AGENTS: [(&str, &[&str], &str); 13] = [
    ("claude", &["claude-code"], "Claude Code"),
    ("codex", &["codex", "t3-code"], "Codex"),
    ("cursor", &["cursor"], "Cursor"),
    ("grok", &["grok-build"], "Grok"),
    ("zcode", &["zcode"], "ZCode"),
    ("gemini", &["gemini-cli"], "Gemini CLI"),
    ("antigravity", &[], "Antigravity"),
    ("kimi", &[], "Kimi CLI"),
    ("opencode", &[], "OpenCode"),
    ("qwen", &[], "Qwen Code"),
    ("windsurf", &[], "Windsurf"),
    ("trae", &[], "Trae"),
    ("pi", &[], "Pi"),
];

/// 用户要求永远不显示的。
const HIDDEN: [&str; 5] = ["copilot", "qoder", "kiro", "workbuddy", "workbuddy-ai"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Ok,
    Warn,
    Danger,
}

/// 顶栏上一个模型的一格：`Claude Code  5h 13%  7d 79%`。
#[derive(Clone, Debug, PartialEq)]
pub struct Card {
    pub label: String,
    /// magpie 这次没读到，数字是旧的；显示时调淡。
    pub stale: bool,
    pub windows: Vec<(String, Tone)>,
    // 以下只在悬停的明细里用。
    pub plan: Option<String>,
    pub read_at: Option<i64>,
    pub details: Vec<Detail>,
    /// 走网关的 Token 消耗：今天、近 3 天、近 7 天。
    pub tokens: Option<[f64; 3]>,
}

/// 导航栏额度图标的颜色：所有格子里最紧张的那个窗口；没有格子时为 `None`（不显示图标）。
pub fn worst_tone(cards: &[Card]) -> Option<Tone> {
    if cards.is_empty() {
        return None;
    }
    let rank = |tone: Tone| match tone {
        Tone::Ok => 0,
        Tone::Warn => 1,
        Tone::Danger => 2,
    };
    let worst = cards.iter().flat_map(|card| card.details.iter().map(|detail| detail.tone)).max_by_key(|tone| rank(*tone));
    Some(worst.unwrap_or(Tone::Ok))
}

/// 一个额度窗口。
#[derive(Clone, Debug, PartialEq)]
pub struct Detail {
    pub name: String,
    pub used: f64,
    pub tone: Tone,
    pub resets_at: Option<i64>,
}

/// "5 hours" → "5 小时"（只在中文里换）；认不出的原样返回。
pub fn window_label(name: &str, language: Language) -> String {
    let digits = name.chars().take_while(char::is_ascii_digit).count();
    if language != Language::Zh || digits == 0 {
        return name.to_string();
    }
    let (number, after) = name.split_at(digits);
    let after = after.trim_start();
    let lower = after.to_ascii_lowercase();
    let (unit, word) = if lower.starts_with("hour") {
        ("小时", 4)
    } else if lower.starts_with("day") {
        ("天", 3)
    } else {
        return name.to_string();
    };
    let mut rest = &after[word..];
    if rest.starts_with(['s', 'S']) {
        rest = &rest[1..];
    }
    format!("{number} {unit}{rest}")
}

/// "4 小时后" / "in 4h"；没有时间或已经过了为 `None`。
pub fn reset_in(resets_at: Option<i64>, now_ms: i64, language: Language) -> Option<String> {
    let left = resets_at?.checked_sub(now_ms).filter(|left| *left > 0)?;
    let minutes = ((left as f64 / 60_000.0).round() as i64).max(1);
    let zh = language == Language::Zh;
    Some(match (minutes, minutes / 60) {
        (minutes, 0) => if zh { format!("{minutes} 分钟后") } else { format!("in {minutes}m") },
        (_, hours) if hours < 24 => if zh { format!("{hours} 小时后") } else { format!("in {hours}h") },
        (_, hours) => if zh { format!("{} 天后", hours / 24) } else { format!("in {}d", hours / 24) },
    })
}

pub fn stale_label(read_at: i64, now_ms: i64, language: Language) -> String {
    let minutes = (((now_ms - read_at) as f64 / 60_000.0).round() as i64).max(1);
    if language == Language::Zh { format!("{minutes} 分钟前") } else { format!("{minutes} min ago") }
}

pub fn token_spans(language: Language) -> [&'static str; 3] {
    if language == Language::Zh { ["今天", "近 3 天", "近 7 天"] } else { ["Today", "Last 3 days", "Last 7 days"] }
}

pub fn none_label(language: Language) -> &'static str {
    if language == Language::Zh { "暂无额度数据" } else { "No usage data yet" }
}

pub fn tone(used: f64) -> Tone {
    if used >= 95.0 {
        Tone::Danger
    } else if used >= 80.0 {
        Tone::Warn
    } else {
        Tone::Ok
    }
}

/// 能勾选的模型：只列当前有真实额度窗口或网关 Token 用量的模型；认识的按固定顺序在前，其余按 id 排。
pub fn options(quota: &Value) -> Vec<(String, String)> {
    let mut ids: HashSet<String> = HashSet::new();
    for account in accounts(quota) {
        if active_with_windows(account) {
            if let Some(agent) = account.get("agent").and_then(Value::as_str) {
                ids.insert(agent.to_string());
            }
        }
    }
    if let Some(tokens) = quota.get("tokens").and_then(Value::as_object) {
        ids.extend(tokens.keys().cloned());
    }
    let mut result: Vec<(String, String)> = AGENTS
        .iter()
        .filter(|(agent, _, _)| ids.contains(*agent))
        .map(|(agent, _, label)| (agent.to_string(), label.to_string()))
        .collect();
    let mut rest: Vec<&String> = ids.iter().filter(|id| !AGENTS.iter().any(|(agent, _, _)| agent == id)).collect();
    rest.sort();
    result.extend(rest.into_iter().map(|id| (id.clone(), id.clone())));
    result.retain(|(agent, _)| !HIDDEN.contains(&agent.as_str()));
    result
}

/// 勾选了哪些：偏好里存的 JSON 数组；没存过（或存坏了）就取 7 天内用过的。
pub fn selection(stored: Option<&str>, captures: Option<&Value>, now_ms: i64) -> HashSet<String> {
    if let Some(stored) = stored {
        if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(stored) {
            return items.iter().filter_map(Value::as_str).map(str::to_string).collect();
        }
    }
    let recent: HashSet<&str> = captures
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|capture| {
            capture
                .get("lastCaptureAt")
                .and_then(Value::as_str)
                .and_then(parse_iso_ms)
                .is_some_and(|at| now_ms - at <= RECENT_MS)
        })
        .filter_map(|capture| capture.get("source").and_then(Value::as_str))
        .collect();
    AGENTS
        .iter()
        .filter(|(_, sources, _)| sources.iter().any(|source| recent.contains(source)))
        .map(|(agent, _, _)| agent.to_string())
        .collect()
}

/// 用量明细里的格子，和网页 `quotaCards` 一致：勾了但 magpie 没数字的也给一格，表示勾选生效了。
pub fn cards(quota: &Value, selected: &HashSet<String>) -> Vec<Card> {
    let tokens = quota.get("tokens").and_then(Value::as_object);
    let mut cards = Vec::new();
    for (agent, label) in options(quota) {
        if !selected.contains(&agent) {
            continue;
        }
        let account = accounts(quota).find(|account| {
            account.get("agent").and_then(Value::as_str) == Some(agent.as_str()) && active_with_windows(account)
        });
        let agent_tokens = tokens.and_then(|tokens| tokens.get(&agent));
        let mut windows: Vec<(String, Tone)> = account
            .and_then(|account| account.get("windows"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|window| {
                let name = window.get("name").and_then(Value::as_str).unwrap_or("");
                let used = window.get("used").and_then(Value::as_f64).unwrap_or(0.0);
                (format!("{} {}%", short_window_label(name), used.round() as i64), tone(used))
            })
            .collect();
        let seven_days = agent_tokens
            .and_then(|tokens| tokens.pointer("/sevenDays/total"))
            .and_then(Value::as_f64);
        if let Some(total) = seven_days {
            windows.push((format!("7d {}", token_count(total)), Tone::Ok));
        }
        let stale = account.and_then(|account| account.get("stale")).and_then(Value::as_bool).unwrap_or(false);
        let details = account
            .and_then(|account| account.get("windows"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|window| {
                let used = window.get("used").and_then(Value::as_f64).unwrap_or(0.0);
                Detail {
                    name: window.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                    used,
                    tone: tone(used),
                    resets_at: window.get("resetsAt").and_then(Value::as_str).and_then(parse_iso_ms),
                }
            })
            .collect();
        let total = |span: &str| agent_tokens.and_then(|tokens| tokens.pointer(&format!("/{span}/total"))).and_then(Value::as_f64).unwrap_or(0.0);
        let tokens = agent_tokens.map(|_| [total("today"), total("threeDays"), total("sevenDays")]);
        let text = |key: &str| account.and_then(|account| account.get(key)).and_then(Value::as_str);
        let plan = text("plan").filter(|plan| !plan.is_empty()).map(str::to_string);
        let read_at = text("readAt").and_then(parse_iso_ms);
        cards.push(Card { label, stale, windows, plan, read_at, details, tokens });
    }
    cards
}

fn accounts(quota: &Value) -> impl Iterator<Item = &Value> {
    quota.get("accounts").and_then(Value::as_array).into_iter().flatten()
}

fn active_with_windows(account: &Value) -> bool {
    account.get("active").and_then(Value::as_bool) == Some(true)
        && account.get("windows").and_then(Value::as_array).is_some_and(|windows| !windows.is_empty())
}

/// "5 hours" → "5h"，"7 days · Fable" → "7d Fable"；认不出的原样返回。
pub fn short_window_label(name: &str) -> String {
    let digits = name.chars().take_while(char::is_ascii_digit).count();
    if digits == 0 {
        return name.to_string();
    }
    let (number, after) = name.split_at(digits);
    let after = after.trim_start();
    let lower = after.to_ascii_lowercase();
    let (unit, word) = if lower.starts_with("hour") {
        ('h', 4)
    } else if lower.starts_with("day") {
        ('d', 3)
    } else {
        return name.to_string();
    };
    let mut rest = &after[word..];
    if rest.starts_with(['s', 'S']) {
        rest = &rest[1..];
    }
    let trimmed = rest.trim_start();
    let rest = match trimmed.strip_prefix('·') {
        Some(tail) => format!(" {}", tail.trim_start()),
        None => rest.to_string(),
    };
    format!("{number}{unit}{}", rest.trim_end())
}

/// "339.9M"、"17K"、"842"。
pub fn token_count(total: f64) -> String {
    if total >= 1_000_000.0 {
        format!("{:.1}M", total / 1_000_000.0)
    } else if total >= 1_000.0 {
        format!("{}K", (total / 1_000.0).round() as i64)
    } else {
        format!("{total}")
    }
}

/// ISO 8601 时间（`2026-12-08T01:06:59.234Z`、带 `+08:00` 也行）转成毫秒；认不出为 `None`。
pub fn parse_iso_ms(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    let number = |range: std::ops::Range<usize>| -> Option<i64> {
        let part = text.get(range)?;
        if !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        part.parse().ok()
    };
    if bytes.len() < 19 || bytes[4] != b'-' || bytes[7] != b'-' || !matches!(bytes[10], b'T' | b't' | b' ') {
        return None;
    }
    let (year, month, day) = (number(0..4)?, number(5..7)?, number(8..10)?);
    let (hour, minute, second) = (number(11..13)?, number(14..16)?, number(17..19)?);
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let mut at = 19;
    let mut millis = 0;
    if bytes.get(at) == Some(&b'.') {
        let start = at + 1;
        let mut end = start;
        while end < bytes.len() && bytes[end].is_ascii_digit() {
            end += 1;
        }
        if end == start {
            return None;
        }
        let fraction = &text[start..end.min(start + 3)];
        millis = fraction.parse::<i64>().ok()? * 10_i64.pow(3 - fraction.len() as u32);
        at = end;
    }
    let offset_minutes = match bytes.get(at) {
        None => 0,
        Some(b'Z' | b'z') if at + 1 == bytes.len() => 0,
        Some(sign @ (b'+' | b'-')) if bytes.len() == at + 6 && bytes[at + 3] == b':' => {
            let minutes = number(at + 1..at + 3)? * 60 + number(at + 4..at + 6)?;
            if *sign == b'+' { minutes } else { -minutes }
        }
        _ => return None,
    };
    let days = days_from_civil(year, month, day);
    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second - offset_minutes * 60;
    Some(seconds * 1_000 + millis)
}

/// 公历日期到 1970-01-01 的天数（Howard Hinnant 的算法）。
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let month_index = (month + 9) % 12;
    let day_of_year = (153 * month_index + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn icon_takes_the_tightest_window() {
        let detail = |used: f64| Detail { name: "5 hours".into(), used, tone: tone(used), resets_at: None };
        let card = |details: Vec<Detail>| Card {
            label: "Claude Code".into(),
            stale: false,
            windows: Vec::new(),
            plan: None,
            read_at: None,
            details,
            tokens: None,
        };
        assert_eq!(worst_tone(&[]), None);
        assert_eq!(worst_tone(&[card(Vec::new())]), Some(Tone::Ok));
        assert_eq!(worst_tone(&[card(vec![detail(12.0)]), card(vec![detail(85.0), detail(3.0)])]), Some(Tone::Warn));
        assert_eq!(worst_tone(&[card(vec![detail(96.0)]), card(vec![detail(85.0)])]), Some(Tone::Danger));
    }

    #[test]
    fn shortens_window_names_like_the_web() {
        assert_eq!(short_window_label("5 hours"), "5h");
        assert_eq!(short_window_label("7 days"), "7d");
        assert_eq!(short_window_label("1 hour"), "1h");
        assert_eq!(short_window_label("7 days · Fable"), "7d Fable");
        assert_eq!(short_window_label("5 Hours · Claude+GPT"), "5h Claude+GPT");
        assert_eq!(short_window_label("Cursor Models"), "Cursor Models");
        assert_eq!(short_window_label("30 credits"), "30 credits");
    }

    #[test]
    fn counts_tokens_compactly() {
        assert_eq!(token_count(339_912_345.0), "339.9M");
        assert_eq!(token_count(17_499.0), "17K");
        assert_eq!(token_count(842.0), "842");
    }

    #[test]
    fn colours_windows_by_how_much_is_used() {
        assert_eq!(tone(79.0), Tone::Ok);
        assert_eq!(tone(80.0), Tone::Warn);
        assert_eq!(tone(95.0), Tone::Danger);
    }

    #[test]
    fn parses_daemon_timestamps() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_iso_ms("2026-12-08T01:06:59.234Z"), Some(1_796_692_019_234));
        assert_eq!(parse_iso_ms("2026-12-08T09:06:59.234+08:00"), Some(1_796_692_019_234));
        assert_eq!(parse_iso_ms("2026-12-08T01:06:59Z"), Some(1_796_692_019_000));
        assert_eq!(parse_iso_ms("yesterday"), None);
    }

    #[test]
    fn stored_selection_wins_and_falls_back_to_recent_sources() {
        let now = parse_iso_ms("2026-12-08T00:00:00Z").unwrap();
        let captures = json!([
            { "source": "claude-code", "lastCaptureAt": "2026-12-07T00:00:00Z" },
            { "source": "codex", "lastCaptureAt": "2026-11-01T00:00:00Z" },
            { "source": "grok-build", "lastCaptureAt": null }
        ]);
        let stored = selection(Some(r#"["grok","cursor"]"#), Some(&captures), now);
        assert_eq!(stored, HashSet::from(["grok".to_string(), "cursor".to_string()]));
        let default = selection(None, Some(&captures), now);
        assert_eq!(default, HashSet::from(["claude".to_string()]));
        assert_eq!(selection(Some("not json"), Some(&captures), now), default);
    }

    #[test]
    fn words_the_details_like_the_web() {
        assert_eq!(window_label("5 hours", Language::Zh), "5 小时");
        assert_eq!(window_label("7 days · Fable", Language::Zh), "7 天 · Fable");
        assert_eq!(window_label("5 hours", Language::En), "5 hours");
        assert_eq!(window_label("Cursor Models", Language::Zh), "Cursor Models");
        let now = 1_000_000_000;
        assert_eq!(reset_in(Some(now + 20_000), now, Language::Zh).as_deref(), Some("1 分钟后"));
        assert_eq!(reset_in(Some(now + 59 * 60_000), now, Language::En).as_deref(), Some("in 59m"));
        assert_eq!(reset_in(Some(now + 5 * 3_600_000), now, Language::Zh).as_deref(), Some("5 小时后"));
        assert_eq!(reset_in(Some(now + 49 * 3_600_000), now, Language::En).as_deref(), Some("in 2d"));
        assert_eq!(reset_in(Some(now - 1), now, Language::Zh), None);
        assert_eq!(reset_in(None, now, Language::Zh), None);
        assert_eq!(stale_label(now - 180_000, now, Language::Zh), "3 分钟前");
    }

    #[test]
    fn keeps_what_the_hover_details_need() {
        let quota = json!({
            "local": ["claude", "grok"],
            "accounts": [{ "agent": "claude", "active": true, "stale": false, "plan": "Max", "readAt": "1970-01-01T00:00:01Z",
                "windows": [{ "name": "5 hours", "used": 81, "resetsAt": "1970-01-01T00:00:02Z" }] }],
            "tokens": { "grok": { "today": { "total": 5 }, "threeDays": { "total": 7 }, "sevenDays": { "total": 9 } } }
        });
        let cards = cards(&quota, &HashSet::from(["claude".to_string(), "grok".to_string()]));
        assert_eq!(cards[0].plan.as_deref(), Some("Max"));
        assert_eq!(cards[0].read_at, Some(1_000));
        assert_eq!(cards[0].details, [Detail { name: "5 hours".to_string(), used: 81.0, tone: Tone::Warn, resets_at: Some(2_000) }]);
        assert_eq!(cards[0].tokens, None);
        assert_eq!(cards[1].tokens, Some([5.0, 7.0, 9.0]));
    }

    #[test]
    fn builds_cards_in_the_web_order() {
        let quota = json!({
            "local": ["claude", "codex", "cursor", "zcode"],
            "accounts": [
                { "agent": "cursor", "active": true, "stale": false, "windows": [{ "name": "Total", "used": 2.2 }] },
                { "agent": "claude", "active": true, "stale": true,
                  "windows": [{ "name": "5 hours", "used": 13 }, { "name": "7 days", "used": 96 }] },
                { "agent": "copilot", "active": true, "stale": false, "windows": [{ "name": "Chat", "used": 0 }] },
                { "agent": "workbuddy", "active": true, "stale": false, "windows": [{ "name": "Credits", "used": 0 }] }
            ],
            "tokens": { "codex": { "sevenDays": { "total": 339912345 } } }
        });
        let selected = HashSet::from(["cursor", "claude", "codex", "copilot", "workbuddy", "zcode", "grok"].map(String::from));
        let cards = cards(&quota, &selected);
        let labels: Vec<&str> = cards.iter().map(|card| card.label.as_str()).collect();
        assert_eq!(labels, ["Claude Code", "Codex", "Cursor"]);
        assert!(cards[0].stale);
        assert_eq!(cards[0].windows, [("5h 13%".to_string(), Tone::Ok), ("7d 96%".to_string(), Tone::Danger)]);
        assert_eq!(cards[1].windows, [("7d 339.9M".to_string(), Tone::Ok)]);
        assert_eq!(cards[2].windows, [("Total 2%".to_string(), Tone::Ok)]);
    }

    #[test]
    fn hides_local_only_agents_without_real_quota_data() {
        let quota = json!({
            "local": ["claude", "zcode", "windsurf", "pi"],
            "accounts": [{ "agent": "workbuddy", "active": true, "windows": [{ "name": "Credits", "used": 0 }] }],
            "tokens": {}
        });
        assert_eq!(options(&quota), Vec::<(String, String)>::new());
    }
}
