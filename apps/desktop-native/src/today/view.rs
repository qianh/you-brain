//! 今日页界面：页头（记忆页签、按话题/按时间）、起步引导、统计四格、补传进度、会话区。
//! 提醒区在 `reminders_view.rs`，规则在 `reminders.rs`。

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

use you_brain_desktop_core::client::ClientError;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use serde_json::{Value, json};

use super::logic::{self, GuideSection, GuideStep, TodayMode};
use super::model::{self, Day, Session, StatusView};
use super::reminders_view::RemindersState;
use crate::deck::Endpoint;
use crate::deck::ui::{Variant, button, color, icon};
use crate::settings::account::{Device, DriveState, device_label, parse_devices};
use crate::settings::capture_view::source_tile_sized;
use crate::settings::logic::source_label;
use crate::settings::t;
use crate::theme::Palette;
use crate::todos::logic::format_relative;
use crate::todos::local_offset;
use crate::palette::items::{ListKey, next_index};
use crate::todos::widgets::segmented;
use crate::topbar::Language;

const POLL: Duration = Duration::from_secs(5);
const SLOW_POLL: Duration = Duration::from_secs(30);
const ARRIVED_FOR: Duration = Duration::from_millis(1200);
/// 一组默认露出几条会话，其余点「显示更多」。
const GROUP_LIMIT: usize = 5;
const PAGE_PAD: f32 = 20.0;

pub const MODE_PREF: &str = "you-brain-today-mode";
pub const MEMORY_TAB_PREF: &str = "you-brain.memory.tab";

pub enum TodayEvent {
    /// 站内链接：设置分区、话题页、状态页。
    Navigate(String),
    /// 改了偏好：外壳转给网页（`you-brain:set-pref`）。
    Pref { key: String, value: String },
}

pub struct Today {
    pub(super) endpoint: Endpoint,
    pub(super) language: Language,
    pub(super) palette: Palette,
    pub(super) visible: bool,
    pub(super) day: Option<Day>,
    pub(super) status: Option<StatusView>,
    pub(super) devices: Vec<Device>,
    pub(super) topics: Vec<(String, String)>,
    /// 话题编号和名字，早报「建议跟进」按它找话题。
    pub(super) topic_names: Vec<(String, String)>,
    pub(super) reminders: RemindersState,
    pub(super) loading: bool,
    pub(super) offline: bool,
    pub(super) error: Option<String>,
    pub(super) sequence: u64,
    pub(super) last_load: Option<Instant>,
    pub(super) last_slow: Option<Instant>,
    pub(super) mode: TodayMode,
    pub(super) source_filter: Option<String>,
    pub(super) query: Entity<InputState>,
    pub(super) open_sessions: HashSet<String>,
    pub(super) collapsed: HashSet<String>,
    pub(super) expanded: HashSet<String>,
    pub(super) previous_keys: Option<HashSet<String>>,
    pub(super) arrived: HashSet<String>,
    pub(super) arrived_since: Option<Instant>,
    pub(super) scroll: ScrollHandle,
    /// 会话区在页面子项里的位置，点「会话」统计格时滚到这里。
    pub(super) sessions_at: Option<usize>,
    /// 键盘高亮的会话（网页里是焦点所在的那一行）。
    cursor: Option<String>,
    /// 这一帧画出来的会话行，按页面顺序；折叠的、没展开的不在里面。
    visible_keys: RefCell<Vec<String>>,
    /// 上一帧各会话行的位置，上下键移动后据此滚到可见。
    row_bounds: Rc<RefCell<HashMap<String, Bounds<Pixels>>>>,
    focus: FocusHandle,
    focus_pending: bool,
}

impl EventEmitter<TodayEvent> for Today {}

