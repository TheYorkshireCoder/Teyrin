import Foundation

// The messages between the phone and the computer. The source of truth is
// packages/companion-protocol/src/schemas.ts.

/// What a paired phone needs to reach its computer. Kept only in the Keychain.
public struct Credentials: Codable, Equatable, Sendable {
    public var serverUrl: String
    public var accessToken: String
    public var deviceId: String
    public var hostName: String
    public var fingerprint: String

    public init(serverUrl: String, accessToken: String, deviceId: String, hostName: String, fingerprint: String) {
        self.serverUrl = serverUrl
        self.accessToken = accessToken
        self.deviceId = deviceId
        self.hostName = hostName
        self.fingerprint = fingerprint
    }
}

public struct PairRequest: Codable, Sendable {
    public var pairingCode: String
    public var deviceName: String
    public var platform = "ios"
    public var appVersion: String
}

public struct PairResponse: Codable, Sendable {
    public var deviceId: String
    public var accessToken: String
    public var hostName: String
}

public struct TokenRenewal: Codable, Sendable {
    public var accessToken: String
}

public struct CloudSyncHandoffResponse: Codable, Equatable, Sendable {
    public var activationCode: String?
    public var billingUrl: String?
    public var planId: String?
    public var planName: String?
    public var recoveryKey: String?
    @Lenient public var syncEnabled: Bool
    @Lenient public var syncProviderKeys: Bool
    public var syncServiceUrl: String?
}

public struct PendingOfflineCodePrompt: Equatable, Sendable {
    public let prompt: String
    public let computerName: String
    public let workspaceName: String

    public init(prompt: String, computerName: String, workspaceName: String) {
        self.prompt = prompt
        self.computerName = computerName
        self.workspaceName = workspaceName
    }
}

public struct PendingRouteSwitchPrompt: Equatable, Sendable {
    public let prompt: String
    public let requestedModelLabel: String
    public let fallbackModelValue: String
    public let fallbackModelLabel: String
    public let hasPriorHistory: Bool

    public init(
        prompt: String,
        requestedModelLabel: String,
        fallbackModelValue: String,
        fallbackModelLabel: String,
        hasPriorHistory: Bool
    ) {
        self.prompt = prompt
        self.requestedModelLabel = requestedModelLabel
        self.fallbackModelValue = fallbackModelValue
        self.fallbackModelLabel = fallbackModelLabel
        self.hasPriorHistory = hasPriorHistory
    }
}

public enum CloudDeleteScope: Equatable, Sendable {
    case localOnly
    case everywhere
}

public struct ModelOption: Codable, Equatable, Identifiable, Sendable {
    public var value: String
    public var routeId: String
    public var modelId: String?
    public var label: String
    @Lenient public var provider: String
    @Lenient public var local: Bool
    public var id: String { value }
}

public struct ConversationSummary: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var title: String
    public var updatedAt: String
    @Lenient public var pinned: Bool
    @Lenient public var archived: Bool
    public var projectId: String?
    public var codeWorkspaceId: String?
    @Lenient public var preview: String
    @Lenient public var hasActiveRun: Bool
}

public struct ToolStep: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var name: String
    public var label: String
    public var status: String
    public var argsPreview: String?
    public var durationMs: Int?
}

extension ConversationSummary {
    public init(
        id: String,
        title: String,
        updatedAt: Date,
        pinned: Bool = false,
        archived: Bool = false,
        projectId: String? = nil,
        preview: String = ""
    ) {
        self.init(
            id: id,
            title: title,
            updatedAt: updatedAt.iso8601,
            pinned: pinned,
            archived: archived,
            projectId: projectId,
            codeWorkspaceId: nil,
            preview: preview,
            hasActiveRun: false
        )
    }

    public var date: Date { Date(iso8601: updatedAt) ?? .distantPast }
}

public struct Citation: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var title: String
    public var locator: String
}

public struct ArtifactRef: Codable, Equatable, Identifiable, Sendable {
    public var artifactId: String
    public var versionId: String
    public var title: String
    public var format: String
    @Lenient public var sizeBytes: Int
    public var id: String { "\(artifactId)/\(versionId)" }
}

