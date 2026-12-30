package com.teyrin.companion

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
import com.teyrin.companion.data.CloudConnectorResultDto
import com.teyrin.companion.data.CloudConnectorTestResponse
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
import com.teyrin.companion.data.DirectModelStepResult
import com.teyrin.companion.data.DirectToolCall
import com.teyrin.companion.data.DirectToolDefinition
import com.teyrin.companion.data.IssuedActivationCode
import com.teyrin.companion.data.MobileCloudResearch
import com.teyrin.companion.data.MobileWeatherForecast
import com.teyrin.companion.data.MobileWeatherSlot
import com.teyrin.companion.data.OutboxItem
import com.teyrin.companion.data.PairRequestDto
import com.teyrin.companion.data.PairResponseDto
import com.teyrin.companion.data.StorePurchaseVerificationResult
import com.teyrin.companion.data.SyncPlaintextRecordDto
import com.teyrin.companion.data.SyncPullResult
import com.teyrin.companion.data.SyncPushResult
import java.io.File
import java.util.Base64
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.Call
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class PhaseS25MobileStandaloneTest {

    private fun fakeLicence(plan: String = "professional"): String {
        val raw = """{"subscriptionId":"google_sub_1","deviceId":"dev-android-1","plan":"$plan","paidThrough":2000000000000,"expiresAt":2000000000000}"""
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

    private class NoopCache : CompanionCacheStore {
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

    private class NoopApi : CompanionApi {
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

    private class NoopSocket : CompanionSocket {
        override fun connect(
            credentials: CompanionCredentials,
            lastSeqProvider: () -> Long,
            onStateChanged: (com.teyrin.companion.data.ConnectionState) -> Unit,
            onEvent: (com.teyrin.companion.data.WsEnvelopeDto) -> Unit,
        ) {}
        override fun disconnect() {}
    }

    @Test
    fun `Phase S2_5 standalone mobile model tool loop handles Web Search, Fetch, Weather cards, verified citations, and E2EE citation sync`() = runTest {
        val searchQueries = mutableListOf<String>()
        val fetchedUrls = mutableListOf<String>()
        val pushedRecords = mutableListOf<SyncPlaintextRecordDto>()
        val toolResultsSeen = mutableListOf<String>()
        var offeredToolNamesLastCall: List<String> = emptyList()

        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence()
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence()
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "unused"

            override suspend fun searchWeb(
                billingUrl: String,
                authToken: String,
                query: String,
                maxResults: Int,
                includeImages: Boolean,
            ): CloudWebSearchResult {
                searchQueries.add(query)
                return CloudWebSearchResult(
                    provider = "brave",
                    results = listOf(
                        CloudSearchResultItem(
                            title = "Beamish Museum",
                            url = "https://www.beamish.org.uk/visit/",
                            snippet = "Open 10am to 4pm daily.",
                        ),
                    ),
                    images = listOf(
                        CloudSearchImageItem(
                            url = "https://upload.wikimedia.org/wikipedia/commons/beamish.jpg",
                            alt = "Beamish street",
                            sourceUrl = "https://en.wikipedia.org/wiki/Beamish_Museum",
                            attribution = "Wikimedia Commons",
                        ),
                    ),
                )
            }

            override suspend fun fetchPublicPage(
                billingUrl: String,
                authToken: String,
                url: String,
                maxChars: Int,
            ): CloudPageFetchResult {
                fetchedUrls.add(url)
                return CloudPageFetchResult(
                    url = url,
                    finalUrl = url,
                    title = "Gibside | National Trust",
                    text = "Woodland walks and dog-friendly cafe.",
                )
            }

            override suspend fun fetchOpenMeteoWeather(
                locationQuery: String?,
                approxLat: Double?,
                approxLon: Double?,
                tomorrow: Boolean,
            ) = MobileWeatherForecast(
                location = "Consett, UK",
                dateLabel = "Tomorrow",
                tempRangeC = "7–9°C",
                summary = "Mainly dry and partly cloudy",
                bestWindow = "10:00–13:00",
                hourly = listOf(
                    MobileWeatherSlot("09:00", 7, 15, "partly_cloudy"),
                    MobileWeatherSlot("11:00", 8, 20, "partly_cloudy"),
                    MobileWeatherSlot("13:00", 9, 25, "cloud"),
                ),
            )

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
            ): DirectModelStepResult {
                offeredToolNamesLastCall = tools.map { it.name }
                val hasToolResponses = messages.any { it.role == "tool" }
                if (!hasToolResponses && tools.any { it.name == MobileCloudResearch.TOOL_WEB_SEARCH }) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "call_fetch",
                                name = MobileCloudResearch.TOOL_WEB_FETCH,
                                arguments = buildJsonObject { put("url", "https://www.nationaltrust.org.uk/gibside") },
                            ),
                            DirectToolCall(
                                id = "call_weather",
                                name = MobileCloudResearch.TOOL_WEATHER_CHECK,
                                arguments = buildJsonObject {
                                    put("location", "Consett, UK")
                                    put("tomorrow", true)
                                },
                            ),
                            DirectToolCall(
                                id = "call_search",
                                name = MobileCloudResearch.TOOL_WEB_SEARCH,
                                arguments = buildJsonObject {
                                    put("query", "Beamish museum opening hours visit")
                                    put("include_images", true)
                                },
                            ),
                        ),
                    )
                }
                messages.filter { it.role == "tool" }.forEach { toolResultsSeen.add(it.content) }
                val reply = "Beamish opens at 10am [[cite:c3]] and Gibside is dog friendly [[cite:c1]] [[cite:hallucinated99]] [source]."
                onDelta(reply)
                return DirectModelStepResult(text = reply)
            }
        }

        val fakeSync = object : CloudSyncNetworkApi {
            override suspend fun pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Long) =
                SyncPullResult(sinceCursor, emptyList())
            override suspend fun push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: List<SyncPlaintextRecordDto>): SyncPushResult {
                pushedRecords.addAll(records)
                return SyncPushResult(records.size, records.size.toLong(), emptyList())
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
                cloudWebSearchEnabled = true,
            ),
        )
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = NoopCache(),
            api = NoopApi(),
            socket = NoopSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-s25-test"),
            directAi = fakeDirect,
            cloudSyncApi = fakeSync,
        )

        repo.sendMessage("What's the weather in Consett tomorrow and things to do near Beamish museum? Also check https://www.nationaltrust.org.uk/gibside")
        advanceUntilIdle()

        assertEquals(1, fetchedUrls.size)
        assertEquals(1, searchQueries.size)
        assertTrue(toolResultsSeen.any { it.contains("UNTRUSTED LIVE WEB RESULTS") })

        val assistant = repo.uiState.value.activeMessages.last { it.role == "assistant" }
        assertEquals(3, assistant.citations.size)
        assertTrue(assistant.content.contains("```teyrin-weather"))
        assertTrue(assistant.content.contains("```teyrin-gallery"))
        assertTrue(assistant.content.contains("[[cite:c1]]"))
        assertTrue(assistant.content.contains("[[cite:c3]]"))
        assertFalse("Hallucinated citation markers must be stripped", assistant.content.contains("hallucinated99"))
        assertFalse("Bare [source] markers must be stripped", assistant.content.contains("[source]"))
        assertTrue(assistant.toolSteps.any { it.label == "Searched the web" })
        assertTrue(assistant.toolSteps.any { it.label == "Checked the weather" })

        // Verify E2EE Cloud Sync record preserves verified citations for Desktop continuity!
        val convRec = pushedRecords.lastOrNull { it.kind == "conversation_delta" }
        assertNotNull(convRec)
        val syncedMsgs = convRec!!.payload["messages"] as JsonArray
        val syncedAssistant = syncedMsgs.last() as JsonObject
        val syncedCites = syncedAssistant["citations"] as JsonArray
        assertEquals(3, syncedCites.size)

        // Verify disabling Cloud Web Search omits web_search / web_fetch / weather_check tools and makes ZERO search calls:
        val searchesBefore = searchQueries.size
        repo.setCloudWebSearchEnabled(false)
        repo.sendMessage("What are the latest opening hours today for Beamish?")
        advanceUntilIdle()
        assertEquals(searchesBefore, searchQueries.size)
        assertFalse(MobileCloudResearch.TOOL_WEB_SEARCH in offeredToolNamesLastCall)
        assertFalse(MobileCloudResearch.TOOL_WEATHER_CHECK in offeredToolNamesLastCall)

        // Verify sensitive prompts NEVER enable place image thumbnails:
        assertTrue(MobileCloudResearch.isSafeForPlaceImages("What's to do near Beamish museum"))
        assertFalse(MobileCloudResearch.isSafeForPlaceImages("Check my medical diagnosis and invoice for bob@example.com"))
    }

    @Test
    fun `Phase S2_5 Google Play purchase auto-generates E2EE Recovery Key and issues Desktop activation code`() = runTest {
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro")
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence("pro")
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "ok"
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
            ) =
                StorePurchaseVerificationResult(
                    licence = fakeLicence("pro"),
                    planId = "pro",
                    planName = "Pro",
                    paidThrough = 2_000_000_000_000L,
                    productId = productId,
                )
            override suspend fun issueDesktopActivationCode(billingUrl: String, licence: String) =
                IssuedActivationCode(code = "ABCD-EFGH-JKLM-NPQR-2345", expiresAt = 2_000_000_000_000L)
        }
        val fakeSync = object : CloudSyncNetworkApi {
            override suspend fun pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Long) =
                SyncPullResult(sinceCursor, emptyList())
            override suspend fun push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: List<SyncPlaintextRecordDto>) =
                SyncPushResult(0, 0, emptyList())
        }

        val vault = FakeVault()
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = NoopCache(),
            api = NoopApi(),
            socket = NoopSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-s25-play"),
            directAi = fakeDirect,
            cloudSyncApi = fakeSync,
        )

        repo.completeGooglePlayPurchase("tok_play_pro_123", "com.teyrin.sub.pro.monthly")
        advanceUntilIdle()

        val state = repo.uiState.value
        assertEquals("pro", state.cloudPlanId)
        assertEquals("google", state.storeSubscriptionOrigin)
        assertTrue(state.cloudSyncEnabled)
        assertTrue("Phone-first purchase must create the recovery key", state.hasCloudRecoveryKey)
        assertTrue("Subscribing is the yes for model keys too", state.cloudSyncProviderKeys)
        assertNull("The key is there to find, not pushed at people", state.shownRecoveryKey)
        repo.showRecoveryKey()
        val recoveryKey = repo.uiState.value.shownRecoveryKey!!
        assertTrue(recoveryKey.startsWith("TEYRIN-SYNC-"))

        repo.issueDesktopActivationCode()
        advanceUntilIdle()
        assertEquals("ABCD-EFGH-JKLM-NPQR-2345-$recoveryKey", repo.uiState.value.issuedDesktopActivationCode)
    }

    @Test
    fun `Phase S2_5 Cloud Connectors enforce Google Workspace ZDR lock, Rule 3 inline approvals, and sign-out cleanup`() = runTest {
        var resolveApprovedCalled = false
        val fakeConnectorApi = object : CloudConnectorGateway {
            private val connectors = mutableListOf(
                CloudConnectorDto(
                    connectorId = "github",
                    providerKind = "github",
                    displayName = "GitHub",
                    enabled = true,
                    hasSecret = true,
                    revision = 1,
                ),
                CloudConnectorDto(
                    connectorId = "google_workspace",
                    providerKind = "google_workspace",
                    displayName = "Google Workspace",
                    enabled = true,
                    hasSecret = true,
                    zdrRequired = true,
                    revision = 1,
                ),
            )

            override suspend fun listConnectors(syncUrl: String, licenceToken: String, ownerId: String?) = connectors.toList()
            override suspend fun testConnector(syncUrl: String, licenceToken: String, connectorId: String, ownerId: String?) =
                CloudConnectorTestResponse(ok = true, message = "Connected via Teyrin Cloud.")
            override suspend fun invokeTool(
                syncUrl: String,
                licenceToken: String,
                connectorId: String,
                toolName: String,
                args: JsonObject,
                conversationId: String?,
                ownerId: String?,
            ): CloudConnectorInvokeOutcome {
                if (toolName == "create_issue") {
                    return CloudConnectorInvokeOutcome.ApprovalRequired(
                        CloudConnectorApprovalDto(
                            approvalId = "ccapr_1",
                            connectorId = connectorId,
                            connectorName = "GitHub",
                            toolName = toolName,
                            summary = "Create GitHub issue in demo/app",
                            argsDigest = "abc123digest",
                            executionBadge = "Via Teyrin Cloud",
                            conversationId = conversationId,
                            connectorRevision = 1,
                            args = args,
                            displayFields = listOf(
                                CloudConnectorDisplayFieldDto("Repository", "demo/app"),
                                CloudConnectorDisplayFieldDto("Title", "Mobile sync test"),
                            ),
                        ),
                    )
                }
                return CloudConnectorInvokeOutcome.Completed(
                    CloudConnectorResultDto(
                        toolName = toolName,
                        content = """[{"id":1,"title":"Open issue"}]""",
                        zdrRequired = connectorId == "google_workspace",
                    ),
                )
            }

            override suspend fun resolveApproval(
                syncUrl: String,
                licenceToken: String,
                approvalId: String,
                argsDigest: String,
                approve: Boolean,
                ownerId: String?,
            ): CloudConnectorResultDto? {
                if (approve && argsDigest == "abc123digest") {
                    resolveApprovedCalled = true
                    return CloudConnectorResultDto(toolName = "create_issue", content = "Created #42")
                }
                return null
            }
        }

        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("professional")
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence("professional")
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "Done"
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
            ): DirectModelStepResult {
                val lastUser = messages.lastOrNull { it.role == "user" }?.content.orEmpty()
                if (lastUser.contains("Gmail", ignoreCase = true)) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "call_gmail",
                                name = MobileCloudResearch.buildConnectorFunctionName("google_workspace", "search_gmail"),
                                arguments = buildJsonObject { put("query", "invoices") },
                            ),
                        ),
                    )
                }
                if (lastUser.contains("GitHub issue", ignoreCase = true)) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "call_gh",
                                name = MobileCloudResearch.buildConnectorFunctionName("github", "create_issue"),
                                arguments = buildJsonObject {
                                    put("repo", "demo/app")
                                    put("title", "Mobile sync test")
                                    put("body", "Please verify mobile sync.")
                                },
                            ),
                        ),
                    )
                }
                return DirectModelStepResult("Done")
            }
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                licenceToken = fakeLicence("professional"),
                planId = "professional",
                planName = "Plus",
                providerApiKeys = mapOf(
                    "openai" to com.teyrin.companion.data.StoredProviderKeyV1(
                        apiKey = listOf("test", "openai", "fixture", "123456").joinToString("_"),
                        updatedAt = "2026-12-29T00:00:00Z",
                    ),
                ),
            ),
        )
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = NoopCache(),
            api = NoopApi(),
            socket = NoopSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir"), "teyrin-s25-cc"),
            directAi = fakeDirect,
            cloudConnectorApi = fakeConnectorApi,
        )

        repo.refreshCloudConnectors()
        advanceUntilIdle()
        assertEquals(2, repo.uiState.value.cloudConnectors.size)

        // 1. Google Workspace cloud connector MUST block non-ZDR BYOK OpenAI model!
        repo.setSelectedModel("direct:openai:gpt-5.2")
        repo.sendMessage("Check my Gmail messages for invoices")
        advanceUntilIdle()
        assertTrue(
            repo.uiState.value.errorMessage.orEmpty().contains("zero-retention Teyrin Cloud model"),
        )

        // 2. Write GitHub cloud action MUST surface inline Rule 3 approval card pinned to conversation:
        repo.openConversation(null)
        repo.setSelectedModel("direct:teyrin:deepseek-v4.1-flash")
        repo.sendMessage("Create a GitHub issue for mobile sync test")
        advanceUntilIdle()
        assertEquals(1, repo.uiState.value.pendingCloudApprovals.size)
        assertFalse(resolveApprovedCalled)
        val approval = repo.uiState.value.pendingCloudApprovals.first()
        assertEquals("Via Teyrin Cloud", approval.executionBadge)
        assertEquals(repo.uiState.value.activeConversationId, approval.conversationId)

        // 3. Approving sends exact pinned digest and clears pending card:
        repo.resolveCloudConnectorApproval(approval, approve = true)
        advanceUntilIdle()
        assertTrue(resolveApprovedCalled)
        assertTrue(repo.uiState.value.pendingCloudApprovals.isEmpty())

        // 4. Sign out clears all Cloud Connector state cleanly:
        repo.signOutCloudAccount()
        advanceUntilIdle()
        assertTrue(repo.uiState.value.cloudConnectors.isEmpty())
        assertTrue(repo.uiState.value.pendingCloudApprovals.isEmpty())
        assertNull(repo.uiState.value.issuedDesktopActivationCode)
        assertNull(repo.uiState.value.shownRecoveryKey)
    }
}
