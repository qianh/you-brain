package ai.youbrain.mobile.ui.components

import ai.youbrain.mobile.R
import ai.youbrain.mobile.net.AppTab
import ai.youbrain.mobile.ui.theme.IosTheme
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.abs
import kotlinx.coroutines.delay

/** 顶部卡片和导航共用的波纹。路径只在尺寸或主题变化时重算。 */
@Composable
internal fun Modifier.tideBackground(waves: Boolean = true, rail: Boolean = false): Modifier {
    val c = IosTheme.colors
    return drawWithCache {
        val gradient = Brush.linearGradient(listOf(c.railStart, c.chromeBg, c.railEnd))
        val scale = (size.width / 320f).coerceAtLeast(if (rail) 0.8f else 0f)
        val base = size.height - if (rail) 260.dp.toPx() else 150f * scale
        val wave = Brush.horizontalGradient(
            if (rail) listOf(c.railWave, c.railWave)
            else listOf(Color.Transparent, c.railWave.copy(alpha = c.railWave.alpha * 0.18f), c.railWave),
        )
        val tide = Path().apply {
            if (waves) repeat(19) { line ->
                moveTo(-8f * scale, base + (39f + line * 5f) * scale)
                cubicTo(
                    105f * scale, base + (191f + line * 4f) * scale,
                    162f * scale, base + (-63f + line * 9f) * scale,
                    335f * scale, base + (75f + line * 5f) * scale,
                )
            }
        }
        val stroke = Stroke(width = 0.7.dp.toPx())
        onDrawBehind {
            drawRect(gradient)
            if (waves) drawPath(tide, wave, style = stroke)
        }
    }
}

/** 前后缘以不同弹性跟随目标，切换或快速折返时仍只有一块底板。 */
@Composable
internal fun SlidingPlate(
    index: Int,
    count: Int,
    color: Color,
    vertical: Boolean = false,
    compact: Boolean = false,
) {
    if (index !in 0 until count) return
    val front = animateFloatAsState(index.toFloat(), AlmaMotion.press(), label = "leadingEdge")
    val back = animateFloatAsState(index.toFloat(), AlmaMotion.snappy(), label = "trailingEdge")
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val shape = RoundedCornerShape(if (compact) 10.dp else 15.dp)
    val c = IosTheme.colors
    Box(
        modifier = (if (vertical) Modifier.fillMaxWidth().fillMaxHeight(1f / count)
        else Modifier.fillMaxHeight().fillMaxWidth(1f / count))
            .graphicsLayer {
                val position = (front.value + back.value) * 0.5f
                val stretch = 1f + abs(front.value - back.value).coerceAtMost(0.43f)
                if (vertical) {
                    translationY = position * size.height
                    scaleY = stretch
                } else {
                    translationX = position * size.width * (if (rtl) -1f else 1f)
                    scaleX = stretch
                }
            }
            .padding(if (compact) 0.dp else 2.dp)
            .background(color, shape)
            .border(almaHairlineWidth, c.label.copy(alpha = 0.06f), shape),
    )
}

@Composable
internal fun WorkspaceLayout(
    currentTab: AppTab,
    items: List<MainNavItem>,
    keyboardVisible: Boolean,
    onSelectTab: (AppTab) -> Unit,
    content: @Composable () -> Unit,
) {
    val c = IosTheme.colors
    BoxWithConstraints(Modifier.fillMaxSize().background(c.groupedBg)) {
        WorkspaceBackdrop()
        val side = useWorkspaceRail(maxWidth.value.toInt(), maxHeight.value.toInt())
        var immersive by rememberSaveable { mutableStateOf(false) }
        val full = side && immersive
        LaunchedEffect(side) { if (!side) immersive = false }
        FullscreenEffect(full) { immersive = false }
        var pinned by rememberSaveable { mutableStateOf<Boolean?>(null) }
        val density = androidx.compose.ui.platform.LocalDensity.current
        val hingeLeft = LocalVerticalHinge.current?.let { with(density) { it.left.toDp().value.toInt() } }
        val canPin = allowExpandedRail(maxWidth.value.toInt(), hingeLeft)
        val expanded = canPin && (pinned ?: !c.compactRail)
        val reserved = if (expanded) 196.dp else 76.dp
        val inset by animateDpAsState(reserved, AlmaMotion.snappy(), label = "contentInset")
        Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.displayCutout.only(WindowInsetsSides.Horizontal)).padding(start = if (side && !full) inset else 0.dp)) {
            Box(Modifier.weight(1f).fillMaxWidth().imePadding().then(
                if (side && !full) Modifier.navigationBarsPadding() else Modifier
            )) { content() }
            if (!side && !keyboardVisible) {
                Box(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(topStart = 21.dp, topEnd = 21.dp)).tideBackground()
                        .navigationBarsPadding().padding(horizontal = 10.dp, vertical = 6.dp)
                        .height(60.dp).selectableGroup(),
                ) {
                    SlidingPlate(items.indexOfFirst { it.tab == currentTab }, items.size, c.railActive)
                    Row(Modifier.fillMaxSize()) {
                        items.forEach { item ->
                            WorkspaceItem(item, currentTab, Modifier.weight(1f).fillMaxHeight(), onSelectTab)
                        }
                    }
                }
            }
        }
        // 悬停只覆盖工作区。固定宽度时才重新布局正文和内嵌应用。
        if (side && !full) WorkspaceRail(currentTab, items, onSelectTab, expanded, canPin,
            maximize = { immersive = true }, toggle = { pinned = !expanded })
        if (full) {
            Box(Modifier.align(Alignment.CenterStart).size(15.dp, 56.dp)
                .clip(RoundedCornerShape(topEnd = 10.dp, bottomEnd = 10.dp))
                .background(c.chromeBg).clickable(role = Role.Button) { immersive = false },
                contentAlignment = Alignment.Center) {
                Icon(IosIcons.ChevronRight, "退出全屏", Modifier.size(13.dp), tint = c.label)
            }
        }
    }
}

