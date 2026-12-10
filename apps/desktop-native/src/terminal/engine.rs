//! 终端状态机：封装 `alacritty_terminal`（以后换 libghostty 只动这里）。
//!
//! 回放期间不回答终端查询：连上会话时 daemon 先发历史，里面有程序当初发出的查询（DA、光标位置、
//! DECRQM、XTVERSION、kitty 键盘协议、DECRQSS、OSC 4/10/11/12 颜色……）。那时程序早已不在等，
//! 应答进到原会话会被 shell 当作输入显示成 `1;2c` 之类。收到 daemon 的 `live` 之后照常回答
//! （网页 `deck-terminal-replies.ts`）。alacritty 把所有应答都发成事件，所以统一在这里扣下。

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line, Point};
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::term::{Config, Osc52, Term, TermMode};
use alacritty_terminal::vte::ansi::{Color, NamedColor, Processor, StdSyncHandler, Timeout as _};

use super::colors;
use super::marks;
use super::reflow;
use super::shell::{Mark, Scanner};

#[derive(Clone, Default)]
pub struct Listener(Arc<Mutex<Vec<Event>>>);

impl EventListener for Listener {
    fn send_event(&self, event: Event) {
        if let Ok(mut events) = self.0.lock() {
            events.push(event);
        }
    }
}

pub struct GridSize {
    pub cols: usize,
    pub rows: usize,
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

/// 滚动缓冲行数（同网页 xterm 的 `scrollback`）。
pub const SCROLLBACK: usize = 10_000;

/// 从 shell 集成标记推出来的命令行状态。
#[derive(Default)]
pub struct ShellState {
    /// 收到过 OSC 133。没有就不给提示和菜单（tty7 也是这样）。
    pub integrated: bool,
    /// 输入从哪一格开始：`B` 之后、`C` 之前才有。行号算上滚动历史，输出往上滚时不变。
    input_start: Option<(i64, usize)>,
    pub cwd: Option<String>,
    pub vi_mode: bool,
    running: Option<(Option<String>, Instant)>,
    /// 最近一个 `A` 所在行（算上滚动历史），紧接着的 `B` 用它算提示符占几行。
    prompt_top: Option<i64>,
    /// 新执行的命令（记进历史）和结束的命令（发通知），由界面取走。
    pub executed: Vec<String>,
    pub finished: Vec<Finished>,
}

pub struct Finished {
    pub command: Option<String>,
    pub code: Option<i32>,
    pub elapsed: Duration,
}

/// 命令行上已经输入的内容，按光标切成前后两段；`cursor` 是光标所在格（屏幕坐标）。
#[derive(Debug, PartialEq)]
pub struct PromptInput {
    pub before: String,
    pub after: String,
    pub cursor: Point,
}

pub struct Engine {
    pub term: Term<Listener>,
    events: Listener,
    parser: Processor<StdSyncHandler>,
    scanner: Scanner,
    pub shell: ShellState,
    bell: bool,
}

impl Engine {
    pub fn new(cols: usize, rows: usize) -> Self {
        let events = Listener::default();
        let config = Config {
            scrolling_history: SCROLLBACK,
            // xterm.js 不处理 OSC 52（要另装扩展），这里也不让程序改剪贴板。
            osc52: Osc52::Disabled,
            ..Config::default()
        };
        let term = Term::new(config, &GridSize { cols: cols.max(2), rows: rows.max(1) }, events.clone());
        Self { term, events, parser: Processor::new(), scanner: Scanner::default(), shell: ShellState::default(), bell: false }
    }

    /// 在每个 shell 标记处切开喂给 alacritty，这样记下的是标记那一刻的光标位置。
    pub fn advance(&mut self, bytes: &[u8]) {
        let mut start = 0;
        for (end, mark) in self.scanner.scan(bytes) {
            self.parser.advance(&mut self.term, &bytes[start..end]);
            start = end;
            self.apply(mark);
        }
        self.parser.advance(&mut self.term, &bytes[start..]);
    }

