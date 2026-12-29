//! 设置页的画面，尺寸和颜色照 `apps/web/src/styles/pages/settings.css`。

use gpui_kit::prelude::*;
use gpui_kit::*;

use super::logic::{self, Section};
use super::view::Settings;
use crate::deck::ui::{color, icon, toggle};
use crate::theme::{self, GlassMode, Palette, Resolved, ThemeChoice};
use crate::todos::widgets::segmented;
use crate::topbar::Language;

pub(super) const PAGE_PAD: f32 = 20.0;
pub(super) const NAV_WIDTH: f32 = 184.0;

pub(super) const DECK_RENDERER_PREF: &str = "you-brain.deck.renderer";
pub(super) const TODOS_RENDERER_PREF: &str = "you-brain.native.todos";
pub(super) const SETTINGS_RENDERER_PREF: &str = "you-brain.native.settings";
pub(super) const TODAY_RENDERER_PREF: &str = "you-brain.native.today";
pub(super) const TOPICS_RENDERER_PREF: &str = "you-brain.native.topics";
pub(super) const STATUS_RENDERER_PREF: &str = "you-brain.native.status";
pub(super) const SEARCH_RENDERER_PREF: &str = "you-brain.native.search";
pub(super) const DSH_ENABLED_PREF: &str = "you-brain.deck.dsh-enabled";
pub(super) const MUSE_ENABLED_PREF: &str = "you-brain.deck.muse-enabled";

pub(super) fn card(p: Palette) -> Div {
    crate::glass::reading_panel(p).flex().flex_col().min_w_0().overflow_hidden()
}

/// `.settings-theme` 里的迷你窗口预览：左侧外框边栏 + 顶栏 + 主卡片与色板圆点。
fn mini(p: Palette) -> Div {
    let (start, end) = p.rail_gradient();
    let compact = p.theme == crate::theme::Resolved::Dark;
    let dot = |fill: u32| div().size(px(5.0)).rounded_full().bg(color(fill));
    div()
        .size_full()
        .flex()
        .flex_row()
        .bg(color(p.chrome))
        .child(
            div()
                .w(px(if compact { 15.0 } else { 22.0 }))
                .h_full()
                .bg(linear_gradient(155.0, linear_color_stop(color(start), 0.0), linear_color_stop(color(end), 1.0)))
                .flex()
                .flex_col()
                .items_center()
                .pt(px(6.0))
                .gap(px(4.0))
                .child(div().w(px(if compact { 9.0 } else { 14.0 })).h(px(6.0)).rounded(px(3.0)).bg(color(if compact { p.accent_solid } else { p.surface })))
                .child(div().w(px(14.0)).h(px(4.0)).rounded(px(2.0)).bg(color((p.highlight & 0xffffff00) | 0x66)))
                .child(div().w(px(10.0)).h(px(4.0)).rounded(px(2.0)).bg(color((p.highlight & 0xffffff00) | 0x66))),
        )
        .child(
            div()
                .flex_1()
                .h_full()
                .mt(px(5.0))
                .mr(px(5.0))
                .rounded_tl(px(6.0))
                .rounded_tr(px(6.0))
                .border_t_1()
                .border_l_1()
                .border_r_1()
                .border_color(color(p.border))
                .bg(color(p.bg))
                .flex()
                .flex_col()
                .overflow_hidden()
                .child(
                    div()
                        .h(px(14.0))
                        .px(px(6.0))
                        .flex_none()
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .bg(color(p.surface))
                        .border_b_1()
                        .border_color(color(p.border))
                        .child(div().h(px(4.0)).w(relative(0.32)).rounded(px(2.0)).bg(color(p.text_2)))
                        .child(div().flex().flex_row().gap(px(3.0)).child(dot(p.accent)).child(dot(p.success))),
                )
                .child(
                    div()
                        .flex_1()
                        .p(px(6.0))
                        .flex()
                        .flex_col()
                        .gap(px(5.0))
                        .child(div().h(px(6.0)).w(relative(0.82)).rounded(px(3.0)).bg(color(p.surface_3)))
                        .child(div().h(px(6.0)).w(relative(0.48)).rounded(px(3.0)).bg(color(p.accent))),
                ),
        )
}

