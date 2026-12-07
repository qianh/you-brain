//! 原生终端视图：alacritty_terminal 维护终端状态，GPUI 直接画网格。
//! 输入：特殊键在 on_key_down 里编码；可打印字符和中文走输入法（EntityInputHandler）。

use std::ops::Range;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alacritty_terminal::event::{Event as TermEvent, EventListener};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::vte::ansi::{Color, NamedColor, Processor, Rgb, Timeout as _};
use futures::StreamExt as _;
use futures::channel::mpsc::UnboundedSender;
use gpui_kit::*;

use super::colors;
use super::keys::{self, KeyInput};
use super::link::{self, LinkCmd, LinkEvent, SizeMsg};
use crate::daemon::{Appearance, Endpoint};

#[derive(Clone, Default)]
struct Listener(Arc<Mutex<Vec<TermEvent>>>);

impl EventListener for Listener {
    fn send_event(&self, event: TermEvent) {
        self.0.lock().unwrap().push(event);
    }
}

struct GridSize {
    cols: usize,
    rows: usize,
}

impl Dimensions for GridSize {
    fn total_lines(&self) -> usize {
        self.rows
    }
    fn screen_lines(&self) -> usize {
        self.rows
    }
    fn columns(&self) -> usize {
        self.cols
    }
}

fn hsla(c: Rgb) -> Hsla {
    Rgba { r: c.r as f32 / 255.0, g: c.g as f32 / 255.0, b: c.b as f32 / 255.0, a: 1.0 }.into()
}

/// 开发统计：按键到包含回显的那一帧开始绘制的毫秒数（比网页版的「写入完成」更严格）。
#[derive(Default)]
struct Probe {
    pending: Vec<Instant>,
    /// 按键之后第一批输出到达的时刻；用来把延迟拆成「往返」和「上屏」两段。
    arrived: Option<Instant>,
    samples: Vec<f32>,
    round_trip: Vec<f32>,
    render: Vec<f32>,
    last: Option<(f32, f32, usize)>,
    window_start: Option<Instant>,
    bytes: usize,
    frames: usize,
    parse: Duration,
    paint: Duration,
    throughput: String,
}

fn summarize(samples: &mut [f32]) -> (f32, f32) {
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = samples.len();
    let median = if n % 2 == 1 { samples[n / 2] } else { (samples[n / 2 - 1] + samples[n / 2]) / 2.0 };
    let p95 = samples[((n as f32 * 0.95).ceil() as usize).max(1) - 1];
    (median, p95)
}

pub struct TerminalView {
    endpoint: Endpoint,
    pane: u32,
    appearance: Appearance,
    /// 实际使用的字体：配置列表里本机装了的第一个。
    family: Option<String>,
    term: Term<Listener>,
    events: Listener,
    parser: Processor,
    link: Option<UnboundedSender<LinkCmd>>,
    focus: FocusHandle,
    live: bool,
    status: String,
    /// (字宽, 行高)
    cell: Option<(Pixels, Pixels)>,
    grid: (usize, usize),
    bounds: Bounds<Pixels>,
    marked: Option<String>,
    scroll_accum: f32,
    probe: Probe,
}

impl TerminalView {
    pub fn new(endpoint: Endpoint, pane: u32, appearance: Appearance, cx: &mut Context<Self>) -> Self {
        let events = Listener::default();
        let term = Term::new(Config::default(), &GridSize { cols: 80, rows: 24 }, events.clone());
        Self {
            endpoint,
            pane,
            appearance,
            family: None,
            term,
            events,
            parser: Processor::new(),
            link: None,
            focus: cx.focus_handle(),
            live: false,
            status: "连接中…".into(),
            cell: None,
            grid: (0, 0),
            bounds: Bounds::default(),
            marked: None,
            scroll_accum: 0.0,
            probe: Probe::default(),
        }
    }

    fn font(&self) -> Font {
        font(self.family.clone().unwrap_or_else(|| "Menlo".into()))
    }

    fn send(&self, command: LinkCmd) {
        if let Some(link) = &self.link {
            let _ = link.unbounded_send(command);
        }
    }

    fn send_input(&mut self, bytes: Vec<u8>) {
        if self.term.grid().display_offset() > 0 {
            self.term.scroll_display(Scroll::Bottom);
        }
        self.probe.pending.push(Instant::now());
        if self.probe.pending.len() > 200 {
            self.probe.pending.remove(0);
        }
        self.send(LinkCmd::Input(bytes));
    }