    fn apply(&mut self, mark: Mark) {
        let shell = &mut self.shell;
        match mark {
            Mark::PromptStart => {
                shell.integrated = true;
                shell.input_start = None;
                let grid = self.term.grid();
                shell.prompt_top = Some(grid.cursor.point.line.0 as i64 + grid.history_size() as i64);
            }
            Mark::InputStart => {
                shell.integrated = true;
                let cursor = self.term.grid().cursor.point;
                let history = self.term.grid().history_size() as i64;
                shell.input_start = Some((cursor.line.0 as i64 + history, cursor.column.0));
                let top = shell.prompt_top.take().map(|top| Line((top - history) as i32));
                marks::mark_prompt(&mut self.term, top);
            }
            Mark::Command(command) => {
                marks::mark_output(&mut self.term);
                shell.integrated = true;
                shell.input_start = None;
                if let Some(command) = command.as_ref().filter(|command| !command.trim().is_empty()) {
                    shell.executed.push(command.clone());
                }
                shell.running = Some((command, Instant::now()));
            }
            Mark::Finished(code) => {
                shell.input_start = None;
                if let Some((command, started)) = shell.running.take() {
                    shell.finished.push(Finished { command, code, elapsed: started.elapsed() });
                }
            }
            Mark::ViMode(vi) => shell.vi_mode = vi,
            Mark::Cwd(path) => shell.cwd = Some(path),
        }
    }

    /// 光标停在命令行上时，读出已经输入的内容。备用屏幕（全屏程序）、输入起点已经滚出历史、
    /// 光标不在输入范围里（如多行续行）时返回 `None`。
    pub fn prompt_input(&self) -> Option<PromptInput> {
        let (absolute, start_column) = self.shell.input_start?;
        if self.term.mode().contains(TermMode::ALT_SCREEN) {
            return None;
        }
        let grid = self.term.grid();
        let line = absolute - grid.history_size() as i64;
        if line < grid.topmost_line().0 as i64 || line > grid.bottommost_line().0 as i64 {
            return None;
        }
        let cursor = grid.cursor.point;
        let columns = grid.columns();
        let mut text = String::new();
        let mut split = None;
        let mut row = Line(line as i32);
        let mut column = start_column.min(columns);
        loop {
            for index in column..columns {
                let point = Point::new(row, Column(index));
                if point == cursor {
                    split = Some(text.len());
                }
                let cell = &grid[point];
                if cell.flags.intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER) {
                    continue;
                }
                text.push(cell.c);
                if let Some(extra) = cell.zerowidth() {
                    text.extend(extra);
                }
            }
            let wrapped = grid[row][Column(columns - 1)].flags.contains(Flags::WRAPLINE);
            if !wrapped || row >= grid.bottommost_line() {
                break;
            }
            row += 1;
            column = 0;
        }
        // 光标在最后一行的末尾之后（停在行尾时可能出现）算在结尾；在别处说明不是这条输入。
        let split = split.or_else(|| (cursor.line == row && cursor.column.0 >= columns).then_some(text.len()))?;
        let before = text[..split].to_string();
        let after = text[split..].trim_end().to_string();
        Some(PromptInput { before, after, cursor })
    }

    pub fn resize(&mut self, cols: usize, rows: usize) {
        self.term.resize(GridSize { cols: cols.max(2), rows: rows.max(1) });
    }

    /// 会话比 `cols`×`rows` 的窗口大时，按窗口重排后的画面（`offset` 是从底部往上翻的行数）。
    pub fn reflow(&self, cols: usize, rows: usize, offset: usize) -> reflow::Frame {
        reflow::frame(&self.reflow_content(cols, rows), rows, offset, |line| self.source_row(line))
    }

    /// 重排画面里，要让第 `line` 行出现在最上面得往上翻几行。
    pub fn reflow_offset_showing(&self, cols: usize, rows: usize, line: i32) -> usize {
        reflow::offset_showing(&self.reflow_content(cols, rows), rows, line, |line| self.source_row(line))
    }

    fn reflow_content(&self, cols: usize, rows: usize) -> reflow::Content {
        let cursor = self.term.grid().cursor.point;
        let mut bottom = self.term.bottommost_line().0;
        // 会话比窗口高时，光标下面的空行不占位置。
        if self.term.screen_lines() > rows {
            while bottom > cursor.line.0 && self.source_row(bottom).len == 0 {
                bottom -= 1;
            }
        }
        reflow::Content { top: self.term.topmost_line().0, bottom, width: cols, cursor: Some((cursor.line.0, cursor.column.0)) }
    }

