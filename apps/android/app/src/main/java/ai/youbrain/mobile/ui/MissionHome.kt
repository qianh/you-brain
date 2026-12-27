// Port of Alma AgentsHomeView, Theme, AgentLater and AgentListsView (MIT).
// Copyright (c) 2025-2026 yetone. See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.R
import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.ui.components.IosIcons
import ai.youbrain.mobile.ui.theme.IosTheme
import ai.youbrain.mobile.ui.theme.LocalIosColors
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import java.time.ZonedDateTime
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

@Composable
internal fun MissionTheme(content: @Composable () -> Unit) {
    val colors = IosTheme.colors
    val c = remember(colors) {
        fun dyn(light: Int, dark: Int) = Color((if (colors.isDark) dark else light) or 0xff000000.toInt())
        val primary = dyn(0x45474e, 0xc6c8ce)
        val canvas = dyn(0xffffff, 0x1a1a1e)
        val ink = dyn(0x1c1c21, 0xededf1)
        val dim = dyn(0x85858d, 0x8b8b94)
        val bubble = dyn(0xf1f1f4, 0x2d2d33)
        val edge = dyn(0xe3e3e8, 0x333339)
        colors.copy(
            groupedBg = canvas, chromeBg = canvas, cardBg = dyn(0xffffff, 0x232327),
            elevatedBg = dyn(0xf9f9fb, 0x1f1f23), sentBubble = bubble, tertiaryFill = bubble,
            label = ink, secondaryLabel = dim, tertiaryLabel = dim, text2 = dyn(0x4b4b53, 0xb9b9c1),
            border = edge, separator = edge, accent = primary, accentText = primary, accentSolid = primary,
            accentSoft = bubble, warnText = dyn(0xae7d53, 0xcba887), successText = dyn(0x5b8a74, 0x7ba791),
            dangerText = dyn(0xa9605a, 0xc98a84),
        )
    }
    CompositionLocalProvider(LocalIosColors provides c, LocalContentColor provides c.label) {
        MaterialTheme(colorScheme = MaterialTheme.colorScheme.copy(
            primary = c.accent, onPrimary = if (c.isDark) Color(0xff17181b) else Color.White,
            onSurface = c.label, surface = c.groupedBg, surfaceContainer = c.cardBg, outline = c.border,
            surfaceContainerHigh = c.elevatedBg, onSurfaceVariant = c.text2,
        ), content = content)
    }
}

@Composable
internal fun MissionGlyph(raw: String, size: Dp = 11.dp) {
    val id = when {
        raw.contains("codex", true) || raw.contains("gpt-", true) -> R.drawable.mission_codex
        raw.contains("claude", true) -> R.drawable.mission_claude
        raw.contains("grok", true) -> R.drawable.mission_grok
        raw.contains("opencode", true) -> R.drawable.mission_opencode
        else -> null
    }
    val ink = IosTheme.colors.secondaryLabel
    if (id != null) Icon(painterResource(id), null, Modifier.size(size), tint = ink)
    else Icon(IosIcons.TerminalWindow, null, Modifier.size(size), tint = ink)
}

@Composable
internal fun MissionSearch(query: String, edit: (String) -> Unit, label: String = "搜索") {
    val c = IosTheme.colors
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp).clip(CircleShape)
        .background(c.elevatedBg).border(0.5.dp, c.border, CircleShape).heightIn(min = 46.dp).padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Icon(MissionIcons.Search, null, Modifier.size(18.dp), tint = c.label)
        BasicTextField(query, edit, Modifier.weight(1f), singleLine = true, textStyle = TextStyle(color = c.label, fontSize = 17.sp),
            cursorBrush = SolidColor(c.label), decorationBox = { inner ->
                Box { if (query.isEmpty()) Text(label, color = c.secondaryLabel, fontSize = 17.sp); inner() }
            })
        if (query.isNotEmpty()) Icon(MissionIcons.X, "清除搜索", Modifier.size(24.dp).clickable { edit("") }.padding(4.dp))
    }
}

