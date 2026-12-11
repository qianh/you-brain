package ai.youbrain.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.youbrain.mobile.data.ActiveTerminalTarget
import ai.youbrain.mobile.data.RelayDevice
import ai.youbrain.mobile.net.AppUiState
import ai.youbrain.mobile.net.UBrainRepository
import ai.youbrain.mobile.ui.components.IosIcons
import ai.youbrain.mobile.ui.components.IosSegmentedControl
import ai.youbrain.mobile.ui.components.UBottomSheet
import ai.youbrain.mobile.ui.components.UCard
import ai.youbrain.mobile.ui.components.UPageHeader
import ai.youbrain.mobile.ui.components.USheetOption
import ai.youbrain.mobile.ui.components.foldListWidth
import ai.youbrain.mobile.ui.theme.IosTheme

/** 「会话」页的三段：T3 / 终端 / 桌面。 */
enum class SessionSegment(val id: String, val label: String) {
    T3("t3", "T3"),
    TERMINAL("term", "终端"),
    DESKTOP("desk", "桌面"),
}

/**
 * 设备选择底部弹层（会话页、T3 全屏页共用）。
 * includeAll 为 true 时第一项是「全部设备」，选中它回调 null。
 */
@Composable
fun DevicePickerSheet(
    title: String,
    state: AppUiState,
    devices: List<RelayDevice>,
    selectedId: String?,
    onPick: (String?) -> Unit,
    onDismiss: () -> Unit,
    subtitle: String? = null,
    includeAll: Boolean = false,
    allSubtitle: String? = null,
    subtitleOf: (RelayDevice) -> String = { if (it.online) "在线" else "离线" },
    enabledOf: (RelayDevice) -> Boolean = { true },
    onRename: ((RelayDevice) -> Unit)? = null,
) {
    val c = IosTheme.colors
    UBottomSheet(title = title, subtitle = subtitle, onDismiss = onDismiss) {
        if (includeAll) {
            USheetOption(
                title = "全部设备",
                subtitle = allSubtitle,
                selected = selectedId == null,
                dot = null,
                onClick = { onPick(null) },
            )
        }
        devices.forEach { dev ->
            USheetOption(
                title = state.displayName(dev),
                subtitle = subtitleOf(dev),
                selected = dev.id == selectedId,
                dot = if (dev.online) c.success else c.secondaryLabel,
                enabled = enabledOf(dev),
                onClick = { onPick(dev.id) },
                extra = onRename?.let { rename ->
                    {
                        Box(
                            modifier = Modifier
                                .size(36.dp)
                                .clip(CircleShape)
                                .clickable { rename(dev) },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(IosIcons.Pencil, contentDescription = "改名", tint = c.text2, modifier = Modifier.size(15.dp))
                        }
                    }
                },
            )
        }
    }
}

/**
 * 「会话」页：T3 / 终端 / 桌面 三段切换，设备在顶部胶囊里用底部弹层切换。
 * 宽屏时是「列表 | 详情」两栏：终端段右侧是实时终端（可全宽），T3 段点设备后 T3 铺满，桌面段右侧是协同入口。
 * 选中的段、设备、终端都由外层保存，展开/合上不丢。
 */
