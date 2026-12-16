package ai.youbrain.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import ai.youbrain.mobile.ui.components.IosIcons
import kotlinx.coroutines.launch

@Composable
internal fun RemoteFileBrowser(transfers: RdFileTransfers, items: List<RdTransferItem>, onClose: () -> Unit) {
    val scope = rememberCoroutineScope()
    var path by remember(transfers) { mutableStateOf("") }
    var page by remember(path) { mutableIntStateOf(0) }
    var entries by remember(path, page) { mutableStateOf<List<RdRemoteFile>?>(null) }
    var more by remember(path, page) { mutableStateOf(false) }
    var refresh by remember { mutableIntStateOf(0) }
    var error by remember { mutableStateOf<String?>(null) }
    var scanning by remember { mutableStateOf(false) }
    val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { transfers.uploadUris(it, path) }
    val folder = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) {
        if (it != null) transfers.uploadDirectory(it, path)
    }

    val back = { if (path.isEmpty()) onClose() else path = path.substringBeforeLast('/', "") }
    BackHandler { back() }
    LaunchedEffect(transfers, path, page, refresh, items.count { it.upload && it.status == "done" }) {
        error = null
        runCatching { transfers.list(path, page) }.onSuccess {
            entries = it.entries
            more = it.more
        }.onFailure {
            more = false
            error = it.message ?: "无法读取目录"
            entries = emptyList()
        }
    }
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.safeDrawingPadding().padding(horizontal = 12.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = back) { Icon(IosIcons.ChevronLeft, "返回") }
                Text("~/Downloads/U-Brain/$path", modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                IconButton(onClick = { refresh++ }) { Icon(IosIcons.Refresh, "刷新") }
                IconButton(onClick = onClose) { Icon(IosIcons.Close, "退出") }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                TextButton(onClick = { files.launch(arrayOf("*/*")) }) { Text("上传文件") }
                TextButton(onClick = { folder.launch(null) }) { Text("上传文件夹") }
            }
            if (entries == null || scanning) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (more || page > 0) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    TextButton(enabled = page > 0 && entries != null, onClick = { page-- }) { Text("上一页") }
                    Text("第 ${page + 1} 页")
                    TextButton(enabled = more && entries != null, onClick = { page++ }) { Text("下一页") }
                }
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            if (entries?.isEmpty() == true && error == null) Text("文件夹为空", Modifier.padding(12.dp))
            LazyColumn(Modifier.weight(1f)) {
                items(entries.orEmpty(), key = { it.path }) { entry ->
                    Row(Modifier.fillMaxWidth().clickable {
                        if (entry.directory) path = entry.path else transfers.download(entry)
                    }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Icon(if (entry.directory) IosIcons.Folder else IosIcons.Inbox, null)
                        Column(Modifier.weight(1f)) {
                            Text(entry.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            if (!entry.directory) Text(formatTransferBytes(entry.size), style = MaterialTheme.typography.bodySmall)
                        }
                        TextButton(enabled = !scanning, onClick = {
                            if (!entry.directory) transfers.download(entry) else scope.launch {
                                scanning = true
                                runCatching { transfers.downloadDirectory(entry) }
                                    .onSuccess { if (it == 0) error = "文件夹为空" }
                                    .onFailure { error = it.message ?: "无法读取文件夹" }
                                scanning = false
                            }
                        }) { Text("下载") }
                    }
                }
            }
            if (items.isNotEmpty()) {
                HorizontalDivider()
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text("传输任务 · ${items.size}", modifier = Modifier.weight(1f))
                    TextButton(onClick = transfers::clearFinished) { Text("清除已结束") }
                }
                LazyColumn(Modifier.weight(0.7f, fill = false)) {
                    items(items, key = { it.id }) { item ->
                        Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text((if (item.upload) "↑ " else "↓ ") + item.name, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                val detail = when (item.status) {
                                    "queued" -> "排队中"
                                    "active" -> "${formatTransferBytes(item.transferred)} / ${formatTransferBytes(item.size)}"
                                    "paused" -> "已暂停"
                                    "done" -> if (item.upload) "已上传" else "已保存到${item.message ?: "下载"}"
                                    "cancelled" -> "已取消"
                                    else -> item.message ?: "传输失败"
                                }
                                Text(detail, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            }
                            when (item.status) {
                                "active", "queued" -> TextButton(onClick = { transfers.pause(item.id) }) { Text("暂停") }
                                "paused", "error" -> TextButton(onClick = { transfers.resume(item.id) }) { Text(if (item.status == "paused") "继续" else "重试") }
                            }
                            if (item.status in listOf("active", "queued", "paused")) {
                                IconButton(onClick = { transfers.cancel(item.id) }) { Icon(IosIcons.Close, "取消") }
                            }
                        }
                    }
                }
            }
        }
    }
}
