//! 原生顶栏，照网页顶栏原样画：红绿灯同一行，左边品牌和用量条，中间分段导航，
//! 右边搜索框、状态胶囊、刷新、设置。尺寸和颜色对照 `apps/web/src/styles/shell.css`、
//! `components/{segmented,button,status-capsule,kbd}.css` 和 `tokens.css`。

pub mod capsule;
pub mod float;
pub mod popups;
pub mod quota;
pub mod slide;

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

/// 红绿灯和顶栏同一行时网页顶栏的高度（`html.shell-overlay { --h-topbar: 56px }`）。
pub const HEIGHT: f32 = 56.0;
/// 红绿灯位置。2026-12-08 实测（辅助功能读按钮坐标）：现有 U-Brain 的按钮左上角在窗口内
/// (17, 21)、按钮 12×14；这里 (16, 20) 量出来正好是 (17, 21)。
pub const TRAFFIC_LIGHTS: (f32, f32) = (16.0, 20.0);
/// 红绿灯组和品牌之间的留白（`.shell-overlay .topbar { padding-left: 100px }`）。
const PAD_LEFT: f32 = 100.0;
const PAD_RIGHT: f32 = 20.0;
const GAP: f32 = 12.0;
/// 网页在这些宽度以下收起部分内容（`shell.css` 的媒体查询）。
const HIDE_QUOTA_BELOW: f32 = 1100.0;
const SELECTED_LABEL_ONLY_BELOW: f32 = 880.0;
const ICON_SEARCH_BELOW: f32 = 760.0;

/// 这一帧顶栏要显示的东西，由 `Shell` 组装。
pub struct View<'a> {
    pub palette: Palette,
    pub width: f32,
    pub path: &'a str,
    pub language: Language,
    /// 指挥台里选中的其他设备名；选的是本机时为 `None`。
    pub device: Option<&'a str>,
    pub quota: Option<&'a quota::Card>,
    pub capsule: capsule::Kind,
    pub capsule_label: String,
    pub refreshing: bool,
    /// 网页内容滚下去了（超过 4px）时顶栏画下边线。
    pub scrolled: bool,
    /// 分段导航选中底块画在哪里。
    pub thumb: Option<slide::Span>,
    /// 画完把各分段的位置写进来，下一帧底块按它摆。
    pub tab_spans: Rc<RefCell<Vec<slide::Span>>>,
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

/// 顶栏里能点的控件：按下时告诉外壳这次不是在拖窗口。
fn control(element: Stateful<Div>, cx: &mut Context<Shell>) -> Stateful<Div> {
    element.on_mouse_down(MouseButton::Left, cx.listener(|shell, _, _, _| shell.press_on_control()))
}

pub fn render(view: View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    div()
        .id("topbar")
        .flex_none()
        .h(px(HEIGHT))
        .w_full()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(GAP))
        .pl(px(PAD_LEFT))
        .pr(px(PAD_RIGHT))
        .bg(color(palette.bg))
        .border_b_1()
        .border_color(color(if view.scrolled { palette.border } else { 0x00000000 }))
        // 空白处拖动窗口、双击缩放，和网页顶栏的 `data-tauri-drag-region` 一样。
        .on_mouse_down(MouseButton::Left, cx.listener(|shell, event: &MouseDownEvent, window, _| {
            shell.press_on_bar(event, window);
        }))
        .on_mouse_up(MouseButton::Left, cx.listener(|shell, _, _, _| shell.release_bar()))
        .on_mouse_move(cx.listener(|shell, event: &MouseMoveEvent, window, _| shell.drag_bar(event, window)))
        .child(left(&view, cx))
        .child(center(&view, cx))
        .child(right(&view, cx))
}

/// 左右两栏等宽，导航正好在窗口正中（网页 `grid-template-columns: 1fr max-content 1fr`）。
fn side() -> Div {
    div().flex_1().flex_basis(px(0.0)).min_w_0().flex().flex_row().items_center()
}

fn left(view: &View<'_>, cx: &mut Context<Shell>) -> Div {
    let palette = view.palette;
    let brand = div()
        .id("brand")
        .flex_none()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(8.0))
        .cursor_pointer()
        .text_size(px(13.0))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(color(palette.text))
        .child(img(assets::BRAND).size(px(20.0)).flex_none())
        .when(view.width >= ICON_SEARCH_BELOW, |brand| brand.child("U-Brain"))
        .on_click(cx.listener(|shell, _, window, cx| shell.navigate(nav::BRAND_TARGET, window, cx)));
    let mut row = side().gap(px(GAP)).child(control(brand, cx));
    if view.width >= HIDE_QUOTA_BELOW {
        if let Some(card) = view.quota {
            let item = quota_item(card, palette, cx);
            row = row.child(measure(div().min_w_0().flex(), Float::Quota, &view.measured, item));
        }
    }
    row
}

