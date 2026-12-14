//! TODO 页用的通用控件：分段切换、下拉、横幅、按钮的禁用外观。尺寸和颜色照网页
//! `components/{segmented,select,banner,button}.css`。

use gpui_kit::prelude::*;
use gpui_kit::*;

use crate::deck::ui::{alpha, color, icon};
use crate::theme::Palette;

/// 横幅的语气（`<Banner tone>`）。
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Info,
    Warn,
    Danger,
}

pub fn banner(tone: Tone, text: impl Into<SharedString>, action: Option<AnyElement>, palette: Palette) -> Div {
    let (tint, soft) = match tone {
        Tone::Info => (palette.accent, palette.accent_soft),
        Tone::Warn => (palette.warn, palette.warn_soft),
        Tone::Danger => (palette.danger, palette.danger_soft),
    };
    div()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(8.0))
        .min_h(px(36.0))
        .px(px(12.0))
        .py(px(4.0))
        .rounded(px(10.0))
        .border_1()
        .border_color(color(alpha(tint, 0x33)))
        .bg(color(soft))
        .text_size(px(12.0))
        .line_height(px(18.0))
        .text_color(color(palette.text))
        .child(icon("info", 14.0, tint))
        .child(div().flex_1().min_w_0().child(text.into()))
        .when_some(action, |banner, action| banner.child(action))
}

/// 分段切换（`.segmented`）：选中项是浅色/多巴胺下白底加描边，深色下 `surface-3`。
pub fn segmented<I: Clone + PartialEq + 'static>(
    id: &'static str,
    options: &[(I, String)],
    value: &I,
    palette: Palette,
    on_pick: impl Fn(I, &mut Window, &mut App) + Clone + 'static,
) -> Div {
    let mut row = div().flex_none().flex().flex_row().items_stretch().p(px(2.0)).gap(px(0.0)).rounded(px(10.0)).bg(color(palette.surface_2));
    for (index, (option, label)) in options.iter().enumerate() {
        let selected = option == value;
        let pick = option.clone();
        let on_pick = on_pick.clone();
        let mut item = div()
            .id(SharedString::from(format!("{id}-{index}")))
            .flex()
            .items_center()
            .justify_center()
            .h(px(28.0))
            .px(px(12.0))
            .rounded(px(8.0))
            .text_size(px(12.0))
            .font_weight(if selected { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
            .whitespace_nowrap()
            .cursor_pointer()
            .text_color(color(if selected { palette.accent } else { palette.text_2 }))
            .when(!selected, |item| item.hover(move |item| item.text_color(color(palette.text))))
            .on_click(move |_, window, cx| on_pick(pick.clone(), window, cx))
            .child(label.clone());
        if selected {
            item = if palette.raised {
                item.bg(color(palette.surface)).border_1().border_color(color(palette.border)).shadow(vec![BoxShadow {
                    color: hsla(0.0, 0.0, 0.0, 0.08),
                    offset: point(px(0.0), px(1.0)),
                    blur_radius: px(2.0),
                    spread_radius: px(0.0),
                    inset: false,
                }])
            } else {
                item.bg(color(palette.surface_3))
            };
        }
        row = row.child(item);
    }
    row
}

/// 下拉框的触发器（`.select-trigger`）：28 高，`surface-2` 底，右边一个下箭头。
pub fn select_trigger(id: impl Into<ElementId>, label: impl Into<SharedString>, open: bool, palette: Palette) -> Stateful<Div> {
    div()
        .id(id)
        .flex()
        .flex_row()
        .items_center()
        .justify_between()
        .gap(px(8.0))
        .w_full()
        .min_w(px(140.0))
        .h(px(28.0))
        .pl(px(12.0))
        .pr(px(8.0))
        .rounded(px(8.0))
        .border_1()
        .border_color(color(if open { palette.accent } else { 0x00000000 }))
        .bg(color(if open { palette.surface } else { palette.surface_2 }))
        .text_size(px(12.0))
        .text_color(color(palette.text))
        .cursor_pointer()
        .hover(move |trigger| trigger.border_color(color(if open { palette.accent } else { palette.border_strong })))
        .child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(label.into()))
        .child(icon("chevron-down", 14.0, palette.text_3))
}

/// 下拉的选项列表（`.select-pop`），挂在触发器下面；点外面由调用方关闭。
pub fn select_popup<I: Clone + PartialEq + 'static>(
    id: &'static str,
    options: &[(I, String)],
    value: &I,
    palette: Palette,
    on_pick: impl Fn(I, &mut Window, &mut App) + Clone + 'static,
    on_close: impl Fn(&mut Window, &mut App) + 'static,
    priority: usize,
) -> impl IntoElement {
    let mut list = div().id(SharedString::from(format!("{id}-list"))).flex().flex_col().max_h(px(320.0)).overflow_y_scroll().p(px(6.0)).gap(px(1.0));
    for (index, (option, label)) in options.iter().enumerate() {
        let selected = option == value;
        let pick = option.clone();
        let on_pick = on_pick.clone();
        list = list.child(
            div()
                .id(SharedString::from(format!("{id}-{index}")))
                .flex()
                .flex_row()
                .items_center()
                .gap(px(8.0))
                .h(px(28.0))
                .px(px(8.0))
                .rounded(px(6.0))
                .text_size(px(12.0))
                .text_color(color(palette.text))
                .cursor_pointer()
                .when(selected, |row| row.bg(color(palette.accent_soft)))
                .hover(move |row| row.bg(color(if selected { palette.accent_soft } else { palette.hover })))
                .on_click(move |_, window, cx| on_pick(pick.clone(), window, cx))
                .child(div().w(px(16.0)).flex_none().when(selected, |slot| slot.child(icon("check", 14.0, palette.accent))))
                .child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().child(label.clone())),
        );
    }
    deferred(
        anchored().offset(point(px(0.0), px(32.0))).snap_to_window_with_margin(px(8.0)).child(
            div()
                .id(SharedString::from(format!("{id}-pop")))
                .occlude()
                .min_w(px(160.0))
                .rounded(px(12.0))
                .border_1()
                .border_color(color(palette.border_strong))
                .bg(color(palette.surface))
                .shadow(vec![BoxShadow {
                    color: color(palette.shadow_pop).into(),
                    offset: point(px(0.0), px(10.0)),
                    blur_radius: px(30.0),
                    spread_radius: px(0.0),
                    inset: false,
                }])
                .on_mouse_down_out(move |_, window, cx| on_close(window, cx))
                .child(list),
        ),
    )
    .with_priority(priority)
}

/// 不能点时的按钮外观（`:disabled`）：淡一些，鼠标不变手形。
pub fn disabled(button: Stateful<Div>) -> Stateful<Div> {
    button.opacity(0.45).cursor_default().hover(|button| button)
}
