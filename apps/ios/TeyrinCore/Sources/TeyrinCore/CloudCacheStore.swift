import Foundation

/// A queued Cloud Sync write bound strictly to the exact account and vault
/// namespace that created it, preventing cross-vault uploads during vault
/// transitions while allowing safe recovery when returning to the original vault.
public struct ScopedPendingSyncRecord: Codable, Equatable, Sendable {
    public var originAccountId: String
    public var originVaultNamespaceId: String
    public var record: SyncPlaintextRecord

    public init(
        originAccountId: String,
        originVaultNamespaceId: String,
        record: SyncPlaintextRecord
    ) {
        self.originAccountId = originAccountId
        self.originVaultNamespaceId = originVaultNamespaceId
        self.record = record
    }
}

public struct CloudCacheSnapshot: Codable, Equatable, Sendable {
    public var cloudAccountId: String?
    public var cloudVaultNamespaceId: String?
    public var conversations: [ConversationSummary]
    public var messagesById: [String: [ChatMessage]]
    public var projects: [Project]
    public var syncedProjects: [SyncedProjectRecord]
    public var personalMemories: [PersonalMemoryRecord]
    /// Memories removed on this phone, without their words, so a computer hears of it.
    public var forgottenMemories: [PersonalMemoryRecord]
    /// One-way keys of what the owner did not want remembered, and when they said so.
    public var declinedMemories: [String: Date]
    public var conversationSecurityById: [String: ConversationSecurityState]
    public var pendingExternalToolApprovals: [PendingExternalToolApproval]
    public var pendingExternalContinuationsByConvId: [String: PendingExternalToolContinuation]
    public var cloudBriefingRuns: [CloudBriefingRun]
    public var pendingSyncRecords: [SyncPlaintextRecord]
    public var pendingSyncByVault: [String: [ScopedPendingSyncRecord]]
    public var computerScopeId: String?
    public var computerConversations: [ConversationSummary]
    public var computerProjects: [Project]
    public var computerMessagesById: [String: [ChatMessage]]
    /// Written while the computer was off.
    public var waitingMessages: [WaitingMessage]

    public init(
        cloudAccountId: String? = nil,
        cloudVaultNamespaceId: String? = nil,
        conversations: [ConversationSummary] = [],
        messagesById: [String: [ChatMessage]] = [:],
        projects: [Project] = [],
        syncedProjects: [SyncedProjectRecord] = [],
        personalMemories: [PersonalMemoryRecord] = [],
        forgottenMemories: [PersonalMemoryRecord] = [],
        declinedMemories: [String: Date] = [:],
        conversationSecurityById: [String: ConversationSecurityState] = [:],
        pendingExternalToolApprovals: [PendingExternalToolApproval] = [],
        pendingExternalContinuationsByConvId: [String: PendingExternalToolContinuation] = [:],
        cloudBriefingRuns: [CloudBriefingRun] = [],
        pendingSyncRecords: [SyncPlaintextRecord] = [],
        pendingSyncByVault: [String: [ScopedPendingSyncRecord]] = [:],
        computerScopeId: String? = nil,
        computerConversations: [ConversationSummary] = [],
        computerProjects: [Project] = [],
        computerMessagesById: [String: [ChatMessage]] = [:],
        waitingMessages: [WaitingMessage] = []
    ) {
        self.cloudAccountId = cloudAccountId
        self.cloudVaultNamespaceId = cloudVaultNamespaceId
        self.conversations = conversations
        self.messagesById = messagesById
        self.projects = projects
        self.syncedProjects = syncedProjects
        self.personalMemories = personalMemories
        self.forgottenMemories = forgottenMemories
        self.declinedMemories = declinedMemories
        self.conversationSecurityById = conversationSecurityById
        self.pendingExternalToolApprovals = pendingExternalToolApprovals
        self.pendingExternalContinuationsByConvId = pendingExternalContinuationsByConvId
        self.cloudBriefingRuns = cloudBriefingRuns
        self.pendingSyncRecords = pendingSyncRecords
        self.pendingSyncByVault = pendingSyncByVault
        self.computerScopeId = computerScopeId
        self.computerConversations = computerConversations
        self.computerProjects = computerProjects
        self.computerMessagesById = computerMessagesById
        self.waitingMessages = waitingMessages
    }