pub(crate) fn theme_option(choice: ThemeChoice, selected: bool, compact: bool, language: Language, palette: Palette) -> Stateful<Div> {
    let frame = div().h(px(if compact { 35.0 } else { 64.0 })).w_full().flex_none().flex().flex_row().overflow_hidden().rounded(px(5.0)).border_1().border_color(color(palette.border));
    let preview = match choice {
        ThemeChoice::System => frame
            .child(div().flex_1().h_full().child(mini(theme::palette(Resolved::Light))))
            .child(div().flex_1().h_full().child(mini(theme::palette(Resolved::Dark)))),
        other => frame.child(mini(theme::palette(theme::resolve(other, false)))),
    };
    let label = div()
        .flex().items_center().justify_between().gap(px(4.0)).mt(px(if compact { 1.0 } else { 4.0 }))
        .text_size(px(if compact { 12.0 } else { 13.0 })).line_height(px(17.0)).font_weight(FontWeight::SEMIBOLD)
        .text_color(color(if selected { palette.accent } else { palette.text }))
        .child(choice.label(language == Language::En))
        .children(selected.then(|| icon("check", 14.0, palette.accent)));
    let scope = if compact { "rail-theme" } else { "settings-theme" };
    div()
        .id(SharedString::from(format!("{scope}-{}", choice.as_str())))
        .flex_1().min_w_0().flex().flex_col().gap(px(2.0))
        .p(px(if compact { 4.0 } else { 8.0 })).rounded(px(8.0))
        .cursor_pointer().border_1()
        .border_color(color(if selected { palette.accent } else { palette.border }))
        .bg(color(if selected { palette.accent_soft } else { palette.surface }))
        .when(!selected, |card| card.hover(move |card| card.border_color(color(palette.border_strong)).bg(color(palette.hover))))
        .child(preview)
        .child(label)
        .when(!compact, |card| card.child(
            div().text_size(px(11.0)).text_color(color(palette.text_2)).child(choice.subtitle(language)),
        ))
}

