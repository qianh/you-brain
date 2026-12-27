pub mod capsule;
pub mod float;
pub mod popups;
pub mod quota;

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use gpui_kit::prelude::*;
use gpui_kit::*;

use crate::app::Shell;
use crate::assets;
use crate::nav;
use crate::theme::{Palette, Resolved};
use float::{Float, Measured};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Language {
    Zh,
    En,
}

impl Language {
    /// `/api/config` 的 `ui.language`；不是 `en` 就按中文（网页默认也是中文）。
    pub fn parse(value: Option<&str>) -> Self {
        if value == Some("en") { Self::En } else { Self::Zh }
    }
}

/// 标题栏高度；独立的终端窗口顶栏也用它，红绿灯在两种窗口里位置一样（对齐 Alma 44px 极简顶栏）。
pub const HEIGHT: f32 = 44.0;
pub const TRAFFIC_LIGHTS: (f32, f32) = (14.0, 15.0);
pub const RAIL_WIDTH: f32 = 196.0;
pub const RAIL_PREF: &str = "you-brain.nav.expanded";
const COMPACT_WIDTH: f32 = 82.0;
const MIN_EXPANDED: f32 = 1040.0;
const RAIL_TEXT: u32 = 0xffffffd9;
const RAIL_MUTED: u32 = 0xffffff99;
const PAD_RIGHT: f32 = 12.0;
const GAP: f32 = 8.0;

pub fn expanded(width: f32, preference: Option<bool>) -> bool {
    width >= MIN_EXPANDED && preference.unwrap_or(width >= 1100.0)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProxyBadge {
    pub running: bool,
    pub external: bool,
    pub label: String,
    pub tooltip: String,
}

/// 这一帧外框要显示的东西，由 `Shell` 组装。
pub struct View<'a> {
    pub palette: Palette,
    pub theme_open: bool,
    pub width: f32,
    pub height: f32,
    pub expanded: bool,
    pub path: &'a str,
    pub language: Language,
    /// 用量图标的颜色（最紧张的窗口）；没有要显示的模型时不画图标。
    pub quota: Option<quota::Tone>,
    pub capsule: capsule::Kind,
    pub proxy: Option<ProxyBadge>,
    pub refreshing: bool,
    /// 指挥台里等你回复的终端会话数，导航栏「指挥台」上的角标。
    pub waiting: usize,
    /// 指挥台在显示：它自己有刷新按钮，标题栏的刷新收起来。
    pub deck: bool,
    pub measured: Rc<RefCell<Measured>>,
}

fn color(value: u32) -> Rgba {
    rgba(value)
}

fn icon(name: &str, size: f32, tint: u32) -> Svg {
    svg().path(assets::icon(name)).size(px(size)).flex_none().text_color(color(tint))
}

/// 记下控件画在哪里，浮层按它定位。
fn measure(wrapper: Div, float: Float, measured: &Rc<RefCell<Measured>>, child: Stateful<Div>) -> Div {
    let measured = measured.clone();
    wrapper
        .on_children_prepainted(move |bounds, _, _| {
            if let Some(bounds) = bounds.first() {
                measured.borrow_mut().set_anchor(float, *bounds);
            }
        })
        .child(child)
}

fn hoverable(element: Stateful<Div>, float: Float, cx: &mut Context<Shell>) -> Stateful<Div> {
    element.on_hover(cx.listener(move |shell, hovered: &bool, window, cx| shell.hover_float(float, *hovered, window, cx)))
}

/// 标题栏里能点的控件：按下时告诉外壳这次不是在拖窗口。
fn control<E: InteractiveElement>(element: E, cx: &mut Context<Shell>) -> E {
    element.on_mouse_down(MouseButton::Left, cx.listener(|shell, _, _, _| shell.press_on_control()))
}

/// 侧栏展开/收起图标按钮（Alma 26×26 无边框 ghost 图标）。
fn sidebar_toggle(view: &View<'_>, tint: u32, hover_tint: u32, hover_bg: u32, pressed_bg: u32, cx: &mut Context<Shell>) -> Option<Stateful<Div>> {
    let wide = view.expanded;
    (view.width >= MIN_EXPANDED).then(|| {
        let tip = match (view.language, wide) {
            (Language::Zh, true) => "收起导航",
            (Language::Zh, false) => "展开导航",
            (Language::En, true) => "Collapse sidebar",
            (Language::En, false) => "Expand sidebar",
        };
        control(
            div()
                .id("rail-toggle")
                .group("rail-toggle")
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .size(px(26.0))
                .rounded(px(7.0))
                .cursor_pointer()
                .hover(move |button| button.bg(color(hover_bg)))
                .active(move |button| button.bg(color(pressed_bg)))
                .child(icon("panel-left", 15.0, tint).group_hover("rail-toggle", move |glyph| glyph.text_color(color(hover_tint))))
                .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(tip).build(window, cx))
                .on_click(cx.listener(move |shell, _, _, cx| shell.set_rail_expanded(!wide, cx))),
            cx,
        )
    })
}

