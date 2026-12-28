//! 侧栏的临时展开浮在工作区上方，只有钉住宽度时才调整内嵌视图。
use super::*;
use crate::motion::{self, Motion};
use std::time::Instant;

/// Keep grid breakpoints tied to the space the shell actually reserved.
/// Previewing a collapsed rail must never change the number of columns.
pub(crate) fn workspace_width(window: &Window, cx: &App) -> f32 {
    let shell = window.root::<gpui_kit::base::Root>().flatten()
        .and_then(|root| root.read(cx).view().clone().downcast::<Shell>().ok());
    let inset = shell.and_then(|shell| shell.read(cx).rail.reserved).unwrap_or(RAIL_WIDTH);
    (f32::from(window.viewport_size().width) - inset).max(0.0)
}

#[derive(Default)]
pub(crate) struct Rail {
    hovered: Option<usize>,
    peek: bool,
    hover_session: u64,
    width: Option<Motion>,
    inset: Option<Motion>,
    reserved: Option<f32>,
    plate: Option<Motion>,
}

impl Rail {
    pub fn reset_hover(&mut self) {
        self.hovered = None;
        self.peek = false;
        self.hover_session += 1;
    }

    fn hover(&mut self, index: usize, inside: bool, cx: &mut Context<Shell>) {
        if inside {
            self.hovered = Some(index);
        } else if self.hovered == Some(index) {
            self.hovered = None;
        }
        cx.notify();
    }

    // Moving into a WKWebView can bypass GPUI's mouse-leave event. Watch only
    // while previewing, and invalidate the pending delay on leave or pin.
    fn preview(&mut self, window: &mut Window, cx: &mut Context<Shell>) {
        self.hover_session += 1;
        let session = self.hover_session;
        cx.spawn_in(window, async move |shell, cx| {
            cx.background_executor().timer(Duration::from_millis(125)).await;
            loop {
                let watching = shell.update_in(cx, |shell, window, cx| {
                    let rail = &mut shell.rail;
                    if rail.hover_session != session {
                        return false;
                    }
                    if window.is_window_active() && crate::mac::pointer_in_window(window).is_some_and(|(x, y)| {
                        x < 0.0 || x > RAIL_WIDTH || y < 0.0 || y > f32::from(window.viewport_size().height)
                    }) {
                        rail.reset_hover();
                        cx.notify();
                        return false;
                    }
                    if !rail.peek {
                        rail.peek = true;
                        cx.notify();
                    }
                    true
                });
                if !matches!(watching, Ok(true)) {
                    break;
                }
                cx.background_executor().timer(Duration::from_millis(50)).await;
            }
        }).detach();
    }

