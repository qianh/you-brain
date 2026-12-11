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
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Resolved {
    Light,
    Dark,
    Dopamine,
}

/// 没设过或认不出的值按「跟随系统」，和网页的 `parseThemeChoice` 一致。
pub fn parse_choice(value: Option<&str>) -> ThemeChoice {
    match value {
        Some("light") => ThemeChoice::Light,
        Some("dark") => ThemeChoice::Dark,
        Some("dopamine") => ThemeChoice::Dopamine,
        _ => ThemeChoice::System,
    }
}

pub fn resolve(choice: ThemeChoice, system_dark: bool) -> Resolved {
    match choice {
        ThemeChoice::Light => Resolved::Light,
        ThemeChoice::Dark => Resolved::Dark,
        ThemeChoice::Dopamine => Resolved::Dopamine,
        ThemeChoice::System if system_dark => Resolved::Dark,
        ThemeChoice::System => Resolved::Light,
    }
}

/// 颜色都是 0xRRGGBBAA，名字对应 `tokens.css` 里的变量。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Palette {
    /// 窗口外框（左侧导航栏、标题栏）的底色，比内容卡片深一档，把层次分开。
    pub chrome: u32,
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
    /// 分段控件选中项的底：浅色和多巴胺是白底加描边和浅阴影，深色是 `surface-3`（`segmented.css`）。
    pub raised: bool,
    /// 弹框背后的遮罩（`--scrim`）。
    pub scrim: u32,
    /// 弹框阴影的颜色（`--shadow-pop`）。
    pub shadow_pop: u32,
}

pub fn palette(theme: Resolved) -> Palette {
    match theme {
        Resolved::Light => Palette {
            chrome: 0xe9e9edff,
            bg: 0xf4f4f6ff,
            surface: 0xffffffff,
            surface_2: 0xefeff2ff,
            surface_3: 0xe6e6eaff,
            hover: 0x00000009,
            pressed: 0x00000011,
            border: 0x00000014,
            border_strong: 0x00000029,
            text: 0x17171bff,
            text_2: 0x555560ff,
            // 比网页的 #8a8a94 深一档：白底上的对比度要够 4.5:1。
            text_3: 0x6b6b75ff,
            accent: 0x5046e5ff,
            accent_soft: 0x5046e51a,
            success: 0x16a34aff,
            warn: 0xd97706ff,
            danger: 0xdc2626ff,
            danger_text: 0xb91c1cff,
            danger_soft: 0xdc26261a,
            success_text: 0x15803dff,
            success_soft: 0x16a34a1f,
            warn_text: 0xa85a05ff,
            warn_soft: 0xd9770621,
            accent_solid: 0x5046e5ff,
            raised: true,
            scrim: 0x14141c61,
            shadow_pop: 0x0000001f,
        },
        Resolved::Dopamine => Palette {
            chrome: 0xf6e1d3ff,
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
            text_3: 0x8e7b95ff,
            accent: 0xcc2f69ff,
            accent_soft: 0xcc2f691c,
            success: 0x1fb57aff,
            warn: 0xff9a1fff,
            danger: 0xf0505aff,
            danger_text: 0xb8262fff,
            danger_soft: 0xf0505a1f,
            success_text: 0x0b7550ff,
            success_soft: 0x1fb57a21,
            warn_text: 0x9e5600ff,
            warn_soft: 0xff9a1f26,
            accent_solid: 0xcc2f69ff,
            raised: true,
            scrim: 0x2b1a3361,
            shadow_pop: 0x6e285024,
        },
        Resolved::Dark => Palette {
            chrome: 0x0f0f12ff,
            bg: 0x16161aff,
            surface: 0x1e1e23ff,
            surface_2: 0x26262cff,
            surface_3: 0x303037ff,
            hover: 0xffffff0a,
            pressed: 0xffffff12,
            border: 0xffffff14,
            border_strong: 0xffffff26,
            text: 0xececf0ff,
            text_2: 0xa4a4aeff,
            text_3: 0x76767fff,
            accent: 0x8b84f5ff,
            accent_soft: 0x8b84f529,
            success: 0x4ade80ff,
            warn: 0xfbbf24ff,
            danger: 0xf87171ff,
            danger_text: 0xf87171ff,
            danger_soft: 0xf8717124,
            success_text: 0x4ade80ff,
            success_soft: 0x4ade8024,
            warn_text: 0xfbbf24ff,
            warn_soft: 0xfbbf2424,
            accent_solid: 0x5b52eeff,
            raised: false,
            scrim: 0x0000008c,
            shadow_pop: 0x00000047,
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
        assert_eq!(parse_choice(Some("dopamine")), ThemeChoice::Dopamine);
    }

    #[test]
    fn system_choice_follows_the_window_appearance() {
        assert_eq!(resolve(ThemeChoice::System, true), Resolved::Dark);
        assert_eq!(resolve(ThemeChoice::System, false), Resolved::Light);
        assert_eq!(resolve(ThemeChoice::Light, true), Resolved::Light);
        assert_eq!(resolve(ThemeChoice::Dopamine, true), Resolved::Dopamine);
    }

    #[test]
    fn palettes_match_the_web_tokens() {
        assert_eq!(palette(Resolved::Dark).bg, 0x16161aff);
        assert_eq!(palette(Resolved::Light).accent, 0x5046e5ff);
        assert_eq!(palette(Resolved::Dopamine).surface, 0xfff9f4ff);
        assert_eq!(palette(Resolved::Light).danger, 0xdc2626ff);
        assert!(!palette(Resolved::Dark).raised);
    }

    /// 外框要比内容卡片暗（深色）或深（浅色、多巴胺），层次才分得开。
    #[test]
    fn chrome_sits_behind_the_content_card() {
        let luma = |value: u32| ((value >> 24) & 0xff) * 299 + ((value >> 16) & 0xff) * 587 + ((value >> 8) & 0xff) * 114;
        for theme in [Resolved::Light, Resolved::Dark, Resolved::Dopamine] {
            let colors = palette(theme);
            assert!(luma(colors.chrome) < luma(colors.bg), "{theme:?}");
        }
    }
}
