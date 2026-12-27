// LazyPendingTabBody from Alma AgentPendingTab (MIT), copyright (c) 2025-2026 yetone.
// See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.ui.theme.IosTheme
import ai.youbrain.mobile.ui.components.IosIcons
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.material3.*
import androidx.compose.runtime.*
import kotlinx.serialization.json.*

@Composable
internal fun ColumnScope.NewMission(s: MissionSession) {
    val options = s.options ?: return
    val draft = s.draft
    val c = IosTheme.colors
    val provider = options.rows("providers").find { it.str("id") == draft.choice?.str("profile") }
    val raw = provider?.str("provider") ?: options.str("provider")
    val title = when (raw) {
        "codex-cli" -> "Codex"
        "claude-cli" -> "Claude"
        else -> provider?.str("name")?.ifBlank { null } ?: raw.ifEmpty { "U-Brain" }
    }
    Column(Modifier.weight(1f).fillMaxWidth()
        .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) { s.focus++ }
        .padding(horizontal = 24.dp), verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
        if (s.busy && !s.settings) {
            CircularProgressIndicator(modifier = Modifier.size(26.dp), strokeWidth = 2.dp)
        } else MissionGlyph(raw, 26.dp)
        Spacer(Modifier.height(10.dp))
        Text(title, color = c.label, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
    }
    MissionComposer(s)
    if (s.settings) MissionOptions(s)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MissionOptions(s: MissionSession) {
    ModalBottomSheet(onDismissRequest = { s.section = ""; s.settings = false }, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("工具、技能和授权", fontWeight = FontWeight.SemiBold, fontSize = 17.sp, modifier = Modifier.weight(1f))
                TextButton({ s.section = ""; s.settings = false }) { Text("完成") }
            }
            MissionConfig(s)
            Spacer(Modifier.height(18.dp))
        }
    }
}

