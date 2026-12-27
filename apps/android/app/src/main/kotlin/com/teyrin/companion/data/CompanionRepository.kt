package com.teyrin.companion.data

import com.teyrin.companion.BuildConfig
import com.teyrin.companion.ui.theme.ThemeMode
import java.io.File
import java.time.Instant
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

interface CompanionNotificationCallbacks {
    fun onApprovalsUpdated(pending: List<ApprovalItemDto>) {}
    fun onBriefingCompleted(briefing: BriefingSummaryDto) {}
}

private class UnsupportedCompanionModeException : IllegalStateException(
    "Update Teyrin on your computer before using this chat mode.",
)

private class UnsupportedIncognitoAttachmentsException : IllegalStateException(
    "Update Teyrin on your computer to attach files in Incognito mode.",
)

private val CANONICAL_ENGINE_IDS = setOf(
    "auto",
    "native",
    "opencode",
    "claude-cli",
    "codex-cli",
    "gemini-cli",
    "antigravity-cli",
)

private val VALID_MISSION_CONTROL_STEP_ACTIONS = setOf("pause", "resume", "cancel", "retry")
private const val TOKEN_RENEW_LEAD_SECONDS = 24L * 60L * 60L
private const val SYNC_PENDING_STATUS = "Sync pending — will retry when connected."

