//! 设置页的规则，照搬网页 `pages/settings/{meta,logic}.ts` 和 `lib/route.ts` 里和设置有关的部分。
//! 配置和角色按 JSON 原样保存（和 daemon 的 `/api/config`、`/api/roles` 一致），草稿就是改过的副本。

use serde_json::{Map, Value, json};

use crate::deck::encode_query;
use crate::topbar::Language;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Section {
    Memory,
    Account,
    Model,
    Capture,
    Portrait,
    Integrations,
    Agents,
    Network,
    Appearance,
}

/// 左侧导航的顺序（`SETTINGS_NAV`）。
pub const SECTIONS: [Section; 9] = [Section::Memory, Section::Account, Section::Model, Section::Capture, Section::Portrait, Section::Integrations, Section::Agents, Section::Network, Section::Appearance];

impl Section {
    pub fn id(self) -> &'static str {
        match self {
            Self::Memory => "memory",
            Self::Account => "account",
            Self::Model => "model",
            Self::Capture => "capture",
            Self::Portrait => "portrait",
            Self::Integrations => "integrations",
            Self::Agents => "agents",
            Self::Network => "network",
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
            Self::Agents => "navAgents",
            Self::Network => "navNetwork",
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
            Self::Agents => "agentsHint",
            Self::Network => "networkHint",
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
            Self::Agents => "users",
            Self::Network => "globe",
            Self::Appearance => "palette",
        }
    }
}

/// 已经做成原生的分区；其余分区仍由网页设置页显示（路由到网页）。
pub const NATIVE_SECTIONS: [Section; 6] = [Section::Account, Section::Model, Section::Capture, Section::Portrait, Section::Integrations, Section::Appearance];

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
        Section::Memory if stored_memory_tab == Some("items") => "/memory-items".to_string(),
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

// ---- 模型分区 ----

/// 协议里的模型来源，顺序同 `LLM_PROVIDERS`。
pub const LLM_PROVIDERS: [&str; 14] = [
    "deepseek", "glm", "qwen", "kimi", "openai", "claude", "ollama", "magpie", "custom", "grok-cli", "claude-cli", "codex-cli", "gemini-cli", "opencode-cli",
];

/// 本机订阅的命令名（`cliCommand`）。
pub fn cli_command(provider: &str) -> String {
    match provider {
        "grok-cli" => "grok".into(),
        "claude-cli" => "claude".into(),
        "codex-cli" => "codex".into(),
        "gemini-cli" => "gemini".into(),
        "opencode-cli" => "opencode".into(),
        other => other.strip_suffix("-cli").unwrap_or(other).to_string(),
    }
}

