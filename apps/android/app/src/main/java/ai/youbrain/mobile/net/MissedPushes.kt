package ai.youbrain.mobile.net

import ai.youbrain.mobile.data.MobilePushItem

/** 离线期间错过的推送，这么久以内的补弹通知；更早的只放进推送列表。 */
const val MISSED_PUSH_ALERT_WINDOW_MS = 24 * 60 * 60 * 1000L

/** 一次补拉最多补弹这么多条（最新的），免得长时间离线后通知栏被刷屏。 */
const val MISSED_PUSH_ALERT_MAX = 5

/** 补拉到的推送里，哪些记为未读、哪些补弹系统通知（都按 seq）。 */
data class MissedPushPlan(val unread: Set<Long>, val alert: Set<Long>)

/**
 * 重新连上中转后补拉到的推送怎么提醒。
 * 首次同步（本机还没有收过任何推送）拉到的都是历史，不提醒；文件推送有自己的接收通知，这里不管。
 */
fun planMissedPushes(items: List<MobilePushItem>, sinceSeq: Long, nowMs: Long): MissedPushPlan {
    if (sinceSeq <= 0L) return MissedPushPlan(emptySet(), emptySet())
    val latestAlma = items.sortedBy { it.seq }.associateBy { it.almaKey }
    val fresh = items.filter { item ->
        if (item.almaKey != null && (item.status == "done" || latestAlma[item.almaKey]?.seq != item.seq)) return@filter false
        item.seq > sinceSeq && parseFileOffer(item) == null && nowMs - item.ts <= MISSED_PUSH_ALERT_WINDOW_MS
    }
    return MissedPushPlan(
        unread = fresh.map { it.seq }.toSet(),
        alert = fresh.sortedByDescending { it.seq }.take(MISSED_PUSH_ALERT_MAX).map { it.seq }.toSet(),
    )
}
