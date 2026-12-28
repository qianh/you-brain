//! 主题：读网页存在 ui-prefs 里的 `you-brain-theme`，原生部分用和网页一样的颜色
//! （取自 `apps/web/src/styles/tokens.css`）。

/// 网页保存主题选择的偏好键（`apps/web/src/lib/theme.ts` 的 `THEME_STORAGE_KEY`）。
pub const THEME_PREF_KEY: &str = "you-brain-theme";

use std::sync::LazyLock;

pub const GLASS_PREF_KEY: &str = "you-brain.glass-mode";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum GlassMode {
    #[default]
    Frosted,
    Liquid,
}

impl GlassMode {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "frosted" => Some(Self::Frosted),
            "liquid" => Some(Self::Liquid),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Frosted => "frosted",
            Self::Liquid => "liquid",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Atelier(&'static str);

static ATELIER: LazyLock<serde_json::Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../packages/core/src/deck/atelier.json")).expect("invalid atelier palette")
});

impl Atelier {
    pub fn data(self) -> &'static serde_json::Value {
        &ATELIER[self.0]
    }

    pub fn value(self, key: &str) -> &'static str {
        self.data()[key].as_str().expect("missing atelier value")
    }

    pub fn color(self, key: &str) -> u32 {
        let rgb = u32::from_str_radix(&self.value(key)[1..], 16).expect("invalid atelier color");
        (rgb << 8) | 0xff
    }

    fn is_dark(self) -> bool {
        self.data()["dark"].as_bool().expect("missing atelier appearance")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ThemeChoice {
    System,
    Light,
    Dark,
    Dopamine,
    Aurora,
    Obsidian,
    Celadon,
    Sandstone,
    Atelier(Atelier),
}

impl ThemeChoice {
    pub const ALL: [Self; 20] = [
        Self::System,
        Self::Light,
        Self::Dark,
        Self::Atelier(Atelier("ebony")),
        Self::Atelier(Atelier("jade")),
        Self::Atelier(Atelier("abyss")),
        Self::Atelier(Atelier("bordeaux")),
        Self::Atelier(Atelier("stardust")),
        Self::Atelier(Atelier("darkroom")),
        Self::Atelier(Atelier("porcelain")),
        Self::Atelier(Atelier("titanium")),
        Self::Atelier(Atelier("bamboo")),
        Self::Atelier(Atelier("iris")),
        Self::Atelier(Atelier("glacier")),
        Self::Atelier(Atelier("vermilion")),
        Self::Dopamine,
        Self::Aurora,
        Self::Obsidian,
        Self::Celadon,
        Self::Sandstone,
    ];

    pub fn groups(english: bool) -> [(&'static str, &'static [Self]); 4] {
        let names = if english { ["Essentials", "Dark", "Light", "More"] } else { ["基础主题", "深色", "浅色", "更多"] };
        [(names[0], &Self::ALL[..3]), (names[1], &Self::ALL[3..9]), (names[2], &Self::ALL[9..15]), (names[3], &Self::ALL[15..])]
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Light => "light",
            Self::Dark => "dark",
            Self::Dopamine => "dopamine",
            Self::Aurora => "aurora",
            Self::Obsidian => "obsidian",
            Self::Celadon => "celadon",
            Self::Sandstone => "sandstone",
            Self::Atelier(preset) => preset.0,
        }
    }

    pub fn label(self, english: bool) -> &'static str {
        match self {
            Self::System => if english { "System" } else { "跟随系统" },
            Self::Light => if english { "Light" } else { "雾蓝" },
            Self::Dark => if english { "Dark" } else { "深夜" },
            Self::Dopamine => if english { "Dopamine" } else { "多巴胺" },
            Self::Aurora => if english { "Aurora" } else { "极光" },
            Self::Obsidian => if english { "Obsidian" } else { "黑金" },
            Self::Celadon => if english { "Celadon" } else { "天青" },
            Self::Sandstone => if english { "Sandstone" } else { "砂岩" },
            Self::Atelier(preset) => preset.value(if english { "en" } else { "zh" }),
        }
    }

    pub fn subtitle(self, language: crate::topbar::Language) -> String {
        let key = match self {
            Self::System => "themeSubSystem",
            Self::Light => "themeSubLight",
            Self::Dark => "themeSubDark",
            Self::Dopamine => "themeSubDopamine",
            Self::Aurora => "themeSubAurora",
            Self::Obsidian => "themeSubObsidian",
            Self::Celadon => "themeSubCeladon",
            Self::Sandstone => "themeSubSandstone",
            Self::Atelier(preset) => return preset.value(if language == crate::topbar::Language::En { "detail" } else { "subtitle" }).to_string(),
        };
        crate::settings::t(language, key, &[])
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Resolved {
    Light,
    Dark,
    Dopamine,
    Aurora,
    Obsidian,
    Celadon,
    Sandstone,
    Atelier(Atelier),
}

impl Resolved {
    pub fn light_rail(self) -> bool {
        matches!(self, Self::Light) || matches!(self, Self::Atelier(preset) if !preset.is_dark() && preset.0 != "vermilion")
    }

    #[cfg(test)]
    fn all() -> impl Iterator<Item = Self> {
        ThemeChoice::ALL.into_iter().skip(1).map(|choice| resolve(choice, false))
    }

    pub fn is_dark(self) -> bool {
        match self {
            Self::Atelier(preset) => preset.is_dark(),
            _ => matches!(self, Self::Dark | Self::Aurora | Self::Obsidian),
        }
    }

    /// 和网页 `ResolvedTheme`、T3 / DSH 注入脚本认的主题名一致。
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Dark => "dark",
            Self::Dopamine => "dopamine",
            Self::Aurora => "aurora",
            Self::Obsidian => "obsidian",
            Self::Celadon => "celadon",
            Self::Sandstone => "sandstone",
            Self::Atelier(preset) => preset.0,
        }
    }
}

