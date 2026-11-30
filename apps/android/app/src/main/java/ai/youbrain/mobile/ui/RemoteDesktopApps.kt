package ai.youbrain.mobile.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import ai.youbrain.mobile.ui.components.IosIcons
import kotlinx.serialization.Serializable
import java.text.Normalizer

@Serializable
internal data class RdRemoteApp(val id: String, val name: String, val alias: String, val running: Boolean)

internal data class RdAppRequest(val id: String, val opening: Boolean)

private fun appSearchText(value: String): String = Normalizer.normalize(value, Normalizer.Form.NFKC).lowercase()

@Composable
internal fun RemoteDesktopApps(
    deviceName: String,
    apps: List<RdRemoteApp>,
    pending: RdAppRequest?,
    error: Boolean?,
    onOpen: (String) -> Unit,
    onReload: () -> Unit,
    onClose: () -> Unit,
) {
    var query by remember { mutableStateOf("") }
    val results = remember(apps, query) {
        val term = appSearchText(query.trim())
        apps.filter { appSearchText(it.name).contains(term) || appSearchText(it.alias).contains(term) }
    }
    Dialog(onDismissRequest = onClose) {
        MaterialTheme(colorScheme = darkColorScheme(primary = Color(0xFF93C5FD), surface = Color(0xFF141821))) {
            Surface(shape = MaterialTheme.shapes.large) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text("应用", style = MaterialTheme.typography.titleLarge)
                            Text(deviceName, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        IconButton(onClick = onClose) { Icon(IosIcons.Close, contentDescription = "关闭应用列表") }
                    }
                    OutlinedTextField(
                        value = query,
                        onValueChange = { query = it },
                        label = { Text("搜索远端应用") },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                        keyboardActions = KeyboardActions(onSearch = {
                            if (pending == null) results.firstOrNull()?.let { onOpen(it.id) }
                        }),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    if (pending != null) {
                        Text(if (pending.opening) "正在打开应用…" else "正在读取远端应用…")
                    }
                    if (error != null) {
                        Text(if (error) "打开应用失败，请确认远端已授权辅助功能且应用仍可用。" else "读取远端应用失败")
                        TextButton(onClick = onReload) { Text("重新读取") }
                    }
                    if (pending?.opening != false && error != false) {
                        if (results.isEmpty()) {
                            Text("没有匹配的应用")
                        } else {
                            LazyColumn(modifier = Modifier.weight(1f, fill = false).heightIn(max = 300.dp)) {
                                items(results, key = { it.id }) { app ->
                                    Row(
                                        modifier = Modifier.fillMaxWidth()
                                            .heightIn(min = 48.dp)
                                            .clickable(enabled = pending == null, role = Role.Button) { onOpen(app.id) }
                                            .padding(horizontal = 8.dp, vertical = 6.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(app.name, style = MaterialTheme.typography.bodyMedium)
                                            if (app.alias != app.name) {
                                                Text(app.alias, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
                                            }
                                        }
                                        if (app.running) {
                                            Text("运行中", color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelSmall)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
