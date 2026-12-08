//! 原生终端视图，行为对照网页 `deck-tty7-terminal.tsx`：
//! - 连接：回放期间先不显示，放完（150ms 没有新数据、收到 live 或最多 2 秒）直接停在最新内容；
//!   断线按退避自动重连，本机会话报错不重连；输入积压超过 1 MB 断开且不重发。
//! - 尺寸租约：持有时按本窗口尺寸排版并同步给 tty7；被收回时按 tty7 的尺寸显示，用户一操作就收回来。
//! - 输入：特殊键在 `on_key_down` 里编码；可打印字符和中文走输入法（EntityInputHandler）。
//! - 绘制：alacritty_terminal 维护状态，GPUI 按行合并文字直接画。

use std::ops::Range;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use alacritty_terminal::grid::{Dimensions as _, Scroll};
use alacritty_terminal::index::{Column, Line, Point as GridPoint, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::term::{TermMode, viewport_to_point};
use alacritty_terminal::vte::ansi::{Color, CursorShape, NamedColor, Rgb};
use futures::StreamExt as _;
use gpui_kit::prelude::*;
use gpui_kit::*;
use you_brain_desktop_core::client::LoopbackClient;

use super::appearance::{self, Appearance};
use super::colors;
use super::engine::Engine;
use super::extras;
use super::input::{self, KeyInput, MouseAction, MouseButton as ReportButton, MouseMods};
use super::latency::{self, Probe};
use super::link::{self, Link, LinkCmd, LinkEvent, Size, Target};
use super::links;
use crate::topbar::Language;

/// 回放期间这么久没有新数据，就当历史已放完。
const REPLAY_QUIET: Duration = Duration::from_millis(150);
/// 历史再长也最多藏这么久，之后边放边显示。
const REPLAY_MAX: Duration = Duration::from_secs(2);
/// live 之后隔这么久再核对一次 tty7 的尺寸（对端回显旧尺寸时以本窗口为准）。
const SIZE_CHECK: Duration = Duration::from_millis(60);
/// 同步输出（DEC 2026）最多等这么久就先画出来。
const SYNC_LIMIT: Duration = Duration::from_millis(150);
/// 光标闪烁半周期（xterm 600ms）。
const BLINK: Duration = Duration::from_millis(600);
/// 终端内边距（网页 `.deck-tty7-xterm .xterm { padding: 4px 6px }`）。
const PAD_X: f32 = 6.0;
const PAD_Y: f32 = 4.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Connecting,
    Ready,
    Disconnected,
    Exited,
}

/// 要上传的图片：剪贴板里的图片数据，或剪贴板里的本机图片文件。
enum ImageSource {
    Bytes(Vec<u8>),
    File(PathBuf),
}

pub enum TerminalEvent {
    /// 单独敲下的 `%`：打开 U-Brain 引用选择器（只在 `reference_enabled` 时）。
    ReferenceKey,
}

struct Texts {
    connecting: &'static str,
    disconnected: &'static str,
    exited: &'static str,
    reconnect: &'static str,
    pasting: &'static str,
    lease_lost: &'static str,
    drop_invalid: &'static str,
    remote_files: &'static str,
    backlog: &'static str,
}

fn texts(language: Language) -> Texts {
    match language {
        Language::Zh => Texts {
            connecting: "正在连接原终端…",
            disconnected: "连接已断开",
            exited: "终端会话已结束",
            reconnect: "重新连接",
            pasting: "正在保存图片…",
            lease_lost: "终端尺寸已交回 tty7；关闭后重新打开可使用当前窗口尺寸。",
            drop_invalid: "文件路径含换行或其他控制字符，未粘贴。",
            remote_files: "这个会话在另一台设备上，本机文件只能粘贴图片。",
            backlog: "终端输入积压，连接已断开；未自动重发",
        },
        Language::En => Texts {
            connecting: "Connecting to the terminal…",
            disconnected: "Disconnected",
            exited: "Terminal session ended",
            reconnect: "Reconnect",
            pasting: "Saving image…",
            lease_lost: "The terminal size went back to tty7. Close and reopen to use the current window size.",
            drop_invalid: "A file path contains a line break or another control character. Nothing was pasted.",
            remote_files: "This session runs on another device; only image files can be pasted from here.",
            backlog: "Terminal input backed up, so the connection was closed. Nothing was resent.",
        },
    }
}

fn hsla(c: Rgb) -> Hsla {
    Rgba { r: c.r as f32 / 255.0, g: c.g as f32 / 255.0, b: c.b as f32 / 255.0, a: 1.0 }.into()
}

/// 字宽、行高（像素），按字体和字号量出来。
#[derive(Clone, Copy)]
struct Cell {
    width: Pixels,
    height: Pixels,
}

/// 正在按着的鼠标：上报给程序，还是自己选文字。
#[derive(Clone, Copy, PartialEq)]
enum Press {
    Report(ReportButton),
    Select { moved: bool },
}

pub struct TerminalView {
    target: Target,
    appearance: Appearance,
    /// 用户调过字号（写回 ui-prefs）；None 表示跟随 tty7。
    font_override: Option<f32>,
    family: Option<String>,
    language: Language,
    danger: Rgb,
    engine: Engine,
    link: Option<Link>,
    /// 每建一次连接加一，旧连接迟到的事件丢掉。
    generation: u64,
    focus: FocusHandle,
    status: Status,
    connected: bool,
    live: bool,
    revealed: bool,
    has_lease: bool,
    lease_lost: bool,
    server_size: Option<(u16, u16)>,
    failed: bool,
    retryable: bool,
    exited: bool,
    error: Option<String>,
    warning: Option<String>,
    pasting: bool,
    active: bool,
    reconnect_attempts: u32,
    reconnect: Option<Task<()>>,
    quiet: Option<Task<()>>,
    max_reveal: Option<Task<()>>,
    size_check: Option<Task<()>>,
    sync_flush: Option<Task<()>>,
    cell: Option<Cell>,
    /// 本窗口能放下的行列。
    grid: (usize, usize),
    /// 去掉内边距后的文字区域。
    bounds: Bounds<Pixels>,
    marked: Option<String>,
    scroll_accum: f32,
    last_input: String,
    passthrough: bool,
    pub reference_enabled: bool,
    press: Option<Press>,
    hover_link: Option<(usize, Range<usize>, String)>,
    blink_on: bool,
    blink_epoch: u64,
    probe: Option<Probe>,
}

impl EventEmitter<TerminalEvent> for TerminalView {}

