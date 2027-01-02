package com.teyrin.companion.data

import java.io.File
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class InMemoryCredStore : CompanionCredentialStore {
    var creds: CompanionCredentials? = null
    val computers = mutableListOf<CompanionCredentials>()
    var prefs = CompanionPreferences()
    override fun loadCredentials() = creds
    override fun saveCredentials(credentials: CompanionCredentials) {
        creds = credentials
        computers.removeAll { it.deviceId == credentials.deviceId }
        computers.add(credentials)
    }
    override fun clearCredentials() {
        creds = null
        computers.clear()
    }
    override fun loadPairedComputers() = computers.toList()
    override fun savePairedComputer(credentials: CompanionCredentials) = saveCredentials(credentials)
    override fun setActiveComputer(deviceId: String): CompanionCredentials? {
        val found = computers.firstOrNull { it.deviceId == deviceId } ?: return null
        creds = found
        return found
    }
    override fun removePairedComputer(deviceId: String): CompanionCredentials? {
        computers.removeAll { it.deviceId == deviceId }
        if (creds?.deviceId == deviceId) {
            creds = computers.firstOrNull()
        }
        return creds
    }
    override fun loadPreferences() = prefs
    override fun savePreferences(preferences: CompanionPreferences) { prefs = preferences }
}

private class InMemoryCacheStore : CompanionCacheStore {
    var snapshot: CachedSnapshot? = null
    val snapshotsByComputer = mutableMapOf<String, CachedSnapshot>()
    val convs = mutableMapOf<String, ConversationDetailDto>()
    val convsByComputer = mutableMapOf<String, MutableMap<String, ConversationDetailDto>>()
    var seq = 0L
    val seqByComputer = mutableMapOf<String, Long>()
    val outbox = mutableListOf<OutboxItem>()

    override fun saveSnapshot(snapshot: CachedSnapshot) { this.snapshot = snapshot }
    override fun loadSnapshot() = snapshot
    override fun saveSnapshotForComputer(computerId: String, snapshot: CachedSnapshot) {
        val scoped = snapshot.copy(computerId = computerId)
        snapshotsByComputer[computerId] = scoped
        this.snapshot = scoped
    }
    override fun loadSnapshotForComputer(computerId: String): CachedSnapshot? =
        snapshotsByComputer[computerId]
    override fun saveConversation(detail: ConversationDetailDto) { convs[detail.id] = detail }
    override fun loadConversation(conversationId: String) = convs[conversationId]
    override fun deleteConversation(conversationId: String) { convs.remove(conversationId) }
    override fun saveConversationForComputer(computerId: String, detail: ConversationDetailDto) {
        convsByComputer.getOrPut(computerId) { mutableMapOf() }[detail.id] = detail
        convs[detail.id] = detail
    }
    override fun loadConversationForComputer(computerId: String, conversationId: String) =
        convsByComputer[computerId]?.get(conversationId)
    override fun deleteConversationForComputer(computerId: String, conversationId: String) {
        convsByComputer[computerId]?.remove(conversationId)
        convs.remove(conversationId)
    }
    override fun saveLastSeq(seq: Long) {
        this.seq = seq
        seqByComputer.keys.toList().forEach { seqByComputer[it] = seq }
    }
    override fun loadLastSeq() = seq
    override fun saveLastSeqForComputer(computerId: String, seq: Long) {
        seqByComputer[computerId] = seq
        this.seq = seq
    }
    override fun loadLastSeqForComputer(computerId: String) = seqByComputer[computerId] ?: seq
    override fun enqueueOutbox(item: OutboxItem) {
        outbox.removeAll { it.id == item.id }
        outbox.add(item)
    }
    override fun listOutbox() = outbox.toList()
    override fun listOutboxForComputer(computerId: String) =
        outbox.filter { it.computerId == computerId }
    override fun removeOutbox(id: String) { outbox.removeAll { it.id == id } }
    override fun updateOutboxError(id: String, error: String?) {}
    override fun clearComputerData(computerId: String) {
        snapshotsByComputer.remove(computerId)
        convsByComputer.remove(computerId)
        seqByComputer.remove(computerId)
        outbox.removeAll { it.computerId == computerId }
        if (snapshot?.computerId == computerId) snapshot = null
    }
    override fun clearAll() {
        snapshot = null
        snapshotsByComputer.clear()
        convs.clear()
        convsByComputer.clear()
        seq = 0L
        seqByComputer.clear()
        outbox.clear()
    }
}

private class FakeSocket(var autoConnect: Boolean = true) : CompanionSocket {
    var stateCb: ((ConnectionState) -> Unit)? = null
    var eventCb: ((WsEnvelopeDto) -> Unit)? = null
    val connectedCredentials = mutableListOf<CompanionCredentials>()

    override fun connect(
        credentials: CompanionCredentials,
        lastSeqProvider: () -> Long,
        onStateChanged: (ConnectionState) -> Unit,
        onEvent: (WsEnvelopeDto) -> Unit,
    ) {
        connectedCredentials.add(credentials)
        stateCb = onStateChanged
        eventCb = onEvent
        if (autoConnect) {
            onStateChanged(ConnectionState.CONNECTED)
        }
    }

    override fun disconnect() {}

    fun emit(envelope: WsEnvelopeDto) {
        eventCb?.invoke(envelope)
    }

    fun emitState(state: ConnectionState) {
        stateCb?.invoke(state)
    }
}

private open class FakeApi : CompanionApi {
    var failBootstrap = false
    var supportsChatModes = true
    var supportsCodeWorkspaces = true
    var supportsMissionControl = true
    var supportsIncognitoAttachments = true
    var supportsBuildRelease = true
    var supportsBypassPermissions = true
    var bypassPermissionsEnabled = false
    var buildReleaseResponse = BuildReleaseResponseDto()
    var buildPlanResponse = BuildPlanResponseDto(
        commands = listOf("pnpm build"),
        environment = "local",
        estimatedCostUsdCents = 0,
        planId = "plan_1",
        platform = "macos",
    )
    val startedBuilds = mutableListOf<BuildStartRequestDto>()
    val releaseActions = mutableListOf<Pair<String, ReleaseActionRequestDto>>()
    var bootstrapError: Exception? = null
    var bootstrapGate: CompletableDeferred<Unit>? = null
    var bootstrapCalls = 0
    var bootstrapTokenExpiresAt: String? = null
    var renewTokenResponse: TokenRenewResponseDto? = null
    var renewTokenCalls = 0
    var renewTokenGate: CompletableDeferred<Unit>? = null
    var listedModels: List<ModelOptionDto> = emptyList()
    var bootstrapConversations = listOf(
        ConversationSummaryDto("conv_1", "Daily plan", "2026-11-27T09:00:00Z", false, null, null, "Hello", false),
    )
    var bootstrapProjects = listOf(
        ProjectSummaryDto("proj_1", "Teyrin App", null, "2026-11-27T09:00:00Z", 1),
    )
    var bootstrapActiveProjectId = "workspace_root"
    var bootstrapCodeWorkspaces: List<CodeWorkspaceSummaryDto> = emptyList()
    var bootstrapActiveCodeWorkspaceId: String? = null
    val selectedCodeWorkspaceIds = mutableListOf<String?>()
    val startedPrompts = mutableListOf<String>()
    var uploadError: Exception? = null
    val uploadRequests = mutableListOf<AttachmentUploadRequestDto>()
    var uploadGate: CompletableDeferred<Unit>? = null
    var proactiveInboxError: Exception? = null
    val proactiveItems = mutableListOf<ProactiveInboxItemDto>()
    val dismissedIds = mutableListOf<String>()
    val snoozedIds = mutableListOf<Pair<String, Int>>()
    val clearedIncognitoIds = mutableListOf<String>()
    val startRequests = mutableListOf<ChatStartRequestDto>()
    var startGate: CompletableDeferred<Unit>? = null
    var startError: Exception? = null
    var newConversationId = "conv_1"
    var acknowledgedRunActive: Boolean? = null
    val nextRunIds = ArrayDeque<String>()
    val ephemeralUploadRequests = mutableListOf<EphemeralIncognitoAttachmentRequestDto>()
    var ephemeralUploadError: Exception? = null
    var missionControlResponse = MissionControlResponseDto()
    var missionControlCalls = 0
    val stepActions = mutableListOf<Triple<String, String, String>>()
    var stepActionHandler: ((String, String, String) -> MissionControlStepActionResponseDto)? = null
    var diffResponse = MissionControlDiffResponseDto(goalRunId = "goal_1")
    val diffRequests = mutableListOf<String>()
    val mergeRequests = mutableListOf<Pair<String, String>>()
    var mergeError: Exception? = null
    var mergeHandler: ((String, String) -> MissionControlMergeResponseDto)? = null
    val detailById = mutableMapOf<String, ConversationDetailDto>()

    override suspend fun listModels(creds: CompanionCredentials) = listedModels

    override suspend fun pair(serverUrl: String, fingerprint: String, request: PairRequestDto) =
        PairResponseDto(
            deviceId = "dev_1",
            accessToken = "tyc_" + "t".repeat(24),
            hostName = "teyrin-host",
            protocolVersion = "2026-11-27.1",
        )

    override suspend fun bootstrap(creds: CompanionCredentials): BootstrapResponseDto {
        bootstrapCalls += 1
        bootstrapGate?.await()
        bootstrapError?.let { throw it }
        if (failBootstrap) throw IOException("PC asleep")
        return BootstrapResponseDto(
            hostName = "teyrin-host",
            protocolVersion = "2026-11-27.1",
            capabilities = CompanionCapabilitiesDto(
                chatModesV1 = supportsChatModes,
                codeWorkspacesV1 = supportsCodeWorkspaces,
                missionControlV1 = supportsMissionControl,
                incognitoAttachmentsV1 = supportsIncognitoAttachments,
                buildReleaseV1 = supportsBuildRelease,
                bypassPermissionsV1 = supportsBypassPermissions,
            ),
            latestSeq = 5,
            models = listOf(ModelOptionDto("auto", "auto", null, "Auto", "Auto", false)),
            conversations = bootstrapConversations,
            projects = bootstrapProjects,
            activeProjectId = bootstrapActiveProjectId,
            codeWorkspaces = bootstrapCodeWorkspaces,
            activeCodeWorkspaceId = bootstrapActiveCodeWorkspaceId,
            pendingApprovals = emptyList(),
            briefings = emptyList(),
            automations = automations,
            bypassPermissions = bypassPermissionsEnabled,
            tokenExpiresAt = bootstrapTokenExpiresAt,
        )
    }

    override suspend fun renewToken(creds: CompanionCredentials): TokenRenewResponseDto? {
        renewTokenCalls += 1
        renewTokenGate?.await()
        return renewTokenResponse
    }

    override suspend fun getConversation(creds: CompanionCredentials, conversationId: String) =
        detailById[conversationId] ?: ConversationDetailDto(
            id = conversationId,
            title = "Daily plan",
            updatedAt = "2026-11-27T09:00:00Z",
            messages = listOf(ChatMessageDto("m1", "user", "Hi PC", "2026-11-27T09:00:00Z")),
        )

    override suspend fun renameConversation(creds: CompanionCredentials, conversationId: String, title: String) =
        ConversationDetailDto(conversationId, title, "2026-11-27T09:00:00Z")

    override suspend fun pinConversation(creds: CompanionCredentials, conversationId: String, pinned: Boolean) =
        ConversationDetailDto(conversationId, "Daily plan", "2026-11-27T09:00:00Z", pinned = pinned)

    override suspend fun deleteConversation(creds: CompanionCredentials, conversationId: String) {}

    override suspend fun startChat(creds: CompanionCredentials, request: ChatStartRequestDto): ChatStartResponseDto {
        startRequests.add(request)
        startedPrompts.add(request.prompt)
        startGate?.await()
        startError?.let { throw it }
        val convId = request.conversationId
            ?: if (request.privacyMode == "incognito") "incog_1" else newConversationId
        return ChatStartResponseDto(runId = nextRunIds.removeFirstOrNull() ?: "run_7", conversationId = convId, runActive = acknowledgedRunActive)
    }

    override suspend fun cancelChat(creds: CompanionCredentials, runId: String) {}
    override suspend fun clearIncognito(creds: CompanionCredentials, conversationId: String) {
        clearedIncognitoIds.add(conversationId)
    }
    override suspend fun uploadAttachment(creds: CompanionCredentials, request: AttachmentUploadRequestDto): AttachmentUploadResponseDto {
        uploadRequests.add(request)
        uploadGate?.await()
        uploadError?.let { throw it }
        return AttachmentUploadResponseDto("f1", request.fileName)
    }
    override suspend fun uploadEphemeralIncognitoAttachment(
        creds: CompanionCredentials,
        request: EphemeralIncognitoAttachmentRequestDto,
    ): EphemeralIncognitoAttachmentResponseDto {
        ephemeralUploadRequests.add(request)
        ephemeralUploadError?.let { throw it }
        val idx = ephemeralUploadRequests.size
        return EphemeralIncognitoAttachmentResponseDto(
            ephemeralAttachmentId = "eph_$idx",
            fileName = request.fileName,
            mediaType = request.mimeType,
            sizeBytes = request.dataBase64.length.toLong(),
        )
    }
    override suspend fun downloadArtifact(creds: CompanionCredentials, artifactId: String, versionId: String, destFile: File) = destFile
    override suspend fun selectProject(creds: CompanionCredentials, projectId: String): ProjectsResponseDto {
        bootstrapActiveProjectId = projectId
        return ProjectsResponseDto(
            activeProjectId = projectId,
            projects = bootstrapProjects,
            codeWorkspaces = bootstrapCodeWorkspaces,
            activeCodeWorkspaceId = bootstrapActiveCodeWorkspaceId,
        )
    }

    override suspend fun listCodeWorkspaces(creds: CompanionCredentials) =
        CodeWorkspacesResponseDto(
            codeWorkspaces = bootstrapCodeWorkspaces,
            activeCodeWorkspaceId = bootstrapActiveCodeWorkspaceId,
        )

    override suspend fun selectCodeWorkspace(
        creds: CompanionCredentials,
        codeWorkspaceId: String?,
    ): SelectCodeWorkspaceResponseDto {
        selectedCodeWorkspaceIds.add(codeWorkspaceId)
        bootstrapActiveCodeWorkspaceId = codeWorkspaceId
        return SelectCodeWorkspaceResponseDto(activeCodeWorkspaceId = codeWorkspaceId)
    }

    override suspend fun getMissionControl(creds: CompanionCredentials): MissionControlResponseDto {
        missionControlCalls += 1
        return missionControlResponse
    }

    override suspend fun performMissionControlStepAction(
        creds: CompanionCredentials,
        goalRunId: String,
        stepId: String,
        action: String,
    ): MissionControlStepActionResponseDto {
        stepActions.add(Triple(goalRunId, stepId, action))
        stepActionHandler?.let { return it(goalRunId, stepId, action) }
        val updatedCampaign = missionControlResponse.campaigns.find { it.goalRunId == goalRunId }?.let { c ->
            val nextStatus = when (action) {
                "pause" -> "paused"
                "resume", "retry" -> "running"
                "cancel" -> "cancelled"
                else -> "running"
            }
            c.copy(steps = c.steps.map { s -> if (s.stepId == stepId) s.copy(status = nextStatus) else s })
        }
        if (updatedCampaign != null) {
            missionControlResponse = missionControlResponse.copy(
                campaigns = missionControlResponse.campaigns.map {
                    if (it.goalRunId == goalRunId) updatedCampaign else it
                },
            )
        }
        return MissionControlStepActionResponseDto(ok = true, campaign = updatedCampaign)
    }

    override suspend fun getMissionControlDiff(
        creds: CompanionCredentials,
        goalRunId: String,
    ): MissionControlDiffResponseDto {
        diffRequests.add(goalRunId)
        return diffResponse.copy(goalRunId = goalRunId)
    }

