//! 「账号与设备」分区的规则：Google 账号状态、设备列表、角色候选、中转设备。
//! 对照网页 `lib/drive-state.ts`、`pages/settings/account-model.ts`、`pages/devices/logic.ts`、`pages/devices.tsx`。

use std::collections::HashSet;

use serde_json::Value;

use crate::todos::logic::parse_iso_ms;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DriveState {
    Checking,
    SignedOut,
    Offline,
    Connected,
}

/// 账号邮箱去掉空白；空串表示没有登录账号（`driveEmail`）。
pub fn drive_email(email: Option<&str>) -> String {
    email.map(str::trim).unwrap_or("").to_string()
}

/// 可达性未知算「检查中」而不是失败；可达就是已连接，不管邮箱（`driveState`）。
pub fn drive_state(reachable: Option<bool>, email: &str) -> DriveState {
    match reachable {
        None => DriveState::Checking,
        Some(true) => DriveState::Connected,
        Some(false) if email.is_empty() => DriveState::SignedOut,
        Some(false) => DriveState::Offline,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Neutral,
    Accent,
    Success,
    Danger,
}

#[derive(Debug, PartialEq, Eq)]
pub struct AccountView {
    pub chip_tone: Tone,
    pub chip_key: &'static str,
    /// 有值时显示它而不是邮箱。
    pub email_key: Option<&'static str>,
    pub email: String,
    /// 登录按钮；已连接时没有（账号正在使用）。
    pub login_key: Option<&'static str>,
    /// 已登录账号时提供「切换」和「退出」。
    pub manage: bool,
}

pub fn account_view(state: DriveState, email: &str) -> AccountView {
    let shown = if email.is_empty() { "-".to_string() } else { email.to_string() };
    match state {
        DriveState::Connected => AccountView { chip_tone: Tone::Success, chip_key: "driveOk", email_key: None, email: shown, login_key: None, manage: true },
        DriveState::Offline => AccountView { chip_tone: Tone::Danger, chip_key: "driveDown", email_key: None, email: shown, login_key: Some("signInAgain"), manage: true },
        DriveState::SignedOut => AccountView { chip_tone: Tone::Neutral, chip_key: "accountSignedOut", email_key: Some("notSignedIn"), email: "-".into(), login_key: Some("signInGoogle"), manage: false },
        DriveState::Checking => AccountView { chip_tone: Tone::Neutral, chip_key: "accountChecking", email_key: None, email: "-".into(), login_key: None, manage: false },
    }
}

/// 状态里的登录提示（`status.login`）：授权链接和可选的隧道命令。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LoginHint {
    pub authorization_url: String,
    pub tunnel: Option<String>,
}

pub fn parse_login(status: &Value) -> Option<LoginHint> {
    let login = status.get("login").filter(|login| login.is_object())?;
    let url = login.get("authorizationUrl")?.as_str()?.trim();
    // 只打开 http(s) 链接。
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return None;
    }
    let tunnel = login.get("tunnel").and_then(Value::as_str).map(str::trim).filter(|tunnel| !tunnel.is_empty()).map(str::to_string);
    Some(LoginHint { authorization_url: url.to_string(), tunnel })
}

// ---- 设备 ----

/// 最后心跳不到 10 分钟算在线。
pub const ONLINE_MS: i64 = 10 * 60 * 1000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub platform: String,
    pub app_version: String,
    pub capabilities: Vec<String>,
    pub last_seen_at: String,
    pub last_active_at: String,
}

