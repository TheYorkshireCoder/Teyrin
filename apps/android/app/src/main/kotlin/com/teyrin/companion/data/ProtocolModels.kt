package com.teyrin.companion.data

import com.teyrin.companion.BuildConfig
import com.teyrin.companion.ui.theme.ThemeMode
import java.net.URI
import java.time.Instant
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

@Serializable
data class PairingUriPayload(
    val serverUrl: String,
    val pairingCode: String,
    val hostName: String,
    val fingerprint: String,
    val expiresAt: String,
)

object PairingUriParser {
    private val codePattern = Regex("^[A-Za-z0-9_-]{12,128}$")
    private val linkPattern = Regex("^teyrin-pair://v1\\?\\S*?exp=[0-9T.%A-Fa-f:-]+Z")

    fun parse(raw: String, nowMs: Long = System.currentTimeMillis()): PairingUriPayload {
        require(raw.isNotBlank()) { "Pairing link cannot be empty." }
        val link = findLink(raw)
        val uri = try {
            URI(link)
        } catch (_: Exception) {
            throw IllegalArgumentException("Pairing link is malformed.")
        }
        require(uri.scheme == "teyrin-pair" && uri.host == "v1") {
            "This isn't a Teyrin pairing link. On your computer, open Settings, then Phone."
        }
        val params = parseQueryParams(uri.rawQuery.orEmpty())
        require(params["v"] == "1") { "Unsupported pairing version." }
        val serverUrl = normalizeServerUrl(params["url"].orEmpty())
        val code = params["code"].orEmpty().trim()
        require(codePattern.matches(code)) { "Pairing code format is invalid." }
        val host = params["host"].orEmpty().trim()
        require(host.isNotEmpty()) { "Host name is missing." }
        val fp = params["fp"].orEmpty().trim()
        require(fp.length >= 8) { "Host fingerprint is missing." }
        val exp = params["exp"].orEmpty().trim()
        val expMs = try {
            Instant.parse(exp).toEpochMilli()
        } catch (_: Exception) {
            throw IllegalArgumentException("Pairing expiry timestamp is invalid.")
        }
        require(nowMs <= expMs) { "This code has expired. Show a new one on your computer." }
        return PairingUriPayload(
            serverUrl = serverUrl,
            pairingCode = code,
            hostName = host,
            fingerprint = fp,
            expiresAt = exp,
        )
    }

    /**
     * A link sent through a message can pick up words around it, or be broken
     * over lines. It has no spaces of its own, and ends with a time in UTC.
     */
    private fun findLink(raw: String): String {
        val start = raw.indexOf("teyrin-pair://")
        if (start < 0) return raw.trim()
        val joined = raw.substring(start).filterNot { it.isWhitespace() || it == '\u200B' }
        return linkPattern.find(joined)?.value ?: joined
    }

    fun normalizeServerUrl(raw: String, allowDebugLoopbackHttp: Boolean = BuildConfig.DEBUG): String {
        val trimmed = raw.trim().trimEnd('/')
        require(trimmed.isNotEmpty()) { "Server address is required." }
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            throw IllegalArgumentException("Server address is invalid.")
        }
        val scheme = uri.scheme?.lowercase().orEmpty()
        val host = uri.host?.lowercase().orEmpty()
        val isLocalDebugHost = allowDebugLoopbackHttp && (host == "127.0.0.1" || host == "10.0.2.2" || host == "localhost")
        require(scheme == "https" || (scheme == "http" && isLocalDebugHost)) {
            "Server URL must use HTTPS (for example https://your-pc.ts.net)."
        }
        require(uri.userInfo == null) { "Server URL must not contain credentials." }
        val portPart = if (uri.port != -1) ":${uri.port}" else ""
        return "$scheme://$host$portPart"
    }

    private fun parseQueryParams(rawQuery: String): Map<String, String> {
        if (rawQuery.isBlank()) return emptyMap()
        return rawQuery.split('&').mapNotNull { part ->
            val idx = part.indexOf('=')
            if (idx <= 0) null
            else {
                val key = java.net.URLDecoder.decode(part.substring(0, idx), "UTF-8")
                val value = java.net.URLDecoder.decode(part.substring(idx + 1), "UTF-8")
                key to value
            }
        }.toMap()
    }
}

@Serializable
data class CompanionCredentials(
    val serverUrl: String,
    val accessToken: String,
    val deviceId: String,
    val hostName: String,
    val fingerprint: String = "",
)

@Serializable
data class CompanionPreferences(
    val themeMode: ThemeMode = ThemeMode.SYSTEM,
    val requireBiometricForApprovals: Boolean = true,
    val backgroundAlertsEnabled: Boolean = true,
    val locationSharingEnabled: Boolean = false,
    val selectedModelValue: String = "auto",
    val favouriteModels: List<String> = emptyList(),
    /** Services whose models are showing in the model list. */
    val openModelProviders: List<String> = emptyList(),
    val selectedChatMode: String = "auto",
    /** On unless switched off. It needs a paid plan, and private chats never use it. */
    val naturalVoiceEnabled: Boolean = true,
    val quietHoursEnabled: Boolean = false,
    val quietHoursStartHour: Int? = 22,
    val quietHoursEndHour: Int? = 7,
    val unitSystem: String = "auto",
    val regionCountry: String = "AUTO",
    val currencyDisplay: String = "AUTO",
    val dateFormat: String = "auto",
    val regionalUpdatedAt: String = "",
    val automaticMemoryEnabled: Boolean = true,
)

@Serializable
data class CloudSyncHandoffResponseDto(
    val activationCode: String? = null,
    val billingUrl: String? = null,
    val planId: String? = null,
    val planName: String? = null,
    val recoveryKey: String? = null,
    val syncEnabled: Boolean = false,
    val syncProviderKeys: Boolean = false,
    val syncServiceUrl: String? = null,
)

