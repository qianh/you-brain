//! 搜索页的规则：网页 `pages/search/logic.ts` 和 `lib/copy.ts` 的 `searchTitle` 的移植；同输入对照过网页函数。

use crate::topbar::Language;

const DAY_MS: i64 = 86_400_000;

pub const SEARCH_SOURCES: [&str; 9] = ["claude-code", "codex", "grok-build", "cursor", "gemini-cli", "pi", "t3-code", "zcode", "alma"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SearchRange {
    All,
    Today,
    Week,
    Month,
}

impl SearchRange {
    pub const ALL: [SearchRange; 4] = [SearchRange::All, SearchRange::Today, SearchRange::Week, SearchRange::Month];

    pub fn label_key(self) -> &'static str {
        match self {
            SearchRange::All => "searchRangeAll",
            SearchRange::Today => "searchRangeToday",
            SearchRange::Week => "searchRangeWeek",
            SearchRange::Month => "searchRangeMonth",
        }
    }
}

/// 本地时区的当天零点（毫秒）。`offset_secs(utc 秒)` 给出显示时区相对 UTC 的偏移（`startOfZonedDay`）。
pub fn start_of_zoned_day(now_ms: i64, offset_secs: impl Fn(i64) -> i64) -> i64 {
    let offset = offset_secs(now_ms.div_euclid(1000)) * 1000;
    let start = (now_ms + offset).div_euclid(DAY_MS) * DAY_MS - offset;
    let at_midnight = offset_secs(start.div_euclid(1000)) * 1000;
    if at_midnight == offset {
        return start;
    }
    (now_ms + at_midnight).div_euclid(DAY_MS) * DAY_MS - at_midnight
}

/// 毫秒时间戳写成 UTC 的 ISO 字符串，带毫秒（`Date.toISOString`）。
pub fn iso_with_millis(ms: i64) -> String {
    let at = crate::todos::logic::zoned(ms, 0);
    let seconds = ms.div_euclid(1000).rem_euclid(60);
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z", at.year, at.month, at.day, at.hour, at.minute, seconds, ms.rem_euclid(1000))
}

/// 时间筛选对应的闭区间（`rangeBounds`）：今天是本地日历日，近 7/30 天含今天和之前 6/29 个本地日。
pub fn range_bounds(range: SearchRange, now_ms: i64, offset_secs: impl Fn(i64) -> i64) -> Option<(String, String)> {
    let days_back = match range {
        SearchRange::All => return None,
        SearchRange::Today => 0,
        SearchRange::Week => 6,
        SearchRange::Month => 29,
    };
    let start = start_of_zoned_day(now_ms, offset_secs);
    Some((iso_with_millis(start - days_back * DAY_MS), iso_with_millis(start + DAY_MS - 1)))
}

fn decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'+' => out.push(b' '),
            b'%' if at + 2 < bytes.len() && std::str::from_utf8(&bytes[at + 1..at + 3]).ok().and_then(|hex| u8::from_str_radix(hex, 16).ok()).is_some() => {
                out.push(u8::from_str_radix(std::str::from_utf8(&bytes[at + 1..at + 3]).unwrap_or(""), 16).unwrap_or(b'%'));
                at += 2;
            }
            byte => out.push(byte),
        }
        at += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn params(path: &str) -> Vec<(String, String)> {
    let query = path.split_once('?').map_or("", |(_, rest)| rest.split('#').next().unwrap_or(""));
    query.split('&').filter(|pair| !pair.is_empty()).map(|pair| pair.split_once('=').map_or((decode(pair), String::new()), |(key, value)| (decode(key), decode(value)))).collect()
}

/// `/search?q=..` 里的查询；空白算没有（`parseSearchQuery`）。
pub fn parse_query(path: &str) -> Option<String> {
    params(path).into_iter().find(|(key, _)| key == "q").map(|(_, value)| value).filter(|value| !value.trim().is_empty())
}

/// `source`、`sources` 参数里认得的来源，按固定顺序（`parseSearchSources`）。
pub fn parse_sources(path: &str) -> Vec<String> {
    let mut picked: Vec<String> = Vec::new();
    let all = params(path);
    for (_, value) in all.iter().filter(|(key, _)| key == "source").chain(all.iter().filter(|(key, _)| key == "sources")) {
        for part in value.split(',') {
            let id = part.trim();
            if SEARCH_SOURCES.contains(&id) && !picked.iter().any(|item| item == id) {
                picked.push(id.to_string());
            }
        }
    }
    SEARCH_SOURCES.iter().filter(|id| picked.iter().any(|item| item == *id)).map(|id| id.to_string()).collect()
}

