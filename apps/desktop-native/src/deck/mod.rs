//! 原生指挥台（对应 `apps/web/src/pages/dsh-deck.tsx`）：左边自主任务 / T3 / DSH / Muse 切换，右边 tty7 会话面板，
//! 点会话打开盖满整个窗口的原生终端。T3、DSH 是外部页面，嵌在各自的 webview 里。
//!
//! 偏好（当前页面、面板开合、排序、分组展开和颜色、只看活跃、字号）和网页用同一批 ui-prefs 键，两边互通。

mod actions;
pub mod endpoints;
mod overview;
mod panel;
pub(crate) mod rail;
mod reference;
mod screen;
pub mod windows;
pub mod sessions;
mod t3;
pub mod tabs;
pub mod ui;

use std::collections::{HashMap, HashSet};

use futures::channel::mpsc::UnboundedSender;
use std::time::{Duration, Instant};

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use gpui_webview::WebView;
use serde_json::{Value, json};
use you_brain_desktop_core::client::LoopbackClient;

use crate::drag::WindowDrag;
use crate::terminal::view::TerminalEvent;
use crate::terminal::{self, TerminalView};
use crate::theme::Palette;
use crate::topbar::Language;
use sessions::{Order, SessionsView};
use tabs::Tabs;
use ui::{Variant, color};

const SESSIONS_POLL: Duration = Duration::from_secs(5);
const REMOTE_POLL_MAX: Duration = Duration::from_secs(60);
const DSH_POLL: Duration = Duration::from_secs(1);
const DSH_CHECK: Duration = Duration::from_secs(3);
const DEFAULT_T3_URL: &str = "http://127.0.0.1:3773/";
/// 指挥台里 T3、DSH、Muse 网页视图的圆角。
pub(super) const WEBVIEW_RADIUS: f64 = 8.0;

/// 和网页 `lib/prefs.ts`、`deck-view.ts`、`deck-tty7-*.ts` 里的键一致。
mod keys {
    pub const VIEW: &str = "you-brain.deck.view";
    pub const DSH_ENABLED: &str = "you-brain.deck.dsh-enabled";
    pub const MUSE_ENABLED: &str = "you-brain.deck.muse-enabled";
    pub const PANEL_OPEN: &str = "you-brain.deck.tty7-open";
    pub const T3_URL: &str = "you-brain.deck.t3-url";
    pub const ORDER: &str = "you-brain.deck.tty7-order";
    pub const ACTIVE_ONLY: &str = "you-brain.deck.tty7-active-only";
    /// 会话面板只看等你回复的（原生新加的，网页没有这一档）。
    pub const NEEDS_ONLY: &str = "you-brain.deck.tty7-needs-only";
    pub const EXPANDED: &str = "you-brain.deck.tty7-expanded";
    pub const COLORS: &str = "you-brain.deck.tty7-group-colors";
    pub const T3_ENDPOINTS: &str = "you-brain.deck.t3-endpoints";
    pub const T3_ACTIVE: &str = "you-brain.deck.t3-active";
    /// 全局当前设备（和 TODO 共用；网页存在自己的本地存储里，这里存 ui-prefs，切换时互相通知）。
    pub const ACTIVE_DEVICE: &str = "you-brain.active-device";
}

/// 指挥台告诉外壳的事。
pub enum DeckEvent {
    /// 当前设备换了（None 为本机）：外壳更新 TODO 分段上的设备名，并让网页 TODO 跟着换。
    Device { id: Option<String>, name: Option<String> },
    /// 在独立窗口里打开一个终端会话（`device` 为 None 是本机）。
    OpenTerminal { device: Option<String>, pane: u32 },
    /// 在独立窗口里打开一台设备的远程桌面。
    OpenRemote { device: String, name: String, mode: windows::RemoteMode },
}

/// 一台设备上整屏终端的标签和连接（切到别的设备时收起来，切回来接着用）。
#[derive(Default)]
struct DeviceTerminals {
    tabs: Tabs,
    recent: Vec<u32>,
    terminals: HashMap<u32, (Entity<TerminalView>, Subscription)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Page {
    Missions,
    T3,
    Dsh,
    Muse,
}

impl Page {
    fn id(self) -> &'static str {
        match self {
            Self::Missions => "missions",
            Self::T3 => "t3",
            Self::Dsh => "dsh",
            Self::Muse => "muse",
        }
    }

    fn label(self, language: Language) -> &'static str {
        match self {
            Self::Missions if language == Language::Zh => "自主任务",
            Self::Missions => "Agent tasks",
            Self::T3 => "T3",
            Self::Dsh => "DSH",
            Self::Muse => "Muse",
        }
    }

    pub(crate) fn from_id(value: &str) -> Option<Self> {
        match value {
            "missions" => Some(Self::Missions),
            "t3" => Some(Self::T3),
            "dsh" => Some(Self::Dsh),
            "muse" => Some(Self::Muse),
            _ => None,
        }
    }

    fn parse(value: Option<&str>) -> Self {
        value.and_then(Self::from_id).unwrap_or(Self::Missions)
    }
}

/// T3、DSH 内容区的状态。
enum Pane {
    Idle,
    Checking,
    Ready { url: String, webview: Entity<WebView> },
    Failed(String),
}

impl Pane {
    fn webview(&self) -> Option<&Entity<WebView>> {
        match self {
            Self::Ready { webview, .. } => Some(webview),
            _ => None,
        }
    }
}

pub struct Texts {
    pub sessions: &'static str,
    pub new: &'static str,
    pub cancel: &'static str,
    pub filter: &'static str,
    pub empty: &'static str,
    pub other: &'static str,
    pub loading: &'static str,
    pub unavailable: &'static str,
    pub terminal: &'static str,
    pub reference: &'static str,
    pub reference_title: &'static str,
    pub t3_settings: &'static str,
    pub retry: &'static str,
    pub dsh_starting: &'static str,
    pub dsh_starting_hint: &'static str,
    pub dsh_error: &'static str,
}

