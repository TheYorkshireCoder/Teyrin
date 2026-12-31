package com.teyrin.companion

import com.teyrin.companion.data.BootstrapResponseDto
import com.teyrin.companion.data.CachedSnapshot
import com.teyrin.companion.data.CloudAccountVaultV1
import com.teyrin.companion.data.CloudSyncCrypto
import com.teyrin.companion.data.CloudSyncHandoffResponseDto
import com.teyrin.companion.data.CloudSyncNetworkApi
import com.teyrin.companion.data.CompanionApi
import com.teyrin.companion.data.CompanionCacheStore
import com.teyrin.companion.data.CompanionCredentials
import com.teyrin.companion.data.CompanionCredentialStore
import com.teyrin.companion.data.CompanionHttpException
import com.teyrin.companion.data.CompanionPreferences
import com.teyrin.companion.data.CompanionRepository
import com.teyrin.companion.data.CompanionSocket
import com.teyrin.companion.data.ComputerCloudStatusDto
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.ConversationDetailDto
import com.teyrin.companion.data.DerivedSyncKeys
import com.teyrin.companion.data.DirectAiGateway
import com.teyrin.companion.data.DirectChatTurn
import com.teyrin.companion.data.ModelOptionDto
import com.teyrin.companion.data.OutboxItem
import com.teyrin.companion.data.PairRequestDto
import com.teyrin.companion.data.PairResponseDto
import com.teyrin.companion.data.PlanCode
import com.teyrin.companion.data.ProjectsResponseDto
import com.teyrin.companion.data.SyncPlaintextRecordDto
import com.teyrin.companion.data.SyncPullResult
import com.teyrin.companion.data.SyncPushResult
import com.teyrin.companion.data.WsEnvelopeDto
import java.io.File
import java.util.Base64
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import okhttp3.Call
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class AutoSubscriptionSyncAndLocationTest {

    private fun makeLicenceToken(plan: String = "professional"): String {
        val payload = Base64.getUrlEncoder().withoutPadding().encodeToString(
            """{"plan":"$plan","paidThrough":1999999999000,"expiresAt":1999999999000,"subscriptionId":"sub_1","deviceId":"phone-auto"}"""
                .toByteArray(),
        )
        return "teyrin1.$payload.sig"
    }

    @Test
    fun `manifest declares approximate location only and omits fine location and GPS feature`() {
        val manifestFile = sequenceOf(
            File("src/main/AndroidManifest.xml"),
            File("app/src/main/AndroidManifest.xml"),
        ).firstOrNull { it.exists() }
            ?: error("Could not locate AndroidManifest.xml")
        val text = manifestFile.readText()
        assertTrue(text.contains("android.permission.ACCESS_COARSE_LOCATION"))
        assertFalse(text.contains("android.permission.ACCESS_FINE_LOCATION"))
        assertFalse(text.contains("android.hardware.location.gps"))
    }

    @Test
    fun `paired phone detects computer Plus plan, allows dismissing banner, and clears prompt after import`() = runTest {
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        val store = TestCredentialStore(
            creds = CompanionCredentials(
                serverUrl = "https://mac.example.ts.net",
                accessToken = "tok",
                deviceId = "phone-auto",
                hostName = "Hedley's Mac",
            ),
        )
        val repo = CompanionRepository(
            scope = scope,
            credentialStore = store,
            cacheStore = TestCacheStore(),
            api = object : BaseStubApi() {
                override suspend fun bootstrap(creds: CompanionCredentials) = BootstrapResponseDto(
                    hostName = "Hedley's Mac",
                    protocolVersion = "2026-12-05.2",
                    computerCloudStatus = ComputerCloudStatusDto(
                        hasPaidPlan = true,
                        planId = "professional",
                        planName = "Plus",
                        syncEnabled = true,
                    ),
                )

                override suspend fun requestCloudSyncHandoff(creds: CompanionCredentials, automatic: Boolean) =
                    CloudSyncHandoffResponseDto(
                        activationCode = "CODE-1234",
                        billingUrl = "https://billing.teyrin.app",
                        planId = "professional",
                        planName = "Plus",
                        recoveryKey = recoveryKey,
                        syncEnabled = true,
                        syncProviderKeys = false,
                        syncServiceUrl = "https://sync.teyrin.app",
                    )
            },
            socket = NoOpSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = FakeDirectAi(makeLicenceToken("professional")),
            cloudSyncApi = FakeCloudSyncApi(),
        )

        repo.start()
        scope.advanceUntilIdle()

        assertTrue(repo.uiState.value.shouldPromptComputerCloudImport)
        assertEquals("Plus", repo.uiState.value.computerCloudPlanName)

        repo.dismissComputerCloudBanner()
        assertFalse(repo.uiState.value.shouldPromptComputerCloudImport)

        repo.importCloudFromPairedComputer()
        scope.advanceUntilIdle()

        assertEquals("Plus", repo.uiState.value.cloudPlanName)
        assertTrue(repo.uiState.value.cloudSyncEnabled)
        assertFalse(repo.uiState.value.shouldPromptComputerCloudImport)
        // The computer has key sync off, so it stays off here.
        assertFalse(repo.uiState.value.cloudSyncProviderKeys)
    }

    /** The computer answers an automatic request once, then only if the owner is asked. */
    private fun linkingApi(asked: MutableList<Boolean>, recoveryKey: String, covers: Boolean = true) =
        object : BaseStubApi() {
            override suspend fun bootstrap(creds: CompanionCredentials) = BootstrapResponseDto(
                hostName = "Mac",
                protocolVersion = "2026-12-05.2",
                computerCloudStatus = ComputerCloudStatusDto(
                    hasPaidPlan = true,
                    planId = "professional",
                    planName = "Plus",
                    syncEnabled = true,
                    phonesLinkThemselves = covers,
                ),
            )

            override suspend fun requestCloudSyncHandoff(
                creds: CompanionCredentials,
                automatic: Boolean,
            ): CloudSyncHandoffResponseDto {
                asked += automatic
                if (automatic && asked.size > 1) throw CompanionHttpException(409, "Ask on this phone first.")
                return CloudSyncHandoffResponseDto(
                    activationCode = "CODE-1234",
                    billingUrl = "https://billing.teyrin.app",
                    planId = "professional",
                    planName = "Plus",
                    recoveryKey = recoveryKey,
                    syncEnabled = true,
                    syncProviderKeys = true,
                    syncServiceUrl = "https://sync.teyrin.app",
                )
            }
        }

    private fun linkingRepo(scope: TestScope, api: CompanionApi, store: TestCredentialStore) = CompanionRepository(
        scope = scope,
        credentialStore = store,
        cacheStore = TestCacheStore(),
        api = api,
        socket = NoOpSocket(),
        cacheDir = File(System.getProperty("java.io.tmpdir")),
        directAi = FakeDirectAi(makeLicenceToken("professional")),
        cloudSyncApi = FakeCloudSyncApi(),
    )

    private fun pairedStore() = TestCredentialStore(
        creds = CompanionCredentials(
            serverUrl = "https://mac.example.ts.net",
            accessToken = "tok",
            deviceId = "phone-auto",
            hostName = "Mac",
        ),
    )

    @Test
    fun `a paired phone gets the plan, chats and model keys with nothing to press`() = runTest {
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val asked = mutableListOf<Boolean>()
        val repo = linkingRepo(scope, linkingApi(asked, CloudSyncCrypto.generateRecoveryKey()), pairedStore())

        repo.start()
        scope.advanceUntilIdle()

        assertEquals(listOf(true), asked)
        assertEquals("Plus", repo.uiState.value.cloudPlanName)
        assertTrue(repo.uiState.value.cloudSyncEnabled)
        assertTrue(repo.uiState.value.cloudSyncProviderKeys)
        assertFalse(repo.uiState.value.shouldPromptComputerCloudImport)
    }

    @Test
    fun `an older computer is never asked without a press`() = runTest {
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val asked = mutableListOf<Boolean>()
        val api = linkingApi(asked, CloudSyncCrypto.generateRecoveryKey(), covers = false)
        val repo = linkingRepo(scope, api, pairedStore())

        repo.start()
        scope.advanceUntilIdle()

        assertTrue(asked.isEmpty())
        assertTrue(repo.uiState.value.shouldPromptComputerCloudImport)
    }

    @Test
    fun `clearing the plan from the phone is not undone behind the owner's back`() = runTest {
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val asked = mutableListOf<Boolean>()
        val store = pairedStore()
        val api = linkingApi(asked, CloudSyncCrypto.generateRecoveryKey())
        val repo = linkingRepo(scope, api, store)
        repo.start()
        scope.advanceUntilIdle()

        repo.signOutCloudAccount()
        scope.advanceUntilIdle()
        repo.refreshSummaryOnly()
        scope.advanceUntilIdle()

        assertNull(repo.uiState.value.cloudPlanName)
        assertNull(repo.uiState.value.errorMessage)

        // Nor when the app is opened again.
        val reopened = linkingRepo(scope, api, store)
        reopened.start()
        scope.advanceUntilIdle()
        assertNull(reopened.uiState.value.cloudPlanName)
        assertEquals(1, asked.size)
        assertTrue(reopened.uiState.value.shouldPromptComputerCloudImport)
        assertTrue(repo.uiState.value.shouldPromptComputerCloudImport)
    }

    @Test
    fun `one code brings the plan and the chats, and half of one is refused`() {
        val key = CloudSyncCrypto.generateRecoveryKey()
        val whole = PlanCode("ABCDE-FGHJK-MNPQR-STUVW", key)
        assertEquals(whole, PlanCode.read(whole.text))
        assertEquals(whole, PlanCode.read("  " + whole.text.lowercase().chunked(50).joinToString("\n")))
        assertEquals(PlanCode("ABCDE-FGHJK-MNPQR-STUVW", null), PlanCode.read("ABCDE-FGHJK-MNPQR-STUVW"))
        assertEquals(PlanCode(null, key), PlanCode.read(key))
        assertTrue(runCatching { PlanCode.read(whole.text.dropLast(6)) }.isFailure)
    }

    @Test
    fun `entering one code on a phone with no computer brings the chats too`() = runTest {
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val key = CloudSyncCrypto.generateRecoveryKey()
        val store = TestCredentialStore()
        val repo = linkingRepo(scope, object : BaseStubApi() {}, store)

        repo.activateCloudPlan(PlanCode("ABCDE-FGHJK-MNPQR-STUVW", key).text)
        scope.advanceUntilIdle()

        assertEquals("Plus", repo.uiState.value.cloudPlanName)
        assertTrue(repo.uiState.value.cloudSyncEnabled)
        assertTrue(repo.uiState.value.cloudSyncProviderKeys)
        assertEquals(key, store.loadCloudAccount().recoveryKey)
    }

    @Test
    fun `pairing with cloudHandoffReady automatically brings the plan, sync and model keys`() = runTest {
        val scope = TestScope(StandardTestDispatcher(testScheduler))
        val recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        var handoffCalls = 0
        val store = TestCredentialStore()
        val repo = CompanionRepository(
            scope = scope,
            credentialStore = store,
            cacheStore = TestCacheStore(),
            api = object : BaseStubApi() {
                override suspend fun pair(serverUrl: String, fingerprint: String, request: PairRequestDto) =
                    PairResponseDto(
                        deviceId = "phone-auto",
                        accessToken = "paired-tok",
                        hostName = "Hedley's Mac",
                        protocolVersion = "2026-12-05.2",
                        cloudHandoffReady = true,
                    )

                override suspend fun bootstrap(creds: CompanionCredentials) = BootstrapResponseDto(
                    hostName = "Hedley's Mac",
                    protocolVersion = "2026-12-05.2",
                    computerCloudStatus = ComputerCloudStatusDto(
                        hasPaidPlan = true,
                        planId = "professional",
                        planName = "Plus",
                        syncEnabled = true,
                    ),
                )

                override suspend fun requestCloudSyncHandoff(creds: CompanionCredentials, automatic: Boolean): CloudSyncHandoffResponseDto {
                    handoffCalls += 1
                    return CloudSyncHandoffResponseDto(
                        activationCode = "ACT-9999",
                        billingUrl = "https://billing.teyrin.app",
                        planId = "professional",
                        planName = "Plus",
                        recoveryKey = recoveryKey,
                        syncEnabled = true,
                        syncProviderKeys = true,
                        syncServiceUrl = "https://sync.teyrin.app",
                    )
                }
            },
            socket = NoOpSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = FakeDirectAi(makeLicenceToken("professional")),
            cloudSyncApi = FakeCloudSyncApi(),
        )

        repo.pairManual("https://mac.example.ts.net", "pair_1234567890abcdef", "Pixel")
        scope.advanceUntilIdle()

        assertEquals(1, handoffCalls)
        assertEquals("Plus", repo.uiState.value.cloudPlanName)
        assertTrue(repo.uiState.value.cloudSyncEnabled)
        // Model keys follow the computer, where the owner has already chosen.
        assertTrue(repo.uiState.value.cloudSyncProviderKeys)
    }

    @Test
    fun `formatChatPreview strips weather and gallery JSON blocks and citation markers`() {
        val raw = "```teyrin-weather\n{\"location\":\"Northumberland, United Kingdom\"}\n```\nCool and breezy today [[cite:web_1]]."
        assertEquals(
            "Cool and breezy today .",
            com.teyrin.companion.data.MobileCloudResearch.formatChatPreview(raw),
        )
        val bareWeather = "teyrin-weather {\"location\":\"Northumberland, United Kingdom\"}"
        assertEquals(
            "Weather forecast",
            com.teyrin.companion.data.MobileCloudResearch.formatChatPreview(bareWeather),
        )
        val galleryOnly = "```teyrin-gallery\n{\"title\":\"Hexham Abbey\"}\n```"
        assertEquals(
            "Photos",
            com.teyrin.companion.data.MobileCloudResearch.formatChatPreview(galleryOnly),
        )
        val tableWithVerdict = """
            | Rank | Quote | Total |
            | --- | --- | --- |
            | 1 | B | £995 |
            | 2 | A | £1,008 |

            B is cheapest at £995, saving £13 over A.
        """.trimIndent()
        assertEquals(
            "B is cheapest at £995, saving £13 over A.",
            com.teyrin.companion.data.MobileCloudResearch.formatChatPreview(tableWithVerdict),
        )
        val tableOnly = """
            | Quote | Total | Extra |
            |---|---|---|
            | B | £995 | Best |
            | A | £1,008 | +£13 |
        """.trimIndent()
        assertEquals(
            "B £995 Best · A £1,008 +£13",
            com.teyrin.companion.data.MobileCloudResearch.formatChatPreview(tableOnly),
        )
    }

    @Test
    fun `QuoteComparisonCalculator computes exact pence totals, VAT caveat and flags unknown amounts`() {
        val prompt =
            "Three quotes. A is GBP 840 plus 20% VAT. B is GBP 950 including VAT plus GBP 45 delivery. C is GBP 1010 all in. Rank by total in a table and tell me the saving over second place. No web."
        val res = com.teyrin.companion.data.QuoteComparisonCalculator.evaluate(prompt)
        assertNotNull(res)
        assertEquals("GBP", res!!.currencyCode)
        assertEquals(listOf("B", "A", "C"), res.rankedItems.map { it.label })
        assertEquals(listOf(99_500L, 100_800L, 101_000L), res.rankedItems.map { it.totalMinor })
        assertEquals(1_300L, res.savingOverSecondMinor)
        assertEquals(100_400L, res.deliveryVatCaveat?.adjustedTotalMinor)
        assertEquals("B", res.deliveryVatCaveat?.adjustedWinnerLabel)
        assertEquals(400L, res.deliveryVatCaveat?.adjustedSavingMinor)

        val guidance = com.teyrin.companion.data.QuoteComparisonCalculator.computeVerifiedGuidance(prompt)
        assertNotNull(guidance)
        assertTrue(guidance!!.contains("Winner: B at £995, saving £13 over A (£1,008)"))
        assertFalse(guidance.contains("do NOT recalculate", ignoreCase = true))

        val trickyCases = listOf(
            "Three quotes. A is £500 ex VAT. B is £590 inc VAT. Which is cheaper?",
            "Two quotes. A is £1.5m. B is £900,000. Rank them.",
            "Two quotes. A is £30 a month for 24 months. B is £600 total. Which is cheaper?",
            "Three quotes. A is £1,000 and quote B is £900 plus 20% VAT. C is £1,150. Rank them.",
            "Two quotes. A is £900 plus £80 fitting. B is £950 including fitting. Compare.",
            "Two quotes. A is £2,000 less £300 trade-in. B is £1,800. Which is cheaper?",
            "Two quotes. A is $1,000. B is £900. Compare totals.",
        )
        for (tricky in trickyCases) {
            assertEquals(
                "Expected fail-closed null for: $tricky",
                null,
                com.teyrin.companion.data.QuoteComparisonCalculator.evaluate(tricky),
            )
        }

        val incomplete = com.teyrin.companion.data.QuoteComparisonCalculator.evaluate(
            "Two quotes. A is £500 plus delivery TBC. B is £620 all in. Rank them.",
        )
        assertNotNull(incomplete)
        assertEquals(1, incomplete!!.rankedItems.size)
        assertEquals(1, incomplete.incompleteItems.size)
        assertEquals("A", incomplete.incompleteItems.first().label)
    }

    @Test
    fun `insertRichCardsAfterOpeningVerdict keeps verdict above weather and gallery cards`() {
        val weather = "```teyrin-weather\n{\"location\":\"Gibside\"}\n```"
        val gallery = "```teyrin-gallery\n{\"title\":\"Gibside\"}\n```"
        val multi = "Verdict: Yes, Gibside is worth a short visit.\n\n1. Park at the Stables."
        val out = com.teyrin.companion.data.MobileCloudResearch.insertRichCardsAfterOpeningVerdict(
            multi,
            listOf(weather, gallery),
        )
        assertTrue(out.startsWith("Verdict: Yes, Gibside"))
        assertTrue(out.indexOf("Verdict:") < out.indexOf("```teyrin-weather"))
        assertTrue(out.indexOf("```teyrin-weather") < out.indexOf("1. Park at the Stables."))

        val single = "Verdict: Wait at £1,000."
        val singleOut = com.teyrin.companion.data.MobileCloudResearch.insertRichCardsAfterOpeningVerdict(
            single,
            listOf(weather),
        )
        assertTrue(singleOut.startsWith("Verdict: Wait"))
        assertTrue(singleOut.indexOf("Verdict:") < singleOut.indexOf("```teyrin-weather"))
    }

    @Test
    fun `PlayBilling defaultPlans match canonical licensing computer limits (3, 3, 5)`() {
        val byId = com.teyrin.companion.data.MobileStoreCatalog.defaultPlans.associateBy { it.planId }
        assertEquals(3, byId["cloud_sync"]?.computersIncluded)
        assertEquals(3, byId["professional"]?.computersIncluded)
        assertEquals(5, byId["pro"]?.computersIncluded)
        assertTrue(byId["professional"]!!.features.any { it.contains("3 computers") })
        assertTrue(byId["pro"]!!.features.any { it.contains("5 computers") })
        assertTrue(byId["pro"]!!.summary.contains("5 computers"))
    }

    private class FakeDirectAi(private val token: String) : DirectAiGateway {
        override suspend fun requestFreePass(billingUrl: String, deviceId: String): String = token
        override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String): String = token
        override suspend fun renewPlan(billingUrl: String, licence: String): String = token
        override suspend fun streamReply(
            providerId: String,
            modelId: String,
            messages: List<DirectChatTurn>,
            systemPrompt: String?,
            billingUrl: String,
            authToken: String,
            onCallCreated: (Call) -> Unit,
            onDelta: (String) -> Unit,
        ): String = ""
    }

    private class FakeCloudSyncApi : CloudSyncNetworkApi {
        override suspend fun pull(
            baseUrl: String,
            licenceToken: String,
            deviceName: String,
            keys: DerivedSyncKeys,
            sinceCursor: Long,
        ) = SyncPullResult(nextCursor = sinceCursor, records = emptyList())

        override suspend fun push(
            baseUrl: String,
            licenceToken: String,
            deviceName: String,
            keys: DerivedSyncKeys,
            records: List<SyncPlaintextRecordDto>,
        ) = SyncPushResult(accepted = records.size, cursor = 1L, skippedIds = emptyList())
    }

    internal class TestCredentialStore(
        private var creds: CompanionCredentials? = null,
        private var cloudAccount: CloudAccountVaultV1 = CloudAccountVaultV1(deviceId = "phone-auto"),
    ) : CompanionCredentialStore {
        private var prefs = CompanionPreferences()
        override fun loadCredentials(): CompanionCredentials? = creds
        override fun saveCredentials(credentials: CompanionCredentials) { creds = credentials }
        override fun clearCredentials() { creds = null }
        override fun loadCloudAccount(): CloudAccountVaultV1 = cloudAccount
        override fun saveCloudAccount(account: CloudAccountVaultV1) { cloudAccount = account }
        override fun clearCloudAccount() { cloudAccount = CloudAccountVaultV1(deviceId = "phone-auto") }
        override fun loadPreferences(): CompanionPreferences = prefs
        override fun savePreferences(preferences: CompanionPreferences) { prefs = preferences }
    }

    internal class TestCacheStore : CompanionCacheStore {
        private val snapshots = mutableMapOf<String, CachedSnapshot>()
        private val conversations = mutableMapOf<String, ConversationDetailDto>()
        private val seqs = mutableMapOf<String, Long>()
        private val outbox = mutableListOf<OutboxItem>()
        override fun loadSnapshot(): CachedSnapshot? = snapshots["default"]
        override fun saveSnapshot(snapshot: CachedSnapshot) { snapshots["default"] = snapshot }
        override fun loadSnapshotForComputer(computerId: String): CachedSnapshot? = snapshots[computerId]
        override fun saveSnapshotForComputer(computerId: String, snapshot: CachedSnapshot) { snapshots[computerId] = snapshot }
        override fun loadConversation(conversationId: String): ConversationDetailDto? = conversations[conversationId]
        override fun saveConversation(detail: ConversationDetailDto) { conversations[detail.id] = detail }
        override fun deleteConversation(conversationId: String) { conversations.remove(conversationId) }
        override fun loadConversationForComputer(computerId: String, conversationId: String): ConversationDetailDto? =
            conversations["$computerId:$conversationId"]
        override fun saveConversationForComputer(computerId: String, detail: ConversationDetailDto) {
            conversations["$computerId:${detail.id}"] = detail
        }
        override fun deleteConversationForComputer(computerId: String, conversationId: String) {
            conversations.remove("$computerId:$conversationId")
        }
        override fun loadLastSeq(): Long = seqs["default"] ?: 0L
        override fun saveLastSeq(seq: Long) { seqs["default"] = seq }
        override fun loadLastSeqForComputer(computerId: String): Long = seqs[computerId] ?: 0L
        override fun saveLastSeqForComputer(computerId: String, seq: Long) { seqs[computerId] = seq }
        override fun listOutbox(): List<OutboxItem> = outbox.toList()
        override fun enqueueOutbox(item: OutboxItem) { outbox.add(item) }
        override fun updateOutboxError(id: String, error: String?) {}
        override fun removeOutbox(id: String) { outbox.removeAll { it.id == id } }
        override fun clearComputerData(computerId: String) {}
        override fun clearAll() {}
    }

    internal class NoOpSocket : CompanionSocket {
        override fun connect(
            credentials: CompanionCredentials,
            lastSeqProvider: () -> Long,
            onStateChanged: (ConnectionState) -> Unit,
            onEvent: (WsEnvelopeDto) -> Unit,
        ) = Unit
        override fun disconnect() = Unit
    }

    internal open class BaseStubApi : CompanionApi {
        override suspend fun pair(serverUrl: String, fingerprint: String, request: PairRequestDto): PairResponseDto = throw UnsupportedOperationException()
        override suspend fun bootstrap(creds: CompanionCredentials): BootstrapResponseDto = throw UnsupportedOperationException()
        override suspend fun listModels(creds: CompanionCredentials): List<ModelOptionDto> = emptyList()
        override suspend fun getConversation(creds: CompanionCredentials, conversationId: String): ConversationDetailDto = throw UnsupportedOperationException()
        override suspend fun renameConversation(creds: CompanionCredentials, conversationId: String, title: String): ConversationDetailDto = throw UnsupportedOperationException()
        override suspend fun pinConversation(creds: CompanionCredentials, conversationId: String, pinned: Boolean): ConversationDetailDto = throw UnsupportedOperationException()
        override suspend fun deleteConversation(creds: CompanionCredentials, conversationId: String) {}
        override suspend fun startChat(creds: CompanionCredentials, request: com.teyrin.companion.data.ChatStartRequestDto) = throw UnsupportedOperationException()
        override suspend fun cancelChat(creds: CompanionCredentials, runId: String) {}
        override suspend fun clearIncognito(creds: CompanionCredentials, conversationId: String) {}
        override suspend fun uploadAttachment(creds: CompanionCredentials, request: com.teyrin.companion.data.AttachmentUploadRequestDto) = throw UnsupportedOperationException()
        override suspend fun uploadEphemeralIncognitoAttachment(creds: CompanionCredentials, request: com.teyrin.companion.data.EphemeralIncognitoAttachmentRequestDto) = throw UnsupportedOperationException()
        override suspend fun downloadArtifact(creds: CompanionCredentials, artifactId: String, versionId: String, destFile: File): File = throw UnsupportedOperationException()
        override suspend fun selectProject(creds: CompanionCredentials, projectId: String): ProjectsResponseDto = throw UnsupportedOperationException()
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
}
