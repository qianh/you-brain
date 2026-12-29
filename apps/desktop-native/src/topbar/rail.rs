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

fn in_menu(x: f32, y: f32, rows: &std::ops::Range<f32>) -> bool {
    (0.0..COMPACT_WIDTH).contains(&x) && rows.contains(&y)
}

#[derive(Default)]
pub(crate) struct Rail {
    peek: bool,
    hover_session: u64,
    width: Option<Motion>,
    inset: Option<Motion>,
    reserved: Option<f32>,
    selection: Option<Motion>,
}

impl Rail {
    pub fn reset_hover(&mut self) {
        self.peek = false;
        self.hover_session += 1;
    }

    // Moving into a WKWebView can bypass GPUI's mouse-leave event. Watch only
    // while previewing, and invalidate the pending delay on leave or pin.
    fn preview(&mut self, rows: std::ops::Range<f32>, window: &mut Window, cx: &mut Context<Shell>) {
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
                        if rail.peek {
                            x < 0.0 || x > RAIL_WIDTH || y < 0.0 || y > f32::from(window.viewport_size().height)
                        } else {
                            // 延时期间可能已经快速滑进下方工具区或相邻的 WKWebView。
                            !in_menu(x, y, &rows)
                        }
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
        let h = if short { 32.0 } else { 40.0 };
        let gap = if short { 2.0 } else { 4.0 };
        let caption = if short { 0.0 } else { 30.0 };
        let body_pad = 12.0;
        let row_y = body_pad + caption;
        let row_width = w - 24.0 * reveal;
        let plate_left = 6.0 + 6.0 * reveal;
        let icon_padding = (COMPACT_WIDTH - 19.0) / 2.0;
        let icon_padding = icon_padding + (15.0 - icon_padding) * reveal;
        let overlays = w > inset.value;
        let liquid = crate::glass::liquid(p);
        let joined = liquid || (crate::glass::enabled() && w <= inset.value + 0.5);
        let light = p.theme.light_rail() || (joined && !p.theme.is_dark());
        let ink = if light || p.theme.is_dark() { p.text } else { 0xffffffff };
        let (start, end) = p.rail_gradient();

        let (wave, idle) = match p.theme {
            Resolved::Light => (0xffffff99, 0x334f63ff),
            Resolved::Dark => (0xd4caff2a, 0xf1ecffff),
            _ => (with_alpha(ink, 0x16), if light || p.theme.is_dark() { p.text_2 } else { RAIL_TEXT }),
        };
        let hover = with_alpha(ink, 0x11);
        let pressed = with_alpha(ink, 0x20);
        let (brand, title, toggle) = if joined {
            (p.accent, p.text, p.text_2)
        } else {
            (p.highlight, ink, idle)
        };
        let toggle_pad = RAIL_TOGGLE_SIZE / 2.0;
        let header = div()
            .id("rail-header")
            .flex_none().w_full().h(px(HEIGHT)).flex().items_center()
            .on_mouse_down(MouseButton::Left, cx.listener(|shell, event: &MouseDownEvent, window, _| shell.press_on_bar(event, window)))
            .on_mouse_up(MouseButton::Left, cx.listener(|shell, _, _, _| shell.release_bar()))
            .on_mouse_move(cx.listener(|shell, event: &MouseMoveEvent, window, _| shell.drag_bar(event, window)))
            // 收放过程中也不让品牌或按钮滑入红黄绿灯的区域。
            .when(wide && w >= TRAFFIC_LIGHTS_WIDTH + toggle_pad + RAIL_TOGGLE_SIZE, |head| head
                .pl(px(TRAFFIC_LIGHTS_WIDTH)).pr(px(toggle_pad))
                .child(div().flex_1().min_w_0().flex().items_center().gap(px(5.0))
                    .overflow_hidden().whitespace_nowrap().opacity(reveal)
                    .child(svg().path(assets::BRAND_MARK).size(px(21.0)).flex_none().text_color(color(brand)))
                    .child(div().text_size(px(16.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(title)).child("U-Brain")))
                .children(sidebar_toggle(view, toggle, title, with_alpha(title, 0x11), with_alpha(title, 0x20), cx)));
        let section = |label: &'static str| {
            div().flex_none().w(px(row_width)).h(px(caption)).pl(px(14.0))
                .flex().items_center().whitespace_nowrap().overflow_hidden().opacity(reveal)
                .text_size(px(12.0)).font_weight(FontWeight::MEDIUM).text_color(color(idle)).child(label)
        };
        let rail = div().id("workspace-rail").absolute().left_0().top_0().occlude()
            .w(px(w)).h_full().flex().flex_col().items_center().overflow_hidden()
            .when(liquid && overlays, |rail| rail.child(crate::glass::rail_backdrop(p)).child(title_background(p)))
            .when(joined, |rail| {
                let panel = if liquid { crate::glass::liquid_rail(p) } else { crate::glass::navigation(p, 23.) };
                rail.child(panel.absolute().top(px(HEIGHT + 3.)).bottom(px(5.)).left(px(4.)).right(px(4.)))
            })
            .when(!joined, |rail| rail.bg(linear_gradient(155.0, linear_color_stop(color(start), 0.0), linear_color_stop(color(end), 1.0))))
            .when(w > inset.value + 1.0, |rail| rail.rounded_r(px(16.0)).shadow_md())
            .on_hover(cx.listener(|shell, inside: &bool, _, cx| {
                if !*inside {
                    shell.rail.reset_hover();
                    cx.notify();
                }
            }))
            .when(!joined && view.height > 610.0, |rail| rail.child(
                svg().path(assets::TIDE).absolute().bottom(px(70.0)).left_0().w(px(320.0)).h(px(214.0)).text_color(color(wave))
            ))
            .child(header);
        let mut column = div().id("rail-body").relative().flex_1().w_full().pt(px(body_pad)).pb(px(12.0))
            .flex().flex_col().items_center();
        // 仅主菜单启动悬停计时，展开后仍可移到标题栏固定或选择快捷入口。
        let menu_top = HEIGHT + row_y;
        let menu_bottom = menu_top + nav::RAIL.len() as f32 * (h + gap) - gap;
        let mut menu = div().id("rail-menu").w_full().flex_none().flex().flex_col().items_center()
            .on_hover(cx.listener(move |shell, inside: &bool, window, cx| {
                if can_peek && !shell.rail.peek {
                    if *inside {
                        shell.rail.preview(menu_top..menu_bottom, window, cx);
                    } else {
                        shell.rail.reset_hover();
                    }
                }
            }));
        // 只跟随已确认的路由，快速连点从当前画面接着走。
        let position = active.map(|index| {
            let target = index as f32;
            let frame = self.selection.get_or_insert_with(|| Motion::slide(target)).move_to(target, now, reduced);
            if frame.running { window.request_animation_frame(); }
            frame.value
        });
        let y = position.map(|index| row_y + index * (h + gap));
        if let Some(y) = y {
            let shine = if liquid {
                color(p.text).alpha(0.12)
            } else {
                color(if joined { p.accent } else { ink }).alpha(if p.theme.is_dark() { 0.26 } else { 0.16 })
            };
            let margin = plate_left.max(9.);
            column = column.child(
                div().absolute().top(px(y)).left(px(margin)).right(px(margin))
                    .h(px(h)).rounded(px(h / 2.)).bg(shine)
            );
        } else {
            self.selection = None;
        }
        if !short {
            column = column.child(section(if zh { "工作区" } else { "Workspace" }));
        }
        let active_ink = if joined { p.text } else { ink };
        for (index, tab) in nav::RAIL.iter().enumerate() {
            let selected = active == Some(index);
            let label = if zh { tab.label_zh } else { tab.label_en };
            // 只改变滑块覆盖的那部分文字和图标的颜色。
            let offset = position.map(|pos| (pos - index as f32) * (h + gap)).unwrap_or(h);
            let overlap = (h - offset.abs()).max(0.0);
            let line = |tint| div().w_full().h(px(h)).flex_none().flex().items_center()
                .pl(px(icon_padding)).gap(px(12.0)).text_color(color(tint))
                .child(icon(tab.icon, 19.0, tint))
                .child(div().opacity(reveal).child(label));
            let glow = if light { 0.22 } else { 0.08 };
            let item = div().id(("rail", index)).relative().w(px(row_width)).h(px(h))
                .flex_none().rounded(px(11.0)).mb(px(gap)).overflow_hidden().cursor_pointer().whitespace_nowrap()
                .text_size(px(14.0))
                .font_weight(if selected { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
                .when(overlap == 0.0, |item| item.hover(move |row| row.bg(color(0xffffffff).alpha(glow))))
                .active(move |item| item.bg(color(0xffffffff).alpha(glow * 1.4)))
                .child(line(if overlap == h { active_ink } else { idle }))
                .when(overlap > 0.0 && overlap < h, |item| {
                    let top = offset.max(0.0);
                    item.child(div().absolute().left_0().top(px(top)).h(px(overlap)).w_full().overflow_hidden()
                        .child(line(active_ink).absolute().top(px(-top))))
                })
                .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(format!("{label}  ⌘{}", index + 1)).build(window, cx))
                .on_click(cx.listener(move |shell, _, window, cx| shell.open_rail(index, window, cx)));
            menu = menu.child(item);
        }
        column = column.child(menu);
        // 六个菜单加上悬停时竖排的四个工具，需为快速访问留出完整高度。
        let links_min_height = if !view.expanded && view.quota.is_some() { 660.0 } else { 640.0 };
        if reveal > 0.0 && view.height >= links_min_height {
            let mut links = div().w(px(row_width)).flex_none().mt(px(8.0)).pt(px(8.0))
                .flex().flex_col().border_t_1().border_color(color(with_alpha(ink, 0x1e))).overflow_hidden()
                .opacity(reveal).child(section(if zh { "快速访问" } else { "Quick access" }));
            for (index, (target, glyph, label)) in [
                ("/today", "calendar", if zh { "今日" } else { "Today" }),
                ("/topics", "book", if zh { "话题册" } else { "Topics" }),
                ("/topics/history", "clock", if zh { "历史话题" } else { "History" }),
            ].into_iter().enumerate() {
                let current = view.path.split(['?', '#']).next() == Some(target);
                let tint = if current { active_ink } else { idle };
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
            success: if light || p.theme.is_dark() { p.success } else { 0x5ce3aaff },
            warn: if light || p.theme.is_dark() { p.warn } else { 0xffc278ff },
            danger: if light || p.theme.is_dark() { p.danger } else { 0xff8e8eff },
            ..p
        };
        let actions = View { palette, measured: view.measured.clone(), proxy: view.proxy.clone(), ..*view };
        let view = &actions;
        // 临时预览不重排底部按钮，移入工具区时鼠标下的按钮保持原位。
        let horizontal = view.expanded && w >= 158.0;
        let mut footer = div().flex_none().flex().items_center()
            .when(horizontal, |bar| bar.w_full().flex_row().justify_between().px(px(15.0)))
            .when(!horizontal, |bar| bar.w(px(COMPACT_WIDTH)).flex_col().gap(px(4.0)))
            .child(measure(div().flex_none(), Float::Settings, &view.measured, settings_button(view, cx)))
            .child(measure(div().flex_none(), Float::Theme, &view.measured, theme_button(view, cx)))
            .child(measure(div().flex_none(), Float::Status, &view.measured, status_button(view, cx)));
        if let Some(tone) = view.quota {
            footer = footer.child(measure(div().flex_none(), Float::Quota, &view.measured, quota_button(tone, view, cx)));
        }
        let tools = div().id("rail-tools").w_full().flex_1().flex().flex_col().justify_end()
            .on_hover(cx.listener(|shell, inside: &bool, _, cx| {
                if *inside && shell.rail.peek {
                    shell.rail.reset_hover();
                    cx.notify();
                }
            }))
            .child(footer);
        let rail = rail.child(column.child(tools));
        let element = if overlays {
            deferred(rail).into_any_element()
        } else {
            rail.into_any_element()
        };
        (px(inset.value), element)
    }
}

#[cfg(test)]
mod tests {
    use super::{COMPACT_WIDTH, HEIGHT, in_menu, nav};

    #[test]
    fn only_primary_rows_trigger_peek() {
        for (row_height, gap, caption) in [(40., 4., 30.), (32., 2., 0.)] {
            let top = HEIGHT + 12. + caption;
            let rows = top..top + nav::RAIL.len() as f32 * (row_height + gap) - gap;
            assert!(in_menu(COMPACT_WIDTH / 2., top, &rows));
            assert!(in_menu(COMPACT_WIDTH / 2., rows.end - 1., &rows));
            assert!(!in_menu(COMPACT_WIDTH, top, &rows));
            for y in [HEIGHT, top - 1., rows.end, 400., 800.] {
                assert!(!in_menu(COMPACT_WIDTH / 2., y, &rows));
            }
        }
    }
}
