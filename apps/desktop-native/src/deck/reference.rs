//! `;;` 引用选择器和指挥台深链（6.3）。
//!
//! 选择器第一步沿用网页的（`/deck-part?part=ref`）：透明网页盖在窗口上，只画弹框和遮罩；选中的
//! `@/path/...md` 由这里写进终端或 T3。敲 `;;` 打开后直接关掉不留下分号；在选择器里又敲一个分号才把 `;;` 写回会话。
//!
//! T3 的页面经 daemon 转发加载时带着注入脚本（`packages/core/src/deck/t3/inject.ts`），它只和父窗口
//! 用 postMessage 说话；原生壳里 T3 是顶层页面，[`T3_HOST_SHIM`] 给它补一个「父窗口」，把消息转成 IPC。
//!
//! DSH 的两个插件（`sidecars/dsh-host/plugins`：引用预览里「打开实时终端」、跟随主题）同样只认父窗口，
//! 由 [`DSH_HOST_SHIM`] 补上。

use std::collections::HashSet;

use gpui_kit::*;
use gpui_webview::WebView;
use serde_json::{Value, json};

use super::endpoints::LOCAL_ID;
use super::t3::PartMessage;
use super::{Deck, Page, Pane, sessions};
use futures::channel::mpsc::UnboundedSender;

/// 选中的引用写到哪里。
#[derive(Clone, Debug, PartialEq)]
pub(super) enum RefTarget {
    Terminal(u32),
    Conversations,
    /// T3 标签的 id。
    T3(String),
}

pub(super) struct Picker {
    target: RefTarget,
    /// 敲分号打开时敲的那两个字符，要打分号本身时写回去（T3 的由注入脚本自己记着，这里是空串）。
    /// 按钮和快捷键打开时为 `None`。
    typed: Option<String>,
    /// 选中的引用；等选择器关掉、焦点回到原处后再写，T3 输入框才能接住。
    text: Option<String>,
    webview: Entity<WebView>,
}

/// T3 注入脚本发来的消息（网页 `t3FrameMessage`）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum T3Message {
    Ready,
    Open,
    Shortcut,
    ThemeRequest,
}

impl T3Message {
    fn parse(value: &Value) -> Option<Self> {
        if value.get("type")?.as_str()? != "t3-host" {
            return None;
        }
        match value.get("message")?.get("type")?.as_str()? {
            "u-brain:t3-ref:ready" => Some(Self::Ready),
            "u-brain:t3-ref:open" => Some(Self::Open),
            "u-brain:t3-ref:shortcut" => Some(Self::Shortcut),
            "u-brain:theme:request" => Some(Self::ThemeRequest),
            _ => None,
        }
    }
}

/// DSH 插件发来的消息（网页 `terminalReferenceMessage`、`isDshThemeRequest`）。
#[derive(Clone, Debug, PartialEq)]
pub(super) enum DshMessage {
    Ready,
    ThemeRequest,
    Open { pane: u32, workspace_id: String, tab_id: String },
}

impl DshMessage {
    fn parse(value: &Value) -> Option<Self> {
        if value.get("type")?.as_str()? != "dsh-host" {
            return None;
        }
        let message = value.get("message")?;
        let text = |key: &str| message.get(key)?.as_str().filter(|text| !text.is_empty()).map(str::to_string);
        match message.get("type")?.as_str()? {
            "u-brain:terminal-reference:ready" => Some(Self::Ready),
            "u-brain:theme:request" => Some(Self::ThemeRequest),
            "u-brain:terminal-reference:open" => Some(Self::Open {
                pane: u32::try_from(message.get("pane")?.as_u64()?).ok()?,
                workspace_id: text("workspaceId")?,
                tab_id: text("tabId")?,
            }),
            _ => None,
        }
    }
}

/// 选择器网页发来的消息。
pub(super) fn parse_ref_message(value: &Value) -> Option<PartMessage> {
    match value.get("type")?.as_str()? {
        "ref-insert" => {
            let text = value.get("text")?.as_str()?;
            (!text.is_empty() && text.len() <= 4096).then(|| PartMessage::RefInsert(text.to_string()))
        }
        "missions-open" => Some(PartMessage::OpenMissions),
        "ref-close" => Some(PartMessage::RefClose { literal: value.get("literal").and_then(Value::as_bool).unwrap_or(false) }),
        "ref-open-terminal" => Some(PartMessage::RefOpenTerminal(u32::try_from(value.get("pane")?.as_u64()?).ok()?)),
        _ => None,
    }
}