/// 标题栏（Alma 无底边极简内容顶栏）。`left`、`right` 是当前页面放进来的控件。
pub fn title_bar(view: &View<'_>, left: Option<AnyElement>, right: Option<AnyElement>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let canvas_bg = if palette.theme.is_dark() { palette.bg } else { palette.surface };
    let title = div()
        .flex_none()
        .text_size(px(13.0))
        .font_weight(FontWeight::MEDIUM)
        .text_color(color(palette.text_2))
        .whitespace_nowrap()
        .child(nav::page_title(view.path, view.language == Language::Zh));
    let wrap = |id: &'static str, element: AnyElement, cx: &mut Context<Shell>| {
        control(div().id(id).flex_none().flex().flex_row().items_center().gap(px(6.0)).child(element), cx)
    };
    let left = left.map(|element| wrap("title-left", element, cx));
    let right = right.map(|element| wrap("title-right", element, cx));
    // 侧栏收起时，展开按钮和搜索图标移到右区顶栏最左（和 Alma / macOS NavigationSplitView 一致）。
    let collapsed_toggle = (!view.expanded)
        .then(|| sidebar_toggle(view, palette.text_2, palette.text, palette.surface_2, palette.surface_3, cx))
        .flatten();
    let collapsed_search = (!view.expanded).then(|| {
        measure(
            div().flex_none(),
            Float::Search,
            &view.measured,
            search_icon(view, palette.text_2, palette.text, palette.surface_2, palette.surface_3, cx),
        )
    });
    div()
        .id("topbar")
        .flex_none()
        .h(px(HEIGHT))
        .w_full()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(GAP))
        .pl(px(12.0))
        .pr(px(PAD_RIGHT))
        .bg(color(canvas_bg))
        .relative()
        // 空白处拖动窗口、双击缩放。
        .on_mouse_down(MouseButton::Left, cx.listener(|shell, event: &MouseDownEvent, window, _| {
            shell.press_on_bar(event, window);
        }))
        .on_mouse_up(MouseButton::Left, cx.listener(|shell, _, _, _| shell.release_bar()))
        .on_mouse_move(cx.listener(|shell, event: &MouseMoveEvent, window, _| shell.drag_bar(event, window)))
        .children(collapsed_toggle)
        .children(collapsed_search)
        .when(!view.deck, |bar| bar.child(title))
        .children(left)
        .child(div().flex_1().min_w(px(8.0)))
        .children(right)
        .when_some(view.proxy.as_ref(), |bar, badge| bar.child(control(proxy_button(badge, view, cx), cx)))
        .when(!view.deck, |bar| bar.child(measure(div().flex_none(), Float::Refresh, &view.measured, refresh_button(view, cx))))
}

/// 顶栏网络与代理快捷状态胶囊（Alma 风格：无外框轻胶囊，悬停浅底；绿=U-Brain 代理运行中、琥珀=外部 SFM、灰=已关闭）。
fn proxy_button(badge: &ProxyBadge, view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let current = view.path.contains("section=network");
    let dot = if badge.running && !badge.external {
        palette.success
    } else if badge.running && badge.external {
        palette.warn
    } else {
        palette.text_3
    };
    let tint = if current { palette.text } else { palette.text_2 };
    let tip = badge.tooltip.clone();
    let label = badge.label.clone();
    let show_label = view.width >= 960.0;
    div()
        .id("topbar-proxy")
        .group("topbar-proxy")
        .flex_none()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(5.0))
        .h(px(26.0))
        .px(px(if show_label { 8.0 } else { 6.0 }))
        .rounded(px(7.0))
        .when(current, |el| el.bg(color(palette.surface_2)))
        .text_color(color(tint))
        .text_size(px(12.0))
        .font_weight(FontWeight::MEDIUM)
        .cursor_pointer()
        .hover(move |el| el.bg(color(palette.surface_2)).text_color(color(palette.text)))
        .active(move |el| el.bg(color(palette.surface_3)))
        .child(div().size(px(6.0)).rounded_full().flex_none().bg(color(dot)))
        .child(icon("globe", 13.5, tint).group_hover("topbar-proxy", move |glyph| glyph.text_color(color(palette.text))))
        .when(show_label, |el| el.child(label))
        .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(tip.clone()).build(window, cx))
        .on_click(cx.listener(|shell, _, window, cx| shell.navigate("/settings?section=network", window, cx)))
}