    /// 量字宽行高、按区域算行列；尺寸变了就通知 daemon（首次则建立连接）。
    fn layout(&mut self, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        self.bounds = bounds;
        if self.family.is_none() {
            let installed = window.text_system().all_font_names();
            let family = self.appearance.families.iter().find(|f| installed.iter().any(|n| n == *f)).cloned();
            eprintln!("[font] 配置 {:?} → 使用 {:?}", self.appearance.families, family);
            self.family = Some(family.unwrap_or_else(|| "Menlo".into()));
        }
        let chosen = self.font();
        let (cw, lh) = *self.cell.get_or_insert_with(|| {
            let text_system = window.text_system();
            let font_id = text_system.resolve_font(&chosen);
            let size = px(self.appearance.font_size);
            let cw = text_system.advance(font_id, size, 'm').map(|s| s.width).unwrap_or(px(7.0));
            (cw, (size * self.appearance.line_height).round())
        });
        let cols = ((bounds.size.width / cw).floor() as usize).max(2);
        let rows = ((bounds.size.height / lh).floor() as usize).max(1);
        if (cols, rows) == self.grid {
            return;
        }
        self.grid = (cols, rows);
        self.term.resize(GridSize { cols, rows });
        let size = SizeMsg {
            cols: cols as u16,
            rows: rows as u16,
            cell_w: f32::from(cw).round() as u16,
            cell_h: f32::from(lh).round() as u16,
        };
        if self.link.is_some() {
            self.send(LinkCmd::Resize(size));
            return;
        }
        let (mut events, commands) = link::spawn(self.endpoint.clone(), self.pane, size);
        self.link = Some(commands);
        cx.spawn(async move |this, cx| {
            while let Some(first) = events.next().await {
                let mut batch = vec![first];
                while let Ok(more) = events.try_recv() {
                    batch.push(more);
                }
                if this.update(cx, |this, cx| this.handle(batch, cx)).is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    fn handle(&mut self, batch: Vec<LinkEvent>, cx: &mut Context<Self>) {
        let started = Instant::now();
        let mut bytes = 0;
        for event in batch {
            match event {
                LinkEvent::Output(chunk) => {
                    bytes += chunk.len();
                    self.parser.advance(&mut self.term, &chunk);
                }
                LinkEvent::Ready => self.status = "已连接，回放中…".into(),
                LinkEvent::Live => {
                    self.live = true;
                    self.status = "实时".into();
                    if std::env::var_os("PROTO_LATENCY_TEST").is_some() {
                        self.latency_self_test(cx);
                    }
                }
                LinkEvent::Size(size) => self.status = format!("实时 · 尺寸 {}×{}", size.cols, size.rows),
                LinkEvent::Notice(message) => self.status = message,
                LinkEvent::Closed(reason) => {
                    self.status = reason;
                    self.link = None;
                }
            }
        }
        self.probe.parse += started.elapsed();
        // 回放期间程序发出的终端查询不回答，否则会以 `1;2c` 之类的文字出现在原会话里。
        let pending: Vec<TermEvent> = std::mem::take(&mut *self.events.0.lock().unwrap());
        for event in pending {
            match event {
                TermEvent::PtyWrite(text) if self.live => self.send(LinkCmd::Input(text.into_bytes())),
                TermEvent::ColorRequest(index, format) if self.live => {
                    let rgb = colors::for_query(index, self.term.colors());
                    self.send(LinkCmd::Input(format(rgb).into_bytes()));
                }
                _ => {}
            }
        }
        if bytes > 0 {
            // 解析进终端状态之后才回报，daemon 据此暂停 / 恢复读取。
            self.send(LinkCmd::Ack(bytes));
            self.probe.bytes += bytes;
            if !self.probe.pending.is_empty() && self.probe.arrived.is_none() {
                self.probe.arrived = Some(started);
            }
        }
        if self.parser.sync_timeout().pending_timeout() {
            // 同步输出（DEC 2026）没在这一批里结束：最多等 150ms 就先画出来。
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(Duration::from_millis(150)).await;
                let _ = this.update(cx, |this, cx| {
                    this.parser.stop_sync(&mut this.term);
                    cx.notify();
                });
            })
            .detach();
        }
        cx.notify();
    }

    /// 测延迟用：每 80ms 走一次和按键相同的输入路径送一个字母，共 90 次，每 30 次清一下输入行。
    fn latency_self_test(&mut self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_secs(6)).await;
            for i in 1..=90 {
                cx.background_executor().timer(Duration::from_millis(80)).await;
                if this.update(cx, |this, _| this.send_input(b"a".to_vec())).is_err() {
                    return;
                }
                if i % 30 == 0 {
                    cx.background_executor().timer(Duration::from_millis(300)).await;
                    let _ = this.update(cx, |this, _| this.send(LinkCmd::Input(vec![0x15])));
                }
            }
        })
        .detach();
    }

    fn record_frame(&mut self) {
        let now = Instant::now();
        let probe = &mut self.probe;
        if let Some(arrived) = probe.arrived.take() {
            let ms = |d: Duration| d.as_secs_f32() * 1000.0;
            for at in probe.pending.drain(..) {
                if ms(now - at) < 2000.0 {
                    probe.samples.push(ms(now - at));
                    probe.round_trip.push(ms(arrived.saturating_duration_since(at)));
                    probe.render.push(ms(now - arrived));
                }
            }
            if probe.samples.len() >= 30 {
                let n = probe.samples.len();
                let (median, p95) = summarize(&mut probe.samples);
                let (rt_median, rt_p95) = summarize(&mut probe.round_trip);
                let (render_median, render_p95) = summarize(&mut probe.render);
                eprintln!(
                    "[latency] pane %{} n={n} median={median:.1}ms p95={p95:.1}ms · 往返 中位 {rt_median:.1} p95 {rt_p95:.1} · 上屏 中位 {render_median:.1} p95 {render_p95:.1}",
                    self.pane
                );
                probe.last = Some((median, p95, n));
                probe.samples.clear();
                probe.round_trip.clear();
                probe.render.clear();
            }
        }
        probe.frames += 1;
        let start = *probe.window_start.get_or_insert(now);
        let elapsed = now - start;
        if elapsed >= Duration::from_secs(1) {
            let secs = elapsed.as_secs_f32();
            probe.throughput = format!(
                "{:.2} MB/s · {:.0} 帧/s · 解析 {:.0}% · 绘制 {:.0}%",
                probe.bytes as f32 / secs / 1_048_576.0,
                probe.frames as f32 / secs,
                probe.parse.as_secs_f32() / secs * 100.0,
                probe.paint.as_secs_f32() / secs * 100.0
            );
            if probe.bytes > 1_000_000 {
                eprintln!("[throughput] pane %{} {}", self.pane, probe.throughput);
            }
            probe.window_start = Some(now);
            probe.bytes = 0;
            probe.frames = 0;
            probe.parse = Duration::ZERO;
            probe.paint = Duration::ZERO;
        }
    }

    fn paint(&mut self, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        self.record_frame();
        let started = Instant::now();
        self.paint_grid(bounds, window, cx);
        self.probe.paint += started.elapsed();
    }

    fn paint_grid(&mut self, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut Context<Self>) {
        let Some((cw, lh)) = self.cell else { return };
        let focused = self.focus.is_focused(window);
        let font_size = px(self.appearance.font_size);
        let base_font = self.font();
        let content = self.term.renderable_content();
        let overrides = content.colors;
        let offset = content.display_offset as i32;
        let default_bg = colors::named_rgb(NamedColor::Background, overrides);
        window.paint_quad(fill(bounds, hsla(default_bg)));

        let origin = bounds.origin;
        let cell_origin = |row: i32, col: usize| point(origin.x + cw * col as f32, origin.y + lh * row as f32);

        struct Batch {
            row: i32,
            start: usize,
            cells: usize,
            text: String,
            runs: Vec<TextRun>,
            wide: bool,
        }
        let mut backgrounds: Vec<(Bounds<Pixels>, Hsla)> = Vec::new();
        let mut batches: Vec<Batch> = Vec::new();
        let rows = self.grid.1 as i32;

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
            if bg != default_bg {
                backgrounds.push((Bounds::new(cell_origin(row, col), size(cw * width, lh)), hsla(bg)));
            }
            let c = if cell.c == '\0' { ' ' } else { cell.c };
            let mut run_font = base_font.clone();
            if flags.contains(Flags::BOLD) {
                run_font.weight = FontWeight::BOLD;
            }
            if flags.contains(Flags::ITALIC) {
                run_font.style = FontStyle::Italic;
            }
            let color = if flags.contains(Flags::DIM) { hsla(fg).opacity(0.7) } else { hsla(fg) };
            let run = TextRun {
                len: c.len_utf8(),
                font: run_font,
                color,
                background_color: None,
                underline: flags
                    .intersects(Flags::ALL_UNDERLINES)
                    .then(|| UnderlineStyle { thickness: px(1.0), color: Some(color), wavy: flags.contains(Flags::UNDERCURL) }),
                strikethrough: flags
                    .contains(Flags::STRIKEOUT)
                    .then(|| StrikethroughStyle { thickness: px(1.0), color: Some(color) }),
            };
            let joins = batches
                .last()
                .is_some_and(|b| !wide && !b.wide && b.row == row && b.start + b.cells == col);
            if !joins {
                batches.push(Batch { row, start: col, cells: 0, text: String::new(), runs: Vec::new(), wide });
            }
            let batch = batches.last_mut().unwrap();
            batch.text.push(c);
            batch.cells += 1;
            match batch.runs.last_mut() {
                Some(last)
                    if last.font == run.font
                        && last.color == run.color
                        && last.underline == run.underline
                        && last.strikethrough == run.strikethrough =>
                {
                    last.len += run.len
                }
                _ => batch.runs.push(run),
            }
        }

        for (rect, color) in backgrounds {
            window.paint_quad(fill(rect, color));
        }

        let cursor = content.cursor;
        let cursor_row = cursor.point.line.0 + offset;
        let cursor_origin = cell_origin(cursor_row, cursor.point.column.0);
        let cursor_visible = content.mode.contains(TermMode::SHOW_CURSOR) && (0..rows).contains(&cursor_row);
        if cursor_visible && self.marked.is_none() {
            let cursor_color = hsla(colors::named_rgb(NamedColor::Cursor, overrides));
            let rect = Bounds::new(cursor_origin, size(cw, lh));
            window.paint_quad(fill(rect, cursor_color.opacity(if focused { 0.75 } else { 0.3 })));
        }

        for batch in batches {
            if batch.runs.iter().all(|r| r.underline.is_none() && r.strikethrough.is_none()) && batch.text.trim().is_empty() {
                continue;
            }
            let force = if batch.wide { None } else { Some(cw) };
            let line = window.text_system().shape_line(batch.text.into(), font_size, &batch.runs, force);
            let _ = line.paint(cell_origin(batch.row, batch.start), lh, TextAlign::Left, None, window, cx);
        }

        // 输入法组字中的文字画在光标处。
        if let Some(marked) = self.marked.clone() {
            let color = hsla(colors::FOREGROUND);
            let run = TextRun {
                len: marked.len(),
                font: base_font.clone(),
                color,
                background_color: None,
                underline: Some(UnderlineStyle { thickness: px(1.0), color: Some(color), wavy: false }),
                strikethrough: None,
            };
            let line = window.text_system().shape_line(marked.into(), font_size, &[run], None);
            window.paint_quad(fill(Bounds::new(cursor_origin, size(line.width, lh)), hsla(colors::BACKGROUND)));
            let _ = line.paint(cursor_origin, lh, TextAlign::Left, None, window, cx);
        }
    }

    fn on_key_down(&mut self, event: &KeyDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        // 输入法组字中：方向键、回车、退格都归输入法。
        if self.marked.is_some() {
            return;
        }
        let keystroke = &event.keystroke;
        let m = &keystroke.modifiers;
        if m.platform {
            match keystroke.key.as_str() {
                "v" => {
                    if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
                        let bracketed = self.term.mode().contains(TermMode::BRACKETED_PASTE);
                        self.send_input(keys::paste(&text, bracketed));
                    }
                    cx.stop_propagation();
                }
                "=" | "+" => self.zoom(1.0, cx),
                "-" => self.zoom(-1.0, cx),
                _ => {}
            }
            return;
        }
        let input = KeyInput { key: &keystroke.key, control: m.control, alt: m.alt, shift: m.shift };
        let app_cursor = self.term.mode().contains(TermMode::APP_CURSOR);
        if let Some(bytes) = keys::encode(&input, app_cursor) {
            self.send_input(bytes);
            cx.stop_propagation();
        }
    }

    fn zoom(&mut self, delta: f32, cx: &mut Context<Self>) {
        self.appearance.font_size = (self.appearance.font_size + delta).clamp(9.0, 28.0);
        self.cell = None;
        self.grid = (0, 0);
        cx.stop_propagation();
        cx.notify();
    }

    fn on_scroll(&mut self, event: &ScrollEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let Some((_, lh)) = self.cell else { return };
        let lines = match event.delta {
            ScrollDelta::Lines(delta) => delta.y.round() as i32,
            ScrollDelta::Pixels(delta) => {
                self.scroll_accum += delta.y / lh;
                let whole = self.scroll_accum.trunc();
                self.scroll_accum -= whole;
                whole as i32
            }
        };
        if lines == 0 {
            return;
        }
        let mode = *self.term.mode();
        if mode.intersects(TermMode::MOUSE_MODE) && mode.contains(TermMode::SGR_MOUSE) {
            let (cw, lh) = self.cell.unwrap();
            let rel = event.position - self.bounds.origin;
            let col = (rel.x / cw).floor().max(0.0) as usize + 1;
            let row = (rel.y / lh).floor().max(0.0) as usize + 1;
            let button = if lines > 0 { 64 } else { 65 };
            let one = format!("\x1b[<{button};{col};{row}M");
            self.send(LinkCmd::Input(one.repeat(lines.unsigned_abs() as usize).into_bytes()));
        } else if mode.contains(TermMode::ALT_SCREEN) {
            let arrow = if lines > 0 { "\x1bOA" } else { "\x1bOB" };
            let arrow = if mode.contains(TermMode::APP_CURSOR) { arrow.to_string() } else { arrow.replace('O', "[") };
            self.send(LinkCmd::Input(arrow.repeat(lines.unsigned_abs() as usize).into_bytes()));
        } else {
            self.term.scroll_display(Scroll::Delta(lines));
        }
        cx.notify();
    }

    fn cursor_bounds(&self) -> Option<Bounds<Pixels>> {
        let (cw, lh) = self.cell?;
        let content = self.term.renderable_content();
        let row = content.cursor.point.line.0 + content.display_offset as i32;
        let col = content.cursor.point.column.0;
        Some(Bounds::new(
            point(self.bounds.origin.x + cw * col as f32, self.bounds.origin.y + lh * row as f32),
            size(cw, lh),
        ))
    }
}

