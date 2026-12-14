package ai.youbrain.mobile

import ai.youbrain.mobile.net.UpstreamWs
import ai.youbrain.mobile.net.UpstreamWsListener
import ai.youbrain.mobile.ui.terminal.KittyCsiSanitizer
import ai.youbrain.mobile.ui.terminal.NativeTerminalCanvasView
import ai.youbrain.mobile.ui.terminal.NativeTerminalSession
import ai.youbrain.mobile.ui.terminal.TerminalConnectionStatus
import ai.youbrain.mobile.ui.terminal.TerminalGridSize
import ai.youbrain.mobile.ui.terminal.TerminalSessionSnapshot
import ai.youbrain.mobile.ui.theme.TerminalPalette
import ai.youbrain.mobile.ui.theme.ThemeMode
import ai.youbrain.mobile.ui.theme.resolveThemeColors
import androidx.compose.ui.graphics.toArgb
import com.termux.terminal.TextStyle
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class NativeTerminalSessionTest {
    @Test
    fun sanitizerDropsKittyKeyboardSequencesAcrossChunksWithoutTouchingNormalCsi() {
        val sanitizer = KittyCsiSanitizer()
        // 含 CSI < u、CSI = 1;1 u、CSI > 1 u、CSI ? u，以及必须保留的标准 CSI（?1049h、颜色、CSI u 恢复光标）
        val raw = (
            "\u001b[?1049h" +
                "\u001b[32m> " +
                "\u001b[<u" +
                "\u001b[=1;1u" +
                "\u001b[>1u" +
                "\u001b[?u" +
                "好, 数据出来后直接改" +
                "\u001b[u" +
                "\u001b[0m"
            ).toByteArray(Charsets.UTF_8)

        // 逐 2 字节拆分模拟跨分包边界
        val out = java.io.ByteArrayOutputStream()
        var i = 0
        while (i < raw.size) {
            val len = minOf(2, raw.size - i)
            val filtered = sanitizer.filter(raw, i, len)
            out.write(filtered)
            i += len
        }
        val text = out.toString(Charsets.UTF_8.name())
        assertEquals("\u001b[?1049h\u001b[32m> 好, 数据出来后直接改\u001b[u\u001b[0m", text)
    }

    @Test
    fun sanitizerClampsDesktopHorizontalDividersToMobileDeviceWidthWithoutBreakingTables() {
        val sanitizer = KittyCsiSanitizer()
        val desktopRule = "─".repeat(233)
        val tableBorder = "┌──────────┬──────────┐"
        val raw = "$tableBorder\r\n$desktopRule\r\n> \r\n$desktopRule\r\n▶▶ bypass permissions on".toByteArray(Charsets.UTF_8)

        assertEquals(233, KittyCsiSanitizer.detectMaxRuleRun(raw))

        // 模拟 116 列折叠屏展开宽度，并故意按 5 字节跨 UTF-8 字符拆分
        val out = java.io.ByteArrayOutputStream()
        var i = 0
        while (i < raw.size) {
            val len = minOf(5, raw.size - i)
            out.write(sanitizer.filter(raw, i, len, maxRuleCols = 116))
            i += len
        }
        val expectedRule = "─".repeat(116)
        assertEquals(
            "$tableBorder\r\n$expectedRule\r\n> \r\n$expectedRule\r\n▶▶ bypass permissions on",
            out.toString(Charsets.UTF_8.name()),
        )
    }

    @Test
    fun tracksDecPrivateModesForBracketedPasteAndSgrMouseAndExtractsUrlsAndCtrlBytes() {
        val sanitizer = KittyCsiSanitizer()
        assertFalse(sanitizer.bracketedPasteEnabled)
        assertFalse(sanitizer.sgrMouseEnabled)
        assertFalse(sanitizer.mouseTrackingEnabled)

        sanitizer.filter("\u001b[?2004;1000;1006h".toByteArray(Charsets.US_ASCII))
        assertTrue(sanitizer.bracketedPasteEnabled)
        assertTrue(sanitizer.sgrMouseEnabled)
        assertTrue(sanitizer.mouseTrackingEnabled)

        sanitizer.filter("\u001b[?2004l".toByteArray(Charsets.US_ASCII))
        assertFalse(sanitizer.bracketedPasteEnabled)

        val urls = NativeTerminalCanvasView.extractHttpUrls(
            "打开 https://example.com/a(b)/c，或看 http://127.0.0.1:3773/status。",
        )
        assertEquals(listOf("https://example.com/a(b)/c", "http://127.0.0.1:3773/status"), urls)

        assertEquals(0x03.toByte(), NativeTerminalCanvasView.mapCtrlCharToByte('c'))
        assertEquals(0x15.toByte(), NativeTerminalCanvasView.mapCtrlCharToByte('U'))
        assertEquals(0x12.toByte(), NativeTerminalCanvasView.mapCtrlCharToByte('r'))
    }

    @Test
    fun extractsEarlierHistoryWithoutDuplicatingCurrentTranscript() {
        val fullScreen = listOf(
            "很早的第 1 行",
            "很早的第 2 行",
            "很早的第 3 行",
            "重叠锚点 A",
            "重叠锚点 B",
            "最新底部输出",
        ).joinToString("\n")
        val current = listOf(
            "重叠锚点 A",
            "重叠锚点 B",
            "最新底部输出",
        ).joinToString("\n")

        val earlier = NativeTerminalSession.extractEarlierHistoryLines(fullScreen, current)
        assertEquals(listOf("很早的第 1 行", "很早的第 2 行", "很早的第 3 行"), earlier)
    }

    @Test
    fun buffersFastReplayMutesQueriesRevealsOnReplayEndAndAutoReconnectsPreservingScreen() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val sentText = CopyOnWriteArrayList<String>()
        val sentBinary = CopyOnWriteArrayList<ByteArray>()
        val states = CopyOnWriteArrayList<TerminalSessionSnapshot>()
        val revealedLatch = CountDownLatch(1)
        val reconnectCount = AtomicInteger(0)
        val secondOpenLatch = CountDownLatch(1)
        var capturedListener: UpstreamWsListener? = null

        val session = NativeTerminalSession(
            scope = scope,
            pane = 4,
            initialSize = TerminalGridSize(cols = 60, rows = 24, cellW = 12, cellH = 24),
            initialPalette = TerminalPalette(),
            openSocket = { listener ->
                capturedListener = listener
                if (reconnectCount.incrementAndGet() >= 2) {
                    secondOpenLatch.countDown()
                }
                object : UpstreamWs {
                    override fun sendText(text: String) {
                        sentText.add(text)
                    }

                    override fun sendBinary(bytes: ByteArray) {
                        sentBinary.add(bytes)
                    }

                    override fun close(code: Int, reason: String) = Unit
                }
            },
            onStateChanged = { snap ->
                states.add(snap)
                if (snap.revealed) revealedLatch.countDown()
            },
            onScreenDirty = { _ -> },
        )

        try {
            session.start()
            val deadline = System.currentTimeMillis() + 3_000L
            while (capturedListener == null && System.currentTimeMillis() < deadline) {
                Thread.sleep(10)
            }
            val firstListener = capturedListener!!
            firstListener.onOpen()

            // 首屏应请求 24 KB 极速尾部回放
            assertTrue(sentText.any { it.contains(""""type":"connect"""") && it.contains(""""maxReplayBytes":24576""") })
            assertTrue(sentText.any { it.contains(""""type":"connect"""") && it.contains(""""reflow":true""") })

            firstListener.onMessageText("""{"type":"ready"}""")
            firstListener.onMessageText("""{"type":"size","size":{"cols":120,"rows":30,"cell_w":9,"cell_h":18}}""")
            // 包含 DA1 查询（\x1b[c）和 Kitty 键盘序列（\x1b[<u）的历史回放
            firstListener.onMessageBinary("\u001b[c第一行历史\r\n> \u001b[<u好, 最新提示\r\n".toByteArray(Charsets.UTF_8))

            assertFalse(states.lastOrNull()?.revealed == true)
            assertTrue(sentBinary.isEmpty())

            // replayEnd 之后一次性亮屏；终端按会话的尺寸（120×30）解析，不按手机的 60×24，重排交给绘制层。
            firstListener.onMessageText("""{"type":"replayEnd"}""")
            assertTrue(revealedLatch.await(3, TimeUnit.SECONDS))

            assertEquals(TerminalConnectionStatus.READY, states.last().status)
            assertTrue(states.last().revealed)
            assertEquals(120, session.withEmulator { it.mColumns })
            assertEquals(30, session.withEmulator { it.mRows })
            fun resizes() = sentText.filter { it.contains(""""type":"resize"""") }
            // 屏幕尺寸连接时已经报过；别人拿走尺寸控制权也不用抢回。
            firstListener.onMessageText("""{"type":"lease","by":"另一端"}""")
            firstListener.onMessageText("""{"type":"lease","by":null}""")
            assertTrue(resizes().isEmpty())

            // 屏幕变了只上报给后台，终端尺寸等后台通知才改。
            session.updateSize(TerminalGridSize(cols = 45, rows = 20, cellW = 12, cellH = 24))
            val resizeDeadline = System.currentTimeMillis() + 3_000L
            while (resizes().isEmpty() && System.currentTimeMillis() < resizeDeadline) {
                Thread.sleep(10)
            }
            assertEquals(1, resizes().size)
            assertTrue(resizes().single().contains(""""cols":45"""))
            assertEquals(120, session.withEmulator { it.mColumns })
            firstListener.onMessageText("""{"type":"size","size":{"cols":200,"rows":50,"cell_w":8,"cell_h":16}}""")
            assertEquals(200, session.withEmulator { it.mColumns })
            assertEquals(50, session.withEmulator { it.mRows })
            // 回放解析期间 replaying 必须为 true，DA1 查询应答不得泄漏进 sentBinary
            assertTrue(sentBinary.isEmpty())

            val visible = session.copyVisibleScreen()
            assertTrue(visible.contains("第一行历史"))
            assertTrue(visible.contains("> 好, 最新提示"))
            assertFalse(visible.contains("> u"))

            for (mode in listOf(ThemeMode.EBONY, ThemeMode.JADE, ThemeMode.PORCELAIN)) {
                val palette = resolveThemeColors(mode, false).terminal
                session.setTheme(palette)
                session.withEmulator { emulator ->
                    val colors = emulator.mColors.mCurrentColors
                    assertEquals(palette.background.toArgb(), colors[TextStyle.COLOR_INDEX_BACKGROUND])
                    assertEquals(palette.foreground.toArgb(), colors[TextStyle.COLOR_INDEX_FOREGROUND])
                    assertEquals(palette.cursor.toArgb(), colors[TextStyle.COLOR_INDEX_CURSOR])
                }
                assertEquals(visible, session.copyVisibleScreen())
                assertEquals(1, reconnectCount.get())
            }

            // 启用括号粘贴后，多行粘贴应被 \x1b[200~...\x1b[201~ 包裹且保留换行
            firstListener.onMessageBinary("\u001b[?2004h".toByteArray(Charsets.US_ASCII))
            session.sendPaste("第一行\r\n第二行")
            val lastPaste = String(sentBinary.last(), Charsets.UTF_8)
            assertEquals("\u001b[200~第一行\n第二行\u001b[201~", lastPaste)

            // 模拟隧道意外断开：应保留当前画面不黑屏，并在短退避后自动重连
            firstListener.onClose(1011, "隧道已关闭")
            assertTrue(states.last().revealed)
            assertTrue(states.last().reconnecting)
            assertTrue(secondOpenLatch.await(3, TimeUnit.SECONDS))
        } finally {
            session.close()
            scope.cancel()
        }
    }
}
