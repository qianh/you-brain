package ai.youbrain.mobile.ui.components

import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import ai.youbrain.mobile.data.ConnectionState
import ai.youbrain.mobile.net.AppTab
import ai.youbrain.mobile.ui.theme.IosTheme

@Composable
fun IosHairline(modifier: Modifier = Modifier, startIndent: Dp = 0.dp) {
    HorizontalDivider(
        modifier = modifier.padding(start = startIndent),
        thickness = almaHairlineWidth,
        color = IosTheme.colors.border,
    )
}

@Composable
fun IosNavigationBar(
    title: String,
    connectionState: ConnectionState,
    onReconnect: () -> Unit,
    centerContent: (@Composable () -> Unit)? = null,
) {
    val c = IosTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(c.chromeBg),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .statusBarsPadding()
                .height(44.dp)
                .padding(horizontal = 16.dp),
        ) {
            if (centerContent != null) {
                Box(modifier = Modifier.align(Alignment.Center)) {
                    centerContent()
                }
            } else {
                Text(
                    text = title,
                    fontSize = 17.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = c.label,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.align(Alignment.Center),
                )
            }

            val dotColor = when (connectionState) {
                ConnectionState.OK -> c.green
                ConnectionState.CONNECTING -> c.orange
                else -> c.red
            }
            val label = when (connectionState) {
                ConnectionState.OK -> "在线"
                ConnectionState.CONNECTING -> "连接中"
                else -> "重连"
            }
            Surface(
                shape = CircleShape,
                color = c.s2,
                modifier = Modifier
                    .align(Alignment.CenterEnd)
                    .border(almaHairlineWidth, c.border, CircleShape)
                    .clip(CircleShape)
                    .almaPressable(onClick = onReconnect),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .clip(CircleShape)
                            .background(dotColor),
                    )
                    Text(
                        text = label,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = c.text2,
                        maxLines = 1,
                        softWrap = false,
                    )
                }
            }
        }
        IosHairline()
    }
}

/** 主导航五个入口：收件箱（首页）、会话、TODO、邮箱、主控。设置从收件箱右上角或导航栏底部进入。 */
data class MainNavItem(
    val tab: AppTab,
    val label: String,
    val icon: ImageVector,
    val badgeCount: Int = 0,
)

fun mainNavItems(inboxBadge: Int, todoBadge: Int): List<MainNavItem> = listOf(
    MainNavItem(AppTab.AGENT, "自主任务", IosIcons.Sparkles),
    MainNavItem(AppTab.PUSHES, "收件箱", IosIcons.Inbox, inboxBadge),
    MainNavItem(AppTab.T3, "会话", IosIcons.TerminalWindow),
    MainNavItem(AppTab.TODOS, "TODO", IosIcons.CheckCircle, todoBadge),
    MainNavItem(AppTab.MAIL, "邮箱", IosIcons.Envelope),
)

