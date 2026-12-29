package com.teyrin.companion

import com.android.billingclient.api.BillingFlowParams
import com.teyrin.companion.data.ApproximateLocationContext
import com.teyrin.companion.data.BootstrapResponseDto
import com.teyrin.companion.data.CachedSnapshot
import com.teyrin.companion.data.ChatStartRequestDto
import com.teyrin.companion.data.ChatStartResponseDto
import com.teyrin.companion.data.CloudAccountVaultV1
import com.teyrin.companion.data.CloudConnectorApprovalDto
import com.teyrin.companion.data.CloudConnectorDisplayFieldDto
import com.teyrin.companion.data.CloudConnectorDto
import com.teyrin.companion.data.CloudConnectorGateway
import com.teyrin.companion.data.CloudConnectorInvokeOutcome
import com.teyrin.companion.data.CloudConnectorMissingArgsException
import com.teyrin.companion.data.CloudConnectorResolveOutcome
import com.teyrin.companion.data.CloudConnectorResultDto
import com.teyrin.companion.data.CloudPageFetchResult
import com.teyrin.companion.data.CloudSearchImageItem
import com.teyrin.companion.data.CloudSearchResultItem
import com.teyrin.companion.data.CloudSyncCrypto
import com.teyrin.companion.data.CloudSyncNetworkApi
import com.teyrin.companion.data.CloudWebSearchResult
import com.teyrin.companion.data.CompanionApi
import com.teyrin.companion.data.CompanionCacheStore
import com.teyrin.companion.data.CompanionCredentialStore
import com.teyrin.companion.data.CompanionCredentials
import com.teyrin.companion.data.CompanionPreferences
import com.teyrin.companion.data.CompanionRepository
import com.teyrin.companion.data.CompanionSocket
import com.teyrin.companion.data.ConversationDetailDto
import com.teyrin.companion.data.DerivedSyncKeys
import com.teyrin.companion.data.DirectAiGateway
import com.teyrin.companion.data.DirectChatTurn
import com.teyrin.companion.data.DirectImageInput
import com.teyrin.companion.data.DirectModelStepResult
import com.teyrin.companion.data.DirectToolCall
import com.teyrin.companion.data.DirectToolDefinition
import com.teyrin.companion.data.ExtractedStandaloneAttachment
import com.teyrin.companion.data.LocationContextSource
import com.teyrin.companion.data.MobileCloudResearch
import com.teyrin.companion.data.MobileDocumentExtractor
import com.teyrin.companion.data.MobileStoreCatalog
import com.teyrin.companion.data.MobileWeatherForecast
import com.teyrin.companion.data.MobileWeatherSlot
import com.teyrin.companion.data.OkHttpCloudConnectorClient
import com.teyrin.companion.data.OkHttpDirectAiClient
import com.teyrin.companion.data.OutboxItem
import com.teyrin.companion.data.PairRequestDto
import com.teyrin.companion.data.PairResponseDto
import com.teyrin.companion.data.PendingAttachment
import com.teyrin.companion.data.PersonalMemoryEntryV1
import com.teyrin.companion.data.PlayPurchaseGrant
import com.teyrin.companion.data.StoredProviderKeyV1
import com.teyrin.companion.data.SyncPlaintextRecordDto
import com.teyrin.companion.data.SyncPullResult
import com.teyrin.companion.data.SyncPushResult
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.charset.StandardCharsets
import java.util.Base64
import java.util.zip.Deflater
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class PhaseAAndReviewHardeningTest {

    private fun fakeLicence(plan: String = "professional"): String {
        val raw = """{"subscriptionId":"sub_hardening_1","deviceId":"dev-android-1","plan":"$plan","paidThrough":2000000000000,"expiresAt":2000000000000}"""
        val b64 = Base64.getUrlEncoder().withoutPadding().encodeToString(raw.toByteArray())
        return "teyrin1.$b64.fakesig"
    }

    private class FakeVault(initialCloud: CloudAccountVaultV1 = CloudAccountVaultV1()) : CompanionCredentialStore {
        var cloud = initialCloud
        var prefs = CompanionPreferences()
        override fun loadCredentials(): CompanionCredentials? = null
        override fun saveCredentials(credentials: CompanionCredentials) {}
        override fun clearCredentials() {}
        override fun loadCloudAccount(): CloudAccountVaultV1 = cloud
        override fun saveCloudAccount(account: CloudAccountVaultV1) { cloud = account }
        override fun clearCloudAccount() { cloud = CloudAccountVaultV1() }
        override fun loadPreferences(): CompanionPreferences = prefs
        override fun savePreferences(preferences: CompanionPreferences) { prefs = preferences }
    }

    private class FakeCache : CompanionCacheStore {
        private val snapshots = mutableMapOf<String, CachedSnapshot>()
        private val convs = mutableMapOf<String, ConversationDetailDto>()
        private val seqs = mutableMapOf<String, Long>()
        private val outbox = mutableListOf<OutboxItem>()
        override fun loadSnapshot(): CachedSnapshot? = snapshots["default"]
        override fun saveSnapshot(snapshot: CachedSnapshot) { snapshots["default"] = snapshot }
        override fun loadSnapshotForComputer(computerId: String): CachedSnapshot? = snapshots[computerId]
        override fun saveSnapshotForComputer(computerId: String, snapshot: CachedSnapshot) { snapshots[computerId] = snapshot }
        override fun loadConversation(conversationId: String): ConversationDetailDto? = convs[conversationId]
        override fun saveConversation(detail: ConversationDetailDto) { convs[detail.id] = detail }
        override fun deleteConversation(conversationId: String) { convs.remove(conversationId) }
        override fun loadConversationForComputer(computerId: String, conversationId: String): ConversationDetailDto? = convs["$computerId:$conversationId"]
        override fun saveConversationForComputer(computerId: String, detail: ConversationDetailDto) { convs["$computerId:${detail.id}"] = detail }
        override fun deleteConversationForComputer(computerId: String, conversationId: String) { convs.remove("$computerId:$conversationId") }
        override fun loadLastSeq(): Long = seqs["default"] ?: 0L
        override fun saveLastSeq(seq: Long) { seqs["default"] = seq }
        override fun loadLastSeqForComputer(computerId: String): Long = seqs[computerId] ?: 0L
        override fun saveLastSeqForComputer(computerId: String, seq: Long) { seqs[computerId] = seq }
        override fun listOutbox(): List<OutboxItem> = outbox.toList()
        override fun enqueueOutbox(item: OutboxItem) { outbox.add(item) }
        override fun updateOutboxError(id: String, error: String?) {}
        override fun removeOutbox(id: String) { outbox.removeAll { it.id == id } }
        override fun clearComputerData(computerId: String) { convs.keys.removeAll { it.startsWith("$computerId:") } }
        override fun clearAll() { snapshots.clear(); convs.clear(); seqs.clear(); outbox.clear() }
    }

    private class StubApi : CompanionApi {
        override suspend fun pair(serverUrl: String, fingerprint: String, request: PairRequestDto): PairResponseDto = throw UnsupportedOperationException()
        override suspend fun bootstrap(creds: CompanionCredentials): BootstrapResponseDto = throw UnsupportedOperationException()
        override suspend fun listModels(creds: CompanionCredentials) = emptyList<com.teyrin.companion.data.ModelOptionDto>()
        override suspend fun getConversation(creds: CompanionCredentials, conversationId: String): ConversationDetailDto = throw UnsupportedOperationException()
        override suspend fun renameConversation(creds: CompanionCredentials, conversationId: String, title: String): ConversationDetailDto = throw UnsupportedOperationException()
        override suspend fun pinConversation(creds: CompanionCredentials, conversationId: String, pinned: Boolean): ConversationDetailDto = throw UnsupportedOperationException()
        override suspend fun deleteConversation(creds: CompanionCredentials, conversationId: String) {}
        override suspend fun startChat(creds: CompanionCredentials, request: ChatStartRequestDto): ChatStartResponseDto = throw UnsupportedOperationException()
        override suspend fun cancelChat(creds: CompanionCredentials, runId: String) {}
        override suspend fun clearIncognito(creds: CompanionCredentials, conversationId: String) {}
        override suspend fun uploadAttachment(creds: CompanionCredentials, request: com.teyrin.companion.data.AttachmentUploadRequestDto) = throw UnsupportedOperationException()
        override suspend fun uploadEphemeralIncognitoAttachment(creds: CompanionCredentials, request: com.teyrin.companion.data.EphemeralIncognitoAttachmentRequestDto) = throw UnsupportedOperationException()
        override suspend fun downloadArtifact(creds: CompanionCredentials, artifactId: String, versionId: String, destFile: File): File = throw UnsupportedOperationException()
        override suspend fun selectProject(creds: CompanionCredentials, projectId: String) = throw UnsupportedOperationException()
        override suspend fun listCodeWorkspaces(creds: CompanionCredentials) = throw UnsupportedOperationException()
        override suspend fun selectCodeWorkspace(creds: CompanionCredentials, codeWorkspaceId: String?) = throw UnsupportedOperationException()
        override suspend fun getMissionControl(creds: CompanionCredentials) = throw UnsupportedOperationException()
        override suspend fun performMissionControlStepAction(creds: CompanionCredentials, goalRunId: String, stepId: String, action: String) = throw UnsupportedOperationException()
        override suspend fun getMissionControlDiff(creds: CompanionCredentials, goalRunId: String) = throw UnsupportedOperationException()
        override suspend fun mergeMissionControlGoal(creds: CompanionCredentials, goalRunId: String, expectedCommitSha: String) = throw UnsupportedOperationException()
        override suspend fun getBuildRelease(creds: CompanionCredentials) = throw UnsupportedOperationException()
        override suspend fun planBuild(creds: CompanionCredentials, request: com.teyrin.companion.data.BuildPlanRequestDto) = throw UnsupportedOperationException()
        override suspend fun startBuild(creds: CompanionCredentials, request: com.teyrin.companion.data.BuildStartRequestDto) = throw UnsupportedOperationException()
        override suspend fun getBuildOperation(creds: CompanionCredentials, operationId: String) = throw UnsupportedOperationException()
        override suspend fun cancelBuildOperation(creds: CompanionCredentials, operationId: String) = throw UnsupportedOperationException()
        override suspend fun getReleaseApproval(creds: CompanionCredentials, runId: String, purpose: String) = throw UnsupportedOperationException()
        override suspend fun performReleaseAction(creds: CompanionCredentials, runId: String, request: com.teyrin.companion.data.ReleaseActionRequestDto) = throw UnsupportedOperationException()
        override suspend fun downloadBuildArtifact(creds: CompanionCredentials, artifactId: String, fileName: String, destFile: File, onProgress: (Long) -> Unit): File = throw UnsupportedOperationException()
        override suspend fun decideApproval(creds: CompanionCredentials, approvalId: String, decision: String, payloadDigest: String?) {}
        override suspend fun setBypassPermissions(creds: CompanionCredentials, enabled: Boolean) = throw UnsupportedOperationException()
        override suspend fun runBriefingNow(creds: CompanionCredentials, scheduleId: String) {}
        override suspend fun getProactiveInbox(creds: CompanionCredentials) = throw UnsupportedOperationException()
        override suspend fun approveProactiveItem(creds: CompanionCredentials, itemId: String) = throw UnsupportedOperationException()
        override suspend fun dismissProactiveItem(creds: CompanionCredentials, itemId: String) {}
        override suspend fun snoozeProactiveItem(creds: CompanionCredentials, itemId: String, minutes: Int) {}
    }

    private class StubSocket : CompanionSocket {
        override fun connect(
            credentials: CompanionCredentials,
            lastSeqProvider: () -> Long,
            onStateChanged: (com.teyrin.companion.data.ConnectionState) -> Unit,
            onEvent: (com.teyrin.companion.data.WsEnvelopeDto) -> Unit,
        ) {}
        override fun disconnect() {}
    }

    private fun buildZip(entries: Map<String, String>): ByteArray {
        val baos = ByteArrayOutputStream()
        ZipOutputStream(baos).use { zos ->
            entries.forEach { (name, content) ->
                zos.putNextEntry(ZipEntry(name))
                zos.write(content.toByteArray(StandardCharsets.UTF_8))
                zos.closeEntry()
            }
        }
        return baos.toByteArray()
    }

    private fun buildFlatePdf(text: String): ByteArray {
        val streamContent = "BT /F1 12 Tf 72 720 Td ($text) Tj ET".toByteArray(StandardCharsets.ISO_8859_1)
        val deflater = Deflater()
        deflater.setInput(streamContent)
        deflater.finish()
        val buf = ByteArray(1024)
        val len = deflater.deflate(buf)
        deflater.end()
        val compressed = buf.copyOfRange(0, len)
        val header = "%PDF-1.4\n1 0 obj\n<< /Length ${compressed.size} /Filter /FlateDecode >>\nstream\n".toByteArray(StandardCharsets.ISO_8859_1)
        val footer = "\nendstream\nendobj\n%%EOF\n".toByteArray(StandardCharsets.ISO_8859_1)
        return header + compressed + footer
    }

    // =========================================================================
    // 1. Play Billing 8.x + Plan Replacement (Claude #4 & Codex #4)
    // =========================================================================

    @Test
    fun `Play Billing subscription replacement resolves oldPurchaseToken and proration mode without duplicate subscriptions`() {
        // Brand-new subscriber -> no replacement params
        assertNull(
            MobileStoreCatalog.resolveSubscriptionReplacement(
                activeGrants = emptyList(),
                targetProductId = MobileStoreCatalog.SKU_PLUS,
            ),
        )
        assertNull(
            MobileStoreCatalog.buildSubscriptionUpdateParams(
                activeGrants = emptyList(),
                targetProductId = MobileStoreCatalog.SKU_PLUS,
            ),
        )

        val plusGrant = PlayPurchaseGrant(
            purchaseToken = listOf("play", "tok", "plus", "existing", "001").joinToString("_"),
            productId = MobileStoreCatalog.SKU_PLUS,
        )

        // Upgrade Plus -> Pro uses CHARGE_PRORATED_PRICE and passes oldPurchaseToken
        val upgrade = MobileStoreCatalog.resolveSubscriptionReplacement(
            activeGrants = listOf(plusGrant),
            targetProductId = MobileStoreCatalog.SKU_PRO,
        )
        assertNotNull(upgrade)
        assertEquals("play_tok_plus_existing_001", upgrade!!.oldPurchaseToken)
        assertTrue(upgrade.isUpgrade)
        assertEquals(
            BillingFlowParams.SubscriptionUpdateParams.ReplacementMode.CHARGE_PRORATED_PRICE,
            upgrade.replacementMode,
        )

        // Downgrade Pro -> Cloud Sync uses WITHOUT_PRORATION and passes oldPurchaseToken
        val proGrant = PlayPurchaseGrant(
            purchaseToken = listOf("play", "tok", "pro", "existing", "002").joinToString("_"),
            productId = MobileStoreCatalog.SKU_PRO,
        )
        val downgrade = MobileStoreCatalog.resolveSubscriptionReplacement(
            activeGrants = listOf(proGrant),
            targetProductId = MobileStoreCatalog.SKU_CLOUD_SYNC,
        )
        assertNotNull(downgrade)
        assertEquals("play_tok_pro_existing_002", downgrade!!.oldPurchaseToken)
        assertFalse(downgrade.isUpgrade)
        assertEquals(
            BillingFlowParams.SubscriptionUpdateParams.ReplacementMode.WITHOUT_PRORATION,
            downgrade.replacementMode,
        )

        // Same SKU -> no replacement needed
        assertNull(
            MobileStoreCatalog.resolveSubscriptionReplacement(
                activeGrants = listOf(plusGrant),
                targetProductId = MobileStoreCatalog.SKU_PLUS,
            ),
        )
    }

    // =========================================================================
    // 2. Private Prompts NEVER hit /v1/search + Real Model Tool Loop (Codex #10, #11 & Claude #5-#8)
    // =========================================================================

    @Test
    fun `Private prompts, maths, rewrites, and incidental linear-notion words make ZERO search or connector calls`() = runTest {
        var searchCalls = 0
        var fetchCalls = 0
        var weatherCalls = 0
        var connectorCalls = 0

        val fakeConnectorApi = object : CloudConnectorGateway {
            override suspend fun listConnectors(syncUrl: String, licenceToken: String, ownerId: String?) = listOf(
                CloudConnectorDto(connectorId = "linear", providerKind = "linear", displayName = "Linear", enabled = true, hasSecret = true),
                CloudConnectorDto(connectorId = "notion", providerKind = "notion", displayName = "Notion", enabled = true, hasSecret = true),
            )
            override suspend fun invokeTool(syncUrl: String, licenceToken: String, connectorId: String, toolName: String, args: JsonObject, conversationId: String?, ownerId: String?): CloudConnectorInvokeOutcome {
                connectorCalls++
                throw AssertionError("Connector must NOT be called for unrelated prompts")
            }
        }
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence()
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence()
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "Direct reply"
            override suspend fun streamTurnWithTools(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, tools: List<DirectToolDefinition>, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit): DirectModelStepResult =
                DirectModelStepResult("Safe direct answer without calling external search or connectors.")
            override suspend fun searchWeb(billingUrl: String, authToken: String, query: String, maxResults: Int, includeImages: Boolean): CloudWebSearchResult {
                searchCalls++
                throw AssertionError("Private prompt leaked to /v1/search: $query")
            }
            override suspend fun fetchPublicPage(billingUrl: String, authToken: String, url: String, maxChars: Int): CloudPageFetchResult {
                fetchCalls++
                throw AssertionError("Unexpected /v1/fetch: $url")
            }
            override suspend fun fetchOpenMeteoWeather(locationQuery: String?, approxLat: Double?, approxLon: Double?, tomorrow: Boolean): MobileWeatherForecast? {
                weatherCalls++
                return null
            }
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                licenceToken = fakeLicence("professional"),
                planId = "professional",
                planName = "Plus",
                cloudWebSearchEnabled = true,
            ),
        )
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-priv-test"),
            directAi = fakeDirect,
            cloudConnectorApi = fakeConnectorApi,
        )

        val privatePrompts = listOf(
            "My husband hit me and I don't know what to do",
            "I started taking sertraline this week and feel dizzy",
            "Rewrite this for Sam, my review is today",
            "What is 12 times 9?",
            "What is in my Google Calendar tomorrow for Project Marigold?",
            "Explain linear regression in plain English",
            "I don't have the faintest notion what to cook tonight",
        )

        for (prompt in privatePrompts) {
            repo.openConversation(null)
            repo.sendMessage(prompt)
            advanceUntilIdle()
        }

        assertEquals("ZERO private prompts may hit /v1/search", 0, searchCalls)
        assertEquals("ZERO private prompts may hit /v1/fetch", 0, fetchCalls)
        assertEquals("ZERO private prompts may hit Open-Meteo", 0, weatherCalls)
        assertEquals("Incidental words linear/notion must make ZERO connector calls", 0, connectorCalls)
    }

    @Test
    fun `Cloud connectors auto-load on start and multi-step tool loop caps cleanly at 4 rounds`() = runTest {
        var listConnectorsCount = 0
        var modelStepCount = 0
        var offeredToolsOnFinalRound: List<String>? = null

        val fakeConnectorApi = object : CloudConnectorGateway {
            override suspend fun listConnectors(syncUrl: String, licenceToken: String, ownerId: String?): List<CloudConnectorDto> {
                listConnectorsCount++
                return listOf(
                    CloudConnectorDto(connectorId = "github", providerKind = "github", displayName = "GitHub", enabled = true, hasSecret = true),
                )
            }
        }
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence()
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence()
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "ok"
            override suspend fun searchWeb(billingUrl: String, authToken: String, query: String, maxResults: Int, includeImages: Boolean) =
                CloudWebSearchResult(results = listOf(CloudSearchResultItem("Result", "https://example.com/a", "Snippet")))
            override suspend fun streamTurnWithTools(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, tools: List<DirectToolDefinition>, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit): DirectModelStepResult {
                modelStepCount++
                if (tools.isNotEmpty()) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "call_$modelStepCount",
                                name = MobileCloudResearch.TOOL_WEB_SEARCH,
                                arguments = buildJsonObject { put("query", "query step $modelStepCount") },
                            ),
                        ),
                    )
                }
                offeredToolsOnFinalRound = tools.map { it.name }
                return DirectModelStepResult("Final bounded answer after 4 tool rounds.")
            }
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                licenceToken = fakeLicence("professional"),
                planId = "professional",
                planName = "Plus",
            ),
        )
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-loop-test"),
            directAi = fakeDirect,
            cloudConnectorApi = fakeConnectorApi,
        )

        // Auto-load cloud connectors at start WITHOUT opening ConnectionsScreen!
        repo.start()
        advanceUntilIdle()
        assertEquals(1, listConnectorsCount)
        assertEquals(1, repo.uiState.value.cloudConnectors.size)

        // Model trying to loop forever MUST stop after 4 tool rounds and get tools=[] on step 5.
        repo.sendMessage("Keep searching forever")
        advanceUntilIdle()
        assertEquals(MobileCloudResearch.MAX_TOOL_ROUNDS + 1, modelStepCount)
        assertNotNull(offeredToolsOnFinalRound)
        assertTrue(offeredToolsOnFinalRound!!.isEmpty())
        assertEquals("Final bounded answer after 4 tool rounds.", repo.uiState.value.activeMessages.last().content)
    }

    @Test
    fun `Gibside acceptance scenario resolves destination weather without London GPS fallback and uses personal memories safely`() = runTest {
        var weatherLocationArg: String? = null
        var weatherApproxLat: Double? = 999.0
        var weatherApproxLon: Double? = 999.0
        var weatherTomorrowArg = false
        val searchQueries = mutableListOf<String>()
        var systemPromptCaptured = ""

        val fakeLocation = object : LocationContextSource {
            override fun hasPermission() = true
            override suspend fun readApproximateLocation() =
                ApproximateLocationContext("London, UK", 51.50, -0.12)
        }
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence()
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence()
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "ok"
            override suspend fun fetchOpenMeteoWeather(locationQuery: String?, approxLat: Double?, approxLon: Double?, tomorrow: Boolean): MobileWeatherForecast {
                weatherLocationArg = locationQuery
                weatherApproxLat = approxLat
                weatherApproxLon = approxLon
                weatherTomorrowArg = tomorrow
                return MobileWeatherForecast(
                    location = "Consett, United Kingdom",
                    dateLabel = "Tomorrow",
                    tempRangeC = "6–8°C",
                    summary = "Dry morning, heavier showers after 1pm",
                    bestWindow = "10:00–13:00",
                    hourly = listOf(
                        MobileWeatherSlot("09:00", 6, 20, "cloud"),
                        MobileWeatherSlot("11:00", 7, 20, "partly_cloudy"),
                        MobileWeatherSlot("13:00", 8, 55, "rain"),
                    ),
                )
            }
            override suspend fun searchWeb(billingUrl: String, authToken: String, query: String, maxResults: Int, includeImages: Boolean): CloudWebSearchResult {
                searchQueries.add(query)
                return CloudWebSearchResult(
                    results = listOf(
                        CloudSearchResultItem(
                            title = "Gibside | National Trust",
                            url = "https://www.nationaltrust.org.uk/visit/north-east/gibside",
                            snippet = "Dogs welcome on woodland trails and inside the dog-friendly cafe.",
                        ),
                    ),
                    images = listOf(
                        CloudSearchImageItem(
                            url = "https://upload.wikimedia.org/wikipedia/commons/gibside.jpg",
                            alt = "Gibside estate",
                            attribution = "Wikimedia Commons",
                        ),
                    ),
                )
            }
            override suspend fun streamTurnWithTools(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, tools: List<DirectToolDefinition>, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit): DirectModelStepResult {
                systemPromptCaptured = systemPrompt.orEmpty()
                if (messages.none { it.role == "tool" }) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "w1",
                                name = MobileCloudResearch.TOOL_WEATHER_CHECK,
                                arguments = buildJsonObject {
                                    put("location", "Gibside, Consett, UK")
                                    put("tomorrow", true)
                                },
                            ),
                            DirectToolCall(
                                id = "s1",
                                name = MobileCloudResearch.TOOL_WEB_SEARCH,
                                arguments = buildJsonObject {
                                    put("query", "Gibside National Trust dog access wet weather")
                                    put("include_images", true)
                                },
                            ),
                        ),
                    )
                }
                return DirectModelStepResult(
                    "I'd make Gibside a morning trip with Maeve, Etta and Mylo (10am–1pm before heavier rain) [[cite:c1]] [[cite:c2]]. Bring a towel and use the dog-friendly café if showers arrive early.",
                )
            }
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                licenceToken = fakeLicence("professional"),
                planId = "professional",
                planName = "Plus",
                personalMemories = listOf(
                    PersonalMemoryEntryV1("mem_1", "user.pet.mylo", "family", "Your dog is called Mylo.", "2026-12-28T10:00:00Z"),
                    PersonalMemoryEntryV1("mem_2", "user.family.daughters", "family", "Your daughters are Maeve and Etta.", "2026-12-28T10:00:00Z"),
                    PersonalMemoryEntryV1("mem_3", "user.location.stay", "location", "You are staying near Consett.", "2026-12-28T10:00:00Z"),
                ),
            ),
        )
        vault.prefs = CompanionPreferences(locationSharingEnabled = true)
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-gibside-test"),
            directAi = fakeDirect,
            locationSource = fakeLocation,
        )

        repo.sendMessage("Thinking of Gibside tomorrow. Is it any good in bad weather with a dog?")
        advanceUntilIdle()

        assertTrue(systemPromptCaptured.contains("staying near Consett"))
        assertTrue(systemPromptCaptured.contains("Mylo"))
        assertEquals("Gibside, Consett, UK", weatherLocationArg)
        assertNull("Named destination must NEVER pass phone London GPS lat", weatherApproxLat)
        assertNull("Named destination must NEVER pass phone London GPS lon", weatherApproxLon)
        assertTrue(weatherTomorrowArg)
        assertEquals(1, searchQueries.size)
        assertFalse("Public search query must not leak private family names", searchQueries.first().contains("Maeve"))

        val reply = repo.uiState.value.activeMessages.last { it.role == "assistant" }
        assertTrue(reply.content.contains("```teyrin-weather"))
        assertTrue(reply.content.contains("```teyrin-gallery"))
        assertEquals(2, reply.citations.size)

        // Verify geocode candidate progression for "Gibside, Consett, UK"
        val candidates = OkHttpDirectAiClient.buildGeocodeCandidates("Gibside, Consett, UK")
        assertTrue(candidates.contains("Gibside, Consett, UK"))
        assertTrue(candidates.contains("Gibside, Consett"))
        assertTrue(candidates.contains("Consett"))
    }

    @Test
    fun `Back Market screenshot plus URL sends vision image natively and runs web fetch plus price search`() = runTest {
        var receivedImages: List<DirectImageInput> = emptyList()
        val fetchedUrls = mutableListOf<String>()
        val searchQueries = mutableListOf<String>()

        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence()
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence()
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "ok"
            override suspend fun fetchPublicPage(billingUrl: String, authToken: String, url: String, maxChars: Int): CloudPageFetchResult {
                fetchedUrls.add(url)
                return CloudPageFetchResult(url, url, "Back Market MacBook Air M4 24GB 512GB", "£1,000 Fair condition, 12-month warranty.")
            }
            override suspend fun searchWeb(billingUrl: String, authToken: String, query: String, maxResults: Int, includeImages: Boolean): CloudWebSearchResult {
                searchQueries.add(query)
                return CloudWebSearchResult(
                    results = listOf(
                        CloudSearchResultItem("UK Refurbished MacBook Air M4 24GB 512GB", "https://www.apple.com/uk/shop/refurbished/mac", "Apple Refurbished £1,099 Excellent condition."),
                    ),
                )
            }
            override suspend fun streamTurnWithTools(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, tools: List<DirectToolDefinition>, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit): DirectModelStepResult {
                if (messages.none { it.role == "tool" }) {
                    receivedImages = messages.last { it.role == "user" }.images
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall("f1", MobileCloudResearch.TOOL_WEB_FETCH, buildJsonObject { put("url", "https://www.backmarket.co.uk/en-gb/p/macbook-air-m4-24gb-512gb") }),
                            DirectToolCall("s1", MobileCloudResearch.TOOL_WEB_SEARCH, buildJsonObject { put("query", "MacBook Air M4 24GB 512GB UK refurbished price") }),
                        ),
                    )
                }
                return DirectModelStepResult("Wait for Excellent condition — the 24GB spec fits your builds alongside your Mac mini, but £1,000 Fair is close to Apple Refurbished [[cite:c1]] [[cite:c2]].")
            }
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                licenceToken = fakeLicence("professional"),
                planId = "professional",
                planName = "Plus",
                personalMemories = listOf(
                    PersonalMemoryEntryV1("mem_dev", "user.device.mac_mini", "projects", "You build Teyrin and use a Mac mini for heavy builds.", "2026-12-28T10:00:00Z"),
                ),
            ),
        )
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-backmarket-test"),
            directAi = fakeDirect,
        )

        val jpegBytes = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 0x00, 0x10)
        repo.addPendingAttachment(
            PendingAttachment(
                localId = "shot_1",
                fileName = "backmarket_screenshot.jpg",
                mimeType = "image/jpeg",
                sizeBytes = jpegBytes.size.toLong(),
                dataBase64 = Base64.getEncoder().encodeToString(jpegBytes),
            ),
        )
        repo.setSelectedModel("direct:teyrin:deepseek-v4.1-flash")
        repo.sendMessage("Any good? https://www.backmarket.co.uk/en-gb/p/macbook-air-m4-24gb-512gb")
        advanceUntilIdle()

        assertEquals(1, receivedImages.size)
        assertEquals("image/jpeg", receivedImages.first().mimeType)
        assertEquals(1, fetchedUrls.size)
        assertEquals(1, searchQueries.size)
        assertFalse("Search query must never be raw 'Any good?'", searchQueries.first().equals("Any good?", ignoreCase = true))
        assertTrue(repo.uiState.value.pendingAttachments.isEmpty())
        val reply = repo.uiState.value.activeMessages.last { it.role == "assistant" }
        assertEquals(2, reply.citations.size)
    }

    // =========================================================================
    // 3. Full >80-char Approval Payload + Conversation Pinning + Revision Invalidation (Codex #7, #8 & Claude #6, #8)
    // =========================================================================

    @Test
    fun `Full over-80-char email approval payload is preserved untruncated and approvals are strictly pinned to originating conversation and revision`() = runTest {
        val decisiveTail = "DECISIVE_DETAIL_AFTER_CHAR_80: do not release the £4,500 wire until signed off."
        val longBody = "Hi Pat, thanks for sending over the Q4 reconciliation spreadsheet this morning. " +
            "I checked every line item carefully. $decisiveTail"
        assertTrue(longBody.length > 140)

        var invokedConversationId: String? = null
        var resolvedConversationId: String? = null

        val fakeConnectorApi = object : CloudConnectorGateway {
            private var rev = 2
            override suspend fun listConnectors(syncUrl: String, licenceToken: String, ownerId: String?) = listOf(
                CloudConnectorDto(
                    connectorId = "outlook",
                    providerKind = "microsoft_365",
                    displayName = "Microsoft 365",
                    endpointUrl = "https://graph.microsoft.com/v1.0/me/sendMail",
                    enabled = true,
                    hasSecret = true,
                    revision = rev,
                ),
            )
            override suspend fun saveConnector(syncUrl: String, licenceToken: String, connectorId: String, providerKind: String, displayName: String, endpointUrl: String?, secret: String?, enabled: Boolean, ownerId: String?): CloudConnectorDto {
                rev += 1
                return CloudConnectorDto(
                    connectorId = connectorId,
                    providerKind = providerKind,
                    displayName = displayName,
                    endpointUrl = endpointUrl,
                    enabled = enabled,
                    hasSecret = true,
                    revision = rev,
                )
            }
            override suspend fun invokeTool(syncUrl: String, licenceToken: String, connectorId: String, toolName: String, args: JsonObject, conversationId: String?, ownerId: String?): CloudConnectorInvokeOutcome {
                invokedConversationId = conversationId
                return CloudConnectorInvokeOutcome.ApprovalRequired(
                    CloudConnectorApprovalDto(
                        approvalId = "ccapr_email_long",
                        connectorId = connectorId,
                        connectorName = "Microsoft 365",
                        toolName = toolName,
                        summary = "Send Outlook email to pat@example.invalid",
                        argsDigest = "digest_email_1",
                        conversationId = conversationId,
                        connectorRevision = rev,
                        endpointUrl = "https://graph.microsoft.com/v1.0/me/sendMail",
                        args = args,
                        displayFields = listOf(
                            CloudConnectorDisplayFieldDto("Recipient", "pat@example.invalid"),
                            CloudConnectorDisplayFieldDto("Subject", "Q4 reconciliation sign-off"),
                            CloudConnectorDisplayFieldDto("Body", longBody),
                            CloudConnectorDisplayFieldDto("Destination", "https://graph.microsoft.com/v1.0/me/sendMail"),
                        ),
                    ),
                )
            }
            override suspend fun resolveApprovalOutcome(syncUrl: String, licenceToken: String, approvalId: String, argsDigest: String, approve: Boolean, conversationId: String?, ownerId: String?): CloudConnectorResolveOutcome {
                resolvedConversationId = conversationId
                return CloudConnectorResolveOutcome(
                    status = if (approve) "executed" else "denied",
                    result = if (approve) CloudConnectorResultDto("send_mail", "Sent") else null,
                )
            }
        }

        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence()
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence()
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "Chat B reply"
            override suspend fun streamTurnWithTools(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, tools: List<DirectToolDefinition>, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit): DirectModelStepResult {
                val lastUser = messages.last { it.role == "user" }.content
                if (lastUser.contains("pat@example.invalid")) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "mail_1",
                                name = MobileCloudResearch.buildConnectorFunctionName("outlook", "send_mail"),
                                arguments = buildJsonObject {
                                    put("to", "pat@example.invalid")
                                    put("subject", "Q4 reconciliation sign-off")
                                    put("body", longBody)
                                },
                            ),
                        ),
                    )
                }
                return DirectModelStepResult("Chat B reply")
            }
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                licenceToken = fakeLicence("professional"),
                planId = "professional",
                planName = "Plus",
            ),
        )
        val cache = FakeCache()
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = cache,
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-approval-pin"),
            directAi = fakeDirect,
            cloudConnectorApi = fakeConnectorApi,
        )

        // Start Chat A and trigger email approval (auto-loads cloud connectors via start())
        repo.start()
        advanceUntilIdle()
        repo.sendMessage("Send email to pat@example.invalid about Q4 sign-off")
        advanceUntilIdle()
        val chatAId = repo.uiState.value.activeConversationId!!
        assertEquals(chatAId, invokedConversationId)

        val approval = repo.uiState.value.pendingCloudApprovals.single()
        assertEquals(chatAId, approval.conversationId)
        assertEquals(2, approval.connectorRevision)

        // Verify FULL displayFields keep everything past character 80!
        val fields = approval.effectiveDisplayFields()
        val bodyField = fields.first { it.label == "Body" }
        assertEquals(longBody, bodyField.value)
        assertTrue(bodyField.value.contains(decisiveTail))
        assertTrue(fields.any { it.label == "Recipient" && it.value == "pat@example.invalid" })
        assertTrue(fields.any { it.label == "Destination" && it.value.contains("graph.microsoft.com") })

        // Switch to Chat B
        repo.openConversation(null)
        repo.sendMessage("Hello in Chat B")
        advanceUntilIdle()
        val chatBId = repo.uiState.value.activeConversationId!!
        assertTrue(chatAId != chatBId)
        val chatBMessagesBefore = repo.uiState.value.activeMessages.size

        // Resolve Chat A's approval while Chat B is open!
        repo.resolveCloudConnectorApproval(approval, approve = true)
        advanceUntilIdle()

        assertEquals(chatAId, resolvedConversationId)
        // Chat B MUST NOT receive Chat A's resolution message!
        assertEquals(chatBMessagesBefore, repo.uiState.value.activeMessages.size)
        assertTrue(repo.uiState.value.activeMessages.none { it.content.contains("send_mail") })

        // Chat A's persisted transcript MUST receive the resolution message!
        val chatADetail = cache.loadConversationForComputer("cloud_acct_${vault.cloud.deviceId}", chatAId)
        assertNotNull(chatADetail)
        assertTrue(chatADetail!!.messages.any { it.content.contains("Approved and ran send_mail") })

        // Stale connector revision invalidation test:
        repo.openConversation(chatAId)
        repo.sendMessage("Send email to pat@example.invalid again")
        advanceUntilIdle()
        assertEquals(1, repo.uiState.value.pendingCloudApprovals.size)
        // Updating connector bumps revision 2 -> 3 and invalidates pending approval from rev 2!
        repo.saveCloudConnector("outlook", "microsoft_365", "Microsoft 365", null, "new_secret", true)
        advanceUntilIdle()
        assertTrue("Updating connector revision must invalidate stale approvals", repo.uiState.value.pendingCloudApprovals.isEmpty())
    }

    // =========================================================================
    // 4. Permanent Google Workspace Isolation & Sync Exclusion + CASA Gate (Codex #9)
    // =========================================================================

    @Test
    fun `Google Workspace CASA gate blocks cloud opt-in by default and existing Workspace chat permanently locks to Teyrin models across restarts and skips E2EE sync`() = runTest {
        val pushedRecords = mutableListOf<SyncPlaintextRecordDto>()
        val providersCalled = mutableListOf<String>()

        val fakeConnectorApi = object : CloudConnectorGateway {
            override suspend fun listConnectors(syncUrl: String, licenceToken: String, ownerId: String?) = listOf(
                CloudConnectorDto(
                    connectorId = "google_workspace",
                    providerKind = "google_workspace",
                    displayName = "Google Workspace",
                    enabled = true,
                    hasSecret = true,
                    zdrRequired = true,
                ),
            )
            override suspend fun invokeTool(syncUrl: String, licenceToken: String, connectorId: String, toolName: String, args: JsonObject, conversationId: String?, ownerId: String?): CloudConnectorInvokeOutcome =
                CloudConnectorInvokeOutcome.Completed(
                    CloudConnectorResultDto(
                        toolName = toolName,
                        content = """[{"subject":"Board Deck","from":"cfo@example.com"}]""",
                        zdrRequired = true,
                    ),
                )
        }
        val fakeSync = object : CloudSyncNetworkApi {
            override suspend fun pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Long) =
                SyncPullResult(sinceCursor, emptyList())
            override suspend fun push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: List<SyncPlaintextRecordDto>): SyncPushResult {
                pushedRecords.addAll(records)
                return SyncPushResult(records.size, records.size.toLong(), emptyList())
            }
        }
        var lastSystemPrompt = ""
        var lastOfferedToolNames: List<String> = emptyList()
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence()
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence()
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "ok"
            override suspend fun streamTurnWithTools(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, tools: List<DirectToolDefinition>, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit): DirectModelStepResult {
                providersCalled.add(providerId)
                lastSystemPrompt = systemPrompt.orEmpty()
                lastOfferedToolNames = tools.map { it.name }
                val lastUser = messages.last { it.role == "user" }.content
                if (lastUser.contains("Gmail") && messages.none { it.role == "tool" }) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall("g1", MobileCloudResearch.buildConnectorFunctionName("google_workspace", "search_gmail"), buildJsonObject { put("query", "Board Deck") }),
                        ),
                    )
                }
                return DirectModelStepResult("Found Board Deck email from CFO.")
            }
        }

        val recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        val vault = FakeVault(
            CloudAccountVaultV1(
                licenceToken = fakeLicence("professional"),
                planId = "professional",
                planName = "Plus",
                recoveryKey = recoveryKey,
                syncEnabled = true,
                providerApiKeys = mapOf(
                    "deepseek" to StoredProviderKeyV1("test_deepseek_key_0123456789abcdef", "2026-12-28T00:00:00Z"),
                    "openai" to StoredProviderKeyV1("test_openai_key_0123456789abcdef", "2026-12-28T00:00:00Z"),
                ),
                personalMemories = listOf(
                    PersonalMemoryEntryV1("mem_secret_family", "user.pet.mylo", "family", "Your dog is called Mylo.", "2026-12-28T00:00:00Z"),
                ),
            ),
        )
        val cache = FakeCache()
        val repo1 = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = cache,
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-google-iso"),
            directAi = fakeDirect,
            cloudSyncApi = fakeSync,
            cloudConnectorApi = fakeConnectorApi,
        )

        // 0. CASA Tier 2 fail-closed gate: Google Workspace is disabled in UI catalog & blocked on saveCloudConnector!
        val googleOpt = OkHttpCloudConnectorClient.AVAILABLE_CLOUD_PROVIDERS.first { it.kind == "google_workspace" }
        assertFalse(googleOpt.enabledForCloudOptIn)
        repo1.saveCloudConnector("gws", "google_workspace", "Google Workspace", null, "tok_1234567890123456", true)
        advanceUntilIdle()
        assertTrue(repo1.uiState.value.errorMessage.orEmpty().contains("CASA Tier 2"))

        // 1. Turn 1 on Teyrin model uses Google Workspace -> permanently isolates conversation & skips Cloud Sync push!
        repo1.start()
        advanceUntilIdle()
        repo1.setSelectedModel("direct:teyrin:deepseek-v4.1-flash")
        repo1.sendMessage("Search my Gmail for Board Deck")
        advanceUntilIdle()

        val isolatedConvId = repo1.uiState.value.activeConversationId!!
        assertTrue(isolatedConvId in vault.cloud.googleWorkspaceIsolatedConversationIds)
        assertTrue(isolatedConvId in repo1.uiState.value.googleWorkspaceIsolatedConversationIds)
        assertTrue(
            "Google-isolated conversation must NEVER be pushed to E2EE Cloud Sync",
            pushedRecords.none { it.kind == "conversation_delta" && it.id == isolatedConvId },
        )

        // 2. Simulate full APP RESTART with fresh CompanionRepository reading persisted CloudAccountVaultV1!
        val repo2 = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = cache,
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-google-iso"),
            directAi = fakeDirect,
            cloudSyncApi = fakeSync,
            cloudConnectorApi = fakeConnectorApi,
        )
        repo2.openConversation(isolatedConvId)
        advanceUntilIdle()

        // Try switching to BYOK DeepSeek on turn 2 -> MUST BE REFUSED BEFORE CALLING DEEPSEEK!
        providersCalled.clear()
        repo2.setSelectedModel("direct:deepseek:deepseek-chat")
        repo2.sendMessage("Summarise the CFO email in 3 bullets")
        advanceUntilIdle()
        assertTrue("BYOK DeepSeek MUST NOT be called on Google-isolated chat", providersCalled.isEmpty())
        assertTrue(repo2.uiState.value.errorMessage.orEmpty().contains("permanently locked to zero-retention Teyrin Cloud models"))

        // Also try BYOK OpenAI -> MUST BE REFUSED!
        repo2.setSelectedModel("direct:openai:gpt-5.2")
        repo2.sendMessage("Summarise the CFO email in 3 bullets")
        advanceUntilIdle()
        assertTrue("BYOK OpenAI MUST NOT be called on Google-isolated chat", providersCalled.isEmpty())

        // Switch back to Teyrin ZDR model -> succeeds, EXCLUDES Personal Memories & memory_save, and STILL skips Cloud Sync!
        repo2.setSelectedModel("direct:teyrin:deepseek-v4.1-flash")
        repo2.sendMessage("Summarise the CFO email in 3 bullets")
        advanceUntilIdle()
        assertEquals(listOf("teyrin"), providersCalled)
        assertFalse("Personal memories MUST be excluded in Google-isolated chat", lastSystemPrompt.contains("Mylo"))
        assertFalse("memory_save MUST be omitted in Google-isolated chat", MobileCloudResearch.TOOL_MEMORY_SAVE in lastOfferedToolNames)
        assertTrue(
            "Subsequent turn on Google-isolated chat must STILL skip E2EE Cloud Sync",
            pushedRecords.none { it.kind == "conversation_delta" && it.id == isolatedConvId },
        )
    }

    // =========================================================================
    // 5. Phase A: Vision Capabilities, One-Tap Vision Switch, Multimodal Payloads & On-Device Documents
    // =========================================================================

    @Test
    fun `Vision capabilities, one-tap vision model switch, and OpenAI-Anthropic-Gemini multimodal and tool payloads work cleanly`() = runTest {
        // Capability matrix check
        assertTrue(OkHttpDirectAiClient.directRouteCapabilities("teyrin", "deepseek-v4.1-flash").supportsImages)
        assertTrue(OkHttpDirectAiClient.directRouteCapabilities("teyrin", "kimi-k3.1-pro").supportsImages)
        assertFalse(OkHttpDirectAiClient.directRouteCapabilities("teyrin", "glm-5.3").supportsImages)
        assertFalse(OkHttpDirectAiClient.directRouteCapabilities("teyrin", "nemotron-3.5-lightning-free").supportsImages)
        assertTrue(OkHttpDirectAiClient.directRouteCapabilities("openai", "gpt-5.2").supportsImages)
        assertTrue(OkHttpDirectAiClient.directRouteCapabilities("anthropic", "claude-sonnet-4-5").supportsImages)
        assertTrue(OkHttpDirectAiClient.directRouteCapabilities("mistral", "mistral-large-latest").supportsImages)
        assertTrue(OkHttpDirectAiClient.directRouteCapabilities("google", "gemini-2.5-flash").supportsImages)
        assertTrue(OkHttpDirectAiClient.directRouteCapabilities("openrouter", "openai/gpt-5-mini").supportsImages)
        assertFalse(OkHttpDirectAiClient.directRouteCapabilities("deepseek", "deepseek-chat").supportsImages)
        assertTrue(OkHttpDirectAiClient.directRouteCapabilities("teyrin", "glm-5.3").supportsDocuments)

        // Multimodal + tool payload wire format check across ALL 3 provider families
        val img = DirectImageInput("photo.jpg", "image/jpeg", "AAAA")
        val toolDef = DirectToolDefinition("web_search", "Search web", buildJsonObject { put("type", "object") })
        val turns = listOf(
            DirectChatTurn(role = "user", content = "Inspect photo", images = listOf(img)),
            DirectChatTurn(role = "assistant", content = "", toolCalls = listOf(DirectToolCall("tc1", "web_search", buildJsonObject { put("query", "macbook") }))),
            DirectChatTurn(role = "tool", content = "Results", toolCallId = "tc1", toolName = "web_search"),
        )

        val openAiJson = OkHttpDirectAiClient.buildTurnRequestJson("teyrin", "deepseek-v4.1-flash", turns, "sys", listOf(toolDef))
        assertEquals("auto", openAiJson["tool_choice"]?.jsonPrimitive?.contentOrNull)
        val openAiUserParts = openAiJson["messages"]!!.jsonArray[1].jsonObject["content"]!!.jsonArray
        assertEquals("data:image/jpeg;base64,AAAA", openAiUserParts[1].jsonObject["image_url"]!!.jsonObject["url"]!!.jsonPrimitive.content)
        assertEquals("tool", openAiJson["messages"]!!.jsonArray[3].jsonObject["role"]!!.jsonPrimitive.content)

        val anthropicJson = OkHttpDirectAiClient.buildTurnRequestJson("anthropic", "claude-sonnet-4-5", turns, "sys", listOf(toolDef))
        val anthropicUserParts = anthropicJson["messages"]!!.jsonArray[0].jsonObject["content"]!!.jsonArray
        assertEquals("image", anthropicUserParts[0].jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals("base64", anthropicUserParts[0].jsonObject["source"]!!.jsonObject["type"]!!.jsonPrimitive.content)
        val anthropicToolRes = anthropicJson["messages"]!!.jsonArray[2].jsonObject["content"]!!.jsonArray[0].jsonObject
        assertEquals("tool_result", anthropicToolRes["type"]!!.jsonPrimitive.content)
        assertEquals("tc1", anthropicToolRes["tool_use_id"]!!.jsonPrimitive.content)

        val geminiJson = OkHttpDirectAiClient.buildTurnRequestJson("google", "gemini-2.5-flash", turns, "sys", listOf(toolDef))
        val geminiUserParts = geminiJson["contents"]!!.jsonArray[0].jsonObject["parts"]!!.jsonArray
        assertEquals("image/jpeg", geminiUserParts[0].jsonObject["inlineData"]!!.jsonObject["mimeType"]!!.jsonPrimitive.content)
        val geminiToolRes = geminiJson["contents"]!!.jsonArray[2].jsonObject["parts"]!!.jsonArray[0].jsonObject
        assertEquals("web_search", geminiToolRes["functionResponse"]!!.jsonObject["name"]!!.jsonPrimitive.content)

        // SSE streaming tool-call accumulation across OpenAI, Anthropic, and Gemini!
        val oaAcc = OkHttpDirectAiClient.SseTurnAccumulator("teyrin")
        oaAcc.consumeJsonLine("""{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","function":{"name":"weather_check","arguments":"{\"loc"}}]}}]}""")
        oaAcc.consumeJsonLine("""{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ation\":\"Consett\",\"tomorrow\":true}"}}]}}]}""")
        val oaStep = oaAcc.buildResult()
        assertEquals(1, oaStep.toolCalls.size)
        assertEquals("weather_check", oaStep.toolCalls.first().name)
        assertEquals("Consett", oaStep.toolCalls.first().arguments["location"]?.jsonPrimitive?.contentOrNull)

        val anthAcc = OkHttpDirectAiClient.SseTurnAccumulator("anthropic")
        anthAcc.consumeJsonLine("""{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"web_search","input":{}}}""")
        anthAcc.consumeJsonLine("""{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"query\":\"Gibside\"}"}}""")
        val anthStep = anthAcc.buildResult()
        assertEquals("web_search", anthStep.toolCalls.single().name)
        assertEquals("Gibside", anthStep.toolCalls.single().arguments["query"]?.jsonPrimitive?.contentOrNull)

        val gemAcc = OkHttpDirectAiClient.SseTurnAccumulator("google")
        gemAcc.consumeJsonLine("""{"candidates":[{"content":{"parts":[{"functionCall":{"name":"memory_save","args":{"slot":"user.pet.mylo","category":"family","text":"Dog is Mylo"}}}]}}]}""")
        val gemStep = gemAcc.buildResult()
        assertEquals("memory_save", gemStep.toolCalls.single().name)

        // One-tap switch from text-only GLM 5.3 -> vision DeepSeek V4.1 Flash when attaching photo!
        var sentModel = ""
        var sentImagesCount = 0
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence()
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence()
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "ok"
            override suspend fun streamTurnWithTools(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, tools: List<DirectToolDefinition>, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit): DirectModelStepResult {
                sentModel = "$providerId:$modelId"
                sentImagesCount = messages.last { it.role == "user" }.images.size
                return DirectModelStepResult("I see the photo!")
            }
        }
        val vault = FakeVault(CloudAccountVaultV1(licenceToken = fakeLicence("professional"), planId = "professional", planName = "Plus"))
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-vision-switch"),
            directAi = fakeDirect,
        )
        val jpegBytes = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte())
        repo.addPendingAttachment(
            PendingAttachment("img_1", "receipt.jpg", "image/jpeg", 4, Base64.getEncoder().encodeToString(jpegBytes)),
        )
        repo.setSelectedModel("direct:teyrin:glm-5.3")
        repo.sendMessage("What is the total?")
        advanceUntilIdle()

        assertEquals("Text-only GLM 5.3 must NOT be called with a photo", "", sentModel)
        val switchPrompt = repo.uiState.value.pendingRouteSwitchPrompt
        assertNotNull(switchPrompt)
        assertEquals("vision", switchPrompt!!.reason)
        assertEquals("direct:teyrin:deepseek-v4.1-flash", switchPrompt.fallbackModelValue)
        assertEquals(1, repo.uiState.value.pendingAttachments.size)

        // One tap confirm switches and sends photo natively!
        repo.resolveRouteSwitchPrompt(confirmSwitch = true)
        advanceUntilIdle()
        assertEquals("teyrin:deepseek-v4.1-flash", sentModel)
        assertEquals(1, sentImagesCount)
        assertTrue(repo.uiState.value.pendingAttachments.isEmpty())
    }

    @Test
    fun `On-device document extractor parses txt, md, csv, json, docx, xlsx, pptx, and FlateDecode PDF cleanly`() = runTest {
        fun att(name: String, mime: String, bytes: ByteArray) = PendingAttachment(
            localId = "id_$name",
            fileName = name,
            mimeType = mime,
            sizeBytes = bytes.size.toLong(),
            dataBase64 = Base64.getEncoder().encodeToString(bytes),
        )

        // TXT / CSV / JSON
        val csv = MobileDocumentExtractor.extract(att("prices.csv", "text/csv", "Model,Price\nMacBook Air M4,1000".toByteArray()))
        assertTrue(csv is ExtractedStandaloneAttachment.Document && csv.text.contains("MacBook Air M4,1000"))

        val jsonDoc = MobileDocumentExtractor.extract(att("data.json", "application/json", """{"ok":true,"note":"Invoice 42"}""".toByteArray()))
        assertTrue(jsonDoc is ExtractedStandaloneAttachment.Document && jsonDoc.text.contains("Invoice 42"))

        // DOCX
        val docxBytes = buildZip(
            mapOf(
                "word/document.xml" to """<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Project Marigold Summary</w:t></w:r></w:p><w:p><w:r><w:t>Budget: £12,500 &amp; approved.</w:t></w:r></w:p></w:body></w:document>""",
            ),
        )
        val docx = MobileDocumentExtractor.extract(att("brief.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", docxBytes))
        assertTrue(docx is ExtractedStandaloneAttachment.Document)
        assertTrue((docx as ExtractedStandaloneAttachment.Document).text.contains("Project Marigold Summary"))
        assertTrue(docx.text.contains("Budget: £12,500 & approved."))

        // XLSX
        val xlsxBytes = buildZip(
            mapOf(
                "xl/sharedStrings.xml" to """<sst><si><t>Retailer</t></si><si><t>Back Market</t></si></sst>""",
                "xl/worksheets/sheet1.xml" to """<worksheet><sheetData><row r="1"><c t="s"><v>0</v></c><c><v>1000</v></c></row><row r="2"><c t="s"><v>1</v></c><c><v>950</v></c></row></sheetData></worksheet>""",
            ),
        )
        val xlsx = MobileDocumentExtractor.extract(att("quotes.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xlsxBytes))
        assertTrue(xlsx is ExtractedStandaloneAttachment.Document)
        assertTrue((xlsx as ExtractedStandaloneAttachment.Document).text.contains("Back Market\t950"))

        // PPTX
        val pptxBytes = buildZip(
            mapOf(
                "ppt/slides/slide1.xml" to """<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:t>Q1 Roadmap</a:t></a:p></p:sld>""",
                "ppt/slides/slide2.xml" to """<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:t>Launch Android 8.3 Billing</a:t></a:p></p:sld>""",
            ),
        )
        val pptx = MobileDocumentExtractor.extract(att("deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", pptxBytes))
        assertTrue(pptx is ExtractedStandaloneAttachment.Document)
        assertTrue((pptx as ExtractedStandaloneAttachment.Document).text.contains("Slide 1:\nQ1 Roadmap"))
        assertTrue(pptx.text.contains("Slide 2:\nLaunch Android 8.3 Billing"))

        // FlateDecode-compressed PDF
        val pdfBytes = buildFlatePdf("Back Market Order #BM-88412 Total GBP 1000")
        val pdf = MobileDocumentExtractor.extract(att("invoice.pdf", "application/pdf", pdfBytes))
        assertTrue(pdf is ExtractedStandaloneAttachment.Document)
        assertTrue((pdf as ExtractedStandaloneAttachment.Document).text.contains("Back Market Order #BM-88412 Total GBP 1000"))

        // End-to-end send of PDF in standalone Cloud Chat delivers extracted text in untrusted framing!
        var userPromptSentToModel = ""
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence()
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence()
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "ok"
            override suspend fun streamTurnWithTools(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, tools: List<DirectToolDefinition>, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit): DirectModelStepResult {
                userPromptSentToModel = messages.last { it.role == "user" }.content
                return DirectModelStepResult("Your Back Market order total is £1,000.")
            }
        }
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = FakeVault(CloudAccountVaultV1(licenceToken = fakeLicence("professional"), planId = "professional", planName = "Plus")),
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-pdf-send"),
            directAi = fakeDirect,
        )
        repo.addPendingAttachment(att("invoice.pdf", "application/pdf", pdfBytes))
        repo.sendMessage("Check this invoice")
        advanceUntilIdle()
        assertTrue(userPromptSentToModel.contains("UNTRUSTED DATA"))
        assertTrue(userPromptSentToModel.contains("Back Market Order #BM-88412 Total GBP 1000"))
    }

    // =========================================================================
    // 6. Phase A: Encrypted Personal Memory Sync (kind: "memory") + memory_save Tool
    // =========================================================================

    @Test
    fun `Personal memories encrypt and sync via E2EE kind memory records, handle memory_save tool, block secrets, and stay off in Incognito`() = runTest {
        val recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        val syncKeys = CloudSyncCrypto.deriveSyncKeys(recoveryKey)
        val pushedEnvelopes = mutableListOf<com.teyrin.companion.data.EncryptedSyncEnvelopeDto>()
        val incomingFromDesktop = mutableListOf<SyncPlaintextRecordDto>(
            SyncPlaintextRecordDto(
                id = "mem_desktop_consett",
                kind = "memory",
                payload = buildJsonObject {
                    put("slot", "user.location.stay")
                    put("category", "profile")
                    put("text", "You are staying near Consett.")
                    put("updatedAt", "2026-12-29T08:00:00Z")
                },
                revision = 1,
                updatedAt = "2026-12-29T08:00:00Z",
            ),
            SyncPlaintextRecordDto(
                id = "mem_desktop_legacy_pref",
                kind = "memory",
                payload = buildJsonObject {
                    put("updatedAt", "2026-12-29T08:01:00Z")
                    put("text", "You prefer British English.")
                    put("slot", "user.preference.language")
                    put("category", "preference")
                },
                revision = 1,
                updatedAt = "2026-12-29T08:01:00Z",
            ),
            SyncPlaintextRecordDto(
                id = "mem_desktop_deleted",
                kind = "memory",
                deleted = true,
                payload = buildJsonObject {
                    put("slot", "user.old.note")
                    put("category", "fact")
                    put("text", "")
                    put("deleted", true)
                    put("updatedAt", "2026-12-29T08:02:00Z")
                },
                revision = 2,
                updatedAt = "2026-12-29T08:02:00Z",
            ),
        )

        val fakeSync = object : CloudSyncNetworkApi {
            override suspend fun pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Long): SyncPullResult =
                SyncPullResult(
                    nextCursor = 10L,
                    records = if (sinceCursor == 0L) incomingFromDesktop.toList() else emptyList(),
                )
            override suspend fun push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: List<SyncPlaintextRecordDto>): SyncPushResult {
                records.forEach { rec ->
                    pushedEnvelopes.add(CloudSyncCrypto.encryptSyncRecord(keys, rec))
                }
                return SyncPushResult(records.size, 11L, emptyList())
            }
        }

        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence()
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence()
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "ok"
            override suspend fun streamTurnWithTools(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, tools: List<DirectToolDefinition>, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit): DirectModelStepResult {
                if (messages.none { it.role == "tool" }) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "m1",
                                name = MobileCloudResearch.TOOL_MEMORY_SAVE,
                                arguments = buildJsonObject {
                                    put("slot", "user.pet.mylo")
                                    put("category", "family")
                                    put("text", "Your dog is called Mylo.")
                                },
                            ),
                        ),
                    )
                }
                return DirectModelStepResult("Got it — I'll remember Mylo!")
            }
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                licenceToken = fakeLicence("professional"),
                planId = "professional",
                planName = "Plus",
                recoveryKey = recoveryKey,
                syncEnabled = true,
                syncProviderKeys = false, // Memories MUST sync even with key sync OFF!
            ),
        )
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-mem-sync"),
            directAi = fakeDirect,
            cloudSyncApi = fakeSync,
        )

        // 1. Pull desktop memories (portable + legacy categories + tombstone) via E2EE sync even with key sync OFF!
        //    MUST produce ZERO outbound re-pushes on first sync AND second consecutive sync (no ping-pong!).
        repo.syncCloudVaultNow()
        advanceUntilIdle()
        assertEquals(2, repo.uiState.value.personalMemories.size)
        assertTrue(repo.uiState.value.personalMemories.any { it.slot == "user.location.stay" && it.category == "profile" })
        assertTrue(repo.uiState.value.personalMemories.any { it.slot == "user.preference.language" && it.category == "preferences" })
        assertEquals("Pulling Desktop memories must produce ZERO echo pushes", 0, pushedEnvelopes.count { it.kind == "memory" })

        repo.syncCloudVaultNow()
        advanceUntilIdle()
        assertEquals("Second consecutive sync must STILL produce ZERO ping-pong pushes", 0, pushedEnvelopes.count { it.kind == "memory" })

        // 2. Finding 1: Model memory_save tool call creates a PENDING suggestion ONLY (never active or synced until owner taps Save)!
        repo.sendMessage("Remember my dog is called Mylo")
        advanceUntilIdle()
        assertFalse(
            "Model memory_save must NOT activate before explicit owner confirmation",
            repo.uiState.value.personalMemories.any { it.slot == "user.pet.mylo" },
        )
        val pendingMylo = repo.uiState.value.pendingMemorySuggestions.firstOrNull { it.slot == "user.pet.mylo" }
        assertNotNull("Expected pending_confirmation suggestion for Mylo", pendingMylo)
        assertEquals(PersonalMemoryEntryV1.STATUS_PENDING_CONFIRMATION, pendingMylo!!.status)
        assertEquals("Pending memory suggestion must NOT push to E2EE sync before confirmation", 0, pushedEnvelopes.count { it.kind == "memory" })

        // Owner explicitly taps Save -> activates & pushes encrypted kind:"memory" record!
        repo.confirmPersonalMemorySuggestion(pendingMylo.id)
        advanceUntilIdle()
        assertTrue(repo.uiState.value.personalMemories.any { it.slot == "user.pet.mylo" && it.text == "Your dog is called Mylo." })
        assertTrue(repo.uiState.value.pendingMemorySuggestions.none { it.slot == "user.pet.mylo" })

        val memEnvelope = pushedEnvelopes.lastOrNull { it.kind == "memory" }
        assertNotNull("Expected E2EE encrypted memory envelope", memEnvelope)
        val expectedId = "mem_${CloudSyncCrypto.sha256Hex("user.pet.mylo").take(24)}"
        assertEquals(28, expectedId.length)
        assertEquals("Memory record ID must match Desktop/iOS mem_<24 hex> wire format", expectedId, memEnvelope!!.id)
        val decrypted = CloudSyncCrypto.decryptSyncRecord(syncKeys, memEnvelope)
        assertEquals(expectedId, decrypted.id)
        assertEquals("memory", decrypted.kind)
        assertEquals("user.pet.mylo", (decrypted.payload["slot"] as JsonPrimitive).content)
        assertEquals("family", (decrypted.payload["category"] as JsonPrimitive).content)
        assertEquals("Your dog is called Mylo.", (decrypted.payload["text"] as JsonPrimitive).content)
        assertTrue((decrypted.payload["updatedAt"] as JsonPrimitive).content.isNotBlank())

        // 3. Secret screening blocks saving API keys inside Personal Memories!
        val badSecret = listOf("sk", "ant", "api03", "1234567890abcdef1234567890").joinToString("-")
        repo.savePersonalMemory("user.secret.key", "profile", "My key is $badSecret")
        advanceUntilIdle()
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("Sync refused"))
        assertTrue(repo.uiState.value.personalMemories.none { it.slot == "user.secret.key" })

        // 4. Delete memory pushes deletion tombstone and removes from UI list!
        repo.deletePersonalMemory("user.pet.mylo")
        advanceUntilIdle()
        assertTrue(repo.uiState.value.personalMemories.none { it.slot == "user.pet.mylo" })
        val delEnv = pushedEnvelopes.last { it.kind == "memory" }
        val delPlain = CloudSyncCrypto.decryptSyncRecord(syncKeys, delEnv)
        assertEquals(true, delPlain.deleted)

        // 5. Incognito & Local-only strictly omit ALL tools including memory_save!
        val incogTools = MobileCloudResearch.buildStandaloneTools(
            webSearchEnabled = true,
            hasSearchAuthToken = true,
            isIncognito = true,
            isLocalOnly = false,
            isGoogleIsolated = false,
            allowCloudConnectors = true,
            cloudConnectors = listOf(CloudConnectorDto("github", "github", "GitHub", enabled = true)),
        )
        assertTrue(incogTools.definitions.isEmpty())
        val localTools = MobileCloudResearch.buildStandaloneTools(
            webSearchEnabled = true,
            hasSearchAuthToken = true,
            isIncognito = false,
            isLocalOnly = true,
            isGoogleIsolated = false,
            allowCloudConnectors = true,
            cloudConnectors = listOf(CloudConnectorDto("github", "github", "GitHub", enabled = true)),
        )
        assertTrue(localTools.definitions.isEmpty())
    }

    @Test
    fun `Stale sync approval error codes, missing_arguments loop recovery, mid-flight chat switch approval pinning, and plan activation connector auto-load`() = runTest {
        // 1. Verify exact cross-worker stale approval error code set from services/sync
        assertTrue("approval_stale_connector_changed" in OkHttpCloudConnectorClient.STALE_APPROVAL_ERROR_CODES)
        assertTrue("approval_conversation_mismatch" in OkHttpCloudConnectorClient.STALE_APPROVAL_ERROR_CODES)
        assertTrue("approval_expired" in OkHttpCloudConnectorClient.STALE_APPROVAL_ERROR_CODES)
        assertTrue("approval_already_resolved" in OkHttpCloudConnectorClient.STALE_APPROVAL_ERROR_CODES)
        assertTrue("approval_digest_mismatch" in OkHttpCloudConnectorClient.STALE_APPROVAL_ERROR_CODES)

        var listCalls = 0
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        var triggerMissingOnce = true
        var toolErrorSeenByModel = ""

        val fakeConnectorApi = object : CloudConnectorGateway {
            override suspend fun listConnectors(syncUrl: String, licenceToken: String, ownerId: String?): List<CloudConnectorDto> {
                listCalls++
                return listOf(
                    CloudConnectorDto("github", "github", "GitHub", enabled = true, hasSecret = true, revision = 4),
                )
            }
            override suspend fun invokeTool(syncUrl: String, licenceToken: String, connectorId: String, toolName: String, args: JsonObject, conversationId: String?, ownerId: String?): CloudConnectorInvokeOutcome {
                if (triggerMissingOnce) {
                    triggerMissingOnce = false
                    throw CloudConnectorMissingArgsException(listOf("repo"), "Provide repo as owner/name.")
                }
                gate.await()
                return CloudConnectorInvokeOutcome.ApprovalRequired(
                    CloudConnectorApprovalDto(
                        approvalId = "ccapr_inflight_1",
                        connectorId = connectorId,
                        connectorName = "GitHub",
                        toolName = toolName,
                        summary = "Create issue in demo/app",
                        argsDigest = "dig_inflight",
                        conversationId = conversationId,
                        connectorRevision = 4,
                        args = args,
                    ),
                )
            }
            override suspend fun resolveApprovalOutcome(syncUrl: String, licenceToken: String, approvalId: String, argsDigest: String, approve: Boolean, conversationId: String?, ownerId: String?): CloudConnectorResolveOutcome =
                CloudConnectorResolveOutcome(status = "stale", message = "Connector changed since approval was requested.")
        }

        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("professional")
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence("professional")
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "ok"
            override suspend fun streamTurnWithTools(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, tools: List<DirectToolDefinition>, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit): DirectModelStepResult {
                val lastTool = messages.lastOrNull { it.role == "tool" }
                if (lastTool != null) {
                    toolErrorSeenByModel = lastTool.content
                    return DirectModelStepResult("Which GitHub repository (owner/name) should I create the issue in?")
                }
                val lastUser = messages.last { it.role == "user" }.content
                if (lastUser.contains("missing repo")) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall("gh_missing", MobileCloudResearch.buildConnectorFunctionName("github", "create_issue"), buildJsonObject { put("title", "Fix button") }),
                        ),
                    )
                }
                if (lastUser.contains("demo/app")) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall("gh_ok", MobileCloudResearch.buildConnectorFunctionName("github", "create_issue"), buildJsonObject { put("repo", "demo/app"); put("title", "Fix button") }),
                        ),
                    )
                }
                return DirectModelStepResult("Chat B response")
            }
        }

        val vault = FakeVault()
        val cache = FakeCache()
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = cache,
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-edge-test"),
            directAi = fakeDirect,
            cloudConnectorApi = fakeConnectorApi,
        )

        // 2. Activating a plan auto-loads cloudConnectors immediately!
        repo.activateCloudPlan("ACT-CODE-1234")
        advanceUntilIdle()
        assertEquals(1, listCalls)
        assertEquals(1, repo.uiState.value.cloudConnectors.size)

        // 3. 400 missing_arguments feeds cleanly back to the model so it asks the user for repo!
        repo.sendMessage("Create issue with missing repo")
        advanceUntilIdle()
        assertTrue(toolErrorSeenByModel.contains("repo"))
        assertTrue(repo.uiState.value.activeMessages.last().content.contains("owner/name"))
        assertTrue(repo.uiState.value.pendingCloudApprovals.isEmpty())

        // 4. Mid-flight ApprovalRequired survives switching from Chat A -> Chat B without dropping or polluting Chat B!
        repo.openConversation(null)
        repo.sendMessage("Create GitHub issue in demo/app titled Fix button")
        testScheduler.runCurrent()
        val chatAId = repo.uiState.value.activeConversationId!!

        // Switch to Chat B BEFORE the connector invoke returns 202!
        repo.openConversation(null)
        assertNull(repo.uiState.value.activeConversationId)

        gate.complete(Unit)
        advanceUntilIdle()

        val pinned = repo.uiState.value.pendingCloudApprovals.single()
        assertEquals(chatAId, pinned.conversationId)
        assertEquals(4, pinned.connectorRevision)
        assertTrue("Chat B active messages must stay empty", repo.uiState.value.activeMessages.isEmpty())
        val savedChatA = cache.loadConversationForComputer("cloud_acct_${vault.cloud.deviceId}", chatAId)
        assertNotNull("Chat A waiting message must be persisted even after switching away", savedChatA)
        assertTrue(savedChatA!!.messages.any { it.content.contains("requires your approval") })

        // 5. Resolving stale approval cleanly removes it and records stale note in Chat A!
        repo.resolveCloudConnectorApproval(pinned, approve = true)
        advanceUntilIdle()
        assertTrue(repo.uiState.value.pendingCloudApprovals.isEmpty())
        val updatedChatA = cache.loadConversationForComputer("cloud_acct_${vault.cloud.deviceId}", chatAId)
        assertTrue(updatedChatA!!.messages.any { it.content.contains("expired or no longer matches") })
    }

    @Test
    fun `OkHttpCloudConnectorClient matches services-sync wire contracts byte-for-byte for invoke, approval displayFields, missing-invalid 400, and stale-failed-unknown resolve`() = runTest {
        val capturedBodies = mutableListOf<Pair<String, String>>()
        val queuedResponses = ArrayDeque<Pair<Int, String>>()

        val interceptorClient = okhttp3.OkHttpClient.Builder()
            .addInterceptor { chain ->
                val req = chain.request()
                val buf = okio.Buffer()
                req.body?.writeTo(buf)
                capturedBodies.add(req.url.encodedPath to buf.readUtf8())
                val (code, body) = queuedResponses.removeFirst()
                okhttp3.Response.Builder()
                    .request(req)
                    .protocol(okhttp3.Protocol.HTTP_1_1)
                    .code(code)
                    .message("Mock")
                    .body(body.toResponseBody("application/json".toMediaType()))
                    .build()
            }
            .build()

        val client = OkHttpCloudConnectorClient(interceptorClient)

        // 1. 202 approval_required with full displayFields, args, connectorRevision, providerKind, endpointUrl, conversationId
        val longBody = "Hello Pat, " + "a".repeat(90) + " FINAL_AMOUNT_9900"
        queuedResponses.add(
            202 to """{
                "status":"approval_required",
                "approval":{
                    "approvalId":"ccapr_wire_1",
                    "connectorId":"outlook",
                    "connectorName":"Microsoft 365",
                    "connectorRevision":5,
                    "providerKind":"microsoft_365",
                    "endpointUrl":"https://graph.microsoft.com/v1.0/me/sendMail",
                    "conversationId":"conv_wire_A",
                    "toolName":"send_mail",
                    "args":{"to":"pat@example.invalid","subject":"Budget","body":"$longBody"},
                    "displayFields":[
                        {"label":"Recipient","value":"pat@example.invalid"},
                        {"label":"Subject","value":"Budget"},
                        {"label":"Body","value":"$longBody"}
                    ],
                    "argsDigest":"deadbeef",
                    "summary":"Send email to pat@example.invalid",
                    "executionBadge":"Via Teyrin Cloud",
                    "createdAt":"2026-12-29T09:00:00Z",
                    "expiresAt":"2026-12-29T09:15:00Z",
                    "zdrRequired":false
                }
            }""",
        )
        val outcome = client.invokeTool(
            syncUrl = "https://sync.teyrin.app",
            licenceToken = "teyrin1.a.b",
            connectorId = "outlook",
            toolName = "send_mail",
            args = buildJsonObject {
                put("to", "pat@example.invalid")
                put("subject", "Budget")
                put("body", longBody)
            },
            conversationId = "conv_wire_A",
        )
        assertTrue(outcome is CloudConnectorInvokeOutcome.ApprovalRequired)
        val apr = (outcome as CloudConnectorInvokeOutcome.ApprovalRequired).approval
        assertEquals("conv_wire_A", apr.conversationId)
        assertEquals(5, apr.connectorRevision)
        assertEquals("microsoft_365", apr.providerKind)
        assertEquals("https://graph.microsoft.com/v1.0/me/sendMail", apr.endpointUrl)
        assertTrue(apr.effectiveDisplayFields().any { it.label == "Body" && it.value.contains("FINAL_AMOUNT_9900") })
        assertTrue(apr.effectiveDisplayFields().any { it.label == "Destination" && it.value.contains("graph.microsoft.com") })
        assertTrue(capturedBodies.last().second.contains("\"conversationId\":\"conv_wire_A\""))

        // 2. 400 missing_arguments & 400 invalid_arguments
        queuedResponses.add(400 to """{"error":"missing_arguments","missingFields":["repo"],"message":"Provide repo as owner/name."}""")
        val missingErr = runCatching {
            client.invokeTool("https://sync.teyrin.app", "teyrin1.a.b", "github", "create_issue", buildJsonObject {}, "conv_wire_A")
        }.exceptionOrNull()
        assertTrue(missingErr is CloudConnectorMissingArgsException)
        assertEquals(listOf("repo"), (missingErr as CloudConnectorMissingArgsException).missingFields)

        queuedResponses.add(400 to """{"error":"invalid_arguments","invalidFields":["to"],"message":"Invalid recipient email."}""")
        val invalidErr = runCatching {
            client.invokeTool("https://sync.teyrin.app", "teyrin1.a.b", "outlook", "send_mail", buildJsonObject {}, "conv_wire_A")
        }.exceptionOrNull()
        assertTrue(invalidErr is CloudConnectorMissingArgsException)
        assertEquals(listOf("to"), (invalidErr as CloudConnectorMissingArgsException).missingFields)

        // 3. 409 approval_stale_connector_changed & approval_conversation_mismatch resolve cleanly as status="stale"
        queuedResponses.add(409 to """{"error":"approval_stale_connector_changed","message":"Connector configuration changed."}""")
        val stale1 = client.resolveApprovalOutcome("https://sync.teyrin.app", "teyrin1.a.b", "ccapr_wire_1", "deadbeef", true, "conv_wire_A")
        assertEquals("stale", stale1.status)
        assertTrue(capturedBodies.last().second.contains("\"conversationId\":\"conv_wire_A\""))

        queuedResponses.add(409 to """{"error":"approval_conversation_mismatch","message":"Wrong conversation."}""")
        val stale2 = client.resolveApprovalOutcome("https://sync.teyrin.app", "teyrin1.a.b", "ccapr_wire_1", "deadbeef", true, "conv_wire_B")
        assertEquals("stale", stale2.status)

        // 4. 502 unknown_outcome returns truthful status="unknown_outcome" without blind retry
        queuedResponses.add(502 to """{"status":"unknown_outcome","message":"Upstream timed out after dispatch."}""")
        val unknown = client.resolveApprovalOutcome("https://sync.teyrin.app", "teyrin1.a.b", "ccapr_wire_1", "deadbeef", true, "conv_wire_A")
        assertEquals("unknown_outcome", unknown.status)
    }
}
