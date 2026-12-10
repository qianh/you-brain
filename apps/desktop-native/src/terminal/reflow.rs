//! 把按别的宽度排好的终端画面，按本窗口宽度重新换行。终端仍按原宽度解析（光标定位不会乱），
//! 这里只决定"屏幕上第几行画源内容的哪一段"。规则和安卓 `TerminalReflow.kt` 一致。

/// 连续这么多个空格或横线才算可以压缩的填充。
const MIN_RUN: usize = 4;

/// 终端里的一行：每列一个字符（双宽字符的右半列记 `\0`）；`len` 是去掉行尾空白后的列数。
pub struct SourceRow {
    pub cells: Vec<char>,
    pub len: usize,
    pub wrapped: bool,
}

/// 源行 `row` 的 `start..end` 这一段，画在重排后那一行的第 `display` 列。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Segment {
    pub row: i32,
    pub start: usize,
    pub end: usize,
    pub display: usize,
}

/// 屏幕上的一行。`row` 是它开头所在的源行（空行没有段，靠它定位）。
#[derive(Debug)]
pub struct DisplayLine {
    pub row: i32,
    pub segments: Vec<Segment>,
}

/// 要画的画面：`rows` 从上到下；`offset`、`max_offset` 是离底部的行数。
pub struct Frame {
    pub rows: Vec<DisplayLine>,
    pub offset: usize,
    pub max_offset: usize,
}

impl Frame {
    /// 终端里这一格画在屏幕的第几行第几列。
    pub fn locate(&self, row: i32, col: usize) -> Option<(usize, usize)> {
        self.rows.iter().enumerate().find_map(|(screen_row, line)| {
            let hit = line.segments.iter().find(|s| s.row == row && col >= s.start && col < s.end)?;
            Some((screen_row, hit.display + col - hit.start))
        })
    }

    /// 屏幕上的格子对应终端里哪一行哪一列。点在文字右边时列号会超出这段，由调用方截到行宽内。
    pub fn source(&self, screen_row: usize, screen_col: usize) -> Option<(i32, usize)> {
        let line = self.rows.get(screen_row).or_else(|| self.rows.last())?;
        let segment = line.segments.iter().rev().find(|s| s.display <= screen_col).or_else(|| line.segments.first());
        Some(match segment {
            Some(s) => (s.row, s.start + screen_col.saturating_sub(s.display)),
            None => (line.row, screen_col),
        })
    }
}

#[derive(Clone, Copy)]
struct Piece {
    row: i32,
    col: usize,
    c: char,
    width: usize,
    cursor: bool,
}

fn is_rule(c: char) -> bool {
    matches!(c, '─' | '━' | '┄' | '┅' | '┈' | '┉' | '╌' | '╍' | '═')
}

fn total(pieces: &[Piece]) -> usize {
    pieces.iter().map(|piece| piece.width).sum()
}

/// 排一条逻辑行（终端自己软换行连起来的若干源行）。`rows[i]` 的行号是 `first_row + i`。
/// 放不下时先压缩填充（分隔线、框线里的留白），还放不下才换行。
pub fn layout_logical_line(rows: &[SourceRow], first_row: i32, width: usize, cursor: Option<(i32, usize)>) -> Vec<DisplayLine> {
    let mut pieces = Vec::new();
    for (index, source) in rows.iter().enumerate() {
        let row = first_row + index as i32;
        let mut end = if source.wrapped && index + 1 < rows.len() { source.cells.len() } else { source.len };
        if let Some((_, col)) = cursor.filter(|(at, _)| *at == row) {
            end = end.max(col + 1);
        }
        let end = end.min(source.cells.len());
        let mut col = 0;
        while col < end {
            let c = source.cells[col];
            let size = if source.cells.get(col + 1) == Some(&'\0') { 2 } else { 1 };
            let on_cursor = cursor.is_some_and(|(at, x)| at == row && x >= col && x < col + size);
            if c != '\0' {
                pieces.push(Piece { row, col, c, width: size, cursor: on_cursor });
            }
            col += size;
        }
    }
    let limit = width.max(2);
    if total(&pieces) <= limit {
        return vec![line(&pieces, 0, first_row)];
    }
    if let Some(squeezed) = squeeze(&pieces, limit) {
        return vec![line(&squeezed, 0, first_row)];
    }
    wrap(&pieces, limit, first_row)
}

