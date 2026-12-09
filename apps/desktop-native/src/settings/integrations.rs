//! 「接入」分区的规则（网页 `integrations.tsx`、`dispatch-model.ts`、`telegram.tsx`、`search-key.tsx`）：
//! 编码画像开关、派活策略的乐观更新、Telegram 中转与入网的判断，都是不碰界面的纯函数。

use serde_json::{Value, json};

/// 能自动注入编码画像的客户端：只有带全局说明文件的命令行工具（`PORTRAIT_INJECTABLE_CLIENTS`）。
pub const PORTRAIT_INJECTABLE_CLIENTS: [&str; 4] = ["claude-code", "codex", "grok-build", "gemini-cli"];

/// 往选中列表里加或去掉一个来源，已有的不重复加（`toggleMember`）。
pub fn toggle_member(selected: &[String], source: &str, on: bool) -> Vec<String> {
    if on {
        if selected.iter().any(|item| item == source) { selected.to_vec() } else { selected.iter().cloned().chain([source.to_string()]).collect() }
    } else {
        selected.iter().filter(|item| item.as_str() != source).cloned().collect()
    }
}

/// 派活策略里能被改动的字段（`DispatchPolicyPutBody` 去掉 `allowedSenders`）。
const POLICY_FIELDS: [&str; 9] = ["enabled", "notify", "viewT3", "remoteDesktop", "browse", "trustEnrolled", "allProjects", "maxMode", "allowedProjects"];

/// 乐观更新：把 `patch` 里认识的字段写进当前策略（`applyOptimisticPolicyPatch`），失败时用旧值回滚。
pub fn apply_policy_patch(current: &Value, patch: &Value) -> Value {
    let mut next = current.clone();
    let (Some(policy), Some(patch)) = (next.get_mut("policy").and_then(Value::as_object_mut), patch.as_object()) else { return next };
    for field in POLICY_FIELDS {
        if let Some(value) = patch.get(field) {
            policy.insert(field.to_string(), value.clone());
        }
    }
    next
}

/// 策略里的开关，缺省当关。
pub fn policy_flag(response: &Value, field: &str) -> bool {
    response.pointer(&format!("/policy/{field}")).and_then(Value::as_bool).unwrap_or(false)
}

/// 搜索后端的显示名；没启用任何一家时 `None`（`searchActive`）。
pub fn search_active_name(settings: &Value) -> Option<&'static str> {
    match settings.get("active").and_then(Value::as_str)? {
        "exa" => Some("Exa"),
        "tavily" => Some("Tavily"),
        _ => None,
    }
}

pub const SEARCH_PROVIDERS: [(&str, &str); 2] = [("exa", "Exa"), ("tavily", "Tavily")];

pub fn search_has_key(settings: &Value, provider: &str) -> bool {
    settings.pointer(&format!("/providers/{provider}/hasKey")).and_then(Value::as_bool) == Some(true)
}

/// 连接状态对应的文案键（`telegramConn*`）。
pub fn connection_key(connection: &str) -> &'static str {
    match connection {
        "ok" => "telegramConnOk",
        "connecting" => "telegramConnConnecting",
        "error" => "telegramConnError",
        _ => "telegramConnOff",
    }
}

/// 中转里已知的设备，一行说清：本机和离线的加括号注明，没有设备写 `—`。
pub fn relay_devices_line(relay: &Value, self_label: &str, offline_label: &str) -> String {
    let devices = relay.get("devices").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let names: Vec<String> = devices
        .iter()
        .map(|device| {
            let name = device.get("name").and_then(Value::as_str).unwrap_or("");
            let mut text = name.to_string();
            if device.get("self").and_then(Value::as_bool) == Some(true) {
                text.push_str(&format!("（{self_label}）"));
            }
            if device.get("online").and_then(Value::as_bool) != Some(true) {
                text.push_str(&format!("（{offline_label}）"));
            }
            text
        })
        .collect();
    if names.is_empty() { "—".to_string() } else { names.join("、") }
}