public struct ChatMessage: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var role: String
    @Lenient public var content: String
    @Lenient public var createdAt: String
    public var thinking: String?
    public var modelLabel: String?
    public var routeReason: String?
    public var costUsd: Double?
    @Lenient public var toolSteps: [ToolStep]
    @Lenient public var citations: [Citation]
    @Lenient public var artifacts: [ArtifactRef]
    @Lenient public var attachedNames: [String]

    public init(
        id: String, role: String, content: String, createdAt: String = Date.now.iso8601,
        thinking: String? = nil, modelLabel: String? = nil, costUsd: Double? = nil,
        toolSteps: [ToolStep] = [], citations: [Citation] = [], attachedNames: [String] = []
    ) {
        self.id = id
        self.role = role
        self.content = content
        self.createdAt = createdAt
        self.thinking = thinking
        self.modelLabel = modelLabel
        self.costUsd = costUsd
        self.toolSteps = toolSteps
        self.citations = citations
        self.artifacts = []
        self.attachedNames = attachedNames
    }
}

public struct ConversationDetail: Codable, Sendable {
    public var id: String
    public var title: String
    public var activeRunId: String?
    @Lenient public var messages: [ChatMessage]
}

public struct Project: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var name: String
    public var description: String?
    @Lenient public var conversationCount: Int
    public var parentProjectId: String?
}

public struct CodeWorkspace: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var name: String
    public var projectId: String?
    public var branch: String?
}

public struct ProjectsResponse: Codable, Sendable {
    public var activeProjectId: String
    @Lenient public var projects: [Project]
    @Lenient public var codeWorkspaces: [CodeWorkspace]
    public var activeCodeWorkspaceId: String?
}

public struct ApprovalField: Codable, Equatable, Sendable {
    public var label: String
    public var value: String

    public init(label: String, value: String) {
        self.label = label
        self.value = value
    }
}

public struct ApprovalScope: Codable, Equatable, Sendable {
    public var workspaceId: String?
    public var worktreePath: String?
    public var targetBranch: String?
    public var targetOrigin: String?
    @Lenient public var permittedDomains: [String]
}

public struct Approval: Codable, Equatable, Identifiable, Sendable {
    /// Missing means the computer is too old to say, so nothing wider than
    /// "once" is offered.
    @Lenient public var allowAlwaysPermitted: Bool
    public var approvalId: String
    public var conversationId: String?
    public var destination: String?
    public var expectedHeadSha: String?
    @Lenient public var fields: [ApprovalField]
    public var payloadDigest: String
    @Lenient public var payloadText: String
    public var scope: ApprovalScope?
    @Lenient public var summary: String
    public var title: String
    public var id: String { approvalId }
}

public struct Automation: Codable, Equatable, Identifiable, Sendable {
    public var scheduleId: String
    public var name: String
    @Lenient public var enabled: Bool
    @Lenient public var when: String
    public var id: String { scheduleId }
}

public struct AutomationsResponse: Codable, Sendable {
    @Lenient public var automations: [Automation]
}

public struct Capabilities: Codable, Equatable, Sendable {
    @Lenient public var chatModesV1: Bool
    @Lenient public var bypassPermissionsV1: Bool
    @Lenient public var incognitoAttachmentsV1: Bool

    public init(chatModes: Bool = false, bypassPermissions: Bool = false, incognitoAttachments: Bool = false) {
        chatModesV1 = chatModes
        bypassPermissionsV1 = bypassPermissions
        incognitoAttachmentsV1 = incognitoAttachments
    }
}

public struct Bootstrap: Codable, Sendable {
    public var hostName: String
    public var capabilities: Capabilities?
    @Lenient public var latestSeq: Int
    @Lenient public var models: [ModelOption]
    @Lenient public var conversations: [ConversationSummary]
    @Lenient public var projects: [Project]
    public var activeProjectId: String?
    @Lenient public var codeWorkspaces: [CodeWorkspace]
    public var activeCodeWorkspaceId: String?
    @Lenient public var pendingApprovals: [Approval]
    @Lenient public var automations: [Automation]
    @Lenient public var bypassPermissions: Bool
    public var tokenExpiresAt: String?
}

public struct ChatStart: Codable, Equatable, Sendable {
    public var conversationId: String?
    public var projectId: String?
    public var codeWorkspaceId: String?
    public var prompt: String
    public var routeId: String?
    public var modelId: String?
    public var chatMode: String?
    public var attachmentIds: [String]?
    public var ephemeralAttachmentIds: [String]?
    public var privacyMode: String?
    public var incognitoLocalOnly: Bool?
    /// The same for every try, so the computer can ignore a repeat of a
    /// message it already started.
    public var clientMessageId: String?
}

public struct ChatStarted: Codable, Sendable {
    public var runId: String
    public var conversationId: String
    public var runActive: Bool?
}

public struct AttachmentUpload: Codable, Sendable {
    public var fileName: String
    public var mimeType: String
    public var dataBase64: String
    public var conversationId: String?
    public var projectId: String?
    public var clientUploadId: String?
}

