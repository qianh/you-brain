//! 搜索页界面（网页 `pages/search.tsx`、`search/result-list.tsx`）：搜索框、来源和时间筛选、提示行、命中列表、空状态。
//! 规则在 `logic.rs`，响应解析在 `model.rs`。命中行直接作为滚动区的子项，这样上下键移动时能用 `scroll_to_item` 保持可见。

use std::time::{Duration, Instant};

use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::json;

use super::logic::{self, SearchRange};
use super::model::{self, Hit, Response};
use crate::deck::Endpoint;
use crate::deck::ui::{Variant, button, color, icon};
use crate::palette::items::{ListKey, encode_component, next_index};
use crate::settings::capture_view::source_tile_sized;
use crate::settings::logic::source_label;
use crate::settings::t;
use crate::theme::Palette;
use crate::todos::local_offset;
use crate::todos::widgets::{Tone, banner, disabled, select_popup, select_trigger};
use crate::topbar::Language;

const PAGE_PAD: f32 = 20.0;
const SEARCH_WAIT: Duration = Duration::from_secs(30);
/// 打开搜索页时提前叫醒嵌入进程，30 秒内只发一次（网页 `warmSearch`）。
const WARM_GAP: Duration = Duration::from_secs(30);
const SUGGESTIONS: usize = 4;

pub struct SearchPage {
    endpoint: Endpoint,
    language: Language,
    palette: Palette,
    visible: bool,
    /// 外壳最后给的地址（`/search?q=..&source=..`）。
    path: String,
    /// 上次处理过的地址里的 `q`：只有它变了才重新搜索（网页 `location.q`）。
    handled_q: Option<String>,
    query: Entity<InputState>,
    sources: Vec<String>,
    range: SearchRange,
    range_open: bool,
    result: Option<Response>,
    result_query: String,
    expanded: Option<usize>,
    error: Option<String>,
    busy: bool,
    generation: u64,
    cursor: Option<usize>,
    notes_open: bool,
    topics: Vec<(String, Option<String>)>,
    last_warm: Option<Instant>,
    focus_input: bool,
    /// 命中行在滚动区子项里的起点，用于上下键移动时滚到可见。
    hits_at: usize,
    list_focus: FocusHandle,
    scroll: ScrollHandle,
}

impl SearchPage {
    pub fn new(endpoint: Endpoint, language: Language, palette: Palette, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let query = cx.new(|cx| InputState::new(window, cx).placeholder(t(language, "searchPlaceholder", &[])));
        cx.subscribe_in(&query, window, |this, _, event: &InputEvent, _, cx| match event {
            InputEvent::Change => {
                if this.query_text(cx).trim().is_empty() {
                    this.generation += 1;
                    this.busy = false;
                    this.error = None;
                    this.result = None;
                    this.expanded = None;
                    this.cursor = None;
                }
                cx.notify();
            }
            InputEvent::PressEnter { .. } => this.submit(cx),
            _ => {}
        })
        .detach();
        Self {
            endpoint,
            language,
            palette,
            visible: false,
            path: "/search".into(),
            handled_q: None,
            query,
            sources: Vec::new(),
            range: SearchRange::All,
            range_open: false,
            result: None,
            result_query: String::new(),
            expanded: None,
            error: None,
            busy: false,
            generation: 0,
            cursor: None,
            notes_open: false,
            topics: Vec::new(),
            last_warm: None,
            focus_input: false,
            hits_at: 0,
            list_focus: cx.focus_handle(),
            scroll: ScrollHandle::new(),
        }
    }

    // ---- 外壳调用 ----

    /// 地址变了。可见时 `q` 变了就搜索（网页：从命令面板深链进来，筛选保持原样）。
    pub fn set_route(&mut self, path: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.path = path.to_string();
        if self.visible {
            self.apply_route_query(window, cx);
        }
    }