data class PendingOfflineCodePrompt(
    val prompt: String,
    val computerName: String,
    val workspaceName: String,
    val attachments: List<PendingAttachment> = emptyList(),
)

@Serializable
data class PairRequestDto(
    val pairingCode: String,
    val deviceName: String,
    val platform: String = "android",
    val appVersion: String,
)

@Serializable
data class PairResponseDto(
    val deviceId: String,
    val accessToken: String,
    val hostName: String,
    val protocolVersion: String,
    val expiresAt: String? = null,
    val cloudHandoffReady: Boolean = false,
)

@Serializable
data class ComputerCloudStatusDto(
    val hasPaidPlan: Boolean = false,
    val planId: String? = null,
    val planName: String? = null,
    val syncEnabled: Boolean = false,
    /** The plan covers this phone, so it links without anyone being asked. */
    val phonesLinkThemselves: Boolean = false,
)

@Serializable
data class ModelOptionDto(
    val value: String,
    val routeId: String,
    val modelId: String? = null,
    val label: String,
    val provider: String,
    val local: Boolean = false,
    /** A cloud model that costs nothing to use. */
    val free: Boolean = false,
)

@Serializable
data class ModelsResponseDto(
    val models: List<ModelOptionDto> = emptyList(),
)

@Serializable
data class ConversationSummaryDto(
    val id: String,
    val title: String,
    val updatedAt: String,
    val pinned: Boolean = false,
    val projectId: String? = null,
    val codeWorkspaceId: String? = null,
    val preview: String = "",
    val hasActiveRun: Boolean = false,
    val archived: Boolean = false,
)

@Serializable
data class ConnectionItemDto(
    val id: String,
    val name: String,
    val description: String = "",
    val category: String = "more",
    val kind: String = "builtin",
    val logoKey: String? = null,
    val connected: Boolean = false,
    val enabled: Boolean? = null,
    val mcpServerId: String? = null,
    val canToggle: Boolean = false,
    val canRemove: Boolean = false,
    val canTest: Boolean = false,
    val setupNote: String? = null,
    /** "on", "off", or "never" when it only works through the computer. */
    val whenOff: String? = null,
    val cloudConnectorId: String? = null,
)

/** Missing from a computer that is too old to offer it. */
@Serializable
data class ConnectionSharingDto(
    val state: String = "unavailable",
    val failed: List<String> = emptyList(),
)

@Serializable
data class ConnectionsResponseDto(
    val connections: List<ConnectionItemDto> = emptyList(),
    val sharing: ConnectionSharingDto? = null,
)

@Serializable
data class ConnectionSharingRequestDto(
    val enabled: Boolean,
    val connectionId: String? = null,
)

@Serializable
data class ConnectionOpenResponseDto(
    val opened: Boolean = false,
    val connectionId: String = "",
    val message: String? = null,
)

@Serializable
data class ConnectionToggleRequestDto(
    val enabled: Boolean,
)

@Serializable
data class ToolStepDto(
    val id: String,
    val name: String,
    val label: String,
    val status: String,
    val argsPreview: String? = null,
    val durationMs: Long? = null,
)

@Serializable
data class CitationDto(
    val id: String,
    val title: String,
    val locator: String,
    val claim: String? = null,
)

@Serializable
data class ArtifactRefDto(
    val artifactId: String,
    val versionId: String,
    val title: String,
    val format: String,
    val sizeBytes: Long,
)

@Serializable
data class OrchestrationStepDto(
    val id: String,
    val title: String,
    val status: String,
    val providerId: String? = null,
    val modelId: String? = null,
    val workerRole: String? = null,
    val engine: String? = null,
    val health: String? = null,
    val progressNote: String? = null,
    val pausedReason: String? = null,
)

@Serializable
data class OrchestrationCheckDto(
    val name: String,
    val passed: Boolean,
    val summary: String? = null,
)

@Serializable
data class OrchestrationSummaryDto(
    val workPackageId: String,
    val status: String,
    val currentStage: String = "",
    val goal: String = "",
    val baseBranch: String? = null,
    val worktreeBranch: String? = null,
    val cloudEscalated: Boolean = false,
    val spentUsd: Double = 0.0,
    val maxSpendUsd: Double = 0.0,
    val verificationPassed: Boolean? = null,
    val verificationSummary: String? = null,
    val mergeCommitSha: String? = null,
    val escalationReason: String? = null,
    val completedSteps: Int? = null,
    val totalSteps: Int? = null,
    val parallelMode: Boolean = false,
    val activeConcurrency: Int? = null,
    val maxConcurrency: Int? = null,
    val integrationStage: String? = null,
    val checks: List<OrchestrationCheckDto> = emptyList(),
    val goalSteps: List<OrchestrationStepDto> = emptyList(),
)

@Serializable
data class ChatMessageDto(
    val id: String,
    val role: String,
    val content: String,
    val createdAt: String,
    val thinking: String? = null,
    val modelLabel: String? = null,
    val routeReason: String? = null,
    val costUsd: Double? = null,
    val orchestration: OrchestrationSummaryDto? = null,
    val toolSteps: List<ToolStepDto> = emptyList(),
    val citations: List<CitationDto> = emptyList(),
    val artifacts: List<ArtifactRefDto> = emptyList(),
    val attachedNames: List<String> = emptyList(),
    val pendingOffline: Boolean = false,
    /** Written while Teyrin was still working; it is sent when that run finishes. */
    val queuedForRun: Boolean = false,
    /** "stopped", "interrupted" or "failed" when the answer ended early. */
    val outcome: String? = null,
    val memoriesUsed: List<MemoryUsedDto> = emptyList(),
    val memoryNotice: MemorySavedNoticeDto? = null,
    /** The same answer with its charts, cards and places, as the computer drew it. */
    val richContent: String? = null,
)

