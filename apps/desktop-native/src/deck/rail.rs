use super::{Deck, Page, color};
use crate::app::Shell;
use crate::nav;
use crate::theme::Palette;
use crate::topbar::HEIGHT;
use gpui_kit::prelude::*;
use gpui_kit::*;

const WIDTH: f32 = 56.0;
const PEEK: f32 = 10.0;
pub(crate) const TOP_PREF: &str = "you-brain.deck.rail-top";

pub(crate) fn visible(path: &str, dev_terminal: bool) -> bool {
    !dev_terminal && !nav::is_deck(path)
}

fn stored_top(value: Option<&str>) -> f32 {
    value.and_then(|raw| raw.parse::<f32>().ok()).filter(|ratio| *ratio > 0.0 && *ratio < 1.0).unwrap_or(0.5)
}

#[derive(Default)]
pub(crate) struct State {
    pub web_current: Option<Page>,
    pub web_focus: Option<Page>,
    ratio: Option<f32>,
    moved_to: Option<f32>,
    hovered: bool,
    drag_offset: Option<f32>,
}

fn panel_top(ratio: f32, available: f32, height: f32) -> f32 {
    (ratio * available - height / 2.0).clamp(8.0, (available - height - 8.0).max(8.0))
}

impl State {
    pub fn dismiss(&mut self) {
        self.hovered = false;
        self.drag_offset = None;
        self.moved_to = None;
        self.web_focus = None;
    }

    fn release(&mut self, hovered: bool) -> Option<f32> {
        self.drag_offset = None;
        self.hovered = hovered;
        let ratio = self.moved_to.take()?;
        if self.ratio == Some(ratio) { return None; }
        self.ratio = Some(ratio);
        Some(ratio)
    }

    pub fn render(&self, palette: Palette, viewport: Size<Pixels>, deck: &Entity<Deck>, deck_web: bool, cx: &mut Context<Shell>) -> Option<Div> {
        let deck = deck.read(cx);
        if !deck.prefs_loaded { return None; }
        let pages = deck.enabled_pages();
        let active = if deck_web { self.web_current.unwrap_or(deck.page) } else { deck.page };
        let active = if pages.contains(&active) { active } else { Page::Missions };
        let focused = self.web_focus.filter(|page| pages.contains(page));
        let ratio = self.moved_to.or(self.ratio).unwrap_or_else(|| stored_top(deck.pref(TOP_PREF)));
        let available = (f32::from(viewport.height) - HEIGHT).max(1.0);
        let height = 24.0 + 28.0 * pages.len() as f32;
        let top = HEIGHT + panel_top(ratio, available, height);
        let open = self.hovered || self.drag_offset.is_some() || focused.is_some();
        let mut panel = div().id("deck-rail").absolute().left_0().top(px(top)).occlude()
            .w(px(if open { WIDTH } else { PEEK })).h(px(height)).flex().flex_col().items_center()
            .rounded_r(px(if open { 10.0 } else { 5.0 })).border_1().border_l_0()
            .border_color(color(palette.border_strong)).bg(color(palette.surface))
            .on_hover(cx.listener(|shell, hovered: &bool, _, cx| {
                shell.deck_rail.hovered = *hovered;
                cx.notify();
            }));
        if open {
            let grip = div().w(px(46.0)).h(px(12.0)).flex().items_center().justify_center().gap(px(3.0))
                .cursor(CursorStyle::OpenHand)
                .children((0..3).map(|_| div().size(px(3.0)).rounded_full().bg(color(palette.text_3))))
                .on_mouse_down(MouseButton::Left, cx.listener(move |shell, event: &MouseDownEvent, _, cx| {
                    shell.deck_rail.drag_offset = Some(f32::from(event.position.y) - top - height / 2.0);
                    cx.notify();
                }));
            panel = panel.py(px(5.0)).gap(px(2.0)).child(grip);
            for page in pages {
                let selected = active == page;
                panel = panel.child(div().id(("deck-shortcut", page as usize)).w(px(46.0)).h(px(26.0))
                    .flex().items_center().justify_center().rounded(px(7.0)).cursor_pointer().text_size(px(12.0))
                    .text_color(color(if selected { palette.accent } else { palette.text_2 }))
                    .when(selected, |item| item.bg(color(palette.accent_soft)))
                    .when(focused == Some(page), |item| item.border_1().border_color(color(palette.accent)))
                    .hover(move |item| item.bg(color(palette.hover)))
                    .child(if page == Page::Missions {
                        if deck.language == crate::topbar::Language::Zh { "任务" } else { "Tasks" }
                    } else { page.label(deck.language) })
                    .on_click(cx.listener(move |shell, _, window, cx| {
                        shell.navigate(&format!("/deck?view={}", page.id()), window, cx);
                    })));
            }
        } else {
            panel = panel.justify_center().child(div().w(px(3.0)).h(px(24.0)).rounded_full().bg(color(palette.accent)));
        }
        let capture = self.drag_offset.map(|offset| {
            let bounds = Bounds::new(point(px(0.0), px(top)), size(px(WIDTH), px(height)));
            let release = move |shell: &mut Shell, position, cx: &mut Context<Shell>| {
                if let Some(ratio) = shell.deck_rail.release(bounds.contains(&position)) {
                    shell.save_appearance(TOP_PREF, &format!("{ratio:.4}"), cx);
                }
                cx.notify();
            };
            let on_up = move |shell: &mut Shell, event: &MouseUpEvent, _: &mut Window, cx: &mut Context<Shell>| {
                release(shell, event.position, cx);
            };
            let layer = div().w(viewport.width).h(viewport.height).occlude().cursor(CursorStyle::ClosedHand)
                .on_mouse_move(cx.listener(move |shell, event: &MouseMoveEvent, _, cx| {
                    if event.pressed_button != Some(MouseButton::Left) {
                        return release(shell, event.position, cx);
                    }
                    let center = f32::from(event.position.y) - HEIGHT - offset;
                    shell.deck_rail.moved_to = Some((center / available).clamp(0.01, 0.99));
                    cx.notify();
                }))
                .on_mouse_up(MouseButton::Left, cx.listener(on_up))
                .on_mouse_up_out(MouseButton::Left, cx.listener(on_up));
            deferred(anchored().position(point(px(0.0), px(0.0))).child(layer)).with_priority(1)
        });
        Some(div().absolute().inset_0().child(panel).children(capture))
    }
}

