//! 原生话题页（网页 `pages/topics.tsx`、`topics/`）：规则在 `logic.rs`，数据解析在 `model.rs`。

pub mod logic;
pub mod model;
pub mod reorganize;
mod view;

pub use view::{Topics, TopicsEvent};
