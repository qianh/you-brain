//! TODO 页的状态和数据：当前设备的任务板、筛选、轮询、操作。画面在 `render.rs`。
//! 数据都走 daemon 现有接口（`/api/tasks`，设备用 `?device=`），规则在 `logic.rs`。

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use gpui_kit::component::input::{InputState, TextareaState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use std::sync::Arc;

use super::editor::ProjectChoice;
use super::logic::{self, TasksView};
use super::model::{self, Action, Board, Status, TaskVersion};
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
/// 读远端设备的任务板要经中转，等得久一些。
const REMOTE_READ_WAIT: Duration = Duration::from_secs(30);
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
    Delete(TaskVersion),
    Merge { target: TaskVersion, source: Option<TaskVersion> },
    StartProject(String),
}

pub(super) struct Toast {
    pub text: String,
    pub danger: bool,
    sequence: u64,
}

/// 新选的附件（还没上传）。
pub(super) struct NewImage {
    pub id: u64,
    pub name: String,
    pub mime: String,
    pub bytes: Vec<u8>,
    pub preview: Option<Arc<gpui::Image>>,
}

/// 项目选择器的搜索框和高亮行。
pub(super) struct Picker {
    pub query: Entity<InputState>,
    pub active: usize,
    pub _subscription: Subscription,
}

/// 正在新建或编辑的 TODO（`task` 为 None 是新建）。
pub(super) struct Editor {
    pub task: Option<super::model::Task>,
    pub title: Entity<InputState>,
    pub description: Entity<TextareaState>,
    pub choice: ProjectChoice,
    pub priority: u8,
    pub saved: Vec<super::model::Image>,
    pub added: Vec<NewImage>,
    pub error: Option<String>,
    pub next_image: u64,
    pub picker: Option<Picker>,
    pub priority_open: bool,
    pub primary_open: bool,
    pub _subscriptions: Vec<Subscription>,
}