@Composable
fun SessionsScreen(
    state: AppUiState,
    repository: UBrainRepository,
    wide: Boolean,
    segment: SessionSegment,
    onSegmentChange: (SessionSegment) -> Unit,
    terminalDeviceFilter: String?,
    onTerminalDeviceFilterChange: (String?) -> Unit,
    preferredFilterSeq: Long,
    activeTerminal: ActiveTerminalTarget?,
    onOpenTerminal: (ActiveTerminalTarget) -> Unit,
    onCloseTerminal: () -> Unit,
    terminalFullWidth: Boolean,
    onToggleTerminalFullWidth: () -> Unit,
    onOpenT3: (deviceId: String) -> Unit,
    onOpenRemoteDesktop: (RelayDevice) -> Unit,
) {
    val c = IosTheme.colors
    val devices = remember(state.relayState.devices, state.deviceId, state.deviceAliases) {
        repository.managedDevices()
    }
    val activeDeviceId = remember(state.selectedDeviceId, state.agent.masterDeviceId, devices) {
        TodoLogic.resolveActiveDeviceId(state.selectedDeviceId, devices, state.agent.masterDeviceId)
    }
    var showSheet by remember { mutableStateOf(false) }
    var renameDevice by remember { mutableStateOf<RelayDevice?>(null) }
    val terminalWaiting = remember(state.tty7Boards) { TerminalLogic.totalWaitingCount(state.tty7Boards) }

    val pillDeviceId = if (segment == SessionSegment.TERMINAL) terminalDeviceFilter else activeDeviceId
    val pillDevice = devices.firstOrNull { it.id == pillDeviceId }
    val pillLabel = pillDevice?.let { state.displayName(it) } ?: if (segment == SessionSegment.TERMINAL) "全部设备" else "选择设备"

    fun sessionSubtitle(dev: RelayDevice): String {
        if (!dev.online) return "离线"
        if (dev.dispatch?.viewT3 != true) return if (dev.dispatch?.remoteDesktop == true) "仅桌面画面协同" else "未开放远程查看"
        val sessions = state.tty7Boards[dev.id]?.data?.sessions.orEmpty()
        val waiting = sessions.count { !it.hibernated && it.status == "waiting" }
        return when {
            sessions.isEmpty() -> "在线"
            waiting > 0 -> "${sessions.size} 个终端会话 · $waiting 个待回复"
            else -> "${sessions.size} 个终端会话"
        }
    }

    val header: @Composable () -> Unit = {
        UPageHeader(
            title = "会话",
            compact = wide,
            trailing = {
                Row(
                    modifier = Modifier
                        .height(36.dp)
                        .widthIn(max = 200.dp)
                        .clip(CircleShape)
                        .background(c.s2)
                        .clickable { showSheet = true }
                        .padding(horizontal = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(if (pillDevice == null) c.accent else if (pillDevice.online) c.success else c.secondaryLabel),
                    )
                    Text(
                        text = pillLabel,
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.Medium,
                        color = c.label,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    Icon(IosIcons.ChevronDown, contentDescription = "切换设备", tint = c.text2, modifier = Modifier.size(11.dp))
                }
            },
        )
    }
    val segs: @Composable () -> Unit = {
        IosSegmentedControl(
            items = SessionSegment.entries.map { seg ->
                seg.id to if (seg == SessionSegment.TERMINAL && terminalWaiting > 0) "终端 $terminalWaiting" else seg.label
            },
            selectedKey = segment.id,
            onSelect = { key -> SessionSegment.entries.firstOrNull { it.id == key }?.let(onSegmentChange) },
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = if (wide) 16.dp else 20.dp, end = 16.dp, top = 2.dp, bottom = 10.dp),
        )
    }

    val listContent: @Composable () -> Unit = {
        Column(modifier = Modifier.fillMaxSize()) {
            header()
            segs()
            Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                when (segment) {
                    SessionSegment.TERMINAL -> TerminalDeckScreen(
                        state = state,
                        repository = repository,
                        isVisibleTab = true,
                        preferredFilterDeviceId = terminalDeviceFilter,
                        preferredFilterSeq = preferredFilterSeq,
                        onOpenTerminal = onOpenTerminal,
                        onOpenRemoteDesktop = onOpenRemoteDesktop,
                        useExternalFilter = true,
                        externalFilterDeviceId = terminalDeviceFilter,
                        highlightTarget = if (wide) activeTerminal else null,
                    )
                    SessionSegment.T3 -> DeviceEntryList(
                        state = state,
                        devices = devices,
                        hint = if (wide) "展开时 T3 铺满屏幕，可再并排一个终端" else "点设备全屏打开它的 T3；切回来不重新加载",
                        isAvailable = { it.online && it.dispatch?.viewT3 == true },
                        subtitleOf = { dev ->
                            when {
                                !dev.online -> "离线"
                                dev.dispatch?.viewT3 != true -> "未开放 T3 查看"
                                else -> sessionSubtitle(dev)
                            }
                        },
                        highlightId = if (wide) activeDeviceId else null,
                        emptyText = "暂无开放 T3 的设备。请在电脑端 U-Brain「设置 → 接入 → 跨设备派活」开启「允许查看本机 T3」，并对本手机点击「信任此设备」。",
                        onClick = { dev ->
                            repository.selectDevice(dev.id)
                            onOpenT3(dev.id)
                        },
                    )
                    SessionSegment.DESKTOP -> DeviceEntryList(
                        state = state,
                        devices = devices,
                        hint = "桌面画面协同：横屏全屏显示，手势与触控板一致",
                        isAvailable = { it.online && it.dispatch?.remoteDesktop == true },
                        subtitleOf = { dev ->
                            when {
                                !dev.online -> "离线"
                                dev.dispatch?.remoteDesktop != true -> "未开启桌面画面协同"
                                else -> "已开启桌面画面协同"
                            }
                        },
                        highlightId = if (wide) activeDeviceId else null,
                        emptyText = "暂无开启桌面画面协同的设备。请在电脑端 U-Brain「设置 → 接入 → 跨设备派活」开启「允许桌面画面协同」。",
                        onClick = { dev ->
                            repository.selectDevice(dev.id)
                            if (!wide) onOpenRemoteDesktop(dev)
                        },
                    )
                }
            }
        }
    }

    if (!wide) {
        Box(modifier = Modifier.fillMaxSize().background(c.groupedBg)) { listContent() }
    } else {
        val showList = !(segment == SessionSegment.TERMINAL && terminalFullWidth && activeTerminal != null)
        Row(modifier = Modifier.fillMaxSize().background(c.groupedBg)) {
            if (showList) {
                Box(modifier = Modifier.width(foldListWidth()).fillMaxHeight()) { listContent() }
                Box(modifier = Modifier.width(1.dp).fillMaxHeight().background(c.border))
            }
            Box(modifier = Modifier.weight(1f).fillMaxHeight().background(c.cardBg)) {
                when (segment) {
                    SessionSegment.TERMINAL -> {
                        val target = activeTerminal
                        if (target == null) {
                            DetailPlaceholder(
                                title = "在左侧选一个终端会话",
                                body = "这里会实时显示终端画面；识别到选择题时可以直接点按钮回复。",
                            )
                        } else {
                            val dev = devices.firstOrNull { it.id == target.deviceId }
                            androidx.compose.runtime.key(target.deviceId, target.pane) {
                                Box(modifier = Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
                                    TerminalLiveScreen(
                                        target = target,
                                        deviceDisplayName = dev?.let { state.displayName(it) } ?: target.deviceId,
                                        relayConnectionState = state.connectionState,
                                        repository = repository,
                                        onClose = onCloseTerminal,
                                        embedded = true,
                                        showBack = false,
                                        fullWidth = terminalFullWidth,
                                        onToggleFullWidth = onToggleTerminalFullWidth,
                                        onOpenDeviceT3 = if (dev?.dispatch?.viewT3 == true) {
                                            { onOpenT3(target.deviceId) }
                                        } else {
                                            null
                                        },
                                        subtitlePrefix = TerminalLogic.projectName(
                                            state.tty7Boards[target.deviceId]?.data?.sessions
                                                ?.firstOrNull { it.pane == target.pane }?.cwd.orEmpty(),
                                        ).takeIf { it.isNotBlank() },
                                    )
                                }
                            }
                        }
                    }
                    SessionSegment.T3 -> {
                        val dev = devices.firstOrNull { it.id == activeDeviceId && it.online && it.dispatch?.viewT3 == true }
                            ?: devices.firstOrNull { it.online && it.dispatch?.viewT3 == true }
                        DetailPlaceholder(
                            title = "在左侧选一台设备",
                            body = "T3 会铺满整个展开屏，需要时可以在右半屏并排一个终端。",
                            actionLabel = dev?.let { "打开 ${state.displayName(it)} 的 T3" },
                            onAction = dev?.let { d ->
                                {
                                    repository.selectDevice(d.id)
                                    onOpenT3(d.id)
                                }
                            },
                        )
                    }
                    SessionSegment.DESKTOP -> {
                        val dev = devices.firstOrNull { it.id == activeDeviceId && it.dispatch?.remoteDesktop == true }
                            ?: devices.firstOrNull { it.online && it.dispatch?.remoteDesktop == true }
                        if (dev == null) {
                            DetailPlaceholder(title = "暂无可协同的桌面", body = "在电脑端开启「允许桌面画面协同」后会出现在左侧。")
                        } else {
                            DetailPlaceholder(
                                title = "${state.displayName(dev)} 桌面",
                                body = if (dev.online) {
                                    "进入后横屏全屏显示，手势与 Mac 触控板一致；60fps，局域网直连。"
                                } else {
                                    "设备当前离线，上线后可进入桌面画面协同。"
                                },
                                actionLabel = if (dev.online) "进入桌面画面协同" else null,
                                onAction = if (dev.online) {
                                    { onOpenRemoteDesktop(dev) }
                                } else {
                                    null
                                },
                            )
                        }
                    }
                }
            }
        }
    }

    if (showSheet) {
        val isTerm = segment == SessionSegment.TERMINAL
        DevicePickerSheet(
            title = "选择设备",
            state = state,
            devices = devices,
            selectedId = pillDeviceId,
            includeAll = isTerm,
            allSubtitle = "跨设备查看全部终端会话",
            subtitleOf = { dev -> sessionSubtitle(dev) },
            onPick = { id ->
                showSheet = false
                if (isTerm) {
                    onTerminalDeviceFilterChange(id)
                    if (id != null) repository.selectDevice(id)
                } else if (id != null) {
                    repository.selectDevice(id)
                    val dev = devices.firstOrNull { it.id == id }
                    if (segment == SessionSegment.T3 && dev?.online == true && dev.dispatch?.viewT3 == true) {
                        onOpenT3(id)
                    }
                }
            },
            onRename = { dev ->
                showSheet = false
                renameDevice = dev
            },
            onDismiss = { showSheet = false },
        )
    }

    renameDevice?.let { dev ->
        RenameDeviceDialog(
            rawName = dev.name,
            currentDisplayName = state.displayName(dev),
            isSelf = false,
            hasAlias = state.hasCustomAlias(dev.id),
            onConfirm = { newName ->
                repository.renameDevice(dev.id, newName)
                renameDevice = null
            },
            onReset = {
                repository.renameDevice(dev.id, "")
                renameDevice = null
            },
            onDismiss = { renameDevice = null },
        )
    }
}

