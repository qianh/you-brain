//! 窗口外框：顶上一条 48px 的标题栏（红绿灯、页面名、指挥台的控件、搜索），左边一条 72px 的导航栏
//! （指挥台 / TODO / 知识库 / 记忆，底部是用量、运行状态、设置）。内容放在右下方的圆角卡片里（见 `app.rs`）。
//! 颜色取自 `theme.rs`，外框用 `chrome`，比内容卡片深一档。

pub mod capsule;
pub mod float;
pub mod popups;
pub mod quota;

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use gpui_kit::prelude::*;
use gpui_kit::*;

use crate::app::Shell;
use crate::assets;
use crate::nav;
use crate::theme::Palette;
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

/// 标题栏高度；独立的终端窗口顶栏也用它，红绿灯在两种窗口里位置一样。
pub const HEIGHT: f32 = 48.0;
/// 红绿灯位置：在 48px 标题栏里竖直居中（按钮 14 高，系统会再往右下偏 1px）。
pub const TRAFFIC_LIGHTS: (f32, f32) = (16.0, 16.0);
/// 左侧导航栏宽度；红绿灯正好落在它上方。
pub const RAIL_WIDTH: f32 = 72.0;
const PAD_RIGHT: f32 = 12.0;
const GAP: f32 = 10.0;
/// 窄窗口时搜索框只留图标。
const ICON_SEARCH_BELOW: f32 = 900.0;

/// 这一帧外框要显示的东西，由 `Shell` 组装。
pub struct View<'a> {
    pub palette: Palette,
    pub theme_open: bool,
    pub width: f32,
    pub path: &'a str,
    pub language: Language,
    /// 用量图标的颜色（最紧张的窗口）；没有要显示的模型时不画图标。
    pub quota: Option<quota::Tone>,
    pub capsule: capsule::Kind,
    pub refreshing: bool,
    /// 指挥台里等你回复的终端会话数，导航栏「指挥台」上的角标。
    pub waiting: usize,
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

/// 标题栏。`left`、`right` 是当前页面放进来的控件（指挥台的页面切换、设备、引用、终端开关）。
pub fn title_bar(view: &View<'_>, left: Option<AnyElement>, right: Option<AnyElement>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let title = div()
        .flex_none()
        .text_size(px(14.0))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(color(palette.text))
        .whitespace_nowrap()
        .child(nav::page_title(view.path, view.language == Language::Zh));
    let wrap = |id: &'static str, element: AnyElement, cx: &mut Context<Shell>| {
        control(div().id(id).flex_none().flex().flex_row().items_center().gap(px(8.0)).child(element), cx)
    };
    let left = left.map(|element| wrap("title-left", element, cx));
    let right = right.map(|element| wrap("title-right", element, cx));
    div()
        .id("topbar")
        .flex_none()
        .h(px(HEIGHT))
        .w_full()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(GAP))
        .pl(px(RAIL_WIDTH + 8.0))
        .pr(px(PAD_RIGHT))
        .bg(color(palette.chrome))
        // 空白处拖动窗口、双击缩放。
        .on_mouse_down(MouseButton::Left, cx.listener(|shell, event: &MouseDownEvent, window, _| {
            shell.press_on_bar(event, window);
        }))
        .on_mouse_up(MouseButton::Left, cx.listener(|shell, _, _, _| shell.release_bar()))
        .on_mouse_move(cx.listener(|shell, event: &MouseMoveEvent, window, _| shell.drag_bar(event, window)))
        .child(title)
        .children(left)
        .child(div().flex_1().min_w(px(8.0)))
        .children(right)
        .child(measure(div().flex_none(), Float::Search, &view.measured, search(view, cx)))
        .when(!view.deck, |bar| bar.child(measure(div().flex_none(), Float::Refresh, &view.measured, refresh_button(view, cx))))
}

