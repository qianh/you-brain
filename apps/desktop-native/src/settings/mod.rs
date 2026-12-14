//! 原生设置页（网页 `apps/web/src/pages/settings.tsx` 和 `settings/`）。规则在 `logic`，文案是生成的 `text`。
//! 分区一个个做：已做的分区由原生画，其余分区仍路由到网页设置页（见 `logic::NATIVE_SECTIONS`）。

// 草稿、保存、离开确认的规则先备好，后面的分区会用到。
#![allow(dead_code)]

pub mod account;
mod account_view;
mod draft;
pub mod integrations;
pub mod portrait;
mod portrait_view;
mod integrations_view;
pub(crate) mod capture_view;
mod model_view;
pub mod logic;
mod render;
pub mod text;
mod view;

pub use view::{Settings, SettingsEvent};
pub(crate) use render::theme_option;

use crate::topbar::Language;

/// 取文案；`{name}` 按 `params` 替换。
pub fn t(language: Language, key: &str, params: &[(&str, &str)]) -> String {
    crate::i18n::translate(text::ZH, text::EN, language, key, params)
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
        let keys = |table: &[(&'static str, &str)]| table.iter().map(|(key, _)| *key).collect::<Vec<_>>();
        assert_eq!(keys(text::ZH), keys(text::EN));
    }

    #[test]
    fn looks_up_the_section_labels() {
        for section in logic::SECTIONS {
            assert_ne!(t(Language::Zh, section.label_key(), &[]), section.label_key());
            assert_ne!(t(Language::En, section.hint_key(), &[]), section.hint_key());
        }
    }
}