pub fn texts(language: Language) -> &'static Texts {
    const ZH: Texts = Texts {
        sessions: "终端会话",
        new: "新建",
        cancel: "取消",
        filter: "筛选会话",
        empty: "没有会话",
        other: "其他",
        loading: "正在加载终端会话…",
        unavailable: "tty7 不可用：",
        terminal: "终端",
        reference: "@ 引用",
        reference_title: "引用 U-Brain 会话、话题、知识库或终端快照（⌘⇧2）",
        t3_settings: "连接设置",
        retry: "重试",
        dsh_starting: "正在启动 DSH…",
        dsh_starting_hint: "第一次启动要多等一会儿。",
        dsh_error: "DSH 打不开：",
    };
    const EN: Texts = Texts {
        sessions: "Terminal sessions",
        new: "New",
        cancel: "Cancel",
        filter: "Filter sessions",
        empty: "No sessions",
        other: "Other",
        loading: "Loading terminal sessions…",
        unavailable: "tty7 is unavailable: ",
        terminal: "Terminal",
        reference: "@ Reference",
        reference_title: "Reference U-Brain sessions, topics, knowledge base, or terminal snapshots (⌘⇧2)",
        t3_settings: "Connection settings",
        retry: "Retry",
        dsh_starting: "Starting DSH…",
        dsh_starting_hint: "The first start takes a little longer.",
        dsh_error: "DSH could not open: ",
    };
    match language {
        Language::Zh => &ZH,
        Language::En => &EN,
    }
}

#[derive(Clone)]
pub struct Endpoint {
    pub port: u16,
    pub token: String,
}

impl Endpoint {
    pub(crate) fn client(&self) -> LoopbackClient {
        LoopbackClient::new(self.port, &self.token)
    }
}

pub struct Deck {
    endpoint: Endpoint,
    /// 自主任务、Muse、远程桌面等内嵌页面的源。
    web_origin: String,
    language: Language,
    palette: Palette,
    prefs: HashMap<String, String>,
    prefs_loaded: bool,
    pending_link: Option<String>,
    page: Page,
    /// 指挥台是当前页面（不在别的菜单上）。
    visible: bool,
    panel_open: bool,
    view: Option<SessionsView>,
    error: Option<String>,
    order: Order,
    filter: Entity<InputState>,
    filter_language: Language,
    filter_text: String,
    active_only: bool,
    /// 展开的组（白名单），默认全部收起。
    expanded: Vec<String>,
    /// 组名 → `#rrggbb`。
    colors: HashMap<String, String>,
    picking_color: Option<String>,
    tabs: Tabs,
    /// 最近用过的标签，最前面是最近的；只有这些连着。
    recent: Vec<u32>,
    terminals: HashMap<u32, (Entity<TerminalView>, Subscription)>,
    /// 用户调过的终端字号；None 跟随 tty7。
    font_override: Option<f32>,
    /// 整屏终端顶栏的「全部会话」下拉。
    menu_open: bool,
    /// 标题栏的设备下拉开着。
    device_menu: bool,
    overview: Option<overview::Overview>,
    /// 设备下拉刚被「点到外面」收起的时间：按的正好是下拉按钮时，这次点击不要再打开。
    device_menu_closed: Option<Instant>,
    /// 终端会话面板只看等你回复的。
    needs_only: bool,
    dsh: Pane,
    /// 手动添加的 T3 端点。
    endpoints: Vec<endpoints::Endpoint>,
    /// 同账号的其他设备（每 20 秒刷新）。
    devices: Vec<endpoints::Device>,
    /// 见过的设备，掉出列表时还能显示名字。
    known_devices: HashMap<String, endpoints::Device>,
    sent_files: HashMap<String, overview::Sent>,
    devices_loaded: bool,
    /// 全局当前设备；None 为本机。
    active_device: Option<String>,
    /// 当前 T3 标签：`local`、端点 id 或 `device:<id>`。
    t3_active: String,
    t3_panes: HashMap<String, Pane>,
    t3_recent: Vec<String>,
    /// 注入脚本已就绪的 T3 标签：引用直接填进输入框。
    t3_ready: HashSet<String>,
    /// 深链要打开的 T3 会话（标签 id、会话地址），T3 加载好后换过去。
    pending_thread: Option<(String, String)>,
    /// 外壳当前主题选择（`system` / `light` / `dark` / `dopamine` / …），嵌入的网页按它起步。
    theme_choice: String,
    /// 解析后的实际主题（`system` 已按系统深浅换成 `light` / `dark`），推给 T3 和 DSH。
    theme_resolved: String,
    /// 外壳已经告诉过指挥台主题：之前 `theme_choice` 只是占位，不能当作用户的选择写回偏好。
    theme_known: bool,
    /// `;;` 引用选择器。
    picker: Option<reference::Picker>,
    /// 这个实例是独立的终端窗口（只画终端，固定在打开它时的设备上），不是主窗口里的指挥台。
    terminal_window: bool,
    /// 嵌入的网页：`muse`。
    parts: HashMap<String, Entity<WebView>>,
    part_sender: UnboundedSender<t3::PartMessage>,
    settings: Option<t3::Settings>,
    device_rename: Option<t3::DeviceRename>,
    browser_opening: Option<String>,
    toast: Option<t3::Toast>,
    toast_sequence: u64,
    /// 右侧会话和整屏终端当前对应的设备（`local` 或设备 id），其他设备的标签收在 `stash` 里。
    sessions_key: String,
    remote_poll_failures: u32,
    next_remote_poll: Option<Instant>,
    stash: HashMap<String, DeviceTerminals>,
    drag: WindowDrag,
    /// 指挥台自己的焦点：收起整屏终端后交给它，快捷键才找得到外壳。
    focus: FocusHandle,
    sequence: u64,
    renaming: Option<actions::Rename>,
    /// 等确认删除的会话；对话框开着时 webview 要藏起来，不然会盖住它。
    pending_delete: Option<u32>,
    /// 删除请求进行中。
    busy: bool,
    /// 改名、删除失败的提示（面板顶上）。
    notice: Option<String>,
    creating: Option<actions::NewForm>,
    /// 拖动排序时插入线的位置。
    drop_target: Option<(sessions::Target, sessions::Placement)>,
    _subscriptions: Vec<Subscription>,
}

