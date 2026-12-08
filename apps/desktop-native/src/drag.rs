//! 用自绘的栏拖动窗口：空白处按下后移动超过几个像素才开始拖，双击按系统设置缩放或最小化。
//! 顶栏和整屏终端的标签栏共用。

use gpui_kit::*;

const DRAG_THRESHOLD: f32 = 3.0;

#[derive(Default)]
pub struct WindowDrag {
    from: Option<Point<Pixels>>,
    control_pressed: bool,
}

impl WindowDrag {
    /// 先经过的是栏上的控件：这次按下不当拖动。
    pub fn press_on_control(&mut self) {
        self.control_pressed = true;
    }

    pub fn press(&mut self, event: &MouseDownEvent, window: &mut Window) {
        if std::mem::take(&mut self.control_pressed) {
            return;
        }
        if event.click_count >= 2 {
            self.from = None;
            window.titlebar_double_click();
            return;
        }
        self.from = Some(event.position);
    }

    pub fn release(&mut self) {
        self.from = None;
        self.control_pressed = false;
    }

    pub fn moved(&mut self, event: &MouseMoveEvent, window: &mut Window) {
        let Some(from) = self.from else { return };
        if event.pressed_button != Some(MouseButton::Left) {
            self.from = None;
            return;
        }
        let moved = event.position - from;
        if moved.x.abs() + moved.y.abs() < px(DRAG_THRESHOLD) {
            return;
        }
        self.from = None;
        window.start_window_move();
    }
}
