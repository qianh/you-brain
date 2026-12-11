package ai.youbrain.mobile.ui

/** 终端末尾识别出的一个编号选项，例如 `❯ 1. 执行`。 */
data class TerminalChoiceOption(
    val number: Int,
    val label: String,
    /** 光标（❯ / › 等）当前停在这一项。 */
    val selected: Boolean,
) {
    /** 点按钮时发给终端的按键：对应的数字。 */
    val key: String get() = number.toString()
}

/** 终端在等用户选择：问题（选项上方的文字，可能没有）+ 编号选项。 */
data class TerminalChoicePrompt(
    val question: String?,
    val options: List<TerminalChoiceOption>,
)

/**
 * 从终端屏幕末尾识别 Claude Code / Codex 这类 TUI 的编号选择题：
 *
 * ```
 * 要在 FAT 库执行 V42 迁移脚本吗？
 * ❯ 1. 执行
 *   2. 先给我看 SQL
 *   3. 取消
 * ```
 *
 * 规则（宁可漏判，不可误判）：
 * - 选项块必须在屏幕末尾，后面最多跟几行页脚提示（如「Esc to cancel」），不能再有输入提示符；
 * - 编号从 1 开始连续，2～9 项（一个数字键就能选）；
 * - 恰好一项带光标标记，普通输出里的编号列表没有光标，不会被识别；
 * - 允许 `│ … │` 边框包裹，允许选项下方缩进更深的说明/折行。
 */
object TerminalChoiceLogic {
    private const val MARKER_CHARS = "❯›>▶►→➜➤"
    private val OPTION_REGEX = Regex("^(\\s*)(?:([$MARKER_CHARS])\\s*)?(\\d{1,2})[.)]\\s+(\\S.*?)\\s*$")
    private val BORDER_ONLY_REGEX = Regex("^[\\s╭╮╰╯─━═┌┐└┘├┤┬┴┼│┃╌┄┈▔▁]+$")
    private val DASH_RULE_REGEX = Regex("^\\s*-{3,}\\s*$")
    private val SHELL_PROMPT_REGEX = Regex("^[\\s]*[$%#]\\s*$")
    private const val BOX_SIDE_CHARS = "│┃|"

    /** 选项块之后最多允许几行非空页脚。 */
    private const val MAX_TRAILING_LINES = 4
    /** 单个选项下最多吸收几行续行（说明或折行）。 */
    private const val MAX_CONTINUATION_LINES = 3
    private const val MAX_QUESTION_LINES = 3
    private const val MAX_QUESTION_CHARS = 240

    private data class ParsedOption(
        val number: Int,
        val label: String,
        val selected: Boolean,
        val numberColumn: Int,
    )

    fun detect(screenText: String): TerminalChoicePrompt? {
        if (screenText.isBlank()) return null
        val lines = screenText
            .replace("\r\n", "\n")
            .replace('\r', '\n')
            .split('\n')
            .map(::cleanLine)

        // 1. 从底往上跳过空行、边框和少量页脚，找到最后一个选项行。
        var idx = lines.lastIndex
        var trailing = 0
        while (idx >= 0) {
            val line = lines[idx]
            if (isSeparator(line)) {
                idx--
                continue
            }
            if (OPTION_REGEX.matches(line)) break
            if (looksLikePrompt(line)) return null
            trailing++
            if (trailing > MAX_TRAILING_LINES) return null
            idx--
        }
        if (idx < 0) return null

        // 2. 继续往上收集连续的选项（中间允许缩进更深的续行）。
        val reversed = ArrayList<ParsedOption>()
        var continuation = 0
        var i = idx
        while (i >= 0) {
            val line = lines[i]
            val parsed = parseOption(line)
            if (parsed != null) {
                reversed.add(parsed)
                continuation = 0
                i--
                continue
            }
            if (isSeparator(line)) break
            val anchor = reversed.lastOrNull()
            if (anchor != null && continuation < MAX_CONTINUATION_LINES && indentOf(line) >= anchor.numberColumn + 2) {
                continuation++
                i--
                continue
            }
            break
        }
        // 续行只属于它上面的选项；若块顶端吃进了续行却没遇到选项，退回到最上面那个选项处。
        val firstOptionLine = run {
            var top = i + 1
            while (top <= idx && parseOption(lines[top]) == null) top++
            top
        }
        val options = reversed.asReversed()

        // 3. 校验：2～9 项、从 1 连续编号、恰好一项带光标。
        if (options.size !in 2..9) return null
        if (options.withIndex().any { (k, opt) -> opt.number != k + 1 }) return null
        if (options.count { it.selected } != 1) return null

        // 4. 问题：选项块上方紧挨着的几行文字，遇到空行或边框为止。
        val questionLines = ArrayList<String>()
        var q = firstOptionLine - 1
        while (q >= 0 && questionLines.size < MAX_QUESTION_LINES) {
            val line = lines[q]
            if (isSeparator(line)) break
            questionLines.add(line.trim())
            q--
        }
        val question = questionLines
            .asReversed()
            .joinToString(" ")
            .replace(Regex("\\s+"), " ")
            .trim()
            .take(MAX_QUESTION_CHARS)
            .ifEmpty { null }

        return TerminalChoicePrompt(
            question = question,
            options = options.map { TerminalChoiceOption(it.number, it.label, it.selected) },
        )
    }

    private fun parseOption(line: String): ParsedOption? {
        val m = OPTION_REGEX.matchEntire(line) ?: return null
        val number = m.groupValues[3].toIntOrNull() ?: return null
        val numberGroup = m.groups[3] ?: return null
        return ParsedOption(
            number = number,
            label = m.groupValues[4].trim(),
            selected = m.groupValues[2].isNotEmpty(),
            numberColumn = numberGroup.range.first,
        )
    }

    /** 去掉行尾空白和 `│ … │` 这类左右边框，保留边框内的相对缩进。 */
    private fun cleanLine(raw: String): String {
        var s = raw.trimEnd()
        val leftTrim = s.trimStart()
        if (leftTrim.isNotEmpty() && leftTrim[0] in BOX_SIDE_CHARS && !BORDER_ONLY_REGEX.matches(s)) {
            s = leftTrim.substring(1)
            s = s.trimEnd()
            if (s.isNotEmpty() && s.last() in BOX_SIDE_CHARS) s = s.dropLast(1).trimEnd()
        }
        return s
    }

    private fun isSeparator(line: String): Boolean =
        line.isBlank() || BORDER_ONLY_REGEX.matches(line) || DASH_RULE_REGEX.matches(line)

    /** 输入提示符（`❯`、`>`、`$` 开头而又不是选项）出现在选项之后，说明选择题已经结束。 */
    private fun looksLikePrompt(line: String): Boolean {
        val t = line.trim()
        if (t.isEmpty()) return false
        if (t[0] in MARKER_CHARS) return true
        return SHELL_PROMPT_REGEX.matches(t)
    }

    private fun indentOf(line: String): Int = line.indexOfFirst { !it.isWhitespace() }.let { if (it < 0) line.length else it }
}
