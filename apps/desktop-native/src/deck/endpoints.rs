//! T3 端点和同账号设备（对应 `apps/web/src/lib/t3-endpoints.ts`、`active-device-context.tsx`）：
//! 端点列表、当前端点和设备都和网页用同一批偏好键和规则。

use serde_json::{Value, json};

pub const LOCAL_ID: &str = "local";
pub const DEVICE_PREFIX: &str = "device:";
pub const MAX_ENDPOINTS: usize = 8;
pub const MAX_NAME: usize = 24;
pub const DEVICE_NAME_MAX: usize = 40;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Endpoint {
    pub id: String,
    pub name: String,
    pub url: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AddError {
    InvalidUrl,
    DuplicateUrl,
    Limit,
}

/// 同账号已入网的另一台设备。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub online: bool,
    pub can_t3: bool,
    pub can_rd: bool,
    pub can_browse: bool,
    pub can_todo: bool,
}

/// 只接受本机回环的 HTTP(S) 根地址，规范成 `scheme://host[:port]/`（`normalizeT3Url`）。
pub fn normalize_url(value: &str) -> Option<String> {
    let value = value.trim();
    let (scheme, rest) = value.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    // 只允许根路径，不带参数和锚点。
    let (authority, tail) = match rest.find(['/', '?', '#']) {
        Some(at) => (&rest[..at], &rest[at..]),
        None => (rest, ""),
    };
    if !(tail.is_empty() || tail == "/") || authority.contains('@') || authority.is_empty() {
        return None;
    }
    let (host, port) = if let Some(stripped) = authority.strip_prefix('[') {
        let end = stripped.find(']')?;
        let host = format!("[{}]", &stripped[..end]);
        let after = &stripped[end + 1..];
        let port = match after.strip_prefix(':') {
            Some(port) => Some(port),
            None if after.is_empty() => None,
            None => return None,
        };
        (host, port)
    } else {
        match authority.rsplit_once(':') {
            Some((host, port)) => (host.to_string(), Some(port)),
            None => (authority.to_string(), None),
        }
    };
    let host = host.to_ascii_lowercase();
    if !["127.0.0.1", "localhost", "[::1]"].contains(&host.as_str()) {
        return None;
    }
    let default_port = if scheme == "https" { 443 } else { 80 };
    let port = match port {
        None => None,
        Some("") => None,
        Some(port) => {
            let number: u32 = port.parse().ok().filter(|_| port.chars().all(|c| c.is_ascii_digit()))?;
            if number == 0 || number > 65535 {
                return None;
            }
            (number != default_port).then_some(number)
        }
    };
    Some(match port {
        Some(port) => format!("{scheme}://{host}:{port}/"),
        None => format!("{scheme}://{host}/"),
    })
}

fn strip_controls(raw: &str) -> String {
    raw.chars().filter(|c| !(c.is_control())).collect::<String>().trim().to_string()
}

fn clean_name(raw: &str) -> String {
    strip_controls(raw).chars().take(MAX_NAME).collect()
}

fn host_of(url: &str) -> String {
    let rest = url.split_once("://").map(|(_, rest)| rest).unwrap_or(url);
    rest.trim_end_matches('/').chars().take(MAX_NAME).collect()
}

fn make_id(url: &str, existing: &[String]) -> String {
    let rest = url.split_once("://").map(|(_, rest)| rest).unwrap_or(url).trim_end_matches('/');
    let port = match rest.rsplit_once(':') {
        Some((host, port)) if !host.ends_with('[') && !port.contains(']') => port.to_string(),
        _ => if url.starts_with("https") { "443" } else { "80" }.to_string(),
    };
    let base = format!("ep-{port}");
    if !existing.contains(&base) {
        return base;
    }
    (2..1000).map(|index| format!("{base}-{index}")).find(|candidate| !existing.contains(candidate)).unwrap_or(base)
}