@Serializable
data class MemoryUsedDto(
    val recordId: String,
    val shortLabel: String,
    val text: String = "",
    val sourceConversationId: String? = null,
    val sourceConversationTitle: String? = null,
    val sourceDate: String? = null,
    val projectId: String? = null,
    val projectName: String? = null,
)

@Serializable
data class MemorySavedNoticeDto(
    val recordId: String,
    val text: String,
    val shortLabel: String = "",
    val action: String = "added",
    val conversationId: String? = null,
    val messageHash: String? = null,
    val supersededIds: List<String> = emptyList(),
    val undone: Boolean = false,
)

/**
 * STRICTLY in-memory only — NEVER serialized or persisted to KeystoreVault, SQLite, or Cloud Sync.
 */
data class PendingSensitiveMemoryItem(
    val pendingId: String,
    val text: String,
    val category: String = "fact",
    val slot: String = "",
    val reason: String = "",
    val conversationId: String? = null,
    val conversationTitle: String? = null,
    val messageHash: String? = null,
    val expiresAt: String? = null,
    val projectId: String? = null,
    val projectName: String? = null,
    val fromDesktopLink: Boolean = false,
    /** The saved fact this one replaces, once the owner says yes. */
    val supersedesId: String? = null,
)

@Serializable
data class CompanionSyncMemoryItemDto(
    val recordId: String,
    val text: String,
    val category: String = "fact",
    val scope: String = "user_private",
    val projectId: String? = null,
    val projectName: String? = null,
    val pinned: Boolean? = null,
    val updatedAt: String,
    val expiresAt: String? = null,
    val sourceConversationId: String? = null,
    val sourceConversationTitle: String? = null,
    val deleted: Boolean? = null,
    val deletedAt: String? = null,
    val restoredFromUndo: Boolean? = null,
)

@Serializable
data class CompanionMemorySyncResponseDto(
    val contractVersion: String = "2026-08-30",
    val serverTime: String,
    val items: List<CompanionSyncMemoryItemDto> = emptyList(),
)

@Serializable
data class CompanionMemorySyncRequestDto(
    val items: List<CompanionSyncMemoryItemDto> = emptyList(),
)

@Serializable
data class CompanionMemorySyncApplyResponseDto(
    val applied: Int = 0,
    val serverTime: String,
    val items: List<CompanionSyncMemoryItemDto> = emptyList(),
)

@Serializable
data class CompanionMemoryUndoRequestDto(
    val recordId: String,
    val conversationId: String? = null,
    val messageHash: String? = null,
    /** Brings back a fact Teyrin removed, instead of undoing a save. */
    val restore: Boolean = false,
)

@Serializable
data class CompanionMemoryUndoResponseDto(
    val ok: Boolean = true,
    val deletedId: String = "",
    val restoredIds: List<String> = emptyList(),
)

@Serializable
data class CompanionMemoryPendingRespondRequestDto(
    val pendingId: String,
    val decision: String,
)

@Serializable
data class CompanionMemoryPendingRespondResponseDto(
    val ok: Boolean = true,
    val recordId: String? = null,
)

@Serializable
data class ConversationDetailDto(
    val id: String,
    val title: String,
    val updatedAt: String,
    val pinned: Boolean = false,
    val archived: Boolean = false,
    val projectId: String? = null,
    val codeWorkspaceId: String? = null,
    val activeRunId: String? = null,
    val messages: List<ChatMessageDto> = emptyList(),
    /** The newest answer may be read by the plan's natural voice. Missing means no. */
    val naturalVoiceAllowed: Boolean = false,
)

@Serializable
data class CodeWorkspaceSummaryDto(
    val id: String,
    val name: String,
    val projectId: String? = null,
    val branch: String? = null,
    val mode: String = "git",
    val execution: String? = null,
    val hostPathLabel: String? = null,
)

@Serializable
data class CodeWorkspacesResponseDto(
    val codeWorkspaces: List<CodeWorkspaceSummaryDto> = emptyList(),
    val activeCodeWorkspaceId: String? = null,
)

@Serializable
data class SelectCodeWorkspaceRequestDto(
    val codeWorkspaceId: String? = null,
)

@Serializable
data class SelectCodeWorkspaceResponseDto(
    val activeCodeWorkspaceId: String? = null,
)

@Serializable
data class ProjectSummaryDto(
    val id: String,
    val name: String,
    val description: String? = null,
    val updatedAt: String,
    val conversationCount: Int = 0,
    val parentProjectId: String? = null,
)

@Serializable
data class ProjectsResponseDto(
    val activeProjectId: String,
    val projects: List<ProjectSummaryDto> = emptyList(),
    val codeWorkspaces: List<CodeWorkspaceSummaryDto> = emptyList(),
    val activeCodeWorkspaceId: String? = null,
)

@Serializable
data class ApprovalFieldDto(
    val label: String,
    val value: String,
)

@Serializable
data class ApprovalScopeDto(
    val workspaceId: String? = null,
    val worktreePath: String? = null,
    val projectId: String? = null,
    val targetBranch: String? = null,
    val targetOrigin: String? = null,
    val operation: String? = null,
    val permittedDomains: List<String> = emptyList(),
)

@Serializable
data class ApprovalItemDto(
    val allowAlwaysPermitted: Boolean = true,
    val approvalId: String,
    val conversationId: String? = null,
    val createdAt: String,
    val destination: String? = null,
    val effectClass: String = "write",
    val expectedHeadSha: String? = null,
    val fields: List<ApprovalFieldDto> = emptyList(),
    val payloadDigest: String,
    val payloadText: String,
    val runId: String? = null,
    val scope: ApprovalScopeDto? = null,
    val summary: String,
    val title: String,
    val toolName: String,
)

/** One scheduled automation. The computer sends when it runs already in words. */
@Serializable
data class AutomationDto(
    val scheduleId: String,
    val name: String,
    val enabled: Boolean = true,
    @SerialName("when") val timing: String = "",
    val nextRunAt: String? = null,
)

