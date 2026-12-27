// Port of Alma BoardsView.kt, BoardModels.kt (MIT).
// Copyright (c) 2025–2026 yetone. See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.ui.components.FullWindowDialog
import ai.youbrain.mobile.ui.theme.IosTheme
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.*
import kotlinx.serialization.json.*

private val boardColumns = linkedMapOf("todo" to "待办", "doing" to "进行中", "review" to "待验收", "done" to "完成")
private data class BoardEdit(val action: String, val card: Obj? = null, val column: String? = null)

@Composable
internal fun MissionBoards(s: MissionSession, close: () -> Unit) {
    val c = IosTheme.colors
    val scope = rememberCoroutineScope()
    var boards by remember { mutableStateOf<List<Obj>?>(null) }
    var selected by remember { mutableStateOf("") }
    val board = boards?.find { it.str("id") == selected } ?: boards?.firstOrNull()
    var tab by remember { mutableStateOf("todo") }
    var editing by remember { mutableStateOf<BoardEdit?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    var pick by remember { mutableStateOf(false) }
    val leave = { if (!busy) { s.refreshAll(); close() } }
    fun failed(e: Exception) {
        if (e is CancellationException) throw e
        if (e is MissionFailure && e.code in setOf("PAIR_REQUIRED", "FORBIDDEN", "TRUST_REQUIRED")) {
            s.handleDenied(e)
            boards = null
            s.refreshAll()
            close()
        }
        error = e.message ?: "看板更新失败"
    }
    LaunchedEffect(busy, editing) {
        if (busy || editing != null) return@LaunchedEffect
        while (isActive) {
            try {
                boards = s.call("boards", buildJsonObject { put("action", "list") }).rows("boards")
            } catch (e: Exception) { failed(e) }
            delay(4000)
        }
    }
    fun change(action: String, card: Obj? = null, target: String? = null, fields: JsonObjectBuilder.() -> Unit = {}) {
        if (busy) return
        busy = true
        error = ""
        scope.launch {
            try {
                val response = s.call("boards", buildJsonObject {
                    put("action", action)
                    if (action != "create" && board != null) {
                        put("id", board.str("id"))
                        put("version", board.num("version"))
                    }
                    if (card != null) put("card", card.str("id"))
                    fields()
                })
                boards = response.rows("boards")
                if (action == "create") selected = boards?.firstOrNull()?.str("id").orEmpty()
                if (target != null) tab = target
                editing = null
            } catch (e: Exception) { failed(e) } finally { busy = false }
        }
    }
    fun move(card: Obj, column: String, index: Int?) {
        change("move", card, column) { put("column", column); if (index != null) put("index", index) }
    }
    FullWindowDialog(leave) {
        Column(Modifier.fillMaxSize().background(c.groupedBg).systemBarsPadding().imePadding()) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                IconButton(leave, enabled = !busy) { Icon(MissionIcons.ChevronLeft, "返回", tint = c.label) }
                Box(Modifier.weight(1f)) {
                    Text(board?.str("name")?.plus(" ⌄") ?: "看板", Modifier.clickable(board != null && !busy) { pick = true }
                        .padding(vertical = 10.dp), color = c.label, fontSize = 17.sp, fontWeight = FontWeight.SemiBold,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                    DropdownMenu(pick, { pick = false }) {
                        boards.orEmpty().forEach { b -> DropdownMenuItem({ Text(b.str("name")) }, {
                            selected = b.str("id"); tab = "todo"; pick = false
                        }) }
                    }
                }
                if (board != null) TextButton({ editing = BoardEdit("settings") }, enabled = !busy) { Text("设置") }
                TextButton({ editing = BoardEdit("create") }, enabled = !busy) { Text("新建看板") }
            }
            if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (error.isNotBlank()) Text(error, Modifier.clickable { error = "" }.padding(horizontal = 16.dp), color = c.warnText)
            if (board == null) Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text(if (boards == null) "正在读取看板…" else "为智能体安排工作", color = c.secondaryLabel)
            } else key(board.str("id")) {
                // Kotlin local callable references compare equal even when their
                // captured board versions differ. Renew the gesture callback.
                val dragMove = remember(board, busy) {
                    { card: Obj, column: String, index: Int? -> move(card, column, index) }
                }
                BoardColumns(board, tab, { tab = it }, dragMove, { editing = it }, { id ->
                    close()
                    s.navigate(id)
                }, busy)
            }
        }
        editing?.let { edit ->
            val settings = edit.action == "create" || edit.action == "settings"
            val fresh = edit.action == "create"
            val projects = s.options?.rows("projects").orEmpty()
            val current = board?.takeUnless { fresh }
            var name by remember { mutableStateOf(if (settings) current?.str("name").orEmpty() else edit.card?.str("title").orEmpty()) }
            var body by remember { mutableStateOf(edit.card?.str("body").orEmpty()) }
            var project by remember { mutableStateOf(current?.str("projectId") ?: projects.firstOrNull()?.str("id").orEmpty()) }
            var projectMenu by remember { mutableStateOf(false) }
            var auto by remember { mutableStateOf(current?.num("parallel") != 0) }
            var limit by remember { mutableIntStateOf(current?.num("parallel")?.takeIf { it > 0 } ?: 5) }
            var confirm by remember { mutableStateOf(false) }
            val models = s.options?.rows("providers").orEmpty().flatMap { p -> p.lines("models").map { model ->
                buildJsonObject { put("profile", p.str("id")); put("model", model) }
            } }
            var choice by remember { mutableStateOf(current?.get("choice") as? Obj) }
            var modelMenu by remember { mutableStateOf(false) }
            AlertDialog(onDismissRequest = { if (!busy) editing = null }, title = {
                Text(when (edit.action) { "create" -> "新建看板"; "settings" -> "看板设置"; "add" -> "添加卡片"; else -> "编辑卡片" })
            }, text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    MField(if (settings) "看板名称" else "标题", name) { name = it.take(if (settings) 100 else 200) }
                    if (settings) {
                        Box {
                            TextButton({ projectMenu = true }, enabled = fresh) {
                                Text(projects.find { it.str("id") == project }?.str("name") ?: "选择工作区")
                            }
                            DropdownMenu(projectMenu, { projectMenu = false }) {
                                projects.forEach { p -> DropdownMenuItem({ Text(p.str("name")) }, { project = p.str("id"); projectMenu = false }) }
                            }
                        }
                        Box {
                            TextButton({ modelMenu = true }) { Text(choice?.str("model") ?: "默认模型") }
                            DropdownMenu(modelMenu, { modelMenu = false }) {
                                DropdownMenuItem({ Text("默认模型") }, { choice = null; modelMenu = false })
                                models.forEach { model -> DropdownMenuItem({ Text(model.str("model") + " · " + model.str("profile")) },
                                    { choice = model; modelMenu = false }) }
                            }
                        }
                        MCheck("自动运行", auto) { auto = it }
                        if (auto) Row(verticalAlignment = Alignment.CenterVertically) {
                            TextButton({ limit-- }, enabled = limit > 1) { Text("−") }
                            Text("同时运行 $limit 张")
                            TextButton({ limit++ }, enabled = limit < 20) { Text("＋") }
                        }
                    } else MField("描述任务…", body, true) { body = it.take(9500) }
                    if (edit.card != null || edit.action == "settings") {
                        TextButton({ confirm = true }) { Text("删除", color = c.warnText) }
                    }
                    if (error.isNotBlank()) Text(error, color = c.warnText)
                }
            }, dismissButton = { TextButton({ editing = null }, enabled = !busy) { Text("取消") } }, confirmButton = {
                TextButton(enabled = !busy && name.isNotBlank() && (!settings || project.isNotBlank()), onClick = {
                    change(edit.action, edit.card) {
                        if (settings) {
                            put("name", name.trim()); put("projectId", project); put("parallel", if (auto) limit else 0)
                            put("choice", choice ?: JsonNull)
                        } else {
                            put("title", name.trim()); put("body", body.trim())
                            if (edit.column != null) put("column", edit.column)
                        }
                    }
                }) { Text("保存") }
            })
            if (confirm) AlertDialog(onDismissRequest = { confirm = false }, title = { Text("确定删除？已创建的会话会保留。") },
                confirmButton = { TextButton({ confirm = false; change(if (settings) "delete" else "remove", edit.card) }) { Text("删除") } },
                dismissButton = { TextButton({ confirm = false }) { Text("取消") } })
        }
    }
}

