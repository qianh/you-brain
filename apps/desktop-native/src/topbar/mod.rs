pub mod capsule;
pub mod float;
pub mod popups;
pub mod quota;
mod rail;
pub(crate) use rail::{Rail, workspace_width};

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use gpui_kit::prelude::*;
use gpui_kit::*;

use crate::app::Shell;
use crate::assets;
use crate::nav;
use crate::theme::{Palette, Resolved};
use float::{Float, Measured};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Language {
    Zh,
    En,
}

impl Language {
    /// `/api/config` 的 `ui.language`；不是 `en` 就按中文（网页默认也是中文）。
    pub fn parse(value: Option<&str>) -> Self {
        if value == Some("en") { Self::En } else { Self::Zh }
    }
}

/// 标题栏高度，与 Alma 的 44px 顶栏对齐。
pub const HEIGHT: f32 = 44.0;
pub const TRAFFIC_LIGHTS: (f32, f32) = (14.0, 15.0);
pub const RAIL_WIDTH: f32 = 212.0;
pub const RAIL_PREF: &str = "you-brain.nav.expanded";
// 标题栏为三颗系统按钮独立留位，下面的图标栏只占原来的整行点击宽度。
const TRAFFIC_LIGHTS_WIDTH: f32 = 82.0;
const COMPACT_WIDTH: f32 = 58.0;
const RAIL_TOGGLE_SIZE: f32 = 26.0;
const MIN_EXPANDED: f32 = 1040.0;
const RAIL_TEXT: u32 = 0xffffffd9;
const PAD_RIGHT: f32 = 12.0;
const GAP: f32 = 8.0;

pub fn expanded(width: f32, preference: Option<bool>, theme: Resolved) -> bool {
    width >= MIN_EXPANDED && preference.unwrap_or(width >= 1100.0 && theme != Resolved::Dark)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProxyBadge {
    pub running: bool,
    pub external: bool,
    pub label: String,
    pub tooltip: String,
}

/// 这一帧外框要显示的东西，由 `Shell` 组装。
pub struct View<'a> {
    pub palette: Palette,
    pub theme_open: bool,
    pub width: f32,
    pub height: f32,
    pub expanded: bool,
    pub path: &'a str,
    pub language: Language,
    /// 用量图标的颜色（最紧张的窗口）；没有要显示的模型时不画图标。
    pub quota: Option<quota::Tone>,
    pub capsule: capsule::Kind,
    pub proxy: Option<ProxyBadge>,
    pub refreshing: bool,
    /// 指挥台在显示：它自己有刷新按钮，标题栏的刷新收起来。
    pub deck: bool,
    pub measured: Rc<RefCell<Measured>>,
}

fn color(value: u32) -> Rgba {
    rgba(value)
}

fn icon(name: &str, size: f32, tint: u32) -> Svg {
    svg().path(assets::icon(name)).size(px(size)).flex_none().text_color(color(tint))
}

/// 记下控件画在哪里，浮层按它定位。
fn measure(wrapper: Div, float: Float, measured: &Rc<RefCell<Measured>>, child: Stateful<Div>) -> Div {
    let measured = measured.clone();
    wrapper
        .on_children_prepainted(move |bounds, _, _| {
            if let Some(bounds) = bounds.first() {
                measured.borrow_mut().set_anchor(float, *bounds);
            }
        })
        .child(child)
}

fn hoverable(element: Stateful<Div>, float: Float, cx: &mut Context<Shell>) -> Stateful<Div> {
    element.on_hover(cx.listener(move |shell, hovered: &bool, window, cx| shell.hover_float(float, *hovered, window, cx)))
}

/// 标题栏里能点的控件：按下时告诉外壳这次不是在拖窗口。
fn control<E: InteractiveElement>(element: E, cx: &mut Context<Shell>) -> E {
    element.on_mouse_down(MouseButton::Left, cx.listener(|shell, _, _, _| shell.press_on_control()))
}

