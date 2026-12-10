//! 原生终端：连 daemon 的 tty7 终端 WebSocket，alacritty_terminal 维护状态，GPUI 自绘。
//! 和网页终端（`apps/web/src/pages/deck-tty7-terminal.tsx`）的行为逐项对齐，各模块注释里写了对应的网页文件。

pub mod appearance;
pub mod assist;
pub mod colors;
pub mod complete;
pub mod engine;
pub mod extras;
pub mod history;
pub mod input;
pub mod latency;
pub mod link;
pub mod links;
pub mod marks;
pub mod reflow;
pub mod shell;
pub mod tty7;
pub mod view;

pub use view::TerminalView;

use gpui_kit::{KeyBinding, NoAction};

/// 根组件（gpui-base 的 Root）把 Tab、Shift+Tab 绑成了切换焦点，快捷键又比按键监听先跑，
/// 终端就收不到 Tab。在终端里把这两个绑定压掉，让它们落回终端自己处理（补全、发给 shell）。
pub fn key_bindings() -> Vec<KeyBinding> {
    let context = Some("Terminal");
    vec![KeyBinding::new("tab", NoAction {}, context), KeyBinding::new("shift-tab", NoAction {}, context)]
}
