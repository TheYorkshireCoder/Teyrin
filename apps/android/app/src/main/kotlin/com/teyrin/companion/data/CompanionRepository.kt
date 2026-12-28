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
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.Call

interface CompanionNotificationCallbacks {
    fun onApprovalsUpdated(pending: List<ApprovalItemDto>) {}
    fun onBriefingCompleted(briefing: BriefingSummaryDto) {}
    fun onCloudReplyReady(conversationId: String) {}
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
private const val LEGACY_STANDALONE_CLOUD_CACHE_ID = "teyrin_standalone_cloud_v1"
private val CITE_MARKER_REGEX = Regex("\\[\\[cite:[^\\]]*\\]\\]")

class CompanionRepository(
    private val scope: CoroutineScope,
    private val credentialStore: CompanionCredentialStore,
    private val cacheStore: CompanionCacheStore,
    private val api: CompanionApi,
    private val socket: CompanionSocket,
    private val cacheDir: File,
    private val notifications: CompanionNotificationCallbacks? = null,
    private val directAi: DirectAiGateway = OkHttpDirectAiClient(OkHttpCompanionApi.defaultOkHttpClient()),
    private val cloudSyncApi: CloudSyncNetworkApi = OkHttpCloudSyncClient(OkHttpCompanionApi.defaultOkHttpClient()),
    private val locationSource: LocationContextSource? = null,
) {
    private val json = Json { ignoreUnknownKeys = true }
    private val flushMutex = Mutex()
    private val cloudStateLock = Any()
    private val cloudAccountGeneration = AtomicLong(0L)
    private val keySyncConsentGeneration = AtomicLong(0L)
    private val pairingGeneration = AtomicLong(0L)
    private val summaryRevision = AtomicLong()
    private val tokenRenewInFlight = AtomicBoolean(false)
    private val demoMessages = mutableMapOf<String, MutableList<ChatMessageDto>>()
    private val finishedRunIds = LinkedHashSet<String>()
    @Volatile
    private var activeDirectCall: Call? = null
    @Volatile
    private var activeDirectRunId: String? = null
    @Volatile
    private var activeDirectJob: kotlinx.coroutines.Job? = null
    @Volatile
    private var activeCloudSyncJob: kotlinx.coroutines.Job? = null
    @Volatile
    private var activeCloudSyncToken: String? = null
    /// Independently confirmed paired-computer history (never polluted by Cloud Sync).
    private var computerConversations: List<ConversationSummaryDto> = emptyList()
    private var computerProjects: List<ProjectSummaryDto> = emptyList()
    /// Cloud-origin history strictly scoped to the active cloud identity / vault.
    private var cloudConversations: List<ConversationSummaryDto> = emptyList()
    private var cloudProjects: List<ProjectSummaryDto> = emptyList()
    @Volatile
    private var started = false

    private fun stampedOrigins(
        messages: List<ChatMessageDto>,
        origin: TranscriptOrigin,
    ): Map<String, TranscriptOrigin> =
        if (origin == TranscriptOrigin.Empty || messages.isEmpty()) {
            emptyMap()
        } else {
            messages.associate { it.id to origin }
        }

    private fun pruneOrigins(
        messages: List<ChatMessageDto>,
        origins: Map<String, TranscriptOrigin>,
    ): Map<String, TranscriptOrigin> {
        if (messages.isEmpty() || origins.isEmpty()) return emptyMap()
        val liveIds = messages.mapTo(mutableSetOf()) { it.id }
        return origins.filterKeys { it in liveIds }
    }

    private fun transcriptOriginSummary(
        messages: List<ChatMessageDto>,
        origins: Map<String, TranscriptOrigin>,
    ): TranscriptOrigin {
        if (messages.isEmpty()) return TranscriptOrigin.Empty
        val first = origins[messages.first().id] ?: return TranscriptOrigin.Empty
        if (first == TranscriptOrigin.Empty) return TranscriptOrigin.Empty
        return if (messages.all { origins[it.id] == first }) first else TranscriptOrigin.Empty
    }

    private fun stripCitationMarkers(text: String): String =
        text.replace(CITE_MARKER_REGEX, "")
    private val _uiState = MutableStateFlow(loadInitialState())
    val uiState: StateFlow<CompanionUiState> = _uiState.asStateFlow()

    private fun cloudScopeIdFor(account: CloudAccountVaultV1): String = "cloud_acct_${account.deviceId}"
    private fun vaultNamespaceIdFor(recoveryKey: String?): String? {
        if (recoveryKey.isNullOrBlank()) return null
        return runCatching { CloudSyncCrypto.deriveSyncKeys(recoveryKey).namespaceId }.getOrNull()
    }
    private fun activeDeviceId(): String? = credentialStore.loadCredentials()?.deviceId
    private fun activeStorageScopeId(): String =
        activeDeviceId() ?: cloudScopeIdFor(runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1()))

    private fun mergeVisibleConversations(
        computer: List<ConversationSummaryDto>,
        cloud: List<ConversationSummaryDto>,
        showCloud: Boolean,
    ): List<ConversationSummaryDto> {
        if (!showCloud || cloud.isEmpty()) return computer
        if (computer.isEmpty()) return cloud
        val byId = LinkedHashMap<String, ConversationSummaryDto>()
        computer.forEach { byId[it.id] = it }
        for (item in cloud) {
            val existing = byId[item.id]
            byId[item.id] = if (existing == null || item.updatedAt >= existing.updatedAt) item else existing
        }
        return byId.values.sortedByDescending { it.updatedAt }
    }

    private fun mergeVisibleProjects(
        computer: List<ProjectSummaryDto>,
        cloud: List<ProjectSummaryDto>,
        showCloud: Boolean,
    ): List<ProjectSummaryDto> {
        if (!showCloud || cloud.isEmpty()) return computer
        if (computer.isEmpty()) return cloud
        val byId = LinkedHashMap<String, ProjectSummaryDto>()
        computer.forEach { byId[it.id] = it }
        cloud.forEach { byId[it.id] = it }
        return byId.values.toList()
    }

    private fun shouldRouteConversationMutationToCloud(conversationId: String, creds: CompanionCredentials?): Boolean {
        if (creds == null) return true
        val acct = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
        if (!acct.syncEnabled || acct.recoveryKey.isNullOrBlank()) return false
        val computerOnline = _uiState.value.connectionState == ConnectionState.CONNECTED
        if (!computerOnline) return true
        return synchronized(cloudStateLock) { computerConversations.none { it.id == conversationId } }
    }

    private fun activeOutbox(): List<OutboxItem> {
        val deviceId = activeDeviceId() ?: return emptyList()
        return outboxForComputer(deviceId)
    }

    private fun loadActiveSnapshot(): CachedSnapshot? =
        cacheStore.loadSnapshotForComputer(activeStorageScopeId())

    private fun saveActiveSnapshot(snapshot: CachedSnapshot) {
        cacheStore.saveSnapshotForComputer(activeStorageScopeId(), snapshot)
    }

    private fun loadActiveConversation(conversationId: String): ConversationDetailDto? =
        cacheStore.loadConversationForComputer(activeStorageScopeId(), conversationId)

    private fun saveActiveConversation(detail: ConversationDetailDto) {
        cacheStore.saveConversationForComputer(activeStorageScopeId(), detail)
    }

    private fun deleteActiveConversation(conversationId: String) {
        cacheStore.deleteConversationForComputer(activeStorageScopeId(), conversationId)
    }

    private fun liveValidCloudAccountLocked(
        startedAccountGen: Long,
        startedDeviceId: String,
        startedRecoveryKey: String?,
        requireSyncEnabled: Boolean = true,
    ): CloudAccountVaultV1? {
        if (cloudAccountGeneration.get() != startedAccountGen) return null
        val live = credentialStore.loadCloudAccount()
        if (live.deviceId != startedDeviceId) return null
        if (requireSyncEnabled && (!live.syncEnabled || live.recoveryKey.isNullOrBlank() || live.licenceToken.isNullOrBlank())) {
            return null
        }
        if (startedRecoveryKey != null && live.recoveryKey != startedRecoveryKey) return null
        return live
    }

    private fun isKeySyncStillAllowedLocked(
        startedAccountGen: Long,
        startedKeyConsentGen: Long,
        live: CloudAccountVaultV1,
    ): Boolean =
        cloudAccountGeneration.get() == startedAccountGen &&
            keySyncConsentGeneration.get() == startedKeyConsentGen &&
            live.syncProviderKeys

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

    private fun buildDirectModelsForAccount(account: CloudAccountVaultV1): List<ModelOptionDto> =
        OkHttpDirectAiClient.buildAvailableDirectModels(
            planId = account.planId,
            hasPaidLicence = !account.licenceToken.isNullOrBlank(),
            hasFreePass = account.freePassEnabled && !account.freePassToken.isNullOrBlank(),
            configuredProviders = account.providerApiKeys.keys,
        )

    private fun loadInitialState(): CompanionUiState {
        val prefs = credentialStore.loadPreferences()
        val creds = credentialStore.loadCredentials()
        val paired = credentialStore.loadPairedComputers()
        val cloud = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
        val directModels = buildDirectModelsForAccount(cloud)
        val hasDirectAi = cloud.hasAnyDirectAi()
        return if (creds == null) {
            computerConversations = emptyList()
            computerProjects = emptyList()
            if (hasDirectAi) {
                val cached = runCatching { cacheStore.loadSnapshotForComputer(cloudScopeIdFor(cloud)) }.getOrNull()
                cloudConversations = cached?.conversations.orEmpty()
                cloudProjects = cached?.projects.orEmpty()
                val chosenModel = prefs.selectedModelValue.takeIf { it.isNotBlank() && it != "auto" }
                    ?: directModels.firstOrNull()?.value
                    ?: "auto"
                CompanionUiState(
                    connectionState = ConnectionState.UNPAIRED,
                    isStandaloneCloudMode = true,
                    cloudChatActive = true,
                    preferCloudChat = cloud.preferCloudChat,
                    hostName = "Teyrin Cloud",
                    models = directModels,
                    directModels = directModels,
                    selectedModelValue = chosenModel,
                    conversations = cloudConversations,
                    projects = cloudProjects,
                    activeProjectId = cached?.activeProjectId ?: "workspace_root",
                    cloudPlanId = cloud.planId,
                    cloudPlanName = cloud.planName,
                    freeStarterEnabled = cloud.freePassEnabled,
                    cloudSyncEnabled = cloud.syncEnabled && !cloud.recoveryKey.isNullOrBlank(),
                    cloudSyncProviderKeys = cloud.syncProviderKeys,
                    cloudSyncLastSyncedAt = cloud.lastSyncedAt,
                    configuredDirectProviders = cloud.providerApiKeys.keys.sorted(),
                    activeSendDestinationLabel = computeSendDestinationLabel(
                        isIncognito = false,
                        hostName = "Teyrin Cloud",
                        connectionState = ConnectionState.UNPAIRED,
                        creds = null,
                        preferCloudChat = cloud.preferCloudChat,
                        selectedModelValue = chosenModel,
                        account = cloud,
                    ),
                    preferences = prefs,
                )
            } else {
                cloudConversations = emptyList()
                cloudProjects = emptyList()
                CompanionUiState(
                    connectionState = ConnectionState.UNPAIRED,
                    selectedModelValue = prefs.selectedModelValue,
                    activeSendDestinationLabel = "No destination connected",
                    preferences = prefs,
                )
            }
        } else {
            val snapshotResult = runCatching { cacheStore.loadSnapshotForComputer(creds.deviceId) }
            val outboxResult = runCatching { outboxForComputer(creds.deviceId) }
            val cached = snapshotResult.getOrNull()
            computerConversations = cached?.conversations.orEmpty()
            computerProjects = cached?.projects.orEmpty()
            val showCloud = hasDirectAi || (cloud.syncEnabled && !cloud.recoveryKey.isNullOrBlank())
            val cloudCached = if (showCloud) {
                runCatching { cacheStore.loadSnapshotForComputer(cloudScopeIdFor(cloud)) }.getOrNull()
            } else {
                null
            }
            cloudConversations = cloudCached?.conversations.orEmpty()
            cloudProjects = cloudCached?.projects.orEmpty()
            val mergedModels = (cached?.models.orEmpty() + directModels).distinctBy { it.value }
            val resolvedHost = cached?.hostName?.ifBlank { creds.hostName } ?: creds.hostName
            CompanionUiState(
                connectionState = ConnectionState.CONNECTING,
                hostName = resolvedHost,
                serverUrl = creds.serverUrl,
                activeComputerId = creds.deviceId,
                pairedComputers = paired,
                models = mergedModels,
                directModels = directModels,
                supportsChatModes = cached?.supportsChatModes == true,
                supportsCodeWorkspaces = cached?.supportsCodeWorkspaces == true,
                supportsMissionControl = cached?.supportsMissionControl == true,
                supportsIncognitoAttachments = cached?.supportsIncognitoAttachments == true,
                supportsBuildRelease = cached?.supportsBuildRelease == true,
                supportsBypassPermissions = cached?.supportsBypassPermissions == true,
                bypassPermissionsEnabled = cached?.bypassPermissionsEnabled == true,
                selectedModelValue = prefs.selectedModelValue,
                conversations = mergeVisibleConversations(computerConversations, cloudConversations, showCloud),
                projects = mergeVisibleProjects(computerProjects, cloudProjects, showCloud),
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
                cloudChatActive = cloud.preferCloudChat && hasDirectAi,
                preferCloudChat = cloud.preferCloudChat,
                cloudPlanId = cloud.planId,
                cloudPlanName = cloud.planName,
                freeStarterEnabled = cloud.freePassEnabled,
                cloudSyncEnabled = cloud.syncEnabled && !cloud.recoveryKey.isNullOrBlank(),
                cloudSyncProviderKeys = cloud.syncProviderKeys,
                cloudSyncLastSyncedAt = cloud.lastSyncedAt,
                configuredDirectProviders = cloud.providerApiKeys.keys.sorted(),
                activeSendDestinationLabel = computeSendDestinationLabel(
                    isIncognito = false,
                    hostName = resolvedHost,
                    connectionState = ConnectionState.CONNECTING,
                    creds = creds,
                    preferCloudChat = cloud.preferCloudChat,
                    selectedModelValue = prefs.selectedModelValue,
                    account = cloud,
                ),
            )
        }
    }

    fun start() {
        if (started) return
        val creds = credentialStore.loadCredentials()
        if (creds != null) {
            started = true
            connectAndSync(creds)
        }
        val cloud = runCatching { credentialStore.loadCloudAccount() }.getOrNull()
        if (cloud != null && cloud.syncEnabled && !cloud.recoveryKey.isNullOrBlank() && !cloud.licenceToken.isNullOrBlank()) {
            started = true
            syncCloudVaultNow(silent = true)
        }
        if (_uiState.value.preferences.locationSharingEnabled) {
            refreshLocationPreview()
        }
    }