impl Settings {
    fn nav(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let p = self.palette;
        let mut list = crate::glass::navigation(p, 20.)
            .id("settings-nav")
            .flex()
            .flex_col()
            .gap(px(2.0))
            .w(px(NAV_WIDTH))
            .p(px(8.0))
            .flex_none()
            .track_focus(&self.nav_focus)
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, _, cx| {
                let modifiers = &event.keystroke.modifiers;
                if modifiers.platform || modifiers.control || modifiers.alt || modifiers.shift {
                    return;
                }
                let target = match event.keystroke.key.as_str() {
                    "down" | "right" => logic::next_section(this.section, 1),
                    "up" | "left" => logic::next_section(this.section, -1),
                    "home" => logic::SECTIONS[0],
                    "end" => logic::SECTIONS[logic::SECTIONS.len() - 1],
                    _ => return,
                };
                this.open_section(target, cx);
                cx.stop_propagation();
            }));
        for section in logic::SECTIONS {
            let selected = section == self.section;
            list = list.child(
                div()
                    .id(SharedString::from(format!("settings-nav-{}", section.id())))
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(8.0))
                    .min_h(px(35.0))
                    .flex_none()
                    .py(px(6.0))
                    .px(px(9.0))
                    .rounded(px(9.0))
                    .cursor_pointer()
                    .text_size(px(14.0))
                    .font_weight(if selected { FontWeight::MEDIUM } else { FontWeight::NORMAL })
                    .text_color(color(if selected { p.accent } else { p.text_2 }))
                    .when(selected, |item| item.bg(color(p.accent_soft)))
                    .when(!selected, |item| item.hover(move |item| item.bg(color(p.hover)).text_color(color(p.text))))
                    .child(icon(section.icon(), 14.5, if selected { p.accent } else { p.text_3 }))
                    .child(div().flex_1().min_w_0().line_height(px(18.0)).child(self.text(section.label_key())))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        window.focus(&this.nav_focus, cx);
                        this.open_section(section, cx)
                    })),
            );
        }
        list
    }

    fn section_head(&self, section: Section) -> Div {
        let p = self.palette;
        div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .min_w_0()
            .child(div().text_size(px(20.0)).line_height(px(26.0)).font_weight(FontWeight::SEMIBOLD).child(self.text(section.label_key())))
            .child(div().text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2)).child(self.text(section.hint_key())))
    }

    /// `SettingRow`：左边标题加说明，右边控件；第二行起上面一条分隔线。
    pub(super) fn row(&self, first: bool, title: String, hint: Option<String>, control: impl IntoElement) -> Div {
        let p = self.palette;
        let hint = hint.map(|hint| div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_2)).child(hint).into_any_element());
        self.row_with(first, title, hint, control)
    }

    /// 说明是现成的元素（要自己上色时用）。
    pub(super) fn row_with(&self, first: bool, title: String, hint: Option<AnyElement>, control: impl IntoElement) -> Div {
        let p = self.palette;
        let mut text = div().flex().flex_col().gap(px(2.0)).min_w_0().flex_1().child(
            div().text_size(px(13.0)).line_height(px(18.2)).font_weight(FontWeight::MEDIUM).child(title),
        );
        if let Some(hint) = hint {
            text = text.child(hint);
        }
        div()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(12.0))
            .min_h(px(46.0))
            .px(px(16.0))
            .py(px(11.0))
            .when(!first, |row| row.border_t_1().border_color(color(p.border)))
            .child(text)
            .child(div().flex_none().child(control))
    }

    fn block_label(&self, key: &str) -> Div {
        div().px(px(16.0)).pt(px(12.0)).text_size(px(13.0)).line_height(px(18.2)).font_weight(FontWeight::MEDIUM).child(self.text(key))
    }

    fn pref_is(&self, key: &str, value: &str) -> bool {
        self.prefs.get(key).map(String::as_str) == Some(value)
    }

    fn appearance(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let entity = cx.entity();

        let available = crate::topbar::workspace_width(window, cx) - NAV_WIDTH - 2.0 * PAGE_PAD - 34.0;
        let columns = if available >= 870.0 { 6 } else if available >= 430.0 { 3 } else if available >= 260.0 { 2 } else { 1 };
        let mut grid = div().flex().flex_col().gap(px(10.0));
        for (title, group) in ThemeChoice::groups(self.language == Language::En) {
            grid = grid.child(div().text_size(px(13.0)).font_weight(FontWeight::SEMIBOLD).child(title));
            let count = columns.min(group.len());
            for choices in group.chunks(count) {
                let mut row = div().flex_none().flex().flex_row().gap(px(10.0));
                for &choice in choices {
                    row = row.child(
                        theme_option(choice, self.theme_choice == choice, false, self.language, p)
                            .on_click(cx.listener(move |this, _, _, cx| this.choose_theme(choice, cx))),
                    );
                }
                for _ in choices.len()..count {
                    row = row.child(div().flex_1());
                }
                grid = grid.child(row);
            }
        }

        let material = card(p).child(self.row(
            true,
            self.text("glassMaterial"),
            Some(self.text("glassMaterialHint")),
            segmented(
                "settings-glass",
                &[(GlassMode::Frosted, self.text("glassFrosted")), (GlassMode::Liquid, self.text("glassLiquid"))],
                &p.glass,
                p,
                {
                    let entity = entity.clone();
                    move |mode, _, cx| entity.update(cx, |this, cx| {
                        if this.palette.glass != mode {
                            this.set_pref(theme::GLASS_PREF_KEY, Some(mode.as_str()), cx);
                        }
                    })
                },
            ),
        )).child(self.row(
            false,
            self.text("wallpaperLabel"),
            Some(self.text("wallpaperHint")),
            crate::glass::wallpaper::control("settings-wallpaper", self.language, p, cx),
        ));
        let language_card = card(p).child(self.row(
            true,
            self.text("language"),
            None,
            segmented(
                "settings-language",
                &[(Language::Zh, self.text("languageZh")), (Language::En, self.text("languageEn"))],
                &self.language,
                p,
                {
                    let entity = entity.clone();
                    move |language, _, cx| entity.update(cx, |this, cx| this.choose_language(language, cx))
                },
            ),
        ));

        let flip = |key: &'static str, on: bool, entity: Entity<Self>| {
            move |_: &ClickEvent, _: &mut Window, cx: &mut App| {
                entity.update(cx, |this, cx| this.set_pref(key, Some(if on { "0" } else { "1" }), cx));
            }
        };
        let dsh = self.prefs.get(DSH_ENABLED_PREF).map(String::as_str) != Some("0");
        let muse = self.prefs.get(MUSE_ENABLED_PREF).map(String::as_str) != Some("0");
        let renderer = |id: &'static str, key: &'static str, native: bool, native_value: &'static str, web_value: &'static str, entity: Entity<Self>| {
            segmented(
                id,
                &[(true, self.text("deckRendererNative")), (false, self.text("deckRendererWeb"))],
                &native,
                p,
                move |pick: bool, _, cx| entity.update(cx, |this, cx| this.choose_renderer(key, if pick { native_value } else { web_value }, cx)),
            )
        };
        let deck_native = !self.pref_is(DECK_RENDERER_PREF, "web");
        let todos_native = self.pref_is(TODOS_RENDERER_PREF, "native");
        let settings_native = self.pref_is(SETTINGS_RENDERER_PREF, "native");
        let today_native = self.pref_is(TODAY_RENDERER_PREF, "native");
        let topics_native = self.pref_is(TOPICS_RENDERER_PREF, "native");
        let status_native = self.pref_is(STATUS_RENDERER_PREF, "native");
        let search_native = self.pref_is(SEARCH_RENDERER_PREF, "native");
        let views_card = card(p)
            .child(self.block_label("deckViewsLabel"))
            .child(self.row(
                true,
                self.text("deckDshEnabled"),
                Some(self.text("deckDshEnabledHint")),
                toggle("settings-dsh", dsh, p).cursor_pointer().on_click(flip(DSH_ENABLED_PREF, dsh, entity.clone())),
            ))
            .child(self.row(
                false,
                self.text("deckMuseEnabled"),
                Some(self.text("deckMuseEnabledHint")),
                toggle("settings-muse", muse, p).cursor_pointer().on_click(flip(MUSE_ENABLED_PREF, muse, entity.clone())),
            ))
            .child(self.row(
                false,
                self.text("deckRenderer"),
                Some(self.text("deckRendererHint")),
                renderer("settings-deck-renderer", DECK_RENDERER_PREF, deck_native, "native", "web", entity.clone()),
            ))
            .child(self.row(
                false,
                self.text("todosRenderer"),
                Some(self.text("todosRendererHint")),
                renderer("settings-todos-renderer", TODOS_RENDERER_PREF, todos_native, "native", "web", entity.clone()),
            ))
            .child(self.row(
                false,
                self.text("settingsRenderer"),
                Some(self.text("settingsRendererHint")),
                renderer("settings-settings-renderer", SETTINGS_RENDERER_PREF, settings_native, "native", "web", entity.clone()),
            ))
            .child(self.row(
                false,
                self.text("todayRenderer"),
                Some(self.text("todayRendererHint")),
                renderer("settings-today-renderer", TODAY_RENDERER_PREF, today_native, "native", "web", entity.clone()),
            ))
            .child(self.row(
                false,
                self.text("topicsRenderer"),
                Some(self.text("topicsRendererHint")),
                renderer("settings-topics-renderer", TOPICS_RENDERER_PREF, topics_native, "native", "web", entity.clone()),
            ))
            .child(self.row(
                false,
                self.text("statusRenderer"),
                Some(self.text("statusRendererHint")),
                renderer("settings-status-renderer", STATUS_RENDERER_PREF, status_native, "native", "web", entity.clone()),
            ))
            .child(self.row(
                false,
                self.text("searchRenderer"),
                Some(self.text("searchRendererHint")),
                renderer("settings-search-renderer", SEARCH_RENDERER_PREF, search_native, "native", "web", entity),
            ));

        div().flex().flex_col().gap(px(24.0)).min_w_0().child(material).child(grid).child(language_card).child(views_card)
    }

    fn toast_view(&self, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let toast = self.toast.as_ref()?;
        let p = self.palette;
        let size = window.viewport_size();
        let card = div()
            .id("settings-toast")
            .occlude()
            .max_w(px(480.0))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(8.0))
            .py(px(8.0))
            .px(px(12.0))
            .rounded(px(10.0))
            .border_1()
            .border_color(color(p.border_strong))
            .bg(crate::glass::floating(p))
            .text_size(px(12.0))
            .text_color(color(if toast.danger { p.danger_text } else { p.text }))
            .shadow(vec![BoxShadow {
                color: color(p.shadow_pop).into(),
                offset: point(px(0.0), px(10.0)),
                blur_radius: px(30.0),
                spread_radius: px(0.0),
                inset: false,
            }])
            .cursor_pointer()
            .child(div().size(px(6.0)).rounded_full().flex_none().bg(color(if toast.danger { p.danger } else { p.success })))
            .child(toast.text.clone())
            .children(toast.action.as_ref().map(|(label, undo)| {
                let undo = undo.clone();
                div()
                    .id("settings-toast-action")
                    .flex_none()
                    .px(px(8.0))
                    .h(px(22.0))
                    .flex()
                    .items_center()
                    .rounded(px(6.0))
                    .text_color(color(p.accent))
                    .font_weight(FontWeight::MEDIUM)
                    .hover(move |button| button.bg(color(p.accent_soft)))
                    .child(label.clone())
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.toast = None;
                        this.run_undo(undo.clone(), cx);
                    }))
            }))
            .on_click(cx.listener(|this, _, _, cx| {
                this.toast = None;
                cx.notify();
            }));
        Some(deferred(anchored().position(point(px(0.0), size.height - px(64.0))).child(div().w(size.width).flex().justify_center().child(card))).with_priority(11))
    }
}

