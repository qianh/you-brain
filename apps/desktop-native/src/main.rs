//! U-Brain 原生桌面壳（GPUI）。方案见 `docs/superpowers/plans/2026-12-07-原生桌面壳第一步.md`。
//! 外观和现在的 U-Brain 一致：顶栏原生照原样画，还没迁成原生的页面用内嵌 webview 承载；
//! 打包后就是 U-Brain.app（见 `scripts/bundle.ts`）。

mod app;
mod assets;
mod autostart;
mod daemon_link;
mod deck;
mod drag;
mod glass;
#[cfg(target_os = "macos")]
mod mac;
mod motion;
mod nav;
mod notify;
#[cfg(target_os = "macos")]
mod page_keys;
mod palette;
mod popup;
mod shortcut;
mod single_instance;
mod system;
mod today;
mod topics;
mod todos;
mod i18n;
mod markdown;
mod markdown_view;
mod settings;
mod search;
mod status;
mod theme;
mod topbar;
mod tray;
mod web;
mod window_state;

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::mpsc::TryRecvError;
use std::time::Duration;

use gpui_kit::*;
use you_brain_desktop_core::health::current_data_dir;
use you_brain_desktop_core::route::normalize_app_path;

use app::{EditCommand, Shell};
use single_instance::Acquired;

actions!(u_brain_native, [Quit, Hide, Minimize, Cut, Copy, Paste, SelectAll, Undo, Redo]);

/// 第一次打开时和 Tauri 壳主窗口一样大；之后恢复上次的大小和位置（`window_state`）。
const WINDOW_WIDTH: f32 = 1100.0;
const WINDOW_HEIGHT: f32 = 760.0;
const FORWARD_POLL: Duration = Duration::from_millis(200);

/// 应用菜单和编辑菜单。没有编辑菜单时，内嵌网页里的 ⌘C、⌘V、⌘X、⌘A 都不起作用：
/// macOS 靠菜单项把这些键变成发给网页的 `copy:` 等消息。
fn install_menus(cx: &mut App) {
    // 这几个绑定只为让菜单项显示快捷键：放在界面里不存在的 "Editor" 上下文，
    // GPUI 自己不会接这些键，按键经菜单发给当前焦点（网页），撤销和重做由外壳转给网页。
    cx.bind_keys([
        KeyBinding::new("cmd-x", Cut, Some("Editor")),
        KeyBinding::new("cmd-c", Copy, Some("Editor")),
        KeyBinding::new("cmd-v", Paste, Some("Editor")),
        KeyBinding::new("cmd-a", SelectAll, Some("Editor")),
        KeyBinding::new("cmd-z", Undo, Some("Editor")),
        KeyBinding::new("cmd-shift-z", Redo, Some("Editor")),
        KeyBinding::new("cmd-m", Minimize, Some("Editor")),
    ]);
    cx.set_menus(vec![
        Menu::new("U-Brain").items([
            MenuItem::action("隐藏 U-Brain", Hide),
            MenuItem::separator(),
            MenuItem::action("退出 U-Brain", Quit),
        ]),
        Menu::new("编辑").items([
            MenuItem::os_action("撤销", Undo, OsAction::Undo),
            MenuItem::os_action("重做", Redo, OsAction::Redo),
            MenuItem::separator(),
            MenuItem::os_action("剪切", Cut, OsAction::Cut),
            MenuItem::os_action("拷贝", Copy, OsAction::Copy),
            MenuItem::os_action("粘贴", Paste, OsAction::Paste),
            MenuItem::os_action("全选", SelectAll, OsAction::SelectAll),
        ]),
        Menu::new("窗口").items([MenuItem::action("最小化", Minimize)]),
    ]);
}

