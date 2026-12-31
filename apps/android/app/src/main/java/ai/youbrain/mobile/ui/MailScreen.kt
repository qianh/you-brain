package ai.youbrain.mobile.ui

import android.annotation.SuppressLint
import android.content.Intent
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.layout.imePadding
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
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import ai.youbrain.mobile.data.ConnectionState
import ai.youbrain.mobile.data.MailDetail
import ai.youbrain.mobile.data.MailOverview
import ai.youbrain.mobile.data.MailReplyRequest
import ai.youbrain.mobile.data.MailSummary
import ai.youbrain.mobile.net.AppUiState
import ai.youbrain.mobile.net.MailUnsureException
import ai.youbrain.mobile.net.UBrainRepository
import ai.youbrain.mobile.ui.components.IosIcons
import ai.youbrain.mobile.ui.components.IosTextField
import ai.youbrain.mobile.ui.components.UFilterChip
import ai.youbrain.mobile.ui.components.UPageHeader
import ai.youbrain.mobile.ui.theme.IosTheme
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.util.UUID

/** 正在写的回复。原样重发时 [sendId] 不变，对端只发一次；改过内容就换一个，免得被当成上一封。 */
data class MailReplyForm(
    val source: MailDetail,
    /** 用哪个邮箱发出（跟原邮件走），只用来显示。 */
    val from: String,
    val to: String,
    val cc: String,
    val subject: String,
    val text: String = "",
    val sendId: String = UUID.randomUUID().toString(),
    val sending: Boolean = false,
    val error: String? = null,
)

/**
 * 邮箱页的状态放在标签外壳里，切到别的标签再回来不用重新加载。
 * 请求也在这里的作用域里跑：发送途中切走标签，结果照样回来，不会卡在「发送中」。
 */
class MailUiModel {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    var deviceId by mutableStateOf<String?>(null)
    var overview by mutableStateOf<MailOverview?>(null)
    /** null：所有邮箱的收件箱合在一起。 */
    var accountId by mutableStateOf<String?>(null)
    var unreadOnly by mutableStateOf(false)
    var messages by mutableStateOf<List<MailSummary>>(emptyList())
    var cursor by mutableStateOf<String?>(null)
    var loading by mutableStateOf(false)
    var error by mutableStateOf<String?>(null)
    /** 已加载的是哪台设备、哪个筛选；变了就重新加载。 */
    var loadedKey by mutableStateOf<String?>(null)
    var query by mutableStateOf("")
    /** 非 null 时列表显示搜索结果。 */
    var searchResults by mutableStateOf<List<MailSummary>?>(null)
    var searchNote by mutableStateOf<String?>(null)
    var openId by mutableStateOf<Long?>(null)
    var detail by mutableStateOf<MailDetail?>(null)
    var detailError by mutableStateOf<String?>(null)
    /** 重试取正文时加一，让加载重新跑。 */
    var detailTry by mutableStateOf(0)
    var reply by mutableStateOf<MailReplyForm?>(null)
    var banner by mutableStateOf<String?>(null)
    /** 推送点进来要打开的信。 */
    var pending by mutableStateOf<MailLink?>(null)

    fun listKey(): String = "$deviceId|$accountId|$unreadOnly"

    fun resetFor(device: String?) {
        deviceId = device
        overview = null
        accountId = null
        messages = emptyList()
        cursor = null
        loadedKey = null
        error = null
        searchResults = null
        searchNote = null
        openId = null
        detail = null
        reply = null
    }
}

