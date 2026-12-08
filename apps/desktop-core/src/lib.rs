//! 与具体桌面壳无关的逻辑：连接和拉起 daemon、读状态与提醒、解析 SSE、窗口几何、活动检测、全局快捷键写法、打开本地路径、dsh 登录 Cookie 规则。
//! Tauri 壳（`apps/desktop/src-tauri`）和原生 GPUI 壳（`apps/desktop-native`）共用。

pub mod activity;
pub mod client;
pub mod daemon;
pub mod dsh_cookie;
pub mod geometry;
pub mod health;
pub mod local_path;
pub mod notices;
pub mod reminders;
pub mod route;
pub mod shortcut;
pub mod sse;
pub mod status_view;
