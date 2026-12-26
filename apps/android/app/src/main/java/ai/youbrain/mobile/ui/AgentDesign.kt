package ai.youbrain.mobile.ui

import ai.youbrain.mobile.ui.components.IosIcons
import ai.youbrain.mobile.ui.theme.IosTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Matches the 242 × 84 signal in the desktop task header. */
@Composable
internal fun AgentSignal(modifier: Modifier) {
    val ink = IosTheme.colors.accent
    Spacer(modifier.aspectRatio(242f / 84f).drawWithCache {
        val curves = List(21) { i ->
            val t = i / 20f
            Path().apply {
                moveTo(1f, 47 - 10 * t)
                cubicTo(48f, 47 - 10 * t, 53 + 16 * t, 1 + 76 * t, 91 + 18 * t, 41 + 12 * t)
                cubicTo(129 + 20 * t, 81 - 52 * t, 151 + 16 * t, 107 - 140 * t, 188 + 10 * t, 54 - 22 * t)
                quadraticTo(218f, 38 + 9 * t, 241f, 42 - 3 * t)
            }
        }
        onDrawBehind {
            scale(size.width / 242f, size.height / 84f, pivot = Offset.Zero) {
                curves.forEachIndexed { i, path ->
                    drawPath(path, ink, alpha = .2f + .58f * i / 20, style = Stroke(if (i % 5 == 0) 1.4f else 1f))
                }
            }
        }
    })
}

@Composable
internal fun AgentHeading(title: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, color = IosTheme.colors.label, fontSize = 25.sp, lineHeight = 32.sp, fontWeight = FontWeight.SemiBold,
            modifier = Modifier.weight(1f))
        AgentSignal(Modifier.fillMaxWidth(.26f))
    }
}

/** Shared input for task briefs and conversation replies. */
@Composable
internal fun AgentInput(
    text: String, hint: String, enabled: Boolean, edit: (String) -> Unit, lines: Int = 1,
    action: (@Composable () -> Unit)? = null,
) {
    val c = IosTheme.colors
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    val shape = RoundedCornerShape(20.dp)
    Row(Modifier.fillMaxWidth().clip(shape).background(c.cardBg)
        .border(1.dp, if (focused) c.accent.copy(alpha = .7f) else c.border, shape)
        .padding(start = 16.dp, end = if (action == null) 16.dp else 6.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(9.dp)) {
        BasicTextField(value = text, onValueChange = edit, enabled = enabled, minLines = lines, maxLines = if (lines > 1) 8 else 5,
            interactionSource = interaction, cursorBrush = SolidColor(c.accent),
            textStyle = TextStyle(color = c.label, fontSize = 16.sp, lineHeight = 24.sp),
            modifier = Modifier.weight(1f).semantics { contentDescription = hint },
            decorationBox = { inner ->
                Box(Modifier.fillMaxWidth().padding(vertical = 12.dp)) {
                    if (text.isEmpty()) Text(hint, color = c.secondaryLabel, fontSize = 16.sp, lineHeight = 24.sp)
                    inner()
                }
            })
        action?.invoke()
    }
}

@Composable
internal fun AgentSend(enabled: Boolean, queued: Boolean, sending: Boolean, send: () -> Unit) {
    val c = IosTheme.colors
    FilledIconButton(onClick = send, enabled = enabled, modifier = Modifier.size(48.dp),
        colors = IconButtonDefaults.filledIconButtonColors(disabledContainerColor = c.tertiaryFill, disabledContentColor = c.secondaryLabel)) {
        if (sending) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = c.secondaryLabel)
        else Icon(if (queued) IosIcons.Layers else IosIcons.ArrowUp, if (queued) "排队" else "发送", Modifier.size(20.dp))
    }
}