/// 解析 `/api/devices`，缺字段的条目跳过。
pub fn parse_devices(value: &Value) -> Vec<Device> {
    let text = |item: &Value, key: &str| item.get(key).and_then(Value::as_str).map(str::to_string);
    value
        .get("devices")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    Some(Device {
                        id: text(item, "deviceId")?,
                        name: text(item, "displayName")?,
                        kind: text(item, "kind").unwrap_or_default(),
                        platform: text(item, "platform").unwrap_or_default(),
                        app_version: text(item, "appVersion").unwrap_or_default(),
                        capabilities: item.get("capabilities").and_then(Value::as_array).map(|caps| caps.iter().filter_map(|cap| cap.as_str().map(str::to_string)).collect()).unwrap_or_default(),
                        last_seen_at: text(item, "lastSeenAt").unwrap_or_default(),
                        last_active_at: text(item, "lastActiveAt").unwrap_or_default(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 从没有真实使用记录（纪元或读不出的时间）的设备不显示「最近活动」。
pub fn has_recorded_activity(last_active_at: &str) -> bool {
    parse_iso_ms(last_active_at).is_some_and(|ms| ms > 0)
}

pub fn is_device_online(last_seen_at: &str, now_ms: i64) -> bool {
    let Some(seen) = parse_iso_ms(last_seen_at) else { return false };
    let age = now_ms - seen;
    age < 0 || age < ONLINE_MS
}

/// 本机排第一，其余保持 daemon 给的顺序（`orderDevices`）。
pub fn order_devices(devices: &[Device], local_id: Option<&str>) -> Vec<Device> {
    let Some(local_id) = local_id.filter(|id| !id.is_empty()) else { return devices.to_vec() };
    let (mut local, rest): (Vec<_>, Vec<_>) = devices.iter().cloned().partition(|device| device.id == local_id);
    local.extend(rest);
    local
}

/// 角色候选：声明了「整理」能力的设备；当前负责人始终保留；没人声明时所有设备都能选（`roleCandidates`，只有主设备角色）。
pub fn main_candidates(devices: &[Device], current: Option<&str>) -> Vec<Device> {
    let capable: Vec<Device> = devices.iter().filter(|device| device.capabilities.iter().any(|cap| cap == "consolidate")).cloned().collect();
    let mut base = if capable.is_empty() { devices.to_vec() } else { capable };
    if let Some(current) = current.filter(|id| !id.is_empty())
        && !base.iter().any(|device| device.id == current)
        && let Some(found) = devices.iter().find(|device| device.id == current)
    {
        base.insert(0, found.clone());
    }
    base
}

pub fn device_label(id: &str, devices: &[Device]) -> String {
    devices.iter().find(|device| device.id == id).map_or_else(|| id.to_string(), |device| device.name.clone())
}

/// 只有一台设备时提示怎么添加第二台。
pub fn show_add_device_hint(count: usize) -> bool {
    count == 1
}

pub fn kind_key(kind: &str) -> &'static str {
    match kind {
        "server" => "kindServer",
        "virtual" => "kindVirtual",
        _ => "kindDesktop",
    }
}

pub fn platform_key(platform: &str) -> &'static str {
    match platform {
        "linux" => "platformLinux",
        "bot" => "platformBot",
        _ => "platformDarwin",
    }
}

pub fn capability_key(capability: &str) -> &'static str {
    match capability {
        "refine" => "capRefine",
        "consolidate" => "capConsolidate",
        _ => "capCapture",
    }
}

/// 设备图标（`tile.tsx` 的 `DEVICE_ICON`）。
pub fn device_icon(kind: &str) -> &'static str {
    match kind {
        "server" => "server",
        "virtual" => "globe",
        _ => "laptop",
    }
}

