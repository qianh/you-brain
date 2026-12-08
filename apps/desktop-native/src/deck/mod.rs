//! 原生指挥台（对应 `apps/web/src/pages/dsh-deck.tsx`）：左边 T3 / DSH / Muse 切换，右边 tty7 会话面板，
//! 点会话打开盖满整个窗口的原生终端。T3、DSH 是外部页面，嵌在各自的 webview 里。
//!
//! 偏好（当前页面、面板开合、排序、分组展开和颜色、只看活跃、字号）和网页用同一批 ui-prefs 键，两边互通。

mod actions;
mod panel;
mod screen;
pub mod sessions;
pub mod tabs;
mod ui;

use std::collections::HashMap;
use std::time::Duration;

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
const DSH_POLL: Duration = Duration::from_secs(1);
const DSH_CHECK: Duration = Duration::from_secs(3);
const DEFAULT_T3_URL: &str = "http://127.0.0.1:3773/";

/// 和网页 `lib/prefs.ts`、`deck-view.ts`、`deck-tty7-*.ts` 里的键一致。
mod keys {
    pub const VIEW: &str = "you-brain.deck.view";
    pub const DSH_ENABLED: &str = "you-brain.deck.dsh-enabled";
    pub const MUSE_ENABLED: &str = "you-brain.deck.muse-enabled";
    pub const PANEL_OPEN: &str = "you-brain.deck.tty7-open";
    pub const T3_URL: &str = "you-brain.deck.t3-url";
    pub const ORDER: &str = "you-brain.deck.tty7-order";
    pub const ACTIVE_ONLY: &str = "you-brain.deck.tty7-active-only";
    pub const EXPANDED: &str = "you-brain.deck.tty7-expanded";
    pub const COLORS: &str = "you-brain.deck.tty7-group-colors";
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Page {
    T3,
    Dsh,
    Muse,
}

impl Page {
    fn id(self) -> &'static str {
        match self {
            Self::T3 => "t3",
            Self::Dsh => "dsh",
            Self::Muse => "muse",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::T3 => "T3",
            Self::Dsh => "DSH",
            Self::Muse => "Muse",
        }
    }