    override suspend fun mergeMissionControlGoal(
        creds: CompanionCredentials,
        goalRunId: String,
        expectedCommitSha: String,
    ): MissionControlMergeResponseDto {
        mergeRequests.add(goalRunId to expectedCommitSha)
        mergeError?.let { throw it }
        mergeHandler?.let { return it(goalRunId, expectedCommitSha) }
        val mergedCampaign = missionControlResponse.campaigns.find { it.goalRunId == goalRunId }?.copy(status = "completed")
        if (mergedCampaign != null) {
            missionControlResponse = missionControlResponse.copy(
                campaigns = missionControlResponse.campaigns.map {
                    if (it.goalRunId == goalRunId) mergedCampaign else it
                },
            )
        }
        return MissionControlMergeResponseDto(
            ok = true,
            mergeCommitSha = expectedCommitSha,
            campaign = mergedCampaign,
        )
    }
    override suspend fun getBuildRelease(creds: CompanionCredentials): BuildReleaseResponseDto =
        buildReleaseResponse

    override suspend fun planBuild(
        creds: CompanionCredentials,
        request: BuildPlanRequestDto,
    ): BuildPlanResponseDto = buildPlanResponse.copy(platform = request.platform)

    override suspend fun startBuild(
        creds: CompanionCredentials,
        request: BuildStartRequestDto,
    ): BuildStartResponseDto {
        startedBuilds.add(request)
        return BuildStartResponseDto(
            started = true,
            run = ReleaseRunDto(
                runId = "run_1",
                stage = "verified",
                statusText = "Build verified locally.",
                version = "1.0.0",
            ),
        )
    }

    override suspend fun getBuildOperation(
        creds: CompanionCredentials,
        operationId: String,
    ): BuildOperationDto = BuildOperationDto(operationId = operationId, status = "succeeded")

    override suspend fun cancelBuildOperation(
        creds: CompanionCredentials,
        operationId: String,
    ): BuildOperationDto = BuildOperationDto(operationId = operationId, status = "cancelled")

    override suspend fun getReleaseApproval(
        creds: CompanionCredentials,
        runId: String,
        purpose: String,
    ): ReleaseApprovalDto = ReleaseApprovalDto(
        approvalDigest = "a".repeat(64),
        fields = listOf(ApprovalFieldDto("Run", runId), ApprovalFieldDto("Purpose", purpose)),
        run = ReleaseRunDto(runId = runId, stage = "awaiting_owner_approval"),
    )

    override suspend fun performReleaseAction(
        creds: CompanionCredentials,
        runId: String,
        request: ReleaseActionRequestDto,
    ): ReleaseRunDto {
        releaseActions.add(runId to request)
        return ReleaseRunDto(
            runId = runId,
            stage = if (request.action == "publish") "submitted" else "uploaded",
            statusText = "Recorded ${request.action}.",
        )
    }

    override suspend fun downloadBuildArtifact(
        creds: CompanionCredentials,
        artifactId: String,
        fileName: String,
        destFile: File,
        onProgress: (Long) -> Unit,
    ): File {
        onProgress(1)
        return destFile
    }

    override suspend fun decideApproval(creds: CompanionCredentials, approvalId: String, decision: String, payloadDigest: String?) {}
    override suspend fun setBypassPermissions(creds: CompanionCredentials, enabled: Boolean): BypassPermissionsResponseDto {
        bypassPermissionsEnabled = enabled
        return BypassPermissionsResponseDto(enabled = enabled)
    }
    override suspend fun runBriefingNow(creds: CompanionCredentials, scheduleId: String) {}
    var automations = listOf(AutomationDto("s1", "Morning brief", timing = "Weekdays at 08:00"))
    var automationError: Exception? = null
    override suspend fun setAutomationEnabled(
        creds: CompanionCredentials,
        scheduleId: String,
        enabled: Boolean,
    ): AutomationsResponseDto {
        automationError?.let { throw it }
        automations = automations.map { if (it.scheduleId == scheduleId) it.copy(enabled = enabled) else it }
        return AutomationsResponseDto(automations)
    }
    override suspend fun getProactiveInbox(creds: CompanionCredentials): ProactiveInboxResponseDto {
        proactiveInboxError?.let { throw it }
        return ProactiveInboxResponseDto(
            items = proactiveItems.toList(),
            unreadCount = proactiveItems.count { it.status == "unread" },
        )
    }
    override suspend fun approveProactiveItem(creds: CompanionCredentials, itemId: String): ProactiveApproveResponseDto {
        val item = proactiveItems.firstOrNull { it.id == itemId }
        proactiveItems.removeAll { it.id == itemId }
        return ProactiveApproveResponseDto(
            approved = true,
            item = item,
            draftedAction = item?.draftedAction,
            prompt = item?.draftedAction?.prompt.orEmpty(),
            requiresApproval = true,
        )
    }
    override suspend fun dismissProactiveItem(creds: CompanionCredentials, itemId: String) {
        dismissedIds.add(itemId)
        proactiveItems.removeAll { it.id == itemId }
    }
    override suspend fun snoozeProactiveItem(creds: CompanionCredentials, itemId: String, minutes: Int) {
        snoozedIds.add(itemId to minutes)
        proactiveItems.removeAll { it.id == itemId }
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class CompanionRepositoryTest {

    @Test
    fun `desktop run events refresh and persist conversation summaries`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        val socket = FakeSocket()
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, api, socket, File("build/tmp-test-desktop-events"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        api.bootstrapConversations = listOf(ConversationSummaryDto("conv_new", "New desktop chat", "2026-12-05T10:00:00Z", false, null, null, "Started", true))
        socket.emit(WsEnvelopeDto(seq = 1, type = "chat.run_started", payload = buildJsonObject {
            put("conversationId", "conv_new"); put("runId", "run_new")
        }))
        childScope.advanceUntilIdle()
        assertEquals("conv_new", cache.loadSnapshot()!!.conversations.single().id)
        api.bootstrapConversations = listOf(ConversationSummaryDto("conv_new", "Renamed desktop chat", "2026-12-05T10:01:00Z", true, null, null, "Finished", false))
        socket.emit(WsEnvelopeDto(seq = 2, type = "chat.run_finished", payload = buildJsonObject {
            put("conversationId", "conv_new"); put("runId", "run_new")
        }))
        childScope.advanceUntilIdle()
        assertEquals("Renamed desktop chat", cache.loadSnapshot()!!.conversations.single().title)
        assertTrue(cache.loadSnapshot()!!.conversations.single().pinned)
    }

    @Test
    fun `selected chat mode survives offline queue and later selection changes`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val api = FakeApi()
        val socket = FakeSocket()
        val repo = CompanionRepository(childScope, InMemoryCredStore(), InMemoryCacheStore(), api, socket, File("build/tmp-test-mode-queue"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        repo.setSelectedChatMode("plan")
        socket.emitState(ConnectionState.OFFLINE)
        repo.sendMessage("Plan this")
        childScope.advanceUntilIdle()
        repo.setSelectedChatMode("build")
        socket.emitState(ConnectionState.CONNECTED)
        childScope.advanceUntilIdle()
        assertEquals("plan", api.startRequests.single().chatMode)
    }

    @Test
    fun `old desktop cannot silently ignore a selected restricted mode`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val api = FakeApi().apply { supportsChatModes = false }
        val repo = CompanionRepository(childScope, InMemoryCredStore(), InMemoryCacheStore(), api, FakeSocket(), File("build/tmp-test-old-mode"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        repo.setSelectedChatMode("ask")
        repo.sendMessage("Review without editing")
        childScope.advanceUntilIdle()
        assertTrue(api.startRequests.isEmpty())
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("Update Teyrin"))
    }

    @Test
    fun `queued restricted mode is not sent after desktop downgrade`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        val socket = FakeSocket()
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, api, socket, File("build/tmp-test-mode-downgrade"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        repo.setSelectedChatMode("ask")
        socket.emitState(ConnectionState.OFFLINE)
        repo.sendMessage("Review without changes")
        childScope.advanceUntilIdle()
        api.supportsChatModes = false
        socket.emitState(ConnectionState.CONNECTED)
        childScope.advanceUntilIdle()
        assertTrue(api.startRequests.isEmpty())
        assertEquals(1, cache.listOutbox().size)
        assertEquals("ask", cache.listOutbox().single().chatMode)
        assertEquals(false, repo.uiState.value.supportsChatModes)
    }

    @Test
    fun `incognito mode rechecks desktop capability before sending`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val api = FakeApi()
        val repo = CompanionRepository(childScope, InMemoryCredStore(), InMemoryCacheStore(), api, FakeSocket(), File("build/tmp-test-private-mode-downgrade"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        repo.startIncognitoChat(localOnly = true)
        repo.setSelectedChatMode("plan")
        api.supportsChatModes = false
        repo.sendMessage("Plan privately")
        childScope.advanceUntilIdle()
        assertTrue(api.startRequests.isEmpty())
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("Update Teyrin"))
        assertTrue(repo.uiState.value.activeMessages.isEmpty())
    }

    @Test
    fun `summary refresh unauthorized response invalidates the pairing`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val creds = InMemoryCredStore()
        val api = FakeApi()
        val socket = FakeSocket()
        val cache = InMemoryCacheStore()
        val cacheDir = File("build/tmp-test-revoked-refresh")
        val repo = CompanionRepository(childScope, creds, cache, api, socket, cacheDir)
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        cache.enqueueOutbox(OutboxItem(id = "pending", prompt = "queued message", createdAt = "now"))
        val artifacts = File(cacheDir, "artifacts").apply { mkdirs() }
        File(artifacts, "report.txt").writeText("download")
        api.bootstrapError = CompanionUnauthorizedException("revoked")
        socket.emit(WsEnvelopeDto(seq = 1, type = "conversations.changed"))
        childScope.advanceUntilIdle()
        assertNull(creds.loadCredentials())
        assertNull(cache.loadSnapshot())
        assertTrue(cache.listOutbox().isEmpty())
        assertTrue(!artifacts.exists())
        assertEquals(ConnectionState.REVOKED, repo.uiState.value.connectionState)
    }

    @Test
    fun `delayed reconnect bootstrap cannot erase an accepted conversation`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi().apply { newConversationId = "conv_new" }
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, api, FakeSocket(), File("build/tmp-test-stale-reconnect"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        val gate = CompletableDeferred<Unit>()
        api.bootstrapGate = gate
        repo.refresh()
        childScope.testScheduler.runCurrent()
        repo.sendMessage("New question during refresh")
        childScope.testScheduler.runCurrent()
        gate.complete(Unit)
        childScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.conversations.any { it.id == "conv_new" })
        assertTrue(cache.loadSnapshot()!!.conversations.any { it.id == "conv_new" })
    }

    @Test
    fun `connection and private events do not advance replay cursor and duplicate deltas are ignored`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val socket = FakeSocket()
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, FakeApi(), socket, File("build/tmp-test-cursor"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        assertEquals(0L, cache.loadLastSeq())
        repo.openConversation("conv_1")
        childScope.advanceUntilIdle()
        cache.saveLastSeq(5)
        socket.emit(WsEnvelopeDto(seq = 50, type = "connected"))
        socket.emit(WsEnvelopeDto(seq = 50, type = "chat.event", payload = buildJsonObject {
            put("conversationId", "incog_private")
            put("runId", "private_run")
        }))
        assertEquals(5L, cache.loadLastSeq())
        val event = WsEnvelopeDto(seq = 6, type = "chat.event", payload = buildJsonObject {
            put("conversationId", "conv_1")
            put("runId", "run_10")
            putJsonObject("chatEvent") {
                put("type", "chat.delta")
                put("content", "once")
            }
        })
        socket.emit(event)
        socket.emit(event)
        assertEquals(6L, cache.loadLastSeq())
        assertEquals("once", repo.uiState.value.activeMessages.last().content)
    }

    @Test
    fun `desktop sequence reset permits new events after reconnect`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val socket = FakeSocket()
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, FakeApi(), socket, File("build/tmp-test-seq-reset"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        cache.saveLastSeq(100)
        socket.emit(WsEnvelopeDto(seq = 3, type = "connected"))
        assertEquals(0L, cache.loadLastSeq())
        socket.emit(WsEnvelopeDto(seq = 4, type = "conversations.changed"))
        assertEquals(4L, cache.loadLastSeq())
        childScope.advanceUntilIdle()
    }

    @Test
    fun `delayed summary refresh cannot erase a newly accepted conversation`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi().apply { newConversationId = "conv_new" }
        val socket = FakeSocket()
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, api, socket, File("build/tmp-test-stale-summary"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        val gate = CompletableDeferred<Unit>()
        api.bootstrapGate = gate
        socket.emit(WsEnvelopeDto(seq = 6, type = "conversations.changed"))
        childScope.testScheduler.runCurrent()
        repo.sendMessage("New question")
        childScope.testScheduler.runCurrent()
        gate.complete(Unit)
        childScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.conversations.any { it.id == "conv_new" })
        assertTrue(cache.loadSnapshot()!!.conversations.any { it.id == "conv_new" })
    }

    @Test
    fun `rename and pin persist updated cached summaries and conversation details`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, FakeApi(), FakeSocket(), File("build/tmp-test-summary-edits"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        repo.openConversation("conv_1")
        childScope.advanceUntilIdle()
        repo.renameConversation("conv_1", "New name")
        repo.pinConversation("conv_1", true)
        childScope.advanceUntilIdle()
        assertEquals("New name", cache.loadSnapshot()!!.conversations.first().title)
        assertTrue(cache.loadSnapshot()!!.conversations.first().pinned)
        assertEquals("New name", cache.loadConversation("conv_1")!!.title)
        assertTrue(cache.loadConversation("conv_1")!!.pinned)
    }

    @Test
    fun `failed send after unpair does not recreate the offline outbox`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val gate = CompletableDeferred<Unit>()
        val api = FakeApi()
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, api, FakeSocket(), File("build/tmp-test-late-failure"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        api.startGate = gate
        repo.sendMessage("Private queued content")
        childScope.testScheduler.runCurrent()
        repo.unpair()
        gate.completeExceptionally(IOException("connection lost"))
        childScope.advanceUntilIdle()
        assertTrue(cache.listOutbox().isEmpty())
        assertEquals(ConnectionState.UNPAIRED, repo.uiState.value.connectionState)
    }

    private fun runningSummary(running: Boolean) = listOf(
        ConversationSummaryDto("conv_1", "Daily plan", "2026-11-27T09:00:00Z", false, null, null, "Hello", running),
    )

    private fun runFinished(seq: Long, runId: String = "run_7") = WsEnvelopeDto(seq = seq, type = "chat.run_finished", payload = buildJsonObject {
        put("conversationId", "conv_1")
        put("runId", runId)
    })

    /** Pairs, opens conv_1 and leaves a run going in it. */
    private suspend fun startedRun(childScope: TestScope, cache: InMemoryCacheStore, api: FakeApi, socket: FakeSocket, dir: String): CompanionRepository {
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, api, socket, File("build/$dir"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        repo.openConversation("conv_1")
        childScope.advanceUntilIdle()
        api.bootstrapConversations = runningSummary(true)
        repo.sendMessage("First job")
        childScope.advanceUntilIdle()
        assertEquals("run_7", repo.uiState.value.activeRunId)
        return repo
    }

    @Test
    fun `message written during a run waits and is sent once when the run finishes`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        val socket = FakeSocket()
        val repo = startedRun(childScope, cache, api, socket, "tmp-test-queue-run")

        repo.sendMessage("And then this")
        childScope.advanceUntilIdle()
        assertEquals(1, api.startRequests.size)
        assertTrue(repo.uiState.value.activeMessages.last().queuedForRun)
        assertTrue(cache.listOutbox().single().waitForRun)

        // An unrelated flush (reconnect, refresh) must not send it early.
        repo.flushOutbox()
        assertEquals(1, api.startRequests.size)

        api.bootstrapConversations = runningSummary(false)
        socket.emit(runFinished(20))
        childScope.advanceUntilIdle()
        assertEquals(listOf("First job", "And then this"), api.startRequests.map { it.prompt })
        assertTrue(cache.listOutbox().isEmpty())
        assertFalse(repo.uiState.value.activeMessages.any { it.queuedForRun })
    }

    @Test
    fun `two queued messages go one run at a time and in order`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        val socket = FakeSocket()
        val repo = startedRun(childScope, cache, api, socket, "tmp-test-queue-two")
        api.nextRunIds.addAll(listOf("run_8", "run_9"))
        repo.sendMessage("Second")
        repo.sendMessage("Third")
        childScope.advanceUntilIdle()
        assertEquals(1, api.startRequests.size)

