//! 原生指挥台与网页共享页面偏好。Alma、T3、DSH 和 Muse 分别按需加载。

pub mod endpoints;
mod overview;
pub(crate) mod rail;
mod reference;
pub mod windows;
mod t3;
pub mod ui;

use std::collections::{HashMap, HashSet};

use futures::channel::mpsc::UnboundedSender;
use std::time::{Duration, Instant};

use gpui_kit::prelude::*;
use gpui_kit::*;
use gpui_webview::WebView;
use serde_json::{Value, json};
use you_brain_desktop_core::client::LoopbackClient;

use crate::theme::Palette;
use crate::topbar::Language;
use ui::{Variant, color};

const DSH_POLL: Duration = Duration::from_secs(1);
const DSH_CHECK: Duration = Duration::from_secs(3);
const DEFAULT_T3_URL: &str = "http://127.0.0.1:3773/";
/// 指挥台里 Alma、T3、DSH、Muse 网页视图的圆角。
pub(super) const WEBVIEW_RADIUS: f64 = 8.0;

/// 和网页 `lib/prefs.ts`、`deck-view.ts` 里的键一致。
mod keys {
    pub const VIEW: &str = "you-brain.deck.view";
    pub const DSH_ENABLED: &str = "you-brain.deck.dsh-enabled";
    pub const MUSE_ENABLED: &str = "you-brain.deck.muse-enabled";
    pub const T3_URL: &str = "you-brain.deck.t3-url";
    pub const T3_ENDPOINTS: &str = "you-brain.deck.t3-endpoints";
    pub const T3_ACTIVE: &str = "you-brain.deck.t3-active";
    /// 全局当前设备（和 TODO 共用；网页存在自己的本地存储里，这里存 ui-prefs，切换时互相通知）。
    pub const ACTIVE_DEVICE: &str = "you-brain.active-device";
}

/// 指挥台告诉外壳的事。
pub enum DeckEvent {
    /// 当前设备换了（None 为本机）：外壳更新 TODO 分段上的设备名，并让网页 TODO 跟着换。
    Device { id: Option<String>, name: Option<String> },
    /// 在独立窗口里打开一台设备的远程桌面。
    OpenRemote { device: String, name: String, mode: windows::RemoteMode },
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

