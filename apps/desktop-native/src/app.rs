//! 主窗口：原生顶栏（照网页顶栏原样画），下面一个 webview 承载还没迁成原生的页面。
//! 切换页面只在已加载的网页里切路由，不新建 webview、不整页重载。

use std::cell::RefCell;
use std::collections::HashSet;
use std::rc::Rc;
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use gpui_kit::prelude::*;
use gpui_kit::*;
use gpui_webview::WebView;
use serde_json::Value;
use you_brain_desktop_core::client::LoopbackClient;
use you_brain_desktop_core::daemon::DaemonEndpoint;
use you_brain_desktop_core::{dsh_cookie, local_path};
use you_brain_desktop_core::route::{normalize_app_path, spa_route_script};

use crate::daemon_link::LinkEvent;
use crate::deck::{rail, Deck, DeckEvent, Page};
use crate::drag::WindowDrag;
use crate::glass::wallpaper::{self, Wallpaper};
use crate::nav::{self, LastByTab};
use crate::theme::{self, GlassMode, Palette, ThemeChoice};
use crate::palette::items::Run;
use crate::palette::{CommandPalette, PaletteEvent};
use crate::topbar::{self, capsule, float::{Float, Floats}, popups, quota, Language};
use crate::settings::{self, Settings, SettingsEvent};
use crate::today::{Today, TodayEvent};
use crate::search::SearchPage;
use crate::status::{StatusEvent, StatusPage};
use crate::topics::{Topics, TopicsEvent};
use crate::todos::{Todos, TodosEvent};
use crate::web::{self, bridge};

actions!(u_brain_native, [OpenPalette, Refresh, OpenSettings, CycleTheme, OpenTab1, OpenTab2, OpenTab3, OpenTab4, OpenTab5, OpenTab6, OpenTab7]);

/// 顶栏快捷键，和网页一样（`lib/shortcuts.ts`）；焦点在网页里时由网页转过来（见 `Shortcut`）。
pub fn key_bindings() -> Vec<KeyBinding> {
    vec![
        KeyBinding::new("cmd-k", OpenPalette, None),
        KeyBinding::new("cmd-r", Refresh, None),
        KeyBinding::new("cmd-,", OpenSettings, None),
        KeyBinding::new("cmd-shift-t", CycleTheme, None),
        KeyBinding::new("cmd-1", OpenTab1, None),
        KeyBinding::new("cmd-2", OpenTab2, None),
        KeyBinding::new("cmd-3", OpenTab3, None),
        KeyBinding::new("cmd-4", OpenTab4, None),
        KeyBinding::new("cmd-5", OpenTab5, None),
        KeyBinding::new("cmd-6", OpenTab6, None),
        KeyBinding::new("cmd-7", OpenTab7, None),
    ]
}

/// 界面轮询后台通道的间隔：daemon 状态、网页发来的消息。
const POLL: Duration = Duration::from_millis(100);
/// 状态胶囊多久重读一次 `/api/status`。
const STATUS_POLL: Duration = Duration::from_secs(5);
/// 用量、界面偏好（主题、用量勾选）、语言多久重读一次；用量还没读到时 4 秒一次（同网页 `useQuota`）。
const FULL_POLL: Duration = Duration::from_secs(30);
const FULL_POLL_UNTIL_QUOTA: Duration = Duration::from_secs(4);
/// 按下后移动超过这么多才算拖窗口，免得手抖把点击吞掉。

/// 网页发给外壳的消息：路由变化（导航高亮跟着走）、指挥台选中的设备（TODO 分段显示设备名）。
const PAGE_REPORT_SCRIPT: &str = r#"
(() => {
  if (window.top !== window) return;
  window.__youBrainDeckRail = true;
  const report = () => {
    try {
      window.ipc.postMessage(JSON.stringify({ type: "route", path: location.pathname + location.search + location.hash }));
    } catch {}
  };
  for (const name of ["pushState", "replaceState"]) {
    const original = history[name];
    history[name] = function (...args) {
      const result = original.apply(this, args);
      report();
      return result;
    };
  }
  // 顶栏下边线跟着网页滚动（网页顶栏 `window.scrollY > 4`）。
  let scrolled;
  const reportScroll = () => {
    const next = window.scrollY > 4;
    if (next === scrolled) return;
    scrolled = next;
    try {
      window.ipc.postMessage(JSON.stringify({ type: "scrolled", value: next }));
    } catch {}
  };
  addEventListener("scroll", reportScroll, { passive: true });
  addEventListener("DOMContentLoaded", reportScroll);
  // WebView 重载会重放创建时的注入脚本，此时系统透明度可能已经变了。
  addEventListener("DOMContentLoaded", () => {
    try {
      window.ipc.postMessage(JSON.stringify({ type: "glass-ready", value: window.__UB_NATIVE_GLASS__ }));
    } catch {}
  });
  addEventListener("popstate", report);
  addEventListener("hashchange", report);
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", report);
  else report();
})();
"#;

/// 退出前让网页把没写回的编辑写完，写完调 `quit_now`（同 Tauri 壳）。
const FLUSH_SCRIPT: &str = "(async()=>{try{if(window.__youBrainBeforeQuit)await window.__youBrainBeforeQuit();}catch(e){}finally{window.__TAURI__?.core?.invoke('quit_now');}})()";
/// 网页迟迟写不完也最多等这么久（同 Tauri 壳）。
const QUIT_FLUSH_LIMIT: Duration = Duration::from_secs(20);

/// 让网页重读它的数据（网页顶栏刷新按钮做的事）。
const REFRESH_SCRIPT: &str = r#"window.dispatchEvent(new Event("you-brain-refresh"));"#;

enum Link {
    Connecting,
    Starting,
    Connected,
    Problem(String),
}

#[derive(Debug, PartialEq)]
enum PageMessage {
    Route(String),
    /// 网页内容滚下去了没有。
    Scrolled(bool),
    GlassMode(GlassMode),
    GlassReady(bool),
    Wallpaper(wallpaper::Mode),
    /// 网页的当前设备（id、显示名）；都为 None 是本机。
    Device { id: Option<String>, name: Option<String> },
    /// 焦点在网页里时按的顶栏快捷键，网页转给外壳处理。
    Shortcut(Shortcut),
    /// 网页调用桌面壳命令（`window.__TAURI__.core.invoke`）。
    Invoke(bridge::Invoke),
    /// 指挥台改由网页画（true）或原生画（false）：设置里切换，或启动时读到的偏好。
    DeckRenderer(bool),
    DeckRailFocus(Option<Page>),
    DeckActive(Page),
    DeckViewEnabled { key: String, enabled: bool },
    /// TODO 页改由原生画（true）或网页画（false）。
    TodosRenderer(bool),
    /// 设置页的已做好的分区改由原生画（true）或网页画（false）。
    SettingsRenderer(bool),
    /// 今日页改由原生画（true）或网页画（false）。
    TodayRenderer(bool),
    /// 话题页改由原生画（true）或网页画（false）。
    TopicsRenderer(bool),
    StatusRenderer(bool),
    SearchRenderer(bool),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditCommand {
    Undo,
    Redo,
}

/// 顶栏快捷键（网页 `lib/shortcuts.ts` 的 ⌘K、⌘1–3、⌘,、⌘R）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shortcut {
    Palette,
    Tab(usize),
    Settings,
    Refresh,
    /// ⌘⇧T：按顺序轮换主题。
    CycleTheme,
}

/// 一次后台读取的结果；`None` 表示这次没读或没读到，保留原值。
#[derive(Default)]
struct Fetched {
    status: Option<Value>,
    proxy: Option<Value>,
    quota: Option<Value>,
    prefs: Option<Value>,
    config: Option<Value>,
}

pub struct Shell {
    endpoint: Option<DaemonEndpoint>,
    link: Link,
    /// 当前页面（站内路径）；网页里跳转后由路由上报更新。
    path: String,
    last_by_tab: LastByTab,
    webview: Option<Entity<WebView>>,
    messages: Receiver<PageMessage>,
    message_sender: mpsc::Sender<PageMessage>,
    theme_choice: ThemeChoice,
    rail_expanded: Option<bool>,
    // 首次读到偏好之前保持窗口透明，避免给液态模式闪一帧系统模糊。
    glass_mode: Option<GlassMode>,
    window_blurred: bool,
    glass_changed: Option<Instant>,
    transparency: bool,
    pub(crate) rail: topbar::Rail,
    pub(crate) deck_rail: rail::State,
    system_dark: bool,
    language: Language,
    /// 最后一次读到的 `/api/status`；读到过以后就不再算"未连接"（同网页）。
    status: Option<Value>,
    /// 最后一次读到的 `/api/proxy/status`（顶栏网络与代理快捷状态胶囊）。
    proxy: Option<Value>,
    quota: Option<Value>,
    quota_pref: Option<String>,
    quota_cards: Vec<quota::Card>,
    /// 顶栏浮层（用量明细、按钮提示）。
    pub(crate) floats: Floats,
    page_scrolled: bool,
    device: Option<String>,
    /// 指挥台由网页画（设置里的兜底开关 `you-brain.deck.renderer`）。
    deck_web: bool,
    /// 主网页建好后第一次报设备时，以原生指挥台的为准推给它（网页按自己的本地存储起步）。
    web_device_synced: bool,
    refreshing: bool,
    /// 在顶栏空白处按下的位置，移动够远就开始拖窗口。
    drag: WindowDrag,
    problem: Option<String>,
    /// 网页还没建好、或焦点不在网页里时，快捷键落在这里。
    focus: FocusHandle,
    command_palette: Entity<CommandPalette>,
    palette_open: bool,
    /// 当前网页的源。只收这个源发来的消息，嵌在里面的 T3、dsh 等 iframe 发来的不算。
    page_origin: Rc<RefCell<Option<String>>>,
    quitting: bool,
    /// 原生指挥台：连上 daemon 后建好，路由在 `/deck` 时显示；主网页只承载别的页面，用到时才建。
    deck: Option<Entity<Deck>>,
    /// 远程桌面的独立窗口。
    windows: crate::deck::windows::Windows,
    /// 原生 TODO 页：和原生指挥台同时建好，路由在 `/todos` 且设置里选了原生时显示。
    todos: Option<Entity<Todos>>,
    todos_native: bool,
    /// 原生设置页：路由在已做好的分区且设置里选了原生时显示，其余分区仍由网页画。
    settings: Option<Entity<Settings>>,
    settings_native: bool,
    /// 原生今日页：路由在 `/today` 且设置里选了原生时显示。
    today: Option<Entity<Today>>,
    today_native: bool,
    /// 原生话题页：路由在 `/topics`、`/topics/history` 且设置里选了原生时显示。
    topics: Option<Entity<Topics>>,
    topics_native: bool,
    /// 原生状态页：路由在 `/status` 且设置里选了原生时显示。
    status_page: Option<Entity<StatusPage>>,
    status_native: bool,
    /// 原生搜索页：路由在 `/search` 且设置里选了原生时显示。
    search_page: Option<Entity<SearchPage>>,
    search_native: bool,
}