public struct AttachmentUploaded: Codable, Sendable {
    public var fileId: String?
    public var ephemeralAttachmentId: String?
    public var conversationId: String?
}

public struct BypassPermissions: Codable, Sendable {
    @Lenient public var enabled: Bool
    @Lenient public var pendingDesktopConfirmation: Bool
}

/// Something the owner has picked and not sent yet. Held in memory only.
public struct Attachment: Equatable, Identifiable, Sendable {
    public static let maxBytes = 10 * 1024 * 1024
    public static let maxIncognitoBytes = 8 * 1024 * 1024

    public let id = UUID()
    public var fileName: String
    public var mimeType: String
    public var data: Data

    public init(fileName: String, mimeType: String, data: Data) {
        self.fileName = fileName
        self.mimeType = mimeType
        self.data = data
    }
}

public struct LiveEvent: Codable, Sendable {
    @Lenient public var seq: Int
    public var type: String
    public var payload: JSONValue?
}

public struct MissionControlCampaign: Codable, Equatable, Identifiable, Sendable {
    public var goalRunId: String
    public var conversationId: String?
    public var projectId: String?
    public var title: String
    public var status: String
    @Lenient public var activeConcurrency: Int
    @Lenient public var maxConcurrency: Int
    public var verifiedCommitSha: String?
    public var baseBranch: String?
    public var verificationSummary: String?
    @Lenient public var worktreeMissing: Bool
    @Lenient public var updatedAt: String
    public var id: String { goalRunId }

    public var isActivelyRunning: Bool {
        ["running", "in_progress", "implementing", "verifying", "planning", "queued"]
            .contains(status.lowercased()) || activeConcurrency > 0
    }
}

public struct MissionControlResponse: Codable, Sendable {
    @Lenient public var campaigns: [MissionControlCampaign]
}

public struct MissionControlDismissResponse: Codable, Sendable {
    @Lenient public var ok: Bool
    @Lenient public var goalRunId: String
    @Lenient public var removed: Bool
}

public struct ChiefOfStaffSection: Codable, Equatable, Sendable {
    @Lenient public var kind: String
    @Lenient public var title: String
    @Lenient public var items: [String]
}

public struct ChiefOfStaffSourceCoverage: Codable, Equatable, Sendable {
    @Lenient public var source: String
    @Lenient public var status: String
    public var detail: String?
    public var checkedAt: String?
    public var windowLabel: String?
    public var account: String?
}

public struct ChiefOfStaffProposal: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    @Lenient public var targetAgentId: String
    @Lenient public var targetAgentName: String
    @Lenient public var roleTemplate: String
    @Lenient public var objective: String
    @Lenient public var rationale: String
    @Lenient public var estimatedCostUsdCents: Int
    @Lenient public var requiresOwnerApproval: Bool
    public var status: String?
    public var blockedReason: String?
    public var attemptId: String?
    public var resultId: String?
    public var resultSummary: String?
    public var hidden: Bool?
}

public struct ChiefOfStaffBriefing: Codable, Equatable, Sendable {
    @Lenient public var generatedAt: String
    public var agentId: String?
    public var headline: String?
    @Lenient public var summary: String
    @Lenient public var activeProjectCount: Int
    @Lenient public var activeSpecialistCount: Int
    @Lenient public var pendingInboxCount: Int
    @Lenient public var spentTodayUsdCents: Int
    @Lenient public var priorities: [String]
    @Lenient public var sections: [ChiefOfStaffSection]
    @Lenient public var proposals: [ChiefOfStaffProposal]
    @Lenient public var dismissedProposalIds: [String]
    @Lenient public var usedAiSynthesis: Bool
    @Lenient public var coverage: [ChiefOfStaffSourceCoverage]
}

public struct ChiefOfStaffResponse: Codable, Equatable, Sendable {
    public var briefing: ChiefOfStaffBriefing?
    @Lenient public var activeSpecialistCount: Int
}

public struct ChiefOfStaffApproveResponse: Codable, Equatable, Sendable {
    @Lenient public var ok: Bool
    public var status: String?
    @Lenient public var summary: String
    @Lenient public var targetAgentName: String
    public var blockedReason: String?
    public var error: String?
}

extension Date {
    public var iso8601: String { formatted(.iso8601) }

    public init?(iso8601 text: String) {
        let withFraction = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        guard let date = (try? withFraction.parse(text)) ?? (try? Date.ISO8601FormatStyle().parse(text)) else {
            return nil
        }
        self = date
    }
}
