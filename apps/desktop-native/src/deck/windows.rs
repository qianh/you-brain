//! 终端和远程桌面开在各自的窗口里，主窗口留给 T3，两边能同时操作。
//! 终端窗口按设备分（本机一个、每台远端设备一个），窗口里照旧用标签切会话；桌面、仅观看、文件各自独立。
//! 关窗口只是断开画面，tty7 里的会话照常运行。

use std::collections::HashMap;

use gpui_kit::prelude::*;
use gpui_kit::*;
use gpui_webview::WebView;

use super::{Deck, encode_query, endpoints, ui};
use crate::theme::Palette;
use crate::topbar::{self, Language};

const TERMINAL_SIZE: (f32, f32) = (1100.0, 760.0);
const REMOTE_SIZE: (f32, f32) = (1200.0, 800.0);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum RemoteMode {
    Control,
    View,
    Files,
}

impl RemoteMode {
    pub(super) const ALL: [Self; 3] = [Self::Control, Self::View, Self::Files];

    pub(super) fn label(self, zh: bool) -> &'static str {
        match (self, zh) {
            (Self::Control, true) => "远程桌面",
            (Self::Control, false) => "Desktop",
            (Self::View, true) => "仅观看",
            (Self::View, false) => "View only",
            (Self::Files, true) => "文件传输",
            (Self::Files, false) => "Files",
        }
    }

    pub(super) fn icon(self) -> &'static str {
        match self {
            Self::Control => "screen-share",
            Self::View => "eye",
            Self::Files => "folder",
        }
    }

    fn query(self, device: &str, name: &str) -> String {
        let suffix = match self {
            Self::Control => "",
            Self::View => "&mode=view",
            Self::Files => "&mode=files",
        };
        format!("part=rd&device={}&name={}&t3=0{suffix}", encode_query(device), encode_query(name))
    }
}
/// 每多开一个窗口往右下错开一点，不把前一个完全盖住。
const CASCADE: f32 = 28.0;

