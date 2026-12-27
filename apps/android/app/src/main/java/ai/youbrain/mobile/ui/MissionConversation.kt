// Port of Alma AgentPaneView, AgentQuote and AgentFileQuoteSheet (MIT).
// Copyright (c) 2025-2026 yetone. See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.ui.components.FullWindowDialog

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.ui.markdown.MarkdownContent
import ai.youbrain.mobile.ui.theme.IosTheme
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.coroutines.withContext

internal val LocalAttachmentTurn = staticCompositionLocalOf<String?> { null }
private val LocalMissionMarks = staticCompositionLocalOf<MutableMap<String, Pair<Int, TurnRailMark>>?> { null }

@Composable
internal fun ColumnScope.MissionConversation(s: MissionSession, m: Obj) {
    var query by remember { mutableStateOf("") }
    val scroll = rememberScrollState()
    val searching = s.find && query.isNotBlank()
    if (s.find) MissionSearch(query, { query = it }, "在对话中查找")
    var earlier by remember(m.str("id")) { mutableStateOf<List<Obj>>(emptyList()) }
    var ended by remember(m.str("id")) { mutableStateOf(false) }
    var loading by remember(m.str("id")) { mutableStateOf(false) }
    var problem by remember(m.str("id")) { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    val history = earlier + m.rows("history")
    val turns = earlier.map { it.str("_origin") } + m.lines("previousTurns")
    val before = turns.firstOrNull().orEmpty()
    fun loadOlder() {
        if (loading) return
        loading = true
        problem = ""
        scope.launch {
            try {
                val previous = s.call(before)
                check(previous.str("id") == before) { "会话已切换" }
                val ids = previous.lines("previousTurns")
                val rows = previous.rows("history").mapIndexed { index, row ->
                    Obj(row + mapOf("_origin" to JsonPrimitive(ids.getOrNull(index).orEmpty()), "_source" to JsonPrimitive(before)))
                }
                ended = rows.size < 4 || ids.firstOrNull() == before
                earlier = rows + earlier
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                if (e is MissionFailure && e.code != "TASK_HIDDEN") s.handleDenied(e)
                problem = e.message ?: "未能读取更早的消息"
            } finally { loading = false }
        }
    }
    val displayed = if (earlier.isEmpty()) m else Obj(m + mapOf("history" to JsonArray(history),
        "previousTurns" to JsonArray(turns.map { JsonPrimitive(it) })))
    if (searching) MissionFindResults(displayed, query) else {
        // Enter on the newest turn. Don't pull the reader down on each poll.
        LaunchedEffect(m.str("id"), m.str("waiting")) {
            if (m.rows("history").isNotEmpty() || m.yes("needsInput")) scroll.scrollTo(scroll.maxValue)
        }
        val marks = remember(m.str("id")) { mutableStateMapOf<String, Pair<Int, TurnRailMark>>() }
        val ordered by remember(marks) { derivedStateOf { marks.values.sortedBy { it.first } } }
        val current by remember(marks, scroll) { derivedStateOf {
            if (!scroll.canScrollForward) ordered.lastIndex else
                ordered.indexOfLast { it.first <= scroll.value + scroll.viewportSize / 4 }.coerceAtLeast(0)
        } }
        Box(Modifier.weight(1f).fillMaxWidth()) {
            Column(Modifier.fillMaxSize().verticalScroll(scroll).padding(horizontal = 16.dp, vertical = 14.dp),
                verticalArrangement = Arrangement.spacedBy(18.dp)) {
                if (!ended && history.size >= 4 && MissionLink.validId(before)) TextButton({ loadOlder() }, enabled = !loading) {
                    Text(if (loading) "正在读取…" else "加载更早的消息")
                }
                if (problem.isNotEmpty()) MHint(problem)
                CompositionLocalProvider(LocalMissionMarks provides marks) { MissionDetail(s, displayed) }
            }
            TurnRail(ordered.map { it.second }, current) { id ->
                marks[id]?.first?.let { offset -> s.scope.launch { scroll.animateScrollTo(offset.coerceAtMost(scroll.maxValue)) } }
            }
            if (scroll.canScrollForward) IconButton({ s.scope.launch { scroll.animateScrollTo(scroll.maxValue) } },
                Modifier.align(Alignment.BottomCenter).padding(bottom = 6.dp).size(36.dp)
                    .background(IosTheme.colors.elevatedBg, androidx.compose.foundation.shape.CircleShape)) {
                Icon(MissionIcons.ChevronDown, "跳到最新消息", Modifier.size(16.dp))
            }
        }
    }
    if (!s.find && m.rows("board").isNotEmpty()) MissionSwarm(s, m)
    when {
        s.find -> TextButton({ s.find = false }) { Text("完成") }
        scheduledMissionTime(m) != null -> ScheduledSendStrip(s, m)
        else -> MissionComposer(s, m)
    }
    s.quoteFile?.let { MissionFileQuote(s, it) }
}

private fun quoted(text: String) = text.trim().lineSequence().joinToString("\n") { "> $it" }

@Composable
internal fun MissionUserBubble(s: MissionSession, text: String, attachments: List<Obj> = emptyList(), origin: String = "") {
    val canRewind = MissionLink.validId(origin) && s.task?.str("status") in setOf("passed", "failed", "cancelled")
    var rewind by remember(origin) { mutableStateOf(false) }
    if (rewind) MissionTurnSheet(s, origin) { rewind = false }
    val c = IosTheme.colors
    var menu by remember { mutableStateOf(false) }
    val clipboard = LocalClipboardManager.current
    val marks = LocalMissionMarks.current
    val markId = remember { java.util.UUID.randomUUID().toString() }
    val mark = remember(text) { TurnRailMark.of(markId, text) }
    DisposableEffect(marks, markId) { onDispose { marks?.remove(markId) } }
    Row(Modifier.fillMaxWidth().onGloballyPositioned { coords ->
        marks?.put(markId, coords.positionInParent().y.toInt() to mark)
    }, horizontalArrangement = Arrangement.End) {
        Spacer(Modifier.width(48.dp))
        Column(Modifier.weight(1f, fill = false), horizontalAlignment = Alignment.End,
            verticalArrangement = Arrangement.spacedBy(6.dp)) {
            SentMissionFiles(s, attachments)
            if (text.isBlank() && canRewind) TextButton({ rewind = true }, enabled = !s.busy) { Text("分支并重试") }
            if (text.isNotBlank()) Box {
                Text(text, color = c.label, fontSize = 17.sp, lineHeight = 23.sp,
                    modifier = Modifier.background(c.sentBubble, RoundedCornerShape(20.dp)).clickable { menu = true }
                        .padding(horizontal = 14.dp, vertical = 10.dp))
                DropdownMenu(menu, { menu = false }) {
                    DropdownMenuItem(text = { Text("复制") }, onClick = { menu = false; clipboard.setText(AnnotatedString(text)) })
                    if (canRewind) DropdownMenuItem(text = { Text("回退到这里…") }, enabled = !s.busy,
                        onClick = { menu = false; rewind = true })
                    if (missionSendAction(s.task ?: blankObject, s.options ?: blankObject) != null) {
                        DropdownMenuItem(text = { Text("引用") }, onClick = { menu = false; s.quote(quoted(text)) })
                        DropdownMenuItem(text = { Text("再次编辑") }, onClick = { menu = false; s.quote(text) })
                    }
                }
            }
        }
    }
}

@Composable
internal fun MissionReply(s: MissionSession, text: String) {
    if (text.isEmpty()) return
    val clipboard = LocalClipboardManager.current
    Column {
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val width = maxWidth
            SelectionContainer { MarkdownContent(text, width) }
        }
        Row {
            IconButton({ clipboard.setText(AnnotatedString(text)) }, Modifier.size(32.dp)) {
                Icon(MissionIcons.Copy, "复制答复", Modifier.size(15.dp), tint = IosTheme.colors.secondaryLabel)
            }
            if (missionSendAction(s.task ?: blankObject, s.options ?: blankObject) != null) {
                IconButton({ s.quote(quoted(text)) }, Modifier.size(32.dp)) {
                    Icon(MissionIcons.Reply, "引用答复", Modifier.size(15.dp), tint = IosTheme.colors.secondaryLabel)
                }
            }
        }
    }
}