impl ThemeChoice {
    /// 下一个主题（⌘⇧T 轮换）：跟随系统 → 浅色 → … → 砂岩 → 回到跟随系统。
    pub fn next(self) -> Self {
        let index = Self::ALL.iter().position(|choice| *choice == self).unwrap_or(0);
        Self::ALL[(index + 1) % Self::ALL.len()]
    }
}

/// 没设过或认不出的值按「跟随系统」，和网页的 `parseThemeChoice` 一致。
pub fn parse_choice(value: Option<&str>) -> ThemeChoice {
    ThemeChoice::ALL.into_iter().find(|choice| Some(choice.as_str()) == value).unwrap_or(ThemeChoice::System)
}

pub fn resolve(choice: ThemeChoice, system_dark: bool) -> Resolved {
    match choice {
        ThemeChoice::Light => Resolved::Light,
        ThemeChoice::Dark => Resolved::Dark,
        ThemeChoice::Dopamine => Resolved::Dopamine,
        ThemeChoice::Aurora => Resolved::Aurora,
        ThemeChoice::Obsidian => Resolved::Obsidian,
        ThemeChoice::Celadon => Resolved::Celadon,
        ThemeChoice::Sandstone => Resolved::Sandstone,
        ThemeChoice::Atelier(preset) => Resolved::Atelier(preset),
        ThemeChoice::System if system_dark => Resolved::Dark,
        ThemeChoice::System => Resolved::Light,
    }
}