/// 左侧通顶导航栏（所有主题统一采用 Alma 的通顶结构、1px 右分割线、轻平选中胶囊与底部图标行）。
pub fn rail(view: &View<'_>, cx: &mut Context<Shell>) -> Div {
    let palette = view.palette;
    let active = nav::rail_active(view.path);
    let wide = view.expanded;
    let width = if wide { RAIL_WIDTH } else { COMPACT_WIDTH };
    let zh = view.language == Language::Zh;
    let short = view.height < 510.0;
    let classic = matches!(palette.theme, Resolved::Light | Resolved::Dark);
    let light_rail = palette.theme.light_rail();
    let dark_theme = palette.theme.is_dark();
    let ink = if light_rail || dark_theme { palette.text } else { 0xffffffff };
    let idle_text = if classic || light_rail || dark_theme {
        palette.text_2
    } else {
        RAIL_TEXT
    };
    let muted = if classic || light_rail || dark_theme {
        palette.text_3
    } else {
        RAIL_MUTED
    };
    let active_bg = if classic {
        palette.surface_2
    } else if light_rail {
        with_alpha(ink, 0x14)
    } else {
        with_alpha(ink, 0x1b)
    };
    let hover = if classic {
        palette.hover
    } else if light_rail {
        with_alpha(ink, 0x0b)
    } else {
        with_alpha(ink, 0x11)
    };
    let pressed = if classic {
        palette.surface_3
    } else if light_rail {
        with_alpha(ink, 0x1c)
    } else {
        with_alpha(ink, 0x24)
    };
    let divider = if light_rail || dark_theme { palette.border } else { with_alpha(ink, 0x18) };

    // 侧栏顶部 44px 标题区：左侧留给红绿灯，右侧放 [panel-left] 和 [search]（和 Alma 完全一致）。
    let header = div()
        .id("rail-header")
        .flex_none()
        .w_full()
        .h(px(HEIGHT))
        .flex()
        .flex_row()
        .items_center()
        .justify_end()
        .gap(px(2.0))
        .pr(px(10.0))
        .on_mouse_down(MouseButton::Left, cx.listener(|shell, event: &MouseDownEvent, window, _| {
            shell.press_on_bar(event, window);
        }))
        .on_mouse_up(MouseButton::Left, cx.listener(|shell, _, _, _| shell.release_bar()))
        .on_mouse_move(cx.listener(|shell, event: &MouseMoveEvent, window, _| shell.drag_bar(event, window)))
        .when(wide, |head| {
            head.children(sidebar_toggle(view, muted, ink, hover, pressed, cx)).child(measure(
                div().flex_none(),
                Float::Search,
                &view.measured,
                search_icon(view, muted, ink, hover, pressed, cx),
            ))
        });

    let section = |label: &'static str| {
        div()
            .flex_none()
            .w_full()
            .pl(px(14.0))
            .pt(px(8.0))
            .pb(px(3.0))
            .text_size(px(11.0))
            .font_weight(FontWeight::MEDIUM)
            .text_color(color(muted))
            .child(label)
    };
    let mut column = div()
        .flex_none()
        .w(px(width))
        .h_full()
        .flex()
        .flex_col()
        .items_center()
        .gap(px(2.0))
        .pb(px(8.0))
        .bg(color(palette.rail))
        .border_r_1()
        .border_color(color(divider))
        .child(header)
        .when(wide && !short, |column| column.child(section(if zh { "工作区" } else { "Workspace" })));
    for (index, tab) in nav::RAIL.iter().enumerate() {
        let selected = active == Some(index);
        let label = match view.language {
            Language::Zh => tab.label_zh,
            Language::En if index == 0 => "Deck",
            Language::En => tab.label_en,
        };
        let label_tint = if selected { ink } else { idle_text };
        let icon_tint = if selected { ink } else { muted };
        let group: SharedString = format!("rail-{index}").into();
        let badge = (index == 0 && view.waiting > 0).then(|| {
            div()
                .absolute()
                .top(px(if wide { 7.0 } else { 2.0 }))
                .right(px(8.0))
                .min_w(px(16.0))
                .h(px(16.0))
                .px(px(4.0))
                .rounded(px(8.0))
                .bg(color(palette.warn))
                .text_color(color(if dark_theme { palette.chrome } else { 0xffffffff }))
                .text_size(px(10.0))
                .font_weight(FontWeight::SEMIBOLD)
                .line_height(px(16.0))
                .flex()
                .justify_center()
                .child(if view.waiting > 9 { "9+".to_string() } else { view.waiting.to_string() })
        });
        let item = div()
            .id(("rail", index))
            .group(group.clone())
            .relative()
            .w(px(width - 16.0))
            .h(px(if wide { 30.0 } else if short { 30.0 } else { 44.0 }))
            .flex_none()
            .flex()
            .when(wide, |row| row.flex_row().px(px(9.0)).gap(px(8.0)))
            .when(!wide, |row| row.flex_col().justify_center().gap(px(2.0)))
            .items_center()
            .rounded(px(7.0))
            .cursor_pointer()
            .whitespace_nowrap()
            .text_size(px(if wide { 13.0 } else if zh { 11.0 } else { 10.0 }))
            .font_weight(if selected { FontWeight::MEDIUM } else { FontWeight::NORMAL })
            .text_color(color(label_tint))
            .when(selected, |item| item.bg(color(active_bg)))
            .when(!selected, |item| item.hover(move |item| item.bg(color(hover)).text_color(color(ink))).active(move |item| item.bg(color(pressed))))
            .child(icon(tab.icon, if wide { 14.5 } else { 15.5 }, icon_tint).when(!selected, |icon| icon.group_hover(group, move |icon| icon.text_color(color(ink)))))
            .when(wide || !short, |item| item.child(label))
            .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(format!("{label}  ⌘{}", index + 1)).build(window, cx))
            .children(badge)
            .on_click(cx.listener(move |shell, _, window, cx| shell.open_rail(index, window, cx)));
        column = column.child(item);
    }
    if wide && view.height >= 640.0 {
        column = column.child(div().h(px(6.0))).child(section(if zh { "快速访问" } else { "Quick access" }));
        for (index, (target, glyph, label)) in [
            ("/search", "search", if zh { "全局搜索" } else { "Search" }),
            ("/today", "calendar", if zh { "今日" } else { "Today" }),
            ("/topics", "book", if zh { "话题册" } else { "Topics" }),
            ("/topics/history", "clock", if zh { "历史话题" } else { "History" }),
        ].into_iter().enumerate() {
            let current = view.path.split(['?', '#']).next() == Some(target);
            let group: SharedString = format!("quick-{index}").into();
            column = column.child(
                div()
                    .id(("quick", index))
                    .group(group.clone())
                    .w(px(width - 16.0))
                    .h(px(29.0))
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .px(px(9.0))
                    .rounded(px(7.0))
                    .text_size(px(13.0))
                    .font_weight(if current { FontWeight::MEDIUM } else { FontWeight::NORMAL })
                    .cursor_pointer()
                    .text_color(color(if current { ink } else { idle_text }))
                    .when(current, |row| row.bg(color(active_bg)))
                    .when(!current, |row| row.hover(move |row| row.bg(color(hover)).text_color(color(ink))).active(move |row| row.bg(color(pressed))))
                    .child(icon(glyph, 14.0, if current { ink } else { muted }).when(!current, |glyph| glyph.group_hover(group, move |glyph| glyph.text_color(color(ink)))))
                    .child(label)
                    .on_click(cx.listener(move |shell, _, window, cx| shell.navigate(target, window, cx))),
            );
        }
    }
    column = column.child(div().flex_1());
    let rail_palette = Palette {
        text: ink,
        text_2: muted,
        text_3: muted,
        surface_2: active_bg,
        chrome: palette.rail,
        hover,
        pressed,
        accent: ink,
        accent_soft: active_bg,
        success: if light_rail || dark_theme { palette.success } else { 0x5ce3aaff },
        warn: if light_rail || dark_theme { palette.warn } else { 0xffc278ff },
        danger: if light_rail || dark_theme { palette.danger } else { 0xff8e8eff },
        ..palette
    };
    let actions = View { palette: rail_palette, measured: view.measured.clone(), proxy: view.proxy.clone(), ..*view };
    let view = &actions;
    // 底部操作区：展开时横向一行紧凑图标（设置最左，和 Alma 左下 ⚙ 完全一致）；收起时竖排紧凑图标。
    let mut footer = div()
        .flex_none()
        .w_full()
        .flex()
        .when(wide, |bar| bar.flex_row().items_center().gap(px(4.0)).px(px(10.0)).pt(px(6.0)))
        .when(!wide, |bar| bar.flex_col().items_center().gap(px(3.0)).pt(px(6.0)))
        .child(measure(div().flex_none(), Float::Settings, &view.measured, settings_button(view, cx)))
        .child(measure(div().flex_none(), Float::Theme, &view.measured, theme_button(view, cx)))
        .child(measure(div().flex_none(), Float::Status, &view.measured, status_button(view, cx)));
    if let Some(tone) = view.quota {
        footer = footer.child(measure(div().flex_none(), Float::Quota, &view.measured, quota_button(tone, view, cx)));
    }
    column.child(footer)
}