@Composable
private fun DeviceEntryList(
    state: AppUiState,
    devices: List<RelayDevice>,
    hint: String,
    isAvailable: (RelayDevice) -> Boolean,
    subtitleOf: (RelayDevice) -> String,
    highlightId: String?,
    emptyText: String,
    onClick: (RelayDevice) -> Unit,
) {
    val c = IosTheme.colors
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item(key = "hint") {
            Text(hint, fontSize = 13.sp, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp))
        }
        if (devices.none(isAvailable)) {
            item(key = "empty") {
                UCard {
                    Text(emptyText, fontSize = 13.5.sp, lineHeight = 19.sp, color = c.secondaryLabel)
                }
            }
        }
        items(devices, key = { it.id }) { dev ->
            val available = isAvailable(dev)
            UCard(
                highlight = dev.id == highlightId && available,
                onClick = if (available) {
                    { onClick(dev) }
                } else {
                    null
                },
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 14.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Box(
                        modifier = Modifier
                            .size(9.dp)
                            .clip(CircleShape)
                            .background(if (dev.online) c.success else c.secondaryLabel),
                    )
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = state.displayName(dev),
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = if (available) c.label else c.secondaryLabel,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = subtitleOf(dev),
                            fontSize = 12.5.sp,
                            color = c.secondaryLabel,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(top = 2.dp),
                        )
                    }
                    if (available) {
                        Icon(IosIcons.ChevronRight, contentDescription = null, tint = c.secondaryLabel, modifier = Modifier.size(14.dp))
                    }
                }
            }
        }
    }
}