/// 颜色都是 0xRRGGBBAA，名字对应 `tokens.css` 里的变量。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Palette {
    pub theme: Resolved,
    pub glass: GlassMode,
    /// 窗口外框（左侧导航栏、标题栏）的底色，比内容卡片深一档，把层次分开。
    pub chrome: u32,
    pub rail: u32,
    pub highlight: u32,
    pub bg: u32,
    pub surface: u32,
    pub surface_2: u32,
    pub surface_3: u32,
    pub hover: u32,
    pub pressed: u32,
    pub border: u32,
    pub border_strong: u32,
    pub text: u32,
    pub text_2: u32,
    pub text_3: u32,
    pub accent: u32,
    pub accent_soft: u32,
    pub success: u32,
    pub warn: u32,
    pub danger: u32,
    pub danger_text: u32,
    pub danger_soft: u32,
    pub success_text: u32,
    pub success_soft: u32,
    pub warn_text: u32,
    pub warn_soft: u32,
    /// 开关打开时的底色（`--accent-solid`）。
    pub accent_solid: u32,
    /// 实心强调色上的文字/图标色（`--on-accent`）：浅色背景的主按钮使用深色文字。
    pub on_accent: u32,
    /// 分段控件选中项的底：浅色系是白底加描边和浅阴影，深色系是 `surface-3`（`segmented.css`）。
    pub raised: bool,
    /// 弹框背后的遮罩（`--scrim`）。
    pub scrim: u32,
    /// 弹框阴影的颜色（`--shadow-pop`）。
    pub shadow_pop: u32,
}

impl Palette {
    pub fn rail_gradient(self) -> (u32, u32) {
        match self.theme {
            Resolved::Light => (0xcee3f5ff, 0xc6e5e1ff),
            Resolved::Dark => (0x37304fff, 0x191b28ff),
            _ => (self.rail, self.rail),
        }
    }

    pub fn canvas(self) -> u32 {
        match self.theme {
            Resolved::Light => 0xf9fcfeff,
            Resolved::Dark => 0x191a24ff,
            theme if theme.is_dark() => self.bg,
            _ => self.surface,
        }
    }
}