impl Shell {
    pub fn new(window: &mut Window, cx: &mut Context<Self>, link: Receiver<LinkEvent>, initial: Option<String>) -> Self {
        let (message_sender, messages) = mpsc::channel();
        let focus = cx.focus_handle();
        // 点红灯只是收起主窗口（同 Tauri 壳）：App 留在菜单栏，点托盘或 Dock 图标再打开。
        window.on_window_should_close(cx, |window, _| {
            crate::mac::hide(window);
            false
        });
        focus.focus(window, cx);
        let colors = theme::palette(theme::resolve(ThemeChoice::System, is_dark(window.appearance())));
        let resolved = theme::resolve(ThemeChoice::System, is_dark(window.appearance()));
        cx.set_global(crate::popup::Appearance(colors));
        let command_palette = cx.new(|cx| CommandPalette::new(colors, resolved, window, cx));
        cx.subscribe_in(&command_palette, window, |this, _, event: &PaletteEvent, window, cx| match event {
            PaletteEvent::Dismiss => this.close_palette(window, cx),
            PaletteEvent::Run(run) => {
                this.close_palette(window, cx);
                this.run_palette(run.clone(), window, cx);
            }
        })
        .detach();
        cx.observe_global::<Wallpaper>(|this, cx| {
            this.sync_wallpaper(cx);
            cx.notify();
        }).detach();
        cx.observe_window_appearance(window, |this, window, cx| {
            this.system_dark = is_dark(window.appearance());
            this.sync_palette_colors(cx);
            cx.notify();
        })
        .detach();
        cx.observe_window_activation(window, |this, window, cx| {
            if window.is_window_active() {
                this.reload(true, cx).detach();
            } else {
                this.floats.close();
                this.deck_rail.dismiss();
                this.rail.reset_hover();
                cx.notify();
            }
        })
        .detach();
        cx.spawn_in(window, async move |this, cx| {
            let (mut since_status, mut since_full) = (Duration::ZERO, Duration::ZERO);
            loop {
                cx.background_executor().timer(POLL).await;
                since_status += POLL;
                since_full += POLL;
                let mut events = Vec::new();
                loop {
                    match link.try_recv() {
                        Ok(event) => events.push(event),
                        Err(TryRecvError::Empty) => break,
                        Err(TryRecvError::Disconnected) => return,
                    }
                }
                let alive = this.update_in(cx, |this, window, cx| {
                    for event in events {
                        this.on_link(event, window, cx);
                    }
                    this.drain_messages(window, cx);
                    let transparency = crate::glass::enabled();
                    if transparency != this.transparency {
                        this.transparency = transparency;
                        this.run_script(&page_event("you-brain:transparency", &Value::Bool(transparency)), cx);
                        this.sync_palette_colors(cx);
                        cx.notify();
                    }
                    let full_every = if this.quota_loaded() { FULL_POLL } else { FULL_POLL_UNTIL_QUOTA };
                    if since_full >= full_every {
                        since_full = Duration::ZERO;
                        since_status = Duration::ZERO;
                        this.reload(true, cx).detach();
                    } else if since_status >= STATUS_POLL {
                        since_status = Duration::ZERO;
                        this.reload(false, cx).detach();
                    }
                });
                if alive.is_err() {
                    return;
                }
            }
        })
        .detach();
        Self {
            endpoint: None,
            link: Link::Connecting,
            path: initial.unwrap_or_else(|| nav::HOME.to_string()),
            last_by_tab: LastByTab::default(),
            webview: None,
            messages,
            message_sender,
            theme_choice: ThemeChoice::System,
            rail_expanded: None,
            glass_mode: None,
            window_blurred: false,
            glass_changed: None,
            transparency: crate::glass::enabled(),
            rail: topbar::Rail::default(),
            deck_rail: rail::State::default(),
            system_dark: is_dark(window.appearance()),
            language: Language::Zh,
            status: None,
            proxy: None,
            quota: None,
            quota_pref: None,
            quota_cards: Vec::new(),
            floats: Floats::default(),
            page_scrolled: false,
            device: None,
            web_device_synced: false,
            deck_web: false,
            refreshing: false,
            drag: WindowDrag::default(),
            problem: None,
            focus,
            command_palette,
            palette_open: false,
            page_origin: Rc::new(RefCell::new(None)),
            quitting: false,
            deck: None,
            windows: Default::default(),
            todos: None,
            todos_native: dev_todos(),
            settings: None,
            settings_native: dev_settings(),
            today: None,
            today_native: dev_today(),
            topics: None,
            topics_native: dev_topics(),
            status_page: None,
            status_native: dev_status(),
            search_page: None,
            search_native: dev_search(),
        }
    }

    fn on_link(&mut self, event: LinkEvent, window: &mut Window, cx: &mut Context<Self>) {
        // 状态变化很少，打到 stderr 方便排查（不含令牌）。
        match &event {
            LinkEvent::Connected(endpoint) => eprintln!("u-brain-native: 已连接 daemon，端口 {}", endpoint.port),
            LinkEvent::Starting => eprintln!("u-brain-native: 正在启动 daemon"),
            LinkEvent::Problem(message) => eprintln!("u-brain-native: {message}"),
        }
        match event {
            LinkEvent::Connected(endpoint) => {
                let moved = self.endpoint.as_ref().is_none_or(|old| old.port != endpoint.port);
                self.endpoint = Some(endpoint);
                self.link = Link::Connected;
                if moved {
                    self.build_deck(window, cx);
                    self.build_todos(window, cx);
                    self.build_settings(window, cx);
                    self.build_today(window, cx);
                    self.build_topics(window, cx);
                    self.build_status(window, cx);
                    self.build_search(window, cx);
                    if (nav::is_deck(&self.path) && !self.deck_web) || (nav::is_todos(&self.path) && self.todos_native) || (nav::is_today(&self.path) && self.today_native) || (nav::is_topics(&self.path) && self.topics_native) || (nav::is_status(&self.path) && self.status_native) || (nav::is_search(&self.path) && self.search_native) || self.native_settings_route(&self.path) || self.webview.is_some() {
                        // 主网页已建过（daemon 换了端口）时要换到新地址。
                        if self.webview.is_some() {
                            self.load_page(window, cx);
                        }
                    } else {
                        self.load_page(window, cx);
                    }
                    self.show_route(window, cx);
                    self.reload(true, cx).detach();
                }
            }
            LinkEvent::Starting => self.link = Link::Starting,
            LinkEvent::Problem(message) => self.link = Link::Problem(message),
        }
        cx.notify();
    }

    /// 当前连着的 daemon（托盘、提醒跟着它走）。
    pub fn endpoint(&self) -> Option<DaemonEndpoint> {
        self.endpoint.clone()
    }

    /// 第一次连上时建 webview；daemon 换了端口（重启过）时整页换到新地址。
    fn load_page(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(endpoint) = &self.endpoint else { return };
        let origin = dev_web_origin().unwrap_or_else(|| format!("http://127.0.0.1:{}", endpoint.port));
        let url = nav::page_url(&origin, &self.path);
        *self.page_origin.borrow_mut() = bridge::origin(&url).map(str::to_string);
        if let Some(webview) = &self.webview {
            webview.update(cx, |webview, _| webview.load_url(&url));
            return;
        }
        let sender = self.message_sender.clone();
        let page_origin = self.page_origin.clone();
        let glass = self.transparency;
        let wallpaper = cx.global::<Wallpaper>().mode.key();
        let builder = wry::WebViewBuilder::new()
            .with_url(url)
            .with_transparent(true)
            .with_devtools(cfg!(debug_assertions))
            .with_initialization_script_for_main_only(
                format!("window.__UB_NATIVE_GLASS__ = {glass}; window.__UB_WALLPAPER__ = '{wallpaper}';"), true,
            )
            .with_initialization_script_for_main_only(PAGE_REPORT_SCRIPT, true)
            .with_initialization_script_for_main_only(web::SHIM, true)
            .with_ipc_handler(move |request| {
                // 只认当前网页本身发来的消息：同一个源，且是本机回环。
                let uri = request.uri().to_string();
                let from_page = bridge::origin(&uri).is_some_and(|origin| {
                    origin.starts_with("http://127.0.0.1:") && page_origin.borrow().as_deref() == Some(origin)
                });
                if !from_page {
                    return;
                }
                if let Some(message) = page_message(request.body()) {
                    let _ = sender.send(message);
                }
            })
            // target=_blank、window.open（含嵌入的 T3）：http/https 交给系统浏览器，App 里不开新窗口。
            .with_new_window_req_handler(|url, _| {
                if bridge::is_browser_link(&url) {
                    if let Err(error) = std::process::Command::new("open").arg(&url).spawn() {
                        eprintln!("u-brain-native: 用浏览器打开链接失败：{error}");
                    }
                }
                wry::NewWindowResponse::Deny
            });
        match WebView::build(builder, window, cx) {
            Ok(webview) => {
                let webview = cx.new(|_| webview);
                webview.focus_handle(cx).focus(window, cx);
                self.webview = Some(webview);
                self.web_device_synced = false;
            }
            Err(error) => self.problem = Some(format!("网页视图创建失败：{error}")),
        }
    }