    pub fn render(&mut self, view: &View<'_>, window: &Window, cx: &mut Context<Shell>) -> (Pixels, AnyElement) {
        let now = Instant::now();
        let reduced = motion::reduced();
        let p = view.palette;
        let zh = view.language == Language::Zh;
        let short = view.height < 510.0;
        let can_peek = !view.expanded && view.width >= MIN_EXPANDED;
        if !can_peek && self.peek {
            self.reset_hover();
        }
        let wide = view.expanded || (can_peek && self.peek);
        let target = if wide { RAIL_WIDTH } else { COMPACT_WIDTH };
        let inset = if view.expanded { RAIL_WIDTH } else { COMPACT_WIDTH };
        let width = self.width.get_or_insert_with(|| Motion::at(target)).move_to(target, now, reduced);
        let inset = self.inset.get_or_insert_with(|| Motion::at(inset)).move_to(inset, now, reduced);
        if width.running || inset.running { window.request_animation_frame(); }
        let w = width.value;
        self.reserved = Some(inset.value);
        let reveal = ((w - COMPACT_WIDTH) / (RAIL_WIDTH - COMPACT_WIDTH)).clamp(0.0, 1.0);
        let active = nav::rail_active(view.path);
        let current = self.hovered.or(active);
        let h = if short { 32.0 } else { 40.0 };
        let gap = if short { 2.0 } else { 4.0 };
        let caption = if short { 0.0 } else { 30.0 };
        let body_pad = 12.0;
        let row_y = body_pad + caption;
        let row_width = (w - 24.0).max(1.0);
        let ink = if p.theme.light_rail() || p.theme.is_dark() { p.text } else { 0xffffffff };
        let (start, end) = p.rail_gradient();
        let (wave, active_bg, active_ink, idle) = match p.theme {
            Resolved::Light => (0xffffff99, 0xffffffdb, 0x104f7cff, 0x334f63ff),
            Resolved::Dark => (0xd4caff2a, 0xd6ceffff, 0x211b39ff, 0xc9c8dfff),
            _ => (with_alpha(ink, 0x16), with_alpha(ink, 0x1c), ink,
                if p.theme.light_rail() || p.theme.is_dark() { p.text_2 } else { RAIL_TEXT }),
        };
        let hover = with_alpha(ink, 0x11);
        let pressed = with_alpha(ink, 0x20);
        let toggle_pad = RAIL_TOGGLE_SIZE / 2.0;
        let header = div()
            .id("rail-header")
            .flex_none().w_full().h(px(HEIGHT)).flex().items_center()
            .on_mouse_down(MouseButton::Left, cx.listener(|shell, event: &MouseDownEvent, window, _| shell.press_on_bar(event, window)))
            .on_mouse_up(MouseButton::Left, cx.listener(|shell, _, _, _| shell.release_bar()))
            .on_mouse_move(cx.listener(|shell, event: &MouseMoveEvent, window, _| shell.drag_bar(event, window)))
            // 收放过程中也不让品牌或按钮滑入红黄绿灯的区域。
            .when(wide && w >= COMPACT_WIDTH + toggle_pad + RAIL_TOGGLE_SIZE, |head| head
                .pl(px(COMPACT_WIDTH)).pr(px(toggle_pad))
                .child(div().flex_1().min_w_0().flex().items_center().gap(px(5.0))
                    .overflow_hidden().whitespace_nowrap().opacity(reveal)
                    .child(svg().path(assets::BRAND_MARK).size(px(21.0)).flex_none().text_color(color(p.highlight)))
                    .child(div().text_size(px(16.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(ink)).child("U-Brain")))
                .children(sidebar_toggle(view, idle, ink, hover, pressed, cx)));
        let section = |label: &'static str| {
            div().flex_none().w(px(row_width)).h(px(caption)).pl(px(14.0))
                .flex().items_center().whitespace_nowrap().overflow_hidden().opacity(reveal)
                .text_size(px(12.0)).font_weight(FontWeight::MEDIUM).text_color(color(idle)).child(label)
        };
        let rail = div().id("workspace-rail").absolute().left_0().top_0().occlude()
            .w(px(w)).h_full().flex().flex_col().items_center().overflow_hidden().pb(px(12.0))
            .bg(linear_gradient(155.0, linear_color_stop(color(start), 0.0), linear_color_stop(color(end), 1.0)))
            .when(w > inset.value + 1.0, |rail| rail.rounded_r(px(16.0)).shadow_md())
            .on_hover(cx.listener(|shell, inside: &bool, _, cx| {
                if !*inside {
                    shell.rail.reset_hover();
                    cx.notify();
                }
            }))
            .when(view.height > 610.0, |rail| rail.child(
                svg().path(assets::TIDE).absolute().bottom(px(70.0)).left_0().w(px(320.0)).h(px(214.0)).text_color(color(wave))
            ))
            .child(header);
        // 标题栏只管窗口操作。预览从下方导航触发，展开后可以移到标题栏固定它。
        let mut column = div().id("rail-body").relative().flex_1().w_full().pt(px(body_pad))
            .flex().flex_col().items_center()
            .on_hover(cx.listener(move |shell, inside: &bool, window, cx| {
                if can_peek && !shell.rail.peek {
                    if *inside {
                        shell.rail.preview(window, cx);
                    } else {
                        shell.rail.reset_hover();
                    }
                }
            }))
            .when(!short, |body| body.child(section(if zh { "工作区" } else { "Workspace" })));
        if p.theme == Resolved::Dark && reveal < 1.0 {
            let dock_h = (h + gap) * nav::RAIL.len() as f32 - gap + 10.0;
            column = column.child(
                div().absolute().left(px(7.0)).top(px(row_y - 5.0)).w(px(row_width + 10.0)).h(px(dock_h))
                    .rounded(px(16.0)).bg(color(0xffffff0d)).border_1().border_color(color(0xffffff1c)).opacity(1.0 - reveal)
            );
        }
        let mut lit = None;
        if let Some(index) = current {
            let y = row_y + index as f32 * (h + gap);
            let frame = self.plate.get_or_insert_with(|| Motion::at(y)).move_to(y, now, reduced);
            if frame.running { window.request_animation_frame(); }
            if (frame.value - y).abs() < h * 0.45 { lit = Some(index); }
            column = column.child(
                div().absolute().left(px(12.0)).top(px(frame.value - frame.stretch / 2.0))
                    .w(px(row_width)).h(px(h + frame.stretch)).rounded(px(11.0)).bg(color(active_bg)).shadow_sm()
            );
        } else {
            self.plate = None;
        }
        for (index, tab) in nav::RAIL.iter().enumerate() {
            let selected = active == Some(index);
            let label = if zh { tab.label_zh } else { tab.label_en };
            let tint = if lit == Some(index) { active_ink } else if selected { p.highlight } else { idle };
            let item = div().id(("rail", index)).relative().w(px(row_width)).h(px(h))
                .flex_none().flex().items_center().pl(px(19.0 - 4.0 * reveal)).gap(px(12.0))
                .rounded(px(11.0)).mb(px(gap)).overflow_hidden().cursor_pointer().whitespace_nowrap()
                .text_size(px(14.0)).text_color(color(tint))
                .font_weight(if selected { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
                .active(move |item| item.bg(color(pressed)))
                .child(icon(tab.icon, 19.0, tint))
                .child(div().opacity(reveal).child(label))
                .when(selected && lit != Some(index), |item| item.child(
                    div().absolute().right(px(7.0)).size(px(4.0)).rounded_full().bg(color(tint))
                ))
                .on_hover(cx.listener(move |shell, inside: &bool, _, cx| shell.rail.hover(index, *inside, cx)))
                .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(format!("{label}  ⌘{}", index + 1)).build(window, cx))
                .on_click(cx.listener(move |shell, _, window, cx| shell.open_rail(index, window, cx)));
            column = column.child(item);
        }
        if reveal > 0.0 && view.height >= 640.0 {
            let mut links = div().w(px(row_width)).flex_none().mt(px(8.0)).pt(px(8.0))
                .flex().flex_col().border_t_1().border_color(color(with_alpha(ink, 0x1e))).overflow_hidden()
                .opacity(reveal).child(section(if zh { "快速访问" } else { "Quick access" }));
            for (index, (target, glyph, label)) in [
                ("/today", "calendar", if zh { "今日" } else { "Today" }),
                ("/topics", "book", if zh { "话题册" } else { "Topics" }),
                ("/topics/history", "clock", if zh { "历史话题" } else { "History" }),
            ].into_iter().enumerate() {
                let current = view.path.split(['?', '#']).next() == Some(target);
                let tint = if current { p.highlight } else { idle };
                links = links.child(
                    div().id(("quick", index)).w_full().h(px(36.0)).flex_none().flex().items_center()
                        .gap(px(12.0)).pl(px(16.0)).whitespace_nowrap().rounded(px(10.0)).text_size(px(13.0))
                        .font_weight(if current { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
                        .cursor_pointer().text_color(color(tint))
                        .hover(move |row| row.bg(color(hover))).active(move |row| row.bg(color(pressed)))
                        .child(icon(glyph, 16.0, tint)).child(label)
                        .on_click(cx.listener(move |shell, _, window, cx| shell.navigate(target, window, cx)))
                );
            }
            column = column.child(links);
        }
        let palette = Palette {
            text: ink, text_2: idle, text_3: idle, surface_2: hover, chrome: p.rail,
            hover, pressed, accent: ink, accent_soft: hover,
            success: if p.theme.light_rail() || p.theme.is_dark() { p.success } else { 0x5ce3aaff },
            warn: if p.theme.light_rail() || p.theme.is_dark() { p.warn } else { 0xffc278ff },
            danger: if p.theme.light_rail() || p.theme.is_dark() { p.danger } else { 0xff8e8eff },
            ..p
        };
        let actions = View { palette, measured: view.measured.clone(), proxy: view.proxy.clone(), ..*view };
        let view = &actions;
        let mut footer = div().flex_none().w_full().flex().items_center()
            .when(wide && w >= 158.0, |bar| bar.flex_row().justify_between().px(px(15.0)))
            .when(!wide || w < 158.0, |bar| bar.flex_col().gap(px(4.0)))
            .child(measure(div().flex_none(), Float::Settings, &view.measured, settings_button(view, cx)))
            .child(measure(div().flex_none(), Float::Theme, &view.measured, theme_button(view, cx)))
            .child(measure(div().flex_none(), Float::Status, &view.measured, status_button(view, cx)));
        if let Some(tone) = view.quota {
            footer = footer.child(measure(div().flex_none(), Float::Quota, &view.measured, quota_button(tone, view, cx)));
        }
        let rail = rail.child(column.child(div().flex_1()).child(footer));
        let element = if w > inset.value {
            deferred(rail).into_any_element()
        } else {
            rail.into_any_element()
        };
        (px(inset.value), element)
    }
}
