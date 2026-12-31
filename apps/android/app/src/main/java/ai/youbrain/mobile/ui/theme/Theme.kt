package ai.youbrain.mobile.ui.theme

import ai.youbrain.mobile.BuildConfig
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
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

enum class ThemeGroup(val label: String) {
    CLASSIC("经典"), DARK("深色"), LIGHT("浅色"), MORE("更多"),
}

private val atelier by lazy { Json.parseToJsonElement(BuildConfig.ATELIER_THEMES).jsonObject }

/** 主题选择，名称、副标题和顺序与电脑端 U-Brain 同一套。 */
enum class ThemeMode(val id: String, val label: String, val subtitle: String, val group: ThemeGroup = ThemeGroup.MORE) {
    SYSTEM("system", "跟随系统", "随昼夜自动切换", ThemeGroup.CLASSIC),
    LIGHT("light", "雾蓝", "浅色 · 雾蓝与海松绿", ThemeGroup.CLASSIC),
    DARK("dark", "深夜", "深色 · 夜蓝与淡紫", ThemeGroup.CLASSIC),
    EBONY("ebony"), JADE("jade"), ABYSS("abyss"), BORDEAUX("bordeaux"), STARDUST("stardust"), DARKROOM("darkroom"),
    PORCELAIN("porcelain"), TITANIUM("titanium"), BAMBOO("bamboo"), IRIS("iris"), GLACIER("glacier"), VERMILION("vermilion"),
    DOPAMINE("dopamine", "多巴胺", "蜜桃汽水 · 活力"),
    AURORA("aurora", "极光", "北境流光 · 通透"),
    OBSIDIAN("obsidian", "黑金", "曜石鎏金 · 尊享"),
    CELADON("celadon", "天青", "汝窑雅宋 · 书卷"),
    SANDSTONE("sandstone", "砂岩", "旷野暖石 · 温润");

    constructor(id: String, preset: JsonObject = atelier.getValue(id).jsonObject) : this(
        id,
        preset.getValue("zh").jsonPrimitive.content,
        preset.getValue("subtitle").jsonPrimitive.content,
        if (preset.getValue("dark").jsonPrimitive.boolean) ThemeGroup.DARK else ThemeGroup.LIGHT,
    )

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
    val brand: Color = accentText,
    val accentSolid: Color = accent,
    val onAccent: Color = Color.White,
    val railStart: Color = chromeBg,
    val railEnd: Color = groupedBg,
    val railActive: Color = cardBg,
    val railActiveInk: Color = label,
    val railWave: Color = accent.copy(alpha = 0.10f),
    val compactRail: Boolean = false,
)

private val LightIosColors = IosColors(
    isDark = false,
    brand = Color(0xFF162E43),
    groupedBg = Color(0xFFF1F6FA),
    cardBg = Color(0xFFFFFFFF),
    elevatedBg = Color(0xFFFFFFFF),
    chromeBg = Color(0xFFDCEAF5),
    tertiaryFill = Color(0xFFEBF2F7),
    quaternaryFill = Color(0xFFF1F6FA),
    blue = Color(0xFF165F8E),
    green = Color(0xFF5B8A74),
    red = Color(0xFFD64545),
    orange = Color(0xFFAE7D53),
    indigo = Color(0xFF786BA3),
    teal = Color(0xFF3FA796),
    label = Color(0xFF162E43),
    secondaryLabel = Color(0xFF425B70),
    tertiaryLabel = Color(0xFF536D80),
    separator = Color(0xFFDBE5ED),
    sentBubble = Color(0xFF176590),
    receivedBubble = Color(0xFFFFFFFF),
    receivedBubbleBorder = Color(0xFFDBE5ED),
    text2 = Color(0xFF425B70),
    s2 = Color(0xFFEBF2F7),
    s3 = Color(0xFFDEEBF3),
    border = Color(0xFFDBE5ED),
    accent = Color(0xFF165F8E),
    accentSoft = Color(0x17176590),
    accentText = Color(0xFF165F8E),
    warn = Color(0xFFAE7D53),
    warnSoft = Color(0x21AE7D53),
    warnBorder = Color(0x59AE7D53),
    warnText = Color(0xFF82552C),
    success = Color(0xFF5B8A74),
    successSoft = Color(0x1F5B8A74),
    successText = Color(0xFF3A6B54),
    dangerSoft = Color(0x1AD64545),
    dangerText = Color(0xFFB33232),
    scrim = Color(0x540E243C),
    shadow = Color(0x1A143750),
    accentSolid = Color(0xFF176590),
    onAccent = Color(0xFFFFFFFF),
    railStart = Color(0xFFCEE3F5),
    railEnd = Color(0xFFC6E5E1),
    railActive = Color(0xDBFFFFFF),
    railActiveInk = Color(0xFF104F7C),
    railWave = Color(0x99FFFFFF),
)

