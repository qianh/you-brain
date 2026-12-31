package ai.youbrain.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.runtime.saveable.rememberSaveable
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
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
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
import ai.youbrain.mobile.net.FileOffer
import ai.youbrain.mobile.net.FileReceiveState
import ai.youbrain.mobile.net.FileReceiveStatus
import ai.youbrain.mobile.net.AppTab
import ai.youbrain.mobile.net.UBrainRepository
import ai.youbrain.mobile.net.parseFileOffer
import ai.youbrain.mobile.ui.components.IosIcons
import ai.youbrain.mobile.ui.components.UCard
import ai.youbrain.mobile.ui.components.UCircleIconButton
import ai.youbrain.mobile.ui.components.UFilterChip
import ai.youbrain.mobile.ui.components.UPageHeader
import ai.youbrain.mobile.ui.components.USectionLabel
import ai.youbrain.mobile.ui.components.UStatusCaption
import ai.youbrain.mobile.ui.components.UTag
import ai.youbrain.mobile.ui.markdown.MarkdownContent
import ai.youbrain.mobile.ui.theme.IosTheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 消息页支持筛选，「需要你」排在「最近」前面。
 */
@Composable
fun PushCenterScreen(
    state: AppUiState,
    repository: UBrainRepository,
    todoReviewCount: Int,
    pendingReleases: List<ai.youbrain.mobile.data.Release>,
    onRefreshReleases: () -> Unit,
    onOpenRelease: (String) -> Unit,
    onOpenSettings: () -> Unit,
    onOpenTodos: () -> Unit,
    onOpenDeviceT3: (deviceId: String, threadUrl: String?) -> Unit,
) {
    var community by rememberSaveable { mutableStateOf(false) }
    if (community) {
        BackHandler { community = false }
        CommunityScreen(state, repository) { community = false }
        return
    }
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
    val sections = remember(state.pushes, filter, now / 60_000L) {
        InboxLogic.buildSections(state.pushes, now, filter)
    }
    val allNeedCount = remember(state.pushes, now / 60_000L) {
        InboxLogic.buildSections(state.pushes, now, InboxFilter.NEED).need.size
    }
    val showActions = filter == InboxFilter.NEED || filter == InboxFilter.ALL
    val showTodoCard = todoReviewCount > 0 && showActions
    val releases = if (showActions) pendingReleases else emptyList()
    val actionCount = sections.need.size + releases.size + if (showTodoCard) 1 else 0

    fun refresh() {
        if (refreshing) return
        refreshing = true
        onRefreshReleases()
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
            title = "消息",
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
                    UCircleIconButton(icon = IosIcons.Gear, contentDescription = "设置", onClick = onOpenSettings)
                }
            },
        )
    }

    val chips: @Composable () -> Unit = {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(start = 20.dp, end = 16.dp, top = 4.dp, bottom = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            UFilterChip(label = "社区 ›", selected = false, onClick = { community = true })
            InboxFilter.entries.forEach { f ->
                val needBadge = allNeedCount + pendingReleases.size + if (todoReviewCount > 0) 1 else 0
                val label = when {
                    f == InboxFilter.COMMUNITY -> "社区通知"
                    f == InboxFilter.NEED && needBadge > 0 -> "${f.label} $needBadge"
                    else -> f.label
                }
                UFilterChip(label = label, selected = f == filter, onClick = { filter = f })
            }
        }
    }

    val isEmpty = actionCount == 0 && sections.recent.isEmpty()

    Column(modifier = Modifier.fillMaxSize()) {
        header()
        chips()
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (actionCount > 0) {
                item(key = "need-label") {
                    USectionLabel(
                        text = "需要你 · $actionCount",
                        color = c.warnText,
                    )
                }
                items(releases, key = { "release-${it.id}" }) { release ->
                    UCard(onClick = { onOpenRelease(release.id) }) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            Icon(IosIcons.PaperPlane, "DPaas 发布", tint = c.accent, modifier = Modifier.size(22.dp))
                            Column(Modifier.weight(1f)) {
                                Text("${release.app} · ${release.label}", fontSize = 15.sp, color = c.label, fontWeight = FontWeight.SemiBold)
                                val env = ai.youbrain.mobile.data.releaseEnvironments[release.env]
                                Text("$env · ${release.branch}", color = c.text2, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            }
                            Icon(IosIcons.ChevronRight, "查看发布详情", tint = c.text2, modifier = Modifier.size(16.dp))
                        }
                    }
                }
                items(sections.need, key = { "need-${it.seq}" }) { item ->
                    NeedCard(
                        item = item,
                        state = state,
                        repository = repository,
                        now = now,
                        onOpenDeviceT3 = onOpenDeviceT3,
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
                        subtitle = "T3 等你授权、跨设备派活卡住时会出现在这里。",
                    )
                }
            }
            if (filter == InboxFilter.NEED) {
                // 「需要你」视图下仍把最近消息列在下面，首页不至于空着
                val recentAll = InboxLogic.buildSections(state.pushes, now, InboxFilter.ALL).recent
                if (recentAll.isNotEmpty()) {
                    item(key = "recent-label") { USectionLabel(text = "最近", modifier = Modifier.padding(top = 6.dp)) }
                    item(key = "recent-group") {
                        RecentGroup(recentAll.take(60), state, repository, now, onOpenDeviceT3)
                    }
                }
            } else if (sections.recent.isNotEmpty()) {
                item(key = "recent-label") { USectionLabel(text = "最近", modifier = Modifier.padding(top = 6.dp)) }
                item(key = "recent-group") {
                    RecentGroup(sections.recent, state, repository, now, onOpenDeviceT3)
                }
            }
            if (isEmpty && filter != InboxFilter.NEED) {
                item(key = "empty") {
                    InboxEmptyCard(
                        title = "暂无消息",
                        subtitle = "各台设备上的T3 完成/等待、跨设备派活进展和 U-Brain 提醒都会汇总到这里。",
                    )
                }
            }
        }
    }
}

