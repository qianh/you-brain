// Port of Alma WorktreeSheet, AgentDockSheet, AgentPR and AgentDockModel (MIT).
// Copyright (c) 2025–2026 yetone. See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.net.UBrainRepository
import ai.youbrain.mobile.ui.components.FullWindowDialog
import ai.youbrain.mobile.net.UpstreamWs
import ai.youbrain.mobile.net.UpstreamWsListener
import kotlinx.coroutines.channels.Channel
import androidx.compose.foundation.interaction.MutableInteractionSource
import ai.youbrain.mobile.ui.components.IosSwitch
import ai.youbrain.mobile.ui.theme.IosTheme
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.serialization.json.*

internal data class TreeChoice(val project: String, val enabled: Boolean, val base: String) {
    fun applyTo(original: Obj): Obj {
        require(original.str("projectId") == project)
        return if (!enabled) original else Obj(original + ("worktree" to buildJsonObject { put("base", base) }))
    }
}

internal fun MissionSession.treeProject(): String? {
    val caps = options?.obj("capabilities") ?: return null
    if (route != "new" || !caps.yes("dock") || !caps.yes("interactive")) return null
    return workspaceProject()?.str("id")
}

internal fun MissionSession.tabs(): Map<String, String> = buildMap {
    if (pair || connection.isNotEmpty() || route != "new" && task == null) return@buildMap
    val caps = options?.obj("capabilities") ?: return@buildMap
    val project = workspaceProject()
    if (project != null) put("files", "文件")
    if (task != null) put("changes", "更改")
    if (project != null && caps.yes("dock")) {
        put("git", "Git")
        if (caps.yes("interactive") && caps.yes("terminal")) put("terminal", "终端")
    }
    if (task != null) put("outputs", "输出")
    if (caps.yes("dock") && caps.yes("interactive") && caps.yes("browser")) put("browser", "浏览器")
}

private suspend fun MissionSession.panel(action: String, extras: JsonObjectBuilder.() -> Unit = {}): Obj {
    val id = route
    val project = workspaceProject()?.str("id")
    val result = try {
        call("dock", buildJsonObject {
            put("action", action)
            if (project != null) put("projectId", project)
            if (MissionLink.validId(id)) put("missionId", id)
            extras()
        })
    } catch (t: MissionFailure) {
        if (id == route && workspaceProject()?.str("id") == project) {
            handleDenied(t)
            if (t.code == "FORBIDDEN") {
                dock = ""
                error = "当前手机无权执行此操作，请检查电脑的手机授权"
                refreshAll()
            }
        }
        throw t
    }
    if (route != id || project != workspaceProject()?.str("id")) throw CancellationException()
    return result
}

internal fun MissionSession.showTab(tab: String) {
    filesOpen = tab == "files"
    dock = if (filesOpen) "" else tab
}

@Composable
internal fun MissionDockMenu(s: MissionSession, close: () -> Unit) {
    if (s.treeProject() != null) DropdownMenuItem(text = { Text("工作树…") },
        onClick = { close(); s.showTab("tree") })
    s.tabs().forEach { (tab, title) ->
        if (tab != "files") DropdownMenuItem(text = { Text(title) }, onClick = { close(); s.showTab(tab) })
    }
}

@Composable
internal fun MissionBranchBadge(s: MissionSession) {
    val c = IosTheme.colors
    val pr = s.pull
    val tree = s.tree?.takeIf { it.enabled && it.project == s.treeProject() }
    val branch = s.task?.obj("worktree")?.str("branch").orEmpty()
    val label = when {
        pr != null -> "#" + pr.num("number")
        tree != null -> tree.base.ifBlank { "工作树" }
        branch.isNotBlank() -> branch
        else -> return
    }
    val color = when {
        pr?.str("state") == "MERGED" -> Color(0xff9964da)
        pr?.str("status") == "failure" || pr?.str("state") == "CLOSED" -> c.warnText
        pr?.str("status") == "success" -> Color(0xff238963)
        else -> c.secondaryLabel
    }
    Text(label, Modifier.widthIn(max = 92.dp).clickable(enabled = !s.busy) {
        s.showTab(if (tree == null) "git" else "tree")
    }.padding(vertical = 12.dp), fontSize = 13.sp, color = color, overflow = TextOverflow.Ellipsis, maxLines = 1)
}

