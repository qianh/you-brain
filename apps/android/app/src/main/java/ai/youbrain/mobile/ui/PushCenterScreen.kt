package ai.youbrain.mobile.ui

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.youbrain.mobile.data.ConnectionState
import ai.youbrain.mobile.data.MobilePushItem
import ai.youbrain.mobile.net.AppUiState
import ai.youbrain.mobile.net.UBrainRepository
import ai.youbrain.mobile.ui.components.IosIcons
import ai.youbrain.mobile.ui.components.UCard
import ai.youbrain.mobile.ui.components.UCircleIconButton
import ai.youbrain.mobile.ui.components.UFilterChip
import ai.youbrain.mobile.ui.components.UPageHeader
import ai.youbrain.mobile.ui.components.USectionLabel
import ai.youbrain.mobile.ui.components.UStatusCaption
import ai.youbrain.mobile.ui.components.UTag
import ai.youbrain.mobile.ui.components.foldListWidth
import ai.youbrain.mobile.ui.markdown.MarkdownContent
import ai.youbrain.mobile.ui.theme.IosTheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** 终端画面固定深色，和 tty7 一致。 */
internal val TerminalPanelBg = Color(0xFF15151A)
internal val TerminalPanelText = Color(0xFFDCDCE4)

/**
 * 收件箱（首页）：「需要你」在前、「最近」在后，带筛选。
 * 宽屏（折叠屏展开）时是「列表 | 详情」两栏，选中项由外层保存，展开/合上不丢。
 */