impl TerminalView {
    pub fn new(target: Target, appearance: Appearance, font_override: Option<f32>, language: Language, cx: &mut Context<Self>) -> Self {
        let mut appearance = appearance;
        if let Some(size) = font_override {
            appearance.font_size = size;
        }
        let mut view = Self {
            target,
            appearance,
            font_override,
            family: None,
            language,
            danger: Rgb { r: 0xf8, g: 0x71, b: 0x71 },
            engine: Engine::new(80, 24),
            link: None,
            generation: 0,
            focus: cx.focus_handle(),
            status: Status::Connecting,
            connected: false,
            live: false,
            revealed: false,
            has_lease: true,
            lease_lost: false,
            server_size: None,
            failed: false,
            retryable: false,
            exited: false,
            error: None,
            warning: None,
            pasting: false,
            active: true,
            reconnect_attempts: 0,
            reconnect: None,
            quiet: None,
            max_reveal: None,
            size_check: None,
            sync_flush: None,
            cell: None,
            grid: (0, 0),
            bounds: Bounds::default(),
            marked: None,
            scroll_accum: 0.0,
            last_input: String::new(),
            passthrough: false,
            reference_enabled: false,
            press: None,
            hover_link: None,
            blink_on: true,
            blink_epoch: 0,
            probe: latency::enabled().then(Probe::default),
        };
        view.start_blink(cx);
        view
    }

    #[allow(dead_code)] // 原生指挥台（Task 6）切标签、换字体时用。
    pub fn pane(&self) -> u32 {
        self.target.pane
    }

    #[allow(dead_code)] // 原生指挥台（Task 6）切标签、换字体时用。
    pub fn status(&self) -> Status {
        self.status
    }

    /// 错误提示用的颜色跟主题（网页 `--danger`）。
    pub fn set_danger(&mut self, danger: u32, cx: &mut Context<Self>) {
        self.danger = Rgb { r: (danger >> 24) as u8, g: (danger >> 16) as u8, b: (danger >> 8) as u8 };
        cx.notify();
    }

    pub fn set_language(&mut self, language: Language, cx: &mut Context<Self>) {
        self.language = language;
        cx.notify();
    }

    /// 非当前标签时保持连接，只不显示；切回来时收回尺寸租约并聚焦。
    #[allow(dead_code)] // 原生指挥台（Task 6）切标签、换字体时用。
    pub fn set_active(&mut self, active: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.active == active {
            return;
        }
        self.active = active;
        if active {
            self.relayout(true, cx);
            self.focus.focus(window, cx);
        }
        cx.notify();
    }

    /// tty7 配置变了（会话列表接口的 appearance）：只重新排版，不重建连接。
    #[allow(dead_code)] // 原生指挥台（Task 6）切标签、换字体时用。
    pub fn set_appearance(&mut self, mut appearance: Appearance, cx: &mut Context<Self>) {
        if let Some(size) = self.font_override {
            appearance.font_size = size;
        }
        if appearance == self.appearance {
            return;
        }
        if appearance.families != self.appearance.families {
            self.family = None;
        }
        self.appearance = appearance;
        self.cell = None;
        cx.notify();
    }

    fn font(&self) -> Font {
        let mut chosen = font(self.family.clone().unwrap_or_else(|| "Menlo".into()));
        // 终端不连字（xterm 也不连）。
        chosen.features = FontFeatures(Arc::new(vec![("calt".into(), 0), ("liga".into(), 0)]));
        chosen
    }

    // ---- 连接 ----

