package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.ui.components.IosIcons
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.*

private fun Obj.deviceChoice() = buildJsonObject {
    put("profile", "device-" + str("provider"))
    put("model", str("model"))
}

internal fun Obj.canUseChoice(selection: Obj?): Boolean {
    if ("providers" !in this) return selection == null && yes("ready")
    val current = selection ?: deviceChoice()
    return rows("providers").any {
        it.str("id") == current.str("profile") && it.yes("enabled") &&
            current.str("model") in it.lines("models") && current.str("model") !in it.lines("hidden")
    }
}

@Composable
internal fun MissionModelPicker(options: Obj, choice: Obj?, enabled: Boolean, task: Obj? = null, pick: (Obj) -> Unit) {
    if ("providers" !in options) {
        MHint("使用电脑当前模型 · " + options.str("model").ifBlank { options.str("provider") })
        return
    }
    val profiles = options.rows("providers").filter { it.yes("enabled") }.sortedBy { it.str("name").lowercase() }
    val current = choice ?: (task ?: options).deviceChoice()
    val profile = profiles.find { it.str("id") == current.str("profile") }
    val label = current.str("model").ifBlank { profile?.str("name").orEmpty() }.ifBlank { "选择模型" }
    var open by remember { mutableStateOf(false) }
    OutlinedButton(onClick = { open = true }, enabled = enabled, shape = RoundedCornerShape(14.dp),
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
        Icon(IosIcons.Sparkles, null, Modifier.size(17.dp))
        Spacer(Modifier.width(8.dp))
        Text(label, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
        Icon(IosIcons.ChevronDown, null, Modifier.size(15.dp))
    }
    if (!open) return
    var query by remember { mutableStateOf("") }
    var selected by remember { mutableStateOf(current) }
    val matches = profiles.mapNotNull { entry ->
        val models = entry.lines("models").filter {
            it !in entry.lines("hidden") && (entry.str("name") + " " + it).contains(query.trim(), ignoreCase = true)
        }
        if (models.isEmpty()) null else entry to models
    }
    val favorites = matches.flatMap { (entry, models) ->
        entry.lines("favorites").filter { it in models }.map { entry to it }
    }
    fun select(entry: Obj, model: String) {
        if (selected.str("profile") != entry.str("id") || selected.str("model") != model)
            selected = buildJsonObject { put("profile", entry.str("id")); put("model", model) }
        if (entry.str("provider") != "codex-cli" && enabled) {
            open = false
            pick(selected)
        }
    }
    AlertDialog(onDismissRequest = { open = false }, title = { Text("选择模型") }, text = {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(query, { query = it }, singleLine = true, placeholder = { Text("搜索模型或服务商") })
            if (matches.isEmpty()) MHint(if (query.isBlank()) "请在电脑的模型菜单里添加服务商。" else "没有匹配的模型")
            LazyColumn(Modifier.weight(1f, fill = false).heightIn(max = 320.dp)) {
                if (favorites.isNotEmpty()) {
                    item { Text("收藏", style = MaterialTheme.typography.labelLarge) }
                    items(favorites) { (entry, model) ->
                        Text((model.ifBlank { "自动选择" }) + " · " + entry.str("name"),
                            modifier = Modifier.fillMaxWidth().clickable { select(entry, model) }.padding(vertical = 12.dp))
                    }
                }
                matches.forEach { (entry, models) ->
                    item { Text(entry.str("name"), style = MaterialTheme.typography.labelLarge, modifier = Modifier.padding(vertical = 6.dp)) }
                    items(models) { model ->
                        val checked = selected.str("profile") == entry.str("id") && selected.str("model") == model
                        Row(Modifier.fillMaxWidth().clickable { select(entry, model) }.heightIn(min = 46.dp), verticalAlignment = Alignment.CenterVertically) {
                            RadioButton(checked, onClick = null)
                            Spacer(Modifier.width(10.dp))
                            Text(model.ifBlank { "自动选择" })
                        }
                    }
                }
            }
            if (profiles.find { it.str("id") == selected.str("profile") }?.str("provider") == "codex-cli") {
                Text("推理强度", style = MaterialTheme.typography.labelLarge)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                    listOf("" to "自动", "low" to "低", "medium" to "中", "high" to "高").forEach { (key, title) ->
                        FilterChip(selected.str("effort") == key, onClick = {
                            selected = buildJsonObject {
                                put("profile", selected.str("profile"))
                                put("model", selected.str("model"))
                                if (key.isNotEmpty()) put("effort", key)
                            }
                        }, label = { Text(title, maxLines = 1) }, modifier = Modifier.weight(1f))
                    }
                }
            }
        }
    }, confirmButton = {
        TextButton(onClick = { open = false; pick(selected) }, enabled = enabled && options.canUseChoice(selected)) {
            Text(if (task == null) "使用模型" else "在此会话使用")
        }
    }, dismissButton = { TextButton(onClick = { open = false }) { Text("取消") } })
}
