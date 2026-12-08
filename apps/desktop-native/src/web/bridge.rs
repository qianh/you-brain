//! 网页经 `window.__TAURI__.core.invoke` 发来的命令。语义和 Tauri 壳 `src-tauri/src/lib.rs` 一致；
//! 只认清单里的命令，其余一律拒绝。来源校验在收消息处（`origin`），只收 daemon 页面本身发来的。

use serde_json::Value;
use you_brain_desktop_core::dsh_cookie;
use you_brain_desktop_core::route::normalize_app_path;

#[derive(Clone, Debug, PartialEq)]
pub enum Command {
    /// 知识库里点本地路径。
    OpenLocalPath(String),
    /// 打开 dsh 页面前清掉旧端口的登录 Cookie，只留这一个名字。
    PrepareDshCookies(String),
    /// 先让网页把没写完的编辑写完再退出。
    Quit,
    /// 网页写完了，真正退出。
    QuitNow,
    /// 托盘面板、提醒弹框请求打开主窗口；原生壳里就是主窗口切到这个路径。
    OpenMainWindow(Option<String>),
    /// 系统选文件夹（或文件）对话框（Tauri dialog 插件的 `open`）。
    PickPaths { directory: bool, multiple: bool },
    /// 提醒弹框处理完队列（或按 Esc）后收起自己。
    HideReminderPopup,
    /// 托盘面板和提醒弹框读静默通知设置。
    GetSilentNotifications,
    /// 托盘面板改静默通知设置（只认托盘面板发来的）。
    SetSilentNotifications(bool),
}

