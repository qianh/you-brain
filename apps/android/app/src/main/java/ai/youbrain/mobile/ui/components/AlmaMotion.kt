package ai.youbrain.mobile.ui.components

import ai.youbrain.mobile.ui.theme.IosTheme
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.AnimationSpec
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.spring
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import kotlin.math.PI

/**
 * 与 Alma Android (`Motion.kt` / `Flat.kt`) 同一套物理曲线与触控反馈：
 * - 弹簧参数直接对应 SwiftUI `.spring(response, dampingFraction)`；
 * - 无 Material 水波纹，按下瞬间做微缩 + 轻微降明，松手干脆回弹；
 * - 浅色模式以 1 物理像素细线替代阴影，深色模式保留轻微层次阴影。
 */
object AlmaMotion {
    fun <T> iosSpring(response: Double, damping: Double, visibility: T? = null): FiniteAnimationSpec<T> {
        val w = 2 * PI / response
        val stiffness = (w * w).toFloat()
        return if (visibility != null) {
            spring(dampingRatio = damping.toFloat(), stiffness = stiffness, visibilityThreshold = visibility)
        } else {
            spring(dampingRatio = damping.toFloat(), stiffness = stiffness)
        }
    }

    /** 按下瞬间的紧致回弹（response=0.18, damping=0.92）。 */
    fun <T> press(): FiniteAnimationSpec<T> = iosSpring(0.18, 0.92)

    /** 默认状态切换：快而无过冲（response=0.28, damping=1.0）。 */
    fun <T> snappy(): FiniteAnimationSpec<T> = iosSpring(0.28, 1.0)

    /** 较重布局变化：沉稳收拢（response=0.36, damping=1.0）。 */
    fun <T> settle(): FiniteAnimationSpec<T> = iosSpring(0.36, 1.0)

    /** 强 ease-out 曲线（0.23, 1, 0.32, 1），与 Alma `Motion.enter` 一致。 */
    val enter = CubicBezierEasing(0.23f, 1f, 0.32f, 1f)
}

/** 1 物理像素细线（对应 Alma `hairlineWidth`）。 */
val almaHairlineWidth: Dp
    @Composable
    @ReadOnlyComposable
    get() = with(LocalDensity.current) { 1f.toDp() }

/** 浅色模式用 1px 细线区分层次，深色模式用阴影区分层次（对应 Alma `Modifier.lift`）。 */
fun Modifier.almaLift(
    elevation: Dp,
    shape: Shape = RectangleShape,
    edge: Boolean = true,
): Modifier = composed {
    val c = IosTheme.colors
    when {
        c.isDark && elevation > 0.dp -> shadow(elevation, shape)
        edge && elevation > 0.dp -> border(almaHairlineWidth, c.border, shape)
        else -> this
    }
}

/**
 * 按钮 / 胶囊 / 卡片的 Alma 触控反馈：按下瞬间微缩 + 轻微降明，无 Material 灰色水波纹。
 */
fun Modifier.almaPressable(
    enabled: Boolean = true,
    scale: Float = 0.965f,
    dim: Float = 0.85f,
    onClick: () -> Unit,
): Modifier = composed {
    val source = remember { MutableInteractionSource() }
    val s = remember { Animatable(1f) }
    val a = remember { Animatable(1f) }
    val scaleNow by rememberUpdatedState(scale)
    val dimNow by rememberUpdatedState(dim)
    LaunchedEffect(source) {
        val pressed = mutableSetOf<PressInteraction.Press>()
        var down = false
        source.interactions.collect { interaction ->
            when (interaction) {
                is PressInteraction.Press -> pressed += interaction
                is PressInteraction.Release -> pressed -= interaction.press
                is PressInteraction.Cancel -> pressed -= interaction.press
                else -> return@collect
            }
            val nextDown = pressed.isNotEmpty()
            if (nextDown == down) return@collect
            down = nextDown
            val spec: AnimationSpec<Float> = if (down) AlmaMotion.press() else AlmaMotion.snappy()
            launch { s.animateTo(if (down) scaleNow else 1f, spec) }
            launch { a.animateTo(if (down) dimNow else 1f, spec) }
        }
    }
    this
        .graphicsLayer {
            scaleX = s.value
            scaleY = s.value
            alpha = a.value
        }
        .clickable(
            interactionSource = source,
            indication = null,
            enabled = enabled,
            onClick = onClick,
        )
}

/** 列表行 / 单元格的 Alma 触控反馈：不缩放，仅安静降明（对应 Alma `pressableRow`）。 */
fun Modifier.almaPressableRow(
    enabled: Boolean = true,
    onClick: () -> Unit,
): Modifier = almaPressable(enabled = enabled, scale = 1f, dim = 0.72f, onClick = onClick)
