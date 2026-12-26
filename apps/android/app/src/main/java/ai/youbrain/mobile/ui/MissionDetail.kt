package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.ui.theme.IosTheme
import ai.youbrain.mobile.ui.components.IosIcons
import androidx.compose.ui.Alignment
import androidx.compose.ui.unit.dp
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.*
import ai.youbrain.mobile.ui.markdown.MarkdownContent
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private val phoneTime = DateTimeFormatter.ofPattern("MM-dd HH:mm")
internal fun localTime(time: String): String = runCatching {
    val instant = time.toLongOrNull()?.let(Instant::ofEpochMilli) ?: Instant.parse(time)
    instant.atZone(ZoneId.systemDefault()).format(phoneTime)
}.getOrDefault("")

@Composable
internal fun MissionDetail(s: MissionSession, m: Obj) {
    val c = IosTheme.colors
    val status = m.str("status")
    val request = m.obj("request")
    val done = status == "passed"
    val available = !s.busy && s.connection.isEmpty()
    var followChoice by remember(m.str("id")) { mutableStateOf<Obj?>(null) }
    if (m.rows("history").isNotEmpty()) MFold("之前的对话") {
        m.rows("history").forEach { turn ->
            Text(turn.str("user"), color = c.text2)
            Text(turn.str("answer"), color = c.label)
        }
    }
    MCard(request.str("brief")) {
        m.lines("notes").forEach { Text(it, color = c.text2) }
        if (m.num("total") > 0) Text(m.str("title"), color = c.label)
        MissionProgress(m)
        MHint(m.str("project").ifEmpty { "独立任务" } + " · " + m.str("model").ifBlank { m.str("provider") })
        Text(m.str("message").ifEmpty { m.rows("events").lastOrNull()?.str("message").orEmpty() }, color = c.text2)
        if (m.str("nextAt").isNotEmpty()) MHint("下次检查 " + localTime(m.str("nextAt")))
        if (request.obj("goal").isNotEmpty()) {
            MHint("目标  " + request.obj("goal").str("condition"))
            m.rows("rounds").takeLast(3).forEach { MHint((if (it.yes("reached")) "达成 · " else "待复查 · ") + it.str("reason")) }
        }
    }
    if (status != "cancelled" && !done) {
        MissionModelPicker(s.options ?: blankObject, request["choice"] as? Obj, available, m) { choice ->
            s.act(m, "switchModel", args = buildJsonObject { put("choice", choice) })
        }
        MissionControls(s, m, available)
    }
    if (done) {
        val answer = m.rows("sprints").lastOrNull()?.rows("attempts")?.lastOrNull()?.str("answer").orEmpty()
        if (answer.isNotEmpty()) MCard("交付结果") {
            BoxWithConstraints(Modifier.fillMaxWidth()) {
                val width = maxWidth
                SelectionContainer { MarkdownContent(answer, width) }
            }
        }
        if ("providers" in (s.options ?: blankObject)) {
            var follow by remember(m.str("id")) { mutableStateOf("") }
            MField("继续追问", follow, true) { follow = it }
            MissionModelPicker(s.options ?: blankObject, followChoice ?: (request["choice"] as? Obj), available, m) { followChoice = it }
            MButton("发送", available && follow.isNotBlank(), true) {
                s.act(m, "followup", args = buildJsonObject {
                    put("note", follow.trim())
                    followChoice?.let { put("choice", it) }
                })
            }
        }
    }
    if (m.rows("files").isNotEmpty()) MCard(if (m.yes("applied")) "已应用的文件" else "暂存文件") {
        m.rows("files").forEachIndexed { index, file ->
            key(file.str("path")) {
                MFold((if (file.yes("added")) "新增  " else "修改  ") + file.str("path")) {
                    key(m.num("version"), m.str("updatedAt")) {
                        FileContent(s, m.str("id") + "/file/" + index, null)
                    }
                }
            }
        }
        if (done && !m.yes("applied") && request.str("projectId").isNotEmpty()) {
            MHint("请核对变更和验收记录，确认后会写入执行设备。")
            MButton("应用到项目", available, true) {
                s.act(m, "apply", "将 " + m.rows("files").size + " 个文件写入「" + m.str("project") + "」？\n" +
                    m.rows("files").joinToString("\n") { it.str("path") })
            }
        }
    }
    if (done && request.obj("todo").isNotEmpty() && !m.yes("todoDone")) {
        MButton("将关联 TODO 标为完成", available) { s.act(m, "finishTodo", request.obj("todo").str("title")) }
    }
    if (m.rows("board").isNotEmpty()) MissionTeam(s, m, available)
    val tools = m.rows("toolRuns")
    if (tools.isNotEmpty()) MFold("工具活动  ·  " + tools.size, tools.any { it.str("state") == "running" }) {
        tools.asReversed().forEach { row ->
            key(row.str("id")) {
                val action = row.obj("action")
                val state = row.str("state")
                val label = when (state) {
                    "done" -> "成功"
                    "running" -> "执行中"
                    "interrupted" -> "已中断"
                    "denied" -> "已拒绝"
                    else -> "失败"
                }
                MFold(label + "  ·  " + toolName(action), state == "running" || state == "failed") {
                    ToolPreview(action)
                    MCode(row.str("output"))
                    if (row.yes("hasImage")) Screenshot(s, m.str("id") + "/shot/" + row.str("id"))
                    if (state == "running") MButton("停止工具", available) {
                        s.act(m, "stopTool", args = buildJsonObject { put("toolId", row.str("id")) })
                    }
                }
            }
        }
    }
    if (m.rows("evidence").isNotEmpty()) MFold("最近一次检查", m.rows("evidence").any { !it.yes("ok") }) {
        m.rows("evidence").forEachIndexed { n, check ->
            MHint((if (check.yes("ok")) "通过 · " else "未通过 · ") + check.str("label"))
            MCode(check.str("output"))
            if (check.yes("hasImage")) Screenshot(s, m.str("id") + "/proof/" + n)
        }
    }
    if (m.rows("sprints").isNotEmpty() && m.str("waiting") != "plan") MFold("阶段与验收") {
        Stages(s, m)
    }
    if (done && m.obj("skill").isNotEmpty()) SkillEditor(s, m, available)
    MFold("任务说明与调用记录") {
        MCode(request.str("brief"))
        request.lines("requirements").forEach { MHint("• " + it) }
        m.lines("notes").forEach { MHint(it) }
        MHint("已调用 " + m.num("calls") + "/" + request.str("maxCalls").ifEmpty { "600" } + " 次 · 压缩 " + m.num("compressed") + " 次")
        m.rows("usage").forEach {
            MHint(stageLabel(it.str("role")) + " · " + it.str("model") + " · " + it.num("calls") + " 次 · 输入 " + it.num("input") + " · 输出 " + it.num("output") + " 字符")
        }
    }
    MFold("执行时间线", status == "running", IosIcons.Layers) {
        m.rows("events").asReversed().forEachIndexed { index, e ->
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Spacer(Modifier.padding(top = 6.dp).size(8.dp).background(
                    if (index == 0) c.accent else c.tertiaryFill, androidx.compose.foundation.shape.CircleShape))
                Column {
                    MHint(localTime(e.str("at")) + "  ·  " + stageLabel(e.str("role")))
                    Text(e.str("message"), color = c.label, fontSize = 14.sp, lineHeight = 21.sp)
                }
            }
        }
    }
}