private val DarkIosColors = IosColors(
    isDark = true,
    brand = Color(0xFFF5F5FB),
    groupedBg = Color(0xFF171821),
    cardBg = Color(0xFF1E202B),
    elevatedBg = Color(0xFF1E202B),
    chromeBg = Color(0xFF222133),
    tertiaryFill = Color(0xFF282A39),
    quaternaryFill = Color(0xFF171821),
    blue = Color(0xFFC5BBFF),
    green = Color(0xFF7BA791),
    red = Color(0xFFF28B82),
    orange = Color(0xFFCBA887),
    indigo = Color(0xFF9E94C2),
    teal = Color(0xFF7BA791),
    label = Color(0xFFF5F5FB),
    secondaryLabel = Color(0xFFC4C7DA),
    tertiaryLabel = Color(0xFFA3A9C1),
    separator = Color(0xFF333645),
    sentBubble = Color(0xFF323449),
    receivedBubble = Color(0xFF1E202B),
    receivedBubbleBorder = Color(0xFF333645),
    text2 = Color(0xFFC4C7DA),
    s2 = Color(0xFF282A39),
    s3 = Color(0xFF323449),
    border = Color(0xFF333645),
    accent = Color(0xFFC5BBFF),
    accentSoft = Color(0x20C5BBFF),
    accentText = Color(0xFFC5BBFF),
    warn = Color(0xFFCBA887),
    warnSoft = Color(0x24CBA887),
    warnBorder = Color(0x59CBA887),
    warnText = Color(0xFFCBA887),
    success = Color(0xFF7BA791),
    successSoft = Color(0x247BA791),
    successText = Color(0xFF7BA791),
    dangerSoft = Color(0x24F28B82),
    dangerText = Color(0xFFF28B82),
    scrim = Color(0xA0080813),
    shadow = Color(0x72040410),
    accentSolid = Color(0xFFCFC6FF),
    onAccent = Color(0xFF211B39),
    railStart = Color(0xFF37304F),
    railEnd = Color(0xFF191B28),
    railActive = Color(0xFFD6CEFF),
    railActiveInk = Color(0xFF211B39),
    railWave = Color(0x2AD4CAFF),
    compactRail = true,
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
)

/** 极光：极夜深海蓝底 + 极光青绿。accent 同时当白字按钮底和深底上的文字，取中间亮度；更亮的青绿放在 accentText。 */
private val AuroraIosColors = IosColors(
    isDark = true,
    groupedBg = Color(0xFF0C1322),
    cardBg = Color(0xFF121C30),
    elevatedBg = Color(0xFF19263F),
    chromeBg = Color(0xF50A101D),
    tertiaryFill = Color(0xFF19263F),
    quaternaryFill = Color(0xFF19263F),
    blue = Color(0xFF0D9488),
    green = Color(0xFF34D399),
    red = Color(0xFFFB7185),
    orange = Color(0xFFFBBF24),
    indigo = Color(0xFF818CF8),
    teal = Color(0xFF38BDF8),
    label = Color(0xFFE8F2FA),
    secondaryLabel = Color(0xFF7A93AE),
    tertiaryLabel = Color(0xFF566E8A),
    separator = Color(0xFF26364F),
    sentBubble = Color(0xFF0B8075),
    receivedBubble = Color(0xFF121C30),
    receivedBubbleBorder = Color(0xFF223352),
    text2 = Color(0xFFA9BDD2),
    s2 = Color(0xFF19263F),
    s3 = Color(0xFF223352),
    border = Color(0x1C94C5FF),
    accent = Color(0xFF0D9488),
    accentSoft = Color(0x262DD4BF),
    accentText = Color(0xFF2DD4BF),
    warn = Color(0xFFFBBF24),
    warnSoft = Color(0x26FBBF24),
    warnBorder = Color(0x59FBBF24),
    warnText = Color(0xFFFBBF24),
    success = Color(0xFF34D399),
    successSoft = Color(0x2634D399),
    successText = Color(0xFF34D399),
    dangerSoft = Color(0x26FB7185),
    dangerText = Color(0xFFFB7185),
    scrim = Color(0x9E040812),
    shadow = Color(0x8F020610),
)

