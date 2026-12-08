//! 内嵌网页和外壳之间的兼容层：网页照旧调用 Tauri 壳的命令，外壳用原生实现。

pub mod bridge;

/// 页面加载前注入（只在顶层页面），提供 `window.__TAURI__`。
pub const SHIM: &str = include_str!("shim.js");
