//! 顶栏的浮层：用量明细和按钮悬停提示。时间照网页（用量 200ms 开关，提示 400ms 出现、移开即收）。
//!
//! 浮层画在 GPUI 的覆盖层上，盖住内嵌网页。鼠标移到网页视图上时 GPUI 收不到离开事件，
//! 所以开着的时候定时问 AppKit 指针在哪里，不在控件和浮层上就收。

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use gpui_kit::*;

use crate::app::Shell;

const WATCH: Duration = Duration::from_millis(50);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Float {
    Quota,
    Theme,
    Search,
    Refresh,
    Settings,
    Status,
}

impl Float {
    /// 放在左侧导航栏里的控件：浮层开在它右边，不在下面。
    pub fn in_rail(self) -> bool {
        matches!(self, Self::Quota | Self::Theme | Self::Settings | Self::Status)
    }

    fn is_panel(self) -> bool {
        matches!(self, Self::Quota | Self::Theme)
    }

    fn open_delay(self) -> Duration {
        Duration::from_millis(if self.is_panel() { 200 } else { 400 })
    }

    fn close_delay(self) -> Duration {
        Duration::from_millis(if self.is_panel() { 200 } else { 0 })
    }
}

/// 上一帧量到的控件和浮层位置。
#[derive(Default)]
pub struct Measured {
    anchors: [Option<Bounds<Pixels>>; 6],
    pub popup: Option<Bounds<Pixels>>,
}

impl Measured {
    pub fn anchor(&self, float: Float) -> Option<Bounds<Pixels>> {
        self.anchors[float as usize]
    }

    pub fn set_anchor(&mut self, float: Float, bounds: Bounds<Pixels>) {
        self.anchors[float as usize] = Some(bounds);
    }

    fn over_button(&self, float: Float, position: Point<Pixels>) -> bool {
        self.anchor(float).is_some_and(|bounds| bounds.contains(&position))
    }

    fn over_control_or_popup(&self, float: Float, point: Point<Pixels>) -> bool {
        self.over_button(float, point) || self.popup.is_some_and(|bounds| bounds.contains(&point))
    }

