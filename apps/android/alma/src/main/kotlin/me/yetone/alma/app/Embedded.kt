package me.yetone.alma.app

import java.net.URI
import kotlinx.coroutines.channels.Channel
import me.yetone.alma.networking.Backend
import me.yetone.alma.networking.DirectBackend
import me.yetone.alma.pairing.PairingLink
import me.yetone.alma.pairing.PairingStore
import me.yetone.alma.relay.TunnelBody

/** Keep the original account picker and every screen, only route U-Brain links through its tunnel. */
object Embedded {
    var transport: (String) -> Backend = { error("U-Brain 连接尚未就绪") }
    var devices: List<Pair<String, String>> = emptyList()
    var preferredDevice: String? = null
    fun backend(target: URI): Backend = if (target.scheme == "ubrain") transport(target.path.removePrefix("/"))
        else DirectBackend(target)

    fun body(channel: Channel<ByteArray>, cancel: () -> Unit) = TunnelBody(channel, cancel)

    internal fun prepare() {
        val existing = PairingStore.loadAll()
        val previous = PairingStore.activeId
        val added = devices.map { (id, name) ->
            val link = PairingLink(URI("ubrain", "device", "/$id", null), false, "")
            val saved = existing.firstOrNull { it.isSameMac(link) } ?: PairingStore.save(link)
            if (saved.name == null) PairingStore.setIdentity(name, saved.deviceId, false, saved.id)
            saved.id
        }
        val preferred = added.getOrNull(devices.indexOfFirst { it.first == preferredDevice })
        preferredDevice = null
        if (preferred != null) PairingStore.activeId = preferred
        else if (added.isNotEmpty() && existing.none { it.id == previous && it.link.target.scheme != "ubrain" } && previous !in added)
            PairingStore.activeId = added.first()
    }
}