@Composable
private fun BoardColumns(
    board: Obj, tab: String, choose: (String) -> Unit, move: (Obj, String, Int?) -> Unit,
    edit: (BoardEdit) -> Unit, open: (String) -> Unit, busy: Boolean,
) {
    val c = IosTheme.colors
    val cards = board.rows("cards").groupBy { it.str("column") }
    val targets = remember { mutableMapOf<String, Rect>() }
    val positions = remember { mutableMapOf<String, Rect>() }
    var drag by remember { mutableStateOf("") }
    var hover by remember { mutableStateOf("") }
    var menu by remember { mutableStateOf("") }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val wide = maxWidth >= 760.dp
        Column(Modifier.fillMaxSize().padding(horizontal = 16.dp, vertical = 6.dp)) {
            if (!wide) {
                Row(Modifier.fillMaxWidth().height(36.dp).clip(CircleShape).background(c.tertiaryFill).padding(2.dp)) {
                    boardColumns.forEach { (column, name) ->
                        Box(Modifier.weight(if (column.length > 4) 1.2f else 1f).fillMaxHeight()
                            .onGloballyPositioned { targets[column] = it.boundsInRoot() }
                            .clip(CircleShape).background(when (column) {
                                hover -> c.accentSoft
                                tab -> c.elevatedBg
                                else -> androidx.compose.ui.graphics.Color.Transparent
                            }).clickable { choose(column) }, contentAlignment = Alignment.Center) {
                            Text(name + " " + cards[column].orEmpty().size, color = if (column == tab) c.label else c.secondaryLabel,
                                fontSize = 13.sp, maxLines = 1)
                        }
                    }
                }
            }
            Row(Modifier.weight(1f).padding(top = 10.dp).fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                boardColumns.filterKeys { wide || it == tab }.forEach { (column, name) -> key(column) {
                    val rows = cards[column].orEmpty()
                    Column(Modifier.weight(1f).fillMaxHeight().then(if (wide) Modifier
                        .onGloballyPositioned { targets[column] = it.boundsInRoot() }.clip(RoundedCornerShape(22.dp))
                        .background(if (hover == column) c.accentSoft else c.tertiaryFill).padding(horizontal = 10.dp) else Modifier)) {
                        Row(Modifier.fillMaxWidth().height(48.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text(name + "  " + rows.size, Modifier.weight(1f), fontSize = 16.sp, color = c.label, fontWeight = FontWeight.SemiBold)
                            IconButton({ edit(BoardEdit("add", column = column)) }, Modifier.size(36.dp), enabled = !busy) {
                                Icon(MissionIcons.Plus, "添加卡片", Modifier.size(17.dp), tint = c.label)
                            }
                        }
                        LazyColumn(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(10.dp), contentPadding = PaddingValues(bottom = 16.dp)) {
                            itemsIndexed(rows, key = { _, card -> card.str("id") }) { index, card ->
                                val id = card.str("id")
                                DisposableEffect(id) { onDispose { positions.remove(id) } }
                                Column(Modifier.fillMaxWidth().onGloballyPositioned { positions[id] = it.boundsInRoot() }
                                    .clip(RoundedCornerShape(16.dp)).background(if (drag == id) c.accentSoft else c.elevatedBg)
                                    .pointerInput(id, board.num("version"), busy) {
                                        if (busy) return@pointerInput
                                        var point = Offset.Zero
                                        var moved = false
                                        detectDragGesturesAfterLongPress(
                                            onDragStart = { start ->
                                                point = (positions[id]?.topLeft ?: Offset.Zero) + start
                                                drag = id
                                                moved = false
                                            },
                                            onDragCancel = { hover = ""; drag = "" },
                                            onDragEnd = {
                                                when {
                                                    !moved -> menu = id
                                                    hover.isNotEmpty() && hover != column -> move(card, hover, null)
                                                    else -> {
                                                        val target = rows.indexOfFirst { positions[it.str("id")]?.contains(point) == true }
                                                        if (target >= 0 && target != index) move(card, column, target)
                                                    }
                                                }
                                                drag = ""; hover = ""
                                            },
                                        ) { change, amount ->
                                            change.consume()
                                            point += amount
                                            moved = true
                                            hover = targets.entries.firstOrNull { it.value.contains(point) }?.key.orEmpty()
                                        }
                                    }.clickable(!busy) {
                                        val mission = card.str("mission")
                                        if (MissionLink.validId(mission)) open(mission) else edit(BoardEdit("edit", card))
                                    }.padding(horizontal = 14.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Text(card.str("title"), Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 16.sp, color = c.label)
                                        Box {
                                            IconButton({ menu = id }, Modifier.size(36.dp), enabled = !busy) {
                                                Icon(MissionIcons.Ellipsis, "卡片操作", Modifier.size(18.dp), tint = c.secondaryLabel)
                                            }
                                            DropdownMenu(menu == id, { menu = "" }) {
                                                DropdownMenuItem({ Text("编辑卡片") }, { menu = ""; edit(BoardEdit("edit", card)) })
                                                boardColumns.filterKeys { it != column }.forEach { (to, target) ->
                                                    DropdownMenuItem({ Text("移到" + target) }, { menu = ""; move(card, to, null) })
                                                }
                                            }
                                        }
                                    }
                                    if (card.yes("needsYou")) Text("等你处理", color = c.warnText, fontSize = 13.sp)
                                    val preview = card.str("error").ifBlank { card.str("lastReply").ifBlank { card.str("body") } }
                                    if (preview.isNotBlank()) Text(preview, color = if (card.str("error").isBlank()) c.secondaryLabel else c.warnText,
                                        maxLines = 3, overflow = TextOverflow.Ellipsis, fontSize = 14.sp)
                                    if (column == "todo" || column == "review") TextButton({
                                        move(card, if (column == "todo") "doing" else "done", null)
                                    }, enabled = !busy) { Text(if (column == "todo") "运行" else "验收") }
                                }
                            }
                        }
                    }
                } }
            }
        }
    }
}
