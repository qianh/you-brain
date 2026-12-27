package ai.youbrain.mobile.ui

import ai.youbrain.mobile.data.MailAccountView
import ai.youbrain.mobile.data.MailAddress
import ai.youbrain.mobile.data.MailDetail
import ai.youbrain.mobile.data.MobilePushItem
import ai.youbrain.mobile.data.RelayDevice
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/** 推送里带的邮件链接（daemon `phoneMailLink`）：哪台设备推的，就向哪台要这封信。 */
data class MailLink(val deviceId: String, val id: Long)

/** 回复时预填的收件人和主题。 */
data class MailReplyDraft(
    val to: List<MailAddress>,
    val cc: List<MailAddress>,
    val subject: String,
)

object MailLogic {
    private val MAIL_LINK = Regex("^ubrain://mail/(\\d{1,15})$")
    private val REPLY_PREFIX = Regex("^\\s*(?:re|回复|答复)\\s*[:：]", RegexOption.IGNORE_CASE)
    private val ADDRESS = Regex("^[^\\s@<>(),;:\"]+@[^\\s@<>(),;:\"]+\\.[^\\s@<>(),;:\"]+$")

    fun parseLink(item: MobilePushItem): MailLink? {
        val id = MAIL_LINK.find(item.link?.trim().orEmpty())?.groupValues?.get(1)?.toLongOrNull() ?: return null
        return MailLink(item.deviceId, id)
    }

    /** 能看邮箱的设备：开了「允许远程查看」的。 */
    fun candidates(devices: List<RelayDevice>): List<RelayDevice> =
        devices.filter { it.dispatch?.viewT3 == true }

    /**
     * 向哪台要邮件。邮箱在各台电脑和服务器之间共享，哪台看到的都一样，所以不让用户选：
     * 正在用的那台还在线就接着用（换设备要重新加载，邮件编号也是各台自己的）；
     * 否则优先用在线的主控设备，再其次在线的服务器、任意一台在线的；
     * 都不在线时留在原来那台，再其次主控、服务器、任意一台，等它上线。
     */
    fun resolveDevice(
        preferred: String?,
        devices: List<RelayDevice>,
        masterDeviceId: String? = null,
    ): String? {
        val list = candidates(devices)
        val current = list.firstOrNull { it.id == preferred }
        if (current?.online == true) return current.id
        val master = masterDeviceId?.let { id -> list.firstOrNull { it.id == id } }
        if (master?.online == true) return master.id
        return list.firstOrNull { it.online && it.dispatch?.role == "server" }?.id
            ?: list.firstOrNull { it.online }?.id
            ?: current?.id
            ?: master?.id
            ?: list.firstOrNull { it.dispatch?.role == "server" }?.id
            ?: list.firstOrNull()?.id
    }

    /** 和网页 `replyCompose` 一致：对方指定了回复地址就用它；回复自己发出的信，是接着写给原来的收件人。 */
    fun replyDraft(detail: MailDetail, all: Boolean, accounts: List<MailAccountView>): MailReplyDraft {
        val own = accounts.map { it.email.lowercase() }.toSet()
        val mine = detail.from != null && detail.from.address.lowercase() in own
        val direct = when {
            mine -> detail.to
            detail.replyTo.isNotEmpty() -> detail.replyTo
            else -> listOfNotNull(detail.from)
        }
        var to = direct
        var cc = emptyList<MailAddress>()
        if (all) {
            to = merge(direct, if (mine) emptyList() else detail.to.filter { it.address.lowercase() !in own })
            val known = own + to.map { it.address.lowercase() }
            cc = merge(emptyList(), detail.cc.filter { it.address.lowercase() !in known })
        }
        val subject = if (REPLY_PREFIX.containsMatchIn(detail.subject)) detail.subject else "Re: ${detail.subject}"
        return MailReplyDraft(to = merge(emptyList(), to), cc = cc, subject = subject)
    }

    /** 除了直接回复的人还有没有别人；没有就不显示「回复全部」。 */
    fun hasOthers(detail: MailDetail, accounts: List<MailAccountView>): Boolean {
        val draft = replyDraft(detail, all = true, accounts = accounts)
        return draft.to.size + draft.cc.size > replyDraft(detail, all = false, accounts = accounts).to.size
    }

