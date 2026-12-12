//! 浮层的样子：用量明细（网页 `QuotaGroups`、`panel.css`）和悬停提示（`tooltip.css`）。

use std::cell::RefCell;
use std::rc::Rc;

use gpui_kit::prelude::*;
use gpui_kit::*;

use super::float::{Float, Measured};
use super::quota::{self, Card, Tone};
use super::{Language, color, kbd};
use crate::app::Shell;
use crate::deck::ui::icon;
use crate::settings;
use crate::theme::{self, Palette, Resolved, ThemeChoice};

/// 浮层和控件之间的空隙，以及离窗口边的最小距离。
const GAP: f32 = 6.0;
const MARGIN: f32 = 8.0;
const QUOTA_WIDTH: f32 = 360.0;
const THEME_WIDTH: f32 = 236.0;

fn shadow(palette: Palette) -> Vec<BoxShadow> {
    vec![BoxShadow {
        color: color(palette.shadow_pop).into(),
        offset: point(px(0.0), px(10.0)),
        blur_radius: px(30.0),
        spread_radius: px(0.0),
        inset: false,
    }]
}

fn tooltip(label: impl Into<SharedString>, shortcut: Option<&'static str>, palette: Palette) -> Div {
    div()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(6.0))
        .px(px(8.0))
        .py(px(4.0))
        .rounded(px(6.0))
        .border_1()
        .border_color(color(palette.border_strong))
        .bg(color(palette.surface_3))
        .text_color(color(palette.text))
        .text_size(px(11.0))
        .whitespace_nowrap()
        .shadow(shadow(palette))
        .child(label.into())
        .children(shortcut.map(|shortcut| kbd(shortcut, palette)))
}

fn row() -> Div {
    div().flex().flex_row().items_center().gap(px(8.0)).min_h(px(32.0)).px(px(12.0)).min_w_0()
}

fn window_name(text: String, palette: Palette) -> Div {
    div()
        .flex_none()
        .w(px(93.5))
        .overflow_hidden()
        .whitespace_nowrap()
        .text_ellipsis()
        .text_size(px(11.0))
        .text_color(color(palette.text_2))
        .child(text)
}

fn group(card: &Card, now_ms: i64, language: Language, palette: Palette) -> Div {
    let muted = |text: String| div().flex_none().text_size(px(11.0)).text_color(color(palette.text_3)).child(text);
    let mut head = row().child(
        div().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().font_weight(FontWeight::SEMIBOLD).child(card.label.clone()),
    );
    if let Some(plan) = &card.plan {
        head = head.child(muted(plan.clone()));
    }
    if let Some(read_at) = card.read_at.filter(|_| card.stale) {
        head = head.child(muted(quota::stale_label(read_at, now_ms, language)));
    }
    let mut group = div().flex().flex_col().py(px(4.0)).child(head);
    for window in &card.details {
        let fill = match window.tone {
            Tone::Ok => palette.accent,
            Tone::Warn => palette.warn,
            Tone::Danger => palette.danger,
        };
        group = group.child(
            row()
                .child(window_name(quota::window_label(&window.name, language), palette))
                .child(
                    div().flex_1().min_w(px(40.0)).h(px(6.0)).overflow_hidden().rounded(px(3.0)).bg(color(palette.surface_3)).child(
                        div().h_full().w(relative((window.used / 100.0).clamp(0.0, 1.0) as f32)).rounded(px(3.0)).bg(color(fill)),
                    ),
                )
                .child(div().flex_none().w(px(38.4)).text_right().child(format!("{}%", window.used.round() as i64)))
                .child(muted(quota::reset_in(window.resets_at, now_ms, language).unwrap_or_default()).w(px(60.5)).text_right()),
        );
    }
    if let Some(totals) = card.tokens {
        for (name, total) in quota::token_spans(language).into_iter().zip(totals) {
            group = group.child(row().child(window_name(name.to_string(), palette)).child(
                div().flex_1().text_right().text_size(px(11.0)).whitespace_nowrap().child(quota::token_count(total)),
            ));
        }
    }
    if card.details.is_empty() && card.tokens.is_none() {
        group = group.child(row().child(window_name(quota::none_label(language).to_string(), palette)));
    }
    group
}

pub struct Overlay<'a> {
    pub float: Float,
    pub cards: &'a [Card],
    pub measured: Rc<RefCell<Measured>>,
    pub palette: Palette,
    pub theme_choice: ThemeChoice,
    pub language: Language,
    pub now_ms: i64,
    pub window_height: f32,
    /// 运行状态的说明（状态按钮的提示）。
    pub status_label: String,
}

fn swatch_orb(choice: ThemeChoice, border: u32) -> Div {
    let frame = div().flex_none().size(px(22.0)).rounded(px(7.0)).overflow_hidden().border_1().border_color(color(border)).flex().flex_row();
    match choice {
        ThemeChoice::System => {
            let light = theme::palette(Resolved::Light);
            let dark = theme::palette(Resolved::Dark);
            frame
                .child(div().flex_1().h_full().bg(color(light.bg)).flex().items_end().justify_end().p(px(2.0)).child(div().size(px(5.0)).rounded_full().bg(color(light.accent))))
                .child(div().flex_1().h_full().bg(color(dark.bg)).flex().items_start().justify_start().p(px(2.0)).child(div().size(px(5.0)).rounded_full().bg(color(dark.accent))))
        }
        other => {
            let p = theme::palette(theme::resolve(other, false));
            frame.bg(color(p.bg)).items_center().justify_center().child(
                div()
                    .size(px(10.0))
                    .rounded_full()
                    .bg(color(p.accent))
                    .border_1()
                    .border_color(color(p.surface)),
            )
        }
    }
}

