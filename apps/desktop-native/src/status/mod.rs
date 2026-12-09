//! 原生「状态」页（网页 `pages/status.tsx`、`status/`）：规则在 `logic.rs`，数据解析在 `model.rs`，界面在 `view.rs`。

pub mod logic;
pub mod model;
mod view;

pub use view::{StatusEvent, StatusPage};
