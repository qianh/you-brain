package ai.youbrain.mobile

import ai.youbrain.mobile.ui.theme.ThemeMode
import ai.youbrain.mobile.ui.theme.resolveThemeColors
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ThemeTest {
    private val added = listOf(ThemeMode.AURORA, ThemeMode.OBSIDIAN, ThemeMode.CELADON, ThemeMode.SANDSTONE)

    private fun contrast(a: Color, b: Color): Float {
        val (dark, light) = listOf(a.luminance(), b.luminance()).sorted()
        return (light + 0.05f) / (dark + 0.05f)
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
        assertEquals(Color(0xFF101011), resolveThemeColors(ThemeMode.SYSTEM, false).brand)
        assertEquals(Color.White, resolveThemeColors(ThemeMode.SYSTEM, true).brand)
        ThemeMode.entries.forEach { mode ->
            val colors = resolveThemeColors(mode, false)
            assertTrue("$mode brand", contrast(colors.brand, colors.groupedBg) >= 4.5f)
        }
    }

    @Test
    fun addedThemesKeepTextReadable() {
        added.forEach { mode ->
            val c = resolveThemeColors(mode, false)
            listOf(c.label, c.text2, c.secondaryLabel, c.accentText, c.warnText, c.successText, c.dangerText).forEach {
                assertTrue("$mode $it", contrast(it, c.cardBg) >= 4.5f)
                assertTrue("$mode $it", contrast(it, c.groupedBg) >= 4.5f)
            }
            assertTrue("$mode bubble", contrast(Color.White, c.sentBubble) >= 4.5f)
        }
    }
}