    fn drain_messages(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let mut changed = false;
        while let Ok(message) = self.messages.try_recv() {
            match message {
                PageMessage::Route(path) => {
                    if path != self.path {
                        eprintln!("u-brain-native: 网页路由 {path}");
                        changed = true;
                    }
                    // 网页里点到指挥台（快捷栏、提醒深链、TODO「在 T3 中打开」）：换成原生指挥台，
                    // 地址里的 pane、t3Thread、view 交给它，记下的地址去掉参数（免得下次切回来又执行一遍）。
                    if let Some(deck) = self.native_deck().filter(|_| nav::is_deck(&path)).cloned() {
                        let to_deck = !nav::is_deck(&self.path);
                        self.path = nav::HOME.to_string();
                        self.last_by_tab.remember(nav::HOME);
                        if path.contains('?') {
                            deck.update(cx, |deck, cx| deck.open_link(&path, window, cx));
                        }
                        if to_deck {
                            self.show_route(window, cx);
                        }
                        continue;
                    }
                    if self.native_todos().is_some() && nav::is_todos(&path) || self.native_today().is_some() && nav::is_today(&path) || self.native_topics().is_some() && nav::is_topics(&path) || self.native_status().is_some() && nav::is_status(&path) || self.native_search().is_some() && nav::is_search(&path) || self.native_settings_route(&path) {
                        self.path = path.clone();
                        self.last_by_tab.remember(&path);
                        self.show_route(window, cx);
                        changed = true;
                        continue;
                    }
                    let was_panel = self.settings_web_panel();
                    self.last_by_tab.remember(&path);
                    self.path = path;
                    // 也覆盖网页内部跳转和首次加载。文档重建后需要重新标记正文模式。
                    if was_panel || self.settings_web_panel() {
                        self.sync_settings(cx);
                        changed = true;
                    }
                }
                PageMessage::Scrolled(scrolled) => {
                    changed |= self.page_scrolled != scrolled;
                    self.page_scrolled = scrolled;
                }
                PageMessage::GlassMode(mode) => self.select_glass(mode, cx),
                PageMessage::Wallpaper(mode) => wallpaper::choose(mode, self.language, window, cx),
                PageMessage::GlassReady(initial) => {
                    self.sync_wallpaper(cx);
                    if initial != self.transparency {
                        self.run_script(&page_event("you-brain:transparency", &Value::Bool(self.transparency)), cx);
                    }
                }
                PageMessage::DeckRenderer(web) => self.set_deck_web(web, window, cx),
                PageMessage::DeckRailFocus(page) => {
                    if !self.palette_open && self.webview.as_ref().is_some_and(|view| view.read(cx).visible()) {
                        self.deck_rail.web_focus = page;
                        changed = true;
                    }
                }
                PageMessage::DeckActive(page) => {
                    self.deck_rail.web_current = Some(page);
                    changed = true;
                }
                PageMessage::DeckViewEnabled { key, enabled } => {
                    if let Some(deck) = &self.deck {
                        deck.update(cx, |deck, cx| deck.update_view_pref(&key, if enabled { "1" } else { "0" }, window, cx));
                    }
                }
                PageMessage::TodosRenderer(native) => self.set_todos_native(native, window, cx),
                PageMessage::SettingsRenderer(native) => self.set_settings_native(native, window, cx),
                PageMessage::TodayRenderer(native) => self.set_today_native(native, window, cx),
                PageMessage::TopicsRenderer(native) => self.set_topics_native(native, window, cx),
                PageMessage::StatusRenderer(native) => self.set_status_native(native, window, cx),
                PageMessage::SearchRenderer(native) => self.set_search_native(native, window, cx),
                PageMessage::Device { id, name } => {
                    let deck_device = self.deck.as_ref().and_then(|deck| deck.read(cx).current_device());
                    if !self.web_device_synced && deck_device.is_some() {
                        // 网页刚起来，按它自己记的设备起步；以指挥台的为准推回去。
                        self.web_device_synced = true;
                        if let Some((deck_id, _)) = deck_device.filter(|(deck_id, _)| *deck_id != id) {
                            self.run_script(&page_event("you-brain:select-device", &serde_json::json!(deck_id)), cx);
                            continue;
                        }
                    } else if let Some(deck) = &self.deck {
                        // TODO 页里换了设备：指挥台跟着换。
                        deck.update(cx, |deck, cx| deck.follow_device(id.clone(), window, cx));
                    }
                    if let Some(todos) = &self.todos {
                        todos.update(cx, |todos, cx| todos.follow_device(id.clone(), cx));
                    }
                    if name != self.device {
                        eprintln!("u-brain-native: 当前设备 {}", name.as_deref().unwrap_or("本机"));
                        changed = true;
                    }
                    self.device = name;
                }
                PageMessage::Shortcut(shortcut) => {
                    eprintln!("u-brain-native: 快捷键 {shortcut:?}（网页转来）");
                    self.shortcut(shortcut, window, cx);
                }
                PageMessage::Invoke(invoke) => self.invoke(invoke, window, cx),
            }
        }
        if changed {
            cx.notify();
        }
    }

    fn sync_wallpaper(&self, cx: &mut Context<Self>) {
        let mode = cx.global::<Wallpaper>().mode.key();
        self.run_script(&page_event("you-brain:wallpaper", &Value::from(mode)), cx);
    }

    fn run_script(&self, script: &str, cx: &mut Context<Self>) {
        if let Some(webview) = &self.webview {
            webview.update(cx, |webview, _| {
                let _ = webview.raw().evaluate_script(script);
            });
        }
    }

    /// 在已加载的网页里切路由；还没连上 daemon 时先记下，连上后直接打开它。
    pub fn navigate(&mut self, path: &str, window: &mut Window, cx: &mut Context<Self>) {
        // 设置页有没保存的改动：先问要不要放弃（确认后设置页会再发一次导航）。
        if let Some(settings) = self.settings.clone() {
            let from = self.path.clone();
            if settings.update(cx, |settings, cx| settings.guard_leave(&from, path, cx)) {
                return;
            }
        }
        if let Some(deck) = self.native_deck().filter(|_| nav::is_deck(path)).cloned() {
            self.path = nav::HOME.to_string();
            self.last_by_tab.remember(nav::HOME);
            if path.contains('?') {
                deck.update(cx, |deck, cx| deck.open_link(path, window, cx));
            }
            self.show_route(window, cx);
            cx.notify();
            return;
        }
        if self.native_todos().is_some() && nav::is_todos(path) || self.native_today().is_some() && nav::is_today(path) || self.native_topics().is_some() && nav::is_topics(path) || self.native_status().is_some() && nav::is_status(path) || self.native_search().is_some() && nav::is_search(path) || self.native_settings_route(path) {
            self.path = path.to_string();
            self.last_by_tab.remember(path);
            self.show_route(window, cx);
            cx.notify();
            return;
        }
        self.path = path.to_string();
        self.last_by_tab.remember(path);
        if self.webview.is_none() && self.endpoint.is_some() {
            self.load_page(window, cx);
        } else {
            self.run_script(&spa_route_script(path), cx);
        }
        self.show_route(window, cx);
        cx.notify();
    }

    /// 原生指挥台（设置里选了网页时为 None，指挥台交给网页）。
    fn native_deck(&self) -> Option<&Entity<Deck>> {
        self.deck.as_ref().filter(|_| !self.deck_web)
    }

    /// 原生 TODO 页（设置里没选原生时为 None，TODO 交给网页）。
    fn native_todos(&self) -> Option<&Entity<Todos>> {
        self.todos.as_ref().filter(|_| self.todos_native)
    }

    /// 原生今日页（设置里没选原生时为 None）。
    fn native_today(&self) -> Option<&Entity<Today>> {
        self.today.as_ref().filter(|_| self.today_native)
    }

    /// 原生话题页（设置里没选原生时为 None）。
    fn native_topics(&self) -> Option<&Entity<Topics>> {
        self.topics.as_ref().filter(|_| self.topics_native)
    }

    /// 原生状态页（设置里没选原生时为 None）。
    fn native_status(&self) -> Option<&Entity<StatusPage>> {
        self.status_page.as_ref().filter(|_| self.status_native)
    }

    /// 原生搜索页（设置里没选原生时为 None）。
    fn native_search(&self) -> Option<&Entity<SearchPage>> {
        self.search_page.as_ref().filter(|_| self.search_native)
    }

    /// 原生设置页（设置里没选原生时为 None）。
    fn native_settings(&self) -> Option<&Entity<Settings>> {
        self.settings.as_ref().filter(|_| self.settings_native)
    }

    /// 这个地址是不是由原生设置页画：设置页里已做成原生的分区。
    fn native_settings_route(&self, path: &str) -> bool {
        self.native_settings().is_some() && settings::logic::section_of(path).is_some_and(settings::logic::is_native)
    }

    fn settings_web_panel(&self) -> bool {
        self.native_settings().is_some() && self.webview.is_some()
            && settings::logic::section_of(&self.path).is_some_and(settings::logic::is_web_panel)
    }

    fn sync_settings(&self, cx: &mut Context<Self>) {
        let Some(settings) = &self.settings else { return };
        let native = self.native_settings_route(&self.path);
        let panel = self.settings_web_panel();
        if panel || settings.read(cx).web_panel.is_some() {
            self.run_script(if panel {
                "document.documentElement?.classList.add('native-settings-panel')"
            } else {
                "document.documentElement?.classList.remove('native-settings-panel')"
            }, cx);
        }
        settings.update(cx, |settings, cx| {
            if let Some(section) = settings::logic::section_of(&self.path).filter(|_| native || panel) {
                settings.set_section(section, cx);
            }
            settings.set_web_panel(self.webview.clone().filter(|_| panel), cx);
            settings.set_visible(native, cx);
        });
    }

    /// 兜底开关：设置页（已做好的分区）换成原生的或换回网页的。
    fn set_settings_native(&mut self, native: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.settings_native == native {
            return;
        }
        eprintln!("u-brain-native: 设置页改由{}画", if native { "原生" } else { "网页" });
        self.settings_native = native;
        if !native && settings::logic::section_of(&self.path).is_some_and(settings::logic::is_native) {
            if self.webview.is_none() {
                self.load_page(window, cx);
            } else {
                self.run_script(&spa_route_script(&self.path), cx);
            }
        }
        self.show_route(window, cx);
        cx.notify();
    }

    /// 兜底开关：今日页换成原生的或换回网页的。
    fn set_today_native(&mut self, native: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.today_native == native {
            return;
        }
        eprintln!("u-brain-native: 今日页改由{}画", if native { "原生" } else { "网页" });
        self.today_native = native;
        if !native && nav::is_today(&self.path) {
            if self.webview.is_none() {
                self.load_page(window, cx);
            } else {
                self.run_script(&spa_route_script(&self.path), cx);
            }
        }
        self.show_route(window, cx);
        cx.notify();
    }

    /// 兜底开关：话题页换成原生的或换回网页的。
    fn set_topics_native(&mut self, native: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.topics_native == native {
            return;
        }
        eprintln!("u-brain-native: 话题页改由{}画", if native { "原生" } else { "网页" });
        self.topics_native = native;
        if !native && nav::is_topics(&self.path) {
            if self.webview.is_none() {
                self.load_page(window, cx);
            } else {
                self.run_script(&spa_route_script(&self.path), cx);
            }
        }
        self.show_route(window, cx);
        cx.notify();
    }

    /// 兜底开关：状态页换成原生的或换回网页的。
    fn set_status_native(&mut self, native: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.status_native == native {
            return;
        }
        eprintln!("u-brain-native: 状态页改由{}画", if native { "原生" } else { "网页" });
        self.status_native = native;
        if !native && nav::is_status(&self.path) {
            if self.webview.is_none() {
                self.load_page(window, cx);
            } else {
                self.run_script(&spa_route_script(&self.path), cx);
            }
        }
        self.show_route(window, cx);
        cx.notify();
    }

