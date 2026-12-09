//! 整屏终端（对应 `apps/web/src/pages/deck-terminal-screen.tsx`）：盖住整个窗口，顶部一行是返回、
//! 本次打开过的会话标签、全部会话下拉和字号；关标签和返回都只改显示，不会结束 tty7 里的会话。

use gpui_kit::prelude::*;
use gpui_kit::*;

use super::sessions::{self, Status};
use super::ui::{self, alpha, color, hex};
use super::Deck;
use crate::terminal::appearance::{FONT_MAX, FONT_MIN};
use crate::topbar;

/// 终端配色（`tokens.css` 的 `--term-*`，三套主题共用）。
const TERM_FG: u32 = 0xd8d8dfff;
const TERM_BORDER: u32 = 0x2c2c34ff;

/// `color-mix(in srgb, var(--term-fg) N%, transparent)`。
fn fg(percent: u32) -> u32 {
    alpha(TERM_FG, (percent * 255 / 100) as u8)
}

impl Deck {
    pub(super) fn screen(&self, _window: &mut Window, cx: &mut Context<Self>) -> Div {
        let mut body = div().relative().flex_1().min_h_0().min_w_0().flex().flex_col();
        if let Some((terminal, _)) = self.tabs.active.and_then(|pane| self.terminals.get(&pane)) {
            body = body.child(terminal.clone());
        }
        div()
            .size_full()
            .flex()
            .flex_col()
            // 整屏终端只拦这几个键（网页 `terminalShortcut`）：⌘⇧D 返回，Ctrl+Tab / Ctrl+Shift+Tab 切标签；
            // 字号键由终端自己处理。其余按键原样交给终端。
            .capture_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                let m = &event.keystroke.modifiers;
                let key = event.keystroke.key.as_str();
                if m.alt {
                    return;
                }
                if key == "tab" && m.control && !m.platform {
                    this.tabs.cycle(!m.shift);
                    if let Some(active) = this.tabs.active {
                        super::tabs::touch_recent(&mut this.recent, active, super::tabs::MOUNTED_MAX);
                    }
                    this.sync_terminals(window, cx);
                    cx.stop_propagation();
                    cx.notify();
                } else if key == "d" && m.platform && m.shift && !m.control {
                    this.hide_screen(window, cx);
                    cx.stop_propagation();
                } else if super::is_reference_shortcut(event) {
                    // ⌘⇧2：引用写进当前终端（远端设备的会话不支持，和网页一样）。
                    this.open_reference_here(window, cx);
                    cx.stop_propagation();
                }
            }))
            .bg(color(crate::terminal::colors::theme().background_rgba()))
            .text_color(color(TERM_FG))
            .child(self.screen_bar(cx))
            .child(body)
    }

    fn screen_bar(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let texts = self.texts();
        let back = div()
            .id("term-back")
            .flex_none()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(2.0))
            .h(px(26.0))
            .pl(px(4.0))
            .pr(px(8.0))
            .rounded(px(8.0))
            .text_size(px(12.0))
            .cursor_pointer()
            .hover(|button| button.bg(color(fg(10))))
            .child(ui::icon("chevron-left", 16.0, TERM_FG))
            .child(texts.back)
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, _| this.drag.press_on_control()))
            .on_click(cx.listener(|this, _, window, cx| this.hide_screen(window, cx)));

        let mut tabs = div().id("term-tabs").flex_shrink(1.0).min_w_0().h(px(32.0)).flex().flex_row().items_stretch().gap(px(2.0)).overflow_x_scroll();
        for pane in self.tabs.open.clone() {
            tabs = tabs.child(self.screen_tab(pane, cx));
        }

        let menu_open = self.menu_open;
        let mut trigger = div().relative().flex_none().child(
            div()
                .id("term-all")
                .flex()
                .items_center()
                .justify_center()
                .size(px(28.0))
                .rounded(px(8.0))
                .cursor_pointer()
                .hover(|button| button.bg(color(fg(10))))
                .child(ui::icon("chevron-down", 16.0, TERM_FG))
                .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, _| this.drag.press_on_control()))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.menu_open = !menu_open;
                    cx.notify();
                })),
        );
        if menu_open {
            trigger = trigger.child(deferred(self.all_sessions(cx)).with_priority(2));
        }

        let size = self.font_size(cx);
        let font_button = |id: &'static str, label: String, enabled: bool| {
            div()
                .id(id)
                .flex()
                .items_center()
                .justify_center()
                .h(px(26.0))
                .min_w(px(26.0))
                .px(px(6.0))
                .rounded(px(8.0))
                .text_size(px(12.0))
                .when(!enabled, |button| button.opacity(0.4))
                .when(enabled, |button| button.cursor_pointer().hover(|button| button.bg(color(fg(10)))))
                .child(label)
        };
        let fonts = div()
            .flex_none()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(2.0))
            .child(font_button("term-font-down", "A−".into(), size > FONT_MIN).on_click(cx.listener(move |this, _, _, cx| {
                if size > FONT_MIN {
                    this.zoom(Some(-1.0), cx);
                }
            })))
            .child(font_button("term-font-reset", format!("{size}"), true).on_click(cx.listener(|this, _, _, cx| this.zoom(None, cx))))
            .child(font_button("term-font-up", "A+".into(), size < FONT_MAX).on_click(cx.listener(move |this, _, _, cx| {
                if size < FONT_MAX {
                    this.zoom(Some(1.0), cx);
                }
            })))
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, _| this.drag.press_on_control()));

        // 「@ 引用」只对本机会话（`.deck-term-ref-btn`）。
        let reference = self.session_device().is_none().then(|| {
            let title = texts.reference_title;
            div()
                .id("term-ref")
                .flex_none()
                .flex()
                .items_center()
                .h(px(26.0))
                .px(px(8.0))
                .rounded(px(8.0))
                .border_1()
                .border_color(color(fg(18)))
                .bg(color(fg(6)))
                .text_size(px(12.0))
                .cursor_pointer()
                .hover(|button| button.bg(color(fg(14))))
                .child(texts.reference)
                .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(title).build(window, cx))
                .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, _| this.drag.press_on_control()))
                .on_click(cx.listener(|this, _, window, cx| this.open_reference_here(window, cx)))
        });

        div()
            .id("term-bar")
            .flex_none()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(4.0))
            .h(px(topbar::HEIGHT))
            // 左边留给窗口红绿灯（`.shell-overlay .deck-term-bar`）。
            .pl(px(100.0))
            .pr(px(8.0))
            .border_b_1()
            .border_color(color(TERM_BORDER))
            .on_mouse_down(MouseButton::Left, cx.listener(|this, event: &MouseDownEvent, window, _| this.drag.press(event, window)))
            .on_mouse_up(MouseButton::Left, cx.listener(|this, _, _, _| this.drag.release()))
            .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, window, _| this.drag.moved(event, window)))
            .child(back)
            .child(tabs)
            .child(trigger)
            .child(div().flex_1())
            .children(reference)
            .child(fonts)
    }

    fn screen_tab(&self, pane: u32, cx: &mut Context<Self>) -> Stateful<Div> {
        let session = self.session(pane);
        let name = session.map(sessions::session_title).unwrap_or_else(|| format!("%{pane}"));
        let active = self.tabs.active == Some(pane);
        let working = session.is_some_and(sessions::is_working);
        let bar_color = session
            .filter(|session| !session.cwd.is_empty())
            .and_then(|session| self.colors.get(sessions::base_name(&session.cwd)))
            .and_then(|value| hex(value));
        let dot = session.and_then(|session| session.status).map(|status| match status {
            Status::Working => self.palette.accent,
            Status::Waiting => self.palette.warn,
            Status::Done => self.palette.success,
            Status::Idle => fg(50),
        });
        let close = div()
            .id(("term-tab-close", pane as usize))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .size(px(18.0))
            .rounded(px(4.0))
            .opacity(0.7)
            .cursor_pointer()
            .hover(|button| button.opacity(1.0).bg(color(fg(16))))
            .child(ui::icon("x", 12.0, if active { TERM_FG } else { fg(60) }))
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, _| this.drag.press_on_control()))
            .on_click(cx.listener(move |this, _, window, cx| {
                cx.stop_propagation();
                this.close_tab(pane, window, cx);
            }));
        div()
            .id(("term-tab", pane as usize))
            .relative()
            .flex_none()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .max_w(px(220.0))
            .pl(px(12.0))
            .pr(px(6.0))
            .rounded(px(8.0))
            .text_size(px(12.0))
            .whitespace_nowrap()
            .cursor_pointer()
            .text_color(color(if active { TERM_FG } else { fg(60) }))
            .when(active, |tab| tab.bg(color(fg(14))))
            .when(!active, |tab| tab.hover(|tab| tab.bg(color(fg(8))).text_color(color(TERM_FG))))
            .when(working, |tab| {
                tab.shadow(vec![BoxShadow {
                    color: color(alpha(self.palette.accent, 0x24)).into(),
                    offset: point(px(0.0), px(0.0)),
                    blur_radius: px(0.0),
                    spread_radius: px(999.0),
                    inset: true,
                }])
            })
            .child(
                div()
                    .absolute()
                    .left_0()
                    .top(px(6.0))
                    .bottom(px(6.0))
                    .w(px(3.0))
                    .rounded(px(2.0))
                    .when_some(bar_color, |bar, tint| bar.bg(color(tint))),
            )
            .when_some(dot, |tab, tint| tab.child(div().flex_none().size(px(7.0)).rounded_full().bg(color(tint))))
            .child(match self.rename_input(pane, true, cx) {
                Some(input) => input.w(px(140.0)).into_any_element(),
                None => div().min_w_0().overflow_hidden().text_ellipsis().child(name).into_any_element(),
            })
            .child(close)
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, _| this.drag.press_on_control()))
            // 双击标签改名（网页 `InlineRename`）。
            .on_click(cx.listener(move |this, event: &ClickEvent, window, cx| {
                if event.click_count() >= 2 {
                    this.start_rename(pane, true, window, cx);
                } else {
                    this.open_pane(pane, window, cx);
                }
            }))
    }

    /// 「全部会话」下拉：和右侧面板同一份列表，紧凑版（`.deck-term-popover`）。
    fn all_sessions(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let palette = self.palette;
        let texts = self.texts();
        let content: AnyElement = match &self.view {
            Some(view) if !view.available => {
                div().text_color(color(palette.danger_text)).child(format!("{}{}", texts.unavailable, view.detail)).into_any_element()
            }
            Some(_) => {
                let creating = self.creating.is_some();
                let new = if creating {
                    ui::button("term-menu-new", texts.cancel, ui::Variant::Ghost, true, palette)
                } else {
                    ui::button_with_icon("term-menu-new", "plus", texts.new, ui::Variant::Ghost, true, palette)
                }
                .on_click(cx.listener(|this, _, window, cx| this.toggle_create(None, window, cx)));
                let mut column = div().w(px(360.0)).flex().flex_col().gap(px(8.0)).child(div().flex().child(new));
                match self.new_form(cx) {
                    Some(form) => column = column.child(form),
                    None => column = column.child(self.session_list(true, cx)),
                }
                column.into_any_element()
            }
            None => div().text_color(color(palette.text_3)).child(texts.loading).into_any_element(),
        };
        div()
            .id("term-menu")
            .occlude()
            .absolute()
            .top(px(32.0))
            .left_0()
            .p(px(8.0))
            .rounded(px(10.0))
            .border_1()
            .border_color(color(palette.border_strong))
            .bg(color(palette.surface))
            .text_color(color(palette.text))
            .text_size(px(11.0))
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, 0.18),
                offset: point(px(0.0), px(8.0)),
                blur_radius: px(24.0),
                spread_radius: px(0.0),
                inset: false,
            }])
            .child(content)
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                this.menu_open = false;
                cx.notify();
            }))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
    }
}
