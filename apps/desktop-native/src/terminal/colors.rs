//! 终端配色，和网页终端（xterm.js）一致：xterm 默认的 16 色（Tango）和 256 色，
//! 前景 `#e4e4e7`、光标 `#f4f4f5`、选区 `#53617f99`，背景用网页的 `--term-bg`。
//! 程序用 OSC 改过的颜色优先。

use alacritty_terminal::term::color::Colors;
use alacritty_terminal::vte::ansi::{Color, NamedColor, Rgb};

const fn rgb(value: u32) -> Rgb {
    Rgb { r: (value >> 16) as u8, g: (value >> 8) as u8, b: value as u8 }
}

pub const FOREGROUND: Rgb = rgb(0xe4e4e7);
/// 网页 `tokens.css` 的 `--term-bg`。
pub const BACKGROUND: Rgb = rgb(0x101014);
pub const CURSOR: Rgb = rgb(0xf4f4f5);
/// 光标块里的字（xterm 默认 `cursorAccent`）。
pub const CURSOR_ACCENT: Rgb = rgb(0x000000);
/// 选区 `#53617f`，不透明度 0x99。
pub const SELECTION: (Rgb, f32) = (rgb(0x53617f), 0x99 as f32 / 255.0);
/// 网页终端外框、悬浮提示的边框（`--term-border`）和文字（`--term-fg`）。
pub const BORDER: Rgb = rgb(0x2c2c34);
pub const FLOAT_TEXT: Rgb = rgb(0xd8d8df);
/// xterm 画暗淡文字（SGR 2）用一半不透明度。
pub const DIM_OPACITY: f32 = 0.5;

const ANSI: [Rgb; 16] = [
    rgb(0x2e3436),
    rgb(0xcc0000),
    rgb(0x4e9a06),
    rgb(0xc4a000),
    rgb(0x3465a4),
    rgb(0x75507b),
    rgb(0x06989a),
    rgb(0xd3d7cf),
    rgb(0x555753),
    rgb(0xef2929),
    rgb(0x8ae234),
    rgb(0xfce94f),
    rgb(0x729fcf),
    rgb(0xad7fa8),
    rgb(0x34e2e2),
    rgb(0xeeeeec),
];

fn indexed(index: u8) -> Rgb {
    match index {
        0..=15 => ANSI[index as usize],
        16..=231 => {
            let i = index - 16;
            let level = |v: u8| if v == 0 { 0 } else { 55 + v * 40 };
            Rgb { r: level(i / 36), g: level((i / 6) % 6), b: level(i % 6) }
        }
        _ => {
            let v = 8 + (index - 232) * 10;
            Rgb { r: v, g: v, b: v }
        }
    }
}

pub fn resolve(color: Color, overrides: &Colors) -> Rgb {
    match color {
        Color::Spec(rgb) => rgb,
        Color::Indexed(index) => overrides[index as usize].unwrap_or_else(|| indexed(index)),
        Color::Named(named) => named_rgb(named, overrides),
    }
}

pub fn named_rgb(named: NamedColor, overrides: &Colors) -> Rgb {
    if let Some(rgb) = overrides[named as usize] {
        return rgb;
    }
    let index = named as usize;
    match named {
        NamedColor::Foreground | NamedColor::BrightForeground | NamedColor::DimForeground => FOREGROUND,
        NamedColor::Background => BACKGROUND,
        NamedColor::Cursor => CURSOR,
        _ if index < 16 => ANSI[index],
        // DimBlack..DimWhite：xterm 没有单独的暗色，用基本色（暗淡靠不透明度）。
        _ => ANSI[index.saturating_sub(NamedColor::DimBlack as usize).min(7)],
    }
}

/// 粗体的基本色显示成亮色（xterm 默认 `drawBoldTextInBrightColors`）。
pub fn bold_bright(color: Color) -> Color {
    match color {
        Color::Named(named) if (named as usize) < 8 => Color::Named(named.to_bright()),
        Color::Indexed(index) if index < 8 => Color::Indexed(index + 8),
        other => other,
    }
}

/// OSC 4/10/11/12 查询用的颜色（下标与 alacritty 的 Colors 一致）。
pub fn for_query(index: usize, overrides: &Colors) -> Rgb {
    if let Some(rgb) = overrides[index] {
        return rgb;
    }
    match index {
        0..=255 => indexed(index as u8),
        i if i == NamedColor::Foreground as usize => FOREGROUND,
        i if i == NamedColor::Background as usize => BACKGROUND,
        _ => CURSOR,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_xterm_palette() {
        assert_eq!(indexed(1), rgb(0xcc0000));
        assert_eq!(indexed(15), rgb(0xeeeeec));
        assert_eq!(indexed(16), rgb(0x000000));
        assert_eq!(indexed(17), rgb(0x00005f));
        assert_eq!(indexed(231), rgb(0xffffff));
        assert_eq!(indexed(232), rgb(0x080808));
        assert_eq!(indexed(255), rgb(0xeeeeee));
    }

    #[test]
    fn bold_brightens_only_the_basic_colours() {
        assert_eq!(bold_bright(Color::Indexed(1)), Color::Indexed(9));
        assert_eq!(bold_bright(Color::Indexed(9)), Color::Indexed(9));
        assert_eq!(bold_bright(Color::Named(NamedColor::Red)), Color::Named(NamedColor::BrightRed));
        assert_eq!(bold_bright(Color::Named(NamedColor::Foreground)), Color::Named(NamedColor::Foreground));
    }
}
