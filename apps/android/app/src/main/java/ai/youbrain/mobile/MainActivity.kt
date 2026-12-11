package ai.youbrain.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import ai.youbrain.mobile.data.ActiveTerminalTarget
import ai.youbrain.mobile.data.ConnectionState
import ai.youbrain.mobile.data.DeckMode
import ai.youbrain.mobile.net.AppTab
import ai.youbrain.mobile.service.RelayForegroundService
import ai.youbrain.mobile.ui.AgentScreen
import ai.youbrain.mobile.ui.InboxFilter
import ai.youbrain.mobile.ui.InboxLogic
import ai.youbrain.mobile.ui.OnboardingScreen
import ai.youbrain.mobile.ui.PushCenterScreen
import ai.youbrain.mobile.ui.RemoteDesktopScreen
import ai.youbrain.mobile.ui.SessionSegment
import ai.youbrain.mobile.ui.SessionsScreen
import ai.youbrain.mobile.ui.SettingsScreen
import ai.youbrain.mobile.ui.SettingsSection
import ai.youbrain.mobile.ui.SplitTerminalPicker
import ai.youbrain.mobile.ui.T3DeckScreen
import ai.youbrain.mobile.ui.TerminalLiveScreen
import ai.youbrain.mobile.ui.TerminalLogic
import ai.youbrain.mobile.ui.TodoLogic
import ai.youbrain.mobile.ui.TodoScreen
import ai.youbrain.mobile.ui.components.IosTabBar
import ai.youbrain.mobile.ui.components.RAIL_WIDTH
import ai.youbrain.mobile.ui.components.UNavRail
import ai.youbrain.mobile.ui.components.UPageHeader
import ai.youbrain.mobile.ui.components.isWideLayout
import ai.youbrain.mobile.ui.components.mainNavItems
import ai.youbrain.mobile.ui.theme.IosTheme
import ai.youbrain.mobile.ui.theme.ThemeMode
import ai.youbrain.mobile.ui.theme.UBrainTheme
import kotlinx.coroutines.delay

