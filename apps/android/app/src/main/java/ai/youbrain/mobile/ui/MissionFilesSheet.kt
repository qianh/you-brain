// Adapted from Alma agents/AgentFilesSheet, AgentDockSheet and artifacts/WorkspaceSheet (MIT).
// Copyright (c) 2025-2026 yetone. See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.ui.components.FullWindowDialog

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.ui.markdown.MarkdownContent
import ai.youbrain.mobile.ui.theme.IosTheme
import androidx.compose.animation.Crossfade
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.geometry.Offset
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.*
import kotlinx.serialization.json.*

/** A missing project is an independent conversation, never the last project visited. */
internal fun MissionSession.workspaceProject(): Obj? {
    val options = options ?: return null
    if (pair || connection.isNotEmpty() || !options.obj("capabilities").yes("files")) return null
    val projectId = when {
        route == "new" -> draft.project
        MissionLink.validId(route) && task?.str("id") == route -> task?.obj("request")?.str("projectId")
        else -> null
    }
    if (projectId.isNullOrBlank()) return null
    return options.rows("projects").firstOrNull { it.str("id") == projectId }
}

private fun workspacePath(path: String) = path.length in 1..500 && path.none { it.isISOControl() || it == '\\' } &&
    path.split('/').none { it.isEmpty() || it == "." || it == ".." }

internal fun workspaceEntries(reply: Obj, folder: String = ""): List<String> =
    reply.lines("entries").filter {
        workspacePath(it.removeSuffix("/")) && (folder.isEmpty() || it.startsWith("$folder/"))
    }.distinct().sortedWith(compareBy({ !it.endsWith('/') }, { it.lowercase() }))

internal suspend fun MissionSession.workspaceLookup(
    projectId: String, path: String = "", query: String = "", read: Boolean = false,
): Obj {
    check(workspaceProject()?.str("id") == projectId) { "当前无法访问这个项目" }
    require((path.isEmpty() && !read) || workspacePath(path))
    require(query.length <= 256 && (!read || query.isEmpty()))
    val from = route
    val response = try {
        call("workspace", buildJsonObject {
            put("projectId", projectId)
            if (task?.obj("worktree")?.isNotEmpty() == true) put("missionId", from)
            put("path", path)
            if (query.isNotEmpty()) put("query", query)
            if (read) put("read", true)
        })
    } catch (t: MissionFailure) {
        currentCoroutineContext().ensureActive()
        if (route == from && workspaceProject()?.str("id") == projectId) {
            handleDenied(t)
            if (t.code == "FORBIDDEN") {
                filesOpen = false
                error = "当前手机无权浏览这个项目，请在电脑上检查共享范围"
                options = null
                refreshAll()
            }
        }
        throw t
    }
    // An open picker can outlive a tab, a permission, or a project change.
    if (route != from || workspaceProject()?.str("id") != projectId) throw CancellationException()
    check(if (read) "text" in response || response.str("image").startsWith("data:image/jpeg;base64,") else "entries" in response) { "执行电脑没有返回文件内容" }
    return response
}

/** AgentFileQuote.mentioning: keep a path containing spaces together. */
internal fun missionMentioning(path: String, after: String): String {
    val p = if (path.contains(' ') || path.contains('"')) "\"" + path.replace("\"", "\\\"") + "\"" else path
    val gap = if (after.isNotEmpty() && !after.last().isWhitespace()) " " else ""
    return "$after$gap@$p "
}

private data class FilesPage(val path: String, val directory: Boolean) {
    var query by mutableStateOf("")
}

