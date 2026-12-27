package ai.youbrain.mobile.net

import android.content.Context
import android.util.Base64
import android.webkit.CookieManager
import ai.youbrain.mobile.crypto.Base64Url
import ai.youbrain.mobile.crypto.Ed25519Identity
import ai.youbrain.mobile.data.AgentMessage
import ai.youbrain.mobile.data.AgentModelSelection
import ai.youbrain.mobile.data.AgentModelsResponse
import ai.youbrain.mobile.data.AgentProviderModels
import ai.youbrain.mobile.data.AgentReadResponse
import ai.youbrain.mobile.data.AgentSendResponse
import ai.youbrain.mobile.data.AgentSessionResponse
import ai.youbrain.mobile.data.AgentSessionSummary
import ai.youbrain.mobile.data.AppStore
import ai.youbrain.mobile.data.CachedAgentSnapshot
import ai.youbrain.mobile.data.ConnectionState
import ai.youbrain.mobile.data.ConversationResponse
import ai.youbrain.mobile.data.DeckMode
import ai.youbrain.mobile.data.DeviceIdentityStore
import ai.youbrain.mobile.data.DeviceTty7State
import ai.youbrain.mobile.data.DispatchFollowupResponse
import ai.youbrain.mobile.data.DispatchListResponse
import ai.youbrain.mobile.data.DispatchProject
import ai.youbrain.mobile.data.DispatchRefreshResponse
import ai.youbrain.mobile.data.EnrollmentConfig
import ai.youbrain.mobile.data.MobilePushItem
import ai.youbrain.mobile.data.NoticeReplyResponse
import ai.youbrain.mobile.data.OutboxEntry
import ai.youbrain.mobile.data.PeerPinStore
import ai.youbrain.mobile.data.PendingTodoAttachment
import ai.youbrain.mobile.data.RdIceCandidate
import ai.youbrain.mobile.data.RdIceEventPayload
import ai.youbrain.mobile.data.RdIceServer
import ai.youbrain.mobile.data.RdOpenResult
import ai.youbrain.mobile.data.RdPeerEvent
import ai.youbrain.mobile.data.RdStateEventPayload
import ai.youbrain.mobile.data.RdTurnResponse
import ai.youbrain.mobile.data.MailDetail
import ai.youbrain.mobile.data.MailErrorResponse
import ai.youbrain.mobile.data.MailFlagRequest
import ai.youbrain.mobile.data.MailListView
import ai.youbrain.mobile.data.MailOverview
import ai.youbrain.mobile.data.MailReplyRequest
import ai.youbrain.mobile.data.MailSearchView
import ai.youbrain.mobile.data.MailSendResult
import ai.youbrain.mobile.data.RelayDevice
import ai.youbrain.mobile.data.RelayDirectory
import ai.youbrain.mobile.data.RelayState
import ai.youbrain.mobile.data.T3StartResponse
import ai.youbrain.mobile.data.TaskBoard
import ai.youbrain.mobile.data.TaskImage
import ai.youbrain.mobile.data.TaskReview
import ai.youbrain.mobile.data.Tty7SessionsResponse
import ai.youbrain.mobile.data.Tty7StartResponse
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

data class AgentUiState(
    val masterDeviceId: String? = null,
    val activeSessionId: String? = null,
    val sessions: List<AgentSessionSummary> = emptyList(),
    val defaultProject: DispatchProject? = null,
    val threadUrl: String? = null,
    val conversationState: String = "idle",
    val activity: String? = null,
    val quickInspectText: String? = null,
    val messages: List<AgentMessage> = emptyList(),
    val outbox: List<OutboxEntry> = emptyList(),
    val loading: Boolean = false,
    val sending: Boolean = false,
    val error: String? = null,
    /** 主控设备 T3 可选的模型。 */
    val models: List<AgentProviderModels> = emptyList(),
    /** 主控设备策略固定的默认模型；null 表示由项目默认模型决定。 */
    val defaultModel: AgentModelSelection? = null,
    /** 手机端为新会话选中的模型；null 表示用主控默认。 */
    val selectedModel: AgentModelSelection? = null,
    val modelsLoading: Boolean = false,
    val modelsError: String? = null,
)

data class DeviceTodoState(
    val board: TaskBoard? = null,
    val loading: Boolean = false,
    val mutating: Boolean = false,
    val error: String? = null,
    val lastLoadedAt: Long = 0L,
)

enum class AppTab {
    AGENT,
    T3,
    TODOS,
    MAIL,
    PUSHES,
    SETTINGS,
}

data class NavigationTarget(
    val tab: AppTab,
    val deviceId: String? = null,
    val threadUrl: String? = null,
    val deckMode: DeckMode? = null,
    val terminalPane: Int? = null,
    /** 打开邮箱时直接打开这封信（编号是 [deviceId] 那台设备上的）。 */
    val mailId: Long? = null,
    val missionId: String? = null,
    val seq: Long = 0L,
)

data class AppUiState(
    val enrolled: Boolean = false,
    val deviceId: String = "",
    val deviceName: String = "",
    val relayUrl: String = "",
    /** true：手动选定了当前中转；false：自动跟随中转目录推荐。 */
    val relayPinned: Boolean = false,
    /** 中转目录（缓存，连不上当前中转时也能列出别的去切换）。 */
    val relayDirectory: RelayDirectory? = null,
    /** 自动跟随推荐时切换失败的原因。 */
    val relaySwitchError: String? = null,
    val publicKey: String = "",
    val publicKeyFingerprint: String = "",
    val connectionState: ConnectionState = ConnectionState.OFF,
    val connectionError: String? = null,
    val relayState: RelayState = RelayState(),
    val deviceAliases: Map<String, String> = emptyMap(),
    val pushes: List<MobilePushItem> = emptyList(),
    val unreadPushCount: Int = 0,
    val backgroundKeepAlive: Boolean = true,
    /** 主题选择，取值见 ThemeMode.id。 */
    val themeMode: String = "system",
    val pinnedPeers: Map<String, String> = emptyMap(),
    val agent: AgentUiState = AgentUiState(),
    /** 设备 T3 与设备 TODO 共用的当前选中设备 ID。 */
    val selectedDeviceId: String? = null,
    val todoBoards: Map<String, DeviceTodoState> = emptyMap(),
    val tty7Boards: Map<String, DeviceTty7State> = emptyMap(),
    val navTarget: NavigationTarget? = null,
    /** 电脑发来的文件的接收状态，按文件编号。 */
    val incomingFiles: Map<String, FileReceiveState> = emptyMap(),
) {
    fun displayName(id: String, rawName: String): String {
        // 中转下发的是所有设备统一的名称（任一设备都能改）；本机别名只在中转改名失败时兜底。
        if (id == deviceId) return rawName.ifBlank { deviceName }
        return deviceAliases[id]?.takeIf { it.isNotBlank() } ?: rawName
    }

    fun displayName(device: RelayDevice): String = displayName(device.id, device.name)

    fun hasCustomAlias(id: String): Boolean = id != deviceId && !deviceAliases[id].isNullOrBlank()
}

/** 邮箱请求没被对端处理：请求没发出去，或对端明确回了错。 */
class MailRequestException(message: String) : Exception(message)

/** 回复发出后断了线：不确定对端有没有发出，不自动重发（`CONTEXT.md`「邮箱」）。 */
class MailUnsureException : Exception("连接中断，不确定这封信有没有发出。请先到「已发送」里确认，再决定要不要重发")

/** 自动跟随推荐失败后，至少隔这么久再试（state 帧很频繁）。 */
private const val AUTO_SWITCH_RETRY_MS = 5 * 60_000L

