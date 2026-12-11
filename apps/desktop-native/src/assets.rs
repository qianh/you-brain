//! 界面用到的图标和品牌图。图标和网页 `apps/web/src/components/icons.tsx` 是同一套线稿
//! （16×16 视框、1.5 线宽、圆头），品牌图就是网页顶栏那张 96px 的 PNG。

use std::borrow::Cow;

use gpui_kit::{AssetSource, Result, SharedString};

pub const BRAND: &str = "brand.png";
const BRAND_PNG: &[u8] = include_bytes!("../assets/brand.png");

/// 线稿内容，取自 `icons.tsx` 的 `MARKUP`。
const ICONS: [(&str, &str); 47] = [
    // 需求来源对话框：聊天气泡、群聊、听记。
    ("message", r#"<path d="M3.6 3h8.8a1.2 1.2 0 0 1 1.2 1.2v5.4a1.2 1.2 0 0 1-1.2 1.2H7.2L4.4 13v-2.2h-.8a1.2 1.2 0 0 1-1.2-1.2V4.2A1.2 1.2 0 0 1 3.6 3z"/>"#),
    ("users", r#"<circle cx="6" cy="5.6" r="2"/><path d="M2.4 12.8a3.6 3.6 0 0 1 7.2 0"/><path d="M10.2 3.8a2 2 0 0 1 0 3.8"/><path d="M11.4 9.4a3.6 3.6 0 0 1 2.2 3.4"/>"#),
    ("mic", r#"<rect x="6" y="2.4" width="4" height="7" rx="2"/><path d="M3.8 8a4.2 4.2 0 0 0 8.4 0"/><path d="M8 12.2v1.6"/>"#),
    ("external-link", r#"<path d="M6.2 3.4H3.6v9h9V9.8"/><path d="M8.4 3.4H12.6V7.6"/><path d="M12.4 3.6 7.2 8.8"/>"#),
    ("chevron-up", r#"<path d="m3.5 10 4.5-4.5L12.5 10"/>"#),
    ("copy", r#"<rect x="5.2" y="5.2" width="7.4" height="7.4" rx="1.2"/><path d="M10.8 5.2V3.8A1.2 1.2 0 0 0 9.6 2.6H3.8A1.2 1.2 0 0 0 2.6 3.8v5.8a1.2 1.2 0 0 0 1.2 1.2h1.4"/>"#),
    ("command", r#"<path d="M6 6h4v4H6z"/><path d="M6 6V4.6A1.6 1.6 0 1 0 4.4 6H6M10 6V4.6A1.6 1.6 0 1 1 11.6 6H10M6 10v1.4A1.6 1.6 0 1 1 4.4 10H6M10 10v1.4A1.6 1.6 0 1 0 11.6 10H10"/>"#),
    ("check-circle", r#"<circle cx="8" cy="8" r="5.5"/><path d="m5.3 8.1 1.8 1.8 3.6-3.8"/>"#),
    ("book-open", r#"<path d="M8 4.2c-1.2-1-2.8-1.5-5-1.5v9.2c2.2 0 3.8.5 5 1.5 1.2-1 2.8-1.5 5-1.5V2.7c-2.2 0-3.8.5-5 1.5z"/><path d="M8 4.2v9.2"/>"#),
    ("search", r#"<circle cx="7" cy="7" r="4"/><path d="m10.2 10.2 3 3"/>"#),
    ("refresh", r#"<path d="M13.2 8A5.2 5.2 0 1 1 11.4 3.8"/><path d="M13.2 2.6V6H9.8"/>"#),
    ("settings", r#"<circle cx="8" cy="8" r="2"/><path d="M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9 11 5M5 11l-1.1 1.1"/>"#),
    ("calendar", r#"<rect x="2.5" y="3.5" width="11" height="10" rx="1.5"/><path d="M5 2.5v2M11 2.5v2M2.5 7h11"/>"#),
    ("book", r#"<path d="M3 3.2h4.2A1.8 1.8 0 0 1 9 5v8.2A1.4 1.4 0 0 0 7.6 11.8H3z"/><path d="M13 3.2H8.8A1.8 1.8 0 0 0 7 5v8.2A1.4 1.4 0 0 1 8.4 11.8H13z"/>"#),
    ("user", r#"<circle cx="8" cy="5.6" r="2.2"/><path d="M3.4 13.2a4.6 4.6 0 0 1 9.2 0"/>"#),
    ("activity", r#"<path d="M2 8h2.4l1.6-3.2L8.6 11 10.2 8H14"/>"#),
    ("x", r#"<path d="m4 4 8 8M12 4 4 12"/>"#),
    ("sun", r#"<circle cx="8" cy="8" r="2.3"/><path d="M8 2.4v1.4M8 12.2v1.4M2.4 8h1.4M12.2 8h1.4M4 4l1 1M11 11l1 1M12 4l-1 1M5 11l-1 1"/>"#),
    ("moon", r#"<path d="M10.6 2.8A5.2 5.2 0 1 0 13.2 10 4 4 0 0 1 10.6 2.8z"/>"#),
    ("monitor", r#"<rect x="2.2" y="3" width="11.6" height="8" rx="1.2"/><path d="M6 13.4h4M8 11v2.4"/>"#),
    ("terminal", r#"<rect x="2.2" y="3" width="11.6" height="10" rx="1.4"/><path d="m4.6 6.2 2.2 1.8-2.2 1.8M8.4 10.2h3"/>"#),
    ("chevron-left", r#"<path d="m10 3.5-4.5 4.5L10 12.5"/>"#),
    ("chevron-down", r#"<path d="m3.5 6 4.5 4.5L12.5 6"/>"#),
    ("plus", r#"<path d="M8 3.2v9.6M3.2 8h9.6"/>"#),
    ("pencil", r#"<path d="m9.2 3.2 3.6 3.6L6.2 13.4 2.4 13.6l.2-3.8z"/><path d="m8.2 4.2 3.6 3.6"/>"#),
    ("trash", r#"<path d="M3.2 4.4h9.6"/><path d="M6.2 4.4V3.2h3.6v1.2"/><path d="M4.4 4.4l.6 8.2h5.9l.6-8.2"/>"#),
    ("grip", r#"<path d="M6 3.6h.01M10 3.6h.01M6 8h.01M10 8h.01M6 12.4h.01M10 12.4h.01" stroke-width="2.2"/>"#),
    ("laptop", r#"<rect x="2.5" y="3.2" width="11" height="7.4" rx="1.2"/><path d="M1.8 12.6h12.4"/>"#),
    ("server", r#"<rect x="2.5" y="2.4" width="11" height="4.4" rx="1"/><rect x="2.5" y="9.2" width="11" height="4.4" rx="1"/><path d="M5 4.6h.01M5 11.4h.01"/>"#),
    ("globe", r#"<circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.6c1.6 1.6 2.4 3.4 2.4 5.4S9.6 11.8 8 13.4C6.4 11.8 5.6 10 5.6 8S6.4 4.2 8 2.6"/>"#),
    ("screen-share", r#"<rect x="2" y="2.8" width="12" height="8.2" rx="1.3"/><path d="M5.6 13.4h4.8M8 11v2.4"/><path d="M6.2 8.2 9.8 5v2.6M9.8 5H7.2"/>"#),
    ("chevron-right", r#"<path d="m6 3.5 4.5 4.5L6 12.5"/>"#),
    ("folder", r#"<path d="M2.4 4.6h4l1.2 1.4h5.9v6.4H2.4z"/>"#),
    ("play", r#"<path d="M5.2 3.6v8.8L12.6 8z"/>"#),
    ("minus", r#"<path d="M3.2 8h9.6"/>"#),
    ("check", r#"<path d="m3.2 8.2 3 3.1 6.6-6.8"/>"#),
    ("info", r#"<circle cx="8" cy="8" r="5.5"/><path d="M8 7.2V11"/><path d="M8 5.2h.01"/>"#),
    ("file", r#"<path d="M4 2.4h5.2L12.4 5.6V13.6H4z"/><path d="M9.2 2.4v3.2h3.2"/>"#),
    ("inbox", r#"<path d="M2.5 9 4 3.5h8L13.5 9"/><path d="M2.5 9h3l.8 1.4h3.4L10.5 9h3V12.2a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2z"/>"#),
    ("plug", r#"<path d="M6 2.6v3.2M10 2.6v3.2"/><path d="M4.4 5.8h7.2v2.2a3.6 3.6 0 0 1-7.2 0z"/><path d="M8 11.6V14"/>"#),
    ("palette", r#"<path d="M8 2.4a5.6 5.6 0 1 0 0 11.2h.8a1.4 1.4 0 0 0 0-2.8h-.4a1.2 1.2 0 0 1 0-2.4 3.2 3.2 0 0 0 0-6z"/><path d="M5.4 6.2h.01M6.6 4.4h.01M9.6 4.4h.01"/>"#),
    ("cpu", r#"<rect x="4" y="4" width="8" height="8" rx="1.2"/><path d="M6.4 2.4v1.6M9.6 2.4v1.6M6.4 12v1.6M9.6 12v1.6M2.4 6.4H4M2.4 9.6H4M12 6.4h1.6M12 9.6h1.6"/>"#),
    ("shield", r#"<path d="M8 2.2 13 4.2v3.6c0 3-2 4.8-5 5.8-3-1-5-2.8-5-5.8V4.2z"/>"#),
    ("alert", r#"<path d="M8 2.4 14.2 13.4H1.8z"/><path d="M8 6.4v3.2"/><path d="M8 11.4h.01"/>"#),
    ("alert-circle", r#"<circle cx="8" cy="8" r="5.5"/><path d="M8 5.2v3.3"/><path d="M8 10.8h.01"/>"#),
    ("sparkles", r#"<path d="M8 1.8 8.8 5 12 5.8 8.8 6.6 8 9.8 7.2 6.6 4 5.8 7.2 5z"/><path d="M12.2 9.2 12.6 10.6 14 11l-1.4.4-.4 1.4-.4-1.4L10.4 11l1.4-.4z"/>"#),
    // 导航栏的额度：半圆仪表盘。
    ("gauge", r#"<path d="M2.6 11.4a5.6 5.6 0 1 1 10.8 0"/><path d="M8 9.6 10.6 6.4"/><path d="M8 9.6h.01" stroke-width="2.2"/>"#),
];

/// 会话来源图标块里的线稿（网页 `components/tile.tsx` 的 `Glyph`），线宽 1.6。
pub const SOURCES: [&str; 5] = ["claude-code", "codex", "grok-build", "cursor", "gemini-cli"];

fn source_markup(source: &str) -> Option<String> {
    let markup = match source {
        "claude-code" => (0..8)
            .map(|index| {
                let angle = std::f64::consts::PI * 2.0 * index as f64 / 8.0;
                let (sin, cos) = angle.sin_cos();
                format!(
                    r#"<line x1="{:.3}" y1="{:.3}" x2="{:.3}" y2="{:.3}"/>"#,
                    8.0 + cos * 2.1,
                    8.0 + sin * 2.1,
                    8.0 + cos * 6.1,
                    8.0 + sin * 6.1
                )
            })
            .collect(),
        "codex" => r#"<path d="M3 4.6 6.6 8 3 11.4"/><path d="M8 11.5h4.6"/>"#.to_string(),
        "grok-build" => r##"<path d="M10.4 2.6 5.2 13.2"/><circle cx="11.7" cy="11.5" r="1.15" fill="#000" stroke="none"/>"##.to_string(),
        "cursor" => r#"<path d="M8 2.3 13 5v6L8 13.7 3 11V5z"/><path d="M8 2.3V8M8 8l5-3M8 8 3 5"/>"#.to_string(),
        "gemini-cli" => r#"<path d="M8 1.8 9.4 6.6 14.2 8 9.4 9.4 8 14.2 6.6 9.4 1.8 8 6.6 6.6z"/>"#.to_string(),
        _ => return None,
    };
    Some(markup)
}

/// 来源图标的路径；不认识的来源返回 `None`，显示首字母。
pub fn source(name: &str) -> Option<SharedString> {
    SOURCES.contains(&name).then(|| format!("sources/{name}.svg").into())
}

/// `svg().path(...)` 用的路径。
pub fn icon(name: &str) -> SharedString {
    format!("icons/{name}.svg").into()
}

fn icon_svg(markup: &str, stroke_width: f32) -> String {
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="#000" stroke-width="{stroke_width}" stroke-linecap="round" stroke-linejoin="round">{markup}</svg>"##
    )
}

/// 先找自己的图标和品牌图，找不到再交给组件库自带的图标。
pub struct Assets;

impl AssetSource for Assets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        if path == BRAND {
            return Ok(Some(Cow::Borrowed(BRAND_PNG)));
        }
        if let Some(name) = path.strip_prefix("icons/").and_then(|rest| rest.strip_suffix(".svg")) {
            if let Some((_, markup)) = ICONS.iter().find(|(icon, _)| *icon == name) {
                return Ok(Some(Cow::Owned(icon_svg(markup, 1.5).into_bytes())));
            }
        }
        if let Some(markup) = path.strip_prefix("sources/").and_then(|rest| rest.strip_suffix(".svg")).and_then(source_markup) {
            return Ok(Some(Cow::Owned(icon_svg(&markup, 1.6).into_bytes())));
        }
        gpui_kit::assets::Assets.load(path)
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        gpui_kit::assets::Assets.list(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_web_icons_and_the_brand_mark() {
        let search = Assets.load(&icon("search")).unwrap().unwrap();
        let text = String::from_utf8(search.into_owned()).unwrap();
        assert!(text.contains(r#"viewBox="0 0 16 16""#));
        assert!(text.contains(r#"<circle cx="7" cy="7" r="4"/>"#));
        let brand = Assets.load(BRAND).unwrap().unwrap();
        assert_eq!(&brand[1..4], b"PNG");
        assert!(Assets.load("icons/none-such.svg").is_err());
        for name in SOURCES {
            let glyph = Assets.load(&source(name).unwrap()).unwrap().unwrap();
            assert!(String::from_utf8(glyph.into_owned()).unwrap().contains(r#"stroke-width="1.6""#));
        }
        assert!(source("someone-else").is_none());
    }
}
