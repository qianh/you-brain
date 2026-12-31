package ai.youbrain.mobile.data

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.security.MessageDigest

/** Durable before POST. No branch, repository, project, task text or platform credentials. */
@Serializable
internal data class ReleaseReceipt(
    val id: String,
    val action: String,
    val revision: Int?,
    val mode: String?,
    val fingerprint: String,
) {
    companion object {
        fun fingerprint(command: String) = java.util.Base64.getEncoder().encodeToString(
            MessageDigest.getInstance("SHA-256").digest(command.toByteArray())
        )
    }
}

internal interface ReceiptStore {
    fun get(host: String): ReleaseReceipt?
    suspend fun save(host: String, receipt: ReleaseReceipt): Boolean
    fun remove(host: String)
}

internal class DeviceReceipts(context: Context, private val phone: String) : ReceiptStore {
    private val prefs = context.getSharedPreferences("dpaas_receipts", Context.MODE_PRIVATE)
    private fun key(host: String) = "$phone/$host"
    override fun get(host: String) = prefs.getString(key(host), null)?.let { Json.decodeFromString<ReleaseReceipt>(it) }
    override suspend fun save(host: String, receipt: ReleaseReceipt) = withContext(Dispatchers.IO) {
        prefs.edit().putString(key(host), Json.encodeToString(receipt)).commit()
    }
    override fun remove(host: String) { prefs.edit().remove(key(host)).apply() }
}

