package ai.youbrain.mobile.ui.terminal

import ai.youbrain.mobile.net.UpstreamWs
import ai.youbrain.mobile.net.UpstreamWsListener
import com.termux.terminal.TerminalEmulator
import com.termux.terminal.TerminalOutput
import com.termux.terminal.TerminalSession
import com.termux.terminal.TerminalSessionClient
import com.termux.terminal.TextStyle
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.ByteArrayOutputStream

data class TerminalGridSize(
    val cols: Int,
    val rows: Int,
    val cellW: Int,
    val cellH: Int,
)

enum class TerminalConnectionStatus {
    CONNECTING,
    READY,
    DISCONNECTED,
    EXITED,
    ERROR,
}

data class TerminalSessionSnapshot(
    val status: TerminalConnectionStatus = TerminalConnectionStatus.CONNECTING,
    val detail: String = "",
    val warning: String = "",
    val leaseHolder: String = "",
    val revealed: Boolean = false,
    val replayBytesReceived: Int = 0,
    val reconnecting: Boolean = false,
    val earlierHistoryLoading: Boolean = false,
    val earlierHistoryLoaded: Boolean = false,
    val earlierHistoryLineCount: Int = 0,
    val isDark: Boolean = true,
)

/**
 * 流式过滤 Termux v0.118.1 不支持的 Kitty 键盘协议私有 CSI 序列（CSI [<=>?] ... u）：
 * Termux v0.118.1 不认识 `<` / `=` 前缀，遇到 `\x1b[<u` 会在 `<` 处中止转义并把尾巴 `u` 当成普通字符画在光标处。
 * 支持跨分包边界的状态机过滤，标准 CSI（含无前缀的 `CSI u` 恢复光标、`CSI ? 1049 h` 等）原样透传。
 */
internal class KittyCsiSanitizer {
    private enum class State { NORMAL, ESC, CSI, PRIVATE_BODY }

    private var state = State.NORMAL
    private val pending = ByteArrayOutputStream(32)

    fun reset() {
        state = State.NORMAL
        pending.reset()
    }

    fun filter(input: ByteArray, offset: Int = 0, length: Int = input.size): ByteArray {
        if (length <= 0) return ByteArray(0)
        val out = ByteArrayOutputStream(length)
        val end = offset + length
        var i = offset
        while (i < end) {
            val b = input[i].toInt() and 0xFF
            when (state) {
                State.NORMAL -> {
                    if (b == 0x1B) {
                        state = State.ESC
                    } else {
                        out.write(b)
                    }
                    i += 1
                }
                State.ESC -> {
                    if (b == '['.code) {
                        state = State.CSI
                        i += 1
                    } else {
                        out.write(0x1B)
                        state = State.NORMAL
                        // 重新按 NORMAL 处理当前字节（可能是连续的 0x1B）
                    }
                }
                State.CSI -> {
                    if (b == '<'.code || b == '='.code || b == '>'.code || b == '?'.code) {
                        pending.reset()
                        pending.write(0x1B)
                        pending.write('['.code)
                        pending.write(b)
                        state = State.PRIVATE_BODY
                        i += 1
                    } else {
                        out.write(0x1B)
                        out.write('['.code)
                        state = State.NORMAL
                        // 当前字节留给 NORMAL 处理（避免吞掉紧随其后的 ESC）
                    }
                }
                State.PRIVATE_BODY -> {
                    if (b in 0x20..0x3F && pending.size() < 40) {
                        pending.write(b)
                        i += 1
                    } else if (b in 0x40..0x7E) {
                        if (b == 'u'.code) {
                            // 命中 Kitty 键盘协议 CSI [<=>?] ... u：整条静默吞掉
                            pending.reset()
                        } else {
                            // 普通私有 CSI（如 ?1049h、?25l、>c 等）：完整原样放行
                            val buf = pending.toByteArray()
                            out.write(buf, 0, buf.size)
                            out.write(b)
                            pending.reset()
                        }
                        state = State.NORMAL
                        i += 1
                    } else {
                        // 异常中断或超长：原样吐出并回到 NORMAL
                        val buf = pending.toByteArray()
                        out.write(buf, 0, buf.size)
                        pending.reset()
                        state = State.NORMAL
                    }
                }
            }
        }
        return out.toByteArray()
    }
}

/**
 * 原生终端会话控制器：
 * - 首屏仅拉取极小尾部回放（24 KB，gzip 后约 2~4 KB），收到 `replayEnd`/`lease`/`live` 即刻停在底部最新画面与原始输入框。
 * - 更早的历史在亮屏后后台静默拉取（或向上滚动到顶时按需触发），无缝拼接到画布上方可滚动区域，不卡首屏、不打断输入。
 * - 内置 Kitty CSI 流式过滤器消除 `> u` 残留字符；回放解析期间严格锁定 `replaying = true` 防止查询应答泄漏。
 * - 内置 4 分钟轻保活（防止静置被服务端 10 分钟清理）与断线无感自动重连（保留当前屏幕不黑屏）。
 */
