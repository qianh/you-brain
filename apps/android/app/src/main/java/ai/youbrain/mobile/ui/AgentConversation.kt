package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.ConversationView
import ai.youbrain.mobile.net.UBrainRepository
import ai.youbrain.mobile.ui.markdown.MarkdownContent
import ai.youbrain.mobile.ui.theme.IosTheme
import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Alignment
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/** 设备端只提交选项索引。宿主机重新核对终端、轮次和画面，决定能否发送。 */
@Composable
internal fun AgentConversation(
    repository: UBrainRepository,
    deviceId: String,
    pane: Int,
    brief: Boolean = false,
    expectedStamp: String? = null,
) = key(deviceId, pane, brief, expectedStamp) {
    val c = IosTheme.colors
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val context = LocalContext.current
    val drafts = remember { context.getSharedPreferences("terminal-chat-drafts", Context.MODE_PRIVATE) }
    var current by remember { mutableStateOf<ConversationView?>(null) }
    var originalQuestion by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var feedback by remember { mutableStateOf<String?>(null) }
    var offline by remember { mutableStateOf(false) }
    var finished by remember { mutableStateOf(false) }
    var draft by remember { mutableStateOf("") }

    fun edit(key: String, text: String) {
        draft = text
        if (text.isEmpty()) drafts.edit().remove(key).apply()
        else drafts.edit().putString(key, text).apply()
    }

    LaunchedEffect(lifecycle, busy, finished) {
        if (busy || finished) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (isActive) {
                val result = repository.conversation(deviceId, pane, brief = brief)
                if (!isActive || busy) break
                val next = result.getOrNull()?.view
                offline = next == null
                if (next != null) {
                    if (expectedStamp != null && next.stamp != expectedStamp &&
                        (originalQuestion == null || next.questionId != originalQuestion)
                    ) {
                        current = null
                        feedback = "这条提醒已过期，请查看原终端"
                        finished = true
                        break
                    }
                    if (!brief && next.session != current?.session) {
                        draft = drafts.getString("$deviceId/${next.session}", "").orEmpty()
                    }
                    current = next
                }
                if (expectedStamp != null) break
                delay(if (brief) 4500L else 3500L)
            }
        }
    }

    fun submit(action: String, index: Int? = null) {
        val view = current ?: return
        if (busy || offline || finished) return
        val key = "$deviceId/${view.session}"
        busy = true
        feedback = null
        scope.launch {
            val result = repository.conversation(
                deviceId, pane, action,
                stamp = view.stamp.takeUnless { action == "cancel" },
                index = index,
                text = draft.trim().takeIf { action == "send" || action == "queue" },
                session = view.session.takeIf { action == "cancel" },
                id = view.pending?.id?.takeIf { action == "cancel" },
            )
            result.fold(
                onSuccess = {
                    when (action) {
                        "cancel" -> edit(key, listOfNotNull(view.pending?.text, draft.takeIf { it.isNotBlank() }).joinToString("\n"))
                        "send", "queue" -> edit(key, "")
                        "choose" -> {
                            if (view.choices.any { it.index == index && it.checked != null }) {
                                originalQuestion = view.questionId
                            } else if (expectedStamp != null) {
                                current = null
                                finished = true
                                feedback = "已提交"
                            }
                        }
                    }
                    offline = true
                    delay(400)
                },
                onFailure = { feedback = it.message ?: "无法确认送达，请检查原终端" },
            )
            busy = false
        }
    }

    val view = current
    val transcript = view?.transcript
    if (!brief) {
        Column(Modifier.fillMaxSize().padding(horizontal = 14.dp)) {
            transcript?.topic?.let { Text(it, color = c.secondaryLabel, fontSize = 13.sp) }
            BoxWithConstraints(Modifier.fillMaxWidth().weight(1f)) {
                val width = maxWidth
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    reverseLayout = true,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                    contentPadding = PaddingValues(vertical = 14.dp),
                ) {
                    transcript?.next?.let { item { Text("下一步 · $it", color = c.accentText) } }
                    view?.recap?.let { recap ->
                        item {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .background(c.cardBg, RoundedCornerShape(14.dp))
                                    .border(1.dp, c.border, RoundedCornerShape(14.dp))
                                    .padding(14.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text("最近进展", color = c.secondaryLabel, fontSize = 12.sp)
                                Text(recap, color = c.text2, fontSize = 15.sp, lineHeight = 22.sp)
                            }
                        }
                    }
                    items(transcript?.turns.orEmpty().asReversed()) { turn ->
                        if (turn.role == "user") {
                            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                                SelectionContainer {
                                    Text(turn.text, color = c.label, fontSize = 15.sp, lineHeight = 22.sp, modifier = Modifier
                                        .widthIn(max = width * .86f)
                                        .clip(RoundedCornerShape(18.dp, 18.dp, 5.dp, 18.dp))
                                        .background(c.accentSoft).padding(horizontal = 14.dp, vertical = 10.dp))
                                }
                            }
                        } else MarkdownContent(turn.text, width)
                    }
                    if (transcript == null) item {
                        Text(if (view == null) "正在读取会话…" else "尚未匹配到本机采集的对话，可切到原终端查看实时输出。", color = c.secondaryLabel)
                    }
                    if (transcript?.truncated == true) item { Text("仅展示最近的内容", color = c.secondaryLabel) }
                }
            }
            if (offline && !busy) Text("暂时无法读取会话，正在重试", color = c.warnText)
            feedback?.let { Text(it, color = c.warnText) }
            if (view != null) {
                ConversationChoices(view, !busy && !offline) { submit("choose", it) }
                view.pending?.let {
                    Row {
                        Text((it.error ?: "已排队") + " · " + it.text, color = c.text2, maxLines = 3, modifier = Modifier.weight(1f))
                        TextButton(onClick = { submit("cancel") }, enabled = !busy && !offline) { Text("取回草稿") }
                    }
                }
                Box(Modifier.fillMaxWidth().padding(vertical = 9.dp)) {
                    val hint = when {
                        view.canQueue -> "本轮完成后发送"
                        view.canSend -> "回复原会话"
                        else -> "暂存草稿"
                    }
                    AgentInput(draft, hint, !busy, { if (it.length <= 32000) edit("$deviceId/${view.session}", it) }) {
                        AgentSend(!offline && !busy && draft.isNotBlank() && (view.canQueue || view.canSend), view.canQueue, busy) {
                            submit(if (view.canQueue) "queue" else "send")
                        }
                    }
                }
            }
        }
    } else {
        feedback?.let { Text(it, color = c.secondaryLabel, modifier = Modifier.padding(8.dp)) }
        if (expectedStamp != null && offline && !finished && !busy) {
            Text("无法核对当前题目，请打开原终端", color = c.warnText)
        }
        if (view != null && (view.choices.isNotEmpty() || expectedStamp != null) && !finished) {
            ConversationChoices(view, !busy && !offline) { submit("choose", it) }
        }
    }
}

@Composable
private fun ConversationChoices(view: ConversationView, enabled: Boolean, choose: (Int) -> Unit) {
    if (view.question == null && view.choices.isEmpty()) return
    val c = IosTheme.colors
    Column(
        Modifier.fillMaxWidth().heightIn(max = 240.dp).verticalScroll(rememberScrollState()).padding(8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        view.question?.let { Text(it, color = c.warnText, fontSize = 14.sp) }
        view.command?.let { SelectionContainer { Text(it, color = c.text2, fontSize = 13.sp, fontFamily = FontFamily.Monospace) } }
        view.choices.forEach { option ->
            val label = when (option.checked) {
                true -> "☑ "
                false -> "☐ "
                null -> ""
            } + option.label
            Text(
                label,
                color = if (enabled && !option.disabled) c.accentText else c.secondaryLabel,
                modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(c.cardBg)
                    .clickable(enabled = enabled && !option.disabled) { choose(option.index) }.padding(12.dp),
            )
        }
    }
}
