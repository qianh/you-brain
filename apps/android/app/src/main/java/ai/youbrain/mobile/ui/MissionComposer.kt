// Alma's AgentComposerCard, AgentComposerField, ComposerBarLayout (card mode)
// and LazyComposerBar. Copyright (c) 2025-2026 yetone, MIT.
// See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.ui.theme.IosTheme
import android.net.Uri
import android.app.Activity
import android.content.Intent
import android.speech.RecognizerIntent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.*
import androidx.compose.foundation.content.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.*
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.layoutId
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.*

private const val MODEL = "composerBar.flexible"
private const val EFFORT = "composerBar.yields"
private const val TRAILING = "composerBar.trailing"

@Composable
private fun AgentComposerCard(compact: Boolean, onTap: () -> Unit, content: @Composable () -> Unit) {
    val shape = RoundedCornerShape(22.dp)
    val c = IosTheme.colors
    Layout(content, Modifier.fillMaxWidth().padding(horizontal = if (compact) 8.dp else 16.dp, vertical = if (compact) 3.dp else 8.dp)
        .clip(shape).background(c.cardBg).border(0.75.dp, c.border, shape)
        .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null, onClick = onTap)
        .padding(if (compact) 4.dp else 8.dp)) { measurables, constraints ->
        val gap = 2.dp.roundToPx()
        val width = constraints.maxWidth
        val rest = measurables.drop(1)
        val trailing = rest.filter { it.layoutId == TRAILING }.map { it.measure(Constraints()) }
        var room = (width - trailing.sumOf { it.width + gap }).coerceAtLeast(0)
        val leads = rest.filter { it.layoutId != TRAILING }
        val tight = leads.sumOf { it.maxIntrinsicWidth(Constraints.Infinity) + gap } > room
        val leading = leads.map { m ->
            val ideal = m.maxIntrinsicWidth(Constraints.Infinity)
            val max = if (tight && m.layoutId == EFFORT) (ideal - 1).coerceAtLeast(0) else room
            m.measure(Constraints(maxWidth = minOf(max, room))).also { room = (room - it.width - gap).coerceAtLeast(0) }
        }
        val row = (trailing + leading).maxOf { it.height }
        if (compact) {
            val field = measurables.first().measure(Constraints(minWidth = room, maxWidth = room, maxHeight = constraints.maxHeight))
            val height = maxOf(field.height, row).coerceIn(constraints.minHeight, constraints.maxHeight)
            return@Layout layout(width, height) {
                var x = 0
                for (item in leading) {
                    item.place(x, (height - item.height) / 2)
                    x += item.width + gap
                }
                field.place(x, (height - field.height) / 2)
                x = width
                for (item in trailing.reversed()) {
                    x -= item.width
                    item.place(x, (height - item.height) / 2)
                    x -= gap
                }
            }
        }
        val field = measurables.first().measure(Constraints(minWidth = width, maxWidth = width,
            maxHeight = (constraints.maxHeight - row - gap).coerceAtLeast(0)))
        val height = (field.height + gap + row).coerceIn(constraints.minHeight, constraints.maxHeight)
        layout(width, height) {
            field.place(0, 0)
            var left = 0
            for (b in leading) {
                b.place(left, height - b.height)
                left += b.width + gap
            }
            var x = width
            for (b in trailing.reversed()) {
                x -= b.width
                b.place(x, height - b.height)
                x -= gap
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun AgentComposerField(s: MissionSession, placeholder: String, compact: Boolean, submit: () -> Unit) {
    val context = LocalContext.current
    val c = IosTheme.colors
    val manager = LocalFocusManager.current
    val focus = remember { FocusRequester() }
    val input = s.input
    val state = remember(input) { TextFieldState(input.text) }
    val receiver = remember(context, s, input) {
        ReceiveContentListener { content ->
            if (!content.hasMediaType(MediaType.Image)) return@ReceiveContentListener content
            val images = mutableListOf<Uri>()
            val rest = content.consume { item ->
                val uri = item.uri ?: return@consume false
                images.add(uri)
                true
            }
            if (images.isEmpty()) return@ReceiveContentListener rest
            if (s.input === input) s.attach(context, images)
            null
        }
    }
    LaunchedEffect(input.text) {
        if (state.text.toString() != input.text) state.setTextAndPlaceCursorAtEnd(input.text)
    }
    LaunchedEffect(state) {
        snapshotFlow { state.text.toString() }.collect {
            if (s.input === input && !s.busy && it != input.text) s.edit(it)
        }
    }
    LaunchedEffect(s.focus) {
        if (s.focus > 0) focus.requestFocus()
    }
    val style = TextStyle(color = c.label, fontSize = 17.sp, lineHeight = 21.sp)
    BasicTextField(state, enabled = !s.busy,
        modifier = Modifier.padding(start = 12.dp, end = 4.dp, top = 7.dp, bottom = 7.dp).fillMaxWidth()
            .focusRequester(focus).contentReceiver(receiver).onPreviewKeyEvent { event ->
                if (event.key == Key.Escape && event.type == KeyEventType.KeyDown) {
                    manager.clearFocus()
                    return@onPreviewKeyEvent true
                }
                val native = event.nativeKeyEvent
                if ((event.key != Key.Enter && event.key != Key.NumPadEnter) || event.isShiftPressed ||
                    native.device?.isVirtual != false || native.flags and android.view.KeyEvent.FLAG_SOFT_KEYBOARD != 0)
                    return@onPreviewKeyEvent false
                if (event.type == KeyEventType.KeyDown && native.repeatCount == 0) submit()
                true
            },
        textStyle = style, cursorBrush = SolidColor(c.accent),
        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false),
        lineLimits = TextFieldLineLimits.MultiLine(minHeightInLines = 1, maxHeightInLines = if (compact) 1 else 8),
        decorator = { inner ->
            Box {
                if (state.text.isEmpty()) Text(placeholder, color = c.secondaryLabel, style = style, maxLines = 1, overflow = TextOverflow.Ellipsis)
                inner()
            }
        })
}

@Composable
private fun EffortPicker(current: Obj, enabled: Boolean, pick: (Obj) -> Unit) {
    val levels = mapOf("" to "自动", "low" to "低", "medium" to "中", "high" to "高")
    var open by remember { mutableStateOf(false) }
    val c = IosTheme.colors
    Box(Modifier.layoutId(EFFORT)) {
        Row(Modifier.defaultMinSize(32.dp, 32.dp).clickable(enabled) { open = true }.padding(horizontal = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(MissionIcons.Brain, "推理强度", Modifier.size(14.dp), tint = c.text2)
            Text(levels[current.str("effort")].orEmpty(), color = c.text2, fontSize = 13.sp, maxLines = 1)
        }
        DropdownMenu(open, { open = false }) {
            levels.entries.reversed().forEach { (level, label) ->
                DropdownMenuItem(text = { Text(label) }, onClick = {
                    open = false
                    pick(buildJsonObject {
                        put("model", current.str("model"))
                        put("profile", current.str("profile"))
                        if (level.isNotEmpty()) put("effort", level)
                    })
                })
            }
        }
    }
}

@Composable
private fun ComposerSuggestions(s: MissionSession, task: Obj?, run: (String) -> Unit) {
    val input = s.input
    val text = input.text
    val slash = missionSlashQuery(text)
    val skill = if (task == null) missionMentionQuery(text, '$') else null
    val path = missionMentionQuery(text, '@')
    val query = slash ?: skill?.first ?: path?.first ?: return
    val project = if (path == null) null else s.workspaceProject()?.str("id")
    var entries by remember(project, query) { mutableStateOf(emptyList<String>()) }
    LaunchedEffect(project, query) {
        if (project == null || query.length > 256) return@LaunchedEffect
        delay(240)
        try {
            entries = workspaceEntries(s.workspaceLookup(project, query = query)).take(12)
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            // The local staged file suggestions remain available offline.
        }
    }
    val rows = when {
        slash != null -> buildList {
            add("model" to "选择模型")
            s.tabs().forEach { (key, label) -> add(key to label) }
            if (s.treeProject() != null) add("worktree" to "工作树")
            if (task == null) {
                add("plan" to "先规划，再执行")
                add("goal" to "设置持续目标")
                add("tools" to "工具、技能和授权")
                add("skills" to "选择技能")
            } else {
                add("find" to "在对话中查找")
                if (task.str("status") == "passed") add("rewind" to "回退到这里")
                add("new" to "新建对话")
                if (s.options?.obj("capabilities")?.yes("organize") == true) add("rename" to "重命名")
            }
        }
        skill != null -> s.options?.rows("skills").orEmpty().filter { it.str("projectId") == s.draft.project }
            .map { it.str("name") to it.str("description") }
        else -> (task?.rows("files").orEmpty().map { it.str("path") to "暂存文件" } +
            entries.map { it to if (it.endsWith('/')) "文件夹" else "项目文件" }).distinctBy { it.first }
    }.filter { it.first.contains(query, true) }.sortedByDescending { it.first.startsWith(query, true) }
    if (rows.isEmpty()) return
    val c = IosTheme.colors
    Column(Modifier.padding(horizontal = 16.dp).clip(RoundedCornerShape(16.dp)).background(c.cardBg)
        .heightIn(max = 158.dp).verticalScroll(rememberScrollState())) {
        rows.forEach { (name, label) ->
            Row(Modifier.fillMaxWidth().clickable(!s.busy) {
                when {
                    slash != null -> { s.edit(""); run(name) }
                    skill != null -> {
                        val id = s.options?.rows("skills")?.find { it.str("name") == name && it.str("projectId") == s.draft.project }?.str("id")
                        if (id != null && id !in s.draft.skills && s.draft.skills.size >= 3) s.error = "最多选择三项技能"
                        else {
                            if (id != null) s.draft = s.draft.copy(skills = (s.draft.skills + id).distinct())
                            s.edit(text.take(skill.second) + "$" + name + " ")
                        }
                    }
                    path != null -> s.edit(missionMentioning(name, text.take(path.second)))
                }
            }.padding(12.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Text((if (slash != null) "/" else if (skill != null) "$" else "@") + name,
                    Modifier.weight(1f), color = c.label, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(label, Modifier.weight(1f), color = c.secondaryLabel, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

@Composable
internal fun MissionComposer(s: MissionSession, task: Obj? = null) {
    val c = IosTheme.colors
    val options = s.options ?: return
    val action = if (task == null) "start" else missionSendAction(task, options) ?: return
    val input = s.input
    val draft = s.draft
    val model = if (task == null) draft.choice else input.choice ?: task.obj("request")["choice"] as? Obj
    val selected = model ?: (task ?: options).deviceChoice()
    val profile = options.rows("providers").firstOrNull { it.str("id") == selected.str("profile") }
    val enabled = !s.busy && s.connection.isBlank()
    val validProject = draft.project.isBlank() || options.rows("projects").any { it.str("id") == draft.project }
    val validModel = task != null && input.choice == null || options.canUseChoice(model)
    val canSend = enabled && (s.treeProject() == null || s.tree?.project == draft.project) && input.ready && input.hasMessage && validModel && (task != null || validProject) &&
        (action != "resume" || task != null && !missionExhausted(task))
    // The installed Android speech service owns microphone permission. Recognized
    // words only edit this pane's draft. Never submit or approve automatically.
    val dictation = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode == Activity.RESULT_OK && !s.busy && s.input === input && s.options != null) {
            val words = result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull().orEmpty()
            if (words.isNotBlank()) {
                s.edit(listOf(input.text.trimEnd(), words.trim()).filter(String::isNotEmpty).joinToString(" "))
                s.focus++
            }
        }
    }
    fun dictate() {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
        runCatching { dictation.launch(intent) }.onFailure { s.error = "系统没有可用的语音输入服务，请使用输入法听写" }
    }
    val provider = profile?.str("name")?.takeIf { it.isNotBlank() } ?: options.str("provider")
    val placeholder = when (action) {
        "steer" -> "补充指令，下一个步骤生效"
        "resume" -> if (task?.str("waiting") == "question") "回答问题…" else "补充要求并继续…"
        else -> "给 ${provider.ifBlank { "U-Brain" }} 发消息"
    }
    val pick: (Obj) -> Unit = { choice ->
        when {
            task == null -> s.draft = s.draft.copy(choice = choice, fallback = "")
            action == "followup" -> input.choice = choice
            else -> s.act(task, "switchModel", args = buildJsonObject { put("choice", choice) })
        }
    }
    var more by remember { mutableStateOf(false) }
    var scheduling by remember { mutableStateOf(false) }
    val canSchedule = action == "followup" && options.obj("capabilities").yes("schedule")
    if (scheduling && canSchedule && task != null) ScheduledSendSheet(s, task) { scheduling = false }
    var request by remember { mutableIntStateOf(0) }
    val command: (String) -> Unit = { name ->
        when (name) {
            "model" -> request++
            "worktree" -> s.showTab("tree")
            "rewind" -> s.showTab("rewind")
            in s.tabs() -> s.showTab(name)
            "plan" -> { s.draft = s.draft.copy(stagedPlan = true); s.settings = true }
            "find" -> s.find = true
            "rename" -> s.rename = task
            "new" -> s.navigate("new")
            else -> { s.section = name; s.settings = true }
        }
    }
    val submit = {
        if (canSend) {
            val name = missionSlashQuery(input.text)
            val commands = if (task == null) setOf("model", "plan", "goal", "tools", "skills")
                else setOf("model", "find", "new", "rename")
            if (name != null && (name in commands || name in s.tabs() || name == "worktree" && s.treeProject() != null ||
                    name == "rewind" && task?.str("status") == "passed") && input.files.isEmpty() &&
                (name != "rename" || options.obj("capabilities").yes("organize"))) {
                s.edit("")
                command(name)
            } else s.submit(task)
        }
    }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val compact = maxHeight < 236.dp
        val reserve = if (compact) 56.dp else 122.dp
        val preview = if (input.files.isEmpty()) 0.dp else if (compact) 52.dp else 78.dp
        val hintRoom = (maxHeight - reserve - preview).coerceAtLeast(0.dp)
        Column(Modifier.fillMaxWidth()) {
            if (hintRoom > 24.dp) Column(Modifier.heightIn(max = hintRoom).verticalScroll(rememberScrollState())) {
                if (!validModel || task == null && !validProject) {
                    Text(if (!validModel) "请选择可用模型，或在电脑上添加服务商" else "请重新选择工作区",
                        Modifier.padding(horizontal = 16.dp), fontSize = 13.sp, color = c.warnText)
                }
                if (!compact && task == null && draft.project.isNotEmpty() && !options.obj("capabilities").yes("execute")) {
                    Text("只能暂存文件 · 在电脑的手机授权中开启命令与派活审批", Modifier.padding(horizontal = 16.dp),
                        fontSize = 12.sp, color = c.secondaryLabel)
                }
                ComposerSuggestions(s, task, command)
            }
            Box(Modifier.heightIn(max = (this@BoxWithConstraints.maxHeight - reserve).coerceAtLeast(0.dp))) {
                MissionAttachmentStrip(s, compact)
            }
            AgentComposerCard(compact, { s.focus++ }) {
                AgentComposerField(s, placeholder, compact, submit)
                MissionAttachButton(s)
                Box {
                    Box(Modifier.size(32.dp).clip(CircleShape).clickable(enabled) { more = true }, contentAlignment = Alignment.Center) {
                        Icon(MissionIcons.Ellipsis, "更多工具", Modifier.size(18.dp), tint = c.text2)
                    }
                    DropdownMenu(more, { more = false }) {
                        if (task == null) {
                            DropdownMenuItem(text = { Text("工具、技能和授权") }, onClick = { more = false; s.settings = true })
                            if (options.obj("capabilities").yes("agent")) DropdownMenuItem(text = {
                                Text(if (draft.planSelected) "切换到直接执行" else "分阶段验收")
                            }, onClick = { more = false; s.draft = s.draft.copy(stagedPlan = !draft.planSelected) })
                        } else {
                            DropdownMenuItem(text = { Text("在对话中查找") }, onClick = { more = false; s.find = true })
                            DropdownMenuItem(text = { Text("新建对话") }, onClick = { more = false; s.navigate("new") })
                        }
                        if (canSchedule) DropdownMenuItem(text = { Text("定时发送…") },
                            leadingIcon = { Icon(MissionIcons.Clock, null, Modifier.size(16.dp)) },
                            enabled = canSend, onClick = { more = false; scheduling = true })
                        DropdownMenuItem(text = { Text("语音输入") }, leadingIcon = { Icon(MissionIcons.MicFill, null, Modifier.size(16.dp)) },
                            onClick = { more = false; dictate() })
                        DropdownMenuItem(text = { Text("清空草稿") }, onClick = {
                            more = false
                            s.perform("清空当前草稿和未发送附件？") { input.clear(); s.edit("") }
                        })
                    }
                }
                if (!compact && profile?.str("provider") == "codex-cli") EffortPicker(selected, enabled, pick)
                MissionModelPicker(options, model, enabled, task, Modifier.layoutId(MODEL).then(if (compact) Modifier.width(32.dp) else Modifier), request, pick)
                val pause = action == "steer" && !input.hasMessage
                val mic = task != null && !pause && !s.busy && !input.hasMessage
                Box(Modifier.layoutId(TRAILING).size(38.dp).clip(CircleShape)
                    .background(c.accent.copy(alpha = if (canSend || pause || mic || s.busy) 1f else 0.35f))
                    .clickable(canSend || (pause || mic) && enabled) {
                        when {
                            pause -> s.act(checkNotNull(task), "pause")
                            mic -> dictate()
                            else -> submit()
                        }
                    }
                    .semantics { contentDescription = if (pause) "暂停" else if (mic) "语音输入" else "发送" }, contentAlignment = Alignment.Center) {
                    val fg = MaterialTheme.colorScheme.onPrimary
                    when {
                        s.busy -> CircularProgressIndicator(Modifier.size(17.dp), color = fg, strokeWidth = 2.dp)
                        mic -> Icon(MissionIcons.MicFill, null, Modifier.size(18.dp), tint = fg)
                        pause -> Spacer(Modifier.size(13.dp).background(fg, RoundedCornerShape(3.dp)))
                        else -> Icon(MissionIcons.ArrowUpBold, null, Modifier.size(17.dp), tint = fg)
                    }
                }
            }
        }
    }
}