@Composable
private fun MissionControls(s: MissionSession, m: Obj, enabled: Boolean) {
    val request = m.obj("request")
    val waiting = m.str("waiting")
    val status = m.str("status")
    var input by remember(m.str("id"), m.lines("notes").size, waiting) { mutableStateOf("") }
    val exhausted = m.num("calls") >= (request.str("maxCalls").toIntOrNull() ?: 600) ||
        (m.str("expiresAt").toLongOrNull()?.let { it <= System.currentTimeMillis() } == true) ||
        (request.obj("goal").isNotEmpty() && m.rows("rounds").size >= request.obj("goal").num("maxRounds"))
    if (status == "running" && "skill" in m) {
        MButton("停止学习，保留交付", enabled) { s.act(m, "pause") }
        return
    }
    if (status == "running" || status == "scheduled") {
        if (status == "running" && (m.num("total") == 0 || m.num("current") < m.num("total"))) {
            MFold("追加指令") {
                MField("下一个模型步骤生效", input, true) { input = it }
                MButton("发送指令", enabled && input.isNotBlank()) {
                    s.act(m, "steer", args = buildJsonObject { put("note", input.trim()) })
                }
            }
        }
        MRow {
            MButton("暂停", enabled) { s.act(m, "pause") }
            MButton("终止", enabled) { s.act(m, "cancel", "终止后不能继续。保留已有产物，确定终止？") }
        }
        return
    }
    MCard(when (waiting) {
        "operation" -> "工具请求  ·  " + toolName(m.obj("pendingTool"))
        "verification" -> "批准本轮验证"
        "plan" -> "请核对执行计划"
        "question" -> "等待你的回答"
        else -> "继续处理"
    }, attention = waiting == "operation" || waiting == "verification") {
        if (exhausted) MHint("已达到预算或目标上限，可终止后拆分任务。")
        when (waiting) {
            "operation", "verification" -> {
                if (waiting == "operation") ToolPreview(m.obj("pendingTool"))
                else {
                    MHint("将对当前暂存文件执行以下检查，请先核对文件。")
                    val checks = request.obj("verification")
                    checks.rows("commands").forEach {
                        val label = when (it.str("kind")) {
                            "test" -> "运行测试"
                            "typecheck" -> "类型检查"
                            "build" -> "构建"
                            "run" -> "运行程序"
                            else -> it.str("kind")
                        }
                        MHint(label)
                        MCode(it.str("path"))
                    }
                    val browser = checks.obj("browser")
                    if (browser.isNotEmpty()) {
                        MHint("隔离浏览器验收")
                        MCode(browser.str("path"))
                        browser.rows("steps").forEach {
                            MCode(listOf(it.str("action"), it.str("selector"), it.str("value")).joinToString("  "))
                        }
                    }
                }
                MRow {
                    MButton("仅允许这一次", enabled && !exhausted, true) {
                        s.act(m, "approve", "确认仅允许当前这一次操作？\n" +
                            if (waiting == "operation") toolName(m.obj("pendingTool")) else "执行本轮验证")
                    }
                    MButton(if (waiting == "operation" && !exhausted) "拒绝并换方法" else "拒绝并终止", enabled) {
                        s.act(m, "deny", if (waiting == "verification" || exhausted) "拒绝并终止当前任务？" else "")
                    }
                }
            }
            else -> {
                if (waiting == "plan") m.rows("sprints").forEachIndexed { index, stage ->
                    Text((index + 1).toString() + ". " + stage.str("title"), color = IosTheme.colors.label)
                    MHint(stage.str("objective"))
                    stage.rows("criteria").forEach { MHint("• " + it.str("description") + " ≥ " + it.num("threshold")) }
                }
                MField(if (waiting == "question") "你的回答" else "补充要求（可选）", input, true) { input = it }
                MButton(if (status == "failed") "重试" else if (waiting == "plan") "确认并执行" else "继续", enabled && !exhausted && (waiting != "question" || input.isNotBlank()), true) {
                    s.act(m, "resume", args = buildJsonObject {
                        if (input.isNotBlank()) put("note", input.trim())
                    })
                }
            }
        }
        MButton("终止任务", enabled) { s.act(m, "cancel", "确认终止任务？已有产物会保留。") }
    }
}

