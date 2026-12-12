//! 设置页的画面，尺寸和颜色照 `apps/web/src/styles/pages/settings.css`。

use gpui_kit::prelude::*;
use gpui_kit::*;

use super::logic::{self, Section};
use super::view::Settings;
use crate::deck::ui::{color, icon, toggle};
use crate::theme::{self, Palette, Resolved, ThemeChoice};
use crate::todos::widgets::segmented;
use crate::topbar::Language;

const PAGE_PAD: f32 = 20.0;
pub(super) const NAV_WIDTH: f32 = 220.0;

pub(super) const DECK_RENDERER_PREF: &str = "you-brain.deck.renderer";
pub(super) const TODOS_RENDERER_PREF: &str = "you-brain.native.todos";
pub(super) const SETTINGS_RENDERER_PREF: &str = "you-brain.native.settings";
pub(super) const TODAY_RENDERER_PREF: &str = "you-brain.native.today";
pub(super) const TOPICS_RENDERER_PREF: &str = "you-brain.native.topics";
pub(super) const STATUS_RENDERER_PREF: &str = "you-brain.native.status";
pub(super) const SEARCH_RENDERER_PREF: &str = "you-brain.native.search";
pub(super) const DSH_ENABLED_PREF: &str = "you-brain.deck.dsh-enabled";
pub(super) const MUSE_ENABLED_PREF: &str = "you-brain.deck.muse-enabled";

/// `.card`：面板底、描边、14 圆角。
pub(super) fn card(p: Palette) -> Div {
    div().flex().flex_col().min_w_0().overflow_hidden().rounded(px(14.0)).border_1().border_color(color(p.border)).bg(color(p.surface))
}

