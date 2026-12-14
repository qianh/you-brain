//! 终端配色。跟 tty7 选的主题走：目前认得 Dracula（色值取自 tty7 程序里的主题表，底色、前景、
//! 光标和它对 OSC 10/11/12 的回答一致）；其他主题用网页终端（xterm.js）的颜色：Tango 16 色、
//! 背景是网页的 `--term-bg`。256 色两者相同，程序用 OSC 改过的颜色优先。

use std::sync::OnceLock;
use std::sync::atomic::{AtomicUsize, Ordering};
use crate::theme::{Atelier, Resolved, ThemeChoice};

use alacritty_terminal::term::color::Colors;
use alacritty_terminal::vte::ansi::{Color, NamedColor, Rgb};

const fn rgb(value: u32) -> Rgb {
    Rgb { r: (value >> 16) as u8, g: (value >> 8) as u8, b: value as u8 }
}

#[derive(Clone, Debug)]
pub struct Theme {
    pub foreground: Rgb,
    pub background: Rgb,
    pub cursor: Rgb,
    /// 光标块里的字。
    pub cursor_accent: Rgb,
    pub selection: Rgb,
    pub selection_alpha: f32,
    /// 终端上浮层（菜单、查找、提示）的边框。
    pub border: Rgb,
    ansi: [Rgb; 16],
}

impl Theme {
    pub fn foreground_rgba(&self) -> u32 {
        let color = self.foreground;
        u32::from_be_bytes([color.r, color.g, color.b, 0xff])
    }

    /// 底色的 `0xRRGGBBAA`（指挥台给终端画外框用）。
    pub fn background_rgba(&self) -> u32 {
        let c = self.background;
        u32::from_be_bytes([c.r, c.g, c.b, 0xff])
    }
}

const fn palette(values: [u32; 16]) -> [Rgb; 16] {
    let mut out = [rgb(0); 16];
    let mut index = 0;
    while index < 16 {
        out[index] = rgb(values[index]);
        index += 1;
    }
    out
}

const WEB: Theme = Theme {
    foreground: rgb(0xe4e4e7),
    background: rgb(0x101014),
    cursor: rgb(0xf4f4f5),
    cursor_accent: rgb(0x000000),
    selection: rgb(0x53617f),
    selection_alpha: 0x99 as f32 / 255.0,
    border: rgb(0x2c2c34),
    ansi: palette([
        0x2e3436, 0xcc0000, 0x4e9a06, 0xc4a000, 0x3465a4, 0x75507b, 0x06989a, 0xd3d7cf,
        0x555753, 0xef2929, 0x8ae234, 0xfce94f, 0x729fcf, 0xad7fa8, 0x34e2e2, 0xeeeeec,
    ]),
};

const DRACULA: Theme = Theme {
    foreground: rgb(0xf8f8f2),
    background: rgb(0x282a36),
    cursor: rgb(0xff79c6),
    cursor_accent: rgb(0x282a36),
    selection: rgb(0x44475a),
    selection_alpha: 1.0,
    border: rgb(0x44475a),
    ansi: palette([
        0x000000, 0xff5555, 0x50fa7b, 0xf1fa8c, 0xbd93f9, 0xff79c6, 0x8be9fd, 0xbbbbbb,
        0x555555, 0xff5555, 0x50fa7b, 0xf1fa8c, 0xcaa9fa, 0xff79c6, 0x8be9fd, 0xffffff,
    ]),
};

fn contrast(a: Rgb, b: Rgb) -> f32 {
    let luminance = |c: Rgb| {
        let channel = |v: u8| {
            let v = v as f32 / 255.0;
            if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
        };
        0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b)
    };
    let (a, b) = (luminance(a), luminance(b));
    (a.max(b) + 0.05) / (a.min(b) + 0.05)
}

/// tty7 的「Legible bright colors」：和底色太接近的亮色（灰字提示常用）往前景色调亮到看得清。
fn legible(mut theme: Theme) -> Theme {
    let (background, foreground) = (theme.background, theme.foreground);
    for color in &mut theme.ansi[8..] {
        let mut step = 0;
        let original = *color;
        while contrast(*color, background) < 3.0 && step < 10 {
            step += 1;
            let mix = |from: u8, to: u8| (from as f32 + (to as f32 - from as f32) * step as f32 / 10.0).round() as u8;
            *color = Rgb { r: mix(original.r, foreground.r), g: mix(original.g, foreground.g), b: mix(original.b, foreground.b) };
        }
    }
    theme
}

fn from_config(config: &serde_json::Value) -> Theme {
    match config.get("theme_preset").and_then(serde_json::Value::as_str) {
        Some("dracula") if config.get("theme_legible_palette").and_then(serde_json::Value::as_bool).unwrap_or(true) => legible(DRACULA),
        Some("dracula") => DRACULA,
        _ => WEB,
    }
}

static SELECTED: AtomicUsize = AtomicUsize::new(0);

pub fn set_appearance(theme: Resolved) {
    let index = match theme {
        Resolved::Atelier(preset) => ThemeChoice::ALL.iter().position(|choice| *choice == ThemeChoice::Atelier(preset)).unwrap(),
        _ => 0,
    };
    SELECTED.store(index, Ordering::Relaxed);
}

