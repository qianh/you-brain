//! 话题页的规则：网页 `pages/topics/logic.ts`、`session-count.ts` 和 `lib/group.ts` 的 `filterTopics` 的移植。

use super::model::{Conclusion, Status, TodoItem, TopicItem, Zone};
use crate::deck::encode_query;
use crate::todos::logic::parse_iso_ms;

/// 话题页的地址：分区、选中的话题、要定位的会话。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Route {
    pub zone: Zone,
    pub id: Option<String>,
    pub session: Option<String>,
}

fn decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'+' => out.push(b' '),
            b'%' if at + 2 < bytes.len() && u8::from_str_radix(std::str::from_utf8(&bytes[at + 1..at + 3]).unwrap_or(""), 16).is_ok() => {
                out.push(u8::from_str_radix(std::str::from_utf8(&bytes[at + 1..at + 3]).unwrap_or(""), 16).unwrap_or(b'%'));
                at += 2;
            }
            byte => out.push(byte),
        }
        at += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `/topics?id=..&session=..` 和 `/topics/history?id=..`；空的 `id`、`session` 当作没有。
pub fn parse_route(path: &str) -> Route {
    let (head, query) = path.split_once('?').map_or((path, ""), |(head, rest)| (head, rest.split('#').next().unwrap_or("")));
    let zone = if head.split('#').next() == Some("/topics/history") { Zone::History } else { Zone::Active };
    let (mut id, mut session) = (None, None);
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let value = decode(value);
        match key {
            "id" if !value.is_empty() => id = Some(value),
            "session" if !value.is_empty() => session = Some(value),
            _ => {}
        }
    }
    Route { zone, id, session }
}

/// 网页 `topicHref`：没有话题编号就只是分区地址。
pub fn topic_href(zone: Zone, id: Option<&str>, session: Option<&str>) -> String {
    let Some(id) = id.filter(|id| !id.is_empty()) else { return zone.path().to_string() };
    let base = format!("{}?id={}", zone.path(), encode_query(id));
    match session.filter(|session| !session.is_empty()) {
        Some(session) => format!("{base}&session={}", encode_query(session)),
        None => base,
    }
}

/// 列表上方的状态筛选（全部 + 四种状态）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StatusFilter {
    All,
    Only(Status),
}

impl StatusFilter {
    pub const ALL: [StatusFilter; 5] = [StatusFilter::All, StatusFilter::Only(Status::Active), StatusFilter::Only(Status::FollowUp), StatusFilter::Only(Status::Done), StatusFilter::Only(Status::Parked)];

    pub fn label_key(self) -> &'static str {
        match self {
            StatusFilter::All => "filterAll",
            StatusFilter::Only(status) => status.label_key(),
        }
    }
}

/// 每个筛选下的话题数（按下标对应 `StatusFilter::ALL`）。
pub fn status_counts(topics: &[&TopicItem]) -> [usize; 5] {
    let mut counts = [topics.len(), 0, 0, 0, 0];
    for topic in topics {
        counts[1 + Status::ALL.iter().position(|status| *status == topic.status).unwrap_or(0)] += 1;
    }
    counts
}

/// 名字、摘要、下一步、别名里包含搜索词（`needle` 已去空白、转小写；空词都匹配）。
fn matches_query(topic: &TopicItem, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    let mut haystack = vec![topic.name.as_str(), topic.summary.as_str(), topic.next_step.as_str()];
    haystack.extend(topic.aliases.iter().map(String::as_str));
    haystack.join("\n").to_lowercase().contains(needle)
}

/// 当前分区、筛选、搜索下可见的话题（`topics` 里的下标，保持原顺序）。
pub fn visible_indices(topics: &[TopicItem], zone: Zone, filter: StatusFilter, query: &str) -> Vec<usize> {
    let needle = query.trim().to_lowercase();
    topics
        .iter()
        .enumerate()
        .filter(|(_, topic)| topic.zone == zone && matches_query(topic, &needle) && matches!(filter, StatusFilter::All) || matches!(filter, StatusFilter::Only(status) if topic.zone == zone && matches_query(topic, &needle) && topic.status == status))
        .map(|(at, _)| at)
        .collect()
}

