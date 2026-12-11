package ai.youbrain.mobile.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

/** 主题选择：跟随系统 / 浅色 / 深色 / 多巴胺，与电脑端 U-Brain 同一套。 */
enum class ThemeMode(val id: String, val label: String) {
    SYSTEM("system", "跟随系统"),
    LIGHT("light", "浅色"),
    DARK("dark", "深色"),
    DOPAMINE("dopamine", "多巴胺");

    companion object {
        fun fromId(id: String?): ThemeMode = entries.firstOrNull { it.id == id } ?: SYSTEM
    }
}

/**
 * 全局颜色 token。保留原来 iOS 风格的字段名（blue / groupedBg / label …），让现有组件不改代码就整体换色；
 * 新增的 accent / warn / success 等字段对应设计稿里的同名 CSS 变量，新组件直接用它们。
 */
@Immutable
data class IosColors(
    val isDark: Boolean,
    val groupedBg: Color,
    val cardBg: Color,
    val elevatedBg: Color,
    val chromeBg: Color,
    val tertiaryFill: Color,
    val quaternaryFill: Color,
    val blue: Color,
    val green: Color,
    val red: Color,
    val orange: Color,
    val indigo: Color,
    val teal: Color,
    val label: Color,
    val secondaryLabel: Color,
    val tertiaryLabel: Color,
    val separator: Color,
    val sentBubble: Color,
    val receivedBubble: Color,
    val receivedBubbleBorder: Color,
    // ── 设计稿 token ──
    val text2: Color,
    val s2: Color,
    val s3: Color,
    /** 半透明描边（设计稿 --border），只用于新组件；旧代码里的 separator.copy(alpha) 仍用不透明的 separator。 */
    val border: Color,
    val accent: Color,
    val accentSoft: Color,
    val accentText: Color,
    val warn: Color,
    val warnSoft: Color,
    val warnBorder: Color,
    val warnText: Color,
    val success: Color,
    val successSoft: Color,
    val successText: Color,
    val dangerSoft: Color,
    val dangerText: Color,
    val scrim: Color,
    val shadow: Color,
    /** 折叠屏展开时左侧导航栏底色（设计稿 Fold 的 --chrome）。 */
    val railBg: Color,
)

private val LightIosColors = IosColors(
    isDark = false,
    groupedBg = Color(0xFFF2F2F5),
    cardBg = Color(0xFFFFFFFF),
    elevatedBg = Color(0xFFFFFFFF),
    chromeBg = Color(0xF5F9F9FB),
    tertiaryFill = Color(0xFFEBEBEF),
    quaternaryFill = Color(0xFFF2F2F5),
    blue = Color(0xFF5046E5),
    green = Color(0xFF16A34A),
    red = Color(0xFFDC2626),
    orange = Color(0xFFD97706),
    indigo = Color(0xFF6366F1),
    teal = Color(0xFF0891B2),
    label = Color(0xFF17171B),
    secondaryLabel = Color(0xFF6B6B75),
    tertiaryLabel = Color(0xFFA3A3AD),
    separator = Color(0xFFDCDCE2),
    sentBubble = Color(0xFF5046E5),
    receivedBubble = Color(0xFFFFFFFF),
    receivedBubbleBorder = Color(0xFFE2E2E7),
    text2 = Color(0xFF4F4F5A),
    s2 = Color(0xFFEBEBEF),
    s3 = Color(0xFFE2E2E7),
    border = Color(0x12000000),
    accent = Color(0xFF5046E5),
    accentSoft = Color(0x1A5046E5),
    accentText = Color(0xFF4338CA),
    warn = Color(0xFFD97706),
    warnSoft = Color(0x1FD97706),
    warnBorder = Color(0x59D97706),
    warnText = Color(0xFF92400E),
    success = Color(0xFF16A34A),
    successSoft = Color(0x1F16A34A),
    successText = Color(0xFF15803D),
    dangerSoft = Color(0x1ADC2626),
    dangerText = Color(0xFFB91C1C),
    scrim = Color(0x5C14141C),
    shadow = Color(0x2E141428),
    railBg = Color(0xFFEBEBEF),
)

private val DarkIosColors = IosColors(
    isDark = true,
    groupedBg = Color(0xFF0F0F12),
    cardBg = Color(0xFF1C1C21),
    elevatedBg = Color(0xFF26262C),
    chromeBg = Color(0xF516161A),
    tertiaryFill = Color(0xFF26262C),
    quaternaryFill = Color(0xFF26262C),
    blue = Color(0xFF7C74F2),
    green = Color(0xFF4ADE80),
    red = Color(0xFFF87171),
    orange = Color(0xFFF59E0B),
    indigo = Color(0xFF818CF8),
    teal = Color(0xFF06B6D4),
    label = Color(0xFFECECF0),
    secondaryLabel = Color(0xFF8C8C96),
    tertiaryLabel = Color(0xFF5C5C66),
    separator = Color(0xFF34343C),
    sentBubble = Color(0xFF7C74F2),
    receivedBubble = Color(0xFF1C1C21),
    receivedBubbleBorder = Color(0xFF303037),
    text2 = Color(0xFFB0B0BA),
    s2 = Color(0xFF26262C),
    s3 = Color(0xFF303037),
    border = Color(0x14FFFFFF),
    accent = Color(0xFF7C74F2),
    accentSoft = Color(0x298B84F5),
    accentText = Color(0xFFAAA5FA),
    warn = Color(0xFFF59E0B),
    warnSoft = Color(0x24FBBF24),
    warnBorder = Color(0x59FBBF24),
    warnText = Color(0xFFFBBF24),
    success = Color(0xFF4ADE80),
    successSoft = Color(0x244ADE80),
    successText = Color(0xFF4ADE80),
    dangerSoft = Color(0x24F87171),
    dangerText = Color(0xFFF87171),
    scrim = Color(0x8C000000),
    shadow = Color(0x80000000),
    railBg = Color(0xFF111114),
)

