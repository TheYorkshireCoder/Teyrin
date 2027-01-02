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
    /// The owner said yes to sharing the plan while making the pairing code.
    public var cloudHandoffReady: Bool?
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

public struct PendingVisionModelSwitchPrompt: Equatable, Sendable {
    public let prompt: String
    public let currentModelLabel: String
    public let visionModelValue: String
    public let visionModelLabel: String

    public init(
        prompt: String,
        currentModelLabel: String,
        visionModelValue: String,
        visionModelLabel: String
    ) {
        self.prompt = prompt
        self.currentModelLabel = currentModelLabel
        self.visionModelValue = visionModelValue
        self.visionModelLabel = visionModelLabel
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
    /// Costs nothing to use.
    @Lenient public var free: Bool = false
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
    /// What the source was used for.
    public var claim: String?
}

public struct ArtifactRef: Codable, Equatable, Identifiable, Sendable {
    public var artifactId: String
    public var versionId: String
    public var title: String
    public var format: String
    @Lenient public var sizeBytes: Int
    public var id: String { "\(artifactId)/\(versionId)" }
}

public struct GeneratedImageAttachment: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var prompt: String
    public var model: String
    public var mimeType: String
    public var width: Int
    public var height: Int
    public var localFileName: String

    public init(
        id: String,
        prompt: String,
        model: String,
        mimeType: String,
        width: Int,
        height: Int,
        localFileName: String
    ) {
        self.id = id
        self.prompt = prompt
        self.model = model
        self.mimeType = mimeType
        self.width = width
        self.height = height
        self.localFileName = localFileName
    }
}

public struct ChatMessage: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    public var role: String
    @Lenient public var content: String
    /// The answer with its charts and cards. `content` then holds the same in words.
    public var richContent: String?
    @Lenient public var createdAt: String
    public var thinking: String?
    public var modelLabel: String?
    public var routeReason: String?
    public var costUsd: Double?
    /// "stopped", "interrupted" or "failed" when the answer ended early.
    public var outcome: String?
    /// Deferred response-reset marker: keeps streamed text visible until replacement deltas arrive.
    public var pendingReset: Bool?
    /// Saved facts that fit the question. Kept on this phone only.
    @Lenient public var memoriesUsed: [MemoryUsed]
    @Lenient public var toolSteps: [ToolStep]
    @Lenient public var citations: [Citation]
    @Lenient public var artifacts: [ArtifactRef]
    @Lenient public var attachedNames: [String]
    @Lenient public var generatedImages: [GeneratedImageAttachment]

    public init(
        id: String, role: String, content: String, createdAt: String = Date.now.iso8601,
        thinking: String? = nil, modelLabel: String? = nil, costUsd: Double? = nil,
        toolSteps: [ToolStep] = [], citations: [Citation] = [], attachedNames: [String] = [],
        generatedImages: [GeneratedImageAttachment] = [], richContent: String? = nil
    ) {
        self.id = id
        self.role = role
        self.content = content
        self.richContent = richContent
        self.createdAt = createdAt
        self.thinking = thinking
        self.modelLabel = modelLabel
        self.costUsd = costUsd
        self.toolSteps = toolSteps
        self.citations = citations
        self.memoriesUsed = []
        self.artifacts = []
        self.attachedNames = attachedNames
        self.generatedImages = generatedImages
    }
}

public struct ConversationDetail: Codable, Sendable {
    public var id: String
    public var title: String
    public var activeRunId: String?
    @Lenient public var messages: [ChatMessage]
    /// The newest answer may be read by the plan's natural voice. Missing means no.
    public var naturalVoiceAllowed: Bool?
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
    public var computerCloudStatus: ComputerCloudStatus?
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

/// Polished, plain-English presentation for a `ChiefOfStaffBriefing` (including graceful
/// fallback formatting when an older desktop sends legacy `"specialist(s)"`, `"$0.00 spent today"`,
/// `"Checks have not run recently"`, or `"Commitments: off"` copy).
public struct ChiefOfStaffBriefingPresentation: Equatable, Sendable {
    public let headline: String
    public let summary: String
    /// Non-nil ONLY for genuine source failures (`failed`, `error`, `unavailable`, `partial`)
    /// so error red is NEVER used for `"Commitments: off"` or idle/unconfigured sources.
    public let errorMessage: String?
    /// Soft secondary status line (omitted when idle/empty with no active checks).
    public let mutedStatusMessage: String?
    public let isIdle: Bool

