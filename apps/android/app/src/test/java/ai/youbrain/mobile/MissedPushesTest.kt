package ai.youbrain.mobile

import ai.youbrain.mobile.data.MobilePushItem
import ai.youbrain.mobile.net.MISSED_PUSH_ALERT_MAX
import ai.youbrain.mobile.net.MISSED_PUSH_ALERT_WINDOW_MS
import ai.youbrain.mobile.net.planMissedPushes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MissedPushesTest {
    private val now = 1_800_000_000_000L

    private fun push(seq: Long, ageMs: Long = 60_000L, link: String? = null) = MobilePushItem(
        seq = seq, ts = now - ageMs, deviceId = "vps", deviceName = "VPS", kind = "notice", title = "📧 张三", body = "要回复", link = link,
    )

    @Test
    fun almaResolvedWhileOfflineStaysSilent() {
        val ask = push(11, link = "ubrain://alma/" + "a".repeat(64) + "?to=phone-001").copy(status = "waiting")
        val closed = ask.copy(seq = 12, status = "done")
        val other = ask.copy(seq = 13, deviceId = "other")
        val plan = planMissedPushes(listOf(ask, other, closed), 10, now)
        assertEquals(setOf(13L), plan.alert)
        assertEquals(plan.alert, plan.unread)
    }

    @Test
    fun recentMissedPushesAreAlertedLikeLiveOnes() {
        val plan = planMissedPushes(listOf(push(11), push(12)), sinceSeq = 10, nowMs = now)
        assertEquals(setOf(11L, 12L), plan.unread)
        assertEquals(setOf(11L, 12L), plan.alert)
    }

    @Test
    fun firstSyncAfterInstallIsHistoryAndStaysQuiet() {
        val plan = planMissedPushes(listOf(push(1), push(2)), sinceSeq = 0, nowMs = now)
        assertTrue(plan.unread.isEmpty())
        assertTrue(plan.alert.isEmpty())
    }

    @Test
    fun alreadySeenAndStalePushesAreNotAlerted() {
        val stale = push(12, ageMs = MISSED_PUSH_ALERT_WINDOW_MS + 1)
        val plan = planMissedPushes(listOf(push(10), stale, push(13)), sinceSeq = 10, nowMs = now)
        assertEquals(setOf(13L), plan.unread)
        assertEquals(setOf(13L), plan.alert)
    }

    @Test
    fun aLongAbsenceOnlyAlertsTheNewestFew() {
        val items = (11L..30L).map { push(it) }
        val plan = planMissedPushes(items, sinceSeq = 10, nowMs = now)
        assertEquals(20, plan.unread.size)
        assertEquals(((30L - MISSED_PUSH_ALERT_MAX + 1)..30L).toSet(), plan.alert)
    }

    @Test
    fun fileOffersKeepTheirOwnReceiveNotification() {
        val offer = push(11, link = "ubrain://file/0123456789abcdef0123456789abcdef?to=phone&size=10")
        val plan = planMissedPushes(listOf(offer), sinceSeq = 10, nowMs = now)
        assertTrue(plan.alert.isEmpty())
    }
}
