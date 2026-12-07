//! 原生桌面壳第一步原型（Task 0）：验证 S1 网页与原生共存、S2 输入法、S3 原生终端、S4 托盘和全局快捷键。
//! 只连已在运行的 daemon（读 daemon.json），不拉起 daemon，不替换 U-Brain.app。

mod daemon;
mod term;

use std::collections::HashMap;
use std::time::Duration;

use global_hotkey::hotkey::{Code, HotKey, Modifiers as HotKeyModifiers};
use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use gpui_webview::WebView;
use tray_icon::{TrayIconBuilder, TrayIconEvent};

use daemon::{Appearance, Endpoint, Session};
use term::view::TerminalView;

actions!(proto, [Quit]);

const WEB_PAGES: [(&str, &str); 5] = [
    ("指挥台", "/deck"),
    ("TODO", "/todos"),
    ("记忆", "/today"),
    ("知识库", "/knowledge"),
    ("设置", "/settings"),
];

#[derive(Clone, Copy, PartialEq)]
enum Page {
    Web(&'static str),
    Terminal(u32),
}

struct Shell {
    endpoint: Option<Endpoint>,
    problem: Option<String>,
    sessions: Vec<Session>,
    appearance: Appearance,
    page: Option<Page>,
    webview: Option<Entity<WebView>>,
    terminals: HashMap<u32, Entity<TerminalView>>,
    overlay: bool,
}

/// 测网页基线用（`PROTO_WEB_LATENCY_TEST`），用正式网页包，不依赖开发构建里的统计：
/// 包一层 WebSocket，记下终端连接上每次发出二进制输入的时刻、之后第一批输出到达的时刻、到达后的第二个动画帧
/// （xterm 在动画帧里绘制，第二帧开始时上一帧的绘制已提交）。终端出现后每 80ms 往 xterm 输入框派发一次
/// 和打字相同的 input 事件，共 200 次，每 50 次清一下输入行；统计经 ipc 打到原型的 stderr。
const WEB_LATENCY_SCRIPT: &str = r#"
(() => {
  if (window.top !== window) return;
  const post = (text) => window.ipc.postMessage(text);
  let pending = [], arrived = null;
  const total = [], roundTrip = [], render = [];
  const stats = (xs) => {
    const s = [...xs].sort((a, b) => a - b), n = s.length, m = Math.floor(n / 2);
    const median = n % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
    return `中位 ${median.toFixed(1)} p95 ${s[Math.max(0, Math.ceil(n * 0.95) - 1)].toFixed(1)}`;
  };
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(url, protocols) {
      super(url, protocols);
      if (!String(url).includes("/tty7/terminal")) return;
      this.addEventListener("message", (event) => {
        if (typeof event.data === "string" || pending.length === 0 || arrived !== null) return;
        arrived = performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => {
          const frame = performance.now();
          for (const at of pending) { total.push(frame - at); roundTrip.push(arrived - at); render.push(frame - arrived); }
          pending = []; arrived = null;
          if (total.length >= 50) {
            post(`[latency] n=${total.length} 总计 ${stats(total)} · 往返 ${stats(roundTrip)} · 上屏 ${stats(render)}`);
            total.length = roundTrip.length = render.length = 0;
          }
        }));
      });
      const send = this.send.bind(this);
      this.send = (data) => { if (typeof data !== "string") pending.push(performance.now()); send(data); };
    }
  };
  const type = (box, data) => box.dispatchEvent(new InputEvent("input", { data, inputType: "insertText", bubbles: true }));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = async () => {
    let box;
    while (!(box = document.querySelector(".xterm-helper-textarea"))) await wait(200);
    await wait(6000);
    post("自测开始");
    for (let i = 1; i <= 200; i++) {
      await wait(80);
      type(box, "a");
      if (i % 50 === 0) { await wait(300); pending = []; type(box, "\x15"); await wait(300); pending = []; }
    }
    post("自测结束");
  };
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", run); else run();
})();
"#;

fn spa_route_script(path: &str) -> String {
    let literal = serde_json::to_string(path).unwrap_or_else(|_| "\"/\"".into());
    format!("history.pushState(null,\"\",{literal});dispatchEvent(new PopStateEvent(\"popstate\"));")
}