private fun toolName(a: Obj) = when (a.str("tool")) {
    "shell" -> "Shell"
    "web" -> "网页 · " + a.str("action")
    "mcp" -> a.str("server") + " / " + a.str("name")
    else -> "工具"
}

@Composable
private fun ToolPreview(a: Obj) {
    when (a.str("tool")) {
        "shell" -> {
            MHint((if (a.yes("background")) "后台" else "前台") + " · " + a.num("timeout") + " 秒 · 断网快照")
            MCode(a.str("command"))
            if (a.lines("outputs").isNotEmpty()) MHint("暂存  " + a.lines("outputs").joinToString())
        }
        "web" -> {
            MHint(a.obj("page").str("site"))
            MHint(a.str("selector"))
            when (a.str("action")) {
                "submit" -> {
                    val form = runCatching { Json.parseToJsonElement(a.str("value")).jsonObject }.getOrNull()
                    MHint("提交后可能无法撤销，请核对目标和全部字段")
                    if (form != null) {
                        MCode("POST " + form.str("url"))
                        (form["fields"] as? JsonArray)?.forEach { MCode(it.toString()) }
                    } else MCode(a.str("value"))
                }
                "evaluate" -> { MHint("脚本可能修改网页或发起请求"); MCode(a.str("value")) }
                else -> MCode(a.str("value"))
            }
        }
        "mcp" -> { MHint("将发给该服务的参数"); MCode(a.str("argumentsJson")) }
    }
}