/** 黑金：曜石底 + 香槟鎏金，accent 的取法同极光。 */
private val ObsidianIosColors = IosColors(
    isDark = true,
    groupedBg = Color(0xFF131110),
    cardBg = Color(0xFF1B1917),
    elevatedBg = Color(0xFF25221E),
    chromeBg = Color(0xF50F0D0C),
    tertiaryFill = Color(0xFF25221E),
    quaternaryFill = Color(0xFF25221E),
    blue = Color(0xFFB07818),
    green = Color(0xFF52C98A),
    red = Color(0xFFF06C64),
    orange = Color(0xFFF59E0B),
    indigo = Color(0xFFC49BF0),
    teal = Color(0xFF4EC9B0),
    label = Color(0xFFF3EEE6),
    secondaryLabel = Color(0xFF93887B),
    tertiaryLabel = Color(0xFF6E655A),
    separator = Color(0xFF37312A),
    sentBubble = Color(0xFF9C6812),
    receivedBubble = Color(0xFF1B1917),
    receivedBubbleBorder = Color(0xFF312C27),
    text2 = Color(0xFFC2B8AB),
    s2 = Color(0xFF25221E),
    s3 = Color(0xFF312C27),
    border = Color(0x1CEBC88C),
    accent = Color(0xFFB07818),
    accentSoft = Color(0x26E8B04B),
    accentText = Color(0xFFE8B04B),
    warn = Color(0xFFF59E0B),
    warnSoft = Color(0x26F59E0B),
    warnBorder = Color(0x59F59E0B),
    warnText = Color(0xFFFBBF24),
    success = Color(0xFF52C98A),
    successSoft = Color(0x2652C98A),
    successText = Color(0xFF52C98A),
    dangerSoft = Color(0x26F06C64),
    dangerText = Color(0xFFF06C64),
    scrim = Color(0xA3060504),
    shadow = Color(0x94000000),
)

/** 天青：宣纸底 + 碧玉天青。 */
private val CeladonIosColors = IosColors(
    isDark = false,
    groupedBg = Color(0xFFECF3F0),
    cardBg = Color(0xFFF9FCFB),
    elevatedBg = Color(0xFFF9FCFB),
    chromeBg = Color(0xF5F1F7F4),
    tertiaryFill = Color(0xFFE2ECE7),
    quaternaryFill = Color(0xFFE2ECE7),
    blue = Color(0xFF0F766E),
    green = Color(0xFF15803D),
    red = Color(0xFFC93B3B),
    orange = Color(0xFFC2780E),
    indigo = Color(0xFF4C5FD5),
    teal = Color(0xFF21689C),
    label = Color(0xFF152621),
    secondaryLabel = Color(0xFF587068),
    tertiaryLabel = Color(0xFF8FA59D),
    separator = Color(0xFFCBDAD3),
    sentBubble = Color(0xFF0F766E),
    receivedBubble = Color(0xFFF9FCFB),
    receivedBubbleBorder = Color(0xFFD3E2DB),
    text2 = Color(0xFF465E57),
    s2 = Color(0xFFE2ECE7),
    s3 = Color(0xFFD3E2DB),
    border = Color(0x1C144036),
    accent = Color(0xFF0F766E),
    accentSoft = Color(0x1C0F766E),
    accentText = Color(0xFF0B5C56),
    warn = Color(0xFFC2780E),
    warnSoft = Color(0x1FC2780E),
    warnBorder = Color(0x59C2780E),
    warnText = Color(0xFF925706),
    success = Color(0xFF15803D),
    successSoft = Color(0x1F15803D),
    successText = Color(0xFF166534),
    dangerSoft = Color(0x1CC93B3B),
    dangerText = Color(0xFFA62929),
    scrim = Color(0x6112241F),
    shadow = Color(0x2412342C),
)

/** 砂岩：洞石亚麻底 + 赤陶赭石。 */
private val SandstoneIosColors = IosColors(
    isDark = false,
    groupedBg = Color(0xFFF4EDE3),
    cardBg = Color(0xFFFCF9F4),
    elevatedBg = Color(0xFFFCF9F4),
    chromeBg = Color(0xF5F8F2EA),
    tertiaryFill = Color(0xFFECE2D5),
    quaternaryFill = Color(0xFFECE2D5),
    blue = Color(0xFFAB3F1F),
    green = Color(0xFF237D4B),
    red = Color(0xFFC4342D),
    orange = Color(0xFFC4710C),
    indigo = Color(0xFF6B4FA8),
    teal = Color(0xFF1D7A6C),
    label = Color(0xFF241C16),
    secondaryLabel = Color(0xFF736356),
    tertiaryLabel = Color(0xFFA89A8C),
    separator = Color(0xFFDDD0BF),
    sentBubble = Color(0xFFAB3F1F),
    receivedBubble = Color(0xFFFCF9F4),
    receivedBubbleBorder = Color(0xFFE0D3C2),
    text2 = Color(0xFF5C4E43),
    s2 = Color(0xFFECE2D5),
    s3 = Color(0xFFE0D3C2),
    border = Color(0x1C543620),
    accent = Color(0xFFAB3F1F),
    accentSoft = Color(0x1CAB3F1F),
    accentText = Color(0xFF8C3216),
    warn = Color(0xFFC4710C),
    warnSoft = Color(0x1FC4710C),
    warnBorder = Color(0x59C4710C),
    warnText = Color(0xFF965405),
    success = Color(0xFF237D4B),
    successSoft = Color(0x1F237D4B),
    successText = Color(0xFF1B663C),
    dangerSoft = Color(0x1CC4342D),
    dangerText = Color(0xFF9E251F),
    scrim = Color(0x61241C16),
    shadow = Color(0x26422A16),
)

