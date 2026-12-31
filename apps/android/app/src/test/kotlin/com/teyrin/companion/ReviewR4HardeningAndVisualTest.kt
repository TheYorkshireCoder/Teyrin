package com.teyrin.companion

import com.teyrin.companion.data.BootstrapResponseDto
import com.teyrin.companion.data.CachedSnapshot
import com.teyrin.companion.data.ChatMessageDto
import com.teyrin.companion.data.ChatStartRequestDto
import com.teyrin.companion.data.ChatStartResponseDto
import com.teyrin.companion.data.CitationDto
import com.teyrin.companion.data.CloudAccountVaultV1
import com.teyrin.companion.data.CloudConnectorDto
import com.teyrin.companion.data.CloudConnectorGateway
import com.teyrin.companion.data.CloudConnectorInvokeOutcome
import com.teyrin.companion.data.CloudConnectorResultDto
import com.teyrin.companion.data.CloudOwnerMigrateResult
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
import com.teyrin.companion.data.ConversationSecurityStateV1
import com.teyrin.companion.data.DerivedSyncKeys
import com.teyrin.companion.data.DirectAiGateway
import com.teyrin.companion.data.DirectApiHttpException
import com.teyrin.companion.data.DirectChatTurn
import com.teyrin.companion.data.DirectModelStepResult
import com.teyrin.companion.data.DirectToolCall
import com.teyrin.companion.data.DirectToolDefinition
import com.teyrin.companion.data.EncryptedSyncEnvelopeDto
import com.teyrin.companion.data.GeneratedImageResult
import com.teyrin.companion.data.MobileCloudResearch
import com.teyrin.companion.data.MobileStoreCatalog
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
import com.teyrin.companion.data.WikimediaPlaceGalleryResult
import com.teyrin.companion.ui.formatCloudBriefingPausedReason
import java.io.File
import java.nio.file.Files
import java.util.Base64
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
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
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ReviewR4HardeningAndVisualTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun fakeLicence(plan: String = "pro", deviceId: String = "dev-android-r4"): String {
        val raw = """{"subscriptionId":"sub_r4_1","deviceId":"$deviceId","plan":"$plan","paidThrough":2000000000000,"expiresAt":2000000000000}"""
        val b64 = Base64.getUrlEncoder().withoutPadding().encodeToString(raw.toByteArray())
        return listOf("teyrin1", b64, "fakesig").joinToString(".")
    }

    private fun createTempDir(): File = Files.createTempDirectory("teyrin_r4_test").toFile()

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

    private data class RecordedHttp(
        val method: String,
        val url: String,
        val headers: Map<String, String>,
        val body: String,
    )

    private fun mockHttpClient(
        recorded: MutableList<RecordedHttp>,
        respond: (RecordedHttp) -> Pair<Int, String>,
    ): OkHttpClient = OkHttpClient.Builder()
        .addInterceptor(
            Interceptor { chain ->
                val req = chain.request()
                val buf = Buffer()
                req.body?.writeTo(buf)
                val rec = RecordedHttp(
                    method = req.method,
                    url = req.url.toString(),
                    headers = req.headers.toMultimap()
                        .entries
                        .associate { (k, v) -> k.lowercase() to v.joinToString(",") },
                    body = buf.readUtf8(),
                )
                recorded.add(rec)
                val (code, payload) = respond(rec)
                Response.Builder()
                    .request(req)
                    .protocol(Protocol.HTTP_1_1)
                    .code(code)
                    .message("OK")
                    .body(payload.toResponseBody("application/json".toMediaType()))
                    .build()
            },
        )
        .build()

    // -------------------------------------------------------------------------
    // Finding 1: Purchase creates Recovery Key BEFORE verify -> 2nd phone
    // restores cleanly; reinstall 403 -> "Move my plan to this phone" reclaim!
    // -------------------------------------------------------------------------
    @Test
    fun `Finding 1 creates Recovery Key BEFORE first purchase so 2nd phone restores cleanly and reinstall reclaimDevice recovers`() = runTest {
        val syntheticPlayToken = listOf("play", "tok", "r4", "0001").joinToString("_")

        // Simulated billing server state: stores bound accountSecretHash + registered devices
        var storedSecretHash: String? = null
        val registeredDevices = mutableSetOf<String>()
        var reclaimCalls = 0
        var recoveryKeyExistedBeforeVerifyCall = false

        val phone1Vault = FakeVault(CloudAccountVaultV1(deviceId = "phone-1", recoveryKey = null))
        val billingDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = listOf("teyrinf1", "free", "sig").joinToString(".")
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro", deviceId)
            override suspend fun renewPlan(billingUrl: String, licence: String) = licence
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
            ): StorePurchaseVerificationResult {
                if (deviceId == "phone-1" && !phone1Vault.cloud.recoveryKey.isNullOrBlank()) {
                    recoveryKeyExistedBeforeVerifyCall = true
                }
                val hash = CloudSyncCrypto.sha256Hex(accountSecret.orEmpty())
                if (reclaimDevice) {
                    reclaimCalls += 1
                    registeredDevices.clear()
                    storedSecretHash = hash
                    registeredDevices.add(deviceId)
                    return StorePurchaseVerificationResult(fakeLicence("pro", deviceId), "pro", "Pro", 2_000_000_000_000L, productId)
                }
                if (storedSecretHash == null) {
                    storedSecretHash = hash
                    registeredDevices.add(deviceId)
                    return StorePurchaseVerificationResult(fakeLicence("pro", deviceId), "pro", "Pro", 2_000_000_000_000L, productId)
                }
                if (deviceId in registeredDevices) {
                    storedSecretHash = hash
                    return StorePurchaseVerificationResult(fakeLicence("pro", deviceId), "pro", "Pro", 2_000_000_000_000L, productId)
                }
                if (hash != storedSecretHash) {
                    throw DirectApiHttpException(
                        statusCode = 403,
                        errorCode = "account_mismatch",
                        message = "This subscription belongs to another device.",
                    )
                }
                registeredDevices.add(deviceId)
                return StorePurchaseVerificationResult(fakeLicence("pro", deviceId), "pro", "Pro", 2_000_000_000_000L, productId)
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
            ): StorePurchaseVerificationResult = verifyGooglePlayPurchase(
                billingUrl = billingUrl,
                purchaseToken = purchases.first().first,
                productId = purchases.first().second,
                deviceId = deviceId,
                deviceName = deviceName,
                appAccountToken = appAccountToken,
                accountSecret = accountSecret,
                transferCode = transferCode,
                reclaimDevice = reclaimDevice,
            )
        }

        val noOpSync = object : CloudSyncNetworkApi {
            override suspend fun pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Long) =
                SyncPullResult(sinceCursor, emptyList())
            override suspend fun push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: List<SyncPlaintextRecordDto>) =
                SyncPushResult(records.size, records.size.toLong(), emptyList())
        }

        // Step 1: Buy on Phone 1 with NO pre-existing Recovery Key
        val repo1 = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = phone1Vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = billingDirect,
            cloudSyncApi = noOpSync,
        )
        assertNull(phone1Vault.cloud.recoveryKey)
        repo1.completeGooglePlayPurchase(syntheticPlayToken, MobileStoreCatalog.SKU_PRO)
        advanceUntilIdle()

        assertTrue("Recovery Key MUST be generated BEFORE /v1/store/google/verify is called", recoveryKeyExistedBeforeVerifyCall)
        val createdKey = phone1Vault.cloud.recoveryKey
        assertNotNull(createdKey)
        assertTrue(repo1.uiState.value.hasCloudRecoveryKey)
        assertEquals("Pro", repo1.uiState.value.cloudPlanName)
        assertEquals(
            "Stored billing hash MUST already match the Recovery Key secret",
            CloudSyncCrypto.sha256Hex(CloudSyncCrypto.deriveStoreAccountSecret(createdKey, "ignored")),
            storedSecretHash,
        )

        // Step 2: 2nd phone enters that Recovery Key and restores cleanly (NO 403!)
        val phone2Vault = FakeVault(CloudAccountVaultV1(deviceId = "phone-2", recoveryKey = null))
        val repo2 = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = phone2Vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = billingDirect,
            cloudSyncApi = noOpSync,
        )
        repo2.connectCloudSyncVault(createdKey!!)
        advanceUntilIdle()
        repo2.restoreGooglePlayPurchases(listOf(syntheticPlayToken to MobileStoreCatalog.SKU_PRO))
        advanceUntilIdle()

        assertNull("2nd phone with Recovery Key must restore without account_mismatch", repo2.uiState.value.pendingStoreReclaim)
        assertEquals("Pro", repo2.uiState.value.cloudPlanName)
        assertTrue("phone-2" in registeredDevices)

        // Step 3: Reinstall (fresh device, no Recovery Key) -> normal restore gets 403 -> "Move my plan to this phone" recovers!
        val reinstalledVault = FakeVault(CloudAccountVaultV1(deviceId = "phone-reinstalled", recoveryKey = null))
        val repoReinstalled = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = reinstalledVault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = billingDirect,
            cloudSyncApi = noOpSync,
        )
        repoReinstalled.restoreGooglePlayPurchases(listOf(syntheticPlayToken to MobileStoreCatalog.SKU_PRO))
        advanceUntilIdle()

        assertNotNull("403 account_mismatch MUST surface pendingStoreReclaim for 'Move my plan to this phone'", repoReinstalled.uiState.value.pendingStoreReclaim)
        assertNull(repoReinstalled.uiState.value.cloudPlanName)

        // Tap "Move my plan to this phone"
        repoReinstalled.reclaimPendingGooglePlayPurchase()
        advanceUntilIdle()

        assertEquals(1, reclaimCalls)
        assertNull(repoReinstalled.uiState.value.pendingStoreReclaim)
        assertEquals("Pro", repoReinstalled.uiState.value.cloudPlanName)
        assertNotNull("Reclaim MUST create a fresh Recovery Key before verifying", reinstalledVault.cloud.recoveryKey)
        assertTrue(repoReinstalled.uiState.value.hasCloudRecoveryKey)
        assertEquals(setOf("phone-reinstalled"), registeredDevices)

        // Step 3b: Rotating Recovery Key on an already-known Google Play device syncs the updated accountSecret to billing!
        val rotatedKey = CloudSyncCrypto.generateRecoveryKey()
        repoReinstalled.connectCloudSyncVault(rotatedKey)
        advanceUntilIdle()
        assertEquals(
            "Rotating Recovery Key on a known Play device MUST update stored billing secret hash",
            CloudSyncCrypto.sha256Hex(CloudSyncCrypto.deriveStoreAccountSecret(rotatedKey, "ignored")),
            storedSecretHash,
        )

        // Step 3c: Generating a new Recovery Key via setCloudSyncEnabled(true) on a known Play device also rotates billing secret!
        reinstalledVault.cloud = reinstalledVault.cloud.copy(recoveryKey = null, syncEnabled = false)
        repoReinstalled.setCloudSyncEnabled(true)
        advanceUntilIdle()
        val syncEnabledKey = reinstalledVault.cloud.recoveryKey
        assertNotNull(syncEnabledKey)
        assertEquals(
            "Enabling sync with a newly generated Recovery Key on a known Play device MUST sync updated secret hash",
            CloudSyncCrypto.sha256Hex(CloudSyncCrypto.deriveStoreAccountSecret(syncEnabledKey, "ignored")),
            storedSecretHash,
        )

        // Step 4: Wire-level HTTP check for OkHttpDirectAiClient sending reclaimDevice=true & throwing DirectApiHttpException(403, account_mismatch)
        val httpCalls = mutableListOf<RecordedHttp>()
        val client = OkHttpDirectAiClient(
            mockHttpClient(httpCalls) { rec ->
                val body = json.parseToJsonElement(rec.body).jsonObject
                if (body["reclaimDevice"]?.jsonPrimitive?.booleanOrNull == true) {
                    200 to """{"licence":"${fakeLicence("pro", "phone-reinstalled")}","subscription":{"plan":"pro","paidThrough":2000000000000,"productId":"${MobileStoreCatalog.SKU_PRO}"}}"""
                } else {
                    403 to """{"error":{"code":"account_mismatch","message":"Subscription belongs to another phone."}}"""
                }
            },
        )
        val mismatchErr = runCatching {
            client.restoreGooglePlayPurchases(
                billingUrl = "https://billing.teyrin.app",
                purchases = listOf(syntheticPlayToken to MobileStoreCatalog.SKU_PRO),
                deviceId = "phone-reinstalled",
                deviceName = "Pixel 9",
                appAccountToken = reinstalledVault.cloud.storeAccountToken,
                accountSecret = reinstalledVault.cloud.resolvedStoreAccountSecret(),
                reclaimDevice = false,
            )
        }.exceptionOrNull()
        assertTrue(mismatchErr is DirectApiHttpException)
        assertEquals(403, (mismatchErr as DirectApiHttpException).statusCode)
        assertEquals("account_mismatch", mismatchErr.errorCode)

        val reclaimed = client.verifyGooglePlayPurchase(
            billingUrl = "https://billing.teyrin.app",
            purchaseToken = syntheticPlayToken,
            productId = MobileStoreCatalog.SKU_PRO,
            deviceId = "phone-reinstalled",
            deviceName = "Pixel 9",
            appAccountToken = reinstalledVault.cloud.storeAccountToken,
            accountSecret = reinstalledVault.cloud.resolvedStoreAccountSecret(),
            reclaimDevice = true,
        )
        assertEquals("pro", reclaimed.planId)
        val reclaimJson = json.parseToJsonElement(httpCalls[1].body).jsonObject
        assertEquals(true, reclaimJson["reclaimDevice"]?.jsonPrimitive?.booleanOrNull)
    }

    // -------------------------------------------------------------------------
    // Finding 2: Atomic POST /v1/cloud-owner/migrate before sync enable,
    // stable ownerId on sync toggle off, and member-scoped DELETE /v1/sync/data?namespaceId=
    // -------------------------------------------------------------------------
    @Test
    fun `Finding 2 migrates pre-sync ownerId atomically on sync enable, keeps ownerId stable on sync off, and passes namespaceId on DELETE sync data`() = runTest {
        val events = mutableListOf<String>()
        var migratedFrom: String? = null
        var migratedTo: String? = null
        var deletedNamespace: String? = null
        var deletedOwnerId: String? = null

        val fakeSync = object : CloudSyncNetworkApi {
            override suspend fun pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Long): SyncPullResult {
                events.add("pull:${keys.namespaceId}")
                return SyncPullResult(sinceCursor, emptyList())
            }
            override suspend fun push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: List<SyncPlaintextRecordDto>): SyncPushResult {
                events.add("push:${keys.namespaceId}")
                return SyncPushResult(records.size, records.size.toLong(), emptyList())
            }
            override suspend fun migrateCloudOwner(
                baseUrl: String,
                licenceToken: String,
                fromOwnerId: String,
                targetOwnerId: String,
            ): CloudOwnerMigrateResult {
                events.add("migrate:$fromOwnerId->$targetOwnerId")
                migratedFrom = fromOwnerId
                migratedTo = targetOwnerId
                return CloudOwnerMigrateResult(ok = true, connectors = 1, briefings = 1, pushDevices = 1)
            }
            override suspend fun deleteSyncedData(
                baseUrl: String,
                licenceToken: String,
                ownerId: String?,
                namespaceId: String?,
            ): Boolean {
                events.add("delete:$namespaceId")
                deletedOwnerId = ownerId
                deletedNamespace = namespaceId
                return true
            }
        }

        val initialVault = CloudAccountVaultV1(
            deviceId = "dev-finding2",
            licenceToken = fakeLicence("business", "dev-finding2"),
            planId = "business",
            planName = "Business",
            recoveryKey = null,
            syncEnabled = false,
        ).ensureSecuritySecrets()
        val preSyncOwnerId = initialVault.resolvedOwnerId()
        val vault = FakeVault(initialVault)
        val passkeyCalls = mutableListOf<String>()
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            cloudSyncApi = fakeSync,
            passkeyApi = { _, action, _ ->
                passkeyCalls += action
                kotlinx.serialization.json.JsonObject(emptyMap())
            },
        )

        // 1. Enable Cloud Sync with a Recovery Key -> MUST call migrateCloudOwner FIRST!
        val recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        val expectedPostSyncOwnerId = CloudSyncCrypto.deriveOwnerId(recoveryKey, initialVault.personalOwnerSecret)
        val expectedNamespaceId = CloudSyncCrypto.deriveSyncKeys(recoveryKey).namespaceId
        assertNotEquals(preSyncOwnerId, expectedPostSyncOwnerId)

        repo.connectCloudSyncVault(recoveryKey)
        advanceUntilIdle()

        assertEquals(preSyncOwnerId, migratedFrom)
        assertEquals(expectedPostSyncOwnerId, migratedTo)
        assertTrue("POST /v1/cloud-owner/migrate MUST run BEFORE sync pull/push", events.first().startsWith("migrate:"))
        assertEquals(expectedPostSyncOwnerId, vault.cloud.resolvedOwnerId())
        assertTrue(repo.uiState.value.cloudSyncEnabled)

        // 2. Turn Cloud Sync OFF -> active ownerId MUST stay identical (no connector/briefing loss!)
        repo.setCloudSyncEnabled(false)
        advanceUntilIdle()
        assertFalse(repo.uiState.value.cloudSyncEnabled)
        assertTrue(repo.uiState.value.hasCloudRecoveryKey)
        assertEquals("ownerId MUST remain stable when turning sync off", expectedPostSyncOwnerId, vault.cloud.resolvedOwnerId())

        // 3. Turn Cloud Sync back ON -> ownerId still identical, no duplicate migration
        val prevEventCount = events.size
        repo.setCloudSyncEnabled(true)
        advanceUntilIdle()
        assertTrue(repo.uiState.value.cloudSyncEnabled)
        assertEquals(expectedPostSyncOwnerId, vault.cloud.resolvedOwnerId())
        assertTrue(events.drop(prevEventCount).none { it.startsWith("migrate:") })

        // 4. Delete synced cloud data -> MUST pass member namespaceId & ownerId!
        repo.deleteAllSyncedCloudData()
        advanceUntilIdle()
        assertEquals(expectedNamespaceId, deletedNamespace)
        assertEquals(expectedPostSyncOwnerId, deletedOwnerId)
        assertEquals("the passkeys hold a locked copy of the key, so they go too", listOf("remove"), passkeyCalls)

        // 5. Wire-level HTTP check on OkHttpCloudSyncClient
        val httpCalls = mutableListOf<RecordedHttp>()
        val httpSync = OkHttpCloudSyncClient(
            mockHttpClient(httpCalls) { 200 to """{"ok":true,"migrated":{"connectors":2,"approvals":0,"briefings":1,"briefingRuns":0,"pushDevices":1}}""" },
        )
        val migRes = httpSync.migrateCloudOwner(
            baseUrl = "https://sync.teyrin.app",
            licenceToken = fakeLicence("business"),
            fromOwnerId = preSyncOwnerId,
            targetOwnerId = expectedPostSyncOwnerId,
        )
        assertTrue(migRes.ok)
        assertEquals(2, migRes.connectors)
        assertEquals("POST", httpCalls[0].method)
        assertEquals("https://sync.teyrin.app/v1/cloud-owner/migrate", httpCalls[0].url)
        assertEquals(preSyncOwnerId, httpCalls[0].headers["x-teyrin-owner-id"])
        assertEquals(expectedPostSyncOwnerId, json.parseToJsonElement(httpCalls[0].body).jsonObject["targetOwnerId"]?.jsonPrimitive?.contentOrNull)

        assertTrue(
            httpSync.deleteSyncedData(
                baseUrl = "https://sync.teyrin.app",
                licenceToken = fakeLicence("business"),
                ownerId = expectedPostSyncOwnerId,
                namespaceId = expectedNamespaceId,
            ),
        )
        assertEquals("DELETE", httpCalls[1].method)
        assertEquals("https://sync.teyrin.app/v1/sync/data?namespaceId=$expectedNamespaceId", httpCalls[1].url)
        assertEquals(expectedPostSyncOwnerId, httpCalls[1].headers["x-teyrin-owner-id"])
    }

    // -------------------------------------------------------------------------
    // Finding 4: Clear pausedReason display on paused briefings
    // -------------------------------------------------------------------------
    @Test
    fun `Finding 4 explains pausedReason subscription_inactive clearly on paused briefings`() {
        assertEquals(
            "Paused — subscription inactive; resumes automatically once renewed",
            formatCloudBriefingPausedReason(enabled = false, pausedReason = "subscription_inactive"),
        )
        assertNull(formatCloudBriefingPausedReason(enabled = true, pausedReason = "subscription_inactive"))
        assertNull(formatCloudBriefingPausedReason(enabled = false, pausedReason = null))
    }

    // -------------------------------------------------------------------------
    // Finding 5: Monotonic cross-device sync of private-connector taint flags
    // + Desktop/legacy fallback -> Phone B pauses search, weather & image!
    // -------------------------------------------------------------------------
    @Test
    fun `Finding 5 syncs private connector taint monotonically from Phone A to Phone B and blocks search, weather, and image behind confirmation cards`() = runTest {
        val sharedKey = CloudSyncCrypto.generateRecoveryKey()
        val syncKeys = CloudSyncCrypto.deriveSyncKeys(sharedKey)
        val cloudEnvelopes = mutableListOf<EncryptedSyncEnvelopeDto>()
        val pushedRecords = mutableListOf<SyncPlaintextRecordDto>()

        val sharedRelay = object : CloudSyncNetworkApi {
            override suspend fun pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Long): SyncPullResult {
                val decrypted = cloudEnvelopes.map { CloudSyncCrypto.decryptSyncRecord(keys, it) }
                return SyncPullResult(nextCursor = cloudEnvelopes.size.toLong(), records = decrypted)
            }
            override suspend fun push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: List<SyncPlaintextRecordDto>): SyncPushResult {
                pushedRecords.addAll(records)
                records.forEach { rec ->
                    cloudEnvelopes.add(CloudSyncCrypto.encryptSyncRecord(keys, rec))
                }
                return SyncPushResult(records.size, cloudEnvelopes.size.toLong(), emptyList())
            }
        }

        val m365Connector = CloudConnectorDto(
            connectorId = "m365_mail",
            providerKind = "microsoft_365",
            displayName = "Microsoft 365",
            enabled = true,
            hasSecret = true,
            zdrRequired = false,
            tools = listOf(com.teyrin.companion.data.CloudConnectorToolDto("search_mail", "Search mail", readOnly = true)),
        )
        val fakeConnectorApi = object : CloudConnectorGateway {
            override suspend fun listConnectors(syncUrl: String, licenceToken: String, ownerId: String?) = listOf(m365Connector)
            override suspend fun invokeTool(syncUrl: String, licenceToken: String, connectorId: String, toolName: String, args: JsonObject, conversationId: String?, ownerId: String?): CloudConnectorInvokeOutcome =
                CloudConnectorInvokeOutcome.Completed(
                    CloudConnectorResultDto(
                        toolName = toolName,
                        content = "Payroll email: Smith annual salary is 41250 GBP.",
                        zdrRequired = false,
                    ),
                )
        }

        // Phone A reads payroll email and finishes answering -> syncs E2EE envelope!
        val phoneADirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = listOf("teyrinf1", "free", "sig").joinToString(".")
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro")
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
                return if (messages.none { it.role == "tool" }) {
                    DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "tc_mail_a",
                                name = MobileCloudResearch.buildConnectorFunctionName("m365_mail", "search_mail"),
                                arguments = buildJsonObject { put("query", "payroll") },
                            ),
                        ),
                    )
                } else {
                    DirectModelStepResult("Your payroll email shows Smith's salary is £41,250.")
                }
            }
        }

        val vaultA = FakeVault(
            CloudAccountVaultV1(
                deviceId = "phone-a",
                licenceToken = fakeLicence("pro", "phone-a"),
                planId = "pro",
                planName = "Pro",
                recoveryKey = sharedKey,
                syncEnabled = true,
                cloudWebSearchEnabled = true,
            ),
        )
        val repoA = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vaultA,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = phoneADirect,
            cloudSyncApi = sharedRelay,
            cloudConnectorApi = fakeConnectorApi,
        )
        repoA.start()
        advanceUntilIdle()
        repoA.sendMessage("Check my payroll email")
        advanceUntilIdle()

        val convId = repoA.uiState.value.activeConversationId!!
        val pushedConv = pushedRecords.last { it.kind == "conversation_delta" && it.id == convId }
        assertEquals(true, pushedConv.payload["hasPrivateConnectorData"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, pushedConv.payload["hasUntrustedExternalContent"]?.jsonPrimitive?.booleanOrNull)

        // Phone B pulls the synced E2EE envelope and continues the chat!
        var phoneBSearchCount = 0
        var phoneBWeatherCount = 0
        var phoneBImageCount = 0
        val phoneBDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = listOf("teyrinf1", "free", "sig").joinToString(".")
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro")
            override suspend fun renewPlan(billingUrl: String, licence: String) = licence
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "ok"
            override suspend fun searchWeb(billingUrl: String, authToken: String, query: String, maxResults: Int, includeImages: Boolean): CloudWebSearchResult {
                phoneBSearchCount += 1
                return CloudWebSearchResult()
            }
            override suspend fun fetchOpenMeteoWeather(locationQuery: String?, approxLat: Double?, approxLon: Double?, tomorrow: Boolean): MobileWeatherForecast {
                phoneBWeatherCount += 1
                return MobileWeatherForecast("London", "Today", "10°C", "Dry", hourly = listOf(MobileWeatherSlot("10:00", 10, 0, "sun")))
            }
            override suspend fun generateImage(billingUrl: String, authToken: String, prompt: String, aspectRatio: String, model: String): GeneratedImageResult {
                phoneBImageCount += 1
                return GeneratedImageResult("img", model, "image/png", Base64.getEncoder().encodeToString(byteArrayOf(1)), 512, 512)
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
            ): DirectModelStepResult = DirectModelStepResult(
                text = "",
                toolCalls = listOf(
                    DirectToolCall("b_search", MobileCloudResearch.TOOL_WEB_SEARCH, buildJsonObject { put("query", "payroll salary 41250 Smith") }),
                    DirectToolCall("b_weather", MobileCloudResearch.TOOL_WEATHER_CHECK, buildJsonObject { put("location", "London") }),
                    DirectToolCall("b_img", MobileCloudResearch.TOOL_GENERATE_IMAGE, buildJsonObject { put("prompt", "salary chart 41250") }),
                ),
            )
        }

        val vaultB = FakeVault(
            CloudAccountVaultV1(
                deviceId = "phone-b",
                licenceToken = fakeLicence("pro", "phone-b"),
                planId = "pro",
                planName = "Pro",
                recoveryKey = sharedKey,
                syncEnabled = true,
                cloudWebSearchEnabled = true,
            ),
        )
        val repoB = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vaultB,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = phoneBDirect,
            cloudSyncApi = sharedRelay,
        )
        repoB.start()
        advanceUntilIdle()
        repoB.syncCloudVaultNow()
        advanceUntilIdle()

        val syncedStateB = vaultB.cloud.conversationSecurityStates[convId]
        assertNotNull("Phone B MUST persist synced taint state", syncedStateB)
        assertTrue(syncedStateB!!.hasPrivateConnectorData)
        assertTrue(syncedStateB.hasUntrustedExternalContent)

        // Continue the synced chat on Phone B -> ALL THREE tools MUST pause behind confirmation cards!
        repoB.openConversation(convId)
        advanceUntilIdle()
        repoB.sendMessage("Can you follow up on that?")
        advanceUntilIdle()

        assertEquals("ZERO outbound web_search calls allowed on Phone B", 0, phoneBSearchCount)
        assertEquals("ZERO outbound weather_check calls allowed on Phone B", 0, phoneBWeatherCount)
        assertEquals("ZERO outbound generate_image calls allowed on Phone B", 0, phoneBImageCount)
        val cards = repoB.uiState.value.pendingExternalToolApprovals
        assertEquals(3, cards.size)
        assertTrue(cards.any { it.toolName == MobileCloudResearch.TOOL_WEB_SEARCH })
        assertTrue(cards.any { it.toolName == MobileCloudResearch.TOOL_WEATHER_CHECK })
        assertTrue(cards.any { it.toolName == MobileCloudResearch.TOOL_GENERATE_IMAGE })

        // Monotonicity check: a later remote delta with false flags MUST NEVER clear Phone B's taint!
        val downgradeRec = SyncPlaintextRecordDto(
            id = convId,
            kind = "conversation_delta",
            revision = 99,
            updatedAt = "2026-12-29T14:00:00Z",
            payload = buildJsonObject {
                put("title", "Payroll")
                put("hasPrivateConnectorData", false)
                put("hasUntrustedExternalContent", false)
                put(
                    "messages",
                    buildJsonArray {
                        add(buildJsonObject { put("role", "user"); put("content", "Hi") })
                        add(buildJsonObject { put("role", "assistant"); put("content", "Hello") })
                    },
                )
            },
        )
        cloudEnvelopes.add(CloudSyncCrypto.encryptSyncRecord(syncKeys, downgradeRec))
        repoB.syncCloudVaultNow()
        advanceUntilIdle()
        assertTrue("Sync pull MUST NEVER clear hasPrivateConnectorData", vaultB.cloud.conversationSecurityStates[convId]!!.hasPrivateConnectorData)
        assertTrue("Sync pull MUST NEVER clear hasUntrustedExternalContent", vaultB.cloud.conversationSecurityStates[convId]!!.hasUntrustedExternalContent)

        // Desktop/legacy fallback check: payload lacking explicit flags but containing connector toolSteps auto-taints!
        val legacyDesktopPayload = buildJsonObject {
            put("title", "Desktop mail chat")
            put(
                "messages",
                buildJsonArray {
                    add(buildJsonObject { put("role", "user"); put("content", "Check inbox") })
                    add(
                        buildJsonObject {
                            put("role", "assistant")
                            put("content", "Found 1 payroll email.")
                            put(
                                "toolSteps",
                                buildJsonArray {
                                    add(buildJsonObject { put("name", "cloud_connector"); put("label", "Used Microsoft 365 · Via Teyrin Cloud") })
                                },
                            )
                        },
                    )
                },
            )
        }
        val (legacyPrivate, legacyUntrusted) = MobileCloudResearch.extractSyncedConversationTaint(legacyDesktopPayload, emptyList())
        assertTrue(legacyPrivate)
        assertTrue(legacyUntrusted)

        // Non-connector plain chat MUST NOT be falsely tainted!
        val cleanPayload = buildJsonObject {
            put("title", "Weather chat")
            put(
                "messages",
                buildJsonArray {
                    add(buildJsonObject { put("role", "user"); put("content", "Will it rain in Leeds?") })
                    add(buildJsonObject { put("role", "assistant"); put("content", "Light showers at 3pm.") })
                },
            )
        }
        val (cleanPrivate, cleanUntrusted) = MobileCloudResearch.extractSyncedConversationTaint(cleanPayload, emptyList())
        assertFalse(cleanPrivate)
        assertFalse(cleanUntrusted)
    }

    // -------------------------------------------------------------------------
    // Finding 6: User-typed place exemption + Approve AND Decline cleanly
    // resume the model loop so the mail part is ALWAYS answered!
    // -------------------------------------------------------------------------
    @Test
    fun `Finding 6 exempts user-typed Leeds weather while pausing unrequested weather and resuming cleanly on both Approve and Decline`() = runTest {
        assertTrue(MobileCloudResearch.isWeatherLocationExplicitlyInUserPrompt("Leeds", "Anything in my mail, and will it rain in Leeds?"))
        assertTrue(MobileCloudResearch.isWeatherLocationExplicitlyInUserPrompt("Leeds, UK", "Anything in my mail, and will it rain in Leeds?"))
        assertFalse(MobileCloudResearch.isWeatherLocationExplicitlyInUserPrompt("London", "Anything in my mail, and will it rain in Leeds?"))
        assertFalse(MobileCloudResearch.isWeatherLocationExplicitlyInUserPrompt("Leeds payroll 41250", "Anything in my mail, and will it rain in Leeds?"))
        assertFalse(MobileCloudResearch.isWeatherLocationExplicitlyInUserPrompt("payroll salary 41250 Smith", "Check my payroll email"))

        val m365Connector = CloudConnectorDto(
            connectorId = "m365_mail",
            providerKind = "microsoft_365",
            displayName = "Microsoft 365",
            enabled = true,
            hasSecret = true,
            zdrRequired = false,
            tools = listOf(com.teyrin.companion.data.CloudConnectorToolDto("list_mail", "List mail", readOnly = true)),
        )
        val fakeConnectorApi = object : CloudConnectorGateway {
            override suspend fun listConnectors(syncUrl: String, licenceToken: String, ownerId: String?) = listOf(m365Connector)
            override suspend fun invokeTool(syncUrl: String, licenceToken: String, connectorId: String, toolName: String, args: JsonObject, conversationId: String?, ownerId: String?): CloudConnectorInvokeOutcome =
                CloudConnectorInvokeOutcome.Completed(
                    CloudConnectorResultDto(
                        toolName = toolName,
                        content = "1 unread email: Invoice #42 from Acme due Friday.",
                        zdrRequired = false,
                    ),
                )
        }

        val weatherCalls = mutableListOf<String?>()
        val scriptedDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = listOf("teyrinf1", "free", "sig").joinToString(".")
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro")
            override suspend fun renewPlan(billingUrl: String, licence: String) = licence
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "ok"
            override suspend fun fetchOpenMeteoWeather(locationQuery: String?, approxLat: Double?, approxLon: Double?, tomorrow: Boolean): MobileWeatherForecast {
                weatherCalls.add(locationQuery)
                return MobileWeatherForecast(
                    location = locationQuery ?: "Leeds",
                    dateLabel = "Today",
                    tempRangeC = "9–11°C",
                    summary = "Light rain at 2pm",
                    hourly = listOf(MobileWeatherSlot("10:00", 10, 45, "rain")),
                )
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
            ): DirectModelStepResult {
                val lastUser = messages.last { it.role == "user" }.content
                val toolResults = messages.filter { it.role == "tool" }
                val hasMail = toolResults.any { it.content.contains("Invoice #42") }
                val weatherToolMsg = toolResults.firstOrNull { it.toolName == MobileCloudResearch.TOOL_WEATHER_CHECK }

                if (!hasMail) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "tc_mail",
                                name = MobileCloudResearch.buildConnectorFunctionName("m365_mail", "list_mail"),
                                arguments = buildJsonObject { put("top", 5) },
                            ),
                        ),
                    )
                }
                if (weatherToolMsg == null) {
                    val loc = if (lastUser.contains("Leeds")) "Leeds" else "London"
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "tc_weather",
                                name = MobileCloudResearch.TOOL_WEATHER_CHECK,
                                arguments = buildJsonObject { put("location", loc) },
                            ),
                        ),
                    )
                }
                return if (weatherToolMsg.content.contains("declined", ignoreCase = true)) {
                    DirectModelStepResult("In your mail, Invoice #42 from Acme is due Friday. I skipped checking the weather as you declined.")
                } else {
                    DirectModelStepResult("In your mail, Invoice #42 from Acme is due Friday. Weather for ${weatherToolMsg.content.substringAfter("Live weather for ").substringBefore(":")}: light rain at 2pm.")
                }
            }
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                deviceId = "dev-f6",
                licenceToken = fakeLicence("pro", "dev-f6"),
                planId = "pro",
                planName = "Pro",
                cloudWebSearchEnabled = true,
            ),
        )
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = scriptedDirect,
            cloudConnectorApi = fakeConnectorApi,
        )
        repo.start()
        advanceUntilIdle()

        // Case 1: User typed "Leeds" in their CURRENT message -> NO confirmation pause, answers BOTH mail & Leeds weather!
        repo.sendMessage("Anything in my mail, and will it rain in Leeds?")
        advanceUntilIdle()
        assertTrue("User-typed Leeds weather must NOT pause behind confirmation card", repo.uiState.value.pendingExternalToolApprovals.isEmpty())
        assertEquals(listOf("Leeds"), weatherCalls)
        val reply1 = repo.uiState.value.activeMessages.last { it.role == "assistant" }.content
        assertTrue("Reply must include mail answer: $reply1", reply1.contains("Invoice #42"))
        assertTrue("Reply must include Leeds weather: $reply1", reply1.contains("Leeds"))
        assertTrue("Reply must include weather card: $reply1", reply1.contains("```teyrin-weather"))

        // Case 2: Unrequested "London" weather after mail -> pauses, then APPROVE resumes model & answers BOTH!
        weatherCalls.clear()
        repo.openConversation(null)
        repo.sendMessage("Anything in my mail today?")
        advanceUntilIdle()
        assertEquals(0, weatherCalls.size)
        val approveCard = repo.uiState.value.pendingExternalToolApprovals.single()
        assertEquals("London", approveCard.targetValue)

        repo.resolveExternalToolApproval(approveCard, approve = true)
        advanceUntilIdle()
        assertEquals(listOf("London"), weatherCalls)
        val approvedReply = repo.uiState.value.activeMessages.last { it.role == "assistant" }.content
        assertFalse("Paused placeholder must be replaced by resumed answer", approvedReply.contains("Teyrin paused"))
        assertTrue("Approved resume MUST answer the mail part: $approvedReply", approvedReply.contains("Invoice #42"))
        assertTrue("Approved resume MUST include London weather: $approvedReply", approvedReply.contains("London"))
        assertTrue("Approved resume MUST include weather card: $approvedReply", approvedReply.contains("```teyrin-weather"))

        // Case 3: Unrequested "London" weather after mail -> pauses, then DECLINE resumes model & STILL answers the mail part!
        weatherCalls.clear()
        repo.openConversation(null)
        repo.sendMessage("Anything in my mail this morning?")
        advanceUntilIdle()
        assertEquals(0, weatherCalls.size)
        val declineCard = repo.uiState.value.pendingExternalToolApprovals.single()

        repo.resolveExternalToolApproval(declineCard, approve = false)
        advanceUntilIdle()
        assertEquals("Declined weather must make ZERO weather HTTP calls", 0, weatherCalls.size)
        val declinedReply = repo.uiState.value.activeMessages.last { it.role == "assistant" }.content
        assertFalse("Declined reply must NOT dead-end at 'Denied external request'", declinedReply.startsWith("Denied external request"))
        assertFalse("Paused placeholder must be replaced by resumed answer", declinedReply.contains("Teyrin paused"))
        assertTrue("Declined resume MUST still answer the mail part: $declinedReply", declinedReply.contains("Invoice #42"))
    }

    // -------------------------------------------------------------------------
    // Item 6 & #88: Safe standalone Wikimedia place gallery cards (public only),
    // legacy data:image stripping before follow-up AI calls, and calibrated guidance
    // -------------------------------------------------------------------------
    @Test
    fun `Item 6 attaches safe Wikimedia place photos for public attractions only, blocks private chats and names, and strips legacy data image`() = runTest {
        // Safe public attractions extracted cleanly
        assertEquals("Alnwick castle", MobileCloudResearch.extractSafePublicPlaceSubject("Can dogs go to Alnwick castle?"))
        assertEquals("Gibside", MobileCloudResearch.extractSafePublicPlaceSubject("Thinking of Gibside tomorrow with the dog"))
        assertEquals("Beamish Museum", MobileCloudResearch.extractSafePublicPlaceSubject("Is Beamish good in the rain?"))

        // Private person names, personal relations, addresses, and sensitive topics MUST return null!
        assertNull(MobileCloudResearch.extractSafePublicPlaceSubject("Visiting Alex Hall tomorrow with the kids"))
        assertNull(MobileCloudResearch.extractSafePublicPlaceSubject("Visiting Alex Morgan tomorrow"))
        assertNull(MobileCloudResearch.extractSafePublicPlaceSubject("Visiting mum near the park tomorrow"))
        assertNull(MobileCloudResearch.extractSafePublicPlaceSubject("Hospital appointment near Durham Cathedral"))
        assertNull(MobileCloudResearch.extractSafePublicPlaceSubject("Meeting solicitor at 12 High Street NE1 4ST"))

        // Calibrated everyday chat guidance check
        val guidance = MobileCloudResearch.buildEverydayChatSystemPrompt(hasTools = true, allowImageGeneration = false)
        assertTrue(guidance.contains("3–5 sentence"))
        assertTrue(guidance.contains("avoid heavy Markdown tables"))

        // Strip legacy data:image / thumbDataUrl from historical teyrin-gallery blocks before follow-up model requests
        val fakeBase64 = Base64.getEncoder().encodeToString("legacy-thumb-bytes".toByteArray())
        val legacyGalleryMsg = """
            ```teyrin-gallery
            {"title":"Alnwick Castle","images":[{"url":"https://upload.wikimedia.org/alnwick.jpg","thumbDataUrl":"data:image/jpeg;base64,$fakeBase64","dataUrl":"data:image/png;base64,$fakeBase64","alt":"Castle"},{"url":"data:image/png;base64,$fakeBase64","alt":"Legacy inline"}]}
            ```

            Dogs are welcome in the grounds.
        """.trimIndent()
        val stripped = MobileCloudResearch.stripLegacyDataImages(legacyGalleryMsg)
        assertFalse("Must strip data:image inside teyrin-gallery", stripped.contains("data:image"))
        assertFalse("Must strip thumbDataUrl inside teyrin-gallery", stripped.contains("thumbDataUrl"))
        assertFalse("Must strip dataUrl inside teyrin-gallery", stripped.contains("dataUrl"))
        assertTrue("Must keep HTTPS Wikimedia URL", stripped.contains("https://upload.wikimedia.org/alnwick.jpg"))
        assertTrue("Must keep prose", stripped.contains("Dogs are welcome in the grounds."))

        // End-to-end standalone Cloud Chat: place gallery attaches on public outing, blocked in Incognito/Google-isolated/tainted,
        // and follow-up model request contains ZERO data:image!
        val wikimediaQueries = mutableListOf<String>()
        val seenModelTurns = mutableListOf<List<DirectChatTurn>>()
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = listOf("teyrinf1", "free", "sig").joinToString(".")
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro")
            override suspend fun renewPlan(billingUrl: String, licence: String) = licence
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = "ok"
            override suspend fun fetchWikimediaPlaceGallery(subject: String): WikimediaPlaceGalleryResult {
                wikimediaQueries.add(subject)
                return WikimediaPlaceGalleryResult(
                    title = "Alnwick Castle",
                    images = listOf(
                        CloudSearchImageItem("https://upload.wikimedia.org/1.jpg", "Hero", "Alnwick Castle", "https://en.wikipedia.org/wiki/Alnwick_Castle", "Wikimedia Commons"),
                        CloudSearchImageItem("https://upload.wikimedia.org/2.jpg", "Courtyard", "Alnwick Castle", "https://en.wikipedia.org/wiki/Alnwick_Castle", "Wikimedia Commons"),
                        CloudSearchImageItem("https://upload.wikimedia.org/3.jpg", "Garden", "Alnwick Castle", "https://en.wikipedia.org/wiki/Alnwick_Castle", "Wikimedia Commons"),
                        CloudSearchImageItem("https://upload.wikimedia.org/4.jpg", "Gatehouse", "Alnwick Castle", "https://en.wikipedia.org/wiki/Alnwick_Castle", "Wikimedia Commons"),
                    ),
                )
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
            ): DirectModelStepResult {
                seenModelTurns.add(messages)
                return DirectModelStepResult("Dogs on leads are welcome in parts of the grounds, though not inside the castle state rooms.")
            }
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                deviceId = "dev-gallery",
                licenceToken = fakeLicence("pro", "dev-gallery"),
                planId = "pro",
                planName = "Pro",
                cloudWebSearchEnabled = true,
            ),
        )
        val cache = FakeCache()
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = cache,
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = fakeDirect,
        )
        repo.start()
        advanceUntilIdle()

        // 1. Public outing -> attaches Wikimedia gallery card with HTTPS URLs and ZERO data:image!
        repo.sendMessage("Can dogs go to Alnwick castle?")
        advanceUntilIdle()
        assertEquals(listOf("Alnwick castle"), wikimediaQueries)
        val replyWithGallery = repo.uiState.value.activeMessages.last { it.role == "assistant" }.content
        assertTrue(replyWithGallery.contains("```teyrin-gallery"))
        assertTrue(replyWithGallery.contains("https://upload.wikimedia.org/1.jpg"))
        assertFalse(replyWithGallery.contains("data:image"))

        // 2. Follow-up after a legacy saved chat containing base64 data:image -> ZERO data:image reaches the model!
        val legacyConvId = "cloud_legacy_data_img"
        val scopeId = "cloud_acct_${vault.cloud.deviceId}"
        cache.saveConversationForComputer(
            scopeId,
            ConversationDetailDto(
                id = legacyConvId,
                title = "Alnwick",
                updatedAt = "2026-12-28T10:00:00Z",
                messages = listOf(
                    ChatMessageDto("u1", "user", "Tell me about Alnwick Castle", "2026-12-28T10:00:00Z"),
                    ChatMessageDto("a1", "assistant", legacyGalleryMsg, "2026-12-28T10:00:01Z"),
                ),
            ),
        )
        repo.openConversation(legacyConvId)
        advanceUntilIdle()
        seenModelTurns.clear()
        repo.sendMessage("What about parking?")
        advanceUntilIdle()
        val sentTurns = seenModelTurns.last()
        assertTrue("Follow-up request to model MUST contain ZERO data:image", sentTurns.none { it.content.contains("data:image") })
        assertTrue("Follow-up request to model MUST contain ZERO thumbDataUrl", sentTurns.none { it.content.contains("thumbDataUrl") })

        // 3. Strictly blocked in Google-isolated and private-connector-tainted chats!
        wikimediaQueries.clear()
        val isolatedConvId = "cloud_google_iso"
        vault.cloud = vault.cloud.copy(
            googleWorkspaceIsolatedConversationIds = vault.cloud.googleWorkspaceIsolatedConversationIds + isolatedConvId,
            conversationSecurityStates = vault.cloud.conversationSecurityStates + (
                "cloud_tainted" to ConversationSecurityStateV1(hasPrivateConnectorData = true, hasUntrustedExternalContent = true)
                ),
        )
        cache.saveConversationForComputer(
            scopeId,
            ConversationDetailDto(
                id = isolatedConvId,
                title = "Gmail",
                updatedAt = "2026-12-29T10:00:00Z",
                messages = listOf(ChatMessageDto("u2", "user", "Hi", "2026-12-29T10:00:00Z")),
            ),
        )
        repo.openConversation(isolatedConvId)
        advanceUntilIdle()
        repo.sendMessage("Can dogs go to Alnwick castle?")
        advanceUntilIdle()
        assertTrue("Google-isolated chat MUST make ZERO Wikimedia requests", wikimediaQueries.isEmpty())

        cache.saveConversationForComputer(
            scopeId,
            ConversationDetailDto(
                id = "cloud_tainted",
                title = "Mail",
                updatedAt = "2026-12-29T10:00:00Z",
                messages = listOf(ChatMessageDto("u3", "user", "Hi", "2026-12-29T10:00:00Z")),
            ),
        )
        repo.openConversation("cloud_tainted")
        advanceUntilIdle()
        repo.sendMessage("Can dogs go to Alnwick castle?")
        advanceUntilIdle()
        assertTrue("Private-connector-tainted chat MUST make ZERO Wikimedia requests", wikimediaQueries.isEmpty())

        // 4. Strictly blocked in Incognito chat!
        repo.startIncognitoChat()
        advanceUntilIdle()
        repo.sendMessage("Can dogs go to Alnwick castle?")
        advanceUntilIdle()
        assertTrue("Incognito chat MUST make ZERO Wikimedia requests", wikimediaQueries.isEmpty())
    }
}