@Composable
fun IosTabBar(
    currentTab: AppTab,
    items: List<MainNavItem>,
    onSelectTab: (AppTab) -> Unit,
) {
    val c = IosTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(c.chromeBg),
    ) {
        HorizontalDivider(thickness = 1.dp, color = c.border)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .height(56.dp)
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            items.forEach { item ->
                IosTabItem(
                    selected = currentTab == item.tab,
                    icon = item.icon,
                    label = item.label,
                    badgeCount = item.badgeCount,
                    onClick = { onSelectTab(item.tab) },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun IosTabItem(
    selected: Boolean,
    icon: ImageVector,
    label: String,
    badgeCount: Int,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = IosTheme.colors
    val tint by animateColorAsState(
        targetValue = if (selected) c.label else c.secondaryLabel,
        animationSpec = AlmaMotion.snappy(),
        label = "tabTint",
    )
    val pillBg by animateColorAsState(
        targetValue = if (selected) c.cardBg else Color.Transparent,
        animationSpec = AlmaMotion.snappy(),
        label = "tabPill",
    )
    Column(
        modifier = modifier
            .height(54.dp)
            .almaPressable(scale = 0.94f, dim = 0.8f, onClick = onClick),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Box(
            contentAlignment = Alignment.TopEnd,
            modifier = Modifier
                .clip(CircleShape)
                .background(pillBg)
                .then(if (selected) Modifier.border(almaHairlineWidth, c.border, CircleShape) else Modifier)
                .padding(horizontal = 12.dp, vertical = 3.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = label,
                tint = tint,
                modifier = Modifier.size(20.dp),
            )
            NavBadge(count = badgeCount, modifier = Modifier.offset(x = 8.dp, y = (-4).dp))
        }
        Spacer(modifier = Modifier.height(2.dp))
        Text(
            text = label,
            fontSize = 10.5.sp,
            fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
            color = tint,
            maxLines = 1,
        )
    }
}

@Composable
private fun NavBadge(count: Int, modifier: Modifier = Modifier) {
    if (count <= 0) return
    val c = IosTheme.colors
    Box(
        modifier = modifier
            .defaultMinSize(minWidth = 17.dp, minHeight = 17.dp)
            .clip(CircleShape)
            .background(c.warn)
            .padding(horizontal = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = if (count > 99) "99+" else "$count",
            color = Color.White,
            fontSize = 10.5.sp,
            fontWeight = FontWeight.Bold,
            maxLines = 1,
        )
    }
}

/** 宽度 ≥600dp（折叠屏展开、平板）：页面仍是单栏，只是 T3 里多一个「并排终端」开关。 */
@Composable
fun isWideLayout(): Boolean = LocalConfiguration.current.screenWidthDp >= 600

/** 设计稿里的大标题页头：小字状态行 + 30sp 标题 + 右侧动作。 */
@Composable
fun UPageHeader(
    title: String,
    modifier: Modifier = Modifier,
    caption: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val c = IosTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .padding(start = 20.dp, end = 16.dp, top = 12.dp, bottom = 10.dp),
        verticalAlignment = Alignment.Bottom,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(modifier = Modifier.weight(1f)) {
            caption?.invoke()
            Text(
                text = title,
                fontSize = 30.sp,
                fontWeight = FontWeight.Bold,
                color = c.label,
                letterSpacing = (-0.3).sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(top = if (caption != null) 4.dp else 0.dp),
            )
        }
        trailing?.invoke()
    }
}

/** 页头小字状态行：圆点 + 文案。 */
@Composable
fun UStatusCaption(text: String, dot: Color) {
    val c = IosTheme.colors
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Box(modifier = Modifier.size(7.dp).clip(CircleShape).background(dot))
        Text(text = text, fontSize = 12.sp, color = c.secondaryLabel, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** 圆形图标按钮（设计稿 44×44，s2 底）。 */
@Composable
fun UCircleIconButton(
    icon: ImageVector,
    contentDescription: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    size: Dp = 44.dp,
    filled: Boolean = false,
    enabled: Boolean = true,
) {
    val c = IosTheme.colors
    Box(
        modifier = modifier
            .size(size)
            .clip(CircleShape)
            .background(if (filled) c.accentSolid else c.s2)
            .then(if (filled) Modifier else Modifier.border(almaHairlineWidth, c.border, CircleShape))
            .almaPressable(enabled = enabled, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = contentDescription,
            tint = if (filled) c.onAccent else c.text2,
            modifier = Modifier.size(18.dp),
        )
    }
}

/** 筛选胶囊：选中时反色（text 底 + surface 字）。 */
@Composable
fun UFilterChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = IosTheme.colors
    Box(
        modifier = modifier
            .height(34.dp)
            .clip(CircleShape)
            .background(if (selected) c.accentSolid else c.cardBg)
            .then(if (selected) Modifier else Modifier.border(almaHairlineWidth, c.border, CircleShape))
            .almaPressable(onClick = onClick)
            .padding(horizontal = 13.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            fontSize = 13.5.sp,
            fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
            color = if (selected) c.onAccent else c.text2,
            maxLines = 1,
            softWrap = false,
        )
    }
}

/** 状态小标签（如「待回复」「运行中」）。 */
@Composable
fun UTag(text: String, bg: Color, fg: Color, modifier: Modifier = Modifier) {
    Box(
        modifier = modifier
            .clip(RoundedCornerShape(7.dp))
            .background(bg)
            .padding(horizontal = 7.dp, vertical = 2.dp),
    ) {
        Text(text = text, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, color = fg, maxLines = 1, softWrap = false)
    }
}

/** 白色圆角卡片，1dp 描边。 */
@Composable
fun UCard(
    modifier: Modifier = Modifier,
    borderColor: Color? = null,
    onClick: (() -> Unit)? = null,
    contentPadding: PaddingValues = PaddingValues(14.dp),
    content: @Composable ColumnScope.() -> Unit,
) {
    val c = IosTheme.colors
    val shape = RoundedCornerShape(12.dp)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(c.cardBg)
            .border(
                width = almaHairlineWidth,
                color = borderColor ?: c.border,
                shape = shape,
            )
            .then(if (onClick != null) Modifier.almaPressable(scale = 0.985f, dim = 0.88f, onClick = onClick) else Modifier)
            .padding(contentPadding),
        content = content,
    )
}

/** 分组小标题（「需要你 · 3」「最近」）。 */
@Composable
fun USectionLabel(text: String, color: Color = IosTheme.colors.secondaryLabel, modifier: Modifier = Modifier) {
    Text(
        text = text,
        fontSize = 13.sp,
        fontWeight = FontWeight.SemiBold,
        color = color,
        modifier = modifier.padding(start = 4.dp, end = 4.dp, top = 4.dp),
    )
}

// Compose 1.7 measures non-platform-width dialogs against the entire display,
// even if Android clips the window to the space above a foldable's taskbar.
// Keep platform measurement and let the window supply the actual constraints.
@Composable
internal fun FullWindowDialog(onDismiss: () -> Unit, content: @Composable () -> Unit) {
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = true, decorFitsSystemWindows = false),
    ) {
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        SideEffect {
            if (window != null && (window.attributes.width != MATCH_PARENT || window.attributes.height != MATCH_PARENT)) {
                window.setLayout(MATCH_PARENT, MATCH_PARENT)
            }
        }
        content()
    }
}

