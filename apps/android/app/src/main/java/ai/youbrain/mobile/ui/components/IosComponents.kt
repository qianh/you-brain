package ai.youbrain.mobile.ui.components

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import ai.youbrain.mobile.data.ConnectionState
import ai.youbrain.mobile.net.AppTab
import ai.youbrain.mobile.ui.theme.IosTheme

@Composable
fun IosHairline(modifier: Modifier = Modifier, startIndent: Dp = 0.dp) {
    HorizontalDivider(
        modifier = modifier.padding(start = startIndent),
        thickness = 0.5.dp,
        color = IosTheme.colors.separator.copy(alpha = if (IosTheme.colors.isDark) 0.7f else 0.55f),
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
                color = dotColor.copy(alpha = if (c.isDark) 0.18f else 0.12f),
                modifier = Modifier
                    .align(Alignment.CenterEnd)
                    .clip(CircleShape)
                    .clickable(onClick = onReconnect),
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
                        color = dotColor,
                        maxLines = 1,
                        softWrap = false,
                    )
                }
            }
        }
        IosHairline()
    }
}

/** 主导航四个入口：收件箱（首页）、会话、TODO、主控。设置从收件箱右上角或导航栏底部进入。 */
data class MainNavItem(
    val tab: AppTab,
    val label: String,
    val icon: ImageVector,
    val badgeCount: Int = 0,
)