pub fn visible_topics<'a>(topics: &'a [TopicItem], zone: Zone, filter: StatusFilter, query: &str) -> Vec<&'a TopicItem> {
    visible_indices(topics, zone, filter, query).into_iter().map(|at| &topics[at]).collect()
}

/// 上下键移动高亮行；还没有高亮时向下到第一行、向上到最后一行，到头绕回。
pub fn move_in_list(ids: &[&str], current: Option<&str>, forward: bool) -> Option<String> {
    if ids.is_empty() {
        return None;
    }
    let count = ids.len() as i64;
    let index = current.and_then(|id| ids.iter().position(|item| *item == id)).map(|at| at as i64);
    let next = match index {
        None => if forward { 0 } else { count - 1 },
        Some(at) => (at + if forward { 1 } else { -1 } + count) % count,
    };
    Some(ids[next as usize].to_string())
}

/// 宽布局高亮路由里的那条（还在列表里时）；窄布局的列表只高亮光标所在行。
pub fn highlight_id<'a>(visible_ids: &[&str], route_id: Option<&'a str>, cursor_id: Option<&'a str>, narrow_list: bool) -> Option<&'a str> {
    if narrow_list {
        return cursor_id.filter(|id| visible_ids.contains(id));
    }
    route_id.filter(|id| visible_ids.contains(id))
}

pub fn shows_narrow_detail(narrow: bool, route_id: Option<&str>) -> bool {
    narrow && route_id.is_some_and(|id| !id.is_empty())
}

/// 「刚刚 / N 分钟前 / 昨天」才套「最近」，日历戳原样展示。
pub fn is_recent_activity(relative: &str) -> bool {
    let text = relative.trim();
    text == "刚刚" || text == "Just now" || text.starts_with("昨天") || text.starts_with("Yesterday") || text.ends_with('前') || text.ends_with(" ago")
}

/// 列表行的会话数：列表自带的优先（含 0），旧 daemon 只有打开的那条能用详情里的数。
pub fn list_session_count(topic: &TopicItem, highlighted: Option<&str>, detail_count: Option<usize>) -> Option<u64> {
    if let Some(own) = topic.session_count {
        return Some(own);
    }
    detail_count.filter(|_| highlighted == Some(topic.id.as_str())).map(|count| count as u64)
}

pub fn join_meta(parts: &[Option<String>]) -> String {
    parts.iter().flatten().filter(|part| !part.is_empty()).cloned().collect::<Vec<_>>().join(" · ")
}

fn todo_rank(status: &str) -> u8 {
    match status {
        "open" => 0,
        "done" => 1,
        "dropped" => 2,
        _ => 9,
    }
}

/// 时间升序，解析不了的排后面，再按编号。
fn compare_stamp(left: (&str, &str), right: (&str, &str)) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let (left_ms, right_ms) = (parse_iso_ms(left.0), parse_iso_ms(right.0));
    match (left_ms, right_ms) {
        (Some(a), Some(b)) if a != b => return a.cmp(&b),
        (Some(_), None) => return Ordering::Less,
        (None, Some(_)) => return Ordering::Greater,
        _ => {}
    }
    left.1.cmp(right.1)
}

/// 待办：未完成、已完成、已放弃依次排，同类按时间。
pub fn sort_todos(todos: &[TodoItem]) -> Vec<&TodoItem> {
    let mut sorted: Vec<&TodoItem> = todos.iter().collect();
    sorted.sort_by(|a, b| todo_rank(&a.status).cmp(&todo_rank(&b.status)).then_with(|| compare_stamp((&a.ts, &a.id), (&b.ts, &b.id))));
    sorted
}

