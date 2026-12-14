//! 原生终端视图，行为对照网页 `deck-tty7-terminal.tsx`：
//! - 连接：回放期间先不显示，放完（150ms 没有新数据、收到 live 或最多 2 秒）直接停在最新内容；
//!   断线按退避自动重连，本机会话报错不重连；输入积压超过 1 MB 断开且不重发。
//! - 尺寸租约：持有时按本窗口尺寸排版并同步给 tty7；被收回时按 tty7 的尺寸显示，用户一操作就收回来。
//! - 输入：特殊键在 `on_key_down` 里编码；可打印字符和中文走输入法（EntityInputHandler）。
//! - 绘制：alacritty_terminal 维护状态，GPUI 按行合并文字直接画。

use std::ops::Range;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use alacritty_terminal::grid::{Dimensions as _, Indexed, Scroll};
use alacritty_terminal::index::{Column, Direction, Line, Point as GridPoint, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::cell::{Cell as TermCell, Flags};
use alacritty_terminal::term::search::{RegexIter, RegexSearch};
use alacritty_terminal::term::{TermMode, viewport_to_point};
use alacritty_terminal::vte::ansi::{Color, CursorShape, NamedColor, Rgb};
use futures::StreamExt as _;
use gpui_kit::prelude::*;
use gpui_kit::*;
use you_brain_desktop_core::client::LoopbackClient;

use super::appearance::{self, Appearance};
use super::assist::{self, Find, Menu, MenuItem, MenuKind};
use super::colors;
use super::complete::{self, Request};
use super::engine::{Engine, Finished, PromptInput};
use super::extras;
use super::history;
use super::input::{self, KeyInput, MouseAction, MouseButton as ReportButton, MouseMods};
use super::latency::{self, Probe};
use super::link::{self, Link, LinkCmd, LinkEvent, Size, Target};
use super::links;
use super::marks;
use super::reflow;
use super::tty7::{self, Notify, Prefs};
use crate::topbar::Language;

/// 回放期间这么久没有新数据，就当历史已放完。
const REPLAY_QUIET: Duration = Duration::from_millis(150);
/// 历史再长也最多藏这么久，之后边放边显示。
const REPLAY_MAX: Duration = Duration::from_secs(2);
/// 同步输出（DEC 2026）最多等这么久就先画出来。
const SYNC_LIMIT: Duration = Duration::from_millis(150);
/// 光标闪烁半周期（xterm 600ms）。
const BLINK: Duration = Duration::from_millis(600);
/// 可视铃声闪多久。
const BELL_FLASH: Duration = Duration::from_millis(120);
/// 正在用本窗口时，多久看一次用户是不是切到 tty7 去了。
const TTY7_CHECK: Duration = Duration::from_millis(500);
const TTY7_APP: &str = "com.github.tty7";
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
    /// 连敲了两个分号：打开 U-Brain 引用选择器（只在 `reference_enabled` 时）。带着敲的那两个字符。
    ReferenceKey(String),
    /// 用户调了字号（⌘= ⌘- ⌘0）；`None` 是恢复默认。指挥台据此同步其他标签和栏上的字号。
    FontChanged(Option<f32>),
}

struct Texts {
    connecting: &'static str,
    disconnected: &'static str,
    exited: &'static str,
    reconnect: &'static str,
    latest: &'static str,
    pasting: &'static str,
    drop_invalid: &'static str,
    remote_files: &'static str,
    backlog: &'static str,
    history_search: &'static str,
    history_empty: &'static str,
    find: &'static str,
    find_none: &'static str,
}

fn texts(language: Language) -> Texts {
    match language {
        Language::Zh => Texts {
            connecting: "正在连接原终端…",
            disconnected: "连接已断开",
            exited: "终端会话已结束",
            reconnect: "重新连接",
            latest: "↓ 回到最新输出",
            pasting: "正在保存图片…",
            drop_invalid: "文件路径含换行或其他控制字符，未粘贴。",
            remote_files: "这个会话在另一台设备上，本机文件只能粘贴图片。",
            backlog: "终端输入积压，连接已断开；未自动重发",
            history_search: "搜索历史命令",
            history_empty: "没有匹配的历史命令",
            find: "查找",
            find_none: "无结果",
        },
        Language::En => Texts {
            connecting: "Connecting to the terminal…",
            disconnected: "Disconnected",
            exited: "Terminal session ended",
            reconnect: "Reconnect",
            latest: "↓ Latest output",
            pasting: "Saving image…",
            drop_invalid: "A file path contains a line break or another control character. Nothing was pasted.",
            remote_files: "This session runs on another device; only image files can be pasted from here.",
            backlog: "Terminal input backed up, so the connection was closed. Nothing was resent.",
            history_search: "Search command history",
            history_empty: "No matching commands",
            find: "Find",
            find_none: "No results",
        },
    }
}

fn hsla(c: Rgb) -> Hsla {
    Rgba { r: c.r as f32 / 255.0, g: c.g as f32 / 255.0, b: c.b as f32 / 255.0, a: 1.0 }.into()
}

/// 指针下的链接：在视口第几行的哪几列画下划线。
#[derive(Clone, PartialEq)]
struct Hover {
    row: usize,
    cols: Range<usize>,
}

/// 指针下能点开的东西。
enum LinkTarget {
    Url(String),
    File(links::FileLink),
}

struct Found {
    target: LinkTarget,
    hover: Hover,
    /// 网址在网格里的首尾（双击整个选中用）。
    span: (GridPoint, GridPoint),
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
    /// tty7 设置的字号；用户没调过（`font_override` 为空）时用它。
    base_font_size: f32,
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
    /// 会话现在的行列（tty7 说的）；终端按它解析。
    server_size: Option<(u16, u16)>,
    /// 回放按它生成时的尺寸解析中，放完再换成会话现在的尺寸。
    replay_sized: bool,
    /// 最近一次告诉后台的本窗口行列。
    reported: Option<(u16, u16)>,
    /// 后台认得「正在被使用」的消息。
    focusable: bool,
    /// 有值表示已经告诉后台这一端在用；任务盯着用户切到 tty7，到时撤回。
    in_use: Option<Task<()>>,
    /// 会话比窗口大时按窗口宽度重排后的画面（上一次画的，鼠标坐标按它换算）；放得下时为 None。
    reflow: Option<reflow::Frame>,
    /// 重排画面从底部往上翻了几行。
    lift: usize,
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
    sync_flush: Option<Task<()>>,
    cell: Option<Cell>,
    /// 本窗口能放下的行列。
    grid: (usize, usize),
    /// 去掉内边距后的文字区域。
    bounds: Bounds<Pixels>,
    marked: Option<String>,
    scroll_accum: f32,
    last_input: String,
    last_input_at: std::time::Instant,
    passthrough: bool,
    pub reference_enabled: bool,
    press: Option<Press>,
    hover_link: Option<Hover>,
    /// ⌘ 按着：这时链接可以点开，文件路径也出下划线。
    command_held: bool,
    pointer: Option<Point<Pixels>>,
    /// 滚轮缓动：画面比实际滚动位置落后几行、实际位置、上一帧时间。
    scroll_lag: f32,
    scroll_target: usize,
    scroll_frame: Instant,
    /// 可视铃声：在闪的时候有值。
    bell: Option<Task<()>>,
    blink_on: bool,
    blink_epoch: u64,
    probe: Option<Probe>,
    /// 测延迟的自动打字只在第一次进入实时输出时跑一次。
    autotyped: bool,
    /// tty7 的设置：提示、补全、历史搜索、Option 键、命令完成通知。
    prefs: Prefs,
    menu: Option<Menu>,
    find: Option<Find>,
    completion: Option<Task<()>>,
    /// 灰字建议的缓存：（已输入、当前目录）→ 建议。
    ghost: Option<(String, Option<String>, Option<String>)>,
    window_active: bool,
}