impl Today {
    pub fn new(endpoint: Endpoint, language: Language, palette: Palette, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let query = cx.new(|cx| InputState::new(window, cx).placeholder(t(language, "searchPlaceholder", &[])));
        cx.subscribe_in(&query, window, |_, _, event: &InputEvent, _, cx| {
            if let InputEvent::Change = event {
                cx.notify();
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
            day: None,
            status: None,
            devices: Vec::new(),
            topics: Vec::new(),
            topic_names: Vec::new(),
            reminders: RemindersState::default(),
            loading: true,
            offline: false,
            error: None,
            sequence: 0,
            last_load: None,
            last_slow: None,
            mode: TodayMode::Topic,
            source_filter: None,
            query,
            open_sessions: HashSet::new(),
            collapsed: HashSet::new(),
            expanded: HashSet::new(),
            previous_keys: None,
            arrived: HashSet::new(),
            arrived_since: None,
            scroll: ScrollHandle::new(),
            sessions_at: None,
            cursor: None,
            visible_keys: RefCell::new(Vec::new()),
            row_bounds: Rc::new(RefCell::new(HashMap::new())),
            focus: cx.focus_handle(),
            focus_pending: false,
        }
    }

    // ---- 外壳调用 ----

    pub fn set_visible(&mut self, visible: bool, cx: &mut Context<Self>) {
        if self.visible == visible {
            return;
        }
        self.visible = visible;
        if visible {
            self.focus_pending = true;
            self.last_load = None;
            self.last_slow = None;
            self.tick(cx);
        }
        cx.notify();
    }

    pub fn set_palette(&mut self, palette: Palette, cx: &mut Context<Self>) {
        self.palette = palette;
        cx.notify();
    }

    pub fn set_language(&mut self, language: Language, cx: &mut Context<Self>) {
        self.language = language;
        self.query.update(cx, |_, _| {});
        cx.notify();
    }

    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        self.last_load = None;
        self.last_slow = None;
        self.tick(cx);
    }

    pub(super) fn text(&self, key: &str) -> String {
        t(self.language, key, &[])
    }

    pub(super) fn text_with(&self, key: &str, params: &[(&str, &str)]) -> String {
        t(self.language, key, params)
    }

    // ---- 读取 ----

    fn tick(&mut self, cx: &mut Context<Self>) {
        if self.arrived_since.is_some_and(|at| at.elapsed() >= ARRIVED_FOR) {
            self.arrived.clear();
            self.arrived_since = None;
            cx.notify();
        }
        if self.reminders.tick() {
            cx.notify();
        }
        if !self.visible {
            return;
        }
        let now = Instant::now();
        if self.last_load.is_none_or(|at| now.duration_since(at) >= POLL) {
            self.last_load = Some(now);
            let slow = self.last_slow.is_none_or(|at| now.duration_since(at) >= SLOW_POLL);
            if slow {
                self.last_slow = Some(now);
            }
            self.load(slow, cx);
        }
    }

    pub(super) fn load(&mut self, slow: bool, cx: &mut Context<Self>) {
        self.sequence += 1;
        let mine = self.sequence;
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move {
            let day = client.get_json("/api/today");
            let status = client.get_json("/api/status").ok();
            let reminders = client.get_json("/api/reminders").ok();
            let extra = slow.then(|| (client.get_json("/api/topics").ok(), client.get_json("/api/devices").ok(), client.get_json("/api/ui-prefs").ok()));
            (day, status, reminders, extra)
        });
        cx.spawn(async move |this, cx| {
            let (day, status, reminders, extra) = read.await;
            let _ = this.update(cx, |this, cx| {
                if mine != this.sequence {
                    return;
                }
                this.loading = false;
                match day {
                    Ok(value) => {
                        this.offline = false;
                        this.error = None;
                        this.apply_day(model::parse_day(&value));
                    }
                    Err(ClientError::Unreachable) => this.offline = true,
                    Err(other) => this.error = Some(other.to_string()),
                }
                if let Some(status) = status {
                    this.status = Some(model::parse_status(&status));
                }
                if let Some(reminders) = reminders {
                    this.apply_reminders(&reminders);
                }
                if let Some((topics, devices, prefs)) = extra {
                    if let Some(topics) = topics {
                        this.topics = model::parse_topic_zones(&topics);
                        this.topic_names = model::parse_topic_names(&topics);
                    }
                    if let Some(devices) = devices {
                        this.devices = parse_devices(&devices);
                    }
                    if let Some(prefs) = prefs {
                        this.mode = logic::read_mode(prefs.get(MODE_PREF).and_then(Value::as_str));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// 换成新数据，并找出刚到的会话（第一次加载不闪）。
    fn apply_day(&mut self, day: Day) {
        let keys: Vec<String> = day.sessions.iter().map(|session| session.key.clone()).collect();
        let fresh: Vec<String> = logic::arrived_keys(self.previous_keys.as_ref(), &keys).into_iter().cloned().collect();
        if !fresh.is_empty() {
            self.arrived = fresh.into_iter().collect();
            self.arrived_since = Some(Instant::now());
        }
        self.previous_keys = Some(keys.into_iter().collect());
        self.day = Some(day);
    }

    // ---- 操作 ----

    pub(super) fn open(&mut self, path: String, cx: &mut Context<Self>) {
        cx.emit(TodayEvent::Navigate(path));
    }

    fn set_pref(&mut self, key: &str, value: &str, cx: &mut Context<Self>) {
        cx.emit(TodayEvent::Pref { key: key.to_string(), value: value.to_string() });
        let client = self.endpoint.client();
        let patch = json!({ "set": { key: value } });
        cx.background_executor().spawn(async move { client.send_json("PUT", "/api/ui-prefs", &patch) }).detach();
    }

    fn change_mode(&mut self, mode: TodayMode, cx: &mut Context<Self>) {
        if self.mode == mode {
            return;
        }
        self.mode = mode;
        self.set_pref(MODE_PREF, logic::mode_value(mode), cx);
        cx.notify();
    }

    pub(super) fn topic_path(&self, topic_id: &str) -> String {
        let zone = logic::topic_zone(&self.topics.iter().map(|(id, zone)| (id.as_str(), zone.as_str())).collect::<Vec<_>>(), topic_id);
        let base = if zone == "history" { "/topics/history" } else { "/topics" };
        format!("{base}?id={}", crate::deck::encode_query(topic_id))
    }

    fn rel(&self, iso: Option<&str>) -> String {
        format_relative(iso, self.language, local_offset, now_ms())
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as i64)
}

// ---- 小零件 ----

fn chip(text: impl Into<SharedString>, p: Palette) -> Div {
    div()
        .flex_none()
        .flex()
        .items_center()
        .h(px(20.0))
        .px(px(7.0))
        .rounded(px(6.0))
        .border_1()
        .border_color(color(p.border))
        .bg(color(p.surface_2))
        .text_color(color(p.text_2))
        .text_size(px(10.0))
        .font_weight(FontWeight::MEDIUM)
        .whitespace_nowrap()
        .child(text.into())
}

fn card(p: Palette) -> Div {
    div().flex().flex_col().min_w_0().overflow_hidden().rounded(px(14.0)).border_1().border_color(color(p.border)).bg(color(p.surface))
}

fn dot(on: bool, p: Palette) -> Div {
    div().flex_none().size(px(6.0)).rounded_full().bg(color(if on { p.success } else { p.text_3 }))
}

impl Today {
    // ---- 页头 ----

    fn header(&self, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let description = match &self.day {
            Some(day) => logic::format_today_heading(&day.date, self.language),
            None => self.text("todayHint"),
        };
        let modes = [(TodayMode::Topic, self.text("byTopic")), (TodayMode::Time, self.text("byTime"))];
        let entity = cx.entity();
        let switcher = segmented("today-mode", &modes, &self.mode, p, move |mode: TodayMode, _, cx| entity.update(cx, |this, cx| this.change_mode(mode, cx)));
        div()
            .flex()
            .flex_row()
            .items_start()
            .justify_between()
            .gap(px(16.0))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .min_w_0()
                    .child(div().text_size(px(17.0)).line_height(px(21.25)).font_weight(FontWeight::SEMIBOLD).child(self.text("today")))
                    .child(div().text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2)).child(description)),
            )
            .child(div().flex_none().h(px(21.25)).flex().items_center().child(switcher))
    }

    /// 记忆入口下的今日 / 话题册分段（`MemoryTabs`）。
    fn memory_tabs(&self, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let tabs = [("today".to_string(), self.text("navToday")), ("topics".to_string(), self.text("topicsBook")),
            ("items".to_string(), if self.language == Language::Zh { "记忆条目".into() } else { "Remembered".into() })];
        let entity = cx.entity();
        let switcher = segmented("today-memory", &tabs, &"today".to_string(), p, move |value: String, _, cx| {
            if value == "items" {
                entity.update(cx, |this, cx| {
                    this.set_pref(MEMORY_TAB_PREF, "items", cx);
                    this.open("/memory-items".into(), cx);
                });
            } else if value == "topics" {
                entity.update(cx, |this, cx| {
                    this.set_pref(MEMORY_TAB_PREF, "topics", cx);
                    this.open("/topics".into(), cx);
                });
            }
        });
        div().flex().child(switcher)
    }

    // ---- 起步引导 ----

    fn guide(&self, steps: &[GuideStep], cx: &mut Context<Self>) -> Option<Div> {
        let p = self.palette;
        let (done, total, visible) = logic::guide_summary(steps);
        if !visible {
            return None;
        }
        let header = div()
            .flex()
            .flex_row()
            .items_center()
            .justify_between()
            .gap(px(12.0))
            .h(px(36.0))
            .px(px(16.0))
            .border_b_1()
            .border_color(color(p.border))
            .child(div().text_size(px(12.0)).font_weight(FontWeight::SEMIBOLD).child(self.text("todayGuideTitle")))
            .child(div().flex_none().text_size(px(11.0)).text_color(color(p.text_3)).child(self.text_with("todayGuideProgress", &[("done", &done.to_string()), ("total", &total.to_string())])));
        let mut list = div().flex().flex_col();
        for (at, step) in steps.iter().enumerate() {
            let copy = logic::guide_copy(step);
            let email = copy.email.clone().unwrap_or_default();
            let params: Vec<(&str, &str)> = if copy.email.is_some() { vec![("email", email.as_str())] } else { Vec::new() };
            let badge = div()
                .flex_none()
                .flex()
                .items_center()
                .justify_center()
                .size(px(20.0))
                .rounded_full()
                .text_size(px(11.0))
                .bg(color(if step.done { p.success_soft } else { p.surface_2 }))
                .text_color(color(if step.done { p.success } else { p.text_2 }))
                .child(if step.done { icon("check", 12.0, p.success).into_any_element() } else { (at + 1).to_string().into_any_element() });
            let mut row = div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(12.0))
                .px(px(16.0))
                .py(px(12.0))
                .when(at > 0, |row| row.border_t_1().border_color(color(p.border)))
                .child(badge)
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .flex_1()
                        .min_w_0()
                        .child(div().text_size(px(12.0)).font_weight(FontWeight::MEDIUM).overflow_hidden().whitespace_nowrap().child(self.text_with(copy.title, &params)))
                        .child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_3)).child(self.text_with(copy.hint, &params))),
                );
            if let Some(action) = copy.action {
                let section = match step.section {
                    GuideSection::Account => "account",
                    GuideSection::Model => "model",
                    GuideSection::Integrations => "integrations",
                };
                row = row.child(button(SharedString::from(format!("today-guide-{at}")), self.text(action), Variant::Secondary, true, p).on_click(cx.listener(move |this, _, _, cx| this.open(format!("/settings?section={section}"), cx))));
            }
            list = list.child(row);
        }
        Some(card(p).child(header).child(list))
    }

    // ---- 统计 ----

    fn stat_block(&self, id: &'static str, value: String, label: String, hint: String, zero: bool, compact: bool, last: bool, on_select: Option<Box<dyn Fn(&mut Self, &mut Context<Self>)>>, cx: &mut Context<Self>) -> Stateful<Div> {
        let p = self.palette;
        let english = self.language == Language::En;
        let label = if english { label.to_uppercase() } else { label };
        let block = div()
            .id(id)
            .flex_1()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .min_w_0()
            .p(px(16.0))
            .when(!last, |block| block.border_r_1().border_color(color(p.border)))
            .child(div().text_size(px(if compact { 15.0 } else { 25.0 })).line_height(px(if compact { 20.0 } else { 28.0 })).font_weight(FontWeight::SEMIBOLD).text_color(color(if zero { p.text_3 } else { p.accent })).child(value))
            .child(div().text_size(px(10.0)).line_height(px(13.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text_3)).child(label))
            .child(div().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_2)).child(hint));
        match on_select {
            Some(action) => block.cursor_pointer().hover(move |block| block.bg(color(p.surface_2))).on_click(cx.listener(move |this, _, _, cx| action(this, cx))),
            None => block,
        }
    }

    fn drive_hint(&self) -> String {
        let state = self.status.as_ref().map_or(DriveState::Checking, |status| crate::settings::account::drive_state(status.drive_reachable, &crate::settings::account::drive_email(status.account_email.as_deref())));
        self.text(match state {
            DriveState::Connected => "driveOk",
            DriveState::Offline => "driveDown",
            DriveState::SignedOut => "driveSignedOut",
            DriveState::Checking => "driveChecking",
        })
    }

    fn stats_card(&self, day: &Day, side: bool, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let stat_sessions: Vec<logic::StatSession> = day.sessions.iter().map(|session| logic::StatSession { source: &session.source, topic_id: session.topic_id.as_deref(), todos: session.todos.iter().map(|todo| todo.status.as_str()).collect() }).collect();
        let stats = logic::summarize_today(&stat_sessions);
        let synced = self.status.as_ref().and_then(|status| status.last_sync_at.clone());
        let sync_value = match &synced {
            Some(at) => self.rel(Some(at)),
            None => self.text("neverSynced"),
        };
        let compact = !sync_value.chars().all(|ch| ch.is_ascii_digit());
        let topics_hint = self.text_with("todayStatUnassigned", &[("count", &stats.unassigned.to_string())]);
        let go_topics: Box<dyn Fn(&mut Self, &mut Context<Self>)> = Box::new(|this, cx| this.open("/topics".into(), cx));
        let sessions_select: Option<Box<dyn Fn(&mut Self, &mut Context<Self>)>> = (!day.sessions.is_empty()).then(|| -> Box<dyn Fn(&mut Self, &mut Context<Self>)> {
            Box::new(|this, cx| {
                if let Some(at) = this.sessions_at {
                    this.scroll.scroll_to_top_of_item(at);
                    cx.notify();
                }
            })
        });
        let first = div()
            .flex()
            .flex_row()
            .when(!side, |row| row.flex_1())
            .when(side, |row| row.border_b_1().border_color(color(p.border)))
            .child(self.stat_block("today-stat-sessions", logic::format_count(stats.sessions), self.text("todayStatSessions"), self.text_with("todayStatSources", &[("count", &stats.sources.to_string())]), stats.sessions == 0, false, false, sessions_select, cx))
            .child(self.stat_block("today-stat-topics", logic::format_count(stats.topics), self.text("todayStatTopics"), topics_hint, stats.topics == 0, false, side, Some(go_topics), cx));
        let second = div().flex().flex_row().when(!side, |row| row.flex_1())
            .child(self.stat_block(
                "today-stat-todos",
                logic::format_count(stats.open_todos),
                self.text("todayStatTodos"),
                self.text_with("todayStatDone", &[("count", &stats.done_todos.to_string())]),
                stats.open_todos == 0,
                false,
                false,
                Some(Box::new(|this, cx| this.open("/topics".into(), cx))),
                cx,
            ))
            .child(self.stat_block("today-stat-sync", sync_value, self.text("todayStatSync"), self.drive_hint(), synced.is_none(), compact, true, Some(Box::new(|this, cx| this.open("/status".into(), cx))), cx));
        let grid = div().flex().when(side, |grid| grid.flex_col()).child(first).child(second);
        let mut stats_card = card(p).child(grid);
        let (pending, parsed) = self.status.as_ref().map_or((0, 0), |status| (status.upload_pending, status.capture_parsed));
        if pending > 0 || parsed > 0 {
            let mut line = div().flex().flex_row().flex_wrap().items_baseline().gap(px(8.0)).mx(px(16.0)).mt(px(12.0)).mb(px(16.0)).text_size(px(11.0)).text_color(color(p.text_3));
            line = line.child(div().font_weight(FontWeight::SEMIBOLD).child(self.text("todayBackfillLabel")));
            if pending > 0 {
                line = line.child(self.text_with("todayBackfillUpload", &[("count", &pending.to_string())]));
            }
            if parsed > 0 {
                line = line.child(self.text_with("todayBackfillParsed", &[("count", &parsed.to_string())]));
            }
            stats_card = stats_card.child(line);
        }
        stats_card
    }

    // ---- 空状态、离线、加载失败 ----

    fn empty_state(&self, icon_name: &str, title: String, body: Option<String>, actions: Vec<AnyElement>) -> Div {
        let p = self.palette;
        let mut column = div().flex().flex_col().items_center().gap(px(8.0)).pt(px(16.0)).child(div().size(px(48.0)).flex().items_center().justify_center().rounded(px(12.0)).bg(color(p.surface_2)).child(icon(icon_name, 24.0, p.text_2))).child(div().text_size(px(14.0)).font_weight(FontWeight::SEMIBOLD).child(title));
        if let Some(body) = body {
            column = column.child(div().max_w(px(420.0)).text_size(px(12.0)).line_height(px(18.0)).text_color(color(p.text_2)).child(body));
        }
        if !actions.is_empty() {
            column = column.child(div().flex().flex_row().gap(px(8.0)).mt(px(8.0)).children(actions));
        }
        column
    }

    // ---- 会话 ----

    fn session_row(&self, session: &Session, show_topic: bool, first: bool, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let open = self.open_sessions.contains(&session.key);
        let arrived = self.arrived.contains(&session.key);
        let moment = logic::session_moment(&logic::Timed { session_key: &session.key, updated_at: session.updated_at.as_deref(), started_at: session.started_at.as_deref() });
        let title = if session.title.is_empty() { self.text("conversation") } else { session.title.clone() };
        let meta = format!("{} · {} · {}", source_label(&session.source), device_label(&session.device, &self.devices), self.rel(moment));
        let key = session.key.clone();
        self.visible_keys.borrow_mut().push(key.clone());
        let current = self.cursor.as_deref() == Some(session.key.as_str());
        let mut copy = div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .flex_1()
            .min_w_0()
            .child(div().text_size(px(13.0)).line_height(px(18.0)).font_weight(FontWeight::MEDIUM).overflow_hidden().whitespace_nowrap().child(title))
            .child(div().flex().flex_row().items_center().gap(px(4.0)).min_w_0().text_size(px(11.0)).line_height(px(16.0)).text_color(color(p.text_2)).child(dot(session.file_id.is_some(), p)).child(div().min_w_0().overflow_hidden().whitespace_nowrap().child(meta)));
        if !session.summary.is_empty() {
            copy = copy.child(div().text_size(px(12.0)).line_height(px(18.6)).text_color(color(p.text_2)).max_h(px(37.2)).overflow_hidden().child(session.summary.clone()));
        }
        let mut side = div().flex_none().flex().flex_row().items_center().gap(px(8.0));
        if show_topic {
            let name = session.topic_name.clone().filter(|name| !name.is_empty()).unwrap_or_else(|| self.text("unassigned"));
            side = side.child(chip(name, p).max_w(px(128.0)).overflow_hidden());
        }
        if let Some(count) = session.msg_count {
            side = side.child(chip(self.text_with("todayMsgCount", &[("count", &count.to_string())]), p));
        }
        side = side.child(div().w(px(28.0)).flex_none()).child(div().flex_none().w(px(16.0)).child(icon(if open { "chevron-up" } else { "chevron-down" }, 16.0, p.text_3)));
        let toggle_key = key.clone();
        let head = div()
            .id(SharedString::from(format!("today-session-{}", session.key)))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(12.0))
            .min_h(px(52.0))
            .px(px(16.0))
            .py(px(12.0))
            .cursor_pointer()
            .hover(move |row| row.bg(color(p.hover)))
            .child(source_tile_sized(&session.source, p, 32.0, 8.0, 18.0))
            .child(copy)
            .child(side)
            .on_click(cx.listener(move |this, _, window, cx| {
                this.cursor = Some(toggle_key.clone());
                window.focus(&this.focus, cx);
                this.toggle_session(&toggle_key);
                cx.notify();
            }));
        let drive_slot = div().absolute().top(px(12.0)).right(px(40.0)).child(match &session.file_id {
            Some(file_id) => {
                let url = format!("https://drive.google.com/file/d/{}/view", crate::deck::encode_query(file_id));
                div()
                    .id(SharedString::from(format!("today-drive-{}", session.key)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .size(px(28.0))
                    .rounded(px(8.0))
                    .cursor_pointer()
                    .hover(move |button| button.bg(color(p.hover)))
                    .child(icon("external-link", 16.0, p.text_2))
                    .on_click(cx.listener(move |_, _, _, cx| cx.open_url(&url)))
                    .into_any_element()
            }
            None => div().flex().items_center().justify_center().size(px(28.0)).opacity(0.4).child(icon("external-link", 16.0, p.text_2)).into_any_element(),
        });
        let bounds = self.row_bounds.clone();
        let bounds_key = key.clone();
        let tracker = canvas(move |area, _, _| { bounds.borrow_mut().insert(bounds_key.clone(), area); }, |_, (), _, _| {}).absolute().size_full();
        // 键盘焦点环：网页是 inset 的描边。
        let ring = div().absolute().top_0().left_0().size_full().border_2().border_color(color(p.accent));
        let mut row = div().relative().flex().flex_col().min_w_0().when(!first, |row| row.border_t_1().border_color(color(p.border))).when(arrived, |row| row.bg(color(p.accent_soft))).child(tracker).child(head).child(drive_slot);
        if current {
            row = row.child(ring);
        }
        if open {
            row = row.child(self.session_detail(session));
        }
        row
    }

    fn toggle_session(&mut self, key: &str) {
        if !self.open_sessions.remove(key) {
            self.open_sessions.insert(key.to_string());
        }
    }

    /// 上下键、Home/End 在会话行之间移动，Enter/空格展开收起（网页 `useSessionArrows`）。
    fn on_key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let keystroke = &event.keystroke;
        if keystroke.modifiers.platform || keystroke.modifiers.control || keystroke.modifiers.alt {
            return;
        }
        if self.query.read(cx).focus_handle(cx).is_focused(window) {
            return;
        }
        let key = keystroke.key.as_str();
        let list_key = match key {
            "down" | "j" => ListKey::Down,
            "up" | "k" => ListKey::Up,
            "home" => ListKey::Home,
            "end" => ListKey::End,
            "enter" | "space" => {
                if let Some(current) = self.cursor.clone().filter(|current| self.visible_keys.borrow().contains(current)) {
                    self.toggle_session(&current);
                    cx.stop_propagation();
                    cx.notify();
                }
                return;
            }
            _ => return,
        };
        let keys = self.visible_keys.borrow().clone();
        if keys.is_empty() {
            return;
        }
        let at = self.cursor.as_ref().and_then(|current| keys.iter().position(|key| key == current));
        // 还没高亮任何一行时：下键到第一行，上键到最后一行（网页 `nextIndex` 从 -1 起步）。
        let next = match (at, list_key) {
            (None, ListKey::Down) => 0,
            (None, ListKey::Up) => keys.len() - 1,
            (current, _) => next_index(current.unwrap_or(0), keys.len(), list_key),
        };
        self.cursor = Some(keys[next].clone());
        self.scroll_to_row(&keys[next]);
        cx.stop_propagation();
        cx.notify();
    }

    /// 把行滚到可见：上一帧量到的位置超出滚动区就挪最少的距离。
    fn scroll_to_row(&self, key: &str) {
        let Some(row) = self.row_bounds.borrow().get(key).copied() else { return };
        let view = self.scroll.bounds();
        let mut offset = self.scroll.offset();
        let margin = px(12.0);
        if row.top() < view.top() + margin {
            offset.y += view.top() + margin - row.top();
        } else if row.bottom() > view.bottom() - margin {
            offset.y -= row.bottom() - (view.bottom() - margin);
        } else {
            return;
        }
        offset.y = offset.y.min(px(0.0));
        self.scroll.set_offset(offset);
    }

    fn session_detail(&self, session: &Session) -> Div {
        let p = self.palette;
        let mut detail = div().flex().flex_col().gap(px(8.0)).pl(px(16.0 + 32.0 + 12.0)).pr(px(16.0)).pb(px(12.0)).text_size(px(12.0)).line_height(px(18.6)).text_color(color(p.text_2));
        if session.conclusions.is_empty() && session.todos.is_empty() {
            return detail.child(div().text_size(px(11.0)).text_color(color(p.text_3)).child(self.text("todayNoRefined")));
        }
        let kicker = |text: String| {
            let text = if self.language == Language::En { text.to_uppercase() } else { text };
            div().text_size(px(10.0)).line_height(px(13.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text_3)).child(text)
        };
        if !session.conclusions.is_empty() {
            let mut list = div().flex().flex_col().gap(px(4.0));
            for item in &session.conclusions {
                list = list.child(
                    div()
                        .flex()
                        .flex_row()
                        .items_start()
                        .gap(px(8.0))
                        .child(div().flex_none().mt(px(7.0)).size(px(6.0)).rounded_full().bg(color(p.accent)))
                        .child(div().flex_1().min_w_0().child(item.text.clone()))
                        .child(div().flex_none().text_size(px(10.0)).text_color(color(p.text_3)).child(self.rel(Some(&item.ts)))),
                );
            }
            detail = detail.child(div().flex().flex_col().gap(px(4.0)).child(kicker(self.text("conclusions"))).child(list));
        }
        if !session.todos.is_empty() {
            let mut list = div().flex().flex_col().gap(px(4.0));
            for item in &session.todos {
                let finished = item.status == "done";
                let faded = finished || item.status == "dropped";
                list = list.child(
                    div()
                        .flex()
                        .flex_row()
                        .items_start()
                        .gap(px(8.0))
                        .when(item.status == "dropped", |row| row.opacity(0.7))
                        .child(div().flex_none().mt(px(7.0)).size(px(6.0)).rounded_full().bg(color(if finished { p.success } else { p.text_3 })))
                        .child(div().flex_1().min_w_0().text_color(color(if faded { p.text_3 } else { p.text_2 })).when(faded, |text| text.line_through()).child(item.text.clone())),
                );
            }
            detail = detail.child(div().flex().flex_col().gap(px(4.0)).child(kicker(self.text("todos"))).child(list));
        }
        detail
    }

    /// 一个分组：标题行（折叠、名称、数量、时间）加会话卡片，默认前 5 条。
    fn group_section(&self, id: String, title: AnyElement, count: usize, time: Option<String>, members: &[&Session], show_topic: bool, collapsible: bool, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let collapsed = collapsible && self.collapsed.contains(&id);
        let expanded = self.expanded.contains(&id);
        let hidden = members.len().saturating_sub(GROUP_LIMIT);
        let shown = if expanded || hidden == 0 { members.len() } else { GROUP_LIMIT };
        let mut head = div().flex().flex_row().items_center().justify_between().gap(px(8.0)).min_h(px(28.0));
        let mut left = div().flex().flex_row().items_center().gap(px(4.0)).min_w_0();
        if collapsible {
            let toggle = id.clone();
            left = left.child(
                div()
                    .id(SharedString::from(format!("today-caret-{id}")))
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .size(px(20.0))
                    .rounded(px(5.0))
                    .cursor_pointer()
                    .hover(move |caret| caret.bg(color(p.hover)))
                    .child(icon(if collapsed { "chevron-right" } else { "chevron-down" }, 12.0, p.text_3))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if !this.collapsed.remove(&toggle) {
                            this.collapsed.insert(toggle.clone());
                        }
                        cx.notify();
                    })),
            );
        }
        left = left.child(title).child(chip(count.to_string(), p));
        head = head.child(left);
        if let Some(time) = time {
            head = head.child(div().flex_none().text_size(px(11.0)).text_color(color(p.text_3)).child(time));
        }
        let mut section = div().flex().flex_col().gap(px(8.0)).min_w_0().child(head);
        if !collapsed {
            let mut body = card(p);
            for (at, session) in members.iter().take(shown).enumerate() {
                body = body.child(self.session_row(session, show_topic, at == 0, cx));
            }
            if hidden > 0 {
                let toggle = id.clone();
                let label = if expanded { self.text("showLess") } else { self.text_with("showMoreCount", &[("count", &hidden.to_string())]) };
                body = body.child(
                    div()
                        .id(SharedString::from(format!("today-more-{id}")))
                        .flex()
                        .flex_row()
                        .items_center()
                        .justify_center()
                        .gap(px(4.0))
                        .h(px(32.0))
                        .border_t_1()
                        .border_color(color(p.border))
                        .text_size(px(12.0))
                        .text_color(color(p.text_2))
                        .cursor_pointer()
                        .hover(move |row| row.bg(color(p.hover)).text_color(color(p.text)))
                        .child(label)
                        .child(icon(if expanded { "chevron-up" } else { "chevron-down" }, 14.0, p.text_3))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if !this.expanded.remove(&toggle) {
                                this.expanded.insert(toggle.clone());
                            }
                            cx.notify();
                        })),
                );
            }
            section = section.child(body);
        }
        section
    }

    fn source_tab(&self, index: usize, source: Option<&str>, label: String, count: usize, cx: &mut Context<Self>) -> Stateful<Div> {
        let p = self.palette;
        let active = self.source_filter.as_deref() == source;
        let value = source.map(str::to_string);
        let mut tab = div()
            .id(SharedString::from(format!("today-source-{index}")))
            .flex_none()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .h(px(28.0))
            .px(px(12.0))
            .rounded_full()
            .border_1()
            .border_color(color(if active { 0x00000000 } else { p.border }))
            .bg(color(if active { p.accent_soft } else { p.surface }))
            .text_size(px(13.0))
            .whitespace_nowrap()
            .cursor_pointer()
            .text_color(color(if active { p.accent } else { p.text_2 }))
            .when(active, |tab| tab.font_weight(FontWeight::MEDIUM))
            .when(!active, |tab| tab.hover(move |tab| tab.bg(color(p.hover)).text_color(color(p.text))));
        if let Some(source) = source {
            tab = tab.child(source_tile_sized(source, p, 20.0, 6.0, 13.0));
        }
        tab.child(label).child(div().text_size(px(11.5)).text_color(color(if active { p.accent } else { p.text_3 })).child(count.to_string())).on_click(cx.listener(move |this, _, _, cx| {
            this.source_filter = value.clone();
            cx.notify();
        }))
    }

    fn toolbar(&self, sessions: &[Session], window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let counts = logic::count_by_source(sessions.iter().map(|session| session.source.as_str()));
        let total: usize = counts.iter().map(|(_, count)| count).sum();
        let mut tabs = div().flex().flex_row().flex_wrap().gap(px(4.0)).flex_1().min_w_0().child(self.source_tab(0, None, self.text("todaySourceAll"), total, cx));
        for (at, (source, count)) in counts.iter().enumerate() {
            tabs = tabs.child(self.source_tab(at + 1, Some(source), source_label(source).to_string(), *count, cx));
        }
        let focused = self.query.read(cx).focus_handle(cx).is_focused(window);
        let search = div()
            .id("today-search")
            .flex_none()
            .w(px(220.0))
            .h(px(30.0))
            .flex()
            .items_center()
            .px(px(12.0))
            .rounded(px(8.0))
            .border_1()
            .border_color(color(if focused { p.accent } else { p.border }))
            .bg(color(p.surface))
            .cursor_text()
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| this.query.update(cx, |input, cx| input.focus(window, cx))))
            .child(div().flex_1().min_w_0().child(Input::new(&self.query).appearance(false).px_0().text_size(px(13.0)).text_color(color(p.text))));
        div().flex().flex_row().items_center().gap(px(12.0)).child(tabs).child(search)
    }

    fn sessions_block(&self, day: &Day, window: &Window, cx: &mut Context<Self>) -> Div {
        let p = self.palette;
        let query = self.query.read(cx).value().to_string();
        let filtered: Vec<&Session> = day.sessions.iter().filter(|session| logic::session_matches(self.source_filter.as_deref(), &query, &session.source, &session.title, &session.summary)).collect();
        let mut block = div().flex().flex_col().gap(px(16.0)).min_w_0().child(self.toolbar(&day.sessions, window, cx));
        if self.source_filter.is_some() || !query.trim().is_empty() {
            let count = if filtered.is_empty() { self.text("todayNoMatch") } else { self.text_with("results", &[("count", &filtered.len().to_string())]) };
            let clear = button("today-clear-filters", self.text("searchClearFilters"), Variant::Ghost, true, p)
                .on_click(cx.listener(|this, _, window, cx| {
                    this.source_filter = None;
                    this.query.update(cx, |input, cx| input.set_value("", window, cx));
                    cx.notify();
                }));
            block = block.child(div().flex().justify_between().items_center().text_size(px(12.0)).text_color(color(p.text_2)).child(count).child(clear));
        }
        let timed: Vec<logic::Timed> = filtered.iter().map(|session| logic::Timed { session_key: &session.key, updated_at: session.updated_at.as_deref(), started_at: session.started_at.as_deref() }).collect();
        if self.mode == TodayMode::Time {
            for group in logic::group_sessions_by_hour(&timed, local_offset, &self.text("todayUnknownHour")) {
                let members: Vec<&Session> = group.members.iter().map(|&at| filtered[at]).collect();
                let title = div().text_size(px(13.0)).font_weight(FontWeight::SEMIBOLD).child(group.label.clone()).into_any_element();
                block = block.child(self.group_section(format!("h:{}", group.key), title, members.len(), None, &members, true, false, cx));
            }
            return block;
        }
        let groupable: Vec<logic::Groupable> = filtered.iter().map(|session| logic::Groupable { session_key: &session.key, topic_id: session.topic_id.as_deref(), topic_name: session.topic_name.as_deref(), updated_at: session.updated_at.as_deref() }).collect();
        let groups = logic::group_sessions_by_topic(&groupable, &self.text("unassigned"));
        for group in groups {
            let members: Vec<&Session> = group.members.iter().map(|&at| filtered[at]).collect();
            let moments: Vec<logic::Timed> = members.iter().map(|session| logic::Timed { session_key: &session.key, updated_at: session.updated_at.as_deref(), started_at: session.started_at.as_deref() }).collect();
            let latest = logic::latest_moment(&moments);
            let time = Some(self.rel(latest));
            let id = format!("t:{}", group.topic_id.clone().unwrap_or_default());
            let title: AnyElement = match &group.topic_id {
                None => div().text_size(px(13.0)).font_weight(FontWeight::SEMIBOLD).text_color(color(p.text_3)).child(group.topic_name.clone()).into_any_element(),
                Some(topic_id) => {
                    let path = self.topic_path(topic_id);
                    div()
                        .id(SharedString::from(format!("today-topic-{topic_id}")))
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(4.0))
                        .min_w_0()
                        .cursor_pointer()
                        .text_size(px(13.0))
                        .font_weight(FontWeight::SEMIBOLD)
                        .hover(move |link| link.text_color(color(p.accent)))
                        .child(div().min_w_0().overflow_hidden().whitespace_nowrap().child(group.topic_name.clone()))
                        .child(icon("chevron-right", 14.0, p.text_3))
                        .on_click(cx.listener(move |this, _, _, cx| this.open(path.clone(), cx)))
                        .into_any_element()
                }
            };
            block = block.child(self.group_section(id, title, members.len(), time, &members, false, true, cx));
        }
        block
    }
}