@Serializable
data class AutomationsResponseDto(val automations: List<AutomationDto> = emptyList())

@Serializable
data class AutomationEnabledRequestDto(val enabled: Boolean)

@Serializable
data class BriefingSummaryDto(
    val scheduleId: String,
    val scheduleName: String,
    val runId: String,
    val status: String,
    val completedAt: String,
    val summary: String,
    val conversationId: String? = null,
)

@Serializable
data class ProactiveDraftedActionDto(
    val label: String,
    val kind: String = "open_chat",
    val prompt: String,
    val requiresApproval: Boolean = true,
)

@Serializable
data class ProactiveInboxItemDto(
    val id: String,
    val fingerprint: String = "",
    val source: String = "system",
    val severity: String = "info",
    val title: String,
    val summary: String,
    val detail: String? = null,
    val draftedAction: ProactiveDraftedActionDto? = null,
    val status: String = "unread",
    val snoozedUntil: String? = null,
    val createdAt: String = "",
    val updatedAt: String = "",
)

@Serializable
data class ProactiveInboxResponseDto(
    val items: List<ProactiveInboxItemDto> = emptyList(),
    val unreadCount: Int = 0,
)

@Serializable
data class ProactiveActionIdRequestDto(
    val id: String,
)

@Serializable
data class ProactiveSnoozeRequestDto(
    val id: String,
    val minutes: Int = 60,
)

@Serializable
data class ProactiveApproveResponseDto(
    val approved: Boolean = true,
    val item: ProactiveInboxItemDto? = null,
    val draftedAction: ProactiveDraftedActionDto? = null,
    val prompt: String = "",
    val requiresApproval: Boolean = true,
)

@Serializable
data class MissionControlStepDto(
    val stepId: String,
    val title: String,
    val status: String,
    val health: String? = null,
    val workerRole: String? = null,
    val providerId: String? = null,
    val modelId: String? = null,
    val engine: String? = null,
    val dependencies: List<String> = emptyList(),
    val branch: String? = null,
    val commitSha: String? = null,
    val progressNote: String? = null,
    val pausedReason: String? = null,
    val startedAt: String? = null,
    val completedAt: String? = null,
)

@Serializable
data class MissionControlCampaignDto(
    val goalRunId: String,
    val conversationId: String? = null,
    val projectId: String? = null,
    val title: String,
    val status: String,
    val activeConcurrency: Int = 0,
    val maxConcurrency: Int = 1,
    val spentUsd: Double = 0.0,
    val reservedUsd: Double = 0.0,
    val budgetUsd: Double = 0.0,
    val baseBranch: String? = null,
    val baseHeadSha: String? = null,
    val verifiedCommitSha: String? = null,
    val worktreeBranch: String? = null,
    val verificationPassed: Boolean? = null,
    val verificationSummary: String? = null,
    val worktreeMissing: Boolean = false,
    val steps: List<MissionControlStepDto> = emptyList(),
    val updatedAt: String = "",
)

@Serializable
data class MissionControlDismissResponseDto(
    val ok: Boolean = false,
    val goalRunId: String = "",
    val removed: Boolean = false,
)

@Serializable
data class ChiefOfStaffSectionDto(
    val kind: String = "today",
    val title: String = "",
    val items: List<String> = emptyList(),
)

@Serializable
data class ChiefOfStaffSourceCoverageDto(
    val source: String = "",
    val status: String = "unavailable",
    val detail: String? = null,
    val checkedAt: String? = null,
    val windowLabel: String? = null,
    val account: String? = null,
)

@Serializable
data class ChiefOfStaffProposalDto(
    val id: String = "",
    val targetAgentId: String = "",
    val targetAgentName: String = "",
    val roleTemplate: String = "",
    val objective: String = "",
    val rationale: String = "",
    val estimatedCostUsdCents: Int = 0,
    val requiresOwnerApproval: Boolean = true,
    val status: String? = null,
    val blockedReason: String? = null,
    val attemptId: String? = null,
    val resultId: String? = null,
    val resultSummary: String? = null,
    val hidden: Boolean? = null,
)

@Serializable
data class ChiefOfStaffBriefingDto(
    val generatedAt: String = "",
    val agentId: String? = null,
    val headline: String? = null,
    val summary: String = "",
    val activeProjectCount: Int = 0,
    val activeSpecialistCount: Int = 0,
    val pendingInboxCount: Int = 0,
    val spentTodayUsdCents: Int = 0,
    val priorities: List<String> = emptyList(),
    val sections: List<ChiefOfStaffSectionDto> = emptyList(),
    val proposals: List<ChiefOfStaffProposalDto> = emptyList(),
    val dismissedProposalIds: List<String> = emptyList(),
    val usedAiSynthesis: Boolean = false,
    val coverage: List<ChiefOfStaffSourceCoverageDto> = emptyList(),
)

@Serializable
data class ChiefOfStaffResponseDto(
    val briefing: ChiefOfStaffBriefingDto? = null,
    val activeSpecialistCount: Int = 0,
)

@Serializable
data class ChiefOfStaffApproveResponseDto(
    val ok: Boolean = false,
    val status: String? = null,
    val summary: String = "",
    val targetAgentName: String = "",
    val blockedReason: String? = null,
    val error: String? = null,
)

@Serializable
data class MissionControlResourcePressureDto(
    val pressureLevel: String = "normal",
    val highSwap: Boolean = false,
    val heavyBuildActive: Boolean = false,
    val loadedModelId: String? = null,
    val maxLocalConcurrent: Int = 1,
)

@Serializable
data class MissionControlResponseDto(
    val campaigns: List<MissionControlCampaignDto> = emptyList(),
    val resourcePressure: MissionControlResourcePressureDto? = null,
)