@Composable
internal fun MissionDockHost(s: MissionSession, id: String, device: String, repository: UBrainRepository, online: Boolean) {
    val project = s.workspaceProject()
    val projectId = project?.str("id")
    val tree = s.treeProject()
    val tabs = s.tabs()
    LaunchedEffect(s.route, tree, online, s.refresh) {
        if (!online || tree == null) { s.tree = null; return@LaunchedEffect }
        s.tree = null
        try {
            val setting = s.panel("settings").obj("worktree")
            check("enabled" in setting)
            s.tree = TreeChoice(tree, setting.yes("enabled"), setting.str("base"))
        } catch (t: CancellationException) { throw t }
        catch (_: Exception) {
            if (s.tree == null) s.error = "工作树设置未载入，请刷新或在工作树中确认基础分支"
        }
    }
    LaunchedEffect(s.route, projectId, online, "git" in tabs) {
        s.pull = null
        if (online && project != null && s.task != null && "git" in tabs) {
            while (isActive) {
                try { s.pull = s.panel("pr")["pr"] as? Obj }
                catch (e: CancellationException) { throw e }
                catch (_: Exception) { s.pull = null }
                delay(90000)
            }
        }
    }
    val close = { s.showTab("") }
    key(s.route, projectId, s.dock) {
        when {
            s.dock.isEmpty() -> Unit
            !online -> LaunchedEffect(Unit) { close() }
            s.dock == "rewind" && s.task != null -> {
                var selected by remember { mutableStateOf("") }
                val task = s.task!!
                if (selected.isNotBlank()) MissionTurnSheet(s, selected, close)
                else ai.youbrain.mobile.ui.components.UBottomSheet("回退到哪条消息之前？", close) {
                    val previous = task.rows("history")
                    val ids = task.lines("previousTurns")
                    for (i in previous.size downTo 0) {
                        val origin = if (i == previous.size) s.route else ids.getOrNull(i).orEmpty()
                        val text = if (i == previous.size) task.obj("request").str("brief") else previous[i].str("user")
                        if (MissionLink.validId(origin)) Text(text.ifBlank { "附件" }, modifier = Modifier.fillMaxWidth()
                            .clickable { selected = origin }.padding(vertical = 14.dp), color = IosTheme.colors.label,
                            fontSize = 16.sp, maxLines = 3, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            s.dock == "tree" && tree != null && project != null ->
                TreeSheet(s, project.str("name"), s.tree ?: TreeChoice(tree, false, ""), close)
            s.dock in tabs -> FullWindowDialog(close) {
                val c = IosTheme.colors
                Column(Modifier.fillMaxSize().background(c.groupedBg).systemBarsPadding().imePadding()) {
                    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 5.dp), verticalAlignment = Alignment.CenterVertically) {
                        Row(Modifier.weight(1f).horizontalScroll(rememberScrollState())) {
                            tabs.forEach { (tab, label) ->
                                Text(label, Modifier.clickable { s.showTab(tab) }.padding(horizontal = 10.dp, vertical = 12.dp),
                                    fontSize = 15.sp, fontWeight = if (s.dock == tab) FontWeight.SemiBold else FontWeight.Normal,
                                    color = if (s.dock == tab) c.label else c.secondaryLabel)
                            }
                        }
                        TextButton(close) { Text("完成", fontWeight = FontWeight.SemiBold, fontSize = 16.sp) }
                    }
                    when (s.dock) {
                        "git" -> RepoView(s, close)
                        "terminal" -> TerminalView(s, id, device, repository)
                        "browser" -> BrowserView(s)
                        "changes", "outputs" -> OutputView(s)
                    }
                }
            }
            else -> LaunchedEffect(Unit) { close() }
        }
    }
}

@Composable
private fun TreeSheet(s: MissionSession, name: String, initial: TreeChoice, close: () -> Unit) {
    val c = IosTheme.colors
    val keyboard = androidx.compose.ui.platform.LocalSoftwareKeyboardController.current
    var on by remember { mutableStateOf(initial.enabled) }
    var base by remember { mutableStateOf(initial.base) }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    fun save() {
        saving = true
        scope.launch {
            try {
                val result = s.panel("settings") { put("enabled", on); put("base", base.trim()) }.obj("worktree")
                s.tree = TreeChoice(initial.project, result.yes("enabled"), result.str("base"))
                close()
            } catch (t: CancellationException) { throw t }
            catch (t: Exception) { error = t.message ?: "保存失败" }
            finally { saving = false }
        }
    }
    FullWindowDialog({ if (!saving) close() }) {
        Box(Modifier.fillMaxSize().background(c.scrim).statusBarsPadding()
            .clickable(remember { MutableInteractionSource() }, null, !saving) { close() }, contentAlignment = Alignment.BottomCenter) {
        Column(Modifier.fillMaxWidth().fillMaxHeight(.55f).background(c.groupedBg, RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
            .clickable(remember { MutableInteractionSource() }, null) { }.navigationBarsPadding().imePadding()
            .verticalScroll(rememberScrollState()).padding(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(bottom = 12.dp)) {
            TextButton(close, enabled = !saving) { Text("取消", fontSize = 17.sp) }
            Text(name, Modifier.weight(1f), color = c.label, maxLines = 1, overflow = TextOverflow.Ellipsis,
                fontSize = 17.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
            TextButton(::save, enabled = !saving && (s.tree == null || initial.enabled != on || initial.base != base.trim())) {
                Text(if (saving) "保存中…" else "保存", fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
            }
        }
        Column(Modifier.fillMaxWidth().background(c.elevatedBg, RoundedCornerShape(16.dp)).padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("新会话使用独立工作树", Modifier.weight(1f), color = c.label, fontSize = 17.sp)
                IosSwitch(on, { if (!saving) on = it })
            }
            HorizontalDivider(Modifier.padding(vertical = 14.dp), color = c.border)
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("基础分支", color = c.label, fontSize = 17.sp)
                val style = TextStyle(color = c.label, fontSize = 16.sp, fontFamily = FontFamily.Monospace, textAlign = TextAlign.End)
                BasicTextField(base, { base = it.take(200) }, Modifier.weight(1f).padding(start = 12.dp),
                    enabled = !saving, singleLine = true, textStyle = style,
                    keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(autoCorrectEnabled = false, imeAction = androidx.compose.ui.text.input.ImeAction.Done),
                    keyboardActions = androidx.compose.foundation.text.KeyboardActions(onDone = { keyboard?.hide() }),
                    cursorBrush = SolidColor(c.accentSolid),
                    decorationBox = { field -> Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                        if (base.isEmpty()) Text("默认分支", style = style, color = c.secondaryLabel)
                        field()
                    } })
            }
        }
        if (error.isNotEmpty()) Text(error, color = c.warnText)
        }
        }
    }
}

@Composable
private fun OutputView(s: MissionSession) {
    val task = s.task ?: return
    val changes = s.dock == "changes"
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
        val files = task.rows("files")
        if (!changes && task.str("answer").isNotBlank()) MCard("回答") { MCode(task.str("answer")) }
        if (files.isEmpty()) MHint(if (changes) "本次会话还没有文件更改" else "暂无输出文件")
        files.forEachIndexed { index, file ->
            MFold(file.str("path")) {
                key(task.num("version")) { FileContent(s, task.str("id") + "/file/" + index, null) }
            }
        }
    }
}

@Composable
private fun RepoView(s: MissionSession, close: () -> Unit) {
    val c = IosTheme.colors
    val scope = rememberCoroutineScope()
    val links = LocalUriHandler.current
    var revision by remember { mutableIntStateOf(0) }
    var repo by remember { mutableStateOf<Obj?>(null) }
    var error by remember { mutableStateOf("") }
    var merge by remember { mutableStateOf<Obj?>(null) }
    var confirmAction by remember { mutableStateOf<Pair<String, () -> Unit>?>(null) }
    var subject by remember { mutableStateOf("") }
    val execute = s.options?.obj("capabilities")?.yes("interactive") == true
    var busy by remember { mutableStateOf(false) }
    var diff by remember { mutableStateOf<Pair<String, String>?>(null) }
    fun request(block: suspend () -> Unit) {
        if (busy) return
        busy = true
        error = ""
        scope.launch {
            try { block() }
            catch (t: CancellationException) { throw t }
            catch (e: Exception) { error = e.message ?: "无法访问仓库" }
            finally { busy = false }
        }
    }
    fun operate(op: String, path: String? = null, message: String? = null, sha: String? = null, ask: String = "") {
        val version = repo?.str("revision")
        val apply = {
            request {
                val result = s.panel("gitAction") {
                    put("operation", op)
                    if (version != null) put("revision", version)
                    if (message != null) put("message", message)
                    if (path != null) put("path", path)
                    if (sha != null) put("sha", sha)
                }
                when (op) {
                    "suggest" -> subject = result.str("text")
                    "show" -> diff = sha.orEmpty() to result.str("text")
                    else -> {
                        if (op == "commit") subject = ""
                        diff = null
                        revision++
                    }
                }
            }
        }
        if (ask.isNotEmpty()) confirmAction = ask to apply else apply()
    }
    LaunchedEffect(revision) {
        request {
            val git = s.panel("git").obj("git")
            repo = git
            s.pull = if (git.yes("github")) s.panel("pr")["pr"] as? Obj else null
        }
    }
    val canEdit = s.task == null || missionSendAction(s.task ?: blankObject, s.options ?: blankObject) != null
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            val git = repo
            Text(git?.str("branch")?.ifBlank { git.str("head").take(10) } ?: "Git", Modifier.weight(1f),
                color = c.label, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (git != null && git.str("against").isNotBlank()) MHint("↑" + git.num("ahead") + " ↓" + git.num("behind"))
            TextButton({ diff = null; revision++ }, enabled = !busy) { Text(if (busy) "读取中…" else "刷新") }
        }
        if (!execute) MHint("当前只能查看。如需终端、Git 写入、工作树和浏览器，在电脑的手机授权中开启终端与 Git 操作。")
        MHint(s.task?.str("checkoutWarning").orEmpty())
        if (error.isNotBlank()) Text(error, color = c.warnText)
        if (execute && !busy && repo == null && error.isNotBlank())
            MButton("初始化仓库") { operate("init", ask = "在当前项目初始化 Git 仓库？") }
        s.pull?.let { pr ->
            MCard("#" + pr.num("number") + " " + pr.str("title")) {
                MHint(pr.str("branch") + " → " + pr.str("base") + " · " + pr.str("state"))
                pr.rows("checks").forEach { MHint(it.str("name") + "  " + it.str("status")) }
                MButton("在 GitHub 中查看") {
                    val url = pr.str("url")
                    if (url.startsWith("https://github.com/")) runCatching { links.openUri(url) }.onFailure { error = "无法打开链接" }
                }
                if (canEdit && pr.str("status") == "failure") MButton("修复失败的检查") {
                    s.quote("请检查并修复 " + pr.str("url") + " 中失败的检查，完成后重新验证。")
                    close()
                }
                if (pr.yes("mergeable") && s.options?.obj("capabilities")?.yes("interactive") == true)
                    MButton("合并拉取请求…", !busy) { merge = pr }
            }
        }
        diff?.let { (path, text) ->
            MCard(path) {
                MCode(text)
                if (canEdit) MButton("引用变更") { s.quote(path + "\n" + text.take(1800)); close() }
                TextButton({ diff = null }) { Text("收起") }
            }
        }
        repo?.let { git ->
            val files = git.rows("files")
            if (execute && git.str("remote").isNotEmpty()) {
                Row(Modifier.horizontalScroll(rememberScrollState())) {
                    for ((op, label) in listOf("pull" to "拉取", "push" to "推送", "fetch" to "获取")) {
                        TextButton({
                            operate(op, ask = label + " · " + git.str("branch") + " · " +
                                git.str("upstream").ifBlank { git.str("remote") } + "？\n" + git.str("head"))
                        }, enabled = !busy) { Text(label) }
                    }
                }
            }
            val staged = files.filter { it.str("code").firstOrNull() !in listOf(' ', '?', null) }
            val unstaged = files.filter { it.str("code").getOrNull(1)?.isWhitespace() == false }
            if (execute && (staged.isNotEmpty() || subject.isNotEmpty())) MCard("提交") {
                OutlinedTextField(subject, { subject = it.take(4096) }, Modifier.fillMaxWidth(),
                    enabled = !busy, placeholder = { Text("提交说明") })
                Row {
                    TextButton({ operate("suggest", ask = "将暂存的差异交给当前模型生成提交说明？") }, enabled = !busy) { Text("生成提交说明") }
                    TextButton({ operate("commit", message = subject, ask = "提交暂存的更改到 " + git.str("branch") + "？\n" + subject) },
                        enabled = !busy && subject.isNotBlank()) { Text("提交") }
                }
            }
            if (files.isEmpty()) MHint("工作区干净")
            listOf(staged, unstaged).forEachIndexed { i, group ->
                if (group.isNotEmpty()) MCard((if (i == 0) "已暂存" else "更改") + " · " + group.size + if (git.yes("truncated")) "+" else "") {
                    val op = if (i == 0) "unstage" else "stage"
                    val label = if (i == 0) "取消暂存" else "暂存"
                    if (execute) TextButton({ operate(op) }, enabled = !busy && !git.yes("truncated")) { Text("全部" + label) }
                    group.forEach { file ->
                        val path = file.str("path")
                        val code = file.str("code").getOrNull(i)
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text("$code  $path", Modifier.weight(1f).clickable(enabled = !busy) {
                                request {
                                    val result = s.panel("diff") { put("path", path); put("staged", i == 0) }
                                    diff = path to (result.str("text") + if (result.yes("truncated")) "\n…" else "")
                                }
                            }.padding(vertical = 12.dp), color = c.label, fontSize = 14.sp)
                            if (execute && i == 1) TextButton({ operate("discard", path, ask = "放弃此文件未暂存的改动？\n" + path) },
                                enabled = !busy) { Text("放弃", color = c.warnText) }
                            if (execute) TextButton({ operate(op, path) }, enabled = !busy) { Text(label) }
                        }
                    }
                }
            }
            MFold("提交记录") {
                git.lines("commits").forEach { line ->
                    Text(line, Modifier.fillMaxWidth().clickable(enabled = !busy && execute) {
                        operate("show", sha = line.substringBefore(' '))
                    }.padding(vertical = 8.dp), color = c.label, fontSize = 14.sp)
                }
            }
            MFold("分支") { git.lines("branches").forEach { MHint(it) } }
        }
    }
    confirmAction?.let { (text, apply) ->
        AlertDialog(onDismissRequest = { confirmAction = null }, title = { Text("确认 Git 操作") },
            text = { Text(text) }, dismissButton = { TextButton({ confirmAction = null }) { Text("取消") } },
            confirmButton = { TextButton({ confirmAction = null; apply() }) { Text("确认") } })
    }
    merge?.let { pr ->
        AlertDialog(onDismissRequest = { merge = null }, title = { Text("确认合并 PR #" + pr.num("number") + "？") },
            text = { Text(pr.str("title") + "\n" + pr.str("branch") + " → " + pr.str("base") + "\n" + pr.str("sha")) },
            dismissButton = { TextButton({ merge = null }) { Text("取消") } },
            confirmButton = { TextButton({
                merge = null
                request {
                    s.panel("merge") {
                        put("number", pr.num("number"))
                        for (name in listOf("base", "sha", "url", "branch")) put(name, pr.str(name))
                    }
                    s.pull = null
                    revision++
                }
            }) { Text("合并") } })
    }
}

