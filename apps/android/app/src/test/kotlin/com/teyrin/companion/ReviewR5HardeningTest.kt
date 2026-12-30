package com.teyrin.companion

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Cloud
import androidx.compose.material.icons.rounded.WaterDrop
import com.teyrin.companion.data.BootstrapResponseDto
import com.teyrin.companion.data.CachedSnapshot
import com.teyrin.companion.data.ChatMessageDto
import com.teyrin.companion.data.ChatStartRequestDto
import com.teyrin.companion.data.ChatStartResponseDto
import com.teyrin.companion.data.CloudAccountVaultV1
import com.teyrin.companion.data.CloudBriefingDto
import com.teyrin.companion.data.CloudBriefingSaveRequest
import com.teyrin.companion.data.CloudConnectorDto
import com.teyrin.companion.data.CloudConnectorGateway
import com.teyrin.companion.data.CloudConnectorToolDto
import com.teyrin.companion.data.CloudOwnerMigrateResult
import com.teyrin.companion.data.CloudPushAndBriefingsGateway
import com.teyrin.companion.data.CloudSyncCrypto
import com.teyrin.companion.data.CloudSyncHandoffResponseDto
import com.teyrin.companion.data.CloudSyncHttpException
import com.teyrin.companion.data.CloudSyncNetworkApi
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
import com.teyrin.companion.data.DirectToolDefinition
import com.teyrin.companion.data.MobileCloudResearch
import com.teyrin.companion.data.MobileWeatherForecast
import com.teyrin.companion.data.MobileWeatherSlot
import com.teyrin.companion.data.OkHttpCloudSyncClient
import com.teyrin.companion.data.OkHttpDirectAiClient
import com.teyrin.companion.data.OutboxItem
import com.teyrin.companion.data.PairRequestDto
import com.teyrin.companion.data.PairResponseDto
import com.teyrin.companion.data.StorePurchaseVerificationResult
import com.teyrin.companion.data.SyncPlaintextRecordDto
import com.teyrin.companion.data.SyncPullResult
import com.teyrin.companion.data.SyncPushResult
import com.teyrin.companion.ui.parseWeatherCard
import com.teyrin.companion.ui.weatherIconFor
import java.io.File
import java.nio.file.Files
import java.util.Base64
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ReviewR5HardeningTest {

    private fun fakeLicence(plan: String = "pro", deviceId: String = "dev-android-r5"): String {
        val raw = """{"subscriptionId":"sub_r5_1","deviceId":"$deviceId","plan":"$plan","paidThrough":2000000000000,"expiresAt":2000000000000}"""
        val b64 = Base64.getUrlEncoder().withoutPadding().encodeToString(raw.toByteArray())
        return listOf("teyrin1", b64, "fakesig").joinToString(".")
    }

    private fun createTempDir(): File = Files.createTempDirectory("teyrin_r5_test").toFile()

    private class FakeVault(
        initialCloud: CloudAccountVaultV1 = CloudAccountVaultV1(),
        var creds: CompanionCredentials? = null,
    ) : CompanionCredentialStore {
        var cloud = initialCloud
        var prefs = CompanionPreferences()
        override fun loadCredentials(): CompanionCredentials? = creds
        override fun saveCredentials(credentials: CompanionCredentials) { creds = credentials }
        override fun clearCredentials() { creds = null }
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

    private open class StubApi : CompanionApi {
        override suspend fun pair(serverUrl: String, fingerprint: String, request: PairRequestDto): PairResponseDto = throw UnsupportedOperationException()
        override suspend fun bootstrap(creds: CompanionCredentials): BootstrapResponseDto = BootstrapResponseDto(protocolVersion = "1", hostName = creds.hostName, latestSeq = 1L)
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

    private class InMemoryCloudBackend {
        val connectorsByOwner = mutableMapOf<String, MutableList<CloudConnectorDto>>()
        val briefingsByOwner = mutableMapOf<String, MutableList<CloudBriefingDto>>()
        val recordsByNamespace = mutableMapOf<String, MutableList<SyncPlaintextRecordDto>>()
        val migrateCalls = mutableListOf<Pair<String, String>>()
        var failMigrateWith404 = false

        val syncApi = object : CloudSyncNetworkApi {
            override suspend fun pull(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                sinceCursor: Long,
            ): SyncPullResult {
                val recs = recordsByNamespace[keys.namespaceId].orEmpty()
                return SyncPullResult(nextCursor = maxOf(sinceCursor, recs.size.toLong()), records = recs)
            }

            override suspend fun push(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                records: List<SyncPlaintextRecordDto>,
            ): SyncPushResult {
                val list = recordsByNamespace.getOrPut(keys.namespaceId) { mutableListOf() }
                list.addAll(records)
                return SyncPushResult(accepted = records.size, cursor = list.size.toLong(), skippedIds = emptyList())
            }

            override suspend fun migrateCloudOwner(
                baseUrl: String,
                licenceToken: String,
                fromOwnerId: String,
                targetOwnerId: String,
            ): CloudOwnerMigrateResult {
                migrateCalls.add(fromOwnerId to targetOwnerId)
                if (failMigrateWith404) {
                    throw CloudSyncHttpException(
                        statusCode = 404,
                        errorCode = "not_found",
                        message = OkHttpCloudSyncClient.CLOUD_MIGRATE_UNSUPPORTED_MESSAGE,
                    )
                }
                val movedConnectors = connectorsByOwner.remove(fromOwnerId).orEmpty()
                val destConnectors = connectorsByOwner.getOrPut(targetOwnerId) { mutableListOf() }
                movedConnectors.forEach { c ->
                    destConnectors.removeAll { it.connectorId == c.connectorId }
                    destConnectors.add(c)
                }
                val movedBriefings = briefingsByOwner.remove(fromOwnerId).orEmpty()
                val destBriefings = briefingsByOwner.getOrPut(targetOwnerId) { mutableListOf() }
                movedBriefings.forEach { b ->
                    destBriefings.removeAll { it.id == b.id }
                    destBriefings.add(b)
                }
                return CloudOwnerMigrateResult(
                    ok = true,
                    connectors = movedConnectors.size,
                    briefings = movedBriefings.size,
                    pushDevices = 1,
                )
            }
        }

        val connectorApi = object : CloudConnectorGateway {
            override suspend fun listConnectors(syncUrl: String, licenceToken: String, ownerId: String?): List<CloudConnectorDto> =
                connectorsByOwner[ownerId.orEmpty()].orEmpty().toList()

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
            ): CloudConnectorDto {
                val dto = CloudConnectorDto(
                    connectorId = connectorId,
                    providerKind = providerKind,
                    displayName = displayName,
                    enabled = enabled,
                    hasSecret = !secret.isNullOrBlank(),
                    tools = listOf(CloudConnectorToolDto("search_mail", "Search mail", readOnly = true)),
                )
                val bucket = connectorsByOwner.getOrPut(ownerId.orEmpty()) { mutableListOf() }
                bucket.removeAll { it.connectorId == connectorId }
                bucket.add(dto)
                return dto
            }
        }

        val briefingApi = object : CloudPushAndBriefingsGateway {
            override suspend fun listCloudBriefings(syncUrl: String, licenceToken: String, ownerId: String?): List<CloudBriefingDto> =
                briefingsByOwner[ownerId.orEmpty()].orEmpty().toList()

            override suspend fun saveCloudBriefing(
                syncUrl: String,
                licenceToken: String,
                request: CloudBriefingSaveRequest,
                ownerId: String?,
            ): CloudBriefingDto {
                val dto = CloudBriefingDto(
                    id = request.id,
                    title = request.title,
                    scheduleKind = request.scheduleKind,
                    hourUtc = request.hourUtc,
                    minuteUtc = request.minuteUtc,
                    enabled = request.enabled,
                    includeWeather = request.includeWeather,
                    weatherLocation = request.weatherLocation,
                    includeConnectorIds = request.includeConnectorIds,
                )
                val bucket = briefingsByOwner.getOrPut(ownerId.orEmpty()) { mutableListOf() }
                bucket.removeAll { it.id == request.id }
                bucket.add(dto)
                return dto
            }
        }
    }

    private fun purchaseDirectAi(): DirectAiGateway = object : DirectAiGateway {
        override suspend fun requestFreePass(billingUrl: String, deviceId: String) = listOf("teyrinf1", "free", "sig").joinToString(".")
        override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro", deviceId)
        override suspend fun renewPlan(billingUrl: String, licence: String) = licence
        override suspend fun streamReply(
            providerId: String,
            modelId: String,
            messages: List<DirectChatTurn>,
            systemPrompt: String?,
            billingUrl: String,
            authToken: String,
            onCallCreated: (Call) -> Unit,
            onDelta: (String) -> Unit,
        ) = "ok"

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
        ): StorePurchaseVerificationResult = StorePurchaseVerificationResult(
            licence = fakeLicence("pro", deviceId),
            planId = "pro",
            planName = "Pro",
            paidThrough = 2_000_000_000_000L,
            productId = productId,
        )
    }

    // -------------------------------------------------------------------------
    // Finding 3: Buy on Android (auto-creating unshared key), add connector &
    // briefing, then join computer's vault BOTH by typing key AND by paired
    // computer handoff -> BOTH connector and briefing migrate and remain visible!
    // -------------------------------------------------------------------------
    @Test
    fun `Finding 3 migrates phone connector and briefing when joining computer vault by typed Recovery Key after store purchase`() = runTest {
        val backend = InMemoryCloudBackend()
        val computerKey = CloudSyncCrypto.generateRecoveryKey()
        val syntheticPlayToken = listOf("play", "tok", "r5", "typed").joinToString("_")
        val syntheticConnectorCred = listOf("m365", "demo", "cred", "r5").joinToString("_")

        val vault = FakeVault(CloudAccountVaultV1(deviceId = "phone-r5-typed", recoveryKey = null))
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = purchaseDirectAi(),
            cloudSyncApi = backend.syncApi,
            cloudConnectorApi = backend.connectorApi,
            cloudPushBriefingsApi = backend.briefingApi,
        )

        // 1. Buy on Android -> auto-creates unshared Recovery Key
        repo.completeGooglePlayPurchase(syntheticPlayToken, "teyrin_pro_monthly")
        advanceUntilIdle()

        assertFalse("Auto-created purchase key must NOT be marked shared yet", vault.cloud.recoveryKeySharedWithOtherDevices)
        assertNotNull("Purchase must auto-create a Recovery Key", vault.cloud.recoveryKey)
        val purchaseOwnerId = vault.cloud.resolvedOwnerId()

        // 2. Add a cloud connector and a cloud briefing under the unshared purchase owner
        repo.saveCloudConnector(
            connectorId = "m365_phone",
            providerKind = "microsoft_365",
            displayName = "Microsoft 365",
            endpointUrl = null,
            secret = syntheticConnectorCred,
            enabled = true,
        )
        repo.saveCloudBriefing(
            CloudBriefingSaveRequest(
                id = "brief_morning",
                title = "Morning Roundup",
                scheduleKind = "daily",
                includeConnectorIds = listOf("m365_phone"),
            ),
        )
        advanceUntilIdle()

        assertEquals(listOf("m365_phone"), repo.uiState.value.cloudConnectors.map { it.connectorId })
        assertEquals(listOf("brief_morning"), repo.uiState.value.cloudBriefings.map { it.id })
        assertEquals(1, backend.connectorsByOwner[purchaseOwnerId]?.size)
        assertEquals(1, backend.briefingsByOwner[purchaseOwnerId]?.size)

        // 3. Join the computer's vault by typing its Recovery Key
        val computerOwnerId = CloudSyncCrypto.deriveOwnerId(computerKey, vault.cloud.personalOwnerSecret)
        assertNotEquals(purchaseOwnerId, computerOwnerId)

        repo.connectCloudSyncVault(computerKey)
        advanceUntilIdle()

        assertEquals("POST /v1/cloud-owner/migrate must move from purchase owner to computer owner", listOf(purchaseOwnerId to computerOwnerId), backend.migrateCalls)
        assertTrue("Joining computer's vault must flip recoveryKeySharedWithOtherDevices to true", vault.cloud.recoveryKeySharedWithOtherDevices)
        assertEquals(computerOwnerId, vault.cloud.resolvedOwnerId())
        assertEquals("Migrated connector must remain visible", listOf("m365_phone"), repo.uiState.value.cloudConnectors.map { it.connectorId })
        assertEquals("Migrated briefing must remain visible", listOf("brief_morning"), repo.uiState.value.cloudBriefings.map { it.id })
        assertEquals(1, backend.connectorsByOwner[computerOwnerId]?.size)
        assertEquals(1, backend.briefingsByOwner[computerOwnerId]?.size)
    }

    @Test
    fun `Finding 3 migrates phone connector and briefing when joining computer vault via paired-computer handoff after store purchase`() = runTest {
        val backend = InMemoryCloudBackend()
        val computerKey = CloudSyncCrypto.generateRecoveryKey()
        val syntheticPlayToken = listOf("play", "tok", "r5", "handoff").joinToString("_")
        val syntheticConnectorCred = listOf("m365", "demo", "cred", "handoff").joinToString("_")
        val creds = CompanionCredentials(
            serverUrl = "https://mac.local:8443",
            accessToken = listOf("comp", "tok", "r5").joinToString("_"),
            deviceId = "mac-r5-1",
            hostName = "Studio Mac",
            fingerprint = "fp-mac-r5",
        )
        val handoffApi = object : StubApi() {
            override suspend fun requestCloudSyncHandoff(creds: CompanionCredentials, automatic: Boolean): CloudSyncHandoffResponseDto =
                CloudSyncHandoffResponseDto(
                    activationCode = "HANDOFF-R5-001",
                    billingUrl = "https://billing.teyrin.app",
                    planId = "pro",
                    planName = "Pro",
                    recoveryKey = computerKey,
                    syncEnabled = true,
                    syncProviderKeys = false,
                    syncServiceUrl = "https://sync.teyrin.app",
                )
        }

        val vault = FakeVault(
            initialCloud = CloudAccountVaultV1(deviceId = "phone-r5-handoff", recoveryKey = null),
            creds = creds,
        )
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = FakeCache(),
            api = handoffApi,
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = purchaseDirectAi(),
            cloudSyncApi = backend.syncApi,
            cloudConnectorApi = backend.connectorApi,
            cloudPushBriefingsApi = backend.briefingApi,
        )

        // 1. Buy on Android -> auto-creates unshared key
        repo.completeGooglePlayPurchase(syntheticPlayToken, "teyrin_pro_monthly")
        advanceUntilIdle()
        assertFalse(vault.cloud.recoveryKeySharedWithOtherDevices)
        val purchaseOwnerId = vault.cloud.resolvedOwnerId()

        // 2. Add connector & briefing on phone
        repo.saveCloudConnector(
            connectorId = "m365_handoff",
            providerKind = "microsoft_365",
            displayName = "Microsoft 365",
            endpointUrl = null,
            secret = syntheticConnectorCred,
            enabled = true,
        )
        repo.saveCloudBriefing(
            CloudBriefingSaveRequest(
                id = "brief_handoff",
                title = "Evening Digest",
                scheduleKind = "daily",
                includeConnectorIds = listOf("m365_handoff"),
            ),
        )
        advanceUntilIdle()

        // 3. Join computer's vault via paired-computer handoff
        val computerOwnerId = CloudSyncCrypto.deriveOwnerId(computerKey, vault.cloud.personalOwnerSecret)
        repo.importCloudFromPairedComputer()
        advanceUntilIdle()

        assertEquals(listOf(purchaseOwnerId to computerOwnerId), backend.migrateCalls)
        assertTrue("Handoff join must flip recoveryKeySharedWithOtherDevices to true", vault.cloud.recoveryKeySharedWithOtherDevices)
        assertEquals(computerOwnerId, vault.cloud.resolvedOwnerId())
        assertEquals("Migrated connector must remain visible after handoff", listOf("m365_handoff"), repo.uiState.value.cloudConnectors.map { it.connectorId })
        assertEquals("Migrated briefing must remain visible after handoff", listOf("brief_handoff"), repo.uiState.value.cloudBriefings.map { it.id })
    }

    // -------------------------------------------------------------------------
    // Finding 4: Leaving an already-shared vault (whether joined via key/handoff
    // OR after syncing with another device) MUST NOT steal connectors/briefings!
    // -------------------------------------------------------------------------
    @Test
    fun `Finding 4 leaving an already-shared vault does NOT steal connectors or briefings from other devices`() = runTest {
        val backend = InMemoryCloudBackend()
        val sharedKeyA = CloudSyncCrypto.generateRecoveryKey()
        val separateKeyB = CloudSyncCrypto.generateRecoveryKey()
        val separateKeyC = CloudSyncCrypto.generateRecoveryKey()
        val syntheticPlayToken = listOf("play", "tok", "r5", "shared").joinToString("_")
        val syntheticConnectorCred = listOf("m365", "demo", "cred", "shared").joinToString("_")

        // Case A: Phone buys on Android (unshared), another device syncs a record into that vault ->
        // phone pulls that record -> recoveryKeySharedWithOtherDevices flips to true ->
        // leaving that now-shared vault MUST NOT call migrateCloudOwner or steal connectors!
        val phoneVault = FakeVault(CloudAccountVaultV1(deviceId = "phone-r5-shared", recoveryKey = null))
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = phoneVault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = purchaseDirectAi(),
            cloudSyncApi = backend.syncApi,
            cloudConnectorApi = backend.connectorApi,
            cloudPushBriefingsApi = backend.briefingApi,
        )

        repo.completeGooglePlayPurchase(syntheticPlayToken, "teyrin_pro_monthly")
        advanceUntilIdle()
        assertFalse(phoneVault.cloud.recoveryKeySharedWithOtherDevices)
        val sharedPurchaseKey = phoneVault.cloud.recoveryKey!!
        val sharedPurchaseOwnerId = phoneVault.cloud.resolvedOwnerId()
        val sharedPurchaseNs = CloudSyncCrypto.deriveSyncKeys(sharedPurchaseKey).namespaceId

        repo.saveCloudConnector(
            connectorId = "m365_team",
            providerKind = "microsoft_365",
            displayName = "Microsoft 365",
            endpointUrl = null,
            secret = syntheticConnectorCred,
            enabled = true,
        )
        repo.saveCloudBriefing(
            CloudBriefingSaveRequest(
                id = "brief_team",
                title = "Shared Briefing",
                scheduleKind = "daily",
                includeConnectorIds = listOf("m365_team"),
            ),
        )
        advanceUntilIdle()

        // Another device writes a synced chat into the same vault; this phone pulls it.
        backend.recordsByNamespace.getOrPut(sharedPurchaseNs) { mutableListOf() }.add(
            SyncPlaintextRecordDto(
                id = "conv_from_desktop",
                kind = "conversation_delta",
                payload = buildJsonObject {
                    put("title", "Desktop chat")
                    put(
                        "messages",
                        buildJsonArray {
                            add(buildJsonObject { put("role", "user"); put("content", "Hello from Mac") })
                        },
                    )
                },
                revision = 1,
                updatedAt = "2026-12-29T12:00:00Z",
            ),
        )
        repo.syncCloudVaultNow(silent = true)
        advanceUntilIdle()

        assertTrue("Pulling a remote device record must mark recoveryKeySharedWithOtherDevices = true", phoneVault.cloud.recoveryKeySharedWithOtherDevices)

        // Pause sync and switch to a separate vault B -> MUST NOT migrate/steal!
        repo.setCloudSyncEnabled(false)
        advanceUntilIdle()
        assertTrue("Pausing sync must keep recoveryKeySharedWithOtherDevices = true", phoneVault.cloud.recoveryKeySharedWithOtherDevices)

        repo.connectCloudSyncVault(separateKeyB)
        advanceUntilIdle()

        assertTrue("Leaving an already-shared vault MUST NOT call POST /v1/cloud-owner/migrate", backend.migrateCalls.isEmpty())
        assertEquals("Original shared vault MUST keep its connector", listOf("m365_team"), backend.connectorsByOwner[sharedPurchaseOwnerId]?.map { it.connectorId })
        assertEquals("Original shared vault MUST keep its briefing", listOf("brief_team"), backend.briefingsByOwner[sharedPurchaseOwnerId]?.map { it.id })
        assertTrue("New separate vault must start without stolen connectors", repo.uiState.value.cloudConnectors.isEmpty())
        assertTrue("New separate vault must start without stolen briefings", repo.uiState.value.cloudBriefings.isEmpty())

        // Case B: Phone already joined sharedKeyA (shared = true) and switches via paired handoff to separateKeyC -> MUST NOT steal!
        val ownerA = CloudSyncCrypto.deriveOwnerId(sharedKeyA, "unused")
        backend.connectorsByOwner[ownerA] = mutableListOf(
            CloudConnectorDto("m365_a", "microsoft_365", "M365 A", enabled = true, hasSecret = true),
        )
        val creds = CompanionCredentials("https://mac.local:8443", listOf("tok", "r5", "b").joinToString("_"), "mac-b", "Mac B", "fp-b")
        val handoffToC = object : StubApi() {
            override suspend fun requestCloudSyncHandoff(creds: CompanionCredentials, automatic: Boolean) = CloudSyncHandoffResponseDto(
                activationCode = null,
                billingUrl = "https://billing.teyrin.app",
                planId = "pro",
                planName = "Pro",
                recoveryKey = separateKeyC,
                syncEnabled = true,
                syncProviderKeys = false,
                syncServiceUrl = "https://sync.teyrin.app",
            )
        }
        val vaultB = FakeVault(
            initialCloud = CloudAccountVaultV1(
                deviceId = "phone-b",
                licenceToken = fakeLicence("pro", "phone-b"),
                planId = "pro",
                planName = "Pro",
                recoveryKey = sharedKeyA,
                recoveryKeySharedWithOtherDevices = true,
                syncEnabled = true,
            ),
            creds = creds,
        )
        val repoB = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vaultB,
            cacheStore = FakeCache(),
            api = handoffToC,
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = purchaseDirectAi(),
            cloudSyncApi = backend.syncApi,
            cloudConnectorApi = backend.connectorApi,
            cloudPushBriefingsApi = backend.briefingApi,
        )
        repoB.importCloudFromPairedComputer()
        advanceUntilIdle()

        assertTrue("Handoff from already-shared vault MUST NOT call migrateCloudOwner", backend.migrateCalls.isEmpty())
        assertEquals("Vault A MUST keep its connector intact", listOf("m365_a"), backend.connectorsByOwner[ownerA]?.map { it.connectorId })
    }

    // -------------------------------------------------------------------------
    // Finding 1: Surgical `teyrin-gallery`-only cleaner — NEVER touch CSS, HTML,
    // TS, JSON snippets, user messages, or tool results!
    // -------------------------------------------------------------------------
    @Test
    fun `Finding 1 stripLegacyDataImages leaves CSS, HTML, TS, JSON, user messages, and tool results 100 percent unchanged while cleaning old assistant teyrin-gallery blocks`() = runTest {
        val sampleB64 = Base64.getEncoder().encodeToString("tiny-png-bytes".toByteArray())
        val cssSnippet = ".icon { background: url(data:image/png;base64,$sampleB64); }"
        val htmlSnippet = """<img src="data:image/png;base64,$sampleB64" alt="logo">"""
        val tsSnippet = """const isPng = src.startsWith("data:image/png;base64,");"""
        val jsonSnippet = """{"thumbDataUrl": "https://example.com/thumb.png", "dataUrl": "data:image/png;base64,$sampleB64"}"""
        val svgCssSnippet = """.badge { background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'></svg>"); }"""

        assertEquals("CSS must be 100% unchanged", cssSnippet, MobileCloudResearch.stripLegacyDataImages(cssSnippet))
        assertEquals("HTML must be 100% unchanged", htmlSnippet, MobileCloudResearch.stripLegacyDataImages(htmlSnippet))
        assertEquals("TS must be 100% unchanged", tsSnippet, MobileCloudResearch.stripLegacyDataImages(tsSnippet))
        assertEquals("JSON must be 100% unchanged", jsonSnippet, MobileCloudResearch.stripLegacyDataImages(jsonSnippet))
        assertEquals("SVG CSS must be 100% unchanged", svgCssSnippet, MobileCloudResearch.stripLegacyDataImages(svgCssSnippet))

        // Assistant message containing BOTH code snippets AND an old teyrin-gallery base64 block:
        val mixedAssistant = """
            ```teyrin-gallery
            {"title":"Alnwick Castle","images":[{"url":"https://upload.wikimedia.org/alnwick.jpg","thumbDataUrl":"data:image/jpeg;base64,$sampleB64","dataUrl":"data:image/png;base64,$sampleB64","alt":"Castle"},{"url":"data:image/png;base64,$sampleB64","alt":"Inline only"},{"url":"http://insecure.example/a.jpg","alt":"Insecure"}]}
            ```

            Here is your CSS and HTML example:
            ```css
            $cssSnippet
            ```
            ```html
            $htmlSnippet
            ```
            ```ts
            $tsSnippet
            ```
            ```json
            $jsonSnippet
            ```
        """.trimIndent()

        val cleaned = MobileCloudResearch.stripLegacyDataImages(mixedAssistant)
        // Inside teyrin-gallery: legacy fields and non-HTTPS URLs are stripped, HTTPS Wikimedia URL kept
        assertTrue("Valid Wikimedia HTTPS URL inside teyrin-gallery must remain", cleaned.contains("https://upload.wikimedia.org/alnwick.jpg"))
        assertFalse("Insecure http URL inside teyrin-gallery must be removed", cleaned.contains("http://insecure.example/a.jpg"))
        assertFalse("Inline-only gallery item must be removed", cleaned.contains("Inline only"))
        // Outside teyrin-gallery: EVERY code snippet must remain 100% verbatim!
        assertTrue("CSS snippet must remain 100% verbatim", cleaned.contains(cssSnippet))
        assertTrue("HTML snippet must remain 100% verbatim", cleaned.contains(htmlSnippet))
        assertTrue("TS snippet must remain 100% verbatim", cleaned.contains(tsSnippet))
        assertTrue("JSON snippet must remain 100% verbatim", cleaned.contains(jsonSnippet))

        // Old assistant teyrin-gallery block with ONLY base64 images (zero valid HTTPS URLs) -> block removed cleanly
        val inlineOnlyGallery = """
            ```teyrin-gallery
            {"title":"Old","images":[{"url":"data:image/png;base64,$sampleB64","alt":"Only inline"}]}
            ```
            Helpful answer prose stays.
        """.trimIndent()
        val cleanedInlineOnly = MobileCloudResearch.stripLegacyDataImages(inlineOnlyGallery)
        assertFalse(cleanedInlineOnly.contains("teyrin-gallery"))
        assertFalse(cleanedInlineOnly.contains("data:image"))
        assertTrue(cleanedInlineOnly.contains("Helpful answer prose stays."))

        // DirectAiClient request turn sanitiser: NEVER touch user messages or tool results,
        // even if they quote a ```teyrin-gallery block!
        val quotedGalleryInUser = """
            Please debug this block:
            ```teyrin-gallery
            {"title":"Debug","images":[{"url":"data:image/png;base64,$sampleB64","thumbDataUrl":"data:image/png;base64,$sampleB64","alt":"Debug"}]}
            ```
            $cssSnippet
        """.trimIndent()
        val turns = listOf(
            DirectChatTurn(role = "user", content = quotedGalleryInUser),
            DirectChatTurn(role = "tool", content = quotedGalleryInUser, toolCallId = "tc_1", toolName = "read_file"),
            DirectChatTurn(role = "assistant", content = mixedAssistant),
        )
        val sanitizedTurns = OkHttpDirectAiClient.sanitizeRequestTurns(turns)
        assertEquals("User turn MUST be 100% unchanged", quotedGalleryInUser, sanitizedTurns[0].content)
        assertEquals("Tool result turn MUST be 100% unchanged", quotedGalleryInUser, sanitizedTurns[1].content)
        assertTrue("Assistant turn code snippets MUST remain intact", sanitizedTurns[2].content.contains(cssSnippet))
        assertTrue("Assistant turn JSON snippet MUST remain intact", sanitizedTurns[2].content.contains(jsonSnippet))
        assertFalse("Assistant turn legacy teyrin-gallery inline item MUST be stripped", sanitizedTurns[2].content.contains("Inline only"))

        // End-to-end CompanionRepository follow-up + Cloud Sync push:
        // user messages containing CSS/HTML/TS/JSON with data:image survive 100% unchanged in
        // BOTH model history AND pushed sync records, while old assistant teyrin-gallery base64 IS cleaned!
        val sharedKey = CloudSyncCrypto.generateRecoveryKey()
        val sharedNs = CloudSyncCrypto.deriveSyncKeys(sharedKey).namespaceId
        val backend = InMemoryCloudBackend()
        val recordedModelTurns = mutableListOf<List<DirectChatTurn>>()
        val directSpy = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = listOf("teyrinf1", "free", "sig").joinToString(".")
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro", deviceId)
            override suspend fun renewPlan(billingUrl: String, licence: String) = licence
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "ok"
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
                recordedModelTurns.add(messages)
                return DirectModelStepResult("Your CSS and HTML look valid.")
            }
        }
        val vault = FakeVault(
            CloudAccountVaultV1(
                deviceId = "phone-f1-e2e",
                licenceToken = fakeLicence("pro", "phone-f1-e2e"),
                planId = "pro",
                planName = "Pro",
                recoveryKey = sharedKey,
                recoveryKeySharedWithOtherDevices = true,
                syncEnabled = true,
            ),
        )
        val cache = FakeCache()
        val convId = "cloud_f1_code_chat"
        val userCodePrompt = "Review this code:\n$cssSnippet\n$htmlSnippet\n$tsSnippet\n$jsonSnippet"
        cache.saveConversationForComputer(
            "cloud_acct_${vault.cloud.deviceId}",
            ConversationDetailDto(
                id = convId,
                title = "Code review",
                updatedAt = "2026-12-29T10:00:00Z",
                messages = listOf(
                    ChatMessageDto("u1", "user", userCodePrompt, "2026-12-29T10:00:00Z"),
                    ChatMessageDto("a1", "assistant", mixedAssistant, "2026-12-29T10:00:01Z"),
                ),
            ),
        )
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = cache,
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = directSpy,
            cloudSyncApi = backend.syncApi,
            cloudConnectorApi = backend.connectorApi,
            cloudPushBriefingsApi = backend.briefingApi,
        )
        repo.start()
        advanceUntilIdle()
        repo.openConversation(convId)
        advanceUntilIdle()
        repo.sendMessage("Can I keep $tsSnippet as-is?")
        advanceUntilIdle()

        val sentHistory = recordedModelTurns.last()
        assertEquals("Historical user message with code must reach model 100% unchanged", userCodePrompt, sentHistory[0].content)
        assertTrue("Historical assistant message must clean old teyrin-gallery base64", !sentHistory[1].content.contains("Inline only"))
        assertTrue("Historical assistant message must preserve code blocks outside teyrin-gallery", sentHistory[1].content.contains(cssSnippet))
        assertTrue("Current user message must reach model 100% unchanged", sentHistory[2].content.contains(tsSnippet))

        val pushedPayload = backend.recordsByNamespace[sharedNs].orEmpty().last().payload.toString()
        assertTrue("Synced user CSS must stay intact", pushedPayload.contains("url(data:image/png;base64,$sampleB64)"))
        assertTrue("Synced user JSON thumbDataUrl must stay intact", pushedPayload.contains("https://example.com/thumb.png"))
        assertFalse("Synced assistant legacy gallery inline item must be stripped", pushedPayload.contains("Inline only"))
    }

    // -------------------------------------------------------------------------
    // Smaller Point #4: Plain human-readable message on old sync server 404,
    // and graceful Cloud Sync activation when phone has ZERO local connectors/briefings
    // -------------------------------------------------------------------------
    @Test
    fun `Smaller Point 4 handles 404 from old sync server with plain message when connectors exist and succeeds when phone has zero local connectors or briefings`() = runTest {
        // 1. Wire-level HTTP 404 {"error":"not_found"} on OkHttpCloudSyncClient -> plain human-readable message
        val http404Client = OkHttpClient.Builder()
            .addInterceptor(
                Interceptor { chain ->
                    val req = chain.request()
                    val buf = Buffer()
                    req.body?.writeTo(buf)
                    Response.Builder()
                        .request(req)
                        .protocol(Protocol.HTTP_1_1)
                        .code(404)
                        .message("Not Found")
                        .body("""{"error":"not_found"}""".toResponseBody("application/json".toMediaType()))
                        .build()
                },
            )
            .build()
        val wireSync = OkHttpCloudSyncClient(http404Client)
        var caught: CloudSyncHttpException? = null
        try {
            wireSync.migrateCloudOwner(
                baseUrl = "https://sync.teyrin.app",
                licenceToken = fakeLicence("pro"),
                fromOwnerId = "owner_old_1234567890",
                targetOwnerId = "owner_new_1234567890",
            )
        } catch (err: CloudSyncHttpException) {
            caught = err
        }
        assertNotNull("404 must throw CloudSyncHttpException", caught)
        assertEquals(404, caught!!.statusCode)
        assertEquals(OkHttpCloudSyncClient.CLOUD_MIGRATE_UNSUPPORTED_MESSAGE, caught.message)
        assertFalse("Must never show raw 'not_found'", caught.message!!.equals("not_found", ignoreCase = true))

        // 2. Repository with 1+ local connector + 404 from /migrate -> fails with plain message, keeps old ownerId
        val backendWithConnector = InMemoryCloudBackend().apply { failMigrateWith404 = true }
        val vault1 = FakeVault(
            CloudAccountVaultV1(
                deviceId = "phone-404-with-conn",
                licenceToken = fakeLicence("pro", "phone-404-with-conn"),
                planId = "pro",
                planName = "Pro",
                recoveryKey = null,
                syncEnabled = false,
            ).ensureSecuritySecrets(),
        )
        val originalOwnerId = vault1.cloud.resolvedOwnerId()
        val repo1 = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault1,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = purchaseDirectAi(),
            cloudSyncApi = backendWithConnector.syncApi,
            cloudConnectorApi = backendWithConnector.connectorApi,
            cloudPushBriefingsApi = backendWithConnector.briefingApi,
        )
        repo1.saveCloudConnector(
            connectorId = "m365_existing",
            providerKind = "microsoft_365",
            displayName = "Microsoft 365",
            endpointUrl = null,
            secret = listOf("m365", "demo", "404").joinToString("_"),
            enabled = true,
        )
        advanceUntilIdle()

        val targetKey = CloudSyncCrypto.generateRecoveryKey()
        repo1.connectCloudSyncVault(targetKey)
        advanceUntilIdle()

        assertEquals(
            OkHttpCloudSyncClient.CLOUD_MIGRATE_UNSUPPORTED_MESSAGE,
            repo1.uiState.value.errorMessage,
        )
        assertEquals("Owner ID must stay unchanged when 404 blocks connector migration", originalOwnerId, vault1.cloud.resolvedOwnerId())
        assertFalse(repo1.uiState.value.cloudSyncEnabled)

        // 3. Repository with ZERO local connectors or briefings + 404 from /migrate -> succeeds cleanly!
        val backendEmpty = InMemoryCloudBackend().apply { failMigrateWith404 = true }
        val vault2 = FakeVault(
            CloudAccountVaultV1(
                deviceId = "phone-404-empty",
                licenceToken = fakeLicence("pro", "phone-404-empty"),
                planId = "pro",
                planName = "Pro",
                recoveryKey = null,
                syncEnabled = false,
            ).ensureSecuritySecrets(),
        )
        val repo2 = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault2,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = purchaseDirectAi(),
            cloudSyncApi = backendEmpty.syncApi,
            cloudConnectorApi = backendEmpty.connectorApi,
            cloudPushBriefingsApi = backendEmpty.briefingApi,
        )
        repo2.setCloudSyncEnabled(true)
        advanceUntilIdle()

        assertTrue("Cloud Sync activation must succeed on 404 when phone has ZERO local connectors or briefings", repo2.uiState.value.cloudSyncEnabled)
        assertEquals(null, repo2.uiState.value.errorMessage)
        assertNotNull(vault2.cloud.recoveryKey)
    }

    // -------------------------------------------------------------------------
    // Smaller Point #6: Weather card < 20% rain contradiction
    // -------------------------------------------------------------------------
    @Test
    fun `Smaller Point 6 never emits or renders raindrop icon or Rain heading when hourly rain probability is under 20 percent`() {
        // Open-Meteo icon mapping with low rain probability (< 20%)
        assertEquals("cloud", MobileCloudResearch.openMeteoIcon(weatherCode = 61, rainPct = 0))
        assertEquals("cloud", MobileCloudResearch.openMeteoIcon(weatherCode = 65, rainPct = 11))
        assertEquals("cloud", MobileCloudResearch.openMeteoIcon(weatherCode = 80, rainPct = 19))
        assertEquals("drizzle", MobileCloudResearch.openMeteoIcon(weatherCode = 61, rainPct = 20))
        assertEquals("rain", MobileCloudResearch.openMeteoIcon(weatherCode = 65, rainPct = 65))

        // Fence builder normalises contradictory summary + icons
        val forecast = MobileWeatherForecast(
            location = "Alnwick, England",
            dateLabel = "Tomorrow",
            tempRangeC = "6–9°C",
            summary = "Rain · up to 11% rain chance",
            windSummary = "Wind up to 16 km/h",
            bestWindow = "Mostly dry through the day",
            hourly = listOf(
                MobileWeatherSlot("09:00", 6, rainPct = 0, icon = "rain"),
                MobileWeatherSlot("11:00", 8, rainPct = 11, icon = "drizzle"),
                MobileWeatherSlot("13:00", 9, rainPct = 0, icon = "partly_cloudy"),
            ),
        )
        val fence = MobileCloudResearch.buildWeatherFence(forecast)
        assertFalse("Fence must not emit 'Rain · up to 11% rain chance'", fence.contains("Rain · up to 11% rain chance"))
        assertFalse("Fence must not emit rain icon at 0%/11%", fence.contains("\"icon\":\"rain\""))
        assertFalse("Fence must not emit drizzle icon at 0%/11%", fence.contains("\"icon\":\"drizzle\""))
        assertTrue("Fence must lead summary with Mostly dry", fence.contains("\"summary\":\"Mostly dry"))

        // Parser & icon renderer match
        val innerJson = fence.removePrefix("```teyrin-weather\n").removeSuffix("\n```")
        val card = parseWeatherCard(innerJson)
        assertNotNull(card)
        assertTrue(card!!.summary.startsWith("Mostly dry"))
        assertEquals("cloud", card.hourly[0].icon)
        assertEquals("cloud", card.hourly[1].icon)
        assertEquals(Icons.Rounded.Cloud, weatherIconFor("rain", rainPct = 0))
        assertEquals(Icons.Rounded.Cloud, weatherIconFor("drizzle", rainPct = 11))
        assertNotEquals(Icons.Rounded.WaterDrop, weatherIconFor("rain", rainPct = 0))
        assertEquals(Icons.Rounded.WaterDrop, weatherIconFor("rain", rainPct = 35))
    }
}
