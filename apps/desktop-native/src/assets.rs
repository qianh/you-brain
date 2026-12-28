//! 图标和品牌字标与网页共用 `apps/web/src/components/icon-markup.json`。

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::LazyLock;

use gpui_kit::{AssetSource, Result, SharedString};

pub const BRAND: &str = "brand.png";
const BRAND_PNG: &[u8] = include_bytes!("../assets/brand.png");
pub const BRAND_LOCKUP: &str = "brand-lockup.svg";
pub const BRAND_MARK: &str = "brand-mark.svg";
pub const TIDE: &str = "tide.svg";
pub const SHEET: &str = "task-sheet.svg";

/// 图标按透明度当蒙版画，层级明暗靠 `opacity` 体现，颜色由 `text_color` 决定。
static ARTWORK: LazyLock<HashMap<String, HashMap<String, String>>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../web/src/components/icon-markup.json")).expect("icon-markup.json 随程序编译，格式由测试保证")
});

fn artwork(group: &str, name: &str) -> Option<&'static String> {
    ARTWORK.get(group)?.get(name)
}

/// 来源图标的路径；不认识的来源返回 `None`，显示首字母。
pub fn source(name: &str) -> Option<SharedString> {
    artwork("sources", name).map(|_| format!("sources/{name}.svg").into())
}

/// `svg().path(...)` 用的路径。
pub fn icon(name: &str) -> SharedString {
    format!("icons/{name}.svg").into()
}

/// 统一图标渲染入口（纯矢量，随主题色和悬停态自然过渡）。
pub fn render_icon(name: &str, px_size: f32, tint: u32) -> gpui_kit::AnyElement {
    use gpui_kit::prelude::*;
    use gpui_kit::*;

    svg().path(icon(name)).size(px(px_size)).flex_none().text_color(rgba(tint)).into_any_element()
}

fn icon_svg(markup: &str, stroke_width: f32) -> String {
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="{stroke_width}" stroke-linecap="round" stroke-linejoin="round">{markup}</svg>"##
    )
}

/// 先找自己的图标和品牌图，找不到再交给组件库自带的图标。
pub struct Assets;

impl AssetSource for Assets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        if path == BRAND {
            return Ok(Some(Cow::Borrowed(BRAND_PNG)));
        }
        if path == SHEET {
            return Ok(Some(Cow::Borrowed(include_bytes!("../assets/task-sheet.svg"))));
        }
        if path == TIDE {
            return Ok(Some(Cow::Borrowed(include_bytes!("../../web/src/styles/tide.svg"))));
        }
        if path == BRAND_MARK {
            let mark = &ARTWORK["brand"]["small"];
            return Ok(Some(Cow::Owned(format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100" fill-rule="evenodd"><path d="{mark}"/></svg>"#
            ).into_bytes())));
        }
        if path == BRAND_LOCKUP {
            let mark = &ARTWORK["brand"]["small"];
            let word = &ARTWORK["brand"]["word"];
            let svg = format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="388" height="100" viewBox="0 0 388 100" fill-rule="evenodd"><path d="{mark}"/><path transform="translate(114 14)" d="{word}"/></svg>"#
            );
            return Ok(Some(Cow::Owned(svg.into_bytes())));
        }
        if let Some(name) = path.strip_prefix("icons/").and_then(|rest| rest.strip_suffix(".svg")) {
            if let Some(markup) = artwork("icons", name) {
                return Ok(Some(Cow::Owned(icon_svg(markup, 1.75).into_bytes())));
            }
        }
        if let Some(markup) = path.strip_prefix("sources/").and_then(|rest| rest.strip_suffix(".svg")).and_then(|name| artwork("sources", name)) {
            return Ok(Some(Cow::Owned(icon_svg(markup, 1.75).into_bytes())));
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
        assert!(text.contains(r#"viewBox="0 0 24 24""#));
        assert!(text.contains(r#"stroke-width="1.75""#));
        assert!(text.contains(r#"<circle cx="11" cy="11" r="8"/>"#));
        let brand = Assets.load(BRAND).unwrap().unwrap();
        assert_eq!(&brand[1..4], b"PNG");
        let lockup = Assets.load(BRAND_LOCKUP).unwrap().unwrap();
        let lockup = std::str::from_utf8(&lockup).unwrap();
        assert!(lockup.contains(r#"fill-rule="evenodd""#));
        assert!(lockup.contains(&ARTWORK["brand"]["small"]));
        assert!(lockup.contains(&ARTWORK["brand"]["word"]));
        assert!(Assets.load("icons/none-such.svg").is_err());
        for name in ["claude-code", "codex", "grok-build", "cursor", "gemini-cli"] {
            let glyph = Assets.load(&source(name).unwrap()).unwrap().unwrap();
            assert!(String::from_utf8(glyph.into_owned()).unwrap().contains(r#"stroke-width="1.75""#));
        }
        assert!(source("someone-else").is_none());
    }
}