/// `.settings-theme` 里的迷你窗口预览：左侧外框边栏 + 顶栏 + 主卡片与色板圆点。
fn mini(p: Palette) -> Div {
    let dot = |fill: u32| div().size(px(5.0)).rounded_full().bg(color(fill));
    div()
        .size_full()
        .flex()
        .flex_row()
        .bg(color(p.chrome))
        .child(
            div()
                .w(px(16.0))
                .h_full()
                .flex()
                .flex_col()
                .items_center()
                .pt(px(6.0))
                .gap(px(4.0))
                .child(div().size(px(7.0)).rounded(px(2.5)).bg(color(p.accent_soft)))
                .child(div().size(px(7.0)).rounded(px(2.5)).bg(color(p.surface_3))),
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
                        .child(div().h(px(4.0)).w(px(20.0)).rounded(px(2.0)).bg(color(p.surface_3)))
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

fn preview(choice: ThemeChoice, p: Palette) -> Div {
    let frame = div().h(px(76.0)).w_full().flex().flex_row().overflow_hidden().rounded(px(9.0)).border_1().border_color(color(p.border));
    match choice {
        ThemeChoice::System => frame
            .child(div().flex_1().h_full().child(mini(theme::palette(Resolved::Light))))
            .child(div().flex_1().h_full().border_l_1().border_color(color(p.border)).child(mini(theme::palette(Resolved::Dark)))),
        other => frame.child(mini(theme::palette(theme::resolve(other, false)))),
    }
}

impl Settings {
    fn nav(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let p = self.palette;
        let mut list = div()
            .id("settings-nav")
            .flex()
            .flex_col()
            .gap(px(2.0))
            .w(px(NAV_WIDTH))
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
                    .h(px(28.0))
                    .px(px(12.0))
                    .rounded(px(8.0))
                    .cursor_pointer()
                    .text_size(px(12.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(color(if selected { p.text } else { p.text_2 }))
                    .when(selected, |item| item.bg(color(p.accent_soft)))
                    .when(!selected, |item| item.hover(move |item| item.bg(color(p.hover)).text_color(color(p.text))))
                    .child(icon(section.icon(), 16.0, if selected { p.accent } else { p.text_3 }))
                    .child(div().min_w_0().overflow_hidden().whitespace_nowrap().child(self.text(section.label_key())))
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
            .child(div().text_size(px(14.0)).line_height(px(18.9)).font_weight(FontWeight::SEMIBOLD).child(self.text(section.label_key())))
            .child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_2)).child(self.text(section.hint_key())))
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

    fn appearance(&self, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let entity = cx.entity();

        let mut grid = div().flex().flex_col().gap(px(12.0)).px(px(16.0)).pt(px(12.0)).pb(px(8.0));
        for row_choices in ThemeChoice::ALL.chunks(4) {
            let mut themes_row = div().flex().flex_row().gap(px(12.0));
            for &choice in row_choices {
                let selected = self.theme_choice == choice;
                let label = choice.label_key();
                let sub = choice.sub_key();
                let head = div()
                    .w_full()
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_between()
                    .gap(px(4.0))
                    .text_size(px(12.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(color(if selected { p.accent } else { p.text }))
                    .child(self.text(label))
                    .children(selected.then(|| icon("check", 15.0, p.accent)));
                let subtitle = div()
                    .w_full()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_ellipsis()
                    .text_size(px(10.5))
                    .text_color(color(p.text_3))
                    .child(self.text(sub));
                themes_row = themes_row.child(
                    div()
                        .id(SharedString::from(format!("settings-theme-{}", choice.as_str())))
                        .flex_1()
                        .flex_basis(px(0.0))
                        .min_w(px(116.0))
                        .flex()
                        .flex_col()
                        .items_start()
                        .gap(px(6.0))
                        .p(px(10.0))
                        .rounded(px(14.0))
                        .cursor_pointer()
                        .bg(color(if selected { p.accent_soft } else { p.surface }))
                        .border_1()
                        .border_color(color(if selected { p.accent } else { p.border }))
                        .when(!selected, |card| {
                            card.hover(move |card| card.border_color(color(p.border_strong)).bg(color(p.hover)))
                        })
                        .child(preview(choice, p))
                        .child(div().w_full().flex().flex_col().gap(px(1.0)).child(head).child(subtitle))
                        .on_click(cx.listener(move |this, _, _, cx| this.choose_theme(choice, cx))),
                );
            }
            grid = grid.child(themes_row);
        }
        let theme_card = card(p).child(self.block_label("themeLabel")).child(grid).child(
            div().px(px(16.0)).pb(px(12.0)).text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_3)).child(self.text("themeHint")),
        );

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

        div().flex().flex_col().gap(px(24.0)).min_w_0().child(theme_card).child(language_card).child(views_card)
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
            .bg(color(p.surface))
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
        let p = self.palette;
        div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .child(div().text_size(px(17.0)).line_height(px(21.25)).font_weight(FontWeight::SEMIBOLD).child(self.text("settings")))
            .child(div().text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2)).child(self.text("settingsLead")))
    }
}

impl Render for Settings {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let mut main = div().flex().flex_col().gap(px(16.0)).min_w_0().flex_1().child(self.section_head(self.section));
        if self.config.is_none() && self.load_error.is_some() {
            main = main.child(div().text_size(px(12.0)).text_color(color(p.danger_text)).child(format!("{}：{}", self.text("fieldError"), self.load_error.clone().unwrap_or_default())));
        } else {
            main = main.child(match self.section {
                Section::Account => self.account_section(window, cx),
                Section::Model => self.model_section(window, cx),
                Section::Capture => self.capture_section(window, cx),
                Section::Integrations => self.integrations_section(window, cx),
                Section::Portrait => self.portrait_page(window, cx),
                _ => self.appearance(cx),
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
            .bg(color(p.bg))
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
                div()
                    .id("settings-scroll")
                    .size_full()
                    .overflow_y_scroll()
                    .track_scroll(&self.scroll)
                    .px(px(PAGE_PAD))
                    .pt(px(12.0))
                    .pb(px(if dirty { 96.0 } else { 12.0 }))
                    .child(div().flex().flex_col().gap(px(16.0)).child(self.page_title()).child(div().flex().flex_row().items_start().gap(px(24.0)).child(self.nav(cx)).child(main)))
                    .into_any_element()
            })
            .children(if self.section == Section::Account { self.account_dialogs(window, cx) } else { Vec::new() })
            .children(if dirty { self.save_bar(window, cx) } else { None })
            .children(self.discard_dialog(window, cx))
            .children(self.toast_view(window, cx))
    }
}