@Composable
fun PushCenterScreen(
    state: AppUiState,
    repository: UBrainRepository,
    wide: Boolean,
    todoReviewCount: Int,
    selectedSeq: Long?,
    onSelectSeq: (Long?) -> Unit,
    onOpenSettings: () -> Unit,
    onOpenTodos: () -> Unit,
    onOpenDeviceT3: (deviceId: String, threadUrl: String?) -> Unit,
    onOpenDeviceTerminal: (deviceId: String, pane: Int?, title: String) -> Unit,
) {
    val c = IosTheme.colors
    val scope = rememberCoroutineScope()
    var filter by remember { mutableStateOf(InboxFilter.NEED) }
    var refreshing by remember { mutableStateOf(false) }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (isActive) {
            now = System.currentTimeMillis()
            delay(30_000L)
        }
    }
    val sections = remember(state.pushes, state.tty7Boards, filter, now / 60_000L) {
        InboxLogic.buildSections(state.pushes, state.tty7Boards, now, filter)
    }
    val allNeedCount = remember(state.pushes, state.tty7Boards, now / 60_000L) {
        InboxLogic.buildSections(state.pushes, state.tty7Boards, now, InboxFilter.NEED).need.size
    }
    val showTodoCard = todoReviewCount > 0 && (filter == InboxFilter.NEED || filter == InboxFilter.ALL)

    fun refresh() {
        if (refreshing) return
        refreshing = true
        scope.launch {
            repository.refreshPushesNow()
            refreshing = false
        }
    }

    val header: @Composable () -> Unit = {
        val onlineCount = state.relayState.devices.count { it.id != state.deviceId && it.online }
        val (captionText, captionDot) = when (state.connectionState) {
            ConnectionState.OK -> "中转已连接 · $onlineCount 台设备在线" to c.success
            ConnectionState.CONNECTING -> "正在连接中转…" to c.warn
            else -> "中转未连接 · 点此重连" to c.red
        }
        UPageHeader(
            title = "收件箱",
            compact = wide,
            caption = {
                Box(
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(enabled = state.connectionState != ConnectionState.OK) { repository.reconnectNow() },
                ) {
                    UStatusCaption(text = captionText, dot = captionDot)
                }
            },
            trailing = {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(
                        modifier = Modifier
                            .size(44.dp)
                            .clip(CircleShape)
                            .background(c.s2)
                            .clickable(enabled = !refreshing) { refresh() },
                        contentAlignment = Alignment.Center,
                    ) {
                        if (refreshing) {
                            CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = c.accent)
                        } else {
                            Icon(IosIcons.Refresh, contentDescription = "刷新", tint = c.text2, modifier = Modifier.size(18.dp))
                        }
                    }
                    if (!wide) {
                        UCircleIconButton(icon = IosIcons.Gear, contentDescription = "设置", onClick = onOpenSettings)
                    }
                }
            },
        )
    }

    val chips: @Composable () -> Unit = {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(start = if (wide) 16.dp else 20.dp, end = 16.dp, top = 4.dp, bottom = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            InboxFilter.entries.forEach { f ->
                val needBadge = allNeedCount + if (todoReviewCount > 0) 1 else 0
                val label = if (f == InboxFilter.NEED && needBadge > 0) "${f.label} $needBadge" else f.label
                UFilterChip(label = label, selected = f == filter, compact = wide, onClick = { filter = f })
            }
        }
    }

    val isEmpty = sections.need.isEmpty() && sections.recent.isEmpty() && !showTodoCard

    if (!wide) {
        Column(modifier = Modifier.fillMaxSize().background(c.groupedBg)) {
            header()
            chips()
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (sections.need.isNotEmpty() || showTodoCard) {
                    item(key = "need-label") {
                        USectionLabel(
                            text = "需要你 · ${sections.need.size + if (showTodoCard) 1 else 0}",
                            color = c.warnText,
                        )
                    }
                    items(sections.need, key = { "need-${it.seq}" }) { item ->
                        NeedCard(
                            item = item,
                            state = state,
                            repository = repository,
                            now = now,
                            onOpenDeviceT3 = onOpenDeviceT3,
                            onOpenDeviceTerminal = onOpenDeviceTerminal,
                        )
                    }
                    if (showTodoCard) {
                        item(key = "todo-card") {
                            TodoReviewInboxCard(count = todoReviewCount, onClick = onOpenTodos)
                        }
                    }
                } else if (filter == InboxFilter.NEED) {
                    item(key = "need-empty") {
                        InboxEmptyCard(
                            title = "没有需要你处理的事",
                            subtitle = "终端待回复、T3 等你授权、跨设备派活卡住时会出现在这里。",
                        )
                    }
                }
                if (filter == InboxFilter.NEED) {
                    // 「需要你」视图下仍把最近消息列在下面，首页不至于空着
                    val recentAll = InboxLogic.buildSections(state.pushes, state.tty7Boards, now, InboxFilter.ALL).recent
                    if (recentAll.isNotEmpty()) {
                        item(key = "recent-label") { USectionLabel(text = "最近", modifier = Modifier.padding(top = 6.dp)) }
                        item(key = "recent-group") {
                            RecentGroup(recentAll.take(60), state, repository, now, onOpenDeviceT3, onOpenDeviceTerminal)
                        }
                    }
                } else if (sections.recent.isNotEmpty()) {
                    item(key = "recent-label") { USectionLabel(text = "最近", modifier = Modifier.padding(top = 6.dp)) }
                    item(key = "recent-group") {
                        RecentGroup(sections.recent, state, repository, now, onOpenDeviceT3, onOpenDeviceTerminal)
                    }
                }
                if (isEmpty && filter != InboxFilter.NEED) {
                    item(key = "empty") {
                        InboxEmptyCard(
                            title = "暂无消息",
                            subtitle = "各台设备上的终端待回复、T3 完成/等待、跨设备派活进展和 U-Brain 提醒都会汇总到这里。",
                        )
                    }
                }
            }
        }
        return
    }

    // ── 宽屏：列表 | 详情 ──
    val listWidth = foldListWidth()
    val flat = remember(sections, filter, state.pushes, now / 60_000L) {
        val recent = if (filter == InboxFilter.NEED) {
            InboxLogic.buildSections(state.pushes, state.tty7Boards, now, InboxFilter.ALL).recent
        } else {
            sections.recent
        }
        sections.need to recent
    }
    val selected = remember(selectedSeq, state.pushes) { state.pushes.firstOrNull { it.seq == selectedSeq } }
    LaunchedEffect(selected, flat) {
        if (selected == null) {
            val first = flat.first.firstOrNull() ?: flat.second.firstOrNull()
            if (first != null) onSelectSeq(first.seq)
        }
    }
    Row(modifier = Modifier.fillMaxSize()) {
        Column(modifier = Modifier.width(listWidth).fillMaxHeight().background(c.groupedBg)) {
            header()
            chips()
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(start = 12.dp, end = 12.dp, bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (flat.first.isNotEmpty()) {
                    item(key = "need-label") { USectionLabel(text = "需要你", color = c.warnText) }
                    items(flat.first, key = { "n-${it.seq}" }) { item ->
                        InboxListCard(item, state, now, highlight = item.seq == selectedSeq, onClick = { onSelectSeq(item.seq) })
                    }
                }
                if (showTodoCard) {
                    item(key = "todo-card") { TodoReviewInboxCard(count = todoReviewCount, onClick = onOpenTodos) }
                }
                if (flat.second.isNotEmpty()) {
                    item(key = "recent-label") { USectionLabel(text = "最近", modifier = Modifier.padding(top = 6.dp)) }
                    items(flat.second.take(120), key = { "r-${it.seq}" }) { item ->
                        InboxListCard(item, state, now, highlight = item.seq == selectedSeq, onClick = { onSelectSeq(item.seq) })
                    }
                }
                if (flat.first.isEmpty() && flat.second.isEmpty() && !showTodoCard) {
                    item(key = "empty") { InboxEmptyCard(title = "暂无消息", subtitle = "新的推送会出现在这里。") }
                }
            }
        }
        Box(modifier = Modifier.width(1.dp).fillMaxHeight().background(c.border))
        Box(modifier = Modifier.weight(1f).fillMaxHeight().background(c.cardBg)) {
            if (selected == null) {
                Box(modifier = Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
                    Text("在左侧选一条消息", fontSize = 15.sp, color = c.secondaryLabel)
                }
            } else {
                androidx.compose.runtime.key(selected.seq) {
                    InboxDetailPane(
                        item = selected,
                        state = state,
                        repository = repository,
                        now = now,
                        isNeed = flat.first.any { it.seq == selected.seq },
                        onOpenDeviceT3 = onOpenDeviceT3,
                        onOpenDeviceTerminal = onOpenDeviceTerminal,
                    )
                }
            }
        }
    }
}