class CompanionRepository(
    private val scope: CoroutineScope,
    private val credentialStore: CompanionCredentialStore,
    private val cacheStore: CompanionCacheStore,
    private val api: CompanionApi,
    private val socket: CompanionSocket,
    private val cacheDir: File,
    private val notifications: CompanionNotificationCallbacks? = null,
) {
    private val json = Json { ignoreUnknownKeys = true }
    private val flushMutex = Mutex()
    private val summaryRevision = AtomicLong()
    private val tokenRenewInFlight = AtomicBoolean(false)
    private val demoMessages = mutableMapOf<String, MutableList<ChatMessageDto>>()
    private val finishedRunIds = LinkedHashSet<String>()
    @Volatile
    private var started = false
    private val _uiState = MutableStateFlow(loadInitialState())
    val uiState: StateFlow<CompanionUiState> = _uiState.asStateFlow()

    private fun activeDeviceId(): String? = credentialStore.loadCredentials()?.deviceId

    private fun activeOutbox(): List<OutboxItem> {
        val deviceId = activeDeviceId() ?: return emptyList()
        return outboxForComputer(deviceId)
    }

    private fun loadActiveSnapshot(): CachedSnapshot? {
        val deviceId = activeDeviceId() ?: return cacheStore.loadSnapshot()
        return cacheStore.loadSnapshotForComputer(deviceId)
    }

    private fun saveActiveSnapshot(snapshot: CachedSnapshot) {
        val deviceId = activeDeviceId()
        if (deviceId != null) {
            cacheStore.saveSnapshotForComputer(deviceId, snapshot)
        } else {
            cacheStore.saveSnapshot(snapshot)
        }
    }

    private fun loadActiveConversation(conversationId: String): ConversationDetailDto? {
        val deviceId = activeDeviceId() ?: return cacheStore.loadConversation(conversationId)
        return cacheStore.loadConversationForComputer(deviceId, conversationId)
    }

    private fun saveActiveConversation(detail: ConversationDetailDto) {
        val deviceId = activeDeviceId()
        if (deviceId != null) {
            cacheStore.saveConversationForComputer(deviceId, detail)
        } else {
            cacheStore.saveConversation(detail)
        }
    }

    private fun deleteActiveConversation(conversationId: String) {
        val deviceId = activeDeviceId()
        if (deviceId != null) {
            cacheStore.deleteConversationForComputer(deviceId, conversationId)
        } else {
            cacheStore.deleteConversation(conversationId)
        }
    }

    private fun loadActiveLastSeq(): Long {
        val deviceId = activeDeviceId() ?: return cacheStore.loadLastSeq()
        return cacheStore.loadLastSeqForComputer(deviceId)
    }

    private fun saveActiveLastSeq(seq: Long) {
        val deviceId = activeDeviceId()
        if (deviceId != null) {
            cacheStore.saveLastSeqForComputer(deviceId, seq)
        } else {
            cacheStore.saveLastSeq(seq)
        }
    }

    private fun outboxForComputer(computerId: String): List<OutboxItem> {
        val pairedCount = credentialStore.loadPairedComputers().size
        return cacheStore.listOutbox().filter { item ->
            item.computerId == computerId || (item.computerId == null && pairedCount <= 1)
        }
    }

    private fun loadInitialState(): CompanionUiState {
        val prefs = credentialStore.loadPreferences()
        val creds = credentialStore.loadCredentials()
        val paired = credentialStore.loadPairedComputers()
        return if (creds == null) {
            CompanionUiState(
                connectionState = ConnectionState.UNPAIRED,
                selectedModelValue = prefs.selectedModelValue,
                preferences = prefs,
            )
        } else {
            val snapshotResult = runCatching { cacheStore.loadSnapshotForComputer(creds.deviceId) }
            val outboxResult = runCatching { outboxForComputer(creds.deviceId) }
            val cached = snapshotResult.getOrNull()
            CompanionUiState(
                connectionState = ConnectionState.CONNECTING,
                hostName = cached?.hostName?.ifBlank { creds.hostName } ?: creds.hostName,
                serverUrl = creds.serverUrl,
                activeComputerId = creds.deviceId,
                pairedComputers = paired,
                models = cached?.models.orEmpty(),
                supportsChatModes = cached?.supportsChatModes == true,
                supportsCodeWorkspaces = cached?.supportsCodeWorkspaces == true,
                supportsMissionControl = cached?.supportsMissionControl == true,
                supportsIncognitoAttachments = cached?.supportsIncognitoAttachments == true,
                supportsBuildRelease = cached?.supportsBuildRelease == true,
                supportsBypassPermissions = cached?.supportsBypassPermissions == true,
                bypassPermissionsEnabled = cached?.bypassPermissionsEnabled == true,
                selectedModelValue = prefs.selectedModelValue,
                conversations = cached?.conversations.orEmpty(),
                projects = cached?.projects.orEmpty(),
                activeProjectId = cached?.activeProjectId ?: "workspace_root",
                codeWorkspaces = cached?.codeWorkspaces.orEmpty(),
                activeCodeWorkspaceId = cached?.activeCodeWorkspaceId,
                briefings = cached?.briefings.orEmpty(),
                automations = cached?.automations.orEmpty(),
                lastUpdatedAt = cached?.lastUpdatedAt,
                outbox = outboxResult.getOrNull().orEmpty(),
                errorMessage = if (snapshotResult.isFailure || outboxResult.isFailure) {
                    "The local chat cache or offline queue could not be opened."
                } else null,
                preferences = prefs,
            )
        }
    }

    fun start() {
        if (started) return
        val creds = credentialStore.loadCredentials() ?: return
        started = true
        connectAndSync(creds)
    }

    fun enterDemoMode() {
        val dataset = DemoModeData.createDataset()
        demoMessages.clear()
        dataset.messagesByConversation.forEach { (id, msgs) ->
            demoMessages[id] = msgs.toMutableList()
        }
        val prefs = credentialStore.loadPreferences()
        _uiState.value = CompanionUiState(
            connectionState = ConnectionState.UNPAIRED,
            isDemoMode = true,
            hostName = "Demo computer",
            serverUrl = "",
            models = dataset.models,
            selectedModelValue = prefs.selectedModelValue.ifBlank { "auto" },
            supportsChatModes = true,
            supportsCodeWorkspaces = true,
            supportsMissionControl = true,
            supportsIncognitoAttachments = true,
            supportsBuildRelease = true,
            supportsBypassPermissions = true,
            conversations = dataset.conversations,
            projects = dataset.projects,
            activeProjectId = "workspace_root",
            codeWorkspaces = dataset.codeWorkspaces,
            activeCodeWorkspaceId = dataset.activeCodeWorkspaceId,
            pendingApprovals = dataset.pendingApprovals,
            briefings = dataset.briefings,
            automations = dataset.automations,
            proactiveItems = dataset.proactiveItems,
            proactiveUnreadCount = dataset.proactiveItems.count { it.status == "unread" },
            missionControlCampaigns = dataset.missionControlCampaigns,
            missionControlResourcePressure = dataset.missionControlResourcePressure,
            preferences = prefs,
        )
    }

    fun exitDemoMode() {
        demoMessages.clear()
        val prefs = credentialStore.loadPreferences()
        _uiState.value = CompanionUiState(
            connectionState = ConnectionState.UNPAIRED,
            isDemoMode = false,
            selectedModelValue = prefs.selectedModelValue,
            preferences = prefs,
        )
    }

    fun pairWithUri(rawUri: String, deviceName: String) {
        scope.launch {
            _uiState.update { it.copy(isPairingBusy = true, errorMessage = null, statusMessage = null) }
            try {
                val parsed = PairingUriParser.parse(rawUri)
                completePairing(parsed.serverUrl, parsed.pairingCode, parsed.fingerprint, deviceName)
            } catch (error: Exception) {
                _uiState.update {
                    it.copy(
                        isPairingBusy = false,
                        errorMessage = error.message ?: "Could not parse pairing QR code.",
                    )
                }
            }
        }
    }

    fun pairManual(rawServerUrl: String, pairingCode: String, deviceName: String) {
        scope.launch {
            _uiState.update { it.copy(isPairingBusy = true, errorMessage = null, statusMessage = null) }
            try {
                val normalized = PairingUriParser.normalizeServerUrl(rawServerUrl)
                val code = pairingCode.trim()
                require(code.length >= 12) { "Enter the pairing code shown on your computer." }
                completePairing(normalized, code, "", deviceName)
            } catch (error: Exception) {
                _uiState.update {
                    it.copy(
                        isPairingBusy = false,
                        errorMessage = error.message ?: "Could not pair with Teyrin.",
                    )
                }
            }
        }
    }

    private suspend fun completePairing(
        serverUrl: String,
        pairingCode: String,
        fingerprint: String,
        deviceName: String,
    ) {
        val response = api.pair(
            serverUrl = serverUrl,
            fingerprint = fingerprint,
            request = PairRequestDto(
                pairingCode = pairingCode,
                deviceName = deviceName.ifBlank { "Android Phone" },
                appVersion = BuildConfig.VERSION_NAME,
            ),
        )
        val creds = CompanionCredentials(
            serverUrl = serverUrl,
            accessToken = response.accessToken,
            deviceId = response.deviceId,
            hostName = response.hostName,
            fingerprint = fingerprint,
        )
        credentialStore.savePairedComputer(creds)
        val paired = credentialStore.loadPairedComputers()
        demoMessages.clear()
        started = true
        _uiState.update {
            it.copy(
                isPairingBusy = false,
                isDemoMode = false,
                connectionState = ConnectionState.CONNECTING,
                hostName = creds.hostName,
                serverUrl = creds.serverUrl,
                activeComputerId = creds.deviceId,
                pairedComputers = paired,
                statusMessage = "Paired with ${creds.hostName}.",
                errorMessage = null,
            )
        }
        connectAndSync(creds)
    }

    fun switchComputer(deviceId: String) {
        if (_uiState.value.isDemoMode) return
        val next = credentialStore.setActiveComputer(deviceId) ?: return
        val paired = credentialStore.loadPairedComputers()
        socket.disconnect()
        synchronized(finishedRunIds) { finishedRunIds.clear() }
        notifications?.onApprovalsUpdated(emptyList())
        started = true
        val cached = runCatching { cacheStore.loadSnapshotForComputer(next.deviceId) }.getOrNull()
        val nextOutbox = runCatching { outboxForComputer(next.deviceId) }.getOrDefault(emptyList())
        _uiState.update {
            CompanionUiState(
                connectionState = ConnectionState.CONNECTING,
                hostName = cached?.hostName?.ifBlank { next.hostName } ?: next.hostName,
                serverUrl = next.serverUrl,
                activeComputerId = next.deviceId,
                pairedComputers = paired,
                models = cached?.models.orEmpty(),
                supportsChatModes = cached?.supportsChatModes == true,
                supportsCodeWorkspaces = cached?.supportsCodeWorkspaces == true,
                supportsMissionControl = cached?.supportsMissionControl == true,
                supportsIncognitoAttachments = cached?.supportsIncognitoAttachments == true,
                supportsBuildRelease = cached?.supportsBuildRelease == true,
                supportsBypassPermissions = cached?.supportsBypassPermissions == true,
                bypassPermissionsEnabled = cached?.bypassPermissionsEnabled == true,
                selectedModelValue = it.preferences.selectedModelValue,
                conversations = cached?.conversations.orEmpty(),
                projects = cached?.projects.orEmpty(),
                activeProjectId = cached?.activeProjectId ?: "workspace_root",
                codeWorkspaces = cached?.codeWorkspaces.orEmpty(),
                activeCodeWorkspaceId = cached?.activeCodeWorkspaceId,
                briefings = cached?.briefings.orEmpty(),
                automations = cached?.automations.orEmpty(),
                lastUpdatedAt = cached?.lastUpdatedAt,
                outbox = nextOutbox,
                preferences = it.preferences,
                statusMessage = "Switched to ${next.hostName}.",
            )
        }
        connectAndSync(next)
    }

    fun removeComputer(deviceId: String) {
        if (_uiState.value.isDemoMode) {
            exitDemoMode()
            return
        }
        val wasActive = credentialStore.loadCredentials()?.deviceId == deviceId
        val next = credentialStore.removePairedComputer(deviceId)
        runCatching { cacheStore.clearComputerData(deviceId) }
        val remaining = credentialStore.loadPairedComputers()
        if (next == null || remaining.isEmpty()) {
            unpair()
            return
        }
        if (wasActive) {
            socket.disconnect()
            synchronized(finishedRunIds) { finishedRunIds.clear() }
            notifications?.onApprovalsUpdated(emptyList())
            started = true
            val cached = runCatching { cacheStore.loadSnapshotForComputer(next.deviceId) }.getOrNull()
            val nextOutbox = runCatching { outboxForComputer(next.deviceId) }.getOrDefault(emptyList())
            _uiState.update {
                CompanionUiState(
                    connectionState = ConnectionState.CONNECTING,
                    hostName = cached?.hostName?.ifBlank { next.hostName } ?: next.hostName,
                    serverUrl = next.serverUrl,
                    activeComputerId = next.deviceId,
                    pairedComputers = remaining,
                    models = cached?.models.orEmpty(),
                    conversations = cached?.conversations.orEmpty(),
                    projects = cached?.projects.orEmpty(),
                    activeProjectId = cached?.activeProjectId ?: "workspace_root",
                    codeWorkspaces = cached?.codeWorkspaces.orEmpty(),
                    activeCodeWorkspaceId = cached?.activeCodeWorkspaceId,
                    outbox = nextOutbox,
                    selectedModelValue = it.preferences.selectedModelValue,
                    preferences = it.preferences,
                    statusMessage = "Removed computer. Connected to ${next.hostName}.",
                )
            }
            connectAndSync(next)
        } else {
            _uiState.update {
                it.copy(
                    pairedComputers = remaining,
                    statusMessage = "Computer removed.",
                )
            }
        }
    }

    fun refresh() {
        if (_uiState.value.isDemoMode) {
            _uiState.update { it.copy(statusMessage = "Demo mode · Connect your computer to sync live.") }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        connectAndSync(creds)
    }

    fun refreshModels() {
        if (_uiState.value.isDemoMode) return
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            runCatching { api.listModels(creds) }
                .onSuccess { freshModels ->
                    if (credentialStore.loadCredentials() != creds) return@onSuccess
                    if (freshModels.isNotEmpty()) {
                        _uiState.update { it.copy(models = freshModels) }
                        val cached = loadActiveSnapshot()
                        if (cached != null) {
                            saveActiveSnapshot(cached.copy(models = freshModels))
                        }
                    }
                }
                .onFailure { err ->
                    if (err is CompanionUnauthorizedException) handleRevoked(creds, err.isExpired)
                }
        }
    }

    fun refreshProactiveInbox() {
        if (_uiState.value.isDemoMode) return
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            fetchAndApplyProactiveInbox(creds)
        }
    }

    fun refreshMissionControl() {
        if (_uiState.value.isDemoMode) {
            _uiState.update { it.copy(statusMessage = "Demo mode · Showing sample team runs.") }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            fetchAndApplyMissionControl(creds, showLoading = true)
        }
    }

    private suspend fun fetchAndApplyMissionControl(
        creds: CompanionCredentials,
        showLoading: Boolean = false,
    ) {
        if (showLoading) {
            _uiState.update { it.copy(isMissionControlLoading = true) }
        }
        try {
            val response = api.getMissionControl(creds)
            if (credentialStore.loadCredentials() != creds) return
            val syncedAt = Instant.now().toString()
            _uiState.update {
                it.copy(
                    supportsMissionControl = true,
                    missionControlCampaigns = response.campaigns,
                    missionControlResourcePressure = response.resourcePressure,
                    isMissionControlLoading = false,
                    lastUpdatedAt = syncedAt,
                )
            }
        } catch (err: CompanionUnauthorizedException) {
            handleRevoked(creds, err.isExpired)
        } catch (err: CompanionHttpException) {
            if (credentialStore.loadCredentials() != creds) return
            _uiState.update {
                it.copy(
                    isMissionControlLoading = false,
                    errorMessage = if (showLoading && err.statusCode != 404 && err.statusCode != 503) {
                        err.message ?: "Could not load the team runs (${err.statusCode})."
                    } else {
                        it.errorMessage
                    },
                )
            }
        } catch (err: Exception) {
            if (credentialStore.loadCredentials() != creds) return
            _uiState.update {
                it.copy(
                    isMissionControlLoading = false,
                    errorMessage = if (showLoading) err.message ?: "Could not load the team runs." else it.errorMessage,
                )
            }
        }
    }

    fun performMissionControlStepAction(goalRunId: String, stepId: String, action: String) {
        require(action in VALID_MISSION_CONTROL_STEP_ACTIONS) { "Unsupported step action: $action" }
        if (_uiState.value.isDemoMode) {
            val nextStatus = when (action) {
                "pause" -> "paused"
                "resume", "retry" -> "running"
                "cancel" -> "cancelled"
                else -> "running"
            }
            _uiState.update { state ->
                state.copy(
                    missionControlCampaigns = state.missionControlCampaigns.map { campaign ->
                        if (campaign.goalRunId != goalRunId) campaign
                        else campaign.copy(
                            steps = campaign.steps.map { step ->
                                if (step.stepId != stepId) step
                                else step.copy(
                                    status = nextStatus,
                                    pausedReason = if (action == "pause") "Paused from phone (demo)." else null,
                                )
                            },
                        )
                    },
                    statusMessage = "Worker ${action}d (demo).",
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        val busyKey = "$goalRunId:$stepId"
        scope.launch {
            _uiState.update { it.copy(missionControlBusyStepKey = busyKey, errorMessage = null) }
            try {
                val res = api.performMissionControlStepAction(creds, goalRunId, stepId, action)
                if (credentialStore.loadCredentials() != creds) return@launch
                if (!res.ok && res.campaign == null) {
                    _uiState.update {
                        it.copy(
                            missionControlBusyStepKey = null,
                            errorMessage = "Your Mac did not confirm the $action request. Refresh to check the latest status.",
                        )
                    }
                    return@launch
                }
                val syncedAt = Instant.now().toString()
                if (res.campaign != null) {
                    val returnedStep = res.campaign.steps.find { it.stepId == stepId }
                    val statusMsg = when {
                        !res.ok -> "Your Mac did not confirm the $action request."
                        action == "cancel" && returnedStep != null &&
                            returnedStep.status.lowercase() !in setOf("cancelled", "completed", "failed", "succeeded", "done") ->
                            "Stop requested — waiting for your Mac to finish cancelling."
                        action == "pause" && returnedStep != null &&
                            returnedStep.status.lowercase() != "paused" ->
                            "Pause requested — waiting for your Mac to confirm."
                        else -> "Worker step ${action}d (confirmed by your Mac)."
                    }
                    _uiState.update { state ->
                        val replaced = state.missionControlCampaigns.any { it.goalRunId == res.campaign.goalRunId }
                        val nextList = if (replaced) {
                            state.missionControlCampaigns.map {
                                if (it.goalRunId == res.campaign.goalRunId) res.campaign else it
                            }
                        } else {
                            listOf(res.campaign) + state.missionControlCampaigns
                        }
                        state.copy(
                            missionControlCampaigns = nextList,
                            missionControlBusyStepKey = null,
                            lastUpdatedAt = syncedAt,
                            statusMessage = if (res.ok) statusMsg else state.statusMessage,
                            errorMessage = if (res.ok) null else statusMsg,
                        )
                    }
                } else {
                    _uiState.update {
                        it.copy(
                            missionControlBusyStepKey = null,
                            lastUpdatedAt = syncedAt,
                            statusMessage = if (action == "cancel") {
                                "Stop acknowledged by your Mac — refreshing worker status."
                            } else {
                                "Worker step ${action}d (confirmed by your Mac)."
                            },
                        )
                    }
                    fetchAndApplyMissionControl(creds)
                }
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (err: Exception) {
                if (credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        missionControlBusyStepKey = null,
                        errorMessage = err.message ?: "Could not confirm $action with your Mac. The worker may still be running.",
                    )
                }
            }
        }
    }

    fun loadMissionControlDiff(goalRunId: String) {
        if (_uiState.value.isDemoMode) {
            _uiState.update {
                it.copy(
                    isMissionControlDiffLoading = false,
                    activeMissionControlDiff = DemoModeData.buildDemoDiff(goalRunId),
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            _uiState.update {
                it.copy(
                    isMissionControlDiffLoading = true,
                    activeMissionControlDiff = null,
                    errorMessage = null,
                )
            }
            try {
                val diff = api.getMissionControlDiff(creds, goalRunId)
                if (credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        isMissionControlDiffLoading = false,
                        activeMissionControlDiff = diff,
                    )
                }
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (err: Exception) {
                if (credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        isMissionControlDiffLoading = false,
                        errorMessage = err.message ?: "Could not load Git diff.",
                    )
                }
            }
        }
    }

    fun dismissMissionControlDiff() {
        _uiState.update {
            it.copy(
                activeMissionControlDiff = null,
                isMissionControlDiffLoading = false,
            )
        }
    }

    fun mergeMissionControlGoal(goalRunId: String, expectedCommitSha: String) {
        val cleanSha = expectedCommitSha.trim()
        if (cleanSha.isEmpty()) {
            _uiState.update { it.copy(errorMessage = "A verified commit SHA is required to merge.") }
            return
        }
        if (_uiState.value.isDemoMode) {
            _uiState.update { state ->
                state.copy(
                    missionControlCampaigns = state.missionControlCampaigns.map { campaign ->
                        if (campaign.goalRunId != goalRunId) campaign
                        else campaign.copy(status = "completed")
                    },
                    activeMissionControlDiff = null,
                    statusMessage = "Demo merge approved for ${cleanSha.take(8)}.",
                )
            }
            return
        }
        if (_uiState.value.connectionState == ConnectionState.OFFLINE) {
            _uiState.update {
                it.copy(
                    errorMessage = "Reconnect to your Mac before approving a merge so the commit SHA can be revalidated.",
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            _uiState.update { it.copy(missionControlBusyGoalId = goalRunId, errorMessage = null) }
            try {
                val res = api.mergeMissionControlGoal(creds, goalRunId, cleanSha)
                if (credentialStore.loadCredentials() != creds) return@launch
                if (!res.ok) {
                    _uiState.update {
                        it.copy(
                            missionControlBusyGoalId = null,
                            errorMessage = "Your Mac did not approve this merge. Refresh and inspect the latest diff before retrying.",
                        )
                    }
                    fetchAndApplyMissionControl(creds)
                    return@launch
                }
                val mergedSha = res.mergeCommitSha ?: cleanSha
                val syncedAt = Instant.now().toString()
                _uiState.update { state ->
                    val updatedCampaigns = if (res.campaign != null) {
                        state.missionControlCampaigns.map {
                            if (it.goalRunId == res.campaign.goalRunId) res.campaign else it
                        }
                    } else {
                        state.missionControlCampaigns
                    }
                    state.copy(
                        missionControlCampaigns = updatedCampaigns,
                        missionControlBusyGoalId = null,
                        activeMissionControlDiff = if (state.activeMissionControlDiff?.goalRunId == goalRunId) null else state.activeMissionControlDiff,
                        lastUpdatedAt = syncedAt,
                        statusMessage = "Merged verified commit ${mergedSha.take(8)}.",
                    )
                }
                if (res.campaign == null) fetchAndApplyMissionControl(creds)
                refreshSummaryOnly()
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (err: CompanionHttpException) {
                if (credentialStore.loadCredentials() != creds) return@launch
                val msg = if (err.statusCode == 409) {
                    "The checked work changed on your computer. Look at the new changes before adding it."
                } else {
                    err.message ?: "Could not merge commit (${err.statusCode})."
                }
                _uiState.update {
                    it.copy(
                        missionControlBusyGoalId = null,
                        errorMessage = msg,
                    )
                }
                if (err.statusCode == 409) {
                    fetchAndApplyMissionControl(creds)
                }
            } catch (err: Exception) {
                if (credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        missionControlBusyGoalId = null,
                        errorMessage = err.message ?: "Could not merge verified commit.",
                    )
                }
            }
        }
    }

    fun startRemoteObjective(
        rawPrompt: String,
        projectId: String?,
        codeWorkspaceId: String?,
        chatMode: String = "orchestrate",
        modelValue: String = _uiState.value.selectedModelValue,
        engineId: String? = null,
        budgetUsd: Double? = null,
    ) {
        val prompt = rawPrompt.trim()
        if (prompt.isEmpty()) return
        require(chatMode in setOf("orchestrate", "build", "plan", "ask")) { "Unsupported objective mode: $chatMode" }
        val normalizedEngine = engineId?.trim()?.takeIf { it.isNotEmpty() }
        if (normalizedEngine != null && normalizedEngine !in CANONICAL_ENGINE_IDS) {
            _uiState.update { it.copy(errorMessage = "Unsupported coding engine selected.") }
            return
        }
        if (budgetUsd != null && (!budgetUsd.isFinite() || budgetUsd <= 0.0 || budgetUsd > 500.0)) {
            _uiState.update { it.copy(errorMessage = "Budget cap must be between $0.01 and $500.") }
            return
        }
        setSelectedChatMode(chatMode)
        setSelectedModel(modelValue)
        if (_uiState.value.isDemoMode) {
            val nowIso = Instant.now().toString()
            val demoGoalId = "demo_goal_${UUID.randomUUID()}"
            val demoCampaign = MissionControlCampaignDto(
                goalRunId = demoGoalId,
                projectId = projectId ?: _uiState.value.activeProjectId,
                title = prompt.take(64),
                status = "implementing",
                activeConcurrency = 1,
                maxConcurrency = 2,
                spentUsd = 0.0,
                reservedUsd = budgetUsd?.let { minOf(it, 0.25) } ?: 0.25,
                budgetUsd = budgetUsd ?: 2.0,
                steps = listOf(
                    MissionControlStepDto(
                        stepId = "step_1",
                        title = "Plan and do the job",
                        status = "running",
                        health = "healthy",
                        workerRole = "implementer",
                        engine = normalizedEngine ?: "native",
                        progressNote = "Started from the phone (demo).",
                        startedAt = nowIso,
                    ),
                ),
                updatedAt = nowIso,
            )
            _uiState.update { state ->
                state.copy(
                    missionControlCampaigns = listOf(demoCampaign) + state.missionControlCampaigns,
                    statusMessage = "Job started (demo).",
                )
            }
            return
        }
        val stateSnapshot = _uiState.value
        if (!stateSnapshot.supportsChatModes) {
            _uiState.update { it.copy(errorMessage = "Update Teyrin on your computer before starting jobs from this phone.") }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        val targetProjectId = projectId ?: stateSnapshot.activeProjectId
        val targetWorkspaceId = codeWorkspaceId
        val (routeId, modelId) = parseModelValue(modelValue)

        val item = OutboxItem(
            id = "out_${UUID.randomUUID()}",
            conversationId = null,
            projectId = targetProjectId,
            codeWorkspaceId = targetWorkspaceId,
            prompt = prompt,
            routeId = routeId,
            modelId = modelId,
            chatMode = chatMode,
            budgetUsd = budgetUsd,
            engineId = normalizedEngine,
            createdAt = Instant.now().toString(),
            computerId = creds.deviceId,
        )
        val optimisticMsg = ChatMessageDto(
            id = item.id,
            role = "user",
            content = prompt,
            createdAt = item.createdAt,
            pendingOffline = stateSnapshot.connectionState != ConnectionState.CONNECTED,
        )
        _uiState.update { state ->
            state.copy(
                isIncognito = false,
                incognitoLocalOnly = false,
                ephemeralIncognitoAttachments = emptyList(),
                activeProjectId = targetProjectId,
                activeCodeWorkspaceId = targetWorkspaceId,
                activeConversationId = null,
                activeConversationTitle = prompt.lineSequence().firstOrNull().orEmpty().take(140).ifBlank { "New job" },
                activeMessages = listOf(optimisticMsg),
                activeRunId = null,
                errorMessage = null,
                statusMessage = "Starting the job…",
            )
        }
        scope.launch {
            try {
                if (targetProjectId != stateSnapshot.activeProjectId) {
                    api.selectProject(creds, targetProjectId)
                }
                if (targetWorkspaceId != stateSnapshot.activeCodeWorkspaceId) {
                    api.selectCodeWorkspace(creds, targetWorkspaceId)
                }
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
                return@launch
            } catch (_: Exception) {
                // Proceed to submitNormalMessage which handles offline queueing or mismatch recovery.
            }
            submitNormalMessage(creds, item)
            if (credentialStore.loadCredentials() == creds) {
                fetchAndApplyMissionControl(creds)
            }
        }
    }

    private suspend fun fetchAndApplyProactiveInbox(creds: CompanionCredentials) {
        try {
            val inbox = api.getProactiveInbox(creds)
            if (credentialStore.loadCredentials() != creds) return
            val active = inbox.items.filterNot { it.status == "dismissed" || it.status == "approved" }
            val syncedAt = Instant.now().toString()
            _uiState.update {
                it.copy(
                    proactiveItems = active,
                    proactiveUnreadCount = inbox.unreadCount,
                    lastUpdatedAt = syncedAt,
                )
            }
        } catch (err: CompanionUnauthorizedException) {
            handleRevoked(creds, err.isExpired)
        } catch (err: CompanionHttpException) {
            // Older Desktop builds or disabled proactive heartbeat return 404/503; fail silently.
            if (err.statusCode != 404 && err.statusCode != 503) {
                // Non-fatal background sync error; keep existing items.
            }
        } catch (_: Exception) {
            // Keep cached/current proactive items when offline.
        }
    }

    private suspend fun maybeRenewTokenIfExpiring(
        creds: CompanionCredentials,
        tokenExpiresAt: String?,
    ): CompanionCredentials {
        if (tokenExpiresAt.isNullOrBlank()) return creds
        val expiresAt = runCatching { Instant.parse(tokenExpiresAt) }.getOrNull() ?: return creds
        if (expiresAt.isAfter(Instant.now().plusSeconds(TOKEN_RENEW_LEAD_SECONDS))) return creds
        if (!tokenRenewInFlight.compareAndSet(false, true)) return creds
        return try {
            val renewed = runCatching { api.renewToken(creds) }.getOrNull() ?: return creds
            if (renewed.accessToken.isBlank() || renewed.accessToken == creds.accessToken) return creds
            if (credentialStore.loadCredentials() != creds) return creds
            val updated = creds.copy(accessToken = renewed.accessToken)
            credentialStore.saveCredentials(updated)
            updated
        } finally {
            tokenRenewInFlight.set(false)
        }
    }

    private fun connectSocket(creds: CompanionCredentials, initialNeedsBootstrapSync: Boolean) {
        var needsBootstrapSync = initialNeedsBootstrapSync
        var previousState = _uiState.value.connectionState
        socket.connect(
            credentials = creds,
            lastSeqProvider = { cacheStore.loadLastSeqForComputer(creds.deviceId) },
            onStateChanged = { nextState ->
                if (credentialStore.loadCredentials() != creds) {
                    Unit
                } else if (nextState == ConnectionState.REVOKED) {
                    handleRevoked(creds)
                } else {
                    val transitionedToConnected = nextState == ConnectionState.CONNECTED &&
                        (previousState != ConnectionState.CONNECTED || needsBootstrapSync)
                    previousState = nextState
                    _uiState.update { state ->
                        state.copy(
                            connectionState = nextState,
                            statusMessage = if (nextState == ConnectionState.CONNECTED && state.statusMessage == SYNC_PENDING_STATUS) {
                                null
                            } else {
                                state.statusMessage
                            },
                        )
                    }
                    if (nextState == ConnectionState.CONNECTED) {
                        if (transitionedToConnected) {
                            needsBootstrapSync = false
                            refreshSummaryOnly()
                        }
                        refreshModels()
                        refreshProactiveInbox()
                        if (_uiState.value.supportsMissionControl) refreshMissionControl()
                        scope.launch { flushOutbox() }
                    }
                }
            },
            onEvent = { envelope ->
                if (credentialStore.loadCredentials() == creds) handleWsEvent(envelope)
            },
        )
    }

    private fun connectAndSync(creds: CompanionCredentials) {
        val revision = summaryRevision.incrementAndGet()
        scope.launch {
            _uiState.update { it.copy(isRefreshing = true, errorMessage = null, syncWarning = null) }
            var activeCreds = creds
            var bootstrapSucceeded = false
            try {
                val bootstrap = api.bootstrap(creds)
                if (credentialStore.loadCredentials() != creds) return@launch
                activeCreds = maybeRenewTokenIfExpiring(creds, bootstrap.tokenExpiresAt)
                if (credentialStore.loadCredentials() != activeCreds) return@launch
                bootstrapSucceeded = true
                val freshSummary = summaryRevision.get() == revision
                val syncedAt = Instant.now().toString()
                if (freshSummary) {
                    cacheStore.saveSnapshotForComputer(
                        activeCreds.deviceId,
                        CachedSnapshot(
                            hostName = bootstrap.hostName,
                            supportsChatModes = bootstrap.capabilities.chatModesV1,
                            supportsCodeWorkspaces = bootstrap.capabilities.codeWorkspacesV1,
                            supportsMissionControl = bootstrap.capabilities.missionControlV1,
                            supportsIncognitoAttachments = bootstrap.capabilities.incognitoAttachmentsV1,
                            supportsBuildRelease = bootstrap.capabilities.buildReleaseV1,
                            supportsBypassPermissions = bootstrap.capabilities.bypassPermissionsV1,
                            bypassPermissionsEnabled = bootstrap.bypassPermissions,
                            models = bootstrap.models,
                            conversations = bootstrap.conversations,
                            projects = bootstrap.projects,
                            activeProjectId = bootstrap.activeProjectId,
                            codeWorkspaces = bootstrap.codeWorkspaces,
                            activeCodeWorkspaceId = bootstrap.activeCodeWorkspaceId,
                            briefings = bootstrap.briefings,
                            automations = bootstrap.automations,
                            lastUpdatedAt = syncedAt,
                            computerId = activeCreds.deviceId,
                        ),
                    )
                }
                _uiState.update { state ->
                    val currentActiveId = state.activeConversationId
                    val activeTitle = (if (freshSummary) bootstrap.conversations else state.conversations)
                        .find { it.id == currentActiveId }?.title
                        ?: state.activeConversationTitle
                    state.copy(
                        connectionState = ConnectionState.CONNECTED,
                        hostName = bootstrap.hostName,
                        serverUrl = creds.serverUrl,
                        models = bootstrap.models,
                        supportsChatModes = bootstrap.capabilities.chatModesV1,
                        supportsCodeWorkspaces = bootstrap.capabilities.codeWorkspacesV1,
                        supportsMissionControl = bootstrap.capabilities.missionControlV1,
                        supportsIncognitoAttachments = bootstrap.capabilities.incognitoAttachmentsV1,
                            supportsBuildRelease = bootstrap.capabilities.buildReleaseV1,
                        supportsBypassPermissions = bootstrap.capabilities.bypassPermissionsV1,
                        bypassPermissionsEnabled = if (freshSummary) bootstrap.bypassPermissions else state.bypassPermissionsEnabled,
                        conversations = if (freshSummary) bootstrap.conversations else state.conversations,
                        projects = if (freshSummary) bootstrap.projects else state.projects,
                        activeProjectId = if (freshSummary) bootstrap.activeProjectId else state.activeProjectId,
                        codeWorkspaces = if (freshSummary) bootstrap.codeWorkspaces else state.codeWorkspaces,
                        activeCodeWorkspaceId = if (freshSummary) bootstrap.activeCodeWorkspaceId else state.activeCodeWorkspaceId,
                        pendingApprovals = if (freshSummary) bootstrap.pendingApprovals else state.pendingApprovals,
                        briefings = if (freshSummary) bootstrap.briefings else state.briefings,
                        automations = if (freshSummary) bootstrap.automations else state.automations,
                        activeConversationTitle = activeTitle,
                        isRefreshing = false,
                        syncWarning = null,
                        statusMessage = if (state.statusMessage == SYNC_PENDING_STATUS) null else state.statusMessage,
                        errorMessage = null,
                        lastUpdatedAt = syncedAt,
                    )
                }
                if (freshSummary) notifications?.onApprovalsUpdated(bootstrap.pendingApprovals)
                fetchAndApplyProactiveInbox(activeCreds)
                if (bootstrap.capabilities.missionControlV1) {
                    fetchAndApplyMissionControl(activeCreds)
                }
                if (bootstrap.capabilities.buildReleaseV1) {
                    fetchAndApplyBuildRelease(activeCreds)
                }
                if (_uiState.value.activeConversationId != null) {
                    loadConversation(_uiState.value.activeConversationId!!)
                }
                flushOutbox()
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(activeCreds, err.isExpired)
                return@launch
            } catch (error: Exception) {
                if (credentialStore.loadCredentials() != activeCreds) return@launch
                val warning = formatSyncWarning(error)
                _uiState.update {
                    it.copy(
                        connectionState = ConnectionState.OFFLINE,
                        isRefreshing = false,
                        syncWarning = warning,
                        statusMessage = SYNC_PENDING_STATUS,
                        errorMessage = warning,
                    )
                }
            }

            if (credentialStore.loadCredentials() != activeCreds) return@launch
            connectSocket(activeCreds, initialNeedsBootstrapSync = !bootstrapSucceeded)
        }
    }

    fun openConversation(conversationId: String?) {
        val current = _uiState.value
        if (current.isDemoMode) {
            if (conversationId == null) {
                _uiState.update {
                    it.copy(
                        activeConversationId = null,
                        activeConversationTitle = "New demo chat",
                        activeMessages = emptyList(),
                        activeRunId = null,
                        isIncognito = false,
                        incognitoLocalOnly = false,
                        ephemeralIncognitoAttachments = emptyList(),
                    )
                }
                return
            }
            val summaryTitle = current.conversations.find { it.id == conversationId }?.title ?: "Demo chat"
            val msgs = demoMessages[conversationId]?.toList().orEmpty()
            _uiState.update {
                it.copy(
                    activeConversationId = conversationId,
                    activeConversationTitle = summaryTitle,
                    activeMessages = msgs,
                    activeRunId = null,
                    isIncognito = false,
                    incognitoLocalOnly = false,
                    ephemeralIncognitoAttachments = emptyList(),
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials()
        if (current.isIncognito && current.activeConversationId != null && creds != null) {
            val staleIncogId = current.activeConversationId
            scope.launch { runCatching { api.clearIncognito(creds, staleIncogId) } }
        }
        if (conversationId == null) {
            _uiState.update {
                it.copy(
                    activeConversationId = null,
                    activeConversationTitle = "New chat",
                    activeMessages = emptyList(),
                    activeRunId = null,
                    isIncognito = false,
                    incognitoLocalOnly = false,
                    ephemeralIncognitoAttachments = emptyList(),
                )
            }
            return
        }
        val cached = loadActiveConversation(conversationId)
        val summaryTitle = _uiState.value.conversations.find { it.id == conversationId }?.title
        _uiState.update { state ->
            val cachedMessages = cached?.messages ?: emptyList()
            val cachedIds = cachedMessages.mapTo(mutableSetOf()) { it.id }
            val queuedForThis = state.outbox
                .filter { !it.rejected && it.conversationId == conversationId && it.id !in cachedIds }
                .map { outboxToMessage(it) }
            state.copy(
                activeConversationId = conversationId,
                activeConversationTitle = cached?.title ?: summaryTitle ?: "Chat",
                activeMessages = cachedMessages + queuedForThis,
                activeRunId = cached?.activeRunId,
                isIncognito = false,
                incognitoLocalOnly = false,
                ephemeralIncognitoAttachments = emptyList(),
            )
        }
        loadConversation(conversationId)
    }

    fun startIncognitoChat(localOnly: Boolean = false) {
        val current = _uiState.value
        val creds = credentialStore.loadCredentials()
        if (current.isIncognito && current.activeConversationId != null && creds != null) {
            val staleIncogId = current.activeConversationId
            scope.launch { runCatching { api.clearIncognito(creds, staleIncogId) } }
        }
        _uiState.update {
            it.copy(
                activeConversationId = null,
                activeConversationTitle = "Incognito chat",
                activeMessages = emptyList(),
                activeRunId = null,
                pendingAttachments = emptyList(),
                ephemeralIncognitoAttachments = emptyList(),
                isIncognito = true,
                incognitoLocalOnly = localOnly,
                errorMessage = null,
                statusMessage = null,
            )
        }
    }

    fun setIncognitoLocalOnly(enabled: Boolean) {
        _uiState.update { state ->
            if (!state.isIncognito) state else state.copy(incognitoLocalOnly = enabled)
        }
    }

    fun clearAndExitIncognito() {
        val current = _uiState.value
        val creds = credentialStore.loadCredentials()
        val incogId = if (current.isIncognito) current.activeConversationId else null
        if (incogId != null && creds != null) {
            scope.launch { runCatching { api.clearIncognito(creds, incogId) } }
        }
        _uiState.update {
            it.copy(
                activeConversationId = null,
                activeConversationTitle = "New chat",
                activeMessages = emptyList(),
                activeRunId = null,
                pendingAttachments = emptyList(),
                ephemeralIncognitoAttachments = emptyList(),
                isIncognito = false,
                incognitoLocalOnly = false,
                statusMessage = if (current.isIncognito) "Incognito chat cleared." else it.statusMessage,
            )
        }
    }

    private fun loadConversation(conversationId: String) {
        scope.launch { fetchConversation(conversationId) }
    }

    private suspend fun fetchConversation(conversationId: String) {
        val creds = credentialStore.loadCredentials() ?: return
        try {
            val detail = api.getConversation(creds, conversationId)
            if (credentialStore.loadCredentials() != creds) return
            saveActiveConversation(detail)
            val runId = detail.activeRunId?.takeUnless { synchronized(finishedRunIds) { it in finishedRunIds } }
            _uiState.update { state ->
                if (state.activeConversationId != conversationId) {
                    state
                } else {
                    val known = detail.messages.mapTo(mutableSetOf()) { it.id }
                    val queuedForThis = state.outbox
                        .filter { !it.rejected && it.conversationId == conversationId && it.id !in known }
                        .map { outboxToMessage(it) }
                    state.copy(
                        activeConversationTitle = detail.title,
                        activeMessages = detail.messages + queuedForThis,
                        activeRunId = runId,
                        // The queue decides from the list whether a chat is busy, so keep the two in step.
                        conversations = state.conversations.map {
                            if (it.id == conversationId) it.copy(hasActiveRun = runId != null) else it
                        },
                    )
                }
            }
        } catch (err: CompanionUnauthorizedException) {
            handleRevoked(creds, err.isExpired)
        } catch (cancelled: java.util.concurrent.CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // Keep cached conversation visible offline.
        }
    }

    fun sendMessage(rawPrompt: String) {
        val prompt = rawPrompt.trim()
        val stateSnapshot = _uiState.value
        val attachments = if (stateSnapshot.isIncognito) {
            stateSnapshot.ephemeralIncognitoAttachments
        } else {
            stateSnapshot.pendingAttachments
        }
        if (prompt.isEmpty() && attachments.isEmpty()) return
        val effectivePrompt = prompt.ifEmpty { "Please inspect the attached file(s)." }
        if (stateSnapshot.isDemoMode) {
            sendDemoMessage(stateSnapshot, effectivePrompt, attachments)
            return
        }
        val selectedMode = stateSnapshot.preferences.selectedChatMode
        if (selectedMode != "auto" && !stateSnapshot.supportsChatModes) {
            _uiState.update { it.copy(errorMessage = "Update Teyrin on your computer before using this chat mode.") }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return

        val currentConvId = stateSnapshot.activeConversationId
        val (routeId, modelId) = parseModelValue(stateSnapshot.selectedModelValue)

        if (stateSnapshot.isIncognito) {
            if (stateSnapshot.connectionState != ConnectionState.CONNECTED) {
                _uiState.update {
                    it.copy(errorMessage = "Incognito chats require a live connection to your computer.")
                }
                return
            }
            if (attachments.isNotEmpty() && !stateSnapshot.supportsIncognitoAttachments) {
                _uiState.update {
                    it.copy(errorMessage = "Update Teyrin on your computer to attach files in Incognito mode.")
                }
                return
            }
            val msgId = "incog_${UUID.randomUUID()}"
            val optimisticMsg = ChatMessageDto(
                id = msgId,
                role = "user",
                content = effectivePrompt,
                createdAt = Instant.now().toString(),
                attachedNames = attachments.map { it.fileName },
            )
            // S01: Wipe volatile in-memory incognito attachments immediately on send;
            // NEVER write them to OutboxItem or SQLite!
            _uiState.update { state ->
                state.copy(
                    activeMessages = state.activeMessages + optimisticMsg,
                    ephemeralIncognitoAttachments = emptyList(),
                    errorMessage = null,
                )
            }
            scope.launch {
                try {
                    val restrictedMode = selectedMode.takeUnless { it == "auto" }
                    if (restrictedMode != null || attachments.isNotEmpty()) {
                        verifyIncognitoCapabilities(
                            creds = creds,
                            restrictedMode = restrictedMode,
                            requiresIncognitoAttachments = attachments.isNotEmpty(),
                        )
                    }
                    val ephemeralIds = mutableListOf<String>()
                    for (att in attachments) {
                        if (credentialStore.loadCredentials() != creds) {
                            throw java.util.concurrent.CancellationException("Pairing changed.")
                        }
                        val uploaded = api.uploadEphemeralIncognitoAttachment(
                            creds,
                            EphemeralIncognitoAttachmentRequestDto(
                                fileName = att.fileName,
                                mimeType = att.mimeType,
                                dataBase64 = att.dataBase64,
                                conversationId = currentConvId,
                            ),
                        )
                        ephemeralIds.add(uploaded.ephemeralAttachmentId)
                    }
                    if (credentialStore.loadCredentials() != creds) {
                        throw java.util.concurrent.CancellationException("Pairing changed.")
                    }
                    val started = api.startChat(
                        creds,
                        ChatStartRequestDto(
                            conversationId = currentConvId,
                            prompt = effectivePrompt,
                            routeId = routeId,
                            modelId = modelId,
                            chatMode = restrictedMode,
                            ephemeralAttachmentIds = ephemeralIds.takeIf { it.isNotEmpty() },
                            privacyMode = "incognito",
                            incognitoLocalOnly = stateSnapshot.incognitoLocalOnly,
                        ),
                    )
                    _uiState.update { state ->
                        if (!state.isIncognito) state
                        else state.copy(
                            activeConversationId = started.conversationId,
                            activeRunId = started.runId,
                        )
                    }
                } catch (err: CompanionUnauthorizedException) {
                    handleRevoked(creds, err.isExpired)
                } catch (cancelled: java.util.concurrent.CancellationException) {
                    throw cancelled
                } catch (err: Exception) {
                    if (credentialStore.loadCredentials() != creds) return@launch
                    _uiState.update { state ->
                        state.copy(
                            activeMessages = state.activeMessages.filterNot { it.id == msgId },
                            errorMessage = err.message ?: "Could not send incognito message.",
                        )
                    }
                }
            }
            return
        }

        val item = OutboxItem(
            id = "out_${UUID.randomUUID()}",
            conversationId = currentConvId,
            projectId = stateSnapshot.activeProjectId,
            codeWorkspaceId = effectiveCodeWorkspaceId(stateSnapshot),
            prompt = effectivePrompt,
            routeId = routeId,
            modelId = modelId,
            chatMode = selectedMode.takeUnless { it == "auto" },
            attachments = attachments,
            createdAt = Instant.now().toString(),
            waitForRun = currentConvId != null && stateSnapshot.activeRunId != null,
            computerId = creds.deviceId,
        )

        val optimisticMsg = ChatMessageDto(
            id = item.id,
            role = "user",
            content = effectivePrompt,
            createdAt = item.createdAt,
            attachedNames = attachments.map { it.fileName },
            pendingOffline = stateSnapshot.connectionState != ConnectionState.CONNECTED,
            queuedForRun = item.waitForRun,
        )

        _uiState.update { state ->
            state.copy(
                activeMessages = state.activeMessages + optimisticMsg,
                pendingAttachments = emptyList(),
                errorMessage = null,
            )
        }

        scope.launch { if (item.waitForRun) holdUntilRunFinishes(creds, item) else submitNormalMessage(creds, item) }
    }

    private suspend fun holdUntilRunFinishes(creds: CompanionCredentials, item: OutboxItem) {
        flushMutex.withLock {
            if (credentialStore.loadCredentials() != creds) return
            try {
                cacheStore.enqueueOutbox(item)
            } catch (_: Exception) {
                restoreFailedSubmission(item, "Could not save the message to the local queue.")
                return
            }
            _uiState.update { it.copy(outbox = outboxForComputer(creds.deviceId)) }
        }
        // The run may have finished while the message was being saved.
        if (_uiState.value.connectionState == ConnectionState.CONNECTED && !isConversationRunning(item.conversationId)) {
            flushOutbox()
        }
    }

    private fun isConversationRunning(conversationId: String?): Boolean {
        if (conversationId == null) return false
        val state = _uiState.value
        return state.conversations.find { it.id == conversationId }?.hasActiveRun
            ?: (state.activeConversationId == conversationId && state.activeRunId != null)
    }

    /** Takes queued messages back out of the queue and returns their text to the composer. */
    private suspend fun returnQueuedToDraft(creds: CompanionCredentials, matches: (OutboxItem) -> Boolean) {
        flushMutex.withLock {
            if (credentialStore.loadCredentials() != creds) return
            val items = outboxForComputer(creds.deviceId).filter { it.waitForRun && matches(it) }
            if (items.isEmpty()) return
            items.forEach { cacheStore.removeOutbox(it.id) }
            val ids = items.mapTo(mutableSetOf()) { it.id }
            _uiState.update { state ->
                state.copy(
                    outbox = outboxForComputer(creds.deviceId),
                    activeMessages = state.activeMessages.filterNot { it.id in ids },
                    pendingAttachments = state.pendingAttachments + items.flatMap { it.attachments },
                    restorableDraft = (listOfNotNull(state.restorableDraft) + items.map { it.prompt }).joinToString("\n\n"),
                )
            }
        }
    }

    fun editQueuedMessage(messageId: String) {
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch { returnQueuedToDraft(creds) { it.id == messageId } }
    }

    /** Retries a previously rejected queued draft when the user explicitly taps Retry. */
    fun retryRejectedDraft(itemId: String) {
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            flushMutex.withLock {
                if (credentialStore.loadCredentials() != creds) return@withLock
                val item = outboxForComputer(creds.deviceId).find { it.id == itemId && it.rejected } ?: return@withLock
                cacheStore.enqueueOutbox(item.copy(rejected = false, waitForRun = false, error = null))
                _uiState.update { state ->
                    state.copy(
                        outbox = outboxForComputer(creds.deviceId),
                        errorMessage = null,
                    )
                }
            }
            flushOutbox()
        }
    }

    /** Moves a rejected draft back into the composer without clobbering any existing text or attachments. */
    fun restoreRejectedDraft(itemId: String) {
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            flushMutex.withLock {
                if (credentialStore.loadCredentials() != creds) return@withLock
                val item = outboxForComputer(creds.deviceId).find { it.id == itemId && it.rejected } ?: return@withLock
                cacheStore.removeOutbox(item.id)
                _uiState.update { state ->
                    val mergedDraft = listOfNotNull(
                        state.restorableDraft?.takeIf { it.isNotBlank() },
                        item.prompt.takeIf { it.isNotBlank() },
                    ).joinToString("\n\n").ifBlank { null }
                    state.copy(
                        outbox = outboxForComputer(creds.deviceId),
                        pendingAttachments = state.pendingAttachments + item.attachments,
                        restorableDraft = mergedDraft,
                    )
                }
            }
        }
    }

    /** Permanently removes a rejected draft when the user explicitly dismisses it. */
    fun dismissRejectedDraft(itemId: String) {
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            flushMutex.withLock {
                if (credentialStore.loadCredentials() != creds) return@withLock
                val item = outboxForComputer(creds.deviceId).find { it.id == itemId && it.rejected } ?: return@withLock
                cacheStore.removeOutbox(item.id)
                _uiState.update { it.copy(outbox = outboxForComputer(creds.deviceId)) }
            }
        }
    }

    private suspend fun submitNormalMessage(creds: CompanionCredentials, item: OutboxItem) = flushMutex.withLock {
        if (credentialStore.loadCredentials() != creds) return@withLock
        try {
            cacheStore.enqueueOutbox(item)
        } catch (_: Exception) {
            restoreFailedSubmission(item, "Could not save the message to the local queue.")
            return@withLock
        }
        if (_uiState.value.connectionState != ConnectionState.CONNECTED) {
            showQueuedSubmission(item.id, "Your computer is offline. The message will send itself when it is back.")
            return@withLock
        }
        try {
            val started = dispatchOutboxItem(creds, item)
            if (credentialStore.loadCredentials() != creds) return@withLock
            recordAcceptedSubmission(creds, item, started)
            cacheStore.removeOutbox(item.id)
        } catch (err: CompanionUnauthorizedException) {
            handleRevoked(creds, err.isExpired)
        } catch (err: CompanionHttpException) {
            if (credentialStore.loadCredentials() != creds) return@withLock
            if (err.isConversationBusy()) {
                // Something else (the computer, or another device) started a run in this chat first.
                cacheStore.enqueueOutbox(item.copy(waitForRun = true))
                _uiState.update { state ->
                    state.copy(
                        outbox = outboxForComputer(creds.deviceId),
                        activeMessages = state.activeMessages.map { msg ->
                            if (msg.id == item.id) msg.copy(pendingOffline = false, queuedForRun = true) else msg
                        },
                    )
                }
            } else if (err.isRetryableSubmissionFailure()) {
                cacheStore.updateOutboxError(item.id, err.message)
                showQueuedSubmission(item.id, "Your computer could not take the message yet. It will be sent again.")
            } else if (err.isProjectOrWorkspaceMismatch()) {
                cacheStore.removeOutbox(item.id)
                val detail = err.message?.takeIf { it.isNotBlank() }?.let { " ($it)" }.orEmpty()
                restoreFailedSubmission(
                    item,
                    "The project or folder changed on your computer$detail. Tap Send to try again.",
                )
                refreshSummaryOnly()
            } else {
                cacheStore.removeOutbox(item.id)
                restoreFailedSubmission(item, err.message ?: "Could not send message (${err.statusCode}).")
            }
        } catch (error: UnsupportedCompanionModeException) {
            if (credentialStore.loadCredentials() != creds) return@withLock
            showQueuedSubmission(item.id, null)
            _uiState.update { it.copy(errorMessage = error.message) }
        } catch (cancelled: java.util.concurrent.CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            if (credentialStore.loadCredentials() != creds) return@withLock
            showQueuedSubmission(item.id, "Message queued for retry.")
        }
    }

    private fun restoreFailedSubmission(item: OutboxItem, message: String) {
        _uiState.update { state ->
            val mergedDraft = listOfNotNull(
                state.restorableDraft?.takeIf { it.isNotBlank() },
                item.prompt.takeIf { it.isNotBlank() },
            ).joinToString("\n\n").ifBlank { null }
            state.copy(
                activeMessages = state.activeMessages.filterNot { it.id == item.id },
                pendingAttachments = state.pendingAttachments + item.attachments,
                restorableDraft = mergedDraft,
                errorMessage = message,
            )
        }
    }

    fun consumeRestorableDraft() {
        _uiState.update { it.copy(restorableDraft = null) }
    }

    private fun sendDemoMessage(
        stateSnapshot: CompanionUiState,
        effectivePrompt: String,
        attachments: List<PendingAttachment>,
    ) {
        val nowIso = Instant.now().toString()
        val convId = stateSnapshot.activeConversationId ?: "demo_conv_${UUID.randomUUID()}"
        val isNewConv = stateSnapshot.activeConversationId == null
        val userMsg = ChatMessageDto(
            id = "demo_u_${UUID.randomUUID()}",
            role = "user",
            content = effectivePrompt,
            createdAt = nowIso,
            attachedNames = attachments.map { it.fileName },
        )
        val (replyMsg, previewApproval) = DemoModeData.buildDemoReply(
            prompt = effectivePrompt,
            conversationId = convId,
            messageId = "demo_a_${UUID.randomUUID()}",
            nowIso = nowIso,
        )
        val updatedMessages = if (stateSnapshot.isIncognito) {
            stateSnapshot.activeMessages + userMsg + replyMsg
        } else {
            val list = demoMessages.getOrPut(convId) { stateSnapshot.activeMessages.toMutableList() }
            list.add(userMsg)
            list.add(replyMsg)
            list.toList()
        }
        val convTitle = if (isNewConv) {
            if (stateSnapshot.isIncognito) "Incognito chat" else effectivePrompt.take(44)
        } else {
            stateSnapshot.activeConversationTitle
        }
        _uiState.update { state ->
            val updatedConvs = if (state.isIncognito) {
                state.conversations
            } else {
                val summary = ConversationSummaryDto(
                    id = convId,
                    title = convTitle,
                    updatedAt = nowIso,
                    pinned = state.conversations.find { it.id == convId }?.pinned ?: false,
                    projectId = state.activeProjectId,
                    preview = replyMsg.content.lineSequence().firstOrNull { it.isNotBlank() }?.take(120).orEmpty(),
                    hasActiveRun = false,
                )
                listOf(summary) + state.conversations.filterNot { it.id == convId }
            }
            val nextApprovals = if (previewApproval != null) {
                state.pendingApprovals + previewApproval
            } else {
                state.pendingApprovals
            }
            state.copy(
                activeConversationId = convId,
                activeConversationTitle = convTitle,
                activeMessages = updatedMessages,
                conversations = updatedConvs,
                pendingApprovals = nextApprovals,
                pendingAttachments = emptyList(),
                ephemeralIncognitoAttachments = emptyList(),
                errorMessage = null,
            )
        }
    }

    private fun showQueuedSubmission(itemId: String, status: String?) {
        _uiState.update { state ->
            val updatedMsgs = state.activeMessages.map { msg ->
                if (msg.id == itemId) msg.copy(pendingOffline = true) else msg
            }
            state.copy(
                outbox = activeOutbox(),
                activeMessages = updatedMsgs,
                statusMessage = status,
            )
        }
    }

    /** Acknowledgements may arrive after the owner has opened another chat. */
    private fun recordAcceptedSubmission(creds: CompanionCredentials, item: OutboxItem, started: ChatStartResponseDto) {
        if (credentialStore.loadCredentials() != creds) return
        summaryRevision.incrementAndGet()
        val alreadyFinished = started.runActive == false ||
            synchronized(finishedRunIds) { started.runId in finishedRunIds }
        _uiState.update { state ->
            val existing = state.conversations.find { it.id == started.conversationId }
            val summary = existing ?: ConversationSummaryDto(
                id = started.conversationId,
                title = item.prompt.trim().lineSequence().firstOrNull().orEmpty().take(140).ifBlank { "New chat" },
                updatedAt = item.createdAt,
                projectId = item.projectId,
                codeWorkspaceId = item.codeWorkspaceId,
                preview = item.prompt.trim().take(120),
                hasActiveRun = !alreadyFinished,
            )
            val stillViewingSubmission = !state.isIncognito && state.activeMessages.any { it.id == item.id }
            state.copy(
                conversations = if (existing == null) {
                    listOf(summary) + state.conversations
                } else {
                    state.conversations.map { if (it.id == existing.id) it.copy(hasActiveRun = !alreadyFinished) else it }
                },
                activeConversationId = if (stillViewingSubmission) started.conversationId else state.activeConversationId,
                activeConversationTitle = if (stillViewingSubmission) summary.title else state.activeConversationTitle,
                activeRunId = if (stillViewingSubmission) started.runId.takeUnless { alreadyFinished } else state.activeRunId,
                activeMessages = if (stillViewingSubmission) state.activeMessages.map { msg ->
                    if (msg.id == item.id) msg.copy(pendingOffline = false, queuedForRun = false) else msg
                } else state.activeMessages,
            )
        }
        persistConversationSnapshot()
    }

    private fun persistConversationSnapshot() {
        val cached = loadActiveSnapshot()
        if (cached != null) saveActiveSnapshot(cached.copy(conversations = _uiState.value.conversations))
    }

    private suspend fun dispatchOutboxItem(
        creds: CompanionCredentials,
        item: OutboxItem,
    ): ChatStartResponseDto {
        verifyChatModeCapability(creds, item.chatMode)
        var resolvedConvId = item.uploadConversationId ?: item.conversationId
        val attachmentIds = item.uploadedFileIds.toMutableList()
        for ((index, att) in item.attachments.withIndex()) {
            if (index < attachmentIds.size) continue
            if (credentialStore.loadCredentials() != creds) throw java.util.concurrent.CancellationException("Pairing changed.")
            val uploaded = api.uploadAttachment(
                creds,
                AttachmentUploadRequestDto(
                    fileName = att.fileName,
                    mimeType = att.mimeType,
                    dataBase64 = att.dataBase64,
                    conversationId = resolvedConvId,
                    projectId = item.projectId,
                    clientUploadId = "${item.id}:$index",
                ),
            )
            if (credentialStore.loadCredentials() != creds) throw java.util.concurrent.CancellationException("Pairing changed.")
            attachmentIds.add(uploaded.fileId)
            resolvedConvId = resolvedConvId ?: uploaded.conversationId
            cacheStore.enqueueOutbox(item.copy(
                uploadedFileIds = attachmentIds.toList(),
                uploadConversationId = resolvedConvId,
            ))
        }
        if (resolvedConvId != null && item.conversationId == null) {
            // Bind activeConversationId before startChat so early WS stream events or errors match.
            _uiState.update { state ->
                if (state.activeConversationId == null && !state.isIncognito &&
                    state.activeMessages.any { it.id == item.id }
                ) {
                    state.copy(activeConversationId = resolvedConvId)
                } else {
                    state
                }
            }
        }
        if (credentialStore.loadCredentials() != creds) throw java.util.concurrent.CancellationException("Pairing changed.")
        return api.startChat(
            creds,
            ChatStartRequestDto(
                conversationId = resolvedConvId,
                projectId = item.projectId,
                codeWorkspaceId = item.codeWorkspaceId,
                prompt = item.prompt,
                routeId = item.routeId,
                modelId = item.modelId,
                chatMode = item.chatMode,
                budgetUsd = item.budgetUsd,
                engineId = item.engineId,
                attachmentIds = attachmentIds.takeIf { it.isNotEmpty() },
                clientMessageId = item.id,
            ),
        )
    }

    private suspend fun verifyChatModeCapability(creds: CompanionCredentials, mode: String?) {
        if (mode == null) return
        val caps = api.bootstrap(creds).capabilities
        if (credentialStore.loadCredentials() != creds) throw java.util.concurrent.CancellationException("Pairing changed.")
        _uiState.update {
            it.copy(
                supportsChatModes = caps.chatModesV1,
                supportsIncognitoAttachments = caps.incognitoAttachmentsV1,
                supportsBuildRelease = caps.buildReleaseV1,
                supportsMissionControl = caps.missionControlV1,
            )
        }
        loadActiveSnapshot()?.let {
            saveActiveSnapshot(
                it.copy(
                    supportsChatModes = caps.chatModesV1,
                    supportsIncognitoAttachments = caps.incognitoAttachmentsV1,
                supportsBuildRelease = caps.buildReleaseV1,
                    supportsMissionControl = caps.missionControlV1,
                ),
            )
        }
        if (!caps.chatModesV1) throw UnsupportedCompanionModeException()
    }

    private suspend fun verifyIncognitoCapabilities(
        creds: CompanionCredentials,
        restrictedMode: String?,
        requiresIncognitoAttachments: Boolean,
    ) {
        val caps = api.bootstrap(creds).capabilities
        if (credentialStore.loadCredentials() != creds) throw java.util.concurrent.CancellationException("Pairing changed.")
        _uiState.update {
            it.copy(
                supportsChatModes = caps.chatModesV1,
                supportsIncognitoAttachments = caps.incognitoAttachmentsV1,
                supportsBuildRelease = caps.buildReleaseV1,
                supportsMissionControl = caps.missionControlV1,
            )
        }
        if (restrictedMode != null && !caps.chatModesV1) throw UnsupportedCompanionModeException()
        if (requiresIncognitoAttachments && !caps.incognitoAttachmentsV1) {
            throw UnsupportedIncognitoAttachmentsException()
        }
    }

    /** Only touched while [flushMutex] is held. */
    private val busyRetries = mutableMapOf<String, Int>()

    suspend fun flushOutbox() {
        val creds = credentialStore.loadCredentials() ?: return
        flushMutex.withLock {
            val pending = outboxForComputer(creds.deviceId).filterNot { it.rejected }
            if (pending.isEmpty()) return
            for (item in pending) {
                if (item.computerId != null && item.computerId != creds.deviceId) continue
                if (item.waitForRun && isConversationRunning(item.conversationId)) continue
                try {
                    val started = dispatchOutboxItem(creds, item)
                    if (credentialStore.loadCredentials() != creds) return
                    recordAcceptedSubmission(creds, item, started)
                    cacheStore.removeOutbox(item.id)
                    busyRetries.remove(item.id)
                    _uiState.update { state ->
                        val msgs = state.activeMessages.map { m ->
                            if (m.id == item.id) m.copy(pendingOffline = false, queuedForRun = false) else m
                        }
                        state.copy(
                            outbox = outboxForComputer(creds.deviceId),
                            activeMessages = msgs,
                            statusMessage = if (item.waitForRun) state.statusMessage else "Queued message sent.",
                        )
                    }
                } catch (err: CompanionUnauthorizedException) {
                    handleRevoked(creds, err.isExpired)
                    return
                } catch (err: CompanionHttpException) {
                    if (credentialStore.loadCredentials() != creds) return
                    if (err.isConversationBusy()) {
                        val attempts = (busyRetries[item.id] ?: 0) + 1
                        if (attempts <= MAX_BUSY_RETRIES) {
                            busyRetries[item.id] = attempts
                            cacheStore.enqueueOutbox(item.copy(waitForRun = true))
                            _uiState.update { state ->
                                state.copy(
                                    outbox = outboxForComputer(creds.deviceId),
                                    activeMessages = state.activeMessages.map { m ->
                                        if (m.id == item.id) m.copy(pendingOffline = false, queuedForRun = true) else m
                                    },
                                )
                            }
                            scope.launch {
                                delay(BUSY_RETRY_DELAY_MS)
                                if (!isConversationRunning(item.conversationId)) flushOutbox()
                            }
                            continue
                        }
                    }
                    if (err.statusCode in 400..499 && !err.isRetryableSubmissionFailure()) {
                        busyRetries.remove(item.id)
                        val isMismatch = err.isProjectOrWorkspaceMismatch()
                        val message = if (isMismatch) {
                            "The project or folder changed on your computer. Tap Retry or Edit to send again."
                        } else {
                            err.message ?: "Your computer refused the upload (${err.statusCode})."
                        }
                        // Retain each rejected item individually with its own prompt, attachments
                        // and conversation until the user retries, edits or dismisses it.
                        cacheStore.enqueueOutbox(
                            item.copy(
                                rejected = true,
                                waitForRun = false,
                                error = message,
                            ),
                        )
                        _uiState.update { state ->
                            state.copy(
                                outbox = outboxForComputer(creds.deviceId),
                                activeMessages = state.activeMessages.filterNot { it.id == item.id },
                                errorMessage = message,
                            )
                        }
                        if (isMismatch) refreshSummaryOnly()
                        continue
                    }
                    cacheStore.updateOutboxError(item.id, err.message)
                    _uiState.update { it.copy(outbox = outboxForComputer(creds.deviceId)) }
                    return
                } catch (cancelled: java.util.concurrent.CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    if (credentialStore.loadCredentials() != creds) return
                    cacheStore.updateOutboxError(item.id, error.message)
                    _uiState.update { it.copy(outbox = outboxForComputer(creds.deviceId)) }
                    return
                }
            }
        }
    }

    fun stopActiveRun() {
        val runId = _uiState.value.activeRunId ?: return
        if (_uiState.value.isDemoMode) {
            _uiState.update {
                it.copy(
                    activeRunId = null,
                    stopPendingRunId = null,
                    statusMessage = "Demo run stopped (preview only).",
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        _uiState.update {
            it.copy(
                stopPendingRunId = runId,
                statusMessage = "Stop requested — waiting for your Mac to confirm...",
                errorMessage = null,
            )
        }
        val stoppedConversationId = _uiState.value.activeConversationId
        scope.launch {
            // Stop means stop: anything queued goes back to the composer instead of starting a new run.
            if (stoppedConversationId != null) returnQueuedToDraft(creds) { it.conversationId == stoppedConversationId }
            runCatching { api.cancelChat(creds, runId) }
                .onSuccess {
                    if (credentialStore.loadCredentials() != creds) return@onSuccess
                    _uiState.update { state ->
                        if (state.activeRunId != runId) {
                            state.copy(stopPendingRunId = if (state.stopPendingRunId == runId) null else state.stopPendingRunId)
                        } else {
                            state.copy(
                                statusMessage = "Stop acknowledged by your Mac — waiting for run to finish.",
                                errorMessage = null,
                            )
                        }
                    }
                }
                .onFailure { err ->
                    if (err is CompanionUnauthorizedException) {
                        handleRevoked(creds, err.isExpired)
                    } else if (credentialStore.loadCredentials() == creds) {
                        _uiState.update { state ->
                            state.copy(
                                stopPendingRunId = if (state.stopPendingRunId == runId) null else state.stopPendingRunId,
                                statusMessage = null,
                                errorMessage = err.message ?: "Could not confirm stop with your Mac. The run may still be active until your Mac reconnects.",
                            )
                        }
                    }
                }
        }
    }

    fun decideApproval(approvalId: String, decision: String, payloadDigest: String?) {
        scope.launch {
            decideApprovalNow(approvalId, decision, payloadDigest)
        }
    }

    suspend fun decideApprovalNow(
        approvalId: String,
        decision: String,
        payloadDigest: String?,
    ): Boolean {
        if (approvalId in _uiState.value.submittingApprovalIds) return false
        _uiState.update { state ->
            state.copy(submittingApprovalIds = state.submittingApprovalIds + approvalId)
        }
        try {
            if (_uiState.value.isDemoMode) {
                val target = _uiState.value.pendingApprovals.find { it.approvalId == approvalId }
                val noteText = if (decision == "deny") {
                    "Demo preview: **${target?.title ?: "Action"}** was denied. Draft kept safely in your workspace."
                } else {
                    val modeLabel = if (decision == "allow_session") "approved for this session" else "approved once"
                    "Demo preview: **${target?.title ?: "Action"}** was $modeLabel. Nothing was sent — connect your computer to run real actions."
                }
                val convId = target?.conversationId ?: _uiState.value.activeConversationId
                val noteMsg = ChatMessageDto(
                    id = "demo_appr_res_${UUID.randomUUID()}",
                    role = "assistant",
                    content = noteText,
                    createdAt = Instant.now().toString(),
                    modelLabel = "Demo Preview",
                    costUsd = 0.0,
                )
                if (convId != null) {
                    demoMessages.getOrPut(convId) { mutableListOf() }.add(noteMsg)
                }
                _uiState.update { state ->
                    val updatedMsgs = if (convId != null && state.activeConversationId == convId) {
                        demoMessages[convId]?.toList() ?: (state.activeMessages + noteMsg)
                    } else {
                        state.activeMessages
                    }
                    state.copy(
                        pendingApprovals = state.pendingApprovals.filterNot { it.approvalId == approvalId },
                        activeMessages = updatedMsgs,
                        statusMessage = if (decision == "deny") "Demo action denied." else "Demo action approved (preview only).",
                    )
                }
                return true
            }
            val creds = credentialStore.loadCredentials() ?: return false
            return try {
                api.decideApproval(creds, approvalId, decision, payloadDigest)
                _uiState.update { state ->
                    state.copy(
                        pendingApprovals = state.pendingApprovals.filterNot { it.approvalId == approvalId },
                        statusMessage = if (decision == "deny") "Action denied." else "Action approved.",
                    )
                }
                notifications?.onApprovalsUpdated(_uiState.value.pendingApprovals)
                true
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
                false
            } catch (error: Exception) {
                _uiState.update { it.copy(errorMessage = error.message ?: "Could not submit decision.") }
                false
            }
        } finally {
            _uiState.update { state ->
                state.copy(submittingApprovalIds = state.submittingApprovalIds - approvalId)
            }
        }
    }

    fun selectProject(projectId: String) {
        if (_uiState.value.isDemoMode) {
            val label = if (projectId == "workspace_root") {
                "No project"
            } else {
                _uiState.value.projects.find { it.id == projectId }?.name ?: "Project"
            }
            _uiState.update { state ->
                val matchingWorkspace = state.codeWorkspaces.find { it.id == state.activeCodeWorkspaceId }
                    ?.takeIf { it.projectId == null || it.projectId == projectId }
                    ?.id
                    ?: state.codeWorkspaces.firstOrNull { it.projectId == projectId }?.id
                state.copy(
                    activeProjectId = projectId,
                    activeCodeWorkspaceId = matchingWorkspace,
                    activeConversationId = null,
                    activeMessages = emptyList(),
                    statusMessage = "Switched to $label (demo).",
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            try {
                val res = api.selectProject(creds, projectId)
                if (credentialStore.loadCredentials() != creds) return@launch
                summaryRevision.incrementAndGet()
                _uiState.update { state ->
                    val nextWorkspaces = if (res.codeWorkspaces.isNotEmpty() || state.supportsCodeWorkspaces) {
                        res.codeWorkspaces
                    } else {
                        state.codeWorkspaces
                    }
                    val nextActiveWorkspace = if (res.codeWorkspaces.isNotEmpty() || state.supportsCodeWorkspaces) {
                        res.activeCodeWorkspaceId
                    } else {
                        state.activeCodeWorkspaceId
                    }
                    state.copy(
                        activeProjectId = res.activeProjectId,
                        projects = res.projects,
                        codeWorkspaces = nextWorkspaces,
                        activeCodeWorkspaceId = nextActiveWorkspace,
                        activeConversationId = null,
                        activeMessages = emptyList(),
                        errorMessage = null,
                    )
                }
                val base = loadActiveSnapshot() ?: CachedSnapshot()
                val latest = _uiState.value
                saveActiveSnapshot(
                    base.copy(
                        projects = latest.projects,
                        activeProjectId = latest.activeProjectId,
                        codeWorkspaces = latest.codeWorkspaces,
                        activeCodeWorkspaceId = latest.activeCodeWorkspaceId,
                    ),
                )
                refreshSummaryOnly()
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (error: Exception) {
                _uiState.update { it.copy(errorMessage = error.message ?: "Could not switch project.") }
            }
        }
    }

    fun setBypassPermissions(enabled: Boolean) {
        if (_uiState.value.isDemoMode) {
            _uiState.update {
                it.copy(
                    bypassPermissionsEnabled = enabled,
                    statusMessage = if (enabled) {
                        "Working without asking (demo)."
                    } else {
                        "Teyrin asks first again (demo)."
                    },
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            try {
                val res = api.setBypassPermissions(creds, enabled)
                if (credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        supportsBypassPermissions = true,
                        bypassPermissionsEnabled = res.enabled,
                        statusMessage = if (res.pendingDesktopConfirmation) {
                            "Confirm on your computer to finish."
                        } else if (res.enabled) {
                            "Teyrin now works without asking."
                        } else {
                            "Teyrin asks first again."
                        },
                        errorMessage = null,
                    )
                }
                val base = loadActiveSnapshot() ?: CachedSnapshot()
                saveActiveSnapshot(
                    base.copy(
                        supportsBypassPermissions = true,
                        bypassPermissionsEnabled = res.enabled,
                    ),
                )
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (error: Exception) {
                _uiState.update {
                    it.copy(errorMessage = error.message ?: "That could not be changed.")
                }
            }
        }
    }

    fun selectCodeWorkspace(codeWorkspaceId: String?) {
        if (_uiState.value.isDemoMode) {
            val label = codeWorkspaceId?.let { id ->
                _uiState.value.codeWorkspaces.find { it.id == id }?.name ?: id
            }
            _uiState.update {
                it.copy(
                    activeCodeWorkspaceId = codeWorkspaceId,
                    statusMessage = if (label != null) "Folder: $label (demo)." else "No folder (demo).",
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            try {
                val res = api.selectCodeWorkspace(creds, codeWorkspaceId)
                if (credentialStore.loadCredentials() != creds) return@launch
                summaryRevision.incrementAndGet()
                val selectedName = res.activeCodeWorkspaceId?.let { id ->
                    _uiState.value.codeWorkspaces.find { it.id == id }?.name
                }
                _uiState.update { state ->
                    state.copy(
                        activeCodeWorkspaceId = res.activeCodeWorkspaceId,
                        statusMessage = if (selectedName != null) {
                            "Folder: $selectedName."
                        } else if (res.activeCodeWorkspaceId == null) {
                            "No folder."
                        } else {
                            "Folder changed."
                        },
                        errorMessage = null,
                    )
                }
                val base = loadActiveSnapshot() ?: CachedSnapshot()
                saveActiveSnapshot(base.copy(activeCodeWorkspaceId = res.activeCodeWorkspaceId))
                refreshSummaryOnly()
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (error: Exception) {
                _uiState.update {
                    it.copy(errorMessage = error.message ?: "The folder could not be changed.")
                }
            }
        }
    }

    fun renameConversation(conversationId: String, newTitle: String) {
        if (_uiState.value.isDemoMode) {
            val trimmed = newTitle.trim().ifBlank { return }
            _uiState.update { state ->
                state.copy(
                    conversations = state.conversations.map {
                        if (it.id == conversationId) it.copy(title = trimmed) else it
                    },
                    activeConversationTitle = if (state.activeConversationId == conversationId) {
                        trimmed
                    } else state.activeConversationTitle,
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            runCatching { api.renameConversation(creds, conversationId, newTitle.trim()) }
                .onSuccess { updated ->
                    if (credentialStore.loadCredentials() != creds) return@onSuccess
                    summaryRevision.incrementAndGet()
                    _uiState.update { state ->
                        state.copy(
                            conversations = state.conversations.map {
                                if (it.id == conversationId) it.copy(title = updated.title) else it
                            },
                            activeConversationTitle = if (state.activeConversationId == conversationId) {
                                updated.title
                            } else state.activeConversationTitle,
                        )
                    }
                    loadActiveConversation(conversationId)?.let { cached ->
                        saveActiveConversation(cached.copy(title = updated.title))
                    }
                    persistConversationSnapshot()
                }
                .onFailure { if (it is CompanionUnauthorizedException) handleRevoked(creds, it.isExpired) }
        }
    }

    fun archiveConversation(conversationId: String, archived: Boolean) {
        archiveConversations(listOf(conversationId), archived)
    }

    fun archiveConversations(conversationIds: Collection<String>, archived: Boolean) {
        if (conversationIds.isEmpty()) return
        val idSet = conversationIds.toSet()
        if (_uiState.value.isDemoMode) {
            _uiState.update { state ->
                state.copy(
                    conversations = state.conversations.map {
                        if (it.id in idSet) it.copy(archived = archived, pinned = if (archived) false else it.pinned) else it
                    },
                    statusMessage = if (archived) "Archived ${idSet.size} chat(s) (demo)." else "Restored ${idSet.size} chat(s) (demo).",
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            var failed = false
            for (id in idSet) {
                runCatching { api.archiveConversation(creds, id, archived) }
                    .onFailure { err ->
                        if (err is CompanionUnauthorizedException) {
                            handleRevoked(creds, err.isExpired)
                            return@launch
                        }
                        failed = true
                    }
            }
            if (credentialStore.loadCredentials() != creds) return@launch
            summaryRevision.incrementAndGet()
            _uiState.update { state ->
                state.copy(
                    conversations = state.conversations.map {
                        if (it.id in idSet) it.copy(archived = archived, pinned = if (archived) false else it.pinned) else it
                    },
                    statusMessage = when {
                        failed -> if (archived) "Some chats could not be archived." else "Some chats could not be restored."
                        archived -> if (idSet.size == 1) "Chat archived." else "Archived ${idSet.size} chats."
                        else -> if (idSet.size == 1) "Chat restored." else "Restored ${idSet.size} chats."
                    },
                )
            }
            persistConversationSnapshot()
        }
    }

    fun deleteConversations(conversationIds: Collection<String>) {
        if (conversationIds.isEmpty()) return
        val idSet = conversationIds.toSet()
        if (_uiState.value.isDemoMode) {
            idSet.forEach { demoMessages.remove(it) }
            _uiState.update { state ->
                val remaining = state.conversations.filterNot { it.id in idSet }
                val clearedActive = state.activeConversationId in idSet
                state.copy(
                    conversations = remaining,
                    activeConversationId = if (clearedActive) null else state.activeConversationId,
                    activeMessages = if (clearedActive) emptyList() else state.activeMessages,
                    statusMessage = "Deleted ${idSet.size} chat(s) (demo).",
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            val deleted = mutableSetOf<String>()
            var failed = false
            for (id in idSet) {
                runCatching { api.deleteConversation(creds, id) }
                    .onSuccess { deleted.add(id) }
                    .onFailure { err ->
                        if (err is CompanionUnauthorizedException) {
                            handleRevoked(creds, err.isExpired)
                            return@launch
                        }
                        failed = true
                    }
            }
            if (credentialStore.loadCredentials() != creds) return@launch
            summaryRevision.incrementAndGet()
            deleted.forEach { deleteActiveConversation(it) }
            _uiState.update { state ->
                val remaining = state.conversations.filterNot { it.id in deleted }
                val clearedActive = state.activeConversationId in deleted
                state.copy(
                    conversations = remaining,
                    activeConversationId = if (clearedActive) null else state.activeConversationId,
                    activeMessages = if (clearedActive) emptyList() else state.activeMessages,
                    statusMessage = if (failed) "Some chats could not be deleted." else "Deleted ${deleted.size} chat(s).",
                )
            }
            persistConversationSnapshot()
        }
    }

    fun refreshConnections() {
        if (_uiState.value.isDemoMode) {
            _uiState.update { state ->
                state.copy(
                    isConnectionsLoading = false,
                    connections = listOf(
                        ConnectionItemDto("google", "Google Workspace", "Gmail, Calendar & Drive", "mail_calendar", "builtin", logoKey = "google", connected = true),
                        ConnectionItemDto("microsoft", "Microsoft 365", "Outlook, OneDrive & SharePoint", "mail_calendar", "builtin", logoKey = "microsoft", connected = false, setupNote = "Sign in with a Microsoft work or school account on your computer."),
                        ConnectionItemDto("github", "GitHub", "Repos, Issues, PRs & Code", "developer", "builtin", logoKey = "github", connected = true),
                        ConnectionItemDto("notion", "Notion", "Docs, Wikis & Databases", "knowledge", "builtin", logoKey = "notion", connected = false, setupNote = "Sign in with Notion in the browser and pick the exact pages or databases to share."),
                        ConnectionItemDto("linear", "Linear", "Issues, projects and sprints", "productivity", "mcp_remote_oauth", logoKey = "linear", connected = true, enabled = true, mcpServerId = "demo-linear", canToggle = true, canTest = true, canRemove = true),
                        ConnectionItemDto("stripe", "Stripe", "Payments, subscriptions & invoices", "finance_crm", "mcp_remote_oauth", logoKey = "stripe", connected = false, setupNote = "Sign in to Stripe in your browser on your computer."),
                    ),
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        _uiState.update { it.copy(isConnectionsLoading = true) }
        scope.launch {
            runCatching { api.listConnections(creds) }
                .onSuccess { res ->
                    if (credentialStore.loadCredentials() != creds) return@onSuccess
                    _uiState.update { state ->
                        state.copy(
                            connections = res.connections,
                            isConnectionsLoading = false,
                            statusMessage = if (state.statusMessage == SYNC_PENDING_STATUS) null else state.statusMessage,
                        )
                    }
                }
                .onFailure { err ->
                    if (err is CompanionUnauthorizedException) handleRevoked(creds, err.isExpired)
                    _uiState.update { it.copy(isConnectionsLoading = false, statusMessage = err.message ?: "Could not load connections.") }
                }
        }
    }

    fun openConnectionOnComputer(connectionId: String, connectionName: String) {
        val host = _uiState.value.hostName.ifBlank { "your computer" }
        if (_uiState.value.isDemoMode) {
            _uiState.update {
                it.copy(statusMessage = "Demo mode — pair your computer to manage $connectionName.")
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        _uiState.update { it.copy(busyConnectionId = connectionId) }
        scope.launch {
            runCatching { api.openConnection(creds, connectionId) }
                .onSuccess { res ->
                    if (credentialStore.loadCredentials() != creds) return@onSuccess
                    _uiState.update {
                        it.copy(
                            busyConnectionId = null,
                            statusMessage = res.message?.takeIf { m -> m.isNotBlank() }
                                ?: "Opened $connectionName in Settings → Connections on $host.",
                        )
                    }
                }
                .onFailure { err ->
                    if (err is CompanionUnauthorizedException) {
                        handleRevoked(creds, err.isExpired)
                    }
                    _uiState.update {
                        it.copy(
                            busyConnectionId = null,
                            statusMessage = "Open Teyrin on $host → Settings → Connections → $connectionName to sign in securely.",
                        )
                    }
                }
        }
    }

    fun toggleConnection(connectionId: String, enabled: Boolean) {
        if (_uiState.value.isDemoMode) {
            _uiState.update { state ->
                state.copy(
                    connections = state.connections.map {
                        if (it.id == connectionId) it.copy(enabled = enabled, connected = enabled) else it
                    },
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        _uiState.update { it.copy(busyConnectionId = connectionId) }
        scope.launch {
            runCatching { api.toggleConnection(creds, connectionId, enabled) }
                .onSuccess { res ->
                    if (credentialStore.loadCredentials() != creds) return@onSuccess
                    _uiState.update {
                        it.copy(
                            connections = res.connections,
                            busyConnectionId = null,
                            statusMessage = if (enabled) "Connection enabled." else "Connection paused.",
                        )
                    }
                }
                .onFailure { err ->
                    if (err is CompanionUnauthorizedException) handleRevoked(creds, err.isExpired)
                    _uiState.update { it.copy(busyConnectionId = null, statusMessage = err.message ?: "Could not update connection.") }
                }
        }
    }

    fun testConnection(connectionId: String) {
        val creds = credentialStore.loadCredentials() ?: return
        _uiState.update { it.copy(busyConnectionId = connectionId) }
        scope.launch {
            runCatching { api.testConnection(creds, connectionId) }
                .onSuccess { res ->
                    if (credentialStore.loadCredentials() != creds) return@onSuccess
                    _uiState.update { it.copy(connections = res.connections, busyConnectionId = null, statusMessage = "Connection tested.") }
                }
                .onFailure { err ->
                    if (err is CompanionUnauthorizedException) handleRevoked(creds, err.isExpired)
                    _uiState.update { it.copy(busyConnectionId = null, statusMessage = err.message ?: "Connection test failed.") }
                }
        }
    }

    fun removeConnection(connectionId: String) {
        val creds = credentialStore.loadCredentials() ?: return
        _uiState.update { it.copy(busyConnectionId = connectionId) }
        scope.launch {
            runCatching { api.removeConnection(creds, connectionId) }
                .onSuccess { res ->
                    if (credentialStore.loadCredentials() != creds) return@onSuccess
                    _uiState.update { it.copy(connections = res.connections, busyConnectionId = null, statusMessage = "Connection removed.") }
                }
                .onFailure { err ->
                    if (err is CompanionUnauthorizedException) handleRevoked(creds, err.isExpired)
                    _uiState.update { it.copy(busyConnectionId = null, statusMessage = err.message ?: "Could not remove connection.") }
                }
        }
    }

    fun dismissAllProactiveItems() {
        if (_uiState.value.isDemoMode) {
            _uiState.update { it.copy(proactiveItems = emptyList(), proactiveUnreadCount = 0, statusMessage = "Cleared all items (demo).") }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            runCatching { api.dismissAllProactiveItems(creds) }
                .onSuccess { res ->
                    if (credentialStore.loadCredentials() != creds) return@onSuccess
                    _uiState.update {
                        it.copy(
                            proactiveItems = res.items,
                            proactiveUnreadCount = res.unreadCount,
                            statusMessage = "Cleared all items that needed you.",
                        )
                    }
                }
                .onFailure { err ->
                    if (err is CompanionUnauthorizedException) handleRevoked(creds, err.isExpired)
                    _uiState.update { it.copy(statusMessage = err.message ?: "Could not clear items.") }
                }
        }
    }

    fun pinConversation(conversationId: String, pinned: Boolean) {
        if (_uiState.value.isDemoMode) {
            _uiState.update { state ->
                state.copy(
                    conversations = state.conversations.map {
                        if (it.id == conversationId) it.copy(pinned = pinned) else it
                    },
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            runCatching { api.pinConversation(creds, conversationId, pinned) }
                .onSuccess {
                    if (credentialStore.loadCredentials() != creds) return@onSuccess
                    summaryRevision.incrementAndGet()
                    _uiState.update { state ->
                        state.copy(
                            conversations = state.conversations.map {
                                if (it.id == conversationId) it.copy(pinned = pinned) else it
                            },
                        )
                    }
                    loadActiveConversation(conversationId)?.let { cached ->
                        saveActiveConversation(cached.copy(pinned = pinned))
                    }
                    persistConversationSnapshot()
                }
                .onFailure { if (it is CompanionUnauthorizedException) handleRevoked(creds, it.isExpired) }
        }
    }

    fun deleteConversation(conversationId: String) {
        if (_uiState.value.isDemoMode) {
            demoMessages.remove(conversationId)
            _uiState.update { state ->
                val wasActive = state.activeConversationId == conversationId
                state.copy(
                    conversations = state.conversations.filterNot { it.id == conversationId },
                    pendingApprovals = state.pendingApprovals.filterNot { it.conversationId == conversationId },
                    activeConversationId = if (wasActive) null else state.activeConversationId,
                    activeMessages = if (wasActive) emptyList() else state.activeMessages,
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            runCatching { api.deleteConversation(creds, conversationId) }
                .onSuccess {
                    if (credentialStore.loadCredentials() != creds) return@onSuccess
                    runCatching { deleteActiveConversation(conversationId) }
                    outboxForComputer(creds.deviceId).filter { it.conversationId == conversationId }
                        .forEach { cacheStore.removeOutbox(it.id) }
                    summaryRevision.incrementAndGet()
                    _uiState.update { state ->
                        val wasActive = state.activeConversationId == conversationId
                        state.copy(
                            outbox = outboxForComputer(creds.deviceId),
                            conversations = state.conversations.filterNot { it.id == conversationId },
                            activeConversationId = if (wasActive) null else state.activeConversationId,
                            activeMessages = if (wasActive) emptyList() else state.activeMessages,
                        )
                    }
                    persistConversationSnapshot()
                }
                .onFailure { err ->
                    if (err is CompanionUnauthorizedException) {
                        handleRevoked(creds, err.isExpired)
                    } else if (credentialStore.loadCredentials() == creds) {
                        _uiState.update { it.copy(errorMessage = "Could not delete the chat. Check your computer is online and try again.") }
                    }
                }
        }
    }

    fun runBriefingNow(scheduleId: String) {
        if (_uiState.value.isDemoMode) {
            val existing = _uiState.value.briefings.find { it.scheduleId == scheduleId }
            val updated = BriefingSummaryDto(
                scheduleId = scheduleId,
                scheduleName = existing?.scheduleName ?: "Demo automation",
                runId = "demo_brief_${UUID.randomUUID()}",
                status = "completed",
                completedAt = Instant.now().toString(),
                summary = existing?.summary ?: "A fresh demo result.",
                conversationId = existing?.conversationId,
            )
            _uiState.update { state ->
                state.copy(
                    briefings = listOf(updated) + state.briefings.filterNot { it.scheduleId == scheduleId },
                    statusMessage = "Done (demo).",
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            runCatching { api.runBriefingNow(creds, scheduleId) }
                .onSuccess {
                    _uiState.update { it.copy(statusMessage = "Started on your computer.") }
                }
                .onFailure { err ->
                    if (err is CompanionUnauthorizedException) handleRevoked(creds, err.isExpired)
                    else _uiState.update { it.copy(errorMessage = err.message ?: "It could not be started.") }
                }
        }
    }

    /** Turns an automation made on the computer on or off. The computer's answer is what is shown. */
    fun setAutomationEnabled(scheduleId: String, enabled: Boolean) {
        if (_uiState.value.isDemoMode) {
            _uiState.update { state ->
                state.copy(
                    automations = state.automations.map {
                        if (it.scheduleId == scheduleId) it.copy(enabled = enabled) else it
                    },
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        _uiState.update { it.copy(busyAutomationId = scheduleId) }
        scope.launch {
            runCatching { api.setAutomationEnabled(creds, scheduleId, enabled) }
                .onSuccess { res ->
                    _uiState.update { it.copy(automations = res.automations, busyAutomationId = null, errorMessage = null) }
                }
                .onFailure { err ->
                    _uiState.update { it.copy(busyAutomationId = null) }
                    if (err is CompanionUnauthorizedException) {
                        handleRevoked(creds, err.isExpired)
                    } else {
                        _uiState.update { it.copy(errorMessage = "That could not be changed. Check your computer is online and try again.") }
                    }
                }
        }
    }

    fun approveProactiveItem(itemId: String, runInChat: Boolean = true) {
        if (_uiState.value.isDemoMode) {
            val item = _uiState.value.proactiveItems.find { it.id == itemId }
            val prompt = item?.draftedAction?.prompt.orEmpty()
            _uiState.update { state ->
                val remaining = state.proactiveItems.filterNot { it.id == itemId }
                state.copy(
                    proactiveItems = remaining,
                    proactiveUnreadCount = remaining.count { it.status == "unread" },
                    statusMessage = if (runInChat && prompt.isNotBlank()) "Running demo proactive task..." else "Approved (demo).",
                )
            }
            if (runInChat && prompt.isNotBlank()) {
                openConversation(null)
                sendMessage(prompt)
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            try {
                val res = api.approveProactiveItem(creds, itemId)
                _uiState.update { state ->
                    val remaining = state.proactiveItems.filterNot { it.id == itemId }
                    state.copy(
                        proactiveItems = remaining,
                        proactiveUnreadCount = remaining.count { it.status == "unread" },
                        statusMessage = if (runInChat && res.prompt.isNotBlank()) "Running proactive task..." else "Approved.",
                    )
                }
                if (runInChat && res.prompt.isNotBlank()) {
                    openConversation(null)
                    sendMessage(res.prompt)
                }
                fetchAndApplyProactiveInbox(creds)
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (err: Exception) {
                _uiState.update { it.copy(errorMessage = err.message ?: "Could not approve item.") }
            }
        }
    }

    fun dismissProactiveItem(itemId: String) {
        if (_uiState.value.isDemoMode) {
            _uiState.update { state ->
                val remaining = state.proactiveItems.filterNot { it.id == itemId }
                state.copy(
                    proactiveItems = remaining,
                    proactiveUnreadCount = remaining.count { it.status == "unread" },
                    statusMessage = "Dismissed (demo).",
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            try {
                api.dismissProactiveItem(creds, itemId)
                _uiState.update { state ->
                    val remaining = state.proactiveItems.filterNot { it.id == itemId }
                    state.copy(
                        proactiveItems = remaining,
                        proactiveUnreadCount = remaining.count { it.status == "unread" },
                        statusMessage = "Dismissed.",
                    )
                }
                fetchAndApplyProactiveInbox(creds)
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (err: Exception) {
                _uiState.update { it.copy(errorMessage = err.message ?: "Could not dismiss item.") }
            }
        }
    }

    fun snoozeProactiveItem(itemId: String, minutes: Int = 60) {
        if (_uiState.value.isDemoMode) {
            _uiState.update { state ->
                val remaining = state.proactiveItems.filterNot { it.id == itemId }
                state.copy(
                    proactiveItems = remaining,
                    proactiveUnreadCount = remaining.count { it.status == "unread" },
                    statusMessage = "You will be reminded in ${if (minutes >= 60) "an hour" else "$minutes minutes"} (demo).",
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            try {
                api.snoozeProactiveItem(creds, itemId, minutes)
                _uiState.update { state ->
                    val remaining = state.proactiveItems.filterNot { it.id == itemId }
                    state.copy(
                        proactiveItems = remaining,
                        proactiveUnreadCount = remaining.count { it.status == "unread" },
                        statusMessage = "You will be reminded in ${if (minutes >= 60) "an hour" else "$minutes minutes"}.",
                    )
                }
                fetchAndApplyProactiveInbox(creds)
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (err: Exception) {
                _uiState.update { it.copy(errorMessage = err.message ?: "Could not snooze item.") }
            }
        }
    }

    fun refreshBuildRelease() {
        if (_uiState.value.isDemoMode) {
            _uiState.update {
                it.copy(statusMessage = "Demo mode · Builds and releases need a paired computer.")
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch { fetchAndApplyBuildRelease(creds, showLoading = true) }
    }

    private suspend fun fetchAndApplyBuildRelease(
        creds: CompanionCredentials,
        showLoading: Boolean = false,
    ) {
        if (showLoading) {
            _uiState.update { it.copy(isBuildReleaseLoading = true) }
        }
        try {
            val response = api.getBuildRelease(creds)
            if (credentialStore.loadCredentials() != creds) return
            _uiState.update {
                it.copy(
                    supportsBuildRelease = true,
                    buildRelease = response,
                    isBuildReleaseLoading = false,
                )
            }
        } catch (err: CompanionUnauthorizedException) {
            handleRevoked(creds, err.isExpired)
        } catch (err: CompanionHttpException) {
            if (credentialStore.loadCredentials() != creds) return
            _uiState.update {
                it.copy(
                    isBuildReleaseLoading = false,
                    errorMessage = if (showLoading && err.statusCode != 404 && err.statusCode != 503) {
                        err.message ?: "Could not load builds (${err.statusCode})."
                    } else {
                        it.errorMessage
                    },
                )
            }
        } catch (err: Exception) {
            if (credentialStore.loadCredentials() != creds) return
            _uiState.update {
                it.copy(
                    isBuildReleaseLoading = false,
                    errorMessage = if (showLoading) err.message ?: "Could not load builds." else it.errorMessage,
                )
            }
        }
    }

    fun planBuild(
        workspaceId: String,
        profileId: String,
        platform: String,
        kind: String,
        version: String? = null,
    ) {
        val creds = credentialStore.loadCredentials()
        if (creds == null) {
            _uiState.update { it.copy(errorMessage = "Pair with your computer to plan a build.") }
            return
        }
        scope.launch {
            _uiState.update { it.copy(buildReleaseBusyKey = "plan", errorMessage = null) }
            try {
                val plan = api.planBuild(
                    creds,
                    BuildPlanRequestDto(
                        kind = kind,
                        platform = platform,
                        profileId = profileId,
                        version = version?.takeIf { it.isNotBlank() },
                        workspaceId = workspaceId,
                    ),
                )
                if (credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        buildReleaseBusyKey = null,
                        buildPlan = plan,
                        buildPlanWorkspaceId = workspaceId,
                        buildPlanProfileId = profileId,
                        buildPlanPlatform = platform,
                        buildPlanKind = kind,
                        buildPlanVersion = version?.takeIf { value -> value.isNotBlank() },
                    )
                }
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (err: Exception) {
                if (credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        buildReleaseBusyKey = null,
                        errorMessage = err.message ?: "Could not plan the build.",
                    )
                }
            }
        }
    }

    fun startBuild(destinationId: String? = null, track: String? = null) {
        val state = _uiState.value
        val plan = state.buildPlan ?: return
        if (plan.blockers.isNotEmpty()) {
            _uiState.update { it.copy(errorMessage = plan.blockers.joinToString(" ")) }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        val workspaceId = state.buildPlanWorkspaceId ?: return
        val profileId = state.buildPlanProfileId ?: return
        val platform = state.buildPlanPlatform ?: return
        val kind = state.buildPlanKind ?: return
        scope.launch {
            _uiState.update { it.copy(buildReleaseBusyKey = "build", errorMessage = null) }
            try {
                val response = api.startBuild(
                    creds,
                    BuildStartRequestDto(
                        destinationId = destinationId?.takeIf { it.isNotBlank() },
                        kind = kind,
                        planId = plan.planId,
                        platform = platform,
                        profileId = profileId,
                        track = track?.takeIf { it.isNotBlank() },
                        version = state.buildPlanVersion,
                        workspaceId = workspaceId,
                    ),
                )
                if (credentialStore.loadCredentials() != creds) return@launch
                val operation = response.operation
                _uiState.update {
                    it.copy(
                        buildReleaseBusyKey = null,
                        buildPlan = null,
                        statusMessage = operation?.detail
                            ?: response.run?.statusText
                            ?: "Build finished.",
                    )
                }
                fetchAndApplyBuildRelease(creds)
                if (operation != null) {
                    pollBuildOperation(creds, operation.operationId)
                }
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (err: Exception) {
                if (credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        buildReleaseBusyKey = null,
                        errorMessage = err.message ?: "Could not start the build.",
                    )
                }
            }
        }
    }

    private suspend fun pollBuildOperation(
        creds: CompanionCredentials,
        operationId: String,
    ) {
        repeat(240) {
            delay(1_500)
            if (credentialStore.loadCredentials() != creds) return
            val operation = try {
                api.getBuildOperation(creds, operationId)
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
                return
            } catch (_: Exception) {
                return
            }
            _uiState.update { state ->
                val existing = state.buildRelease ?: BuildReleaseResponseDto()
                val merged = existing.operations.filter {
                    it.operationId != operation.operationId
                } + operation
                state.copy(
                    buildRelease = existing.copy(operations = merged),
                    statusMessage = operation.detail,
                )
            }
            if (operation.status in setOf("cancelled", "failed", "interrupted", "succeeded")) {
                fetchAndApplyBuildRelease(creds)
                return
            }
        }
    }

    fun cancelBuildOperation(operationId: String) {
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            _uiState.update {
                it.copy(buildReleaseBusyKey = "cancel:$operationId", errorMessage = null)
            }
            try {
                val operation = api.cancelBuildOperation(creds, operationId)
                if (credentialStore.loadCredentials() != creds) return@launch
                val truthfulStatus = when {
                    operation.status == "cancelled" ->
                        operation.detail.ifBlank { "Build cancelled (confirmed by your Mac)." }
                    operation.detail.isNotBlank() -> operation.detail
                    else -> "Cancel requested — waiting for your Mac to stop the build."
                }
                _uiState.update { state ->
                    val existing = state.buildRelease ?: BuildReleaseResponseDto()
                    state.copy(
                        buildReleaseBusyKey = null,
                        buildRelease = existing.copy(
                            operations = existing.operations.filter {
                                it.operationId != operation.operationId
                            } + operation,
                        ),
                        lastUpdatedAt = Instant.now().toString(),
                        statusMessage = truthfulStatus,
                    )
                }
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (err: Exception) {
                if (credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        buildReleaseBusyKey = null,
                        errorMessage = err.message ?: "Could not confirm build stop with your Mac. The build may still be running.",
                    )
                }
            }
        }
    }

    fun clearBuildPlan() {
        _uiState.update {
            it.copy(
                buildPlan = null,
                buildPlanWorkspaceId = null,
                buildPlanProfileId = null,
                buildPlanPlatform = null,
                buildPlanKind = null,
                buildPlanVersion = null,
            )
        }
    }

    fun prepareRelease(runId: String, purpose: String) {
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            _uiState.update { it.copy(buildReleaseBusyKey = "approval:$runId", errorMessage = null) }
            try {
                val approval = api.getReleaseApproval(creds, runId, purpose)
                if (credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        buildReleaseBusyKey = null,
                        releaseApproval = approval,
                        releaseApprovalPurpose = purpose,
                    )
                }
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (err: Exception) {
                if (credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        buildReleaseBusyKey = null,
                        errorMessage = err.message ?: "Could not prepare the release approval.",
                    )
                }
            }
        }
    }

    fun performReleaseAction(runId: String, action: String, digest: String? = null) {
        require(action in setOf("approve_upload", "publish", "poll", "cancel", "retry")) {
            "Unsupported release action: $action"
        }
        val creds = credentialStore.loadCredentials() ?: return
        scope.launch {
            _uiState.update {
                it.copy(buildReleaseBusyKey = "$action:$runId", errorMessage = null)
            }
            try {
                val run = api.performReleaseAction(
                    creds,
                    runId,
                    ReleaseActionRequestDto(action = action, digest = digest),
                )
                if (credentialStore.loadCredentials() != creds) return@launch
                _uiState.update { state ->
                    val existing = state.buildRelease ?: BuildReleaseResponseDto()
                    val runs = existing.runs.map { if (it.runId == run.runId) run else it }
                    state.copy(
                        buildReleaseBusyKey = null,
                        releaseApproval = null,
                        releaseApprovalPurpose = null,
                        buildRelease = existing.copy(runs = runs),
                        statusMessage = run.statusText,
                    )
                }
                fetchAndApplyBuildRelease(creds)
            } catch (err: CompanionUnauthorizedException) {
                handleRevoked(creds, err.isExpired)
            } catch (err: Exception) {
                if (credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        buildReleaseBusyKey = null,
                        errorMessage = err.message ?: "Could not update the release.",
                    )
                }
            }
        }
    }

    fun dismissReleaseApproval() {
        _uiState.update {
            it.copy(releaseApproval = null, releaseApprovalPurpose = null)
        }
    }

    suspend fun downloadArtifact(artifact: ArtifactRefDto): Result<File> {
        if (_uiState.value.isDemoMode) {
            return Result.failure(IllegalStateException("Demo preview only — pair your computer to download real files."))
        }
        val creds = credentialStore.loadCredentials()
            ?: return Result.failure(IllegalStateException("This phone is not paired with a computer."))
        val safeTitle = artifact.title.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "teyrin_file" }
        val safeFormat = artifact.format.lowercase().replace(Regex("[^a-z0-9]"), "").take(10).ifBlank { "bin" }
        val dest = File(File(cacheDir, "artifacts"), "${safeTitle.take(100)}-${UUID.randomUUID()}.$safeFormat")
        return runCatching {
            val downloaded = api.downloadArtifact(creds, artifact.artifactId, artifact.versionId, dest)
            if (credentialStore.loadCredentials() != creds) {
                dest.delete()
                error("Device pairing changed while downloading the artifact.")
            }
            downloaded
        }.onFailure { err ->
            if (err is CompanionUnauthorizedException) handleRevoked(creds, err.isExpired)
        }
    }

    suspend fun downloadBuildArtifact(artifact: BuildArtifactDto): Result<File> {
        if (_uiState.value.isDemoMode) {
            return Result.failure(IllegalStateException("Demo preview only — pair your computer to download real builds."))
        }
        val creds = credentialStore.loadCredentials()
            ?: return Result.failure(IllegalStateException("This phone is not paired with a computer."))
        val safeName = artifact.fileName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "teyrin_build.bin" }
        val dest = File(File(cacheDir, "builds"), "${UUID.randomUUID()}-${safeName.take(120)}")
        return runCatching {
            _uiState.update {
                it.copy(buildDownloadProgress = it.buildDownloadProgress + (artifact.artifactId to 0L))
            }
            val downloaded = api.downloadBuildArtifact(
                creds,
                artifact.artifactId,
                artifact.fileName,
                dest,
            ) { bytes ->
                _uiState.update {
                    it.copy(
                        buildDownloadProgress = it.buildDownloadProgress + (artifact.artifactId to bytes),
                    )
                }
            }
            if (credentialStore.loadCredentials() != creds) {
                dest.delete()
                error("Device pairing changed while downloading the build.")
            }
            downloaded
        }.onFailure { err ->
            if (err is CompanionUnauthorizedException) handleRevoked(creds, err.isExpired)
        }.also {
            _uiState.update {
                it.copy(buildDownloadProgress = it.buildDownloadProgress - artifact.artifactId)
            }
        }
    }

    fun addPendingAttachment(attachment: PendingAttachment) {
        _uiState.update { state ->
            if (state.isIncognito) {
                if (!state.isDemoMode && !state.supportsIncognitoAttachments) {
                    state.copy(errorMessage = "Update Teyrin on your computer to attach files in Incognito mode.")
                } else if (attachment.sizeBytes > MAX_INCOGNITO_ATTACHMENT_BYTES) {
                    state.copy(errorMessage = "Incognito attachments must be 8 MB or smaller.")
                } else if (state.ephemeralIncognitoAttachments.size >= 8) {
                    state.copy(errorMessage = "You can attach up to 8 files per message.")
                } else {
                    state.copy(
                        ephemeralIncognitoAttachments = state.ephemeralIncognitoAttachments + attachment,
                        errorMessage = null,
                    )
                }
            } else {
                if (state.pendingAttachments.size >= 8) {
                    state.copy(errorMessage = "You can attach up to 8 files per message.")
                } else {
                    state.copy(pendingAttachments = state.pendingAttachments + attachment)
                }
            }
        }
    }

    fun removePendingAttachment(localId: String) {
        _uiState.update { state ->
            state.copy(
                pendingAttachments = state.pendingAttachments.filterNot { it.localId == localId },
                ephemeralIncognitoAttachments = state.ephemeralIncognitoAttachments.filterNot { it.localId == localId },
            )
        }
    }

    fun setSelectedModel(value: String) {
        val nextPrefs = _uiState.value.preferences.copy(selectedModelValue = value)
        credentialStore.savePreferences(nextPrefs)
        _uiState.update { it.copy(selectedModelValue = value, preferences = nextPrefs) }
    }

    fun setSelectedChatMode(value: String) {
        require(value in setOf("auto", "ask", "plan", "build", "orchestrate"))
        val nextPrefs = _uiState.value.preferences.copy(selectedChatMode = value)
        credentialStore.savePreferences(nextPrefs)
        _uiState.update { it.copy(preferences = nextPrefs) }
    }

    fun setThemeMode(mode: ThemeMode) {
        val nextPrefs = _uiState.value.preferences.copy(themeMode = mode)
        credentialStore.savePreferences(nextPrefs)
        _uiState.update { it.copy(preferences = nextPrefs) }
    }

    fun setBiometricForApprovals(enabled: Boolean) {
        val nextPrefs = _uiState.value.preferences.copy(requireBiometricForApprovals = enabled)
        credentialStore.savePreferences(nextPrefs)
        _uiState.update { it.copy(preferences = nextPrefs) }
        val current = _uiState.value
        if (!current.isDemoMode && current.pendingApprovals.isNotEmpty()) {
            notifications?.onApprovalsUpdated(current.pendingApprovals)
        }
    }

    fun setBackgroundAlerts(enabled: Boolean) {
        val nextPrefs = _uiState.value.preferences.copy(backgroundAlertsEnabled = enabled)
        credentialStore.savePreferences(nextPrefs)
        _uiState.update { it.copy(preferences = nextPrefs) }
    }

    fun clearFeedback() {
        _uiState.update { it.copy(statusMessage = null, errorMessage = null, syncWarning = null) }
    }

    fun unpair() {
        if (_uiState.value.isDemoMode) {
            exitDemoMode()
            return
        }
        started = false
        synchronized(finishedRunIds) { finishedRunIds.clear() }
        socket.disconnect()
        credentialStore.clearCredentials()
        val localDataCleared = clearPairedData()
        notifications?.onApprovalsUpdated(emptyList())
        _uiState.value = CompanionUiState(
            connectionState = ConnectionState.UNPAIRED,
            isDemoMode = false,
            preferences = credentialStore.loadPreferences(),
            errorMessage = if (localDataCleared) null else "Some local companion data could not be removed.",
        )
    }

    private fun handleRevoked(creds: CompanionCredentials, expired: Boolean = false) {
        if (credentialStore.loadCredentials() != creds) return
        socket.disconnect()
        synchronized(finishedRunIds) { finishedRunIds.clear() }
        notifications?.onApprovalsUpdated(emptyList())
        val next = credentialStore.removePairedComputer(creds.deviceId)
        val removedComputerDataCleared = runCatching { cacheStore.clearComputerData(creds.deviceId) }.isSuccess
        val remaining = credentialStore.loadPairedComputers()
        if (next != null && remaining.isNotEmpty()) {
            started = true
            val cached = runCatching { cacheStore.loadSnapshotForComputer(next.deviceId) }.getOrNull()
            val nextOutbox = runCatching { outboxForComputer(next.deviceId) }.getOrDefault(emptyList())
            val reasonText = if (expired) {
                "Your pairing session on ${creds.hostName} expired. Switched to ${next.hostName}."
            } else {
                "Access on ${creds.hostName} was revoked. Switched to ${next.hostName}."
            }
            _uiState.value = CompanionUiState(
                connectionState = ConnectionState.CONNECTING,
                hostName = cached?.hostName?.ifBlank { next.hostName } ?: next.hostName,
                serverUrl = next.serverUrl,
                activeComputerId = next.deviceId,
                pairedComputers = remaining,
                models = cached?.models.orEmpty(),
                supportsChatModes = cached?.supportsChatModes == true,
                supportsCodeWorkspaces = cached?.supportsCodeWorkspaces == true,
                supportsMissionControl = cached?.supportsMissionControl == true,
                supportsIncognitoAttachments = cached?.supportsIncognitoAttachments == true,
                supportsBuildRelease = cached?.supportsBuildRelease == true,
                supportsBypassPermissions = cached?.supportsBypassPermissions == true,
                bypassPermissionsEnabled = cached?.bypassPermissionsEnabled == true,
                conversations = cached?.conversations.orEmpty(),
                projects = cached?.projects.orEmpty(),
                activeProjectId = cached?.activeProjectId ?: "workspace_root",
                codeWorkspaces = cached?.codeWorkspaces.orEmpty(),
                activeCodeWorkspaceId = cached?.activeCodeWorkspaceId,
                briefings = cached?.briefings.orEmpty(),
                automations = cached?.automations.orEmpty(),
                lastUpdatedAt = cached?.lastUpdatedAt,
                outbox = nextOutbox,
                selectedModelValue = credentialStore.loadPreferences().selectedModelValue,
                preferences = credentialStore.loadPreferences(),
                errorMessage = if (removedComputerDataCleared) reasonText else "$reasonText Some cached data could not be removed.",
            )
            connectAndSync(next)
            return
        }
        started = false
        credentialStore.clearCredentials()
        val localDataCleared = clearPairedData()
        _uiState.value = CompanionUiState(
            connectionState = ConnectionState.REVOKED,
            preferences = credentialStore.loadPreferences(),
            errorMessage = when {
                expired && localDataCleared ->
                    "Your pairing session expired. Scan a new QR code on your computer to reconnect."
                expired ->
                    "Your pairing session expired, and some local companion data could not be removed."
                localDataCleared ->
                    "Access was revoked from your computer. Pair again to reconnect."
                else ->
                    "Access was revoked, and some local companion data could not be removed."
            },
        )
    }

    private fun clearPairedData(): Boolean {
        val cacheCleared = runCatching { cacheStore.clearAll() }.isSuccess
        val artifactsCleared = runCatching { File(cacheDir, "artifacts").deleteRecursively() }.getOrDefault(false)
        val buildsCleared = runCatching { File(cacheDir, "builds").deleteRecursively() }.getOrDefault(false)
        return cacheCleared && artifactsCleared && buildsCleared
    }

    private fun handleWsEvent(envelope: WsEnvelopeDto) {
        val isPrivate = envelope.payload["conversationId"]?.jsonPrimitive?.contentOrNull?.startsWith("incog_") == true
        val isControl = envelope.type in setOf(
            "connected",
            "pong",
            "replay.gap",
            "proactive.inbox_changed",
            "mission_control.changed",
        )
        if (envelope.type == "connected" && envelope.seq < loadActiveLastSeq()) {
            // The desktop's in-memory sequence restarted. Reconcile from its snapshot;
            // future events must be allowed to advance the new cursor from zero.
            saveActiveLastSeq(0)
            refreshSummaryOnly()
            _uiState.value.activeConversationId?.let { if (!_uiState.value.isIncognito) loadConversation(it) }
        }
        if (!isPrivate && !isControl && envelope.seq <= loadActiveLastSeq()) return
        if (!isPrivate && !isControl && envelope.seq > loadActiveLastSeq()) {
            saveActiveLastSeq(envelope.seq)
        }
        when (envelope.type) {
            "connected" -> {
                val pending = envelope.payload["pendingApprovals"]?.let { elem ->
                    runCatching {
                        json.decodeFromJsonElement(
                            kotlinx.serialization.builtins.ListSerializer(ApprovalItemDto.serializer()),
                            elem,
                        )
                    }.getOrNull()
                }
                if (pending != null) {
                    _uiState.update { it.copy(pendingApprovals = pending) }
                    notifications?.onApprovalsUpdated(pending)
                }
            }
            "chat.run_started" -> {
                val convId = envelope.payload["conversationId"]?.jsonPrimitive?.contentOrNull ?: return
                val runId = envelope.payload["runId"]?.jsonPrimitive?.contentOrNull ?: return
                summaryRevision.incrementAndGet()
                _uiState.update { state ->
                    val updatedConvs = state.conversations.map {
                        if (it.id == convId) it.copy(hasActiveRun = true) else it
                    }
                    state.copy(
                        conversations = updatedConvs,
                        activeRunId = if (state.activeConversationId == convId) runId else state.activeRunId,
                    )
                }
                if (!isPrivate) refreshSummaryOnly()
            }
            "chat.event" -> applyChatStreamEnvelope(envelope.payload)
            "chat.run_finished" -> {
                summaryRevision.incrementAndGet()
                val convId = envelope.payload["conversationId"]?.jsonPrimitive?.contentOrNull
                val runId = envelope.payload["runId"]?.jsonPrimitive?.contentOrNull
                if (runId != null) synchronized(finishedRunIds) {
                    finishedRunIds.add(runId)
                    if (finishedRunIds.size > 256) finishedRunIds.remove(finishedRunIds.first())
                }
                _uiState.update { state ->
                    val updatedConvs = state.conversations.map {
                        if (it.id == convId) it.copy(hasActiveRun = false) else it
                    }
                    val wasStopPending = runId != null && state.stopPendingRunId == runId
                    state.copy(
                        conversations = updatedConvs,
                        activeRunId = if (state.activeConversationId == convId) null else state.activeRunId,
                        stopPendingRunId = if (wasStopPending || (state.activeConversationId == convId && state.stopPendingRunId == state.activeRunId)) null else state.stopPendingRunId,
                        statusMessage = if (wasStopPending) "Run stopped (confirmed by your Mac)." else state.statusMessage,
                        lastUpdatedAt = envelope.occurredAt.ifBlank { Instant.now().toString() },
                    )
                }
                if (!isPrivate) {
                    val cached = loadActiveSnapshot()
                    if (cached != null) saveActiveSnapshot(cached.copy(conversations = _uiState.value.conversations))
                }
                if (!isPrivate) {
                    val viewing = convId != null && _uiState.value.activeConversationId == convId &&
                        !_uiState.value.isIncognito
                    scope.launch {
                        // Load the finished reply first so it cannot overwrite the message sent next.
                        if (viewing) fetchConversation(convId)
                        if (activeOutbox().any { it.waitForRun }) flushOutbox()
                    }
                    refreshSummaryOnly()
                }
            }
            "approvals.changed" -> {
                val pending = envelope.payload["pending"]?.let { elem ->
                    runCatching {
                        json.decodeFromJsonElement(
                            kotlinx.serialization.builtins.ListSerializer(ApprovalItemDto.serializer()),
                            elem,
                        )
                    }.getOrNull()
                } ?: return
                _uiState.update { it.copy(pendingApprovals = pending) }
                notifications?.onApprovalsUpdated(pending)
            }
            "safety.bypass_permissions_changed" -> {
                val enabled = envelope.payload["enabled"]?.jsonPrimitive?.booleanOrNull ?: return
                _uiState.update {
                    it.copy(
                        supportsBypassPermissions = true,
                        bypassPermissionsEnabled = enabled,
                    )
                }
                loadActiveSnapshot()?.let { cached ->
                    saveActiveSnapshot(
                        cached.copy(
                            supportsBypassPermissions = true,
                            bypassPermissionsEnabled = enabled,
                        ),
                    )
                }
            }
            "briefing.completed" -> {
                val briefing = runCatching {
                    json.decodeFromJsonElement(BriefingSummaryDto.serializer(), envelope.payload)
                }.getOrNull() ?: return
                _uiState.update { state ->
                    state.copy(briefings = listOf(briefing) + state.briefings.filterNot { it.runId == briefing.runId })
                }
                notifications?.onBriefingCompleted(briefing)
            }
            "proactive.inbox_changed" -> refreshProactiveInbox()
            "mission_control.changed" -> refreshMissionControl()
            "conversations.changed", "replay.gap" -> refreshSummaryOnly()
        }
    }

    fun refreshSummaryOnly() {
        if (_uiState.value.isDemoMode) return
        val creds = credentialStore.loadCredentials() ?: return
        val revision = summaryRevision.incrementAndGet()
        scope.launch {
            var activeCreds = creds
            runCatching { api.bootstrap(creds) }.onSuccess { bootstrap ->
                if (credentialStore.loadCredentials() != creds || summaryRevision.get() != revision) return@onSuccess
                val renewedCreds = maybeRenewTokenIfExpiring(creds, bootstrap.tokenExpiresAt)
                if (credentialStore.loadCredentials() != renewedCreds) return@onSuccess
                activeCreds = renewedCreds
                if (renewedCreds != creds) {
                    connectSocket(renewedCreds, initialNeedsBootstrapSync = false)
                }
                val syncedAt = Instant.now().toString()
                _uiState.update { state ->
                    val activeTitle = bootstrap.conversations
                        .find { it.id == state.activeConversationId }?.title
                        ?: state.activeConversationTitle
                    state.copy(
                        hostName = bootstrap.hostName.ifBlank { state.hostName },
                        models = if (bootstrap.models.isNotEmpty()) bootstrap.models else state.models,
                        conversations = bootstrap.conversations,
                        projects = bootstrap.projects,
                        activeProjectId = bootstrap.activeProjectId,
                        codeWorkspaces = bootstrap.codeWorkspaces,
                        activeCodeWorkspaceId = bootstrap.activeCodeWorkspaceId,
                        briefings = bootstrap.briefings,
                        automations = bootstrap.automations,
                        pendingApprovals = bootstrap.pendingApprovals,
                        supportsChatModes = bootstrap.capabilities.chatModesV1,
                        supportsCodeWorkspaces = bootstrap.capabilities.codeWorkspacesV1,
                        supportsMissionControl = bootstrap.capabilities.missionControlV1,
                        supportsIncognitoAttachments = bootstrap.capabilities.incognitoAttachmentsV1,
                            supportsBuildRelease = bootstrap.capabilities.buildReleaseV1,
                        supportsBypassPermissions = bootstrap.capabilities.bypassPermissionsV1,
                        bypassPermissionsEnabled = bootstrap.bypassPermissions,
                        activeConversationTitle = activeTitle,
                        isRefreshing = false,
                        syncWarning = null,
                        errorMessage = if (state.errorMessage == state.syncWarning) null else state.errorMessage,
                        lastUpdatedAt = syncedAt,
                    )
                }
                notifications?.onApprovalsUpdated(bootstrap.pendingApprovals)
                if (summaryRevision.get() == revision) {
                    val base = loadActiveSnapshot() ?: CachedSnapshot()
                    saveActiveSnapshot(
                        base.copy(
                            hostName = bootstrap.hostName.ifBlank { base.hostName },
                            models = if (bootstrap.models.isNotEmpty()) bootstrap.models else base.models,
                            conversations = bootstrap.conversations,
                            projects = bootstrap.projects,
                            activeProjectId = bootstrap.activeProjectId,
                            codeWorkspaces = bootstrap.codeWorkspaces,
                            activeCodeWorkspaceId = bootstrap.activeCodeWorkspaceId,
                            briefings = bootstrap.briefings,
                            automations = bootstrap.automations,
                            supportsChatModes = bootstrap.capabilities.chatModesV1,
                            supportsCodeWorkspaces = bootstrap.capabilities.codeWorkspacesV1,
                            supportsMissionControl = bootstrap.capabilities.missionControlV1,
                            supportsIncognitoAttachments = bootstrap.capabilities.incognitoAttachmentsV1,
                            supportsBuildRelease = bootstrap.capabilities.buildReleaseV1,
                            supportsBypassPermissions = bootstrap.capabilities.bypassPermissionsV1,
                            bypassPermissionsEnabled = bootstrap.bypassPermissions,
                            lastUpdatedAt = syncedAt,
                        ),
                    )
                }
            }.onFailure { error ->
                if (error is CompanionUnauthorizedException) {
                    handleRevoked(creds, error.isExpired)
                } else if (credentialStore.loadCredentials() == creds) {
                    val current = _uiState.value
                    if (current.syncWarning != null || (current.conversations.isEmpty() && current.projects.isEmpty())) {
                        val warning = formatSyncWarning(error)
                        _uiState.update { it.copy(syncWarning = warning, isRefreshing = false) }
                    }
                }
            }
            fetchAndApplyProactiveInbox(activeCreds)
            if (_uiState.value.supportsMissionControl) {
                fetchAndApplyMissionControl(activeCreds)
            }
            // Catches a run that finished while the phone was disconnected.
            if (_uiState.value.connectionState == ConnectionState.CONNECTED &&
                activeOutbox().any { it.waitForRun }
            ) {
                flushOutbox()
            }
        }
    }

    private fun applyChatStreamEnvelope(payload: JsonObject) {
        val convId = payload["conversationId"]?.jsonPrimitive?.contentOrNull ?: return
        val runId = payload["runId"]?.jsonPrimitive?.contentOrNull ?: return
        val streamMsgId = "stream-$runId"

        val errorText = payload["error"]?.jsonPrimitive?.contentOrNull
        if (errorText != null) {
            _uiState.update { state ->
                if (state.activeConversationId != convId) state
                else state.copy(errorMessage = errorText, activeRunId = null)
            }
            return
        }

        val chatEvent = payload["chatEvent"] as? JsonObject ?: return
        val eventType = chatEvent["type"]?.jsonPrimitive?.contentOrNull ?: return

        _uiState.update { state ->
            if (state.activeConversationId != convId) return@update state
            val list = state.activeMessages.toMutableList()
            val runMsgId = "$convId-run-$runId"
            val idx = list.indexOfFirst { it.id == streamMsgId || it.id == runMsgId }
            val existing = if (idx >= 0) {
                list[idx]
            } else {
                ChatMessageDto(
                    id = streamMsgId,
                    role = "assistant",
                    content = "",
                    createdAt = Instant.now().toString(),
                )
            }
            // A new reply belongs above any message still waiting for it to finish.
            val targetIndex = if (idx >= 0) {
                idx
            } else {
                val firstQueued = list.indexOfFirst { it.queuedForRun }
                (if (firstQueued >= 0) firstQueued else list.size).also { list.add(it, existing) }
            }

            val updated = when (eventType) {
                "chat.delta" -> {
                    val delta = chatEvent["content"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    existing.copy(content = existing.content + delta)
                }
                "chat.thinking_delta" -> {
                    val delta = chatEvent["content"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    existing.copy(thinking = (existing.thinking.orEmpty()) + delta)
                }
                "chat.response_reset" -> existing.copy(content = "")
                "chat.tool_progress" -> {
                    val tp = chatEvent["toolProgress"] as? JsonObject
                    val label = tp?.get("label")?.jsonPrimitive?.contentOrNull
                    if (label != null) {
                        val round = tp["round"]?.jsonPrimitive?.intOrNull ?: 0
                        val name = tp["toolName"]?.jsonPrimitive?.contentOrNull ?: label
                        val id = tp["id"]?.jsonPrimitive?.contentOrNull ?: "$round-$name"
                        val status = tp["status"]?.jsonPrimitive?.contentOrNull
                            ?: tp["phase"]?.jsonPrimitive?.contentOrNull
                            ?: "running"
                        val prevStep = existing.toolSteps.firstOrNull { it.id == id }
                        val argsPreview = tp["argsPreview"]?.jsonPrimitive?.contentOrNull
                            ?: prevStep?.argsPreview
                        val durationMs = tp["durationMs"]?.jsonPrimitive?.longOrNull
                            ?: prevStep?.durationMs
                        val step = ToolStepDto(
                            id = id,
                            name = name,
                            label = label,
                            status = status,
                            argsPreview = argsPreview,
                            durationMs = durationMs,
                        )
                        val steps = if (prevStep == null) {
                            existing.toolSteps + step
                        } else {
                            existing.toolSteps.map { if (it.id == id) step else it }
                        }
                        existing.copy(toolSteps = steps)
                    } else existing
                }
                "chat.citation" -> {
                    val inner = (chatEvent["citation"] as? JsonObject)?.get("citation") as? JsonObject
                    val locator = inner?.get("locator")?.jsonPrimitive?.contentOrNull
                    val title = inner?.get("title")?.jsonPrimitive?.contentOrNull
                    if (locator != null && title != null) {
                        val id = inner["sourceId"]?.jsonPrimitive?.contentOrNull ?: "cite-${existing.citations.size + 1}"
                        val next = CitationDto(id = id, title = title, locator = locator)
                        existing.copy(citations = existing.citations.filterNot { it.locator == locator } + next)
                    } else existing
                }
                "chat.routed" -> {
                    val route = chatEvent["route"] as? JsonObject
                    val model = route?.get("displayName")?.jsonPrimitive?.contentOrNull
                        ?: route?.get("model")?.jsonPrimitive?.contentOrNull
                    val reason = route?.get("reason")?.jsonPrimitive?.contentOrNull
                    existing.copy(
                        modelLabel = model ?: existing.modelLabel,
                        routeReason = reason ?: existing.routeReason,
                    )
                }
                "orchestration.updated" -> {
                    val orchObj = chatEvent["orchestration"]
                    val parsed = if (orchObj != null) {
                        runCatching {
                            json.decodeFromJsonElement(OrchestrationSummaryDto.serializer(), orchObj)
                        }.getOrNull()
                    } else null
                    if (parsed != null) existing.copy(orchestration = parsed) else existing
                }
                "chat.completed" -> {
                    val usage = (chatEvent["usage"] as? JsonObject) ?: (payload["usage"] as? JsonObject)
                    val cost = usage?.get("costUsd")?.jsonPrimitive?.doubleOrNull
                    val model = usage?.get("model")?.jsonPrimitive?.contentOrNull
                    val route = chatEvent["route"] as? JsonObject
                    val routeReason = route?.get("reason")?.jsonPrimitive?.contentOrNull
                    val orchParsed = chatEvent["orchestration"]?.let { elem ->
                        runCatching {
                            json.decodeFromJsonElement(OrchestrationSummaryDto.serializer(), elem)
                        }.getOrNull()
                    }
                    val artifacts = parseArtifacts(payload["artifacts"] as? JsonArray)
                    existing.copy(
                        costUsd = cost ?: existing.costUsd,
                        modelLabel = model ?: existing.modelLabel,
                        routeReason = routeReason ?: existing.routeReason,
                        orchestration = orchParsed ?: existing.orchestration,
                        artifacts = if (artifacts.isNotEmpty()) artifacts else existing.artifacts,
                    )
                }
                else -> existing
            }
            list[targetIndex] = updated
            state.copy(
                activeMessages = list,
                activeRunId = if (eventType == "chat.completed") null else runId,
            )
        }
    }

    private fun parseArtifacts(arr: JsonArray?): List<ArtifactRefDto> {
        if (arr == null) return emptyList()
        return arr.mapNotNull { el ->
            val obj = runCatching { el.jsonObject }.getOrNull() ?: return@mapNotNull null
            val artifactId = obj["artifactId"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
            val versionId = obj["versionId"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
            val title = obj["title"]?.jsonPrimitive?.contentOrNull ?: "Document"
            val format = obj["format"]?.jsonPrimitive?.contentOrNull ?: "docx"
            val sizeBytes = obj["sizeBytes"]?.jsonPrimitive?.longOrNull ?: 0L
            ArtifactRefDto(artifactId, versionId, title, format, sizeBytes)
        }
    }

    private fun outboxToMessage(item: OutboxItem): ChatMessageDto =
        ChatMessageDto(
            id = item.id,
            role = "user",
            content = item.prompt,
            createdAt = item.createdAt,
            attachedNames = item.attachments.map { it.fileName },
            pendingOffline = !item.waitForRun,
            queuedForRun = item.waitForRun,
        )

    private fun effectiveCodeWorkspaceId(state: CompanionUiState): String? {
        val selectedId = state.activeCodeWorkspaceId ?: return null
        if (state.codeWorkspaces.isEmpty()) return selectedId
        val ws = state.codeWorkspaces.find { it.id == selectedId } ?: return null
        return if (ws.projectId == null || ws.projectId == state.activeProjectId) ws.id else null
    }

    private fun formatSyncWarning(error: Throwable): String = when (error) {
        is CompanionHttpException ->
            "Could not sync chats & projects (HTTP ${error.statusCode}). Tap Retry or wait for live reconnect."
        else ->
            "Could not reach your computer yet. Showing what was saved and trying again."
    }

    private fun parseModelValue(value: String): Pair<String?, String?> {
        if (value.isBlank() || value == "auto") return "auto" to null
        val idx = value.indexOf('|')
        return if (idx < 0) value to null else value.substring(0, idx) to value.substring(idx + 1).ifBlank { null }
    }
}

private fun CompanionHttpException.isRetryableSubmissionFailure(): Boolean =
    statusCode == 408 || statusCode == 429 || statusCode in 500..599

/** The Mac refuses a second message while a chat is still working on the first. */
private fun CompanionHttpException.isConversationBusy(): Boolean =
    statusCode == 400 && message.orEmpty().contains("already has an active run", ignoreCase = true)

private const val MAX_BUSY_RETRIES = 5
private const val BUSY_RETRY_DELAY_MS = 2_000L

private fun CompanionHttpException.isProjectOrWorkspaceMismatch(): Boolean {
    if (statusCode != 400) return false
    val msg = message.orEmpty().lowercase()
    return msg.contains("project") || msg.contains("workspace") || msg.contains("folder")
}