impl Shell {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut shell = Self {
            endpoint: None,
            problem: None,
            sessions: Vec::new(),
            appearance: Appearance::default(),
            page: None,
            webview: None,
            terminals: HashMap::new(),
            overlay: false,
        };
        match Endpoint::read() {
            Ok(endpoint) => {
                shell.endpoint = Some(endpoint.clone());
                // 会话列表走后台线程，不卡首帧。
                let (tx, rx) = futures::channel::oneshot::channel();
                std::thread::spawn(move || {
                    let _ = tx.send(daemon::sessions(&endpoint));
                });
                cx.spawn_in(window, async move |this, cx| {
                    let Ok(result) = rx.await else { return };
                    let _ = this.update_in(cx, |this, window, cx| {
                        match result {
                            Ok((mut sessions, appearance)) => {
                                // 原型测试时只连指定的测试会话，避免误连正在用的会话。
                                if let Some(only) = std::env::var("PROTO_ONLY_PANE").ok().and_then(|v| v.parse::<u32>().ok()) {
                                    sessions.retain(|s| s.pane == only);
                                }
                                this.sessions = sessions;
                                this.appearance = appearance;
                                // 测性能用：启动后直接打开唯一的测试会话。
                                if std::env::var_os("PROTO_AUTO_OPEN").is_some()
                                    && let [only] = this.sessions.as_slice()
                                {
                                    let pane = only.pane;
                                    if std::env::var_os("PROTO_WEB_LATENCY_TEST").is_some() {
                                        let path: &'static str = Box::leak(format!("/deck?pane={pane}").into_boxed_str());
                                        this.open_web(path, window, cx);
                                    } else {
                                        this.open_terminal(pane, window, cx);
                                    }
                                }
                            }
                            Err(error) => this.problem = Some(format!("{error:#}")),
                        }
                        cx.notify();
                    });
                })
                .detach();
            }
            Err(error) => shell.problem = Some(format!("{error:#}（请先打开 U-Brain 让 daemon 跑起来）")),
        }
        shell
    }

    fn open_web(&mut self, path: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(endpoint) = &self.endpoint else { return };
        self.page = Some(Page::Web(path));
        match &self.webview {
            Some(webview) => {
                webview.update(cx, |webview, _| {
                    // 同一个页面内切路由，不整页重载。
                    let _ = webview.raw().evaluate_script(&spa_route_script(path));
                    webview.show();
                });
            }
            None => {
                // PROTO_WEB_ORIGIN 指向 vite 开发服务器时，能用到只在开发构建里的终端延迟统计。
                let origin = std::env::var("PROTO_WEB_ORIGIN").unwrap_or_else(|_| endpoint.origin());
                let url = format!("{origin}{path}");
                let mut builder = wry::WebViewBuilder::new().with_url(url).with_devtools(true);
                if std::env::var_os("PROTO_WEB_LATENCY_TEST").is_some() {
                    builder = builder
                        .with_initialization_script(WEB_LATENCY_SCRIPT)
                        .with_ipc_handler(|request| eprintln!("[web] {}", request.body()));
                }
                match WebView::build(builder, window, cx) {
                    Ok(webview) => self.webview = Some(cx.new(|_| webview)),
                    Err(error) => self.problem = Some(format!("网页视图创建失败：{error}")),
                }
            }
        }
        if let Some(webview) = &self.webview {
            let handle = webview.focus_handle(cx);
            handle.focus(window, cx);
        }
        cx.notify();
    }

    fn open_terminal(&mut self, pane: u32, window: &mut Window, cx: &mut Context<Self>) {
        let Some(endpoint) = self.endpoint.clone() else { return };
        self.page = Some(Page::Terminal(pane));
        if let Some(webview) = &self.webview {
            webview.update(cx, |webview, _| webview.hide());
        }
        let appearance = self.appearance.clone();
        // 打开过的终端保持连接，切回来只换绘制对象。
        let terminal = self
            .terminals
            .entry(pane)
            .or_insert_with(|| cx.new(|cx| TerminalView::new(endpoint, pane, appearance, cx)))
            .clone();
        terminal.focus_handle(cx).focus(window, cx);
        cx.notify();
    }

    fn nav_item(&self, id: impl Into<ElementId>, label: String, active: bool) -> Stateful<Div> {
        div()
            .id(id)
            .px_2()
            .py_1()
            .rounded_md()
            .cursor_pointer()
            .when(active, |d| d.bg(rgb(0x2a2f3a)).text_color(rgb(0xffffff)))
            .hover(|d| d.bg(rgb(0x22262e)))
            .child(label)
    }
}

