//! 文案查找：各页面的中英文表（由 `scripts/gen-*-text.ts` 生成）共用。

use crate::topbar::Language;

/// 取文案；`{name}` 按 `params` 替换。表按键名排序；键不存在时原样返回键名（网页 `translate` 也是这样）。
pub fn translate(zh: &[(&str, &str)], en: &[(&str, &str)], language: Language, key: &str, params: &[(&str, &str)]) -> String {
    let table = match language {
        Language::Zh => zh,
        Language::En => en,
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