    fn source_row(&self, line: i32) -> reflow::SourceRow {
        let columns = self.term.columns();
        let row = &self.term.grid()[Line(line)];
        let mut cells = Vec::with_capacity(columns);
        let mut len = 0;
        for column in 0..columns {
            let cell = &row[Column(column)];
            // 宽字符放不下时留在行尾的占位格，接行时不算内容。
            if cell.flags.contains(Flags::LEADING_WIDE_CHAR_SPACER) {
                break;
            }
            let c = match cell.c {
                _ if cell.flags.contains(Flags::WIDE_CHAR_SPACER) => '\0',
                '\0' | '\t' => ' ',
                other => other,
            };
            cells.push(c);
            // 行尾空白不算内容；带底色的空白（高亮条）要留着。
            if c != ' ' || cell.flags.contains(Flags::INVERSE) || cell.bg != Color::Named(NamedColor::Background) {
                len = column + 1;
            }
        }
        reflow::SourceRow { cells, len, wrapped: row[Column(columns - 1)].flags.contains(Flags::WRAPLINE) }
    }

    /// 同步输出（DEC 2026）还没结束。
    pub fn sync_pending(&mut self) -> bool {
        self.parser.sync_timeout().pending_timeout()
    }

    /// 同步输出等太久：先把攒着的画出来。
    pub fn stop_sync(&mut self) {
        self.parser.stop_sync(&mut self.term);
    }

    /// 回放结束：回放里攒下的应答、铃声、执行过和结束的命令都不算数。
    pub fn end_replay(&mut self) {
        self.take_replies(false);
        self.shell.executed.clear();
        self.shell.finished.clear();
    }

    /// 上次取过之后响过铃（回放里的不算）。
    pub fn take_bell(&mut self) -> bool {
        std::mem::take(&mut self.bell)
    }