impl Settings {
    fn page_title(&self) -> Div {
        div().text_size(px(12.0)).line_height(px(18.0)).text_color(color(self.palette.text_2)).child(self.text("settingsLead"))
    }
}

impl Render for Settings {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let mut main = div().flex().flex_col().gap(px(16.0)).min_w_0().flex_1().child(self.section_head(self.section));
        if let Some(panel) = &self.web_panel {
            // WebView 自己滚动，边界从原生分区标题下方开始。
            main = main.min_h_0().child(div().relative().flex_1().min_h_0().min_w_0()
                .children(crate::glass::web_frost(p)).child(panel.clone()));
        } else if self.config.is_none() && self.load_error.is_some() {
            main = main.child(div().text_size(px(12.0)).text_color(color(p.danger_text)).child(format!("{}：{}", self.text("fieldError"), self.load_error.clone().unwrap_or_default())));
        } else {
            main = main.child(match self.section {
                Section::Account => self.account_section(window, cx),
                Section::Model => self.model_section(window, cx),
                Section::Capture => self.capture_section(window, cx),
                Section::Integrations => self.integrations_section(window, cx),
                Section::Portrait => self.portrait_page(window, cx),
                _ => self.appearance(window, cx),
            });
        }
        let dirty = Self::section_has_draft(self.section) && self.is_dirty(cx);
        div()
            .relative()
            .size_full()
            .track_focus(&self.focus)
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, _, cx| {
                // ⌘S 保存（网页 `settings.tsx`）。
                if event.keystroke.modifiers.platform && !event.keystroke.modifiers.shift && !event.keystroke.modifiers.alt && event.keystroke.key == "s" {
                    this.save(cx);
                    cx.stop_propagation();
                }
            }))
            .text_color(color(p.text))
            .font_family(".SystemUIFont")
            .child(if self.section == Section::Portrait {
                // 画像分区撑满窗口高度，文档和侧栏各自滚动（网页 `.settings-page.is-portrait`）。
                div()
                    .size_full()
                    .flex()
                    .flex_col()
                    .gap(px(16.0))
                    .px(px(PAGE_PAD))
                    .pt(px(12.0))
                    .pb(px(12.0))
                    .child(self.page_title())
                    .child(div().flex().flex_row().items_stretch().gap(px(24.0)).flex_1().min_h_0().child(div().flex_none().child(self.nav(cx))).child(main.min_h_0()))
                    .into_any_element()
            } else {
                div().size_full().flex().flex_row().gap(px(24.0)).pl(px(PAGE_PAD))
                    .child(div().id("settings-sections").w(px(NAV_WIDTH)).h_full().flex_none().overflow_y_scroll().py(px(20.0)).child(self.nav(cx)))
                    .child(div().id("settings-scroll").flex_1().min_w_0().h_full()
                        .when(self.web_panel.is_some(), |body| body.flex().flex_col())
                        .when(self.web_panel.is_none(), |body| body.overflow_y_scroll().track_scroll(&self.scroll))
                        .pr(px(PAGE_PAD)).pt(px(20.0)).pb(px(if dirty { 96.0 } else { 20.0 })).child(main))
                    .into_any_element()
            })
            .children(if self.section == Section::Account { self.account_dialogs(window, cx) } else { Vec::new() })
            .children(if dirty { self.save_bar(cx) } else { None })
            .children(self.discard_dialog(window, cx))
            .children(self.toast_view(window, cx))
    }
}
