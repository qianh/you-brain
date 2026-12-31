package ai.youbrain.mobile.data

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

val releaseEnvironments = linkedMapOf("gray" to "灰度", "prod_advance" to "生产预发", "prod" to "生产")
val releaseModes = linkedMapOf("package" to "仅打包", "apply" to "打包并申请", "publish" to "打包并发布")
val releaseActions = mapOf("apply" to "申请发布", "publish" to "发布此镜像", "refresh" to "回查进度",
    "start" to "开始发布", "confirm" to "确认发布", "promote" to "提交生产", "cancel" to "取消预发", "attach" to "核对并关联")

@Serializable
data class GitBranch(val branch: String, val sha: String)

@Serializable
data class ReleaseProject(
    val env: String, val app: String, val git: String, val prod: String,
    val platform: String, val branches: List<GitBranch>,
)

@Serializable
data class ReleaseBoard(val connection: String, val releases: List<Release>)

@Serializable
data class Release(
    val id: String, val revision: Int, val app: String, val name: String, val env: String,
    val branch: String, val sha: String, val git: String, val platform: String, val prod: String,
    val mode: String, val phase: String, val busy: Boolean, val verified: Boolean,
    val pending: String? = null, val taskId: String? = null, val pid: String? = null,
    val prePid: String? = null, val image: String? = null, val error: String? = null,
    val updatedAt: String = "",
) {
    val label: String get() = when (phase) {
        "checking" -> "核对版本中"
        "building" -> "打包中"
        "packaged" -> if (busy) "正在核对镜像" else "镜像已生成"
        "creating" -> "申请中"
        "created" -> "工单已创建"
        "approval" -> "等待审批"
        "ready" -> "待开始发布"
        "publishing" -> "发布中"
        "online" -> if (env == "prod_advance") "预发成功" else "上线待确认"
        "confirmed" -> "已确认"
        "cancelled" -> "已取消预发"
        "failed" -> "执行失败"
        else -> "结果待核实"
    }

    val needsAttention get() = !busy && (pending != null || phase in listOf("online", "ready", "packaged", "uncertain"))

    val actions: List<String> get() = buildList {
        if (busy) return@buildList
        if (pending != null) {
            if (image != null && ((pid == null && pending == "create") ||
                    (pending == "promote" && prePid == null))) add("attach")
            if (pid != null || (pending == "build" && taskId != null)) add("refresh")
            return@buildList
        }
        if (phase == "packaged" && image != null && pid == null) addAll(listOf("apply", "publish"))
        if (pid == null) return@buildList
        add("refresh")
        when (phase) {
            "ready" -> add("start")
            "online" -> if (env == "prod_advance") addAll(listOf("cancel", "promote")) else add("confirm")
        }
    }

    fun follow(action: String, ticket: String = "") = buildJsonObject {
        require(action in actions)
        put("id", id); put("revision", revision); put("action", action)
        put("pid", pid?.let { JsonPrimitive(it) } ?: JsonNull)
        if (action == "attach") {
            require(ticket.matches(Regex("[A-Za-z0-9][A-Za-z0-9_-]{0,99}")) && ticket != pid)
            put("ticket", ticket)
        }
    }
}

data class ReleaseDraft(
    val env: String = "", val project: ReleaseProject? = null, val branch: GitBranch? = null,
    val name: String = "", val mode: String = "package",
) {
    val validName get() = name.trim().matches(Regex("""[\p{L}\p{N}_][\p{L}\p{N} ._/-]{0,99}"""))
    val valid get() = validName && env in releaseEnvironments && mode in releaseModes &&
        project?.env == env && branch != null && branch in project.branches

    fun command(id: String): JsonObject {
        require(valid)
        val target = requireNotNull(project)
        val version = requireNotNull(branch)
        return buildJsonObject {
            put("id", id); put("action", "build"); put("mode", mode); put("env", env)
            put("app", target.app); put("git", target.git); put("prod", target.prod)
            put("platform", target.platform); put("branch", version.branch); put("sha", version.sha)
            put("name", name.trim())
        }
    }
}

@Serializable
data class EvalScores(val total: Int, val twin: Int, val blank: Int, val generic: Int) {
    val gap get() = twin - maxOf(blank, generic)
}

@Serializable
data class EvalProbe(
    val id: String, val layer: String, val day: String? = null, val situation: String,
    val expect: String, val answer: String? = null, val fix: EvalFix? = null,
)
@Serializable
data class EvalFix(val reason: String, val text: String? = null, val verdict: String)
@Serializable
data class PhoneEvaluation(val day: String, val current: EvalScores, val heldOut: EvalScores?, val probes: List<EvalProbe>)