/// 在 T3 顶层页面里装一个假的 `window.parent`：注入脚本 `post()` 发给它的消息转成 IPC；
/// 外壳回话时用 `__uBrainHostSend`，临时让 `parent` 指回自己，按注入脚本的校验派发 message 事件。
pub(super) const T3_HOST_SHIM: &str = r#"(() => {
  if (window.top !== window || !window.ipc || window.__uBrainHostSend) return;
  var ipc = window.ipc;
  var host = {
    postMessage: function (message) {
      try { ipc.postMessage(JSON.stringify({ type: "t3-host", message: message })); } catch (error) {}
    }
  };
  var replying = false;
  try {
    Object.defineProperty(window, "parent", { configurable: true, get: function () { return replying ? window : host; } });
  } catch (error) {
    return;
  }
  window.__uBrainHostSend = function (data) {
    replying = true;
    try {
      window.dispatchEvent(new MessageEvent("message", { data: data, origin: location.origin, source: window }));
    } finally {
      replying = false;
    }
  };
})();"#;

/// DSH 页面里的假 `window.parent`。和 [`T3_HOST_SHIM`] 不同：引用插件回话时还要求
/// `parent !== window` 且 `event.source === parent`，所以 `parent` 一直是假宿主，`source` 单独盖掉。
const DSH_HOST_SHIM: &str = r#"(() => {
  if (window.top !== window || !window.ipc || window.__uBrainHostSend) return;
  var ipc = window.ipc;
  var host = {
    postMessage: function (message) {
      try { ipc.postMessage(JSON.stringify({ type: "dsh-host", message: message })); } catch (error) {}
    }
  };
  try {
    Object.defineProperty(window, "parent", { configurable: true, get: function () { return host; } });
  } catch (error) {
    return;
  }
  window.__uBrainHostSend = function (data) {
    var event = new MessageEvent("message", { data: data, origin: location.origin });
    Object.defineProperty(event, "source", { get: function () { return host; } });
    window.dispatchEvent(event);
  };
})();"#;

/// 只认本机回环页面（T3 经 daemon 转发或直连本机）发来的消息。
fn loopback(uri: &str) -> bool {
    ["http://127.0.0.1:", "http://localhost:", "http://127.0.0.1/", "http://localhost/"].iter().any(|prefix| uri.starts_with(prefix))
}