    /// 进入页面相当于网页重新挂载：搜索框、筛选和结果都从地址重来。
    pub fn set_visible(&mut self, visible: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.visible == visible {
            return;
        }
        self.visible = visible;
        if visible {
            self.generation += 1;
            self.busy = false;
            self.result = None;
            self.error = None;
            self.cursor = None;
            self.notes_open = false;
            self.range = SearchRange::All;
            self.range_open = false;
            self.sources = logic::parse_sources(&self.path);
            self.handled_q = None;
            self.query.update(cx, |input, cx| input.set_value("", window, cx));
            self.focus_input = true;
            self.warm();
            self.load_topics(cx);
            self.apply_route_query(window, cx);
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

    fn text(&self, key: &str) -> String {
        t(self.language, key, &[])
    }

    fn text_with(&self, key: &str, params: &[(&str, &str)]) -> String {
        t(self.language, key, params)
    }

    // ---- 读取 ----

    fn warm(&mut self) {
        let now = Instant::now();
        if self.last_warm.is_some_and(|at| now.duration_since(at) < WARM_GAP) {
            return;
        }
        self.last_warm = Some(now);
        let client = self.endpoint.client();
        std::thread::spawn(move || {
            let _ = client.send_json_within("POST", "/api/search/warm", &json!({}), Duration::from_secs(10));
        });
    }

    fn load_topics(&mut self, cx: &mut Context<Self>) {
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move { client.get_json("/api/topics").ok() });
        cx.spawn(async move |this, cx| {
            if let Some(value) = read.await {
                let _ = this.update(cx, |this, cx| {
                    this.topics = model::parse_topic_names(&value);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn apply_route_query(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let q = logic::parse_query(&self.path);
        if q == self.handled_q {
            return;
        }
        self.handled_q = q.clone();
        if let Some(q) = q {
            self.query.update(cx, |input, cx| input.set_value(q.clone(), window, cx));
            self.run(q, self.sources.clone(), self.range, cx);
        }
    }

    fn query_text(&self, cx: &App) -> String {
        self.query.read(cx).value().to_string()
    }

    fn submit(&mut self, cx: &mut Context<Self>) {
        let text = self.query_text(cx);
        self.run(text, self.sources.clone(), self.range, cx);
    }

    fn run(&mut self, text: String, sources: Vec<String>, range: SearchRange, cx: &mut Context<Self>) {
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() {
            return;
        }
        self.generation += 1;
        let mine = self.generation;
        self.busy = true;
        self.expanded = None;
        self.notes_open = false;
        self.error = None;
        let mut path = format!("/api/search?q={}", encode_component(&trimmed));
        for source in &sources {
            path.push_str(&format!("&sources={}", encode_component(source)));
        }
        if let Some((from, to)) = logic::range_bounds(range, now_ms(), local_offset) {
            path.push_str(&format!("&from={}&to={}", encode_component(&from), encode_component(&to)));
        }
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move { client.read_json(&path, SEARCH_WAIT) });
        cx.spawn(async move |this, cx| {
            let result = read.await;
            let _ = this.update(cx, |this, cx| {
                if this.generation != mine {
                    return;
                }
                this.busy = false;
                match result {
                    Ok(value) => {
                        let response = model::parse(&value);
                        this.cursor = (!response.hits.is_empty()).then_some(0);
                        this.result_query = trimmed;
                        this.result = Some(response);
                    }
                    Err(message) => {
                        this.result = None;
                        this.cursor = None;
                        this.error = Some(if message.trim().is_empty() { this.text("actionFailed") } else { message });
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    // ---- 筛选 ----

    fn rerun_if_asked(&mut self, sources: Vec<String>, range: SearchRange, cx: &mut Context<Self>) {
        let text = self.query_text(cx);
        if !text.trim().is_empty() {
            self.run(text, sources, range, cx);
        }
    }

    fn pick_source(&mut self, source: Option<&str>, cx: &mut Context<Self>) {
        let next = match source {
            Some(source) => logic::next_sources(&self.sources, source),
            None if self.sources.is_empty() => return,
            None => Vec::new(),
        };
        self.sources = next.clone();
        self.rerun_if_asked(next, self.range, cx);
        cx.notify();
    }

    fn pick_range(&mut self, range: SearchRange, cx: &mut Context<Self>) {
        self.range_open = false;
        if range != self.range {
            self.range = range;
            self.rerun_if_asked(self.sources.clone(), range, cx);
        }
        cx.notify();
    }

    fn clear_filters(&mut self, cx: &mut Context<Self>) {
        self.sources.clear();
        self.range = SearchRange::All;
        self.rerun_if_asked(Vec::new(), SearchRange::All, cx);
        cx.notify();
    }

    // ---- 键盘 ----

    fn hit_count(&self) -> usize {
        self.result.as_ref().map_or(0, |result| result.hits.len())
    }

    fn move_cursor(&mut self, index: usize) {
        self.cursor = Some(index);
        if index == 0 {
            // 回到第一条时一并露出页头和筛选。
            self.scroll.set_offset(point(px(0.0), px(0.0)));
        } else {
            self.scroll.scroll_to_item(self.hits_at + index);
        }
    }

    fn on_key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let keystroke = &event.keystroke;
        if keystroke.modifiers.platform || keystroke.modifiers.control || keystroke.modifiers.alt {
            return;
        }
        let hits = self.hit_count();
        let in_input = self.query.read(cx).focus_handle(cx).is_focused(window);
        let key = keystroke.key.as_str();
        if in_input {
            // 搜索框里的下键进入命中列表（网页 `data-page-search`）。
            if key == "down" && hits > 0 {
                self.move_cursor(0);
                window.focus(&self.list_focus, cx);
                cx.stop_propagation();
                cx.notify();
            }
            return;
        }
        if hits == 0 || self.busy {
            return;
        }
        if key == "enter" || key == "space" || key == "escape" {
            if key == "escape" {
                if self.expanded.take().is_none() {
                    self.query.update(cx, |input, cx| input.focus(window, cx));
                }
            } else {
                self.expanded = self.cursor.filter(|index| Some(*index) != self.expanded);
            }
            cx.stop_propagation();
            cx.notify();
            return;
        }
        let list_key = match key {
            "down" | "j" => ListKey::Down,
            "up" | "k" => ListKey::Up,
            "home" => ListKey::Home,
            "end" => ListKey::End,
            _ => return,
        };
        // 还没高亮任何一行时：下键到第一行，上键到最后一行（网页 `nextIndex` 从 -1 起步）。
        let next = match (self.cursor, list_key) {
            (None, ListKey::Down) => 0,
            (None, ListKey::Up) => hits - 1,
            (current, _) => next_index(current.unwrap_or(0), hits, list_key),
        };
        self.move_cursor(next);
        cx.stop_propagation();
        cx.notify();
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

// ---- 小零件 ----

fn chip(id: String, active: bool, p: Palette) -> Stateful<Div> {
    div()
        .id(SharedString::from(id))
        .flex_none()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(4.0))
        .h(px(28.0))
        .px(px(8.0))
        .rounded_full()
        .border_1()
        .border_color(color(if active { 0x00000000 } else { p.border }))
        .bg(color(if active { p.accent_soft } else { p.surface }))
        .text_size(px(12.0))
        .whitespace_nowrap()
        .cursor_pointer()
        .text_color(color(if active { p.accent } else { p.text_2 }))
        .when(active, |chip| chip.font_weight(FontWeight::MEDIUM))
        .when(!active, |chip| chip.hover(move |chip| chip.bg(color(p.hover)).text_color(color(p.text))))
}

fn highlighted(text: &str, query: &str, p: Palette, current: bool) -> StyledText {
    let mut plain = String::new();
    let mut ranges: Vec<(std::ops::Range<usize>, HighlightStyle)> = Vec::new();
    // 当前行的标亮要比普通的再深一点（网页 `.is-current mark`）。
    let tint = if current { (p.accent & 0xffffff00) | 0x4d } else { p.accent_soft };
    for (part, mark) in logic::highlight_parts(text, query) {
        let start = plain.len();
        plain.push_str(&part);
        if mark {
            ranges.push((start..plain.len(), HighlightStyle { background_color: Some(color(tint).into()), ..Default::default() }));
        }
    }
    StyledText::new(plain).with_highlights(ranges)
}

impl SearchPage {
    // ---- 页头与搜索框 ----

    fn search_field(&self, window: &Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let p = self.palette;
        let focused = self.query.read(cx).focus_handle(cx).is_focused(window);
        let has_value = !self.query_text(cx).is_empty();
        let mut field = div()
            .id("search-field")
            .flex_1()
            .min_w_0()
            .h(px(44.0))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(8.0))
            .px(px(12.0))
            .rounded(px(10.0))
            .border_1()
            .border_color(color(if focused { p.accent } else { p.border }))
            .bg(color(p.surface))
            .cursor_text()
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| this.query.update(cx, |input, cx| input.focus(window, cx))))
            .child(icon("search", 16.0, p.text_3))
            .child(div().flex_1().min_w_0().child(Input::new(&self.query).appearance(false).px_0().text_size(px(14.0)).text_color(color(p.text))));
        if has_value {
            field = field.child(
                div()
                    .id("search-clear")
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .size(px(20.0))
                    .rounded(px(6.0))
                    .cursor_pointer()
                    .hover(move |clear| clear.bg(color(p.hover)))
                    .child(icon("x", 12.0, p.text_3))
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.query.update(cx, |input, cx| input.set_value("", window, cx));
                        this.query.update(cx, |input, cx| input.focus(window, cx));
                    })),
            );
        }
        field
    }

    fn panel(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let has_query = !self.query_text(cx).trim().is_empty();
        let mut bar = div().flex().flex_row().items_center().gap(px(8.0)).child(self.search_field(window, cx));
        if has_query {
            let go = button("search-go", format!("{}  ↵", self.text("search")), Variant::Primary, false, p).h(px(40.0));
            bar = bar.child(if self.busy { disabled(go) } else { go.on_click(cx.listener(|this, _, _, cx| this.submit(cx))) });
        }

        let mut chips = div().flex().flex_row().flex_wrap().items_center().gap(px(8.0)).min_w_0().child(chip("search-source-all".into(), self.sources.is_empty(), p).child(self.text("allSources")).on_click(cx.listener(|this, _, window, cx| {
                window.focus(&this.list_focus, cx);
                this.pick_source(None, cx)
            })));
        for source in logic::SEARCH_SOURCES {
            let on = self.sources.iter().any(|picked| picked == source);
            chips = chips.child(chip(format!("search-source-{source}"), on, p).child(source_tile_sized(source, p, 16.0, 5.0, 10.0)).child(source_label(source).to_string()).on_click(cx.listener(move |this, _, window, cx| {
                window.focus(&this.list_focus, cx);
                this.pick_source(Some(source), cx)
            })));
        }

        let options: Vec<(SearchRange, String)> = SearchRange::ALL.iter().map(|range| (*range, self.text(range.label_key()))).collect();
        let trigger = select_trigger("search-range-trigger", self.text(self.range.label_key()), self.range_open, p).on_click(cx.listener(|this, _, _, cx| {
            this.range_open = !this.range_open;
            cx.notify();
        }));
        let mut range = div().relative().flex_none().w(px(128.0)).child(trigger);
        if self.range_open {
            let (pick, close) = (cx.entity(), cx.entity());
            range = range.child(select_popup(
                "search-range",
                &options,
                &self.range,
                p,
                move |range: SearchRange, window, cx| {
                    pick.update(cx, |this, cx| {
                        window.focus(&this.list_focus, cx);
                        this.pick_range(range, cx)
                    })
                },
                move |_, cx| {
                    close.update(cx, |this, cx| {
                        if this.range_open {
                            this.range_open = false;
                            cx.notify();
                        }
                    })
                },
                1,
            ));
        }
        let filters = div()
            .flex()
            .flex_row()
            .flex_wrap()
            .items_center()
            .gap(px(8.0))
            .child(div().flex_1().min_w_0().child(chips))
            .child(div().flex_none().flex().flex_row().items_center().gap(px(8.0)).child(div().text_size(px(12.0)).text_color(color(p.text_2)).child(self.text("searchRangeShort"))).child(range));

        let mut panel = div().flex().flex_col().gap(px(12.0)).child(bar).child(filters);
        if let Some(result) = &self.result {
            let notices = logic::notice_lines(result.index_stale, result.keyword_mode, &result.warnings, &self.text("searchKeywordNote"), &self.text("searchStaleNote"));
            let summary = logic::join_notice(&notices);
            let count = self.text_with("results", &[("count", &result.hits.len().to_string())]);
            let left: AnyElement = if summary.is_empty() {
                div().flex_1().into_any_element()
            } else {
                div()
                    .id("search-notes-toggle")
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(8.0))
                    .text_size(px(12.0))
                    .text_color(color(p.text_2))
                    .cursor_pointer()
                    .child(icon("info", 14.0, p.accent))
                    .child(div().min_w_0().overflow_hidden().whitespace_nowrap().child(summary))
                    .child(icon(if self.notes_open { "chevron-up" } else { "chevron-down" }, 14.0, p.text_3))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.notes_open = !this.notes_open;
                        cx.notify();
                    }))
                    .into_any_element()
            };
            panel = panel.child(div().flex().flex_row().items_center().gap(px(12.0)).min_h(px(32.0)).child(left).child(div().flex_none().text_size(px(12.0)).text_color(color(p.text_2)).child(count)));
            if self.notes_open && !notices.is_empty() {
                let mut list = div().flex().flex_col().gap(px(4.0)).px(px(12.0)).py(px(8.0)).rounded(px(10.0)).border_1().border_color(color(p.border)).bg(color(p.surface)).text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2));
                for line in &notices {
                    list = list.child(div().child(line.clone()));
                }
                panel = panel.child(list);
            }
        }
        panel
    }

    // ---- 命中 ----

    fn meter(&self, score: f64, current: bool) -> Div {
        let p = self.palette;
        let cells = logic::relevance_cells(score);
        let mut meter = div().flex_none().flex().flex_row().items_end().gap(px(2.0)).h(px(16.0));
        for (index, height) in [8.0, 12.0, 16.0].into_iter().enumerate() {
            let on = (index as u8) < cells;
            meter = meter.child(div().w(px(4.0)).h(px(height)).rounded_full().bg(color(if on { p.accent } else if current { p.text_3 } else { p.border_strong })));
        }
        meter
    }

    fn hit_row(&self, index: usize, hit: &Hit, query: &str, last: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let p = self.palette;
        let current = self.cursor == Some(index);
        let expanded = self.expanded == Some(index);
        let flat = logic::flatten_excerpt(&hit.excerpt);
        let text = if flat.is_empty() { logic::search_title(&hit.excerpt, &hit.source, &hit.conversation_id) } else { flat };
        let when = logic::format_date_time(hit.updated_at.as_deref(), self.language, local_offset);
        let mut meta = div().flex().flex_row().items_center().gap(px(4.0)).min_w_0().text_size(px(12.0)).line_height(px(16.0)).text_color(color(p.text_2)).child(source_label(&hit.source).to_string());
        if let Some(device) = &hit.device {
            meta = meta.child("·").child(div().min_w_0().overflow_hidden().whitespace_nowrap().child(device.clone()));
        }
        meta = meta.child("·").child(div().whitespace_nowrap().child(when));
        let copy = div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .flex_1()
            .min_w_0()
            .child(div().text_size(px(13.0)).line_height(px(20.0)).font_weight(FontWeight::MEDIUM).when(!expanded, |line| line.line_clamp(2)).child(highlighted(&text, query, p, current)))
            .child(meta);
        div()
            .id(SharedString::from(format!("search-hit-{index}")))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(12.0))
            .min_h(px(56.0))
            .px(px(16.0))
            .py(px(12.0))
            .border_x_1()
            .border_t_1()
            .border_color(color(p.border))
            .bg(color(if current { p.accent_soft } else { p.surface }))
            .cursor_pointer()
            .when(!current, |row| row.hover(move |row| row.bg(color(p.hover))))
            .when(index == 0, |row| row.rounded_t(px(14.0)))
            .when(last, |row| row.border_b_1().rounded_b(px(14.0)))
            .child(source_tile_sized(&hit.source, p, 32.0, 8.0, 16.0))
            .child(copy)
            .child(self.meter(hit.score, current))
            .child(icon(if expanded { "chevron-up" } else { "chevron-down" }, 14.0, p.text_3))
            .on_click(cx.listener(move |this, _, window, cx| {
                if this.busy { return; }
                this.cursor = Some(index);
                this.expanded = (this.expanded != Some(index)).then_some(index);
                window.focus(&this.list_focus, cx);
                cx.notify();
            }))
    }

