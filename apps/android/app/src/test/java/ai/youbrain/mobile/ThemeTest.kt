package ai.youbrain.mobile

import ai.youbrain.mobile.ui.theme.ThemeGroup
import ai.youbrain.mobile.ui.theme.ThemeMode
import ai.youbrain.mobile.ui.theme.resolveThemeColors
import ai.youbrain.mobile.ui.theme.t3ThemeScript
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ThemeTest {
    private val atelier = ThemeMode.entries.filter { it.group == ThemeGroup.DARK || it.group == ThemeGroup.LIGHT }
    private val added = listOf(ThemeMode.AURORA, ThemeMode.OBSIDIAN, ThemeMode.CELADON, ThemeMode.SANDSTONE)

    private fun contrast(a: Color, b: Color): Float {
        val (dark, light) = listOf(a.luminance(), b.luminance()).sorted()
        return (light + 0.05f) / (dark + 0.05f)
    }

    @Test
    fun galleryMatchesDesktopPresetsAndOrdering() {
        val presets = Json.parseToJsonElement(BuildConfig.ATELIER_THEMES).jsonObject
        assertEquals(presets.keys.toList(), atelier.map { it.id })
        assertEquals(ThemeMode.entries, ThemeGroup.entries.flatMap { group -> ThemeMode.entries.filter { it.group == group } })
        atelier.forEach { mode ->
            val colors = resolveThemeColors(mode, false)
            assertEquals(mode.group == ThemeGroup.DARK, colors.isDark)
            assertEquals(colors, resolveThemeColors(mode, true))
            assertEquals(colors.accentText, colors.brand)
            assertTrue("$mode link", contrast(colors.blue, colors.cardBg) >= 4.5f)
            assertTrue("$mode button", contrast(Color.White, colors.accentSolid) >= 4.5f)
        }
        assertEquals(Color(0xFFE7C486), resolveThemeColors(ThemeMode.EBONY, false).brand)
        assertEquals(Color(0xFF9E4433), resolveThemeColors(ThemeMode.PORCELAIN, true).brand)
    }

    @Test
    fun t3UsesTheSharedPaletteWithoutChangingT3Preferences() {
        for (mode in ThemeMode.entries) {
            val colors = resolveThemeColors(mode, false)
            val script = colors.t3ThemeScript()
            assertTrue(script.contains("toggle('dark', ${colors.isDark})"))
            assertTrue(script.contains("--background:#"))
            assertTrue(!script.contains("localStorage"))
        }
    }

    @Test
    fun savedIdsRoundTripAndUnknownFollowsTheSystem() {
        ThemeMode.entries.forEach { assertEquals(it, ThemeMode.fromId(it.id)) }
        assertEquals(ThemeMode.SYSTEM, ThemeMode.fromId("purple"))
        assertEquals(ThemeMode.SYSTEM, ThemeMode.fromId(null))
    }

    @Test
    fun addedThemesIgnoreTheSystemAppearance() {
        added.forEach { assertEquals(resolveThemeColors(it, true), resolveThemeColors(it, false)) }
        assertEquals(
            listOf(true, true, false, false),
            added.map { resolveThemeColors(it, false).isDark },
        )
    }

    @Test
    fun brandFollowsSystemAndContrastsWithOnboardingBackground() {
        assertEquals(Color(0xFF162E43), resolveThemeColors(ThemeMode.SYSTEM, false).brand)
        assertEquals(Color(0xFFF5F5FB), resolveThemeColors(ThemeMode.SYSTEM, true).brand)
        ThemeMode.entries.forEach { mode ->
            val colors = resolveThemeColors(mode, false)
            assertTrue("$mode brand", contrast(colors.brand, colors.groupedBg) >= 4.5f)
        }
    }

    @Test
    fun navigationAndButtonsStayReadableInBothAppearances() {
        for (dark in listOf(false, true)) {
            val c = resolveThemeColors(ThemeMode.SYSTEM, dark)
            assertEquals(dark, c.isDark)
            assertEquals(dark, c.compactRail)
            assertTrue(contrast(c.railActiveInk, c.railActive) >= 4.5f)
            assertTrue(contrast(c.onAccent, c.accentSolid) >= 4.5f)
            for (bg in listOf(c.railStart, c.chromeBg, c.railEnd)) {
                assertTrue(contrast(c.label, bg) >= 4.5f)
                assertTrue(contrast(c.secondaryLabel, bg) >= 4.5f)
            }
        }
    }

    @Test
    fun addedThemesKeepTextReadable() {
        (added + atelier).forEach { mode ->
            val c = resolveThemeColors(mode, false)
            listOf(c.label, c.text2, c.secondaryLabel, c.accentText, c.warnText, c.successText, c.dangerText).forEach {
                assertTrue("$mode $it", contrast(it, c.cardBg) >= 4.5f)
                assertTrue("$mode $it", contrast(it, c.groupedBg) >= 4.5f)
            }
            assertTrue("$mode bubble", contrast(Color.White, c.sentBubble) >= 4.5f)
        }
    }
}