/// 中转切换的选项：「自动」（带推荐的那台的名字）加目录里的每一台（`RelaySwitcher`）。
pub fn relay_options(directory: &Value, auto_label: &str) -> Vec<(String, String)> {
    let relays = directory.get("relays").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let pick = |id: &str| relays.iter().find(|item| item.get("id").and_then(Value::as_str) == Some(id));
    let default = directory.get("default").and_then(Value::as_str).unwrap_or("");
    let auto = match pick(default).and_then(|item| item.get("label")).and_then(Value::as_str) {
        Some(label) => format!("{auto_label}（{label}）"),
        None => auto_label.to_string(),
    };
    let mut options = vec![("auto".to_string(), auto)];
    for item in relays {
        if let (Some(id), Some(label)) = (item.get("id").and_then(Value::as_str), item.get("label").and_then(Value::as_str)) {
            options.push((id.to_string(), label.to_string()));
        }
    }
    options
}

/// 当前选中的项：固定连某一台且它在目录里就是它，否则「自动」。
pub fn relay_value(relay: &Value, directory: &Value) -> String {
    let pinned = relay.get("pinned").and_then(Value::as_bool) == Some(true);
    match directory.get("current").and_then(Value::as_str) {
        Some(current) if pinned => current.to_string(),
        _ => "auto".to_string(),
    }
}

/// 当前连的中转的名字：目录里有就用标签，否则退回地址。
pub fn relay_current_label(relay: &Value, directory: &Value) -> String {
    let current = directory.get("current").and_then(Value::as_str);
    let label = directory
        .get("relays")
        .and_then(Value::as_array)
        .and_then(|relays| relays.iter().find(|item| item.get("id").and_then(Value::as_str) == current && current.is_some()))
        .and_then(|item| item.get("label"))
        .and_then(Value::as_str);
    label.or_else(|| relay.get("url").and_then(Value::as_str)).unwrap_or("").to_string()
}

pub struct EnrollInput<'a> {
    pub url: &'a str,
    pub code: &'a str,
    pub name: &'a str,
}

/// 入网请求体；地址或邀请码为空就不提交（`submitRelayEnroll`）。名字为空不带这个字段。
pub fn enroll_body(input: &EnrollInput) -> Option<Value> {
    let (url, code, name) = (input.url.trim(), input.code.trim(), input.name.trim());
    if url.is_empty() || code.is_empty() {
        return None;
    }
    let mut body = json!({ "action": "enroll-relay", "url": url, "code": code });
    if !name.is_empty() {
        body["name"] = json!(name);
    }
    Some(body)
}

/// 错误说明里万一带出邀请码就打码，绝不把它显示出来。
pub fn sanitize_error(raw: &str, code: &str) -> String {
    let code = code.trim();
    if code.is_empty() { raw.to_string() } else { raw.replace(code, "***") }
}

/// 是不是只用 Bot Token 直连（没走中转）而且已经配了。
pub fn has_direct_bot(status: &Value) -> bool {
    status.get("relay").is_none_or(Value::is_null) && status.get("configured").and_then(Value::as_bool) == Some(true)
}

/// 走中转而且中转那边有 Bot。
pub fn has_relay_bot(status: &Value) -> bool {
    status.get("relay").is_some_and(|relay| !relay.is_null()) && status.get("bot").is_some_and(|bot| !bot.is_null())
}