pub fn sort_conclusions(items: &[Conclusion]) -> Vec<&Conclusion> {
    let mut sorted: Vec<&Conclusion> = items.iter().collect();
    sorted.sort_by(|a, b| compare_stamp((&a.ts, &a.id), (&b.ts, &b.id)));
    sorted
}

/// 话题页只留模型写的各节：去掉程序加的标题和页头、「开放待办」一节，引用编号 `[c12]` 也去掉。
pub fn topic_page_body(markdown: &str) -> String {
    let lines: Vec<&str> = markdown.split('\n').collect();
    let Some(start) = lines.iter().position(|line| is_h2(line)) else { return String::new() };
    let mut out: Vec<String> = Vec::new();
    for line in &lines[start..] {
        if is_open_todos_heading(line) {
            break;
        }
        out.push(strip_citations(line));
    }
    out.join("\n").trim().to_string()
}

fn is_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

/// `^##\s`
fn is_h2(line: &str) -> bool {
    line.strip_prefix("##").is_some_and(|rest| rest.chars().next().is_some_and(is_space))
}

/// `^##\s+(开放待办|Open to-dos)\s*$`
fn is_open_todos_heading(line: &str) -> bool {
    let Some(rest) = line.strip_prefix("##") else { return false };
    if !rest.chars().next().is_some_and(is_space) {
        return false;
    }
    let name = rest.trim_matches(is_space);
    name == "开放待办" || name == "Open to-dos"
}

/// `\s*(\[c\d+\])+` 整段删掉。
fn strip_citations(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    let mut out = String::new();
    let mut at = 0;
    while at < chars.len() {
        // 从这里起，先吞空白，再看是不是一串引用。
        let mut cursor = at;
        while cursor < chars.len() && is_space(chars[cursor]) {
            cursor += 1;
        }
        let mut end = cursor;
        while let Some(next) = citation_end(&chars, end) {
            end = next;
        }
        if end > cursor {
            at = end;
        } else {
            out.push(chars[at]);
            at += 1;
        }
    }
    out
}

fn citation_end(chars: &[char], at: usize) -> Option<usize> {
    if chars.get(at) != Some(&'[') || chars.get(at + 1) != Some(&'c') {
        return None;
    }
    let mut cursor = at + 2;
    let digits = cursor;
    while chars.get(cursor).is_some_and(char::is_ascii_digit) {
        cursor += 1;
    }
    (cursor > digits && chars.get(cursor) == Some(&']')).then_some(cursor + 1)
}

// ---- 写操作的规则（网页 `logic.ts` 的 `nextAliases` 等）----

/// 别名的一次增删；`None` 表示什么都不用做（空名、已存在、不在列表里）。
pub enum AliasChange<'a> {
    Add(&'a str),
    Remove(&'a str),
}

pub fn next_aliases(current: &[String], change: AliasChange) -> Option<Vec<String>> {
    match change {
        AliasChange::Remove(name) => {
            if !current.iter().any(|alias| alias == name) {
                return None;
            }
            Some(current.iter().filter(|alias| alias.as_str() != name).cloned().collect())
        }
        AliasChange::Add(name) => {
            let name = name.trim();
            if name.is_empty() || current.iter().any(|alias| alias == name) {
                return None;
            }
            let mut next = current.to_vec();
            next.push(name.to_string());
            Some(next)
        }
    }
}

/// 待办状态变化后列表里「未完成」徽标的数字。
pub fn open_todo_count_after(count: u64, from: &str, to: &str) -> u64 {
    match (from == "open", to == "open") {
        (true, false) => count.saturating_sub(1),
        (false, true) => count + 1,
        _ => count,
    }
}

/// 把一条待办换成新状态（标成用户改的、锁定）。
pub fn with_todo_status(todos: &[TodoItem], id: &str, status: &str) -> Vec<TodoItem> {
    todos.iter().map(|todo| if todo.id == id { TodoItem { status: status.to_string(), by_user: true, ..todo.clone() } } else { todo.clone() }).collect()
}

/// 乐观更新时先改列表里那一行，免得等请求回来才变。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ListPatch {
    pub topic_id: String,
    pub name: Option<String>,
    pub status: Option<Status>,
    pub aliases: Option<Vec<String>>,
    pub open_todo_count: Option<u64>,
}

