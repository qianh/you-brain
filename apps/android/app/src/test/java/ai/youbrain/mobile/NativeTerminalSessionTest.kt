package ai.youbrain.mobile

import ai.youbrain.mobile.net.UpstreamWs
import ai.youbrain.mobile.net.UpstreamWsListener
import ai.youbrain.mobile.ui.terminal.KittyCsiSanitizer
import ai.youbrain.mobile.ui.terminal.NativeTerminalSession
import ai.youbrain.mobile.ui.terminal.TerminalConnectionStatus
import ai.youbrain.mobile.ui.terminal.TerminalGridSize
import ai.youbrain.mobile.ui.terminal.TerminalSessionSnapshot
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
            isDarkInitial = true,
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

            firstListener.onMessageText("""{"type":"ready"}""")
            firstListener.onMessageText("""{"type":"size","size":{"cols":120,"rows":30,"cell_w":9,"cell_h":18}}""")
            // 包含 DA1 查询（\x1b[c）和 Kitty 键盘序列（\x1b[<u）的历史回放
            firstListener.onMessageBinary("\u001b[c第一行历史\r\n> \u001b[<u好, 最新提示\r\n".toByteArray(Charsets.UTF_8))

            assertFalse(states.lastOrNull()?.revealed == true)
            assertTrue(sentBinary.isEmpty())

            // 收到 replayEnd + 紧随其后的 lease("U-Brain")：
            // 1. 短收口窗吸收完首波 SIGWINCH 重绘后一次性亮屏停在最底部；
            // 2. 重复收到 lease("U-Brain") 绝不再回发 resize，避免 lease <-> resize 死循环！
            firstListener.onMessageText("""{"type":"replayEnd"}""")
            firstListener.onMessageText("""{"type":"lease","by":"U-Brain"}""")
            assertTrue(revealedLatch.await(3, TimeUnit.SECONDS))

            assertEquals(TerminalConnectionStatus.READY, states.last().status)
            assertTrue(states.last().revealed)
            assertEquals(60, session.withEmulator { it.mColumns })
            assertEquals(24, session.withEmulator { it.mRows })
            val resizeCountAfterReveal = sentText.count { it.contains(""""type":"resize"""") }
            assertEquals(1, resizeCountAfterReveal)
            // 再次收到我方 lease 广播时，不应触发任何额外 resize
            firstListener.onMessageText("""{"type":"lease","by":"U-Brain"}""")
            firstListener.onMessageText("""{"type":"lease","by":"U-Brain"}""")
            assertEquals(resizeCountAfterReveal, sentText.count { it.contains(""""type":"resize"""") })
            // 回放解析期间 replaying 必须为 true，DA1 查询应答不得泄漏进 sentBinary
            assertTrue(sentBinary.isEmpty())

            val visible = session.copyVisibleScreen()
            assertTrue(visible.contains("第一行历史"))
            assertTrue(visible.contains("> 好, 最新提示"))
            assertFalse(visible.contains("> u"))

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
