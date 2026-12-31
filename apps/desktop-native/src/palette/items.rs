//! 命令面板的条目，和网页 `apps/web/src/components/command-palette.tsx` 同一套规则：
//! 输入两个字以上先给"在搜索页查看全部会话"，再按知识库、话题、会话分组列命中；不输入时列最近 3 个话题；
//! 跳转按名字过滤；输入了内容才列操作（同步、刷新、换主题）。

use serde_json::Value;

use crate::theme::ThemeChoice;
use crate::topbar::Language;

#[derive(Clone, Debug, PartialEq)]
pub enum Glyph {
    /// `assets.rs` 里的线稿图标。
    Icon(&'static str),
    /// 会话来源的图标块（网页 `SourceTile`）。
    Source(String),
}

#[derive(Clone, Debug, PartialEq)]
pub enum Run {
    Go(String),
    Sync,
    Refresh,
    Theme(ThemeChoice),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    pub id: String,
    pub group: &'static str,
    pub title: String,
    pub hint: Option<String>,
    pub aside: Option<String>,
    pub glyph: Glyph,
    pub run: Run,
}

/// 会话搜索的一条命中（`/api/search` 的 `results`）。
#[derive(Clone, Debug, PartialEq)]
pub struct Hit {
    pub conversation_id: String,
    pub source: String,
    pub updated_at: String,
    pub excerpt: String,
}

/// 知识库搜索的一条命中（`/api/notion/search` 的 `hits`）。
#[derive(Clone, Debug, PartialEq)]
pub struct Page {
    pub id: String,
    pub title: String,
    pub excerpt: String,
}

/// 话题要用的字段（`/api/topics` 的 `topics`）。
#[derive(Clone, Debug, PartialEq)]
pub struct Topic {
    pub id: String,
    pub name: String,
    pub summary: String,
    pub last_active: String,
    pub history: bool,
    pub aliases: Vec<String>,
}

pub struct Texts {
    pub sessions: &'static str,
    pub knowledge: &'static str,
    pub topics: &'static str,
    pub untitled: &'static str,
    pub recent: &'static str,
    pub jumps: &'static str,
    pub actions: &'static str,
    pub placeholder: &'static str,
    pub empty: &'static str,
    pub select: &'static str,
    pub open: &'static str,
    pub close: &'static str,
    pub sync_started: &'static str,
    pub sync_failed: &'static str,
}

pub fn texts(language: Language) -> Texts {
    match language {
        Language::Zh => Texts {
            sessions: "会话",
            knowledge: "知识库",
            topics: "话题",
            untitled: "无标题",
            recent: "最近话题",
            jumps: "跳转",
            actions: "操作",
            placeholder: "搜索或跳转",
            empty: "没有匹配",
            select: "选择",
            open: "打开",
            close: "关闭",
            sync_started: "已开始同步",
            sync_failed: "没能开始同步",
        },
        Language::En => Texts {
            sessions: "Sessions",
            knowledge: "Knowledge base",
            topics: "Topics",
            untitled: "Untitled",
            recent: "Recent topics",
            jumps: "Jump",
            actions: "Actions",
            placeholder: "Search or jump",
            empty: "No matches",
            select: "Select",
            open: "Open",
            close: "Close",
            sync_started: "Sync started",
            sync_failed: "Couldn’t start sync",
        },
    }
}

/// 至少这么多字才去搜会话（网页一样）。
pub const SEARCH_MIN_CHARS: usize = 2;
pub const SEARCH_LIMIT: usize = 5;
/// 知识库、话题各最多列几条。
pub const GROUP_LIMIT: usize = 3;

pub fn search_query(query: &str) -> Option<&str> {
    let query = query.trim();
    (query.chars().count() >= SEARCH_MIN_CHARS).then_some(query)
}

/// 忽略大小写的包含匹配；空查询全匹配。
pub fn matches(label: &str, query: &str) -> bool {
    let needle = query.trim().to_lowercase();
    needle.is_empty() || label.to_lowercase().contains(&needle)
}

/// 标题里第一处匹配的字节范围，用来高亮（网页 `Highlight`）。
pub fn highlight(text: &str, query: &str) -> Option<std::ops::Range<usize>> {
    let needle: Vec<char> = query.trim().chars().flat_map(char::to_lowercase).collect();
    if needle.is_empty() {
        return None;
    }
    let starts: Vec<usize> = text.char_indices().map(|(at, _)| at).collect();
    for &start in &starts {
        let mut lowered = Vec::new();
        let mut end = start;
        for (offset, ch) in text[start..].char_indices() {
            if lowered.len() >= needle.len() {
                break;
            }
            lowered.extend(ch.to_lowercase());
            end = start + offset + ch.len_utf8();
        }
        if lowered == needle {
            return Some(start..end);
        }
    }
    None
}

/// 同 JS 的 `encodeURIComponent`。
pub fn encode_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

pub fn search_href(query: &str) -> String {
    format!("/search?q={}", encode_component(query))
}

fn topic_href(topic: &Topic) -> String {
    let path = if topic.history { "/topics/history" } else { "/topics" };
    if topic.id.is_empty() {
        return path.to_string();
    }
    format!("{path}?id={}", encode_component(&topic.id))
}

pub fn parse_hits(body: &Value) -> Vec<Hit> {
    body.get("results")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(SEARCH_LIMIT)
        .map(|hit| {
            let text = |key: &str| hit.get(key).and_then(Value::as_str).unwrap_or("").to_string();
            Hit {
                conversation_id: text("conversationId"),
                source: text("source"),
                updated_at: text("updatedAt"),
                excerpt: text("excerpt"),
            }
        })
        .collect()
}

pub fn parse_pages(body: &Value) -> Vec<Page> {
    body.get("hits")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(GROUP_LIMIT)
        .map(|hit| {
            let text = |key: &str| hit.get(key).and_then(Value::as_str).unwrap_or("").to_string();
            Page { id: text("pageId"), title: text("title"), excerpt: text("excerpt") }
        })
        .filter(|page| !page.id.is_empty())
        .collect()
}

/// 摘录压成一行。
pub fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 打字后要列的话题（网页 `matchTopics`）：名字或别名对得上的在前，只在摘要里提到的在后；同一档里最近活跃的在前。
pub fn match_topics<'a>(topics: &'a [Topic], query: &str) -> Vec<&'a Topic> {
    if query.trim().is_empty() {
        return Vec::new();
    }
    let mut ranked: Vec<(u8, &Topic)> = topics
        .iter()
        .filter_map(|topic| {
            if matches(&topic.name, query) || topic.aliases.iter().any(|alias| matches(alias, query)) {
                Some((0, topic))
            } else {
                matches(&topic.summary, query).then_some((1, topic))
            }
        })
        .collect();
    ranked.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.last_active.cmp(&a.1.last_active)));
    ranked.into_iter().take(GROUP_LIMIT).map(|(_, topic)| topic).collect()
}

