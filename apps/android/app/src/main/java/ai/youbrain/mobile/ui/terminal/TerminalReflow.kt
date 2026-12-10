package ai.youbrain.mobile.ui.terminal

/**
 * 把按别的宽度排好的终端画面，按本机屏幕宽度重新换行。终端仍按原宽度解析（光标定位不会乱），
 * 这里只决定"屏幕上第几行画源内容的哪一段"。规则和原生壳 `terminal/reflow.rs` 一致。
 */

/** 终端里的一行：每列一个码点（双宽字符的右半列记 0）；length 是去掉行尾空白后的列数。 */
class ReflowRow(val cells: IntArray, val length: Int, val wrapped: Boolean)

/** 源行 row 的 [startCol, endCol) 这一段，画在重排后那一行的第 displayCol 列。 */
data class ReflowSegment(val row: Int, val startCol: Int, val endCol: Int, val displayCol: Int)

data class ReflowLine(val segments: List<ReflowSegment>)

object TerminalReflow {
    /** 连续这么多个空格或横线才算可以压缩的填充。 */
    private const val MIN_RUN = 4

    private class Cell(val row: Int, val col: Int, val code: Int, val width: Int, val cursor: Boolean)

    private class Run(val start: Int, var keep: Int, val length: Int)

    private fun isRule(code: Int): Boolean =
        code == 0x2500 || code == 0x2501 || code == 0x2504 || code == 0x2505 ||
            code == 0x2508 || code == 0x2509 || code == 0x254C || code == 0x254D || code == 0x2550

    /**
     * 排一条逻辑行（终端自己软换行连起来的若干源行）。rows[i] 的行号是 firstRow + i。
     * 放不下时先压缩填充（分隔线、框线里的留白），还放不下才换行。
     */
    fun layoutLogicalLine(rows: List<ReflowRow>, firstRow: Int, width: Int, cursorRow: Int, cursorCol: Int): List<ReflowLine> {
        val cells = ArrayList<Cell>()
        rows.forEachIndexed { index, source ->
            val rowNumber = firstRow + index
            var end = if (source.wrapped && index < rows.lastIndex) source.cells.size else source.length
            if (rowNumber == cursorRow) end = maxOf(end, cursorCol + 1)
            end = minOf(end, source.cells.size)
            var col = 0
            while (col < end) {
                val code = source.cells[col]
                val wide = col + 1 < source.cells.size && source.cells[col + 1] == 0
                val size = if (wide) 2 else 1
                val onCursor = rowNumber == cursorRow && cursorCol >= col && cursorCol < col + size
                if (code != 0) cells.add(Cell(rowNumber, col, code, size, onCursor))
                col += size
            }
        }
        val limit = maxOf(2, width)
        if (cells.sumOf { it.width } <= limit) return listOf(line(cells, 0))
        squeeze(cells, limit)?.let { return listOf(line(it, 0)) }
        return wrap(cells, limit)
    }

    /** 从长到短压缩填充，刚好压到放得下；压不下返回 null。 */
    private fun squeeze(cells: List<Cell>, width: Int): List<Cell>? {
        val runs = ArrayList<Run>()
        var start = 0
        while (start < cells.size) {
            val code = cells[start].code
            if ((code != ' '.code && !isRule(code)) || cells[start].cursor) {
                start += 1
                continue
            }
            var end = start + 1
            while (end < cells.size && cells[end].code == code && !cells[end].cursor) end += 1
            // 行首缩进是内容的一部分，只有缩进超过半屏（居中排版）时才压。
            val indent = start == 0 && code == ' '.code && end - start <= width / 2
            if (end - start >= MIN_RUN && !indent) runs.add(Run(start, end - start, end - start))
            start = end
        }
        var overflow = cells.sumOf { it.width } - width
        if (runs.sumOf { it.length - 1 } < overflow) return null
        while (overflow > 0) {
            var longest = runs[0]
            for (run in runs) if (run.keep > longest.keep) longest = run
            longest.keep -= 1
            overflow -= 1
        }
        val dropped = BooleanArray(cells.size)
        for (run in runs) for (index in run.start + run.keep until run.start + run.length) dropped[index] = true
        return cells.filterIndexed { index, _ -> !dropped[index] }
    }

    private fun wrap(cells: List<Cell>, width: Int): List<ReflowLine> {
        var indent = 0
        while (indent < cells.size && cells[indent].code == ' '.code) indent += 1
        if (indent > width / 2) indent = 0
        val lines = ArrayList<ReflowLine>()
        var start = 0
        while (start < cells.size) {
            val offset = if (lines.isEmpty()) 0 else indent
            val room = width - offset
            var end = start
            var used = 0
            while (end < cells.size && used + cells[end].width <= room) {
                used += cells[end].width
                end += 1
            }
            if (end < cells.size) end = breakPoint(cells, start, end)
            if (end == start) end = start + 1
            lines.add(line(cells.subList(start, end), offset))
            start = end
            while (start < cells.size && cells[start].code == ' '.code && !cells[start].cursor) start += 1
        }
        return lines
    }

    /** 在空格后或汉字之间断开；后半段找不到合适的位置就硬断。 */
    private fun breakPoint(cells: List<Cell>, start: Int, end: Int): Int {
        var at = end
        val earliest = start + (end - start) / 2
        while (at > earliest) {
            val before = cells[at - 1]
            val after = cells[at]
            if (before.code == ' '.code || before.width == 2 || after.width == 2 || after.code == ' '.code) return at
            at -= 1
        }
        return end
    }

    /** 把相邻的格子并成段。 */
    private fun line(cells: List<Cell>, offset: Int): ReflowLine {
        val segments = ArrayList<ReflowSegment>()
        var display = offset
        for (cell in cells) {
            val last = segments.lastOrNull()
            if (last != null && last.row == cell.row && last.endCol == cell.col) {
                segments[segments.lastIndex] = last.copy(endCol = cell.col + cell.width)
            } else {
                segments.add(ReflowSegment(cell.row, cell.col, cell.col + cell.width, display))
            }
            display += cell.width
        }
        return ReflowLine(segments)
    }
}

/**
 * 从最底下往上按需重排 [firstRow, lastRow] 这些源行：历史很长时只排看得到的部分。
 * 内容或宽度变了就丢掉重建。
 */
class ReflowScrollback(
    private val firstRow: Int,
    lastRow: Int,
    private val width: Int,
    private val cursorRow: Int,
    private val cursorCol: Int,
    private val rowAt: (Int) -> ReflowRow,
) {
    /** 下标 0 是最底下一行。 */
    private val lines = ArrayList<ReflowLine>()
    private var next = lastRow

    val size: Int get() = lines.size
    val exhausted: Boolean get() = next < firstRow
    /** 还没排的源行数。 */
    val remainingRows: Int get() = maxOf(0, next - firstRow + 1)

    fun ensure(count: Int) {
        while (lines.size < count && next >= firstRow) {
            val block = ArrayList<ReflowRow>()
            block.add(rowAt(next))
            var start = next
            while (start > firstRow) {
                val above = rowAt(start - 1)
                if (!above.wrapped) break
                block.add(above)
                start -= 1
            }
            block.reverse()
            lines.addAll(TerminalReflow.layoutLogicalLine(block, start, width, cursorRow, cursorCol).asReversed())
            next = start - 1
        }
    }

    fun fromBottom(index: Int): ReflowLine? = lines.getOrNull(index)
}
