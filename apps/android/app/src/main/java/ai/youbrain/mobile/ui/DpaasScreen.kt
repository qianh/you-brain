package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.net.AppUiState
import ai.youbrain.mobile.ui.components.*
import ai.youbrain.mobile.ui.theme.IosTheme
import androidx.activity.compose.BackHandler
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.serialization.json.jsonPrimitive
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

@Composable
internal fun WatchReleaseBoard(session: ReleaseSession, online: Boolean, inbox: Boolean = false) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val running = session.board?.releases?.any { it.busy } == true
    LaunchedEffect(session, online, lifecycle, running, inbox) {
        if (!online) {
            session.sheet = null
            session.review = null
            return@LaunchedEffect
        }
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            session.observed = true
            try {
                if (!session.loading && !session.sending) session.refresh()
                while (session.board != null) {
                    delay(if (running) 2500 else 30_000)
                    if (!session.loading && !session.sending && (inbox || session.sheet == null && session.review == null)) {
                        session.refresh()
                    }
                }
            } finally {
                session.observed = false
            }
        }
    }
}

@Composable
internal fun DpaasScreen(
    state: AppUiState, devices: List<RelayDevice>, workspace: ReleaseWorkspace, settings: () -> Unit,
) {
    val hosts = devices.filterNot { it.id.startsWith("android-") }
    val c = IosTheme.colors
    var picker by remember { mutableStateOf(false) }
    // No automatic rerouting when a computer goes offline or disappears from the roster.
    val id = workspace.deviceId
    val device = hosts.firstOrNull { it.id == id }
    val session = id?.let { workspace.session(it) }
    val name = device?.let { state.displayName(it) } ?: if (id == null) "选择执行设备" else "原设备不可用"
    val online = device?.online == true && state.connectionState == ConnectionState.OK
    if (picker) DevicePickerSheet("执行设备", state, hosts, id, onPick = { target ->
        session?.apply { sheet = null; review = null }
        workspace.deviceId = target
        picker = false
    }, onDismiss = { picker = false }, subtitle = "项目、草稿和工单归属所选电脑，切换设备不会转移任务。",
        subtitleOf = { if (!it.online) "离线" else if (it.dispatch?.viewT3 != true) "未开放远程查看" else "在线 · 连接时核对发布权限" })
    Column(Modifier.fillMaxSize().statusBarsPadding().padding(horizontal = 16.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 52.dp), verticalAlignment = Alignment.CenterVertically) {
            WorkspaceBrand()
            Box(Modifier.weight(1f).padding(start = 8.dp), contentAlignment = Alignment.CenterEnd) {
            Row(Modifier.widthIn(max = 240.dp).clip(RoundedCornerShape(24.dp)).background(c.cardBg.copy(alpha = .86f))
                .clickable(enabled = session?.sending != true) { picker = true }.padding(horizontal = 11.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Box(Modifier.size(7.dp).background(if (online) c.success else c.secondaryLabel, RoundedCornerShape(4.dp)))
                Text(name, Modifier.weight(1f, fill = false), maxLines = 1, overflow = TextOverflow.Ellipsis,
                    fontWeight = FontWeight.SemiBold, color = c.label, fontSize = 13.sp)
                Icon(IosIcons.ChevronDown, "切换执行设备", Modifier.size(13.dp), tint = c.text2)
            }
            }
            Spacer(Modifier.width(6.dp))
            UCircleIconButton(IosIcons.Gear, "设置", settings, size = 38.dp)
        }
        if (session == null) {
            ReleaseHeading()
            UCard(Modifier.verticalScroll(rememberScrollState())) {
                Title("选择执行设备")
                Note("使用电脑上的 Git 与 DPaas 登录状态。手机不保存平台密码。")
                hosts.forEach { host ->
                    USheetOption(state.displayName(host), if (host.online) "在线" else "离线",
                        false, if (host.online) c.success else c.secondaryLabel,
                        onClick = { workspace.deviceId = host.id })
                }
                if (hosts.isEmpty()) Note("暂时没有可选电脑。请确认手机已连接中转，电脑已入网。")
            }
            return@Column
        }
        key(session) {
            WatchReleaseBoard(session, online)
            val ready = session.board?.connection == "ready" && online
            val enabled = ready && !session.sending && session.uncertain == null
            val review = session.review
            val detail = session.current
            fun back() {
                when {
                    session.review != null -> session.review = null
                    session.selected != null -> session.selected = null
                    else -> session.history = false
                }
            }
            BackHandler(enabled = !session.sending && (review != null || session.selected != null || session.history)) { back() }
            Box(Modifier.fillMaxWidth().height(3.dp)) {
                if (session.loading || session.sending) LinearProgressIndicator(Modifier.fillMaxWidth(), color = c.accent)
            }
            if (session.sheet != null && ready) ReleasePicker(session)
            if (review != null && enabled) {
                ReviewPage(session, review, name, ::back)
            } else if (!online || session.board == null || !ready && !session.history) {
                ReleaseHeading()
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    UCard {
                        val connection = session.board?.connection
                        Title(when {
                            !online -> "执行设备离线"
                            session.problem != null -> "暂时无法连接"
                            connection == "login" -> "请登录 DPaas"
                            connection != null -> "检查执行端配置"
                            else -> "正在连接 $name"
                        })
                        Note(when {
                            !online -> "草稿和任务保留在原设备。恢复连接后会回查进度，不会自动重发。"
                            session.problem != null -> session.problem.orEmpty()
                            connection == "missing" -> "请在电脑上安装完整的 dpass-ops 技能。"
                            connection == "setup" -> "请在电脑上配置 ~/.dpass/config.json。"
                            connection == "permissions" -> "请在电脑上检查 DPaas 配置和登录缓存权限，应为 600。"
                            connection == "login" -> "使用电脑上的本机配置重新登录。"
                            else -> "核对手机授权和平台登录状态"
                        })
                        if (online) Action(if (connection == "login") "在电脑上登录" else "重新检查",
                            !session.loading) { if (connection == "login") session.login() else session.reload() }
                        if (online && session.board != null) TextButton(onClick = { session.history = true }) { Text("查看记录") }
                        TextButton(onClick = { picker = true }) { Text("切换设备") }
                    }
                }
            } else {
                session.problem?.let { message -> Warning(message, session::reload) }
                session.uncertain?.let {
                    if (!session.receiptChecked || !ready)
                        Warning("未收到操作回执，请先回查原记录。请求号 " + it.id.take(8), session::reload)
                    else Warning("回查未发现新进度，请在平台核实。", { session.open(ReleaseSheet.Receipt) }, "核实记录")
                }
                if (detail != null) {
                    ReleaseDetail(session, detail, enabled, ::back)
                } else {
                    BoxWithConstraints(Modifier.fillMaxWidth().weight(1f)) {
                        Column(Modifier.fillMaxSize()) {
                            if (this@BoxWithConstraints.maxHeight >= 420.dp) ReleaseHeading()
                            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                listOf("新建发布", "发布记录").forEachIndexed { i, text ->
                                    val active = session.history == (i == 1)
                                    Column(Modifier.clickable { session.history = i == 1 }.padding(end = 24.dp, top = 6.dp, bottom = 10.dp)) {
                                        Text(text, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = if (active) c.label else c.text2)
                                        Spacer(Modifier.height(7.dp))
                                        Box(Modifier.size(32.dp, 3.dp).background(if (active) c.accent else Color.Transparent, RoundedCornerShape(2.dp)))
                                    }
                                }
                                Spacer(Modifier.weight(1f))
                                IconButton(onClick = session::reload, enabled = !session.loading && !session.sending) {
                                    Icon(IosIcons.Refresh, "刷新记录", tint = c.label)
                                }
                            }
                            if (session.history) History(session)
                            else ReleaseForm(session, name, enabled)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ReleaseHeading() {
    val c = IosTheme.colors
    Row(Modifier.fillMaxWidth().height(63.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("DPaas 发布", fontWeight = FontWeight.Bold, fontSize = 28.sp, color = c.label)
        Spacer(Modifier.weight(1f))
        Canvas(Modifier.widthIn(max = 154.dp).fillMaxWidth().height(64.dp)) {
            val x = size.width / 168f
            val y = size.height / 75f
            val trail = Path().apply {
                moveTo(2*x,55*y); cubicTo(24*x,73*y,73*x,68*y,68*x,50*y)
                cubicTo(65*x,35*y,46*x,40*y,51*x,57*y); cubicTo(60*x,80*y,100*x,48*y,115*x,35*y)
            }
            drawPath(trail, c.accent.copy(alpha=.65f), style = Stroke(1.2f*x, pathEffect = PathEffect.dashPathEffect(floatArrayOf(3*x,4*x))))
            fun wing(a: Int,b: Int,d: Int,e: Int,color: Long) {
                drawPath(Path().apply { moveTo(a*x,b*y); lineTo(152*x,8*y); lineTo(d*x,e*y); close() },Color(color))
            }
            wing(76,26,101,42,0xfff6f6ff); wing(101,42,109,60,0xff9d9bdf)
            wing(109,60,111,44,0xff686fbd); wing(109,41,133,57,0xffd9daff); wing(109,41,131,36,0xffededff)
        }
    }
}

@Composable
private fun Title(label: String) = Text(label, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, color = IosTheme.colors.label)

@Composable
private fun Note(text: String, warning: Boolean = false) {
    val c = IosTheme.colors
    Text(text, Modifier.padding(vertical = 8.dp), fontSize = 13.sp, lineHeight = 20.sp, color = if (warning) c.warnText else c.text2)
}

@Composable
private fun Action(label: String, enabled: Boolean = true, modifier: Modifier = Modifier, warn: Boolean = false,
                   click: () -> Unit) {
    val c = IosTheme.colors
    Button(onClick = click, enabled = enabled, modifier = modifier.fillMaxWidth().heightIn(min = 49.dp),
        shape = RoundedCornerShape(14.dp),
        colors = ButtonDefaults.buttonColors(containerColor = if (warn) c.warnText else c.accentSolid,
            contentColor = if (warn && c.isDark) Color.Black else if (warn) Color.White else c.onAccent)) {
        Text(label, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
    }
}

@Composable
private fun Warning(text: String, retry: () -> Unit, action: String = "回查") {
    UCard(Modifier.padding(vertical = 4.dp).heightIn(max = 116.dp)) {
        Row(Modifier.verticalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f)) { Note(text, true) }
            TextButton(onClick = retry) { Text(action) }
        }
    }
}

@Composable
private fun Field(label: String, content: String, icon: ImageVector, click: () -> Unit) {
    val c = IosTheme.colors
    Row(Modifier.fillMaxWidth().heightIn(min = 64.dp).clickable(onClick = click).padding(vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Icon(icon, null, Modifier.size(20.dp), tint = c.accent)
        Column(Modifier.weight(1f)) {
            Text(label, color = c.text2, fontSize = 12.sp)
            Text(content, color = c.label, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
        }
        Icon(IosIcons.ChevronRight, null, Modifier.size(16.dp), tint = c.secondaryLabel)
    }
}

private fun scopeHint(mode: String, env: String) = when (mode) {
    "package" -> "只生成镜像，不创建发布工单。"
    "apply" -> "创建工单后停止，审批通过后由你开始发布。"
    else -> if (env == "prod_advance") "审批通过后自动发布到预发，转生产需单独操作。"
        else "审批通过后自动发布，上线成功后需单独确认。"
}

@Composable
private fun ColumnScope.ReleaseForm(s: ReleaseSession, name: String, enabled: Boolean) {
    val c = IosTheme.colors
    val d = s.draft
    val focus = LocalFocusManager.current
    val main: @Composable () -> Unit = {
        UCard {
            Title("目标环境")
            Row(Modifier.padding(top = 10.dp, bottom = 4.dp).background(c.s2, RoundedCornerShape(12.dp)).padding(4.dp)) {
                releaseEnvironments.forEach { (key, label) ->
                    val active = key == d.env
                    val color = when { !active -> Color.Transparent; key == "prod" -> c.warnSoft; else -> c.accentSolid }
                    val ink = when { !active -> c.text2; key == "prod" -> c.warnText; else -> c.onAccent }
                    Box(Modifier.weight(1f).heightIn(min = 41.dp).clip(RoundedCornerShape(10.dp)).background(color)
                        .clickable { focus.clearFocus(); s.environment(key) }, contentAlignment = Alignment.Center) {
                        Text(label, fontSize = 14.sp, color = ink, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
            Field("项目", d.project?.app ?: if (d.env == "") "先选择目标环境" else "选择项目", IosIcons.Layers) {
                focus.clearFocus(); s.chooseProject()
            }
            IosHairline()
            Field("远端分支", d.branch?.let { "${it.branch}  ·  ${it.sha.take(7)}" } ?: "选择分支", IosIcons.TerminalWindow) {
                focus.clearFocus()
                if (d.project != null) s.open(ReleaseSheet.Branch) else s.chooseProject()
            }
            IosHairline()
            Note("任务名称")
            IosTextField(d.name, { s.draft = d.copy(name = it.take(100)) }, "填写任务名称", enabled = d.project != null)
            if (d.name.isNotEmpty() && !d.validName) Note("请用文字、数字或下划线开头，可包含空格和 . / -", true)
        }
    }
    val options: @Composable () -> Unit = {
        UCard {
            Field("发布方式", releaseModes.getValue(d.mode), IosIcons.PaperPlane) { focus.clearFocus(); s.open(ReleaseSheet.Mode) }
            IosHairline()
            Note(scopeHint(d.mode, d.env), d.env == "prod")
        }
        Note("由 $name 执行，凭证保留在电脑上。")
    }
    val scroll = rememberScrollState()
    Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(scroll), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        AdaptivePanes(first = main, second = options)
    }
    Action("核对发布信息  →", enabled && d.valid && !s.loading, Modifier.hingeSafe().padding(vertical = 10.dp)) {
        focus.clearFocus(); s.prepare()
    }
}


@Composable
private fun ReleasePicker(s: ReleaseSession) {
    val d = s.draft
    val dismiss = { s.sheet = null }
    when (s.sheet) {
        ReleaseSheet.Project, ReleaseSheet.Branch -> {
            val projects = s.sheet == ReleaseSheet.Project
            val items = if (projects) s.projects else d.project?.branches.orEmpty().map { it.branch }
            val found = remember(items, s.query) { items.filter { it.contains(s.query.trim(), true) } }
            val sha = remember(d.project) { d.project?.branches?.associate { it.branch to it.sha.take(8) }.orEmpty() }
            UBottomSheet(if (projects) "选择项目" else "选择远端分支", dismiss,
                listOfNotNull(if (!projects) d.project?.app else null, releaseEnvironments[d.env]).joinToString(" · ")) {
                IosTextField(s.query, { s.query = it }, if (projects) "搜索项目名称" else "搜索远端分支", showClear = true)
                Spacer(Modifier.height(10.dp))
                val list = rememberLazyListState()
                LaunchedEffect(s.query) { list.scrollToItem(0) }
                LazyColumn(Modifier.fillMaxWidth().heightIn(max = 304.dp), state = list) {
                    if (found.isEmpty()) item { Note(if (items.isEmpty()) "暂无可选项" else "没有匹配结果，试试其他关键词") }
                    items(found) { value ->
                        USheetOption(value, if (projects) null else "远端提交 · " + sha[value],
                            value == (if (projects) d.project?.app else d.branch?.branch), null,
                            onClick = {
                                if (projects) s.project(value)
                                else {
                                    s.draft = d.copy(branch = d.project?.branches?.first { it.branch == value })
                                    dismiss()
                                }
                            })
                    }
                }
            }
        }
        ReleaseSheet.Mode -> UBottomSheet("发布方式", dismiss) {
            releaseModes.forEach { (key, label) ->
                USheetOption(label, scopeHint(key, d.env), key == d.mode, null,
                    onClick = { s.draft = d.copy(mode = key); dismiss() })
            }
            Note("最终确认、预发转生产和取消预发都需要单独操作。")
        }
        ReleaseSheet.Receipt -> s.uncertain?.let { lost ->
            UBottomSheet("核实原记录", dismiss, "请先在电脑和 DPaas 平台检查操作结果，避免重复发布。") {
                val original = s.board?.releases?.find { it.id == lost.id }
                DataRow("项目", original?.app)
                DataRow("操作", releaseActions[lost.action] ?: releaseModes[lost.mode])
                DataRow("工单", original?.pid)
                DataRow("请求号", lost.id)
                Action("再次回查", !s.loading) { dismiss(); s.reload() }
                TextButton(onClick = s::acknowledgeMissingReceipt, enabled = !s.loading) { Text("已核实未执行，解除锁定") }
            }
        }
        ReleaseSheet.Ticket -> s.current?.let { r ->
            UBottomSheet("核对并关联", dismiss, "只关联匹配的原工单，不重复申请。") {
                IosTextField(s.ticket, { s.ticket = it.trim().take(100) }, "输入平台返回的工单号")
                Spacer(Modifier.height(12.dp))
                Action("核对工单", s.ticket.matches(Regex("[A-Za-z0-9][A-Za-z0-9_-]{0,99}")) && s.ticket != r.pid &&
                    "attach" in r.actions) { s.follow(r, "attach") }
            }
        }
        else -> Unit
    }
}

@Composable
private fun DataRow(label: String, value: String?) {
    if (value == null) return
    val c = IosTheme.colors
    Row(Modifier.fillMaxWidth().padding(vertical = 7.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(label, Modifier.widthIn(max = 88.dp), fontSize = 13.sp, color = c.text2)
        Text(value, Modifier.weight(1f), fontSize = 14.sp, fontWeight = FontWeight.Medium, color = c.label,
            textAlign = androidx.compose.ui.text.style.TextAlign.End)
    }
}

@Composable
private fun History(s: ReleaseSession) {
    val rows = s.board?.releases.orEmpty()
    val filtered = rows.filter { r -> when (s.filter) {
        "待处理" -> r.needsAttention
        "进行中" -> r.busy || r.phase in listOf("created", "approval", "publishing")
        "已结束" -> r.phase in listOf("confirmed", "cancelled", "failed")
        else -> true
    } }
    val format = remember { DateTimeFormatter.ofPattern("MM-dd HH:mm").withZone(ZoneId.systemDefault()) }
    IosSegmentedControl(listOf("全部","待处理","进行中","已结束").map { it to it }, s.filter, { s.filter = it })
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (filtered.isEmpty()) item { UCard { Note("暂无此类发布记录") } }
        items(filtered, key = { it.id }) { r ->
            val c = IosTheme.colors
            UCard(onClick = { s.selected = r.id }) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.weight(1f)) { Title(r.app) }
                    val error = r.error != null || r.phase == "failed"
                    UTag(r.label, if (error) c.dangerSoft else c.accentSoft, if (error) c.dangerText else c.accentText)
                }
                Note("${releaseEnvironments[r.env]}　·　${r.branch}　·　${r.name}")
                IosHairline()
                DataRow(runCatching { format.format(Instant.parse(r.updatedAt)) }.getOrDefault(""),
                    r.pid?.let { "工单 #$it" } ?: r.taskId?.let { "打包任务 $it" } ?: r.id.take(8))
            }
        }
    }
}

@Composable
private fun InnerTitle(title: String, back: () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
        IconButton(onClick = back) { Icon(IosIcons.ChevronLeft, "返回", tint = IosTheme.colors.label) }
        Title(title)
    }
}

@Composable
private fun ColumnScope.ReleaseDetail(s: ReleaseSession, r: Release, enabled: Boolean, back: () -> Unit) {
    val c = IosTheme.colors
    InnerTitle(if (r.pid == null) "打包详情" else "工单详情", back)
    Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(r.label, fontWeight = FontWeight.Bold, fontSize = 25.sp, color = c.label)
                Note("${r.app} · ${releaseEnvironments[r.env]}")
            }
            if ("refresh" in r.actions) TextButton(onClick = { s.follow(r, "refresh") }, enabled = enabled) {
                Text("回查进度")
            }
        }
        r.error?.let { UCard { Note(it, true) } }
        AdaptivePanes({
            UCard {
                Title("执行进度")
                Spacer(Modifier.height(10.dp))
                // Only display milestones evidenced by the executive host. Never infer approval times.
                if (r.taskId != null) Step("打包任务", r.taskId)
                if (r.image != null) Step("已生成镜像", if (r.verified) "提交号已核实" else "提交号未核实")
                if (r.prePid != null) Step("源预发工单", "#${r.prePid}")
                if (r.pid != null) Step("发布工单", "#${r.pid}")
                Step(r.label, if (r.pending != null && !r.busy) "结果不明，请先核实原记录" else releaseModes[r.mode], r.busy, last = true)
                if (r.phase == "approval" || r.phase == "created") Note(if (r.mode == "publish" && r.busy)
                    "等待平台审批，审批通过后自动开始。" else "等待平台审批，回查通过后手动开始。")
                if (r.phase == "online") Note(if (r.env == "prod_advance") "等待提交生产或取消预发。" else "核对服务后单独确认发布。")
            }
        }, {
            UCard {
                Title("发布版本")
                DataRow("任务名称", r.name)
                DataRow("远端分支", r.branch)
                DataRow("所选提交", r.sha)
                DataRow("镜像", r.image)
                DataRow("请求号", r.id)
            }
        })
    }
    val actions = r.actions.filterNot { it == "refresh" }
    if (actions.size == 2 && LocalVerticalHinge.current != null) {
        @Composable fun option(action: String) = Action(releaseActions.getValue(action), enabled, Modifier.padding(vertical = 8.dp),
            action == "cancel") { s.follow(r, action) }
        AdaptivePanes({ option(actions.first()) }, { option(actions.last()) })
    } else Row(Modifier.padding(vertical = 8.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        if (actions.isEmpty()) Action(if (r.busy) "更新进度" else "返回发布记录", !s.sending, Modifier.hingeSafe()) {
            if (r.busy) s.reload() else back()
        }
        actions.forEach { a ->
            Action(releaseActions.getValue(a), enabled, if (actions.size == 1) Modifier.hingeSafe() else Modifier.weight(1f), a == "cancel") { s.follow(r, a) }
        }
    }
}

@Composable
private fun Step(label: String, value: String?, busy: Boolean = false, last: Boolean = false) {
    val c = IosTheme.colors
    Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Column(Modifier.fillMaxHeight().padding(top = 10.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            if (busy) CircularProgressIndicator(Modifier.size(19.dp), strokeWidth = 2.dp)
            else if (last) Box(Modifier.size(19.dp).background(c.accentSoft, RoundedCornerShape(10.dp)),
                contentAlignment = Alignment.Center) {
                Box(Modifier.size(9.dp).background(c.accent, RoundedCornerShape(5.dp)))
            } else Icon(IosIcons.CheckCircle, null, Modifier.size(19.dp), tint = c.success)
            if (!last) Box(Modifier.padding(top = 4.dp).width(1.dp).weight(1f).background(c.border))
        }
        Column(Modifier.padding(vertical = 8.dp)) {
            Text(label, fontWeight = FontWeight.Medium, color = c.label)
            if (!value.isNullOrBlank()) Text(value, fontSize = 13.sp, color = c.text2)
        }
    }
}

@Composable
private fun ColumnScope.ReviewPage(s: ReleaseSession, review: ReleaseReview, device: String, back: () -> Unit) {
    val r = review.release
    val draft = s.draft
    val env = r?.env ?: draft.env
    val action = review.action
    val risky = env == "prod" || action == "promote" || action == "cancel"
    val label = releaseActions[action] ?: releaseModes.getValue(draft.mode)
    val hint = when (action) {
        "promote" -> "沿用原镜像创建生产工单，同时取消源预发。生产审批通过后仍需手动开始。"
        "cancel" -> "取消当前预发并核实回滚，不会生成生产工单。"
        "start" -> "开始发布已审批的镜像。上线后请核对服务状态。"
        "confirm" -> "最终确认会完成这张工单，请先确认服务运行正常。"
        "attach" -> "核对项目、环境和镜像，仅关联匹配的原工单。"
        else -> scopeHint(if (action == "build") draft.mode else action, env)
    }
    InnerTitle("核对发布信息", back)
    Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(label, fontSize = 24.sp, color = IosTheme.colors.label, fontWeight = FontWeight.Bold)
        AdaptivePanes({
            UCard {
                DataRow("执行设备", device)
                DataRow("目标环境", if (action == "promote") "生产预发 → 生产" else releaseEnvironments[env])
                DataRow("项目", r?.app ?: draft.project?.app)
                DataRow("任务名称", r?.name ?: draft.name.trim())
                DataRow("工单", r?.pid)
                DataRow("关联工单", review.command["ticket"]?.jsonPrimitive?.content)
                DataRow("镜像", r?.image)
            }
        }, {
            UCard {
                DataRow("远端分支", r?.branch ?: draft.branch?.branch)
                DataRow("所选提交", r?.sha ?: draft.branch?.sha)
                DataRow("代码仓库", r?.git ?: draft.project?.git)
                DataRow("生产平台", r?.prod ?: draft.project?.prod)
                DataRow("目标平台", r?.platform ?: draft.project?.platform)
            }
        })
    }
    UCard(Modifier.hingeSafe().padding(top = 6.dp).heightIn(max = 114.dp), contentPadding = PaddingValues(horizontal = 12.dp)) {
        Column(Modifier.verticalScroll(rememberScrollState())) {
            Note(hint, risky)
            if (r != null && !r.verified && action in listOf("publish", "apply"))
                Note("平台未提供镜像提交号，无法核实版本。继续将按上方镜像申请。", true)
            if (r == null) Note("按分支打包，分支变动时会重新核对镜像。")
        }
    }
    Row(Modifier.hingeSafe().fillMaxWidth().padding(vertical = 9.dp), verticalAlignment = Alignment.CenterVertically) {
        TextButton(onClick = back) { Text("返回修改") }
        Action(if (risky && env == "prod") "生产 · $label" else if (label.startsWith("确认")) label else "确认$label", !s.loading && !s.sending, Modifier.weight(1f), risky) { s.send(review) }
    }
}