/// 侧栏展开/收起图标按钮（Alma 26×26 无边框 ghost 图标）。
fn sidebar_toggle(view: &View<'_>, tint: u32, hover_tint: u32, hover_bg: u32, pressed_bg: u32, cx: &mut Context<Shell>) -> Option<Stateful<Div>> {
    let wide = view.expanded;
    (view.width >= MIN_EXPANDED).then(|| {
        let tip = match (view.language, wide) {
            (Language::Zh, true) => "收起导航",
            (Language::Zh, false) => "展开导航",
            (Language::En, true) => "Collapse sidebar",
            (Language::En, false) => "Expand sidebar",
        };
        control(
            div()
                .id("rail-toggle")
                .group("rail-toggle")
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .size(px(RAIL_TOGGLE_SIZE))
                .rounded(px(7.0))
                .cursor_pointer()
                .hover(move |button| button.bg(color(hover_bg)))
                .active(move |button| button.bg(color(pressed_bg)))
                .child(icon("panel-left", 15.0, tint).group_hover("rail-toggle", move |glyph| glyph.text_color(color(hover_tint))))
                .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(tip).build(window, cx))
                .on_click(cx.listener(move |shell, _, _, cx| shell.set_rail_expanded(!wide, cx))),
            cx,
        )
    })
}

/// 品牌和页面控件共用贯穿窗口的标题栏底色。
pub fn title_background(p: Palette) -> Div {
    div().absolute().left_0().top_0().w_full().h(px(HEIGHT))
        .bg(crate::glass::toolbar(p))
}

/// 工作区标题栏。`left`、`right` 是当前页面放进来的控件。
pub fn title_bar(view: &View<'_>, rail_width: Pixels, left: Option<AnyElement>, right: Option<AnyElement>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let title = div()
        .flex_none()
        .text_size(px(14.0))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(color(palette.text))
        .whitespace_nowrap()
        .child(nav::page_title(view.path, view.language == Language::Zh));
    let wrap = |id: &'static str, element: AnyElement, cx: &mut Context<Shell>| {
        control(div().id(id).flex_none().flex().flex_row().items_center().gap(px(6.0)).child(element), cx)
    };
    let left = left.map(|element| wrap("title-left", element, cx));
    let right = right.map(|element| wrap("title-right", element, cx));
    // 临时展开不改动标题栏或内嵌视图的布局。
    let collapsed_toggle = (!view.expanded)
        .then(|| sidebar_toggle(view, palette.text_2, palette.text, palette.surface_2, palette.surface_3, cx))
        .flatten();
    let search = {
        measure(
            div().flex_none(),
            Float::Search,
            &view.measured,
            search_icon(view, palette.text_2, palette.text, palette.surface_2, palette.surface_3, cx),
        )
    };
    div()
        .id("topbar")
        .flex_none()
        .h(px(HEIGHT))
        .w_full()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(GAP))
        .pl(px(12.0 + (TRAFFIC_LIGHTS_WIDTH - f32::from(rail_width)).max(0.0)))
        .pr(px(PAD_RIGHT))
        .relative()
        // 空白处拖动窗口、双击缩放。
        .on_mouse_down(MouseButton::Left, cx.listener(|shell, event: &MouseDownEvent, window, _| {
            shell.press_on_bar(event, window);
        }))
        .on_mouse_up(MouseButton::Left, cx.listener(|shell, _, _, _| shell.release_bar()))
        .on_mouse_move(cx.listener(|shell, event: &MouseMoveEvent, window, _| shell.drag_bar(event, window)))
        .children(collapsed_toggle)
        .when(!view.deck, |bar| bar.child(title))
        .children(left)
        .child(div().flex_1().min_w(px(8.0)))
        .children(right)
        .child(
            crate::glass::navigation(palette, 17.).flex_none().flex().items_center().gap(px(GAP)).px(px(4.0)).py(px(2.0))
                .child(search)
                .when_some(view.proxy.as_ref(), |bar, badge| bar.child(control(proxy_button(badge, view, cx), cx)))
                .when(!view.deck, |bar| bar.child(measure(div().flex_none(), Float::Refresh, &view.measured, refresh_button(view, cx))))
        )
}