impl Deck {
    pub fn new(
        endpoint: Endpoint,
        web_origin: String,
        language: Language,
        palette: Palette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let (part_sender, part_receiver) = futures::channel::mpsc::unbounded();
        t3::listen_parts(part_receiver, window, cx);
        let filter = cx.new(|cx| InputState::new(window, cx).placeholder(texts(language).filter));
        let subscription = cx.subscribe(&filter, |this, input, event: &InputEvent, cx| {
            if let InputEvent::Change = event {
                this.filter_text = input.read(cx).value().to_string();
                cx.notify();
            }
        });
        let mut deck = Self {
            endpoint,
            web_origin,
            language,
            palette,
            prefs: HashMap::new(),
            prefs_loaded: false,
            pending_link: None,
            page: Page::Missions,
            visible: false,
            panel_open: true,
            view: None,
            error: None,
            order: Order::default(),
            filter,
            filter_language: language,
            filter_text: String::new(),
            active_only: true,
            expanded: Vec::new(),
            colors: HashMap::new(),
            picking_color: None,
            tabs: Tabs::default(),
            recent: Vec::new(),
            terminals: HashMap::new(),
            font_override: None,
            menu_open: false,
            device_menu: false,
            overview: None,
            device_menu_closed: None,
            needs_only: false,
            dsh: Pane::Idle,
            endpoints: Vec::new(),
            devices: Vec::new(),
            known_devices: HashMap::new(),
            sent_files: HashMap::new(),
            devices_loaded: false,
            active_device: None,
            t3_active: endpoints::LOCAL_ID.to_string(),
            t3_panes: HashMap::new(),
            t3_recent: Vec::new(),
            t3_ready: HashSet::new(),
            pending_thread: None,
            theme_choice: "system".to_string(),
            theme_resolved: "light".to_string(),
            theme_known: false,
            picker: None,
            terminal_window: false,
            parts: HashMap::new(),
            part_sender,
            settings: None,
            device_rename: None,
            browser_opening: None,
            toast: None,
            toast_sequence: 0,
            sessions_key: endpoints::LOCAL_ID.to_string(),
            remote_poll_failures: 0,
            next_remote_poll: None,
            stash: HashMap::new(),
            drag: WindowDrag::default(),
            focus: cx.focus_handle(),
            sequence: 0,
            renaming: None,
            pending_delete: None,
            busy: false,
            notice: None,
            creating: None,
            drop_target: None,
            _subscriptions: vec![subscription],
        };
        deck.load_prefs(window, cx);
        deck.start_polling(window, cx);
        deck.start_device_polling(window, cx);
        deck
    }

    // ---- 外壳调用 ----

    pub fn set_visible(&mut self, visible: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.visible == visible {
            return;
        }
        self.visible = visible;
        if !visible {
            self.overview = None;
        }
        if visible {
            self.reset_remote_poll_backoff();
            self.reload_sessions(cx);
            self.ensure_page(window, cx);
        }
        self.sync_webviews(window, cx);
        self.sync_terminals(window, cx);
        cx.notify();
    }

    /// 终端画面在显示（只有独立终端窗口会）。
    pub fn screen_shown(&self) -> bool {
        self.visible && self.tabs.active.is_some()
    }

    pub fn set_palette(&mut self, palette: Palette, cx: &mut Context<Self>) {
        self.palette = palette;
        for (terminal, _) in self.terminals.values() {
            terminal.update(cx, |terminal, cx| terminal.set_danger(palette.danger, cx));
        }
        cx.notify();
    }

    pub fn set_language(&mut self, language: Language, cx: &mut Context<Self>) {
        self.language = language;
        for (terminal, _) in self.terminals.values() {
            terminal.update(cx, |terminal, cx| terminal.set_language(language, cx));
        }
        cx.notify();
    }

    /// 打开某个会话的终端：主窗口里的指挥台请外壳开独立窗口，终端窗口里则加一个标签。
    pub fn open_pane(&mut self, pane: u32, window: &mut Window, cx: &mut Context<Self>) {
        if !self.terminal_window {
            cx.emit(DeckEvent::OpenTerminal { device: self.session_device().map(str::to_string), pane });
            return;
        }
        self.tabs.open(pane);
        tabs::touch_recent(&mut self.recent, pane, tabs::MOUNTED_MAX);
        self.menu_open = false;
        self.sync_terminals(window, cx);
        self.sync_webviews(window, cx);
        cx.notify();
    }

    // ---- 偏好 ----

    fn pref(&self, key: &str) -> Option<&str> {
        self.prefs.get(key).map(String::as_str)
    }

    fn save_pref(&mut self, key: &'static str, value: Option<String>, cx: &mut Context<Self>) {
        let patch = match &value {
            Some(value) => json!({ "set": { key: value } }),
            None => json!({ "remove": [key] }),
        };
        match value {
            Some(value) => self.prefs.insert(key.to_string(), value),
            None => self.prefs.remove(key),
        };
        let client = self.endpoint.client();
        cx.background_executor()
            .spawn(async move {
                if let Err(error) = client.send_json("PUT", "/api/ui-prefs", &patch) {
                    eprintln!("u-brain-native: 指挥台偏好没保存上：{error}");
                }
            })
            .detach();
    }

