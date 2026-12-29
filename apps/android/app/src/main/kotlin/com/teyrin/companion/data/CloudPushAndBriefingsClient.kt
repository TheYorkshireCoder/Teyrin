package com.teyrin.companion.data

import java.io.IOException
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.util.TimeZone
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

@Serializable
data class PushDeviceRegistrationDto(
    val deviceId: String,
    val platform: String = "android",
    val enabled: Boolean = true,
    val quietHoursStart: Int? = null,
    val quietHoursEnd: Int? = null,
    val timezone: String = "UTC",
    val updatedAt: String = "",
)

@Serializable
data class CloudBriefingDto(
    val id: String,
    val title: String,
    val scheduleKind: String = "daily",
    val localHour: Int? = null,
    val localMinute: Int? = null,
    val hourUtc: Int = 8,
    val minuteUtc: Int = 0,
    val dayOfWeek: Int? = null,
    val timezone: String? = null,
    val enabled: Boolean = true,
    val pausedReason: String? = null,
    val includeWeather: Boolean = false,
    val weatherLocation: String? = null,
    val includeConnectorIds: List<String> = emptyList(),
    val promptTemplate: String? = null,
    val lastRunAt: String? = null,
    val nextRunAt: String? = null,
    val createdAt: String = "",
    val updatedAt: String = "",
)

@Serializable
data class CloudBriefingRunDto(
    val runId: String,
    val briefingId: String,
    val title: String,
    val status: String = "completed",
    val contentMarkdown: String = "",
    val createdAt: String = "",
    val expiresAt: String = "",
)

@Serializable
data class CloudBriefingPushSummaryDto(
    val sent: Int = 0,
    val skippedQuietHours: Int = 0,
    val failed: Int = 0,
    val configured: Boolean = true,
)

@Serializable
data class CloudBriefingRunNowResultDto(
    val ok: Boolean = true,
    val run: CloudBriefingRunDto,
    val push: CloudBriefingPushSummaryDto? = null,
)

data class CloudBriefingSaveRequest(
    val id: String,
    val title: String,
    val scheduleKind: String,
    val hourUtc: Int = 8,
    val minuteUtc: Int = 0,
    val localHour: Int? = null,
    val localMinute: Int? = null,
    val dayOfWeek: Int? = null,
    val timezone: String? = TimeZone.getDefault().id,
    val enabled: Boolean = true,
    val includeWeather: Boolean = false,
    val weatherLocation: String? = null,
    val includeConnectorIds: List<String> = emptyList(),
    val promptTemplate: String? = null,
)

data class BriefingRunStatusBadge(
    val label: String,
    val isPartial: Boolean = false,
    val isFailed: Boolean = false,
)

interface CloudPushAndBriefingsGateway {
    suspend fun registerPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String,
        pushToken: String,
        enabled: Boolean,
        quietHoursStart: Int?,
        quietHoursEnd: Int?,
        timezone: String,
        ownerId: String? = null,
    ): PushDeviceRegistrationDto = throw IOException("Push device registration unavailable.")

    suspend fun unregisterPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String,
        ownerId: String? = null,
    ): Boolean = false

    suspend fun listCloudBriefings(
        syncUrl: String,
        licenceToken: String,
        ownerId: String? = null,
    ): List<CloudBriefingDto> = emptyList()

    suspend fun saveCloudBriefing(
        syncUrl: String,
        licenceToken: String,
        request: CloudBriefingSaveRequest,
        ownerId: String? = null,
    ): CloudBriefingDto = throw IOException("Cloud briefings unavailable.")

    suspend fun deleteCloudBriefing(
        syncUrl: String,
        licenceToken: String,
        briefingId: String,
        ownerId: String? = null,
    ): Boolean = false

    suspend fun listCloudBriefingRuns(
        syncUrl: String,
        licenceToken: String,
        limit: Int = 20,
        ownerId: String? = null,
    ): List<CloudBriefingRunDto> = emptyList()

    suspend fun runCloudBriefingNow(
        syncUrl: String,
        licenceToken: String,
        briefingId: String,
        ownerId: String? = null,
    ): CloudBriefingRunNowResultDto = throw IOException("Cloud briefings unavailable.")
}

