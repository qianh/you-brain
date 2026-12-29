package ai.youbrain.mobile.data

import kotlinx.serialization.Serializable

@Serializable
data class CommunityPage(
    val account: String,
    val status: String,
    val updated: Long,
    val items: List<CommunityStory>,
    val next: String? = null,
) {
    fun append(page: CommunityPage): CommunityPage {
        require(account == page.account) { "账号已切换，请刷新" }
        return page.copy(items = (items + page.items).distinctBy { it.key })
    }

    fun changed(key: String, action: String, unread: Boolean, favorites: Boolean): CommunityPage {
        val rows = items.mapNotNull { item ->
            when {
                item.key != key -> item
                action == "read" -> if (unread) null else item.copy(read = true)
                action == "unsave" && favorites -> null
                else -> item.copy(saved = action == "save", uploaded = false, conflict = false)
            }
        }
        return copy(items = rows, next = next?.let { rows.lastOrNull()?.key })
    }
}

@Serializable
data class CommunityStory(
    val key: String, val source: String, val title: String, val url: String,
    val excerpt: String, val reason: String, val at: Long, val heat: String,
    val level: String, val read: Boolean, val saved: Boolean, val uploaded: Boolean,
    val links: List<CommunitySource>, val conflict: Boolean = false,
) {
    fun origins() = (listOf(CommunitySource(source, url)) + links)
        .distinctBy { it.url }.filter { CommunityEntry(key, it.url, title).safeLink() }
}

@Serializable
data class CommunitySource(val source: String, val url: String)