pub fn palette(theme: Resolved) -> Palette {
    match theme {
        Resolved::Atelier(preset) => {
            static PALETTES: LazyLock<Vec<Palette>> = LazyLock::new(|| {
                ThemeChoice::ALL.into_iter().filter_map(|choice| match choice {
                    ThemeChoice::Atelier(preset) => Some(atelier_palette(preset)),
                    _ => None,
                }).collect()
            });
            *PALETTES.iter().find(|colors| colors.theme == Resolved::Atelier(preset)).unwrap()
        }
        Resolved::Light => Palette {
            theme,
            glass: GlassMode::Frosted,
            chrome: 0xdce9f3ff,
            rail: 0xdceaf5ff,
            highlight: 0x175983ff,
            bg: 0xf1f6faff,
            surface: 0xffffffff,
            surface_2: 0xebf2f7ff,
            surface_3: 0xdeebf3ff,
            hover: 0x1a55790e,
            pressed: 0x1a557919,
            border: 0xdbe5edff,
            border_strong: 0xafc4d4ff,
            text: 0x162e43ff,
            text_2: 0x425b70ff,
            text_3: 0x536d80ff,
            accent: 0x165f8eff,
            accent_soft: 0x17659017,
            success: 0x5b8a74ff,
            warn: 0xae7d53ff,
            danger: 0xd64545ff,
            danger_text: 0xb33232ff,
            danger_soft: 0xd645451a,
            success_text: 0x3a6b54ff,
            success_soft: 0x5b8a741f,
            warn_text: 0x82552cff,
            warn_soft: 0xae7d5321,
            accent_solid: 0x176590ff,
            on_accent: 0xffffffff,
            raised: true,
            scrim: 0x0e243c54,
            shadow_pop: 0x1437501a,
        },
        Resolved::Dopamine => Palette {
            theme,
            glass: GlassMode::Frosted,
            chrome: 0xf6e1d3ff,
            rail: 0x50233eff,
            highlight: 0xffbacfff,
            bg: 0xfcefe4ff,
            surface: 0xfff9f4ff,
            surface_2: 0xfbe7ecff,
            surface_3: 0xf6d7e1ff,
            hover: 0xcc2f690f,
            pressed: 0xcc2f691c,
            border: 0x6e28501c,
            border_strong: 0x6e285038,
            text: 0x2b1a33ff,
            text_2: 0x5f4a68ff,
            text_3: 0x755d7cff,
            accent: 0xb3235bff,
            accent_soft: 0xcc2f691c,
            success: 0x1fb57aff,
            warn: 0xff9a1fff,
            danger: 0xf0505aff,
            danger_text: 0xb8262fff,
            danger_soft: 0xf0505a1f,
            success_text: 0x096747ff,
            success_soft: 0x1fb57a21,
            warn_text: 0x904e00ff,
            warn_soft: 0xff9a1f26,
            accent_solid: 0xcc2f69ff,
            on_accent: 0xffffffff,
            raised: true,
            scrim: 0x2b1a3361,
            shadow_pop: 0x6e285026,
        },
        Resolved::Celadon => Palette {
            theme,
            glass: GlassMode::Frosted,
            chrome: 0xdde7e4ff,
            rail: 0x103835ff,
            highlight: 0x95efd0ff,
            bg: 0xf6f9f8ff,
            surface: 0xffffffff,
            surface_2: 0xe7efecff,
            surface_3: 0xd1e4dcff,
            hover: 0x00685310,
            pressed: 0x00685320,
            border: 0x143f3823,
            border_strong: 0x143f3840,
            text: 0x112a29ff,
            text_2: 0x385550ff,
            text_3: 0x526c66ff,
            accent: 0x006653ff,
            accent_soft: 0x0089631c,
            success: 0x15803dff,
            warn: 0xc2780eff,
            danger: 0xc93b3bff,
            danger_text: 0xa62929ff,
            danger_soft: 0xc93b3b1c,
            success_text: 0x166534ff,
            success_soft: 0x15803d1f,
            warn_text: 0x925706ff,
            warn_soft: 0xc2780e21,
            accent_solid: 0x00745bff,
            on_accent: 0xffffffff,
            raised: true,
            scrim: 0x12241f61,
            shadow_pop: 0x12342c24,
        },
        Resolved::Sandstone => Palette {
            theme,
            glass: GlassMode::Frosted,
            chrome: 0xe7ddd0ff,
            rail: 0x412d29ff,
            highlight: 0xffc391ff,
            bg: 0xf4ede3ff,
            surface: 0xfcf9f4ff,
            surface_2: 0xece2d5ff,
            surface_3: 0xe0d3c2ff,
            hover: 0xb846240e,
            pressed: 0xb846241b,
            border: 0x5436201c,
            border_strong: 0x54362038,
            text: 0x241c16ff,
            text_2: 0x5c4e43ff,
            text_3: 0x736356ff,
            accent: 0xab3f1fff,
            accent_soft: 0xb846241c,
            success: 0x237d4bff,
            warn: 0xc4710cff,
            danger: 0xc4342dff,
            danger_text: 0x9e251fff,
            danger_soft: 0xc4342d1c,
            success_text: 0x1b663cff,
            success_soft: 0x237d4b1f,
            warn_text: 0x965405ff,
            warn_soft: 0xc4710c21,
            accent_solid: 0xab3f1fff,
            on_accent: 0xffffffff,
            raised: true,
            scrim: 0x241c1661,
            shadow_pop: 0x422a1626,
        },
        Resolved::Dark => Palette {
            theme,
            glass: GlassMode::Frosted,
            chrome: 0x11121aff,
            rail: 0x222133ff,
            highlight: 0xded7ffff,
            bg: 0x171821ff,
            surface: 0x1e202bff,
            surface_2: 0x282a39ff,
            surface_3: 0x323449ff,
            hover: 0xded7ff10,
            pressed: 0xded7ff20,
            border: 0x333645ff,
            border_strong: 0x53566bff,
            text: 0xf5f5fbff,
            text_2: 0xc4c7daff,
            text_3: 0xa3a9c1ff,
            accent: 0xc5bbffff,
            accent_soft: 0xc5bbff20,
            success: 0x7ba791ff,
            warn: 0xcba887ff,
            danger: 0xf28b82ff,
            danger_text: 0xf28b82ff,
            danger_soft: 0xf28b8224,
            success_text: 0x7ba791ff,
            success_soft: 0x7ba79124,
            warn_text: 0xcba887ff,
            warn_soft: 0xcba88724,
            accent_solid: 0xcfc6ffff,
            on_accent: 0x211b39ff,
            raised: false,
            scrim: 0x080813a0,
            shadow_pop: 0x04041072,
        },
        Resolved::Aurora => Palette {
            theme,
            glass: GlassMode::Frosted,
            chrome: 0x070b14ff,
            rail: 0x06131fff,
            highlight: 0x5de5d2ff,
            bg: 0x0c1322ff,
            surface: 0x121c30ff,
            surface_2: 0x19263fff,
            surface_3: 0x223352ff,
            hover: 0x38e8d211,
            pressed: 0x38e8d21f,
            border: 0x94c5ff1c,
            border_strong: 0x94c5ff38,
            text: 0xe8f2faff,
            text_2: 0x96adc5ff,
            text_3: 0x7a93aeff,
            accent: 0x2dd4bfff,
            accent_soft: 0x2dd4bf26,
            success: 0x34d399ff,
            warn: 0xfbbf24ff,
            danger: 0xfb7185ff,
            danger_text: 0xfb7185ff,
            danger_soft: 0xfb718526,
            success_text: 0x34d399ff,
            success_soft: 0x34d39926,
            warn_text: 0xfbbf24ff,
            warn_soft: 0xfbbf2426,
            accent_solid: 0x0b8075ff,
            on_accent: 0xffffffff,
            raised: false,
            scrim: 0x0408129e,
            shadow_pop: 0x0206108f,
        },
        Resolved::Obsidian => Palette {
            theme,
            glass: GlassMode::Frosted,
            chrome: 0x0a0908ff,
            rail: 0x0c0b0aff,
            highlight: 0xf4c26eff,
            bg: 0x131110ff,
            surface: 0x1b1917ff,
            surface_2: 0x25221eff,
            surface_3: 0x312c27ff,
            hover: 0xe8b04b11,
            pressed: 0xe8b04b1f,
            border: 0xebc88c1c,
            border_strong: 0xebc88c38,
            text: 0xf3eee6ff,
            text_2: 0xb3a99cff,
            text_3: 0x93887bff,
            accent: 0xe8b04bff,
            accent_soft: 0xe8b04b26,
            success: 0x52c98aff,
            warn: 0xf59e0bff,
            danger: 0xf06c64ff,
            danger_text: 0xf06c64ff,
            danger_soft: 0xf06c6426,
            success_text: 0x52c98aff,
            success_soft: 0x52c98a26,
            warn_text: 0xfbbf24ff,
            warn_soft: 0xf59e0b26,
            accent_solid: 0x9c6812ff,
            on_accent: 0xffffffff,
            raised: false,
            scrim: 0x060504a3,
            shadow_pop: 0x00000094,
        },
    }
}

