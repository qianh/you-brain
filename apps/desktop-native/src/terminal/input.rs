//! 发给会话的字节：按键编码、粘贴、鼠标上报、`;;` 引用、拖入文件。和网页终端（xterm.js，
//! `macOptionIsMeta`）一致。可打印字符不在这里处理，交给输入法（insertText），避免和中文输入冲突。

use std::time::Duration;

pub struct KeyInput<'a> {
    pub key: &'a str,
    pub control: bool,
    pub alt: bool,
    pub shift: bool,
}

/// xterm 修饰键参数：1 + shift(1) + alt(2) + ctrl(4)。
fn modifier_param(k: &KeyInput) -> u8 {
    1 + k.shift as u8 + (k.alt as u8) * 2 + (k.control as u8) * 4
}

pub fn encode_key(k: &KeyInput, app_cursor: bool) -> Option<Vec<u8>> {
    let m = modifier_param(k);
    let csi_letter = |letter: char| -> Vec<u8> {
        if m > 1 {
            format!("\x1b[1;{m}{letter}").into_bytes()
        } else if app_cursor {
            format!("\x1bO{letter}").into_bytes()
        } else {
            format!("\x1b[{letter}").into_bytes()
        }
    };
    let tilde = |code: u8| -> Vec<u8> {
        if m > 1 { format!("\x1b[{code};{m}~").into_bytes() } else { format!("\x1b[{code}~").into_bytes() }
    };
    let ss3 = |letter: char| -> Vec<u8> {
        if m > 1 { format!("\x1b[1;{m}{letter}").into_bytes() } else { format!("\x1bO{letter}").into_bytes() }
    };
    let bytes = match k.key {
        "enter" => if k.alt { b"\x1b\r".to_vec() } else { b"\r".to_vec() },
        "backspace" => match (k.control, k.alt) {
            (true, _) => vec![0x08],
            (_, true) => b"\x1b\x7f".to_vec(),
            _ => vec![0x7f],
        },
        "tab" => if k.shift { b"\x1b[Z".to_vec() } else { b"\t".to_vec() },
        "escape" => if k.alt { b"\x1b\x1b".to_vec() } else { vec![0x1b] },
        "up" => csi_letter('A'),
        "down" => csi_letter('B'),
        "right" => csi_letter('C'),
        "left" => csi_letter('D'),
        "home" => csi_letter('H'),
        "end" => csi_letter('F'),
        "insert" => tilde(2),
        "delete" => tilde(3),
        "pageup" => tilde(5),
        "pagedown" => tilde(6),
        "f1" => ss3('P'),
        "f2" => ss3('Q'),
        "f3" => ss3('R'),
        "f4" => ss3('S'),
        "f5" => tilde(15),
        "f6" => tilde(17),
        "f7" => tilde(18),
        "f8" => tilde(19),
        "f9" => tilde(20),
        "f10" => tilde(21),
        "f11" => tilde(23),
        "f12" => tilde(24),
        "space" if k.control => vec![0],
        "space" if k.alt => b"\x1b ".to_vec(),
        key if k.control => {
            let mut chars = key.chars();
            let (Some(c), None) = (chars.next(), chars.next()) else { return None };
            let byte = match c.to_ascii_lowercase() {
                c @ 'a'..='z' => c as u8 - b'a' + 1,
                '@' | ' ' | '2' => 0,
                '[' | '3' => 0x1b,
                '\\' | '4' => 0x1c,
                ']' | '5' => 0x1d,
                '^' | '6' => 0x1e,
                '_' | '-' | '7' => 0x1f,
                '8' | '?' => 0x7f,
                _ => return None,
            };
            if k.alt { vec![0x1b, byte] } else { vec![byte] }
        }
        // Option 当 Meta：ESC 加原键（不是 Option 组合出的特殊字符）。
        key if k.alt && key.len() == 1 && key.as_bytes()[0].is_ascii_graphic() => {
            let c = if k.shift { key.to_ascii_uppercase() } else { key.to_string() };
            [b"\x1b".as_slice(), c.as_bytes()].concat()
        }
        _ => return None,
    };
    Some(bytes)
}

/// 粘贴：换行统一成回车；程序开了括号粘贴（2004）就包起来，并去掉内容里的结束标记，
/// 免得粘贴内容提前结束粘贴（同 xterm）。
pub fn paste(text: &str, bracketed: bool) -> Vec<u8> {
    let normalized = text.replace("\r\n", "\r").replace('\n', "\r");
    if bracketed {
        let cleaned = normalized.replace("\x1b[200~", "").replace("\x1b[201~", "");
        format!("\x1b[200~{cleaned}\x1b[201~").into_bytes()
    } else {
        normalized.into_bytes()
    }
}