@Serializable
data class MissionControlStepActionResponseDto(
    val ok: Boolean = false,
    val campaign: MissionControlCampaignDto? = null,
)

@Serializable
data class MissionControlDiffFileDto(
    val path: String,
    val status: String,
    val additions: Int = 0,
    val deletions: Int = 0,
)

@Serializable
data class MissionControlDiffResponseDto(
    val goalRunId: String,
    val baseHeadSha: String? = null,
    val verifiedCommitSha: String? = null,
    val files: List<MissionControlDiffFileDto> = emptyList(),
    val diffText: String = "",
    val truncated: Boolean = false,
)

@Serializable
data class MissionControlMergeRequestDto(
    val expectedCommitSha: String,
)

@Serializable
data class MissionControlMergeResponseDto(
    val ok: Boolean = false,
    val mergeCommitSha: String? = null,
    val campaign: MissionControlCampaignDto? = null,
)

@Serializable
data class EphemeralIncognitoAttachmentRequestDto(
    val fileName: String,
    val mimeType: String,
    val dataBase64: String,
    val conversationId: String? = null,
)

@Serializable
data class EphemeralIncognitoAttachmentResponseDto(
    val ephemeralAttachmentId: String,
    val fileName: String,
    val mediaType: String,
    val sizeBytes: Long,
)

@Serializable
data class CompanionCapabilitiesDto(
    val chatModesV1: Boolean = false,
    val codeWorkspacesV1: Boolean = false,
    val missionControlV1: Boolean = false,
    val incognitoAttachmentsV1: Boolean = false,
    val buildReleaseV1: Boolean = false,
    val bypassPermissionsV1: Boolean = false,
    val automationsV1: Boolean = false,
)

@Serializable
data class BypassPermissionsRequestDto(
    val enabled: Boolean,
)

@Serializable
data class BypassPermissionsResponseDto(
    val enabled: Boolean = false,
    val pendingDesktopConfirmation: Boolean = false,
)

@Serializable
data class BootstrapResponseDto(
    val hostName: String,
    val protocolVersion: String,
    val capabilities: CompanionCapabilitiesDto = CompanionCapabilitiesDto(),
    val computerCloudStatus: ComputerCloudStatusDto? = null,
    val latestSeq: Long = 0,
    val models: List<ModelOptionDto> = emptyList(),
    val conversations: List<ConversationSummaryDto> = emptyList(),
    val projects: List<ProjectSummaryDto> = emptyList(),
    val activeProjectId: String = "workspace_root",
    val codeWorkspaces: List<CodeWorkspaceSummaryDto> = emptyList(),
    val activeCodeWorkspaceId: String? = null,
    val pendingApprovals: List<ApprovalItemDto> = emptyList(),
    val briefings: List<BriefingSummaryDto> = emptyList(),
    val automations: List<AutomationDto> = emptyList(),
    val bypassPermissions: Boolean = false,
    val tokenExpiresAt: String? = null,
)

@Serializable
data class ChatStartRequestDto(
    val conversationId: String? = null,
    val projectId: String? = null,
    val codeWorkspaceId: String? = null,
    val prompt: String,
    val routeId: String? = null,
    val modelId: String? = null,
    val chatMode: String? = null,
    val budgetUsd: Double? = null,
    val engineId: String? = null,
    val attachmentIds: List<String>? = null,
    /** Incognito-only ephemeral attachment IDs — never persisted to OutboxItem or SQLite. */
    val ephemeralAttachmentIds: List<String>? = null,
    val privacyMode: String? = null,
    val incognitoLocalOnly: Boolean? = null,
    /** Stable outbox id so the PC can ignore a retry of a message it already started. */
    val clientMessageId: String? = null,
    @kotlinx.serialization.Transient val inheritComputerFolder: Boolean = false,
)

@Serializable
data class IncognitoClearRequestDto(
    val conversationId: String,
)

@Serializable
data class ChatStartResponseDto(
    val runId: String,
    val conversationId: String,
    val runActive: Boolean? = null,
)

@Serializable
data class ChatCancelRequestDto(
    val runId: String,
    val conversationId: String? = null,
)

@Serializable
data class AttachmentUploadRequestDto(
    val fileName: String,
    val mimeType: String,
    val dataBase64: String,
    val conversationId: String? = null,
    val projectId: String? = null,
    val clientUploadId: String? = null,
)

@Serializable
data class AttachmentUploadResponseDto(
    val fileId: String,
    val fileName: String,
    val extractionSummary: String? = null,
    val conversationId: String? = null,
)

@Serializable
data class ApprovalDecideRequestDto(
    val decision: String,
    val payloadDigest: String? = null,
)

@Serializable
data class ConversationPatchRequestDto(
    val title: String? = null,
    val pinned: Boolean? = null,
    val archived: Boolean? = null,
)

@Serializable
data class WsEnvelopeDto(
    val seq: Long = 0,
    val occurredAt: String = "",
    val type: String,
    val payload: JsonObject = JsonObject(emptyMap()),
)

@Serializable
data class PendingAttachment(
    val localId: String,
    val fileName: String,
    val mimeType: String,
    val sizeBytes: Long,
    val dataBase64: String,
    val sourceUri: String? = null,
)

@Serializable
data class RetryMessageBinding(
    val conversationId: String? = null,
    val userMessageId: String,
    val prompt: String,
    val attachments: List<PendingAttachment> = emptyList(),
    val expectedAttachmentNames: List<String> = emptyList(),
    val isIncognito: Boolean = false,
    val hasCompletedSideEffect: Boolean = false,
)

