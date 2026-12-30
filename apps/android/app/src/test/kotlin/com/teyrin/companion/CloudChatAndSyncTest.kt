package com.teyrin.companion

import com.teyrin.companion.data.ApproximateLocationContext
import com.teyrin.companion.data.AndroidLocationContextProvider
import com.teyrin.companion.data.BootstrapResponseDto
import com.teyrin.companion.data.CachedSnapshot
import com.teyrin.companion.data.ChatMessageDto
import com.teyrin.companion.data.ChatStartRequestDto
import com.teyrin.companion.data.ChatStartResponseDto
import com.teyrin.companion.data.CloudAccountVaultV1
import com.teyrin.companion.data.CloudSyncCrypto
import com.teyrin.companion.data.CloudSyncNetworkApi
import com.teyrin.companion.data.CodeWorkspacesResponseDto
import com.teyrin.companion.data.CompanionApi
import com.teyrin.companion.data.CompanionCacheStore
import com.teyrin.companion.data.CompanionCredentialStore
import com.teyrin.companion.data.CompanionCredentials
import com.teyrin.companion.data.CompanionPreferences
import com.teyrin.companion.data.CompanionRepository
import com.teyrin.companion.data.CompanionSocket
import com.teyrin.companion.data.ConversationDetailDto
import com.teyrin.companion.data.ConversationSummaryDto
import com.teyrin.companion.data.DerivedSyncKeys
import com.teyrin.companion.data.DirectAiGateway
import com.teyrin.companion.data.DirectChatTurn
import com.teyrin.companion.data.EncryptedSyncEnvelopeDto
import com.teyrin.companion.data.LocationContextSource
import com.teyrin.companion.data.ModelOptionDto
import com.teyrin.companion.data.OkHttpDirectAiClient
import com.teyrin.companion.data.OutboxItem
import com.teyrin.companion.data.PairRequestDto
import com.teyrin.companion.data.PairResponseDto
import com.teyrin.companion.data.CloudSyncHandoffResponseDto
import com.teyrin.companion.data.PendingAttachment
import com.teyrin.companion.data.ProjectsResponseDto
import com.teyrin.companion.data.StoredProviderKeyV1
import com.teyrin.companion.data.SyncPlaintextRecordDto
import com.teyrin.companion.data.SyncPullResult
import com.teyrin.companion.data.SyncPushResult
import java.io.File
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import okhttp3.Call
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class CloudChatAndSyncTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun `CloudSyncCrypto matches exact TypeScript HKDF HMAC and AES-256-GCM cross-platform vectors`() {
        val canonicalKey =
            "TEYRIN-SYNC-00112233-44556677-8899AABB-CCDDEEFF-01234567-89ABCDEF-FEDCBA98-76543210-77F1"
        val keys = CloudSyncCrypto.deriveSyncKeys(canonicalKey)

        assertEquals("044ac89b74ec212334d5e1f9b4f44968fbeeee43", keys.namespaceId)
        assertEquals(
            "61de57c48e1d259774d74736663f53f3885b6575835dfe4fddfb1572250d9253",
            keys.encryptionKey.joinToString("") { "%02x".format(it.toInt() and 0xFF) },
        )
        assertEquals(
            "62f9e29cbc5e015d13076ee22001a83ae9a55dcc6386c977bb8a348dc599ba05",
            keys.keyVaultEncryptionKey.joinToString("") { "%02x".format(it.toInt() and 0xFF) },
        )

        // Decrypt exact TypeScript-encrypted conversation envelope.
        val tsConvEnv = json.decodeFromString(
            EncryptedSyncEnvelopeDto.serializer(),
            """{"ciphertextBase64":"fRSnmbwBV5OlXQdFZsHYj0aO/MSH/Li9MPjbDHlbYLBuGo9vGbO5Hcn2//FU5raUR/wZiNUp4cHqhXPlcM1PFLib7b68l7mUPKR/VFm8fkYWvy061rOSG+0YTRvSmhgqKC1z1pCQmFjD6pi9WCGfWn6ViHzs6Dii4uXNKtPr2nHxRXvTrTVgyGVz5y2kd+SQUO3FSHxafhg6qE0zASGFcb+BSKcGqkqfamh8mIevMmjLMQlMQMeSRnYi/7QI7X/AxFU0BINojw==","id":"conv_vec_1","ivBase64":"5LhjKHxh+oWaynjx","kind":"conversation_delta","namespaceId":"044ac89b74ec212334d5e1f9b4f44968fbeeee43","revision":1,"schemaVersion":1,"tagBase64":"NzdRuVmLCATwvgeTUe60DA==","updatedAt":"2026-12-27T16:00:00.000Z"}""",
        )
        val convPlain = CloudSyncCrypto.decryptSyncRecord(keys, tsConvEnv)
        assertEquals("conv_vec_1", convPlain.id)
        assertEquals("Cross-platform", (convPlain.payload["title"] as? JsonPrimitive)?.contentOrNull)

        // Decrypt exact TypeScript-encrypted opt-in provider_key_vault envelope.
        val tsVaultEnv = json.decodeFromString(
            EncryptedSyncEnvelopeDto.serializer(),
            """{"ciphertextBase64":"+cK4/l9esVMSuJg949GhaBrOvy+iGXS7uUUGhd1jeitLb5SKRMuLTbH/R6A8KhrqcXo91c+IceJDb0ANS8XPnGAHrtgWCdxrdC9T9M6/rSNv+P4BnALLW3M4WkvF9cDV6sfJSXRCHvmVRYhpsjZ0PZqLcieScfbfyNYmV0D6Sgzq2GMpgu00c4G5lrhVLYo8rmXHUoV5z7GhFfHBzu0xG0IT1E2MNKyy760vgiooZm+Ovg9BnJhuoWTSePCFppr1jSnY94e36eIlLSke13Z6RoxNGpH+O1BotsF1dt2hg7WROpn26epedAbEhS2u9SyZIbZFAqnV","id":"provider_key_mistral","ivBase64":"isc38rq5+SYWbpxm","kind":"provider_key_vault","namespaceId":"044ac89b74ec212334d5e1f9b4f44968fbeeee43","revision":1,"schemaVersion":1,"tagBase64":"A1ZAjPZu13Axzuy+wo4c6A==","updatedAt":"2026-12-27T16:00:00.000Z"}""",
        )
        val vaultPlain = CloudSyncCrypto.decryptSyncRecord(keys, tsVaultEnv)
        assertEquals("provider_key_mistral", vaultPlain.id)
        assertEquals("mistral", (vaultPlain.payload["providerId"] as? JsonPrimitive)?.contentOrNull)
        assertEquals(
            "test_mistral_key_0123456789abcdef",
            (vaultPlain.payload["apiKey"] as? JsonPrimitive)?.contentOrNull,
        )

        // Domain separation: swapping keys fails decryption.
        val swapped = DerivedSyncKeys(keys.encryptionKey, keys.encryptionKey, keys.namespaceId)
        assertTrue(runCatching { CloudSyncCrypto.decryptSyncRecord(swapped, tsVaultEnv) }.isFailure)

        // 1-character typo in recovery key fails immediately.
        val typoKey = canonicalKey.dropLast(1) + "0"
        assertTrue(runCatching { CloudSyncCrypto.deriveSyncKeys(typoKey) }.isFailure)
    }

    @Test
    fun `CloudSyncCrypto enforces secret screening on chats and closed allowlist on key vault`() {
        val keys = CloudSyncCrypto.deriveSyncKeys(CloudSyncCrypto.generateRecoveryKey())
        val badSecret = listOf("sk", "ant", "api03", "1234567890abcdef1234567890").joinToString("-")
        val chatWithSecret = SyncPlaintextRecordDto(
            id = "conv_bad",
            kind = "conversation_delta",
            payload = buildJsonObject { put("note", "key is $badSecret") },
            revision = 1,
            updatedAt = "2026-12-27T16:00:00.000Z",
        )
        assertTrue(runCatching { CloudSyncCrypto.encryptSyncRecord(keys, chatWithSecret) }.isFailure)

        val unknownProviderVault = SyncPlaintextRecordDto(
            id = "provider_key_evil",
            kind = "provider_key_vault",
            payload = buildJsonObject {
                put("schemaVersion", 1)
                put("providerId", "evil")
                put("apiKey", "test_key_0123456789abcdef")
                put("updatedAt", "2026-12-27T16:00:00.000Z")
            },
            revision = 1,
            updatedAt = "2026-12-27T16:00:00.000Z",
        )
        assertTrue(runCatching { CloudSyncCrypto.encryptSyncRecord(keys, unknownProviderVault) }.isFailure)
    }

    @Test
    fun `DirectAiClient parses OpenAI Anthropic and Gemini SSE deltas accurately`() {
        assertEquals(
            "Hello",
            OkHttpDirectAiClient.parseSseDelta(
                "teyrin",
                """{"choices":[{"delta":{"content":"Hello"}}]}""",
            ),
        )
        assertEquals(
            " world",
            OkHttpDirectAiClient.parseSseDelta(
                "anthropic",
                """{"type":"content_block_delta","delta":{"type":"text_delta","text":" world"}}""",
            ),
        )
        assertNull(
            OkHttpDirectAiClient.parseSseDelta(
                "anthropic",
                """{"type":"message_start"}""",
            ),
        )
        assertEquals(
            "Leeds",
            OkHttpDirectAiClient.parseSseDelta(
                "google",
                """{"candidates":[{"content":{"parts":[{"text":"Leeds"}]}}]}""",
            ),
        )
    }

    @Test
    fun `LocationContextProvider rounds coordinates to approximate km precision`() {
        assertEquals(53.80, AndroidLocationContextProvider.roundToApproxKm(53.800755), 0.0001)
        assertEquals(-1.55, AndroidLocationContextProvider.roundToApproxKm(-1.549077), 0.0001)
        val ctx = ApproximateLocationContext("Leeds, England, United Kingdom", 53.80, -1.55)
        assertEquals(
            "User's approximate current location: Leeds, England, United Kingdom (approx. 53.80, -1.55).",
            ctx.toPromptContextLine(),
        )
    }

    private fun fakeLicenceToken(plan: String, deviceId: String = "dev-1"): String {
        val payload = """{"subscriptionId":"sub_1","deviceId":"$deviceId","plan":"$plan","paidThrough":2000000000000,"expiresAt":2000000000000}"""
        val encoded = java.util.Base64.getUrlEncoder().withoutPadding()
            .encodeToString(payload.toByteArray(Charsets.UTF_8))
        return listOf("teyrin1", encoded, "sig").joinToString(".")
    }

    @Test
    fun `Standalone mobile Cloud Chat streams reply with zero paired computers and honours opt-in location`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = TestScope(dispatcher)
        val store = InMemoryCloudCredentialStore()
        val cache = InMemoryCloudCacheStore()
        var lastSystemPrompt: String? = null
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String): String =
                "teyrinf1.fake.sig"

            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String): String =
                fakeLicenceToken("professional")

            override suspend fun renewPlan(billingUrl: String, licence: String): String = licence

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
                lastSystemPrompt = systemPrompt
                onDelta("Hi from ")
                onDelta("Teyrin Cloud!")
                return "Hi from Teyrin Cloud!"
            }
        }
        val fakeLocation = object : LocationContextSource {
            override fun hasPermission(): Boolean = true
            override suspend fun readApproximateLocation(): ApproximateLocationContext =
                ApproximateLocationContext("Leeds, UK", 53.80, -1.55)
        }
        val repo = CompanionRepository(
            scope = appScope,
            credentialStore = store,
            cacheStore = cache,
            api = NoOpCompanionApi(),
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            locationSource = fakeLocation,
        )

        // Start Free Starter with ZERO paired computers.
        repo.startFreeStarter()
        appScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.isStandaloneCloudMode)
        assertTrue(repo.uiState.value.freeStarterEnabled)
        assertFalse(repo.uiState.value.preferences.locationSharingEnabled)

        // Send a chat with location OFF -> location must NOT be sent.
        repo.sendMessage("What is 2 + 2?")
        appScope.advanceUntilIdle()
        assertEquals(2, repo.uiState.value.activeMessages.size)
        assertEquals("Hi from Teyrin Cloud!", repo.uiState.value.activeMessages.last().content)
        assertFalse(lastSystemPrompt.orEmpty().contains("Leeds"))

        // Opt IN to location -> approximate city location included in prompt context.
        repo.setLocationSharingEnabled(true)
        repo.sendMessage("What is the weather here?")
        appScope.advanceUntilIdle()
        assertTrue(lastSystemPrompt.orEmpty().contains("Leeds, UK"))
        assertTrue(lastSystemPrompt.orEmpty().contains("53.80, -1.55"))
    }

    @Test
    fun `Direct phone Cloud Sync pulls desktop chats and opt-in provider keys without exposing raw secrets in UI state`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = TestScope(dispatcher)
        val recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        val store = InMemoryCloudCredentialStore(
            cloudAccount = CloudAccountVaultV1(
                licenceToken = fakeLicenceToken("cloud_sync"),
                planId = "cloud_sync",
                planName = "Cloud Sync",
                recoveryKey = recoveryKey,
                syncEnabled = true,
                syncProviderKeys = false,
            ),
        )
        val cache = InMemoryCloudCacheStore()
        val syntheticMistralKey = listOf("test", "mistral", "synced", "0123456789abcdef").joinToString("_")
        val remoteRecords = listOf(
            SyncPlaintextRecordDto(
                id = "conv_mac_1",
                kind = "conversation_delta",
                payload = buildJsonObject {
                    put("title", "Notes from Mac")
                    put(
                        "messages",
                        buildJsonArray {
                            add(buildJsonObject { put("role", "user"); put("content", "Hello from Mac") })
                            add(buildJsonObject { put("role", "assistant"); put("content", "Hi there!") })
                        },
                    )
                },
                revision = 1,
                updatedAt = "2026-12-27T16:10:00.000Z",
            ),
            SyncPlaintextRecordDto(
                id = "provider_key_mistral",
                kind = "provider_key_vault",
                payload = buildJsonObject {
                    put("schemaVersion", 1)
                    put("providerId", "mistral")
                    put("apiKey", syntheticMistralKey)
                    put("updatedAt", "2026-12-27T16:10:00.000Z")
                },
                revision = 1,
                updatedAt = "2026-12-27T16:10:00.000Z",
            ),
        )
        val fakeSync = object : CloudSyncNetworkApi {
            override suspend fun pull(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                sinceCursor: Long,
            ): SyncPullResult = SyncPullResult(nextCursor = 5L, records = if (sinceCursor == 0L) remoteRecords else emptyList())

            override suspend fun push(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                records: List<SyncPlaintextRecordDto>,
            ): SyncPushResult = SyncPushResult(accepted = records.size, cursor = 6L, skippedIds = emptyList())
        }

        val repo = CompanionRepository(
            scope = appScope,
            credentialStore = store,
            cacheStore = cache,
            api = NoOpCompanionApi(),
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            cloudSyncApi = fakeSync,
        )

        // 1. Key sync OFF by default: pulls chat, ignores provider_key_vault!
        repo.syncCloudVaultNow()
        appScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.conversations.any { it.id == "conv_mac_1" })
        assertTrue(repo.uiState.value.configuredDirectProviders.isEmpty())

        // 2. Opt IN to provider key sync: pulls Mistral key into Keystore, exposes only "mistral" ID!
        repo.setCloudSyncProviderKeys(true)
        appScope.advanceUntilIdle()
        assertEquals(listOf("mistral"), repo.uiState.value.configuredDirectProviders)
        assertTrue(repo.uiState.value.directModels.any { it.value.startsWith("direct:mistral:") })
        assertEquals(syntheticMistralKey, store.loadCloudAccount().providerApiKeys["mistral"]?.apiKey)
        // Raw API key string must NEVER appear anywhere in UI state string!
        assertFalse(repo.uiState.value.toString().contains(syntheticMistralKey))
    }

    @Test
    fun `P0-1 Direct phone chat retains attachments and draft without calling provider for text photo PDF mixed offline and cancel`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = TestScope(dispatcher)
        val store = InMemoryCloudCredentialStore()
        val cache = InMemoryCloudCacheStore()
        var directCalls = 0
        val receivedPayloads = mutableListOf<String>()
        var blockMidStream: kotlinx.coroutines.CompletableDeferred<Unit>? = null
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String): String = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String): String = fakeLicenceToken("professional")
            override suspend fun renewPlan(billingUrl: String, licence: String): String = licence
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
                directCalls++
                receivedPayloads.add(messages.joinToString("\n") { it.content })
                blockMidStream?.await()
                return "ok"
            }
        }
        val repo = CompanionRepository(
            scope = appScope,
            credentialStore = store,
            cacheStore = cache,
            api = NoOpCompanionApi(),
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
        )
        repo.startFreeStarter()
        appScope.advanceUntilIdle()

        val blockedCases = listOf(
            PendingAttachment(
                localId = "att-jpg",
                fileName = "site.jpg",
                mimeType = "image/jpeg",
                sizeBytes = 64,
                dataBase64 = java.util.Base64.getEncoder().encodeToString(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte())),
            ) to "",
            PendingAttachment(
                localId = "att-pdf-scan",
                fileName = "scan.pdf",
                mimeType = "application/pdf",
                sizeBytes = 128,
                dataBase64 = java.util.Base64.getEncoder().encodeToString("%PDF-1.4".toByteArray()),
            ) to "",
            PendingAttachment(
                localId = "att-bin-mixed",
                fileName = "archive.bin",
                mimeType = "application/octet-stream",
                sizeBytes = 24,
                dataBase64 = java.util.Base64.getEncoder().encodeToString(byteArrayOf(0, 1, 2, 3, 4)),
            ) to "Please inspect this archive",
        )

        for ((att, promptText) in blockedCases) {
            repo.addPendingAttachment(att)
            assertEquals(1, repo.uiState.value.pendingAttachments.size)
            repo.sendMessage(promptText)
            appScope.advanceUntilIdle()

            assertEquals("Provider must NOT be called when attachment cannot be delivered", 0, directCalls)
            assertEquals("Attachment must remain visibly unsent", 1, repo.uiState.value.pendingAttachments.size)
            assertEquals(att.localId, repo.uiState.value.pendingAttachments.first().localId)
            assertFalse(
                "Error must explain why attachment could not be sent",
                repo.uiState.value.errorMessage.isNullOrBlank(),
            )
            if (promptText.isNotBlank()) {
                assertEquals(promptText, repo.uiState.value.restorableDraft)
                repo.consumeRestorableDraft()
            }
            assertTrue("No optimistic message should be added when blocked", repo.uiState.value.activeMessages.isEmpty())
            repo.removePendingAttachment(att.localId)
        }

        // Phase A: Plain text document IS extracted on-device and sent cleanly!
        val txtAtt = PendingAttachment(
            localId = "att-txt",
            fileName = "notes.txt",
            mimeType = "text/plain",
            sizeBytes = 32,
            dataBase64 = java.util.Base64.getEncoder().encodeToString("DOC-MARKER-991".toByteArray()),
        )
        repo.addPendingAttachment(txtAtt)
        repo.sendMessage("Summarise notes")
        appScope.advanceUntilIdle()
        assertEquals(1, directCalls)
        assertTrue(receivedPayloads.last().contains("DOC-MARKER-991"))
        assertTrue(repo.uiState.value.pendingAttachments.isEmpty())

        // Cancel mid-send cleanly clears active run without leaving an empty assistant bubble.
        repo.openConversation(null)
        blockMidStream = kotlinx.coroutines.CompletableDeferred()
        repo.sendMessage("Text only message")
        appScope.testScheduler.runCurrent()
        assertNotNull(repo.uiState.value.activeRunId)
        repo.stopActiveRun()
        appScope.advanceUntilIdle()
        assertNull(repo.uiState.value.activeRunId)
        assertEquals(2, repo.uiState.value.activeMessages.size)
        assertEquals("user", repo.uiState.value.activeMessages.first().role)
        val stopped = repo.uiState.value.activeMessages.last()
        assertEquals("assistant", stopped.role)
        assertEquals("stopped", stopped.outcome)
        assertEquals("You stopped this answer.", stopped.content)
    }

    @Test
    fun `P0-3 Cloud Sync import from computer keeps key sync OFF until separate phone consent accept decline or cancel`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = TestScope(dispatcher)
        val recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        val syntheticKey = listOf("test", "openai", "handoff", "0123456789abcdef").joinToString("_")
        val creds = CompanionCredentials(
            serverUrl = "https://mac.local:8443",
            accessToken = "tok-1",
            deviceId = "dev-mac",
            hostName = "Office Mac",
            fingerprint = "fp-1",
        )
        val store = InMemoryCloudCredentialStore().apply { saveCredentials(creds) }
        val cache = InMemoryCloudCacheStore()
        val fakeApi = object : NoOpCompanionApi() {
            override suspend fun requestCloudSyncHandoff(creds: CompanionCredentials): CloudSyncHandoffResponseDto =
                CloudSyncHandoffResponseDto(
                    activationCode = "ACT-CODE-1234",
                    billingUrl = "https://billing.teyrin.app",
                    planId = "professional",
                    planName = "Plus",
                    recoveryKey = recoveryKey,
                    syncEnabled = true,
                    syncProviderKeys = true,
                    syncServiceUrl = "https://sync.teyrin.app",
                )
        }
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String): String = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String): String = fakeLicenceToken("professional")
            override suspend fun renewPlan(billingUrl: String, licence: String): String = licence
            override suspend fun streamReply(
                providerId: String,
                modelId: String,
                messages: List<DirectChatTurn>,
                systemPrompt: String?,
                billingUrl: String,
                authToken: String,
                onCallCreated: (Call) -> Unit,
                onDelta: (String) -> Unit,
            ): String = "ok"
        }
        val serverRecords = listOf(
            SyncPlaintextRecordDto(
                id = "conv_handoff_1",
                kind = "conversation_delta",
                payload = buildJsonObject {
                    put("title", "Imported chat")
                    put("messages", buildJsonArray { add(buildJsonObject { put("role", "user"); put("content", "Hi") }) })
                },
                revision = 1,
                updatedAt = "2026-12-27T16:00:00Z",
            ),
            SyncPlaintextRecordDto(
                id = "provider_key_openai",
                kind = "provider_key_vault",
                payload = buildJsonObject {
                    put("schemaVersion", 1)
                    put("providerId", "openai")
                    put("apiKey", syntheticKey)
                    put("updatedAt", "2026-12-27T16:00:00Z")
                },
                revision = 1,
                updatedAt = "2026-12-27T16:00:00Z",
            ),
        )
        val fakeSync = object : CloudSyncNetworkApi {
            override suspend fun pull(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                sinceCursor: Long,
            ): SyncPullResult = SyncPullResult(nextCursor = 2L, records = if (sinceCursor == 0L) serverRecords else emptyList())

            override suspend fun push(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                records: List<SyncPlaintextRecordDto>,
            ): SyncPushResult = SyncPushResult(accepted = records.size, cursor = 3L, skippedIds = emptyList())
        }

        val repo = CompanionRepository(
            scope = appScope,
            credentialStore = store,
            cacheStore = cache,
            api = fakeApi,
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = fakeSync,
        )

        // Import from computer whose key sync is ON -> phone MUST keep key sync OFF and ask separately!
        repo.importCloudFromPairedComputer()
        appScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.conversations.any { it.id == "conv_handoff_1" })
        assertFalse("Key sync must NOT be inherited without explicit phone consent", repo.uiState.value.cloudSyncProviderKeys)
        assertTrue("Zero keys imported before phone consent", repo.uiState.value.configuredDirectProviders.isEmpty())
        assertTrue("Separate phone consent prompt must be shown", repo.uiState.value.pendingKeySyncConsentFromImport)

        // Decline -> remains OFF with zero keys imported.
        repo.resolveImportedKeySyncConsent(accept = false)
        appScope.advanceUntilIdle()
        assertFalse(repo.uiState.value.pendingKeySyncConsentFromImport)
        assertFalse(repo.uiState.value.cloudSyncProviderKeys)
        assertTrue(repo.uiState.value.configuredDirectProviders.isEmpty())

        // Re-import & Accept -> now imports keys explicitly!
        repo.importCloudFromPairedComputer()
        appScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.pendingKeySyncConsentFromImport)
        repo.resolveImportedKeySyncConsent(accept = true)
        appScope.advanceUntilIdle()
        assertFalse(repo.uiState.value.pendingKeySyncConsentFromImport)
        assertTrue(repo.uiState.value.cloudSyncProviderKeys)
        assertEquals(listOf("openai"), repo.uiState.value.configuredDirectProviders)
    }

    @Test
    fun `P1-4 P1-5 P1-6 P1-7 Minimum release journey offline restart retry queue key scopes route switch and stale location`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = TestScope(dispatcher)
        val recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        val mistralKey = listOf("test", "mistral", "v1", "0123456789abcdef").joinToString("_")
        val mistralKeyV2 = listOf("test", "mistral", "v2", "fedcba9876543210").joinToString("_")
        val openaiKey = listOf("test", "openai", "v1", "0123456789abcdef").joinToString("_")

        val store = InMemoryCloudCredentialStore(
            cloudAccount = CloudAccountVaultV1(
                licenceToken = fakeLicenceToken("professional"),
                planId = "professional",
                planName = "Plus",
                recoveryKey = recoveryKey,
                syncEnabled = true,
                syncProviderKeys = true,
            ),
        )
        val cache = InMemoryCloudCacheStore()
        val serverStore = LinkedHashMap<String, SyncPlaintextRecordDto>()
        var serverCursor = 0L
        var networkOffline = false
        val pushedRecordsLog = mutableListOf<SyncPlaintextRecordDto>()

        fun putOnServer(rec: SyncPlaintextRecordDto) {
            serverCursor += 1
            serverStore["${rec.kind}:${rec.id}"] = rec
        }

        // Seed 1 project + 2 chats + 2 provider keys from desktop.
        putOnServer(
            SyncPlaintextRecordDto(
                id = "proj_alpha",
                kind = "project",
                payload = buildJsonObject { put("name", "Project Alpha") },
                revision = 1,
                updatedAt = "2026-12-27T10:00:00Z",
            ),
        )
        for (i in 1..2) {
            putOnServer(
                SyncPlaintextRecordDto(
                    id = "conv_desktop_$i",
                    kind = "conversation_delta",
                    payload = buildJsonObject {
                        put("title", "Desktop Chat $i")
                        put("projectId", "proj_alpha")
                        put("pinned", i == 1)
                        put("archived", false)
                        put("messages", buildJsonArray { add(buildJsonObject { put("role", "user"); put("content", "Hello $i") }) })
                    },
                    revision = 1,
                    updatedAt = "2026-12-27T10:0$i:00Z",
                ),
            )
        }
        putOnServer(
            SyncPlaintextRecordDto(
                id = "provider_key_mistral",
                kind = "provider_key_vault",
                payload = buildJsonObject {
                    put("schemaVersion", 1)
                    put("providerId", "mistral")
                    put("apiKey", mistralKey)
                    put("updatedAt", "2026-12-27T10:00:00Z")
                },
                revision = 1,
                updatedAt = "2026-12-27T10:00:00Z",
            ),
        )
        putOnServer(
            SyncPlaintextRecordDto(
                id = "provider_key_openai",
                kind = "provider_key_vault",
                payload = buildJsonObject {
                    put("schemaVersion", 1)
                    put("providerId", "openai")
                    put("apiKey", openaiKey)
                    put("updatedAt", "2026-12-27T10:00:00Z")
                },
                revision = 1,
                updatedAt = "2026-12-27T10:00:00Z",
            ),
        )

        val fakeSync = object : CloudSyncNetworkApi {
            override suspend fun pull(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                sinceCursor: Long,
            ): SyncPullResult {
                if (networkOffline) throw java.io.IOException("Offline")
                return SyncPullResult(
                    nextCursor = serverCursor,
                    records = if (sinceCursor < serverCursor) serverStore.values.toList() else emptyList(),
                )
            }

            override suspend fun push(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                records: List<SyncPlaintextRecordDto>,
            ): SyncPushResult {
                if (networkOffline) throw java.io.IOException("Offline")
                for (r in records) {
                    pushedRecordsLog.add(r)
                    putOnServer(r)
                }
                return SyncPushResult(accepted = records.size, cursor = serverCursor, skippedIds = emptyList())
            }
        }
        var directCalls = 0
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String): String = "teyrinf1.fake.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String): String = fakeLicenceToken("professional")
            override suspend fun renewPlan(billingUrl: String, licence: String): String = licence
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
                directCalls++
                return "Reply #$directCalls via $providerId"
            }
        }
        val fakeLocation = object : LocationContextSource {
            override fun hasPermission(): Boolean = true
            override suspend fun readApproximateLocation(): ApproximateLocationContext =
                ApproximateLocationContext("York, UK", 53.96, -1.08)
        }

        val repo1 = CompanionRepository(
            scope = appScope,
            credentialStore = store,
            cacheStore = cache,
            api = NoOpCompanionApi(),
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = fakeSync,
            locationSource = fakeLocation,
        )

        // Pull initial desktop chats, project, and keys.
        repo1.syncCloudVaultNow()
        appScope.advanceUntilIdle()
        assertEquals(2, repo1.uiState.value.conversations.size)
        assertEquals(1, repo1.uiState.value.projects.size)
        assertEquals(listOf("mistral", "openai"), repo1.uiState.value.configuredDirectProviders)
        assertTrue(repo1.uiState.value.activeSendDestinationLabel.startsWith("Cloud ·"))

        // P1-7: Location freshness cap (30 min) & visible place preview.
        val now = 1_800_000_000_000L
        assertTrue(AndroidLocationContextProvider.isLocationFresh(now - 5 * 60_000L, now))
        assertFalse(AndroidLocationContextProvider.isLocationFresh(now - 31 * 60_000L, now))
        assertFalse(AndroidLocationContextProvider.isLocationFresh(0L, now))
        repo1.setLocationSharingEnabled(true)
        appScope.advanceUntilIdle()
        assertEquals("York, UK (53.96, -1.08)", repo1.uiState.value.approximateLocationPreview)
        repo1.setLocationSharingEnabled(false)
        assertNull(repo1.uiState.value.approximateLocationPreview)

        // Create 3 chats on phone (total 5 chats across devices!).
        for (k in 1..3) {
            repo1.openConversation(null)
            repo1.sendMessage("Phone chat $k")
            appScope.advanceUntilIdle()
        }
        assertEquals(5, repo1.uiState.value.conversations.size)

        // P1-6: Manually select an unavailable provider -> MUST prompt instead of silently falling back!
        val beforeCalls = directCalls
        repo1.setSelectedModel("direct:anthropic:claude-sonnet-4-5")
        repo1.sendMessage("Should not silently switch provider")
        appScope.advanceUntilIdle()
        assertEquals(beforeCalls, directCalls)
        assertNotNull(repo1.uiState.value.pendingRouteSwitchPrompt)
        assertTrue(repo1.uiState.value.pendingRouteSwitchPrompt!!.hasPriorHistory)
        // Decline switch -> draft restored, still zero calls!
        repo1.resolveRouteSwitchPrompt(confirmSwitch = false)
        assertEquals(beforeCalls, directCalls)
        assertEquals("Should not silently switch provider", repo1.uiState.value.restorableDraft)
        repo1.consumeRestorableDraft()
        // Re-trigger and accept switch -> switches cleanly and sends!
        repo1.sendMessage("Approved switch prompt")
        appScope.advanceUntilIdle()
        assertNotNull(repo1.uiState.value.pendingRouteSwitchPrompt)
        repo1.resolveRouteSwitchPrompt(confirmSwitch = true)
        appScope.advanceUntilIdle()
        assertEquals(beforeCalls + 1, directCalls)

        // P1-5: Key removal scopes — local-only vs all synced devices + replacement!
        pushedRecordsLog.clear()
        repo1.removeDirectProviderKey("openai", removeFromAllSyncedDevices = false)
        appScope.advanceUntilIdle()
        assertEquals(listOf("mistral"), repo1.uiState.value.configuredDirectProviders)
        assertTrue(repo1.uiState.value.statusMessage.orEmpty().contains("does not revoke it"))
        assertTrue("Local removal must push zero tombstones", pushedRecordsLog.none { it.kind == "provider_key_vault" && it.deleted == true })
        // Next sync must not immediately resurrect locally removed key.
        repo1.syncCloudVaultNow()
        appScope.advanceUntilIdle()
        assertEquals(listOf("mistral"), repo1.uiState.value.configuredDirectProviders)

        // Replace mistral key -> pushes new key cleanly.
        repo1.saveDirectProviderKey("mistral", mistralKeyV2)
        appScope.advanceUntilIdle()
        assertEquals(mistralKeyV2, (serverStore["provider_key_vault:provider_key_mistral"]?.payload?.get("apiKey") as? JsonPrimitive)?.contentOrNull)

        // Remove mistral from ALL synced devices -> pushes deletion tombstone!
        repo1.removeDirectProviderKey("mistral", removeFromAllSyncedDevices = true)
        appScope.advanceUntilIdle()
        assertTrue(serverStore["provider_key_vault:provider_key_mistral"]?.deleted == true)

        // P1-4: Go OFFLINE -> rename, pin, delete everywhere -> restart app offline -> verify cache -> reconnect & flush!
        networkOffline = true
        repo1.renameConversation("conv_desktop_2", "Renamed Offline")
        repo1.pinConversation("conv_desktop_2", true)
        repo1.deleteConversation("conv_desktop_1", deleteEverywhere = true)
        appScope.advanceUntilIdle()
        assertEquals(4, repo1.uiState.value.conversations.size)
        assertTrue(
            "Pending sync writes must survive failed offline push",
            store.loadCloudAccount().pendingSyncByVault.values.flatten().isNotEmpty(),
        )
        assertTrue(store.loadCloudAccount().pendingSyncRecords.isEmpty())

        // Simulate force-close & cold relaunch while STILL offline!
        val repo2 = CompanionRepository(
            scope = appScope,
            credentialStore = store,
            cacheStore = cache,
            api = NoOpCompanionApi(),
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = fakeSync,
            locationSource = fakeLocation,
        )
        assertEquals(4, repo2.uiState.value.conversations.size)
        assertEquals(1, repo2.uiState.value.projects.size)
        val renamedSummary = repo2.uiState.value.conversations.first { it.id == "conv_desktop_2" }
        assertEquals("Renamed Offline", renamedSummary.title)
        assertTrue(renamedSummary.pinned)
        assertEquals("proj_alpha", renamedSummary.projectId)

        // Reconnect -> durable retry queue flushes rename, pin, and deletion tombstone without duplication!
        networkOffline = false
        repo2.syncCloudVaultNow()
        appScope.advanceUntilIdle()
        assertTrue(store.loadCloudAccount().pendingSyncByVault.values.flatten().isEmpty())
        assertEquals(4, repo2.uiState.value.conversations.size)
        assertTrue(serverStore["conversation_delta:conv_desktop_1"]?.deleted == true)
        assertEquals("Renamed Offline", (serverStore["conversation_delta:conv_desktop_2"]?.payload?.get("title") as? JsonPrimitive)?.contentOrNull)
        assertEquals("proj_alpha", (serverStore["conversation_delta:conv_desktop_2"]?.payload?.get("projectId") as? JsonPrimitive)?.contentOrNull)
    }

    @Test
    fun `Round 3 P0 delayed sync replies cannot undo sign-out, key-sync opt-off, or contaminate another account`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = TestScope(dispatcher)
        val keyA = CloudSyncCrypto.generateRecoveryKey()
        val keyB = CloudSyncCrypto.generateRecoveryKey()
        val localAnthropicKey = listOf("test", "anthropic", "local", "0123456789abcdef").joinToString("_")
        val remoteOpenAiKey = listOf("test", "openai", "remote", "0123456789abcdef").joinToString("_")
        val remoteMistralKey = listOf("test", "mistral", "remote", "fedcba9876543210").joinToString("_")

        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String): String =
                listOf("teyrinf1", "starter", "sig").joinToString(".")
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String): String =
                fakeLicenceToken("professional", deviceId)
            override suspend fun renewPlan(billingUrl: String, licence: String): String = licence
            override suspend fun streamReply(
                providerId: String,
                modelId: String,
                messages: List<DirectChatTurn>,
                systemPrompt: String?,
                billingUrl: String,
                authToken: String,
                onCallCreated: (Call) -> Unit,
                onDelta: (String) -> Unit,
            ): String = "Cloud reply"
        }

        // --- Scenario 1: Delayed pull returns AFTER signOutCloudAccount() ---
        val pull1Gate = kotlinx.coroutines.CompletableDeferred<SyncPullResult>()
        val store1 = InMemoryCloudCredentialStore(
            CloudAccountVaultV1(
                deviceId = "dev_a",
                licenceToken = fakeLicenceToken("professional", "dev_a"),
                planId = "professional",
                planName = "Plus",
                recoveryKey = keyA,
                syncEnabled = true,
                syncProviderKeys = true,
            ),
        )
        val cache1 = InMemoryCloudCacheStore()
        val syncApi1 = object : CloudSyncNetworkApi {
            override suspend fun pull(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                sinceCursor: Long,
            ): SyncPullResult = pull1Gate.await()
            override suspend fun push(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                records: List<SyncPlaintextRecordDto>,
            ): SyncPushResult = SyncPushResult(accepted = records.size, cursor = 5L, skippedIds = emptyList())
        }
        val repo1 = CompanionRepository(
            scope = appScope,
            credentialStore = store1,
            cacheStore = cache1,
            api = NoOpCompanionApi(),
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = syncApi1,
        )
        assertTrue(repo1.uiState.value.activeSendDestinationLabel.startsWith("Cloud · "))
        assertFalse(repo1.uiState.value.activeSendDestinationLabel.endsWith(" · Text only"))
        repo1.syncCloudVaultNow()
        appScope.runCurrent()

        // Sign out while pull is still in flight!
        repo1.signOutCloudAccount()
        appScope.runCurrent()

        // Release delayed pull containing Account A's chat and API key.
        pull1Gate.complete(
            SyncPullResult(
                nextCursor = 4L,
                records = listOf(
                    SyncPlaintextRecordDto(
                        id = "conv_stale_a",
                        kind = "conversation_delta",
                        payload = buildJsonObject {
                            put("title", "Account A Secret Chat")
                            put("messages", buildJsonArray {
                                add(buildJsonObject { put("role", "user"); put("content", "Private A") })
                            })
                        },
                        revision = 1,
                        updatedAt = "2026-12-27T17:00:00.000Z",
                    ),
                    SyncPlaintextRecordDto(
                        id = "provider_key_openai",
                        kind = "provider_key_vault",
                        payload = buildJsonObject {
                            put("schemaVersion", 1)
                            put("providerId", "openai")
                            put("apiKey", remoteOpenAiKey)
                            put("updatedAt", "2026-12-27T17:00:00.000Z")
                        },
                        revision = 1,
                        updatedAt = "2026-12-27T17:00:00.000Z",
                    ),
                ),
            ),
        )
        appScope.advanceUntilIdle()

        assertFalse("Late pull must not reactivate Cloud Sync", repo1.uiState.value.cloudSyncEnabled)
        assertTrue("Late pull must not restore API keys", repo1.uiState.value.configuredDirectProviders.isEmpty())
        assertTrue("Late pull must not restore old chats", repo1.uiState.value.conversations.isEmpty())
        assertNull("Storage must stay signed out", store1.loadCloudAccount().recoveryKey)
        assertTrue(store1.loadCloudAccount().providerApiKeys.isEmpty())

        // Cold restart offline must still show clean signed-out state.
        val relaunched1 = CompanionRepository(
            scope = appScope,
            credentialStore = store1,
            cacheStore = cache1,
            api = NoOpCompanionApi(),
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = syncApi1,
        )
        assertFalse(relaunched1.uiState.value.cloudSyncEnabled)
        assertTrue(relaunched1.uiState.value.conversations.isEmpty())
        assertTrue(relaunched1.uiState.value.configuredDirectProviders.isEmpty())

        // --- Scenario 2: Delayed pull returns AFTER setCloudSyncProviderKeys(false) ---
        val pull2Gate = kotlinx.coroutines.CompletableDeferred<SyncPullResult>()
        val store2 = InMemoryCloudCredentialStore(
            CloudAccountVaultV1(
                deviceId = "dev_k",
                licenceToken = fakeLicenceToken("professional", "dev_k"),
                planId = "professional",
                planName = "Plus",
                recoveryKey = keyA,
                syncEnabled = true,
                syncProviderKeys = true,
                providerApiKeys = mapOf(
                    "anthropic" to StoredProviderKeyV1(apiKey = localAnthropicKey, updatedAt = "2026-12-27T16:00:00.000Z", source = "local"),
                ),
            ),
        )
        val cache2 = InMemoryCloudCacheStore()
        val syncApi2 = object : CloudSyncNetworkApi {
            override suspend fun pull(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                sinceCursor: Long,
            ): SyncPullResult = pull2Gate.await()
            override suspend fun push(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                records: List<SyncPlaintextRecordDto>,
            ): SyncPushResult = SyncPushResult(accepted = records.size, cursor = 6L, skippedIds = emptyList())
        }
        val repo2 = CompanionRepository(
            scope = appScope,
            credentialStore = store2,
            cacheStore = cache2,
            api = NoOpCompanionApi(),
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = syncApi2,
        )
        repo2.syncCloudVaultNow()
        appScope.runCurrent()

        // Turn key sync OFF before pull returns!
        repo2.setCloudSyncProviderKeys(false)
        appScope.runCurrent()

        pull2Gate.complete(
            SyncPullResult(
                nextCursor = 3L,
                records = listOf(
                    SyncPlaintextRecordDto(
                        id = "conv_ok",
                        kind = "conversation_delta",
                        payload = buildJsonObject {
                            put("title", "Chat Still Syncs")
                            put("messages", buildJsonArray {
                                add(buildJsonObject { put("role", "user"); put("content", "Hello") })
                            })
                        },
                        revision = 1,
                        updatedAt = "2026-12-27T17:10:00.000Z",
                    ),
                    SyncPlaintextRecordDto(
                        id = "provider_key_openai",
                        kind = "provider_key_vault",
                        payload = buildJsonObject {
                            put("schemaVersion", 1)
                            put("providerId", "openai")
                            put("apiKey", remoteOpenAiKey)
                            put("updatedAt", "2026-12-27T17:10:00.000Z")
                        },
                        revision = 1,
                        updatedAt = "2026-12-27T17:10:00.000Z",
                    ),
                ),
            ),
        )
        appScope.advanceUntilIdle()

        assertFalse("Key sync toggle must stay OFF", repo2.uiState.value.cloudSyncProviderKeys)
        assertFalse(store2.loadCloudAccount().syncProviderKeys)
        assertEquals("Only pre-existing local key should remain", listOf("anthropic"), repo2.uiState.value.configuredDirectProviders)
        assertEquals(setOf("anthropic"), store2.loadCloudAccount().providerApiKeys.keys)
        assertTrue("Non-key chat should still sync cleanly", repo2.uiState.value.conversations.any { it.id == "conv_ok" })

        val relaunched2 = CompanionRepository(
            scope = appScope,
            credentialStore = store2,
            cacheStore = cache2,
            api = NoOpCompanionApi(),
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = syncApi2,
        )
        assertFalse(relaunched2.uiState.value.cloudSyncProviderKeys)
        assertEquals(listOf("anthropic"), relaunched2.uiState.value.configuredDirectProviders)

        // --- Scenario 3: Account A delayed pull + sign out + activate Account B before A finishes ---
        val pullAGate = kotlinx.coroutines.CompletableDeferred<SyncPullResult>()
        val store3 = InMemoryCloudCredentialStore(
            CloudAccountVaultV1(
                deviceId = "dev_a3",
                licenceToken = fakeLicenceToken("professional", "dev_a3"),
                planId = "professional",
                planName = "Plus",
                recoveryKey = keyA,
                syncEnabled = true,
                syncProviderKeys = true,
            ),
        )
        val cache3 = InMemoryCloudCacheStore()
        val syncApi3 = object : CloudSyncNetworkApi {
            override suspend fun pull(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                sinceCursor: Long,
            ): SyncPullResult {
                return if (licenceToken.contains("dev_a3") || store3.loadCloudAccount().recoveryKey == keyA) {
                    pullAGate.await()
                } else {
                    SyncPullResult(
                        nextCursor = 10L,
                        records = listOf(
                            SyncPlaintextRecordDto(
                                id = "conv_b",
                                kind = "conversation_delta",
                                payload = buildJsonObject {
                                    put("title", "Account B Chat")
                                    put("messages", buildJsonArray {
                                        add(buildJsonObject { put("role", "user"); put("content", "Hello B") })
                                    })
                                },
                                revision = 1,
                                updatedAt = "2026-12-27T17:20:00.000Z",
                            ),
                            SyncPlaintextRecordDto(
                                id = "provider_key_mistral",
                                kind = "provider_key_vault",
                                payload = buildJsonObject {
                                    put("schemaVersion", 1)
                                    put("providerId", "mistral")
                                    put("apiKey", remoteMistralKey)
                                    put("updatedAt", "2026-12-27T17:20:00.000Z")
                                },
                                revision = 1,
                                updatedAt = "2026-12-27T17:20:00.000Z",
                            ),
                        ),
                    )
                }
            }
            override suspend fun push(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                records: List<SyncPlaintextRecordDto>,
            ): SyncPushResult = SyncPushResult(accepted = records.size, cursor = 11L, skippedIds = emptyList())
        }
        val repo3 = CompanionRepository(
            scope = appScope,
            credentialStore = store3,
            cacheStore = cache3,
            api = NoOpCompanionApi(),
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = syncApi3,
        )
        repo3.syncCloudVaultNow()
        appScope.runCurrent()

        // Sign out of Account A and immediately activate Account B with key sync ON.
        repo3.signOutCloudAccount()
        repo3.activateCloudPlan("PLAN-B-1234")
        appScope.advanceUntilIdle()
        repo3.connectCloudSyncVault(keyB)
        appScope.advanceUntilIdle()
        repo3.setCloudSyncProviderKeys(true)
        appScope.advanceUntilIdle()

        // NOW release Account A's stale delayed response!
        pullAGate.complete(
            SyncPullResult(
                nextCursor = 99L,
                records = listOf(
                    SyncPlaintextRecordDto(
                        id = "conv_a_leak",
                        kind = "conversation_delta",
                        payload = buildJsonObject {
                            put("title", "Account A Leak")
                            put("messages", buildJsonArray {
                                add(buildJsonObject { put("role", "user"); put("content", "Should never appear in B") })
                            })
                        },
                        revision = 1,
                        updatedAt = "2026-12-27T17:25:00.000Z",
                    ),
                    SyncPlaintextRecordDto(
                        id = "provider_key_openai",
                        kind = "provider_key_vault",
                        payload = buildJsonObject {
                            put("schemaVersion", 1)
                            put("providerId", "openai")
                            put("apiKey", remoteOpenAiKey)
                            put("updatedAt", "2026-12-27T17:25:00.000Z")
                        },
                        revision = 1,
                        updatedAt = "2026-12-27T17:25:00.000Z",
                    ),
                ),
            ),
        )
        appScope.advanceUntilIdle()

        assertTrue(repo3.uiState.value.conversations.any { it.id == "conv_b" })
        assertFalse("Account A chat must never leak into Account B", repo3.uiState.value.conversations.any { it.id == "conv_a_leak" })
        assertEquals("Account B keys must not be contaminated by Account A", listOf("mistral"), repo3.uiState.value.configuredDirectProviders)

        // --- Scenario 4: Delayed failing pull after sign-out does not show stale error ---
        val pullErrGate = kotlinx.coroutines.CompletableDeferred<SyncPullResult>()
        val store4 = InMemoryCloudCredentialStore(
            CloudAccountVaultV1(
                deviceId = "dev_err",
                licenceToken = fakeLicenceToken("professional", "dev_err"),
                planId = "professional",
                planName = "Plus",
                recoveryKey = keyA,
                syncEnabled = true,
            ),
        )
        val syncApi4 = object : CloudSyncNetworkApi {
            override suspend fun pull(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                sinceCursor: Long,
            ): SyncPullResult = pullErrGate.await()
            override suspend fun push(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                records: List<SyncPlaintextRecordDto>,
            ): SyncPushResult = SyncPushResult(accepted = records.size, cursor = 1L, skippedIds = emptyList())
        }
        val repo4 = CompanionRepository(
            scope = appScope,
            credentialStore = store4,
            cacheStore = InMemoryCloudCacheStore(),
            api = NoOpCompanionApi(),
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = syncApi4,
        )
        repo4.syncCloudVaultNow()
        appScope.runCurrent()
        repo4.signOutCloudAccount()
        appScope.runCurrent()
        pullErrGate.completeExceptionally(java.io.IOException("Simulated delayed timeout"))
        appScope.advanceUntilIdle()
        assertNull("Delayed failure after sign-out must not set stale error", repo4.uiState.value.errorMessage)
        assertFalse(repo4.uiState.value.cloudSyncBusy)
    }

    @Test
    fun `Round 3 P0 Android per-identity cache isolation prevents old paid chats in Free Starter and preserves paired computer cache`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = TestScope(dispatcher)
        val keyA = CloudSyncCrypto.generateRecoveryKey()
        val cache = InMemoryCloudCacheStore()
        // Pre-populate an independently paired computer cache.
        cache.saveSnapshotForComputer(
            "mac-1",
            CachedSnapshot(
                hostName = "Office Mac",
                conversations = listOf(
                    ConversationSummaryDto(id = "mac_conv_1", title = "Office Mac Project", updatedAt = "2026-12-27T10:00:00Z"),
                ),
            ),
        )
        cache.saveConversationForComputer(
            "mac-1",
            ConversationDetailDto(
                id = "mac_conv_1",
                title = "Office Mac Project",
                updatedAt = "2026-12-27T10:00:00Z",
                messages = listOf(ChatMessageDto(id = "m1", role = "user", content = "Mac work", createdAt = "2026-12-27T10:00:00Z")),
            ),
        )

        val store = InMemoryCloudCredentialStore(
            CloudAccountVaultV1(
                deviceId = "dev_paid_1",
                licenceToken = fakeLicenceToken("professional", "dev_paid_1"),
                planId = "professional",
                planName = "Plus",
                recoveryKey = keyA,
                syncEnabled = true,
            ),
        )
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String): String =
                listOf("teyrinf1", "starter", "sig").joinToString(".")
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String): String =
                fakeLicenceToken("professional", deviceId)
            override suspend fun renewPlan(billingUrl: String, licence: String): String = licence
            override suspend fun streamReply(
                providerId: String,
                modelId: String,
                messages: List<DirectChatTurn>,
                systemPrompt: String?,
                billingUrl: String,
                authToken: String,
                onCallCreated: (Call) -> Unit,
                onDelta: (String) -> Unit,
            ): String = "Starter reply"
        }
        val fakeSync = object : CloudSyncNetworkApi {
            override suspend fun pull(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                sinceCursor: Long,
            ): SyncPullResult = SyncPullResult(
                nextCursor = 1L,
                records = listOf(
                    SyncPlaintextRecordDto(
                        id = "conv_old_paid",
                        kind = "conversation_delta",
                        payload = buildJsonObject {
                            put("title", "Old Paid Account Chat")
                            put("messages", buildJsonArray {
                                add(buildJsonObject { put("role", "user"); put("content", "Confidential paid note") })
                            })
                        },
                        revision = 1,
                        updatedAt = "2026-12-27T14:00:00.000Z",
                    ),
                ),
            )
            override suspend fun push(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                records: List<SyncPlaintextRecordDto>,
            ): SyncPushResult = SyncPushResult(accepted = records.size, cursor = 2L, skippedIds = emptyList())
        }

        val repo1 = CompanionRepository(
            scope = appScope,
            credentialStore = store,
            cacheStore = cache,
            api = NoOpCompanionApi(),
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = fakeSync,
        )
        repo1.syncCloudVaultNow()
        appScope.advanceUntilIdle()
        assertTrue(repo1.uiState.value.conversations.any { it.title == "Old Paid Account Chat" })

        // Sign out of Paid Account A -> clears ONLY Paid Account A's cloud scope, preserving mac-1!
        repo1.signOutCloudAccount()
        appScope.advanceUntilIdle()
        assertNotNull("Paired computer snapshot must remain intact", cache.loadSnapshotForComputer("mac-1"))
        assertNotNull("Paired computer conversation must remain intact", cache.loadConversationForComputer("mac-1", "mac_conv_1"))

        // Start a brand-new Free Starter session and cold-restart offline -> old paid chat MUST NOT appear!
        repo1.startFreeStarter()
        appScope.advanceUntilIdle()
        val repoStarterCold = CompanionRepository(
            scope = appScope,
            credentialStore = store,
            cacheStore = cache,
            api = NoOpCompanionApi(),
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = fakeSync,
        )
        assertTrue(repoStarterCold.uiState.value.freeStarterEnabled)
        assertTrue(
            "Old paid chat must never appear in a new Free Starter session",
            repoStarterCold.uiState.value.conversations.none { it.title == "Old Paid Account Chat" },
        )

        // Chat locally in Free Starter, then upgrade to Paid Plan in the same session -> starter chat preserved!
        repoStarterCold.sendMessage("My Starter Question")
        appScope.advanceUntilIdle()
        assertTrue(repoStarterCold.uiState.value.conversations.any { it.title.contains("My Starter Question") })
        repoStarterCold.activateCloudPlan("UPGRADE-1234")
        appScope.advanceUntilIdle()
        assertTrue(
            "Upgrading same session from Free Starter to Paid keeps starter chats",
            repoStarterCold.uiState.value.conversations.any { it.title.contains("My Starter Question") },
        )
    }

    @Test
    fun reviewPairedCloudLogout() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = TestScope(dispatcher)
        val keyA = CloudSyncCrypto.generateRecoveryKey()
        val keyB = CloudSyncCrypto.generateRecoveryKey()
        val nsA = CloudSyncCrypto.deriveSyncKeys(keyA).namespaceId
        val nsB = CloudSyncCrypto.deriveSyncKeys(keyB).namespaceId

        val creds = CompanionCredentials(
            serverUrl = "https://mac.local:8443",
            accessToken = "tok-mac",
            deviceId = "mac-r4",
            hostName = "Office Mac",
            fingerprint = "fp-mac",
        )
        val store = InMemoryCloudCredentialStore(
            CloudAccountVaultV1(deviceId = "dev_and_r4"),
        )
        store.saveCredentials(creds)
        val cache = InMemoryCloudCacheStore()

        var handoffRecoveryKey = keyA
        val pairedApi = object : NoOpCompanionApi() {
            override suspend fun bootstrap(creds: CompanionCredentials): BootstrapResponseDto = BootstrapResponseDto(
                protocolVersion = "1",
                hostName = "Office Mac",
                latestSeq = 5L,
                conversations = listOf(
                    ConversationSummaryDto(id = "conv_comp_only", title = "Computer Only Chat", updatedAt = "2026-12-27T10:00:00Z"),
                    ConversationSummaryDto(id = "conv_shared", title = "Shared Work Chat", updatedAt = "2026-12-27T10:30:00Z"),
                ),
                projects = listOf(
                    com.teyrin.companion.data.ProjectSummaryDto(id = "proj_mac", name = "Mac Project", updatedAt = "2026-12-27T10:00:00Z"),
                ),
            )
            override suspend fun getConversation(creds: CompanionCredentials, conversationId: String): ConversationDetailDto =
                ConversationDetailDto(
                    id = conversationId,
                    title = if (conversationId == "conv_shared") "Shared Work Chat" else "Computer Only Chat",
                    updatedAt = "2026-12-27T10:30:00Z",
                    messages = listOf(ChatMessageDto(id = "m_mac", role = "user", content = "From Office Mac", createdAt = "2026-12-27T10:30:00Z")),
                )
            override suspend fun requestCloudSyncHandoff(creds: CompanionCredentials): CloudSyncHandoffResponseDto =
                CloudSyncHandoffResponseDto(
                    activationCode = "HANDOFF-AND",
                    billingUrl = "https://billing.teyrin.app",
                    planId = "professional",
                    planName = "Plus",
                    recoveryKey = handoffRecoveryKey,
                    syncEnabled = true,
                    syncProviderKeys = false,
                    syncServiceUrl = "https://sync.teyrin.app",
                )
        }
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String): String =
                listOf("teyrinf1", "starter", "sig").joinToString(".")
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String): String =
                fakeLicenceToken("professional", deviceId)
            override suspend fun renewPlan(billingUrl: String, licence: String): String = licence
            override suspend fun streamReply(
                providerId: String,
                modelId: String,
                messages: List<DirectChatTurn>,
                systemPrompt: String?,
                billingUrl: String,
                authToken: String,
                onCallCreated: (Call) -> Unit,
                onDelta: (String) -> Unit,
            ): String = "ok"
        }

        val offlineNamespaces = mutableSetOf<String>()
        val pushedByNs = mutableMapOf<String, MutableList<SyncPlaintextRecordDto>>()
        val pullByNs = mapOf(
            nsA to listOf(
                SyncPlaintextRecordDto(
                    id = "conv_cloud_only",
                    kind = "conversation_delta",
                    payload = buildJsonObject {
                        put("title", "Cloud Only Secret Title")
                        put("messages", buildJsonArray {
                            add(buildJsonObject { put("role", "user"); put("content", "Only in cloud vault A") })
                        })
                    },
                    revision = 1,
                    updatedAt = "2026-12-27T11:00:00Z",
                ),
                SyncPlaintextRecordDto(
                    id = "conv_shared",
                    kind = "conversation_delta",
                    payload = buildJsonObject {
                        put("title", "Shared Work Chat")
                        put("messages", buildJsonArray {
                            add(buildJsonObject { put("role", "user"); put("content", "Shared body") })
                        })
                    },
                    revision = 1,
                    updatedAt = "2026-12-27T10:30:00Z",
                ),
            ),
            nsB to listOf(
                SyncPlaintextRecordDto(
                    id = "conv_b_only",
                    kind = "conversation_delta",
                    payload = buildJsonObject {
                        put("title", "Vault B Chat")
                        put("messages", buildJsonArray {
                            add(buildJsonObject { put("role", "user"); put("content", "Only in vault B") })
                        })
                    },
                    revision = 1,
                    updatedAt = "2026-12-27T12:00:00Z",
                ),
            ),
        )
        val syncApi = object : CloudSyncNetworkApi {
            override suspend fun pull(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                sinceCursor: Long,
            ): SyncPullResult {
                if (keys.namespaceId in offlineNamespaces) throw java.io.IOException("Vault offline")
                return SyncPullResult(
                    nextCursor = sinceCursor + 1,
                    records = if (sinceCursor == 0L) pullByNs[keys.namespaceId].orEmpty() else emptyList(),
                )
            }
            override suspend fun push(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                records: List<SyncPlaintextRecordDto>,
            ): SyncPushResult {
                if (keys.namespaceId in offlineNamespaces) throw java.io.IOException("Vault offline")
                pushedByNs.getOrPut(keys.namespaceId) { mutableListOf() }.addAll(records)
                return SyncPushResult(accepted = records.size, cursor = 10L, skippedIds = emptyList())
            }
        }

        val repo = CompanionRepository(
            scope = appScope,
            credentialStore = store,
            cacheStore = cache,
            api = pairedApi,
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = syncApi,
        )
        // Bootstrap paired computer history first, then import Vault A from paired computer.
        repo.start()
        appScope.advanceUntilIdle()
        repo.importCloudFromPairedComputer()
        appScope.advanceUntilIdle()

        assertTrue(repo.uiState.value.conversations.any { it.id == "conv_comp_only" })
        assertTrue(repo.uiState.value.conversations.any { it.id == "conv_shared" })
        assertTrue(repo.uiState.value.conversations.any { it.id == "conv_cloud_only" })
        // Paired computer scope MUST NEVER contain the cloud-only conversation!
        assertNull(
            "Cloud-only detail must never be written into the paired computer cache scope",
            cache.loadConversationForComputer("mac-r4", "conv_cloud_only"),
        )
        assertTrue(
            "Cloud-only title must never be written into the paired computer snapshot",
            cache.loadSnapshotForComputer("mac-r4")?.conversations.orEmpty().none { it.id == "conv_cloud_only" },
        )

        // 1. Vault transition check on Android: queue offline edit on Vault A -> import Vault B -> return to Vault A!
        offlineNamespaces.add(nsA)
        repo.renameConversation("conv_cloud_only", "Vault A Offline Edit")
        appScope.advanceUntilIdle()
        assertEquals(1, store.loadCloudAccount().pendingSyncByVault[nsA]?.size)

        // Explicit pre-upload vault-mismatch guard rejects Vault A record for Vault B!
        val mismatched = store.loadCloudAccount().pendingSyncByVault[nsA].orEmpty()
        assertTrue(runCatching { repo.validatePendingBatch(mismatched, nsB, store.loadCloudAccount().deviceId) }.isFailure)

        // Switch via paired computer handoff to Vault B while Vault A is offline.
        handoffRecoveryKey = keyB
        repo.importCloudFromPairedComputer()
        appScope.advanceUntilIdle()
        assertTrue("Vault B must receive zero Vault A edits", pushedByNs[nsB].orEmpty().isEmpty())
        assertTrue(repo.uiState.value.conversations.none { it.id == "conv_cloud_only" })
        assertTrue(repo.uiState.value.conversations.any { it.id == "conv_b_only" })
        assertTrue(repo.uiState.value.conversations.any { it.id == "conv_comp_only" })
        assertTrue(repo.uiState.value.conversations.any { it.id == "conv_shared" })

        // Return to Vault A with Vault A online -> recovers original offline edit EXACTLY ONCE!
        offlineNamespaces.remove(nsA)
        repo.connectCloudSyncVault(keyA)
        appScope.advanceUntilIdle()
        assertEquals(1, pushedByNs[nsA]?.size)
        assertEquals("conv_cloud_only", pushedByNs[nsA]?.first()?.id)
        assertEquals("Vault A Offline Edit", (pushedByNs[nsA]?.first()?.payload?.get("title") as? JsonPrimitive)?.contentOrNull)
        repo.syncCloudVaultNow()
        appScope.advanceUntilIdle()
        assertEquals("Second sync must not duplicate recovered edit", 1, pushedByNs[nsA]?.size)

        // 2. Finding 3: Open the cloud-only chat, then sign out of Cloud Account while keeping computer paired!
        repo.openConversation("conv_cloud_only")
        appScope.advanceUntilIdle()
        val prevCloudScope = "cloud_acct_${store.loadCloudAccount().deviceId}"
        repo.signOutCloudAccount()
        appScope.advanceUntilIdle()

        assertTrue(
            "Cloud-only title must disappear immediately on paired sign-out",
            repo.uiState.value.conversations.none { it.id == "conv_cloud_only" },
        )
        assertTrue("Active cloud-only chat must close immediately", repo.uiState.value.activeConversationId != "conv_cloud_only")
        assertNull(cache.loadConversationForComputer("mac-r4", "conv_cloud_only"))
        assertNull(cache.loadConversationForComputer(prevCloudScope, "conv_cloud_only"))
        assertTrue("Computer-only control chat must remain", repo.uiState.value.conversations.any { it.id == "conv_comp_only" })
        assertTrue("Shared control chat must remain", repo.uiState.value.conversations.any { it.id == "conv_shared" })

        // 3. Cold offline restart of CompanionRepository while paired -> cloud-only chat stays GONE, computer controls persist!
        val offlineRepo = CompanionRepository(
            scope = appScope,
            credentialStore = store,
            cacheStore = cache,
            api = pairedApi,
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = syncApi,
        )
        assertTrue(
            "Cloud-only title must NOT reappear on offline restart after paired sign-out",
            offlineRepo.uiState.value.conversations.none { it.id == "conv_cloud_only" },
        )
        assertTrue(offlineRepo.uiState.value.conversations.any { it.id == "conv_comp_only" })
        assertTrue(offlineRepo.uiState.value.conversations.any { it.id == "conv_shared" })
    }

    @Test
    fun `Round 4 P0 shared chat clears Vault A text on sign-out, manual and handoff switch to Vault B, cold restart, and strips fake cite markers`() = runTest {
        val appScope = TestScope(StandardTestDispatcher(testScheduler))
        val keyA = CloudSyncCrypto.generateRecoveryKey()
        val keyB = CloudSyncCrypto.generateRecoveryKey()
        val nsA = CloudSyncCrypto.deriveSyncKeys(keyA).namespaceId
        val nsB = CloudSyncCrypto.deriveSyncKeys(keyB).namespaceId
        val vaultAMarker = "VAULT_A_ONLY_MARKER_42"

        val creds = CompanionCredentials(
            serverUrl = "https://mac.local:8443",
            accessToken = "tok-r4s",
            deviceId = "mac-r4s",
            hostName = "Office Mac",
            fingerprint = "fp-mac",
        )
        val store = InMemoryCloudCredentialStore(
            CloudAccountVaultV1(
                deviceId = "dev_and_r4s",
                licenceToken = fakeLicenceToken("professional", "dev_and_r4s"),
                planId = "professional",
                planName = "Plus",
                recoveryKey = keyA,
                syncEnabled = true,
                preferCloudChat = true,
            ),
        )
        store.saveCredentials(creds)
        val cache = InMemoryCloudCacheStore()
        var failComputerConversation = true
        var handoffRecoveryKey = keyB

        val pairedApi = object : NoOpCompanionApi() {
            override suspend fun bootstrap(creds: CompanionCredentials): BootstrapResponseDto = BootstrapResponseDto(
                protocolVersion = "1",
                hostName = "Office Mac",
                latestSeq = 5L,
                conversations = listOf(
                    ConversationSummaryDto(id = "conv_comp_only", title = "Computer Only Chat", updatedAt = "2026-12-27T10:00:00Z"),
                    ConversationSummaryDto(id = "conv_shared", title = "Shared Work Chat", updatedAt = "2026-12-27T10:30:00Z"),
                ),
            )
            override suspend fun getConversation(creds: CompanionCredentials, conversationId: String): ConversationDetailDto {
                if (failComputerConversation) throw java.io.IOException("Computer offline")
                return ConversationDetailDto(
                    id = conversationId,
                    title = "Shared Work Chat",
                    updatedAt = "2026-12-27T10:30:00Z",
                    messages = listOf(ChatMessageDto(id = "m_mac", role = "user", content = "CONFIRMED_MAC_ONLY_MESSAGE", createdAt = "2026-12-27T10:30:00Z")),
                )
            }
            override suspend fun requestCloudSyncHandoff(creds: CompanionCredentials): CloudSyncHandoffResponseDto =
                CloudSyncHandoffResponseDto(
                    activationCode = "HANDOFF-B",
                    billingUrl = "https://billing.teyrin.app",
                    planId = "professional",
                    planName = "Plus",
                    recoveryKey = handoffRecoveryKey,
                    syncEnabled = true,
                    syncProviderKeys = false,
                    syncServiceUrl = "https://sync.teyrin.app",
                )
        }
        val recordedMessages = mutableListOf<List<DirectChatTurn>>()
        val recordedSystemPrompts = mutableListOf<String>()
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String): String =
                listOf("teyrinf1", "starter", "sig").joinToString(".")
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String): String =
                fakeLicenceToken("professional", deviceId)
            override suspend fun renewPlan(billingUrl: String, licence: String): String = licence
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
                recordedMessages.add(messages)
                recordedSystemPrompts.add(systemPrompt.orEmpty())
                val reply = "Clean answer[[cite:web_fake1]] with no dead chips."
                onDelta(reply)
                return reply
            }
        }
        val offlineNamespaces = mutableSetOf<String>()
        val pushedByNs = mutableMapOf<String, MutableList<SyncPlaintextRecordDto>>()
        val pullByNs = mapOf(
            nsA to listOf(
                SyncPlaintextRecordDto(
                    id = "conv_shared",
                    kind = "conversation_delta",
                    payload = buildJsonObject {
                        put("title", "Shared Work Chat")
                        put("messages", buildJsonArray {
                            add(buildJsonObject {
                                put("role", "user")
                                put("content", "Vault A prompt $vaultAMarker [[cite:web_old]]")
                            })
                        })
                    },
                    revision = 1,
                    updatedAt = "2026-12-27T11:00:00Z",
                ),
                SyncPlaintextRecordDto(
                    id = "conv_a_only",
                    kind = "conversation_delta",
                    payload = buildJsonObject {
                        put("title", "Vault A Private")
                        put("messages", buildJsonArray {
                            add(buildJsonObject { put("role", "user"); put("content", vaultAMarker) })
                        })
                    },
                    revision = 1,
                    updatedAt = "2026-12-27T11:05:00Z",
                ),
            ),
            nsB to emptyList(),
        )
        val syncApi = object : CloudSyncNetworkApi {
            override suspend fun pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Long): SyncPullResult {
                if (keys.namespaceId in offlineNamespaces) throw java.io.IOException("Vault offline")
                return SyncPullResult(nextCursor = sinceCursor + 1, records = if (sinceCursor == 0L) pullByNs[keys.namespaceId].orEmpty() else emptyList())
            }
            override suspend fun push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: List<SyncPlaintextRecordDto>): SyncPushResult {
                if (keys.namespaceId in offlineNamespaces) throw java.io.IOException("Vault offline")
                pushedByNs.getOrPut(keys.namespaceId) { mutableListOf() }.addAll(records)
                return SyncPushResult(accepted = records.size, cursor = 10L, skippedIds = emptyList())
            }
        }

        val repo = CompanionRepository(
            scope = appScope,
            credentialStore = store,
            cacheStore = cache,
            api = pairedApi,
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = syncApi,
        )
        repo.start()
        appScope.advanceUntilIdle()
        repo.syncCloudVaultNow()
        appScope.advanceUntilIdle()

        // Case 1a: Open shared chat (computer offline -> shows Vault A text), then sign out -> cleared + reconnect prompt!
        repo.openConversation("conv_shared")
        appScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.activeMessages.any { it.content.contains(vaultAMarker) })
        repo.signOutCloudAccount()
        appScope.advanceUntilIdle()
        assertEquals("conv_shared", repo.uiState.value.activeConversationId)
        assertTrue("Shared chat must clear Vault A text on sign-out", repo.uiState.value.activeMessages.isEmpty())
        assertTrue(!repo.uiState.value.activeTranscriptReconnectPrompt.isNullOrBlank())
        assertTrue(repo.uiState.value.conversations.any { it.id == "conv_comp_only" })

        // Case 1b: When computer-confirmed detail IS available, sign-out restores ONLY computer-confirmed message.
        failComputerConversation = false
        repo.openConversation("conv_shared")
        appScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.activeMessages.any { it.content.contains("CONFIRMED_MAC_ONLY_MESSAGE") })
        store.saveCloudAccount(
            CloudAccountVaultV1(
                deviceId = "dev_and_r4s2",
                licenceToken = fakeLicenceToken("professional", "dev_and_r4s2"),
                planId = "professional",
                planName = "Plus",
                recoveryKey = keyA,
                syncEnabled = true,
                preferCloudChat = true,
            ),
        )
        repo.signOutCloudAccount()
        appScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.activeMessages.any { it.content.contains("CONFIRMED_MAC_ONLY_MESSAGE") })
        assertTrue(repo.uiState.value.activeMessages.none { it.content.contains(vaultAMarker) })

        // Case 2 + 3 + 4: Manual switch A -> B clears Vault A text; next send & Vault B upload exclude Vault A text & cite markers!
        failComputerConversation = true
        val cache2 = InMemoryCloudCacheStore()
        val store2 = InMemoryCloudCredentialStore(
            CloudAccountVaultV1(
                deviceId = "dev_and_r4s3",
                licenceToken = fakeLicenceToken("professional", "dev_and_r4s3"),
                planId = "professional",
                planName = "Plus",
                recoveryKey = keyA,
                syncEnabled = true,
                preferCloudChat = true,
            ),
        )
        store2.saveCredentials(creds)
        val repo2 = CompanionRepository(
            scope = appScope,
            credentialStore = store2,
            cacheStore = cache2,
            api = pairedApi,
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = syncApi,
        )
        repo2.start()
        appScope.advanceUntilIdle()
        repo2.syncCloudVaultNow()
        appScope.advanceUntilIdle()
        repo2.openConversation("conv_shared")
        appScope.advanceUntilIdle()
        assertTrue(repo2.uiState.value.activeMessages.any { it.content.contains(vaultAMarker) })

        // Queue offline edit in Vault A.
        offlineNamespaces.add(nsA)
        repo2.renameConversation("conv_a_only", "Vault A Offline Edit")
        appScope.advanceUntilIdle()

        // Manual switch to Vault B clears open shared transcript!
        repo2.connectCloudSyncVault(keyB)
        appScope.advanceUntilIdle()
        assertEquals("conv_shared", repo2.uiState.value.activeConversationId)
        assertTrue("Manual switch A -> B must clear Vault A text", repo2.uiState.value.activeMessages.isEmpty())
        assertTrue(!repo2.uiState.value.activeTranscriptReconnectPrompt.isNullOrBlank())

        repo2.sendMessage("New question in Vault B")
        appScope.advanceUntilIdle()
        val sent1 = recordedMessages.last()
        assertTrue("Vault A text must never reach model", sent1.none { it.content.contains(vaultAMarker) })
        assertTrue("History must strip cite markers", sent1.none { it.content.contains("[[cite:") })
        assertTrue(repo2.uiState.value.activeMessages.none { it.content.contains("[[cite:") || it.content.contains(vaultAMarker) })
        assertTrue(recordedSystemPrompts.last().contains("never emit [[cite:...]]"))
        assertTrue(
            "Vault B upload must exclude Vault A text",
            pushedByNs[nsB].orEmpty().none { it.payload.toString().contains(vaultAMarker) },
        )

        // Return to Vault A -> queued offline edit recovers exactly once; paired handoff switch to Vault B clears shared chat!
        offlineNamespaces.remove(nsA)
        repo2.connectCloudSyncVault(keyA)
        appScope.advanceUntilIdle()
        val recoveredA = pushedByNs[nsA].orEmpty().filter { it.id == "conv_a_only" }
        assertEquals("Queued Vault A edit must recover exactly once", 1, recoveredA.size)
        repo2.openConversation("conv_shared")
        appScope.advanceUntilIdle()
        handoffRecoveryKey = keyB
        repo2.importCloudFromPairedComputer()
        appScope.advanceUntilIdle()
        assertTrue("Handoff switch A -> B must clear Vault A text", repo2.uiState.value.activeMessages.isEmpty())

        // Cold restart in Vault B -> reopen conv_shared & send follow-up -> still zero Vault A text!
        val coldRepo = CompanionRepository(
            scope = appScope,
            credentialStore = store2,
            cacheStore = cache2,
            api = pairedApi,
            socket = NoOpCompanionSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = syncApi,
        )
        coldRepo.openConversation("conv_shared")
        appScope.advanceUntilIdle()
        coldRepo.sendMessage("Post-restart Vault B follow-up")
        appScope.advanceUntilIdle()
        assertTrue(recordedMessages.last().none { it.content.contains(vaultAMarker) })
        assertTrue(pushedByNs[nsB].orEmpty().none { it.payload.toString().contains(vaultAMarker) })
    }

    @Test
    fun `Round 5 P0 streamed computer reply never promotes earlier Vault A messages on sign-out, manual switch, mid-reply switch, handoff, or restart`() = runTest {
        val appScope = TestScope(StandardTestDispatcher(testScheduler))
        val keyA = CloudSyncCrypto.generateRecoveryKey()
        val keyB = CloudSyncCrypto.generateRecoveryKey()
        val nsA = CloudSyncCrypto.deriveSyncKeys(keyA).namespaceId
        val nsB = CloudSyncCrypto.deriveSyncKeys(keyB).namespaceId
        val vaultAStreamMarker = "VAULT_A_STREAM_MARKER_77"
        val creds = CompanionCredentials(
            serverUrl = "https://mac.local:8443",
            accessToken = "tok-r5",
            deviceId = "mac-r5",
            hostName = "Office Mac",
            fingerprint = "fp-mac",
        )

        class EmitterSocket : CompanionSocket {
            private var listener: ((com.teyrin.companion.data.WsEnvelopeDto) -> Unit)? = null
            private var seq = 10L
            override fun connect(
                credentials: CompanionCredentials,
                lastSeqProvider: () -> Long,
                onStateChanged: (com.teyrin.companion.data.ConnectionState) -> Unit,
                onEvent: (com.teyrin.companion.data.WsEnvelopeDto) -> Unit,
            ) {
                listener = onEvent
                onStateChanged(com.teyrin.companion.data.ConnectionState.CONNECTED)
            }
            override fun disconnect() { listener = null }
            fun emitReply(convId: String, runId: String, text: String, finish: Boolean = true) {
                val cb = listener ?: return
                cb(
                    com.teyrin.companion.data.WsEnvelopeDto(
                        seq = ++seq,
                        type = "chat.run_started",
                        payload = buildJsonObject {
                            put("conversationId", convId)
                            put("runId", runId)
                        },
                    ),
                )
                cb(
                    com.teyrin.companion.data.WsEnvelopeDto(
                        seq = ++seq,
                        type = "chat.event",
                        payload = buildJsonObject {
                            put("conversationId", convId)
                            put("runId", runId)
                            put("chatEvent", buildJsonObject {
                                put("type", "chat.delta")
                                put("content", text)
                            })
                        },
                    ),
                )
                if (finish) emitFinish(convId, runId)
            }
            fun emitFinish(convId: String, runId: String) {
                val cb = listener ?: return
                cb(
                    com.teyrin.companion.data.WsEnvelopeDto(
                        seq = ++seq,
                        type = "chat.event",
                        payload = buildJsonObject {
                            put("conversationId", convId)
                            put("runId", runId)
                            put("chatEvent", buildJsonObject { put("type", "chat.completed") })
                        },
                    ),
                )
                cb(
                    com.teyrin.companion.data.WsEnvelopeDto(
                        seq = ++seq,
                        type = "chat.run_finished",
                        payload = buildJsonObject {
                            put("conversationId", convId)
                            put("runId", runId)
                        },
                    ),
                )
            }
        }

        var failConversation = true
        val pairedApi = object : NoOpCompanionApi() {
            override suspend fun bootstrap(creds: CompanionCredentials): BootstrapResponseDto = BootstrapResponseDto(
                protocolVersion = "1",
                hostName = "Office Mac",
                latestSeq = 5L,
                conversations = listOf(
                    ConversationSummaryDto(id = "conv_shared", title = "Shared Work Chat", updatedAt = "2026-12-28T08:00:00Z"),
                ),
            )
            override suspend fun getConversation(creds: CompanionCredentials, conversationId: String): ConversationDetailDto {
                if (failConversation) throw java.io.IOException("Computer history unavailable")
                return ConversationDetailDto(
                    id = conversationId,
                    title = "Shared Work Chat",
                    updatedAt = "2026-12-28T08:00:00Z",
                    messages = listOf(
                        ChatMessageDto(id = "cm_verified", role = "user", content = "VERIFIED_COMPUTER_HISTORY_99", createdAt = "2026-12-28T08:00:00Z"),
                    ),
                )
            }
            override suspend fun requestCloudSyncHandoff(creds: CompanionCredentials): CloudSyncHandoffResponseDto =
                CloudSyncHandoffResponseDto(
                    activationCode = "HANDOFF-R5-B",
                    billingUrl = "https://billing.teyrin.app",
                    planId = "professional",
                    planName = "Plus",
                    recoveryKey = keyB,
                    syncEnabled = true,
                    syncProviderKeys = false,
                    syncServiceUrl = "https://sync.teyrin.app",
                )
        }
        val recordedMessages = mutableListOf<List<DirectChatTurn>>()
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String): String =
                listOf("teyrinf1", "starter", "sig").joinToString(".")
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String): String =
                fakeLicenceToken("professional", deviceId)
            override suspend fun renewPlan(billingUrl: String, licence: String): String = licence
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
                recordedMessages.add(messages)
                val reply = "Fresh Vault B reply"
                onDelta(reply)
                return reply
            }
        }
        val pushedByNs = mutableMapOf<String, MutableList<SyncPlaintextRecordDto>>()
        val pullByNs = mapOf(
            nsA to listOf(
                SyncPlaintextRecordDto(
                    id = "conv_shared",
                    kind = "conversation_delta",
                    payload = buildJsonObject {
                        put("title", "Shared Work Chat")
                        put("messages", buildJsonArray {
                            add(buildJsonObject {
                                put("role", "user")
                                put("content", "Vault A history $vaultAStreamMarker")
                            })
                        })
                    },
                    revision = 1,
                    updatedAt = "2026-12-28T08:05:00Z",
                ),
            ),
            nsB to emptyList(),
        )
        val syncApi = object : CloudSyncNetworkApi {
            override suspend fun pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Long): SyncPullResult =
                SyncPullResult(nextCursor = sinceCursor + 1, records = if (sinceCursor == 0L) pullByNs[keys.namespaceId].orEmpty() else emptyList())
            override suspend fun push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: List<SyncPlaintextRecordDto>): SyncPushResult {
                pushedByNs.getOrPut(keys.namespaceId) { mutableListOf() }.addAll(records)
                return SyncPushResult(accepted = records.size, cursor = 10L, skippedIds = emptyList())
            }
        }

        fun makeRepo(devId: String, socket: EmitterSocket, cache: InMemoryCloudCacheStore, store: InMemoryCloudCredentialStore): CompanionRepository {
            store.saveCredentials(creds)
            store.saveCloudAccount(
                CloudAccountVaultV1(
                    deviceId = devId,
                    licenceToken = fakeLicenceToken("professional", devId),
                    planId = "professional",
                    planName = "Plus",
                    recoveryKey = keyA,
                    syncEnabled = true,
                    preferCloudChat = true,
                ),
            )
            return CompanionRepository(
                scope = appScope,
                credentialStore = store,
                cacheStore = cache,
                api = pairedApi,
                socket = socket,
                cacheDir = File(System.getProperty("java.io.tmpdir")),
                directAi = fakeDirect,
                cloudSyncApi = syncApi,
            )
        }

        // Case 1: Sign-out after streamed computer reply clears Vault A text while keeping computer reply clean.
        val sock1 = EmitterSocket()
        val repo1 = makeRepo("dev_r5_and_1", sock1, InMemoryCloudCacheStore(), InMemoryCloudCredentialStore())
        repo1.start()
        appScope.advanceUntilIdle()
        repo1.syncCloudVaultNow()
        appScope.advanceUntilIdle()
        repo1.openConversation("conv_shared")
        appScope.advanceUntilIdle()
        assertTrue(repo1.uiState.value.activeMessages.any { it.content.contains(vaultAStreamMarker) })
        sock1.emitReply("conv_shared", "run_r5_1", "Computer reply 1")
        appScope.advanceUntilIdle()
        assertTrue(repo1.uiState.value.activeMessages.any { it.content.contains("Computer reply 1") })
        repo1.signOutCloudAccount()
        appScope.advanceUntilIdle()
        assertTrue("Vault A text must disappear on sign-out after streamed reply", repo1.uiState.value.activeMessages.none { it.content.contains(vaultAStreamMarker) })
        assertTrue(repo1.uiState.value.activeMessages.any { it.content.contains("Computer reply 1") })

        // Case 2: Mid-reply manual switch A -> B removes Vault A text; fresh send & Vault B upload contain zero Vault A text.
        val sock2 = EmitterSocket()
        val repo2 = makeRepo("dev_r5_and_2", sock2, InMemoryCloudCacheStore(), InMemoryCloudCredentialStore())
        repo2.start()
        appScope.advanceUntilIdle()
        repo2.syncCloudVaultNow()
        appScope.advanceUntilIdle()
        repo2.openConversation("conv_shared")
        appScope.advanceUntilIdle()
        sock2.emitReply("conv_shared", "run_r5_2", "Computer partial reply", finish = false)
        appScope.advanceUntilIdle()
        repo2.connectCloudSyncVault(keyB)
        appScope.advanceUntilIdle()
        assertTrue("Mid-reply switch A -> B must remove Vault A text", repo2.uiState.value.activeMessages.none { it.content.contains(vaultAStreamMarker) })
        sock2.emitFinish("conv_shared", "run_r5_2")
        appScope.advanceUntilIdle()
        repo2.sendMessage("New Vault B question after mid-reply switch")
        appScope.advanceUntilIdle()
        assertEquals("Fresh Vault B AI request must proceed", 1, recordedMessages.size)
        assertEquals("Fresh Vault B upload must proceed", 1, pushedByNs[nsB].orEmpty().size)
        assertTrue(recordedMessages.last().none { it.content.contains(vaultAStreamMarker) })
        assertTrue(pushedByNs[nsB].orEmpty().none { it.payload.toString().contains(vaultAStreamMarker) })

        // Case 3: Pairing handoff A -> B after streamed reply + cold restart -> zero Vault A text.
        val sock3 = EmitterSocket()
        val cache3 = InMemoryCloudCacheStore()
        val store3 = InMemoryCloudCredentialStore()
        val repo3 = makeRepo("dev_r5_and_3", sock3, cache3, store3)
        repo3.start()
        appScope.advanceUntilIdle()
        repo3.syncCloudVaultNow()
        appScope.advanceUntilIdle()
        repo3.openConversation("conv_shared")
        appScope.advanceUntilIdle()
        sock3.emitReply("conv_shared", "run_r5_3", "Computer reply 3")
        appScope.advanceUntilIdle()
        repo3.importCloudFromPairedComputer()
        appScope.advanceUntilIdle()
        assertTrue(repo3.uiState.value.activeMessages.none { it.content.contains(vaultAStreamMarker) })
        val cold3 = CompanionRepository(
            scope = appScope,
            credentialStore = store3,
            cacheStore = cache3,
            api = pairedApi,
            socket = EmitterSocket(),
            cacheDir = File(System.getProperty("java.io.tmpdir")),
            directAi = fakeDirect,
            cloudSyncApi = syncApi,
        )
        cold3.openConversation("conv_shared")
        appScope.advanceUntilIdle()
        cold3.sendMessage("Post-restart Vault B check")
        appScope.advanceUntilIdle()
        assertTrue(recordedMessages.last().none { it.content.contains(vaultAStreamMarker) })
        assertTrue(pushedByNs[nsB].orEmpty().none { it.payload.toString().contains(vaultAStreamMarker) })

        // Case 4: Positive control — verified computer-backed history remains available across sign-out.
        failConversation = false
        val sock4 = EmitterSocket()
        val repo4 = makeRepo("dev_r5_and_4", sock4, InMemoryCloudCacheStore(), InMemoryCloudCredentialStore())
        repo4.start()
        appScope.advanceUntilIdle()
        repo4.syncCloudVaultNow()
        appScope.advanceUntilIdle()
        repo4.openConversation("conv_shared")
        appScope.advanceUntilIdle()
        sock4.emitReply("conv_shared", "run_r5_4", "Verified computer reply 4")
        appScope.advanceUntilIdle()
        repo4.signOutCloudAccount()
        appScope.advanceUntilIdle()
        assertTrue(repo4.uiState.value.activeMessages.any { it.content.contains("VERIFIED_COMPUTER_HISTORY_99") })
        assertTrue(repo4.uiState.value.activeMessages.none { it.content.contains(vaultAStreamMarker) })
    }


    private class InMemoryCloudCredentialStore(
        private var cloudAccount: CloudAccountVaultV1 = CloudAccountVaultV1(),
    ) : CompanionCredentialStore {
        private var creds: CompanionCredentials? = null
        private var prefs = CompanionPreferences()
        override fun loadCredentials(): CompanionCredentials? = creds
        override fun saveCredentials(credentials: CompanionCredentials) { creds = credentials }
        override fun clearCredentials() { creds = null }
        override fun loadCloudAccount(): CloudAccountVaultV1 = cloudAccount
        override fun saveCloudAccount(account: CloudAccountVaultV1) { cloudAccount = account }
        override fun clearCloudAccount() { cloudAccount = CloudAccountVaultV1() }
        override fun loadPreferences(): CompanionPreferences = prefs
        override fun savePreferences(preferences: CompanionPreferences) { prefs = preferences }
    }

    private class InMemoryCloudCacheStore : CompanionCacheStore {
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
        override fun clearComputerData(computerId: String) {
            snapshots.remove(computerId)
            seqs.remove(computerId)
            conversations.keys.removeAll { it.startsWith("$computerId:") }
            outbox.removeAll { it.computerId == computerId }
        }
        override fun clearAll() {
            snapshots.clear()
            conversations.clear()
            seqs.clear()
            outbox.clear()
        }
    }

    private class NoOpCompanionSocket : CompanionSocket {
        override fun connect(
            credentials: CompanionCredentials,
            lastSeqProvider: () -> Long,
            onStateChanged: (com.teyrin.companion.data.ConnectionState) -> Unit,
            onEvent: (com.teyrin.companion.data.WsEnvelopeDto) -> Unit,
        ) {}
        override fun disconnect() {}
    }

    private open class NoOpCompanionApi : CompanionApi {
        override suspend fun pair(serverUrl: String, fingerprint: String, request: PairRequestDto): PairResponseDto = throw UnsupportedOperationException()
        override suspend fun bootstrap(creds: CompanionCredentials): BootstrapResponseDto = throw UnsupportedOperationException()
        override suspend fun listModels(creds: CompanionCredentials): List<ModelOptionDto> = emptyList()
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
        override suspend fun selectProject(creds: CompanionCredentials, projectId: String): ProjectsResponseDto = throw UnsupportedOperationException()
        override suspend fun listCodeWorkspaces(creds: CompanionCredentials): CodeWorkspacesResponseDto = throw UnsupportedOperationException()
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