@Serializable
private data class PutPushDeviceResponseWrapper(
    val ok: Boolean = true,
    val device: PushDeviceRegistrationDto,
)

@Serializable
private data class ListCloudBriefingsWrapper(
    val briefings: List<CloudBriefingDto> = emptyList(),
)

@Serializable
private data class SaveCloudBriefingWrapper(
    val ok: Boolean = true,
    val briefing: CloudBriefingDto,
)

@Serializable
private data class ListCloudBriefingRunsWrapper(
    val runs: List<CloudBriefingRunDto> = emptyList(),
)

/**
 * Byte-for-byte `services/sync` client for Phase D:
 * - Zero-content push device registry (`PUT /v1/push/devices/:deviceId`, `DELETE /v1/push/devices/:deviceId`)
 * - 24/7 Cloud Chief of Staff Scheduled Briefings (`/v1/cloud-briefings`, `/runs`, `/run-now`)
 */
class OkHttpCloudPushAndBriefingsClient(
    private val httpClient: OkHttpClient,
) : CloudPushAndBriefingsGateway {
    private val json = Json { ignoreUnknownKeys = true }
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    private fun baseReq(url: String, licenceToken: String, ownerId: String? = null): Request.Builder =
        Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $licenceToken")
            .header("X-Teyrin-Platform", "android")
            .apply {
                ownerId?.trim()?.takeIf { it.isNotEmpty() }?.let { header("X-Teyrin-Owner-Id", it) }
            }

    override suspend fun registerPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String,
        pushToken: String,
        enabled: Boolean,
        quietHoursStart: Int?,
        quietHoursEnd: Int?,
        timezone: String,
        ownerId: String?,
    ): PushDeviceRegistrationDto = withContext(Dispatchers.IO) {
        val payload = buildJsonObject {
            put("platform", "android")
            put("pushToken", pushToken.trim())
            put("enabled", enabled)
            if (quietHoursStart != null && quietHoursEnd != null) {
                put("quietHoursStart", quietHoursStart.coerceIn(0, 23))
                put("quietHoursEnd", quietHoursEnd.coerceIn(0, 23))
            } else {
                put("quietHoursStart", JsonNull)
                put("quietHoursEnd", JsonNull)
            }
            put("timezone", timezone.trim().ifBlank { "UTC" })
        }.toString()
        val req = baseReq("${syncUrl.trimEnd('/')}/v1/push/devices/${deviceId.trim()}", licenceToken, ownerId)
            .put(payload.toRequestBody(jsonMedia))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw IOException(extractMessage(text, "Could not update push device preferences (${res.code})."))
            }
            json.decodeFromString(PutPushDeviceResponseWrapper.serializer(), text).device
        }
    }

    override suspend fun unregisterPushDevice(
        syncUrl: String,
        licenceToken: String,
        deviceId: String,
        ownerId: String?,
    ): Boolean = withContext(Dispatchers.IO) {
        val req = baseReq("${syncUrl.trimEnd('/')}/v1/push/devices/${deviceId.trim()}", licenceToken, ownerId)
            .delete()
            .build()
        httpClient.newCall(req).execute().use { it.isSuccessful }
    }

    override suspend fun listCloudBriefings(
        syncUrl: String,
        licenceToken: String,
        ownerId: String?,
    ): List<CloudBriefingDto> = withContext(Dispatchers.IO) {
        val req = baseReq("${syncUrl.trimEnd('/')}/v1/cloud-briefings", licenceToken, ownerId)
            .get()
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw IOException(extractMessage(text, "Could not load 24/7 cloud briefings (${res.code})."))
            }
            json.decodeFromString(ListCloudBriefingsWrapper.serializer(), text).briefings
        }
    }

    override suspend fun saveCloudBriefing(
        syncUrl: String,
        licenceToken: String,
        request: CloudBriefingSaveRequest,
        ownerId: String?,
    ): CloudBriefingDto = withContext(Dispatchers.IO) {
        val kind = request.scheduleKind.trim().lowercase().takeIf { it in VALID_SCHEDULE_KINDS } ?: "daily"
        val tz = request.timezone?.trim()?.takeIf { it.isNotEmpty() } ?: TimeZone.getDefault().id.ifBlank { "UTC" }
        val zoneId = runCatching { ZoneId.of(tz) }.getOrElse { ZoneOffset.UTC }
        val (resolvedLocalHour, resolvedLocalMinute) = if (request.localHour != null && request.localMinute != null) {
            request.localHour.coerceIn(0, 23) to request.localMinute.coerceIn(0, 59)
        } else {
            utcTimeToLocal(request.hourUtc, request.minuteUtc, zoneId)
        }
        val (resolvedHourUtc, resolvedMinuteUtc) = if (request.localHour != null && request.localMinute != null) {
            localTimeToUtc(resolvedLocalHour, resolvedLocalMinute, zoneId)
        } else {
            request.hourUtc.coerceIn(0, 23) to request.minuteUtc.coerceIn(0, 59)
        }
        val payload = buildJsonObject {
            put("title", request.title.trim().take(120))
            put("scheduleKind", kind)
            put("localHour", resolvedLocalHour)
            put("localMinute", resolvedLocalMinute)
            put("hourUtc", resolvedHourUtc)
            put("minuteUtc", resolvedMinuteUtc)
            if (kind == "weekly" && request.dayOfWeek != null) {
                put("dayOfWeek", request.dayOfWeek.coerceIn(0, 6))
            }
            put("timezone", tz)
            put("enabled", request.enabled)
            put("includeWeather", request.includeWeather)
            request.weatherLocation?.trim()?.takeIf { it.isNotEmpty() }?.let {
                put("weatherLocation", it.take(120))
            }
            put(
                "includeConnectorIds",
                buildJsonArray {
                    request.includeConnectorIds.distinct().forEach { add(JsonPrimitive(it)) }
                },
            )
            request.promptTemplate?.trim()?.takeIf { it.isNotEmpty() }?.let {
                put("promptTemplate", it.take(1_000))
            }
        }.toString()
        val req = baseReq("${syncUrl.trimEnd('/')}/v1/cloud-briefings/${request.id.trim()}", licenceToken, ownerId)
            .put(payload.toRequestBody(jsonMedia))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw IOException(extractMessage(text, "Could not save cloud briefing (${res.code})."))
            }
            json.decodeFromString(SaveCloudBriefingWrapper.serializer(), text).briefing
        }
    }

    override suspend fun deleteCloudBriefing(
        syncUrl: String,
        licenceToken: String,
        briefingId: String,
        ownerId: String?,
    ): Boolean = withContext(Dispatchers.IO) {
        val req = baseReq("${syncUrl.trimEnd('/')}/v1/cloud-briefings/${briefingId.trim()}", licenceToken, ownerId)
            .delete()
            .build()
        httpClient.newCall(req).execute().use { it.isSuccessful }
    }

    override suspend fun listCloudBriefingRuns(
        syncUrl: String,
        licenceToken: String,
        limit: Int,
        ownerId: String?,
    ): List<CloudBriefingRunDto> = withContext(Dispatchers.IO) {
        val clamped = limit.coerceIn(1, 50)
        val req = baseReq("${syncUrl.trimEnd('/')}/v1/cloud-briefings/runs?limit=$clamped", licenceToken, ownerId)
            .get()
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw IOException(extractMessage(text, "Could not load cloud briefing history (${res.code})."))
            }
            json.decodeFromString(ListCloudBriefingRunsWrapper.serializer(), text).runs
        }
    }

    override suspend fun runCloudBriefingNow(
        syncUrl: String,
        licenceToken: String,
        briefingId: String,
        ownerId: String?,
    ): CloudBriefingRunNowResultDto = withContext(Dispatchers.IO) {
        val req = baseReq("${syncUrl.trimEnd('/')}/v1/cloud-briefings/${briefingId.trim()}/run-now", licenceToken, ownerId)
            .post("{}".toRequestBody(jsonMedia))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw IOException(extractMessage(text, "Could not run cloud briefing (${res.code})."))
            }
            json.decodeFromString(CloudBriefingRunNowResultDto.serializer(), text)
        }
    }

    private fun extractMessage(raw: String, fallback: String): String {
        val obj = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return fallback
        return obj["message"]?.jsonPrimitive?.contentOrNull
            ?: (obj["error"] as? JsonPrimitive)?.contentOrNull
            ?: fallback
    }

    companion object {
        val VALID_SCHEDULE_KINDS: Set<String> = setOf("daily", "weekdays", "weekly")
        val VALID_ZERO_CONTENT_PUSH_KINDS: Set<String> = setOf(
            "briefing_ready",
            "approval_needed",
            "task_finished",
            "chat_reply",
        )

        /** Converts a user-selected local wall-clock time in [zoneId] into UTC (hourUtc, minuteUtc). */
        fun localTimeToUtc(hourLocal: Int, minuteLocal: Int, zoneId: ZoneId = ZoneId.systemDefault()): Pair<Int, Int> {
            val zdt = ZonedDateTime.of(LocalDate.now(zoneId), LocalTime.of(hourLocal.coerceIn(0, 23), minuteLocal.coerceIn(0, 59)), zoneId)
            val utc = zdt.withZoneSameInstant(ZoneOffset.UTC)
            return utc.hour to utc.minute
        }

        /** Converts stored UTC (hourUtc, minuteUtc) into a readable local wall-clock time in [zoneId]. */
        fun utcTimeToLocal(hourUtc: Int, minuteUtc: Int, zoneId: ZoneId = ZoneId.systemDefault()): Pair<Int, Int> {
            val utc = ZonedDateTime.of(LocalDate.now(ZoneOffset.UTC), LocalTime.of(hourUtc.coerceIn(0, 23), minuteUtc.coerceIn(0, 59)), ZoneOffset.UTC)
            val local = utc.withZoneSameInstant(zoneId)
            return local.hour to local.minute
        }

        fun formatBriefingSchedule(briefing: CloudBriefingDto, zoneId: ZoneId = ZoneId.systemDefault()): String {
            val localH = briefing.localHour
            val localM = briefing.localMinute
            val hasDstLocal = localH != null && localM != null
            val (h, m) = if (hasDstLocal) {
                localH.coerceIn(0, 23) to localM.coerceIn(0, 59)
            } else {
                utcTimeToLocal(briefing.hourUtc, briefing.minuteUtc, zoneId)
            }
            val timeStr = "%02d:%02d".format(h, m)
            val base = when (briefing.scheduleKind.lowercase()) {
                "weekdays" -> "Weekdays at $timeStr"
                "weekly" -> {
                    val dayName = when (briefing.dayOfWeek ?: 1) {
                        0 -> "Sundays"
                        1 -> "Mondays"
                        2 -> "Tuesdays"
                        3 -> "Wednesdays"
                        4 -> "Thursdays"
                        5 -> "Fridays"
                        6 -> "Saturdays"
                        else -> "Weekly"
                    }
                    "$dayName at $timeStr"
                }
                else -> "Daily at $timeStr"
            }
            val tzLabel = briefing.timezone?.trim()?.takeIf { it.isNotEmpty() }
            return if (hasDstLocal && tzLabel != null) "$base ($tzLabel)" else base
        }

        fun formatBriefingRunStatus(status: String): BriefingRunStatusBadge? = when (status.trim().lowercase()) {
            "partial" -> BriefingRunStatusBadge(
                label = "Partial · Some sources unavailable",
                isPartial = true,
            )
            "failed" -> BriefingRunStatusBadge(
                label = "Failed · Sources unavailable",
                isFailed = true,
            )
            else -> null
        }
    }
}
