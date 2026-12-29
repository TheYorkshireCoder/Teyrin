package com.teyrin.companion.data

import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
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
data class CloudConnectorToolDto(
    val name: String,
    val description: String = "",
    val readOnly: Boolean = false,
)

@Serializable
data class CloudConnectorDisplayFieldDto(
    val label: String,
    val value: String,
)

@Serializable
data class CloudConnectorDto(
    val connectorId: String,
    val providerKind: String,
    val displayName: String,
    val endpointUrl: String? = null,
    val enabled: Boolean = true,
    val hasSecret: Boolean = false,
    val zdrRequired: Boolean = false,
    val executionBadge: String = "Via Teyrin Cloud",
    val tools: List<CloudConnectorToolDto> = emptyList(),
    val lastTestedAt: String? = null,
    val updatedAt: String = "",
    val revision: Int = 1,
    val hasRefreshToken: Boolean = false,
)

@Serializable
data class CloudConnectorApprovalDto(
    val approvalId: String,
    val connectorId: String,
    val connectorName: String,
    val toolName: String,
    val summary: String,
    val argsDigest: String,
    val executionBadge: String = "Via Teyrin Cloud",
    val createdAt: String = "",
    val expiresAt: String = "",
    val zdrRequired: Boolean = false,
    val providerKind: String? = null,
    val conversationId: String? = null,
    val connectorRevision: Int? = null,
    val endpointUrl: String? = null,
    val args: JsonObject? = null,
    val displayFields: List<CloudConnectorDisplayFieldDto> = emptyList(),
) {
    /**
     * Returns the FULL, untruncated structured fields to display on the approval card so
     * decisive details (recipient, amount, account/repo, subject, complete body, destination
     * endpoint) are NEVER hidden or cut off after 80 characters.
     */
    fun effectiveDisplayFields(): List<CloudConnectorDisplayFieldDto> {
        val fields = mutableListOf<CloudConnectorDisplayFieldDto>()
        if (displayFields.isNotEmpty()) {
            fields.addAll(displayFields)
        } else if (args != null && args.isNotEmpty()) {
            val priorityOrder = listOf(
                "to", "recipient", "recipients",
                "amount", "currency",
                "account", "charge", "payment_intent", "repo", "teamId", "teamName", "parentPageId",
                "subject", "title",
                "body", "description", "content", "reason",
            )
            val seen = mutableSetOf<String>()
            for (key in priorityOrder) {
                val value = args[key] ?: continue
                seen.add(key)
                fields.add(CloudConnectorDisplayFieldDto(label = formatFieldLabel(key), value = formatJsonValue(value)))
            }
            for ((key, value) in args) {
                if (key in seen) continue
                fields.add(CloudConnectorDisplayFieldDto(label = formatFieldLabel(key), value = formatJsonValue(value)))
            }
        }
        val endpoint = endpointUrl?.trim()?.takeIf { it.isNotEmpty() }
        if (endpoint != null && fields.none { it.label.equals("Destination", ignoreCase = true) || it.value == endpoint }) {
            fields.add(CloudConnectorDisplayFieldDto(label = "Destination", value = endpoint))
        }
        return fields
    }

    companion object {
        private fun formatFieldLabel(key: String): String = when (key) {
            "to" -> "Recipient"
            "teamId" -> "Team ID"
            "teamName" -> "Team name"
            "payment_intent" -> "Payment intent"
            "parentPageId" -> "Parent page"
            "issueNumber" -> "Issue #"
            "repo" -> "Repository"
            else -> key.replace('_', ' ')
                .replace(Regex("([a-z])([A-Z])"), "$1 $2")
                .replaceFirstChar { it.uppercase() }
        }

        private fun formatJsonValue(el: JsonElement): String = when (el) {
            is JsonPrimitive -> el.contentOrNull ?: el.toString()
            else -> el.toString()
        }
    }
}

@Serializable
data class CloudConnectorResultDto(
    val toolName: String,
    val content: String,
    val executionLocation: String = "cloud",
    val executionBadge: String = "Via Teyrin Cloud",
    val untrustedData: Boolean = true,
    val zdrRequired: Boolean = false,
)

