//! 托盘面板和提醒弹框：无边框、置顶、透明的小窗口，里面是现有的 `/panel`、`/reminder-popup` 网页
//! （同 Tauri 壳的 `build_panel`、`build_reminder_popup`）。窗口建好后一直留着，收起只是藏起来，
//! 再次打开不用重新加载网页。网页调用的桌面壳命令转给 `system` 处理。

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::mpsc::Sender;
use std::time::{Duration, Instant};

use futures::StreamExt;
use gpui_kit::*;
use gpui_webview::WebView;

use crate::{glass, theme::Palette};
use crate::mac;
use crate::web::{self, bridge};

/// 点托盘图标或按快捷键后这么久里失去焦点不收面板：点击本身可能先让面板失焦（同 Tauri 壳）。
const BLUR_GUARD: Duration = Duration::from_millis(350);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Panel,
    Reminder,
}

impl Role {
    pub fn size(self) -> Size<Pixels> {
        match self {
            Role::Panel => size(px(380.0), px(560.0)),
            Role::Reminder => size(px(420.0), px(276.0)),
        }
    }

    fn radius(self) -> f64 {
        match self { Self::Panel => 12., Self::Reminder => 16. }
    }

    fn path(self) -> &'static str {
        match self {
            Role::Panel => "/panel",
            Role::Reminder => "/reminder-popup",
        }
    }
}

/// 新开和常驻的小窗口都使用主窗口当前的材质。
pub struct Appearance(pub Palette);
impl Global for Appearance {}

pub struct WebWindow {
    role: Role,
    webview: Option<Entity<WebView>>,
    /// 当前加载的网页地址；只收这个源发来的命令。
    url: Rc<RefCell<Option<String>>>,
    invokes: Sender<(Role, bridge::Invoke)>,
    guard_until: Rc<Cell<Instant>>,
}

impl WebWindow {
    /// 建一个藏着的窗口；`origin` 有了以后用 `load` 加载网页。
    pub fn open(role: Role, invokes: Sender<(Role, bridge::Invoke)>, cx: &mut App) -> Option<WindowHandle<WebWindow>> {
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds { origin: point(px(0.0), px(0.0)), size: role.size() })),
            titlebar: None,
            focus: false,
            show: false,
            kind: WindowKind::PopUp,
            is_movable: false,
            is_resizable: false,
            is_minimizable: false,
            window_background: WindowBackgroundAppearance::Transparent,
            ..Default::default()
        };
        let handle = cx
            .open_window(options, |window, cx| {
                mac::make_borderless(window, role.radius());
                cx.new(|cx| WebWindow::new(role, invokes, window, cx))
            })
            .map_err(|error| eprintln!("u-brain-native: 建{}窗口失败：{error}", role_name(role)))
            .ok()?;
        Some(handle)
    }

    fn new(role: Role, invokes: Sender<(Role, bridge::Invoke)>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.observe_global::<Appearance>(|this, cx| this.sync_material(cx)).detach();
        cx.observe_global::<glass::wallpaper::Wallpaper>(|_, cx| cx.notify()).detach();
        let guard_until = Rc::new(Cell::new(Instant::now()));
        // 面板失去焦点（点到别处）就收起；提醒弹框不抢焦点，也不因失焦收起。
        if role == Role::Panel {
            let guard = guard_until.clone();
            cx.observe_window_activation(window, move |_, window, _| {
                if !window.is_window_active() && Instant::now() >= guard.get() {
                    mac::hide(window);
                }
            })
            .detach();
        }
        Self { role, webview: None, url: Rc::new(RefCell::new(None)), invokes, guard_until }
    }

    /// 加载（或在 daemon 换了端口后换到）`origin` 上的网页。
    pub fn load(&mut self, origin: &str, window: &mut Window, cx: &mut Context<Self>) {
        let url = format!("{origin}{}", self.role.path());
        if self.url.borrow().as_deref() == Some(url.as_str()) {
            return;
        }
        *self.url.borrow_mut() = Some(url.clone());
        if let Some(webview) = &self.webview {
            webview.update(cx, |webview, _| webview.load_url(&url));
            return;
        }
        // 网页只画内容。窗口下的材质与主窗口共用底图和缓存。
        let (loaded, mut ready) = futures::channel::mpsc::unbounded();
        cx.spawn(async move |this, cx| {
            while ready.next().await.is_some() {
                if this.update(cx, |this, cx| this.sync_material(cx)).is_err() { break; }
            }
        }).detach();
        let (role, invokes, current) = (self.role, self.invokes.clone(), self.url.clone());
        let builder = wry::WebViewBuilder::new()
            .with_url(url)
            .with_transparent(true)
            .with_devtools(cfg!(debug_assertions))
            .with_initialization_script_for_main_only(web::SHIM, true)
            .with_initialization_script_for_main_only(
                "document.addEventListener('readystatechange', () => document.documentElement.toggleAttribute('data-native-popover',true), {once:true});",
                true,
            )
            .with_on_page_load_handler(move |event, _| {
                if matches!(event, wry::PageLoadEvent::Finished) {
                    let _ = loaded.unbounded_send(());
                }
            })
            .with_ipc_handler(move |request| {
                // 只认网页本身（同源、本机回环）发来的命令。
                let uri = request.uri().to_string();
                let expected = current.borrow().as_deref().and_then(bridge::origin).map(str::to_string);
                let from_page = bridge::origin(&uri).is_some_and(|origin| origin.starts_with("http://127.0.0.1:") && expected.as_deref() == Some(origin));
                if !from_page {
                    return;
                }
                let value: Option<serde_json::Value> = serde_json::from_str(request.body()).ok();
                if let Some(invoke) = value.filter(|value| value.get("type").and_then(|kind| kind.as_str()) == Some("invoke")).as_ref().and_then(bridge::parse) {
                    let _ = invokes.send((role, invoke));
                }
            })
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
                self.webview = Some(cx.new(|_| webview));
                cx.notify();
            }
            Err(error) => eprintln!("u-brain-native: {}网页创建失败：{error}", role_name(self.role)),
        }
    }

    fn sync_material(&self, cx: &mut Context<Self>) {
        let palette = cx.global::<Appearance>().0;
        let mode = palette.glass.as_str();
        let theme = crate::app::page_event("you-brain:set-theme", &palette.theme.as_str().into());
        self.run_script(&format!("document.documentElement.dataset.glass='{mode}';{theme}"), cx);
        cx.notify();
    }

    pub fn run_script(&self, script: &str, cx: &mut Context<Self>) {
        if let Some(webview) = &self.webview {
            webview.update(cx, |webview, _| {
                let _ = webview.raw().evaluate_script(script);
            });
        }
    }

    /// 摆出面板并给它焦点（键盘输入进面板网页），不激活整个 App。
    pub fn present_focused(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.guard_until.set(Instant::now() + BLUR_GUARD);
        window.activate_window();
        if let Some(webview) = &self.webview {
            webview.focus_handle(cx).focus(window, cx);
        }
    }
}

fn role_name(role: Role) -> &'static str {
    match role {
        Role::Panel => "托盘面板",
        Role::Reminder => "提醒弹框",
    }
}

impl Render for WebWindow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = cx.global::<Appearance>().0;
        div().size_full().relative()
            .child(glass::backdrop(p, window, cx))
            .child(glass::navigation(p, self.role.radius() as f32).absolute().inset_0())
            .children(self.webview.clone())
    }
}
