//! 话题页界面（网页 `pages/topics.tsx`）：左边列表（状态筛选、历史区搜索），右边详情。
//! 窄窗口（小于 860 像素）一次只显示列表或详情。这一步只读，改名、改状态等写操作在后面。

use std::time::{Duration, Instant};

use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use you_brain_desktop_core::client::ClientError;

mod edit;
mod reorganize_view;

use edit::Edit;
use reorganize_view::Reorganize;

use super::logic::{self, Route, StatusFilter};
use super::reorganize;
use super::model::{self, Detail, SessionLink, Status, TopicItem, Zone};
use crate::deck::Endpoint;
use crate::deck::ui::{Variant, alpha, button, color, icon};
use crate::markdown;
use crate::settings::account::{Device, device_label, parse_devices};
use crate::settings::capture_view::source_tile_sized;
use crate::settings::logic::source_label;
use crate::settings::t;
use crate::theme::Palette;
use crate::todos::logic::{format_relative, short_stamp};
use crate::todos::local_offset;
use crate::todos::widgets::segmented;
use crate::topbar::Language;

const POLL: Duration = Duration::from_secs(5);
const SLOW_POLL: Duration = Duration::from_secs(30);
const PAGE_PAD: f32 = 20.0;
/// 窄于这个宽度就一次只显示列表或详情。
const NARROW: f32 = 859.0;
const RAIL_WIDTH: f32 = 308.0;
const ROW_HEIGHT: f32 = 66.0;
const READ_WIDTH: f32 = 796.0;
/// 话题页折叠时显示的行数。
const FOLDED_LINES: usize = 14;
/// 摘要折叠成几行；估算超过才给「展开」（网页按实际溢出判断）。
const SUMMARY_LINES: usize = 6;

pub const MEMORY_TAB_PREF: &str = "you-brain.memory.tab";

pub enum TopicsEvent {
    /// 换地址：话题、分区、今日页、状态页。
    Navigate(String),
    /// 改了偏好：外壳转给网页。
    Pref { key: String, value: String },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Idle,
    Loading,
    Ready,
    Missing,
    Failed,
}

pub struct Topics {
    endpoint: Endpoint,
    language: Language,
    palette: Palette,
    visible: bool,
    route: Route,
    topics: Vec<TopicItem>,
    devices: Vec<Device>,
    loaded: bool,
    offline: bool,
    failed: bool,
    filter: StatusFilter,
    query: Entity<InputState>,
    cursor: Option<String>,
    detail: Option<Detail>,
    phase: Phase,
    sequence: u64,
    detail_sequence: u64,
    last_load: Option<Instant>,
    last_slow: Option<Instant>,
    summary_open: bool,
    page_open: bool,
    superseded_open: bool,
    /// 当前列表里可见的话题（`topics` 里的下标），每次渲染重算。
    rows: Vec<usize>,
    list_scroll: UniformListScrollHandle,
    detail_scroll: ScrollHandle,
    /// 详情里会话一节在子项里的位置，和已经定位过的会话。
    sessions_at: Option<usize>,
    located: Option<(String, String)>,
    focus: FocusHandle,
    edit: Edit,
    reorg: Reorganize,
}

impl EventEmitter<TopicsEvent> for Topics {}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