class NativeTerminalSession(
    private val scope: CoroutineScope,
    private val pane: Int,
    private val initialSize: TerminalGridSize,
    private val isDarkInitial: Boolean,
    private val openSocket: suspend (UpstreamWsListener) -> UpstreamWs,
    private val onStateChanged: (TerminalSessionSnapshot) -> Unit,
    private val onScreenDirty: (scrollToBottom: Boolean) -> Unit,
    private val maxReplayBytes: Int = MOBILE_MAX_REPLAY_BYTES,
    private val fetchEarlierScreen: (suspend (lines: Int) -> Result<String>)? = null,
) {
    companion object {
        /** 首屏只要最底部最新约 24 KB（gzip 后通常 2~4 KB，一帧直达，秒开停在底部）。 */
        const val MOBILE_MAX_REPLAY_BYTES = 24 * 1024
        private const val TRANSCRIPT_ROWS = 2_000
        private const val EARLIER_SCREEN_LINES = 400
        // 未收到 replayEnd 的老 daemon 回退静默阈值（兼顾 5G 弱网，避免回放未完就提前揭幕滚屏）
        private const val REPLAY_QUIET_MS = 900L
        // 收到 replayEnd / lease 后短暂吸收 SIGWINCH 引发的首波窄屏重绘，避免亮屏后现场滚一遍
        private const val REPLAY_SETTLE_QUIET_MS = 180L
        private const val REPLAY_SETTLE_MAX_MS = 650L
        private const val REPLAY_EMPTY_WAIT_MS = 700L
        private const val REPLAY_MAX_WAIT_MS = 6_000L
        // 软键盘弹出/收起动画与旋转期间防抖合并远端 resize，避免逐帧轰炸 SIGWINCH 导致画面抖动
        private const val RESIZE_DEBOUNCE_MS = 160L
        private const val SILENT_HISTORY_DELAY_MS = 1_200L
        private const val KEEPALIVE_INTERVAL_MS = 4 * 60_000L
        private val AUTO_RECONNECT_DELAYS_MS = longArrayOf(800L, 2_000L, 4_000L, 8_000L)

        private val DARK_ANSI_16 = intArrayOf(
            0xFF18181B.toInt(), // 0 black
            0xFFF87171.toInt(), // 1 red
            0xFF4ADE80.toInt(), // 2 green
            0xFFFACC15.toInt(), // 3 yellow
            0xFF60A5FA.toInt(), // 4 blue
            0xFFC084FC.toInt(), // 5 magenta
            0xFF22D3EE.toInt(), // 6 cyan
            0xFFE4E4E7.toInt(), // 7 white
            0xFF71717A.toInt(), // 8 bright black
            0xFFFCA5A5.toInt(), // 9 bright red
            0xFF86EFAC.toInt(), // 10 bright green
            0xFFFDE047.toInt(), // 11 bright yellow
            0xFF93C5FD.toInt(), // 12 bright blue
            0xFFD8B4FE.toInt(), // 13 bright magenta
            0xFF67E8F9.toInt(), // 14 bright cyan
            0xFFFAFAFA.toInt(), // 15 bright white
        )

        private val LIGHT_ANSI_16 = intArrayOf(
            0xFF18181B.toInt(), // 0 black
            0xFFDC2626.toInt(), // 1 red
            0xFF16A34A.toInt(), // 2 green
            0xFFCA8A04.toInt(), // 3 yellow
            0xFF2563EB.toInt(), // 4 blue
            0xFF9333EA.toInt(), // 5 magenta
            0xFF0891B2.toInt(), // 6 cyan
            0xFFD4D4D8.toInt(), // 7 white
            0xFF52525B.toInt(), // 8 bright black
            0xFFEF4444.toInt(), // 9 bright red
            0xFF22C55E.toInt(), // 10 bright green
            0xFFEAB308.toInt(), // 11 bright yellow
            0xFF3B82F6.toInt(), // 12 bright blue
            0xFFA855F7.toInt(), // 13 bright magenta
            0xFF06B6D4.toInt(), // 14 bright cyan
            0xFF18181B.toInt(), // 15 bright white
        )

        const val DARK_BG = 0xFF111216.toInt()
        const val DARK_FG = 0xFFE4E4E7.toInt()
        const val DARK_CURSOR = 0xFFF4F4F5.toInt()

        const val LIGHT_BG = 0xFFF8F9FB.toInt()
        const val LIGHT_FG = 0xFF18181B.toInt()
        const val LIGHT_CURSOR = 0xFF0A84FF.toInt()

        /**
         * 将 `GET /api/deck/tty7/screen` 返回的完整纯文本历史与当前 `TerminalEmulator` 已有行按重叠锚点去重，
         * 仅返回位于当前实时缓冲区之前的更早历史行。
         */
        internal fun extractEarlierHistoryLines(
            screenText: String,
            currentTranscriptText: String,
        ): List<String> {
            val rawScreen = screenText.replace("\r\n", "\n").replace("\r", "\n").lines()
                .dropLastWhile { it.isBlank() }
            if (rawScreen.isEmpty()) return emptyList()

            val currentLines = currentTranscriptText.replace("\r\n", "\n").replace("\r", "\n").lines()
                .dropWhile { it.isBlank() }
                .dropLastWhile { it.isBlank() }
            if (currentLines.isEmpty()) return rawScreen

            val anchor = currentLines.filter { it.isNotBlank() }.take(5).map { it.trim() }
            if (anchor.isEmpty()) return emptyList()

            // 从下往上找与当前缓冲区最顶部连续非空行最吻合的切分点
            var bestCut = -1
            for (i in rawScreen.indices.reversed()) {
                if (rawScreen[i].trim() != anchor[0]) continue
                var matched = 1
                var scan = i + 1
                while (matched < anchor.size && scan < rawScreen.size) {
                    val t = rawScreen[scan].trim()
                    if (t.isNotEmpty()) {
                        if (t != anchor[matched]) break
                        matched += 1
                    }
                    scan += 1
                }
                if (matched == anchor.size || (anchor.size > 1 && matched >= 2 && bestCut == -1)) {
                    bestCut = i
                    if (matched == anchor.size) break
                }
            }
            if (bestCut <= 0) return emptyList()
            return rawScreen.subList(0, bestCut).dropLastWhile { it.isBlank() }
        }
    }

    private val lock = Any()
    private val json = Json { ignoreUnknownKeys = true }
    private val csiSanitizer = KittyCsiSanitizer()

    @Volatile
    private var closed = false
    private var connected = false
    private var wsOpened = false
    private var connectSent = false
    private var replaying = true
    private var revealed = false
    private var hasEverRevealed = false
    private var pendingScreenSwap = false
    private var liveStarted = false
    private var replayEnded = false
    private var hasLease = true
    private var isDark = isDarkInitial
    private var reconnectAttempt = 0
    private var connectionGen = 0L

    private var currentTargetSize: TerminalGridSize = initialSize
    private var lastServerSize: TerminalGridSize? = null
    private var replayHintSize: TerminalGridSize? = null
    private val replayBuffer = ByteArrayOutputStream()
    private val postLiveBuffer = ByteArrayOutputStream()

    @Volatile
    private var earlierHistoryLines: List<String> = emptyList()
    private var earlierHistoryLoading = false
    private var earlierHistoryLoaded = false

    private var remoteWs: UpstreamWs? = null
    private var connectJob: Job? = null
    private var quietRevealJob: Job? = null
    private var maxRevealJob: Job? = null
    private var resizeDebounceJob: Job? = null
    private var keepaliveJob: Job? = null
    private var autoReconnectJob: Job? = null
    private var silentHistoryJob: Job? = null

    private var snapshot = TerminalSessionSnapshot(isDark = isDarkInitial)

    private val terminalOutput = object : TerminalOutput() {
        override fun write(data: ByteArray, offset: Int, count: Int) {
            if (count <= 0) return
            val ws: UpstreamWs?
            synchronized(lock) {
                // 回放阶段严禁将终端查询应答（DA/DSR/OSC）回写给原会话。
                if (closed || !connected || replaying) return
                ws = remoteWs
            }
            val slice = if (offset == 0 && count == data.size) data else data.copyOfRange(offset, offset + count)
            ws?.sendBinary(slice)
        }

        override fun titleChanged(oldTitle: String?, newTitle: String?) = Unit
        override fun onCopyTextToClipboard(text: String?) = Unit
        override fun onPasteTextFromClipboard() = Unit
        override fun onBell() = Unit
        override fun onColorsChanged() {
            onScreenDirty(false)
        }
    }

    private val sessionClient = object : TerminalSessionClient {
        override fun onTextChanged(changedSession: TerminalSession?) = Unit
        override fun onTitleChanged(changedSession: TerminalSession?) = Unit
        override fun onSessionFinished(finishedSession: TerminalSession?) = Unit
        override fun onCopyTextToClipboard(session: TerminalSession?, text: String?) = Unit
        override fun onPasteTextFromClipboard(session: TerminalSession?) = Unit
        override fun onBell(session: TerminalSession?) = Unit
        override fun onColorsChanged(session: TerminalSession?) = Unit
        override fun onTerminalCursorStateChange(state: Boolean) {
            onScreenDirty(false)
        }
        override fun getTerminalCursorStyle(): Int = TerminalEmulator.DEFAULT_TERMINAL_CURSOR_STYLE
        override fun logError(tag: String?, message: String?) = Unit
        override fun logWarn(tag: String?, message: String?) = Unit
        override fun logInfo(tag: String?, message: String?) = Unit
        override fun logDebug(tag: String?, message: String?) = Unit
        override fun logVerbose(tag: String?, message: String?) = Unit
        override fun logStackTraceWithMessage(tag: String?, message: String?, e: Exception?) = Unit
        override fun logStackTrace(tag: String?, e: Exception?) = Unit
    }

    private var emulator: TerminalEmulator = createEmulator(initialSize.cols, initialSize.rows, isDarkInitial)

    private fun createEmulator(cols: Int, rows: Int, dark: Boolean): TerminalEmulator {
        val em = TerminalEmulator(
            terminalOutput,
            cols.coerceIn(20, 400),
            rows.coerceIn(6, 200),
            TRANSCRIPT_ROWS,
            sessionClient,
        )
        applyPaletteLocked(em, dark)
        return em
    }

    private fun applyPaletteLocked(em: TerminalEmulator, dark: Boolean) {
        val ansi = if (dark) DARK_ANSI_16 else LIGHT_ANSI_16
        val colors = em.mColors.mCurrentColors
        for (i in 0 until 16) {
            colors[i] = ansi[i]
        }
        colors[TextStyle.COLOR_INDEX_FOREGROUND] = if (dark) DARK_FG else LIGHT_FG
        colors[TextStyle.COLOR_INDEX_BACKGROUND] = if (dark) DARK_BG else LIGHT_BG
        colors[TextStyle.COLOR_INDEX_CURSOR] = if (dark) DARK_CURSOR else LIGHT_CURSOR
    }

    private fun appendSanitizedLocked(bytes: ByteArray) {
        if (bytes.isEmpty()) return
        val clean = csiSanitizer.filter(bytes)
        if (clean.isNotEmpty()) {
            emulator.append(clean, clean.size)
        }
    }

    fun <T> withEmulator(block: (TerminalEmulator) -> T): T = synchronized(lock) { block(emulator) }

    fun getEarlierHistoryLines(): List<String> = earlierHistoryLines

    fun setTheme(dark: Boolean) {
        val changed: Boolean
        synchronized(lock) {
            changed = (isDark != dark)
            isDark = dark
            applyPaletteLocked(emulator, dark)
            snapshot = snapshot.copy(isDark = dark)
        }
        if (changed) {
            emitState()
            onScreenDirty(false)
        }
    }

    fun start() {
        reconnect(preserveScreen = false)
    }

    /** 中转从断线恢复到 OK 时由 UI 通知：若当前终端正在等待自动重连则立即加速重连。 */
    fun onRelayRecovered() {
        val shouldRetryNow = synchronized(lock) {
            !closed && !connected && snapshot.status != TerminalConnectionStatus.EXITED &&
                (snapshot.reconnecting || snapshot.status == TerminalConnectionStatus.DISCONNECTED || snapshot.status == TerminalConnectionStatus.ERROR)
        }
        if (shouldRetryNow) {
            autoReconnectJob?.cancel()
            autoReconnectJob = null
            reconnect(preserveScreen = hasEverRevealed)
        }
    }

    fun reconnect(preserveScreen: Boolean = false) {
        connectJob?.cancel()
        autoReconnectJob?.cancel()
        autoReconnectJob = null
        keepaliveJob?.cancel()
        keepaliveJob = null
        resizeDebounceJob?.cancel()
        resizeDebounceJob = null
        cancelRevealTimers()

        val oldWs: UpstreamWs?
        val myGen: Long
        synchronized(lock) {
            if (closed) return
            connectionGen += 1L
            myGen = connectionGen
            oldWs = remoteWs
            remoteWs = null
            connected = false
            wsOpened = false
            connectSent = false
            replaying = true
            liveStarted = false
            replayEnded = false
            hasLease = true
            lastServerSize = null
            replayHintSize = null
            replayBuffer.reset()
            postLiveBuffer.reset()
            csiSanitizer.reset()

            val keepExisting = preserveScreen && hasEverRevealed
            pendingScreenSwap = keepExisting
            revealed = keepExisting
            if (!keepExisting) {
                earlierHistoryLines = emptyList()
                earlierHistoryLoaded = false
                earlierHistoryLoading = false
                emulator = createEmulator(currentTargetSize.cols, currentTargetSize.rows, isDark)
                reconnectAttempt = 0
            }
            snapshot = snapshot.copy(
                status = TerminalConnectionStatus.CONNECTING,
                detail = if (keepExisting) "正在恢复终端连接…" else "",
                warning = "",
                leaseHolder = "",
                revealed = keepExisting,
                replayBytesReceived = 0,
                reconnecting = keepExisting,
                earlierHistoryLoading = earlierHistoryLoading,
                earlierHistoryLoaded = earlierHistoryLoaded,
                earlierHistoryLineCount = earlierHistoryLines.size,
                isDark = isDark,
            )
        }
        runCatching { oldWs?.close(1000, "reconnect") }
        emitState()
        if (!preserveScreen) onScreenDirty(true)

        connectJob = scope.launch(Dispatchers.IO) {
            fun maybeSendConnect() {
                val ws: UpstreamWs
                val sz: TerminalGridSize
                synchronized(lock) {
                    if (closed || myGen != connectionGen || !wsOpened || connectSent) return
                    ws = remoteWs ?: return
                    connectSent = true
                    sz = currentTargetSize
                    lastServerSize = sz
                }
                ws.sendText(buildConnectPayload(sz))
            }

            val listener = object : UpstreamWsListener {
                override fun onOpen() {
                    synchronized(lock) {
                        if (closed || myGen != connectionGen) return
                        wsOpened = true
                    }
                    maybeSendConnect()
                }

                override fun onMessageText(text: String) {
                    handleControlMessage(myGen, text)
                }

                override fun onMessageBinary(bytes: ByteArray) {
                    handleBinaryOutput(myGen, bytes)
                }

                override fun onClose(code: Int, reason: String) {
                    handleUnexpectedDisconnect(myGen, reason.ifBlank { "终端连接已断开" }, isError = false)
                }

                override fun onError() {
                    handleUnexpectedDisconnect(myGen, "终端连接中断", isError = true)
                }
            }

            try {
                val ws = openSocket(listener)
                synchronized(lock) {
                    if (closed || myGen != connectionGen) {
                        runCatching { ws.close(1000, "stale") }
                        return@launch
                    }
                    remoteWs = ws
                }
                maybeSendConnect()
            } catch (t: Throwable) {
                handleUnexpectedDisconnect(myGen, t.message ?: "无法连接对端终端", isError = true)
            }
        }
    }

    private fun isPermanentError(reason: String): Boolean {
        return reason.contains("尚未开启") ||
            reason.contains("版本较旧") ||
            reason.contains("不支持") ||
            reason.contains("会话编号不正确") ||
            reason.contains("尚未入网") ||
            reason.contains("被中转吊销")
    }

    private fun handleUnexpectedDisconnect(gen: Long, reason: String, isError: Boolean) {
        var shouldEmit = false
        var shouldScheduleAuto = false
        var delayMs = 0L
        var dirty = false
        synchronized(lock) {
            if (closed || gen != connectionGen) return
            val wasExited = snapshot.status == TerminalConnectionStatus.EXITED
            if (wasExited) return
            connected = false
            replaying = false
            if (!revealed) {
                revealLocked(sendResizeIfNeeded = false)
                dirty = true
            }
            val canAutoRetry = !isPermanentError(reason)
            if (canAutoRetry) {
                val idx = reconnectAttempt.coerceIn(0, AUTO_RECONNECT_DELAYS_MS.lastIndex)
                delayMs = AUTO_RECONNECT_DELAYS_MS[idx]
                reconnectAttempt += 1
                shouldScheduleAuto = true
                snapshot = snapshot.copy(
                    status = TerminalConnectionStatus.DISCONNECTED,
                    detail = if (hasEverRevealed) "连接抖动，正在自动重连…" else "$reason，正在自动重连…",
                    reconnecting = true,
                    revealed = revealed,
                )
            } else {
                snapshot = snapshot.copy(
                    status = if (isError) TerminalConnectionStatus.ERROR else TerminalConnectionStatus.DISCONNECTED,
                    detail = reason,
                    reconnecting = false,
                    revealed = true,
                )
            }
            shouldEmit = true
        }
        keepaliveJob?.cancel()
        keepaliveJob = null
        cancelRevealTimers()
        if (shouldEmit) emitState()
        if (dirty) onScreenDirty(false)
        if (shouldScheduleAuto) {
            autoReconnectJob?.cancel()
            autoReconnectJob = scope.launch(Dispatchers.IO) {
                delay(delayMs)
                val stillNeed = synchronized(lock) { !closed && gen == connectionGen && !connected }
                if (stillNeed) {
                    reconnect(preserveScreen = hasEverRevealed)
                }
            }
        }
    }

    private fun startKeepalive(gen: Long) {
        keepaliveJob?.cancel()
        keepaliveJob = scope.launch(Dispatchers.IO) {
            while (isActive) {
                delay(KEEPALIVE_INTERVAL_MS)
                val ws = synchronized(lock) {
                    if (closed || !connected || gen != connectionGen) null else remoteWs
                } ?: break
                // 服务端 tunnel.ts 静默忽略 ack 控制帧，同时刷新两端隧道的 lastUsed 防止 10 分钟空闲回收。
                runCatching { ws.sendText("""{"type":"ack","bytes":0}""") }
            }
        }
    }

    private fun scheduleSilentEarlierHistory() {
        if (fetchEarlierScreen == null) return
        silentHistoryJob?.cancel()
        silentHistoryJob = scope.launch(Dispatchers.IO) {
            delay(SILENT_HISTORY_DELAY_MS)
            ensureEarlierHistoryLoaded()
        }
    }

    /**
     * 后台静默预热或用户向上滚动接近顶部时触发：
     * 拉取最多 400 行完整历史，按与当前实时缓冲区的重叠锚点去重后，无缝挂到画布上方。
     */
    fun ensureEarlierHistoryLoaded() {
        val fetcher = fetchEarlierScreen ?: return
        synchronized(lock) {
            if (closed || earlierHistoryLoading || earlierHistoryLoaded) return
            earlierHistoryLoading = true
            snapshot = snapshot.copy(earlierHistoryLoading = true)
        }
        emitState()
        scope.launch(Dispatchers.IO) {
            val result = runCatching { fetcher(EARLIER_SCREEN_LINES) }.getOrElse { Result.failure(it) }
            var addedLines = false
            synchronized(lock) {
                if (closed) return@launch
                earlierHistoryLoading = false
                result.onSuccess { screenText ->
                    val currentTranscript = emulator.getScreen().transcriptTextWithoutJoinedLines.orEmpty()
                    val merged = extractEarlierHistoryLines(screenText, currentTranscript)
                    earlierHistoryLines = merged
                    earlierHistoryLoaded = true
                    addedLines = merged.isNotEmpty()
                }
                snapshot = snapshot.copy(
                    earlierHistoryLoading = false,
                    earlierHistoryLoaded = earlierHistoryLoaded,
                    earlierHistoryLineCount = earlierHistoryLines.size,
                )
            }
            emitState()
            if (addedLines) onScreenDirty(false)
        }
    }

    private fun buildConnectPayload(size: TerminalGridSize): String {
        val obj = buildJsonObject {
            put("type", "connect")
            put("pane", pane)
            put(
                "size",
                buildJsonObject {
                    put("cols", size.cols)
                    put("rows", size.rows)
                    put("cell_w", size.cellW)
                    put("cell_h", size.cellH)
                },
            )
            put("maxReplayBytes", maxReplayBytes)
        }
        return json.encodeToString(kotlinx.serialization.json.JsonObject.serializer(), obj)
    }

    private fun buildResizePayload(size: TerminalGridSize): String {
        val obj = buildJsonObject {
            put("type", "resize")
            put(
                "size",
                buildJsonObject {
                    put("cols", size.cols)
                    put("rows", size.rows)
                    put("cell_w", size.cellW)
                    put("cell_h", size.cellH)
                },
            )
        }
        return json.encodeToString(kotlinx.serialization.json.JsonObject.serializer(), obj)
    }

    private fun handleBinaryOutput(gen: Long, bytes: ByteArray) {
        if (bytes.isEmpty()) return
        var notifyUi = false
        var quietDelayMs = 0L
        var emitProgress = false
        synchronized(lock) {
            if (closed || gen != connectionGen) return
            if (!revealed || pendingScreenSwap) {
                val targetBuf = if (liveStarted) postLiveBuffer else replayBuffer
                val prevKb = (replayBuffer.size() + postLiveBuffer.size()) / 4096
                targetBuf.write(bytes)
                val nextSize = replayBuffer.size() + postLiveBuffer.size()
                if (!revealed && (nextSize / 4096 != prevKb || prevKb == 0)) {
                    snapshot = snapshot.copy(replayBytesReceived = nextSize)
                    emitProgress = true
                }
                // 回放已结束（replayEnd/live）后收到的属于 SIGWINCH 首波窄屏重绘，用短静默窗快速收口；
                // 尚未收到 replayEnd 时用较宽松阈值，避免弱网把历史拦腰截断提前揭幕。
                quietDelayMs = if (liveStarted || replayEnded) REPLAY_SETTLE_QUIET_MS else REPLAY_QUIET_MS
            } else {
                appendSanitizedLocked(bytes)
                notifyUi = true
            }
        }
        if (emitProgress) emitState()
        if (quietDelayMs > 0L) armQuietReveal(gen, quietDelayMs)
        if (notifyUi) onScreenDirty(false)
    }

    private fun handleControlMessage(gen: Long, rawText: String) {
        val obj = runCatching { json.parseToJsonElement(rawText).jsonObject }.getOrNull() ?: return
        val type = obj["type"]?.jsonPrimitive?.contentOrNull ?: return
        var stateChanged = false
        var screenDirty = false
        var scrollBottom = false
        var startTimers = false
        var startKeepaliveNow = false
        var cancelTimers = false
        var armSettleWindow = false
        var scheduleHistory = false
        var pendingResize: TerminalGridSize? = null
        val wsToSend: UpstreamWs?

        synchronized(lock) {
            if (closed || gen != connectionGen) return
            wsToSend = remoteWs
            when (type) {
                "ready" -> {
                    connected = true
                    reconnectAttempt = 0
                    snapshot = snapshot.copy(
                        status = TerminalConnectionStatus.READY,
                        detail = "",
                        reconnecting = false,
                    )
                    stateChanged = true
                    startTimers = true
                    startKeepaliveNow = true
                }
                "replayEnd" -> {
                    replayEnded = true
                    if (!revealed || pendingScreenSwap) {
                        val hintDiffers = replayHintSize != null &&
                            (replayHintSize!!.cols != currentTargetSize.cols || replayHintSize!!.rows != currentTargetSize.rows)
                        if (hintDiffers) {
                            // 刚把电脑宽屏切到手机窄屏，短暂吸收紧随其后的 SIGWINCH 窄屏重绘再一次性亮屏停在底部
                            armSettleWindow = true
                        } else {
                            cancelTimers = true
                            val wasSilentSwap = pendingScreenSwap
                            pendingResize = revealLocked(sendResizeIfNeeded = true)
                            stateChanged = true
                            screenDirty = true
                            scrollBottom = !wasSilentSwap
                            scheduleHistory = !earlierHistoryLoaded
                        }
                    }
                }
                "live" -> {
                    liveStarted = true
                    replayEnded = true
                    if (!revealed || pendingScreenSwap) {
                        // 收到 live 说明接下来是 SIGWINCH 窄屏重绘或实时输出，启动短收口窗（180ms 静默 / 650ms 上限）
                        // 吸收完首波重绘后一次性停在最底部，避免亮屏瞬间眼睁睁看着 Claude Code 重绘滚屏。
                        armSettleWindow = true
                    } else {
                        replaying = false
                        if (hasLease && (lastServerSize == null || lastServerSize!!.cols != currentTargetSize.cols || lastServerSize!!.rows != currentTargetSize.rows)) {
                            if (emulator.mColumns != currentTargetSize.cols || emulator.mRows != currentTargetSize.rows) {
                                emulator.resize(currentTargetSize.cols, currentTargetSize.rows)
                                screenDirty = true
                            }
                            lastServerSize = currentTargetSize
                            pendingResize = currentTargetSize
                        }
                    }
                }
                "size" -> {
                    val szObj = obj["size"]?.jsonObject
                    val cols = szObj?.get("cols")?.jsonPrimitive?.intOrNull
                    val rows = szObj?.get("rows")?.jsonPrimitive?.intOrNull
                    val cw = szObj?.get("cell_w")?.jsonPrimitive?.intOrNull ?: currentTargetSize.cellW
                    val ch = szObj?.get("cell_h")?.jsonPrimitive?.intOrNull ?: currentTargetSize.cellH
                    if (cols != null && rows != null && cols in 20..400 && rows in 6..200) {
                        val srv = TerminalGridSize(cols, rows, cw.coerceAtLeast(1), ch.coerceAtLeast(1))
                        lastServerSize = srv
                        if (!revealed || pendingScreenSwap) {
                            replayHintSize = srv
                        } else if (!hasLease) {
                            if (emulator.mColumns != srv.cols || emulator.mRows != srv.rows) {
                                emulator.resize(srv.cols, srv.rows)
                                screenDirty = true
                            }
                        }
                    }
                }
                "lease" -> {
                    val by = obj["by"]?.jsonPrimitive?.contentOrNull
                    val ours = by == null || by == "U-Brain"
                    val wasOurs = hasLease
                    val nextHolder = if (ours) "" else by.ifBlank { "桌面窗口" }
                    hasLease = ours
                    if (snapshot.leaseHolder != nextHolder) {
                        snapshot = snapshot.copy(leaseHolder = nextHolder)
                        stateChanged = true
                    }
                    if (!revealed || pendingScreenSwap) {
                        // tty7 在发送 lease(63) 前已 flushReplay()：收到 lease 进入短收口窗即可亮屏
                        replayEnded = true
                        armSettleWindow = true
                    } else if (!ours) {
                        lastServerSize?.let { srv ->
                            if (emulator.mColumns != srv.cols || emulator.mRows != srv.rows) {
                                emulator.resize(srv.cols, srv.rows)
                                screenDirty = true
                            }
                        }
                    } else if (!wasOurs) {
                        // 仅当租约从「被其他窗口占用」恢复为「我方持有」时才重新对齐尺寸；
                        // 原本已持有时重复收到 lease("U-Brain") 绝不再回发 resize，彻底斩断 lease <-> resize 死循环！
                        if (emulator.mColumns != currentTargetSize.cols || emulator.mRows != currentTargetSize.rows) {
                            emulator.resize(currentTargetSize.cols, currentTargetSize.rows)
                            screenDirty = true
                        }
                        if (lastServerSize == null || lastServerSize!!.cols != currentTargetSize.cols || lastServerSize!!.rows != currentTargetSize.rows) {
                            lastServerSize = currentTargetSize
                            pendingResize = currentTargetSize
                        }
                    }
                }
                "warning" -> {
                    val msg = obj["message"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    snapshot = snapshot.copy(warning = msg)
                    stateChanged = true
                }
                "exit" -> {
                    val code = obj["code"]?.jsonPrimitive?.intOrNull
                    connected = false
                    cancelTimers = true
                    if (!revealed || pendingScreenSwap) {
                        revealLocked(sendResizeIfNeeded = false)
                        scrollBottom = true
                    } else {
                        replaying = false
                    }
                    snapshot = snapshot.copy(
                        status = TerminalConnectionStatus.EXITED,
                        detail = if (code == null) "会话已结束" else "会话已退出（退出码 $code）",
                        reconnecting = false,
                        revealed = true,
                    )
                    stateChanged = true
                    screenDirty = true
                }
                "error" -> {
                    val msg = obj["message"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    connected = false
                    cancelTimers = true
                    if (!revealed || pendingScreenSwap) {
                        revealLocked(sendResizeIfNeeded = false)
                        scrollBottom = true
                    } else {
                        replaying = false
                    }
                    snapshot = snapshot.copy(
                        status = TerminalConnectionStatus.ERROR,
                        detail = msg.ifBlank { "终端连接出错" },
                        reconnecting = false,
                        revealed = true,
                    )
                    stateChanged = true
                    screenDirty = true
                }
            }
        }

        if (cancelTimers) cancelRevealTimers()
        if (startKeepaliveNow) startKeepalive(gen)
        if (startTimers) {
            armQuietReveal(gen, REPLAY_EMPTY_WAIT_MS)
            maxRevealJob?.cancel()
            maxRevealJob = scope.launch(Dispatchers.IO) {
                delay(REPLAY_MAX_WAIT_MS)
                triggerRevealNow(gen)
            }
        } else if (armSettleWindow) {
            armQuietReveal(gen, REPLAY_SETTLE_QUIET_MS)
            maxRevealJob?.cancel()
            maxRevealJob = scope.launch(Dispatchers.IO) {
                delay(REPLAY_SETTLE_MAX_MS)
                triggerRevealNow(gen)
            }
        }
        pendingResize?.let { sz ->
            wsToSend?.sendText(buildResizePayload(sz))
        }
        if (stateChanged) emitState()
        if (screenDirty) onScreenDirty(scrollBottom)
        if (scheduleHistory) scheduleSilentEarlierHistory()
    }

    /**
     * 必须在持有 lock 时调用：
     * 1. 全程保持 `replaying = true` 解析回放字节，杜绝历史中的 DA/DSR/OSC 查询应答回写进原会话！
     * 2. 若是断线无感重连（`pendingScreenSwap`），先在后台新开干净的 emulator 解析完毕再一次性切换，全程零闪烁。
     * 3. 历史回放（`replayBuffer`）按历史尺寸解析，切到手机目标尺寸后再解析收口期捕获的 `postLiveBuffer`（SIGWINCH 重绘）。
     */
    private fun revealLocked(sendResizeIfNeeded: Boolean): TerminalGridSize? {
        if (revealed && !pendingScreenSwap) {
            replaying = false
            return null
        }
        val wasSwap = pendingScreenSwap
        revealed = true
        hasEverRevealed = true
        pendingScreenSwap = false
        replaying = true

        val replayBytes = replayBuffer.toByteArray()
        replayBuffer.reset()
        val liveBytes = postLiveBuffer.toByteArray()
        postLiveBuffer.reset()

        val target = currentTargetSize
        val hint = replayHintSize
        if (wasSwap) {
            val initCols = hint?.cols ?: target.cols
            val initRows = hint?.rows ?: target.rows
            csiSanitizer.reset()
            emulator = createEmulator(initCols, initRows, isDark)
        }

        if (replayBytes.isNotEmpty()) {
            if (!wasSwap && hint != null && (hint.cols != emulator.mColumns || hint.rows != emulator.mRows)) {
                emulator.resize(hint.cols, hint.rows)
            }
            appendSanitizedLocked(replayBytes)
        }

        var resizeToSend: TerminalGridSize? = null
        if (hasLease) {
            if (emulator.mColumns != target.cols || emulator.mRows != target.rows) {
                emulator.resize(target.cols, target.rows)
            }
            if (sendResizeIfNeeded && connected &&
                (lastServerSize == null || lastServerSize!!.cols != target.cols || lastServerSize!!.rows != target.rows)
            ) {
                lastServerSize = target
                resizeToSend = target
            }
        }

        if (liveBytes.isNotEmpty()) {
            appendSanitizedLocked(liveBytes)
        }

        // 关键：必须等历史回放彻底 append 完成后才开放终端查询应答！
        replaying = false
        snapshot = snapshot.copy(revealed = true, reconnecting = false)
        return resizeToSend
    }

    private fun armQuietReveal(gen: Long, delayMs: Long = REPLAY_QUIET_MS) {
        quietRevealJob?.cancel()
        quietRevealJob = scope.launch(Dispatchers.IO) {
            delay(delayMs)
            triggerRevealNow(gen)
        }
    }

    private fun triggerRevealNow(gen: Long) {
        val pendingResize: TerminalGridSize?
        val ws: UpstreamWs?
        var didReveal = false
        var wasSwap = false
        var scheduleHistory = false
        synchronized(lock) {
            if (closed || gen != connectionGen || (revealed && !pendingScreenSwap)) return
            wasSwap = pendingScreenSwap
            ws = remoteWs
            pendingResize = revealLocked(sendResizeIfNeeded = true)
            scheduleHistory = !earlierHistoryLoaded
            didReveal = true
        }
        cancelRevealTimers()
        if (didReveal) {
            pendingResize?.let { ws?.sendText(buildResizePayload(it)) }
            emitState()
            onScreenDirty(!wasSwap)
            if (scheduleHistory) scheduleSilentEarlierHistory()
        }
    }

    private fun cancelRevealTimers() {
        quietRevealJob?.cancel()
        quietRevealJob = null
        maxRevealJob?.cancel()
        maxRevealJob = null
    }

    fun updateSize(next: TerminalGridSize, claimLease: Boolean = false) {
        if (next.cols < 20 || next.rows < 6) return
        var immediateResize: TerminalGridSize? = null
        var scheduleDebouncedResize = false
        var myGen = 0L
        var stateChanged = false
        var screenDirty = false
        val ws: UpstreamWs?
        synchronized(lock) {
            if (closed) return
            myGen = connectionGen
            val sizeChanged = next.cols != currentTargetSize.cols || next.rows != currentTargetSize.rows
            currentTargetSize = next
            ws = remoteWs
            if (claimLease && !hasLease) {
                hasLease = true
                snapshot = snapshot.copy(leaseHolder = "")
                stateChanged = true
            }
            if (hasLease && revealed && !pendingScreenSwap && (sizeChanged || claimLease)) {
                if (emulator.mColumns != next.cols || emulator.mRows != next.rows) {
                    emulator.resize(next.cols, next.rows)
                    screenDirty = true
                }
                if (connected && (lastServerSize == null || lastServerSize!!.cols != next.cols || lastServerSize!!.rows != next.rows || claimLease)) {
                    if (claimLease) {
                        lastServerSize = next
                        immediateResize = next
                    } else {
                        // 软键盘弹出/收起动画逐帧触发 onSizeChanged，防抖 160ms 等稳定后再发 1 次远端 resize。
                        scheduleDebouncedResize = true
                    }
                }
            }
        }
        if (immediateResize != null) {
            resizeDebounceJob?.cancel()
            resizeDebounceJob = null
            ws?.sendText(buildResizePayload(immediateResize!!))
        } else if (scheduleDebouncedResize) {
            resizeDebounceJob?.cancel()
            resizeDebounceJob = scope.launch(Dispatchers.IO) {
                delay(RESIZE_DEBOUNCE_MS)
                val pair: Pair<UpstreamWs, TerminalGridSize>? = synchronized(lock) {
                    if (closed || !connected || !hasLease || myGen != connectionGen) return@synchronized null
                    val target = currentTargetSize
                    if (lastServerSize != null && lastServerSize!!.cols == target.cols && lastServerSize!!.rows == target.rows) {
                        return@synchronized null
                    }
                    val activeWs = remoteWs ?: return@synchronized null
                    lastServerSize = target
                    activeWs to target
                }
                pair?.let { (activeWs, sz) ->
                    activeWs.sendText(buildResizePayload(sz))
                }
            }
        }
        if (stateChanged) emitState()
        if (screenDirty) onScreenDirty(false)
    }

    fun reclaimLease() {
        val sz = synchronized(lock) { currentTargetSize }
        updateSize(sz, claimLease = true)
    }

    fun dismissWarning() {
        synchronized(lock) {
            if (snapshot.warning.isEmpty()) return
            snapshot = snapshot.copy(warning = "")
        }
        emitState()
    }

    fun sendBytes(bytes: ByteArray) {
        if (bytes.isEmpty()) return
        val ws: UpstreamWs?
        var resizeToSend: TerminalGridSize? = null
        var stateChanged = false
        synchronized(lock) {
            if (closed || !connected) return
            ws = remoteWs
            if (!hasLease) {
                hasLease = true
                snapshot = snapshot.copy(leaseHolder = "")
                stateChanged = true
                emulator.resize(currentTargetSize.cols, currentTargetSize.rows)
                lastServerSize = currentTargetSize
                resizeToSend = currentTargetSize
            }
        }
        if (stateChanged) emitState()
        resizeToSend?.let { ws?.sendText(buildResizePayload(it)) }
        ws?.sendBinary(bytes)
    }

    fun sendText(text: String, sendEnter: Boolean) {
        if (text.isEmpty() && !sendEnter) return
        if (text.isNotEmpty()) {
            val normalized = text.replace("\r\n", "\r").replace("\n", "\r")
            sendBytes(normalized.toByteArray(Charsets.UTF_8))
        }
        if (sendEnter) {
            if (text.isEmpty()) {
                sendBytes(byteArrayOf(0x0D))
            } else {
                // TUI（Claude Code / Codex）紧跟粘贴的回车可能被当成换行，延迟 120ms 再发回车。
                scope.launch(Dispatchers.IO) {
                    delay(120L)
                    sendBytes(byteArrayOf(0x0D))
                }
            }
        }
    }

    fun copyVisibleScreen(): String = synchronized(lock) {
        val rows = emulator.mRows
        val cols = emulator.mColumns
        if (rows <= 0 || cols <= 0) return ""
        emulator.getScreen().getSelectedText(0, 0, cols - 1, rows - 1, true, true).trimEnd()
    }

    fun copyRecentOutput(maxLines: Int = 200): String = synchronized(lock) {
        val live = emulator.getScreen().transcriptTextWithoutJoinedLines.orEmpty().trimEnd()
        val combined = buildList {
            addAll(earlierHistoryLines)
            if (live.isNotEmpty()) addAll(live.lines())
        }
        if (combined.isEmpty()) return ""
        val tail = if (combined.size <= maxLines) combined else combined.takeLast(maxLines)
        tail.joinToString("\n")
    }

    fun close() {
        connectJob?.cancel()
        autoReconnectJob?.cancel()
        keepaliveJob?.cancel()
        silentHistoryJob?.cancel()
        resizeDebounceJob?.cancel()
        cancelRevealTimers()
        val ws: UpstreamWs?
        synchronized(lock) {
            if (closed) return
            closed = true
            connected = false
            ws = remoteWs
            remoteWs = null
        }
        runCatching { ws?.close(1000, "closed") }
    }

    private fun emitState() {
        val current = synchronized(lock) { snapshot }
        onStateChanged(current)
    }
}