    fn empty_state(&self, icon_name: &str, title: String, body: String, extra: Option<AnyElement>) -> Div {
        let p = self.palette;
        div()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap(px(8.0))
            .min_h(px(280.0))
            .child(div().size(px(48.0)).flex().items_center().justify_center().rounded(px(12.0)).bg(color(p.surface_2)).child(icon(icon_name, 24.0, p.text_2)))
            .child(div().text_size(px(14.0)).font_weight(FontWeight::SEMIBOLD).child(title))
            .child(div().max_w(px(420.0)).text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2)).child(body))
            .children(extra.map(|extra| div().mt(px(8.0)).child(extra)))
    }

    fn suggestions(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let names = logic::suggestion_names(&self.topics, SUGGESTIONS);
        if names.is_empty() {
            return None;
        }
        let p = self.palette;
        let mut list = div().flex().flex_row().flex_wrap().justify_center().gap(px(8.0)).max_w(px(480.0));
        for (index, name) in names.into_iter().enumerate() {
            let picked = name.clone();
            list = list.child(chip(format!("search-try-{index}"), false, p).max_w(px(240.0)).overflow_hidden().child(div().min_w_0().overflow_hidden().whitespace_nowrap().child(name)).on_click(cx.listener(move |this, _, window, cx| {
                this.query.update(cx, |input, cx| input.set_value(picked.clone(), window, cx));
                this.submit(cx);
            })));
        }
        Some(div().flex().flex_col().items_center().gap(px(8.0)).child(div().text_size(px(12.0)).text_color(color(p.text_3)).child(self.text("searchTry"))).child(list).into_any_element())
    }
}

