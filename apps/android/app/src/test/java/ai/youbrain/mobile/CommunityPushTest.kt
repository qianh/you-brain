package ai.youbrain.mobile

import ai.youbrain.mobile.data.CommunityEntry
import ai.youbrain.mobile.data.MobilePushItem
import ai.youbrain.mobile.ui.InboxFilter
import ai.youbrain.mobile.ui.InboxLogic
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CommunityPushTest {
    @Test
    fun restrictsArticleLinksToKnownSources() {
        fun allowed(url: String) = CommunityEntry("key", url, "title").safeLink()
        assertTrue(allowed("https://aihot.news/items/sample"))
        assertTrue(allowed("https://news.ycombinator.com/item?id=1"))
        assertFalse(allowed("https://example.org\\@www.v2ex.com/t/1"))
        assertFalse(allowed("https://example.org@www.v2ex.com/t/1"))
        assertFalse(allowed("http://huggingface.co/papers/1"))
    }

    @Test
    fun keepsPendingReadsPerArticleAfterRestart() {
        val raw = """{"seq":3,"ts":1,"deviceId":"vps","deviceName":"test","kind":"community",
            "title":"精选","body":"摘要","communityId":"notice","community":{"account":"test",
            "entries":[{"key":"a","url":"https://aihot.news/items/a","title":"A"},
            {"key":"b","url":"https://aihot.news/items/b","title":"B"}]}}"""
        val item = Json.decodeFromString(MobilePushItem.serializer(), raw)
        assertTrue(item.forDevice("phone"))
        val inbox = InboxLogic.buildSections(listOf(item, item.copy(seq = 4, kind = "t3")), 2L, InboxFilter.COMMUNITY)
        assertEquals(listOf(item), inbox.recent)
        val read = item.copy(communityRead = setOf("b"), readPending = setOf("b"))
        val restored = Json.decodeFromString(MobilePushItem.serializer(), Json.encodeToString(MobilePushItem.serializer(), read))
        assertEquals(setOf("b"), restored.readPending)
        assertEquals("a", restored.community!!.entries.single { it.key !in restored.communityRead }.key)
    }
}