data class CloudConnectorResolveOutcome(
    val status: String,
    val result: CloudConnectorResultDto? = null,
    val message: String? = null,
)

class CloudConnectorMissingArgsException(
    val missingFields: List<String>,
    message: String,
) : IOException(message)

sealed interface CloudConnectorInvokeOutcome {
    data class Completed(val result: CloudConnectorResultDto) : CloudConnectorInvokeOutcome
    data class ApprovalRequired(val approval: CloudConnectorApprovalDto) : CloudConnectorInvokeOutcome
}

data class CloudConnectorTestResponse(
    val ok: Boolean,
    val message: String,
    val connector: CloudConnectorDto? = null,
)

data class CloudProviderOption(
    val kind: String,
    val label: String,
    val description: String,
    val enabledForCloudOptIn: Boolean = true,
    val disabledReason: String? = null,
)

interface CloudConnectorGateway {
    suspend fun listConnectors(
        syncUrl: String,
        licenceToken: String,
        ownerId: String? = null,
    ): List<CloudConnectorDto> = emptyList()

    suspend fun saveConnector(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        providerKind: String,
        displayName: String,
        endpointUrl: String?,
        secret: String?,
        enabled: Boolean,
        ownerId: String? = null,
    ): CloudConnectorDto = throw IOException("Cloud connectors unavailable.")

    suspend fun deleteConnector(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        ownerId: String? = null,
    ): Boolean = false

    suspend fun testConnector(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        ownerId: String? = null,
    ): CloudConnectorTestResponse =
        CloudConnectorTestResponse(ok = false, message = "Cloud connectors unavailable.")

    suspend fun invokeTool(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        toolName: String,
        args: JsonObject,
        conversationId: String? = null,
        ownerId: String? = null,
    ): CloudConnectorInvokeOutcome = throw IOException("Cloud connectors unavailable.")

    suspend fun listPendingApprovals(
        syncUrl: String,
        licenceToken: String,
        ownerId: String? = null,
    ): List<CloudConnectorApprovalDto> = emptyList()

    suspend fun resolveApproval(
        syncUrl: String,
        licenceToken: String,
        approvalId: String,
        argsDigest: String,
        approve: Boolean,
        ownerId: String? = null,
    ): CloudConnectorResultDto? = null

    suspend fun resolveApprovalOutcome(
        syncUrl: String,
        licenceToken: String,
        approvalId: String,
        argsDigest: String,
        approve: Boolean,
        conversationId: String? = null,
        ownerId: String? = null,
    ): CloudConnectorResolveOutcome {
        val result = resolveApproval(syncUrl, licenceToken, approvalId, argsDigest, approve, ownerId)
        return CloudConnectorResolveOutcome(
            status = if (approve) "executed" else "denied",
            result = result,
        )
    }
}

@Serializable
private data class ListConnectorsWrapper(val connectors: List<CloudConnectorDto> = emptyList())

@Serializable
private data class SaveConnectorWrapper(val connector: CloudConnectorDto)

@Serializable
private data class ListApprovalsWrapper(val approvals: List<CloudConnectorApprovalDto> = emptyList())

@Serializable
private data class InvokeCompletedWrapper(val result: CloudConnectorResultDto)

@Serializable
private data class InvokeApprovalWrapper(val approval: CloudConnectorApprovalDto)

@Serializable
private data class ResolveApprovalWrapper(
    val status: String = "",
    val result: CloudConnectorResultDto? = null,
    val message: String? = null,
    val error: String? = null,
)