    /// 取出这段时间终端要回给程序的应答；`live` 之前的一律丢掉。
    pub fn take_replies(&mut self, live: bool) -> Vec<Vec<u8>> {
        let pending: Vec<Event> = self.events.0.lock().map(|mut events| std::mem::take(&mut *events)).unwrap_or_default();
        if !live {
            return Vec::new();
        }
        self.bell |= pending.iter().any(|event| matches!(event, Event::Bell));
        pending
            .into_iter()
            .filter_map(|event| match event {
                Event::PtyWrite(text) => Some(text.into_bytes()),
                Event::ColorRequest(index, format) => Some(format(colors::for_query(index, self.term.colors())).into_bytes()),
                _ => None,
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_queries_are_not_answered() {
        let mut engine = Engine::new(80, 24);
        // DA1、光标位置、背景色查询。
        engine.advance(b"\x1b[c\x1b[6n\x1b]11;?\x07");
        assert!(engine.take_replies(false).is_empty());
        // 回放时攒下的也不能在 live 之后补答。
        assert!(engine.take_replies(true).is_empty());
    }

    #[test]
    fn live_queries_are_answered() {
        let mut engine = Engine::new(80, 24);
        engine.advance(b"ab\x1b[6n");
        let replies = engine.take_replies(true);
        assert_eq!(replies, vec![b"\x1b[1;3R".to_vec()]);
        engine.advance(b"\x1b]11;?\x07");
        let color = String::from_utf8(engine.take_replies(true).remove(0)).unwrap();
        assert!(color.starts_with("\x1b]11;rgb:1010/1010/1414"), "{color:?}");
    }

    #[test]
    fn tracks_prompt_input_and_commands() {
        let mut engine = Engine::new(20, 5);
        assert!(engine.prompt_input().is_none());
        engine.advance(b"\x1b]133;A\x07~ % \x1b]133;B\x07git st");
        assert!(engine.shell.integrated);
        let input = engine.prompt_input().unwrap();
        assert_eq!((input.before.as_str(), input.after.as_str()), ("git st", ""));
        assert_eq!(input.cursor, Point::new(Line(0), Column(10)));
        // 光标往左移两格。
        engine.advance(b"\x08\x08");
        let input = engine.prompt_input().unwrap();
        assert_eq!((input.before.as_str(), input.after.as_str()), ("git ", "st"));
        // 回车执行：不再是命令行；命令记下来，结束时带退出码和耗时。
        engine.advance(b"\r\n\x1b]133;C;git st\x07out\r\n\x1b]133;D;1\x07");
        assert!(engine.prompt_input().is_none());
        assert_eq!(engine.shell.executed, vec!["git st".to_string()]);
        let finished = engine.shell.finished.pop().unwrap();
        assert_eq!((finished.command.as_deref(), finished.code), (Some("git st"), Some(1)));
    }

    #[test]
    fn prompt_input_follows_wrapping_and_scrolling() {
        let mut engine = Engine::new(10, 3);
        engine.advance(b"\x1b]133;A\x07$ \x1b]133;B\x07echo 0123456789");
        let input = engine.prompt_input().unwrap();
        assert_eq!(input.before, "echo 0123456789");
        // 多出几行输出把提示符顶上去（进了滚动历史）也还能读到。
        engine.advance(b"\x1b]133;C;x\x07\r\n1\r\n2\r\n3\r\n\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]133;B\x07ls");
        assert_eq!(engine.prompt_input().unwrap().before, "ls");
        // 宽字符只算一个字。
        engine.advance("\x1b]133;C;x\x07\r\n\x1b]133;A\x07$ \x1b]133;B\x07中文".as_bytes());
        assert_eq!(engine.prompt_input().unwrap().before, "中文");
        // 全屏程序里没有命令行。
        engine.advance(b"\x1b[?1049h");
        assert!(engine.prompt_input().is_none());
    }

    #[test]
    fn replay_in_the_same_batch_as_live_is_dropped() {
        let mut engine = Engine::new(80, 24);
        engine.advance(b"\x07\x1b[c\x1b]133;C;old\x07\x1b]133;D;0\x07");
        engine.end_replay();
        assert!(engine.take_replies(true).is_empty());
        assert!(!engine.take_bell() && engine.shell.executed.is_empty() && engine.shell.finished.is_empty());
    }

    #[test]
    fn bell_rings_only_when_live() {
        let mut engine = Engine::new(80, 24);
        engine.advance(b"\x07");
        engine.take_replies(false);
        assert!(!engine.take_bell());
        engine.advance(b"\x07");
        engine.take_replies(true);
        assert!(engine.take_bell() && !engine.take_bell());
        // 结束 OSC 的 BEL 不是铃声。
        engine.advance(b"\x1b]0;title\x07");
        engine.take_replies(true);
        assert!(!engine.take_bell());
    }

    #[test]
    fn double_click_selects_paths_and_bracket_pairs() {
        use alacritty_terminal::index::Side;
        use alacritty_terminal::selection::{Selection, SelectionType};
        let mut engine = Engine::new(60, 3);
        engine.advance(b"see ~/a-b/src/main.rs:12 (x [y] z) end");
        let mut pick = |column: usize| {
            engine.term.selection = Some(Selection::new(SelectionType::Semantic, Point::new(Line(0), Column(column)), Side::Left));
            engine.term.selection_to_string().unwrap()
        };
        assert_eq!(pick(8), "~/a-b/src/main.rs");
        assert_eq!(pick(25), "(x [y] z)");
        assert_eq!(pick(28), "[y]");
    }

    /// 重排画面上每一行的文字。
    fn shown(engine: &Engine, frame: &reflow::Frame) -> Vec<String> {
        frame
            .rows
            .iter()
            .map(|line| {
                let mut out = String::new();
                for segment in &line.segments {
                    while out.chars().count() < segment.display {
                        out.push(' ');
                    }
                    for column in segment.start..segment.end {
                        let cell = &engine.term.grid()[Line(segment.row)][Column(column)];
                        if !cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
                            out.push(cell.c);
                        }
                    }
                }
                out.trim_end().to_string()
            })
            .collect()
    }

    #[test]
    fn a_wide_session_reflows_into_a_narrow_window() {
        let mut engine = Engine::new(100, 30);
        engine.advance(format!("{}\r\n", "─".repeat(100)).as_bytes());
        engine.advance(b"the quick brown fox jumps over the lazy dog\r\n> ");
        let frame = engine.reflow(20, 10, 0);
        assert_eq!(shown(&engine, &frame), ["─".repeat(20).as_str(), "the quick brown fox", "jumps over the lazy", "dog", ">"]);
        assert_eq!(frame.locate(2, 2), Some((4, 2)));
        // 窗口只有两行高时停在最底下，往上翻能看到前面的。
        assert_eq!(shown(&engine, &engine.reflow(20, 2, 0)), ["dog", ">"]);
        let offset = engine.reflow_offset_showing(20, 2, 0);
        assert_eq!(shown(&engine, &engine.reflow(20, 2, offset))[0], "─".repeat(20));
    }

    #[test]
    fn osc52_does_not_touch_the_clipboard() {
        let mut engine = Engine::new(80, 24);
        engine.advance(b"\x1b]52;c;aGVsbG8=\x07");
        assert!(engine.take_replies(true).is_empty());
    }
}