    public init(
        headline: String,
        summary: String,
        errorMessage: String?,
        mutedStatusMessage: String?,
        isIdle: Bool
    ) {
        self.headline = headline
        self.summary = summary
        self.errorMessage = errorMessage
        self.mutedStatusMessage = mutedStatusMessage
        self.isIdle = isIdle
    }
}

public extension ChiefOfStaffBriefing {
    func formattedPresentation(hasAutomations: Bool = false) -> ChiefOfStaffBriefingPresentation {
        let hasSections = sections.contains { !$0.items.isEmpty }
        let hasVisibleProposals = proposals.contains { !dismissedProposalIds.contains($0.id) }
        let desktopHasNoActivity = activeSpecialistCount == 0
            && activeProjectCount == 0
            && pendingInboxCount == 0
            && spentTodayUsdCents == 0
            && !hasSections
            && !hasVisibleProposals
            && priorities.isEmpty
        let isIdleEmpty = desktopHasNoActivity && !hasAutomations

        let rawHeadline = (headline ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawSummary = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let lowerHeadline = rawHeadline.lowercased()
        let lowerSummary = rawSummary.lowercased()

        let looksLikeIdleStaleWarning = lowerHeadline.contains("checks have not run recently")
            || lowerHeadline.contains("brief may be incomplete")
            || lowerSummary.contains("0 active specialist(s)")
            || lowerSummary.contains("0 active specialists across 0")

        let finalHeadline: String
        let finalSummary: String
        if (isIdleEmpty && rawHeadline.isEmpty) || (desktopHasNoActivity && looksLikeIdleStaleWarning) {
            finalHeadline = "Ready when you are"
            finalSummary = "Tap Brief me for an overview, or add a scheduled briefing with +."
        } else {
            let cleanedHeadline = Self.cleanLegacyCopy(rawHeadline, stripZeroSpend: spentTodayUsdCents == 0)
            let cleanedSummary = Self.cleanLegacyCopy(rawSummary, stripZeroSpend: spentTodayUsdCents == 0)
            finalHeadline = cleanedHeadline.isEmpty ? "Daily brief" : cleanedHeadline
            finalSummary = cleanedSummary
        }

        // Separate real failures (red) from calm informational/off statuses (muted secondary text).
        let failureStatuses: Set<String> = ["error", "failed", "unavailable", "partial"]
        var realFailures: [String] = []
        var mutedNotes: [String] = []
        var freshItems: [String] = []

        for item in coverage where item.source != "specialists" {
            let st = item.status.lowercased()
            if failureStatuses.contains(st) {
                if item.source == "calendar" && st == "partial" {
                    realFailures.append("Calendar check was partial (\(item.detail ?? "one account failed")).")
                } else if item.source == "calendar" {
                    realFailures.append("Calendar unavailable. Meeting preparation may be incomplete.")
                } else {
                    realFailures.append("\(item.source.capitalized): \(st.replacingOccurrences(of: "_", with: " "))")
                }
            } else if st == "fresh" || st == "ok" || st == "demo" {
                freshItems.append("\(item.source.capitalized): \(st.replacingOccurrences(of: "_", with: " "))")
            } else if st == "not_connected" {
                continue
            } else {
                // Soft/informational states (`off`, `paused`, `never_checked`, `stale`):
                // NEVER render in red, and omit completely when the desktop Chief of Staff has no activity!
                if !desktopHasNoActivity {
                    mutedNotes.append("\(item.source.capitalized): \(st.replacingOccurrences(of: "_", with: " "))")
                }
            }
        }

        let errorText = realFailures.isEmpty ? nil : realFailures.joined(separator: " · ")
        let mutedText: String?
        if !mutedNotes.isEmpty {
            mutedText = mutedNotes.joined(separator: " · ")
        } else if !freshItems.isEmpty && !desktopHasNoActivity {
            mutedText = "Checked — \(freshItems.joined(separator: " · "))"
        } else {
            mutedText = nil
        }

        return ChiefOfStaffBriefingPresentation(
            headline: finalHeadline,
            summary: finalSummary,
            errorMessage: errorText,
            mutedStatusMessage: mutedText,
            isIdle: desktopHasNoActivity
        )
    }

    private static func cleanLegacyCopy(_ text: String, stripZeroSpend: Bool) -> String {
        var out = text
        // Fix awkward "(s)" pluralisation like "0 active specialist(s)", "1 unread inbox item(s)".
        if let regex = try? NSRegularExpression(pattern: #"(\d+)((?:\s+[A-Za-z-]+)*\s+)([A-Za-z-]+)\(s\)"#) {
            let ns = out as NSString
            let matches = regex.matches(in: out, range: NSRange(location: 0, length: ns.length))
            if !matches.isEmpty {
                var rebuilt = ""
                var cursor = 0
                for m in matches {
                    rebuilt += ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
                    let numStr = ns.substring(with: m.range(at: 1))
                    let middle = ns.substring(with: m.range(at: 2))
                    let noun = ns.substring(with: m.range(at: 3))
                    let count = Int(numStr) ?? 0
                    rebuilt += "\(numStr)\(middle)\(count == 1 ? noun : "\(noun)s")"
                    cursor = m.range.location + m.range.length
                }
                rebuilt += ns.substring(from: cursor)
                out = rebuilt
            }
        }
        if stripZeroSpend {
            out = out.replacingOccurrences(
                of: #"(?:\s*[;·•-]\s*)?[$£€]0\.00\s+spent\s+today\.?"#,
                with: "",
                options: [.regularExpression, .caseInsensitive]
            )
            out = out.trimmingCharacters(in: .whitespacesAndNewlines)
            if out.hasSuffix(";") {
                out.removeLast()
                out = out.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return out
    }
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
