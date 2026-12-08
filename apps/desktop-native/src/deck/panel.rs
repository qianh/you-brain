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
    pub(super) fn panel(&self, _window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let palette = self.palette;
        let texts = self.texts();
        let available = self.view.as_ref().is_some_and(|view| view.available);
        let count = if available { self.view.as_ref().map(|view| view.sessions.len().to_string()).unwrap_or_default() } else { String::new() };
        let close = ui::button("deck-panel-close", "✕", ui::Variant::Ghost, true, palette)
            .on_click(cx.listener(|this, _, _, cx| this.toggle_panel(cx)));
        let creating = self.creating.is_some();
        let new = available.then(|| {
            let button = if creating {
                ui::button("deck-panel-new", texts.cancel, ui::Variant::Ghost, true, palette)
            } else {
                ui::button_with_icon("deck-panel-new", "plus", texts.new, ui::Variant::Ghost, true, palette)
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
            .child(div().flex_none().font_weight(FontWeight::BOLD).text_color(color(palette.text)).child(texts.sessions))
            .child(div().flex_1().text_color(color(palette.text_3)).child(count))
            .children(new)
            .child(close);
        let mut aside = div()
            .id("deck-panel")
            .flex_none()
            .w(px(400.0))
            .min_h_0()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .p(px(12.0))
            .border_1()
            .border_color(color(palette.border))
            .rounded(px(10.0))
            .bg(color(palette.surface))
            .text_size(px(11.0))
            .text_color(color(palette.text))
            .child(head);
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
            Some(_) => aside = aside.child(self.session_list(false, cx)),
            None => {}
        }
        aside
    }

    /// 筛选框、只看活跃、分组列表。`compact` 用于整屏终端的下拉。
    pub(super) fn session_list(&self, compact: bool, cx: &mut Context<Self>) -> Div {
        let palette = self.palette;
        let texts = self.texts();
        let sessions: &[Session] = self.view.as_ref().map(|view| view.sessions.as_slice()).unwrap_or(&[]);
        let filter = div()
            .flex_none()
            .h(px(28.0))
            .px(px(12.0))
            .flex()
            .items_center()
            .rounded(px(8.0))
            .bg(color(palette.surface_2))
            .child(Input::new(&self.filter).appearance(false).px_0().text_size(px(12.0)).text_color(color(palette.text)));
        let active_only = self.active_only;
        let toggle_row = div()
            .flex_none()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .text_size(px(12.0))
            .text_color(color(palette.text_2))
            .child(ui::toggle(if compact { "deck-active-only-menu" } else { "deck-active-only" }, active_only, palette).on_click(
                cx.listener(move |this, _, _, cx| {
                    this.active_only = !active_only;
                    this.save_pref(keys::ACTIVE_ONLY, Some(if this.active_only { "1" } else { "0" }.to_string()), cx);
                    cx.notify();
                }),
            ))
            .child(texts.active_only);

        let filtering = !self.filter_text.trim().is_empty();
        let groups = sessions::visible_groups(sessions, &self.order, &self.filter_text, self.active_only);
        let mut list = div()
            .id(if compact { "deck-session-list-menu" } else { "deck-session-list" })
            .flex_1()
            .min_h(px(96.0))
            .flex()
            .flex_col()
            .overflow_y_scroll();
        let empty = groups.is_empty();
        for (index, (group, items)) in groups.into_iter().enumerate() {
            let label = if group.is_empty() { texts.other.to_string() } else { group.clone() };
            let open = filtering || self.expanded.contains(&label);
            let working = sessions.iter().filter(|session| sessions::group_key(session) == group && sessions::is_working(session)).count();
            let tint = self.colors.get(&label).and_then(|value| hex(value));
            let mut block = div().flex().flex_col().when(index > 0, |block| block.mt(px(8.0)));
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
            list = list.child(div().py(px(12.0)).px(px(8.0)).text_color(color(palette.text_3)).child(texts.empty));
        }
        let column = div().flex().flex_col().gap(px(8.0)).min_h_0().child(filter).child(toggle_row).child(list);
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
            .size(px(10.0))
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
        let (bg, hover) = match tint {
            Some(tint) => (alpha(tint, 0x24), alpha(tint, 0x3d)),
            None => (palette.surface_2, palette.surface_3),
        };
        let button = div()
            .id(SharedString::from(format!("{id_base}-{label}")))
            .flex_1()
            .min_w_0()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .py(px(5.0))
            .px(px(8.0))
            .rounded(px(6.0))
            .bg(color(bg))
            .text_color(color(palette.text_2))
            .text_size(px(12.0))
            .font_weight(FontWeight::SEMIBOLD)
            .cursor_pointer()
            .hover(move |button| button.bg(color(hover)).text_color(color(palette.text)))
            .when(working > 0, |button| button.shadow(working_tint(palette.accent)))
            .child(dot)
            .child(div().flex_none().text_size(px(10.0)).text_color(color(palette.text_3)).child(if open { "▾" } else { "▸" }))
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
            .child(ui::icon("grip", 16.0, palette.text_3).mx(px(1.0)))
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
        let row = div()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(2.0))
            .child(ui::icon("grip", 16.0, palette.text_3).mx(px(1.0)))
            .child(body)
            .when(!compact, |row| row.child(rename).child(delete));
        let row = self.drop_zone(row, target.clone(), cx).id(SharedString::from(format!("{}-drag-{pane}", if compact { "menu" } else { "list" })));
        self.draggable(row, target, title)
    }

    fn toggle_group(&mut self, label: &str, cx: &mut Context<Self>) {
        self.picking_color = None;
        match self.expanded.iter().position(|item| item == label) {
            Some(index) => {
                self.expanded.remove(index);
            }
            None => self.expanded.push(label.to_string()),
        }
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

#[cfg(test)]
mod tests {
    use super::tail;

    #[test]
    fn keeps_the_end_of_long_paths() {
        assert_eq!(tail("/a/b", 10), "/a/b");
        assert_eq!(tail("/Users/hong/John/ai/you-brain", 10), "…you-brain");
    }
}
