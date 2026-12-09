//! 本机 tty7 的设置和资源：命令提示、Tab 补全、历史搜索、Option 键、命令完成通知、链接、铃声、
//! 滚动和鼠标都跟 tty7 的设置一致；历史和补全规格直接用 tty7 的。

use std::path::PathBuf;
use std::time::Duration;

use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Notify {
    Never,
    Unfocused,
    Always,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Prefs {
    /// 灰字历史建议（tty7 的 `prompt_editor`）。
    pub hints: bool,
    pub tab_completion: bool,
    pub history_search: bool,
    pub option_as_alt: bool,
    pub notify: Notify,
    pub notify_after: Duration,
    /// 输出里的网址悬停出下划线、⌘ 点击打开（tty7「Detect URLs」）。
    pub detect_urls: bool,
    /// ⌘ 点击文件路径时运行的命令，可用 `{path}`、`{line}`、`{column}`；没填用默认应用。
    pub file_command: Option<String>,
    /// 双击选整个网址（路径和括号对由终端本身按词选）。
    pub smart_select: bool,
    /// 鼠标滚轮一格缓动到位；触控板不受影响。
    pub smooth_scroll: bool,
    pub bell_visual: bool,
    pub bell_audible: bool,
    pub hide_mouse_while_typing: bool,
}

impl Default for Prefs {
    /// 没装 tty7 或读不到设置时：提示和菜单照开，Option 当 Meta（同网页终端的 `macOptionIsMeta`）。
    fn default() -> Self {
        Self {
            hints: true,
            tab_completion: true,
            history_search: true,
            option_as_alt: true,
            notify: Notify::Unfocused,
            notify_after: Duration::from_secs(10),
            detect_urls: true,
            file_command: None,
            smart_select: true,
            smooth_scroll: true,
            bell_visual: true,
            bell_audible: false,
            hide_mouse_while_typing: true,
        }
    }
}

pub fn config_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("TTY7_CONFIG_DIR").filter(|dir| !dir.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config/tty7"))
}

pub fn parse_prefs(config: &Value) -> Prefs {
    let defaults = Prefs::default();
    let flag = |key: &str, default: bool| config.get(key).and_then(Value::as_bool).unwrap_or(default);
    // tty7：Tab 补全和历史搜索都要提示编辑器开着，关掉时这两个键归 shell。
    let editor = flag("prompt_editor", true);
    Prefs {
        hints: editor,
        tab_completion: editor && flag("tab_completion", true),
        history_search: editor && flag("history_search", true),
        option_as_alt: flag("macos_option_as_alt", defaults.option_as_alt),
        notify: match config.get("notify_on_command_finish").and_then(Value::as_str) {
            Some("never") => Notify::Never,
            Some("always") => Notify::Always,
            _ => Notify::Unfocused,
        },
        notify_after: config
            .get("notify_threshold_secs")
            .and_then(Value::as_f64)
            .filter(|secs| *secs >= 0.0)
            .map(Duration::from_secs_f64)
            .unwrap_or(defaults.notify_after),
        detect_urls: flag("link_url", defaults.detect_urls),
        file_command: config.get("link_file_command").and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()).map(String::from),
        smart_select: flag("smart_select", defaults.smart_select),
        smooth_scroll: flag("smooth_scroll", defaults.smooth_scroll),
        bell_visual: config.get("bell").and_then(Value::as_str).map_or(defaults.bell_visual, |bell| matches!(bell, "visual" | "both")),
        bell_audible: config.get("bell").and_then(Value::as_str).map_or(defaults.bell_audible, |bell| matches!(bell, "audible" | "both")),
        hide_mouse_while_typing: flag("mouse_hide_while_typing", defaults.hide_mouse_while_typing),
    }
}

/// tty7 的 `config.json`；没装或读不到时为 `None`。
pub fn config() -> Option<Value> {
    let bytes = std::fs::read(config_dir()?.join("config.json")).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn load_prefs() -> Prefs {
    config().map(|config| parse_prefs(&config)).unwrap_or_default()
}

pub fn history_file() -> Option<PathBuf> {
    config_dir().map(|dir| dir.join("history"))
}

/// tty7 安装目录里的补全规格（Fig 格式，一个命令一个 JSON）。先顺着命令行工具的链接找，
/// 再找默认安装位置。
pub fn completions_dir() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(home) = std::env::var_os("HOME") {
        if let Ok(cli) = std::fs::canonicalize(PathBuf::from(home).join(".local/bin/tty7")) {
            // …/tty7.app/Contents/MacOS/tty7 → …/tty7.app/Contents/Resources/completions
            if let Some(contents) = cli.parent().and_then(|macos| macos.parent()) {
                candidates.push(contents.join("Resources/completions"));
            }
        }
    }
    candidates.push(PathBuf::from("/Applications/tty7.app/Contents/Resources/completions"));
    candidates.into_iter().find(|dir| dir.is_dir())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn follows_tty7_settings() {
        let prefs = parse_prefs(&json!({
            "prompt_editor": true, "tab_completion": false, "history_search": true,
            "macos_option_as_alt": false, "notify_on_command_finish": "always", "notify_threshold_secs": 3
        }));
        assert!(prefs.hints && !prefs.tab_completion && prefs.history_search && !prefs.option_as_alt);
        assert_eq!((prefs.notify, prefs.notify_after), (Notify::Always, Duration::from_secs(3)));
        // 提示编辑器关了，Tab 和 Ctrl+R 都还给 shell。
        let prefs = parse_prefs(&json!({ "prompt_editor": false, "tab_completion": true, "history_search": true }));
        assert!(!prefs.hints && !prefs.tab_completion && !prefs.history_search);
        let prefs = parse_prefs(&json!({
            "link_url": false, "link_file_command": "code -g {path}:{line}", "smart_select": false,
            "smooth_scroll": false, "bell": "both", "mouse_hide_while_typing": false
        }));
        assert!(!prefs.detect_urls && !prefs.smart_select && !prefs.smooth_scroll && !prefs.hide_mouse_while_typing);
        assert!(prefs.bell_visual && prefs.bell_audible);
        assert_eq!(prefs.file_command.as_deref(), Some("code -g {path}:{line}"));
        let silent = parse_prefs(&json!({ "bell": "none", "link_file_command": null }));
        assert!(!silent.bell_visual && !silent.bell_audible && silent.file_command.is_none());
        // 缺的项用默认值。
        assert_eq!(parse_prefs(&json!({})), Prefs::default());
    }
}
