package ai.youbrain.mobile

import ai.youbrain.mobile.data.MobilePushItem
import ai.youbrain.mobile.net.FileOffer
import ai.youbrain.mobile.net.FileReceiveState
import ai.youbrain.mobile.net.FileReceiveStatus
import ai.youbrain.mobile.net.FileRefusedException
import ai.youbrain.mobile.net.FileSink
import ai.youbrain.mobile.net.TunnelHttpResponse
import ai.youbrain.mobile.net.parseFileOffer
import ai.youbrain.mobile.net.pendingFileOffers
import ai.youbrain.mobile.net.receiveFile
import ai.youbrain.mobile.net.safeFileName
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.security.MessageDigest

class IncomingFilesTest {
    private val id = "0123456789abcdef0123456789abcdef"

    private class MemorySink : FileSink {
        override val output = ByteArrayOutputStream()
        var committed = false
        var discarded = false
        override fun commit() = null.also { committed = true }
        override fun discard() { discarded = true }
    }

    private fun push(link: String?) = MobilePushItem(
        seq = 1, ts = 0, deviceId = "mac", deviceName = "Mac", kind = "notice", title = "📎 a.apk", body = "", link = link,
    )

    private fun sha(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun chunk(data: ByteArray, path: String, sha: String = sha(data), step: Int = 1000): TunnelHttpResponse {
        val offset = path.substringAfter("offset=").toInt()
        val headers = listOf("x-file-name" to "%E6%8A%A5%E5%91%8A%2B1.apk", "x-file-size" to "${data.size}", "x-file-sha256" to sha)
        return TunnelHttpResponse(200, "OK", headers, data.copyOfRange(offset, minOf(data.size, offset + step)))
    }

    @Test
    fun parsesOnlyFileLinks() {
        assertEquals(FileOffer(id, "android-1", 42), parseFileOffer(push("ubrain://file/$id?to=android-1&size=42")))
        assertNull(parseFileOffer(push(null)))
        assertNull(parseFileOffer(push("http://127.0.0.1:3773/thread")))
        assertNull(parseFileOffer(push("ubrain://file/../x?to=a&size=1")))
    }

    @Test
    fun resumesAfterDroppedConnectionAndAcknowledges() = runBlocking {
        val data = ByteArray(3500) { (it % 251).toByte() }
        val sink = MemorySink()
        val paths = ArrayList<String>()
        var drops = 2
        val saved = receiveFile(
            id = id,
            fetch = { path ->
                paths.add(path)
                if (path.endsWith("offset=2000") && drops > 0) {
                    drops -= 1
                    error("隧道已关闭")
                }
                if (path.endsWith("done=1")) TunnelHttpResponse(204, "", emptyList(), ByteArray(0)) else chunk(data, path)
            },
            openSink = { sink },
            onProgress = { _, _, _ -> },
            retryDelayMs = { 0L },
        )
        assertEquals("报告+1.apk", saved.name)
        assertArrayEquals(data, sink.output.toByteArray())
        assertTrue(sink.committed)
        assertFalse(sink.discarded)
        assertEquals(listOf(0, 1000, 2000, 2000, 2000, 3000).map { "/files/$id?offset=$it" } + "/files/$id?done=1", paths)
    }

    @Test
    fun discardsFileWhenChecksumDiffersAndDoesNotAcknowledge() = runBlocking {
        val sink = MemorySink()
        val paths = ArrayList<String>()
        val result = runCatching {
            receiveFile(id, { paths.add(it); chunk(ByteArray(10), it, sha = "bad") }, { sink }, { _, _, _ -> }, retryDelayMs = { 0L })
        }
        assertTrue(result.exceptionOrNull() is FileRefusedException)
        assertTrue(sink.discarded)
        assertFalse(sink.committed)
        assertTrue(paths.none { it.contains("done") })
    }

    @Test
    fun refusalIsNotRetriedAndKeepsReason() = runBlocking {
        var calls = 0
        val result = runCatching {
            receiveFile(id, { calls += 1; TunnelHttpResponse(410, "", emptyList(), "已经接收过".toByteArray()) }, { MemorySink() }, { _, _, _ -> }, retryDelayMs = { 0L })
        }
        assertEquals("已经接收过", result.exceptionOrNull()?.message)
        assertEquals(1, calls)
    }

    @Test
    fun tunnelTimeoutIsRetriedAndResultIsSavedBeforeAcknowledging() = runBlocking {
        val data = ByteArray(10) { it.toByte() }
        val log = ArrayList<String>()
        var timeouts = 1
        var ackFailures = 2
        receiveFile(
            id = id,
            fetch = { path ->
                if (path.endsWith("done=1")) {
                    log.add("ack")
                    if (ackFailures-- > 0) error("隧道已关闭")
                    TunnelHttpResponse(204, "", emptyList(), ByteArray(0))
                } else {
                    if (timeouts-- > 0) withTimeout(1L) { awaitCancellation() }
                    chunk(data, path)
                }
            },
            openSink = { MemorySink() },
            onProgress = { _, _, _ -> },
            onSaved = { log.add("saved") },
            retryDelayMs = { 0L },
        )
        assertEquals(listOf("saved", "ack", "ack", "ack"), log)
    }

    @Test
    fun emptyFileIsAccepted() = runBlocking {
        val sink = MemorySink()
        receiveFile(id, { if (it.contains("done")) TunnelHttpResponse(204, "", emptyList(), ByteArray(0)) else chunk(ByteArray(0), it) }, { sink }, { _, _, _ -> }, retryDelayMs = { 0L })
        assertTrue(sink.committed)
    }

    @Test
    fun resumesOnlyUnfinishedFilesForThisPhone() {
        val now = 10L * 24 * 60 * 60 * 1000
        fun offer(n: Int, to: String = "android-1", size: Long = 5, ts: Long = now) =
            push("ubrain://file/${"%032x".format(n)}?to=$to&size=$size").copy(seq = n.toLong(), ts = ts)
        val states = mapOf(
            "%032x".format(2) to FileReceiveState(FileReceiveStatus.DONE, settled = true),
            "%032x".format(3) to FileReceiveState(FileReceiveStatus.FAILED, error = "连不上中转"),
        )
        val pushes = listOf(
            offer(1), offer(2), offer(3), offer(4, to = "android-2"), offer(5, size = 200L * 1024 * 1024),
            offer(6, ts = now - 4L * 24 * 60 * 60 * 1000), push(null).copy(seq = 7),
        )
        assertEquals(listOf(1L, 3L), pendingFileOffers(pushes, "android-1", states, now).map { it.seq })
    }

    @Test
    fun fileNamesCannotEscapeTheFolder() {
        assertEquals("passwd", safeFileName("../../etc/passwd"))
        assertEquals("env", safeFileName(".env"))
        assertEquals("file", safeFileName(".."))
        assertEquals("a_b.txt", safeFileName("a:b.txt"))
    }
}
