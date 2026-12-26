package ai.youbrain.mobile.data

import kotlinx.serialization.Serializable

@Serializable
data class ConversationResponse(
    val ok: Boolean,
    val error: String? = null,
    val view: ConversationView? = null,
)

@Serializable
data class ConversationView(
    val session: String,
    val stamp: String,
    val questionId: String? = null,
    val question: String? = null,
    val command: String? = null,
    val choices: List<ConversationChoice> = emptyList(),
    val transcript: ConversationTranscript? = null,
    val pending: ConversationPending? = null,
    val recap: String? = null,
    val canQueue: Boolean = false,
    val canSend: Boolean = false,
)

@Serializable
data class ConversationChoice(val index: Int, val label: String, val checked: Boolean? = null, val disabled: Boolean)

@Serializable
data class ConversationTranscript(
    val turns: List<ConversationTurn>,
    val topic: String? = null,
    val next: String? = null,
    val truncated: Boolean = false,
)

@Serializable
data class ConversationTurn(val role: String, val text: String)

@Serializable
data class ConversationPending(val id: String, val text: String, val error: String? = null)
