package ai.youbrain.mobile.data

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.OutputStream
import java.util.Base64
import java.util.UUID

internal const val MISSION_FILE_COUNT = 6
internal const val MISSION_CHUNK_SIZE = 131072
internal fun missionFileLimit(mime: String) = if (mime.startsWith("video/")) 200_000_000 else 30_000_000

internal data class MissionFile(
    val id: String,
    val name: String,
    val mime: String,
    val size: Int,
) {
    init {
        require(MissionLink.validId(id) && name.isNotBlank() && name.none { it == '/' || it == '\\' || it.isISOControl() })
        require(size >= 0) { "文件长度无效" }
        require(size <= missionFileLimit(mime)) { "文件超过 ${missionFileLimit(mime) / 1_000_000} MB" }
    }
    fun metadata() = buildJsonObject {
        put("id", id)
        put("name", name)
        put("mime", mime)
        put("size", size)
    }
    companion object {
        fun from(value: JsonObject) = MissionFile(value.str("id"), value.str("name"), value.str("mime"), value.num("size"))
        fun new(name: String, mime: String, size: Int) = MissionFile(UUID.randomUUID().toString(), name, mime, size)
    }
}

internal fun missionMessage(text: String, files: List<MissionFile>, capabilities: JsonObject, first: Boolean = false) = buildJsonObject {
    val max = if (first) 12000 else 3000
    require(text.trim().length <= max) { "消息不能超过 ${max} 字" }
    if (first) require(text.isNotBlank() || files.isNotEmpty()) { "请填写目标或选择附件" }
    if (files.isNotEmpty()) {
        require(capabilities.yes("attachments")) { "请先更新执行电脑的 U-Brain 以发送附件" }
        require(files.size <= MISSION_FILE_COUNT && files.distinctBy { it.id }.size == files.size) { "每次最多发送 6 个不同的附件" }
        put("attachments", JsonArray(files.map { it.metadata() }))
    }
    if (first || text.isNotBlank()) put(if (first) "brief" else "note", text.trim())
}

// Use the existing encrypted mission tunnel. Keep one chunk in memory even for videos.
// The server validates the existing prefix on replay. Only retry the interrupted
// block on a user's request. This never repeats the conversation submission.
internal suspend fun uploadMissionFile(
    file: File, ref: MissionFile, send: suspend (JsonObject) -> JsonObject, resume: Int = 0, progress: (Int) -> Unit,
) {
    check(file.length() == ref.size.toLong()) { "请重新选择文件" }
    require(resume in 0..ref.size)
    java.io.RandomAccessFile(file, "r").use { input ->
        var offset = resume
        input.seek(offset.toLong())
        do {
            currentCoroutineContext().ensureActive()
            val bytes = ByteArray(minOf(MISSION_CHUNK_SIZE, ref.size - offset))
            input.readFully(bytes)
            val reply = send(buildJsonObject {
                ref.metadata().forEach { (key, value) -> put(key, value) }
                put("offset", offset)
                put("data", Base64.getEncoder().encodeToString(bytes))
            })
            offset += bytes.size
            check(reply.num("offset") == offset && reply.yes("complete") == (offset == ref.size)) { "上传进度不一致，请重试" }
            progress(offset)
        } while (offset < ref.size)
    }
}

internal suspend fun downloadMissionFile(
    output: OutputStream, ref: MissionFile, get: suspend (Int) -> JsonObject, progress: (Int) -> Unit,
) {
    var offset = 0
    do {
        currentCoroutineContext().ensureActive()
        val reply = get(offset)
        val data = reply.str("data")
        check(data.length in 0..((MISSION_CHUNK_SIZE + 2) / 3 * 4)) { "附件数据无效" }
        val bytes = Base64.getDecoder().decode(data)
        offset += bytes.size
        check((ref.size == 0 || bytes.isNotEmpty()) && offset <= ref.size && reply.num("offset") == offset &&
            reply.yes("complete") == (offset == ref.size)) { "附件数据不完整" }
        output.write(bytes)
        progress(offset)
    } while (offset < ref.size)
}
