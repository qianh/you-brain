//! 「画像」分区的规则（网页 `portrait/logic.ts`、`corrections-logic.ts`、`format.ts` 的 `variantName`）：
//! 空文档的提示、字数、历史版本号、纠正输入的长度和提交条件，都是不碰界面的纯函数。

use serde_json::Value;

use crate::topbar::Language;

/// 分身的层的显示名（`variantName`）：全量、编码、项目；别的原样显示。
pub fn variant_name(id: &str, language: Language) -> String {
    match (language, id) {
        (Language::En, "full") => "Full".into(),
        (Language::En, "coding") => "Coding".into(),
        (Language::En, "projects") => "Projects".into(),
        (Language::Zh, "full") => "全量".into(),
        (Language::Zh, "coding") => "编码".into(),
        (Language::Zh, "projects") => "项目".into(),
        _ => id.to_string(),
    }
}

/// 沉淀状态（`consolidationView`）：关了就是 disabled，不算过期。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ConsolidationView {
    Unknown,
    Disabled,
    Stale,
    Idle,
    Ready,
}

pub fn consolidation_view(consolidation: Option<&Value>) -> ConsolidationView {
    let Some(value) = consolidation.filter(|value| value.is_object()) else { return ConsolidationView::Unknown };
    let status = value.get("status").and_then(Value::as_str);
    if status == Some("disabled") || value.get("enabled").and_then(Value::as_bool) == Some(false) {
        return ConsolidationView::Disabled;
    }
    if status == Some("stale") || value.get("stale").and_then(Value::as_bool) == Some(true) {
        return ConsolidationView::Stale;
    }
    if value.get("lastFinishedAt").and_then(Value::as_str).is_some_and(|at| !at.is_empty()) {
        return ConsolidationView::Ready;
    }
    ConsolidationView::Idle
}

/// 文档还是空的时候怎么说（`portraitEmptyCopy`）。
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum EmptyCopy {
    /// 每日沉淀关着，开了才会写。
    Off,
    /// 沉淀开着，知道几点。
    Scheduled(String),
    /// 状态或时间不明，用原来的文案。
    Default,
}

pub fn empty_copy(consolidation: Option<&Value>, time: Option<&str>) -> EmptyCopy {
    let view = consolidation_view(consolidation);
    if view == ConsolidationView::Disabled {
        return EmptyCopy::Off;
    }
    let time = time.unwrap_or("").trim();
    if view != ConsolidationView::Unknown && super::logic::is_time_of_day(time) {
        return EmptyCopy::Scheduled(time.to_string());
    }
    EmptyCopy::Default
}

/// 正文字数：去掉空白后的字符数（网页按字形簇数，组合表情会差一点）。
pub fn count_reading_chars(source: &str) -> usize {
    source.chars().filter(|ch| !ch.is_whitespace()).count()
}