    fn load_prefs(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move { client.get_json("/api/ui-prefs") });
        cx.spawn_in(window, async move |this, cx| {
            let body = read.await;
            let _ = this.update_in(cx, |this, window, cx| {
                let prefs: HashMap<String, String> = match &body {
                    Ok(body) => body
                        .get("prefs")
                        .and_then(Value::as_object)
                        .map(|map| map.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect())
                        .unwrap_or_default(),
                    Err(error) => {
                        eprintln!("u-brain-native: 读指挥台偏好失败：{error:?}");
                        HashMap::new()
                    }
                };
                this.apply_prefs(prefs);
                if let Some(path) = this.pending_link.take() {
                    this.open_link(&path, window, cx);
                }
                if this.devices_loaded {
                    this.resolve_startup_device(window, cx);
                }
                if let Some((id, name)) = this.current_device() {
                    cx.emit(DeckEvent::Device { id, name });
                }
                this.after_t3_change(window, cx);
            });
        })
        .detach();
    }

    fn apply_prefs(&mut self, prefs: HashMap<String, String>) {
        self.prefs = prefs;
        self.prefs_loaded = true;
        self.page = Page::parse(self.pref(keys::VIEW));
        if !self.page_enabled(self.page) {
            self.page = Page::Missions;
        }
        self.panel_open = self.pref(keys::PANEL_OPEN) != Some("0");
        self.active_only = self.pref(keys::ACTIVE_ONLY) != Some("0");
        self.needs_only = self.pref(keys::NEEDS_ONLY) == Some("1");
        let mut order = sessions::read_order(self.pref(keys::ORDER));
        if let Some(view) = self.view.as_ref().filter(|view| view.available) {
            order = sessions::reconcile(&order, &view.sessions);
        }
        self.order = order;
        self.expanded = self
            .pref(keys::EXPANDED)
            .and_then(|raw| serde_json::from_str::<Vec<String>>(raw).ok())
            .unwrap_or_default();
        self.colors = self
            .pref(keys::COLORS)
            .and_then(|raw| serde_json::from_str::<HashMap<String, Value>>(raw).ok())
            .map(|map| map.into_iter().filter_map(|(k, v)| Some((k, v.as_str()?.to_string()))).collect())
            .unwrap_or_default();
        self.font_override = self
            .pref(terminal::appearance::FONT_SIZE_KEY)
            .and_then(|raw| raw.parse::<f32>().ok());
        self.init_t3();
    }

    /// 设置里能关掉 DSH、Muse（记为 "0"）；自主任务和 T3 始终可用。
    fn page_enabled(&self, page: Page) -> bool {
        match page {
            Page::Missions | Page::T3 => true,
            Page::Dsh => self.pref(keys::DSH_ENABLED) != Some("0"),
            Page::Muse => self.pref(keys::MUSE_ENABLED) != Some("0"),
        }
    }

    fn enabled_pages(&self) -> Vec<Page> {
        [Page::Missions, Page::T3, Page::Dsh, Page::Muse].into_iter().filter(|page| self.page_enabled(*page)).collect()
    }

    pub fn update_view_pref(&mut self, key: &str, value: &str, window: &mut Window, cx: &mut Context<Self>) {
        if !matches!(key, keys::DSH_ENABLED | keys::MUSE_ENABLED) || self.pref(key) == Some(value) {
            return;
        }
        self.prefs.insert(key.to_string(), value.to_string());
        if !self.page_enabled(self.page) {
            self.page = Page::Missions;
            self.after_t3_change(window, cx);
        } else {
            cx.notify();
        }
    }

    // ---- 会话列表 ----

    /// 每 5 秒：指挥台在前台时拉一次会话列表；告诉 daemon 正在整屏看哪个会话（这个会话完成时不弹通知），
    /// 窗口失焦、收起整屏或切到别的菜单时报一次 null。上报失败一律静默。
    fn start_polling(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        cx.spawn_in(window, async move |this, cx| {
            let mut last: Option<u32> = None;
            loop {
                cx.background_executor().timer(SESSIONS_POLL).await;
                let state = this.update_in(cx, |this, window, cx| {
                    if this.visible && this.due_for_session_poll(Instant::now()) {
                        this.reload_sessions(cx);
                    }
                    let shown = if this.screen_shown() { this.tabs.active } else { None };
                    let device = this.session_device().map(str::to_string);
                    (terminal::extras::viewing_target(shown, window.is_window_active(), true), this.endpoint.clone(), device)
                });
                let Ok((viewing, endpoint, device)) = state else { return };
                if viewing.is_some() || last.is_some() {
                    last = viewing;
                    let client = endpoint.client();
                    let _ = cx
                        .background_executor()
                        .spawn(async move { terminal::extras::report_viewing(&client, viewing, device.as_deref()) })
                        .await;
                }
            }
        })
        .detach();
    }

    fn due_for_session_poll(&self, now: Instant) -> bool {
        if self.session_device().is_none() {
            return true;
        }
        self.next_remote_poll.is_none_or(|at| now >= at)
    }

    pub(super) fn reset_remote_poll_backoff(&mut self) {
        self.remote_poll_failures = 0;
        self.next_remote_poll = None;
    }

    /// 后发出的请求覆盖先发出的；旧响应不会把新数据冲掉。
    pub(super) fn reload_sessions(&mut self, cx: &mut Context<Self>) {
        self.sequence += 1;
        let mine = self.sequence;
        let client = self.endpoint.client();
        let path = self.device_path("/api/deck/tty7/sessions");
        let key = self.sessions_key.clone();
        let read = cx.background_executor().spawn(async move { client.get_json(&path) });
        cx.spawn(async move |this, cx| {
            let result = read.await;
            let _ = this.update(cx, |this, cx| {
                if mine != this.sequence || key != this.sessions_key {
                    return;
                }
                match result {
                    Ok(body) => {
                        let view = sessions::parse_view(&body);
                        this.error = None;
                        this.reset_remote_poll_backoff();
                        this.apply_view(view, cx);
                    }
                    Err(error) => {
                        this.error = Some(format!("{error:?}"));
                        if this.session_device().is_some() {
                            this.remote_poll_failures = this.remote_poll_failures.saturating_add(1);
                            this.next_remote_poll = Some(Instant::now() + remote_poll_backoff(this.remote_poll_failures));
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn apply_view(&mut self, view: SessionsView, cx: &mut Context<Self>) {
        if view.available {
            let next = sessions::reconcile(&self.order, &view.sessions);
            if next != self.order {
                self.order = next;
                // 排序在偏好读到之前不写，免得把存着的顺序冲掉。
                if self.prefs_loaded && !self.order.groups.is_empty() {
                    let stored = sessions::write_order(&self.order);
                    if self.pref(keys::ORDER) != Some(stored.as_str()) {
                        self.save_pref(keys::ORDER, Some(stored), cx);
                    }
                }
            }
            // 已经不存在的会话去掉标签。
            let live: Vec<u32> = view.sessions.iter().map(|session| session.pane).collect();
            let before = self.tabs.clone();
            self.tabs.prune(&live);
            if self.tabs != before {
                self.recent.retain(|pane| self.tabs.open.contains(pane));
                self.terminals.retain(|pane, _| live.contains(pane));
            }
            if let Some(appearance) = &view.appearance {
                let resolved = terminal::appearance::resolve(None, Some(appearance));
                for (terminal, _) in self.terminals.values() {
                    terminal.update(cx, |terminal, cx| terminal.set_appearance(resolved.clone(), cx));
                }
            }
        }
        self.view = Some(view);
        self.sync_reference_keys(cx);
    }

    /// 会话相关接口带上当前设备（`?deviceId=`）。
    fn device_path(&self, path: &str) -> String {
        terminal::extras::with_device(path, self.session_device())
    }

    /// 右侧会话当前对应的远端设备；本机为 None。
    fn session_device(&self) -> Option<&str> {
        (self.sessions_key != endpoints::LOCAL_ID).then_some(self.sessions_key.as_str())
    }

    /// 停在别的设备上时，右侧会话和整屏终端换成那台设备的；原来的标签和连接收起来，切回来接着用。
    fn sync_device_sessions(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let key = self.tty7_device().unwrap_or_else(|| endpoints::LOCAL_ID.to_string());
        if key == self.sessions_key {
            return;
        }
        for (terminal, _) in self.terminals.values() {
            terminal.update(cx, |terminal, cx| terminal.set_active(false, window, cx));
        }
        let current = DeviceTerminals {
            tabs: std::mem::take(&mut self.tabs),
            recent: std::mem::take(&mut self.recent),
            terminals: std::mem::take(&mut self.terminals),
        };
        let old = std::mem::replace(&mut self.sessions_key, key.clone());
        self.stash.insert(old, current);
        let next = self.stash.remove(&key).unwrap_or_default();
        self.tabs = next.tabs;
        self.recent = next.recent;
        self.terminals = next.terminals;
        self.view = None;
        self.error = None;
        self.renaming = None;
        self.creating = None;
        self.reset_remote_poll_backoff();
        self.reload_sessions(cx);
        self.sync_terminals(window, cx);
    }

    pub(crate) fn session(&self, pane: u32) -> Option<&sessions::Session> {
        self.view.as_ref()?.sessions.iter().find(|session| session.pane == pane)
    }

    // ---- 终端 ----

    /// 当前标签和最近用过的几个保持连接，其他的断开（切回时重连并回放）。
    fn sync_terminals(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let keep: Vec<u32> = self.recent.iter().copied().filter(|pane| self.tabs.open.contains(pane)).collect();
        self.terminals.retain(|pane, _| keep.contains(pane));
        let shown = self.screen_shown();
        for &pane in &keep {
            if !self.terminals.contains_key(&pane) {
                let terminal = self.build_terminal(pane, window, cx);
                self.terminals.insert(pane, terminal);
            }
        }
        self.sync_reference_keys(cx);
        for pane in keep {
            let active = shown && self.tabs.active == Some(pane);
            if let Some((terminal, _)) = self.terminals.get(&pane) {
                terminal.update(cx, |terminal, cx| terminal.set_active(active, window, cx));
                // 新建的终端本来就是「当前」，set_active 不会再聚焦，这里补上。
                let handle = terminal.focus_handle(cx);
                if active && !handle.is_focused(window) {
                    handle.focus(window, cx);
                }
            }
        }
    }

    fn build_terminal(&mut self, pane: u32, window: &mut Window, cx: &mut Context<Self>) -> (Entity<TerminalView>, Subscription) {
        let tty7 = self.view.as_ref().and_then(|view| view.appearance.clone());
        let appearance = terminal::appearance::resolve(None, tty7.as_ref());
        let target = terminal::link::Target {
            port: self.endpoint.port,
            token: self.endpoint.token.clone(),
            pane,
            device_id: self.session_device().map(str::to_string),
        };
        let (font_override, language, danger) = (self.font_override, self.language, self.palette.danger);
        let terminal = cx.new(|cx| {
            let mut view = TerminalView::new(target, appearance, font_override, language, cx);
            view.set_danger(danger, cx);
            view
        });
        let subscription = cx.subscribe_in(&terminal, window, move |this, source, event: &TerminalEvent, window, cx| match event {
            TerminalEvent::FontChanged(size) => {
                this.font_override = *size;
                for (terminal, _) in this.terminals.values() {
                    if terminal != source {
                        terminal.update(cx, |terminal, cx| terminal.set_font_override(*size, cx));
                    }
                }
                cx.notify();
            }
            TerminalEvent::ReferenceKey(typed) => this.open_reference(reference::RefTarget::Terminal(pane), Some(typed.clone()), window, cx),
        });
        (terminal, subscription)
    }

    fn close_tab(&mut self, pane: u32, window: &mut Window, cx: &mut Context<Self>) {
        self.tabs.close(pane);
        // 最后一个标签关掉就关窗口。
        if self.terminal_window && self.tabs.active.is_none() {
            window.remove_window();
            return;
        }
        self.recent.retain(|item| *item != pane);
        if let Some(active) = self.tabs.active {
            tabs::touch_recent(&mut self.recent, active, tabs::MOUNTED_MAX);
        }
        self.sync_terminals(window, cx);
        self.sync_webviews(window, cx);
        cx.notify();
    }

    /// 栏上的 A− / 字号 / A+：交给当前终端，它会保存并通知其他标签。
    fn zoom(&mut self, delta: Option<f32>, cx: &mut Context<Self>) {
        let current = self.tabs.active.and_then(|pane| self.terminals.get(&pane)).map(|(terminal, _)| terminal.clone());
        match current {
            Some(terminal) => terminal.update(cx, |terminal, cx| terminal.zoom(delta, cx)),
            None => {
                let base = self.font_size(cx);
                let size = delta.map(|delta| terminal::appearance::step_font_size(base, delta));
                self.font_override = size;
            }
        }
        cx.notify();
    }

    fn font_size(&self, cx: &App) -> f32 {
        if let Some((terminal, _)) = self.tabs.active.and_then(|pane| self.terminals.get(&pane)) {
            return terminal.read(cx).font_size();
        }
        let tty7 = self.view.as_ref().and_then(|view| view.appearance.as_ref());
        terminal::appearance::resolve(self.font_override.map(|size| size.to_string()).as_deref(), tty7).font_size
    }

    // ---- 左侧页面 ----

    fn switch_page(&mut self, page: Page, window: &mut Window, cx: &mut Context<Self>) {
        if !self.page_enabled(page) || self.page == page {
            return;
        }
        self.page = page;
        self.save_pref(keys::VIEW, Some(page.id().to_string()), cx);
        self.after_t3_change(window, cx);
    }

    fn toggle_panel(&mut self, cx: &mut Context<Self>) {
        self.panel_open = !self.panel_open;
        self.save_pref(keys::PANEL_OPEN, Some(if self.panel_open { "1" } else { "0" }.to_string()), cx);
        cx.notify();
    }

    /// 当前页面第一次显示时才加载（和网页一样懒加载）。
    fn ensure_page(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.visible || !self.prefs_loaded || self.terminal_window {
            return;
        }
        match self.page {
            Page::Missions => self.ensure_part("missions", "part=missions", window, cx),
            Page::T3 => self.ensure_t3(window, cx),
            Page::Dsh if matches!(self.dsh, Pane::Idle) => self.load_dsh(true, window, cx),
            Page::Dsh => {}
            Page::Muse => self.ensure_part("muse", "part=muse", window, cx),
        }
    }

    fn t3_url(&self) -> String {
        self.pref(keys::T3_URL)
            .map(str::trim)
            .filter(|url| url.starts_with("http://") || url.starts_with("https://"))
            .unwrap_or(DEFAULT_T3_URL)
            .to_string()
    }

    /// DSH：daemon 按需启动，启动中每秒问一次；就绪后清掉旧端口的登录 Cookie 再加载。
    fn load_dsh(&mut self, retry: bool, window: &mut Window, cx: &mut Context<Self>) {
        if !matches!(self.dsh, Pane::Ready { .. }) {
            self.dsh = Pane::Checking;
        }
        let endpoint = self.endpoint.clone();
        cx.spawn_in(window, async move |this, cx| {
            let mut retry = retry;
            loop {
                let path = if retry { "/api/deck/dsh?retry=1" } else { "/api/deck/dsh" };
                retry = false;
                let client = endpoint.client();
                let result = cx.background_executor().spawn(async move { client.get_json(path) }).await;
                let state = result.as_ref().ok().and_then(|body| body.get("state")).and_then(Value::as_str).unwrap_or("error").to_string();
                if state == "starting" || state == "stopped" {
                    cx.background_executor().timer(DSH_POLL).await;
                    continue;
                }
                let done = this.update_in(cx, |this, window, cx| {
                    match (state.as_str(), result) {
                        ("ready", Ok(body)) => {
                            let url = body.get("url").and_then(Value::as_str).unwrap_or_default().to_string();
                            this.show_dsh(url, window, cx);
                        }
                        (_, Ok(body)) => {
                            let error = body.get("error").and_then(Value::as_str).unwrap_or("未知错误");
                            this.dsh = Pane::Failed(error.to_string());
                        }
                        (_, Err(error)) => this.dsh = Pane::Failed(format!("{error:?}")),
                    }
                    this.sync_webviews(window, cx);
                    cx.notify();
                });
                if done.is_err() {
                    return;
                }
                break;
            }
            // 就绪后每 3 秒确认一次：DSH 被重启会换端口和令牌，旧地址要跟着换。
            loop {
                cx.background_executor().timer(DSH_CHECK).await;
                let Ok(watch) = this.update(cx, |this, _| (this.visible && this.page == Page::Dsh, matches!(this.dsh, Pane::Ready { .. })))
                else {
                    return;
                };
                if !watch.1 {
                    return;
                }
                if !watch.0 {
                    continue;
                }
                let client = endpoint.client();
                let result = cx.background_executor().spawn(async move { client.get_json("/api/deck/dsh") }).await;
                let Ok(body) = result else { continue };
                let ready = body.get("state").and_then(Value::as_str) == Some("ready");
                let url = body.get("url").and_then(Value::as_str).unwrap_or_default().to_string();
                let restart = this.update_in(cx, |this, window, cx| match &this.dsh {
                    Pane::Ready { url: current, .. } if ready && current != &url => {
                        this.show_dsh(url, window, cx);
                        false
                    }
                    _ => !ready,
                });
                match restart {
                    Ok(true) => {
                        let _ = this.update_in(cx, |this, window, cx| this.load_dsh(false, window, cx));
                        return;
                    }
                    Ok(false) => {}
                    Err(_) => return,
                }
            }
        })
        .detach();
        cx.notify();
    }

    fn show_dsh(&mut self, url: String, window: &mut Window, cx: &mut Context<Self>) {
        if let Pane::Ready { webview, .. } = &self.dsh {
            if let Err(error) = crate::app::prune_dsh_cookies(webview.read(cx).raw(), &url) {
                eprintln!("u-brain-native: {error}");
            }
            webview.update(cx, |webview, _| webview.load_url(&url));
            self.dsh = Pane::Ready { url, webview: webview.clone() };
            return;
        }
        self.dsh = match reference::build_dsh_webview(&url, self.part_sender.clone(), window, cx) {
            Ok(webview) => {
                if let Err(error) = crate::app::prune_dsh_cookies(webview.read(cx).raw(), &url) {
                    eprintln!("u-brain-native: {error}");
                }
                Pane::Ready { url, webview }
            }
            Err(error) => Pane::Failed(error),
        };
    }

    fn reload_page(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match self.page {
            Page::T3 => {
                self.reload_t3(window, cx);
                self.reload_sessions(cx);
            }
            Page::Missions => self.part_command("missions", "reload", cx),
            Page::Dsh => self.load_dsh(true, window, cx),
            Page::Muse => self.part_command("muse", "muse-reconnect", cx),
        }
    }

    /// 只有正在显示的那个页面的 webview 露出来；别的菜单上要藏起来（原生视图会盖在 GPUI 画面上）。
    /// 弹框开着时网页视图也要藏起来，不然会盖住弹框。
    fn sync_webviews(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        let dialog = self.pending_delete.is_some() || self.settings.is_some() || self.device_rename.is_some() || self.overview.is_some();
        let base = self.visible && !self.screen_shown() && !dialog;
        let shown = if base { self.shown_webview() } else { None };
        for webview in self.all_webviews() {
            let show = shown.as_ref() == Some(&webview);
            let missions = self.parts.get("missions") == Some(&webview);
            webview.update(cx, |webview, _| {
                if webview.visible() != show {
                    if missions {
                        let event = crate::app::page_event("you-brain:deck-part", &json!({ "active": show }));
                        let _ = webview.raw().evaluate_script(&event);
                    }
                    if show { webview.show() } else { webview.hide() }
                }
            });
        }
    }

    pub(crate) fn texts(&self) -> &'static Texts {
        texts(self.language)
    }

    // ---- 画面 ----

    /// 等你回复的终端会话数（导航栏角标、终端开关角标）。
    pub fn waiting(&self) -> usize {
        self.view.as_ref().map(|view| sessions::waiting_count(&view.sessions)).unwrap_or(0)
    }

    // T3 的设备下拉和引用快捷键也在标题栏，窗口变窄时先收起图标和快捷键。
    fn compact_title(&self, window: &Window) -> bool {
        f32::from(window.viewport_size().width) < if self.page == Page::T3 { 1300.0 } else { 1160.0 }
    }

    /// 标题栏左边（页面名之后）：自主任务 / T3 / DSH / Muse 切换；停在 T3 时再加设备下拉。
    pub fn title_left(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let palette = self.palette;
        let compact = self.compact_title(window);
        let pages = self.enabled_pages();
        let mut row = div().flex().flex_row().items_center().gap(px(8.0));
        if pages.len() > 1 {
            let mut tabs = div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(2.0))
                .p(px(2.0))
                .rounded(px(8.0))
                .border_1()
                .border_color(color(palette.border))
                .bg(color(palette.surface_2));
            for page in pages {
                let selected = page == self.page;
                let glyph = match page { Page::Missions => "send", Page::T3 => "code", Page::Dsh => "terminal", Page::Muse => "sparkles" };
                let tint = if selected { palette.text } else { palette.text_2 };
                let item = div()
                    .id(("deck-page", page as usize))
                    .flex()
                    .items_center()
                    .justify_center()
                    .h(px(24.0))
                    .px(px(if compact { 7.0 } else { 10.0 }))
                    .gap(px(5.0))
                    .rounded(px(6.0))
                    .text_size(px(12.5))
                    .font_weight(if selected { FontWeight::MEDIUM } else { FontWeight::NORMAL })
                    .cursor_pointer()
                    .text_color(color(tint))
                    .when(selected, |item| item.bg(color(palette.surface)).border_1().border_color(color(palette.border)))
                    .when(!selected, |item| item.hover(|item| item.text_color(color(palette.text))))
                    .when(!compact, |item| item.child(ui::icon(glyph, 13.5, tint)))
                    .child(page.label(self.language))
                    .on_click(cx.listener(move |this, _, window, cx| this.switch_page(page, window, cx)));
                tabs = tabs.child(item);
            }
            row = row.child(tabs);
        }
        if self.page == Page::T3 {
            row = row.child(div().w(px(1.0)).h(px(20.0)).bg(color(palette.border))).child(self.device_picker(compact, cx));
        }
        row.into_any_element()
    }

    /// 标题栏右边（搜索框之前）：当前页面的操作，最后是终端会话面板开关（带等你回复的角标）。
    pub fn title_right(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let palette = self.palette;
        let compact = self.compact_title(window);
        let texts = self.texts();
        let mut actions = div().flex().flex_row().items_center().gap(px(4.0));
        let reload_tip = if self.page == Page::Muse { self.t3_texts().muse_reconnect } else { if self.language == Language::Zh { "刷新当前页面" } else { "Reload this page" } };
        if self.page == Page::T3 {
            let shortcut = texts.reference_title;
            actions = actions
                .child(
                    div()
                        .id("deck-t3-ref")
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(6.0))
                        .h(px(28.0))
                        .pl(px(9.0))
                        .pr(px(6.0))
                        .rounded(px(7.0))
                        .text_size(px(12.0))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(color(palette.text_2))
                        .cursor_pointer()
                        .hover(|button| button.bg(color(palette.hover)).text_color(color(palette.text)))
                        .child(texts.reference)
                        .when(!compact, |button| button.child(crate::topbar::kbd("⌘⇧2", palette)))
                        .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(shortcut).build(window, cx))
                        .on_click(cx.listener(|this, _, window, cx| this.open_reference_here(window, cx))),
                )
                .child(
                    ui::icon_button("deck-t3-settings", "plug", palette, false)
                        .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(texts.t3_settings).build(window, cx))
                        .on_click(cx.listener(|this, _, window, cx| this.open_settings(window, cx))),
                );
        } else if self.page == Page::Muse {
            let t3_texts = self.t3_texts();
            actions = actions.child(
                ui::icon_button("deck-muse-settings", "settings", palette, false)
                    .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(t3_texts.muse_settings).build(window, cx))
                    .on_click(cx.listener(|this, _, _, cx| this.part_command("muse", "muse-settings", cx))),
            );
        }
        actions = actions.child(
            ui::icon_button("deck-reload", "refresh", palette, false)
                .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(reload_tip).build(window, cx))
                .on_click(cx.listener(|this, _, window, cx| this.reload_page(window, cx))),
        );
        let waiting = self.waiting();
        let open = self.panel_open;
        let toggle = div()
            .id("deck-panel-toggle")
            .relative()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .h(px(30.0))
            .px(px(10.0))
            .ml(px(4.0))
            .rounded(px(7.0))
            .border_1()
            .border_color(color(if open { ui::alpha(palette.accent, 0x52) } else { palette.border }))
            .bg(color(if open { palette.accent_solid } else { palette.surface }))
            .text_size(px(12.0))
            .font_weight(FontWeight::MEDIUM)
            .text_color(color(if open { palette.on_accent } else { palette.text_2 }))
            .cursor_pointer()
            .hover(|button| button.border_color(color(palette.border_strong)))
            .child(ui::icon("terminal", 16.0, if open { palette.on_accent } else { palette.text_2 }))
            .when(!compact, |button| button.child(texts.terminal))
            .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(texts.terminal).build(window, cx))
            .when(waiting > 0, |button| {
                button.child(
                    div()
                        .min_w(px(18.0))
                        .h(px(18.0))
                        .px(px(5.0))
                        .rounded(px(9.0))
                        .bg(color(palette.warn_text))
                        .text_color(color(if palette.theme.is_dark() { palette.chrome } else { palette.surface }))
                        .text_size(px(11.0))
                        .font_weight(FontWeight::SEMIBOLD)
                        .line_height(px(18.0))
                        .flex()
                        .justify_center()
                        .child(if waiting > 9 { "9+".to_string() } else { waiting.to_string() }),
                )
            })
            .on_click(cx.listener(|this, _, _, cx| this.toggle_panel(cx)));
        actions.child(toggle).into_any_element()
    }

    /// 内容区没有页面时的提示（`.dsh-deck-state`）。
    fn state(&self, lines: Vec<(String, u32, f32)>, _cx: &mut Context<Self>) -> Div {
        let palette = self.palette;
        let mut column = div().flex_1().flex().flex_col().items_center().justify_center().px(px(16.0)).gap(px(12.0)).text_center().text_color(color(palette.text_2));
        for (text, tint, size) in lines {
            column = column.child(div().max_w(px(640.0)).text_size(px(size)).text_color(color(tint)).child(text));
        }
        column
    }

    fn content(&self, cx: &mut Context<Self>) -> Div {
        let palette = self.palette;
        let texts = self.texts();
        let view = div().flex_1().min_h_0().flex().flex_col();
        match self.page {
            Page::T3 => view.child(self.t3_body(cx)),
            Page::Dsh => {
                let body: AnyElement = match &self.dsh {
                    // DSH 页面和指挥台同色，加一圈边线把它和周围分开。
                    Pane::Ready { webview, .. } => div()
                        .flex_1()
                        .min_h_0()
                        .flex()
                        .flex_col()
                        .rounded(px(WEBVIEW_RADIUS as f32 + 1.0))
                        .border_1()
                        .border_color(color(palette.border))
                        .child(div().flex_1().min_h_0().child(webview.clone()))
                        .into_any_element(),
                    Pane::Failed(error) => self
                        .state(vec![(format!("{}{error}", texts.dsh_error), palette.danger, 13.0)], cx)
                        .child(
                            ui::button("deck-retry", texts.retry, Variant::Secondary, true, palette)
                                .on_click(cx.listener(|this, _, window, cx| this.load_dsh(true, window, cx))),
                        )
                        .into_any_element(),
                    _ => self
                        .state(
                            vec![
                                (texts.dsh_starting.to_string(), palette.text_2, 13.0),
                                (texts.dsh_starting_hint.to_string(), palette.text_3, 12.0),
                            ],
                            cx,
                        )
                        .into_any_element(),
                };
                view.child(body)
            }
            Page::Missions | Page::Muse => match self.parts.get(self.page.id()) {
                Some(webview) => view.child(div().flex_1().min_h_0().child(webview.clone())),
                None => view.child(self.state(vec![(texts.loading.to_string(), palette.text_3, 13.0)], cx)),
            },
        }
    }
}

