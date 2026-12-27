package com.teyrin.companion.data

import java.io.IOException
import java.net.URLEncoder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

@Serializable
private data class SyncPushRequestDto(
    val envelopes: List<EncryptedSyncEnvelopeDto>,
    val namespaceId: String,
)

@Serializable
data class SyncPushResponseDto(
    val accepted: Int = 0,
    val cursor: Long = 0,
)

@Serializable
private data class SyncPullResponseDto(
    val envelopes: List<EncryptedSyncEnvelopeDto> = emptyList(),
    val nextCursor: Long = 0,
)

data class SyncPullResult(
    val nextCursor: Long,
    val records: List<SyncPlaintextRecordDto>,
)

data class SyncPushResult(
    val accepted: Int,
    val cursor: Long,
    val skippedIds: List<String>,
)

interface CloudSyncNetworkApi {
    suspend fun pull(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        sinceCursor: Long,
    ): SyncPullResult

    suspend fun push(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        records: List<SyncPlaintextRecordDto>,
    ): SyncPushResult
}

/**
 * Direct End-to-End Encrypted Cloud Sync client for Android.
 * Talks directly to `sync.teyrin.app` with `X-Teyrin-Platform: android` so the
 * phone counts against the dedicated companion phone allowance and can read/write
 * synced chats, projects and opt-in provider keys even when every computer is off.
 */
