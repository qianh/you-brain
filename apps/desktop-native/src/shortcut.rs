//! 唤出托盘面板的全局快捷键。写法和优先级（共享配置 > 本机设置 > 默认 ⌘⇧Y）用 desktop-core 的规则，
//! 和 Tauri 壳一致；这里只把解析结果换成 global-hotkey 的按键并注册。

use global_hotkey::hotkey::HotKey;
use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
use you_brain_desktop_core::shortcut::{Hotkey, NamedModifier, ParsedShortcut, parse_shortcut};

/// 换成 global-hotkey 认的写法（`super+shift+KeyY`）再交给它解析。CmdOrCtrl 在 macOS 上是 ⌘。
pub fn to_hotkey(parsed: &ParsedShortcut) -> Option<HotKey> {
    let mut parts: Vec<String> = parsed
        .modifiers
        .iter()
        .map(|modifier| {
            match modifier {
                NamedModifier::CmdOrCtrl | NamedModifier::Command | NamedModifier::Super => "super",
                NamedModifier::Control => "control",
                NamedModifier::Alt => "alt",
                NamedModifier::Shift => "shift",
            }
            .to_string()
        })
        .collect();
    parts.push(match parsed.key {
        Hotkey::Letter(letter) => format!("Key{}", letter.to_ascii_uppercase()),
        Hotkey::Digit(digit) => format!("Digit{digit}"),
        Hotkey::Function(number) => format!("F{number}"),
    });
    parts.join("+").parse().ok()
}

pub struct GlobalShortcut {
    manager: Option<GlobalHotKeyManager>,
    current: Option<(String, HotKey)>,
}

impl GlobalShortcut {
    /// 必须在主线程建（macOS 的热键挂在主线程的事件循环上）。
    pub fn new() -> Self {
        let manager = GlobalHotKeyManager::new().map_err(|error| eprintln!("u-brain-native: 全局快捷键不可用：{error}")).ok();
        Self { manager, current: None }
    }

    /// 换成新的快捷键；和现在的一样就不动。注册失败（比如 U-Brain.app 已经占着）只记日志。
    pub fn set(&mut self, text: &str) {
        if self.current.as_ref().is_some_and(|(current, _)| current == text) {
            return;
        }
        let Some(manager) = &self.manager else { return };
        let Some(hotkey) = parse_shortcut(text).ok().as_ref().and_then(to_hotkey) else {
            eprintln!("u-brain-native: 忽略无法解析的快捷键 {text}");
            return;
        };
        if let Some((_, old)) = self.current.take() {
            let _ = manager.unregister(old);
        }
        match manager.register(hotkey) {
            Ok(()) => self.current = Some((text.to_string(), hotkey)),
            Err(error) => eprintln!("u-brain-native: 注册快捷键 {text} 失败：{error}"),
        }
    }

    /// 这段时间里按下过快捷键没有（只算按下，不算松开）。
    pub fn pressed(&self) -> bool {
        let Some((_, hotkey)) = &self.current else {
            while GlobalHotKeyEvent::receiver().try_recv().is_ok() {}
            return false;
        };
        let mut pressed = false;
        while let Ok(event) = GlobalHotKeyEvent::receiver().try_recv() {
            pressed |= event.id() == hotkey.id() && event.state() == HotKeyState::Pressed;
        }
        pressed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use global_hotkey::hotkey::{Code, Modifiers};
    use you_brain_desktop_core::shortcut::DEFAULT_SHORTCUT;

    fn hotkey(text: &str) -> HotKey {
        to_hotkey(&parse_shortcut(text).unwrap()).unwrap()
    }

    #[test]
    fn default_shortcut_is_command_shift_y() {
        assert_eq!(hotkey(DEFAULT_SHORTCUT), HotKey::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyY));
    }

    #[test]
    fn converts_every_key_kind() {
        assert_eq!(hotkey("ctrl+alt+F5"), HotKey::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::F5));
        assert_eq!(hotkey("Super+Digit1"), HotKey::new(Some(Modifiers::SUPER), Code::Digit1));
        assert_eq!(hotkey("Cmd+k"), HotKey::new(Some(Modifiers::SUPER), Code::KeyK));
    }
}