private val DopamineIosColors = IosColors(
    isDark = false,
    groupedBg = Color(0xFFFCEFE4),
    cardBg = Color(0xFFFFFAF6),
    elevatedBg = Color(0xFFFFFAF6),
    chromeBg = Color(0xF5FDF1E8),
    tertiaryFill = Color(0xFFFBE7EC),
    quaternaryFill = Color(0xFFFBE7EC),
    blue = Color(0xFFCC2F69),
    green = Color(0xFF1FB57A),
    red = Color(0xFFD93A48),
    orange = Color(0xFFE0820C),
    indigo = Color(0xFFA855F7),
    teal = Color(0xFF0EA5A4),
    label = Color(0xFF2B1A33),
    secondaryLabel = Color(0xFF76627E),
    tertiaryLabel = Color(0xFFB8A3B8),
    separator = Color(0xFFECD3D9),
    sentBubble = Color(0xFFCC2F69),
    receivedBubble = Color(0xFFFFFAF6),
    receivedBubbleBorder = Color(0xFFF4D8E1),
    text2 = Color(0xFF5F4A68),
    s2 = Color(0xFFFBE7EC),
    s3 = Color(0xFFF4D8E1),
    border = Color(0x1C6E2850),
    accent = Color(0xFFCC2F69),
    accentSoft = Color(0x1ACC2F69),
    accentText = Color(0xFFA8215A),
    warn = Color(0xFFE0820C),
    warnSoft = Color(0x29FF9A1F),
    warnBorder = Color(0x66E0820C),
    warnText = Color(0xFF8A4A00),
    success = Color(0xFF1FB57A),
    successSoft = Color(0x241FB57A),
    successText = Color(0xFF0B7550),
    dangerSoft = Color(0x1FF0505A),
    dangerText = Color(0xFFB8262F),
    scrim = Color(0x5C2B1A33),
    shadow = Color(0x336E2850),
    railBg = Color(0xFFF8E2D6),
)

val LocalIosColors = staticCompositionLocalOf { LightIosColors }

object IosTheme {
    val colors: IosColors
        @Composable
        get() = LocalIosColors.current
}

private fun schemeOf(t: IosColors) = if (t.isDark) {
    darkColorScheme(
        primary = t.accent,
        onPrimary = Color.White,
        primaryContainer = t.accentSoft,
        onPrimaryContainer = t.accentText,
        secondary = t.success,
        onSecondary = Color.Black,
        secondaryContainer = t.successSoft,
        onSecondaryContainer = t.successText,
        background = t.groupedBg,
        onBackground = t.label,
        surface = t.cardBg,
        onSurface = t.label,
        surfaceVariant = t.s2,
        onSurfaceVariant = t.secondaryLabel,
        surfaceContainer = t.cardBg,
        outline = t.separator,
        error = t.red,
        errorContainer = t.dangerSoft,
        onErrorContainer = t.dangerText,
    )
} else {
    lightColorScheme(
        primary = t.accent,
        onPrimary = Color.White,
        primaryContainer = t.accentSoft,
        onPrimaryContainer = t.accentText,
        secondary = t.success,
        onSecondary = Color.White,
        secondaryContainer = t.successSoft,
        onSecondaryContainer = t.successText,
        background = t.groupedBg,
        onBackground = t.label,
        surface = t.cardBg,
        onSurface = t.label,
        surfaceVariant = t.s2,
        onSurfaceVariant = t.secondaryLabel,
        surfaceContainer = t.cardBg,
        outline = t.separator,
        error = t.red,
        errorContainer = t.dangerSoft,
        onErrorContainer = t.dangerText,
    )
}

private val IosTypography = Typography(
    headlineLarge = TextStyle(fontSize = 30.sp, lineHeight = 36.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.4).sp),
    headlineMedium = TextStyle(fontSize = 24.sp, lineHeight = 30.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.3).sp),
    titleLarge = TextStyle(fontSize = 20.sp, lineHeight = 25.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-0.2).sp),
    titleMedium = TextStyle(fontSize = 17.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-0.2).sp),
    titleSmall = TextStyle(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-0.1).sp),
    bodyLarge = TextStyle(fontSize = 16.sp, lineHeight = 22.sp, fontWeight = FontWeight.Normal),
    bodyMedium = TextStyle(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.Normal),
    bodySmall = TextStyle(fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.Normal),
    labelLarge = TextStyle(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium),
    labelMedium = TextStyle(fontSize = 13.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium),
    labelSmall = TextStyle(fontSize = 11.sp, lineHeight = 13.sp, fontWeight = FontWeight.Medium),
)

/** 按主题选择与系统深色模式算出实际用的配色。 */
fun resolveThemeColors(mode: ThemeMode, systemDark: Boolean): IosColors = when (mode) {
    ThemeMode.SYSTEM -> if (systemDark) DarkIosColors else LightIosColors
    ThemeMode.LIGHT -> LightIosColors
    ThemeMode.DARK -> DarkIosColors
    ThemeMode.DOPAMINE -> DopamineIosColors
}

@Composable
fun UBrainTheme(
    themeMode: ThemeMode = ThemeMode.SYSTEM,
    systemDark: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    val iosColors = resolveThemeColors(themeMode, systemDark)
    CompositionLocalProvider(LocalIosColors provides iosColors) {
        MaterialTheme(
            colorScheme = schemeOf(iosColors),
            typography = IosTypography,
            content = content,
        )
    }
}