fn theme_popup(current: ThemeChoice, language: Language, palette: Palette, window_height: f32, cx: &mut Context<Shell>) -> Stateful<Div> {
    let mut list = div()
        .id("theme-pop")
        .occlude()
        .w(px(THEME_WIDTH))
        .max_h(px(window_height - 80.0))
        .overflow_y_scroll()
        .flex()
        .flex_col()
        .gap(px(2.0))
        .p(px(6.0))
        .rounded(px(12.0))
        .border_1()
        .border_color(color(palette.border_strong))
        .bg(color(palette.surface))
        .text_color(color(palette.text))
        .text_size(px(12.0))
        .shadow(shadow(palette))
        .child(
            div()
                .px(px(8.0))
                .pt(px(4.0))
                .pb(px(4.0))
                .text_size(px(10.5))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(color(palette.text_3))
                .child(settings::t(language, "themeQuickSwitch", &[])),
        );
    for choice in ThemeChoice::ALL {
        let selected = choice == current;
        let title = settings::t(language, choice.label_key(), &[]);
        let sub = settings::t(language, choice.sub_key(), &[]);
        list = list.child(
            div()
                .id(SharedString::from(format!("rail-theme-{}", choice.as_str())))
                .flex()
                .flex_row()
                .items_center()
                .gap(px(10.0))
                .px(px(8.0))
                .py(px(6.0))
                .rounded(px(8.0))
                .cursor_pointer()
                .when(selected, |item| item.bg(color(palette.accent_soft)))
                .when(!selected, |item| item.hover(move |item| item.bg(color(palette.hover))))
                .child(swatch_orb(choice, if selected { palette.accent } else { palette.border_strong }))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(1.0))
                        .child(
                            div()
                                .text_size(px(12.0))
                                .font_weight(if selected { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                                .text_color(color(if selected { palette.accent } else { palette.text }))
                                .child(title),
                        )
                        .child(
                            div()
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .text_ellipsis()
                                .text_size(px(10.5))
                                .text_color(color(palette.text_3))
                                .child(sub),
                        ),
                )
                .children(selected.then(|| icon("check", 14.0, palette.accent)))
                .on_click(cx.listener(move |shell, _, _, cx| {
                    shell.select_theme(choice, true, cx);
                })),
        );
    }
    list
}

/// 开着的浮层；还没量到控件位置时不画。
pub fn render(view: Overlay<'_>, cx: &mut Context<Shell>) -> Option<AnyElement> {
    let palette = view.palette;
    let anchor = view.measured.borrow().anchor(view.float)?;
    let tip = |zh: &'static str, en: &'static str| if view.language == Language::En { en } else { zh };
    let (content, panel): (AnyElement, bool) = match view.float {
        Float::Quota => {
            if view.cards.is_empty() {
                return None;
            }
            let mut list = div()
                .id("quota-pop")
                .occlude()
                .w(px(QUOTA_WIDTH))
                .max_h(px(view.window_height - 80.0))
                .overflow_y_scroll()
                .flex()
                .flex_col()
                .p(px(4.0))
                .rounded(px(12.0))
                .border_1()
                .border_color(color(palette.border_strong))
                .bg(color(palette.surface))
                .text_color(color(palette.text))
                .text_size(px(12.0))
                .shadow(shadow(palette));
            for (index, card) in view.cards.iter().enumerate() {
                list = list.child(
                    group(card, view.now_ms, view.language, palette)
                        .flex_none()
                        .when(index > 0, |group| group.border_t_1().border_color(color(palette.border))),
                );
            }
            (list.into_any_element(), true)
        }
        Float::Theme => (theme_popup(view.theme_choice, view.language, palette, view.window_height, cx).into_any_element(), true),
        Float::Search => (tooltip(tip("搜索…", "Search…"), Some("⌘K"), palette).into_any_element(), false),
        Float::Refresh => (tooltip(tip("刷新", "Reload"), Some("⌘R"), palette).into_any_element(), false),
        Float::Settings => (tooltip(tip("设置", "Settings"), Some("⌘,"), palette).into_any_element(), false),
        Float::Status => (tooltip(view.status_label.clone(), None, palette).into_any_element(), false),
    };
    let measured = view.measured.clone();
    // 导航栏里的控件：浮层开在右边（面板顶端或底端对齐，提示竖直居中）；标题栏里的：提示在正下方居中。
    let position = if view.float.in_rail() {
        let x = anchor.right() + px(GAP);
        if view.float == Float::Theme {
            (point(x, anchor.bottom()), Anchor::BottomLeft)
        } else if panel {
            (point(x, anchor.top()), Anchor::TopLeft)
        } else {
            (point(x, anchor.center().y), Anchor::LeftCenter)
        }
    } else {
        (point(anchor.center().x, anchor.bottom() + px(GAP)), Anchor::TopCenter)
    };
    let wrapper = div()
        .on_children_prepainted(move |bounds, _, _| {
            if panel {
                measured.borrow_mut().popup = bounds.first().copied();
            }
        })
        .child(content);
    Some(
        deferred(
            anchored()
                .position(position.0)
                .anchor(position.1)
                .snap_to_window_with_margin(px(MARGIN))
                .child(wrapper),
        )
        .with_priority(2)
        .into_any_element(),
    )
}