    fn connect(&mut self, size: Size, cx: &mut Context<Self>) {
        self.generation += 1;
        let generation = self.generation;
        let mut link = link::spawn(self.target.clone(), size);
        let mut events = std::mem::replace(&mut link.events, futures::channel::mpsc::unbounded().1);
        self.link = Some(link);
        cx.spawn(async move |this, cx| {
            while let Some(first) = events.next().await {
                let mut batch = vec![first];
                while let Ok(more) = events.try_recv() {
                    batch.push(more);
                }
                let alive = this.update(cx, |this, cx| {
                    if this.generation == generation {
                        this.handle(batch, cx);
                    }
                });
                if alive.is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    fn current_size(&self) -> Size {
        let (cols, rows) = self.grid;
        let cell = self.cell.unwrap_or(Cell { width: px(7.0), height: px(14.0) });
        Size {
            cols: cols.clamp(2, 1000) as u16,
            rows: rows.clamp(1, 1000) as u16,
            cell_w: f32::from(cell.width).round() as u16,
            cell_h: f32::from(cell.height).round() as u16,
        }
    }

    /// 断线后重来一遍：新的终端状态，重新回放。
    fn reconnect_now(&mut self, cx: &mut Context<Self>) {
        self.reconnect = None;
        self.link = None;
        self.engine = Engine::new(self.grid.0.max(2), self.grid.1.max(1));
        self.status = Status::Connecting;
        self.connected = false;
        self.live = false;
        self.revealed = false;
        self.has_lease = true;
        self.lease_lost = false;
        self.server_size = None;
        self.failed = false;
        self.retryable = false;
        self.exited = false;
        self.error = None;
        self.warning = None;
        self.pasting = false;
        self.quiet = None;
        self.max_reveal = None;
        self.size_check = None;
        if self.grid != (0, 0) {
            let size = self.current_size();
            self.connect(size, cx);
        }
        cx.notify();
    }

    fn handle(&mut self, batch: Vec<LinkEvent>, cx: &mut Context<Self>) {
        let mut bytes = 0;
        for event in batch {
            match event {
                LinkEvent::Output(chunk) => {
                    bytes += chunk.len();
                    self.engine.advance(&chunk);
                    if !self.revealed {
                        self.arm_quiet(cx);
                    }
                }
                LinkEvent::Ready => {
                    eprintln!("u-brain-native: 终端 %{} 已连接，回放中", self.target.pane);
                    self.connected = true;
                    self.reconnect_attempts = 0;
                    self.status = Status::Ready;
                    self.relayout(true, cx);
                    self.arm_quiet(cx);
                    self.max_reveal = Some(cx.spawn(async move |this, cx| {
                        cx.background_executor().timer(REPLAY_MAX).await;
                        let _ = this.update(cx, |this, cx| this.reveal(cx));
                    }));
                }
                LinkEvent::Live => {
                    eprintln!("u-brain-native: 终端 %{} 回放结束，实时输出", self.target.pane);
                    self.live = true;
                    if self.revealed {
                        if self.has_lease {
                            self.relayout(false, cx);
                        }
                        self.engine.term.scroll_display(Scroll::Bottom);
                    } else {
                        self.reveal(cx);
                    }
                    self.schedule_size_check(cx);
                }
                LinkEvent::Size(cols, rows) => {
                    self.server_size = Some((cols, rows));
                    if !self.has_lease {
                        self.engine.resize(cols as usize, rows as usize);
                    } else if self.live {
                        self.schedule_size_check(cx);
                    }
                }
                LinkEvent::Lease(ours) => {
                    self.has_lease = ours;
                    self.lease_lost = !ours;
                    self.size_check = None;
                    if !ours {
                        if let Some((cols, rows)) = self.server_size {
                            self.engine.resize(cols as usize, rows as usize);
                        }
                    } else {
                        self.relayout(false, cx);
                    }
                }
                LinkEvent::Warning(message) => self.warning = Some(message),
                LinkEvent::Exit => {
                    self.exited = true;
                    self.connected = false;
                    self.status = Status::Exited;
                    self.reveal(cx);
                }
                LinkEvent::Error(message) => {
                    self.failed = true;
                    self.retryable = link::is_retryable(&message, self.target.device_id.is_some());
                    self.error = Some(message);
                }
                LinkEvent::Closed(reason) => self.on_closed(reason, cx),
            }
        }
        for reply in self.engine.take_replies(self.live) {
            self.send(LinkCmd::Input(reply));
        }
        if bytes > 0 && std::env::var_os("U_BRAIN_TERMINAL_DEBUG").is_some() {
            let cursor = self.engine.term.grid().cursor.point;
            eprintln!("u-brain-native: 终端 %{} 收到 {bytes} 字节，光标 {}:{}", self.target.pane, cursor.line.0, cursor.column.0);
        }
        if bytes > 0 {
            // 解析进终端状态之后才回报，daemon 据此暂停 / 恢复读取。
            self.send(LinkCmd::Ack(bytes));
            if let Some(probe) = &mut self.probe {
                probe.output();
            }
        }
        if self.engine.sync_pending() && self.sync_flush.is_none() {
            self.sync_flush = Some(cx.spawn(async move |this, cx| {
                cx.background_executor().timer(SYNC_LIMIT).await;
                let _ = this.update(cx, |this, cx| {
                    this.sync_flush = None;
                    this.engine.stop_sync();
                    cx.notify();
                });
            }));
        }
        cx.notify();
    }

    fn on_closed(&mut self, reason: String, cx: &mut Context<Self>) {
        self.link = None;
        self.connected = false;
        self.reveal(cx);
        if self.exited {
            return;
        }
        eprintln!("u-brain-native: 终端 %{} {reason}", self.target.pane);
        self.status = Status::Disconnected;
        if self.failed && !self.retryable {
            return;
        }
        let delay = link::reconnect_delay(self.reconnect_attempts, random_unit());
        self.reconnect_attempts += 1;
        self.reconnect = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(delay).await;
            let _ = this.update(cx, |this, cx| this.reconnect_now(cx));
        }));
    }

    fn arm_quiet(&mut self, cx: &mut Context<Self>) {
        self.quiet = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(REPLAY_QUIET).await;
            let _ = this.update(cx, |this, cx| this.reveal(cx));
        }));
    }

    /// 回放放完：停在最新内容，再显示。
    fn reveal(&mut self, cx: &mut Context<Self>) {
        if self.revealed {
            return;
        }
        self.revealed = true;
        self.quiet = None;
        self.max_reveal = None;
        if self.has_lease {
            self.relayout(false, cx);
        }
        self.engine.term.scroll_display(Scroll::Bottom);
        cx.notify();
    }

    fn schedule_size_check(&mut self, cx: &mut Context<Self>) {
        self.size_check = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(SIZE_CHECK).await;
            let _ = this.update(cx, |this, cx| {
                if !this.connected || !this.has_lease || !this.active || this.grid == (0, 0) {
                    return;
                }
                let target = (this.grid.0 as u16, this.grid.1 as u16);
                if this.server_size != Some(target) {
                    this.relayout(false, cx);
                }
            });
        }));
    }

    /// 按本窗口的行列排版；持有租约（或要主动收回）时同步给 tty7。
    fn relayout(&mut self, claim_lease: bool, cx: &mut Context<Self>) {
        if self.grid == (0, 0) {
            return;
        }
        if claim_lease && !self.has_lease {
            self.has_lease = true;
            self.lease_lost = false;
        }
        if !self.has_lease {
            return;
        }
        self.engine.resize(self.grid.0, self.grid.1);
        if self.connected && self.active {
            let size = self.current_size();
            // tty7 那边已经是这个尺寸就不再发：daemon 每收到一次 resize 都会回 size 和 lease，
            // 而收到 lease 又会走到这里，不拦就会来回不停。主动收回租约时照发。
            if claim_lease || self.server_size != Some((size.cols, size.rows)) {
                self.server_size = Some((size.cols, size.rows));
                self.send(LinkCmd::Resize(size));
            }
        }
        cx.notify();
    }

    fn reclaim_lease_on_interact(&mut self, cx: &mut Context<Self>) {
        if !self.has_lease && self.connected && self.active {
            self.relayout(true, cx);
        }
    }

    fn send(&self, command: LinkCmd) {
        if let Some(link) = &self.link {
            link.send(command);
        }
    }

    /// 发给会话的输入（按键、粘贴、鼠标）。没连上时丢掉；积压太多就断开。
    fn send_input(&mut self, bytes: Vec<u8>, cx: &mut Context<Self>) {
        if !self.connected || bytes.is_empty() {
            return;
        }
        self.reclaim_lease_on_interact(cx);
        if self.engine.term.grid().display_offset() > 0 {
            self.engine.term.scroll_display(Scroll::Bottom);
        }
        if let Some(probe) = &mut self.probe {
            probe.input();
        }
        let sent = self.link.as_ref().is_some_and(|link| link.input(bytes));
        if !sent {
            self.failed = true;
            self.retryable = false;
            self.error = Some(texts(self.language).backlog.into());
            // 丢掉发送端，连接线程随之结束并报 Closed。
            self.link = None;
        }
        self.restart_blink();
        cx.notify();
    }

    /// 用户敲的字（输入法上屏、普通按键）：先看是不是 `%` 引用。
    fn type_text(&mut self, text: &str, cx: &mut Context<Self>) {
        if input::is_reference_trigger(text, self.reference_enabled, self.passthrough, &self.last_input) {
            cx.emit(TerminalEvent::ReferenceKey);
            return;
        }
        if let Some(last) = text.chars().last() {
            self.last_input = last.to_string();
        }
        self.engine.term.selection = None;
        self.send_input(text.as_bytes().to_vec(), cx);
    }

    /// 粘贴一段文字。`raw` 为 true 时当作用户亲手敲的字符发出（引用选择器取消后把 `%` 还给会话）。
    pub fn paste_text(&mut self, text: &str, raw: bool, cx: &mut Context<Self>) {
        if raw {
            self.passthrough = true;
            self.type_text(text, cx);
            self.passthrough = false;
            return;
        }
        let bracketed = self.engine.term.mode().contains(TermMode::BRACKETED_PASTE);
        self.send_input(input::paste(text, bracketed), cx);
    }

    fn paste_clipboard(&mut self, cx: &mut Context<Self>) {
        let started = std::time::Instant::now();
        let debug = std::env::var_os("U_BRAIN_TERMINAL_DEBUG").is_some();
        let Some(item) = cx.read_from_clipboard() else { return };
        if debug {
            eprintln!("u-brain-native: 粘贴 读剪贴板 {:?}", started.elapsed());
        }
        // 剪贴板里有文件（如截图工具存了文件再复制）时 GPUI 只给路径：本机会话直接粘贴路径，
        // 和拖入一样加引号；跨设备会话那台机器上没有这个文件，图片读出来上传（同网页）。
        let files: Vec<PathBuf> = item
            .entries()
            .iter()
            .filter_map(|entry| match entry {
                ClipboardEntry::ExternalPaths(paths) => Some(paths.paths().to_vec()),
                _ => None,
            })
            .flatten()
            .collect();
        let images: Vec<(String, ImageSource)> = if files.is_empty() {
            item.entries()
                .iter()
                .filter_map(|entry| match entry {
                    ClipboardEntry::Image(image) => {
                        Some((image.format.mime_type().to_string(), ImageSource::Bytes(image.bytes.clone())))
                    }
                    _ => None,
                })
                .collect()
        } else if self.target.device_id.is_none() {
            let names: Vec<String> = files.iter().map(|path| path.to_string_lossy().into_owned()).collect();
            match input::dropped_paths(&names) {
                Some(text) => self.paste_text(&text, false, cx),
                None => self.error = Some(texts(self.language).drop_invalid.into()),
            }
            cx.notify();
            return;
        } else {
            let images: Vec<_> = files
                .iter()
                .filter_map(|path| extras::image_kind(path).map(|kind| (kind.to_string(), ImageSource::File(path.clone()))))
                .collect();
            if images.len() != files.len() {
                self.error = Some(texts(self.language).remote_files.into());
                cx.notify();
                return;
            }
            images
        };
        if images.is_empty() {
            if let Some(text) = item.text() {
                self.paste_text(&text, false, cx);
            }
            return;
        }
        // 图片先存成会话那台机器上的文件，再粘贴路径（同网页）。
        if !self.connected {
            return;
        }
        self.pasting = true;
        let client = LoopbackClient::new(self.target.port, &self.target.token);
        let device = self.target.device_id.clone();
        let upload = cx.background_executor().spawn(async move {
            let mut paths = Vec::new();
            for (kind, source) in images {
                let bytes = match source {
                    ImageSource::Bytes(bytes) => bytes,
                    ImageSource::File(path) => std::fs::read(&path).map_err(|error| format!("读取图片失败：{error}"))?,
                };
                let size = bytes.len();
                let step = std::time::Instant::now();
                let (kind, bytes) = extras::uploadable(&kind, bytes)?;
                let converted = step.elapsed();
                paths.push(extras::paste_image(&client, &kind, &bytes, device.as_deref())?);
                if debug {
                    eprintln!(
                        "u-brain-native: 粘贴 原图 {} KB，转换 {:?}，上传 {} KB {:?}，起点到此 {:?}",
                        size / 1024, converted, bytes.len() / 1024, step.elapsed() - converted, started.elapsed()
                    );
                }
            }
            Ok::<_, String>(paths.join(" "))
        });
        cx.spawn(async move |this, cx| {
            let result = upload.await;
            let _ = this.update(cx, |this, cx| {
                this.pasting = false;
                match result {
                    Ok(paths) if this.connected => {
                        this.paste_text(&paths, false, cx);
                        if debug {
                            eprintln!("u-brain-native: 粘贴 完成 {:?}", started.elapsed());
                        }
                    }
                    Ok(_) => {}
                    Err(error) => this.error = Some(error),
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn drop_paths(&mut self, paths: &ExternalPaths, window: &mut Window, cx: &mut Context<Self>) {
        // 只有本机会话能用本机路径。
        if self.target.device_id.is_some() || !self.connected || !self.active {
            return;
        }
        self.reclaim_lease_on_interact(cx);
        let names: Vec<String> = paths.paths().iter().map(|path| path.to_string_lossy().into_owned()).collect();
        match input::dropped_paths(&names) {
            Some(text) => {
                self.error = None;
                self.paste_text(&text, false, cx);
                self.focus.focus(window, cx);
            }
            None => self.error = Some(texts(self.language).drop_invalid.into()),
        }
        cx.notify();
    }

    fn zoom(&mut self, delta: Option<f32>, cx: &mut Context<Self>) {
        let size = delta.map(|delta| appearance::step_font_size(self.appearance.font_size, delta));
        self.font_override = size;
        if let Some(size) = size {
            self.appearance.font_size = size;
        }
        self.cell = None;
        let client = LoopbackClient::new(self.target.port, &self.target.token);
        cx.background_executor()
            .spawn(async move {
                if let Err(error) = extras::save_font_size(&client, size) {
                    eprintln!("u-brain-native: 终端字号没保存上：{error}");
                }
            })
            .detach();
        cx.notify();
    }

    // ---- 光标闪烁 ----

    fn start_blink(&mut self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(BLINK).await;
                let alive = this.update(cx, |this, cx| {
                    this.blink_epoch += 1;
                    this.blink_on = !this.blink_on;
                    if this.revealed && this.active {
                        cx.notify();
                    }
                });
                if alive.is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    fn restart_blink(&mut self) {
        self.blink_on = true;
    }

    // ---- 排版和坐标 ----

    /// 量字宽行高、按区域算行列；尺寸变了就排版并告诉 tty7（第一次则建立连接）。
    fn layout(&mut self, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let inner = Bounds::new(
            point(bounds.origin.x + px(PAD_X), bounds.origin.y + px(PAD_Y)),
            size((bounds.size.width - px(PAD_X * 2.0)).max(px(0.0)), (bounds.size.height - px(PAD_Y * 2.0)).max(px(0.0))),
        );
        self.bounds = inner;
        if self.family.is_none() {
            let installed = window.text_system().all_font_names();
            self.family = Some(appearance::pick_family(&self.appearance.families, &installed));
        }
        let chosen = self.font();
        let font_size = px(self.appearance.font_size);
        let line_height = self.appearance.line_height;
        let cell = *self.cell.get_or_insert_with(|| {
            let text_system = window.text_system();
            let font_id = text_system.resolve_font(&chosen);
            let width = text_system.advance(font_id, font_size, 'W').map(|s| s.width).unwrap_or(px(7.0));
            // xterm：字高取字体的上下伸部之和，行高 = 字高 × 行距，取整。
            let char_height = (text_system.ascent(font_id, font_size) + text_system.descent(font_id, font_size).abs()).ceil();
            Cell { width, height: (char_height * line_height).floor().max(px(1.0)) }
        });
        if inner.size.width <= px(0.0) || inner.size.height <= px(0.0) {
            return;
        }
        let cols = ((inner.size.width / cell.width).floor() as usize).clamp(2, 1000);
        let rows = ((inner.size.height / cell.height).floor() as usize).clamp(1, 1000);
        if (cols, rows) == self.grid {
            return;
        }
        self.grid = (cols, rows);
        if self.link.is_none() && self.reconnect.is_none() && !self.exited && !self.failed && self.generation == 0 {
            self.engine.resize(cols, rows);
            let size = self.current_size();
            self.connect(size, cx);
            return;
        }
        if self.active {
            self.relayout(false, cx);
        } else if self.has_lease {
            self.engine.resize(cols, rows);
        }
    }

    /// 窗口坐标对应的格子（视口内，行从 0 起）和落在格子的哪一半。
    fn cell_at(&self, position: Point<Pixels>) -> Option<(usize, usize, Side)> {
        let cell = self.cell?;
        let columns = self.engine.term.columns();
        let lines = self.engine.term.screen_lines();
        let x = f32::from(position.x - self.bounds.origin.x).max(0.0);
        let y = f32::from(position.y - self.bounds.origin.y).max(0.0);
        let col_f = x / f32::from(cell.width);
        let col = (col_f.floor() as usize).min(columns.saturating_sub(1));
        let row = ((y / f32::from(cell.height)).floor() as usize).min(lines.saturating_sub(1));
        let side = if col_f.fract() < 0.5 { Side::Left } else { Side::Right };
        Some((col, row, side))
    }

    fn grid_point(&self, col: usize, row: usize) -> GridPoint {
        viewport_to_point(self.engine.term.grid().display_offset(), GridPoint::new(row, Column(col)))
    }

    /// 视口某一行所在的那段文字（含自动换行续接的行）里，指定格子上的网址。
    fn link_at(&self, col: usize, row: usize) -> Option<(usize, Range<usize>, String)> {
        let term = &self.engine.term;
        let grid = term.grid();
        let point = self.grid_point(col, row);
        // OSC 8 超链接（Claude Code 等输出的带标记链接）。
        if let Some(link) = grid[point].hyperlink() {
            let uri = link.uri().to_string();
            return links::is_browser_url(&uri).then(|| (row, col..col + 1, uri));
        }
        let wraps = |line: Line| grid[line][Column(term.columns() - 1)].flags.contains(Flags::WRAPLINE);
        let mut first = point.line;
        while first > term.topmost_line() && (point.line - first).0 < links::MAX_WRAPPED_LINES as i32 && wraps(first - 1) {
            first -= 1;
        }
        let mut last = point.line;
        while last < term.bottommost_line() && (last - point.line).0 < links::MAX_WRAPPED_LINES as i32 && wraps(last) {
            last += 1;
        }
        let mut text = String::new();
        let mut cells: Vec<GridPoint> = Vec::new();
        let mut line = first;
        while line <= last {
            for column in 0..term.columns() {
                let cell = &grid[line][Column(column)];
                if cell.flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER) {
                    continue;
                }
                text.push(if cell.c == '\0' { ' ' } else { cell.c });
                cells.push(GridPoint::new(line, Column(column)));
            }
            line += 1;
        }
        for (start, end, url) in links::find_urls(&text) {
            let span = cells.get(start..end)?;
            if span.iter().any(|cell| *cell == point) {
                // 只在当前行画下划线：取这一行上的列范围。
                let on_row: Vec<usize> = span.iter().filter(|cell| cell.line == point.line).map(|cell| cell.column.0).collect();
                let range = on_row.first().copied().unwrap_or(col)..on_row.last().copied().unwrap_or(col) + 1;
                return Some((row, range, url));
            }
        }
        None
    }

    // ---- 鼠标 ----

    fn mouse_reporting(&self, shift: bool) -> bool {
        // 按住 Shift 时总是自己选文字（同 xterm）。
        !shift && self.engine.term.mode().intersects(TermMode::MOUSE_MODE)
    }

    fn report_mouse(&mut self, button: Option<ReportButton>, action: MouseAction, modifiers: &Modifiers, col: usize, row: usize, cx: &mut Context<Self>) {
        let mode = *self.engine.term.mode();
        let mods = MouseMods { shift: modifiers.shift, alt: modifiers.alt, control: modifiers.control };
        if let Some(bytes) = input::encode_mouse(button, action, mods, col, row, mode.contains(TermMode::SGR_MOUSE), mode.contains(TermMode::UTF8_MOUSE)) {
            self.send_input(bytes, cx);
        }
    }

    fn on_mouse_down(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.focus.focus(window, cx);
        self.reclaim_lease_on_interact(cx);
        let Some((col, row, side)) = self.cell_at(event.position) else { return };
        let button = match event.button {
            MouseButton::Left => ReportButton::Left,
            MouseButton::Middle => ReportButton::Middle,
            MouseButton::Right => ReportButton::Right,
            _ => return,
        };
        if self.mouse_reporting(event.modifiers.shift) {
            self.report_mouse(Some(button), MouseAction::Press, &event.modifiers, col, row, cx);
            self.press = Some(Press::Report(button));
            return;
        }
        if button != ReportButton::Left {
            return;
        }
        let kind = match event.click_count {
            2 => SelectionType::Semantic,
            count if count >= 3 => SelectionType::Lines,
            _ => SelectionType::Simple,
        };
        let point = self.grid_point(col, row);
        self.engine.term.selection = Some(Selection::new(kind, point, side));
        self.press = Some(Press::Select { moved: kind != SelectionType::Simple });
        cx.notify();
    }

    fn on_mouse_move(&mut self, event: &MouseMoveEvent, cx: &mut Context<Self>) {
        let Some((col, row, side)) = self.cell_at(event.position) else { return };
        match self.press {
            Some(Press::Report(button)) => {
                if self.engine.term.mode().intersects(TermMode::MOUSE_DRAG | TermMode::MOUSE_MOTION) {
                    self.report_mouse(Some(button), MouseAction::Motion, &event.modifiers, col, row, cx);
                }
            }
            Some(Press::Select { .. }) => {
                let point = self.grid_point(col, row);
                if let Some(selection) = &mut self.engine.term.selection {
                    selection.update(point, side);
                }
                self.press = Some(Press::Select { moved: true });
                cx.notify();
            }
            None => {
                if self.engine.term.mode().contains(TermMode::MOUSE_MOTION) && self.bounds.contains(&event.position) {
                    self.report_mouse(None, MouseAction::Motion, &event.modifiers, col, row, cx);
                }
                let hover = if self.bounds.contains(&event.position) { self.link_at(col, row) } else { None };
                if hover != self.hover_link {
                    self.hover_link = hover;
                    cx.notify();
                }
            }
        }
    }

    fn on_mouse_up(&mut self, event: &MouseUpEvent, cx: &mut Context<Self>) {
        let Some(press) = self.press.take() else { return };
        let cell = self.cell_at(event.position);
        match press {
            Press::Report(button) => {
                if let Some((col, row, _)) = cell {
                    self.report_mouse(Some(button), MouseAction::Release, &event.modifiers, col, row, cx);
                }
            }
            Press::Select { moved } => {
                if !moved {
                    // 单击没拖：清掉选区；点在网址上就打开。
                    self.engine.term.selection = None;
                    if let Some((col, row, _)) = cell {
                        if let Some((_, _, url)) = self.link_at(col, row) {
                            links::open(&url);
                        }
                    }
                }
                cx.notify();
            }
        }
    }

    fn on_scroll(&mut self, event: &ScrollEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let Some(cell) = self.cell else { return };
        let lines = match event.delta {
            ScrollDelta::Lines(delta) => delta.y.round() as i32,
            ScrollDelta::Pixels(delta) => {
                self.scroll_accum += f32::from(delta.y) / f32::from(cell.height);
                let whole = self.scroll_accum.trunc();
                self.scroll_accum -= whole;
                whole as i32
            }
        };
        if lines == 0 {
            return;
        }
        let mode = *self.engine.term.mode();
        if mode.intersects(TermMode::MOUSE_MODE) {
            let Some((col, row, _)) = self.cell_at(event.position) else { return };
            let button = if lines > 0 { ReportButton::WheelUp } else { ReportButton::WheelDown };
            for _ in 0..lines.unsigned_abs() {
                self.report_mouse(Some(button), MouseAction::Press, &event.modifiers, col, row, cx);
            }
        } else if mode.contains(TermMode::ALT_SCREEN) {
            // 全屏程序没开鼠标：滚轮当上下键（同 xterm）。
            let arrow: &[u8] = match (lines > 0, mode.contains(TermMode::APP_CURSOR)) {
                (true, true) => b"\x1bOA",
                (true, false) => b"\x1b[A",
                (false, true) => b"\x1bOB",
                (false, false) => b"\x1b[B",
            };
            self.send_input(arrow.repeat(lines.unsigned_abs() as usize), cx);
        } else {
            self.engine.term.scroll_display(Scroll::Delta(lines));
        }
        cx.notify();
    }

    // ---- 键盘 ----

    fn on_key_down(&mut self, event: &KeyDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        // 输入法组字中：方向键、回车、退格都归输入法。
        if self.marked.is_some() {
            return;
        }
        let keystroke = &event.keystroke;
        let m = &keystroke.modifiers;
        if m.platform {
            let handled = match keystroke.key.as_str() {
                "c" => {
                    if let Some(text) = self.engine.term.selection_to_string().filter(|text| !text.is_empty()) {
                        cx.write_to_clipboard(ClipboardItem::new_string(text));
                    }
                    true
                }
                "v" => {
                    self.paste_clipboard(cx);
                    true
                }
                "a" => {
                    let term = &self.engine.term;
                    let start = GridPoint::new(term.topmost_line(), Column(0));
                    let end = GridPoint::new(term.bottommost_line(), term.last_column());
                    let mut selection = Selection::new(SelectionType::Simple, start, Side::Left);
                    selection.update(end, Side::Right);
                    self.engine.term.selection = Some(selection);
                    cx.notify();
                    true
                }
                "=" | "+" => {
                    self.zoom(Some(1.0), cx);
                    true
                }
                "-" => {
                    self.zoom(Some(-1.0), cx);
                    true
                }
                "0" => {
                    self.zoom(None, cx);
                    true
                }
                _ => false,
            };
            if handled {
                cx.stop_propagation();
            }
            return;
        }
        let key = KeyInput { key: &keystroke.key, control: m.control, alt: m.alt, shift: m.shift };
        let app_cursor = self.engine.term.mode().contains(TermMode::APP_CURSOR);
        if let Some(bytes) = input::encode_key(&key, app_cursor) {
            self.engine.term.selection = None;
            self.send_input(bytes, cx);
            cx.stop_propagation();
        }
    }

    // ---- 绘制 ----

    fn paint(&mut self, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        window.paint_quad(fill(bounds, hsla(colors::BACKGROUND)));
        if !self.revealed {
            return;
        }
        if let Some(probe) = &mut self.probe {
            if let Some((n, median, p95)) = probe.frame() {
                eprintln!("[终端延迟] %{} 最近 {n} 次 中位数 {median:.1}ms 95分位 {p95:.1}ms", self.target.pane);
            }
        }
        self.paint_grid(window, cx);
    }

    fn paint_grid(&mut self, window: &mut Window, cx: &mut App) {
        let Some(cell) = self.cell else { return };
        let (cw, lh) = (cell.width, cell.height);
        let focused = self.focus.is_focused(window);
        let font_size = px(self.appearance.font_size);
        let base_font = self.font();
        let hover = self.hover_link.clone();
        let blink_on = self.blink_on;
        let marked = self.marked.clone();
        let rows = self.engine.term.screen_lines() as i32;
        let content = self.engine.term.renderable_content();
        let overrides = content.colors;
        let offset = content.display_offset as i32;
        let default_bg = colors::named_rgb(NamedColor::Background, overrides);
        let origin = self.bounds.origin;
        let cell_origin = |row: i32, col: usize| point(origin.x + cw * col as f32, origin.y + lh * row as f32);

        let cursor = content.cursor;
        let cursor_row = cursor.point.line.0 + offset;
        let cursor_col = cursor.point.column.0;
        let cursor_shown = cursor.shape != CursorShape::Hidden && (0..rows).contains(&cursor_row) && marked.is_none();
        // 聚焦时实心块（闪烁），块里的字换成 cursorAccent；失焦时空心框（同 xterm 的 inactive outline）。
        let solid_block = cursor_shown && focused && blink_on && matches!(cursor.shape, CursorShape::Block);

        struct Batch {
            row: i32,
            start: usize,
            cells: usize,
            text: String,
            runs: Vec<TextRun>,
            wide: bool,
        }
        let mut backgrounds: Vec<(Bounds<Pixels>, Hsla)> = Vec::new();
        let mut selected: Vec<Bounds<Pixels>> = Vec::new();
        let mut batches: Vec<Batch> = Vec::new();
        let selection = content.selection;

        for indexed in content.display_iter {
            let row = indexed.point.line.0 + offset;
            if row < 0 || row >= rows {
                continue;
            }
            let cell = indexed.cell;
            let flags = cell.flags;
            if flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER) {
                continue;
            }
            let col = indexed.point.column.0;
            let fg_color: Color = if flags.contains(Flags::BOLD) { colors::bold_bright(cell.fg) } else { cell.fg };
            let mut fg = colors::resolve(fg_color, overrides);
            let mut bg = colors::resolve(cell.bg, overrides);
            if flags.contains(Flags::INVERSE) {
                std::mem::swap(&mut fg, &mut bg);
            }
            if flags.contains(Flags::HIDDEN) {
                fg = bg;
            }
            let wide = flags.contains(Flags::WIDE_CHAR);
            let width = if wide { 2.0 } else { 1.0 };
            let at = cell_origin(row, col);
            if bg != default_bg {
                backgrounds.push((Bounds::new(at, size(cw * width, lh)), hsla(bg)));
            }
            if selection.is_some_and(|range| range.contains(indexed.point)) {
                selected.push(Bounds::new(at, size(cw * width, lh)));
            }
            let under_cursor = solid_block && row == cursor_row && col == cursor_col;
            if under_cursor {
                fg = colors::CURSOR_ACCENT;
            }
            let c = if cell.c == '\0' { ' ' } else { cell.c };
            let mut run_font = base_font.clone();
            if flags.contains(Flags::BOLD) {
                run_font.weight = FontWeight::BOLD;
            }
            if flags.contains(Flags::ITALIC) {
                run_font.style = FontStyle::Italic;
            }
            let color = if flags.contains(Flags::DIM) && !under_cursor { hsla(fg).opacity(colors::DIM_OPACITY) } else { hsla(fg) };
            let hovered = hover.as_ref().is_some_and(|(hover_row, range, _)| *hover_row as i32 == row && range.contains(&col));
            let run = TextRun {
                len: c.len_utf8(),
                font: run_font,
                color,
                background_color: None,
                underline: (flags.intersects(Flags::ALL_UNDERLINES) || hovered)
                    .then(|| UnderlineStyle { thickness: px(1.0), color: Some(color), wavy: flags.contains(Flags::UNDERCURL) }),
                strikethrough: flags.contains(Flags::STRIKEOUT).then(|| StrikethroughStyle { thickness: px(1.0), color: Some(color) }),
            };
            let joins = batches.last().is_some_and(|b| !wide && !b.wide && b.row == row && b.start + b.cells == col);
            if !joins {
                batches.push(Batch { row, start: col, cells: 0, text: String::new(), runs: Vec::new(), wide });
            }
            let Some(batch) = batches.last_mut() else { continue };
            batch.text.push(c);
            batch.cells += 1;
            match batch.runs.last_mut() {
                Some(last)
                    if last.font == run.font && last.color == run.color && last.underline == run.underline && last.strikethrough == run.strikethrough =>
                {
                    last.len += run.len
                }
                _ => batch.runs.push(run),
            }
        }

        for (rect, color) in backgrounds {
            window.paint_quad(fill(rect, color));
        }
        let (selection_rgb, selection_alpha) = colors::SELECTION;
        for rect in selected {
            window.paint_quad(fill(rect, hsla(selection_rgb).opacity(selection_alpha)));
        }

        if cursor_shown {
            let cursor_color = hsla(colors::named_rgb(NamedColor::Cursor, overrides));
            let at = cell_origin(cursor_row, cursor_col);
            let block = Bounds::new(at, size(cw, lh));
            if !focused || matches!(cursor.shape, CursorShape::HollowBlock) {
                window.paint_quad(outline(block, cursor_color, BorderStyle::default()));
            } else if blink_on {
                let rect = match cursor.shape {
                    CursorShape::Beam => Bounds::new(at, size(px(1.0), lh)),
                    CursorShape::Underline => Bounds::new(point(at.x, at.y + lh - px(1.0)), size(cw, px(1.0))),
                    _ => block,
                };
                window.paint_quad(fill(rect, cursor_color));
            }
        }

        for batch in batches {
            if batch.runs.iter().all(|r| r.underline.is_none() && r.strikethrough.is_none()) && batch.text.trim().is_empty() {
                continue;
            }
            let force = if batch.wide { None } else { Some(cw) };
            let line = window.text_system().shape_line(batch.text.into(), font_size, &batch.runs, force);
            let _ = line.paint(cell_origin(batch.row, batch.start), lh, TextAlign::Left, None, window, cx);
        }

        // 输入法组字中的文字画在光标处，带下划线。
        if let Some(marked) = marked {
            let color = hsla(colors::FOREGROUND);
            let run = TextRun {
                len: marked.len(),
                font: base_font,
                color,
                background_color: None,
                underline: Some(UnderlineStyle { thickness: px(1.0), color: Some(color), wavy: false }),
                strikethrough: None,
            };
            let at = cell_origin(cursor_row.clamp(0, rows.max(1) - 1), cursor_col);
            let line = window.text_system().shape_line(marked.into(), font_size, &[run], None);
            window.paint_quad(fill(Bounds::new(at, size(line.width, lh)), hsla(colors::BACKGROUND)));
            let _ = line.paint(at, lh, TextAlign::Left, None, window, cx);
        }

        // 往上翻看历史时，右边画一条细滚动条（xterm 的覆盖式滚动条）。
        let history = self.engine.term.grid().history_size();
        let display_offset = self.engine.term.grid().display_offset();
        if history > 0 && display_offset > 0 {
            let total = (history + rows as usize) as f32;
            let height = self.bounds.size.height;
            let thumb = (height * (rows as f32 / total)).max(px(16.0));
            let top = (height - thumb) * (1.0 - display_offset as f32 / history as f32);
            let x = self.bounds.origin.x + self.bounds.size.width + px(PAD_X - 6.0);
            let rect = Bounds::new(point(x, self.bounds.origin.y + top), size(px(5.0), thumb));
            window.paint_quad(fill(rect, rgba(0x7f7f8759)).corner_radii(px(2.5)));
        }
    }

    fn cursor_bounds(&self) -> Option<Bounds<Pixels>> {
        let cell = self.cell?;
        let grid = self.engine.term.grid();
        let cursor = grid.cursor.point;
        let row = cursor.line.0 + grid.display_offset() as i32;
        Some(Bounds::new(
            point(self.bounds.origin.x + cell.width * cursor.column.0 as f32, self.bounds.origin.y + cell.height * row as f32),
            size(cell.width, cell.height),
        ))
    }

    fn floats(&self, cx: &mut Context<Self>) -> Option<Div> {
        let t = texts(self.language);
        let connection = match self.status {
            Status::Ready if self.revealed => None,
            Status::Ready | Status::Connecting => Some(t.connecting),
            Status::Exited => Some(t.exited),
            Status::Disconnected => Some(t.disconnected),
        };
        let mut items: Vec<AnyElement> = Vec::new();
        let item = |text: SharedString, color: Rgb| {
            div()
                .flex()
                .flex_row()
                .items_center()
                .gap(px(6.0))
                .px(px(10.0))
                .py(px(4.0))
                .border_1()
                .border_color(hsla(colors::BORDER))
                .rounded(px(8.0))
                .bg(hsla(colors::BACKGROUND))
                .text_color(hsla(color))
                .text_size(px(12.0))
                .child(text)
        };
        if let Some(text) = connection {
            let mut row = item(text.into(), colors::FLOAT_TEXT);
            if self.status == Status::Disconnected {
                row = row.child(
                    div()
                        .id("terminal-reconnect")
                        .px(px(8.0))
                        .py(px(2.0))
                        .rounded(px(6.0))
                        .cursor_pointer()
                        .hover(|button| button.bg(rgba(0xffffff14)))
                        .child(t.reconnect)
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.reconnect_attempts = 0;
                            this.reconnect_now(cx);
                        })),
                );
            }
            items.push(row.into_any_element());
        }
        if self.pasting {
            items.push(item(t.pasting.into(), colors::FLOAT_TEXT).into_any_element());
        }
        if let Some(error) = &self.error {
            items.push(item(error.clone().into(), self.danger).into_any_element());
        }
        if let Some(warning) = &self.warning {
            items.push(item(warning.clone().into(), colors::FLOAT_TEXT).into_any_element());
        }
        if self.lease_lost {
            items.push(item(t.lease_lost.into(), colors::FLOAT_TEXT).into_any_element());
        }
        if items.is_empty() {
            return None;
        }
        Some(
            div()
                .absolute()
                .right(px(12.0))
                .bottom(px(12.0))
                .max_w(px(420.0))
                .flex()
                .flex_col()
                .items_end()
                .gap(px(6.0))
                .children(items),
        )
    }
}

/// [0, 1) 的随机数，给重连抖动用（不值得为此加依赖）。
fn random_unit() -> f64 {
    use std::hash::{BuildHasher as _, Hasher as _};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
    (hasher.finish() >> 11) as f64 / (1u64 << 53) as f64
}

impl Focusable for TerminalView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl EntityInputHandler for TerminalView {
    fn text_for_range(&mut self, _range: Range<usize>, _adjusted: &mut Option<Range<usize>>, _window: &mut Window, _cx: &mut Context<Self>) -> Option<String> {
        None
    }

    fn selected_text_range(&mut self, _ignore: bool, _window: &mut Window, _cx: &mut Context<Self>) -> Option<UTF16Selection> {
        Some(UTF16Selection { range: 0..0, reversed: false })
    }

    fn marked_text_range(&self, _window: &mut Window, _cx: &mut Context<Self>) -> Option<Range<usize>> {
        self.marked.as_ref().map(|m| 0..m.encode_utf16().count())
    }

    fn unmark_text(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.marked = None;
        cx.notify();
    }

    fn replace_text_in_range(&mut self, _range: Option<Range<usize>>, text: &str, _window: &mut Window, cx: &mut Context<Self>) {
        self.marked = None;
        if !text.is_empty() {
            self.type_text(text, cx);
        }
        cx.notify();
    }

    fn replace_and_mark_text_in_range(&mut self, _range: Option<Range<usize>>, text: &str, _selected: Option<Range<usize>>, _window: &mut Window, cx: &mut Context<Self>) {
        self.marked = (!text.is_empty()).then(|| text.to_string());
        cx.notify();
    }

    fn bounds_for_range(&mut self, _range: Range<usize>, _element_bounds: Bounds<Pixels>, _window: &mut Window, _cx: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        self.cursor_bounds()
    }

    fn character_index_for_point(&mut self, _point: Point<Pixels>, _window: &mut Window, _cx: &mut Context<Self>) -> Option<usize> {
        None
    }
}

impl Render for TerminalView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let layout_entity = cx.entity();
        let paint_entity = cx.entity();
        let focus = self.focus.clone();
        let floats = self.floats(cx);
        let pointer = self.hover_link.is_some();
        div()
            .id(("terminal", self.target.pane as usize))
            .key_context("Terminal")
            .relative()
            .size_full()
            .overflow_hidden()
            .bg(hsla(colors::BACKGROUND))
            .when(self.active, |root| root.track_focus(&self.focus))
            .cursor(if pointer { CursorStyle::PointingHand } else { CursorStyle::IBeam })
            .on_key_down(cx.listener(Self::on_key_down))
            .on_scroll(cx.listener(Self::on_scroll))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::on_mouse_down))
            .on_mouse_down(MouseButton::Middle, cx.listener(Self::on_mouse_down))
            .on_mouse_down(MouseButton::Right, cx.listener(Self::on_mouse_down))
            .on_drop(cx.listener(|this, paths: &ExternalPaths, window, cx| this.drop_paths(paths, window, cx)))
            .child(
                canvas(
                    move |bounds, window, cx| layout_entity.update(cx, |this, cx| this.layout(bounds, window, cx)),
                    move |bounds, (), window, cx| {
                        window.handle_input(&focus, ElementInputHandler::new(bounds, paint_entity.clone()), cx);
                        // 拖选、拖动上报要跟到元素外面，所以挂在窗口上。
                        let moves = paint_entity.downgrade();
                        window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
                            if phase == DispatchPhase::Bubble {
                                let _ = moves.update(cx, |this, cx| this.on_mouse_move(event, cx));
                            }
                        });
                        let ups = paint_entity.downgrade();
                        window.on_mouse_event(move |event: &MouseUpEvent, phase, _, cx| {
                            if phase == DispatchPhase::Bubble {
                                let _ = ups.update(cx, |this, cx| this.on_mouse_up(event, cx));
                            }
                        });
                        paint_entity.update(cx, |this, cx| this.paint(bounds, window, cx));
                    },
                )
                .size_full(),
            )
            .children(floats)
    }
}