/** 底部弹层：半透明遮罩 + 顶部圆角面板 + 拖动条。 */
@Composable
fun UBottomSheet(
    title: String,
    onDismiss: () -> Unit,
    subtitle: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val c = IosTheme.colors
    FullWindowDialog(onDismiss) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(c.scrim)
                .statusBarsPadding()
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    onClick = onDismiss,
                ),
            contentAlignment = Alignment.BottomCenter,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .widthIn(max = 640.dp)
                    .clip(RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
                    .background(c.cardBg)
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = {},
                    )
                    .navigationBarsPadding()
                    .imePadding()
                    .padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 20.dp)
                    .heightIn(max = 640.dp)
                    .verticalScroll(rememberScrollState()),
            ) {
                Box(
                    modifier = Modifier
                        .align(Alignment.CenterHorizontally)
                        .size(width = 36.dp, height = 5.dp)
                        .clip(CircleShape)
                        .background(c.s3),
                )
                Spacer(modifier = Modifier.height(14.dp))
                Text(
                    text = title,
                    fontSize = 17.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = c.label,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
                if (!subtitle.isNullOrBlank()) {
                    Text(
                        text = subtitle,
                        fontSize = 13.sp,
                        color = c.secondaryLabel,
                        modifier = Modifier.padding(start = 4.dp, end = 4.dp, top = 4.dp),
                    )
                }
                Spacer(modifier = Modifier.height(10.dp))
                content()
            }
        }
    }
}

