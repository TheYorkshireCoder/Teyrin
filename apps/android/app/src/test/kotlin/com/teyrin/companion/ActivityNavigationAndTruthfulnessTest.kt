package com.teyrin.companion

import com.teyrin.companion.data.ApprovalItemDto
import com.teyrin.companion.data.BootstrapResponseDto
import com.teyrin.companion.data.BriefingSummaryDto
import com.teyrin.companion.data.ChiefOfStaffApproveResponseDto
import com.teyrin.companion.data.ChiefOfStaffBriefingDto
import com.teyrin.companion.data.ChiefOfStaffProposalDto
import com.teyrin.companion.data.ChiefOfStaffResponseDto
import com.teyrin.companion.data.BuildOperationDto
import com.teyrin.companion.data.BuildReleaseResponseDto
import com.teyrin.companion.data.CachedSnapshot
import com.teyrin.companion.data.CloudAccountVaultV1
import com.teyrin.companion.data.DirectAiGateway
import com.teyrin.companion.data.DirectChatTurn
import com.teyrin.companion.data.ChatMessageDto
import com.teyrin.companion.data.ChatStartRequestDto
import com.teyrin.companion.data.ChatStartResponseDto
import com.teyrin.companion.data.CodeWorkspacesResponseDto
import com.teyrin.companion.data.CompanionApi
import com.teyrin.companion.data.CompanionCacheStore
import com.teyrin.companion.data.CompanionCapabilitiesDto
import com.teyrin.companion.data.CompanionCredentialStore
import com.teyrin.companion.data.CompanionCredentials
import com.teyrin.companion.data.CompanionPreferences
import com.teyrin.companion.data.CompanionRepository
import com.teyrin.companion.data.CompanionSocket
import com.teyrin.companion.data.CompanionUiState
import com.teyrin.companion.data.ConnectionState
import com.teyrin.companion.data.ConversationDetailDto
import com.teyrin.companion.data.ConversationSummaryDto
import com.teyrin.companion.data.MissionControlCampaignDto
import com.teyrin.companion.data.MissionControlDiffResponseDto
import com.teyrin.companion.data.MissionControlMergeResponseDto
import com.teyrin.companion.data.MissionControlResponseDto
import com.teyrin.companion.data.MissionControlStepActionResponseDto
import com.teyrin.companion.data.MissionControlStepDto
import com.teyrin.companion.data.MobileVoiceController
import com.teyrin.companion.data.OutboxItem
import com.teyrin.companion.data.PairRequestDto
import com.teyrin.companion.data.PairResponseDto
import com.teyrin.companion.data.ProactiveInboxResponseDto
import com.teyrin.companion.data.ProjectsResponseDto
import com.teyrin.companion.data.SelectCodeWorkspaceResponseDto
import com.teyrin.companion.data.WsEnvelopeDto
import com.teyrin.companion.intents.resolveDeepLinkTarget
import com.teyrin.companion.intents.resolveDeepLinkUri
import com.teyrin.companion.ui.computeAutomationsBadgeCount
import com.teyrin.companion.ui.formatConnectionStatusLabel
import com.teyrin.companion.ui.formatLastUpdatedLabel
import com.teyrin.companion.ui.hasActiveLiveWork
import com.teyrin.companion.ui.isDisconnectedFromMac
import java.io.File
import java.io.IOException
import java.time.Instant
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ActivityNavigationAndTruthfulnessTest {

    @Test
    fun bottomNavigationHasFourConsolidatedDestinations() {
        assertEquals(
            listOf(AppTab.CHATS, AppTab.PROJECTS, AppTab.AUTOMATIONS, AppTab.SETTINGS),
            AppTab.entries,
        )
    }

    @Test
    fun olderIntentTargetsOpenAutomations() {
        val mission = resolveDeepLinkTarget("mission")
        assertEquals(AppTab.AUTOMATIONS, mission?.tab)
        assertFalse(mission?.showBuilds == true)

        val missionControl = resolveDeepLinkTarget("mission_control", rawGoalRunId = "goal-99")
        assertEquals(AppTab.AUTOMATIONS, missionControl?.tab)
        assertEquals("goal-99", missionControl?.goalRunId)

        val missionHyphen = resolveDeepLinkTarget("MISSION-CONTROL")
        assertEquals(AppTab.AUTOMATIONS, missionHyphen?.tab)

        val inbox = resolveDeepLinkTarget("inbox")
        assertEquals(AppTab.AUTOMATIONS, inbox?.tab)

        val briefings = resolveDeepLinkTarget("briefings")
        assertEquals(AppTab.AUTOMATIONS, briefings?.tab)

        val notifications = resolveDeepLinkTarget("notifications", rawApprovalId = "appr-7")
        assertEquals(AppTab.AUTOMATIONS, notifications?.tab)
        assertEquals("appr-7", notifications?.approvalId)

        val approvals = resolveDeepLinkTarget("approvals")
        assertEquals(AppTab.AUTOMATIONS, approvals?.tab)

        val builds = resolveDeepLinkTarget("builds")
        assertEquals(AppTab.AUTOMATIONS, builds?.tab)
        assertTrue(builds?.showBuilds == true)

        assertEquals(AppTab.CHATS, resolveDeepLinkTarget("chats")?.tab)
        assertEquals(AppTab.PROJECTS, resolveDeepLinkTarget("projects")?.tab)
        assertEquals(AppTab.SETTINGS, resolveDeepLinkTarget("settings")?.tab)
        assertNull(resolveDeepLinkTarget("unknown_destination"))
    }

    @Test
    fun olderAndNewLinksOpenAutomations() {
        val missionRun = resolveDeepLinkUri("teyrin://mission/goal-42")
        assertEquals(AppTab.AUTOMATIONS, missionRun?.tab)
        assertEquals("goal-42", missionRun?.goalRunId)

        val activityRuns = resolveDeepLinkUri("teyrin://activity?filter=runs&goalRunId=goal-7")
        assertEquals(AppTab.AUTOMATIONS, activityRuns?.tab)
        assertEquals("goal-7", activityRuns?.goalRunId)

        val legacyInbox = resolveDeepLinkUri("teyrin://inbox")
        assertEquals(AppTab.AUTOMATIONS, legacyInbox?.tab)

        val legacyBriefings = resolveDeepLinkUri("teyrin://briefings")
        assertEquals(AppTab.AUTOMATIONS, legacyBriefings?.tab)

        val approvalUri = resolveDeepLinkUri("teyrin://approvals/appr-55")
        assertEquals(AppTab.AUTOMATIONS, approvalUri?.tab)
        assertEquals("appr-55", approvalUri?.approvalId)

        assertNull(resolveDeepLinkUri("https://example.com/mission"))
        assertNull(resolveDeepLinkUri("   "))
    }

    @Test
    fun liveRunningBannerShowsOnlyWhileWorkActivelyRuns() {
        val idle = CompanionUiState()
        assertFalse(hasActiveLiveWork(idle))

        val completedOnly = CompanionUiState(
            missionControlCampaigns = listOf(
                MissionControlCampaignDto(goalRunId = "g1", title = "Done", status = "completed", activeConcurrency = 0),
            ),
        )
        assertFalse(hasActiveLiveWork(completedOnly))

        val pausedAndAwaitingMerge = CompanionUiState(
            missionControlCampaigns = listOf(
                MissionControlCampaignDto(goalRunId = "g2", title = "Paused", status = "paused", activeConcurrency = 0),
                MissionControlCampaignDto(
                    goalRunId = "g3",
                    title = "Ready",
                    status = "awaiting_merge_approval",
                    activeConcurrency = 0,
                    verifiedCommitSha = "deadbeef1234",
                ),
            ),
        )
        assertFalse(hasActiveLiveWork(pausedAndAwaitingMerge))

        val activeChat = CompanionUiState(activeRunId = "run-1")
        assertTrue(hasActiveLiveWork(activeChat))

        val activeConv = CompanionUiState(
            conversations = listOf(
                ConversationSummaryDto("c1", "Chat", "2026-12-22T07:00:00Z", hasActiveRun = true),
            ),
        )
        assertTrue(hasActiveLiveWork(activeConv))

        val activeWorker = CompanionUiState(
            missionControlCampaigns = listOf(
                MissionControlCampaignDto(goalRunId = "g4", title = "Build", status = "implementing", activeConcurrency = 1),
            ),
        )
        assertTrue(hasActiveLiveWork(activeWorker))

        val activeBuild = CompanionUiState(
            buildRelease = BuildReleaseResponseDto(
                operations = listOf(BuildOperationDto(operationId = "op-1", status = "running")),
            ),
        )
        assertTrue(hasActiveLiveWork(activeBuild))
    }

    @Test
    fun automationsBadgeCombinesApprovalsMergesUnreadAndActiveRuns() {
        val state = CompanionUiState(
            pendingApprovals = listOf(
                ApprovalItemDto(
                    approvalId = "a1",
                    createdAt = "2026-12-22T07:00:00Z",
                    payloadDigest = "sha-a1",
                    payloadText = "git status",
                    summary = "Run command",
                    title = "Approve command",
                    toolName = "shell",
                ),
            ),
            proactiveUnreadCount = 2,
            missionControlCampaigns = listOf(
                MissionControlCampaignDto(
                    goalRunId = "g-merge",
                    title = "Merge me",
                    status = "awaiting_merge_approval",
                    activeConcurrency = 0,
                    verifiedCommitSha = "abcd12345678",
                ),
                MissionControlCampaignDto(
                    goalRunId = "g-run",
                    title = "Running",
                    status = "implementing",
                    activeConcurrency = 2,
                ),
                MissionControlCampaignDto(
                    goalRunId = "g-done",
                    title = "Finished",
                    status = "completed",
                    activeConcurrency = 0,
                ),
                MissionControlCampaignDto(
                    goalRunId = "g-stale-merge",
                    title = "Deleted benchmark worktree",
                    status = "awaiting_merge_approval",
                    activeConcurrency = 0,
                    verifiedCommitSha = "deadbeef1234",
                    worktreeMissing = true,
                ),
            ),
        )
        assertEquals(5, computeAutomationsBadgeCount(state))
        assertEquals(false, com.teyrin.companion.ui.canApproveMerge(state.missionControlCampaigns.last()))
    }

    @Test
    fun chiefOfStaffResponseDecodesCleanlyWithOptionalSections() {
        val json = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }
        val raw = """
            {
              "briefing": {
                "generatedAt": "2026-12-28T18:00:00Z",
                "headline": "Everything is quiet today.",
                "summary": "1 active specialist ready.",
                "sections": [
                  { "kind": "today", "title": "Today", "items": ["Check standup notes"] }
                ],
                "proposals": [
                  { "id": "p1", "targetAgentId": "a1", "targetAgentName": "PA", "objective": "Summarise mail", "rationale": "Unread email", "estimatedCostUsdCents": 15, "requiresOwnerApproval": true }
                ],
                "usedAiSynthesis": true
              },
              "activeSpecialistCount": 1
            }
        """.trimIndent()
        val parsed = json.decodeFromString<com.teyrin.companion.data.ChiefOfStaffResponseDto>(raw)
        assertEquals(1, parsed.activeSpecialistCount)
        assertEquals("Everything is quiet today.", parsed.briefing?.headline)
        assertEquals("Today", parsed.briefing?.sections?.firstOrNull()?.title)
        assertEquals("p1", parsed.briefing?.proposals?.firstOrNull()?.id)
        assertEquals(true, parsed.briefing?.usedAiSynthesis)
    }

    @Test
    fun disconnectLabelsShowLastUpdateTimestampTruthfully() {
        val nowMs = Instant.parse("2026-12-22T10:00:00Z").toEpochMilli()
        assertEquals("No live update yet", formatLastUpdatedLabel(null, nowMs))
        assertEquals("No live update yet", formatLastUpdatedLabel("invalid", nowMs))
        assertEquals("Updated just now", formatLastUpdatedLabel("2026-12-22T09:59:45Z", nowMs))
        assertEquals("Updated 5m ago", formatLastUpdatedLabel("2026-12-22T09:55:00Z", nowMs))

        assertEquals(
            "Computer offline · Updated 5m ago",
            formatConnectionStatusLabel(
                state = ConnectionState.OFFLINE,
                hostName = "Studio Mac",
                isDemoMode = false,
                lastUpdatedAt = "2026-12-22T09:55:00Z",
                nowMs = nowMs,
            ),
        )
        assertEquals(
            "Reconnecting... · Updated 5m ago",
            formatConnectionStatusLabel(
                state = ConnectionState.RECONNECTING,
                hostName = "Studio Mac",
                isDemoMode = false,
                lastUpdatedAt = "2026-12-22T09:55:00Z",
                nowMs = nowMs,
            ),
        )
        assertTrue(isDisconnectedFromMac(CompanionUiState(connectionState = ConnectionState.OFFLINE)))
        assertTrue(isDisconnectedFromMac(CompanionUiState(connectionState = ConnectionState.RECONNECTING)))
        assertFalse(isDisconnectedFromMac(CompanionUiState(connectionState = ConnectionState.CONNECTED)))
        assertFalse(isDisconnectedFromMac(CompanionUiState(connectionState = ConnectionState.OFFLINE, isDemoMode = true)))
    }

    @Test
    fun aComputerChatIsReadInTheNaturalVoiceOnlyWhenTheComputerSaysItMay() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val raw = """{"subscriptionId":"s","deviceId":"d","plan":"pro","paidThrough":2000000000000,"expiresAt":2000000000000}"""
        val licence = "teyrin1.${java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(raw.toByteArray())}.fakesig"
        val detail = ConversationDetailDto(
            id = "conv-1",
            title = "Chat",
            updatedAt = "2026-12-22T07:00:00Z",
            messages = listOf(ChatMessageDto("m1", "assistant", "Hello", "2026-12-22T07:00:00Z")),
        )
        val api = MinimalFakeApi().apply {
            bootstrapConversation = ConversationSummaryDto("conv-1", "Chat", "2026-12-22T07:00:00Z")
            conversationDetail = detail
        }
        var spoken = 0
        val speaker = object : DirectAiGateway {
            override suspend fun requestFreePass(billingUrl: String, deviceId: String) = "unused"
            override suspend fun activatePlan(billingUrl: String, code: String, deviceId: String) = licence
            override suspend fun renewPlan(billingUrl: String, licence: String) = licence
            override suspend fun streamReply(providerId: String, modelId: String, messages: List<DirectChatTurn>, systemPrompt: String?, billingUrl: String, authToken: String, onCallCreated: (okhttp3.Call) -> Unit, onDelta: (String) -> Unit) = "unused"
            override suspend fun synthesizeSpeech(billingUrl: String, authToken: String, text: String, voice: String, format: String): ByteArray {
                spoken += 1
                return byteArrayOf(1)
            }
        }
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = InMemoryCredStore(CloudAccountVaultV1(licenceToken = licence, planId = "pro", planName = "Pro")),
            cacheStore = InMemoryCacheStore(),
            api = api,
            socket = FakeSocket(),
            cacheDir = File("build/tmp-test-natural-voice"),
            directAi = speaker,
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "a".repeat(18), "Pixel 11")
        childScope.advanceUntilIdle()
        repo.openConversation("conv-1")
        childScope.advanceUntilIdle()
        // Nobody has to turn it on.
        assertTrue(repo.isEnhancedCloudVoiceEligibleNow())

        // An older computer app says nothing, which counts as no.
        assertTrue(runCatching { repo.synthesizeCloudVoiceReply("Hello") }.isFailure)
        assertEquals(0, spoken)
        api.conversationDetail = detail.copy(naturalVoiceAllowed = true)
        assertEquals(1, repo.synthesizeCloudVoiceReply("Hello").size)
        val secret = "Your key is sk-" + "a1b2c3d4".repeat(4)
        assertTrue(runCatching { repo.synthesizeCloudVoiceReply(secret) }.isFailure)
        repo.setEnhancedCloudVoiceEnabled(false)
        assertFalse(repo.isEnhancedCloudVoiceEligibleNow())
        assertEquals(1, spoken)
    }

    @Test
    fun onlyEnglishRepliesUseTheNaturalVoice() {
        val english = "The train leaves at nine and you will have time for breakfast before that."
        assertTrue(MobileVoiceController.readsAsEnglish(english, "de-DE"))
        assertTrue(MobileVoiceController.readsAsEnglish("Yes, of course.", "en-GB"))
        assertFalse(MobileVoiceController.readsAsEnglish("Ja, natürlich.", "de-DE"))
        assertFalse(MobileVoiceController.readsAsEnglish("Der Zug fährt um neun Uhr ab und du hast noch viel Zeit.", "en-GB"))
        assertFalse(MobileVoiceController.readsAsEnglish("列車は九時に出発します。", "en-GB"))
    }

    @Test
    fun stopActiveRunDoesNotClaimSuccessUntilMacAcknowledgesAndFinishes() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val socket = FakeSocket()
        var failCancel = true
        val api = MinimalFakeApi(
            cancelChatHandler = {
                if (failCancel) throw IOException("Mac unreachable")
            },
        ).apply {
            bootstrapConversation = ConversationSummaryDto("conv-1", "Active task", "2026-12-22T07:00:00Z", hasActiveRun = true)
            conversationDetail = ConversationDetailDto(
                id = "conv-1",
                title = "Active task",
                updatedAt = "2026-12-22T07:00:00Z",
                activeRunId = "run-99",
                messages = listOf(ChatMessageDto("m1", "user", "Do work", "2026-12-22T07:00:00Z")),
            )
        }
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = InMemoryCredStore(),
            cacheStore = InMemoryCacheStore(),
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-activity-stop"),
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "a".repeat(18), "Pixel 11")
        childScope.advanceUntilIdle()
        assertNotNull(repo.uiState.value.lastUpdatedAt)

        repo.openConversation("conv-1")
        childScope.advanceUntilIdle()
        assertEquals("run-99", repo.uiState.value.activeRunId)

        // When Mac is unreachable, stop MUST NOT claim success and MUST keep run active.
        repo.stopActiveRun()
        assertEquals("run-99", repo.uiState.value.stopPendingRunId)
        assertTrue(repo.uiState.value.statusMessage.orEmpty().contains("waiting for your Mac"))
        childScope.advanceUntilIdle()
        assertEquals("run-99", repo.uiState.value.activeRunId)
        assertNull(repo.uiState.value.stopPendingRunId)
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("Mac unreachable"))

        // When Mac acknowledges HTTP cancel, still wait for chat.run_finished before claiming stopped.
        failCancel = false
        repo.stopActiveRun()
        childScope.advanceUntilIdle()
        assertEquals("run-99", repo.uiState.value.activeRunId)
        assertTrue(repo.uiState.value.statusMessage.orEmpty().contains("acknowledged by your Mac"))

        // Once Mac emits chat.run_finished, clear activeRunId and pending flag.
        api.conversationDetail = api.conversationDetail?.copy(activeRunId = null)
        socket.emit(
            WsEnvelopeDto(
                seq = 12,
                occurredAt = "2026-12-22T07:05:00Z",
                type = "chat.run_finished",
                payload = buildJsonObject {
                    put("conversationId", "conv-1")
                    put("runId", "run-99")
                },
            ),
        )
        childScope.advanceUntilIdle()
        assertNull(repo.uiState.value.activeRunId)
        assertNull(repo.uiState.value.stopPendingRunId)
        assertEquals("Run stopped (confirmed by your Mac).", repo.uiState.value.statusMessage)
    }

    @Test
    fun missionControlRejectsUnacknowledgedStopAndOfflineMerge() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val socket = FakeSocket()
        val api = MinimalFakeApi(
            stepActionHandler = { _, _, _ -> MissionControlStepActionResponseDto(ok = false, campaign = null) },
            mergeHandler = { _, _ -> MissionControlMergeResponseDto(ok = false, campaign = null) },
        ).apply {
            missionControlResponse = MissionControlResponseDto(
                campaigns = listOf(
                    MissionControlCampaignDto(
                        goalRunId = "goal-1",
                        title = "Refactor routing",
                        status = "awaiting_merge_approval",
                        verifiedCommitSha = "deadbeef12345678",
                        verificationPassed = true,
                        steps = listOf(MissionControlStepDto("step-1", "Implement", "running")),
                    ),
                ),
            )
        }
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = InMemoryCredStore(),
            cacheStore = InMemoryCacheStore(),
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-activity-truth"),
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "b".repeat(18), "Pixel 11")
        childScope.advanceUntilIdle()

        // Unacknowledged step cancel must report error and never claim cancelled.
        repo.performMissionControlStepAction("goal-1", "step-1", "cancel")
        childScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("did not confirm"))
        assertEquals("running", repo.uiState.value.missionControlCampaigns.single().steps.single().status)

        // Unacknowledged merge must report error and never claim merged.
        repo.mergeMissionControlGoal("goal-1", "deadbeef12345678")
        childScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("did not approve"))
        assertEquals("awaiting_merge_approval", repo.uiState.value.missionControlCampaigns.single().status)

        // Disconnected merge must fail closed without issuing merge call.
        socket.setState(ConnectionState.OFFLINE)
        childScope.advanceUntilIdle()
        val mergeCallsBefore = api.mergeCalls
        repo.mergeMissionControlGoal("goal-1", "deadbeef12345678")
        childScope.advanceUntilIdle()
        assertEquals(mergeCallsBefore, api.mergeCalls)
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("Reconnect to your Mac"))
        assertNotNull(repo.uiState.value.lastUpdatedAt)
    }

    @Test
    fun round9ResetDemoBriefAndBlockedApprovalAreTruthful() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val socket = FakeSocket()
        val prop = ChiefOfStaffProposalDto(
            id = "prop_r9",
            targetAgentId = "agent_pa",
            targetAgentName = "Assistant",
            roleTemplate = "personal_assistant",
            objective = "Draft reply",
            rationale = "Unread email",
        )
        val initialBrief = ChiefOfStaffBriefingDto(
            generatedAt = "2026-12-28T18:00:00Z",
            headline = "1 item waiting for your review.",
            summary = "1 active specialist",
            proposals = listOf(prop),
        )
        val api = MinimalFakeApi().apply {
            chiefOfStaffResponse = ChiefOfStaffResponseDto(briefing = initialBrief, activeSpecialistCount = 1)
            approveProposalResponse = ChiefOfStaffApproveResponseDto(
                ok = false,
                status = "blocked",
                summary = "Specialist is paused.",
                targetAgentName = "Assistant",
                blockedReason = "Specialist is paused.",
            )
        }
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = InMemoryCredStore(),
            cacheStore = InMemoryCacheStore(),
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-r9-cos"),
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "c".repeat(18), "Pixel 11")
        childScope.advanceUntilIdle()

        repo.refreshChiefOfStaff()
        childScope.advanceUntilIdle()
        assertEquals(initialBrief, repo.uiState.value.chiefOfStaffBriefing)

        // Blocked approval keeps proposal visible and surfaces blockedReason as errorMessage.
        repo.approveChiefOfStaffProposal("prop_r9")
        childScope.advanceUntilIdle()
        assertNull(repo.uiState.value.statusMessage)
        assertEquals("Specialist is paused.", repo.uiState.value.errorMessage)
        assertFalse(repo.uiState.value.chiefOfStaffBriefing?.dismissedProposalIds?.contains("prop_r9") == true)

        // Unpair clears Chief of Staff state cleanly.
        repo.unpair()
        assertNull(repo.uiState.value.chiefOfStaffBriefing)
        assertFalse(repo.uiState.value.isChiefOfStaffBusy)

        // Demo brief counts waiting approvals/inbox items instead of claiming quiet.
        repo.enterDemoMode()
        repo.runChiefOfStaffBrief()
        val demoBrief = repo.uiState.value.chiefOfStaffBriefing
        assertNotNull(demoBrief)
        if (repo.uiState.value.pendingApprovals.isNotEmpty() || repo.uiState.value.proactiveUnreadCount > 0) {
            assertTrue(demoBrief!!.headline != "Everything is quiet today.")
        }
        repo.exitDemoMode()
        assertNull(repo.uiState.value.chiefOfStaffBriefing)
        assertFalse(repo.uiState.value.isChiefOfStaffBusy)

        // Round 10: completed proposal decodes resultSummary and reports "Draft ready from ...".
        val rawDone = """{"id":"prop_done","targetAgentId":"agent_pa","targetAgentName":"Assistant","status":"completed","resultSummary":"Draft email prepared."}"""
        val decodedDone = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }
            .decodeFromString<ChiefOfStaffProposalDto>(rawDone)
        assertEquals("Draft email prepared.", decodedDone.resultSummary)
        api.approveProposalResponse = ChiefOfStaffApproveResponseDto(
            ok = true,
            status = "completed",
            summary = "Draft email prepared.",
            targetAgentName = "Assistant",
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "d".repeat(18), "Pixel 11")
        childScope.advanceUntilIdle()
        repo.approveChiefOfStaffProposal("prop_done")
        childScope.advanceUntilIdle()
        assertEquals("Draft ready from Assistant.", repo.uiState.value.statusMessage)
    }

    @Test
    fun zeroPermanentPhoneSideShellGrantCheck() {
        val normalApproval = ApprovalItemDto(
            approvalId = "a1",
            createdAt = "2026-12-22T07:00:00Z",
            payloadDigest = "d1",
            payloadText = "ls",
            summary = "Run command",
            title = "Approve command",
            toolName = "shell",
            allowAlwaysPermitted = true,
            expectedHeadSha = null,
        )
        val shaPinnedMergeApproval = normalApproval.copy(
            approvalId = "a2",
            expectedHeadSha = "deadbeef1234",
        )
        val restrictedApproval = normalApproval.copy(
            approvalId = "a3",
            allowAlwaysPermitted = false,
        )
        assertTrue(normalApproval.allowAlwaysPermitted && normalApproval.expectedHeadSha.isNullOrBlank())
        assertFalse(shaPinnedMergeApproval.allowAlwaysPermitted && shaPinnedMergeApproval.expectedHeadSha.isNullOrBlank())
        assertFalse(restrictedApproval.allowAlwaysPermitted && restrictedApproval.expectedHeadSha.isNullOrBlank())
    }

    private class InMemoryCredStore(
        private var cloud: CloudAccountVaultV1 = CloudAccountVaultV1(),
    ) : CompanionCredentialStore {
        override fun loadCloudAccount() = cloud
        override fun saveCloudAccount(account: CloudAccountVaultV1) { cloud = account }
        private var creds: CompanionCredentials? = null
        private var prefs = CompanionPreferences()
        override fun loadCredentials() = creds
        override fun saveCredentials(credentials: CompanionCredentials) { creds = credentials }
        override fun clearCredentials() { creds = null }
        override fun loadPreferences() = prefs
        override fun savePreferences(preferences: CompanionPreferences) { prefs = preferences }
    }

    private class InMemoryCacheStore : CompanionCacheStore {
        private var snapshot: CachedSnapshot? = null
        private var seq = 0L
        private val outbox = mutableListOf<OutboxItem>()
        override fun loadSnapshot() = snapshot
        override fun saveSnapshot(snapshot: CachedSnapshot) { this.snapshot = snapshot }
        override fun loadConversation(conversationId: String): ConversationDetailDto? = null
        override fun saveConversation(detail: ConversationDetailDto) {}
        override fun deleteConversation(conversationId: String) {}
        override fun loadLastSeq() = seq
        override fun saveLastSeq(seq: Long) { this.seq = seq }
        override fun listOutbox() = outbox.toList()
        override fun enqueueOutbox(item: OutboxItem) { outbox.add(item) }
        override fun removeOutbox(id: String) { outbox.removeAll { it.id == id } }
        override fun updateOutboxError(id: String, error: String?) {}
        override fun clearAll() { snapshot = null; seq = 0L; outbox.clear() }
    }

    private class FakeSocket : CompanionSocket {
        private var onState: ((ConnectionState) -> Unit)? = null
        private var onEvent: ((WsEnvelopeDto) -> Unit)? = null
        override fun connect(
            credentials: CompanionCredentials,
            lastSeqProvider: () -> Long,
            onStateChanged: (ConnectionState) -> Unit,
            onEvent: (WsEnvelopeDto) -> Unit,
        ) {
            onState = onStateChanged
            this.onEvent = onEvent
            onStateChanged(ConnectionState.CONNECTED)
        }
        override fun disconnect() {}
        fun emit(envelope: WsEnvelopeDto) { onEvent?.invoke(envelope) }
        fun setState(state: ConnectionState) { onState?.invoke(state) }
    }

    private class MinimalFakeApi(
        private val cancelChatHandler: suspend (String) -> Unit = {},
        private val stepActionHandler: suspend (String, String, String) -> MissionControlStepActionResponseDto = { _, _, _ ->
            MissionControlStepActionResponseDto(ok = true)
        },
        private val mergeHandler: suspend (String, String) -> MissionControlMergeResponseDto = { _, _ ->
            MissionControlMergeResponseDto(ok = true)
        },
    ) : CompanionApi {
        var bootstrapConversation: ConversationSummaryDto? = null
        var conversationDetail: ConversationDetailDto? = null
        var missionControlResponse = MissionControlResponseDto()
        var chiefOfStaffResponse = ChiefOfStaffResponseDto()
        var approveProposalResponse = ChiefOfStaffApproveResponseDto(ok = true, status = "completed", targetAgentName = "Assistant")
        var mergeCalls = 0

        override suspend fun pair(serverUrl: String, fingerprint: String, request: PairRequestDto) =
            PairResponseDto("dev-1", "tok-1", "Studio Mac", "1")

        override suspend fun bootstrap(creds: CompanionCredentials) = BootstrapResponseDto(
            hostName = "Studio Mac",
            protocolVersion = "1",
            capabilities = CompanionCapabilitiesDto(
                chatModesV1 = true,
                codeWorkspacesV1 = true,
                missionControlV1 = true,
            ),
            conversations = listOfNotNull(bootstrapConversation),
            briefings = listOf(
                BriefingSummaryDto("sched-1", "Morning brief", "b1", "completed", "2026-12-22T06:00:00Z", "All clear"),
            ),
        )

        override suspend fun getConversation(creds: CompanionCredentials, conversationId: String) =
            conversationDetail ?: error("No conversation")

        override suspend fun startChat(creds: CompanionCredentials, request: ChatStartRequestDto) =
            ChatStartResponseDto("run-1", "conv-1")

        override suspend fun cancelChat(creds: CompanionCredentials, runId: String) {
            cancelChatHandler(runId)
        }

        override suspend fun getProactiveInbox(creds: CompanionCredentials) = ProactiveInboxResponseDto()
        override suspend fun getChiefOfStaff(creds: CompanionCredentials) = chiefOfStaffResponse
        override suspend fun runChiefOfStaffBrief(creds: CompanionCredentials) = chiefOfStaffResponse
        override suspend fun approveChiefOfStaffProposal(creds: CompanionCredentials, proposalId: String) = approveProposalResponse
        override suspend fun dismissChiefOfStaffProposal(creds: CompanionCredentials, proposalId: String) = chiefOfStaffResponse
        override suspend fun getMissionControl(creds: CompanionCredentials) = missionControlResponse
        override suspend fun performMissionControlStepAction(
            creds: CompanionCredentials,
            goalRunId: String,
            stepId: String,
            action: String,
        ) = stepActionHandler(goalRunId, stepId, action)

        override suspend fun getMissionControlDiff(creds: CompanionCredentials, goalRunId: String) =
            MissionControlDiffResponseDto(goalRunId = goalRunId)

        override suspend fun mergeMissionControlGoal(
            creds: CompanionCredentials,
            goalRunId: String,
            expectedCommitSha: String,
        ): MissionControlMergeResponseDto {
            mergeCalls += 1
            return mergeHandler(goalRunId, expectedCommitSha)
        }

        override suspend fun listModels(creds: CompanionCredentials) = emptyList<com.teyrin.companion.data.ModelOptionDto>()
        override suspend fun uploadAttachment(creds: CompanionCredentials, request: com.teyrin.companion.data.AttachmentUploadRequestDto) = error("unused")
        override suspend fun uploadEphemeralIncognitoAttachment(creds: CompanionCredentials, request: com.teyrin.companion.data.EphemeralIncognitoAttachmentRequestDto) = error("unused")
        override suspend fun clearIncognito(creds: CompanionCredentials, conversationId: String) {}
        override suspend fun decideApproval(creds: CompanionCredentials, approvalId: String, decision: String, payloadDigest: String?) {}
        override suspend fun renameConversation(creds: CompanionCredentials, conversationId: String, title: String) = error("unused")
        override suspend fun pinConversation(creds: CompanionCredentials, conversationId: String, pinned: Boolean) = error("unused")
        override suspend fun deleteConversation(creds: CompanionCredentials, conversationId: String) {}
        override suspend fun downloadArtifact(creds: CompanionCredentials, artifactId: String, versionId: String, destFile: File) = error("unused")
        override suspend fun selectProject(creds: CompanionCredentials, projectId: String) = ProjectsResponseDto("workspace_root")
        override suspend fun listCodeWorkspaces(creds: CompanionCredentials) = CodeWorkspacesResponseDto()
        override suspend fun selectCodeWorkspace(creds: CompanionCredentials, codeWorkspaceId: String?) = SelectCodeWorkspaceResponseDto()
        override suspend fun runBriefingNow(creds: CompanionCredentials, scheduleId: String) {}
        override suspend fun approveProactiveItem(creds: CompanionCredentials, itemId: String) = error("unused")
        override suspend fun dismissProactiveItem(creds: CompanionCredentials, itemId: String) {}
        override suspend fun snoozeProactiveItem(creds: CompanionCredentials, itemId: String, minutes: Int) {}
        override suspend fun getBuildRelease(creds: CompanionCredentials) = BuildReleaseResponseDto()
        override suspend fun planBuild(creds: CompanionCredentials, request: com.teyrin.companion.data.BuildPlanRequestDto) = error("unused")
        override suspend fun startBuild(creds: CompanionCredentials, request: com.teyrin.companion.data.BuildStartRequestDto) = error("unused")
        override suspend fun getBuildOperation(creds: CompanionCredentials, operationId: String) = error("unused")
        override suspend fun cancelBuildOperation(creds: CompanionCredentials, operationId: String) = error("unused")
        override suspend fun downloadBuildArtifact(creds: CompanionCredentials, artifactId: String, fileName: String, destFile: File, onProgress: (Long) -> Unit) = error("unused")
        override suspend fun getReleaseApproval(creds: CompanionCredentials, runId: String, purpose: String) = error("unused")
        override suspend fun performReleaseAction(creds: CompanionCredentials, runId: String, request: com.teyrin.companion.data.ReleaseActionRequestDto) = error("unused")
        override suspend fun setBypassPermissions(creds: CompanionCredentials, enabled: Boolean) = error("unused")
        override suspend fun renewToken(creds: CompanionCredentials) = null
    }
}