/// 从长到短压缩填充，刚好压到放得下；压不下返回 `None`。
fn squeeze(pieces: &[Piece], width: usize) -> Option<Vec<Piece>> {
    // (起点, 保留几个, 原长)
    let mut runs: Vec<(usize, usize, usize)> = Vec::new();
    let mut start = 0;
    while start < pieces.len() {
        let c = pieces[start].c;
        if (c != ' ' && !is_rule(c)) || pieces[start].cursor {
            start += 1;
            continue;
        }
        let mut end = start + 1;
        while end < pieces.len() && pieces[end].c == c && !pieces[end].cursor {
            end += 1;
        }
        // 行首缩进是内容的一部分，只有缩进超过半屏（居中排版）时才压。
        let indent = start == 0 && c == ' ' && end - start <= width / 2;
        if end - start >= MIN_RUN && !indent {
            runs.push((start, end - start, end - start));
        }
        start = end;
    }
    let mut overflow = total(pieces) - width;
    if runs.iter().map(|run| run.2 - 1).sum::<usize>() < overflow {
        return None;
    }
    while overflow > 0 {
        let mut longest = 0;
        for index in 1..runs.len() {
            if runs[index].1 > runs[longest].1 {
                longest = index;
            }
        }
        runs[longest].1 -= 1;
        overflow -= 1;
    }
    let mut dropped = vec![false; pieces.len()];
    for (start, keep, length) in runs {
        dropped[start + keep..start + length].fill(true);
    }
    Some(pieces.iter().zip(dropped).filter(|(_, dropped)| !dropped).map(|(piece, _)| *piece).collect())
}

fn wrap(pieces: &[Piece], width: usize, first_row: i32) -> Vec<DisplayLine> {
    let mut indent = pieces.iter().take_while(|piece| piece.c == ' ').count();
    if indent > width / 2 {
        indent = 0;
    }
    let mut lines: Vec<DisplayLine> = Vec::new();
    let mut start = 0;
    while start < pieces.len() {
        let offset = if lines.is_empty() { 0 } else { indent };
        let room = width - offset;
        let mut end = start;
        let mut used = 0;
        while end < pieces.len() && used + pieces[end].width <= room {
            used += pieces[end].width;
            end += 1;
        }
        if end < pieces.len() {
            end = break_point(pieces, start, end);
        }
        if end == start {
            end = start + 1;
        }
        lines.push(line(&pieces[start..end], offset, first_row));
        start = end;
        while start < pieces.len() && pieces[start].c == ' ' && !pieces[start].cursor {
            start += 1;
        }
    }
    lines
}

/// 在空格后或汉字之间断开；后半段找不到合适的位置就硬断。
fn break_point(pieces: &[Piece], start: usize, end: usize) -> usize {
    let mut at = end;
    let earliest = start + (end - start) / 2;
    while at > earliest {
        let (before, after) = (pieces[at - 1], pieces[at]);
        if before.c == ' ' || before.width == 2 || after.width == 2 || after.c == ' ' {
            return at;
        }
        at -= 1;
    }
    end
}

/// 把相邻的格子并成段。
fn line(pieces: &[Piece], offset: usize, first_row: i32) -> DisplayLine {
    let mut segments: Vec<Segment> = Vec::new();
    let mut display = offset;
    for piece in pieces {
        match segments.last_mut() {
            Some(last) if last.row == piece.row && last.end == piece.col => last.end = piece.col + piece.width,
            _ => segments.push(Segment { row: piece.row, start: piece.col, end: piece.col + piece.width, display }),
        }
        display += piece.width;
    }
    DisplayLine { row: pieces.first().map_or(first_row, |piece| piece.row), segments }
}

/// 要重排的内容：源行 `top..=bottom`，排成 `width` 宽。
pub struct Content {
    pub top: i32,
    pub bottom: i32,
    pub width: usize,
    pub cursor: Option<(i32, usize)>,
}

/// 从最底下往上排出至少 `count` 行（下标 0 是最底下一行）；返回排好的行和下一条还没排的源行。
fn from_bottom(content: &Content, row_at: &mut impl FnMut(i32) -> SourceRow, stop: impl Fn(&[DisplayLine]) -> bool) -> (Vec<DisplayLine>, i32) {
    let mut lines = Vec::new();
    let mut next = content.bottom;
    while next >= content.top && !stop(&lines) {
        let mut block = vec![row_at(next)];
        let mut start = next;
        while start > content.top {
            let above = row_at(start - 1);
            if !above.wrapped {
                break;
            }
            block.push(above);
            start -= 1;
        }
        block.reverse();
        lines.extend(layout_logical_line(&block, start, content.width, content.cursor).into_iter().rev());
        next = start - 1;
    }
    (lines, next)
}

/// 高 `height` 行、从底部往上翻了 `offset` 行时的画面。只排看得到的部分。
pub fn frame(content: &Content, height: usize, offset: usize, mut row_at: impl FnMut(i32) -> SourceRow) -> Frame {
    let (mut lines, next) = from_bottom(content, &mut row_at, |lines| lines.len() >= offset + height);
    let exhausted = next < content.top;
    let limit = lines.len().saturating_sub(height);
    let offset = if exhausted { offset.min(limit) } else { offset };
    let max_offset = if exhausted { limit } else { offset + (next - content.top + 1).max(0) as usize };
    let count = height.min(lines.len().saturating_sub(offset));
    let mut rows: Vec<DisplayLine> = lines.drain(offset..offset + count).collect();
    rows.reverse();
    Frame { rows, offset, max_offset }
}