impl EventEmitter<DeckEvent> for Deck {}

impl Render for Deck {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.filter_language != self.language {
            self.filter_language = self.language;
            let placeholder = self.texts().filter;
            self.filter.update(cx, |input, cx| input.set_placeholder(placeholder, window, cx));
        }
        let overlays: Vec<AnyElement> = [
            self.delete_dialog(window, cx).map(IntoElement::into_any_element),
            self.settings_dialog(window, cx).map(IntoElement::into_any_element),
            self.overview_dialog(window, cx).map(IntoElement::into_any_element),
            self.device_rename_dialog(window, cx).map(IntoElement::into_any_element),
            self.toast_view(window, cx).map(IntoElement::into_any_element),
            self.picker_view(window).map(IntoElement::into_any_element),
        ]
        .into_iter()
        .flatten()
        .collect();
        if self.screen_shown() {
            return self.screen(window, cx).track_focus(&self.focus).font_family(".SystemUIFont").children(overlays).into_any_element();
        }
        if self.terminal_window {
            // 最后一个标签关掉了，或会话都结束了：这个窗口没东西可显示。
            window.defer(cx, |window, _| window.remove_window());
            return div().into_any_element();
        }
        // 页面切换、设备、引用、终端开关都在外壳的标题栏里（`title_left`、`title_right`），这里只画内容。
        let main = div().flex_1().min_w_0().min_h_0().flex().flex_col().child(self.content(cx));
        div()
            .track_focus(&self.focus)
            .size_full()
            .flex()
            .flex_row()
            .bg(color(self.palette.bg))
            .child(main.p(px(6.0)))
            .when(self.panel_open, |row| row.child(self.panel(window, cx)))
            .children(overlays)
            .into_any_element()
    }
}