fn atelier_palette(preset: Atelier) -> Palette {
    let dark = preset.is_dark();
    let base = palette(if dark { Resolved::Dark } else { Resolved::Light });
    let color = |key| preset.color(key);
    let tint = |key, alpha| (color(key) & 0xffffff00) | alpha;
    Palette {
        theme: Resolved::Atelier(preset),
        chrome: color("chrome"), rail: color("rail"), highlight: color("highlight"),
        bg: color("bg"), surface: color("surface"), surface_2: color("surface2"), surface_3: color("surface3"),
        text: color("text"), text_2: color("secondary"), text_3: color("muted"),
        accent: color("accent"), accent_solid: color("solid"), on_accent: 0xffffffff, accent_soft: tint("accent", 26),
        hover: tint("text", 15), pressed: tint("text", 26), border: tint("text", 30), border_strong: tint("text", 58),
        success: color("success"), success_text: color("success"), success_soft: tint("success", 22),
        danger: color("danger"), danger_text: color("danger"), danger_soft: tint("danger", 22),
        warn_text: if dark { 0xffcb79ff } else { 0x824905ff },
        ..base
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_or_missing_choice_follows_the_system() {
        assert_eq!(parse_choice(None), ThemeChoice::System);
        assert_eq!(parse_choice(Some("system")), ThemeChoice::System);
        assert_eq!(parse_choice(Some("purple")), ThemeChoice::System);
        for choice in ThemeChoice::ALL {
            assert_eq!(parse_choice(Some(choice.as_str())), choice);
        }
    }

    #[test]
    fn resolved_names_round_trip_and_choices_cycle() {
        for theme in Resolved::all() {
            let choice = parse_choice(Some(theme.as_str()));
            assert_eq!(resolve(choice, false), theme);
            assert_eq!(resolve(choice, true), theme);
        }
        let mut choice = ThemeChoice::System;
        let mut seen = Vec::new();
        for _ in 0..ThemeChoice::ALL.len() {
            seen.push(choice);
            choice = choice.next();
        }
        assert_eq!(choice, ThemeChoice::System);
        assert_eq!(seen, ThemeChoice::ALL);
    }

    #[test]
    fn system_choice_follows_the_window_appearance() {
        assert_eq!(resolve(ThemeChoice::System, true), Resolved::Dark);
        assert_eq!(resolve(ThemeChoice::System, false), Resolved::Light);
        assert_eq!(resolve(ThemeChoice::Light, true), Resolved::Light);
        assert_eq!(resolve(ThemeChoice::Dopamine, true), Resolved::Dopamine);
        assert_eq!(resolve(ThemeChoice::Aurora, false), Resolved::Aurora);
        assert_eq!(resolve(ThemeChoice::Obsidian, false), Resolved::Obsidian);
        assert_eq!(resolve(ThemeChoice::Celadon, true), Resolved::Celadon);
        assert_eq!(resolve(ThemeChoice::Sandstone, true), Resolved::Sandstone);
    }

    #[test]
    fn palettes_match_the_web_tokens() {
        assert_eq!(palette(Resolved::Dark).bg, 0x171821ff);
        assert_eq!(palette(Resolved::Light).accent, 0x165f8eff);
        assert_eq!(palette(Resolved::Dark).on_accent, 0x211b39ff);
        assert_eq!(palette(Resolved::Dopamine).surface, 0xfff9f4ff);
        assert_eq!(palette(Resolved::Aurora).accent, 0x2dd4bfff);
        assert_eq!(palette(Resolved::Obsidian).accent, 0xe8b04bff);
        assert_eq!(palette(Resolved::Celadon).accent, 0x006653ff);
        assert_eq!(palette(Resolved::Sandstone).accent, 0xab3f1fff);
        assert_eq!(palette(Resolved::Light).danger, 0xd64545ff);
        assert_eq!(ATELIER.as_object().unwrap().len(), 12);
        let groups = ThemeChoice::groups(false);
        for (index, (_, choices)) in groups.iter().enumerate() {
            for &choice in *choices {
                if let ThemeChoice::Atelier(preset) = choice {
                    let colors = palette(resolve(choice, false));
                    assert_eq!(colors.theme.is_dark(), index == 1);
                    assert_eq!(colors.bg, preset.color("bg"));
                    assert_eq!(colors.accent, preset.color("accent"));
                    assert_eq!(colors.text_3, preset.color("muted"));
                    assert_eq!(colors.accent_solid, preset.color("solid"));
                    assert_eq!(colors.rail, preset.color("rail"));
                    assert_eq!(colors.surface, preset.color("surface"));
                }
            }
        }
        for theme in Resolved::all() {
            assert_eq!(palette(theme).raised, !theme.is_dark(), "{theme:?}");
        }
    }

    /// 外框要比内容卡片暗（深色）或深（浅色、多巴胺、天青、砂岩），层次才分得开。
    #[test]
    fn chrome_sits_behind_the_content_card() {
        let luma = |value: u32| ((value >> 24) & 0xff) * 299 + ((value >> 16) & 0xff) * 587 + ((value >> 8) & 0xff) * 114;
        for theme in Resolved::all() {
            let colors = palette(theme);
            assert!(luma(colors.chrome) < luma(colors.bg), "{theme:?}");
        }
    }
}