    private fun merge(current: List<MailAddress>, added: List<MailAddress>): List<MailAddress> {
        val seen = HashSet<String>()
        return (current + added).filter { val key = it.address.lowercase(); key.isNotEmpty() && seen.add(key) }
    }

    /** 认 `张三 <a@x.cn>, b@x.cn；c@x.cn`，名字可以加引号（`"Smith, John" <j@x.cn>`）。看不准的原样留下，由 [invalidAddresses] 标出来。 */
    fun parseAddresses(text: String): List<MailAddress> {
        val parts = ArrayList<String>()
        val current = StringBuilder()
        var quoted = false
        var angled = false
        for (ch in text) {
            when {
                ch == '"' && !angled -> { quoted = !quoted; current.append(ch) }
                ch == '<' && !quoted -> { angled = true; current.append(ch) }
                ch == '>' && !quoted -> { angled = false; current.append(ch) }
                !quoted && !angled && ch in SEPARATORS -> { parts.add(current.toString()); current.clear() }
                else -> current.append(ch)
            }
        }
        parts.add(current.toString())
        return parts.mapNotNull { part ->
            val trimmed = part.trim()
            if (trimmed.isEmpty()) return@mapNotNull null
            val named = Regex("^([^<]*)<\\s*([^<>]*?)\\s*>$").find(trimmed)
            if (named != null) {
                MailAddress(name = named.groupValues[1].trim().trim('"', '\'').trim(), address = named.groupValues[2])
            } else {
                MailAddress(address = trimmed)
            }
        }
    }

    private val SEPARATORS = setOf(',', ';', '，', '；', '、', '\n')

    fun invalidAddresses(list: List<MailAddress>): List<String> =
        list.map { it.address }.filterNot { ADDRESS.matches(it) }

    /** 能被 [parseAddresses] 原样认回来：名字里有分隔符时加引号；名字里的引号和尖括号去掉。 */
    fun formatAddresses(list: List<MailAddress>): String =
        list.joinToString(", ") {
            val name = it.name.filterNot { ch -> ch == '"' || ch == '<' || ch == '>' }.trim()
            when {
                name.isEmpty() || name.contains('@') -> it.address
                name.any { ch -> ch in SEPARATORS } -> "\"$name\" <${it.address}>"
                else -> "$name <${it.address}>"
            }
        }

    fun senderLabel(address: MailAddress?): String =
        address?.let { if (it.name.isNotBlank()) it.name else it.address } ?: "未知发件人"

    /** 今天的只显示时间，今年的显示月日，更早的带年份。 */
    fun shortDate(iso: String, nowMs: Long = System.currentTimeMillis(), zone: ZoneId = ZoneId.systemDefault()): String {
        val time = runCatching { Instant.parse(iso).atZone(zone) }.getOrNull() ?: return ""
        val now = Instant.ofEpochMilli(nowMs).atZone(zone)
        val pattern = when {
            time.toLocalDate() == now.toLocalDate() -> "HH:mm"
            time.year == now.year -> "M月d日"
            else -> "yyyy/M/d"
        }
        return time.format(DateTimeFormatter.ofPattern(pattern, Locale.CHINA))
    }

    fun fullDate(iso: String, zone: ZoneId = ZoneId.systemDefault()): String =
        runCatching { Instant.parse(iso).atZone(zone).format(DateTimeFormatter.ofPattern("yyyy年M月d日 HH:mm", Locale.CHINA)) }
            .getOrDefault("")

    /** 隧道和对端的报错换成能看懂、知道怎么处理的话。 */
    fun friendlyError(raw: String?): String {
        val text = raw.orEmpty()
        return when {
            text.contains("无效的设备总览请求") -> "这台设备的 U-Brain 版本较旧，升级后才能在手机上看邮件"
            text.contains("本机没有开放 T3 查看") || text.contains("没有开放") ->
                "这台设备没有开启「允许远程查看我的 T3」，请在它的 设置 → 跨设备派活 里打开"
            text.contains("不接受") -> "这台设备还没信任本手机，请在它的 设置 → 跨设备派活 里信任"
            text.contains("响应超时") || text.contains("传输超时") -> "对端没有及时响应，请稍后重试"
            text.isBlank() -> "邮箱操作失败"
            else -> text
        }
    }
}
