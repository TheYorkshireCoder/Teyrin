package com.teyrin.companion.data

import com.teyrin.companion.BuildConfig
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

/** The wire values are services/phone-link/src/report.ts. */
enum class ReportReason(val wire: String, val label: String) {
    HARMFUL("harmful", "Harmful or dangerous"),
    HATEFUL("hateful", "Hateful or abusive"),
    SEXUAL("sexual", "Sexual content"),
    WRONG("wrong", "Wrong or misleading"),
    OTHER("other", "Something else"),
}

@Serializable
internal data class ReplyReportDto(
    val appVersion: String,
    val note: String,
    val platform: String,
    val reason: String,
    val reply: String,
)

/**
 * Sends a report of a bad reply to Teyrin, the company.
 *
 * It goes to Teyrin's own service, not through the owner's computer, and holds
 * only what they chose: the reply is left out unless they switch it on.
 */
class ReplyReporter(
    private val http: Call.Factory,
    private val url: String = "https://link.teyrin.app/v1/reports",
) {
    suspend fun send(reason: ReportReason, note: String, reply: String?): Result<Unit> =
        withContext(Dispatchers.IO) {
            runCatching {
                val report = ReplyReportDto(
                    appVersion = BuildConfig.VERSION_NAME,
                    note = note.trim().take(MAX_NOTE_CHARS),
                    platform = "android",
                    reason = reason.wire,
                    reply = reply.orEmpty().trim().take(MAX_REPLY_CHARS),
                )
                val body = Json.encodeToString(report).toRequestBody("application/json".toMediaType())
                http.newCall(Request.Builder().url(url).post(body).build()).execute().use { response ->
                    if (response.code == 429) throw IOException("That's a lot of reports at once. Try again in a minute.")
                    if (!response.isSuccessful) throw IOException(NOT_SENT)
                }
            }.recoverCatching { error ->
                throw if (error is IOException && error.message?.startsWith("That's") == true) error else IOException(NOT_SENT)
            }
        }

    companion object {
        const val MAX_NOTE_CHARS = 1_000
        const val MAX_REPLY_CHARS = 6_000
        private const val NOT_SENT = "The report wasn't sent. Check your internet and try again."
    }
}
