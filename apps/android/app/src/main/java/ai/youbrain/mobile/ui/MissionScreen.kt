package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.net.AppUiState
import ai.youbrain.mobile.net.UBrainRepository
import ai.youbrain.mobile.ui.theme.IosTheme
import ai.youbrain.mobile.ui.components.IosIcons
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.tween
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.*
import androidx.activity.compose.BackHandler
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.*

internal typealias Obj = JsonObject
internal val blankObject = buildJsonObject {}
private val phases = mapOf("planner" to "规划", "generator" to "执行", "evaluator" to "验收", "researcher" to "调查")
internal fun stageLabel(phase: String) = phases[phase] ?: phase
internal fun missionStatus(m: Obj): String = when (m.str("status")) {
    "running" -> if ("skill" in m) "提炼经验" else stageLabel(m.str("phase")) + "中"
    "passed" -> if (m.yes("applied")) "已应用" else "已通过"
    "paused" -> if (m.yes("needsInput")) "等你处理" else "已暂停"
    "cancelled" -> "已终止"
    "scheduled" -> "等待复查"
    "failed" -> "需处理"
    else -> "连接中"
}

internal class MissionSession(
    private val api: suspend (String, Obj?) -> Obj,
    private val scope: CoroutineScope,
    initial: String,
) {
    var route by mutableStateOf(initial)
        private set
    var options by mutableStateOf<Obj?>(null)
    var tasks by mutableStateOf<List<Obj>?>(null)
    var task by mutableStateOf<Obj?>(null)
    var draft by mutableStateOf(MissionDraft())
    var error by mutableStateOf("")
    var connection by mutableStateOf("")
    var code by mutableStateOf("")
    var pair by mutableStateOf(false)
    var busy by mutableStateOf(false)
    var refresh by mutableIntStateOf(0)
    var confirm by mutableStateOf<Pair<String, () -> Unit>?>(null)
    private var epoch = 0
    fun navigate(to: String, loaded: Obj? = null) {
        epoch++
        if (to.isEmpty()) options = null
        route = to
        task = loaded
        confirm = null
        error = ""
        connection = ""
        refresh++
    }
    suspend fun call(path: String, body: Obj? = null) = api(path, body)
    private fun failure(t: Throwable): String {
        if (t is MissionFailure) {
            confirm = null
            when (t.code) {
                "PAIR_REQUIRED", "TRUST_REQUIRED" -> {
                    draft = MissionDraft()
                    pair = t.code == "PAIR_REQUIRED"
                    if (!pair) code = ""
                    task = null
                    options = null
                    tasks = null
                }
                "TASK_HIDDEN" -> {
                    task = null
                    tasks = null
                }
                "MEMORY_REQUIRED" -> {
                    draft = draft.copy(library = false)
                    options = null
                }
            }
        }
        return t.message?.take(250) ?: "连接失败，请检查执行设备"
    }
    private var reloadOptions = false
    fun refreshAll() {
        reloadOptions = true
        refresh++
    }
    suspend fun load() {
        if (busy) return
        val ticket = ++epoch
        val current = route
        try {
            if (reloadOptions || options == null || pair || current == "new" || current == "memory") {
                val result = call("options")
                if (ticket != epoch) return
                if (!result.yes("memory")) {
                    if (draft.library) draft = draft.copy(library = false)
                    if (current == "memory") confirm = null
                }
                reloadOptions = false
                options = result
                pair = false
                code = ""
            }
            if (current.isEmpty()) {
                val list = call("list").rows("items")
                if (ticket == epoch) tasks = list
            } else if (current != "new" && current != "memory") {
                val run = call(current)
                if (ticket == epoch && run.str("id") == current) {
                    if (task?.num("version") != run.num("version")) confirm = null
                    task = run
                }
            }
            if (ticket == epoch) connection = ""
        } catch (e: Throwable) {
            currentCoroutineContext().ensureActive()
            if (ticket == epoch) {
                connection = failure(e)
                if (e is MissionFailure) { task = null; confirm = null }
            }
        }
    }
    fun perform(prompt: String = "", work: suspend () -> Unit) {
        if (busy) return
        if (prompt.isNotEmpty()) {
            confirm = prompt to { perform(work = work) }
            return
        }
        epoch++
        busy = true
        error = ""
        scope.launch {
            try { work() }
            catch (e: Throwable) {
                currentCoroutineContext().ensureActive()
                error = failure(e)
            } finally {
                busy = false
                refresh++
            }
        }
    }
    fun act(m: Obj, action: String, prompt: String = "", args: Obj = blankObject) {
        perform(prompt) {
            check(route == m.str("id") && task?.num("version") == m.num("version")) { "状态已变化，请重新核对" }
            val result = call(route, decision(m, action, args))
            if (action == "followup") {
                check(MissionLink.validId(result.str("id"))) { "未能打开新一轮，请刷新任务列表" }
                navigate(result.str("id"), result)
            } else task = result
            if (action.endsWith("Skill")) options = null
        }
    }
}

