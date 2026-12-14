package ai.youbrain.mobile.ui.terminal

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.graphics.Canvas
import ai.youbrain.mobile.ui.theme.TerminalPalette
import android.graphics.Color
import androidx.compose.ui.graphics.toArgb
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Typeface
import android.net.Uri
import android.os.Bundle
import android.text.Editable
import android.text.InputType
import android.text.Selection
import android.util.TypedValue
import android.view.GestureDetector
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.Window
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputContentInfo
import android.view.inputmethod.InputMethodManager
import android.widget.OverScroller
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.termux.terminal.KeyHandler
import com.termux.terminal.TerminalEmulator
import com.termux.terminal.TerminalRow
import com.termux.terminal.TextStyle
import com.termux.terminal.WcWidth
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** 内容比屏幕宽时怎么显示。两种都不改会话尺寸。 */
enum class TerminalWidthMode(val label: String) {
    /** 按本机屏幕宽度重新换行。 */
    FIT("适屏"),
    /** 保持原来的排版，左右滑动看。 */
    RAW("原样"),
}

/** 屏幕上的一行：画更早历史的一行文字，或画终端内容里的若干段。 */
private class ViewRow(val history: String?, val line: ReflowLine?)

/** 当前要画的画面：rows 从上到下；offset、maxOffset 是离底部的行数。 */
private class ViewFrame(val rows: List<ViewRow>, val offset: Int, val maxOffset: Int, val layoutCols: Int) {
    /** 终端里 (row, col) 这一格画在屏幕的第几行第几列；没画出来返回 null。 */
    fun locate(row: Int, col: Int): Pair<Int, Int>? {
        rows.forEachIndexed { screenRow, viewRow ->
            val hit = viewRow.line?.segments?.firstOrNull { it.row == row && col >= it.startCol && col < it.endCol }
            if (hit != null) return screenRow to hit.displayCol + col - hit.startCol
        }
        return null
    }
}

/**
 * 原生 Android Canvas 终端渲染控件：
 * - 背景按字符真实占列宽（WcWidth）延伸合批，杜绝双宽中文字符右半格出现底色断裂。
 * - 常见 TUI 技术符号与框线矢量自绘 + Sans-Serif 字体回退，消除系统等宽字体缺字方框。
 * - 支持标准中文 IME InputConnection，直接在终端原本的光标/输入框里输入中英文，无需外部独立输入框。
 * - 原生 OverScroller 60/120fps 惯性纵横滚动 + 双指捏合缩放字号 + 长按复制菜单。
 */
