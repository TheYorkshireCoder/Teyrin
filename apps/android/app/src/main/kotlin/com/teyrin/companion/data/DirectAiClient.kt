package com.teyrin.companion.data

import java.io.IOException
import java.util.Base64
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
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

data class DirectChatTurn(
    val role: String,
    val content: String,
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
    val supportsDocuments: Boolean = false,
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
}

/**
 * Standalone mobile AI chat engine.
 *
 * Lets Android users chat directly like ChatGPT or Claude even when every
 * computer is switched off or before pairing any computer:
 * - Teyrin hosted zero-retention plans & Free Starter via `billing.teyrin.app/v1/chat/completions`
 * - Direct BYOK HTTPS streaming to OpenAI, Anthropic, Mistral AI, DeepSeek,
 *   Google Gemini, and OpenRouter (never proxying BYOK API keys through Teyrin servers!).
 */
class OkHttpDirectAiClient(
    private val httpClient: OkHttpClient,
) : DirectAiGateway {
    private val json = Json { ignoreUnknownKeys = true }
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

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

    override suspend fun streamReply(
        providerId: String,
        modelId: String,
        messages: List<DirectChatTurn>,
        systemPrompt: String?,
        billingUrl: String,
        authToken: String,
        onCallCreated: (Call) -> Unit,
        onDelta: (String) -> Unit,
    ): String = withContext(Dispatchers.IO) {
        val request = buildStreamingRequest(
            providerId = providerId,
            modelId = modelId,
            messages = messages,
            systemPrompt = systemPrompt,
            billingUrl = billingUrl,
            authToken = authToken,
        )
        val call = httpClient.newCall(request)
        onCallCreated(call)
        val full = StringBuilder()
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
                    val single = extractNonStreamingReply(providerId, raw)
                    if (single.isNotEmpty()) {
                        full.append(single)
                        onDelta(single)
                    }
                    return@use
                }
                val reader = body.charStream().buffered()
                while (true) {
                    val line = reader.readLine() ?: break
                    if (!line.startsWith("data:")) continue
                    val data = line.removePrefix("data:").trim()
                    if (data.isEmpty() || data == "[DONE]") continue
                    val delta = parseSseDelta(providerId, data)
                    if (!delta.isNullOrEmpty()) {
                        full.append(delta)
                        onDelta(delta)
                    }
                }
            }
        } catch (err: IOException) {
            if (call.isCanceled()) throw CancellationException("Stopped.")
            throw err
        }
        val result = full.toString().trim()
        if (result.isEmpty()) {
            throw IOException("The model returned an empty reply.")
        }
        result
    }

    private fun buildStreamingRequest(
        providerId: String,
        modelId: String,
        messages: List<DirectChatTurn>,
        systemPrompt: String?,
        billingUrl: String,
        authToken: String,
    ): Request {
        return when (providerId) {
            "anthropic" -> {
                val payload = buildJsonObject {
                    put("model", modelId)
                    put("max_tokens", 4096)
                    put("stream", true)
                    if (!systemPrompt.isNullOrBlank()) put("system", systemPrompt)
                    put(
                        "messages",
                        buildJsonArray {
                            messages.filter { it.role == "user" || it.role == "assistant" }.forEach { turn ->
                                add(
                                    buildJsonObject {
                                        put("role", turn.role)
                                        put("content", turn.content)
                                    },
                                )
                            }
                        },
                    )
                }.toString()
                Request.Builder()
                    .url("https://api.anthropic.com/v1/messages")
                    .post(payload.toRequestBody(jsonMediaType))
                    .header("x-api-key", authToken)
                    .header("anthropic-version", "2023-06-01")
                    .header("Accept", "text/event-stream")
                    .build()
            }
            "google" -> {
                val payload = buildJsonObject {
                    if (!systemPrompt.isNullOrBlank()) {
                        put(
                            "systemInstruction",
                            buildJsonObject {
                                put("parts", buildJsonArray { add(buildJsonObject { put("text", systemPrompt) }) })
                            },
                        )
                    }
                    put(
                        "contents",
                        buildJsonArray {
                            messages.filter { it.role == "user" || it.role == "assistant" }.forEach { turn ->
                                add(
                                    buildJsonObject {
                                        put("role", if (turn.role == "assistant") "model" else "user")
                                        put(
                                            "parts",
                                            buildJsonArray { add(buildJsonObject { put("text", turn.content) }) },
                                        )
                                    },
                                )
                            }
                        },
                    )
                }.toString()
                // Key is sent strictly via header (never query string) so URLs never log keys.
                Request.Builder()
                    .url("https://generativelanguage.googleapis.com/v1beta/models/$modelId:streamGenerateContent?alt=sse")
                    .post(payload.toRequestBody(jsonMediaType))
                    .header("x-goog-api-key", authToken)
                    .header("Accept", "text/event-stream")
                    .build()
            }
            else -> {
                val endpoint = when (providerId) {
                    "teyrin" -> "${billingUrl.trimEnd('/')}/v1/chat/completions"
                    "openai" -> "https://api.openai.com/v1/chat/completions"
                    "mistral" -> "https://api.mistral.ai/v1/chat/completions"
                    "deepseek" -> "https://api.deepseek.com/chat/completions"
                    "openrouter" -> "https://openrouter.ai/api/v1/chat/completions"
                    else -> throw IllegalArgumentException("Unsupported direct mobile provider: $providerId")
                }
                val payload = buildJsonObject {
                    put("model", modelId)
                    put("stream", true)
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
                            messages.filter { it.role == "user" || it.role == "assistant" }.forEach { turn ->
                                add(
                                    buildJsonObject {
                                        put("role", turn.role)
                                        put("content", turn.content)
                                    },
                                )
                            }
                        },
                    )
                }.toString()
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

    private fun extractNonStreamingReply(providerId: String, raw: String): String {
        val root = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return ""
        return when (providerId) {
            "anthropic" -> root["content"]?.jsonArray
                ?.mapNotNull { it.jsonObject["text"]?.jsonPrimitive?.contentOrNull }
                ?.joinToString("")
                .orEmpty()
            "google" -> root["candidates"]?.jsonArray?.firstOrNull()?.jsonObject
                ?.get("content")?.jsonObject
                ?.get("parts")?.jsonArray
                ?.mapNotNull { it.jsonObject["text"]?.jsonPrimitive?.contentOrNull }
                ?.joinToString("")
                .orEmpty()
            else -> root["choices"]?.jsonArray?.firstOrNull()?.jsonObject
                ?.get("message")?.jsonObject
                ?.get("content")?.jsonPrimitive?.contentOrNull
                .orEmpty()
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

    companion object {
        const val DEFAULT_BILLING_URL = "https://billing.teyrin.app"
        const val DEFAULT_SYNC_URL = "https://sync.teyrin.app"
        const val DIRECT_MODEL_PREFIX = "direct:"

        private val parserJson = Json { ignoreUnknownKeys = true }

        val SUPPORTED_MOBILE_BYOK_PROVIDERS: List<Pair<String, String>> = listOf(
            "openai" to "OpenAI",
            "anthropic" to "Anthropic",
            "mistral" to "Mistral AI",
            "deepseek" to "DeepSeek",
            "google" to "Google Gemini",
            "openrouter" to "OpenRouter",
        )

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
        ): List<ModelOptionDto> {
            val out = mutableListOf<ModelOptionDto>()
            if (hasPaidLicence && (planId == "professional" || planId == "pro" || planId == "business")) {
                out.add(directModel("teyrin", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "Teyrin Plan"))
                out.add(directModel("teyrin", "glm-5.3", "GLM 5.3", "Teyrin Plan"))
                out.add(directModel("teyrin", "kimi-k3.1-pro", "Kimi K3.1 Pro", "Teyrin Plan"))
            }
            if (hasPaidLicence || hasFreePass) {
                out.add(directModel("teyrin", "nemotron-3.5-lightning-free", "Nemotron 3.5 Lightning (Free)", "Teyrin Free"))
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
            }
            return out
        }

        private fun directModel(
            providerId: String,
            modelId: String,
            label: String,
            providerLabel: String,
        ) = ModelOptionDto(
            value = "$DIRECT_MODEL_PREFIX$providerId:$modelId",
            routeId = "direct:$providerId",
            modelId = modelId,
            label = label,
            provider = providerLabel,
            local = false,
        )

        fun parseDirectModelValue(value: String): Pair<String, String>? {
            if (!value.startsWith(DIRECT_MODEL_PREFIX)) return null
            val rest = value.removePrefix(DIRECT_MODEL_PREFIX)
            val idx = rest.indexOf(':')
            if (idx <= 0 || idx >= rest.lastIndex) return null
            return rest.substring(0, idx) to rest.substring(idx + 1)
        }

        fun directRouteCapabilities(providerId: String, modelId: String): DirectRouteCapabilities =
            DirectRouteCapabilities(
                supportsText = true,
                supportsImages = false,
                supportsDocuments = false,
            )

        fun providerDisplayName(providerId: String): String = when (providerId) {
            "teyrin" -> "Teyrin Cloud"
            else -> SUPPORTED_MOBILE_BYOK_PROVIDERS.firstOrNull { it.first == providerId }?.second
                ?: providerId.replaceFirstChar { it.uppercase() }
        }
    }
}
