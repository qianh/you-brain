// Adapted from Alma's design/Controls.kt (SwipeRow). Copyright (c) 2025-2026
// yetone. MIT license at packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.ui.theme.IosTheme
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.*
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.*
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.*
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*
import kotlin.math.abs
import kotlin.math.roundToInt
import java.time.ZonedDateTime

private data class SwipeAction(val title: String, val symbol: ImageVector, val color: Color, val action: () -> Unit)

internal fun laterChoices(now: ZonedDateTime): List<Pair<String, ZonedDateTime>> = buildList {
    add("1 小时后" to now.plusHours(1))
    val tonight = now.withHour(20).withMinute(0).withSecond(0).withNano(0)
    if (tonight.toEpochSecond() - now.toEpochSecond() > 7200) add("今晚 · 20:00" to tonight)
    add("明早 · 09:00" to tonight.plusDays(1).withHour(9))
}

@Composable
internal fun MissionSwipe(s: MissionSession, task: Obj, content: @Composable () -> Unit) {
    val c = IosTheme.colors
    if (s.options?.obj("capabilities")?.yes("organize") != true || s.busy) {
        content()
        return
    }
    var laterMenu by remember { mutableStateOf(false) }
    val pinned = task.yes("pinned")
    val archived = task.yes("archived")
    val later = missionLater(task, System.currentTimeMillis())
    val leading = if (archived) emptyList() else listOf(
        SwipeAction(if (later) "移回" else "稍后", MissionIcons.Clock, c.indigo) {
            if (later) s.organize(task, buildJsonObject { put("laterUntil", 0) }) else laterMenu = true
        },
    )
    val trailing = listOf(
        SwipeAction(if (archived) "取消归档" else "归档", MissionIcons.Archive, c.indigo) {
            s.organize(task, buildJsonObject { put("archived", !archived) })
        },
        SwipeAction(if (pinned) "取消置顶" else "置顶", MissionIcons.Pin, c.orange) {
            s.organize(task, buildJsonObject { put("pinned", !pinned) })
        },
    )
    Box {
        SwipeRow(leading, trailing) { Box(Modifier.background(c.groupedBg)) { content() } }
        DropdownMenu(laterMenu, { laterMenu = false }) {
            laterChoices(ZonedDateTime.now()).forEach { (label, time) ->
                DropdownMenuItem(text = { Text(label) }, onClick = {
                    laterMenu = false
                    s.organize(task, buildJsonObject { put("laterUntil", time.toInstant().toEpochMilli()) })
                })
            }
        }
    }
}

private fun snappy() = spring<Float>(dampingRatio = 1f, stiffness = 503.55f)