internal fun missionFileQuote(path: String, text: String, start: Int, end: Int, reference: Boolean): String {
    require(start in 0 until end && end <= text.length)
    val first = text.take(start).count { it == '\n' } + 1
    val last = first + text.substring(start, end).trimEnd('\n').count { it == '\n' }
    val loc = path + ":" + first + if (first == last) "" else "-$last"
    return if (reference) missionMentioning(loc, "").trimEnd()
        else quoted(text.substring(start, end).trim()) + "\n>\n> — $loc"
}

@Composable
private fun MissionFileQuote(s: MissionSession, file: Obj) {
    val dismiss = { s.quoteFile = null }
    FullWindowDialog(dismiss) {
        MissionQuotePage(file.str("path"), file.str("content"), dismiss) {
            s.quote(it)
            dismiss()
        }
    }
}

@Composable
internal fun MissionQuotePage(path: String, content: String, back: () -> Unit, picked: (String) -> Unit) {
    var selection by remember(content) { mutableStateOf(0 to 0) }
    fun pick(reference: Boolean) {
        val (start, end) = selection
        if (start in 0 until end && end <= content.length && content.substring(start, end).isNotBlank())
            picked(missionFileQuote(path, content, start, end, reference))
    }
    val c = IosTheme.colors
    Column(Modifier.fillMaxSize().background(c.groupedBg).systemBarsPadding()) {
        Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(MissionIcons.ChevronLeft, "返回") }
            Text(path.substringAfterLast('/'), maxLines = 1, color = c.label)
        }
        MissionFileSelectableText(content, Modifier.fillMaxWidth().weight(1f),
            onSelection = { a, b -> selection = a to b }, onPick = { pick(it) })
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally)) {
            if (selection.first >= selection.second)
                Text("选择段落", color = c.secondaryLabel, modifier = Modifier.padding(vertical = 11.dp))
            else {
                TextButton({ pick(true) }, modifier = Modifier.background(c.tertiaryFill, RoundedCornerShape(50))) { Text("添加为引用") }
                TextButton({ pick(false) }, modifier = Modifier.background(c.tertiaryFill, RoundedCornerShape(50))) { Text("引用原文") }
            }
        }
    }
}

