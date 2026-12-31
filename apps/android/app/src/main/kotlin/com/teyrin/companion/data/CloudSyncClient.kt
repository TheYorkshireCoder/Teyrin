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
    /** Only in answer to a quick look. */
    val news: Boolean? = null,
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

data class CloudOwnerMigrateResult(
    val ok: Boolean = true,
    val connectors: Int = 0,
    val approvals: Int = 0,
    val briefings: Int = 0,
    val briefingRuns: Int = 0,
    val pushDevices: Int = 0,
)

class CloudSyncHttpException(
    val statusCode: Int,
    val errorCode: String? = null,
    message: String,
) : IOException(message)

interface CloudSyncNetworkApi {
    suspend fun pull(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        sinceCursor: Long,
    ): SyncPullResult

    /** Whether another device has sent anything since, at almost no cost. */
    suspend fun hasNews(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        sinceCursor: Long,
    ): Boolean = true

    suspend fun push(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        records: List<SyncPlaintextRecordDto>,
    ): SyncPushResult

    suspend fun migrateCloudOwner(
        baseUrl: String,
        licenceToken: String,
        fromOwnerId: String,
        targetOwnerId: String,
    ): CloudOwnerMigrateResult = CloudOwnerMigrateResult(ok = true)

    suspend fun deleteSyncedData(
        baseUrl: String,
        licenceToken: String,
        ownerId: String?,
        namespaceId: String?,
    ): Boolean = true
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

    override suspend fun hasNews(
        baseUrl: String,
        licenceToken: String,
        deviceName: String,
        keys: DerivedSyncKeys,
        sinceCursor: Long,
    ): Boolean = withContext(Dispatchers.IO) {
        val encodedNs = URLEncoder.encode(keys.namespaceId, "UTF-8")
        val req = Request.Builder()
            .url("${baseUrl.trimEnd('/')}/v1/sync/pull?namespaceId=$encodedNs&cursor=$sinceCursor&limit=1&peek=1")
            .get()
            .header("Authorization", "Bearer $licenceToken")
            .header("X-Teyrin-Device-Name", deviceName.take(80))
            .header("X-Teyrin-Platform", "android")
            .build()
        httpClient.newCall(req).execute().use { res ->
            if (!res.isSuccessful) throw IOException("Cloud sync check failed (${res.code}).")
            val answer = json.decodeFromString(SyncPullResponseDto.serializer(), res.body?.string().orEmpty())
            // A service that does not know the question answers with the records.
            answer.news ?: answer.envelopes.isNotEmpty()
        }
    }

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

    override suspend fun migrateCloudOwner(
        baseUrl: String,
        licenceToken: String,
        fromOwnerId: String,
        targetOwnerId: String,
    ): CloudOwnerMigrateResult = withContext(Dispatchers.IO) {
        val cleanBase = baseUrl.trimEnd('/')
        val payload = buildJsonObject {
            put("targetOwnerId", targetOwnerId.trim())
        }.toString()
        val req = Request.Builder()
            .url("$cleanBase/v1/cloud-owner/migrate")
            .post(payload.toRequestBody(jsonMediaType))
            .header("Authorization", "Bearer $licenceToken")
            .header("X-Teyrin-Owner-Id", fromOwnerId.trim())
            .header("X-Teyrin-Platform", "android")
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            val root = runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull()
            if (!res.isSuccessful) {
                val errorCode = (root?.get("error") as? JsonPrimitive)?.contentOrNull?.trim()
                    ?: text.trim().takeIf { it.equals("not_found", ignoreCase = true) }
                val serverMessage = (root?.get("message") as? JsonPrimitive)?.contentOrNull?.trim()
                val friendlyMessage = when {
                    res.code == 404 || errorCode.equals("not_found", ignoreCase = true) ->
                        CLOUD_MIGRATE_UNSUPPORTED_MESSAGE
                    !serverMessage.isNullOrBlank() && !serverMessage.equals("not_found", ignoreCase = true) ->
                        serverMessage
                    else -> "Cloud owner migration failed (${res.code})."
                }
                throw CloudSyncHttpException(
                    statusCode = res.code,
                    errorCode = errorCode,
                    message = friendlyMessage,
                )
            }
            val migrated = root?.get("migrated") as? JsonObject
            CloudOwnerMigrateResult(
                ok = (root?.get("ok") as? JsonPrimitive)?.booleanOrNull ?: true,
                connectors = (migrated?.get("connectors") as? JsonPrimitive)?.intOrNull ?: 0,
                approvals = (migrated?.get("approvals") as? JsonPrimitive)?.intOrNull ?: 0,
                briefings = (migrated?.get("briefings") as? JsonPrimitive)?.intOrNull ?: 0,
                briefingRuns = (migrated?.get("briefingRuns") as? JsonPrimitive)?.intOrNull ?: 0,
                pushDevices = (migrated?.get("pushDevices") as? JsonPrimitive)?.intOrNull ?: 0,
            )
        }
    }

    override suspend fun deleteSyncedData(
        baseUrl: String,
        licenceToken: String,
        ownerId: String?,
        namespaceId: String?,
    ): Boolean = withContext(Dispatchers.IO) {
        val cleanBase = baseUrl.trimEnd('/')
        val nsParam = namespaceId?.trim()?.takeIf { it.isNotEmpty() }
            ?.let { "?namespaceId=${URLEncoder.encode(it, "UTF-8")}" }
            .orEmpty()
        val req = Request.Builder()
            .url("$cleanBase/v1/sync/data$nsParam")
            .delete()
            .header("Authorization", "Bearer $licenceToken")
            .header("X-Teyrin-Platform", "android")
            .apply {
                ownerId?.trim()?.takeIf { it.isNotEmpty() }?.let { header("X-Teyrin-Owner-Id", it) }
            }
            .build()
        httpClient.newCall(req).execute().use { res ->
            if (!res.isSuccessful) {
                throw IOException("Could not delete synced cloud data (${res.code}).")
            }
            true
        }
    }

    companion object {
        const val CLOUD_MIGRATE_UNSUPPORTED_MESSAGE =
            "Cloud Sync on your server needs an update before cloud connections can be moved."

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
                var anyPrivateConnector = false
                var anyUntrustedExternal = false
                for (i in 0 until count) {
                    val partPayload = parts[i]?.payload ?: continue
                    if ((partPayload["hasPrivateConnectorData"] as? JsonPrimitive)?.booleanOrNull == true) {
                        anyPrivateConnector = true
                    }
                    if ((partPayload["hasUntrustedExternalContent"] as? JsonPrimitive)?.booleanOrNull == true) {
                        anyUntrustedExternal = true
                    }
                    val msgs = partPayload["messages"] as? JsonArray ?: continue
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
                        if (k !in setOf("_partOf", "_partIndex", "_partCount", "_partRevision", "messages", "hasPrivateConnectorData", "hasUntrustedExternalContent")) {
                            put(k, v)
                        }
                    }
                    if (anyPrivateConnector || first.payload.containsKey("hasPrivateConnectorData")) {
                        put("hasPrivateConnectorData", anyPrivateConnector)
                    }
                    if (anyUntrustedExternal || anyPrivateConnector || first.payload.containsKey("hasUntrustedExternalContent")) {
                        put("hasUntrustedExternalContent", anyUntrustedExternal || anyPrivateConnector)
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