impl Focusable for TerminalView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl EntityInputHandler for TerminalView {
    fn text_for_range(
        &mut self,
        _range: Range<usize>,
        _adjusted: &mut Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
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
            self.send_input(text.as_bytes().to_vec());
        }
        cx.notify();
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        _range: Option<Range<usize>>,
        text: &str,
        _selected: Option<Range<usize>>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.marked = (!text.is_empty()).then(|| text.to_string());
        cx.notify();
    }

    fn bounds_for_range(
        &mut self,
        _range: Range<usize>,
        _element_bounds: Bounds<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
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
        let latency = match self.probe.last {
            Some((median, p95, n)) => format!("按键上屏 中位 {median:.1}ms · p95 {p95:.1}ms（{n} 次）"),
            None => "按键上屏：输入 30 次后显示".into(),
        };
        div()
            .size_full()
            .flex()
            .flex_col()
            .child(
                div()
                    .id(("terminal", self.pane as usize))
                    .flex_1()
                    .track_focus(&self.focus)
                    .on_key_down(cx.listener(Self::on_key_down))
                    .on_scroll(cx.listener(Self::on_scroll))
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| this.focus.focus(window, cx)))
                    .child(
                        canvas(
                            move |bounds, window, cx| layout_entity.update(cx, |this, cx| this.layout(bounds, window, cx)),
                            move |bounds, (), window, cx| {
                                window.handle_input(&focus, ElementInputHandler::new(bounds, paint_entity.clone()), cx);
                                paint_entity.update(cx, |this, cx| this.paint(bounds, window, cx));
                            },
                        )
                        .size_full(),
                    ),
            )
            .child(
                div()
                    .h(px(22.0))
                    .px_2()
                    .flex()
                    .flex_row()
                    .items_center()
                    .gap_4()
                    .text_xs()
                    .text_color(rgb(0x8a919e))
                    .bg(rgb(0x0e1013))
                    .child(format!("%{} · {}", self.pane, self.status))
                    .child(latency)
                    .child(self.probe.throughput.clone()),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::summarize;

    #[test]
    fn median_and_p95() {
        let mut odd = vec![3.0, 1.0, 2.0];
        assert_eq!(summarize(&mut odd), (2.0, 3.0));
        let mut many: Vec<f32> = (1..=100).map(|v| v as f32).collect();
        assert_eq!(summarize(&mut many), (50.5, 95.0));
    }
}