/// 本机订阅排前，API 在后，组内顺序不变（`providerOptions`）；返回 (id, 是否本机订阅)。
pub fn provider_options(providers: &[&'static str]) -> Vec<(&'static str, bool)> {
    let local = providers.iter().filter(|provider| is_cli_provider(provider)).map(|provider| (*provider, true));
    let api = providers.iter().filter(|provider| !is_cli_provider(provider)).map(|provider| (*provider, false));
    local.chain(api).collect()
}

pub fn provider_needs_key(provider: &str) -> bool {
    provider != "ollama" && provider != "magpie" && !is_cli_provider(provider)
}

pub fn provider_label(provider: &str, language: Language) -> String {
    let zh = language == Language::Zh;
    match provider {
        "custom" => if zh { "自定义兼容接口" } else { "Custom endpoint" },
        "claude" => "Claude",
        "openai" => "OpenAI",
        "deepseek" => "DeepSeek",
        "glm" => "GLM",
        "qwen" => "Qwen",
        "kimi" => "Kimi",
        "ollama" => "Ollama",
        "magpie" => if zh { "Magpie（本机网关）" } else { "Magpie (local gateway)" },
        "grok-cli" => if zh { "Grok（本机订阅）" } else { "Grok (local subscription)" },
        "claude-cli" => if zh { "Claude Code（本机订阅）" } else { "Claude Code (local subscription)" },
        "codex-cli" => if zh { "Codex（本机订阅）" } else { "Codex (local subscription)" },
        "gemini-cli" => if zh { "Gemini CLI（本机订阅）" } else { "Gemini CLI (local subscription)" },
        "opencode-cli" => if zh { "OpenCode（本机订阅）" } else { "OpenCode (local subscription)" },
        other => other,
    }
    .to_string()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CliProbe {
    Installed,
    Missing,
    Login,
    Unresponsive,
    Later,
}

impl CliProbe {
    pub fn text_key(self) -> &'static str {
        match self {
            Self::Installed => "settingsProbeInstalled",
            Self::Missing => "settingsProbeMissing",
            Self::Login => "settingsProbeLogin",
            Self::Unresponsive => "settingsProbeQuiet",
            Self::Later => "settingsProbeLater",
        }
    }
}

/// 检测说的是 daemon 正在用的模型来源；草稿里选了还没保存的算「稍后」；API 来源没有命令行检测（`cliProbe`）。
pub fn cli_probe(provider: &str, saved_provider: &str, warning_codes: &[String]) -> Option<CliProbe> {
    if !is_cli_provider(provider) {
        return None;
    }
    if provider != saved_provider {
        return Some(CliProbe::Later);
    }
    let has = |code: &str| warning_codes.iter().any(|item| item == code);
    Some(if has("LLM_CLI_MISSING") {
        CliProbe::Missing
    } else if has("LLM_CLI_UNAUTHENTICATED") {
        CliProbe::Login
    } else if has("LLM_CLI_UNRESPONSIVE") {
        CliProbe::Unresponsive
    } else {
        CliProbe::Installed
    })
}

/// 已保存的密钥显示成「已保存」；正在更换或已经敲了新值时显示输入框（`showStoredKey`）。
pub fn show_stored_key(stored: bool, replacing: bool, typed: &str) -> bool {
    stored && !replacing && typed.trim().is_empty()
}

pub const TEST_RESULT_MS: u64 = 10_000;

/// 空或 http(s) 链接才算合法（`httpUrlOrEmpty`）。
pub fn http_url_or_empty(value: &str) -> bool {
    let value = value.trim();
    if value.is_empty() {
        return true;
    }
    let rest = value.strip_prefix("https://").or_else(|| value.strip_prefix("http://"));
    rest.is_some_and(|rest| !rest.is_empty() && !rest.starts_with('/') && !value.chars().any(char::is_whitespace))
}

pub fn is_time_of_day(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 5
        && bytes[2] == b':'
        && bytes[..2].iter().chain(&bytes[3..]).all(u8::is_ascii_digit)
        && value[..2].parse::<u32>().is_ok_and(|hour| hour < 24)
        && value[3..].parse::<u32>().is_ok_and(|minute| minute < 60)
}

/// 保存前的校验：网页只校验设置页上能改的几项（话题上限、整理时间、模型地址），其余字段用固定的合法值。
pub fn validate(config: &Value, roles: &Value) -> Vec<&'static str> {
    let mut issues = Vec::new();
    let limit = config.pointer("/topics/activeLimit").and_then(Value::as_i64);
    if !limit.is_some_and(|limit| limit > 0) {
        issues.push("invalidLimit");
    }
    if !roles.pointer("/consolidation/time").and_then(Value::as_str).is_some_and(is_time_of_day) {
        issues.push("invalidTime");
    }
    let base = config.pointer("/llm/baseUrl").and_then(Value::as_str).unwrap_or("");
    if !http_url_or_empty(base) {
        issues.push("invalidBase");
    }
    issues
}

/// `PUT /api/ui-prefs` 的请求体：设值用 `set`，删除用 `remove`（和网页 `PrefsPatch` 一致）。
pub fn pref_patch(key: &str, value: Option<&str>) -> Value {
    match value {
        Some(value) => json!({ "set": { key: value } }),
        None => json!({ "remove": [key] }),
    }
}

/// 采集开关列出的来源（网页 `ACTIVE_CAPTURE_SOURCES`：协议里的来源去掉 `deck`）。
pub const CAPTURE_SOURCES: [&str; 10] = ["claude-code", "codex", "grok-build", "cursor", "gemini-cli", "pi", "t3-code", "zcode", "grok-bot", "dsh"];

/// 来源的显示名（`sourceLabel`）；不认识的原样显示。
pub fn source_label(source: &str) -> &str {
    match source {
        "claude-code" => "Claude Code",
        "codex" => "Codex",
        "grok-build" => "Grok",
        "cursor" => "Cursor",
        "gemini-cli" => "Gemini CLI",
        "pi" => "Pi",
        "t3-code" => "T3 Code",
        "zcode" => "ZCode",
        "dsh" => "DeepSeek Harness",
        other => other,
    }
}

/// 状态里各来源已采集的会话数（`readCaptureCounts`）：`sessionCount`、`sessions`、`count` 里第一个合法的非负数。
pub fn capture_counts(status: &Value) -> std::collections::HashMap<String, i64> {
    let mut counts = std::collections::HashMap::new();
    let Some(items) = status.get("captures").and_then(Value::as_array) else { return counts };
    for item in items {
        let source = item.get("source").and_then(Value::as_str).map(str::trim).unwrap_or("");
        if source.is_empty() {
            continue;
        }
        let count = ["sessionCount", "sessions", "count"].iter().find_map(|key| {
            let number = item.get(*key)?.as_f64()?;
            (number.is_finite() && number >= 0.0).then_some(number as i64)
        });
        if let Some(count) = count {
            counts.insert(source.to_string(), count);
        }
    }
    counts
}