private fun formatClock(ts: Long): String = SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(Date(ts))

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

@Composable
private fun NeedCard(
    item: MobilePushItem,
    state: AppUiState,
    repository: UBrainRepository,
    now: Long,
    onOpenDeviceT3: (String, String?) -> Unit,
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
        if (item.body.isNotBlank()) {
            Spacer(modifier = Modifier.height(6.dp))
            Text(
                text = summarizePushBody(item.body).previewText,
                fontSize = 13.5.sp,
                lineHeight = 20.sp,
                color = c.text2,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Spacer(modifier = Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val mail = remember(item.link) { MailLogic.parseLink(item) }
            if (item.almaKey != null) {
                SoftButton(label = "打开 Alma 处理", onClick = { repository.navigateTo(AppTab.AGENT, item.deviceId) })
            } else if (mail != null) {
                SoftButton(label = "打开邮件", onClick = { repository.navigateTo(AppTab.MAIL, mail.deviceId, mailId = mail.id) })
            } else if (device?.dispatch?.viewT3 == true) {
                SoftButton(label = "打开 T3 处理", onClick = { onOpenDeviceT3(item.deviceId, item.link) })
            }
        }
        if (!item.replyToken.isNullOrBlank()) {
            Spacer(modifier = Modifier.height(8.dp))
            ReplyInputRow(item = item, repository = repository, deviceName = deviceName)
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

/** 单行回复框 + 发送按钮，走推送的快捷回复。 */
@Composable
private fun ReplyInputRow(
    item: MobilePushItem,
    repository: UBrainRepository,
    deviceName: String,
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
                    feedback = "已发送到 ${it.targetName.ifBlank { deviceName }}" to false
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
                    Text("输入回复，直达原会话", fontSize = 14.sp, color = c.secondaryLabel, maxLines = 1)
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
                    .background(if (canSend) c.accentSolid else c.s3)
                    .clickable(enabled = canSend) { send() },
                contentAlignment = Alignment.Center,
            ) {
                if (sending) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = c.onAccent)
                } else {
                    Icon(IosIcons.ArrowUp, contentDescription = "发送", tint = if (canSend) c.onAccent else c.secondaryLabel, modifier = Modifier.size(18.dp).rotate(90f))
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
) {
    val c = IosTheme.colors
    val deviceName = state.displayName(item.deviceId, item.deviceName)
    val canViewT3 = state.relayState.devices.any { it.id == item.deviceId && it.dispatch?.viewT3 == true }
    val markdownMaxWidth = (LocalConfiguration.current.screenWidthDp.dp - 72.dp).coerceAtLeast(180.dp)
    val chevron by animateFloatAsState(targetValue = if (expanded) 180f else 0f, label = "recentChevron")
    val preview = remember(item.body) { summarizePushBody(item.body).previewText }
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
                val evaluationDay = item.evaluationDay()
                if (evaluationDay != null) EvaluationDetail(item, evaluationDay, repository)
                else PushBody(item = item, markdownMaxWidth = markdownMaxWidth)
                if (item.kind == "community" && item.communityId != null) {
                    item.community?.entries?.filter { it.safeLink() }?.forEach { entry ->
                        Text(
                            text = (if (entry.key in item.communityRead) "已读 · " else "") + entry.title + " ↗",
                            color = c.accent,
                            modifier = Modifier.clickable { repository.openCommunity(item.communityId, entry.key) }.padding(vertical = 6.dp),
                        )
                    }
                }
                val offer = remember(item.link) { parseFileOffer(item) }
                if (offer != null) IncomingFileRow(item, offer, state.incomingFiles[offer.id], repository)
                val mail = remember(item.link) { MailLogic.parseLink(item) }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (item.almaKey != null) {
                        SoftButton(label = "打开 Alma", onClick = { repository.navigateTo(AppTab.AGENT, item.deviceId) })
                    } else if (mail != null) {
                        SoftButton(label = "打开邮件", onClick = { repository.navigateTo(AppTab.MAIL, mail.deviceId, mailId = mail.id) })
                    } else if (canViewT3 && offer == null && item.kind != "community") {
                        SoftButton(
                            label = "打开 T3",
                            onClick = { onOpenDeviceT3(item.deviceId, item.link) },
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

/** 电脑发来的文件：接收、看进度、打开。 */
@Composable
private fun IncomingFileRow(item: MobilePushItem, offer: FileOffer, file: FileReceiveState?, repository: UBrainRepository) {
    val c = IosTheme.colors
    val context = LocalContext.current
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        when (file?.status) {
            FileReceiveStatus.RECEIVING -> Unit
            FileReceiveStatus.DONE -> SoftButton(label = "打开", onClick = { openReceivedFile(context, file) })
            FileReceiveStatus.FAILED -> SoftButton(label = "重试", onClick = { repository.receiveIncomingFile(item) })
            else -> SoftButton(label = "接收", onClick = { repository.receiveIncomingFile(item) })
        }
        Text(
            text = when (file?.status) {
                FileReceiveStatus.RECEIVING -> "正在接收 ${formatTransferBytes(file.received)} / ${formatTransferBytes(file.size)}"
                FileReceiveStatus.DONE -> ai.youbrain.mobile.net.savedPlaceLabel
                FileReceiveStatus.FAILED -> file.error ?: "接收失败"
                else -> formatTransferBytes(offer.size)
            },
            fontSize = 13.sp,
            color = c.text2,
        )
    }
}

/**
 * 打开收到的文件。安装包交给系统「下载」里点：直接拉起安装需要额外的「安装未知应用」权限。
 */
internal fun openReceivedFile(context: android.content.Context, file: FileReceiveState?) {
    val uri = file?.uri?.let(android.net.Uri::parse)
    val apk = file?.name?.endsWith(".apk", ignoreCase = true) == true
    // 安卓 9 及更早存在应用目录里，系统「下载」看不到，安装包也只能直接打开。
    val listed = android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q
    val view = if (uri == null || (apk && listed)) null else android.content.Intent(android.content.Intent.ACTION_VIEW)
        .setDataAndType(uri, file.mimeType ?: "*/*")
        .addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION or android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
    val downloads = android.content.Intent(android.app.DownloadManager.ACTION_VIEW_DOWNLOADS)
        .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
    if (listOfNotNull(view, downloads).none { runCatching { context.startActivity(it) }.isSuccess }) {
        android.widget.Toast.makeText(context, "没有能打开这个文件的应用，${ai.youbrain.mobile.net.savedPlaceLabel}", android.widget.Toast.LENGTH_LONG).show()
    }
}

@Composable
private fun PushBody(item: MobilePushItem, markdownMaxWidth: Dp) {
    if (item.body.isBlank()) return
    SelectionContainer {
        MarkdownContent(markdown = item.body, maxContentWidth = markdownMaxWidth, modifier = Modifier.fillMaxWidth())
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