/// 带千分位的数字（`Intl.NumberFormat`，中英文都是逗号）。
pub fn format_reading_count(count: usize) -> String {
    let digits = count.to_string();
    let mut out = String::new();
    for (index, ch) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

/// 历史文件名里的版本号（`v12`、`v1.2`），没有就去掉 `.md` 的文件名（`snapshotVersion`）。
pub fn snapshot_version(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    let boundary = |at: Option<&char>| at.is_none_or(|ch| !ch.is_ascii_alphanumeric());
    for start in 0..chars.len() {
        if !matches!(chars[start], 'v' | 'V') || !(start == 0 || boundary(chars.get(start - 1))) {
            continue;
        }
        let mut end = start + 1;
        let digits = |from: usize| chars[from..].iter().take_while(|ch| ch.is_ascii_digit()).count();
        let first = digits(end);
        if first == 0 {
            continue;
        }
        end += first;
        while chars.get(end) == Some(&'.') && digits(end + 1) > 0 {
            end += 1 + digits(end + 1);
        }
        if boundary(chars.get(end)) {
            return chars[start..end].iter().collect();
        }
    }
    let bare = name.strip_suffix(".md").or_else(|| name.strip_suffix(".MD")).unwrap_or(name).trim();
    if bare.is_empty() { name.to_string() } else { bare.to_string() }
}

pub const CORRECTION_SECTION_LIMIT: usize = 80;
pub const CORRECTION_TEXT_LIMIT: usize = 1_000;
pub const CORRECTION_EXCERPT: usize = 140;
/// 采纳时改写的那一行最长字数。
pub const PROPOSAL_LINE_LIMIT: usize = 400;

/// 去掉首尾空白后的长度（和后端一样按 UTF-16 单位数，`correctionCount`）。
pub fn correction_count(value: &str) -> usize {
    value.trim().encode_utf16().count()
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum CorrectionIssue {
    Section,
    Text,
}

pub fn correction_issue(section: &str, text: &str) -> Option<CorrectionIssue> {
    let section_length = correction_count(section);
    if !(1..=CORRECTION_SECTION_LIMIT).contains(&section_length) {
        return Some(CorrectionIssue::Section);
    }
    let text_length = correction_count(text);
    if !(1..=CORRECTION_TEXT_LIMIT).contains(&text_length) {
        return Some(CorrectionIssue::Text);
    }
    None
}

pub fn correction_can_submit(section: &str, text: &str, saving: bool) -> bool {
    !saving && correction_issue(section, text).is_none()
}

/// 只有明确开着每日沉淀才提示「次日合并」，拿不准就按没开说（`correctionHint`）。
pub fn correction_hint_on(consolidation_enabled: bool) -> bool {
    consolidation_enabled
}

pub fn correction_allows_form(variant: &str) -> bool {
    matches!(variant, "full" | "coding" | "projects")
}

/// 纠正的状态：已合并时带上合并进的版本号，待合并没有版本。
pub fn correction_status(status: &str, snapshot: Option<&str>) -> (bool, String) {
    if status != "applied" {
        return (false, String::new());
    }
    (true, snapshot.filter(|name| !name.is_empty()).map(snapshot_version).unwrap_or_default())
}

/// 摘录：不超过 `limit` 个字符原样返回，超出的截断并标记（`correctionExcerpt`）。
pub fn correction_excerpt(text: &str, limit: usize) -> (String, bool) {
    if text.chars().count() <= limit { (text.to_string(), false) } else { (text.chars().take(limit).collect(), true) }
}

/// 采纳时改写后的那一行：去空白后要非空，且不超过上限。
pub fn proposal_line_ok(edited: &str) -> bool {
    let trimmed = edited.trim();
    !trimmed.is_empty() && trimmed.encode_utf16().count() <= PROPOSAL_LINE_LIMIT
}

/// 建议里的小节名去掉前面的 `## `。
pub fn proposal_section(section: &str) -> String {
    let trimmed = section.trim_start();
    match trimmed.strip_prefix("##") {
        Some(rest) if rest.starts_with(char::is_whitespace) => rest.trim_start().to_string(),
        _ => section.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn variant_names_follow_the_language() {
        assert_eq!(variant_name("full", Language::Zh), "全量");
        assert_eq!(variant_name("coding", Language::En), "Coding");
        assert_eq!(variant_name("custom", Language::Zh), "custom");
    }

    #[test]
    fn empty_document_copy_depends_on_consolidation() {
        let off = json!({ "enabled": false });
        let on = json!({ "enabled": true, "lastFinishedAt": "2026-12-08T00:00:00Z" });
        assert_eq!(empty_copy(Some(&off), Some("03:00")), EmptyCopy::Off);
        assert_eq!(empty_copy(Some(&on), Some("03:00")), EmptyCopy::Scheduled("03:00".into()));
        assert_eq!(empty_copy(Some(&on), Some("25:00")), EmptyCopy::Default);
        assert_eq!(empty_copy(None, Some("03:00")), EmptyCopy::Default);
        assert_eq!(consolidation_view(Some(&json!({ "status": "stale" }))), ConsolidationView::Stale);
        assert_eq!(consolidation_view(Some(&json!({ "status": "disabled", "stale": true }))), ConsolidationView::Disabled);
        assert_eq!(consolidation_view(Some(&json!({ "enabled": true }))), ConsolidationView::Idle);
    }

    #[test]
    fn reading_count_skips_whitespace_and_groups_thousands() {
        assert_eq!(count_reading_chars("a b\n 中 文"), 4);
        assert_eq!(format_reading_count(0), "0");
        assert_eq!(format_reading_count(999), "999");
        assert_eq!(format_reading_count(1000), "1,000");
        assert_eq!(format_reading_count(1234567), "1,234,567");
    }

    #[test]
    fn snapshot_versions_come_from_the_file_name() {
        assert_eq!(snapshot_version("portrait-v12.md"), "v12");
        assert_eq!(snapshot_version("portrait_v1.2.3.md"), "v1.2.3");
        assert_eq!(snapshot_version("V7-full.md"), "V7");
        assert_eq!(snapshot_version("archive2.md"), "archive2");
        assert_eq!(snapshot_version("avatar-v.md"), "avatar-v");
        assert_eq!(snapshot_version("xv3.md"), "xv3");
        assert_eq!(snapshot_version(".md"), ".md");
    }

    #[test]
    fn correction_limits_match_the_server() {
        assert_eq!(correction_issue("", "x"), Some(CorrectionIssue::Section));
        assert_eq!(correction_issue(&"a".repeat(81), "x"), Some(CorrectionIssue::Section));
        assert_eq!(correction_issue("节", ""), Some(CorrectionIssue::Text));
        assert_eq!(correction_issue("节", &"a".repeat(1001)), Some(CorrectionIssue::Text));
        assert_eq!(correction_issue(" 节 ", " 文 "), None);
        assert!(correction_can_submit("节", "文", false) && !correction_can_submit("节", "文", true));
        assert_eq!(correction_count(" 😀 "), 2);
        assert!(correction_allows_form("coding") && !correction_allows_form("other"));
        assert_eq!(correction_status("pending", Some("v3.md")), (false, String::new()));
        assert_eq!(correction_status("applied", Some("portrait-v3.md")), (true, "v3".into()));
        assert_eq!(correction_status("applied", None), (true, String::new()));
        assert_eq!(correction_excerpt("短", 140), ("短".into(), false));
        assert_eq!(correction_excerpt(&"字".repeat(150), 140), ("字".repeat(140), true));
    }

    #[test]
    fn proposal_helpers() {
        assert!(proposal_line_ok(" 行 ") && !proposal_line_ok("  ") && !proposal_line_ok(&"a".repeat(401)));
        assert_eq!(proposal_section("## 编码偏好"), "编码偏好");
        assert_eq!(proposal_section("无前缀"), "无前缀");
        assert_eq!(proposal_section("##紧贴"), "##紧贴");
    }
}
