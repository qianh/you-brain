// Port of Alma chat/ScheduledSend.kt and agents/AgentPaneView.kt (MIT).
// Copyright (c) 2025-2026 yetone. See packages/core/src/harness/LICENSE.alma.
package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.ui.theme.IosTheme
import android.app.DatePickerDialog
import android.app.TimePickerDialog
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.*
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

private const val MAX_DAYS = 30L
private val presets = listOf("30 分钟" to 30L, "1 小时" to 60L, "3 小时" to 180L, "5 小时" to 300L)

internal fun scheduledMissionTime(task: Obj): Long? {
    if (task.str("status") !in setOf("scheduled", "failed") || task.num("calls") != 0) return null
    return task.obj("request").str("sendAt").toLongOrNull()?.takeIf { it > 0 }
}

internal fun missionScheduledLimit(task: Obj) =
    if (scheduledMissionTime(task) != null && task.str("previousId").isBlank() && task.rows("history").isEmpty()) 12000 else 3000

private fun whenText(at: Instant): String {
    val t = LocalDateTime.ofInstant(at, ZoneId.systemDefault())
    val time = t.format(DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT))
    if (t.toLocalDate() == LocalDate.now()) return time
    return t.format(DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM)) + " " + time
}

private fun pickTime(context: android.content.Context, initial: Instant, done: (Instant) -> Unit) {
    val zone = ZoneId.systemDefault()
    val start = LocalDateTime.ofInstant(initial, zone)
    DatePickerDialog(context, { _, y, m, d ->
        TimePickerDialog(context, { _, h, min ->
            var t = LocalDateTime.of(y, m + 1, d, h, min).atZone(zone).toInstant()
            val now = Instant.now()
            if (t.isBefore(now)) t = now.plusSeconds(60)
            val max = now.plusSeconds(MAX_DAYS * 86400)
            if (t.isAfter(max)) t = max
            done(t)
        }, start.hour, start.minute, android.text.format.DateFormat.is24HourFormat(context)).show()
    }, start.year, start.monthValue - 1, start.dayOfMonth).apply {
        val now = System.currentTimeMillis()
        datePicker.minDate = now - 1000
        datePicker.maxDate = now + MAX_DAYS * 86_400_000
    }.show()
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ScheduledSendSheet(s: MissionSession, task: Obj, onDismiss: () -> Unit) {
    val version = remember { task.num("version") }
    if (task.num("version") != version) {
        LaunchedEffect(Unit) { s.error = "消息已变化，请重新核对"; onDismiss() }
        return
    }
    val current = scheduledMissionTime(task)
    val c = IosTheme.colors
    val context = LocalContext.current
    var text by remember { mutableStateOf(if (current == null) s.input.text else task.obj("request").str("brief")) }
    var at by remember { mutableStateOf(current?.takeIf { it > System.currentTimeMillis() }?.let(Instant::ofEpochMilli) ?: Instant.now().plusSeconds(3600)) }
    val attached = if (current != null) task.obj("request").rows("attachments").isNotEmpty() else s.input.files.isNotEmpty()
    val unchanged = current != null && task.obj("request").str("brief") == text.trim()
    val limit = missionScheduledLimit(task)
    val tooLong = !unchanged && text.trim().length > limit
    val valid = (text.isNotBlank() || attached) && !tooLong && !s.busy && s.connection.isEmpty() &&
        (current != null || s.input.ready)
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = c.sentBubble) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            TextButton(onDismiss) { Text("取消") }
            Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                Text("定时发送", fontSize = 17.sp, color = c.label, fontWeight = FontWeight.SemiBold)
            }
            Button(enabled = valid, onClick = {
                val ms = at.toEpochMilli()
                if (ms <= System.currentTimeMillis()) {
                    s.error = "发送时间已过，请重新选择"
                } else if (current != null) {
                    s.act(task, "reschedule", args = buildJsonObject {
                        put("sendAt", ms)
                        if (text.trim() != task.obj("request").str("brief")) put("note", text.trim())
                    })
                } else {
                    s.edit(text.trim())
                    s.submit(task, sendAt = ms)
                }
                onDismiss()
            }) { Text("定时") }
        }
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp)
            .padding(top = 8.dp).imePadding(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            val cell = Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(c.cardBg)
            BasicTextField(text, { text = it }, cell.heightIn(min = 48.dp).padding(horizontal = 14.dp, vertical = 12.dp),
                textStyle = TextStyle(fontSize = 17.sp, color = c.label), cursorBrush = SolidColor(c.accent), maxLines = 5,
                decorationBox = { inner -> Box { if (text.isEmpty()) Text("消息", color = c.secondaryLabel); inner() } })
            if (tooLong) Text("定时消息最多 $limit 字", color = c.dangerText)
            Row(cell.height(48.dp).clickable { pickTime(context, at) { at = it } }.padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Text("时间", Modifier.weight(1f), fontSize = 17.sp, color = c.label)
                Text(whenText(at), fontSize = 17.sp, color = c.accent, maxLines = 1)
            }
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((title, minutes) in presets) {
                    Box(Modifier.height(30.dp).clip(RoundedCornerShape(8.dp)).border(1.dp, c.separator, RoundedCornerShape(8.dp))
                        .clickable { at = Instant.now().plusSeconds(minutes * 60) }.padding(horizontal = 10.dp),
                        contentAlignment = Alignment.Center) {
                        Text(title, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = c.label, maxLines = 1)
                    }
                }
            }
            if (current != null) Box(cell.height(48.dp).clickable(!s.busy) {
                s.act(task, "cancel", "取消这条定时消息？")
                onDismiss()
            }.padding(horizontal = 14.dp), contentAlignment = Alignment.CenterStart) {
                Text("取消定时发送", fontSize = 17.sp, color = c.dangerText)
            }
            Spacer(Modifier.height(12.dp))
        }
    }
}

@Composable
internal fun ScheduledSendStrip(s: MissionSession, task: Obj) {
    val at = scheduledMissionTime(task)?.let(Instant::ofEpochMilli) ?: return
    val c = IosTheme.colors
    val enabled = !s.busy && s.connection.isEmpty()
    var editing by remember { mutableStateOf(false) }
    val text = task.obj("request").str("brief").ifBlank {
        task.obj("request").rows("attachments").joinToString("、") { it.str("name") }
    }.replace('\n', ' ')
    val label = if (task.str("status") == "failed") "未发送，点按修改" else "${whenText(at)} 发送"
    Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp).fillMaxWidth().height(38.dp)
        .background(c.elevatedBg, CircleShape).border(0.5.dp, c.border, CircleShape)
        .padding(start = 12.dp, end = 6.dp).testTag("scheduledSendStrip"),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Icon(MissionIcons.Clock, null, Modifier.size(13.dp), tint = c.secondaryLabel)
        Text("$label「$text」", Modifier.weight(1f).clickable(enabled) { editing = true },
            color = c.label, fontSize = 13.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Box(Modifier.height(30.dp).clickable(enabled) {
            s.act(task, "reschedule", args = buildJsonObject { put("sendAt", 0) })
        }.padding(horizontal = 4.dp), contentAlignment = Alignment.Center) {
            Text("立即发送", fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = c.accent, maxLines = 1)
        }
        Box(Modifier.size(28.dp).clickable(enabled) { s.act(task, "cancel", "取消这条定时消息？") },
            contentAlignment = Alignment.Center) {
            Icon(MissionIcons.X, "取消定时发送", Modifier.size(11.dp), tint = c.secondaryLabel)
        }
    }
    if (editing) ScheduledSendSheet(s, task) { editing = false }
}