class MainActivity : ComponentActivity() {
    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
    private var pairingUriState by mutableStateOf<String?>(null)

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val cb = pendingFileCallback
        pendingFileCallback = null
        val uris = WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
        cb?.onReceiveValue(uris)
    }

    private val notifPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { _ -> }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // 统一开启 Edge-to-Edge，确保 Android 8–15 全版本通过 WindowInsets.ime 稳定上推输入区。
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val repo = (application as UBrainApp).repository
        handleIncomingIntent(intent, repo)

        setContent {
            val state by repo.uiState.collectAsState()
            UBrainTheme(themeMode = ThemeMode.fromId(state.themeMode)) {
                val iosColors = IosTheme.colors
                val view = LocalView.current
                if (!view.isInEditMode) {
                    SideEffect {
                        val window = this@MainActivity.window
                        // 各页面自己处理状态栏内边距，状态栏透明、导航栏跟随外围栏颜色
                        @Suppress("DEPRECATION")
                        window.statusBarColor = android.graphics.Color.TRANSPARENT
                        @Suppress("DEPRECATION")
                        window.navigationBarColor = iosColors.chromeBg.toArgb()
                        val controller = WindowCompat.getInsetsController(window, view)
                        controller.isAppearanceLightStatusBars = !iosColors.isDark
                        controller.isAppearanceLightNavigationBars = !iosColors.isDark
                    }
                }

                LaunchedEffect(state.enrolled, state.backgroundKeepAlive) {
                    if (state.enrolled) {
                        ensureNotificationPermission()
                        if (state.backgroundKeepAlive) {
                            runCatching { RelayForegroundService.start(this@MainActivity) }
                        } else {
                            RelayForegroundService.stop(this@MainActivity)
                        }
                    } else {
                        RelayForegroundService.stop(this@MainActivity)
                    }
                }

                if (!state.enrolled) {
                    OnboardingScreen(
                        defaultDeviceName = repo.identityStore.defaultDeviceName(),
                        initialPairingUri = pairingUriState,
                        onEnroll = { url, code, name -> repo.enroll(url, code, name) },
                    )
                } else {
                    MainTabsShell(
                        repository = repo,
                        onFileChooser = { cb, intent ->
                            pendingFileCallback?.onReceiveValue(null)
                            pendingFileCallback = cb
                            fileChooserLauncher.launch(intent)
                        },
                        onToggleBackgroundService = { enabled ->
                            if (enabled) {
                                runCatching { RelayForegroundService.start(this@MainActivity) }
                            } else {
                                RelayForegroundService.stop(this@MainActivity)
                            }
                        },
                        onUnenroll = {
                            RelayForegroundService.stop(this@MainActivity)
                            repo.unenroll()
                        },
                    )
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        (application as UBrainApp).repository.onAppForegrounded()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent, (application as UBrainApp).repository)
    }

    private fun handleIncomingIntent(intent: Intent?, repo: ai.youbrain.mobile.net.UBrainRepository) {
        if (intent == null) return
        val data = intent.data
        if (data != null && data.scheme == "ubrain" && data.host == "enroll") {
            pairingUriState = data.toString()
        }
        when (intent.getStringExtra(RelayForegroundService.EXTRA_TAB)) {
            "t3" -> repo.navigateTo(
                tab = AppTab.T3,
                deviceId = intent.getStringExtra(RelayForegroundService.EXTRA_DEVICE_ID),
                threadUrl = intent.getStringExtra(RelayForegroundService.EXTRA_THREAD_URL),
                deckMode = DeckMode.T3,
            )
            "terminal" -> {
                val rawPane = intent.getIntExtra(RelayForegroundService.EXTRA_TERMINAL_PANE, -1)
                repo.navigateTo(
                    tab = AppTab.T3,
                    deviceId = intent.getStringExtra(RelayForegroundService.EXTRA_DEVICE_ID),
                    deckMode = DeckMode.TERMINAL,
                    terminalPane = rawPane.takeIf { it >= 0 },
                )
            }
            "todos" -> repo.navigateTo(
                tab = AppTab.TODOS,
                deviceId = intent.getStringExtra(RelayForegroundService.EXTRA_DEVICE_ID),
            )
            "pushes" -> repo.navigateTo(AppTab.PUSHES)
            "settings" -> repo.navigateTo(AppTab.SETTINGS)
        }
    }

    private fun ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }
}

/**
 * 主界面外壳：收件箱（首页）/ 会话 / TODO / 主控 四个标签。
 * - 手机：底部标签栏；设置从收件箱右上角进入全屏页；T3、终端打开后全屏并隐藏标签栏。
 * - 折叠屏展开（宽 ≥ 600dp）：左侧导航栏 + 「列表 | 详情」两栏，导航栏 + 列表正好占半屏，详情从折痕处开始。
 * 选中项（标签、会话段、终端、消息、设置分区、TODO）都保存在这里，展开/合上时不丢。
 */