internal fun missionLater(m: Obj, now: Long) = (m.str("laterUntil").toLongOrNull() ?: 0L) > now

@Composable
internal fun MissionOrganizeMenu(s: MissionSession, task: Obj, close: () -> Unit) {
    if (s.options?.obj("capabilities")?.yes("organize") != true) return
    fun change(change: Obj) { close(); s.organize(task, change) }
    val pinned = task.yes("pinned")
    val archived = task.yes("archived")
    var later by remember { mutableStateOf(false) }
    if (later) {
        laterChoices(ZonedDateTime.now()).forEach { (label, time) ->
            DropdownMenuItem(text = { Text(label) }, onClick = { change(buildJsonObject { put("laterUntil", time.toInstant().toEpochMilli()) }) })
        }
        return
    }
    DropdownMenuItem(text = { Text("重命名") }, onClick = { close(); s.rename = task })
    DropdownMenuItem(text = { Text(if (pinned) "取消置顶" else "置顶") },
        onClick = { change(buildJsonObject { put("pinned", !pinned) }) })
    if (missionLater(task, System.currentTimeMillis())) DropdownMenuItem(text = { Text("移回列表") }, onClick = {
        change(buildJsonObject { put("laterUntil", 0) })
    }) else if (!archived) DropdownMenuItem(text = { Text("稍后…") }, onClick = { later = true })
    DropdownMenuItem(text = { Text(if (archived) "取消归档" else "归档") }, onClick = {
        change(buildJsonObject { put("archived", !archived) })
    })
}