@Composable
private fun TerminalView(s: MissionSession, id: String, device: String, repository: UBrainRepository) {
    var terminals by remember { mutableStateOf<List<Obj>>(emptyList()) }
    var current by remember { mutableStateOf<Obj?>(null) }
    var error by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var create by remember { mutableStateOf(false) }
    var menu by remember { mutableStateOf<Obj?>(null) }
    var name by remember { mutableStateOf("") }
    var closing by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    fun request(action: String = "list", pane: Obj? = null, harness: String? = null) {
        if (busy) return
        busy = true
        error = ""
        scope.launch {
            try {
                val r = s.panel("terminal") {
                    put("terminal", action)
                    if (harness != null) put("harness", harness)
                    if (pane != null) put("pane", pane.num("pane"))
                    if (action == "rename") put("name", name.trim())
                }
                val list = if (action == "list") r else s.panel("terminal") { put("terminal", "list") }
                terminals = list.rows("terminals")
                if (action == "create") current = terminals.find { it.num("pane") == r.num("pane") } ?: r
            } catch (t: CancellationException) { throw t }
            catch (e: Exception) { error = e.message ?: "无法连接终端" }
            finally { busy = false }
        }
    }
    LaunchedEffect(Unit) { request() }
    val live = current
    if (live != null) {
        TerminalLiveScreen(ActiveTerminalTarget(id, live.num("pane"), live.str("title").ifBlank { "Shell" }),
            device, repository = repository, onClose = { current = null; request() },
            taskSocket = if (live.yes("native")) { listener -> taskTerminalSocket(scope, s, live.num("pane"), listener) } else null)
        return
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Box {
                TextButton({ create = true }, enabled = !busy) { Text("＋ 新建终端") }
                DropdownMenu(create, { create = false }) {
                    for (h in listOf("shell", "codex", "claude", "gemini", "opencode", "kimi", "grok"))
                        DropdownMenuItem(text = { Text(h) }, onClick = { create = false; request("create", harness = h) })
                }
            }
            TextButton({ request() }, enabled = !busy) { Text(if (busy) "载入中…" else "刷新") }
        }
        if (error.isNotBlank()) Text(error, color = IosTheme.colors.warnText)
        terminals.forEach { pane ->
            Row(Modifier.fillMaxWidth().clickable(enabled = !busy) { current = pane }, verticalAlignment = Alignment.CenterVertically) {
                Text(pane.str("title"), Modifier.weight(1f), color = IosTheme.colors.label)
                IconButton({ menu = pane; name = pane.str("title"); closing = false }, enabled = !busy) {
                    Icon(MissionIcons.Ellipsis, "管理终端", Modifier.size(20.dp))
                }
            }
        }
    }
    menu?.let { item ->
        AlertDialog(onDismissRequest = { menu = null }, title = { Text(if (closing) "确认结束终端及其中的进程？" else "终端名称") },
            text = { if (!closing) OutlinedTextField(name, { name = it.take(64) }, singleLine = true) else Text(item.str("title")) },
            dismissButton = { Row {
                if (!closing) TextButton({ closing = true }) { Text("结束终端…") }
                TextButton({ menu = null }) { Text("取消") }
            } },
            confirmButton = { TextButton({ menu = null; request(if (closing) "close" else "rename", item) },
                enabled = closing || name.isNotBlank()) { Text(if (closing) "结束" else "重命名") } })
    }
}


