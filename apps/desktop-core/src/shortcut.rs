//! 全局快捷键的文本格式（Tauri 壳和原生壳共用）：解析 `CmdOrCtrl+Shift+Y` 这类写法，
//! 以及共享配置和本机设置谁优先。各壳自己把解析结果换成所用快捷键库的类型。

pub const DEFAULT_SHORTCUT: &str = "CmdOrCtrl+Shift+Y";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedShortcut {
    pub modifiers: Vec<NamedModifier>,
    pub key: Hotkey,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NamedModifier {
    CmdOrCtrl,
    Command,
    Control,
    Alt,
    Shift,
    Super,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hotkey {
    Letter(char),
    Digit(u8),
    Function(u8),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShortcutError {
    Empty,
    MissingKey,
    UnknownToken,
}

pub fn effective_shortcut(shared: Option<&str>, local: Option<&str>) -> String {
    for candidate in [shared, local] {
        if let Some(value) = nonempty(candidate) {
            if parse_shortcut(value).is_ok() {
                return value.to_string();
            }
        }
    }
    DEFAULT_SHORTCUT.to_string()
}

pub fn parse_shortcut(input: &str) -> Result<ParsedShortcut, ShortcutError> {
    let tokens: Vec<&str> = input
        .split('+')
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .collect();
    if tokens.is_empty() {
        return Err(ShortcutError::Empty);
    }
    let mut modifiers = Vec::new();
    let mut key = None;
    for token in tokens {
        if let Some(modifier) = parse_modifier(token) {
            modifiers.push(modifier);
            continue;
        }
        if key.is_some() {
            return Err(ShortcutError::UnknownToken);
        }
        key = Some(parse_key(token).ok_or(ShortcutError::UnknownToken)?);
    }
    Ok(ParsedShortcut {
        modifiers,
        key: key.ok_or(ShortcutError::MissingKey)?,
    })
}

fn parse_modifier(token: &str) -> Option<NamedModifier> {
    match token.to_ascii_lowercase().as_str() {
        "cmdorctrl" | "commandorcontrol" => Some(NamedModifier::CmdOrCtrl),
        "cmd" | "command" => Some(NamedModifier::Command),
        "super" | "meta" => Some(NamedModifier::Super),
        "ctrl" | "control" => Some(NamedModifier::Control),
        "alt" | "option" => Some(NamedModifier::Alt),
        "shift" => Some(NamedModifier::Shift),
        _ => None,
    }
}

fn parse_key(token: &str) -> Option<Hotkey> {
    let token = token.trim();
    if token.len() == 1 {
        let ch = token.chars().next()?;
        if ch.is_ascii_alphabetic() {
            return Some(Hotkey::Letter(ch.to_ascii_uppercase()));
        }
        if ch.is_ascii_digit() {
            return Some(Hotkey::Digit(ch.to_digit(10)? as u8));
        }
        return None;
    }
    let lower = token.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("key") {
        let mut chars = rest.chars();
        let letter = chars.next()?;
        if chars.next().is_none() && letter.is_ascii_alphabetic() {
            return Some(Hotkey::Letter(letter.to_ascii_uppercase()));
        }
    }
    if let Some(rest) = lower.strip_prefix("digit") {
        if rest.len() == 1 {
            return Some(Hotkey::Digit(rest.chars().next()?.to_digit(10)? as u8));
        }
    }
    if let Some(rest) = lower.strip_prefix('f') {
        let number: u8 = rest.parse().ok()?;
        if (1..=12).contains(&number) {
            return Some(Hotkey::Function(number));
        }
    }
    None
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_default_shortcut() {
        let parsed = parse_shortcut(DEFAULT_SHORTCUT).unwrap();
        assert_eq!(
            parsed.modifiers,
            vec![NamedModifier::CmdOrCtrl, NamedModifier::Shift]
        );
        assert_eq!(parsed.key, Hotkey::Letter('Y'));
    }

    #[test]
    fn accepts_tauri_and_compact_spellings() {
        let tauri = parse_shortcut("CommandOrControl+Shift+KeyY").unwrap();
        assert_eq!(tauri.key, Hotkey::Letter('Y'));
        let compact = parse_shortcut("ctrl+alt+F5").unwrap();
        assert_eq!(
            compact.modifiers,
            vec![NamedModifier::Control, NamedModifier::Alt]
        );
        assert_eq!(compact.key, Hotkey::Function(5));
        let digit = parse_shortcut("Super+Digit1").unwrap();
        assert_eq!(digit.key, Hotkey::Digit(1));
    }

    #[test]
    fn rejects_incomplete_shortcuts() {
        assert_eq!(parse_shortcut("   ").unwrap_err(), ShortcutError::Empty);
        assert_eq!(
            parse_shortcut("Shift").unwrap_err(),
            ShortcutError::MissingKey
        );
        assert!(parse_shortcut("Ctrl+Nope").is_err());
    }

    #[test]
    fn shared_config_wins_when_it_is_usable() {
        assert_eq!(
            effective_shortcut(Some("Ctrl+Alt+Y"), Some("Alt+KeyK")),
            "Ctrl+Alt+Y"
        );
        assert_eq!(effective_shortcut(Some(""), Some("Alt+KeyK")), "Alt+KeyK");
        assert_eq!(
            effective_shortcut(Some("not a shortcut"), Some("")),
            DEFAULT_SHORTCUT
        );
    }
}