@Composable
internal fun MissionHeader(s: MissionSession, device: String, back: () -> Unit, desktop: (() -> Unit)?, devices: () -> Unit) {
    val c = IosTheme.colors
    val onHome = s.route.isEmpty()
    val task = s.task
    val options = s.options
    val project = options?.rows("projects")?.find { it.str("id") == s.draft.project }
    val title = when (s.route) {
        "" -> if (s.archived) "已归档" else "自主任务"
        "memory" -> "整理记忆"
        "new" -> project?.str("name") ?: "新对话"
        else -> task?.str("title") ?: "自主任务"
    }
    val desc = when {
        task != null -> listOf(missionStatus(task), task.str("project")).filter { it.isNotBlank() }.joinToString(" · ")
        s.route == "new" -> s.draft.choice?.str("model") ?: options?.str("model").orEmpty()
        else -> device
    }
    var more by remember(s.route) { mutableStateOf(false) }
    var create by remember(s.route) { mutableStateOf(false) }
    val canBoard = onHome && !s.pair && s.connection.isEmpty() && options?.obj("capabilities")?.let {
        it.yes("boards") && it.yes("execute")
    } == true
    val surface = Modifier.clip(CircleShape).background(c.elevatedBg).border(0.5.dp, c.border, CircleShape)
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(9.dp)) {
        IconButton(back, surface.size(44.dp), enabled = !s.busy) { Icon(MissionIcons.ChevronLeft, "返回", Modifier.size(20.dp)) }
        Box(Modifier.weight(1f), contentAlignment = if (s.route == "new") Alignment.CenterStart else Alignment.Center) {
            Column((if (task != null) surface else Modifier).clickable(!s.busy) {
                if (s.route == "new" && options != null) s.settings = true else devices()
            }.padding(horizontal = 10.dp, vertical = 4.dp), horizontalAlignment = if (s.route == "new") Alignment.Start else Alignment.CenterHorizontally) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                    if (onHome) MissionGlyph(options?.str("provider").orEmpty(), 17.dp)
                    Text(title, Modifier.weight(1f, false), color = c.label, fontSize = if (task == null) 17.sp else 14.sp,
                        lineHeight = 20.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Icon(MissionIcons.ChevronDown, "选择", Modifier.size(10.dp), tint = c.secondaryLabel)
                }
                if (desc.isNotEmpty()) Text(desc, fontSize = 12.sp, lineHeight = 15.sp, color = c.secondaryLabel, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        MissionBranchBadge(s)
        Row(surface, horizontalArrangement = Arrangement.spacedBy(9.dp)) {
            Box {
                IconButton({ more = true }, Modifier.size(44.dp), enabled = !s.busy) { Icon(MissionIcons.Ellipsis, "更多", Modifier.size(20.dp)) }
                DropdownMenu(more, { more = false }) {
                    if (s.workspaceProject() != null) DropdownMenuItem(text = { Text("文件") },
                        leadingIcon = { Icon(MissionIcons.Folder, null, Modifier.size(17.dp)) },
                        enabled = !s.busy, onClick = { more = false; s.filesOpen = true })
                    MissionDockMenu(s) { more = false }
                    if (desktop != null) DropdownMenuItem(text = { Text("桌面") }, onClick = { more = false; desktop() })
                    if (task != null) {
                        DropdownMenuItem(text = { Text("在对话中查找") }, onClick = { more = false; s.find = !s.find })
                        MissionOrganizeMenu(s, task) { more = false }
                    }
                    if (onHome) {
                        if (canBoard) DropdownMenuItem(text = { Text("看板") }, onClick = { more = false; s.boards = true })
                        DropdownMenuItem(text = { Text(if (s.byProject) "按状态分组" else "按项目分组") },
                            onClick = { more = false; s.byProject = !s.byProject })
                        DropdownMenuItem(text = { Text(if (s.sortTitle) "按活动时间排序" else "按名称排序") },
                            onClick = { more = false; s.sortTitle = !s.sortTitle })
                        if (options?.obj("capabilities")?.yes("organize") == true) DropdownMenuItem(text = { Text(if (s.archived) "当前任务" else "已归档") },
                            onClick = { more = false; s.archived = !s.archived })
                        if (options?.yes("memory") == true) DropdownMenuItem(text = { Text("整理记忆") }, onClick = { more = false; s.navigate("memory") })
                    }
                    DropdownMenuItem(text = { Text("切换执行设备 · $device") }, onClick = { more = false; devices() })
                    DropdownMenuItem(text = { Text("刷新") }, onClick = { more = false; s.refreshAll() })
                }
            }
            if (onHome && options != null) Box {
                IconButton({ create = true }, Modifier.size(44.dp), enabled = !s.busy) { Icon(MissionIcons.Plus, "新任务", Modifier.size(20.dp)) }
                DropdownMenu(create, { create = false }) {
                    if (s.drafts.input("new").hasMessage) DropdownMenuItem(text = { Text("继续草稿") }, onClick = {
                        create = false; s.navigate("new")
                    })
                    fun start(project: String) {
                        create = false
                        if (project != s.draft.project) s.workspace(project)
                        s.navigate("new")
                    }
                    DropdownMenuItem(text = { Text("独立任务") }, onClick = { start("") })
                    options.rows("projects").sortedByDescending { it.str("name") == s.workspace }.forEach { p ->
                        DropdownMenuItem(text = { Text(p.str("name")) }, leadingIcon = { Icon(MissionIcons.Folder, null, Modifier.size(16.dp)) },
                            onClick = { start(p.str("id")) })
                    }
                }
            }
        }
    }
}

@Composable
internal fun MissionRename(s: MissionSession) {
    s.rename?.let { selected ->
        var text by remember(selected) { mutableStateOf(selected.str("title")) }
        AlertDialog(onDismissRequest = { s.rename = null }, title = { Text("重命名") }, text = {
            OutlinedTextField(text, { text = it.take(160) }, singleLine = true)
        }, dismissButton = { TextButton({ s.rename = null }) { Text("取消") } }, confirmButton = {
            TextButton({ s.rename = null; s.organize(selected, buildJsonObject { put("title", text.trim()) }) }, enabled = text.isNotBlank() && !s.busy) { Text("完成") }
        })
    }
}

// AgentTimeline.kt compares local calendar dates, not spans of 24 hours.
internal fun missionTimeSection(date: Instant?, now: Instant, zone: ZoneId = ZoneId.systemDefault()): String {
    val day = date?.atZone(zone)?.toLocalDate() ?: return "更早"
    val today = now.atZone(zone).toLocalDate()
    return when {
        !day.isBefore(today) -> "今天"
        !day.isBefore(today.minusDays(1)) -> "昨天"
        !day.isBefore(today.minusDays(6)) -> "过去 7 天"
        else -> "更早"
    }
}

internal fun missionTime(value: String, now: Long): String {
    val date = runCatching { value.toLongOrNull()?.let(Instant::ofEpochMilli) ?: Instant.parse(value) }.getOrNull() ?: return ""
    val zone = ZoneId.systemDefault()
    val time = date.atZone(zone)
    val current = Instant.ofEpochMilli(now)
    val pattern = when (missionTimeSection(date, current, zone)) {
        "今天" -> "HH:mm"
        "昨天" -> return "昨天"
        "过去 7 天" -> "EEE"
        else -> if (time.year == current.atZone(zone).year) "M月d日" else "y/M/d"
    }
    return DateTimeFormatter.ofPattern(pattern, Locale.SIMPLIFIED_CHINESE).format(time)
}

internal fun missionGroups(tasks: List<Obj>, workspace: String, archived: Boolean, byProject: Boolean, byName: Boolean, now: Long): Map<String, List<Obj>> {
    val filtered = tasks.filter {
        it.yes("archived") == archived && (workspace.isBlank() || it.str("project").ifEmpty { "独立任务" } == workspace)
    }
    val sorted = if (byName) filtered.sortedBy { it.str("title").lowercase() } else filtered
    val (later, main) = sorted.partition { !archived && missionLater(it, now) }
    val (pinned, others) = main.partition { it.yes("pinned") }
    val (attention, rest) = groupMissions(others, "")
    val (working, settled) = rest.partition { it.str("status") == "running" || it.str("status") == "scheduled" }
    return linkedMapOf<String, List<Obj>>().apply {
        put("置顶", pinned)
        if (byProject) putAll(others.groupBy { "项目 · " + it.str("project").ifEmpty { "独立任务" } })
        else {
            put("等你处理", attention)
            put("进行中", working)
            if (byName) put("已结束", settled)
            else {
                val current = Instant.ofEpochMilli(now)
                val sections = settled.groupBy { row ->
                    val date = runCatching { Instant.parse(row.str("updatedAt")) }.getOrNull()
                    missionTimeSection(date, current)
                }
                for (section in listOf("今天", "昨天", "过去 7 天", "更早")) put(section, sections[section].orEmpty())
            }
        }
        put("稍后", later.sortedBy { it.str("laterUntil").toLongOrNull() })
    }.filterValues { it.isNotEmpty() }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun ColumnScope.MissionIndex(
    s: MissionSession, compact: Boolean, fleet: List<MissionComputer>, visit: (MissionLink) -> Unit,
) {
    val c = IosTheme.colors
    val margin = if (LocalConfiguration.current.screenWidthDp >= 414) 20.dp else 16.dp
    val tasks = s.tasks?.let { fleet.flatMap { it.bind(it.session.tasks.orEmpty()) } }
    val query = s.query.trim()
    val results = fleet.map { key(it.id) { fleetRows(it, query) } }
    val issue = if (results.any { it.second }) "部分设备暂时只显示标题和项目匹配结果" else ""
    val items = results.flatMap { it.first }.sortedByDescending { it.str("updatedAt") }
    val projects = (s.options?.rows("projects").orEmpty().map { it.str("name") } +
        tasks.orEmpty().map { it.str("project").ifEmpty { "独立任务" } }).filter(String::isNotBlank).distinct()
    val selected = s.workspace.takeIf { it in projects }.orEmpty()
    var now by remember(tasks) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(items, now) {
        val next = items.mapNotNull { it.str("laterUntil").toLongOrNull() }.filter { it > now }.minOrNull() ?: return@LaunchedEffect
        delay((next - System.currentTimeMillis()).coerceAtLeast(1L))
        now = System.currentTimeMillis()
    }
    val groups = missionGroups(items, selected, s.archived, s.byProject, s.sortTitle, now)
    val listState = rememberLazyListState()
    var landing by remember { mutableStateOf("") }
    LaunchedEffect(landing, selected) {
        if (landing.isEmpty()) return@LaunchedEffect
        var index = 1 // project chips
        for ((label, rows) in groups) {
            val found = rows.indexOfFirst { missionKey(it) == landing }
            index++
            if (found >= 0) {
                s.folded.remove(label)
                withFrameNanos { }
                listState.scrollToItem(index + found)
                break
            }
            if (label !in s.folded) index += rows.size
        }
        landing = ""
    }
    val grid = remember(groups, selected, query, s.byProject, s.sortTitle, s.archived, projects) {
        if (query.isNotBlank() || s.byProject || s.sortTitle || s.archived) null else {
            val settled = groups.filterKeys { it in setOf("今天", "昨天", "过去 7 天", "更早") }.values.flatten()
            if (settled.size < 12) null else AgentScrubGrid.of(
                settled.map { AgentScrubGrid.Item(missionKey(it), it.str("project").ifBlank { "独立任务" },
                    runCatching { Instant.parse(it.str("updatedAt")) }.getOrNull()) },
                if (selected.isBlank()) projects else emptyList(), now = Instant.ofEpochMilli(now), locale = Locale.SIMPLIFIED_CHINESE,
            ).takeIf { it.rows.size > 1 || it.columns.size > 1 }
        }
    }
    Box(Modifier.weight(1f).fillMaxWidth()) {
        LazyColumn(Modifier.fillMaxSize(), state = listState) {
            if (!compact || query.isBlank()) item("chips") {
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = margin)
                    .padding(top = 7.dp, bottom = 25.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    (listOf("") + projects).forEach { project ->
                        val chosen = project == selected
                        Row(Modifier.clip(CircleShape).background(if (chosen) c.label else c.elevatedBg)
                            .border(0.5.dp, c.border, CircleShape).clickable { s.workspace = project }.padding(horizontal = 14.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            if (project.isNotEmpty() && tasks.orEmpty().any { it.str("project") == project && it.yes("needsInput") && !it.yes("archived") })
                                Spacer(Modifier.size(8.dp).background(c.warnText, CircleShape))
                            Text(project.ifBlank { "全部" }, color = if (chosen) c.groupedBg else c.label, fontSize = 15.sp,
                                fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Normal, maxLines = 1)
                        }
                    }
                }
            }
            if (issue.isNotEmpty()) item("issue") { Text(issue, Modifier.padding(horizontal = margin), color = c.warnText) }
            if (groups.isEmpty()) item("empty") {
                Column(Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 52.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Icon(IosIcons.BubbleSparkle, null, Modifier.size(36.dp), tint = c.secondaryLabel)
                    Spacer(Modifier.height(12.dp))
                    Text(when {
                        tasks == null -> "正在读取任务…"
                        query.isNotBlank() -> "未找到匹配的对话"
                        s.archived -> "暂无归档"
                        else -> "还没有对话"
                    }, fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
                    if (tasks != null && query.isBlank() && !s.archived) TextButton({
                        if (!s.drafts.input("new").hasMessage) {
                            val id = s.options?.rows("projects")?.find { it.str("name") == selected }?.str("id")
                            s.workspace(id.orEmpty())
                        }
                        s.navigate("new")
                    }) {
                        Text(if (s.drafts.input("new").hasMessage) "继续草稿" else "新建对话")
                    }
                }
            }
            groups.forEach { (label, rows) ->
                val folded = label in s.folded
                item("header/$label") {
                    Row(Modifier.fillMaxWidth().clickable { if (folded) s.folded.remove(label) else s.folded.add(label) }
                        .padding(start = margin, end = margin, top = 17.dp, bottom = 10.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Text(label + if (folded) " · ${rows.size}" else "", Modifier.weight(1f), fontSize = 13.sp,
                            color = c.secondaryLabel, fontWeight = FontWeight.SemiBold)
                        Icon(if (folded) MissionIcons.ChevronRight else MissionIcons.ChevronDown, if (folded) "展开" else "收起",
                            Modifier.size(12.dp), tint = c.secondaryLabel)
                    }
                }
                if (!folded) itemsIndexed(rows, key = { _, row -> missionKey(row) }) { index, task ->
                    val computer = fleet.firstOrNull { it.id == task.str("_computer") } ?: return@itemsIndexed
                    val owner = computer.session
                    val id = task.str("id")
                    val canOrganize = owner.options?.obj("capabilities")?.yes("organize") == true
                    val waiting = task.yes("needsInput") || task.str("status") == "failed"
                    val later = missionLater(task, now)
                    var menu by remember { mutableStateOf(false) }
                    MissionSwipe(owner, task) {
                        Row(Modifier.fillMaxWidth().combinedClickable(enabled = !s.busy && !owner.busy,
                            onLongClick = if (canOrganize) ({ menu = true }) else null,
                            onClick = { if (s === owner) s.navigate(id) else visit(MissionLink(computer.id, id)) }).padding(start = margin, end = margin, top = 14.7.dp, bottom = 15.3.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Text(task.str("title"), Modifier.weight(1f, false), color = if (later) c.secondaryLabel else c.label,
                                        fontSize = 17.sp, lineHeight = (17 * 1.193f).sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    if (owner.drafts.input(id).hasMessage) Icon(IosIcons.Pencil, "未发送的草稿", Modifier.size(11.dp), tint = c.secondaryLabel)
                                }
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                    MissionGlyph(task.str("provider"))
                                    Text(listOf(missionStatus(task), if (fleet.size > 1) computer.label else "", task.str("project")).filter { it.isNotBlank() }.joinToString(" · "),
                                        color = c.secondaryLabel, fontSize = 13.sp, lineHeight = (13 * 1.193f).sp,
                                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                            }
                            when {
                                later -> Text(localTime(task.str("laterUntil")), color = c.secondaryLabel, fontSize = 12.sp)
                                waiting -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                                    Spacer(Modifier.size(8.dp).background(c.warnText, CircleShape))
                                    Text(when (task.str("waiting")) {
                                        "operation", "verification", "invitation" -> "等待审批"
                                        "question" -> "等待回答"
                                        "plan" -> "等待确认"
                                        else -> missionStatus(task)
                                    }, color = c.secondaryLabel, fontSize = 13.sp)
                                }
                                task.str("status") == "running" -> CircularProgressIndicator(Modifier.size(14.dp), color = c.secondaryLabel, strokeWidth = 1.5.dp)
                                else -> {
                                    Text(missionTime(task.str("updatedAt"), now), fontSize = 13.sp, color = c.secondaryLabel)
                                    if (task.str("status") == "passed" && owner.drafts.unread(task))
                                        Spacer(Modifier.size(7.dp).background(c.successText, CircleShape))
                                }
                            }
                            Icon(MissionIcons.ChevronRight, null, Modifier.size(13.dp), tint = c.secondaryLabel)
                        }
                        DropdownMenu(menu, { menu = false }) { MissionOrganizeMenu(owner, task) { menu = false } }
                    }
                    if (index < rows.lastIndex) HorizontalDivider(Modifier.padding(start = margin), color = c.border, thickness = 0.5.dp)
                    else Spacer(Modifier.height(18.dp))
                }
            }
            if (!s.archived && tasks.orEmpty().any { it.yes("archived") }) item("archive") {
                TextButton({ s.archived = true }, Modifier.padding(horizontal = margin)) { Text("已归档") }
            }
        }
        if (grid != null && !compact) AgentScrubber(grid) { id, _, column ->
            if (grid.columns.size > 1) s.workspace = column.id
            landing = id
        }
    }
    MissionSearch(s.query, { s.query = it.take(160) })
}
