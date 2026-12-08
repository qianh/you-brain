//! 命令行辅助的状态和纯逻辑：Ctrl+R 历史菜单、Tab 补全菜单、⌘F 查找、灰字建议的换行排布、
//! 命令完成通知的文字。界面在 `view.rs`。

use std::ops::Range;
use std::time::Duration;

use alacritty_terminal::term::search::Match;

use super::complete::Candidate;
use crate::topbar::Language;

/// 菜单最多同时显示这么多行，多的滚动。
pub const MENU_ROWS: usize = 10;
/// Ctrl+R 最多列这么多条。
pub const HISTORY_LIMIT: usize = 200;
/// ⌘F 最多记这么多个匹配。
pub const FIND_LIMIT: usize = 5000;

pub enum MenuKind {
    /// Ctrl+R：在菜单里输入关键字筛选历史。
    History { query: String },
    /// Tab：`typed` 是当前这个词已经敲在命令行上的内容（原样）。
    Complete { typed: String },
}

pub struct MenuItem {
    pub text: String,
    pub detail: Option<String>,
    pub candidate: Option<Candidate>,
}

pub struct Menu {
    pub kind: MenuKind,
    pub items: Vec<MenuItem>,
    pub selected: usize,
    /// 打开菜单时光标所在的视口行和列，菜单贴着它放。
    pub anchor: (usize, usize),
}

impl Menu {
    pub fn step(&mut self, delta: isize) {
        let len = self.items.len() as isize;
        if len > 0 {
            self.selected = (self.selected as isize + delta).rem_euclid(len) as usize;
        }
    }

    /// 让选中项可见的那一段。
    pub fn window(&self) -> Range<usize> {
        visible_window(self.selected, self.items.len(), MENU_ROWS)
    }
}

pub fn visible_window(selected: usize, len: usize, rows: usize) -> Range<usize> {
    if len <= rows {
        return 0..len;
    }
    let start = selected.saturating_sub(rows / 2).min(len - rows);
    start..start + rows
}

#[derive(Default)]
pub struct Find {
    pub query: String,
    pub matches: Vec<Match>,
    pub current: Option<usize>,
    /// 查询或终端内容变了，要重新找。
    pub dirty: bool,
}

/// 把命令行换成 `text`：先把光标移到行尾，再逐字退格删光，然后输入（不执行）。
/// 用方向键和退格而不是 Ctrl+E/Ctrl+U，vi 插入模式和 bash 也一样能用。
pub fn replace_line(before: &str, after: &str, text: &str, right_arrow: &[u8]) -> Vec<u8> {
    let mut bytes = right_arrow.repeat(after.chars().count());
    bytes.extend(std::iter::repeat_n(0x7f, before.chars().count() + after.chars().count()));
    bytes.extend(text.as_bytes());
    bytes
}

/// `⌥→` 接受灰字的下一个词：前导空白加一个词。
pub fn next_word(suffix: &str) -> &str {
    let start = suffix.len() - suffix.trim_start().len();
    let end = suffix[start..].find(char::is_whitespace).map_or(suffix.len(), |index| start + index);
    &suffix[..end]
}

