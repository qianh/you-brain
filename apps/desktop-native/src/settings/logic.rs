//! 设置页的规则，照搬网页 `pages/settings/{meta,logic}.ts` 和 `lib/route.ts` 里和设置有关的部分。
//! 配置和角色按 JSON 原样保存（和 daemon 的 `/api/config`、`/api/roles` 一致），草稿就是改过的副本。

use serde_json::{Map, Value, json};

use crate::deck::encode_query;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Section {
    Memory,
    Account,
    Model,
    Capture,
    Portrait,
    Integrations,
    Appearance,
}

/// 左侧导航的顺序（`SETTINGS_NAV`）。
pub const SECTIONS: [Section; 7] = [Section::Memory, Section::Account, Section::Model, Section::Capture, Section::Portrait, Section::Integrations, Section::Appearance];

impl Section {
    pub fn id(self) -> &'static str {
        match self {
            Self::Memory => "memory",
            Self::Account => "account",
            Self::Model => "model",
            Self::Capture => "capture",
            Self::Portrait => "portrait",
            Self::Integrations => "integrations",
            Self::Appearance => "appearance",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        SECTIONS.into_iter().find(|section| section.id() == value)
    }

    /// 导航项和分区标题的文案键。
    pub fn label_key(self) -> &'static str {
        match self {
            Self::Memory => "navMemory",
            Self::Account => "navAccountDevices",
            Self::Model => "groupModel",
            Self::Capture => "navCapture",
            Self::Portrait => "portrait",
            Self::Integrations => "navIntegrations",
            Self::Appearance => "navAppearance",
        }
    }

    pub fn hint_key(self) -> &'static str {
        match self {
            Self::Memory => "memorySettingsHint",
            Self::Account => "accountDevicesHint",
            Self::Model => "modelHint",
            Self::Capture => "captureMemoryHint",
            Self::Portrait => "portraitHint",
            Self::Integrations => "integrationsHint",
            Self::Appearance => "settingsNow",
        }
    }

    pub fn icon(self) -> &'static str {
        match self {
            Self::Memory => "book",
            Self::Account => "user",
            Self::Model => "cpu",
            Self::Capture => "inbox",
            Self::Portrait => "book-open",
            Self::Integrations => "plug",
            Self::Appearance => "palette",
        }
    }
}

/// 已经做成原生的分区；其余分区仍由网页设置页显示（路由到网页）。
pub const NATIVE_SECTIONS: [Section; 2] = [Section::Account, Section::Appearance];

pub fn is_native(section: Section) -> bool {
    NATIVE_SECTIONS.contains(&section)
}

fn split(path: &str) -> (&str, &str) {
    let path = path.split('#').next().unwrap_or("");
    path.split_once('?').unwrap_or((path, ""))
}

/// 设置页地址对应的分区；不是设置页返回 None。没有或认不出 `section` 按账号与设备（`parseAppLocation`）。
pub fn section_of(path: &str) -> Option<Section> {
    let (pathname, query) = split(path);
    if pathname != "/settings" {
        return None;
    }
    let wanted = query.split('&').find_map(|pair| pair.strip_prefix("section="));
    Some(wanted.and_then(Section::parse).unwrap_or(Section::Account))
}

pub fn section_href(section: Section) -> String {
    format!("/settings?section={}", encode_query(section.id()))
}

/// 点导航项去哪：记忆不是设置里的页面，按上次停留的页签去今日或话题册（`settingsSectionTarget`）。
pub fn section_target(section: Section, stored_memory_tab: Option<&str>) -> String {
    match section {
        Section::Memory if stored_memory_tab == Some("topics") => "/topics".to_string(),
        Section::Memory => "/today".to_string(),
        other => section_href(other),
    }
}

/// 键盘上下切换分区（`nextSection`），首尾相接。
pub fn next_section(section: Section, delta: isize) -> Section {
    let index = SECTIONS.iter().position(|item| *item == section).unwrap_or(0) as isize;
    SECTIONS[(index + delta).rem_euclid(SECTIONS.len() as isize) as usize]
}

/// 有未保存的改动时，换分区或离开设置页要先确认；留在同一分区不用（`shouldConfirmLeave`）。
pub fn should_confirm_leave(dirty: bool, from: &str, to: &str) -> bool {
    if !dirty {
        return false;
    }
    let Some(from_section) = section_of(from) else { return false };
    match section_of(to) {
        None => true,
        Some(to_section) => from_section != to_section,
    }
}

// ---- 草稿和保存 ----

/// 有任何改动，或填了新的 API 密钥（`isSettingsDirty`）。
pub fn is_dirty(config: &Value, saved_config: &Value, roles: &Value, saved_roles: &Value, api_key: &str) -> bool {
    !api_key.trim().is_empty() || config != saved_config || roles != saved_roles
}

pub fn is_cli_provider(provider: &str) -> bool {
    provider.ends_with("-cli")
}

/// 要写进钥匙串的密钥；订阅型（CLI）模型不用密钥（`llmKeyPayload`）。
pub fn llm_key_payload(provider: &str, api_key: &str) -> Option<(String, String)> {
    let secret = api_key.trim();
    (!secret.is_empty() && !is_cli_provider(provider)).then(|| (provider.to_string(), secret.to_string()))
}

/// 缺省表示语义搜索开着（`searchSemantic`）。
pub fn search_semantic(config: &Value) -> bool {
    config.pointer("/search/semantic").and_then(Value::as_bool) != Some(false)
}

