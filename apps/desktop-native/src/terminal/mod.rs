//! 原生终端：连 daemon 的 tty7 终端 WebSocket，alacritty_terminal 维护状态，GPUI 自绘。
//! 和网页终端（`apps/web/src/pages/deck-tty7-terminal.tsx`）的行为逐项对齐，各模块注释里写了对应的网页文件。

pub mod appearance;
pub mod colors;
pub mod engine;
pub mod extras;
pub mod input;
pub mod latency;
pub mod link;
pub mod links;
pub mod view;

pub use view::TerminalView;
