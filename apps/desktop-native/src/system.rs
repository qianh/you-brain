//! 系统集成的总调度（Tauri 壳 `lib.rs` 里托盘、面板、弹框、通知、快捷键、开机启动那部分）：
//! 跟着主窗口连上的 daemon 走，托盘点击、菜单、全局快捷键、后台提醒都在这里落地。

use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Duration;

use gpui_kit::*;
use serde_json::Value;
use you_brain_desktop_core::daemon::DaemonEndpoint;
use you_brain_desktop_core::geometry::{self, PxPoint, PxRect, PxSize};
use you_brain_desktop_core::local_path;
use you_brain_desktop_core::shortcut::effective_shortcut;

use crate::app::{Shell, dev_web_origin};
use crate::mac;
use crate::notify::{self, Event, Notifier};
use crate::popup::{Role, WebWindow};
use crate::shortcut::GlobalShortcut;
use crate::tray::{Sample, Tray, TrayAction};
use crate::web::bridge;
use crate::autostart;

const TICK: Duration = Duration::from_millis(50);
const PANEL_GAP: f64 = 6.0;
const POPUP_TOP_INSET: f64 = 64.0;

pub struct System {
    main: AnyWindowHandle,
    shell: Entity<Shell>,
    tray: Option<Tray>,
    panel: Option<WindowHandle<WebWindow>>,
    popup: Option<WindowHandle<WebWindow>>,
    shortcut: GlobalShortcut,
    notifier: Notifier,
    invokes: Receiver<(Role, bridge::Invoke)>,
    invoke_sender: Sender<(Role, bridge::Invoke)>,
    endpoint: Option<DaemonEndpoint>,
}

impl System {
    pub fn start(main: AnyWindowHandle, shell: Entity<Shell>, cx: &mut App) -> Entity<System> {
        let data_dir = you_brain_desktop_core::health::current_data_dir();
        let shell_file = notify::read_shell(&data_dir);
        let bundled = notify::bundle_name().is_some();
        let deliver = bundled || std::env::var("U_BRAIN_NATIVE_NOTIFY").is_ok_and(|value| value == "1");
        if bundled {
            autostart::apply(shell_file.autostart.unwrap_or(true));
        }
        let tray = Tray::new().map_err(|error| eprintln!("u-brain-native: 菜单栏图标建不起来：{error}")).ok();
        let mut shortcut = GlobalShortcut::new();
        shortcut.set(&effective_shortcut(None, shell_file.shortcut.as_deref()));
        let (invoke_sender, invokes) = mpsc::channel();
        let system = cx.new(|_| System {
            main,
            shell,
            tray,
            panel: None,
            popup: None,
            shortcut,
            notifier: Notifier::spawn(data_dir, deliver),
            invokes,
            invoke_sender,
            endpoint: None,
        });
        if system.read(cx).tray.is_some() {
            let weak = system.downgrade();
            cx.spawn(async move |cx| {
                let mut previous = None;
                loop {
                    let sample = cx.background_executor().spawn(async { Sample::read() }).await;
                    let title = sample.title(previous.as_ref());
                    if weak.update(cx, |system, _| {
                        if let Some(tray) = &mut system.tray {
                            tray.show_metrics(title);
                        }
                    }).is_err() {
                        break;
                    }
                    previous = Some(sample);
                    cx.background_executor().timer(Duration::from_secs(1)).await;
                }
            }).detach();
        }
        let weak = system.downgrade();
        cx.spawn(async move |cx| {
            loop {
                cx.background_executor().timer(TICK).await;
                if weak.update(cx, |system, cx| system.tick(cx)).is_err() {
                    return;
                }
            }
        })
        .detach();
        system
    }

    fn tick(&mut self, cx: &mut Context<Self>) {
        let endpoint = self.shell.read(cx).endpoint();
        if endpoint != self.endpoint {
            self.endpoint = endpoint.clone();
            self.notifier.set_endpoint(endpoint);
            self.load_pages(cx);
        }
        let actions = self.tray.as_ref().map(Tray::actions).unwrap_or_default();
        for action in actions {
            match action {
                TrayAction::Clicked => self.toggle_panel(true, true, cx),
                TrayAction::OpenPanel => self.toggle_panel(false, false, cx),
                TrayAction::OpenMain => self.show_main(None, cx),
                TrayAction::Sync => self.notifier.sync_now(),
                TrayAction::Quit => self.shell.update(cx, |shell, cx| shell.quit(cx)),
            }
        }
        if self.shortcut.pressed() {
            self.toggle_panel(false, true, cx);
        }
        while let Ok(event) = self.notifier.events.try_recv() {
            match event {
                Event::Tray(view) => {
                    if let Some(tray) = &mut self.tray {
                        tray.show(view);
                    }
                }
                Event::Popup => self.show_reminder_popup(cx),
                Event::Shortcut(text) => self.shortcut.set(&text),
            }
        }
        while let Ok((role, invoke)) = self.invokes.try_recv() {
            self.invoke(role, invoke, cx);
        }
    }

    /// 网页地址：开发时可以指到 Vite 等（同主窗口），否则就是 daemon。
    fn origin(&self) -> Option<String> {
        let endpoint = self.endpoint.as_ref()?;
        Some(dev_web_origin().unwrap_or_else(|| format!("http://127.0.0.1:{}", endpoint.port)))
    }

    /// daemon 连上或换了端口：已建的面板、弹框跟到新地址。
    fn load_pages(&mut self, cx: &mut Context<Self>) {
        let Some(origin) = self.origin() else { return };
        for handle in [self.panel, self.popup].into_iter().flatten() {
            let _ = handle.update(cx, |page, window, cx| page.load(&origin, window, cx));
        }
    }

