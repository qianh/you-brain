package ai.youbrain.mobile.net

import ai.youbrain.mobile.data.obj
import ai.youbrain.mobile.data.yes
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import me.yetone.alma.app.Embedded
import me.yetone.alma.networking.Backend
import me.yetone.alma.networking.BackendShutDown
import me.yetone.alma.networking.BackendSocket
import me.yetone.alma.networking.HttpResponse
import me.yetone.alma.relay.RelayResponseHead
import me.yetone.alma.relay.SocketMessage
import me.yetone.alma.relay.TunnelBody

internal suspend fun UBrainRepository.supportsAlma(deviceId: String): Boolean =
    mission(deviceId, "options").obj("capabilities").yes("alma")

/** Carry the stock Alma API through a paired U-Brain device, including live terminals. */
internal class AlmaBackend(private val repo: UBrainRepository, private val id: String) : Backend {
    override val displayName get() = repo.uiState.value.displayName(id, id)
    override val isEncrypted = true
    private val sockets = ConcurrentHashMap.newKeySet<UpstreamWs>()
    private val streams = ConcurrentHashMap.newKeySet<Channel<ByteArray>>()
    private val connect = Mutex()
    @Volatile private var stopped = false
    private var verified: TunnelSession? = null

    private fun checkRunning() { if (stopped) throw BackendShutDown() }

    private suspend fun session(): TunnelSession = connect.withLock {
        checkRunning()
        val current = repo.almaSession(id)
        // Older peers route unknown targets to T3. Never send them an Alma request.
        if (verified !== current) {
            check(repo.supportsAlma(id)) { "请更新电脑端并在自主任务的手机授权中开启 Alma" }
            verified = current
        }
        checkRunning()
        current
    }

    private fun TunnelHttpResponse.fields() = headers.associate { it.first.lowercase() to it.second }

    override suspend fun request(method: String, path: String, headers: Map<String, String>, body: ByteArray?): HttpResponse {
        val response = session().fetch(path, method, headers.toList(), body, "alma")
        checkRunning()
        return HttpResponse(response.status, response.fields(), response.body)
    }

    override suspend fun stream(method: String, path: String, headers: Map<String, String>, body: ByteArray?): Pair<RelayResponseHead, TunnelBody> {
        val chunks = Channel<ByteArray>(256)
        streams.add(chunks)
        try {
            val head = session().streamAlma(path, method, headers.toList(), body, chunks) { streams.remove(chunks) }
            checkRunning()
            return RelayResponseHead(head.status, head.fields()) to Embedded.body(chunks) { chunks.cancel() }
        } catch (e: Throwable) {
            streams.remove(chunks)
            chunks.cancel()
            throw e
        }
    }

    override suspend fun socket(path: String): BackendSocket {
        val queue = Channel<SocketMessage>(1024)
        val opened = CompletableDeferred<Unit>()
        var connection: UpstreamWs? = null
        val ws = session().openSocket(path, emptyList(), object : UpstreamWsListener {
            override fun onOpen() { opened.complete(Unit) }
            private fun offer(value: SocketMessage) {
                if (queue.trySend(value).isFailure) connection?.close()
            }
            override fun onMessageText(text: String) = offer(SocketMessage.Text(text))
            override fun onMessageBinary(bytes: ByteArray) = offer(SocketMessage.Data(bytes))
            override fun onClose(code: Int, reason: String) {
                opened.completeExceptionally(IllegalStateException("Alma 连接已关闭"))
                connection?.let { sockets.remove(it) }
                queue.close()
            }
            override fun onError() = onClose(1011, "")
        }, "alma")
        connection = ws
        sockets.add(ws)
        // TunnelClient returns before the upstream WebSocket is open. The
        // stock client immediately sends subscriptions when socket() returns.
        try {
            checkRunning()
            kotlinx.coroutines.withTimeout(12_000L) { opened.await() }
            checkRunning()
        } catch (failure: Throwable) {
            sockets.remove(ws)
            ws.close()
            throw failure
        }
        return object : BackendSocket {
            override val messages = queue
            override suspend fun send(text: String) { checkRunning(); ws.sendText(text) }
            override suspend fun close() { sockets.remove(ws); ws.close(); queue.close() }
        }
    }

    override suspend fun shutdown() {
        stopped = true
        streams.forEach { it.cancel() }
        sockets.forEach { it.close() }
        sockets.clear()
    }
}
