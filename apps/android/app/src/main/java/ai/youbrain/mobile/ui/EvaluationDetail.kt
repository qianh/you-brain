package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.*
import ai.youbrain.mobile.net.UBrainRepository
import ai.youbrain.mobile.ui.components.IosSegmentedControl
import ai.youbrain.mobile.ui.theme.IosTheme
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json

internal fun MobilePushItem.evaluationDay() = if (kind == "reminder")
    Regex("""ubrain://evaluation/(\d{4}-\d{2}-\d{2})""").matchEntire(link.orEmpty())?.groupValues?.get(1) else null

private val decoder = Json { ignoreUnknownKeys = true }

@Composable
internal fun EvaluationDetail(item: MobilePushItem, day: String, repository: UBrainRepository) {
    val c = IosTheme.colors
    var attempt by remember { mutableIntStateOf(0) }
    var error by remember(item.seq) { mutableStateOf<String?>(null) }
    var data by remember(item.seq) { mutableStateOf<PhoneEvaluation?>(null) }
    LaunchedEffect(item.deviceId, day, attempt) {
        error = null
        try {
            val json = repository.workspaceRequest(item.deviceId, "/evaluation/$day")
            data = decoder.decodeFromString<PhoneEvaluation>(json).also { check(it.day == day) }
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) { error = e.message ?: "未取得评测明细" }
    }
    val report = data
    if (report == null) {
        Text(item.body, color = c.text2)
        if (error == null) LinearProgressIndicator()
        else TextButton(onClick = { attempt++ }) { Text("$error · 重试") }
        return
    }
    var section by remember { mutableStateOf("scores") }
    val all = report.current
    val held = report.heldOut
    Text("${all.twin} / ${all.total}　分身答对", color = c.label, fontSize = 22.sp, fontWeight = FontWeight.Bold)
    Text(day, color = c.secondaryLabel)
    Text(item.body.substringBefore("。答错的题"), color = c.text2, fontSize = 14.sp)
    IosSegmentedControl(listOf("scores" to "成绩对比", "wrong" to "错题 · ${report.probes.size}"), section, { section = it })
    if (section == "scores") {
        @Composable fun line(title: String, a: String, b: String) {
            Row(Modifier.fillMaxWidth()) {
                Text(title, Modifier.weight(1f), color = c.text2)
                Text(a, Modifier.weight(1f), color = c.label)
                if (held != null) Text(b, Modifier.weight(1f), color = c.label)
            }
        }
        line("答对题数", "全部 ${all.total}", "留出 ${held?.total}")
        line("分身", all.twin.toString(), held?.twin.toString())
        line("不读分身", all.blank.toString(), held?.blank.toString())
        line("通用人设", all.generic.toString(), held?.generic.toString())
        fun gap(n: Int) = when { n < 0 -> "少 ${ -n } 道"; n > 0 -> "多 $n 道"; else -> "持平" }
        Text("与本次最佳对照相比，全部题" + gap(all.gap) + (held?.let { "，留出题" + gap(it.gap) } ?: ""),
            color = c.text2, fontSize = 13.sp)
    } else {
        var expanded by remember { mutableStateOf(report.probes.firstOrNull()?.id) }
        for (probe in report.probes) {
            Text("${probe.id} · " + (if (probe.layer == "coding") "编码" else "人格") + "　" + probe.day.orEmpty(),
                Modifier.fillMaxWidth().clickable { expanded = if (expanded == probe.id) null else probe.id }
                    .padding(vertical = 10.dp), color = c.accent)
            if (expanded == probe.id) {
                Text(probe.situation, color = c.label)
                Text("你的反应　" + probe.expect, color = c.text2)
                Text("分身回答　" + (probe.answer ?: "没有记录"), color = c.text2)
                probe.fix?.let { Text((if (it.verdict == "drop") "建议丢掉这道题" else it.text.orEmpty()) + "\n" + it.reason, color = c.text2) }
            }
        }
    }
}