@Composable
internal fun MissionScreen(state: AppUiState, repository: UBrainRepository, target: MissionLink, close: () -> Unit) =
    key(state.deviceId, target) {
        val devices = repository.managedDevices().filterNot { it.id.startsWith("android-") }
        var selected by remember { mutableStateOf(target.device.ifBlank {
            devices.firstOrNull { it.online && it.dispatch?.viewT3 == true }?.id ?: devices.firstOrNull()?.id.orEmpty()
        }) }
        LaunchedEffect(devices) {
            if (selected.isEmpty()) selected = devices.firstOrNull { it.online && it.dispatch?.viewT3 == true }?.id
                ?: devices.firstOrNull()?.id.orEmpty()
        }
        val device = devices.find { it.id == selected }
        var menu by remember { mutableStateOf(false) }
        key(selected) {
            val scope = rememberCoroutineScope()
            val session = remember {
                val forDevice = selected
                MissionSession({ route, body -> repository.mission(forDevice, route, body) }, scope,
                    if (target.device == forDevice && target.id.isNotEmpty()) target.id else "new")
            }
            val c = IosTheme.colors
            val lifecycle = LocalLifecycleOwner.current
            val back = { if (session.route.isNotEmpty()) session.navigate("") else close() }
            BackHandler { if (!session.busy) back() }
            val displayed = session.task?.str("id")?.takeIf {
                it == session.route && device?.online == true && session.connection.isEmpty() && session.options != null && !session.pair
            }
            LaunchedEffect(selected, displayed, lifecycle) {
                val link = MissionLink(selected, displayed ?: return@LaunchedEffect)
                lifecycle.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                    VisibleMission.enter(link)
                    try { awaitCancellation() } finally { VisibleMission.leave(link) }
                }
            }
            LaunchedEffect(selected, device?.online, session.route, session.refresh, lifecycle) {
                if (device == null || !device.online) return@LaunchedEffect
                lifecycle.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
                    do {
                        session.load()
                        val running = session.task?.str("status") == "running"
                        delay(if (running) 2200 else if (session.pair) 5000 else 9000)
                    } while (isActive && (session.pair || session.route != "new" || session.connection.isNotBlank()))
                }
            }
            Column(Modifier.fillMaxSize().background(c.groupedBg).imePadding()) {
                Row(Modifier.fillMaxWidth().background(c.chromeBg).padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    TextButton(enabled = !session.busy, onClick = back) {
                        Icon(IosIcons.ChevronLeft, null, Modifier.size(17.dp))
                        Text(if (session.route.isEmpty()) "主控" else "任务")
                    }
                    Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                        Row(Modifier.clip(RoundedCornerShape(12.dp)).clickable(enabled = !session.busy, role = Role.Button) { menu = true }
                            .heightIn(min = 48.dp).padding(horizontal = 10.dp), verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Icon(IosIcons.Laptop, null, Modifier.size(17.dp), tint = c.text2)
                            Text(device?.let { state.displayName(it) } ?: "选择执行设备", color = c.label, maxLines = 1,
                                overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f, fill = false))
                            Icon(IosIcons.ChevronDown, null, Modifier.size(14.dp), tint = c.text2)
                        }
                        DropdownMenu(menu, { menu = false }) {
                            devices.forEach { dev ->
                                DropdownMenuItem(text = { Text(state.displayName(dev) + if (dev.online) "" else " · 离线") },
                                    onClick = { menu = false; selected = dev.id })
                            }
                        }
                    }
                    IconButton(onClick = { session.refreshAll() }, enabled = !session.busy) {
                        Icon(IosIcons.Refresh, "刷新", Modifier.size(19.dp), tint = c.text2)
                    }
                }
                if (session.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                val warning = session.error.ifBlank { session.connection }
                if (warning.isNotBlank() && !session.pair) Text(warning, color = c.warnText,
                    modifier = Modifier.fillMaxWidth().background(c.warnSoft).clickable { session.error = ""; session.refresh++ }.padding(12.dp))
                key(session.route) {
                    Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        when {
                            device == null || !device.online -> MCard("等待执行设备") {
                                MHint("选择一台在线电脑。请在电脑的跨设备派活设置中开启远程查看并信任这台手机。")
                                MButton("选择设备") { menu = true }
                            }
                            session.pair -> MCard("连接自主任务") {
                                MHint("申请后，在电脑「指挥台 → 自主任务 → 新任务 → 工具 → 手机授权」刷新并核对识别码。申请有效期为 5 分钟。")
                                if (session.code.isNotEmpty()) Text(session.code, color = c.accentText, fontSize = 26.sp, fontFamily = FontFamily.Monospace)
                                if (session.error.isNotEmpty()) MHint(session.error)
                                MButton(if (session.code.isEmpty()) "申请授权" else "重新申请", !session.busy, true) {
                                    session.perform { session.code = session.call("pair", blankObject).str("code") }
                                }
                            }
                            session.options == null -> MHint(if (session.connection.isEmpty()) "正在读取执行设备…" else "点刷新重试")
                            session.route.isEmpty() -> MissionIndex(session)
                            session.route == "new" -> NewMission(session)
                            session.route == "memory" -> MissionMemory(session)
                            else -> session.task?.let { MissionDetail(session, it) }
                                ?: MHint(if (session.connection.isBlank()) "正在核对任务状态…" else "可返回任务列表，查看当前有权访问的任务。")
                        }
                        Spacer(Modifier.height(24.dp))
                    }
                    if (device?.online == true && !session.pair && session.options != null &&
                        (session.route.isEmpty() || session.route == "new")) MissionDock(session)
                }
            }
            session.confirm?.let { (message, accept) ->
                AlertDialog(onDismissRequest = { session.confirm = null }, title = { Text("确认操作") },
                    text = { Text(message) }, dismissButton = { TextButton(onClick = { session.confirm = null }) { Text("返回") } },
                    confirmButton = { Button(onClick = { session.confirm = null; accept() }) { Text("确认") } })
            }
        }
    }