private class DockTab {
    val id = UUID.randomUUID().toString()
    var url by mutableStateOf("")
    var name by mutableStateOf("")
    var input by mutableStateOf("")
    var image by mutableStateOf<ImageBitmap?>(null)
    var error by mutableStateOf("")
    var busy by mutableStateOf(false)
}

@Composable
private fun BrowserView(s: MissionSession) {
    val tabs = remember { mutableStateListOf(DockTab()) }
    var tab by remember { mutableStateOf(tabs.first()) }
    val scope = rememberCoroutineScope()
    val c = IosTheme.colors
    val route = s.route
    val project = s.workspaceProject()?.str("id")
    fun close(target: DockTab) {
        s.scope.launch {
            try {
                s.call("dock", buildJsonObject {
                    put("action", "browser"); put("browser", "close"); put("tab", target.id)
                    if (MissionLink.validId(route)) put("missionId", route)
                    if (project != null) put("projectId", project)
                })
            } catch (e: CancellationException) { throw e } catch (_: Exception) { /* expires on host */ }
        }
    }
    DisposableEffect(Unit) { onDispose { tabs.forEach { close(it) } } }
    fun browse(action: String, value: String? = null, x: Double? = null, y: Double? = null) {
        val page = tab
        if (page.busy || action != "open" && page.image == null) return
        page.busy = true
        page.error = ""
        scope.launch {
            try {
                val response = s.panel("browser") {
                    put("browser", action); put("tab", page.id)
                    if (action == "open") {
                        val url = page.url.trim()
                        put("url", if ("://" in url) url else "https://" + url)
                    }
                    if (value != null) put("value", value)
                    if (x != null && y != null) { put("x", x); put("y", y) }
                }
                if (page !in tabs) { close(page); return@launch }
                page.image = withContext(Dispatchers.Default) {
                    val bytes = Base64.decode(response.str("image").substringAfter("base64,"), Base64.DEFAULT)
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap() ?: error("页面截图不可用")
                }
                page.url = response.str("url").ifBlank { page.url }
                page.name = response.str("title")
                if (action == "type") page.input = ""
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { page.error = e.message ?: "未能打开页面" }
            finally { page.busy = false }
        }
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Row(Modifier.weight(1f).horizontalScroll(rememberScrollState())) {
                tabs.forEach { item ->
                    Text(item.name.ifBlank { "新标签页" }, Modifier.widthIn(max = 170.dp).clickable { tab = item }.padding(10.dp),
                        color = if (tab == item) c.label else c.secondaryLabel, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            IconButton({ tab = DockTab().also { tabs.add(it) } }, enabled = tabs.size < 8) {
                Icon(MissionIcons.Plus, "新建标签页", Modifier.size(17.dp))
            }
            IconButton({
                close(tab)
                tabs.remove(tab)
                if (tabs.isEmpty()) tabs.add(DockTab())
                tab = tabs.last()
            }) { Icon(MissionIcons.X, "关闭标签页", Modifier.size(16.dp)) }
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(tab.url, { tab.url = it.take(2048) }, Modifier.weight(1f), enabled = !tab.busy,
                singleLine = true, placeholder = { Text("https://") })
            TextButton({ browse("open") }, enabled = !tab.busy && tab.url.isNotBlank()) { Text(if (tab.busy) "载入中" else "打开") }
        }
        if (tab.error.isNotBlank()) Text(tab.error, color = c.warnText)
        val bitmap = tab.image
        if (bitmap == null) MHint("在执行设备的独立浏览器中打开公开 HTTPS 网页。")
        else {
            Row(Modifier.horizontalScroll(rememberScrollState())) {
                TextButton({ browse("back") }, enabled = !tab.busy) { Text("后退") }
                TextButton({ browse("forward") }, enabled = !tab.busy) { Text("前进") }
                TextButton({ browse("reload") }, enabled = !tab.busy) { Text("刷新") }
                TextButton({ browse("scroll", "-605") }, enabled = !tab.busy) { Text("上翻") }
                TextButton({ browse("scroll", "605") }, enabled = !tab.busy) { Text("下翻") }
            }
            Image(bitmap, tab.name, Modifier.fillMaxWidth().aspectRatio(bitmap.width.toFloat() / bitmap.height)
                .pointerInput(bitmap) { detectTapGestures { pos ->
                    browse("tap", x = (pos.x.toDouble() / size.width).coerceIn(0.0, 1.0), y = (pos.y.toDouble() / size.height).coerceIn(0.0, 1.0))
                } })
            Row(verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(tab.input, { tab.input = it.take(2048) }, Modifier.weight(1f),
                    enabled = !tab.busy, singleLine = true, placeholder = { Text("点选网页输入框后输入") })
                TextButton({ browse("type", tab.input) }, enabled = !tab.busy && tab.input.isNotEmpty()) { Text("输入") }
                TextButton({ browse("press", "Enter") }, enabled = !tab.busy) { Text("回车") }
            }
        }
    }
}

// Reuse the native emulator's ready / replay / live protocol even on a host
// without tty7. Never retry an unacknowledged input chunk.
private fun taskTerminalSocket(scope: CoroutineScope, s: MissionSession, pane: Int, listener: UpstreamWsListener): UpstreamWs {
    val events = Channel<Any>(256)
    val job = scope.launch {
        var offset = 0L
        var first = true
        var idle = 50L
        try {
            while (isActive) {
                val event = if (first) events.receive() else withTimeoutOrNull(idle) { events.receive() }
                val result = s.panel("terminal") {
                    put("terminal", "stream"); put("pane", pane); put("offset", offset)
                    when (event) {
                        is Obj -> { put("cols", event.num("cols")); put("rows", event.num("rows")) }
                        is ByteArray -> put("bytes", Base64.encodeToString(event, Base64.NO_WRAP))
                    }
                }
                if (first) listener.onMessageText("""{"type":"ready"}""")
                val bytes = result.str("bytes")
                if (bytes.isNotEmpty()) listener.onMessageBinary(Base64.decode(bytes, Base64.DEFAULT))
                offset = result.str("offset").toLong()
                if (first) {
                    listener.onMessageText("""{"type":"replayEnd"}""")
                    listener.onMessageText("""{"type":"live"}""")
                    first = false
                }
                if (result.yes("exited")) {
                    listener.onMessageText("""{"type":"exit"}""")
                    break
                }
                idle = if (event == null && bytes.isEmpty()) (idle * 2).coerceAtMost(1200) else 50
            }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { listener.onError() }
        finally { events.close() }
    }
    listener.onOpen()
    return object : UpstreamWs {
        private fun offer(event: Any) {
            if (events.trySend(event).isFailure && job.isActive) {
                job.cancel()
                listener.onError()
            }
        }
        override fun sendText(text: String) {
            val message = Json.parseToJsonElement(text) as Obj
            if (message.str("type") in listOf("connect", "resize")) offer(message.obj("size"))
        }
        override fun sendBinary(bytes: ByteArray) {
            for (offset in bytes.indices step 32768) offer(bytes.copyOfRange(offset, minOf(bytes.size, offset + 32768)))
        }
        override fun close(code: Int, reason: String) { job.cancel() }
    }
}