    private enum CodingKeys: String, CodingKey {
        case cloudAccountId
        case cloudVaultNamespaceId
        case conversations
        case messagesById
        case projects
        case syncedProjects
        case personalMemories
        case forgottenMemories
        case declinedMemories
        case conversationSecurityById
        case pendingExternalToolApprovals
        case pendingExternalContinuationsByConvId
        case cloudBriefingRuns
        case pendingSyncRecords
        case pendingSyncByVault
        case computerScopeId
        case computerConversations
        case computerProjects
        case computerMessagesById
        case waitingMessages
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        cloudAccountId = try c.decodeIfPresent(String.self, forKey: .cloudAccountId)
        cloudVaultNamespaceId = try c.decodeIfPresent(String.self, forKey: .cloudVaultNamespaceId)
        conversations = try c.decodeIfPresent([ConversationSummary].self, forKey: .conversations) ?? []
        messagesById = try c.decodeIfPresent([String: [ChatMessage]].self, forKey: .messagesById) ?? [:]
        projects = try c.decodeIfPresent([Project].self, forKey: .projects) ?? []
        syncedProjects = try c.decodeIfPresent([SyncedProjectRecord].self, forKey: .syncedProjects) ?? []
        personalMemories = try c.decodeIfPresent([PersonalMemoryRecord].self, forKey: .personalMemories) ?? []
        forgottenMemories = try c.decodeIfPresent([PersonalMemoryRecord].self, forKey: .forgottenMemories) ?? []
        declinedMemories = try c.decodeIfPresent([String: Date].self, forKey: .declinedMemories) ?? [:]
        conversationSecurityById = try c.decodeIfPresent([String: ConversationSecurityState].self, forKey: .conversationSecurityById) ?? [:]
        pendingExternalToolApprovals = try c.decodeIfPresent([PendingExternalToolApproval].self, forKey: .pendingExternalToolApprovals) ?? []
        pendingExternalContinuationsByConvId = try c.decodeIfPresent([String: PendingExternalToolContinuation].self, forKey: .pendingExternalContinuationsByConvId) ?? [:]
        cloudBriefingRuns = try c.decodeIfPresent([CloudBriefingRun].self, forKey: .cloudBriefingRuns) ?? []
        pendingSyncRecords = try c.decodeIfPresent([SyncPlaintextRecord].self, forKey: .pendingSyncRecords) ?? []
        pendingSyncByVault = try c.decodeIfPresent([String: [ScopedPendingSyncRecord]].self, forKey: .pendingSyncByVault) ?? [:]
        computerScopeId = try c.decodeIfPresent(String.self, forKey: .computerScopeId)
        computerConversations = try c.decodeIfPresent([ConversationSummary].self, forKey: .computerConversations) ?? []
        computerProjects = try c.decodeIfPresent([Project].self, forKey: .computerProjects) ?? []
        computerMessagesById = try c.decodeIfPresent([String: [ChatMessage]].self, forKey: .computerMessagesById) ?? [:]
        waitingMessages = try c.decodeIfPresent([WaitingMessage].self, forKey: .waitingMessages) ?? []
    }
}

public protocol CloudCacheStore: Sendable {
    func load() -> CloudCacheSnapshot
    func save(_ snapshot: CloudCacheSnapshot) throws
    func clear()
}

/// Persists ordinary Cloud Sync chat cache, projects, and durable failed-write
/// queue together in Application Support under `.completeFileProtection`,
/// excluded from iCloud backups.
public final class DiskCloudCacheStore: CloudCacheStore, @unchecked Sendable {
    private let fileURL: URL
    private let lock = NSLock()

    public init(fileURL: URL? = nil) {
        if let fileURL {
            self.fileURL = fileURL
        } else {
            let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            self.fileURL = base
                .appending(path: "Teyrin", directoryHint: .isDirectory)
                .appending(path: "cloud_cache_v1.json")
        }
    }

    public func load() -> CloudCacheSnapshot {
        lock.lock()
        defer { lock.unlock() }
        guard let data = try? Data(contentsOf: fileURL),
              let decoded = try? JSONDecoder().decode(CloudCacheSnapshot.self, from: data)
        else {
            return CloudCacheSnapshot()
        }
        return decoded
    }

    public func save(_ snapshot: CloudCacheSnapshot) throws {
        lock.lock()
        defer { lock.unlock() }
        let dir = fileURL.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(snapshot)
        try data.write(to: fileURL, options: [.atomic, .completeFileProtection])
        var resourceValues = URLResourceValues()
        resourceValues.isExcludedFromBackup = true
        var mutableURL = fileURL
        try? mutableURL.setResourceValues(resourceValues)
    }

    public func clear() {
        lock.lock()
        defer { lock.unlock() }
        try? FileManager.default.removeItem(at: fileURL)
    }
}

public final class InMemoryCloudCacheStore: CloudCacheStore, @unchecked Sendable {
    private let lock = NSLock()
    private var snapshot: CloudCacheSnapshot

    public init(initial: CloudCacheSnapshot = CloudCacheSnapshot()) {
        self.snapshot = initial
    }

    public func load() -> CloudCacheSnapshot {
        lock.lock()
        defer { lock.unlock() }
        return snapshot
    }

    public func save(_ snapshot: CloudCacheSnapshot) throws {
        lock.lock()
        defer { lock.unlock() }
        self.snapshot = snapshot
    }

    public func clear() {
        lock.lock()
        defer { lock.unlock() }
        self.snapshot = CloudCacheSnapshot()
    }
}
