// Adapted from Alma AgentPaneSupport, AgentPendingTab and AgentCommand (MIT).
// Copyright (c) 2025-2026 yetone. See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import android.content.Context
import android.content.SharedPreferences
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.os.Build
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import androidx.compose.runtime.*
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import java.io.File

/** File names supplied by remote devices or document providers never become local paths. */
internal fun missionCache(context: Context): File = File(context.cacheDir, "mission-attachments").also { it.mkdirs() }

internal fun missionThumbnail(file: File, mime: String, target: Int): ImageBitmap? = runCatching {
    if (mime.startsWith("video/")) {
        val media = MediaMetadataRetriever()
        try {
            media.setDataSource(file.absolutePath)
            media.getScaledFrameAtTime(-1, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, target, target)?.asImageBitmap()
        } finally { media.release() }
    } else if (mime.startsWith("image/") && Build.VERSION.SDK_INT >= 28) {
        // ImageDecoder handles the orientation embedded by system cameras.
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(file)) { decoder, info, _ ->
            val edge = maxOf(info.size.width, info.size.height)
            if (edge > target) {
                val scale = target.toFloat() / edge
                decoder.setTargetSize((info.size.width * scale).toInt().coerceAtLeast(1),
                    (info.size.height * scale).toInt().coerceAtLeast(1))
            }
        }.asImageBitmap()
    } else if (mime.startsWith("image/")) {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true; inSampleSize = 1 }
        BitmapFactory.decodeFile(file.absolutePath, options)
        if (options.outWidth < 1 || options.outHeight < 1) return null
        while (maxOf(options.outWidth, options.outHeight) / options.inSampleSize > target) options.inSampleSize *= 2
        options.inJustDecodeBounds = false
        BitmapFactory.decodeFile(file.absolutePath, options)?.asImageBitmap()
    } else null
}.getOrNull()

internal class MissionUpload(val uri: Uri, val cache: File) {
    var ref by mutableStateOf<MissionFile?>(null)
    var thumbnail by mutableStateOf<ImageBitmap?>(null)
    var offset by mutableIntStateOf(0)
    var error by mutableStateOf("")
    var job: Job? = null
    var complete by mutableStateOf(false)
        private set

    private suspend fun stage(context: Context): MissionFile {
        require(uri.scheme == "content") { "无法直接读取此来源，请从系统文件选择" }
        val resolver = context.contentResolver
        val name = runCatching {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        }.getOrNull()?.filterNot { it.isISOControl() || it == '/' || it == '\\' }?.trim()?.takeLast(180).orEmpty()
        val type = resolver.getType(uri)?.substringBefore(';')?.lowercase()
            ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
            ?: "application/octet-stream"
        val limit = missionFileLimit(type)
        val stream = resolver.openInputStream(uri) ?: error("无法读取，请重新选择")
        stream.use { input ->
            cache.outputStream().use { output ->
                val buffer = ByteArray(64 * 1024)
                var size = 0
                while (true) {
                    currentCoroutineContext().ensureActive()
                    val count = input.read(buffer)
                    if (count < 0) break
                    size += count
                    require(size <= limit) { "文件超过 ${limit / 1_000_000} MB" }
                    output.write(buffer, 0, count)
                }
                return MissionFile.new(name.ifBlank { "file" }, type, size)
            }
        }
    }

    fun begin(context: Context, s: MissionSession) {
        if (job?.isActive == true) return
        error = ""
        job = s.scope.launch {
            try {
                val previous = ref
                val meta = if (previous != null && cache.length() == previous.size.toLong()) {
                    previous
                } else {
                    offset = 0
                    withContext(Dispatchers.IO) { stage(context) }
                }
                ref = meta
                thumbnail = withContext(Dispatchers.IO) { missionThumbnail(cache, meta.mime, 320) }
                withContext(Dispatchers.IO) {
                    val start = if (offset > 0 && offset == meta.size) (offset - 1) / MISSION_CHUNK_SIZE * MISSION_CHUNK_SIZE else offset
                    uploadMissionFile(cache, meta, { body -> s.call("attachments", body) }, start) { offset = it }
                }
                complete = true
            } catch (cancel: CancellationException) {
                error = "上传已中断，点按重试"
                throw cancel
            } catch (t: Exception) {
                if (t is MissionFailure) s.handleDenied(t)
                error = (if (t is MissionFailure || t is IllegalArgumentException) t.message else null)
                    ?.take(120) ?: "上传失败，请重试或重新选择"
            } finally {
                if (ref == null) cache.delete()
            }
        }
    }
    fun discard() {
        val active = job
        active?.cancel()
        if (active == null) cache.delete() else active.invokeOnCompletion { cache.delete() }
    }
}

