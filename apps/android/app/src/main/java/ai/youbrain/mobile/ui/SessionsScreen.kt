package ai.youbrain.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.youbrain.mobile.data.RelayDevice
import ai.youbrain.mobile.net.AppUiState
import ai.youbrain.mobile.net.UBrainRepository
import ai.youbrain.mobile.ui.components.IosIcons
import ai.youbrain.mobile.ui.components.IosSegmentedControl
import ai.youbrain.mobile.ui.components.UBottomSheet
import ai.youbrain.mobile.ui.components.UCard
import ai.youbrain.mobile.ui.components.UPageHeader
import ai.youbrain.mobile.ui.components.USheetOption
import ai.youbrain.mobile.ui.theme.IosTheme

/** 「会话」页的两段：T3 / 桌面。 */
enum class SessionSegment(val id: String, val label: String) {
    T3("t3", "T3"),
    DESKTOP("desk", "桌面"),
}

/**
 * 设备选择底部弹层（会话页、T3 全屏页共用）。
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
    subtitleOf: (RelayDevice) -> String = { if (it.online) "在线" else "离线" },
    enabledOf: (RelayDevice) -> Boolean = { true },
    onRename: ((RelayDevice) -> Unit)? = null,
) {
    val c = IosTheme.colors
    UBottomSheet(title = title, subtitle = subtitle, onDismiss = onDismiss) {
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
 * 「会话」页：T3 和桌面切换，设备在顶部胶囊里用底部弹层切换。
 * 折叠屏展开时同样是单栏列表；点开 T3、桌面后由外层全屏显示。
 * 选中的段、设备由外层保存，展开/合上不丢。
 */
@Composable
fun SessionsScreen(
    state: AppUiState,
    repository: UBrainRepository,
    segment: SessionSegment,
    onSegmentChange: (SessionSegment) -> Unit,
    onOpenT3: (deviceId: String) -> Unit,
    onOpenRemoteDesktop: (RelayDevice, String) -> Unit,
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

    val pillDevice = devices.firstOrNull { it.id == activeDeviceId }
    val pillLabel = pillDevice?.let { state.displayName(it) } ?: "选择设备"

    fun sessionSubtitle(dev: RelayDevice): String {
        if (!dev.online) return "离线"
        if (dev.dispatch?.viewT3 != true) return if (dev.dispatch?.remoteDesktop == true) "仅桌面画面协同" else "未开放远程查看"
        return "在线"
    }

    val header: @Composable () -> Unit = {
        UPageHeader(
            title = "会话",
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
            items = SessionSegment.entries.map { it.id to it.label },
            selectedKey = segment.id,
            onSelect = { key -> SessionSegment.entries.firstOrNull { it.id == key }?.let(onSegmentChange) },
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 20.dp, end = 16.dp, top = 2.dp, bottom = 10.dp),
        )
    }

    var desktopMode by remember { mutableStateOf("control") }
    val listContent: @Composable () -> Unit = {
        Column(modifier = Modifier.fillMaxSize()) {
            header()
            segs()
            if (segment == SessionSegment.DESKTOP) {
                IosSegmentedControl(
                    items = listOf("control" to "直接控制", "view" to "仅观看", "files" to "文件"),
                    selectedKey = desktopMode,
                    onSelect = { desktopMode = it },
                    modifier = Modifier.fillMaxWidth().padding(start = 20.dp, end = 16.dp, bottom = 10.dp),
                )
            }
            Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                when (segment) {
                    SessionSegment.T3 -> DeviceEntryList(
                        state = state,
                        devices = devices,
                        hint = "点设备全屏打开它的 T3；切回来不重新加载",
                        isAvailable = { it.online && it.dispatch?.viewT3 == true },
                        subtitleOf = { dev ->
                            when {
                                !dev.online -> "离线"
                                dev.dispatch?.viewT3 != true -> "未开放 T3 查看"
                                else -> sessionSubtitle(dev)
                            }
                        },
                        emptyText = "暂无开放 T3 的设备。请在电脑端 U-Brain「设置 → 接入 → 跨设备派活」开启「允许查看本机 T3」，并对本手机点击「信任此设备」。",
                        onClick = { dev ->
                            repository.selectDevice(dev.id)
                            onOpenT3(dev.id)
                        },
                    )
                    SessionSegment.DESKTOP -> DeviceEntryList(
                        state = state,
                        devices = devices,
                        hint = when (desktopMode) {
                            "files" -> "共享目录 · 下载/U-Brain"
                            "view" -> "仅观看 · 不同步键鼠和剪贴板"
                            else -> "远程桌面"
                        },
                        isAvailable = { it.online && it.dispatch?.remoteDesktop == true },
                        subtitleOf = { dev ->
                            when {
                                !dev.online -> "离线"
                                dev.dispatch?.remoteDesktop != true -> "未开启桌面画面协同"
                                else -> "已开启桌面画面协同"
                            }
                        },
                        emptyText = "暂无开启桌面画面协同的设备。请在电脑端 U-Brain「设置 → 接入 → 跨设备派活」开启「允许桌面画面协同」。",
                        onClick = { dev ->
                            repository.selectDevice(dev.id)
                            onOpenRemoteDesktop(dev, desktopMode)
                        },
                    )
                }
            }
        }
    }

    Box(modifier = Modifier.fillMaxSize().background(c.groupedBg)) { listContent() }

    if (showSheet) {
        DevicePickerSheet(
            title = "选择设备",
            state = state,
            devices = devices,
            selectedId = activeDeviceId,
            subtitleOf = { dev -> sessionSubtitle(dev) },
            onPick = { id ->
                showSheet = false
                if (id != null) {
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