impl EventEmitter<TerminalEvent> for TerminalView {}

impl TerminalView {
    pub fn new(target: Target, appearance: Appearance, font_override: Option<f32>, language: Language, cx: &mut Context<Self>) -> Self {
        let base_font_size = appearance.font_size;
        let mut appearance = appearance;
        if let Some(size) = font_override {
            appearance.font_size = size;
        }
        let mut view = Self {
            target,
            appearance,
            font_override,
            base_font_size,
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
            server_size: None,
            replay_sized: false,
            reported: None,
            focusable: false,
            in_use: None,
            reflow: None,
            lift: 0,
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
            sync_flush: None,
            cell: None,
            grid: (0, 0),
            bounds: Bounds::default(),
            marked: None,
            scroll_accum: 0.0,
            last_input: String::new(),
            last_input_at: std::time::Instant::now(),
            passthrough: false,
            reference_enabled: false,
            press: None,
            hover_link: None,
            command_held: false,
            pointer: None,
            scroll_lag: 0.0,
            scroll_target: 0,
            scroll_frame: Instant::now(),
            bell: None,
            blink_on: true,
            blink_epoch: 0,
            probe: latency::enabled().then(Probe::default),
            autotyped: false,
            prefs: tty7::load_prefs(),
            menu: None,
            find: None,
            completion: None,
            ghost: None,
            window_active: true,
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

    /// 非当前标签时保持连接，只不显示；切回来时补报窗口尺寸并聚焦。
    #[allow(dead_code)] // 原生指挥台（Task 6）切标签、换字体时用。
    pub fn set_active(&mut self, active: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.active == active {
            return;
        }
        self.active = active;
        if active {
            self.report_size();
            self.focus.focus(window, cx);
        }
        cx.notify();
    }

    /// 别的标签调了字号：跟着变，不再保存（调的那个已经存了）。`None` 回到 tty7 的字号。
    pub fn set_font_override(&mut self, size: Option<f32>, cx: &mut Context<Self>) {
        let target = size.unwrap_or(self.base_font_size);
        if self.font_override == size && self.appearance.font_size == target {
            return;
        }
        self.font_override = size;
        self.appearance.font_size = target;
        self.cell = None;
        cx.notify();
    }

    pub fn font_size(&self) -> f32 {
        self.appearance.font_size
    }

    /// tty7 配置变了（会话列表接口的 appearance）：只重新排版，不重建连接。
    #[allow(dead_code)] // 原生指挥台（Task 6）切标签、换字体时用。
    pub fn set_appearance(&mut self, mut appearance: Appearance, cx: &mut Context<Self>) {
        self.base_font_size = appearance.font_size;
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
        self.reported = Some((size.cols, size.rows));
        let mut events = std::mem::replace(&mut link.events, futures::channel::mpsc::unbounded().1);
        self.link = Some(link);
        // 新连接要重新听后台说认不认得，也要重新报在用。
        self.focusable = false;
        self.in_use = None;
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
        self.server_size = None;
        self.replay_sized = false;
        self.reported = None;
        self.reflow = None;
        self.lift = 0;
        self.failed = false;
        self.retryable = false;
        self.exited = false;
        self.error = None;
        self.warning = None;
        self.pasting = false;
        self.quiet = None;
        self.max_reveal = None;
        self.menu = None;
        self.completion = None;
        self.ghost = None;
        if let Some(find) = &mut self.find {
            find.dirty = true;
        }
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
                    self.report_size();
                    self.arm_quiet(cx);
                    self.max_reveal = Some(cx.spawn(async move |this, cx| {
                        cx.background_executor().timer(REPLAY_MAX).await;
                        let _ = this.update(cx, |this, cx| this.reveal(cx));
                    }));
                }
                LinkEvent::Live => {
                    eprintln!("u-brain-native: 终端 %{} 回放结束，实时输出", self.target.pane);
                    // 回放和这条消息可能同一批到：先把回放攒下的丢掉，免得当成实时的。
                    self.engine.end_replay();
                    self.end_replay_size();
                    self.live = true;
                    if let Some(count) = latency::autotype_count().filter(|_| !std::mem::replace(&mut self.autotyped, true)) {
                        self.autotype(count, cx);
                    }
                    if self.revealed {
                        self.report_size();
                        self.scroll_to_bottom();
                    } else {
                        self.reveal(cx);
                    }
                }
                LinkEvent::ReplaySize(cols, rows) => {
                    self.replay_sized = true;
                    self.engine.resize(cols as usize, rows as usize);
                }
                LinkEvent::ReplayEnd => self.end_replay_size(),
                LinkEvent::Focusable => {
                    self.focusable = true;
                    cx.notify();
                }
                LinkEvent::Size(cols, rows) => {
                    self.server_size = Some((cols, rows));
                    if !self.replay_sized {
                        self.engine.resize(cols as usize, rows as usize);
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
        if self.engine.take_bell() {
            self.ring(cx);
        }
        self.after_output(bytes > 0, cx);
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
        self.report_size();
        self.scroll_to_bottom();
        cx.notify();
    }

    fn end_replay_size(&mut self) {
        if std::mem::take(&mut self.replay_sized) {
            if let Some((cols, rows)) = self.server_size {
                self.engine.resize(cols as usize, rows as usize);
            }
        }
    }

    /// 告诉后台本窗口能放下多少行列。终端本身不在这里改尺寸：会话归几列由后台按最宽的一端定，
    /// 比本窗口大时画的时候重排。
    fn report_size(&mut self) {
        if !self.connected || !self.active || self.grid == (0, 0) {
            return;
        }
        let size = self.current_size();
        if self.reported != Some((size.cols, size.rows)) {
            self.reported = Some((size.cols, size.rows));
            self.send(LinkCmd::Resize(size));
        }
    }

    /// 用户正在用这个窗口：会话也开在 tty7 里时，后台据此按本窗口的宽度铺满。切到 tty7 时撤回，
    /// 让它恢复自己的宽度；切到别的应用不撤，回来时画面不跳。
    fn claim_size(&mut self, cx: &mut Context<Self>) {
        if !self.focusable || self.in_use.is_some() {
            return;
        }
        self.send(LinkCmd::Focus(true));
        self.in_use = Some(cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(TTY7_CHECK).await;
                if crate::mac::is_frontmost_app(TTY7_APP) {
                    let _ = this.update(cx, |this, _| {
                        this.send(LinkCmd::Focus(false));
                        this.in_use = None;
                    });
                    return;
                }
            }
        }));
    }

    fn scroll_to_bottom(&mut self) {
        self.engine.term.scroll_display(Scroll::Bottom);
        self.lift = 0;
    }

    fn send(&self, command: LinkCmd) {
        if let Some(link) = &self.link {
            link.send(command);
        }
    }

