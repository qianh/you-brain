//! 主题：读网页存在 ui-prefs 里的 `you-brain-theme`，原生部分用和网页一样的颜色
//! （取自 `apps/web/src/styles/tokens.css`）。

/// 网页保存主题选择的偏好键（`apps/web/src/lib/theme.ts` 的 `THEME_STORAGE_KEY`）。
pub const THEME_PREF_KEY: &str = "you-brain-theme";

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
}

impl ThemeChoice {
    pub const ALL: [Self; 8] = [
        Self::System,
        Self::Light,
        Self::Dark,
        Self::Dopamine,
        Self::Aurora,
        Self::Obsidian,
        Self::Celadon,
        Self::Sandstone,
    ];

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
        }
    }

    pub const fn label_key(self) -> &'static str {
        match self {
            Self::System => "themeSystem",
            Self::Light => "themeLight",
            Self::Dark => "themeDark",
            Self::Dopamine => "themeDopamine",
            Self::Aurora => "themeAurora",
            Self::Obsidian => "themeObsidian",
            Self::Celadon => "themeCeladon",
            Self::Sandstone => "themeSandstone",
        }
    }

    pub const fn sub_key(self) -> &'static str {
        match self {
            Self::System => "themeSubSystem",
            Self::Light => "themeSubLight",
            Self::Dark => "themeSubDark",
            Self::Dopamine => "themeSubDopamine",
            Self::Aurora => "themeSubAurora",
            Self::Obsidian => "themeSubObsidian",
            Self::Celadon => "themeSubCeladon",
            Self::Sandstone => "themeSubSandstone",
        }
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
}

impl Resolved {
    #[cfg(test)]
    pub const ALL: [Self; 7] = [
        Self::Light,
        Self::Dark,
        Self::Dopamine,
        Self::Aurora,
        Self::Obsidian,
        Self::Celadon,
        Self::Sandstone,
    ];

    pub const fn is_dark(self) -> bool {
        matches!(self, Self::Dark | Self::Aurora | Self::Obsidian)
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
    match value {
        Some("light") => ThemeChoice::Light,
        Some("dark") => ThemeChoice::Dark,
        Some("dopamine") => ThemeChoice::Dopamine,
        Some("aurora") => ThemeChoice::Aurora,
        Some("obsidian") => ThemeChoice::Obsidian,
        Some("celadon") => ThemeChoice::Celadon,
        Some("sandstone") => ThemeChoice::Sandstone,
        _ => ThemeChoice::System,
    }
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
        ThemeChoice::System if system_dark => Resolved::Dark,
        ThemeChoice::System => Resolved::Light,
    }
}

/// 颜色都是 0xRRGGBBAA，名字对应 `tokens.css` 里的变量。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Palette {
    pub theme: Resolved,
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
    /// 分段控件选中项的底：浅色系是白底加描边和浅阴影，深色系是 `surface-3`（`segmented.css`）。
    pub raised: bool,
    /// 弹框背后的遮罩（`--scrim`）。
    pub scrim: u32,
    /// 弹框阴影的颜色（`--shadow-pop`）。
    pub shadow_pop: u32,
}