fn topic_item(topic: &Topic, group: &'static str) -> Item {
    Item {
        id: format!("topic-{}", topic.id),
        group,
        title: topic.name.clone(),
        hint: (!topic.summary.is_empty()).then(|| topic.summary.clone()),
        aside: None,
        glyph: Glyph::Icon("book"),
        run: Run::Go(topic_href(topic)),
    }
}

pub fn parse_topics(body: &Value) -> Vec<Topic> {
    body.get("topics")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|topic| {
            let text = |key: &str| topic.get(key).and_then(Value::as_str).unwrap_or("").to_string();
            Topic {
                id: text("topicId"),
                name: text("name"),
                summary: text("summary"),
                last_active: text("lastActive"),
                history: topic.get("zone").and_then(Value::as_str) == Some("history"),
                aliases: topic.get("aliases").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect(),
            }
        })
        .collect()
}

pub fn items(query: &str, hits: &[Hit], pages: &[Page], topics: &[Topic], language: Language, relative: &dyn Fn(&str) -> String) -> Vec<Item> {
    let zh = language == Language::Zh;
    let t = texts(language);
    let q = query.trim();
    let mut list = Vec::new();
    if let Some(q) = search_query(query) {
        // 放第一行是有意的：输入后直接回车去看完整结果，而不是打开恰好排第一的那条。它上面不加分组标题。
        list.push(Item {
            id: "search-all".into(),
            group: "",
            title: if zh { format!("在搜索页查看「{q}」的全部会话") } else { format!("See all sessions for “{q}”") },
            hint: None,
            aside: None,
            glyph: Glyph::Icon("search"),
            run: Run::Go(search_href(q)),
        });
        for page in pages {
            let hint = one_line(&page.excerpt);
            list.push(Item {
                id: format!("page-{}", page.id),
                group: t.knowledge,
                title: if page.title.trim().is_empty() { t.untitled.to_string() } else { page.title.trim().to_string() },
                hint: (!hint.is_empty()).then_some(hint),
                aside: None,
                glyph: Glyph::Icon("book-open"),
                run: Run::Go(format!("/knowledge?id={}", encode_component(&page.id))),
            });
        }
        list.extend(match_topics(topics, q).into_iter().map(|topic| topic_item(topic, t.topics)));
        for hit in hits {
            list.push(Item {
                id: format!("hit-{}", hit.conversation_id),
                group: t.sessions,
                title: hit.excerpt.split('\n').next().unwrap_or("").to_string(),
                hint: None,
                aside: Some(relative(&hit.updated_at)),
                glyph: Glyph::Source(hit.source.clone()),
                run: Run::Go(search_href(q)),
            });
        }
    } else if q.is_empty() {
        let mut recent: Vec<&Topic> = topics.iter().collect();
        recent.sort_by(|a, b| b.last_active.cmp(&a.last_active));
        list.extend(recent.into_iter().take(3).map(|topic| topic_item(topic, t.recent)));
    }
    let jumps = [
        ("/deck", "指挥台", "Command Deck", "command"),
        ("/todos", "TODO", "TODO", "check-circle"),
        ("/dpaas", "DPaas 发布", "DPaas Releases", "send"),
        ("/knowledge", "知识库", "Knowledge", "book-open"),
        ("/mail", "邮箱", "Mail", "mail"),
        ("/today", "今日", "Today", "calendar"),
        ("/topics", "话题册", "Topics", "book"),
        ("/settings?section=portrait", "数字分身", "Portrait", "user"),
        ("/search", "搜索", "Search", "search"),
        ("/status", "状态", "Status", "activity"),
        ("/settings?section=account", "设置", "Settings", "settings"),
        ("/settings?section=appearance", "外观", "Appearance", "palette"),
    ];
    for (href, label_zh, label_en, icon) in jumps {
        let label = if zh { label_zh } else { label_en };
        if !matches(label, q) {
            continue;
        }
        list.push(Item {
            id: format!("jump-{href}"),
            group: t.jumps,
            title: label.to_string(),
            hint: None,
            aside: None,
            glyph: Glyph::Icon(icon),
            run: Run::Go(href.to_string()),
        });
    }
    if !q.is_empty() {
        let actions = [
            ("sync", "立即同步", "Sync now", "refresh", Run::Sync),
            ("refresh", "刷新", "Reload", "refresh", Run::Refresh),
        ];
        let commands = actions.into_iter().map(|(id, label_zh, label_en, icon, run)| {
            (id, (if zh { label_zh } else { label_en }).to_string(), icon, run)
        });
        let themes = ThemeChoice::ALL.into_iter().map(|choice| {
            let (icon, title) = match choice {
                ThemeChoice::System => ("monitor", if zh { "跟随系统主题" } else { "Follow the system theme" }.to_string()),
                ThemeChoice::Light => ("sun", if zh { "切换到雾蓝 · 浅色" } else { "Switch to light" }.to_string()),
                ThemeChoice::Dark => ("moon", if zh { "切换到深夜 · 深色" } else { "Switch to dark" }.to_string()),
                _ => ("palette", if zh { format!("切换到{}主题", choice.label(false)) } else { format!("Switch to {}", choice.label(true)) }),
            };
            (choice.as_str(), title, icon, Run::Theme(choice))
        });
        for (id, label, icon, run) in commands.chain(themes) {
            let theme_group = matches!(&run, Run::Theme(_)) && matches(if zh { "主题" } else { "Theme" }, q);
            if !theme_group && !matches(&label, q) && !(matches!(&run, Run::Theme(_)) && matches(id, q)) {
                continue;
            }
            list.push(Item {
                id: id.to_string(),
                group: t.actions,
                title: label,
                hint: None,
                aside: None,
                glyph: Glyph::Icon(icon),
                run,
            });
        }
    }
    list
}