/// 左侧导航栏。
pub fn rail(view: &View<'_>, cx: &mut Context<Shell>) -> Div {
    let palette = view.palette;
    let active = nav::rail_active(view.path);
    let mut column = div().flex_none().w(px(RAIL_WIDTH)).h_full().flex().flex_col().items_center().gap(px(4.0)).pt(px(4.0)).pb(px(10.0)).bg(color(palette.chrome));
    for (index, tab) in nav::RAIL.iter().enumerate() {
        let selected = active == Some(index);
        let label = match view.language {
            Language::Zh => tab.label_zh,
            Language::En => tab.label_en,
        };
        let tint = if selected { palette.accent } else { palette.text_2 };
        let group: SharedString = format!("rail-{index}").into();
        let badge = (index == 0 && view.waiting > 0).then(|| {
            div()
                .absolute()
                .top(px(2.0))
                .right(px(8.0))
                .min_w(px(16.0))
                .h(px(16.0))
                .px(px(4.0))
                .rounded(px(8.0))
                .bg(color(palette.warn))
                .text_color(color(0xffffffff))
                .text_size(px(10.0))
                .font_weight(FontWeight::SEMIBOLD)
                .line_height(px(16.0))
                .flex()
                .justify_center()
                .child(if view.waiting > 9 { "9+".to_string() } else { view.waiting.to_string() })
        });
        let item = div()
            .id(("rail", index))
            .group(group.clone())
            .relative()
            .w(px(60.0))
            .py(px(7.0))
            .flex()
            .flex_col()
            .items_center()
            .gap(px(3.0))
            .rounded(px(10.0))
            .cursor_pointer()
            .text_size(px(11.0))
            .font_weight(if selected { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
            .text_color(color(tint))
            .when(selected, |item| item.bg(color(palette.accent_soft)))
            .when(!selected, |item| item.hover(|item| item.bg(color(palette.hover)).text_color(color(palette.text))))
            .child(icon(tab.icon, 18.0, tint).when(!selected, |icon| icon.group_hover(group, |icon| icon.text_color(color(palette.text)))))
            .child(label)
            .children(badge)
            .on_click(cx.listener(move |shell, _, window, cx| shell.open_rail(index, window, cx)));
        column = column.child(item);
    }
    column = column.child(div().flex_1());
    if let Some(tone) = view.quota {
        column = column.child(measure(div().flex_none(), Float::Quota, &view.measured, quota_button(tone, palette, cx)));
    }
    column
        .child(measure(div().flex_none(), Float::Theme, &view.measured, theme_button(view, cx)))
        .child(measure(div().flex_none(), Float::Status, &view.measured, status_button(view, cx)))
        .child(measure(div().flex_none(), Float::Settings, &view.measured, settings_button(view, cx)))
}

/// 导航栏底部的主题快捷切换按钮：悬停或点击弹出 8 套主题卡片浮层，一键即时换肤。
fn theme_button(view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let open = view.theme_open;
    let tint = if open { palette.accent } else { palette.text_2 };
    let glyph = icon("palette", 18.0, tint).when(!open, |icon| {
        icon.group_hover("theme", |icon| icon.text_color(color(palette.text)))
    });
    rail_button("theme", palette, open)
        .child(glyph)
        .on_hover(cx.listener(|shell, hovered: &bool, window, cx| shell.hover_float(Float::Theme, *hovered, window, cx)))
        .on_click(cx.listener(|shell, _, window, cx| shell.toggle_theme(window, cx)))
}

/// 导航栏底部的用量：一个仪表盘图标，颜色跟着最紧张的窗口走；停一下或点一下弹出各模型明细。
fn quota_button(tone: quota::Tone, palette: Palette, cx: &mut Context<Shell>) -> Stateful<Div> {
    let (tint, hover) = match tone {
        quota::Tone::Ok => (palette.text_2, Some(palette.text)),
        quota::Tone::Warn => (palette.warn, None),
        quota::Tone::Danger => (palette.danger, None),
    };
    let glyph = icon("gauge", 18.0, tint)
        .when_some(hover, |icon, hover| icon.group_hover("quota", |icon| icon.text_color(color(hover))));
    rail_button("quota", palette, false)
        .child(glyph)
        .on_hover(cx.listener(|shell, hovered: &bool, window, cx| shell.hover_float(Float::Quota, *hovered, window, cx)))
        .on_click(cx.listener(|shell, _, window, cx| shell.toggle_quota(window, cx)))
}

fn search(view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let current = nav::search_active(view.path);
    let compact = view.width < ICON_SEARCH_BELOW;
    let (bg, border, tint) = if current {
        (palette.accent_soft, with_alpha(palette.accent, 0x52), palette.accent)
    } else {
        (palette.surface, palette.border, palette.text_3)
    };
    let text = match view.language {
        Language::Zh => "搜索、跳转、执行命令…",
        Language::En => "Search or run a command…",
    };
    let trigger = div()
        .id("search")
        .group("search")
        .flex_none()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(8.0))
        .h(px(30.0))
        .rounded(px(8.0))
        .border_1()
        .border_color(color(border))
        .bg(color(bg))
        .text_color(color(tint))
        .text_size(px(12.0))
        .cursor_pointer()
        .when(!current, |trigger| {
            trigger.hover(|trigger| trigger.border_color(color(palette.border_strong)).text_color(color(palette.text_2)))
        })
        .child(icon("search", 15.0, tint).when(!current, |icon| {
            icon.group_hover("search", |icon| icon.text_color(color(palette.text_2)))
        }))
        .on_click(cx.listener(|shell, _, window, cx| shell.open_palette(window, cx)));
    let trigger = if compact {
        trigger.w(px(30.0)).justify_center()
    } else {
        trigger
            .w(px(240.0))
            .pl(px(10.0))
            .pr(px(6.0))
            .child(div().flex_1().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(text))
            .child(kbd("⌘K", palette))
    };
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
        .bg(color(palette.surface_3))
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
    let tint = if current { palette.accent } else { palette.text_2 };
    let button = rail_button("status", palette, current)
        .relative()
        .child(icon("activity", 18.0, tint).when(!current, |icon| icon.group_hover("status", |icon| icon.text_color(color(palette.text)))))
        .child(
            div()
                .absolute()
                .top(px(7.0))
                .right(px(8.0))
                .size(px(8.0))
                .rounded_full()
                .border_2()
                .border_color(color(palette.chrome))
                .bg(color(dot)),
        )
        .on_click(cx.listener(|shell, _, window, cx| shell.navigate(nav::STATUS_TARGET, window, cx)));
    hoverable(button, Float::Status, cx)
}

/// 导航栏底部的方形图标按钮：36 见方，`current` 时是强调色。
fn rail_button(id: &'static str, palette: Palette, current: bool) -> Stateful<Div> {
    div()
        .id(id)
        .group(id)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(36.0))
        .rounded(px(10.0))
        .cursor_pointer()
        .when(current, |button| button.bg(color(palette.accent_soft)))
        .when(!current, |button| {
            button.hover(|button| button.bg(color(palette.hover))).active(|button| button.bg(color(palette.pressed)))
        })
}

/// `.icon-btn`：28 见方，悬停换底色，按下再深一点；`current` 时是强调色（设置页）。
fn icon_button(id: &'static str, palette: Palette, current: bool) -> Stateful<Div> {
    let tint = if current { palette.accent } else { palette.text_2 };
    div()
        .id(id)
        .group(id)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(28.0))
        .rounded(px(8.0))
        .cursor_pointer()
        .text_color(color(tint))
        .when(current, |button| button.bg(color(palette.accent_soft)))
        .when(!current, |button| {
            button
                .hover(|button| button.bg(color(palette.hover)).text_color(color(palette.text)))
                .active(|button| button.bg(color(palette.pressed)))
        })
}

fn refresh_button(view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let glyph = icon("refresh", 16.0, palette.text_2).group_hover("refresh", |icon| icon.text_color(color(palette.text)));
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
    let tint = if current { palette.accent } else { palette.text_2 };
    let glyph = icon("settings", 18.0, tint).when(!current, |icon| {
        icon.group_hover("settings", |icon| icon.text_color(color(palette.text)))
    });
    let button = rail_button("settings", palette, current)
        .child(glyph)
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
    use super::{with_alpha, Language};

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