/// ⌘⇧2（网页 `isReferenceShortcut`）。macOS 上 gpui 把 Shift 并进键里，报成 `@`、shift 为 false。
pub(crate) fn is_reference_shortcut(event: &KeyDownEvent) -> bool {
    let m = &event.keystroke.modifiers;
    let key = event.keystroke.key.as_str();
    m.platform && !m.control && !m.alt && (key == "@" || (key == "2" && m.shift))
}

/// `/api/deck/t3` 的响应里取 T3 要加载的地址：有转发地址就用转发（换成转发的源，保留 T3 地址的路径）。
pub(super) fn t3_frame_url(body: &Value) -> Option<String> {
    if body.get("state")?.as_str()? != "ready" {
        return None;
    }
    let url = body.get("url")?.as_str()?;
    let Some(frame) = body.get("frameUrl").and_then(Value::as_str) else { return Some(url.to_string()) };
    let path = path_and_query(url);
    Some(format!("{}{}", origin(frame), if path.is_empty() { "/" } else { path }))
}

fn origin(url: &str) -> &str {
    let start = url.find("://").map(|at| at + 3).unwrap_or(0);
    match url[start..].find('/') {
        Some(at) => &url[..start + at],
        None => url,
    }
}

fn path_and_query(url: &str) -> &str {
    let base = origin(url);
    let rest = &url[base.len()..];
    rest.split('#').next().unwrap_or("")
}