fn main() {
    // 冷启动耗时（性能指标表第一项）：进程进到 main 到主窗口画出第一帧。
    let started = std::time::Instant::now();
    let data_dir = current_data_dir();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let instance = match single_instance::acquire(&data_dir, &args) {
        Ok(Acquired::Forwarded) => {
            eprintln!("u-brain-native: 已在运行，已把它叫到前台");
            return;
        }
        Ok(Acquired::Primary(instance)) => Some(instance),
        Err(error) => {
            eprintln!("u-brain-native: 单实例锁不可用，照常启动：{error}");
            None
        }
    };
    let initial = args.iter().find_map(|arg| normalize_app_path(arg).ok());
    let link = daemon_link::spawn(data_dir.clone());

    // Dock 图标、再次打开 App：主窗口收起了就重新摆出来（同 Tauri 壳的 Reopen）。
    let system: Rc<RefCell<Option<Entity<system::System>>>> = Rc::default();
    let application = gpui_kit::application().with_assets(assets::Assets);
    let reopen = system.clone();
    application.on_reopen(move |cx| {
        if let Some(system) = reopen.borrow().clone() {
            system.update(cx, |system, cx| system.show_main(None, cx));
        }
    });
    application.run(move |cx| {
        gpui_kit::init(cx);
        #[cfg(target_os = "macos")]
        page_keys::install();
        cx.on_action(|_: &Hide, cx| cx.hide());
        cx.bind_keys([KeyBinding::new("cmd-q", Quit, None), KeyBinding::new("cmd-h", Hide, None)]);
        cx.bind_keys(app::key_bindings());
        cx.bind_keys(palette::key_bindings());
        install_menus(cx);
        glass::wallpaper::init(&data_dir, cx);

        let (bounds, display_id) = window_state::restore(&data_dir, cx)
            .unwrap_or_else(|| (Bounds::centered(None, size(px(WINDOW_WIDTH), px(WINDOW_HEIGHT)), cx), None));
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            display_id,
            window_background: WindowBackgroundAppearance::Transparent,
            // 标题栏透明，红绿灯和顶栏同一行（同 Tauri 壳的 Overlay 标题栏）。
            titlebar: Some(TitlebarOptions {
                title: Some("U-Brain".into()),
                appears_transparent: true,
                traffic_light_position: Some(point(px(topbar::TRAFFIC_LIGHTS.0), px(topbar::TRAFFIC_LIGHTS.1))),
            }),
            ..Default::default()
        };
        let (handle, shell) = gpui_kit::open_window(options, cx, |window, cx| {
            window.on_next_frame(move |_, _| {
                eprintln!("u-brain-native: 主窗口首帧 {} ms", started.elapsed().as_millis());
            });
            cx.new(|cx| {
                window_state::track(data_dir, window, cx);
                Shell::new(window, cx, link, initial)
            })
        })
        .expect("打开主窗口失败");
        // gpui-component 默认给 Root 铺满实色，清掉这层才能透出窗口底景。
        handle.downcast::<gpui_kit::base::Root>().expect("主窗口 Root")
            .update(cx, |root, _, cx| {
                root.style().background = Some(rgba(0).into());
                cx.notify();
            }).expect("设置主窗口背景失败");
        // 菜单里的撤销、重做走 GPUI 动作，转给主窗口；最小化作用在当前窗口上（远程桌面也是独立窗口）。
        let edit = std::rc::Rc::new({
            let shell = shell.clone();
            move |command: EditCommand, cx: &mut App| {
                let _ = handle.update(cx, |_, _, cx| shell.update(cx, |shell, cx| shell.edit(command, cx)));
            }
        });
        let (undo, redo) = (edit.clone(), edit);
        cx.on_action(move |_: &Undo, cx| undo(EditCommand::Undo, cx));
        cx.on_action(move |_: &Redo, cx| redo(EditCommand::Redo, cx));
        cx.on_action(|_: &Minimize, cx| {
            cx.defer(|cx| {
                if let Some(active) = cx.active_window() {
                    let _ = active.update(cx, |_, window, _| window.minimize_window());
                }
            });
        });
        // 退出先让网页把没写完的编辑写完（同 Tauri 壳）。
        let quitting = shell.clone();
        cx.on_action(move |_: &Quit, cx| quitting.update(cx, |shell, cx| shell.quit(cx)));
        cx.activate(true);
        *system.borrow_mut() = Some(system::System::start(handle, shell.clone(), cx));

        let Some(instance) = instance else { return };
        let forwarded = system.clone();
        cx.spawn(async move |cx| {
            loop {
                cx.background_executor().timer(FORWARD_POLL).await;
                let args = match instance.try_message() {
                    Ok(args) => args,
                    Err(TryRecvError::Empty) => continue,
                    Err(TryRecvError::Disconnected) => return,
                };
                // 带站内路径（深链）就在主窗口打开它；不带参数再启动一次是叫出托盘面板（同 Tauri 壳）。
                let path = args.iter().find_map(|arg| normalize_app_path(arg).ok());
                let system = forwarded.borrow().clone();
                let _ = cx.update(|cx| match (path, system) {
                    (None, Some(system)) => system.update(cx, |system, cx| system.open_panel(cx)),
                    (path, _) => {
                        cx.activate(true);
                        let _ = handle.update(cx, |_, window, cx| {
                            shell.update(cx, |shell, cx| shell.on_forwarded(path.into_iter().collect(), window, cx));
                        });
                    }
                });
            }
        })
        .detach();
    });
}