/// 导航栏底部的主题快捷切换图标：悬停或点击弹出主题卡片浮层，一键即时换肤。
fn theme_button(view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let open = view.theme_open;
    let tint = if open { palette.text } else { palette.text_2 };
    let glyph = icon("palette", 15.0, tint).when(!open, |icon| {
        icon.group_hover("theme", move |icon| icon.text_color(color(palette.text)))
    });
    rail_icon_button("theme", palette, open, glyph)
        .on_hover(cx.listener(|shell, hovered: &bool, window, cx| shell.hover_float(Float::Theme, *hovered, window, cx)))
        .on_click(cx.listener(|shell, _, _, cx| shell.toggle_panel(Float::Theme, cx)))
}

/// 导航栏底部的用量图标：颜色跟着最紧张的窗口走；停一下或点一下弹出各模型明细。
fn quota_button(tone: quota::Tone, view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let (tint, hover) = match tone {
        quota::Tone::Ok => (palette.text_2, Some(palette.text)),
        quota::Tone::Warn => (palette.warn, None),
        quota::Tone::Danger => (palette.danger, None),
    };
    let glyph = icon("gauge", 15.0, tint)
        .when_some(hover, |icon, hover| icon.group_hover("quota", move |icon| icon.text_color(color(hover))));
    rail_icon_button("quota", palette, false, glyph)
        .on_hover(cx.listener(|shell, hovered: &bool, window, cx| shell.hover_float(Float::Quota, *hovered, window, cx)))
        .on_click(cx.listener(|shell, _, _, cx| shell.toggle_panel(Float::Quota, cx)))
}

