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
    "passed" -> if (m.yes("applied")) "已应用" else if (m.num("total") == 0) "已完成" else "已通过"
    "paused" -> if (m.str("waiting") == "blocked") "任务受阻" else if (m.yes("needsInput")) "等你处理" else "已暂停"
    "cancelled" -> "已终止"
    "scheduled" -> if (m.num("calls") == 0) "定时发送" else "等待复查"
    "failed" -> "需处理"
    else -> "连接中"
}

internal fun missionSendAction(m: Obj, options: Obj): String? = when (m.str("status")) {
    "passed" -> if ("providers" in options) "followup" else null
    "running" -> if ("skill" !in m && (m.num("total") == 0 || m.num("current") < m.num("total"))) "steer" else null
    "failed", "paused" -> if (scheduledMissionTime(m) == null && m.str("waiting") !in listOf("operation", "verification", "invitation")) "resume" else null
    else -> null
}

internal class MissionSession(
    private val api: suspend (String, Obj?) -> Obj,
    val scope: CoroutineScope,
    initial: String,
    val drafts: MissionDrafts = MissionDrafts(),
) {
    var boards by mutableStateOf(false)
    var route by mutableStateOf(initial)
        private set
    var options by mutableStateOf<Obj?>(null)
    var tasks by mutableStateOf<List<Obj>?>(null)
    var task by mutableStateOf<Obj?>(null)
    var draft by mutableStateOf(MissionDraft(brief = drafts.input("new").text, project = drafts.project))
    val input get() = drafts.input(route)
    val folded = mutableStateListOf("更早")
    var query by mutableStateOf("")
    var workspace by mutableStateOf("")
    var archived by mutableStateOf(false)
    var byProject by mutableStateOf(false)
    var sortTitle by mutableStateOf(false)
    var focus by mutableIntStateOf(0)
    var settings by mutableStateOf(false)
    var section by mutableStateOf("")
    var find by mutableStateOf(false)
    var quoteFile by mutableStateOf<Obj?>(null)
    var filesOpen by mutableStateOf(false)
    var dock by mutableStateOf("")
    var tree by mutableStateOf<TreeChoice?>(null)
    var pull by mutableStateOf<Obj?>(null)
    var rename by mutableStateOf<Obj?>(null)
    fun workspace(id: String) {
        if (draft.project != id) { filesOpen = false; dock = ""; tree = null; pull = null }
        draft = draft.workspace(id)
        drafts.project = id
    }
    fun edit(message: String) {
        input.edit(message)
        if (route == "new") draft = draft.copy(brief = message)
    }
    fun quote(passage: String) {
        val joined = listOf(input.text.trimEnd(), passage).filter { it.isNotEmpty() }.joinToString("\n\n") + "\n"
        if (joined.length > (if (route == "new") 12000 else 3000)) error = "引用过长，请选择较短的段落"
        else {
            edit(joined)
            focus++
        }
    }
    fun submit(m: Obj? = null, access: Obj? = null, approvePlan: Boolean = false, sendAt: Long? = null) {
        val options = options ?: return
        val caps = options.obj("capabilities")
        val pending = input
        val id = route
        val text = pending.text
        val prompt = if (m?.str("waiting") == "plan" && !approvePlan) "发送此消息会确认计划并开始执行，是否继续？" else ""
        perform(prompt) {
            check(id == route && text == pending.text) { "消息已变化，请重新核对" }
            val files = pending.refs()
            val body = if (m == null) {
                check(id == "new")
                val original = draft.copy(brief = text).payload(caps, files)
                if (treeProject() != null) {
                    val choice = tree
                    check(choice != null && choice.project == draft.project) { "请等待工作树设置载入" }
                    choice.applyTo(original)
                } else original
            } else {
                check(route == m.str("id") && task?.num("version") == m.num("version")) { "状态已变化，请重新核对" }
                val action = missionSendAction(m, options)
                check(action != null) { "当前任务暂不能发送消息" }
                check(pending.hasMessage || action == "resume" && (m.str("waiting") != "question" || access != null))
                decision(m, action, buildJsonObject {
                    missionMessage(text, files, caps).forEach { (key, value) -> put(key, value) }
                    if (action == "followup") pending.choice?.let { put("choice", it) }
                    if (sendAt != null) {
                        check(action == "followup" && caps.yes("schedule")) { "当前任务不支持定时发送" }
                        check(sendAt > System.currentTimeMillis()) { "发送时间已过，请重新选择" }
                        put("sendAt", sendAt)
                    }
                    if (access != null) {
                        check(action == "resume")
                        put("access", access)
                    }
                })
            }
            val result = call(if (m == null) "start" else id, body)
            val next = result.str("id")
            check(MissionLink.validId(next)) { "请刷新任务列表核对发送结果" }
            drafts.rememberThumbnails(pending)
            pending.clear()
            if (m == null) {
                draft = MissionDraft(choice = draft.choice, project = draft.project, realProject = draft.realProject)
                drafts.project = draft.project
            }
            if (next == route) task = result else navigate(next, result)
        }
    }
    fun organize(m: Obj, change: Obj) {
        val id = m.str("id")
        perform {
            check(MissionLink.validId(id))
            val updated = call(id, decision(m, "organize", change))
            if (route == id) task = updated
            tasks = tasks?.map {
                if (it.str("id") == id) JsonObject(it + change + ("version" to JsonPrimitive(updated.num("version")))) else it
            }
        }
    }
    var error by mutableStateOf("")
    var connection by mutableStateOf("")
    var code by mutableStateOf("")
    var pair by mutableStateOf(false)
    var busy by mutableStateOf(false)
    var refresh by mutableIntStateOf(0)
    var confirm by mutableStateOf<Pair<String, () -> Unit>?>(null)
    private var epoch = 0
    // One automatic thumbnail attempt per visible image and visit. A failed
    // preview stays a tappable file, so the task poll cannot retry forever.
    val thumbnailRequests = mutableSetOf<String>()
    val thumbnailSlots = kotlinx.coroutines.sync.Semaphore(2)
    fun navigate(to: String, loaded: Obj? = null) {
        epoch++
        thumbnailRequests.clear()
        settings = false
        section = ""
        find = false
        filesOpen = false
        dock = ""
        tree = null
        pull = null
        focus = 0
        quoteFile = null
        rename = null
        if (to.isEmpty()) options = null
        route = to
        task = loaded
        confirm = null
        error = ""
        connection = ""
        refresh++
    }
    // Revocation can also arrive on a concurrent attachment or search request.
    // Invalidate every outstanding reply before it can restore the former view.
    @Volatile var grantRevision = 0
        private set
    suspend fun call(path: String, body: Obj? = null): Obj {
        val revision = grantRevision
        val reply = api(path, body)
        currentCoroutineContext().ensureActive()
        if (revision != grantRevision) throw CancellationException("手机授权已变化")
        return reply
    }
    fun handleDenied(t: MissionFailure) {
        if (t.code in setOf("PAIR_REQUIRED", "TRUST_REQUIRED", "TASK_HIDDEN")) connection = failure(t)
    }
    private fun failure(t: Throwable): String {
        if (t is MissionFailure) {
            confirm = null
            filesOpen = false
            dock = ""
            when (t.code) {
                "PAIR_REQUIRED", "TRUST_REQUIRED" -> {
                    grantRevision++
                    epoch++
                    drafts.forgetAll()
                    query = ""
                    workspace = ""
                    error = ""
                    quoteFile = null
                    draft = MissionDraft()
                    settings = false
                    rename = null
                    pair = t.code == "PAIR_REQUIRED"
                    if (!pair) code = ""
                    task = null
                    options = null
                    tasks = null
                }
                "TASK_HIDDEN" -> {
                    grantRevision++
                    epoch++
                    rename = null
                    quoteFile = null
                    drafts.forgetThumbnails()
                    if (MissionLink.validId(route)) drafts.forget(route)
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
            if (reloadOptions || dock.isNotEmpty() || filesOpen || options == null || pair || current == "new" || current == "memory") {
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
                    drafts.read(run)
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
                if (e !is CancellationException) error = failure(e)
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
            val previous = m.str("previousId")
            if (action == "cancel" && scheduledMissionTime(m) != null && result.str("status") == "cancelled" &&
                MissionLink.validId(previous) && previous != route) {
                // Recheck this phone's access to the parent. Never populate it
                // from the cancelled turn's cached history.
                try {
                    val parent = call(previous)
                    if (parent.str("id") == previous && route == m.str("id")) navigate(previous, parent)
                } catch (e: MissionFailure) {
                    if (e.code !in setOf("TASK_HIDDEN", "FORBIDDEN")) throw e
                    error = "定时发送已取消，当前无权查看上一轮"
                }
            }
            if (action.endsWith("Skill")) options = null
        }
    }
}

@Composable
internal fun MissionScreen(state: AppUiState, repository: UBrainRepository, target: MissionLink, desktop: (String) -> Unit, close: () -> Unit) =
    MissionTheme { key(state.deviceId, target) {
        val devices = repository.managedDevices().filterNot { it.id.startsWith("android-") }
        var destination by remember { mutableStateOf(target) }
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
            val context = androidx.compose.ui.platform.LocalContext.current
            LaunchedEffect(Unit) { withContext(Dispatchers.IO) { MissionDrafts.sweep(context) } }
            val session = remember {
                val forDevice = selected
                MissionSession({ route, body -> repository.mission(forDevice, route, body) }, scope,
                    if (destination.device == forDevice) destination.id else "",
                    MissionDrafts.forDevice(context, state.deviceId, forDevice))
            }
            val c = IosTheme.colors
            val lifecycle = LocalLifecycleOwner.current
            val back = {
                when {
                    session.find -> session.find = false
                    session.route.isNotEmpty() -> session.navigate("")
                    session.archived -> session.archived = false
                    session.query.isNotEmpty() -> session.query = ""
                    else -> close()
                }
            }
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
                    } while (isActive)
                }
            }
            BoxWithConstraints(Modifier.fillMaxSize().background(c.groupedBg).imePadding()) {
                // Some foldable keyboards leave only 150 dp above the IME.
                // Keep this in the same composition so resizing never detaches the editor.
                val compact = maxHeight < 236.dp && (session.route.isEmpty() || session.route == "new" || session.task != null) &&
                    session.options != null && device?.online == true && !session.pair
                Column(Modifier.fillMaxSize()) {
                    if (!compact) Box {
                        MissionHeader(session, device?.let { state.displayName(it) } ?: "选择执行设备", back,
                            if (device?.online == true && device.dispatch?.remoteDesktop == true) { { desktop(device.id) } } else null
                        ) { menu = true }
                        DropdownMenu(menu, { menu = false }) {
                            devices.forEach { dev ->
                                DropdownMenuItem(text = { Text(state.displayName(dev) + if (dev.online) "" else " · 离线") },
                                    onClick = { menu = false; destination = MissionLink(dev.id, ""); selected = dev.id })
                            }
                        }
                    }
                    if (session.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                    val warning = session.error.ifBlank { session.connection }
                    if (warning.isNotBlank() && !session.pair) Text(warning, color = c.warnText,
                        maxLines = if (compact) 1 else Int.MAX_VALUE, overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.fillMaxWidth().background(c.warnSoft).clickable { session.error = ""; session.refresh++ }
                            .padding(horizontal = 12.dp, vertical = if (compact) 2.dp else 12.dp))
                    key(session.route) {
                        val ready = device?.online == true && !session.pair && session.options != null
                        when {
                            ready && session.route.isEmpty() -> {
                                val all = mutableListOf(MissionComputer(selected, device?.let { state.displayName(it) }.orEmpty(), session))
                                devices.filter { it.id != selected && it.online && it.enrolled == true && it.dispatch?.viewT3 == true }
                                    .forEach { other -> key(other.id) {
                                        missionComputer(repository, state.deviceId, other.id, state.displayName(other), session.refresh)?.let { all.add(it) }
                                    } }
                                MissionIndex(session, compact, all) { link ->
                                    destination = link
                                    selected = link.device
                                }
                            }
                            ready && session.route == "new" -> NewMission(session)
                            ready && session.task != null -> MissionConversation(session, checkNotNull(session.task))
                            else -> Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 12.dp),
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
                                    session.route == "memory" -> MissionMemory(session)
                                    else -> MHint(if (session.connection.isBlank()) "正在核对任务状态…" else "可返回任务列表，查看当前有权访问的任务。")
                                }
                                Spacer(Modifier.height(24.dp))
                            }
                        }
                    }
                }
            }
            MissionDockHost(session, selected, device?.let { state.displayName(it) }.orEmpty(), repository, device?.online == true)
            if (session.filesOpen) {
                val project = session.workspaceProject()
                if (project != null && device?.online == true) {
                    key(session.route, project.str("id")) { MissionFilesSheet(session, project) }
                } else LaunchedEffect(Unit) { session.filesOpen = false }
            }
            if (session.boards && session.route.isEmpty() && !session.pair && session.connection.isEmpty() &&
                session.options?.obj("capabilities")?.let { it.yes("boards") && it.yes("execute") } == true) {
                MissionBoards(session) { session.boards = false }
            }
            MissionRename(session)
            session.confirm?.let { (message, accept) ->
                AlertDialog(onDismissRequest = { session.confirm = null }, title = { Text("确认操作") },
                    text = { Text(message) }, dismissButton = { TextButton(onClick = { session.confirm = null }) { Text("返回") } },
                    confirmButton = { Button(onClick = { session.confirm = null; accept() }) { Text("确认") } })
            }
        }
    } }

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
    }
    if (total > 0) Row(Modifier.fillMaxWidth().semantics {
        progressBarRangeInfo = ProgressBarRangeInfo(current.coerceIn(0, total).toFloat(), 0f..total.toFloat())
    }, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        repeat(total) { i ->
            val fill = when {
                i < current -> c.success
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