impl Command {
    /// 日志里用的名字，不带参数（路径之类可能是隐私）。
    pub fn name(&self) -> &'static str {
        match self {
            Command::OpenLocalPath(_) => "open_local_path",
            Command::PrepareDshCookies(_) => "prepare_dsh_cookies",
            Command::Quit => "quit",
            Command::QuitNow => "quit_now",
            Command::OpenMainWindow(_) => "open_main_window",
            Command::PickPaths { .. } => "dialog.open",
            Command::HideReminderPopup => "hide_reminder_popup",
            Command::GetSilentNotifications => "get_silent_notifications",
            Command::SetSilentNotifications(_) => "set_silent_notifications",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Invoke {
    pub id: u64,
    pub command: Result<Command, String>,
}

pub fn parse(value: &Value) -> Option<Invoke> {
    let id = value.get("id")?.as_u64()?;
    let name = value.get("command")?.as_str()?;
    let args = value.get("args").cloned().unwrap_or(Value::Null);
    Some(Invoke { id, command: command(name, &args) })
}

fn command(name: &str, args: &Value) -> Result<Command, String> {
    let text = |key: &str| args.get(key).and_then(Value::as_str);
    match name {
        "open_local_path" => text("path").map(|path| Command::OpenLocalPath(path.to_string())).ok_or_else(|| "缺少路径".into()),
        "prepare_dsh_cookies" => match text("keepCookieName") {
            Some(name) if dsh_cookie::is_name(name) => Ok(Command::PrepareDshCookies(name.to_string())),
            _ => Err("无效的 dsh 登录状态名称".into()),
        },
        "quit" => Ok(Command::Quit),
        "quit_now" => Ok(Command::QuitNow),
        "open_main_window" => match text("path") {
            None => Ok(Command::OpenMainWindow(None)),
            Some(raw) => normalize_app_path(raw).map(|path| Command::OpenMainWindow(Some(path))),
        },
        "plugin:dialog|open" => {
            let options = args.get("options").unwrap_or(&Value::Null);
            let flag = |key: &str| options.get(key).and_then(Value::as_bool).unwrap_or(false);
            Ok(Command::PickPaths { directory: flag("directory"), multiple: flag("multiple") })
        }
        "hide_reminder_popup" => Ok(Command::HideReminderPopup),
        "get_silent_notifications" => Ok(Command::GetSilentNotifications),
        "set_silent_notifications" => args
            .get("enabled")
            .and_then(Value::as_bool)
            .map(Command::SetSilentNotifications)
            .ok_or_else(|| "缺少 enabled".into()),
        other => Err(format!("原生外壳不支持命令 {other}")),
    }
}

/// 兑现网页那边的 Promise。
pub fn settle_script(id: u64, result: &Result<Value, String>) -> String {
    let (ok, value) = match result {
        Ok(value) => (true, value.clone()),
        Err(message) => (false, Value::from(message.as_str())),
    };
    format!("window.__uBrainBridge && window.__uBrainBridge.settle({id}, {ok}, {value});")
}

/// 选择结果按 Tauri dialog 的形状：单选给字符串，多选给数组，取消给 null。
pub fn picked(paths: Option<Vec<std::path::PathBuf>>, multiple: bool) -> Value {
    let Some(paths) = paths.filter(|paths| !paths.is_empty()) else { return Value::Null };
    let mut names: Vec<Value> = paths.iter().map(|path| Value::from(path.to_string_lossy().into_owned())).collect();
    if multiple {
        Value::Array(names)
    } else {
        names.swap_remove(0)
    }
}

/// 地址的源（`scheme://host:port`），用来校验消息来自 daemon 页面本身，而不是嵌在里面的
/// T3、dsh 等 iframe（它们也在本机回环，只是端口不同）。
pub fn origin(url: &str) -> Option<&str> {
    let after_scheme = url.find("://")? + 3;
    let end = url[after_scheme..].find(['/', '?', '#']).map_or(url.len(), |at| after_scheme + at);
    (end > after_scheme).then(|| &url[..end])
}

/// 新窗口请求（target=_blank、window.open）只把 http/https 交给系统浏览器。
pub fn is_browser_link(url: &str) -> bool {
    let lower = url.trim_start().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parsed(value: Value) -> Result<Command, String> {
        parse(&value).unwrap().command
    }

    #[test]
    fn parses_the_shell_commands() {
        assert_eq!(parsed(json!({ "id": 1, "command": "open_local_path", "args": { "path": "~/a.md" } })), Ok(Command::OpenLocalPath("~/a.md".into())));
        assert_eq!(parsed(json!({ "id": 2, "command": "quit" })), Ok(Command::Quit));
        assert_eq!(parsed(json!({ "id": 3, "command": "hide_reminder_popup" })), Ok(Command::HideReminderPopup));
        assert_eq!(parsed(json!({ "id": 4, "command": "get_silent_notifications" })), Ok(Command::GetSilentNotifications));
        assert_eq!(parsed(json!({ "id": 5, "command": "set_silent_notifications", "args": { "enabled": true } })), Ok(Command::SetSilentNotifications(true)));
        assert!(parsed(json!({ "id": 6, "command": "set_silent_notifications" })).is_err());
        assert_eq!(parsed(json!({ "id": 3, "command": "quit_now", "args": {} })), Ok(Command::QuitNow));
        assert_eq!(parsed(json!({ "id": 4, "command": "open_main_window", "args": { "path": "/todos" } })), Ok(Command::OpenMainWindow(Some("/todos".into()))));
        assert_eq!(parsed(json!({ "id": 5, "command": "open_main_window" })), Ok(Command::OpenMainWindow(None)));
        assert_eq!(
            parsed(json!({ "id": 6, "command": "plugin:dialog|open", "args": { "options": { "directory": true, "title": "x" } } })),
            Ok(Command::PickPaths { directory: true, multiple: false })
        );
        let keep = format!("{}{}", dsh_cookie::PREFIX, "a".repeat(43));
        assert_eq!(parsed(json!({ "id": 7, "command": "prepare_dsh_cookies", "args": { "keepCookieName": keep } })), Ok(Command::PrepareDshCookies(keep)));
    }

    #[test]
    fn rejects_unknown_commands_and_bad_arguments() {
        assert!(parsed(json!({ "id": 1, "command": "plugin:shell|execute", "args": { "program": "sh" } })).is_err());
        assert!(parsed(json!({ "id": 1, "command": "prepare_dsh_cookies", "args": { "keepCookieName": "login" } })).is_err());
        assert!(parsed(json!({ "id": 1, "command": "open_local_path" })).is_err());
        assert!(parsed(json!({ "id": 1, "command": "open_main_window", "args": { "path": "https://evil.example/" } })).is_err());
        // 没有 id 无从回复，整条丢掉。
        assert_eq!(parse(&json!({ "command": "quit" })), None);
    }

    #[test]
    fn settles_with_json_values() {
        assert_eq!(settle_script(3, &Ok(Value::Null)), "window.__uBrainBridge && window.__uBrainBridge.settle(3, true, null);");
        assert_eq!(
            settle_script(4, &Err("路径\"不存在\"".into())),
            r#"window.__uBrainBridge && window.__uBrainBridge.settle(4, false, "路径\"不存在\"");"#
        );
    }

    #[test]
    fn picked_paths_follow_the_tauri_dialog_shape() {
        use std::path::PathBuf;
        assert_eq!(picked(None, false), Value::Null);
        assert_eq!(picked(Some(vec![]), true), Value::Null);
        assert_eq!(picked(Some(vec![PathBuf::from("/a"), PathBuf::from("/b")]), false), json!("/a"));
        assert_eq!(picked(Some(vec![PathBuf::from("/a")]), true), json!(["/a"]));
    }

    #[test]
    fn origins_separate_the_daemon_page_from_iframes() {
        assert_eq!(origin("http://127.0.0.1:5199/deck?embedded=1"), Some("http://127.0.0.1:5199"));
        assert_eq!(origin("http://127.0.0.1:5199"), Some("http://127.0.0.1:5199"));
        assert_eq!(origin("http://127.0.0.1:5199?x"), Some("http://127.0.0.1:5199"));
        assert_ne!(origin("http://127.0.0.1:41234/t3"), origin("http://127.0.0.1:5199/"));
        assert_eq!(origin("about:blank"), None);
        assert!(is_browser_link("https://example.com"));
        assert!(!is_browser_link("file:///etc/passwd"));
        assert!(!is_browser_link("javascript:alert(1)"));
    }
}