    fn contains(&self, float: Float, point: Point<Pixels>) -> bool {
        if self.over_control_or_popup(float, point) {
            return true;
        }
        let (Some(button), Some(panel)) = (self.anchor(float), self.popup) else { return false };
        if !float.is_panel() {
            return false;
        }
        let horizontal = point.x >= button.right() && point.x <= panel.left() && point.y >= button.top() && point.y <= button.bottom();
        let vertical = point.y >= panel.bottom() && point.y <= button.top() && point.x >= button.left() && point.x <= button.right();
        horizontal || vertical
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OpenedBy {
    Hover(u64),
    Click,
}

#[derive(Default)]
pub struct Floats {
    open: Option<(Float, OpenedBy)>,
    /// 等着到点打开的浮层和它的编号；移开或换目标就作废。
    pending: Option<(Float, u64)>,
    ticket: u64,
    pub measured: Rc<RefCell<Measured>>,
}

impl Floats {
    pub fn open(&self) -> Option<Float> {
        self.open.map(|(float, _)| float)
    }

    /// 指针进了控件：返回要等待的编号；已经开着就不用等。
    fn request(&mut self, float: Float) -> Option<u64> {
        if self.open() == Some(float) || matches!(self.open, Some((_, OpenedBy::Click))) {
            self.pending = None;
            return None;
        }
        self.ticket += 1;
        self.pending = Some((float, self.ticket));
        Some(self.ticket)
    }

    fn leave(&mut self, float: Float) {
        if self.pending.is_some_and(|(pending, _)| pending == float) {
            self.pending = None;
        }
    }

    /// 到点了：编号还有效才打开。
    fn due(&mut self, ticket: u64) -> Option<Float> {
        let (float, current) = self.pending?;
        (current == ticket).then(|| {
            self.pending = None;
            float
        })
    }

    fn show(&mut self, float: Float, source: OpenedBy) {
        self.pending = None;
        self.open = Some((float, source));
        self.measured.borrow_mut().popup = None;
    }

    fn is_preview(&self, float: Float, ticket: u64) -> bool {
        self.open == Some((float, OpenedBy::Hover(ticket)))
    }

    fn toggle(&mut self, float: Float) {
        if self.open == Some((float, OpenedBy::Click)) {
            self.close();
        } else {
            self.show(float, OpenedBy::Click);
        }
    }

    fn hide_current(&mut self) {
        self.open = None;
        self.measured.borrow_mut().popup = None;
    }

    pub fn close(&mut self) {
        self.pending = None;
        self.hide_current();
    }

    pub fn close_if_open(&mut self, float: Float) -> bool {
        if self.open() != Some(float) {
            return false;
        }
        self.close();
        true
    }

    pub fn dismiss_outside(&mut self, float: Float, position: Point<Pixels>) -> bool {
        if self.measured.borrow().over_control_or_popup(float, position) {
            return false;
        }
        self.close_if_open(float)
    }
}

fn pointer(window: &Window) -> Option<Point<Pixels>> {
    crate::mac::pointer_in_window(window).map(|(x, y)| point(px(x), px(y)))
}

impl Shell {
    pub fn hover_float(&mut self, float: Float, hovered: bool, window: &mut Window, cx: &mut Context<Self>) {
        if !hovered {
            self.floats.leave(float);
            return;
        }
        let Some(ticket) = self.floats.request(float) else { return };
        cx.spawn_in(window, async move |this, cx| {
            cx.background_executor().timer(float.open_delay()).await;
            let _ = this.update_in(cx, |this, window, cx| {
                if let Some(float) = this.floats.due(ticket)
                    && window.is_window_active()
                    && pointer(window).is_none_or(|position| this.floats.measured.borrow().over_button(float, position))
                {
                    this.preview_float(float, ticket, window, cx);
                }
            });
        })
        .detach();
    }

    pub fn toggle_panel(&mut self, float: Float, cx: &mut Context<Self>) {
        self.floats.toggle(float);
        cx.notify();
    }

    fn preview_float(&mut self, float: Float, ticket: u64, window: &mut Window, cx: &mut Context<Self>) {
        self.floats.show(float, OpenedBy::Hover(ticket));
        cx.spawn_in(window, async move |this, cx| {
            let mut away = Duration::ZERO;
            loop {
                cx.background_executor().timer(WATCH).await;
                let watching = this.update_in(cx, |this, window, cx| {
                    if !this.floats.is_preview(float, ticket) {
                        return false;
                    }
                    let inside = pointer(window).is_none_or(|point| this.floats.measured.borrow().contains(float, point));
                    away = if inside { Duration::ZERO } else { away + WATCH };
                    if away > float.close_delay() {
                        this.floats.hide_current();
                        cx.notify();
                        return false;
                    }
                    true
                });
                if !matches!(watching, Ok(true)) {
                    return;
                }
            }
        })
        .detach();
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::{Float, Floats, Measured, OpenedBy};
    use gpui_kit::{Bounds, point, px, size};

    #[test]
    fn crossing_the_gap_from_a_rail_button_keeps_its_panel_open() {
        let mut measured = Measured::default();
        measured.set_anchor(Float::Theme, Bounds::new(point(px(18.0), px(400.0)), size(px(36.0), px(36.0))));
        measured.popup = Some(Bounds::new(point(px(78.0), px(36.0)), size(px(304.0), px(400.0))));
        assert!(measured.contains(Float::Theme, point(px(64.0), px(418.0))));
        assert!(!measured.contains(Float::Theme, point(px(64.0), px(380.0))));
    }

    #[test]
    fn outside_press_dismisses_panels_but_the_trigger_keeps_its_toggle() {
        for panel in [Float::Theme, Float::Quota] {
            let mut floats = Floats::default();
            floats.toggle(panel);
            floats.measured.borrow_mut().set_anchor(panel, Bounds::new(point(px(10.0), px(400.0)), size(px(164.0), px(36.0))));
            floats.measured.borrow_mut().popup = Some(Bounds::new(point(px(180.0), px(36.0)), size(px(304.0), px(400.0))));
            assert!(!floats.dismiss_outside(panel, point(px(80.0), px(418.0))));
            assert_eq!(floats.open(), Some(panel));
            assert!(floats.request(Float::Status).is_none());
            assert!(floats.dismiss_outside(panel, point(px(177.0), px(418.0))));
            assert_eq!(floats.open(), None);
            assert!(floats.measured.borrow().popup.is_none());
        }
    }

    #[test]
    fn theme_card_press_reaches_the_open_panel_once() {
        for source in [OpenedBy::Hover(1), OpenedBy::Click] {
            let mut floats = Floats::default();
            floats.show(Float::Theme, source);
            floats.measured.borrow_mut().popup = Some(Bounds::new(point(px(52.0), px(28.0)), size(px(384.0), px(644.0))));
            for position in [point(px(121.0), px(218.0)), point(px(369.0), px(556.0)), point(px(245.0), px(630.0))] {
                assert!(!floats.dismiss_outside(Float::Theme, position));
            }
            assert!(floats.close_if_open(Float::Theme));
            assert!(!floats.close_if_open(Float::Theme));
            assert!(floats.measured.borrow().popup.is_none());
            floats.toggle(Float::Quota);
            assert!(!floats.close_if_open(Float::Theme));
            assert_eq!(floats.open(), Some(Float::Quota));
        }
    }

    #[test]
    fn a_brief_hover_elsewhere_does_not_cancel_the_panel_watcher() {
        let mut floats = Floats::default();
        let current = floats.request(Float::Theme).unwrap();
        floats.show(Float::Theme, OpenedBy::Hover(current));
        floats.request(Float::Quota);
        floats.leave(Float::Quota);
        assert!(floats.is_preview(Float::Theme, current));
        floats.close();
        let reopened = floats.request(Float::Theme).unwrap();
        floats.show(Float::Theme, OpenedBy::Hover(reopened));
        assert!(!floats.is_preview(Float::Theme, current));
        assert!(floats.is_preview(Float::Theme, reopened));
    }

    #[test]
    fn first_click_keeps_a_preview_open_and_the_next_closes_it() {
        for panel in [Float::Theme, Float::Quota] {
            let mut floats = Floats::default();
            let ticket = floats.request(panel).unwrap();
            floats.show(panel, OpenedBy::Hover(ticket));
            let pending = floats.request(Float::Settings).unwrap();
            floats.toggle(panel);
            assert_eq!(floats.open(), Some(panel));
            assert!(!floats.is_preview(panel, ticket));
            assert_eq!(floats.due(pending), None);
            floats.toggle(panel);
            assert_eq!(floats.open(), None);
        }
    }

    #[test]
    fn timing_out_does_not_cancel_the_next_tooltip_but_dismissal_does() {
        let mut floats = Floats::default();
        floats.show(Float::Quota, OpenedBy::Hover(0));
        let next = floats.request(Float::Settings).unwrap();
        floats.hide_current();
        assert_eq!(floats.due(next), Some(Float::Settings));
        let cancelled = floats.request(Float::Theme).unwrap();
        floats.close();
        assert_eq!(floats.due(cancelled), None);
    }

    #[test]
    fn leaving_before_the_delay_cancels() {
        let mut floats = Floats::default();
        let ticket = floats.request(Float::Search).unwrap();
        floats.leave(Float::Search);
        assert_eq!(floats.due(ticket), None);
    }

    #[test]
    fn only_the_latest_target_opens() {
        let mut floats = Floats::default();
        let first = floats.request(Float::Search).unwrap();
        let second = floats.request(Float::Refresh).unwrap();
        assert_eq!(floats.due(first), None);
        assert_eq!(floats.due(second), Some(Float::Refresh));
        // 别的控件的离开事件不影响正在等的这个。
        let third = floats.request(Float::Quota).unwrap();
        floats.leave(Float::Refresh);
        assert_eq!(floats.due(third), Some(Float::Quota));
    }
}