/// 要让源行 `target` 出现在画面最上面，得从底部往上翻几行。
pub fn offset_showing(content: &Content, height: usize, target: i32, mut row_at: impl FnMut(i32) -> SourceRow) -> usize {
    let (lines, _) = from_bottom(content, &mut row_at, |lines| lines.last().is_some_and(|line| line.row <= target));
    lines.len().saturating_sub(height)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 把文字放进 `cols` 列宽的终端行；汉字占两列。
    fn row_in(text: &str, cols: usize, wrapped: bool) -> SourceRow {
        let mut cells = Vec::new();
        for c in text.chars() {
            cells.push(c);
            if ('\u{4E00}'..='\u{9FFF}').contains(&c) {
                cells.push('\0');
            }
        }
        cells.resize(cols, ' ');
        let len = cells.iter().rposition(|c| *c != ' ').map_or(0, |index| index + 1);
        SourceRow { cells, len, wrapped }
    }

    fn row(text: &str) -> SourceRow {
        row_in(text, 120, false)
    }

    fn text(rows: &[SourceRow], lines: &[DisplayLine]) -> Vec<String> {
        lines
            .iter()
            .map(|line| {
                let (mut out, mut width) = (String::new(), 0);
                for segment in &line.segments {
                    while width < segment.display {
                        out.push(' ');
                        width += 1;
                    }
                    for col in segment.start..segment.end {
                        let c = rows[segment.row as usize].cells[col];
                        if c != '\0' {
                            out.push(c);
                        }
                        width += 1;
                    }
                }
                out
            })
            .collect()
    }

    fn layout(width: usize, rows: Vec<SourceRow>) -> Vec<String> {
        text(&rows, &layout_logical_line(&rows, 0, width, None))
    }

    #[test]
    fn keeps_lines_that_already_fit() {
        assert_eq!(layout(40, vec![row("hello")]), ["hello"]);
        assert_eq!(layout(40, vec![row("")]), [""]);
    }

    #[test]
    fn wraps_at_spaces() {
        assert_eq!(layout(12, vec![row("hello world foo bar")]), ["hello world ", "foo bar"]);
    }

    #[test]
    fn wraps_chinese_between_characters_without_splitting_one() {
        assert_eq!(layout(7, vec![row("中文中文中文")]), ["中文中", "文中文"]);
    }

    #[test]
    fn keeps_the_indent_on_continuation_lines() {
        assert_eq!(layout(10, vec![row("    aaaa bbbb cccc")]), ["    aaaa ", "    bbbb ", "    cccc"]);
    }

    #[test]
    fn shortens_separators_instead_of_wrapping_them() {
        assert_eq!(layout(40, vec![row(&"─".repeat(120))]), ["─".repeat(40)]);
    }

    #[test]
    fn shrinks_padding_so_boxes_keep_their_right_edge() {
        let boxed = format!("│ > hi{}│", " ".repeat(113));
        assert_eq!(layout(30, vec![row(&boxed)]), [format!("│ > hi{}│", " ".repeat(23))]);
        let top = format!("╭{}╮", "─".repeat(118));
        assert_eq!(layout(30, vec![row(&top)]), [format!("╭{}╮", "─".repeat(28))]);
    }

    #[test]
    fn joins_rows_the_terminal_wrapped_itself() {
        assert_eq!(layout(20, vec![row_in("abcdefgh", 8, true), row_in("ij", 8, false)]), ["abcdefghij"]);
    }

    #[test]
    fn keeps_the_cursor_even_on_a_blank_cell() {
        let rows = vec![row(">")];
        let lines = layout_logical_line(&rows, 0, 20, Some((0, 2)));
        assert_eq!(text(&rows, &lines), [">  "]);
    }

    #[test]
    fn builds_the_frame_from_the_bottom_only_as_far_as_needed() {
        let content = Content { top: 0, bottom: 99, width: 40, cursor: None };
        let read = |line: i32| row(&format!("line {line}"));
        let mut reads = 0;
        let shown = frame(&content, 3, 0, |line| {
            reads += 1;
            read(line)
        });
        assert_eq!(shown.rows.iter().map(|line| line.row).collect::<Vec<_>>(), [97, 98, 99]);
        assert!(reads < 12, "读了 {reads} 行");
        let top = frame(&content, 3, 1000, read);
        assert_eq!((top.offset, top.max_offset), (97, 97));
        assert_eq!(top.rows[0].row, 0);
    }

    #[test]
    fn maps_between_screen_cells_and_terminal_cells() {
        let content = Content { top: 0, bottom: 1, width: 12, cursor: None };
        let shown = frame(&content, 10, 0, |line| row(["hello world foo bar", ""][line as usize]));
        // 第二行屏幕是 "foo bar"，原来在第 12 列起。
        assert_eq!(shown.source(1, 0), Some((0, 12)));
        assert_eq!(shown.locate(0, 16), Some((1, 4)));
        assert_eq!(shown.source(2, 3), Some((1, 3)));
        assert_eq!(offset_showing(&content, 1, 0, |line| row(["hello world foo bar", ""][line as usize])), 2);
    }
}
