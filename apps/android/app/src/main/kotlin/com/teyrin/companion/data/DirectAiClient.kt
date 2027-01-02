package com.teyrin.companion.data

import java.io.IOException
import java.util.Base64
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

data class DirectToolDefinition(
    val name: String,
    val description: String,
    val parametersSchema: JsonObject,
)

data class DirectToolCall(
    val id: String,
    val name: String,
    val arguments: JsonObject,
    val rawArguments: String = arguments.toString(),
)

data class DirectModelStepResult(
    val text: String,
    val toolCalls: List<DirectToolCall> = emptyList(),
    val finishReason: String? = null,
)

data class DirectChatTurn(
    val role: String,
    val content: String,
    val images: List<DirectImageInput> = emptyList(),
    val toolCalls: List<DirectToolCall> = emptyList(),
    val toolCallId: String? = null,
    val toolName: String? = null,
)

data class ParsedLicenceClaims(
    val subscriptionId: String,
    val deviceId: String,
    val plan: String,
    val paidThrough: Long,
    val expiresAt: Long,
)

data class DirectRouteCapabilities(
    val supportsText: Boolean = true,
    val supportsImages: Boolean = false,
    val supportsDocuments: Boolean = true,
) {
    val supportsAttachments: Boolean get() = supportsImages || supportsDocuments
}

data class DirectModelDescriptor(
    val value: String,
    val providerId: String,
    val modelId: String,
    val label: String,
    val providerLabel: String,
    val capabilities: DirectRouteCapabilities = DirectRouteCapabilities(),
)

@Serializable
private data class FreePassResponseDto(
    val freePass: String,
)

@Serializable
private data class ActivateLicenceResponseDto(
    val licence: String,
)

@Serializable
data class CloudSearchResultItem(
    val title: String,
    val url: String,
    val snippet: String,
    val publishedAt: String? = null,
)

@Serializable
data class CloudSearchImageItem(
    val url: String,
    val alt: String = "Photo",
    val sourceTitle: String? = null,
    val sourceUrl: String? = null,
    val attribution: String? = null,
)

@Serializable
data class CloudWebSearchResult(
    val provider: String = "brave",
    val results: List<CloudSearchResultItem> = emptyList(),
    val images: List<CloudSearchImageItem> = emptyList(),
)

@Serializable
data class CloudPageFetchResult(
    val url: String,
    val finalUrl: String,
    val title: String,
    val text: String,
    val untrustedData: Boolean = true,
)

data class IssuedActivationCode(
    val code: String,
    val expiresAt: Long,
)

data class IssuedDeviceTransferCode(
    val transferCode: String,
    val expiresAt: Long,
)

data class StorePurchaseVerificationResult(
    val licence: String,
    val planId: String,
    val planName: String,
    val paidThrough: Long,
    val productId: String? = null,
)

data class MobileWeatherSlot(
    val time: String,
    val tempC: Int,
    val rainPct: Int,
    val icon: String,
    val windKmh: Int? = null,
)

data class MobileWeatherForecast(
    val location: String,
    val dateLabel: String,
    val tempRangeC: String,
    val summary: String,
    val windSummary: String? = null,
    val bestWindow: String? = null,
    val hourly: List<MobileWeatherSlot>,
    val sourceUrl: String = "https://open-meteo.com",
)

data class WikimediaPlaceGalleryResult(
    val title: String,
    val images: List<CloudSearchImageItem>,
)

data class GeneratedImageResult(
    val id: String,
    val model: String,
    val mimeType: String,
    val imageBase64: String,
    val width: Int,
    val height: Int,
    val costMicroUsd: Long = 0L,
)

class DirectApiHttpException(
    val statusCode: Int,
    val errorCode: String?,
    message: String,
) : IOException(message)

interface DirectAiGateway {
    suspend fun requestFreePass(billingUrl: String, deviceId: String): String
    suspend fun activatePlan(billingUrl: String, code: String, deviceId: String): String
    suspend fun renewPlan(billingUrl: String, licence: String): String
    suspend fun streamReply(
        providerId: String,
        modelId: String,
        messages: List<DirectChatTurn>,
        systemPrompt: String?,
        billingUrl: String,
        authToken: String,
        onCallCreated: (Call) -> Unit,
        onDelta: (String) -> Unit,
    ): String

    suspend fun streamTurnWithTools(
        providerId: String,
        modelId: String,
        messages: List<DirectChatTurn>,
        systemPrompt: String?,
        tools: List<DirectToolDefinition>,
        billingUrl: String,
        authToken: String,
        onCallCreated: (Call) -> Unit,
        onDelta: (String) -> Unit,
    ): DirectModelStepResult = DirectModelStepResult(
        text = streamReply(
            providerId = providerId,
            modelId = modelId,
            messages = messages,
            systemPrompt = systemPrompt,
            billingUrl = billingUrl,
            authToken = authToken,
            onCallCreated = onCallCreated,
            onDelta = onDelta,
        ),
    )

    suspend fun searchWeb(
        billingUrl: String,
        authToken: String,
        query: String,
        maxResults: Int = 5,
        includeImages: Boolean = false,
    ): CloudWebSearchResult = CloudWebSearchResult()

    suspend fun fetchPublicPage(
        billingUrl: String,
        authToken: String,
        url: String,
        maxChars: Int = 6_000,
    ): CloudPageFetchResult = throw IOException("Public web fetch is unavailable.")

    suspend fun fetchOpenMeteoWeather(
        locationQuery: String?,
        approxLat: Double?,
        approxLon: Double?,
        tomorrow: Boolean,
    ): MobileWeatherForecast? = null

    suspend fun fetchOpenMeteoWeatherWithRegion(
        locationQuery: String?,
        approxLat: Double?,
        approxLon: Double?,
        tomorrow: Boolean,
        preferredCountryCode: String?,
    ): MobileWeatherForecast? = fetchOpenMeteoWeather(locationQuery, approxLat, approxLon, tomorrow)

    suspend fun fetchWikimediaPlaceGallery(
        subject: String,
    ): WikimediaPlaceGalleryResult? = null

    /** General everyday photo lookup (Wikipedia + Wikimedia Commons fallback). */
    suspend fun fetchWikimediaGeneralPhoto(
        subject: String,
    ): CloudSearchImageItem? = fetchWikimediaPlaceGallery(subject)?.images?.firstOrNull()

    /** Models OpenRouter serves free today. The list changes often, so it is not kept in the app. */
    suspend fun fetchOpenRouterFreeModels(): List<ModelOptionDto> = emptyList()

    suspend fun issueDesktopActivationCode(
        billingUrl: String,
        licence: String,
    ): IssuedActivationCode = throw IOException("Desktop activation code issuance is unavailable.")

    suspend fun issueDeviceTransferCode(
        billingUrl: String,
        licence: String,
    ): IssuedDeviceTransferCode = throw IOException("Device transfer code issuance is unavailable.")

    suspend fun verifyGooglePlayPurchase(
        billingUrl: String,
        purchaseToken: String,
        productId: String,
        deviceId: String,
        deviceName: String,
        appAccountToken: String? = null,
        accountSecret: String? = null,
        transferCode: String? = null,
        reclaimDevice: Boolean = false,
    ): StorePurchaseVerificationResult = throw IOException("Play Billing verification is unavailable.")

    suspend fun restoreGooglePlayPurchases(
        billingUrl: String,
        purchases: List<Pair<String, String>>,
        deviceId: String,
        deviceName: String,
        appAccountToken: String? = null,
        accountSecret: String? = null,
        transferCode: String? = null,
        reclaimDevice: Boolean = false,
    ): StorePurchaseVerificationResult = throw IOException("Play Billing restore is unavailable.")

    suspend fun generateImage(
        billingUrl: String,
        authToken: String,
        prompt: String,
        aspectRatio: String = "1:1",
        model: String = "flux-schnell",
    ): GeneratedImageResult = throw DirectApiHttpException(
        statusCode = 503,
        errorCode = "unavailable",
        message = "Image generation is unavailable.",
    )

    suspend fun synthesizeSpeech(
        billingUrl: String,
        authToken: String,
        text: String,
        voice: String = "bf_emma",
        format: String = "mp3",
    ): ByteArray = throw DirectApiHttpException(
        statusCode = 503,
        errorCode = "unavailable",
        message = "Natural voice is unavailable.",
    )

    /**
     * Lightweight background memory extraction using the active provider's small model.
     * Default returns null so scripted chat fakes in existing unit tests are unaffected.
     */
    suspend fun extractMemoriesJson(
        providerId: String,
        modelId: String,
        systemPrompt: String,
        userPrompt: String,
        billingUrl: String,
        authToken: String,
    ): String? = null
}

/**
 * Standalone mobile AI chat engine.
 *
 * Lets Android users chat directly like ChatGPT or Claude even when every
 * computer is switched off or before pairing any computer:
 * - Teyrin hosted zero-retention plans & Free Starter via `billing.teyrin.app/v1/chat/completions`
 * - Direct BYOK HTTPS streaming to OpenAI, Anthropic, Mistral AI, DeepSeek,
 *   Google Gemini, and OpenRouter (never proxying BYOK API keys through Teyrin servers!).
 * - Supports native OpenAI / Anthropic / Gemini function calling AND multimodal vision inputs.
 */