fun mainNavItems(inboxBadge: Int, todoBadge: Int): List<MainNavItem> = listOf(
    MainNavItem(AppTab.PUSHES, "收件箱", IosIcons.Inbox, inboxBadge),
    MainNavItem(AppTab.T3, "会话", IosIcons.TerminalWindow),
    MainNavItem(AppTab.TODOS, "TODO", IosIcons.CheckCircle, todoBadge),
    MainNavItem(AppTab.AGENT, "主控", IosIcons.Sparkles),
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
        targetValue = if (selected) c.accentText else c.text2,
        animationSpec = tween(150),
        label = "tabTint",
    )
    val interaction = remember { MutableInteractionSource() }
    Column(
        modifier = modifier
            .height(56.dp)
            .clickable(interactionSource = interaction, indication = null, onClick = onClick),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Box(contentAlignment = Alignment.TopEnd) {
            Icon(
                imageVector = icon,
                contentDescription = label,
                tint = tint,
                modifier = Modifier
                    .padding(horizontal = 10.dp, vertical = 1.dp)
                    .size(24.dp),
            )
            NavBadge(count = badgeCount, modifier = Modifier.offset(x = 2.dp, y = (-3).dp))
        }
        Spacer(modifier = Modifier.height(3.dp))
        Text(
            text = label,
            fontSize = 11.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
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

/** 折叠屏展开时的左侧导航栏（NavigationRail 风格，宽 72dp），底部是设置入口。 */
@Composable
fun UNavRail(
    currentTab: AppTab,
    items: List<MainNavItem>,
    settingsSelected: Boolean,
    onSelectTab: (AppTab) -> Unit,
    onOpenSettings: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = IosTheme.colors
    Row(modifier = modifier.fillMaxHeight()) {
        Column(
            modifier = Modifier
                .width(RAIL_WIDTH - 1.dp)
                .fillMaxHeight()
                .background(c.railBg)
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(top = 16.dp, bottom = 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items.forEach { item ->
                val selected = !settingsSelected && currentTab == item.tab
                Column(
                    modifier = Modifier
                        .width(64.dp)
                        .defaultMinSize(minHeight = 58.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .clickable { onSelectTab(item.tab) },
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
                ) {
                    Box(
                        modifier = Modifier
                            .size(width = 52.dp, height = 32.dp)
                            .clip(RoundedCornerShape(16.dp))
                            .background(if (selected) c.accentSoft else Color.Transparent),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = item.icon,
                            contentDescription = item.label,
                            tint = if (selected) c.accentText else c.text2,
                            modifier = Modifier.size(22.dp),
                        )
                        NavBadge(
                            count = item.badgeCount,
                            modifier = Modifier.align(Alignment.TopEnd).offset(x = (-2).dp, y = (-2).dp),
                        )
                    }
                    Text(
                        text = item.label,
                        fontSize = 12.sp,
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                        color = if (selected) c.accentText else c.text2,
                        maxLines = 1,
                    )
                }
            }
            Spacer(modifier = Modifier.weight(1f))
            Box(
                modifier = Modifier
                    .size(width = 52.dp, height = 44.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .background(if (settingsSelected) c.accentSoft else Color.Transparent)
                    .clickable(onClick = onOpenSettings),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = IosIcons.Gear,
                    contentDescription = "设置",
                    tint = if (settingsSelected) c.accentText else c.text2,
                    modifier = Modifier.size(22.dp),
                )
            }
        }
        Box(
            modifier = Modifier
                .width(1.dp)
                .fillMaxHeight()
                .background(c.border),
        )
    }
}

val RAIL_WIDTH: Dp = 72.dp

/** 宽度 ≥600dp（折叠屏展开、平板）时改用「导航栏 + 列表 | 详情」布局。 */
@Composable
fun isWideLayout(): Boolean = LocalConfiguration.current.screenWidthDp >= 600

/** 展开时导航栏 + 列表正好占屏幕一半，让详情从折痕处开始。 */
@Composable
fun foldListWidth(): Dp =
    (LocalConfiguration.current.screenWidthDp / 2).dp.minus(RAIL_WIDTH).coerceAtLeast(240.dp)

/** 设计稿里的大标题页头：小字状态行 + 30sp 标题 + 右侧动作。 */
@Composable
fun UPageHeader(
    title: String,
    modifier: Modifier = Modifier,
    caption: (@Composable () -> Unit)? = null,
    compact: Boolean = false,
    trailing: (@Composable () -> Unit)? = null,
) {
    val c = IosTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .padding(start = if (compact) 16.dp else 20.dp, end = if (compact) 12.dp else 16.dp, top = 12.dp, bottom = 10.dp),
        verticalAlignment = Alignment.Bottom,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(modifier = Modifier.weight(1f)) {
            caption?.invoke()
            Text(
                text = title,
                fontSize = if (compact) 26.sp else 30.sp,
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
            .background(if (filled) c.accent else c.s2)
            .clickable(enabled = enabled, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = contentDescription,
            tint = if (filled) Color.White else c.text2,
            modifier = Modifier.size(20.dp),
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
    compact: Boolean = false,
) {
    val c = IosTheme.colors
    Box(
        modifier = modifier
            .height(if (compact) 34.dp else 36.dp)
            .clip(CircleShape)
            .background(if (selected) c.label else c.cardBg)
            .then(if (selected) Modifier else Modifier.border(1.dp, c.border, CircleShape))
            .clickable(onClick = onClick)
            .padding(horizontal = if (compact) 13.dp else 14.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            fontSize = if (compact) 13.5.sp else 14.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            color = if (selected) c.cardBg else c.text2,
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

/** 白色圆角卡片，1dp 描边；highlight 时用强调色 2dp 描边（列表选中项）。 */
@Composable
fun UCard(
    modifier: Modifier = Modifier,
    highlight: Boolean = false,
    borderColor: Color? = null,
    onClick: (() -> Unit)? = null,
    contentPadding: PaddingValues = PaddingValues(14.dp),
    content: @Composable ColumnScope.() -> Unit,
) {
    val c = IosTheme.colors
    val shape = RoundedCornerShape(16.dp)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(c.cardBg)
            .border(
                width = if (highlight) 2.dp else 1.dp,
                color = when {
                    highlight -> c.accent
                    borderColor != null -> borderColor
                    else -> c.border
                },
                shape = shape,
            )
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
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

/** 底部弹层：半透明遮罩 + 顶部圆角面板 + 拖动条。 */
@Composable
fun UBottomSheet(
    title: String,
    onDismiss: () -> Unit,
    subtitle: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val c = IosTheme.colors
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(c.scrim)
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
            .defaultMinSize(minHeight = 60.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(if (selected) c.accentSoft else Color.Transparent)
            .clickable(enabled = enabled, onClick = onClick)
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
            .clickable(enabled = enabled, onClick = onClick)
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
    Row(
        modifier = modifier
            .fillMaxWidth()
            .height(34.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(c.s3)
            .padding(3.dp),
        horizontalArrangement = Arrangement.spacedBy(2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        items.forEach { (key, label) ->
            val selected = key == selectedKey
            val thumbBg = if (selected) c.cardBg else Color.Transparent
            Box(
                modifier = Modifier
                    .weight(1f)
                    .height(28.dp)
                    .then(
                        if (selected) {
                            Modifier.shadow(
                                elevation = if (c.isDark) 0.dp else 1.5.dp,
                                shape = RoundedCornerShape(9.dp),
                            )
                        } else {
                            Modifier
                        },
                    )
                    .clip(RoundedCornerShape(9.dp))
                    .background(thumbBg)
                    .clickable { onSelect(key) },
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
                .background(c.cardBg),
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
    Box(
        modifier = modifier
            .size(28.dp)
            .clip(RoundedCornerShape(7.dp))
            .background(background),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = Color.White,
            modifier = Modifier.size(16.dp),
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
    iconBg: Color = IosTheme.colors.blue,
    destructive: Boolean = false,
    showChevron: Boolean = false,
    showDivider: Boolean = true,
    onClick: (() -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
    leading: (@Composable () -> Unit)? = null,
) {
    val c = IosTheme.colors
    val rowModifier = if (onClick != null) {
        modifier.fillMaxWidth().clickable(onClick = onClick)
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
        targetValue = if (checked) c.accent else c.s3,
        animationSpec = tween(180),
        label = "switchTrack",
    )
    val thumbOffset by animateDpAsState(
        targetValue = if (checked) 20.dp else 0.dp,
        animationSpec = tween(180),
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
                .shadow(2.dp, CircleShape)
                .clip(CircleShape)
                .background(Color.White),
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
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = c.cardBg,
                tonalElevation = 0.dp,
                shadowElevation = 12.dp,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 24.dp, vertical = 16.dp)
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = {},
                    ),
            ) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .weight(1f, fill = false)
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = 18.dp, vertical = 18.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = title,
                            fontSize = 17.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = c.label,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        content()
                    }
                    IosHairline()
                    if (secondaryText != null && onSecondary != null) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(46.dp)
                                .clickable(enabled = dismissEnabled, onClick = onSecondary),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = secondaryText,
                                fontSize = 16.sp,
                                fontWeight = FontWeight.Medium,
                                color = c.blue,
                            )
                        }
                        IosHairline()
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(46.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .height(46.dp)
                                .clickable(enabled = dismissEnabled, onClick = onDismiss),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = dismissText,
                                fontSize = 16.sp,
                                fontWeight = FontWeight.Normal,
                                color = if (dismissEnabled) c.blue else c.tertiaryLabel,
                            )
                        }
                        Box(
                            modifier = Modifier
                                .width(0.5.dp)
                                .height(46.dp)
                                .background(c.separator.copy(alpha = 0.6f)),
                        )
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .height(46.dp)
                                .clickable(enabled = confirmEnabled, onClick = onConfirm),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = confirmText,
                                fontSize = 16.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = when {
                                    !confirmEnabled -> c.tertiaryLabel
                                    confirmDestructive -> c.red
                                    else -> c.blue
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}
