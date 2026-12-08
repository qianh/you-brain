//! 终端字体、字号、行高（网页 `deck-terminal-font.ts`）：字体和行高取 tty7 的配置
//! （会话列表接口的 `appearance`），字号优先取用户调过的（ui-prefs 里的整数 9～24），
//! 其次 tty7，最后回退值。

use serde_json::Value;

/// 记住用户调过的终端字号；没有这个键就跟随 tty7。
pub const FONT_SIZE_KEY: &str = "you-brain.deck.terminal-font-size";
pub const FONT_MIN: f32 = 9.0;
pub const FONT_MAX: f32 = 24.0;

#[derive(Clone, Debug, PartialEq)]
pub struct Appearance {
    /// CSS 的字体列表拆开后的名字，按优先顺序。
    pub families: Vec<String>,
    pub font_size: f32,
    pub line_height: f32,
}

impl Default for Appearance {
    /// 读不到 tty7 配置时的回退值（同网页）。
    fn default() -> Self {
        Self { families: parse_families(r#""SFMono-Regular", Menlo, Monaco, monospace"#), font_size: 12.0, line_height: 1.2 }
    }
}

/// `"Hack", "Menlo", monospace` → `["Hack", "Menlo", "monospace"]`。
pub fn parse_families(css: &str) -> Vec<String> {
    css.split(',').map(|name| name.trim().trim_matches(['"', '\'']).trim().to_string()).filter(|name| !name.is_empty()).collect()
}

fn stored_font_size(stored: Option<&str>) -> Option<f32> {
    let stored = stored?;
    if stored.is_empty() || !stored.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let size: f32 = stored.parse().ok()?;
    (FONT_MIN..=FONT_MAX).contains(&size).then_some(size)
}

/// `tty7` 是会话列表接口返回的 `appearance`（可能为 null）。
pub fn resolve(stored: Option<&str>, tty7: Option<&Value>) -> Appearance {
    let fallback = Appearance::default();
    let tty7 = tty7.filter(|value| value.is_object());
    let number = |key: &str| tty7.and_then(|value| value.get(key)).and_then(Value::as_f64).map(|v| v as f32);
    Appearance {
        families: tty7
            .and_then(|value| value.get("fontFamily"))
            .and_then(Value::as_str)
            .map(parse_families)
            .filter(|families| !families.is_empty())
            .unwrap_or(fallback.families),
        font_size: stored_font_size(stored).or_else(|| number("fontSize")).unwrap_or(fallback.font_size),
        line_height: number("lineHeight").unwrap_or(fallback.line_height),
    }
}

pub fn step_font_size(current: f32, delta: f32) -> f32 {
    (current + delta).clamp(FONT_MIN, FONT_MAX)
}

/// 本机装了的第一个字体；`monospace` 这类通用名和都没装时用 Menlo。
pub fn pick_family(families: &[String], installed: &[String]) -> String {
    families
        .iter()
        .find_map(|family| installed.iter().find(|name| name.eq_ignore_ascii_case(family)))
        .cloned()
        .unwrap_or_else(|| "Menlo".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_css_font_lists() {
        assert_eq!(parse_families(r#""Hack", "JetBrains Mono", monospace"#), ["Hack", "JetBrains Mono", "monospace"]);
        assert!(parse_families(" , ").is_empty());
    }

    #[test]
    fn stored_size_wins_then_tty7_then_fallback() {
        let tty7 = json!({ "fontFamily": "\"Hack\", monospace", "fontSize": 13, "lineHeight": 1.3 });
        let both = resolve(Some("16"), Some(&tty7));
        assert_eq!((both.font_size, both.line_height), (16.0, 1.3));
        assert_eq!(both.families, ["Hack", "monospace"]);
        assert_eq!(resolve(Some("30"), Some(&tty7)).font_size, 13.0);
        assert_eq!(resolve(Some("13.5"), Some(&tty7)).font_size, 13.0);
        assert_eq!(resolve(None, None), Appearance::default());
        assert_eq!(resolve(None, Some(&Value::Null)).font_size, 12.0);
    }

    #[test]
    fn steps_and_picks_fonts() {
        assert_eq!(step_font_size(24.0, 1.0), 24.0);
        assert_eq!(step_font_size(12.0, -1.0), 11.0);
        let installed = vec!["Menlo".to_string(), "JetBrains Mono".to_string()];
        assert_eq!(pick_family(&["Hack".into(), "jetbrains mono".into()], &installed), "JetBrains Mono");
        assert_eq!(pick_family(&["Hack".into(), "monospace".into()], &installed), "Menlo");
    }
}