/** 底部弹层里的一行选项（设备选择等）：圆点 + 标题/副标题 + 右侧状态。 */
@Composable
fun USheetOption(
    title: String,
    subtitle: String?,
    selected: Boolean,
    dot: Color?,
    trailing: String? = null,
    enabled: Boolean = true,
    onClick: () -> Unit,
    extra: (@Composable () -> Unit)? = null,
) {
    val c = IosTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = 56.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(if (selected) c.s2 else Color.Transparent)
            .almaPressableRow(enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (dot != null) {
            Box(modifier = Modifier.size(10.dp).clip(CircleShape).background(dot))
        }
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = title,
                fontSize = 15.sp,
                fontWeight = FontWeight.Medium,
                color = if (enabled) c.label else c.secondaryLabel,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    fontSize = 12.5.sp,
                    color = c.secondaryLabel,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 2.dp),
                )
            }
        }
        if (!trailing.isNullOrBlank()) {
            Text(text = trailing, fontSize = 12.5.sp, color = c.secondaryLabel, maxLines = 1)
        }
        extra?.invoke()
    }
}

/** 浮动菜单项（终端/T3 的「更多」菜单）。 */
@Composable
fun UMenuItem(label: String, onClick: () -> Unit, enabled: Boolean = true, destructive: Boolean = false) {
    val c = IosTheme.colors
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = 44.dp)
            .clip(RoundedCornerShape(10.dp))
            .almaPressableRow(enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        Text(
            text = label,
            fontSize = 15.sp,
            color = when {
                !enabled -> c.tertiaryLabel
                destructive -> c.red
                else -> c.label
            },
        )
    }
}

@Composable
fun IosSegmentedControl(
    items: List<Pair<String, String>>,
    selectedKey: String,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = IosTheme.colors
    val index = items.indexOfFirst { it.first == selectedKey }
    var width by remember { mutableIntStateOf(0) }
    val density = LocalDensity.current
    val padPx = with(density) { 4.dp.roundToPx() }
    val segmentPx = ((width - padPx).coerceAtLeast(0) / items.size.coerceAtLeast(1)).toFloat()
    val segmentWidth = with(density) { segmentPx.toDp() }
    val thumbX by animateFloatAsState(
        targetValue = segmentPx * index.coerceAtLeast(0),
        animationSpec = AlmaMotion.snappy(),
        label = "segThumbX",
    )
    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(32.dp)
            .clip(CircleShape)
            .background(c.s2)
            .border(almaHairlineWidth, c.border, CircleShape)
            .onSizeChanged { width = it.width }
            .padding(2.dp),
    ) {
        if (index >= 0 && width > 0) {
            Box(
                modifier = Modifier
                    .graphicsLayer { translationX = thumbX }
                    .width(segmentWidth)
                    .fillMaxHeight()
                    .almaLift(if (c.isDark) 0.dp else 2.dp, CircleShape)
                    .clip(CircleShape)
                    .background(if (c.isDark) c.s3 else c.cardBg),
            )
        }
        Row(modifier = Modifier.fillMaxSize()) {
            items.forEachIndexed { i, (key, label) ->
                val selected = i == index
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            onClick = { onSelect(key) },
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = label,
                        fontSize = 13.sp,
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (selected) c.label else c.text2,
                        maxLines = 1,
                        softWrap = false,
                    )
                }
            }
        }
    }
}

@Composable
fun IosInsetGroup(
    header: String? = null,
    footer: String? = null,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    val c = IosTheme.colors
    Column(modifier = modifier.fillMaxWidth()) {
        if (!header.isNullOrBlank()) {
            Text(
                text = header,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium,
                color = c.secondaryLabel,
                modifier = Modifier.padding(start = 14.dp, end = 14.dp, bottom = 6.dp),
            )
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(c.cardBg)
                .border(almaHairlineWidth, c.border, RoundedCornerShape(12.dp)),
            content = content,
        )
        if (!footer.isNullOrBlank()) {
            Text(
                text = footer,
                fontSize = 12.sp,
                lineHeight = 16.sp,
                color = c.secondaryLabel,
                modifier = Modifier.padding(start = 14.dp, end = 14.dp, top = 6.dp),
            )
        }
    }
}

