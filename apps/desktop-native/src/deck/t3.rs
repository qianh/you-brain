//! T3 页面的设备标签、各端点的 T3 页面、远程桌面和 Muse 嵌入、连接设置、设备改名
//! （对应 `apps/web/src/pages/deck-t3.tsx` 和 `active-device-context.tsx`）。
//!
//! 远程桌面和 Muse 暂时嵌网页里的对应部分（`/deck-part`），以后再换原生。

use std::time::Duration;

use futures::StreamExt;
use futures::channel::mpsc::UnboundedSender;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use gpui_webview::WebView;
use serde_json::{Value, json};

use super::endpoints::{self, AddError, DEVICE_PREFIX, Device, LOCAL_ID};
use super::ui::{self, Variant, color};
use super::windows::RemoteMode;
use super::{Deck, DeckEvent, Page, Pane, encode_query, keys, t3_frame_url};
use crate::topbar::Language;
use crate::web::bridge;

const DEVICE_POLL: Duration = Duration::from_secs(20);
/// 同时留着的 T3 页面（当前的和上一个），更早用过的切回时重新加载。
const T3_MOUNTED_MAX: usize = 2;
const TOAST_SHORT: Duration = Duration::from_secs(4);
const TOAST_LONG: Duration = Duration::from_secs(10);

/// 设备标签栏里的一项。
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Tab {
    pub id: String,
    pub name: String,
    pub url: String,
    pub kind: Kind,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Kind {
    Local,
    Manual,
    Device(Device),
}

impl Tab {
    pub(super) fn device(&self) -> Option<&Device> {
        match &self.kind {
            Kind::Device(device) => Some(device),
            _ => None,
        }
    }
}

fn touch_recent(recent: &mut Vec<String>, id: &str, max: usize) {
    recent.retain(|item| item != id);
    recent.insert(0, id.to_string());
    recent.truncate(max);
}

/// 嵌入的网页发给外壳的消息。
pub(super) enum PartMessage {
    MissionsReady,
    MuseReady,
    AlmaFolder(u64),
    /// 引用选择器选中了一条（`@/path/...md `）。
    RefInsert(String),
    /// 引用选择器关掉了。`literal`：在选择器里又敲了一个分号，是真要打分号。
    RefClose { literal: bool },
    /// T3 注入脚本的消息（哪个标签的）。
    T3 { tab: String, message: super::reference::T3Message },
    /// DSH 插件的消息（`uri` 是发消息的页面）。
    Dsh { uri: String, message: super::reference::DshMessage },
}

pub(super) struct Settings {
    local: Entity<InputState>,
    name: Entity<InputState>,
    url: Entity<InputState>,
    local_error: Option<&'static str>,
    add_error: Option<String>,
    _subscriptions: Vec<Subscription>,
}

pub(super) struct DeviceRename {
    device_id: String,
    name: String,
    input: Entity<InputState>,
    busy: bool,
    _subscription: Subscription,
}

pub(super) struct Toast {
    pub text: String,
    pub danger: bool,
    pub sequence: u64,
}

pub(super) struct T3Texts {
    pub local: &'static str,
    pub settings: &'static str,
    pub settings_hint: &'static str,
    pub connect: &'static str,
    pub cancel: &'static str,
    pub address: &'static str,
    pub remote_section: &'static str,
    pub device_hint: &'static str,
    pub tunnel_hint: &'static str,
    pub remove_endpoint: &'static str,
    pub remote_empty: &'static str,
    pub endpoint_name: &'static str,
    pub endpoint_name_placeholder: &'static str,
    pub endpoint_url: &'static str,
    pub add: &'static str,
    pub invalid_url: &'static str,
    pub duplicate_url: &'static str,
    pub limit: &'static str,
    pub connecting: &'static str,
    pub check_error: &'static str,
    pub unavailable: &'static str,
    pub wrong_service: &'static str,
    pub frame_blocked: &'static str,
    pub start_hint: &'static str,
    pub device_failed: &'static str,
    pub offline: &'static str,
    pub no_t3: &'static str,
    pub back_to_local: &'static str,
    pub retry: &'static str,
    pub rd_open: &'static str,
    pub browse_open: &'static str,
    pub browse_opening: &'static str,
    pub browse_opened: &'static str,
    pub browse_restart: &'static str,
    pub browse_failed: &'static str,
    pub rename_title: &'static str,
    pub rename_description: &'static str,
    pub rename_label: &'static str,
    pub rename_save: &'static str,
    pub rename_ok: &'static str,
    pub rename_failed: &'static str,
    pub rename_unsupported: &'static str,
    pub muse_settings: &'static str,
    pub muse_reconnect: &'static str,
}

pub(super) fn texts(language: Language) -> &'static T3Texts {
    const ZH: T3Texts = T3Texts {
        local: "本机",
        settings: "连接设置",
        settings_hint: "连接本机已有的 T3 Code Web 服务。默认地址为 http://127.0.0.1:3773/。",
        connect: "保存并连接",
        cancel: "取消",
        address: "T3 服务地址",
        remote_section: "远端 T3 端点",
        device_hint: "同一账号下已互信且允许查看 T3 的设备会自动出现在这里，无需映射端口。",
        tunnel_hint: "远端 T3 请先用 ssh -L 本地端口:127.0.0.1:远端T3端口 服务器 或 Tailscale 映射到本机回环端口，再在此添加。",
        remove_endpoint: "删除端点",
        remote_empty: "还没有添加远端端点。",
        endpoint_name: "名称",
        endpoint_name_placeholder: "例如 VPS、工作室 Mac",
        endpoint_url: "地址",
        add: "添加",
        invalid_url: "请输入本机 HTTP(S) 服务根地址，不含账号、参数或会话路径。",
        duplicate_url: "该地址已存在，请使用不同的本机回环地址或端口。",
        limit: "最多只能添加 {max} 个远端端点。",
        connecting: "正在连接 T3 Code…",
        check_error: "T3 页面连接失败，请重试。",
        unavailable: "无法连接 T3 Code。",
        wrong_service: "该地址没有提供 T3 Code 页面，请检查端口。",
        frame_blocked: "T3 服务禁止在指挥台内嵌入页面。",
        start_hint: "请确认 T3 Code 的 Web 服务已启动，或在连接设置中修改地址。",
        device_failed: "连不上这台设备的 T3：{reason}",
        offline: "「{name}」当前离线",
        no_t3: "「{name}」未开启「查看本机 T3」",
        back_to_local: "切回本机",
        retry: "重试",
        rd_open: "桌面画面协同：{name}",
        browse_open: "打开 {name} 的浏览器（localhost 等地址按 {name} 访问）",
        browse_opening: "正在打开 {name} 的浏览器…",
        browse_opened: "已在 {browser} 打开 {name} 的浏览器",
        browse_restart: "{name} 的浏览器窗口已开着但代理端口变了，请先关掉那个窗口再点一次",
        browse_failed: "打不开 {name} 的浏览器：{detail}",
        rename_title: "重命名「{name}」",
        rename_description: "名称保存在中转，所有设备（含手机和推送）都显示同一个名字。留空恢复设备自己上报的名字。",
        rename_label: "设备名称",
        rename_save: "保存",
        rename_ok: "已改名为「{name}」，所有设备同步生效",
        rename_failed: "改名失败：{reason}",
        rename_unsupported: "本机还没连上中转，暂时不能改名",
        muse_settings: "配对设置",
        muse_reconnect: "重新连接 Muse",
    };
    const EN: T3Texts = T3Texts {
        local: "This Mac",
        settings: "Connection settings",
        settings_hint: "Connect to the existing local T3 Code web server. The default address is http://127.0.0.1:3773/.",
        connect: "Save and connect",
        cancel: "Cancel",
        address: "T3 server address",
        remote_section: "Remote T3 endpoints",
        device_hint: "Trusted devices on this account appear here when T3 access is enabled. No port mapping is needed.",
        tunnel_hint: "For a remote T3, forward it to a local loopback port first with ssh -L localPort:127.0.0.1:remoteT3Port host or Tailscale, then add it here.",
        remove_endpoint: "Remove endpoint",
        remote_empty: "No remote endpoints added yet.",
        endpoint_name: "Name",
        endpoint_name_placeholder: "e.g. VPS, Studio Mac",
        endpoint_url: "Address",
        add: "Add",
        invalid_url: "Enter a local HTTP(S) server root address without credentials, parameters, or a session path.",
        duplicate_url: "This address is already configured. Use a different loopback address or port.",
        limit: "You can add up to {max} remote endpoints.",
        connecting: "Connecting to T3 Code…",
        check_error: "Could not connect the T3 page. Please retry.",
        unavailable: "Could not connect to T3 Code.",
        wrong_service: "This address does not serve T3 Code. Check the port.",
        frame_blocked: "The T3 server prevents embedding its page in the command deck.",
        start_hint: "Make sure the T3 Code web server is running, or change its address in connection settings.",
        device_failed: "Could not reach this device's T3: {reason}",
        offline: "“{name}” is offline",
        no_t3: "T3 viewing is off on “{name}”",
        back_to_local: "Switch to Local",
        retry: "Retry",
        rd_open: "Remote desktop: {name}",
        browse_open: "Open {name}'s browser (localhost and friends resolve on {name})",
        browse_opening: "Opening {name}'s browser…",
        browse_opened: "Opened {name}'s browser in {browser}",
        browse_restart: "{name}'s browser is already open with an old proxy port; close that window and click again",
        browse_failed: "Couldn't open {name}'s browser: {detail}",
        rename_title: "Rename {name}",
        rename_description: "The name is stored on the relay, so every device (including phones and alerts) shows the same name. Leave empty to use the name the device reports.",
        rename_label: "Device name",
        rename_save: "Save",
        rename_ok: "Renamed to {name} on all devices",
        rename_failed: "Rename failed: {reason}",
        rename_unsupported: "Not connected to the relay yet, so renaming isn’t available",
        muse_settings: "Pairing & settings",
        muse_reconnect: "Reconnect Muse",
    };
    match language {
        Language::Zh => &ZH,
        Language::En => &EN,
    }
}