/// 查询参数值的百分号编码（保留 RFC 3986 的非保留字符）。
pub(super) fn encode_query(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// 远端会话轮询失败时的退避间隔：10s → 20s → 40s → 60s，避免握手失败循环把中转限流打满。
fn remote_poll_backoff(failures: u32) -> Duration {
    if failures == 0 {
        return SESSIONS_POLL;
    }
    let shift = failures.min(4);
    let secs = SESSIONS_POLL.as_secs().saturating_mul(1_u64 << shift);
    Duration::from_secs(secs.min(REMOTE_POLL_MAX.as_secs()))
}

#[cfg(test)]
mod tests {
    use super::{Page, REMOTE_POLL_MAX, SESSIONS_POLL, encode_query, remote_poll_backoff, t3_frame_url};
    use serde_json::json;
    use std::time::Duration;

    #[test]
    fn t3_goes_through_the_forwarder() {
        let body = json!({"state": "ready", "url": "http://127.0.0.1:3773/", "frameUrl": "http://127.0.0.1:50123/t3/abc/"});
        assert_eq!(t3_frame_url(&body).as_deref(), Some("http://127.0.0.1:50123/"));
        let direct = json!({"state": "ready", "url": "http://127.0.0.1:3773/chat?x=1"});
        assert_eq!(t3_frame_url(&direct).as_deref(), Some("http://127.0.0.1:3773/chat?x=1"));
        assert_eq!(t3_frame_url(&json!({"state": "error", "reason": "down"})), None);
        assert_eq!(encode_query("http://a:1/?b=c"), "http%3A%2F%2Fa%3A1%2F%3Fb%3Dc");
    }

    #[test]
    fn pages_parse_like_the_web() {
        assert_eq!(Page::parse(None), Page::Missions);
        assert_eq!(Page::parse(Some("invalid")), Page::Missions);
        assert_eq!(Page::parse(Some("missions")), Page::Missions);
        assert_eq!(Page::parse(Some("dsh")), Page::Dsh);
        assert_eq!(Page::parse(Some("muse")), Page::Muse);
        assert_eq!(Page::parse(Some("t3")), Page::T3);
    }

    #[test]
    fn remote_poll_backs_off_after_failures() {
        assert_eq!(remote_poll_backoff(0), SESSIONS_POLL);
        assert_eq!(remote_poll_backoff(1), Duration::from_secs(10));
        assert_eq!(remote_poll_backoff(2), Duration::from_secs(20));
        assert_eq!(remote_poll_backoff(3), Duration::from_secs(40));
        assert_eq!(remote_poll_backoff(4), REMOTE_POLL_MAX);
        assert_eq!(remote_poll_backoff(10), REMOTE_POLL_MAX);
    }
}