@Composable
private fun SwipeRow(leading: List<SwipeAction>, trailing: List<SwipeAction>, content: @Composable () -> Unit) {
    val density = LocalDensity.current
    val button = with(density) { 74.dp.toPx() }
    val lockDistance = with(density) { 24.dp.toPx() }
    val flingSpeed = with(density) { 1200.dp.toPx() }
    val offset = remember { Animatable(0f) }
    val scope = rememberCoroutineScope()
    // Plain refs instead of Compose state: rowLeft is only read in
    // pointerInput/settle, so layout passes during scroll never trigger recomposition.
    val rowLeft = remember { FloatArray(1) }
    val edges = WindowInsets.systemGestures
    val layoutDirection = LocalLayoutDirection.current
    val view = LocalView.current
    val minEdge = with(density) { 24.dp.toPx() }
    val maxLead = button * leading.size
    val maxTrail = button * trailing.size
    fun settle(v: Float) = scope.launch {
        val o = offset.value
        val target = when {
            o < -maxTrail / 2 || (o < -button / 4 && v < -flingSpeed) -> -maxTrail
            o > maxLead / 2 || (o > button / 4 && v > flingSpeed) -> maxLead
            else -> 0f
        }
        offset.animateTo(target, snappy())
    }
    val showLead by remember { derivedStateOf { offset.value > 0f } }
    val showTrail by remember { derivedStateOf { offset.value < 0f } }
    Box(Modifier.fillMaxWidth().onGloballyPositioned { rowLeft[0] = it.positionInWindow().x }.clip(RoundedCornerShape(0.dp))) {
        // The buttons' widths follow the finger in the layout pass: read
        // here, the offset recomposed the row on every frame of a drag.
        if (showLead) Row(Modifier.matchParentSize()) {
            leading.forEach { a ->
                Box(Modifier.swipeShare(offset, leading.size, 1f).background(a.color)
                    .clickable { scope.launch { offset.animateTo(0f, snappy()) }; a.action() }, contentAlignment = Alignment.Center) {
                    SwipeLabel(a)
                }
            }
        }
        if (showTrail) Row(Modifier.matchParentSize(), horizontalArrangement = Arrangement.End) {
            trailing.forEach { a ->
                Box(Modifier.swipeShare(offset, trailing.size, -1f).background(a.color)
                    .clickable { scope.launch { offset.animateTo(0f, snappy()) }; a.action() }, contentAlignment = Alignment.Center) {
                    SwipeLabel(a)
                }
            }
        }
        val hasLead = leading.isNotEmpty()
        val hasTrail = trailing.isNotEmpty()
        Box(
            Modifier.offset { IntOffset(offset.value.roundToInt(), 0) }
                .pointerInput(hasLead, hasTrail) {
                    val slop = viewConfiguration.touchSlop
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false)
                        // A closed row leaves edge drags to the system's back gesture.
                        if (offset.value == 0f && startsInBackEdge(
                                x = rowLeft[0] + offset.value + down.position.x,
                                windowWidth = view.rootView.width.toFloat(),
                                leftEdge = maxOf(edges.getLeft(this, layoutDirection).toFloat(), minEdge),
                                rightEdge = maxOf(edges.getRight(this, layoutDirection).toFloat(), minEdge),
                            )) return@awaitEachGesture
                        val tracker = VelocityTracker()
                        tracker.addPosition(down.uptimeMillis, down.position)
                        var dx = 0f
                        var dy = 0f
                        // Decide: sideways enough to be ours, or the list's scroll.
                        while (true) {
                            val c = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: return@awaitEachGesture
                            if (!c.pressed || c.isConsumed) return@awaitEachGesture
                            val d = c.positionChange()
                            dx += d.x; dy += d.y
                            tracker.addPosition(c.uptimeMillis, c.position)
                            if (abs(dy) > slop && abs(dx) < 2 * abs(dy)) return@awaitEachGesture
                            if (abs(dx) > lockDistance && abs(dx) > 2 * abs(dy)) { c.consume(); break }
                        }
                        val low = if (!hasTrail) 0f else -maxTrail * 1.4f
                        val high = if (!hasLead) 0f else maxLead * 1.4f
                        var cur = offset.value
                        drag(down.id) { c ->
                            tracker.addPosition(c.uptimeMillis, c.position)
                            cur = (cur + c.positionChange().x).coerceIn(low, high)
                            c.consume()
                            scope.launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) { offset.snapTo(cur) }
                        }
                        settle(tracker.calculateVelocity().x)
                    }
                },
        ) { content() }
    }
}

/** One action's share of the swiped-open width, the row's full height. */
private fun Modifier.swipeShare(offset: Animatable<Float, androidx.compose.animation.core.AnimationVector1D>, count: Int, sign: Float): Modifier =
    layout { m, c ->
        val wanted = (sign * offset.value / count).roundToInt().coerceAtLeast(0)
        val w = if (c.hasBoundedWidth) wanted.coerceAtMost(c.maxWidth) else wanted
        val h = if (c.hasBoundedHeight) c.maxHeight else c.minHeight
        val p = m.measure(androidx.compose.ui.unit.Constraints.fixed(w, h))
        layout(p.width, p.height) { p.place(0, 0) }
    }

/** Whether a touch at window x lands in the left or right back-gesture strip. */
private fun startsInBackEdge(x: Float, windowWidth: Float, leftEdge: Float, rightEdge: Float): Boolean =
    x < leftEdge || (windowWidth > 0f && x > windowWidth - rightEdge)

@Composable
private fun SwipeLabel(a: SwipeAction) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Icon(a.symbol, null, Modifier.size(17.dp), tint = Color.White)
        Text(a.title, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = Color.White, maxLines = 1)
    }
}