    fn label(self) -> &'static str {
        match self {
            Self::Missions => "Alma",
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
    pub loading: &'static str,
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
        loading: "正在加载…",
        reference: "@ 引用",
        reference_title: "引用 U-Brain 会话、话题和知识库（⌘⇧2）",
        t3_settings: "连接设置",
        retry: "重试",
        dsh_starting: "正在启动 DSH…",
        dsh_starting_hint: "第一次启动要多等一会儿。",
        dsh_error: "DSH 打不开：",
    };
    const EN: Texts = Texts {
        loading: "Loading…",
        reference: "@ Reference",
        reference_title: "Reference U-Brain sessions, topics, and knowledge base (⌘⇧2)",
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
    /// Alma、Muse、远程桌面等内嵌页面的源。
    web_origin: String,
    language: Language,
    palette: Palette,
    prefs: HashMap<String, String>,
    prefs_loaded: bool,
    pending_link: Option<String>,
    page: Page,
    /// 指挥台是当前页面（不在别的菜单上）。
    visible: bool,
    /// 标题栏的设备下拉开着。
    device_menu: bool,
    overview: Option<overview::Overview>,
    /// 设备下拉刚被「点到外面」收起的时间：按的正好是下拉按钮时，这次点击不要再打开。
    device_menu_closed: Option<Instant>,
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
    guest_glass: Option<crate::theme::GlassMode>,
    /// `;;` 引用选择器。
    picker: Option<reference::Picker>,
    /// Alma 和 Muse 的内嵌页面。
    parts: HashMap<String, Entity<WebView>>,
    // 网页重载后 IPC 编号会从头开始，不能把旧对话框结果交给新页面。
    missions_generation: u64,
    picking_folder: bool,
    part_sender: UnboundedSender<t3::PartMessage>,
    settings: Option<t3::Settings>,
    device_rename: Option<t3::DeviceRename>,
    browser_opening: Option<String>,
    toast: Option<t3::Toast>,
    toast_sequence: u64,
    focus: FocusHandle,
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
            device_menu: false,
            overview: None,
            device_menu_closed: None,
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
            guest_glass: None,
            picker: None,
            parts: HashMap::new(),
            missions_generation: 0,
            picking_folder: false,
            part_sender,
            settings: None,
            device_rename: None,
            browser_opening: None,
            toast: None,
            toast_sequence: 0,
            focus: cx.focus_handle(),
        };
        deck.load_prefs(window, cx);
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
            self.ensure_page(window, cx);
        }
        self.sync_webviews(window, cx);
        cx.notify();
    }

    pub fn needs_theme(&self) -> bool {
        !self.theme_known
    }

    pub fn set_palette(&mut self, palette: Palette, cx: &mut Context<Self>) {
        self.palette = palette;
        cx.notify();
    }

    pub fn set_language(&mut self, language: Language, cx: &mut Context<Self>) {
        self.language = language;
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
        self.init_t3();
    }

    /// 设置里能关掉 DSH、Muse（记为 "0"）；Alma 和 T3 始终可用。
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

    // ---- 左侧页面 ----

    fn switch_page(&mut self, page: Page, window: &mut Window, cx: &mut Context<Self>) {
        if !self.page_enabled(page) || self.page == page {
            return;
        }
        self.page = page;
        self.save_pref(keys::VIEW, Some(page.id().to_string()), cx);
        self.after_t3_change(window, cx);
    }

    /// 当前页面第一次显示时才加载（和网页一样懒加载）。
    fn ensure_page(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.visible || !self.prefs_loaded {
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
            }
            Page::Missions => self.part_command("missions", "reload", cx),
            Page::Dsh => self.load_dsh(true, window, cx),
            Page::Muse => self.part_command("muse", "muse-reconnect", cx),
        }
    }

    /// 只有正在显示的那个页面的 webview 露出来；别的菜单上要藏起来（原生视图会盖在 GPUI 画面上）。
    /// 弹框开着时网页视图也要藏起来，不然会盖住弹框。
    fn sync_webviews(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        let dialog = self.settings.is_some() || self.device_rename.is_some() || self.overview.is_some();
        let base = self.visible && !dialog;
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

    // T3 的设备下拉和引用快捷键也在标题栏，窗口变窄时先收起图标和快捷键。
    fn compact_title(&self, window: &Window) -> bool {
        f32::from(window.viewport_size().width) < if self.page == Page::T3 { 1300.0 } else { 1160.0 }
    }

    /// 标题栏左边（页面名之后）：Alma / T3 / DSH / Muse 切换；停在 T3 时再加设备下拉。
    pub fn title_left(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let palette = self.palette;
        let compact = self.compact_title(window);
        let pages = self.enabled_pages();
        let mut row = div().flex().flex_row().items_center().gap(px(8.0));
        if pages.len() > 1 {
            let mut tabs = div().flex().flex_row().items_center().gap(px(2.0));
            for page in pages {
                let selected = page == self.page;
                let glyph = match page { Page::Missions => "send", Page::T3 => "code", Page::Dsh => "terminal", Page::Muse => "sparkles" };
                let tint = if selected { palette.accent } else { palette.text_3 };
                let item = div()
                    .id(("deck-page", page as usize))
                    .flex()
                    .items_center()
                    .justify_center()
                    .h(px(30.0))
                    .px(px(if compact { 7.0 } else { 9.0 }))
                    .gap(px(5.0))
                    .rounded(px(9.0))
                    .text_size(px(12.5))
                    .font_weight(if selected { FontWeight::MEDIUM } else { FontWeight::NORMAL })
                    .cursor_pointer()
                    .text_color(color(tint))
                    .when(selected, |item| item.bg(color(palette.accent_soft)))
                    .when(!selected, |item| item.hover(move |item| item.bg(color(palette.hover)).text_color(color(palette.text))))
                    .when(!compact, |item| item.child(ui::icon(glyph, 13.5, tint)))
                    .child(page.label())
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

    /// 标题栏右边（搜索框之前）：当前页面的操作。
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
        actions.into_any_element()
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

    // 玻璃画在透明 WebView 下，跟窗口共享同一张雪景和折射坐标。
    fn guest_panel(&self, webview: &Entity<WebView>) -> Div {
        crate::glass::panel(self.palette).flex_1().min_h_0().flex().flex_col()
            .child(div().flex_1().min_h_0().child(webview.clone()))
    }

    fn content(&self, cx: &mut Context<Self>) -> Div {
        let palette = self.palette;
        let texts = self.texts();
        let view = div().flex_1().min_h_0().flex().flex_col();
        match self.page {
            Page::T3 => view.child(self.t3_body(cx)),
            Page::Dsh => {
                let body: AnyElement = match &self.dsh {
                    Pane::Ready { webview, .. } => self.guest_panel(webview).into_any_element(),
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
                Some(webview) if self.page == Page::Missions => view.child(self.guest_panel(webview)),
                Some(webview) => view.child(div().flex_1().min_h_0().child(webview.clone())),
                None => view.child(self.state(vec![(texts.loading.to_string(), palette.text_3, 13.0)], cx)),
            },
        }
    }
}

impl EventEmitter<DeckEvent> for Deck {}

impl Render for Deck {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let overlays: Vec<AnyElement> = [
            self.settings_dialog(window, cx).map(IntoElement::into_any_element),
            self.overview_dialog(window, cx).map(IntoElement::into_any_element),
            self.device_rename_dialog(window, cx).map(IntoElement::into_any_element),
            self.toast_view(window, cx).map(IntoElement::into_any_element),
            self.picker_view(window).map(IntoElement::into_any_element),
        ]
        .into_iter()
        .flatten()
        .collect();
        let main = div().flex_1().min_w_0().min_h_0().flex().flex_col().child(self.content(cx));
        div()
            .track_focus(&self.focus)
            .size_full()
            .flex()
            .flex_row()
            .child(main.px(px(6.0)).pb(px(6.0)))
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
        assert_eq!(Page::parse(None), Page::Missions);
        assert_eq!(Page::Missions.label(), "Alma");
        assert_eq!(Page::parse(Some("invalid")), Page::Missions);
        assert_eq!(Page::parse(Some("missions")), Page::Missions);
        assert_eq!(Page::parse(Some("dsh")), Page::Dsh);
        assert_eq!(Page::parse(Some("muse")), Page::Muse);
        assert_eq!(Page::parse(Some("t3")), Page::T3);
    }
}