internal class MissionInput(
    private val key: String, private val prefs: SharedPreferences?,
) {
    var text by mutableStateOf(prefs?.getString(key, "").orEmpty())
        private set
    var choice by mutableStateOf<Obj?>(null)
    val files = mutableStateListOf<MissionUpload>()
    val ready get() = files.all { it.complete }
    val hasMessage get() = text.isNotBlank() || files.isNotEmpty()
    fun edit(value: String) {
        text = value
        prefs?.edit()?.apply { if (value.isEmpty()) remove(key) else putString(key, value) }?.apply()
    }
    fun refs(): List<MissionFile> {
        check(ready) { "请先完成附件上传" }
        return files.map { checkNotNull(it.ref) }
    }
    fun clear() {
        edit("")
        files.forEach { it.discard() }
        files.clear()
        choice = null
    }
}

// As in Alma, drafts are scoped by paired computer and conversation. Text survives a
// relaunch. Attachment uploads live for this process only. A trust loss clears both.
internal class MissionDrafts(private val prefs: SharedPreferences? = null, private val prefix: String = "") {
    private val entries = mutableMapOf<String, MissionInput>()
    private val sent = linkedMapOf<String, ImageBitmap>()
    fun rememberThumbnails(input: MissionInput) {
        input.files.forEach { file ->
            val ref = file.ref ?: return@forEach
            file.thumbnail?.let { rememberThumbnail(ref.id, it) }
        }
    }
    fun rememberThumbnail(id: String, image: ImageBitmap) {
        sent[id] = image
        while (sent.size > 18) sent.remove(sent.keys.first())
    }
    fun thumbnail(id: String): ImageBitmap? = sent[id]
    fun forgetThumbnails() = sent.clear()
    var project: String
        get() = prefs?.getString(prefix + "workspace", "").orEmpty()
        set(value) { prefs?.edit()?.putString(prefix + "workspace", value)?.apply() }
    fun input(route: String) = entries.getOrPut(route) { MissionInput(prefix + route, prefs) }
    fun unread(task: Obj) = prefs?.getString(prefix + "read/" + task.str("id"), null) != task.str("updatedAt")
    fun read(task: Obj) {
        if (task.str("status") == "passed" && unread(task))
            prefs?.edit()?.putString(prefix + "read/" + task.str("id"), task.str("updatedAt"))?.apply()
    }
    fun forget(route: String) {
        entries.remove(route)?.clear()
        prefs?.edit()?.remove(prefix + route)?.apply()
    }
    fun forgetAll() {
        entries.values.forEach { it.clear() }
        entries.clear()
        sent.clear()
        prefs?.let { p ->
            val editor = p.edit()
            p.all.keys.filter { it.startsWith(prefix) }.forEach { editor.remove(it) }
            editor.apply()
        }
    }
    companion object {
        private val computers = mutableMapOf<String, MissionDrafts>()
        private var swept = false
        // Remove stale app-private camera and preview copies from previous launches.
        @Synchronized fun sweep(context: Context) {
            if (swept) return
            swept = true
            val before = System.currentTimeMillis() - 86_400_000L
            missionCache(context).listFiles()?.filter { it.isFile && it.lastModified() < before }?.forEach { it.delete() }
        }
        fun forDevice(context: Context, phone: String, computer: String): MissionDrafts {
            val prefix = "${phone.length}:$phone/${computer.length}:$computer/"
            return computers.getOrPut(prefix) {
                MissionDrafts(context.getSharedPreferences("mission-drafts", Context.MODE_PRIVATE), prefix)
            }
        }
    }
}

internal fun missionSlashQuery(text: String) =
    if (!text.startsWith("/") || text.any { it.isWhitespace() }) null else text.drop(1)

internal fun missionMentionQuery(text: String, sigil: Char): Pair<String, Int>? {
    val at = text.lastIndexOf(sigil)
    if (at < 0 || at > 0 && !text[at - 1].isWhitespace()) return null
    val name = text.substring(at + 1)
    if (!name.all { it.isLetterOrDigit() || it in "_:.-/" }) return null
    return name to at
}
