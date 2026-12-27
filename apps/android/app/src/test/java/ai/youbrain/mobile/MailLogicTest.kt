package ai.youbrain.mobile

import ai.youbrain.mobile.data.HelloDispatch
import ai.youbrain.mobile.data.MailAccountView
import ai.youbrain.mobile.data.MailAddress
import ai.youbrain.mobile.data.MailDetail
import ai.youbrain.mobile.data.MailFlagRequest
import ai.youbrain.mobile.data.MailListView
import ai.youbrain.mobile.data.MobilePushItem
import ai.youbrain.mobile.data.RelayDevice
import ai.youbrain.mobile.ui.MailLink
import ai.youbrain.mobile.ui.MailLogic
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId

class MailLogicTest {
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }
    private val me = MailAccountView(id = "a1", email = "me@example.com")
    private val zhang = MailAddress("张三", "zhang@example.com")
    private val li = MailAddress("李四", "li@example.com")
    private val wang = MailAddress("", "wang@example.com")

    private fun detail(
        from: MailAddress? = zhang,
        to: List<MailAddress> = listOf(MailAddress("", "me@example.com")),
        cc: List<MailAddress> = emptyList(),
        replyTo: List<MailAddress> = emptyList(),
        subject: String = "报价确认",
    ) = MailDetail(id = 7, accountId = "a1", subject = subject, from = from, to = to, cc = cc, replyTo = replyTo)

    @Test
    fun parsesMailLinkFromPush() {
        val item = MobilePushItem(seq = 1, ts = 0, deviceId = "vps", deviceName = "VPS", kind = "notice", title = "📧 张三", body = "", link = "ubrain://mail/42")
        assertEquals(MailLink("vps", 42), MailLogic.parseLink(item))
        assertNull(MailLogic.parseLink(item.copy(link = "ubrain://file/abc")))
        assertNull(MailLogic.parseLink(item.copy(link = "ubrain://mail/42?x=1")))
        assertNull(MailLogic.parseLink(item.copy(link = null)))
    }

    @Test
    fun prefersRememberedThenOnlineServer() {
        val mac = RelayDevice(id = "mac", name = "Mac", online = true, dispatch = HelloDispatch(viewT3 = true, role = "desktop"))
        val vps = RelayDevice(id = "vps", name = "VPS", online = true, dispatch = HelloDispatch(viewT3 = true, role = "server"))
        val closed = RelayDevice(id = "pc", name = "PC", online = true, dispatch = HelloDispatch(viewT3 = false))
        val devices = listOf(mac, vps, closed)
        assertEquals(listOf(mac, vps), MailLogic.candidates(devices))
        assertEquals("vps", MailLogic.resolveDevice(null, devices))
        // 正在用的还在线就不换，免得列表无故重载。
        assertEquals("mac", MailLogic.resolveDevice("mac", devices))
        assertEquals("vps", MailLogic.resolveDevice("pc", devices))
        // 正在用的离线了自动换一台在线的；都不在线时留在原来那台。
        assertEquals("mac", MailLogic.resolveDevice("vps", listOf(mac, vps.copy(online = false))))
        assertEquals("vps", MailLogic.resolveDevice("mac", listOf(mac.copy(online = false), vps)))
        assertEquals("mac", MailLogic.resolveDevice("mac", listOf(mac.copy(online = false), vps.copy(online = false))))
        assertEquals("vps", MailLogic.resolveDevice(null, listOf(mac.copy(online = false), vps.copy(online = false))))
        assertNull(MailLogic.resolveDevice(null, listOf(closed)))
    }

    @Test
    fun prefersMasterDeviceAmongMultipleServers() {
        val omarchy = RelayDevice(id = "omarchy", name = "omarchy", online = true, dispatch = HelloDispatch(viewT3 = true, role = "server"))
        val vps = RelayDevice(id = "vps", name = "VPS 主控", online = true, dispatch = HelloDispatch(viewT3 = true, role = "server"))
        val mac = RelayDevice(id = "mac", name = "Mac", online = true, dispatch = HelloDispatch(viewT3 = true, role = "desktop"))
        val devices = listOf(omarchy, vps, mac)
        // 多台 server 并存时优先选主控，而不是按列表顺序排在前面的 server。
        assertEquals("vps", MailLogic.resolveDevice(null, devices, masterDeviceId = "vps"))
        // 正在用的离线时优先切回在线主控。
        assertEquals("vps", MailLogic.resolveDevice("mac", listOf(omarchy, vps, mac.copy(online = false)), masterDeviceId = "vps"))
        // 主控离线时回退到其他在线设备。
        assertEquals("omarchy", MailLogic.resolveDevice(null, listOf(omarchy, vps.copy(online = false), mac), masterDeviceId = "vps"))
        // 都不在线且未选过设备时，优先等主控上线。
        assertEquals(
            "vps",
            MailLogic.resolveDevice(null, listOf(omarchy.copy(online = false), vps.copy(online = false)), masterDeviceId = "vps"),
        )
    }

    @Test
    fun replyGoesToSenderOrReplyTo() {
        val plain = MailLogic.replyDraft(detail(), all = false, accounts = listOf(me))
        assertEquals(listOf(zhang), plain.to)
        assertEquals(emptyList<MailAddress>(), plain.cc)
        assertEquals("Re: 报价确认", plain.subject)
        assertEquals(listOf(wang), MailLogic.replyDraft(detail(replyTo = listOf(wang)), all = false, accounts = listOf(me)).to)
        assertEquals("回复：报价", MailLogic.replyDraft(detail(subject = "回复：报价"), all = false, accounts = listOf(me)).subject)
        assertEquals("RE: x", MailLogic.replyDraft(detail(subject = "RE: x"), all = false, accounts = listOf(me)).subject)
    }

    @Test
    fun replyAllKeepsOthersButNotMe() {
        val mail = detail(to = listOf(MailAddress("", "ME@example.com"), li), cc = listOf(wang, zhang))
        val all = MailLogic.replyDraft(mail, all = true, accounts = listOf(me))
        assertEquals(listOf(zhang, li), all.to)
        assertEquals(listOf(wang), all.cc)
        assertTrue(MailLogic.hasOthers(mail, listOf(me)))
        assertFalse(MailLogic.hasOthers(detail(), listOf(me)))
    }

    @Test
    fun replyToOwnSentMailGoesToOriginalRecipients() {
        val sent = detail(from = MailAddress("我", "me@example.com"), to = listOf(li, wang))
        assertEquals(listOf(li, wang), MailLogic.replyDraft(sent, all = false, accounts = listOf(me)).to)
    }

    @Test
    fun parsesAndValidatesAddresses() {
        val parsed = MailLogic.parseAddresses("张三 <zhang@example.com>, li@example.com；坏地址")
        assertEquals(listOf(zhang, MailAddress("", "li@example.com"), MailAddress("", "坏地址")), parsed)
        assertEquals(listOf("坏地址"), MailLogic.invalidAddresses(parsed))
        assertEquals("张三 <zhang@example.com>, wang@example.com", MailLogic.formatAddresses(listOf(zhang, wang)))
        // 名字里带逗号：格式化后能原样认回来。
        val smith = MailAddress("Smith, John", "john@example.com")
        val text = MailLogic.formatAddresses(listOf(smith, zhang))
        assertEquals("\"Smith, John\" <john@example.com>, 张三 <zhang@example.com>", text)
        assertEquals(listOf(smith, zhang), MailLogic.parseAddresses(text))
    }

    @Test
    fun formatsDates() {
        val zone = ZoneId.of("Asia/Shanghai")
        val now = java.time.Instant.parse("2026-12-24T08:00:00Z").toEpochMilli()
        assertEquals("09:30", MailLogic.shortDate("2026-12-24T01:30:00.000Z", now, zone))
        assertEquals("12月1日", MailLogic.shortDate("2026-12-01T01:30:00.000Z", now, zone))
        assertEquals("2025/3/2", MailLogic.shortDate("2025-03-02T01:30:00.000Z", now, zone))
        assertEquals("", MailLogic.shortDate("bad", now, zone))
    }

    @Test
    fun explainsTunnelErrors() {
        assertTrue(MailLogic.friendlyError("无效的设备总览请求").contains("版本较旧"))
        assertTrue(MailLogic.friendlyError("本机没有开放 T3 查看").contains("允许远程查看"))
        assertTrue(MailLogic.friendlyError("本机不接受这条指令").contains("信任"))
        assertEquals("邮件不存在", MailLogic.friendlyError("邮件不存在"))
    }

    @Test
    fun decodesDaemonShapesAndEncodesRequests() {
        val list = json.decodeFromString(
            MailListView.serializer(),
            """{"messages":[{"id":3,"accountId":"a1","folder":"INBOX","subject":"hi","from":{"name":"","address":"x@y.cn"},"to":[],"date":"2026-12-24T01:00:00.000Z","snippet":"s","seen":false,"flagged":false,"answered":false,"hasAttachments":true}],"cursor":"1_3","olderOnServer":true}""",
        )
        assertEquals(3L, list.messages.single().id)
        assertEquals("1_3", list.cursor)
        assertEquals("""{"ids":[3],"seen":true}""", json.encodeToString(MailFlagRequest.serializer(), MailFlagRequest(listOf(3), true)))
    }
}