/// 顶栏网络与代理快捷状态胶囊（Alma 风格：无外框轻胶囊，悬停浅底；绿=U-Brain 代理运行中、琥珀=外部 SFM、灰=已关闭）。
fn proxy_button(badge: &ProxyBadge, view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let current = view.path.contains("section=network");
    let dot = if badge.running && !badge.external {
        palette.success
    } else if badge.running && badge.external {
        palette.warn
    } else {
        palette.text_3
    };
    let tint = if current { palette.text } else { palette.text_2 };
    let tip = badge.tooltip.clone();
    let label = badge.label.clone();
    let show_label = view.width >= 960.0;
    div()
        .id("topbar-proxy")
        .group("topbar-proxy")
        .flex_none()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(5.0))
        .h(px(26.0))
        .px(px(if show_label { 8.0 } else { 6.0 }))
        .rounded(px(7.0))
        .when(current, |el| el.bg(color(palette.surface_2)))
        .text_color(color(tint))
        .text_size(px(12.0))
        .font_weight(FontWeight::MEDIUM)
        .cursor_pointer()
        .hover(move |el| el.bg(color(palette.surface_2)).text_color(color(palette.text)))
        .active(move |el| el.bg(color(palette.surface_3)))
        .child(div().size(px(6.0)).rounded_full().flex_none().bg(color(dot)))
        .child(icon("globe", 13.5, tint).group_hover("topbar-proxy", move |glyph| glyph.text_color(color(palette.text))))
        .when(show_label, |el| el.child(label))
        .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(tip.clone()).build(window, cx))
        .on_click(cx.listener(|shell, _, window, cx| shell.navigate("/settings?section=network", window, cx)))
}

/// 导航栏底部的主题快捷切换图标：悬停或点击弹出主题卡片浮层，一键即时换肤。
fn theme_button(view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let open = view.theme_open;
    let tint = if open { palette.text } else { palette.text_2 };
    let glyph = icon("palette", 15.0, tint).when(!open, |icon| {
        icon.group_hover("theme", move |icon| icon.text_color(color(palette.text)))
    });
    rail_icon_button("theme", palette, open, glyph)
        .on_hover(cx.listener(|shell, hovered: &bool, window, cx| shell.hover_float(Float::Theme, *hovered, window, cx)))
        .on_click(cx.listener(|shell, _, _, cx| shell.toggle_panel(Float::Theme, cx)))
}

/// 导航栏底部的用量图标：颜色跟着最紧张的窗口走；停一下或点一下弹出各模型明细。
fn quota_button(tone: quota::Tone, view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let (tint, hover) = match tone {
        quota::Tone::Ok => (palette.text_2, Some(palette.text)),
        quota::Tone::Warn => (palette.warn, None),
        quota::Tone::Danger => (palette.danger, None),
    };
    let glyph = icon("gauge", 15.0, tint)
        .when_some(hover, |icon, hover| icon.group_hover("quota", move |icon| icon.text_color(color(hover))));
    rail_icon_button("quota", palette, false, glyph)
        .on_hover(cx.listener(|shell, hovered: &bool, window, cx| shell.hover_float(Float::Quota, *hovered, window, cx)))
        .on_click(cx.listener(|shell, _, _, cx| shell.toggle_panel(Float::Quota, cx)))
}

/// 常驻标题栏的搜索入口。
fn search_icon(view: &View<'_>, tint: u32, hover_tint: u32, hover_bg: u32, pressed_bg: u32, cx: &mut Context<Shell>) -> Stateful<Div> {
    let current = nav::search_active(view.path);
    let icon_tint = if current { hover_tint } else { tint };
    let trigger = div()
        .id("search")
        .group("search")
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(26.0))
        .rounded(px(7.0))
        .cursor_pointer()
        .when(current, |button| button.bg(color(hover_bg)))
        .when(!current, |button| button.hover(move |button| button.bg(color(hover_bg))).active(move |button| button.bg(color(pressed_bg))))
        .child(icon("search", 15.0, icon_tint).when(!current, |glyph| glyph.group_hover("search", move |glyph| glyph.text_color(color(hover_tint)))))
        .on_click(cx.listener(|shell, _, window, cx| shell.open_palette(window, cx)));
    control(hoverable(trigger, Float::Search, cx), cx)
}

pub(crate) fn kbd(text: &'static str, palette: Palette) -> Div {
    div()
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .h(px(18.0))
        .px(px(5.0))
        .rounded(px(4.0))
        .border_1()
        .border_color(color(palette.border))
        .bg(color(palette.surface_2))
        .text_color(color(palette.text_2))
        .text_size(px(10.5))
        .font_weight(FontWeight::MEDIUM)
        .child(text)
}