/// 保存请求体：保留所有字段；`search` 只在语义搜索开关变了时带上，写成 `{ search: { semantic } }`（`configSaveBody`）。
pub fn config_save_body(saved: &Value, draft: &Value) -> Value {
    let mut body = draft.clone();
    if let Some(map) = body.as_object_mut() {
        map.remove("search");
        if search_semantic(saved) != search_semantic(draft) {
            map.insert("search".into(), json!({ "semantic": search_semantic(draft) }));
        }
    }
    body
}

/// 外观只把 `ui` 的改动写到上次保存的配置上，不带没保存的草稿（`appearanceConfig`）。
pub fn appearance_config(saved: &Value, patch: &Map<String, Value>) -> Value {
    let mut next = saved.clone();
    if let Some(root) = next.as_object_mut() {
        let ui = root.entry("ui").or_insert_with(|| json!({}));
        if let Some(ui) = ui.as_object_mut() {
            for (key, value) in patch {
                ui.insert(key.clone(), value.clone());
            }
        }
    }
    next
}

/// `PUT /api/ui-prefs` 的请求体：设值用 `set`，删除用 `remove`（和网页 `PrefsPatch` 一致）。
pub fn pref_patch(key: &str, value: Option<&str>) -> Value {
    match value {
        Some(value) => json!({ "set": { key: value } }),
        None => json!({ "remove": [key] }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pref_patch_uses_set_and_remove() {
        assert_eq!(pref_patch("a", Some("1")), json!({ "set": { "a": "1" } }));
        assert_eq!(pref_patch("a", None), json!({ "remove": ["a"] }));
    }

    #[test]
    fn sections_follow_the_web_routes() {
        assert_eq!(section_of("/settings"), Some(Section::Account));
        assert_eq!(section_of("/settings?section=appearance"), Some(Section::Appearance));
        assert_eq!(section_of("/settings?x=1&section=model#a"), Some(Section::Model));
        assert_eq!(section_of("/settings?section=nope"), Some(Section::Account));
        assert_eq!(section_of("/todos?section=model"), None);
        assert_eq!(section_href(Section::Portrait), "/settings?section=portrait");
        assert_eq!(section_target(Section::Memory, Some("topics")), "/topics");
        assert_eq!(section_target(Section::Memory, None), "/today");
        assert_eq!(section_target(Section::Memory, Some("today")), "/today");
        assert_eq!(section_target(Section::Capture, Some("topics")), "/settings?section=capture");
        assert!(is_native(Section::Appearance) && is_native(Section::Account) && !is_native(Section::Model));
    }

    #[test]
    fn keyboard_moves_wrap_around() {
        assert_eq!(next_section(Section::Appearance, 1), Section::Memory);
        assert_eq!(next_section(Section::Memory, -1), Section::Appearance);
        assert_eq!(next_section(Section::Account, 1), Section::Model);
    }

    #[test]
    fn leaving_asks_only_when_dirty_and_the_section_changes() {
        let from = "/settings?section=model";
        assert!(!should_confirm_leave(false, from, "/todos"));
        assert!(should_confirm_leave(true, from, "/todos"));
        assert!(should_confirm_leave(true, from, "/settings?section=capture"));
        assert!(!should_confirm_leave(true, from, "/settings?section=model"));
        assert!(!should_confirm_leave(true, "/todos", "/deck"));
    }

    #[test]
    fn dirty_covers_config_roles_and_a_typed_key() {
        let config = json!({ "ui": { "language": "zh" } });
        let roles = json!({ "consolidation": { "time": "03:00" } });
        assert!(!is_dirty(&config, &config.clone(), &roles, &roles.clone(), "  "));
        assert!(is_dirty(&config, &config, &roles, &roles, "sk-x"));
        assert!(is_dirty(&json!({ "ui": { "language": "en" } }), &config, &roles, &roles, ""));
        assert!(is_dirty(&config, &config, &json!({ "consolidation": { "time": "04:00" } }), &roles, ""));
    }

    #[test]
    fn keys_are_only_stored_for_api_providers() {
        assert_eq!(llm_key_payload("openai", "  sk-1 "), Some(("openai".into(), "sk-1".into())));
        assert_eq!(llm_key_payload("claude-cli", "sk-1"), None);
        assert_eq!(llm_key_payload("openai", " "), None);
    }

    #[test]
    fn save_body_adds_search_only_when_the_switch_changed() {
        let saved = json!({ "llm": { "provider": "openai" }, "search": { "semantic": true, "extra": 1 } });
        let same = json!({ "llm": { "provider": "claude-cli" }, "search": { "semantic": true, "extra": 1 } });
        assert_eq!(config_save_body(&saved, &same), json!({ "llm": { "provider": "claude-cli" } }));
        let off = json!({ "llm": { "provider": "openai" }, "search": { "semantic": false } });
        assert_eq!(config_save_body(&saved, &off), json!({ "llm": { "provider": "openai" }, "search": { "semantic": false } }));
        // 缺省按开着算。
        assert!(search_semantic(&json!({})));
        assert_eq!(config_save_body(&json!({}), &json!({ "a": 1 })), json!({ "a": 1 }));
    }

    #[test]
    fn appearance_changes_only_ui_on_the_saved_config() {
        let saved = json!({ "ui": { "language": "zh", "x": 1 }, "llm": { "provider": "a" } });
        let mut patch = Map::new();
        patch.insert("language".into(), json!("en"));
        assert_eq!(appearance_config(&saved, &patch), json!({ "ui": { "language": "en", "x": 1 }, "llm": { "provider": "a" } }));
    }
}