    /// 兜底开关：搜索页换成原生的或换回网页的。
    fn set_search_native(&mut self, native: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.search_native == native {
            return;
        }
        eprintln!("u-brain-native: 搜索页改由{}画", if native { "原生" } else { "网页" });
        self.search_native = native;
        if !native && nav::is_search(&self.path) {
            if self.webview.is_none() {
                self.load_page(window, cx);
            } else {
                self.run_script(&spa_route_script(&self.path), cx);
            }
        }
        self.show_route(window, cx);
        cx.notify();
    }

    fn build_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(endpoint) = &self.endpoint else { return };
        if self.search_page.is_some() {
            return;
        }
        let endpoint = crate::deck::Endpoint { port: endpoint.port, token: endpoint.token.clone() };
        let (language, palette) = (self.language, self.palette());
        let page = cx.new(|cx| SearchPage::new(endpoint, language, palette, window, cx));
        cx.observe(&page, |_, _, cx| cx.notify()).detach();
        self.search_page = Some(page);
    }

    fn build_status(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(endpoint) = &self.endpoint else { return };
        if self.status_page.is_some() {
            return;
        }
        let endpoint = crate::deck::Endpoint { port: endpoint.port, token: endpoint.token.clone() };
        let (language, palette) = (self.language, self.palette());
        let page = cx.new(|cx| StatusPage::new(endpoint, language, palette, cx));
        cx.observe(&page, |_, _, cx| cx.notify()).detach();
        cx.subscribe_in(&page, window, |this, _, event: &StatusEvent, window, cx| match event {
            StatusEvent::Navigate(path) => this.navigate(path, window, cx),
        })
        .detach();
        self.status_page = Some(page);
    }

    fn build_topics(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(endpoint) = &self.endpoint else { return };
        if self.topics.is_some() {
            return;
        }
        let endpoint = crate::deck::Endpoint { port: endpoint.port, token: endpoint.token.clone() };
        let (language, palette) = (self.language, self.palette());
        let page = cx.new(|cx| Topics::new(endpoint, language, palette, window, cx));
        cx.observe(&page, |_, _, cx| cx.notify()).detach();
        cx.subscribe_in(&page, window, |this, _, event: &TopicsEvent, window, cx| match event {
            TopicsEvent::Navigate(path) => this.navigate(path, window, cx),
            TopicsEvent::Pref { key, value } => this.run_script(&page_event("you-brain:set-pref", &serde_json::json!({ "key": key, "value": value })), cx),
        })
        .detach();
        self.topics = Some(page);
    }

    fn build_today(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(endpoint) = &self.endpoint else { return };
        if self.today.is_some() {
            return;
        }
        let endpoint = crate::deck::Endpoint { port: endpoint.port, token: endpoint.token.clone() };
        let (language, palette) = (self.language, self.palette());
        let page = cx.new(|cx| Today::new(endpoint, language, palette, window, cx));
        cx.observe(&page, |_, _, cx| cx.notify()).detach();
        cx.subscribe_in(&page, window, |this, _, event: &TodayEvent, window, cx| match event {
            TodayEvent::Navigate(path) => this.navigate(path, window, cx),
            TodayEvent::Pref { key, value } => this.run_script(&page_event("you-brain:set-pref", &serde_json::json!({ "key": key, "value": value })), cx),
        })
        .detach();
        self.today = Some(page);
    }

    fn build_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(endpoint) = &self.endpoint else { return };
        if self.settings.is_some() {
            return;
        }
        let endpoint = crate::deck::Endpoint { port: endpoint.port, token: endpoint.token.clone() };
        let (language, palette, choice) = (self.language, self.palette(), self.theme_choice);
        let page = cx.new(|cx| Settings::new(endpoint, language, palette, choice, window, cx));
        cx.observe(&page, |_, _, cx| cx.notify()).detach();
        cx.subscribe_in(&page, window, |this, page, event: &SettingsEvent, window, cx| match event {
            SettingsEvent::Navigate(path) => this.navigate(path, window, cx),
            SettingsEvent::Theme(choice) => this.select_theme(*choice, false, cx),
            SettingsEvent::Language(language) => this.set_language(*language, cx),
            SettingsEvent::Pref { key, value } => {
                this.run_script(&page_event("you-brain:set-pref", &serde_json::json!({ "key": key, "value": value })), cx);
                if let Some(deck) = &this.deck {
                    deck.update(cx, |deck, cx| deck.update_view_pref(key, value, window, cx));
                }
                match key.as_str() {
                    theme::GLASS_PREF_KEY => this.select_glass(GlassMode::parse(value).unwrap_or_default(), cx),
                    DECK_RENDERER_PREF => this.set_deck_web(value == "web", window, cx),
                    TODOS_RENDERER_PREF => this.set_todos_native(value == "native", window, cx),
                    SETTINGS_RENDERER_PREF => this.set_settings_native(value == "native", window, cx),
                    TODAY_RENDERER_PREF => this.set_today_native(value == "native", window, cx),
                    TOPICS_RENDERER_PREF => this.set_topics_native(value == "native", window, cx),
                    STATUS_RENDERER_PREF => this.set_status_native(value == "native", window, cx),
                    SEARCH_RENDERER_PREF => this.set_search_native(value == "native", window, cx),
                    _ => {}
                }
                let _ = page;
            }
        })
        .detach();
        self.settings = Some(page);
    }

    /// 语言换了：外壳和各原生页立刻换文案（`/api/config` 轮询到同样的值时不会再变）。
    fn set_language(&mut self, language: Language, cx: &mut Context<Self>) {
        self.language = language;
        if let Some(deck) = &self.deck {
            deck.update(cx, |deck, cx| deck.set_language(language, cx));
        }
        self.windows.set_language(language, cx);
        if let Some(todos) = &self.todos {
            todos.update(cx, |todos, cx| todos.set_language(language, cx));
        }
        if let Some(settings) = &self.settings {
            settings.update(cx, |settings, cx| settings.set_language(language, cx));
        }
        if let Some(today) = &self.today {
            today.update(cx, |today, cx| today.set_language(language, cx));
        }
        if let Some(status) = &self.status_page {
            status.update(cx, |status, cx| status.set_language(language, cx));
        }
        if let Some(search) = &self.search_page {
            search.update(cx, |search, cx| search.set_language(language, cx));
        }
        if let Some(topics) = &self.topics {
            topics.update(cx, |topics, cx| topics.set_language(language, cx));
        }
        cx.notify();
    }

    /// 兜底开关：TODO 页换成原生的或换回网页的。
    fn set_todos_native(&mut self, native: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.todos_native == native {
            return;
        }
        eprintln!("u-brain-native: TODO 页改由{}画", if native { "原生" } else { "网页" });
        self.todos_native = native;
        if !native && nav::is_todos(&self.path) {
            if self.webview.is_none() {
                self.load_page(window, cx);
            } else {
                self.run_script(&spa_route_script(&self.path), cx);
            }
        }
        self.show_route(window, cx);
        cx.notify();
    }

    fn build_todos(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(endpoint) = &self.endpoint else { return };
        if self.todos.is_some() {
            return;
        }
        let endpoint = crate::deck::Endpoint { port: endpoint.port, token: endpoint.token.clone() };
        let (language, palette) = (self.language, self.palette());
        let todos = cx.new(|cx| Todos::new(endpoint, language, palette, window, cx));
        cx.observe(&todos, |_, _, cx| cx.notify()).detach();
        cx.subscribe_in(&todos, window, |this, _, event: &TodosEvent, window, cx| match event {
            TodosEvent::Device(id) => {
                // 点了 TODO 页的设备栏：指挥台和网页一起换。
                if let Some(deck) = &this.deck {
                    deck.update(cx, |deck, cx| deck.follow_device(id.clone(), window, cx));
                }
                this.run_script(&page_event("you-brain:select-device", &serde_json::json!(id)), cx);
                this.device = id.clone().map(|id| {
                    this.deck.as_ref().and_then(|deck| deck.read(cx).current_device()).and_then(|(_, name)| name).unwrap_or(id)
                });
                cx.notify();
            }
            TodosEvent::Navigate(path) => this.navigate(path, window, cx),
        })
        .detach();
        if let Some((id, _)) = self.deck.as_ref().and_then(|deck| deck.read(cx).current_device()) {
            todos.update(cx, |todos, cx| todos.follow_device(id, cx));
        }
        self.todos = Some(todos);
    }

    /// 兜底开关：换成网页画的指挥台或换回原生的。
    fn set_deck_web(&mut self, web: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.deck_web == web {
            return;
        }
        eprintln!("u-brain-native: 指挥台改由{}画", if web { "网页" } else { "原生" });
        self.deck_web = web;
        if web && nav::is_deck(&self.path) {
            if self.webview.is_none() {
                self.load_page(window, cx);
            } else {
                self.run_script(&spa_route_script(&self.path), cx);
            }
        }
        self.show_route(window, cx);
        cx.notify();
    }

    fn build_deck(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(endpoint) = &self.endpoint else { return };
        let endpoint = crate::deck::Endpoint { port: endpoint.port, token: endpoint.token.clone() };
        let (language, palette) = (self.language, self.palette());
        let origin = dev_web_origin().unwrap_or_else(|| format!("http://127.0.0.1:{}", endpoint.port));
        // daemon 换了端口时指挥台要重建，开着的远程桌面窗口连的是旧地址。
        self.windows.close_all(cx);
        let deck = cx.new(|cx| Deck::new(endpoint, origin, language, palette, window, cx));
        cx.observe(&deck, |_, _, cx| cx.notify()).detach();
        // 指挥台换了设备时 TODO 分段上的设备名跟着变，网页 TODO 也换过去；远程桌面开独立窗口。
        cx.subscribe(&deck, |this, deck, event: &DeckEvent, cx| match event {
            DeckEvent::OpenRemote { device, name, mode } => this.windows.open_remote(&deck, device, name, *mode, cx),
            DeckEvent::Device { id, name } => {
                this.device = name.clone();
                this.run_script(&page_event("you-brain:select-device", &serde_json::json!(id)), cx);
                if let Some(todos) = &this.todos {
                    todos.update(cx, |todos, cx| todos.follow_device(id.clone(), cx));
                }
                cx.notify();
            }
        })
        .detach();
        // 冷启动时没有后续的路由事件，先把指挥台深链交给它，避免被上次的页签覆盖。
        if !self.deck_web && nav::is_deck(&self.path) && self.path.contains('?') {
            let path = std::mem::replace(&mut self.path, nav::HOME.to_string());
            deck.update(cx, |deck, cx| deck.open_link(&path, window, cx));
        }
        self.deck = Some(deck);
    }

    /// 路由在指挥台：显示原生指挥台、藏起主网页；否则反过来。
    fn show_route(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let on_deck = nav::is_deck(&self.path) && self.native_deck().is_some();
        let on_todos = nav::is_todos(&self.path) && self.native_todos().is_some();
        if let Some(deck) = &self.deck {
            deck.update(cx, |deck, cx| deck.set_visible(on_deck, window, cx));
        }
        if let Some(todos) = &self.todos {
            todos.update(cx, |todos, cx| todos.set_visible(on_todos, cx));
        }
        let on_today = nav::is_today(&self.path) && self.native_today().is_some();
        if let Some(today) = &self.today {
            today.update(cx, |today, cx| today.set_visible(on_today, cx));
        }
        let on_status = nav::is_status(&self.path) && self.native_status().is_some();
        if let Some(status) = &self.status_page {
            status.update(cx, |status, cx| status.set_visible(on_status, cx));
        }
        let on_search = nav::is_search(&self.path) && self.native_search().is_some();
        if let Some(search) = &self.search_page {
            let path = self.path.clone();
            search.update(cx, |search, cx| {
                search.set_route(&path, window, cx);
                search.set_visible(on_search, window, cx);
            });
        }
        let on_topics = nav::is_topics(&self.path) && self.native_topics().is_some();
        if let Some(topics) = &self.topics {
            let path = self.path.clone();
            topics.update(cx, |topics, cx| {
                if on_topics {
                    topics.set_route(&path, cx);
                }
                topics.set_visible(on_topics, cx);
            });
        }
        let on_settings = self.native_settings_route(&self.path);
        self.sync_settings(cx);
        let on_native = on_deck || on_todos || on_today || on_topics || on_status || on_search || on_settings;
        if on_native {
            self.deck_rail.web_focus = None;
        }
        if let Some(webview) = &self.webview {
            webview.update(cx, |webview, _| {
                if webview.visible() == on_native {
                    if on_native { webview.hide() } else { webview.show() }
                }
            });
            if !on_native {
                webview.focus_handle(cx).focus(window, cx);
            } else {
                // 隐藏的网页可能还握着键盘（macOS 上代码里移焦点不会交还），原生页的按键要先拿回来。
                let _ = webview.read(cx).raw().focus_parent();
            }
        }
    }

    /// 快捷键：不管焦点在网页还是原生部分，都和点顶栏按钮一样。
    pub fn shortcut(&mut self, shortcut: Shortcut, window: &mut Window, cx: &mut Context<Self>) {
        match shortcut {
            Shortcut::Palette => self.open_palette(window, cx),
            Shortcut::Tab(index) => self.open_rail(index, window, cx),
            Shortcut::Settings => self.navigate(nav::SETTINGS_TARGET, window, cx),
            Shortcut::Refresh => self.refresh(window, cx),
            Shortcut::CycleTheme => self.cycle_theme(cx),
        }
    }

    /// ⌘⇧T：换到下一个主题并保存，网页里弹一条提示说明换成了哪个。
    fn cycle_theme(&mut self, cx: &mut Context<Self>) {
        let next = self.theme_choice.next();
        self.select_theme(next, true, cx);
        let label = next.label(self.language == Language::En);
        let title = settings::t(self.language, "themeQuickSwitch", &[]);
        let toast = serde_json::json!({ "message": format!("{title}：{label}"), "tone": "success" });
        self.run_script(&page_event("you-brain:toast", &toast), cx);
    }

    fn native_shortcut(&mut self, shortcut: Shortcut, window: &mut Window, cx: &mut Context<Self>) {
        eprintln!("u-brain-native: 快捷键 {shortcut:?}（原生）");
        self.shortcut(shortcut, window, cx);
    }

    /// 菜单里的撤销、重做：WebKit 不经菜单接这两个，直接让网页执行。
    /// 执行网页调用的桌面壳命令，结果交回网页兑现 Promise。
    fn invoke(&mut self, invoke: bridge::Invoke, window: &mut Window, cx: &mut Context<Self>) {
        let id = invoke.id;
        let command = match invoke.command {
            Ok(command) => command,
            Err(error) => return self.settle(id, Err(error), cx),
        };
        eprintln!("u-brain-native: 网页命令 {}", command.name());
        match command {
            bridge::Command::OpenLocalPath(path) => {
                let result = local_path::open(&path).map(|_| Value::Null);
                self.settle(id, result, cx);
            }
            bridge::Command::PrepareDshCookies(keep) => {
                let Some(webview) = &self.webview else { return self.settle(id, Err("网页还没加载".into()), cx) };
                let handle = webview.read(cx).handle();
                // wry 读 Cookie 时会转一会儿主线程的 run loop 等结果，期间别的 GPUI 任务可能要借 App；
                // 所以放到前台任务里、不持有 App 时再读。
                cx.spawn(async move |this, cx| {
                    let result = prune_dsh_cookies(handle.raw(), &keep).map(|removed| {
                        if removed > 0 {
                            eprintln!("u-brain-native: 清掉 {removed} 个旧的 dsh 登录 Cookie");
                        }
                        Value::Null
                    });
                    drop(handle);
                    let _ = this.update(cx, |this, cx| this.settle(id, result, cx));
                })
                .detach();
            }
            bridge::Command::Quit => {
                self.settle(id, Ok(Value::Null), cx);
                self.quit(cx);
            }
            bridge::Command::QuitNow => cx.quit(),
            bridge::Command::OpenMainWindow(path) => {
                if let Some(path) = path {
                    self.navigate(&path, window, cx);
                }
                window.activate_window();
                self.settle(id, Ok(Value::Null), cx);
            }
            bridge::Command::HideReminderPopup
            | bridge::Command::GetSilentNotifications
            | bridge::Command::SetSilentNotifications(_) => self.settle(id, Err("只在托盘面板和提醒弹框里用".into()), cx),
            bridge::Command::PickPaths { directory, multiple } => {
                let picked = cx.prompt_for_paths(PathPromptOptions { files: !directory, directories: directory, multiple, prompt: None });
                cx.spawn(async move |this, cx| {
                    let result = match picked.await {
                        Ok(Ok(paths)) => Ok(bridge::picked(paths, multiple)),
                        Ok(Err(error)) => Err(error.to_string()),
                        Err(_) => Ok(Value::Null),
                    };
                    let _ = this.update(cx, |this, cx| this.settle(id, result, cx));
                })
                .detach();
            }
        }
    }

    fn settle(&mut self, id: u64, result: Result<Value, String>, cx: &mut Context<Self>) {
        if let Err(error) = &result {
            eprintln!("u-brain-native: 网页命令没成功：{error}");
        }
        self.run_script(&bridge::settle_script(id, &result), cx);
    }

    /// 退出：先让网页把没写回的编辑写完（网页写完会调 `quit_now`），最多等 20 秒。
    pub fn quit(&mut self, cx: &mut Context<Self>) {
        if self.quitting {
            return;
        }
        self.quitting = true;
        if self.webview.is_none() {
            cx.quit();
            return;
        }
        self.run_script(FLUSH_SCRIPT, cx);
        cx.spawn(async move |_, cx| {
            cx.background_executor().timer(QUIT_FLUSH_LIMIT).await;
            eprintln!("u-brain-native: 网页 {} 秒内没写完，直接退出", QUIT_FLUSH_LIMIT.as_secs());
            cx.update(|cx| cx.quit());
        })
        .detach();
    }

    pub fn edit(&mut self, command: EditCommand, cx: &mut Context<Self>) {
        let script = match command {
            EditCommand::Undo => r#"document.execCommand("undo")"#,
            EditCommand::Redo => r#"document.execCommand("redo")"#,
        };
        self.run_script(script, cx);
    }

    pub fn open_rail(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        if index < nav::RAIL.len() {
            let target = self.last_by_tab.target(index);
            self.navigate(&target, window, cx);
        }
    }

    /// 打开原生命令面板。键盘要从网页交回原生层：gpui-webview 在 macOS 上只在点击网页外时
    /// 交还，代码里移焦点不会，所以这里主动交。
    pub fn open_palette(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.palette_open {
            return;
        }
        self.floats.close();
        self.deck_rail.dismiss();
        if let Some(webview) = &self.webview {
            let _ = webview.read(cx).raw().focus_parent();
        }
        self.palette_open = true;
        let resolved = theme::resolve(self.theme_choice, self.system_dark);
        let colors = self.palette();
        apply_input_colors(colors, cx);
        let (endpoint, language) = (self.endpoint.clone(), self.language);
        self.command_palette.update(cx, |palette, cx| palette.open(endpoint, language, colors, resolved, window, cx));
        cx.notify();
    }

    fn close_palette(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.palette_open {
            return;
        }
        self.palette_open = false;
        match &self.webview {
            Some(webview) => {
                webview.focus_handle(cx).focus(window, cx);
                let _ = webview.read(cx).focus();
            }
            None => self.focus.focus(window, cx),
        }
        cx.notify();
    }

    fn run_palette(&mut self, run: Run, window: &mut Window, cx: &mut Context<Self>) {
        match run {
            Run::Go(href) => match nav::active_tab(&href).filter(|index| nav::TABS[*index].path == href) {
                Some(index) => self.open_rail(index, window, cx),
                None => self.navigate(&href, window, cx),
            },
            Run::Refresh => self.refresh(window, cx),
            Run::Theme(choice) => self.select_theme(choice, true, cx),
            Run::Sync => self.sync(cx),
        }
    }

    /// 立即同步，结果用网页的提示条告诉用户（同网页命令面板）。
    fn sync(&mut self, cx: &mut Context<Self>) {
        let Some(endpoint) = self.endpoint.clone() else { return };
        let texts = crate::palette::items::texts(self.language);
        let request = cx
            .background_executor()
            .spawn(async move { LoopbackClient::new(endpoint.port, &endpoint.token).sync().is_ok() });
        cx.spawn(async move |this, cx| {
            let ok = request.await;
            let toast = if ok {
                serde_json::json!({ "message": texts.sync_started, "tone": "success" })
            } else {
                serde_json::json!({ "message": texts.sync_failed, "tone": "danger" })
            };
            let _ = this.update(cx, |this, cx| this.run_script(&page_event("you-brain:toast", &toast), cx));
        })
        .detach();
    }

    /// 顶栏刷新：网页重读它的数据，外壳重读顶栏的数据；读完之前图标一直转。
    pub fn refresh(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        if self.refreshing {
            return;
        }
        self.refreshing = true;
        self.run_script(REFRESH_SCRIPT, cx);
        if let Some(todos) = self.native_todos().cloned() {
            todos.update(cx, |todos, cx| todos.refresh(cx));
        }
        if let Some(settings) = self.native_settings().cloned() {
            settings.update(cx, |settings, cx| settings.refresh(cx));
        }
        if let Some(today) = self.native_today().cloned() {
            today.update(cx, |today, cx| today.refresh(cx));
        }
        if let Some(topics) = self.native_topics().cloned() {
            topics.update(cx, |topics, cx| topics.refresh(cx));
        }
        if let Some(status) = self.native_status().cloned() {
            status.update(cx, |status, cx| status.refresh(cx));
        }
        let reload = self.reload(true, cx);
        cx.spawn(async move |this, cx| {
            reload.await;
            let _ = this.update(cx, |this, cx| {
                this.refreshing = false;
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    /// 后来的启动转过来的参数：叫到前台，第一个站内路径就打开它。
    pub fn on_forwarded(&mut self, args: Vec<String>, window: &mut Window, cx: &mut Context<Self>) {
        window.activate_window();
        if let Some(path) = args.iter().find_map(|arg| normalize_app_path(arg).ok()) {
            self.navigate(&path, window, cx);
        }
    }

    /// 后台读顶栏要的数据：`full` 时连同用量、界面偏好、语言一起读。
    fn reload(&mut self, full: bool, cx: &mut Context<Self>) -> Task<()> {
        let Some(endpoint) = self.endpoint.clone() else { return Task::ready(()) };
        let started = Instant::now();
        let read = cx.background_executor().spawn(async move {
            let client = LoopbackClient::new(endpoint.port, &endpoint.token);
            let mut fetched = Fetched {
                status: client.get_json("/api/status").ok(),
                proxy: client.get_json("/api/proxy/status").ok(),
                ..Fetched::default()
            };
            if full {
                fetched.quota = client.get_json("/api/quota").ok();
                fetched.prefs = client.get_json("/api/ui-prefs").ok();
                fetched.config = client.get_json("/api/config").ok();
            }
            fetched
        });
        cx.spawn(async move |this, cx| {
            let fetched = read.await;
            let _ = this.update(cx, |this, cx| this.apply(fetched, started, cx));
        })
    }

    fn apply(&mut self, fetched: Fetched, started: Instant, cx: &mut Context<Self>) {
        if fetched.status.is_some() {
            self.status = fetched.status;
        }
        if fetched.proxy.is_some() {
            self.proxy = fetched.proxy;
        }
        if fetched.quota.is_some() {
            self.quota = fetched.quota;
        }
        if let Some(prefs) = fetched.prefs {
            let pref = |key: &str| prefs.pointer("/prefs").and_then(|prefs| prefs.get(key)).and_then(Value::as_str);
            let choice = theme::parse_choice(pref(theme::THEME_PREF_KEY));
            if self.rail_expanded.is_none() {
                self.rail_expanded = pref(topbar::RAIL_PREF).and_then(|stored| stored.parse().ok());
            }
            // 网页合并写入有 300ms 延迟。丢弃本次选择之前和写入期间发起的旧查询。
            let mode = pref(theme::GLASS_PREF_KEY).and_then(GlassMode::parse).unwrap_or_default();
            let accept = self.glass_changed.is_none_or(|at| started.saturating_duration_since(at) >= Duration::from_secs(1));
            let glass_changed = accept && self.glass_mode.unwrap_or_default() != mode;
            if accept {
                self.glass_mode = Some(mode);
            }
            if glass_changed {
                self.run_script(&page_event("you-brain:set-pref", &serde_json::json!({
                    "key": theme::GLASS_PREF_KEY, "value": mode.as_str(),
                })), cx);
            }
            // 首次连接或重建指挥台时，即使偏好正好是默认值，也要完成内嵌页的主题握手。
            let deck_needs_theme = self.deck.as_ref().is_some_and(|deck| deck.read(cx).needs_theme());
            if choice != self.theme_choice || glass_changed || deck_needs_theme {
                self.theme_choice = choice;
                self.sync_palette_colors(cx);
            }
            self.quota_pref = pref(quota::DISPLAY_PREF).map(str::to_string);
            let web = pref(DECK_RENDERER_PREF) == Some("web");
            if web != self.deck_web {
                let _ = self.message_sender.send(PageMessage::DeckRenderer(web));
            }
            let native_settings = pref(SETTINGS_RENDERER_PREF) == Some("native") || dev_settings();
            if native_settings != self.settings_native {
                let _ = self.message_sender.send(PageMessage::SettingsRenderer(native_settings));
            }
            let native_status = pref(STATUS_RENDERER_PREF) == Some("native") || dev_status();
            if native_status != self.status_native {
                let _ = self.message_sender.send(PageMessage::StatusRenderer(native_status));
            }
            let native_search = pref(SEARCH_RENDERER_PREF) == Some("native") || dev_search();
            if native_search != self.search_native {
                let _ = self.message_sender.send(PageMessage::SearchRenderer(native_search));
            }
            let native_topics = pref(TOPICS_RENDERER_PREF) == Some("native") || dev_topics();
            if native_topics != self.topics_native {
                let _ = self.message_sender.send(PageMessage::TopicsRenderer(native_topics));
            }
            let native_today = pref(TODAY_RENDERER_PREF) == Some("native") || dev_today();
            if native_today != self.today_native {
                let _ = self.message_sender.send(PageMessage::TodayRenderer(native_today));
            }
            let native_todos = pref(TODOS_RENDERER_PREF) == Some("native") || dev_todos();
            if native_todos != self.todos_native {
                let _ = self.message_sender.send(PageMessage::TodosRenderer(native_todos));
            }
        }
        if let Some(config) = fetched.config {
            let language = Language::parse(config.pointer("/ui/language").and_then(Value::as_str));
            self.set_language(language, cx);
        }
        let selected = match &self.quota {
            Some(_) => quota::selection(
                self.quota_pref.as_deref(),
                self.status.as_ref().and_then(|status| status.get("captures")),
                now_ms(),
            ),
            None => HashSet::new(),
        };
        self.quota_cards = self.quota.as_ref().map(|quota| quota::cards(quota, &selected)).unwrap_or_default();
        if self.quota_cards.is_empty() && self.floats.open() == Some(Float::Quota) {
            self.floats.close();
        }
        cx.notify();
    }

    fn quota_loaded(&self) -> bool {
        self.quota.as_ref().and_then(|quota| quota.get("readAt")).is_some_and(|read_at| !read_at.is_null())
    }

    pub fn press_on_control(&mut self) {
        self.drag.press_on_control();
        self.deck_rail.web_focus = None;
        // 点了按钮提示就收掉；用量明细和主题面板由各自点击开关。
        if !matches!(self.floats.open(), Some(Float::Quota | Float::Theme)) {
            self.floats.close();
        }
    }

    pub(crate) fn set_rail_expanded(&mut self, expanded: bool, cx: &mut Context<Self>) {
        self.rail_expanded = Some(expanded);
        self.rail.reset_hover();
        self.floats.close();
        self.save_appearance(topbar::RAIL_PREF, if expanded { "true" } else { "false" }, cx);
        cx.notify();
    }

    pub(crate) fn save_appearance(&self, key: &str, value: &str, cx: &mut Context<Self>) {
        if let Some(endpoint) = self.endpoint.clone() {
            let patch = settings::logic::pref_patch(key, Some(value));
            cx.background_executor().spawn(async move {
                let _ = LoopbackClient::new(endpoint.port, &endpoint.token).send_json("PUT", "/api/ui-prefs", &patch);
            }).detach();
        }
    }

    /// 切换主题：原生外壳与各原生页立即刷新，内嵌网页同步更新；`persist` 为真时直接写回 daemon（无需依赖主网页是否已加载）。
    pub fn select_theme(&mut self, choice: ThemeChoice, persist: bool, cx: &mut Context<Self>) {
        if self.theme_choice == choice && !persist {
            return;
        }
        self.theme_choice = choice;
        let value = choice.as_str();
        self.run_script(&page_event("you-brain:set-theme", &serde_json::json!(value)), cx);
        self.sync_palette_colors(cx);
        if persist {
            self.save_appearance(theme::THEME_PREF_KEY, value, cx);
        }
        cx.notify();
    }

    /// 顶栏上按下：先经过的是控件（见 `topbar::control`）就不当拖动；双击按系统设置缩放或最小化。
    pub fn press_on_bar(&mut self, event: &MouseDownEvent, window: &mut Window) {
        self.drag.press(event, window);
    }

    pub fn release_bar(&mut self) {
        self.drag.release();
    }

    pub fn drag_bar(&mut self, event: &MouseMoveEvent, window: &mut Window) {
        self.drag.moved(event, window);
    }

    fn sync_palette_colors(&mut self, cx: &mut Context<Self>) {
        let colors = self.palette();
        let resolved = theme::resolve(self.theme_choice, self.system_dark);
        cx.set_global(crate::popup::Appearance(colors));
        apply_input_colors(colors, cx);
        self.command_palette.update(cx, |palette, cx| palette.set_colors(colors, resolved, cx));
        let choice = self.theme_choice.as_str();
        let resolved_name = resolved.as_str();
        self.windows.set_palette(colors, cx);
        if let Some(deck) = &self.deck {
            deck.update(cx, |deck, cx| {
                deck.set_palette(colors, cx);
                deck.set_theme(choice, resolved_name, cx);
            });
        }
        if let Some(todos) = &self.todos {
            todos.update(cx, |todos, cx| todos.set_palette(colors, cx));
        }
        if let Some(today) = &self.today {
            today.update(cx, |today, cx| today.set_palette(colors, cx));
        }
        if let Some(status) = &self.status_page {
            status.update(cx, |status, cx| status.set_palette(colors, cx));
        }
        if let Some(search) = &self.search_page {
            search.update(cx, |search, cx| search.set_palette(colors, cx));
        }
        if let Some(topics) = &self.topics {
            topics.update(cx, |topics, cx| topics.set_palette(colors, cx));
        }
        if let Some(settings) = &self.settings {
            let choice = self.theme_choice;
            settings.update(cx, |settings, cx| {
                settings.set_palette(colors, cx);
                settings.set_theme_choice(choice, cx);
            });
        }
    }

    pub fn choose_glass(&mut self, mode: GlassMode, cx: &mut Context<Self>) {
        if self.glass_mode == Some(mode) { return; }
        self.select_glass(mode, cx);
        self.run_script(&page_event("you-brain:set-pref", &serde_json::json!({
            "key": theme::GLASS_PREF_KEY, "value": mode.as_str()
        })), cx);
        self.save_appearance(theme::GLASS_PREF_KEY, mode.as_str(), cx);
    }

    fn select_glass(&mut self, mode: GlassMode, cx: &mut Context<Self>) {
        self.glass_changed = Some(Instant::now());
        if self.glass_mode != Some(mode) {
            self.glass_mode = Some(mode);
            self.sync_palette_colors(cx);
            cx.notify();
        }
    }

    fn palette(&self) -> Palette {
        crate::glass::palette(
            theme::resolve(self.theme_choice, self.system_dark),
            self.glass_mode.unwrap_or_default(),
            self.transparency,
        )
    }

    fn link_text(&self) -> Option<String> {
        match &self.link {
            Link::Connected => None,
            Link::Connecting => Some("正在连接 daemon…".to_string()),
            Link::Starting => Some("正在启动 daemon…".to_string()),
            Link::Problem(message) => Some(message.clone()),
        }
    }
}

/// 开发时网页改从本机的 vite 开发服务加载（`YOU_BRAIN_NATIVE_WEB_ORIGIN=http://127.0.0.1:5199`），
/// 不用重装 U-Brain 就能看到网页的改动。只接受本机回环地址。
pub(crate) fn dev_web_origin() -> Option<String> {
    let origin = std::env::var("YOU_BRAIN_NATIVE_WEB_ORIGIN").ok()?;
    loopback_origin(origin.trim())
}

fn loopback_origin(origin: &str) -> Option<String> {
    let port = origin.strip_prefix("http://127.0.0.1:")?.trim_end_matches('/');
    port.parse::<u16>().ok().map(|port| format!("http://127.0.0.1:{port}"))
}

fn is_dark(appearance: WindowAppearance) -> bool {
    matches!(appearance, WindowAppearance::Dark | WindowAppearance::VibrantDark)
}

/// 给网页发一个带数据的事件（网页在 embedded 模式下监听）。
/// 指挥台由谁画（网页 `lib/deck-renderer.ts`）。
const DECK_RENDERER_PREF: &str = "you-brain.deck.renderer";
/// TODO 页由谁画（网页 `lib/todos-renderer.ts`）：默认网页，验收通过前要在设置里选原生。
const TODOS_RENDERER_PREF: &str = "you-brain.native.todos";
/// 设置页由谁画（网页 `lib/settings-renderer.ts`）：默认网页。
const SETTINGS_RENDERER_PREF: &str = "you-brain.native.settings";
/// 今日页由谁画（网页 `lib/today-renderer.ts`）：默认网页。
const TODAY_RENDERER_PREF: &str = "you-brain.native.today";
/// 状态页由谁画（网页 `lib/status-renderer.ts`）：默认网页。
const STATUS_RENDERER_PREF: &str = "you-brain.native.status";
/// 搜索页由谁画（网页 `lib/search-renderer.ts`）：默认网页。
const SEARCH_RENDERER_PREF: &str = "you-brain.native.search";
/// 话题页由谁画（网页 `lib/topics-renderer.ts`）：默认网页。
const TOPICS_RENDERER_PREF: &str = "you-brain.native.topics";

pub(crate) fn page_event(name: &str, detail: &Value) -> String {
    format!("window.dispatchEvent(new CustomEvent({}, {{ detail: {} }}));", Value::from(name), detail)
}

/// gpui-component 输入框的文字、占位、光标颜色跟主题走。
fn apply_input_colors(colors: Palette, cx: &mut App) {
    let theme = gpui_kit::component::Theme::global_mut(cx);
    theme.colors.foreground = rgba(colors.text).into();
    theme.colors.muted_foreground = rgba(colors.text_3).into();
    theme.colors.caret = rgba(colors.text).into();
}

/// 开发用：设了 `U_BRAIN_NATIVE_SETTINGS=1` 时不看设置，设置页已做好的分区直接用原生的。
fn dev_settings() -> bool {
    std::env::var("U_BRAIN_NATIVE_SETTINGS").is_ok_and(|value| value == "1")
}

/// 开发用：设了 `U_BRAIN_NATIVE_STATUS=1` 时不看设置，状态页直接用原生的。
fn dev_status() -> bool {
    std::env::var("U_BRAIN_NATIVE_STATUS").is_ok_and(|value| value == "1")
}

/// 开发用：设了 `U_BRAIN_NATIVE_SEARCH=1` 时不看设置，搜索页直接用原生的。
fn dev_search() -> bool {
    std::env::var("U_BRAIN_NATIVE_SEARCH").is_ok_and(|value| value == "1")
}

/// 开发用：设了 `U_BRAIN_NATIVE_TOPICS=1` 时不看设置，话题页直接用原生的。
fn dev_topics() -> bool {
    std::env::var("U_BRAIN_NATIVE_TOPICS").is_ok_and(|value| value == "1")
}

/// 开发用：设了 `U_BRAIN_NATIVE_TODAY=1` 时不看设置，今日页直接用原生的。
fn dev_today() -> bool {
    std::env::var("U_BRAIN_NATIVE_TODAY").is_ok_and(|value| value == "1")
}

/// 开发用：设了 `U_BRAIN_NATIVE_TODOS=1` 时不看设置，TODO 页直接用原生的。
fn dev_todos() -> bool {
    std::env::var("U_BRAIN_NATIVE_TODOS").is_ok_and(|value| value == "1")
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_millis() as i64).unwrap_or(0)
}

/// 打开 dsh 页面前清掉旧端口的登录 Cookie（规则在 `desktop_core::dsh_cookie`）。
pub(crate) fn prune_dsh_cookies(webview: &wry::WebView, keep: &str) -> Result<usize, String> {
    let cookies = webview.cookies().map_err(|error| format!("读取 dsh 登录状态失败：{error}"))?;
    let mut removed = 0;
    for cookie in cookies {
        if dsh_cookie::is_stale(cookie.domain(), cookie.path(), cookie.name(), Some(keep)) {
            webview.delete_cookie(&cookie).map_err(|error| format!("清理旧 dsh 登录状态失败：{error}"))?;
            removed += 1;
        }
    }
    Ok(removed)
}

/// 网页发来的消息。路由必须是站内路径；设备名是空串或 null 都算本机。
fn page_message(body: &str) -> Option<PageMessage> {
    let value: Value = serde_json::from_str(body).ok()?;
    match value.get("type")?.as_str()? {
        "invoke" => bridge::parse(&value).map(PageMessage::Invoke),
        "glass-ready" => value.get("value")?.as_bool().map(PageMessage::GlassReady),
        "wallpaper" => wallpaper::Mode::parse(value["value"].as_str()?).map(PageMessage::Wallpaper),
        "glass-mode" => GlassMode::parse(value["value"].as_str()?).map(PageMessage::GlassMode),
        "scrolled" => value.get("value")?.as_bool().map(PageMessage::Scrolled),
        "route" => normalize_app_path(value.get("path")?.as_str()?).ok().map(PageMessage::Route),
        "shortcut" => {
            let shortcut = match value.get("action")?.as_str()? {
                "palette" => Shortcut::Palette,
                "settings" => Shortcut::Settings,
                "refresh" => Shortcut::Refresh,
                "theme" => Shortcut::CycleTheme,
                // 网页的 index 从 1 开始。
                "nav" => Shortcut::Tab((value.get("index")?.as_u64()? as usize).checked_sub(1)?),
                _ => return None,
            };
            Some(PageMessage::Shortcut(shortcut))
        }
        "deck-renderer" => Some(PageMessage::DeckRenderer(value.get("value")?.as_str()? == "web")),
        "deck-rail" => Some(PageMessage::DeckRailFocus(value["focused"].as_str().and_then(Page::from_id))),
        "deck-active" => Some(PageMessage::DeckActive(Page::from_id(value["view"].as_str()?)?)),
        "deck-view-enabled" => Some(PageMessage::DeckViewEnabled {
            key: value["key"].as_str()?.to_string(),
            enabled: value["enabled"].as_bool()?,
        }),
        "todos-renderer" => Some(PageMessage::TodosRenderer(value.get("value")?.as_str()? == "native")),
        "settings-renderer" => Some(PageMessage::SettingsRenderer(value.get("value")?.as_str()? == "native")),
        "topics-renderer" => Some(PageMessage::TopicsRenderer(value.get("value")?.as_str()? == "native")),
        "status-renderer" => Some(PageMessage::StatusRenderer(value.get("value")?.as_str()? == "native")),
        "search-renderer" => Some(PageMessage::SearchRenderer(value.get("value")?.as_str()? == "native")),
        "today-renderer" => Some(PageMessage::TodayRenderer(value.get("value")?.as_str()? == "native")),
        "device" => {
            let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty()).map(str::to_string);
            Some(PageMessage::Device { id: text("id"), name: text("name") })
        }
        _ => None,
    }
}

impl Render for Shell {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let palette = self.palette();
        // 只有毛玻璃需要 macOS 窗口级模糊，避免在液态玻璃下再垫一层系统材质。
        let blur = self.glass_mode == Some(GlassMode::Frosted) && crate::glass::enabled();
        if self.window_blurred != blur {
            window.set_background_appearance(if blur {
                WindowBackgroundAppearance::Blurred
            } else {
                WindowBackgroundAppearance::Transparent
            });
            self.window_blurred = blur;
        }
        let capsule_kind = capsule::kind(self.status.as_ref());
        let count = self.status.as_ref().map(capsule::warning_count).unwrap_or(0);
        let capsule_label = capsule::label(capsule_kind, count, self.language);
        let deck_shown = self.native_deck().filter(|_| nav::is_deck(&self.path)).cloned();
        // 指挥台的页面切换、设备和引用放进标题栏；按钮的事件仍由指挥台自己处理。
        let (title_left, title_right) = match &deck_shown {
            Some(deck) => deck.update(cx, |deck, cx| (Some(deck.title_left(window, cx)), Some(deck.title_right(window, cx)))),
            None if nav::is_today(&self.path) => (
                self.native_today().cloned().map(|page| page.update(cx, |page, cx| page.memory_tabs(cx).into_any_element())),
                None,
            ),
            None if nav::is_topics(&self.path) => (
                self.native_topics().cloned().map(|page| page.update(cx, |page, cx| page.memory_tabs(cx).into_any_element())),
                None,
            ),
            None => (None, None),
        };
        let proxy_badge = self.proxy.as_ref().map(|p| {
            let running = p.get("running").and_then(Value::as_bool).unwrap_or(false);
            let engine = p.get("engine").and_then(Value::as_str).unwrap_or("none");
            let mode = p.get("mode").and_then(Value::as_str).unwrap_or("off");
            let node = p.get("activeNode").and_then(Value::as_str).unwrap_or("");
            let external = engine == "external";
            let zh = self.language == Language::Zh;
            let label = if !running {
                if zh { "代理关闭" } else { "Proxy off" }.to_string()
            } else if external {
                "SFM".to_string()
            } else if mode == "tun" {
                "TUN".to_string()
            } else {
                if zh { "代理" } else { "Proxy" }.to_string()
            };
            let tooltip = if !running {
                if zh { "网络代理已关闭 · 点击打开网络设置" } else { "Proxy off · Open network settings" }.to_string()
            } else if !node.is_empty() {
                if zh { format!("网络代理运行中（{label} · {node}）· 点击管理") } else { format!("Proxy active ({label} · {node}) · Manage") }
            } else {
                if zh { format!("网络代理运行中（{label}）· 点击管理") } else { format!("Proxy active ({label}) · Manage") }
            };
            topbar::ProxyBadge { running, external, label, tooltip }
        });
        let view = topbar::View {
            palette,
            expanded: topbar::expanded(f32::from(window.viewport_size().width), self.rail_expanded, palette.theme),
            height: f32::from(window.viewport_size().height),
            theme_open: self.floats.open() == Some(Float::Theme),
            width: f32::from(window.viewport_size().width),
            path: &self.path,
            language: self.language,
            quota: quota::worst_tone(&self.quota_cards),
            capsule: capsule_kind,
            proxy: proxy_badge,
            refreshing: self.refreshing,
            deck: deck_shown.is_some(),
            measured: self.floats.measured.clone(),
        };
        let (rail_width, rail) = self.rail.render(&view, window, cx);
        let bar = topbar::title_bar(&view, rail_width, title_left, title_right, cx);
        let theme_choice = self.theme_choice;
        let float = self.floats.open().and_then(|float| {
            popups::render(
                popups::Overlay {
                    float,
                    cards: &self.quota_cards,
                    measured: self.floats.measured.clone(),
                    palette,
                    theme_choice,
                    language: self.language,
                    now_ms: now_ms(),
                    window_height: f32::from(window.viewport_size().height),
                    expanded: view.expanded,
                    status_label: capsule_label.clone(),
                },
                cx,
            )
        });

        let mut content = div()
            .relative()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .overflow_hidden();
        let deck = self.native_deck().filter(|_| nav::is_deck(&self.path));
        let todos = self.native_todos().filter(|_| nav::is_todos(&self.path));
        let settings = self.native_settings().filter(|_| self.native_settings_route(&self.path) || self.settings_web_panel());
        let today = self.native_today().filter(|_| nav::is_today(&self.path));
        let topics = self.native_topics().filter(|_| nav::is_topics(&self.path));
        let status = self.native_status().filter(|_| nav::is_status(&self.path));
        let search = self.native_search().filter(|_| nav::is_search(&self.path));
        content = if let Some(deck) = deck {
            content.child(deck.clone())
        } else if let Some(todos) = todos {
            content.child(todos.clone())
        } else if let Some(today) = today {
            content.child(today.clone())
        } else if let Some(topics) = topics {
            content.child(topics.clone())
        } else if let Some(status) = status {
            content.child(status.clone())
        } else if let Some(search) = search {
            content.child(search.clone())
        } else if let Some(settings) = settings {
            content.child(settings.clone())
        } else if let Some(webview) = &self.webview {
            content.children(crate::glass::web_frost(palette)).child(webview.clone())
        } else {
            content
        };
        let message =
            self.problem.clone().or_else(|| if self.webview.is_none() && deck.is_none() && todos.is_none() && today.is_none() && topics.is_none() && status.is_none() && search.is_none() && settings.is_none() { self.link_text() } else { None });
        let shortcuts = self.deck.as_ref()
            .filter(|_| rail::visible(&self.path))
            .and_then(|deck| self.deck_rail.render(palette, window.viewport_size(), deck, self.deck_web, cx));
        if shortcuts.is_none() {
            self.deck_rail.dismiss();
        }
        if let Some(message) = message {
            let tint = if self.problem.is_some() || matches!(self.link, Link::Problem(_)) { palette.danger } else { palette.text_3 };
            content = content.child(
                div().size_full().flex().items_center().justify_center().text_size(px(13.0)).text_color(rgba(tint)).child(message),
            );
        }

        div()
            .track_focus(&self.focus)
            .capture_key_down(cx.listener(|this, event: &KeyDownEvent, _, cx| {
                if event.keystroke.key == "escape" && this.floats.open().is_some() {
                    this.floats.close();
                    cx.notify();
                    cx.stop_propagation();
                }
            }))
            // ⌘⇧2：焦点不在指挥台里（点了空白处）时也要能打开引用选择器；焦点在 T3 里时由它的注入脚本转来。
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                if !crate::deck::is_reference_shortcut(event) || !nav::is_deck(&this.path) {
                    return;
                }
                if let Some(deck) = this.native_deck().cloned() {
                    deck.update(cx, |deck, cx| deck.open_reference_here(window, cx));
                    cx.stop_propagation();
                }
            }))
            .on_action(cx.listener(|this, _: &OpenPalette, window, cx| this.native_shortcut(Shortcut::Palette, window, cx)))
            .on_action(cx.listener(|this, _: &Refresh, window, cx| this.native_shortcut(Shortcut::Refresh, window, cx)))
            .on_action(cx.listener(|this, _: &OpenSettings, window, cx| this.native_shortcut(Shortcut::Settings, window, cx)))
            .on_action(cx.listener(|this, _: &CycleTheme, window, cx| this.native_shortcut(Shortcut::CycleTheme, window, cx)))
            .on_action(cx.listener(|this, _: &OpenTab1, window, cx| this.native_shortcut(Shortcut::Tab(0), window, cx)))
            .on_action(cx.listener(|this, _: &OpenTab2, window, cx| this.native_shortcut(Shortcut::Tab(1), window, cx)))
            .on_action(cx.listener(|this, _: &OpenTab3, window, cx| this.native_shortcut(Shortcut::Tab(2), window, cx)))
            .on_action(cx.listener(|this, _: &OpenTab4, window, cx| this.native_shortcut(Shortcut::Tab(3), window, cx)))
            .on_action(cx.listener(|this, _: &OpenTab5, window, cx| this.native_shortcut(Shortcut::Tab(4), window, cx)))
            .on_action(cx.listener(|this, _: &OpenTab6, window, cx| this.native_shortcut(Shortcut::Tab(5), window, cx)))
            .on_action(cx.listener(|this, _: &OpenTab7, window, cx| this.native_shortcut(Shortcut::Tab(6), window, cx)))
            .size_full()
            .flex()
            .flex_row()
            .font_family(".SystemUIFont")
            .text_color(rgba(palette.text))
            .relative()
            .child(crate::glass::backdrop(palette, window, cx))
            .child(topbar::title_background(palette))
            .child(div().flex_none().w(rail_width))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .min_h_0()
                    .flex()
                    .flex_col()
                    .relative()
                    .child(bar)
                    .child(content),
            )
            .child(rail)
            .children(shortcuts)
            .children(float)
            .when(self.palette_open, |root| {
                // 画在覆盖层上，GPUI Fast 把它放在内嵌网页上方。
                root.child(deferred(self.command_palette.clone()).with_priority(1))
            })
    }
}