/// Alma 风格 26×26 无边框搜索图标（位于侧栏顶部右侧，收起时位于主区顶栏左侧）。
fn search_icon(view: &View<'_>, tint: u32, hover_tint: u32, hover_bg: u32, pressed_bg: u32, cx: &mut Context<Shell>) -> Stateful<Div> {
    let current = nav::search_active(view.path);
    let icon_tint = if current { hover_tint } else { tint };
    let trigger = div()
        .id("search")
        .group("search")
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(26.0))
        .rounded(px(7.0))
        .cursor_pointer()
        .when(current, |button| button.bg(color(hover_bg)))
        .when(!current, |button| button.hover(move |button| button.bg(color(hover_bg))).active(move |button| button.bg(color(pressed_bg))))
        .child(icon("search", 15.0, icon_tint).when(!current, |glyph| glyph.group_hover("search", move |glyph| glyph.text_color(color(hover_tint)))))
        .on_click(cx.listener(|shell, _, window, cx| shell.open_palette(window, cx)));
    control(hoverable(trigger, Float::Search, cx), cx)
}

pub(crate) fn kbd(text: &'static str, palette: Palette) -> Div {
    div()
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .h(px(18.0))
        .px(px(5.0))
        .rounded(px(4.0))
        .border_1()
        .border_color(color(palette.border))
        .bg(color(palette.surface_2))
        .text_color(color(palette.text_2))
        .text_size(px(10.5))
        .font_weight(FontWeight::MEDIUM)
        .child(text)
}

