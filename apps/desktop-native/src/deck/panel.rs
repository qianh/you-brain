//! 右侧 tty7 会话面板和整屏终端「全部会话」下拉里的会话列表
//! （对应 `apps/web/src/pages/deck-tty7.tsx`、`deck-tty7-list.tsx`，样式见 `dsh-deck.css` 的 `.deck-tty7*`）。

use gpui_kit::component::input::Input;
use gpui_kit::prelude::*;
use gpui_kit::*;

use super::sessions::{self, Session, Status, Target};
use super::ui::{self, alpha, color, hex};
use super::{Deck, keys};

/// 组色板：和网页 `GROUP_PALETTE` 一样。
const GROUP_PALETTE: [&str; 8] = ["#e5534b", "#de7d38", "#daaa3f", "#4cb782", "#39c5cf", "#539bf5", "#b083f0", "#ee5bc0"];
/// 右侧会话面板宽度。
const PANEL_WIDTH: f32 = 364.0;
/// 等你回复卡片里最多显示几行终端说的话。
const ASK_LINES: usize = 3;

/// 会话面板的三档筛选。
#[derive(Clone, Copy, PartialEq, Eq)]
enum Filter {
    Needs,
    Active,
    All,
}

/// 目录太长时只留末尾（网页用 `direction: rtl` 从左边省略）。
const CWD_TAIL: usize = 52;

/// 「正在执行任务」的强调底：用内阴影叠色，不动元素自己的底色（`.is-working`）。
fn working_tint(accent: u32) -> Vec<BoxShadow> {
    vec![BoxShadow {
        color: color(alpha(accent, 0x24)).into(),
        offset: point(px(0.0), px(0.0)),
        blur_radius: px(0.0),
        spread_radius: px(999.0),
        inset: true,
    }]
}

pub(super) fn tail(text: &str, max: usize) -> String {
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    let kept: String = text.chars().skip(count - (max - 1)).collect();
    format!("…{kept}")
}

impl Deck {
    pub(super) fn panel(&self, window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let palette = self.palette;
        let texts = self.texts();
        let available = self.view.as_ref().is_some_and(|view| view.available);
        let count = if available { self.view.as_ref().map(|view| view.sessions.len().to_string()).unwrap_or_default() } else { String::new() };
        let close_label = if self.language == crate::topbar::Language::Zh { "收起会话" } else { "Hide sessions" };
        let close = ui::icon_button("deck-panel-close", "x", palette, true)
            .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(close_label).build(window, cx))
            .on_click(cx.listener(|this, _, _, cx| this.toggle_panel(cx)));
        let creating = self.creating.is_some();
        let new = available.then(|| {
            let button = if creating {
                ui::button("deck-panel-new", texts.cancel, ui::Variant::Ghost, true, palette)
            } else {
                ui::button_with_icon("deck-panel-new", "plus", texts.new, ui::Variant::Primary, true, palette)
            };
            button.on_click(cx.listener(|this, _, window, cx| this.toggle_create(None, window, cx)))
        });
        let head = div()
            .flex_none()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .min_w_0()
            .child(ui::icon("terminal", 18.0, palette.accent))
            .child(div().flex_none().text_size(px(15.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(palette.text)).child(texts.sessions))
            .when(available, |row| row.child(div().px(px(6.0)).rounded(px(5.0)).bg(color(palette.surface_2)).text_color(color(palette.text_2)).child(count)))
            .child(div().flex_1())
            .children(new)
            .child(close);
        let mut aside = div()
            .id("deck-panel")
            .flex_none()
            .w(px((f32::from(window.viewport_size().width) * 0.225).clamp(302.0, PANEL_WIDTH)))
            .min_h_0()
            .flex()
            .flex_col()
            .gap(px(14.0))
            .p(px(14.0))
            .border_l_1()
            .border_color(color(palette.border))
            .bg(color(palette.surface))
            .text_size(px(11.0))
            .text_color(color(palette.text))
            .child(head)
            .child(
                div().flex_none().flex().items_center().gap(px(8.0))
                    .when(self.page != super::Page::Missions, |row| row.child(
                        ui::button("deck-missions", super::Page::Missions.label(self.language), ui::Variant::Secondary, true, palette)
                            .on_click(cx.listener(|this, _, window, cx| this.switch_page(super::Page::Missions, window, cx)))))
                    .child(ui::button("deck-conversations", if self.language == crate::topbar::Language::Zh { "跨设备会话" } else { "Conversations" }, ui::Variant::Ghost, true, palette)
                        .on_click(cx.listener(|this, _, window, cx| this.show_conversations(None, window, cx))))
            );
        if let Some(notice) = &self.notice {
            aside = aside.child(div().text_color(color(palette.danger_text)).child(notice.clone()));
        }
        if let Some(form) = self.new_form(cx) {
            aside = aside.child(form);
        }
        if let Some(error) = &self.error {
            aside = aside.child(div().text_color(color(palette.danger_text)).child(error.clone()));
        }
        match &self.view {
            None if self.error.is_none() => {
                aside = aside.child(
                    div().flex().justify_center().py(px(24.0)).px(px(12.0)).text_size(px(12.0)).text_color(color(palette.text_3)).child(texts.loading),
                );
            }
            Some(view) if !view.available => {
                aside = aside.child(div().text_color(color(palette.danger_text)).child(format!("{}{}", texts.unavailable, view.detail)));
            }
            Some(_) => aside = aside.child(self.session_list(false, window, cx)),
            None => {}
        }
        aside
    }

