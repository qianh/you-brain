package ai.youbrain.mobile

import ai.youbrain.mobile.data.MobilePushItem
import ai.youbrain.mobile.ui.InboxFilter
import ai.youbrain.mobile.ui.InboxLogic
import org.junit.Assert.assertEquals
import org.junit.Test

class InboxLogicTest {
    private val now = 1_800_000_000_000L

    private fun push(
        seq: Long,
        kind: String,
        status: String?,
        threadId: String? = null,
        deviceId: String = "mac",
        ageMs: Long = 60_000L,
    ) = MobilePushItem(
        seq = seq,
        ts = now - ageMs,
        deviceId = deviceId,
        deviceName = "Mac",
        kind = kind,
        status = status,
        title = "标题 $seq",
        body = "",
        threadId = threadId,
    )

    @Test
    fun almaRequestsAreIndependentAndResolvedOnesDisappear() {
        val first = push(1, "notice", "waiting").copy(link = "ubrain://alma/" + "a".repeat(64) + "?to=phone-001")
        val other = first.copy(seq = 2, link = "ubrain://alma/" + "b".repeat(64) + "?to=phone-001")
        assertEquals(true, first.forDevice("phone-001"))
        assertEquals(false, first.forDevice("phone-002"))
        val closed = first.copy(seq = 3, status = "done")
        val sections = InboxLogic.buildSections(listOf(closed, other, first), now, InboxFilter.ALL)
        assertEquals(listOf(other), sections.need)
        assertEquals(emptyList<MobilePushItem>(), sections.recent)
        assertEquals(null, first.copy(kind = "t3").almaKey)
        assertEquals(null, first.copy(link = "ubrain://alma/invalid").almaKey)
    }

    @Test
    fun waitingItemsGoToNeedAndNewestFirst() {
        val pushes = listOf(
            push(1, "t3", "done", threadId = "a"),
            push(2, "dispatch", "waiting", threadId = "task:3"),
            push(3, "t3", "waiting", threadId = "b"),
        )
        val s = InboxLogic.buildSections(pushes, now, InboxFilter.ALL)
        assertEquals(listOf(3L, 2L), s.need.map { it.seq })
        assertEquals(listOf(1L), s.recent.map { it.seq })
    }

    @Test
    fun laterPushOfSameConversationClearsWaiting() {
        val pushes = listOf(
            push(1, "dispatch", "waiting", threadId = "task:3"),
            push(2, "dispatch", "done", threadId = "task:3"),
        )
        val s = InboxLogic.buildSections(pushes, now, InboxFilter.ALL)
        assertEquals(emptyList<Long>(), s.need.map { it.seq })
        assertEquals(listOf(2L, 1L), s.recent.map { it.seq })
    }

    @Test
    fun retiredNotificationsNeverReachTheInboxOrNeedCount() {
        val old = push(1, "tty7", "waiting", threadId = "pane:3")
        val notice = push(2, "notice", "done")
        val sections = InboxLogic.buildSections(listOf(old, notice), now, InboxFilter.ALL)
        assertEquals(false, old.supported)
        assertEquals(emptyList<Long>(), sections.need.map { it.seq })
        assertEquals(listOf(2L), sections.recent.map { it.seq })
    }

    @Test
    fun staleWaitingIsNotNeed() {
        val pushes = listOf(push(1, "t3", "waiting", threadId = "a", ageMs = InboxLogic.NEED_MAX_AGE_MS + 1))
        val s = InboxLogic.buildSections(pushes, now, InboxFilter.ALL)
        assertEquals(0, s.need.size)
        assertEquals(1, s.recent.size)
    }

    @Test
    fun needFilterHidesRecentAndKindFilterAppliesToBoth() {
        val pushes = listOf(
            push(1, "reminder", null),
            push(2, "dispatch", "waiting", threadId = "task:1"),
            push(3, "t3", "waiting", threadId = "x"),
            push(4, "t3", "done", threadId = "y"),
        )
        val need = InboxLogic.buildSections(pushes, now, InboxFilter.NEED)
        assertEquals(listOf(3L, 2L), need.need.map { it.seq })
        assertEquals(0, need.recent.size)

        val t3 = InboxLogic.buildSections(pushes, now, InboxFilter.T3)
        assertEquals(listOf(3L), t3.need.map { it.seq })
        assertEquals(listOf(4L), t3.recent.map { it.seq })
    }

    @Test
    fun relativeTimeFormatting() {
        assertEquals("刚刚", InboxLogic.relativeTime(now - 5_000, now, "x"))
        assertEquals("2 分钟前", InboxLogic.relativeTime(now - 120_000, now, "x"))
        assertEquals("3 小时前", InboxLogic.relativeTime(now - 3 * 3_600_000L, now, "x"))
        assertEquals("x", InboxLogic.relativeTime(now - 30 * 3_600_000L, now, "x"))
    }
}