@Composable
fun IosIconBadge(
    icon: ImageVector,
    background: Color,
    modifier: Modifier = Modifier,
) {
    val c = IosTheme.colors
    val neutral = background == c.accentSolid
    val fill = if (neutral) c.s2 else background.copy(alpha = if (c.isDark) 0.2f else 0.12f)
    val tint = if (neutral) c.text2 else background
    Box(
        modifier = modifier
            .size(28.dp)
            .clip(RoundedCornerShape(7.dp))
            .background(fill)
            .border(almaHairlineWidth, if (neutral) c.border else background.copy(alpha = 0.24f), RoundedCornerShape(7.dp)),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = tint,
            modifier = Modifier.size(15.dp),
        )
    }
}

@Composable
fun IosRow(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    value: String? = null,
    icon: ImageVector? = null,
    iconBg: Color = IosTheme.colors.accentSolid,
    destructive: Boolean = false,
    showChevron: Boolean = false,
    showDivider: Boolean = true,
    onClick: (() -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
    leading: (@Composable () -> Unit)? = null,
) {
    val c = IosTheme.colors
    val rowModifier = if (onClick != null) {
        modifier.fillMaxWidth().almaPressableRow(onClick = onClick)
    } else {
        modifier.fillMaxWidth()
    }
    Column(modifier = rowModifier) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .defaultMinSize(minHeight = 46.dp)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (leading != null) {
                leading()
            } else if (icon != null) {
                IosIconBadge(icon = icon, background = iconBg)
            }
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = title,
                    fontSize = 15.5.sp,
                    fontWeight = FontWeight.Normal,
                    color = if (destructive) c.red else c.label,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (!subtitle.isNullOrBlank()) {
                    Text(
                        text = subtitle,
                        fontSize = 12.5.sp,
                        lineHeight = 16.sp,
                        color = c.secondaryLabel,
                    )
                }
            }
            if (!value.isNullOrBlank()) {
                Text(
                    text = value,
                    fontSize = 14.sp,
                    color = c.secondaryLabel,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            trailing?.invoke()
            if (showChevron) {
                Icon(
                    imageVector = IosIcons.ChevronRight,
                    contentDescription = null,
                    tint = c.tertiaryLabel,
                    modifier = Modifier.size(16.dp),
                )
            }
        }
        if (showDivider) {
            IosHairline(startIndent = if (icon != null) 54.dp else 14.dp)
        }
    }
}

@Composable
fun IosSwitch(
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = IosTheme.colors
    val trackColor by animateColorAsState(
        targetValue = if (checked) c.accentSolid else c.s3,
        animationSpec = AlmaMotion.snappy(),
        label = "switchTrack",
    )
    val thumbOffset by animateDpAsState(
        targetValue = if (checked) 20.dp else 0.dp,
        animationSpec = AlmaMotion.snappy(),
        label = "switchThumb",
    )
    Box(
        modifier = modifier
            .size(width = 51.dp, height = 31.dp)
            .clip(CircleShape)
            .background(trackColor)
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
            ) { onCheckedChange(!checked) }
            .padding(2.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        Box(
            modifier = Modifier
                .offset(x = thumbOffset)
                .size(27.dp)
                .clip(CircleShape)
                .background(if (checked) c.onAccent else if (c.isDark) c.label else Color.White),
        )
    }
}