    fun enterDemoMode() {
        pairingGeneration.incrementAndGet()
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
        pairingGeneration.incrementAndGet()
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
        pairingGeneration.incrementAndGet()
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
                chiefOfStaffBriefing = null,
                chiefOfStaffActiveSpecialists = 0,
                isChiefOfStaffBusy = false,
                missionControlCampaigns = emptyList(),
                missionControlBusyGoalId = null,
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
        pairingGeneration.incrementAndGet()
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
            pairingGeneration.incrementAndGet()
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

    fun dismissMissionControlGoal(goalRunId: String) {
        if (_uiState.value.isDemoMode) {
            _uiState.update { state ->
                state.copy(
                    missionControlCampaigns = state.missionControlCampaigns.filterNot { it.goalRunId == goalRunId },
                    activeMissionControlDiff = state.activeMissionControlDiff?.takeUnless { it.goalRunId == goalRunId },
                    statusMessage = "Run discarded.",
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        val gen = pairingGeneration.get()
        scope.launch {
            _uiState.update { it.copy(missionControlBusyGoalId = goalRunId, errorMessage = null) }
            try {
                api.dismissMissionControlGoal(creds, goalRunId)
                if (pairingGeneration.get() != gen || credentialStore.loadCredentials() != creds) return@launch
                _uiState.update { state ->
                    state.copy(
                        missionControlBusyGoalId = null,
                        missionControlCampaigns = state.missionControlCampaigns.filterNot { it.goalRunId == goalRunId },
                        activeMissionControlDiff = state.activeMissionControlDiff?.takeUnless { it.goalRunId == goalRunId },
                        statusMessage = "Run discarded.",
                    )
                }
            } catch (error: Throwable) {
                if (pairingGeneration.get() != gen || credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        missionControlBusyGoalId = null,
                        errorMessage = error.message?.takeIf { msg -> msg.isNotBlank() } ?: "Could not discard that run.",
                    )
                }
            }
        }
    }

    fun refreshChiefOfStaff() {
        if (_uiState.value.isDemoMode) return
        val creds = credentialStore.loadCredentials() ?: return
        val gen = pairingGeneration.get()
        scope.launch {
            runCatching { api.getChiefOfStaff(creds) }.onSuccess { res ->
                if (pairingGeneration.get() != gen || credentialStore.loadCredentials() != creds) return@onSuccess
                _uiState.update {
                    it.copy(
                        chiefOfStaffBriefing = res.briefing,
                        chiefOfStaffActiveSpecialists = res.activeSpecialistCount,
                    )
                }
            }
        }
    }

    fun runChiefOfStaffBrief() {
        if (_uiState.value.isDemoMode) {
            val stateNow = _uiState.value
            val waitingCount = stateNow.pendingApprovals.size + stateNow.proactiveUnreadCount
            val headline = if (waitingCount == 0) {
                "Everything is quiet today."
            } else {
                "$waitingCount ${if (waitingCount == 1) "item" else "items"} waiting for you."
            }
            _uiState.update {
                it.copy(
                    chiefOfStaffBriefing = ChiefOfStaffBriefingDto(
                        generatedAt = Instant.now().toString(),
                        headline = headline,
                        summary = if (waitingCount == 0) {
                            "Sample data only · 1 active specialist ready for your direction."
                        } else {
                            "Sample data only · Review the waiting ${if (waitingCount == 1) "item" else "items"} below."
                        },
                        activeSpecialistCount = 1,
                        pendingInboxCount = it.proactiveUnreadCount,
                        priorities = if (waitingCount == 0) emptyList() else listOf("Review waiting demo items"),
                        coverage = listOf(
                            ChiefOfStaffSourceCoverageDto(source = "inbox", status = "demo", detail = "Sample inbox"),
                            ChiefOfStaffSourceCoverageDto(source = "calendar", status = "demo", detail = "Sample calendar"),
                            ChiefOfStaffSourceCoverageDto(source = "commitments", status = "demo", detail = "Sample notes"),
                        ),
                    ),
                    statusMessage = "Your daily brief is ready.",
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        val gen = pairingGeneration.get()
        scope.launch {
            _uiState.update { it.copy(isChiefOfStaffBusy = true, errorMessage = null) }
            try {
                val res = api.runChiefOfStaffBrief(creds)
                if (pairingGeneration.get() != gen || credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        isChiefOfStaffBusy = false,
                        chiefOfStaffBriefing = res.briefing,
                        chiefOfStaffActiveSpecialists = res.activeSpecialistCount,
                        statusMessage = "Your daily brief is ready.",
                    )
                }
            } catch (error: Throwable) {
                if (pairingGeneration.get() != gen || credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        isChiefOfStaffBusy = false,
                        errorMessage = error.message?.takeIf { msg -> msg.isNotBlank() } ?: "Could not prepare your daily brief.",
                    )
                }
            }
        }
    }

    fun approveChiefOfStaffProposal(proposalId: String) {
        if (_uiState.value.isDemoMode) {
            dismissChiefOfStaffProposal(proposalId)
            _uiState.update { it.copy(statusMessage = "Delegation approved.") }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        val gen = pairingGeneration.get()
        scope.launch {
            _uiState.update { it.copy(isChiefOfStaffBusy = true, errorMessage = null) }
            try {
                val res = api.approveChiefOfStaffProposal(creds, proposalId)
                if (pairingGeneration.get() != gen || credentialStore.loadCredentials() != creds) return@launch
                val refreshed = runCatching { api.getChiefOfStaff(creds) }.getOrNull()
                if (pairingGeneration.get() != gen || credentialStore.loadCredentials() != creds) return@launch
                val status = res.status?.lowercase()
                val completed = res.ok && (status == null || status == "completed")
                val blocked = status == "blocked" || !res.blockedReason.isNullOrBlank()
                _uiState.update {
                    it.copy(
                        isChiefOfStaffBusy = false,
                        chiefOfStaffBriefing = refreshed?.briefing ?: if (completed) {
                            it.chiefOfStaffBriefing?.let { brief ->
                                brief.copy(dismissedProposalIds = (brief.dismissedProposalIds + proposalId).distinct())
                            }
                        } else {
                            it.chiefOfStaffBriefing
                        },
                        chiefOfStaffActiveSpecialists = refreshed?.activeSpecialistCount ?: it.chiefOfStaffActiveSpecialists,
                        statusMessage = if (completed) {
                            if (res.targetAgentName.isNotBlank()) "Draft ready from ${res.targetAgentName}." else res.summary.ifBlank { "Draft ready." }
                        } else {
                            null
                        },
                        errorMessage = if (completed) {
                            null
                        } else if (blocked) {
                            res.blockedReason?.takeIf { r -> r.isNotBlank() }
                                ?: res.summary.ifBlank { "That proposal is blocked right now." }
                        } else {
                            res.summary.ifBlank { res.error ?: "Could not approve that proposal." }
                        },
                    )
                }
            } catch (error: Throwable) {
                if (pairingGeneration.get() != gen || credentialStore.loadCredentials() != creds) return@launch
                val refreshed = runCatching { api.getChiefOfStaff(creds) }.getOrNull()
                if (pairingGeneration.get() != gen || credentialStore.loadCredentials() != creds) return@launch
                _uiState.update {
                    it.copy(
                        isChiefOfStaffBusy = false,
                        chiefOfStaffBriefing = refreshed?.briefing ?: it.chiefOfStaffBriefing,
                        chiefOfStaffActiveSpecialists = refreshed?.activeSpecialistCount ?: it.chiefOfStaffActiveSpecialists,
                        errorMessage = error.message?.takeIf { msg -> msg.isNotBlank() } ?: "Could not approve that proposal.",
                    )
                }
            }
        }
    }

    fun dismissChiefOfStaffProposal(proposalId: String) {
        if (_uiState.value.isDemoMode) {
            _uiState.update { state ->
                state.copy(
                    chiefOfStaffBriefing = state.chiefOfStaffBriefing?.let { brief ->
                        brief.copy(dismissedProposalIds = (brief.dismissedProposalIds + proposalId).distinct())
                    },
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials() ?: return
        val gen = pairingGeneration.get()
        scope.launch {
            runCatching { api.dismissChiefOfStaffProposal(creds, proposalId) }.onSuccess { res ->
                if (pairingGeneration.get() != gen || credentialStore.loadCredentials() != creds) return@onSuccess
                _uiState.update {
                    it.copy(
                        chiefOfStaffBriefing = res.briefing,
                        chiefOfStaffActiveSpecialists = res.activeSpecialistCount,
                    )
                }
            }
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
                activeMessageOrigins = mapOf(optimisticMsg.id to TranscriptOrigin.Computer(creds.deviceId)),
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
                    val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
                    _uiState.update { state ->
                        val computerOnline = nextState == ConnectionState.CONNECTED
                        state.copy(
                            connectionState = nextState,
                            cloudChatActive = cloudNow.hasAnyDirectAi() && (state.preferCloudChat || !computerOnline),
                            activeSendDestinationLabel = computeSendDestinationLabel(
                                isIncognito = state.isIncognito,
                                hostName = state.hostName,
                                connectionState = nextState,
                                creds = creds,
                                preferCloudChat = state.preferCloudChat,
                                selectedModelValue = state.selectedModelValue,
                                account = cloudNow,
                            ),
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
                val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
                val showCloud = cloudNow.hasAnyDirectAi() || (cloudNow.syncEnabled && !cloudNow.recoveryKey.isNullOrBlank())
                val directModelsNow = buildDirectModelsForAccount(cloudNow)
                val (visibleConvs, visibleProjs) = synchronized(cloudStateLock) {
                    if (freshSummary) {
                        computerConversations = bootstrap.conversations
                        computerProjects = bootstrap.projects
                    }
                    mergeVisibleConversations(computerConversations, cloudConversations, showCloud) to
                        mergeVisibleProjects(computerProjects, cloudProjects, showCloud)
                }
                _uiState.update { state ->
                    val currentActiveId = state.activeConversationId
                    val activeTitle = (if (freshSummary) visibleConvs else state.conversations)
                        .find { it.id == currentActiveId }?.title
                        ?: state.activeConversationTitle
                    val mergedModels = (bootstrap.models + directModelsNow).distinctBy { it.value }
                    state.copy(
                        connectionState = ConnectionState.CONNECTED,
                        hostName = bootstrap.hostName,
                        serverUrl = creds.serverUrl,
                        models = mergedModels,
                        directModels = directModelsNow,
                        cloudChatActive = cloudNow.hasAnyDirectAi() && state.preferCloudChat,
                        activeSendDestinationLabel = computeSendDestinationLabel(
                            isIncognito = state.isIncognito,
                            hostName = bootstrap.hostName,
                            connectionState = ConnectionState.CONNECTED,
                            creds = activeCreds,
                            preferCloudChat = state.preferCloudChat,
                            selectedModelValue = state.selectedModelValue,
                            account = cloudNow,
                        ),
                        supportsChatModes = bootstrap.capabilities.chatModesV1,
                        supportsCodeWorkspaces = bootstrap.capabilities.codeWorkspacesV1,
                        supportsMissionControl = bootstrap.capabilities.missionControlV1,
                        supportsIncognitoAttachments = bootstrap.capabilities.incognitoAttachmentsV1,
                        supportsBuildRelease = bootstrap.capabilities.buildReleaseV1,
                        supportsBypassPermissions = bootstrap.capabilities.bypassPermissionsV1,
                        bypassPermissionsEnabled = if (freshSummary) bootstrap.bypassPermissions else state.bypassPermissionsEnabled,
                        conversations = if (freshSummary) visibleConvs else state.conversations,
                        projects = if (freshSummary) visibleProjs else state.projects,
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
                val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
                _uiState.update { state ->
                    state.copy(
                        connectionState = ConnectionState.OFFLINE,
                        cloudChatActive = cloudNow.hasAnyDirectAi(),
                        activeSendDestinationLabel = computeSendDestinationLabel(
                            isIncognito = state.isIncognito,
                            hostName = state.hostName,
                            connectionState = ConnectionState.OFFLINE,
                            creds = activeCreds,
                            preferCloudChat = state.preferCloudChat,
                            selectedModelValue = state.selectedModelValue,
                            account = cloudNow,
                        ),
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
                        activeMessageOrigins = emptyMap(),
                        activeTranscriptReconnectPrompt = null,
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
                    activeMessageOrigins = stampedOrigins(msgs, TranscriptOrigin.Demo),
                    activeTranscriptReconnectPrompt = null,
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
                    activeMessageOrigins = emptyMap(),
                    activeTranscriptReconnectPrompt = null,
                    activeRunId = null,
                    isIncognito = false,
                    incognitoLocalOnly = false,
                    ephemeralIncognitoAttachments = emptyList(),
                )
            }
            return
        }
        val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
        val compCached = creds?.let { cacheStore.loadConversationForComputer(it.deviceId, conversationId) }
        val cloudCached = if (compCached == null && (cloudNow.hasAnyDirectAi() || cloudNow.syncEnabled)) {
            cacheStore.loadConversationForComputer(cloudScopeIdFor(cloudNow), conversationId)
        } else {
            null
        }
        val cached = compCached ?: cloudCached
        val baseOrigin = when {
            compCached != null && creds != null -> TranscriptOrigin.Computer(creds.deviceId)
            cloudCached != null -> TranscriptOrigin.Cloud(
                accountId = cloudNow.deviceId,
                vaultNamespaceId = vaultNamespaceIdFor(cloudNow.recoveryKey),
            )
            else -> TranscriptOrigin.Empty
        }
        val hasComputerSummary = synchronized(cloudStateLock) {
            computerConversations.any { it.id == conversationId }
        }
        val reconnectPrompt = if (
            compCached == null &&
            cloudCached == null &&
            creds != null &&
            _uiState.value.connectionState != ConnectionState.CONNECTED &&
            hasComputerSummary
        ) {
            "Reconnect to ${creds.hostName.ifBlank { "your computer" }} to load messages."
        } else {
            null
        }
        val summaryTitle = _uiState.value.conversations.find { it.id == conversationId }?.title
        _uiState.update { state ->
            val cachedMessages = cached?.messages ?: emptyList()
            val cachedIds = cachedMessages.mapTo(mutableSetOf()) { it.id }
            val queuedForThis = state.outbox
                .filter { !it.rejected && it.conversationId == conversationId && it.id !in cachedIds }
                .map { outboxToMessage(it) }
            val nextOrigins = buildMap<String, TranscriptOrigin> {
                putAll(stampedOrigins(cachedMessages, baseOrigin))
                if (creds != null && queuedForThis.isNotEmpty()) {
                    putAll(stampedOrigins(queuedForThis, TranscriptOrigin.Computer(creds.deviceId)))
                }
            }
            state.copy(
                activeConversationId = conversationId,
                activeConversationTitle = cached?.title ?: summaryTitle ?: "Chat",
                activeMessages = cachedMessages + queuedForThis,
                activeMessageOrigins = nextOrigins,
                activeTranscriptReconnectPrompt = reconnectPrompt,
                activeRunId = cached?.activeRunId,
                isIncognito = false,
                incognitoLocalOnly = false,
                ephemeralIncognitoAttachments = emptyList(),
            )
        }
        val isCloudOnly = synchronized(cloudStateLock) {
            cloudConversations.any { it.id == conversationId } &&
                computerConversations.none { it.id == conversationId }
        }
        if (!isCloudOnly) {
            loadConversation(conversationId)
        }
    }

    fun startIncognitoChat(localOnly: Boolean = false) {
        val current = _uiState.value
        val creds = credentialStore.loadCredentials()
        if (current.isIncognito && current.activeConversationId != null && creds != null) {
            val staleIncogId = current.activeConversationId
            scope.launch { runCatching { api.clearIncognito(creds, staleIncogId) } }
        }
        val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
        _uiState.update { state ->
            state.copy(
                activeConversationId = null,
                activeConversationTitle = "Incognito chat",
                activeMessages = emptyList(),
                activeMessageOrigins = emptyMap(),
                activeRunId = null,
                pendingAttachments = emptyList(),
                ephemeralIncognitoAttachments = emptyList(),
                isIncognito = true,
                incognitoLocalOnly = localOnly,
                activeSendDestinationLabel = computeSendDestinationLabel(
                    isIncognito = true,
                    hostName = state.hostName,
                    connectionState = state.connectionState,
                    creds = creds,
                    preferCloudChat = state.preferCloudChat,
                    selectedModelValue = state.selectedModelValue,
                    account = cloudNow,
                ),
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
        val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
        _uiState.update { state ->
            state.copy(
                activeConversationId = null,
                activeConversationTitle = "New chat",
                activeMessages = emptyList(),
                activeMessageOrigins = emptyMap(),
                activeRunId = null,
                pendingAttachments = emptyList(),
                ephemeralIncognitoAttachments = emptyList(),
                isIncognito = false,
                incognitoLocalOnly = false,
                activeSendDestinationLabel = computeSendDestinationLabel(
                    isIncognito = false,
                    hostName = state.hostName,
                    connectionState = state.connectionState,
                    creds = creds,
                    preferCloudChat = state.preferCloudChat,
                    selectedModelValue = state.selectedModelValue,
                    account = cloudNow,
                ),
                statusMessage = if (current.isIncognito) "Incognito chat cleared." else state.statusMessage,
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
                    val allMessages = detail.messages + queuedForThis
                    state.copy(
                        activeConversationTitle = detail.title,
                        activeMessages = allMessages,
                        activeMessageOrigins = stampedOrigins(allMessages, TranscriptOrigin.Computer(creds.deviceId)),
                        activeTranscriptReconnectPrompt = null,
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
        val creds = credentialStore.loadCredentials()
        val cloud = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
        val computerOnline = creds != null && stateSnapshot.connectionState == ConnectionState.CONNECTED
        val canUseCloudChat = cloud.hasAnyDirectAi()

        // Seamless standalone & offline-fallback Cloud Chat (just like ChatGPT / Claude).
        if (!stateSnapshot.isIncognito &&
            canUseCloudChat &&
            (creds == null || stateSnapshot.preferCloudChat || !computerOnline)
        ) {
            // P0: Direct Cloud Chat routes are text-only right now. Never silently drop attached
            // files or charge for an attachment-only turn whose file never reached the model.
            if (attachments.isNotEmpty()) {
                val computerLabel = stateSnapshot.hostName.ifBlank { "your computer" }
                val message = if (computerOnline) {
                    "This chat supports text only. Turn off Prefer Cloud Chat to send files via $computerLabel, or remove the attached file."
                } else {
                    "This chat supports text only. Remove the attached file or connect to your computer to send files."
                }
                _uiState.update { state ->
                    state.copy(
                        restorableDraft = prompt.takeIf { it.isNotBlank() } ?: state.restorableDraft,
                        errorMessage = message,
                    )
                }
                return
            }
            val activeWorkspaceId = effectiveCodeWorkspaceId(stateSnapshot)
            if (creds != null && !computerOnline && !stateSnapshot.preferCloudChat && activeWorkspaceId != null) {
                val wsName = stateSnapshot.codeWorkspaces.find { it.id == activeWorkspaceId }?.name ?: "code folder"
                _uiState.update {
                    it.copy(
                        pendingOfflineCodePrompt = PendingOfflineCodePrompt(
                            prompt = effectivePrompt,
                            computerName = stateSnapshot.hostName.ifBlank { "your computer" },
                            workspaceName = wsName,
                        ),
                    )
                }
                return
            }
            sendDirectCloudChat(effectivePrompt, stateSnapshot, cloud)
            return
        }

        if (selectedMode != "auto" && !stateSnapshot.supportsChatModes) {
            _uiState.update { it.copy(errorMessage = "Update Teyrin on your computer before using this chat mode.") }
            return
        }
        if (creds == null) {
            _uiState.update {
                it.copy(errorMessage = "Set up Teyrin Free Starter, a Teyrin plan, your own API key, or pair a computer first.")
            }
            return
        }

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
                val nextMessages = state.activeMessages + optimisticMsg
                state.copy(
                    activeMessages = nextMessages,
                    activeMessageOrigins = state.activeMessageOrigins + (optimisticMsg.id to TranscriptOrigin.Computer(creds.deviceId)),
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
                        val cleaned = state.activeMessages.filterNot { it.id == msgId }
                        state.copy(
                            activeMessages = cleaned,
                            activeMessageOrigins = pruneOrigins(cleaned, state.activeMessageOrigins),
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
            val nextMessages = state.activeMessages + optimisticMsg
            state.copy(
                activeMessages = nextMessages,
                activeMessageOrigins = state.activeMessageOrigins + (optimisticMsg.id to TranscriptOrigin.Computer(creds.deviceId)),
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
                val cleaned = state.activeMessages.filterNot { it.id in ids }
                state.copy(
                    outbox = outboxForComputer(creds.deviceId),
                    activeMessages = cleaned,
                    activeMessageOrigins = pruneOrigins(cleaned, state.activeMessageOrigins),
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
            val cleaned = state.activeMessages.filterNot { it.id == item.id }
            state.copy(
                activeMessages = cleaned,
                activeMessageOrigins = pruneOrigins(cleaned, state.activeMessageOrigins),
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
                activeMessageOrigins = stampedOrigins(updatedMessages, TranscriptOrigin.Demo),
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
        val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
        val showCloud = cloudNow.hasAnyDirectAi() || (cloudNow.syncEnabled && !cloudNow.recoveryKey.isNullOrBlank())
        val (summary, mergedConvs) = synchronized(cloudStateLock) {
            val existing = computerConversations.find { it.id == started.conversationId }
                ?: _uiState.value.conversations.find { it.id == started.conversationId }
            val resolved = existing ?: ConversationSummaryDto(
                id = started.conversationId,
                title = item.prompt.trim().lineSequence().firstOrNull().orEmpty().take(140).ifBlank { "New chat" },
                updatedAt = item.createdAt,
                projectId = item.projectId,
                codeWorkspaceId = item.codeWorkspaceId,
                preview = item.prompt.trim().take(120),
                hasActiveRun = !alreadyFinished,
            )
            computerConversations = if (computerConversations.none { it.id == started.conversationId }) {
                listOf(resolved) + computerConversations
            } else {
                computerConversations.map { if (it.id == started.conversationId) it.copy(hasActiveRun = !alreadyFinished) else it }
            }
            resolved to mergeVisibleConversations(computerConversations, cloudConversations, showCloud)
        }
        _uiState.update { state ->
            val stillViewingSubmission = !state.isIncognito && state.activeMessages.any { it.id == item.id }
            state.copy(
                conversations = mergedConvs,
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
        val creds = credentialStore.loadCredentials()
        if (creds != null) {
            val cached = cacheStore.loadSnapshotForComputer(creds.deviceId)
            val compConvs = synchronized(cloudStateLock) { computerConversations }
            if (cached != null) {
                cacheStore.saveSnapshotForComputer(creds.deviceId, cached.copy(conversations = compConvs))
            }
        } else {
            val cloud = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
            persistCloudSnapshotLocked(cloudScopeIdFor(cloud))
        }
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
                            val cleaned = state.activeMessages.filterNot { it.id == item.id }
                            state.copy(
                                outbox = outboxForComputer(creds.deviceId),
                                activeMessages = cleaned,
                                activeMessageOrigins = pruneOrigins(cleaned, state.activeMessageOrigins),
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
        if (activeDirectRunId == runId || activeDirectCall != null || activeDirectJob != null) {
            activeDirectCall?.cancel()
            activeDirectCall = null
            activeDirectJob?.cancel()
            activeDirectJob = null
            activeDirectRunId = null
            _uiState.update { state ->
                val cleaned = state.activeMessages.filterNot {
                    it.id == "stream-$runId" && it.content.isBlank()
                }
                state.copy(
                    activeMessages = cleaned,
                    activeMessageOrigins = pruneOrigins(cleaned, state.activeMessageOrigins),
                    activeRunId = null,
                    stopPendingRunId = null,
                    statusMessage = "Stopped.",
                )
            }
            return
        }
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
                        activeMessageOrigins = if (convId != null && state.activeConversationId == convId) {
                            stampedOrigins(updatedMsgs, TranscriptOrigin.Demo)
                        } else {
                            state.activeMessageOrigins
                        },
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
                    activeMessageOrigins = emptyMap(),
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
                        activeMessageOrigins = emptyMap(),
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
        val creds = credentialStore.loadCredentials()
        if (shouldRouteConversationMutationToCloud(conversationId, creds)) {
            val trimmed = newTitle.trim().ifBlank { return }
            val nowIso = Instant.now().toString()
            val acct = credentialStore.loadCloudAccount()
            val cloudScope = cloudScopeIdFor(acct)
            val updatedDetail = synchronized(cloudStateLock) {
                val existingSummary = cloudConversations.find { it.id == conversationId }
                    ?: _uiState.value.conversations.find { it.id == conversationId }
                val updatedSummary = (existingSummary ?: ConversationSummaryDto(id = conversationId, title = trimmed, updatedAt = nowIso))
                    .copy(title = trimmed, updatedAt = nowIso)
                cloudConversations = listOf(updatedSummary) + cloudConversations.filterNot { it.id == conversationId }
                val showCloud = acct.hasAnyDirectAi() || acct.syncEnabled
                val merged = mergeVisibleConversations(computerConversations, cloudConversations, showCloud)
                _uiState.update { state ->
                    state.copy(
                        conversations = merged,
                        activeConversationTitle = if (state.activeConversationId == conversationId) {
                            trimmed
                        } else state.activeConversationTitle,
                    )
                }
                val baseDetail = cacheStore.loadConversationForComputer(cloudScope, conversationId)
                    ?: creds?.let { cacheStore.loadConversationForComputer(it.deviceId, conversationId) }
                    ?: ConversationDetailDto(
                        id = conversationId,
                        title = trimmed,
                        updatedAt = nowIso,
                        pinned = updatedSummary.pinned,
                        archived = updatedSummary.archived,
                        projectId = updatedSummary.projectId,
                        messages = emptyList(),
                    )
                val nextDetail = baseDetail.copy(title = trimmed, updatedAt = nowIso)
                cacheStore.saveConversationForComputer(cloudScope, nextDetail)
                persistCloudSnapshotLocked(cloudScope)
                nextDetail
            }
            if (acct.syncEnabled && !acct.recoveryKey.isNullOrBlank() && !acct.licenceToken.isNullOrBlank()) {
                scope.launch { runCatching { pushSingleCloudConversation(acct, updatedDetail) } }
            }
            return
        }
        val activeCreds = creds ?: return
        scope.launch {
            runCatching { api.renameConversation(activeCreds, conversationId, newTitle.trim()) }
                .onSuccess { updated ->
                    if (credentialStore.loadCredentials() != activeCreds) return@onSuccess
                    summaryRevision.incrementAndGet()
                    synchronized(cloudStateLock) {
                        computerConversations = computerConversations.map {
                            if (it.id == conversationId) it.copy(title = updated.title) else it
                        }
                        val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
                        val showCloud = cloudNow.hasAnyDirectAi() || cloudNow.syncEnabled
                        val merged = mergeVisibleConversations(computerConversations, cloudConversations, showCloud)
                        _uiState.update { state ->
                            state.copy(
                                conversations = merged,
                                activeConversationTitle = if (state.activeConversationId == conversationId) {
                                    updated.title
                                } else state.activeConversationTitle,
                            )
                        }
                    }
                    cacheStore.loadConversationForComputer(activeCreds.deviceId, conversationId)?.let { cached ->
                        cacheStore.saveConversationForComputer(activeCreds.deviceId, cached.copy(title = updated.title))
                    }
                    persistConversationSnapshot()
                }
                .onFailure { if (it is CompanionUnauthorizedException) handleRevoked(activeCreds, it.isExpired) }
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
        val creds = credentialStore.loadCredentials()
        if (creds == null) {
            val nowIso = Instant.now().toString()
            val acct = credentialStore.loadCloudAccount()
            val cloudScope = cloudScopeIdFor(acct)
            val detailsToPush = synchronized(cloudStateLock) {
                cloudConversations = cloudConversations.map {
                    if (it.id in idSet) {
                        it.copy(archived = archived, pinned = if (archived) false else it.pinned, updatedAt = nowIso)
                    } else it
                }
                _uiState.update { state ->
                    state.copy(
                        conversations = cloudConversations,
                        statusMessage = when {
                            archived -> if (idSet.size == 1) "Chat archived." else "Archived ${idSet.size} chats."
                            else -> if (idSet.size == 1) "Chat restored." else "Restored ${idSet.size} chats."
                        },
                    )
                }
                val list = mutableListOf<ConversationDetailDto>()
                idSet.forEach { cid ->
                    val detail = cacheStore.loadConversationForComputer(cloudScope, cid)
                        ?: cloudConversations.find { it.id == cid }?.let { s ->
                            ConversationDetailDto(
                                id = s.id,
                                title = s.title,
                                updatedAt = nowIso,
                                pinned = s.pinned,
                                archived = s.archived,
                                projectId = s.projectId,
                                messages = emptyList(),
                            )
                        }
                    if (detail != null) {
                        val updatedDetail = detail.copy(
                            archived = archived,
                            pinned = if (archived) false else detail.pinned,
                            updatedAt = nowIso,
                        )
                        cacheStore.saveConversationForComputer(cloudScope, updatedDetail)
                        list.add(updatedDetail)
                    }
                }
                persistCloudSnapshotLocked(cloudScope)
                list
            }
            if (acct.syncEnabled && !acct.recoveryKey.isNullOrBlank() && !acct.licenceToken.isNullOrBlank()) {
                scope.launch {
                    detailsToPush.forEach { detail ->
                        runCatching { pushSingleCloudConversation(credentialStore.loadCloudAccount(), detail) }
                    }
                }
            }
            return
        }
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
            val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
            val showCloud = cloudNow.hasAnyDirectAi() || (cloudNow.syncEnabled && !cloudNow.recoveryKey.isNullOrBlank())
            val merged = synchronized(cloudStateLock) {
                computerConversations = computerConversations.map {
                    if (it.id in idSet) it.copy(archived = archived, pinned = if (archived) false else it.pinned) else it
                }
                mergeVisibleConversations(computerConversations, cloudConversations, showCloud)
            }
            _uiState.update { state ->
                state.copy(
                    conversations = merged,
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

    fun deleteConversations(
        conversationIds: Collection<String>,
        deleteEverywhere: Boolean = true,
    ) {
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
                    activeMessageOrigins = if (clearedActive) emptyMap() else state.activeMessageOrigins,
                    statusMessage = "Deleted ${idSet.size} chat(s) (demo).",
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials()
        if (creds == null) {
            val acct = credentialStore.loadCloudAccount()
            val cloudScope = cloudScopeIdFor(acct)
            synchronized(cloudStateLock) {
                idSet.forEach { cacheStore.deleteConversationForComputer(cloudScope, it) }
                cloudConversations = cloudConversations.filterNot { it.id in idSet }
                _uiState.update { state ->
                    val clearedActive = state.activeConversationId in idSet
                    state.copy(
                        conversations = cloudConversations,
                        activeConversationId = if (clearedActive) null else state.activeConversationId,
                        activeConversationTitle = if (clearedActive) "New chat" else state.activeConversationTitle,
                        activeMessages = if (clearedActive) emptyList() else state.activeMessages,
                        activeMessageOrigins = if (clearedActive) emptyMap() else state.activeMessageOrigins,
                        statusMessage = if (deleteEverywhere) {
                            "Deleted ${idSet.size} chat(s) everywhere."
                        } else {
                            "Removed ${idSet.size} chat(s) from this phone only."
                        },
                    )
                }
                persistCloudSnapshotLocked(cloudScope)
            }
            if (deleteEverywhere && acct.syncEnabled && !acct.recoveryKey.isNullOrBlank() && !acct.licenceToken.isNullOrBlank()) {
                scope.launch {
                    for (cid in idSet) {
                        runCatching { pushCloudConversationDeletion(credentialStore.loadCloudAccount(), cid) }
                    }
                }
            }
            return
        }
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
            deleted.forEach { cacheStore.deleteConversationForComputer(creds.deviceId, it) }
            val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
            val showCloud = cloudNow.hasAnyDirectAi() || (cloudNow.syncEnabled && !cloudNow.recoveryKey.isNullOrBlank())
            val remaining = synchronized(cloudStateLock) {
                computerConversations = computerConversations.filterNot { it.id in deleted }
                cloudConversations = cloudConversations.filterNot { it.id in deleted }
                mergeVisibleConversations(computerConversations, cloudConversations, showCloud)
            }
            _uiState.update { state ->
                val clearedActive = state.activeConversationId in deleted
                state.copy(
                    conversations = remaining,
                    activeConversationId = if (clearedActive) null else state.activeConversationId,
                    activeMessages = if (clearedActive) emptyList() else state.activeMessages,
                    activeMessageOrigins = if (clearedActive) emptyMap() else state.activeMessageOrigins,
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
                    refreshChiefOfStaff()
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
        val creds = credentialStore.loadCredentials()
        if (shouldRouteConversationMutationToCloud(conversationId, creds)) {
            val nowIso = Instant.now().toString()
            val acct = credentialStore.loadCloudAccount()
            val cloudScope = cloudScopeIdFor(acct)
            val updatedDetail = synchronized(cloudStateLock) {
                val existingSummary = cloudConversations.find { it.id == conversationId }
                    ?: _uiState.value.conversations.find { it.id == conversationId }
                val updatedSummary = (existingSummary ?: ConversationSummaryDto(id = conversationId, title = "Synced chat", updatedAt = nowIso))
                    .copy(pinned = pinned, updatedAt = nowIso)
                cloudConversations = listOf(updatedSummary) + cloudConversations.filterNot { it.id == conversationId }
                val showCloud = acct.hasAnyDirectAi() || acct.syncEnabled
                val merged = mergeVisibleConversations(computerConversations, cloudConversations, showCloud)
                _uiState.update { state -> state.copy(conversations = merged) }
                val baseDetail = cacheStore.loadConversationForComputer(cloudScope, conversationId)
                    ?: creds?.let { cacheStore.loadConversationForComputer(it.deviceId, conversationId) }
                    ?: ConversationDetailDto(
                        id = conversationId,
                        title = updatedSummary.title,
                        updatedAt = nowIso,
                        pinned = pinned,
                        archived = updatedSummary.archived,
                        projectId = updatedSummary.projectId,
                        messages = emptyList(),
                    )
                val nextDetail = baseDetail.copy(pinned = pinned, updatedAt = nowIso)
                cacheStore.saveConversationForComputer(cloudScope, nextDetail)
                persistCloudSnapshotLocked(cloudScope)
                nextDetail
            }
            if (acct.syncEnabled && !acct.recoveryKey.isNullOrBlank() && !acct.licenceToken.isNullOrBlank()) {
                scope.launch { runCatching { pushSingleCloudConversation(acct, updatedDetail) } }
            }
            return
        }
        val activeCreds = creds ?: return
        scope.launch {
            runCatching { api.pinConversation(activeCreds, conversationId, pinned) }
                .onSuccess {
                    if (credentialStore.loadCredentials() != activeCreds) return@onSuccess
                    summaryRevision.incrementAndGet()
                    synchronized(cloudStateLock) {
                        computerConversations = computerConversations.map {
                            if (it.id == conversationId) it.copy(pinned = pinned) else it
                        }
                        val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
                        val showCloud = cloudNow.hasAnyDirectAi() || cloudNow.syncEnabled
                        val merged = mergeVisibleConversations(computerConversations, cloudConversations, showCloud)
                        _uiState.update { state -> state.copy(conversations = merged) }
                    }
                    cacheStore.loadConversationForComputer(activeCreds.deviceId, conversationId)?.let { cached ->
                        cacheStore.saveConversationForComputer(activeCreds.deviceId, cached.copy(pinned = pinned))
                    }
                    persistConversationSnapshot()
                }
                .onFailure { if (it is CompanionUnauthorizedException) handleRevoked(activeCreds, it.isExpired) }
        }
    }

    fun deleteConversation(conversationId: String, deleteEverywhere: Boolean = true) {
        if (_uiState.value.isDemoMode) {
            demoMessages.remove(conversationId)
            _uiState.update { state ->
                val wasActive = state.activeConversationId == conversationId
                state.copy(
                    conversations = state.conversations.filterNot { it.id == conversationId },
                    pendingApprovals = state.pendingApprovals.filterNot { it.conversationId == conversationId },
                    activeConversationId = if (wasActive) null else state.activeConversationId,
                    activeMessages = if (wasActive) emptyList() else state.activeMessages,
                    activeMessageOrigins = if (wasActive) emptyMap() else state.activeMessageOrigins,
                )
            }
            return
        }
        val creds = credentialStore.loadCredentials()
        if (shouldRouteConversationMutationToCloud(conversationId, creds)) {
            val acct = credentialStore.loadCloudAccount()
            val cloudScope = cloudScopeIdFor(acct)
            synchronized(cloudStateLock) {
                cacheStore.deleteConversationForComputer(cloudScope, conversationId)
                cloudConversations = cloudConversations.filterNot { it.id == conversationId }
                val showCloud = acct.hasAnyDirectAi() || acct.syncEnabled
                val merged = mergeVisibleConversations(computerConversations, cloudConversations, showCloud)
                _uiState.update { state ->
                    val wasActive = state.activeConversationId == conversationId && merged.none { it.id == conversationId }
                    state.copy(
                        conversations = merged,
                        activeConversationId = if (wasActive) null else state.activeConversationId,
                        activeConversationTitle = if (wasActive) "New chat" else state.activeConversationTitle,
                        activeMessages = if (wasActive) emptyList() else state.activeMessages,
                        activeMessageOrigins = if (wasActive) emptyMap() else state.activeMessageOrigins,
                        statusMessage = if (deleteEverywhere) {
                            "Chat deleted everywhere."
                        } else {
                            "Removed chat from this phone only."
                        },
                    )
                }
                persistCloudSnapshotLocked(cloudScope)
            }
            if (deleteEverywhere && acct.syncEnabled && !acct.recoveryKey.isNullOrBlank() && !acct.licenceToken.isNullOrBlank()) {
                scope.launch { runCatching { pushCloudConversationDeletion(credentialStore.loadCloudAccount(), conversationId) } }
            }
            return
        }
        val activeCreds = creds ?: return
        scope.launch {
            runCatching { api.deleteConversation(activeCreds, conversationId) }
                .onSuccess {
                    if (credentialStore.loadCredentials() != activeCreds) return@onSuccess
                    runCatching { cacheStore.deleteConversationForComputer(activeCreds.deviceId, conversationId) }
                    outboxForComputer(activeCreds.deviceId).filter { it.conversationId == conversationId }
                        .forEach { cacheStore.removeOutbox(it.id) }
                    summaryRevision.incrementAndGet()
                    synchronized(cloudStateLock) {
                        computerConversations = computerConversations.filterNot { it.id == conversationId }
                        cloudConversations = cloudConversations.filterNot { it.id == conversationId }
                        val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
                        val showCloud = cloudNow.hasAnyDirectAi() || cloudNow.syncEnabled
                        val merged = mergeVisibleConversations(computerConversations, cloudConversations, showCloud)
                        _uiState.update { state ->
                            val wasActive = state.activeConversationId == conversationId
                            state.copy(
                                outbox = outboxForComputer(activeCreds.deviceId),
                                conversations = merged,
                                activeConversationId = if (wasActive) null else state.activeConversationId,
                                activeMessages = if (wasActive) emptyList() else state.activeMessages,
                                activeMessageOrigins = if (wasActive) emptyMap() else state.activeMessageOrigins,
                            )
                        }
                    }
                    persistConversationSnapshot()
                }
                .onFailure { err ->
                    if (err is CompanionUnauthorizedException) {
                        handleRevoked(activeCreds, err.isExpired)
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
                refreshChiefOfStaff()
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
                refreshChiefOfStaff()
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
        val cloud = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
        val creds = credentialStore.loadCredentials()
        _uiState.update { state ->
            state.copy(
                selectedModelValue = value,
                preferences = nextPrefs,
                activeSendDestinationLabel = computeSendDestinationLabel(
                    isIncognito = state.isIncognito,
                    hostName = state.hostName,
                    connectionState = state.connectionState,
                    creds = creds,
                    preferCloudChat = state.preferCloudChat,
                    selectedModelValue = value,
                    account = cloud,
                ),
            )
        }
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

    fun setLocationSharingEnabled(enabled: Boolean) {
        val nextPrefs = _uiState.value.preferences.copy(locationSharingEnabled = enabled)
        credentialStore.savePreferences(nextPrefs)
        _uiState.update {
            it.copy(
                preferences = nextPrefs,
                approximateLocationPreview = if (enabled) it.approximateLocationPreview else null,
                statusMessage = if (enabled) {
                    "Approximate location sharing is on for standard chats (never used in Incognito or Local-only chats)."
                } else {
                    "Location sharing is turned off."
                },
            )
        }
        if (enabled) {
            refreshLocationPreview()
        }
    }

    fun refreshLocationPreview() {
        if (!_uiState.value.preferences.locationSharingEnabled) {
            _uiState.update { it.copy(approximateLocationPreview = null) }
            return
        }
        val source = locationSource ?: return
        scope.launch {
            val approx = runCatching { source.readApproximateLocation() }.getOrNull()
            _uiState.update { state ->
                if (!state.preferences.locationSharingEnabled) {
                    state.copy(approximateLocationPreview = null)
                } else {
                    state.copy(approximateLocationPreview = approx?.displaySummary())
                }
            }
        }
    }

    fun setPreferCloudChat(enabled: Boolean) {
        val cloud = credentialStore.loadCloudAccount().copy(preferCloudChat = enabled)
        credentialStore.saveCloudAccount(cloud)
        applyCloudAccountToState(cloud)
    }

    fun dismissOfflineCodePrompt() {
        _uiState.update { it.copy(pendingOfflineCodePrompt = null) }
    }

    fun resolveOfflineCodePrompt(useCloudChat: Boolean) {
        val pending = _uiState.value.pendingOfflineCodePrompt ?: return
        _uiState.update { it.copy(pendingOfflineCodePrompt = null) }
        val stateSnapshot = _uiState.value
        val cloud = credentialStore.loadCloudAccount()
        if (useCloudChat && cloud.hasAnyDirectAi()) {
            if (stateSnapshot.pendingAttachments.isNotEmpty()) {
                _uiState.update {
                    it.copy(
                        restorableDraft = pending.prompt.takeIf { p -> p.isNotBlank() } ?: it.restorableDraft,
                        errorMessage = "This chat supports text only. Remove the attached file or queue this message for ${pending.computerName}.",
                    )
                }
                return
            }
            sendDirectCloudChat(pending.prompt, stateSnapshot, cloud)
            return
        }
        // Queue for the paired computer once it wakes up.
        val creds = credentialStore.loadCredentials() ?: return
        val (routeId, modelId) = parseModelValue(stateSnapshot.selectedModelValue)
        val item = OutboxItem(
            id = "out_${UUID.randomUUID()}",
            conversationId = stateSnapshot.activeConversationId,
            projectId = stateSnapshot.activeProjectId,
            codeWorkspaceId = effectiveCodeWorkspaceId(stateSnapshot),
            prompt = pending.prompt,
            routeId = routeId,
            modelId = modelId,
            chatMode = stateSnapshot.preferences.selectedChatMode.takeUnless { it == "auto" },
            attachments = stateSnapshot.pendingAttachments,
            createdAt = Instant.now().toString(),
            waitForRun = false,
            computerId = creds.deviceId,
        )
        cacheStore.enqueueOutbox(item)
        _uiState.update { state ->
            val queuedMsg = outboxToMessage(item)
            state.copy(
                activeMessages = state.activeMessages + queuedMsg,
                activeMessageOrigins = state.activeMessageOrigins + (queuedMsg.id to TranscriptOrigin.Computer(creds.deviceId)),
                pendingAttachments = emptyList(),
                outbox = outboxForComputer(creds.deviceId),
                statusMessage = "Queued for ${pending.computerName} — will run when it wakes up.",
            )
        }
    }

    fun startFreeStarter() {
        scope.launch {
            val (startedGen, current) = synchronized(cloudStateLock) {
                cloudAccountGeneration.get() to credentialStore.loadCloudAccount()
            }
            _uiState.update { it.copy(isPairingBusy = true, errorMessage = null, statusMessage = null) }
            try {
                val freePass = directAi.requestFreePass(current.billingUrl, current.deviceId)
                val updated = synchronized(cloudStateLock) {
                    if (cloudAccountGeneration.get() != startedGen) return@launch
                    val live = credentialStore.loadCloudAccount()
                    if (live.deviceId != current.deviceId) return@launch
                    val next = live.copy(
                        freePassToken = freePass,
                        freePassEnabled = true,
                    )
                    credentialStore.saveCloudAccount(next)
                    next
                }
                applyCloudAccountToState(updated, statusMessage = "Teyrin Free Starter is ready — start chatting right away.")
            } catch (err: Exception) {
                if (cloudAccountGeneration.get() != startedGen) return@launch
                _uiState.update {
                    it.copy(
                        isPairingBusy = false,
                        errorMessage = err.message ?: "Could not enable Teyrin Free Starter.",
                    )
                }
            }
        }
    }

    fun activateCloudPlan(rawCode: String) {
        val clean = rawCode.trim()
        if (clean.isEmpty()) {
            _uiState.update { it.copy(errorMessage = "Enter your Teyrin activation code.") }
            return
        }
        scope.launch {
            val (startedGen, current) = synchronized(cloudStateLock) {
                cloudAccountGeneration.get() to credentialStore.loadCloudAccount()
            }
            _uiState.update { it.copy(isPairingBusy = true, errorMessage = null, statusMessage = null) }
            try {
                val licence = directAi.activatePlan(current.billingUrl, clean, current.deviceId)
                val claims = OkHttpDirectAiClient.parseLicenceClaims(licence)
                val updated = synchronized(cloudStateLock) {
                    if (cloudAccountGeneration.get() != startedGen) return@launch
                    val live = credentialStore.loadCloudAccount()
                    if (live.deviceId != current.deviceId) return@launch
                    val next = live.copy(
                        licenceToken = licence,
                        planId = claims?.plan,
                        planName = OkHttpDirectAiClient.planDisplayName(claims?.plan),
                        paidThroughMs = claims?.paidThrough,
                    )
                    credentialStore.saveCloudAccount(next)
                    next
                }
                applyCloudAccountToState(
                    updated,
                    statusMessage = "${updated.planName ?: "Teyrin Plan"} activated on this phone.",
                )
                if (updated.syncEnabled && !updated.recoveryKey.isNullOrBlank()) {
                    runCatching { syncCloudVaultInternal(silent = true) }
                }
            } catch (err: Exception) {
                if (cloudAccountGeneration.get() != startedGen) return@launch
                _uiState.update {
                    it.copy(
                        isPairingBusy = false,
                        errorMessage = err.message ?: "Could not activate that code.",
                    )
                }
            }
        }
    }

    fun saveDirectProviderKey(providerId: String, rawApiKey: String) {
        val normalizedProvider = providerId.trim().lowercase()
        val trimmedKey = rawApiKey.trim()
        if (normalizedProvider !in CloudSyncCrypto.ALLOWED_VAULT_PROVIDER_IDS) {
            _uiState.update { it.copy(errorMessage = "Unsupported AI provider.") }
            return
        }
        if (trimmedKey.length < 16 || trimmedKey.length > 2048) {
            _uiState.update { it.copy(errorMessage = "Enter a valid API key (at least 16 characters).") }
            return
        }
        val updated = synchronized(cloudStateLock) {
            val current = credentialStore.loadCloudAccount()
            val nowIso = Instant.now().toString()
            val nextKeys = current.providerApiKeys + (normalizedProvider to StoredProviderKeyV1(
                apiKey = trimmedKey,
                updatedAt = nowIso,
                source = "local",
            ))
            val next = current.copy(
                providerApiKeys = nextKeys,
                suppressedSyncedProviderDigests = current.suppressedSyncedProviderDigests - normalizedProvider,
            )
            credentialStore.saveCloudAccount(next)
            next
        }
        applyCloudAccountToState(
            updated,
            statusMessage = "Saved API key securely on this phone.",
        )
        if (updated.syncEnabled && updated.syncProviderKeys && !updated.recoveryKey.isNullOrBlank() && !updated.licenceToken.isNullOrBlank()) {
            scope.launch { runCatching { syncCloudVaultInternal(silent = true) } }
        }
    }

    fun removeDirectProviderKey(
        providerId: String,
        removeFromAllSyncedDevices: Boolean = false,
    ) {
        val normalized = providerId.trim().lowercase()
        val providerLabel = OkHttpDirectAiClient.providerDisplayName(normalized)
        var shouldSync = false
        val result: Pair<CloudAccountVaultV1, String> = synchronized(cloudStateLock) {
            val current = credentialStore.loadCloudAccount()
            val existing = current.providerApiKeys[normalized] ?: return
            val removedDigest = CloudSyncCrypto.sha256Hex(existing.apiKey)
            if (removeFromAllSyncedDevices && current.syncEnabled && current.syncProviderKeys && !current.recoveryKey.isNullOrBlank() && !current.licenceToken.isNullOrBlank()) {
                val id = "provider_key_$normalized"
                val recKey = "provider_key_vault:$id"
                val nextRev = (current.knownRecordRevisions[recKey] ?: 0) + 1
                val nowIso = Instant.now().toString()
                val payload = buildJsonObject {
                    put("schemaVersion", 1)
                    put("providerId", normalized)
                    put("deleted", true)
                    put("deletedAt", nowIso)
                    put("updatedAt", nowIso)
                }
                val tombstone = SyncPlaintextRecordDto(
                    deleted = true,
                    id = id,
                    kind = "provider_key_vault",
                    payload = payload,
                    revision = nextRev,
                    updatedAt = nowIso,
                )
                val updated = enqueueVaultPendingRecordLocked(
                    current.copy(
                        providerApiKeys = current.providerApiKeys - normalized,
                        suppressedSyncedProviderDigests = current.suppressedSyncedProviderDigests - normalized,
                    ),
                    tombstone,
                )
                credentialStore.saveCloudAccount(updated)
                shouldSync = true
                updated to "Removed $providerLabel API key from this phone and synced devices. Removing a key in Teyrin does not revoke it at your AI provider."
            } else {
                val updated = current.copy(
                    providerApiKeys = current.providerApiKeys - normalized,
                    knownSyncedProviderDigests = current.knownSyncedProviderDigests - normalized,
                    suppressedSyncedProviderDigests = current.suppressedSyncedProviderDigests + (normalized to removedDigest),
                )
                credentialStore.saveCloudAccount(updated)
                updated to "Removed $providerLabel API key from this phone only. Removing a key in Teyrin does not revoke it at your AI provider."
            }
        }
        applyCloudAccountToState(result.first, statusMessage = result.second)
        if (shouldSync) {
            scope.launch { runCatching { syncCloudVaultInternal(silent = true) } }
        }
    }

    /**
     * Unified vault transition shared by manual recovery-key entry and paired
     * computer handoff. Isolates any pending writes for the old vault under its
     * own namespaceId so they can never upload to the new vault yet recover cleanly
     * if returning to the old vault; wipes only cloud-origin history/synced keys
     * from the previous vault and preserves paired computer history intact.
     */
    private fun transitionCloudVaultLocked(
        current: CloudAccountVaultV1,
        rawRecoveryKey: String,
        resetKeySyncConsent: Boolean,
    ): CloudAccountVaultV1 {
        val newKeys = CloudSyncCrypto.deriveSyncKeys(rawRecoveryKey)
        val cleanKey = rawRecoveryKey.trim().uppercase().replace(Regex("""\s+"""), "")
        val oldNs = vaultNamespaceIdFor(current.recoveryKey)
        val switchingVault = oldNs != null && oldNs != newKeys.namespaceId
        var nextPendingByVault = current.pendingSyncByVault
        // Preserve any legacy unscoped pending records under the old vault namespace before switching.
        if (oldNs != null && current.pendingSyncRecords.isNotEmpty()) {
            val existingBucket = nextPendingByVault[oldNs].orEmpty().toMutableList()
            for (rec in current.pendingSyncRecords) {
                if (existingBucket.none { it.originAccountId == current.deviceId && it.record.kind == rec.kind && it.record.id == rec.id }) {
                    existingBucket.add(
                        ScopedPendingSyncRecordV1(
                            originAccountId = current.deviceId,
                            originVaultNamespaceId = oldNs,
                            record = rec,
                        ),
                    )
                }
            }
            nextPendingByVault = nextPendingByVault + (oldNs to existingBucket)
        }
        if (switchingVault) {
            cloudAccountGeneration.incrementAndGet()
            keySyncConsentGeneration.incrementAndGet()
            activeCloudSyncJob?.cancel()
            activeCloudSyncJob = null
            activeCloudSyncToken = null
            activeDirectCall?.cancel()
            activeDirectCall = null
            activeDirectJob?.cancel()
            activeDirectJob = null
            activeDirectRunId = null
            runCatching { cacheStore.clearComputerData(cloudScopeIdFor(current)) }
            runCatching { cacheStore.clearComputerData(LEGACY_STANDALONE_CLOUD_CACHE_ID) }
            cloudConversations = emptyList()
            cloudProjects = emptyList()
            sanitizeOpenChatAfterCloudChangeLocked(credentialStore.loadCredentials())
            _uiState.update { state ->
                state.copy(
                    conversations = computerConversations,
                    projects = computerProjects,
                )
            }
        }
        val keptKeys = if (switchingVault) {
            current.providerApiKeys.filterValues { it.source != "synced" }
        } else {
            current.providerApiKeys
        }
        return current.copy(
            recoveryKey = cleanKey,
            syncEnabled = true,
            syncCursor = 0L,
            syncProviderKeys = if (switchingVault || resetKeySyncConsent) false else current.syncProviderKeys,
            providerApiKeys = keptKeys,
            knownSyncedProviderDigests = if (switchingVault) emptyMap() else current.knownSyncedProviderDigests,
            suppressedSyncedProviderDigests = if (switchingVault) emptyMap() else current.suppressedSyncedProviderDigests,
            knownRecordRevisions = if (switchingVault) emptyMap() else current.knownRecordRevisions,
            pushedDigests = if (switchingVault) emptyMap() else current.pushedDigests,
            pendingSyncRecords = emptyList(),
            pendingSyncByVault = nextPendingByVault,
        )
    }

    fun connectCloudSyncVault(rawRecoveryKey: String) {
        scope.launch {
            _uiState.update { it.copy(cloudSyncBusy = true, errorMessage = null, statusMessage = null) }
            try {
                CloudSyncCrypto.deriveSyncKeys(rawRecoveryKey)
                val updated = synchronized(cloudStateLock) {
                    val current = credentialStore.loadCloudAccount()
                    val next = transitionCloudVaultLocked(current, rawRecoveryKey, resetKeySyncConsent = false)
                    credentialStore.saveCloudAccount(next)
                    next
                }
                applyCloudAccountToState(updated)
                if (!updated.licenceToken.isNullOrBlank()) {
                    syncCloudVaultInternal(silent = false)
                } else {
                    _uiState.update {
                        it.copy(
                            cloudSyncBusy = false,
                            statusMessage = "Recovery key saved. Activate your Cloud Sync, Plus or Pro plan to start syncing.",
                        )
                    }
                }
            } catch (err: Exception) {
                _uiState.update {
                    it.copy(
                        cloudSyncBusy = false,
                        errorMessage = err.message ?: "Check your Sync Recovery Key and try again.",
                    )
                }
            }
        }
    }

    fun setCloudSyncProviderKeys(enabled: Boolean) {
        val updated = synchronized(cloudStateLock) {
            // Immediately invalidate any in-flight key transfers from an older consent state.
            keySyncConsentGeneration.incrementAndGet()
            val current = credentialStore.loadCloudAccount()
            val activeNs = vaultNamespaceIdFor(current.recoveryKey)
            val updatedMap = if (!enabled && activeNs != null) {
                val filtered = current.pendingSyncByVault[activeNs].orEmpty()
                    .filterNot { it.record.kind == "provider_key_vault" }
                if (filtered.isEmpty()) current.pendingSyncByVault - activeNs
                else current.pendingSyncByVault + (activeNs to filtered)
            } else {
                current.pendingSyncByVault
            }
            val next = current.copy(
                syncProviderKeys = enabled,
                syncCursor = if (enabled && !current.syncProviderKeys) 0L else current.syncCursor,
                pendingSyncRecords = if (!enabled) {
                    current.pendingSyncRecords.filterNot { it.kind == "provider_key_vault" }
                } else {
                    current.pendingSyncRecords
                },
                pendingSyncByVault = updatedMap,
            )
            credentialStore.saveCloudAccount(next)
            if (enabled) {
                activeCloudSyncJob?.cancel()
                activeCloudSyncJob = null
                activeCloudSyncToken = null
            }
            next
        }
        applyCloudAccountToState(
            updated,
            statusMessage = if (enabled) {
                "Encrypted API Key Sync enabled on this phone."
            } else {
                "Encrypted API Key Sync turned off on this phone. Keys already saved stay local."
            },
        )
        if (enabled && updated.syncEnabled && !updated.recoveryKey.isNullOrBlank() && !updated.licenceToken.isNullOrBlank()) {
            syncCloudVaultNow(silent = false)
        }
    }

    fun syncCloudVaultNow(silent: Boolean = false) {
        val job = scope.launch {
            runCatching { syncCloudVaultInternal(silent = silent) }
        }
        synchronized(cloudStateLock) {
            activeCloudSyncJob = job
        }
    }

    fun importCloudFromPairedComputer() {
        val creds = credentialStore.loadCredentials()
        if (creds == null) {
            _uiState.update { it.copy(errorMessage = "Pair and connect to a computer first.") }
            return
        }
        val (startedGen, initialDeviceId) = synchronized(cloudStateLock) {
            cloudAccountGeneration.get() to credentialStore.loadCloudAccount().deviceId
        }
        scope.launch {
            _uiState.update {
                it.copy(
                    cloudSyncBusy = true,
                    errorMessage = null,
                    statusMessage = "Confirm on ${creds.hostName.ifBlank { "your computer" }} to import your plan and Cloud Sync…",
                )
            }
            try {
                val handoff = api.requestCloudSyncHandoff(creds)
                val billingTarget = synchronized(cloudStateLock) {
                    if (cloudAccountGeneration.get() != startedGen) return@launch
                    val cur = credentialStore.loadCloudAccount()
                    if (cur.deviceId != initialDeviceId) return@launch
                    handoff.billingUrl?.takeIf { it.isNotBlank() } ?: cur.billingUrl
                }
                val licence = if (!handoff.activationCode.isNullOrBlank()) {
                    directAi.activatePlan(billingTarget, handoff.activationCode, initialDeviceId)
                } else {
                    null
                }
                if (handoff.syncEnabled && !handoff.recoveryKey.isNullOrBlank()) {
                    CloudSyncCrypto.deriveSyncKeys(handoff.recoveryKey)
                }
                var computerHadKeySyncEnabled = false
                val updated = synchronized(cloudStateLock) {
                    if (cloudAccountGeneration.get() != startedGen) return@launch
                    var account = credentialStore.loadCloudAccount()
                    if (account.deviceId != initialDeviceId) return@launch
                    if (!handoff.billingUrl.isNullOrBlank()) {
                        account = account.copy(billingUrl = handoff.billingUrl)
                    }
                    if (!handoff.syncServiceUrl.isNullOrBlank()) {
                        account = account.copy(syncServiceUrl = handoff.syncServiceUrl)
                    }
                    if (licence != null) {
                        val claims = OkHttpDirectAiClient.parseLicenceClaims(licence)
                        account = account.copy(
                            licenceToken = licence,
                            planId = claims?.plan ?: handoff.planId,
                            planName = handoff.planName ?: OkHttpDirectAiClient.planDisplayName(claims?.plan),
                            paidThroughMs = claims?.paidThrough,
                        )
                    }
                    if (handoff.syncEnabled && !handoff.recoveryKey.isNullOrBlank()) {
                        computerHadKeySyncEnabled = handoff.syncProviderKeys
                        // P0: Never inherit the desktop's key-sync choice automatically and
                        // apply the exact same vault-transition isolation rules as manual entry.
                        account = transitionCloudVaultLocked(
                            current = account,
                            rawRecoveryKey = handoff.recoveryKey,
                            resetKeySyncConsent = true,
                        )
                    }
                    credentialStore.saveCloudAccount(account)
                    account
                }
                val afterGen = cloudAccountGeneration.get()
                applyCloudAccountToState(updated)
                if (updated.syncEnabled && !updated.recoveryKey.isNullOrBlank() && !updated.licenceToken.isNullOrBlank()) {
                    syncCloudVaultInternal(silent = false)
                } else {
                    _uiState.update {
                        it.copy(
                            cloudSyncBusy = false,
                            statusMessage = if (updated.hasAnyDirectAi()) {
                                "Imported from ${creds.hostName}. Cloud Chat is now ready even when your computer is off."
                            } else {
                                "No active Teyrin plan or Cloud Sync vault was found on ${creds.hostName}."
                            },
                        )
                    }
                }
                if (computerHadKeySyncEnabled && cloudAccountGeneration.get() == afterGen) {
                    _uiState.update { it.copy(pendingKeySyncConsentFromImport = true) }
                }
            } catch (err: Exception) {
                if (cloudAccountGeneration.get() == startedGen) {
                    _uiState.update {
                        it.copy(
                            cloudSyncBusy = false,
                            errorMessage = err.message ?: "Could not import Cloud Chat & Sync from your computer.",
                        )
                    }
                }
            }
        }
    }

    fun resolveImportedKeySyncConsent(accept: Boolean) {
        _uiState.update { it.copy(pendingKeySyncConsentFromImport = false) }
        if (accept) {
            setCloudSyncProviderKeys(true)
        } else {
            val current = credentialStore.loadCloudAccount()
            if (current.syncProviderKeys) {
                credentialStore.saveCloudAccount(current.copy(syncProviderKeys = false))
            }
            _uiState.update {
                it.copy(
                    cloudSyncProviderKeys = false,
                    statusMessage = "Keeping chats only on this phone — AI model API keys were not imported.",
                )
            }
        }
    }

    fun dismissRouteSwitchPrompt() {
        val pending = _uiState.value.pendingRouteSwitchPrompt ?: return
        _uiState.update { state ->
            state.copy(
                pendingRouteSwitchPrompt = null,
                restorableDraft = pending.prompt.takeIf { it.isNotBlank() } ?: state.restorableDraft,
            )
        }
    }

    fun resolveRouteSwitchPrompt(confirmSwitch: Boolean) {
        val pending = _uiState.value.pendingRouteSwitchPrompt ?: return
        _uiState.update { it.copy(pendingRouteSwitchPrompt = null) }
        if (!confirmSwitch) {
            _uiState.update { state ->
                state.copy(
                    restorableDraft = pending.prompt.takeIf { it.isNotBlank() } ?: state.restorableDraft,
                )
            }
            return
        }
        setSelectedModel(pending.fallbackModelValue)
        val cloud = credentialStore.loadCloudAccount()
        sendDirectCloudChat(pending.prompt, _uiState.value, cloud)
    }

    fun signOutCloudAccount() {
        val (fresh, creds, rebuiltConvs, rebuiltProjs) = synchronized(cloudStateLock) {
            val previous = credentialStore.loadCloudAccount()
            cloudAccountGeneration.incrementAndGet()
            keySyncConsentGeneration.incrementAndGet()
            activeCloudSyncJob?.cancel()
            activeCloudSyncJob = null
            activeCloudSyncToken = null
            activeDirectCall?.cancel()
            activeDirectCall = null
            activeDirectJob?.cancel()
            activeDirectJob = null
            activeDirectRunId = null
            // Clear ONLY this cloud identity's local snapshots, conversation details & legacy shared scope,
            // preserving any independently paired computer's local cache intact.
            runCatching { cacheStore.clearComputerData(cloudScopeIdFor(previous)) }
            runCatching { cacheStore.clearComputerData(LEGACY_STANDALONE_CLOUD_CACHE_ID) }
            cloudConversations = emptyList()
            cloudProjects = emptyList()
            credentialStore.clearCloudAccount()
            val freshAcct = credentialStore.loadCloudAccount()
            val liveCreds = credentialStore.loadCredentials()
            // Rebuild computer-only baseline strictly from paired computer cache if paired.
            if (liveCreds != null && computerConversations.isEmpty()) {
                val compSnap = runCatching { cacheStore.loadSnapshotForComputer(liveCreds.deviceId) }.getOrNull()
                if (compSnap != null) {
                    computerConversations = compSnap.conversations
                    computerProjects = compSnap.projects
                }
            }
            Quadruple(freshAcct, liveCreds, computerConversations, computerProjects)
        }
        if (creds == null) {
            _uiState.update {
                CompanionUiState(
                    connectionState = ConnectionState.UNPAIRED,
                    preferences = it.preferences,
                    activeSendDestinationLabel = "No destination connected",
                    statusMessage = "Signed out of Cloud Chat & Sync on this phone.",
                )
            }
        } else {
            synchronized(cloudStateLock) {
                sanitizeOpenChatAfterCloudChangeLocked(creds)
            }
            _uiState.update { state ->
                state.copy(
                    conversations = rebuiltConvs,
                    projects = rebuiltProjs,
                    cloudSyncBusy = false,
                    pendingKeySyncConsentFromImport = false,
                )
            }
            applyCloudAccountToState(fresh, statusMessage = "Cleared Cloud Chat & Sync on this phone.")
        }
    }

    private fun sanitizeOpenChatAfterCloudChangeLocked(liveCreds: CompanionCredentials?) {
        val compSummaryById = computerConversations.associateBy { it.id }
        val activeHostId = liveCreds?.deviceId
        val hostLabel = liveCreds?.hostName?.ifBlank { "your computer" } ?: "your computer"
        _uiState.update { state ->
            val openId = state.activeConversationId
            if (openId == null) {
                return@update state.copy(
                    pendingRouteSwitchPrompt = null,
                    pendingOfflineCodePrompt = null,
                )
            }
            val compSummary = compSummaryById[openId]
            if (compSummary == null) {
                return@update state.copy(
                    activeConversationId = null,
                    activeConversationTitle = "New chat",
                    activeMessages = emptyList(),
                    activeMessageOrigins = emptyMap(),
                    activeTranscriptReconnectPrompt = null,
                    activeRunId = null,
                    pendingRouteSwitchPrompt = null,
                    pendingOfflineCodePrompt = null,
                )
            }
            val expectedComputer = activeHostId?.let { TranscriptOrigin.Computer(it) }
            val allConfirmedForActiveComputer = expectedComputer != null &&
                state.activeMessages.isNotEmpty() &&
                state.activeMessages.all { state.activeMessageOrigins[it.id] == expectedComputer }
            if (allConfirmedForActiveComputer) {
                return@update state.copy(
                    pendingRouteSwitchPrompt = null,
                    pendingOfflineCodePrompt = null,
                )
            }
            val compDetail = liveCreds?.let { cacheStore.loadConversationForComputer(it.deviceId, openId) }
            val keptComputer = if (expectedComputer != null) {
                state.activeMessages.filter { state.activeMessageOrigins[it.id] == expectedComputer }
            } else {
                emptyList()
            }
            when {
                compDetail != null && expectedComputer != null && compDetail.messages.isNotEmpty() -> {
                    val knownIds = compDetail.messages.mapTo(mutableSetOf()) { it.id }
                    val merged = compDetail.messages + keptComputer.filterNot { it.id in knownIds }
                    state.copy(
                        activeConversationTitle = compSummary.title,
                        activeMessages = merged,
                        activeMessageOrigins = stampedOrigins(merged, expectedComputer),
                        activeTranscriptReconnectPrompt = null,
                        activeRunId = null,
                        pendingRouteSwitchPrompt = null,
                        pendingOfflineCodePrompt = null,
                    )
                }
                expectedComputer != null && keptComputer.isNotEmpty() -> {
                    state.copy(
                        activeConversationTitle = compSummary.title,
                        activeMessages = keptComputer,
                        activeMessageOrigins = stampedOrigins(keptComputer, expectedComputer),
                        activeTranscriptReconnectPrompt = null,
                        pendingRouteSwitchPrompt = null,
                        pendingOfflineCodePrompt = null,
                    )
                }
                else -> {
                    state.copy(
                        activeConversationTitle = compSummary.title,
                        activeMessages = emptyList(),
                        activeMessageOrigins = emptyMap(),
                        activeTranscriptReconnectPrompt = "Reconnect to $hostLabel to load messages.",
                        activeRunId = null,
                        pendingRouteSwitchPrompt = null,
                        pendingOfflineCodePrompt = null,
                    )
                }
            }
        }
    }

    private fun verifiedDirectSendMessagesLocked(
        stateSnapshot: CompanionUiState,
        account: CloudAccountVaultV1,
        creds: CompanionCredentials?,
    ): Pair<List<ChatMessageDto>, Map<String, TranscriptOrigin>> {
        val currentNs = vaultNamespaceIdFor(account.recoveryKey)
        val kept = stateSnapshot.activeMessages.filter { msg ->
            when (val origin = stateSnapshot.activeMessageOrigins[msg.id]) {
                null, TranscriptOrigin.Empty, TranscriptOrigin.Demo -> false
                is TranscriptOrigin.Computer -> creds != null && origin.hostId == creds.deviceId
                is TranscriptOrigin.Cloud -> origin.accountId == account.deviceId && origin.vaultNamespaceId == currentNs
            }
        }
        val keptOrigins = pruneOrigins(kept, stateSnapshot.activeMessageOrigins)
        return kept to keptOrigins
    }

    private data class Quadruple<A, B, C, D>(val first: A, val second: B, val third: C, val fourth: D)

    private fun applyCloudAccountToState(
        account: CloudAccountVaultV1,
        statusMessage: String? = null,
    ) {
        val creds = credentialStore.loadCredentials()
        val directModels = buildDirectModelsForAccount(account)
        val hasDirectAi = account.hasAnyDirectAi()
        _uiState.update { state ->
            val computerModels = state.models.filterNot { it.value.startsWith(OkHttpDirectAiClient.DIRECT_MODEL_PREFIX) }
            val mergedModels = if (creds == null) directModels else (computerModels + directModels).distinctBy { it.value }
            val nextSelected = if (state.selectedModelValue == "auto" && creds == null && directModels.isNotEmpty()) {
                directModels.first().value
            } else {
                state.selectedModelValue
            }
            val computerOnline = creds != null && state.connectionState == ConnectionState.CONNECTED
            val resolvedHost = if (creds == null && hasDirectAi) "Teyrin Cloud" else state.hostName
            state.copy(
                isPairingBusy = false,
                isStandaloneCloudMode = creds == null && hasDirectAi,
                cloudChatActive = hasDirectAi && (creds == null || account.preferCloudChat || !computerOnline),
                preferCloudChat = account.preferCloudChat,
                hostName = resolvedHost,
                models = mergedModels,
                directModels = directModels,
                selectedModelValue = nextSelected,
                cloudPlanId = account.planId,
                cloudPlanName = account.planName,
                freeStarterEnabled = account.freePassEnabled,
                cloudSyncEnabled = account.syncEnabled && !account.recoveryKey.isNullOrBlank(),
                cloudSyncProviderKeys = account.syncProviderKeys,
                cloudSyncLastSyncedAt = account.lastSyncedAt,
                configuredDirectProviders = account.providerApiKeys.keys.sorted(),
                activeSendDestinationLabel = computeSendDestinationLabel(
                    isIncognito = state.isIncognito,
                    hostName = resolvedHost,
                    connectionState = state.connectionState,
                    creds = creds,
                    preferCloudChat = account.preferCloudChat,
                    selectedModelValue = nextSelected,
                    account = account,
                ),
                statusMessage = statusMessage ?: state.statusMessage,
                errorMessage = null,
            )
        }
    }

    private fun computeSendDestinationLabel(
        isIncognito: Boolean,
        hostName: String,
        connectionState: ConnectionState,
        creds: CompanionCredentials?,
        preferCloudChat: Boolean,
        selectedModelValue: String,
        account: CloudAccountVaultV1,
    ): String {
        val cleanHost = hostName.ifBlank { "this computer" }
        if (isIncognito) return "Incognito · On $cleanHost"
        val computerOnline = creds != null && connectionState == ConnectionState.CONNECTED
        val canUseCloudChat = account.hasAnyDirectAi()
        if (canUseCloudChat && (creds == null || preferCloudChat || !computerOnline)) {
            val exact = if (selectedModelValue.isBlank() || selectedModelValue == "auto") {
                pickDefaultDirectRoute(account)
            } else {
                resolveExactDirectRoute(selectedModelValue, account)
            }
            if (exact == null) {
                return "Cloud · Choose an available model"
            }
            val (providerId, modelId, _) = exact
            val modelOption = buildDirectModelsForAccount(account).firstOrNull {
                it.value == "${OkHttpDirectAiClient.DIRECT_MODEL_PREFIX}$providerId:$modelId"
            }
            val providerName = modelOption?.provider ?: OkHttpDirectAiClient.providerDisplayName(providerId)
            val modelName = modelOption?.label ?: modelId
            val caps = OkHttpDirectAiClient.directRouteCapabilities(providerId, modelId)
            val suffix = if (caps.supportsAttachments) "" else " · Text only"
            return "Cloud · $providerName ($modelName)$suffix"
        }
        if (computerOnline) return "On $cleanHost"
        if (creds != null) return "Queued for $cleanHost (offline)"
        return "No destination connected"
    }

    private fun resolveExactDirectRoute(
        selectedModelValue: String,
        account: CloudAccountVaultV1,
    ): Triple<String, String, String>? {
        val parsed = OkHttpDirectAiClient.parseDirectModelValue(selectedModelValue) ?: return null
        val (providerId, modelId) = parsed
        val token = resolveDirectToken(providerId, modelId, account) ?: return null
        return Triple(providerId, modelId, token)
    }

    private fun pickDefaultDirectRoute(
        account: CloudAccountVaultV1,
    ): Triple<String, String, String>? {
        val available = buildDirectModelsForAccount(account)
        for (option in available) {
            val p = OkHttpDirectAiClient.parseDirectModelValue(option.value) ?: continue
            val token = resolveDirectToken(p.first, p.second, account)
            if (token != null) return Triple(p.first, p.second, token)
        }
        return null
    }

    private fun pickDirectRoute(
        selectedModelValue: String,
        account: CloudAccountVaultV1,
    ): Triple<String, String, String>? {
        if (selectedModelValue.isBlank() || selectedModelValue == "auto") {
            return pickDefaultDirectRoute(account)
        }
        return resolveExactDirectRoute(selectedModelValue, account)
    }

    private fun resolveDirectToken(
        providerId: String,
        modelId: String,
        account: CloudAccountVaultV1,
    ): String? {
        if (providerId == "teyrin") {
            if (!account.licenceToken.isNullOrBlank()) {
                if (modelId == "nemotron-3.5-lightning-free" || account.planId in setOf("professional", "pro", "business")) {
                    return account.licenceToken
                }
            }
            if (modelId == "nemotron-3.5-lightning-free" && account.freePassEnabled && !account.freePassToken.isNullOrBlank()) {
                return account.freePassToken
            }
            return null
        }
        return account.providerApiKeys[providerId]?.apiKey
    }

    private fun sendDirectCloudChat(
        effectivePrompt: String,
        stateSnapshot: CompanionUiState,
        account: CloudAccountVaultV1,
    ) {
        val route = pickDirectRoute(stateSnapshot.selectedModelValue, account)
        if (route == null) {
            // P1: Never silently switch a manually chosen provider/model to a different provider.
            if (stateSnapshot.selectedModelValue.isNotBlank() && stateSnapshot.selectedModelValue != "auto") {
                val fallback = pickDefaultDirectRoute(account)
                if (fallback != null) {
                    val (fbProvider, fbModel, _) = fallback
                    val fbValue = "${OkHttpDirectAiClient.DIRECT_MODEL_PREFIX}$fbProvider:$fbModel"
                    val fbOption = buildDirectModelsForAccount(account).firstOrNull { it.value == fbValue }
                    val fbLabel = if (fbOption != null) {
                        "${fbOption.provider} · ${fbOption.label}"
                    } else {
                        "${OkHttpDirectAiClient.providerDisplayName(fbProvider)} · $fbModel"
                    }
                    val requestedLabel = stateSnapshot.models
                        .firstOrNull { it.value == stateSnapshot.selectedModelValue }
                        ?.label
                        ?: stateSnapshot.selectedModelValue.removePrefix(OkHttpDirectAiClient.DIRECT_MODEL_PREFIX)
                    _uiState.update {
                        it.copy(
                            pendingRouteSwitchPrompt = PendingRouteSwitchPrompt(
                                prompt = effectivePrompt,
                                requestedModelLabel = requestedLabel,
                                fallbackModelValue = fbValue,
                                fallbackModelLabel = fbLabel,
                                hasPriorHistory = stateSnapshot.activeMessages.isNotEmpty(),
                            ),
                        )
                    }
                    return
                }
            }
            _uiState.update {
                it.copy(
                    restorableDraft = effectivePrompt.takeIf { p -> p.isNotBlank() } ?: it.restorableDraft,
                    errorMessage = "No direct AI model is ready yet. Activate a Teyrin plan, enable Free Starter, or add an API key in Settings.",
                )
            }
            return
        }
        val (providerId, modelId, authToken) = route
        val caps = OkHttpDirectAiClient.directRouteCapabilities(providerId, modelId)
        if (stateSnapshot.pendingAttachments.isNotEmpty() && !caps.supportsAttachments) {
            _uiState.update {
                it.copy(
                    restorableDraft = effectivePrompt.takeIf { p -> p.isNotBlank() } ?: it.restorableDraft,
                    errorMessage = "This chat supports text only. Remove the attached file or connect to your computer to send files.",
                )
            }
            return
        }
        val convId = stateSnapshot.activeConversationId ?: "cloud_${UUID.randomUUID()}"
        val runId = "direct_${UUID.randomUUID()}"
        val nowIso = Instant.now().toString()
        val userMsg = ChatMessageDto(
            id = "u_${UUID.randomUUID()}",
            role = "user",
            content = effectivePrompt,
            createdAt = nowIso,
        )
        val assistantMsgId = "stream-$runId"
        val placeholderAssistant = ChatMessageDto(
            id = assistantMsgId,
            role = "assistant",
            content = "",
            createdAt = nowIso,
            modelLabel = modelId,
        )
        val nextTitle = if (stateSnapshot.activeConversationId == null || stateSnapshot.activeConversationTitle == "New chat") {
            effectivePrompt.lineSequence().firstOrNull()?.trim()?.take(48).orEmpty().ifBlank { "New chat" }
        } else {
            stateSnapshot.activeConversationTitle
        }
        val startedAccountGen = cloudAccountGeneration.get()
        val startedDeviceId = account.deviceId
        val startedVaultNs = vaultNamespaceIdFor(account.recoveryKey)
        val creds = credentialStore.loadCredentials()
        // Direct Cloud Chat always persists strictly to this cloud identity's scope (never the paired computer's scope).
        val startedCloudScopeId = cloudScopeIdFor(account)
        val (confirmedBaseMessages, confirmedBaseOrigins) = synchronized(cloudStateLock) {
            verifiedDirectSendMessagesLocked(stateSnapshot, account, creds)
        }
        val historyTurns = confirmedBaseMessages
            .filter { it.role == "user" || it.role == "assistant" }
            .filter { it.content.isNotBlank() }
            .map { DirectChatTurn(role = it.role, content = stripCitationMarkers(it.content)) } +
            DirectChatTurn(role = "user", content = effectivePrompt)

        val cloudOrigin = TranscriptOrigin.Cloud(startedDeviceId, startedVaultNs)
        activeDirectRunId = runId
        _uiState.update { state ->
            val nextMessages = confirmedBaseMessages + userMsg + placeholderAssistant
            val nextOrigins = confirmedBaseOrigins + mapOf(
                userMsg.id to cloudOrigin,
                placeholderAssistant.id to cloudOrigin,
            )
            state.copy(
                activeConversationId = convId,
                activeConversationTitle = nextTitle,
                activeMessages = nextMessages,
                activeMessageOrigins = nextOrigins,
                activeTranscriptReconnectPrompt = null,
                activeRunId = runId,
                cloudChatActive = true,
                errorMessage = null,
                statusMessage = null,
            )
        }

        activeDirectJob = scope.launch {
            try {
                val systemParts = mutableListOf(
                    "You are Teyrin running in direct mobile Cloud Chat (no live web search or local file tools in this mode). Answer clearly and concisely, do not claim to have searched the web, and never emit [[cite:...]] or [source] markers.",
                )
                if (stateSnapshot.preferences.locationSharingEnabled && !stateSnapshot.isIncognito) {
                    val approx = runCatching { locationSource?.readApproximateLocation() }.getOrNull()
                    if (approx != null) {
                        _uiState.update { it.copy(approximateLocationPreview = approx.displaySummary()) }
                        systemParts.add(approx.toPromptContextLine())
                    }
                }
                val finalReply = stripCitationMarkers(
                    directAi.streamReply(
                        providerId = providerId,
                        modelId = modelId,
                        messages = historyTurns,
                        systemPrompt = systemParts.joinToString("\n"),
                        billingUrl = account.billingUrl,
                        authToken = authToken,
                        onCallCreated = { call -> activeDirectCall = call },
                        onDelta = { delta ->
                            if (cloudAccountGeneration.get() != startedAccountGen) return@streamReply
                            val cleanDelta = stripCitationMarkers(delta)
                            _uiState.update { state ->
                                if (state.activeConversationId != convId) return@update state
                                val updatedMessages = state.activeMessages.map { msg ->
                                    if (msg.id == assistantMsgId) msg.copy(content = msg.content + cleanDelta) else msg
                                }
                                state.copy(activeMessages = updatedMessages)
                            }
                        },
                    ),
                )
                activeDirectCall = null
                activeDirectJob = null
                activeDirectRunId = null
                val stillValid = synchronized(cloudStateLock) {
                    cloudAccountGeneration.get() == startedAccountGen &&
                        credentialStore.loadCloudAccount().deviceId == startedDeviceId
                }
                if (!stillValid) return@launch
                val doneIso = Instant.now().toString()
                val finalAssistantMsg = ChatMessageDto(
                    id = "a_${UUID.randomUUID()}",
                    role = "assistant",
                    content = finalReply,
                    createdAt = doneIso,
                    modelLabel = modelId,
                )
                val existingSummary = _uiState.value.conversations.find { it.id == convId }
                val preservedPinned = existingSummary?.pinned == true
                val preservedArchived = existingSummary?.archived == true
                val preservedProjectId = existingSummary?.projectId
                    ?: _uiState.value.activeProjectId.takeUnless { it == "workspace_root" }
                var savedMessages: List<ChatMessageDto> = emptyList()
                _uiState.update { state ->
                    val replaced = if (state.activeConversationId == convId) {
                        state.activeMessages.map { msg -> if (msg.id == assistantMsgId) finalAssistantMsg else msg }
                    } else {
                        state.activeMessages
                    }
                    savedMessages = replaced
                    val summary = ConversationSummaryDto(
                        id = convId,
                        title = nextTitle,
                        updatedAt = doneIso,
                        pinned = preservedPinned,
                        archived = preservedArchived,
                        projectId = preservedProjectId,
                        preview = finalReply.take(120),
                    )
                    val nextConversations = listOf(summary) + state.conversations.filterNot { it.id == convId }
                    val nextOrigins = if (state.activeConversationId == convId) {
                        pruneOrigins(replaced, (state.activeMessageOrigins - assistantMsgId) + (finalAssistantMsg.id to cloudOrigin))
                    } else {
                        state.activeMessageOrigins
                    }
                    state.copy(
                        activeMessages = replaced,
                        activeMessageOrigins = nextOrigins,
                        activeRunId = null,
                        conversations = nextConversations,
                    )
                }
                val detail = ConversationDetailDto(
                    id = convId,
                    title = nextTitle,
                    updatedAt = doneIso,
                    pinned = preservedPinned,
                    archived = preservedArchived,
                    projectId = preservedProjectId,
                    messages = savedMessages,
                )
                val latestAccount = synchronized(cloudStateLock) {
                    if (cloudAccountGeneration.get() != startedAccountGen) return@launch
                    val live = credentialStore.loadCloudAccount()
                    if (live.deviceId != startedDeviceId) return@launch
                    val cloudSummary = ConversationSummaryDto(
                        id = convId,
                        title = nextTitle,
                        updatedAt = doneIso,
                        pinned = preservedPinned,
                        archived = preservedArchived,
                        projectId = preservedProjectId,
                        preview = finalReply.take(120),
                    )
                    cloudConversations = listOf(cloudSummary) + cloudConversations.filterNot { it.id == convId }
                    cacheStore.saveConversationForComputer(startedCloudScopeId, detail)
                    persistCloudSnapshotLocked(startedCloudScopeId)
                    live
                }
                if (_uiState.value.preferences.backgroundAlertsEnabled) {
                    notifications?.onCloudReplyReady(convId)
                }
                // Automatically push the encrypted conversation to Cloud Sync so Mac/Windows receive it.
                if (latestAccount.syncEnabled && !latestAccount.recoveryKey.isNullOrBlank() && !latestAccount.licenceToken.isNullOrBlank()) {
                    runCatching {
                        pushSingleCloudConversation(
                            latestAccount,
                            detail,
                            expectedAccountId = startedDeviceId,
                            expectedVaultNamespaceId = startedVaultNs,
                        )
                    }
                }
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                activeDirectCall = null
                activeDirectJob = null
                activeDirectRunId = null
                if (cloudAccountGeneration.get() == startedAccountGen) {
                    _uiState.update { state ->
                        val cleaned = state.activeMessages.filterNot { it.id == assistantMsgId && it.content.isBlank() }
                        state.copy(
                            activeMessages = cleaned,
                            activeMessageOrigins = pruneOrigins(cleaned, state.activeMessageOrigins),
                            activeRunId = null,
                        )
                    }
                }
                throw cancelled
            } catch (err: Exception) {
                activeDirectCall = null
                activeDirectJob = null
                activeDirectRunId = null
                if (cloudAccountGeneration.get() == startedAccountGen) {
                    _uiState.update { state ->
                        val cleaned = state.activeMessages.filterNot { it.id == assistantMsgId && it.content.isBlank() }
                        state.copy(
                            activeMessages = cleaned,
                            activeMessageOrigins = pruneOrigins(cleaned, state.activeMessageOrigins),
                            activeRunId = null,
                            errorMessage = err.message ?: "Cloud Chat request failed.",
                        )
                    }
                }
            }
        }
    }

    private fun persistCloudSnapshotLocked(cloudScopeId: String) {
        val state = _uiState.value
        val existing = cacheStore.loadSnapshotForComputer(cloudScopeId) ?: CachedSnapshot(hostName = "Teyrin Cloud")
        cacheStore.saveSnapshotForComputer(
            cloudScopeId,
            existing.copy(
                hostName = "Teyrin Cloud",
                conversations = cloudConversations,
                projects = cloudProjects,
                activeProjectId = state.activeProjectId,
                models = state.directModels,
                lastUpdatedAt = Instant.now().toString(),
                computerId = cloudScopeId,
            ),
        )
    }

    private fun enqueueVaultPendingRecordLocked(
        account: CloudAccountVaultV1,
        record: SyncPlaintextRecordDto,
    ): CloudAccountVaultV1 {
        val ns = vaultNamespaceIdFor(account.recoveryKey) ?: return account
        val existingBucket = account.pendingSyncByVault[ns].orEmpty()
        val nextBucket = existingBucket.filterNot {
            it.originAccountId == account.deviceId && it.record.kind == record.kind && it.record.id == record.id
        } + ScopedPendingSyncRecordV1(
            originAccountId = account.deviceId,
            originVaultNamespaceId = ns,
            record = record,
        )
        return account.copy(
            pendingSyncRecords = emptyList(),
            pendingSyncByVault = account.pendingSyncByVault + (ns to nextBucket),
        )
    }

    internal fun validatePendingBatch(
        entries: List<ScopedPendingSyncRecordV1>,
        expectedNamespaceId: String,
        expectedAccountId: String,
    ): List<SyncPlaintextRecordDto> {
        for (entry in entries) {
            if (entry.originVaultNamespaceId != expectedNamespaceId || entry.originAccountId != expectedAccountId) {
                throw IllegalStateException("Refused to upload a queued sync edit belonging to a different account or vault.")
            }
        }
        return entries.map { it.record }
    }

    private suspend fun flushPendingRecordsChecked(
        startedAccountGen: Long,
        startedKeyConsentGen: Long,
        startedDeviceId: String,
        startedRecoveryKey: String,
        keys: DerivedSyncKeys,
        deviceName: String,
    ): CloudAccountVaultV1? {
        val (accountSnapshot, batch) = synchronized(cloudStateLock) {
            val live = liveValidCloudAccountLocked(startedAccountGen, startedDeviceId, startedRecoveryKey)
                ?: return null
            val keySyncAllowed = isKeySyncStillAllowedLocked(startedAccountGen, startedKeyConsentGen, live)
            val scopedEntries = live.pendingSyncByVault[keys.namespaceId].orEmpty()
                .filter {
                    it.originVaultNamespaceId == keys.namespaceId &&
                        it.originAccountId == live.deviceId &&
                        (keySyncAllowed || it.record.kind != "provider_key_vault")
                }
            val validated = validatePendingBatch(scopedEntries, keys.namespaceId, live.deviceId)
            live to validated
        }
        if (batch.isEmpty()) return accountSnapshot
        val token = accountSnapshot.licenceToken ?: return null
        val res = cloudSyncApi.push(accountSnapshot.syncServiceUrl, token, deviceName, keys, batch)
        val skipped = res.skippedIds.toSet()
        val sentSignatures = batch.mapTo(mutableSetOf()) { Triple(it.kind, it.id, it.revision) }
        return synchronized(cloudStateLock) {
            val live = liveValidCloudAccountLocked(startedAccountGen, startedDeviceId, startedRecoveryKey)
                ?: return null
            val revisions = live.knownRecordRevisions.toMutableMap()
            val pushedDigests = live.pushedDigests.toMutableMap()
            val knownProviderDigests = live.knownSyncedProviderDigests.toMutableMap()
            val keySyncAllowed = isKeySyncStillAllowedLocked(startedAccountGen, startedKeyConsentGen, live)
            for (rec in batch) {
                if (rec.id in skipped) continue
                val recKey = "${rec.kind}:${rec.id}"
                revisions[recKey] = maxOf(revisions[recKey] ?: 0, rec.revision)
                pushedDigests[recKey] = CloudSyncCrypto.sha256Hex(rec.payload.toString())
                if (rec.kind == "provider_key_vault" && keySyncAllowed) {
                    val pid = (rec.payload["providerId"] as? JsonPrimitive)?.contentOrNull
                    if (pid != null) {
                        if (rec.deleted == true) {
                            knownProviderDigests.remove(pid)
                        } else {
                            val apiKey = (rec.payload["apiKey"] as? JsonPrimitive)?.contentOrNull
                            if (apiKey != null) knownProviderDigests[pid] = CloudSyncCrypto.sha256Hex(apiKey)
                        }
                    }
                }
            }
            val remainingInVault = live.pendingSyncByVault[keys.namespaceId].orEmpty().filterNot { entry ->
                entry.originAccountId == live.deviceId &&
                    entry.originVaultNamespaceId == keys.namespaceId &&
                    Triple(entry.record.kind, entry.record.id, entry.record.revision) in sentSignatures
            }
            val nextPendingByVault = if (remainingInVault.isEmpty()) {
                live.pendingSyncByVault - keys.namespaceId
            } else {
                live.pendingSyncByVault + (keys.namespaceId to remainingInVault)
            }
            val updated = live.copy(
                knownRecordRevisions = revisions,
                pushedDigests = pushedDigests,
                knownSyncedProviderDigests = knownProviderDigests,
                pendingSyncRecords = emptyList(),
                pendingSyncByVault = nextPendingByVault,
                lastSyncedAt = Instant.now().toString(),
            )
            credentialStore.saveCloudAccount(updated)
            updated
        }
    }

    private suspend fun pushSingleCloudConversation(
        account: CloudAccountVaultV1,
        detail: ConversationDetailDto,
        expectedAccountId: String? = null,
        expectedVaultNamespaceId: String? = null,
    ) {
        val setup = synchronized(cloudStateLock) {
            val startedGen = cloudAccountGeneration.get()
            val startedKeyGen = keySyncConsentGeneration.get()
            val latest = credentialStore.loadCloudAccount()
            val key = latest.recoveryKey ?: return
            val token = latest.licenceToken ?: return
            if (!latest.syncEnabled || key.isBlank() || token.isBlank()) return
            if (expectedAccountId != null && latest.deviceId != expectedAccountId) return
            if (expectedVaultNamespaceId != null && vaultNamespaceIdFor(key) != expectedVaultNamespaceId) return
            val recordKey = "conversation_delta:${detail.id}"
            val nextRev = (latest.knownRecordRevisions[recordKey] ?: 0) + 1
            val payload = buildJsonObject {
                put("title", detail.title)
                put("pinned", detail.pinned)
                put("archived", detail.archived)
                put("projectId", detail.projectId)
                put(
                    "messages",
                    buildJsonArray {
                        detail.messages.filter { it.role == "user" || it.role == "assistant" }.forEach { msg ->
                            add(
                                buildJsonObject {
                                    put("role", msg.role)
                                    put("content", msg.content)
                                },
                            )
                        }
                    },
                )
            }
            val rec = SyncPlaintextRecordDto(
                id = detail.id,
                kind = "conversation_delta",
                payload = payload,
                revision = nextRev,
                updatedAt = detail.updatedAt,
            )
            val queuedAccount = enqueueVaultPendingRecordLocked(latest, rec)
            credentialStore.saveCloudAccount(queuedAccount)
            Triple(startedGen, startedKeyGen, Triple(queuedAccount.deviceId, key, CloudSyncCrypto.deriveSyncKeys(key)))
        }
        val (startedGen, startedKeyGen, meta) = setup
        val (deviceId, key, keys) = meta
        val deviceName = "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}".trim().ifBlank { "Android Phone" }
        val flushed = flushPendingRecordsChecked(startedGen, startedKeyGen, deviceId, key, keys, deviceName) ?: return
        applyCloudAccountToState(flushed)
    }

    private suspend fun pushCloudConversationDeletion(
        account: CloudAccountVaultV1,
        conversationId: String,
    ) {
        val setup = synchronized(cloudStateLock) {
            val startedGen = cloudAccountGeneration.get()
            val startedKeyGen = keySyncConsentGeneration.get()
            val latest = credentialStore.loadCloudAccount()
            val key = latest.recoveryKey ?: return
            val token = latest.licenceToken ?: return
            if (!latest.syncEnabled || key.isBlank() || token.isBlank()) return
            val recordKey = "conversation_delta:$conversationId"
            val nextRev = (latest.knownRecordRevisions[recordKey] ?: 0) + 1
            val nowIso = Instant.now().toString()
            val payload = buildJsonObject {
                put("deleted", true)
                put("deletedAt", nowIso)
            }
            val rec = SyncPlaintextRecordDto(
                deleted = true,
                id = conversationId,
                kind = "conversation_delta",
                payload = payload,
                revision = nextRev,
                updatedAt = nowIso,
            )
            val queuedAccount = enqueueVaultPendingRecordLocked(latest, rec)
            credentialStore.saveCloudAccount(queuedAccount)
            Triple(startedGen, startedKeyGen, Triple(queuedAccount.deviceId, key, CloudSyncCrypto.deriveSyncKeys(key)))
        }
        val (startedGen, startedKeyGen, meta) = setup
        val (deviceId, key, keys) = meta
        val deviceName = "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}".trim().ifBlank { "Android Phone" }
        val flushed = flushPendingRecordsChecked(startedGen, startedKeyGen, deviceId, key, keys, deviceName) ?: return
        applyCloudAccountToState(flushed)
    }

    private suspend fun syncCloudVaultInternal(silent: Boolean) {
        val syncToken = UUID.randomUUID().toString()
        val snapshot = synchronized(cloudStateLock) {
            val acct = credentialStore.loadCloudAccount()
            val key = acct.recoveryKey
            val token = acct.licenceToken
            if (!acct.syncEnabled || key.isNullOrBlank() || token.isNullOrBlank()) {
                if (!silent) {
                    _uiState.update {
                        it.copy(
                            cloudSyncBusy = false,
                            errorMessage = "Activate your Cloud Sync, Plus or Pro plan and enter your recovery key first.",
                        )
                    }
                }
                return
            }
            activeCloudSyncToken = syncToken
            Triple(
                cloudAccountGeneration.get(),
                keySyncConsentGeneration.get(),
                Triple(acct, key, token),
            )
        }
        val (startedAccountGen, startedKeyConsentGen, acctTuple) = snapshot
        val (initialAccount, key, token) = acctTuple
        val startedDeviceId = initialAccount.deviceId
        // ALWAYS store Cloud Sync pulls in this cloud identity's dedicated scope — NEVER in the paired computer's scope!
        val startedCloudScopeId = cloudScopeIdFor(initialAccount)
        if (!silent) {
            _uiState.update { it.copy(cloudSyncBusy = true, errorMessage = null) }
        }
        try {
            val keys = CloudSyncCrypto.deriveSyncKeys(key)
            val deviceName = "${android.os.Build.MANUFACTURER} ${android.os.Build.MODEL}".trim().ifBlank { "Android Phone" }

            // 1. Flush durable pending writes strictly for THIS vault namespace & account.
            val afterFlush = flushPendingRecordsChecked(
                startedAccountGen = startedAccountGen,
                startedKeyConsentGen = startedKeyConsentGen,
                startedDeviceId = startedDeviceId,
                startedRecoveryKey = key,
                keys = keys,
                deviceName = deviceName,
            ) ?: return

            // 2. Pull remote encrypted records without holding cloudStateLock.
            val effectiveCursor = if (
                afterFlush.syncCursor > 0L &&
                cloudConversations.isEmpty() &&
                cacheStore.loadSnapshotForComputer(startedCloudScopeId)?.conversations.isNullOrEmpty()
            ) {
                0L
            } else {
                afterFlush.syncCursor
            }
            val pullRes = cloudSyncApi.pull(afterFlush.syncServiceUrl, token, deviceName, keys, effectiveCursor)

            // 3. Revalidate account & key-sync consent atomically BEFORE processing pulled keys/chats
            //    or building outbound provider key uploads.
            val nowIso = Instant.now().toString()
            val prep = synchronized(cloudStateLock) {
                val live = liveValidCloudAccountLocked(startedAccountGen, startedDeviceId, key)
                    ?: return
                val keySyncAllowed = isKeySyncStillAllowedLocked(startedAccountGen, startedKeyConsentGen, live)
                val revisions = live.knownRecordRevisions.toMutableMap()
                val pushedDigests = live.pushedDigests.toMutableMap()
                val providerKeys = live.providerApiKeys.toMutableMap()
                val knownProviderDigests = live.knownSyncedProviderDigests.toMutableMap()
                val suppressedProviderDigests = live.suppressedSyncedProviderDigests.toMutableMap()
                val pulledConversations = mutableListOf<ConversationDetailDto>()
                val deletedConvIds = mutableSetOf<String>()
                val pulledProjects = mutableListOf<ProjectSummaryDto>()
                val archivedProjectIds = mutableSetOf<String>()

                for (rec in pullRes.records) {
                    val recKey = "${rec.kind}:${rec.id}"
                    val prevRev = revisions[recKey] ?: 0
                    if (rec.kind == "provider_key_vault") {
                        // Recheck live key-sync consent strictly before importing any key!
                        if (!keySyncAllowed) continue
                        if (rec.revision <= prevRev) continue
                        revisions[recKey] = rec.revision
                        val pid = (rec.payload["providerId"] as? JsonPrimitive)?.contentOrNull ?: continue
                        if (pid !in CloudSyncCrypto.ALLOWED_VAULT_PROVIDER_IDS) continue
                        val isDeleted = rec.deleted == true ||
                            (rec.payload["deleted"] as? JsonPrimitive)?.booleanOrNull == true
                        if (isDeleted) {
                            val existing = providerKeys[pid]
                            val localModified = existing != null &&
                                knownProviderDigests[pid] != null &&
                                CloudSyncCrypto.sha256Hex(existing.apiKey) != knownProviderDigests[pid]
                            if (!localModified) {
                                providerKeys.remove(pid)
                                knownProviderDigests.remove(pid)
                                suppressedProviderDigests.remove(pid)
                            }
                        } else {
                            val apiKey = (rec.payload["apiKey"] as? JsonPrimitive)?.contentOrNull?.trim()
                            if (!apiKey.isNullOrBlank() && apiKey.length in 16..2048) {
                                val digest = CloudSyncCrypto.sha256Hex(apiKey)
                                if (suppressedProviderDigests[pid] != digest) {
                                    providerKeys[pid] = StoredProviderKeyV1(
                                        apiKey = apiKey,
                                        updatedAt = (rec.payload["updatedAt"] as? JsonPrimitive)?.contentOrNull ?: rec.updatedAt,
                                        source = "synced",
                                        lastSyncedDigest = digest,
                                    )
                                    knownProviderDigests[pid] = digest
                                    suppressedProviderDigests.remove(pid)
                                }
                            }
                        }
                        pushedDigests[recKey] = CloudSyncCrypto.sha256Hex(rec.payload.toString())
                        continue
                    }

                    revisions[recKey] = maxOf(prevRev, rec.revision)
                    pushedDigests[recKey] = CloudSyncCrypto.sha256Hex(rec.payload.toString())

                    when (rec.kind) {
                        "project" -> {
                            val name = (rec.payload["name"] as? JsonPrimitive)?.contentOrNull?.trim()
                            val archived = rec.deleted == true ||
                                (rec.payload["archived"] as? JsonPrimitive)?.booleanOrNull == true
                            if (archived) {
                                archivedProjectIds.add(rec.id)
                            } else if (!name.isNullOrBlank()) {
                                pulledProjects.add(
                                    ProjectSummaryDto(
                                        id = rec.id,
                                        name = name,
                                        updatedAt = rec.updatedAt,
                                    ),
                                )
                            }
                        }
                        "conversation_delta" -> {
                            val hasLocalCopy = cacheStore.loadConversationForComputer(startedCloudScopeId, rec.id) != null ||
                                cloudConversations.any { it.id == rec.id }
                            val hasPendingLocalWrite = live.pendingSyncByVault[keys.namespaceId].orEmpty().any {
                                it.originAccountId == live.deviceId &&
                                    it.record.kind == "conversation_delta" &&
                                    it.record.id == rec.id
                            }
                            if (hasPendingLocalWrite || (hasLocalCopy && rec.revision <= prevRev)) {
                                continue
                            }
                            val isDeleted = rec.deleted == true ||
                                (rec.payload["deleted"] as? JsonPrimitive)?.booleanOrNull == true
                            if (isDeleted) {
                                deletedConvIds.add(rec.id)
                            } else {
                                val msgsArray = rec.payload["messages"] as? JsonArray ?: continue
                                val msgs = msgsArray.mapIndexedNotNull { idx, elem ->
                                    val obj = elem as? JsonObject ?: return@mapIndexedNotNull null
                                    val role = (obj["role"] as? JsonPrimitive)?.contentOrNull ?: return@mapIndexedNotNull null
                                    val content = (obj["content"] as? JsonPrimitive)?.contentOrNull ?: return@mapIndexedNotNull null
                                    if (role != "user" && role != "assistant") return@mapIndexedNotNull null
                                    ChatMessageDto(
                                        id = "sync_${rec.id}_$idx",
                                        role = role,
                                        content = content,
                                        createdAt = rec.updatedAt,
                                    )
                                }
                                if (msgs.isNotEmpty()) {
                                    val title = (rec.payload["title"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
                                        ?: "Synced chat"
                                    val projectId = (rec.payload["projectId"] as? JsonPrimitive)?.contentOrNull
                                    val pinned = (rec.payload["pinned"] as? JsonPrimitive)?.booleanOrNull == true
                                    val archived = (rec.payload["archived"] as? JsonPrimitive)?.booleanOrNull == true
                                    pulledConversations.add(
                                        ConversationDetailDto(
                                            id = rec.id,
                                            title = title,
                                            updatedAt = rec.updatedAt,
                                            pinned = pinned,
                                            archived = archived,
                                            projectId = projectId,
                                            messages = msgs,
                                        ),
                                    )
                                }
                            }
                        }
                    }
                }

                // Build outbound provider key records ONLY if key sync is still enabled right now.
                val toPush = mutableListOf<SyncPlaintextRecordDto>()
                if (keySyncAllowed) {
                    for ((pid, stored) in providerKeys) {
                        if (pid !in CloudSyncCrypto.ALLOWED_VAULT_PROVIDER_IDS) continue
                        val id = "provider_key_$pid"
                        val recKey = "provider_key_vault:$id"
                        val payload = buildJsonObject {
                            put("schemaVersion", 1)
                            put("providerId", pid)
                            put("apiKey", stored.apiKey)
                            put("updatedAt", stored.updatedAt)
                        }
                        val digest = CloudSyncCrypto.sha256Hex(payload.toString())
                        if (pushedDigests[recKey] != digest) {
                            val nextRev = (revisions[recKey] ?: 0) + 1
                            toPush.add(
                                SyncPlaintextRecordDto(
                                    id = id,
                                    kind = "provider_key_vault",
                                    payload = payload,
                                    revision = nextRev,
                                    updatedAt = stored.updatedAt,
                                ),
                            )
                        }
                    }
                    for (pid in knownProviderDigests.keys.toList()) {
                        if (pid in providerKeys) continue
                        val id = "provider_key_$pid"
                        val recKey = "provider_key_vault:$id"
                        val nextRev = (revisions[recKey] ?: 0) + 1
                        val payload = buildJsonObject {
                            put("schemaVersion", 1)
                            put("providerId", pid)
                            put("deleted", true)
                            put("deletedAt", nowIso)
                            put("updatedAt", nowIso)
                        }
                        toPush.add(
                            SyncPlaintextRecordDto(
                                deleted = true,
                                id = id,
                                kind = "provider_key_vault",
                                payload = payload,
                                revision = nextRev,
                                updatedAt = nowIso,
                            ),
                        )
                    }
                }
                // Commit pulled records atomically ONLY to this cloud identity's scope (never the paired computer's scope).
                for (cid in deletedConvIds) {
                    cacheStore.deleteConversationForComputer(startedCloudScopeId, cid)
                }
                for (detail in pulledConversations) {
                    cacheStore.saveConversationForComputer(startedCloudScopeId, detail)
                }

                val cloudById = cloudConversations
                    .filterNot { it.id in deletedConvIds }
                    .associateByTo(LinkedHashMap()) { it.id }
                for (detail in pulledConversations) {
                    cloudById[detail.id] = ConversationSummaryDto(
                        id = detail.id,
                        title = detail.title,
                        updatedAt = detail.updatedAt,
                        pinned = detail.pinned,
                        archived = detail.archived,
                        projectId = detail.projectId,
                        preview = detail.messages.lastOrNull()?.content?.take(120).orEmpty(),
                    )
                }
                cloudConversations = cloudById.values.sortedByDescending { it.updatedAt }
                val cloudProjById = cloudProjects
                    .filterNot { it.id in archivedProjectIds }
                    .associateByTo(LinkedHashMap()) { it.id }
                pulledProjects.forEach { cloudProjById[it.id] = it }
                cloudProjects = cloudProjById.values.toList()

                val updatedAfterPull = live.copy(
                    syncCursor = maxOf(live.syncCursor, pullRes.nextCursor),
                    lastSyncedAt = nowIso,
                    providerApiKeys = if (keySyncAllowed) providerKeys else live.providerApiKeys,
                    knownSyncedProviderDigests = if (keySyncAllowed) knownProviderDigests else live.knownSyncedProviderDigests,
                    suppressedSyncedProviderDigests = if (keySyncAllowed) suppressedProviderDigests else live.suppressedSyncedProviderDigests,
                    knownRecordRevisions = revisions,
                    pushedDigests = pushedDigests,
                )
                credentialStore.saveCloudAccount(updatedAfterPull)

                val visibleConvs = mergeVisibleConversations(computerConversations, cloudConversations, showCloud = true)
                val visibleProjs = mergeVisibleProjects(computerProjects, cloudProjects, showCloud = true)
                val openId = _uiState.value.activeConversationId
                if (openId != null && openId in deletedConvIds) {
                    sanitizeOpenChatAfterCloudChangeLocked(credentialStore.loadCredentials())
                } else if (openId != null) {
                    val pulledOpen = pulledConversations.firstOrNull { it.id == openId }
                    if (pulledOpen != null) {
                        val cloudOrigin = TranscriptOrigin.Cloud(live.deviceId, keys.namespaceId)
                        _uiState.update { state ->
                            if (state.activeConversationId != openId ||
                                transcriptOriginSummary(state.activeMessages, state.activeMessageOrigins) is TranscriptOrigin.Computer
                            ) {
                                state
                            } else {
                                state.copy(
                                    activeConversationTitle = pulledOpen.title,
                                    activeMessages = pulledOpen.messages,
                                    activeMessageOrigins = stampedOrigins(pulledOpen.messages, cloudOrigin),
                                    activeTranscriptReconnectPrompt = null,
                                )
                            }
                        }
                    }
                }
                _uiState.update { state ->
                    state.copy(
                        conversations = visibleConvs,
                        projects = visibleProjs,
                        cloudSyncBusy = if (toPush.isEmpty() && activeCloudSyncToken == syncToken) false else state.cloudSyncBusy,
                    )
                }
                persistCloudSnapshotLocked(startedCloudScopeId)
                applyCloudAccountToState(
                    updatedAfterPull,
                    statusMessage = if (toPush.isEmpty() && !silent) {
                        "Cloud Sync complete — ${pulledConversations.size} chats updated, ${updatedAfterPull.providerApiKeys.size} model keys ready."
                    } else {
                        null
                    },
                )
                Triple(updatedAfterPull.syncServiceUrl, toPush, pulledConversations.size)
            }

            val (syncUrl, toPush, pulledConvCount) = prep

            // 4. Optional outbound provider key push (strictly rechecked after await).
            if (toPush.isNotEmpty()) {
                val pushRes = cloudSyncApi.push(syncUrl, token, deviceName, keys, toPush)
                val skipped = pushRes.skippedIds.toSet()
                synchronized(cloudStateLock) {
                    val live = liveValidCloudAccountLocked(startedAccountGen, startedDeviceId, key)
                        ?: return
                    if (!isKeySyncStillAllowedLocked(startedAccountGen, startedKeyConsentGen, live)) {
                        if (activeCloudSyncToken == syncToken) {
                            _uiState.update { it.copy(cloudSyncBusy = false) }
                        }
                        return
                    }
                    val finalRevisions = live.knownRecordRevisions.toMutableMap()
                    val finalPushedDigests = live.pushedDigests.toMutableMap()
                    val finalKnownProviderDigests = live.knownSyncedProviderDigests.toMutableMap()
                    for (rec in toPush) {
                        if (rec.id in skipped) continue
                        val recKey = "${rec.kind}:${rec.id}"
                        finalRevisions[recKey] = maxOf(finalRevisions[recKey] ?: 0, rec.revision)
                        finalPushedDigests[recKey] = CloudSyncCrypto.sha256Hex(rec.payload.toString())
                        val pid = (rec.payload["providerId"] as? JsonPrimitive)?.contentOrNull ?: continue
                        if (rec.deleted == true) {
                            finalKnownProviderDigests.remove(pid)
                        } else {
                            val apiKey = (rec.payload["apiKey"] as? JsonPrimitive)?.contentOrNull
                            if (apiKey != null) finalKnownProviderDigests[pid] = CloudSyncCrypto.sha256Hex(apiKey)
                        }
                    }
                    val updatedAfterPush = live.copy(
                        lastSyncedAt = Instant.now().toString(),
                        knownRecordRevisions = finalRevisions,
                        pushedDigests = finalPushedDigests,
                        knownSyncedProviderDigests = finalKnownProviderDigests,
                    )
                    credentialStore.saveCloudAccount(updatedAfterPush)
                    if (activeCloudSyncToken == syncToken) {
                        _uiState.update { it.copy(cloudSyncBusy = false) }
                    }
                    applyCloudAccountToState(
                        updatedAfterPush,
                        statusMessage = if (!silent) {
                            "Cloud Sync complete — $pulledConvCount chats updated, ${updatedAfterPush.providerApiKeys.size} model keys ready."
                        } else {
                            null
                        },
                    )
                }
            }
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            if (activeCloudSyncToken == syncToken) {
                _uiState.update { it.copy(cloudSyncBusy = false) }
            }
            throw cancelled
        } catch (err: Exception) {
            if (cloudAccountGeneration.get() == startedAccountGen && activeCloudSyncToken == syncToken) {
                _uiState.update {
                    it.copy(
                        cloudSyncBusy = false,
                        errorMessage = if (!silent) err.message ?: "Cloud Sync failed." else it.errorMessage,
                    )
                }
            }
        } finally {
            synchronized(cloudStateLock) {
                if (activeCloudSyncToken == syncToken) {
                    activeCloudSyncToken = null
                }
            }
        }
    }

    fun clearFeedback() {
        _uiState.update { it.copy(statusMessage = null, errorMessage = null, syncWarning = null) }
    }

    fun unpair() {
        if (_uiState.value.isDemoMode) {
            exitDemoMode()
            return
        }
        pairingGeneration.incrementAndGet()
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
        pairingGeneration.incrementAndGet()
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
                val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
                val showCloud = cloudNow.hasAnyDirectAi() || (cloudNow.syncEnabled && !cloudNow.recoveryKey.isNullOrBlank())
                val updatedConvs = synchronized(cloudStateLock) {
                    computerConversations = computerConversations.map {
                        if (it.id == convId) it.copy(hasActiveRun = true) else it
                    }
                    mergeVisibleConversations(computerConversations, cloudConversations, showCloud)
                }
                _uiState.update { state ->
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
                val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
                val showCloud = cloudNow.hasAnyDirectAi() || (cloudNow.syncEnabled && !cloudNow.recoveryKey.isNullOrBlank())
                val updatedConvs = synchronized(cloudStateLock) {
                    computerConversations = computerConversations.map {
                        if (it.id == convId) it.copy(hasActiveRun = false) else it
                    }
                    mergeVisibleConversations(computerConversations, cloudConversations, showCloud)
                }
                _uiState.update { state ->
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
                    persistConversationSnapshot()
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
                val cloudNow = runCatching { credentialStore.loadCloudAccount() }.getOrDefault(CloudAccountVaultV1())
                val showCloud = cloudNow.hasAnyDirectAi() || (cloudNow.syncEnabled && !cloudNow.recoveryKey.isNullOrBlank())
                val (visibleConvs, visibleProjs) = synchronized(cloudStateLock) {
                    computerConversations = bootstrap.conversations
                    computerProjects = bootstrap.projects
                    mergeVisibleConversations(computerConversations, cloudConversations, showCloud) to
                        mergeVisibleProjects(computerProjects, cloudProjects, showCloud)
                }
                _uiState.update { state ->
                    val activeTitle = visibleConvs
                        .find { it.id == state.activeConversationId }?.title
                        ?: state.activeConversationTitle
                    state.copy(
                        hostName = bootstrap.hostName.ifBlank { state.hostName },
                        models = if (bootstrap.models.isNotEmpty()) bootstrap.models else state.models,
                        conversations = visibleConvs,
                        projects = visibleProjs,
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
            val nextOrigins = state.activeMessageOrigins.toMutableMap()
            val activeCreds = credentialStore.loadCredentials()
            // Preserve the recorded origin of every earlier message; only stamp a genuinely new
            // streamed reply message with the active computer origin.
            if (idx < 0 && activeCreds != null && !state.isDemoMode) {
                nextOrigins[updated.id] = TranscriptOrigin.Computer(activeCreds.deviceId)
            }
            state.copy(
                activeMessages = list,
                activeMessageOrigins = pruneOrigins(list, nextOrigins),
                activeTranscriptReconnectPrompt = null,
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
