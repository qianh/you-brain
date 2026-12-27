// Ported from Alma AgentScrubber.kt and AgentTimeline.kt, e41fc31 (MIT).
// Copyright (c) 2025–2026 yetone. See packages/core/src/harness/LICENSE.alma.
// The scrubber at the Agents list's right edge: hold its handle and a grid
// of time × project opens under the finger. Up and down picks a stretch of
// time, left picks a project; letting go lands the list there.
// Port of Agents/AgentScrubber.swift.

package ai.youbrain.mobile.ui

import ai.youbrain.mobile.ui.theme.IosTheme
import androidx.compose.material3.Text
import androidx.compose.ui.unit.sp
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearOutSlowInEasing
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

private val AllWidth = 128.dp
private val ColumnWidth = 30.dp
private val Gap = 4.dp
private val Pad = 6.dp
private val HeaderHeight = 22.dp
private val Radius = 20.dp

private fun Modifier.scrubGlass(shape: Shape): Modifier = composed {
    val base = IosTheme.colors.elevatedBg
    val pane = clip(shape).background(base.copy(alpha = .94f))
    val dark = base.red < .5f
    pane.border(
        1.dp,
        Brush.verticalGradient(
            if (dark) listOf(Color.White.copy(alpha = 0.2f), Color.White.copy(alpha = 0.05f))
            else listOf(Color.White.copy(alpha = 0.9f), Color.Black.copy(alpha = 0.05f)),
        ),
        shape,
    )
}

/** Project names over their columns; none when the times are the only
 *  column. */
private fun scrubHead(grid: AgentScrubGrid): Dp = if (grid.columns.size > 1) HeaderHeight else 0.dp

private data class ScrubCell(val row: Int, val column: Int)

/** The scrubber over the list: a thin handle at the right edge, vertically
 *  centred; pressed and dragged, the grid. `pick` gets the chat to land
 *  on, the stretch of time and the project (null id: every project). */