pub fn active_index(list: &[Item], selected: Option<&str>) -> usize {
    selected.and_then(|id| list.iter().position(|item| item.id == id)).unwrap_or(0)
}

/// 上下键、Home、End 在列表里移动，上下键到头绕回（网页 `lib/list-nav.ts`）。
pub fn next_index(index: usize, count: usize, key: ListKey) -> usize {
    if count == 0 {
        return 0;
    }
    match key {
        ListKey::Down => (index + 1) % count,
        ListKey::Up => (index + count - 1) % count,
        ListKey::Home => 0,
        ListKey::End => count - 1,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ListKey {
    Up,
    Down,
    Home,
    End,
}

/// 某一时刻在本地时区的年月日时分。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Parts {
    pub year: i64,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
}

/// 1 分钟内「刚刚」，1 小时内「N 分钟前」，同一天「N 小时前」，前一天「昨天 HH:mm」，
/// 同年「M月D日 HH:mm」，跨年带年份（网页 `formatRelative`）。
pub fn format_relative(iso: &str, language: Language, now_ms: i64, parts: &dyn Fn(i64) -> Parts) -> String {
    let zh = language == Language::Zh;
    if iso.trim().is_empty() {
        return "—".into();
    }
    let Some(at) = crate::topbar::quota::parse_iso_ms(iso) else { return iso.to_string() };
    let diff = now_ms - at;
    if diff.abs() < 60_000 {
        return if zh { "刚刚".into() } else { "Just now".into() };
    }
    let then = parts(at);
    let current = parts(now_ms);
    if diff < 0 {
        return stamp(then, zh, then.year != current.year);
    }
    if diff < 3_600_000 {
        let minutes = (diff / 60_000).max(1);
        return unit(minutes, zh, "分钟", "minute");
    }
    if serial(then) == serial(current) {
        let hours = (diff / 3_600_000).max(1);
        return unit(hours, zh, "小时", "hour");
    }
    let clock = format!("{:02}:{:02}", then.hour, then.minute);
    if serial(then) == previous_day(current) {
        return if zh { format!("昨天 {clock}") } else { format!("Yesterday {clock}") };
    }
    stamp(then, zh, then.year != current.year)
}

fn serial(parts: Parts) -> i64 {
    parts.year * 10_000 + parts.month as i64 * 100 + parts.day as i64
}

fn previous_day(parts: Parts) -> i64 {
    let (mut year, mut month, mut day) = (parts.year, parts.month, parts.day);
    if day > 1 {
        day -= 1;
    } else {
        if month > 1 {
            month -= 1;
        } else {
            month = 12;
            year -= 1;
        }
        day = days_in_month(year, month);
    }
    year * 10_000 + month as i64 * 100 + day as i64
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 => 29,
        _ => 28,
    }
}

