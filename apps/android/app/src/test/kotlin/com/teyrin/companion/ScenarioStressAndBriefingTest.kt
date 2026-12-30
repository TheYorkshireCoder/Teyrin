package com.teyrin.companion

import com.teyrin.companion.data.AttachmentUploadRequestDto
import com.teyrin.companion.data.BootstrapResponseDto
import com.teyrin.companion.data.BuildPlanRequestDto
import com.teyrin.companion.data.BuildStartRequestDto
import com.teyrin.companion.data.CachedSnapshot
import com.teyrin.companion.data.ChatMessageDto
import com.teyrin.companion.data.ChatStartRequestDto
import com.teyrin.companion.data.ChatStartResponseDto
import com.teyrin.companion.data.ChiefOfStaffBriefingDto
import com.teyrin.companion.data.ChiefOfStaffSectionDto
import com.teyrin.companion.data.ChiefOfStaffProposalDto
import com.teyrin.companion.data.ChiefOfStaffSourceCoverageDto
import com.teyrin.companion.data.CitationDto
import com.teyrin.companion.data.CloudAccountVaultV1
import com.teyrin.companion.data.CloudSearchImageItem
import com.teyrin.companion.data.CloudSearchResultItem
import com.teyrin.companion.data.CloudWebSearchResult
import com.teyrin.companion.data.CompanionApi
import com.teyrin.companion.data.CompanionCacheStore
import com.teyrin.companion.data.CompanionCredentialStore
import com.teyrin.companion.data.CompanionCredentials
import com.teyrin.companion.data.CompanionPreferences
import com.teyrin.companion.data.CompanionRepository
import com.teyrin.companion.data.CompanionSocket
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.ConversationDetailDto
import com.teyrin.companion.data.DirectAiGateway
import com.teyrin.companion.data.DirectChatTurn
import com.teyrin.companion.data.DirectModelStepResult
import com.teyrin.companion.data.DirectToolCall
import com.teyrin.companion.data.DirectToolDefinition
import com.teyrin.companion.data.EphemeralIncognitoAttachmentRequestDto
import com.teyrin.companion.data.IssuedActivationCode
import com.teyrin.companion.data.MobileCloudResearch
import com.teyrin.companion.data.MobileDocumentExporter
import com.teyrin.companion.data.MobileWeatherForecast
import com.teyrin.companion.data.MobileWeatherSlot
import com.teyrin.companion.data.ModelOptionDto
import com.teyrin.companion.data.OkHttpDirectAiClient
import com.teyrin.companion.data.OutboxItem
import com.teyrin.companion.data.PairRequestDto
import com.teyrin.companion.data.PairResponseDto
import com.teyrin.companion.data.PendingAttachment
import com.teyrin.companion.data.RegionalFormatting
import com.teyrin.companion.data.ReleaseActionRequestDto
import com.teyrin.companion.data.ToolStepDto
import com.teyrin.companion.data.WikimediaPlaceGalleryResult
import com.teyrin.companion.data.WsEnvelopeDto
import com.teyrin.companion.data.parseComputerModelValue
import com.teyrin.companion.data.sanitizeOutboxModelRoute
import com.teyrin.companion.ui.formatChiefOfStaffCoverage
import com.teyrin.companion.ui.formatChiefOfStaffHeadlineAndSummary
import com.teyrin.companion.ui.isIdleChiefOfStaffBriefing
import com.teyrin.companion.ui.isPlaceholderBriefingItem
import com.teyrin.companion.ui.meaningfulBriefingSections
import com.teyrin.companion.ui.questionToTryAgain
import com.teyrin.companion.ui.replyHasCompletedSideEffect
import java.io.File
import java.io.IOException
import java.nio.charset.StandardCharsets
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
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ScenarioStressAndBriefingTest {
    private fun createTempDir(): File = Files.createTempDirectory("teyrin_qa_stress").toFile()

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
        override suspend fun listModels(creds: CompanionCredentials) = emptyList<ModelOptionDto>()
        override suspend fun getConversation(creds: CompanionCredentials, conversationId: String): ConversationDetailDto = throw UnsupportedOperationException()
        override suspend fun renameConversation(creds: CompanionCredentials, conversationId: String, title: String): ConversationDetailDto = throw UnsupportedOperationException()
        override suspend fun pinConversation(creds: CompanionCredentials, conversationId: String, pinned: Boolean): ConversationDetailDto = throw UnsupportedOperationException()
        override suspend fun deleteConversation(creds: CompanionCredentials, conversationId: String) {}
        override suspend fun startChat(creds: CompanionCredentials, request: ChatStartRequestDto): ChatStartResponseDto = throw UnsupportedOperationException()
        override suspend fun cancelChat(creds: CompanionCredentials, runId: String) {}
        override suspend fun clearIncognito(creds: CompanionCredentials, conversationId: String) {}
        override suspend fun uploadAttachment(creds: CompanionCredentials, request: AttachmentUploadRequestDto) = throw UnsupportedOperationException()
        override suspend fun uploadEphemeralIncognitoAttachment(creds: CompanionCredentials, request: EphemeralIncognitoAttachmentRequestDto) = throw UnsupportedOperationException()
        override suspend fun downloadArtifact(creds: CompanionCredentials, artifactId: String, versionId: String, destFile: File): File = throw UnsupportedOperationException()
        override suspend fun selectProject(creds: CompanionCredentials, projectId: String) = throw UnsupportedOperationException()
        override suspend fun listCodeWorkspaces(creds: CompanionCredentials) = throw UnsupportedOperationException()
        override suspend fun selectCodeWorkspace(creds: CompanionCredentials, codeWorkspaceId: String?) = throw UnsupportedOperationException()
        override suspend fun getMissionControl(creds: CompanionCredentials) = throw UnsupportedOperationException()
        override suspend fun performMissionControlStepAction(creds: CompanionCredentials, goalRunId: String, stepId: String, action: String) = throw UnsupportedOperationException()
        override suspend fun getMissionControlDiff(creds: CompanionCredentials, goalRunId: String) = throw UnsupportedOperationException()
        override suspend fun mergeMissionControlGoal(creds: CompanionCredentials, goalRunId: String, expectedCommitSha: String) = throw UnsupportedOperationException()
        override suspend fun getBuildRelease(creds: CompanionCredentials) = throw UnsupportedOperationException()
        override suspend fun planBuild(creds: CompanionCredentials, request: BuildPlanRequestDto) = throw UnsupportedOperationException()
        override suspend fun startBuild(creds: CompanionCredentials, request: BuildStartRequestDto) = throw UnsupportedOperationException()
        override suspend fun getBuildOperation(creds: CompanionCredentials, operationId: String) = throw UnsupportedOperationException()
        override suspend fun cancelBuildOperation(creds: CompanionCredentials, operationId: String) = throw UnsupportedOperationException()
        override suspend fun getReleaseApproval(creds: CompanionCredentials, runId: String, purpose: String) = throw UnsupportedOperationException()
        override suspend fun performReleaseAction(creds: CompanionCredentials, runId: String, request: ReleaseActionRequestDto) = throw UnsupportedOperationException()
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
            onStateChanged: (ConnectionState) -> Unit,
            onEvent: (WsEnvelopeDto) -> Unit,
        ) {}
        override fun disconnect() {}
    }

    private fun fakeLicence(plan: String = "pro"): String {
        val payload = """{"subscriptionId":"sub_1","deviceId":"dev_1","plan":"$plan","paidThrough":4102444800,"expiresAt":4102444800}"""
        val b64 = Base64.getUrlEncoder().withoutPadding().encodeToString(payload.toByteArray(Charsets.UTF_8))
        return "teyrin1.$b64.sig"
    }

    private fun fakeForecast(location: String, tomorrow: Boolean, minC: Int = 6, maxC: Int = 9) = MobileWeatherForecast(
        location = location,
        dateLabel = if (tomorrow) "Tomorrow" else "Today",
        tempRangeC = "${minC}–${maxC}°C",
        summary = "Mostly dry and partly cloudy",
        windSummary = "Wind up to 16 km/h",
        bestWindow = "Mostly dry through the day",
        hourly = listOf(
            MobileWeatherSlot("09:00", minC, 5, "partly_cloudy", 12),
            MobileWeatherSlot("13:00", maxC, 10, "sun", 16),
        ),
    )

    // =========================================================================
    // 1. Quiet-day Chief of Staff card (AutomationsScreen.kt)
    // =========================================================================

    @Test
    fun `placeholder briefing items and empty sections are filtered accurately`() {
        val placeholders = listOf(
            "",
            "   ",
            "No active projects",
            "• No active specialists right now",
            "No commitments tracked",
            "No pending approvals",
            "0 proposals awaiting review",
            "Chief of staff briefing generated",
            "Chief of Staff briefing generated.",
            "Briefing completed — nothing due",
            "None pending",
            "Nothing pending",
            "Nothing waiting",
            "Nothing active",
            "All clear.",
        )
        placeholders.forEach { item ->
            assertTrue("Expected placeholder: '$item'", isPlaceholderBriefingItem(item))
        }

        val meaningful = listOf(
            "Meeting with Sarah at 10:00",
            "Draft reply to Alex about Q1 invoice",
            "Approve release build (no pending blockers)",
            "Call dentist before 5pm",
            "No approval received from legal for £50k contract — chase Friday",
            "No blockers on payroll except bank holiday cutoff",
            "No meetings moved — board pack still needs sign-off",
            "No active SLA breach, but disk is at 94%",
        )
        meaningful.forEach { item ->
            assertFalse("Expected meaningful item: '$item'", isPlaceholderBriefingItem(item))
        }

        val sections = listOf(
            ChiefOfStaffSectionDto(
                title = "Projects",
                items = listOf("No active projects", "None pending"),
            ),
            ChiefOfStaffSectionDto(
                title = "Today",
                items = listOf("No commitments due", "Meeting with Sarah at 10:00"),
            ),
        )
        val filtered = meaningfulBriefingSections(sections)
        assertEquals(1, filtered.size)
        assertEquals("Today", filtered[0].title)
        assertEquals(listOf("Meeting with Sarah at 10:00"), filtered[0].items)
    }

    @Test
    fun `quiet legacy briefing displays All quiet today when sources are fresh and Ready when you are otherwise`() {
        val legacyQuietSections = listOf(
            ChiefOfStaffSectionDto(title = "Projects", items = listOf("No active projects")),
            ChiefOfStaffSectionDto(title = "Proposals", items = listOf("0 proposals awaiting approval")),
            ChiefOfStaffSectionDto(title = "Summary", items = listOf("Chief of staff briefing generated.")),
        )

        val quietWithFreshSources = ChiefOfStaffBriefingDto(
            generatedAt = "2026-12-30T08:00:00Z",
            headline = "Briefing completed, no active projects",
            summary = "0 active specialist(s) across 0 assigned project(s); $0.00 spent today.",
            sections = legacyQuietSections,
            coverage = listOf(
                ChiefOfStaffSourceCoverageDto(source = "calendar", status = "fresh"),
                ChiefOfStaffSourceCoverageDto(source = "inbox", status = "ok"),
                ChiefOfStaffSourceCoverageDto(source = "commitments", status = "off"),
            ),
        )
        assertTrue(isIdleChiefOfStaffBriefing(quietWithFreshSources, activeSpecialistCount = 0, hasScheduledAutomations = true))
        val (hQuiet, sQuiet) = formatChiefOfStaffHeadlineAndSummary(
            briefing = quietWithFreshSources,
            activeSpecialistCount = 0,
            hasScheduledAutomations = true,
            isUnpaired = false,
        )
        assertEquals("All quiet today", hQuiet)
        assertFalse(sQuiet.contains("no active projects", ignoreCase = true))
        assertFalse(sQuiet.contains("specialist(s)"))
        assertNull(formatChiefOfStaffCoverage(quietWithFreshSources.coverage, isIdleCard = true))
        assertNull(formatChiefOfStaffCoverage(quietWithFreshSources.coverage, isIdleCard = false))

        val quietNothingConnected = quietWithFreshSources.copy(
            coverage = listOf(ChiefOfStaffSourceCoverageDto(source = "commitments", status = "off")),
        )
        val (hReady, sReady) = formatChiefOfStaffHeadlineAndSummary(
            briefing = quietNothingConnected,
            activeSpecialistCount = 0,
            hasScheduledAutomations = false,
            isUnpaired = false,
        )
        assertEquals("Ready when you are", hReady)
        assertTrue(sReady.contains("Brief me"))

        // Non-idle when a real proposal or real item or active specialist exists.
        val withRealProposal = quietWithFreshSources.copy(
            proposals = listOf(
                ChiefOfStaffProposalDto(id = "p1", objective = "Prepare board deck", status = "pending"),
            ),
        )
        assertFalse(isIdleChiefOfStaffBriefing(withRealProposal, activeSpecialistCount = 0, hasScheduledAutomations = false))

        // commitments: off MUST NEVER appear standalone even on non-idle cards, while real errors/stale stay highlighted.
        assertNull(
            formatChiefOfStaffCoverage(
                listOf(ChiefOfStaffSourceCoverageDto(source = "commitments", status = "off")),
                isIdleCard = false,
            ),
        )
        val staleCalIdle = formatChiefOfStaffCoverage(
            listOf(
                ChiefOfStaffSourceCoverageDto(source = "calendar", status = "stale"),
                ChiefOfStaffSourceCoverageDto(source = "commitments", status = "off"),
            ),
            isIdleCard = true,
        )
        assertNotNull(staleCalIdle)
        assertTrue(staleCalIdle!!.isError)
        assertTrue(staleCalIdle.text.contains("Calendar check is out of date"))
        assertFalse(staleCalIdle.text.contains("Commitments", ignoreCase = true))

        val partialCal = formatChiefOfStaffCoverage(
            listOf(ChiefOfStaffSourceCoverageDto(source = "calendar", status = "partial", detail = "Work timed out")),
            isIdleCard = false,
        )
        assertNotNull(partialCal)
        assertTrue(partialCal!!.isError)
        assertTrue(partialCal.text.contains("Work timed out"))

        val inboxErr = formatChiefOfStaffCoverage(
            listOf(ChiefOfStaffSourceCoverageDto(source = "inbox", status = "error")),
            isIdleCard = true,
        )
        assertNotNull(inboxErr)
        assertTrue(inboxErr!!.isError)
        assertTrue(inboxErr.text.contains("Inbox: error"))
    }

    // =========================================================================
    // 2. Follow-up turns after weather / gallery cards (9-step live chain)
    // =========================================================================

    @Test
    fun `nine-step follow-up chain strips old cards from history and avoids re-attaching them`() = runTest {
        val capturedTurns = mutableListOf<List<DirectChatTurn>>()
        val weatherCalls = mutableListOf<Pair<String?, Boolean>>()
        val galleryCalls = mutableListOf<String>()
        var scriptStep = 0

        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = throw UnsupportedOperationException()
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro")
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
                capturedTurns.add(messages)
                if (messages.lastOrNull()?.role == "tool") {
                    return DirectModelStepResult(
                        text = when (scriptStep) {
                            1 -> "Consett is cool and dry today."
                            2 -> "Parking is free near the town centre. ```teyrin-weather\n{\"location\":\"Consett, United Kingdom\",\"dateLabel\":\"Today\"}\n```"
                            6 -> "Corbridge looks bright and mild today."
                            7 -> "Tomorrow in Corbridge is cool and dry."
                            9 -> "York is dry and crisp today."
                            else -> "Here is what I found."
                        },
                    )
                }
                return when (scriptStep) {
                    1 -> DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "w1",
                                name = MobileCloudResearch.TOOL_WEATHER_CHECK,
                                arguments = buildJsonObject {
                                    put("location", "Consett, UK")
                                    put("tomorrow", false)
                                },
                                rawArguments = """{"location":"Consett, UK","tomorrow":false}""",
                            ),
                        ),
                    )
                    2 -> DirectModelStepResult(
                        text = "",
                        // Model redundantly tries to re-check Consett today — repository must NOT re-attach card!
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "w2",
                                name = MobileCloudResearch.TOOL_WEATHER_CHECK,
                                arguments = buildJsonObject {
                                    put("location", "Consett, UK")
                                    put("tomorrow", false)
                                },
                                rawArguments = """{"location":"Consett, UK","tomorrow":false}""",
                            ),
                        ),
                    )
                    3 -> DirectModelStepResult(text = "The Derwent Walk pub welcomes dogs on leads.")
                    4 -> DirectModelStepResult(text = "Gibside is a scenic National Trust estate.")
                    5 -> DirectModelStepResult(text = "Gibside has a large visitor car park.")
                    6 -> DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "w6",
                                name = MobileCloudResearch.TOOL_WEATHER_CHECK,
                                arguments = buildJsonObject {
                                    put("location", "Corbridge, UK")
                                    put("tomorrow", false)
                                },
                                rawArguments = """{"location":"Corbridge, UK","tomorrow":false}""",
                            ),
                        ),
                    )
                    7 -> DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "w7",
                                name = MobileCloudResearch.TOOL_WEATHER_CHECK,
                                arguments = buildJsonObject {
                                    put("location", "Corbridge, UK")
                                    put("tomorrow", true)
                                },
                                rawArguments = """{"location":"Corbridge, UK","tomorrow":true}""",
                            ),
                        ),
                    )
                    8 -> DirectModelStepResult(text = "Short version: go tomorrow morning.")
                    9 -> DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "w9",
                                name = MobileCloudResearch.TOOL_WEATHER_CHECK,
                                arguments = buildJsonObject {
                                    put("location", "York, UK")
                                    put("tomorrow", false)
                                },
                                rawArguments = """{"location":"York, UK","tomorrow":false}""",
                            ),
                        ),
                    )
                    else -> DirectModelStepResult(text = "Done.")
                }
            }

            override suspend fun fetchOpenMeteoWeatherWithRegion(
                locationQuery: String?,
                approxLat: Double?,
                approxLon: Double?,
                tomorrow: Boolean,
                preferredCountryCode: String?,
            ): MobileWeatherForecast {
                weatherCalls.add(locationQuery to tomorrow)
                val label = when {
                    locationQuery?.contains("Corbridge", ignoreCase = true) == true -> "Corbridge, United Kingdom"
                    locationQuery?.contains("York", ignoreCase = true) == true -> "York, United Kingdom"
                    else -> "Consett, United Kingdom"
                }
                return fakeForecast(label, tomorrow)
            }

            override suspend fun fetchWikimediaPlaceGallery(subject: String): WikimediaPlaceGalleryResult {
                galleryCalls.add(subject)
                return WikimediaPlaceGalleryResult(
                    title = "Gibside",
                    images = listOf(
                        CloudSearchImageItem(
                            url = "https://upload.wikimedia.org/gibside.jpg",
                            alt = "Gibside avenue",
                            sourceUrl = "https://en.wikipedia.org/wiki/Gibside",
                            attribution = "Wikimedia Commons",
                        ),
                    ),
                )
            }
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                deviceId = "dev_chain",
                planId = "pro",
                licenceToken = fakeLicence("pro"),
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
            directAi = fakeDirect,
        )
        repo.setRegionCountry("GB")
        advanceUntilIdle()

        val prompts = listOf(
            "What's the weather in Consett?",
            "What about parking?",
            "Any dog-friendly pubs?",
            "Tell me about Gibside",
            "What about parking at Gibside?",
            "Could we do Corbridge and Hexham instead?",
            "What about tomorrow?",
            "Make it shorter",
            "Now check weather in York",
        )
        for ((idx, prompt) in prompts.withIndex()) {
            scriptStep = idx + 1
            repo.sendMessage(prompt)
            advanceUntilIdle()
        }

        val assistantReplies = repo.uiState.value.activeMessages.filter { it.role == "assistant" }
        assertEquals(9, assistantReplies.size)

        // Turn 1: Consett weather card attached
        assertTrue(assistantReplies[0].content.contains("```teyrin-weather"))
        assertTrue(assistantReplies[0].content.contains("Consett, United Kingdom"))

        // Turn 2 ("What about parking?"): old weather card NOT re-attached even though model echoed it & called weather_check
        assertFalse(assistantReplies[1].content.contains("```teyrin-weather"))
        assertTrue(assistantReplies[1].content.contains("Parking is free"))

        // Turn 3 ("Any dog-friendly pubs?"): no weather or gallery card
        assertFalse(assistantReplies[2].content.contains("```teyrin-weather"))
        assertFalse(assistantReplies[2].content.contains("```teyrin-gallery"))

        // Turn 4 ("Tell me about Gibside"): Gibside gallery card attached
        assertTrue(assistantReplies[3].content.contains("```teyrin-gallery"))
        assertEquals(listOf("Gibside"), galleryCalls)

        // Turn 5 ("What about parking at Gibside?"): Gibside gallery NOT re-fetched or re-attached
        assertFalse(assistantReplies[4].content.contains("```teyrin-gallery"))
        assertEquals(listOf("Gibside"), galleryCalls)

        // Turn 6 ("Could we do Corbridge and Hexham instead?"): fresh Corbridge weather card attached
        assertTrue(assistantReplies[5].content.contains("```teyrin-weather"))
        assertTrue(assistantReplies[5].content.contains("Corbridge, United Kingdom"))
        assertTrue(assistantReplies[5].content.contains("\"Today\""))

        // Turn 7 ("What about tomorrow?"): fresh Corbridge TOMORROW weather card attached
        assertTrue(assistantReplies[6].content.contains("```teyrin-weather"))
        assertTrue(assistantReplies[6].content.contains("\"Tomorrow\""))

        // Turn 8 ("Make it shorter"): no card attached
        assertFalse(assistantReplies[7].content.contains("```teyrin-weather"))
        assertFalse(assistantReplies[7].content.contains("```teyrin-gallery"))

        // Turn 9 ("Now check weather in York"): fresh York weather card attached
        assertTrue(assistantReplies[8].content.contains("```teyrin-weather"))
        assertTrue(assistantReplies[8].content.contains("York, United Kingdom"))

        // Every model turn after Turn 1 must have prior weather/gallery JSON stripped from history
        capturedTurns.drop(1).forEach { turns ->
            turns.filter { it.role == "assistant" }.forEach { turn ->
                assertFalse("Old weather fence leaked into model history", turn.content.contains("```teyrin-weather"))
                assertFalse("Old gallery fence leaked into model history", turn.content.contains("```teyrin-gallery"))
            }
        }

        // Cross-device Desktop->Android weather key normalization deduplicates "England"/"Today · Wed 30 Dec"
        assertEquals(
            MobileCloudResearch.normalizeWeatherKey("Consett, England", "Today · Wed 30 Dec"),
            MobileCloudResearch.normalizeWeatherKey("Consett, United Kingdom", "Today"),
        )
        assertNotEquals(
            MobileCloudResearch.normalizeWeatherKey("Northumberland, United States", "Today"),
            MobileCloudResearch.normalizeWeatherKey("Northumberland, United Kingdom", "Today"),
        )
    }

    // =========================================================================
    // 3. International Region & Units & Open-Meteo Geocoding
    // =========================================================================

    @Test
    fun `regional formatting handles UK metric US and AUTO without double conversion or decimal mangling`() {
        assertEquals("uk", RegionalFormatting.resolveEffectiveUnitSystem("uk", "US"))
        assertEquals("metric", RegionalFormatting.resolveEffectiveUnitSystem("metric", "US"))
        assertEquals("us", RegionalFormatting.resolveEffectiveUnitSystem("us", "GB"))
        assertEquals("us", RegionalFormatting.resolveEffectiveUnitSystem("auto", "AUTO", localeCountry = "US", timeZoneId = "America/Chicago"))
        assertEquals("uk", RegionalFormatting.resolveEffectiveUnitSystem("auto", "AUTO", localeCountry = "US", timeZoneId = "Europe/London"))
        assertEquals("metric", RegionalFormatting.resolveEffectiveUnitSystem("auto", "AUTO", localeCountry = "US", timeZoneId = "Australia/Sydney"))
        assertEquals("metric", RegionalFormatting.resolveEffectiveUnitSystem("auto", "FR", localeCountry = "US", timeZoneId = "America/New_York"))

        // Already-Fahrenheit values must NOT be double-converted; mixed °F/°C still converts °C
        assertEquals("50–54°F", RegionalFormatting.formatTempRange("50–54°F", "us"))
        assertEquals("45°F to 50°F", RegionalFormatting.formatTempRange("45°F to 50°F", "us"))
        assertEquals("50–54°F (feels like 46°F)", RegionalFormatting.formatTempRange("50–54°F (feels like 8°C)", "us"))
        // Non-temperature bare ranges must NOT be converted or swallow trailing text
        assertEquals("High 59°F, low 50°F, 20-30% rain", RegionalFormatting.formatTempRange("High 15°C, low 10°C, 20-30% rain", "us"))
        assertEquals("10 to 12 km/h", RegionalFormatting.formatTempRange("10 to 12 km/h", "us"))
        assertEquals("9–5", RegionalFormatting.formatTempRange("9–5", "us"))
        assertEquals("50–54°F", RegionalFormatting.formatTempRange("10–12°", "us"))
        // "7°C to 10°C" and trailing parentheticals convert cleanly
        assertEquals("45–50°F", RegionalFormatting.formatTempRange("7°C to 10°C", "us"))
        assertEquals("50–54°F (feels like 46°F)", RegionalFormatting.formatTempRange("10–12°C (feels like 8°C)", "us"))
        assertEquals("28–37°F", RegionalFormatting.formatTempRange("-2–3°C", "us"))
        assertEquals("10–12°C", RegionalFormatting.formatTempRange("10–12°C", "uk"))
        assertEquals("10–12°C", RegionalFormatting.formatTempRange("10–12", "metric"))

        // Decimal wind/temperature values must NOT partially mangle digits after the decimal point
        assertEquals("Wind 7 mph", RegionalFormatting.formatWindSummary("Wind 10.5 km/h", "uk"))
        assertEquals("Wind 16 km/h", RegionalFormatting.formatWindSummary("Wind 10 mph", "metric"))
        assertEquals("feels like 37°F", RegionalFormatting.formatWindSummary("feels like 2.5°C", "us"))
        assertEquals("Wind 10–12 mph · feels like 46–50°F", RegionalFormatting.formatWindSummary("Wind 16–20 km/h · feels like 8–10°C", "us"))

        // Date format & currency labels
        assertEquals("30 Dec", RegionalFormatting.dateFormatLabel("dmy"))
        assertEquals("Dec 30", RegionalFormatting.dateFormatLabel("mdy"))
        assertEquals("2026-12-30", RegionalFormatting.dateFormatLabel("iso"))
        assertEquals("Auto", RegionalFormatting.dateFormatLabel("auto"))
        assertTrue(RegionalFormatting.currencyLabel("GBP").contains("£"))
        assertTrue(RegionalFormatting.currencyLabel("USD").contains("$"))
        assertTrue(RegionalFormatting.currencyLabel("EUR").contains("€"))
        assertTrue(RegionalFormatting.currencyLabel("AUD").contains("A$"))
        assertTrue(RegionalFormatting.currencyLabel("CAD").contains("CA$"))
    }

    @Test
    fun `open-meteo geocoding respects GB US AU FR and never hijacks US with UK county fallbacks`() = runTest {
        val requestedGeoQueries = mutableListOf<String>()

        fun geoItem(name: String, country: String, cc: String, lat: Double, lon: Double, pop: Long, admin1: String? = null) = buildJsonObject {
            put("name", name)
            put("country", country)
            put("country_code", cc)
            put("latitude", lat)
            put("longitude", lon)
            put("population", pop)
            if (admin1 != null) put("admin1", admin1)
        }

        val fakeCatalog = mapOf(
            "Alnwick" to listOf(geoItem("Alnwick", "United Kingdom", "GB", 55.41, -1.71, 8000)),
            "Northumberland" to listOf(
                geoItem("Northumberland", "United States", "US", 40.89, -76.79, 3800),
                geoItem("Northumberland", "United Kingdom", "GB", 55.20, -2.00, 9000),
            ),
            "Durham" to listOf(
                geoItem("Durham", "United States", "US", 35.99, -78.90, 283000),
                geoItem("Durham", "United Kingdom", "GB", 54.78, -1.57, 48000),
            ),
            "Consett" to listOf(geoItem("Consett", "United Kingdom", "GB", 54.85, -1.84, 24800)),
            "Truro" to listOf(geoItem("Truro", "United Kingdom", "GB", 50.26, -5.05, 19000)),
            "Keswick" to listOf(geoItem("Keswick", "United Kingdom", "GB", 54.60, -3.14, 5200)),
            "Cambridge" to listOf(
                geoItem("Cambridge", "United Kingdom", "GB", 52.20, 0.12, 145000),
                geoItem("Cambridge", "United States", "US", 42.37, -71.11, 118000),
            ),
            "Boston" to listOf(
                geoItem("Boston", "United Kingdom", "GB", 52.98, -0.03, 35000),
                geoItem("Boston", "United States", "US", 42.36, -71.06, 654000),
            ),
            "Austin" to listOf(geoItem("Austin", "United States", "US", 30.27, -97.74, 964000)),
            "Seattle" to listOf(geoItem("Seattle", "United States", "US", 47.61, -122.33, 737000, admin1 = "Washington")),
            "Melbourne" to listOf(
                geoItem("Melbourne", "Australia", "AU", -37.81, 144.96, 5078000),
                geoItem("Melbourne", "United States", "US", 28.08, -80.61, 84000),
            ),
            "Perth" to listOf(
                geoItem("Perth", "United Kingdom", "GB", 56.40, -3.43, 47000, admin1 = "Scotland"),
                geoItem("Perth", "Australia", "AU", -31.95, 115.86, 2059000, admin1 = "Western Australia"),
            ),
            "Berlin" to listOf(
                geoItem("Berlin", "United States", "US", 44.47, -71.19, 9500, admin1 = "New Hampshire"),
                geoItem("Berlin", "Germany", "DE", 52.52, 13.41, 3645000, admin1 = "Berlin"),
            ),
            "Munich" to listOf(
                geoItem("Munich", "Germany", "DE", 48.14, 11.58, 1472000, admin1 = "Bavaria"),
                geoItem("Munich", "United States", "US", 48.66, -98.84, 210, admin1 = "North Dakota"),
            ),
            "Sydney" to listOf(
                geoItem("Sydney", "Australia", "AU", -33.87, 151.21, 5312000),
                geoItem("Sydney", "Canada", "CA", 46.14, -60.19, 30000),
            ),
            "Paris" to listOf(
                geoItem("Paris", "United States", "US", 33.66, -95.56, 25000),
                geoItem("Paris", "France", "FR", 48.85, 2.35, 2140000),
            ),
        )

        val forecastPayload = buildJsonObject {
            put(
                "hourly",
                buildJsonObject {
                    put("time", buildJsonArray { (0..47).forEach { add(kotlinx.serialization.json.JsonPrimitive("2026-12-30T${"%02d".format(it % 24)}:00")) } })
                    put("temperature_2m", buildJsonArray { (0..47).forEach { add(kotlinx.serialization.json.JsonPrimitive(8.0)) } })
                    put("precipitation_probability", buildJsonArray { (0..47).forEach { add(kotlinx.serialization.json.JsonPrimitive(10.0)) } })
                    put("weather_code", buildJsonArray { (0..47).forEach { add(kotlinx.serialization.json.JsonPrimitive(2)) } })
                    put("wind_speed_10m", buildJsonArray { (0..47).forEach { add(kotlinx.serialization.json.JsonPrimitive(14.0)) } })
                },
            )
        }.toString()

        val client = OkHttpClient.Builder()
            .addInterceptor { chain ->
                val url = chain.request().url
                val bodyJson = if (url.host.contains("geocoding-api.open-meteo.com")) {
                    val name = url.queryParameter("name").orEmpty()
                    requestedGeoQueries.add(name)
                    val hits = fakeCatalog[name].orEmpty()
                    buildJsonObject { put("results", buildJsonArray { hits.forEach { add(it) } }) }.toString()
                } else {
                    forecastPayload
                }
                Response.Builder()
                    .request(chain.request())
                    .protocol(Protocol.HTTP_1_1)
                    .code(200)
                    .message("OK")
                    .body(bodyJson.toResponseBody("application/json".toMediaType()))
                    .build()
            }
            .build()

        val directClient = OkHttpDirectAiClient(client)

        val gbChecks = listOf(
            "Northumberland" to "Northumberland, United Kingdom",
            "Durham" to "Durham, United Kingdom",
            "Consett" to "Consett, United Kingdom",
            "Cornwall" to "Cornwall, United Kingdom",
            "Lake District" to "Lake District, United Kingdom",
            "Cambridge" to "Cambridge, United Kingdom",
        )
        for ((query, expected) in gbChecks) {
            val res = directClient.fetchOpenMeteoWeatherWithRegion(query, null, null, false, "GB")
            assertEquals("GB lookup for $query", expected, res?.location)
        }

        requestedGeoQueries.clear()
        val usChecks = listOf(
            "Northumberland" to "Northumberland, United States",
            "Cambridge" to "Cambridge, United States",
            "Boston" to "Boston, United States",
            "Austin" to "Austin, United States",
            "Seattle" to "Seattle, United States",
        )
        for ((query, expected) in usChecks) {
            val res = directClient.fetchOpenMeteoWeatherWithRegion(query, null, null, false, "US")
            assertEquals("US lookup for $query", expected, res?.location)
        }
        assertFalse("US Northumberland must NEVER query UK Alnwick fallback", "Alnwick" in requestedGeoQueries)

        // Explicit US state suffix beats GB country override!
        requestedGeoQueries.clear()
        val paRes = directClient.fetchOpenMeteoWeatherWithRegion("Northumberland, PA", null, null, false, "GB")
        assertEquals("Northumberland, United States", paRes?.location)
        assertFalse("Northumberland, PA must NEVER query UK Alnwick fallback", "Alnwick" in requestedGeoQueries)
        assertFalse("Geocode candidates must exclude 2-letter state code PA", "PA" in OkHttpDirectAiClient.buildGeocodeCandidates("Northumberland, PA"))

        val auChecks = listOf(
            "Melbourne" to "Melbourne, Australia",
            "Perth" to "Perth, Australia",
            "Sydney" to "Sydney, Australia",
        )
        for ((query, expected) in auChecks) {
            val res = directClient.fetchOpenMeteoWeatherWithRegion(query, null, null, false, "AU")
            assertEquals("AU lookup for $query", expected, res?.location)
        }

        val frRes = directClient.fetchOpenMeteoWeatherWithRegion("Paris", null, null, false, "FR")
        assertEquals("Paris, France", frRes?.location)

        // Ambiguous WA and DE qualifiers must NEVER misroute Perth, WA to US/GB or Berlin/Munich, DE to US Delaware!
        assertEquals("Perth, Australia", directClient.fetchOpenMeteoWeatherWithRegion("Perth, WA", null, null, false, "AU")?.location)
        assertEquals("Perth, Australia", directClient.fetchOpenMeteoWeatherWithRegion("Perth, WA", null, null, false, "GB")?.location)
        assertEquals("Perth, Australia", directClient.fetchOpenMeteoWeatherWithRegion("Perth, WA", null, null, false, "US")?.location)
        assertEquals("Seattle, United States", directClient.fetchOpenMeteoWeatherWithRegion("Seattle, WA", null, null, false, "GB")?.location)
        assertEquals("Seattle, United States", directClient.fetchOpenMeteoWeatherWithRegion("Seattle, WA", null, null, false, "US")?.location)
        assertEquals("Berlin, Germany", directClient.fetchOpenMeteoWeatherWithRegion("Berlin, DE", null, null, false, "US")?.location)
        assertEquals("Munich, Germany", directClient.fetchOpenMeteoWeatherWithRegion("Munich, DE", null, null, false, "GB")?.location)

        // Short country/state codes are excluded from fallback geocode candidates.
        assertFalse("GB" in OkHttpDirectAiClient.buildGeocodeCandidates("Cambridge, GB"))
        assertFalse("FR" in OkHttpDirectAiClient.buildGeocodeCandidates("Paris, FR"))
        assertFalse("Australia" in OkHttpDirectAiClient.buildGeocodeCandidates("Melbourne, Australia"))
    }

    // =========================================================================
    // 4. Android-to-Mac parseComputerModelValue & outbox sanitization
    // =========================================================================

    @Test
    fun `parseComputerModelValue and outbox sanitization handle every route variant safely`() {
        val fullCatalog = listOf(
            ModelOptionDto("teyrin|nemotron-3.5-lightning-free", "teyrin", "nemotron-3.5-lightning-free", "Nemotron Free", "Teyrin", false),
            ModelOptionDto("openrouter|mistralai/mistral-5-flash", "openrouter", "mistralai/mistral-5-flash", "Mistral 5 Flash", "OpenRouter", false),
            ModelOptionDto("openrouter|deepseek/deepseek-v4.1-flash:free", "openrouter", "deepseek/deepseek-v4.1-flash:free", "DeepSeek V4.1 Free", "OpenRouter", false),
            ModelOptionDto("anthropic|claude-sonnet-4-6", "anthropic", "claude-sonnet-4-6", "Claude Sonnet 4.6", "Anthropic", false),
            ModelOptionDto("ollama|qwen3:32b", "ollama", "qwen3:32b", "Qwen 3 32B", "Ollama", true),
            ModelOptionDto("openai|gpt-5.4", "openai", "gpt-5.4", "GPT-5.4", "OpenAI", false),
            ModelOptionDto("mistral|mistral-5-flash-latest", "mistral", "mistral-5-flash-latest", "Mistral 5 Flash", "Mistral", false),
            ModelOptionDto("deepseek|deepseek-chat", "deepseek", "deepseek-chat", "DeepSeek Chat", "DeepSeek", false),
        )

        assertEquals("auto" to null, parseComputerModelValue("auto", fullCatalog))
        assertEquals("auto" to null, parseComputerModelValue("", fullCatalog))
        assertEquals("auto" to null, parseComputerModelValue("   \t  ", fullCatalog))
        assertEquals("teyrin" to "nemotron-3.5-lightning-free", parseComputerModelValue("direct:teyrin:nemotron-3.5-lightning-free", fullCatalog))
        assertEquals("openrouter" to "mistralai/mistral-5-flash", parseComputerModelValue("direct:openrouter:mistralai/mistral-5-flash", fullCatalog))
        assertEquals("openrouter" to "deepseek/deepseek-v4.1-flash:free", parseComputerModelValue("direct:openrouter:deepseek/deepseek-v4.1-flash:free", fullCatalog))
        assertEquals("anthropic" to "claude-sonnet-4-6", parseComputerModelValue("direct:anthropic:claude-sonnet-4-6", fullCatalog))
        assertEquals("ollama" to "qwen3:32b", parseComputerModelValue("direct:ollama:qwen3:32b", fullCatalog))
        assertEquals("openai" to "gpt-5.4", parseComputerModelValue("direct:openai:gpt-5.4", fullCatalog))
        assertEquals("mistral" to "mistral-5-flash-latest", parseComputerModelValue("direct:mistral:mistral-5-flash-latest", fullCatalog))
        assertEquals("deepseek" to "deepseek-chat", parseComputerModelValue("direct:deepseek:deepseek-chat", fullCatalog))
        assertEquals("openai" to "gpt-5.4", parseComputerModelValue("openai|gpt-5.4", fullCatalog))
        assertEquals("auto" to null, parseComputerModelValue("|gpt-5.4", fullCatalog))
        assertEquals("openai" to null, parseComputerModelValue("openai|", fullCatalog))
        assertEquals("auto" to null, parseComputerModelValue("direct:unknown:foo", fullCatalog))
        assertEquals("auto" to null, parseComputerModelValue("DIRECT:openai:gpt-5.4", fullCatalog))
        assertEquals("auto" to null, parseComputerModelValue("unknown/model", fullCatalog))

        // Outbox flush sanitization
        assertEquals("auto" to null, sanitizeOutboxModelRoute("   ", "gpt-5.4", fullCatalog))
        assertEquals("openai" to "gpt-5.4", sanitizeOutboxModelRoute("direct:openai", "gpt-5.4", fullCatalog))
        assertEquals("openrouter" to "deepseek/deepseek-v4.1-flash:free", sanitizeOutboxModelRoute("direct:openrouter:deepseek/deepseek-v4.1-flash:free", "stale", fullCatalog))
        assertEquals("auto" to null, sanitizeOutboxModelRoute("direct:unknown:foo", null, fullCatalog))
        assertEquals("auto:balanced" to null, sanitizeOutboxModelRoute("auto:balanced", null, fullCatalog))
        assertEquals("auto" to null, sanitizeOutboxModelRoute("direct:teyrin", "nemotron-3.5-lightning-free", listOf(ModelOptionDto("openai|gpt-5.4", "openai", "gpt-5.4", "GPT-5.4", "OpenAI", false))))
    }

    // =========================================================================
    // 5. Citations, Retry attachment isolation, Side-effects, Incognito, Empty reply
    // =========================================================================

    @Test
    fun `sanitizeCitations strips unverified source tags outside code blocks and preserves code verbatim`() {
        val raw = buildString {
            appendLine("Confirmed fact [[source:c1]] and bogus [[source:ID]] [source:missing] [source] [[cite:nope]] .")
            appendLine("Inline literal `[[source:ID]]` and `[source:fake]` stay intact.")
            appendLine("```kotlin")
            appendLine("""val raw = "[[source:ID]] [[cite:fake]] [source]"""")
            appendLine("```")
        }
        val cleaned = MobileCloudResearch.sanitizeCitations(raw, setOf("c1"))
        assertTrue(cleaned.contains("Confirmed fact [[cite:c1]]"))
        assertFalse(cleaned.contains("[[source:c1]]"))
        assertFalse(cleaned.contains("[[cite:nope]]"))
        assertFalse(cleaned.contains("[source:missing]"))
        assertFalse(cleaned.contains(" ."))
        assertTrue(cleaned.contains("`[[source:ID]]`"))
        assertTrue(cleaned.contains("`[source:fake]`"))
        assertTrue(cleaned.contains("""val raw = "[[source:ID]] [[cite:fake]] [source]""""))

        // Export fallback converts verified citations and renders [unverified] for missing IDs
        val md = String(
            MobileDocumentExporter.exportMarkdownBytes(
                "Fact [[cite:c1]]. Unverified [[cite:missing_id]].",
                listOf(CitationDto("c1", "Official Site", "https://example.org/info")),
            ),
            StandardCharsets.UTF_8,
        )
        assertTrue(md.contains("[1]"))
        assertTrue(md.contains("[unverified]"))
    }

    @Test
    fun `retryStoppedReply keeps original attachment isolated from draft and blocks completed side effects`() = runTest {
        val capturedPrompts = mutableListOf<List<DirectChatTurn>>()
        var failFirst = true
        var attachedFileAccessible = true

        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = throw UnsupportedOperationException()
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro")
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
                capturedPrompts.add(messages)
                if (failFirst) {
                    failFirst = false
                    throw IOException("The model returned an empty reply.")
                }
                return DirectModelStepResult(text = "Retried successfully.")
            }
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                deviceId = "dev_retry",
                planId = "pro",
                licenceToken = fakeLicence("pro"),
                cloudWebSearchEnabled = false,
            ),
        )
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = vault,
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = fakeDirect,
            attachmentAccessChecker = { attachedFileAccessible },
        )

        val originalDoc = PendingAttachment(
            localId = "att_orig",
            fileName = "plan.txt",
            mimeType = "text/plain",
            sizeBytes = 12,
            dataBase64 = Base64.getEncoder().encodeToString("Original plan".toByteArray(Charsets.UTF_8)),
        )
        val draftDoc = PendingAttachment(
            localId = "att_draft",
            fileName = "unrelated.txt",
            mimeType = "text/plain",
            sizeBytes = 9,
            dataBase64 = Base64.getEncoder().encodeToString("Draft doc".toByteArray(Charsets.UTF_8)),
        )
        repo.addPendingAttachment(originalDoc)
        repo.sendMessage("Summarise my plan")
        advanceUntilIdle()

        val failedReply = repo.uiState.value.activeMessages.last()
        assertEquals("failed", failedReply.outcome)
        assertTrue(failedReply.content.contains("Tap Try again", ignoreCase = true))

        // Add an unrelated draft file before tapping Try again — it must NOT be stolen or cleared!
        repo.addPendingAttachment(draftDoc)
        repo.retryStoppedReply(failedReply.id)
        advanceUntilIdle()

        assertEquals(listOf("unrelated.txt"), repo.uiState.value.pendingAttachments.map { it.fileName })
        assertTrue(capturedPrompts.last().last().content.contains("Original plan"))
        assertFalse(capturedPrompts.last().last().content.contains("unrelated.txt"))

        // If the original attachment becomes inaccessible, retry must fail gracefully asking to reselect.
        attachedFileAccessible = false
        failFirst = true
        repo.addPendingAttachment(originalDoc)
        repo.sendMessage("Retry check")
        advanceUntilIdle()
        val secondFailed = repo.uiState.value.activeMessages.last()
        repo.retryStoppedReply(secondFailed.id)
        advanceUntilIdle()
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("reselect", ignoreCase = true))

        // Completed side-effect reply must NOT offer retry.
        val sideEffectReply = ChatMessageDto(
            id = "a_sent",
            role = "assistant",
            content = "Interrupted after sending email.",
            createdAt = "2026-12-30T09:00:00Z",
            outcome = "interrupted",
            toolSteps = listOf(ToolStepDto(id = "t1", name = "gmail.send", label = "Sent email", status = "done")),
        )
        assertTrue(replyHasCompletedSideEffect(sideEffectReply))
        assertNull(questionToTryAgain(listOf(ChatMessageDto("u1", "user", "Send it", "2026-12-30T08:59:00Z"), sideEffectReply), sideEffectReply))
    }

    @Test
    fun `empty reply retries once after tool step and fails cleanly when retry stays empty`() = runTest {
        var modelCalls = 0
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = throw UnsupportedOperationException()
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro")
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
                modelCalls++
                if (modelCalls == 1) {
                    return DirectModelStepResult(
                        text = "",
                        toolCalls = listOf(
                            DirectToolCall(
                                id = "s1",
                                name = MobileCloudResearch.TOOL_WEB_SEARCH,
                                arguments = buildJsonObject { put("query", "Corbridge parking") },
                                rawArguments = """{"query":"Corbridge parking"}""",
                            ),
                        ),
                    )
                }
                // Both round-1 answer and single nudge retry return empty!
                throw IOException("The model returned an empty reply.")
            }

            override suspend fun searchWeb(
                billingUrl: String,
                authToken: String,
                query: String,
                maxResults: Int,
                includeImages: Boolean,
            ) = CloudWebSearchResult(
                results = listOf(CloudSearchResultItem("Corbridge Parking", "https://example.org/parking", "Free car park.")),
            )
        }

        val vault = FakeVault(
            CloudAccountVaultV1(
                deviceId = "dev_empty",
                planId = "pro",
                licenceToken = fakeLicence("pro"),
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
            directAi = fakeDirect,
        )
        repo.sendMessage("Where can I park in Corbridge?")
        advanceUntilIdle()

        // Exactly 3 calls: round 0 tool call + round 1 empty + 1 nudge retry empty (NO infinite loop!).
        assertEquals(3, modelCalls)
        val failed = repo.uiState.value.activeMessages.last()
        assertEquals("failed", failed.outcome)
        assertEquals("The model didn't return a reply — tap Try again.", failed.content)
    }

    @Test
    fun `non-streaming blank model JSON throws empty reply instead of silent empty bubble`() = runTest {
        val emptyJsonClient = OkHttpClient.Builder()
            .addInterceptor { chain ->
                Response.Builder()
                    .request(chain.request())
                    .protocol(Protocol.HTTP_1_1)
                    .code(200)
                    .message("OK")
                    .body("""{"choices":[{"message":{"content":""}}]}""".toResponseBody("application/json".toMediaType()))
                    .build()
            }
            .build()
        val directClient = OkHttpDirectAiClient(emptyJsonClient)
        var threwEmpty = false
        try {
            directClient.streamTurnWithTools(
                providerId = "teyrin",
                modelId = "nemotron-3.5-lightning-free",
                messages = listOf(DirectChatTurn(role = "user", content = "Hi")),
                systemPrompt = null,
                tools = emptyList(),
                billingUrl = "https://billing.example.com",
                authToken = fakeLicence("pro"),
                onCallCreated = {},
                onDelta = {},
            )
        } catch (err: IOException) {
            threwEmpty = err.message?.contains("empty reply", ignoreCase = true) == true
        }
        assertTrue("Expected empty reply IOException for blank non-streaming JSON", threwEmpty)
    }

    @Test
    fun `standalone incognito keeps clear paired-computer error wording`() = runTest {
        val fakeDirect = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) =
                listOf("teyrinf1", "free", "sig").joinToString(".")
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = fakeLicence("pro")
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
        }
        val repo = CompanionRepository(
            scope = TestScope(testScheduler),
            credentialStore = FakeVault(),
            cacheStore = FakeCache(),
            api = StubApi(),
            socket = StubSocket(),
            cacheDir = createTempDir(),
            directAi = fakeDirect,
        )
        repo.startFreeStarter()
        advanceUntilIdle()
        repo.startIncognitoChat()
        advanceUntilIdle()
        repo.sendMessage("Private check")
        advanceUntilIdle()
        assertEquals("Incognito chats require a live connection to your computer.", repo.uiState.value.errorMessage)
        assertTrue(repo.uiState.value.activeMessages.isEmpty())
    }

    @Test
    fun regionalPrefsSyncCanonicalFormatLwwAndOpeningToneGuidance() {
        val prefs = CompanionPreferences(
            unitSystem = "uk",
            regionCountry = "GB",
            currencyDisplay = "GBP",
            dateFormat = "dmy",
            regionalUpdatedAt = "2026-12-30T10:00:00Z",
        )
        val payload = MobileCloudResearch.buildCanonicalRegionalPrefsPayload(prefs)
        assertEquals(
            """{"currencyDisplay":"GBP","dateFormat":"dmy","preferenceKind":"regional","regionCountry":"GB","schemaVersion":1,"unitSystem":"uk","updatedAt":"2026-12-30T10:00:00Z"}""",
            payload.toString(),
        )

        val parsed = MobileCloudResearch.parseSyncedRegionalPrefs(payload, fallbackUpdatedAt = "")
        assertNotNull(parsed)
        assertEquals("uk", parsed?.unitSystem)
        assertEquals("GB", parsed?.regionCountry)
        assertEquals("GBP", parsed?.currencyDisplay)
        assertEquals("dmy", parsed?.dateFormat)
        assertEquals("2026-12-30T10:00:00Z", parsed?.regionalUpdatedAt)

        // Wrong preferenceKind or unparseable timestamp must be ignored.
        assertNull(
            MobileCloudResearch.parseSyncedRegionalPrefs(
                buildJsonObject {
                    put("preferenceKind", "other")
                    put("updatedAt", "2026-12-30T10:00:00Z")
                },
                fallbackUpdatedAt = "",
            ),
        )
        assertNull(
            MobileCloudResearch.parseSyncedRegionalPrefs(
                buildJsonObject {
                    put("preferenceKind", "regional")
                    put("updatedAt", "not-a-date")
                },
                fallbackUpdatedAt = "",
            ),
        )

        // Everyday Cloud Chat prompt forbids tool-narration preamble and saved-memory meta-talk.
        val systemPrompt = MobileCloudResearch.buildEverydayChatSystemPrompt(
            hasTools = true,
            allowImageGeneration = false,
        )
        assertTrue(systemPrompt.contains("Start straight with the answer"))
        assertTrue(systemPrompt.contains("I've got the live weather"))
        assertTrue(systemPrompt.contains("from your saved memories"))
        assertTrue(systemPrompt.contains("never recommend events, markets, or activities whose dates already passed before today"))
        assertTrue(systemPrompt.contains("include today's exact date rather than a bare month name"))
    }
}