impl Topics {
    pub fn new(endpoint: Endpoint, language: Language, palette: Palette, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let query = cx.new(|cx| InputState::new(window, cx).placeholder(t(language, "searchTopics", &[])));
        cx.subscribe_in(&query, window, |this, _, event: &InputEvent, _, cx| {
            if let InputEvent::Change = event {
                this.list_scroll.scroll_to_item(0, ScrollStrategy::Top);
                cx.notify();
            } else if let InputEvent::PressEnter { .. } = event {
                if let Some(id) = this.rows.first().and_then(|index| this.topics.get(*index)).map(|topic| topic.id.clone()) {
                    this.open_topic(&id, cx);
                }
            }
        })
        .detach();
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_millis(500)).await;
                if this.update(cx, |this, cx| this.tick(cx)).is_err() {
                    return;
                }
            }
        })
        .detach();
        Self {
            endpoint,
            language,
            palette,
            visible: false,
            route: Route { zone: Zone::Active, id: None, session: None },
            topics: Vec::new(),
            devices: Vec::new(),
            loaded: false,
            offline: false,
            failed: false,
            filter: StatusFilter::All,
            query,
            cursor: None,
            detail: None,
            phase: Phase::Idle,
            sequence: 0,
            detail_sequence: 0,
            last_load: None,
            last_slow: None,
            summary_open: false,
            page_open: false,
            superseded_open: false,
            rows: Vec::new(),
            list_scroll: UniformListScrollHandle::new(),
            detail_scroll: ScrollHandle::new(),
            sessions_at: None,
            located: None,
            focus: cx.focus_handle(),
            edit: Edit::new(language, window, cx),
            reorg: Reorganize::new(),
        }
    }

    // ---- 外壳调用 ----

    pub fn set_visible(&mut self, visible: bool, cx: &mut Context<Self>) {
        if self.visible == visible {
            return;
        }
        self.visible = visible;
        if visible {
            self.last_load = None;
            self.last_slow = None;
        }
        cx.notify();
    }

    /// 地址变了（点话题、换分区、从别处跳进来）。
    pub fn set_route(&mut self, path: &str, cx: &mut Context<Self>) {
        let route = logic::parse_route(path);
        if route == self.route {
            return;
        }
        let topic_changed = route.id != self.route.id;
        if route.zone != self.route.zone {
            // 分区的筛选和搜索各管各的。
            self.filter = StatusFilter::All;
            self.cursor = None;
            self.list_scroll.scroll_to_item(0, ScrollStrategy::Top);
        }
        self.route = route;
        if topic_changed {
            self.detail_scroll.set_offset(gpui::point(px(0.0), px(0.0)));
            self.detail = None;
            self.phase = if self.route.id.is_some() { Phase::Loading } else { Phase::Idle };
            self.summary_open = false;
            self.page_open = false;
            self.superseded_open = false;
            self.last_load = None;
            self.edit.reset_for_topic();
        }
        cx.notify();
    }

    pub fn set_palette(&mut self, palette: Palette, cx: &mut Context<Self>) {
        self.palette = palette;
        cx.notify();
    }

    pub fn set_language(&mut self, language: Language, cx: &mut Context<Self>) {
        self.language = language;
        cx.notify();
    }

    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        self.last_load = None;
        self.last_slow = None;
        self.failed = false;
        cx.notify();
    }

    fn text(&self, key: &str) -> String {
        t(self.language, key, &[])
    }

    fn text_with(&self, key: &str, params: &[(&str, &str)]) -> String {
        t(self.language, key, params)
    }

    // ---- 读数据 ----

    fn tick(&mut self, cx: &mut Context<Self>) {
        if !self.visible {
            return;
        }
        self.watch_reorganize(cx);
        let now = Instant::now();
        if self.last_load.is_none_or(|at| now.duration_since(at) >= POLL) {
            self.last_load = Some(now);
            let slow = self.last_slow.is_none_or(|at| now.duration_since(at) >= SLOW_POLL);
            if slow {
                self.last_slow = Some(now);
            }
            self.load_list(slow, cx);
            if self.route.id.is_some() {
                self.load_detail(cx);
            }
        }
    }

    fn load_list(&mut self, slow: bool, cx: &mut Context<Self>) {
        self.sequence += 1;
        let mine = self.sequence;
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move {
            let topics = client.get_json("/api/topics");
            let devices = slow.then(|| client.get_json("/api/devices").ok()).flatten();
            (topics, devices)
        });
        cx.spawn(async move |this, cx| {
            let (topics, devices) = read.await;
            let _ = this.update(cx, |this, cx| {
                if mine != this.sequence {
                    return;
                }
                match topics {
                    Ok(value) => {
                        this.offline = false;
                        this.failed = false;
                        this.topics = model::parse_topics(&value);
                        this.apply_patch_to_list();
                        this.loaded = true;
                        this.follow_zone(cx);
                    }
                    Err(ClientError::Unreachable) => this.offline = true,
                    Err(_) => this.failed = true,
                }
                if let Some(devices) = devices {
                    this.devices = parse_devices(&devices);
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn load_detail(&mut self, cx: &mut Context<Self>) {
        let Some(id) = self.route.id.clone() else { return };
        self.detail_sequence += 1;
        let mine = self.detail_sequence;
        let client = self.endpoint.client();
        let path = format!("/api/topics/{}", crate::deck::encode_query(&id));
        let read = cx.background_executor().spawn(async move { client.get_json(&path) });
        cx.spawn(async move |this, cx| {
            let result = read.await;
            let _ = this.update(cx, |this, cx| {
                // 正在写的时候，读回来的是改之前的，别盖掉乐观更新。
                if mine != this.detail_sequence || this.route.id.as_deref() != Some(id.as_str()) || this.edit.busy {
                    return;
                }
                match result {
                    Ok(value) => match model::parse_detail(&value) {
                        Some(detail) => {
                            this.phase = Phase::Ready;
                            this.detail = Some(detail);
                            this.follow_zone(cx);
                        }
                        None => this.phase = Phase::Failed,
                    },
                    Err(ClientError::Status(404)) => {
                        this.detail = None;
                        this.phase = Phase::Missing;
                    }
                    // 已经有这条的详情时，轮询失败不把它换成错误页。
                    Err(_) => {
                        if this.detail.as_ref().is_none_or(|detail| detail.id != id) {
                            this.detail = None;
                            this.phase = Phase::Failed;
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// 选中的话题在另一个分区（改了状态后会换区）：跟着换到那个分区的地址。
    fn follow_zone(&mut self, cx: &mut Context<Self>) {
        let Some(id) = self.route.id.clone() else { return };
        let zone = self.topics.iter().find(|topic| topic.id == id).map(|topic| topic.zone).or_else(|| self.detail.as_ref().filter(|detail| detail.id == id).map(|detail| detail.zone));
        if let Some(zone) = zone.filter(|zone| *zone != self.route.zone) {
            cx.emit(TopicsEvent::Navigate(logic::topic_href(zone, Some(&id), self.route.session.as_deref())));
        }
    }

    // ---- 操作 ----

    fn navigate(&mut self, path: String, cx: &mut Context<Self>) {
        cx.emit(TopicsEvent::Navigate(path));
    }

    fn open_topic(&mut self, id: &str, cx: &mut Context<Self>) {
        self.cursor = None;
        self.navigate(logic::topic_href(self.route.zone, Some(id), None), cx);
    }

    fn back_to_list(&mut self, cx: &mut Context<Self>) {
        self.cursor = self.route.id.clone();
        self.navigate(logic::topic_href(self.route.zone, None, None), cx);
    }

    fn change_zone(&mut self, zone: Zone, cx: &mut Context<Self>) {
        if zone != self.route.zone {
            self.navigate(zone.path().to_string(), cx);
        }
    }

    fn rel(&self, iso: Option<&str>) -> String {
        format_relative(iso, self.language, local_offset, now_ms())
    }

    fn stamp(&self, iso: &str) -> String {
        short_stamp(Some(iso), self.language, local_offset)
    }

    fn is_narrow(window: &Window) -> bool {
        window.viewport_size().width < px(NARROW)
    }

    fn on_key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let modifiers = &event.keystroke.modifiers;
        if event.keystroke.key == "escape" {
            self.cancel_rename(cx);
            self.cancel_alias(cx);
            return;
        }
        if modifiers.control || modifiers.alt || modifiers.platform || modifiers.shift || self.query.focus_handle(cx).is_focused(window) {
            return;
        }
        let narrow = Self::is_narrow(window);
        let detail_open = logic::shows_narrow_detail(narrow, self.route.id.as_deref());
        let ids: Vec<&str> = self.rows.iter().map(|at| self.topics[*at].id.as_str()).collect();
        let highlighted = logic::highlight_id(&ids, self.route.id.as_deref(), self.cursor.as_deref(), narrow && !detail_open).map(str::to_string);
        match event.keystroke.key.as_str() {
            key @ ("down" | "up" | "j" | "k") => {
                let forward = key == "down" || key == "j";
                let Some(next) = logic::move_in_list(&ids, highlighted.as_deref(), forward) else { return };
                if let Some(at) = ids.iter().position(|id| *id == next) {
                    self.list_scroll.scroll_to_item(at, ScrollStrategy::Nearest);
                }
                if narrow && !detail_open {
                    self.cursor = Some(next);
                } else {
                    self.navigate(logic::topic_href(self.route.zone, Some(&next), None), cx);
                }
                cx.notify();
            }
            "enter" => {
                if let Some(id) = highlighted {
                    self.open_topic(&id, cx);
                }
            }
            _ => return,
        }
    }
}

// ---- 小零件 ----

fn chip(text: impl Into<SharedString>, tone: Option<(u32, u32)>, p: Palette) -> Div {
    let (bg, fg) = tone.unwrap_or((p.surface_2, p.text_2));
    div()
        .flex_none()
        .flex()
        .items_center()
        .h(px(20.0))
        .px(px(7.0))
        .rounded(px(6.0))
        .border_1()
        .border_color(color(p.border))
        .bg(color(bg))
        .text_color(color(fg))
        .text_size(px(10.0))
        .font_weight(FontWeight::MEDIUM)
        .whitespace_nowrap()
        .child(text.into())
}

fn card(p: Palette) -> Div {
    div().flex().flex_col().min_w_0().min_h_0().overflow_hidden().bg(color(p.surface))
}

fn status_tint(status: Status, p: Palette) -> u32 {
    match status {
        Status::Active => p.success,
        Status::FollowUp => p.warn,
        Status::Done => p.accent,
        Status::Parked => p.text_3,
    }
}

fn dot(status: Status, p: Palette) -> Div {
    div().flex_none().size(px(8.0)).rounded_full().bg(color(status_tint(status, p)))
}

fn status_chip(text: String, status: Status, p: Palette) -> Div {
    let tone = match status {
        Status::FollowUp => Some((p.warn_soft, p.warn_text)),
        Status::Done => Some((p.accent_soft, p.accent)),
        _ => None,
    };
    chip(text, tone, p)
}

/// 详情里的一节：标题加数量提示、正文。
fn section(title: String, hint: Option<String>, actions: Option<AnyElement>, body: impl IntoElement, p: Palette) -> Div {
    let head = div()
        .flex()
        .flex_row()
        .items_baseline()
        .justify_between()
        .gap(px(12.0))
        .min_h(px(28.0))
        .child(
            div()
                .flex()
                .flex_row()
                .items_baseline()
                .gap(px(8.0))
                .min_w_0()
                .child(div().text_size(px(12.0)).font_weight(FontWeight::SEMIBOLD).child(title))
                .when_some(hint, |head, hint| head.child(div().text_size(px(11.0)).text_color(color(p.text_3)).whitespace_nowrap().child(hint))),
        )
        .when_some(actions, |head, actions| head.child(actions));
    div().flex().flex_col().gap(px(8.0)).min_w_0().child(head).child(body)
}

fn empty_line(text: String, p: Palette) -> Div {
    div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_3)).child(text)
}

fn empty(icon_name: &str, title: String, body: Option<String>, actions: Vec<AnyElement>, p: Palette) -> Div {
    div()
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(8.0))
        .p(px(24.0))
        .text_center()
        .child(div().size(px(36.0)).flex().items_center().justify_center().rounded(px(10.0)).bg(color(p.surface_2)).child(icon(icon_name, 18.0, p.text_2)))
        .child(div().text_size(px(13.0)).font_weight(FontWeight::SEMIBOLD).child(title))
        .when_some(body, |block, body| block.child(div().max_w(px(280.0)).text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2)).child(body)))
        .when(!actions.is_empty(), |block| block.child(div().flex().flex_row().gap(px(8.0)).mt(px(4.0)).children(actions)))
}

impl Topics {
    // ---- 页头 ----

    fn memory_tabs(&self, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let tabs = [("today".to_string(), self.text("navToday")), ("topics".to_string(), self.text("topicsBook")),
            ("items".to_string(), if self.language == Language::Zh { "记忆条目".into() } else { "Remembered".into() })];
        let entity = cx.entity();
        let switcher = segmented("topics-memory", &tabs, &"topics".to_string(), p, move |value: String, _, cx| {
            if value == "items" || value == "today" {
                let tab = if value == "items" { "items" } else { "today" };
                entity.update(cx, |this, cx| {
                    cx.emit(TopicsEvent::Pref { key: MEMORY_TAB_PREF.into(), value: tab.into() });
                    let client = this.endpoint.client();
                    cx.background_executor().spawn(async move { client.send_json("PUT", "/api/ui-prefs", &serde_json::json!({ "set": { MEMORY_TAB_PREF: tab } })) }).detach();
                    this.navigate(if tab == "items" { "/memory-items" } else { "/today" }.into(), cx);
                });
            }
        });
        div().flex().child(switcher)
    }

    fn header(&self, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let zones = [("active".to_string(), self.text("zoneActive")), ("history".to_string(), self.text("zoneHistory"))];
        let current = if self.route.zone == Zone::History { "history" } else { "active" }.to_string();
        let entity = cx.entity();
        let switcher = segmented("topics-zone", &zones, &current, p, move |value: String, _, cx| {
            entity.update(cx, |this, cx| this.change_zone(if value == "history" { Zone::History } else { Zone::Active }, cx));
        });
        div()
            .flex()
            .flex_row()
            .items_center()
            .justify_between()
            .gap(px(16.0))
            .child(div().text_size(px(17.0)).line_height(px(21.25)).font_weight(FontWeight::SEMIBOLD).child(self.text("topicsBook")))
            .child(div().flex_none().flex().flex_row().items_center().gap(px(8.0)).child(self.reorganize_button(cx)).child(switcher))
    }

    // ---- 列表 ----

    fn filters(&self, counts: [usize; 5], cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let mut row = div().flex().flex_row().flex_wrap().gap(px(8.0)).p(px(12.0));
        for (index, filter) in StatusFilter::ALL.into_iter().enumerate() {
            let pressed = self.filter == filter;
            let (bg, fg, border) = if pressed { (p.accent_soft, p.accent, alpha(p.accent, 0x33)) } else { (0x00000000, p.text_2, p.border) };
            row = row.child(
                div()
                    .id(SharedString::from(format!("topics-filter-{index}")))
                    .flex_none()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(6.0))
                    .h(px(24.0))
                    .px(px(10.0))
                    .rounded_full()
                    .border_1()
                    .border_color(color(border))
                    .bg(color(bg))
                    .text_color(color(fg))
                    .text_size(px(12.0))
                    .cursor_pointer()
                    .hover(move |chip| chip.bg(color(if pressed { p.accent_soft } else { p.hover })))
                    .child(self.text(filter.label_key()))
                    .child(div().text_color(color(if pressed { p.accent } else { p.text_3 })).child(counts[index].to_string()))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.filter = filter;
                        this.list_scroll.scroll_to_item(0, ScrollStrategy::Top);
                        cx.notify();
                    })),
            );
        }
        row
    }

    fn list_empty(&self, query: &str, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        if !query.trim().is_empty() {
            let clear = button("topics-clear-search", self.text("clearSearch"), Variant::Secondary, true, p).on_click(cx.listener(|this, _, window, cx| {
                this.query.update(cx, |state, cx| state.set_value("", window, cx));
                cx.notify();
            }));
            return empty("search", self.text("searchEmptyTitle"), Some(self.text("searchEmptyBody")), vec![clear.into_any_element()], p);
        }
        if self.filter != StatusFilter::All {
            let all = button("topics-show-all", self.text("showAllTopics"), Variant::Secondary, true, p).on_click(cx.listener(|this, _, _, cx| {
                this.filter = StatusFilter::All;
                cx.notify();
            }));
            return empty("book", self.text("filterEmptyTitle"), Some(self.text("filterEmptyBody")), vec![all.into_any_element()], p);
        }
        self.zone_blank(cx)
    }

    /// 这个分区一条话题也没有。
    fn zone_blank(&self, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        if self.route.zone == Zone::History {
            return empty("book", self.text("emptyHistoryTitle"), Some(self.text("emptyHistoryBody")), Vec::new(), p);
        }
        let status = button("topics-view-status", self.text("viewStatus"), Variant::Secondary, true, p).on_click(cx.listener(|this, _, _, cx| this.navigate("/status".into(), cx)));
        empty("book", self.text("emptyActiveTitle"), Some(self.text("emptyActiveBody")), vec![status.into_any_element()], p)
    }

    fn list_rail(&mut self, highlighted: Option<String>, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let query = self.query.read(cx).value().to_string();
        let counts = logic::status_counts(&logic::visible_topics(&self.topics, self.route.zone, StatusFilter::All, &query));
        let rail = card(p).w(px(RAIL_WIDTH)).flex_none().h_full().border_r_1().border_color(color(p.border)).bg(color(p.bg))
            .child(div().px(px(12.0)).pt(px(12.0)).child(
                div()
                    .id("topics-search")
                    .h(px(30.0))
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .px(px(10.0))
                    .rounded(px(8.0))
                    .border_1()
                    .border_color(color(p.border))
                    .bg(color(p.surface))
                    .cursor_text()
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| this.query.update(cx, |input, cx| input.focus(window, cx))))
                    .child(icon("search", 14.0, p.text_3))
                    .child(div().flex_1().min_w_0().child(Input::new(&self.query).appearance(false).px_0().text_size(px(12.0)).text_color(color(p.text))))
                    .when(!query.is_empty(), |row| row.child(div().id("topics-clear-query").p(px(4.0)).cursor_pointer()
                        .child(icon("x", 12.0, p.text_2))
                        .on_click(cx.listener(|this, _, window, cx| this.query.update(cx, |state, cx| state.set_value("", window, cx)))))),
            ))
            .child(self.filters(counts, cx));
        let body: AnyElement = if self.rows.is_empty() {
            self.list_empty(&query, cx).into_any_element()
        } else {
            let selected = highlighted;
            uniform_list(
                "topics-list",
                self.rows.len(),
                cx.processor(move |this, range: std::ops::Range<usize>, _window, cx| {
                    range.filter_map(|row| this.rows.get(row).copied()).map(|at| this.list_row(at, selected.as_deref(), cx)).collect::<Vec<_>>()
                }),
            )
            .track_scroll(&self.list_scroll)
            .flex_1()
            .min_h_0()
            .into_any_element()
        };
        rail.child(div().flex_1().min_h_0().flex().flex_col().border_t_1().border_color(color(p.border)).child(body))
    }

    fn list_row(&self, at: usize, selected: Option<&str>, cx: &mut Context<Self>) -> Stateful<Div> {
        let p = self.palette;
        let topic = &self.topics[at];
        let is_selected = selected == Some(topic.id.as_str());
        let detail_count = self.detail.as_ref().map(|detail| detail.sessions.len());
        let mut subline = Vec::new();
        if let Some(count) = logic::list_session_count(topic, selected, detail_count) {
            subline.push(self.text_with("topicSessionCount", &[("count", &count.to_string())]));
        }
        subline.push(self.rel(topic.last_active.as_deref()));
        let id = topic.id.clone();
        div()
            .id(SharedString::from(format!("topics-row-{}", topic.id)))
            .relative()
            .w_full()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(10.0))
            .h(px(ROW_HEIGHT))
            .px(px(12.0))
            .border_b_1()
            .border_color(color(p.border))
            .cursor_pointer()
            .when(is_selected, |row| row.bg(color(p.accent_soft)).child(div().absolute().left_0().top_0().bottom_0().w(px(3.0)).bg(color(p.accent))))
            .hover(move |row| row.bg(color(if is_selected { p.accent_soft } else { p.hover })))
            .child(dot(topic.status, p))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(div().text_size(px(14.0)).line_height(px(21.0)).font_weight(FontWeight::SEMIBOLD).overflow_hidden().whitespace_nowrap().text_ellipsis().child(topic.name.clone()))
                    .child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_2)).overflow_hidden().whitespace_nowrap().text_ellipsis().child(subline.join(" · "))),
            )
            .when(topic.status != Status::Active, |row| row.child(status_chip(self.text(topic.status.label_key()), topic.status, p)))
            .when(topic.open_todo_count > 0, |row| row.child(chip(topic.open_todo_count.to_string(), None, p)))
            .when(is_selected, |row| row.child(div().absolute().left_0().top_0().bottom_0().w(px(2.0)).bg(color(p.accent))))
            .on_click(cx.listener(move |this, _, window, cx| {
                window.focus(&this.focus, cx);
                this.open_topic(&id, cx);
            }))
    }

    // ---- 详情 ----

    fn detail_pane(&mut self, narrow: bool, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let mut children: Vec<AnyElement> = Vec::new();
        let pad = |element: Div| element.flex_none().w_full().max_w(px(READ_WIDTH)).self_center().px(px(PAGE_PAD));
        if narrow {
            let back = div()
                .id("topics-back")
                .flex()
                .flex_row()
                .items_center()
                .gap(px(2.0))
                .cursor_pointer()
                .text_size(px(12.0))
                .text_color(color(p.text_2))
                .hover(move |link| link.text_color(color(p.text)))
                .child(icon("chevron-left", 16.0, p.text_2))
                .child(self.text("topicsBook"))
                .on_click(cx.listener(|this, _, _, cx| this.back_to_list(cx)));
            children.push(pad(div().pt(px(16.0)).child(div().flex().child(back))).into_any_element());
        }
        self.sessions_at = None;
        match (&self.detail, self.phase) {
            (Some(detail), _) if self.route.id.as_deref() == Some(detail.id.as_str()) => {
                let detail = detail.clone();
                for (index, block) in self.detail_blocks(&detail, window, cx).into_iter().enumerate() {
                    let _ = index;
                    children.push(pad(block).into_any_element());
                }
            }
            (_, Phase::Missing) => {
                let back = button("topics-missing-back", self.text("backToList"), Variant::Secondary, true, p).on_click(cx.listener(|this, _, _, cx| this.back_to_list(cx)));
                children.push(pad(div().flex_1().flex().items_center().justify_center().child(empty("search-x", self.text("missingTopicTitle"), Some(self.text("missingTopicBody")), vec![back.into_any_element()], p))).into_any_element());
            }
            (_, Phase::Failed) => {
                let retry = button("topics-detail-retry", self.text("retry"), Variant::Secondary, true, p).on_click(cx.listener(|this, _, _, cx| {
                    this.phase = Phase::Loading;
                    this.load_detail(cx);
                    cx.notify();
                }));
                children.push(pad(div().flex_1().flex().items_center().justify_center().child(empty("alert-circle", self.text("detailFailedTitle"), Some(self.text("detailFailedBody")), vec![retry.into_any_element()], p))).into_any_element());
            }
            (_, Phase::Loading) => {
                children.push(pad(div().pt(px(16.0)).text_size(px(12.0)).text_color(color(p.text_3)).child(self.text("loadingTopics"))).into_any_element());
            }
            _ => {
                children.push(pad(div().flex_1().flex().items_center().justify_center().child(empty("book-open", self.text("emptyPickTitle"), Some(self.text("emptyPickBody")), Vec::new(), p))).into_any_element());
            }
        }
        // 提醒「查看出处」带来的会话：详情读到后滚到它，只滚一次。
        if let (Some(detail), Some(session), Some(at)) = (&self.detail, self.route.session.clone(), self.sessions_at) {
            let target = (detail.id.clone(), session.clone());
            if self.located.as_ref() != Some(&target) && detail.sessions.iter().any(|link| link.key == session) {
                self.located = Some(target);
                self.detail_scroll.scroll_to_top_of_item(at + usize::from(narrow));
            }
        }
        card(p).flex_1().h_full().child(div().id("topics-detail").flex_1().min_h_0().flex().flex_col().gap(px(24.0)).pb(px(32.0)).overflow_y_scroll().track_scroll(&self.detail_scroll).children(children))
    }

    /// 详情里的各块（页头、摘要、…），每块一个直接子项，方便按位置滚动。
    fn detail_blocks(&mut self, detail: &Detail, window: &Window, cx: &mut Context<Self>) -> Vec<Div> {
        let p = self.palette;
        let mut blocks: Vec<Div> = Vec::new();
        let others = self.topics.iter().filter(|topic| topic.id != detail.id).count();

        // 页头
        let relative = self.rel(detail.last_active.as_deref());
        let meta = logic::join_meta(&[
            detail.user_locked.then(|| self.text("userLocked")),
            Some(self.text_with("groupLabel", &[("count", &detail.sessions.len().to_string())])),
            if logic::is_recent_activity(&relative) { Some(self.text_with("recentLine", &[("time", &relative)])) } else if relative == "—" { None } else { Some(relative) },
        ]);
        blocks.push(
            div()
                .pt(px(16.0))
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(self.title_row(detail, others, window, cx))
                .child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_2)).child(meta)),
        );

        if let Some(note) = self.history_note(detail) {
            blocks.push(note);
        }

        // 摘要
        let summary = if detail.summary.trim().is_empty() {
            empty_line(self.text("noSummary"), p).into_any_element()
        } else {
            let long = detail.summary.lines().count() > SUMMARY_LINES || detail.summary.chars().count() > SUMMARY_LINES * 36;
            let open = self.summary_open;
            let mut text = div().text_size(px(13.0)).line_height(px(22.75)).child(detail.summary.clone());
            if long && !open {
                text = text.line_clamp(SUMMARY_LINES);
            }
            let mut block = div().flex().flex_col().gap(px(8.0)).child(text);
            if long {
                block = block.child(
                    div()
                        .id("topics-summary-toggle")
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(2.0))
                        .cursor_pointer()
                        .text_size(px(12.0))
                        .text_color(color(p.accent))
                        .child(self.text(if open { "showLess" } else { "showMore" }))
                        .child(icon(if open { "chevron-up" } else { "chevron-down" }, 16.0, p.accent))
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.summary_open = !this.summary_open;
                            cx.notify();
                        })),
                );
            }
            block.into_any_element()
        };
        blocks.push(section(self.text("summary"), None, None, summary, p));

        // 下一步
        if !detail.next_step.trim().is_empty() {
            let next = div()
                .flex()
                .flex_row()
                .items_start()
                .gap(px(12.0))
                .px(px(16.0))
                .py(px(12.0))
                .rounded(px(10.0))
                .bg(color(p.accent_soft))
                .text_size(px(13.0))
                .line_height(px(18.2))
                .child(div().flex_none().mt(px(2.0)).child(icon("chevron-right", 14.0, p.accent)))
                .child(div().flex_1().min_w_0().child(detail.next_step.clone()));
            blocks.push(section(self.text("nextStep"), None, None, next, p));
        }

        // 话题页
        if let Some(block) = self.page_section(detail, cx) {
            blocks.push(block);
        }
        blocks.push(self.todos_section(detail, cx));
        blocks.push(self.conclusions_section(detail, window, cx));
        self.sessions_at = Some(blocks.len() + 0);
        blocks.push(self.sessions_section(detail, others, cx));
        blocks.push(self.aliases_section(detail, window, cx));
        blocks
    }

    fn page_section(&self, detail: &Detail, cx: &mut Context<Self>) -> Option<Div> {
        let p = self.palette;
        let page = detail.page.as_ref()?;
        let body = logic::topic_page_body(&page.markdown);
        if body.is_empty() {
            return None;
        }
        let lines: Vec<&str> = body.split('\n').collect();
        let folded = !self.page_open && lines.len() > FOLDED_LINES;
        let shown = if folded { lines[..FOLDED_LINES].join("\n") } else { body.clone() };
        let blocks = markdown::parse_markdown(&shown);
        let mut prose = div().flex().flex_col().min_w_0();
        for (index, block) in blocks.iter().enumerate() {
            prose = prose.child(crate::markdown_view::prose_block(p, "topic-page", index, block, index.checked_sub(1).and_then(|at| blocks.get(at))));
        }
        let hint = (!page.day.is_empty()).then(|| self.text_with("topicPageDay", &[("day", &page.day)]));
        let actions = (lines.len() > FOLDED_LINES).then(|| {
            let open = self.page_open;
            button("topics-page-toggle", self.text(if open { "topicPageLess" } else { "topicPageMore" }), Variant::Secondary, true, p)
                .on_click(cx.listener(|this, _, _, cx| {
                    this.page_open = !this.page_open;
                    cx.notify();
                }))
                .into_any_element()
        });
        Some(section(self.text("topicPage"), hint, actions, prose, p))
    }

    fn todos_section(&self, detail: &Detail, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let sorted = logic::sort_todos(&detail.todos);
        let open = sorted.iter().filter(|todo| todo.status == "open").count();
        let hint = (open > 0).then(|| self.text_with("openTodoCount", &[("count", &open.to_string())]));
        let body: AnyElement = if sorted.is_empty() {
            empty_line(self.text("noTodos"), p).into_any_element()
        } else {
            let mut list = div().flex().flex_col();
            for todo in sorted {
                let done = todo.status != "open";
                let mark = self.todo_check(todo, cx);
                list = list.child(
                    div()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(8.0))
                        .min_h(px(36.0))
                        .text_size(px(12.0))
                        .child(mark)
                        .child(div().flex_1().min_w_0().overflow_hidden().whitespace_nowrap().text_ellipsis().when(done, |text| text.text_color(color(p.text_3)).line_through()).child(todo.text.clone()))
                        .when(todo.status == "dropped", |row| row.child(chip(self.text("todoDropped"), None, p)))
                        .when(todo.status == "open", |row| row.child(self.todo_drop(todo, cx))),
                );
            }
            list.into_any_element()
        };
        section(self.text("todos"), hint, None, body, p)
    }

    fn conclusions_section(&self, detail: &Detail, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let all = logic::sort_conclusions(&detail.conclusions);
        let superseded: Option<&Vec<String>> = detail.page.as_ref().map(|page| &page.superseded);
        let is_superseded = |id: &str| superseded.is_some_and(|ids| ids.iter().any(|item| item == id));
        let superseded_count = if superseded.is_some() { all.iter().filter(|item| is_superseded(&item.id)).count() } else { 0 };
        let shown: Vec<_> = if self.superseded_open || superseded.is_none() { all } else { all.into_iter().filter(|item| !is_superseded(&item.id)).collect() };
        let hint = (!shown.is_empty()).then(|| shown.len().to_string());
        let mut body = div().flex().flex_col().gap(px(8.0));
        if shown.is_empty() {
            body = body.child(empty_line(self.text("noConclusions"), p));
        } else {
            let count = shown.len();
            let mut timeline = div().flex().flex_col();
            for (index, item) in shown.into_iter().enumerate() {
                let old = is_superseded(&item.id);
                let last = index + 1 == count;
                let rail = div()
                    .relative()
                    .flex_none()
                    .w(px(16.0))
                    .flex()
                    .flex_col()
                    .items_center()
                    .child(div().mt(px(7.0)).size(px(8.0)).rounded_full().border_1().border_color(color(p.border_strong)).bg(color(p.surface)))
                    .when(!last, |rail| rail.child(div().absolute().left(px(7.5)).top(px(16.0)).bottom_0().w(px(1.0)).bg(color(p.border))));
                timeline = timeline.child(
                    div()
                        .flex()
                        .flex_row()
                        .items_start()
                        .gap(px(12.0))
                        .when(!last, |row| row.pb(px(16.0)))
                        .child(rail)
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .flex()
                                .flex_row()
                                .items_start()
                                .gap(px(6.0))
                                .text_size(px(12.0))
                                .line_height(px(18.6))
                                .when(old, |text| text.text_color(color(p.text_3)))
                                .when(old, |text| text.child(div().flex_none().mt(px(1.0)).child(chip(self.text("supersededTag"), None, p))))
                                .child(div().flex_1().min_w_0().child(item.text.clone())),
                        )
                        .child(div().flex_none().mt(px(2.0)).text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_3)).whitespace_nowrap().child(self.stamp(&item.ts))),
                );
            }
            body = body.child(timeline);
        }
        if superseded_count > 0 {
            let open = self.superseded_open;
            body = body.child(
                div().flex().child(
                    button("topics-superseded", if open { self.text("supersededHide") } else { self.text_with("supersededShow", &[("count", &superseded_count.to_string())]) }, Variant::Ghost, true, p).on_click(cx.listener(|this, _, _, cx| {
                        this.superseded_open = !this.superseded_open;
                        cx.notify();
                    })),
                ),
            );
        }
        body = body.children(self.conclusion_form(detail, window, cx));
        section(self.text("conclusions"), hint, Some(self.conclusion_action(detail, cx)), body, p)
    }

    fn sessions_section(&self, detail: &Detail, others: usize, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let hint = (!detail.sessions.is_empty()).then(|| detail.sessions.len().to_string());
        let body: AnyElement = if detail.sessions.is_empty() {
            empty_line(self.text("noSessions"), p).into_any_element()
        } else {
            let mut list = div().flex().flex_col();
            for (index, session) in detail.sessions.iter().enumerate() {
                list = list.child(self.session_row(session, index, others, cx));
            }
            list.into_any_element()
        };
        section(self.text("sessionList"), hint, None, body, p)
    }

    fn session_row(&self, session: &SessionLink, index: usize, others: usize, cx: &mut Context<Self>) -> Stateful<Div> {
        let p = self.palette;
        let focused = self.route.session.as_deref() == Some(session.key.as_str());
        let title = if session.title.trim().is_empty() { self.text("conversation") } else { session.title.trim().to_string() };
        let summary = (!session.summary.trim().is_empty()).then(|| session.summary.trim().to_string());
        let subtitle = logic::join_meta(&[Some(source_label(&session.source).to_string()), Some(device_label(&session.device, &self.devices)), summary]);
        let drive: AnyElement = match &session.file_id {
            Some(file_id) => {
                let url = format!("https://drive.google.com/file/d/{}/view", crate::deck::encode_query(file_id));
                div()
                    .id(SharedString::from(format!("topics-drive-{index}")))
                    .flex()
                    .items_center()
                    .justify_center()
                    .size(px(24.0))
                    .rounded(px(8.0))
                    .cursor_pointer()
                    .hover(move |button| button.bg(color(p.hover)))
                    .child(icon("external-link", 14.0, p.text_2))
                    .on_click(cx.listener(move |_, _, _, cx| cx.open_url(&url)))
                    .into_any_element()
            }
            None => div().text_size(px(11.0)).text_color(color(p.text_3)).whitespace_nowrap().child(self.text("noDrive")).into_any_element(),
        };
        div()
            .id(SharedString::from(format!("topics-session-{index}")))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(12.0))
            .min_h(px(52.0))
            .px(px(8.0))
            .py(px(8.0))
            .when(index > 0, |row| row.border_t_1().border_color(color(p.border)))
            .when(focused, |row| row.rounded(px(6.0)).bg(color(p.accent_soft)).border_l_2().border_color(color(p.accent)))
            .child(source_tile_sized(&session.source, p, 28.0, 7.0, 14.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(div().text_size(px(13.0)).line_height(px(18.0)).font_weight(FontWeight::MEDIUM).overflow_hidden().whitespace_nowrap().text_ellipsis().child(title))
                    .child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_2)).overflow_hidden().whitespace_nowrap().text_ellipsis().child(subtitle)),
            )
            .child(div().flex_none().text_size(px(11.0)).text_color(color(p.text_3)).whitespace_nowrap().child(self.rel(session.updated_at.as_deref())))
            .child(div().flex_none().child(drive))
            .child(self.session_menu(index, others, cx))
    }

    fn aliases_section(&self, detail: &Detail, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        section(self.text("aliases"), None, None, self.alias_chips(detail, window, cx), p)
    }
}

