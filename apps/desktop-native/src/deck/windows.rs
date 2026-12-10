//! 终端和远程桌面开在各自的窗口里，主窗口留给 T3，两边能同时操作。
//! 终端窗口按设备分（本机一个、每台远端设备一个），窗口里照旧用标签切会话；远程桌面每台设备一个。
//! 关窗口只是断开画面，tty7 里的会话照常运行。

use std::collections::HashMap;

use gpui_kit::prelude::*;
use gpui_kit::*;
use gpui_webview::WebView;

use super::{Deck, encode_query, endpoints};
use crate::theme::Palette;
use crate::topbar::{self, Language};

const TERMINAL_SIZE: (f32, f32) = (1100.0, 760.0);
const REMOTE_SIZE: (f32, f32) = (1200.0, 800.0);
/// 每多开一个窗口往右下错开一点，不把前一个完全盖住。
const CASCADE: f32 = 28.0;

#[derive(Default)]
pub struct Windows {
    /// 设备（`local` 或设备 id）→ 终端窗口。
    terminals: HashMap<String, (AnyWindowHandle, WeakEntity<Deck>)>,
    /// 设备 id → 远程桌面窗口。
    remotes: HashMap<String, AnyWindowHandle>,
}

impl Windows {
    /// 打开某个会话：这台设备的终端窗口开着就加一个标签并叫到前面，否则新开一个。
    pub fn open_terminal(&mut self, main: &Entity<Deck>, device: Option<String>, pane: u32, cx: &mut App) {
        let key = device.unwrap_or_else(|| endpoints::LOCAL_ID.to_string());
        if let Some((handle, deck)) = self.terminals.get(&key) {
            if let Some(deck) = deck.upgrade() {
                let shown = handle.update(cx, |_, window, cx| {
                    window.activate_window();
                    deck.update(cx, |deck, cx| deck.open_pane(pane, window, cx));
                });
                if shown.is_ok() {
                    return;
                }
            }
        }
        let main = main.read(cx);
        let (endpoint, origin) = (main.endpoint.clone(), main.web_origin.clone());
        let (language, palette) = (main.language, main.palette);
        let view = main.view.clone().filter(|_| main.sessions_key == key);
        let (colors, font_override) = (main.colors.clone(), main.font_override);
        let titlebar = TitlebarOptions {
            title: Some(format!("U-Brain {}", main.texts().terminal).into()),
            // 终端自己画顶栏，红绿灯和标签同一行。
            appears_transparent: true,
            traffic_light_position: Some(point(px(topbar::TRAFFIC_LIGHTS.0), px(topbar::TRAFFIC_LIGHTS.1))),
        };
        let options = self.options(titlebar, TERMINAL_SIZE, cx);
        let device_key = key.clone();
        let opened = gpui_kit::open_window(options, cx, move |window, cx| {
            cx.new(|cx| {
                let mut deck = Deck::new(endpoint, origin, language, palette, window, cx);
                deck.terminal_window = true;
                deck.sessions_key = device_key;
                deck.visible = true;
                deck.view = view;
                deck.colors = colors;
                deck.font_override = font_override;
                deck.reload_sessions(cx);
                deck.open_pane(pane, window, cx);
                deck
            })
        });
        match opened {
            Ok((handle, deck)) => {
                self.terminals.insert(key, (handle, deck.downgrade()));
            }
            Err(error) => eprintln!("u-brain-native: 开终端窗口失败：{error}"),
        }
    }

    /// 打开某台设备的远程桌面；开着就叫到前面。
    pub fn open_remote(&mut self, main: &Entity<Deck>, device: &str, name: &str, cx: &mut App) {
        if let Some(handle) = self.remotes.get(device) {
            if handle.update(cx, |_, window, _| window.activate_window()).is_ok() {
                return;
            }
        }
        let main = main.read(cx);
        // `t3=0`：T3 一直在主窗口里，页面不用再给「回到 T3」。
        let url = main.part_url(&format!("part=rd&device={}&name={}&t3=0", encode_query(device), encode_query(name)));
        let origin = main.web_origin.clone();
        let titlebar = TitlebarOptions {
            title: Some(main.t3_texts().rd_open.replace("{name}", name).into()),
            ..Default::default()
        };
        let options = self.options(titlebar, REMOTE_SIZE, cx);
        let opened = gpui_kit::open_window(options, cx, move |window, cx| cx.new(|cx| RemoteWindow::new(&url, &origin, window, cx)));
        match opened {
            Ok((handle, _)) => {
                self.remotes.insert(device.to_string(), handle);
            }
            Err(error) => eprintln!("u-brain-native: 开远程桌面窗口失败：{error}"),
        }
    }

    fn options(&self, titlebar: TitlebarOptions, (width, height): (f32, f32), cx: &mut App) -> WindowOptions {
        let mut bounds = Bounds::centered(None, size(px(width), px(height)), cx);
        let shift = px(CASCADE * (self.terminals.len() + self.remotes.len() + 1) as f32);
        bounds.origin.x += shift;
        bounds.origin.y += shift;
        WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(titlebar),
            ..Default::default()
        }
    }

    pub fn set_palette(&self, palette: Palette, cx: &mut App) {
        for deck in self.terminals.values().filter_map(|(_, deck)| deck.upgrade()) {
            deck.update(cx, |deck, cx| deck.set_palette(palette, cx));
        }
    }

    pub fn set_language(&self, language: Language, cx: &mut App) {
        for deck in self.terminals.values().filter_map(|(_, deck)| deck.upgrade()) {
            deck.update(cx, |deck, cx| deck.set_language(language, cx));
        }
    }

    /// daemon 换了端口：旧窗口连的是旧地址，关掉。
    pub fn close_all(&mut self, cx: &mut App) {
        let terminals = self.terminals.drain().map(|(_, (handle, _))| handle);
        for handle in terminals.chain(self.remotes.drain().map(|(_, handle)| handle)) {
            let _ = handle.update(cx, |_, window, _| window.remove_window());
        }
    }
}

/// 远程桌面窗口：整个窗口就是现有的网页画面。
struct RemoteWindow {
    webview: Result<Entity<WebView>, String>,
}

impl RemoteWindow {
    fn new(url: &str, origin: &str, window: &mut Window, cx: &mut Context<Self>) -> Self {
        // 这个页面不往外壳发消息，接收端直接丢掉。
        let (sender, _) = futures::channel::mpsc::unbounded();
        Self { webview: super::t3::build_part_webview(url, origin, sender, false, window, cx) }
    }
}

impl Render for RemoteWindow {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        match &self.webview {
            Ok(webview) => div().size_full().child(webview.clone()),
            Err(error) => div().size_full().flex().items_center().justify_center().child(error.clone()),
        }
    }
}