        socket.emit(runFinished(20))
        childScope.advanceUntilIdle()
        assertEquals(listOf("First job", "Second"), api.startRequests.map { it.prompt })
        assertEquals(listOf("Third"), cache.listOutbox().map { it.prompt })

        socket.emit(runFinished(21, "run_8"))
        childScope.advanceUntilIdle()
        assertEquals(listOf("First job", "Second", "Third"), api.startRequests.map { it.prompt })
    }

    @Test
    fun `new reply text appears above a queued message`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val socket = FakeSocket()
        val repo = startedRun(childScope, InMemoryCacheStore(), FakeApi(), socket, "tmp-test-queue-order")
        repo.sendMessage("Later")
        childScope.advanceUntilIdle()
        socket.emit(WsEnvelopeDto(seq = 21, type = "chat.event", payload = buildJsonObject {
            put("conversationId", "conv_1")
            put("runId", "run_7")
            putJsonObject("chatEvent") {
                put("type", "chat.delta")
                put("content", "Working")
            }
        }))
        val messages = repo.uiState.value.activeMessages
        assertEquals("Later", messages.last().content)
        assertEquals("Working", messages[messages.size - 2].content)
    }

    @Test
    fun `stop returns the queued message to the composer instead of sending it`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        val socket = FakeSocket()
        val repo = startedRun(childScope, cache, api, socket, "tmp-test-queue-stop")
        repo.sendMessage("Do more")
        childScope.advanceUntilIdle()
        repo.stopActiveRun()
        childScope.advanceUntilIdle()
        assertEquals("Do more", repo.uiState.value.restorableDraft)
        assertTrue(cache.listOutbox().isEmpty())
        api.bootstrapConversations = runningSummary(false)
        socket.emit(runFinished(22))
        childScope.advanceUntilIdle()
        assertEquals(1, api.startRequests.size)
    }

    @Test
    fun `message to a chat opened part-way through a run waits for that run`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        val socket = FakeSocket()
        api.detailById["conv_1"] = ConversationDetailDto("conv_1", "Daily plan", "2026-11-27T09:00:00Z", activeRunId = "run_5")
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, api, socket, File("build/tmp-test-queue-open"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        repo.openConversation("conv_1")
        childScope.advanceUntilIdle()
        repo.sendMessage("After that")
        childScope.advanceUntilIdle()
        assertTrue(api.startRequests.isEmpty())
        socket.emit(runFinished(20, "run_5"))
        childScope.advanceUntilIdle()
        assertEquals(listOf("After that"), api.startRequests.map { it.prompt })
    }

    @Test
    fun `editing a queued message removes only that one`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val repo = startedRun(childScope, cache, FakeApi(), FakeSocket(), "tmp-test-queue-edit")
        repo.sendMessage("Keep")
        repo.sendMessage("Change")
        childScope.advanceUntilIdle()
        val id = repo.uiState.value.activeMessages.first { it.content == "Change" }.id
        repo.editQueuedMessage(id)
        childScope.advanceUntilIdle()
        assertEquals("Change", repo.uiState.value.restorableDraft)
        assertEquals(listOf("Keep"), cache.listOutbox().map { it.prompt })
    }

    @Test
    fun `a chat that is already busy on the computer keeps the message queued`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        val socket = FakeSocket()
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, api, socket, File("build/tmp-test-queue-busy"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        repo.openConversation("conv_1")
        childScope.advanceUntilIdle()
        api.startError = CompanionHttpException(409, "This conversation already has an active run.")
        repo.sendMessage("Do not lose me")
        childScope.advanceUntilIdle()
        assertEquals("Do not lose me", cache.listOutbox().single().prompt)
        assertTrue(repo.uiState.value.activeMessages.last().queuedForRun)
        repo.flushOutbox()
        childScope.advanceUntilIdle()
        assertFalse(cache.listOutbox().single().rejected)

        api.startError = null
        socket.emit(runFinished(30))
        childScope.advanceUntilIdle()
        assertTrue(cache.listOutbox().isEmpty())
    }

    @Test
    fun `finished steps keep their place`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val socket = FakeSocket()
        val repo = startedRun(childScope, InMemoryCacheStore(), FakeApi(), socket, "tmp-test-step-order")
        fun progress(seq: Long, id: String, status: String) = WsEnvelopeDto(seq = seq, type = "chat.event", payload = buildJsonObject {
            put("conversationId", "conv_1")
            put("runId", "run_7")
            putJsonObject("chatEvent") {
                put("type", "chat.tool_progress")
                putJsonObject("toolProgress") {
                    put("id", id)
                    put("label", "Step $id")
                    put("toolName", "code.read")
                    put("status", status)
                    put("phase", status)
                }
            }
        })
        socket.emit(progress(40, "a", "running"))
        socket.emit(progress(41, "b", "running"))
        socket.emit(progress(42, "a", "completed"))
        assertEquals(listOf("a", "b"), repo.uiState.value.activeMessages.last().toolSteps.map { it.id })
    }

    @Test
    fun `retryable attachment failure preserves the upload identifier in the queue`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val api = FakeApi()
        val cache = InMemoryCacheStore()
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, api, FakeSocket(), File("build/tmp-test-upload-retry"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        repo.addPendingAttachment(PendingAttachment("a", "a.txt", "text/plain", 1, "YQ=="))
        api.uploadError = CompanionHttpException(503, "Try later.")
        repo.sendMessage("Read this")
        childScope.advanceUntilIdle()
        val queued = cache.listOutbox().single()
        assertEquals("${queued.id}:0", api.uploadRequests.single().clientUploadId)

        api.uploadError = null
        repo.flushOutbox()

        assertEquals(2, api.uploadRequests.size)
        assertEquals(api.uploadRequests.first(), api.uploadRequests.last())
        assertEquals(listOf("f1"), api.startRequests.single().attachmentIds)
        assertTrue(cache.listOutbox().isEmpty())
    }

    @Test
    fun `recreated repository resumes a queued chat without restoring completed uploads`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val api = FakeApi()
        val creds = InMemoryCredStore()
        val cache = InMemoryCacheStore()
        val files = File("build/tmp-test-acknowledged-upload")
        val first = CompanionRepository(childScope, creds, cache, api, FakeSocket(), files)
        first.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        first.addPendingAttachment(PendingAttachment("a", "a.txt", "text/plain", 1, "YQ=="))
        api.startError = IOException("Chat response disconnected.")
        first.sendMessage("Read this")
        childScope.advanceUntilIdle()
        assertEquals(listOf("f1"), cache.listOutbox().single().uploadedFileIds)

        api.startError = null
        val restarted = CompanionRepository(childScope, creds, cache, api, FakeSocket(), files)
        restarted.flushOutbox()

        assertEquals(1, api.uploadRequests.size)
        assertEquals(2, api.startRequests.size)
        assertEquals(api.startRequests[0], api.startRequests[1])
        assertTrue(cache.listOutbox().isEmpty())
    }

    @Test
    fun `inactive desktop receipt does not restore a running indicator`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val api = FakeApi().apply { newConversationId = "conv_recovered"; acknowledgedRunActive = false }
        val repo = CompanionRepository(childScope, InMemoryCredStore(), InMemoryCacheStore(), api, FakeSocket(), File("build/tmp-test-inactive-receipt"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        repo.sendMessage("Recover accepted chat")
        childScope.advanceUntilIdle()

        assertEquals("conv_recovered", repo.uiState.value.activeConversationId)
        assertNull(repo.uiState.value.activeRunId)
        assertEquals(false, repo.uiState.value.conversations.single { it.id == "conv_recovered" }.hasActiveRun)
    }

    @Test
    fun `upload completing after unpair never starts the chat`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val gate = CompletableDeferred<Unit>()
        val api = FakeApi()
        val repo = CompanionRepository(childScope, InMemoryCredStore(), InMemoryCacheStore(), api, FakeSocket(), File("build/tmp-test-late-upload"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        api.uploadGate = gate
        repo.addPendingAttachment(PendingAttachment("a", "a.txt", "text/plain", 1, "YQ=="))
        repo.sendMessage("Read this")
        childScope.testScheduler.runCurrent()
        repo.unpair()
        gate.complete(Unit)
        childScope.advanceUntilIdle()
        assertTrue(api.startRequests.isEmpty())
        assertEquals(ConnectionState.UNPAIRED, repo.uiState.value.connectionState)
    }

    @Test
    fun `late bootstrap after unpair cannot restore paired state or cached snapshot`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val creds = InMemoryCredStore()
        val cache = InMemoryCacheStore()
        val gate = CompletableDeferred<Unit>()
        val api = FakeApi().apply { bootstrapGate = gate }
        val repo = CompanionRepository(childScope, creds, cache, api, FakeSocket(), File("build/tmp-test-stale-bootstrap"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.testScheduler.runCurrent()
        repo.unpair()
        gate.complete(Unit)
        childScope.advanceUntilIdle()
        assertEquals(ConnectionState.UNPAIRED, repo.uiState.value.connectionState)
        assertNull(creds.loadCredentials())
        assertNull(cache.loadSnapshot())
    }

    @Test
    fun `unpair removes downloaded app cache files`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cacheDir = java.nio.file.Files.createTempDirectory("teyrin-artifact-test").toFile()
        try {
            val artifactDir = File(cacheDir, "artifacts").apply { mkdirs() }
            val cachedArtifact = File(artifactDir, "report.pdf").apply { writeText("cached") }
            val repo = CompanionRepository(childScope, InMemoryCredStore(), InMemoryCacheStore(), FakeApi(), FakeSocket(), cacheDir)
            repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
            childScope.advanceUntilIdle()
            repo.unpair()
            assertTrue(!cachedArtifact.exists())
            assertEquals(ConnectionState.UNPAIRED, repo.uiState.value.connectionState)
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `accepted first message immediately creates a cached history entry`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi().apply { newConversationId = "conv_new" }
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, api, FakeSocket(), File("build/tmp-test-new-history"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        repo.sendMessage("First question")
        childScope.advanceUntilIdle()

        assertEquals("conv_new", repo.uiState.value.activeConversationId)
        assertEquals("run_7", repo.uiState.value.activeRunId)
        assertEquals("First question", repo.uiState.value.conversations.first().title)
        assertEquals("conv_new", cache.loadSnapshot()?.conversations?.first()?.id)
    }

    @Test
    fun `a run finishing before its acknowledgement is not restored as active`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val socket = FakeSocket()
        val gate = CompletableDeferred<Unit>()
        val api = FakeApi().apply { newConversationId = "conv_new" }
        val repo = CompanionRepository(childScope, InMemoryCredStore(), InMemoryCacheStore(), api, socket, File("build/tmp-test-fast-finish"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        api.startGate = gate
        repo.sendMessage("Fast failing question")
        childScope.testScheduler.runCurrent()
        socket.emit(WsEnvelopeDto(seq = 6, type = "chat.run_finished", payload = buildJsonObject {
            put("conversationId", "conv_new")
            put("runId", "run_7")
            put("status", "failed")
        }))
        childScope.testScheduler.runCurrent()
        gate.complete(Unit)
        childScope.advanceUntilIdle()

        assertNull(repo.uiState.value.activeRunId)
        assertEquals(false, repo.uiState.value.conversations.first { it.id == "conv_new" }.hasActiveRun)
    }

    @Test
    fun `late chat acknowledgement cannot recreate history after unpairing`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val gate = CompletableDeferred<Unit>()
        val api = FakeApi().apply { newConversationId = "conv_new" }
        val repo = CompanionRepository(childScope, InMemoryCredStore(), cache, api, FakeSocket(), File("build/tmp-test-unpaired-history"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        api.startGate = gate
        repo.sendMessage("Pending question")
        childScope.testScheduler.runCurrent()
        repo.unpair()
        gate.complete(Unit)
        childScope.advanceUntilIdle()

        assertEquals(ConnectionState.UNPAIRED, repo.uiState.value.connectionState)
        assertTrue(repo.uiState.value.conversations.isEmpty())
        assertNull(cache.loadSnapshot())
    }

    @Test
    fun `accepted new chat is cached without replacing the chat opened while waiting`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val creds = InMemoryCredStore()
        val cache = InMemoryCacheStore()
        val api = FakeApi().apply { newConversationId = "conv_new" }
        val gate = CompletableDeferred<Unit>()
        val repo = CompanionRepository(childScope, creds, cache, api, FakeSocket(), File("build/tmp-test-history"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()

        api.startGate = gate
        repo.sendMessage("A new question")
        childScope.testScheduler.runCurrent()
        repo.openConversation("conv_1")
        childScope.testScheduler.runCurrent()
        gate.complete(Unit)
        childScope.advanceUntilIdle()

        assertEquals("conv_1", repo.uiState.value.activeConversationId)
        assertEquals("conv_new", repo.uiState.value.conversations.first().id)
        assertEquals("A new question", cache.loadSnapshot()?.conversations?.first()?.title)
    }

    @Test
    fun `pairs, streams live WS deltas and thinking, queues offline messages, and flushes on reconnect`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val childScope = TestScope(dispatcher)
        val creds = InMemoryCredStore()
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        val socket = FakeSocket()
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = creds,
            cacheStore = cache,
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-cache"),
        )

        val code = "pair_" + "p".repeat(18)
        repo.pairManual("https://teyrin-host.example.ts.net", code, "Pixel 8 Pro")
        childScope.advanceUntilIdle()

        assertEquals(ConnectionState.CONNECTED, repo.uiState.value.connectionState)
        assertEquals("teyrin-host", repo.uiState.value.hostName)
        assertEquals(1, repo.uiState.value.conversations.size)

        repo.openConversation("conv_1")
        childScope.advanceUntilIdle()

        // Stream live thinking + text deltas from WS
        socket.emit(
            WsEnvelopeDto(
                seq = 6,
                type = "chat.event",
                payload = buildJsonObject {
                    put("conversationId", "conv_1")
                    put("runId", "run_10")
                    putJsonObject("chatEvent") {
                        put("type", "chat.thinking_delta")
                        put("content", "Checking schedule...")
                    }
                },
            ),
        )
        socket.emit(
            WsEnvelopeDto(
                seq = 7,
                type = "chat.event",
                payload = buildJsonObject {
                    put("conversationId", "conv_1")
                    put("runId", "run_10")
                    putJsonObject("chatEvent") {
                        put("type", "chat.delta")
                        put("content", "Good morning!")
                    }
                },
            ),
        )
        val streamed = repo.uiState.value.activeMessages.last()
        assertEquals("Checking schedule...", streamed.thinking)
        assertEquals("Good morning!", streamed.content)
        assertEquals(7L, cache.loadLastSeq())

        // Simulate PC going offline -> message goes into durable outbox
        socket.emitState(ConnectionState.OFFLINE)
        repo.sendMessage("Send when awake")
        childScope.advanceUntilIdle()
        assertEquals(1, repo.uiState.value.outbox.size)
        assertTrue(api.startedPrompts.isEmpty())

        // Reconnect flushes the queued outbox automatically
        socket.emitState(ConnectionState.CONNECTED)
        childScope.advanceUntilIdle()
        assertEquals(0, repo.uiState.value.outbox.size)
        assertEquals(listOf("Send when awake"), api.startedPrompts)

        // Revocation flips state to REVOKED
        socket.emitState(ConnectionState.REVOKED)
        assertEquals(ConnectionState.REVOKED, repo.uiState.value.connectionState)
        assertNull(creds.loadCredentials())
        assertTrue(repo.uiState.value.conversations.isEmpty())
        socket.emitState(ConnectionState.CONNECTED)
        assertEquals(ConnectionState.REVOKED, repo.uiState.value.connectionState)
    }

    @Test
    fun `refreshModels fetches latest models and updates cached snapshot`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val childScope = TestScope(dispatcher)
        val creds = InMemoryCredStore()
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        val socket = FakeSocket()
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = creds,
            cacheStore = cache,
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-cache-models"),
        )

        val code = "pair_" + "p".repeat(18)
        repo.pairManual("https://teyrin-host.example.ts.net", code, "Pixel 11 Pro XL")
        childScope.advanceUntilIdle()
        assertEquals(1, repo.uiState.value.models.size)

        api.listedModels = listOf(
            ModelOptionDto("auto", "auto", null, "Auto (smart routing)", "Auto", false),
            ModelOptionDto(
                "allmodels|deepseek/deepseek-v4.1-flash-abliterated",
                "allmodels",
                "deepseek/deepseek-v4.1-flash-abliterated",
                "deepseek/deepseek-v4.1-flash-abliterated",
                "AllModels",
                false,
            ),
        )
        repo.refreshModels()
        childScope.advanceUntilIdle()

        assertEquals(2, repo.uiState.value.models.size)
        assertEquals("AllModels", repo.uiState.value.models.last().provider)
        assertEquals(2, cache.loadSnapshot()?.models?.size)
    }

    @Test
    fun `proactive inbox syncs on WS event, approves into chat, snoozes, dismisses, and tolerates 503`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val childScope = TestScope(dispatcher)
        val creds = InMemoryCredStore()
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        api.proactiveInboxError = CompanionHttpException(503, "Proactive unavailable")
        val socket = FakeSocket()
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = creds,
            cacheStore = cache,
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-cache-proactive"),
        )

        val code = "pair_" + "p".repeat(18)
        repo.pairManual("https://teyrin-host.example.ts.net", code, "Pixel 11 Pro XL")
        childScope.advanceUntilIdle()
        assertEquals(ConnectionState.CONNECTED, repo.uiState.value.connectionState)
        assertNull(repo.uiState.value.errorMessage)
        assertEquals(0, repo.uiState.value.proactiveUnreadCount)

        // Enable proactive endpoint and emit WS change
        api.proactiveInboxError = null
        api.proactiveItems.addAll(
            listOf(
                ProactiveInboxItemDto(
                    id = "pro_1",
                    source = "email",
                    severity = "urgent",
                    title = "Reply needed: Contract",
                    summary = "Client asked for updated pricing.",
                    draftedAction = ProactiveDraftedActionDto(
                        label = "Draft reply",
                        kind = "reply_email",
                        prompt = "Draft a polite pricing reply.",
                    ),
                    status = "unread",
                ),
                ProactiveInboxItemDto(
                    id = "pro_2",
                    source = "calendar",
                    severity = "important",
                    title = "Standup in 20m",
                    summary = "Notes not prepared yet.",
                    status = "unread",
                ),
                ProactiveInboxItemDto(
                    id = "pro_3",
                    source = "system",
                    severity = "info",
                    title = "Backup finished",
                    summary = "All files backed up.",
                    status = "unread",
                ),
            ),
        )
        socket.emit(WsEnvelopeDto(seq = 9, type = "proactive.inbox_changed"))
        childScope.advanceUntilIdle()

        assertEquals(3, repo.uiState.value.proactiveItems.size)
        assertEquals(3, repo.uiState.value.proactiveUnreadCount)

        repo.snoozeProactiveItem("pro_2", 60)
        childScope.advanceUntilIdle()
        assertEquals(listOf("pro_2" to 60), api.snoozedIds)
        assertEquals(2, repo.uiState.value.proactiveUnreadCount)

        repo.dismissProactiveItem("pro_3")
        childScope.advanceUntilIdle()
        assertEquals(listOf("pro_3"), api.dismissedIds)
        assertEquals(1, repo.uiState.value.proactiveUnreadCount)

        repo.approveProactiveItem("pro_1", runInChat = true)
        childScope.advanceUntilIdle()
        assertEquals(0, repo.uiState.value.proactiveItems.size)
        assertEquals(listOf("Draft a polite pricing reply."), api.startedPrompts)
    }

    @Test
    fun `attachment upload HTTP rejection surfaces error and restores pendingAttachments without offline queueing`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val childScope = TestScope(dispatcher)
        val creds = InMemoryCredStore()
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        val socket = FakeSocket()
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = creds,
            cacheStore = cache,
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-cache-upload"),
        )

        val code = "pair_" + "p".repeat(18)
        repo.pairManual("https://teyrin-host.example.ts.net", code, "Pixel 11 Pro XL")
        childScope.advanceUntilIdle()

        val photo = PendingAttachment(
            localId = "att_1",
            fileName = "photo.jpg",
            mimeType = "image/jpeg",
            sizeBytes = 1234L,
            dataBase64 = "AQID",
        )
        repo.addPendingAttachment(photo)
        api.uploadError = CompanionHttpException(400, "Teyrin cannot read this image yet.")

        repo.sendMessage("Describe this photo")
        childScope.advanceUntilIdle()

        assertEquals(0, repo.uiState.value.outbox.size)
        assertEquals(listOf(photo), repo.uiState.value.pendingAttachments)
        assertEquals("Teyrin cannot read this image yet.", repo.uiState.value.errorMessage)
        assertTrue(api.startedPrompts.isEmpty())
    }

    @Test
    fun `incognito chats skip offline outbox, send incognito flags, and clear on exit`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val childScope = TestScope(dispatcher)
        val creds = InMemoryCredStore()
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        val socket = FakeSocket()
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = creds,
            cacheStore = cache,
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-cache-incog"),
        )

        val code = "pair_" + "p".repeat(18)
        repo.pairManual("https://teyrin-host.example.ts.net", code, "Pixel 11 Pro XL")
        childScope.advanceUntilIdle()

        repo.startIncognitoChat(localOnly = true)
        assertTrue(repo.uiState.value.isIncognito)
        assertTrue(repo.uiState.value.incognitoLocalOnly)

        repo.sendMessage("Off the record question")
        childScope.advanceUntilIdle()

        assertEquals(0, repo.uiState.value.outbox.size)
        assertEquals("incog_1", repo.uiState.value.activeConversationId)
        assertEquals("incognito", api.startRequests.last().privacyMode)
        assertEquals(true, api.startRequests.last().incognitoLocalOnly)

        repo.clearAndExitIncognito()
        childScope.advanceUntilIdle()
        assertEquals(listOf("incog_1"), api.clearedIncognitoIds)
        assertTrue(!repo.uiState.value.isIncognito)
        assertNull(repo.uiState.value.activeConversationId)
        assertTrue(repo.uiState.value.activeMessages.isEmpty())
    }

    @Test
    fun `demo mode loads sample workspace, handles chats and interactive approvals locally, and exits cleanly`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val childScope = TestScope(dispatcher)
        val creds = InMemoryCredStore()
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        val socket = FakeSocket()
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = creds,
            cacheStore = cache,
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-cache-demo"),
        )

        // Security default: biometric approval gate is enabled by default
        assertTrue(repo.uiState.value.preferences.requireBiometricForApprovals)

        repo.enterDemoMode()
        val entered = repo.uiState.value
        assertTrue(entered.isDemoMode)
        assertEquals(ConnectionState.UNPAIRED, entered.connectionState)
        assertTrue(entered.conversations.size >= 3)
        assertTrue(entered.projects.size >= 2)
        assertTrue(entered.briefings.isNotEmpty())
        assertTrue(entered.proactiveItems.isNotEmpty())
        assertEquals(1, entered.pendingApprovals.size)

        // Open sample launch conversation and resolve interactive approval preview
        val approval = entered.pendingApprovals.first()
        repo.openConversation(DemoModeData.DEMO_CONV_LAUNCH)
        assertTrue(repo.uiState.value.activeMessages.size >= 2)

        val approved = repo.decideApprovalNow(approval.approvalId, "allow_once", approval.payloadDigest)
        assertTrue(approved)
        assertEquals(0, repo.uiState.value.pendingApprovals.size)
        assertTrue(repo.uiState.value.activeMessages.last().content.contains("Demo preview:"))

        // Send a message in demo mode without touching network API or outbox
        repo.sendMessage("Please draft an email for the team")
        assertTrue(api.startedPrompts.isEmpty())
        assertEquals(0, repo.uiState.value.outbox.size)
        assertEquals(1, repo.uiState.value.pendingApprovals.size)

        // Dismiss a proactive inbox item locally
        val firstInboxId = repo.uiState.value.proactiveItems.first().id
        val initialInboxCount = repo.uiState.value.proactiveItems.size
        repo.dismissProactiveItem(firstInboxId)
        assertEquals(initialInboxCount - 1, repo.uiState.value.proactiveItems.size)
        assertTrue(api.dismissedIds.isEmpty())

        // Exit demo mode returns to clean UNPAIRED onboarding state
        repo.exitDemoMode()
        assertTrue(!repo.uiState.value.isDemoMode)
        assertEquals(ConnectionState.UNPAIRED, repo.uiState.value.connectionState)
        assertTrue(repo.uiState.value.conversations.isEmpty())
        assertTrue(repo.uiState.value.pendingApprovals.isEmpty())
        assertNull(creds.loadCredentials())
    }

    @Test
    fun `chat routed and orchestration updated stream events update active message state`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val socket = FakeSocket()
        val repo = CompanionRepository(childScope, InMemoryCredStore(), InMemoryCacheStore(), FakeApi(), socket, File("build/tmp-test-orch-stream"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel 11 Pro XL")
        childScope.advanceUntilIdle()
        repo.openConversation("conv_1")
        childScope.advanceUntilIdle()

        socket.emit(
            WsEnvelopeDto(
                seq = 6,
                type = "chat.event",
                payload = buildJsonObject {
                    put("conversationId", "conv_1")
                    put("runId", "run_orch_1")
                    putJsonObject("chatEvent") {
                        put("type", "chat.routed")
                        putJsonObject("route") {
                            put("displayName", "Qwen3 8B")
                            put("reason", "Balanced preset selected local model.")
                        }
                    }
                },
            ),
        )
        socket.emit(
            WsEnvelopeDto(
                seq = 7,
                type = "chat.event",
                payload = buildJsonObject {
                    put("conversationId", "conv_1")
                    put("runId", "run_orch_1")
                    putJsonObject("chatEvent") {
                        put("type", "orchestration.updated")
                        putJsonObject("orchestration") {
                            put("workPackageId", "wp_1")
                            put("status", "implementing")
                            put("currentStage", "implementing")
                            put("goal", "Ship feature")
                            put("cloudEscalated", false)
                            put("spentUsd", 0.04)
                            put("maxSpendUsd", 1.0)
                            put("parallelMode", true)
                            put("activeConcurrency", 2)
                            put("maxConcurrency", 2)
                            put("completedSteps", 1)
                            put("totalSteps", 2)
                            putJsonArray("goalSteps") {
                                add(
                                    buildJsonObject {
                                        put("id", "step_1")
                                        put("title", "Edit core module")
                                        put("status", "running")
                                        put("engine", "claude-cli")
                                        put("health", "healthy")
                                        put("progressNote", "Editing source")
                                    },
                                )
                            }
                        }
                    }
                },
            ),
        )

        val activeMsg = repo.uiState.value.activeMessages.last()
        assertEquals("Qwen3 8B", activeMsg.modelLabel)
        assertEquals("Balanced preset selected local model.", activeMsg.routeReason)
        assertEquals("implementing", activeMsg.orchestration?.status)
        assertTrue(activeMsg.orchestration?.parallelMode == true)
        assertEquals(0.04, activeMsg.orchestration?.spentUsd ?: 0.0, 0.0001)
        assertEquals("claude-cli", activeMsg.orchestration?.goalSteps?.single()?.engine)
        assertEquals("healthy", activeMsg.orchestration?.goalSteps?.single()?.health)
    }

    @Test
    fun `expired pairing session surfaces expiry message instead of revocation`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val creds = InMemoryCredStore()
        val api = FakeApi()
        val repo = CompanionRepository(childScope, creds, InMemoryCacheStore(), api, FakeSocket(), File("build/tmp-test-expired-token"))
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel 11 Pro XL")
        childScope.advanceUntilIdle()

        api.bootstrapError = CompanionUnauthorizedException("expired", isExpired = true)
        repo.refresh()
        childScope.advanceUntilIdle()

        assertNull(creds.loadCredentials())
        assertEquals(ConnectionState.REVOKED, repo.uiState.value.connectionState)
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("expired"))
    }

    @Test
    fun `approval item decodes scope, fields, expectedHeadSha, and allowAlwaysPermitted`() {
        val codec = Json { ignoreUnknownKeys = true }
        val decoded = codec.decodeFromString(
            ApprovalItemDto.serializer(),
            """
            {
              "allowAlwaysPermitted": false,
              "approvalId": "appr_merge_1",
              "createdAt": "2026-12-06T07:00:00Z",
              "expectedHeadSha": "1234567890abcdef",
              "fields": [{"label": "Branch", "value": "main"}],
              "payloadDigest": "digest_1",
              "payloadText": "Merge verified commit",
              "scope": {
                "worktreePath": "/repo/.teyrin-worktrees/orch-1",
                "targetBranch": "main",
                "permittedDomains": ["registry.npmjs.org"]
              },
              "summary": "Merge worktree",
              "title": "Approve merge",
              "toolName": "code.merge"
            }
            """.trimIndent(),
        )
        assertEquals(false, decoded.allowAlwaysPermitted)
        assertEquals("1234567890abcdef", decoded.expectedHeadSha)
        assertEquals("Branch", decoded.fields.single().label)
        assertEquals("main", decoded.scope?.targetBranch)
        assertEquals(listOf("registry.npmjs.org"), decoded.scope?.permittedDomains)
    }

    @Test
    fun `transient bootstrap failure surfaces sync warning and WS reconnect auto-populates chats projects and coding folders`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi().apply {
            failBootstrap = true
            bootstrapConversations = listOf(
                ConversationSummaryDto(
                    id = "conv_proj",
                    title = "Fix companion sync",
                    updatedAt = "2026-12-06T08:00:00Z",
                    pinned = false,
                    projectId = "proj_1",
                    codeWorkspaceId = "ws_teyrin",
                    preview = "Ready to ship",
                    hasActiveRun = false,
                ),
            )
            bootstrapProjects = listOf(
                ProjectSummaryDto("proj_1", "Teyrin App", "Personal AI workspace", "2026-12-06T08:00:00Z", 3),
            )
            bootstrapActiveProjectId = "proj_1"
            bootstrapCodeWorkspaces = listOf(
                CodeWorkspaceSummaryDto(
                    id = "ws_teyrin",
                    name = "Teyrin",
                    projectId = "proj_1",
                    branch = "reboot/review-fixes",
                    mode = "git",
                    execution = "sandbox",
                    hostPathLabel = "~/Developer/Teyrin",
                ),
            )
            bootstrapActiveCodeWorkspaceId = "ws_teyrin"
        }
        val socket = FakeSocket(autoConnect = false)
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = InMemoryCredStore(),
            cacheStore = cache,
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-bootstrap-recovery"),
        )

        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel 11 Pro XL")
        childScope.advanceUntilIdle()

        // Non-401 bootstrap failure surfaces a visible warning instead of silently pretending to be synced.
        assertEquals(ConnectionState.OFFLINE, repo.uiState.value.connectionState)
        assertTrue(!repo.uiState.value.syncWarning.isNullOrBlank())
        assertTrue(!repo.uiState.value.errorMessage.isNullOrBlank())
        assertTrue(repo.uiState.value.conversations.isEmpty())

        // When Desktop becomes reachable and WS transitions to CONNECTED, refreshSummaryOnly() runs automatically.
        api.failBootstrap = false
        socket.emitState(ConnectionState.CONNECTED)
        childScope.advanceUntilIdle()

        val synced = repo.uiState.value
        assertEquals(ConnectionState.CONNECTED, synced.connectionState)
        assertNull(synced.syncWarning)
        assertNull(synced.errorMessage)
        assertEquals(1, synced.conversations.size)
        assertEquals("conv_proj", synced.conversations.single().id)
        assertEquals("proj_1", synced.conversations.single().projectId)
        assertEquals("ws_teyrin", synced.conversations.single().codeWorkspaceId)
        assertEquals("proj_1", synced.activeProjectId)
        assertEquals(3, synced.projects.single().conversationCount)
        assertEquals(1, synced.codeWorkspaces.size)
        assertEquals("ws_teyrin", synced.activeCodeWorkspaceId)
        assertTrue(synced.supportsCodeWorkspaces)

        // Fresh install recovery also persists the full snapshot to cache (even when prior snapshot was null).
        val cached = cache.loadSnapshot()
        assertEquals("conv_proj", cached?.conversations?.single()?.id)
        assertEquals("ws_teyrin", cached?.activeCodeWorkspaceId)
        assertEquals(1, cached?.codeWorkspaces?.size)
    }

    @Test
    fun `codeWorkspaces decode persist select and forward codeWorkspaceId with projectId online and offline`() = runTest {
        val codec = Json { ignoreUnknownKeys = true }
        val decodedBootstrap = codec.decodeFromString(
            BootstrapResponseDto.serializer(),
            """
            {
              "hostName": "Mac Mini",
              "protocolVersion": "2026-12-05.2",
              "capabilities": { "chatModesV1": true, "codeWorkspacesV1": true },
              "conversations": [
                {
                  "id": "conv_9",
                  "title": "Build Android Preview",
                  "updatedAt": "2026-12-06T08:00:00Z",
                  "projectId": "proj_1",
                  "codeWorkspaceId": "ws_1",
                  "preview": "Running gradlew"
                }
              ],
              "projects": [
                { "id": "proj_1", "name": "Teyrin", "updatedAt": "2026-12-06T08:00:00Z", "conversationCount": 4 }
              ],
              "activeProjectId": "proj_1",
              "codeWorkspaces": [
                {
                  "id": "ws_1",
                  "name": "Teyrin",
                  "projectId": "proj_1",
                  "branch": "main",
                  "mode": "git",
                  "execution": "sandbox",
                  "hostPathLabel": "~/Developer/Teyrin"
                }
              ],
              "activeCodeWorkspaceId": "ws_1"
            }
            """.trimIndent(),
        )
        assertTrue(decodedBootstrap.capabilities.codeWorkspacesV1)
        assertEquals("ws_1", decodedBootstrap.activeCodeWorkspaceId)
        assertEquals("Teyrin", decodedBootstrap.codeWorkspaces.single().name)
        assertEquals("ws_1", decodedBootstrap.conversations.single().codeWorkspaceId)

        // Legacy v2 cached snapshots and outbox items without new codeWorkspace fields still decode cleanly.
        val legacySnapshot = codec.decodeFromString(
            CachedSnapshot.serializer(),
            """{"hostName":"Old Mac","activeProjectId":"workspace_root"}""",
        )
        assertTrue(legacySnapshot.codeWorkspaces.isEmpty())
        assertNull(legacySnapshot.activeCodeWorkspaceId)
        val legacyOutbox = codec.decodeFromString(
            OutboxItem.serializer(),
            """{"id":"out_legacy","prompt":"Hi","createdAt":"2026-12-05T00:00:00Z"}""",
        )
        assertNull(legacyOutbox.codeWorkspaceId)

        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi().apply {
            bootstrapActiveProjectId = "proj_1"
            // The computer lists the chat these messages start under the project they were sent to.
            bootstrapConversations = bootstrapConversations.map { it.copy(projectId = "proj_1") }
            bootstrapProjects = listOf(
                ProjectSummaryDto("proj_1", "Teyrin", null, "2026-12-06T08:00:00Z", 2),
                ProjectSummaryDto("proj_2", "Other", null, "2026-12-06T08:00:00Z", 1),
            )
            bootstrapCodeWorkspaces = listOf(
                CodeWorkspaceSummaryDto("ws_1", "Teyrin", "proj_1", "main", "git", "sandbox", "~/Developer/Teyrin"),
                CodeWorkspaceSummaryDto("ws_2", "Teyrin-Web", "proj_1", "dev", "git", "host", "~/Developer/Teyrin-Web"),
                CodeWorkspaceSummaryDto("ws_other", "OtherRepo", "proj_2", "main", "git", "sandbox", "~/Developer/Other"),
            )
            bootstrapActiveCodeWorkspaceId = "ws_1"
        }
        val socket = FakeSocket()
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = InMemoryCredStore(),
            cacheStore = cache,
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-code-workspaces"),
        )

        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel 11 Pro XL")
        childScope.advanceUntilIdle()

        assertEquals("ws_1", repo.uiState.value.activeCodeWorkspaceId)
        assertEquals(3, repo.uiState.value.codeWorkspaces.size)

        // Select ws_2 and verify state + cache + API call.
        repo.selectCodeWorkspace("ws_2")
        childScope.advanceUntilIdle()
        assertEquals(listOf("ws_2"), api.selectedCodeWorkspaceIds)
        assertEquals("ws_2", repo.uiState.value.activeCodeWorkspaceId)
        assertEquals("ws_2", cache.loadSnapshot()?.activeCodeWorkspaceId)

        // Online send forwards projectId and codeWorkspaceId.
        repo.setSelectedChatMode("build")
        repo.sendMessage("Add tests for companion sync")
        childScope.advanceUntilIdle()
        assertEquals("proj_1", api.startRequests.last().projectId)
        assertEquals("ws_2", api.startRequests.last().codeWorkspaceId)
        assertEquals("build", api.startRequests.last().chatMode)

        // Offline send preserves projectId and codeWorkspaceId through the outbox even if selection changes later.
        socket.emitState(ConnectionState.OFFLINE)
        repo.sendMessage("Queued coding task")
        childScope.advanceUntilIdle()
        assertEquals("ws_2", cache.listOutbox().single().codeWorkspaceId)
        assertEquals("proj_1", cache.listOutbox().single().projectId)

        socket.emitState(ConnectionState.CONNECTED)
        childScope.advanceUntilIdle()
        assertEquals("ws_2", api.startRequests.last().codeWorkspaceId)
        assertEquals("proj_1", api.startRequests.last().projectId)
        assertTrue(cache.listOutbox().isEmpty())

        // Clearing coding folder sends null and updates state.
        repo.selectCodeWorkspace(null)
        childScope.advanceUntilIdle()
        assertNull(repo.uiState.value.activeCodeWorkspaceId)
        assertNull(cache.loadSnapshot()?.activeCodeWorkspaceId)

        // Verify explicit-null serialization contract for /api/v1/code-workspaces/select.
        val explicitNullCodec = Json { encodeDefaults = true; explicitNulls = true }
        assertEquals(
            """{"codeWorkspaceId":null}""",
            explicitNullCodec.encodeToString(SelectCodeWorkspaceRequestDto.serializer(), SelectCodeWorkspaceRequestDto(null)),
        )
        assertEquals(
            """{"codeWorkspaceId":"ws_1"}""",
            explicitNullCodec.encodeToString(SelectCodeWorkspaceRequestDto.serializer(), SelectCodeWorkspaceRequestDto("ws_1")),
        )

        // Fail-closed: workspace belonging to a different project is never forwarded on sendMessage.
        socket.emit(runFinished(30))
        childScope.advanceUntilIdle()
        repo.selectCodeWorkspace("ws_other")
        childScope.advanceUntilIdle()
        repo.sendMessage("Do not use mismatched folder")
        childScope.advanceUntilIdle()
        assertEquals("proj_1", api.startRequests.last().projectId)
        assertNull(api.startRequests.last().codeWorkspaceId)
    }

    @Test
    fun `a reply stays in the chat's own project and folder whatever is selected`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi().apply {
            bootstrapActiveProjectId = "proj_1"
            bootstrapProjects = listOf(
                ProjectSummaryDto("proj_1", "Shop", null, "2026-12-06T08:00:00Z", 1),
                ProjectSummaryDto("proj_2", "Garden", null, "2026-12-06T08:00:00Z", 1),
            )
            bootstrapCodeWorkspaces = listOf(
                CodeWorkspaceSummaryDto("ws_1", "Shop", "proj_1"),
                CodeWorkspaceSummaryDto("ws_1b", "Shop web", "proj_1"),
                CodeWorkspaceSummaryDto("ws_2", "Garden", "proj_2"),
            )
            bootstrapActiveCodeWorkspaceId = "ws_1"
            bootstrapConversations = listOf(
                ConversationSummaryDto("conv_2", "Planting", "2026-12-06T08:00:00Z", projectId = "proj_2", codeWorkspaceId = "ws_2"),
                ConversationSummaryDto("conv_1b", "Checkout page", "2026-12-06T08:00:00Z", projectId = "proj_1", codeWorkspaceId = "ws_1b"),
                ConversationSummaryDto("conv_loose", "Dinner ideas", "2026-12-06T08:00:00Z"),
            )
        }
        val socket = FakeSocket()
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = InMemoryCredStore(),
            cacheStore = cache,
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-chat-project"),
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel 11 Pro XL")
        childScope.advanceUntilIdle()

        // The label uses the chat's project. The host resolves the existing chat's project and folder.
        repo.openConversation("conv_2")
        childScope.advanceUntilIdle()
        assertEquals("proj_1", repo.uiState.value.activeProjectId)
        assertEquals("proj_2", repo.uiState.value.chatProjectId)
        assertEquals("ws_2", repo.uiState.value.chatCodeWorkspaceId)
        repo.sendMessage("Carry on")
        childScope.advanceUntilIdle()
        assertEquals("conv_2", api.startRequests.last().conversationId)
        assertNull(api.startRequests.last().projectId)
        assertNull(api.startRequests.last().codeWorkspaceId)
        assertTrue(api.startRequests.last().inheritComputerFolder)
        val followUpCodec = Json { explicitNulls = false }
        val followUpWire = followUpCodec.parseToJsonElement(followUpCodec.encodeChatStart(api.startRequests.last())).jsonObject
        assertFalse("codeWorkspaceId" in followUpWire)

        // A chat with no project is not pulled into the selected one.
        repo.openConversation("conv_loose")
        childScope.advanceUntilIdle()
        assertEquals("workspace_root", repo.uiState.value.chatProjectId)
        assertNull(repo.uiState.value.chatCodeWorkspaceId)
        socket.emitState(ConnectionState.OFFLINE)
        repo.sendMessage("And pudding")
        childScope.advanceUntilIdle()
        assertNull(cache.listOutbox().single().projectId)
        assertNull(cache.listOutbox().single().codeWorkspaceId)
        socket.emitState(ConnectionState.CONNECTED)
        childScope.advanceUntilIdle()
        assertNull(api.startRequests.last().projectId)

        // Same project, different folder: the chat's own, until it is changed in that chat.
        repo.openConversation("conv_1b")
        childScope.advanceUntilIdle()
        assertEquals("ws_1b", repo.uiState.value.chatCodeWorkspaceId)
        repo.selectCodeWorkspace("ws_1")
        childScope.advanceUntilIdle()
        assertEquals("ws_1", repo.uiState.value.chatCodeWorkspaceId)
        repo.openConversation("conv_1b")
        childScope.advanceUntilIdle()
        assertEquals("ws_1b", repo.uiState.value.chatCodeWorkspaceId)

        // New chat keeps the selected project, but neither a pending change nor a
        // subsequent refresh can attach the computer's coding folder to the draft.
        repo.setSelectedChatMode("build")
        repo.selectCodeWorkspace("ws_1")
        repo.openConversation(null)
        childScope.advanceUntilIdle()
        assertEquals("proj_1", repo.uiState.value.chatProjectId)
        assertNull(repo.uiState.value.chatCodeWorkspaceId)
        assertEquals("auto", repo.uiState.value.preferences.selectedChatMode)
        repo.sendMessage("What can we do with the kids on holiday?")
        childScope.advanceUntilIdle()
        val sent = api.startRequests.last()
        assertNull(sent.codeWorkspaceId)
        assertNull(sent.chatMode)
        val codec = Json { encodeDefaults = true; explicitNulls = false }
        val wire = codec.parseToJsonElement(codec.encodeChatStart(sent)).jsonObject
        assertEquals(kotlinx.serialization.json.JsonNull, wire["codeWorkspaceId"])
        assertFalse("chatMode" in wire)
        repo.openConversation("conv_1b")
        childScope.advanceUntilIdle()
        assertEquals("ws_1b", repo.uiState.value.chatCodeWorkspaceId)
    }

    @Test
    fun `stale project HTTP 400 refreshes projects automatically and restores draft for retry`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val api = FakeApi().apply {
            bootstrapActiveProjectId = "proj_1"
            bootstrapProjects = listOf(
                ProjectSummaryDto("proj_1", "Alpha", null, "2026-12-06T08:00:00Z", 1),
                ProjectSummaryDto("proj_2", "Beta", null, "2026-12-06T08:00:00Z", 2),
            )
        }
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = InMemoryCredStore(),
            cacheStore = cache,
            api = api,
            socket = FakeSocket(),
            cacheDir = File("build/tmp-test-stale-project-400"),
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel 11 Pro XL")
        childScope.advanceUntilIdle()

        // Desktop switches to proj_2 while Android still thinks proj_1 is active.
        api.bootstrapActiveProjectId = "proj_2"
        api.startError = CompanionHttpException(400, "Active project mismatch on Desktop.")
        val beforeCalls = api.bootstrapCalls

        repo.sendMessage("Refactor auth handler")
        childScope.advanceUntilIdle()

        assertTrue(api.bootstrapCalls > beforeCalls)
        assertEquals("proj_2", repo.uiState.value.activeProjectId)
        assertEquals("Refactor auth handler", repo.uiState.value.restorableDraft)
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("try again", ignoreCase = true))
        assertTrue(cache.listOutbox().isEmpty())
    }

    @Test
    fun `mission control fetches campaigns, executes step actions, inspects diff, and merges exact SHA`() = runTest {
        val codec = Json { ignoreUnknownKeys = true }
        val decodedMc = codec.decodeFromString(
            MissionControlResponseDto.serializer(),
            """
            {
              "campaigns": [
                {
                  "goalRunId": "goal_42",
                  "conversationId": "conv_1",
                  "projectId": "proj_1",
                  "title": "Build Mission Control",
                  "status": "awaiting_merge_approval",
                  "activeConcurrency": 2,
                  "maxConcurrency": 3,
                  "spentUsd": 0.42,
                  "reservedUsd": 0.10,
                  "budgetUsd": 3.0,
                  "baseBranch": "main",
                  "baseHeadSha": "aaaa1111bbbb2222",
                  "verifiedCommitSha": "cccc3333dddd4444",
                  "worktreeBranch": "teyrin/goal-42",
                  "verificationPassed": true,
                  "verificationSummary": "Typecheck and unit tests passed.",
                  "steps": [
                    {
                      "stepId": "step_1",
                      "title": "Implement API",
                      "status": "running",
                      "health": "healthy",
                      "workerRole": "implementer",
                      "providerId": "anthropic",
                      "modelId": "claude-sonnet-4",
                      "engine": "claude-cli",
                      "dependencies": [],
                      "branch": "teyrin/step-1",
                      "progressNote": "Writing route handlers"
                    },
                    {
                      "stepId": "step_2",
                      "title": "Write tests",
                      "status": "paused",
                      "health": "degraded",
                      "workerRole": "verifier",
                      "engine": "codex-cli",
                      "dependencies": ["step_1"],
                      "pausedReason": "Owner paused"
                    }
                  ],
                  "updatedAt": "2026-12-06T09:00:00Z"
                }
              ],
              "resourcePressure": {
                "pressureLevel": "elevated",
                "highSwap": true,
                "heavyBuildActive": true,
                "loadedModelId": "qwen3:8b",
                "maxLocalConcurrent": 1
              }
            }
            """.trimIndent(),
        )
        assertEquals(1, decodedMc.campaigns.size)
        assertEquals("elevated", decodedMc.resourcePressure?.pressureLevel)
        assertEquals(true, decodedMc.resourcePressure?.highSwap)
        assertEquals(listOf("step_1"), decodedMc.campaigns.single().steps[1].dependencies)

        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val socket = FakeSocket()
        val api = FakeApi().apply {
            missionControlResponse = decodedMc
            diffResponse = MissionControlDiffResponseDto(
                goalRunId = "goal_42",
                baseHeadSha = "aaaa1111bbbb2222",
                verifiedCommitSha = "cccc3333dddd4444",
                files = listOf(MissionControlDiffFileDto("src/server.ts", "modified", 25, 3)),
                diffText = "@@ -1,3 +1,5 @@\n+export const ok = true;",
                truncated = false,
            )
        }
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = InMemoryCredStore(),
            cacheStore = cache,
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-mission-control"),
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel 11 Pro XL")
        childScope.advanceUntilIdle()

        assertTrue(repo.uiState.value.supportsMissionControl)
        assertEquals(1, repo.uiState.value.missionControlCampaigns.size)
        assertEquals("elevated", repo.uiState.value.missionControlResourcePressure?.pressureLevel)

        // All 4 step actions: pause, resume, retry, cancel
        repo.performMissionControlStepAction("goal_42", "step_1", "pause")
        childScope.advanceUntilIdle()
        assertEquals("paused", repo.uiState.value.missionControlCampaigns.single().steps[0].status)

        repo.performMissionControlStepAction("goal_42", "step_1", "resume")
        childScope.advanceUntilIdle()
        assertEquals("running", repo.uiState.value.missionControlCampaigns.single().steps[0].status)

        repo.performMissionControlStepAction("goal_42", "step_2", "retry")
        childScope.advanceUntilIdle()
        assertEquals("running", repo.uiState.value.missionControlCampaigns.single().steps[1].status)

        repo.performMissionControlStepAction("goal_42", "step_2", "cancel")
        childScope.advanceUntilIdle()
        assertEquals("cancelled", repo.uiState.value.missionControlCampaigns.single().steps[1].status)

        assertEquals(
            listOf(
                Triple("goal_42", "step_1", "pause"),
                Triple("goal_42", "step_1", "resume"),
                Triple("goal_42", "step_2", "retry"),
                Triple("goal_42", "step_2", "cancel"),
            ),
            api.stepActions,
        )

        // Diff inspection
        repo.loadMissionControlDiff("goal_42")
        childScope.advanceUntilIdle()
        assertEquals(listOf("goal_42"), api.diffRequests)
        assertEquals("cccc3333dddd4444", repo.uiState.value.activeMissionControlDiff?.verifiedCommitSha)
        assertEquals(25, repo.uiState.value.activeMissionControlDiff?.files?.single()?.additions)

        // Conflict 409 on stale SHA surfaces clear error and refreshes Mission Control
        val callsBeforeConflict = api.missionControlCalls
        api.mergeError = CompanionHttpException(409, "SHA mismatch")
        repo.mergeMissionControlGoal("goal_42", "stale0000")
        childScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("changed on your computer"))
        assertTrue(api.missionControlCalls > callsBeforeConflict)

        // Exact-SHA merge approval succeeds and clears active diff
        api.mergeError = null
        repo.mergeMissionControlGoal("goal_42", "cccc3333dddd4444")
        childScope.advanceUntilIdle()
        assertEquals("goal_42" to "cccc3333dddd4444", api.mergeRequests.last())
        assertEquals("completed", repo.uiState.value.missionControlCampaigns.single().status)
        assertNull(repo.uiState.value.activeMissionControlDiff)

        // WS mission_control.changed triggers live refresh
        val callsBeforeWs = api.missionControlCalls
        socket.emit(WsEnvelopeDto(seq = 10, type = "mission_control.changed"))
        childScope.advanceUntilIdle()
        assertTrue(api.missionControlCalls > callsBeforeWs)
    }

    @Test
    fun `remote objective creation forwards project, workspace, mode, engineId, and budgetUsd and validates inputs`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val api = FakeApi().apply {
            bootstrapActiveProjectId = "workspace_root"
            bootstrapProjects = listOf(
                ProjectSummaryDto("proj_1", "Teyrin App", null, "2026-12-06T09:00:00Z", 2),
            )
            bootstrapCodeWorkspaces = listOf(
                CodeWorkspaceSummaryDto("ws_1", "Teyrin", "proj_1", "main", "git", "sandbox"),
            )
        }
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = InMemoryCredStore(),
            cacheStore = InMemoryCacheStore(),
            api = api,
            socket = FakeSocket(),
            cacheDir = File("build/tmp-test-remote-objective"),
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel 11 Pro XL")
        childScope.advanceUntilIdle()

        // Invalid engine fails closed
        repo.startRemoteObjective(
            rawPrompt = "Should reject",
            projectId = "proj_1",
            codeWorkspaceId = "ws_1",
            chatMode = "orchestrate",
            engineId = "unknown-engine",
            budgetUsd = 2.0,
        )
        childScope.advanceUntilIdle()
        assertTrue(api.startRequests.isEmpty())
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("Unsupported coding engine"))

        // Invalid budget fails closed
        repo.startRemoteObjective(
            rawPrompt = "Should reject budget",
            projectId = "proj_1",
            codeWorkspaceId = "ws_1",
            chatMode = "orchestrate",
            engineId = "opencode",
            budgetUsd = 999.0,
        )
        childScope.advanceUntilIdle()
        assertTrue(api.startRequests.isEmpty())
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("Budget cap"))

        // Valid remote objective forwards exact parameters
        repo.startRemoteObjective(
            rawPrompt = "Add parallel worker diff sheet",
            projectId = "proj_1",
            codeWorkspaceId = "ws_1",
            chatMode = "orchestrate",
            modelValue = "anthropic|claude-sonnet-4",
            engineId = "claude-cli",
            budgetUsd = 4.5,
        )
        childScope.advanceUntilIdle()
        val req = api.startRequests.single()
        assertEquals("proj_1", req.projectId)
        assertEquals("ws_1", req.codeWorkspaceId)
        assertEquals("orchestrate", req.chatMode)
        assertEquals("anthropic", req.routeId)
        assertEquals("claude-sonnet-4", req.modelId)
        assertEquals("claude-cli", req.engineId)
        assertEquals(4.5, req.budgetUsd ?: 0.0, 0.0001)
    }

    @Test
    fun `S01 ephemeral incognito attachments upload ephemerally, never persist to outbox or SQLite, wipe on send clear and unpair, and enforce capability check`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val socket = FakeSocket()
        val api = FakeApi().apply {
            supportsIncognitoAttachments = true
        }
        val repo = CompanionRepository(
            scope = childScope,
            credentialStore = InMemoryCredStore(),
            cacheStore = cache,
            api = api,
            socket = socket,
            cacheDir = File("build/tmp-test-s01-incognito-attachments"),
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel 11 Pro XL")
        childScope.advanceUntilIdle()

        repo.startIncognitoChat(localOnly = true)
        val photo = PendingAttachment(
            localId = "eph_local_1",
            fileName = "secret_receipt.jpg",
            mimeType = "image/jpeg",
            sizeBytes = 2048L,
            dataBase64 = "AQIDBA==",
        )
        repo.addPendingAttachment(photo)
        assertEquals(listOf(photo), repo.uiState.value.ephemeralIncognitoAttachments)
        assertTrue(repo.uiState.value.pendingAttachments.isEmpty())

        // Oversized (> 8 MiB) incognito attachment is rejected immediately
        val tooBig = PendingAttachment(
            localId = "eph_big",
            fileName = "huge.pdf",
            mimeType = "application/pdf",
            sizeBytes = 9L * 1024 * 1024,
            dataBase64 = "AA==",
        )
        repo.addPendingAttachment(tooBig)
        assertEquals(1, repo.uiState.value.ephemeralIncognitoAttachments.size)
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("8 MB"))

        // Send in Incognito: uploads via ephemeral endpoint, passes ephemeralAttachmentIds, wipes memory immediately, zero SQLite/outbox writes
        repo.sendMessage("Summarise this receipt privately")
        assertTrue(repo.uiState.value.ephemeralIncognitoAttachments.isEmpty())
        childScope.advanceUntilIdle()

        assertEquals(1, api.ephemeralUploadRequests.size)
        assertEquals("secret_receipt.jpg", api.ephemeralUploadRequests.single().fileName)
        assertTrue(api.uploadRequests.isEmpty()) // Never uses persistent /api/v1/attachments!
        val startReq = api.startRequests.single()
        assertEquals("incognito", startReq.privacyMode)
        assertEquals(true, startReq.incognitoLocalOnly)
        assertEquals(listOf("eph_1"), startReq.ephemeralAttachmentIds)
        assertNull(startReq.attachmentIds)
        assertTrue(cache.listOutbox().isEmpty())
        assertTrue(cache.convs.isEmpty())

        // Clear incognito wipes staged ephemeral attachments immediately
        repo.addPendingAttachment(photo)
        assertEquals(1, repo.uiState.value.ephemeralIncognitoAttachments.size)
        repo.clearAndExitIncognito()
        childScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.ephemeralIncognitoAttachments.isEmpty())

        // Older desktop (incognitoAttachmentsV1 = false) fails clearly without uploading or sending
        api.supportsIncognitoAttachments = false
        repo.refreshSummaryOnly()
        childScope.advanceUntilIdle()
        assertEquals(false, repo.uiState.value.supportsIncognitoAttachments)

        repo.startIncognitoChat(localOnly = false)
        repo.addPendingAttachment(photo)
        assertTrue(repo.uiState.value.ephemeralIncognitoAttachments.isEmpty())
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("Update Teyrin"))

        // Live capability downgrade recheck also blocks ephemeral upload & send
        api.supportsIncognitoAttachments = true
        repo.refreshSummaryOnly()
        childScope.advanceUntilIdle()
        repo.addPendingAttachment(photo)
        assertEquals(1, repo.uiState.value.ephemeralIncognitoAttachments.size)
        api.supportsIncognitoAttachments = false
        val uploadsBefore = api.ephemeralUploadRequests.size
        val startsBefore = api.startRequests.size
        repo.sendMessage("Should fail capability recheck")
        childScope.advanceUntilIdle()
        assertEquals(uploadsBefore, api.ephemeralUploadRequests.size)
        assertEquals(startsBefore, api.startRequests.size)
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("Update Teyrin"))
        assertTrue(cache.listOutbox().isEmpty())

        // Unpair wipes any staged ephemeral incognito attachments immediately
        api.supportsIncognitoAttachments = true
        repo.refreshSummaryOnly()
        childScope.advanceUntilIdle()
        repo.addPendingAttachment(photo)
        assertEquals(1, repo.uiState.value.ephemeralIncognitoAttachments.size)
        repo.unpair()
        assertTrue(repo.uiState.value.ephemeralIncognitoAttachments.isEmpty())
        assertTrue(cache.listOutbox().isEmpty())
    }

    @Test
    fun `build release snapshot, plan, start and approval flow`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val api = FakeApi()
        val repo = CompanionRepository(
            childScope,
            InMemoryCredStore(),
            InMemoryCacheStore(),
            api,
            FakeSocket(),
            File("build/tmp-test-build-release"),
        )
        api.buildReleaseResponse = BuildReleaseResponseDto(
            artifacts = listOf(
                BuildArtifactDto(
                    artifactId = "build_1.1",
                    fileName = "app.apk",
                    projectName = "Teyrin",
                    sha256 = "b".repeat(64),
                    sizeBytes = 1024,
                    version = "1.0.0",
                ),
            ),
            destinations = listOf(
                BuildDestinationDto(id = "play", kind = "google_play", label = "Google Play", profileId = "profile_1", profileName = "Teyrin"),
            ),
            profiles = listOf(
                BuildProfileSummaryDto(profileId = "profile_1", projectId = "project_1", projectName = "Teyrin", platforms = listOf("android")),
            ),
            workspaces = listOf(BuildWorkspaceDto(hostCapable = true, id = "ws_1", name = "Teyrin")),
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        repo.refreshBuildRelease()
        childScope.advanceUntilIdle()
        assertEquals("Teyrin", repo.uiState.value.buildRelease?.workspaces?.first()?.name)
        assertEquals(1, repo.uiState.value.buildRelease?.artifacts?.size)

        repo.planBuild("ws_1", "profile_1", "android", "preview")
        childScope.advanceUntilIdle()
        assertEquals("plan_1", repo.uiState.value.buildPlan?.planId)

        repo.startBuild("play", "internal")
        childScope.advanceUntilIdle()
        assertEquals(1, api.startedBuilds.size)
        assertEquals("plan_1", api.startedBuilds.single().planId)
        assertEquals("play", api.startedBuilds.single().destinationId)
        assertNull(repo.uiState.value.buildPlan)

        repo.prepareRelease("run_1", "publish")
        childScope.advanceUntilIdle()
        assertEquals("a".repeat(64), repo.uiState.value.releaseApproval?.approvalDigest)
        repo.performReleaseAction("run_1", "publish", "a".repeat(64))
        childScope.advanceUntilIdle()
        assertEquals("publish", api.releaseActions.single().second.action)
        assertEquals("Recorded publish.", repo.uiState.value.statusMessage)
    }

    @Test
    fun `an automation switch shows the computer's answer and stays put when it fails`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val api = FakeApi()
        val repo = CompanionRepository(
            childScope,
            InMemoryCredStore(),
            InMemoryCacheStore(),
            api,
            FakeSocket(),
            File("build/tmp-test-automations"),
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        assertTrue(repo.uiState.value.automations.single().enabled)

        repo.setAutomationEnabled("s1", false)
        childScope.advanceUntilIdle()
        assertFalse(repo.uiState.value.automations.single().enabled)

        api.automationError = IOException("asleep")
        repo.setAutomationEnabled("s1", true)
        childScope.advanceUntilIdle()
        assertFalse(repo.uiState.value.automations.single().enabled)
        assertNull(repo.uiState.value.busyAutomationId)
        assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("could not be changed"))
    }

    @Test
    fun `automations come across from the computer and older computers simply have none`() {
        val json = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }
        val current = json.decodeFromString<BootstrapResponseDto>(
            """{"hostName":"Mac","protocolVersion":"1","latestSeq":0,"activeProjectId":"workspace_root","automations":[{"scheduleId":"s1","name":"Morning brief","enabled":false,"when":"Weekdays at 08:00"}]}""",
        )
        assertEquals("Weekdays at 08:00", current.automations.single().timing)
        assertFalse(current.automations.single().enabled)
        val older = json.decodeFromString<BootstrapResponseDto>(
            """{"hostName":"Mac","protocolVersion":"1","latestSeq":0,"activeProjectId":"workspace_root"}""",
        )
        assertTrue(older.automations.isEmpty())
    }

    @Test
    fun `toggles bypass permissions and handles desktop websocket sync`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val api = FakeApi()
        val socket = FakeSocket()
        val repo = CompanionRepository(
            childScope,
            InMemoryCredStore(),
            InMemoryCacheStore(),
            api,
            socket,
            File("build/tmp-test-bypass"),
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()
        assertFalse(repo.uiState.value.bypassPermissionsEnabled)
        assertTrue(repo.uiState.value.supportsBypassPermissions)

        repo.setBypassPermissions(true)
        childScope.advanceUntilIdle()
        assertTrue(api.bypassPermissionsEnabled)
        assertTrue(repo.uiState.value.bypassPermissionsEnabled)

        socket.emit(
            WsEnvelopeDto(
                seq = 6,
                occurredAt = "2026-12-09T14:00:00Z",
                type = "safety.bypass_permissions_changed",
                payload = JsonObject(mapOf("enabled" to JsonPrimitive(false))),
            ),
        )
        childScope.advanceUntilIdle()
        assertFalse(repo.uiState.value.bypassPermissionsEnabled)
    }

    @Test
    fun `live orchestration updates merge cleanly into hydrated active run message`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val api = FakeApi().apply {
            detailById["conv_orch"] = ConversationDetailDto(
                id = "conv_orch",
                title = "complete phase 0",
                updatedAt = "2026-12-09T17:29:00Z",
                activeRunId = "run_live",
                messages = listOf(
                    ChatMessageDto(
                        id = "u1",
                        role = "user",
                        content = "complete phase 0",
                        createdAt = "2026-12-09T17:28:59Z",
                    ),
                    ChatMessageDto(
                        id = "conv_orch-run-run_live",
                        role = "assistant",
                        content = "",
                        createdAt = "2026-12-09T17:29:00Z",
                        orchestration = OrchestrationSummaryDto(
                            workPackageId = "wp_1",
                            status = "planning",
                            currentStage = "planning",
                            goal = "complete phase 0",
                        ),
                    ),
                ),
            )
        }
        val socket = FakeSocket()
        val repo = CompanionRepository(
            childScope,
            InMemoryCredStore(),
            InMemoryCacheStore(),
            api,
            socket,
            File("build/tmp-test-orch-merge"),
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()

        repo.openConversation("conv_orch")
        childScope.advanceUntilIdle()
        assertEquals(2, repo.uiState.value.activeMessages.size)
        assertEquals("planning", repo.uiState.value.activeMessages[1].orchestration?.status)

        socket.emit(
            WsEnvelopeDto(
                seq = 10,
                occurredAt = "2026-12-09T17:29:05Z",
                type = "chat.event",
                payload = Json { ignoreUnknownKeys = true }.parseToJsonElement(
                    """
                    {
                      "conversationId": "conv_orch",
                      "runId": "run_live",
                      "chatEvent": {
                        "type": "orchestration.updated",
                        "orchestration": {
                          "workPackageId": "wp_1",
                          "status": "implementing",
                          "currentStage": "implementing",
                          "goal": "complete phase 0",
                          "totalSteps": 2,
                          "completedSteps": 0,
                          "goalSteps": [
                            { "id": "s1", "title": "Step 1", "status": "running" },
                            { "id": "s2", "title": "Step 2", "status": "pending" }
                          ]
                        }
                      }
                    }
                    """.trimIndent(),
                ).jsonObject,
            ),
        )
        childScope.advanceUntilIdle()

        val msgs = repo.uiState.value.activeMessages
        assertEquals(2, msgs.size)
        assertEquals("conv_orch-run-run_live", msgs[1].id)
        assertEquals("implementing", msgs[1].orchestration?.status)
        assertEquals(2, msgs[1].orchestration?.goalSteps?.size)
    }

    @Test
    fun `openConversation merges offline outbox, deleteConversation purges cache, and unpair cleans builds dir`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val cacheDir = File("build/tmp-test-wave5a-cache").apply {
            deleteRecursively()
            mkdirs()
        }
        val buildsDir = File(cacheDir, "builds").apply { mkdirs() }
        val staleBuild = File(buildsDir, "stale.apk").apply { writeText("apk-bytes") }
        val artifactsDir = File(cacheDir, "artifacts").apply { mkdirs() }
        val staleArtifact = File(artifactsDir, "doc.pdf").apply { writeText("pdf-bytes") }

        val repo = CompanionRepository(
            childScope,
            InMemoryCredStore(),
            cache,
            FakeApi(),
            FakeSocket(),
            cacheDir,
        )
        repo.pairManual("https://teyrin-host.example.ts.net", "pair_" + "p".repeat(18), "Pixel")
        childScope.advanceUntilIdle()

        val cached = ConversationDetailDto(
            id = "conv_1",
            title = "Cached thread",
            updatedAt = "2026-12-20T00:00:00Z",
            messages = listOf(
                ChatMessageDto(id = "m_1", role = "user", content = "First", createdAt = "2026-12-20T00:00:00Z"),
            ),
        )
        cache.saveConversation(cached)
        cache.enqueueOutbox(
            OutboxItem(
                id = "m_1",
                conversationId = "conv_1",
                prompt = "Duplicate id should not double-render",
                createdAt = "2026-12-20T00:00:01Z",
            ),
        )
        cache.enqueueOutbox(
            OutboxItem(
                id = "out_2",
                conversationId = "conv_1",
                prompt = "Queued offline follow-up",
                createdAt = "2026-12-20T00:00:02Z",
            ),
        )

        val repoWithOutbox = CompanionRepository(
            childScope,
            InMemoryCredStore().apply {
                creds = CompanionCredentials(
                    serverUrl = "https://teyrin-host.example.ts.net",
                    accessToken = "tok_test",
                    deviceId = "dev_1",
                    hostName = "Mac",
                )
            },
            cache,
            FakeApi(),
            FakeSocket(autoConnect = false),
            cacheDir,
        )
        childScope.advanceUntilIdle()
        repoWithOutbox.openConversation("conv_1")
        val merged = repoWithOutbox.uiState.value.activeMessages
        assertEquals(listOf("m_1", "out_2"), merged.map { it.id })
        assertTrue(merged.last().pendingOffline)

        repo.deleteConversation("conv_1")
        childScope.advanceUntilIdle()
        assertEquals(null, cache.loadConversation("conv_1"))

        assertTrue(staleBuild.exists())
        assertTrue(staleArtifact.exists())
        repo.unpair()
        childScope.advanceUntilIdle()
        assertTrue(!staleBuild.exists())
        assertTrue(!staleArtifact.exists())
    }

    @Test
    fun `proactive token renewal rotates token expiring within 24 hours and reconnects socket`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val credStore = InMemoryCredStore().apply {
            creds = CompanionCredentials(
                serverUrl = "https://teyrin-host.example.ts.net",
                accessToken = "tok_old",
                deviceId = "dev_1",
                hostName = "Mac",
            )
        }
        val api = FakeApi().apply {
            bootstrapTokenExpiresAt = java.time.Instant.now().plusSeconds(3600).toString()
            renewTokenResponse = TokenRenewResponseDto(
                accessToken = "tok_new",
                deviceId = "dev_1",
                expiresAt = java.time.Instant.now().plusSeconds(30L * 86_400L).toString(),
                protocolVersion = "2026-11-27.1",
            )
        }
        val socket = FakeSocket(autoConnect = false)
        val cacheDir = kotlin.io.path.createTempDirectory("teyrin-renew-").toFile()
        try {
            val repo = CompanionRepository(childScope, credStore, InMemoryCacheStore(), api, socket, cacheDir)
            repo.start()
            childScope.advanceUntilIdle()

            assertEquals(1, api.renewTokenCalls)
            assertEquals("tok_new", credStore.loadCredentials()?.accessToken)
            assertEquals("tok_new", socket.connectedCredentials.last().accessToken)
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `proactive token renewal skips tokens with more than 24 hours remaining`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val credStore = InMemoryCredStore().apply {
            creds = CompanionCredentials(
                serverUrl = "https://teyrin-host.example.ts.net",
                accessToken = "tok_fresh",
                deviceId = "dev_1",
                hostName = "Mac",
            )
        }
        val api = FakeApi().apply {
            bootstrapTokenExpiresAt = java.time.Instant.now().plusSeconds(72L * 3600L).toString()
            renewTokenResponse = TokenRenewResponseDto(
                accessToken = "tok_unexpected",
                deviceId = "dev_1",
                expiresAt = java.time.Instant.now().plusSeconds(30L * 86_400L).toString(),
            )
        }
        val socket = FakeSocket(autoConnect = false)
        val cacheDir = kotlin.io.path.createTempDirectory("teyrin-renew-skip-").toFile()
        try {
            val repo = CompanionRepository(childScope, credStore, InMemoryCacheStore(), api, socket, cacheDir)
            repo.start()
            childScope.advanceUntilIdle()

            assertEquals(0, api.renewTokenCalls)
            assertEquals("tok_fresh", credStore.loadCredentials()?.accessToken)
            assertEquals("tok_fresh", socket.connectedCredentials.last().accessToken)
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `unpairing while token renewal is in flight does not resurrect credentials`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val credStore = InMemoryCredStore().apply {
            creds = CompanionCredentials(
                serverUrl = "https://teyrin-host.example.ts.net",
                accessToken = "tok_old",
                deviceId = "dev_1",
                hostName = "Mac",
            )
        }
        val gate = CompletableDeferred<Unit>()
        val api = FakeApi().apply {
            bootstrapTokenExpiresAt = java.time.Instant.now().plusSeconds(1800).toString()
            renewTokenGate = gate
            renewTokenResponse = TokenRenewResponseDto(
                accessToken = "tok_zombie",
                deviceId = "dev_1",
                expiresAt = java.time.Instant.now().plusSeconds(30L * 86_400L).toString(),
            )
        }
        val socket = FakeSocket(autoConnect = false)
        val cacheDir = kotlin.io.path.createTempDirectory("teyrin-renew-unpair-").toFile()
        try {
            val repo = CompanionRepository(childScope, credStore, InMemoryCacheStore(), api, socket, cacheDir)
            repo.start()
            childScope.advanceUntilIdle()
            assertEquals(1, api.renewTokenCalls)

            repo.unpair()
            gate.complete(Unit)
            childScope.advanceUntilIdle()

            assertNull(credStore.loadCredentials())
            assertTrue(socket.connectedCredentials.isEmpty())
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `Finding 10 - two rejected queued drafts preserve both texts, attachments, conversations and survive restart`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val cache = InMemoryCacheStore()
        val credStore = InMemoryCredStore().apply {
            creds = CompanionCredentials(
                serverUrl = "https://teyrin-host.example.ts.net",
                accessToken = "tok_test",
                deviceId = "dev_1",
                hostName = "Mac",
            )
        }
        val att1 = PendingAttachment(localId = "a1", fileName = "first.pdf", mimeType = "application/pdf", dataBase64 = "Zmlyc3Q=", sizeBytes = 5)
        val att2 = PendingAttachment(localId = "a2", fileName = "second.png", mimeType = "image/png", dataBase64 = "c2Vjb25k", sizeBytes = 6)
        cache.enqueueOutbox(
            OutboxItem(
                id = "q_1",
                conversationId = "conv_a",
                prompt = "First draft",
                attachments = listOf(att1),
                createdAt = "2026-12-26T09:00:00Z",
            ),
        )
        cache.enqueueOutbox(
            OutboxItem(
                id = "q_2",
                conversationId = "conv_b",
                prompt = "Second draft",
                attachments = listOf(att2),
                createdAt = "2026-12-26T09:00:01Z",
            ),
        )
        val api = FakeApi().apply {
            startError = CompanionHttpException(400, "Refused draft")
        }
        val socket = FakeSocket()
        val cacheDir = kotlin.io.path.createTempDirectory("teyrin-f10-").toFile()
        try {
            val repo = CompanionRepository(childScope, credStore, cache, api, socket, cacheDir)
            repo.addPendingAttachment(
                PendingAttachment(localId = "existing", fileName = "keep.txt", mimeType = "text/plain", dataBase64 = "a2VlcA==", sizeBytes = 4),
            )
            repo.flushOutbox()
            childScope.advanceUntilIdle()

            val rejected = cache.listOutbox().filter { it.rejected }
            assertEquals(listOf("First draft", "Second draft"), rejected.map { it.prompt })
            assertEquals(listOf("conv_a", "conv_b"), rejected.map { it.conversationId })
            assertEquals(listOf("first.pdf"), rejected[0].attachments.map { it.fileName })
            assertEquals(listOf("second.png"), rejected[1].attachments.map { it.fileName })
            // Pre-existing composer attachment is untouched.
            assertEquals(listOf("keep.txt"), repo.uiState.value.pendingAttachments.map { it.fileName })

            // Recreate repository over the same store (simulating restart) -> both drafts stay recoverable.
            val restarted = CompanionRepository(childScope, credStore, cache, api, FakeSocket(), cacheDir)
            restarted.start()
            childScope.advanceUntilIdle()
            val afterRestart = restarted.uiState.value.outbox.filter { it.rejected }
            assertEquals(listOf("First draft", "Second draft"), afterRestart.map { it.prompt })

            // Restore first draft into composer, then restore second -> neither overwrites the other!
            restarted.restoreRejectedDraft("q_1")
            restarted.restoreRejectedDraft("q_2")
            childScope.advanceUntilIdle()
            assertEquals("First draft\n\nSecond draft", restarted.uiState.value.restorableDraft)
            assertEquals(listOf("first.pdf", "second.png"), restarted.uiState.value.pendingAttachments.map { it.fileName })
            assertTrue(cache.listOutbox().isEmpty())

            // Independent retry & dismiss affect only the targeted draft.
            cache.enqueueOutbox(
                OutboxItem(
                    id = "q_retry",
                    conversationId = "conv_c",
                    prompt = "Retry me",
                    attachments = emptyList(),
                    createdAt = "2026-12-26T09:05:00Z",
                    rejected = true,
                    error = "Refused once",
                ),
            )
            cache.enqueueOutbox(
                OutboxItem(
                    id = "q_dismiss",
                    conversationId = "conv_d",
                    prompt = "Dismiss me",
                    attachments = emptyList(),
                    createdAt = "2026-12-26T09:06:00Z",
                    rejected = true,
                    error = "Refused twice",
                ),
            )
            restarted.start()
            childScope.advanceUntilIdle()
            api.startError = null
            restarted.dismissRejectedDraft("q_dismiss")
            childScope.advanceUntilIdle()
            assertEquals(listOf("q_retry"), cache.listOutbox().map { it.id })
            restarted.retryRejectedDraft("q_retry")
            childScope.advanceUntilIdle()
            assertTrue(cache.listOutbox().none { it.id == "q_retry" })
            assertTrue(api.startRequests.any { it.prompt == "Retry me" })
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `review finding 3 - queued outbox message for Office Mac is never sent to Home PC`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val credStore = InMemoryCredStore()
        val cache = InMemoryCacheStore()
        val sentByComputer = mutableListOf<Pair<String, String>>()
        val officeMac = CompanionCredentials(
            serverUrl = "https://office-mac.example.ts.net",
            deviceId = "dev_office_mac",
            accessToken = "tyc_" + "a".repeat(24),
            hostName = "Office Mac",
            fingerprint = "fp_mac",
        )
        val homePc = CompanionCredentials(
            serverUrl = "https://home-pc.example.ts.net",
            deviceId = "dev_home_pc",
            accessToken = "tyc_" + "b".repeat(24),
            hostName = "Home PC",
            fingerprint = "fp_pc",
        )
        credStore.savePairedComputer(homePc)
        credStore.savePairedComputer(officeMac)
        val api = object : FakeApi() {
            override suspend fun startChat(creds: CompanionCredentials, request: ChatStartRequestDto): ChatStartResponseDto {
                sentByComputer.add(creds.deviceId to request.prompt)
                return super.startChat(creds, request)
            }
        }
        val socket = FakeSocket()
        val cacheDir = kotlin.io.path.createTempDirectory("teyrin-f3-").toFile()
        try {
            val repo = CompanionRepository(childScope, credStore, cache, api, socket, cacheDir)
            repo.start()
            childScope.advanceUntilIdle()

            // Office Mac goes offline; user queues a work note intended for Office Mac.
            socket.emitState(ConnectionState.OFFLINE)
            repo.sendMessage("Work note meant for the office Mac")
            childScope.advanceUntilIdle()
            assertEquals(1, cache.listOutboxForComputer("dev_office_mac").size)
            assertTrue(sentByComputer.isEmpty())

            // Switch to Home PC (online!) -> flushOutbox MUST send ZERO messages to Home PC!
            repo.switchComputer("dev_home_pc")
            childScope.advanceUntilIdle()
            repo.flushOutbox()
            childScope.advanceUntilIdle()
            assertTrue(
                "Queued Office Mac message must NEVER cross-send to Home PC",
                sentByComputer.none { it.first == "dev_home_pc" },
            )
            assertEquals(1, cache.listOutboxForComputer("dev_office_mac").size)

            // Switch back to Office Mac (now online) -> message delivers cleanly to Office Mac!
            repo.switchComputer("dev_office_mac")
            childScope.advanceUntilIdle()
            assertEquals(
                listOf("dev_office_mac" to "Work note meant for the office Mac"),
                sentByComputer,
            )
            assertTrue(cache.listOutboxForComputer("dev_office_mac").isEmpty())
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `review finding 4 - revoking Office Mac preserves Home PC pairing and switches cleanly`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val credStore = InMemoryCredStore()
        val cache = InMemoryCacheStore()
        val officeMac = CompanionCredentials(
            serverUrl = "https://office-mac.example.ts.net",
            deviceId = "dev_office_mac",
            accessToken = "tyc_" + "a".repeat(24),
            hostName = "Office Mac",
            fingerprint = "fp_mac",
        )
        val homePc = CompanionCredentials(
            serverUrl = "https://home-pc.example.ts.net",
            deviceId = "dev_home_pc",
            accessToken = "tyc_" + "b".repeat(24),
            hostName = "Home PC",
            fingerprint = "fp_pc",
        )
        credStore.savePairedComputer(homePc)
        credStore.savePairedComputer(officeMac)
        var revokeOfficeMac = false
        val api = object : FakeApi() {
            override suspend fun bootstrap(creds: CompanionCredentials): BootstrapResponseDto {
                if (creds.deviceId == "dev_office_mac" && revokeOfficeMac) {
                    throw CompanionUnauthorizedException("Office Mac revoked")
                }
                return super.bootstrap(creds).copy(hostName = creds.hostName)
            }
        }
        val socket = FakeSocket()
        val cacheDir = kotlin.io.path.createTempDirectory("teyrin-f4-").toFile()
        try {
            val repo = CompanionRepository(childScope, credStore, cache, api, socket, cacheDir)
            repo.start()
            childScope.advanceUntilIdle()
            assertEquals("dev_office_mac", credStore.loadCredentials()?.deviceId)

            // Office Mac gets revoked -> ONLY Office Mac is removed; Home PC stays paired & active!
            revokeOfficeMac = true
            socket.emit(WsEnvelopeDto(seq = 1, type = "conversations.changed"))
            childScope.advanceUntilIdle()

            assertEquals(listOf("dev_home_pc"), credStore.loadPairedComputers().map { it.deviceId })
            assertEquals("dev_home_pc", credStore.loadCredentials()?.deviceId)
            assertEquals(ConnectionState.CONNECTED, repo.uiState.value.connectionState)
            assertEquals("Home PC", repo.uiState.value.hostName)
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `connections refresh clears stale sync pending banner and openConnection handles both modern and legacy desktops`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val credStore = InMemoryCredStore()
        val cache = InMemoryCacheStore()
        val mac = CompanionCredentials(
            serverUrl = "https://mac.example.ts.net",
            deviceId = "dev_mac",
            accessToken = "tyc_" + "c".repeat(24),
            hostName = "Hedley Mac",
            fingerprint = "fp_mac",
        )
        credStore.savePairedComputer(mac)
        var failBootstrap = true
        var failOpen = false
        val openedIds = mutableListOf<String>()
        val api = object : FakeApi() {
            override suspend fun bootstrap(creds: CompanionCredentials): BootstrapResponseDto {
                if (failBootstrap) throw IOException("offline")
                return super.bootstrap(creds).copy(hostName = "Hedley Mac")
            }

            override suspend fun listConnections(creds: CompanionCredentials): ConnectionsResponseDto =
                ConnectionsResponseDto(
                    connections = listOf(
                        ConnectionItemDto(
                            id = "microsoft",
                            name = "Microsoft 365",
                            description = "Outlook, OneDrive & SharePoint",
                            category = "mail_calendar",
                            kind = "builtin",
                            logoKey = "microsoft",
                            connected = false,
                        ),
                    ),
                )

            override suspend fun openConnection(
                creds: CompanionCredentials,
                connectionId: String,
            ): ConnectionOpenResponseDto {
                if (failOpen) throw IOException("HTTP 404")
                openedIds.add(connectionId)
                return ConnectionOpenResponseDto(
                    opened = true,
                    connectionId = connectionId,
                    message = "Opened in Settings → Connections on your computer.",
                )
            }
        }
        val socket = FakeSocket(autoConnect = false)
        val cacheDir = kotlin.io.path.createTempDirectory("teyrin-conn-").toFile()
        try {
            val repo = CompanionRepository(childScope, credStore, cache, api, socket, cacheDir)
            repo.start()
            childScope.advanceUntilIdle()
            assertEquals("Sync pending — will retry when connected.", repo.uiState.value.statusMessage)

            // Refreshing connections successfully must clear the stale sync pending banner
            failBootstrap = false
            repo.refreshConnections()
            childScope.advanceUntilIdle()
            assertNull(repo.uiState.value.statusMessage)
            assertEquals(1, repo.uiState.value.connections.size)

            // Also verify WebSocket reconnect clears a stale sync pending banner
            failBootstrap = true
            repo.refresh()
            childScope.advanceUntilIdle()
            assertEquals("Sync pending — will retry when connected.", repo.uiState.value.statusMessage)
            failBootstrap = false
            socket.emitState(ConnectionState.CONNECTED)
            childScope.advanceUntilIdle()
            assertNull(repo.uiState.value.statusMessage)

            // Opening a connection on modern desktop forwards the request
            repo.openConnectionOnComputer("microsoft", "Microsoft 365")
            childScope.advanceUntilIdle()
            assertEquals(listOf("microsoft"), openedIds)
            assertEquals(
                "Opened in Settings → Connections on your computer.",
                repo.uiState.value.statusMessage,
            )

            // Older desktop without /open returns friendly setup instructions instead of raw 404
            failOpen = true
            repo.openConnectionOnComputer("microsoft", "Microsoft 365")
            childScope.advanceUntilIdle()
            assertTrue(
                repo.uiState.value.statusMessage?.contains("Settings → Connections → Microsoft 365") == true,
            )
            assertFalse(repo.uiState.value.statusMessage?.contains("404") == true)
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun `one switch shares the computer's connections and says what to do next`() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val credStore = InMemoryCredStore().apply {
            creds = CompanionCredentials("dev_share", "tok_share", "Study Mac", "https://mac.test")
        }
        val asked = mutableListOf<Pair<Boolean, String?>>()
        var failure: Exception? = null
        val github = ConnectionItemDto("github", "GitHub", connected = true, whenOff = "off", cloudConnectorId = "github")
        val api = object : FakeApi() {
            override suspend fun bootstrap(creds: CompanionCredentials) = super.bootstrap(creds).copy(hostName = "Study Mac")

            override suspend fun listConnections(creds: CompanionCredentials) =
                ConnectionsResponseDto(listOf(github), ConnectionSharingDto("off"))

            override suspend fun shareConnections(
                creds: CompanionCredentials,
                enabled: Boolean,
                connectionId: String?,
            ): ConnectionsResponseDto {
                asked += enabled to connectionId
                failure?.let { throw it }
                return ConnectionsResponseDto(
                    listOf(github.copy(whenOff = if (enabled) "on" else "off")),
                    ConnectionSharingDto(if (enabled || connectionId != null) "on" else "off"),
                )
            }
        }
        val cacheDir = kotlin.io.path.createTempDirectory("teyrin-share-").toFile()
        try {
            val repo = CompanionRepository(childScope, credStore, InMemoryCacheStore(), api, FakeSocket(), cacheDir)
            repo.start()
            childScope.advanceUntilIdle()
            repo.refreshConnections()
            childScope.advanceUntilIdle()
            assertEquals("off", repo.uiState.value.connectionSharing?.state)

            failure = java.net.SocketTimeoutException("timeout")
            repo.shareConnections(true)
            assertEquals("Now click Allow on Study Mac.", repo.uiState.value.statusMessage)
            assertTrue(repo.uiState.value.connectionSharingBusy)
            childScope.advanceUntilIdle()
            assertEquals("Still waiting for a yes on Study Mac. Pull down to check again.", repo.uiState.value.statusMessage)
            assertFalse(repo.uiState.value.connectionSharingBusy)
            assertEquals("off", repo.uiState.value.connectionSharing?.state)

            failure = IOException("unexpected end of stream")
            repo.shareConnections(true)
            childScope.advanceUntilIdle()
            assertEquals("Study Mac can't be reached right now. Try again when it's on.", repo.uiState.value.statusMessage)

            failure = null
            repo.shareConnections(true)
            childScope.advanceUntilIdle()
            assertEquals("on", repo.uiState.value.connectionSharing?.state)
            assertEquals("on", repo.uiState.value.connections.single().whenOff)

            repo.shareConnections(false, "github")
            assertNull(repo.uiState.value.statusMessage)
            childScope.advanceUntilIdle()
            assertEquals("GitHub now needs Study Mac to be on.", repo.uiState.value.statusMessage)
            assertEquals(listOf(true to null, true to null, true to null, false to "github"), asked)
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun retryStoppedReplySendsOnlyOriginalFileAAndKeepsDraftFileB() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val credStore = InMemoryCredStore().apply {
            creds = CompanionCredentials("dev_retry", "tok_retry", "Test Mac", "https://mac.test")
        }
        val cache = InMemoryCacheStore()
        val api = FakeApi()
        val socket = FakeSocket()
        val cacheDir = kotlin.io.path.createTempDirectory("teyrin-retry-a-").toFile()
        try {
            val repo = CompanionRepository(
                scope = childScope,
                credentialStore = credStore,
                cacheStore = cache,
                api = api,
                socket = socket,
                cacheDir = cacheDir,
                attachmentAccessChecker = { true },
            )
            repo.start()
            childScope.advanceUntilIdle()

            val fileA = PendingAttachment("att_a", "quote-a.txt", "text/plain", 7, "cXVvdGVh", sourceUri = "content://docs/a")
            val fileB = PendingAttachment("att_b", "quote-b.txt", "text/plain", 7, "cXVvdGVi", sourceUri = "content://docs/b")
            repo.addPendingAttachment(fileA)
            repo.sendMessage("Summarise quote A")
            childScope.advanceUntilIdle()
            assertEquals(listOf("quote-a.txt"), api.uploadRequests.map { it.fileName })
            assertTrue(repo.uiState.value.pendingAttachments.isEmpty())

            api.detailById["conv_1"] = ConversationDetailDto(
                id = "conv_1",
                title = "Quote A",
                updatedAt = "2026-12-30T08:01:00Z",
                messages = listOf(
                    ChatMessageDto("srv_u1", "user", "Summarise quote A", "2026-12-30T08:00:00Z", attachedNames = listOf("quote-a.txt")),
                    ChatMessageDto("srv_r1", "assistant", "You stopped this answer.", "2026-12-30T08:01:00Z", outcome = "stopped"),
                ),
            )
            repo.openConversation("conv_1")
            childScope.advanceUntilIdle()

            repo.addPendingAttachment(fileB)
            api.uploadRequests.clear()
            api.startRequests.clear()

            repo.retryStoppedReply("srv_r1")
            childScope.advanceUntilIdle()

            assertEquals(listOf("quote-a.txt"), api.uploadRequests.map { it.fileName })
            assertEquals(1, api.startRequests.size)
            assertEquals(listOf("quote-b.txt"), repo.uiState.value.pendingAttachments.map { it.fileName })
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun retryTextOnlyTurnDoesNotStealDraftFileB() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val credStore = InMemoryCredStore().apply {
            creds = CompanionCredentials("dev_retry2", "tok_retry2", "Test Mac", "https://mac.test")
        }
        val api = FakeApi()
        val cacheDir = kotlin.io.path.createTempDirectory("teyrin-retry-text-").toFile()
        try {
            val repo = CompanionRepository(
                scope = childScope,
                credentialStore = credStore,
                cacheStore = InMemoryCacheStore(),
                api = api,
                socket = FakeSocket(),
                cacheDir = cacheDir,
                attachmentAccessChecker = { true },
            )
            repo.start()
            childScope.advanceUntilIdle()

            repo.sendMessage("Plain question")
            childScope.advanceUntilIdle()

            api.detailById["conv_1"] = ConversationDetailDto(
                id = "conv_1",
                title = "Plain",
                updatedAt = "2026-12-30T08:01:00Z",
                messages = listOf(
                    ChatMessageDto("u_plain", "user", "Plain question", "2026-12-30T08:00:00Z"),
                    ChatMessageDto("r_plain", "assistant", "Stopped.", "2026-12-30T08:01:00Z", outcome = "stopped"),
                ),
            )
            repo.openConversation("conv_1")
            childScope.advanceUntilIdle()

            repo.addPendingAttachment(PendingAttachment("att_b", "secret-draft.pdf", "application/pdf", 10, "c2VjcmV0"))
            api.uploadRequests.clear()
            api.startRequests.clear()

            repo.retryStoppedReply("r_plain")
            childScope.advanceUntilIdle()

            assertTrue(api.uploadRequests.isEmpty())
            assertEquals(1, api.startRequests.size)
            assertNull(api.startRequests.first().attachmentIds)
            assertEquals(listOf("secret-draft.pdf"), repo.uiState.value.pendingAttachments.map { it.fileName })
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun retryRevokedFileAPermissionAsksToReselectAndKeepsFileB() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val credStore = InMemoryCredStore().apply {
            creds = CompanionCredentials("dev_retry3", "tok_retry3", "Test Mac", "https://mac.test")
        }
        val api = FakeApi()
        var allowA = true
        val cacheDir = kotlin.io.path.createTempDirectory("teyrin-retry-perm-").toFile()
        try {
            val repo = CompanionRepository(
                scope = childScope,
                credentialStore = credStore,
                cacheStore = InMemoryCacheStore(),
                api = api,
                socket = FakeSocket(),
                cacheDir = cacheDir,
                attachmentAccessChecker = { att -> if (att.fileName == "quote-a.txt") allowA else true },
            )
            repo.start()
            childScope.advanceUntilIdle()

            repo.addPendingAttachment(PendingAttachment("att_a", "quote-a.txt", "text/plain", 7, "cXVvdGVh", sourceUri = "content://docs/a"))
            repo.sendMessage("Check A")
            childScope.advanceUntilIdle()

            api.detailById["conv_1"] = ConversationDetailDto(
                id = "conv_1",
                title = "Check A",
                updatedAt = "2026-12-30T08:01:00Z",
                messages = listOf(
                    ChatMessageDto("srv_u1", "user", "Check A", "2026-12-30T08:00:00Z", attachedNames = listOf("quote-a.txt")),
                    ChatMessageDto("srv_r1", "assistant", "Stopped.", "2026-12-30T08:01:00Z", outcome = "stopped"),
                ),
            )
            repo.openConversation("conv_1")
            childScope.advanceUntilIdle()

            allowA = false
            repo.addPendingAttachment(PendingAttachment("att_b", "quote-b.txt", "text/plain", 7, "cXVvdGVi"))
            api.uploadRequests.clear()
            api.startRequests.clear()

            repo.retryStoppedReply("srv_r1")
            childScope.advanceUntilIdle()

            assertTrue(api.uploadRequests.isEmpty())
            assertTrue(api.startRequests.isEmpty())
            assertEquals(listOf("quote-b.txt"), repo.uiState.value.pendingAttachments.map { it.fileName })
            assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("reselect", ignoreCase = true))
            assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("quote-a.txt"))
        } finally {
            cacheDir.deleteRecursively()
        }
    }

    @Test
    fun retryAfterCompletedSideEffectRefusesReplayAndKeepsFileB() = runTest {
        val childScope = TestScope(StandardTestDispatcher(testScheduler))
        val credStore = InMemoryCredStore().apply {
            creds = CompanionCredentials("dev_retry4", "tok_retry4", "Test Mac", "https://mac.test")
        }
        val api = FakeApi()
        val cacheDir = kotlin.io.path.createTempDirectory("teyrin-retry-fx-").toFile()
        try {
            val repo = CompanionRepository(
                scope = childScope,
                credentialStore = credStore,
                cacheStore = InMemoryCacheStore(),
                api = api,
                socket = FakeSocket(),
                cacheDir = cacheDir,
                attachmentAccessChecker = { true },
            )
            repo.start()
            childScope.advanceUntilIdle()

            api.detailById["conv_1"] = ConversationDetailDto(
                id = "conv_1",
                title = "Send",
                updatedAt = "2026-12-30T08:01:00Z",
                messages = listOf(
                    ChatMessageDto("u_pay", "user", "Send invoice", "2026-12-30T08:00:00Z"),
                    ChatMessageDto(
                        "r_pay",
                        "assistant",
                        "Interrupted after sending.",
                        "2026-12-30T08:01:00Z",
                        outcome = "interrupted",
                        toolSteps = listOf(ToolStepDto("s1", "gmail.send", "Sent email", "done")),
                    ),
                ),
            )
            repo.openConversation("conv_1")
            childScope.advanceUntilIdle()

            repo.addPendingAttachment(PendingAttachment("att_b", "draft.txt", "text/plain", 5, "ZHJhZnQ="))
            api.startRequests.clear()
            repo.retryStoppedReply("r_pay")
            childScope.advanceUntilIdle()

            assertTrue(api.startRequests.isEmpty())
            assertEquals(listOf("draft.txt"), repo.uiState.value.pendingAttachments.map { it.fileName })
            assertTrue(repo.uiState.value.errorMessage.orEmpty().contains("already completed", ignoreCase = true))
        } finally {
            cacheDir.deleteRecursively()
        }
    }
}
