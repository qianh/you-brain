//! 命令标记：记住每条命令的提示符在哪一行、输出从哪一行开始，用来跳到上一条/下一条命令、
//! 选中一条命令的输出。
//!
//! 标记写在那一行第一格的「下划线颜色」上（画的时候不用它，复制、查找也读不到），这样输出往上滚、
//! 历史写满后丢掉旧行、改窗口大小重排时，标记都跟着那一行走，不用自己记行号。

use alacritty_terminal::event::EventListener;
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::Term;
use alacritty_terminal::vte::ansi::{Color, Rgb};

/// 标记颜色的红色分量；绿色放种类，蓝色放提示符在这一行上面还占几行。
const TAG: u8 = 0xf7;
const PROMPT: u8 = 1;
/// 这一行是命令的最后一行，输出从下一行开始。
const OUTPUT: u8 = 2;

#[derive(Debug, PartialEq)]
pub struct Command {
    /// 提示符第一行。
    pub top: Line,
    /// 输出第一行；命令还没执行时为 `None`。
    pub output: Option<Line>,
}

fn read<T>(term: &Term<T>, line: Line) -> Option<(u8, u8)> {
    match term.grid()[line][Column(0)].underline_color() {
        Some(Color::Spec(Rgb { r: TAG, g, b })) => Some((g, b)),
        _ => None,
    }
}

fn write<T>(term: &mut Term<T>, line: Line, kind: u8, rows: u8) {
    term.grid_mut()[line][Column(0)].set_underline_color(Some(Color::Spec(Rgb { r: TAG, g: kind, b: rows })));
}

/// 收到 `B`（输入开始）时调用；`top` 是同一个提示符的 `A` 所在行。
pub fn mark_prompt<T: EventListener>(term: &mut Term<T>, top: Option<Line>) {
    let cursor = term.grid().cursor.point;
    // 输入从行首开始时，第一格马上会被打的字盖掉，标在上一行。
    let line = if cursor.column.0 == 0 && cursor.line > term.topmost_line() { cursor.line - 1 } else { cursor.line };
    let rows = top.map_or(0, |top| (line - top.0).0.clamp(0, u8::MAX as i32) as u8);
    write(term, line, PROMPT, rows);
}

/// 收到 `C`（开始执行）时调用：光标这时在输出的第一行。
pub fn mark_output<T: EventListener>(term: &mut Term<T>) {
    let cursor = term.grid().cursor.point;
    let line = if cursor.column.0 == 0 { cursor.line - 1 } else { cursor.line };
    if line < term.topmost_line() {
        return;
    }
    let (kind, rows) = read(term, line).unwrap_or((0, 0));
    write(term, line, kind | OUTPUT, rows);
}

/// 滚动历史和屏幕里的命令，从旧到新。
pub fn commands<T>(term: &Term<T>) -> Vec<Command> {
    let mut found: Vec<Command> = Vec::new();
    let mut line = term.topmost_line();
    while line <= term.bottommost_line() {
        if let Some((kind, rows)) = read(term, line) {
            if kind & PROMPT != 0 {
                found.push(Command { top: (line - rows as i32).max(term.topmost_line()), output: None });
            }
            if kind & OUTPUT != 0 {
                match found.last_mut() {
                    Some(command) if command.output.is_none() => command.output = Some(line + 1),
                    _ => found.push(Command { top: line, output: Some(line + 1) }),
                }
            }
        }
        line += 1;
    }
    found
}

fn blank<T>(term: &Term<T>, line: Line) -> bool {
    (0..term.columns()).all(|column| matches!(term.grid()[line][Column(column)].c, ' ' | '\0' | '\t'))
}

/// 第 `index` 条命令的输出占哪几行（含两端）；没有输出时为 `None`。
pub fn output_lines<T>(term: &Term<T>, commands: &[Command], index: usize) -> Option<(Line, Line)> {
    let start = commands.get(index)?.output?;
    let cursor = term.grid().cursor.point;
    let mut end = match commands.get(index + 1) {
        Some(next) => next.top - 1,
        // 最后一条还在跑：到光标为止。
        None if cursor.column.0 == 0 => cursor.line - 1,
        None => cursor.line,
    };
    end = end.min(term.bottommost_line());
    while end >= start && blank(term, end) {
        end -= 1;
    }
    (end >= start).then_some((start, end))
}

/// 往前（`delta < 0`）或往后跳一条命令时应该翻到的位置（往上翻了几行）。
/// `None` 表示没有更早的命令；往后没有了就回到底部。
pub fn jump_offset(commands: &[Command], offset: usize, delta: i32) -> Option<usize> {
    let view_top = Line(-(offset as i32));
    let target = if delta < 0 {
        commands.iter().rev().find(|command| command.top < view_top)?.top
    } else {
        match commands.iter().find(|command| command.top > view_top) {
            Some(command) => command.top,
            None => return Some(0),
        }
    };
    Some((-target.0).max(0) as usize)
}