#[cfg(test)]
mod tests {
    use super::{loopback_origin, page_message, Page, PageMessage, Shortcut};

    #[test]
    fn glass_mode_accepts_only_supported_values() {
        use crate::theme::GlassMode;
        assert_eq!(GlassMode::default(), GlassMode::Frosted);
        assert_eq!(page_message(r#"{"type":"glass-ready","value":false}"#), Some(PageMessage::GlassReady(false)));
        assert_eq!(page_message(r#"{"type":"glass-ready","value":"false"}"#), None);
        for mode in [GlassMode::Frosted, GlassMode::Liquid] {
            let body = serde_json::json!({"type":"glass-mode", "value":mode.as_str()});
            assert_eq!(page_message(&body.to_string()), Some(PageMessage::GlassMode(mode)));
        }
        assert_eq!(page_message(r#"{"type":"glass-mode","value":"other"}"#), None);
    }

    #[test]
    fn web_rail_messages_only_supply_focus_not_visibility_or_position() {
        assert_eq!(page_message(r#"{"type":"deck-rail","focused":"muse"}"#), Some(PageMessage::DeckRailFocus(Some(Page::Muse))));
        assert_eq!(page_message(r#"{"type":"deck-rail","hidden":true,"ratio":0.3}"#), Some(PageMessage::DeckRailFocus(None)));
        assert_eq!(page_message(r#"{"type":"deck-active","view":"dsh"}"#), Some(PageMessage::DeckActive(Page::Dsh)));
        assert_eq!(page_message(r#"{"type":"deck-active","view":"unknown"}"#), None);
        assert_eq!(
            page_message(r#"{"type":"deck-view-enabled","key":"you-brain.deck.muse-enabled","enabled":false}"#),
            Some(PageMessage::DeckViewEnabled { key: "you-brain.deck.muse-enabled".into(), enabled: false })
        );
    }

    #[test]
    fn reads_shortcuts_forwarded_by_the_page() {
        let shortcut = |body: &str| page_message(body);
        assert_eq!(shortcut(r#"{"type":"shortcut","action":"palette"}"#), Some(PageMessage::Shortcut(Shortcut::Palette)));
        assert_eq!(shortcut(r#"{"type":"shortcut","action":"nav","index":1}"#), Some(PageMessage::Shortcut(Shortcut::Tab(0))));
        assert_eq!(shortcut(r#"{"type":"shortcut","action":"nav","index":0}"#), None);
        assert_eq!(shortcut(r#"{"type":"shortcut","action":"refresh"}"#), Some(PageMessage::Shortcut(Shortcut::Refresh)));
        assert_eq!(shortcut(r#"{"type":"shortcut","action":"theme"}"#), Some(PageMessage::Shortcut(Shortcut::CycleTheme)));
        assert_eq!(shortcut(r#"{"type":"shortcut","action":"quit"}"#), None);
    }

    #[test]
    fn dev_web_origin_must_be_loopback() {
        assert_eq!(loopback_origin("http://127.0.0.1:5199/").as_deref(), Some("http://127.0.0.1:5199"));
        assert_eq!(loopback_origin("http://127.0.0.1:5199/x"), None);
        assert_eq!(loopback_origin("http://evil.com:5199"), None);
        assert_eq!(loopback_origin("https://127.0.0.1:5199"), None);
    }

    #[test]
    fn accepts_only_same_origin_routes_and_device_names() {
        assert_eq!(page_message(r#"{"type":"route","path":"/todos?x=1#a"}"#), Some(PageMessage::Route("/todos?x=1#a".into())));
        assert_eq!(page_message(r#"{"type":"route","path":"//evil.com"}"#), None);
        assert_eq!(page_message(r#"{"type":"route","path":"https://x"}"#), None);
        assert_eq!(
            page_message(r#"{"type":"device","id":"mac-b","name":"我的 Mac"}"#),
            Some(PageMessage::Device { id: Some("mac-b".into()), name: Some("我的 Mac".into()) })
        );
        assert_eq!(page_message(r#"{"type":"device","id":null,"name":null}"#), Some(PageMessage::Device { id: None, name: None }));
        assert_eq!(page_message(r#"{"type":"device","name":"  "}"#), Some(PageMessage::Device { id: None, name: None }));
        assert_eq!(page_message(r#"{"type":"deck-renderer","value":"web"}"#), Some(PageMessage::DeckRenderer(true)));
        assert_eq!(page_message(r#"{"type":"deck-renderer","value":"native"}"#), Some(PageMessage::DeckRenderer(false)));
        assert_eq!(page_message(r#"{"type":"other","path":"/todos"}"#), None);
        assert_eq!(page_message("not json"), None);
    }
}