private fun formatClock(ts: Long): String = SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(Date(ts))

private fun openTerminalFor(item: MobilePushItem, open: (String, Int?, String) -> Unit) {
    open(item.deviceId, TerminalLogic.parsePaneFromPush(item), InboxLogic.cleanTitle(item))
}

@Composable
private fun kindDot(item: MobilePushItem): Color {
    val c = IosTheme.colors
    return when {
        item.status == "waiting" -> c.warn
        item.status == "failed" -> c.red
        item.kind == "dispatch" -> c.accent
        item.kind == "reminder" -> c.secondaryLabel
        else -> c.success
    }
}

/** 「需要你」里的一张卡：终端带选项按钮和回复框，其余给「打开 T3 处理」。 */
@Composable
private fun NeedCard(
    item: MobilePushItem,
    state: AppUiState,
    repository: UBrainRepository,
    now: Long,
    onOpenDeviceT3: (String, String?) -> Unit,
    onOpenDeviceTerminal: (String, Int?, String) -> Unit,
) {
    val c = IosTheme.colors
    val deviceName = state.displayName(item.deviceId, item.deviceName)
    val device = state.relayState.devices.firstOrNull { it.id == item.deviceId }
    UCard(borderColor = c.warnBorder) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            UTag(text = InboxLogic.needTagLabel(item.kind), bg = c.warnSoft, fg = c.warnText)
            Text(
                text = deviceName,
                fontSize = 12.5.sp,
                color = c.text2,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(text = InboxLogic.relativeTime(item.ts, now, formatClock(item.ts)), fontSize = 12.sp, color = c.secondaryLabel)
        }
        Spacer(modifier = Modifier.height(10.dp))
        Text(
            text = InboxLogic.cleanTitle(item),
            fontSize = 15.sp,
            fontWeight = FontWeight.SemiBold,
            color = c.label,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        if (item.kind == "tty7") {
            Spacer(modifier = Modifier.height(10.dp))
            TerminalReplyBlock(
                item = item,
                repository = repository,
                canFetchSnapshot = device?.online == true && device.dispatch?.viewT3 == true,
                deviceName = deviceName,
                dark = false,
            )
            if (device?.dispatch?.viewT3 == true) {
                Spacer(modifier = Modifier.height(8.dp))
                Text(
                    text = "打开完整终端 →",
                    fontSize = 13.5.sp,
                    color = c.accentText,
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable { openTerminalFor(item, onOpenDeviceTerminal) }
                        .padding(vertical = 4.dp),
                )
            }
        } else {
            if (item.body.isNotBlank()) {
                Spacer(modifier = Modifier.height(6.dp))
                Text(
                    text = summarizePushBody(item.body, item.kind).previewText,
                    fontSize = 13.5.sp,
                    lineHeight = 20.sp,
                    color = c.text2,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Spacer(modifier = Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (device?.dispatch?.viewT3 == true) {
                    SoftButton(label = "打开 T3 处理", onClick = { onOpenDeviceT3(item.deviceId, item.link) })
                }
            }
            if (!item.replyToken.isNullOrBlank()) {
                Spacer(modifier = Modifier.height(8.dp))
                ReplyInputRow(item = item, repository = repository, deviceName = deviceName)
            }
        }
    }
}

@Composable
private fun SoftButton(label: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    val c = IosTheme.colors
    Box(
        modifier = modifier
            .height(40.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(c.accentSoft)
            .clickable(onClick = onClick)
            .padding(horizontal = 14.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text = label, fontSize = 14.sp, fontWeight = FontWeight.Medium, color = c.accentText, maxLines = 1)
    }
}

private data class SnapshotState(
    val text: String? = null,
    val loading: Boolean = false,
)

/**
 * 终端待回复：能拿到终端末尾快照时显示快照和识别出的选项按钮，点一下发对应数字（走推送快捷回复）；
 * 拿不到快照就只保留文字回复。
 */
@Composable
private fun TerminalReplyBlock(
    item: MobilePushItem,
    repository: UBrainRepository,
    canFetchSnapshot: Boolean,
    deviceName: String,
    dark: Boolean,
    snapshotMaxHeight: Dp = 220.dp,
    fillSnapshot: Boolean = false,
) {
    val c = IosTheme.colors
    val scope = rememberCoroutineScope()
    val pane = remember(item.seq) { TerminalLogic.parsePaneFromPush(item) }
    var snapshot by remember(item.seq) { mutableStateOf(SnapshotState()) }
    var reloadNonce by remember(item.seq) { mutableIntStateOf(0) }
    var sentLabel by remember(item.seq) { mutableStateOf<String?>(null) }
    var sending by remember(item.seq) { mutableStateOf(false) }
    var error by remember(item.seq) { mutableStateOf<String?>(null) }

    LaunchedEffect(item.seq, canFetchSnapshot, pane, reloadNonce) {
        if (!canFetchSnapshot || pane == null) return@LaunchedEffect
        if (reloadNonce > 0) delay(1_500L)
        snapshot = snapshot.copy(loading = true)
        val res = repository.fetchTty7Screen(item.deviceId, pane, 40)
        snapshot = SnapshotState(text = res.getOrNull()?.trimEnd()?.takeIf { it.isNotBlank() }, loading = false)
    }
    val prompt = remember(snapshot.text) { snapshot.text?.let { TerminalChoiceLogic.detect(it) } }

    fun send(text: String, label: String) {
        if (sending) return
        sending = true
        error = null
        scope.launch {
            val res = repository.replyToPush(item, text)
            sending = false
            res.fold(
                onSuccess = {
                    sentLabel = label
                    reloadNonce += 1
                },
                onFailure = { error = "发送失败：${it.message}" },
            )
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        val snapText = snapshot.text
        if (snapText != null) {
            // 只展示末尾十几行，重点是问题和选项
            val tail = remember(snapText) { snapText.lines().takeLast(14).joinToString("\n") }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .then(if (fillSnapshot) Modifier else Modifier.heightIn(max = snapshotMaxHeight))
                    .clip(RoundedCornerShape(10.dp))
                    .background(if (dark) TerminalPanelBg else c.groupedBg)
                    .verticalScroll(rememberScrollState(Int.MAX_VALUE))
                    .padding(horizontal = 12.dp, vertical = 10.dp),
            ) {
                SelectionContainer {
                    Text(
                        text = tail,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 12.5.sp,
                        lineHeight = 19.sp,
                        color = if (dark) TerminalPanelText else c.label,
                    )
                }
            }
        } else if (item.body.isNotBlank()) {
            Text(
                text = item.body.trim(),
                fontSize = 13.5.sp,
                lineHeight = 20.sp,
                color = c.text2,
                maxLines = 6,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (snapshot.loading && snapText == null) {
            Text("正在读取终端末尾…", fontSize = 12.sp, color = c.secondaryLabel)
        }

        if (sentLabel != null && (prompt == null || snapshot.loading)) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(c.successSoft)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
            ) {
                Text("已发送「$sentLabel」，会话继续执行", fontSize = 13.sp, color = c.successText)
            }
        }

        if (prompt != null && !item.replyToken.isNullOrBlank()) {
            ChoiceButtonsRow(
                prompt = prompt,
                enabled = !sending,
                onPick = { opt -> send(opt.key, "${opt.number}. ${opt.label}") },
            )
        }

        if (!item.replyToken.isNullOrBlank()) {
            ReplyInputRow(
                item = item,
                repository = repository,
                deviceName = deviceName,
                placeholder = "或输入回复，直达原会话",
                onSent = { text ->
                    sentLabel = text
                    reloadNonce += 1
                },
            )
        }
        error?.let { Text(it, fontSize = 12.5.sp, color = c.red) }
    }
}

/** 选择题的大按钮：每项一个，标签过长时按比例分宽。 */
@Composable
internal fun ChoiceButtonsRow(
    prompt: TerminalChoicePrompt,
    enabled: Boolean,
    onPick: (TerminalChoiceOption) -> Unit,
) {
    val c = IosTheme.colors
    val vertical = prompt.options.size > 3 || prompt.options.any { it.label.length > 14 }
    val content: @Composable (TerminalChoiceOption, Modifier) -> Unit = { opt, mod ->
        Box(
            modifier = mod
                .defaultMinSize(minHeight = 44.dp)
                .clip(RoundedCornerShape(12.dp))
                .background(c.cardBg)
                .border(1.dp, if (opt.selected) c.accent.copy(alpha = 0.45f) else c.border, RoundedCornerShape(12.dp))
                .clickable(enabled = enabled) { onPick(opt) }
                .padding(horizontal = 10.dp, vertical = 8.dp),
            contentAlignment = if (vertical) Alignment.CenterStart else Alignment.Center,
        ) {
            Text(
                text = "${opt.number} ${opt.label}",
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium,
                lineHeight = 18.sp,
                color = if (enabled) c.label else c.secondaryLabel,
                textAlign = if (vertical) TextAlign.Start else TextAlign.Center,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
    if (vertical) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            prompt.options.forEach { opt -> content(opt, Modifier.fillMaxWidth()) }
        }
    } else {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            prompt.options.forEach { opt ->
                val weight = (opt.label.length.coerceIn(2, 12) / 4f).coerceAtLeast(1f)
                content(opt, Modifier.weight(weight))
            }
        }
    }
}

/** 单行回复框 + 发送按钮，走推送的快捷回复（文字 + 回车送到原会话）。 */
@Composable
private fun ReplyInputRow(
    item: MobilePushItem,
    repository: UBrainRepository,
    deviceName: String,
    placeholder: String = "输入回复，直达原会话",
    onSent: ((String) -> Unit)? = null,
) {
    val c = IosTheme.colors
    val scope = rememberCoroutineScope()
    var draft by remember(item.seq) { mutableStateOf("") }
    var sending by remember(item.seq) { mutableStateOf(false) }
    var feedback by remember(item.seq) { mutableStateOf<Pair<String, Boolean>?>(null) }

    fun send() {
        val text = draft.trim()
        if (text.isEmpty() || sending) return
        sending = true
        scope.launch {
            val res = repository.replyToPush(item, text)
            sending = false
            res.fold(
                onSuccess = {
                    draft = ""
                    if (onSent != null) onSent(text) else feedback = "已发送到 ${it.targetName.ifBlank { deviceName }}" to false
                },
                onFailure = { feedback = "回复失败：${it.message}" to true },
            )
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .height(44.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(c.groupedBg)
                    .border(1.dp, c.border, RoundedCornerShape(12.dp))
                    .padding(horizontal = 12.dp),
                contentAlignment = Alignment.CenterStart,
            ) {
                if (draft.isEmpty()) {
                    Text(placeholder, fontSize = 14.sp, color = c.secondaryLabel, maxLines = 1)
                }
                BasicTextField(
                    value = draft,
                    onValueChange = { draft = it },
                    singleLine = true,
                    textStyle = TextStyle(fontSize = 14.sp, color = c.label),
                    cursorBrush = SolidColor(c.accent),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(onSend = { send() }),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            val canSend = draft.isNotBlank() && !sending
            Box(
                modifier = Modifier
                    .size(44.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(if (canSend) c.accent else c.s3)
                    .clickable(enabled = canSend) { send() },
                contentAlignment = Alignment.Center,
            ) {
                if (sending) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = Color.White)
                } else {
                    Icon(IosIcons.ArrowUp, contentDescription = "发送", tint = if (canSend) Color.White else c.secondaryLabel, modifier = Modifier.size(18.dp).rotate(90f))
                }
            }
        }
        feedback?.let { (msg, isError) ->
            Text(msg, fontSize = 12.5.sp, color = if (isError) c.red else c.successText)
        }
    }
}

@Composable
private fun TodoReviewInboxCard(count: Int, onClick: () -> Unit) {
    val c = IosTheme.colors
    UCard(onClick = onClick) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Box(
                modifier = Modifier.size(40.dp).clip(RoundedCornerShape(12.dp)).background(c.accentSoft),
                contentAlignment = Alignment.Center,
            ) {
                Icon(IosIcons.CheckCircle, contentDescription = null, tint = c.accentText, modifier = Modifier.size(20.dp))
            }
            Column(modifier = Modifier.weight(1f)) {
                Text("$count 个 TODO 待你核对", fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = c.label)
                Text("核对变更后确认合并", fontSize = 13.sp, color = c.secondaryLabel, modifier = Modifier.padding(top = 2.dp))
            }
            Icon(IosIcons.ChevronRight, contentDescription = null, tint = c.secondaryLabel, modifier = Modifier.size(16.dp))
        }
    }
}

/** 「最近」分组：一张卡里多行，点一行展开正文和操作。 */
@Composable
private fun RecentGroup(
    items: List<MobilePushItem>,
    state: AppUiState,
    repository: UBrainRepository,
    now: Long,
    onOpenDeviceT3: (String, String?) -> Unit,
    onOpenDeviceTerminal: (String, Int?, String) -> Unit,
) {
    val c = IosTheme.colors
    var expanded by remember { mutableStateOf(setOf<Long>()) }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(c.cardBg)
            .border(1.dp, c.border, RoundedCornerShape(16.dp)),
    ) {
        items.forEachIndexed { idx, item ->
            if (idx > 0) Box(modifier = Modifier.fillMaxWidth().height(1.dp).background(c.border))
            RecentRow(
                item = item,
                state = state,
                repository = repository,
                now = now,
                expanded = item.seq in expanded,
                onToggle = { expanded = if (item.seq in expanded) expanded - item.seq else expanded + item.seq },
                onOpenDeviceT3 = onOpenDeviceT3,
                onOpenDeviceTerminal = onOpenDeviceTerminal,
            )
        }
    }
}

@Composable
private fun RecentRow(
    item: MobilePushItem,
    state: AppUiState,
    repository: UBrainRepository,
    now: Long,
    expanded: Boolean,
    onToggle: () -> Unit,
    onOpenDeviceT3: (String, String?) -> Unit,
    onOpenDeviceTerminal: (String, Int?, String) -> Unit,
) {
    val c = IosTheme.colors
    val deviceName = state.displayName(item.deviceId, item.deviceName)
    val canViewT3 = state.relayState.devices.any { it.id == item.deviceId && it.dispatch?.viewT3 == true }
    val markdownMaxWidth = (LocalConfiguration.current.screenWidthDp.dp - 72.dp).coerceAtLeast(180.dp)
    val chevron by animateFloatAsState(targetValue = if (expanded) 180f else 0f, label = "recentChevron")
    val preview = remember(item.body, item.kind) { summarizePushBody(item.body, item.kind).previewText }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onToggle)
            .padding(horizontal = 14.dp, vertical = 12.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Box(modifier = Modifier.padding(top = 6.dp).size(8.dp).clip(CircleShape).background(kindDot(item)))
            Column(modifier = Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "${InboxLogic.kindLabel(item.kind)} · $deviceName",
                        fontSize = 12.sp,
                        color = c.secondaryLabel,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Text(InboxLogic.relativeTime(item.ts, now, formatClock(item.ts)), fontSize = 12.sp, color = c.secondaryLabel)
                    Icon(IosIcons.ChevronDown, contentDescription = if (expanded) "收起" else "展开", tint = c.secondaryLabel, modifier = Modifier.size(12.dp).rotate(chevron))
                }
                Text(
                    text = InboxLogic.cleanTitle(item),
                    fontSize = 14.5.sp,
                    color = c.label,
                    maxLines = if (expanded) Int.MAX_VALUE else 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 3.dp),
                )
                if (!expanded && preview.isNotBlank()) {
                    Text(
                        text = preview.lineSequence().firstOrNull().orEmpty(),
                        fontSize = 13.sp,
                        color = c.text2,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                }
            }
        }
        if (expanded) {
            Column(
                modifier = Modifier.fillMaxWidth().padding(start = 20.dp, top = 8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                PushBody(item = item, markdownMaxWidth = markdownMaxWidth)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (canViewT3) {
                        val isTty7 = item.kind == "tty7"
                        SoftButton(
                            label = if (isTty7) "打开终端" else "打开 T3",
                            onClick = {
                                if (isTty7) openTerminalFor(item, onOpenDeviceTerminal) else onOpenDeviceT3(item.deviceId, item.link)
                            },
                        )
                    }
                }
                if (!item.replyToken.isNullOrBlank()) {
                    ReplyInputRow(item = item, repository = repository, deviceName = deviceName)
                }
            }
        }
    }
}