/// 点一个来源：在就去掉，不在就加上，结果按固定顺序（`nextSources`）。
pub fn next_sources(current: &[String], source: &str) -> Vec<String> {
    let mut picked: Vec<&str> = current.iter().map(String::as_str).collect();
    match picked.iter().position(|item| *item == source) {
        Some(at) => {
            picked.remove(at);
        }
        None => picked.push(source),
    }
    SEARCH_SOURCES.iter().filter(|id| picked.contains(id)).map(|id| id.to_string()).collect()
}

pub fn has_active_filters(sources: &[String], range: SearchRange) -> bool {
    !sources.is_empty() || range != SearchRange::All
}

/// 空状态里「试试搜索」的话题名：最近活跃在前，去空去重，最多 `limit` 个（`suggestionNames`）。
pub fn suggestion_names(topics: &[(String, Option<String>)], limit: usize) -> Vec<String> {
    let mut sorted: Vec<&(String, Option<String>)> = topics.iter().collect();
    sorted.sort_by(|left, right| right.1.as_deref().unwrap_or("").cmp(left.1.as_deref().unwrap_or("")));
    let mut names: Vec<String> = Vec::new();
    for (name, _) in sorted {
        let name = name.trim();
        if name.is_empty() || names.iter().any(|seen| seen == name) {
            continue;
        }
        names.push(name.to_string());
        if names.len() >= limit {
            break;
        }
    }
    names
}

/// 关键词模式只有在后台说"模型不可用才回退"时才算故障（`keywordFallbackWarned`）。
pub fn keyword_fallback_warned(keyword_mode: bool, warnings: &[(Option<String>, String)]) -> bool {
    keyword_mode && warnings.iter().any(|(code, _)| matches!(code.as_deref(), Some("MODEL_UNAVAILABLE_KEYWORD_FALLBACK" | "EMBED_UNAVAILABLE")))
}

pub fn notice_lines(index_stale: bool, keyword_mode: bool, warnings: &[(Option<String>, String)], keyword_note: &str, stale_note: &str) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    if keyword_fallback_warned(keyword_mode, warnings) {
        lines.push(keyword_note.to_string());
    }
    if index_stale {
        lines.push(stale_note.to_string());
    }
    for (_, message) in warnings {
        let message = message.trim();
        if message.is_empty() || lines.iter().any(|line| line == message) {
            continue;
        }
        lines.push(message.to_string());
    }
    lines
}

pub fn join_notice(lines: &[String]) -> String {
    lines.join(" · ")
}

/// 相关度的格数：≥0.75 三格，≥0.55 两格，大于 0 一格（`relevanceCells`）。
pub fn relevance_cells(score: f64) -> u8 {
    if !score.is_finite() || score <= 0.0 {
        0
    } else if score >= 0.75 {
        3
    } else if score >= 0.55 {
        2
    } else {
        1
    }
}

fn fold(ch: char) -> char {
    let mut lower = ch.to_lowercase();
    match (lower.next(), lower.next()) {
        (Some(only), None) => only,
        _ => ch,
    }
}

/// 摘录里要标亮的片段（`highlightParts`）：查询按空白拆成词，不分大小写，从左到右取最先匹配的词。
pub fn highlight_parts(text: &str, query: &str) -> Vec<(String, bool)> {
    let mut tokens: Vec<Vec<char>> = Vec::new();
    for token in query.split_whitespace() {
        let folded: Vec<char> = token.chars().map(fold).collect();
        if !folded.is_empty() && !tokens.contains(&folded) {
            tokens.push(folded);
        }
    }
    if tokens.is_empty() || text.is_empty() {
        return vec![(text.to_string(), false)];
    }
    let chars: Vec<char> = text.chars().collect();
    let folded: Vec<char> = chars.iter().copied().map(fold).collect();
    let mut parts: Vec<(String, bool)> = Vec::new();
    let (mut at, mut last) = (0, 0);
    while at < chars.len() {
        let hit = tokens.iter().find(|token| folded[at..].starts_with(token)).map(|token| token.len());
        match hit {
            Some(length) => {
                if at > last {
                    parts.push((chars[last..at].iter().collect(), false));
                }
                parts.push((chars[at..at + length].iter().collect(), true));
                at += length;
                last = at;
            }
            None => at += 1,
        }
    }
    if last == 0 {
        return vec![(text.to_string(), false)];
    }
    if last < chars.len() {
        parts.push((chars[last..].iter().collect(), false));
    }
    parts
}