pub fn apply_list_patch(topic: &mut TopicItem, patch: Option<&ListPatch>) {
    let Some(patch) = patch.filter(|patch| patch.topic_id == topic.id) else { return };
    if let Some(name) = &patch.name {
        topic.name = name.clone();
    }
    if let Some(status) = patch.status {
        topic.status = status;
    }
    if let Some(aliases) = &patch.aliases {
        topic.aliases = aliases.clone();
    }
    if let Some(count) = patch.open_todo_count {
        topic.open_todo_count = count;
    }
}

/// 毫秒时间戳写成 UTC 的 ISO 字符串（乐观加的结论先用本机时间）。
pub fn iso_utc(ms: i64) -> String {
    let at = crate::todos::logic::zoned(ms, 0);
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:00.000Z", at.year, at.month, at.day, at.hour, at.minute)
}

/// 提示里引用的名称：空白压成一个空格，超过 `max` 个字符截断加省略号。
pub fn toast_quote(text: &str, max: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max {
        return collapsed;
    }
    let cut: String = collapsed.chars().take(max).collect();
    format!("{}…", cut.trim_end())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn topic(id: &str, name: &str, status: Status, zone: Zone) -> TopicItem {
        TopicItem { id: id.into(), name: name.into(), aliases: vec![], status, summary: String::new(), next_step: String::new(), last_active: None, zone, open_todo_count: 0, session_count: None }
    }

    #[test]
    fn route_round_trips() {
        assert_eq!(parse_route("/topics"), Route { zone: Zone::Active, id: None, session: None });
        assert_eq!(parse_route("/topics/history?id=t%201&session=a%2Fb"), Route { zone: Zone::History, id: Some("t 1".into()), session: Some("a/b".into()) });
        assert_eq!(parse_route("/topics?id=&session=").id, None);
        assert_eq!(parse_route("/topics?id=x#frag").id.as_deref(), Some("x"));
        assert_eq!(topic_href(Zone::Active, None, None), "/topics");
        assert_eq!(topic_href(Zone::History, Some("t 1"), Some("a/b")), "/topics/history?id=t%201&session=a%2Fb");
        let route = parse_route(&topic_href(Zone::History, Some("中文 id"), Some("s")));
        assert_eq!((route.zone, route.id.as_deref(), route.session.as_deref()), (Zone::History, Some("中文 id"), Some("s")));
    }

    #[test]
    fn counts_and_filters() {
        let mut a = topic("a", "法务合同", Status::Active, Zone::Active);
        a.aliases = vec!["Legal AI".into()];
        a.summary = "审批页".into();
        let topics = vec![a, topic("b", "环世", Status::Done, Zone::Active), topic("c", "老话题", Status::Active, Zone::History), topic("d", "跟进", Status::FollowUp, Zone::Active)];
        let active = visible_topics(&topics, Zone::Active, StatusFilter::All, "");
        assert_eq!(status_counts(&active), [3, 1, 1, 1, 0]);
        assert_eq!(visible_topics(&topics, Zone::Active, StatusFilter::Only(Status::Done), "").len(), 1);
        assert_eq!(visible_topics(&topics, Zone::History, StatusFilter::All, " 老 ").len(), 1);
        let ids = |query: &str| visible_topics(&topics, Zone::Active, StatusFilter::All, query).iter().map(|topic| topic.id.clone()).collect::<Vec<_>>();
        assert_eq!(ids("legal ai"), vec!["a"], "别名、不分大小写");
        assert_eq!(ids("审批"), vec!["a"], "摘要");
        assert!(ids("没有").is_empty());
    }

    #[test]
    fn moving_wraps_and_starts_at_the_ends() {
        let ids = ["a", "b", "c"];
        assert_eq!(move_in_list(&ids, None, true).as_deref(), Some("a"));
        assert_eq!(move_in_list(&ids, None, false).as_deref(), Some("c"));
        assert_eq!(move_in_list(&ids, Some("c"), true).as_deref(), Some("a"));
        assert_eq!(move_in_list(&ids, Some("a"), false).as_deref(), Some("c"));
        assert_eq!(move_in_list(&ids, Some("gone"), true).as_deref(), Some("a"));
        assert_eq!(move_in_list(&[], Some("a"), true), None);
    }

    #[test]
    fn highlight_follows_route_or_cursor() {
        let ids = ["a", "b"];
        assert_eq!(highlight_id(&ids, Some("a"), Some("b"), false), Some("a"));
        assert_eq!(highlight_id(&ids, Some("x"), Some("b"), false), None);
        assert_eq!(highlight_id(&ids, Some("a"), Some("b"), true), Some("b"));
        assert_eq!(highlight_id(&ids, Some("a"), Some("x"), true), None);
        assert!(shows_narrow_detail(true, Some("a")) && !shows_narrow_detail(true, Some("")) && !shows_narrow_detail(false, Some("a")));
    }

    #[test]
    fn recent_activity_words() {
        for text in ["刚刚", "Just now", "昨天 18:00", "Yesterday 6:00 PM", "3 小时前", "5 minutes ago"] {
            assert!(is_recent_activity(text), "{text}");
        }
        for text in ["12月3日 09:00", "—", "Dec 3, 9:00 AM"] {
            assert!(!is_recent_activity(text), "{text}");
        }
    }

    #[test]
    fn session_count_prefers_the_list() {
        let mut item = topic("a", "甲", Status::Active, Zone::Active);
        assert_eq!(list_session_count(&item, Some("a"), Some(4)), Some(4));
        assert_eq!(list_session_count(&item, Some("b"), Some(4)), None);
        item.session_count = Some(0);
        assert_eq!(list_session_count(&item, Some("a"), Some(4)), Some(0));
    }

    #[test]
    fn meta_skips_blanks() {
        assert_eq!(join_meta(&[Some("手动".into()), None, Some(String::new()), Some("3 组".into())]), "手动 · 3 组");
    }

    fn todo(id: &str, status: &str, ts: &str) -> TodoItem {
        TodoItem { id: id.into(), text: String::new(), status: status.into(), by_user: false, confidence: 0.0, ts: ts.into() }
    }

    #[test]
    fn todos_sort_by_status_then_time_then_id() {
        let todos = vec![todo("a", "done", "2026-12-01T00:00:00Z"), todo("b", "open", "2026-12-03T00:00:00Z"), todo("c", "open", "2026-12-02T00:00:00Z"), todo("d", "dropped", "2026-12-01T00:00:00Z"), todo("e", "open", "bad"), todo("f", "open", "2026-12-02T00:00:00Z")];
        let order: Vec<&str> = sort_todos(&todos).iter().map(|todo| todo.id.as_str()).collect();
        assert_eq!(order, vec!["c", "f", "b", "e", "a", "d"]);
    }

    #[test]
    fn conclusions_sort_by_time_then_id() {
        let item = |id: &str, ts: &str| Conclusion { id: id.into(), text: String::new(), ts: ts.into() };
        let items = vec![item("b", "2026-12-02T00:00:00Z"), item("z", "bad"), item("a", "2026-12-02T00:00:00Z"), item("c", "2026-12-01T00:00:00Z"), item("y", "bad")];
        let order: Vec<&str> = sort_conclusions(&items).iter().map(|item| item.id.as_str()).collect();
        assert_eq!(order, vec!["c", "a", "b", "y", "z"]);
    }

    #[test]
    fn page_body_drops_header_todos_and_citations() {
        let markdown = "# 话题\n> 生成于 12-08\n\n## 现状\n做完了登录页 [c1][c12]，还差测试 [c3]。\n\n## 决定\n用方案 B [c4] [c5]\n## 开放待办\n- 不显示\n## 后面\n也不显示";
        assert_eq!(topic_page_body(markdown), "## 现状\n做完了登录页，还差测试。\n\n## 决定\n用方案 B");
        assert_eq!(topic_page_body("没有二级标题\n# 一级"), "");
        assert_eq!(topic_page_body("## Open to-dos\n- x"), "");
        assert_eq!(topic_page_body("##没空格\n## 现状 [cx]\n[c9]"), "## 现状 [cx]");
    }

    #[test]
    fn alias_changes() {
        let current = vec!["a".to_string(), "b".to_string()];
        assert_eq!(next_aliases(&current, AliasChange::Add(" c ")), Some(vec!["a".into(), "b".into(), "c".into()]));
        assert_eq!(next_aliases(&current, AliasChange::Add("a")), None);
        assert_eq!(next_aliases(&current, AliasChange::Add("   ")), None);
        assert_eq!(next_aliases(&current, AliasChange::Remove("a")), Some(vec!["b".into()]));
        assert_eq!(next_aliases(&current, AliasChange::Remove("x")), None);
    }

    #[test]
    fn open_count_follows_status() {
        assert_eq!(open_todo_count_after(3, "open", "done"), 2);
        assert_eq!(open_todo_count_after(0, "open", "dropped"), 0);
        assert_eq!(open_todo_count_after(3, "done", "open"), 4);
        assert_eq!(open_todo_count_after(3, "done", "dropped"), 3);
    }

    #[test]
    fn todo_status_swap_marks_user() {
        let todo = |id: &str, status: &str| TodoItem { id: id.into(), text: id.into(), status: status.into(), by_user: false, confidence: 0.5, ts: String::new() };
        let next = with_todo_status(&[todo("a", "open"), todo("b", "open")], "b", "done");
        assert_eq!(next[0].status, "open");
        assert!(!next[0].by_user);
        assert_eq!(next[1].status, "done");
        assert!(next[1].by_user);
    }

    #[test]
    fn list_patch_only_touches_its_topic() {
        let mut one = topic("1", "旧名", Status::Active, Zone::Active);
        let mut two = topic("2", "另一个", Status::Active, Zone::Active);
        let patch = ListPatch { topic_id: "1".into(), name: Some("新名".into()), status: Some(Status::Done), aliases: Some(vec!["x".into()]), open_todo_count: Some(4) };
        apply_list_patch(&mut one, Some(&patch));
        apply_list_patch(&mut two, Some(&patch));
        apply_list_patch(&mut two, None);
        assert_eq!((one.name.as_str(), one.status, one.aliases.clone(), one.open_todo_count), ("新名", Status::Done, vec!["x".to_string()], 4));
        assert_eq!((two.name.as_str(), two.status, two.open_todo_count), ("另一个", Status::Active, 0));
    }

    #[test]
    fn quote_collapses_and_truncates() {
        assert_eq!(toast_quote("  a \n b\t c ", 36), "a b c");
        assert_eq!(toast_quote("0123456789", 10), "0123456789");
        assert_eq!(toast_quote("0123456789a", 10), "0123456789…");
        assert_eq!(toast_quote("01234 6789a", 5), "01234…");
        assert_eq!(toast_quote("0123 56789a", 5), "0123…");
    }

    #[test]
    fn iso_round_trips_to_the_minute() {
        let ms = parse_iso_ms("2026-12-09T08:05:00.000Z").unwrap();
        assert_eq!(iso_utc(ms), "2026-12-09T08:05:00.000Z");
        assert_eq!(parse_iso_ms(&iso_utc(ms + 59_000)), Some(ms));
    }
}
