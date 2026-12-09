//! 原生「搜索」页（网页 `pages/search.tsx`、`search/`）：规则在 `logic.rs`，响应解析在 `model.rs`，界面在 `view.rs`。

pub mod logic;
pub mod model;
mod view;

pub use view::SearchPage;
