package ai.youbrain.mobile.data

import kotlinx.serialization.Serializable

// 手机经隧道看对端邮箱（daemon `mail/phone.ts`）的数据形状，字段与 `mail/types.ts` 一致。

@Serializable
data class MailAddress(
    val name: String = "",
    val address: String,
)

@Serializable
data class MailFolderView(
    val path: String,
    val name: String,
    val depth: Int = 0,
    val role: String? = null,
    val selectable: Boolean = true,
    val total: Int = 0,
    val unread: Int = 0,
)

@Serializable
data class MailAccountView(
    val id: String,
    val email: String,
    val label: String = "",
    val state: String = "ok",
    val error: String? = null,
    val lastSyncAt: String? = null,
    val unread: Int = 0,
    val folders: List<MailFolderView> = emptyList(),
)

@Serializable
data class MailOverview(
    val accounts: List<MailAccountView> = emptyList(),
)

@Serializable
data class MailSummary(
    val id: Long,
    val accountId: String,
    val folder: String = "",
    val subject: String = "",
    val from: MailAddress? = null,
    val to: List<MailAddress> = emptyList(),
    val date: String = "",
    val snippet: String = "",
    val seen: Boolean = false,
    val flagged: Boolean = false,
    val answered: Boolean = false,
    val hasAttachments: Boolean = false,
)

@Serializable
data class MailListView(
    val messages: List<MailSummary> = emptyList(),
    val cursor: String? = null,
    val olderOnServer: Boolean = false,
)

@Serializable
data class MailAttachmentView(
    val part: String,
    val filename: String = "",
    val contentType: String = "",
    val size: Long = 0,
)

@Serializable
data class MailDetail(
    val id: Long,
    val accountId: String,
    val folder: String = "",
    val subject: String = "",
    val from: MailAddress? = null,
    val to: List<MailAddress> = emptyList(),
    val cc: List<MailAddress> = emptyList(),
    val replyTo: List<MailAddress> = emptyList(),
    val date: String = "",
    val seen: Boolean = false,
    val answered: Boolean = false,
    /** 已清洗的 HTML；只有纯文字时为 null。 */
    val html: String? = null,
    val text: String = "",
    val remoteImages: Boolean = false,
    val truncated: Boolean = false,
    val attachments: List<MailAttachmentView> = emptyList(),
)

@Serializable
data class MailSearchFailure(
    val accountId: String,
    val message: String = "",
)

@Serializable
data class MailSearchView(
    val messages: List<MailSummary> = emptyList(),
    val failed: List<MailSearchFailure> = emptyList(),
)

@Serializable
data class MailSendResult(
    val rejected: List<String> = emptyList(),
)

@Serializable
data class MailFlagRequest(
    val ids: List<Long>,
    // 不能为 null：仓库的 Json 会把 null 也写出去，daemon 不认。
    val seen: Boolean,
)

@Serializable
data class MailReplyRequest(
    val sendId: String,
    val id: Long,
    val to: List<MailAddress>,
    val cc: List<MailAddress>,
    val subject: String,
    val text: String,
)

@Serializable
data class MailErrorBody(
    val code: String = "",
    val message: String = "",
)

@Serializable
data class MailErrorResponse(
    val error: MailErrorBody? = null,
)
