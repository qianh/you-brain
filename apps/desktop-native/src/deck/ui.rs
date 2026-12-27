//! 指挥台用的小控件，尺寸和颜色照 `apps/web/src/styles/components/` 里的 button、toggle、chip。

use gpui_kit::prelude::*;
use gpui_kit::*;

use crate::assets;
use crate::theme::Palette;

pub fn color(value: u32) -> Rgba {
    rgba(value)
}

/// 0xRRGGBBAA 换透明度。
pub fn alpha(value: u32, alpha: u8) -> u32 {
    (value & 0xffffff00) | alpha as u32
}

/// `#rrggbb` → 0xRRGGBBff；认不出返回 None。
pub fn hex(value: &str) -> Option<u32> {
    let digits = value.strip_prefix('#')?;
    (digits.len() == 6).then(|| u32::from_str_radix(digits, 16).ok()).flatten().map(|rgb| (rgb << 8) | 0xff)
}

pub fn icon(name: &str, size: f32, tint: u32) -> AnyElement {
    assets::render_icon(name, size, tint)
}

pub fn mono_icon(name: &str, size: f32, tint: u32) -> Svg {
    svg().path(assets::icon(name)).size(px(size)).flex_none().text_color(color(tint))
}

/// `.icon-btn`：26 见方（Alma mgIconBtn，`small` 时 24），悬停换底色和字色。
pub fn icon_button(id: impl Into<ElementId>, name: &str, palette: Palette, small: bool) -> Stateful<Div> {
    let id = id.into();
    let group: SharedString = format!("{id:?}").into();
    let size = if small { 24.0 } else { 26.0 };
    div()
        .id(id)
        .group(group.clone())
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(size))
        .rounded(px(if small { 6.0 } else { 7.0 }))
        .cursor_pointer()
        .hover(move |button| button.bg(color(palette.surface_2)))
        .active(move |button| button.bg(color(palette.surface_3)))
        .child(mono_icon(name, 15.0, palette.text_2).group_hover(group, move |icon| icon.text_color(color(palette.text))))
}

/// 列表行尾的小图标按钮（`.deck-tty7-rename` / `-delete` / `-group-new`）：平时 text-3，悬停换成 `hover_fg` 字色、`hover_bg` 底。
pub fn tool_button(id: impl Into<ElementId>, name: &str, palette: Palette, hover_fg: u32, hover_bg: u32) -> Stateful<Div> {
    let id = id.into();
    let group: SharedString = format!("{id:?}").into();
    div()
        .id(id)
        .group(group.clone())
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(24.0))
        .rounded(px(6.0))
        .cursor_pointer()
        .hover(move |button| button.bg(color(hover_bg)))
        .child(mono_icon(name, 14.0, palette.text_3).group_hover(group, move |icon| icon.text_color(color(hover_fg))))
}

/// 弹框的内容（`<Dialog>`）：标题、说明、正文、底部按钮。
pub struct DialogParts {
    pub title: SharedString,
    pub description: Option<SharedString>,
    pub body: Option<AnyElement>,
    pub footer: Div,
    /// `.dialog.lg`：560 宽，否则 440。
    pub wide: bool,
}

/// 盖住整个窗口（含顶栏）的遮罩加居中弹框（`.scrim` + `.dialog`）。点遮罩调 `dismiss`。
pub fn modal(
    id: impl Into<ElementId>,
    window: &Window,
    palette: Palette,
    parts: DialogParts,
    dismiss: impl Fn(&mut Window, &mut App) + 'static,
) -> impl IntoElement {
    let width = if parts.wide { 560.0 } else { 440.0 };
    modal_sized(id, window, palette, parts, width, dismiss)
}

/// 指定宽度的弹框（会议导入的 `.dialog` 宽 1000）。
pub fn modal_sized(
    id: impl Into<ElementId>,
    window: &Window,
    palette: Palette,
    parts: DialogParts,
    width: f32,
    dismiss: impl Fn(&mut Window, &mut App) + 'static,
) -> impl IntoElement {
    let size = window.viewport_size();
    let mut head = div().flex().flex_col().gap(px(8.0)).pt(px(20.0)).px(px(20.0)).child(
        div().text_size(px(14.0)).font_weight(FontWeight::SEMIBOLD).line_height(px(19.0)).text_color(color(palette.text)).child(parts.title),
    );
    if let Some(description) = parts.description {
        head = head.child(div().text_size(px(12.0)).line_height(px(18.6)).text_color(color(palette.text_2)).child(description));
    }
    let dialog = div()
        .id(id)
        .occlude()
        .w(px(width).min(size.width - px(32.0)))
        .max_h(size.height - px(48.0))
        .flex()
        .flex_col()
        .rounded(px(16.0))
        .border_1()
        .border_color(color(palette.border_strong))
        .bg(color(palette.surface))
        .text_color(color(palette.text))
        .text_size(px(12.0))
        .shadow(vec![BoxShadow {
            color: color(palette.shadow_pop).into(),
            offset: point(px(0.0), px(10.0)),
            blur_radius: px(30.0),
            spread_radius: px(0.0),
            inset: false,
        }])
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .child(head)
        .when_some(parts.body, |dialog, body| {
            dialog.child(div().id("dialog-body").flex_shrink(1.0).min_h_0().overflow_y_scroll().py(px(16.0)).px(px(20.0)).child(body))
        })
        .child(parts.footer.flex().flex_row().justify_end().gap(px(8.0)).mt(px(8.0)).px(px(20.0)).pb(px(20.0)));
    deferred(
        anchored().position(point(px(0.0), px(0.0))).child(
            div()
                .occlude()
                .w(size.width)
                .h(size.height)
                .flex()
                .items_center()
                .justify_center()
                .p(px(24.0))
                .bg(color(palette.scrim))
                .on_mouse_down(MouseButton::Left, move |_, window, cx| dismiss(window, cx))
                .child(dialog),
        ),
    )
    .with_priority(10)
}