@Serializable
data class OutboxItem(
    val id: String,
    val conversationId: String? = null,
    val projectId: String? = null,
    val codeWorkspaceId: String? = null,
    val prompt: String,
    val routeId: String? = null,
    val modelId: String? = null,
    val chatMode: String? = null,
    val budgetUsd: Double? = null,
    val engineId: String? = null,
    val attachments: List<PendingAttachment> = emptyList(),
    val uploadedFileIds: List<String> = emptyList(),
    val uploadConversationId: String? = null,
    val createdAt: String,
    val error: String? = null,
    /** Hold until the conversation's current run finishes; the Mac accepts one run per chat. */
    val waitForRun: Boolean = false,
    /** Kept locally after a permanent rejection until the user retries, edits or dismisses it. */
    val rejected: Boolean = false,
    /** Identifies which paired computer owns this queued message so switching PCs never cross-sends. */
    val computerId: String? = null,
    /** Keeps draft attachments untouched on failure when this item originated from Retry. */
    val preserveDraftOnFailure: Boolean = false,
    val inheritComputerFolder: Boolean = false,
)

enum class ConnectionState {
    UNPAIRED,
    CONNECTING,
    CONNECTED,
    RECONNECTING,
    OFFLINE,
    REVOKED,
}

@Serializable
data class CachedSnapshot(
    val hostName: String = "",
    val supportsChatModes: Boolean = false,
    val supportsCodeWorkspaces: Boolean = false,
    val supportsMissionControl: Boolean = false,
    val supportsIncognitoAttachments: Boolean = false,
    val supportsBuildRelease: Boolean = false,
    val supportsBypassPermissions: Boolean = false,
    val bypassPermissionsEnabled: Boolean = false,
    val models: List<ModelOptionDto> = emptyList(),
    val conversations: List<ConversationSummaryDto> = emptyList(),
    val projects: List<ProjectSummaryDto> = emptyList(),
    val activeProjectId: String = "workspace_root",
    val codeWorkspaces: List<CodeWorkspaceSummaryDto> = emptyList(),
    val activeCodeWorkspaceId: String? = null,
    val briefings: List<BriefingSummaryDto> = emptyList(),
    val automations: List<AutomationDto> = emptyList(),
    val lastUpdatedAt: String? = null,
    val computerId: String? = null,
)