@Composable
private fun MissionConfig(s: MissionSession) {
    val options = s.options ?: return
    val draft = s.draft
    val c = IosTheme.colors
    var tools by remember { mutableStateOf<Map<String, List<Obj>>>(emptyMap()) }
    var workspace by remember { mutableStateOf(false) }
    val skills = options.rows("skills").filter { it.str("projectId") == draft.project }
    val selected = options.rows("projects").find { it.str("id") == draft.project }
    var suggestion by remember(draft.brief) { mutableStateOf("") }
    if (draft.brief.isNotBlank() && "providers" in options) {
        if (suggestion.isBlank()) TextButton(enabled = !s.busy, onClick = {
            s.perform {
                suggestion = s.call("optimize", buildJsonObject {
                    put("text", draft.brief)
                    draft.choice?.let { put("choice", it) }
                }).str("suggestion")
            }
        }) { Text("优化提示词") }
        else MCard("提示词建议") {
            Text(suggestion, color = c.label)
            MRow {
                MButton("采用", !s.busy, true) {
                    s.edit(suggestion)
                    suggestion = ""
                }
                MButton("保留原文", !s.busy) { suggestion = "" }
            }
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Box {
            OutlinedButton(onClick = { workspace = true }, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                shape = RoundedCornerShape(14.dp)) {
                Icon(IosIcons.Folder, null, Modifier.size(17.dp))
                Spacer(Modifier.width(8.dp))
                Text(selected?.str("name") ?: if (draft.project.isEmpty()) "独立任务" else "请选择工作区",
                    modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                Icon(IosIcons.ChevronDown, null, Modifier.size(15.dp))
            }
            DropdownMenu(workspace, { workspace = false }) {
                DropdownMenuItem(text = { Text("独立任务") }, onClick = { workspace = false; s.workspace("") })
                options.rows("projects").forEach { project ->
                    DropdownMenuItem(text = { Text(project.str("name")) }, onClick = {
                        workspace = false
                        s.workspace(project.str("id"))
                    })
                }
            }
        }
        if (options.yes("projectError")) MHint("项目列表暂不可用，仍可创建独立任务。")
        else if (options.rows("projects").isEmpty()) MHint("如需操作项目，请在执行设备的派活设置中开放对应项目。")
        val caps = options.obj("capabilities")
        if (selected != null && caps.yes("execute")) {
            MCheck("真实项目 · 执行命令和写入前确认", draft.realProject) { s.draft = draft.copy(realProject = it) }
        } else if (selected != null) MHint("当前只能暂存文件。在电脑的手机授权中可开启真实命令与派活审批。")
        if (caps.yes("agent")) {
            MCheck("分阶段验收", draft.planSelected) { s.draft = draft.copy(stagedPlan = it) }
            if (!draft.planSelected) MHint("默认直接执行。填写验收标准、持续目标或学习要求后自动分阶段。")
        }
        if (!caps.yes("agent") || draft.planSelected || draft.requirements.isNotBlank() || draft.goal.isNotBlank() ||
            draft.learning.isNotEmpty() || draft.check.isNotBlank() || draft.html.isNotBlank())
            MCheck("先确认计划，再执行", draft.review) { s.draft = draft.copy(review = it) }
    }
    MHint("有相应权限的已授权手机可以管理此任务。离开此页后电脑会继续执行。")
    val access = buildList {
        if (draft.library) add("检索记忆与会话")
        if (draft.learning == "auto") add("自动保存技能")
        if (draft.interactive && draft.origins.isNotBlank()) add("可申请提交表单和执行网页脚本")
    }
    if (access.isNotEmpty()) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
        Icon(IosIcons.Shield, null, Modifier.size(16.dp), tint = c.warnText)
        Text(access.joinToString(" · "), color = c.warnText, fontSize = 13.sp, lineHeight = 19.sp)
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        MFold("验收标准" + if (draft.requirements.isBlank()) "" else " · 已填写", icon = IosIcons.Checklist) {
            MField("每行一条，需逐条通过", draft.requirements, true) { s.draft = draft.copy(requirements = it) }
        }
        MFold("协作与资料" + if (draft.team || draft.library) " · 已开启" else "", icon = IosIcons.Layers) {
            MCheck("允许按需委派 1–4 位成员并行或后台协作", draft.team) { s.draft = draft.copy(team = it) }
            if (options.yes("memory")) MCheck("允许检索执行设备上的记忆和会话", draft.library) { s.draft = draft.copy(library = it) }
        }
        val toolCount = listOf(draft.shell, draft.origins).count { it.isNotBlank() } + draft.tools.size
        MFold("工具与授权" + if (toolCount > 0) " · " + toolCount else "", expanded = s.section == "tools", icon = IosIcons.Shield) {
            MHint("隔离命令在断网快照中执行。真实命令和派活须逐次确认。")
            if (options.obj("capabilities").yes("devices")) MCheck("查询已入网设备，按需申请项目派活", draft.deviceTools) {
                s.draft = draft.copy(deviceTools = it)
            }
            if (options.obj("capabilities").yes("webFetch")) {
                val provider = options.obj("capabilities").str("searchProvider")
                val label = if (provider.isBlank()) "读取公开网页 · 每次确认" else "联网搜索和读取公开网页 · 每次确认 · $provider"
                MCheck(label, draft.network) { s.draft = draft.copy(network = it) }
            }
            if (options.obj("capabilities").yes("commands")) MCheck("隔离 Shell", draft.shell.isNotEmpty()) {
                s.draft = draft.copy(shell = if (it) "ask" else "")
            }
            if (options.obj("capabilities").yes("browser")) {
                MField("允许的网站，每行一个 HTTPS 来源", draft.origins, true) { s.draft = draft.copy(origins = it) }
                if (draft.origins.isNotBlank()) MCheck("允许申请提交同源表单和执行网页表达式", draft.interactive) {
                    s.draft = draft.copy(interactive = it)
                }
            }
            MHint("MCP 仅列出执行设备已登记的服务。加载时会连接服务或运行登记的程序。")
            options.rows("servers").forEach { server ->
                val id = server.str("id")
                MButton("加载 " + id + " · " + server.str("transport"), !s.busy) {
                    s.perform {
                        val rows = s.call("tools", buildJsonObject { put("id", id) }).rows("tools")
                        tools = tools + (id to rows)
                        s.draft = s.draft.copy(tools = s.draft.tools.filter { g ->
                            g.str("server") != id || rows.any { it.str("digest") == g.str("digest") }
                        })
                    }
                }
                tools[id]?.forEach { tool ->
                    val digest = tool.str("digest")
                    val active = draft.tools.any { it.str("digest") == digest }
                    MCheck(tool.str("name"), active) { checked ->
                        val next = draft.tools.filterNot { it.str("digest") == digest }
                        val grant = buildJsonObject {
                            put("name", tool.str("name")); put("server", id); put("digest", digest); put("mode", "ask")
                        }
                        s.draft = draft.copy(tools = if (checked) next + grant else next)
                    }
                    MHint(tool.str("description"))
                }
            }
            draft.tools.forEach { g ->
                if (g.str("server") !in tools) MCheck(g.str("server") + " / " + g.str("name"), true) {
                    s.draft = draft.copy(tools = draft.tools - g)
                }
            }
        }
        MFold("执行检查与页面验收", icon = IosIcons.CheckCircle) {
            if (options.obj("capabilities").yes("commands")) {
                MRow {
                    listOf("" to "不运行", "test" to "bun test", "typecheck" to "类型检查", "build" to "构建", "run" to "运行").forEach { (value, title) ->
                        MButton(title, primary = draft.check == value) { s.draft = draft.copy(check = value) }
                    }
                }
                if (draft.check !in listOf("", "typecheck")) MField("相对文件路径，测试可留空", draft.testPath) { s.draft = draft.copy(testPath = it) }
            }
            if (options.obj("capabilities").yes("browser")) {
                MField("待验收的 HTML 相对路径", draft.html) { s.draft = draft.copy(html = it) }
                if (draft.html.isNotBlank()) MField("页面应包含的文字", draft.expected) { s.draft = draft.copy(expected = it) }
            }
            MHint("每轮检查都先请求确认，失败后重新修订。")
        }
        MFold("持续目标" + if (draft.goal.isBlank()) "" else " · 已开启", expanded = s.section == "goal", icon = IosIcons.Bolt) {
            MField("达到什么条件才停止，留空关闭", draft.goal, true) { s.draft = draft.copy(goal = it) }
            if (draft.goal.isNotBlank()) {
                MField("复查间隔（分钟）", draft.interval) { s.draft = draft.copy(interval = it) }
                MField("最大轮数", draft.rounds) { s.draft = draft.copy(rounds = it) }
                MField("到期时间（小时）", draft.hours) { s.draft = draft.copy(hours = it) }
            }
        }
        MFold("复用技能与验收后学习", expanded = s.section == "skills", icon = IosIcons.Sparkles) {
            MCheck("自动匹配同工作区技能", draft.autoMatch) { s.draft = draft.copy(autoMatch = it) }
            skills.forEach { skill ->
                val id = skill.str("id")
                MCheck(skill.str("name") + " · v" + skill.num("revision"), id in draft.skills) { checked ->
                    if (checked && draft.skills.size >= 3) s.error = "最多选择三项技能"
                    else s.draft = draft.copy(skills = if (checked) draft.skills + id else draft.skills - id,
                        target = if (!checked && draft.target == id) "" else draft.target)
                }
                MHint(skill.str("description"))
            }
            MRow {
                listOf("" to "关闭", "review" to "先审阅", "auto" to "自动保存").forEach { (value, title) ->
                    MButton(title, primary = draft.learning == value) { s.draft = draft.copy(learning = value) }
                }
            }
            if (draft.learning.isNotEmpty()) {
                MHint("通过验收后提炼流程。未选改进目标时创建新技能。")
                skills.filter { it.str("id") in draft.skills }.forEach { skill ->
                    val id = skill.str("id")
                    MCheck("改进 " + skill.str("name"), draft.target == id) { s.draft = draft.copy(target = if (it) id else "") }
                }
            }
        }
        MFold("调用与预算", icon = IosIcons.Gear) {
            MField("全任务模型调用上限", draft.budget) { s.draft = draft.copy(budget = it) }
            MField("每阶段最多尝试次数", draft.attempts) { s.draft = draft.copy(attempts = it) }
            MField("总输入字符上限（可选）", draft.maxInput) { s.draft = draft.copy(maxInput = it) }
            MField("单次上下文字数（可选）", draft.contextChars) { s.draft = draft.copy(contextChars = it) }
        }
    }
}