#[derive(Default)]
pub struct Windows {
    /// 设备（`local` 或设备 id）→ 终端窗口。
    terminals: HashMap<String, (AnyWindowHandle, WeakEntity<Deck>)>,
    remotes: HashMap<(String, RemoteMode), (AnyWindowHandle, WeakEntity<RemoteWindow>)>,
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
    pub fn open_remote(&mut self, main: &Entity<Deck>, device: &str, name: &str, mode: RemoteMode, cx: &mut App) {
        let key = (device.to_string(), mode);
        if let Some((handle, _)) = self.remotes.get(&key) {
            if handle.update(cx, |_, window, _| window.activate_window()).is_ok() {
                return;
            }
        }
        let main = main.read(cx);
        // `t3=0`：T3 一直在主窗口里，页面不用再给「回到 T3」。
        let url = main.part_url(&mode.query(device, name));
        let origin = main.web_origin.clone();
        let zh = main.language == Language::Zh;
        let palette = main.palette;
        let titlebar = TitlebarOptions {
            title: Some(format!("{} · {name}", mode.label(zh)).into()),
            ..Default::default()
        };
        let options = self.options(titlebar, if mode == RemoteMode::Files { (880.0, 640.0) } else { REMOTE_SIZE }, cx);
        let opened = gpui_kit::open_window(options, cx, move |window, cx| cx.new(|cx| RemoteWindow::new(&url, &origin, palette, zh, window, cx)));
        match opened {
            Ok((handle, remote)) => {
                self.remotes.insert(key, (handle, remote.downgrade()));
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
        for remote in self.remotes.values().filter_map(|(_, remote)| remote.upgrade()) {
            remote.update(cx, |remote, cx| {
                remote.palette = palette;
                cx.notify();
            });
        }
    }

    pub fn set_language(&self, language: Language, cx: &mut App) {
        for deck in self.terminals.values().filter_map(|(_, deck)| deck.upgrade()) {
            deck.update(cx, |deck, cx| deck.set_language(language, cx));
        }
        for remote in self.remotes.values().filter_map(|(_, remote)| remote.upgrade()) {
            remote.update(cx, |remote, cx| {
                remote.zh = language == Language::Zh;
                cx.notify();
            });
        }
    }

    /// daemon 换了端口：旧窗口连的是旧地址，关掉。
    pub fn close_all(&mut self, cx: &mut App) {
        let terminals = self.terminals.drain().map(|(_, (handle, _))| handle);
        for handle in terminals.chain(self.remotes.drain().map(|(_, (handle, _))| handle)) {
            let _ = handle.update(cx, |_, window, _| window.remove_window());
        }
    }
}

struct RemoteWindow {
    webview: Result<Entity<WebView>, String>,
    original_size: Option<Size<Pixels>>,
    pinned: bool,
    palette: Palette,
    zh: bool,
}

impl RemoteWindow {
    fn new(url: &str, origin: &str, palette: Palette, zh: bool, window: &mut Window, cx: &mut Context<Self>) -> Self {
        // 这个页面不往外壳发消息，接收端直接丢掉。
        let (sender, _) = futures::channel::mpsc::unbounded();
        Self { webview: super::t3::build_part_webview(url, origin, sender, false, window, cx), original_size: None, pinned: false, palette, zh }
    }
}

impl Render for RemoteWindow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let palette = self.palette;
        let zh = self.zh;
        let mut bar = div().flex().flex_none().items_center().justify_end().gap(px(4.0)).h(px(30.0)).px(px(8.0));
        if !window.is_fullscreen() {
            let label = match (self.original_size.is_some(), zh) {
                (true, true) => "还原大小",
                (false, true) => "小窗",
                (true, false) => "Restore size",
                (false, false) => "Compact",
            };
            bar = bar.child(ui::button_with_icon("compact", "maximize", label, ui::Variant::Ghost, true, palette)
                .on_click(cx.listener(|this, _, window, cx| {
                    if let Some(previous) = this.original_size.take() {
                        window.resize(previous);
                    } else {
                        this.original_size = Some(window.viewport_size());
                        window.resize(size(px(540.0), px(380.0)));
                    }
                    cx.notify();
                })));
            #[cfg(target_os = "macos")]
            {
                let label = match (self.pinned, zh) {
                    (true, true) => "取消置顶",
                    (false, true) => "置顶",
                    (true, false) => "Unpin",
                    (false, false) => "Always on top",
                };
                let variant = if self.pinned { ui::Variant::Primary } else { ui::Variant::Ghost };
                bar = bar.child(ui::button_with_icon("pin", "arrow-up", label, variant, true, palette)
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.pinned = !this.pinned;
                        crate::mac::set_floating(window, this.pinned);
                        cx.notify();
                    })));
            }
        }
        let content = match &self.webview {
            Ok(webview) => div().child(webview.clone()),
            Err(error) => div().flex().items_center().justify_center().child(error.clone()),
        };
        div().size_full().flex().flex_col().bg(ui::color(palette.surface)).text_color(ui::color(palette.text))
            .when(!window.is_fullscreen(), |root| root.child(bar))
            .child(content.flex_1().min_h_0())
    }
}

#[cfg(test)]
mod tests {
    use super::RemoteMode;

    #[test]
    fn remote_modes_are_separate_and_names_cannot_override_the_mode() {
        assert_eq!(RemoteMode::Control.query("mac", "A"), "part=rd&device=mac&name=A&t3=0");
        assert_eq!(RemoteMode::View.query("mac", "A&mode=files"), "part=rd&device=mac&name=A%26mode%3Dfiles&t3=0&mode=view");
        assert_eq!(RemoteMode::Files.query("a+b", "B"), "part=rd&device=a%2Bb&name=B&t3=0&mode=files");
    }
}