pub fn palette(theme: Resolved) -> Palette {
    match theme {
        Resolved::Light => Palette {
            theme,
            chrome: 0xe7ebf1ff,
            rail: 0x202940ff,
            highlight: 0xc1d5ffff,
            bg: 0xf5f7faff,
            surface: 0xffffffff,
            surface_2: 0xeef1f6ff,
            surface_3: 0xe0e6efff,
            hover: 0x23406c0e,
            pressed: 0x23406c1a,
            border: 0x1d32531c,
            border_strong: 0x1d325338,
            text: 0x182132ff,
            text_2: 0x48566bff,
            text_3: 0x606e82ff,
            accent: 0x334fc1ff,
            accent_soft: 0x3857ce1a,
            success: 0x16a34aff,
            warn: 0xd97706ff,
            danger: 0xdc2626ff,
            danger_text: 0xb91c1cff,
            danger_soft: 0xdc26261a,
            success_text: 0x116c3cff,
            success_soft: 0x16a34a1f,
            warn_text: 0x94500aff,
            warn_soft: 0xd9770621,
            accent_solid: 0x3857ceff,
            raised: true,
            scrim: 0x14141c61,
            shadow_pop: 0x0f0f1c24,
        },
        Resolved::Dopamine => Palette {
            theme,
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
            raised: true,
            scrim: 0x2b1a3361,
            shadow_pop: 0x6e285026,
        },
        Resolved::Celadon => Palette {
            theme,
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
            raised: true,
            scrim: 0x12241f61,
            shadow_pop: 0x12342c24,
        },
        Resolved::Sandstone => Palette {
            theme,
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
            raised: true,
            scrim: 0x241c1661,
            shadow_pop: 0x422a1626,
        },
        Resolved::Dark => Palette {
            theme,
            chrome: 0x101114ff,
            rail: 0x101115ff,
            highlight: 0xcbc6ffff,
            bg: 0x17181cff,
            surface: 0x202126ff,
            surface_2: 0x292b32ff,
            surface_3: 0x343740ff,
            hover: 0xe4e9ff11,
            pressed: 0xe4e9ff1c,
            border: 0xe4e9ff1a,
            border_strong: 0xe4e9ff33,
            text: 0xeff0f5ff,
            text_2: 0xbec2ceff,
            text_3: 0x989fafff,
            accent: 0xb1acffff,
            accent_soft: 0xb1acff26,
            success: 0x4ade80ff,
            warn: 0xfbbf24ff,
            danger: 0xf87171ff,
            danger_text: 0xf87171ff,
            danger_soft: 0xf8717124,
            success_text: 0x4ade80ff,
            success_soft: 0x4ade8024,
            warn_text: 0xfbbf24ff,
            warn_soft: 0xfbbf2424,
            accent_solid: 0x6152ceff,
            raised: false,
            scrim: 0x0000008c,
            shadow_pop: 0x0000007a,
        },
        Resolved::Aurora => Palette {
            theme,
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
            raised: false,
            scrim: 0x0408129e,
            shadow_pop: 0x0206108f,
        },
        Resolved::Obsidian => Palette {
            theme,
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
            raised: false,
            scrim: 0x060504a3,
            shadow_pop: 0x00000094,
        },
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
        for theme in Resolved::ALL {
            assert_eq!(parse_choice(Some(theme.as_str())), match theme {
                Resolved::Light => ThemeChoice::Light,
                Resolved::Dark => ThemeChoice::Dark,
                Resolved::Dopamine => ThemeChoice::Dopamine,
                Resolved::Aurora => ThemeChoice::Aurora,
                Resolved::Obsidian => ThemeChoice::Obsidian,
                Resolved::Celadon => ThemeChoice::Celadon,
                Resolved::Sandstone => ThemeChoice::Sandstone,
            });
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
        assert_eq!(palette(Resolved::Dark).bg, 0x17181cff);
        assert_eq!(palette(Resolved::Light).accent, 0x334fc1ff);
        assert_eq!(palette(Resolved::Dopamine).surface, 0xfff9f4ff);
        assert_eq!(palette(Resolved::Aurora).accent, 0x2dd4bfff);
        assert_eq!(palette(Resolved::Obsidian).accent, 0xe8b04bff);
        assert_eq!(palette(Resolved::Celadon).accent, 0x006653ff);
        assert_eq!(palette(Resolved::Sandstone).accent, 0xab3f1fff);
        assert_eq!(palette(Resolved::Light).danger, 0xdc2626ff);
        for theme in Resolved::ALL {
            assert_eq!(palette(theme).raised, !theme.is_dark(), "{theme:?}");
        }
    }

    /// 外框要比内容卡片暗（深色）或深（浅色、多巴胺、天青、砂岩），层次才分得开。
    #[test]
    fn chrome_sits_behind_the_content_card() {
        let luma = |value: u32| ((value >> 24) & 0xff) * 299 + ((value >> 16) & 0xff) * 587 + ((value >> 8) & 0xff) * 114;
        for theme in Resolved::ALL {
            let colors = palette(theme);
            assert!(luma(colors.chrome) < luma(colors.bg), "{theme:?}");
        }
    }
}