private val atelierColors by lazy {
    atelier.mapValues { (_, entry) ->
        val preset = entry.jsonObject
        fun color(key: String) = Color(0xff000000L or preset.getValue(key).jsonPrimitive.content.removePrefix("#").toLong(16))
        val dark = preset.getValue("dark").jsonPrimitive.boolean
        val base = if (dark) DarkIosColors else LightIosColors
        val accent = color("accent")
        val solid = color("solid")
        val surface = color("surface")
        val raised = color("surface2")
        val outline = color("surface3")
        val success = color("success")
        val danger = color("danger")
        base.copy(
            groupedBg = color("bg"), cardBg = surface, elevatedBg = raised, chromeBg = color("chrome"),
            tertiaryFill = raised, quaternaryFill = surface, separator = outline,
            label = color("text"), secondaryLabel = color("muted"), tertiaryLabel = color("muted").copy(alpha = 0.76f),
            text2 = color("secondary"), s2 = raised, s3 = outline, border = color("text").copy(alpha = 0.14f),
            blue = accent, accent = accent, accentText = accent, accentSolid = solid, onAccent = Color.White, accentSoft = accent.copy(alpha = 0.14f), brand = accent,
            sentBubble = solid, receivedBubble = surface, receivedBubbleBorder = outline,
            success = success, successText = success, successSoft = success.copy(alpha = 0.12f),
            red = danger, dangerText = danger, dangerSoft = danger.copy(alpha = 0.12f),
        )
    }
}

internal val LocalLandscape = staticCompositionLocalOf { false }
val LocalIosColors = staticCompositionLocalOf { LightIosColors }

object IosTheme {
    val colors: IosColors
        @Composable
        get() = LocalIosColors.current
}

private fun schemeOf(t: IosColors) = if (t.isDark) {
    darkColorScheme(
        primary = t.accentSolid,
        onPrimary = t.onAccent,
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
        primary = t.accentSolid,
        onPrimary = t.onAccent,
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
    headlineLarge = TextStyle(fontSize = 28.sp, lineHeight = 34.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-0.35).sp),
    headlineMedium = TextStyle(fontSize = 22.sp, lineHeight = 28.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-0.25).sp),
    titleLarge = TextStyle(fontSize = 20.sp, lineHeight = 25.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-0.35).sp),
    titleMedium = TextStyle(fontSize = 17.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-0.35).sp),
    titleSmall = TextStyle(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium, letterSpacing = (-0.2).sp),
    bodyLarge = TextStyle(fontSize = 16.sp, lineHeight = 21.sp, fontWeight = FontWeight.Normal, letterSpacing = (-0.25).sp),
    bodyMedium = TextStyle(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.Normal, letterSpacing = (-0.2).sp),
    bodySmall = TextStyle(fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.Normal, letterSpacing = (-0.1).sp),
    labelLarge = TextStyle(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium, letterSpacing = (-0.2).sp),
    labelMedium = TextStyle(fontSize = 13.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium, letterSpacing = (-0.1).sp),
    labelSmall = TextStyle(fontSize = 11.sp, lineHeight = 13.sp, fontWeight = FontWeight.Medium),
)

/** 按主题选择与系统深色模式算出实际用的配色。 */
fun resolveThemeColors(mode: ThemeMode, systemDark: Boolean): IosColors = when (mode) {
    ThemeMode.SYSTEM -> if (systemDark) DarkIosColors else LightIosColors
    ThemeMode.LIGHT -> LightIosColors
    ThemeMode.DARK -> DarkIosColors
    ThemeMode.DOPAMINE -> DopamineIosColors
    ThemeMode.AURORA -> AuroraIosColors
    ThemeMode.OBSIDIAN -> ObsidianIosColors
    ThemeMode.CELADON -> CeladonIosColors
    ThemeMode.SANDSTONE -> SandstoneIosColors
    else -> atelierColors.getValue(mode.id)
}

@Composable
fun UBrainTheme(
    themeMode: ThemeMode = ThemeMode.SYSTEM,
    reducedTransparency: Boolean = false,
    systemDark: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    val iosColors = resolveThemeColors(themeMode, systemDark)
    val scenic = !reducedTransparency && themeMode.group == ThemeGroup.CLASSIC
    CompositionLocalProvider(LocalIosColors provides iosColors, LocalLandscape provides scenic) {
        MaterialTheme(
            colorScheme = schemeOf(iosColors),
            typography = IosTypography,
            content = content,
        )
    }
}