data class CompanionUiState(
    val connectionState: ConnectionState = ConnectionState.UNPAIRED,
    val isDemoMode: Boolean = false,
    val hostName: String = "",
    val serverUrl: String = "",
    val activeComputerId: String? = null,
    val pairedComputers: List<CompanionCredentials> = emptyList(),
    val models: List<ModelOptionDto> = emptyList(),
    val selectedModelValue: String = "auto",
    val supportsChatModes: Boolean = false,
    val supportsCodeWorkspaces: Boolean = false,
    val supportsMissionControl: Boolean = false,
    val supportsIncognitoAttachments: Boolean = false,
    val supportsBuildRelease: Boolean = false,
    val supportsBypassPermissions: Boolean = false,
    val bypassPermissionsEnabled: Boolean = false,
    val conversations: List<ConversationSummaryDto> = emptyList(),
    val activeConversationId: String? = null,
    val activeConversationTitle: String = "New chat",
    val activeMessages: List<ChatMessageDto> = emptyList(),
    val activeMessageOrigins: Map<String, TranscriptOrigin> = emptyMap(),
    val activeTranscriptReconnectPrompt: String? = null,
    val activeRunId: String? = null,
    val projects: List<ProjectSummaryDto> = emptyList(),
    val activeProjectId: String = "workspace_root",
    val codeWorkspaces: List<CodeWorkspaceSummaryDto> = emptyList(),
    val activeCodeWorkspaceId: String? = null,
    /** Local to the open composer. A null workspace inside a choice explicitly detaches it. */
    val chatFolderChoice: ChatFolderChoice? = null,
    val pendingApprovals: List<ApprovalItemDto> = emptyList(),
    val submittingApprovalIds: Set<String> = emptySet(),
    val briefings: List<BriefingSummaryDto> = emptyList(),
    val automations: List<AutomationDto> = emptyList(),
    val busyAutomationId: String? = null,
    val proactiveItems: List<ProactiveInboxItemDto> = emptyList(),
    val proactiveUnreadCount: Int = 0,
    val connections: List<ConnectionItemDto> = emptyList(),
    val isConnectionsLoading: Boolean = false,
    val connectionSharing: ConnectionSharingDto? = null,
    val connectionSharingBusy: Boolean = false,
    val busyConnectionId: String? = null,
    val missionControlCampaigns: List<MissionControlCampaignDto> = emptyList(),
    val missionControlResourcePressure: MissionControlResourcePressureDto? = null,
    val isMissionControlLoading: Boolean = false,
    val activeMissionControlDiff: MissionControlDiffResponseDto? = null,
    val isMissionControlDiffLoading: Boolean = false,
    val missionControlBusyGoalId: String? = null,
    val missionControlBusyStepKey: String? = null,
    val chiefOfStaffBriefing: ChiefOfStaffBriefingDto? = null,
    val chiefOfStaffActiveSpecialists: Int = 0,
    val isChiefOfStaffBusy: Boolean = false,
    val buildRelease: BuildReleaseResponseDto? = null,
    val buildDownloadProgress: Map<String, Long> = emptyMap(),
    val isBuildReleaseLoading: Boolean = false,
    val buildReleaseBusyKey: String? = null,
    val buildPlan: BuildPlanResponseDto? = null,
    val buildPlanWorkspaceId: String? = null,
    val buildPlanProfileId: String? = null,
    val buildPlanPlatform: String? = null,
    val buildPlanKind: String? = null,
    val buildPlanVersion: String? = null,
    val releaseApproval: ReleaseApprovalDto? = null,
    val releaseApprovalPurpose: String? = null,
    val isIncognito: Boolean = false,
    val incognitoLocalOnly: Boolean = false,
    val outbox: List<OutboxItem> = emptyList(),
    val pendingAttachments: List<PendingAttachment> = emptyList(),
    /** S01: volatile memory-only incognito attachments; NEVER persisted to outbox or SQLite. */
    val ephemeralIncognitoAttachments: List<PendingAttachment> = emptyList(),
    val preferences: CompanionPreferences = CompanionPreferences(),
    val isPairingBusy: Boolean = false,
    val isRefreshing: Boolean = false,
    val syncWarning: String? = null,
    val restorableDraft: String? = null,
    val statusMessage: String? = null,
    val errorMessage: String? = null,
    val lastUpdatedAt: String? = null,
    val stopPendingRunId: String? = null,
    /** Standalone mobile Cloud Chat, Direct Cloud Sync & Opt-in Key Vault state (never contains raw API keys). */
    val isStandaloneCloudMode: Boolean = false,
    val cloudChatActive: Boolean = false,
    val preferCloudChat: Boolean = false,
    val cloudWebSearchEnabled: Boolean = true,
    val cloudPlanId: String? = null,
    val cloudPlanName: String? = null,
    val storeSubscriptionOrigin: String? = null,
    val storeProductId: String? = null,
    val storeAccountToken: String = "",
    val pendingStoreReclaim: PendingStoreReclaim? = null,
    val issuedDesktopActivationCode: String? = null,
    val issuedDesktopActivationExpiresAt: Long? = null,
    val issuedDeviceTransferCode: String? = null,
    val issuedDeviceTransferCodeExpiresAt: Long? = null,
    val shownRecoveryKey: String? = null,
    /** Teyrin's sign-in page, to open once in the browser. */
    val passkeyPageUrl: String? = null,
    val passkeyBusy: Boolean = false,
    val passkeys: List<PasskeySummary> = emptyList(),
    val freeStarterEnabled: Boolean = false,
    val hasCloudRecoveryKey: Boolean = false,
    val cloudSyncEnabled: Boolean = false,
    val cloudSyncProviderKeys: Boolean = false,
    val cloudSyncBusy: Boolean = false,
    val cloudSyncLastSyncedAt: String? = null,
    val computerCloudPlanId: String? = null,
    val computerCloudPlanName: String? = null,
    val computerCloudSyncEnabled: Boolean = false,
    val dismissedComputerCloudBannerKey: String? = null,
    val configuredDirectProviders: List<String> = emptyList(),
    val directModels: List<ModelOptionDto> = emptyList(),
    val activeSendDestinationLabel: String = "",
    val pendingOfflineCodePrompt: PendingOfflineCodePrompt? = null,
    val pendingRouteSwitchPrompt: PendingRouteSwitchPrompt? = null,
    /** The computer's plan covers this phone, so nothing has to be asked. */
    val computerPlanCoversPhone: Boolean = false,
    val approximateLocationPreview: String? = null,
    val cloudConnectors: List<CloudConnectorDto> = emptyList(),
    val cloudConnectorsLoaded: Boolean = false,
    val pendingCloudApprovals: List<CloudConnectorApprovalDto> = emptyList(),
    val pendingExternalToolApprovals: List<PendingExternalToolApproval> = emptyList(),
    val externalToolApprovalBusy: Boolean = false,
    val cloudConnectorBusy: Boolean = false,
    val googleWorkspaceIsolatedConversationIds: Set<String> = emptySet(),
    val personalMemories: List<PersonalMemoryEntryV1> = emptyList(),
    val pendingMemorySuggestions: List<PersonalMemoryEntryV1> = emptyList(),
    /** STRICTLY in-memory sensitive "ask_first" candidates — zero disk persistence before "Remember". */
    val pendingSensitiveMemories: List<PendingSensitiveMemoryItem> = emptyList(),
    val activeMemoryNotices: List<MemorySavedNoticeDto> = emptyList(),
    val standaloneProjects: List<StandaloneProjectV1> = emptyList(),
    val enhancedCloudVoiceAvailable: Boolean = false,
    val cloudBriefings: List<CloudBriefingDto> = emptyList(),
    val cloudBriefingRuns: List<CloudBriefingRunDto> = emptyList(),
    val cloudBriefingsBusy: Boolean = false,
) {
    val computerCloudBannerKey: String
        get() = "${activeComputerId.orEmpty()}:${computerCloudPlanId.orEmpty()}:$computerCloudSyncEnabled"

    /** The computer has a plan or synced chats that this phone does not have yet. */
    val canLinkToComputerPlan: Boolean
        get() {
            if (isDemoMode || connectionState != ConnectionState.CONNECTED || cloudSyncBusy) return false
            val needsPlan = !computerCloudPlanName.isNullOrBlank() && cloudPlanName.isNullOrBlank()
            val needsSync = computerCloudSyncEnabled && !cloudSyncEnabled && !hasCloudRecoveryKey
            return needsPlan || needsSync
        }

    val shouldPromptComputerCloudImport: Boolean
        get() = canLinkToComputerPlan && dismissedComputerCloudBannerKey != computerCloudBannerKey
}

/** An open chat stays in the project it was started in; only a new one follows the selection. */
fun CompanionUiState.projectIdForChat(conversationId: String?): String {
    val chat = conversationId?.let { id -> conversations.find { it.id == id } } ?: return activeProjectId
    return chat.projectId?.takeIf { it.isNotBlank() } ?: "workspace_root"
}

/** The project the next message goes to, and so the one the screen must name. */
val CompanionUiState.chatProjectId: String
    get() = projectIdForChat(activeConversationId)

data class ChatFolderChoice(val conversationId: String?, val workspaceId: String?)