/// 运行状态：图标右上角一个色点（正常绿、有提醒黄、出错红、离线灰），点开状态页。
fn status_button(view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let dot = match view.capsule {
        capsule::Kind::Ok => palette.success,
        capsule::Kind::Warn => palette.warn,
        capsule::Kind::RefineError | capsule::Kind::SyncError => palette.danger,
        capsule::Kind::Offline => palette.text_3,
    };
    let current = nav::is_status(view.path);
    let tint = if current { palette.text } else { palette.text_2 };
    let glyph = icon("activity", 15.0, tint).when(!current, |icon| icon.group_hover("status", move |icon| icon.text_color(color(palette.text))));
    let button = rail_icon_button("status", palette, current, glyph)
        .relative()
        .child(
            div()
                .absolute()
                .top(px(4.0))
                .right(px(4.0))
                .size(px(6.5))
                .rounded_full()
                .border_1()
                .border_color(color(palette.chrome))
                .bg(color(dot)),
        )
        .on_click(cx.listener(|shell, _, window, cx| shell.navigate(nav::STATUS_TARGET, window, cx)));
    hoverable(button, Float::Status, cx)
}

/// 侧栏底部 26×26 无边框 ghost 图标（Alma 左下角 ⚙ 同款规格）。
fn rail_icon_button(id: &'static str, palette: Palette, current: bool, glyph: Svg) -> Stateful<Div> {
    div()
        .id(id)
        .group(id)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(26.0))
        .rounded(px(7.0))
        .cursor_pointer()
        .child(glyph)
        .when(current, |button| button.bg(color(palette.surface_2)))
        .when(!current, |button| {
            button.hover(move |button| button.bg(color(palette.hover))).active(move |button| button.bg(color(palette.pressed)))
        })
}

/// `.icon-btn`：26 见方（Alma mgIconBtn），无边框，悬停轻底。
fn icon_button(id: &'static str, palette: Palette, current: bool) -> Stateful<Div> {
    let tint = if current { palette.text } else { palette.text_2 };
    div()
        .id(id)
        .group(id)
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .size(px(26.0))
        .rounded(px(7.0))
        .cursor_pointer()
        .text_color(color(tint))
        .when(current, |button| button.bg(color(palette.surface_2)))
        .when(!current, |button| {
            button
                .hover(move |button| button.bg(color(palette.surface_2)).text_color(color(palette.text)))
                .active(move |button| button.bg(color(palette.surface_3)))
        })
}

fn refresh_button(view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let glyph = icon("refresh", 15.0, palette.text_2).group_hover("refresh", move |icon| icon.text_color(color(palette.text)));
    let glyph: AnyElement = if view.refreshing {
        glyph
            .with_animation(
                "refresh-spin",
                Animation::new(Duration::from_millis(800)).repeat(),
                |icon, delta| icon.with_transformation(Transformation::rotate(percentage(delta))),
            )
            .into_any_element()
    } else {
        glyph.into_any_element()
    };
    let button = icon_button("refresh", palette, false)
        .child(glyph)
        .on_click(cx.listener(|shell, _, window, cx| shell.refresh(window, cx)));
    control(hoverable(button, Float::Refresh, cx), cx)
}

fn settings_button(view: &View<'_>, cx: &mut Context<Shell>) -> Stateful<Div> {
    let palette = view.palette;
    let current = nav::settings_active(view.path);
    let tint = if current { palette.text } else { palette.text_2 };
    let glyph = icon("settings", 15.0, tint).when(!current, |icon| {
        icon.group_hover("settings", move |icon| icon.text_color(color(palette.text)))
    });
    let button = rail_icon_button("settings", palette, current, glyph)
        .on_click(cx.listener(|shell, _, window, cx| shell.navigate(nav::SETTINGS_TARGET, window, cx)));
    hoverable(button, Float::Settings, cx)
}

/// 0xRRGGBBAA 换透明度。
fn with_alpha(value: u32, alpha: u8) -> u32 {
    (value & 0xffffff00) | alpha as u32
}

#[cfg(test)]
mod tests {
    // 不能 `use super::*`：那会把 GPUI 的 `test` 宏带进来，盖掉标准库的 `#[test]`。
    use super::{expanded, with_alpha, Language};

    #[test]
    fn navigation_respects_choice_and_reserves_working_space() {
        assert!(expanded(1100.0, None));
        assert!(!expanded(960.0, Some(true)));
        assert!(!expanded(1600.0, Some(false)));
        assert!(expanded(1080.0, Some(true)));
    }

    #[test]
    fn reads_the_ui_language() {
        assert_eq!(Language::parse(Some("en")), Language::En);
        assert_eq!(Language::parse(Some("zh")), Language::Zh);
        assert_eq!(Language::parse(None), Language::Zh);
    }

    #[test]
    fn replaces_only_the_alpha() {
        assert_eq!(with_alpha(0x5046e5ff, 0x52), 0x5046e552);
    }
}