@Composable
private fun WorkspaceRail(
    currentTab: AppTab,
    items: List<MainNavItem>,
    onSelectTab: (AppTab) -> Unit,
    expanded: Boolean,
    canPin: Boolean,
    maximize: () -> Unit,
    toggle: () -> Unit,
) {
    val c = IosTheme.colors
    val source = remember { MutableInteractionSource() }
    val hovered by source.collectIsHoveredAsState()
    var peek by remember { mutableStateOf(false) }
    var pointed by remember { mutableStateOf<AppTab?>(null) }
    LaunchedEffect(hovered) {
        if (hovered && !expanded) delay(120)
        peek = hovered && !expanded
    }
    val width by animateDpAsState(if (expanded || peek) 196.dp else 76.dp, AlmaMotion.snappy(), label = "railWidth")
    val reveal = ((width - 128.dp) / 68.dp).coerceIn(0f, 1f)
    Column(
        Modifier.width(width).fillMaxHeight().clipToBounds().hoverable(source)
            .tideBackground(rail = true).statusBarsPadding().navigationBarsPadding().padding(10.dp),
    ) {
        Row(
            Modifier.fillMaxWidth().height(60.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.End,
        ) {
            if (reveal > 0f) {
                Row(
                    Modifier.weight(1f).graphicsLayer { alpha = reveal },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(painterResource(R.drawable.ic_ubrain_brand), null, Modifier.size(34.dp), tint = c.accent)
                    Text("U-Brain", Modifier.padding(start = 6.dp), color = c.label,
                        fontSize = 17.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                }
            }
            if (!canPin) IconButton(onClick = maximize) {
                Icon(IosIcons.Expand, "全屏展示", tint = c.text2)
            }
            if (canPin) IconButton(modifier = Modifier.width(56.dp), onClick = {
                peek = false
                toggle()
            }) {
                Icon(if (expanded) IosIcons.ChevronLeft else IosIcons.ChevronRight,
                    contentDescription = if (expanded) "收起导航" else "展开导航", tint = c.text2,
                    modifier = Modifier.size(18.dp))
            }
        }
        if (canPin) IconButton(onClick = maximize, modifier = Modifier.align(Alignment.CenterHorizontally)) {
            Icon(IosIcons.Expand, "全屏展示", tint = c.text2)
        }
        val dock = if (c.compactRail && reveal < 1f) {
            val shape = RoundedCornerShape(17.dp)
            Modifier.background(c.label.copy(alpha = 0.055f * (1f - reveal)), shape)
                .border(almaHairlineWidth, c.label.copy(alpha = 0.13f * (1f - reveal)), shape)
        } else Modifier
        val highlighted = pointed ?: currentTab
        Box(Modifier.heightIn(max = 52.dp * items.size).fillMaxHeight().fillMaxWidth().then(dock).selectableGroup()) {
            SlidingPlate(items.indexOfFirst { it.tab == highlighted }, items.size, c.railActive, vertical = true)
            Column(Modifier.fillMaxSize()) {
                items.forEach { item ->
                    val pointer = remember(item.tab) { MutableInteractionSource() }
                    val inside by pointer.collectIsHoveredAsState()
                    var focused by remember(item.tab) { mutableStateOf(false) }
                    LaunchedEffect(inside, focused) {
                        if (inside || focused) pointed = item.tab
                        else if (pointed == item.tab) pointed = null
                    }
                    WorkspaceItem(
                        item, currentTab, Modifier.weight(1f).fillMaxWidth().hoverable(pointer)
                            .onFocusChanged { focused = it.isFocused },
                        onSelectTab, side = true, reveal = reveal, highlighted = highlighted,
                    )
                }
            }
        }
    }
}

@Composable
private fun WorkspaceItem(
    item: MainNavItem,
    currentTab: AppTab,
    modifier: Modifier,
    onSelectTab: (AppTab) -> Unit,
    side: Boolean = false,
    reveal: Float = 1f,
    highlighted: AppTab = currentTab,
) {
    val c = IosTheme.colors
    val active = item.tab == currentTab
    val labels = reveal > 0f
    val tint = when (item.tab) {
        highlighted -> c.railActiveInk
        currentTab -> c.accent
        else -> c.secondaryLabel
    }
    val target = modifier.semantics(mergeDescendants = true) {
        role = Role.Tab
        selected = active
    }.almaPressable(scale = 0.93f, dim = 0.82f) { onSelectTab(item.tab) }
    val icon = @Composable {
        Box(contentAlignment = Alignment.TopEnd) {
            Icon(item.icon, contentDescription = if (labels) null else item.label, tint = tint, modifier = Modifier.size(21.dp))
            if (!side || !labels) NavBadge(item.badgeCount, Modifier.offset(x = 11.dp, y = (-6).dp))
        }
    }
    val title = @Composable {
        Text(item.label, color = tint, fontSize = if (side) 14.sp else 11.sp,
            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
    if (side) {
        // Keep the icon at the same x coordinate for the entire width animation.
        Row(target, verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.width(56.dp), contentAlignment = Alignment.Center) { icon() }
            if (labels) {
                Row(
                    Modifier.weight(1f).padding(end = 14.dp).graphicsLayer { alpha = reveal },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.weight(1f)) { title() }
                    NavBadge(item.badgeCount)
                }
            }
        }
    } else {
        Column(target, horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(3.dp, Alignment.CenterVertically)) {
            icon()
            title()
        }
    }
}