@Composable
internal fun AgentScrubber(
    grid: AgentScrubGrid,
    modifier: Modifier = Modifier,
    pick: (tabID: String, row: AgentScrubGrid.Row, column: AgentScrubGrid.Column) -> Unit,
) {
    var active by remember { mutableStateOf(false) }
    var cell by remember { mutableStateOf<ScrubCell?>(null) }
    val reduceMotion = !android.animation.ValueAnimator.areAnimatorsEnabled()
    val currentGrid by rememberUpdatedState(grid)
    val currentPick by rememberUpdatedState(pick)
    // A tick for each cell the finger crosses.
    val haptics = LocalHapticFeedback.current
    LaunchedEffect(cell) { if (cell != null) haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove) }

    BoxWithConstraints(modifier.fillMaxSize()) {
        val density = LocalDensity.current
        val w = maxWidth
        val h = maxHeight
        val rows = max(grid.rows.size, 1)
        val head = scrubHead(grid)
        val projects = grid.columns.size - 1
        val panelWidth = Pad * 2 + AllWidth + if (projects > 0) Gap + ColumnWidth * projects else 0.dp
        val rowHeight = ((h - 80.dp - head) / rows).coerceIn(18.dp, 30.dp)
        val fullHeight = Pad * 2 + head + rowHeight * grid.rows.size
        val panelHeight = min(fullHeight.value, (h - 16.dp).value).dp
        val panelX = w - panelWidth - 6.dp
        val panelY = max(8f, ((h - fullHeight) / 2).value).dp

        /** The column's left edge inside the panel: the times at the edge
         *  (every project), then each project, the busiest nearest. */
        fun columnX(c: Int): Dp = if (c == 0) panelWidth - Pad - AllWidth else panelWidth - Pad - AllWidth - Gap - ColumnWidth * c

        /** The cell under the finger (in this box's pixels): the row by
         *  height, the column by how far left of the edge; an empty cell
         *  gives way to the nearest one filled. */
        fun hit(p: Offset): ScrubCell? = with(density) {
            val g = currentGrid
            val row = floor((p.y - (panelY + Pad + scrubHead(g)).toPx()) / rowHeight.toPx()).toInt()
            val beyond = (panelX + panelWidth - Pad - AllWidth - Gap).toPx() - p.x
            val column = if (beyond < 0 || g.columns.size < 2) 0
            else min(g.columns.size - 1, 1 + floor(beyond / ColumnWidth.toPx()).toInt())
            g.nearestFilled(row, column)?.let { ScrubCell(it, column) }
        }

        val enter = tween<Float>(200, easing = LinearOutSlowInEasing)
        AnimatedVisibility(
            active,
            Modifier.offset(panelX, panelY),
            enter = fadeIn(enter) + scaleIn(enter, initialScale = 0.95f, transformOrigin = TransformOrigin(1f, 0.5f)),
            exit = fadeOut(tween(150, easing = LinearOutSlowInEasing)) + scaleOut(tween(150, easing = LinearOutSlowInEasing), targetScale = 0.95f, transformOrigin = TransformOrigin(1f, 0.5f)),
        ) {
            ScrubPanel(grid, cell, panelWidth, panelHeight, rowHeight, reduceMotion, ::columnX)
        }

        // On a project, the bubble left of the panel names it in full (its
        // header holds a short name) with how many; on the times the row
        // says it all.
        var lastCell by remember { mutableStateOf<ScrubCell?>(null) }
        cell?.let { lastCell = it }
        val shownCell = lastCell
        if (shownCell != null && shownCell.column > 0 && shownCell.row in grid.rows.indices && shownCell.column in grid.columns.indices) {
            val centerY = panelY + Pad + head + rowHeight * (shownCell.row + 0.5f)
            val y by animateFloatAsState(centerY.value, if (reduceMotion) snap() else tween(120, easing = FastOutSlowInEasing), label = "scrub-bubble")
            AnimatedVisibility(
                active && cell != null && cell!!.column > 0,
                Modifier.offset(0.dp, y.dp - 20.dp).fillMaxWidth().height(40.dp),
                enter = fadeIn(tween(150, easing = LinearOutSlowInEasing)),
                exit = fadeOut(tween(120, easing = LinearOutSlowInEasing)),
            ) {
                Box(Modifier.fillMaxSize()) {
                    val col = grid.columns[shownCell.column]
                    val n = grid.counts[shownCell.row][shownCell.column]
                    ScrubLabel(
                        "${col.title} · $n 个会话",
                        TextStyle(fontSize = 15.sp, fontWeight = FontWeight.Medium), IosTheme.colors.label,
                        // Ends just left of the panel; a long one reaches over
                        // the panel's far edge rather than cut its words.
                        Modifier.layout { m, c ->
                            val p = m.measure(c.copy(minWidth = 0, maxWidth = (w - 24.dp).roundToPx().coerceAtLeast(0)))
                            val x = max(12.dp.roundToPx(), (panelX - 10.dp).roundToPx() - p.width)
                            layout(c.maxWidth, c.maxHeight) { p.place(x, (c.maxHeight - p.height) / 2) }
                        }
                            .scrubGlass(CircleShape)
                            .padding(horizontal = 12.dp, vertical = 7.dp),
                        maxLines = 1,
                    )
                }
            }
        }

        // The handle: a thin capsule in a finger-wide strip.
        val handleOrigin = with(density) { Offset((w - 22.dp).toPx(), (h / 2 - 36.dp).toPx()) }
        val handleAlpha by animateFloatAsState(if (active) 0f else 0.45f, tween(150, easing = LinearOutSlowInEasing), label = "scrub-handle")
        Box(
            Modifier.offset(w - 22.dp, h / 2 - 36.dp).size(22.dp, 72.dp)
                .semantics { contentDescription = "按时间和项目跳转" }
                .pointerInput(Unit) {
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false)
                        down.consume()
                        active = true
                        cell = hit(down.position + handleOrigin)
                        try {
                            while (true) {
                                val e = awaitPointerEvent()
                                val ch = e.changes.firstOrNull { it.id == down.id } ?: break
                                ch.consume()
                                val p = ch.position + handleOrigin
                                if (!ch.pressed) {
                                    val at = hit(p)
                                    active = false
                                    cell = null
                                    val g = currentGrid
                                    val tab = at?.let { g.first.getOrNull(it.row)?.getOrNull(it.column) }
                                    if (at != null && tab != null) currentPick(tab, g.rows[at.row], g.columns[at.column])
                                    break
                                }
                                cell = hit(p)
                            }
                        } finally {
                            active = false
                            cell = null
                        }
                    }
                },
            contentAlignment = Alignment.Center,
        ) {
            Box(Modifier.size(4.dp, 40.dp).background(IosTheme.colors.secondaryLabel.copy(alpha = handleAlpha), CircleShape))
        }
    }
}

/** Reads like a menu: a row per stretch of time with its count, the row
 *  under the finger lit across the panel, and a small heat square per
 *  project where that project had chats. */
