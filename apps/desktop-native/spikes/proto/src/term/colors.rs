//! 终端调色板：程序用 OSC 改过的颜色优先，其余用默认的 256 色加前景、背景。

use alacritty_terminal::term::color::Colors;
use alacritty_terminal::vte::ansi::{Color, NamedColor, Rgb};

pub const FOREGROUND: Rgb = Rgb { r: 0xd8, g: 0xdb, b: 0xe2 };
pub const BACKGROUND: Rgb = Rgb { r: 0x16, g: 0x18, b: 0x1d };
pub const CURSOR: Rgb = Rgb { r: 0xe6, g: 0xb4, b: 0x50 };

const ANSI: [Rgb; 16] = [
    Rgb { r: 0x1d, g: 0x1f, b: 0x21 },
    Rgb { r: 0xe0, g: 0x6c, b: 0x75 },
    Rgb { r: 0x98, g: 0xc3, b: 0x79 },
    Rgb { r: 0xe5, g: 0xc0, b: 0x7b },
    Rgb { r: 0x61, g: 0xaf, b: 0xef },
    Rgb { r: 0xc6, g: 0x78, b: 0xdd },
    Rgb { r: 0x56, g: 0xb6, b: 0xc2 },
    Rgb { r: 0xab, g: 0xb2, b: 0xbf },
    Rgb { r: 0x5c, g: 0x63, b: 0x70 },
    Rgb { r: 0xef, g: 0x87, b: 0x8f },
    Rgb { r: 0xb5, g: 0xe0, b: 0x95 },
    Rgb { r: 0xf0, g: 0xd1, b: 0x97 },
    Rgb { r: 0x89, g: 0xc4, b: 0xf7 },
    Rgb { r: 0xd7, g: 0x9b, b: 0xea },
    Rgb { r: 0x7f, g: 0xd1, b: 0xdb },
    Rgb { r: 0xf2, g: 0xf4, b: 0xf8 },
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

fn dim(c: Rgb) -> Rgb {
    Rgb { r: (c.r as u16 * 2 / 3) as u8, g: (c.g as u16 * 2 / 3) as u8, b: (c.b as u16 * 2 / 3) as u8 }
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
        NamedColor::Foreground | NamedColor::BrightForeground => FOREGROUND,
        NamedColor::DimForeground => dim(FOREGROUND),
        NamedColor::Background => BACKGROUND,
        NamedColor::Cursor => CURSOR,
        _ if index < 16 => ANSI[index],
        // DimBlack..DimWhite 紧跟在 BrightForeground 前面。
        _ => {
            let base = index.saturating_sub(NamedColor::DimBlack as usize).min(7);
            dim(ANSI[base])
        }
    }
}

/// 粗体的基本色显示成亮色，和多数终端一致。
pub fn bold_bright(color: Color) -> Color {
    match color {
        Color::Named(named) if (named as usize) < 8 => Color::Named(named.to_bright()),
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
    fn cube_and_grays() {
        assert_eq!(indexed(16), Rgb { r: 0, g: 0, b: 0 });
        assert_eq!(indexed(231), Rgb { r: 255, g: 255, b: 255 });
        assert_eq!(indexed(232), Rgb { r: 8, g: 8, b: 8 });
    }
}