fn quota_item(card: &quota::Card, palette: Palette, cx: &mut Context<Shell>) -> Stateful<Div> {
    let mut item = div()
        .id("quota")
        .min_w_0()
        .overflow_hidden()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(6.0))
        .h(px(24.0))
        .px(px(8.0))
        .rounded(px(8.0))
        .bg(color(palette.surface_2))
        .text_size(px(11.0))
        .whitespace_nowrap()
        .font_features(FontFeatures(std::sync::Arc::new(vec![("tnum".into(), 1)])))
        .when(card.stale, |item| item.opacity(0.6))
        // 指针停在上面时不轮播（网页 `held`），停一下弹出明细。
        .on_hover(cx.listener(|shell, hovered: &bool, window, cx| {
            shell.hold_quota(*hovered);
            shell.hover_float(Float::Quota, *hovered, window, cx);
        }))
        .on_click(cx.listener(|shell, _, window, cx| shell.toggle_quota(window, cx)))
        .child(
            div()
                .flex_none()
                .text_color(color(palette.text_2))
                .font_weight(FontWeight::MEDIUM)
                .child(card.label.clone()),
        );
    for (text, tone) in &card.windows {
        let tint = match tone {
            quota::Tone::Ok => palette.text,
            quota::Tone::Warn => palette.warn,
            quota::Tone::Danger => palette.danger,
        };
        item = item.child(div().flex_none().text_color(color(tint)).child(text.clone()));
    }
    control(item, cx)
}

fn center(view: &View<'_>, cx: &mut Context<Shell>) -> Div {
    let palette = view.palette;
    let active = nav::active_tab(view.path);
    let spans = view.tab_spans.clone();
    let mut tabs = div()
        .relative()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(2.0))
        .p(px(2.0))
        .rounded(px(10.0))
        .bg(color(palette.surface_2))
        // 第 0 个子元素是选中底块，后面才是各分段。
        .on_children_prepainted(move |bounds, window, _| {
            let Some(first) = bounds.get(1).map(|bounds| bounds.left()) else { return };
            let next: Vec<slide::Span> =
                bounds.iter().skip(1).map(|bounds| (f32::from(bounds.left() - first) + 2.0, f32::from(bounds.size.width))).collect();
            if *spans.borrow() != next {
                *spans.borrow_mut() = next;
                window.request_animation_frame();
            }
        })
        .child(match view.thumb {
            Some((x, width)) => thumb(div().absolute().top(px(2.0)).left(px(x)).w(px(width)).h(px(28.0)).rounded(px(8.0)), palette),
            None => div().absolute().size(px(0.0)),
        });
    for (index, tab) in nav::TABS.iter().enumerate() {
        let selected = active == Some(index);
        let mut label = match view.language {
            Language::Zh => tab.label_zh.to_string(),
            Language::En => tab.label_en.to_string(),
        };
        if index == 1 {
            if let Some(device) = view.device {
                label = format!("{label} · {device}");
            }
        }
        let show_label = selected || view.width >= SELECTED_LABEL_ONLY_BELOW;
        let group: SharedString = format!("nav-{index}").into();
        let button = div()
            .id(("nav", index))
            .group(group.clone())
            .flex()
            .flex_row()
            .items_center()
            .justify_center()
            .gap(px(6.0))
            .h(px(28.0))
            .px(px(10.0))
            .rounded(px(8.0))
            .border_1()
            .border_color(transparent_black())
            .cursor_pointer()
            .text_size(px(12.0))
            .font_weight(FontWeight::MEDIUM)
            .whitespace_nowrap()
            .text_color(color(if selected { palette.text } else { palette.text_2 }))
            .hover(|button| button.text_color(color(palette.text)))
            .child(
                icon(tab.icon, 14.0, if selected { palette.text } else { palette.text_2 })
                    .group_hover(group, |icon| icon.text_color(color(palette.text))),
            )
            .when(show_label, |button| button.child(label))
            .on_click(cx.listener(move |shell, _, window, cx| shell.open_tab(index, window, cx)));
        tabs = tabs.child(control(button, cx));
    }
    div().flex_none().flex().justify_center().min_w_0().child(tabs)
}