/// ⇧⌘A 选哪条：停在底部时选最近一条有输出的，翻上去时选屏幕里第一条有输出的。
pub fn output_to_select<T>(term: &Term<T>, commands: &[Command], offset: usize) -> Option<(Line, Line)> {
    let lines = |index| output_lines(term, commands, index);
    if offset == 0 {
        return (0..commands.len()).rev().find_map(lines);
    }
    let view_top = Line(-(offset as i32));
    (0..commands.len()).filter(|&index| commands[index].top >= view_top).find_map(lines)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::terminal::engine::Engine;

    fn run(engine: &mut Engine, command: &str, output: &str) {
        engine.advance(format!("\x1b]133;A\x07$ \x1b]133;B\x07{command}\r\n\x1b]133;C;x\x07{output}\x1b]133;D;0\x07").as_bytes());
    }

    fn text(engine: &Engine, lines: (Line, Line)) -> String {
        let end = alacritty_terminal::index::Point::new(lines.1, engine.term.last_column());
        engine.term.bounds_to_string(alacritty_terminal::index::Point::new(lines.0, Column(0)), end).trim_end().to_string()
    }

    #[test]
    fn finds_commands_and_their_output_after_scrolling() {
        let mut engine = Engine::new(20, 4);
        run(&mut engine, "one", "a\r\nb\r\n");
        run(&mut engine, "true", "");
        run(&mut engine, "two", "c\r\nd\r\ne\r\nf\r\n");
        engine.advance(b"\x1b]133;A\x07$ \x1b]133;B\x07");
        let found = commands(&engine.term);
        assert_eq!(found.len(), 4);
        assert_eq!(text(&engine, output_lines(&engine.term, &found, 0).unwrap()), "a\nb");
        // 没有输出的命令、还没执行的提示符都选不出东西。
        assert!(output_lines(&engine.term, &found, 1).is_none());
        assert!(output_lines(&engine.term, &found, 3).is_none());
        assert_eq!(text(&engine, output_to_select(&engine.term, &found, 0).unwrap()), "c\nd\ne\nf");
        // 重排（改窗口大小）后标记还在原来那条命令上。
        engine.resize(10, 6);
        let found = commands(&engine.term);
        assert_eq!(text(&engine, output_lines(&engine.term, &found, 0).unwrap()), "a\nb");
    }

    #[test]
    fn jumps_between_commands() {
        let mut engine = Engine::new(20, 3);
        for name in ["one", "two", "three"] {
            run(&mut engine, name, "x\r\ny\r\nz\r\n");
        }
        engine.advance(b"\x1b]133;A\x07$ \x1b]133;B\x07");
        let found = commands(&engine.term);
        let first = jump_offset(&found, 0, -1).unwrap();
        let second = jump_offset(&found, first, -1).unwrap();
        let third = jump_offset(&found, second, -1).unwrap();
        assert!(first < second && second < third);
        assert_eq!(third, engine.term.grid().history_size());
        assert_eq!(jump_offset(&found, third, -1), None);
        assert_eq!(jump_offset(&found, third, 1), Some(second));
        assert_eq!(jump_offset(&found, first, 1), Some(0));
        // 翻上去时 ⇧⌘A 选屏幕里那条。
        assert_eq!(text(&engine, output_to_select(&engine.term, &found, third).unwrap()), "x\ny\nz");
    }

    #[test]
    fn handles_two_line_prompts_and_multiline_commands() {
        let mut engine = Engine::new(20, 8);
        engine.advance(b"\x1b]133;A\x07~/dir\r\n> \x1b]133;B\x07echo 'a\r\nquote> b'\r\n\x1b]133;C;x\x07a\r\nb\r\n\x1b]133;D;0\x07");
        let found = commands(&engine.term);
        assert_eq!(found, vec![Command { top: Line(0), output: Some(Line(3)) }]);
        assert_eq!(text(&engine, output_lines(&engine.term, &found, 0).unwrap()), "a\nb");
        // 提示符以换行结束、输入从行首开始：打字盖掉那一行也不丢标记。
        let mut engine = Engine::new(20, 8);
        engine.advance(b"\x1b]133;A\x07dir\r\n\x1b]133;B\x07ls\r\n\x1b]133;C;x\x07f\r\n\x1b]133;D;0\x07");
        assert_eq!(commands(&engine.term), vec![Command { top: Line(0), output: Some(Line(2)) }]);
    }

    #[test]
    fn marks_do_not_leak_into_copied_text() {
        let mut engine = Engine::new(20, 4);
        run(&mut engine, "one", "a\r\n");
        assert_eq!(text(&engine, (Line(0), Line(1))), "$ one\na");
    }
}