    /// 筛选框、只看活跃、分组列表。`compact` 用于整屏终端的下拉。
    pub(super) fn session_list(&self, compact: bool, window: &Window, cx: &mut Context<Self>) -> Div {
        let palette = self.palette;
        let texts = self.texts();
        let sessions: &[Session] = self.view.as_ref().map(|view| view.sessions.as_slice()).unwrap_or(&[]);
        let zh = self.language == crate::topbar::Language::Zh;
        let focused = self.filter.focus_handle(cx).is_focused(window);
        let filter = div()
            .flex_none()
            .h(px(32.0))
            .pl(px(9.0)).pr(px(3.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .rounded(px(8.0))
            .border_1().border_color(color(if focused { palette.accent } else { palette.border }))
            .bg(color(if focused { palette.surface } else { palette.surface_2 }))
            .child(ui::icon("search", 14.0, if focused { palette.accent } else { palette.text_3 }))
            .child(div().flex_1().min_w_0().child(Input::new(&self.filter).appearance(false).px_0().text_size(px(12.0)).text_color(color(palette.text))))
            .when(!self.filter_text.is_empty(), |field| field.child(
                ui::icon_button("deck-clear-filter", "x", palette, true)
                    .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(if zh { "清除筛选" } else { "Clear filter" }).build(window, cx))
                    .on_click(cx.listener(|this, _, window, cx| this.filter.update(cx, |input, cx| {
                        input.set_value("", window, cx);
                        input.focus(window, cx);
                    }))),
            ));
        let current = if self.needs_only { Filter::Needs } else if self.active_only { Filter::Active } else { Filter::All };
        let waiting = sessions::waiting_count(sessions);
        let active = sessions.iter().filter(|session| session.status.is_some() || !session.hibernated).count();
        let mut segments = div().flex_none().flex().flex_row().items_center().gap(px(2.0)).border_b_1().border_color(color(palette.border));
        for (index, (filter, label)) in [
            (Filter::Needs, if zh { "需要我" } else { "Needs me" }),
            (Filter::Active, if zh { "活跃" } else { "Active" }),
            (Filter::All, if zh { "全部" } else { "All" }),
        ]
        .into_iter()
        .enumerate()
        {
            let selected = filter == current;
            let total = match filter { Filter::Needs => waiting, Filter::Active => active, Filter::All => sessions.len() };
            let urgent = filter == Filter::Needs && waiting > 0;
            let count = (zh || filter != Filter::Needs || urgent).then(|| {
                div()
                    .min_w(px(16.0))
                    .h(px(16.0))
                    .px(px(4.0))
                    .rounded(px(8.0))
                    .bg(color(if urgent { palette.warn_soft } else if selected { palette.accent_soft } else { palette.surface_2 }))
                    .text_color(color(if urgent { palette.warn_text } else if selected { palette.accent } else { palette.text_2 }))
                    .text_size(px(10.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .line_height(px(16.0))
                    .flex()
                    .justify_center()
                    .child(total.to_string())
            });
            segments = segments.child(
                div()
                    .id((if compact { "deck-filter-menu" } else { "deck-filter" }, index))
                    .flex_1()
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_center()
                    .gap(px(5.0))
                    .h(px(34.0))
                    .border_b_2().border_color(color(if selected { palette.accent } else { 0 }))
                    .text_size(px(12.0))
                    .font_weight(if selected { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                    .text_color(color(if selected { palette.accent } else { palette.text_2 }))
                    .cursor_pointer()
                    .when(!selected, |item| item.hover(|item| item.bg(color(palette.hover)).text_color(color(palette.text))))
                    .child(label)
                    .children(count)
                    .on_click(cx.listener(move |this, _, _, cx| this.set_filter(filter, cx))),
            );
        }

        let filtering = !self.filter_text.trim().is_empty();
        let groups = if self.needs_only { Vec::new() } else { sessions::visible_groups(sessions, &self.order, &self.filter_text, self.active_only) };
        let tools = (!filtering && groups.len() > 1).then(|| {
            let labels: Vec<_> = groups.iter().map(|(group, _)| if group.is_empty() { texts.other.to_string() } else { group.clone() }).collect();
            let collapse = labels.iter().all(|label| self.expanded.contains(label));
            let action = match (zh, collapse) {
                (true, true) => "全部收起", (true, false) => "全部展开",
                (false, true) => "Collapse all", (false, false) => "Expand all",
            };
            div().flex_none().flex().items_center().px(px(3.0)).text_size(px(12.0)).text_color(color(palette.text_3))
                .child(if zh { format!("{} 个项目组", labels.len()) } else { format!("{} groups", labels.len()) })
                .child(div().flex_1())
                .child(div().id(if compact { "menu-fold" } else { "panel-fold" }).cursor_pointer().py(px(3.0)).text_color(color(palette.accent))
                    .hover(|button| button.underline()).child(action)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.expanded.retain(|name| !labels.contains(name));
                        if !collapse { this.expanded.extend(labels.iter().cloned()); }
                        this.save_expanded(cx);
                    })))
        });
        let mut list = div()
            .id(if compact { "deck-session-list-menu" } else { "deck-session-list" })
            .flex_1()
            .min_h(px(96.0))
            .flex()
            .flex_col()
            .overflow_y_scroll();
        // 等你回复的会话放在最前面，带终端最后说的话，点开就能回复。
        let needle = self.filter_text.trim().to_lowercase();
        let asking: Vec<&Session> = sessions
            .iter()
            .filter(|session| session.status == Some(Status::Waiting))
            .filter(|session| needle.is_empty() || sessions::session_title(session).to_lowercase().contains(&needle) || session.cwd.to_lowercase().contains(&needle))
            .collect();
        if !asking.is_empty() {
            let mut block = div().flex_none().flex().flex_col().gap(px(6.0)).mb(px(10.0)).child(
                div()
                    .px(px(4.0))
                    .text_size(px(11.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(color(palette.warn_text))
                    .child(format!("{} · {}", if zh { "等你回复" } else { "Needs you" }, asking.len())),
            );
            for session in &asking {
                block = block.child(self.ask_card(session, compact, cx));
            }
            list = list.child(block);
        }
        let empty = groups.is_empty() && asking.is_empty();
        for (index, (group, items)) in groups.into_iter().enumerate() {
            let label = if group.is_empty() { texts.other.to_string() } else { group.clone() };
            let open = filtering || self.expanded.contains(&label);
            let working = sessions.iter().filter(|session| sessions::group_key(session) == group && sessions::is_working(session)).count();
            let tint = self.colors.get(&label).and_then(|value| hex(value));
            let mut block = div().flex_none().flex().flex_col().when(index > 0, |block| block.mt(px(4.0)).pt(px(4.0)).border_t_1().border_color(color(palette.border)));
            let can_start = items.iter().any(|session| !session.cwd.is_empty());
            block = block.child(self.group_head(&group, &label, items.len(), working, tint, open, compact, can_start, cx));
            if self.picking_color.as_deref() == Some(label.as_str()) {
                block = block.child(self.color_picker(&label, tint, cx));
            }
            if open {
                let mut rows = div().flex().flex_col();
                for session in items {
                    rows = rows.child(self.row(&group, session, compact, cx));
                }
                block = block.child(rows);
            }
            list = list.child(block);
        }
        if empty {
            let message = if filtering {
                if zh { "没有匹配的会话" } else { "No matching sessions" }
            } else if self.needs_only {
                if zh { "没有等你回复的会话" } else { "Nothing needs you right now" }
            } else { texts.empty };
            list = list.child(div().py(px(12.0)).px(px(8.0)).text_size(px(12.0)).text_color(color(palette.text_3)).child(message));
        }
        let column = div().flex().flex_col().gap(px(10.0)).min_h_0().child(segments).child(filter).children(tools).child(list);
        if compact { column.w(px(360.0)).max_h(px(480.0)) } else { column.flex_1() }
    }

    #[allow(clippy::too_many_arguments)]
    fn group_head(
        &self,
        group: &str,
        label: &str,
        count: usize,
        working: usize,
        tint: Option<u32>,
        open: bool,
        compact: bool,
        can_start: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let palette = self.palette;
        let id_base = if compact { "menu-group" } else { "group" };
        let name = label.to_string();
        let dot_color = if working > 0 { Some(tint.unwrap_or(palette.success)) } else { tint };
        let dot = div()
            .id(SharedString::from(format!("{id_base}-dot-{label}")))
            .flex_none()
            .size(px(8.0))
            .rounded_full()
            .border_1()
            .border_color(color(dot_color.map(|tint| alpha(tint, 0x8c)).unwrap_or(palette.border_strong)))
            .when_some(dot_color, |dot, tint| dot.bg(color(tint)))
            .cursor_pointer()
            .on_click(cx.listener({
                let name = name.clone();
                move |this, _, _, cx| {
                    // 色点只管颜色，不触发展开收起。
                    cx.stop_propagation();
                    this.picking_color = if this.picking_color.as_deref() == Some(name.as_str()) { None } else { Some(name.clone()) };
                    cx.notify();
                }
            }));
        // 组色只用在色点上，标题本身不铺底色，列表更安静。
        let hover = palette.hover;
        let button = div()
            .id(SharedString::from(format!("{id_base}-{label}")))
            .flex_1()
            .min_w_0()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .py(px(8.0))
            .px(px(8.0))
            .rounded(px(6.0))
            .text_color(color(if open { palette.text } else { palette.text_2 }))
            .text_size(px(13.0))
            .font_weight(FontWeight::SEMIBOLD)
            .cursor_pointer()
            .hover(move |button| button.bg(color(hover)).text_color(color(palette.text)))
            .when(working > 0, |button| button.shadow(working_tint(palette.accent)))
            .child(dot)
            .child(ui::icon(if open { "chevron-down" } else { "chevron-right" }, 14.0, palette.text_3))
            .child(div().flex_1().min_w_0().overflow_hidden().text_ellipsis().whitespace_nowrap().child(name.clone()))
            .child(div().flex_none().text_size(px(11.0)).font_weight(FontWeight::NORMAL).text_color(color(palette.text_3)).child(count.to_string()))
            .on_click(cx.listener({
                let name = name.clone();
                move |this, _, _, cx| this.toggle_group(&name, cx)
            }));
        let add = (can_start && !compact).then(|| {
            ui::tool_button(SharedString::from(format!("group-new-{label}")), "plus", palette, palette.accent, palette.accent_soft)
                .on_click(cx.listener(move |this, _, window, cx| this.toggle_create(Some(name.clone()), window, cx)))
        });
        let target = Target { group: group.to_string(), session: None };
        let row = div()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(4.0))
            .child(ui::mono_icon("grip", 16.0, palette.text_3).mx(px(1.0)))
            .child(button)
            .children(add);
        let row = self.drop_zone(row, target.clone(), cx).id(SharedString::from(format!("{id_base}-drag-{label}")));
        self.draggable(row, target, label.to_string())
    }

    fn color_picker(&self, label: &str, current: Option<u32>, cx: &mut Context<Self>) -> Div {
        let palette = self.palette;
        let mut row = div().flex().flex_row().flex_wrap().items_center().gap(px(6.0)).pt(px(6.0)).pb(px(2.0)).pl(px(10.0)).pr(px(8.0));
        for swatch in GROUP_PALETTE {
            let value = hex(swatch).unwrap_or(0);
            let name = label.to_string();
            row = row.child(
                div()
                    .id(SharedString::from(format!("swatch-{label}-{swatch}")))
                    .size(px(18.0))
                    .rounded(px(5.0))
                    .border_1()
                    .border_color(rgba(0x0000001f))
                    .bg(color(value))
                    .cursor_pointer()
                    .when(current == Some(value), |item| item.border_2().border_color(color(palette.accent)))
                    .on_click(cx.listener(move |this, _, _, cx| this.set_group_color(&name, Some(swatch.to_string()), cx))),
            );
        }
        let name = label.to_string();
        row.child(
            div()
                .id(SharedString::from(format!("swatch-{label}-clear")))
                .size(px(18.0))
                .rounded(px(5.0))
                .border_1()
                .border_dashed()
                .border_color(color(palette.border_strong))
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(10.0))
                .text_color(color(palette.text_3))
                .cursor_pointer()
                .child("✕")
                .on_click(cx.listener(move |this, _, _, cx| this.set_group_color(&name, None, cx))),
        )
    }

    fn row(&self, group: &str, session: &Session, compact: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let palette = self.palette;
        let pane = session.pane;
        let title = sessions::session_title(session);
        let label = sessions::session_label(session);
        let selected = self.tabs.active == Some(pane);
        let working = sessions::is_working(session);
        let name: AnyElement = match self.rename_input(pane, false, cx) {
            Some(input) => input.into_any_element(),
            None => div()
                .flex_1()
                .min_w_0()
                .overflow_hidden()
                .text_ellipsis()
                .whitespace_nowrap()
                .text_size(px(13.0))
                .text_color(color(if selected { palette.accent } else { palette.text }))
                .font_weight(FontWeight::SEMIBOLD)
                .child(title.clone())
                .into_any_element(),
        };
        let mut title_line = div().flex().flex_row().items_center().gap(px(6.0)).min_w_0().child(name);
        if let Some(status) = session.status {
            let (bg, fg, weight) = match status {
                Status::Working => (palette.accent_soft, palette.accent, FontWeight::NORMAL),
                Status::Waiting => (palette.danger_soft, palette.danger_text, FontWeight::SEMIBOLD),
                _ => (palette.surface_2, palette.text_3, FontWeight::NORMAL),
            };
            title_line = title_line.child(
                div()
                    .flex_none()
                    .py(px(1.0))
                    .px(px(6.0))
                    .rounded_full()
                    .text_size(px(11.0))
                    .bg(color(bg))
                    .text_color(color(fg))
                    .font_weight(weight)
                    .child(status.label(self.language == crate::topbar::Language::Zh)),
            );
        }
        if let Some(agent) = &session.agent {
            title_line = title_line.child(ui::chip(agent.clone(), palette));
        }
        let mut body = div()
            .id(SharedString::from(format!("{}-{pane}", if compact { "menu-row" } else { "row" })))
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .py(px(6.0))
            .px(px(8.0))
            .rounded(px(6.0))
            .cursor_pointer()
            .when(selected, |row| row.bg(color(palette.accent_soft)))
            .when(!selected, |row| row.hover(|row| row.bg(color(palette.hover))))
            .when(working, |row| row.shadow(working_tint(palette.accent)))
            .child(title_line);
        if label != title {
            body = body.child(div().overflow_hidden().text_ellipsis().whitespace_nowrap().text_size(px(12.0)).text_color(color(palette.text_2)).child(label));
        }
        body = body
            .child(div().overflow_hidden().whitespace_nowrap().text_size(px(12.0)).text_color(color(palette.text_3)).child(tail(&session.cwd, CWD_TAIL)))
            .on_click(cx.listener(move |this, _, window, cx| this.open_pane(pane, window, cx)));
        let rename = ui::tool_button(("rename", pane as usize), "pencil", palette, palette.accent, palette.accent_soft)
            .on_click(cx.listener(move |this, _, window, cx| this.start_rename(pane, false, window, cx)));
        let delete = ui::tool_button(("delete", pane as usize), "trash", palette, palette.danger_text, palette.danger_soft)
            .when(self.busy, |button| button.opacity(0.4))
            .on_click(cx.listener(move |this, _, window, cx| {
                if !this.busy {
                    this.request_delete(pane, window, cx);
                }
            }));
        let target = Target { group: group.to_string(), session: Some(sessions::session_key(session)) };
        // 改名、删除平时藏着，指针移到这一行才出现。
        let hover_group: SharedString = format!("session-row-{pane}").into();
        let tools = div()
            .flex_none()
            .flex()
            .flex_row()
            .opacity(0.0)
            .group_hover(hover_group.clone(), |tools| tools.opacity(1.0))
            .child(rename)
            .child(delete);
        let row = div()
            .group(hover_group)
            .flex()
            .flex_row()
            .items_center()
            .gap(px(2.0))
            .child(ui::mono_icon("grip", 16.0, palette.text_3).mx(px(1.0)))
            .child(body)
            .when(!compact, |row| row.child(tools));
        let row = self.drop_zone(row, target.clone(), cx).id(SharedString::from(format!("{}-drag-{pane}", if compact { "menu" } else { "list" })));
        self.draggable(row, target, title)
    }

    /// 等你回复的会话卡片：标题、终端最后几行（它在问什么）、目录；点卡片或按钮打开终端回复。
    fn ask_card(&self, session: &Session, compact: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let palette = self.palette;
        let pane = session.pane;
        let zh = self.language == crate::topbar::Language::Zh;
        let label = sessions::group_key(session);
        let tint = self.colors.get(if label.is_empty() { self.texts().other } else { label }).and_then(|value| hex(value));
        let question = session.status_message.as_deref().map(ask_excerpt).filter(|text| !text.is_empty());
        let mut card = div()
            .id((if compact { "ask-menu" } else { "ask" }, pane as usize))
            .flex_none()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .p(px(10.0))
            .rounded(px(10.0))
            .border_1()
            .border_color(color(alpha(palette.warn, 0x59)))
            .bg(color(palette.warn_soft))
            .cursor_pointer()
            .hover(|card| card.border_color(color(palette.warn)))
            .child(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(6.0))
                    .min_w_0()
                    .child(div().flex_none().size(px(8.0)).rounded_full().bg(color(tint.unwrap_or(palette.warn))))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .overflow_hidden()
                            .text_ellipsis()
                            .whitespace_nowrap()
                            .text_size(px(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(sessions::session_title(session)),
                    )
                    .children(session.agent.clone().map(|agent| ui::chip(agent, palette))),
            );
        if let Some(question) = question {
            card = card.child(
                div()
                    .px(px(8.0))
                    .py(px(6.0))
                    .rounded(px(6.0))
                    .bg(color(palette.surface))
                    .font_family("Menlo")
                    .text_size(px(11.0))
                    .line_height(px(16.0))
                    .text_color(color(palette.text_2))
                    .child(question),
            );
        }
        card.child(
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(8.0))
                .child(div().flex_1().min_w_0().overflow_hidden().whitespace_nowrap().text_size(px(11.0)).text_color(color(palette.text_3)).child(tail(&session.cwd, 36)))
                .child(
                    div()
                        .flex_none()
                        .h(px(24.0))
                        .px(px(10.0))
                        .flex()
                        .items_center()
                        .rounded(px(6.0))
                        .bg(color(palette.accent_solid))
                        .text_color(color(palette.on_accent))
                        .text_size(px(11.0))
                        .font_weight(FontWeight::SEMIBOLD)
                        .child(if zh { "打开回复" } else { "Reply" }),
                ),
        )
        .on_click(cx.listener(move |this, _, window, cx| this.open_pane(pane, window, cx)))
    }

    fn set_filter(&mut self, filter: Filter, cx: &mut Context<Self>) {
        let needs = filter == Filter::Needs;
        if needs != self.needs_only {
            self.needs_only = needs;
            self.save_pref(keys::NEEDS_ONLY, Some(if needs { "1" } else { "0" }.to_string()), cx);
        }
        if !needs {
            let active = filter == Filter::Active;
            if active != self.active_only {
                self.active_only = active;
                self.save_pref(keys::ACTIVE_ONLY, Some(if active { "1" } else { "0" }.to_string()), cx);
            }
        }
        cx.notify();
    }

    fn toggle_group(&mut self, label: &str, cx: &mut Context<Self>) {
        self.picking_color = None;
        match self.expanded.iter().position(|item| item == label) {
            Some(index) => {
                self.expanded.remove(index);
            }
            None => self.expanded.push(label.to_string()),
        }
        self.save_expanded(cx);
    }

    fn save_expanded(&mut self, cx: &mut Context<Self>) {
        self.picking_color = None;
        let stored = serde_json::to_string(&self.expanded).unwrap_or_else(|_| "[]".into());
        self.save_pref(keys::EXPANDED, Some(stored), cx);
        cx.notify();
    }

    fn set_group_color(&mut self, label: &str, value: Option<String>, cx: &mut Context<Self>) {
        match value {
            Some(value) => self.colors.insert(label.to_string(), value),
            None => self.colors.remove(label),
        };
        let stored = serde_json::to_string(&self.colors).unwrap_or_else(|_| "{}".into());
        self.save_pref(keys::COLORS, Some(stored), cx);
        cx.notify();
    }
}

/// 终端最后说的话：去掉空行，只留最后几行，每行太长就截断。
fn ask_excerpt(message: &str) -> String {
    let lines: Vec<&str> = message.lines().map(str::trim_end).filter(|line| !line.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(ASK_LINES);
    lines[start..]
        .iter()
        .map(|line| if line.chars().count() > 60 { format!("{}…", line.chars().take(59).collect::<String>()) } else { line.to_string() })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::{ask_excerpt, tail};

    #[test]
    fn keeps_the_last_lines_of_the_question() {
        assert_eq!(ask_excerpt("\n要执行吗？\n\n1. 执行\n2. 先给我看\n3. 取消\n"), "1. 执行\n2. 先给我看\n3. 取消");
        assert_eq!(ask_excerpt("   "), "");
        assert_eq!(ask_excerpt(&"长".repeat(80)).chars().count(), 60);
    }

    #[test]
    fn keeps_the_end_of_long_paths() {
        assert_eq!(tail("/a/b", 10), "/a/b");
        assert_eq!(tail("/Users/hong/John/ai/you-brain", 10), "…you-brain");
    }
}