const EN_MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

fn stamp(parts: Parts, zh: bool, with_year: bool) -> String {
    let clock = format!("{:02}:{:02}", parts.hour, parts.minute);
    if zh {
        let date = format!("{}月{}日", parts.month, parts.day);
        return if with_year { format!("{}年{date} {clock}", parts.year) } else { format!("{date} {clock}") };
    }
    let month = EN_MONTHS.get(parts.month as usize - 1).copied().unwrap_or("");
    if with_year {
        format!("{month} {}, {}, {clock}", parts.day, parts.year)
    } else {
        format!("{month} {}, {clock}", parts.day)
    }
}

fn unit(count: i64, zh: bool, one_zh: &str, one_en: &str) -> String {
    if zh {
        format!("{count} {one_zh}前")
    } else if count == 1 {
        format!("1 {one_en} ago")
    } else {
        format!("{count} {one_en}s ago")
    }
}

/// 本机时区的年月日时分（网页按配置的时区，默认 Asia/Shanghai，和本机一致）。
pub fn local_parts(ms: i64) -> Parts {
    let seconds = ms.div_euclid(1_000) as libc::time_t;
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    // SAFETY: localtime_r 只写我们给的 tm。
    unsafe { libc::localtime_r(&seconds, &mut tm) };
    Parts {
        year: tm.tm_year as i64 + 1900,
        month: tm.tm_mon as u32 + 1,
        day: tm.tm_mday as u32,
        hour: tm.tm_hour as u32,
        minute: tm.tm_min as u32,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::topbar::quota::parse_iso_ms;

    /// 测试用 UTC+8，不依赖跑测试那台机器的时区。
    fn shanghai(ms: i64) -> Parts {
        let shifted = ms + 8 * 3_600_000;
        let days = shifted.div_euclid(86_400_000);
        let rest = shifted.rem_euclid(86_400_000);
        // 1970-01-01 起的天数换成日期（Howard Hinnant 的算法）。
        let z = days + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
        let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
        let year = yoe + era * 400 + i64::from(month <= 2);
        Parts { year, month, day, hour: (rest / 3_600_000) as u32, minute: (rest % 3_600_000 / 60_000) as u32 }
    }

    fn relative(iso: &str, now: &str, language: Language) -> String {
        format_relative(iso, language, parse_iso_ms(now).unwrap(), &shanghai)
    }

    #[test]
    fn formats_relative_times_like_the_web() {
        let now = "2026-12-08T06:00:00Z"; // 上海 14:00
        assert_eq!(relative("2026-12-08T05:59:30Z", now, Language::Zh), "刚刚");
        assert_eq!(relative("2026-12-08T05:15:00Z", now, Language::Zh), "45 分钟前");
        assert_eq!(relative("2026-12-08T01:00:00Z", now, Language::Zh), "5 小时前");
        assert_eq!(relative("2026-12-07T13:05:00Z", now, Language::Zh), "昨天 21:05");
        assert_eq!(relative("2026-12-01T01:00:00Z", now, Language::Zh), "12月1日 09:00");
        assert_eq!(relative("2025-12-01T01:00:00Z", now, Language::Zh), "2025年12月1日 09:00");
        assert_eq!(relative("2026-12-08T05:00:00Z", now, Language::En), "1 hour ago");
        assert_eq!(relative("2026-12-01T01:00:00Z", now, Language::En), "Dec 1, 09:00");
        assert_eq!(relative("", now, Language::Zh), "—");
        assert_eq!(relative("not a date", now, Language::Zh), "not a date");
    }

    #[test]
    fn yesterday_crosses_month_and_year() {
        assert_eq!(previous_day(Parts { year: 2027, month: 1, day: 1, hour: 0, minute: 0 }), 2026_12_31);
        assert_eq!(previous_day(Parts { year: 2028, month: 3, day: 1, hour: 0, minute: 0 }), 2028_02_29);
    }

    #[test]
    fn encodes_like_encode_uri_component() {
        assert_eq!(encode_component("a b&c/中"), "a%20b%26c%2F%E4%B8%AD");
        assert_eq!(encode_component("it's (ok)!*~"), "it's%20(ok)!*~");
        assert_eq!(search_href("alma 终端"), "/search?q=alma%20%E7%BB%88%E7%AB%AF");
    }

    #[test]
    fn highlights_the_first_case_insensitive_match() {
        assert_eq!(highlight("Hello World", "world"), Some(6..11));
        assert_eq!(highlight("切换到浅色", "浅色"), Some(9..15));
        assert_eq!(highlight("abc", "  "), None);
        assert_eq!(highlight("abc", "x"), None);
    }

    fn no_time(_: &str) -> String {
        "x".into()
    }

    #[test]
    fn empty_query_lists_recent_topics_and_all_jumps() {
        let topics = vec![
            topic("a", "旧", "", "2026-01-01"),
            Topic { history: true, ..topic("b", "新", "概要", "2026-12-01") },
        ];
        let list = items("", &[], &[], &topics, Language::Zh, &no_time);
        assert_eq!(list[0].title, "新");
        assert_eq!(list[0].run, Run::Go("/topics/history?id=b".into()));
        assert_eq!(list[0].hint.as_deref(), Some("概要"));
        assert_eq!(list[1].hint, None);
        assert_eq!(list.iter().filter(|item| item.group == "跳转").count(), 12);
        assert!(list.iter().any(|item| item.title == "DPaas 发布" && item.run == Run::Go("/dpaas".into())));
        assert!(list.iter().all(|item| item.group != "操作"));
    }

    #[test]
    fn new_results_keep_the_selected_command() {
        let list = items("主题", &[], &[], &[], Language::Zh, &no_time);
        assert_eq!(list.iter().filter(|item| matches!(item.run, Run::Theme(_))).count(), ThemeChoice::ALL.len());
        let page = Page { id: "p1".into(), title: "主题".into(), excerpt: String::new() };
        let updated = items("主题", &[], &[page], &[], Language::Zh, &no_time);
        assert_eq!(active_index(&updated, Some("dark")), active_index(&list, Some("dark")) + 1);
        assert_eq!(active_index(&updated, None), 0);
        assert_eq!(active_index(&updated, Some("removed")), 0);
    }

    #[test]
    fn a_query_puts_search_all_first_then_hits_and_filtered_entries() {
        let hits = vec![Hit {
            conversation_id: "c1".into(),
            source: "codex".into(),
            updated_at: "2026-12-08T00:00:00Z".into(),
            excerpt: "第一行\n第二行".into(),
        }];
        let list = items("深色", &hits, &[], &[], Language::Zh, &no_time);
        let ids: Vec<&str> = list.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, ["search-all", "hit-c1", "dark"]);
        assert_eq!(list[1].title, "第一行");
        assert_eq!(list[1].run, Run::Go("/search?q=%E6%B7%B1%E8%89%B2".into()));
        assert_eq!(list[2].run, Run::Theme(ThemeChoice::Dark));
        // 一个字不搜会话，只过滤跳转和操作。
        let one = items("色", &[], &[], &[], Language::Zh, &no_time);
        assert!(one.iter().all(|item| item.id != "search-all"));
        assert_eq!(one.iter().filter(|item| item.group == "操作").count(), 2);
        let aurora = items("极光", &[], &[], &[], Language::Zh, &no_time);
        assert!(aurora.iter().any(|item| item.run == Run::Theme(ThemeChoice::Aurora)));
        let celadon = items("celadon", &[], &[], &[], Language::En, &no_time);
        assert!(celadon.iter().any(|item| item.run == Run::Theme(ThemeChoice::Celadon)));
    }

    fn topic(id: &str, name: &str, summary: &str, last_active: &str) -> Topic {
        Topic { id: id.into(), name: name.into(), summary: summary.into(), last_active: last_active.into(), history: false, aliases: Vec::new() }
    }

    #[test]
    fn topics_match_by_name_or_alias_before_summary() {
        // 和网页 `test/lib/palette.test.ts` 同一组数据。
        let topics = vec![
            topic("1", "旧合同系统", "", "2026-01-01"),
            topic("2", "网关", "顺带做过合同比对", "2026-12-09"),
            Topic { aliases: vec!["合同审批".into()], ..topic("3", "法务", "", "2026-12-01") },
            topic("4", "无关", "别的事", "2026-12-08"),
        ];
        let names = |query: &str| match_topics(&topics, query).iter().map(|topic| topic.name.clone()).collect::<Vec<_>>();
        assert_eq!(names(" 合同 "), ["法务", "旧合同系统", "网关"]);
        assert!(names("  ").is_empty() && names("找不到").is_empty());
        assert_eq!(match_topics(&[topic("5", "ALMA Gateway", "", "")], "alma").len(), 1);
    }

    #[test]
    fn a_query_groups_knowledge_then_topics_then_sessions() {
        let hits = vec![Hit { conversation_id: "c1".into(), source: "codex".into(), updated_at: "".into(), excerpt: "会话".into() }];
        let pages = vec![Page { id: "p 1".into(), title: " ".into(), excerpt: "第一行\n\n第二行".into() }];
        let topics = vec![topic("t1", "合同系统", "", "2026-12-01")];
        let list = items("合同", &hits, &pages, &topics, Language::Zh, &no_time);
        let groups: Vec<(&str, &str)> = list.iter().map(|item| (item.group, item.id.as_str())).collect();
        assert_eq!(groups, [("", "search-all"), ("知识库", "page-p 1"), ("话题", "topic-t1"), ("会话", "hit-c1")]);
        assert_eq!(list[1].title, "无标题");
        assert_eq!(list[1].hint.as_deref(), Some("第一行 第二行"));
        assert_eq!(list[1].run, Run::Go("/knowledge?id=p%201".into()));
        assert_eq!(list[2].run, Run::Go("/topics?id=t1".into()));
    }

    #[test]
    fn knowledge_hits_are_capped_and_need_an_id() {
        let hit = |id: &str| serde_json::json!({ "pageId": id, "title": "t", "excerpt": "e" });
        let body = serde_json::json!({ "hits": [hit(""), hit("a"), hit("b"), hit("c"), hit("d")] });
        let ids: Vec<String> = parse_pages(&body).into_iter().map(|page| page.id).collect();
        assert_eq!(ids, ["a", "b"]);
        assert!(parse_pages(&serde_json::json!({ "error": {} })).is_empty());
    }

    #[test]
    fn list_keys_wrap_like_the_web() {
        assert_eq!(next_index(0, 3, ListKey::Up), 2);
        assert_eq!(next_index(2, 3, ListKey::Down), 0);
        assert_eq!(next_index(1, 3, ListKey::End), 2);
        assert_eq!(next_index(2, 3, ListKey::Home), 0);
        assert_eq!(next_index(0, 0, ListKey::Down), 0);
    }

    #[test]
    fn parses_search_and_topic_responses() {
        let body = serde_json::json!({ "results": [
            { "conversationId": "c", "source": "codex", "updatedAt": "t", "excerpt": "e" }
        ] });
        assert_eq!(parse_hits(&body)[0].source, "codex");
        let topics = serde_json::json!({ "topics": [{ "topicId": "t", "name": "n", "summary": "s", "lastActive": null, "zone": "active" }] });
        let parsed = parse_topics(&topics);
        assert_eq!(parsed[0].last_active, "");
        assert!(!parsed[0].history);
    }
}