@Composable
private fun FileContent(s: MissionSession, route: String, revision: Int?) {
    var view by remember(route) { mutableStateOf<Obj?>(null) }
    var error by remember(route) { mutableStateOf("") }
    LaunchedEffect(route) {
        runCatching { s.call(route) }.onSuccess { view = it }.onFailure { error = it.message ?: "读取失败，请重新展开" }
    }
    val file = view
    if (file == null) MHint(error.ifEmpty { "正在读取文件…" })
    else {
        if (revision != null) MHint("第 " + revision + " 版  ·  " + file.str("path"))
        if (file["original"] is JsonPrimitive && file["original"] !is JsonNull) {
            MHint("修改前")
            MCode(file.str("original"))
        }
        MHint("交付内容")
        MCode(file.str("content").ifEmpty { "（空文件）" })
    }
}

@Composable
private fun Screenshot(s: MissionSession, route: String) {
    var show by remember(route) { mutableStateOf(false) }
    var image by remember(route) { mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null) }
    var error by remember(route) { mutableStateOf("") }
    MButton(if (show) "收起截图" else "查看截图") { show = !show }
    if (show) {
        LaunchedEffect(route) {
            if (image != null) return@LaunchedEffect
            error = ""
            runCatching {
                val encoded = s.call(route).str("image").substringAfter(',')
                withContext(Dispatchers.Default) {
                    val bytes = Base64.decode(encoded, Base64.DEFAULT)
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size).asImageBitmap()
                }
            }.onSuccess { image = it }.onFailure { error = "截图不可用，请刷新" }
        }
        image?.let { Image(it, "验收截图", modifier = Modifier.fillMaxWidth()) } ?: MHint(error.ifEmpty { "加载截图…" })
    }
}