@Composable
private fun PushBody(item: MobilePushItem, markdownMaxWidth: Dp) {
    val c = IosTheme.colors
    if (item.body.isBlank()) return
    SelectionContainer {
        if (item.kind == "tty7") {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(c.groupedBg)
                    .padding(horizontal = 11.dp, vertical = 9.dp),
            ) {
                Text(item.body.trim(), fontFamily = FontFamily.Monospace, fontSize = 12.5.sp, lineHeight = 18.sp, color = c.label)
            }
        } else {
            MarkdownContent(markdown = item.body, maxContentWidth = markdownMaxWidth, modifier = Modifier.fillMaxWidth())
        }
    }
}

/** 宽屏列表里的一张卡。 */
@Composable
private fun InboxListCard(
    item: MobilePushItem,
    state: AppUiState,
    now: Long,
    highlight: Boolean,
    onClick: () -> Unit,
) {
    val c = IosTheme.colors
    val preview = remember(item.body, item.kind) { summarizePushBody(item.body, item.kind).previewText }
    UCard(highlight = highlight, onClick = onClick, contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Box(modifier = Modifier.size(8.dp).clip(CircleShape).background(kindDot(item)))
            Text(
                text = "${InboxLogic.kindLabel(item.kind)} · ${state.displayName(item.deviceId, item.deviceName)}",
                fontSize = 12.sp,
                color = c.secondaryLabel,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(InboxLogic.relativeTime(item.ts, now, formatClock(item.ts)), fontSize = 12.sp, color = c.secondaryLabel)
        }
        Text(
            text = InboxLogic.cleanTitle(item),
            fontSize = 15.sp,
            fontWeight = FontWeight.SemiBold,
            color = c.label,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(top = 4.dp),
        )
        if (preview.isNotBlank()) {
            Text(
                text = preview.lineSequence().firstOrNull().orEmpty(),
                fontSize = 13.sp,
                color = c.text2,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(top = 2.dp),
            )
        }
    }
}