    fn page(&mut self, role: Role, cx: &mut Context<Self>) -> Option<WindowHandle<WebWindow>> {
        let slot = match role {
            Role::Panel => &mut self.panel,
            Role::Reminder => &mut self.popup,
        };
        if slot.is_none() {
            *slot = WebWindow::open(role, self.invoke_sender.clone(), cx);
        }
        let handle = *slot;
        if let (Some(handle), Some(origin)) = (handle, self.origin()) {
            let _ = handle.update(cx, |page, window, cx| page.load(&origin, window, cx));
        }
        handle
    }

    /// 托盘面板：`anchored` 时挂在菜单栏图标下面，否则放在鼠标所在屏幕右上角；`toggle` 时已开着就收起。
    fn toggle_panel(&mut self, anchored: bool, toggle: bool, cx: &mut Context<Self>) {
        let anchor = if anchored { self.tray.as_ref().and_then(Tray::anchor) } else { None };
        let Some(panel) = self.page(Role::Panel, cx) else { return };
        let _ = panel.update(cx, |page, window, cx| {
            if toggle && mac::is_visible(window) {
                mac::hide(window);
                return;
            }
            let panel = to_px_size(Role::Panel.size());
            let origin = match anchor.filter(|(icon, _)| geometry::tray_rect_usable(*icon)) {
                Some((icon, area)) => geometry::panel_origin(icon, panel, area, PANEL_GAP),
                None => geometry::fallback_origin(panel, mac::work_area_at_pointer().unwrap_or(DEFAULT_AREA)),
            };
            mac::move_to(window, origin);
            page.present_focused(window, cx);
        });
    }

    /// 有新提醒：弹框放到鼠标所在屏幕上方居中、置顶，但不抢焦点（静默设置已在后台线程过滤）。
    fn show_reminder_popup(&mut self, cx: &mut Context<Self>) {
        if self.endpoint.is_none() {
            return;
        }
        let Some(popup) = self.page(Role::Reminder, cx) else { return };
        let _ = popup.update(cx, |_, window, _| {
            let area = mac::work_area_at_pointer().unwrap_or(DEFAULT_AREA);
            let width = to_px_size(Role::Reminder.size()).width;
            mac::move_to(window, PxPoint { x: area.x + ((area.width - width) / 2.0).max(0.0), y: area.y + POPUP_TOP_INSET });
            mac::present_without_focus(window);
        });
    }

    /// 打开托盘面板（不是开关）：放在鼠标所在屏幕右上角。
    pub fn open_panel(&mut self, cx: &mut Context<Self>) {
        self.toggle_panel(false, false, cx);
    }

    pub fn show_main(&mut self, path: Option<String>, cx: &mut Context<Self>) {
        cx.activate(true);
        let shell = self.shell.clone();
        let _ = self.main.update(cx, |_, window, cx| {
            if let Some(path) = path {
                shell.update(cx, |shell, cx| shell.navigate(&path, window, cx));
            }
            window.activate_window();
        });
    }

    fn invoke(&mut self, role: Role, invoke: bridge::Invoke, cx: &mut Context<Self>) {
        let id = invoke.id;
        let command = match invoke.command {
            Ok(command) => command,
            Err(error) => return self.settle(role, id, Err(error), cx),
        };
        eprintln!("u-brain-native: 网页命令 {}（{}）", command.name(), if role == Role::Panel { "托盘面板" } else { "提醒弹框" });
        let result = match command {
            bridge::Command::OpenMainWindow(path) => {
                self.show_main(path, cx);
                Ok(Value::Null)
            }
            bridge::Command::Quit => {
                self.settle(role, id, Ok(Value::Null), cx);
                self.shell.update(cx, |shell, cx| shell.quit(cx));
                return;
            }
            bridge::Command::QuitNow => {
                cx.quit();
                return;
            }
            bridge::Command::OpenLocalPath(path) => local_path::open(&path).map(|_| Value::Null),
            bridge::Command::HideReminderPopup => {
                if let Some(popup) = self.popup {
                    let _ = popup.update(cx, |_, window, _| mac::hide(window));
                }
                Ok(Value::Null)
            }
            bridge::Command::GetSilentNotifications => Ok(Value::Bool(self.notifier.silent())),
            bridge::Command::SetSilentNotifications(enabled) if role == Role::Panel => self.notifier.set_silent(enabled).map(|_| {
                if let Some(popup) = self.popup {
                    let _ = popup.update(cx, |page, _, cx| page.run_script("window.dispatchEvent(new Event('you-brain-silent-notifications-changed'))", cx));
                }
                Value::Null
            }),
            bridge::Command::SetSilentNotifications(_) => Err("只能从托盘面板修改静默通知设置".into()),
            bridge::Command::PrepareDshCookies(_) | bridge::Command::PickPaths { .. } => Err("这个窗口不支持该命令".into()),
        };
        self.settle(role, id, result, cx);
    }

    fn settle(&mut self, role: Role, id: u64, result: Result<Value, String>, cx: &mut Context<Self>) {
        if let Err(error) = &result {
            eprintln!("u-brain-native: 网页命令没成功：{error}");
        }
        let handle = match role {
            Role::Panel => self.panel,
            Role::Reminder => self.popup,
        };
        if let Some(handle) = handle {
            let script = bridge::settle_script(id, &result);
            let _ = handle.update(cx, |page, _, cx| page.run_script(&script, cx));
        }
    }
}

/// 读不到屏幕时的兜底（同 Tauri 壳）。
const DEFAULT_AREA: PxRect = PxRect { x: 0.0, y: 0.0, width: 1440.0, height: 900.0 };

fn to_px_size(size: Size<Pixels>) -> PxSize {
    PxSize { width: f64::from(f32::from(size.width)), height: f64::from(f32::from(size.height)) }
}
