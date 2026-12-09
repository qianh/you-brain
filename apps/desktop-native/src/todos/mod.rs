//! 原生 TODO 页（网页 `apps/web/src/pages/tasks.tsx`）。规则和文案都从网页照搬：
//! `model` 解析 `/api/tasks` 的数据，`logic` 是筛选、排序、统计等纯函数（对照 `tasks/logic.ts`），
//! `text` 是生成的中英文文案。

// 部分规则暂时只被测试用到。
#![allow(dead_code)]

pub mod editor;
mod editor_view;
mod gallery_view;
pub mod logic;
pub mod meeting;
mod meeting_view;
pub mod model;
mod render;
mod review_view;
pub mod text;
mod view;
mod widgets;

pub use view::{Todos, TodosEvent};

use crate::topbar::Language;

/// 取文案；`{name}` 按 `params` 替换。键不存在时原样返回键名（网页 `translate` 也是这样）。
pub fn t(language: Language, key: &str, params: &[(&str, &str)]) -> String {
    let table = match language {
        Language::Zh => text::ZH,
        Language::En => text::EN,
    };
    let mut out = match table.binary_search_by(|(name, _)| (*name).cmp(key)) {
        Ok(index) => table[index].1.to_string(),
        Err(_) => return key.to_string(),
    };
    for (name, value) in params {
        out = out.replace(&format!("{{{name}}}"), value);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tables_are_sorted_and_complete() {
        for table in [text::ZH, text::EN] {
            assert!(table.windows(2).all(|pair| pair[0].0 < pair[1].0), "键名要按顺序，查找才对");
            assert!(table.iter().all(|(_, value)| !value.is_empty()));
        }
        fn keys<'a>(table: &[(&'a str, &str)]) -> Vec<&'a str> {
            table.iter().map(|(key, _)| *key).collect()
        }
        assert_eq!(keys(text::ZH), keys(text::EN));
    }

    #[test]
    fn replaces_placeholders_and_falls_back_to_the_key() {
        assert_eq!(t(Language::Zh, "tasksUpdated", &[("when", "刚刚")]), "更新于 刚刚");
        assert_eq!(t(Language::En, "tasksUpdated", &[("when", "Just now")]), "Updated Just now");
        assert_eq!(t(Language::Zh, "noSuchKey", &[]), "noSuchKey");
    }
}