/// U-Brain 引用的操作符（网页 `deck-terminal-input.ts`）。不用 `@`：`@` 留给各 CLI 自己的文件菜单。
/// 要连敲两个分号：单个符号（以前是 `%`）平时打字会用到，容易误唤起。
/// 两个分号间隔不超过这么久才算连敲。
pub const REFERENCE_DOUBLE: Duration = Duration::from_millis(600);

/// `text` 是不是连敲的第二个分号（半角或全角）；`previous` 是上一次敲给会话的字，`gap` 是距它多久。
pub fn is_reference_trigger(text: &str, enabled: bool, passthrough: bool, previous: &str, gap: Duration) -> bool {
    let semicolon = |value: &str| value == ";" || value == "；";
    enabled && !passthrough && gap <= REFERENCE_DOUBLE && semicolon(text) && semicolon(previous)
}

/// 拖进终端的文件：粘贴原始路径，含空格等字符的加单引号，末尾补一个空格。
/// 含换行等控制字符的不粘贴（返回 `None`）。
pub fn dropped_paths(paths: &[String]) -> Option<String> {
    if paths.is_empty() {
        return None;
    }
    let mut words = Vec::new();
    for path in paths {
        if !path.starts_with('/') || path.chars().any(char::is_control) {
            return None;
        }
        let plain = path.chars().all(|c| c.is_alphanumeric() || matches!(c, '/' | '.' | '_' | '-'));
        words.push(if plain { path.clone() } else { format!("'{}'", path.replace('\'', "'\\''")) });
    }
    Some(format!("{} ", words.join(" ")))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Middle,
    Right,
    WheelUp,
    WheelDown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseAction {
    Press,
    Release,
    /// 按着键拖动（1002/1003）或不按键移动（1003，`button` 为 None）。
    Motion,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MouseMods {
    pub shift: bool,
    pub alt: bool,
    pub control: bool,
}

/// 鼠标上报（xterm 的 1000/1002/1003，编码 SGR 1006、UTF-8 1005 或默认）。`col`、`row` 从 0 起。
pub fn encode_mouse(
    button: Option<MouseButton>,
    action: MouseAction,
    mods: MouseMods,
    col: usize,
    row: usize,
    sgr: bool,
    utf8: bool,
) -> Option<Vec<u8>> {
    let base = match button {
        Some(MouseButton::Left) => 0,
        Some(MouseButton::Middle) => 1,
        Some(MouseButton::Right) => 2,
        Some(MouseButton::WheelUp) => 64,
        Some(MouseButton::WheelDown) => 65,
        None => 3,
    };
    let mut code = base + (mods.shift as u32) * 4 + (mods.alt as u32) * 8 + (mods.control as u32) * 16;
    if action == MouseAction::Motion {
        code += 32;
    }
    let (x, y) = (col + 1, row + 1);
    if sgr {
        let end = if action == MouseAction::Release { 'm' } else { 'M' };
        return Some(format!("\x1b[<{code};{x};{y}{end}").into_bytes());
    }
    // 默认编码没有「哪个键松开」，松开一律报 3。
    if action == MouseAction::Release {
        code = code - base + 3;
    }
    let mut out = b"\x1b[M".to_vec();
    for value in [code as usize + 32, x + 32, y + 32] {
        if utf8 {
            let ch = char::from_u32(value as u32)?;
            let mut buffer = [0; 4];
            out.extend_from_slice(ch.encode_utf8(&mut buffer).as_bytes());
        } else {
            out.push(u8::try_from(value).ok()?);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(key: &str) -> KeyInput<'_> {
        KeyInput { key, control: false, alt: false, shift: false }
    }

    #[test]
    fn plain_keys() {
        assert_eq!(encode_key(&key("enter"), false).unwrap(), b"\r");
        assert_eq!(encode_key(&key("backspace"), false).unwrap(), b"\x7f");
        assert_eq!(encode_key(&key("escape"), false).unwrap(), b"\x1b");
        assert_eq!(encode_key(&key("pageup"), false).unwrap(), b"\x1b[5~");
        assert_eq!(encode_key(&key("f1"), false).unwrap(), b"\x1bOP");
        assert_eq!(encode_key(&key("f5"), false).unwrap(), b"\x1b[15~");
    }

    #[test]
    fn arrows_follow_cursor_mode_and_modifiers() {
        assert_eq!(encode_key(&key("up"), false).unwrap(), b"\x1b[A");
        assert_eq!(encode_key(&key("up"), true).unwrap(), b"\x1bOA");
        assert_eq!(encode_key(&KeyInput { shift: true, ..key("up") }, true).unwrap(), b"\x1b[1;2A");
        assert_eq!(encode_key(&KeyInput { alt: true, ..key("left") }, false).unwrap(), b"\x1b[1;3D");
        assert_eq!(encode_key(&KeyInput { control: true, ..key("f1") }, false).unwrap(), b"\x1b[1;5P");
        assert_eq!(encode_key(&KeyInput { shift: true, ..key("tab") }, false).unwrap(), b"\x1b[Z");
        assert_eq!(encode_key(&KeyInput { shift: true, ..key("delete") }, false).unwrap(), b"\x1b[3;2~");
    }

    #[test]
    fn control_and_alt_combos() {
        assert_eq!(encode_key(&KeyInput { control: true, ..key("c") }, false).unwrap(), vec![3]);
        assert_eq!(encode_key(&KeyInput { control: true, ..key("[") }, false).unwrap(), vec![0x1b]);
        assert_eq!(encode_key(&KeyInput { control: true, alt: true, ..key("a") }, false).unwrap(), vec![0x1b, 1]);
        assert_eq!(encode_key(&KeyInput { alt: true, ..key("b") }, false).unwrap(), b"\x1bb");
        assert_eq!(encode_key(&KeyInput { alt: true, shift: true, ..key("b") }, false).unwrap(), b"\x1bB");
        assert_eq!(encode_key(&KeyInput { alt: true, ..key(".") }, false).unwrap(), b"\x1b.");
        assert_eq!(encode_key(&KeyInput { alt: true, ..key("backspace") }, false).unwrap(), b"\x1b\x7f");
        // 普通字符交给输入法。
        assert!(encode_key(&key("a"), false).is_none());
        assert!(encode_key(&key("space"), false).is_none());
        assert!(encode_key(&KeyInput { shift: true, ..key("a") }, false).is_none());
    }

    #[test]
    fn bracketed_paste_strips_markers() {
        assert_eq!(paste("a\nb\r\nc", false), b"a\rb\rc");
        assert_eq!(paste("x\x1b[201~y", true), b"\x1b[200~xy\x1b[201~");
    }

    #[test]
    fn double_semicolon_opens_the_reference_picker() {
        let quick = Duration::from_millis(100);
        assert!(is_reference_trigger(";", true, false, ";", quick));
        assert!(is_reference_trigger("；", true, false, "；", REFERENCE_DOUBLE));
        assert!(!is_reference_trigger(";", true, false, ";", Duration::from_millis(601)));
        assert!(!is_reference_trigger(";", true, false, "", quick));
        assert!(!is_reference_trigger(";", true, false, "a", quick));
        assert!(!is_reference_trigger("%", true, false, "%", quick));
        assert!(!is_reference_trigger(";", false, false, ";", quick));
        assert!(!is_reference_trigger(";", true, true, ";", quick));
    }

    #[test]
    fn dropped_paths_are_quoted_like_the_web() {
        assert_eq!(dropped_paths(&["/a/b.txt".into()]).as_deref(), Some("/a/b.txt "));
        assert_eq!(dropped_paths(&["/a b/it's.md".into(), "/中文/x".into()]).as_deref(), Some("'/a b/it'\\''s.md' /中文/x "));
        assert_eq!(dropped_paths(&["relative".into()]), None);
        assert_eq!(dropped_paths(&["/a\nb".into()]), None);
        assert_eq!(dropped_paths(&[]), None);
    }

    #[test]
    fn mouse_reports() {
        let none = MouseMods::default();
        assert_eq!(encode_mouse(Some(MouseButton::Left), MouseAction::Press, none, 0, 0, true, false).unwrap(), b"\x1b[<0;1;1M");
        assert_eq!(encode_mouse(Some(MouseButton::Left), MouseAction::Release, none, 4, 2, true, false).unwrap(), b"\x1b[<0;5;3m");
        assert_eq!(encode_mouse(Some(MouseButton::Left), MouseAction::Motion, none, 0, 0, true, false).unwrap(), b"\x1b[<32;1;1M");
        assert_eq!(encode_mouse(Some(MouseButton::WheelUp), MouseAction::Press, MouseMods { control: true, ..none }, 1, 1, true, false).unwrap(), b"\x1b[<80;2;2M");
        assert_eq!(encode_mouse(Some(MouseButton::Left), MouseAction::Press, none, 0, 0, false, false).unwrap(), b"\x1b[M !!");
        assert_eq!(encode_mouse(Some(MouseButton::Right), MouseAction::Release, none, 0, 0, false, false).unwrap(), b"\x1b[M#!!");
        // 默认编码超过 223 列报不了。
        assert!(encode_mouse(Some(MouseButton::Left), MouseAction::Press, none, 300, 0, false, false).is_none());
        assert_eq!(encode_mouse(Some(MouseButton::Left), MouseAction::Press, none, 300, 0, false, true).unwrap(), "\x1b[M \u{14d}!".as_bytes());
    }
}
