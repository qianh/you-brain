package ai.youbrain.mobile.ui

import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.youbrain.mobile.data.CommunityPage
import ai.youbrain.mobile.data.CommunityStory
import ai.youbrain.mobile.net.AppUiState
import ai.youbrain.mobile.net.UBrainRepository
import ai.youbrain.mobile.ui.components.UCard
import ai.youbrain.mobile.ui.components.UFilterChip
import ai.youbrain.mobile.ui.components.UPageHeader
import ai.youbrain.mobile.ui.theme.IosTheme
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private val tabs = mapOf("latest" to "最新动态", "recommended" to "为你推荐", "hot" to "全站热门", "saved" to "我的收藏")
private val sources = listOf("V2EX", "Hacker News", "Hugging Face", "AIHOT")

@Composable
internal fun CommunityScreen(state: AppUiState, repository: UBrainRepository, onBack: () -> Unit) {
    val devices = remember(state.relayState.devices, state.deviceId, state.deviceAliases) {
        repository.managedDevices().filter { it.dispatch?.viewT3 == true }
    }
    var preferred by rememberSaveable { mutableStateOf<String?>(null) }
    val device = devices.find { it.id == preferred }
        ?: devices.find { it.online && it.dispatch?.role != "server" }
        ?: devices.firstOrNull { it.online } ?: devices.firstOrNull()
    LaunchedEffect(device?.id) { if (device != null) preferred = device.id }
    Column(Modifier.fillMaxSize()) {
        if (device == null) {
            UPageHeader("社区", trailing = { TextButton(onClick = onBack) { Text("返回消息") } })
            Text("请在电脑或服务器的「设置 → 跨设备派活」里开启「允许远程查看我的 T3」，并信任这台手机。", Modifier.padding(20.dp), color = IosTheme.colors.text2)
            return@Column
        }
        key(device.id) {
            var view by rememberSaveable { mutableStateOf("latest") }
            var source by rememberSaveable { mutableStateOf<String?>(null) }
            var unread by rememberSaveable { mutableStateOf(false) }
            key(view, source, unread) {
                var page by remember { mutableStateOf<CommunityPage?>(null) }
                var loading by remember { mutableStateOf(false) }
                var error by remember { mutableStateOf("") }
                val scope = rememberCoroutineScope()
                fun failure(t: Throwable) {
                    error = if (t.message?.contains("无效的设备总览请求") == true) "请更新所选设备上的 U-Brain 后重试"
                        else t.message?.take(120) ?: "读取失败，请刷新重试"
                }
                suspend fun load(previous: CommunityPage? = null) {
                    if (loading) return
                    loading = true
                    error = ""
                    repository.communityPage(device.id, view, source, unread, previous)
                        .mapCatching { previous?.append(it) ?: it }
                        .onSuccess { page = it }.onFailure(::failure)
                    loading = false
                }
                fun change(item: CommunityStory, action: String) {
                    val current = page ?: return
                    if (loading) return
                    loading = true
                    error = ""
                    scope.launch {
                        val result = repository.communityAction(device.id, current.account, item.key, action)
                        loading = false
                        result.onFailure(::failure).onSuccess {
                            val changed = current.changed(item.key, action, unread, view == "saved")
                            page = changed
                            if (changed.items.isEmpty() && current.next != null) load()
                        }
                    }
                }
                LaunchedEffect(device.online) { if (device.online) load() }
                val c = IosTheme.colors
                UPageHeader("社区", trailing = {
                    Row {
                        TextButton(enabled = !loading && device.online, onClick = { scope.launch { load() } }) { Text("刷新", color = c.accent) }
                        TextButton(onClick = onBack) { Text("返回消息", color = c.accent) }
                    }
                })
                Chips {
                    devices.forEach {
                        UFilterChip(state.displayName(it) + if (it.online) "" else " · 离线", device.id == it.id, { preferred = it.id })
                    }
                }
                Chips {
                    tabs.forEach { (id, label) ->
                        UFilterChip(label, view == id, {
                            view = id
                            if (id == "saved") { unread = false; source = null }
                        })
                    }
                }
                Chips {
                    UFilterChip("只看未读", unread, { unread = !unread })
                    UFilterChip("全部来源", source == null, { source = null })
                    sources.forEach { s -> UFilterChip(s, source == s, { source = s }) }
                }
                val status = when {
                    !device.online -> "设备已离线，请切换设备或等待重新连接"
                    error.isNotBlank() -> error
                    loading -> "正在同步…"
                    page?.items?.isEmpty() == true -> "当前筛选下暂无话题"
                    else -> page?.status.orEmpty()
                }
                if (status.isNotBlank()) Text(status, Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                    color = if (error.isNotBlank()) c.red else c.text2, fontSize = 13.sp)
                LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (view == "saved") item {
                        Text("显示所选设备的收藏。收藏自动上传到 Google Drive，取消收藏会保留云端副本。", color = c.text2, fontSize = 13.sp)
                    }
                    items(page?.items.orEmpty(), key = { it.key }) { story ->
                        StoryCard(story, device.online && !loading) { action -> change(story, action) }
                    }
                    if (page?.next != null) item {
                        TextButton(onClick = { scope.launch { load(page) } }, enabled = device.online && !loading, modifier = Modifier.fillMaxWidth()) {
                            Text("加载更多", color = c.accent)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Chips(content: @Composable RowScope.() -> Unit) {
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp), content = content)
}

@Composable
private fun StoryCard(story: CommunityStory, enabled: Boolean, change: (String) -> Unit) {
    val c = IosTheme.colors
    val context = LocalContext.current
    val stamp = remember(story.at) { SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(Date(story.at)) }
    UCard(Modifier.fillMaxWidth()) {
        Text(listOf(if (story.level == "urgent") "重要" else "", story.source, story.heat, stamp)
            .filter(String::isNotBlank).joinToString(" · "), color = c.text2, fontSize = 12.sp)
        SelectionContainer {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(top = 8.dp)) {
                Text(story.title, fontSize = 17.sp, fontWeight = FontWeight.Bold, color = c.label)
                if (story.excerpt.isNotBlank()) Text(story.excerpt, color = c.label, fontSize = 15.sp, lineHeight = 23.sp)
                if (story.reason.isNotBlank()) Text("推荐理由 · " + story.reason, color = c.text2, fontSize = 14.sp, lineHeight = 21.sp)
            }
        }
        Row(Modifier.horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
            UFilterChip(if (story.saved) "★ 已收藏" else "☆ 收藏", story.saved, {
                if (enabled) change(if (story.saved) "unsave" else "save")
            })
            if (story.read) Text("已读", Modifier.padding(horizontal = 12.dp), color = c.text2, fontSize = 13.sp)
            else TextButton(onClick = { change("read") }, enabled = enabled) { Text("标为已读", color = c.accent) }
            story.origins().forEach { link ->
                TextButton(onClick = {
                    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link.url))) }
                        .onFailure { Toast.makeText(context, "无法打开原文", Toast.LENGTH_SHORT).show() }
                }) { Text(link.source + " ↗", color = c.accent) }
            }
        }
        if (story.saved && story.conflict) {
            TextButton(enabled = enabled, onClick = { change("save") }) { Text("请移走 Drive 同名文件后点此重试", color = c.red) }
        } else if (story.saved) Text(if (story.uploaded) "已上传至 Google Drive" else "已收藏 · 等待上传至 Google Drive",
            color = c.text2, fontSize = 12.sp)
    }
}