// ---- 中转里的设备 ----

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayPeer {
    pub id: String,
    pub name: String,
    pub online: bool,
    pub is_self: bool,
    pub enrolled: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Relay {
    pub enrolled: bool,
    pub devices: Vec<RelayPeer>,
}

pub fn parse_relay(value: &Value) -> Relay {
    let flag = |item: &Value, key: &str| item.get(key).and_then(Value::as_bool).unwrap_or(false);
    Relay {
        enrolled: flag(value, "enrolled"),
        devices: value
            .get("devices")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        Some(RelayPeer {
                            id: item.get("id")?.as_str()?.to_string(),
                            name: item.get("name")?.as_str()?.to_string(),
                            online: flag(item, "online"),
                            is_self: flag(item, "self"),
                            enrolled: flag(item, "enrolled"),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default(),
    }
}

/// 已信任的设备；字段缺失（旧 daemon）返回 None，此时不显示信任按钮。
pub fn parse_trusted(value: &Value) -> Option<HashSet<String>> {
    Some(value.get("trustedDeviceIds")?.as_array()?.iter().filter_map(|id| id.as_str().map(str::to_string)).collect())
}

pub const HIDDEN_PEERS_PREF: &str = "you-brain.devices.hidden-relay-peers";

pub fn read_hidden_peers(value: Option<&str>) -> HashSet<String> {
    serde_json::from_str::<Value>(value.unwrap_or("[]"))
        .ok()
        .and_then(|parsed| parsed.as_array().map(|items| items.iter().filter_map(|id| id.as_str().map(str::to_string)).collect()))
        .unwrap_or_default()
}

/// 隐藏列表写回偏好的值（排序后写，输出稳定）。
pub fn hidden_peers_value(hidden: &HashSet<String>) -> String {
    let mut ids: Vec<&String> = hidden.iter().collect();
    ids.sort();
    serde_json::to_string(&ids).unwrap_or_else(|_| "[]".into())
}

/// 只有离线的别台设备可以隐藏。
pub fn can_hide_peer(peer: &RelayPeer) -> bool {
    !peer.is_self && !peer.online
}

pub fn is_peer_visible(peer: &RelayPeer, hidden: &HashSet<String>) -> bool {
    !can_hide_peer(peer) || !hidden.contains(&peer.id)
}

/// 云盘设备列表里没有、只在中转里的设备（`extraRelayPeers`）。
pub fn extra_peers<'a>(ordered: &[Device], relay: &'a Relay, hidden: &HashSet<String>) -> Vec<&'a RelayPeer> {
    let known: HashSet<&str> = ordered.iter().map(|device| device.id.as_str()).collect();
    relay.devices.iter().filter(|peer| !known.contains(peer.id.as_str()) && (!peer.is_self || ordered.is_empty()) && is_peer_visible(peer, hidden)).collect()
}

/// 要不要显示「信任」按钮：别台设备、已入网、信任名单可读且还没信任。
pub fn show_trust_button(is_self: bool, enrolled: bool, trusted: Option<&HashSet<String>>, id: &str) -> bool {
    !is_self && enrolled && trusted.is_some_and(|trusted| !trusted.contains(id))
}

/// 改名：多余空白合成一个并去掉首尾（`submit` 里的 `replace(/\s+/gu, " ").trim()`）。
pub fn clean_device_name(draft: &str) -> String {
    draft.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub const DEVICE_NAME_MAX: usize = 40;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn device(id: &str, caps: &[&str]) -> Device {
        Device { id: id.into(), name: id.to_uppercase(), kind: "desktop".into(), platform: "darwin".into(), app_version: "0.1.0".into(), capabilities: caps.iter().map(|cap| cap.to_string()).collect(), last_seen_at: "2026-12-09T10:00:00.000Z".into(), last_active_at: "1970-01-01T00:00:00.000Z".into() }
    }

    #[test]
    fn drive_state_follows_reachability_then_email() {
        assert_eq!(drive_state(None, "a@b.c"), DriveState::Checking);
        assert_eq!(drive_state(Some(true), ""), DriveState::Connected);
        assert_eq!(drive_state(Some(false), ""), DriveState::SignedOut);
        assert_eq!(drive_state(Some(false), "a@b.c"), DriveState::Offline);
        assert_eq!(drive_email(Some("  a@b.c ")), "a@b.c");
        assert_eq!(drive_email(None), "");
    }

    #[test]
    fn account_view_offers_the_right_actions() {
        let connected = account_view(DriveState::Connected, "a@b.c");
        assert!(connected.manage && connected.login_key.is_none());
        let offline = account_view(DriveState::Offline, "a@b.c");
        assert!(offline.manage && offline.login_key == Some("signInAgain") && offline.chip_tone == Tone::Danger);
        let out = account_view(DriveState::SignedOut, "");
        assert!(!out.manage && out.login_key == Some("signInGoogle") && out.email_key == Some("notSignedIn"));
        assert_eq!(account_view(DriveState::Checking, "").email, "-");
        assert_eq!(account_view(DriveState::Connected, "").email, "-");
    }

    #[test]
    fn login_hint_only_accepts_web_links() {
        let status = json!({ "login": { "authorizationUrl": "https://accounts.example/auth?x=1", "tunnel": " ssh -L 1:2 " } });
        assert_eq!(parse_login(&status), Some(LoginHint { authorization_url: "https://accounts.example/auth?x=1".into(), tunnel: Some("ssh -L 1:2".into()) }));
        assert_eq!(parse_login(&json!({ "login": { "authorizationUrl": "file:///etc/passwd" } })), None);
        assert_eq!(parse_login(&json!({ "login": null })), None);
        assert_eq!(parse_login(&json!({})), None);
    }

    #[test]
    fn devices_parse_and_order() {
        let parsed = parse_devices(&json!({ "devices": [
            { "deviceId": "a", "displayName": "A", "kind": "server", "platform": "linux", "appVersion": "1", "capabilities": ["capture", "consolidate"], "lastSeenAt": "2026-12-09T10:00:00Z", "lastActiveAt": "2026-12-09T09:00:00Z" },
            { "deviceId": "b" }
        ] }));
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].capabilities, ["capture", "consolidate"]);
        let list = vec![device("a", &[]), device("b", &[]), device("c", &[])];
        let ordered: Vec<_> = order_devices(&list, Some("c")).into_iter().map(|device| device.id).collect();
        assert_eq!(ordered, ["c", "a", "b"]);
        assert_eq!(order_devices(&list, None).len(), 3);
    }

    #[test]
    fn online_means_a_recent_heartbeat() {
        let now = parse_iso_ms("2026-12-09T10:09:00Z").unwrap();
        assert!(is_device_online("2026-12-09T10:00:00Z", now));
        assert!(!is_device_online("2026-12-09T09:58:00Z", now));
        assert!(is_device_online("2026-12-09T10:20:00Z", now), "时钟偏快算在线");
        assert!(!is_device_online("garbage", now));
        assert!(!has_recorded_activity("1970-01-01T00:00:00.000Z"));
        assert!(has_recorded_activity("2026-12-09T09:00:00Z"));
        assert!(!has_recorded_activity("x"));
    }

    #[test]
    fn main_role_candidates() {
        let list = vec![device("a", &["capture"]), device("b", &["capture", "consolidate"])];
        assert_eq!(main_candidates(&list, None).iter().map(|d| d.id.as_str()).collect::<Vec<_>>(), ["b"]);
        // 当前负责人即使没有能力也留在列表里。
        assert_eq!(main_candidates(&list, Some("a")).iter().map(|d| d.id.as_str()).collect::<Vec<_>>(), ["a", "b"]);
        // 没人声明能力时都能选。
        let none = vec![device("a", &["capture"]), device("b", &[])];
        assert_eq!(main_candidates(&none, None).len(), 2);
        assert_eq!(device_label("a", &list), "A");
        assert_eq!(device_label("zzz", &list), "zzz");
        assert!(show_add_device_hint(1) && !show_add_device_hint(2) && !show_add_device_hint(0));
    }

    #[test]
    fn labels_fall_back_like_the_web() {
        assert_eq!((kind_key("server"), kind_key("virtual"), kind_key("x")), ("kindServer", "kindVirtual", "kindDesktop"));
        assert_eq!((platform_key("linux"), platform_key("bot"), platform_key("darwin")), ("platformLinux", "platformBot", "platformDarwin"));
        assert_eq!((capability_key("refine"), capability_key("consolidate"), capability_key("capture")), ("capRefine", "capConsolidate", "capCapture"));
        assert_eq!((device_icon("server"), device_icon("virtual"), device_icon("desktop")), ("server", "globe", "laptop"));
    }

    #[test]
    fn relay_peers_extra_hidden_and_trust() {
        let relay = parse_relay(&json!({ "enrolled": true, "devices": [
            { "id": "a", "name": "A", "online": true, "self": true, "enrolled": true },
            { "id": "x", "name": "X", "online": false, "self": false, "enrolled": true },
            { "id": "y", "name": "Y", "online": true, "self": false, "enrolled": false }
        ] }));
        assert!(relay.enrolled && relay.devices.len() == 3);
        let ordered = vec![device("a", &[])];
        let mut hidden = HashSet::new();
        // 云盘里已有 a；x、y 只在中转里。
        assert_eq!(extra_peers(&ordered, &relay, &hidden).iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["x", "y"]);
        hidden.insert("x".to_string());
        hidden.insert("y".to_string());
        // 在线的不能被隐藏。
        assert_eq!(extra_peers(&ordered, &relay, &hidden).iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["y"]);
        // 云盘没有设备时本机的中转条目也显示。
        assert_eq!(extra_peers(&[], &relay, &HashSet::new()).len(), 3);
        assert!(can_hide_peer(&relay.devices[1]) && !can_hide_peer(&relay.devices[0]) && !can_hide_peer(&relay.devices[2]));

        let trusted = parse_trusted(&json!({ "trustedDeviceIds": ["x"] }));
        assert!(parse_trusted(&json!({})).is_none());
        assert!(!show_trust_button(false, true, trusted.as_ref(), "x"));
        assert!(show_trust_button(false, true, trusted.as_ref(), "y"));
        assert!(!show_trust_button(true, true, trusted.as_ref(), "a"));
        assert!(!show_trust_button(false, false, trusted.as_ref(), "y"));
        assert!(!show_trust_button(false, true, None, "y"));
    }

    #[test]
    fn hidden_peers_round_trip() {
        assert!(read_hidden_peers(None).is_empty());
        assert!(read_hidden_peers(Some("not json")).is_empty());
        assert!(read_hidden_peers(Some("{\"a\":1}")).is_empty());
        let hidden = read_hidden_peers(Some(r#"["b","a",3]"#));
        assert_eq!(hidden_peers_value(&hidden), r#"["a","b"]"#);
    }

    #[test]
    fn device_names_collapse_whitespace() {
        assert_eq!(clean_device_name("  我的   Mac \n 办公 "), "我的 Mac 办公");
        assert_eq!(clean_device_name("   "), "");
    }
}