#[cfg(test)]
mod tests {
    use super::{Page, State, panel_top, stored_top, visible};

    #[test]
    fn shortcuts_are_global_except_on_the_deck_and_standalone_terminal() {
        for path in ["/todos", "/today", "/topics", "/topics/history?id=1", "/knowledge", "/settings", "/search", "/status"] {
            assert!(visible(path, false), "{path}");
        }
        assert!(!visible("/deck", false));
        assert!(!visible("/deck?view=muse", false));
        assert!(!visible("/todos", true));
    }

    #[test]
    fn restores_the_shared_position_without_a_web_page() {
        assert_eq!(stored_top(Some("0.6123")), 0.6123);
        for value in [None, Some("0"), Some("1"), Some("-0.1"), Some("NaN"), Some("bad")] {
            assert_eq!(stored_top(value), 0.5);
        }
    }

    #[test]
    fn rail_stays_inside_the_sidebar_when_resized() {
        assert_eq!(panel_top(0.5, 800.0, 108.0), 346.0);
        assert_eq!(panel_top(0.01, 800.0, 108.0), 8.0);
        assert_eq!(panel_top(0.99, 800.0, 108.0), 684.0);
    }

    #[test]
    fn release_keeps_hover_and_persists_only_a_moved_rail() {
        let mut rail = State {
            web_focus: Some(Page::Muse),
            drag_offset: Some(-40.0), moved_to: Some(0.7), ..State::default()
        };
        assert_eq!(rail.release(true), Some(0.7));
        assert!(rail.hovered && rail.drag_offset.is_none());
        assert_eq!(rail.release(false), None);
        rail.drag_offset = Some(-40.0);
        rail.moved_to = Some(0.8);
        rail.dismiss();
        assert_eq!(rail.release(false), None);
        assert_eq!(rail.web_focus, None);
        assert_eq!(rail.ratio, Some(0.7));
    }
}
