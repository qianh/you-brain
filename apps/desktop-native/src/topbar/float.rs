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

    fn contains(&self, float: Float, point: Point<Pixels>) -> bool {
        [self.anchor(float), self.popup].into_iter().flatten().any(|bounds| bounds.contains(&point))
    }
}

#[derive(Default)]
pub struct Floats {
    open: Option<Float>,
    /// 等着到点打开的浮层和它的编号；移开或换目标就作废。
    pending: Option<(Float, u64)>,
    ticket: u64,
    pub measured: Rc<RefCell<Measured>>,
}

impl Floats {
    pub fn open(&self) -> Option<Float> {
        self.open
    }

    /// 指针进了控件：返回要等待的编号；已经开着就不用等。
    fn request(&mut self, float: Float) -> Option<u64> {
        if self.open == Some(float) {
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

    pub fn close(&mut self) {
        self.open = None;
        self.pending = None;
        self.ticket += 1;
        self.measured.borrow_mut().popup = None;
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
                if let Some(float) = this.floats.due(ticket) {
                    this.show_float(float, window, cx);
                }
            });
        })
        .detach();
    }

    /// 点用量条：开着就收，收着就开（标题栏上 macOS 有时吞掉悬停）。
    pub fn toggle_quota(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.floats.open == Some(Float::Quota) {
            self.floats.close();
            cx.notify();
        } else {
            self.floats.close();
            self.show_float(Float::Quota, window, cx);
        }
    }

    /// 点主题按钮：开着就收，收着就开。
    pub fn toggle_theme(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.floats.open == Some(Float::Theme) {
            self.floats.close();
            cx.notify();
        } else {
            self.floats.close();
            self.show_float(Float::Theme, window, cx);
        }
    }

    fn show_float(&mut self, float: Float, window: &mut Window, cx: &mut Context<Self>) {
        self.floats.open = Some(float);
        self.floats.measured.borrow_mut().popup = None;
        self.floats.ticket += 1;
        let ticket = self.floats.ticket;
        cx.spawn_in(window, async move |this, cx| {
            let mut away = Duration::ZERO;
            loop {
                cx.background_executor().timer(WATCH).await;
                let watching = this.update_in(cx, |this, window, cx| {
                    if this.floats.open != Some(float) {
                        return false;
                    }
                    let inside = pointer(window).is_none_or(|point| this.floats.measured.borrow().contains(float, point));
                    away = if inside { Duration::ZERO } else { away + WATCH };
                    if away > float.close_delay() {
                        this.floats.close();
                        cx.notify();
                        return false;
                    }
                    true
                });
                if !matches!(watching, Ok(true)) || this.update(cx, |this, _| this.floats.ticket != ticket).unwrap_or(true) {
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
    use super::{Float, Floats};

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