@Composable
private fun Stages(s: MissionSession, m: Obj) {
    m.rows("sprints").forEachIndexed { index, stage ->
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (stage.yes("passed")) Icon(IosIcons.CheckCircle, "已通过", Modifier.size(18.dp), tint = IosTheme.colors.successText)
            else Text((index + 1).toString(), color = IosTheme.colors.accentText)
            Text(stage.str("title"), color = IosTheme.colors.label, fontWeight = FontWeight.SemiBold)
        }
        MHint(stage.str("objective"))
        stage.rows("criteria").forEach { MHint("• " + it.str("description") + " ≥ " + it.num("threshold")) }
        stage.rows("attempts").forEachIndexed { i, attempt ->
            MFold("第 " + (i + 1) + " 轮 · " + if (attempt.yes("passed")) "通过" else "需修订") {
                MCode(attempt.str("answer"))
                MHint(attempt.str("feedback"))
                attempt.rows("grades").forEach { MHint(it.str("criterionId") + " · " + it.num("score") + " 分  " + it.str("feedback")) }
                attempt.rows("evidence").forEachIndexed { n, evidence ->
                    MHint((if (evidence.yes("ok")) "✓ " else "× ") + evidence.str("label"))
                    MCode(evidence.str("output"))
                    if (evidence.yes("hasImage")) Screenshot(s, m.str("id") + "/proof/" + index + "/" + i + "/" + n)
                }
                MFold("本轮文件版本") {
                    val path = (index + 1).toString() + "/" + (i + 1)
                    var files by remember { mutableStateOf<List<Obj>?>(null) }
                    var error by remember { mutableStateOf("") }
                    LaunchedEffect(path) {
                        runCatching { s.call(m.str("id") + "/history/" + path) }
                            .onSuccess { files = it.rows("files") }
                            .onFailure { error = it.message ?: "无法读取本轮文件" }
                    }
                    if (files == null) MHint(error.ifBlank { "正在读取…" })
                    if (files?.isEmpty() == true) MHint("本轮没有文件变更")
                    files?.forEachIndexed { n, f ->
                        MFold(f.str("path")) {
                            FileContent(s, m.str("id") + "/revision/" + path + "/" + n, i + 1)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun MissionTeam(s: MissionSession, m: Obj, enabled: Boolean) {
    val board = m.rows("board")
    fun display(id: String) = when (id) {
        "user" -> "我"
        "all" -> "全组"
        "lead" -> "主控"
        else -> board.find { it.str("id") == id }?.str("job") ?: "成员"
    }
    MFold("协作看板  ·  " + board.size, true) {
        board.forEach { member ->
            val id = member.str("id")
            val state = member.str("state")
            val status = when (state) {
                "working" -> "执行中"
                "blocked" -> "受阻"
                "done" -> "完成"
                else -> "等待"
            }
            key(id) {
                MFold(status + "  ·  " + member.str("job")) {
                    MHint(member.str("path").ifEmpty { member.str("device") })
                    MHint(member.str("model"))
                    MCode(member.str("result"))
                    if (state == "working" && member.str("group").isNotBlank()) {
                        var note by remember(member.num("revision")) { mutableStateOf("") }
                        var model by remember(member.num("revision")) { mutableStateOf("") }
                        MField("只发给这位成员", note) { note = it }
                        MField("下一步模型（可选）", model) { model = it }
                        MRow {
                            MButton("发送", enabled && (note.isNotBlank() || model.isNotBlank()), true) {
                                s.act(m, "messageMember", args = buildJsonObject {
                                    put("memberId", id)
                                    if (note.isNotBlank()) put("note", note.trim())
                                    if (model.isNotBlank()) putJsonObject("models") { put("generator", model.trim()) }
                                })
                            }
                            MButton("停止成员", enabled) {
                                s.act(m, "stopMember", "只停止该成员？", buildJsonObject { put("memberId", id) })
                            }
                        }
                    }
                }
            }
        }
        m.rows("posts").asReversed().forEach { p ->
            MHint(display(p.str("from")) + " → " + display(p.str("to")) + " · " + localTime(p.str("at")))
            Text(p.str("message"), color = IosTheme.colors.label)
        }
    }
}

@Composable
private fun SkillEditor(s: MissionSession, m: Obj, enabled: Boolean) {
    val skill = m.obj("skill")
    val revision = skill.num("revision")
    MFold(if (revision > 0) "技能  ·  v" + revision + if (skill.yes("enabled")) " 已启用" else " 已停用" else "审阅技能草稿") {
        MHint(m.str("learningNote"))
        key(revision) {
            var name by remember { mutableStateOf(skill.str("name")) }
            var description by remember { mutableStateOf(skill.str("description")) }
            var procedure by remember { mutableStateOf(skill.str("procedure")) }
            MField("技能名称", name) { name = it }
            MField("适用场景", description, true) { description = it }
            MField("步骤和验证方法", procedure, true) { procedure = it }
            fun save(action: String, message: String) {
                s.act(m, action, message, buildJsonObject {
                    putJsonObject("skill") { put("name", name.trim()); put("description", description.trim()); put("procedure", procedure.trim()) }
                })
            }
            MRow {
                MButton("保存并启用", enabled, true) { save("saveSkill", "将这个流程保存到当前工作区？") }
                if (m.obj("request").obj("learning").str("target").isNotEmpty() && m.num("upgraded") == 0)
                    MButton("更新原技能", enabled) { save("updateSkill", "替换之前选择的技能版本？") }
                if (skill.yes("enabled")) MButton("停用", enabled) { s.act(m, "disableSkill", "停用该技能？") }
                if (m.obj("previousSkill").isNotEmpty()) MButton("恢复上一版", enabled) { s.act(m, "restoreSkill", "恢复上次保存的技能版本？") }
            }
        }
    }
}
