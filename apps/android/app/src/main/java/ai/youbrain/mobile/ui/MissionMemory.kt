package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import androidx.compose.runtime.*
import kotlinx.serialization.json.*

@Composable
internal fun MissionMemory(s: MissionSession) {
    if (s.options?.yes("memory") != true) {
        MCard("记忆权限未开启") { MHint("请在执行设备「自主任务 → 新任务 → 手机授权」单独开启记忆权限。") }
        return
    }
    var settings by remember { mutableStateOf(blankObject) }
    var pairs by remember { mutableStateOf<List<Obj>?>(null) }
    var semantic by remember { mutableStateOf(false) }
    suspend fun schedule(mode: String = "") {
        settings = s.call("memory", buildJsonObject {
            put("action", "settings")
            if (mode.isNotEmpty()) put("mode", mode)
        }).obj("schedule")
    }
    suspend fun scan() {
        val response = s.call("memory", buildJsonObject { put("action", "scan"); put("semantic", true) })
        pairs = response.rows("pairs")
        semantic = response.yes("semantic")
    }
    LaunchedEffect(Unit) { s.perform { schedule() } }
    MCard("整理记忆") {
        MHint("检查重复、相似和过期条目。保留原始记录，置顶、争议和敏感项不会进入建议。")
        MButton("扫描记忆", !s.busy, true) { s.perform { scan() } }
        pairs?.let { MHint((if (semantic) "规则与语义向量" else "本地文本规则") + " · " + it.size + " 条建议") }
    }
    if (settings.isNotEmpty()) MFold("每日沉淀时整理", true) {
        if (!settings.yes("eligible")) MHint("仅在开启每日沉淀的主设备上运行。")
        MHint("自动归档只处理同范围完全重复的记录和明确过期的事件。人工编辑、偏好和 TODO 会跳过。")
        MRow {
            listOf("off" to "关闭", "preview" to "仅建议", "safe" to "自动归档").forEach { (mode, title) ->
                MButton(title, !s.busy, mode == settings.str("mode")) {
                    s.perform(if (mode == "safe") "开启每日自动归档？相似条目仍需你确认。" else "") { schedule(mode) }
                }
            }
        }
        val last = settings.obj("last")
        if (last.isNotEmpty()) MHint(last.str("day") + " · 已归档 " + last.num("applied") + " · 待复核 " + last.num("deferred"))
    }
    pairs?.forEach { pair ->
        key(pair.str("id")) {
            val first = pair.obj("first")
            val second = pair.obj("second")
            val expired = second.isEmpty()
            var text by remember { mutableStateOf(first.str("text")) }
            var reason by remember { mutableStateOf("") }
            fun body(action: String) = buildJsonObject {
                put("action", action)
                put("id", pair.str("id"))
                put("first", first.str("memoryId"))
                if (!expired) {
                    put("second", second.str("memoryId"))
                    if (action == "apply") put("text", text.trim())
                }
            }
            MCard(if (expired) "已过期" else if (pair.str("reason") == "duplicate") "重复项" else "可能相似") {
                MCode(first.str("text"))
                if (expired) MHint("有效期至 " + first.str("validUntil"))
                else {
                    MCode(second.str("text"))
                    MButton("请模型建议合并", !s.busy) {
                        s.perform("把这两条记忆发送给执行设备配置的模型？") {
                            val suggestion = s.call("memory", body("suggest"))
                            if (suggestion.str("text").isNotBlank()) text = suggestion.str("text")
                            reason = suggestion.str("reason")
                        }
                    }
                    MHint(reason)
                    MField("合并后的记忆", text, true) { text = it }
                }
                MButton(if (expired) "归档" else "确认合并", !s.busy && (expired || text.trim().length in 1..1000), true) {
                    s.perform(if (expired) "归档这条已过期的记忆？" else "按编辑后的内容合并并保留历史？") {
                        s.call("memory", body("apply"))
                        pairs = pairs?.filterNot { it.str("id") == pair.str("id") }
                        scan()
                    }
                }
            }
        }
    }
}