@Composable
private fun MissionIndex(s: MissionSession) {
    val c = IosTheme.colors
    AgentHeading("任务列表")
    val tasks = s.tasks
    var search by remember { mutableStateOf("") }
    if (tasks == null) {
        MHint("正在读取任务…")
        return
    }
    if (tasks.isEmpty()) {
        MCard("创建第一个任务") {
            MHint("写下想要的结果，电脑会继续执行。已有任务可在电脑的「手机管理」中开放。")
        }
        return
    }
    OutlinedTextField(search, { search = it }, singleLine = true, shape = RoundedCornerShape(16.dp),
        modifier = Modifier.fillMaxWidth(), placeholder = { Text("搜索任务或项目") },
        leadingIcon = { Icon(IosIcons.Search, null, Modifier.size(18.dp)) },
        trailingIcon = if (search.isBlank()) null else ({
            IconButton(onClick = { search = "" }) { Icon(IosIcons.Close, "清除搜索", Modifier.size(17.dp)) }
        }))
    val (pending, recent) = groupMissions(tasks, search)
    if (pending.isEmpty() && recent.isEmpty()) MHint("没有匹配的任务")
    listOf("等你处理" to pending, "最近任务" to recent).forEach { (label, rows) ->
        if (rows.isNotEmpty()) {
            Text(label + "  " + rows.size, color = c.secondaryLabel, fontSize = 13.sp, fontWeight = FontWeight.Medium,
                modifier = Modifier.padding(start = 4.dp, top = 6.dp))
            rows.forEach { task ->
                key(task.str("id")) {
                    MCard(task.str("title"), { s.navigate(task.str("id")) }) {
                        MissionProgress(task)
                        MHint(task.str("project").ifEmpty { "独立任务" } + " · " + localTime(task.str("updatedAt")))
                    }
                }
            }
        }
    }
}

internal fun groupMissions(tasks: List<Obj>, query: String): Pair<List<Obj>, List<Obj>> {
    val term = query.trim()
    return tasks.filter { it.str("title").contains(term, ignoreCase = true) || it.str("project").contains(term, ignoreCase = true) }
        .partition { it.yes("needsInput") || it.str("status") == "failed" }
}