impl Render for Today {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = self.palette;
        if self.focus_pending && self.visible {
            self.focus_pending = false;
            window.focus(&self.focus, cx);
        }
        self.visible_keys.borrow_mut().clear();
        let wide = window.viewport_size().width >= px(1260.0);
        let mut side = None;
        let mut children: Vec<AnyElement> = vec![self.memory_tabs(cx).flex_none().into_any_element(), self.header(cx).flex_none().into_any_element()];
        self.sessions_at = None;
        if self.offline && self.day.is_none() {
            let reconnect = button("today-reconnect", self.text("statusReconnect"), Variant::Primary, false, p).on_click(cx.listener(|this, _, _, cx| this.refresh(cx))).into_any_element();
            children.push(self.empty_state("activity", self.text("statusOfflineTitle"), Some(self.text("statusOfflineBody")), vec![reconnect]).into_any_element());
        } else if let Some(day) = self.day.clone() {
            let steps = self.status.as_ref().map(|status| logic::guide_steps(&logic::GuideInput { drive_reachable: status.drive_reachable, account_email: status.account_email.as_deref(), warning_codes: status.warning_codes.iter().map(String::as_str).collect(), session_count: day.sessions.len(), last_sync_at: status.last_sync_at.as_deref() })).unwrap_or_default();
            if let Some(guide) = self.guide(&steps, cx) {
                children.push(guide.flex_none().into_any_element());
            }
            let stats = self.stats_card(&day, wide, cx).flex_none();
            if wide {
                side = Some(div().id("today-summary").flex_none().w(px(324.0)).h_full().overflow_y_scroll().pt(px(18.0)).pr(px(PAGE_PAD)).child(stats));
            } else {
                children.push(stats.into_any_element());
            }
            if let Some(reminders) = self.reminders_block(window, cx) {
                children.push(reminders.flex_none().into_any_element());
            }
            if day.sessions.is_empty() {
                let setup = logic::empty_capture_setup(&steps);
                let to_setup = |this: &mut Self, cx: &mut Context<Self>| this.open("/settings?section=integrations".into(), cx);
                let primary = if setup {
                    button("today-empty-setup", self.text("todaySetupCapture"), Variant::Primary, false, p).on_click(cx.listener(move |this, _, _, cx| to_setup(this, cx)))
                } else {
                    button("today-empty-status", self.text("todayViewStatus"), Variant::Primary, false, p).on_click(cx.listener(|this, _, _, cx| this.open("/status".into(), cx)))
                };
                let mut actions = vec![primary.into_any_element()];
                if !setup {
                    actions.push(button("today-empty-setup", self.text("todaySetupCapture"), Variant::Ghost, false, p).on_click(cx.listener(move |this, _, _, cx| to_setup(this, cx))).into_any_element());
                }
                children.push(self.empty_state("sparkles", self.text("todayEmptyTitle"), Some(self.text(if setup { "todayEmptySetupBody" } else { "todayEmptyBody" })), actions).into_any_element());
            } else {
                self.sessions_at = Some(children.len());
                children.push(self.sessions_block(&day, window, cx).flex_none().into_any_element());
            }
        } else if let Some(error) = self.error.clone() {
            let retry = button("today-retry", self.text("retry"), Variant::Ghost, true, p).on_click(cx.listener(|this, _, _, cx| this.refresh(cx))).into_any_element();
            children.push(crate::todos::widgets::banner(crate::todos::widgets::Tone::Danger, format!("{}（{error}）", self.text("todayLoadError")), Some(retry), p).into_any_element());
        }
        div()
            .id("today-page")
            .relative()
            .size_full()
            .bg(color(if p.theme.is_dark() { p.bg } else { p.surface }))
            .text_color(color(p.text))
            .font_family(".SystemUIFont")
            .track_focus(&self.focus)
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| this.on_key(event, window, cx)))
            .flex().flex_row()
            .child(div().id("today-scroll").flex_1().min_w_0().h_full().overflow_y_scroll().track_scroll(&self.scroll).flex().flex_col().gap(px(18.0)).px(px(PAGE_PAD)).py(px(18.0)).children(children))
            .children(side)
    }
}