@Composable
fun MailScreen(
    state: AppUiState,
    repository: UBrainRepository,
    model: MailUiModel,
) {
    val c = IosTheme.colors
    val scope = model.scope
    val devices = remember(state.relayState.devices, state.deviceId, state.deviceAliases) {
        MailLogic.candidates(repository.managedDevices())
    }
    val pending = model.pending
    LaunchedEffect(pending) {
        val link = pending ?: return@LaunchedEffect
        model.pending = null
        if (link.deviceId != model.deviceId) model.resetFor(link.deviceId)
        model.openId = link.id
    }
    val masterDeviceId = state.agent.masterDeviceId ?: state.relayState.routerDeviceId
    val deviceId = MailLogic.resolveDevice(model.deviceId, devices, masterDeviceId)
    LaunchedEffect(deviceId, model.pending, devices.isEmpty(), masterDeviceId) {
        // 按此刻的选择重算：推送刚把设备换掉时不能用组合时算出的旧值；设备列表还没到时先不动。
        if (model.pending != null || devices.isEmpty()) return@LaunchedEffect
        val target = MailLogic.resolveDevice(model.deviceId, devices, masterDeviceId)
        if (target != model.deviceId) model.resetFor(target)
    }
    val device = devices.firstOrNull { it.id == deviceId }
    val ready = device?.online == true && state.connectionState == ConnectionState.OK

    fun reload(sync: Boolean) {
        val devId = model.deviceId ?: return
        val key = model.listKey()
        scope.launch {
            model.loading = true
            model.error = null
            try {
                val overview = if (sync) repository.syncMail(devId) else repository.loadMailOverview(devId)
                overview.onSuccess { if (model.deviceId == devId) model.overview = it }
                    .onFailure { model.error = MailLogic.friendlyError(it.message); return@launch }
                repository.loadMailMessages(devId, model.accountId, model.unreadOnly, null)
                    .onSuccess {
                        if (model.listKey() == key) {
                            model.messages = it.messages
                            model.cursor = it.cursor
                            model.loadedKey = key
                        }
                    }
                    .onFailure { model.error = MailLogic.friendlyError(it.message) }
            } finally {
                model.loading = false
            }
        }
    }

    fun loadMore() {
        val devId = model.deviceId ?: return
        val cursor = model.cursor ?: return
        val key = model.listKey()
        scope.launch {
            model.loading = true
            repository.loadMailMessages(devId, model.accountId, model.unreadOnly, cursor)
                .onSuccess {
                    if (model.listKey() == key) {
                        model.messages = (model.messages + it.messages).distinctBy { mail -> mail.id }
                        model.cursor = it.cursor
                    }
                }
                .onFailure { model.banner = MailLogic.friendlyError(it.message) }
            model.loading = false
        }
    }

    fun search(remote: Boolean) {
        val devId = model.deviceId ?: return
        val q = model.query.trim()
        if (q.isEmpty()) {
            model.searchResults = null
            return
        }
        scope.launch {
            model.loading = true
            val accountId = model.accountId
            val result = repository.searchMail(devId, q, accountId, remote)
            model.loading = false
            // 等结果期间换了设备、邮箱或搜索词，这份结果就作废（邮件编号是各设备自己的）。
            if (model.deviceId != devId || model.accountId != accountId || model.query.trim() != q) return@launch
            result
                .onSuccess {
                    model.searchResults = it.messages
                    model.searchNote = when {
                        it.failed.isNotEmpty() -> "有 ${it.failed.size} 个邮箱没搜成：${it.failed.first().message}"
                        remote -> "已在邮箱服务器上搜索"
                        else -> null
                    }
                }
                .onFailure { model.banner = MailLogic.friendlyError(it.message) }
        }
    }

    /** 先改界面，失败了改回来；成功后刷新各邮箱的未读数。 */
    fun markSeen(ids: List<Long>, seen: Boolean) {
        val devId = model.deviceId ?: return
        fun apply(value: Boolean) {
            fun patch(list: List<MailSummary>) = list.map { if (it.id in ids) it.copy(seen = value) else it }
            model.messages = patch(model.messages)
            model.searchResults = model.searchResults?.let(::patch)
            model.detail = model.detail?.let { if (it.id in ids) it.copy(seen = value) else it }
        }
        apply(seen)
        scope.launch {
            val result = repository.setMailSeen(devId, ids, seen)
            if (model.deviceId != devId) return@launch
            result
                .onSuccess { repository.loadMailOverview(devId).onSuccess { if (model.deviceId == devId) model.overview = it } }
                .onFailure {
                    apply(!seen)
                    model.banner = MailLogic.friendlyError(it.message)
                }
        }
    }

    // 进入页面、换设备或换筛选时加载列表。
    LaunchedEffect(model.deviceId, model.accountId, model.unreadOnly, ready) {
        if (ready && model.loadedKey != model.listKey()) reload(sync = false)
    }

    // 打开一封信：取正文，没读过的标成已读。
    val openId = model.openId
    LaunchedEffect(openId, model.deviceId, ready, model.detailTry) {
        val id = openId ?: return@LaunchedEffect
        val devId = model.deviceId ?: return@LaunchedEffect
        if (model.detail?.id == id) return@LaunchedEffect
        if (!ready) return@LaunchedEffect
        model.detail = null
        model.detailError = null
        repository.loadMailMessage(devId, id)
            .onSuccess {
                if (model.openId != id || model.deviceId != devId) return@onSuccess
                model.detail = it
                if (!it.seen) markSeen(listOf(id), true)
            }
            .onFailure { if (model.openId == id && model.deviceId == devId) model.detailError = MailLogic.friendlyError(it.message) }
    }

    LaunchedEffect(model.banner) {
        if (model.banner != null) {
            kotlinx.coroutines.delay(4_000L)
            model.banner = null
        }
    }

    BackHandler(enabled = model.reply == null && model.openId != null) {
        model.openId = null
        model.detail = null
        model.detailError = null
    }
    BackHandler(enabled = model.reply != null && model.reply?.sending != true) { model.reply = null }

    val inbox: @Composable () -> Unit = {
        ListPage(state, model, devices, ready, { reload(sync = true) }, { search(it) }, ::loadMore,
            { model.openId = it.id })
    }
    androidx.compose.foundation.layout.BoxWithConstraints(Modifier.fillMaxSize()) {
        val split = model.reply == null && ai.youbrain.mobile.ui.components.useSplitPanes(maxWidth.value.toInt())
        val reader: @Composable () -> Unit = {
            when {
                model.reply != null -> ReplyPage(
                    form = model.reply!!,
                    onChange = { next ->
                        val current = model.reply
                        val edited = current != null &&
                            (next.to != current.to || next.cc != current.cc || next.subject != current.subject || next.text != current.text)
                        model.reply = if (edited) next.copy(sendId = UUID.randomUUID().toString()) else next
                    },
                    onCancel = { model.reply = null },
                    onSend = send@{
                        val form = model.reply ?: return@send
                        val devId = model.deviceId ?: return@send
                        val to = MailLogic.parseAddresses(form.to)
                        val cc = MailLogic.parseAddresses(form.cc)
                        val bad = MailLogic.invalidAddresses(to + cc)
                        if (to.isEmpty()) {
                            model.reply = form.copy(error = "请填写收件人")
                            return@send
                        }
                        if (bad.isNotEmpty()) {
                            model.reply = form.copy(error = "地址不对：${bad.joinToString("、")}")
                            return@send
                        }
                        model.reply = form.copy(sending = true, error = null)
                        scope.launch {
                            val request = MailReplyRequest(form.sendId, form.source.id, to, cc, form.subject, form.text)
                            repository.replyMail(devId, request)
                                .onSuccess { result ->
                                    if (model.reply?.sendId == form.sendId) model.reply = null
                                    model.detail = model.detail?.let { if (it.id == form.source.id) it.copy(answered = true) else it }
                                    model.banner = if (result.rejected.isEmpty()) "已发送" else "已发送，但这些地址被拒收：${result.rejected.joinToString("、")}"
                                }
                                .onFailure { error ->
                                    val message = if (error is MailUnsureException) error.message else MailLogic.friendlyError(error.message)
                                    model.reply = model.reply?.takeIf { it.sendId == form.sendId }?.copy(sending = false, error = message)
                                }
                        }
                    },
                )
                model.openId != null -> DetailPage(
                    detail = model.detail,
                    error = model.detailError,
                    accounts = model.overview?.accounts.orEmpty(),
                    onBack = {
                        model.openId = null
                        model.detail = null
                        model.detailError = null
                    },
                    onRetry = {
                        model.detailError = null
                        model.detailTry += 1
                    },
                    onToggleSeen = { detail -> markSeen(listOf(detail.id), !detail.seen) },
                    onReply = { detail, all ->
                        val accounts = model.overview?.accounts.orEmpty()
                        val draft = MailLogic.replyDraft(detail, all, accounts)
                        model.reply = MailReplyForm(
                            source = detail,
                            from = accounts.firstOrNull { it.id == detail.accountId }?.email ?: "原邮件所在的邮箱",
                            to = MailLogic.formatAddresses(draft.to),
                            cc = MailLogic.formatAddresses(draft.cc),
                            subject = draft.subject,
                        )
                    },
                )
                !split -> inbox()
                else -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text("选择一封邮件阅读", color = c.text2)
                }
            }
        }
        if (split) ai.youbrain.mobile.ui.components.AdaptivePanes(inbox, reader) else reader()
        val banner = model.banner
        if (banner != null) {
            Box(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(16.dp)
                    .navigationBarsPadding()
                    .clip(RoundedCornerShape(12.dp))
                    .background(c.label.copy(alpha = 0.88f))
                    .clickable { model.banner = null }
                    .padding(horizontal = 14.dp, vertical = 10.dp),
            ) {
                Text(text = banner, fontSize = 14.sp, color = c.cardBg)
            }
        }
    }
}