/// 解析偏好里的端点列表：坏数据逐项丢弃，不让整体失败（`parseEndpoints`）。
pub fn parse(raw: Option<&str>, local_url: &str) -> Vec<Endpoint> {
    let Some(items) = raw.and_then(|raw| serde_json::from_str::<Value>(raw).ok()).and_then(|value| value.as_array().cloned())
    else {
        return Vec::new();
    };
    let mut ids = vec![LOCAL_ID.to_string()];
    let mut urls: Vec<String> = normalize_url(local_url).into_iter().collect();
    let mut out = Vec::new();
    for item in items {
        if out.len() >= MAX_ENDPOINTS {
            break;
        }
        let (Some(id), Some(name), Some(url)) = (
            item.get("id").and_then(Value::as_str),
            item.get("name").and_then(Value::as_str),
            item.get("url").and_then(Value::as_str),
        ) else {
            continue;
        };
        let id = strip_controls(id);
        if id.is_empty() || id.chars().count() > 64 || ids.contains(&id) {
            continue;
        }
        let name = clean_name(name);
        let Some(url) = normalize_url(url).filter(|url| !urls.contains(url)) else { continue };
        if name.is_empty() {
            continue;
        }
        ids.push(id.clone());
        urls.push(url.clone());
        out.push(Endpoint { id, name, url });
    }
    out
}

pub fn serialize(list: &[Endpoint]) -> String {
    Value::Array(list.iter().map(|item| json!({ "id": item.id, "name": item.name, "url": item.url })).collect()).to_string()
}

pub fn add(list: &[Endpoint], name: &str, url: &str, local_url: &str) -> Result<Vec<Endpoint>, AddError> {
    if list.len() >= MAX_ENDPOINTS {
        return Err(AddError::Limit);
    }
    let url = normalize_url(url).ok_or(AddError::InvalidUrl)?;
    let local = normalize_url(local_url).unwrap_or_else(|| local_url.to_string());
    if url == local || is_duplicate(&url, list) {
        return Err(AddError::DuplicateUrl);
    }
    let mut existing = vec![LOCAL_ID.to_string()];
    existing.extend(list.iter().map(|item| item.id.clone()));
    let id = make_id(&url, &existing);
    let name = match clean_name(name) {
        name if name.is_empty() => host_of(&url),
        name => name,
    };
    let mut next = list.to_vec();
    next.push(Endpoint { id, name, url });
    Ok(next)
}

pub fn is_duplicate(url: &str, list: &[Endpoint]) -> bool {
    let url = normalize_url(url).unwrap_or_else(|| url.to_string());
    list.iter().any(|item| normalize_url(&item.url).unwrap_or_else(|| item.url.clone()) == url)
}

/// 未知或已删掉的端点回到本机（`resolveActive`）。
pub fn resolve_active(raw: Option<&str>, list: &[Endpoint]) -> String {
    match raw {
        Some(id) if id != LOCAL_ID && list.iter().any(|item| item.id == id) => id.to_string(),
        _ => LOCAL_ID.to_string(),
    }
}

