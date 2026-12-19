package ai.youbrain.mobile.net

import ai.youbrain.mobile.data.MobilePushItem
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.core.content.FileProvider
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.Serializable
import java.io.File
import java.io.OutputStream
import java.net.URLDecoder
import java.security.MessageDigest

/** 隧道里取「本机设备资源」的目标名，与桌面端 TunnelTarget 一致。 */
const val TUNNEL_TARGET_DEVICE = "device"

/** 不超过这个大小就自动接收；更大的等用户点「接收」，免得悄悄用掉移动流量。 */
const val FILE_AUTO_RECEIVE_MAX_BYTES = 100L * 1024 * 1024

/** 电脑端的发件箱保留时间；更早的推送不再自动接收。 */
const val FILE_OFFER_TTL_MS = 3L * 24 * 60 * 60 * 1000

private const val FILE_MAX_ATTEMPTS = 5
private const val ACK_MAX_ATTEMPTS = 3

/** 安卓 9 及更早直接写文件，没收完时带这个后缀。 */
private const val PART_SUFFIX = ".ubpart"

/** 电脑发来的文件：推送里只有编号、收件设备和大小，文件名与校验值以加密隧道里给的为准。 */
data class FileOffer(val id: String, val to: String, val size: Long)

private val FILE_LINK = Regex("^ubrain://file/([a-f0-9]{32})\\?to=([^&]+)&size=(\\d{1,12})$")

fun parseFileOffer(item: MobilePushItem): FileOffer? {
    val match = FILE_LINK.find(item.link.orEmpty()) ?: return null
    val to = runCatching { URLDecoder.decode(match.groupValues[2], "UTF-8") }.getOrNull() ?: return null
    return FileOffer(match.groupValues[1], to, match.groupValues[3].toLongOrNull() ?: return null)
}

enum class FileReceiveStatus { WAITING, RECEIVING, DONE, FAILED }

@Serializable
data class FileReceiveState(
    val status: FileReceiveStatus,
    val received: Long = 0L,
    val size: Long = 0L,
    val name: String = "",
    val error: String? = null,
    /** 保存后的位置，用来打开。 */
    val uri: String? = null,
    val mimeType: String? = null,
    /** 已有定论（收到了，或电脑端明确拒绝）：要记下来，不再自动重试。 */
    val settled: Boolean = false,
)

/**
 * 连上中转后要自动接收的文件：发给本机、没过期、不太大，且还没有定论的。
 * 覆盖「刚收到推送 App 就被系统杀掉」和「网络不好没收完」两种情况。
 */
fun pendingFileOffers(pushes: List<MobilePushItem>, selfId: String, states: Map<String, FileReceiveState>, nowMs: Long): List<MobilePushItem> =
    pushes.filter { item ->
        val offer = parseFileOffer(item) ?: return@filter false
        offer.to == selfId && offer.size <= FILE_AUTO_RECEIVE_MAX_BYTES && nowMs - item.ts <= FILE_OFFER_TTL_MS &&
            states[offer.id]?.settled != true
    }

/** 对端明确拒绝（过期、已接收过等），重试没有意义。 */
class FileRefusedException(message: String) : Exception(message)

/** 落盘目标：全部写完并校验通过才 [commit]，否则 [discard]，不留下半截文件。 */
interface FileSink {
    val output: OutputStream
    fun commit(): Uri?
    fun discard()
}

data class ReceivedFile(val name: String, val size: Long, val uri: Uri?)

/**
 * 分块取文件：断线后从已写入的位置继续，最后核对大小和 SHA-256。
 * [fetch] 发一次 GET；[openSink] 在拿到真实文件名后才创建目标；[onSaved] 在存好后、回报电脑前调用，
 * 先记下结果，回报途中 App 被杀也不会再收一遍。
 */