@Composable
private fun ListPage(
    state: AppUiState,
    model: MailUiModel,
    devices: List<ai.youbrain.mobile.data.RelayDevice>,
    ready: Boolean,
    onRefresh: () -> Unit,
    onSearch: (remote: Boolean) -> Unit,
    onLoadMore: () -> Unit,
    onOpen: (MailSummary) -> Unit,
) {
    val c = IosTheme.colors
    val accounts = model.overview?.accounts.orEmpty()
    val totalUnread = accounts.sumOf { it.unread }
    Column(modifier = Modifier.fillMaxSize()) {
        UPageHeader(
            title = "邮箱",
            trailing = {
                Box(
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .background(c.tertiaryFill)
                        .clickable(enabled = ready && !model.loading) { onRefresh() },
                    contentAlignment = Alignment.Center,
                ) {
                    if (model.loading) {
                        CircularProgressIndicator(modifier = Modifier.size(15.dp), strokeWidth = 1.8.dp, color = c.blue)
                    } else {
                        Icon(imageVector = IosIcons.Refresh, contentDescription = "收信", tint = c.blue, modifier = Modifier.size(16.dp))
                    }
                }
            },
        )
        if (devices.isEmpty()) {
            EmptyNote("没有能看邮箱的设备。请在装了邮箱的电脑或服务器上，打开 设置 → 跨设备派活 里的「允许远程查看我的 T3」，并信任这台手机。")
            return@Column
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            UFilterChip(
                label = if (totalUnread > 0) "全部收件箱 $totalUnread" else "全部收件箱",
                selected = model.accountId == null,
                onClick = { model.accountId = null },
            )
            for (account in accounts) {
                val name = account.label.ifBlank { account.email }
                UFilterChip(
                    label = if (account.unread > 0) "$name ${account.unread}" else name,
                    selected = model.accountId == account.id,
                    onClick = { model.accountId = account.id },
                )
            }
            UFilterChip(label = "只看未读", selected = model.unreadOnly, onClick = { model.unreadOnly = !model.unreadOnly })
        }
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            IosTextField(
                value = model.query,
                onValueChange = {
                    model.query = it
                    if (it.isBlank()) {
                        model.searchResults = null
                        model.searchNote = null
                    }
                },
                placeholder = "搜索邮件",
                modifier = Modifier.weight(1f),
                showClear = true,
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
            )
            SmallButton(label = "搜索", enabled = ready && model.query.isNotBlank(), onClick = { onSearch(false) })
        }
        val error = model.error
        val list = model.searchResults ?: model.messages
        LazyColumn(modifier = Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
            if (!ready) {
                item { EmptyNote(if (state.connectionState != ConnectionState.OK) "连不上中转，请检查手机网络" else "装了邮箱的电脑和服务器都不在线") }
            }
            if (error != null) {
                item { EmptyNote(error, isError = true) }
            }
            if (model.searchResults != null) {
                item {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = model.searchNote ?: "本地找到 ${list.size} 封",
                            fontSize = 13.sp,
                            color = c.secondaryLabel,
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            text = "到服务器上搜",
                            fontSize = 13.sp,
                            color = c.accentText,
                            modifier = Modifier.clickable(enabled = ready && !model.loading) { onSearch(true) }.padding(4.dp),
                        )
                    }
                }
            }
            if (ready && error == null && list.isEmpty() && !model.loading && (model.loadedKey != null || model.searchResults != null)) {
                item {
                    EmptyNote(
                        when {
                            model.searchResults != null -> "没有找到"
                            accounts.isEmpty() -> "这台设备还没有添加邮箱"
                            model.unreadOnly -> "没有未读邮件"
                            else -> "收件箱是空的"
                        },
                    )
                }
            }
            items(list, key = { it.id }) { mail ->
                MailRow(mail = mail, accountLabel = if (model.accountId == null && accounts.size > 1) accounts.firstOrNull { it.id == mail.accountId }?.label else null, onClick = { onOpen(mail) })
            }
            if (model.searchResults == null && model.cursor != null) {
                item {
                    Box(modifier = Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) {
                        SmallButton(label = "加载更早的邮件", enabled = ready && !model.loading, onClick = onLoadMore)
                    }
                }
            }
        }
    }
}

