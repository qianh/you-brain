package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.DeviceTty7State
import ai.youbrain.mobile.data.MobilePushItem

/** 收件箱筛选：需要你 / 全部 / 终端 / T3 / 派活 / 提醒。 */
enum class InboxFilter(val id: String, val label: String, val kind: String?) {
    NEED("need", "需要你", null),
    ALL("all", "全部", null),
    TERMINAL("tty7", "终端", "tty7"),
    T3("t3", "T3", "t3"),
    DISPATCH("dispatch", "派活", "dispatch"),
    REMINDER("reminder", "提醒", "reminder"),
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

    /** 同一会话的推送归为一组：终端按 pane，T3 按线程，其余按链接或标题。 */
    fun conversationKey(item: MobilePushItem): String {
        val thread = item.threadId?.takeIf { it.isNotBlank() }
            ?: item.link?.takeIf { it.isNotBlank() }
            ?: item.title.removePrefix("⏳ ").removePrefix("✅ ").removePrefix("❌ ").trim()
        return "${item.deviceId}|${item.kind}|$thread"
    }

    /**
     * 判断一条推送是否还需要用户处理：
     * - 状态是 waiting，且是同一会话里最新的一条；
     * - 不超过 24 小时；
     * - 终端推送若已拿到该设备的会话列表，对应 pane 必须仍是 waiting（会话已关或已继续就不算）。
     */
    fun buildSections(
        pushes: List<MobilePushItem>,
        tty7Boards: Map<String, DeviceTty7State>,
        nowMs: Long,
        filter: InboxFilter,
    ): InboxSections {
        val sorted = pushes.sortedByDescending { it.seq }
        val latestSeqByKey = HashMap<String, Long>()
        for (item in sorted) {
            val key = conversationKey(item)
            if (key !in latestSeqByKey) latestSeqByKey[key] = item.seq
        }
        val need = ArrayList<MobilePushItem>()
        val recent = ArrayList<MobilePushItem>()
        for (item in sorted) {
            val isNeed = item.status == "waiting" &&
                latestSeqByKey[conversationKey(item)] == item.seq &&
                nowMs - item.ts <= NEED_MAX_AGE_MS &&
                terminalStillWaiting(item, tty7Boards)
            if (isNeed) need.add(item) else recent.add(item)
        }
        val kind = filter.kind
        return if (kind == null) {
            InboxSections(need = need, recent = if (filter == InboxFilter.NEED) emptyList() else recent)
        } else {
            InboxSections(need = need.filter { it.kind == kind }, recent = recent.filter { it.kind == kind })
        }
    }

    private fun terminalStillWaiting(item: MobilePushItem, boards: Map<String, DeviceTty7State>): Boolean {
        if (item.kind != "tty7") return true
        val pane = TerminalLogic.parsePaneFromPush(item) ?: return true
        val sessions = boards[item.deviceId]?.data?.sessions ?: return true
        val session = sessions.firstOrNull { it.pane == pane } ?: return false
        return !session.hibernated && session.status == "waiting"
    }

    /** 推送标题去掉状态前缀（⏳ / ✅ / ❌）。 */
    fun cleanTitle(item: MobilePushItem): String =
        item.title.removePrefix("⏳ ").removePrefix("✅ ").removePrefix("❌ ").trim()

    fun kindLabel(kind: String): String = when (kind) {
        "t3" -> "T3"
        "tty7" -> "终端"
        "dispatch" -> "派活"
        "reminder" -> "提醒"
        else -> "通知"
    }

    /** 「需要你」卡片左上角的标签文案。 */
    fun needTagLabel(kind: String): String = when (kind) {
        "tty7" -> "终端待回复"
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
