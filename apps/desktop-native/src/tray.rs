//! 菜单栏图标：和 Tauri 壳 `install_tray` 一样的模板图标、标题、提示和右键菜单。
//! 左键点图标开关托盘面板；标题和提示来自 `status_view`（由 `notify` 的后台线程算好送来）。

use tray_icon::menu::{Menu, MenuEvent, MenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use you_brain_desktop_core::status_view::{self, TrayPresentation};

use crate::mac;

const ICON: &[u8] = include_bytes!("../../desktop/src-tauri/icons/tray-template.png");

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrayAction {
    /// 左键点图标：开关面板，面板挂在图标下面。
    Clicked,
    OpenPanel,
    OpenMain,
    Sync,
    Quit,
}

pub struct Tray {
    icon: TrayIcon,
    shown: Option<TrayPresentation>,
}

impl Tray {
    /// 必须在主线程、应用跑起来以后建。
    pub fn new() -> Result<Self, String> {
        let menu = Menu::new();
        for (id, label) in [("open-panel", "打开面板"), ("open-main", "打开完整窗口"), ("sync", "立即同步"), ("quit", "退出")] {
            menu.append(&MenuItem::with_id(id, label, true, None)).map_err(|error| error.to_string())?;
        }
        let disconnected = status_view::disconnected();
        let icon = TrayIconBuilder::new()
            .with_icon(load_icon()?)
            .with_icon_as_template(true)
            .with_menu(Box::new(menu))
            .with_menu_on_left_click(false)
            .with_tooltip(&disconnected.tooltip)
            .build()
            .map_err(|error| error.to_string())?;
        let mut tray = Self { icon, shown: None };
        tray.show(disconnected);
        Ok(tray)
    }

    pub fn show(&mut self, view: TrayPresentation) {
        if self.shown.as_ref() == Some(&view) {
            return;
        }
        if let Some(item) = self.icon.ns_status_item() {
            mac::shrink_status_title(&item);
        }
        self.icon.set_title(Some(&view.title));
        let _ = self.icon.set_tooltip(Some(&view.tooltip));
        self.shown = Some(view);
    }

    /// 图标在屏幕上的位置和所在屏幕的可用区域，面板按它摆。
    pub fn anchor(&self) -> Option<(you_brain_desktop_core::geometry::PxRect, you_brain_desktop_core::geometry::PxRect)> {
        let item = self.icon.ns_status_item()?;
        mac::status_item_frame(&item)
    }

    /// 取走这段时间的点击和菜单选择。
    pub fn actions(&self) -> Vec<TrayAction> {
        let mut actions = Vec::new();
        while let Ok(event) = TrayIconEvent::receiver().try_recv() {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                actions.push(TrayAction::Clicked);
            }
        }
        while let Ok(event) = MenuEvent::receiver().try_recv() {
            let action = match event.id().as_ref() {
                "open-panel" => TrayAction::OpenPanel,
                "open-main" => TrayAction::OpenMain,
                "sync" => TrayAction::Sync,
                "quit" => TrayAction::Quit,
                _ => continue,
            };
            actions.push(action);
        }
        actions
    }
}

fn load_icon() -> Result<Icon, String> {
    let image = image::load_from_memory_with_format(ICON, image::ImageFormat::Png).map_err(|error| error.to_string())?.into_rgba8();
    let (width, height) = image.dimensions();
    Icon::from_rgba(image.into_raw(), width, height).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_icon_decodes() {
        assert!(load_icon().is_ok());
    }
}
