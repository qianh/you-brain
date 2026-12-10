package ai.youbrain.mobile

import ai.youbrain.mobile.ui.terminal.ReflowLine
import ai.youbrain.mobile.ui.terminal.ReflowRow
import ai.youbrain.mobile.ui.terminal.ReflowScrollback
import ai.youbrain.mobile.ui.terminal.TerminalReflow
import org.junit.Assert.assertEquals
import org.junit.Test

/** 用例和原生壳 `apps/desktop-native/src/terminal/reflow.rs` 的测试一致。 */
class TerminalReflowTest {

    /** 把文字放进 cols 列宽的终端行；汉字占两列。 */
    private fun row(text: String, cols: Int = 120, wrapped: Boolean = false): ReflowRow {
        val cells = IntArray(cols) { ' '.code }
        var col = 0
        for (char in text) {
            cells[col++] = char.code
            if (char.code in 0x4E00..0x9FFF) cells[col++] = 0
        }
        var length = cols
        while (length > 0 && cells[length - 1] == ' '.code) length -= 1
        return ReflowRow(cells, length, wrapped)
    }

    private fun text(rows: List<ReflowRow>, lines: List<ReflowLine>): List<String> = lines.map { line ->
        val out = StringBuilder()
        var width = 0
        for (segment in line.segments) {
            while (width < segment.displayCol) {
                out.append(' ')
                width += 1
            }
            for (col in segment.startCol until segment.endCol) {
                val code = rows[segment.row].cells[col]
                if (code != 0) out.append(code.toChar())
                width += 1
            }
        }
        out.toString()
    }

    private fun layout(width: Int, vararg rows: ReflowRow): List<String> {
        val list = rows.toList()
        return text(list, TerminalReflow.layoutLogicalLine(list, 0, width, -1, -1))
    }

    @Test
    fun keepsLinesThatAlreadyFit() {
        assertEquals(listOf("hello"), layout(40, row("hello")))
        assertEquals(listOf(""), layout(40, row("")))
    }

    @Test
    fun wrapsAtSpaces() {
        assertEquals(listOf("hello world ", "foo bar"), layout(12, row("hello world foo bar")))
    }

    @Test
    fun wrapsChineseBetweenCharactersWithoutSplittingOne() {
        assertEquals(listOf("中文中", "文中文"), layout(7, row("中文中文中文")))
    }

    @Test
    fun keepsTheIndentOnContinuationLines() {
        assertEquals(listOf("    aaaa ", "    bbbb ", "    cccc"), layout(10, row("    aaaa bbbb cccc")))
    }

    @Test
    fun shortensSeparatorsInsteadOfWrappingThem() {
        assertEquals(listOf("─".repeat(40)), layout(40, row("─".repeat(120))))
    }

    @Test
    fun shrinksPaddingSoBoxesKeepTheirRightEdge() {
        val boxed = "│ > hi" + " ".repeat(113) + "│"
        assertEquals(listOf("│ > hi" + " ".repeat(23) + "│"), layout(30, row(boxed)))
        val top = "╭" + "─".repeat(118) + "╮"
        assertEquals(listOf("╭" + "─".repeat(28) + "╮"), layout(30, row(top)))
    }

    @Test
    fun joinsRowsTheTerminalWrappedItself() {
        assertEquals(listOf("abcdefghij"), layout(20, row("abcdefgh", cols = 8, wrapped = true), row("ij", cols = 8)))
    }

    @Test
    fun keepsTheCursorEvenOnABlankCell() {
        val rows = listOf(row(">"))
        val lines = TerminalReflow.layoutLogicalLine(rows, 0, 20, 0, 2)
        assertEquals(listOf(">  "), text(rows, lines))
    }

    @Test
    fun buildsScrollbackFromTheBottomOnlyAsFarAsNeeded() {
        val rows = (0 until 100).map { row("line $it") }
        var reads = 0
        val back = ReflowScrollback(0, 99, 40, -1, -1) { reads += 1; rows[it] }
        back.ensure(3)
        assertEquals(3, back.size)
        assertEquals(99, back.fromBottom(0)!!.segments.first().row)
        assertEquals(97, back.fromBottom(2)!!.segments.first().row)
        assert(reads < 12) { "读了 $reads 行" }
        back.ensure(1000)
        assertEquals(100, back.size)
        assert(back.exhausted)
    }
}