/// `<Input label>` 的标签（`.field label`）。
pub fn field_label(text: impl Into<SharedString>, palette: Palette) -> Div {
    div().text_size(px(12.0)).font_weight(FontWeight::MEDIUM).text_color(color(palette.text_2)).child(text.into())
}

/// `.field-control` 外框：28 高、左右 12、surface-2 底，聚焦时描边换强调色、底换 surface。
pub fn field(focused: bool, error: bool, palette: Palette) -> Div {
    div()
        .h(px(28.0))
        .px(px(12.0))
        .flex()
        .flex_row()
        .items_center()
        .rounded(px(8.0))
        .border_1()
        .border_color(if error {
            color(palette.danger)
        } else if focused {
            color(palette.accent)
        } else {
            color(palette.border)
        })
        .bg(color(if focused { palette.surface } else { palette.surface_2 }))
        .text_size(px(12.0))
        .text_color(color(palette.text))
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Variant {
    /// 默认按钮：`surface-2` 底。
    Secondary,
    /// `ghost` / `quiet`：透明底，悬停才有底色。
    Ghost,
    Primary,
}

/// `.button`：`small` 是 24 高（`.sm` / `.small`），否则 28 高。
pub fn button(id: impl Into<ElementId>, label: impl Into<SharedString>, variant: Variant, small: bool, palette: Palette) -> Stateful<Div> {
    button_base(id, variant, small, palette).child(label.into())
}

fn button_base(id: impl Into<ElementId>, variant: Variant, small: bool, palette: Palette) -> Stateful<Div> {
    let (bg, fg, hover, pressed) = match variant {
        Variant::Secondary => (palette.surface_2, palette.text, palette.surface_3, palette.pressed),
        Variant::Ghost => (0x00000000, palette.text, palette.hover, palette.pressed),
        Variant::Primary => {
            let shade = |percent: u32| {
                let channel = |shift: u32| ((((palette.accent_solid >> shift) & 0xff) * percent / 100).min(0xff)) << shift;
                channel(24) | channel(16) | channel(8) | 0xff
            };
            (palette.accent_solid, palette.on_accent, shade(92), shade(84))
        }
    };
    div()
        .id(id)
        .flex_none()
        .flex()
        .flex_row()
        .items_center()
        .justify_center()
        .gap(px(6.0))
        .h(px(if small { 24.0 } else { 28.0 }))
        .px(px(if small { 10.0 } else { 12.0 }))
        .rounded(px(7.0))
        .bg(color(bg))
        .when(variant == Variant::Secondary, |button| button.border_1().border_color(color(palette.border)))
        .text_color(color(fg))
        .text_size(px(12.0))
        .font_weight(FontWeight::MEDIUM)
        .whitespace_nowrap()
        .cursor_pointer()
        .hover(move |button| button.bg(color(hover)))
        .active(move |button| button.bg(color(pressed)))
}

/// 带图标的按钮（图标在文字左边，网页 `<Button icon=…>`）。
pub fn button_with_icon(
    id: impl Into<ElementId>,
    icon_name: &str,
    label: impl Into<SharedString>,
    variant: Variant,
    small: bool,
    palette: Palette,
) -> Stateful<Div> {
    let tint = if variant == Variant::Primary { palette.on_accent } else { palette.text };
    let label: SharedString = label.into();
    button_base(id, variant, small, palette).child(icon(icon_name, 14.0, tint)).child(label)
}

/// `.toggle` 缩到 0.8（`.deck-tty7-active .toggle`）：36×20 → 28.8×16。
pub fn toggle(id: impl Into<ElementId>, on: bool, palette: Palette) -> Stateful<Div> {
    let scale = 0.8;
    let knob_bg = if on {
        palette.on_accent
    } else if palette.theme.is_dark() {
        palette.text
    } else {
        palette.surface
    };
    let knob = div()
        .absolute()
        .top(px(2.0 * scale))
        .left(px(if on { 18.0 } else { 2.0 } * scale))
        .size(px(16.0 * scale))
        .rounded_full()
        .bg(color(knob_bg))
        .shadow(vec![BoxShadow {
            color: hsla(0.0, 0.0, 0.0, 0.06),
            offset: point(px(0.0), px(1.0)),
            blur_radius: px(2.0),
            spread_radius: px(0.0),
            inset: false,
        }]);
    div()
        .id(id)
        .relative()
        .flex_none()
        .w(px(36.0 * scale))
        .h(px(20.0 * scale))
        .rounded_full()
        .bg(color(if on { palette.accent_solid } else { palette.surface_3 }))
        .cursor_pointer()
        .child(knob)
}

/// `.chip`：20 高的小胶囊（agent 名）。
pub fn chip(label: impl Into<SharedString>, palette: Palette) -> Div {
    div()
        .flex_none()
        .flex()
        .items_center()
        .h(px(20.0))
        .px(px(7.0))
        .border_1()
        .border_color(color(palette.border))
        .rounded(px(6.0))
        .bg(color(palette.surface_2))
        .text_color(color(palette.text_2))
        .text_size(px(10.0))
        .font_weight(FontWeight::MEDIUM)
        .whitespace_nowrap()
        .child(label.into())
}

#[cfg(test)]
mod tests {
    use super::{alpha, hex};

    #[test]
    fn parses_group_colors() {
        assert_eq!(hex("#e5534b"), Some(0xe5534bff));
        assert_eq!(hex("e5534b"), None);
        assert_eq!(hex("#fff"), None);
        assert_eq!(alpha(0xe5534bff, 0x24), 0xe5534b24);
    }
}
