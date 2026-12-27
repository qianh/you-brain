package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.*

internal fun Obj.deviceChoice() = buildJsonObject {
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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun MissionModelPicker(options: Obj, choice: Obj?, enabled: Boolean, task: Obj? = null, modifier: Modifier = Modifier, request: Int = 0, pick: (Obj) -> Unit) {
    if ("providers" !in options) {
        Text(options.str("model").ifBlank { options.str("provider") }, modifier, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        return
    }
    val profiles = options.rows("providers").filter { it.yes("enabled") }.sortedBy { it.str("name").lowercase() }
    val current = choice ?: (task ?: options).deviceChoice()
    val profile = profiles.find { it.str("id") == current.str("profile") }
    val label = current.str("model").ifBlank { profile?.str("name").orEmpty() }.ifBlank { "选择模型" }
    var open by remember { mutableStateOf(false) }
    var answered by remember { mutableIntStateOf(request) }
    LaunchedEffect(request) {
        if (answered != request) open = true
        answered = request
    }
    val c = ai.youbrain.mobile.ui.theme.IosTheme.colors
    val short = profiles.size == 1 && profiles.single().lines("models").size in 1..10
    fun handle(entry: Obj, name: String) {
        val selection = buildJsonObject {
            put("profile", entry.str("id"))
            put("model", name)
            if (entry.str("provider") == "codex-cli" && current.str("effort").isNotEmpty()) put("effort", current.str("effort"))
        }
        if (enabled && options.canUseChoice(selection)) {
            open = false
            pick(selection)
        }
    }
    Box(modifier) {
        Row(Modifier.defaultMinSize(32.dp, 32.dp).clickable(enabled) { open = true }.padding(horizontal = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
            MissionGlyph(profile?.str("provider") ?: label, 14.dp)
            Text(label, Modifier.weight(1f, fill = false), fontSize = 13.sp, lineHeight = 16.sp, color = c.label.copy(alpha = 0.75f),
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            Icon(MissionIcons.ChevronDown, "选择模型", Modifier.size(8.dp), tint = c.label.copy(alpha = 0.4f))
        }
        if (short) DropdownMenu(open, { open = false }) {
            val entry = profiles.single()
            entry.lines("models").filterNot { it in entry.lines("hidden") }.forEach { name ->
                DropdownMenuItem(text = { Text(name.ifBlank { "自动选择" }) }, trailingIcon = {
                    if (current.str("model") == name) Icon(MissionIcons.Check, "当前", Modifier.size(16.dp))
                }, onClick = { handle(entry, name) })
            }
        }
    }
    if (!open || short) return
    var query by remember { mutableStateOf("") }
    val matches = profiles.mapNotNull { entry ->
        val models = entry.lines("models").filter {
            it !in entry.lines("hidden") && (entry.str("name") + " " + it).contains(query.trim(), ignoreCase = true)
        }
        if (models.isEmpty()) null else entry to models
    }
    val favorites = matches.flatMap { (entry, models) ->
        entry.lines("favorites").filter { it in models }.map { entry to it }
    }
    @Composable
    fun modelItem(entry: Obj, name: String) {
        val selected = current.str("profile") == entry.str("id") && current.str("model") == name
        Row(Modifier.fillMaxWidth().clickable(enabled) { handle(entry, name) }.heightIn(min = 46.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            MissionGlyph(entry.str("provider"), 18.dp)
            Text(name.ifBlank { "自动选择" }, Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (selected) Icon(MissionIcons.Check, "当前", Modifier.size(16.dp))
        }
    }
    ModalBottomSheet(onDismissRequest = { open = false }) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("选择模型", Modifier.weight(1f), fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
                IconButton({ open = false }) { Icon(MissionIcons.X, "关闭", Modifier.size(16.dp)) }
            }
            if (profiles.sumOf { it.lines("models").size } > 12) MissionSearch(query, { query = it }, "搜索模型或服务商")
            if (matches.isEmpty()) MHint(if (query.isBlank()) "请在电脑的模型菜单里添加服务商。" else "没有匹配的模型")
            LazyColumn(Modifier.weight(1f, fill = false).heightIn(max = 480.dp)) {
                if (favorites.isNotEmpty()) {
                    item { MHint("收藏") }
                    items(favorites) { (entry, name) -> modelItem(entry, name) }
                }
                matches.forEach { (entry, models) ->
                    item { MHint(entry.str("name")) }
                    items(models) { name -> modelItem(entry, name) }
                }
            }
            Spacer(Modifier.height(8.dp))
        }
    }
}