/// 把 `{key}` 换成值。
pub(super) fn fill(template: &str, values: &[(&str, &str)]) -> String {
    let mut out = template.to_string();
    for (key, value) in values {
        out = out.replace(&format!("{{{key}}}"), value);
    }
    out
}

fn device_tab_id(device_id: &str) -> String {
    format!("{DEVICE_PREFIX}{device_id}")
}

/// T3 检查失败的原因 → 提示文字（`DeckT3EndpointPane`）。
fn failure_text(texts: &T3Texts, body: Option<&Value>, device: bool) -> String {
    let Some(body) = body else { return texts.check_error.to_string() };
    let reason = body.get("reason").and_then(Value::as_str).unwrap_or_default();
    if device {
        return fill(texts.device_failed, &[("reason", reason)]);
    }
    match reason {
        "not-t3" => texts.wrong_service.to_string(),
        "frame-blocked" => texts.frame_blocked.to_string(),
        _ => texts.unavailable.to_string(),
    }
}

impl Deck {
    // ---- 状态 ----

    pub(super) fn t3_texts(&self) -> &'static T3Texts {
        texts(self.language)
    }

    /// 读到偏好后：端点列表、当前设备、当前端点。
    pub(super) fn init_t3(&mut self) {
        let local = self.t3_url();
        self.endpoints = endpoints::parse(self.pref(keys::T3_ENDPOINTS), &local);
        self.active_device = self.pref(keys::ACTIVE_DEVICE).map(str::trim).filter(|id| !id.is_empty() && *id != LOCAL_ID).map(str::to_string);
        self.t3_active = match &self.active_device {
            Some(id) => device_tab_id(id),
            None => endpoints::resolve_active(self.pref(keys::T3_ACTIVE), &self.endpoints),
        };
    }

    /// 标签栏：本机、手动添加的端点、同账号设备（当前设备临时不在列表里也留着，显示离线）。
    pub(super) fn t3_tabs(&self) -> Vec<Tab> {
        let mut tabs = vec![Tab { id: LOCAL_ID.into(), name: self.t3_texts().local.into(), url: self.t3_url(), kind: Kind::Local }];
        tabs.extend(self.endpoints.iter().map(|item| Tab { id: item.id.clone(), name: item.name.clone(), url: item.url.clone(), kind: Kind::Manual }));
        let mut devices = self.devices.clone();
        if let Some(id) = &self.active_device {
            if !devices.iter().any(|device| &device.id == id) {
                let mut device = self.known_devices.get(id).cloned().unwrap_or(Device {
                    id: id.clone(),
                    name: id.clone(),
                    online: false,
                    can_t3: false,
                    can_rd: false,
                    can_browse: false,
                    can_todo: false,
                });
                device.online = false;
                devices.push(device);
            }
        }
        tabs.extend(devices.into_iter().map(|device| Tab {
            id: device_tab_id(&device.id),
            name: device.name.clone(),
            url: device.name.clone(),
            kind: Kind::Device(device),
        }));
        tabs
    }

    pub(super) fn active_tab(&self) -> Tab {
        let tabs = self.t3_tabs();
        tabs.iter().find(|tab| tab.id == self.t3_active).cloned().unwrap_or_else(|| tabs[0].clone())
    }

    /// 当前应该露出来的网页视图（只露一个）。
    pub(super) fn shown_webview(&self) -> Option<Entity<WebView>> {
        match self.page {
            Page::Dsh => self.dsh.webview().cloned(),
            Page::Missions | Page::Muse => self.parts.get(self.page.id()).cloned(),
            Page::T3 => self.t3_panes.get(&self.active_tab().id).and_then(Pane::webview).cloned(),
        }
    }

    pub(super) fn all_webviews(&self) -> Vec<Entity<WebView>> {
        let mut all: Vec<Entity<WebView>> = self.t3_panes.values().filter_map(Pane::webview).cloned().collect();
        all.extend(self.dsh.webview().cloned());
        all.extend(self.parts.values().cloned());
        all
    }

    // ---- 设备 ----

    pub(super) fn start_device_polling(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        cx.spawn_in(window, async move |this, cx| {
            loop {
                let Ok(client) = this.update(cx, |this, _| this.endpoint.client()) else { return };
                let result = cx.background_executor().spawn(async move { client.get_json("/api/dispatch/devices") }).await;
                if let Ok(body) = result {
                    let devices = endpoints::parse_devices(&body);
                    if this.update_in(cx, |this, window, cx| this.apply_devices(devices, window, cx)).is_err() {
                        return;
                    }
                }
                cx.background_executor().timer(DEVICE_POLL).await;
            }
        })
        .detach();
    }

    fn apply_devices(&mut self, devices: Vec<Device>, window: &mut Window, cx: &mut Context<Self>) {
        for device in &devices {
            self.known_devices.insert(device.id.clone(), device.clone());
        }
        let first = !self.devices_loaded;
        self.devices_loaded = true;
        if self.devices == devices && !first {
            return;
        }
        self.devices = devices;
        if self.overview.is_some() {
            self.show_overview(window, cx);
        }
        // 当前设备的名字这时才知道（启动时只记着编号）：告诉外壳更新顶栏上的设备名。
        if let Some(id) = self.active_device.clone() {
            let name = self.known_devices.get(&id).map(|device| device.name.clone()).unwrap_or_else(|| id.clone());
            cx.emit(DeckEvent::Device { id: Some(id), name: Some(name) });
        }
        // 启动时记着的设备已离线（或不在了）就回本机；运行中切过去后掉线不跳走。
        if first && self.prefs_loaded {
            self.resolve_startup_device(window, cx);
        }
        self.after_t3_change(window, cx);
    }

    pub(super) fn resolve_startup_device(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(id) = self.active_device.clone() {
            let online = self.devices.iter().any(|device| device.id == id && device.online);
            if !online {
                self.set_active_device(None, cx);
                if self.t3_active.starts_with(DEVICE_PREFIX) {
                    self.t3_active = LOCAL_ID.to_string();
                }
                self.after_t3_change(window, cx);
            }
        }
    }

    /// 记下全局当前设备并告诉外壳（TODO 跟着换）。
    fn set_active_device(&mut self, id: Option<String>, cx: &mut Context<Self>) {
        if self.active_device == id {
            return;
        }
        self.active_device = id.clone();
        self.save_pref(keys::ACTIVE_DEVICE, Some(id.clone().unwrap_or_else(|| LOCAL_ID.to_string())), cx);
        let name = id.as_ref().map(|id| self.known_devices.get(id).map(|device| device.name.clone()).unwrap_or_else(|| id.clone()));
        cx.emit(DeckEvent::Device { id, name });
    }

    /// TODO 页换了设备：指挥台跟着换（`globalDeviceId` 的同步）。
    pub fn follow_device(&mut self, id: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        if self.active_device == id {
            return;
        }
        self.active_device = id.clone();
        match id {
            Some(id) => self.t3_active = device_tab_id(&id),
            None if self.t3_active.starts_with(DEVICE_PREFIX) => self.t3_active = LOCAL_ID.to_string(),
            None => {}
        }
        self.after_t3_change(window, cx);
    }

    pub fn current_device(&self) -> Option<(Option<String>, Option<String>)> {
        let id = self.active_device.clone();
        let name = id.as_ref().map(|id| self.known_devices.get(id).map(|device| device.name.clone()).unwrap_or_else(|| id.clone()));
        Some((id, name))
    }

    /// 点标签（`selectEndpoint`）。
    pub(super) fn select_tab(&mut self, tab: Tab, window: &mut Window, cx: &mut Context<Self>) {
        match &tab.kind {
            Kind::Device(device) => {
                self.t3_active = tab.id.clone();
                self.set_active_device(Some(device.id.clone()), cx);
                // 只开了远程桌面的设备，点它就开远程桌面窗口。
                if device.online && !device.can_t3 && device.can_rd {
                    cx.emit(DeckEvent::OpenRemote { device: device.id.clone(), name: device.name.clone(), mode: RemoteMode::Control });
                }
            }
            _ => {
                self.t3_active = tab.id.clone();
                self.save_pref(keys::T3_ACTIVE, Some(tab.id.clone()), cx);
                self.set_active_device(None, cx);
            }
        }
        self.after_t3_change(window, cx);
    }

    pub(super) fn handle_part_message(&mut self, message: PartMessage, window: &mut Window, cx: &mut Context<Self>) {
        self.handle_ref_message(message, window, cx);
    }

    /// 换了端点或设备后：加载要显示的页面、更新网页视图。
    pub(super) fn after_t3_change(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.ensure_page(window, cx);
        self.sync_webviews(window, cx);
        cx.notify();
    }

    // ---- T3 页面 ----

    /// T3 停在当前端点上时加载它的页面（第一次显示才加载，切走只隐藏，最多留两个）。
    pub(super) fn ensure_t3(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let tab = self.active_tab();
        if let Some(device) = tab.device() {
            if !device.online || !device.can_t3 {
                return;
            }
        }
        touch_recent(&mut self.t3_recent, &tab.id, T3_MOUNTED_MAX);
        let recent = self.t3_recent.clone();
        self.t3_panes.retain(|id, _| recent.contains(id));
        self.t3_ready.retain(|id| recent.contains(id));
        if !self.t3_panes.contains_key(&tab.id) {
            self.load_t3(&tab, window, cx);
        }
    }

    /// 本机、手动端点先问 daemon T3 起没起（`/api/deck/t3`）；远端设备经设备间隧道（`/api/deck/t3/device`）。
    pub(super) fn load_t3(&mut self, tab: &Tab, window: &mut Window, cx: &mut Context<Self>) {
        let id = tab.id.clone();
        self.t3_panes.insert(id.clone(), Pane::Checking);
        self.t3_ready.remove(&id);
        let device = tab.device().map(|device| device.id.clone());
        let path = match &device {
            Some(device) => format!("/api/deck/t3/device?id={}", encode_query(device)),
            None => format!("/api/deck/t3?url={}", encode_query(&tab.url)),
        };
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move { client.get_json(&path) });
        cx.spawn_in(window, async move |this, cx| {
            let result = read.await;
            let _ = this.update_in(cx, |this, window, cx| {
                // 已经被挤掉（切到别的端点又切了一个）就不用了。
                if !this.t3_panes.contains_key(&id) {
                    return;
                }
                let texts = this.t3_texts();
                let body = result.ok();
                let src = match (&device, body.as_ref()) {
                    (Some(_), Some(body)) if body.get("state").and_then(Value::as_str) == Some("ready") => {
                        body.get("frameUrl").and_then(Value::as_str).map(str::to_string)
                    }
                    (None, Some(body)) => t3_frame_url(body),
                    _ => None,
                };
                let pane = match src {
                    Some(src) => {
                        // 深链要打开某个会话时直接加载它。
                        let load = if this.thread_pending_for(&id) { this.take_thread_src(&src).unwrap_or_else(|| src.clone()) } else { src.clone() };
                        let radius = crate::glass::webview_radius(this.palette);
                        match super::reference::build_t3_webview(&load, id.clone(), radius, this.part_sender.clone(), window, cx) {
                        Ok(webview) => Pane::Ready { url: src, webview },
                        Err(error) => Pane::Failed(error),
                        }
                    }
                    None => Pane::Failed(failure_text(texts, body.as_ref(), device.is_some())),
                };
                this.t3_panes.insert(id, pane);
                this.sync_webviews(window, cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn retry_t3(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let tab = self.active_tab();
        self.t3_panes.remove(&tab.id);
        self.ensure_t3(window, cx);
        self.sync_webviews(window, cx);
    }

    /// 工具栏的重新加载：重载当前端点的 T3。
    pub(super) fn reload_t3(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let id = self.active_tab().id;
        match self.t3_panes.get(&id) {
            Some(Pane::Ready { webview, .. }) => {
                let _ = webview.read(cx).raw().reload();
            }
            _ => self.retry_t3(window, cx),
        }
    }

    // ---- 嵌入的网页（Muse） ----

    pub(super) fn part_url(&self, query: &str) -> String {
        // 外壳已经确认过主题时，嵌入网页直接按它起步，不用等页面加载完再收事件。
        let theme = if self.theme_known { format!("&theme={}", self.theme_choice) } else { String::new() };
        format!("{}/deck-part?{query}&embedded=1{theme}", self.web_origin)
    }

    pub(super) fn ensure_part(&mut self, key: &str, query: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.parts.contains_key(key) {
            return;
        }
        let url = self.part_url(query);
        let transparent = matches!(key, "missions" | "muse");
        match build_part_webview(&url, &self.web_origin, self.part_sender.clone(), transparent, window, cx) {
            Ok(webview) => {
                crate::mac::round_webview(webview.read(cx).raw(), crate::glass::webview_radius(self.palette));
                self.parts.insert(key.to_string(), webview);
            }
            Err(error) => self.show_toast(error, true, cx),
        }
    }

    /// 给嵌入的网页发指令（`you-brain:deck-part` 事件）。
    pub(super) fn part_command(&self, key: &str, command: &str, cx: &mut Context<Self>) {
        if let Some(webview) = self.parts.get(key) {
            let script = crate::app::page_event("you-brain:deck-part", &json!(command));
            webview.update(cx, |webview, _| {
                let _ = webview.raw().evaluate_script(&script);
            });
        }
    }

    pub(super) fn pick_alma_folder(&mut self, id: u64, cx: &mut Context<Self>) {
        let Some(view) = self.parts.get("missions").cloned() else { return };
        let origin = json!(self.web_origin);
        let reply = move |result: Result<Value, String>, cx: &mut Context<Self>| {
            let script = bridge::settle_script(id, &result);
            // 不向导航后变成另一来源的文档发送本机路径。
            let guarded = format!("if (location.origin === {origin} && location.pathname === '/deck-part') {{ {script} }}");
            let _ = view.read(cx).raw().evaluate_script(&guarded);
        };
        if self.picking_folder || !self.visible || self.page != Page::Missions {
            return reply(Ok(Value::Null), cx);
        }
        self.picking_folder = true;
        let generation = self.missions_generation;
        let picked = cx.prompt_for_paths(PathPromptOptions {
            files: false, directories: true, multiple: false, prompt: None,
        });
        cx.spawn(async move |this, cx| {
            let result = match picked.await {
                Ok(Ok(paths)) => Ok(bridge::picked(paths, false)),
                Ok(Err(_)) => Err("无法打开目录选择器".into()),
                Err(_) => Ok(Value::Null),
            };
            let _ = this.update(cx, |this, cx| {
                this.picking_folder = false;
                if generation == this.missions_generation {
                    let active = this.visible && this.page == Page::Missions;
                    reply(if active { result } else { Ok(Value::Null) }, cx);
                }
            });
        }).detach();
    }

    pub(super) fn push_part_glass(&self, key: &str, cx: &mut Context<Self>) {
        let Some(view) = self.parts.get(key) else { return };
        let script = crate::app::page_event("you-brain:deck-glass", &json!({
            "mode": self.palette.glass.as_str(), "enabled": crate::glass::enabled(),
        }));
        let _ = view.read(cx).raw().evaluate_script(&script);
    }

    pub(super) fn sync_webview_radii(&self, cx: &App) {
        let radius = crate::glass::webview_radius(self.palette);
        for webview in self.all_webviews() {
            crate::mac::round_webview(webview.read(cx).raw(), radius);
        }
    }

    /// 主题跟着外壳换（嵌入的网页自己读不到外壳的主题切换）。`value` 是用户的选择（可能是 `system`），
    /// `resolved` 是实际生效的主题：T3、DSH 只认它，`system` 时要按系统深浅换成 `light` / `dark`。
    pub fn set_theme(&mut self, value: &str, resolved: &str, cx: &mut Context<Self>) {
        let glass = crate::glass::enabled().then_some(self.palette.glass);
        let changed = self.theme_choice != value || self.theme_resolved != resolved || !self.theme_known || glass != self.guest_glass;
        self.guest_glass = glass;
        self.theme_choice = value.to_string();
        self.theme_resolved = resolved.to_string();
        self.theme_known = true;
        let script = crate::app::page_event("you-brain:set-theme", &json!(value));
        for webview in self.parts.values().chain(self.picker_webview()) {
            webview.update(cx, |webview, _| {
                let _ = webview.raw().evaluate_script(&script);
            });
        }
        if changed {
            self.push_t3_theme(None, cx);
            self.push_dsh_theme(cx);
            self.push_part_glass("missions", cx);
            self.push_part_glass("muse", cx);
            self.sync_webview_radii(cx);
        }
    }

    // ---- 设备浏览器 ----

    pub(super) fn open_browser(&mut self, device: &Device, url: Option<&str>, cx: &mut Context<Self>) {
        if self.browser_opening.is_some() {
            return;
        }
        self.browser_opening = Some(device.id.clone());
        let name = device.name.clone();
        let mut body = json!({ "deviceId": device.id, "name": name });
        if let Some(url) = url {
            body["url"] = json!(url);
        }
        let client = self.endpoint.client();
        let send = cx.background_executor().spawn(async move { client.send_json("POST", "/api/deck/browser", &body) });
        cx.spawn(async move |this, cx| {
            let result = send.await;
            let _ = this.update(cx, |this, cx| {
                this.browser_opening = None;
                let texts = this.t3_texts();
                match result {
                    Ok(body) if body.get("restartRequired").and_then(Value::as_bool) == Some(true) => {
                        this.show_toast(fill(texts.browse_restart, &[("name", &name)]), true, cx)
                    }
                    Ok(body) => {
                        let browser = body.get("browser").and_then(Value::as_str).unwrap_or_default().to_string();
                        this.show_toast(fill(texts.browse_opened, &[("name", &name), ("browser", &browser)]), false, cx)
                    }
                    Err(error) => this.show_toast(fill(texts.browse_failed, &[("name", &name), ("detail", &error)]), true, cx),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    // ---- 提示条 ----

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

    pub(super) fn toast_view(&self, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let toast = self.toast.as_ref()?;
        let palette = self.palette;
        let size = window.viewport_size();
        let card = div()
            .id("deck-toast")
            .occlude()
            .max_w(px(480.0))
            .flex()
            .flex_row()
            .items_center()
            .gap(px(8.0))
            .py(px(8.0))
            .px(px(12.0))
            .rounded(px(10.0))
            .border_1()
            .border_color(color(palette.border_strong))
            .bg(crate::glass::floating(palette))
            .text_size(px(12.0))
            .text_color(color(if toast.danger { palette.danger_text } else { palette.text }))
            .shadow(vec![BoxShadow {
                color: color(palette.shadow_pop).into(),
                offset: point(px(0.0), px(10.0)),
                blur_radius: px(30.0),
                spread_radius: px(0.0),
                inset: false,
            }])
            .cursor_pointer()
            .child(div().size(px(6.0)).rounded_full().flex_none().bg(color(if toast.danger { palette.danger } else { palette.success })))
            .child(toast.text.clone())
            .on_click(cx.listener(|this, _, _, cx| {
                this.toast = None;
                cx.notify();
            }));
        Some(
            deferred(
                anchored().position(point(px(0.0), size.height - px(64.0))).child(div().w(size.width).flex().justify_center().child(card)),
            )
            .with_priority(11),
        )
    }

    // ---- 连接设置 ----

    pub(super) fn open_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let texts = self.t3_texts();
        let local_url = self.t3_url();
        let local = cx.new(|cx| InputState::new(window, cx).placeholder(super::DEFAULT_T3_URL).default_value(local_url));
        let name = cx.new(|cx| InputState::new(window, cx).placeholder(texts.endpoint_name_placeholder));
        let url = cx.new(|cx| InputState::new(window, cx).placeholder("http://127.0.0.1:3774/"));
        let subscriptions = vec![
            cx.subscribe_in(&local, window, |this, _, event: &InputEvent, window, cx| match event {
                InputEvent::PressEnter { .. } => this.save_local_url(window, cx),
                InputEvent::Change => {
                    if let Some(settings) = &mut this.settings {
                        settings.local_error = None;
                    }
                    cx.notify();
                }
                _ => cx.notify(),
            }),
            cx.subscribe_in(&name, window, |this, _, event: &InputEvent, window, cx| this.add_field_event(event, window, cx)),
            cx.subscribe_in(&url, window, |this, _, event: &InputEvent, window, cx| this.add_field_event(event, window, cx)),
        ];
        local.update(cx, |input, cx| input.focus(window, cx));
        self.settings = Some(Settings { local, name, url, local_error: None, add_error: None, _subscriptions: subscriptions });
        self.sync_webviews(window, cx);
        cx.notify();
    }

    fn add_field_event(&mut self, event: &InputEvent, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            InputEvent::PressEnter { .. } => self.add_endpoint(window, cx),
            InputEvent::Change => {
                if let Some(settings) = &mut self.settings {
                    settings.add_error = None;
                }
                cx.notify();
            }
            _ => cx.notify(),
        }
    }

    pub(super) fn close_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.settings = None;
        self.sync_webviews(window, cx);
        cx.notify();
    }

    fn save_local_url(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let texts = self.t3_texts();
        let duplicate_check = self.endpoints.clone();
        let Some(settings) = &mut self.settings else { return };
        let draft = settings.local.read(cx).value().to_string();
        let Some(next) = endpoints::normalize_url(&draft) else {
            settings.local_error = Some(texts.invalid_url);
            cx.notify();
            return;
        };
        if endpoints::is_duplicate(&next, &duplicate_check) {
            settings.local_error = Some(texts.duplicate_url);
            cx.notify();
            return;
        }
        self.save_pref(keys::T3_URL, Some(next), cx);
        self.settings = None;
        // 本机端点重新连接（不在本机端点上时下次切过去再加载）。
        self.t3_panes.remove(LOCAL_ID);
        self.t3_recent.retain(|id| id != LOCAL_ID);
        self.after_t3_change(window, cx);
    }

    fn add_endpoint(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let local_url = self.t3_url();
        let texts = self.t3_texts();
        let Some(settings) = &mut self.settings else { return };
        let name = settings.name.read(cx).value().to_string();
        let url = settings.url.read(cx).value().to_string();
        match endpoints::add(&self.endpoints, &name, &url, &local_url) {
            Ok(next) => {
                settings.name.update(cx, |input, cx| input.set_value("", window, cx));
                settings.url.update(cx, |input, cx| input.set_value("", window, cx));
                settings.add_error = None;
                self.endpoints = next;
                let stored = endpoints::serialize(&self.endpoints);
                self.save_pref(keys::T3_ENDPOINTS, Some(stored), cx);
            }
            Err(error) => {
                settings.add_error = Some(match error {
                    AddError::InvalidUrl => texts.invalid_url.to_string(),
                    AddError::DuplicateUrl => texts.duplicate_url.to_string(),
                    AddError::Limit => fill(texts.limit, &[("max", &endpoints::MAX_ENDPOINTS.to_string())]),
                });
            }
        }
        cx.notify();
    }

    fn remove_endpoint(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.endpoints.retain(|item| item.id != id);
        let stored = endpoints::serialize(&self.endpoints);
        self.save_pref(keys::T3_ENDPOINTS, Some(stored), cx);
        self.t3_panes.remove(id);
        self.t3_recent.retain(|item| item != id);
        if self.t3_active == id {
            self.t3_active = LOCAL_ID.to_string();
            self.save_pref(keys::T3_ACTIVE, Some(LOCAL_ID.to_string()), cx);
            self.set_active_device(None, cx);
        }
        self.after_t3_change(window, cx);
    }

    pub(super) fn settings_dialog(&self, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let settings = self.settings.as_ref()?;
        let palette = self.palette;
        let texts = self.t3_texts();
        let input = |state: &Entity<InputState>| Input::new(state).appearance(false).px_0().text_size(px(12.0)).text_color(color(palette.text));
        let focused = |state: &Entity<InputState>| state.read(cx).focus_handle(cx).is_focused(window);
        let mut local = div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(ui::field_label(texts.address, palette))
            .child(ui::field(focused(&settings.local), settings.local_error.is_some(), palette).child(input(&settings.local)));
        if let Some(error) = settings.local_error {
            local = local.child(div().text_size(px(11.0)).text_color(color(palette.danger_text)).child(error));
        }
        let mut list = div().flex().flex_col().gap(px(6.0));
        if self.endpoints.is_empty() {
            list = list.child(div().text_color(color(palette.text_3)).child(texts.remote_empty));
        }
        for endpoint in &self.endpoints {
            let id = endpoint.id.clone();
            list = list.child(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .py(px(6.0))
                    .px(px(10.0))
                    .rounded(px(8.0))
                    .bg(color(palette.surface_2))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .child(div().font_weight(FontWeight::SEMIBOLD).overflow_hidden().text_ellipsis().whitespace_nowrap().child(endpoint.name.clone()))
                            .child(div().text_size(px(11.0)).text_color(color(palette.text_3)).font_family("Menlo").child(endpoint.url.clone())),
                    )
                    .child(
                        ui::tool_button(SharedString::from(format!("ep-remove-{id}")), "trash", palette, palette.danger_text, palette.danger_soft)
                            .tooltip_label(texts.remove_endpoint)
                            .on_click(cx.listener(move |this, _, window, cx| this.remove_endpoint(&id, window, cx))),
                    ),
            );
        }
        let full = self.endpoints.len() >= endpoints::MAX_ENDPOINTS;
        let add_button = ui::button_with_icon("ep-add", "plus", texts.add, Variant::Secondary, true, palette)
            .mt(px(18.0))
            .h(px(28.0))
            .when(full, |button| button.opacity(0.45))
            .on_click(cx.listener(move |this, _, window, cx| {
                if !full {
                    this.add_endpoint(window, cx);
                }
            }));
        let add_fields = div()
            .flex()
            .flex_row()
            .items_start()
            .gap(px(8.0))
            .child(
                div()
                    .flex_basis(px(0.0))
                    .flex_grow(0.85)
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(ui::field_label(texts.endpoint_name, palette))
                    .child(ui::field(focused(&settings.name), false, palette).child(input(&settings.name))),
            )
            .child(
                div()
                    .flex_basis(px(0.0))
                    .flex_grow(1.35)
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(ui::field_label(texts.endpoint_url, palette))
                    .child(ui::field(focused(&settings.url), settings.add_error.is_some(), palette).child(input(&settings.url))),
            )
            .child(add_button);
        let mut remote = div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .pt(px(12.0))
            .border_t_1()
            .border_color(color(palette.border))
            .child(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_between()
                    .child(div().text_size(px(13.0)).font_weight(FontWeight::SEMIBOLD).child(texts.remote_section))
                    .child(
                        div()
                            .text_size(px(11.0))
                            .text_color(color(palette.text_3))
                            .child(format!("{}/{}", self.endpoints.len(), endpoints::MAX_ENDPOINTS)),
                    ),
            )
            .child(div().line_height(px(18.0)).text_color(color(palette.text_2)).child(texts.device_hint))
            .child(div().line_height(px(18.0)).text_color(color(palette.text_2)).child(texts.tunnel_hint))
            .child(list)
            .child(add_fields);
        if let Some(error) = &settings.add_error {
            remote = remote.child(div().text_size(px(11.0)).text_color(color(palette.danger_text)).child(error.clone()));
        }
        let body = div().flex().flex_col().gap(px(16.0)).child(local).child(remote);
        let footer = div()
            .child(ui::button("settings-cancel", texts.cancel, Variant::Ghost, false, palette).on_click(
                cx.listener(|this, _, window, cx| this.close_settings(window, cx)),
            ))
            .child(ui::button("settings-connect", texts.connect, Variant::Primary, false, palette).on_click(
                cx.listener(|this, _, window, cx| this.save_local_url(window, cx)),
            ));
        let deck = cx.entity().downgrade();
        Some(ui::modal(
            "t3-settings",
            window,
            palette,
            ui::DialogParts {
                title: texts.settings.into(),
                description: Some(texts.settings_hint.into()),
                body: Some(body.into_any_element()),
                footer,
                wide: true,
            },
            move |window, cx| {
                let _ = deck.update(cx, |this, cx| this.close_settings(window, cx));
            },
        ))
    }

    // ---- 设备改名 ----

    fn start_device_rename(&mut self, device: &Device, window: &mut Window, cx: &mut Context<Self>) {
        let input = cx.new(|cx| InputState::new(window, cx).default_value(device.name.clone()));
        let subscription = cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { .. } => this.submit_device_rename(window, cx),
            _ => cx.notify(),
        });
        input.update(cx, |input, cx| input.focus(window, cx));
        self.device_rename = Some(DeviceRename { device_id: device.id.clone(), name: device.name.clone(), input, busy: false, _subscription: subscription });
        self.sync_webviews(window, cx);
        cx.notify();
    }

    fn close_device_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.device_rename = None;
        self.sync_webviews(window, cx);
        cx.notify();
    }

    fn submit_device_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(rename) = &mut self.device_rename else { return };
        if rename.busy {
            return;
        }
        let name: String = endpoints::clean_device_name(&rename.input.read(cx).value()).chars().take(endpoints::DEVICE_NAME_MAX).collect();
        if name == rename.name {
            self.close_device_rename(window, cx);
            return;
        }
        rename.busy = true;
        let device_id = rename.device_id.clone();
        let body = json!({ "deviceId": device_id, "name": name });
        let client = self.endpoint.client();
        let send = cx.background_executor().spawn(async move { client.send_json("POST", "/api/dispatch/devices/rename", &body) });
        cx.spawn_in(window, async move |this, cx| {
            let result = send.await;
            let _ = this.update_in(cx, |this, window, cx| {
                let texts = this.t3_texts();
                match result {
                    Ok(body) => {
                        let devices = endpoints::parse_devices(&body);
                        let saved = devices.iter().find(|device| device.id == device_id).map(|device| device.name.clone()).unwrap_or(name);
                        this.show_toast(fill(texts.rename_ok, &[("name", &saved)]), false, cx);
                        this.device_rename = None;
                        this.apply_devices(devices, window, cx);
                        // 名字变了，外壳 TODO 分段上的设备名也要跟着变。
                        if this.active_device.as_deref() == Some(device_id.as_str()) {
                            cx.emit(DeckEvent::Device { id: Some(device_id.clone()), name: Some(saved) });
                        }
                    }
                    Err(error) => {
                        let reason = error.trim().to_string();
                        let text = if reason.is_empty() { texts.rename_unsupported.to_string() } else { fill(texts.rename_failed, &[("reason", &reason)]) };
                        this.show_toast(text, true, cx);
                        if let Some(rename) = &mut this.device_rename {
                            rename.busy = false;
                        }
                    }
                }
                this.sync_webviews(window, cx);
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    pub(super) fn device_rename_dialog(&self, window: &Window, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let rename = self.device_rename.as_ref()?;
        let palette = self.palette;
        let texts = self.t3_texts();
        let focused = rename.input.read(cx).focus_handle(cx).is_focused(window);
        let body = div()
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(ui::field_label(texts.rename_label, palette))
            .child(ui::field(focused, false, palette).child(
                Input::new(&rename.input).appearance(false).px_0().text_size(px(12.0)).text_color(color(palette.text)),
            ));
        let footer = div()
            .child(ui::button("rename-cancel", texts.cancel, Variant::Ghost, false, palette).on_click(
                cx.listener(|this, _, window, cx| this.close_device_rename(window, cx)),
            ))
            .child(
                ui::button("rename-save", texts.rename_save, Variant::Primary, false, palette)
                    .when(rename.busy, |button| button.opacity(0.6))
                    .on_click(cx.listener(|this, _, window, cx| this.submit_device_rename(window, cx))),
            );
        let deck = cx.entity().downgrade();
        Some(ui::modal(
            "device-rename",
            window,
            palette,
            ui::DialogParts {
                title: fill(texts.rename_title, &[("name", &rename.name)]).into(),
                description: Some(texts.rename_description.into()),
                body: Some(body.into_any_element()),
                footer,
                wide: false,
            },
            move |window, cx| {
                let _ = deck.update(cx, |this, cx| this.close_device_rename(window, cx));
            },
        ))
    }

    // ---- 画面 ----

    /// 标题栏里的设备下拉：当前设备（图标、在线点、名字），点开列出本机、手动端点和同账号设备。
    pub(super) fn device_picker(&self, compact: bool, cx: &mut Context<Self>) -> Div {
        let palette = self.palette;
        let tab = self.active_tab();
        let device = tab.device().cloned();
        let online = device.as_ref().is_none_or(|device| device.online);
        let button = div()
            .id("deck-device")
            .flex_none()
            .flex()
            .flex_row()
            .items_center()
            .gap(px(6.0))
            .h(px(30.0))
            .max_w(px(if compact { 130.0 } else { 220.0 }))
            .pl(px(10.0))
            .pr(px(8.0))
            .rounded(px(8.0))
            .border_1()
            .border_color(color(if self.device_menu { palette.accent } else { palette.border }))
            .bg(crate::glass::floating(palette))
            .text_size(px(12.0))
            .font_weight(FontWeight::MEDIUM)
            .text_color(color(palette.text))
            .cursor_pointer()
            .hover(|button| button.border_color(color(palette.border_strong)))
            .child(ui::icon(kind_icon(&tab.kind), 14.0, palette.text_2))
            .child(div().size(px(7.0)).rounded_full().flex_none().bg(color(if online { palette.success } else { palette.text_3 })))
            .child(div().min_w_0().overflow_hidden().text_ellipsis().whitespace_nowrap().child(tab.name.clone()))
            .child(ui::icon("chevron-down", 14.0, palette.text_3))
            .on_click(cx.listener(|this, _, _, cx| {
                // 菜单开着时按下按钮，先由菜单的「点到外面」收起；这次点击不要再把它打开。
                if this.device_menu_closed.is_some_and(|at| at.elapsed() < std::time::Duration::from_millis(300)) {
                    return;
                }
                this.device_menu = !this.device_menu;
                cx.notify();
            }));
        let mut wrapper = div().flex_none().flex().flex_col().child(button);
        if self.device_menu {
            // 画在覆盖层上，盖在 T3 网页视图上方；从按钮下方 6px 处展开。
            let menu = anchored()
                .position_mode(AnchoredPositionMode::Local)
                .position(point(px(0.0), px(36.0)))
                .snap_to_window_with_margin(px(8.0))
                .child(self.device_menu_view(cx));
            wrapper = wrapper.child(deferred(menu).with_priority(3));
        }
        wrapper
    }

    fn close_device_menu(&mut self, cx: &mut Context<Self>) {
        self.device_menu = false;
        self.device_menu_closed = Some(std::time::Instant::now());
        cx.notify();
    }

    fn device_menu_view(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let palette = self.palette;
        let texts = self.t3_texts();
        let zh = self.language == Language::Zh;
        let shown = self.active_tab().id;
        let mut menu = div()
            .id("deck-device-menu")
            .occlude()
            .w(px(390.0))
            .flex()
            .flex_col()
            .p(px(4.0))
            .rounded(px(12.0))
            .border_1()
            .border_color(color(palette.border_strong))
            .bg(crate::glass::floating(palette))
            .text_size(px(12.0))
            .text_color(color(palette.text))
            .shadow(vec![BoxShadow {
                color: color(palette.shadow_pop).into(),
                offset: point(px(0.0), px(10.0)),
                blur_radius: px(30.0),
                spread_radius: px(0.0),
                inset: false,
            }])
            .on_mouse_down_out(cx.listener(|this, _, _, cx| this.close_device_menu(cx)))
            .child(
                div()
                    .px(px(8.0))
                    .pt(px(6.0))
                    .pb(px(4.0))
                    .text_size(px(11.0))
                    .text_color(color(palette.text_3))
                    .child(if zh { "切换设备" } else { "Switch device" }),
            );
        for (index, tab) in self.t3_tabs().into_iter().enumerate() {
            let selected = tab.id == shown;
            let device = tab.device().cloned();
            let online = device.as_ref().is_none_or(|device| device.online);
            let status = match (&tab.kind, &device) {
                (Kind::Local, _) => if zh { "本机" } else { "This Mac" },
                (Kind::Manual, _) => if zh { "端点" } else { "Endpoint" },
                (_, Some(device)) if !device.online => if zh { "离线" } else { "Offline" },
                (_, Some(device)) if !device.can_t3 => if zh { "未开 T3" } else { "No T3" },
                _ => if zh { "在线" } else { "Online" },
            };
            let click_tab = tab.clone();
            let mut row = div()
                .id(("deck-device-row", index))
                .group(SharedString::from(format!("deck-device-row-{index}")))
                .flex()
                .flex_row()
                .items_center()
                .gap(px(8.0))
                .h(px(36.0))
                .px(px(8.0))
                .rounded(px(8.0))
                .cursor_pointer()
                .when(selected, |row| row.bg(color(palette.accent_soft)))
                .when(!selected, |row| row.hover(|row| row.bg(color(palette.hover))))
                .when(!online, |row| row.opacity(0.7))
                .child(ui::icon(kind_icon(&tab.kind), 16.0, if selected { palette.accent } else { palette.text_2 }))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .overflow_hidden()
                        .text_ellipsis()
                        .whitespace_nowrap()
                        .font_weight(if selected { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
                        .child(tab.name.clone()),
                )
                .child(
                    div()
                        .flex_none()
                        .flex()
                        .flex_row()
                        .items_center()
                        .gap(px(4.0))
                        .text_size(px(11.0))
                        .text_color(color(palette.text_3))
                        .when(device.is_some(), |line| {
                            line.child(div().size(px(6.0)).rounded_full().bg(color(if online { palette.success } else { palette.text_3 })))
                        })
                        .child(status),
                )
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.close_device_menu(cx);
                    this.select_tab(click_tab.clone(), window, cx);
                }));
            if let Some(device) = device {
                if device.online && device.can_browse {
                    let target = device.clone();
                    let opening = self.browser_opening.as_deref() == Some(device.id.as_str());
                    let tip = fill(if opening { texts.browse_opening } else { texts.browse_open }, &[("name", &device.name)]);
                    row = row.child(
                        ui::tool_button(SharedString::from(format!("menu-browse-{}", device.id)), "globe", palette, palette.accent, palette.accent_soft)
                            .tooltip_label(tip)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                cx.stop_propagation();
                                this.close_device_menu(cx);
                                this.open_browser(&target, None, cx);
                            })),
                    );
                }
                if device.online && device.can_rd {
                    for mode in RemoteMode::ALL {
                        let target = device.clone();
                        row = row.child(
                            ui::tool_button(SharedString::from(format!("menu-{}-{}", mode.icon(), device.id)), mode.icon(), palette, palette.accent, palette.accent_soft)
                                .tooltip_label(format!("{} · {}", mode.label(zh), device.name))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    cx.stop_propagation();
                                    this.close_device_menu(cx);
                                    cx.emit(DeckEvent::OpenRemote { device: target.id.clone(), name: target.name.clone(), mode });
                                })),
                        );
                    }
                }
                let target = device.clone();
                row = row.child(
                    ui::tool_button(SharedString::from(format!("menu-rename-{}", device.id)), "pencil", palette, palette.accent, palette.accent_soft)
                        .tooltip_label(texts.rename_title)
                        .on_click(cx.listener(move |this, _, window, cx| {
                            cx.stop_propagation();
                            this.close_device_menu(cx);
                            this.start_device_rename(&target, window, cx);
                        })),
                );
            }
            menu = menu.child(row);
        }
        menu.child(div().h(px(1.0)).mx(px(4.0)).my(px(4.0)).bg(color(palette.border))).child(
            ui::button_with_icon("deck-overview", "grid", if zh { "设备总览" } else { "Device overview" }, Variant::Ghost, false, palette)
                .justify_start()
                .on_click(cx.listener(|this, _, window, cx| {
                    this.close_device_menu(cx);
                    this.show_overview(window, cx);
                })),
        ).child(
            div()
                .id("deck-device-settings")
                .flex()
                .flex_row()
                .items_center()
                .gap(px(8.0))
                .h(px(34.0))
                .px(px(8.0))
                .rounded(px(8.0))
                .cursor_pointer()
                .text_color(color(palette.text_2))
                .hover(|row| row.bg(color(palette.hover)).text_color(color(palette.text)))
                .child(ui::icon("plus", 16.0, palette.text_2))
                .child(if zh { "添加端点、连接设置…" } else { "Add endpoint, connection settings…" })
                .on_click(cx.listener(|this, _, window, cx| {
                    this.close_device_menu(cx);
                    this.open_settings(window, cx);
                })),
        )
    }

    /// 当前端点的内容：T3 页面，或离线、没开 T3、连不上的提示。
    pub(super) fn t3_body(&self, cx: &mut Context<Self>) -> AnyElement {
        let palette = self.palette;
        let texts = self.t3_texts();
        let tab = self.active_tab();
        let back = |cx: &mut Context<Self>| {
            ui::button("t3-back-local", texts.back_to_local, Variant::Ghost, true, palette).on_click(cx.listener(|this, _, window, cx| {
                let local = this.t3_tabs().remove(0);
                this.select_tab(local, window, cx);
            }))
        };
        if let Some(device) = tab.device() {
            if !device.online {
                return self
                    .state(vec![(fill(texts.offline, &[("name", &device.name)]), palette.danger, 13.0), (texts.device_hint.to_string(), palette.text_3, 12.0)], cx)
                    .child(back(cx))
                    .into_any_element();
            }
            if !device.can_t3 {
                let mut actions = div().flex().flex_row().gap(px(8.0));
                if device.can_rd {
                    let target = device.clone();
                    actions = actions.child(ui::button("t3-open-rd", fill(texts.rd_open, &[("name", &device.name)]), Variant::Secondary, true, palette).on_click(
                        cx.listener(move |_, _, _, cx| cx.emit(DeckEvent::OpenRemote { device: target.id.clone(), name: target.name.clone(), mode: RemoteMode::Control })),
                    ));
                }
                return self
                    .state(vec![(fill(texts.no_t3, &[("name", &device.name)]), palette.danger, 13.0), (texts.device_hint.to_string(), palette.text_3, 12.0)], cx)
                    .child(actions.child(back(cx)))
                    .into_any_element();
            }
        }
        match self.t3_panes.get(&tab.id) {
            Some(Pane::Ready { webview, .. }) => self.guest_panel(webview).into_any_element(),
            Some(Pane::Failed(message)) => {
                let device = tab.device().is_some();
                let mut lines = vec![(message.clone(), palette.danger, 13.0)];
                lines.push((if device { texts.device_hint } else { texts.start_hint }.to_string(), palette.text_3, 12.0));
                if !device {
                    lines.push((tab.url.clone(), palette.text_3, 12.0));
                }
                let mut actions = div().flex().flex_row().gap(px(8.0)).child(
                    ui::button("t3-retry", texts.retry, Variant::Secondary, true, palette)
                        .on_click(cx.listener(|this, _, window, cx| this.retry_t3(window, cx))),
                );
                if !device {
                    actions = actions.child(
                        ui::button("t3-open-settings", texts.settings, Variant::Ghost, true, palette)
                            .on_click(cx.listener(|this, _, window, cx| this.open_settings(window, cx))),
                    );
                }
                self.state(lines, cx).child(actions).into_any_element()
            }
            _ => self.state(vec![(texts.connecting.to_string(), palette.text_2, 13.0)], cx).into_any_element(),
        }
    }
}

