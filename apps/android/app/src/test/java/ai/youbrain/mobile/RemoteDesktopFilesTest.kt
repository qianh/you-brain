package ai.youbrain.mobile

import ai.youbrain.mobile.ui.validSharedName
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteDesktopFilesTest {
    @Test
    fun sharedPathsUseVisibleSingleSegments() {
        for (value in listOf("", ".", "..", ".hidden", "../bad", "folder/name", "folder\\name", "name:ext", " bad", "a\nb", "a".repeat(201))) {
            assertFalse(value, validSharedName(value))
        }
        assertTrue(validSharedName("图表 2026-12.xlsx"))
        assertTrue(validSharedName("a".repeat(200)))
    }
}
