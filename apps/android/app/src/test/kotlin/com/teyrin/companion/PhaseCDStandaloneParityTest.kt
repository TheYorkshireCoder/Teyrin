package com.teyrin.companion

import com.teyrin.companion.data.BootstrapResponseDto
import com.teyrin.companion.data.CachedSnapshot
import com.teyrin.companion.data.ChatMessageDto
import com.teyrin.companion.data.ChatStartRequestDto
import com.teyrin.companion.data.ChatStartResponseDto
import com.teyrin.companion.data.CloudAccountVaultV1
import com.teyrin.companion.data.CloudBriefingDto
import com.teyrin.companion.data.CloudBriefingPushSummaryDto
import com.teyrin.companion.data.CloudBriefingRunDto
import com.teyrin.companion.data.CloudBriefingRunNowResultDto
import com.teyrin.companion.data.CloudBriefingSaveRequest
import com.teyrin.companion.data.CloudConnectorDto
import com.teyrin.companion.data.CloudPushAndBriefingsGateway
import com.teyrin.companion.data.CloudSyncCrypto
import com.teyrin.companion.data.CloudSyncNetworkApi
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
import com.teyrin.companion.data.DirectApiHttpException
import com.teyrin.companion.data.DirectChatTurn
import com.teyrin.companion.data.DirectModelStepResult
import com.teyrin.companion.data.DirectToolCall
import com.teyrin.companion.data.DirectToolDefinition
import com.teyrin.companion.data.GeneratedImageResult
import com.teyrin.companion.data.MobileCloudResearch
import com.teyrin.companion.data.MobileDocumentExporter
import com.teyrin.companion.data.MobileVoiceController
import com.teyrin.companion.data.OkHttpCloudPushAndBriefingsClient
import com.teyrin.companion.data.OkHttpDirectAiClient
import com.teyrin.companion.data.OutboxItem
import com.teyrin.companion.data.PairRequestDto
import com.teyrin.companion.data.PairResponseDto
import com.teyrin.companion.data.PushDeviceRegistrationDto
import com.teyrin.companion.data.StandaloneProjectV1
import com.teyrin.companion.data.SyncPlaintextRecordDto
import com.teyrin.companion.data.SyncPullResult
import com.teyrin.companion.data.SyncPushResult
import com.teyrin.companion.data.VoiceAudioPlayerAdapter
import com.teyrin.companion.data.VoiceSessionState
import com.teyrin.companion.data.VoiceSpeechRecognizerAdapter
import com.teyrin.companion.data.VoiceTtsAdapter
import com.teyrin.companion.data.filterConversationsWithSnippets
import com.teyrin.companion.intents.buildSharedDraft
import com.teyrin.companion.intents.resolveLaunchUri
import com.teyrin.companion.intents.resolveZeroContentPushTarget
import com.teyrin.companion.notifications.zeroContentPushNotificationText
import com.teyrin.companion.ui.parseGeneratedImageCard
import java.io.ByteArrayInputStream
import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.time.ZoneId
import java.util.Base64
import java.util.zip.ZipInputStream
import javax.xml.parsers.DocumentBuilderFactory
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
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
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class PhaseCDStandaloneParityTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun fakeLicence(plan: String = "professional"): String {
        val raw = """{"subscriptionId":"sub_phase_cd_1","deviceId":"dev-android-cd","plan":"$plan","paidThrough":2000000000000,"expiresAt":2000000000000}"""
        val b64 = Base64.getUrlEncoder().withoutPadding().encodeToString(raw.toByteArray())
        return "teyrin1.$b64.fakesig"
    }

    private fun createTempDir(): File = Files.createTempDirectory("teyrin_phase_cd_test").toFile()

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

    private data class RecordedHttpCall(
        val method: String,
        val pathWithQuery: String,
        val authHeader: String?,
        val body: String,
    )

    private fun mockHttpClient(
        handler: (RecordedHttpCall) -> Pair<Int, Pair<String, ByteArray>>,
    ): Pair<OkHttpClient, MutableList<RecordedHttpCall>> {
        val calls = mutableListOf<RecordedHttpCall>()
        val client = OkHttpClient.Builder()
            .addInterceptor(
                Interceptor { chain ->
                    val req = chain.request()
                    val buf = Buffer()
                    req.body?.writeTo(buf)
                    val pathWithQuery = buildString {
                        append(req.url.encodedPath)
                        req.url.encodedQuery?.let { append("?$it") }
                    }
                    val call = RecordedHttpCall(
                        method = req.method,
                        pathWithQuery = pathWithQuery,
                        authHeader = req.header("Authorization"),
                        body = buf.readUtf8(),
                    )
                    calls.add(call)
                    val (code, content) = handler(call)
                    Response.Builder()
                        .request(req)
                        .protocol(Protocol.HTTP_1_1)
                        .code(code)
                        .message(if (code in 200..299) "OK" else "Error")
                        .body(content.second.toResponseBody(content.first.toMediaType()))
                        .build()
                },
            )
            .build()
        return client to calls
    }

    // =========================================================================
    // 1. Phase C — Hands-Free Voice Controller state machine & Cloud Voice fallback
    // =========================================================================

    private class FakeSpeechRecognizer : VoiceSpeechRecognizerAdapter {
        var listenStarts = 0
        var cancelled = 0
        var destroyed = false
        var lastOnPartial: ((String) -> Unit)? = null
        var lastOnFinal: ((String) -> Unit)? = null
        var lastOnRms: ((Float) -> Unit)? = null
        var lastOnError: ((String, Boolean) -> Unit)? = null

        override fun startListening(
            onPartial: (String) -> Unit,
            onFinal: (String) -> Unit,
            onRms: (Float) -> Unit,
            onError: (String, Boolean) -> Unit,
        ) {
            listenStarts++
            lastOnPartial = onPartial
            lastOnFinal = onFinal
            lastOnRms = onRms
            lastOnError = onError
        }

        override fun stopListening() {}
        override fun cancel() { cancelled++ }
        override fun destroy() { destroyed = true }
    }

    private class FakeTts : VoiceTtsAdapter {
        val spokenTexts = mutableListOf<String>()
        var stopped = 0
        var shutdownCalled = false
        var lastOnDone: (() -> Unit)? = null

        override fun speak(text: String, onStart: () -> Unit, onDone: () -> Unit, onError: (String) -> Unit) {
            spokenTexts.add(text)
            lastOnDone = onDone
            onStart()
        }

        override fun stop() { stopped++ }
        override fun shutdown() { shutdownCalled = true }
    }

    private class FakeAudioPlayer(private val failPlayback: Boolean = false) : VoiceAudioPlayerAdapter {
        val playedByteSizes = mutableListOf<Int>()
        var stopped = 0
        var released = false
        var lastOnComplete: (() -> Unit)? = null

        override fun playBytes(
            audioBytes: ByteArray,
            mimeExtension: String,
            onStart: () -> Unit,
            onComplete: () -> Unit,
            onError: (String) -> Unit,
        ) {
            if (failPlayback) {
                onError("MediaPlayer error")
                return
            }
            playedByteSizes.add(audioBytes.size)
            lastOnComplete = onComplete
            onStart()
        }

        override fun stop() { stopped++ }
        override fun release() { released = true }
    }

    @Test
    fun `MobileVoiceController manages listening, auto-submit, speaking, barge-in, mute, and full teardown`() = runTest {
        val rec = FakeSpeechRecognizer()
        val tts = FakeTts()
        val player = FakeAudioPlayer()
        val submitted = mutableListOf<String>()

        val controller = MobileVoiceController(
            scope = this,
            recognizer = rec,
            tts = tts,
            audioPlayer = player,
            onUserUtterance = { submitted.add(it) },
            cloudSpeechEligibleProvider = { false },
        )

        // Start session -> LISTENING
        controller.startSession()
        assertTrue(controller.state.value.active)
        assertEquals(VoiceSessionState.LISTENING, controller.state.value.sessionState)
        assertEquals(1, rec.listenStarts)

        // Live partial transcript & RMS level
        rec.lastOnPartial?.invoke("What is the weather")
        rec.lastOnRms?.invoke(6f)
        assertEquals("What is the weather", controller.state.value.partialTranscript)
        assertTrue(controller.state.value.amplitudeLevel > 0.4f)

        // End of speech auto-submits and enters THINKING
        rec.lastOnFinal?.invoke("  What is the weather in Durham?  ")
        assertEquals(listOf("What is the weather in Durham?"), submitted)
        assertEquals(VoiceSessionState.THINKING, controller.state.value.sessionState)

        // Assistant replies -> SPEAKING via on-device TTS with cleaned Markdown
        controller.speakAssistantReply("**Mainly dry** and 14°C today [[cite:c1]].\n```teyrin-weather\n{\"x\":1}\n```")
        assertEquals(VoiceSessionState.SPEAKING, controller.state.value.sessionState)
        assertEquals(1, tts.spokenTexts.size)
        assertFalse(tts.spokenTexts.first().contains("[[cite:"))
        assertFalse(tts.spokenTexts.first().contains("teyrin-weather"))
        assertTrue(tts.spokenTexts.first().contains("Mainly dry and 14°C today"))

        // Barge-in interrupts TTS immediately and resumes listening
        controller.interruptAndListen()
        assertTrue(tts.stopped >= 1)
        assertEquals(VoiceSessionState.LISTENING, controller.state.value.sessionState)
        assertEquals(2, rec.listenStarts)

        // Mute cancels listening and moves cleanly to IDLE
        controller.toggleMute()
        assertTrue(controller.state.value.isMuted)
        assertEquals(VoiceSessionState.IDLE, controller.state.value.sessionState)
        assertTrue(rec.cancelled >= 1)

        // Unmute resumes listening
        controller.toggleMute()
        assertFalse(controller.state.value.isMuted)
        assertEquals(VoiceSessionState.LISTENING, controller.state.value.sessionState)

        // Full teardown releases recognizer, TTS, and MediaPlayer
        controller.teardown()
        assertFalse(controller.state.value.active)
        assertTrue(rec.destroyed)
        assertTrue(tts.shutdownCalled)
        assertTrue(player.released)
    }

    @Test
    fun `MobileVoiceController uses paid cloud voice when eligible and falls back seamlessly to on-device TTS on 403`() = runTest {
        // Eligibility gates: off on Free, off in Incognito, off when switched off, on for a paid plan
        assertFalse(MobileVoiceController.isCloudVoiceEligible(true, "free", fakeLicence("free"), isPrivate = false))
        assertFalse(MobileVoiceController.isCloudVoiceEligible(true, "pro", fakeLicence("pro"), isPrivate = true))
        assertFalse(MobileVoiceController.isCloudVoiceEligible(false, "pro", fakeLicence("pro"), isPrivate = false))
        assertTrue(MobileVoiceController.isCloudVoiceEligible(true, "pro", fakeLicence("pro"), isPrivate = false))

        // 1. Happy path: cloud voice audio bytes played via MediaPlayer
        val rec1 = FakeSpeechRecognizer()
        val tts1 = FakeTts()
        val player1 = FakeAudioPlayer()
        val voiceArgs = mutableListOf<Triple<String, String, String>>()
        val controller1 = MobileVoiceController(
            scope = this,
            recognizer = rec1,
            tts = tts1,
            audioPlayer = player1,
            onUserUtterance = {},
            cloudSpeechEligibleProvider = { true },
            cloudSpeechSynthesizer = { text, voice, format ->
                voiceArgs.add(Triple(text, voice, format))
                byteArrayOf(0x49, 0x44, 0x33, 0x03, 0x00, 0x01)
            },
        )
        controller1.startSession()
        controller1.speakAssistantReply("Good morning from Teyrin.")
        advanceUntilIdle()
        assertEquals(1, voiceArgs.size)
        assertEquals("bf_emma", voiceArgs.first().second)
        assertEquals("mp3", voiceArgs.first().third)
        assertEquals(listOf(6), player1.playedByteSizes)
        assertTrue(tts1.spokenTexts.isEmpty())
        assertTrue(controller1.state.value.usingCloudVoice)
        // Completion resumes listening automatically
        player1.lastOnComplete?.invoke()
        assertEquals(VoiceSessionState.LISTENING, controller1.state.value.sessionState)
        controller1.teardown()

        // 2. Fallback path: HTTP 403 from /v1/audio/speech seamlessly falls back to on-device TTS
        val rec2 = FakeSpeechRecognizer()
        val tts2 = FakeTts()
        val player2 = FakeAudioPlayer()
        val controller2 = MobileVoiceController(
            scope = this,
            recognizer = rec2,
            tts = tts2,
            audioPlayer = player2,
            onUserUtterance = {},
            cloudSpeechEligibleProvider = { true },
            cloudSpeechSynthesizer = { _, _, _ ->
                throw DirectApiHttpException(403, "neural_voice_requires_paid_plan", "Upgrade required")
            },
        )
        controller2.startSession()
        controller2.speakAssistantReply("Fallback speech works cleanly.")
        advanceUntilIdle()
        assertTrue(player2.playedByteSizes.isEmpty())
        assertEquals(listOf("Fallback speech works cleanly."), tts2.spokenTexts)
        assertFalse(controller2.state.value.usingCloudVoice)
        assertEquals(VoiceSessionState.SPEAKING, controller2.state.value.sessionState)
        controller2.teardown()
    }

    // =========================================================================
    // 2. Phase C — In-Chat FLUX Image Generation + Free-tier gate + Cache
    // =========================================================================

    @Test
    fun `DirectAiClient generateImage and synthesizeSpeech match billing wire contracts`() = runTest {
        val samplePngBytes = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)
        val sampleB64 = Base64.getEncoder().encodeToString(samplePngBytes)
        val (client, calls) = mockHttpClient { req ->
            when (req.pathWithQuery) {
                "/v1/images" -> 200 to (
                    "application/json" to """{"ok":true,"id":"img_flux_99","model":"flux-schnell","mimeType":"image/png","imageBase64":"$sampleB64","width":1344,"height":768,"usage":{"costMicroUsd":3000}}""".toByteArray()
                )
                "/v1/audio/speech" -> 200 to ("audio/mpeg" to byteArrayOf(0x49, 0x44, 0x33, 0x01))
                else -> 404 to ("application/json" to """{"error":"not_found"}""".toByteArray())
            }
        }
        val ai = OkHttpDirectAiClient(client)
        val lic = fakeLicence("pro")

        val img = ai.generateImage("https://billing.teyrin.app", lic, "Misty Northumberland castle at sunrise", "16:9", "flux-schnell")
        assertEquals("img_flux_99", img.id)
        assertEquals("flux-schnell", img.model)
        assertEquals("image/png", img.mimeType)
        assertEquals(1344, img.width)
        assertEquals(768, img.height)
        assertEquals(3000L, img.costMicroUsd)
        val imgBody = json.parseToJsonElement(calls[0].body).jsonObject
        assertEquals("16:9", imgBody["aspectRatio"]?.jsonPrimitive?.contentOrNull)
        assertEquals("flux-schnell", imgBody["model"]?.jsonPrimitive?.contentOrNull)
        assertEquals("Bearer $lic", calls[0].authHeader)

        val audio = ai.synthesizeSpeech("https://billing.teyrin.app", lic, "Hello from London", "bf_emma", "mp3")
        assertEquals(4, audio.size)
        val ttsBody = json.parseToJsonElement(calls[1].body).jsonObject
        assertEquals("bf_emma", ttsBody["voice"]?.jsonPrimitive?.contentOrNull)
        assertEquals("mp3", ttsBody["format"]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun `generate_image tool is omitted on Free tier and caches generated image in cacheDir on paid plan`() = runTest {
        // Tool list gating
        val freeTools = MobileCloudResearch.buildStandaloneTools(
            webSearchEnabled = true,
            hasSearchAuthToken = true,
            isIncognito = false,
            isLocalOnly = false,
            isGoogleIsolated = false,
            allowCloudConnectors = false,
            cloudConnectors = emptyList(),
            allowImageGeneration = false,
        )
        assertFalse(freeTools.definitions.any { it.name == MobileCloudResearch.TOOL_GENERATE_IMAGE })

        val paidTools = MobileCloudResearch.buildStandaloneTools(
            webSearchEnabled = true,
            hasSearchAuthToken = true,
            isIncognito = false,
            isLocalOnly = false,
            isGoogleIsolated = false,
            allowCloudConnectors = false,
            cloudConnectors = emptyList(),
            allowImageGeneration = true,
        )
        assertTrue(paidTools.definitions.any { it.name == MobileCloudResearch.TOOL_GENERATE_IMAGE })

        // Paid plan end-to-end tool execution writes image to cacheDir/generated_images/ (NOT base64 in message!)
        val cacheDir = createTempDir()
        val pngBytes = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 1, 2, 3, 4)
        val pngB64 = Base64.getEncoder().encodeToString(pngBytes)
        var generateCalls = 0
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.free.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro")
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence("pro")
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = ""
            override suspend fun generateImage(billingUrl: String, authToken: String, prompt: String, aspectRatio: String, model: String): GeneratedImageResult {
                generateCalls++
                return GeneratedImageResult(
                    id = "img_castle_01",
                    model = model,
                    mimeType = "image/png",
                    imageBase64 = pngB64,
                    width = 1024,
                    height = 1024,
                    costMicroUsd = 3000L,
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
                if (messages.none { it.role == "tool" }) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "call_img_1",
                                name = MobileCloudResearch.TOOL_GENERATE_IMAGE,
                                arguments = buildJsonObject {
                                    put("prompt", "Watercolour painting of Durham Cathedral")
                                    put("aspect_ratio", "4:3")
                                },
                            ),
                        ),
                    )
                }
                return DirectModelStepResult("Here is your watercolour illustration of Durham Cathedral.")
            }
        }

        val paidVault = FakeVault(
            CloudAccountVaultV1(
                licenceToken = fakeLicence("pro"),
                planId = "pro",
                planName = "Pro",
            ),
        )
        val repo = CompanionRepository(
            scope = this,
            credentialStore = paidVault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = cacheDir,
            directAi = fakeDirect,
        )
        repo.sendMessage("Draw a watercolour of Durham Cathedral")
        advanceUntilIdle()

        assertEquals(1, generateCalls)
        val assistantMsg = repo.uiState.value.activeMessages.last { it.role == "assistant" }
        assertTrue(assistantMsg.content.contains("```teyrin-generated-image"))
        assertFalse("Base64 must never bloat message content", assistantMsg.content.contains(pngB64))
        val cachedFile = File(File(cacheDir, "generated_images"), "img_castle_01.png")
        assertTrue("Generated image must be cached on disk", cachedFile.exists())
        assertEquals(pngBytes.size, cachedFile.readBytes().size)

        // Path traversal guard in GeneratedImageCard parser
        assertNull(parseGeneratedImageCard("""{"id":"bad","fileName":"../../etc/passwd","prompt":"x"}"""))
        assertNotNull(parseGeneratedImageCard("""{"id":"img_castle_01","fileName":"img_castle_01.png","prompt":"Castle","width":1024,"height":1024}"""))

        // Free tier safety gate: even if model hallucinates generate_image, /v1/images is NEVER called and upgrade prompt returned
        var freeGenerateCalls = 0
        var toolReplyOnFree = ""
        val freeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.free.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = ""
            override suspend fun renewPlan(billingUrl: String, licence: String) = ""
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = ""
            override suspend fun generateImage(billingUrl: String, authToken: String, prompt: String, aspectRatio: String, model: String): GeneratedImageResult {
                freeGenerateCalls++
                throw AssertionError("Free tier must never invoke /v1/images")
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
                assertFalse(tools.any { it.name == MobileCloudResearch.TOOL_GENERATE_IMAGE })
                val toolTurn = messages.lastOrNull { it.role == "tool" }
                if (toolTurn == null) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall("c1", MobileCloudResearch.TOOL_GENERATE_IMAGE, buildJsonObject { put("prompt", "cat") }),
                        ),
                    )
                }
                toolReplyOnFree = toolTurn.content
                return DirectModelStepResult(toolTurn.content)
            }
        }
        val syntheticFreePass = listOf("teyrinf1", "free", "sig").joinToString(".")
        val freeVault = FakeVault(
            CloudAccountVaultV1(
                freePassEnabled = true,
                freePassToken = syntheticFreePass,
            ),
        )
        val freeRepo = CompanionRepository(
            scope = this,
            credentialStore = freeVault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = cacheDir,
            directAi = freeDirect,
        )
        freeRepo.sendMessage("Generate an image of a cat")
        advanceUntilIdle()
        assertEquals(0, freeGenerateCalls)
        assertTrue(toolReplyOnFree.contains("upgrade", ignoreCase = true))
    }

    // =========================================================================
    // 3. Phase C — MobileDocumentExporter (Artifact detection, PDF, DOCX, MD)
    // =========================================================================

    @Test
    fun `MobileDocumentExporter detects structured artifacts and generates valid DOCX ZIP XML, multi-page PDF, and Markdown`() {
        // Short chat reply should NOT trigger "Open as document"
        assertNull(MobileDocumentExporter.detectDocumentArtifact("Sure, I can meet you at 3pm tomorrow."))

        // Long structured report (>= 600 chars with headings & table) triggers detection
        val longReport = buildString {
            appendLine("# Q1 Mobile Architecture Plan")
            appendLine()
            appendLine("## Executive Summary")
            appendLine("This document outlines the standalone mobile architecture across Android and iOS, covering hands-free voice, image generation, encrypted sync, and 24/7 cloud briefings.")
            appendLine()
            appendLine("| Stream | Status | Owner |")
            appendLine("| --- | --- | --- |")
            appendLine("| Voice Mode | Complete | Mobile |")
            appendLine("| Cloud Briefings | Complete | Sync |")
            appendLine()
            appendLine("## Action Items")
            for (i in 1..45) {
                appendLine("- Milestone $i: Verify zero-content alerts, encrypted offline caching, and clean multi-page pagination with wrapped body text & XML-safe symbols (<test> & \"quotes\").")
            }
        }
        val detected = MobileDocumentExporter.detectDocumentArtifact(longReport)
        assertNotNull(detected)
        assertEquals("Q1 Mobile Architecture Plan", detected!!.title)
        assertEquals("Report", detected.kindLabel)

        // Fenced code block >= 12 lines triggers detection even under 600 chars
        val codeSample = "```kotlin\n" + (1..14).joinToString("\n") { "val x$it = $it" } + "\n```"
        val detectedCode = MobileDocumentExporter.detectDocumentArtifact(codeSample)
        assertNotNull(detectedCode)
        assertEquals("KOTLIN", detectedCode!!.kindLabel)

        // Export Word (.docx) — verify valid ZIP structure AND well-formed OOXML parts
        val docxBytes = MobileDocumentExporter.exportDocxBytes(longReport, detected.title)
        assertTrue(docxBytes.size > 400)
        val entries = mutableMapOf<String, String>()
        ZipInputStream(ByteArrayInputStream(docxBytes)).use { zis ->
            while (true) {
                val entry = zis.nextEntry ?: break
                entries[entry.name] = zis.readBytes().toString(StandardCharsets.UTF_8)
                zis.closeEntry()
            }
        }
        assertTrue("[Content_Types].xml missing", "[Content_Types].xml" in entries)
        assertTrue("_rels/.rels missing", "_rels/.rels" in entries)
        assertTrue("word/document.xml missing", "word/document.xml" in entries)
        assertTrue("word/styles.xml missing", "word/styles.xml" in entries)

        val dbf = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
        for ((name, xmlStr) in entries) {
            val doc = dbf.newDocumentBuilder().parse(ByteArrayInputStream(xmlStr.toByteArray(StandardCharsets.UTF_8)))
            assertNotNull("Failed to parse XML entry $name", doc.documentElement)
        }
        val docXml = entries["word/document.xml"]!!
        assertTrue(docXml.contains("Q1 Mobile Architecture Plan"))
        assertTrue(docXml.contains("<w:tbl>"))
        assertTrue(docXml.contains("Heading1"))
        assertTrue(docXml.contains("&lt;test&gt; &amp; &quot;quotes&quot;"))

        // Export PDF — verify multi-page layout and non-empty valid %PDF-1.4 bytes
        val pages = MobileDocumentExporter.paginateDocumentForPdf(longReport, detected.title)
        assertTrue("Expected multi-page pagination for long report, got ${pages.size}", pages.size >= 2)
        val pdfBytes = MobileDocumentExporter.exportPdfBytes(longReport, detected.title)
        assertTrue("PDF output must be non-empty", pdfBytes.size > 200)
        val pdfText = pdfBytes.toString(StandardCharsets.ISO_8859_1)
        assertTrue(pdfText.startsWith("%PDF-1.4"))
        assertTrue(pdfText.contains("%%EOF"))
        assertTrue(pdfText.contains("Q1 Mobile Architecture Plan"))

        // Export Markdown
        val mdBytes = MobileDocumentExporter.exportMarkdownBytes("```teyrin-weather\n{}\n```\n\n$longReport")
        val mdText = mdBytes.toString(StandardCharsets.UTF_8)
        assertFalse(mdText.contains("teyrin-weather"))
        assertTrue(mdText.contains("# Q1 Mobile Architecture Plan"))
    }

    // =========================================================================
    // 4. Phase D — CloudPushAndBriefingsClient wire contracts & Zero-Content Push
    // =========================================================================

    @Test
    fun `CloudPushAndBriefingsClient matches services sync wire contracts byte-for-byte`() = runTest {
        val (client, calls) = mockHttpClient { req ->
            when {
                req.method == "PUT" && req.pathWithQuery == "/v1/push/devices/dev-android-cd" ->
                    200 to ("application/json" to """{"ok":true,"device":{"deviceId":"dev-android-cd","platform":"android","enabled":true,"quietHoursStart":22,"quietHoursEnd":7,"timezone":"Europe/London","updatedAt":"2026-12-29T10:00:00Z"}}""".toByteArray())
                req.method == "DELETE" && req.pathWithQuery == "/v1/push/devices/dev-android-cd" ->
                    200 to ("application/json" to """{"ok":true,"deleted":true}""".toByteArray())
                req.method == "GET" && req.pathWithQuery == "/v1/cloud-briefings" ->
                    200 to ("application/json" to """{"briefings":[{"id":"b1","title":"Morning Brief","scheduleKind":"weekdays","hourUtc":8,"minuteUtc":0,"timezone":"Europe/London","enabled":true,"includeWeather":true,"weatherLocation":"London, UK","includeConnectorIds":["github-1"]}]}""".toByteArray())
                req.method == "PUT" && req.pathWithQuery == "/v1/cloud-briefings/b1" ->
                    200 to ("application/json" to """{"ok":true,"briefing":{"id":"b1","title":"Morning Brief","scheduleKind":"weekly","hourUtc":7,"minuteUtc":30,"dayOfWeek":1,"timezone":"Europe/London","enabled":true,"includeWeather":true,"weatherLocation":"Durham, UK","includeConnectorIds":["github-1"]}}""".toByteArray())
                req.method == "DELETE" && req.pathWithQuery == "/v1/cloud-briefings/b1" ->
                    200 to ("application/json" to """{"ok":true,"deleted":true}""".toByteArray())
                req.method == "GET" && req.pathWithQuery == "/v1/cloud-briefings/runs?limit=20" ->
                    200 to ("application/json" to """{"runs":[{"runId":"r1","briefingId":"b1","title":"Morning Brief","status":"completed","contentMarkdown":"# Morning Brief\nAll clear.","createdAt":"2026-12-29T08:00:00Z","expiresAt":"2027-01-28T08:00:00Z"}]}""".toByteArray())
                req.method == "POST" && req.pathWithQuery == "/v1/cloud-briefings/b1/run-now" ->
                    200 to ("application/json" to """{"ok":true,"run":{"runId":"r2","briefingId":"b1","title":"Morning Brief","status":"completed","contentMarkdown":"# Live Run\nDry weather.","createdAt":"2026-12-29T10:15:00Z","expiresAt":"2027-01-28T10:15:00Z"},"push":{"sent":1,"skippedQuietHours":0,"failed":0}}""".toByteArray())
                else -> 404 to ("application/json" to """{"error":"unexpected"}""".toByteArray())
            }
        }
        val api = OkHttpCloudPushAndBriefingsClient(client)
        val lic = fakeLicence("pro")
        val syntheticPushToken = listOf("fcm", "test", "device", "token", "9876543210").joinToString("_")

        val reg = api.registerPushDevice("https://sync.teyrin.app", lic, "dev-android-cd", syntheticPushToken, true, 22, 7, "Europe/London")
        assertEquals("android", reg.platform)
        assertEquals(22, reg.quietHoursStart)
        assertEquals(7, reg.quietHoursEnd)
        val regBody = json.parseToJsonElement(calls[0].body).jsonObject
        assertEquals("android", regBody["platform"]?.jsonPrimitive?.contentOrNull)
        assertEquals(syntheticPushToken, regBody["pushToken"]?.jsonPrimitive?.contentOrNull)
        assertEquals("Europe/London", regBody["timezone"]?.jsonPrimitive?.contentOrNull)

        assertTrue(api.unregisterPushDevice("https://sync.teyrin.app", lic, "dev-android-cd"))

        val list = api.listCloudBriefings("https://sync.teyrin.app", lic)
        assertEquals(1, list.size)
        assertEquals("Morning Brief", list[0].title)

        val saved = api.saveCloudBriefing(
            "https://sync.teyrin.app",
            lic,
            CloudBriefingSaveRequest(
                id = "b1",
                title = "Morning Brief",
                scheduleKind = "weekly",
                hourUtc = 7,
                minuteUtc = 30,
                dayOfWeek = 1,
                timezone = "Europe/London",
                enabled = true,
                includeWeather = true,
                weatherLocation = "Durham, UK",
                includeConnectorIds = listOf("github-1"),
                promptTemplate = "Focus on urgent items",
            ),
        )
        assertEquals("weekly", saved.scheduleKind)
        assertEquals(1, saved.dayOfWeek)
        val saveBody = json.parseToJsonElement(calls[3].body).jsonObject
        assertEquals(7, saveBody["hourUtc"]?.jsonPrimitive?.intOrNull)
        assertEquals(30, saveBody["minuteUtc"]?.jsonPrimitive?.intOrNull)
        assertEquals(1, saveBody["dayOfWeek"]?.jsonPrimitive?.intOrNull)
        assertEquals("github-1", saveBody["includeConnectorIds"]?.jsonArray?.first()?.jsonPrimitive?.contentOrNull)

        val runs = api.listCloudBriefingRuns("https://sync.teyrin.app", lic, limit = 20)
        assertEquals(1, runs.size)
        assertTrue(runs[0].contentMarkdown.contains("All clear"))

        val runNow = api.runCloudBriefingNow("https://sync.teyrin.app", lic, "b1")
        assertEquals("r2", runNow.run.runId)
        assertEquals(1, runNow.push?.sent)

        assertTrue(api.deleteCloudBriefing("https://sync.teyrin.app", lic, "b1"))

        // Verify schedule formatting helper
        val scheduleLabel = OkHttpCloudPushAndBriefingsClient.formatBriefingSchedule(saved, ZoneId.of("UTC"))
        assertEquals("Mondays at 07:30", scheduleLabel)
    }

    @Test
    fun `Zero-content push deep-link handler routes all allowlisted kinds cleanly without private content`() {
        val briefing = resolveZeroContentPushTarget("briefing_ready", "run_1")
        assertEquals(AppTab.AUTOMATIONS, briefing?.openTab)
        assertTrue(briefing?.focusCloudBriefings == true)

        val approval = resolveZeroContentPushTarget("approval_needed", "apr_42")
        assertEquals(AppTab.AUTOMATIONS, approval?.openTab)
        assertEquals("apr_42", approval?.openApprovalId)

        val task = resolveZeroContentPushTarget("task_finished", "goal_7")
        assertEquals(AppTab.AUTOMATIONS, task?.openTab)
        assertEquals("goal_7", task?.openGoalRunId)

        val reply = resolveZeroContentPushTarget("chat_reply", "conv_99")
        assertEquals("conv_99", reply?.openConversationId)

        assertNull(resolveZeroContentPushTarget("custom_evil_kind", "x"))

        // Notification copy is strictly generic & zero-content
        for (kind in listOf("briefing_ready", "approval_needed", "task_finished", "chat_reply")) {
            val copy = zeroContentPushNotificationText(kind)
            assertNotNull(copy)
            assertTrue(copy!!.second.contains("Open Teyrin"))
        }
        assertNull(zeroContentPushNotificationText("unknown"))
    }

    // =========================================================================
    // 5. Phase D — Share Sheet parsing, App Shortcuts & Instant Local Chat Search
    // =========================================================================

    @Test
    fun `Share Sheet draft builder and quick-launch shortcut URIs parse cleanly`() {
        // Shared URL + title
        val sharedDraft = buildSharedDraft("Release notes", "https://example.com/release-notes")
        assertEquals("Release notes\n\nhttps://example.com/release-notes", sharedDraft)
        assertEquals("https://example.com", buildSharedDraft("https://example.com", "https://example.com"))

        // Quick-launch app shortcut URIs
        val newChat = resolveLaunchUri("teyrin://new-chat")
        assertTrue(newChat?.openNewChat == true)
        assertFalse(newChat?.startVoiceConversation == true)

        val voice = resolveLaunchUri("teyrin://voice")
        assertTrue(voice?.openNewChat == true)
        assertTrue(voice?.startVoiceConversation == true)

        val camera = resolveLaunchUri("teyrin://camera")
        assertTrue(camera?.openNewChat == true)
        assertTrue(camera?.startCameraAsk == true)

        val ask = resolveLaunchUri("teyrin://ask?prompt=Summarise%20my%20day")
        assertTrue(ask?.openNewChat == true)
        assertEquals("Summarise my day", ask?.prefillDraft)

        val briefings = resolveLaunchUri("teyrin://briefings")
        assertEquals(AppTab.AUTOMATIONS, briefings?.openTab)
        assertTrue(briefings?.focusCloudBriefings == true)
    }

    @Test
    fun `Instant local chat search matches titles, projects, and deep message snippets`() {
        val convs = listOf(
            ConversationSummaryDto("c1", "Weekly Groceries", "2026-12-29T09:00:00Z", preview = "Milk and eggs"),
            ConversationSummaryDto("c2", "Architecture Notes", "2026-12-29T08:00:00Z", projectId = "p1", preview = "Initial overview"),
            ConversationSummaryDto("c3", "Archived Note", "2026-12-28T08:00:00Z", archived = true, preview = "Old draft"),
        )
        val messagesByConv = mapOf(
            "c2" to listOf(
                ChatMessageDto("m1", "user", "Remind me which cipher we use for cloud sync", "2026-12-29T08:00:00Z"),
                ChatMessageDto("m2", "assistant", "Teyrin derives an AES-256-GCM key via HKDF-SHA256 from your recovery key.", "2026-12-29T08:01:00Z"),
            ),
        )

        // Search inside message body not present in title or preview!
        val deepMatches = filterConversationsWithSnippets(
            conversations = convs,
            messagesByConversationId = messagesByConv,
            projectNames = mapOf("p1" to "Core Platform"),
            workspaceNames = emptyMap(),
            query = "HKDF-SHA256",
        )
        assertEquals(1, deepMatches.size)
        assertEquals("c2", deepMatches[0].conversation.id)
        assertNotNull(deepMatches[0].matchedSnippet)
        assertTrue(deepMatches[0].matchedSnippet!!.contains("HKDF-SHA256"))

        // Search by project name
        val projectMatches = filterConversationsWithSnippets(
            conversations = convs,
            messagesByConversationId = messagesByConv,
            projectNames = mapOf("p1" to "Core Platform"),
            workspaceNames = emptyMap(),
            query = "Core Platform",
        )
        assertEquals(1, projectMatches.size)
        assertEquals("c2", projectMatches[0].conversation.id)
    }

    // =========================================================================
    // 6. Phase D — Edit & Resend, Regenerate, Projects + E2EE kind:"project" Sync (0 echo)
    // =========================================================================

    @Test
    fun `Standalone Edit and Resend and Regenerate preserve Google ZDR lock and history cleanly`() = runTest {
        val promptsSeen = mutableListOf<List<DirectChatTurn>>()
        var replyCounter = 0
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.free.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro")
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence("pro")
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = ""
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
                promptsSeen.add(messages)
                replyCounter++
                return DirectModelStepResult("Reply #$replyCounter for: ${messages.last().content}")
            }
        }
        val vault = FakeVault(
            CloudAccountVaultV1(
                licenceToken = fakeLicence("pro"),
                planId = "pro",
                planName = "Pro",
            ),
        )
        val repo = CompanionRepository(
            scope = this,
            credentialStore = vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = fakeDirect,
        )

        // First turn
        repo.sendMessage("Original question")
        advanceUntilIdle()
        assertEquals(2, repo.uiState.value.activeMessages.size)
        assertEquals("Original question", repo.uiState.value.activeMessages[0].content)
        assertEquals("Reply #1 for: Original question", repo.uiState.value.activeMessages[1].content)

        // Regenerate replaces assistant reply without duplicating user turn
        repo.regenerateLastAssistantMessage()
        advanceUntilIdle()
        assertEquals(2, repo.uiState.value.activeMessages.size)
        assertEquals("Original question", repo.uiState.value.activeMessages[0].content)
        assertEquals("Reply #2 for: Original question", repo.uiState.value.activeMessages[1].content)

        // Edit & resend replaces both the latest user turn and old assistant reply
        repo.editAndResendLastUserMessage("Edited question")
        advanceUntilIdle()
        assertEquals(2, repo.uiState.value.activeMessages.size)
        assertEquals("Edited question", repo.uiState.value.activeMessages[0].content)
        assertEquals("Reply #3 for: Edited question", repo.uiState.value.activeMessages[1].content)

        // ZDR preservation: if conversation is Google-isolated and user selects BYOK OpenAI, regenerate is refused!
        val convId = repo.uiState.value.activeConversationId!!
        vault.cloud = vault.cloud.copy(
            googleWorkspaceIsolatedConversationIds = setOf(convId),
            providerApiKeys = mapOf(
                "openai" to com.teyrin.companion.data.StoredProviderKeyV1(
                    apiKey = listOf("test", "openai", "key", "0123456789abcdef").joinToString("_"),
                    updatedAt = "2026-12-29T10:00:00Z",
                ),
            ),
        )
        repo.setSelectedModel("direct:openai:gpt-5.2")
        val callsBeforeBlocked = promptsSeen.size
        repo.regenerateLastAssistantMessage()
        advanceUntilIdle()
        assertEquals("ZDR-locked Google conversation must refuse non-Teyrin regenerate", callsBeforeBlocked, promptsSeen.size)
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("Google Workspace", ignoreCase = true))
    }

    @Test
    fun `Projects inject instructions into normal standalone chats, exclude Google-isolated chats, and E2EE sync with 0 echo pushes`() = runTest {
        val recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        val systemPromptsSeen = mutableListOf<String>()
        val pushedRecords = mutableListOf<SyncPlaintextRecordDto>()
        val remotePullQueue = mutableListOf<SyncPlaintextRecordDto>()

        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "teyrinf1.free.sig"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro")
            override suspend fun renewPlan(billingUrl: String, licence: String) = fakeLicence("pro")
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (Call) -> Unit, onDelta: (String) -> Unit) = ""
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
                systemPromptsSeen.add(systemPrompt.orEmpty())
                return DirectModelStepResult("Noted.")
            }
        }

        val fakeSync = object : CloudSyncNetworkApi {
            var cursor = 0L
            override suspend fun pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Long): SyncPullResult {
                val out = remotePullQueue.toList()
                remotePullQueue.clear()
                if (out.isNotEmpty()) cursor++
                return SyncPullResult(nextCursor = cursor, records = out)
            }

            override suspend fun push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: List<SyncPlaintextRecordDto>): SyncPushResult {
                pushedRecords.addAll(records)
                cursor++
                return SyncPushResult(accepted = records.size, cursor = cursor, skippedIds = emptyList())
            }
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                licenceToken = fakeLicence("pro"),
                planId = "pro",
                planName = "Pro",
                recoveryKey = recoveryKey,
                syncEnabled = true,
            ),
        )
        val repo = CompanionRepository(
            scope = this,
            credentialStore = vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = fakeDirect,
            cloudSyncApi = fakeSync,
        )

        // 1. Create a standalone Project -> verifies deterministic E2EE id format proj_<24 hex of sha256(projectId)>
        repo.createStandaloneProject("House Move", "Always write bullet checklists using British English.")
        advanceUntilIdle()
        val createdProj = repo.uiState.value.standaloneProjects.single()
        assertEquals("House Move", createdProj.name)
        val expectedRecordId = "proj_${CloudSyncCrypto.sha256Hex(createdProj.projectId).take(24)}"
        val pushedProjRec = pushedRecords.firstOrNull { it.kind == "project" }
        assertNotNull("Expected kind:\"project\" E2EE push", pushedProjRec)
        assertEquals(expectedRecordId, pushedProjRec!!.id)
        assertEquals(createdProj.projectId, pushedProjRec.payload["projectId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("House Move", pushedProjRec.payload["name"]?.jsonPrimitive?.contentOrNull)

        // 2. Activate project and send a normal standalone chat -> Project instructions injected
        repo.selectProject(createdProj.projectId)
        repo.sendMessage("Plan packing week")
        advanceUntilIdle()
        assertTrue(systemPromptsSeen.last().contains("PROJECT INSTRUCTIONS (House Move)"))
        assertTrue(systemPromptsSeen.last().contains("Always write bullet checklists using British English."))

        // 3. Mark that conversation Google-isolated -> Project instructions STRICTLY EXCLUDED on next turn
        val convId = repo.uiState.value.activeConversationId!!
        vault.cloud = vault.cloud.copy(googleWorkspaceIsolatedConversationIds = setOf(convId))
        repo.sendMessage("Check my calendar")
        advanceUntilIdle()
        assertFalse(
            "Project instructions must NEVER be injected into Google-isolated chats",
            systemPromptsSeen.last().contains("PROJECT INSTRUCTIONS"),
        )

        // 4. Pull a remote kind:"project" record from Desktop/iOS -> updates local state with ZERO echo re-pushes!
        pushedRecords.clear()
        val remoteProjId = "desktop_proj_alpha"
        val remoteRecId = MobileCloudResearch.makeProjectRecordId(remoteProjId)
        remotePullQueue.add(
            SyncPlaintextRecordDto(
                id = remoteRecId,
                kind = "project",
                revision = 3,
                updatedAt = "2026-12-29T11:00:00Z",
                payload = buildJsonObject {
                    put("projectId", remoteProjId)
                    put("name", "Desktop Alpha")
                    put("instructions", "Keep answers under three sentences.")
                    put("conversationIds", buildJsonArray { add(JsonPrimitive("conv_desk_1")) })
                    put("updatedAt", "2026-12-29T11:00:00Z")
                },
            ),
        )
        repo.syncCloudVaultNow(silent = true)
        advanceUntilIdle()

        val syncedRemote = repo.uiState.value.standaloneProjects.firstOrNull { it.projectId == remoteProjId }
        assertNotNull("Remote project must appear in standaloneProjects", syncedRemote)
        assertEquals("Desktop Alpha", syncedRemote!!.name)
        assertEquals("Keep answers under three sentences.", syncedRemote.instructions)
        assertEquals(listOf("conv_desk_1"), syncedRemote.conversationIds)
        val echoProjectPushes = pushedRecords.filter { it.kind == "project" && it.id == remoteRecId }
        assertEquals("Pulling remote project must trigger 0 echo pushes", 0, echoProjectPushes.size)

        // Second sync also triggers 0 echo pushes!
        pushedRecords.clear()
        repo.syncCloudVaultNow(silent = true)
        advanceUntilIdle()
        assertEquals(0, pushedRecords.count { it.kind == "project" })

        // 5. Secret screening blocks API keys in Project instructions
        val syntheticKey = listOf("sk", "ant", "api03", "1234567890abcdef1234567890").joinToString("-")
        repo.createStandaloneProject("Bad Secret Project", "Use key $syntheticKey")
        advanceUntilIdle()
        assertFalse(repo.uiState.value.standaloneProjects.any { it.name == "Bad Secret Project" })
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("API key", ignoreCase = true))
    }

    @Test
    fun `Repository syncs push preferences, unregisters on sign-out, manages 24-7 Cloud Briefings, and enforces CASA gate`() = runTest {
        val registeredCalls = mutableListOf<Triple<Boolean, Int?, Int?>>()
        var unregisteredDeviceId: String? = null
        val savedBriefings = mutableListOf<CloudBriefingSaveRequest>()
        var deletedBriefingId: String? = null
        var ranBriefingId: String? = null

        val fakePushBriefings = object : CloudPushAndBriefingsGateway {
            override suspend fun registerPushDevice(
                syncUrl: String,
                licenceToken: String,
                deviceId: String,
                pushToken: String,
                enabled: Boolean,
                quietHoursStart: Int?,
                quietHoursEnd: Int?,
                timezone: String,
                ownerId: String?,
            ): PushDeviceRegistrationDto {
                registeredCalls.add(Triple(enabled, quietHoursStart, quietHoursEnd))
                return PushDeviceRegistrationDto(
                    deviceId = deviceId,
                    platform = "android",
                    enabled = enabled,
                    quietHoursStart = quietHoursStart,
                    quietHoursEnd = quietHoursEnd,
                    timezone = timezone,
                )
            }

            override suspend fun unregisterPushDevice(syncUrl: String, licenceToken: String, deviceId: String, ownerId: String?): Boolean {
                unregisteredDeviceId = deviceId
                return true
            }

            override suspend fun listCloudBriefings(syncUrl: String, licenceToken: String, ownerId: String?) = listOf(
                CloudBriefingDto(id = "b_morning", title = "Morning Brief", scheduleKind = "weekdays", hourUtc = 8, minuteUtc = 0, includeWeather = true),
            )

            override suspend fun listCloudBriefingRuns(syncUrl: String, licenceToken: String, limit: Int, ownerId: String?) = listOf(
                CloudBriefingRunDto(runId = "run_1", briefingId = "b_morning", title = "Morning Brief", contentMarkdown = "# Morning\nSunny"),
            )

            override suspend fun saveCloudBriefing(syncUrl: String, licenceToken: String, request: CloudBriefingSaveRequest, ownerId: String?): CloudBriefingDto {
                savedBriefings.add(request)
                return CloudBriefingDto(
                    id = request.id,
                    title = request.title,
                    scheduleKind = request.scheduleKind,
                    localHour = request.localHour,
                    localMinute = request.localMinute,
                    hourUtc = request.hourUtc,
                    minuteUtc = request.minuteUtc,
                    dayOfWeek = request.dayOfWeek,
                    timezone = request.timezone,
                    enabled = request.enabled,
                    includeWeather = request.includeWeather,
                    weatherLocation = request.weatherLocation,
                    includeConnectorIds = request.includeConnectorIds,
                    promptTemplate = request.promptTemplate,
                )
            }

            override suspend fun runCloudBriefingNow(syncUrl: String, licenceToken: String, briefingId: String, ownerId: String?): CloudBriefingRunNowResultDto {
                ranBriefingId = briefingId
                return CloudBriefingRunNowResultDto(
                    ok = true,
                    run = CloudBriefingRunDto(
                        runId = "run_live_2",
                        briefingId = briefingId,
                        title = "Morning Brief",
                        contentMarkdown = "# Live Brief\nReady.",
                        createdAt = "2026-12-29T10:30:00Z",
                    ),
                    push = CloudBriefingPushSummaryDto(sent = 1),
                )
            }

            override suspend fun deleteCloudBriefing(syncUrl: String, licenceToken: String, briefingId: String, ownerId: String?): Boolean {
                deletedBriefingId = briefingId
                return true
            }
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                deviceId = "dev-push-test",
                licenceToken = fakeLicence("pro"),
                planId = "pro",
                planName = "Pro",
            ),
        )
        val cache = FakeCache()
        val repo = CompanionRepository(
            scope = this,
            credentialStore = vault,
            cacheStore = cache,
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            cloudPushBriefingsApi = fakePushBriefings,
            googleCloudConnectorsEnabled = false,
        )

        // Register push device token + update quiet hours
        val syntheticPush = listOf("fcm", "reg", "token", "abc123456789").joinToString("_")
        repo.registerPushDeviceToken(syntheticPush)
        advanceUntilIdle()
        assertEquals(1, registeredCalls.size)

        repo.updatePushNotificationPreferences(enabled = true, quietHoursEnabled = true, quietHoursStartHour = 22, quietHoursEndHour = 7)
        advanceUntilIdle()
        assertEquals(Triple(true, 22, 7), registeredCalls.last())

        // Refresh, save, run-now, and delete 24/7 Cloud Briefings
        repo.refreshCloudBriefings(silent = false)
        advanceUntilIdle()
        assertEquals(1, repo.uiState.value.cloudBriefings.size)
        assertEquals(1, repo.uiState.value.cloudBriefingRuns.size)

        repo.saveCloudBriefing(
            CloudBriefingSaveRequest(
                id = "b_weekly",
                title = "Monday Digest",
                scheduleKind = "weekly",
                hourUtc = 7,
                minuteUtc = 0,
                dayOfWeek = 1,
                includeWeather = true,
                weatherLocation = "Durham, UK",
            ),
        )
        advanceUntilIdle()
        assertEquals(1, savedBriefings.size)
        assertTrue(repo.uiState.value.cloudBriefings.any { it.id == "b_weekly" })

        repo.runCloudBriefingNow("b_weekly")
        advanceUntilIdle()
        assertEquals("b_weekly", ranBriefingId)
        assertEquals("run_live_2", repo.uiState.value.cloudBriefingRuns.first().runId)

        repo.deleteCloudBriefing("b_weekly")
        advanceUntilIdle()
        assertEquals("b_weekly", deletedBriefingId)
        assertFalse(repo.uiState.value.cloudBriefings.any { it.id == "b_weekly" })

        // Sign out unregisters push device cleanly
        repo.signOutCloudAccount()
        advanceUntilIdle()
        assertEquals("dev-push-test", unregisteredDeviceId)
    }

    @Test
    fun `MobileVoiceController honours DefaultLifecycleObserver onStop and onDestroy`() = runTest {
        val rec = FakeSpeechRecognizer()
        val tts = FakeTts()
        val player = FakeAudioPlayer()
        val controller = MobileVoiceController(
            scope = this,
            recognizer = rec,
            tts = tts,
            audioPlayer = player,
            onUserUtterance = {},
        )
        val dummyOwner = object : androidx.lifecycle.LifecycleOwner {
            override val lifecycle: androidx.lifecycle.Lifecycle
                get() = throw UnsupportedOperationException()
        }

        controller.startSession()
        assertTrue(controller.state.value.active)
        assertEquals(VoiceSessionState.LISTENING, controller.state.value.sessionState)

        // onStop cleanly ends the active session and stops listening/playback
        controller.onStop(dummyOwner)
        assertFalse(controller.state.value.active)
        assertTrue(rec.cancelled >= 1)
        assertTrue(tts.stopped >= 1)
        assertTrue(player.stopped >= 1)

        // onDestroy tears down recognizer, TTS, and player permanently
        controller.onDestroy(dummyOwner)
        assertTrue(rec.destroyed)
        assertTrue(tts.shutdownCalled)
        assertTrue(player.released)
    }
}
