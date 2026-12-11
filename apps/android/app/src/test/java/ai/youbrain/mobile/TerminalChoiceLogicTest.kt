package ai.youbrain.mobile

import ai.youbrain.mobile.ui.TerminalChoiceLogic
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TerminalChoiceLogicTest {

    @Test
    fun detectsDesignSampleWithQuestionAboveOptions() {
        val screen = """
            ● FAT 库缺少 active_wiki、active_wiki_rev 两张表，已生成迁移脚本：
              db/migration/V42__active_wiki.sql

            要在 FAT 库执行 V42 迁移脚本吗？
            ❯ 1. 执行
              2. 先给我看 SQL
              3. 取消
        """.trimIndent()

        val prompt = TerminalChoiceLogic.detect(screen)
        assertNotNull(prompt)
        prompt!!
        assertEquals("要在 FAT 库执行 V42 迁移脚本吗？", prompt.question)
        assertEquals(listOf(1, 2, 3), prompt.options.map { it.number })
        assertEquals(listOf("执行", "先给我看 SQL", "取消"), prompt.options.map { it.label })
        assertEquals(listOf(true, false, false), prompt.options.map { it.selected })
        assertEquals("2", prompt.options[1].key)
    }

    @Test
    fun detectsBoxedClaudePermissionPromptWithFooterAndTrailingBlankRows() {
        val screen = """
            ╭───────────────────────────────────────────────╮
            │ Bash command                                  │
            │                                               │
            │   flyway -env=fat migrate                     │
            │                                               │
            │ Do you want to proceed?                       │
            │ ❯ 1. Yes                                      │
            │   2. Yes, and don't ask again for this command │
            │   3. No, and tell Claude what to do differently (esc) │
            ╰───────────────────────────────────────────────╯
              Esc to cancel · Tab to add additional instructions



        """.trimIndent()

        val prompt = TerminalChoiceLogic.detect(screen)!!
        assertEquals("Do you want to proceed?", prompt.question)
        assertEquals(3, prompt.options.size)
        assertEquals("Yes", prompt.options[0].label)
        assertEquals("No, and tell Claude what to do differently (esc)", prompt.options[2].label)
    }

    @Test
    fun detectsCodexStyleMarkerAndSecondOptionSelected() {
        val screen = """
            Would you like to run the following command?
              $ rm -rf build/
              1. Yes, proceed (y)
            › 2. Yes, and don't ask again for this command (a)
              3. No, and tell Codex what to do differently (esc)

            Press enter to confirm or esc to cancel
        """.trimIndent()

        val prompt = TerminalChoiceLogic.detect(screen)!!
        assertEquals(listOf(false, true, false), prompt.options.map { it.selected })
        assertEquals("Would you like to run the following command? $ rm -rf build/", prompt.question)
    }

    @Test
    fun keepsOnlyFirstLineAsLabelWhenOptionsHaveDescriptions() {
        val screen = """
            选哪种部署方式？
            ❯ 1. 蓝绿发布
                 先起新版本，再切流量
              2. 滚动发布
                 逐台替换
              3. 先不发布
        """.trimIndent()

        val prompt = TerminalChoiceLogic.detect(screen)!!
        assertEquals(listOf("蓝绿发布", "滚动发布", "先不发布"), prompt.options.map { it.label })
        assertEquals("选哪种部署方式？", prompt.question)
    }

    @Test
    fun questionIsNullWhenNothingAboveOptions() {
        val prompt = TerminalChoiceLogic.detect("❯ 1. 好\n  2. 不好")!!
        assertNull(prompt.question)
        assertEquals(2, prompt.options.size)
    }

    @Test
    fun ignoresPlainNumberedListWithoutCursor() {
        val screen = """
            ● 计划如下：
              1. 改 A
              2. 改 B
              3. 改 C
        """.trimIndent()
        assertNull(TerminalChoiceLogic.detect(screen))
    }

    @Test
    fun ignoresOptionsFollowedByInputPrompt() {
        val screen = """
            要继续吗？
            ❯ 1. 继续
              2. 停下
            ● 已继续执行。
            ╭──────────────╮
            │ >            │
            ╰──────────────╯
              ? for shortcuts
        """.trimIndent()
        assertNull(TerminalChoiceLogic.detect(screen))
    }

    @Test
    fun ignoresOptionsScrolledFarAboveTheBottom() {
        val screen = buildString {
            appendLine("要继续吗？")
            appendLine("❯ 1. 继续")
            appendLine("  2. 停下")
            repeat(6) { appendLine("● 输出第 $it 行") }
        }
        assertNull(TerminalChoiceLogic.detect(screen))
    }

    @Test
    fun ignoresShellPromptAfterOptions() {
        val screen = "❯ 1. 继续\n  2. 停下\n$ "
        assertNull(TerminalChoiceLogic.detect(screen))
    }

    @Test
    fun rejectsNonConsecutiveOrNotStartingAtOne() {
        assertNull(TerminalChoiceLogic.detect("❯ 1. 甲\n  3. 丙"))
        assertNull(TerminalChoiceLogic.detect("❯ 2. 乙\n  3. 丙"))
    }

    @Test
    fun rejectsSingleOptionAndTwoCursors() {
        assertNull(TerminalChoiceLogic.detect("确认？\n❯ 1. 好"))
        assertNull(TerminalChoiceLogic.detect("❯ 1. 甲\n❯ 2. 乙"))
    }

    @Test
    fun rejectsMoreThanNineOptions() {
        val screen = buildString {
            appendLine("❯ 1. 选项 1")
            for (n in 2..10) appendLine("  $n. 选项 $n")
        }
        assertNull(TerminalChoiceLogic.detect(screen))
    }

    @Test
    fun rejectsBlankInput() {
        assertNull(TerminalChoiceLogic.detect(""))
        assertNull(TerminalChoiceLogic.detect("\n\n   \n"))
    }

    @Test
    fun acceptsWindowsLineEndings() {
        val prompt = TerminalChoiceLogic.detect("继续？\r\n❯ 1. 是\r\n  2. 否\r\n")
        assertNotNull(prompt)
        assertTrue(prompt!!.options.first().selected)
        assertFalse(prompt.options.last().selected)
    }
}
