//! 原生「今日」页（网页 `pages/today.tsx`、`today/`）：规则在 `logic.rs`，数据解析在 `model.rs`，界面在 `view.rs`。

pub mod logic;
pub mod model;
pub mod reminders;
mod reminders_view;
mod view;

pub use view::{Today, TodayEvent};