/// 运行状态：图标右上角一个色点（正常绿、有提醒黄、出错红、离线灰），点开状态页。
fn status_button(view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let dot = match view.capsule {
        capsule::Kind::Ok => palette.success,
        capsule::Kind::Warn => palette.warn,
        capsule::Kind::RefineError | capsule::Kind::SyncError => palette.danger,
        capsule::Kind::Offline => palette.text_3,
    };
    let current = nav::is_status(view.path);
    let tint = if current { palette.text } else { palette.text_2 };
    let glyph = icon("activity", 15.0, tint).when(!current, |icon| icon.group_hover("status", move |icon| icon.text_color(color(palette.text))));
    let button = rail_icon_button("status", palette, current, glyph)
        .relative()
        .child(
            div()
                .absolute()
                .top(px(4.0))
                .right(px(4.0))
                .size(px(6.5))
                .rounded_full()
                .border_1()
                .border_color(color(palette.chrome))
                .bg(color(dot)),
        )
        .on_click(cx.listener(|shell, _, window, cx| shell.navigate(nav::STATUS_TARGET, window, cx)));
    hoverable(button, Float::Status, cx)
}

/// 侧栏底部的工具按钮。
fn rail_icon_button(id: &'static str, palette: Palette, current: bool, glyph: Svg) -> Stateful<Div> {
    div()
        .id(id)
        .group(id)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(31.0))
        .rounded(px(9.0))
        .cursor_pointer()
        .child(glyph)
        .when(current, |button| button.bg(color(palette.surface_2)))
        .when(!current, |button| {
            button.hover(move |button| button.bg(color(palette.hover))).active(move |button| button.bg(color(palette.pressed)))
        })
}

/// `.icon-btn`：26 见方（Alma mgIconBtn），无边框，悬停轻底。
fn icon_button(id: &'static str, palette: Palette, current: bool) -> Stateful<Div> {
    let tint = if current { palette.text } else { palette.text_2 };
    div()
        .id(id)
        .group(id)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(26.0))
        .rounded(px(7.0))
        .cursor_pointer()
        .text_color(color(tint))
        .when(current, |button| button.bg(color(palette.surface_2)))
        .when(!current, |button| {
            button
                .hover(move |button| button.bg(color(palette.surface_2)).text_color(color(palette.text)))
                .active(move |button| button.bg(color(palette.surface_3)))
        })
}

fn refresh_button(view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let glyph = icon("refresh", 15.0, palette.text_2).group_hover("refresh", move |icon| icon.text_color(color(palette.text)));
    let glyph: AnyElement = if view.refreshing {
        glyph
            .with_animation(
                "refresh-spin",
                Animation::new(Duration::from_millis(800)).repeat(),
                |icon, delta| icon.with_transformation(Transformation::rotate(percentage(delta))),
            )
            .into_any_element()
    } else {
        glyph.into_any_element()
    };
    let button = icon_button("refresh", palette, false)
        .child(glyph)
        .on_click(cx.listener(|shell, _, window, cx| shell.refresh(window, cx)));
    control(hoverable(button, Float::Refresh, cx), cx)
}

fn settings_button(view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let current = nav::settings_active(view.path);
    let tint = if current { palette.text } else { palette.text_2 };
    let glyph = icon("settings", 15.0, tint).when(!current, |icon| {
        icon.group_hover("settings", move |icon| icon.text_color(color(palette.text)))
    });
    let button = rail_icon_button("settings", palette, current, glyph)
        .on_click(cx.listener(|shell, _, window, cx| shell.navigate(nav::SETTINGS_TARGET, window, cx)));
    hoverable(button, Float::Settings, cx)
}

/// 0xRRGGBBAA 换透明度。
fn with_alpha(value: u32, alpha: u8) -> u32 {
    (value & 0xffffff00) | alpha as u32
}

#[cfg(test)]
mod tests {
    // 不能 `use super::*`：那会把 GPUI 的 `test` 宏带进来，盖掉标准库的 `#[test]`。
    use super::{expanded, with_alpha, Language, Resolved};

    #[test]
    fn navigation_respects_choice_and_reserves_working_space() {
        assert!(expanded(1100.0, None, Resolved::Light));
        assert!(!expanded(1100.0, None, Resolved::Dark));
        assert!(!expanded(960.0, Some(true), Resolved::Light));
        assert!(!expanded(1600.0, Some(false), Resolved::Light));
        assert!(expanded(1080.0, Some(true), Resolved::Dark));
    }

    #[test]
    fn reads_the_ui_language() {
        assert_eq!(Language::parse(Some("en")), Language::En);
        assert_eq!(Language::parse(Some("zh")), Language::Zh);
        assert_eq!(Language::parse(None), Language::Zh);
    }

    #[test]
    fn replaces_only_the_alpha() {
        assert_eq!(with_alpha(0x5046e5ff, 0x52), 0x5046e552);
    }
}
