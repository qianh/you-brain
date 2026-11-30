package ai.youbrain.mobile.data

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class DispatchProject(
    val id: String,
    val name: String,
)

@Serializable
data class HelloT3Info(
    val ready: Boolean = false,
    val version: String? = null,
)

@Serializable
data class HelloDispatch(
    val enabled: Boolean = false,
    val t3: HelloT3Info = HelloT3Info(),
    val projects: List<DispatchProject> = emptyList(),
    val maxMode: String = "auto",
    val viewT3: Boolean? = null,
    val remoteDesktop: Boolean? = null,
    val role: String? = null,
)

@Serializable
data class RelayDevice(
    val id: String,
    val name: String,
    val online: Boolean = false,
    val enrolled: Boolean? = null,
    val publicKey: String? = null,
    val dispatch: HelloDispatch? = null,
)

@Serializable
data class RelayBoundChat(
    val name: String,
)

@Serializable
data class RelayBotInfo(
    val username: String = "",
    val name: String = "",
)

@Serializable
data class RelayState(
    val bot: RelayBotInfo? = null,
    val bound: RelayBoundChat? = null,
    val routerDeviceId: String? = null,
    /** 中转目录（新版中转才带）：可切换的中转、推荐哪台、当前连的是哪台。 */
    val directory: RelayDirectory? = null,
    val devices: List<RelayDevice> = emptyList(),
)

@Serializable
data class RelayDirectoryEntry(
    val id: String,
    val label: String,
    val url: String,
)

@Serializable
data class RelayDirectory(
    val relays: List<RelayDirectoryEntry> = emptyList(),
    @SerialName("default") val defaultId: String = "",
    val self: String? = null,
)

@Serializable
data class MobilePushItem(
    val seq: Long,
    val ts: Long,
    val deviceId: String,
    val deviceName: String,
    val kind: String,
    val status: String? = null,
    val title: String,
    val body: String,
    val link: String? = null,
    val threadId: String? = null,
    val replyToken: String? = null,
)

@Serializable
data class PushesPullResult(
    val items: List<MobilePushItem> = emptyList(),
    val latestSeq: Long = 0L,
)