class OkHttpCloudSyncClient(
    private val httpClient: OkHttpClient,
) : CloudSyncNetworkApi {
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    }
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    override suspend fun pull(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        sinceCursor: Long,
    ): SyncPullResult = withContext(Dispatchers.IO) {
        val cleanBase = baseUrl.trimEnd('/')
        val rawRecords = mutableListOf<SyncPlaintextRecordDto>()
        var cursor = sinceCursor
        for (page in 0 until 200) {
            val encodedNs = URLEncoder.encode(keys.namespaceId, "UTF-8")
            val url = "$cleanBase/v1/sync/pull?namespaceId=$encodedNs&cursor=$cursor&limit=200"
            val req = Request.Builder()
                .url(url)
                .get()
                .header("Authorization", "Bearer $licenceToken")
                .header("X-Teyrin-Device-Name", deviceName.take(80))
                .header("X-Teyrin-Platform", "android")
                .build()
            val bodyText = httpClient.newCall(req).execute().use { res ->
                val text = res.body?.string().orEmpty()
                if (!res.isSuccessful) {
                    throw IOException("Cloud sync pull failed (${res.code}).")
                }
                text
            }
            val parsed = json.decodeFromString(SyncPullResponseDto.serializer(), bodyText)
            for (env in parsed.envelopes) {
                runCatching { CloudSyncCrypto.decryptSyncRecord(keys, env) }
                    .getOrNull()
                    ?.let { rawRecords.add(it) }
            }
            if (parsed.envelopes.isEmpty() || parsed.nextCursor <= cursor) {
                cursor = maxOf(cursor, parsed.nextCursor)
                break
            }
            cursor = parsed.nextCursor
            if (parsed.envelopes.size < 200) break
        }
        SyncPullResult(
            nextCursor = cursor,
            records = reassembleChunkedRecords(rawRecords),
        )
    }

    override suspend fun push(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        records: List<SyncPlaintextRecordDto>,
    ): SyncPushResult = withContext(Dispatchers.IO) {
        val envelopes = mutableListOf<EncryptedSyncEnvelopeDto>()
        val skippedIds = mutableListOf<String>()
        for (record in records) {
            try {
                val env = CloudSyncCrypto.encryptSyncRecord(keys, record)
                val encodedSize = json.encodeToString(env).toByteArray(Charsets.UTF_8).size
                if (encodedSize > 250_000) {
                    skippedIds.add(record.id)
                } else {
                    envelopes.add(env)
                }
            } catch (_: Exception) {
                skippedIds.add(record.id)
            }
        }
        if (envelopes.isEmpty()) {
            return@withContext SyncPushResult(accepted = 0, cursor = 0, skippedIds = skippedIds)
        }
        val cleanBase = baseUrl.trimEnd('/')
        var totalAccepted = 0
        var latestCursor = 0L
        for (batch in envelopes.chunked(30)) {
            val payload = json.encodeToString(
                SyncPushRequestDto(envelopes = batch, namespaceId = keys.namespaceId),
            )
            val req = Request.Builder()
                .url("$cleanBase/v1/sync/push")
                .post(payload.toRequestBody(jsonMediaType))
                .header("Authorization", "Bearer $licenceToken")
                .header("X-Teyrin-Device-Name", deviceName.take(80))
                .header("X-Teyrin-Platform", "android")
                .build()
            val bodyText = httpClient.newCall(req).execute().use { res ->
                val text = res.body?.string().orEmpty()
                if (!res.isSuccessful) {
                    throw IOException("Cloud sync push failed (${res.code}).")
                }
                text
            }
            val parsed = json.decodeFromString(SyncPushResponseDto.serializer(), bodyText)
            totalAccepted += parsed.accepted
            if (parsed.cursor > latestCursor) latestCursor = parsed.cursor
        }
        SyncPushResult(accepted = totalAccepted, cursor = latestCursor, skippedIds = skippedIds)
    }

    companion object {
        internal fun reassembleChunkedRecords(
            records: List<SyncPlaintextRecordDto>,
        ): List<SyncPlaintextRecordDto> {
            val groups = LinkedHashMap<String, MutableMap<Int, SyncPlaintextRecordDto>>()
            val expectedCounts = HashMap<String, Int>()
            val plain = mutableListOf<SyncPlaintextRecordDto>()
            for (rec in records) {
                val partOf = (rec.payload["_partOf"] as? JsonPrimitive)?.contentOrNull
                val partIndex = (rec.payload["_partIndex"] as? JsonPrimitive)?.intOrNull
                val partCount = (rec.payload["_partCount"] as? JsonPrimitive)?.intOrNull
                val partRev = (rec.payload["_partRevision"] as? JsonPrimitive)?.intOrNull ?: rec.revision
                if (partOf != null && partIndex != null && partCount != null && partCount > 1) {
                    val key = "$partOf\u0000$partRev\u0000$partCount"
                    groups.getOrPut(key) { HashMap() }[partIndex] = rec
                    expectedCounts[key] = partCount
                } else {
                    plain.add(rec)
                }
            }
            for ((key, parts) in groups) {
                val count = expectedCounts[key] ?: continue
                if (parts.size < count) continue
                val first = parts[0] ?: continue
                val mergedMessages = mutableListOf<JsonObject>()
                for (i in 0 until count) {
                    val msgs = parts[i]?.payload?.get("messages") as? JsonArray ?: continue
                    for (m in msgs) {
                        val obj = m as? JsonObject ?: continue
                        val continued = (obj["_continuedFromPrev"] as? JsonPrimitive)?.booleanOrNull == true
                        if (continued && mergedMessages.isNotEmpty()) {
                            val prev = mergedMessages.removeAt(mergedMessages.lastIndex)
                            val combinedContent =
                                ((prev["content"] as? JsonPrimitive)?.contentOrNull.orEmpty()) +
                                    ((obj["content"] as? JsonPrimitive)?.contentOrNull.orEmpty())
                            mergedMessages.add(
                                buildJsonObject {
                                    prev.forEach { (k, v) -> if (k != "content") put(k, v) }
                                    put("content", combinedContent)
                                },
                            )
                        } else {
                            mergedMessages.add(
                                buildJsonObject {
                                    obj.forEach { (k, v) -> if (k != "_continuedFromPrev") put(k, v) }
                                },
                            )
                        }
                    }
                }
                val mergedPayload = buildJsonObject {
                    first.payload.forEach { (k, v) ->
                        if (k !in setOf("_partOf", "_partIndex", "_partCount", "_partRevision", "messages")) {
                            put(k, v)
                        }
                    }
                    put("messages", JsonArray(mergedMessages))
                }
                val originalId = (first.payload["_partOf"] as? JsonPrimitive)?.contentOrNull ?: first.id
                plain.add(first.copy(id = originalId, payload = mergedPayload))
            }
            return plain
        }
    }
}