impl Focusable for SearchPage {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.list_focus.clone()
    }
}

impl Render for SearchPage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        if self.focus_input && self.visible {
            self.focus_input = false;
            self.query.update(cx, |input, cx| input.focus(window, cx));
        }
        let query = self.result_query.clone();
        let block = |element: Div| element.flex_none().pb(px(20.0)).into_any_element();
        let fixed = window.viewport_size().height >= px(600.0);
        let mut panel = Some(self.panel(window, cx).flex_none().p(px(PAGE_PAD)).bg(color(p.surface_2)).border_b_1().border_color(color(p.border)));
        let mut children: Vec<AnyElement> = Vec::new();
        if !fixed {
            children.extend(panel.take().map(block));
        }
        if let Some(error) = self.error.clone() {
            let retry = button("search-retry", self.text("retry"), Variant::Ghost, true, p).on_click(cx.listener(|this, _, _, cx| this.submit(cx)));
            children.push(block(banner(Tone::Danger, error, Some(retry.into_any_element()), p)));
        }
        let hits: Vec<Hit> = self.result.as_ref().map(|result| result.hits.clone()).unwrap_or_default();
        self.hits_at = children.len();
        if !hits.is_empty() {
            let total = hits.len();
            for (index, hit) in hits.iter().enumerate() {
                let row = self.hit_row(index, hit, &query, index + 1 == total, cx);
                children.push(row.flex_none().when(self.busy, |row| row.opacity(0.45)).into_any_element());
            }
        } else if self.result.is_none() && !self.busy && self.error.is_none() {
            children.push(block(self.empty_state("search", self.text("searchIntroTitle"), self.text("searchIntroBody"), self.suggestions(cx))));
        } else if self.result.is_some() && !self.busy && self.error.is_none() {
            let filtered = logic::has_active_filters(&self.sources, self.range);
            let clear = filtered.then(|| button("search-clear-filters", self.text("searchClearFilters"), Variant::Secondary, false, p).on_click(cx.listener(|this, _, window, cx| {
                window.focus(&this.list_focus, cx);
                this.clear_filters(cx)
            })).into_any_element());
            children.push(block(self.empty_state("search", self.text_with("searchNoneTitle", &[("query", &query)]), self.text(if filtered { "searchNoneBody" } else { "searchNoneKeywordBody" }), clear)));
        }
        div()
            .id("search-page")
            .relative()
            .size_full()
            .bg(color(if p.theme.is_dark() { p.bg } else { p.surface }))
            .text_color(color(p.text))
            .font_family(".SystemUIFont")
            .track_focus(&self.list_focus)
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| this.on_key(event, window, cx)))
            .flex().flex_col()
            .children(panel)
            .child(div().id("search-scroll").flex_1().min_h_0().overflow_y_scroll().track_scroll(&self.scroll).flex().flex_col().px(px(PAGE_PAD)).pt(px(12.0)).pb(px(24.0)).children(children))
    }
}
