//! TODO 页的状态和数据：当前设备的任务板、筛选、轮询、操作。画面在 `render.rs`。
//! 数据都走 daemon 现有接口（`/api/tasks`，设备用 `?device=`），规则在 `logic.rs`。

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use gpui_kit::prelude::*;
use gpui_kit::*;

use super::logic;
use super::model::{self, Action, Board, Status};
use super::t;
use crate::deck::Endpoint;
use crate::deck::endpoints::{self, Device};
use crate::theme::Palette;
use crate::topbar::Language;

/// 本机 5 秒、远端设备 10 秒（网页 `tasks.tsx`）。
const LOCAL_POLL: Duration = Duration::from_secs(5);
const REMOTE_POLL: Duration = Duration::from_secs(10);
const DEVICE_POLL: Duration = Duration::from_secs(10);
/// 开始、重试、批准这类操作要建工作区、派发到 T3，比普通请求慢。
const ACTION_WAIT: Duration = Duration::from_secs(120);
const TOAST_SHORT: Duration = Duration::from_secs(3);
const TOAST_LONG: Duration = Duration::from_secs(6);

/// TODO 页告诉外壳的事。
pub enum TodosEvent {
    /// 点了设备栏：外壳让指挥台和网页一起换设备。
    Device(Option<String>),
    /// 站内链接（打开任务的 T3 会话：`/deck?t3Thread=…`）。
    Navigate(String),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Tab {
    Tasks,
    Projects,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Menu {
    Project,
    Status,
}

/// 等确认的操作。
pub(super) enum Confirm {
    Complete(String),
    StartProject(String),
}

pub(super) struct Toast {
    pub text: String,
    pub danger: bool,
    sequence: u64,
}

pub struct Todos {
    pub(super) endpoint: Endpoint,
    pub(super) language: Language,
    pub(super) palette: Palette,
    visible: bool,
    /// 当前设备（None 是本机），和指挥台共用。
    pub(super) device: Option<String>,
    pub(super) devices: Vec<Device>,
    pub(super) boards: HashMap<String, Board>,
    pub(super) errors: HashMap<String, String>,
    pub(super) loading: bool,
    pub(super) busy: bool,
    /// 后发出的读取覆盖先发出的，操作开始时也加一，让旧响应作废。
    sequence: u64,
    last_load: Option<Instant>,
    last_devices: Option<Instant>,
    pub(super) tab: Tab,
    pub(super) project: String,
    pub(super) status: String,
    pub(super) expanded: HashSet<String>,
    pub(super) menu: Option<Menu>,
    pub(super) confirm: Option<Confirm>,
    pub(super) launching: Option<String>,
    pub(super) toast: Option<Toast>,
    toast_sequence: u64,
    pub(super) scroll: ScrollHandle,
}

impl EventEmitter<TodosEvent> for Todos {}

impl Todos {
    pub fn new(endpoint: Endpoint, language: Language, palette: Palette, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let todos = Self {
            endpoint,
            language,
            palette,
            visible: false,
            device: None,
            devices: Vec::new(),
            boards: HashMap::new(),
            errors: HashMap::new(),
            loading: true,
            busy: false,
            sequence: 0,
            last_load: None,
            last_devices: None,
            tab: Tab::Tasks,
            project: "all".to_string(),
            status: "all".to_string(),
            expanded: HashSet::new(),
            menu: None,
            confirm: None,
            launching: None,
            toast: None,
            toast_sequence: 0,
            scroll: ScrollHandle::new(),
        };
        cx.spawn_in(window, async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_millis(500)).await;
                if this.update(cx, |this, cx| this.tick(cx)).is_err() {
                    return;
                }
            }
        })
        .detach();
        todos
    }

    // ---- 外壳调用 ----

    pub fn set_visible(&mut self, visible: bool, cx: &mut Context<Self>) {
        if self.visible == visible {
            return;
        }
        self.visible = visible;
        if visible {
            // 切回来立即读一次（网页：页面再次可见时立即拉）。
            self.last_load = None;
            self.last_devices = None;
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
        cx.notify();
    }

    /// 全局当前设备换了（指挥台、网页或本页）：清掉临时筛选和弹窗，立即读新设备的任务板。
    pub fn follow_device(&mut self, id: Option<String>, cx: &mut Context<Self>) {
        if self.device == id {
            return;
        }
        self.device = id;
        self.sequence += 1;
        self.project = "all".to_string();
        self.menu = None;
        self.confirm = None;
        self.launching = None;
        self.expanded.clear();
        self.last_load = None;
        self.loading = !self.boards.contains_key(&self.device_key());
        self.tick(cx);
        cx.notify();
    }

    /// 刷新按钮、⌘R。
    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        self.last_load = None;
        self.last_devices = None;
        self.tick(cx);
    }

    // ---- 读取 ----

    pub(super) fn device_key(&self) -> String {
        self.device.clone().unwrap_or_else(|| "local".to_string())
    }

    pub(super) fn text(&self, key: &str) -> String {
        t(self.language, key, &[])
    }

    pub(super) fn text_with(&self, key: &str, params: &[(&str, &str)]) -> String {
        t(self.language, key, params)
    }

    pub(super) fn active_device(&self) -> Option<&Device> {
        let id = self.device.as_ref()?;
        self.devices.iter().find(|device| &device.id == id)
    }

    pub(super) fn device_name(&self) -> Option<String> {
        let id = self.device.as_ref()?;
        Some(self.active_device().map(|device| device.name.clone()).unwrap_or_else(|| id.clone()))
    }

    pub(super) fn remote_offline(&self) -> bool {
        self.device.is_some() && self.active_device().is_some_and(|device| !device.online)
    }

    pub(super) fn remote_no_dispatch(&self) -> bool {
        self.device.is_some() && self.active_device().is_some_and(|device| device.online && !device.can_todo)
    }

    pub(super) fn can_write(&self) -> bool {
        !self.busy && !self.remote_offline() && !self.remote_no_dispatch()
    }

    pub(super) fn board(&self) -> Option<&Board> {
        self.boards.get(&self.device_key())
    }

    /// 每 0.5 秒看一次：页面可见时按间隔读任务板和设备。
    fn tick(&mut self, cx: &mut Context<Self>) {
        if !self.visible {
            return;
        }
        let now = Instant::now();
        let interval = if self.device.is_some() { REMOTE_POLL } else { LOCAL_POLL };
        if self.last_load.is_none_or(|at| now.duration_since(at) >= interval) {
            self.last_load = Some(now);
            self.load(cx);
        }
        if self.last_devices.is_none_or(|at| now.duration_since(at) >= DEVICE_POLL) {
            self.last_devices = Some(now);
            self.load_devices(cx);
        }
    }

    fn device_query(&self) -> String {
        match &self.device {
            Some(id) => format!("?device={}", crate::deck::encode_query(id)),
            None => String::new(),
        }
    }

    fn load(&mut self, cx: &mut Context<Self>) {
        // 操作进行中不读，免得旧数据盖掉操作的结果。
        if self.busy || self.remote_offline() {
            self.loading = false;
            return;
        }
        self.sequence += 1;
        let mine = self.sequence;
        let key = self.device_key();
        let path = format!("/api/tasks{}", self.device_query());
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move { client.get_json(&path) });
        cx.spawn(async move |this, cx| {
            let result = read.await;
            let _ = this.update(cx, |this, cx| {
                if mine != this.sequence {
                    return;
                }
                match result {
                    Ok(body) => {
                        this.boards.insert(key.clone(), model::parse_board(&body));
                        this.errors.remove(&key);
                    }
                    Err(error) => {
                        this.errors.insert(key, error.to_string());
                    }
                }
                this.loading = false;
                cx.notify();
            });
        })
        .detach();
    }

    fn load_devices(&mut self, cx: &mut Context<Self>) {
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move { client.get_json("/api/dispatch/devices") });
        cx.spawn(async move |this, cx| {
            if let Ok(body) = read.await {
                let devices = endpoints::parse_devices(&body);
                let _ = this.update(cx, |this, cx| {
                    if this.devices != devices {
                        this.devices = devices;
                        cx.notify();
                    }
                });
            }
        })
        .detach();
    }

    // ---- 操作 ----

    pub(super) fn select_device(&mut self, id: Option<String>, cx: &mut Context<Self>) {
        self.follow_device(id.clone(), cx);
        cx.emit(TodosEvent::Device(id));
    }

    /// 执行一个任务操作，成功后用返回的任务板替换当前的。`open_thread`：成功后打开这个任务的 T3 会话。
    pub(super) fn act(&mut self, action: Action, success: Option<String>, open_thread: Option<String>, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.sequence += 1;
        let key = self.device_key();
        let device = self.device.clone();
        let path = format!("/api/tasks/action{}", self.device_query());
        let body = action.body();
        let client = self.endpoint.client();
        let work = cx.background_executor().spawn(async move { client.send_json_within("POST", &path, &body, ACTION_WAIT) });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                this.busy = false;
                this.launching = None;
                match result {
                    Ok(body) => {
                        let board = model::parse_board(&body);
                        if let Some(id) = &open_thread {
                            let href = board
                                .tasks
                                .iter()
                                .find(|task| &task.id == id)
                                .and_then(|task| logic::thread_href(task.run.as_ref().and_then(|run| run.thread_url.as_deref()), device.as_deref()));
                            if let Some(href) = href.filter(|_| this.visible) {
                                cx.emit(TodosEvent::Navigate(href));
                            }
                        }
                        this.boards.insert(key.clone(), board);
                        this.errors.remove(&key);
                        this.confirm = None;
                        if let Some(text) = success {
                            this.show_toast(text, false, cx);
                        }
                    }
                    Err(error) => this.show_toast(error, true, cx),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn start_task(&mut self, id: String, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.launching = Some(id.clone());
        self.act(Action::Start(id.clone()), None, Some(id), cx);
    }

    pub(super) fn show_toast(&mut self, text: String, danger: bool, cx: &mut Context<Self>) {
        self.toast_sequence += 1;
        let sequence = self.toast_sequence;
        self.toast = Some(Toast { text, danger, sequence });
        let wait = if danger { TOAST_LONG } else { TOAST_SHORT };
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(wait).await;
            let _ = this.update(cx, |this, cx| {
                if this.toast.as_ref().is_some_and(|toast| toast.sequence == sequence) {
                    this.toast = None;
                    cx.notify();
                }
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn complete_allowed(task_status: Status) -> bool {
        task_status != Status::Done && task_status != Status::Merging
    }
}