/// 链接只放行 http(s)，别的协议不打开。
pub fn is_web_link(link: &str) -> bool {
    let link = link.trim();
    link.starts_with("https://") || link.starts_with("http://")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portrait_clients_toggle_without_duplicates() {
        let selected = vec!["codex".to_string()];
        assert_eq!(toggle_member(&selected, "codex", true), vec!["codex"]);
        assert_eq!(toggle_member(&selected, "claude-code", true), vec!["codex", "claude-code"]);
        assert!(toggle_member(&selected, "codex", false).is_empty());
        assert_eq!(toggle_member(&selected, "pi", false), vec!["codex"]);
    }

    #[test]
    fn policy_patch_only_touches_known_fields() {
        let current = json!({ "policy": { "enabled": false, "viewT3": true, "allowedProjects": ["a"] }, "projects": [] });
        let next = apply_policy_patch(&current, &json!({ "enabled": true, "allowedProjects": ["b", "c"], "allowedSenders": ["x"], "bogus": 1 }));
        assert_eq!(next["policy"]["enabled"], json!(true));
        assert_eq!(next["policy"]["viewT3"], json!(true));
        assert_eq!(next["policy"]["allowedProjects"], json!(["b", "c"]));
        assert!(next["policy"].get("allowedSenders").is_none() && next["policy"].get("bogus").is_none());
        assert_eq!(current["policy"]["enabled"], json!(false));
        assert!(policy_flag(&next, "enabled") && !policy_flag(&next, "browse"));
    }

    #[test]
    fn search_state_reads_active_and_keys() {
        let settings = json!({ "active": "tavily", "providers": { "exa": { "hasKey": false }, "tavily": { "hasKey": true } } });
        assert_eq!(search_active_name(&settings), Some("Tavily"));
        assert!(search_has_key(&settings, "tavily") && !search_has_key(&settings, "exa"));
        assert_eq!(search_active_name(&json!({ "active": null })), None);
    }

    #[test]
    fn relay_devices_and_switcher() {
        let relay = json!({
            "url": "https://relay.example",
            "pinned": false,
            "devices": [ { "name": "本机", "online": true, "self": true }, { "name": "Mac", "online": false, "self": false } ]
        });
        assert_eq!(relay_devices_line(&relay, "本机", "离线"), "本机（本机）、Mac（离线）");
        assert_eq!(relay_devices_line(&json!({ "devices": [] }), "本机", "离线"), "—");
        let directory = json!({ "relays": [ { "id": "hk", "label": "香港", "url": "u" }, { "id": "us", "label": "美国", "url": "v" } ], "default": "hk", "current": "us" });
        let options = relay_options(&directory, "自动");
        assert_eq!(options[0], ("auto".to_string(), "自动（香港）".to_string()));
        assert_eq!(options.len(), 3);
        assert_eq!(relay_value(&relay, &directory), "auto");
        let pinned = json!({ "pinned": true });
        assert_eq!(relay_value(&pinned, &directory), "us");
        assert_eq!(relay_value(&pinned, &json!({ "relays": [], "default": "hk", "current": null })), "auto");
        assert_eq!(relay_current_label(&relay, &directory), "美国");
        assert_eq!(relay_current_label(&relay, &json!({ "relays": [], "current": null })), "https://relay.example");
    }

    #[test]
    fn enroll_needs_url_and_code_and_never_echoes_the_code() {
        assert!(enroll_body(&EnrollInput { url: " ", code: "abc", name: "" }).is_none());
        assert!(enroll_body(&EnrollInput { url: "https://r", code: "  ", name: "" }).is_none());
        let body = enroll_body(&EnrollInput { url: " https://r ", code: " abc ", name: " 我的 Mac " }).unwrap();
        assert_eq!(body, json!({ "action": "enroll-relay", "url": "https://r", "code": "abc", "name": "我的 Mac" }));
        assert!(enroll_body(&EnrollInput { url: "https://r", code: "abc", name: " " }).unwrap().get("name").is_none());
        assert_eq!(sanitize_error("邀请码 abc 已过期", "abc"), "邀请码 *** 已过期");
        assert_eq!(sanitize_error("没有邀请码", ""), "没有邀请码");
    }

    #[test]
    fn telegram_modes_follow_relay_and_token() {
        assert!(has_direct_bot(&json!({ "relay": null, "configured": true })));
        assert!(!has_direct_bot(&json!({ "relay": { "url": "u" }, "configured": true })));
        assert!(has_relay_bot(&json!({ "relay": { "url": "u" }, "bot": { "username": "b" } })));
        assert!(!has_relay_bot(&json!({ "relay": null, "bot": { "username": "b" } })));
        assert_eq!(connection_key("ok"), "telegramConnOk");
        assert_eq!(connection_key("whatever"), "telegramConnOff");
        assert!(is_web_link("https://t.me/x") && !is_web_link("file:///etc/passwd") && !is_web_link("javascript:1"));
    }
}