/// 分段控件选中项的底（`.segmented-thumb`）。
fn thumb(thumb: Div, palette: Palette) -> Div {
    if palette.raised {
        thumb.bg(color(palette.surface)).border_1().border_color(color(palette.border)).shadow(vec![BoxShadow {
            color: hsla(0.0, 0.0, 0.0, 0.06),
            offset: point(px(0.0), px(1.0)),
            blur_radius: px(2.0),
            spread_radius: px(0.0),
            inset: false,
        }])
    } else {
        thumb.bg(color(palette.surface_3))
    }
}

fn right(view: &View<'_>, cx: &mut Context<Shell>) -> Div {
    side()
        .justify_end()
        .gap(px(8.0))
        .child(measure(div().flex_none(), Float::Search, &view.measured, search(view, cx)))
        .child(status_capsule(view, cx))
        .child(measure(div().flex_none(), Float::Refresh, &view.measured, refresh_button(view, cx)))
        .child(measure(div().flex_none(), Float::Settings, &view.measured, settings_button(view, cx)))
}

fn search(view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let current = nav::search_active(view.path);
    let compact = view.width < ICON_SEARCH_BELOW;
    let (bg, border, tint) = if current {
        (palette.accent_soft, with_alpha(palette.accent, 0x52), palette.accent)
    } else {
        (palette.surface_2, 0x00000000, palette.text_3)
    };
    let text = match view.language {
        Language::Zh => "搜索会话…",
        Language::En => "Search sessions…",
    };
    let trigger = div()
        .id("search")
        .group("search")
        .flex_none()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(8.0))
        .h(px(28.0))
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
        .child(icon("search", 16.0, tint).when(!current, |icon| {
            icon.group_hover("search", |icon| icon.text_color(color(palette.text_2)))
        }))
        .on_click(cx.listener(|shell, _, window, cx| shell.open_palette(window, cx)));
    let trigger = if compact {
        trigger.w(px(28.0)).justify_center()
    } else {
        trigger
            .w(px(168.0))
            .pl(px(10.0))
            .pr(px(8.0))
            .child(div().flex_1().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(text))
            .child(kbd("⌘K", palette))
    };
    control(hoverable(trigger, Float::Search, cx), cx)
}

fn kbd(text: &'static str, palette: Palette) -> Div {
    div()
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .h(px(18.0))
        .px(px(5.0))
        .border_1()
        .border_color(color(palette.border_strong))
        .rounded(px(4.0))
        .bg(color(palette.surface_2))
        .text_color(color(palette.text_2))
        .font_family("Menlo")
        .text_size(px(10.0))
        .font_weight(FontWeight::MEDIUM)
        .child(text)
}

fn status_capsule(view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let dot = match view.capsule {
        capsule::Kind::Ok => palette.success,
        capsule::Kind::Warn => palette.warn,
        capsule::Kind::RefineError | capsule::Kind::SyncError => palette.danger,
        capsule::Kind::Offline => palette.text_3,
    };
    let pill = div()
        .id("capsule")
        .flex_none()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(6.0))
        .h(px(22.0))
        .px(px(8.0))
        .border_1()
        .border_color(color(palette.border))
        .rounded_full()
        .bg(color(palette.surface_2))
        .text_color(color(palette.text_2))
        .text_size(px(10.0))
        .font_weight(FontWeight::MEDIUM)
        .whitespace_nowrap()
        .cursor_pointer()
        .hover(|pill| pill.bg(color(palette.surface_3)).text_color(color(palette.text)))
        .child(div().flex_none().size(px(6.0)).rounded_full().bg(color(dot)))
        .child(view.capsule_label.clone())
        .on_click(cx.listener(|shell, _, window, cx| shell.navigate(nav::STATUS_TARGET, window, cx)));
    control(pill, cx)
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
    let glyph = icon("settings", 16.0, tint).when(!current, |icon| {
        icon.group_hover("settings", |icon| icon.text_color(color(palette.text)))
    });
    let button = icon_button("settings", palette, current)
        .child(glyph)
        .on_click(cx.listener(|shell, _, window, cx| shell.navigate(nav::SETTINGS_TARGET, window, cx)));
    control(hoverable(button, Float::Settings, cx), cx)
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
