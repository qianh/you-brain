// Port of Alma AgentSwarmView.kt and AgentSwarmGraph.kt (MIT).
// Copyright (c) 2025–2026 yetone. See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.ui.components.FullWindowDialog
import ai.youbrain.mobile.ui.theme.IosTheme
import androidx.compose.animation.core.*
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.serialization.json.*

private val workerStates = linkedMapOf("working" to "执行中", "waiting" to "等待", "blocked" to "受阻", "done" to "完成")

@Composable
private fun WorkerDot(state: String) {
    val c = IosTheme.colors
    val color = when (state) {
        "blocked" -> c.accentSolid
        "working" -> {
            val transition = rememberInfiniteTransition(label = "worker")
            val opacity by transition.animateFloat(.4f, 1f, infiniteRepeatable(tween(850), RepeatMode.Reverse), label = "breathing")
            c.label.copy(alpha = opacity)
        }
        else -> c.secondaryLabel.copy(alpha = .55f)
    }
    Box(Modifier.size(7.dp).background(color, CircleShape))
}

@Composable
internal fun MissionSwarm(s: MissionSession, m: Obj) {
    val c = IosTheme.colors
    val groups = m.rows("board").groupBy { it.str("group") }
    var channel by remember(m.str("id")) { mutableStateOf<String?>(null) }
    val current = channel?.takeIf { it in groups } ?: groups.keys.last()
    val workers = groups.getValue(current)
    val posts = m.rows("posts").filter { it.str("group") == current }
    val active = workers.firstOrNull { it.str("state") == "working" && it.str("device").isEmpty() && current.isNotBlank() }
    val available = !s.busy && s.connection.isEmpty()
    fun count(state: String) = workers.count { it.str("state") == state }
    val done = count("done")
    var open by remember(m.str("id")) { mutableStateOf(false) }
    var tab by remember { mutableIntStateOf(0) }
    var selected by remember(current) { mutableStateOf("") }
    var draft by remember(current) { mutableStateOf("") }
    fun member(id: String) { selected = id; tab = 2 }
    fun name(id: String) = when (id) {
        "user" -> "我"
        "all" -> "全组"
        "lead" -> "主控"
        else -> workers.find { it.str("id") == id }?.str("job") ?: "成员"
    }
    if (WindowInsets.ime.getBottom(LocalDensity.current) == 0) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp).height(44.dp)
                .clip(CircleShape).background(c.elevatedBg).clickable { tab = 0; open = true }
                .padding(start = 16.dp, end = 12.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.CenterVertically) {
                workers.take(8).forEach { WorkerDot(it.str("state")) }
                if (workers.size > 8) Text("+" + (workers.size - 8), fontSize = 11.sp, color = c.secondaryLabel)
            }
            Column(Modifier.weight(1f)) {
                Text(m.str("title"), fontWeight = FontWeight.SemiBold, fontSize = 13.sp, lineHeight = 17.sp, color = c.label,
                    overflow = TextOverflow.Ellipsis, maxLines = 1)
                Text(if (done == workers.size) "完成" else "执行中 " + count("working") + " · 等待 " + count("waiting"),
                    color = c.secondaryLabel, fontSize = 11.sp, lineHeight = 15.sp, maxLines = 1)
            }
            if (count("blocked") > 0) Text("需关注", Modifier.background(c.accentSoft, CircleShape)
                .padding(horizontal = 8.dp, vertical = 3.dp), color = c.accentSolid, fontSize = 12.sp, maxLines = 1)
            CircularProgressIndicator(progress = { done.toFloat() / workers.size }, modifier = Modifier.size(16.dp),
                color = c.label, trackColor = c.separator, strokeWidth = 2.dp)
            Text("$done/" + workers.size, color = c.secondaryLabel, fontSize = 12.sp)
            Text("›", fontSize = 18.sp, color = c.secondaryLabel)
        }
    }
    if (!open) return
    val close = { open = false }
    FullWindowDialog(close) {
        Box(Modifier.fillMaxSize().background(c.scrim).statusBarsPadding().clickable(
            remember { MutableInteractionSource() }, null, onClick = close), contentAlignment = Alignment.BottomCenter) {
            Column(Modifier.fillMaxWidth().fillMaxHeight(.94f).clip(RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
                .background(c.elevatedBg).clickable(remember { MutableInteractionSource() }, null) { }
                .navigationBarsPadding().imePadding().padding(horizontal = 20.dp, vertical = 10.dp)) {
                Box(Modifier.align(Alignment.CenterHorizontally).size(36.dp, 5.dp).background(c.separator, CircleShape))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(m.str("title"), fontSize = 20.sp, fontWeight = FontWeight.SemiBold, color = c.label, maxLines = 2,
                            overflow = TextOverflow.Ellipsis)
                        Text(workers.size.toString() + " 位成员 · " + posts.size + " 条消息", fontSize = 13.sp, color = c.secondaryLabel)
                    }
                    if (groups.size > 1) {
                        var menu by remember { mutableStateOf(false) }
                        Box {
                            TextButton({ menu = true }) { Text("协作组 " + (groups.keys.indexOf(current) + 1) + " ⌄") }
                            DropdownMenu(menu, { menu = false }) {
                                groups.keys.forEachIndexed { index, key ->
                                    DropdownMenuItem({ Text("协作组 " + (index + 1)) }, { channel = key; menu = false })
                                }
                            }
                        }
                    }
                    TextButton(close) { Text("完成", color = c.label) }
                }
                if (s.error.isNotBlank()) Text(s.error, fontSize = 12.sp, color = c.warnText, maxLines = 2)
                Spacer(Modifier.height(12.dp))
                BoxWithConstraints(Modifier.fillMaxWidth().height(34.dp).background(c.groupedBg, RoundedCornerShape(10.dp))
                    .padding(2.dp)) {
                    val width = maxWidth / 4
                    val left by animateDpAsState(width * tab, tween(240), label = "swarm-tab")
                    Box(Modifier.offset(x = left).width(width).fillMaxHeight().background(c.elevatedBg, RoundedCornerShape(8.dp)))
                    Row(Modifier.fillMaxSize()) {
                        listOf("概览", "看板", "成员", "关系图").forEachIndexed { i, label ->
                            Box(Modifier.weight(1f).fillMaxHeight().clickable { tab = i }, contentAlignment = Alignment.Center) {
                                Text(label, color = if (tab == i) c.label else c.secondaryLabel, maxLines = 1, fontSize = 13.sp,
                                    fontWeight = if (tab == i) FontWeight.SemiBold else FontWeight.Medium)
                            }
                        }
                    }
                }
                Spacer(Modifier.height(10.dp))
                key(tab, current) {
                    if (tab == 3) SwarmGraph(workers, posts, ::name, ::member)
                    else {
                        val scroll = rememberScrollState()
                        if (tab == 1) LaunchedEffect(posts.lastOrNull()?.num("seq")) {
                            scroll.scrollTo(scroll.maxValue)
                            val last = posts.lastOrNull()
                            if (last != null && last.str("from") == "user" && last.str("to") == "all" &&
                                last.str("message") == draft.trim()) draft = ""
                        }
                        Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(scroll),
                            verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            when (tab) {
                                0 -> {
                                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                        workerStates.forEach { (state, label) ->
                                            Column(Modifier.weight(1f).background(c.groupedBg, RoundedCornerShape(12.dp))
                                                .padding(horizontal = 10.dp, vertical = 9.dp)) {
                                                Text(label, fontSize = 12.sp, maxLines = 1, color = c.secondaryLabel)
                                                Text(count(state).toString(), fontSize = 20.sp, fontWeight = FontWeight.SemiBold, color = c.label)
                                            }
                                        }
                                    }
                                    workerStates.forEach { (state, label) ->
                                        if (count(state) > 0) {
                                            MHint(label + " · " + count(state))
                                            workers.filter { it.str("state") == state }.forEach { w ->
                                                Row(Modifier.fillMaxWidth().clickable { member(w.str("id")) }.padding(vertical = 10.dp),
                                                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(9.dp)) {
                                                    WorkerDot(state)
                                                    Text(w.str("job"), Modifier.weight(1f), color = c.label, fontSize = 15.sp, maxLines = 2)
                                                    Text("›", color = c.secondaryLabel)
                                                }
                                            }
                                        }
                                    }
                                    if (active != null) MButton("结束协作组", available) {
                                        s.act(m, "stopGroup", "停止本组所有执行中的成员？", buildJsonObject { put("memberId", active.str("id")) })
                                    }
                                }
                                1 -> {
                                    if (posts.isEmpty()) MHint("还没有协作消息")
                                    posts.forEach { p ->
                                        MHint(name(p.str("from")) + " → " + name(p.str("to")) + " · " + localTime(p.str("at")))
                                        Text(p.str("message"), fontSize = 15.sp, color = c.label)
                                    }
                                }
                                2 -> MissionTeam(s, m, workers, available, selected)
                            }
                        }
                        if (tab == 1 && active != null) Row(verticalAlignment = Alignment.CenterVertically) {
                            OutlinedTextField(draft, { if (it.length <= 2000) draft = it }, Modifier.weight(1f),
                                placeholder = { Text("发给全组…") }, maxLines = 4, enabled = available)
                            TextButton(enabled = available && draft.isNotBlank(), onClick = {
                                s.act(m, "messageGroup", args = buildJsonObject {
                                    put("memberId", active.str("id")); put("note", draft.trim())
                                })
                            }) { Text("发送") }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SwarmGraph(workers: List<Obj>, posts: List<Obj>, name: (String) -> String, member: (String) -> Unit) {
    val c = IosTheme.colors
    var step by remember { mutableIntStateOf(-1) }
    LaunchedEffect(step, posts.size) {
        if (step >= 0) { delay(260); step = if (step < posts.size) step + 1 else -1 }
    }
    val visible = if (step < 0) posts else posts.take(step)
    val flight = remember { Animatable(1f) }
    LaunchedEffect(visible.lastOrNull()?.num("seq")) {
        flight.snapTo(0f)
        flight.animateTo(1f, tween(if (step >= 0) 260 else 900, easing = LinearEasing))
    }
    Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
        BoxWithConstraints(Modifier.fillMaxWidth().weight(1f)) {
            val cx = maxWidth.value / 2
            val cy = maxHeight.value / 2 + 8f
            val radius = minOf(cx, cy - 8) * .60f
            val nodes = linkedMapOf("lead" to Offset(cx, cy))
            workers.forEachIndexed { i, w ->
                val angle = -Math.PI / 2 + Math.PI * (2 * i + (if (workers.size > 1) 1 else 0)) / workers.size
                nodes[w.str("id")] = Offset(cx + radius * kotlin.math.cos(angle).toFloat(), cy + radius * kotlin.math.sin(angle).toFloat())
            }
            if (posts.any { it.str("from") == "user" || it.str("to") == "user" }) nodes["user"] = Offset(cx, 22f)
            val edges = visible.flatMap { post ->
                val from = post.str("from")
                val to = post.str("to")
                val targets = if (to == "all") nodes.keys.filter { it != "user" } else listOf(to)
                targets.filter { it != from }.map { (from to it) to post.num("seq") }
            }.groupBy({ it.first }, { it.second })
            Canvas(Modifier.fillMaxSize()) {
                val origin = nodes.getValue("lead") * density
                nodes.forEach { (id, pos) ->
                    if (id != "user") drawLine(c.separator, origin, pos * density, 1.dp.toPx())
                }
                for ((ids, seq) in edges) {
                    val a = (nodes[ids.first] ?: continue) * density
                    val b = (nodes[ids.second] ?: continue) * density
                    val delta = b - a
                    val ctrl = (a + b) * .5f + Offset(-delta.y, delta.x) * .14f
                    val path = Path().apply { moveTo(a.x, a.y); quadraticTo(ctrl.x, ctrl.y, b.x, b.y) }
                    drawPath(path, c.secondaryLabel.copy(alpha = .55f), style = Stroke(kotlin.math.sqrt(seq.size.toFloat()).coerceAtMost(5f).dp.toPx()))
                    val t = flight.value
                    if (t < 1f && seq.last() == visible.lastOrNull()?.num("seq")) {
                        val u = 1 - t
                        drawCircle(c.label, 3.dp.toPx(), a * (u*u) + ctrl * (2*u*t) + b * (t*t))
                    }
                }
            }
            nodes.forEach { (id, pos) ->
                val worker = workers.find { it.str("id") == id }
                val size = when (id) { "lead" -> 42; "user" -> 28; else -> 34 }.dp
                Column(Modifier.offset(x = pos.x.dp - 42.dp, y = pos.y.dp - size / 2).width(84.dp)
                    .clickable(enabled = worker != null) { member(id) }, horizontalAlignment = Alignment.CenterHorizontally) {
                    Box(Modifier.size(size).background(c.elevatedBg, CircleShape).border(1.dp, c.secondaryLabel, CircleShape),
                        contentAlignment = Alignment.Center) {
                        Text(if (worker?.str("state") == "done") "✓" else name(id).take(1), fontSize = 14.sp, color = c.label)
                    }
                    Text(name(id), color = c.label, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        if (posts.isNotEmpty()) TextButton({ step = 0 }) { Text("回放 · " + visible.size + "/" + posts.size, color = c.label) }
    }
}
