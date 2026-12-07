//! 按键编码。可打印字符不在这里处理，交给输入法（insertText）送达，避免和中文输入冲突。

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

pub fn encode(k: &KeyInput, app_cursor: bool) -> Option<Vec<u8>> {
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
    let bytes = match k.key {
        "enter" => if k.alt { b"\x1b\r".to_vec() } else { b"\r".to_vec() },
        "backspace" => match (k.control, k.alt) {
            (true, _) => vec![0x08],
            (_, true) => b"\x1b\x7f".to_vec(),
            _ => vec![0x7f],
        },
        "tab" => if k.shift { b"\x1b[Z".to_vec() } else { b"\t".to_vec() },
        "escape" => vec![0x1b],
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
        "f1" => if m > 1 { format!("\x1b[1;{m}P").into_bytes() } else { b"\x1bOP".to_vec() },
        "f2" => if m > 1 { format!("\x1b[1;{m}Q").into_bytes() } else { b"\x1bOQ".to_vec() },
        "f3" => if m > 1 { format!("\x1b[1;{m}R").into_bytes() } else { b"\x1bOR".to_vec() },
        "f4" => if m > 1 { format!("\x1b[1;{m}S").into_bytes() } else { b"\x1bOS".to_vec() },
        "f5" => tilde(15),
        "f6" => tilde(17),
        "f7" => tilde(18),
        "f8" => tilde(19),
        "f9" => tilde(20),
        "f10" => tilde(21),
        "f11" => tilde(23),
        "f12" => tilde(24),
        "space" if k.control => vec![0],
        key if k.control => {
            let mut chars = key.chars();
            let (Some(c), None) = (chars.next(), chars.next()) else { return None };
            let byte = match c {
                'a'..='z' => c as u8 - b'a' + 1,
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
        // Option 作 Meta：只处理 ASCII 字母数字，其余交给系统输入（Option 组合出的特殊字符）。
        key if k.alt && key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric() => {
            let c = if k.shift { key.to_ascii_uppercase() } else { key.to_string() };
            [b"\x1b".as_slice(), c.as_bytes()].concat()
        }
        _ => return None,
    };
    Some(bytes)
}

/// 括号粘贴：程序开了 2004 模式就包起来，并去掉内容里的结束标记，防止粘贴内容提前结束粘贴。
pub fn paste(text: &str, bracketed: bool) -> Vec<u8> {
    let normalized = text.replace("\r\n", "\r").replace('\n', "\r");
    if bracketed {
        let cleaned = normalized.replace("\x1b[201~", "");
        format!("\x1b[200~{cleaned}\x1b[201~").into_bytes()
    } else {
        normalized.into_bytes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(key: &str) -> KeyInput<'_> {
        KeyInput { key, control: false, alt: false, shift: false }
    }

    #[test]
    fn plain_keys() {
        assert_eq!(encode(&key("enter"), false).unwrap(), b"\r");
        assert_eq!(encode(&key("backspace"), false).unwrap(), b"\x7f");
        assert_eq!(encode(&key("escape"), false).unwrap(), b"\x1b");
        assert_eq!(encode(&key("pageup"), false).unwrap(), b"\x1b[5~");
    }

    #[test]
    fn arrows_follow_cursor_mode_and_modifiers() {
        assert_eq!(encode(&key("up"), false).unwrap(), b"\x1b[A");
        assert_eq!(encode(&key("up"), true).unwrap(), b"\x1bOA");
        let shift_up = KeyInput { shift: true, ..key("up") };
        assert_eq!(encode(&shift_up, true).unwrap(), b"\x1b[1;2A");
        let shift_tab = KeyInput { shift: true, ..key("tab") };
        assert_eq!(encode(&shift_tab, false).unwrap(), b"\x1b[Z");
    }

    #[test]
    fn control_and_alt_combos() {
        let ctrl_c = KeyInput { control: true, ..key("c") };
        assert_eq!(encode(&ctrl_c, false).unwrap(), vec![3]);
        let alt_b = KeyInput { alt: true, ..key("b") };
        assert_eq!(encode(&alt_b, false).unwrap(), b"\x1bb");
        // 普通字符交给输入法。
        assert!(encode(&key("a"), false).is_none());
        assert!(encode(&key("space"), false).is_none());
    }

    #[test]
    fn bracketed_paste_strips_end_marker() {
        assert_eq!(paste("a\nb", false), b"a\rb");
        assert_eq!(paste("x\x1b[201~y", true), b"\x1b[200~xy\x1b[201~");
    }
}