internal fun missionFilesByNote(m: Obj): Map<Int, List<Obj>> {
    val files = if ("request" in m) m.obj("request").rows("attachments") else m.rows("attachments")
    val indexes = mutableMapOf<String, Int>()
    m.lines("notes").indices.forEach { index ->
        m.obj("noteFiles").lines(index.toString()).forEach { id -> indexes[id] = index }
    }
    return files.groupBy { indexes[it.str("id")] ?: -1 }
}

// Older task records encoded the question with the answer in a single
// supplement. A structured question takes precedence, including file-only replies.
internal fun missionQuestion(turn: Obj, index: Int, note: String): Pair<String, String> {
    val recorded = turn.obj("questions").str(index.toString())
    val question = when {
        recorded.isNotBlank() -> recorded
        "questions" !in turn && note.startsWith("问题「") && note.endsWith("」") ->
            note.drop(3).substringBefore("」\n答复「", "")
        else -> ""
    }
    val prefix = "问题「$question」\n答复「"
    val answer = if (question.isNotBlank() && note.startsWith(prefix) && note.endsWith("」"))
        note.drop(prefix.length).dropLast(1) else note
    return question to answer
}

@Composable
internal fun MissionPrompts(s: MissionSession, turn: Obj, origin: String = turn.str("id")) {
    val files = missionFilesByNote(turn)
    val first = when {
        "request" in turn -> turn.obj("request").str("brief")
        "brief" in turn -> turn.str("brief")
        else -> turn.str("user")
    }
    if (first.isNotBlank() || !files[-1].isNullOrEmpty()) MissionUserBubble(s, first, files[-1].orEmpty(), origin)
    if (turn.str("boardContext").isNotEmpty()) MFold("看板上下文") { MCode(turn.str("boardContext")) }
    turn.lines("notes").forEachIndexed { index, note ->
        val (question, reply) = missionQuestion(turn, index, note)
        if (question.isNotBlank()) MissionReply(s, question)
        if (reply.isNotBlank() || !files[index].isNullOrEmpty()) MissionUserBubble(s, reply, files[index].orEmpty())
    }
}

