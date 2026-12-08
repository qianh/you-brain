//! 界面用到的图标和品牌图。图标和网页 `apps/web/src/components/icons.tsx` 是同一套线稿
//! （16×16 视框、1.5 线宽、圆头），品牌图就是网页顶栏那张 96px 的 PNG。

use std::borrow::Cow;

use gpui_kit::{AssetSource, Result, SharedString};

pub const BRAND: &str = "brand.png";
const BRAND_PNG: &[u8] = include_bytes!("../assets/brand.png");

/// 线稿内容，取自 `icons.tsx` 的 `MARKUP`。
const ICONS: [(&str, &str); 6] = [
    ("command", r#"<path d="M6 6h4v4H6z"/><path d="M6 6V4.6A1.6 1.6 0 1 0 4.4 6H6M10 6V4.6A1.6 1.6 0 1 1 11.6 6H10M6 10v1.4A1.6 1.6 0 1 1 4.4 10H6M10 10v1.4A1.6 1.6 0 1 0 11.6 10H10"/>"#),
    ("check-circle", r#"<circle cx="8" cy="8" r="5.5"/><path d="m5.3 8.1 1.8 1.8 3.6-3.8"/>"#),
    ("book-open", r#"<path d="M8 4.2c-1.2-1-2.8-1.5-5-1.5v9.2c2.2 0 3.8.5 5 1.5 1.2-1 2.8-1.5 5-1.5V2.7c-2.2 0-3.8.5-5 1.5z"/><path d="M8 4.2v9.2"/>"#),
    ("search", r#"<circle cx="7" cy="7" r="4"/><path d="m10.2 10.2 3 3"/>"#),
    ("refresh", r#"<path d="M13.2 8A5.2 5.2 0 1 1 11.4 3.8"/><path d="M13.2 2.6V6H9.8"/>"#),
    ("settings", r#"<circle cx="8" cy="8" r="2"/><path d="M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9 11 5M5 11l-1.1 1.1"/>"#),
];

/// `svg().path(...)` 用的路径。
pub fn icon(name: &str) -> SharedString {
    format!("icons/{name}.svg").into()
}

fn icon_svg(markup: &str) -> String {
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="#000" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">{markup}</svg>"##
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
                return Ok(Some(Cow::Owned(icon_svg(markup).into_bytes())));
            }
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
    }
}