@Composable
fun IosTextField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
    singleLine: Boolean = true,
    maxLines: Int = if (singleLine) 1 else 5,
    enabled: Boolean = true,
    visualTransformation: VisualTransformation = VisualTransformation.None,
    contentPadding: PaddingValues = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
    showClear: Boolean = false,
) {
    val c = IosTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(c.groupedBg)
            .border(1.dp, c.border, RoundedCornerShape(10.dp))
            .padding(contentPadding),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(modifier = Modifier.weight(1f)) {
            if (value.isEmpty()) {
                Text(
                    text = placeholder,
                    fontSize = 15.sp,
                    color = c.secondaryLabel,
                    maxLines = if (singleLine) 1 else 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                enabled = enabled,
                singleLine = singleLine,
                maxLines = maxLines,
                visualTransformation = visualTransformation,
                textStyle = TextStyle(
                    fontSize = 15.sp,
                    color = if (enabled) c.label else c.secondaryLabel,
                ),
                cursorBrush = SolidColor(c.blue),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        if (showClear && value.isNotEmpty() && enabled) {
            Spacer(modifier = Modifier.width(6.dp))
            Box(
                modifier = Modifier
                    .size(18.dp)
                    .clip(CircleShape)
                    .background(c.secondaryLabel.copy(alpha = 0.35f))
                    .clickable { onValueChange("") },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = IosIcons.Close,
                    contentDescription = "清除",
                    tint = Color.White,
                    modifier = Modifier.size(11.dp),
                )
            }
        }
    }
}

@Composable
fun IosModalSheet(
    title: String,
    onDismiss: () -> Unit,
    confirmText: String,
    onConfirm: () -> Unit,
    confirmEnabled: Boolean = true,
    confirmDestructive: Boolean = false,
    secondaryText: String? = null,
    onSecondary: (() -> Unit)? = null,
    dismissText: String = "取消",
    dismissEnabled: Boolean = true,
    content: @Composable ColumnScope.() -> Unit,
) {
    val c = IosTheme.colors
    Dialog(
        onDismissRequest = { if (dismissEnabled) onDismiss() },
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
        ),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding()
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    enabled = dismissEnabled,
                    onClick = onDismiss,
                ),
            contentAlignment = Alignment.Center,
        ) {
            val dialogShape = RoundedCornerShape(22.dp)
            Surface(
                shape = dialogShape,
                color = c.elevatedBg,
                tonalElevation = 0.dp,
                shadowElevation = if (c.isDark) 16.dp else 0.dp,
                modifier = Modifier
                    .fillMaxWidth()
                    .widthIn(max = 360.dp)
                    .padding(horizontal = 24.dp, vertical = 16.dp)
                    .border(almaHairlineWidth, c.border, dialogShape)
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = {},
                    ),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 18.dp, end = 18.dp, top = 20.dp, bottom = 16.dp),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .weight(1f, fill = false)
                            .verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = title,
                            fontSize = 17.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = c.label,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        content()
                    }
                    Spacer(modifier = Modifier.height(16.dp))
                    if (secondaryText != null && onSecondary != null) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(42.dp)
                                .clip(CircleShape)
                                .background(c.s2)
                                .border(almaHairlineWidth, c.border, CircleShape)
                                .almaPressable(enabled = dismissEnabled, onClick = onSecondary),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = secondaryText,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.Medium,
                                color = c.label,
                            )
                        }
                        Spacer(modifier = Modifier.height(8.dp))
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .height(42.dp)
                                .clip(CircleShape)
                                .background(c.s2)
                                .border(almaHairlineWidth, c.border, CircleShape)
                                .almaPressable(enabled = dismissEnabled, onClick = onDismiss),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = dismissText,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.Medium,
                                color = if (dismissEnabled) c.label else c.tertiaryLabel,
                            )
                        }
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .height(42.dp)
                                .clip(CircleShape)
                                .background(
                                    when {
                                        !confirmEnabled -> c.s2
                                        confirmDestructive -> c.dangerSoft
                                        else -> c.accentSolid
                                    },
                                )
                                .almaPressable(enabled = confirmEnabled, onClick = onConfirm),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = confirmText,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = when {
                                    !confirmEnabled -> c.tertiaryLabel
                                    confirmDestructive -> c.dangerText
                                    else -> c.onAccent
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}