@Composable
private fun ScrubPanel(
    grid: AgentScrubGrid,
    cell: ScrubCell?,
    width: Dp,
    height: Dp,
    rowHeight: Dp,
    reduceMotion: Boolean,
    columnX: (Int) -> Dp,
) {
    val head = scrubHead(grid)
    val peak = max(grid.counts.maxOfOrNull { r -> r.drop(1).maxOrNull() ?: 0 } ?: 0, 1).toFloat()
    val square = min((rowHeight - 12.dp).value, (ColumnWidth - 14.dp).value).dp
    val shape = RoundedCornerShape(Radius)
    fun rowY(r: Int): Dp = Pad + head + rowHeight * r
    Box(
        Modifier.size(width, height).scrubGlass(shape),
    ) {
        val accent = IosTheme.colors.accentSolid
        val primary = IosTheme.colors.label
        val secondary = IosTheme.colors.secondaryLabel
        if (cell != null) {
            val y by animateFloatAsState(rowY(cell.row).value, if (reduceMotion) snap() else tween(90, easing = FastOutSlowInEasing), label = "scrub-lit")
            Box(
                Modifier.offset(Pad, y.dp).size(width - Pad * 2, rowHeight)
                    .background(primary.copy(alpha = 0.07f), RoundedCornerShape(min((Radius - Pad).value, rowHeight.value / 2).dp)),
            )
        }
        grid.columns.forEachIndexed { c, col ->
            val x0 = columnX(c)
            val onColumn = cell?.column == c
            if (head > 0.dp) {
                ScrubLabel(
                    if (c == 0) col.title else scrubShortName(col.title),
                    if (onColumn) TextStyle(fontSize = 11.sp, fontWeight = FontWeight.SemiBold) else TextStyle(fontSize = 11.sp),
                    if (onColumn) primary else secondary,
                    Modifier.offset(if (c == 0) x0 + 10.dp else x0, Pad).width(if (c == 0) AllWidth - 20.dp else ColumnWidth).height(head).padding(top = 5.dp),
                    maxLines = 1,
                    align = if (c == 0) TextAlign.Start else TextAlign.Center,
                )
            }
            grid.rows.forEachIndexed { r, row ->
                val n = grid.counts[r][c]
                val y0 = rowY(r)
                if (c == 0) {
                    Row(
                        Modifier.offset(x0, y0).size(AllWidth, rowHeight).padding(horizontal = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        ScrubLabel(
                            row.title,
                            if (cell?.row == r && onColumn) TextStyle(fontSize = 13.sp, fontWeight = FontWeight.SemiBold) else TextStyle(fontSize = 13.sp),
                            if (n == 0) secondary else primary,
                            Modifier.weight(1f),
                            maxLines = 1,
                        )
                        if (n > 0) ScrubLabel("$n", TextStyle(fontSize = 12.sp).copy(fontFeatureSettings = "tnum"), secondary)
                    }
                } else {
                    Box(Modifier.offset(x0, y0).size(ColumnWidth, rowHeight), contentAlignment = Alignment.Center) {
                        if (n == 0) {
                            Box(Modifier.size(3.dp).background(secondary.copy(alpha = 0.3f), CircleShape))
                        } else {
                            val sq = RoundedCornerShape(square * 0.3f)
                            Box(
                                Modifier.size(square)
                                    .background(accent.copy(alpha = 0.22f + 0.6f * n / peak), sq)
                                    .then(if (cell == ScrubCell(r, c)) Modifier.border(1.5.dp, primary, sq) else Modifier),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ScrubLabel(text: String, style: TextStyle, color: Color, modifier: Modifier = Modifier,
                       maxLines: Int = 1, align: TextAlign = TextAlign.Start) {
    Text(text, modifier, color = color, style = style, textAlign = align, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
}

internal class AgentScrubGrid private constructor(
    val rows: List<Row>,
    val columns: List<Column>,
    /** counts[row][column] */
    val counts: List<IntArray>,
    /** For each row and column, the newest chat there, the one the list lands on. */
    val first: List<Array<String?>>,
) {
    /** A stretch of time, [start, end) in epoch seconds; the title is an
     *  English key ("今天") or a date already written out. */
    data class Row(val id: String, val title: String, val start: Long, val end: Long) {
        fun contains(d: Instant): Boolean = d.epochSecond in start until end
    }

    /** A project's column; null for every project. */
    data class Column(val workspaceID: String?, val title: String) {
        val id: String get() = workspaceID ?: ""
    }

    data class Item(val tabID: String, val workspaceID: String, val date: Instant?)

    val maxCount: Int get() = counts.maxOfOrNull { r -> r.maxOrNull() ?: 0 } ?: 0

    /** The row in `column` nearest to `row` that has a chat: empty cells
     *  are passed over. */
    fun nearestFilled(row: Int, column: Int): Int? {
        if (rows.isEmpty() || column !in columns.indices) return null
        val r0 = row.coerceIn(0, rows.lastIndex)
        for (d in 0 until rows.size) {
            for (r in intArrayOf(r0 - d, r0 + d)) if (r in rows.indices && counts[r][column] > 0) return r
        }
        return null
    }

    companion object {
        fun of(
            items: List<Item>,
            workspaces: List<String>,
            maxColumns: Int = 6,
            now: Instant = Instant.now(),
            zone: ZoneId = ZoneId.systemDefault(),
            locale: Locale = Locale.getDefault(),
        ): AgentScrubGrid {
            val all = stretches(items.mapNotNull { it.date }.minOrNull(), items.any { it.date == null }, now, zone, locale)
            val perSpace = LinkedHashMap<String, Int>()
            for (item in items) perSpace[item.workspaceID] = (perSpace[item.workspaceID] ?: 0) + 1
            val names = HashMap<String, String>()
            for (ws in workspaces) names.putIfAbsent(ws, ws)
            val spaces = perSpace.entries
                .sortedWith(compareByDescending<Map.Entry<String, Int>> { it.value }.thenBy { names[it.key] ?: "" })
                .take(if (perSpace.size > 1) maxColumns else 0)
                .map { Column(it.key, names[it.key] ?: it.key) }
            val cols = listOf(Column(null, "全部")) + spaces
            val counts = List(all.size) { IntArray(cols.size) }
            val first = List(all.size) { arrayOfNulls<String>(cols.size) }
            // Newest first, so the first chat met in a cell is its newest.
            val sorted = items.sortedByDescending { it.date ?: Instant.MIN }
            for (item in sorted) {
                val d = item.date ?: Instant.MIN
                val r = all.indexOfFirst { if (item.date == null) it.start == Long.MIN_VALUE else it.contains(d) }
                if (r < 0) continue
                cols.forEachIndexed { c, col ->
                    if (col.workspaceID == null || col.workspaceID == item.workspaceID) {
                        counts[r][c] += 1
                        if (first[r][c] == null) first[r][c] = item.tabID
                    }
                }
            }
            // Stretches with no chat at all stay out: the grid is for finding.
            val kept = all.indices.filter { counts[it][0] > 0 }
            return AgentScrubGrid(kept.map { all[it] }, cols, kept.map { counts[it] }, kept.map { first[it] })
        }

        private fun stretches(oldest: Instant?, hasUndated: Boolean, now: Instant, zone: ZoneId, locale: Locale): List<Row> {
            val today: LocalDate = now.atZone(zone).toLocalDate()
            fun day(n: Long): Long = today.minusDays(n).atStartOfDay(zone).toEpochSecond()
            val out = mutableListOf<Row>()
            out += Row("today", "今天", day(0), Long.MAX_VALUE)
            out += Row("yesterday", "昨天", day(1), day(0))
            val weekday = DateTimeFormatter.ofPattern("EEEE", locale)
            for (n in 2L..6L) {
                out += Row("day$n", weekday.format(today.minusDays(n)), day(n), day(n - 1))
            }
            // Then a row per month, back to the oldest chat.
            var end = day(6)
            var month = today.minusDays(7).withDayOfMonth(1)
            val floor = oldest?.epochSecond ?: end
            val chinese = locale.language == "zh" || locale.language == "ja"
            val thisYear = DateTimeFormatter.ofPattern(if (chinese) "M月" else "LLLL", locale)
            val otherYear = DateTimeFormatter.ofPattern(if (chinese) "y年M月" else "MMM y", locale)
            var guard = 0
            while (end > floor && guard < 120) {
                val start = month.atStartOfDay(zone).toEpochSecond()
                val title = (if (month.year == today.year) thisYear else otherYear).format(month)
                out += Row("m$start", title, start, end)
                end = start
                month = month.minusMonths(1)
                guard++
            }
            if (hasUndated) out += Row("undated", "更早", Long.MIN_VALUE, end)
            return out
        }
    }
}

/** A project's name in a column 30dp wide: two characters of Chinese or
 *  Japanese, three letters otherwise, the first in capitals. */
internal fun scrubShortName(name: String): String {
    val wide = name.codePoints().anyMatch { cp ->
        Character.isIdeographic(cp) || cp in 0x3040..0x30FF
    }
    val s = StringBuilder()
    name.codePoints().limit(if (wide) 2L else 3L).forEach { s.appendCodePoint(it) }
    return if (wide) s.toString() else s.toString().replaceFirstChar { it.titlecase(Locale.ROOT) }
}