/** A computer's last active folder is for Mission Control, never an implicit chat grant. */
val CompanionUiState.chatCodeWorkspaceId: String?
    get() {
        val chat = activeConversationId?.let { id -> conversations.find { it.id == id } }
        if (isIncognito) return null
        val choice = chatFolderChoice?.takeIf { it.conversationId == activeConversationId }
        val wanted = (if (choice != null) choice.workspaceId else chat?.codeWorkspaceId) ?: return null
        if (codeWorkspaces.isEmpty()) {
            // Without a list, a selection made for another project cannot be trusted here.
            return wanted.takeIf { choice == null || chatProjectId == activeProjectId }
        }
        return codeWorkspaces.find { it.id == wanted }
            ?.takeIf { it.projectId == null || it.projectId == chatProjectId }
            ?.id
    }

data class ConversationSearchMatch(
    val conversation: ConversationSummaryDto,
    val matchedSnippet: String? = null,
)

sealed interface TranscriptOrigin {
    data object Empty : TranscriptOrigin
    data object Demo : TranscriptOrigin
    data class Computer(val hostId: String) : TranscriptOrigin
    data class Cloud(val accountId: String, val vaultNamespaceId: String?) : TranscriptOrigin
}

data class PendingRouteSwitchPrompt(
    val prompt: String,
    val requestedModelLabel: String,
    val fallbackModelValue: String,
    val fallbackModelLabel: String,
    val hasPriorHistory: Boolean,
    val reason: String = "unavailable",
    val attachments: List<PendingAttachment> = emptyList(),
)

data class PendingStoreReclaim(
    val purchaseToken: String? = null,
    val productId: String? = null,
    val purchases: List<Pair<String, String>> = emptyList(),
    val errorMessage: String,
)

data class PendingExternalToolApproval(
    val approvalId: String,
    val conversationId: String,
    val toolName: String,
    val title: String,
    val summary: String,
    val targetLabel: String,
    val targetValue: String,
    val arguments: JsonObject,
    val reason: String,
    val createdAt: String,
    val continuationBatchId: String? = null,
    val toolCallId: String? = null,
)

/* ------------------------------------------------------------------------- */
/* Build and release management (additive, 2026-12-06)                       */
/* ------------------------------------------------------------------------- */

@Serializable
data class BuildArtifactDto(
    val artifactId: String = "",
    val buildId: String = "",
    val buildKind: String = "",
    val buildNumber: String = "",
    val commitSha: String = "",
    val fileName: String = "",
    val platform: String = "",
    val projectName: String = "",
    val sha256: String = "",
    val signingStatus: String = "",
    val sizeBytes: Long = 0,
    val version: String = "",
)

@Serializable
data class ReleaseRunDto(
    val attempt: Int = 1,
    val buildId: String? = null,
    val buildNumber: String = "",
    val commitSha: String = "",
    val destinationId: String = "",
    val platform: String = "",
    val runId: String = "",
    val stage: String = "",
    val statusText: String = "",
    val track: String? = null,
    val updatedAt: String = "",
    val version: String = "",
)

@Serializable
data class BuildDestinationDto(
    val defaultTrack: String? = null,
    val id: String = "",
    val kind: String = "",
    val label: String = "",
    val platform: String = "",
    val profileId: String = "",
    val profileName: String = "",
)

@Serializable
data class BuildProfileSummaryDto(
    val platforms: List<String> = emptyList(),
    val profileId: String = "",
    val projectId: String = "",
    val projectName: String = "",
)

@Serializable
data class BuildWorkspaceDto(
    val hostCapable: Boolean = false,
    val id: String = "",
    val name: String = "",
)

@Serializable
data class BuildOperationDto(
    val authorisedCostUsdCents: Long = 0,
    val buildNumber: String = "",
    val commitSha: String = "",
    val detail: String = "",
    val environment: String = "",
    val error: String? = null,
    val estimatedCostUsdCents: Long = 0,
    val finishedAt: String? = null,
    val kind: String = "",
    val operationId: String = "",
    val platform: String = "",
    val profileId: String = "",
    val projectId: String = "",
    val remoteBuildId: String? = null,
    val stage: String = "",
    val status: String = "",
    val stepCount: Int = 0,
    val stepIndex: Int = 0,
    val stepLabel: String = "",
    val updatedAt: String = "",
    val version: String = "",
)

@Serializable
data class BuildReleaseResponseDto(
    val activeBuildIds: List<String> = emptyList(),
    val artifacts: List<BuildArtifactDto> = emptyList(),
    val operations: List<BuildOperationDto> = emptyList(),
    val destinations: List<BuildDestinationDto> = emptyList(),
    val profiles: List<BuildProfileSummaryDto> = emptyList(),
    val runs: List<ReleaseRunDto> = emptyList(),
    val workspaces: List<BuildWorkspaceDto> = emptyList(),
)

@Serializable
data class BuildPlanRequestDto(
    val kind: String,
    val platform: String,
    val profileId: String,
    val version: String? = null,
    val workspaceId: String,
)

@Serializable
data class BuildPlanResponseDto(
    val blockers: List<String> = emptyList(),
    val commands: List<String> = emptyList(),
    val environment: String = "",
    val estimatedCostUsdCents: Long = 0,
    val planId: String = "",
    val platform: String = "",
)

@Serializable
data class BuildStartRequestDto(
    val destinationId: String? = null,
    val kind: String,
    val planId: String,
    val platform: String,
    val profileId: String,
    val track: String? = null,
    val version: String? = null,
    val workspaceId: String,
)

@Serializable
data class BuildStartResponseDto(
    val operation: BuildOperationDto? = null,
    val run: ReleaseRunDto? = null,
    val started: Boolean = false,
)

@Serializable
data class ReleaseApprovalDto(
    val approvalDigest: String = "",
    val fields: List<ApprovalFieldDto> = emptyList(),
    val run: ReleaseRunDto = ReleaseRunDto(),
)

@Serializable
data class ReleaseActionRequestDto(
    val action: String,
    val digest: String? = null,
    val userFraction: Double? = null,
)

@Serializable
data class TokenRenewResponseDto(
    val accessToken: String,
    val deviceId: String,
    val expiresAt: String,
    val protocolVersion: String = "",
)