/** 宽屏右侧的空状态 / 入口卡片。 */
@Composable
internal fun DetailPlaceholder(
    title: String,
    body: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    val c = IosTheme.colors
    Box(modifier = Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
        Column(
            modifier = Modifier.widthIn(max = 420.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(title, fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = c.label, textAlign = TextAlign.Center)
            Text(body, fontSize = 14.sp, lineHeight = 20.sp, color = c.secondaryLabel, textAlign = TextAlign.Center)
            if (actionLabel != null && onAction != null) {
                Spacer(modifier = Modifier.height(6.dp))
                Box(
                    modifier = Modifier
                        .height(46.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .background(c.accent)
                        .clickable(onClick = onAction)
                        .padding(horizontal = 22.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(actionLabel, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = Color.White)
                }
            }
        }
    }
}

/** 并排终端：T3 右半屏还没选会话时，列出这台设备的终端会话供选择。 */
@Composable
internal fun SplitTerminalPicker(
    state: AppUiState,
    deviceId: String,
    onPick: (ActiveTerminalTarget) -> Unit,
) {
    val c = IosTheme.colors
    val sessions = remember(state.tty7Boards, deviceId) {
        state.tty7Boards[deviceId]?.data?.sessions.orEmpty().sortedBy { TerminalLogic.statusRank(it.status, it.hibernated) }
    }
    Column(modifier = Modifier.fillMaxSize().background(c.groupedBg).statusBarsPadding().padding(16.dp)) {
        Text("选一个终端并排显示", fontSize = 17.sp, fontWeight = FontWeight.SemiBold, color = c.label)
        Spacer(modifier = Modifier.height(10.dp))
        if (sessions.isEmpty()) {
            Text("这台设备暂时没有终端会话。", fontSize = 13.5.sp, color = c.secondaryLabel)
        }
        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            items(sessions, key = { it.pane }) { s ->
                val waiting = !s.hibernated && s.status == "waiting"
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(c.cardBg)
                        .border(1.dp, if (waiting) c.warnBorder else c.border, RoundedCornerShape(14.dp))
                        .clickable { onPick(ActiveTerminalTarget(deviceId, s.pane, TerminalLogic.sessionTitle(s))) }
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(modifier = Modifier.size(8.dp).clip(CircleShape).background(if (waiting) c.warn else c.success))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(TerminalLogic.sessionTitle(s), fontSize = 14.5.sp, color = c.label, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(
                            "${TerminalLogic.projectName(s.cwd)} · ${TerminalLogic.statusLabel(s.status, s.hibernated)}",
                            fontSize = 12.sp,
                            color = c.secondaryLabel,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}