@Composable
private fun ColumnScope.MissionFindResults(m: Obj, query: String) {
    val c = IosTheme.colors
    val results by produceState<List<Pair<String, List<IntRange>>>?>(null, m.str("id"), m.num("version"), query) {
        value = null
        delay(160)
        value = withContext(Dispatchers.Default) {
            buildList {
                for (turn in m.rows("history") + listOf(m)) {
                    val request = if ("request" in turn) turn.obj("request") else turn
                    add(if ("brief" in request) request.str("brief") else turn.str("user"))
                    request.rows("attachments").forEach { add(it.str("name")) }
                    turn.lines("notes").forEachIndexed { index, note ->
                        val (question, answer) = missionQuestion(turn, index, note)
                        add(question)
                        add(answer)
                    }
                    add(turn.str("answer"))
                }
                m.rows("toolRuns").forEach { add(it.str("output")) }
                m.rows("events").forEach { add(it.str("message")) }
            }.mapNotNull { text ->
                val ranges = MissionFind.ranges(query, text)
                if (ranges.isEmpty()) null else text to ranges
            }
        }
    }
    val rows = results
    androidx.compose.foundation.lazy.LazyColumn(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp)) {
        item { MHint(if (rows == null) "正在查找…" else "找到 ${rows.sumOf { it.second.size }} 处匹配") }
        if (rows != null) items(rows.size) { index ->
            val (text, ranges) = rows[index]
            SelectionContainer { Text(buildAnnotatedString {
                append(text)
                for (range in ranges) addStyle(SpanStyle(background = c.warnText.copy(alpha = 0.28f)), range.first, range.last + 1)
            }) }
        }
    }
}

@Composable
internal fun MissionTurnSheet(s: MissionSession, origin: String, close: () -> Unit) {
    var turn by remember(origin) { mutableStateOf<Obj?>(null) }
    var text by remember(origin) { mutableStateOf("") }
    var error by remember(origin) { mutableStateOf("") }
    val c = IosTheme.colors
    val route = s.route
    LaunchedEffect(origin) {
        try {
            val task = s.call(origin)
            check(task.str("id") == origin)
            text = task.obj("request").str("brief")
            turn = task
        } catch (t: kotlinx.coroutines.CancellationException) { throw t }
        catch (e: Exception) {
            if (e is MissionFailure) s.handleDenied(e)
            error = e.message ?: "无法打开这轮会话"
        }
    }
    val pending = turn
    val attached = pending?.let { missionFilesByNote(it)[-1] }.orEmpty()
    fun run(action: String, prompt: String = "") {
        val target = pending ?: return
        close()
        s.perform(prompt) {
            check(s.route == route) { "会话已切换" }
            val extra = if (action == "retryTurn") kotlinx.serialization.json.JsonObject(
                mapOf("note" to kotlinx.serialization.json.JsonPrimitive(text))) else blankObject
            val next = s.call(origin, decision(target, action, extra))
            check(MissionLink.validId(next.str("id")))
            if (s.route == route) s.navigate(next.str("id"), next)
        }
    }
    ai.youbrain.mobile.ui.components.UBottomSheet("回退到这里", close) {
        if (error.isNotBlank()) Text(error, color = c.warnText)
        if (pending != null) {
            OutlinedTextField(text, { text = it.take(12000) }, Modifier.fillMaxWidth(), minLines = 2, maxLines = 6)
            MHint(attached.joinToString(" · ") { it.str("name") })
            MHint("从这条消息之前的对话分支，保留原记录和首条附件，重新请求执行权限。")
            MButton("分支并重试", !s.busy && (text.isNotBlank() || attached.isNotEmpty()), true) { run("retryTurn") }
            val paths = pending.lines("rewindPaths")
            if (paths.isNotEmpty() && s.options?.obj("capabilities")?.yes("execute") == true) {
                MButton("仅恢复本轮写入的文件…", !s.busy) {
                    run("rewindFiles", "恢复这些文件，移除本轮新增的文件？外部命令不会撤销。\n" + paths.joinToString("\n"))
                }
            }
        }
        TextButton(close) { Text("取消") }
    }
}