    /// 测延迟用的自动打字（见 `latency::autotype_count`）。
    fn autotype(&mut self, count: usize, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(std::time::Duration::from_secs(1)).await;
            for index in 0..count {
                cx.background_executor().timer(latency::AUTOTYPE_GAP).await;
                let key = b'a' + (index % 26) as u8;
                if this.update(cx, |view, cx| view.send_input(vec![key], cx)).is_err() {
                    return;
                }
            }
            cx.background_executor().timer(std::time::Duration::from_millis(500)).await;
            let _ = this.update(cx, |view, cx| view.send_input(vec![0x15], cx));
        })
        .detach();
    }

    /// 发给会话的输入（按键、粘贴、鼠标）。没连上时丢掉；积压太多就断开。
    fn send_input(&mut self, bytes: Vec<u8>, cx: &mut Context<Self>) {
        if !self.connected || bytes.is_empty() {
            return;
        }
        // 退格、方向键、粘贴之后敲的分号不算连敲；敲字的路径在发送后再记。
        self.last_input.clear();
        if self.engine.term.grid().display_offset() > 0 || self.lift > 0 {
            self.scroll_to_bottom();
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

    /// 用户敲的字（输入法上屏、普通按键）：先看是不是 `;;` 引用。
    fn type_text(&mut self, text: &str, cx: &mut Context<Self>) {
        // 查找框、历史菜单开着时，打的字进它们的输入框。
        if let Some(find) = &mut self.find {
            find.query.push_str(text);
            self.find_changed(cx);
            return;
        }
        if let Some(Menu { kind: MenuKind::History { query }, .. }) = &mut self.menu {
            query.push_str(text);
            self.refresh_history_menu(cx);
            return;
        }
        // 补全菜单开着时接着打字：关掉菜单，字照常给 shell。
        if self.menu.take().is_some() && debug_enabled() {
            eprintln!("u-brain-native: 打字 {text:?} 关掉了菜单");
        }
        let gap = self.last_input_at.elapsed();
        if input::is_reference_trigger(text, self.reference_enabled, self.passthrough, &self.last_input, gap) {
            // 第一个分号已经发给会话，退格删掉；没选引用时会把敲的两个一起还回去。
            let typed = format!("{}{text}", self.last_input);
            self.send_input(vec![0x7f], cx);
            cx.emit(TerminalEvent::ReferenceKey(typed));
            return;
        }
        self.engine.term.selection = None;
        self.send_input(text.as_bytes().to_vec(), cx);
        // 还回去的 `;;` 不能让下一个分号接着唤起。
        if !self.passthrough {
            self.last_input = text.to_string();
            self.last_input_at = std::time::Instant::now();
        }
    }

    /// 粘贴一段文字。`raw` 为 true 时当作用户亲手敲的字符发出（引用选择器取消后把 `;;` 还给会话）。
    pub fn paste_text(&mut self, text: &str, raw: bool, cx: &mut Context<Self>) {
        if self.find.is_some() || matches!(self.menu, Some(Menu { kind: MenuKind::History { .. }, .. })) {
            let first = text.lines().next().unwrap_or_default().to_string();
            self.type_text(&first, cx);
            return;
        }
        self.menu = None;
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

    pub fn zoom(&mut self, delta: Option<f32>, cx: &mut Context<Self>) {
        let size = delta.map(|delta| appearance::step_font_size(self.appearance.font_size, delta));
        self.set_font_override(size, cx);
        cx.emit(TerminalEvent::FontChanged(size));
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
            // 同 tty7：行高 = 字号 × 行距（13 × 1.4 → 18），但不矮于字本身。
            let char_height = (text_system.ascent(font_id, font_size) + text_system.descent(font_id, font_size).abs()).ceil();
            Cell { width, height: (font_size * line_height).round().max(char_height) }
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
        self.report_size();
        cx.notify();
    }

    /// 窗口坐标对应的格子（视口内，行从 0 起）和落在格子的哪一半。
    fn cell_at(&self, position: Point<Pixels>) -> Option<(usize, usize, Side)> {
        let cell = self.cell?;
        let (columns, lines) = self.view_size();
        let x = f32::from(position.x - self.bounds.origin.x).max(0.0);
        let y = f32::from(position.y - self.bounds.origin.y).max(0.0);
        let col_f = x / f32::from(cell.width);
        let col = (col_f.floor() as usize).min(columns.saturating_sub(1));
        let row = ((y / f32::from(cell.height)).floor() as usize).min(lines.saturating_sub(1));
        let side = if col_f.fract() < 0.5 { Side::Left } else { Side::Right };
        Some((col, row, side))
    }

    /// 画面现在是几列几行：重排时是窗口的，否则是会话的。
    fn view_size(&self) -> (usize, usize) {
        match self.reflow {
            Some(_) => self.grid,
            None => (self.engine.term.columns(), self.engine.term.screen_lines()),
        }
    }

    /// 屏幕上的格子对应终端里的哪一格。
    fn grid_point(&self, col: usize, row: usize) -> GridPoint {
        match self.reflow.as_ref().and_then(|frame| frame.source(row, col)) {
            Some((line, column)) => GridPoint::new(Line(line), Column(column.min(self.engine.term.columns() - 1))),
            None => viewport_to_point(self.engine.term.grid().display_offset(), GridPoint::new(row, Column(col))),
        }
    }

    /// 指定格子上的链接：网址（看整段自动换行续接的文字），`files` 时再认本机会话里的文件路径。
    fn link_at(&self, col: usize, row: usize, files: bool) -> Option<Found> {
        let term = &self.engine.term;
        let grid = term.grid();
        let point = self.grid_point(col, row);
        // OSC 8 超链接（Claude Code 等输出的带标记链接）。
        if let Some(link) = grid[point].hyperlink() {
            let uri = link.uri().to_string();
            let target = if links::is_browser_url(&uri) {
                LinkTarget::Url(uri)
            } else if files && self.target.device_id.is_none() {
                LinkTarget::File(links::file_uri(&uri)?)
            } else {
                return None;
            };
            let hover = Hover { row, cols: point.column.0..point.column.0 + 1 };
            return Some(Found { target, hover, span: (point, point) });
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
        // 点在宽字符的后半格也算它。
        let index = cells.iter().rposition(|cell| *cell <= point)?;
        // 只在当前行画下划线：取这一行上的列范围。
        let found = |start: usize, end: usize, target: LinkTarget| {
            let span = cells.get(start..end)?;
            let on_row: Vec<usize> = span.iter().filter(|cell| cell.line == point.line).map(|cell| cell.column.0).collect();
            let cols = on_row.first().copied().unwrap_or(point.column.0)..on_row.last().copied().unwrap_or(point.column.0) + 1;
            Some(Found { target, hover: Hover { row, cols }, span: (*span.first()?, *span.last()?) })
        };
        if self.prefs.detect_urls {
            if let Some((start, end, url)) = links::find_urls(&text).into_iter().find(|(start, end, _)| (*start..*end).contains(&index)) {
                return found(start, end, LinkTarget::Url(url));
            }
        }
        if !files || self.target.device_id.is_some() {
            return None;
        }
        let chars: Vec<char> = text.chars().collect();
        let home = std::env::var("HOME").ok();
        let link = links::file_at(&chars, index, self.engine.shell.cwd.as_deref(), home.as_deref())?;
        found(link.start, link.end, LinkTarget::File(link))
    }

    fn update_hover(&mut self, command: bool, cx: &mut Context<Self>) {
        let hover = self
            .pointer
            .filter(|position| self.bounds.contains(position))
            .and_then(|position| self.cell_at(position))
            .and_then(|(col, row, _)| self.link_at(col, row, command))
            .map(|found| found.hover);
        if hover != self.hover_link || command != self.command_held {
            self.hover_link = hover;
            self.command_held = command;
            cx.notify();
        }
    }

    // ---- 鼠标 ----

    fn mouse_reporting(&self, shift: bool) -> bool {
        // 按住 Shift 时总是自己选文字（同 xterm）。
        !shift && self.engine.term.mode().intersects(TermMode::MOUSE_MODE)
    }

    fn report_mouse(&mut self, button: Option<ReportButton>, action: MouseAction, modifiers: &Modifiers, col: usize, row: usize, cx: &mut Context<Self>) {
        let mode = *self.engine.term.mode();
        let mods = MouseMods { shift: modifiers.shift, alt: modifiers.alt, control: modifiers.control };
        // 程序认的是它自己画面里的坐标。
        let (col, row) = match self.reflow {
            Some(_) => {
                let point = self.grid_point(col, row);
                (point.column.0, point.line.0.max(0) as usize)
            }
            None => (col, row),
        };
        if let Some(bytes) = input::encode_mouse(button, action, mods, col, row, mode.contains(TermMode::SGR_MOUSE), mode.contains(TermMode::UTF8_MOUSE)) {
            self.send_input(bytes, cx);
        }
    }

    fn on_mouse_down(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.focus.focus(window, cx);
        self.menu = None;
        let Some((col, row, side)) = self.cell_at(event.position) else { return };
        let button = match event.button {
            MouseButton::Left => ReportButton::Left,
            MouseButton::Middle => ReportButton::Middle,
            MouseButton::Right => ReportButton::Right,
            _ => return,
        };
        // ⌘ 点击打开链接，开着鼠标上报的程序里也一样。
        if button == ReportButton::Left && event.modifiers.platform {
            match self.link_at(col, row, true).map(|found| found.target) {
                Some(LinkTarget::Url(url)) => return links::open(&url),
                Some(LinkTarget::File(link)) => return links::open_file(link, self.prefs.file_command.as_deref()),
                None => {}
            }
        }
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
        // 双击网址选整个网址（按词选会在冒号处断开）。路径和括号对本来就按词选得全。
        let url = (event.click_count == 2 && self.prefs.smart_select)
            .then(|| self.link_at(col, row, false))
            .flatten();
        let selection = match url {
            Some(found) => {
                let mut selection = Selection::new(SelectionType::Simple, found.span.0, Side::Left);
                selection.update(found.span.1, Side::Right);
                selection
            }
            None => Selection::new(kind, point, side),
        };
        self.engine.term.selection = Some(selection);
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
                self.pointer = Some(event.position);
                self.update_hover(event.modifiers.platform, cx);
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
                    // 单击没拖：清掉选区。
                    self.engine.term.selection = None;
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
        let mut lines = lines;
        if let Some(max) = self.reflow.as_ref().map(|frame| frame.max_offset) {
            // 重排后一屏放不下时先在本窗口翻；全屏程序翻到头再把剩下的滚动交给它。
            let next = (self.lift as i64 + lines as i64).clamp(0, max as i64) as usize;
            let used = next as i32 - self.lift as i32;
            self.lift = next;
            lines -= used;
            if lines == 0 || !mode.intersects(TermMode::MOUSE_MODE | TermMode::ALT_SCREEN) {
                cx.notify();
                return;
            }
        }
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
            let before = self.engine.term.grid().display_offset();
            self.engine.term.scroll_display(Scroll::Delta(lines));
            let after = self.engine.term.grid().display_offset();
            // 滚轮的一格缓动到位；触控板本来就是连续的。
            if self.prefs.smooth_scroll && matches!(event.delta, ScrollDelta::Lines(_)) {
                let limit = self.engine.term.screen_lines() as f32;
                if self.scroll_lag == 0.0 {
                    self.scroll_frame = Instant::now();
                }
                self.scroll_lag = (self.scroll_lag + (after as f32 - before as f32)).clamp(-limit, limit);
                self.scroll_target = after;
            } else {
                self.scroll_lag = 0.0;
            }
        }
        cx.notify();
    }

    /// 缓动走一帧，返回画面应该画在第几行（可带小数）。
    fn scroll_position(&mut self, window: &mut Window) -> f32 {
        let grid = self.engine.term.grid();
        let (offset, history) = (grid.display_offset(), grid.history_size());
        if self.scroll_lag != 0.0 {
            let now = Instant::now();
            // 约 150 毫秒走完。
            self.scroll_lag *= (-(now - self.scroll_frame).as_secs_f32() / 0.035).exp();
            self.scroll_frame = now;
            // 别处滚过（打字回到底部、跳命令、新输出顶上来）就不再缓动。
            if self.scroll_lag.abs() < 0.03 || offset != self.scroll_target {
                self.scroll_lag = 0.0;
            } else {
                window.request_animation_frame();
            }
        }
        (offset as f32 - self.scroll_lag).clamp(0.0, history as f32)
    }

    /// ⌘↑ / ⌘↓：翻到上一条 / 下一条命令。
    fn jump_command(&mut self, delta: i32, cx: &mut Context<Self>) {
        let offset = self.viewport_offset();
        if let Some(target) = marks::jump_offset(&marks::commands(&self.engine.term), offset, delta) {
            match self.reflow {
                Some(_) => self.lift = self.engine.reflow_offset_showing(self.grid.0, self.grid.1, -(target as i32)),
                None => self.engine.term.scroll_display(Scroll::Delta(target as i32 - offset as i32)),
            }
            cx.notify();
        }
    }

    /// 画面最上面一行在滚动历史里多深（没进历史是 0）。
    fn viewport_offset(&self) -> usize {
        match &self.reflow {
            Some(frame) => frame.rows.first().map_or(0, |line| (-line.row).max(0) as usize),
            None => self.engine.term.grid().display_offset(),
        }
    }

    /// ⇧⌘A：选中一条命令的输出。
    fn select_output(&mut self, cx: &mut Context<Self>) {
        let offset = self.viewport_offset();
        let term = &self.engine.term;
        let Some((start, end)) = marks::output_to_select(term, &marks::commands(term), offset) else { return };
        let mut selection = Selection::new(SelectionType::Simple, GridPoint::new(start, Column(0)), Side::Left);
        selection.update(GridPoint::new(end, term.last_column()), Side::Right);
        self.engine.term.selection = Some(selection);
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
        let key = keystroke.key.as_str();
        if self.find.is_some() && self.find_key(key, m, cx) {
            cx.stop_propagation();
            return;
        }
        if self.menu.is_some() && self.menu_key(key, m, cx) {
            cx.stop_propagation();
            return;
        }
        let bare = !m.control && !m.alt && !m.platform && !m.shift;
        if m.control && !m.alt && !m.platform && !m.shift && key == "r" && self.prefs.history_search && self.open_history(cx) {
            cx.stop_propagation();
            return;
        }
        if bare && key == "tab" && self.prefs.tab_completion && self.start_completion(cx) {
            cx.stop_propagation();
            return;
        }
        // 灰字建议：→ 或 End 接受整条，⌥→ 接受一个词。
        if (key == "right" || key == "end") && !m.control && !m.platform && !m.shift {
            if let Some(suffix) = self.ghost_suffix() {
                let text = if m.alt && key == "right" { assist::next_word(&suffix).to_string() } else { suffix };
                self.ghost = None;
                self.send_input(text.into_bytes(), cx);
                cx.stop_propagation();
                return;
            }
        }
        // Option 不当 Alt（tty7 的 `macos_option_as_alt` 关）：可打印键交给输入法组出特殊字符。
        if m.alt && !m.control && !m.platform && !self.prefs.option_as_alt && (key == "space" || key.chars().count() == 1) {
            return;
        }
        if m.platform {
            let handled = match key {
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
                "up" | "down" if !m.shift && !m.alt && !m.control => {
                    self.jump_command(if key == "up" { -1 } else { 1 }, cx);
                    true
                }
                "a" if m.shift => {
                    self.select_output(cx);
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
                "f" => {
                    self.open_find(cx);
                    true
                }
                "g" if self.find.is_some() => {
                    self.find_step(if m.shift { 1 } else { -1 }, cx);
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

    // ---- 命令行辅助：灰字建议、Ctrl+R、Tab 补全、⌘F、命令完成通知 ----

    /// 每批输出之后：记历史、发通知、标记查找要重算；不在命令行上了就关掉菜单。
    fn ring(&mut self, cx: &mut Context<Self>) {
        if self.prefs.bell_audible {
            crate::mac::beep();
        }
        if self.prefs.bell_visual {
            self.bell = Some(cx.spawn(async move |this, cx| {
                cx.background_executor().timer(BELL_FLASH).await;
                let _ = this.update(cx, |this, cx| {
                    this.bell = None;
                    cx.notify();
                });
            }));
        }
    }

    fn after_output(&mut self, had_bytes: bool, cx: &mut Context<Self>) {
        let executed = std::mem::take(&mut self.engine.shell.executed);
        let finished = std::mem::take(&mut self.engine.shell.finished);
        // 回放里的是以前的命令，tty7 自己已经记过，也不该补发通知。
        if self.live {
            let cwd = self.engine.shell.cwd.clone();
            if let Ok(mut history) = history::shared().lock() {
                for command in &executed {
                    history.record(command, cwd.as_deref());
                }
            }
            for done in finished {
                self.notify_finished(done, cx);
            }
        }
        if had_bytes {
            if let Some(find) = &mut self.find {
                find.dirty = true;
            }
        }
        if self.menu.is_some() && self.engine.prompt_input().is_none() {
            if debug_enabled() {
                eprintln!("u-brain-native: 不在命令行上了，关掉菜单");
            }
            self.menu = None;
        }
    }

    fn notify_finished(&mut self, done: Finished, cx: &mut Context<Self>) {
        let wanted = match self.prefs.notify {
            Notify::Never => false,
            Notify::Always => true,
            Notify::Unfocused => !self.window_active,
        };
        if !wanted || done.elapsed < self.prefs.notify_after {
            return;
        }
        let (title, body) = assist::finished_text(done.command.as_deref(), done.code, done.elapsed, self.language);
        // 没打包成 App 时 GPUI 不发系统通知（要 bundle id），打包后才有。
        cx.show_system_notification(SystemNotification {
            tag: format!("u-brain-terminal-{}", self.target.pane).into(),
            title: title.into(),
            body: body.into(),
            actions: Vec::new(),
        });
    }

    /// 光标停在命令行上（实时连接、有 shell 集成）时的输入内容。
    fn at_prompt(&self) -> Option<PromptInput> {
        if !self.connected || !self.live || !self.engine.shell.integrated {
            return None;
        }
        self.engine.prompt_input()
    }

    /// 光标在视口里的行和列（菜单贴着它放）。
    fn cursor_anchor(&self) -> (usize, usize) {
        let (row, col) = self.cursor_cell().unwrap_or((self.view_size().1 as i32 - 1, 0));
        (row.max(0) as usize, col)
    }

    /// 光标画在屏幕的第几行第几列；重排画面里翻走了就没有。
    fn cursor_cell(&self) -> Option<(i32, usize)> {
        let grid = self.engine.term.grid();
        let cursor = grid.cursor.point;
        match &self.reflow {
            Some(frame) => frame.locate(cursor.line.0, cursor.column.0).map(|(row, col)| (row as i32, col)),
            None => Some((cursor.line.0 + grid.display_offset() as i32, cursor.column.0)),
        }
    }

    fn right_arrow(&self) -> Vec<u8> {
        let app_cursor = self.engine.term.mode().contains(TermMode::APP_CURSOR);
        input::encode_key(&KeyInput { key: "right", control: false, alt: false, shift: false }, app_cursor).unwrap_or_default()
    }

    /// 灰字建议还没敲出来的那段。光标要在输入的末尾。
    fn ghost_suffix(&mut self) -> Option<String> {
        if !self.prefs.hints || self.menu.is_some() || self.find.is_some() || self.marked.is_some() {
            return None;
        }
        let input = self.at_prompt()?;
        if !input.after.is_empty() || input.before.trim().is_empty() {
            return None;
        }
        let cwd = self.engine.shell.cwd.clone();
        let suggestion = match &self.ghost {
            Some((before, at, suggestion)) if *before == input.before && *at == cwd => suggestion.clone(),
            _ => {
                let suggestion = history::shared().lock().ok()?.suggest(&input.before, cwd.as_deref());
                self.ghost = Some((input.before.clone(), cwd, suggestion.clone()));
                suggestion
            }
        };
        let suffix = suggestion?.strip_prefix(input.before.as_str())?.to_string();
        (!suffix.is_empty()).then_some(suffix)
    }

    // Ctrl+R

    fn open_history(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(input) = self.at_prompt() else { return false };
        // 命令行上已经有字：拿它当搜索词（同 fish、atuin）。
        let query = format!("{}{}", input.before, input.after).trim().to_string();
        self.menu = Some(Menu { kind: MenuKind::History { query }, items: Vec::new(), selected: 0, anchor: self.cursor_anchor() });
        self.refresh_history_menu(cx);
        true
    }

    fn refresh_history_menu(&mut self, cx: &mut Context<Self>) {
        let cwd = self.engine.shell.cwd.clone();
        let Some(Menu { kind: MenuKind::History { query }, items, selected, .. }) = &mut self.menu else { return };
        let found = history::shared().lock().map(|mut h| h.search(query, cwd.as_deref(), assist::HISTORY_LIMIT)).unwrap_or_default();
        *items = found.into_iter().map(|text| MenuItem { text, detail: None, candidate: None }).collect();
        *selected = 0;
        cx.notify();
    }

    // Tab

    fn start_completion(&mut self, cx: &mut Context<Self>) -> bool {
        let input = self.at_prompt();
        if debug_enabled() {
            eprintln!("u-brain-native: Tab 补全 命令行={:?} 有集成={} live={}", input.as_ref().map(|i| (&i.before, &i.after)), self.engine.shell.integrated, self.live);
        }
        let Some(input) = input else { return false };
        let request = Request {
            line: input.before.clone(),
            cwd: self.engine.shell.cwd.clone().map(PathBuf::from),
            local: self.target.device_id.is_none(),
        };
        let anchor = self.cursor_anchor();
        let work = cx.background_executor().spawn(async move { complete::complete(&request) });
        self.completion = Some(cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |this, cx| {
                this.completion = None;
                this.finish_completion(&input.before, anchor, result, cx);
            });
        }));
        true
    }

    fn finish_completion(&mut self, before: &str, anchor: (usize, usize), result: complete::Completion, cx: &mut Context<Self>) {
        // 等结果期间用户又敲了字：这次的作废。
        if self.at_prompt().is_none_or(|input| input.before != before) {
            if debug_enabled() {
                eprintln!("u-brain-native: Tab 补全 结果作废：命令行已变 {:?}", self.at_prompt().map(|i| i.before));
            }
            return;
        }
        let complete::Completion { typed, word, candidates } = result;
        if debug_enabled() {
            eprintln!("u-brain-native: Tab 补全 词={word:?} 候选 {} 个", candidates.len());
        }
        match candidates.len() {
            // 没有候选：Tab 交给 shell（zsh 自己的补全）。
            0 => self.send_input(b"\t".to_vec(), cx),
            1 => self.send_input(complete::insertion(&typed, &candidates[0]), cx),
            _ => {
                let mut typed = typed;
                // 候选的公共前缀比已敲的长：先补到这里（同 zsh）。
                if let Some(prefix) = complete::common_prefix(&candidates).filter(|p| p.starts_with(&word) && p.len() > word.len()) {
                    let (bytes, now) = complete::extension(&typed, &prefix);
                    self.send_input(bytes, cx);
                    typed = now;
                }
                let items = candidates
                    .into_iter()
                    .map(|candidate| MenuItem { text: candidate.text.clone(), detail: candidate.description.clone(), candidate: Some(candidate) })
                    .collect();
                self.menu = Some(Menu { kind: MenuKind::Complete { typed }, items, selected: 0, anchor });
            }
        }
        cx.notify();
    }

    // 菜单的键

    fn menu_key(&mut self, key: &str, m: &Modifiers, cx: &mut Context<Self>) -> bool {
        let Some(menu) = &mut self.menu else { return false };
        let history = matches!(menu.kind, MenuKind::History { .. });
        match key {
            "escape" => self.menu = None,
            "up" => menu.step(-1),
            "down" => menu.step(1),
            "tab" => menu.step(if m.shift { -1 } else { 1 }),
            "r" if history && m.control => menu.step(1),
            "enter" => self.accept_menu(cx),
            "right" if !history => self.accept_menu(cx),
            "backspace" if history => {
                if let MenuKind::History { query } = &mut menu.kind {
                    query.pop();
                }
                self.refresh_history_menu(cx);
            }
            _ if m.platform => return false,
            // 历史菜单：可打印的字交给输入法，再进搜索框（type_text）；别的键吞掉。
            _ if history => return m.control || m.alt || !(key == "space" || key.chars().count() == 1),
            // 补全菜单：别的键关掉菜单，照常处理。
            _ => {
                self.menu = None;
                return false;
            }
        }
        cx.notify();
        true
    }

    fn accept_menu(&mut self, cx: &mut Context<Self>) {
        let Some(menu) = self.menu.take() else { return };
        let Some(item) = menu.items.into_iter().nth(menu.selected) else { return };
        match menu.kind {
            MenuKind::Complete { typed } => {
                if let Some(candidate) = item.candidate {
                    self.send_input(complete::insertion(&typed, &candidate), cx);
                }
            }
            MenuKind::History { .. } => {
                let Some(input) = self.at_prompt() else { return };
                let right = self.right_arrow();
                // 多行命令按粘贴发，免得中间的换行直接执行。
                let bytes = if item.text.contains('\n') {
                    let mut bytes = assist::replace_line(&input.before, &input.after, "", &right);
                    bytes.extend(input::paste(&item.text, self.engine.term.mode().contains(TermMode::BRACKETED_PASTE)));
                    bytes
                } else {
                    assist::replace_line(&input.before, &input.after, &item.text, &right)
                };
                self.send_input(bytes, cx);
            }
        }
        cx.notify();
    }

    // ⌘F

    fn open_find(&mut self, cx: &mut Context<Self>) {
        self.menu = None;
        if self.find.is_none() {
            self.find = Some(Find::default());
        }
        cx.notify();
    }

    fn find_key(&mut self, key: &str, m: &Modifiers, cx: &mut Context<Self>) -> bool {
        let Some(find) = &mut self.find else { return false };
        match key {
            "escape" => self.find = None,
            "enter" => self.find_step(if m.shift { 1 } else { -1 }, cx),
            "up" => self.find_step(-1, cx),
            "down" => self.find_step(1, cx),
            "backspace" => {
                find.query.pop();
                self.find_changed(cx);
            }
            // ⌘ 组合：⌘G、⌘F 在 on_key_down 里处理，⌘V 粘贴进查找框，⌘C 照常复制。
            _ if m.platform => return false,
            // 可打印的字交给输入法，再进查找框（type_text）；别的键吞掉。
            _ => return m.control || m.alt || !(key == "space" || key.chars().count() == 1),
        }
        cx.notify();
        true
    }

    fn find_changed(&mut self, cx: &mut Context<Self>) {
        if let Some(find) = &mut self.find {
            find.current = None;
            find.dirty = true;
        }
        self.refresh_find();
        self.reveal_match();
        cx.notify();
    }

    /// 往上（更早）是 -1，往下是 +1；到头了绕回去。
    fn find_step(&mut self, delta: isize, cx: &mut Context<Self>) {
        self.refresh_find();
        let Some(find) = &mut self.find else { return };
        let len = find.matches.len() as isize;
        if len == 0 {
            return;
        }
        let current = find.current.map_or(len - 1, |c| c as isize);
        find.current = Some((current + delta).rem_euclid(len) as usize);
        self.reveal_match();
        cx.notify();
    }

    fn refresh_find(&mut self) {
        let term = &self.engine.term;
        let Some(find) = &mut self.find else { return };
        if !find.dirty {
            return;
        }
        find.dirty = false;
        find.matches.clear();
        let regex = (!find.query.is_empty()).then(|| RegexSearch::new(&assist::regex_literal(&find.query)).ok()).flatten();
        if let Some(mut regex) = regex {
            let start = GridPoint::new(term.topmost_line(), Column(0));
            let end = GridPoint::new(term.bottommost_line(), term.last_column());
            find.matches = RegexIter::new(start, end, Direction::Right, term, &mut regex).take(assist::FIND_LIMIT).collect();
        }
        let len = find.matches.len();
        // 新查询从最下面（最新）的那个开始。
        find.current = match find.current {
            Some(current) if current < len => Some(current),
            _ => len.checked_sub(1),
        };
    }

    fn reveal_match(&mut self) {
        let point = self.find.as_ref().and_then(|find| find.matches.get(find.current?)).map(|m| *m.start());
        let Some(point) = point else { return };
        match &self.reflow {
            Some(frame) => {
                if frame.locate(point.line.0, point.column.0).is_none() {
                    self.lift = self.engine.reflow_offset_showing(self.grid.0, self.grid.1, point.line.0);
                }
            }
            None => self.engine.term.scroll_to_point(point),
        }
    }

    // ---- 绘制 ----

    fn paint(&mut self, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        window.paint_quad(fill(bounds, hsla(colors::theme().background)));
        if !self.revealed {
            return;
        }
        if let Some(probe) = &mut self.probe {
            if let Some((n, median, p95)) = probe.frame() {
                eprintln!("[终端延迟] %{} 最近 {n} 次 中位数 {median:.1}ms 95分位 {p95:.1}ms", self.target.pane);
            }
        }
        self.window_active = window.is_window_active();
        if self.window_active && self.active {
            self.claim_size(cx);
        }
        let focused = self.focus.is_focused(window);
        let ghost = if focused { self.ghost_suffix() } else { None };
        self.refresh_find();
        let (cols, rows) = self.grid;
        let too_big = cols > 0 && (self.engine.term.columns() > cols || self.engine.term.screen_lines() > rows);
        self.reflow = too_big.then(|| self.engine.reflow(cols, rows, self.lift));
        self.lift = self.reflow.as_ref().map_or(0, |frame| frame.offset);
        if self.reflow.is_some() {
            self.scroll_lag = 0.0;
            self.paint_grid(ghost, 0.0, window, cx);
            self.paint_scrollbar(window);
            if self.bell.is_some() {
                window.paint_quad(fill(bounds, rgba(0xffffff26)));
            }
            return;
        }
        let position = self.scroll_position(window);
        let offset = self.engine.term.grid().display_offset() as i32;
        // 缓动中画的是中间位置：临时翻到那里，画完翻回来。
        let shift = position.ceil() - position;
        let back = position.ceil() as i32 - offset;
        // 只在缓动中翻：每翻一次终端都会记一个事件，每帧都记会越攒越多。
        if back != 0 {
            self.engine.term.scroll_display(Scroll::Delta(back));
        }
        self.paint_grid(ghost, shift, window, cx);
        if back != 0 {
            self.engine.term.scroll_display(Scroll::Delta(-back));
        }
        self.paint_scrollbar(window);
        if self.bell.is_some() {
            window.paint_quad(fill(bounds, rgba(0xffffff26)));
        }
    }

    /// `shift`：整屏往上挪几分之一行（滚轮缓动时），底下多画一行补上。
    fn paint_grid(&mut self, ghost: Option<String>, shift: f32, window: &mut Window, cx: &mut App) {
        let Some(cell) = self.cell else { return };
        let (cw, lh) = (cell.width, cell.height);
        let focused = self.focus.is_focused(window);
        let columns = self.view_size().0;
        let cursor_cell = self.cursor_cell();
        let reflow = self.reflow.as_ref();
        // ⌘F 的匹配（视口内），当前那个另画。
        let found: Vec<(GridPoint, GridPoint, bool)> = self
            .find
            .as_ref()
            .map(|find| find.matches.iter().enumerate().map(|(i, m)| (*m.start(), *m.end(), find.current == Some(i))).collect())
            .unwrap_or_default();
        let font_size = px(self.appearance.font_size);
        let base_font = self.font();
        // 文件路径只在按着 ⌘ 时才会进 `hover_link`；网址悬停就出下划线。
        let hover = self.hover_link.clone();
        let blink_on = self.blink_on;
        let marked = self.marked.clone();
        let rows = self.view_size().1 as i32;
        let content = self.engine.term.renderable_content();
        let overrides = content.colors;
        let offset = content.display_offset as i32;
        let default_bg = colors::named_rgb(NamedColor::Background, overrides);
        let origin = point(self.bounds.origin.x, self.bounds.origin.y - lh * shift);
        let cell_origin = |row: i32, col: usize| point(origin.x + cw * col as f32, origin.y + lh * row as f32);

        let cursor = content.cursor;
        let (cursor_row, cursor_col) = cursor_cell.unwrap_or((-1, 0));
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

        let grid = self.engine.term.grid();
        let below = Line(rows - offset);
        let extra = (shift > 0.0 && offset > 0).then(|| (0..columns).map(move |column| Indexed { point: GridPoint::new(below, Column(column)), cell: &grid[below][Column(column)] }));
        let last_row = if extra.is_some() { rows } else { rows - 1 };

        // 每一格和它在屏幕上的行列。重排时按对照表取，否则就是终端的视口。
        let placed: Box<dyn Iterator<Item = (i32, usize, Indexed<&TermCell>)> + '_> = match reflow {
            Some(frame) => Box::new(frame.rows.iter().enumerate().flat_map(move |(row, line)| {
                line.segments.iter().flat_map(move |segment| {
                    (segment.start..segment.end).map(move |column| {
                        let point = GridPoint::new(Line(segment.row), Column(column));
                        (row as i32, segment.display + column - segment.start, Indexed { point, cell: &grid[point] })
                    })
                })
            })),
            None => Box::new(
                content.display_iter.chain(extra.into_iter().flatten()).map(move |indexed| (indexed.point.line.0 + offset, indexed.point.column.0, indexed)),
            ),
        };
        let mut matched: Vec<(Bounds<Pixels>, bool)> = Vec::new();

        for (row, col, indexed) in placed {
            if row < 0 || row > last_row {
                continue;
            }
            let cell = indexed.cell;
            let flags = cell.flags;
            if flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER) {
                continue;
            }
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
            if reflow.is_some() {
                if let Some((_, _, current)) = found.iter().find(|(start, end, _)| indexed.point >= *start && indexed.point <= *end) {
                    matched.push((Bounds::new(at, size(cw * width, lh)), *current));
                }
            }
            let under_cursor = solid_block && row == cursor_row && col == cursor_col;
            if under_cursor {
                fg = colors::theme().cursor_accent;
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
            let hovered = hover.as_ref().is_some_and(|hover| hover.row as i32 == row && hover.cols.contains(&indexed.point.column.0));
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
        let (selection_rgb, selection_alpha) = (colors::theme().selection, colors::theme().selection_alpha);
        for rect in selected {
            window.paint_quad(fill(rect, hsla(selection_rgb).opacity(selection_alpha)));
        }
        let match_color = |current: bool| if current { rgba(0xf59e0bb3) } else { rgba(0xfacc154d) };
        for (rect, current) in matched {
            window.paint_quad(fill(rect, match_color(current)));
        }
        for (start, end, current) in found.into_iter().filter(|_| reflow.is_none()) {
            let color = match_color(current);
            let mut line = start.line;
            while line <= end.line {
                let row = line.0 + offset;
                if (0..rows).contains(&row) {
                    let first = if line == start.line { start.column.0 } else { 0 };
                    let last = if line == end.line { end.column.0 } else { columns.saturating_sub(1) };
                    let at = cell_origin(row, first);
                    window.paint_quad(fill(Bounds::new(at, size(cw * (last + 1 - first.min(last + 1)) as f32, lh)), color));
                }
                line += 1;
            }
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

        // 灰字历史建议，从光标处开始，放不下就接到下一行。
        if let Some(suffix) = ghost.filter(|_| (reflow.is_some() || offset == 0) && (0..rows).contains(&cursor_row)) {
            let color = hsla(colors::theme().foreground).opacity(0.38);
            for (down, col, text) in assist::ghost_rows(&suffix, cursor_col, columns) {
                let row = cursor_row + down as i32;
                if row >= rows {
                    break;
                }
                let run = TextRun { len: text.len(), font: base_font.clone(), color, background_color: None, underline: None, strikethrough: None };
                let force = text.is_ascii().then_some(cw);
                let line = window.text_system().shape_line(text.into(), font_size, &[run], force);
                let _ = line.paint(cell_origin(row, col), lh, TextAlign::Left, None, window, cx);
            }
        }

        // 输入法组字中的文字画在光标处，带下划线。
        if let Some(marked) = marked {
            let color = hsla(colors::theme().foreground);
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
            window.paint_quad(fill(Bounds::new(at, size(line.width, lh)), hsla(colors::theme().background)));
            let _ = line.paint(at, lh, TextAlign::Left, None, window, cx);
        }

    }

    /// 往上翻看历史时，右边画一条细滚动条（xterm 的覆盖式滚动条）。
    fn paint_scrollbar(&self, window: &mut Window) {
        let rows = self.view_size().1;
        let (history, display_offset) = match &self.reflow {
            Some(frame) => (frame.max_offset, frame.offset),
            None => (self.engine.term.grid().history_size(), self.engine.term.grid().display_offset()),
        };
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
        let (row, col) = self.cursor_cell()?;
        Some(Bounds::new(
            point(self.bounds.origin.x + cell.width * col as f32, self.bounds.origin.y + cell.height * row as f32),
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
                .border_color(hsla(colors::theme().border))
                .rounded(px(8.0))
                .bg(hsla(colors::theme().background))
                .text_color(hsla(color))
                .text_size(px(12.0))
                .child(text)
        };
        if let Some(text) = connection {
            let mut row = item(text.into(), colors::theme().foreground);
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
            items.push(item(t.pasting.into(), colors::theme().foreground).into_any_element());
        }
        if connection.is_none() && self.engine.term.grid().display_offset() > 0 && self.menu.is_none() {
            items.push(item(t.latest.into(), colors::theme().foreground)
                .id("terminal-latest")
                .cursor_pointer()
                .hover(|button| button.border_color(hsla(colors::theme().foreground)))
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(|this, _, window, cx| {
                    this.scroll_to_bottom();
                    this.focus.focus(window, cx);
                    cx.notify();
                }))
                .into_any_element());
        }
        if let Some(error) = &self.error {
            items.push(item(error.clone().into(), self.danger).into_any_element());
        }
        if let Some(warning) = &self.warning {
            items.push(item(warning.clone().into(), colors::theme().foreground).into_any_element());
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

/// 菜单行高、宽度范围。
const MENU_ITEM_H: f32 = 24.0;
const MENU_MIN_W: f32 = 260.0;
const MENU_MAX_W: f32 = 560.0;

impl TerminalView {
    /// Ctrl+R、Tab 的菜单：贴着光标所在行，下面放不下就放上面。
    fn menu_view(&self, cx: &mut Context<Self>) -> Option<Stateful<Div>> {
        let menu = self.menu.as_ref()?;
        if matches!(menu.kind, MenuKind::Complete { .. }) {
            return self.completion_list(menu, cx);
        }
        let cell = self.cell?;
        let t = texts(self.language);
        let mono = self.family.clone().unwrap_or_else(|| "Menlo".into());
        let window = menu.window();
        let header = match &menu.kind {
            MenuKind::History { query } => Some(query.clone()),
            MenuKind::Complete { .. } => None,
        };
        let empty = menu.items.is_empty();
        let rows = window.len().max(empty as usize) + header.is_some() as usize;
        let height = px(MENU_ITEM_H * rows as f32 + 10.0);
        let (row, col) = menu.anchor;
        let total = self.bounds.size.height + px(PAD_Y * 2.0);
        let width = self.bounds.size.width + px(PAD_X * 2.0);
        let left = (px(PAD_X) + cell.width * col as f32).min((width - px(MENU_MIN_W) - px(8.0)).max(px(0.0)));
        let below = px(PAD_Y) + cell.height * (row + 1) as f32;
        let mut panel = div()
            .id("terminal-menu")
            .absolute()
            .left(left)
            .min_w(px(MENU_MIN_W))
            .max_w(px(MENU_MAX_W).min((width - left - px(8.0)).max(px(MENU_MIN_W))))
            .p(px(5.0))
            .flex()
            .flex_col()
            .bg(rgb(0x1c1c22))
            .border_1()
            .border_color(hsla(colors::theme().border))
            .rounded(px(8.0))
            .shadow_lg()
            .text_size(px(13.0))
            .font_family(mono)
            .text_color(hsla(colors::theme().foreground))
            // 点菜单不要冒泡到终端（终端按下会关菜单、开始选区）。
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());
        panel = if below + height <= total { panel.top(below) } else { panel.bottom(total - (px(PAD_Y) + cell.height * row as f32)) };
        if let Some(query) = header {
            let shown = if query.is_empty() { t.history_search.to_string() } else { query };
            panel = panel.child(
                div()
                    .h(px(MENU_ITEM_H))
                    .px(px(8.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .text_color(if menu_query_empty(menu) { hsla(colors::theme().foreground).opacity(0.45) } else { hsla(colors::theme().foreground) })
                    .child(div().text_color(hsla(colors::theme().foreground).opacity(0.45)).child("⌃R"))
                    .child(shown),
            );
        }
        if empty {
            panel = panel.child(div().h(px(MENU_ITEM_H)).px(px(8.0)).flex().items_center().text_color(hsla(colors::theme().foreground).opacity(0.45)).child(t.history_empty));
        }
        for index in window {
            let item = &menu.items[index];
            let selected = index == menu.selected;
            let mut row = div()
                .id(("terminal-menu-item", index))
                .h(px(MENU_ITEM_H))
                .px(px(8.0))
                .flex()
                .items_center()
                .gap(px(16.0))
                .rounded(px(5.0))
                .cursor_pointer()
                .when(selected, |row| row.bg(rgba(0xffffff17)))
                .hover(|row| row.bg(rgba(0xffffff0d)))
                .child(div().flex_none().whitespace_nowrap().overflow_hidden().text_ellipsis().max_w(px(MENU_MAX_W - 40.0)).child(item.text.clone()))
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(menu) = &mut this.menu {
                        menu.selected = index;
                    }
                    this.accept_menu(cx);
                }));
            if let Some(detail) = &item.detail {
                row = row.child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .whitespace_nowrap()
                        .overflow_hidden()
                        .text_ellipsis()
                        .text_size(px(12.0))
                        .text_color(hsla(colors::theme().foreground).opacity(0.45))
                        .child(detail.clone()),
                );
            }
            panel = panel.child(row);
        }
        Some(panel)
    }

    /// Tab 候选照 tty7（zsh 的列表样式）：直接列在提示符下一行，用终端字体，
    /// 左边名字对齐，右边 `-- 说明`；选中的那行高亮。下面放不下就列在提示符上面。
    fn completion_list(&self, menu: &Menu, cx: &mut Context<Self>) -> Option<Stateful<Div>> {
        let cell = self.cell?;
        let (cw, lh) = (cell.width, cell.height);
        let mono = self.family.clone().unwrap_or_else(|| "Menlo".into());
        let window = menu.window();
        let name_cells = menu.items[window.clone()].iter().map(|item| item.text.chars().map(assist::char_width).sum::<usize>()).max().unwrap_or(0).min(40);
        let (row, _) = menu.anchor;
        let screen_rows = self.view_size().1;
        let height = lh * window.len() as f32;
        let below = px(PAD_Y) + lh * (row + 1) as f32;
        let fits_below = row + 1 + window.len() <= screen_rows;
        let total = self.bounds.size.height + px(PAD_Y * 2.0);
        let (selection_rgb, selection_alpha) = (colors::theme().selection, colors::theme().selection_alpha);
        let mut list = div()
            .id("terminal-completions")
            .absolute()
            .left(px(PAD_X))
            .right(px(PAD_X))
            .h(height)
            .flex()
            .flex_col()
            .bg(hsla(colors::theme().background))
            .font_family(mono)
            .text_size(px(self.appearance.font_size))
            .text_color(hsla(colors::theme().foreground))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());
        list = if fits_below { list.top(below) } else { list.bottom(total - (px(PAD_Y) + lh * row as f32)) };
        for index in window {
            let item = &menu.items[index];
            let selected = index == menu.selected;
            let mut line = div()
                .id(("terminal-completion", index))
                .h(lh)
                .flex()
                .items_center()
                .cursor_pointer()
                .when(selected, |line| line.bg(hsla(selection_rgb).opacity(selection_alpha)))
                .child(div().flex_none().w(cw * name_cells as f32).whitespace_nowrap().overflow_hidden().child(item.text.clone()))
                .on_click(cx.listener(move |this, _, _, cx| {
                    if let Some(menu) = &mut this.menu {
                        menu.selected = index;
                    }
                    this.accept_menu(cx);
                }));
            if let Some(detail) = &item.detail {
                line = line.child(
                    div()
                        .flex_1()
                        .min_w(px(0.0))
                        .pl(cw * 2.0)
                        .whitespace_nowrap()
                        .overflow_hidden()
                        .text_ellipsis()
                        .child(format!("-- {detail}")),
                );
            }
            list = list.child(line);
        }
        Some(list)
    }

    /// ⌘F 查找框：右上角，显示查询、第几个 / 共几个。
    fn find_view(&self) -> Option<Div> {
        let find = self.find.as_ref()?;
        let t = texts(self.language);
        let dim = hsla(colors::theme().foreground).opacity(0.45);
        let count = if find.query.is_empty() {
            String::new()
        } else if find.matches.is_empty() {
            t.find_none.to_string()
        } else {
            format!("{}/{}", find.current.map_or(0, |c| c + 1), find.matches.len())
        };
        let query = if find.query.is_empty() { div().text_color(dim).child(t.find) } else { div().child(find.query.clone()) };
        Some(
            div()
                .absolute()
                .top(px(8.0))
                .right(px(12.0))
                .min_w(px(220.0))
                .max_w(px(420.0))
                .h(px(30.0))
                .px(px(10.0))
                .flex()
                .items_center()
                .gap(px(10.0))
                .bg(rgb(0x1c1c22))
                .border_1()
                .border_color(hsla(colors::theme().border))
                .rounded(px(8.0))
                .shadow_lg()
                .text_size(px(13.0))
                .text_color(hsla(colors::theme().foreground))
                .child(div().text_color(dim).child("⌘F"))
                .child(query.flex_1().min_w(px(0.0)).whitespace_nowrap().overflow_hidden())
                .child(div().text_size(px(12.0)).text_color(dim).child(count))
                .child(div().text_size(px(11.0)).text_color(dim).child("⏎ ⇧⏎ esc")),
        )
    }
}

fn menu_query_empty(menu: &Menu) -> bool {
    matches!(&menu.kind, MenuKind::History { query } if query.is_empty())
}

fn debug_enabled() -> bool {
    std::env::var_os("U_BRAIN_TERMINAL_DEBUG").is_some()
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
        let menu = self.menu_view(cx);
        let find = self.find_view();
        let pointer = self.command_held && self.hover_link.is_some();
        div()
            .id(("terminal", self.target.pane as usize))
            .key_context("Terminal")
            .relative()
            .size_full()
            .overflow_hidden()
            .bg(hsla(colors::theme().background))
            .when(self.active, |root| root.track_focus(&self.focus))
            .cursor(if pointer { CursorStyle::PointingHand } else { CursorStyle::IBeam })
            .on_key_down(cx.listener(Self::on_key_down))
            .on_scroll(cx.listener(Self::on_scroll))
            .on_modifiers_changed(cx.listener(|this, event: &ModifiersChangedEvent, _, cx| this.update_hover(event.modifiers.platform, cx)))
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
            .children(menu)
            .children(find)
    }
}