pub fn flatten_excerpt(excerpt: &str) -> String {
    excerpt.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 摘录没有可用的第一行时的标题（`searchTitle`）：第一行非空且比整段短、不超过 80 个字符就用它，否则「来源 · 编号前 8 位」。
pub fn search_title(excerpt: &str, source: &str, conversation_id: &str) -> String {
    let line = excerpt.lines().map(str::trim).find(|part| !part.is_empty());
    if let Some(line) = line
        && line.chars().count() < excerpt.trim().chars().count()
        && line.chars().count() <= 80
    {
        return line.to_string();
    }
    let id: String = conversation_id.chars().take(8).collect();
    let label = if source.trim().is_empty() { "session" } else { source };
    format!("{label} · {id}")
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/// 命中里的时间（网页 `formatDateTime`）：中文「12月9日 22:27」，英文「Dec 9 at 10:27 PM」；没有时间是「—」，读不懂的原样显示。
pub fn format_date_time(iso: Option<&str>, language: Language, offset_secs: impl Fn(i64) -> i64) -> String {
    let Some(iso) = iso.map(str::trim).filter(|iso| !iso.is_empty()) else { return "—".into() };
    let Some(ms) = crate::todos::logic::parse_iso_ms(iso) else { return iso.to_string() };
    let at = crate::todos::logic::zoned(ms, offset_secs(ms.div_euclid(1000)));
    if language == Language::Zh {
        return format!("{}月{}日 {:02}:{:02}", at.month, at.day, at.hour, at.minute);
    }
    let (hour, meridiem) = match at.hour {
        0 => (12, "AM"),
        1..=11 => (at.hour, "AM"),
        12 => (12, "PM"),
        other => (other - 12, "PM"),
    };
    format!("{} {} at {:02}:{:02} {}", MONTHS[(at.month - 1) as usize % 12], at.day, hour, at.minute, meridiem)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shanghai(_: i64) -> i64 {
        8 * 3600
    }

    #[test]
    fn range_bounds_cover_local_calendar_days() {
        // 2026-12-09T14:27:43Z = 上海 22:27，当天零点是 2026-12-08T16:00:00Z。
        let now = 1_796_826_463_000;
        assert_eq!(range_bounds(SearchRange::All, now, shanghai), None);
        let today = range_bounds(SearchRange::Today, now, shanghai).unwrap();
        assert_eq!(today, ("2026-12-08T16:00:00.000Z".to_string(), "2026-12-09T15:59:59.999Z".to_string()));
        let week = range_bounds(SearchRange::Week, now, shanghai).unwrap();
        assert_eq!(week.0, "2026-12-02T16:00:00.000Z");
        let month = range_bounds(SearchRange::Month, now, shanghai).unwrap();
        assert_eq!(month.0, "2026-11-09T16:00:00.000Z");
        // 零点前一刻仍算前一天；UTC 时区下零点就是 UTC 零点。
        let midnight = 1_796_832_000_000; // 上海 12 月 10 日零点
        assert_eq!(range_bounds(SearchRange::Today, midnight - 1, shanghai).unwrap().0, "2026-12-08T16:00:00.000Z");
        assert_eq!(range_bounds(SearchRange::Today, midnight, shanghai).unwrap().0, "2026-12-09T16:00:00.000Z");
        assert_eq!(range_bounds(SearchRange::Today, now, |_| 0).unwrap().0, "2026-12-09T00:00:00.000Z");
    }

    #[test]
    fn route_parsing() {
        assert_eq!(parse_query("/search?q=alma%20%E7%BB%88%E7%AB%AF"), Some("alma 终端".into()));
        assert_eq!(parse_query("/search?q=a+b&x=1"), Some("a b".into()));
        assert_eq!(parse_query("/search?q=%20"), None);
        assert_eq!(parse_query("/search"), None);
        assert_eq!(parse_sources("/search?q=x&source=pi,codex&sources=zcode,nope,pi"), ["codex", "pi", "zcode"]);
        assert!(parse_sources("/search?q=x").is_empty());
    }

    #[test]
    fn source_picking_keeps_the_fixed_order() {
        let start: Vec<String> = vec![];
        let one = next_sources(&start, "pi");
        let two = next_sources(&one, "claude-code");
        assert_eq!(two, ["claude-code", "pi"]);
        assert_eq!(next_sources(&two, "pi"), ["claude-code"]);
        assert_eq!(next_sources(&two, "unknown"), ["claude-code", "pi"]);
        assert!(!has_active_filters(&start, SearchRange::All));
        assert!(has_active_filters(&one, SearchRange::All));
        assert!(has_active_filters(&start, SearchRange::Week));
    }

    #[test]
    fn suggestions_are_recent_unique_and_limited() {
        let topics = vec![
            ("老的".to_string(), Some("2026-01-01".to_string())),
            ("  新的 ".to_string(), Some("2026-12-01".to_string())),
            ("".to_string(), Some("2026-12-09".to_string())),
            ("新的".to_string(), Some("2026-11-01".to_string())),
            ("无时间".to_string(), None),
            ("中间".to_string(), Some("2026-06-01".to_string())),
            ("第五个".to_string(), Some("2026-05-01".to_string())),
        ];
        assert_eq!(suggestion_names(&topics, 4), ["新的", "中间", "第五个", "老的"]);
        assert_eq!(suggestion_names(&topics, 1), ["新的"]);
    }

    #[test]
    fn notices() {
        let fallback = vec![(Some("EMBED_UNAVAILABLE".to_string()), "嵌入模型挂了".to_string()), (None, "  ".to_string()), (None, "索引超过 1 天未更新".to_string())];
        assert!(keyword_fallback_warned(true, &fallback));
        assert!(!keyword_fallback_warned(false, &fallback));
        assert!(!keyword_fallback_warned(true, &[(Some("OTHER".to_string()), "x".to_string())]));
        let lines = notice_lines(true, true, &fallback, "改用关键词", "索引超过 1 天未更新");
        assert_eq!(lines, ["改用关键词", "索引超过 1 天未更新", "嵌入模型挂了"]);
        assert_eq!(join_notice(&lines), "改用关键词 · 索引超过 1 天未更新 · 嵌入模型挂了");
        assert!(notice_lines(false, false, &[], "a", "b").is_empty());
    }

    #[test]
    fn relevance_cells_by_score() {
        let cells: Vec<u8> = [0.86, 0.75, 0.74, 0.61, 0.55, 0.44, 0.0, -1.0, f64::NAN].iter().map(|score| relevance_cells(*score)).collect();
        assert_eq!(cells, [3, 3, 2, 2, 2, 1, 0, 0, 0]);
    }

    #[test]
    fn highlighting() {
        let parts = |text: &str, query: &str| highlight_parts(text, query);
        assert_eq!(parts("hello world", "WORLD"), [("hello ".to_string(), false), ("world".to_string(), true)]);
        assert_eq!(parts("a.b a.b", "a.b"), [("a.b".to_string(), true), (" ".to_string(), false), ("a.b".to_string(), true)]);
        assert_eq!(parts("终端与终端", "终端 与"), [("终端".to_string(), true), ("与".to_string(), true), ("终端".to_string(), true)]);
        assert_eq!(parts("没有匹配", "xyz"), [("没有匹配".to_string(), false)]);
        assert_eq!(parts("abc", "  "), [("abc".to_string(), false)]);
        assert_eq!(parts("", "a"), [("".to_string(), false)]);
        // 同一位置多个词都能匹配时取查询里靠前的词。
        assert_eq!(parts("abcd", "ab abcd"), [("ab".to_string(), true), ("cd".to_string(), false)]);
    }

    #[test]
    fn titles_and_excerpts() {
        assert_eq!(flatten_excerpt("  a \n\n b\t c "), "a b c");
        assert_eq!(search_title("第一行\n第二行", "codex", "abcdefghijk"), "第一行");
        assert_eq!(search_title("只有一行", "codex", "abcdefghijk"), "codex · abcdefgh");
        assert_eq!(search_title("", " ", "abc"), "session · abc");
        let long = format!("{}\n后面", "长".repeat(81));
        assert_eq!(search_title(&long, "pi", "12345678"), "pi · 12345678");
    }

    #[test]
    fn hit_times_read_like_the_web() {
        let at = |iso: &str, language| format_date_time(Some(iso), language, shanghai);
        assert_eq!(at("2026-12-09T14:27:43Z", Language::Zh), "12月9日 22:27");
        assert_eq!(at("2026-01-02T01:05:00Z", Language::Zh), "1月2日 09:05");
        assert_eq!(at("2026-12-09T14:27:43Z", Language::En), "Dec 9 at 10:27 PM");
        assert_eq!(at("2026-12-08T22:05:00Z", Language::En), "Dec 9 at 06:05 AM");
        assert_eq!(at("2026-12-08T16:30:00Z", Language::En), "Dec 9 at 12:30 AM");
        assert_eq!(at("2026-12-09T04:00:00Z", Language::En), "Dec 9 at 12:00 PM");
        assert_eq!(format_date_time(None, Language::Zh, shanghai), "—");
        assert_eq!(format_date_time(Some("  "), Language::Zh, shanghai), "—");
        assert_eq!(format_date_time(Some("乱写"), Language::Zh, shanghai), "乱写");
    }
}