    /// 首次使用默认 T3；明确记着 dsh 或 muse 时回到上次停留页（网页 `initialDeckView`）。
    fn parse(value: Option<&str>) -> Self {
        match value {
            Some("dsh") => Self::Dsh,
            Some("muse") => Self::Muse,
            _ => Self::T3,
        }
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
    pub active_only: &'static str,
    pub empty: &'static str,
    pub other: &'static str,
    pub loading: &'static str,
    pub unavailable: &'static str,
    pub back: &'static str,
    pub reference: &'static str,
    pub t3_settings: &'static str,
    pub t3_connecting: &'static str,
    pub t3_failed: &'static str,
    pub t3_hint: &'static str,
    pub retry: &'static str,
    pub local: &'static str,
    pub dsh_starting: &'static str,
    pub dsh_starting_hint: &'static str,
    pub dsh_error: &'static str,
    pub muse_pending: &'static str,
    pub working: &'static str,
}

pub fn texts(language: Language) -> &'static Texts {
    const ZH: Texts = Texts {
        sessions: "终端会话",
        new: "新建",
        cancel: "取消",
        filter: "筛选会话",
        active_only: "只看活跃",
        empty: "没有会话",
        other: "其他",
        loading: "正在加载终端会话…",
        unavailable: "tty7 不可用：",
        back: "返回",
        reference: "@ 引用",
        t3_settings: "连接设置",
        t3_connecting: "正在连接 T3 Code…",
        t3_failed: "连不上 T3 Code。",
        t3_hint: "确认 T3 Code 已经启动，或在连接设置里改地址。",
        retry: "重试",
        local: "本机",
        dsh_starting: "正在启动 DSH…",
        dsh_starting_hint: "第一次启动要多等一会儿。",
        dsh_error: "DSH 打不开：",
        muse_pending: "Muse 下一步接入原生指挥台，现在请在网页版里用。",
        working: " 个会话运行中",
    };
    const EN: Texts = Texts {
        sessions: "Terminal sessions",
        new: "New",
        cancel: "Cancel",
        filter: "Filter sessions",
        active_only: "Active only",
        empty: "No sessions",
        other: "Other",
        loading: "Loading terminal sessions…",
        unavailable: "tty7 is unavailable: ",
        back: "Back",
        reference: "@ Reference",
        t3_settings: "Connection settings",
        t3_connecting: "Connecting to T3 Code…",
        t3_failed: "Could not reach T3 Code.",
        t3_hint: "Make sure T3 Code is running, or change the address in connection settings.",
        retry: "Retry",
        local: "This Mac",
        dsh_starting: "Starting DSH…",
        dsh_starting_hint: "The first start takes a little longer.",
        dsh_error: "DSH could not open: ",
        muse_pending: "Muse comes to the native deck next; use the web version for now.",
        working: " sessions working",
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
    fn client(&self) -> LoopbackClient {
        LoopbackClient::new(self.port, &self.token)
    }
}

pub struct Deck {
    endpoint: Endpoint,
    language: Language,
    palette: Palette,
    prefs: HashMap<String, String>,
    prefs_loaded: bool,
    page: Page,
    /// 指挥台是当前页面（不在别的菜单上）。
    visible: bool,
    panel_open: bool,
    view: Option<SessionsView>,
    error: Option<String>,
    order: Order,
    filter: Entity<InputState>,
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
    t3: Pane,
    dsh: Pane,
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
    pub fn new(endpoint: Endpoint, language: Language, palette: Palette, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let filter = cx.new(|cx| InputState::new(window, cx).placeholder(texts(language).filter));
        let subscription = cx.subscribe(&filter, |this, input, event: &InputEvent, cx| {
            if let InputEvent::Change = event {
                this.filter_text = input.read(cx).value().to_string();
                cx.notify();
            }
        });
        let mut deck = Self {
            endpoint,
            language,
            palette,
            prefs: HashMap::new(),
            prefs_loaded: false,
            page: Page::T3,
            visible: false,
            panel_open: true,
            view: None,
            error: None,
            order: Order::default(),
            filter,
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
            t3: Pane::Idle,
            dsh: Pane::Idle,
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
        deck
    }

    // ---- 外壳调用 ----

    pub fn set_visible(&mut self, visible: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.visible == visible {
            return;
        }
        self.visible = visible;
        if visible {
            self.reload_sessions(cx);
            self.ensure_page(window, cx);
        }
        self.sync_webviews(window, cx);
        self.sync_terminals(window, cx);
        cx.notify();
    }

    /// 整屏终端显示时，外壳不画自己的顶栏，让终端盖住整个窗口。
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

    /// 打开某个会话的整屏终端（深链、提醒点进来时用）。
    pub fn open_pane(&mut self, pane: u32, window: &mut Window, cx: &mut Context<Self>) {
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
                this.ensure_page(window, cx);
                this.sync_webviews(window, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn apply_prefs(&mut self, prefs: HashMap<String, String>) {
        self.prefs = prefs;
        self.prefs_loaded = true;
        self.page = Page::parse(self.pref(keys::VIEW));
        if !self.page_enabled(self.page) {
            self.page = Page::T3;
        }
        self.panel_open = self.pref(keys::PANEL_OPEN) != Some("0");
        self.active_only = self.pref(keys::ACTIVE_ONLY) != Some("0");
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
    }

    /// 设置里能关掉 DSH、Muse（记为 "0"）；T3 总是开着。
    fn page_enabled(&self, page: Page) -> bool {
        match page {
            Page::T3 => true,
            Page::Dsh => self.pref(keys::DSH_ENABLED) != Some("0"),
            Page::Muse => self.pref(keys::MUSE_ENABLED) != Some("0"),
        }
    }

    fn enabled_pages(&self) -> Vec<Page> {
        [Page::T3, Page::Dsh, Page::Muse].into_iter().filter(|page| self.page_enabled(*page)).collect()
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
                    if this.visible {
                        this.reload_sessions(cx);
                    }
                    let shown = if this.screen_shown() { this.tabs.active } else { None };
                    (terminal::extras::viewing_target(shown, window.is_window_active(), true), this.endpoint.clone())
                });
                let Ok((viewing, endpoint)) = state else { return };
                if viewing.is_some() || last.is_some() {
                    last = viewing;
                    let client = endpoint.client();
                    let _ = cx
                        .background_executor()
                        .spawn(async move { terminal::extras::report_viewing(&client, viewing, None) })
                        .await;
                }
            }
        })
        .detach();
    }

    /// 后发出的请求覆盖先发出的；旧响应不会把新数据冲掉。
    fn reload_sessions(&mut self, cx: &mut Context<Self>) {
        self.sequence += 1;
        let mine = self.sequence;
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move { client.get_json("/api/deck/tty7/sessions") });
        cx.spawn(async move |this, cx| {
            let result = read.await;
            let _ = this.update(cx, |this, cx| {
                if mine != this.sequence {
                    return;
                }
                match result {
                    Ok(body) => {
                        let view = sessions::parse_view(&body);
                        this.error = None;
                        this.apply_view(view, cx);
                    }
                    Err(error) => this.error = Some(format!("{error:?}")),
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
        for pane in keep {
            if !self.terminals.contains_key(&pane) {
                let terminal = self.build_terminal(pane, cx);
                self.terminals.insert(pane, terminal);
            }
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

    fn build_terminal(&mut self, pane: u32, cx: &mut Context<Self>) -> (Entity<TerminalView>, Subscription) {
        let tty7 = self.view.as_ref().and_then(|view| view.appearance.clone());
        let appearance = terminal::appearance::resolve(None, tty7.as_ref());
        let target = terminal::link::Target {
            port: self.endpoint.port,
            token: self.endpoint.token.clone(),
            pane,
            device_id: None,
        };
        let (font_override, language, danger) = (self.font_override, self.language, self.palette.danger);
        let terminal = cx.new(|cx| {
            let mut view = TerminalView::new(target, appearance, font_override, language, cx);
            view.set_danger(danger, cx);
            view
        });
        let subscription = cx.subscribe(&terminal, |this, source, event: &TerminalEvent, cx| match event {
            TerminalEvent::FontChanged(size) => {
                this.font_override = *size;
                for (terminal, _) in this.terminals.values() {
                    if terminal != &source {
                        terminal.update(cx, |terminal, cx| terminal.set_font_override(*size, cx));
                    }
                }
                cx.notify();
            }
            TerminalEvent::ReferenceKey => {}
        });
        (terminal, subscription)
    }

    fn close_tab(&mut self, pane: u32, window: &mut Window, cx: &mut Context<Self>) {
        self.tabs.close(pane);
        if self.tabs.active.is_none() {
            self.focus.focus(window, cx);
        }
        self.recent.retain(|item| *item != pane);
        if let Some(active) = self.tabs.active {
            tabs::touch_recent(&mut self.recent, active, tabs::MOUNTED_MAX);
        }
        self.sync_terminals(window, cx);
        self.sync_webviews(window, cx);
        cx.notify();
    }

    fn hide_screen(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.tabs.hide();
        self.menu_open = false;
        self.focus.focus(window, cx);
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
        self.ensure_page(window, cx);
        self.sync_webviews(window, cx);
        cx.notify();
    }

    fn toggle_panel(&mut self, cx: &mut Context<Self>) {
        self.panel_open = !self.panel_open;
        self.save_pref(keys::PANEL_OPEN, Some(if self.panel_open { "1" } else { "0" }.to_string()), cx);
        cx.notify();
    }

    /// 当前页面第一次显示时才加载（和网页一样懒加载）。
    fn ensure_page(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.visible || !self.prefs_loaded {
            return;
        }
        match self.page {
            Page::T3 if matches!(self.t3, Pane::Idle) => self.load_t3(window, cx),
            Page::Dsh if matches!(self.dsh, Pane::Idle) => self.load_dsh(true, window, cx),
            _ => {}
        }
    }

    fn t3_url(&self) -> String {
        self.pref(keys::T3_URL)
            .map(str::trim)
            .filter(|url| url.starts_with("http://") || url.starts_with("https://"))
            .unwrap_or(DEFAULT_T3_URL)
            .to_string()
    }

    /// 先问 daemon（`/api/deck/t3`）T3 起没起；起了就加载转发地址，转发里才有主题底色和 % 引用。
    fn load_t3(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.t3 = Pane::Checking;
        let url = self.t3_url();
        let client = self.endpoint.client();
        let path = format!("/api/deck/t3?url={}", encode_query(&url));
        let read = cx.background_executor().spawn(async move { client.get_json(&path) });
        cx.spawn_in(window, async move |this, cx| {
            let result = read.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.t3 = match result.ok().as_ref().and_then(t3_frame_url) {
                    Some(src) => match build_webview(&src, window, cx) {
                        Ok(webview) => Pane::Ready { url: src, webview },
                        Err(error) => Pane::Failed(error),
                    },
                    None => Pane::Failed(url),
                };
                this.sync_webviews(window, cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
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
        self.dsh = match build_webview(&url, window, cx) {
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
                if let Pane::Ready { webview, .. } = &self.t3 {
                    let _ = webview.read(cx).raw().reload();
                } else {
                    self.load_t3(window, cx);
                }
                self.reload_sessions(cx);
            }
            Page::Dsh => self.load_dsh(true, window, cx),
            Page::Muse => {}
        }
    }

    /// 只有正在显示的那个页面的 webview 露出来；整屏终端、别的菜单都要藏起来（原生视图会盖在 GPUI 画面上）。
    fn sync_webviews(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        let base = self.visible && !self.screen_shown() && self.pending_delete.is_none();
        for (page, pane) in [(Page::T3, &self.t3), (Page::Dsh, &self.dsh)] {
            if let Some(webview) = pane.webview() {
                let show = base && self.page == page;
                webview.update(cx, |webview, _| {
                    if webview.visible() != show {
                        if show { webview.show() } else { webview.hide() }
                    }
                });
            }
        }
    }

    pub(crate) fn texts(&self) -> &'static Texts {
        texts(self.language)
    }

    // ---- 画面 ----

    fn toolbar(&self, cx: &mut Context<Self>) -> Div {
        let palette = self.palette;
        let pages = self.enabled_pages();
        let left: AnyElement = if pages.len() > 1 {
            let mut tabs = div().flex().flex_row().items_center().gap(px(2.0)).p(px(2.0)).rounded(px(10.0)).bg(color(palette.surface_2));
            for page in pages {
                let selected = page == self.page;
                let mut item = div()
                    .id(("deck-page", page as usize))
                    .flex()
                    .items_center()
                    .justify_center()
                    .h(px(28.0))
                    .px(px(12.0))
                    .rounded(px(8.0))
                    .border_1()
                    .border_color(transparent_black())
                    .text_size(px(12.0))
                    .font_weight(FontWeight::MEDIUM)
                    .cursor_pointer()
                    .text_color(color(if selected { palette.text } else { palette.text_2 }))
                    .hover(|item| item.text_color(color(palette.text)))
                    .child(page.label())
                    .on_click(cx.listener(move |this, _, window, cx| this.switch_page(page, window, cx)));
                if selected {
                    item = if palette.raised {
                        item.bg(color(palette.surface)).border_color(color(palette.border)).shadow(vec![BoxShadow {
                            color: hsla(0.0, 0.0, 0.0, 0.06),
                            offset: point(px(0.0), px(1.0)),
                            blur_radius: px(2.0),
                            spread_radius: px(0.0),
                            inset: false,
                        }])
                    } else {
                        item.bg(color(palette.surface_3))
                    };
                }
                tabs = tabs.child(item);
            }
            tabs.into_any_element()
        } else {
            div().into_any_element()
        };
        let texts = self.texts();
        let mut actions = div().flex().flex_row().items_center().gap(px(8.0));
        if self.page == Page::T3 {
            actions = actions
                .child(ui::button_with_icon("deck-t3-settings", "settings", texts.t3_settings, Variant::Ghost, true, palette))
                .child(
                    ui::icon_button("deck-reload", "refresh", palette, false)
                        .on_click(cx.listener(|this, _, window, cx| this.reload_page(window, cx))),
                );
        } else if self.page == Page::Dsh {
            actions = actions.child(
                ui::icon_button("deck-reload", "refresh", palette, false)
                    .on_click(cx.listener(|this, _, window, cx| this.reload_page(window, cx))),
            );
        }
        let waiting = self.view.as_ref().map(|view| sessions::waiting_count(&view.sessions)).unwrap_or(0);
        let mut toggle = ui::icon_button("deck-panel-toggle", "terminal", palette, false)
            .relative()
            .on_click(cx.listener(|this, _, _, cx| this.toggle_panel(cx)));
        if !self.panel_open && waiting > 0 {
            toggle = toggle.child(
                div()
                    .absolute()
                    .top(px(-4.0))
                    .right(px(-4.0))
                    .min_w(px(16.0))
                    .h(px(16.0))
                    .px(px(4.0))
                    .rounded(px(8.0))
                    .bg(color(palette.warn))
                    .text_color(color(0xffffffff))
                    .text_size(px(11.0))
                    .line_height(px(16.0))
                    .flex()
                    .justify_center()
                    .child(if waiting > 9 { "9+".to_string() } else { waiting.to_string() }),
            );
        }
        div()
            .flex_none()
            .flex()
            .flex_row()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .min_h(px(32.0))
            .child(left)
            .child(actions.child(toggle))
    }

    /// 内容区没有页面时的提示（`.dsh-deck-state`）。
    fn state(&self, lines: Vec<(String, u32, f32)>, retry: Option<Page>, cx: &mut Context<Self>) -> Div {
        let palette = self.palette;
        let mut column = div().flex_1().flex().flex_col().items_center().justify_center().gap(px(12.0)).text_color(color(palette.text_2));
        for (text, tint, size) in lines {
            column = column.child(div().max_w(px(640.0)).text_size(px(size)).text_color(color(tint)).child(text));
        }
        if let Some(page) = retry {
            column = column.child(ui::button("deck-retry", self.texts().retry, Variant::Secondary, true, palette).on_click(
                cx.listener(move |this, _, window, cx| match page {
                    Page::T3 => this.load_t3(window, cx),
                    _ => this.load_dsh(true, window, cx),
                }),
            ));
        }
        column
    }

    fn content(&self, cx: &mut Context<Self>) -> Div {
        let palette = self.palette;
        let texts = self.texts();
        let view = div().flex_1().min_h_0().flex().flex_col();
        match self.page {
            Page::T3 => {
                let tab = div()
                    .id("deck-t3-local")
                    .flex_none()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(6.0))
                    .h(px(24.0))
                    .px(px(10.0))
                    .border_1()
                    .border_color(color(palette.accent))
                    .rounded(px(8.0))
                    .bg(color(palette.accent_soft))
                    .text_color(color(palette.accent))
                    .text_size(px(12.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(ui::icon("laptop", 14.0, palette.accent))
                    .child(texts.local);
                let bar = div()
                    .flex_none()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap(px(4.0))
                    .min_h(px(28.0))
                    .child(tab)
                    .child(ui::icon_button("deck-t3-add", "plus", palette, false));
                let body: AnyElement = match &self.t3 {
                    Pane::Ready { webview, .. } => div().flex_1().min_h_0().child(webview.clone()).into_any_element(),
                    Pane::Failed(url) => self
                        .state(
                            vec![
                                (texts.t3_failed.to_string(), palette.danger, 13.0),
                                (texts.t3_hint.to_string(), palette.text_3, 12.0),
                                (url.clone(), palette.text_3, 12.0),
                            ],
                            Some(Page::T3),
                            cx,
                        )
                        .into_any_element(),
                    _ => self.state(vec![(texts.t3_connecting.to_string(), palette.text_2, 13.0)], None, cx).into_any_element(),
                };
                view.gap(px(8.0)).child(bar).child(body)
            }
            Page::Dsh => {
                let body: AnyElement = match &self.dsh {
                    Pane::Ready { webview, .. } => div().flex_1().min_h_0().child(webview.clone()).into_any_element(),
                    Pane::Failed(error) => self
                        .state(vec![(format!("{}{error}", texts.dsh_error), palette.danger, 13.0)], Some(Page::Dsh), cx)
                        .into_any_element(),
                    _ => self
                        .state(
                            vec![
                                (texts.dsh_starting.to_string(), palette.text_2, 13.0),
                                (texts.dsh_starting_hint.to_string(), palette.text_3, 12.0),
                            ],
                            None,
                            cx,
                        )
                        .into_any_element(),
                };
                view.child(body)
            }
            Page::Muse => view.child(self.state(vec![(texts.muse_pending.to_string(), palette.text_3, 13.0)], None, cx)),
        }
    }
}

impl Render for Deck {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let dialog = self.delete_dialog(cx);
        if self.screen_shown() {
            return self.screen(window, cx).track_focus(&self.focus).relative().children(dialog).into_any_element();
        }
        let main = div()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(self.toolbar(cx))
            .child(self.content(cx));
        div()
            .track_focus(&self.focus)
            .size_full()
            .flex()
            .flex_row()
            .gap(px(12.0))
            // `.main-deck`：上 8、下 12、左右 20。
            .pt(px(8.0))
            .pb(px(12.0))
            .px(px(20.0))
            .child(main)
            .when(self.panel_open, |row| row.child(self.panel(window, cx)))
            .relative()
            .children(dialog)
            .into_any_element()
    }
}

/// 建一个装外部页面的 webview：新窗口链接交给系统浏览器。
fn build_webview(url: &str, window: &mut Window, cx: &mut App) -> Result<Entity<WebView>, String> {
    let builder = wry::WebViewBuilder::new()
        .with_url(url)
        .with_devtools(cfg!(debug_assertions))
        .with_new_window_req_handler(|url, _| {
            if url.starts_with("http://") || url.starts_with("https://") {
                if let Err(error) = std::process::Command::new("open").arg(&url).spawn() {
                    eprintln!("u-brain-native: 用浏览器打开链接失败：{error}");
                }
            }
            wry::NewWindowResponse::Deny
        });
    WebView::build(builder, window, cx).map(|webview| cx.new(|_| webview)).map_err(|error| format!("网页视图创建失败：{error}"))
}

/// `/api/deck/t3` 的响应里取 T3 要加载的地址：有转发地址就用转发（换成转发的源，保留 T3 地址的路径）。
fn t3_frame_url(body: &Value) -> Option<String> {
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
fn encode_query(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{Page, encode_query, t3_frame_url};
    use serde_json::json;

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
        assert_eq!(Page::parse(None), Page::T3);
        assert_eq!(Page::parse(Some("muse")), Page::Muse);
        assert_eq!(Page::parse(Some("t3")), Page::T3);
    }
}
