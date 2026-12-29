package ai.youbrain.mobile

import ai.youbrain.mobile.data.CommunityPage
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
    fun communityPagesMergeByKeyAndIsolateAccounts() {
        val json = Json { ignoreUnknownKeys = true }
        val first = json.decodeFromString(CommunityPage.serializer(), """
            {"account":"a","status":"","updated":1,"next":"k","items":[{"key":"k","title":"topic","source":"V2EX",
             "url":"https://www.v2ex.com/t/1","links":[{"source":"V2EX","url":"https://evil.example/"}],
             "excerpt":"summary","heat":"3","level":"interest","at":1,"read":false,"reason":"","score":3,"saved":false,"uploaded":false}]}
        """)
        assertEquals(1, first.items.single().origins().size)
        val saved = first.changed("k", "save", false, false)
        assertTrue(saved.items.single().saved)
        assertTrue(saved.changed("k", "unsave", false, true).items.isEmpty())
        assertTrue(first.changed("k", "read", true, false).items.isEmpty())
        assertTrue(first.changed("k", "read", false, false).items.single().read)
        assertEquals(1, first.append(first).items.size)
        assertTrue(runCatching { first.append(first.copy(account = "b")) }.isFailure)
    }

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
