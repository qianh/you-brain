package ai.youbrain.mobile.ui.components

import ai.youbrain.mobile.ui.theme.IosTheme
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.interaction.InteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.unit.dp

@Composable
internal fun TaskFolder(count: Int, enabled: Boolean, interactions: InteractionSource) {
    val c = IosTheme.colors
    val pressed by interactions.collectIsPressedAsState()
    val hovered by interactions.collectIsHoveredAsState()
    val focused by interactions.collectIsFocusedAsState()
    val fan = animateFloatAsState(
        if (pressed || hovered || focused) 1f else 0f,
        animationSpec = AlmaMotion.iosSpring(0.26, 0.8), label = "openFolder",
    )
    val ink = if (enabled) c.successText else c.accentText
    val back = lerp(c.cardBg, ink, 0.58f)
    val paper = if (c.isDark) lerp(c.label, ink, 0.15f) else c.cardBg
    Canvas(Modifier.size(54.dp, 52.dp)) {
        val open = fan.value
        val u = size.width / 54f
        val radius = CornerRadius(5f * u)
        drawRoundRect(back, Offset(4f, 14f) * u, Size(21f, 12f) * u, radius)
        drawRoundRect(back, Offset(4f, 18f) * u, Size(46f, 32f) * u, radius)
        repeat(count.coerceIn(0, 3)) { i ->
            val side = if (count == 1 || i == 2) 0f else if (i == 0) -1f else 1f
            val center = Offset(27f + side * (3f + 6f * open),
                43f - open * (if (side == 0f) 13f else 7f)) * u
            rotate(side * (8f + 15f * open), center) {
                val origin = center - Offset(13f, 30f) * u
                drawRoundRect(paper, origin, Size(26f, 30f) * u, radius)
                drawRoundRect(c.border, origin, Size(26f, 30f) * u, radius, Stroke(0.8f * u))
                repeat(3) { line ->
                    val length = if (line == 0) 10f else 16f
                    val start = origin + Offset(5f, 6f + 4.5f * line) * u
                    drawLine(c.railActiveInk.copy(alpha = if (line == 0) 0.8f else 0.35f),
                        start, start + Offset(length * u, 0f), strokeWidth = 1.6f * u)
                }
            }
        }
        val lip = Offset(2f - open, 25f + 7f * open) * u
        val extent = Size(50f + open * 2f, 26f - 7f * open) * u
        val glass = Brush.linearGradient(
            listOf(lerp(c.cardBg, ink, 0.27f), ink.copy(alpha = 0.77f)), lip, lip + Offset(8f, 26f) * u,
        )
        drawRoundRect(glass, lip, extent, radius)
        drawRoundRect(paper.copy(alpha = 0.5f), lip, extent, radius, Stroke(0.9f * u))
    }
}