class UBrainRepository(context: Context) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    val appStore = AppStore(appContext)
    val identityStore = DeviceIdentityStore(appContext)
    val pinStore = PeerPinStore(File(appContext.filesDir, "dispatch_peers.json"))
    val assetCache = T3AssetCache(File(appContext.cacheDir, "t3_immutable_assets_v1"), scope)

    private val _uiState = MutableStateFlow(AppUiState())
    val uiState: StateFlow<AppUiState> = _uiState.asStateFlow()

    private val _rdEvents = MutableSharedFlow<RdPeerEvent>(extraBufferCapacity = 64)
    val rdEvents: SharedFlow<RdPeerEvent> = _rdEvents.asSharedFlow()

    /** 后台服务注册的弹通知回调。注册前要弹的先攒着（冷启动时补拉可能比服务先完成），注册时补上。 */
    var onNewLivePush: ((MobilePushItem) -> Unit)? = null
        set(value) {
            field = value
            if (value != null) flushHeldAlerts(value)
        }

    /** 合并推送时用：判断“没见过”和放进列表要一起完成，免得两路同时收到同一条都弹通知。 */
    private val pushLock = Any()
    /** 补拉一次只跑一轮，首次同步也就不会被另一轮插进来当成新推送。 */
    private val pullMutex = Mutex()
    private val heldAlerts = ArrayDeque<MobilePushItem>()

    /** 文件接收状态变化（后台服务据此更新通知）。 */
    var onFileReceive: ((MobilePushItem, FileReceiveState) -> Unit)? = null
    private val receivingFiles = ConcurrentHashMap.newKeySet<String>()

    private val t3Proxies = ConcurrentHashMap<String, LocalT3ProxyServer>()
    private val prewarmedT3 = ConcurrentHashMap.newKeySet<String>()
    private val optimisticSeq = AtomicInteger(1_000_000)

    @Volatile
    private var loadedMasterKey: String? = null

    private lateinit var identity: Ed25519Identity

    private val relayClient: RelayClient = RelayClient(
        scope = scope,
        onConnection = { state, error ->
            _uiState.update { it.copy(connectionState = state, connectionError = error) }
            if (state == ConnectionState.OK) {
                scope.launch {
                    pullMissedPushes()
                    resumePendingFiles()
                    refreshAgentOnConnect()
                    migrateLocalAliases()
                }
            } else if (state == ConnectionState.ERROR || state == ConnectionState.OFF) {
                loadedMasterKey = null
                prewarmedT3.clear()
                tunnelClient.closeAll()
            }
        },
        onState = { state ->
            state.directory?.let { directory -> scope.launch { adoptRelayDirectory(directory) } }
            for (dev in state.devices) {
                if (!dev.online) {
                    tunnelClient.closeDeviceSession(dev.id)
                }
            }
            val masterId = resolveMasterDeviceId(state, appStore.getSelectedMasterDeviceId())
            _uiState.update { current ->
                current.copy(
                    relayState = state,
                    agent = current.agent.copy(masterDeviceId = masterId),
                )
            }
            val masterOnline = masterId != null && state.devices.any { it.id == masterId && it.online }
            if (masterId == null || !masterOnline) {
                loadedMasterKey = null
            } else if (loadedMasterKey != masterId && !_uiState.value.agent.loading) {
                loadedMasterKey = masterId
                scope.launch {
                    loadAgentSessions(masterId)
                }
            }
            val selfId = _uiState.value.deviceId
            val onlineViewPeers = state.devices.filter {
                it.id != selfId && it.online && it.enrolled == true && it.dispatch?.viewT3 == true
            }
            prewarmedT3.retainAll(onlineViewPeers.map { it.id }.toSet())
            val warmIds = onlineViewPeers
                .sortedByDescending { it.id == masterId }
                .take(2)
                .map { it.id }
                .filter { prewarmedT3.add(it) }
            if (warmIds.isNotEmpty()) {
                scope.launch {
                    // 避让连接建立初期的 hello/pushes/agent.session，再串行预握手常用设备隧道
                    delay(600L)
                    for (devId in warmIds) {
                        if (ensureT3Tunnel(devId).isSuccess) {
                            getOrCreateT3ProxyImmediate(devId)
                        } else {
                            prewarmedT3.remove(devId)
                        }
                    }
                }
            }
        },
        onPush = { item ->
            // 只有紧接着游标的才推进游标；中间有缺口（重连时错过的）要留给补拉补齐。
            if (item.seq == appStore.getLastPushSeq() + 1) appStore.setLastPushSeq(item.seq)
            mergePushItem(item, unread = true, alert = true)
        },
        onEvent = { event ->
            handleDispatchEvent(event)
        },
        onTun = { from, sid, data ->
            tunnelClient.onFrame(from, sid, data)
        },
    )

    private val tunnelClient: TunnelClient = TunnelClient(
        scope = scope,
        selfDeviceId = { _uiState.value.deviceId },
        peerKey = { id -> _uiState.value.relayState.devices.firstOrNull { it.id == id }?.publicKey },
        pins = pinStore,
        dispatchOpen = { to, sid, epk, caps ->
            relayClient.dispatchCommand(
                to = to,
                kind = "t3.tunnel.open",
                args = buildJsonObject {
                    put("sid", sid)
                    put("epk", epk)
                    if (caps.isNotEmpty()) {
                        put("caps", JsonArray(caps.map { JsonPrimitive(it) }))
                    }
                },
                timeoutMs = 10_000L,
            )
        },
        sendTun = { to, sid, data, onDeliveryFailure ->
            relayClient.sendTun(to, sid, data, onDeliveryFailure)
        },
    )

    init {
        assetCache.loadSeedZipAsync {
            runCatching { appContext.assets.open("t3_boot_seed.zip") }.getOrNull()
        }
        val deviceId = identityStore.getOrCreateDeviceId()
        identity = identityStore.getOrCreateIdentity()
        val cachedPushes = appStore.loadCachedPushes()
        val savedEnrollment = identityStore.getEnrollment()
        val initialMasterId = appStore.getSelectedMasterDeviceId()
        val initialSelectedDeviceId = appStore.getSelectedDeviceId()
        val cachedTodoBoards = appStore.loadCachedTodoBoards().mapValues { (_, board) ->
            DeviceTodoState(board = board)
        }
        _uiState.value = AppUiState(
            enrolled = savedEnrollment != null,
            deviceId = savedEnrollment?.first?.deviceId ?: deviceId,
            deviceName = savedEnrollment?.first?.deviceName ?: identityStore.defaultDeviceName(),
            relayUrl = savedEnrollment?.first?.relayUrl ?: "",
            relayPinned = savedEnrollment?.first?.relayPinned ?: false,
            relayDirectory = savedEnrollment?.first?.relayDirectory,
            publicKey = identity.publicKey,
            publicKeyFingerprint = identity.shortFingerprint(),
            deviceAliases = appStore.getDeviceAliases(),
            pushes = cachedPushes,
            incomingFiles = appStore.loadReceivedFiles(),
            backgroundKeepAlive = appStore.isBackgroundKeepAliveEnabled(),
            themeMode = appStore.getThemeMode(),
            pinnedPeers = pinStore.listPins(),
            agent = hydratedAgentState(initialMasterId),
            selectedDeviceId = initialSelectedDeviceId,
            todoBoards = cachedTodoBoards,
        )
        val unfinished = appStore.unfinishedDownloads()
        discardUnfinishedDownloads(appContext, unfinished)
        unfinished.forEach { appStore.setDownloadUnfinished(it, false) }
        if (savedEnrollment != null) {
            startConnection(savedEnrollment.first, savedEnrollment.second)
        }
    }

    private fun hydratedAgentState(masterId: String?): AgentUiState {
        val snap = appStore.loadAgentSnapshot(masterId)
        val selectedModel = masterId?.let { appStore.getAgentModel(it) }
        return if (snap != null && masterId != null) {
            AgentUiState(
                masterDeviceId = masterId,
                activeSessionId = snap.activeSessionId,
                threadUrl = snap.threadUrl,
                sessions = snap.sessions,
                messages = snap.messages,
                outbox = snap.outbox,
                selectedModel = selectedModel,
            )
        } else {
            AgentUiState(masterDeviceId = masterId, selectedModel = selectedModel)
        }
    }

    private fun persistAgentSnapshot(agent: AgentUiState) {
        val masterId = agent.masterDeviceId ?: return
        appStore.saveAgentSnapshot(
            CachedAgentSnapshot(
                masterDeviceId = masterId,
                activeSessionId = agent.activeSessionId,
                threadUrl = agent.threadUrl,
                sessions = agent.sessions,
                messages = agent.messages,
                outbox = agent.outbox,
            ),
        )
    }

    private fun startConnection(config: EnrollmentConfig, token: String) {
        relayClient.start(
            relayUrl = config.relayUrl,
            token = token,
            deviceId = config.deviceId,
            deviceName = config.deviceName,
            identity = identity,
        )
    }

    private val relaySwitchMutex = Mutex()
    @Volatile private var autoSwitchAt = 0L

    /** 记下中转发来的目录（有变化才落盘）；自动模式下当前不是推荐那台就切过去。 */
    private suspend fun adoptRelayDirectory(directory: RelayDirectory) {
        val cached = directory.copy(self = null)
        val saved = identityStore.updateEnrollment { config ->
            if (config.relayDirectory == cached) config else config.copy(relayDirectory = cached)
        } ?: return
        _uiState.update { it.copy(relayDirectory = cached) }
        if (saved.first.relayPinned || directory.self == directory.defaultId) {
            if (!saved.first.relayPinned) _uiState.update { it.copy(relaySwitchError = null) }
            return
        }
        val target = directory.relays.firstOrNull { it.id == directory.defaultId } ?: return
        if (target.url == saved.first.relayUrl) return
        val now = System.currentTimeMillis()
        if (now - autoSwitchAt < AUTO_SWITCH_RETRY_MS) return
        autoSwitchAt = now
        runCatching { switchRelayTo(target.url, pinned = false) }
            .onFailure { error ->
                _uiState.update { it.copy(relaySwitchError = "切到推荐的中转「${target.label}」失败：${error.message ?: "未知错误"}") }
            }
    }

    /**
     * 设置页切换中转：`auto` 跟随目录推荐，否则是目录里某台中转的 id（固定连它）。
     * 新中转不认本机令牌时抛错，留在原来那台。
     */
    suspend fun switchRelay(target: String) {
        val config = identityStore.getEnrollment()?.first ?: throw IllegalStateException("还没有入网")
        val directory = config.relayDirectory ?: throw IllegalStateException("当前中转没有提供可切换的中转")
        if (target == "auto") {
            identityStore.updateEnrollment { it.copy(relayPinned = false) }
            _uiState.update { it.copy(relayPinned = false, relaySwitchError = null) }
            val recommended = directory.relays.firstOrNull { it.id == directory.defaultId } ?: return
            val live = _uiState.value.relayState.directory
            if (live?.self == directory.defaultId || recommended.url == config.relayUrl) return
            autoSwitchAt = System.currentTimeMillis()
            switchRelayTo(recommended.url, pinned = false)
            return
        }
        val entry = directory.relays.firstOrNull { it.id == target } ?: throw IllegalStateException("中转目录里没有这台中转")
        switchRelayTo(entry.url, pinned = true)
        _uiState.update { it.copy(relaySwitchError = null) }
    }

    private suspend fun switchRelayTo(url: String, pinned: Boolean) = relaySwitchMutex.withLock {
        val (config, token) = identityStore.getEnrollment() ?: return@withLock
        val moving = url != config.relayUrl
        if (moving) RelayClient.check(url, token)
        val updated = identityStore.updateEnrollment { it.copy(relayUrl = url, relayPinned = pinned) } ?: return@withLock
        _uiState.update { it.copy(relayUrl = url, relayPinned = pinned) }
        if (moving) {
            loadedMasterKey = null
            prewarmedT3.clear()
            tunnelClient.closeAll()
            startConnection(updated.first, updated.second)
        }
    }

    fun reconnectNow() {
        loadedMasterKey = null
        prewarmedT3.clear()
        tunnelClient.closeAll()
        relayClient.reconnectNow()
    }

    fun reconnectIfDisconnected() {
        relayClient.reconnectIfDisconnected()
    }

    fun onAppForegrounded() {
        if (!_uiState.value.enrolled) return
        relayClient.reconnectIfDisconnected()
        if (_uiState.value.connectionState == ConnectionState.OK) {
            scope.launch {
                pullMissedPushes()
            }
        }
    }

    fun resolveDisplayName(id: String, rawName: String): String =
        _uiState.value.displayName(id, rawName)

    /** 改名写到中转（所有设备统一）；中转不可用或不支持时，其他设备的名字退回只存本机。 */
    fun renameDevice(targetDeviceId: String, newName: String) {
        val clean = newName
            .replace(Regex("[\\u0000-\\u001f]"), "")
            .replace(Regex("\\s+"), " ")
            .trim()
            .take(40)
        if (targetDeviceId == _uiState.value.deviceId) {
            val selfName = clean.ifEmpty { identityStore.defaultDeviceName() }.take(40)
            val updated = identityStore.updateEnrolledDeviceName(selfName)
            _uiState.update { it.copy(deviceName = selfName) }
            if (updated != null) {
                startConnection(updated.first, updated.second)
            }
            // 本机若被别的设备改过统一名称，自报名字会被盖住，所以同时改中转里的统一名称。
            scope.launch { renameOnRelay(targetDeviceId, selfName) }
        } else {
            scope.launch {
                val ok = renameOnRelay(targetDeviceId, clean)
                val next = appStore.setDeviceAlias(targetDeviceId, if (ok) null else clean)
                _uiState.update { it.copy(deviceAliases = next) }
            }
        }
    }

    private suspend fun renameOnRelay(targetDeviceId: String, name: String): Boolean =
        runCatching {
            relayClient.request(
                "rename",
                mapOf("deviceId" to JsonPrimitive(targetDeviceId), "name" to JsonPrimitive(name)),
                timeoutMs = 10_000L,
            )
        }.isSuccess

    /** 旧版只存在本机的设备别名：连上中转后逐个写成统一名称，成功的从本机清掉。 */
    private suspend fun migrateLocalAliases() {
        val selfId = _uiState.value.deviceId
        for ((id, alias) in appStore.getDeviceAliases()) {
            if (id == selfId || alias.isBlank()) continue
            if (!renameOnRelay(id, alias)) continue
            val next = appStore.setDeviceAlias(id, null)
            _uiState.update { it.copy(deviceAliases = next) }
        }
    }

    suspend fun enroll(relayUrl: String, code: String, name: String) {
        val cleanUrl = RelayClient.normalizeRelayUrl(relayUrl)
        val deviceId = identityStore.getOrCreateDeviceId()
        identity = identityStore.getOrCreateIdentity()
        val deviceName = name.trim().ifEmpty { identityStore.defaultDeviceName() }.take(40)
        val token = RelayClient.enroll(
            relayUrl = cleanUrl,
            code = code.trim(),
            deviceId = deviceId,
            name = deviceName,
            publicKey = identity.publicKey,
        )
        val config = EnrollmentConfig(relayUrl = cleanUrl, deviceId = deviceId, deviceName = deviceName)
        identityStore.saveEnrollment(config, token)
        _uiState.update {
            it.copy(
                enrolled = true,
                deviceId = deviceId,
                deviceName = deviceName,
                relayUrl = cleanUrl,
                publicKey = identity.publicKey,
                publicKeyFingerprint = identity.shortFingerprint(),
            )
        }
        startConnection(config, token)
    }

    fun unenroll() {
        relayClient.stop()
        tunnelClient.closeAll()
        for (proxy in t3Proxies.values) proxy.stop()
        t3Proxies.clear()
        prewarmedT3.clear()
        loadedMasterKey = null
        identityStore.clearEnrollment()
        appStore.clearPushesAndSeq()
        _uiState.update {
            it.copy(
                enrolled = false,
                relayUrl = "",
                relayPinned = false,
                relayDirectory = null,
                relaySwitchError = null,
                connectionState = ConnectionState.OFF,
                connectionError = null,
                relayState = RelayState(),
                pushes = emptyList(),
                unreadPushCount = 0,
                agent = AgentUiState(),
                selectedDeviceId = null,
                todoBoards = emptyMap(),
                tty7Boards = emptyMap(),
            )
        }
    }

    fun setBackgroundKeepAlive(enabled: Boolean) {
        appStore.setBackgroundKeepAliveEnabled(enabled)
        _uiState.update { it.copy(backgroundKeepAlive = enabled) }
    }

    fun setThemeMode(mode: String) {
        appStore.setThemeMode(mode)
        _uiState.update { it.copy(themeMode = mode) }
    }

    fun forgetPeerPin(deviceId: String) {
        pinStore.forget(deviceId)
        _uiState.update { it.copy(pinnedPeers = pinStore.listPins()) }
    }

    fun clearAllPins() {
        pinStore.clearAll()
        _uiState.update { it.copy(pinnedPeers = emptyMap()) }
    }

    fun navigateTo(
        tab: AppTab,
        deviceId: String? = null,
        threadUrl: String? = null,
        deckMode: DeckMode? = null,
        terminalPane: Int? = null,
        mailId: Long? = null,
        missionId: String? = null,
    ) {
        _uiState.update {
            it.copy(
                unreadPushCount = if (tab == AppTab.PUSHES) 0 else it.unreadPushCount,
                navTarget = NavigationTarget(
                    tab = tab,
                    deviceId = deviceId,
                    threadUrl = threadUrl,
                    deckMode = deckMode,
                    terminalPane = terminalPane,
                    mailId = mailId,
                    missionId = missionId,
                    seq = System.nanoTime(),
                ),
            )
        }
    }

    fun markPushesRead() {
        _uiState.update { it.copy(unreadPushCount = 0) }
    }

    private fun resolveMasterDeviceId(state: RelayState, preferredId: String?): String? {
        val selfId = _uiState.value.deviceId
        val candidates = state.devices.filter { it.id != selfId && it.enrolled == true }
        if (preferredId != null && candidates.any { it.id == preferredId }) return preferredId
        val routerId = state.routerDeviceId
        if (!routerId.isNullOrBlank() && candidates.any { it.id == routerId }) return routerId
        val server = candidates.firstOrNull { it.online && it.dispatch?.role == "server" }
            ?: candidates.firstOrNull { it.dispatch?.role == "server" }
        if (server != null) return server.id
        return candidates.firstOrNull { it.online && it.dispatch?.enabled == true }?.id
    }

    fun selectMasterDevice(deviceId: String) {
        appStore.setSelectedMasterDeviceId(deviceId)
        loadedMasterKey = deviceId
        _uiState.update {
            it.copy(
                agent = hydratedAgentState(deviceId),
            )
        }
        scope.launch {
            loadAgentSessions(deviceId)
        }
    }

    fun dismissQuickInspect() {
        _uiState.update { it.copy(agent = it.agent.copy(quickInspectText = null)) }
    }

    fun runQuickDeviceInspect() {
        val state = _uiState.value
        val devices = state.relayState.devices.filter { it.id != state.deviceId && it.enrolled == true }
        val text = buildString {
            appendLine("⚡ 实时设备与项目快查（直读中转状态，零等待）")
            if (devices.isEmpty()) {
                append("暂未发现其他已入网设备。")
            } else {
                devices.forEach { d ->
                    val status = if (d.online) "● 在线" else "○ 离线"
                    val roleTag = if (d.dispatch?.role == "server") " · VPS 主控" else ""
                    val caps = buildList {
                        if (d.dispatch?.enabled == true) add("可派活(${d.dispatch.maxMode})")
                        if (d.dispatch?.viewT3 == true) add("可看 T3")
                    }.joinToString(" · ")
                    appendLine("- ${state.displayName(d)} [$status$roleTag]${if (caps.isNotEmpty()) "：$caps" else ""}")
                    val projs = d.dispatch?.projects.orEmpty()
                    if (projs.isNotEmpty()) {
                        appendLine("  可派项目：${projs.joinToString("、") { it.name }}")
                    }
                }
            }
        }.trim()
        _uiState.update { it.copy(agent = it.agent.copy(quickInspectText = text)) }
    }

    suspend fun runQuickOutboxInspect() {
        refreshOutboxList()
        val state = _uiState.value
        val outbox = state.agent.outbox
        val text = buildString {
            appendLine("📋 最近派活任务速览（${outbox.size} 项）")
            if (outbox.isEmpty()) {
                append("当前主控尚未派出任何跨设备任务。")
            } else {
                outbox.take(8).forEach { e ->
                    val st = when (e.status) {
                        "running", "sending" -> "执行中"
                        "waiting" -> "待处理"
                        "done" -> "已完成"
                        else -> "失败"
                    }
                    appendLine("- [${st}] ${state.displayName(e.to, e.deviceName)} · ${e.title}")
                    e.lastSummary?.takeIf { it.isNotBlank() }?.let {
                        appendLine("  ${it.replace("\n", " ").take(90)}")
                    }
                }
            }
        }.trim()
        _uiState.update { it.copy(agent = it.agent.copy(quickInspectText = text)) }
    }

    private suspend fun refreshAgentOnConnect() {
        val masterId = _uiState.value.agent.masterDeviceId
            ?: resolveMasterDeviceId(_uiState.value.relayState, appStore.getSelectedMasterDeviceId())
        if (masterId != null) {
            loadAgentSessions(masterId)
        }
    }

    suspend fun loadAgentSessions(
        masterId: String? = _uiState.value.agent.masterDeviceId,
        sessionId: String? = null,
        create: Boolean = false,
    ) {
        val target = masterId ?: return
        _uiState.update { it.copy(agent = it.agent.copy(loading = true, error = null)) }
        val args = buildJsonObject {
            if (sessionId != null) put("sessionId", sessionId)
            if (create) put("create", true)
        }
        when (val outcome = relayClient.dispatchCommand(target, "agent.session", args, timeoutMs = 20_000L)) {
            is CommandOutcome.Err -> {
                _uiState.update {
                    it.copy(agent = it.agent.copy(loading = false, error = outcome.error))
                }
            }
            is CommandOutcome.Ok -> {
                val el = outcome.result
                if (el == null) {
                    _uiState.update { it.copy(agent = it.agent.copy(loading = false)) }
                    return
                }
                val resp = runCatching { json.decodeFromJsonElement(AgentSessionResponse.serializer(), el) }.getOrNull()
                if (resp == null) {
                    _uiState.update { it.copy(agent = it.agent.copy(loading = false, error = "主控返回格式不兼容")) }
                    return
                }
                val bundled = resp.conversation
                var latestAgent: AgentUiState? = null
                _uiState.update { cur ->
                    val nextAgent = if (bundled != null) {
                        mergeConversationResponse(
                            cur = cur.agent.copy(
                                masterDeviceId = target,
                                activeSessionId = resp.activeSessionId,
                                sessions = resp.sessions,
                                defaultProject = resp.defaultProject,
                                loading = false,
                                error = null,
                            ),
                            resp = bundled,
                            incremental = false,
                        )
                    } else {
                        cur.agent.copy(
                            masterDeviceId = target,
                            activeSessionId = resp.activeSessionId,
                            sessions = resp.sessions,
                            defaultProject = resp.defaultProject,
                            loading = false,
                            error = null,
                        )
                    }
                    latestAgent = nextAgent
                    cur.copy(agent = nextAgent)
                }
                latestAgent?.let { persistAgentSnapshot(it) }
                if (bundled == null) {
                    readAgentConversation(target, resp.activeSessionId)
                }
                if (_uiState.value.agent.models.isEmpty() && !_uiState.value.agent.modelsLoading) {
                    loadAgentModels(target)
                }
            }
        }
    }

    /** 拉取主控设备 T3 可选的模型；旧版主控不认识 agent.models 时只记错误，不影响对话。 */
    suspend fun loadAgentModels(masterId: String? = _uiState.value.agent.masterDeviceId) {
        val target = masterId ?: return
        _uiState.update { it.copy(agent = it.agent.copy(modelsLoading = true, modelsError = null)) }
        val outcome = relayClient.dispatchCommand(target, "agent.models", buildJsonObject { }, timeoutMs = 20_000L)
        _uiState.update { cur ->
            if (cur.agent.masterDeviceId != target) return@update cur
            val next = when (outcome) {
                is CommandOutcome.Err -> cur.agent.copy(modelsLoading = false, modelsError = outcome.error)
                is CommandOutcome.Ok -> {
                    val resp = outcome.result?.let {
                        runCatching { json.decodeFromJsonElement(AgentModelsResponse.serializer(), it) }.getOrNull()
                    }
                    if (resp == null) {
                        cur.agent.copy(modelsLoading = false, modelsError = "模型列表格式不兼容")
                    } else {
                        cur.agent.copy(
                            modelsLoading = false,
                            modelsError = null,
                            models = resp.providers,
                            defaultModel = resp.defaultSelection,
                        )
                    }
                }
            }
            cur.copy(agent = next)
        }
    }

    /**
     * 选择主控模型。T3 不支持中途换模型：当前会话已开线程时，自动新建一个会话，下一条消息用新模型开线程。
     */
    fun selectAgentModel(selection: AgentModelSelection?) {
        val agent = _uiState.value.agent
        val masterId = agent.masterDeviceId ?: return
        appStore.setAgentModel(masterId, selection)
        _uiState.update { it.copy(agent = it.agent.copy(selectedModel = selection)) }
        val active = agent.sessions.firstOrNull { it.sessionId == agent.activeSessionId }
        val startedWithOther = active?.threadId != null && active.model != selection
        if (startedWithOther) {
            scope.launch { loadAgentSessions(masterId, create = true) }
        }
    }

    private fun mergeConversationResponse(
        cur: AgentUiState,
        resp: AgentReadResponse,
        incremental: Boolean,
    ): AgentUiState {
        val sortedConfirmed = if (incremental) {
            val confirmed = cur.messages.filter { it.position < 1_000_000 }
            val byPos = LinkedHashMap<Int, AgentMessage>()
            for (m in confirmed) byPos[m.position] = m
            for (m in resp.messages) byPos[m.position] = m
            byPos.values.sortedBy { it.position }
        } else {
            resp.messages
        }
        val pendingOptimistic = if (resp.state == "running") {
            val confirmedUserTexts = sortedConfirmed
                .filter { it.role == "user" }
                .map { it.text }
                .toSet()
            cur.messages.filter {
                it.position >= 1_000_000 && !confirmedUserTexts.contains(it.text)
            }
        } else {
            emptyList()
        }
        val mergedMessages = sortedConfirmed + pendingOptimistic
        return cur.copy(
            activeSessionId = resp.sessionId ?: cur.activeSessionId,
            threadUrl = resp.threadUrl ?: cur.threadUrl,
            conversationState = resp.state,
            activity = resp.activity,
            messages = mergedMessages,
            outbox = resp.outbox,
            error = null,
        )
    }

    suspend fun readAgentConversation(
        masterId: String? = _uiState.value.agent.masterDeviceId,
        sessionId: String? = _uiState.value.agent.activeSessionId,
        incremental: Boolean = false,
    ) {
        val target = masterId ?: return
        val maxServerPos = if (incremental) {
            _uiState.value.agent.messages
                .filter { it.position < 1_000_000 }
                .maxOfOrNull { it.position }
        } else {
            null
        }
        val afterPos = if (maxServerPos != null && maxServerPos > 1) maxServerPos - 1 else null
        val args = buildJsonObject {
            if (sessionId != null) put("sessionId", sessionId)
            if (afterPos != null) put("afterPosition", afterPos)
            put("limit", 80)
        }
        when (val outcome = relayClient.dispatchCommand(target, "agent.read", args, timeoutMs = 25_000L)) {
            is CommandOutcome.Err -> {
                _uiState.update { it.copy(agent = it.agent.copy(error = outcome.error)) }
            }
            is CommandOutcome.Ok -> {
                val el = outcome.result ?: return
                val resp = runCatching { json.decodeFromJsonElement(AgentReadResponse.serializer(), el) }.getOrNull()
                    ?: return
                var updatedAgent: AgentUiState? = null
                _uiState.update { cur ->
                    val next = mergeConversationResponse(cur.agent, resp, incremental = afterPos != null)
                    updatedAgent = next
                    cur.copy(agent = next)
                }
                updatedAgent?.let { persistAgentSnapshot(it) }
            }
        }
    }

    suspend fun sendAgentMessage(text: String): Result<AgentSendResponse> {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return Result.failure(IllegalArgumentException("消息不能为空"))
        val target = _uiState.value.agent.masterDeviceId
            ?: return Result.failure(IllegalStateException("没有找到在线的 VPS 主控设备"))

        val optimisticPos = optimisticSeq.getAndIncrement()
        _uiState.update {
            it.copy(
                agent = it.agent.copy(
                    sending = true,
                    error = null,
                    conversationState = "running",
                    messages = it.agent.messages + AgentMessage(
                        position = optimisticPos,
                        role = "user",
                        text = trimmed,
                    ),
                ),
            )
        }
        val agentNow = _uiState.value.agent
        val activeSession = agentNow.sessions.firstOrNull { it.sessionId == agentNow.activeSessionId }
        // 只有会话还没开线程时才带模型；已开线程的会话沿用原模型。
        val modelForLaunch = agentNow.selectedModel?.takeIf { activeSession?.threadId == null }
        val args = buildJsonObject {
            put("text", trimmed)
            agentNow.activeSessionId?.let { put("sessionId", it) }
            modelForLaunch?.let { sel ->
                put("modelSelection", buildJsonObject {
                    put("instanceId", sel.instanceId)
                    put("model", sel.model)
                })
            }
            put("requestId", UUID.randomUUID().toString())
        }
        val outcome = relayClient.dispatchCommand(target, "agent.send", args, timeoutMs = 45_000L)
        return when (outcome) {
            is CommandOutcome.Err -> {
                _uiState.update {
                    it.copy(agent = it.agent.copy(sending = false, error = outcome.error))
                }
                Result.failure(IllegalStateException(outcome.error))
            }
            is CommandOutcome.Ok -> {
                val resp = outcome.result?.let {
                    runCatching { json.decodeFromJsonElement(AgentSendResponse.serializer(), it) }.getOrNull()
                }
                _uiState.update {
                    val sentSessionId = resp?.sessionId ?: it.agent.activeSessionId
                    // 本地先标记会话已开线程及所用模型，避免换模型时误判为草稿会话。
                    val sessions = if (resp == null) it.agent.sessions else it.agent.sessions.map { s ->
                        if (s.sessionId != sentSessionId || s.threadId != null) s
                        else s.copy(threadId = resp.threadId, model = modelForLaunch ?: it.agent.defaultModel)
                    }
                    it.copy(
                        agent = it.agent.copy(
                            sending = false,
                            sessions = sessions,
                            activeSessionId = sentSessionId,
                            threadUrl = resp?.threadUrl?.ifBlank { it.agent.threadUrl } ?: it.agent.threadUrl,
                            conversationState = "running",
                            activity = "已送达主控，正在思考与调度…",
                        ),
                    )
                }
                readAgentConversation(
                    target,
                    resp?.sessionId ?: _uiState.value.agent.activeSessionId,
                    incremental = true,
                )
                if (resp != null) Result.success(resp)
                else Result.failure(IllegalStateException("返回格式无效"))
            }
        }
    }

    suspend fun syncAgentNow(): Result<Unit> {
        if (!_uiState.value.enrolled) {
            return Result.failure(IllegalStateException("设备尚未入网"))
        }
        if (!relayClient.awaitConnected(8_000L)) {
            return Result.failure(IllegalStateException("连不上中转，请检查手机网络"))
        }
        runCatching { pullMissedPushes() }
        val masterId = _uiState.value.agent.masterDeviceId
            ?: resolveMasterDeviceId(_uiState.value.relayState, appStore.getSelectedMasterDeviceId())
            ?: return Result.failure(IllegalStateException("暂未发现在线的主控设备"))
        loadAgentSessions(masterId, _uiState.value.agent.activeSessionId)
        val err = _uiState.value.agent.error
        return if (err != null) Result.failure(IllegalStateException(err)) else Result.success(Unit)
    }

    suspend fun refreshOutboxListResult(): Result<Int> {
        if (!relayClient.awaitConnected(6_000L)) {
            return Result.failure(IllegalStateException("中转未连接"))
        }
        val target = _uiState.value.agent.masterDeviceId
            ?: resolveMasterDeviceId(_uiState.value.relayState, appStore.getSelectedMasterDeviceId())
            ?: return Result.failure(IllegalStateException("未选择主控设备"))
        return when (val outcome = relayClient.dispatchCommand(target, "dispatch.list", buildJsonObject { }, timeoutMs = 15_000L)) {
            is CommandOutcome.Err -> Result.failure(IllegalStateException(outcome.error))
            is CommandOutcome.Ok -> {
                val parsed = outcome.result?.let {
                    runCatching { json.decodeFromJsonElement(DispatchListResponse.serializer(), it) }.getOrNull()
                } ?: return Result.failure(IllegalStateException("看板返回格式无效"))
                _uiState.update { it.copy(agent = it.agent.copy(outbox = parsed.entries)) }
                Result.success(parsed.entries.size)
            }
        }
    }

    suspend fun refreshOutboxList() {
        refreshOutboxListResult()
    }

    suspend fun refreshPushesNow(): Result<Int> {
        if (!_uiState.value.enrolled) {
            return Result.failure(IllegalStateException("设备尚未入网"))
        }
        if (!relayClient.awaitConnected(8_000L)) {
            return Result.failure(IllegalStateException("连不上中转，请检查网络"))
        }
        val pulledCount = pullMissedPushes()
        return Result.success(pulledCount)
    }

    suspend fun followupDispatch(dispatchId: String, prompt: String): Result<DispatchFollowupResponse> {
        val target = _uiState.value.agent.masterDeviceId
            ?: return Result.failure(IllegalStateException("未选择主控设备"))
        val args = buildJsonObject {
            put("dispatchId", dispatchId)
            put("prompt", prompt)
        }
        return when (val outcome = relayClient.dispatchCommand(target, "dispatch.followup", args, timeoutMs = 45_000L)) {
            is CommandOutcome.Err -> Result.failure(IllegalStateException(outcome.error))
            is CommandOutcome.Ok -> {
                val parsed = outcome.result?.let {
                    runCatching { json.decodeFromJsonElement(DispatchFollowupResponse.serializer(), it) }.getOrNull()
                }
                if (parsed == null) Result.failure(IllegalStateException("追问结果无效"))
                else if (!parsed.ok) Result.failure(IllegalStateException(parsed.error ?: "追问失败"))
                else {
                    refreshOutboxList()
                    Result.success(parsed)
                }
            }
        }
    }

    suspend fun refreshDispatch(dispatchId: String): Result<DispatchRefreshResponse> {
        val target = _uiState.value.agent.masterDeviceId
            ?: return Result.failure(IllegalStateException("未选择主控设备"))
        val outcome = relayClient.dispatchCommand(
            target,
            "dispatch.refresh",
            buildJsonObject { put("dispatchId", dispatchId) },
            timeoutMs = 45_000L,
        )
        return when (outcome) {
            is CommandOutcome.Err -> Result.failure(IllegalStateException(outcome.error))
            is CommandOutcome.Ok -> {
                val parsed = outcome.result?.let {
                    runCatching { json.decodeFromJsonElement(DispatchRefreshResponse.serializer(), it) }.getOrNull()
                }
                if (parsed == null) Result.failure(IllegalStateException("刷新结果无效"))
                else {
                    if (parsed.entry != null) {
                        _uiState.update { state ->
                            val updated = listOf(parsed.entry) + state.agent.outbox.filter { it.dispatchId != dispatchId }
                            state.copy(agent = state.agent.copy(outbox = updated))
                        }
                    }
                    Result.success(parsed)
                }
            }
        }
    }

    suspend fun startDirectT3Task(
        toDeviceId: String,
        projectId: String,
        title: String,
        prompt: String,
        mode: String = "auto",
    ): Result<T3StartResponse> {
        val dispatchId = "d-${UUID.randomUUID().toString().replace("-", "").take(16)}"
        val args = buildJsonObject {
            put("projectId", projectId)
            put("title", title.trim().ifEmpty { prompt.trim().take(32) })
            put("prompt", prompt)
            put("mode", mode)
            put("dispatchId", dispatchId)
        }
        return when (val outcome = relayClient.dispatchCommand(toDeviceId, "t3.start", args, timeoutMs = 45_000L)) {
            is CommandOutcome.Err -> Result.failure(IllegalStateException(outcome.error))
            is CommandOutcome.Ok -> {
                val parsed = outcome.result?.let {
                    runCatching { json.decodeFromJsonElement(T3StartResponse.serializer(), it) }.getOrNull()
                }
                if (parsed == null) Result.failure(IllegalStateException("派活返回格式无效"))
                else Result.success(parsed)
            }
        }
    }

    suspend fun replyToPush(item: MobilePushItem, text: String): Result<NoticeReplyResponse> {
        val token = item.replyToken?.takeIf { it.isNotBlank() }
            ?: return Result.failure(IllegalStateException("该消息不支持快捷回复"))
        val outcome = relayClient.dispatchCommand(
            to = item.deviceId,
            kind = "notice.reply",
            args = buildJsonObject {
                put("replyToken", token)
                put("text", text.trim())
            },
            timeoutMs = 25_000L,
        )
        return when (outcome) {
            is CommandOutcome.Err -> Result.failure(IllegalStateException(outcome.error))
            is CommandOutcome.Ok -> {
                val parsed = outcome.result?.let {
                    runCatching { json.decodeFromJsonElement(NoticeReplyResponse.serializer(), it) }.getOrNull()
                } ?: NoticeReplyResponse(ok = true, targetName = item.title)
                Result.success(parsed)
            }
        }
    }

    fun getOrCreateT3ProxyImmediate(deviceId: String): String =
        getOrCreateT3ProxyServer(deviceId).baseUrl

    suspend fun ensureT3Tunnel(deviceId: String): Result<Unit> {
        return try {
            tunnelClient.session(deviceId)
            _uiState.update { it.copy(pinnedPeers = pinStore.listPins()) }
            Result.success(Unit)
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    suspend fun getOrStartT3ProxyUrl(deviceId: String): Result<String> {
        return ensureT3Tunnel(deviceId).map { getOrCreateT3ProxyImmediate(deviceId) }
    }

    suspend fun forceRefreshDeviceT3(deviceId: String): Result<String> {
        if (!_uiState.value.enrolled) {
            return Result.failure(IllegalStateException("设备尚未入网"))
        }
        if (!relayClient.awaitConnected(8_000L)) {
            return Result.failure(IllegalStateException("连不上中转，请检查手机网络"))
        }
        prewarmedT3.remove(deviceId)
        tunnelClient.forceResetSession(deviceId)
        val proxy = getOrCreateT3ProxyServer(deviceId)
        proxy.prepareForceRefresh()
        return ensureT3Tunnel(deviceId).map { proxy.baseUrl }
    }

    private fun getOrCreateT3ProxyServer(deviceId: String): LocalT3ProxyServer {
        t3Proxies[deviceId]?.let { return it }

        val digest = java.security.MessageDigest.getInstance("SHA-256")
            .digest(deviceId.toByteArray(Charsets.UTF_8))
        val u16 = ((digest[0].toInt() and 0xff) shl 8) or (digest[1].toInt() and 0xff)
        val stablePort = 20_000 + (u16 % 20_000)
        val hexPrefix = digest.take(4).joinToString("") { "%02x".format(it) }
        val cookiePrefix = "ubd${hexPrefix}_"

        val proxy = LocalT3ProxyServer(
            scope = scope,
            upstream = object : T3Upstream {
                override suspend fun fetch(
                    path: String,
                    method: String,
                    headers: List<Pair<String, String>>,
                    body: ByteArray?,
                    target: String?,
                ): TunnelHttpResponse {
                    val s1 = tunnelClient.session(deviceId)
                    return try {
                        s1.fetch(path, method, headers, body, target)
                    } catch (t: Throwable) {
                        val canRetry = s1.closed && (
                            method.equals("GET", ignoreCase = true) ||
                                method.equals("HEAD", ignoreCase = true)
                            )
                        if (canRetry) {
                            tunnelClient.session(deviceId).fetch(path, method, headers, body, target)
                        } else {
                            throw t
                        }
                    }
                }

                override suspend fun openSocket(
                    path: String,
                    headers: List<Pair<String, String>>,
                    listener: UpstreamWsListener,
                    target: String?,
                ): UpstreamWs {
                    val s1 = tunnelClient.session(deviceId)
                    return try {
                        s1.openSocket(path, headers, listener, target)
                    } catch (t: Throwable) {
                        if (s1.closed) {
                            tunnelClient.session(deviceId).openSocket(path, headers, listener, target)
                        } else {
                            throw t
                        }
                    }
                }

                override suspend fun pairCredential(): String? {
                    val s1 = tunnelClient.session(deviceId)
                    val first = s1.pairCredential()
                    if (first != null) return first
                    return if (s1.closed) {
                        runCatching { tunnelClient.session(deviceId).pairCredential() }.getOrNull()
                    } else {
                        null
                    }
                }
            },
            cookiePrefix = cookiePrefix,
            preferredPort = stablePort,
            onSetCookies = { proxyOrigin, cookies ->
                runCatching {
                    val cm = CookieManager.getInstance()
                    cm.setAcceptCookie(true)
                    for (c in cookies) cm.setCookie(proxyOrigin, c)
                    cm.flush()
                }
            },
            assetCache = assetCache,
            cookieReader = { proxyOrigin ->
                runCatching { CookieManager.getInstance().getCookie(proxyOrigin) }.getOrNull()
            },
        )
        val raced = t3Proxies.putIfAbsent(deviceId, proxy)
        return if (raced != null) {
            proxy.stop()
            raced
        } else {
            proxy
        }
    }

    private suspend fun pullMissedPushes(): Int = pullMutex.withLock {
        val since = appStore.getLastPushSeq()
        val pulled = runCatching { relayClient.pullPushes(sinceSeq = since, limit = 200) }.getOrNull() ?: return@withLock 0
        // 手机离线时错过的推送：最近的补弹通知，和实时收到的一样提醒。
        val plan = planMissedPushes(pulled.items, since, System.currentTimeMillis())
        for (item in pulled.items.sortedBy { it.seq }) {
            mergePushItem(item, unread = item.seq in plan.unread, alert = item.seq in plan.alert)
        }
        // 整批处理完才推进游标：首次同步中途被杀，下次仍按首次同步处理，不会把历史当新推送弹出来。
        if (pulled.latestSeq > since) {
            appStore.setLastPushSeq(pulled.latestSeq)
        }
        pulled.items.size
    }

    private fun mergePushItem(item: MobilePushItem, unread: Boolean, alert: Boolean) {
        val offer = parseFileOffer(item)
        // 推送会广播给所有设备，发给别的手机的文件不在这里显示。
        if (offer != null && offer.to != _uiState.value.deviceId) return
        // 已在列表里就是见过的（实时收到过或上一轮补拉过），不再记未读、不再弹。
        val isNew = synchronized(pushLock) {
            var added = false
            _uiState.update { state ->
                added = false
                if (state.pushes.any { it.seq == item.seq }) return@update state
                added = true
                val next = (listOf(item) + state.pushes).sortedByDescending { it.seq }.take(300)
                state.copy(
                    pushes = next,
                    unreadPushCount = if (unread) state.unreadPushCount + 1 else state.unreadPushCount,
                )
            }
            if (added) appStore.saveCachedPushes(_uiState.value.pushes)
            added
        }
        if (!isNew) return
        if (offer != null) {
            // 离线期间错过的也要接收，所以不看 alert。
            if (System.currentTimeMillis() - item.ts > FILE_OFFER_TTL_MS) return
            if (offer.size <= FILE_AUTO_RECEIVE_MAX_BYTES) receiveIncomingFile(item)
            else setFileState(item, offer.id, FileReceiveState(FileReceiveStatus.WAITING, size = offer.size))
            return
        }
        if (alert) deliverAlert(item)
    }

    private fun deliverAlert(item: MobilePushItem) {
        val callback = synchronized(heldAlerts) {
            onNewLivePush ?: run {
                heldAlerts.addLast(item)
                while (heldAlerts.size > MISSED_PUSH_ALERT_MAX) heldAlerts.removeFirst()
                null
            }
        }
        callback?.invoke(item)
    }

    private fun flushHeldAlerts(callback: (MobilePushItem) -> Unit) {
        val held = synchronized(heldAlerts) {
            heldAlerts.toList().also { heldAlerts.clear() }
        }
        val now = System.currentTimeMillis()
        held.filter { now - it.ts <= MISSED_PUSH_ALERT_WINDOW_MS }.forEach(callback)
    }

    private fun setFileState(item: MobilePushItem, id: String, next: FileReceiveState) {
        _uiState.update { it.copy(incomingFiles = it.incomingFiles + (id to next)) }
        if (next.settled) appStore.saveReceivedFile(id, next)
        onFileReceive?.invoke(item, next)
    }

    private fun resumePendingFiles() {
        val state = _uiState.value
        pendingFileOffers(state.pushes, state.deviceId, state.incomingFiles, System.currentTimeMillis()).forEach(::receiveIncomingFile)
    }

    /** 接收电脑发来的文件；正在接收时重复调用不起作用。 */
    fun receiveIncomingFile(item: MobilePushItem) {
        val offer = parseFileOffer(item)?.takeIf { it.to == _uiState.value.deviceId } ?: return
        if (!receivingFiles.add(offer.id)) return
        scope.launch {
            try {
                setFileState(item, offer.id, FileReceiveState(FileReceiveStatus.RECEIVING, size = offer.size))
                receiveFile(
                    id = offer.id,
                    fetch = { path ->
                        check(relayClient.awaitConnected(15_000L)) { "连不上中转，请检查手机网络" }
                        tunnelClient.session(item.deviceId).fetch(path, "GET", emptyList(), null, TUNNEL_TARGET_DEVICE)
                    },
                    openSink = { name -> openDownloadSink(appContext, name, appStore::setDownloadUnfinished) },
                    onProgress = { name, received, size ->
                        setFileState(item, offer.id, FileReceiveState(FileReceiveStatus.RECEIVING, received, size, name))
                    },
                    onSaved = { saved ->
                        setFileState(
                            item,
                            offer.id,
                            FileReceiveState(
                                FileReceiveStatus.DONE, saved.size, saved.size, saved.name,
                                uri = saved.uri?.toString(), mimeType = mimeTypeOf(saved.name), settled = true,
                            ),
                        )
                    },
                )
            } catch (t: Throwable) {
                currentCoroutineContext().ensureActive()
                setFileState(
                    item,
                    offer.id,
                    FileReceiveState(
                        FileReceiveStatus.FAILED, size = offer.size, error = t.message?.takeIf { it.isNotBlank() } ?: "接收失败",
                        settled = t is FileRefusedException,
                    ),
                )
            } finally {
                receivingFiles.remove(offer.id)
            }
        }
    }

    private fun handleDispatchEvent(event: DispatchEventMsg) {
        if (event.kind == "rd.ice") {
            val payload = runCatching {
                json.decodeFromJsonElement(RdIceEventPayload.serializer(), event.data)
            }.getOrNull()
            if (payload != null && payload.candidates.isNotEmpty()) {
                _rdEvents.tryEmit(
                    RdPeerEvent.Ice(
                        from = event.from,
                        sessionId = payload.sessionId,
                        candidates = payload.candidates,
                    ),
                )
            }
            return
        }
        if (event.kind == "rd.state") {
            val payload = runCatching {
                json.decodeFromJsonElement(RdStateEventPayload.serializer(), event.data)
            }.getOrNull()
            if (payload != null) {
                _rdEvents.tryEmit(
                    RdPeerEvent.State(
                        from = event.from,
                        sessionId = payload.sessionId,
                        state = payload.state,
                        displays = payload.displays,
                        activeDisplayId = payload.activeDisplayId,
                        permissions = payload.permissions,
                        error = payload.error,
                    ),
                )
            }
            return
        }

        val masterId = _uiState.value.agent.masterDeviceId
        if (event.from != masterId) return
        val dataObj = event.data as? JsonObject ?: return
        when (event.kind) {
            "agent.status" -> {
                val sid = dataObj["sessionId"]?.jsonPrimitive?.contentOrNull
                val status = dataObj["status"]?.jsonPrimitive?.contentOrNull
                if (sid != null && sid == _uiState.value.agent.activeSessionId) {
                    if (status != null) {
                        val mapped = when (status) {
                            "completed", "ready", "done" -> "ready"
                            "waiting" -> "waiting"
                            "failed" -> "failed"
                            else -> "running"
                        }
                        _uiState.update {
                            it.copy(
                                agent = it.agent.copy(
                                    conversationState = mapped,
                                    activity = if (mapped == "ready" || mapped == "failed") null else it.agent.activity,
                                ),
                            )
                        }
                    }
                    scope.launch { readAgentConversation(masterId, sid, incremental = true) }
                }
            }
            "outbox.updated" -> {
                val updated = runCatching {
                    val existing = _uiState.value.agent.outbox.firstOrNull {
                        it.dispatchId == dataObj["dispatchId"]?.jsonPrimitive?.contentOrNull
                    }
                    OutboxEntry(
                        dispatchId = dataObj["dispatchId"]?.jsonPrimitive?.contentOrNull ?: return@runCatching null,
                        to = existing?.to ?: "",
                        deviceName = dataObj["deviceName"]?.jsonPrimitive?.contentOrNull ?: existing?.deviceName.orEmpty(),
                        projectId = existing?.projectId ?: "",
                        title = dataObj["title"]?.jsonPrimitive?.contentOrNull ?: existing?.title.orEmpty(),
                        mode = existing?.mode ?: "auto",
                        cmdId = existing?.cmdId ?: "",
                        threadId = existing?.threadId,
                        threadUrl = dataObj["threadUrl"]?.jsonPrimitive?.contentOrNull ?: existing?.threadUrl,
                        status = dataObj["status"]?.jsonPrimitive?.contentOrNull ?: existing?.status ?: "running",
                        error = dataObj["error"]?.jsonPrimitive?.contentOrNull,
                        createdAt = existing?.createdAt ?: 0L,
                        updatedAt = dataObj["updatedAt"]?.jsonPrimitive?.contentOrNull?.toLongOrNull()
                            ?: System.currentTimeMillis(),
                        lastSummary = dataObj["lastSummary"]?.jsonPrimitive?.contentOrNull ?: existing?.lastSummary,
                    )
                }.getOrNull()
                if (updated != null) {
                    _uiState.update { state ->
                        val next = (listOf(updated) + state.agent.outbox.filter { it.dispatchId != updated.dispatchId })
                            .sortedByDescending { it.updatedAt }
                        state.copy(agent = state.agent.copy(outbox = next))
                    }
                } else {
                    scope.launch { refreshOutboxList() }
                }
            }
        }
    }

    /** 统一设备列表：所有同账号已入网远端设备，供「设备 T3」与「设备 TODO」共用，顺序保持一致。 */
    fun managedDevices(): List<RelayDevice> =
        _uiState.value.relayState.devices
            .filter { it.id != _uiState.value.deviceId && it.enrolled == true }
            .sortedWith(
                compareByDescending<RelayDevice> {
                    it.online && (it.dispatch?.viewT3 == true || it.dispatch?.enabled == true || it.dispatch?.remoteDesktop == true)
                }
                    .thenByDescending { it.online }
                    .thenBy { _uiState.value.displayName(it).lowercase() },
            )

    fun viewT3Devices(): List<RelayDevice> = managedDevices()

    suspend fun fetchTurnIceServers(): List<RdIceServer> {
        val fallback = listOf(
            RdIceServer(
                urls = listOf(
                    "stun:stun.chat.bilibili.com:3478",
                    "stun:stun.miwifi.com:3478",
                ),
            ),
        )
        val el = runCatching { relayClient.request("turn", timeoutMs = 6_000L) }.getOrNull() ?: return fallback
        val parsed = runCatching { json.decodeFromJsonElement(RdTurnResponse.serializer(), el) }.getOrNull()
        return parsed?.iceServers?.takeIf { it.isNotEmpty() } ?: fallback
    }

    suspend fun openRemoteDesktop(
        toDeviceId: String,
        offerSdp: String,
        mode: String = "control",
        quality: String = "hd",
        displayId: Int? = null,
        resumeWindowId: Int? = null,
        sessionId: String = "rd-" + UUID.randomUUID().toString().replace("-", "").take(20),
    ): Result<RdOpenResult> {
        if (!_uiState.value.enrolled) {
            return Result.failure(IllegalStateException("设备尚未入网"))
        }
        if (!relayClient.awaitConnected(8_000L)) {
            return Result.failure(IllegalStateException("连不上中转，请检查手机网络"))
        }
        val args = buildJsonObject {
            put("sessionId", sessionId)
            put("offerSdp", offerSdp)
            if (mode != "control") put("mode", mode)
            if (resumeWindowId != null) put("resumeWindowId", resumeWindowId)
            put("quality", quality)
            if (displayId != null && displayId >= 0) {
                put("displayId", displayId)
            }
        }
        return when (val outcome = relayClient.dispatchCommand(toDeviceId, "rd.open", args, timeoutMs = 45_000L)) {
            is CommandOutcome.Err -> Result.failure(IllegalStateException(outcome.error))
            is CommandOutcome.Ok -> {
                val el = outcome.result ?: return Result.failure(IllegalStateException("对端未返回桌面会话信息"))
                val parsed = runCatching { json.decodeFromJsonElement(RdOpenResult.serializer(), el) }.getOrNull()
                if (parsed == null) Result.failure(IllegalStateException("桌面会话响应格式不兼容"))
                else Result.success(parsed)
            }
        }
    }

    suspend fun sendRemoteDesktopIce(
        toDeviceId: String,
        sessionId: String,
        candidates: List<RdIceCandidate>,
    ): Result<Unit> {
        val batch = candidates.take(32)
        if (batch.isEmpty()) return Result.success(Unit)
        val args = buildJsonObject {
            put("sessionId", sessionId)
            put(
                "candidates",
                JsonArray(
                    batch.map { cand ->
                        buildJsonObject {
                            put("candidate", cand.candidate)
                            cand.sdpMid?.let { put("sdpMid", it) }
                            cand.sdpMLineIndex?.let { put("sdpMLineIndex", it) }
                            cand.usernameFragment?.let { put("usernameFragment", it) }
                        }
                    },
                ),
            )
        }
        return when (val outcome = relayClient.dispatchCommand(toDeviceId, "rd.ice", args, timeoutMs = 8_000L)) {
            is CommandOutcome.Err -> Result.failure(IllegalStateException(outcome.error))
            is CommandOutcome.Ok -> Result.success(Unit)
        }
    }

    fun closeRemoteDesktopAsync(toDeviceId: String, sessionId: String, ending: Boolean = false) {
        if (sessionId.isBlank()) return
        scope.launch {
            runCatching {
                relayClient.dispatchCommand(
                    to = toDeviceId,
                    kind = "rd.close",
                    args = buildJsonObject {
                        put("sessionId", sessionId)
                        if (ending) put("ending", true)
                    },
                    timeoutMs = 5_000L,
                )
            }
        }
    }

    fun todoDevices(): List<RelayDevice> = managedDevices()

    /** 统一设备切换：同步更新设备 T3 与设备 TODO 的选中设备，在线时预拉 TODO 看板并预热 T3 隧道。 */
    fun selectDevice(deviceId: String) {
        if (deviceId.isBlank()) return
        appStore.setSelectedDeviceId(deviceId)
        _uiState.update { it.copy(selectedDeviceId = deviceId) }
        val dev = _uiState.value.relayState.devices.firstOrNull { it.id == deviceId }
        if (dev?.online == true && _uiState.value.connectionState == ConnectionState.OK) {
            val hasCache = _uiState.value.todoBoards[deviceId]?.board != null
            scope.launch { loadTodoBoard(deviceId, silent = hasCache) }
            if (dev.dispatch?.viewT3 == true) {
                scope.launch {
                    if (ensureT3Tunnel(deviceId).isSuccess) {
                        getOrCreateT3ProxyImmediate(deviceId)
                    }
                }
            }
        }
    }

    fun selectTodoDevice(deviceId: String) = selectDevice(deviceId)

    private fun updateDeviceTodoState(deviceId: String, transform: (DeviceTodoState) -> DeviceTodoState) {
        _uiState.update { cur ->
            val current = cur.todoBoards[deviceId] ?: DeviceTodoState()
            cur.copy(todoBoards = cur.todoBoards + (deviceId to transform(current)))
        }
    }

    private fun friendlyTodoError(raw: String): String = when {
        raw.contains("不支持的指令") -> "该设备的 U-Brain 版本尚未支持远程管理 TODO，请升级该设备客户端后再试。"
        raw.contains("本机没有开启接收派活") -> "该设备未开启「接收派活」，请在该设备「设置 → 集成」中开启后再试。"
        else -> raw
    }

    suspend fun loadTodoBoard(deviceId: String, silent: Boolean = false): Result<TaskBoard> {
        if (!_uiState.value.enrolled) {
            return Result.failure(IllegalStateException("设备尚未入网"))
        }
        if (!relayClient.awaitConnected(6_000L)) {
            val msg = "连不上中转，请检查手机网络"
            if (!silent) updateDeviceTodoState(deviceId) { it.copy(loading = false, error = msg) }
            return Result.failure(IllegalStateException(msg))
        }
        val dev = _uiState.value.relayState.devices.firstOrNull { it.id == deviceId }
        if (dev != null && !dev.online) {
            val msg = "该设备当前离线"
            if (!silent) updateDeviceTodoState(deviceId) { it.copy(loading = false, error = msg) }
            return Result.failure(IllegalStateException(msg))
        }
        if (!silent) {
            updateDeviceTodoState(deviceId) { it.copy(loading = true, error = null) }
        }
        return when (val outcome = relayClient.dispatchCommand(deviceId, "tasks.board", buildJsonObject { }, timeoutMs = 20_000L)) {
            is CommandOutcome.Err -> {
                val msg = friendlyTodoError(outcome.error)
                updateDeviceTodoState(deviceId) { it.copy(loading = false, error = msg) }
                Result.failure(IllegalStateException(msg))
            }
            is CommandOutcome.Ok -> {
                val parsed = outcome.result?.let {
                    runCatching { json.decodeFromJsonElement(TaskBoard.serializer(), it) }.getOrNull()
                }
                if (parsed == null) {
                    val msg = "设备返回的 TODO 数据格式无效"
                    updateDeviceTodoState(deviceId) { it.copy(loading = false, error = msg) }
                    Result.failure(IllegalStateException(msg))
                } else {
                    appStore.saveCachedTodoBoard(deviceId, parsed)
                    updateDeviceTodoState(deviceId) {
                        it.copy(
                            board = parsed,
                            loading = false,
                            error = null,
                            lastLoadedAt = System.currentTimeMillis(),
                        )
                    }
                    Result.success(parsed)
                }
            }
        }
    }

    private suspend fun mutateTodoBoard(
        deviceId: String,
        kind: String,
        args: JsonObject,
        timeoutMs: Long = 35_000L,
    ): Result<TaskBoard> {
        if (!relayClient.awaitConnected(6_000L)) {
            return Result.failure(IllegalStateException("连不上中转，请检查手机网络"))
        }
        updateDeviceTodoState(deviceId) { it.copy(mutating = true) }
        return try {
            when (val outcome = relayClient.dispatchCommand(deviceId, kind, args, timeoutMs = timeoutMs)) {
                is CommandOutcome.Err -> Result.failure(IllegalStateException(friendlyTodoError(outcome.error)))
                is CommandOutcome.Ok -> {
                    val parsed = outcome.result?.let {
                        runCatching { json.decodeFromJsonElement(TaskBoard.serializer(), it) }.getOrNull()
                    }
                    if (parsed == null) {
                        Result.failure(IllegalStateException("设备返回的 TODO 数据格式无效"))
                    } else {
                        appStore.saveCachedTodoBoard(deviceId, parsed)
                        updateDeviceTodoState(deviceId) {
                            it.copy(
                                board = parsed,
                                error = null,
                                lastLoadedAt = System.currentTimeMillis(),
                            )
                        }
                        Result.success(parsed)
                    }
                }
            }
        } finally {
            updateDeviceTodoState(deviceId) { it.copy(mutating = false) }
        }
    }

    private suspend fun uploadTodoAttachments(
        deviceId: String,
        attachments: List<PendingTodoAttachment>,
    ): Result<List<String>> {
        if (attachments.isEmpty()) return Result.success(emptyList())
        if (attachments.size > MAX_TODO_ATTACHMENTS) {
            return Result.failure(IllegalArgumentException("每个 TODO 最多可添加 4 个附件"))
        }
        if (!relayClient.awaitConnected(6_000L)) {
            return Result.failure(IllegalStateException("连不上中转，请检查手机网络"))
        }
        val uploadIds = ArrayList<String>(attachments.size)
        for (item in attachments) {
            val bytes = item.bytes
            if (bytes.isEmpty() || bytes.size > MAX_TODO_ATTACHMENT_BYTES) {
                return Result.failure(IllegalArgumentException("附件「${item.name}」不能为空且单个不能超过 10 MB"))
            }
            val uploadId = UUID.randomUUID().toString()
            var offset = 0
            while (offset < bytes.size) {
                val end = minOf(offset + TODO_BLOB_UPLOAD_CHUNK_BYTES, bytes.size)
                val chunkB64 = Base64.encodeToString(bytes, offset, end - offset, Base64.NO_WRAP)
                val isFinal = end >= bytes.size
                val args = buildJsonObject {
                    put("uploadId", uploadId)
                    put("name", item.name)
                    put("mimeType", item.mimeType.ifBlank { "application/octet-stream" })
                    put("totalBytes", bytes.size)
                    put("offset", offset)
                    put("chunk", chunkB64)
                    put("final", isFinal)
                }
                when (val outcome = relayClient.dispatchCommand(deviceId, "tasks.blob.put", args, timeoutMs = 25_000L)) {
                    is CommandOutcome.Err -> return Result.failure(IllegalStateException(friendlyTodoError(outcome.error)))
                    is CommandOutcome.Ok -> Unit
                }
                offset = end
            }
            uploadIds.add(uploadId)
        }
        return Result.success(uploadIds)
    }

    suspend fun downloadTodoAttachment(
        deviceId: String,
        taskId: String,
        image: TaskImage,
    ): Result<File> {
        if (!relayClient.awaitConnected(6_000L)) {
            return Result.failure(IllegalStateException("连不上中转，请检查手机网络"))
        }
        val dir = File(appContext.cacheDir, "todo-attachments").apply { mkdirs() }
        val safeName = image.name.replace(Regex("[^A-Za-z0-9._\\-\\u4e00-\\u9fa5]"), "_").ifBlank { "attachment" }
        val outFile = File(dir, "${image.id}_$safeName")
        if (outFile.exists() && image.sizeBytes > 0L && outFile.length() == image.sizeBytes) {
            return Result.success(outFile)
        }
        val tmpFile = File(dir, "${image.id}.part")
        return try {
            tmpFile.outputStream().buffered().use { out ->
                var offset = 0
                var total = 0
                for (page in 0 until 128) {
                    val outcome = relayClient.dispatchCommand(
                        deviceId,
                        "tasks.blob.get",
                        buildJsonObject {
                            put("taskId", taskId)
                            put("imageId", image.id)
                            put("offset", offset)
                            put("length", TODO_BLOB_DOWNLOAD_CHUNK_BYTES)
                        },
                        timeoutMs = 25_000L,
                    )
                    when (outcome) {
                        is CommandOutcome.Err -> return Result.failure(IllegalStateException(friendlyTodoError(outcome.error)))
                        is CommandOutcome.Ok -> {
                            val obj = outcome.result?.jsonObject
                                ?: return Result.failure(IllegalStateException("对端返回的附件数据格式无效"))
                            val chunkB64 = obj["chunk"]?.jsonPrimitive?.contentOrNull
                                ?: return Result.failure(IllegalStateException("对端返回的附件数据格式无效"))
                            val chunk = Base64.decode(chunkB64, Base64.DEFAULT)
                            total += chunk.size
                            if (total > MAX_TODO_ATTACHMENT_BYTES) {
                                return Result.failure(IllegalStateException("附件超过 10 MB 限制"))
                            }
                            out.write(chunk)
                            offset += chunk.size
                            val eof = obj["eof"]?.jsonPrimitive?.booleanOrNull == true
                            if (eof || chunk.isEmpty()) break
                        }
                    }
                }
            }
            if (outFile.exists()) outFile.delete()
            if (!tmpFile.renameTo(outFile)) {
                tmpFile.copyTo(outFile, overwrite = true)
                tmpFile.delete()
            }
            Result.success(outFile)
        } catch (t: Throwable) {
            runCatching { tmpFile.delete() }
            Result.failure(t)
        }
    }

    suspend fun createTodo(
        deviceId: String,
        title: String,
        description: String,
        projectId: String?,
        newProjectName: String? = null,
        newProjectCwd: String? = null,
        priority: Int = 2,
        attachments: List<PendingTodoAttachment> = emptyList(),
    ): Result<TaskBoard> {
        val cleanTitle = title.trim()
        if (cleanTitle.isEmpty()) return Result.failure(IllegalArgumentException("请填写任务标题"))
        updateDeviceTodoState(deviceId) { it.copy(mutating = true) }
        val uploadIds = try {
            val uploaded = uploadTodoAttachments(deviceId, attachments)
            if (uploaded.isFailure) {
                updateDeviceTodoState(deviceId) { it.copy(mutating = false) }
                return Result.failure(uploaded.exceptionOrNull() ?: IllegalStateException("附件上传失败"))
            }
            uploaded.getOrThrow()
        } catch (t: Throwable) {
            updateDeviceTodoState(deviceId) { it.copy(mutating = false) }
            return Result.failure(t)
        }
        val args = buildJsonObject {
            put("title", cleanTitle)
            if (description.trim().isNotEmpty()) put("description", description.trim())
            val newName = newProjectName?.trim().orEmpty()
            if (newName.isNotEmpty()) {
                put(
                    "newProject",
                    buildJsonObject {
                        put("name", newName)
                        val cleanCwd = newProjectCwd?.trim().orEmpty()
                        if (cleanCwd.isNotEmpty()) put("cwd", cleanCwd)
                    },
                )
            } else if (!projectId.isNullOrBlank()) {
                put("projectId", projectId)
            } else {
                put("projectId", JsonNull)
            }
            put("priority", priority.coerceIn(0, 3))
            if (uploadIds.isNotEmpty()) {
                put("uploadIds", JsonArray(uploadIds.map { JsonPrimitive(it) }))
            }
        }
        return mutateTodoBoard(deviceId, "tasks.create", args)
    }

    suspend fun updateTodo(
        deviceId: String,
        id: String,
        title: String,
        description: String,
        projectId: String?,
        newProjectName: String? = null,
        newProjectCwd: String? = null,
        priority: Int = 2,
        retainImageIds: List<String>? = null,
        attachments: List<PendingTodoAttachment> = emptyList(),
    ): Result<TaskBoard> {
        val cleanTitle = title.trim()
        if (cleanTitle.isEmpty()) return Result.failure(IllegalArgumentException("请填写任务标题"))
        updateDeviceTodoState(deviceId) { it.copy(mutating = true) }
        val uploadIds = try {
            val uploaded = uploadTodoAttachments(deviceId, attachments)
            if (uploaded.isFailure) {
                updateDeviceTodoState(deviceId) { it.copy(mutating = false) }
                return Result.failure(uploaded.exceptionOrNull() ?: IllegalStateException("附件上传失败"))
            }
            uploaded.getOrThrow()
        } catch (t: Throwable) {
            updateDeviceTodoState(deviceId) { it.copy(mutating = false) }
            return Result.failure(t)
        }
        val args = buildJsonObject {
            put("id", id)
            put("title", cleanTitle)
            put("description", description.trim())
            val newName = newProjectName?.trim().orEmpty()
            if (newName.isNotEmpty()) {
                put(
                    "newProject",
                    buildJsonObject {
                        put("name", newName)
                        val cleanCwd = newProjectCwd?.trim().orEmpty()
                        if (cleanCwd.isNotEmpty()) put("cwd", cleanCwd)
                    },
                )
            } else if (!projectId.isNullOrBlank()) {
                put("projectId", projectId)
            } else {
                put("projectId", JsonNull)
            }
            put("priority", priority.coerceIn(0, 3))
            if (retainImageIds != null) {
                put("retainImageIds", JsonArray(retainImageIds.map { JsonPrimitive(it) }))
            }
            if (uploadIds.isNotEmpty()) {
                put("uploadIds", JsonArray(uploadIds.map { JsonPrimitive(it) }))
            }
        }
        return mutateTodoBoard(deviceId, "tasks.update", args)
    }

    companion object {
        private const val MAX_TODO_ATTACHMENTS = 4
        private const val MAX_TODO_ATTACHMENT_BYTES = 10 * 1024 * 1024
        private const val TODO_BLOB_UPLOAD_CHUNK_BYTES = 36 * 1024
        private const val TODO_BLOB_DOWNLOAD_CHUNK_BYTES = 120 * 1024
    }

    suspend fun toggleTodoProject(deviceId: String, projectId: String, enabled: Boolean): Result<TaskBoard> =
        mutateTodoBoard(
            deviceId,
            "tasks.action",
            buildJsonObject {
                put("action", "project")
                put("projectId", projectId)
                put("enabled", enabled)
            },
        )

    suspend fun startTodo(deviceId: String, id: String): Result<TaskBoard> =
        mutateTodoBoard(
            deviceId,
            "tasks.action",
            buildJsonObject {
                put("action", "start")
                put("id", id)
            },
            timeoutMs = 45_000L,
        )

    suspend fun completeTodo(deviceId: String, id: String): Result<TaskBoard> =
        mutateTodoBoard(
            deviceId,
            "tasks.action",
            buildJsonObject {
                put("action", "complete")
                put("id", id)
            },
        )

    suspend fun retryTodo(deviceId: String, id: String): Result<TaskBoard> =
        mutateTodoBoard(
            deviceId,
            "tasks.action",
            buildJsonObject {
                put("action", "retry")
                put("id", id)
            },
            timeoutMs = 45_000L,
        )

    suspend fun approveTodo(deviceId: String, id: String, reviewSha: String): Result<TaskBoard> =
        mutateTodoBoard(
            deviceId,
            "tasks.action",
            buildJsonObject {
                put("action", "approve")
                put("id", id)
                put("reviewSha", reviewSha)
            },
            timeoutMs = 90_000L,
        )

    suspend fun rejectTodo(deviceId: String, id: String, feedback: String): Result<TaskBoard> {
        val clean = feedback.trim()
        if (clean.isEmpty()) return Result.failure(IllegalArgumentException("请填写需要修改的内容"))
        return mutateTodoBoard(
            deviceId,
            "tasks.action",
            buildJsonObject {
                put("action", "reject")
                put("id", id)
                put("feedback", clean)
            },
            timeoutMs = 45_000L,
        )
    }

    suspend fun reviewTodo(deviceId: String, id: String): Result<TaskReview> {
        if (!relayClient.awaitConnected(6_000L)) {
            return Result.failure(IllegalStateException("连不上中转，请检查手机网络"))
        }
        return when (
            val outcome = relayClient.dispatchCommand(
                deviceId,
                "tasks.review",
                buildJsonObject { put("id", id) },
                timeoutMs = 30_000L,
            )
        ) {
            is CommandOutcome.Err -> Result.failure(IllegalStateException(friendlyTodoError(outcome.error)))
            is CommandOutcome.Ok -> {
                val parsed = outcome.result?.let {
                    runCatching { json.decodeFromJsonElement(TaskReview.serializer(), it) }.getOrNull()
                }
                if (parsed == null) Result.failure(IllegalStateException("无法解析变更内容"))
                else Result.success(parsed)
            }
        }
    }

    // ─── 跨设备 tty7 终端会话（复用加密隧道 target = "tty7"） ────────────────────

    suspend fun openTty7TerminalSocket(
        deviceId: String,
        listener: UpstreamWsListener,
    ): UpstreamWs {
        if (!_uiState.value.enrolled) {
            throw IllegalStateException("设备尚未入网")
        }
        if (!relayClient.awaitConnected(6_000L)) {
            throw IllegalStateException("连不上中转，请检查手机网络")
        }
        val dev = _uiState.value.relayState.devices.firstOrNull { it.id == deviceId }
        if (dev != null && !dev.online) {
            throw IllegalStateException("该设备当前离线")
        }
        if (dev != null && dev.dispatch?.viewT3 != true) {
            throw IllegalStateException("该设备尚未开启「允许远程查看 T3/终端」")
        }
        val s1 = tunnelClient.session(deviceId)
        return try {
            s1.openSocket("/api/deck/tty7/terminal", emptyList(), listener, target = TUNNEL_TARGET_TTY7)
        } catch (t: Throwable) {
            if (s1.closed) {
                tunnelClient.session(deviceId)
                    .openSocket("/api/deck/tty7/terminal", emptyList(), listener, target = TUNNEL_TARGET_TTY7)
            } else {
                throw t
            }
        }
    }

    private fun updateDeviceTty7State(deviceId: String, transform: (DeviceTty7State) -> DeviceTty7State) {
        _uiState.update { cur ->
            val existing = cur.tty7Boards[deviceId] ?: DeviceTty7State()
            cur.copy(tty7Boards = cur.tty7Boards + (deviceId to transform(existing)))
        }
    }

    internal suspend fun almaSession(deviceId: String): TunnelSession {
        check(_uiState.value.enrolled && managedDevices().any {
            it.id == deviceId && it.online && it.dispatch?.viewT3 == true
        }) { "电脑离线或尚未开放设备连接" }
        check(relayClient.awaitConnected(6000L)) { "无法连接中转，请检查网络" }
        return tunnelClient.session(deviceId)
    }

    internal suspend fun mission(deviceId: String, route: String, input: JsonObject? = null): JsonObject {
        require(deviceId.isNotBlank() && route.matches(Regex("[a-z0-9/-]+")))
        check(_uiState.value.enrolled) { "请先在设置中完成入网" }
        check(relayClient.awaitConnected(6000L)) { "无法连接中转，请检查网络" }
        return missionRequest(tunnelClient, deviceId, route, input)
    }

    // ── 邮箱：经端到端加密隧道向对端要，授权码留在对端（daemon `mail/phone.ts`）──

    /**
     * 返回对端的 JSON 文本。请求没发出去或对端明确回了错，失败是 [MailRequestException]；
     * 发出后连接断了、等不到回音是别的异常（这时对端可能已经处理了）。说明是原话，界面再换成好懂的说法。
     */
    private suspend fun fetchMailJson(deviceId: String, method: String, path: String, body: String? = null): Result<String> {
        if (!_uiState.value.enrolled) return Result.failure(MailRequestException("设备尚未入网"))
        if (!relayClient.awaitConnected(6_000L)) return Result.failure(MailRequestException("连不上中转，请检查手机网络"))
        val dev = _uiState.value.relayState.devices.firstOrNull { it.id == deviceId }
        if (dev != null && !dev.online) return Result.failure(MailRequestException("该设备当前离线"))
        val headers = if (body != null) listOf("content-type" to "application/json") else emptyList()
        val bytes = body?.toByteArray(Charsets.UTF_8)
        val first = try {
            tunnelClient.session(deviceId)
        } catch (t: Throwable) {
            currentCoroutineContext().ensureActive()
            return Result.failure(MailRequestException(t.message ?: "连不上这台设备"))
        }
        return try {
            val resp = try {
                first.fetch(path, method, headers, bytes, target = TUNNEL_TARGET_DEVICE)
            } catch (t: Throwable) {
                currentCoroutineContext().ensureActive()
                // 隧道断了只重试读；回复交给用户决定（同一封重发对端也只发一次）。
                if (first.closed && method == "GET") {
                    tunnelClient.session(deviceId).fetch(path, method, headers, bytes, target = TUNNEL_TARGET_DEVICE)
                } else {
                    throw t
                }
            }
            val text = String(resp.body, Charsets.UTF_8)
            if (resp.status in 200..299) {
                Result.success(text)
            } else {
                val message = runCatching { json.decodeFromString(MailErrorResponse.serializer(), text).error?.message }.getOrNull()
                Result.failure(MailRequestException(message?.takeIf { it.isNotBlank() } ?: "邮箱操作失败（HTTP ${resp.status}）"))
            }
        } catch (t: Throwable) {
            currentCoroutineContext().ensureActive()
            // 对端在隧道层直接拒绝（版本旧、没开放）时请求也没被处理。
            if (t.message?.contains("无效的设备总览请求") == true) Result.failure(MailRequestException(t.message!!)) else Result.failure(t)
        }
    }

    private fun mailQuery(vararg pairs: Pair<String, String?>): String =
        pairs.filter { it.second != null }
            .joinToString("&") { (k, v) -> "$k=${java.net.URLEncoder.encode(v, "UTF-8")}" }

    suspend fun loadMailOverview(deviceId: String): Result<MailOverview> =
        fetchMailJson(deviceId, "GET", "/mailbox/overview").mapCatching { json.decodeFromString(MailOverview.serializer(), it) }

    /** [accountId] 为 null 时是所有邮箱收件箱合在一起。 */
    suspend fun loadMailMessages(deviceId: String, accountId: String?, unreadOnly: Boolean, cursor: String?): Result<MailListView> {
        val query = mailQuery("accountId" to accountId, "filter" to if (unreadOnly) "unread" else null, "cursor" to cursor, "limit" to "40")
        return fetchMailJson(deviceId, "GET", "/mailbox/messages?$query")
            .mapCatching { json.decodeFromString(MailListView.serializer(), it) }
    }

    suspend fun loadMailMessage(deviceId: String, id: Long): Result<MailDetail> =
        fetchMailJson(deviceId, "GET", "/mailbox/message?id=$id").mapCatching { json.decodeFromString(MailDetail.serializer(), it) }

    /** [remote] 为 true 时让对端去邮箱服务器上搜（较慢，能搜到本地没有的）。 */
    suspend fun searchMail(deviceId: String, query: String, accountId: String?, remote: Boolean): Result<MailSearchView> {
        val q = mailQuery("q" to query, "accountId" to accountId, "remote" to if (remote) "1" else null)
        return fetchMailJson(deviceId, "GET", "/mailbox/search?$q").mapCatching { json.decodeFromString(MailSearchView.serializer(), it) }
    }

    suspend fun setMailSeen(deviceId: String, ids: List<Long>, seen: Boolean): Result<Unit> =
        fetchMailJson(deviceId, "POST", "/mailbox/flags", json.encodeToString(MailFlagRequest.serializer(), MailFlagRequest(ids, seen)))
            .map { }

    /** 让对端立刻去收一次信，返回收完后的概况。 */
    suspend fun syncMail(deviceId: String): Result<MailOverview> =
        fetchMailJson(deviceId, "POST", "/mailbox/sync", "{}").mapCatching { json.decodeFromString(MailOverview.serializer(), it) }

    /** 同一个 [MailReplyRequest.sendId] 重发，对端只发一次。 */
    suspend fun replyMail(deviceId: String, request: MailReplyRequest): Result<MailSendResult> =
        fetchMailJson(deviceId, "POST", "/mailbox/reply", json.encodeToString(MailReplyRequest.serializer(), request))
            .mapCatching { json.decodeFromString(MailSendResult.serializer(), it) }
            .recoverCatching { error ->
                if (error is MailRequestException) throw error
                throw MailUnsureException()
            }

    private suspend fun fetchTty7Json(
        deviceId: String,
        method: String,
        path: String,
        body: JsonObject? = null,
    ): Result<String> {
        if (!_uiState.value.enrolled) {
            return Result.failure(IllegalStateException("设备尚未入网"))
        }
        if (!relayClient.awaitConnected(6_000L)) {
            return Result.failure(IllegalStateException("连不上中转，请检查手机网络"))
        }
        val dev = _uiState.value.relayState.devices.firstOrNull { it.id == deviceId }
        if (dev != null && !dev.online) {
            return Result.failure(IllegalStateException("该设备当前离线"))
        }
        if (dev != null && dev.dispatch?.viewT3 != true) {
            return Result.failure(IllegalStateException("该设备尚未开启「允许远程查看 T3/终端」"))
        }
        val headers = if (body != null) listOf("content-type" to "application/json") else emptyList()
        val bodyBytes = body?.let {
            json.encodeToString(JsonObject.serializer(), it).toByteArray(Charsets.UTF_8)
        }
        return try {
            val s1 = tunnelClient.session(deviceId)
            val resp = try {
                s1.fetch(path, method, headers, bodyBytes, target = TUNNEL_TARGET_TTY7)
            } catch (t: Throwable) {
                if (s1.closed && method.equals("GET", ignoreCase = true)) {
                    tunnelClient.session(deviceId).fetch(path, method, headers, bodyBytes, target = TUNNEL_TARGET_TTY7)
                } else {
                    throw t
                }
            }
            val hasMarker = resp.headers.any {
                it.first.equals(TUNNEL_TTY7_HEADER, ignoreCase = true) && it.second.trim() == "1"
            }
            if (!hasMarker) {
                return Result.failure(IllegalStateException("对端设备版本较旧，升级对端 U-Brain 后即可查看终端会话"))
            }
            val text = String(resp.body, Charsets.UTF_8)
            if (resp.status !in 200..299) {
                val errMsg = runCatching {
                    json.parseToJsonElement(text).jsonObject["error"]?.jsonObject?.get("message")?.jsonPrimitive?.contentOrNull
                }.getOrNull()
                return Result.failure(IllegalStateException(errMsg ?: "对端终端操作失败（HTTP ${resp.status}）"))
            }
            Result.success(text)
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    suspend fun loadTty7Sessions(deviceId: String, silent: Boolean = false): Result<Tty7SessionsResponse> {
        if (!silent) {
            updateDeviceTty7State(deviceId) { it.copy(loading = true, error = null) }
        }
        val raw = fetchTty7Json(deviceId, "GET", "/api/deck/tty7/sessions")
        return raw.fold(
            onSuccess = { text ->
                val parsed = runCatching { json.decodeFromString(Tty7SessionsResponse.serializer(), text) }.getOrNull()
                if (parsed == null) {
                    val msg = "对端终端数据格式无效"
                    updateDeviceTty7State(deviceId) { it.copy(loading = false, error = msg) }
                    Result.failure(IllegalStateException(msg))
                } else {
                    updateDeviceTty7State(deviceId) {
                        it.copy(
                            data = parsed,
                            loading = false,
                            error = null,
                            lastLoadedAt = System.currentTimeMillis(),
                        )
                    }
                    Result.success(parsed)
                }
            },
            onFailure = { err ->
                val msg = err.message ?: "无法读取终端会话"
                updateDeviceTty7State(deviceId) { it.copy(loading = false, error = msg) }
                Result.failure(err)
            },
        )
    }

    suspend fun refreshAllTty7Sessions(silent: Boolean = false) {
        if (!_uiState.value.enrolled) return
        if (!relayClient.awaitConnected(5_000L)) return
        val targets = managedDevices().filter { it.online && it.dispatch?.viewT3 == true }
        if (targets.isEmpty()) return
        coroutineScope {
            targets.map { dev ->
                async {
                    val hasData = _uiState.value.tty7Boards[dev.id]?.data != null
                    loadTty7Sessions(dev.id, silent = silent || hasData)
                }
            }.awaitAll()
        }
    }

    suspend fun startTty7Session(
        deviceId: String,
        cwd: String,
        harness: String,
        workspace: String? = null,
    ): Result<Tty7StartResponse> {
        val cleanCwd = cwd.trim()
        if (cleanCwd.isEmpty()) return Result.failure(IllegalArgumentException("请填写工作目录"))
        val body = buildJsonObject {
            put("cwd", cleanCwd)
            put("harness", harness)
            if (!workspace.isNullOrBlank()) put("workspace", workspace.trim())
        }
        val raw = fetchTty7Json(deviceId, "POST", "/api/deck/tty7/start", body)
        return raw.fold(
            onSuccess = { text ->
                val parsed = runCatching { json.decodeFromString(Tty7StartResponse.serializer(), text) }.getOrNull()
                if (parsed == null) {
                    Result.failure(IllegalStateException("新建会话返回格式无效"))
                } else {
                    scope.launch { loadTty7Sessions(deviceId, silent = true) }
                    Result.success(parsed)
                }
            },
            onFailure = { Result.failure(it) },
        )
    }

    suspend fun renameTty7Session(deviceId: String, pane: Int, name: String): Result<Unit> {
        val body = buildJsonObject {
            put("pane", pane)
            put("name", name.trim())
        }
        return fetchTty7Json(deviceId, "POST", "/api/deck/tty7/rename", body).map {
            scope.launch { loadTty7Sessions(deviceId, silent = true) }
        }
    }

    suspend fun deleteTty7Session(deviceId: String, pane: Int): Result<Unit> {
        val body = buildJsonObject {
            put("pane", pane)
        }
        return fetchTty7Json(deviceId, "POST", "/api/deck/tty7/delete", body).map {
            scope.launch { loadTty7Sessions(deviceId, silent = true) }
        }
    }

    fun setTty7ViewingAsync(deviceId: String, pane: Int?) {
        scope.launch {
            val body = buildJsonObject {
                if (pane != null) put("pane", pane) else put("pane", JsonNull)
            }
            runCatching { fetchTty7Json(deviceId, "POST", "/api/deck/tty7/viewing", body) }
        }
    }

    suspend fun conversation(
        deviceId: String,
        pane: Int,
        action: String = "read",
        brief: Boolean = false,
        stamp: String? = null,
        index: Int? = null,
        text: String? = null,
        session: String? = null,
        id: String? = null,
    ): Result<ConversationResponse> {
        val body = buildJsonObject {
            put("pane", pane)
            put("action", action)
            if (brief) put("brief", true)
            stamp?.let { put("stamp", it) }
            index?.let { put("index", it) }
            text?.let { put("text", it) }
            session?.let { put("session", it) }
            id?.let { put("id", it) }
        }
        return fetchTty7Json(deviceId, "POST", "/api/deck/tty7/conversation", body).mapCatching {
            val response = json.decodeFromString(ConversationResponse.serializer(), it)
            if (!response.ok) error(response.error ?: "会话操作失败")
            response
        }
    }

    suspend fun fetchTty7Screen(deviceId: String, pane: Int, lines: Int = 400): Result<String> {
        val clamped = lines.coerceIn(40, 400)
        return fetchTty7Json(deviceId, "GET", "/api/deck/tty7/screen?pane=$pane&lines=$clamped").mapCatching { raw ->
            val obj = json.parseToJsonElement(raw).jsonObject
            obj["text"]?.jsonPrimitive?.contentOrNull.orEmpty()
        }
    }

    suspend fun pasteTty7Image(
        deviceId: String,
        bytes: ByteArray,
        contentType: String,
    ): Result<String> {
        if (!_uiState.value.enrolled) {
            return Result.failure(IllegalStateException("设备尚未入网"))
        }
        if (bytes.isEmpty()) {
            return Result.failure(IllegalArgumentException("图片内容为空"))
        }
        if (bytes.size > 10 * 1024 * 1024) {
            return Result.failure(IllegalArgumentException("图片超过 10 MB 上限"))
        }
        if (!relayClient.awaitConnected(6_000L)) {
            return Result.failure(IllegalStateException("连不上中转，请检查手机网络"))
        }
        val dev = _uiState.value.relayState.devices.firstOrNull { it.id == deviceId }
        if (dev != null && !dev.online) {
            return Result.failure(IllegalStateException("该设备当前离线"))
        }
        if (dev != null && dev.dispatch?.viewT3 != true) {
            return Result.failure(IllegalStateException("该设备尚未开启「允许远程查看 T3/终端」"))
        }
        val cleanMime = contentType.substringBefore(';').trim().lowercase()
        val headers = listOf("content-type" to cleanMime)
        return try {
            val s1 = tunnelClient.session(deviceId)
            val resp = try {
                s1.fetch("/api/deck/tty7/paste-image", "POST", headers, bytes, target = TUNNEL_TARGET_TTY7)
            } catch (t: Throwable) {
                if (s1.closed) {
                    tunnelClient.session(deviceId)
                        .fetch("/api/deck/tty7/paste-image", "POST", headers, bytes, target = TUNNEL_TARGET_TTY7)
                } else {
                    throw t
                }
            }
            val hasMarker = resp.headers.any {
                it.first.equals(TUNNEL_TTY7_HEADER, ignoreCase = true) && it.second.trim() == "1"
            }
            if (!hasMarker) {
                return Result.failure(IllegalStateException("对端设备版本较旧，升级对端 U-Brain 后即可发送图片"))
            }
            val text = String(resp.body, Charsets.UTF_8)
            if (resp.status !in 200..299) {
                val errMsg = runCatching {
                    json.parseToJsonElement(text).jsonObject["error"]?.jsonObject?.get("message")?.jsonPrimitive?.contentOrNull
                }.getOrNull()
                return Result.failure(IllegalStateException(errMsg ?: "上传图片失败（HTTP ${resp.status}）"))
            }
            val remotePath = runCatching {
                json.parseToJsonElement(text).jsonObject["path"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            }.getOrDefault("")
            if (remotePath.isEmpty()) {
                Result.failure(IllegalStateException("对端未返回图片路径"))
            } else {
                Result.success(remotePath)
            }
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }
}

