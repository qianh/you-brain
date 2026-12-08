//! 本机 tty7 的设置和资源：命令提示、Tab 补全、历史搜索、Option 键、命令完成通知都跟 tty7 的
//! 设置一致（tty7「设置 → 提示符与命令历史」）；历史和补全规格直接用 tty7 的。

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
    }
}

pub fn load_prefs() -> Prefs {
    config_dir()
        .and_then(|dir| std::fs::read(dir.join("config.json")).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .map(|config| parse_prefs(&config))
        .unwrap_or_default()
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
        // 缺的项用默认值。
        assert_eq!(parse_prefs(&json!({})), Prefs::default());
    }
}
