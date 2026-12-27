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
import androidx.core.content.IntentCompat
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
import ai.youbrain.mobile.ui.SplitTerminalPicker
import ai.youbrain.mobile.ui.T3DeckScreen
import ai.youbrain.mobile.ui.TerminalLiveScreen
import ai.youbrain.mobile.ui.TerminalLogic
import ai.youbrain.mobile.ui.TodoLogic
import ai.youbrain.mobile.ui.TodoScreen
import ai.youbrain.mobile.ui.components.IosTabBar
import ai.youbrain.mobile.ui.components.UPageHeader
import ai.youbrain.mobile.ui.components.isWideLayout
import ai.youbrain.mobile.ui.components.mainNavItems
import ai.youbrain.mobile.ui.theme.IosTheme
import ai.youbrain.mobile.ui.theme.ThemeMode
import ai.youbrain.mobile.ui.theme.UBrainTheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withTimeoutOrNull
import ai.youbrain.mobile.net.supportsAlma
import me.yetone.alma.app.Embedded

class MainActivity : ComponentActivity() {
    private var sharedUris by mutableStateOf(emptyList<Uri>())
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
                        themeMode = ThemeMode.fromId(state.themeMode),
                        onThemeChange = repo::setThemeMode,
                        onEnroll = { url, code, name -> repo.enroll(url, code, name) },
                    )
                } else {
                    MainTabsShell(
                        repository = repo,
                        sharedUris = sharedUris,
                        onShareHandled = { sharedUris = emptyList() },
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
        if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
            sharedUris = runCatching {
                val streams = if (intent.action == Intent.ACTION_SEND_MULTIPLE) {
                    IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
                } else listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
                streams.distinct().filter { it.scheme == "content" && it.authority != "$packageName.rdfiles" }
            }.getOrDefault(emptyList())
            intent.removeExtra(Intent.EXTRA_STREAM)
            return
        }
        val data = intent.data
        if (data != null && data.scheme == "ubrain" && data.host == "enroll") {
            pairingUriState = data.toString()
        }
        intent.getStringExtra(RelayForegroundService.EXTRA_FILE_ID)?.let { id ->
            intent.removeExtra(RelayForegroundService.EXTRA_FILE_ID)
            // 只认编号，位置从本应用的记录里取：其他应用也能启动这个页面，不能让它们指定要打开的地址。
            ai.youbrain.mobile.ui.openReceivedFile(this, repo.uiState.value.incomingFiles[id])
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
            "mission" -> repo.navigateTo(
                tab = AppTab.AGENT,
                deviceId = intent.getStringExtra(RelayForegroundService.EXTRA_DEVICE_ID),
                missionId = intent.getStringExtra(RelayForegroundService.EXTRA_MISSION_ID)
                    ?.takeIf { ai.youbrain.mobile.data.MissionLink.validId(it) } ?: return,
            )
            "mail" -> repo.navigateTo(
                tab = AppTab.MAIL,
                deviceId = intent.getStringExtra(RelayForegroundService.EXTRA_DEVICE_ID),
                mailId = intent.getLongExtra(RelayForegroundService.EXTRA_MAIL_ID, -1L).takeIf { it > 0 },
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
 * 主界面外壳：收件箱（首页）/ 会话 / TODO / 邮箱 / 主控 五个标签。
 * 底部标签栏；设置从收件箱右上角进入全屏页；T3、终端打开后全屏并隐藏标签栏，可随时返回列表。
 * 折叠屏展开时布局相同，不分左右两栏；只有在 T3 里手动点「并排终端」才会左右各占半屏。
 * 选中项（标签、会话段、终端）都保存在这里，展开/合上时不丢。
 */
@Composable
private fun MainTabsShell(
    repository: ai.youbrain.mobile.net.UBrainRepository,
    sharedUris: List<Uri>,
    onShareHandled: () -> Unit,
    onFileChooser: (ValueCallback<Array<Uri>>, Intent) -> Unit,
    onToggleBackgroundService: (Boolean) -> Unit,
    onUnenroll: () -> Unit,
) {
    val state by repository.uiState.collectAsState()
    val wide = isWideLayout()
    var mission by remember { mutableStateOf<ai.youbrain.mobile.data.MissionLink?>(ai.youbrain.mobile.data.MissionLink("", "")) }
    var currentTab by rememberSaveable { mutableStateOf(AppTab.AGENT) }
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
    var remoteMode by remember { mutableStateOf("control") }
    var outgoingFiles by remember { mutableStateOf(emptyList<Uri>()) }
    var activeTerminal by remember { mutableStateOf<ActiveTerminalTarget?>(null) }
    var settingsOpen by rememberSaveable { mutableStateOf(false) }
    val mailModel = remember { ai.youbrain.mobile.ui.MailUiModel() }

    val context = androidx.compose.ui.platform.LocalContext.current
    val nativeAlma = Build.VERSION.SDK_INT >= 28
    var openAlma by rememberSaveable { mutableStateOf(nativeAlma && sharedUris.isEmpty() && state.navTarget == null) }
    var explicitLaunch by remember { mutableStateOf(false) }
    val candidates = repository.managedDevices().filter { it.online && it.dispatch?.viewT3 == true }
    LaunchedEffect(openAlma, currentTab, candidates.map { it.id }, state.navTarget) {
        if (!openAlma || !nativeAlma || currentTab != AppTab.AGENT) return@LaunchedEffect
        if (state.navTarget != null || !explicitLaunch && (!mission?.id.isNullOrEmpty() || sharedUris.isNotEmpty())) {
            openAlma = false
            return@LaunchedEffect
        }
        if (!explicitLaunch && candidates.isEmpty()) return@LaunchedEffect
        val authorized = coroutineScope {
            candidates.map { device ->
                async {
                    val allowed = withTimeoutOrNull(4500L) {
                        runCatching { repository.supportsAlma(device.id) }.getOrDefault(false)
                    }
                    if (allowed == true) device.id to state.displayName(device) else null
                }
            }.awaitAll().filterNotNull()
        }
        Embedded.devices = authorized
        openAlma = false
        if (authorized.isNotEmpty() || explicitLaunch) {
            if (authorized.isEmpty()) android.widget.Toast.makeText(context,
                "使用已有设备，请在电脑的自主任务 → 手机授权中开启 Alma。也可直接配对。", android.widget.Toast.LENGTH_LONG).show()
            context.startActivity(Intent(context, me.yetone.alma.app.AlmaActivity::class.java))
        }
        explicitLaunch = false
    }

    fun selectTab(tab: AppTab) {
        explicitLaunch = nativeAlma && tab == AppTab.AGENT
        openAlma = explicitLaunch
        settingsOpen = false
        if (tab == AppTab.T3 && currentTab == AppTab.T3) {
            // 再点一次「会话」从全屏 T3 回到会话列表
            t3Open = false
        }
        if (tab == AppTab.AGENT && mission == null) mission = ai.youbrain.mobile.data.MissionLink("", "")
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
        if (nav.tab == AppTab.AGENT && !nav.deviceId.isNullOrBlank() && !nav.missionId.isNullOrBlank()) {
            activeTerminal = null
            remoteDesktopDeviceId = null
            mission = ai.youbrain.mobile.data.MissionLink(nav.deviceId, nav.missionId, nav.seq)
        }
        if (nav.tab == AppTab.MAIL && !nav.deviceId.isNullOrBlank() && nav.mailId != null) {
            mailModel.pending = ai.youbrain.mobile.ui.MailLink(nav.deviceId, nav.mailId)
        }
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
        activeTerminal == null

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
        activeTerminal = null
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

    val splitActive = wide && t3Visible && t3SplitTerminal

    // 并排终端时确保这台设备的终端列表是新的
    LaunchedEffect(splitActive, activeT3DeviceId) {
        val devId = activeT3DeviceId ?: return@LaunchedEffect
        if (splitActive) {
            repository.loadTty7Sessions(devId, silent = state.tty7Boards[devId]?.data != null)
        }
    }

    val isImeVisible = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    val c = IosTheme.colors
    val halfWidth = (LocalConfiguration.current.screenWidthDp / 2).dp

    // 全屏 T3、设置页按返回键回上一层（T3 网页能后退时由 T3 页自己先处理）
    BackHandler(enabled = settingsOpen) { settingsOpen = false }
    BackHandler(enabled = t3Visible) { t3Open = false }

    val tabContent: @Composable () -> Unit = {
        when (currentTab) {
            AppTab.PUSHES -> PushCenterScreen(
                state = state,
                repository = repository,
                todoReviewCount = todoReviewCount,
                onOpenSettings = { settingsOpen = true },
                onOpenTodos = { selectTab(AppTab.TODOS) },
                onOpenDeviceT3 = openDeviceT3,
                onOpenDeviceTerminal = openDeviceTerminal,
            )
            AppTab.T3 -> SessionsScreen(
                state = state,
                repository = repository,
                segment = sessionSegment,
                onSegmentChange = { sessionSegment = it },
                terminalDeviceFilter = terminalDeviceFilter,
                onTerminalDeviceFilterChange = { terminalDeviceFilter = it },
                preferredFilterSeq = preferredTerminalFilterSeq,
                onOpenTerminal = { activeTerminal = it },
                onOpenT3 = { devId -> openDeviceT3(devId, null) },
                onOpenRemoteDesktop = { dev, mode -> remoteMode = mode; remoteDesktopDeviceId = dev.id },
            )
            AppTab.TODOS -> Column(modifier = Modifier.fillMaxSize()) {
                UPageHeader(title = "TODO")
                TodoScreen(
                    state = state,
                    repository = repository,
                    isVisibleTab = true,
                    onOpenDeviceT3 = openDeviceT3,
                )
            }
            AppTab.MAIL -> ai.youbrain.mobile.ui.MailScreen(
                state = state,
                repository = repository,
                model = mailModel,
            )
            AppTab.AGENT -> Column(modifier = Modifier.fillMaxSize().statusBarsPadding()) {
                if (nativeAlma) androidx.compose.material3.TextButton(onClick = { selectTab(AppTab.AGENT) }) {
                    androidx.compose.material3.Text(if (openAlma && candidates.isNotEmpty()) "正在连接 Alma…" else "打开 Alma  ↗")
                }
                val target = mission
                if (target != null) {
                    ai.youbrain.mobile.ui.MissionScreen(state, repository, target, desktop = { id ->
                        remoteMode = "view"
                        remoteDesktopDeviceId = id
                    }) { mission = null }
                } else AgentScreen(
                    onMissions = { mission = ai.youbrain.mobile.data.MissionLink(state.agent.masterDeviceId.orEmpty(), "") },
                    state = state,
                    repository = repository,
                    onOpenDeviceT3 = openDeviceT3,
                )
            }
            AppTab.SETTINGS -> Unit
        }
    }

    Box(modifier = Modifier.fillMaxSize().background(c.groupedBg)) {
        // T3 页面池常驻且始终在组合树同一位置，切标签、展开/合上都不重新加载已打开的 T3
        if (everOpenedT3) {
            val t3Modifier = (if (splitActive) Modifier.width(halfWidth).fillMaxHeight() else Modifier.fillMaxSize())
                .navigationBarsPadding()
                .imePadding()
            T3DeckScreen(
                state = state,
                repository = repository,
                isVisibleTab = t3Visible,
                preferredThreadUrl = targetT3ThreadUrl,
                preferredThreadSeq = targetT3ThreadSeq,
                onFileChooser = onFileChooser,
                onJumpSettings = { settingsOpen = true },
                onOpenRemoteDesktop = { dev -> remoteMode = "control"; remoteDesktopDeviceId = dev.id },
                modifier = t3Modifier,
                onBack = { t3Open = false },
                onOpenDeviceTerminal = { devId -> openDeviceTerminal(devId, null, "") },
                splitTerminal = splitActive,
                onToggleSplitTerminal = if (wide) {
                    { t3SplitTerminal = !t3SplitTerminal }
                } else {
                    null
                },
            )
        }

        if (splitActive) {
            // T3 占左半屏（到折痕），右半屏并排一个终端
            Row(modifier = Modifier.fillMaxSize()) {
                Spacer(modifier = Modifier.width(halfWidth))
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

        // 终端全屏页（隐藏标签栏）
        if (activeTerminal != null && !settingsOpen) {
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

        // 设置全屏页
        if (settingsOpen) {
            Box(modifier = Modifier.fillMaxSize().background(c.groupedBg)) {
                SettingsScreen(
                    state = state,
                    repository = repository,
                    onToggleBackgroundService = onToggleBackgroundService,
                    onUnenroll = onUnenroll,
                    onBack = { settingsOpen = false },
                )
            }
        }

        if (activeRdDevice != null) {
            androidx.compose.runtime.key(activeRdDevice.id, remoteMode) {
                RemoteDesktopScreen(
                    device = activeRdDevice,
                    mode = remoteMode,
                    outgoingFiles = outgoingFiles,
                    onFilesQueued = { outgoingFiles = emptyList() },
                    displayName = state.displayName(activeRdDevice),
                    repository = repository,
                    onClose = { outgoingFiles = emptyList(); remoteDesktopDeviceId = null },
                )
            }
        }
        if (sharedUris.isNotEmpty()) {
            val targets = managedDevices.filter { it.online && it.dispatch?.remoteDesktop == true }
            androidx.compose.material3.AlertDialog(
                onDismissRequest = onShareHandled,
                title = { androidx.compose.material3.Text("将 ${sharedUris.size} 个文件发送到") },
                text = {
                    Column {
                        if (targets.isEmpty()) androidx.compose.material3.Text("暂无可接收的在线设备")
                        for (target in targets) {
                            androidx.compose.material3.TextButton(onClick = {
                                outgoingFiles = sharedUris
                                remoteMode = "files"
                                remoteDesktopDeviceId = target.id
                                onShareHandled()
                            }) { androidx.compose.material3.Text(state.displayName(target)) }
                        }
                    }
                },
                confirmButton = { androidx.compose.material3.TextButton(onClick = onShareHandled) { androidx.compose.material3.Text("取消") } },
            )
        }
    }
}
