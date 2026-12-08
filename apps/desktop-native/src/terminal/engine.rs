//! 终端状态机：封装 `alacritty_terminal`（以后换 libghostty 只动这里）。
//!
//! 回放期间不回答终端查询：连上会话时 daemon 先发历史，里面有程序当初发出的查询（DA、光标位置、
//! DECRQM、XTVERSION、kitty 键盘协议、DECRQSS、OSC 4/10/11/12 颜色……）。那时程序早已不在等，
//! 应答进到原会话会被 shell 当作输入显示成 `1;2c` 之类。收到 daemon 的 `live` 之后照常回答
//! （网页 `deck-terminal-replies.ts`）。alacritty 把所有应答都发成事件，所以统一在这里扣下。

use std::sync::{Arc, Mutex};

use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::term::{Config, Osc52, Term};
use alacritty_terminal::vte::ansi::{Processor, StdSyncHandler, Timeout as _};

use super::colors;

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

pub struct Engine {
    pub term: Term<Listener>,
    events: Listener,
    parser: Processor<StdSyncHandler>,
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
        Self { term, events, parser: Processor::new() }
    }

    pub fn advance(&mut self, bytes: &[u8]) {
        self.parser.advance(&mut self.term, bytes);
    }

    pub fn resize(&mut self, cols: usize, rows: usize) {
        self.term.resize(GridSize { cols: cols.max(2), rows: rows.max(1) });
    }

    /// 同步输出（DEC 2026）还没结束。
    pub fn sync_pending(&mut self) -> bool {
        self.parser.sync_timeout().pending_timeout()
    }

    /// 同步输出等太久：先把攒着的画出来。
    pub fn stop_sync(&mut self) {
        self.parser.stop_sync(&mut self.term);
    }

    /// 取出这段时间终端要回给程序的应答；`live` 之前的一律丢掉。
    pub fn take_replies(&mut self, live: bool) -> Vec<Vec<u8>> {
        let pending: Vec<Event> = self.events.0.lock().map(|mut events| std::mem::take(&mut *events)).unwrap_or_default();
        if !live {
            return Vec::new();
        }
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
    fn osc52_does_not_touch_the_clipboard() {
        let mut engine = Engine::new(80, 24);
        engine.advance(b"\x1b]52;c;aGVsbG8=\x07");
        assert!(engine.take_replies(true).is_empty());
    }
}