@Serializable
data class AgentSessionSummary(
    val sessionId: String,
    val threadId: String? = null,
    val threadUrl: String? = null,
    val projectId: String? = null,
    /** 开线程时实际使用的模型；草稿会话为 null。 */
    val model: AgentModelSelection? = null,
    val title: String = "主控会话",
    val status: String = "idle",
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class AgentModelSelection(
    val instanceId: String,
    val model: String,
)

@Serializable
data class AgentModelEntry(
    val id: String,
    val label: String = id,
)

@Serializable
data class AgentProviderModels(
    val instanceId: String,
    val driverKind: String? = null,
    val displayName: String = instanceId,
    val models: List<AgentModelEntry> = emptyList(),
)

@Serializable
data class AgentModelsResponse(
    val providers: List<AgentProviderModels> = emptyList(),
    /** 主控设备策略里固定的模型；null 表示由 T3 项目默认模型决定。 */
    val defaultSelection: AgentModelSelection? = null,
)

@Serializable
data class AgentSessionResponse(
    val activeSessionId: String,
    val sessions: List<AgentSessionSummary> = emptyList(),
    val defaultProject: DispatchProject? = null,
    val conversation: AgentReadResponse? = null,
)

@Serializable
data class AgentSendResponse(
    val sessionId: String,
    val threadId: String,
    val threadUrl: String = "",
    val delivery: String = "started",
    val mode: String = "auto",
    val capped: Boolean = false,
)

@Serializable
data class AgentMessage(
    val position: Int,
    val role: String,
    val text: String,
    val runId: String? = null,
)

@Serializable
data class OutboxEntry(
    val dispatchId: String,
    val to: String,
    val deviceName: String,
    val projectId: String,
    val title: String,
    val mode: String,
    val cmdId: String,
    val threadId: String? = null,
    val threadUrl: String? = null,
    val status: String,
    val error: String? = null,
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
    val lastSummary: String? = null,
)

@Serializable
data class AgentReadResponse(
    val sessionId: String? = null,
    val title: String = "主控会话",
    val threadId: String? = null,
    val threadUrl: String? = null,
    val state: String = "idle",
    val activity: String? = null,
    val messages: List<AgentMessage> = emptyList(),
    val outbox: List<OutboxEntry> = emptyList(),
)

@Serializable
data class CachedAgentSnapshot(
    val masterDeviceId: String,
    val activeSessionId: String? = null,
    val threadUrl: String? = null,
    val sessions: List<AgentSessionSummary> = emptyList(),
    val messages: List<AgentMessage> = emptyList(),
    val outbox: List<OutboxEntry> = emptyList(),
)

@Serializable
data class DispatchListResponse(
    val entries: List<OutboxEntry> = emptyList(),
)

@Serializable
data class DispatchFollowupResponse(
    val ok: Boolean,
    val dispatchId: String,
    val threadId: String? = null,
    val error: String? = null,
)

@Serializable
data class DispatchRefreshResponse(
    val ok: Boolean,
    val dispatchId: String,
    val state: String? = null,
    val summary: String? = null,
    val error: String? = null,
    val link: String? = null,
    val entry: OutboxEntry? = null,
)

@Serializable
data class T3StartResponse(
    val threadId: String,
    val threadUrl: String,
    val mode: String,
    val capped: Boolean,
)

@Serializable
data class NoticeReplyResponse(
    val ok: Boolean = true,
    val targetName: String = "",
)

enum class ConnectionState {
    OFF,
    CONNECTING,
    OK,
    ERROR,
}

@Serializable
data class EnrollmentConfig(
    val relayUrl: String,
    val deviceId: String,
    val deviceName: String,
    /** true：用户手动选定了这台中转；false：自动跟随中转目录推荐的那台。 */
    val relayPinned: Boolean = false,
    /** 最近一次拿到的中转目录（不含 self），连不上当前中转时也能在设置里切回别的。 */
    val relayDirectory: RelayDirectory? = null,
)

@Serializable
data class TaskProject(
    val id: String,
    val name: String,
    val cwd: String = "",
    val enabled: Boolean = false,
)

@Serializable
data class TaskImage(
    val id: String,
    val name: String,
    val mimeType: String = "",
    val sizeBytes: Long = 0L,
    val kind: String? = null,
) {
    val isImage: Boolean
        get() = kind == "image" || (kind == null && mimeType in IMAGE_MIME_TYPES)

    companion object {
        private val IMAGE_MIME_TYPES = setOf("image/png", "image/jpeg", "image/gif", "image/webp")
    }
}

data class PendingTodoAttachment(
    val localId: String,
    val name: String,
    val mimeType: String,
    val bytes: ByteArray,
) {
    val sizeBytes: Long get() = bytes.size.toLong()
}

@Serializable
data class TaskWorktreeBlock(
    val uncommitted: Int = 0,
    val untracked: Int = 0,
)

@Serializable
data class TaskRun(
    val projectCwd: String = "",
    val requestId: String? = null,
    val threadId: String? = null,
    val threadUrl: String? = null,
    val reviewSha: String? = null,
    val summary: String = "",
    val error: String? = null,
    val branch: String? = null,
    val worktreePath: String? = null,
    val baseSha: String? = null,
    val merged: Boolean? = null,
)

@Serializable
data class DevelopmentTask(
    val id: String,
    val title: String,
    val description: String = "",
    val images: List<TaskImage> = emptyList(),
    val projectId: String? = null,
    val priority: Int = 2,
    val status: String = "queued",
    val createdAt: String = "",
    val updatedAt: String = "",
    val run: TaskRun? = null,
    val manual: Boolean? = null,
    val completedManually: Boolean? = null,
    val error: String? = null,
    val worktreeBlock: TaskWorktreeBlock? = null,
)

@Serializable
data class TaskBoard(
    val projects: List<TaskProject> = emptyList(),
    val tasks: List<DevelopmentTask> = emptyList(),
    val connectionError: String? = null,
)

@Serializable
data class TaskReview(
    val task: DevelopmentTask,
    val headSha: String,
    val baseSha: String,
    val stat: String = "",
    val diff: String = "",
    val truncated: Boolean = false,
)

@Serializable
data class RdIceServer(
    val urls: List<String> = emptyList(),
    val username: String? = null,
    val credential: String? = null,
)

@Serializable
data class RdTurnResponse(
    val iceServers: List<RdIceServer> = emptyList(),
    val ttl: Int = 3600,
)

@Serializable
data class RdIceCandidate(
    val candidate: String,
    val sdpMid: String? = null,
    val sdpMLineIndex: Int? = null,
    val usernameFragment: String? = null,
)

@Serializable
data class RdDisplayInfo(
    val id: Int,
    val name: String,
    val width: Int,
    val height: Int,
    val scaleFactor: Double = 2.0,
    val primary: Boolean = false,
)

@Serializable
data class RdPermissions(
    val screenRecording: Boolean = true,
    val accessibility: Boolean = true,
)

@Serializable
data class RdOpenResult(
    val sessionId: String,
    val answerSdp: String,
    val displays: List<RdDisplayInfo> = emptyList(),
    val activeDisplayId: Int = 0,
    val permissions: RdPermissions = RdPermissions(),
)

@Serializable
data class RdIceEventPayload(
    val sessionId: String,
    val candidates: List<RdIceCandidate> = emptyList(),
)

@Serializable
data class RdStateEventPayload(
    val sessionId: String,
    val state: String,
    val displays: List<RdDisplayInfo>? = null,
    val activeDisplayId: Int? = null,
    val permissions: RdPermissions? = null,
    val error: String? = null,
)

sealed interface RdPeerEvent {
    val from: String
    val sessionId: String

    data class Ice(
        override val from: String,
        override val sessionId: String,
        val candidates: List<RdIceCandidate>,
    ) : RdPeerEvent

    data class State(
        override val from: String,
        override val sessionId: String,
        val state: String,
        val displays: List<RdDisplayInfo>? = null,
        val activeDisplayId: Int? = null,
        val permissions: RdPermissions? = null,
        val error: String? = null,
    ) : RdPeerEvent
}

@Serializable
data class Tty7Workspace(
    val id: String,
    val name: String,
    val attached: Boolean = false,
)

@Serializable
data class Tty7Harness(
    val id: String,
    val label: String,
)

@Serializable
data class Tty7Appearance(
    val fontFamily: String = "",
    val fontSize: Int = 13,
    val lineHeight: Double = 1.2,
)

@Serializable
data class Tty7Session(
    val pane: Int,
    val workspaceId: String = "",
    val workspaceName: String = "",
    val tabId: String = "",
    val tabLabel: String? = null,
    val tabNamed: Boolean? = null,
    val task: String? = null,
    val agent: String? = null,
    val cwd: String = "",
    val hibernated: Boolean = false,
    val status: String? = null,
    val statusMessage: String? = null,
    val model: String? = null,
)

@Serializable
data class Tty7SessionsResponse(
    val available: Boolean = false,
    val detail: String = "",
    val workspaces: List<Tty7Workspace> = emptyList(),
    val sessions: List<Tty7Session> = emptyList(),
    val harnesses: List<Tty7Harness> = emptyList(),
    val appearance: Tty7Appearance? = null,
)

@Serializable
data class Tty7StartResponse(
    val pane: Int,
    val workspaceId: String = "",
    val tabId: String = "",
)

data class DeviceTty7State(
    val data: Tty7SessionsResponse? = null,
    val loading: Boolean = false,
    val error: String? = null,
    val lastLoadedAt: Long = 0L,
)

data class ActiveTerminalTarget(
    val deviceId: String,
    val pane: Int,
    val title: String = "",
)

enum class DeckMode {
    T3,
    TERMINAL,
}



