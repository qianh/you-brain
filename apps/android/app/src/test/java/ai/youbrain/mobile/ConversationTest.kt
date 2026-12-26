package ai.youbrain.mobile

import ai.youbrain.mobile.data.ConversationResponse
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ConversationTest {
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun readsMultiChoiceWithPendingDraftAndSafeDefaults() {
        val response = json.decodeFromString<ConversationResponse>("""
            {"ok":true,"view":{"session":"s","stamp":"a","questionId":"b","pane":1,
                "choices":[{"index":0,"checked":true,"label":"桌面","disabled":false},
                           {"index":1,"checked":false,"label":"移动端","disabled":false},
                           {"index":2,"checked":null,"label":"Submit","disabled":false}],
                "pending":{"id":"p","text":"下一条","error":"等待确认"},
                "transcript":{"turns":[{"role":"assistant","text":"已完成"}],"updatedAt":"now"}}}
        """.trimIndent())
        val view = requireNotNull(response.view)
        assertEquals(listOf(true, false, null), view.choices.map { it.checked })
        assertEquals("下一条", view.pending?.text)
        assertEquals("已完成", view.transcript?.turns?.first()?.text)
        assertEquals(false, view.canSend)
        assertEquals(false, view.canQueue)
        assertNull(json.decodeFromString<ConversationResponse>("""{"ok":false,"error":"已过期"}""").view)
    }
}