class OkHttpCloudConnectorClient(
    private val httpClient: OkHttpClient,
) : CloudConnectorGateway {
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

    override suspend fun listConnectors(
        syncUrl: String,
        licenceToken: String,
        ownerId: String?,
    ): List<CloudConnectorDto> =
        withContext(Dispatchers.IO) {
            val req = baseReq("${syncUrl.trimEnd('/')}/v1/cloud-connectors", licenceToken, ownerId).get().build()
            httpClient.newCall(req).execute().use { res ->
                val text = res.body?.string().orEmpty()
                if (!res.isSuccessful) throw IOException(extractMsg(text, "Could not load cloud connectors (${res.code})."))
                json.decodeFromString(ListConnectorsWrapper.serializer(), text).connectors
            }
        }

    override suspend fun saveConnector(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        providerKind: String,
        displayName: String,
        endpointUrl: String?,
        secret: String?,
        enabled: Boolean,
        ownerId: String?,
    ): CloudConnectorDto = withContext(Dispatchers.IO) {
        val payload = buildJsonObject {
            put("providerKind", providerKind)
            put("displayName", displayName)
            put("enabled", enabled)
            put("explicitOptIn", true)
            if (!endpointUrl.isNullOrBlank()) put("endpointUrl", endpointUrl.trim())
            if (!secret.isNullOrBlank()) put("secret", secret.trim())
        }.toString()
        val req = baseReq("${syncUrl.trimEnd('/')}/v1/cloud-connectors/$connectorId", licenceToken, ownerId)
            .put(payload.toRequestBody(jsonMedia))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) throw IOException(extractMsg(text, "Could not save cloud connector (${res.code})."))
            json.decodeFromString(SaveConnectorWrapper.serializer(), text).connector
        }
    }

    override suspend fun deleteConnector(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        ownerId: String?,
    ): Boolean =
        withContext(Dispatchers.IO) {
            val req = baseReq("${syncUrl.trimEnd('/')}/v1/cloud-connectors/$connectorId", licenceToken, ownerId)
                .delete()
                .build()
            httpClient.newCall(req).execute().use { it.isSuccessful }
        }

    override suspend fun testConnector(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        ownerId: String?,
    ): CloudConnectorTestResponse = withContext(Dispatchers.IO) {
        val req = baseReq("${syncUrl.trimEnd('/')}/v1/cloud-connectors/$connectorId/test", licenceToken, ownerId)
            .post("{}".toRequestBody(jsonMedia))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            val obj = runCatching { json.parseToJsonElement(text).jsonObject }.getOrNull()
            val ok = obj?.get("ok")?.jsonPrimitive?.contentOrNull == "true" && res.isSuccessful
            val msg = obj?.get("message")?.jsonPrimitive?.contentOrNull
                ?: if (ok) "Connected via Teyrin Cloud." else "Cloud connector test failed (${res.code})."
            val connector = obj?.get("connector")?.let {
                runCatching { json.decodeFromJsonElement(CloudConnectorDto.serializer(), it) }.getOrNull()
            }
            CloudConnectorTestResponse(ok = ok, message = msg, connector = connector)
        }
    }

    override suspend fun invokeTool(
        syncUrl: String,
        licenceToken: String,
        connectorId: String,
        toolName: String,
        args: JsonObject,
        conversationId: String?,
        ownerId: String?,
    ): CloudConnectorInvokeOutcome = withContext(Dispatchers.IO) {
        val payload = buildJsonObject {
            put("toolName", toolName)
            put("args", args)
            if (!conversationId.isNullOrBlank()) {
                put("conversationId", conversationId)
            }
        }.toString()
        val req = baseReq("${syncUrl.trimEnd('/')}/v1/cloud-connectors/$connectorId/invoke", licenceToken, ownerId)
            .post(payload.toRequestBody(jsonMedia))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (res.code == 202) {
                val wrapped = json.decodeFromString(InvokeApprovalWrapper.serializer(), text)
                return@withContext CloudConnectorInvokeOutcome.ApprovalRequired(wrapped.approval)
            }
            if (res.code == 400) {
                val obj = runCatching { json.parseToJsonElement(text).jsonObject }.getOrNull()
                val errCode = (obj?.get("error") as? JsonPrimitive)?.contentOrNull
                if (errCode == "missing_arguments" || errCode == "invalid_arguments") {
                    val fieldKey = if (errCode == "missing_arguments") "missingFields" else "invalidFields"
                    val badFields = (obj[fieldKey] as? JsonArray)
                        ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                        .orEmpty()
                    val msg = obj["message"]?.jsonPrimitive?.contentOrNull
                        ?: if (errCode == "missing_arguments") {
                            "Missing required arguments: ${badFields.joinToString(", ")}"
                        } else {
                            "Invalid arguments: ${badFields.joinToString(", ")}"
                        }
                    throw CloudConnectorMissingArgsException(badFields, msg)
                }
            }
            if (!res.isSuccessful) throw IOException(extractMsg(text, "Cloud connector call failed (${res.code})."))
            val wrapped = json.decodeFromString(InvokeCompletedWrapper.serializer(), text)
            CloudConnectorInvokeOutcome.Completed(wrapped.result)
        }
    }

    override suspend fun listPendingApprovals(
        syncUrl: String,
        licenceToken: String,
        ownerId: String?,
    ): List<CloudConnectorApprovalDto> = withContext(Dispatchers.IO) {
        val req = baseReq("${syncUrl.trimEnd('/')}/v1/cloud-connectors/approvals", licenceToken, ownerId).get().build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) return@withContext emptyList()
            json.decodeFromString(ListApprovalsWrapper.serializer(), text).approvals
        }
    }

    override suspend fun resolveApproval(
        syncUrl: String,
        licenceToken: String,
        approvalId: String,
        argsDigest: String,
        approve: Boolean,
        ownerId: String?,
    ): CloudConnectorResultDto? = resolveApprovalOutcome(
        syncUrl = syncUrl,
        licenceToken = licenceToken,
        approvalId = approvalId,
        argsDigest = argsDigest,
        approve = approve,
        ownerId = ownerId,
    ).result

    override suspend fun resolveApprovalOutcome(
        syncUrl: String,
        licenceToken: String,
        approvalId: String,
        argsDigest: String,
        approve: Boolean,
        conversationId: String?,
        ownerId: String?,
    ): CloudConnectorResolveOutcome = withContext(Dispatchers.IO) {
        val payload = buildJsonObject {
            put("decision", if (approve) "approve" else "deny")
            put("argsDigest", argsDigest)
            if (!conversationId.isNullOrBlank()) {
                put("conversationId", conversationId)
            }
        }.toString()
        val req = baseReq("${syncUrl.trimEnd('/')}/v1/cloud-connectors/approvals/$approvalId/resolve", licenceToken, ownerId)
            .post(payload.toRequestBody(jsonMedia))
            .build()
        httpClient.newCall(req).execute().use { res ->
            val text = res.body?.string().orEmpty()
            val parsed = runCatching { json.decodeFromString(ResolveApprovalWrapper.serializer(), text) }.getOrNull()
            if (!res.isSuccessful) {
                val errCode = parsed?.error?.trim().orEmpty()
                if (errCode in STALE_APPROVAL_ERROR_CODES) {
                    return@withContext CloudConnectorResolveOutcome(
                        status = "stale",
                        result = null,
                        message = parsed?.message ?: extractMsg(text, "This approval is no longer valid ($errCode). Please retry your request."),
                    )
                }
                val status = parsed?.status?.takeIf { it in setOf("failed", "unknown_outcome") }
                if (status != null) {
                    return@withContext CloudConnectorResolveOutcome(
                        status = status,
                        result = parsed.result,
                        message = parsed.message ?: extractMsg(text, "Could not resolve approval (${res.code})."),
                    )
                }
                throw IOException(extractMsg(text, "Could not resolve approval (${res.code})."))
            }
            CloudConnectorResolveOutcome(
                status = parsed?.status?.ifBlank { if (approve) "executed" else "denied" } ?: if (approve) "executed" else "denied",
                result = parsed?.result,
                message = parsed?.message,
            )
        }
    }

    private fun extractMsg(raw: String, fallback: String): String {
        val obj = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return fallback
        return obj["message"]?.jsonPrimitive?.contentOrNull
            ?: (obj["error"] as? JsonPrimitive)?.contentOrNull
            ?: fallback
    }

    companion object {
        val STALE_APPROVAL_ERROR_CODES: Set<String> = setOf(
            "approval_stale_connector_changed",
            "approval_conversation_mismatch",
            "approval_expired",
            "approval_already_resolved",
            "approval_digest_mismatch",
        )

        const val GOOGLE_WORKSPACE_CASA_NOTICE =
            "Google Workspace remains Desktop-only until Google CASA Tier 2 security verification completes for Teyrin Cloud."

        val AVAILABLE_CLOUD_PROVIDERS: List<CloudProviderOption> = listOf(
            CloudProviderOption("github", "GitHub", "Issues & PRs via Teyrin Cloud"),
            CloudProviderOption("notion", "Notion", "Pages & wikis via Teyrin Cloud"),
            CloudProviderOption("linear", "Linear", "Issues & projects via Teyrin Cloud"),
            CloudProviderOption("microsoft_365", "Microsoft 365", "Outlook mail & calendar via Teyrin Cloud"),
            CloudProviderOption(
                kind = "google_workspace",
                label = "Google Workspace (Desktop only)",
                description = "Pending CASA Tier 2 cloud verification — use via paired computer for now",
                enabledForCloudOptIn = false,
                disabledReason = GOOGLE_WORKSPACE_CASA_NOTICE,
            ),
            CloudProviderOption("stripe", "Stripe", "Charges & refunds (approvals always required)"),
            CloudProviderOption("remote_mcp", "Custom Remote MCP (HTTPS)", "Streamable HTTP MCP server via Teyrin Cloud"),
        )

        /**
         * Strict ZDR route check for Google Workspace cloud connector data:
         * only Teyrin's zero-retention hosted routes are permitted.
         */
        fun isZdrSafeDirectProvider(providerId: String): Boolean = providerId == "teyrin"

        fun curatedToolsForProvider(providerKind: String): List<CloudConnectorToolDto> = when (providerKind) {
            "github" -> listOf(
                CloudConnectorToolDto("list_issues", "List GitHub issues or pull requests.", readOnly = true),
                CloudConnectorToolDto("get_issue", "Get full details of a specific GitHub issue.", readOnly = true),
                CloudConnectorToolDto("create_issue", "Create a new GitHub issue (requires approval).", readOnly = false),
            )
            "microsoft_365" -> listOf(
                CloudConnectorToolDto("search_mail", "Search Outlook emails.", readOnly = true),
                CloudConnectorToolDto("list_calendar_events", "List upcoming Microsoft 365 calendar events.", readOnly = true),
                CloudConnectorToolDto("send_mail", "Send an Outlook email (requires approval).", readOnly = false),
            )
            "google_workspace" -> listOf(
                CloudConnectorToolDto("search_gmail", "Search recent Gmail messages (ZDR-locked).", readOnly = true),
                CloudConnectorToolDto("list_calendar_events", "List upcoming Google Calendar events (ZDR-locked).", readOnly = true),
                CloudConnectorToolDto("send_gmail", "Send an email via Gmail (requires approval; ZDR-locked).", readOnly = false),
            )
            "notion" -> listOf(
                CloudConnectorToolDto("search_pages", "Search Notion pages and databases.", readOnly = true),
                CloudConnectorToolDto("create_page", "Create a new Notion page (requires approval).", readOnly = false),
            )
            "linear" -> listOf(
                CloudConnectorToolDto("list_teams", "List available Linear teams with their IDs, names, and keys.", readOnly = true),
                CloudConnectorToolDto("list_issues", "List or search Linear issues.", readOnly = true),
                CloudConnectorToolDto("create_issue", "Create a new Linear issue (requires approval).", readOnly = false),
            )
            "stripe" -> listOf(
                CloudConnectorToolDto("list_charges", "List recent Stripe charges (read-only).", readOnly = true),
                CloudConnectorToolDto("create_refund", "Create a Stripe refund (always requires approval).", readOnly = false),
            )
            else -> emptyList()
        }

        fun toolParametersSchema(providerKind: String, toolName: String): JsonObject = when (providerKind to toolName) {
            "github" to "list_issues" -> buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("repo", propString("Optional repository as owner/name."))
                        put("query", propString("Optional search query to filter issues by keywords."))
                        put("state", propString("Optional state filter: open, closed, or all."))
                        put("limit", propInt("Optional maximum issues to return (1-20)."))
                    },
                )
            }
            "github" to "get_issue" -> buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("repo", propString("Repository as owner/name."))
                        put("issueNumber", propInt("Issue or pull request number."))
                    },
                )
                put("required", requiredList("repo", "issueNumber"))
            }
            "github" to "create_issue" -> buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("repo", propString("Target repository in owner/name format."))
                        put("title", propString("Clear issue title."))
                        put("body", propString("Detailed issue description."))
                    },
                )
                put("required", requiredList("repo", "title"))
            }
            "microsoft_365" to "search_mail", "google_workspace" to "search_gmail" -> buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("query", propString("Search keywords for messages."))
                    },
                )
            }
            "microsoft_365" to "list_calendar_events", "google_workspace" to "list_calendar_events" -> buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("timeMin", propString("Optional ISO-8601 UTC start timestamp."))
                        put("timeMax", propString("Optional ISO-8601 UTC end timestamp."))
                    },
                )
            }
            "microsoft_365" to "send_mail", "google_workspace" to "send_gmail" -> buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("to", propString("Single recipient email address."))
                        put("subject", propString("Clear, composed email subject line."))
                        put("body", propString("Complete, polite composed email body ready to send."))
                    },
                )
                put("required", requiredList("to", "subject", "body"))
            }
            "notion" to "search_pages" -> buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("query", propString("Search query for Notion pages."))
                    },
                )
            }
            "notion" to "create_page" -> buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("parentPageId", propString("Target Notion parent page ID."))
                        put("title", propString("Title of the new Notion page."))
                        put("content", propString("Body text to write inside the page."))
                    },
                )
                put("required", requiredList("parentPageId", "title"))
            }
            "linear" to "list_teams" -> buildJsonObject {
                put("type", "object")
                put("properties", buildJsonObject {})
            }
            "linear" to "list_issues" -> buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("query", propString("Optional search query to filter Linear issues."))
                        put("limit", propInt("Optional maximum issues to return (1-20)."))
                    },
                )
            }
            "linear" to "create_issue" -> buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("teamId", propString("Linear team ID (from list_teams). Provide either teamId or teamName."))
                        put("teamName", propString("Linear team name or key (resolved automatically if teamId is omitted)."))
                        put("title", propString("Issue title."))
                        put("description", propString("Issue description."))
                    },
                )
                put("required", requiredList("title"))
            }
            "stripe" to "list_charges" -> buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("limit", propInt("Maximum charges to fetch (1-20)."))
                    },
                )
            }
            "stripe" to "create_refund" -> buildJsonObject {
                put("type", "object")
                put(
                    "properties",
                    buildJsonObject {
                        put("charge", propString("Stripe charge ID starting with ch_... (provide either charge or payment_intent)."))
                        put("payment_intent", propString("Stripe PaymentIntent ID starting with pi_... (provide either payment_intent or charge)."))
                        put("amount", propInt("Optional refund amount in positive minor currency units (e.g. pence/cents)."))
                        put("reason", propString("Optional reason: duplicate, fraudulent, or requested_by_customer."))
                    },
                )
            }
            else -> buildJsonObject {
                put("type", "object")
                put("properties", buildJsonObject {})
            }
        }

        private fun propString(desc: String): JsonObject = buildJsonObject {
            put("type", "string")
            put("description", desc)
        }

        private fun propInt(desc: String): JsonObject = buildJsonObject {
            put("type", "integer")
            put("description", desc)
        }

        private fun requiredList(vararg names: String): JsonArray = buildJsonArray {
            names.forEach { add(JsonPrimitive(it)) }
        }
    }
}
