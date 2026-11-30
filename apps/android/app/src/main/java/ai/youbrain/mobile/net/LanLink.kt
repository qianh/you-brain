package ai.youbrain.mobile.net

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 隧道的局域网直连（与 packages/core/src/dispatch/lan.ts 同一协议，见协议文档 §9.8）。
 *
 * 手机和电脑在同一个 Wi-Fi 时，隧道帧改走一条直连 TCP，不绕中转。连接上跑的仍是端到端加密的隧道帧，
 * 所以用普通 Socket 即可（不是 HTTP，不受明文流量策略限制）。
 * 线上格式：4 字节大端长度 + UTF-8；长度 0 是保活，5 秒一次，15 秒收不到任何帧就断开。
 */
const val TUNNEL_LAN_CAP = "lan"
private const val LAN_HELLO_PREFIX = "UBLAN1"
private const val LAN_MAX_FRAME_BYTES = 1024 * 1024
private const val LAN_KEEPALIVE_MS = 5_000L
private const val LAN_DEAD_MS = 15_000
private const val LAN_CONNECT_TIMEOUT_MS = 1_500
private const val LAN_MAX_ADDRS = 4

data class LanOffer(val port: Int, val addrs: List<String>)

/** RFC 1918 私有 IPv4。只连这些地址，免得被引去连任意地址。 */
fun isPrivateIpv4(address: String): Boolean {
    val parts = address.split(".")
    if (parts.size != 4) return false
    val nums = parts.map { it.toIntOrNull() ?: return false }
    if (nums.any { it !in 0..255 }) return false
    val (a, b) = nums
    return a == 10 || (a == 172 && b in 16..31) || (a == 192 && b == 168)
}

fun parseLanOffer(value: Any?): LanOffer? {
    val obj = value as? JsonObject ?: return null
    val port = obj["port"]?.jsonPrimitive?.intOrNull ?: return null
    if (port !in 1..65_535) return null
    val addrs = (obj["addrs"] as? JsonArray)
        ?.mapNotNull { runCatching { it.jsonPrimitive.contentOrNull }.getOrNull() }
        ?.filter { isPrivateIpv4(it) }
        ?.take(LAN_MAX_ADDRS)
        .orEmpty()
    return if (addrs.isEmpty()) null else LanOffer(port, addrs)
}

fun lanHello(from: String, sid: String, sealed: String): String = listOf(LAN_HELLO_PREFIX, from, sid, sealed).joinToString(" ")

/** 同时连对端给的几个地址，最先连上且源地址为私有 IPv4 的胜出。 */
suspend fun connectLan(scope: CoroutineScope, offer: LanOffer): Socket? {
    val winner = CompletableDeferred<Socket?>()
    val sockets = mutableListOf<Socket>()
    var remaining = offer.addrs.size
    val lock = Any()
    val jobs = offer.addrs.map { host ->
        scope.launch(Dispatchers.IO) {
            val socket = Socket()
            synchronized(lock) { sockets.add(socket) }
            val ok = runCatching { socket.connect(InetSocketAddress(host, offer.port), LAN_CONNECT_TIMEOUT_MS) }.isSuccess
            synchronized(lock) {
                if (ok && isPrivateIpv4(socket.localAddress?.hostAddress.orEmpty()) && winner.complete(socket)) return@launch
                runCatching { socket.close() }
                remaining -= 1
                if (remaining == 0) winner.complete(null)
            }
        }
    }
    val result = withTimeoutOrNull(LAN_CONNECT_TIMEOUT_MS + 500L) { winner.await() }
    winner.complete(null)
    jobs.forEach { it.cancel() }
    synchronized(lock) {
        for (socket in sockets) if (socket !== result) runCatching { socket.close() }
    }
    return result
}

/** 一条已建立的直连：分帧、保活、死链检测。断开只回调一次 [onClose]。 */
class LanLink(
    private val socket: Socket,
    scope: CoroutineScope,
    private val onFrame: (String) -> Unit,
    private val onClose: () -> Unit,
) {
    private val closedFlag = AtomicBoolean(false)
    private val output = DataOutputStream(BufferedOutputStream(socket.getOutputStream()))
    private val writeLock = Any()
    // 读协程可能在构造函数还没走完时就断开并调 close()，所以用可空引用。
    @Volatile private var readerJob: Job? = null
    @Volatile private var keepaliveJob: Job? = null

    val closed: Boolean get() = closedFlag.get()
    val remoteAddress: String = socket.inetAddress?.hostAddress.orEmpty()

    init {
        socket.tcpNoDelay = true
        socket.soTimeout = LAN_DEAD_MS
        readerJob = scope.launch(Dispatchers.IO) {
            try {
                val input = DataInputStream(socket.getInputStream())
                while (isActive && !closed) {
                    val length = input.readInt()
                    if (length < 0 || length > LAN_MAX_FRAME_BYTES) break
                    if (length == 0) continue
                    val bytes = ByteArray(length)
                    input.readFully(bytes)
                    onFrame(String(bytes, Charsets.UTF_8))
                }
            } catch (_: Throwable) {
                // 读超时（保活停了）、对端关闭、网络断开。
            }
            close()
        }
        keepaliveJob = scope.launch(Dispatchers.IO) {
            while (isActive && !closed) {
                delay(LAN_KEEPALIVE_MS)
                if (!writeFrame(ByteArray(0))) break
            }
        }
    }

    /** 写一帧；写不出去就断开并抛错。 */
    fun send(text: String) {
        if (!writeFrame(text.toByteArray(Charsets.UTF_8))) throw IOException("局域网直连已断开")
    }

    private fun writeFrame(body: ByteArray): Boolean {
        if (closed) return false
        return try {
            synchronized(writeLock) {
                output.writeInt(body.size)
                if (body.isNotEmpty()) output.write(body)
                output.flush()
            }
            true
        } catch (_: Throwable) {
            close()
            false
        }
    }

    fun close() {
        if (!closedFlag.compareAndSet(false, true)) return
        runCatching { socket.close() }
        readerJob?.cancel()
        keepaliveJob?.cancel()
        onClose()
    }
}