fn styled(preset: Atelier, base: &Theme) -> Theme {
    let color = |key| rgb(preset.color(key) >> 8);
    let mut colors = base.clone();
    colors.background = color("term");
    colors.foreground = color("console");
    colors.cursor = color("signal");
    colors.cursor_accent = colors.background;
    colors.selection = colors.cursor;
    colors.selection_alpha = 0.25;
    colors.border = color("muted");
    if preset.light_terminal() {
        colors.ansi = palette([
            0x252521, 0x9f2f23, 0x16623e, 0x835607, 0x26599a, 0x824880, 0x006568, 0x686760,
            0x66655c, 0xae3325, 0x146c45, 0x805403, 0x275f9e, 0x894083, 0x096366, 0x363530,
        ]);
    }
    legible(colors)
}

pub fn theme() -> &'static Theme {
    static THEME: OnceLock<Theme> = OnceLock::new();
    static STYLES: [OnceLock<Theme>; ThemeChoice::ALL.len()] = [const { OnceLock::new() }; ThemeChoice::ALL.len()];
    let base = THEME.get_or_init(|| match super::tty7::config() {
        // 单测不看本机的 tty7 设置。
        Some(config) if !cfg!(test) => from_config(&config),
        _ => WEB,
    });
    let index = SELECTED.load(Ordering::Relaxed);
    match ThemeChoice::ALL[index] {
        ThemeChoice::Atelier(preset) => STYLES[index].get_or_init(|| styled(preset, base)),
        _ => base,
    }
}

/// xterm 画暗淡文字（SGR 2）用一半不透明度。
pub const DIM_OPACITY: f32 = 0.5;

fn indexed(theme: &Theme, index: u8) -> Rgb {
    match index {
        0..=15 => theme.ansi[index as usize],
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
        Color::Indexed(index) => overrides[index as usize].unwrap_or_else(|| indexed(theme(), index)),
        Color::Named(named) => named_rgb(named, overrides),
    }
}

pub fn named_rgb(named: NamedColor, overrides: &Colors) -> Rgb {
    if let Some(rgb) = overrides[named as usize] {
        return rgb;
    }
    let index = named as usize;
    let theme = theme();
    match named {
        NamedColor::Foreground | NamedColor::BrightForeground | NamedColor::DimForeground => theme.foreground,
        NamedColor::Background => theme.background,
        NamedColor::Cursor => theme.cursor,
        _ if index < 16 => theme.ansi[index],
        // DimBlack..DimWhite：没有单独的暗色，用基本色（暗淡靠不透明度）。
        _ => theme.ansi[index.saturating_sub(NamedColor::DimBlack as usize).min(7)],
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
    let theme = theme();
    match index {
        0..=255 => indexed(theme, index as u8),
        i if i == NamedColor::Foreground as usize => theme.foreground,
        i if i == NamedColor::Background as usize => theme.background,
        _ => theme.cursor,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_xterm_palette() {
        assert_eq!(indexed(&WEB, 1), rgb(0xcc0000));
        assert_eq!(indexed(&WEB, 15), rgb(0xeeeeec));
        assert_eq!(indexed(&WEB, 16), rgb(0x000000));
        assert_eq!(indexed(&WEB, 17), rgb(0x00005f));
        assert_eq!(indexed(&WEB, 231), rgb(0xffffff));
        assert_eq!(indexed(&WEB, 232), rgb(0x080808));
        assert_eq!(indexed(&WEB, 255), rgb(0xeeeeee));
    }

    #[test]
    fn atelier_preserves_contrast_on_dark_and_paper_terminals() {
        for choice in ThemeChoice::ALL {
            if let ThemeChoice::Atelier(preset) = choice {
                let theme = styled(preset, &WEB);
                assert!(contrast(theme.background, theme.foreground) >= 4.5);
                assert!(contrast(theme.background, theme.cursor) >= 4.5);
                assert!(theme.ansi[8..].iter().all(|ink| contrast(*ink, theme.background) >= 3.0));
            }
        }
    }

    #[test]
    fn follows_the_tty7_theme() {
        let theme = from_config(&serde_json::json!({ "theme_preset": "dracula", "theme_legible_palette": false }));
        assert_eq!((theme.background, indexed(&theme, 2), indexed(&theme, 8)), (rgb(0x282a36), rgb(0x50fa7b), rgb(0x555555)));
        // 看不清的亮黑调亮，本来就清楚的亮色和基本色不动。
        let theme = from_config(&serde_json::json!({ "theme_preset": "dracula" }));
        assert!(contrast(indexed(&theme, 8), theme.background) >= 3.0);
        assert_eq!((indexed(&theme, 0), indexed(&theme, 10)), (rgb(0x000000), rgb(0x50fa7b)));
        assert_eq!(from_config(&serde_json::json!({ "theme_preset": "harbor" })).background, rgb(0x101014));
        assert_eq!(from_config(&serde_json::json!({})).background, rgb(0x101014));
    }

    #[test]
    fn bold_brightens_only_the_basic_colours() {
        assert_eq!(bold_bright(Color::Indexed(1)), Color::Indexed(9));
        assert_eq!(bold_bright(Color::Indexed(9)), Color::Indexed(9));
        assert_eq!(bold_bright(Color::Named(NamedColor::Red)), Color::Named(NamedColor::BrightRed));
        assert_eq!(bold_bright(Color::Named(NamedColor::Foreground)), Color::Named(NamedColor::Foreground));
    }
}