impl Render for Shell {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let mut nav = div()
            .w(px(220.0))
            .h_full()
            .flex()
            .flex_col()
            .gap_1()
            .p_2()
            .bg(rgb(0x0e1013))
            .border_r_1()
            .border_color(rgb(0x262a33))
            .child(div().px_2().py_2().text_color(rgb(0xffffff)).child("U-Brain 原生原型"));
        for (index, (label, path)) in WEB_PAGES.iter().enumerate() {
            let active = self.page == Some(Page::Web(path));
            let path: &'static str = path;
            nav = nav.child(
                self.nav_item(("web", index), (*label).to_string(), active)
                    .on_click(cx.listener(move |this, _, window, cx| this.open_web(path, window, cx))),
            );
        }
        // 对比用：同一个测试会话用现有网页终端（xterm.js）打开。
        if let Some(only) = std::env::var("PROTO_ONLY_PANE").ok().and_then(|v| v.parse::<u32>().ok()) {
            let path: &'static str = Box::leak(format!("/deck?pane={only}").into_boxed_str());
            let active = self.page == Some(Page::Web(path));
            nav = nav.child(
                self.nav_item("web-terminal", format!("网页版终端 %{only}（对比）"), active)
                    .on_click(cx.listener(move |this, _, window, cx| this.open_web(path, window, cx))),
            );
        }
        nav = nav.child(div().mt_3().px_2().text_xs().text_color(rgb(0x6b7280)).child("tty7 会话（原生终端）"));
        let mut list = div().id("sessions").flex_1().flex().flex_col().gap_1().overflow_y_scroll();
        for session in &self.sessions {
            let pane = session.pane;
            let active = self.page == Some(Page::Terminal(pane));
            let agent = session.agent.as_deref().map(|a| format!(" · {a}")).unwrap_or_default();
            list = list.child(
                self.nav_item(("pane", pane as usize), format!("%{pane} {}{agent}", session.label), active)
                    .on_click(cx.listener(move |this, _, window, cx| this.open_terminal(pane, window, cx))),
            );
        }
        nav = nav.child(list).child(
            self.nav_item("overlay", if self.overlay { "关闭原生浮层".into() } else { "原生浮层测试".into() }, self.overlay)
                .on_click(cx.listener(|this, _, _, cx| {
                    this.overlay = !this.overlay;
                    cx.notify();
                })),
        );

        let mut content = div().relative().flex_1().h_full().bg(rgb(0x16181d));
        content = match self.page {
            Some(Page::Web(_)) => match &self.webview {
                Some(webview) => content.child(webview.clone()),
                None => content,
            },
            Some(Page::Terminal(pane)) => match self.terminals.get(&pane) {
                Some(terminal) => content.child(terminal.clone()),
                None => content,
            },
            None => content.p_4().child("左边选一个网页或终端会话。"),
        };
        if let Some(problem) = &self.problem {
            content = content.child(div().p_4().text_color(rgb(0xef878f)).child(problem.clone()));
        }
        if self.overlay {
            content = content.child(deferred(
                div()
                    .absolute()
                    .top(px(48.0))
                    .right(px(48.0))
                    .w(px(300.0))
                    .p_4()
                    .rounded_lg()
                    .bg(rgb(0x2563eb))
                    .text_color(rgb(0xffffff))
                    .shadow_lg()
                    .child("GPUI 原生浮层：能看到我盖在网页上面，说明网页和原生弹层的层级没问题。"),
            ));
        }

        div()
            .size_full()
            .flex()
            .flex_row()
            .text_sm()
            .text_color(rgb(0xd8dbe2))
            .font_family(".SystemUIFont")
            .child(nav)
            .child(content)
    }
}

fn main() {
    gpui_kit::application().run(|cx| {
        gpui_kit::init(cx);
        cx.on_action(|_: &Quit, cx| cx.quit());
        cx.bind_keys([KeyBinding::new("cmd-q", Quit, None)]);

        let bounds = Bounds::centered(None, size(px(1280.0), px(820.0)), cx);
        let options = WindowOptions { window_bounds: Some(WindowBounds::Windowed(bounds)), ..Default::default() };
        let (handle, _shell) = gpui_kit::open_window(options, cx, |window, cx| cx.new(|cx| Shell::new(window, cx))).expect("打开窗口失败");
        cx.activate(true);

        // S4：菜单栏图标 + 全局快捷键 ⌘⌥⇧U，都只是把窗口叫到前台。
        let tray = TrayIconBuilder::new().with_title("UB·原生").with_tooltip("U-Brain 原生原型").build();
        if let Err(error) = &tray {
            eprintln!("[S4] 菜单栏图标创建失败：{error}");
        }
        let hotkeys = GlobalHotKeyManager::new();
        let hotkey = HotKey::new(Some(HotKeyModifiers::SUPER | HotKeyModifiers::ALT | HotKeyModifiers::SHIFT), Code::KeyU);
        match &hotkeys {
            Ok(manager) => {
                if let Err(error) = manager.register(hotkey) {
                    eprintln!("[S4] 全局快捷键注册失败：{error}");
                }
            }
            Err(error) => eprintln!("[S4] 全局快捷键不可用：{error}"),
        }
        cx.spawn(async move |cx| {
            let _keep = (tray, hotkeys);
            loop {
                cx.background_executor().timer(Duration::from_millis(50)).await;
                let mut reason = None;
                while let Ok(event) = GlobalHotKeyEvent::receiver().try_recv() {
                    if event.state == HotKeyState::Pressed {
                        reason = Some("全局快捷键");
                    }
                }
                while let Ok(event) = TrayIconEvent::receiver().try_recv() {
                    if let TrayIconEvent::Click {
                        button: tray_icon::MouseButton::Left,
                        button_state: tray_icon::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        reason = Some("菜单栏图标");
                    }
                }
                if let Some(reason) = reason {
                    eprintln!("[S4] {reason} → 唤出窗口");
                    let _ = cx.update(|cx| {
                        cx.activate(true);
                        let _ = handle.update(cx, |_, window, _| window.activate_window());
                    });
                }
            }
        })
        .detach();
    });
}