class OkHttpDirectAiClient(
    private val httpClient: OkHttpClient,
) : DirectAiGateway {
    private val json = Json { ignoreUnknownKeys = true }
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    /** The list is public, so no key is sent. */
    override suspend fun fetchOpenRouterFreeModels(): List<ModelOptionDto> = withContext(Dispatchers.IO) {
        val req = Request.Builder().url("https://openrouter.ai/api/v1/models").get().build()
        httpClient.newCall(req).execute().use { res ->
            if (!res.isSuccessful) throw IOException("OpenRouter's model list is unavailable (${res.code}).")
            parseOpenRouterFreeModels(res.body?.string().orEmpty())
        }
    }

    override suspend fun requestFreePass(billingUrl: String, deviceId: String): String =
        withContext(Dispatchers.IO) {
            val payload = buildJsonObject { put("deviceId", deviceId) }.toString()
            val req = Request.Builder()
                .url("${billingUrl.trimEnd('/')}/v1/free-pass")
                .post(payload.toRequestBody(jsonMediaType))
                .build()
            httpClient.newCall(req).execute().use { res ->
                val text = res.body?.string().orEmpty()
                if (!res.isSuccessful) {
                    throw IOException(extractErrorMessage(text, "Could not start Teyrin Free Starter (${res.code})."))
                }
                json.decodeFromString(FreePassResponseDto.serializer(), text).freePass
            }
        }

    override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String): String =
        withContext(Dispatchers.IO) {
            val payload = buildJsonObject {
                put("code", code.trim())
                put("deviceId", deviceId)
                put("deviceKind", "mobile")
            }.toString()
            val req = Request.Builder()
                .url("${billingUrl.trimEnd('/')}/v1/activate")
                .post(payload.toRequestBody(jsonMediaType))
                .build()
            httpClient.newCall(req).execute().use { res ->
                val text = res.body?.string().orEmpty()
                if (!res.isSuccessful) {
                    throw IOException(extractErrorMessage(text, "Activation failed (${res.code})."))
                }
                json.decodeFromString(ActivateLicenceResponseDto.serializer(), text).licence
            }
        }

    override suspend fun renewPlan(billingUrl: String, licence: String): String =
        withContext(Dispatchers.IO) {
            val payload = buildJsonObject { put("licence", licence) }.toString()
            val req = Request.Builder()
                .url("${billingUrl.trimEnd('/')}/v1/renew")
                .post(payload.toRequestBody(jsonMediaType))
                .build()
            httpClient.newCall(req).execute().use { res ->
                val text = res.body?.string().orEmpty()
                if (!res.isSuccessful) {
                    throw IOException(extractErrorMessage(text, "Plan renewal failed (${res.code})."))
                }
                json.decodeFromString(ActivateLicenceResponseDto.serializer(), text).licence
            }
        }

    override suspend fun searchWeb(
        billingUrl: String,
        authToken: String,
        query: String,
        maxResults: Int,
        includeImages: Boolean,
    ): CloudWebSearchResult = withContext(Dispatchers.IO) {
        val payload = buildJsonObject {
            put("query", query.trim().take(500))
            put("maxResults", maxResults.coerceIn(1, 8))
            put("includeImages", includeImages)
        }.toString()
        val req = Request.Builder()
            .url("${billingUrl.trimEnd('/')}/v1/search")
            .header("Authorization", "Bearer $authToken")
            .post(payload.toRequestBody(jsonMediaType))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw IOException(extractErrorMessage(text, "Cloud web search failed (${res.code})."))
            }
            json.decodeFromString(CloudWebSearchResult.serializer(), text)
        }
    }

    override suspend fun fetchPublicPage(
        billingUrl: String,
        authToken: String,
        url: String,
        maxChars: Int,
    ): CloudPageFetchResult = withContext(Dispatchers.IO) {
        val payload = buildJsonObject {
            put("url", url.trim())
            put("maxChars", maxChars.coerceIn(500, 12_000))
        }.toString()
        val req = Request.Builder()
            .url("${billingUrl.trimEnd('/')}/v1/fetch")
            .header("Authorization", "Bearer $authToken")
            .post(payload.toRequestBody(jsonMediaType))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw IOException(extractErrorMessage(text, "Could not fetch page (${res.code})."))
            }
            json.decodeFromString(CloudPageFetchResult.serializer(), text)
        }
    }

    override suspend fun fetchOpenMeteoWeather(
        locationQuery: String?,
        approxLat: Double?,
        approxLon: Double?,
        tomorrow: Boolean,
    ): MobileWeatherForecast? = fetchOpenMeteoWeatherWithRegion(
        locationQuery = locationQuery,
        approxLat = approxLat,
        approxLon = approxLon,
        tomorrow = tomorrow,
        preferredCountryCode = null,
    )

    override suspend fun fetchOpenMeteoWeatherWithRegion(
        locationQuery: String?,
        approxLat: Double?,
        approxLon: Double?,
        tomorrow: Boolean,
        preferredCountryCode: String?,
    ): MobileWeatherForecast? = withContext(Dispatchers.IO) {
        runCatching {
            val explicitQuery = locationQuery?.trim()?.takeIf { it.isNotEmpty() }
            var lat: Double? = if (explicitQuery == null) approxLat else null
            var lon: Double? = if (explicitQuery == null) approxLon else null
            var resolvedName: String? = explicitQuery

            if (explicitQuery != null) {
                val preferredCountry = inferPreferredCountryCode(
                    locationQuery = explicitQuery,
                    approxLat = approxLat,
                    approxLon = approxLon,
                    explicitCountryOverride = preferredCountryCode,
                )
                val ukFallback = resolveUkWeatherFallback(explicitQuery, preferredCountry)
                val candidates = buildList {
                    if (ukFallback != null) add(ukFallback.first)
                    addAll(buildGeocodeCandidates(explicitQuery))
                }.distinct()
                for (candidate in candidates) {
                    val encoded = java.net.URLEncoder.encode(candidate, "UTF-8")
                    val geoReq = Request.Builder()
                        .url("https://geocoding-api.open-meteo.com/v1/search?name=$encoded&count=10&language=en&format=json")
                        .get()
                        .build()
                    val found = httpClient.newCall(geoReq).execute().use { res ->
                        if (!res.isSuccessful) return@use false
                        val root = json.parseToJsonElement(res.body?.string().orEmpty()).jsonObject
                        val results = root["results"]?.jsonArray?.mapNotNull { it as? JsonObject }.orEmpty()
                        val scopedResults = filterByAmbiguousStateQualifier(explicitQuery, results)
                        val best = selectBestGeocodeResult(
                            scopedResults,
                            preferredCountry,
                            approxLat,
                            approxLon,
                            isCountryStated = inferPreferredCountryCode(explicitQuery, null, null, localeCountry = "", timeZoneId = "") != null,
                        )
                            ?: return@use false
                        val gLat = best["latitude"]?.jsonPrimitive?.contentOrNull?.toDoubleOrNull()
                        val gLon = best["longitude"]?.jsonPrimitive?.contentOrNull?.toDoubleOrNull()
                        if (gLat != null && gLon != null) {
                            lat = gLat
                            lon = gLon
                            val name = best["name"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            val country = best["country"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            val countryCode = best["country_code"]?.jsonPrimitive?.contentOrNull
                            resolvedName = if (
                                ukFallback != null &&
                                candidate == ukFallback.first &&
                                countryCode.equals("GB", ignoreCase = true)
                            ) {
                                ukFallback.second
                            } else {
                                listOf(name, country).filter { it.isNotBlank() }.joinToString(", ")
                            }
                            true
                        } else {
                            false
                        }
                    }
                    if (found) break
                }
            }

            val finalLat = lat ?: return@runCatching null
            val finalLon = lon ?: return@runCatching null
            val label = resolvedName ?: "Your area"
            val forecastUrl = "https://api.open-meteo.com/v1/forecast?latitude=$finalLat&longitude=$finalLon" +
                "&hourly=temperature_2m,precipitation_probability,weather_code,wind_speed_10m" +
                "&forecast_days=2&timezone=auto"
            val fReq = Request.Builder().url(forecastUrl).get().build()
            httpClient.newCall(fReq).execute().use { res ->
                if (!res.isSuccessful) return@runCatching null
                val root = json.parseToJsonElement(res.body?.string().orEmpty()).jsonObject
                val hourly = root["hourly"]?.jsonObject ?: return@runCatching null
                val times = hourly["time"]?.jsonArray?.mapNotNull { it.jsonPrimitive.contentOrNull }.orEmpty()
                val temps = hourly["temperature_2m"]?.jsonArray?.mapNotNull { it.jsonPrimitive.contentOrNull?.toDoubleOrNull() }.orEmpty()
                val rains = hourly["precipitation_probability"]?.jsonArray?.mapNotNull { it.jsonPrimitive.contentOrNull?.toDoubleOrNull() }.orEmpty()
                val codes = hourly["weather_code"]?.jsonArray?.mapNotNull { it.jsonPrimitive.contentOrNull?.toIntOrNull() }.orEmpty()
                val winds = hourly["wind_speed_10m"]?.jsonArray?.mapNotNull { it.jsonPrimitive.contentOrNull?.toDoubleOrNull() }.orEmpty()
                val dayOffset = if (tomorrow) 24 else 0
                val sampleHours = listOf(9, 11, 13, 15, 17)
                val slots = sampleHours.mapNotNull { h ->
                    val idx = dayOffset + h
                    if (idx >= times.size || idx >= temps.size) return@mapNotNull null
                    val rainPct = rains.getOrNull(idx)?.let { kotlin.math.round(it).toInt().coerceIn(0, 100) } ?: 0
                    MobileWeatherSlot(
                        time = "%02d:00".format(h),
                        tempC = kotlin.math.round(temps[idx]).toInt(),
                        rainPct = rainPct,
                        icon = MobileCloudResearch.openMeteoIcon(codes.getOrNull(idx) ?: 2, rainPct),
                        windKmh = winds.getOrNull(idx)?.let { kotlin.math.round(it).toInt() },
                    )
                }
                if (slots.isEmpty()) return@runCatching null
                val minT = slots.minOf { it.tempC }
                val maxT = slots.maxOf { it.tempC }
                val maxRain = slots.maxOf { it.rainPct }
                val maxWind = slots.mapNotNull { it.windKmh }.maxOrNull()
                val summary = MobileCloudResearch.buildWeatherSummary(slots)
                val drySlots = slots.filter { it.rainPct < MobileCloudResearch.LOW_RAIN_PROBABILITY_THRESHOLD }
                val bestWindow = when {
                    maxRain < MobileCloudResearch.LOW_RAIN_PROBABILITY_THRESHOLD -> "Mostly dry through the day"
                    drySlots.size >= 2 -> "${drySlots.first().time}–${drySlots.last().time}"
                    else -> null
                }
                val formattedDateLabel = runCatching {
                    val isoDate = times.getOrNull(dayOffset)?.take(10) ?: return@runCatching null
                    val parsedDate = java.time.LocalDate.parse(isoDate)
                    val datePart = parsedDate.format(
                        java.time.format.DateTimeFormatter.ofPattern("EEE d MMM", java.util.Locale.UK),
                    )
                    if (tomorrow) "Tomorrow · $datePart" else "Today · $datePart"
                }.getOrNull() ?: if (tomorrow) "Tomorrow" else "Today"
                MobileWeatherForecast(
                    location = label,
                    dateLabel = formattedDateLabel,
                    tempRangeC = if (minT == maxT) "${minT}°C" else "${minT}–${maxT}°C",
                    summary = summary,
                    windSummary = maxWind?.let { "Wind up to $it km/h" },
                    bestWindow = bestWindow,
                    hourly = slots,
                )
            }
        }.getOrNull()
    }

    override suspend fun fetchWikimediaPlaceGallery(
        subject: String,
    ): WikimediaPlaceGalleryResult? = fetchWikimediaPlaceGalleryInternal(subject, httpClient)

    private suspend fun fetchWikimediaPlaceGalleryInternal(
        subject: String,
        client: OkHttpClient,
    ): WikimediaPlaceGalleryResult? = withContext(Dispatchers.IO) {
        val cleanSubject = subject.trim().take(80)
        if (cleanSubject.length < 3) return@withContext null
        runCatching {
            val encodedSearch = java.net.URLEncoder.encode(cleanSubject, "UTF-8")
            val searchReq = Request.Builder()
                .url("https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=$encodedSearch&srlimit=3&format=json")
                .header("Accept", "application/json")
                .header("User-Agent", "TeyrinCompanion/1.5 (https://teyrin.app)")
                .get()
                .build()
            val articleTitle = client.newCall(searchReq).execute().use { res ->
                if (!res.isSuccessful) return@use null
                val root = json.parseToJsonElement(res.body?.string().orEmpty()).jsonObject
                root["query"]?.jsonObject?.get("search")?.jsonArray
                    ?.firstOrNull()?.jsonObject?.get("title")?.jsonPrimitive?.contentOrNull?.trim()
            }?.takeIf { it.isNotEmpty() } ?: return@runCatching null

            val encodedTitle = java.net.URLEncoder.encode(articleTitle, "UTF-8")
            val pageReq = Request.Builder()
                .url(
                    "https://en.wikipedia.org/w/api.php?action=query&titles=$encodedTitle" +
                        "&prop=pageimages|images|info|description&inprop=url&pithumbsize=500&imlimit=14&format=json",
                )
                .header("Accept", "application/json")
                .header("User-Agent", "TeyrinCompanion/1.5 (https://teyrin.app)")
                .get()
                .build()
            val pageObj = client.newCall(pageReq).execute().use { res ->
                if (!res.isSuccessful) return@use null
                val root = json.parseToJsonElement(res.body?.string().orEmpty()).jsonObject
                root["query"]?.jsonObject?.get("pages")?.jsonObject?.values?.firstOrNull()?.jsonObject
            } ?: return@runCatching null

            val desc = pageObj["description"]?.jsonPrimitive?.contentOrNull.orEmpty()
            if (desc.isNotBlank() &&
                WIKIPEDIA_BIOGRAPHY_DESC_REGEX.containsMatchIn(desc) &&
                !WIKIPEDIA_PLACE_DESC_REGEX.containsMatchIn(desc)
            ) {
                return@runCatching null
            }
            val articleUrl = pageObj["fullurl"]?.jsonPrimitive?.contentOrNull
                ?.takeIf { MobileCloudResearch.isSafePublicHttpsUrl(it) }
                ?: "https://en.wikipedia.org/wiki/${java.net.URLEncoder.encode(articleTitle.replace(' ', '_'), "UTF-8")}"

            val items = mutableListOf<CloudSearchImageItem>()
            val seen = mutableSetOf<String>()
            fun addSafeWikimedia(rawUrl: String?, alt: String) {
                val url = rawUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return
                if (WIKIMEDIA_BLOCKED_EXT_REGEX.containsMatchIn(url)) return
                val host = runCatching { java.net.URI(url).host?.lowercase() }.getOrNull() ?: return
                if (host != "upload.wikimedia.org" && host != "thumb.wikimedia.org") return
                if (!url.startsWith("https://", ignoreCase = true)) return
                if (!seen.add(url) || items.size >= 6) return
                items.add(
                    CloudSearchImageItem(
                        url = url,
                        alt = alt.ifBlank { articleTitle },
                        sourceTitle = articleTitle,
                        sourceUrl = articleUrl,
                        attribution = "Wikipedia · Wikimedia Commons",
                    ),
                )
            }

            addSafeWikimedia(
                pageObj["thumbnail"]?.jsonObject?.get("source")?.jsonPrimitive?.contentOrNull,
                articleTitle,
            )

            val fileTitles = pageObj["images"]?.jsonArray.orEmpty()
                .mapNotNull { it.jsonObject["title"]?.jsonPrimitive?.contentOrNull?.trim() }
                .filter { title ->
                    title.startsWith("File:") &&
                        !WIKIMEDIA_BLOCKED_EXT_REGEX.containsMatchIn(title) &&
                        !WIKIMEDIA_NON_PHOTO_TITLE_REGEX.containsMatchIn(title)
                }
                .take(8)

            if (fileTitles.isNotEmpty() && items.size < 6) {
                val encodedFiles = java.net.URLEncoder.encode(fileTitles.joinToString("|"), "UTF-8")
                val infoReq = Request.Builder()
                    .url(
                        "https://en.wikipedia.org/w/api.php?action=query&titles=$encodedFiles" +
                            "&prop=imageinfo&iiprop=url|size|mime&iiurlwidth=500&format=json",
                    )
                    .header("Accept", "application/json")
                    .header("User-Agent", "TeyrinCompanion/1.5 (https://teyrin.app)")
                    .get()
                    .build()
                client.newCall(infoReq).execute().use { res ->
                    if (!res.isSuccessful) return@use
                    val root = json.parseToJsonElement(res.body?.string().orEmpty()).jsonObject
                    val pages = root["query"]?.jsonObject?.get("pages")?.jsonObject ?: return@use
                    for (filePageEl in pages.values) {
                        if (items.size >= 6) break
                        val filePage = filePageEl.jsonObject
                        val info = filePage["imageinfo"]?.jsonArray?.firstOrNull()?.jsonObject ?: continue
                        val mime = info["mime"]?.jsonPrimitive?.contentOrNull?.lowercase().orEmpty()
                        if (mime !in setOf("image/jpeg", "image/png", "image/webp")) continue
                        val width = info["width"]?.jsonPrimitive?.intOrNull
                        val height = info["height"]?.jsonPrimitive?.intOrNull
                        if (width != null && height != null && (width < 320 || height < 200)) continue
                        val thumbUrl = info["thumburl"]?.jsonPrimitive?.contentOrNull
                            ?: info["url"]?.jsonPrimitive?.contentOrNull
                        val cleanAlt = filePage["title"]?.jsonPrimitive?.contentOrNull
                            ?.replace(Regex("^File:", RegexOption.IGNORE_CASE), "")
                            ?.replace(Regex("\\.[a-z0-9]+$", RegexOption.IGNORE_CASE), "")
                            ?.replace(Regex("[_-]+"), " ")
                            ?.trim()
                            .orEmpty()
                            .ifBlank { articleTitle }
                        addSafeWikimedia(thumbUrl, cleanAlt)
                    }
                }
            }

            if (items.isEmpty()) null else WikimediaPlaceGalleryResult(title = articleTitle, images = items)
        }.getOrNull()
    }

    override suspend fun fetchWikimediaGeneralPhoto(
        subject: String,
    ): CloudSearchImageItem? = withContext(Dispatchers.IO) {
        val cleanSubject = subject.replace(Regex("\\s+"), " ").trim().take(60)
        if (cleanSubject.length < 2) return@withContext null
        val shortClient = httpClient.newBuilder()
            .callTimeout(1_400, java.util.concurrent.TimeUnit.MILLISECONDS)
            .connectTimeout(1_100, java.util.concurrent.TimeUnit.MILLISECONDS)
            .readTimeout(1_100, java.util.concurrent.TimeUnit.MILLISECONDS)
            .build()
        fetchWikimediaPlaceGalleryInternal(cleanSubject, shortClient)?.images?.firstOrNull()?.let { return@withContext it }
        runCatching {
            val encodedSearch = java.net.URLEncoder.encode(cleanSubject, "UTF-8")
            val commonsReq = Request.Builder()
                .url(
                    "https://commons.wikimedia.org/w/api.php?action=query&generator=search" +
                        "&gsrnamespace=6&gsrsearch=$encodedSearch&gsrlimit=6" +
                        "&prop=imageinfo&iiprop=url|size|mime&iiurlwidth=500&format=json",
                )
                .header("Accept", "application/json")
                .header("User-Agent", "TeyrinCompanion/1.5 (https://teyrin.app)")
                .get()
                .build()
            shortClient.newCall(commonsReq).execute().use { res ->
                if (!res.isSuccessful) return@use null
                val root = json.parseToJsonElement(res.body?.string().orEmpty()).jsonObject
                val pages = root["query"]?.jsonObject?.get("pages")?.jsonObject ?: return@use null
                for (filePageEl in pages.values) {
                    val filePage = filePageEl.jsonObject
                    val title = filePage["title"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                    if (!title.startsWith("File:") ||
                        WIKIMEDIA_BLOCKED_EXT_REGEX.containsMatchIn(title) ||
                        WIKIMEDIA_NON_PHOTO_TITLE_REGEX.containsMatchIn(title)
                    ) {
                        continue
                    }
                    val info = filePage["imageinfo"]?.jsonArray?.firstOrNull()?.jsonObject ?: continue
                    val mime = info["mime"]?.jsonPrimitive?.contentOrNull?.lowercase().orEmpty()
                    if (mime !in setOf("image/jpeg", "image/png", "image/webp")) continue
                    val width = info["width"]?.jsonPrimitive?.intOrNull
                    val height = info["height"]?.jsonPrimitive?.intOrNull
                    if (width != null && height != null && (width < 240 || height < 160)) continue
                    val rawUrl = info["thumburl"]?.jsonPrimitive?.contentOrNull
                        ?: info["url"]?.jsonPrimitive?.contentOrNull
                        ?: continue
                    val uri = runCatching { java.net.URI(rawUrl.trim()) }.getOrNull() ?: continue
                    if (!uri.scheme.equals("https", ignoreCase = true) ||
                        uri.host?.lowercase() !in setOf("upload.wikimedia.org", "thumb.wikimedia.org") ||
                        uri.userInfo != null ||
                        uri.rawQuery != null
                    ) {
                        continue
                    }
                    val cleanAlt = title
                        .replace(Regex("^File:", RegexOption.IGNORE_CASE), "")
                        .replace(Regex("\\.[a-z0-9]+$", RegexOption.IGNORE_CASE), "")
                        .replace(Regex("[_-]+"), " ")
                        .trim()
                        .ifBlank { cleanSubject }
                    val sourceUrl = info["descriptionurl"]?.jsonPrimitive?.contentOrNull
                        ?.takeIf { MobileCloudResearch.isSafePublicHttpsUrl(it) }
                        ?: "https://commons.wikimedia.org/wiki/${java.net.URLEncoder.encode(title.replace(' ', '_'), "UTF-8")}"
                    return@use CloudSearchImageItem(
                        url = rawUrl.trim(),
                        alt = cleanAlt.take(160),
                        sourceTitle = cleanAlt.take(120),
                        sourceUrl = sourceUrl,
                        attribution = "Wikimedia Commons",
                    )
                }
                null
            }
        }.getOrNull()
    }

    override suspend fun issueDesktopActivationCode(
        billingUrl: String,
        licence: String,
    ): IssuedActivationCode = withContext(Dispatchers.IO) {
        val payload = buildJsonObject { put("licence", licence) }.toString()
        val req = Request.Builder()
            .url("${billingUrl.trimEnd('/')}/v1/activation-codes")
            .post(payload.toRequestBody(jsonMediaType))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw IOException(extractErrorMessage(text, "Could not create a desktop activation code (${res.code})."))
            }
            val obj = json.parseToJsonElement(text).jsonObject
            val code = obj["code"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                ?: throw IOException("Activation code missing in response.")
            val expiresAt = obj["expiresAt"]?.jsonPrimitive?.longOrNull ?: 0L
            IssuedActivationCode(code = code, expiresAt = expiresAt)
        }
    }

    override suspend fun issueDeviceTransferCode(
        billingUrl: String,
        licence: String,
    ): IssuedDeviceTransferCode = withContext(Dispatchers.IO) {
        val payload = buildJsonObject { put("licence", licence) }.toString()
        val req = Request.Builder()
            .url("${billingUrl.trimEnd('/')}/v1/store/device-transfer-code")
            .header("Authorization", "Bearer $licence")
            .post(payload.toRequestBody(jsonMediaType))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw IOException(extractErrorMessage(text, "Could not create a device transfer code (${res.code})."))
            }
            val obj = json.parseToJsonElement(text).jsonObject
            val code = obj["transferCode"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                ?: throw IOException("Transfer code missing in response.")
            val expiresAt = obj["expiresAt"]?.jsonPrimitive?.longOrNull ?: 0L
            IssuedDeviceTransferCode(transferCode = code, expiresAt = expiresAt)
        }
    }

    override suspend fun verifyGooglePlayPurchase(
        billingUrl: String,
        purchaseToken: String,
        productId: String,
        deviceId: String,
        deviceName: String,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?,
        reclaimDevice: Boolean,
    ): StorePurchaseVerificationResult = withContext(Dispatchers.IO) {
        val payload = buildJsonObject {
            put("purchaseToken", purchaseToken)
            put("productId", productId)
            put("deviceId", deviceId)
            put("deviceName", deviceName.take(80))
            appAccountToken?.trim()?.takeIf { it.isNotEmpty() }?.let { put("appAccountToken", it) }
            accountSecret?.trim()?.takeIf { it.length >= 16 }?.let { put("accountSecret", it) }
            transferCode?.trim()?.takeIf { it.isNotEmpty() }?.let { put("transferCode", it.uppercase()) }
            if (reclaimDevice) put("reclaimDevice", true)
        }.toString()
        val req = Request.Builder()
            .url("${billingUrl.trimEnd('/')}/v1/store/google/verify")
            .post(payload.toRequestBody(jsonMediaType))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw DirectApiHttpException(
                    statusCode = res.code,
                    errorCode = extractErrorCode(text),
                    message = extractErrorMessage(text, "Google Play purchase verification failed (${res.code})."),
                )
            }
            parseStoreVerificationResponse(text, fallbackProductId = productId)
        }
    }

    override suspend fun restoreGooglePlayPurchases(
        billingUrl: String,
        purchases: List<Pair<String, String>>,
        deviceId: String,
        deviceName: String,
        appAccountToken: String?,
        accountSecret: String?,
        transferCode: String?,
        reclaimDevice: Boolean,
    ): StorePurchaseVerificationResult = withContext(Dispatchers.IO) {
        val payload = buildJsonObject {
            put("store", "google")
            put("deviceId", deviceId)
            put("deviceName", deviceName.take(80))
            appAccountToken?.trim()?.takeIf { it.isNotEmpty() }?.let { put("appAccountToken", it) }
            accountSecret?.trim()?.takeIf { it.length >= 16 }?.let { put("accountSecret", it) }
            transferCode?.trim()?.takeIf { it.isNotEmpty() }?.let { put("transferCode", it.uppercase()) }
            if (reclaimDevice) put("reclaimDevice", true)
            put(
                "purchases",
                buildJsonArray {
                    purchases.forEach { (token, productId) ->
                        add(
                            buildJsonObject {
                                put("purchaseToken", token)
                                put("productId", productId)
                            },
                        )
                    }
                },
            )
        }.toString()
        val req = Request.Builder()
            .url("${billingUrl.trimEnd('/')}/v1/store/restore")
            .post(payload.toRequestBody(jsonMediaType))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw DirectApiHttpException(
                    statusCode = res.code,
                    errorCode = extractErrorCode(text),
                    message = extractErrorMessage(text, "Could not restore Google Play purchases (${res.code})."),
                )
            }
            parseStoreVerificationResponse(text, fallbackProductId = null)
        }
    }

    private fun parseStoreVerificationResponse(
        raw: String,
        fallbackProductId: String?,
    ): StorePurchaseVerificationResult {
        val obj = json.parseToJsonElement(raw).jsonObject
        val licence = obj["licence"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
            ?: throw IOException("Verification response did not include a licence.")
        val claims = parseLicenceClaims(licence)
        val sub = obj["subscription"] as? JsonObject
        val planId = sub?.get("plan")?.jsonPrimitive?.contentOrNull ?: claims?.plan ?: "cloud_sync"
        val planName = planDisplayName(planId)
        val paidThrough = sub?.get("paidThrough")?.jsonPrimitive?.longOrNull ?: claims?.paidThrough ?: 0L
        val productId = sub?.get("productId")?.jsonPrimitive?.contentOrNull ?: fallbackProductId
        return StorePurchaseVerificationResult(
            licence = licence,
            planId = planId,
            planName = planName,
            paidThrough = paidThrough,
            productId = productId,
        )
    }

    override suspend fun generateImage(
        billingUrl: String,
        authToken: String,
        prompt: String,
        aspectRatio: String,
        model: String,
    ): GeneratedImageResult = withContext(Dispatchers.IO) {
        val normalizedRatio = aspectRatio.trim().takeIf { it in ALLOWED_IMAGE_ASPECT_RATIOS } ?: "1:1"
        val normalizedModel = model.trim().takeIf { it in setOf("flux-schnell", "flux-dev") } ?: "flux-schnell"
        val payload = buildJsonObject {
            put("prompt", prompt.trim().take(2_000))
            put("aspectRatio", normalizedRatio)
            put("model", normalizedModel)
        }.toString()
        val req = Request.Builder()
            .url("${billingUrl.trimEnd('/')}/v1/images")
            .header("Authorization", "Bearer $authToken")
            .post(payload.toRequestBody(jsonMediaType))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw DirectApiHttpException(
                    statusCode = res.code,
                    errorCode = extractErrorCode(text),
                    message = extractErrorMessage(text, "Could not generate image (${res.code})."),
                )
            }
            val obj = json.parseToJsonElement(text).jsonObject
            val id = obj["id"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                ?: "img_${System.currentTimeMillis()}"
            val resModel = obj["model"]?.jsonPrimitive?.contentOrNull ?: normalizedModel
            val mimeType = obj["mimeType"]?.jsonPrimitive?.contentOrNull?.takeIf { it.startsWith("image/") }
                ?: "image/png"
            val imageBase64 = obj["imageBase64"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                ?: throw IOException("Generated image data was missing from the response.")
            val width = obj["width"]?.jsonPrimitive?.intOrNull ?: 1024
            val height = obj["height"]?.jsonPrimitive?.intOrNull ?: 1024
            val costMicroUsd = (obj["usage"] as? JsonObject)
                ?.get("costMicroUsd")?.jsonPrimitive?.longOrNull ?: 0L
            GeneratedImageResult(
                id = id,
                model = resModel,
                mimeType = mimeType,
                imageBase64 = imageBase64,
                width = width,
                height = height,
                costMicroUsd = costMicroUsd,
            )
        }
    }

    override suspend fun synthesizeSpeech(
        billingUrl: String,
        authToken: String,
        text: String,
        voice: String,
        format: String,
    ): ByteArray = withContext(Dispatchers.IO) {
        val cleanText = text.trim().take(4_000)
        require(cleanText.isNotEmpty()) { "Speech text cannot be empty." }
        val safeFormat = if (format.equals("wav", ignoreCase = true)) "wav" else "mp3"
        val payload = buildJsonObject {
            put("text", cleanText)
            put("voice", voice.trim().ifBlank { "bf_emma" })
            put("format", safeFormat)
        }.toString()
        val req = Request.Builder()
            .url("${billingUrl.trimEnd('/')}/v1/audio/speech")
            .header("Authorization", "Bearer $authToken")
            .post(payload.toRequestBody(jsonMediaType))
            .build()
        // Past this, the phone's own voice is the better answer.
        val quick = httpClient.newBuilder().callTimeout(8, java.util.concurrent.TimeUnit.SECONDS).build()
        quick.newCall(req).execute().use { res ->
            if (!res.isSuccessful) {
                val errBody = res.body?.string().orEmpty()
                throw DirectApiHttpException(
                    statusCode = res.code,
                    errorCode = extractErrorCode(errBody),
                    message = extractErrorMessage(errBody, "Cloud voice synthesis failed (${res.code})."),
                )
            }
            val bytes = res.body?.bytes() ?: ByteArray(0)
            if (bytes.isEmpty()) {
                throw IOException("Cloud voice returned empty audio.")
            }
            bytes
        }
    }

    override suspend fun extractMemoriesJson(
        providerId: String,
        modelId: String,
        systemPrompt: String,
        userPrompt: String,
        billingUrl: String,
        authToken: String,
    ): String? {
        val (smallProvider, smallModel) = MemoryExtractionPolicy.pickSmallExtractionModel(providerId, modelId)
        return runCatching {
            streamTurnWithTools(
                providerId = smallProvider,
                modelId = smallModel,
                messages = listOf(DirectChatTurn(role = "user", content = userPrompt)),
                systemPrompt = systemPrompt,
                tools = emptyList(),
                billingUrl = billingUrl,
                authToken = authToken,
                onCallCreated = {},
                onDelta = {},
            ).text.takeIf { it.isNotBlank() }
        }.getOrNull()
    }

    private fun extractErrorCode(raw: String): String? {
        val root = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return null
        return (root["error"] as? JsonPrimitive)?.contentOrNull
            ?: (root["error"] as? JsonObject)?.get("code")?.jsonPrimitive?.contentOrNull
    }

    override suspend fun streamReply(
        providerId: String,
        modelId: String,
        messages: List<DirectChatTurn>,
        systemPrompt: String?,
        billingUrl: String,
        authToken: String,
        onCallCreated: (Call) -> Unit,
        onDelta: (String) -> Unit,
    ): String {
        val step = streamTurnWithTools(
            providerId = providerId,
            modelId = modelId,
            messages = messages,
            systemPrompt = systemPrompt,
            tools = emptyList(),
            billingUrl = billingUrl,
            authToken = authToken,
            onCallCreated = onCallCreated,
            onDelta = onDelta,
        )
        val result = step.text.trim()
        if (result.isEmpty()) {
            throw IOException("The model returned an empty reply.")
        }
        return result
    }

    override suspend fun streamTurnWithTools(
        providerId: String,
        modelId: String,
        messages: List<DirectChatTurn>,
        systemPrompt: String?,
        tools: List<DirectToolDefinition>,
        billingUrl: String,
        authToken: String,
        onCallCreated: (Call) -> Unit,
        onDelta: (String) -> Unit,
    ): DirectModelStepResult = withContext(Dispatchers.IO) {
        val request = buildStreamingRequest(
            providerId = providerId,
            modelId = modelId,
            messages = messages,
            systemPrompt = systemPrompt,
            tools = tools,
            billingUrl = billingUrl,
            authToken = authToken,
        )
        val call = httpClient.newCall(request)
        onCallCreated(call)
        val accumulator = SseTurnAccumulator(providerId)
        try {
            call.execute().use { res ->
                if (!res.isSuccessful) {
                    val errText = res.body?.string().orEmpty()
                    throw IOException(
                        extractErrorMessage(
                            errText,
                            "The model returned an error (${res.code}).",
                        ),
                    )
                }
                val contentType = res.header("Content-Type").orEmpty().lowercase()
                val body = res.body ?: throw IOException("Empty response from model.")
                if (!contentType.contains("text/event-stream")) {
                    val raw = body.string()
                    val parsed = parseNonStreamingStep(providerId, raw)
                    if (parsed.text.isBlank() && parsed.toolCalls.isEmpty()) {
                        throw IOException("The model returned an empty reply.")
                    }
                    if (parsed.text.isNotEmpty() && parsed.toolCalls.isEmpty()) {
                        onDelta(parsed.text)
                    }
                    return@withContext parsed
                }
                val reader = body.charStream().buffered()
                while (true) {
                    val line = reader.readLine() ?: break
                    if (!line.startsWith("data:")) continue
                    val data = line.removePrefix("data:").trim()
                    if (data.isEmpty() || data == "[DONE]") continue
                    val textDelta = accumulator.consumeJsonLine(data)
                    if (!textDelta.isNullOrEmpty() && !accumulator.hasAnyToolCallStarted()) {
                        onDelta(textDelta)
                    }
                }
            }
        } catch (err: IOException) {
            if (call.isCanceled()) throw CancellationException("Stopped.")
            throw err
        }
        val step = accumulator.buildResult()
        if (step.text.isBlank() && step.toolCalls.isEmpty()) {
            throw IOException("The model returned an empty reply.")
        }
        step
    }

    private fun buildStreamingRequest(
        providerId: String,
        modelId: String,
        messages: List<DirectChatTurn>,
        systemPrompt: String?,
        tools: List<DirectToolDefinition>,
        billingUrl: String,
        authToken: String,
    ): Request {
        val sanitizedMessages = sanitizeRequestTurns(messages)
        val payload = buildTurnRequestJson(
            providerId = providerId,
            modelId = modelId,
            messages = sanitizedMessages,
            systemPrompt = systemPrompt,
            tools = tools,
        ).toString()
        return when (providerId) {
            "anthropic" -> Request.Builder()
                .url("https://api.anthropic.com/v1/messages")
                .post(payload.toRequestBody(jsonMediaType))
                .header("x-api-key", authToken)
                .header("anthropic-version", "2023-06-01")
                .header("Accept", "text/event-stream")
                .build()
            "google" -> Request.Builder()
                .url("https://generativelanguage.googleapis.com/v1beta/models/$modelId:streamGenerateContent?alt=sse")
                .post(payload.toRequestBody(jsonMediaType))
                .header("x-goog-api-key", authToken)
                .header("Accept", "text/event-stream")
                .build()
            else -> {
                val endpoint = when (providerId) {
                    "teyrin" -> "${billingUrl.trimEnd('/')}/v1/chat/completions"
                    "openai" -> "https://api.openai.com/v1/chat/completions"
                    "mistral" -> "https://api.mistral.ai/v1/chat/completions"
                    "deepseek" -> "https://api.deepseek.com/chat/completions"
                    "openrouter" -> "https://openrouter.ai/api/v1/chat/completions"
                    else -> throw IllegalArgumentException("Unsupported direct mobile provider: $providerId")
                }
                Request.Builder()
                    .url(endpoint)
                    .post(payload.toRequestBody(jsonMediaType))
                    .header("Authorization", "Bearer $authToken")
                    .header("Accept", "text/event-stream")
                    .apply {
                        if (providerId == "openrouter") {
                            header("HTTP-Referer", "https://teyrin.app")
                            header("X-Title", "Teyrin")
                        }
                    }
                    .build()
            }
        }
    }

    private fun extractErrorMessage(raw: String, fallback: String): String {
        val root = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return fallback
        val errObj = root["error"] as? JsonObject
        val msg = errObj?.get("message")?.jsonPrimitive?.contentOrNull
            ?: root["message"]?.jsonPrimitive?.contentOrNull
            ?: (root["error"] as? JsonPrimitive)?.contentOrNull
        return msg?.take(220)?.takeIf { it.isNotBlank() } ?: fallback
    }

    private class PendingToolCallBuilder(
        var id: String = "",
        var name: String = "",
        val argsBuf: StringBuilder = StringBuilder(),
        var parsedArgs: JsonObject? = null,
    )

    internal class SseTurnAccumulator(
        private val providerId: String,
    ) {
        private val textBuf = StringBuilder()
        private val openAiTools = LinkedHashMap<Int, PendingToolCallBuilder>()
        private val anthropicTools = LinkedHashMap<Int, PendingToolCallBuilder>()
        private val geminiTools = mutableListOf<DirectToolCall>()
        private var finishReason: String? = null

        fun hasAnyToolCallStarted(): Boolean =
            openAiTools.isNotEmpty() || anthropicTools.isNotEmpty() || geminiTools.isNotEmpty()

        fun consumeJsonLine(jsonLine: String): String? {
            val root = runCatching { parserJson.parseToJsonElement(jsonLine).jsonObject }.getOrNull()
                ?: return null
            return when (providerId) {
                "anthropic" -> consumeAnthropicEvent(root)
                "google" -> consumeGeminiEvent(root)
                else -> consumeOpenAiEvent(root)
            }
        }

        private fun consumeOpenAiEvent(root: JsonObject): String? {
            val choice = root["choices"]?.jsonArray?.firstOrNull()?.jsonObject ?: return null
            choice["finish_reason"]?.jsonPrimitive?.contentOrNull?.let { finishReason = it }
            val delta = choice["delta"] as? JsonObject
            val msg = choice["message"] as? JsonObject
            val toolCallsArr = (delta?.get("tool_calls") ?: msg?.get("tool_calls")) as? JsonArray
            if (toolCallsArr != null) {
                for ((fallbackIdx, el) in toolCallsArr.withIndex()) {
                    val tc = el as? JsonObject ?: continue
                    val idx = tc["index"]?.jsonPrimitive?.intOrNull ?: fallbackIdx
                    val builder = openAiTools.getOrPut(idx) { PendingToolCallBuilder() }
                    tc["id"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }?.let { builder.id = it }
                    val fn = tc["function"] as? JsonObject
                    fn?.get("name")?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }?.let {
                        builder.name = if (builder.name.isEmpty()) it else builder.name + it
                    }
                    fn?.get("arguments")?.jsonPrimitive?.contentOrNull?.let {
                        builder.argsBuf.append(it)
                    }
                }
            }
            val textDelta = delta?.get("content")?.jsonPrimitive?.contentOrNull
                ?: msg?.get("content")?.jsonPrimitive?.contentOrNull
            if (!textDelta.isNullOrEmpty()) {
                textBuf.append(textDelta)
                return textDelta
            }
            return null
        }

        private fun consumeAnthropicEvent(root: JsonObject): String? {
            val type = root["type"]?.jsonPrimitive?.contentOrNull ?: return null
            when (type) {
                "content_block_start" -> {
                    val idx = root["index"]?.jsonPrimitive?.intOrNull ?: anthropicTools.size
                    val block = root["content_block"] as? JsonObject ?: return null
                    if (block["type"]?.jsonPrimitive?.contentOrNull == "tool_use") {
                        val id = block["id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                        val name = block["name"]?.jsonPrimitive?.contentOrNull.orEmpty()
                        val inputObj = block["input"] as? JsonObject
                        val builder = PendingToolCallBuilder(
                            id = id,
                            name = name,
                            parsedArgs = inputObj?.takeIf { it.isNotEmpty() },
                        )
                        anthropicTools[idx] = builder
                    }
                }
                "content_block_delta" -> {
                    val delta = root["delta"] as? JsonObject ?: return null
                    val deltaType = delta["type"]?.jsonPrimitive?.contentOrNull
                    if (deltaType == "text_delta" || deltaType == null) {
                        val text = delta["text"]?.jsonPrimitive?.contentOrNull
                        if (!text.isNullOrEmpty()) {
                            textBuf.append(text)
                            return text
                        }
                    } else if (deltaType == "input_json_delta") {
                        val idx = root["index"]?.jsonPrimitive?.intOrNull ?: return null
                        val partial = delta["partial_json"]?.jsonPrimitive?.contentOrNull.orEmpty()
                        anthropicTools[idx]?.argsBuf?.append(partial)
                    }
                }
                "message_delta" -> {
                    (root["delta"] as? JsonObject)?.get("stop_reason")?.jsonPrimitive?.contentOrNull?.let {
                        finishReason = it
                    }
                }
            }
            return null
        }

        private fun consumeGeminiEvent(root: JsonObject): String? {
            val candidate = root["candidates"]?.jsonArray?.firstOrNull()?.jsonObject ?: return null
            candidate["finishReason"]?.jsonPrimitive?.contentOrNull?.let { finishReason = it }
            val parts = candidate["content"]?.jsonObject?.get("parts")?.jsonArray ?: return null
            val chunkText = StringBuilder()
            for (partEl in parts) {
                val part = partEl as? JsonObject ?: continue
                part["text"]?.jsonPrimitive?.contentOrNull?.let {
                    if (it.isNotEmpty()) {
                        textBuf.append(it)
                        chunkText.append(it)
                    }
                }
                val fnCall = part["functionCall"] as? JsonObject
                if (fnCall != null) {
                    val name = fnCall["name"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    if (name.isNotBlank()) {
                        val args = (fnCall["args"] as? JsonObject) ?: JsonObject(emptyMap())
                        geminiTools.add(
                            DirectToolCall(
                                id = "gemini_call_${geminiTools.size + 1}",
                                name = name,
                                arguments = args,
                                rawArguments = args.toString(),
                            ),
                        )
                    }
                }
            }
            return chunkText.toString().takeIf { it.isNotEmpty() }
        }

        fun buildResult(): DirectModelStepResult {
            val calls = when (providerId) {
                "anthropic" -> anthropicTools.values.mapIndexedNotNull { idx, b ->
                    if (b.name.isBlank()) return@mapIndexedNotNull null
                    val raw = b.argsBuf.toString().trim()
                    val args = if (raw.isNotEmpty()) {
                        runCatching { parserJson.parseToJsonElement(raw).jsonObject }.getOrDefault(JsonObject(emptyMap()))
                    } else {
                        b.parsedArgs ?: JsonObject(emptyMap())
                    }
                    DirectToolCall(
                        id = b.id.ifBlank { "toolu_${idx + 1}" },
                        name = b.name,
                        arguments = args,
                        rawArguments = if (raw.isNotEmpty()) raw else args.toString(),
                    )
                }
                "google" -> geminiTools.toList()
                else -> openAiTools.entries.sortedBy { it.key }.mapIndexedNotNull { idx, (_, b) ->
                    if (b.name.isBlank()) return@mapIndexedNotNull null
                    val raw = b.argsBuf.toString().trim()
                    val args = if (raw.isNotEmpty()) {
                        runCatching { parserJson.parseToJsonElement(raw).jsonObject }.getOrDefault(JsonObject(emptyMap()))
                    } else {
                        JsonObject(emptyMap())
                    }
                    DirectToolCall(
                        id = b.id.ifBlank { "call_${idx + 1}" },
                        name = b.name,
                        arguments = args,
                        rawArguments = if (raw.isNotEmpty()) raw else args.toString(),
                    )
                }
            }
            return DirectModelStepResult(
                text = textBuf.toString(),
                toolCalls = calls,
                finishReason = finishReason,
            )
        }
    }

    companion object {
        const val DEFAULT_BILLING_URL = "https://billing.teyrin.app"
        const val DEFAULT_SYNC_URL = "https://sync.teyrin.app"
        const val DIRECT_MODEL_PREFIX = "direct:"

        val ALLOWED_IMAGE_ASPECT_RATIOS: Set<String> = setOf("1:1", "4:3", "3:4", "16:9", "9:16")
        val PAID_MEDIA_PLAN_IDS: Set<String> = setOf("professional", "pro", "business", "max", "team")

        fun isPaidMediaPlan(planId: String?, licenceToken: String?): Boolean =
            !licenceToken.isNullOrBlank() &&
                planId?.trim()?.lowercase() in PAID_MEDIA_PLAN_IDS

        private val parserJson = Json { ignoreUnknownKeys = true }

        private val WIKIMEDIA_BLOCKED_EXT_REGEX = Regex(
            """\.(?:svg|ogg|ogv|webm|pdf|tif|tiff)(?:[?#].*)?$""",
            RegexOption.IGNORE_CASE,
        )
        private val WIKIMEDIA_NON_PHOTO_TITLE_REGEX = Regex(
            """\b(?:map|locator|flag|coat[_ ]of[_ ]arms|logo|icon|emblem|crest|seal|diagram|chart|plan|route|blank|stub|commons-logo|wiki|portrait|signature|badge|symbol|os[_ ]map|geograph[_ ]grid)\b""",
            RegexOption.IGNORE_CASE,
        )
        private val WIKIPEDIA_BIOGRAPHY_DESC_REGEX = Regex(
            """\b(?:born\s+\d{4}|politician|actor|actress|singer|songwriter|musician|footballer|cricketer|rugby|athlete|swimmer|author|novelist|poet|journalist|presenter|broadcaster|businessperson|entrepreneur|comedian|scientist|professor|bishop|lawyer|judge|artist|painter|sculptor|composer|director|playwright|historian|model)\b""",
            RegexOption.IGNORE_CASE,
        )
        private val WIKIPEDIA_PLACE_DESC_REGEX = Regex(
            """\b(?:estate|house|hall|manor|castle|museum|park|garden|woodland|abbey|cathedral|palace|ruins|landmark|attraction|village|town|city|beach|coast|forest|reserve|valley|gorge|waterfall|island|hill|mountain|lake|reservoir|property|trust|heritage|site|monument|bridge|pier|zoo|aquarium|farm)\b""",
            RegexOption.IGNORE_CASE,
        )

        val SUPPORTED_MOBILE_BYOK_PROVIDERS: List<Pair<String, String>> = listOf(
            "openai" to "OpenAI",
            "anthropic" to "Anthropic",
            "mistral" to "Mistral AI",
            "deepseek" to "DeepSeek",
            "google" to "Google Gemini",
            "openrouter" to "OpenRouter",
        )

        internal fun inferPreferredCountryCode(
            locationQuery: String,
            approxLat: Double?,
            approxLon: Double?,
            localeCountry: String = java.util.Locale.getDefault().country,
            timeZoneId: String = java.util.TimeZone.getDefault().id,
            explicitCountryOverride: String? = null,
        ): String? {
            val lower = locationQuery.lowercase().trim()
            if (Regex(",\\s*wa$").containsMatchIn(lower)) {
                val cleanedOverride = explicitCountryOverride?.trim()?.uppercase()
                if (cleanedOverride == "AU" || cleanedOverride == "US") return cleanedOverride
                return null
            }
            val explicitPatterns = listOf(
                Regex("(?:,\\s*|\\b)(?:uk|united kingdom|england|scotland|wales|northern ireland)$") to "GB",
                Regex(",\\s*gb$") to "GB",
                Regex("(?:,\\s*|\\b)(?:us|usa|united states)$") to "US",
                Regex(",\\s*(?:pa|ma|nc|tx|ny|fl|va|oh|il|ga|nj|mi|az|mn|tn|md|ut|nv|wi|co|al|ms|ky|la|sc|ct|mo|ia|ks|ok|nm|id|mt|wy|nd|sd|ne|ar|vt|nh|ri|ak|hi|dc|or|me)$") to "US",
                Regex("(?:,\\s*|\\b)france$") to "FR",
                Regex(",\\s*fr$") to "FR",
                Regex("(?:,\\s*|\\b)spain$") to "ES",
                Regex(",\\s*es$") to "ES",
                Regex("(?:,\\s*|\\b)germany$") to "DE",
                Regex(",\\s*de$") to "DE",
                Regex("(?:,\\s*|\\b)italy$") to "IT",
                Regex(",\\s*it$") to "IT",
                Regex("(?:,\\s*|\\b)ireland$") to "IE",
                Regex(",\\s*ie$") to "IE",
                Regex("(?:,\\s*|\\b)canada$") to "CA",
                Regex(",\\s*(?:on|bc|qc|ab|mb|sk|ns|nb)$") to "CA",
                Regex("(?:,\\s*|\\b)australia$") to "AU",
                Regex(",\\s*(?:au|nsw|vic|qld|tas|act|nt)$") to "AU",
                Regex("(?:,\\s*|\\b)new zealand$") to "NZ",
                Regex(",\\s*nz$") to "NZ",
            )
            for ((pattern, code) in explicitPatterns) {
                if (pattern.containsMatchIn(lower)) return code
            }
            val cleanedOverride = explicitCountryOverride?.trim()?.uppercase()
            if (cleanedOverride != null && cleanedOverride.length == 2 && cleanedOverride.all { it in 'A'..'Z' }) {
                return cleanedOverride
            }
            if (approxLat != null && approxLon != null &&
                approxLat in 49.8..60.9 && approxLon in -8.7..1.8
            ) {
                return "GB"
            }
            if (localeCountry.equals("GB", ignoreCase = true) || timeZoneId == "Europe/London") {
                return "GB"
            }
            return localeCountry.takeIf { it.length == 2 }?.uppercase()
        }

        private val UK_WEATHER_FALLBACKS = mapOf(
            "northumberland" to ("Alnwick" to "Northumberland, United Kingdom"),
            "county durham" to ("Durham" to "County Durham, United Kingdom"),
            "lake district" to ("Keswick" to "Lake District, United Kingdom"),
            "cornwall" to ("Truro" to "Cornwall, United Kingdom"),
            "cotswolds" to ("Cirencester" to "Cotswolds, United Kingdom"),
            "yorkshire dales" to ("Skipton" to "Yorkshire Dales, United Kingdom"),
            "north york moors" to ("Pickering" to "North York Moors, United Kingdom"),
            "peak district" to ("Bakewell" to "Peak District, United Kingdom"),
            "snowdonia" to ("Betws-y-Coed" to "Snowdonia, United Kingdom"),
            "gibside" to ("Rowlands Gill" to "Gibside, United Kingdom"),
            "cragside" to ("Rothbury" to "Cragside, United Kingdom"),
            "beamish" to ("Stanley" to "Beamish, United Kingdom"),
        )

        internal fun resolveUkWeatherFallback(
            query: String,
            preferredCountryCode: String?,
        ): Pair<String, String>? {
            if (preferredCountryCode != "GB") return null
            val norm = query.lowercase()
                .replace(Regex(",\\s*(?:uk|united kingdom|england|scotland|wales)$"), "")
                .replace(Regex("[^a-z0-9\\s]+"), " ")
                .replace(Regex("\\s+"), " ")
                .trim()
            return UK_WEATHER_FALLBACKS[norm]
        }

        internal fun filterByAmbiguousStateQualifier(
            locationQuery: String,
            results: List<JsonObject>,
        ): List<JsonObject> {
            if (results.isEmpty()) return results
            if (!Regex(",\\s*wa$", RegexOption.IGNORE_CASE).containsMatchIn(locationQuery.trim())) {
                return results
            }
            val matched = results.filter { item ->
                val cc = item["country_code"]?.jsonPrimitive?.contentOrNull?.uppercase()
                val admin1 = item["admin1"]?.jsonPrimitive?.contentOrNull?.lowercase().orEmpty()
                (cc == "AU" && admin1.contains("western australia")) ||
                    (cc == "US" && admin1.contains("washington"))
            }
            return matched.ifEmpty { results }
        }

        internal fun selectBestGeocodeResult(
            results: List<JsonObject>,
            preferredCountryCode: String?,
            approxLat: Double?,
            approxLon: Double?,
            isCountryStated: Boolean = true,
        ): JsonObject? {
            if (results.isEmpty()) return null
            fun distSq(item: JsonObject): Double {
                val lat = item["latitude"]?.jsonPrimitive?.contentOrNull?.toDoubleOrNull() ?: return Double.MAX_VALUE
                val lon = item["longitude"]?.jsonPrimitive?.contentOrNull?.toDoubleOrNull() ?: return Double.MAX_VALUE
                val refLat = approxLat ?: return Double.MAX_VALUE
                val refLon = approxLon ?: return Double.MAX_VALUE
                val dLat = lat - refLat
                val dLon = lon - refLon
                return dLat * dLat + dLon * dLon
            }
            fun population(item: JsonObject): Long =
                item["population"]?.jsonPrimitive?.contentOrNull?.toLongOrNull() ?: 0L
            fun isPreferred(item: JsonObject): Boolean = preferredCountryCode != null &&
                item["country_code"]?.jsonPrimitive?.contentOrNull.equals(preferredCountryCode, ignoreCase = true)
            // "Paris" means the city in France, even to someone in Texas.
            val famous = results.first()
            val nearby = results.filter(::isPreferred).maxOfOrNull(::population) ?: 0L
            if (!isCountryStated && population(famous) >= 500_000 && nearby * 50 < population(famous)) return famous
            return results.sortedWith(
                compareByDescending<JsonObject> { item -> isPreferred(item) }.thenBy { item -> distSq(item) }
                    .thenByDescending { item -> population(item) },
            ).firstOrNull()
        }

        internal fun buildGeocodeCandidates(rawLocation: String): List<String> {
            val clean = rawLocation.trim()
            if (clean.isEmpty()) return emptyList()
            val out = LinkedHashSet<String>()
            out.add(clean)
            val segments = clean.split(',').map { it.trim() }.filter { it.length >= 2 }
            val ignoredRegionTokens = setOf(
                "uk", "gb", "united kingdom", "england", "scotland", "wales", "northern ireland",
                "usa", "us", "united states", "canada", "australia", "new zealand",
                "france", "spain", "germany", "italy", "ireland",
            )
            if (segments.size >= 2) {
                // Try "Place, Town" without trailing country, then primary place, then non-region town/county.
                out.add(segments.take(2).joinToString(", "))
                segments.forEachIndexed { idx, seg ->
                    val lower = seg.lowercase()
                    val isTrailingShortCode = idx > 0 && seg.length <= 3 && seg.all { it.isLetter() }
                    if (lower !in ignoredRegionTokens && !isTrailingShortCode) {
                        out.add(seg)
                    }
                }
            }
            return out.toList()
        }

        internal fun sanitizeRequestTurns(messages: List<DirectChatTurn>): List<DirectChatTurn> =
            messages.map { turn ->
                if (turn.role != "assistant") {
                    turn
                } else {
                    val cleanContent = MobileCloudResearch.stripLegacyDataImages(turn.content)
                    if (cleanContent == turn.content) turn else turn.copy(content = cleanContent)
                }
            }

        internal fun buildTurnRequestJson(
            providerId: String,
            modelId: String,
            messages: List<DirectChatTurn>,
            systemPrompt: String?,
            tools: List<DirectToolDefinition>,
        ): JsonObject = when (providerId) {
            "anthropic" -> buildAnthropicPayload(modelId, messages, systemPrompt, tools)
            "google" -> buildGeminiPayload(messages, systemPrompt, tools)
            else -> buildOpenAiPayload(providerId, modelId, messages, systemPrompt, tools)
        }

        private fun buildOpenAiPayload(
            providerId: String,
            modelId: String,
            messages: List<DirectChatTurn>,
            systemPrompt: String?,
            tools: List<DirectToolDefinition>,
        ): JsonObject = buildJsonObject {
            put("model", modelId)
            put("stream", true)
            if (tools.isNotEmpty()) {
                put(
                    "tools",
                    buildJsonArray {
                        tools.forEach { tool ->
                            add(
                                buildJsonObject {
                                    put("type", "function")
                                    put(
                                        "function",
                                        buildJsonObject {
                                            put("name", tool.name)
                                            put("description", tool.description)
                                            put("parameters", tool.parametersSchema)
                                        },
                                    )
                                },
                            )
                        }
                    },
                )
                put("tool_choice", "auto")
            }
            put(
                "messages",
                buildJsonArray {
                    if (!systemPrompt.isNullOrBlank()) {
                        add(
                            buildJsonObject {
                                put("role", "system")
                                put("content", systemPrompt)
                            },
                        )
                    }
                    messages.forEach { turn ->
                        when (turn.role) {
                            "user" -> add(
                                buildJsonObject {
                                    put("role", "user")
                                    if (turn.images.isNotEmpty()) {
                                        put(
                                            "content",
                                            buildJsonArray {
                                                if (turn.content.isNotBlank()) {
                                                    add(
                                                        buildJsonObject {
                                                            put("type", "text")
                                                            put("text", turn.content)
                                                        },
                                                    )
                                                }
                                                turn.images.forEach { img ->
                                                    add(
                                                        buildJsonObject {
                                                            put("type", "image_url")
                                                            put(
                                                                "image_url",
                                                                buildJsonObject {
                                                                    put("url", "data:${img.mimeType};base64,${img.dataBase64}")
                                                                },
                                                            )
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                    } else {
                                        put("content", turn.content)
                                    }
                                },
                            )
                            "assistant" -> add(
                                buildJsonObject {
                                    put("role", "assistant")
                                    if (turn.toolCalls.isNotEmpty()) {
                                        put("content", turn.content)
                                        put(
                                            "tool_calls",
                                            buildJsonArray {
                                                turn.toolCalls.forEach { tc ->
                                                    add(
                                                        buildJsonObject {
                                                            put("id", tc.id)
                                                            put("type", "function")
                                                            put(
                                                                "function",
                                                                buildJsonObject {
                                                                    put("name", tc.name)
                                                                    put("arguments", tc.rawArguments)
                                                                },
                                                            )
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                    } else {
                                        put("content", turn.content)
                                    }
                                },
                            )
                            "tool" -> {
                                val callId = turn.toolCallId ?: return@forEach
                                add(
                                    buildJsonObject {
                                        put("role", "tool")
                                        put("tool_call_id", callId)
                                        if (providerId == "mistral" && !turn.toolName.isNullOrBlank()) {
                                            put("name", turn.toolName)
                                        }
                                        put("content", turn.content)
                                    },
                                )
                            }
                        }
                    }
                },
            )
        }

        private fun buildAnthropicPayload(
            modelId: String,
            messages: List<DirectChatTurn>,
            systemPrompt: String?,
            tools: List<DirectToolDefinition>,
        ): JsonObject = buildJsonObject {
            put("model", modelId)
            put("max_tokens", 4096)
            put("stream", true)
            if (!systemPrompt.isNullOrBlank()) put("system", systemPrompt)
            if (tools.isNotEmpty()) {
                put(
                    "tools",
                    buildJsonArray {
                        tools.forEach { tool ->
                            add(
                                buildJsonObject {
                                    put("name", tool.name)
                                    put("description", tool.description)
                                    put("input_schema", tool.parametersSchema)
                                },
                            )
                        }
                    },
                )
            }
            put(
                "messages",
                buildJsonArray {
                    var i = 0
                    while (i < messages.size) {
                        val turn = messages[i]
                        when (turn.role) {
                            "user" -> {
                                add(
                                    buildJsonObject {
                                        put("role", "user")
                                        if (turn.images.isNotEmpty()) {
                                            put(
                                                "content",
                                                buildJsonArray {
                                                    turn.images.forEach { img ->
                                                        add(
                                                            buildJsonObject {
                                                                put("type", "image")
                                                                put(
                                                                    "source",
                                                                    buildJsonObject {
                                                                        put("type", "base64")
                                                                        put("media_type", img.mimeType)
                                                                        put("data", img.dataBase64)
                                                                    },
                                                                )
                                                            },
                                                        )
                                                    }
                                                    if (turn.content.isNotBlank()) {
                                                        add(
                                                            buildJsonObject {
                                                                put("type", "text")
                                                                put("text", turn.content)
                                                            },
                                                        )
                                                    }
                                                },
                                            )
                                        } else {
                                            put("content", turn.content)
                                        }
                                    },
                                )
                                i++
                            }
                            "assistant" -> {
                                add(
                                    buildJsonObject {
                                        put("role", "assistant")
                                        if (turn.toolCalls.isNotEmpty()) {
                                            put(
                                                "content",
                                                buildJsonArray {
                                                    if (turn.content.isNotBlank()) {
                                                        add(
                                                            buildJsonObject {
                                                                put("type", "text")
                                                                put("text", turn.content)
                                                            },
                                                        )
                                                    }
                                                    turn.toolCalls.forEach { tc ->
                                                        add(
                                                            buildJsonObject {
                                                                put("type", "tool_use")
                                                                put("id", tc.id)
                                                                put("name", tc.name)
                                                                put("input", tc.arguments)
                                                            },
                                                        )
                                                    }
                                                },
                                            )
                                        } else {
                                            put("content", turn.content)
                                        }
                                    },
                                )
                                i++
                            }
                            "tool" -> {
                                // Merge consecutive tool results into a single user message per Anthropic spec.
                                val toolResults = mutableListOf<DirectChatTurn>()
                                while (i < messages.size && messages[i].role == "tool") {
                                    toolResults.add(messages[i])
                                    i++
                                }
                                add(
                                    buildJsonObject {
                                        put("role", "user")
                                        put(
                                            "content",
                                            buildJsonArray {
                                                toolResults.forEach { tr ->
                                                    val callId = tr.toolCallId ?: return@forEach
                                                    add(
                                                        buildJsonObject {
                                                            put("type", "tool_result")
                                                            put("tool_use_id", callId)
                                                            put("content", tr.content)
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                    },
                                )
                            }
                            else -> i++
                        }
                    }
                },
            )
        }

        private fun buildGeminiPayload(
            messages: List<DirectChatTurn>,
            systemPrompt: String?,
            tools: List<DirectToolDefinition>,
        ): JsonObject = buildJsonObject {
            if (!systemPrompt.isNullOrBlank()) {
                put(
                    "systemInstruction",
                    buildJsonObject {
                        put("parts", buildJsonArray { add(buildJsonObject { put("text", systemPrompt) }) })
                    },
                )
            }
            if (tools.isNotEmpty()) {
                put(
                    "tools",
                    buildJsonArray {
                        add(
                            buildJsonObject {
                                put(
                                    "functionDeclarations",
                                    buildJsonArray {
                                        tools.forEach { tool ->
                                            add(
                                                buildJsonObject {
                                                    put("name", tool.name)
                                                    put("description", tool.description)
                                                    put("parameters", tool.parametersSchema)
                                                },
                                            )
                                        }
                                    },
                                )
                            },
                        )
                    },
                )
            }
            put(
                "contents",
                buildJsonArray {
                    var i = 0
                    while (i < messages.size) {
                        val turn = messages[i]
                        when (turn.role) {
                            "user" -> {
                                add(
                                    buildJsonObject {
                                        put("role", "user")
                                        put(
                                            "parts",
                                            buildJsonArray {
                                                turn.images.forEach { img ->
                                                    add(
                                                        buildJsonObject {
                                                            put(
                                                                "inlineData",
                                                                buildJsonObject {
                                                                    put("mimeType", img.mimeType)
                                                                    put("data", img.dataBase64)
                                                                },
                                                            )
                                                        },
                                                    )
                                                }
                                                if (turn.content.isNotBlank()) {
                                                    add(buildJsonObject { put("text", turn.content) })
                                                }
                                            },
                                        )
                                    },
                                )
                                i++
                            }
                            "assistant" -> {
                                add(
                                    buildJsonObject {
                                        put("role", "model")
                                        put(
                                            "parts",
                                            buildJsonArray {
                                                if (turn.content.isNotBlank()) {
                                                    add(buildJsonObject { put("text", turn.content) })
                                                }
                                                turn.toolCalls.forEach { tc ->
                                                    add(
                                                        buildJsonObject {
                                                            put(
                                                                "functionCall",
                                                                buildJsonObject {
                                                                    put("name", tc.name)
                                                                    put("args", tc.arguments)
                                                                },
                                                            )
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                    },
                                )
                                i++
                            }
                            "tool" -> {
                                val toolResults = mutableListOf<DirectChatTurn>()
                                while (i < messages.size && messages[i].role == "tool") {
                                    toolResults.add(messages[i])
                                    i++
                                }
                                add(
                                    buildJsonObject {
                                        put("role", "user")
                                        put(
                                            "parts",
                                            buildJsonArray {
                                                toolResults.forEach { tr ->
                                                    val fnName = tr.toolName ?: "tool"
                                                    add(
                                                        buildJsonObject {
                                                            put(
                                                                "functionResponse",
                                                                buildJsonObject {
                                                                    put("name", fnName)
                                                                    put(
                                                                        "response",
                                                                        buildJsonObject {
                                                                            put("content", tr.content)
                                                                        },
                                                                    )
                                                                },
                                                            )
                                                        },
                                                    )
                                                }
                                            },
                                        )
                                    },
                                )
                            }
                            else -> i++
                        }
                    }
                },
            )
        }

        internal fun parseNonStreamingStep(providerId: String, raw: String): DirectModelStepResult {
            val root = runCatching { parserJson.parseToJsonElement(raw).jsonObject }.getOrNull()
                ?: return DirectModelStepResult("")
            return when (providerId) {
                "anthropic" -> {
                    val blocks = root["content"]?.jsonArray.orEmpty()
                    val text = blocks.mapNotNull { el ->
                        val obj = el as? JsonObject ?: return@mapNotNull null
                        if (obj["type"]?.jsonPrimitive?.contentOrNull == "text") {
                            obj["text"]?.jsonPrimitive?.contentOrNull
                        } else {
                            null
                        }
                    }.joinToString("")
                    val calls = blocks.mapIndexedNotNull { idx, el ->
                        val obj = el as? JsonObject ?: return@mapIndexedNotNull null
                        if (obj["type"]?.jsonPrimitive?.contentOrNull != "tool_use") return@mapIndexedNotNull null
                        val name = obj["name"]?.jsonPrimitive?.contentOrNull ?: return@mapIndexedNotNull null
                        val id = obj["id"]?.jsonPrimitive?.contentOrNull ?: "toolu_${idx + 1}"
                        val input = (obj["input"] as? JsonObject) ?: JsonObject(emptyMap())
                        DirectToolCall(id = id, name = name, arguments = input, rawArguments = input.toString())
                    }
                    DirectModelStepResult(text = text, toolCalls = calls)
                }
                "google" -> {
                    val acc = SseTurnAccumulator("google")
                    acc.consumeJsonLine(raw)
                    acc.buildResult()
                }
                else -> {
                    val msg = root["choices"]?.jsonArray?.firstOrNull()?.jsonObject
                        ?.get("message")?.jsonObject
                        ?: return DirectModelStepResult("")
                    val text = msg["content"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    val calls = (msg["tool_calls"] as? JsonArray).orEmpty().mapIndexedNotNull { idx, el ->
                        val obj = el as? JsonObject ?: return@mapIndexedNotNull null
                        val fn = obj["function"] as? JsonObject ?: return@mapIndexedNotNull null
                        val name = fn["name"]?.jsonPrimitive?.contentOrNull ?: return@mapIndexedNotNull null
                        val id = obj["id"]?.jsonPrimitive?.contentOrNull ?: "call_${idx + 1}"
                        val rawArgs = fn["arguments"]?.jsonPrimitive?.contentOrNull.orEmpty()
                        val parsedArgs = runCatching { parserJson.parseToJsonElement(rawArgs).jsonObject }
                            .getOrDefault(JsonObject(emptyMap()))
                        DirectToolCall(id = id, name = name, arguments = parsedArgs, rawArguments = rawArgs.ifBlank { "{}" })
                    }
                    DirectModelStepResult(text = text, toolCalls = calls)
                }
            }
        }

        fun parseSseDelta(providerId: String, jsonLine: String): String? {
            val root = runCatching { parserJson.parseToJsonElement(jsonLine).jsonObject }.getOrNull()
                ?: return null
            return when (providerId) {
                "anthropic" -> {
                    val type = root["type"]?.jsonPrimitive?.contentOrNull
                    if (type == "content_block_delta") {
                        root["delta"]?.jsonObject?.get("text")?.jsonPrimitive?.contentOrNull
                    } else {
                        null
                    }
                }
                "google" -> {
                    val parts = root["candidates"]?.jsonArray?.firstOrNull()?.jsonObject
                        ?.get("content")?.jsonObject
                        ?.get("parts")?.jsonArray
                    parts?.mapNotNull { it.jsonObject["text"]?.jsonPrimitive?.contentOrNull }
                        ?.joinToString("")
                        ?.takeIf { it.isNotEmpty() }
                }
                else -> {
                    val choice = root["choices"]?.jsonArray?.firstOrNull()?.jsonObject ?: return null
                    val delta = choice["delta"] as? JsonObject
                    delta?.get("content")?.jsonPrimitive?.contentOrNull
                        ?: (choice["message"] as? JsonObject)?.get("content")?.jsonPrimitive?.contentOrNull
                }
            }
        }

        fun parseLicenceClaims(token: String): ParsedLicenceClaims? {
            val parts = token.split('.')
            if (parts.size != 3 || parts[0] != "teyrin1") return null
            return runCatching {
                val decoded = String(Base64.getUrlDecoder().decode(parts[1]), Charsets.UTF_8)
                val obj = parserJson.parseToJsonElement(decoded).jsonObject
                ParsedLicenceClaims(
                    subscriptionId = obj["subscriptionId"]?.jsonPrimitive?.contentOrNull ?: return null,
                    deviceId = obj["deviceId"]?.jsonPrimitive?.contentOrNull ?: return null,
                    plan = obj["plan"]?.jsonPrimitive?.contentOrNull ?: return null,
                    paidThrough = obj["paidThrough"]?.jsonPrimitive?.longOrNull ?: return null,
                    expiresAt = obj["expiresAt"]?.jsonPrimitive?.longOrNull ?: return null,
                )
            }.getOrNull()
        }

        fun planDisplayName(planId: String?): String = when (planId) {
            "cloud_sync" -> "Cloud Sync"
            "professional" -> "Plus"
            "pro" -> "Pro"
            "business" -> "Business"
            else -> "Teyrin Plan"
        }

        fun buildAvailableDirectModels(
            planId: String?,
            hasPaidLicence: Boolean,
            hasFreePass: Boolean,
            configuredProviders: Set<String>,
            openRouterFreeModels: List<ModelOptionDto> = emptyList(),
        ): List<ModelOptionDto> {
            val out = mutableListOf<ModelOptionDto>()
            if (hasPaidLicence && (planId == "professional" || planId == "pro" || planId == "business")) {
                out.add(directModel("teyrin", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "Teyrin Plan"))
                out.add(directModel("teyrin", "glm-5.3", "GLM 5.3", "Teyrin Plan"))
                out.add(directModel("teyrin", "kimi-k3.1-pro", "Kimi K3.1 Pro", "Teyrin Plan"))
            }
            if (hasPaidLicence || hasFreePass) {
                out.add(directModel("teyrin", "nemotron-3.5-lightning-free", "Nemotron 3.5 Lightning (Free)", "Teyrin Free", free = true))
            }
            if ("anthropic" in configuredProviders) {
                out.add(directModel("anthropic", "claude-sonnet-4-5", "Claude Sonnet 4.5", "Anthropic"))
                out.add(directModel("anthropic", "claude-haiku-4-5", "Claude Haiku 4.5", "Anthropic"))
            }
            if ("openai" in configuredProviders) {
                out.add(directModel("openai", "gpt-5.2", "GPT-5.2", "OpenAI"))
                out.add(directModel("openai", "gpt-5-mini", "GPT-5 Mini", "OpenAI"))
            }
            if ("mistral" in configuredProviders) {
                out.add(directModel("mistral", "mistral-5-flash-latest", "Mistral 5 Flash", "Mistral AI"))
                out.add(directModel("mistral", "mistral-5-nano-latest", "Mistral 5 Nano", "Mistral AI"))
                out.add(directModel("mistral", "mistral-large-latest", "Mistral Large", "Mistral AI"))
            }
            if ("deepseek" in configuredProviders) {
                out.add(directModel("deepseek", "deepseek-chat", "DeepSeek Chat", "DeepSeek"))
                out.add(directModel("deepseek", "deepseek-reasoner", "DeepSeek Reasoner", "DeepSeek"))
            }
            if ("google" in configuredProviders) {
                out.add(directModel("google", "gemini-2.5-flash", "Gemini 2.5 Flash", "Google Gemini"))
                out.add(directModel("google", "gemini-2.5-pro", "Gemini 2.5 Pro", "Google Gemini"))
            }
            if ("openrouter" in configuredProviders) {
                out.add(directModel("openrouter", "anthropic/claude-sonnet-4.5", "Claude Sonnet 4.5 (OpenRouter)", "OpenRouter"))
                out.add(directModel("openrouter", "openai/gpt-5-mini", "GPT-5 Mini (OpenRouter)", "OpenRouter"))
                out.add(directModel("openrouter", "google/gemini-2.5-flash", "Gemini 2.5 Flash (OpenRouter)", "OpenRouter"))
                out.add(directModel("openrouter", "openrouter/auto", "OpenRouter Auto", "OpenRouter"))
                // Last, so a free model is only ever used by someone who chose it.
                out.add(directModel("openrouter", OPENROUTER_FREE_ROUTER, "OpenRouter Free", "OpenRouter", free = true))
                out.addAll(openRouterFreeModels)
            }
            return out
        }

        private fun directModel(
            providerId: String,
            modelId: String,
            label: String,
            providerLabel: String,
            free: Boolean = false,
        ) = ModelOptionDto(
            value = "$DIRECT_MODEL_PREFIX$providerId:$modelId",
            routeId = "direct:$providerId",
            modelId = modelId,
            label = label,
            provider = providerLabel,
            local = false,
            free = free,
        )

        private const val OPENROUTER_FREE_ROUTER = "openrouter/free"
        private val OPENROUTER_FREE_ID = Regex("""^~?[A-Za-z0-9][A-Za-z0-9._/-]{0,180}:free$""")

        /** The `:free` text models in OpenRouter's public list. Its names are only ever shown as text. */
        fun parseOpenRouterFreeModels(body: String): List<ModelOptionDto> {
            val rows = parserJson.parseToJsonElement(body).jsonObject["data"] as? JsonArray ?: return emptyList()
            return rows.mapNotNull { element ->
                val row = element as? JsonObject ?: return@mapNotNull null
                val id = (row["id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
                // The tool-call model answers with no text, so a chat with it would stay blank.
                if (!OPENROUTER_FREE_ID.matches(id) || id.endsWith("/toolcall:free")) return@mapNotNull null
                val name = (row["name"] as? JsonPrimitive)?.contentOrNull?.trim()?.take(80)
                directModel("openrouter", id, name?.ifBlank { null } ?: id, "OpenRouter", free = true)
            }.distinctBy { it.value }.take(60)
        }

        fun parseDirectModelValue(value: String): Pair<String, String>? {
            if (!value.startsWith(DIRECT_MODEL_PREFIX)) return null
            val rest = value.removePrefix(DIRECT_MODEL_PREFIX)
            val idx = rest.indexOf(':')
            if (idx <= 0 || idx >= rest.lastIndex) return null
            return rest.substring(0, idx) to rest.substring(idx + 1)
        }

        fun directRouteCapabilities(providerId: String, modelId: String): DirectRouteCapabilities {
            val supportsImages = when (providerId) {
                "teyrin" -> modelId == "deepseek-v4.1-flash" || modelId == "kimi-k3.1-pro"
                "openai", "anthropic", "mistral", "google" -> true
                // Free models may keep what they are sent, so photos never go to one.
                "openrouter" -> modelId != OPENROUTER_FREE_ROUTER && !modelId.endsWith(":free")
                else -> false
            }
            return DirectRouteCapabilities(
                supportsText = true,
                supportsImages = supportsImages,
                supportsDocuments = true,
            )
        }

        fun providerDisplayName(providerId: String): String = when (providerId) {
            "teyrin" -> "Teyrin Cloud"
            else -> SUPPORTED_MOBILE_BYOK_PROVIDERS.firstOrNull { it.first == providerId }?.second
                ?: providerId.replaceFirstChar { it.uppercase() }
        }
    }
}