/// ⌘F 按字面找：把正则的特殊字符转义。
pub fn regex_literal(query: &str) -> String {
    let mut out = String::with_capacity(query.len());
    for c in query.chars() {
        if "\\.+*?()|[]{}^$#&-~".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// 终端格子宽度的近似：中日韩文字、全角符号、表情占两格。
pub fn char_width(c: char) -> usize {
    let code = c as u32;
    let wide = matches!(code,
        0x1100..=0x115F | 0x2E80..=0x303E | 0x3041..=0x33FF | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xA000..=0xA4CF
        | 0xAC00..=0xD7A3 | 0xF900..=0xFAFF | 0xFE30..=0xFE4F | 0xFF00..=0xFF60 | 0xFFE0..=0xFFE6
        | 0x1F300..=0x1F64F | 0x1F900..=0x1F9FF | 0x20000..=0x3FFFD);
    if wide { 2 } else { 1 }
}

/// 灰字从光标处开始画，一行放不下接到下一行：返回（相对光标的行偏移，起始列，这一行的文字）。
pub fn ghost_rows(suffix: &str, start_col: usize, cols: usize) -> Vec<(usize, usize, String)> {
    let mut rows = Vec::new();
    let (mut row, mut col, mut text) = (0, start_col, String::new());
    let mut row_start = start_col;
    for c in suffix.chars() {
        let width = char_width(c);
        if col + width > cols {
            if !text.is_empty() {
                rows.push((row, row_start, std::mem::take(&mut text)));
            }
            row += 1;
            col = 0;
            row_start = 0;
        }
        text.push(c);
        col += width;
    }
    if !text.is_empty() {
        rows.push((row, row_start, text));
    }
    rows
}

/// 命令完成通知的标题和正文。
pub fn finished_text(command: Option<&str>, code: Option<i32>, elapsed: Duration, language: Language) -> (String, String) {
    let title: String = match command.map(str::trim).filter(|c| !c.is_empty()) {
        Some(command) if command.chars().count() > 60 => format!("{}…", command.chars().take(60).collect::<String>()),
        Some(command) => command.to_string(),
        None => match language {
            Language::Zh => "命令".into(),
            Language::En => "Command".into(),
        },
    };
    let secs = elapsed.as_secs();
    let took = match (language, secs) {
        (Language::Zh, s) if s >= 60 => format!("{} 分 {} 秒", s / 60, s % 60),
        (Language::Zh, s) => format!("{s} 秒"),
        (Language::En, s) if s >= 60 => format!("{}m {}s", s / 60, s % 60),
        (Language::En, s) => format!("{s}s"),
    };
    let body = match (language, code) {
        (Language::Zh, Some(0) | None) => format!("已完成，用时 {took}"),
        (Language::Zh, Some(code)) => format!("失败（退出码 {code}），用时 {took}"),
        (Language::En, Some(0) | None) => format!("Finished in {took}"),
        (Language::En, Some(code)) => format!("Failed (exit {code}) after {took}"),
    };
    (title, body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn menu_steps_wrap_and_window_follows() {
        let item = |text: &str| MenuItem { text: text.into(), detail: None, candidate: None };
        let mut menu = Menu { kind: MenuKind::History { query: String::new() }, items: vec![item("a"), item("b"), item("c")], selected: 0, anchor: (0, 0) };
        menu.step(-1);
        assert_eq!(menu.items[menu.selected].text, "c");
        menu.step(1);
        assert_eq!(menu.selected, 0);
        assert_eq!(visible_window(0, 3, 10), 0..3);
        assert_eq!(visible_window(15, 30, 10), 10..20);
        assert_eq!(visible_window(29, 30, 10), 20..30);
    }

    #[test]
    fn replaces_line_and_splits_words() {
        assert_eq!(replace_line("gi", "t", "ls", b"\x1b[C"), [b"\x1b[C".as_slice(), b"\x7f\x7f\x7f", b"ls"].concat());
        assert_eq!(replace_line("中文", "", "x", b"\x1b[C"), b"\x7f\x7fx");
        assert_eq!(next_word("tus --short"), "tus");
        assert_eq!(next_word(" --short x"), " --short");
        assert_eq!(next_word("end"), "end");
    }

    #[test]
    fn find_is_literal() {
        assert_eq!(regex_literal("a.b*(c)"), "a\\.b\\*\\(c\\)");
        assert_eq!(regex_literal("中文 x"), "中文 x");
    }

    #[test]
    fn ghost_wraps_at_the_edge() {
        assert_eq!(ghost_rows("abcdef", 7, 10), vec![(0, 7, "abc".into()), (1, 0, "def".into())]);
        assert_eq!(ghost_rows("中文", 9, 10), vec![(1, 0, "中文".into())]);
        assert_eq!(ghost_rows("", 0, 10), vec![]);
    }

    #[test]
    fn notification_text() {
        let (title, body) = finished_text(Some("cargo build"), Some(0), Duration::from_secs(75), Language::Zh);
        assert_eq!((title.as_str(), body.as_str()), ("cargo build", "已完成，用时 1 分 15 秒"));
        let (_, body) = finished_text(Some("make"), Some(2), Duration::from_secs(12), Language::En);
        assert_eq!(body, "Failed (exit 2) after 12s");
        assert!(finished_text(Some(&"x".repeat(80)), None, Duration::ZERO, Language::Zh).0.ends_with('…'));
    }
}
