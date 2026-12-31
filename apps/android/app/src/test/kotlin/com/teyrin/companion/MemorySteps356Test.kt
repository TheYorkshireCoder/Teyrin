package com.teyrin.companion

import com.teyrin.companion.data.CloudAccountVaultV1
import com.teyrin.companion.data.CloudSyncCrypto
import com.teyrin.companion.data.CloudSyncNetworkApi
import com.teyrin.companion.data.CompanionApi
import com.teyrin.companion.data.CompanionCacheStore
import com.teyrin.companion.data.CompanionCredentialStore
import com.teyrin.companion.data.CompanionCredentials
import com.teyrin.companion.data.CompanionMemorySyncApplyResponseDto
import com.teyrin.companion.data.CompanionMemorySyncRequestDto
import com.teyrin.companion.data.CompanionMemorySyncResponseDto
import com.teyrin.companion.data.CompanionMemoryUndoRequestDto
import com.teyrin.companion.data.CompanionMemoryUndoResponseDto
import com.teyrin.companion.data.CompanionPreferences
import com.teyrin.companion.data.CompanionRepository
import com.teyrin.companion.data.CompanionSocket
import com.teyrin.companion.data.CompanionSyncMemoryItemDto
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.ConversationDetailDto
import com.teyrin.companion.data.DerivedSyncKeys
import com.teyrin.companion.data.DirectAiGateway
import com.teyrin.companion.data.DirectChatTurn
import com.teyrin.companion.data.DirectModelStepResult
import com.teyrin.companion.data.DirectToolDefinition
import com.teyrin.companion.data.ExistingMemoryFactRef
import com.teyrin.companion.data.MemoryExtractionPolicy
import com.teyrin.companion.data.MemoryOperationType
import com.teyrin.companion.data.MemorySavePolicy
import com.teyrin.companion.data.MobileCloudResearch
import com.teyrin.companion.data.OutboxItem
import com.teyrin.companion.data.PersonalMemoryEntryV1
import com.teyrin.companion.data.SyncPlaintextRecordDto
import com.teyrin.companion.data.WsEnvelopeDto
import java.io.File
import java.time.Instant
import java.time.LocalDate
import java.util.Base64
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Call
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class MemorySteps356Test {

    private val json = Json { ignoreUnknownKeys = true }

    private fun loadFixtureFile(): File {
        val candidates = listOf(
            File("../../packages/contracts/fixtures/memory-steps-3-6-cases.json"),
            File("../../../packages/contracts/fixtures/memory-steps-3-6-cases.json"),
            File("packages/contracts/fixtures/memory-steps-3-6-cases.json"),
        )
        return candidates.firstOrNull { it.exists() }
            ?: error("Could not locate memory-steps-3-6-cases.json from ${File(".").absolutePath}")
    }

    @Test
    fun `fixture cases match MemoryExtractionPolicy rules for never_save, ask_first, auto_save, sentences35, and temporal dates`() {
        val root = json.parseToJsonElement(loadFixtureFile().readText()).jsonObject
        val refDate = LocalDate.parse(root["referenceDate"]!!.jsonPrimitive.content)

        // 1. Hard never_save (even with "Remember that...")
        for (elem in root["neverSaveCases"]!!.jsonArray) {
            val obj = elem.jsonObject
            val id = obj["id"]!!.jsonPrimitive.content
            val text = obj["text"]!!.jsonPrimitive.content
            val userPrompt = obj["userPrompt"]!!.jsonPrimitive.content
            val decision = MemoryExtractionPolicy.classifyMemorySavePolicy(text, userPrompt)
            assertEquals("Expected never_save for $id ($text): ${decision.reason}", MemorySavePolicy.NEVER_SAVE, decision.policy)
            assertTrue("Reason should be plain English for $id", decision.reason.isNotBlank())
        }

        // 2. Sensitive cases -> ask_first (for user and others)
        for (elem in root["sensitiveCases"]!!.jsonArray) {
            val obj = elem.jsonObject
            val id = obj["id"]!!.jsonPrimitive.content
            val text = obj["text"]!!.jsonPrimitive.content
            val userPrompt = obj["userPrompt"]!!.jsonPrimitive.content
            val decision = MemoryExtractionPolicy.classifyMemorySavePolicy(text, userPrompt)
            assertEquals("Expected ask_first for $id ($text): ${decision.reason}", MemorySavePolicy.ASK_FIRST, decision.policy)
        }

        // 3. Explicit "remember that..." overrides ask_first (but never never_save)
        for (elem in root["explicitRememberSensitiveCases"]!!.jsonArray) {
            val obj = elem.jsonObject
            val id = obj["id"]!!.jsonPrimitive.content
            val text = obj["text"]!!.jsonPrimitive.content
            val userPrompt = obj["userPrompt"]!!.jsonPrimitive.content
            val decision = MemoryExtractionPolicy.classifyMemorySavePolicy(text, userPrompt)
            assertEquals("Expected auto_save for explicit $id ($userPrompt): ${decision.reason}", MemorySavePolicy.AUTO_SAVE, decision.policy)
        }

        // 4. Clear everyday durable facts -> auto_save
        for (elem in root["clearAutoSaveCases"]!!.jsonArray) {
            val obj = elem.jsonObject
            val id = obj["id"]!!.jsonPrimitive.content
            val text = obj["text"]!!.jsonPrimitive.content
            val userPrompt = obj["userPrompt"]!!.jsonPrimitive.content
            val decision = MemoryExtractionPolicy.classifyMemorySavePolicy(text, userPrompt)
            assertEquals("Expected auto_save for $id ($text): ${decision.reason}", MemorySavePolicy.AUTO_SAVE, decision.policy)
        }

        // 5. 35 sentences (27 durable facts + 8 throwaway remarks)
        val sentences35 = root["sentences35"]!!.jsonArray
        assertEquals(35, sentences35.size)
        for (elem in sentences35) {
            val obj = elem.jsonObject
            val id = obj["id"]!!.jsonPrimitive.content
            val text = obj["text"]!!.jsonPrimitive.content
            val isThrowaway = obj["isThrowaway"]!!.jsonPrimitive.content.toBoolean()
            if (isThrowaway) {
                assertTrue("Expected throwaway remark for $id ($text)", MemoryExtractionPolicy.isLikelyThrowawayRemark(text))
            } else {
                assertFalse("Expected durable fact (not throwaway) for $id ($text)", MemoryExtractionPolicy.isLikelyThrowawayRemark(text))
                val expected = obj["expectedPolicy"]!!.jsonPrimitive.content
                val actual = MemoryExtractionPolicy.classifyMemorySavePolicy(text, text).policy.wireValue
                assertEquals("Policy mismatch for $id ($text)", expected, actual)
            }
        }

        // 6. Temporal date / expiry resolution
        for (elem in root["temporalCases"]!!.jsonArray) {
            val obj = elem.jsonObject
            val id = obj["id"]!!.jsonPrimitive.content
            val text = obj["text"]!!.jsonPrimitive.content
            val expectedTemporal = obj["expectedTemporal"]!!.jsonPrimitive.content.toBoolean()
            val expectedPolicy = obj["expectedPolicy"]!!.jsonPrimitive.content
            val caseRef = LocalDate.parse(obj["referenceDate"]?.jsonPrimitive?.content ?: refDate.toString())
            val expiry = MemoryExtractionPolicy.resolveTemporalExpiryIso(text, caseRef)
            if (expectedTemporal) {
                assertNotNull("Expected expiry for temporal case $id ($text)", expiry)
                val parsed = LocalDate.parse(expiry!!)
                val after = LocalDate.parse(obj["expectedExpiresAfter"]!!.jsonPrimitive.content)
                val onOrBefore = LocalDate.parse(obj["expectedExpiresOnOrBefore"]!!.jsonPrimitive.content)
                assertTrue("$id expiry $parsed should be after $after", parsed.isAfter(after))
                assertTrue("$id expiry $parsed should be on or before $onOrBefore", !parsed.isAfter(onOrBefore))
            } else {
                assertNull("Expected no expiry for durable case $id ($text)", expiry)
            }
            assertEquals(
                "Policy mismatch for temporal case $id",
                expectedPolicy,
                MemoryExtractionPolicy.classifyMemorySavePolicy(text, text).policy.wireValue,
            )
        }
    }

    @Test
    fun `short labels, Mem0 prompt parsing, and small extraction model selection behave cleanly`() {
        assertEquals("your penicillin allergy", MemoryExtractionPolicy.formatShortMemoryUsedLabel("I have a penicillin allergy"))
        assertEquals("your daughter's nut allergy", MemoryExtractionPolicy.formatShortMemoryUsedLabel("My daughter is allergic to nuts"))
        assertEquals("your dog Mylo", MemoryExtractionPolicy.formatShortMemoryUsedLabel("Your dog is called Mylo."))
        assertEquals("your dog Biscuit", MemoryExtractionPolicy.formatShortMemoryUsedLabel("We've got a dog called Biscuit"))
        assertEquals("your home in York", MemoryExtractionPolicy.formatShortMemoryUsedLabel("I live in York now"))
        assertEquals("your job at Nissan", MemoryExtractionPolicy.formatShortMemoryUsedLabel("I've just started a new job at Nissan"))
        assertEquals("your wife Jo", MemoryExtractionPolicy.formatShortMemoryUsedLabel("My wife is called Jo"))
        assertEquals("your type 1 diabetes", MemoryExtractionPolicy.formatShortMemoryUsedLabel("I'm a type 1 diabetic"))

        val prompt = MemoryExtractionPolicy.buildMemoryExtractionUserPrompt(
            todayIso = "2026-12-30",
            existingFacts = listOf(ExistingMemoryFactRef("m1", "You live in Leeds.", "fact", "user.home")),
            userMessages = listOf("I live in York now"),
        )
        assertTrue(prompt.contains("[id=m1]"))
        assertTrue(prompt.contains("I live in York now"))

        val parsed = MemoryExtractionPolicy.parseMemoryExtractionResponse(
            """
            ```json
            {"operations":[
              {"op":"UPDATE","text":"You live in York.","category":"fact","slot":"user.home","supersedesId":"m1","expiresAt":null,"reason":"Moved"},
              {"op":"ADD","text":"We're going to Alnwick next week.","category":"fact","expiresAt":"2027-01-10"},
              {"op":"DELETE","supersedesId":"m2"},
              {"op":"NOOP"}
            ]}
            ```
            """.trimIndent(),
        )
        assertEquals(4, parsed.size)
        assertEquals(MemoryOperationType.UPDATE, parsed[0].op)
        assertEquals("m1", parsed[0].supersedesId)
        assertEquals("2027-01-10", parsed[1].expiresAt)
        assertEquals(MemoryOperationType.DELETE, parsed[2].op)
        assertEquals("m2", parsed[2].supersedesId)
        assertEquals(MemoryOperationType.NOOP, parsed[3].op)

        assertEquals("anthropic" to "claude-haiku-4-5", MemoryExtractionPolicy.pickSmallExtractionModel("anthropic", "claude-sonnet-4-5"))
        assertEquals("openai" to "gpt-5-mini", MemoryExtractionPolicy.pickSmallExtractionModel("openai", "gpt-5.2"))
        assertEquals("teyrin" to "nemotron-3.5-lightning-free", MemoryExtractionPolicy.pickSmallExtractionModel("teyrin", "deepseek-v4.1-flash"))
        // Someone on a free model is not charged for being remembered.
        for (free in listOf("z-ai/glm-5.3:free", "openrouter/free")) {
            assertEquals("openrouter" to free, MemoryExtractionPolicy.pickSmallExtractionModel("openrouter", free))
        }
        assertEquals("openrouter" to "openai/gpt-5-mini", MemoryExtractionPolicy.pickSmallExtractionModel("openrouter", "x/big"))
    }

    @Test
    fun `a fact from the cloud keeps its end date, and removing a replaced fact spares the new one`() {
        val trip = PersonalMemoryEntryV1(
            id = "mem_trip",
            slot = "user.trip",
            text = "You are staying in Kendal.",
            updatedAt = "2026-12-31T10:00:00Z",
            expiresAt = "2099-01-02",
            projectName = "Holiday",
        )
        fun arrives(entry: PersonalMemoryEntryV1, known: PersonalMemoryEntryV1?) = MobileCloudResearch.syncedMemoryEntry(
            id = entry.id,
            slot = entry.slot,
            category = entry.category,
            text = entry.text,
            updatedAt = entry.updatedAt,
            payload = MobileCloudResearch.buildCanonicalMemoryPayload(entry),
            known = known,
        )
        assertEquals("2099-01-02", arrives(trip, null).expiresAt)
        assertEquals("Holiday", arrives(trip, null).projectName)
        // An older computer sends the same words without the date.
        assertEquals("2099-01-02", arrives(trip.copy(expiresAt = null), trip).expiresAt)
        assertNull(arrives(trip.copy(expiresAt = null, text = "You live in Kendal."), trip).expiresAt)

        val gone = trip.copy(text = "", deleted = true)
        val payload = MobileCloudResearch.buildCanonicalMemoryPayload(gone)
        val newer = trip.copy(id = "mem_newer", text = "You are staying in Whitby.")
        fun slotSent(vararg others: PersonalMemoryEntryV1) =
            MobileCloudResearch.removalPayload(gone.id, payload, listOf(gone, *others)).getValue("slot").jsonPrimitive.content
        assertEquals("replaced.mem_trip", slotSent(newer))
        assertEquals("user.trip", slotSent(newer.copy(slot = "user.home")))
        assertEquals("user.trip", slotSent(newer.copy(deleted = true)))
    }

    @Test
    fun `sensitive ask_first stays strictly in-memory, clear facts auto-save with Undo rollback and dual-link tombstones`() = runTest {
        val credsStore = TestCredStore()
        val cacheStore = TestCacheStore()
        val recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        val syncKeys = CloudSyncCrypto.deriveSyncKeys(recoveryKey)
        val deviceId = "phone-mem-1"
        val now = System.currentTimeMillis()
        val licenceClaims = """{"subscriptionId":"sub_1","deviceId":"$deviceId","plan":"pro","paidThrough":${now + 86_400_000L},"expiresAt":${now + 86_400_000L}}"""
        val licence = "teyrin1.${Base64.getUrlEncoder().withoutPadding().encodeToString(licenceClaims.toByteArray())}.sig"
        val existingHomeId = "mem_${CloudSyncCrypto.sha256Hex("user.home").take(24)}"
        credsStore.saveCloudAccount(
            CloudAccountVaultV1(
                deviceId = deviceId,
                licenceToken = licence,
                planId = "pro",
                planName = "Pro",
                recoveryKey = recoveryKey,
                syncEnabled = true,
                preferCloudChat = true,
                personalMemories = listOf(
                    PersonalMemoryEntryV1(
                        id = existingHomeId,
                        slot = "user.home",
                        category = "fact",
                        text = "You live in Leeds.",
                        updatedAt = "2026-12-01T10:00:00Z",
                    ),
                ),
            ),
        )
        val pairedCreds = CompanionCredentials("https://mac.local:8443", "tok", "Mac", "dev-mac", "fp")
        credsStore.saveCredentials(pairedCreds)

        val directUndoCalls = mutableListOf<CompanionMemoryUndoRequestDto>()
        val directPushItems = mutableListOf<CompanionSyncMemoryItemDto>()
        val pushedCloudRecords = mutableListOf<SyncPlaintextRecordDto>()

        val fakeApi = object : BaseTestCompanionApi() {
            override suspend fun undoSyncedMemory(creds: CompanionCredentials, request: CompanionMemoryUndoRequestDto): CompanionMemoryUndoResponseDto {
                directUndoCalls.add(request)
                return CompanionMemoryUndoResponseDto(ok = true, deletedId = request.recordId)
            }

            override suspend fun pushSyncedMemories(creds: CompanionCredentials, request: CompanionMemorySyncRequestDto): CompanionMemorySyncApplyResponseDto {
                directPushItems.addAll(request.items)
                return CompanionMemorySyncApplyResponseDto(applied = request.items.size, serverTime = Instant.now().toString())
            }
        }
        val fakeSync = object : CloudSyncNetworkApi {
            override suspend fun pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Long): com.teyrin.companion.data.SyncPullResult =
                com.teyrin.companion.data.SyncPullResult(nextCursor = sinceCursor, records = emptyList())

            override suspend fun push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: List<SyncPlaintextRecordDto>): com.teyrin.companion.data.SyncPushResult {
                pushedCloudRecords.addAll(records)
                return com.teyrin.companion.data.SyncPushResult(accepted = records.size, cursor = 1L, skippedIds = emptyList())
            }
        }

        val capturedPrompts = mutableListOf<String>()
        var nextExtractionJson: String? = null
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = ""
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = licence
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
                capturedPrompts.add(systemPrompt.orEmpty())
                val reply = "Got it!"
                onDelta(reply)
                return DirectModelStepResult(text = reply)
            }

            override suspend fun extractMemoriesJson(
                providerId: String,
                modelId: String,
                systemPrompt: String,
                userPrompt: String,
                billingUrl: String,
                authToken: String,
            ): String? {
                val out = nextExtractionJson
                nextExtractionJson = null
                return out
            }
        }

        val repo2 = CompanionRepository(TestScope(testScheduler), credsStore, cacheStore, fakeApi, TestSocket(), File("build/tmp-mem356-2"), directAi = fakeDirect, cloudSyncApi = fakeSync)
        repo2.start()
        advanceUntilIdle()

        // Queue 3 messages to trigger batch extraction for sensitive fact without explicit "remember that".
        nextExtractionJson = """{"operations":[{"op":"ADD","text":"I have a penicillin allergy","category":"fact","slot":"user.health.penicillin"}]}"""
        repo2.sendMessage("I'm picking up a prescription later")
        advanceUntilIdle()
        repo2.sendMessage("I have a penicillin allergy")
        advanceUntilIdle()
        repo2.sendMessage("Hope the chemist is still open")
        advanceUntilIdle()

        val sensitivePending = repo2.uiState.value.pendingSensitiveMemories
        assertEquals("Sensitive fact should be held in-memory pending", 1, sensitivePending.size)
        assertTrue(sensitivePending.first().text.contains("penicillin"))
        assertFalse(
            "Sensitive fact MUST NOT be stored in CloudAccountVault before tapping Remember",
            repo2.uiState.value.personalMemories.any { it.text.contains("penicillin") },
        )
        assertEquals("Sensitive pending fact MUST NOT push to Mac link", 0, directPushItems.size)
        assertTrue(
            "Sensitive pending fact MUST NOT push to Cloud Sync",
            pushedCloudRecords.none { it.kind == "memory" && it.payload.toString().contains("penicillin", ignoreCase = true) },
        )

        // Verify next prompt does NOT inject pending sensitive fact!
        repo2.sendMessage("What painkiller is good for a headache?")
        advanceUntilIdle()
        assertFalse("Pending sensitive fact must NOT enter model prompt", capturedPrompts.last().contains("penicillin"))

        // Tapping "No" discards with zero storage and suppresses re-asking.
        repo2.respondToPendingSensitiveMemory(sensitivePending.first().pendingId, accept = false)
        advanceUntilIdle()
        assertTrue(repo2.uiState.value.pendingSensitiveMemories.isEmpty())
        assertFalse(repo2.uiState.value.personalMemories.any { it.text.contains("penicillin") })

        // 2. Auto-save UPDATE replaces Leeds -> York, Undo restores Leeds AND pushes tombstone to BOTH direct Mac link & Cloud Sync!
        nextExtractionJson = """{"operations":[{"op":"UPDATE","text":"You live in York.","category":"fact","slot":"user.home","supersedesId":"$existingHomeId"}]}"""
        repo2.sendMessage("Please remember that I live in York now")
        advanceUntilIdle()

        assertTrue(repo2.uiState.value.personalMemories.any { it.text == "You live in York." })
        assertFalse(repo2.uiState.value.personalMemories.any { it.text == "You live in Leeds." })
        val notice = repo2.uiState.value.activeMemoryNotices.firstOrNull { it.text == "You live in York." }
        assertNotNull("Expected Saved · Undo notice for York", notice)

        repo2.undoSavedMemory(notice!!.recordId, notice.conversationId, notice.messageHash)
        advanceUntilIdle()
        assertFalse("Undone York fact must be removed", repo2.uiState.value.personalMemories.any { it.text == "You live in York." })
        assertTrue("Replaced Leeds fact must be restored on Undo", repo2.uiState.value.personalMemories.any { it.text == "You live in Leeds." })
        assertTrue("Undo must push to direct Mac link", directUndoCalls.any { it.recordId == notice.recordId })
        assertTrue("Undo tombstone must push to Cloud Sync", pushedCloudRecords.any { it.id == notice.recordId && it.deleted == true })
        assertTrue(
            "No removal may name the topic of a fact that is still held",
            pushedCloudRecords.none { it.deleted == true && it.payload["slot"]?.jsonPrimitive?.content == "user.home" },
        )
        assertTrue("Restored Leeds fact must push to Cloud Sync", pushedCloudRecords.any { it.id == existingHomeId && it.deleted != true })
        assertTrue(repo2.uiState.value.activeMemoryNotices.none { it.recordId == notice.recordId })
    }

    @Test
    fun `direct Mac-Phone sync obeys updatedAt and tombstone precedence and excludes private or restricted items`() = runTest {
        val credsStore = TestCredStore()
        val cacheStore = TestCacheStore()
        val pairedCreds = CompanionCredentials("https://mac.local:8443", "tok", "Mac", "dev-mac", "fp")
        credsStore.saveCredentials(pairedCreds)
        credsStore.saveCloudAccount(
            CloudAccountVaultV1(
                googleWorkspaceIsolatedConversationIds = setOf("conv_gws"),
                personalMemories = listOf(
                    PersonalMemoryEntryV1("mem_undone", "user.undone", "fact", "", "2026-12-30T10:00:00Z", deleted = true, deletedAt = "2026-12-30T10:00:00Z"),
                    PersonalMemoryEntryV1("mem_local", "user.local", "fact", "Local only note", "2026-12-30T10:00:00Z", localOnly = true),
                    PersonalMemoryEntryV1("mem_restricted", "user.res", "fact", "Restricted note", "2026-12-30T10:00:00Z", classification = "restricted"),
                    PersonalMemoryEntryV1("mem_gws", "user.gws", "fact", "GWS isolated", "2026-12-30T10:00:00Z", sourceConversationId = "conv_gws"),
                    PersonalMemoryEntryV1("mem_incog", "user.inc", "fact", "Incognito leak", "2026-12-30T10:00:00Z", sourceConversationId = "incog_1"),
                    PersonalMemoryEntryV1("mem_ok", "user.pet.biscuit", "fact", "Your dog is called Biscuit.", "2026-12-30T09:00:00Z"),
                ),
            ),
        )
        val pushedToMac = mutableListOf<CompanionSyncMemoryItemDto>()
        val fakeApi = object : BaseTestCompanionApi() {
            override suspend fun pullSyncedMemories(creds: CompanionCredentials, since: String?): CompanionMemorySyncResponseDto =
                CompanionMemorySyncResponseDto(
                    contractVersion = "2026-08-30",
                    serverTime = "2026-12-30T12:00:00Z",
                    items = listOf(
                        // Stale resurrection attempt on undone fact (must stay deleted!)
                        CompanionSyncMemoryItemDto(recordId = "mem_undone", text = "Resurrected!", updatedAt = "2026-12-30T11:00:00Z", deleted = false, restoredFromUndo = false),
                        // Legitimate fact from Mac
                        CompanionSyncMemoryItemDto(recordId = "mem_mac_1", text = "You drive a silver Golf.", category = "fact", updatedAt = "2026-12-30T11:30:00Z", sourceConversationTitle = "Car chat"),
                        // Item referencing Google-isolated conversation (must be excluded!)
                        CompanionSyncMemoryItemDto(recordId = "mem_mac_gws", text = "Should skip", updatedAt = "2026-12-30T11:45:00Z", sourceConversationId = "conv_gws"),
                    ),
                )

            override suspend fun pushSyncedMemories(creds: CompanionCredentials, request: CompanionMemorySyncRequestDto): CompanionMemorySyncApplyResponseDto {
                pushedToMac.addAll(request.items)
                return CompanionMemorySyncApplyResponseDto(applied = request.items.size, serverTime = "2026-12-30T12:00:01Z")
            }
        }
        val socket = TestSocket()
        val repo = CompanionRepository(TestScope(testScheduler), credsStore, cacheStore, fakeApi, socket, File("build/tmp-mem356-sync"))
        repo.start()
        advanceUntilIdle()
        repo.syncMemoriesWithDesktopSuspend(pairedCreds)

        val active = repo.uiState.value.personalMemories
        assertTrue("Mac fact should merge in", active.any { it.id == "mem_mac_1" && it.text == "You drive a silver Golf." })
        assertFalse("Undone fact must NOT resurrect from non-restore sync", active.any { it.id == "mem_undone" })
        assertFalse("GWS-origin item must NOT merge in", active.any { it.id == "mem_mac_gws" })

        val pushedIds = pushedToMac.map { it.recordId }.toSet()
        assertTrue("Allowed fact should push to Mac", "mem_ok" in pushedIds)
        assertFalse("localOnly must NOT push", "mem_local" in pushedIds)
        assertFalse("restricted must NOT push", "mem_restricted" in pushedIds)
        assertFalse("GWS-isolated must NOT push", "mem_gws" in pushedIds)
        assertFalse("Incognito must NOT push", "mem_incog" in pushedIds)

        // WS memory.notice (ask_sensitive) stages strictly in-memory pending item.
        socket.emit(
            WsEnvelopeDto(
                seq = 99,
                occurredAt = "2026-12-30T12:05:00Z",
                type = "memory.notice",
                payload = buildJsonObject {
                    put("type", "memory.notice")
                    put("kind", "ask_sensitive")
                    put("pendingId", "mac_pend_1")
                    put("text", "My daughter is allergic to nuts")
                    put("reason", "Allergy details ask first.")
                },
            ),
        )
        advanceUntilIdle()
        assertEquals(1, repo.uiState.value.pendingSensitiveMemories.size)
        assertEquals("mac_pend_1", repo.uiState.value.pendingSensitiveMemories.first().pendingId)
        assertFalse(
            "WS ask_sensitive must NOT persist to vault before Remember",
            credsStore.loadCloudAccount().personalMemories.any { it.text.contains("nuts") },
        )
    }

    @Test
    fun `search_past_chats returns non-private snippets and strictly excludes Incognito, Vault, and Google-isolated chats`() {
        val tuesday = Instant.now().minusSeconds(2 * 86_400L).toString()
        val convs = listOf(
            ConversationDetailDto(
                id = "conv_normal",
                title = "Holiday cottage booking",
                updatedAt = tuesday,
                messages = listOf(
                    com.teyrin.companion.data.ChatMessageDto(
                        id = "u1",
                        role = "user",
                        content = "We booked the cottage near Alnwick with a fenced garden for Biscuit",
                        createdAt = tuesday,
                    ),
                ),
            ),
            ConversationDetailDto(
                id = "incog_secret",
                title = "Private incognito",
                updatedAt = tuesday,
                messages = listOf(
                    com.teyrin.companion.data.ChatMessageDto(id = "u2", role = "user", content = "Alnwick secret incognito note", createdAt = tuesday),
                ),
            ),
            ConversationDetailDto(
                id = "vault_private",
                title = "Vault chat",
                updatedAt = tuesday,
                messages = listOf(
                    com.teyrin.companion.data.ChatMessageDto(id = "u3", role = "user", content = "Alnwick vault note", createdAt = tuesday),
                ),
            ),
            ConversationDetailDto(
                id = "conv_gws",
                title = "Google mail chat",
                updatedAt = tuesday,
                messages = listOf(
                    com.teyrin.companion.data.ChatMessageDto(id = "u4", role = "user", content = "Alnwick Google isolated note", createdAt = tuesday),
                ),
            ),
        )
        val hits = MobileCloudResearch.searchPastChats(
            conversations = convs,
            query = "Alnwick",
            excludeConversationId = "conv_current",
            googleIsolatedIds = setOf("conv_gws"),
        )
        assertEquals(1, hits.size)
        assertEquals("conv_normal", hits.first().conversationId)
        assertEquals("Holiday cottage booking", hits.first().title)
        assertTrue(hits.first().snippet.contains("Alnwick"))

        // Any language, with or without accents.
        val abroad = listOf("On réserve au café près de l'église", "Θέλω να πάω στην Κρήτη").mapIndexed { index, line ->
            convs.first { it.id == "conv_normal" }.let { it.copy(id = "abroad$index", title = "Trip", messages = listOf(it.messages.first().copy(content = line))) }
        }
        assertEquals(listOf("abroad0"), MobileCloudResearch.searchPastChats(abroad, "cafe eglise").map { it.conversationId })
        val card = "```teyrin-weather\n{\"location\":\"Whitby\"}\n```\n\nDry by the harbour."
        val carded = listOf(abroad[0].copy(messages = listOf(abroad[0].messages.first().copy(content = card))))
        assertEquals("Dry by the harbour.", MobileCloudResearch.searchPastChats(carded, "harbour").single().snippet)
        assertTrue(MobileCloudResearch.searchPastChats(carded, "Whitby").isEmpty())
        assertEquals(listOf("abroad1"), MobileCloudResearch.searchPastChats(abroad, "Κρητη").map { it.conversationId })

        val gwsTools = MobileCloudResearch.buildStandaloneTools(
            webSearchEnabled = true,
            hasSearchAuthToken = true,
            isIncognito = false,
            isLocalOnly = false,
            isGoogleIsolated = true,
            allowCloudConnectors = false,
            cloudConnectors = emptyList(),
        )
        assertFalse("search_past_chats must be omitted in Google-isolated chat", gwsTools.definitions.any { it.name == MobileCloudResearch.TOOL_SEARCH_PAST_CHATS })

        val normalTools = MobileCloudResearch.buildStandaloneTools(
            webSearchEnabled = true,
            hasSearchAuthToken = true,
            isIncognito = false,
            isLocalOnly = false,
            isGoogleIsolated = false,
            allowCloudConnectors = false,
            cloudConnectors = emptyList(),
        )
        assertTrue("search_past_chats should be exposed in normal chat", normalTools.definitions.any { it.name == MobileCloudResearch.TOOL_SEARCH_PAST_CHATS })
    }

    @Test
    fun `buildPersonalMemoriesBlockAndUsed skips expired or restricted items and emits concise short labels`() {
        val (block, used) = MobileCloudResearch.buildPersonalMemoriesBlockAndUsed(
            memories = listOf(
                PersonalMemoryEntryV1("m1", "user.health.penicillin", "fact", "I have a penicillin allergy", "2026-12-28T10:00:00Z", sourceConversationTitle = "Doctor chat"),
                PersonalMemoryEntryV1("m2", "user.trip.old", "fact", "Going to Paris", "2026-11-01T10:00:00Z", expiresAt = "2026-11-10"),
                PersonalMemoryEntryV1("m3", "user.secret", "fact", "Restricted medical note", "2026-12-29T10:00:00Z", classification = "restricted"),
                PersonalMemoryEntryV1("m4", "user.local", "fact", "Local-only penicillin note", "2026-12-29T10:00:00Z", localOnly = true),
            ),
            userPrompt = "Can I take this antibiotic for my sore throat?",
            todayIso = "2026-12-30",
        )
        assertNotNull(block)
        assertTrue(block!!.contains("penicillin allergy"))
        assertFalse("Expired trip must be skipped", block.contains("Paris"))
        assertFalse("Restricted note must be skipped", block.contains("Restricted medical note"))
        assertFalse("Local-only note must be skipped", block.contains("Local-only penicillin note"))
        assertEquals(1, used.size)
        assertEquals("your penicillin allergy", used.first().shortLabel)
        assertEquals("Doctor chat", used.first().sourceConversationTitle)
    }

    /** The phone's own saving flow with a stand-in model and Mac. */
    private inner class MemoryRig(scope: TestScope, memories: List<PersonalMemoryEntryV1> = emptyList()) {
        val creds = TestCredStore().apply {
            saveCredentials(CompanionCredentials("https://mac.local:8443", "tok", "Mac", "dev-mac", "fp"))
            saveCloudAccount(
                CloudAccountVaultV1(deviceId = "phone-flow", licenceToken = "teyrin1.e30.sig", preferCloudChat = true, personalMemories = memories),
            )
        }
        val prompts = mutableListOf<String>()
        val undoCalls = mutableListOf<CompanionMemoryUndoRequestDto>()
        val pushed = mutableListOf<CompanionSyncMemoryItemDto>()
        val socket = TestSocket()
        var extract: suspend (String) -> String? = { """{"operations":[]}""" }
        private val api = object : BaseTestCompanionApi() {
            override suspend fun undoSyncedMemory(creds: CompanionCredentials, request: CompanionMemoryUndoRequestDto): CompanionMemoryUndoResponseDto {
                undoCalls.add(request)
                return CompanionMemoryUndoResponseDto(ok = true, deletedId = request.recordId)
            }

            override suspend fun pushSyncedMemories(creds: CompanionCredentials, request: CompanionMemorySyncRequestDto): CompanionMemorySyncApplyResponseDto {
                pushed.addAll(request.items)
                return CompanionMemorySyncApplyResponseDto(applied = request.items.size, serverTime = Instant.now().toString())
            }
        }
        private val direct = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = ""
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = ""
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
                onDelta("Noted.")
                return DirectModelStepResult(text = "Noted.")
            }

            override suspend fun extractMemoriesJson(
                providerId: String,
                modelId: String,
                systemPrompt: String,
                userPrompt: String,
                billingUrl: String,
                authToken: String,
            ): String? {
                prompts.add(userPrompt)
                return extract(userPrompt)
            }
        }
        val repo = CompanionRepository(TestScope(scope.testScheduler), creds, TestCacheStore(), api, socket, File("build/tmp-mem-flow"), directAi = direct)
        val saved get() = repo.uiState.value.personalMemories.map { it.text }
        val pending get() = repo.uiState.value.pendingSensitiveMemories.map { it.text }
        val notice get() = repo.uiState.value.activeMemoryNotices.first()

        init {
            repo.start()
            scope.advanceUntilIdle()
        }

        fun undo(notice: com.teyrin.companion.data.MemorySavedNoticeDto) =
            repo.undoSavedMemory(notice.recordId, notice.conversationId, notice.messageHash)
    }

    private fun savedFact(id: String, text: String, localOnly: Boolean = false) =
        PersonalMemoryEntryV1(id = id, slot = "user.$id", category = "fact", text = text, updatedAt = "2026-12-01T10:00:00Z", localOnly = localOnly)

    private fun addOp(text: String, sensitive: Boolean = false, index: Int = 1) =
        """{"action":"ADD","text":"$text","category":"fact","sensitive":$sensitive,"messageIndex":$index}"""

    private fun operations(vararg ops: String) = """{"operations":[${ops.joinToString(",")}]}"""

    @Test
    fun `a home office is not immigration, and one sensitive sentence does not hold back the rest`() {
        val cases = json.parseToJsonElement(loadFixtureFile().readText()).jsonObject["everydayWordingCases"]!!.jsonArray
        assertTrue(cases.isNotEmpty())
        for (elem in cases) {
            val obj = elem.jsonObject
            val text = obj["text"]!!.jsonPrimitive.content
            val said = obj["userPrompt"]!!.jsonPrimitive.content
            assertEquals(
                text,
                obj["expectedPolicy"]!!.jsonPrimitive.content,
                MemoryExtractionPolicy.classifyMemorySavePolicy(text, said, aiSensitive = false).policy.name.lowercase(),
            )
        }
    }

    @Test
    fun `facts are compared by meaning, as on the Mac`() {
        val root = json.parseToJsonElement(loadFixtureFile().readText()).jsonObject
        for (elem in root["comparisonCases"]!!.jsonArray) {
            val obj = elem.jsonObject
            val left = obj["left"]!!.jsonPrimitive.content
            val right = obj["right"]!!.jsonPrimitive.content
            assertEquals(
                "$left / $right",
                obj["expected"]!!.jsonPrimitive.content,
                MemoryExtractionPolicy.compareMemoryTexts(left, right).name.lowercase(),
            )
        }
    }

    @Test
    fun `35 real messages with real model replies save, ask or are ignored`() = runTest {
        val file = File(loadFixtureFile().parentFile, "memory-recorded-replies.json")
        val wrong = mutableListOf<String>()
        for (elem in json.parseToJsonElement(file.readText()).jsonObject["cases"]!!.jsonArray) {
            val obj = elem.jsonObject
            val message = obj["message"]!!.jsonPrimitive.content
            val rig = MemoryRig(this)
            rig.extract = { obj["reply"]!!.jsonPrimitive.content }
            rig.repo.sendMessage(message)
            advanceUntilIdle()
            val outcome = if (rig.saved.isNotEmpty()) "saved" else if (rig.pending.isNotEmpty()) "asked" else "ignored"
            if (outcome != obj["expected"]!!.jsonPrimitive.content) wrong.add("$message: $outcome")
        }
        assertEquals(emptyList<String>(), wrong)
    }

    @Test
    fun `a single message is looked at after 20 quiet seconds`() = runTest {
        val rig = MemoryRig(this)
        rig.extract = { operations(addOp("You have a cat called Mog.")) }
        rig.repo.sendMessage("we rehomed a cat, she answers to Mog")
        advanceTimeBy(19_000)
        assertEquals(0, rig.prompts.size)
        advanceTimeBy(3_000)
        assertEquals(1, rig.prompts.size)
        assertEquals(listOf("You have a cat called Mog."), rig.saved)
    }

    @Test
    fun `no reply from the model is tried again later`() = runTest {
        val rig = MemoryRig(this)
        rig.extract = { if (rig.prompts.size < 2) null else operations(addOp("You have a cat called Mog.")) }
        rig.repo.sendMessage("we rehomed a cat, she answers to Mog")
        advanceUntilIdle()
        assertEquals(2, rig.prompts.size)
        assertEquals(listOf("You have a cat called Mog."), rig.saved)
    }

    @Test
    fun `remember in one message is not a yes for a sensitive fact in another`() = runTest {
        val rig = MemoryRig(this)
        rig.extract = {
            operations(
                addOp("You prefer oat milk.", index = 2),
                addOp("You were diagnosed with epilepsy.", sensitive = true, index = 2),
            )
        }
        rig.repo.sendMessage("I was diagnosed with epilepsy last year")
        runCurrent()
        rig.repo.sendMessage("Remember that I prefer oat milk")
        advanceUntilIdle()
        assertEquals(1, rig.prompts.size)
        assertEquals(listOf("You prefer oat milk."), rig.saved)
        assertEquals(listOf("You were diagnosed with epilepsy."), rig.pending)
    }

    @Test
    fun `secrets are never saved and never reach the background pass`() = runTest {
        val rig = MemoryRig(this)
        rig.extract = { operations(addOp("Your laptop password is hunter2.")) }
        rig.repo.sendMessage("Remember that the password for my laptop is hunter2")
        advanceUntilIdle()
        assertEquals(0, rig.prompts.size)
        rig.repo.savePersonalMemory("user.pin", "fact", "My PIN is 4821")
        advanceUntilIdle()
        assertEquals(emptyList<String>(), rig.saved)
    }

    @Test
    fun `phone-only facts are not offered, and the owner's edits meanwhile are kept`() = runTest {
        val rig = MemoryRig(this, listOf(savedFact("mem_local", "My cousin Zed owes me one", localOnly = true), savedFact("mem_car", "You drive a Volvo.")))
        rig.extract = {
            delay(5_000)
            operations(addOp("You have a cat called Mog."), """{"action":"UPDATE","supersedesId":"mem_car","text":"You drive a red Volvo.","category":"fact","sensitive":false}""")
        }
        rig.repo.sendMessage("we rehomed a cat, she answers to Mog")
        advanceTimeBy(21_000)
        assertFalse(rig.prompts.single().contains("Zed"))
        assertTrue(rig.prompts.single().contains("Volvo"))
        rig.repo.deletePersonalMemory("mem_car")
        rig.repo.savePersonalMemory("user.wife", "fact", "Your wife is called Jo.")
        advanceUntilIdle()
        assertTrue("Your wife is called Jo." in rig.saved)
        assertTrue("You have a cat called Mog." in rig.saved)
        assertTrue("My cousin Zed owes me one" in rig.saved)
        // The Volvo was forgotten while the model was thinking.
        assertFalse(rig.saved.contains("You drive a Volvo."))
    }

    @Test
    fun `an outdated fact shows Removed, and Undo keeps it here and on the Mac`() = runTest {
        val rig = MemoryRig(this, listOf(savedFact("mem_dog", "You have a dog called Biscuit.")))
        rig.extract = { operations("""{"action":"DELETE","supersedesId":"mem_dog","text":"You have a dog called Biscuit."}""") }
        rig.repo.sendMessage("sadly we had to give the puppy back")
        advanceUntilIdle()
        assertEquals(emptyList<String>(), rig.saved)
        assertEquals("removed", rig.notice.action)
        assertTrue(rig.pushed.any { it.recordId == "mem_dog" && it.deleted == true })
        assertEquals("A removal is not an Undo on the Mac", 0, rig.undoCalls.size)

        rig.undo(rig.notice)
        advanceUntilIdle()
        assertEquals(listOf("You have a dog called Biscuit."), rig.saved)
        assertTrue(rig.undoCalls.single().restore)
        rig.repo.sendMessage("what should the puppy eat, hypothetically")
        advanceUntilIdle()
        assertEquals(listOf("You have a dog called Biscuit."), rig.saved)
    }

    @Test
    fun `Undo sticks for later messages until the owner asks again`() = runTest {
        val rig = MemoryRig(this)
        rig.extract = { operations(addOp("You have a dog called Biscuit.")) }
        rig.repo.sendMessage("we picked up a puppy, he answers to Biscuit")
        advanceUntilIdle()
        rig.undo(rig.notice)
        advanceUntilIdle()
        rig.repo.sendMessage("what food suits Biscuit")
        advanceUntilIdle()
        assertEquals(emptyList<String>(), rig.saved)
        Thread.sleep(5)
        rig.repo.sendMessage("Remember that I have a dog called Biscuit")
        advanceUntilIdle()
        assertEquals(listOf("You have a dog called Biscuit."), rig.saved)
    }

    @Test
    fun `saying Remember to a replacement drops the old fact and keeps the end date`() = runTest {
        val rig = MemoryRig(this, listOf(savedFact("mem_pay", "You earn £40,000 a year.")))
        rig.extract = {
            operations("""{"action":"UPDATE","supersedesId":"mem_pay","text":"You earn £50,000 a year.","category":"fact","sensitive":true,"expiresAt":"2099-01-31"}""")
        }
        rig.repo.sendMessage("they put me up to fifty grand until the end of January")
        advanceUntilIdle()
        assertEquals(listOf("You earn £40,000 a year."), rig.saved)
        rig.repo.respondToPendingSensitiveMemory(rig.repo.uiState.value.pendingSensitiveMemories.single().pendingId, accept = true)
        advanceUntilIdle()
        assertEquals(listOf("You earn £50,000 a year."), rig.saved)
        assertEquals("2099-01-31", rig.repo.uiState.value.personalMemories.single().expiresAt)
        assertTrue("The Mac is told the old fact is gone", rig.pushed.any { it.recordId == "mem_pay" && it.deleted == true })
    }

    @Test
    fun `the same fact from the Mac replaces the phone's copy instead of doubling it`() = runTest {
        val rig = MemoryRig(this)
        fun merge(text: String) = rig.repo.mergeCompanionSyncedMemories(
            existing = listOf(savedFact("mem_phone", "You live in Leeds.")),
            incoming = listOf(CompanionSyncMemoryItemDto(recordId = "mem_mac", text = text, updatedAt = "2026-12-30T10:00:00Z")),
            googleIsolatedIds = emptySet(),
        ).filter { it.isActive }.map { it.id }
        assertEquals(listOf("mem_mac"), merge("I live in Leeds"))
        assertEquals(listOf("mem_phone", "mem_mac"), merge("You work in York."))
    }

    private class TestCredStore : CompanionCredentialStore {
        private var creds: CompanionCredentials? = null
        private var cloud: CloudAccountVaultV1 = CloudAccountVaultV1()
        private var prefs: CompanionPreferences = CompanionPreferences()
        override fun loadCredentials() = creds
        override fun saveCredentials(credentials: CompanionCredentials) { creds = credentials }
        override fun clearCredentials() { creds = null }
        override fun loadCloudAccount() = cloud
        override fun saveCloudAccount(account: CloudAccountVaultV1) { cloud = account }
        override fun clearCloudAccount() { cloud = CloudAccountVaultV1() }
        override fun loadPreferences() = prefs
        override fun savePreferences(preferences: CompanionPreferences) { prefs = preferences }
    }

    private class TestCacheStore : CompanionCacheStore {
        override fun saveSnapshot(snapshot: com.teyrin.companion.data.CachedSnapshot) {}
        override fun loadSnapshot() = null
        override fun saveConversation(detail: ConversationDetailDto) {}
        override fun loadConversation(conversationId: String) = null
        override fun saveLastSeq(seq: Long) {}
        override fun loadLastSeq() = 0L
        override fun enqueueOutbox(item: OutboxItem) {}
        override fun listOutbox() = emptyList<OutboxItem>()
        override fun removeOutbox(id: String) {}
        override fun updateOutboxError(id: String, error: String?) {}
        override fun clearAll() {}
    }

    private class TestSocket : CompanionSocket {
        private var listener: ((WsEnvelopeDto) -> Unit)? = null
        override fun connect(credentials: CompanionCredentials, lastSeqProvider: () -> Long, onStateChanged: (ConnectionState) -> Unit, onEvent: (WsEnvelopeDto) -> Unit) {
            listener = onEvent
            onStateChanged(ConnectionState.CONNECTED)
        }
        fun emit(envelope: WsEnvelopeDto) { listener?.invoke(envelope) }
        override fun disconnect() {}
    }

    private open class BaseTestCompanionApi : CompanionApi {
        override suspend fun pair(serverUrl: String, fingerprint: String, request: com.teyrin.companion.data.PairRequestDto) = error("unused")
        override suspend fun bootstrap(creds: CompanionCredentials) = com.teyrin.companion.data.BootstrapResponseDto("Mac", "1")
        override suspend fun listModels(creds: CompanionCredentials) = emptyList<com.teyrin.companion.data.ModelOptionDto>()
        override suspend fun getConversation(creds: CompanionCredentials, conversationId: String) = error("unused")
        override suspend fun renameConversation(creds: CompanionCredentials, conversationId: String, title: String) = error("unused")
        override suspend fun pinConversation(creds: CompanionCredentials, conversationId: String, pinned: Boolean) = error("unused")
        override suspend fun deleteConversation(creds: CompanionCredentials, conversationId: String) {}
        override suspend fun startChat(creds: CompanionCredentials, request: com.teyrin.companion.data.ChatStartRequestDto) = error("unused")
        override suspend fun cancelChat(creds: CompanionCredentials, runId: String) {}
        override suspend fun clearIncognito(creds: CompanionCredentials, conversationId: String) {}
        override suspend fun uploadAttachment(creds: CompanionCredentials, request: com.teyrin.companion.data.AttachmentUploadRequestDto) = error("unused")
        override suspend fun uploadEphemeralIncognitoAttachment(creds: CompanionCredentials, request: com.teyrin.companion.data.EphemeralIncognitoAttachmentRequestDto) = error("unused")
        override suspend fun downloadArtifact(creds: CompanionCredentials, artifactId: String, versionId: String, destFile: File) = destFile
        override suspend fun selectProject(creds: CompanionCredentials, projectId: String) = com.teyrin.companion.data.ProjectsResponseDto(activeProjectId = projectId)
        override suspend fun listCodeWorkspaces(creds: CompanionCredentials) = com.teyrin.companion.data.CodeWorkspacesResponseDto()
        override suspend fun selectCodeWorkspace(creds: CompanionCredentials, codeWorkspaceId: String?) = com.teyrin.companion.data.SelectCodeWorkspaceResponseDto()
        override suspend fun getMissionControl(creds: CompanionCredentials) = com.teyrin.companion.data.MissionControlResponseDto()
        override suspend fun performMissionControlStepAction(creds: CompanionCredentials, goalRunId: String, stepId: String, action: String) = error("unused")
        override suspend fun getMissionControlDiff(creds: CompanionCredentials, goalRunId: String) = error("unused")
        override suspend fun mergeMissionControlGoal(creds: CompanionCredentials, goalRunId: String, expectedCommitSha: String) = error("unused")
        override suspend fun getBuildRelease(creds: CompanionCredentials) = error("unused")
        override suspend fun planBuild(creds: CompanionCredentials, request: com.teyrin.companion.data.BuildPlanRequestDto) = error("unused")
        override suspend fun startBuild(creds: CompanionCredentials, request: com.teyrin.companion.data.BuildStartRequestDto) = error("unused")
        override suspend fun getBuildOperation(creds: CompanionCredentials, operationId: String) = error("unused")
        override suspend fun cancelBuildOperation(creds: CompanionCredentials, operationId: String) = error("unused")
        override suspend fun getReleaseApproval(creds: CompanionCredentials, runId: String, purpose: String) = error("unused")
        override suspend fun performReleaseAction(creds: CompanionCredentials, runId: String, request: com.teyrin.companion.data.ReleaseActionRequestDto) = error("unused")
        override suspend fun downloadBuildArtifact(creds: CompanionCredentials, artifactId: String, fileName: String, destFile: File, onProgress: (Long) -> Unit) = destFile
        override suspend fun decideApproval(creds: CompanionCredentials, approvalId: String, decision: String, payloadDigest: String?) {}
        override suspend fun setBypassPermissions(creds: CompanionCredentials, enabled: Boolean) = com.teyrin.companion.data.BypassPermissionsResponseDto()
        override suspend fun runBriefingNow(creds: CompanionCredentials, scheduleId: String) {}
        override suspend fun getProactiveInbox(creds: CompanionCredentials) = com.teyrin.companion.data.ProactiveInboxResponseDto()
        override suspend fun approveProactiveItem(creds: CompanionCredentials, itemId: String) = error("unused")
        override suspend fun dismissProactiveItem(creds: CompanionCredentials, itemId: String) {}
        override suspend fun snoozeProactiveItem(creds: CompanionCredentials, itemId: String, minutes: Int) {}
    }
}