suspend fun receiveFile(
    id: String,
    fetch: suspend (path: String) -> TunnelHttpResponse,
    openSink: (name: String) -> FileSink,
    onProgress: (name: String, received: Long, size: Long) -> Unit,
    onSaved: (ReceivedFile) -> Unit = {},
    retryDelayMs: (attempt: Int) -> Long = { attempt -> 1_000L * attempt },
): ReceivedFile {
    val digest = MessageDigest.getInstance("SHA-256")
    var sink: FileSink? = null
    var name = ""
    var size = -1L
    var sha = ""
    var offset = 0L
    var attempt = 0
    try {
        while (size < 0 || offset < size) {
            val response = try {
                fetch("/files/$id?offset=$offset")
            } catch (t: Throwable) {
                // 隧道超时也是 CancellationException，只有自己真被取消才停，其余照常重试。
                currentCoroutineContext().ensureActive()
                attempt += 1
                if (attempt >= FILE_MAX_ATTEMPTS) throw t
                delay(retryDelayMs(attempt))
                continue
            }
            if (response.status != 200) {
                throw FileRefusedException(response.body.toString(Charsets.UTF_8).take(200).ifBlank { "电脑没有给出文件" })
            }
            fun header(key: String) = response.headers.firstOrNull { it.first.equals(key, ignoreCase = true) }?.second.orEmpty()
            if (size < 0) {
                size = header("x-file-size").toLongOrNull()?.takeIf { it >= 0 } ?: throw FileRefusedException("文件信息无效")
                sha = header("x-file-sha256")
                name = safeFileName(runCatching { URLDecoder.decode(header("x-file-name").replace("+", "%2B"), "UTF-8") }.getOrDefault(""))
                sink = openSink(name)
            }
            if (size > 0 && response.body.isEmpty() || offset + response.body.size > size) throw FileRefusedException("收到的数据与文件大小不符")
            sink!!.output.write(response.body)
            digest.update(response.body)
            offset += response.body.size
            attempt = 0
            onProgress(name, offset, size)
        }
        val actual = digest.digest().joinToString("") { "%02x".format(it) }
        if (!actual.equals(sha, ignoreCase = true)) throw FileRefusedException("文件校验没通过，请重新接收")
        val uri = sink!!.commit()
        sink = null
        val saved = ReceivedFile(name, size, uri)
        onSaved(saved)
        // 回报收到，电脑端随即删掉副本；几次都没送到就算了，副本过期会自动清理。
        for (n in 1..ACK_MAX_ATTEMPTS) {
            val acked = try {
                fetch("/files/$id?done=1").status < 500
            } catch (_: Throwable) {
                currentCoroutineContext().ensureActive()
                false
            }
            if (acked) break
            if (n < ACK_MAX_ATTEMPTS) delay(retryDelayMs(n))
        }
        return saved
    } finally {
        sink?.discard()
    }
}

/** 去掉路径和控制字符，也不允许以点开头（系统下载目录不接受隐藏文件）。 */
fun safeFileName(raw: String): String =
    raw.substringAfterLast('/').replace(Regex("[\\u0000-\\u001f\\u007f/\\\\:*?\"<>|]"), "_").trim().trimStart('.').take(180).ifBlank { "file" }

fun mimeTypeOf(name: String): String? =
    MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())

private fun legacyDownloadDir(context: Context): File =
    File(context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: File(context.filesDir, "downloads"), "U-Brain")

/** 给用户看的保存位置。 */
val savedPlaceLabel: String
    get() = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) "已存到 下载/U-Brain" else "已存到 U-Brain 的应用目录"

/**
 * 清掉上次接收到一半、App 就被杀掉留下的半截文件。每个进程只在开始接收前调用一次，这时没有正在写的文件。
 * [pendingUris] 是本 App 自己记下的未完成条目，不去扫描媒体库，免得误删远程桌面正在下载的文件。
 */
fun discardUnfinishedDownloads(context: Context, pendingUris: Collection<String>) {
    for (uri in pendingUris) runCatching { context.contentResolver.delete(Uri.parse(uri), null, null) }
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
        legacyDownloadDir(context).listFiles { file -> file.name.endsWith(PART_SUFFIX) }?.forEach { it.delete() }
    }
}

/** 系统「下载/U-Brain」；安卓 9 及更早没有免权限的公共下载目录，存到应用自己的下载目录。 */
fun openDownloadSink(context: Context, name: String, onPending: (uri: String, pending: Boolean) -> Unit = { _, _ -> }): FileSink {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            mimeTypeOf(name)?.let { put(MediaStore.MediaColumns.MIME_TYPE, it) }
            put(MediaStore.MediaColumns.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/U-Brain")
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: error("无法在下载目录创建文件")
        onPending(uri.toString(), true)
        val stream = runCatching { resolver.openOutputStream(uri) }.getOrNull()?.buffered()
        if (stream == null) {
            runCatching { resolver.delete(uri, null, null) }
            onPending(uri.toString(), false)
            error("无法写入下载目录")
        }
        return object : FileSink {
            override val output: OutputStream = stream
            override fun commit(): Uri {
                stream.close()
                val updated = resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
                check(updated > 0) { "文件没能存进下载目录，请重试" }
                onPending(uri.toString(), false)
                return uri
            }
            override fun discard() {
                runCatching { stream.close() }
                runCatching { resolver.delete(uri, null, null) }
                onPending(uri.toString(), false)
            }
        }
    }
    val dir = legacyDownloadDir(context)
    dir.mkdirs()
    var file = File(dir, name)
    var n = 1
    while (file.exists()) {
        val stem = name.substringBeforeLast('.', name)
        val ext = name.substringAfterLast('.', "").let { if (it.isEmpty() || stem == name) "" else ".$it" }
        file = File(dir, "$stem ($n)$ext")
        n += 1
    }
    val part = File(dir, "${file.name}$PART_SUFFIX")
    val stream = part.outputStream().buffered()
    return object : FileSink {
        override val output: OutputStream = stream
        override fun commit(): Uri? {
            stream.close()
            check(part.renameTo(file)) { "文件没能存进下载目录，请重试" }
            return FileProvider.getUriForFile(context, "${context.packageName}.rdfiles", file)
        }
        override fun discard() {
            runCatching { stream.close() }
            part.delete()
        }
    }
}