/// 装了假父窗口的 webview：本机页面发给「父窗口」的消息按 `parse` 认出后交回指挥台。
fn build_hosted_webview(
    url: &str,
    shim: &'static str,
    sender: UnboundedSender<PartMessage>,
    parse: impl Fn(&str, &Value) -> Option<PartMessage> + 'static,
    window: &mut Window,
    cx: &mut App,
) -> Result<Entity<WebView>, String> {
    let builder = wry::WebViewBuilder::new()
        .with_url(url)
        .with_devtools(cfg!(debug_assertions))
        .with_initialization_script_for_main_only(shim, true)
        .with_ipc_handler(move |request| {
            let uri = request.uri().to_string();
            if !loopback(&uri) {
                return;
            }
            let Ok(value) = serde_json::from_str::<Value>(request.body()) else { return };
            if let Some(message) = parse(&uri, &value) {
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
    // T3、DSH 放在指挥台内容区里，切成和它一样的圆角。
    WebView::build(builder, window, cx)
        .map(|webview| {
            crate::mac::round_webview(webview.raw(), super::WEBVIEW_RADIUS);
            cx.new(|_| webview)
        })
        .map_err(|error| format!("网页视图创建失败：{error}"))
}

/// 装 T3 的 webview：带 [`T3_HOST_SHIM`]，注入脚本的消息记在这个标签名下。
pub(super) fn build_t3_webview(
    url: &str,
    tab: String,
    sender: UnboundedSender<PartMessage>,
    window: &mut Window,
    cx: &mut App,
) -> Result<Entity<WebView>, String> {
    let parse = move |_: &str, value: &Value| T3Message::parse(value).map(|message| PartMessage::T3 { tab: tab.clone(), message });
    build_hosted_webview(url, T3_HOST_SHIM, sender, parse, window, cx)
}

/// 装 DSH 的 webview：带 [`DSH_HOST_SHIM`]；消息带上页面地址，处理时只认当前这个 DSH。
pub(super) fn build_dsh_webview(
    url: &str,
    sender: UnboundedSender<PartMessage>,
    window: &mut Window,
    cx: &mut App,
) -> Result<Entity<WebView>, String> {
    let parse = |uri: &str, value: &Value| DshMessage::parse(value).map(|message| PartMessage::Dsh { uri: uri.to_string(), message });
    build_hosted_webview(url, DSH_HOST_SHIM, sender, parse, window, cx)
}

/// 深链（网页 `/deck?…`）要做的事。
#[derive(Debug, Default, PartialEq)]
pub(super) struct Link {
    pub pane: Option<u32>,
    pub view: Option<Page>,
    pub mission: Option<String>,
    /// T3 会话地址和所在设备（None 为本机）。
    pub thread: Option<(String, Option<String>)>,
}

pub(super) fn parse_link(path: &str) -> Link {
    let mut link = Link::default();
    let Some((_, query)) = path.split_once('?') else { return link };
    let mut thread = None;
    let mut device = None;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let value = decode_query(value);
        match key {
            "pane" if !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()) => link.pane = value.parse().ok(),
            "mission" if value.len() == 36 && value.bytes().enumerate().all(|(i, byte)| {
                if matches!(i, 8 | 13 | 18 | 23) { byte == b'-' } else { byte.is_ascii_hexdigit() }
            }) => link.mission = Some(value),
            "view" => link.view = Page::from_id(&value),
            "t3Thread" if !value.is_empty() => thread = Some(value),
            "device" if !value.is_empty() && value != LOCAL_ID => device = Some(value),
            _ => {}
        }
    }
    link.thread = thread.map(|thread| (thread, device));
    link
}

fn decode_query(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => out.push(b' '),
            b'%' if index + 2 < bytes.len() => {
                match u8::from_str_radix(std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or(""), 16) {
                    Ok(byte) => {
                        out.push(byte);
                        index += 2;
                    }
                    Err(_) => out.push(b'%'),
                }
            }
            byte => out.push(byte),
        }
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `http(s)://host[:port]` 和其后的部分；带账号密码的不认。
fn split_origin(url: &str) -> Option<(&str, &str)> {
    let scheme_end = url.find("://")?;
    let scheme = &url[..scheme_end];
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let after = scheme_end + 3;
    let rest_start = url[after..].find(['/', '?', '#']).map(|index| after + index).unwrap_or(url.len());
    let authority = &url[after..rest_start];
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    Some((&url[..rest_start], &url[rest_start..]))
}

fn host_of(origin: &str) -> &str {
    let authority = &origin[origin.find("://").map(|index| index + 3).unwrap_or(0)..];
    if let Some(end) = authority.strip_prefix('[').and_then(|rest| rest.find(']')) {
        return &authority[..end + 2];
    }
    authority.split(':').next().unwrap_or(authority)
}

/// T3 会话链接要打开的地址（网页 `t3FrameSrc`）：会话地址只能是 `/<环境>/<会话>`，并且和 T3 同源
/// （远端设备允许本机回环地址，换成隧道的源）；通过后换到 webview 实际加载的源上。不认的返回 None。
pub(super) fn thread_src(frame_src: &str, t3_url: Option<&str>, thread: &str, allow_loopback: bool) -> Option<String> {
    let (thread_origin, path) = split_origin(thread)?;
    let segments: Vec<&str> = path.strip_prefix('/')?.split('/').collect();
    if path.contains(['?', '#']) || segments.len() != 2 || segments.iter().any(|segment| segment.is_empty()) {
        return None;
    }
    let same = t3_url.and_then(split_origin).is_some_and(|(origin, _)| origin.eq_ignore_ascii_case(thread_origin));
    let remap = allow_loopback && ["127.0.0.1", "localhost", "[::1]"].contains(&host_of(thread_origin));
    if !same && !remap {
        return None;
    }
    let (frame_origin, _) = split_origin(frame_src)?;
    Some(format!("{frame_origin}{path}"))
}

/// 选择器关掉后等多久，它的网页视图才拆完。
const PICKER_TEARDOWN: std::time::Duration = std::time::Duration::from_millis(120);

impl Deck {
    // ---- 引用选择器 ----

    pub(super) fn picker_webview(&self) -> Option<&Entity<WebView>> {
        self.picker.as_ref().map(|picker| &picker.webview)
    }

    /// 打开选择器。T3 已经接上注入脚本时选中后直接填进输入框，否则只能复制到剪贴板。
    pub(super) fn open_reference(&mut self, target: RefTarget, typed: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        if self.picker.is_some() {
            return;
        }
        let mode = match &target {
            RefTarget::Conversations => return,
            RefTarget::Terminal(_) => "terminal",
            RefTarget::T3(tab) if self.t3_ready.contains(tab) => "t3-insert",
            RefTarget::T3(_) => "t3",
        };
        let query = format!("part=ref&mode={mode}{}", if typed.is_some() { "&from=1" } else { "" });
        let url = self.part_url(&query);
        match super::t3::build_part_webview(&url, &self.web_origin, self.part_sender.clone(), true, window, cx) {
            Ok(webview) => {
                webview.focus_handle(cx).focus(window, cx);
                self.picker = Some(Picker { target, typed, text: None, webview });
            }
            Err(error) => self.show_toast(error, true, cx),
        }
        cx.notify();
    }

    pub(super) fn show_conversations(&mut self, pane: Option<u32>, window: &mut Window, cx: &mut Context<Self>) {
        if self.picker.is_some() {
            return;
        }
        let mut query = "part=agents".to_string();
        // 独立终端窗口没有指挥台页签，仍在会话面板内打开任务。
        if !self.terminal_window {
            query.push_str("&docked=1");
        }
        if let Some(id) = pane {
            query.push_str(&format!("&pane={id}"));
            if let Some(device) = self.session_device() {
                query.push_str(&format!("&device={}", super::encode_query(device)));
            }
        }
        let url = self.part_url(&query);
        match super::t3::build_part_webview(&url, &self.web_origin, self.part_sender.clone(), false, window, cx) {
            Ok(webview) => {
                webview.focus_handle(cx).focus(window, cx);
                self.picker = Some(Picker { target: pane.map(RefTarget::Terminal).unwrap_or(RefTarget::Conversations), typed: None, text: None, webview });
            }
            Err(error) => self.show_toast(error, true, cx),
        }
        cx.notify();
    }

    /// 选择器关掉：焦点回到终端或 T3，再写入选中的引用。分号只是唤起手势，没选就什么都不写；
    /// `literal` 表示是真要打分号，这时把敲的两个写回去。
    fn close_reference(&mut self, literal: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(picker) = self.picker.take() else { return };
        let text = match picker.text {
            Some(text) => Some((text, false)),
            None => picker.typed.filter(|_| literal).map(|typed| (typed, true)),
        };
        match picker.target {
            RefTarget::Conversations => self.focus.focus(window, cx),
            RefTarget::Terminal(pane) => {
                if let Some((terminal, _)) = self.terminals.get(&pane) {
                    terminal.focus_handle(cx).focus(window, cx);
                    if let Some((text, raw)) = text {
                        terminal.update(cx, |terminal, cx| terminal.paste_text(&text, raw, cx));
                    }
                }
            }
            RefTarget::T3(tab) => {
                if let Some(webview) = self.t3_panes.get(&tab).and_then(Pane::webview).cloned() {
                    webview.focus_handle(cx).focus(window, cx);
                    // macOS 上只移 GPUI 焦点，键盘进不了网页，要让网页自己接过去。选择器的网页视图
                    // 稍后才拆掉，拆的时候 GPUI 把所有网页视图摘下来重挂、键盘随之丢掉，所以等拆完再接。
                    let page = webview.clone();
                    cx.spawn(async move |_, cx| {
                        cx.background_executor().timer(PICKER_TEARDOWN).await;
                        let _ = page.update(cx, |page, _| page.focus());
                    })
                    .detach();
                    match text {
                        Some((text, false)) => self.send_to_t3(&tab, &json!({ "type": "u-brain:t3-ref:insert", "text": text }), cx),
                        Some((_, true)) => self.send_to_t3(&tab, &json!({ "type": "u-brain:t3-ref:passthrough" }), cx),
                        None => {}
                    }
                }
            }
        }
        cx.notify();
    }

    pub(super) fn handle_ref_message(&mut self, message: PartMessage, window: &mut Window, cx: &mut Context<Self>) {
        match message {
            PartMessage::RefInsert(text) => {
                if let Some(picker) = &mut self.picker {
                    picker.text = Some(text);
                }
            }
            PartMessage::RefClose { literal } => self.close_reference(literal, window, cx),
            PartMessage::OpenMissions => {
                self.close_reference(false, window, cx);
                self.switch_page(Page::Missions, window, cx);
            }
            PartMessage::RefOpenTerminal(pane) => {
                self.close_reference(false, window, cx);
                self.open_local_pane(pane, window, cx);
            }
            PartMessage::T3 { tab, message } => self.handle_t3_message(tab, message, window, cx),
            PartMessage::Dsh { uri, message } => self.handle_dsh_message(&uri, message, window, cx),
        }
    }

    /// 选择器盖住整个窗口（网页透明，弹框和遮罩由网页画）。
    pub(super) fn picker_view(&self, window: &Window) -> Option<impl IntoElement> {
        let picker = self.picker.as_ref()?;
        let size = window.viewport_size();
        Some(
            deferred(
                anchored()
                    .position(point(px(0.0), px(0.0)))
                    .child(div().occlude().w(size.width).h(size.height).flex().child(picker.webview.clone())),
            )
            .with_priority(20),
        )
    }

    /// 栏上的「@ 引用」和 ⌘⇧2：整屏终端开着时引用写进当前终端（只限本机），否则写进 T3。
    pub fn open_reference_here(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.screen_shown() {
            if let (Some(pane), None) = (self.tabs.active, self.session_device()) {
                self.open_reference(RefTarget::Terminal(pane), None, window, cx);
            }
        } else if self.page == Page::T3 {
            let tab = self.active_tab().id;
            self.open_reference(RefTarget::T3(tab), None, window, cx);
        }
    }

    /// 终端里敲 `;;` 只在本机、跑着 AI CLI 的会话里打开选择器（网页同样的条件）。
    pub(super) fn sync_reference_keys(&mut self, cx: &mut Context<Self>) {
        let local = self.session_device().is_none();
        let agents: HashSet<u32> = self
            .view
            .as_ref()
            .map(|view| view.sessions.iter().filter(|session| session.agent.is_some()).map(|session| session.pane).collect())
            .unwrap_or_default();
        for (pane, (terminal, _)) in &self.terminals {
            let enabled = local && agents.contains(pane);
            terminal.update(cx, |terminal, _| terminal.reference_enabled = enabled);
        }
    }

    // ---- T3 注入脚本 ----

    fn handle_t3_message(&mut self, tab: String, message: T3Message, window: &mut Window, cx: &mut Context<Self>) {
        match message {
            T3Message::Ready => {
                self.t3_ready.insert(tab);
            }
            T3Message::ThemeRequest => self.push_t3_theme(Some(&tab), cx),
            T3Message::Open | T3Message::Shortcut => {
                // 只理会正在显示的那个 T3。
                if self.visible && self.page == Page::T3 && !self.screen_shown() && self.active_tab().id == tab {
                    self.open_reference(RefTarget::T3(tab), (message == T3Message::Open).then(String::new), window, cx);
                } else if message == T3Message::Open {
                    self.send_to_t3(&tab, &json!({ "type": "u-brain:t3-ref:passthrough" }), cx);
                }
            }
        }
    }

    fn send_to_t3(&self, tab: &str, data: &Value, cx: &mut Context<Self>) {
        let Some(webview) = self.t3_panes.get(tab).and_then(Pane::webview) else { return };
        let script = format!("window.__uBrainHostSend && window.__uBrainHostSend({data})");
        webview.update(cx, |webview, _| {
            let _ = webview.raw().evaluate_script(&script);
        });
    }

    /// 内嵌的 T3、DSH 同步宿主实际生效的主题（含 `system` 按系统深浅换成的 `light` / `dark`），
    /// 它们据此换配色，并把自己的明暗切到同样的深浅。
    fn theme_message(&self) -> Value {
        json!({ "type": "u-brain:theme", "theme": self.theme_resolved })
    }

    /// `tab` 为 None 时推给所有已加载的 T3。
    pub(super) fn push_t3_theme(&self, tab: Option<&str>, cx: &mut Context<Self>) {
        // 外壳还没告诉过主题时先不回：占位值会让 T3 闪一下错的配色，等 `set_theme` 到了统一推。
        if !self.theme_known {
            return;
        }
        let data = self.theme_message();
        let tabs: Vec<String> = match tab {
            Some(tab) => vec![tab.to_string()],
            None => self.t3_ready.iter().cloned().collect(),
        };
        for tab in tabs {
            self.send_to_t3(&tab, &data, cx);
        }
    }

    // ---- DSH 插件 ----

    fn handle_dsh_message(&mut self, uri: &str, message: DshMessage, window: &mut Window, cx: &mut Context<Self>) {
        // 旧 DSH 端口上的页面不能打开终端。
        let current = matches!(&self.dsh, Pane::Ready { url, .. } if split_origin(url).map(|(origin, _)| origin) == split_origin(uri).map(|(origin, _)| origin));
        if !current {
            return;
        }
        match message {
            DshMessage::Ready => self.send_to_dsh(&json!({ "type": "u-brain:terminal-reference:host" }), cx),
            DshMessage::ThemeRequest => self.push_dsh_theme(cx),
            DshMessage::Open { pane, workspace_id, tab_id } => {
                if !self.panel_open {
                    self.toggle_panel(cx);
                }
                self.open_session(pane, Some((workspace_id, tab_id)), window, cx);
            }
        }
    }

    fn send_to_dsh(&self, data: &Value, cx: &mut Context<Self>) {
        let Some(webview) = self.dsh.webview() else { return };
        let script = format!("window.__uBrainHostSend && window.__uBrainHostSend({data})");
        webview.update(cx, |webview, _| {
            let _ = webview.raw().evaluate_script(&script);
        });
    }

    pub(super) fn push_dsh_theme(&self, cx: &mut Context<Self>) {
        if !self.theme_known {
            return;
        }
        let mut message = self.theme_message();
        if let crate::theme::Resolved::Atelier(preset) = self.palette.theme {
            message["palette"] = preset.data().clone();
        }
        self.send_to_dsh(&message, cx);
    }

    // ---- 深链 ----

    /// 网页跳到 `/deck?pane=…`、`?t3Thread=…&device=…`、`?view=…`（提醒、TODO「在 T3 中打开」、快捷栏）。
    pub fn open_link(&mut self, path: &str, window: &mut Window, cx: &mut Context<Self>) {
        if !self.prefs_loaded {
            self.pending_link = Some(path.to_string());
            return;
        }
        let link = parse_link(path);
        if let Some(id) = link.mission {
            self.close_reference(false, window, cx);
            if let Some(webview) = self.parts.get("missions") {
                let event = crate::app::page_event("you-brain:deck-part", &json!({ "mission": id }));
                webview.update(cx, |webview, _| { let _ = webview.raw().evaluate_script(&event); });
            } else {
                self.ensure_part("missions", &format!("part=missions&mission={id}"), window, cx);
            }
            self.switch_page(Page::Missions, window, cx);
            return;
        }
        if let Some(page) = link.view {
            self.switch_page(page, window, cx);
        }
        if let Some((thread, device)) = link.thread {
            self.open_thread(thread, device, window, cx);
        }
        if let Some(pane) = link.pane {
            self.open_local_pane(pane, window, cx);
        }
    }

    /// 打开本机某个会话的整屏终端：停在远端设备时先换回本机；会话已经不在时提示。
    pub(super) fn open_local_pane(&mut self, pane: u32, window: &mut Window, cx: &mut Context<Self>) {
        self.open_session(pane, None, window, cx);
    }

    /// `expect` 是引用记下的工作区和标签：序号被别的会话顶用时当作已经不在（网页 `resolveOpenRequest`）。
    fn open_session(&mut self, pane: u32, expect: Option<(String, String)>, window: &mut Window, cx: &mut Context<Self>) {
        if self.tty7_device().is_some() {
            let local = self.t3_tabs().remove(0);
            self.select_tab(local, window, cx);
        }
        let client = self.endpoint.client();
        let read = cx.background_executor().spawn(async move { client.get_json("/api/deck/tty7/sessions") });
        cx.spawn_in(window, async move |this, cx| {
            let result = read.await;
            let _ = this.update_in(cx, |this, window, cx| {
                let view = result.ok().map(|body| sessions::parse_view(&body));
                let live = view.as_ref().is_some_and(|view| {
                    view.available
                        && view.sessions.iter().any(|session| {
                            session.pane == pane
                                && expect.as_ref().is_none_or(|(workspace, tab)| session.workspace_id == *workspace && session.tab_id == *tab)
                        })
                });
                if !live {
                    let text = this.t3_texts().reference_missing;
                    this.show_toast(text.to_string(), true, cx);
                    return;
                }
                if this.session_device().is_none() {
                    this.open_pane(pane, window, cx);
                }
            });
        })
        .detach();
    }

    /// TODO「在 T3 中打开」：换到对应设备的 T3，把会话地址加载进去。
    fn open_thread(&mut self, thread: String, device: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        self.page = Page::T3;
        let tab_id = match &device {
            Some(id) => format!("{}{id}", super::endpoints::DEVICE_PREFIX),
            None => LOCAL_ID.to_string(),
        };
        let Some(tab) = self.t3_tabs().into_iter().find(|tab| tab.id == tab_id) else {
            self.after_t3_change(window, cx);
            return;
        };
        self.pending_thread = Some((tab.id.clone(), thread));
        if self.t3_active != tab.id || self.active_device != device {
            self.select_tab(tab, window, cx);
        } else {
            self.after_t3_change(window, cx);
        }
        self.apply_pending_thread(cx);
    }

    /// 等的会话链接对应的 T3 已经加载好了就换过去；还没加载的由 `load_t3` 加载时带上。
    pub(super) fn apply_pending_thread(&mut self, cx: &mut Context<Self>) {
        let Some((tab_id, _)) = &self.pending_thread else { return };
        let Some(Pane::Ready { url, webview }) = self.t3_panes.get(tab_id) else { return };
        let (url, webview) = (url.clone(), webview.clone());
        if let Some(src) = self.take_thread_src(&url) {
            webview.update(cx, |webview, _| webview.load_url(&src));
        }
    }

    /// 取走等着的会话链接，换成 `frame_src` 这个 T3 页面上的地址。
    pub(super) fn take_thread_src(&mut self, frame_src: &str) -> Option<String> {
        let (tab_id, thread) = self.pending_thread.take()?;
        let tab = self.t3_tabs().into_iter().find(|tab| tab.id == tab_id)?;
        let device = tab.id.starts_with(super::endpoints::DEVICE_PREFIX);
        let t3_url = (!device).then_some(tab.url.as_str());
        thread_src(frame_src, t3_url, &thread, device)
    }

    /// 等着的会话链接是不是给这个标签的。
    pub(super) fn thread_pending_for(&self, tab: &str) -> bool {
        self.pending_thread.as_ref().is_some_and(|(id, _)| id == tab)
    }
}

#[cfg(test)]
mod tests {
    use super::{DshMessage, Link, PartMessage, T3Message, parse_link, parse_ref_message, thread_src};
    use crate::deck::Page;
    use serde_json::json;

    #[test]
    fn parses_deep_links() {
        assert_eq!(parse_link("/deck"), Link::default());
        let id = "fa216bda-7ef0-4409-a2c5-7f9aea78df76";
        assert_eq!(parse_link(&format!("/deck?mission={id}")).mission.as_deref(), Some(id));
        assert_eq!(parse_link("/deck?mission=foo%26x=b").mission, None);
        assert_eq!(parse_link("/deck?pane=12").pane, Some(12));
        assert_eq!(parse_link("/deck?pane=1x").pane, None);
        assert_eq!(parse_link("/deck?view=missions").view, Some(Page::Missions));
        assert_eq!(parse_link("/deck?view=dsh").view, Some(Page::Dsh));
        assert_eq!(
            parse_link("/deck?t3Thread=http%3A%2F%2F127.0.0.1%3A3773%2Fenv%2Fabc&device=mac-b").thread,
            Some(("http://127.0.0.1:3773/env/abc".to_string(), Some("mac-b".to_string())))
        );
        assert_eq!(
            parse_link("/deck?t3Thread=http%3A%2F%2F127.0.0.1%3A3773%2Fenv%2Fabc&device=local").thread,
            Some(("http://127.0.0.1:3773/env/abc".to_string(), None))
        );
    }

    #[test]
    fn maps_thread_links_onto_the_loaded_t3() {
        let frame = "http://127.0.0.1:59972/api/deck/t3/frame/";
        // 本机：会话地址要和 T3 同源，换到转发的源上。
        assert_eq!(
            thread_src(frame, Some("http://127.0.0.1:3773/"), "http://127.0.0.1:3773/env/abc", false),
            Some("http://127.0.0.1:59972/env/abc".to_string())
        );
        assert_eq!(thread_src(frame, Some("http://127.0.0.1:3773/"), "http://127.0.0.1:9999/env/abc", false), None);
        // 路径必须是 /环境/会话，不能带查询、账号。
        assert_eq!(thread_src(frame, Some("http://127.0.0.1:3773/"), "http://127.0.0.1:3773/env", false), None);
        assert_eq!(thread_src(frame, Some("http://127.0.0.1:3773/"), "http://127.0.0.1:3773/env/abc?x=1", false), None);
        assert_eq!(thread_src(frame, Some("http://127.0.0.1:3773/"), "http://u:p@127.0.0.1:3773/env/abc", false), None);
        // 远端设备：允许本机回环地址。
        assert_eq!(
            thread_src("http://127.0.0.1:59972/t3/dev/", None, "http://localhost:3773/env/abc", true),
            Some("http://127.0.0.1:59972/env/abc".to_string())
        );
        assert_eq!(thread_src("http://127.0.0.1:59972/", None, "http://example.com/env/abc", true), None);
    }

    #[test]
    fn parses_picker_and_t3_messages() {
        assert!(matches!(parse_ref_message(&json!({"type": "ref-insert", "text": "@/a.md "})), Some(PartMessage::RefInsert(text)) if text == "@/a.md "));
        assert!(parse_ref_message(&json!({"type": "ref-insert", "text": ""})).is_none());
        assert!(matches!(parse_ref_message(&json!({"type": "ref-close"})), Some(PartMessage::RefClose { literal: false })));
        assert!(matches!(parse_ref_message(&json!({"type": "ref-close", "literal": true})), Some(PartMessage::RefClose { literal: true })));
        assert!(matches!(parse_ref_message(&json!({"type": "missions-open"})), Some(PartMessage::OpenMissions)));
        assert!(matches!(parse_ref_message(&json!({"type": "ref-open-terminal", "pane": 7})), Some(PartMessage::RefOpenTerminal(7))));
        assert_eq!(T3Message::parse(&json!({"type": "t3-host", "message": {"type": "u-brain:t3-ref:open"}})), Some(T3Message::Open));
        assert_eq!(T3Message::parse(&json!({"type": "t3-host", "message": {"type": "x"}})), None);
        assert_eq!(T3Message::parse(&json!({"type": "rd-back"})), None);
    }

    #[test]
    fn parses_dsh_plugin_messages() {
        let host = |message| DshMessage::parse(&json!({"type": "dsh-host", "message": message}));
        assert_eq!(host(json!({"type": "u-brain:terminal-reference:ready"})), Some(DshMessage::Ready));
        assert_eq!(host(json!({"type": "u-brain:theme:request"})), Some(DshMessage::ThemeRequest));
        assert_eq!(
            host(json!({"type": "u-brain:terminal-reference:open", "pane": 7, "workspaceId": "w", "tabId": "t"})),
            Some(DshMessage::Open { pane: 7, workspace_id: "w".to_string(), tab_id: "t".to_string() })
        );
        assert_eq!(host(json!({"type": "u-brain:terminal-reference:open", "pane": -1, "workspaceId": "w", "tabId": "t"})), None);
        assert_eq!(host(json!({"type": "u-brain:terminal-reference:open", "pane": 7, "workspaceId": "", "tabId": "t"})), None);
        // T3 的消息不会被当成 DSH 的。
        assert_eq!(DshMessage::parse(&json!({"type": "t3-host", "message": {"type": "u-brain:theme:request"}})), None);
    }
}
