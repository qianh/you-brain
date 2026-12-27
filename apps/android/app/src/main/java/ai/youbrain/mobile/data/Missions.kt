package ai.youbrain.mobile.data

import kotlinx.serialization.json.*

internal fun JsonObject.str(key: String): String = (get(key) as? JsonPrimitive)?.contentOrNull.orEmpty()
internal fun JsonObject.yes(key: String): Boolean = (get(key) as? JsonPrimitive)?.booleanOrNull == true
internal fun JsonObject.num(key: String): Int = str(key).toIntOrNull() ?: 0
internal fun JsonObject.obj(key: String): JsonObject = get(key) as? JsonObject ?: JsonObject(emptyMap())
internal fun JsonObject.rows(key: String): List<JsonObject> = (get(key) as? JsonArray)?.filterIsInstance<JsonObject>().orEmpty()
internal fun JsonObject.lines(key: String): List<String> = (get(key) as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()

internal class MissionFailure(val code: String, message: String) : Exception(message)
internal data class MissionLink(val device: String, val id: String, val seq: Long = 0) {
    companion object {
        private val missionPath = Regex("/missions/([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})")
        fun validId(id: String) = missionPath.matches("/missions/" + id)
        fun parse(item: MobilePushItem): MissionLink? {
            if (item.kind != "notice" || item.deviceId.isBlank()) return null
            val id = missionPath.matchEntire(item.link.orEmpty())?.groupValues?.get(1) ?: return null
            return MissionLink(item.deviceId, id, item.seq)
        }
    }
}

// Only the resumed detail for this exact host and task suppresses a system alert.
internal object VisibleMission {
    @Volatile private var visible: MissionLink? = null
    fun enter(link: MissionLink) { visible = link }
    fun leave(link: MissionLink) { if (visible === link) visible = null }
    fun matches(link: MissionLink): Boolean = visible?.let { it.device == link.device && it.id == link.id } == true
}

// A button always captures the displayed revision. Never substitute a newer
// version after an approval dialog, retry a POST or accept an action from a push.
internal fun decision(task: JsonObject, action: String, extra: JsonObject = buildJsonObject {}): JsonObject =
    buildJsonObject {
        require(task.num("version") > 0)
        require("version" !in extra && "action" !in extra && "approvalId" !in extra)
        if (action == "approve" && task.str("waiting") == "operation") {
            val tool = task.obj("pendingTool").str("tool")
            require(tool in setOf("shell", "web", "mcp", "project_shell", "project_apply", "dispatch_to_device", "send_to_dispatch", "web_search", "web_fetch")) {
                "当前版本无法预览此操作，请在执行设备核对"
            }
            if (tool !in setOf("shell", "web", "mcp")) {
                require(task.str("approvalId").isNotBlank()) { "请求已变化，请刷新" }
                put("approvalId", task.str("approvalId"))
            }
        }
        put("action", action)
        put("version", task.num("version"))
        extra.forEach { (k, v) -> put(k, v) }
    }

private val planInstruction = Regex("""^(?:(?:请|麻烦|帮我)\s*)*(?:先(?:规划|制定计划|做计划)\s*[,，、]?\s*再(?:执行|实施|动手)|分阶段(?:执行并)?验收|(?:please )?plan (?:it out )?first,? then (?:execute|implement)\b)""", RegexOption.IGNORE_CASE)

internal data class MissionDraft(
    val brief: String = "", val requirements: String = "", val project: String = "",
    val team: Boolean = true, val review: Boolean = true,
    val stagedPlan: Boolean? = null, val realProject: Boolean = true, val deviceTools: Boolean = true,
    val shell: String = "", val origins: String = "", val interactive: Boolean = false, val network: Boolean = true,
    val tools: List<JsonObject> = emptyList(), val skills: List<String> = emptyList(),
    val learning: String = "", val target: String = "", val autoMatch: Boolean = true,
    val library: Boolean = false, val goal: String = "", val interval: String = "30",
    val rounds: String = "5", val hours: String = "24", val attempts: String = "5",
    val budget: String = "60", val choice: JsonObject? = null,
    val fallback: String = "", val maxInput: String = "", val contextChars: String = "",
    val check: String = "", val testPath: String = "", val html: String = "", val expected: String = "",
) {
    val planSelected: Boolean get() = stagedPlan ?: planInstruction.containsMatchIn(brief.trim())
    fun workspace(id: String) = copy(project = id, skills = emptyList(), target = "", check = "", testPath = "", html = "", expected = "")
    fun payload(capabilities: JsonObject = buildJsonObject {}, attachments: List<MissionFile> = emptyList()): JsonObject = buildJsonObject {
        fun number(text: String, range: IntRange, label: String): Int =
            text.toIntOrNull()?.takeIf { it in range } ?: error(label + "应为 " + range.first + "–" + range.last)
        fun lines(text: String) = text.lines().map(String::trim).filter(String::isNotEmpty)
        missionMessage(brief, attachments, capabilities, first = true).forEach { (key, value) -> put(key, value) }
        val criteria = lines(requirements)
        require(criteria.size <= 12 && criteria.all { it.length <= 500 }) { "验收标准最多 12 条，每条 500 字" }
        put("requirements", JsonArray(criteria.map(::JsonPrimitive)))
        if (project.isNotBlank()) put("projectId", project)
        val agent = capabilities.yes("agent")
        val planned = planSelected || criteria.isNotEmpty() || goal.isNotBlank() || check.isNotBlank() ||
            html.isNotBlank() || learning.isNotEmpty()
        if (agent) {
            put("flow", if (planned) "sprint" else "agent")
            if (project.isNotBlank()) put("workspace", if (realProject && capabilities.yes("execute")) "project" else "staged")
            if (deviceTools && capabilities.yes("devices")) put("devices", true)
            if (network && capabilities.yes("webFetch")) put("network", true)
        }
        put("reviewPlan", review && (!agent || planned))
        put("team", team)
        put("maxCalls", number(budget, 3..600, "调用次数"))
        put("maxAttempts", number(attempts, 1..20, "每阶段尝试次数"))
        if (fallback.isNotBlank()) put("fallback", fallback.trim())
        if (maxInput.isNotBlank()) put("maxInput", number(maxInput, 10000..50000000, "总输入字符上限"))
        if (contextChars.isNotBlank()) put("contextChars", number(contextChars, 32000..500000, "单次上下文字符数"))
        choice?.let { put("choice", it) }
        if (shell.isNotEmpty()) put("shell", "ask")
        val sites = lines(origins).distinct()
        if (sites.isNotEmpty()) {
            require(sites.size <= 12 && sites.all {
                runCatching { java.net.URI(it) }.getOrNull()?.let { u ->
                    u.scheme == "https" && u.host?.contains(".") == true && u.userInfo == null &&
                        u.path in listOf("", "/") && u.query == null && u.fragment == null
                } == true
            }) { "每行填写一个 HTTPS 网站来源，不含路径或登录信息" }
            putJsonObject("web") {
                put("mode", "ask")
                put("origins", JsonArray(sites.map(::JsonPrimitive)))
                put("interactive", interactive)
            }
        }
        if (tools.isNotEmpty()) put("mcp", JsonArray(tools))
        if (skills.isNotEmpty()) put("skillIds", JsonArray(skills.map(::JsonPrimitive)))
        if (autoMatch) put("matchSkills", true)
        if (library) put("accessLibrary", true)
        if (learning.isNotEmpty()) putJsonObject("learning") {
            put("mode", learning)
            if (target in skills) put("target", target)
        }
        if (goal.isNotBlank()) putJsonObject("goal") {
            put("condition", goal.trim())
            put("intervalMinutes", number(interval, 1..1440, "间隔分钟"))
            put("maxRounds", number(rounds, 1..100, "最大轮数"))
            put("expiresHours", number(hours, 1..168, "到期小时"))
        }
        if (check.isNotEmpty() || html.isNotBlank()) putJsonObject("verification") {
            require(check !in listOf("run", "build") || testPath.trim().matches(Regex("""(?i).+\.[cm]?[jt]sx?"""))) {
                "构建或运行需要填写 JS 或 TS 文件的相对路径"
            }
            require(html.isBlank() || html.trim().matches(Regex("""(?i).+\.html?"""))) { "页面验收需要 HTML 文件的相对路径" }
            put("mode", "ask")
            putJsonArray("commands") {
                if (check.isNotEmpty()) addJsonObject {
                    put("kind", check)
                    put("path", if (check == "typecheck") "" else testPath.trim())
                }
            }
            if (html.isNotBlank()) putJsonObject("browser") {
                put("path", html.trim())
                putJsonArray("steps") {
                    if (expected.isNotBlank()) addJsonObject {
                        put("action", "expect")
                        put("selector", "body")
                        put("value", expected.trim())
                    }
                }
            }
        }
    }
}
