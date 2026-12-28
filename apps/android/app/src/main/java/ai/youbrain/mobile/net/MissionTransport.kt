package ai.youbrain.mobile.net

import ai.youbrain.mobile.data.MissionFailure
import ai.youbrain.mobile.data.obj
import ai.youbrain.mobile.data.str
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

// Mutations are never retried automatically, even if the response was lost.
internal suspend fun missionRequest(
    tunnelClient: TunnelClient,
    deviceId: String,
    route: String,
    input: JsonObject? = null,
): JsonObject {
    val bytes = input?.toString()?.toByteArray(Charsets.UTF_8)
    val method = if (input == null) "GET" else "POST"
    val headers = listOf("content-type" to "application/json")
    val path = "/missions/" + route
    val first = tunnelClient.session(deviceId)
    val response = try {
        first.fetch(path, method, headers, bytes, target = TUNNEL_TARGET_DEVICE)
    } catch (t: Throwable) {
        currentCoroutineContext().ensureActive()
        if (t.message?.contains("无效的设备总览请求") == true) error("该执行端版本不支持 Alma，请更新电脑端")
        if (input != null) error("操作结果尚未确认，请刷新核对，不要重复提交")
        if (!first.closed) throw t
        tunnelClient.session(deviceId).fetch(path, method, headers, null, target = TUNNEL_TARGET_DEVICE)
    }
    val result = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) {
        runCatching { Json.parseToJsonElement(String(response.body, Charsets.UTF_8)) as JsonObject }
            .getOrElse { error("无法识别执行端响应，请检查两端版本") }
    }
    if (response.status !in 200..299) {
        val failure = result.obj("error")
        throw MissionFailure(failure.str("code"), failure.str("message").ifBlank { "操作未完成，请刷新" })
    }
    return result
}