/// 「立即沉淀」能不能点（`consolidateGate`）：没启用、不是主设备都不行。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ConsolidateGate {
    Ready,
    Off,
    NotMain,
}

pub fn consolidate_gate(enabled: bool, device_id: Option<&str>, main_device: Option<&str>) -> ConsolidateGate {
    if !enabled {
        return ConsolidateGate::Off;
    }
    match device_id {
        Some(id) if !id.is_empty() && Some(id) == main_device => ConsolidateGate::Ready,
        _ => ConsolidateGate::NotMain,
    }
}

/// 最近一次沉淀的一句话（`formatConsolidationRun`）。
pub fn format_consolidation_run(day: &str, ok: bool, error: &str, succeeded: &str, failed: &str) -> String {
    if ok {
        return format!("{day} {succeeded}");
    }
    let error = error.trim();
    if error.is_empty() { format!("{day} {failed}") } else { format!("{day} {failed}（{error}）") }
}

/// 终端会话提醒的偏好键；daemon 读同一个键（`TERMINAL_NOTIFY_KEY`）。
pub const TERMINAL_NOTIFY_PREF: &str = "you-brain.deck.terminal-notify";

/// 值为 "0" 才是关，没有这个键就是开（`terminalNotifyOn`）。
pub fn terminal_notify_on(stored: Option<&str>) -> bool {
    stored != Some("0")
}

/// 要写进偏好的值：关写 "0"；开返回 None，表示删掉键回到默认（`terminalNotifyValue`）。
pub fn terminal_notify_value(on: bool) -> Option<&'static str> {
    if on { None } else { Some("0") }
}

/// 文本框里的数字写进配置：能解析成整数就存整数，其余有限数照存，解析不了存 0（`numberOrZero`）。
pub fn number_value(text: &str) -> Value {
    match text.trim().parse::<f64>() {
        Ok(number) if number.is_finite() => {
            if number.fract() == 0.0 && number.abs() < 9e15 { json!(number as i64) } else { json!(number) }
        }
        _ => json!(0),
    }
}