/// `/api/dispatch/devices`：去掉本机和没入网的，排序：在线且开了能力的 → 在线 → 离线 → 名字。
pub fn parse_devices(body: &Value) -> Vec<Device> {
    let mut devices: Vec<Device> = body
        .get("devices")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| item.get("self").and_then(Value::as_bool) != Some(true))
                .filter(|item| item.get("enrolled").and_then(Value::as_bool) == Some(true))
                .filter_map(|item| {
                    let flag = |key: &str| item.pointer(&format!("/dispatch/{key}")).and_then(Value::as_bool) == Some(true);
                    Some(Device {
                        id: item.get("id")?.as_str()?.to_string(),
                        name: item.get("name").and_then(Value::as_str).unwrap_or_default().to_string(),
                        online: item.get("online").and_then(Value::as_bool) == Some(true),
                        can_t3: flag("viewT3"),
                        can_rd: flag("remoteDesktop"),
                        can_browse: flag("browse"),
                        can_todo: flag("enabled"),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    devices.sort_by(|a, b| {
        let ready = |d: &Device| d.online && (d.can_t3 || d.can_todo || d.can_rd);
        ready(b).cmp(&ready(a)).then(b.online.cmp(&a.online)).then_with(|| a.name.cmp(&b.name))
    });
    devices
}

/// 设备改名：空白压成一个空格（`RenameDeviceDialog`）。
pub fn clean_device_name(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_loopback_roots_are_valid() {
        assert_eq!(normalize_url(" http://127.0.0.1:3773 ").as_deref(), Some("http://127.0.0.1:3773/"));
        assert_eq!(normalize_url("http://localhost:80/").as_deref(), Some("http://localhost/"));
        assert_eq!(normalize_url("https://[::1]:8443/").as_deref(), Some("https://[::1]:8443/"));
        assert_eq!(normalize_url("http://LOCALHOST:3000").as_deref(), Some("http://localhost:3000/"));
        for bad in ["http://10.0.0.2:3773/", "ftp://127.0.0.1/", "http://127.0.0.1:3773/chat", "http://127.0.0.1:0/", "http://u:p@127.0.0.1/", "http://127.0.0.1/?a=1", "127.0.0.1:3773"] {
            assert_eq!(normalize_url(bad), None, "{bad}");
        }
    }

    #[test]
    fn parse_drops_bad_and_duplicate_items() {
        let raw = r#"[{"id":"ep-1","name":"A","url":"http://127.0.0.1:1/"},{"id":"ep-1","name":"B","url":"http://127.0.0.1:2/"},
            {"id":"ep-3","name":"C","url":"http://127.0.0.1:3773/"},{"id":"ep-4","name":"","url":"http://127.0.0.1:4/"},
            {"id":"ep-5","name":"E","url":"http://8.8.8.8/"},"x"]"#;
        let list = parse(Some(raw), "http://127.0.0.1:3773/");
        assert_eq!(list, vec![Endpoint { id: "ep-1".into(), name: "A".into(), url: "http://127.0.0.1:1/".into() }]);
        assert!(parse(Some("not json"), "").is_empty());
        assert_eq!(serialize(&list), r#"[{"id":"ep-1","name":"A","url":"http://127.0.0.1:1/"}]"#);
    }

    #[test]
    fn add_checks_url_duplicates_and_limit() {
        let local = "http://127.0.0.1:3773/";
        let list = add(&[], "", "http://127.0.0.1:3774", local).unwrap();
        assert_eq!(list[0], Endpoint { id: "ep-3774".into(), name: "127.0.0.1:3774".into(), url: "http://127.0.0.1:3774/".into() });
        let list = add(&list, "VPS", "http://localhost:3774/", local).unwrap();
        assert_eq!(list[1].id, "ep-3774-2");
        assert_eq!(add(&list, "", "http://127.0.0.1:3774/", local), Err(AddError::DuplicateUrl));
        assert_eq!(add(&list, "", local, local), Err(AddError::DuplicateUrl));
        assert_eq!(add(&list, "", "http://example.com/", local), Err(AddError::InvalidUrl));
        let full: Vec<Endpoint> =
            (0..MAX_ENDPOINTS).map(|i| Endpoint { id: format!("e{i}"), name: "n".into(), url: format!("http://127.0.0.1:{}/", 4000 + i) }).collect();
        assert_eq!(add(&full, "", "http://127.0.0.1:5000/", local), Err(AddError::Limit));
        assert_eq!(resolve_active(Some("ep-3774"), &list), "ep-3774");
        assert_eq!(resolve_active(Some("gone"), &list), LOCAL_ID);
    }

    #[test]
    fn devices_sort_ready_first() {
        let body = json!({"devices": [
            {"id": "me", "name": "Me", "self": true, "enrolled": true, "online": true},
            {"id": "b", "name": "B", "enrolled": true, "online": false, "dispatch": {"viewT3": true}},
            {"id": "c", "name": "C", "enrolled": true, "online": true},
            {"id": "a", "name": "A", "enrolled": true, "online": true, "dispatch": {"viewT3": true, "remoteDesktop": true}},
            {"id": "x", "name": "X", "enrolled": false, "online": true},
        ]});
        let ids: Vec<String> = parse_devices(&body).into_iter().map(|device| device.id).collect();
        assert_eq!(ids, ["a", "c", "b"]);
        assert_eq!(clean_device_name("  Mac   mini \n"), "Mac mini");
    }
}
