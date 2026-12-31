package ai.youbrain.mobile.ui.components

import ai.youbrain.mobile.R
import ai.youbrain.mobile.ui.theme.IosTheme
import ai.youbrain.mobile.ui.theme.LocalLandscape
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.unit.Constraints
import androidx.window.layout.WindowInfoTracker
import androidx.window.layout.FoldingFeature
import kotlin.math.roundToInt
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

internal fun useWorkspaceRail(width: Int, height: Int) = width >= 600 && height >= 360
internal fun useSplitPanes(width: Int) = width >= 580
internal fun allowExpandedRail(width: Int, hingeLeft: Int?) = width >= 840 && (hingeLeft == null || hingeLeft >= 456)

@Composable
internal fun WorkspaceBackdrop() {
    if (!LocalLandscape.current) return
    Image(painterResource(R.drawable.winter_dawn), null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
    val tint = if (IosTheme.colors.isDark) listOf(Color(0xAD211F40), Color(0x68272747), Color(0xD5191B2B), Color(0xFF171821))
        else listOf(Color(0xF9D7EAFA), Color(0xC9C9E4F5), Color(0xDAE9F2F7), Color(0xEEC6E5E1))
    Box(Modifier.fillMaxSize().background(Brush.verticalGradient(tint)))
}

@Composable
internal fun WorkspaceBrand() {
    val c = IosTheme.colors
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
        Icon(painterResource(R.drawable.ic_ubrain_brand), null, Modifier.size(24.dp), tint = c.accent)
        Text("U-Brain", fontSize = 18.sp, color = c.label, fontWeight = FontWeight.Bold, maxLines = 1)
    }
}

@Composable
internal fun FullscreenEffect(enabled: Boolean, exit: () -> Unit) {
    if (!enabled) return
    BackHandler(onBack = exit)
    val view = LocalView.current
    val window = (view.context as? android.app.Activity)?.window ?: return
    DisposableEffect(window, view) {
        val controller = WindowCompat.getInsetsController(window, view)
        val behavior = controller.systemBarsBehavior
        val bars = WindowInsetsCompat.Type.systemBars()
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(bars)
        onDispose {
            controller.show(bars)
            controller.systemBarsBehavior = behavior
        }
    }
}

@Composable
internal fun DeckHeader(current: String, settings: () -> Unit, select: (String) -> Unit) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
        Text("指挥台", fontSize = 27.sp, color = IosTheme.colors.label, fontWeight = FontWeight.Bold)
        UCircleIconButton(IosIcons.Gear, "设置", settings, size = 40.dp)
    }
    IosSegmentedControl(listOf("alma" to "Alma", "t3" to "T3 会话", "desk" to "桌面", "master" to "主控"),
        current, select, Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
}

internal val LocalVerticalHinge = staticCompositionLocalOf<android.graphics.Rect?> { null }

@Composable
internal fun FoldAwareContent(content: @Composable () -> Unit) {
    val activity = LocalView.current.context as? android.app.Activity
    val features = remember(activity) { activity?.let { WindowInfoTracker.getOrCreate(it).windowLayoutInfo(it) } }
    val info = features?.collectAsState(initial = null)?.value
    val hinge = info?.displayFeatures?.filterIsInstance<FoldingFeature>()?.firstOrNull {
        it.isSeparating && it.orientation == FoldingFeature.Orientation.VERTICAL
    }?.bounds
    CompositionLocalProvider(LocalVerticalHinge provides hinge, content = content)
}

/** Place one continuous control (sheet, action bar) clear of a separating hinge. */
@Composable
internal fun Modifier.hingeSafe(): Modifier {
    val hinge = LocalVerticalHinge.current ?: return this
    var origin by remember { mutableIntStateOf(0) }
    return onGloballyPositioned { origin = it.positionInWindow().x.roundToInt() }.layout { measurable, bounds ->
        val width = bounds.maxWidth
        val right = hinge.right - origin + 8.dp.roundToPx()
        val start = if (right > 0 && width - right >= 230.dp.roundToPx()) right else 0
        val child = measurable.measure(bounds.copy(minWidth = 0, maxWidth = width - start))
        layout(width, child.height) { child.place(start + (width - start - child.width) / 2, 0) }
    }
}

/** Measure the same two children even when the IME or a fold changes the available window. */
@Composable
internal fun AdaptivePanes(first: @Composable () -> Unit, second: @Composable () -> Unit) {
    val hinge = LocalVerticalHinge.current
    var origin by remember { mutableIntStateOf(0) }
    Layout(modifier = Modifier.fillMaxWidth().onGloballyPositioned {
        if (hinge != null) origin = it.positionInWindow().x.roundToInt()
    }, content = {
        Column { first() }
        Column { second() }
    }) { children, limits ->
        val width = limits.maxWidth
        val gap = 16.dp.roundToPx()
        val min = 156.dp.roundToPx()
        val cut = hinge?.takeIf { it.left - origin >= min && width - it.right + origin >= min }
        val wide = cut != null || useSplitPanes(width.toDp().value.toInt())
        val left = if (!wide) width else cut?.let { it.left - origin - gap / 2 } ?: ((width - gap) / 2)
        val start = if (!wide) 0 else cut?.let { it.right - origin + gap / 2 } ?: (left + gap)
        val a = children[0].measure(Constraints.fixedWidth(left).copy(maxHeight = limits.maxHeight))
        val b = children[1].measure(Constraints.fixedWidth(width - start).copy(maxHeight = limits.maxHeight))
        val top = if (wide) 0 else a.height + gap
        layout(width, maxOf(a.height, top + b.height).coerceIn(limits.minHeight, limits.maxHeight)) {
            a.place(0, 0)
            b.place(start, top)
        }
    }
}