@Composable
private fun MailRow(mail: MailSummary, accountLabel: String?, onClick: () -> Unit) {
    val c = IosTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(start = 12.dp, end = 16.dp, top = 10.dp, bottom = 10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(
                modifier = Modifier
                    .size(8.dp)
                    .clip(CircleShape)
                    .background(if (mail.seen) Color.Transparent else c.blue),
            )
            Spacer(modifier = Modifier.width(8.dp))
            Text(
                text = MailLogic.senderLabel(mail.from),
                fontSize = 15.sp,
                fontWeight = if (mail.seen) FontWeight.Normal else FontWeight.SemiBold,
                color = c.label,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (mail.answered) Icon(imageVector = IosIcons.Reply, contentDescription = "已回复", tint = c.secondaryLabel, modifier = Modifier.size(13.dp))
            Spacer(modifier = Modifier.width(6.dp))
            Text(text = MailLogic.shortDate(mail.date), fontSize = 12.5.sp, color = c.secondaryLabel)
        }
        Column(modifier = Modifier.padding(start = 16.dp, top = 2.dp)) {
            Text(
                text = mail.subject.ifBlank { "（无主题）" } + if (mail.hasAttachments) " 📎" else "",
                fontSize = 14.sp,
                fontWeight = if (mail.seen) FontWeight.Normal else FontWeight.Medium,
                color = c.label,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = listOfNotNull(accountLabel?.takeIf { it.isNotBlank() }, mail.snippet.takeIf { it.isNotBlank() }).joinToString(" · "),
                fontSize = 13.sp,
                color = c.secondaryLabel,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
    Box(modifier = Modifier.fillMaxWidth().padding(start = 28.dp).height(0.5.dp).background(c.separator))
}

@Composable
private fun DetailPage(
    detail: MailDetail?,
    error: String?,
    accounts: List<ai.youbrain.mobile.data.MailAccountView>,
    onBack: () -> Unit,
    onRetry: () -> Unit,
    onToggleSeen: (MailDetail) -> Unit,
    onReply: (MailDetail, Boolean) -> Unit,
) {
    val c = IosTheme.colors
    Column(modifier = Modifier.fillMaxSize().background(c.cardBg).statusBarsPadding()) {
        Row(
            modifier = Modifier.fillMaxWidth().height(48.dp).padding(horizontal = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                modifier = Modifier.clip(RoundedCornerShape(8.dp)).clickable(onClick = onBack).padding(horizontal = 6.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(imageVector = IosIcons.ChevronLeft, contentDescription = null, tint = c.blue, modifier = Modifier.size(18.dp))
                Text(text = "邮箱", fontSize = 16.sp, color = c.blue)
            }
            Spacer(modifier = Modifier.weight(1f))
            if (detail != null) {
                Text(
                    text = if (detail.seen) "标为未读" else "标为已读",
                    fontSize = 14.sp,
                    color = c.blue,
                    modifier = Modifier.clip(RoundedCornerShape(8.dp)).clickable { onToggleSeen(detail) }.padding(8.dp),
                )
            }
        }
        when {
            error != null -> Column(modifier = Modifier.fillMaxWidth()) {
                EmptyNote(error, isError = true)
                Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { SmallButton(label = "重试", onClick = onRetry) }
            }
            detail == null -> Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(modifier = Modifier.size(24.dp), strokeWidth = 2.dp, color = c.blue)
            }
            else -> {
                val htmlBody = detail.html
                val scroll = rememberScrollState()
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .then(if (htmlBody == null) Modifier.verticalScroll(scroll) else Modifier),
                ) {
                    MailHeader(detail)
                    if (htmlBody != null) {
                        MailHtml(html = htmlBody, modifier = Modifier.weight(1f).fillMaxWidth())
                    } else {
                        SelectionContainer {
                            Text(
                                text = detail.text,
                                fontSize = 15.sp,
                                lineHeight = 22.sp,
                                color = c.label,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                            )
                        }
                    }
                }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(c.chromeBg)
                        .navigationBarsPadding()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    SmallButton(label = "回复", primary = true, onClick = { onReply(detail, false) })
                    if (MailLogic.hasOthers(detail, accounts)) SmallButton(label = "回复全部", onClick = { onReply(detail, true) })
                }
            }
        }
    }
}

@Composable
private fun MailHeader(detail: MailDetail) {
    val c = IosTheme.colors
    Column(modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
        SelectionContainer {
            Text(text = detail.subject.ifBlank { "（无主题）" }, fontSize = 19.sp, fontWeight = FontWeight.SemiBold, color = c.label)
        }
        Spacer(modifier = Modifier.height(6.dp))
        Text(
            text = detail.from?.let { if (it.name.isNotBlank()) "${it.name} <${it.address}>" else it.address } ?: "未知发件人",
            fontSize = 13.5.sp,
            color = c.label,
        )
        if (detail.to.isNotEmpty()) Text(text = "收件人：${MailLogic.formatAddresses(detail.to)}", fontSize = 12.5.sp, color = c.secondaryLabel, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (detail.cc.isNotEmpty()) Text(text = "抄送：${MailLogic.formatAddresses(detail.cc)}", fontSize = 12.5.sp, color = c.secondaryLabel, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Text(text = MailLogic.fullDate(detail.date), fontSize = 12.5.sp, color = c.secondaryLabel)
        val notes = buildList {
            if (detail.attachments.isNotEmpty()) add("附件 ${detail.attachments.size} 个：${detail.attachments.joinToString("、") { it.filename.ifBlank { "未命名" } }}（请在电脑上查看）")
            if (detail.remoteImages) add("为保护隐私，没有加载远程图片")
            if (detail.truncated) add("邮件太长，只显示了前面一部分")
        }
        for (note in notes) {
            Text(text = note, fontSize = 12.5.sp, color = c.warnText, modifier = Modifier.padding(top = 4.dp))
        }
        Box(modifier = Modifier.fillMaxWidth().padding(top = 8.dp).height(0.5.dp).background(c.separator))
    }
}

/**
 * 正文放进不跑脚本、不联网的 WebView：对端已经清洗过，这里再挡一层，
 * 也不加载远程图片（会向发件人泄露已读和 IP）。点链接交给系统浏览器。
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun MailHtml(html: String, modifier: Modifier = Modifier) {
    val page = remember(html) {
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
            "<style>body{margin:12px 16px;font-family:sans-serif;font-size:15px;line-height:1.5;color:#1c1c1e;background:#fff;word-wrap:break-word}" +
            "img{max-width:100%;height:auto}table{max-width:100%}pre{white-space:pre-wrap}</style></head><body>" +
            html + "</body></html>"
    }
    AndroidView(
        modifier = modifier.background(Color.White),
        factory = { context ->
            WebView(context).apply {
                settings.javaScriptEnabled = false
                settings.blockNetworkLoads = true
                settings.allowFileAccess = false
                settings.allowContentAccess = false
                settings.loadWithOverviewMode = true
                settings.useWideViewPort = true
                settings.builtInZoomControls = true
                settings.displayZoomControls = false
                setBackgroundColor(android.graphics.Color.WHITE)
                webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                        val uri = request.url
                        if (uri.scheme in setOf("http", "https", "mailto")) {
                            runCatching { view.context.startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                        }
                        return true
                    }
                }
            }
        },
        update = { view ->
            if (view.tag != page) {
                view.tag = page
                view.loadDataWithBaseURL("about:blank", page, "text/html", "utf-8", null)
            }
        },
    )
}

@Composable
private fun ReplyPage(
    form: MailReplyForm,
    onChange: (MailReplyForm) -> Unit,
    onCancel: () -> Unit,
    onSend: () -> Unit,
) {
    val c = IosTheme.colors
    var review by remember(form.sendId) { mutableStateOf(false) }
    if (review) ai.youbrain.mobile.ui.components.UBottomSheet("核对回复", { review = false }) {
        Text("从 ${form.from} 发出", color = c.text2)
        Text("收件人　${form.to}", color = c.label)
        if (form.cc.isNotBlank()) Text("抄送　${form.cc}", color = c.label)
        Text(form.subject, Modifier.padding(vertical = 10.dp), color = c.label, fontWeight = FontWeight.SemiBold)
        Text(form.text, color = c.text2)
        Row(Modifier.fillMaxWidth().padding(top = 12.dp), horizontalArrangement = Arrangement.SpaceBetween) {
            SmallButton("返回修改", { review = false })
            SmallButton("发送回复", { review = false; onSend() }, primary = true)
        }
    }
    Column(modifier = Modifier.fillMaxSize().background(c.cardBg).statusBarsPadding().imePadding()) {
        Row(
            modifier = Modifier.fillMaxWidth().height(48.dp).padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "取消",
                fontSize = 16.sp,
                color = if (form.sending) c.secondaryLabel else c.blue,
                modifier = Modifier.clip(RoundedCornerShape(8.dp)).clickable(enabled = !form.sending, onClick = onCancel).padding(8.dp),
            )
            Text(text = "回复", fontSize = 16.sp, fontWeight = FontWeight.SemiBold, color = c.label, modifier = Modifier.weight(1f).padding(start = 8.dp))
            if (form.sending) {
                CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = c.blue)
                Spacer(modifier = Modifier.width(8.dp))
            }
            SmallButton(label = if (form.sending) "发送中" else "核对回复", primary = true, enabled = !form.sending, onClick = { review = true })
        }
        Column(
            modifier = Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val error = form.error
            if (error != null) Text(text = error, fontSize = 13.5.sp, color = c.dangerText)
            FieldLabel("收件人")
            IosTextField(value = form.to, onValueChange = { onChange(form.copy(to = it, error = null)) }, placeholder = "多个地址用逗号分开", singleLine = false, maxLines = 4, enabled = !form.sending)
            FieldLabel("抄送")
            IosTextField(value = form.cc, onValueChange = { onChange(form.copy(cc = it, error = null)) }, placeholder = "可不填", singleLine = false, maxLines = 4, enabled = !form.sending)
            FieldLabel("主题")
            IosTextField(value = form.subject, onValueChange = { onChange(form.copy(subject = it)) }, placeholder = "主题", enabled = !form.sending)
            FieldLabel("正文")
            IosTextField(
                value = form.text,
                onValueChange = { onChange(form.copy(text = it)) },
                placeholder = "写点什么…",
                singleLine = false,
                maxLines = 40,
                enabled = !form.sending,
                modifier = Modifier.height(220.dp),
            )
            Text(
                text = "从 ${form.from} 发出，原邮件会引在正文后面。",
                fontSize = 12.5.sp,
                color = c.secondaryLabel,
                modifier = Modifier.padding(bottom = 16.dp),
            )
        }
    }
}

@Composable
private fun FieldLabel(text: String) {
    Text(text = text, fontSize = 12.5.sp, color = IosTheme.colors.secondaryLabel, modifier = Modifier.padding(top = 4.dp))
}

@Composable
private fun SmallButton(label: String, onClick: () -> Unit, enabled: Boolean = true, primary: Boolean = false) {
    val c = IosTheme.colors
    val shape = RoundedCornerShape(10.dp)
    Box(
        modifier = Modifier
            .height(36.dp)
            .clip(shape)
            .background(if (primary && enabled) c.accentSolid else c.cardBg)
            .then(if (primary && enabled) Modifier else Modifier.border(1.dp, c.border, shape))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 14.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            fontSize = 14.sp,
            fontWeight = FontWeight.Medium,
            color = when {
                !enabled -> c.secondaryLabel
                primary -> c.onAccent
                else -> c.label
            },
            maxLines = 1,
        )
    }
}

@Composable
private fun EmptyNote(text: String, isError: Boolean = false) {
    val c = IosTheme.colors
    Text(
        text = text,
        fontSize = 14.sp,
        lineHeight = 20.sp,
        color = if (isError) c.dangerText else c.secondaryLabel,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 20.dp),
    )
}
