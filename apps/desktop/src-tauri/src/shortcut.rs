use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};
pub use you_brain_desktop_core::shortcut::*;

pub fn to_shortcut(parsed: &ParsedShortcut, macos: bool) -> Shortcut {
    let mut modifiers = Modifiers::empty();
    for modifier in &parsed.modifiers {
        modifiers |= match modifier {
            NamedModifier::CmdOrCtrl => {
                if macos {
                    Modifiers::SUPER
                } else {
                    Modifiers::CONTROL
                }
            }
            NamedModifier::Command | NamedModifier::Super => Modifiers::SUPER,
            NamedModifier::Control => Modifiers::CONTROL,
            NamedModifier::Alt => Modifiers::ALT,
            NamedModifier::Shift => Modifiers::SHIFT,
        };
    }
    let code = match parsed.key {
        Hotkey::Letter(letter) => letter_code(letter),
        Hotkey::Digit(digit) => digit_code(digit),
        Hotkey::Function(number) => function_code(number),
    };
    let modifiers = if modifiers.is_empty() {
        None
    } else {
        Some(modifiers)
    };
    Shortcut::new(modifiers, code)
}

fn letter_code(letter: char) -> Code {
    match letter.to_ascii_uppercase() {
        'A' => Code::KeyA,
        'B' => Code::KeyB,
        'C' => Code::KeyC,
        'D' => Code::KeyD,
        'E' => Code::KeyE,
        'F' => Code::KeyF,
        'G' => Code::KeyG,
        'H' => Code::KeyH,
        'I' => Code::KeyI,
        'J' => Code::KeyJ,
        'K' => Code::KeyK,
        'L' => Code::KeyL,
        'M' => Code::KeyM,
        'N' => Code::KeyN,
        'O' => Code::KeyO,
        'P' => Code::KeyP,
        'Q' => Code::KeyQ,
        'R' => Code::KeyR,
        'S' => Code::KeyS,
        'T' => Code::KeyT,
        'U' => Code::KeyU,
        'V' => Code::KeyV,
        'W' => Code::KeyW,
        'X' => Code::KeyX,
        'Y' => Code::KeyY,
        'Z' => Code::KeyZ,
        _ => Code::KeyY,
    }
}

fn digit_code(digit: u8) -> Code {
    match digit {
        0 => Code::Digit0,
        1 => Code::Digit1,
        2 => Code::Digit2,
        3 => Code::Digit3,
        4 => Code::Digit4,
        5 => Code::Digit5,
        6 => Code::Digit6,
        7 => Code::Digit7,
        8 => Code::Digit8,
        _ => Code::Digit9,
    }
}

fn function_code(number: u8) -> Code {
    match number {
        1 => Code::F1,
        2 => Code::F2,
        3 => Code::F3,
        4 => Code::F4,
        5 => Code::F5,
        6 => Code::F6,
        7 => Code::F7,
        8 => Code::F8,
        9 => Code::F9,
        10 => Code::F10,
        11 => Code::F11,
        _ => Code::F12,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cmd_or_ctrl_follows_the_platform() {
        let parsed = parse_shortcut(DEFAULT_SHORTCUT).unwrap();
        let macos = to_shortcut(&parsed, true);
        let other = to_shortcut(&parsed, false);
        assert_eq!(macos.mods, Modifiers::SUPER | Modifiers::SHIFT);
        assert_eq!(other.mods, Modifiers::CONTROL | Modifiers::SHIFT);
        assert_eq!(macos.key, Code::KeyY);
    }
}