@Composable
internal fun MissionProgress(m: Obj) {
    val c = IosTheme.colors
    val total = m.num("total")
    val current = m.num("current")
    val color = when {
        m.yes("needsInput") || m.str("status") == "failed" -> c.warnText
        m.str("status") == "passed" -> c.successText
        m.str("status") == "running" -> c.accentText
        else -> c.secondaryLabel
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Spacer(Modifier.size(8.dp).background(color, RoundedCornerShape(50)))
        Text(missionStatus(m) + if (total > 0) " · " + current + "/" + total else "",
            color = color, fontSize = 14.sp, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
        MHint(m.num("calls").toString() + " 次调用")
    }
    if (total > 0) Row(Modifier.fillMaxWidth().semantics {
        progressBarRangeInfo = ProgressBarRangeInfo(current.coerceIn(0, total).toFloat(), 0f..total.toFloat())
    }, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        repeat(total) { i ->
            val fill = when {
                i < current -> c.success
                i == current -> color
                else -> c.tertiaryFill
            }
            Spacer(Modifier.weight(1f).height(4.dp).background(fill, RoundedCornerShape(50)))
        }
    }
}

@Composable
internal fun MCard(title: String, click: (() -> Unit)? = null, attention: Boolean = false, content: @Composable ColumnScope.() -> Unit) {
    val c = IosTheme.colors
    val shape = RoundedCornerShape(18.dp)
    Column(Modifier.fillMaxWidth().clip(shape).background(c.cardBg)
        .border(1.dp, if (attention) c.warnBorder else c.border, shape)
        .then(if (click != null) Modifier.clickable(role = Role.Button, onClick = click) else Modifier).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (attention) Icon(IosIcons.Shield, null, Modifier.size(18.dp), tint = c.warnText)
            Text(title, fontWeight = FontWeight.SemiBold, color = c.label, fontSize = 16.sp, lineHeight = 23.sp,
                modifier = Modifier.weight(1f))
            if (click != null) Icon(IosIcons.ChevronRight, null, Modifier.size(15.dp), tint = c.secondaryLabel)
        }
        content()
    }
}

@Composable
internal fun MFold(title: String, expanded: Boolean = false, icon: ImageVector? = null, content: @Composable ColumnScope.() -> Unit) {
    var open by remember { mutableStateOf(expanded) }
    val c = IosTheme.colors
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(15.dp)).background(c.cardBg).animateContentSize(tween(165))) {
        Row(Modifier.fillMaxWidth().semantics { stateDescription = if (open) "已展开" else "已折叠" }
            .clickable(role = Role.Button) { open = !open }.heightIn(min = 52.dp).padding(horizontal = 15.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            if (icon != null) Icon(icon, null, Modifier.size(18.dp), tint = if (open) c.accentText else c.secondaryLabel)
            Text(title, color = if (open) c.accentText else c.label, fontSize = 15.sp, lineHeight = 21.sp,
                fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
            Icon(if (open) IosIcons.ChevronDown else IosIcons.ChevronRight, null, Modifier.size(15.dp), tint = c.secondaryLabel)
        }
        if (open) Column(Modifier.padding(start = 15.dp, end = 15.dp, bottom = 14.dp), verticalArrangement = Arrangement.spacedBy(9.dp), content = content)
    }
}

@Composable
internal fun MHint(text: String) {
    if (text.isNotEmpty()) Text(text, fontSize = 13.sp, lineHeight = 20.sp, color = IosTheme.colors.secondaryLabel)
}

@Composable
internal fun MCode(text: String) {
    val c = IosTheme.colors
    if (text.isNotEmpty()) SelectionContainer {
        Text(text, fontFamily = FontFamily.Monospace, fontSize = 13.sp, lineHeight = 19.sp, color = c.label,
            modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(9.dp)).background(c.tertiaryFill)
                .heightIn(max = 320.dp).verticalScroll(rememberScrollState()).padding(11.dp))
    }
}

@Composable
internal fun MField(label: String, value: String, multi: Boolean = false, edit: (String) -> Unit) {
    OutlinedTextField(value, edit, label = { Text(label, maxLines = 1) }, singleLine = !multi,
        minLines = if (multi) 3 else 1, maxLines = if (multi) 8 else 1, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(12.dp))
}

@Composable
internal fun MCheck(label: String, value: Boolean, set: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().clickable { set(!value) }, verticalAlignment = Alignment.CenterVertically) {
        Checkbox(value, { set(it) })
        Text(label, color = IosTheme.colors.label, fontSize = 14.sp)
    }
}

@Composable
internal fun MButton(label: String, enabled: Boolean = true, primary: Boolean = false, click: () -> Unit) {
    val shape = RoundedCornerShape(13.dp)
    if (primary) Button(onClick = click, enabled = enabled, shape = shape) { Text(label) }
    else OutlinedButton(onClick = click, enabled = enabled, shape = shape) { Text(label) }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun MRow(content: @Composable () -> Unit) {
    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) { content() }
}