/** 宽屏右侧详情。终端消息展示末尾快照 + 选项按钮 + 回复；其余展示正文和操作。 */
@Composable
private fun InboxDetailPane(
    item: MobilePushItem,
    state: AppUiState,
    repository: UBrainRepository,
    now: Long,
    isNeed: Boolean,
    onOpenDeviceT3: (String, String?) -> Unit,
    onOpenDeviceTerminal: (String, Int?, String) -> Unit,
) {
    val c = IosTheme.colors
    val deviceName = state.displayName(item.deviceId, item.deviceName)
    val device = state.relayState.devices.firstOrNull { it.id == item.deviceId }
    val canViewT3 = device?.dispatch?.viewT3 == true
    Column(modifier = Modifier.fillMaxSize().navigationBarsPadding()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .statusBarsPadding()
                .padding(start = 20.dp, end = 20.dp, top = 12.dp, bottom = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = "${InboxLogic.kindLabel(item.kind)} · $deviceName · ${InboxLogic.relativeTime(item.ts, now, formatClock(item.ts))}",
                    fontSize = 12.5.sp,
                    color = c.secondaryLabel,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = InboxLogic.cleanTitle(item),
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    color = c.label,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
            if (isNeed) {
                UTag(text = InboxLogic.needTagLabel(item.kind), bg = c.warnSoft, fg = c.warnText)
            }
        }
        Box(modifier = Modifier.fillMaxWidth().height(1.dp).background(c.border))
        if (item.kind == "tty7") {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TerminalReplyBlock(
                    item = item,
                    repository = repository,
                    canFetchSnapshot = device?.online == true && canViewT3,
                    deviceName = deviceName,
                    dark = true,
                    snapshotMaxHeight = 420.dp,
                )
                if (canViewT3) {
                    Text(
                        text = "打开完整终端 →",
                        fontSize = 13.5.sp,
                        color = c.accentText,
                        textAlign = TextAlign.Center,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .clickable { openTerminalFor(item, onOpenDeviceTerminal) }
                            .padding(vertical = 8.dp),
                    )
                }
            }
        } else {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 18.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                if (item.body.isBlank()) {
                    Text("没有正文", fontSize = 14.sp, color = c.secondaryLabel)
                } else {
                    PushBody(item = item, markdownMaxWidth = 560.dp)
                }
                if (!item.replyToken.isNullOrBlank()) {
                    ReplyInputRow(item = item, repository = repository, deviceName = deviceName)
                }
            }
            if (canViewT3) {
                Box(modifier = Modifier.fillMaxWidth().height(1.dp).background(c.border))
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp, vertical = 12.dp)
                        .height(48.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .background(c.accent)
                        .clickable { onOpenDeviceT3(item.deviceId, item.link) },
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = if (isNeed) "打开 T3 处理" else "打开 T3",
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = Color.White,
                    )
                }
            }
        }
    }
}

@Composable
private fun InboxEmptyCard(title: String, subtitle: String) {
    val c = IosTheme.colors
    UCard(contentPadding = PaddingValues(22.dp)) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(IosIcons.Inbox, contentDescription = null, tint = c.secondaryLabel, modifier = Modifier.size(28.dp))
            Text(title, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, color = c.label, textAlign = TextAlign.Center)
            Text(subtitle, fontSize = 13.5.sp, lineHeight = 19.sp, color = c.secondaryLabel, textAlign = TextAlign.Center)
        }
    }
}