fn kind_icon(kind: &Kind) -> &'static str {
    match kind {
        Kind::Local => "laptop",
        Kind::Manual => "server",
        Kind::Device(_) => "monitor",
    }
}

/// 悬停提示（网页的 `title`）。
pub(super) trait TooltipLabel {
    fn tooltip_label(self, text: impl Into<SharedString>) -> Self;
}

impl<E: StatefulInteractiveElement> TooltipLabel for E {
    fn tooltip_label(self, text: impl Into<SharedString>) -> Self {
        let text: SharedString = text.into();
        self.tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(text.clone()).build(window, cx))
    }
}

// 这里只放行来自 Alma 宿主页的单目录选择，不把主窗口的其他命令开放给内嵌应用。
fn alma_folder_request(missions: bool, value: &Value) -> Option<PartMessage> {
    if !missions || value.get("type")?.as_str()? != "invoke" {
        return None;
    }
    let request = bridge::parse(value)?;
    matches!(request.command, Ok(bridge::Command::PickPaths { directory: true, multiple: false }))
        .then_some(PartMessage::AlmaFolder(request.id))
}

/// 装 `/deck-part` 的网页视图：只认同源页面发来的消息；新窗口链接交给系统浏览器。
pub(super) fn build_part_webview(
    url: &str,
    origin: &str,
    sender: UnboundedSender<PartMessage>,
    transparent: bool,
    window: &mut Window,
    cx: &mut App,
) -> Result<Entity<WebView>, String> {
    let missions = url.starts_with(&format!("{origin}/deck-part?part=missions&"));
    let origin = origin.to_string();
    let mut builder = wry::WebViewBuilder::new();
    if missions {
        builder = builder.with_initialization_script_for_main_only(crate::web::SHIM, true);
    }
    let builder = builder
        .with_url(url)
        .with_transparent(transparent)
        .with_initialization_script_for_main_only(
            format!(
                "if (['missions', 'muse'].includes(new URLSearchParams(location.search).get('part') || '')) window.__UB_NATIVE_GLASS__ = {};",
                crate::glass::enabled()
            ),
            true,
        )
        .with_devtools(cfg!(debug_assertions))
        .with_ipc_handler(move |request| {
            let uri = request.uri().to_string();
            if !uri.starts_with(&format!("{origin}/")) && uri != origin {
                return;
            }
            let Ok(value) = serde_json::from_str::<Value>(request.body()) else { return };
            if let Some(message) = alma_folder_request(missions, &value).or_else(|| super::reference::parse_ref_message(&value)) {
                let _ = sender.unbounded_send(message);
            }
        })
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

/// 等嵌入网页的消息，交回指挥台处理。
pub(super) fn listen_parts(
    mut receiver: futures::channel::mpsc::UnboundedReceiver<PartMessage>,
    window: &mut Window,
    cx: &mut Context<Deck>,
) {
    cx.spawn_in(window, async move |this, cx| {
        while let Some(message) = receiver.next().await {
            if this.update_in(cx, |this, window, cx| this.handle_part_message(message, window, cx)).is_err() {
                return;
            }
        }
    })
    .detach();
}

#[cfg(test)]
mod tests {
    use super::{PartMessage, alma_folder_request, fill};
    use serde_json::json;

    #[test]
    fn only_alma_may_request_one_directory() {
        let mut msg = json!({"type":"invoke", "command":"plugin:dialog|open", "id":42, "args":{"options":{"directory":true}}});
        assert!(matches!(alma_folder_request(true, &msg), Some(PartMessage::AlmaFolder(42))));
        assert!(alma_folder_request(false, &msg).is_none());
        msg["args"]["options"]["multiple"] = json!(true);
        assert!(alma_folder_request(true, &msg).is_none());
        msg["args"]["options"] = json!({"directory":false});
        assert!(alma_folder_request(true, &msg).is_none());
        msg["command"] = json!("quit");
        assert!(alma_folder_request(true, &msg).is_none());
    }

    #[test]
    fn fills_placeholders() {
        assert_eq!(fill("打不开 {name} 的浏览器：{detail}", &[("name", "Mac"), ("detail", "超时")]), "打不开 Mac 的浏览器：超时");
    }
}