/// 配置里的数字显示在文本框里。
pub fn number_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::Number(number)) => number.to_string(),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_rules_follow_the_web() {
        let ordered: Vec<_> = provider_options(&LLM_PROVIDERS).into_iter().map(|(id, _)| id).collect();
        assert_eq!(&ordered[..5], ["grok-cli", "claude-cli", "codex-cli", "gemini-cli", "opencode-cli"]);
        assert_eq!(ordered[5], "deepseek");
        assert_eq!(ordered.len(), 14);
        assert!(provider_needs_key("openai") && !provider_needs_key("ollama") && !provider_needs_key("magpie") && !provider_needs_key("codex-cli"));
        assert_eq!(cli_command("claude-cli"), "claude");
        assert_eq!(cli_command("foo-cli"), "foo");
        assert_eq!(provider_label("openai", Language::En), "OpenAI");
        assert_eq!(provider_label("claude-cli", Language::Zh), "Claude Code（本机订阅）");
        assert_eq!(provider_label("unknown", Language::Zh), "unknown");
    }

    #[test]
    fn cli_probe_describes_the_saved_provider() {
        let codes = |items: &[&str]| items.iter().map(|code| code.to_string()).collect::<Vec<_>>();
        assert_eq!(cli_probe("openai", "openai", &[]), None);
        assert_eq!(cli_probe("codex-cli", "claude-cli", &[]), Some(CliProbe::Later));
        assert_eq!(cli_probe("codex-cli", "codex-cli", &[]), Some(CliProbe::Installed));
        assert_eq!(cli_probe("codex-cli", "codex-cli", &codes(&["LLM_CLI_UNAUTHENTICATED"])), Some(CliProbe::Login));
        assert_eq!(cli_probe("codex-cli", "codex-cli", &codes(&["LLM_CLI_UNAUTHENTICATED", "LLM_CLI_MISSING"])), Some(CliProbe::Missing));
        assert_eq!(cli_probe("codex-cli", "codex-cli", &codes(&["LLM_CLI_UNRESPONSIVE"])), Some(CliProbe::Unresponsive));
    }

    #[test]
    fn stored_key_hides_only_when_nothing_is_typed() {
        assert!(show_stored_key(true, false, " "));
        assert!(!show_stored_key(true, true, ""));
        assert!(!show_stored_key(true, false, "sk"));
        assert!(!show_stored_key(false, false, ""));
    }

    #[test]
    fn validation_checks_limit_time_and_base_url() {
        let config = json!({ "topics": { "activeLimit": 8 }, "llm": { "baseUrl": "https://api.example.com/v1" } });
        let roles = json!({ "consolidation": { "time": "03:30" } });
        assert!(validate(&config, &roles).is_empty());
        let bad = json!({ "topics": { "activeLimit": 0 }, "llm": { "baseUrl": "ftp://x" } });
        let bad_roles = json!({ "consolidation": { "time": "25:00" } });
        assert_eq!(validate(&bad, &bad_roles), ["invalidLimit", "invalidTime", "invalidBase"]);
        assert!(http_url_or_empty("") && http_url_or_empty("  http://localhost:11434 "));
        assert!(!http_url_or_empty("localhost:11434") && !http_url_or_empty("https://") && !http_url_or_empty("https://a b"));
        assert!(is_time_of_day("00:00") && is_time_of_day("23:59") && !is_time_of_day("24:00") && !is_time_of_day("9:30") && !is_time_of_day("ab:cd"));
    }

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
        assert_eq!(section_target(Section::Memory, Some("items")), "/memory-items");
        assert_eq!(section_target(Section::Memory, None), "/today");
        assert_eq!(section_target(Section::Memory, Some("today")), "/today");
        assert_eq!(section_target(Section::Capture, Some("topics")), "/settings?section=capture");
        assert!(is_native(Section::Appearance) && is_native(Section::Account) && is_native(Section::Model) && is_native(Section::Capture) && is_native(Section::Integrations) && is_native(Section::Portrait) && !is_native(Section::Memory));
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

    #[test]
    fn capture_rules_follow_the_web() {
        assert_eq!(CAPTURE_SOURCES.len(), 10);
        assert!(!CAPTURE_SOURCES.contains(&"deck"));
        assert_eq!(source_label("dsh"), "DeepSeek Harness");
        assert_eq!(source_label("grok-bot"), "grok-bot");
        let status = json!({ "captures": [
            { "source": "codex", "sessionCount": 12 },
            { "source": " cursor ", "sessions": 3.0 },
            { "source": "pi", "count": -1 },
            { "source": "", "count": 4 },
            { "source": "zcode", "sessionCount": "9", "count": 2 }
        ] });
        let counts = capture_counts(&status);
        assert_eq!((counts.get("codex"), counts.get("cursor"), counts.get("pi"), counts.get("zcode")), (Some(&12), Some(&3), None, Some(&2)));
        assert!(capture_counts(&json!({})).is_empty());
    }

    #[test]
    fn consolidation_gate_and_run_text() {
        assert_eq!(consolidate_gate(false, Some("a"), Some("a")), ConsolidateGate::Off);
        assert_eq!(consolidate_gate(true, Some("a"), Some("b")), ConsolidateGate::NotMain);
        assert_eq!(consolidate_gate(true, None, None), ConsolidateGate::NotMain);
        assert_eq!(consolidate_gate(true, Some(""), Some("")), ConsolidateGate::NotMain);
        assert_eq!(consolidate_gate(true, Some("a"), Some("a")), ConsolidateGate::Ready);
        assert_eq!(format_consolidation_run("2026-12-08", true, "", "成功", "失败"), "2026-12-08 成功");
        assert_eq!(format_consolidation_run("2026-12-08", false, "  ", "成功", "失败"), "2026-12-08 失败");
        assert_eq!(format_consolidation_run("2026-12-08", false, "超时", "成功", "失败"), "2026-12-08 失败（超时）");
    }

    #[test]
    fn terminal_notify_defaults_to_on() {
        assert!(terminal_notify_on(None) && terminal_notify_on(Some("1")) && !terminal_notify_on(Some("0")));
        assert_eq!(terminal_notify_value(true), None);
        assert_eq!(terminal_notify_value(false), Some("0"));
    }

    #[test]
    fn number_fields_keep_integers_and_fall_back_to_zero() {
        assert_eq!(number_value("12"), json!(12));
        assert_eq!(number_value(" 7 "), json!(7));
        assert_eq!(number_value("2.5"), json!(2.5));
        assert_eq!(number_value("abc"), json!(0));
        assert_eq!(number_value(""), json!(0));
        assert_eq!(number_value("NaN"), json!(0));
        assert_eq!(number_text(Some(&json!(30))), "30");
        assert_eq!(number_text(None), "");
        assert!(validate(&json!({ "topics": { "activeLimit": 0 } }), &json!({ "consolidation": { "time": "02:30" } })).contains(&"invalidLimit"));
    }
}
