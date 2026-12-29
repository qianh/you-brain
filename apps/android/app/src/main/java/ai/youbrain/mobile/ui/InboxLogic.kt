package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.MobilePushItem

/** 消息筛选包含需要你、全部、T3、派活、提醒和社区。 */
enum class InboxFilter(val id: String, val label: String, val kind: String?) {
    NEED("need", "需要你", null),
    ALL("all", "全部", null),
    T3("t3", "T3", "t3"),
    DISPATCH("dispatch", "派活", "dispatch"),
    REMINDER("reminder", "提醒", "reminder"),
    COMMUNITY("community", "社区", "community"),
}

data class InboxSections(
    /** 仍在等用户处理的推送（同一会话只留最新一条），新的在前。 */
    val need: List<MobilePushItem>,
    /** 其余推送，新的在前。 */
    val recent: List<MobilePushItem>,
)

object InboxLogic {
    /** 超过这个时间的「等你处理」不再算需要你（多半已经在电脑上处理过了）。 */
    const val NEED_MAX_AGE_MS = 24L * 60 * 60 * 1000

    /** 同一会话的推送归为一组：T3 按线程，其余按链接或标题。 */
    fun conversationKey(item: MobilePushItem): String {
        val thread = item.threadId?.takeIf { it.isNotBlank() }
            ?: item.link?.takeIf { it.isNotBlank() }
            ?: item.title.removePrefix("⏳ ").removePrefix("✅ ").removePrefix("❌ ").trim()
        return "${item.deviceId}|${item.kind}|$thread"
    }

    /** 同一会话里最近 24 小时的最后一条消息仍在等待时，列为需要处理。 */
    fun buildSections(
        pushes: List<MobilePushItem>,
        nowMs: Long,
        filter: InboxFilter,
    ): InboxSections {
        val sorted = pushes.filter { it.supported }.sortedByDescending { it.seq }
        val latestSeqByKey = HashMap<String, Long>()
        for (item in sorted) {
            val key = conversationKey(item)
            if (key !in latestSeqByKey) latestSeqByKey[key] = item.seq
        }
        val need = ArrayList<MobilePushItem>()
        val recent = ArrayList<MobilePushItem>()
        for (item in sorted) {
            if (item.almaKey != null && (item.status == "done" || latestSeqByKey[conversationKey(item)] != item.seq)) continue
            val isNeed = item.status == "waiting" &&
                latestSeqByKey[conversationKey(item)] == item.seq &&
                nowMs - item.ts <= NEED_MAX_AGE_MS
            if (isNeed) need.add(item) else recent.add(item)
        }
        val kind = filter.kind
        return if (kind == null) {
            InboxSections(need = need, recent = if (filter == InboxFilter.NEED) emptyList() else recent)
        } else {
            InboxSections(need = need.filter { it.kind == kind }, recent = recent.filter { it.kind == kind })
        }
    }

    /** 推送标题去掉状态前缀（⏳ / ✅ / ❌）。 */
    fun cleanTitle(item: MobilePushItem): String =
        item.title.removePrefix("⏳ ").removePrefix("✅ ").removePrefix("❌ ").trim()

    fun kindLabel(kind: String): String = when (kind) {
        "t3" -> "T3"
        "dispatch" -> "派活"
        "reminder" -> "提醒"
        "community" -> "社区"
        else -> "通知"
    }

    /** 「需要你」卡片左上角的标签文案。 */
    fun needTagLabel(kind: String): String = when (kind) {
        "t3" -> "T3 等你处理"
        "dispatch" -> "派活等你处理"
        else -> "等你处理"
    }

    /** 「刚刚 / N 分钟前 / N 小时前 / MM-dd HH:mm」。 */
    fun relativeTime(ts: Long, nowMs: Long, fallback: String): String {
        val diff = nowMs - ts
        return when {
            diff < 60_000L -> "刚刚"
            diff < 60 * 60_000L -> "${diff / 60_000L} 分钟前"
            diff < 24 * 60 * 60_000L -> "${diff / (60 * 60_000L)} 小时前"
            else -> fallback
        }
    }
}
