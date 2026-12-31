package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.net.MailRequestException
import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*
import java.util.UUID

internal typealias PhoneRequest = suspend (device: String, path: String, body: String?) -> String

internal class ReleaseWorkspace(private val request: PhoneRequest, private val scope: CoroutineScope,
    private val receipts: ReceiptStore? = null,
    private val onSettled: (String, Release) -> Unit = { _, _ -> }) {
    var deviceId by mutableStateOf<String?>(null)
    private val sessions = mutableMapOf<String, ReleaseSession>()
    fun session(id: String) = sessions.getOrPut(id) { ReleaseSession(id, request, scope, receipts, onSettled) }

    // Background refreshes are read-only and restricted to hosts with observed pending work.
    fun pollPending(online: Set<String>, owner: CoroutineScope) {
        for (s in sessions.values) {
            if (s.device !in online || s.observed || s.loading || s.sending || !s.tracking) continue
            owner.launch { s.refresh() }
        }
    }
}

internal enum class ReleaseSheet { Project, Branch, Mode, Ticket, Receipt }

internal data class ReleaseReview(val command: JsonObject, val release: Release? = null) {
    val action get() = command.getValue("action").jsonPrimitive.content
    val id get() = command.getValue("id").jsonPrimitive.content
}

internal class ReleaseSession(val device: String, private val request: PhoneRequest, private val scope: CoroutineScope,
    private val receipts: ReceiptStore? = null,
    private val onSettled: (String, Release) -> Unit = { _, _ -> }) {
    private val json = Json { ignoreUnknownKeys = true }
    var draft by mutableStateOf(ReleaseDraft())
    var board by mutableStateOf<ReleaseBoard?>(null)
        private set
    var projects by mutableStateOf<List<String>>(emptyList())
        private set
    var review by mutableStateOf<ReleaseReview?>(null)
    var sheet by mutableStateOf<ReleaseSheet?>(null)
    var query by mutableStateOf("")
    var ticket by mutableStateOf("")
    var selected by mutableStateOf<String?>(null)
    var history by mutableStateOf(false)
    var filter by mutableStateOf("全部")
    var problem by mutableStateOf<String?>(null)
    var loading by mutableStateOf(false)
        private set
    var sending by mutableStateOf(false)
        private set
    var uncertain by mutableStateOf(receipts?.get(device))
        private set
    var receiptChecked by mutableStateOf(false)
        private set
    var observed = false
    private var pending = emptyMap<String, Int>()
    private var revoked = false
    val tracking get() = !revoked && (pending.isNotEmpty() || (uncertain != null && !receiptChecked))
    private var previousRequest: ReleaseReceipt? = null
    private var version = 0
    val current get() = board?.releases?.find { it.id == selected }

    fun open(next: ReleaseSheet) {
        query = ""
        sheet = next
    }

    fun environment(env: String) {
        if (env == draft.env || sending) return
        ++version
        loading = false
        problem = null
        projects = emptyList()
        draft = ReleaseDraft(env = env)
    }

    private fun accept(next: ReleaseBoard) {
        revoked = false
        val running = pending
        pending = next.releases.filter { it.busy }.associate { it.id to it.revision }
        board = next
        for (r in next.releases) {
            val prior = running[r.id] ?: continue
            if (!r.busy && r.revision > prior) onSettled(device, r)
        }
        val lost = uncertain ?: return
        receiptChecked = true
        val found = next.releases.find { it.id == lost.id } ?: return
        if (lost.revision != null && found.revision <= lost.revision) return
        receipts?.remove(device)
        uncertain = null
        sheet = null
        history = true
        selected = found.id
    }

    fun acknowledgeMissingReceipt() {
        val lost = uncertain ?: return
        if (loading || !receiptChecked || board?.connection != "ready") return
        if (lost.action == "build") previousRequest = lost
        receipts?.remove(device)
        uncertain = null
        sheet = null
    }

    private fun invalidate() {
        board = null
        sheet = null
        review = null
        projects = emptyList()
    }

    // One foreground read at a time. Poll results from a previous selection never replace a newer reply.
    private suspend fun read(path: String, receive: (String) -> Unit) {
        if (sending) return
        val seq = ++version
        loading = true
        try {
            val text = request(device, "/dpaas/$path", null)
            if (seq != version) return
            problem = null
            receive(text)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (seq == version) {
                if (e is MailRequestException && e.status == 403) {
                    revoked = true
                    pending = emptyMap()
                    receiptChecked = false
                }
                if (path == "board" || path == "login" || (e is MailRequestException && e.status == 403)) invalidate()
                problem = if (e.message?.contains("无效的设备总览请求") == true) "执行端版本较旧，请更新电脑端 U-Brain。" else e.message ?: "请求失败，请重新连接"
            }
        } finally {
            if (seq == version) loading = false
        }
    }

    suspend fun refresh() = read("board") { accept(json.decodeFromString(it)) }
    fun reload() { if (!loading) scope.launch { refresh() } }
    fun login() { if (!loading) scope.launch { read("login") { accept(json.decodeFromString(it)) } } }
    fun chooseProject() {
        if (draft.env.isEmpty() || loading) return
        scope.launch {
            read("projects/${draft.env}") {
                projects = json.decodeFromString(it)
                open(ReleaseSheet.Project)
            }
        }
    }

    fun project(app: String) {
        sheet = null
        val env = draft.env
        scope.launch {
            read("project/$env/$app") {
                val project = json.decodeFromString<ReleaseProject>(it)
                require(project.env == env && project.app == app)
                val previous = draft
                draft = previous.copy(project = project, branch = previous.branch?.takeIf { b ->
                    previous.project?.app == app && b in project.branches
                }, name = if (previous.project?.app == app) previous.name else "")
                open(ReleaseSheet.Branch)
            }
        }
    }

    fun prepare() {
        if (!draft.valid || uncertain != null || sending) return
        // If the platform has no trace of a lost build, reuse its id on an identical, explicitly confirmed request.
        val id = previousRequest?.takeIf {
            it.fingerprint == ReleaseReceipt.fingerprint(draft.command(it.id).toString())
        }?.id ?: UUID.randomUUID().toString()
        review = ReleaseReview(draft.command(id))
    }

    fun follow(release: Release, action: String) {
        if (action == "attach" && sheet != ReleaseSheet.Ticket) {
            ticket = ""
            open(ReleaseSheet.Ticket)
            return
        }
        val operation = ReleaseReview(release.follow(action, ticket.trim()), release)
        sheet = null
        if (action == "refresh") send(operation) else review = operation
    }

    fun send(operation: ReleaseReview) {
        if (sending || board?.connection != "ready" || uncertain != null) return
        // The revision and ticket in this immutable snapshot are the ones the user reviewed.
        if (operation.release != null && (operation.id != current?.id ||
                operation.release.revision != current?.revision || operation.release.pid != current?.pid)) {
            review = null
            problem = "工单已更新，请重新核对"
            return
        }
        if (operation.action == "build" && (!draft.valid || operation.command != draft.command(operation.id))) {
            review = null
            problem = "发布信息已变化，请重新核对"
            return
        }
        sending = true
        review = null
        problem = null
        loading = false
        ++version
        scope.launch {
            val body = operation.command.toString()
            val marker = ReleaseReceipt(operation.id, operation.action, operation.release?.revision,
                operation.command["mode"]?.jsonPrimitive?.content, ReleaseReceipt.fingerprint(body))
            try {
                if (receipts?.save(device, marker) == false) {
                    problem = "无法保存请求号，未发送操作。请检查手机存储空间。"
                    return@launch
                }
                val text = request(device, "/dpaas/action", body)
                val next = json.decodeFromString<ReleaseBoard>(text)
                check(next.releases.any { it.id == operation.id })
                accept(next)
                receipts?.remove(device)
                if (previousRequest?.id == operation.id) previousRequest = null
                history = true
                selected = operation.id
                filter = "全部"
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e !is MailRequestException || (e.status ?: 0) >= 500) {
                    receiptChecked = false
                    uncertain = marker
                } else {
                    receipts?.remove(device)
                    if (e.status == 403) { revoked = true; invalidate() }
                    problem = e.message
                }
            } finally {
                sending = false
            }
        }
    }
}