/// 已保存附件的预览图（从 daemon 下载）。
pub(super) enum Preview {
    Loading,
    Ready(Arc<gpui::Image>),
    Failed,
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
    /// 正在读的那一次（慢的远端读取没回来前不再发新的）。
    reading: Option<u64>,
    last_devices: Option<Instant>,
    pub(super) tab: Tab,
    pub(super) view: TasksView,
    /// 已经读到保存的排法，或用户刚选过；之后不再用读到的旧值覆盖。
    view_known: bool,
    /// 看板的「已完成」列展开了全部。
    pub(super) all_done: bool,
    pub(super) project: String,
    pub(super) status: String,
    pub(super) expanded: HashSet<String>,
    pub(super) menu: Option<Menu>,
    pub(super) confirm: Option<Confirm>,
    pub(super) launching: Option<String>,
    pub(super) toast: Option<Toast>,
    toast_sequence: u64,
    pub(super) scroll: ScrollHandle,
    pub(super) list_scroll: ScrollHandle,
    pub(super) editor: Option<Editor>,
    pub(super) review: Option<super::review_view::Reviewing>,
    pub(super) meeting: Option<super::meeting_view::Meeting>,
    pub(super) gallery: Option<super::gallery_view::Gallery>,
    /// 导入成功后把列表切到「全部」（会议导入、钉钉确认入队）。
    pub(super) reveal_all: bool,
    pub(super) previews: HashMap<String, Preview>,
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
            reading: None,
            last_devices: None,
            tab: Tab::Tasks,
            view: TasksView::Board,
            view_known: false,
            all_done: false,
            project: "all".to_string(),
            status: "all".to_string(),
            expanded: HashSet::new(),
            menu: None,
            confirm: None,
            launching: None,
            toast: None,
            toast_sequence: 0,
            scroll: ScrollHandle::new(),
            list_scroll: ScrollHandle::new(),
            editor: None,
            review: None,
            meeting: None,
            gallery: None,
            reveal_all: false,
            previews: HashMap::new(),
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
            self.load_view(cx);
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
        self.reading = None;
        self.project = "all".to_string();
        self.menu = None;
        self.confirm = None;
        self.editor = None;
        self.review = None;
        self.meeting = None;
        self.gallery = None;
        self.launching = None;
        self.all_done = false;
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
        if self.reading.is_none() && self.last_load.is_none_or(|at| now.duration_since(at) >= interval) {
            self.last_load = Some(now);
            self.load(cx);
        }
        if self.last_devices.is_none_or(|at| now.duration_since(at) >= DEVICE_POLL) {
            self.last_devices = Some(now);
            self.load_devices(cx);
        }
    }

    pub(super) fn device_query_pub(&self) -> String {
        self.device_query()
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
        self.reading = Some(mine);
        let key = self.device_key();
        let path = format!("/api/tasks{}", self.device_query());
        let client = self.endpoint.client();
        let wait = if self.device.is_some() { REMOTE_READ_WAIT } else { Duration::from_secs(4) };
        let read = cx.background_executor().spawn(async move { client.get_json_within(&path, wait) });
        cx.spawn(async move |this, cx| {
            let result = read.await;
            let _ = this.update(cx, |this, cx| {
                if this.reading == Some(mine) {
                    this.reading = None;
                }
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

    fn load_view(&mut self, cx: &mut Context<Self>) {
        if self.view_known {
            return;
        }
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move { client.get_json("/api/ui-prefs") });
        cx.spawn(async move |this, cx| {
            let Ok(prefs) = read.await else { return };
            let _ = this.update(cx, |this, cx| {
                if !this.view_known {
                    this.view_known = true;
                    this.view = logic::saved_tasks_view(&prefs);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    // ---- 操作 ----

    pub(super) fn set_view(&mut self, view: TasksView, cx: &mut Context<Self>) {
        self.menu = None;
        self.view_known = true;
        if self.view != view {
            self.view = view;
            let client = self.endpoint.client();
            let patch = serde_json::json!({ "set": { logic::TASKS_VIEW_PREF: logic::tasks_view_value(view) } });
            cx.background_executor().spawn(async move { client.send_json("PUT", "/api/ui-prefs", &patch) }).detach();
        }
        cx.notify();
    }

    pub(super) fn select_device(&mut self, id: Option<String>, cx: &mut Context<Self>) {
        self.follow_device(id.clone(), cx);
        cx.emit(TodosEvent::Device(id));
    }

    /// 执行一个任务操作，成功后用返回的任务板替换当前的。`open_thread`：成功后打开这个任务的 T3 会话。
    pub(super) fn act(&mut self, action: Action, success: Option<String>, open_thread: Option<String>, cx: &mut Context<Self>) {
        let path = format!("/api/tasks/action{}", self.device_query());
        let body = action.body();
        self.mutate(move |client| client.send_json_within("POST", &path, &body, ACTION_WAIT), move |_| success, open_thread, cx);
    }

    /// 跑一个会改任务板的请求（返回新的任务板）；同一时间只跑一个。成功后关掉确认框和编辑器。
    pub(super) fn mutate(
        &mut self,
        work: impl FnOnce(you_brain_desktop_core::client::LoopbackClient) -> Result<serde_json::Value, String> + Send + 'static,
        success: impl FnOnce(&Board) -> Option<String> + Send + 'static,
        open_thread: Option<String>,
        cx: &mut Context<Self>,
    ) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.sequence += 1;
        self.reading = None;
        let key = self.device_key();
        let device = self.device.clone();
        let client = self.endpoint.client();
        let work = cx.background_executor().spawn(async move { work(client) });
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
                        this.editor = None;
                        this.review = None;
                        if std::mem::take(&mut this.reveal_all) {
                            this.tab = Tab::Tasks;
                            this.project = "all".into();
                            this.status = "all".into();
                        }
                        let text = success(this.boards.get(&key).expect("just inserted"));
                        if let Some(text) = text {
                            this.show_toast(text, false, cx);
                        }
                    }
                    Err(error) => {
                        this.reveal_all = false;
                        this.mutation_failed(error, cx);
                    }
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// 请求失败：审阅对话框开着就把错误放在对话框里（并取消勾选的确认），否则弹提示。
    fn mutation_failed(&mut self, error: String, cx: &mut Context<Self>) {
        match self.review.as_mut() {
            Some(review) => {
                review.error = Some(error);
                review.ack = false;
                // 多仓库批次失败后任务板可能已经变了，重新读一次。
                if review.is_batch() {
                    self.last_load = None;
                    self.reading = None;
                    self.tick(cx);
                }
            }
            None => self.show_toast(error, true, cx),
        }
    }

    pub(super) fn tasks_path(&self) -> String {
        format!("/api/tasks{}", self.device_query())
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