impl Render for Topics {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        let narrow = Self::is_narrow(window);
        let detail_open = logic::shows_narrow_detail(narrow, self.route.id.as_deref());
        // 先算列表，高亮要用。
        let query = self.query.read(cx).value().to_string();
        self.rows = logic::visible_indices(&self.topics, self.route.zone, self.filter, &query);
        let ids: Vec<&str> = self.rows.iter().map(|at| self.topics[*at].id.as_str()).collect();
        let highlighted = logic::highlight_id(&ids, self.route.id.as_deref(), self.cursor.as_deref(), narrow && !detail_open).map(str::to_string);

        let in_zone = self.topics.iter().filter(|topic| topic.zone == self.route.zone).count();
        let body: AnyElement = if !self.loaded && self.offline {
            let retry = button("topics-reconnect", self.text("statusReconnect"), Variant::Primary, false, p).on_click(cx.listener(|this, _, _, cx| this.refresh(cx)));
            div().flex_1().flex().items_center().justify_center().child(empty("activity", self.text("statusOfflineTitle"), Some(self.text("statusOfflineBody")), vec![retry.into_any_element()], p)).into_any_element()
        } else if !self.loaded && self.failed {
            let retry = button("topics-list-retry", self.text("retry"), Variant::Secondary, true, p).on_click(cx.listener(|this, _, _, cx| this.refresh(cx)));
            div().flex_1().flex().items_center().justify_center().child(empty("alert-circle", self.text("listFailedTitle"), Some(self.text("listFailedBody")), vec![retry.into_any_element()], p)).into_any_element()
        } else if !self.loaded {
            div().flex_1().flex().items_center().justify_center().text_size(px(12.0)).text_color(color(p.text_3)).child(self.text("loadingTopics")).into_any_element()
        } else if self.route.id.is_none() && in_zone == 0 {
            div().flex_1().flex().items_center().justify_center().child(self.zone_blank(cx)).into_any_element()
        } else {
            let mut grid = div().flex_1().min_h_0().flex().flex_row().border_t_1().border_color(color(p.border));
            if !narrow || !detail_open {
                let rail = self.list_rail(highlighted, cx);
                grid = grid.child(if narrow { rail.w_full() } else { rail });
            }
            if !narrow || detail_open {
                grid = grid.child(self.detail_pane(narrow, window, cx));
            }
            grid.into_any_element()
        };
        div()
            .id("topics-page")
            .relative()
            .track_focus(&self.focus)
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| this.on_key(event, window, cx)))
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| window.focus(&this.focus, cx)))
            .size_full()
            .bg(color(if p.theme.is_dark() { p.bg } else { p.surface }))
            .text_color(color(p.text))
            .font_family(".SystemUIFont")
            .flex()
            .flex_col()
            .gap(px(16.0))
            .px(px(PAGE_PAD))
            .py(px(12.0))
            .child(self.memory_tabs(cx).flex_none())
            .child(self.header(cx).flex_none())
            .child(body)
            .children(self.edit_dialogs(window, cx))
            .children(self.reorganize_dialog(window, cx))
            .children(self.toast_view(cx))
    }
}