@Composable
internal fun MissionFilesSheet(s: MissionSession, project: Obj) {
    val projectId = project.str("id")
    val stack = remember { mutableStateListOf(FilesPage("", true)) }
    val page = stack.last()
    val c = IosTheme.colors
    val input = s.input
    val canAdd = !s.busy && (s.route == "new" || s.task?.let { missionSendAction(it, s.options ?: blankObject) } != null)
    var quoting by remember(page) { mutableStateOf(false) }
    var refresh by remember(page) { mutableIntStateOf(0) }
    var menu by remember(page) { mutableStateOf(false) }
    val query = page.query.trim()
    var reply by remember(page, query, refresh) { mutableStateOf<Obj?>(null) }
    var error by remember(page, query, refresh) { mutableStateOf("") }
    val content = reply?.str("text")
    val markdown = page.path.substringAfterLast('.', "").lowercase() in setOf("md", "markdown", "mdown")
    var source by remember(page) { mutableStateOf(false) }
    val close = { s.filesOpen = false }
    val back: () -> Unit = {
        when {
            quoting -> quoting = false
            stack.size > 1 -> stack.removeAt(stack.lastIndex)
            else -> close()
        }
    }
    fun add(value: String) {
        if (!canAdd || input !== s.input || s.workspaceProject()?.str("id") != projectId) return
        if (value.trim().length > if (s.route == "new") 12000 else 3000) {
            error = "引用过长，请选择较短的段落"
            quoting = false
            return
        }
        s.edit(value)
        close()
        s.focus++
    }
    LaunchedEffect(page, query, refresh) {
        if (query.isNotEmpty()) delay(240)
        try {
            reply = s.workspaceLookup(projectId, page.path, query, !page.directory)
        } catch (t: Exception) {
            currentCoroutineContext().ensureActive()
            if (t !is CancellationException) error = if (t is MissionFailure) t.message.orEmpty().ifBlank { "无法读取" }
                else "请检查执行设备连接，或改选可预览的文件"
        }
    }
    FullWindowDialog(back) {
        if (quoting && content != null && canAdd) {
            MissionQuotePage(page.path, content, back) { selected ->
                add(listOf(selected, input.text).filter { it.isNotEmpty() }.joinToString("\n\n"))
            }
        } else Column(Modifier.fillMaxSize().background(c.groupedBg).systemBarsPadding().imePadding()) {
            val circle = Modifier.size(44.dp).background(c.elevatedBg, CircleShape).border(0.5.dp, c.border, CircleShape)
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (stack.size > 1) IconButton(back, circle) { Icon(MissionIcons.ChevronLeft, "返回", Modifier.size(20.dp)) }
                else Box {
                    IconButton({ menu = true }, circle) { Icon(MissionIcons.Ellipsis, "更多", Modifier.size(20.dp)) }
                    DropdownMenu(menu, { menu = false }) {
                        DropdownMenuItem(text = { Text("刷新") }, onClick = { menu = false; refresh++ })
                    }
                }
                Text(page.path.substringAfterLast('/').ifEmpty { project.str("name") }, Modifier.weight(1f), color = c.label,
                    textAlign = TextAlign.Center, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (!page.directory && !content.isNullOrEmpty()) {
                    if (canAdd) IconButton({ quoting = true }, circle) { Icon(MissionIcons.Reply, "引用选区", Modifier.size(18.dp)) }
                    if (markdown) TextButton({ source = !source }) { Text(if (source) "预览" else "源码") }
                } else TextButton(close) { Text("完成", fontSize = 17.sp, fontWeight = FontWeight.SemiBold) }
            }
            if (page.directory) MissionSearch(page.query, { page.query = it.take(256) }, "搜索文件")
            val result = reply
            if (error.isNotEmpty() && result != null) Text(error, Modifier.padding(horizontal = 16.dp), color = c.warnText)
            when {
                result == null && error.isNotEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Column(Modifier.padding(16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(error, color = c.secondaryLabel)
                        OutlinedButton({ refresh++ }) { Text("重试") }
                    }
                }
                result == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                }
                page.directory -> key(page, query) {
                    MissionFolderBody(result, page.path, query.isNotEmpty(), canAdd,
                        open = { stack.add(FilesPage(it.removeSuffix("/"), it.endsWith('/'))) },
                        mention = { add(missionMentioning(it, input.text)) })
                }
                result.str("image").isNotBlank() -> MissionPicture(result.str("image"), page.path)
                else -> MissionFilePreview(content.orEmpty(), markdown && !source)
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun MissionFolderBody(
    reply: Obj, folder: String, searching: Boolean, canAdd: Boolean, open: (String) -> Unit, mention: (String) -> Unit,
) {
    val entries = remember(reply, folder) { workspaceEntries(reply, folder) }
    val c = IosTheme.colors
    val clipboard = LocalClipboardManager.current
    val haptic = LocalHapticFeedback.current
    if (entries.isEmpty() && !reply.yes("truncated")) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(if (searching) MissionIcons.Search else MissionIcons.Folder, null, Modifier.size(32.dp), tint = c.secondaryLabel)
                Text(if (searching) "未找到文件" else "文件夹为空", fontSize = 17.sp, color = c.label)
            }
        }
        return
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 16.dp)) {
        items(entries, key = { it }) { path ->
            val directory = path.endsWith('/')
            val relative = path.removeSuffix("/")
            var menu by remember { mutableStateOf(false) }
            Box {
                Row(Modifier.fillMaxWidth().combinedClickable(onLongClick = {
                    haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                    menu = true
                }) { open(path) }.padding(horizontal = 16.dp).heightIn(min = 52.dp).padding(vertical = 6.5.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(28.dp).clip(RoundedCornerShape(7.dp))
                        .background(if (directory) c.accent.copy(alpha = 0.14f) else c.tertiaryFill), contentAlignment = Alignment.Center) {
                        Icon(if (directory) MissionIcons.Folder else MissionIcons.File, null, Modifier.size(11.1.dp),
                            tint = if (directory) c.accent else c.secondaryLabel)
                    }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(relative.substringAfterLast('/'), color = c.label, fontSize = 17.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (searching && '/' in relative) Text(relative.substringBeforeLast('/'), fontSize = 13.sp,
                            color = c.secondaryLabel, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Icon(MissionIcons.ChevronRight, null, Modifier.size(13.dp), tint = c.secondaryLabel)
                }
                DropdownMenu(menu, { menu = false }) {
                    if (canAdd) DropdownMenuItem(text = { Text("添加到对话") }, onClick = { menu = false; mention(path) })
                    DropdownMenuItem(text = { Text("复制路径") }, onClick = {
                        menu = false; clipboard.setText(AnnotatedString(path))
                    })
                }
            }
            HorizontalDivider(Modifier.padding(start = 56.dp, end = 16.dp), thickness = 0.5.dp, color = c.separator)
        }
        if (reply.yes("truncated")) item { Text("仅显示部分结果，请缩小搜索范围", Modifier.padding(16.dp), color = c.secondaryLabel) }
    }
}

@Composable
private fun MissionFilePreview(text: String, renderMarkdown: Boolean) {
    val c = IosTheme.colors
    Crossfade(renderMarkdown, label = "markdown") { rendered ->
        if (rendered) BoxWithConstraints(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
            val width = maxWidth
            SelectionContainer { MarkdownContent(text, width) }
        } else {
            val lines = remember(text) { text.lines() }
            val gutter = maxOf(2, lines.size.toString().length) * 9
            SelectionContainer {
                LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp)) {
                    itemsIndexed(lines) { index, line ->
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            androidx.compose.foundation.text.selection.DisableSelection {
                                Text((index + 1).toString(), Modifier.width(gutter.dp), fontFamily = FontFamily.Monospace,
                                    color = c.secondaryLabel, textAlign = TextAlign.End, fontSize = 13.sp, lineHeight = 19.sp)
                            }
                            Text(line, fontFamily = FontFamily.Monospace, color = c.label, fontSize = 13.sp, lineHeight = 19.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun MissionPicture(data: String, path: String) {
    val image by produceState<androidx.compose.ui.graphics.ImageBitmap?>(null, data) {
        value = withContext(Dispatchers.Default) {
            val bytes = android.util.Base64.decode(data.substringAfter("base64,"), android.util.Base64.DEFAULT)
            android.graphics.BitmapFactory.decodeByteArray(bytes,0,bytes.size)?.asImageBitmap()
        }
    }
    var scale by remember { mutableFloatStateOf(1f) }
    var angle by remember { mutableFloatStateOf(0f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    val state = rememberTransformableState { zoom, delta, rotation ->
        scale = (scale * zoom).coerceIn(0.5f, 8f)
        angle += rotation
        offset += delta
    }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
            TextButton({ scale = (scale / 1.25f).coerceAtLeast(0.5f) }) { Text("−") }
            TextButton({ scale = 1f; angle = 0f; offset = Offset.Zero }) { Text((scale * 100).toInt().toString() + "%") }
            TextButton({ scale = (scale * 1.25f).coerceAtMost(8f) }) { Text("＋") }
            TextButton({ angle += 90 }) { Text("旋转") }
        }
        val value = image
        if (value != null) Box(Modifier.fillMaxSize().graphicsLayer { clip = true }.transformable(state)) {
            Image(value, path, Modifier.fillMaxSize().graphicsLayer {
                scaleX = scale; scaleY = scale; translationX = offset.x; translationY = offset.y; rotationZ = angle
            })
        }
    }
}