@Composable
private fun MainTabsShell(
    repository: ai.youbrain.mobile.net.UBrainRepository,
    onFileChooser: (ValueCallback<Array<Uri>>, Intent) -> Unit,
    onToggleBackgroundService: (Boolean) -> Unit,
    onUnenroll: () -> Unit,
) {
    val state by repository.uiState.collectAsState()
    val wide = isWideLayout()
    var currentTab by rememberSaveable { mutableStateOf(AppTab.PUSHES) }
    var sessionSegment by rememberSaveable { mutableStateOf(SessionSegment.TERMINAL) }
    var terminalDeviceFilter by rememberSaveable { mutableStateOf<String?>(null) }
    var preferredTerminalFilterSeq by remember { mutableLongStateOf(0L) }
    var targetT3ThreadUrl by remember { mutableStateOf<String?>(null) }
    var targetT3ThreadSeq by remember { mutableLongStateOf(0L) }
    var everOpenedT3 by remember { mutableStateOf(false) }
    var t3Open by rememberSaveable { mutableStateOf(false) }
    var t3SplitTerminal by rememberSaveable { mutableStateOf(false) }
    var splitTerminal by remember { mutableStateOf<ActiveTerminalTarget?>(null) }
    var remoteDesktopDeviceId by remember { mutableStateOf<String?>(null) }
    var activeTerminal by remember { mutableStateOf<ActiveTerminalTarget?>(null) }
    var terminalFullWidth by rememberSaveable { mutableStateOf(false) }
    var settingsOpen by rememberSaveable { mutableStateOf(false) }
    var settingsSection by rememberSaveable { mutableStateOf(SettingsSection.CONNECTION) }
    var inboxSelectedSeq by rememberSaveable { mutableStateOf<Long?>(null) }
    var todoSelectedKey by rememberSaveable { mutableStateOf<String?>(null) }

    fun selectTab(tab: AppTab) {
        settingsOpen = false
        if (tab == AppTab.T3 && currentTab == AppTab.T3) {
            // 再点一次「会话」从全屏 T3 回到会话列表
            t3Open = false
        }
        currentTab = tab
    }

    LaunchedEffect(state.navTarget) {
        val nav = state.navTarget ?: return@LaunchedEffect
        if (!nav.deviceId.isNullOrBlank()) {
            repository.selectDevice(nav.deviceId)
        }
        if (nav.tab == AppTab.SETTINGS) {
            settingsOpen = true
            return@LaunchedEffect
        }
        settingsOpen = false
        currentTab = nav.tab
        if (nav.tab == AppTab.T3) {
            if (nav.deckMode == DeckMode.TERMINAL) {
                sessionSegment = SessionSegment.TERMINAL
                t3Open = false
                val devId = nav.deviceId
                val pane = nav.terminalPane
                if (!devId.isNullOrBlank() && pane != null) {
                    val matchedSession = state.tty7Boards[devId]?.data?.sessions?.firstOrNull { it.pane == pane }
                    activeTerminal = ActiveTerminalTarget(
                        deviceId = devId,
                        pane = pane,
                        title = matchedSession?.let { TerminalLogic.sessionTitle(it) } ?: "终端 #$pane",
                    )
                } else if (!devId.isNullOrBlank()) {
                    terminalDeviceFilter = devId
                    preferredTerminalFilterSeq += 1L
                }
            } else {
                sessionSegment = SessionSegment.T3
                t3Open = true
                if (!nav.threadUrl.isNullOrBlank()) {
                    targetT3ThreadUrl = nav.threadUrl
                    targetT3ThreadSeq += 1L
                }
            }
        }
    }

    val t3Visible = t3Open && currentTab == AppTab.T3 && !settingsOpen && remoteDesktopDeviceId == null &&
        (wide || activeTerminal == null)

    LaunchedEffect(t3Visible) {
        if (t3Visible) everOpenedT3 = true
    }

    // 有可看 T3 的设备在线时提前在后台建好 T3 页面，切过去不用等
    val hasOnlineViewT3 = state.connectionState == ConnectionState.OK &&
        state.relayState.devices.any {
            it.id != state.deviceId && it.online && it.enrolled == true &&
                (it.dispatch?.viewT3 == true || it.dispatch?.remoteDesktop == true)
        }
    LaunchedEffect(hasOnlineViewT3) {
        if (hasOnlineViewT3 && !everOpenedT3) {
            delay(2_500L)
            everOpenedT3 = true
        }
    }

    // 收件箱是首页：停在收件箱时自动清掉未读
    LaunchedEffect(currentTab, state.unreadPushCount, settingsOpen) {
        if (currentTab == AppTab.PUSHES && !settingsOpen && state.unreadPushCount > 0) {
            repository.markPushesRead()
        }
    }

    val todoReviewCount = remember(state.todoBoards) {
        TodoLogic.totalReviewCount(state.todoBoards.mapValues { it.value.board })
    }
    val inboxNeedCount = remember(state.pushes, state.tty7Boards) {
        InboxLogic.buildSections(state.pushes, state.tty7Boards, System.currentTimeMillis(), InboxFilter.NEED).need.size
    }
    val navItems = mainNavItems(inboxBadge = inboxNeedCount, todoBadge = todoReviewCount)

    val managedDevices = remember(state.relayState.devices, state.deviceId, state.deviceAliases) {
        repository.managedDevices()
    }
    val activeT3DeviceId = remember(state.selectedDeviceId, state.agent.masterDeviceId, managedDevices) {
        TodoLogic.resolveActiveDeviceId(state.selectedDeviceId, managedDevices, state.agent.masterDeviceId)
    }
    val activeRdDevice = remember(remoteDesktopDeviceId, state.relayState.devices) {
        val id = remoteDesktopDeviceId ?: return@remember null
        state.relayState.devices.firstOrNull { it.id == id }
    }
    fun deviceNameOf(id: String): String {
        val dev = state.relayState.devices.firstOrNull { it.id == id }
        return if (dev != null) state.displayName(dev) else id
    }

    val openDeviceT3: (String, String?) -> Unit = { devId, threadUrl ->
        repository.selectDevice(devId)
        if (!threadUrl.isNullOrBlank()) {
            targetT3ThreadUrl = threadUrl
            targetT3ThreadSeq += 1L
        }
        settingsOpen = false
        sessionSegment = SessionSegment.T3
        currentTab = AppTab.T3
        t3Open = true
        if (!wide) activeTerminal = null
    }
    val openDeviceTerminal: (String, Int?, String) -> Unit = { devId, pane, title ->
        repository.selectDevice(devId)
        settingsOpen = false
        currentTab = AppTab.T3
        sessionSegment = SessionSegment.TERMINAL
        t3Open = false
        if (pane != null) {
            activeTerminal = ActiveTerminalTarget(deviceId = devId, pane = pane, title = title)
        } else {
            terminalDeviceFilter = devId
            preferredTerminalFilterSeq += 1L
        }
    }

    // 并排终端时确保这台设备的终端列表是新的
    LaunchedEffect(t3SplitTerminal, t3Visible, activeT3DeviceId, wide) {
        val devId = activeT3DeviceId ?: return@LaunchedEffect
        if (wide && t3Visible && t3SplitTerminal) {
            repository.loadTty7Sessions(devId, silent = state.tty7Boards[devId]?.data != null)
        }
    }

    val isImeVisible = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    val c = IosTheme.colors
    val halfWidth = (LocalConfiguration.current.screenWidthDp / 2).dp

    // 手机上全屏 T3、设置页按返回键回上一层（T3 网页能后退时由 T3 页自己先处理）
    BackHandler(enabled = !wide && settingsOpen) { settingsOpen = false }
    BackHandler(enabled = t3Visible) { t3Open = false }

    val tabContent: @Composable () -> Unit = {
        when (currentTab) {
            AppTab.PUSHES -> PushCenterScreen(
                state = state,
                repository = repository,
                wide = wide,
                todoReviewCount = todoReviewCount,
                selectedSeq = inboxSelectedSeq,
                onSelectSeq = { inboxSelectedSeq = it },
                onOpenSettings = { settingsOpen = true },
                onOpenTodos = { selectTab(AppTab.TODOS) },
                onOpenDeviceT3 = openDeviceT3,
                onOpenDeviceTerminal = openDeviceTerminal,
            )
            AppTab.T3 -> SessionsScreen(
                state = state,
                repository = repository,
                wide = wide,
                segment = sessionSegment,
                onSegmentChange = { sessionSegment = it },
                terminalDeviceFilter = terminalDeviceFilter,
                onTerminalDeviceFilterChange = { terminalDeviceFilter = it },
                preferredFilterSeq = preferredTerminalFilterSeq,
                activeTerminal = activeTerminal,
                onOpenTerminal = { activeTerminal = it },
                onCloseTerminal = {
                    activeTerminal = null
                    terminalFullWidth = false
                },
                terminalFullWidth = terminalFullWidth,
                onToggleTerminalFullWidth = { terminalFullWidth = !terminalFullWidth },
                onOpenT3 = { devId -> openDeviceT3(devId, null) },
                onOpenRemoteDesktop = { dev -> remoteDesktopDeviceId = dev.id },
            )
            AppTab.TODOS -> Column(modifier = Modifier.fillMaxSize().then(if (wide) Modifier.statusBarsPadding() else Modifier)) {
                if (!wide) {
                    UPageHeader(title = "TODO")
                }
                TodoScreen(
                    state = state,
                    repository = repository,
                    isVisibleTab = true,
                    onOpenDeviceT3 = openDeviceT3,
                    wide = wide,
                    selectedTaskKey = todoSelectedKey,
                    onSelectTaskKey = { todoSelectedKey = it },
                )
            }
            AppTab.AGENT -> Box(modifier = Modifier.fillMaxSize().statusBarsPadding()) {
                AgentScreen(
                    state = state,
                    repository = repository,
                    onOpenDeviceT3 = openDeviceT3,
                    wide = wide,
                )
            }
            AppTab.SETTINGS -> Unit
        }
    }

    Box(modifier = Modifier.fillMaxSize().background(c.groupedBg)) {
        // T3 页面池常驻且始终在组合树同一位置，切标签、展开/合上都不重新加载已打开的 T3
        if (everOpenedT3) {
            val t3Modifier = when {
                !wide -> Modifier.fillMaxSize().navigationBarsPadding()
                t3SplitTerminal -> Modifier
                    .padding(start = RAIL_WIDTH)
                    .width((halfWidth - RAIL_WIDTH).coerceAtLeast(240.dp))
                    .fillMaxHeight()
                    .navigationBarsPadding()
                else -> Modifier.padding(start = RAIL_WIDTH).fillMaxSize().navigationBarsPadding()
            }
            T3DeckScreen(
                state = state,
                repository = repository,
                isVisibleTab = t3Visible,
                preferredThreadUrl = targetT3ThreadUrl,
                preferredThreadSeq = targetT3ThreadSeq,
                onFileChooser = onFileChooser,
                onJumpSettings = {
                    settingsSection = SettingsSection.SECURITY
                    settingsOpen = true
                },
                onOpenRemoteDesktop = { dev -> remoteDesktopDeviceId = dev.id },
                modifier = t3Modifier,
                onBack = { t3Open = false },
                onOpenDeviceTerminal = { devId ->
                    if (wide) {
                        t3SplitTerminal = true
                    } else {
                        openDeviceTerminal(devId, null, "")
                    }
                },
                splitTerminal = t3SplitTerminal,
                onToggleSplitTerminal = if (wide) {
                    { t3SplitTerminal = !t3SplitTerminal }
                } else {
                    null
                },
            )
        }

        if (wide) {
            Row(modifier = Modifier.fillMaxSize()) {
                UNavRail(
                    currentTab = currentTab,
                    items = navItems,
                    settingsSelected = settingsOpen,
                    onSelectTab = { selectTab(it) },
                    onOpenSettings = { settingsOpen = true },
                )
                Box(modifier = Modifier.weight(1f).fillMaxHeight()) {
                    when {
                        settingsOpen -> Box(modifier = Modifier.fillMaxSize().background(c.groupedBg)) {
                            SettingsScreen(
                                state = state,
                                repository = repository,
                                onToggleBackgroundService = onToggleBackgroundService,
                                onUnenroll = onUnenroll,
                                wide = true,
                                selectedSection = settingsSection,
                                onSelectSection = { settingsSection = it },
                            )
                        }
                        t3Visible -> if (t3SplitTerminal) {
                            // T3 占左半屏（到折痕），右半屏并排一个终端
                            Row(modifier = Modifier.fillMaxSize()) {
                                Spacer(modifier = Modifier.width((halfWidth - RAIL_WIDTH).coerceAtLeast(240.dp)))
                                Box(modifier = Modifier.width(1.dp).fillMaxHeight().background(c.border))
                                Box(
                                    modifier = Modifier
                                        .weight(1f)
                                        .fillMaxHeight()
                                        .background(c.chromeBg)
                                        .navigationBarsPadding(),
                                ) {
                                    val devId = activeT3DeviceId
                                    val split = splitTerminal?.takeIf { it.deviceId == devId }
                                    if (devId == null) {
                                        Spacer(modifier = Modifier.fillMaxSize())
                                    } else if (split == null) {
                                        SplitTerminalPicker(state = state, deviceId = devId, onPick = { splitTerminal = it })
                                    } else {
                                        androidx.compose.runtime.key(split.deviceId, split.pane) {
                                            Box(modifier = Modifier.fillMaxSize().statusBarsPadding()) {
                                                TerminalLiveScreen(
                                                    target = split,
                                                    deviceDisplayName = deviceNameOf(split.deviceId),
                                                    relayConnectionState = state.connectionState,
                                                    repository = repository,
                                                    onClose = { splitTerminal = null },
                                                    embedded = true,
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        } else {
                            Spacer(modifier = Modifier.fillMaxSize())
                        }
                        else -> Box(modifier = Modifier.fillMaxSize().background(c.groupedBg).imePadding()) {
                            tabContent()
                        }
                    }
                }
            }
        } else if (!t3Visible) {
            Column(modifier = Modifier.fillMaxSize().background(c.groupedBg)) {
                Box(modifier = Modifier.weight(1f).fillMaxWidth().imePadding()) {
                    tabContent()
                }
                if (!isImeVisible) {
                    IosTabBar(
                        currentTab = currentTab,
                        items = navItems,
                        onSelectTab = { selectTab(it) },
                    )
                }
            }
        }

        // 手机：终端全屏页（隐藏标签栏）
        if (!wide && activeTerminal != null && !settingsOpen) {
            val currentTerminal = activeTerminal!!
            val dev = state.relayState.devices.firstOrNull { it.id == currentTerminal.deviceId }
            androidx.compose.runtime.key(currentTerminal.deviceId, currentTerminal.pane) {
                Box(modifier = Modifier.fillMaxSize().background(c.chromeBg)) {
                    TerminalLiveScreen(
                        target = currentTerminal,
                        deviceDisplayName = deviceNameOf(currentTerminal.deviceId),
                        relayConnectionState = state.connectionState,
                        repository = repository,
                        onClose = { activeTerminal = null },
                        onOpenDeviceT3 = if (dev?.dispatch?.viewT3 == true) {
                            { openDeviceT3(currentTerminal.deviceId, null) }
                        } else {
                            null
                        },
                    )
                }
            }
        }

        // 手机：设置全屏页
        if (!wide && settingsOpen) {
            Box(modifier = Modifier.fillMaxSize().background(c.groupedBg)) {
                SettingsScreen(
                    state = state,
                    repository = repository,
                    onToggleBackgroundService = onToggleBackgroundService,
                    onUnenroll = onUnenroll,
                    wide = false,
                    onBack = { settingsOpen = false },
                )
            }
        }

        if (activeRdDevice != null) {
            RemoteDesktopScreen(
                device = activeRdDevice,
                displayName = state.displayName(activeRdDevice),
                repository = repository,
                onClose = { remoteDesktopDeviceId = null },
            )
        }
    }
}