@SuppressLint("ViewConstructor")
class NativeTerminalCanvasView(
    context: Context,
) : View(context) {

    var session: NativeTerminalSession? = null
        set(value) {
            field = value
            scrollRowOffset = 0
            scrollXPx = 0f
            invalidate()
        }

    var onGridSizeMeasured: ((TerminalGridSize) -> Unit)? = null
    var onFontSizeSpChanged: ((Float) -> Unit)? = null
    var onScrolledUpChanged: ((Boolean) -> Unit)? = null
    var onLongPressMenu: (() -> Unit)? = null
    /** 长按画布时返回按住位置的单行文本与可见链接，供快捷复制单行/打开链接。 */
    var onLongPressContext: ((rowText: String, urls: List<String>) -> Unit)? = null
    /** 单击命中终端输出中的 http(s) 链接时直接回调打开。 */
    var onOpenUrl: ((String) -> Unit)? = null
    /** 工具栏 Ctrl 修饰开关状态同步（发出一次 Ctrl+字母 后自动复位）。 */
    var onCtrlArmedChanged: ((Boolean) -> Unit)? = null
    /** 输入法直接粘贴图片/截图（如系统或第三方输入法剪贴板贴图）时触发。 */
    var onCommitImageUri: ((uri: Uri, mimeHint: String?, releasePermission: () -> Unit) -> Unit)? = null

    private var ctrlArmed: Boolean = false

    fun setCtrlArmed(armed: Boolean) {
        ctrlArmed = armed
    }

    fun currentGridSize(): TerminalGridSize? = computeGridSize(width, height) ?: lastMeasuredGrid

    companion object {
        private val HTTP_URL_REGEX = Regex("""https?://[^\s<>"'`\u3000\uFF00-\uFFEF\u4E00-\u9FFF]+""")
        private const val TRAILING_URL_PUNCT = ".,;:!?)'\"`]}】）》」』、。，；：！？"

        internal fun extractHttpUrls(text: String): List<String> {
            if (text.isEmpty()) return emptyList()
            val out = LinkedHashSet<String>()
            for (match in HTTP_URL_REGEX.findAll(text)) {
                val cleaned = cleanUrlCandidate(match.value)
                if (cleaned.length > 8) out.add(cleaned)
            }
            return out.toList()
        }

        private fun cleanUrlCandidate(raw: String): String {
            var end = raw.length
            while (end > 0) {
                val ch = raw[end - 1]
                if (ch == ')') {
                    val opens = raw.substring(0, end).count { it == '(' }
                    val closes = raw.substring(0, end).count { it == ')' }
                    if (closes > opens) {
                        end -= 1
                        continue
                    }
                    break
                }
                if (ch in TRAILING_URL_PUNCT) {
                    end -= 1
                } else {
                    break
                }
            }
            return raw.substring(0, end)
        }

        internal fun mapCtrlCharToByte(ch: Char): Byte? = when (ch) {
            in 'a'..'z' -> (ch.code - 'a'.code + 1).toByte()
            in 'A'..'Z' -> (ch.code - 'A'.code + 1).toByte()
            '@', ' ' -> 0x00
            '[' -> 0x1B
            '\\' -> 0x1C
            ']' -> 0x1D
            '^' -> 0x1E
            '_' -> 0x1F
            '?' -> 0x7F
            else -> null
        }
    }

    private var fontSizeSp: Float = 10.5f
    private var widthMode: TerminalWidthMode = TerminalWidthMode.FIT
    private var theme = TerminalPalette()

    private val bgPaint = Paint()
    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply {
        typeface = Typeface.MONOSPACE
    }
    private val fallbackPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply {
        typeface = Typeface.SANS_SERIF
    }
    private val symbolPaint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val symbolPath = Path()
    private val cursorPaint = Paint()
    private val scrollIndicatorPaint = Paint(Paint.ANTI_ALIAS_FLAG)

    private var fontWidth: Float = 16f
    private var fontLineSpacing: Int = 32
    private var fontAscent: Float = 24f

    private var padH: Float = dp(6f)
    private var padV: Float = dp(4f)

    /** 距离底部的向上滚动行数（0 = 紧贴最新底部）。 */
    private var scrollRowOffset: Int = 0
    private var verticalRemainderPx: Float = 0f

    /** 宽屏模式下的横向滚动偏移（像素）。 */
    private var scrollXPx: Float = 0f
    private var lastReportedScrolledUp: Boolean = false
    private var lastMeasuredGrid: TerminalGridSize? = null
    /** 中文输入法组合态（尚未选词上屏的拼音/笔画），就地绘制在终端原始光标处。 */
    private var composingPreview: String = ""

    /** 懒加载的更早历史折行缓存（按原始列表引用 + 列宽缓存，避免每帧重复折行分配）。 */
    private var cachedEarlierSource: List<String> = emptyList()
    private var cachedEarlierCols: Int = -1
    private var cachedEarlierWrapped: List<String> = emptyList()

    private val scroller = OverScroller(context)

    private val contentChangePosted = AtomicBoolean(false)
    private val pendingResetToBottom = AtomicBoolean(false)
    private val contentChangeRunnable = Runnable {
        contentChangePosted.set(false)
        if (pendingResetToBottom.getAndSet(false)) {
            scrollRowOffset = 0
            verticalRemainderPx = 0f
        } else if (scrollRowOffset > 0) {
            scrollRowOffset = min(scrollRowOffset, currentMaxTranscriptRows())
        }
        reportScrollUpState()
        invalidate()
    }

    private val flingRunnable = object : Runnable {
        override fun run() {
            if (!scroller.computeScrollOffset()) return
            val currY = scroller.currY
            val currX = scroller.currX
            val maxTranscript = currentMaxTranscriptRows()
            scrollRowOffset = currY.coerceIn(0, maxTranscript)
            scrollXPx = currX.toFloat().coerceIn(0f, maxHorizontalScrollPx())
            maybeTriggerEarlierHistoryLoad()
            reportScrollUpState()
            invalidate()
            if (!scroller.isFinished) {
                postOnAnimation(this)
            }
        }
    }

    private val scaleDetector = ScaleGestureDetector(
        context,
        object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScale(detector: ScaleGestureDetector): Boolean {
                val factor = detector.scaleFactor
                if (factor.isNaN() || factor <= 0f) return false
                val next = (fontSizeSp * factor).coerceIn(8.5f, 20f)
                if (kotlin.math.abs(next - fontSizeSp) >= 0.15f) {
                    setFontSizeSp(next, notify = true)
                }
                return true
            }
        },
    )

    private val gestureDetector = GestureDetector(
        context,
        object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent): Boolean {
                if (!scroller.isFinished) {
                    scroller.forceFinished(true)
                    removeCallbacks(flingRunnable)
                }
                verticalRemainderPx = 0f
                return true
            }

            override fun onSingleTapUp(e: MotionEvent): Boolean {
                // 1. 优先识别点击 http(s) 链接直接打开
                val tappedUrl = findUrlAtTouch(e.x, e.y)
                if (tappedUrl != null) {
                    onOpenUrl?.invoke(tappedUrl)
                    return true
                }
                // 2. 向上翻阅历史期间防误触：不强行拉回底部弹键盘（点底栏「键盘」或「回到底部」即可恢复输入）
                if (scrollRowOffset > 0) {
                    return true
                }
                // 3. 在底部纯单击时唤起软键盘，直接在终端原输入框输入
                showSoftKeyboard()
                return true
            }

            override fun onLongPress(e: MotionEvent) {
                val rowText = extractRowTextAtY(e.y).trim()
                val urls = LinkedHashSet<String>()
                urls.addAll(extractHttpUrls(rowText))
                session?.copyVisibleScreen()?.let { urls.addAll(extractHttpUrls(it)) }
                val cb = onLongPressContext
                if (cb != null) {
                    cb(rowText, urls.toList())
                } else {
                    onLongPressMenu?.invoke()
                }
            }

            override fun onScroll(
                e1: MotionEvent?,
                e2: MotionEvent,
                distanceX: Float,
                distanceY: Float,
            ): Boolean {
                val s = session
                val isAltScreen = s?.withEmulator { it.isAlternateBufferActive } == true
                if (isAltScreen && s != null) {
                    // 备用屏全屏 TUI（vim / less / htop / tmux / Codex 等）将手指上下滑动转为滚轮或方向键。
                    verticalRemainderPx -= distanceY
                    val rowHeight = max(1, fontLineSpacing).toFloat()
                    val movedRows = (verticalRemainderPx / rowHeight).toInt()
                    var deltaRows = 0
                    if (movedRows != 0) {
                        verticalRemainderPx -= movedRows * rowHeight
                        // 重排后一屏放不下时先在手机上翻，翻到头再把滚动交给程序。
                        val next = (scrollRowOffset + movedRows).coerceIn(0, currentMaxTranscriptRows())
                        deltaRows = movedRows - (next - scrollRowOffset)
                        if (next != scrollRowOffset) {
                            scrollRowOffset = next
                            reportScrollUpState()
                            invalidate()
                        }
                    }
                    if (deltaRows != 0) {
                        val steps = min(6, kotlin.math.abs(deltaRows))
                        // deltaRows > 0 表示手指向下拉（查看上方内容 -> 向上滚/按上方向键）
                        val scrollUp = deltaRows > 0
                        if (s.isSgrMouseTrackingEnabled()) {
                            val col = ((e2.x - padH + scrollXPx) / max(1f, fontWidth)).toInt().coerceAtLeast(0) + 1
                            val row = ((e2.y - padV) / rowHeight).toInt().coerceAtLeast(0) + 1
                            val btn = if (scrollUp) 64 else 65
                            val seq = "\u001b[<$btn;$col;${row}M".repeat(steps)
                            s.sendBytes(seq.toByteArray(Charsets.US_ASCII))
                        } else {
                            val appCursor = s.withEmulator { it.isCursorKeysApplicationMode }
                            val arrow = when {
                                scrollUp && appCursor -> "\u001bOA"
                                scrollUp -> "\u001b[A"
                                appCursor -> "\u001bOB"
                                else -> "\u001b[B"
                            }
                            s.sendBytes(arrow.repeat(steps).toByteArray(Charsets.US_ASCII))
                        }
                    }
                    return true
                }

                // 主屏纵向：手指向下拉（distanceY < 0）增加 scrollRowOffset 查看历史。
                verticalRemainderPx -= distanceY
                val rowHeight = max(1, fontLineSpacing).toFloat()
                val deltaRows = (verticalRemainderPx / rowHeight).toInt()
                if (deltaRows != 0) {
                    verticalRemainderPx -= deltaRows * rowHeight
                    val maxRows = currentMaxTranscriptRows()
                    scrollRowOffset = (scrollRowOffset + deltaRows).coerceIn(0, maxRows)
                    if (deltaRows > 0) maybeTriggerEarlierHistoryLoad()
                    reportScrollUpState()
                } else if (distanceY < -4f && scrollRowOffset >= max(0, currentLiveTranscriptRows() - 6)) {
                    // 已在历史顶部继续下拉时立即按需拉取更早历史
                    maybeTriggerEarlierHistoryLoad()
                }

                // 横向：仅在宽屏模式内容超出屏宽时滚动。
                val maxX = maxHorizontalScrollPx()
                if (maxX > 0f) {
                    scrollXPx = (scrollXPx + distanceX).coerceIn(0f, maxX)
                }
                invalidate()
                return true
            }

            override fun onFling(
                e1: MotionEvent?,
                e2: MotionEvent,
                velocityX: Float,
                velocityY: Float,
            ): Boolean {
                val maxRows = currentMaxTranscriptRows()
                val maxX = maxHorizontalScrollPx().roundToInt()
                val rowVel = (velocityY / max(1, fontLineSpacing).toFloat()).roundToInt()
                val xVel = (-velocityX).roundToInt()
                scroller.fling(
                    scrollXPx.roundToInt(),
                    scrollRowOffset,
                    xVel,
                    rowVel,
                    0,
                    maxX,
                    0,
                    maxRows,
                )
                postOnAnimation(flingRunnable)
                return true
            }
        },
    )

    init {
        isFocusable = true
        isFocusableInTouchMode = true
        updateMetrics()
    }

    private fun dp(value: Float): Float =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, resources.displayMetrics)

    fun setTheme(next: TerminalPalette) {
        if (theme == next) return
        theme = next
        invalidate()
    }

    fun setFontSizeSp(sp: Float, notify: Boolean = false) {
        val clamped = sp.coerceIn(8.5f, 20f)
        if (kotlin.math.abs(clamped - fontSizeSp) < 0.05f) return
        fontSizeSp = clamped
        updateMetrics()
        remeasureGridAndNotify()
        scrollXPx = scrollXPx.coerceIn(0f, maxHorizontalScrollPx())
        invalidate()
        if (notify) onFontSizeSpChanged?.invoke(fontSizeSp)
    }

    fun setWidthMode(mode: TerminalWidthMode) {
        if (widthMode == mode) return
        widthMode = mode
        scrollXPx = 0f
        remeasureGridAndNotify()
        invalidate()
    }

    private fun findActivityWindow(): Window? {
        var ctx: Context? = context
        while (ctx is ContextWrapper) {
            if (ctx is Activity) return ctx.window
            ctx = ctx.baseContext
        }
        return (ctx as? Activity)?.window
    }

    fun showSoftKeyboard() {
        isFocusable = true
        isFocusableInTouchMode = true
        scrollToBottom()
        requestFocus()
        post {
            requestFocus()
            findActivityWindow()?.let { win ->
                WindowCompat.getInsetsController(win, this).show(WindowInsetsCompat.Type.ime())
            }
            val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
            imm?.showSoftInput(this, 0)
        }
    }

    fun hideSoftKeyboard() {
        if (composingPreview.isNotEmpty()) {
            composingPreview = ""
            invalidate()
        }
        findActivityWindow()?.let { win ->
            WindowCompat.getInsetsController(win, this).hide(WindowInsetsCompat.Type.ime())
        }
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        imm?.hideSoftInputFromWindow(windowToken, 0)
        clearFocus()
    }

    fun scrollToBottom() {
        scroller.forceFinished(true)
        removeCallbacks(flingRunnable)
        scrollRowOffset = 0
        verticalRemainderPx = 0f
        reportScrollUpState()
        invalidate()
    }

    /**
     * 任意线程可调。程序每隐藏 / 显示一次光标都会触发，大段输出里有成千上万次，
     * 必须合并成每帧一次，否则排队的任务会把主线程堵死（ANR）。
     */
    fun notifyContentChanged(resetToBottom: Boolean) {
        if (resetToBottom) pendingResetToBottom.set(true)
        if (contentChangePosted.compareAndSet(false, true)) postOnAnimation(contentChangeRunnable)
    }

    private fun updateMetrics() {
        val px = TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_SP,
            fontSizeSp,
            resources.displayMetrics,
        )
        textPaint.textSize = px
        textPaint.typeface = Typeface.MONOSPACE
        fallbackPaint.textSize = px
        fallbackPaint.typeface = Typeface.SANS_SERIF
        val measuredM = textPaint.measureText("M")
        fontWidth = if (measuredM > 1f) measuredM else px * 0.6f
        val fm = textPaint.fontMetrics
        val rawHeight = fm.descent - fm.ascent
        fontLineSpacing = max(8, ceil(rawHeight * 1.18f).toInt())
        fontAscent = -fm.ascent + (fontLineSpacing - rawHeight) * 0.5f
    }

    private fun computeGridSize(viewW: Int, viewH: Int): TerminalGridSize? {
        val availW = viewW - padH * 2f
        val availH = viewH - padV * 2f
        if (availW <= 0f || availH <= 0f || fontWidth <= 0f || fontLineSpacing <= 0) return null
        val cols = floor(availW / fontWidth).toInt().coerceIn(28, 300)
        val rows = floor(availH / fontLineSpacing.toFloat()).toInt().coerceIn(8, 160)
        return TerminalGridSize(
            cols = cols,
            rows = rows,
            cellW = max(1, fontWidth.roundToInt()),
            cellH = max(1, fontLineSpacing),
        )
    }

    private fun remeasureGridAndNotify() {
        val grid = computeGridSize(width, height) ?: return
        if (grid != lastMeasuredGrid) {
            lastMeasuredGrid = grid
            onGridSizeMeasured?.invoke(grid)
        }
    }

    private fun getWrappedEarlierLines(cols: Int): List<String> {
        val src = session?.getEarlierHistoryLines().orEmpty()
        if (src.isEmpty() || cols <= 0) return emptyList()
        if (src === cachedEarlierSource && cols == cachedEarlierCols) return cachedEarlierWrapped
        val out = ArrayList<String>(src.size)
        for (rawLine in src) {
            if (rawLine.isEmpty()) {
                out.add("")
                continue
            }
            var i = 0
            val len = rawLine.length
            var colWidth = 0
            var segStart = 0
            while (i < len) {
                val cp = rawLine.codePointAt(i)
                val charCount = Character.charCount(cp)
                val w = max(1, WcWidth.width(cp))
                if (colWidth + w > cols && i > segStart) {
                    out.add(rawLine.substring(segStart, i))
                    segStart = i
                    colWidth = 0
                }
                colWidth += w
                i += charCount
            }
            out.add(rawLine.substring(segStart, len))
        }
        cachedEarlierSource = src
        cachedEarlierCols = cols
        cachedEarlierWrapped = out
        return out
    }

    private fun currentLiveTranscriptRows(): Int {
        val s = session ?: return 0
        return s.withEmulator { em ->
            if (em.isAlternateBufferActive) 0 else em.screen.activeTranscriptRows
        }
    }

    private fun currentMaxTranscriptRows(): Int {
        val s = session ?: return 0
        val rows = viewGrid()?.rows ?: return 0
        return s.withEmulator { em -> buildFrame(em, scrollRowOffset + rows).maxOffset }
    }

    private fun viewGrid(): TerminalGridSize? = computeGridSize(width, height) ?: lastMeasuredGrid

    private fun reflowRow(em: TerminalEmulator, externalRow: Int): ReflowRow {
        val screen = em.screen
        val line = screen.allocateFullLineIfNecessary(screen.externalToInternalRow(externalRow))
        val cols = em.mColumns
        val cells = IntArray(cols) { ' '.code }
        val chars = line.mText
        var index = 0
        var col = 0
        while (index < line.spaceUsed && col < cols) {
            val code = Character.codePointAt(chars, index, line.spaceUsed)
            index += Character.charCount(code)
            val size = WcWidth.width(code)
            if (size <= 0) continue
            cells[col] = code
            if (size == 2 && col + 1 < cols) cells[col + 1] = 0
            col += size
        }
        // 行尾空白不算内容；带底色的空白（高亮条）要留着。
        var length = cols
        while (length > 0 && cells[length - 1] == ' '.code) {
            val style = line.getStyle(length - 1)
            val inverse = (TextStyle.decodeEffect(style) and TextStyle.CHARACTER_ATTRIBUTE_INVERSE) != 0
            if (inverse || TextStyle.decodeBackColor(style) != TextStyle.COLOR_INDEX_BACKGROUND) break
            length -= 1
        }
        return ReflowRow(cells, length, screen.getLineWrap(externalRow))
    }

    /** 必须在 withEmulator 里调用。终端尺寸和屏幕一致时，结果就是原画面。 */
    private fun buildFrame(em: TerminalEmulator, wantedOffset: Int): ViewFrame {
        val grid = viewGrid()
        val viewRows = grid?.rows ?: em.mRows
        val layoutCols = if (widthMode == TerminalWidthMode.RAW) em.mColumns else (grid?.cols ?: em.mColumns)
        val top = if (em.isAlternateBufferActive) 0 else -em.screen.activeTranscriptRows
        var bottom = em.mRows - 1
        // 对端的屏幕比这边高时，光标下面的空行不占位置。
        if (em.mRows > viewRows) {
            while (bottom > em.cursorRow && reflowRow(em, bottom).length == 0) bottom -= 1
        }
        val back = ReflowScrollback(top, bottom, layoutCols, em.cursorRow, em.cursorCol) { reflowRow(em, it) }
        val earlier = getWrappedEarlierLines(layoutCols)
        val offset = max(0, wantedOffset)
        back.ensure(offset + viewRows)
        val known = back.size + earlier.size
        val clamped = if (back.exhausted) min(offset, max(0, known - viewRows)) else offset
        val maxOffset = if (back.exhausted) max(0, known - viewRows) else offset + back.remainingRows + earlier.size
        val count = min(viewRows, max(0, known - clamped))
        val rows = ArrayList<ViewRow>(count)
        for (fromBottom in clamped + count - 1 downTo clamped) {
            rows.add(
                if (fromBottom < back.size) {
                    ViewRow(null, back.fromBottom(fromBottom))
                } else {
                    ViewRow(earlier.getOrNull(earlier.size - 1 - (fromBottom - back.size)).orEmpty(), null)
                },
            )
        }
        return ViewFrame(rows, clamped, maxOffset, layoutCols)
    }

    private fun maybeTriggerEarlierHistoryLoad() {
        val s = session ?: return
        val liveRows = currentLiveTranscriptRows()
        if (scrollRowOffset >= max(0, liveRows - 6)) {
            s.ensureEarlierHistoryLoaded()
        }
    }

    private fun drawEarlierHistoryLine(
        canvas: Canvas,
        line: String,
        baselineY: Float,
        viewVisibleColsStart: Int,
        viewVisibleColsEnd: Int,
        fgColor: Int,
    ) {
        if (line.isEmpty()) return
        val mutedColor = Color.argb(215, Color.red(fgColor), Color.green(fgColor), Color.blue(fgColor))
        textPaint.color = mutedColor
        textPaint.isFakeBoldText = false
        textPaint.textSkewX = 0f
        fallbackPaint.color = mutedColor
        fallbackPaint.isFakeBoldText = false
        fallbackPaint.textSkewX = 0f

        var col = 0
        var i = 0
        val len = line.length
        while (i < len && col < viewVisibleColsEnd) {
            val cp = line.codePointAt(i)
            val charCount = Character.charCount(cp)
            val charCols = max(1, WcWidth.width(cp))
            if (col + charCols <= viewVisibleColsStart) {
                col += charCols
                i += charCount
                continue
            }
            if (cp in 32..126 && charCols == 1) {
                val runStart = i
                val runStartCol = col
                i += 1
                col += 1
                while (i < len && col < viewVisibleColsEnd) {
                    val nc = line[i].code
                    if (nc !in 32..126) break
                    i += 1
                    col += 1
                }
                canvas.drawText(line, runStart, i, runStartCol * fontWidth, baselineY, textPaint)
            } else {
                val x = col * fontWidth
                val targetW = charCols * fontWidth
                val ch = line.substring(i, i + charCount)
                val paintToUse = if (textPaint.hasGlyph(ch)) textPaint else fallbackPaint
                val actualW = paintToUse.measureText(ch)
                if (actualW > targetW * 1.03f && actualW > 0f) {
                    canvas.save()
                    canvas.scale(targetW / actualW, 1f, x, baselineY)
                    canvas.drawText(ch, x, baselineY, paintToUse)
                    canvas.restore()
                } else {
                    canvas.drawText(ch, x, baselineY, paintToUse)
                }
                col += charCols
                i += charCount
            }
        }
    }

    /** 触点对应终端里哪一行文字、那一行的第几列。重排后要换算回原来的位置。 */
    private fun sourceAt(x: Float, y: Float): Pair<String, Int>? {
        val s = session ?: return null
        val screenRow = ((y - padV) / max(1, fontLineSpacing).toFloat()).toInt()
        val screenCol = ((x - padH + scrollXPx) / max(1f, fontWidth)).toInt()
        return s.withEmulator { em ->
            val viewRow = buildFrame(em, scrollRowOffset).rows.getOrNull(screenRow) ?: return@withEmulator null
            viewRow.history?.let { return@withEmulator it to screenCol }
            val segments = viewRow.line?.segments.orEmpty()
            val segment = segments.lastOrNull { it.displayCol <= screenCol } ?: segments.firstOrNull()
                ?: return@withEmulator null
            val row = segment.row
            if (row >= em.mRows || row < -em.screen.activeTranscriptRows) return@withEmulator null
            val text = em.screen.getSelectedText(0, row, em.mColumns - 1, row, true, true).orEmpty()
            text to segment.startCol + (screenCol - segment.displayCol)
        }
    }

    private fun extractRowTextAtY(y: Float): String = sourceAt(padH, y)?.first.orEmpty()

    private fun findUrlAtTouch(x: Float, y: Float): String? {
        val (rowText, tappedCol) = sourceAt(x, y) ?: return null
        if (!rowText.contains("http://") && !rowText.contains("https://")) return null
        if (tappedCol < 0) return null
        for (match in HTTP_URL_REGEX.findAll(rowText)) {
            val cleaned = cleanUrlCandidate(match.value)
            if (cleaned.length <= 8) continue
            val startCol = displayColumnsBefore(rowText, match.range.first)
            val endCol = startCol + displayColumnsOf(cleaned)
            if (tappedCol in (startCol - 1)..(endCol + 1)) {
                return cleaned
            }
        }
        return null
    }

    private fun displayColumnsBefore(text: String, endIndex: Int): Int {
        var cols = 0
        var i = 0
        val limit = min(text.length, endIndex)
        while (i < limit) {
            val cp = text.codePointAt(i)
            cols += max(1, WcWidth.width(cp))
            i += Character.charCount(cp)
        }
        return cols
    }

    private fun displayColumnsOf(text: String): Int = displayColumnsBefore(text, text.length)

    private fun maxHorizontalScrollPx(): Float {
        if (widthMode == TerminalWidthMode.FIT) return 0f
        val s = session ?: return 0f
        val cols = s.withEmulator { it.mColumns }
        val contentW = cols * fontWidth + padH * 2f
        return max(0f, contentW - width.toFloat())
    }

    private fun reportScrollUpState() {
        val up = scrollRowOffset > 0
        if (up != lastReportedScrolledUp) {
            lastReportedScrolledUp = up
            onScrolledUpChanged?.invoke(up)
        }
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        // 软键盘弹出导致高度缩小时，若原本在底部附近则保持贴底，确保终端原始输入框始终可见。
        if (oldh > 0 && h < oldh && scrollRowOffset <= 2) {
            scrollRowOffset = 0
            verticalRemainderPx = 0f
            reportScrollUpState()
        }
        remeasureGridAndNotify()
        scrollXPx = scrollXPx.coerceIn(0f, maxHorizontalScrollPx())
        invalidate()
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        scaleDetector.onTouchEvent(event)
        if (!scaleDetector.isInProgress) {
            gestureDetector.onTouchEvent(event)
        }
        return true
    }

    override fun onCheckIsTextEditor(): Boolean = true

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection {
        // 标准 TYPE_CLASS_TEXT 允许中文拼音/五笔/手写/语音输入法正常工作，
        // 组合态由内部 Editable 托管并就地显示在终端原始光标处，选词上屏后直发终端原始输入框。
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT
        outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_FULLSCREEN or EditorInfo.IME_ACTION_NONE
        outAttrs.contentMimeTypes = arrayOf("image/png", "image/jpeg", "image/webp", "image/gif", "image/*")
        return object : BaseInputConnection(this, true) {
            private var batchEditDepth = 0
            private var needsSelectionSync = false

            private fun updateComposingPreview(ed: Editable?) {
                val next = ed?.toString().orEmpty()
                if (next != composingPreview) {
                    composingPreview = next
                    invalidate()
                }
            }

            private fun notifySelectionResetIfIdle() {
                if (batchEditDepth > 0) {
                    needsSelectionSync = true
                    return
                }
                needsSelectionSync = false
                val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
                imm?.updateSelection(this@NativeTerminalCanvasView, 0, 0, -1, -1)
            }

            private fun syncEmptyEditable(ed: Editable) {
                ed.clear()
                Selection.setSelection(ed, 0)
                if (composingPreview.isNotEmpty()) {
                    composingPreview = ""
                    invalidate()
                }
                notifySelectionResetIfIdle()
            }

            override fun beginBatchEdit(): Boolean {
                batchEditDepth += 1
                return super.beginBatchEdit()
            }

            override fun endBatchEdit(): Boolean {
                val ok = super.endBatchEdit()
                if (batchEditDepth > 0) batchEditDepth -= 1
                if (batchEditDepth == 0 && needsSelectionSync) {
                    notifySelectionResetIfIdle()
                }
                return ok
            }

            private fun flushEditableToTerminal(ed: Editable) {
                if (ed.isEmpty()) return
                val text = ed.toString()
                syncEmptyEditable(ed)
                sendCommittedText(text)
            }

            override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean {
                val ok = super.setComposingText(text, newCursorPosition)
                updateComposingPreview(editable)
                return ok
            }

            override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
                val ed = editable
                // 先应用到内部 editable（自动替换当前正在拼写的 composing 拼音），再一次性发给终端并同步归零选区。
                val ok = super.commitText(text, newCursorPosition)
                if (ed != null && ed.isNotEmpty()) {
                    flushEditableToTerminal(ed)
                } else {
                    updateComposingPreview(ed)
                }
                return ok
            }

            override fun finishComposingText(): Boolean {
                val ok = super.finishComposingText()
                val ed = editable
                if (ed != null && ed.isNotEmpty()) {
                    flushEditableToTerminal(ed)
                } else {
                    updateComposingPreview(ed)
                }
                return ok
            }

            override fun performEditorAction(actionCode: Int): Boolean {
                editable?.let { ed ->
                    if (ed.isNotEmpty()) flushEditableToTerminal(ed)
                }
                session?.sendBytes(byteArrayOf(0x0D))
                scrollToBottom()
                return true
            }

            override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
                val ed = editable
                if (ed != null && ed.isNotEmpty()) {
                    val ok = super.deleteSurroundingText(beforeLength, afterLength)
                    updateComposingPreview(ed)
                    return ok
                }
                if (beforeLength > 0) {
                    session?.sendBytes(ByteArray(beforeLength) { 0x7F })
                    scrollToBottom()
                }
                return true
            }

            override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean {
                val ed = editable
                if (ed != null && ed.isNotEmpty()) {
                    val ok = super.deleteSurroundingTextInCodePoints(beforeLength, afterLength)
                    updateComposingPreview(ed)
                    return ok
                }
                if (beforeLength > 0) {
                    session?.sendBytes(ByteArray(beforeLength) { 0x7F })
                    scrollToBottom()
                }
                return true
            }

            override fun commitContent(
                inputContentInfo: InputContentInfo,
                flags: Int,
                opts: Bundle?,
            ): Boolean {
                val callback = onCommitImageUri ?: return false
                val grantPermission = (flags and InputConnection.INPUT_CONTENT_GRANT_READ_URI_PERMISSION) != 0
                if (grantPermission) {
                    val granted = runCatching { inputContentInfo.requestPermission() }.isSuccess
                    if (!granted) return false
                }
                val desc = inputContentInfo.description
                val mimeHint = (0 until desc.mimeTypeCount)
                    .map { desc.getMimeType(it) }
                    .firstOrNull { it.startsWith("image/", ignoreCase = true) }
                callback(inputContentInfo.contentUri, mimeHint) {
                    if (grantPermission) {
                        runCatching { inputContentInfo.releasePermission() }
                    }
                }
                return true
            }

            override fun sendKeyEvent(event: KeyEvent): Boolean {
                val ed = editable
                if (ed != null && ed.isNotEmpty()) {
                    if (event.action == KeyEvent.ACTION_DOWN && event.keyCode == KeyEvent.KEYCODE_ENTER) {
                        flushEditableToTerminal(ed)
                        session?.sendBytes(byteArrayOf(0x0D))
                        scrollToBottom()
                        return true
                    }
                    val ok = super.sendKeyEvent(event)
                    updateComposingPreview(ed)
                    return ok
                }
                if (event.action == KeyEvent.ACTION_DOWN) {
                    return handleDirectKeyDown(event.keyCode, event)
                }
                return true
            }
        }
    }

    private fun sendCommittedText(raw: String) {
        if (raw.isEmpty()) return
        if (ctrlArmed && raw.length == 1) {
            val ctrlByte = mapCtrlCharToByte(raw[0])
            if (ctrlByte != null) {
                ctrlArmed = false
                onCtrlArmedChanged?.invoke(false)
                session?.sendBytes(byteArrayOf(ctrlByte))
                scrollToBottom()
                return
            }
        }
        val normalized = raw.replace("\r\n", "\r").replace("\n", "\r")
        session?.sendBytes(normalized.toByteArray(Charsets.UTF_8))
        scrollToBottom()
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (handleDirectKeyDown(keyCode, event)) return true
        return super.onKeyDown(keyCode, event)
    }

    private fun handleDirectKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        val s = session ?: return false
        val appCursor = s.withEmulator { it.isCursorKeysApplicationMode }
        val appKeypad = s.withEmulator { it.isKeypadApplicationMode }
        var keyMod = 0
        val useArmedCtrl = ctrlArmed
        if (event.isCtrlPressed || useArmedCtrl) keyMod = keyMod or KeyHandler.KEYMOD_CTRL
        if (event.isAltPressed) keyMod = keyMod or KeyHandler.KEYMOD_ALT
        if (event.isShiftPressed) keyMod = keyMod or KeyHandler.KEYMOD_SHIFT

        val mapped = KeyHandler.getCode(keyCode, keyMod, appCursor, appKeypad)
        if (mapped != null) {
            if (useArmedCtrl) {
                ctrlArmed = false
                onCtrlArmedChanged?.invoke(false)
            }
            s.sendBytes(mapped.toByteArray(Charsets.UTF_8))
            scrollToBottom()
            return true
        }
        val unicode = event.unicodeChar
        if (unicode != 0) {
            if (useArmedCtrl) {
                val ctrlByte = mapCtrlCharToByte(unicode.toChar())
                if (ctrlByte != null) {
                    ctrlArmed = false
                    onCtrlArmedChanged?.invoke(false)
                    s.sendBytes(byteArrayOf(ctrlByte))
                    scrollToBottom()
                    return true
                }
            }
            val str = String(Character.toChars(unicode))
            s.sendBytes(str.toByteArray(Charsets.UTF_8))
            scrollToBottom()
            return true
        }
        return false
    }

    private fun alignToCellStart(lineObj: TerminalRow, startCol: Int): Int {
        if (startCol <= 0) return 0
        // 若 startCol 落在前一个宽字符的第 2 列，两者 findStartOfColumn 指向同一字符起点，退回左半格。
        return if (lineObj.findStartOfColumn(startCol) == lineObj.findStartOfColumn(startCol - 1)) {
            startCol - 1
        } else {
            startCol
        }
    }

    override fun onDraw(canvas: Canvas) {
        val w = width.toFloat()
        val h = height.toFloat()
        if (w <= 0f || h <= 0f) return

        // 严禁使用 canvas.drawColor()：在 Compose AndroidView 硬件画布中 drawColor 会越界覆盖父容器顶部导航栏！
        canvas.save()
        canvas.clipRect(0f, 0f, w, h)
        bgPaint.color = theme.background.toArgb()
        canvas.drawRect(0f, 0f, w, h, bgPaint)

        val s = session
        if (s == null) {
            canvas.restore()
            return
        }
        s.withEmulator { em ->
            val screen = em.screen
            val palette = em.mColors.mCurrentColors
            val rows = em.mRows
            val cols = em.mColumns
            if (rows <= 0 || cols <= 0) return@withEmulator

            val liveTranscript = if (em.isAlternateBufferActive) 0 else screen.activeTranscriptRows
            val frame = buildFrame(em, scrollRowOffset)
            val totalScrollRows = frame.maxOffset
            val clampedOffset = frame.offset
            scrollRowOffset = clampedOffset

            val reverseVideo = em.isReverseVideo
            val cursorRow = em.cursorRow
            val cursorCol = em.cursorCol
            val cursorVisible = em.shouldCursorBeVisible() && clampedOffset == 0
            val cursorStyle = em.cursorStyle

            val baseBgColor = resolveColor(TextStyle.COLOR_INDEX_BACKGROUND, palette)
            val baseFgColor = resolveColor(TextStyle.COLOR_INDEX_FOREGROUND, palette)
            val cursorColor = resolveColor(TextStyle.COLOR_INDEX_CURSOR, palette)

            canvas.save()
            canvas.translate(padH - scrollXPx, padV)

            val screenColsStart = max(0, floor((scrollXPx - padH) / fontWidth).toInt() - 1)
            val screenColsEnd = min(frame.layoutCols, ceil((scrollXPx + width) / fontWidth).toInt() + 1)

            for ((screenRow, viewRow) in frame.rows.withIndex()) {
                val rowTopY = (screenRow * fontLineSpacing).toFloat()
                val rowBottomY = rowTopY + fontLineSpacing
                val baselineY = rowTopY + fontAscent

                val history = viewRow.history
                if (history != null) {
                    drawEarlierHistoryLine(
                        canvas = canvas,
                        line = history,
                        baselineY = baselineY,
                        viewVisibleColsStart = screenColsStart,
                        viewVisibleColsEnd = screenColsEnd,
                        fgColor = baseFgColor,
                    )
                    continue
                }

                // 一行屏幕可能由几段拼成（压缩掉的留白、软换行接上的下一行）：每段平移到它的位置上画。
                for (segment in viewRow.line?.segments.orEmpty()) {
                val externalRow = segment.row
                if (externalRow < -liveTranscript || externalRow >= rows) continue
                val shift = segment.displayCol - segment.startCol
                val viewVisibleColsStart = max(segment.startCol, screenColsStart - shift)
                val viewVisibleColsEnd = min(min(segment.endCol, cols), screenColsEnd - shift)
                if (viewVisibleColsStart >= viewVisibleColsEnd) continue
                canvas.save()
                canvas.translate(shift * fontWidth, 0f)

                val internalRow = screen.externalToInternalRow(externalRow)
                val lineObj = screen.allocateFullLineIfNecessary(internalRow)
                val lineChars = lineObj.mText
                val spaceUsed = lineObj.spaceUsed
                val rowStartCol = alignToCellStart(lineObj, viewVisibleColsStart)

                // Pass 1: 按真实字符列宽（charCols = 1 或 2）步进绘制背景，
                // 避免 TerminalRow.setChar 未写双宽字符右半格 mStyle[col+1] 导致的黑白斑马缝。
                var bgRunStart = -1
                var bgRunEnd = -1
                var bgRunColor = 0
                var bgCol = rowStartCol
                while (bgCol < viewVisibleColsEnd) {
                    val startIdx = lineObj.findStartOfColumn(bgCol)
                    val charCols = if (startIdx < spaceUsed) {
                        val fc = lineChars[startIdx]
                        val cp = if (Character.isHighSurrogate(fc) && startIdx + 1 < spaceUsed) {
                            Character.toCodePoint(fc, lineChars[startIdx + 1])
                        } else {
                            fc.code
                        }
                        max(1, WcWidth.width(cp))
                    } else {
                        1
                    }
                    val cellEndCol = min(viewVisibleColsEnd, bgCol + charCols)
                    val style = lineObj.getStyle(bgCol)
                    val effect = TextStyle.decodeEffect(style)
                    var fg = resolveColor(TextStyle.decodeForeColor(style), palette)
                    var bg = resolveColor(TextStyle.decodeBackColor(style), palette)
                    val inverse = ((effect and TextStyle.CHARACTER_ATTRIBUTE_INVERSE) != 0) xor reverseVideo
                    if (inverse) {
                        val tmp = fg
                        fg = bg
                        bg = tmp
                    }
                    val needsBg = bg != baseBgColor
                    if (needsBg) {
                        if (bgRunStart == -1) {
                            bgRunStart = bgCol
                            bgRunEnd = cellEndCol
                            bgRunColor = bg
                        } else if (bg == bgRunColor && bgCol == bgRunEnd) {
                            bgRunEnd = cellEndCol
                        } else {
                            bgPaint.color = bgRunColor
                            canvas.drawRect(bgRunStart * fontWidth, rowTopY, bgRunEnd * fontWidth, rowBottomY, bgPaint)
                            bgRunStart = bgCol
                            bgRunEnd = cellEndCol
                            bgRunColor = bg
                        }
                    } else if (bgRunStart != -1) {
                        bgPaint.color = bgRunColor
                        canvas.drawRect(bgRunStart * fontWidth, rowTopY, bgRunEnd * fontWidth, rowBottomY, bgPaint)
                        bgRunStart = -1
                        bgRunEnd = -1
                    }
                    bgCol = cellEndCol
                }
                if (bgRunStart != -1) {
                    bgPaint.color = bgRunColor
                    canvas.drawRect(bgRunStart * fontWidth, rowTopY, bgRunEnd * fontWidth, rowBottomY, bgPaint)
                }

                // 光标绘制（Block / Underline / Bar）。
                val rowHasCursor = cursorVisible && externalRow == cursorRow &&
                    cursorCol >= segment.startCol && cursorCol < segment.endCol
                if (rowHasCursor) {
                    val cx = cursorCol * fontWidth
                    cursorPaint.color = cursorColor
                    when (cursorStyle) {
                        TerminalEmulator.TERMINAL_CURSOR_STYLE_UNDERLINE -> {
                            val h = max(2f, fontLineSpacing * 0.12f)
                            canvas.drawRect(cx, rowBottomY - h, cx + fontWidth, rowBottomY, cursorPaint)
                        }
                        TerminalEmulator.TERMINAL_CURSOR_STYLE_BAR -> {
                            val w = max(2f, fontWidth * 0.18f)
                            canvas.drawRect(cx, rowTopY, cx + w, rowBottomY, cursorPaint)
                        }
                        else -> {
                            canvas.drawRect(cx, rowTopY, cx + fontWidth, rowBottomY, cursorPaint)
                        }
                    }
                }

                // Pass 2: 绘制字符（纯 ASCII 合批 + TUI 符号矢量自绘 + 非 ASCII 严密按列锚定与字体回退）。
                var col = rowStartCol
                while (col < viewVisibleColsEnd) {
                    val startIdx = lineObj.findStartOfColumn(col)
                    if (startIdx >= spaceUsed) break

                    val style = lineObj.getStyle(col)
                    val effect = TextStyle.decodeEffect(style)
                    val firstChar = lineChars[startIdx]
                    val highSurrogate = Character.isHighSurrogate(firstChar) && startIdx + 1 < spaceUsed
                    val codePoint = if (highSurrogate) {
                        Character.toCodePoint(firstChar, lineChars[startIdx + 1])
                    } else {
                        firstChar.code
                    }
                    val charCols = max(1, WcWidth.width(codePoint))

                    var cellEnd = startIdx + if (highSurrogate) 2 else 1
                    while (cellEnd < spaceUsed) {
                        val nc = lineChars[cellEnd]
                        val nHigh = Character.isHighSurrogate(nc) && cellEnd + 1 < spaceUsed
                        val nCp = if (nHigh) Character.toCodePoint(nc, lineChars[cellEnd + 1]) else nc.code
                        if (WcWidth.width(nCp) > 0) break
                        cellEnd += if (nHigh) 2 else 1
                    }

                    val invisible = (effect and TextStyle.CHARACTER_ATTRIBUTE_INVISIBLE) != 0
                    if (invisible || (codePoint == ' '.code && cellEnd == startIdx + 1 &&
                            (effect and (TextStyle.CHARACTER_ATTRIBUTE_UNDERLINE or TextStyle.CHARACTER_ATTRIBUTE_STRIKETHROUGH)) == 0)
                    ) {
                        col += charCols
                        continue
                    }

                    val isBlockCursorHere = rowHasCursor && col == cursorCol &&
                        cursorStyle == TerminalEmulator.TERMINAL_CURSOR_STYLE_BLOCK
                    val fgColor = resolveFinalForeground(style, effect, reverseVideo, isBlockCursorHere, baseFgColor, baseBgColor, palette)
                    applyTextPaintStyle(textPaint, effect, fgColor)

                    val isSimpleAscii = codePoint in 32..126 && charCols == 1 && cellEnd == startIdx + 1 && !isBlockCursorHere
                    if (isSimpleAscii) {
                        var runEndCol = col + 1
                        var runEndIdx = cellEnd
                        while (runEndCol < viewVisibleColsEnd && runEndIdx < spaceUsed) {
                            if (rowHasCursor && runEndCol == cursorCol && cursorStyle == TerminalEmulator.TERMINAL_CURSOR_STYLE_BLOCK) break
                            if (lineObj.getStyle(runEndCol) != style) break
                            val nextIdx = lineObj.findStartOfColumn(runEndCol)
                            if (nextIdx != runEndIdx || nextIdx >= spaceUsed) break
                            val c = lineChars[nextIdx]
                            if (c.code !in 32..126) break
                            if (nextIdx + 1 < spaceUsed) {
                                val peek = lineChars[nextIdx + 1]
                                val pHigh = Character.isHighSurrogate(peek) && nextIdx + 2 < spaceUsed
                                val pCp = if (pHigh) Character.toCodePoint(peek, lineChars[nextIdx + 2]) else peek.code
                                if (WcWidth.width(pCp) <= 0) break
                            }
                            runEndCol += 1
                            runEndIdx += 1
                        }
                        val x = col * fontWidth
                        canvas.drawText(lineChars, startIdx, runEndIdx - startIdx, x, baselineY, textPaint)
                        drawDecorations(canvas, effect, x, (runEndCol - col) * fontWidth, rowTopY, rowBottomY, baselineY)
                        col = runEndCol
                    } else {
                        val x = col * fontWidth
                        val targetWidth = charCols * fontWidth
                        val len = cellEnd - startIdx
                        val drewVector = (len == 1) && drawVectorSymbolIfSupported(
                            canvas = canvas,
                            codePoint = codePoint,
                            x = x,
                            rowTopY = rowTopY,
                            targetWidth = targetWidth,
                            rowHeight = fontLineSpacing.toFloat(),
                            color = fgColor,
                        )
                        if (!drewVector) {
                            val cellText = String(lineChars, startIdx, len)
                            val paintToUse = if (textPaint.hasGlyph(cellText)) {
                                textPaint
                            } else {
                                applyTextPaintStyle(fallbackPaint, effect, fgColor)
                                fallbackPaint
                            }
                            val actualWidth = paintToUse.measureText(lineChars, startIdx, len)
                            if (actualWidth > targetWidth * 1.03f && actualWidth > 0f) {
                                val scaleX = targetWidth / actualWidth
                                canvas.save()
                                canvas.scale(scaleX, 1f, x, baselineY)
                                canvas.drawText(lineChars, startIdx, len, x, baselineY, paintToUse)
                                canvas.restore()
                            } else {
                                canvas.drawText(lineChars, startIdx, len, x, baselineY, paintToUse)
                            }
                        }
                        drawDecorations(canvas, effect, x, targetWidth, rowTopY, rowBottomY, baselineY)
                        col += charCols
                    }
                }
                canvas.restore()
                }
            }

            // 输入法正在拼写中文（composing）时，就地绘制在终端原始光标处，选词后直接落入终端原输入框。
            val composing = composingPreview
            val cursorAt = if (composing.isNotEmpty() && clampedOffset == 0) frame.locate(cursorRow, cursorCol) else null
            if (cursorAt != null) {
                val cx = cursorAt.second * fontWidth
                val cyTop = (cursorAt.first * fontLineSpacing).toFloat()
                val cyBottom = cyTop + fontLineSpacing
                val cBaseline = cyTop + fontAscent
                fallbackPaint.color = baseFgColor
                fallbackPaint.isFakeBoldText = false
                fallbackPaint.textSkewX = 0f
                val previewW = max(fontWidth, fallbackPaint.measureText(composing))
                bgPaint.color = baseBgColor
                canvas.drawRect(cx, cyTop, cx + previewW + dp(4f), cyBottom, bgPaint)
                canvas.drawText(composing, cx + dp(2f), cBaseline, fallbackPaint)
                cursorPaint.color = cursorColor
                val ulH = max(2f, fontLineSpacing * 0.1f)
                canvas.drawRect(cx, cyBottom - ulH, cx + previewW + dp(4f), cyBottom, cursorPaint)
            }

            canvas.restore()

            // 右侧绘制细长竖向滚动指示条，反馈当前所在历史位置。
            if (totalScrollRows > 0 && (clampedOffset > 0 || !scroller.isFinished)) {
                val trackH = max(dp(24f), height - dp(16f))
                val shownRows = max(1, frame.rows.size)
                val totalVisibleAndHistory = (shownRows + totalScrollRows).toFloat()
                val thumbH = max(dp(22f), trackH * (shownRows.toFloat() / totalVisibleAndHistory))
                // clampedOffset == 0 在最底部（progress = 1f），clampedOffset == totalScrollRows 在最顶部（progress = 0f）。
                val progress = 1f - (clampedOffset.toFloat() / totalScrollRows.toFloat()).coerceIn(0f, 1f)
                val top = dp(8f) + (trackH - thumbH) * progress
                val barW = dp(3f)
                scrollIndicatorPaint.color = if (theme.isDark) 0x66FFFFFF else 0x55000000
                canvas.drawRoundRect(
                    width - barW - dp(2.5f),
                    top,
                    width - dp(2.5f),
                    top + thumbH,
                    barW,
                    barW,
                    scrollIndicatorPaint,
                )
            }

            // 宽屏模式下底部绘制柔和水平滚动进度条。
            val maxX = maxHorizontalScrollPx()
            if (maxX > 1f) {
                val trackW = width - dp(24f)
                val ratio = (width.toFloat() / (width.toFloat() + maxX)).coerceIn(0.15f, 0.9f)
                val thumbW = trackW * ratio
                val progress = (scrollXPx / maxX).coerceIn(0f, 1f)
                val left = dp(12f) + (trackW - thumbW) * progress
                val barH = dp(2.5f)
                scrollIndicatorPaint.color = if (theme.isDark) 0x55FFFFFF else 0x44000000
                canvas.drawRoundRect(
                    left,
                    height - barH - dp(2f),
                    left + thumbW,
                    height - dp(2f),
                    barH,
                    barH,
                    scrollIndicatorPaint,
                )
            }
        }
        canvas.restore()
    }

    /**
     * 对 Claude Code / Codex / 现代 TUI 高频使用但 Android 默认等宽字体常缺失的技术符号与框线做矢量自绘。
     */
    private fun drawVectorSymbolIfSupported(
        canvas: Canvas,
        codePoint: Int,
        x: Float,
        rowTopY: Float,
        targetWidth: Float,
        rowHeight: Float,
        color: Int,
    ): Boolean {
        val cx = x + targetWidth * 0.5f
        val cy = rowTopY + rowHeight * 0.5f
        val strokeThin = max(1.2f, fontWidth * 0.12f)
        val strokeHeavy = max(2f, fontWidth * 0.22f)

        symbolPaint.color = color
        symbolPaint.strokeCap = Paint.Cap.SQUARE

        when (codePoint) {
            // 实心圆点（⏺ U+23FA / ● U+25CF / • U+2022）
            0x23FA, 0x25CF, 0x2022 -> {
                symbolPaint.style = Paint.Style.FILL
                val r = if (codePoint == 0x2022) min(targetWidth, rowHeight) * 0.18f else min(targetWidth, rowHeight) * 0.28f
                canvas.drawCircle(cx, cy, r, symbolPaint)
                return true
            }
            // 空心圆（○ U+25CB / ◯ U+25EF）
            0x25CB, 0x25EF -> {
                symbolPaint.style = Paint.Style.STROKE
                symbolPaint.strokeWidth = strokeThin
                canvas.drawCircle(cx, cy, min(targetWidth, rowHeight) * 0.28f, symbolPaint)
                return true
            }
            // 右三角（⏵ U+23F5 / ▶ U+25B6 / ▸ U+25B8）
            0x23F5, 0x25B6, 0x25B8 -> {
                symbolPaint.style = Paint.Style.FILL
                val r = min(targetWidth, rowHeight) * 0.28f
                symbolPath.reset()
                symbolPath.moveTo(cx - r * 0.65f, cy - r)
                symbolPath.lineTo(cx + r * 0.95f, cy)
                symbolPath.lineTo(cx - r * 0.65f, cy + r)
                symbolPath.close()
                canvas.drawPath(symbolPath, symbolPaint)
                return true
            }
            // 左三角（⏴ U+23F4 / ◀ U+25C0 / ◂ U+25C2）
            0x23F4, 0x25C0, 0x25C2 -> {
                symbolPaint.style = Paint.Style.FILL
                val r = min(targetWidth, rowHeight) * 0.28f
                symbolPath.reset()
                symbolPath.moveTo(cx + r * 0.65f, cy - r)
                symbolPath.lineTo(cx - r * 0.95f, cy)
                symbolPath.lineTo(cx + r * 0.65f, cy + r)
                symbolPath.close()
                canvas.drawPath(symbolPath, symbolPaint)
                return true
            }
            // 上三角（⏶ U+23F6 / ▲ U+25B2 / ▴ U+25B4）
            0x23F6, 0x25B2, 0x25B4 -> {
                symbolPaint.style = Paint.Style.FILL
                val r = min(targetWidth, rowHeight) * 0.28f
                symbolPath.reset()
                symbolPath.moveTo(cx, cy - r * 0.85f)
                symbolPath.lineTo(cx + r, cy + r * 0.7f)
                symbolPath.lineTo(cx - r, cy + r * 0.7f)
                symbolPath.close()
                canvas.drawPath(symbolPath, symbolPaint)
                return true
            }
            // 下三角（⏷ U+23F7 / ▼ U+25BC / ▾ U+25BE）
            0x23F7, 0x25BC, 0x25BE -> {
                symbolPaint.style = Paint.Style.FILL
                val r = min(targetWidth, rowHeight) * 0.28f
                symbolPath.reset()
                symbolPath.moveTo(cx - r, cy - r * 0.7f)
                symbolPath.lineTo(cx + r, cy - r * 0.7f)
                symbolPath.lineTo(cx, cy + r * 0.85f)
                symbolPath.close()
                canvas.drawPath(symbolPath, symbolPaint)
                return true
            }
            // 左下折角（⎿ U+23BF / └ U+2514 / ╰ U+2570）
            0x23BF, 0x2514, 0x2570 -> {
                symbolPaint.style = Paint.Style.STROKE
                symbolPaint.strokeWidth = strokeThin
                canvas.drawLine(cx, rowTopY, cx, cy, symbolPaint)
                canvas.drawLine(cx, cy, x + targetWidth, cy, symbolPaint)
                return true
            }
            // 横线（─ U+2500 / ━ U+2501）
            0x2500, 0x2501 -> {
                symbolPaint.style = Paint.Style.STROKE
                symbolPaint.strokeWidth = if (codePoint == 0x2501) strokeHeavy else strokeThin
                canvas.drawLine(x, cy, x + targetWidth, cy, symbolPaint)
                return true
            }
            // 竖线（│ U+2502 / ┃ U+2503）
            0x2502, 0x2503 -> {
                symbolPaint.style = Paint.Style.STROKE
                symbolPaint.strokeWidth = if (codePoint == 0x2503) strokeHeavy else strokeThin
                canvas.drawLine(cx, rowTopY, cx, rowTopY + rowHeight, symbolPaint)
                return true
            }
            // 其余常用框线拐角与十字
            0x250C, 0x256D -> { // ┌ ╭
                symbolPaint.style = Paint.Style.STROKE
                symbolPaint.strokeWidth = strokeThin
                canvas.drawLine(cx, cy, x + targetWidth, cy, symbolPaint)
                canvas.drawLine(cx, cy, cx, rowTopY + rowHeight, symbolPaint)
                return true
            }
            0x2510, 0x256E -> { // ┐ ╮
                symbolPaint.style = Paint.Style.STROKE
                symbolPaint.strokeWidth = strokeThin
                canvas.drawLine(x, cy, cx, cy, symbolPaint)
                canvas.drawLine(cx, cy, cx, rowTopY + rowHeight, symbolPaint)
                return true
            }
            0x2518, 0x256F -> { // ┘ ╯
                symbolPaint.style = Paint.Style.STROKE
                symbolPaint.strokeWidth = strokeThin
                canvas.drawLine(x, cy, cx, cy, symbolPaint)
                canvas.drawLine(cx, rowTopY, cx, cy, symbolPaint)
                return true
            }
            0x251C -> { // ├
                symbolPaint.style = Paint.Style.STROKE
                symbolPaint.strokeWidth = strokeThin
                canvas.drawLine(cx, rowTopY, cx, rowTopY + rowHeight, symbolPaint)
                canvas.drawLine(cx, cy, x + targetWidth, cy, symbolPaint)
                return true
            }
            0x2524 -> { // ┤
                symbolPaint.style = Paint.Style.STROKE
                symbolPaint.strokeWidth = strokeThin
                canvas.drawLine(cx, rowTopY, cx, rowTopY + rowHeight, symbolPaint)
                canvas.drawLine(x, cy, cx, cy, symbolPaint)
                return true
            }
            0x252C -> { // ┬
                symbolPaint.style = Paint.Style.STROKE
                symbolPaint.strokeWidth = strokeThin
                canvas.drawLine(x, cy, x + targetWidth, cy, symbolPaint)
                canvas.drawLine(cx, cy, cx, rowTopY + rowHeight, symbolPaint)
                return true
            }
            0x2534 -> { // ┴
                symbolPaint.style = Paint.Style.STROKE
                symbolPaint.strokeWidth = strokeThin
                canvas.drawLine(x, cy, x + targetWidth, cy, symbolPaint)
                canvas.drawLine(cx, rowTopY, cx, cy, symbolPaint)
                return true
            }
            0x253C -> { // ┼
                symbolPaint.style = Paint.Style.STROKE
                symbolPaint.strokeWidth = strokeThin
                canvas.drawLine(x, cy, x + targetWidth, cy, symbolPaint)
                canvas.drawLine(cx, rowTopY, cx, rowTopY + rowHeight, symbolPaint)
                return true
            }
            // 进度块（█ ▓ ▒ ░）
            0x2588, 0x2593, 0x2592, 0x2591 -> {
                symbolPaint.style = Paint.Style.FILL
                val alpha = when (codePoint) {
                    0x2588 -> 255
                    0x2593 -> 195
                    0x2592 -> 130
                    else -> 72
                }
                symbolPaint.color = Color.argb(alpha, Color.red(color), Color.green(color), Color.blue(color))
                canvas.drawRect(x, rowTopY + rowHeight * 0.1f, x + targetWidth, rowTopY + rowHeight * 0.9f, symbolPaint)
                return true
            }
            else -> return false
        }
    }

    private fun resolveColor(encoded: Int, palette: IntArray): Int {
        if ((encoded and 0xFF000000.toInt()) == 0xFF000000.toInt()) return encoded
        return if (encoded in palette.indices) palette[encoded] else palette[TextStyle.COLOR_INDEX_FOREGROUND]
    }

    private fun resolveFinalForeground(
        style: Long,
        effect: Int,
        reverseVideo: Boolean,
        isBlockCursor: Boolean,
        baseFg: Int,
        baseBg: Int,
        palette: IntArray,
    ): Int {
        if (isBlockCursor) return baseBg
        var rawFore = TextStyle.decodeForeColor(style)
        val rawBack = TextStyle.decodeBackColor(style)
        val bold = (effect and TextStyle.CHARACTER_ATTRIBUTE_BOLD) != 0
        if (bold && rawFore in 0..7) {
            rawFore += 8
        }
        var fg = resolveColor(rawFore, palette)
        val bg = resolveColor(rawBack, palette)
        val inverse = ((effect and TextStyle.CHARACTER_ATTRIBUTE_INVERSE) != 0) xor reverseVideo
        if (inverse) fg = bg
        if ((effect and TextStyle.CHARACTER_ATTRIBUTE_DIM) != 0) {
            fg = Color.argb(170, Color.red(fg), Color.green(fg), Color.blue(fg))
        }
        return if (fg == 0) baseFg else fg
    }

    private fun applyTextPaintStyle(paint: Paint, effect: Int, fgColor: Int) {
        paint.color = fgColor
        paint.isFakeBoldText = (effect and TextStyle.CHARACTER_ATTRIBUTE_BOLD) != 0
        paint.textSkewX = if ((effect and TextStyle.CHARACTER_ATTRIBUTE_ITALIC) != 0) -0.22f else 0f
    }

    private fun drawDecorations(
        canvas: Canvas,
        effect: Int,
        x: Float,
        widthPx: Float,
        rowTopY: Float,
        rowBottomY: Float,
        baselineY: Float,
    ) {
        if ((effect and TextStyle.CHARACTER_ATTRIBUTE_UNDERLINE) != 0) {
            val y = min(rowBottomY - 1f, baselineY + max(1.5f, fontLineSpacing * 0.08f))
            textPaint.strokeWidth = max(1f, fontLineSpacing * 0.06f)
            canvas.drawLine(x, y, x + widthPx, y, textPaint)
        }
        if ((effect and TextStyle.CHARACTER_ATTRIBUTE_STRIKETHROUGH) != 0) {
            val y = rowTopY + fontLineSpacing * 0.52f
            textPaint.strokeWidth = max(1f, fontLineSpacing * 0.06f)
            canvas.drawLine(x, y, x + widthPx, y, textPaint)
        }
    }
}
