// Alma AgentFleet.kt (MIT). Copyright (c) 2025–2026 yetone.
// See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.net.UBrainRepository
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.*
import kotlinx.serialization.json.*

internal data class MissionComputer(val id: String, val label: String, val session: MissionSession) {
    // Always bind the source here. The remote cannot put a different target
    // into its JSON response, even when two computers use the same task id.
    fun bind(rows: List<Obj>) = rows.map { Obj(it + ("_computer" to JsonPrimitive(id))) }
}

internal fun missionKey(row: Obj) = row.str("_computer") + "/" + row.str("id")

@Composable
internal fun missionComputer(repository: UBrainRepository, phone: String, id: String, name: String, refresh: Int): MissionComputer? {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current
    val other = remember(phone, id) {
        MissionSession({ route, body -> repository.mission(id, route, body) }, scope, "",
            MissionDrafts.forDevice(context, phone, id))
    }
    LaunchedEffect(other, refresh, lifecycle, other.refresh) {
        lifecycle.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (isActive) {
                other.load()
                // Do not request pairing or retry a denied device in a loop.
                if (other.pair || other.connection.isNotBlank()) break
                delay(12000)
            }
        }
    }
    if (other.pair || other.tasks == null || other.connection.isNotEmpty()) return null
    MissionRename(other)
    return MissionComputer(id, name, other)
}

@Composable
internal fun fleetRows(computer: MissionComputer, query: String): Pair<List<Obj>, Boolean> {
    val s = computer.session
    val rows = s.tasks.orEmpty()
    var result by remember(computer.id, query, rows) { mutableStateOf<List<Obj>?>(null) }
    var partial by remember(computer.id, query, rows) { mutableStateOf(false) }
    LaunchedEffect(computer.id, query, rows, s.refresh) {
        if (query.isEmpty()) return@LaunchedEffect
        if (s.options?.obj("capabilities")?.yes("organize") != true) {
            partial = true
            return@LaunchedEffect
        }
        delay(320)
        try {
            result = s.call("search", buildJsonObject { put("query", query) }).rows("items")
            partial = false
        } catch (e: Exception) {
            currentCoroutineContext().ensureActive()
            if (e is MissionFailure) s.handleDenied(e)
            partial = true
        }
    }
    val matched = result ?: rows.filter { it.str("title").contains(query, true) || it.str("project").contains(query, true) }
    return computer.bind(matched) to partial
}
