import Foundation
import Observation

/// Provenance of the transcript currently displayed in `OpenChat`.
public enum TranscriptOrigin: Equatable, Sendable {
    case empty
    case demo
    case computer(hostId: String)
    case cloud(accountId: String, vaultNamespaceId: String?)
}

/// The chat on screen.
public struct OpenChat: Equatable, Sendable {
    /// Changes whenever another chat is opened, so a late answer to the last
    /// one is never shown in this one.
    let token = UUID()
    public internal(set) var id: String?
    public internal(set) var title = "New chat"
    public internal(set) var messages: [ChatMessage] = []
    public internal(set) var messageOrigins: [String: TranscriptOrigin] = [:]
    public internal(set) var transcriptOrigin: TranscriptOrigin = .empty
    public internal(set) var reconnectPrompt: String?
    public internal(set) var activeRunId: String?
    public internal(set) var isSending = false
    public internal(set) var isStopping = false
    public internal(set) var isLoading = false
    public internal(set) var isIncognito = false
    public var isLocalOnly = false
    public var draft = ""
    public var attachments: [Attachment] = []

    public var isWorking: Bool { isSending || activeRunId != nil }
}

/// Everything the app shows, and what it does about it.
@MainActor @Observable
public final class AppStore {
    public enum Phase: Equatable { case unpaired, demo, paired, standalone }
    public enum Connection: Equatable { case connecting, connected, offline }

    public private(set) var phase: Phase
    public private(set) var connection = Connection.connecting
    /// Why the computer can't be reached, in words.
    public private(set) var connectionProblem: String?
    public private(set) var isPairing = false
    public private(set) var hostName = ""
    public private(set) var hasLoaded = false
    public private(set) var models: [ModelOption] = []
    public private(set) var conversations: [ConversationSummary] = []
    public private(set) var projects: [Project] = []
    public private(set) var activeProjectId = "workspace_root"
    public private(set) var approvals: [Approval] = []
    public private(set) var automations: [Automation] = []
    public private(set) var chiefOfStaffBriefing: ChiefOfStaffBriefing?
    public private(set) var codingRuns: [MissionControlCampaign] = []
    public private(set) var isBriefBusy = false
    public private(set) var capabilities = Capabilities()
    public private(set) var isWorkingWithoutAsking = false
    /// Standalone Cloud Chat, Direct Encrypted Cloud Sync & Opt-In Key Vault state (never contains raw API keys).
    public private(set) var cloudPlanId: String?
    public private(set) var cloudPlanName: String?
    public private(set) var freeStarterEnabled = false
    public private(set) var cloudSyncEnabled = false
    public private(set) var cloudSyncProviderKeys = false
    public private(set) var cloudSyncBusy = false
    public private(set) var cloudSyncLastSyncedAt: String?
    public private(set) var configuredDirectProviders: [String] = []
    public private(set) var directModels: [ModelOption] = []
    public private(set) var preferCloudChat = false
    public private(set) var pendingOfflineCodePrompt: PendingOfflineCodePrompt?
    public private(set) var pendingRouteSwitchPrompt: PendingRouteSwitchPrompt?
    public private(set) var pendingKeySyncConsentFromImport = false
    public private(set) var approximateLocationPreview: String?
    public var chat = OpenChat()
    /// One thing to tell the owner. Cleared when they dismiss it.
    public var notice: String?

    public var selectedModel: String { didSet { defaults.set(selectedModel, forKey: "model") } }
    public var selectedMode: String { didSet { defaults.set(selectedMode, forKey: "mode") } }
    public var asksForFace: Bool { didSet { defaults.set(asksForFace, forKey: "asksForFace") } }
    public var notificationsEnabled: Bool { didSet { defaults.set(notificationsEnabled, forKey: "notificationsEnabled") } }
    public var locationSharingEnabled: Bool {
        didSet {
            defaults.set(locationSharingEnabled, forKey: "locationSharingEnabled")
            if !locationSharingEnabled {
                approximateLocationPreview = nil
            }
        }
    }

    public var isCloudChatActive: Bool {
        let hasDirect = !directModels.isEmpty
        return hasDirect && (phase == .standalone || preferCloudChat || (phase == .paired && connection != .connected))
    }

    public var activeSendDestinationLabel: String {
        let cleanHost = hostName.isEmpty ? "this computer" : hostName
        if chat.isIncognito { return "Incognito · On \(cleanHost)" }
        let account = vault.loadCloudAccount()
        let computerOnline = phase == .paired && computer != nil && connection == .connected
        if account.hasAnyDirectAi && (phase == .standalone || preferCloudChat || !computerOnline) {
            let route: (providerId: String, modelId: String, token: String)?
            if selectedModel.isEmpty || selectedModel == "auto" {
                route = pickDefaultDirectRoute(account)
            } else {
                route = resolveExactDirectRoute(account)
            }
            guard let route else { return "Cloud · Choose an available model" }
            let val = "\(URLSessionDirectAiClient.directModelPrefix)\(route.providerId):\(route.modelId)"
            let opt = directModels.first { $0.value == val }
            let providerName = opt?.provider ?? URLSessionDirectAiClient.providerDisplayName(route.providerId)
            let modelName = opt?.label ?? route.modelId
            let caps = URLSessionDirectAiClient.directRouteCapabilities(providerId: route.providerId, modelId: route.modelId)
            let suffix = caps.supportsAttachments ? "" : " · Text only"
            return "Cloud · \(providerName) (\(modelName))\(suffix)"
        }
        if computerOnline { return "On \(cleanHost)" }
        if phase == .paired { return "Computer offline · \(cleanHost)" }
        if phase == .demo { return "Demo preview" }
        return "No destination connected"
    }

    private var codeWorkspaces: [CodeWorkspace] = []
    private var activeCodeWorkspaceId: String?
    private struct AttachmentFingerprint: Equatable {
        let fileName: String
        let mimeType: String
        let data: Data
    }

    private struct SubmissionFingerprint: Equatable {
        let conversationId: String?
        let prompt: String
        let projectId: String?
        let codeWorkspaceId: String?
        let mode: String?
        let selectedModel: String
        let isIncognito: Bool
        let isLocalOnly: Bool
        let attachments: [AttachmentFingerprint]
    }

    private var drafts: [String: String] = [:]
    /// The last message that may or may not have arrived. Sending the exact same
    /// submission again reuses its id, so the computer can't start it twice.
    private var uncertain: (id: String, fingerprint: SubmissionFingerprint)?
    private var early: [JSONValue] = []
    private var finishedRuns: [String] = []
    private var sequence = 0
    private var isSynced = false
    private var computer: (any Computer)?
    private var session: Task<Void, Never>?
    private var refreshing: Task<Void, Never>?
    private var dailyBriefTask: Task<Void, Never>?
    private var pairingGeneration: UInt64 = 0
    private var directTask: Task<Void, Never>?
    /// Independently confirmed paired-computer history (never mutated by Cloud Sync).
    private var computerConversations: [ConversationSummary] = []
    private var computerProjects: [Project] = []
    private var computerMessagesById: [String: [ChatMessage]] = [:]
    /// Cloud-origin history for the currently signed-in cloud identity / vault only.
    private var cloudConversations: [ConversationSummary] = []
    private var cloudProjects: [Project] = []
    private var localCloudMessages: [String: [ChatMessage]] = [:]
    /// Pending sync edits strictly isolated by origin vault namespaceId.
    private var pendingSyncByVault: [String: [ScopedPendingSyncRecord]] = [:]
    private var cloudAccountGeneration: UInt64 = 0
    private var keySyncConsentGeneration: UInt64 = 0
    private var activeSyncToken: UUID?
    private var activeComputerScopeId: String? { vault.load()?.deviceId }

    nonisolated private static func stripCitationMarkers(_ text: String) -> String {
        text.replacing(/\[\[cite:[^\]]*\]\]/, with: "")
    }

    private var activeCloudSyncTask: Task<Void, Never>?

    /// Count of other sync vaults that still have isolated offline edits awaiting recovery.
    public var isolatedPendingVaultCount: Int {
        let activeNs = Self.vaultNamespaceId(for: vault.loadCloudAccount().recoveryKey)
        return pendingSyncByVault.filter { ns, list in !list.isEmpty && ns != activeNs }.count
    }

    private let vault: any CredentialStore
    private let cloudCache: any CloudCacheStore
    private let defaults: UserDefaults
    private let appVersion: String
    private let connect: @Sendable (Credentials) async throws -> any Computer
    private let directAi: any DirectAiGateway
    private let cloudSyncApi: any CloudSyncNetworkAPI
    public var locationProvider: (@Sendable () async -> ApproximateLocation?)?
    public var onCloudReplyReady: (@Sendable (String) async -> Void)?
    public var onApprovalsUpdated: (@Sendable ([Approval]) async -> Void)?

    public init(
        vault: any CredentialStore = KeychainStore(), defaults: UserDefaults = .standard, appVersion: String,
        connect: @escaping @Sendable (Credentials) async throws -> any Computer = { try await CompanionAPI($0) },
        directAi: any DirectAiGateway = URLSessionDirectAiClient(),
        cloudSyncApi: any CloudSyncNetworkAPI = URLSessionCloudSyncClient(),
        cloudCache: any CloudCacheStore = DiskCloudCacheStore()
    ) {
        self.vault = vault
        self.cloudCache = cloudCache
        self.defaults = defaults
        self.appVersion = appVersion
        self.connect = connect
        self.directAi = directAi
        self.cloudSyncApi = cloudSyncApi
        // The Keychain outlives the app. A fresh install starts unpaired.
        if !defaults.bool(forKey: "hasRun") {
            vault.clear()
            vault.clearCloudAccount()
            cloudCache.clear()
            defaults.set(true, forKey: "hasRun")
        }
        selectedModel = defaults.string(forKey: "model") ?? "auto"
        selectedMode = defaults.string(forKey: "mode") ?? "auto"
        asksForFace = defaults.object(forKey: "asksForFace") as? Bool ?? true
        notificationsEnabled = defaults.object(forKey: "notificationsEnabled") as? Bool ?? true
        locationSharingEnabled = defaults.object(forKey: "locationSharingEnabled") as? Bool ?? false
        let credentials = vault.load()
        let cloud = vault.loadCloudAccount()
        let cached = cloudCache.load()
        if let credentials {
            phase = .paired
            hostName = credentials.hostName
        } else if cloud.hasAnyDirectAi {
            phase = .standalone
            hostName = "Teyrin Cloud"
            hasLoaded = true
            connection = .connected
        } else {
            phase = .unpaired
            hostName = ""
        }
        pendingSyncByVault = cached.pendingSyncByVault
        let activeNs = Self.vaultNamespaceId(for: cloud.recoveryKey)
        // Migrate any legacy unscoped pending records ONLY when the cache explicitly matches
        // the currently loaded account and vault namespace (never across mismatched vaults).
        if !cached.pendingSyncRecords.isEmpty,
           let activeNs,
           (cached.cloudAccountId == nil || cached.cloudAccountId == cloud.deviceId),
           (cached.cloudVaultNamespaceId == nil || cached.cloudVaultNamespaceId == activeNs)
        {
            var bucket = pendingSyncByVault[activeNs] ?? []
            for rec in cached.pendingSyncRecords where !bucket.contains(where: { $0.record.kind == rec.kind && $0.record.id == rec.id }) {
                bucket.append(ScopedPendingSyncRecord(
                    originAccountId: cloud.deviceId,
                    originVaultNamespaceId: activeNs,
                    record: rec
                ))
            }
            pendingSyncByVault[activeNs] = bucket
        }
        let cloudCacheMatchesActiveAccount = cloud.hasAnyDirectAi &&
            (cached.cloudAccountId == nil || cached.cloudAccountId == cloud.deviceId) &&
            (cached.cloudVaultNamespaceId == nil || cached.cloudVaultNamespaceId == activeNs)
        if cloudCacheMatchesActiveAccount {
            cloudConversations = cached.conversations
            cloudProjects = cached.projects
            localCloudMessages = cached.messagesById
        }
        if let credentials, cached.computerScopeId == credentials.deviceId {
            computerConversations = cached.computerConversations
            computerProjects = cached.computerProjects
            computerMessagesById = cached.computerMessagesById
        }
        rebuildVisibleHistory()
        applyCloudAccountState(cloud)
    }

    // MARK: Coming and going

    /// The app is on screen.
    public func activate() {
        if phase == .paired, session == nil, let credentials = vault.load() {
            connection = .connecting
            isSynced = false
            session = Task { await follow(credentials) }
        }
        let cloud = vault.loadCloudAccount()
        if cloud.syncEnabled, !(cloud.recoveryKey ?? "").isEmpty, !(cloud.licenceToken ?? "").isEmpty {
            Task { await syncCloudVaultNow(silent: true) }
        }
        if locationSharingEnabled {
            Task { await refreshLocationPreview() }
        }
    }

    public func refreshLocationPreview() async {
        guard locationSharingEnabled else {
            approximateLocationPreview = nil
            return
        }
        guard let provider = locationProvider else { return }
        let approx = await provider()
        if locationSharingEnabled {
            approximateLocationPreview = approx?.displaySummary
        }
    }

    /// The app has left the screen. iOS would close the connection anyway.
    public func suspend() {
        session?.cancel()
        session = nil
        refreshing?.cancel()
        computer?.stop()
        computer = nil
    }

    private func follow(_ credentials: Credentials) async {
        do {
            let computer = try await connect(credentials)
            guard !Task.isCancelled else { return computer.stop() }
            self.computer = computer
            for await update in computer.updates(lastSequence: { [weak self] in await self?.sequenceToFollow() ?? 0 }) {
                guard !Task.isCancelled else { return }
                receive(update)
            }
        } catch {
            guard !Task.isCancelled else { return }
            connection = .offline
            connectionProblem = error.localizedDescription
        }
    }

    /// Loads everything first, so nothing that happened before it is replayed.
    private func sequenceToFollow() async -> Int {
        if !isSynced { await load() }
        return sequence
    }

    private func receive(_ update: LiveUpdate) {
        switch update {
        case .connected:
            connection = .connected
            connectionProblem = nil
            refreshSoon()
        case .waiting:
            connection = .offline
            // Ask again next time, which also finds out what is wrong.
            isSynced = false
        case .unpaired: forget("Your computer has removed this phone. Pair again to reconnect.")
        case .event(let event): receive(event)
        }
    }

    public func refresh() async {
        if phase == .standalone {
            await syncCloudVaultNow(silent: false)
            return
        }
        guard phase == .paired else { return }
        if session == nil { activate() } else { await load() }
    }

    private func refreshSoon() {
        refreshing?.cancel()
        refreshing = Task {
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled else { return }
            await load()
        }
    }

    private func load() async {
        guard let computer else { return }
        do {
            let bootstrap = try await computer.bootstrap()
            guard computer === self.computer else { return }
            show(bootstrap)
            if !isSynced {
                isSynced = true
                sequence = bootstrap.latestSeq
                if let id = chat.id, !chat.isIncognito, !chat.isSending { await loadMessages(id) }
            }
            await renewIfNeeded(bootstrap.tokenExpiresAt, computer)
        } catch CompanionError.unpaired(let expired) {
            forget(CompanionError.unpaired(expired: expired).localizedDescription)
        } catch is CancellationError {
        } catch {
            guard computer === self.computer else { return }
            connectionProblem = error.localizedDescription
        }
    }

    private func show(_ bootstrap: Bootstrap) {
        hostName = bootstrap.hostName
        let merged = (bootstrap.models + directModels).reduce(into: [ModelOption]()) { acc, opt in
            if !acc.contains(where: { $0.value == opt.value }) { acc.append(opt) }
        }
        models = merged
        if phase == .demo {
            conversations = bootstrap.conversations
            projects = bootstrap.projects
        } else {
            computerConversations = bootstrap.conversations
            computerProjects = bootstrap.projects
            rebuildVisibleHistory()
            persistCloudCache()
        }
        activeProjectId = bootstrap.activeProjectId ?? "workspace_root"
        codeWorkspaces = bootstrap.codeWorkspaces
        activeCodeWorkspaceId = bootstrap.activeCodeWorkspaceId
        approvals = bootstrap.pendingApprovals
        if notificationsEnabled, !approvals.isEmpty, let notify = onApprovalsUpdated {
            let currentApprovals = approvals
            Task { await notify(currentApprovals) }
        }
        automations = bootstrap.automations
        capabilities = bootstrap.capabilities ?? Capabilities()
        isWorkingWithoutAsking = bootstrap.bypassPermissions
        hasLoaded = true
        if let title = conversations.first(where: { $0.id == chat.id })?.title { chat.title = title }
    }

    private func renewIfNeeded(_ expiresAt: String?, _ computer: any Computer) async {
        guard let expiry = expiresAt.flatMap(Date.init(iso8601:)), expiry < .now + 24 * 60 * 60,
              let renewed = try? await computer.renewToken(), computer === self.computer,
              var credentials = vault.load(), renewed.accessToken != credentials.accessToken
        else { return }
        credentials.accessToken = renewed.accessToken
        try? vault.save(credentials)
        suspend()
        activate()
    }

    // MARK: Pairing

    public func pair(_ text: String, deviceName: String) async {
        guard !isPairing else { return }
        isPairing = true
        defer { isPairing = false }
        do {
            let link = try PairingLink(text)
            try vault.save(try await CompanionAPI.pair(link, deviceName: deviceName, appVersion: appVersion))
            reset()
            hostName = link.hostName
            phase = .paired
            activate()
        } catch {
            notice = error.localizedDescription
        }
    }

    /// Removes the pairing and everything shown from this phone. Nothing on
    /// the computer changes.
    public func unpair() { forget(nil) }

    private func forget(_ reason: String?) {
        vault.clear()
        computerConversations = []
        computerProjects = []
        computerMessagesById = [:]
        reset()
        try? FileManager.default.removeItem(at: Self.downloads)
        let cloud = vault.loadCloudAccount()
        if cloud.hasAnyDirectAi {
            phase = .standalone
            hostName = "Teyrin Cloud"
            hasLoaded = true
            connection = .connected
            rebuildVisibleHistory()
            applyCloudAccountState(cloud)
            persistCloudCache()
        } else {
            phase = .unpaired
            persistCloudCache()
        }
        notice = reason
    }

    private func reset() {
        suspend()
        dailyBriefTask?.cancel()
        dailyBriefTask = nil
        pairingGeneration &+= 1
        connection = .connecting
        connectionProblem = nil
        hostName = ""
        hasLoaded = false
        models = []
        conversations = []
        projects = []
        activeProjectId = "workspace_root"
        codeWorkspaces = []
        activeCodeWorkspaceId = nil
        approvals = []
        automations = []
        chiefOfStaffBriefing = nil
        codingRuns = []
        isBriefBusy = false
        capabilities = Capabilities()
        isWorkingWithoutAsking = false
        chat = OpenChat()
        drafts = [:]
        uncertain = nil
        early = []
        finishedRuns = []
        sequence = 0
        isSynced = false
        notice = nil
    }

    // MARK: Chats

    private func recomputeTranscriptOrigin() {
        let liveIds = Set(chat.messages.map(\.id))
        chat.messageOrigins = chat.messageOrigins.filter { liveIds.contains($0.key) }
        guard let first = chat.messages.first,
              let firstOrigin = chat.messageOrigins[first.id],
              firstOrigin != .empty
        else {
            chat.transcriptOrigin = .empty
            return
        }
        let allSame = chat.messages.allSatisfy { chat.messageOrigins[$0.id] == firstOrigin }
        chat.transcriptOrigin = allSame ? firstOrigin : .empty
    }

    private func setOpenMessages(_ messages: [ChatMessage], origin: TranscriptOrigin) {
        chat.messages = messages
        if origin == .empty || messages.isEmpty {
            chat.messageOrigins = [:]
            chat.transcriptOrigin = .empty
        } else {
            chat.messageOrigins = Dictionary(
                messages.map { ($0.id, origin) },
                uniquingKeysWith: { _, latest in latest }
            )
            chat.transcriptOrigin = origin
        }
    }

    private func appendOpenMessage(_ message: ChatMessage, origin: TranscriptOrigin) {
        chat.messages.append(message)
        if origin != .empty {
            chat.messageOrigins[message.id] = origin
        } else {
            chat.messageOrigins.removeValue(forKey: message.id)
        }
        recomputeTranscriptOrigin()
    }

    public func open(_ conversation: ConversationSummary) {
        leaveChat()
        chat.id = conversation.id
        chat.title = conversation.title
        chat.draft = drafts[conversation.id] ?? ""
        if phase == .demo {
            setOpenMessages(DemoData.messages[conversation.id] ?? [], origin: .demo)
            chat.reconnectPrompt = nil
        } else if phase == .paired, let hostId = activeComputerScopeId, let compMsgs = computerMessagesById[conversation.id] {
            setOpenMessages(compMsgs, origin: .computer(hostId: hostId))
            chat.reconnectPrompt = nil
            if connection == .connected {
                chat.isLoading = true
                Task { await loadMessages(conversation.id) }
            }
        } else if (phase == .standalone || (phase == .paired && connection != .connected) || !computerConversations.contains(where: { $0.id == conversation.id })),
                  let cloudMsgs = localCloudMessages[conversation.id]
        {
            let account = vault.loadCloudAccount()
            if account.hasAnyDirectAi || account.syncEnabled {
                setOpenMessages(
                    cloudMsgs,
                    origin: .cloud(
                        accountId: account.deviceId,
                        vaultNamespaceId: Self.vaultNamespaceId(for: account.recoveryKey)
                    )
                )
                chat.reconnectPrompt = nil
            } else {
                setOpenMessages([], origin: .empty)
                chat.reconnectPrompt = phase == .paired && computerConversations.contains(where: { $0.id == conversation.id })
                    ? "Reconnect to \(hostName.isEmpty ? "your computer" : hostName) to load messages."
                    : nil
            }
        } else if phase == .paired && connection != .connected && computerConversations.contains(where: { $0.id == conversation.id }) {
            setOpenMessages([], origin: .empty)
            chat.reconnectPrompt = "Reconnect to \(hostName.isEmpty ? "your computer" : hostName) to load messages."
        } else {
            setOpenMessages([], origin: .empty)
            chat.reconnectPrompt = nil
            chat.isLoading = true
            Task { await loadMessages(conversation.id) }
        }
    }

    public func newChat(incognito: Bool = false) {
        leaveChat()
        chat.isIncognito = incognito
        chat.title = incognito ? "Incognito chat" : "New chat"
        if !incognito { chat.draft = drafts["new"] ?? "" }
    }

    private func leaveChat() {
        if chat.isIncognito {
            if let id = chat.id, let computer { Task { try? await computer.clearIncognito(id) } }
        } else {
            drafts[chat.id ?? "new"] = chat.draft
        }
        early = []
        chat = OpenChat()
    }

    private func loadMessages(_ id: String) async {
        guard let computer else { return }
        let token = chat.token
        do {
            let detail = try await computer.conversation(id)
            guard chat.token == token, chat.id == id else { return }
            chat.title = detail.title
            setOpenMessages(detail.messages, origin: activeComputerScopeId.map { .computer(hostId: $0) } ?? .empty)
            chat.reconnectPrompt = nil
            chat.activeRunId = detail.activeRunId.flatMap { finishedRuns.contains($0) ? nil : $0 }
            computerMessagesById[id] = detail.messages
            persistCloudCache()
        } catch CompanionError.unpaired(let expired) {
            return forget(CompanionError.unpaired(expired: expired).localizedDescription)
        } catch {
            if chat.token == token, chat.messages.isEmpty, !(error is CancellationError) {
                notice = error.localizedDescription
            }
        }
        if chat.token == token { chat.isLoading = false }
    }

    public func send() async {
        let text = chat.draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachments = chat.attachments
        guard !text.isEmpty || !attachments.isEmpty, !chat.isWorking else { return }
        let prompt = text.isEmpty ? "Please look at the attached file." : text
        if phase == .demo { return sendDemo(prompt, attachments) }
        let cloud = vault.loadCloudAccount()
        let computerOnline = phase == .paired && computer != nil && connection == .connected
        if !chat.isIncognito, cloud.hasAnyDirectAi,
           phase == .standalone || preferCloudChat || !computerOnline
        {
            // P0: Direct Cloud Chat routes are text-only. Retain draft and attachments untouched
            // and never charge for or send an attachment-only turn whose file never reached the model.
            if !attachments.isEmpty {
                let computerLabel = hostName.isEmpty ? "your computer" : hostName
                notice = computerOnline
                    ? "This chat supports text only. Turn off Prefer Cloud Chat to send files via \(computerLabel), or remove the attached file."
                    : "This chat supports text only. Remove the attached file or connect to your computer to send files."
                return
            }
            let activeWs = codeWorkspaces.first {
                $0.id == activeCodeWorkspaceId && ($0.projectId == nil || $0.projectId == activeProjectId)
            }
            if phase == .paired, !computerOnline, !preferCloudChat, let activeWs {
                pendingOfflineCodePrompt = PendingOfflineCodePrompt(
                    prompt: prompt,
                    computerName: hostName.isEmpty ? "your computer" : hostName,
                    workspaceName: activeWs.name
                )
                return
            }
            await sendDirectCloudChat(prompt: prompt, account: cloud)
            return
        }
        guard let computer, connection == .connected else {
            notice = "Your computer isn't connected. Your message is still here to send later."
            return
        }
        let mode = selectedMode == "auto" ? nil : selectedMode
        if mode != nil, !capabilities.chatModesV1 {
            notice = "Update Teyrin on your computer before using this chat mode."
            return
        }
        let before = chat
        let effectiveProjectId = before.isIncognito ? nil : activeProjectId
        let effectiveCodeWorkspaceId = before.isIncognito ? nil : codeWorkspaces.first {
            $0.id == activeCodeWorkspaceId && ($0.projectId == nil || $0.projectId == activeProjectId)
        }?.id
        let fingerprint = SubmissionFingerprint(
            conversationId: before.id,
            prompt: prompt,
            projectId: effectiveProjectId,
            codeWorkspaceId: effectiveCodeWorkspaceId,
            mode: mode,
            selectedModel: selectedModel,
            isIncognito: before.isIncognito,
            isLocalOnly: before.isLocalOnly,
            attachments: attachments.map {
                AttachmentFingerprint(fileName: $0.fileName, mimeType: $0.mimeType, data: $0.data)
            }
        )
        let isRepeat = uncertain?.fingerprint == fingerprint
        let messageId = isRepeat ? uncertain!.id : "out_\(UUID().uuidString.lowercased())"
        appendOpenMessage(
            ChatMessage(
                id: messageId, role: "user", content: prompt, attachedNames: attachments.map(\.fileName)
            ),
            origin: activeComputerScopeId.map { .computer(hostId: $0) } ?? .empty
        )
        chat.draft = ""
        chat.attachments = []
        chat.isSending = true
        early = []
        do {
            let started = try await submit(prompt, attachments, mode, messageId, before, computer)
            uncertain = nil
            drafts[before.id ?? "new"] = nil
            guard chat.token == before.token else { return }
            chat.isSending = false
            chat.id = started.conversationId
            if before.id == nil, !before.isIncognito { chat.title = String(prompt.prefix(60)) }
            if started.runActive != false, !finishedRuns.contains(started.runId) { chat.activeRunId = started.runId }
            // The reply can begin before the computer has said which chat it is.
            for payload in early where payload["conversationId"]?.string == started.conversationId { applyReply(payload) }
            early = []
        } catch CompanionError.unpaired(let expired) {
            forget(CompanionError.unpaired(expired: expired).localizedDescription)
        } catch {
            if case CompanionError.refused(let status, _) = error, status < 500 { uncertain = nil }
            else { uncertain = (messageId, fingerprint) }
            guard phase == .paired else { return }
            if !before.isIncognito { drafts[before.id ?? "new"] = text }
            if !(error is CancellationError) { notice = error.localizedDescription }
            guard chat.token == before.token else { return }
            chat.isSending = false
            chat.messages.removeAll { $0.id == messageId }
            chat.messageOrigins.removeValue(forKey: messageId)
            recomputeTranscriptOrigin()
            if chat.draft.isEmpty { chat.draft = text }
            if chat.attachments.isEmpty { chat.attachments = attachments }
        }
    }

    private func submit(
        _ prompt: String, _ attachments: [Attachment], _ mode: String?, _ messageId: String, _ chat: OpenChat,
        _ computer: any Computer
    ) async throws -> ChatStarted {
        var start = ChatStart(prompt: prompt, chatMode: mode)
        start.conversationId = chat.id
        let model = selectedModel.split(separator: "|", maxSplits: 1).map(String.init)
        start.routeId = model.first ?? "auto"
        start.modelId = model.count > 1 ? model[1] : nil
        if chat.isIncognito {
            start.privacyMode = "incognito"
            start.incognitoLocalOnly = chat.isLocalOnly
        } else {
            start.projectId = activeProjectId
            start.codeWorkspaceId = codeWorkspaces.first {
                $0.id == activeCodeWorkspaceId && ($0.projectId == nil || $0.projectId == activeProjectId)
            }?.id
            start.clientMessageId = messageId
        }
        var ids: [String] = []
        for (index, attachment) in attachments.enumerated() {
            let uploaded = try await computer.upload(
                AttachmentUpload(
                    fileName: attachment.fileName, mimeType: attachment.mimeType,
                    dataBase64: attachment.data.base64EncodedString(), conversationId: start.conversationId,
                    projectId: start.projectId,
                    clientUploadId: chat.isIncognito ? nil : "\(messageId):\(index)"
                ),
                incognito: chat.isIncognito
            )
            guard let id = uploaded.fileId ?? uploaded.ephemeralAttachmentId else {
                throw PlainError("Your computer couldn't take \(attachment.fileName).")
            }
            ids.append(id)
            start.conversationId = start.conversationId ?? uploaded.conversationId
        }
        if !ids.isEmpty {
            if chat.isIncognito { start.ephemeralAttachmentIds = ids } else { start.attachmentIds = ids }
        }
        return try await computer.startChat(start)
    }

    public func stop() async {
        if let directTask {
            directTask.cancel()
            self.directTask = nil
            chat.activeRunId = nil
            chat.isSending = false
            chat.isStopping = false
            return
        }
        guard let runId = chat.activeRunId else { return }
        chat.isStopping = true
        await attempt { try await $0.cancelChat(runId: runId) } orElse: { self.chat.isStopping = false }
    }

    private func shouldRouteConversationMutationToCloud(_ id: String) -> Bool {
        if phase == .standalone { return true }
        let cloud = vault.loadCloudAccount()
        guard cloud.syncEnabled, !(cloud.recoveryKey ?? "").isEmpty else { return false }
        let computerOnline = phase == .paired && computer != nil && connection == .connected
        if !computerOnline { return true }
        return !computerConversations.contains(where: { $0.id == id })
    }

    public func rename(_ id: String, to title: String) async {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return }
        if shouldRouteConversationMutationToCloud(id) {
            let now = Date.now
            if let index = cloudConversations.firstIndex(where: { $0.id == id }) {
                cloudConversations[index].title = title
                cloudConversations[index].updatedAt = now.iso8601
            } else if let existing = conversations.first(where: { $0.id == id }) {
                var copy = existing
                copy.title = title
                copy.updatedAt = now.iso8601
                cloudConversations.insert(copy, at: 0)
            }
            rebuildVisibleHistory()
            if chat.id == id { chat.title = title }
            persistCloudCache()
            let msgs = localCloudMessages[id] ?? computerMessagesById[id] ?? []
            await pushSingleCloudConversation(convId: id, title: title, messages: msgs)
            return
        }
        if await attempt({ try await $0.rename(id, title: String(title.prefix(140))) }) {
            if let index = computerConversations.firstIndex(where: { $0.id == id }) { computerConversations[index].title = title }
            if let index = cloudConversations.firstIndex(where: { $0.id == id }) { cloudConversations[index].title = title }
            rebuildVisibleHistory()
            persistCloudCache()
            if chat.id == id { chat.title = title }
        }
    }

    public func setPinned(_ id: String, _ pinned: Bool) async {
        if shouldRouteConversationMutationToCloud(id) {
            let now = Date.now
            var updatedTitle = "Synced chat"
            if let index = cloudConversations.firstIndex(where: { $0.id == id }) {
                cloudConversations[index].pinned = pinned
                cloudConversations[index].updatedAt = now.iso8601
                updatedTitle = cloudConversations[index].title
            } else if let existing = conversations.first(where: { $0.id == id }) {
                var copy = existing
                copy.pinned = pinned
                copy.updatedAt = now.iso8601
                updatedTitle = copy.title
                cloudConversations.insert(copy, at: 0)
            }
            rebuildVisibleHistory()
            persistCloudCache()
            let msgs = localCloudMessages[id] ?? computerMessagesById[id] ?? []
            await pushSingleCloudConversation(convId: id, title: updatedTitle, messages: msgs)
            return
        }
        if await attempt({ try await $0.pin(id, pinned) }) {
            if let index = computerConversations.firstIndex(where: { $0.id == id }) { computerConversations[index].pinned = pinned }
            if let index = cloudConversations.firstIndex(where: { $0.id == id }) { cloudConversations[index].pinned = pinned }
            rebuildVisibleHistory()
            persistCloudCache()
        }
    }

    public func setArchived(_ id: String, _ archived: Bool) async {
        if shouldRouteConversationMutationToCloud(id) {
            let now = Date.now
            var updatedTitle = "Synced chat"
            if let index = cloudConversations.firstIndex(where: { $0.id == id }) {
                cloudConversations[index].archived = archived
                if archived { cloudConversations[index].pinned = false }
                cloudConversations[index].updatedAt = now.iso8601
                updatedTitle = cloudConversations[index].title
            } else if let existing = conversations.first(where: { $0.id == id }) {
                var copy = existing
                copy.archived = archived
                if archived { copy.pinned = false }
                copy.updatedAt = now.iso8601
                updatedTitle = copy.title
                cloudConversations.insert(copy, at: 0)
            }
            rebuildVisibleHistory()
            persistCloudCache()
            let msgs = localCloudMessages[id] ?? computerMessagesById[id] ?? []
            await pushSingleCloudConversation(convId: id, title: updatedTitle, messages: msgs)
            return
        }
    }

    public func delete(_ id: String, scope: CloudDeleteScope = .everywhere) async {
        if shouldRouteConversationMutationToCloud(id) {
            cloudConversations.removeAll { $0.id == id }
            localCloudMessages.removeValue(forKey: id)
            drafts[id] = nil
            rebuildVisibleHistory()
            if chat.id == id, !conversations.contains(where: { $0.id == id }) { newChat() }
            persistCloudCache()
            if scope == .everywhere {
                await pushCloudConversationDeletion(convId: id)
            }
            return
        }
        if await attempt({ try await $0.delete(id) }) {
            computerConversations.removeAll { $0.id == id }
            computerMessagesById.removeValue(forKey: id)
            cloudConversations.removeAll { $0.id == id }
            localCloudMessages.removeValue(forKey: id)
            drafts[id] = nil
            rebuildVisibleHistory()
            persistCloudCache()
            if chat.id == id { newChat() }
        }
    }

    // MARK: Everything else

    public func decide(_ approval: Approval, _ decision: ApprovalDecision) async {
        if phase == .demo {
            approvals.removeAll { $0.id == approval.id }
            let answer = decision == .deny ? "You said no, so nothing was sent." : "You approved it. In demo mode nothing is really sent."
            if chat.id == approval.conversationId {
                appendOpenMessage(
                    ChatMessage(id: UUID().uuidString, role: "assistant", content: answer, modelLabel: "Demo"),
                    origin: .demo
                )
            } else {
                notice = answer
            }
            return
        }
        if await attempt({ try await $0.decide(approval, decision) }) { approvals.removeAll { $0.id == approval.id } }
    }

    public func select(project id: String) async {
        if phase == .demo { return activeProjectId = id }
        guard let computer else { return notice = Self.notConnected }
        do {
            let answer = try await computer.selectProject(id)
            activeProjectId = answer.activeProjectId
            computerProjects = answer.projects
            rebuildVisibleHistory()
            persistCloudCache()
            codeWorkspaces = answer.codeWorkspaces
            activeCodeWorkspaceId = answer.activeCodeWorkspaceId
        } catch { handle(error) }
    }

    public func setWorkingWithoutAsking(_ enabled: Bool) async {
        if phase == .demo { return isWorkingWithoutAsking = enabled }
        guard let computer else { return notice = Self.notConnected }
        do {
            let answer = try await computer.setBypassPermissions(enabled)
            isWorkingWithoutAsking = answer.enabled
            if answer.pendingDesktopConfirmation { notice = "Confirm this on your computer." }
        } catch { handle(error) }
    }

    public func setAutomation(_ automation: Automation, enabled: Bool) async {
        if phase == .demo {
            guard let index = automations.firstIndex(of: automation) else { return }
            return automations[index].enabled = enabled
        }
        guard let computer else { return notice = Self.notConnected }
        do { automations = try await computer.setAutomation(automation.id, enabled: enabled).automations }
        catch { handle(error) }
    }

    public func loadDailyBriefAndRuns() async {
        guard phase == .paired, let computer else { return }
        let gen = pairingGeneration
        if let briefResponse = try? await computer.chiefOfStaff(),
           pairingGeneration == gen, phase == .paired,
           let current = self.computer, current === computer
        {
            chiefOfStaffBriefing = briefResponse.briefing
        }
        guard pairingGeneration == gen, phase == .paired,
              let current = self.computer, current === computer
        else { return }
        if let mcResponse = try? await computer.missionControl(),
           pairingGeneration == gen, phase == .paired,
           let latest = self.computer, latest === computer
        {
            codingRuns = mcResponse.campaigns
        }
    }

    public func runChiefOfStaffBrief() async {
        if phase == .demo {
            let waitingCount = approvals.count
            let headline = waitingCount == 0
                ? "Everything is quiet today."
                : "\(waitingCount) \(waitingCount == 1 ? "decision" : "decisions") waiting for you."
            chiefOfStaffBriefing = ChiefOfStaffBriefing(
                generatedAt: Date().iso8601,
                agentId: nil,
                headline: headline,
                summary: waitingCount == 0
                    ? "Sample data only · 1 active specialist ready for your direction."
                    : "Sample data only · Review the waiting \(waitingCount == 1 ? "approval" : "approvals") below.",
                activeProjectCount: 1,
                activeSpecialistCount: 1,
                pendingInboxCount: 0,
                spentTodayUsdCents: 0,
                priorities: waitingCount == 0 ? [] : ["Review waiting demo approval"],
                sections: [],
                proposals: [],
                dismissedProposalIds: [],
                usedAiSynthesis: false,
                coverage: [
                    ChiefOfStaffSourceCoverage(source: "inbox", status: "demo", detail: "Sample inbox"),
                    ChiefOfStaffSourceCoverage(source: "calendar", status: "demo", detail: "Sample calendar"),
                    ChiefOfStaffSourceCoverage(source: "commitments", status: "demo", detail: "Sample notes"),
                ]
            )
            notice = "Your daily brief is ready."
            return
        }
        guard phase == .paired, let computer else { return notice = Self.notConnected }
        let gen = pairingGeneration
        dailyBriefTask?.cancel()
        isBriefBusy = true
        let task = Task { [weak self] in
            defer {
                if let self, self.pairingGeneration == gen {
                    self.isBriefBusy = false
                    self.dailyBriefTask = nil
                }
            }
            do {
                let response = try await computer.runChiefOfStaffBrief()
                guard let self, !Task.isCancelled,
                      self.pairingGeneration == gen, self.phase == .paired,
                      let current = self.computer, current === computer
                else { return }
                self.chiefOfStaffBriefing = response.briefing
                self.notice = "Your daily brief is ready."
            } catch {
                guard let self, !Task.isCancelled,
                      self.pairingGeneration == gen, self.phase == .paired,
                      let current = self.computer, current === computer
                else { return }
                self.handle(error)
            }
        }
        dailyBriefTask = task
        await task.value
    }

    public func approveChiefOfStaffProposal(_ proposal: ChiefOfStaffProposal) async {
        if phase == .demo {
            await dismissChiefOfStaffProposal(proposal.id)
            return
        }
        guard phase == .paired, let computer else { return notice = Self.notConnected }
        let gen = pairingGeneration
        isBriefBusy = true
        defer { if pairingGeneration == gen { isBriefBusy = false } }
        do {
            let result = try await computer.approveChiefOfStaffProposal(id: proposal.id)
            guard pairingGeneration == gen, phase == .paired,
                  let current = self.computer, current === computer
            else { return }
            let status = result.status?.lowercased()
            if result.ok && (status == nil || status == "completed") {
                notice = result.targetAgentName.isEmpty
                    ? (result.summary.isEmpty ? "Draft ready." : result.summary)
                    : "Draft ready from \(result.targetAgentName)."
            } else if status == "blocked" || !(result.blockedReason ?? "").isEmpty {
                notice = result.blockedReason ?? (result.summary.isEmpty ? "That proposal is blocked right now." : result.summary)
            } else {
                notice = result.summary.isEmpty ? (result.error ?? "Could not approve that proposal.") : result.summary
            }
            if let refreshed = try? await computer.chiefOfStaff(),
               pairingGeneration == gen, phase == .paired,
               let latest = self.computer, latest === computer
            {
                chiefOfStaffBriefing = refreshed.briefing
            }
        } catch {
            guard pairingGeneration == gen, phase == .paired,
                  let current = self.computer, current === computer
            else { return }
            handle(error)
            if let refreshed = try? await computer.chiefOfStaff(),
               pairingGeneration == gen, phase == .paired,
               let latest = self.computer, latest === computer
            {
                chiefOfStaffBriefing = refreshed.briefing
            }
        }
    }

    public func dismissChiefOfStaffProposal(_ proposalId: String) async {
        if phase == .demo {
            if var brief = chiefOfStaffBriefing, !brief.dismissedProposalIds.contains(proposalId) {
                brief.dismissedProposalIds.append(proposalId)
                chiefOfStaffBriefing = brief
            }
            return
        }
        guard phase == .paired, let computer else { return }
        let gen = pairingGeneration
        if let response = try? await computer.dismissChiefOfStaffProposal(id: proposalId),
           pairingGeneration == gen, phase == .paired,
           let current = self.computer, current === computer
        {
            chiefOfStaffBriefing = response.briefing
        }
    }

    public func dismissCodingRun(_ goalRunId: String) async {
        if phase == .demo {
            codingRuns.removeAll { $0.goalRunId == goalRunId }
            return
        }
        guard phase == .paired, let computer else { return notice = Self.notConnected }
        let gen = pairingGeneration
        do {
            _ = try await computer.dismissGoalRun(goalRunId: goalRunId)
            guard pairingGeneration == gen, phase == .paired,
                  let current = self.computer, current === computer
            else { return }
            codingRuns.removeAll { $0.goalRunId == goalRunId }
            notice = "Run discarded."
        } catch {
            guard pairingGeneration == gen, phase == .paired,
                  let current = self.computer, current === computer
            else { return }
            handle(error)
        }
    }

    /// Files are kept only until the app next removes its temporary folder.
    static var downloads: URL { FileManager.default.temporaryDirectory.appending(path: "teyrin-files") }

    public func download(_ artifact: ArtifactRef) async -> URL? {
        guard let computer else { notice = Self.notConnected; return nil }
        do { return try await computer.download(artifact, into: Self.downloads.appending(path: artifact.artifactId)) }
        catch { handle(error); return nil }
    }

    private static let notConnected = "Your computer isn't connected."

    @discardableResult
    private func attempt(
        _ work: (any Computer) async throws -> Void, orElse failed: () -> Void = {}
    ) async -> Bool {
        if phase == .demo { return true }
        guard let computer else {
            notice = Self.notConnected
            failed()
            return false
        }
        do {
            try await work(computer)
            return true
        } catch {
            failed()
            handle(error)
            return false
        }
    }

    private func handle(_ error: any Error) {
        if case CompanionError.unpaired = error { return forget(error.localizedDescription) }
        if !(error is CancellationError) { notice = error.localizedDescription }
    }

    // MARK: Live events

    private func receive(_ event: LiveEvent) {
        let payload = event.payload ?? .null
        let conversationId = payload["conversationId"]?.string
        let isPrivate = conversationId?.hasPrefix("incog_") == true
        switch event.type {
        case "connected":
            // The computer has restarted and counts from the beginning again.
            if event.seq < sequence { sequence = event.seq }
            if let pending = payload["pendingApprovals"]?.decoded(as: [Approval].self) { approvals = pending }
            return
        case "pong": return
        case "replay.gap":
            sequence = event.seq
            if let id = chat.id, !chat.isIncognito { Task { await loadMessages(id) } }
            return refreshSoon()
        case "proactive.inbox_changed", "mission_control.changed": return
        default: break
        }
        if !isPrivate {
            guard event.seq > sequence else { return }
            sequence = event.seq
        }
        switch event.type {
        case "chat.run_started":
            mark(conversationId, isRunning: true)
            if conversationId == chat.id, conversationId != nil { chat.activeRunId = payload["runId"]?.string }
            if !isPrivate { refreshSoon() }
        case "chat.event":
            if conversationId == chat.id, conversationId != nil { applyReply(payload) }
            else if chat.isSending, chat.id == nil { early.append(payload) }
        case "chat.run_finished":
            mark(conversationId, isRunning: false)
            if let runId = payload["runId"]?.string {
                finishedRuns.append(runId)
                if finishedRuns.count > 256 { finishedRuns.removeFirst() }
            }
            if let conversationId, conversationId == chat.id {
                chat.activeRunId = nil
                chat.isStopping = false
                if !isPrivate { Task { await loadMessages(conversationId) } }
            }
            if !isPrivate { refreshSoon() }
        case "approvals.changed":
            if let pending = payload["pending"]?.decoded(as: [Approval].self) {
                approvals = pending
                if notificationsEnabled, let notify = onApprovalsUpdated {
                    Task { await notify(pending) }
                }
            }
        case "safety.bypass_permissions_changed":
            if let enabled = payload["enabled"]?.bool { isWorkingWithoutAsking = enabled }
        case "conversations.changed", "briefing.completed": refreshSoon()
        default: break
        }
    }

    private func applyReply(_ payload: JSONValue) {
        if let error = payload["error"]?.string {
            notice = error
            chat.activeRunId = nil
            chat.isStopping = false
            return
        }
        let previousOrigins = chat.messageOrigins
        let previousIds = Set(chat.messages.map(\.id))
        let wasDemo = chat.transcriptOrigin == .demo
        guard let id = chat.id, let runId = payload["runId"]?.string,
              let messages = ChatStream.apply(payload, to: chat.messages, conversationId: id)
        else { return }
        var nextOrigins: [String: TranscriptOrigin] = [:]
        let hostOrigin: TranscriptOrigin = {
            if wasDemo { return .demo }
            if phase == .paired, let hostId = activeComputerScopeId { return .computer(hostId: hostId) }
            return .empty
        }()
        for msg in messages {
            if let existingOrigin = previousOrigins[msg.id] {
                // Never promote an earlier cloud-only or unknown message to computer origin.
                nextOrigins[msg.id] = existingOrigin
            } else if !previousIds.contains(msg.id), hostOrigin != .empty {
                nextOrigins[msg.id] = hostOrigin
            }
        }
        chat.messages = messages
        chat.messageOrigins = nextOrigins
        recomputeTranscriptOrigin()
        if !chat.messages.isEmpty {
            chat.reconnectPrompt = nil
        }
        let isOver = payload["chatEvent"]?["type"]?.string == "chat.completed" || finishedRuns.contains(runId)
        chat.activeRunId = isOver ? nil : runId
    }

    private func mark(_ id: String?, isRunning: Bool) {
        if let index = conversations.firstIndex(where: { $0.id == id }) { conversations[index].hasActiveRun = isRunning }
    }

    // MARK: Demo mode

    public func startDemo() {
        reset()
        phase = .demo
        let demo = DemoData.bootstrap()
        show(demo)
        connection = .connected
    }

    public func leaveDemo() {
        reset()
        let cloud = vault.loadCloudAccount()
        if cloud.hasAnyDirectAi {
            phase = .standalone
            hostName = "Teyrin Cloud"
            hasLoaded = true
            connection = .connected
            applyCloudAccountState(cloud)
        } else {
            phase = .unpaired
        }
    }

    // MARK: Standalone Cloud Chat, Direct Encrypted Sync & Opt-In Key Vault

    public func dismissOfflineCodePrompt() {
        pendingOfflineCodePrompt = nil
    }

    public func resolveOfflineCodePrompt(useCloudChat: Bool) async {
        guard let pending = pendingOfflineCodePrompt else { return }
        pendingOfflineCodePrompt = nil
        if useCloudChat {
            if !chat.attachments.isEmpty {
                chat.draft = pending.prompt
                notice = "This chat supports text only. Remove the attached file or keep this message for \(pending.computerName)."
                return
            }
            await sendDirectCloudChat(prompt: pending.prompt, account: vault.loadCloudAccount())
        } else {
            chat.draft = pending.prompt
            notice = "Kept your message in the composer until \(pending.computerName) reconnects."
        }
    }

    public func dismissRouteSwitchPrompt() {
        guard let pending = pendingRouteSwitchPrompt else { return }
        pendingRouteSwitchPrompt = nil
        if chat.draft.isEmpty { chat.draft = pending.prompt }
    }

    public func resolveRouteSwitchPrompt(confirmSwitch: Bool) async {
        guard let pending = pendingRouteSwitchPrompt else { return }
        pendingRouteSwitchPrompt = nil
        guard confirmSwitch else {
            if chat.draft.isEmpty { chat.draft = pending.prompt }
            return
        }
        selectedModel = pending.fallbackModelValue
        await sendDirectCloudChat(prompt: pending.prompt, account: vault.loadCloudAccount())
    }

    public func resolveImportedKeySyncConsent(accept: Bool) async {
        pendingKeySyncConsentFromImport = false
        if accept {
            await setCloudSyncProviderKeys(true)
        } else {
            var account = vault.loadCloudAccount()
            if account.syncProviderKeys {
                account.syncProviderKeys = false
                try? vault.saveCloudAccount(account)
            }
            applyCloudAccountState(account)
            notice = "Keeping chats only on this iPhone — AI model API keys were not imported."
        }
    }

    public func setPreferCloudChat(_ enabled: Bool) {
        var account = vault.loadCloudAccount()
        account.preferCloudChat = enabled
        try? vault.saveCloudAccount(account)
        applyCloudAccountState(account)
    }

    public func startFreeStarter() async {
        let startedGen = cloudAccountGeneration
        let initialAccount = vault.loadCloudAccount()
        isPairing = true
        defer { if cloudAccountGeneration == startedGen { isPairing = false } }
        do {
            let pass = try await directAi.requestFreePass(billingUrl: initialAccount.billingUrl, deviceId: initialAccount.deviceId)
            guard cloudAccountGeneration == startedGen else { return }
            var live = vault.loadCloudAccount()
            guard live.deviceId == initialAccount.deviceId else { return }
            live.freePassToken = pass
            live.freePassEnabled = true
            try vault.saveCloudAccount(live)
            applyCloudAccountState(live)
            if phase == .unpaired {
                phase = .standalone
                hostName = "Teyrin Cloud"
                hasLoaded = true
                connection = .connected
            }
        } catch {
            if cloudAccountGeneration == startedGen { notice = error.localizedDescription }
        }
    }

    public func activateCloudPlan(_ code: String) async {
        let trimmed = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { notice = "Enter your activation code."; return }
        let startedGen = cloudAccountGeneration
        let initialAccount = vault.loadCloudAccount()
        isPairing = true
        defer { if cloudAccountGeneration == startedGen { isPairing = false } }
        do {
            let licence = try await directAi.activatePlan(billingUrl: initialAccount.billingUrl, code: trimmed, deviceId: initialAccount.deviceId)
            guard cloudAccountGeneration == startedGen else { return }
            var live = vault.loadCloudAccount()
            guard live.deviceId == initialAccount.deviceId else { return }
            let claims = URLSessionDirectAiClient.parseLicenceClaims(licence)
            live.licenceToken = licence
            live.planId = claims?.plan
            live.planName = URLSessionDirectAiClient.planDisplayName(claims?.plan)
            live.paidThroughMs = claims?.paidThrough
            try vault.saveCloudAccount(live)
            applyCloudAccountState(live)
            if phase == .unpaired {
                phase = .standalone
                hostName = "Teyrin Cloud"
                hasLoaded = true
                connection = .connected
            }
            if live.syncEnabled, !(live.recoveryKey ?? "").isEmpty {
                await syncCloudVaultNow(silent: true)
            }
        } catch {
            if cloudAccountGeneration == startedGen { notice = error.localizedDescription }
        }
    }

    public func saveDirectProviderKey(providerId: String, apiKey: String) {
        let pid = providerId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let trimmed = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard CloudSyncCrypto.allowedVaultProviderIds.contains(pid) else {
            notice = "Unsupported AI provider."
            return
        }
        guard trimmed.count >= 16, trimmed.count <= 2048 else {
            notice = "Enter a valid API key (at least 16 characters)."
            return
        }
        var account = vault.loadCloudAccount()
        account.providerApiKeys[pid] = StoredProviderKey(apiKey: trimmed, updatedAt: Date.now.iso8601, source: "local")
        account.suppressedSyncedProviderDigests.removeValue(forKey: pid)
        try? vault.saveCloudAccount(account)
        applyCloudAccountState(account)
        if phase == .unpaired {
            phase = .standalone
            hostName = "Teyrin Cloud"
            hasLoaded = true
            connection = .connected
        }
        if account.syncEnabled, account.syncProviderKeys, !(account.recoveryKey ?? "").isEmpty, !(account.licenceToken ?? "").isEmpty {
            Task { await syncCloudVaultNow(silent: true) }
        }
    }

    public func removeDirectProviderKey(_ providerId: String, removeFromAllSyncedDevices: Bool = false) {
        let pid = providerId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var account = vault.loadCloudAccount()
        guard let existing = account.providerApiKeys[pid] else { return }
        let label = URLSessionDirectAiClient.providerDisplayName(pid)
        let removedDigest = CloudSyncCrypto.sha256Hex(existing.apiKey)
        account.providerApiKeys.removeValue(forKey: pid)

        if removeFromAllSyncedDevices,
           account.syncEnabled,
           account.syncProviderKeys,
           !(account.recoveryKey ?? "").isEmpty,
           !(account.licenceToken ?? "").isEmpty
        {
            let id = "provider_key_\(pid)"
            let recKey = "provider_key_vault:\(id)"
            let nextRev = (account.knownRecordRevisions[recKey] ?? 0) + 1
            let nowIso = Date.now.iso8601
            let tombstone = SyncPlaintextRecord(
                deleted: true,
                id: id,
                kind: "provider_key_vault",
                payload: [
                    "schemaVersion": .number(1),
                    "providerId": .string(pid),
                    "deleted": .bool(true),
                    "deletedAt": .string(nowIso),
                    "updatedAt": .string(nowIso),
                ],
                revision: nextRev,
                updatedAt: nowIso
            )
            account.suppressedSyncedProviderDigests.removeValue(forKey: pid)
            enqueuePendingSyncRecord(tombstone, for: account)
            try? vault.saveCloudAccount(account)
            applyCloudAccountState(account)
            notice = "Removed \(label) API key from this iPhone and synced devices. Removing a key in Teyrin does not revoke it at your AI provider."
            Task { await syncCloudVaultNow(silent: true) }
        } else {
            account.knownSyncedProviderDigests.removeValue(forKey: pid)
            account.suppressedSyncedProviderDigests[pid] = removedDigest
            try? vault.saveCloudAccount(account)
            applyCloudAccountState(account)
            notice = "Removed \(label) API key from this iPhone only. Removing a key in Teyrin does not revoke it at your AI provider."
        }
    }

    /// Unified vault-transition logic shared by manual recovery-key entry and
    /// paired computer handoff. Stops all in-flight work, isolates any pending
    /// writes from the previous vault under its own namespace so they can never
    /// be uploaded to the new vault (yet recover cleanly when returning), clears
    /// only cloud-origin history/synced keys from the old vault, and rebuilds
    /// visible history from independently confirmed computer records.
    @discardableResult
    private func applyCloudVaultTransition(
        rawRecoveryKey: String,
        account: inout CloudAccountVault,
        resetKeySyncConsent: Bool
    ) throws -> (cleanedKey: String, namespaceId: String, switchedVault: Bool) {
        let newKeys = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: rawRecoveryKey)
        let cleaned = rawRecoveryKey
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .uppercased()
            .replacingOccurrences(of: #"\s+"#, with: "", options: .regularExpression)
        let previousNs = Self.vaultNamespaceId(for: account.recoveryKey)
        let switchingVault = previousNs != nil && previousNs != newKeys.namespaceId
        if switchingVault {
            cloudAccountGeneration &+= 1
            keySyncConsentGeneration &+= 1
            activeCloudSyncTask?.cancel()
            activeCloudSyncTask = nil
            activeSyncToken = nil
            directTask?.cancel()
            directTask = nil
            // Keep `pendingSyncByVault[previousNs!]` strictly isolated for recovery
            // if the owner later returns to the previous vault; clear ONLY the
            // visible cloud-origin history and synced provider keys of the old vault.
            cloudConversations = []
            cloudProjects = []
            localCloudMessages = [:]
            sanitizeOpenChatAfterCloudChange()
            if phase == .standalone {
                drafts = [:]
            }
            account.providerApiKeys = account.providerApiKeys.filter { $0.value.source != "synced" }
            account.knownSyncedProviderDigests = [:]
            account.suppressedSyncedProviderDigests = [:]
            account.knownRecordRevisions = [:]
            account.pushedDigests = [:]
            account.syncProviderKeys = false
        } else if resetKeySyncConsent {
            account.syncProviderKeys = false
        }
        account.recoveryKey = cleaned
        account.syncEnabled = true
        account.syncCursor = 0
        rebuildVisibleHistory()
        return (cleaned, newKeys.namespaceId, switchingVault)
    }

    public func connectCloudSyncVault(_ rawRecoveryKey: String) async {
        cloudSyncBusy = true
        var activeGen = cloudAccountGeneration
        defer { if cloudAccountGeneration == activeGen { cloudSyncBusy = false } }
        do {
            var account = vault.loadCloudAccount()
            let transition = try applyCloudVaultTransition(
                rawRecoveryKey: rawRecoveryKey,
                account: &account,
                resetKeySyncConsent: false
            )
            activeGen = cloudAccountGeneration
            try vault.saveCloudAccount(account)
            persistCloudCache()
            applyCloudAccountState(account)
            if !(account.licenceToken ?? "").isEmpty {
                await syncCloudVaultNow(silent: false)
            } else {
                let recoveredCount = activePendingRecords(for: account, namespaceId: transition.namespaceId).count
                notice = recoveredCount > 0
                    ? "Recovery key saved with \(recoveredCount) pending offline edit(s) ready to sync once your plan is active."
                    : "Recovery key saved. Activate your Cloud Sync, Plus or Pro plan to start syncing."
            }
        } catch {
            if cloudAccountGeneration == activeGen { notice = error.localizedDescription }
        }
    }

    public func setCloudSyncProviderKeys(_ enabled: Bool) async {
        // Immediately invalidate any in-flight key sync from an earlier consent state.
        keySyncConsentGeneration &+= 1
        var account = vault.loadCloudAccount()
        if enabled, !account.syncProviderKeys { account.syncCursor = 0 }
        account.syncProviderKeys = enabled
        if !enabled, let activeNs = Self.vaultNamespaceId(for: account.recoveryKey) {
            if var bucket = pendingSyncByVault[activeNs] {
                bucket.removeAll { $0.record.kind == "provider_key_vault" }
                if bucket.isEmpty { pendingSyncByVault.removeValue(forKey: activeNs) }
                else { pendingSyncByVault[activeNs] = bucket }
            }
            persistCloudCache()
        }
        try? vault.saveCloudAccount(account)
        applyCloudAccountState(account)
        if enabled, account.syncEnabled, !(account.recoveryKey ?? "").isEmpty, !(account.licenceToken ?? "").isEmpty {
            activeCloudSyncTask?.cancel()
            activeCloudSyncTask = nil
            activeSyncToken = nil
            await syncCloudVaultNow(silent: false)
        }
    }

    public func importCloudFromPairedComputer() async {
        guard let computer else { notice = Self.notConnected; return }
        let startedGen = cloudAccountGeneration
        var activeGen = startedGen
        let initialAccount = vault.loadCloudAccount()
        cloudSyncBusy = true
        defer { if cloudAccountGeneration == activeGen { cloudSyncBusy = false } }
        do {
            let handoff = try await computer.requestCloudSyncHandoff()
            guard cloudAccountGeneration == startedGen else { return }
            var account = vault.loadCloudAccount()
            guard account.deviceId == initialAccount.deviceId else { return }
            if let billingUrl = handoff.billingUrl, !billingUrl.isEmpty { account.billingUrl = billingUrl }
            if let syncUrl = handoff.syncServiceUrl, !syncUrl.isEmpty { account.syncServiceUrl = syncUrl }
            if let code = handoff.activationCode, !code.isEmpty {
                let licence = try await directAi.activatePlan(billingUrl: account.billingUrl, code: code, deviceId: account.deviceId)
                guard cloudAccountGeneration == startedGen else { return }
                account = vault.loadCloudAccount()
                guard account.deviceId == initialAccount.deviceId else { return }
                if let billingUrl = handoff.billingUrl, !billingUrl.isEmpty { account.billingUrl = billingUrl }
                if let syncUrl = handoff.syncServiceUrl, !syncUrl.isEmpty { account.syncServiceUrl = syncUrl }
                let claims = URLSessionDirectAiClient.parseLicenceClaims(licence)
                account.licenceToken = licence
                account.planId = claims?.plan ?? handoff.planId
                account.planName = handoff.planName ?? URLSessionDirectAiClient.planDisplayName(claims?.plan)
                account.paidThroughMs = claims?.paidThrough
            }
            var computerHadKeySyncEnabled = false
            if handoff.syncEnabled, let recoveryKey = handoff.recoveryKey, !recoveryKey.isEmpty {
                computerHadKeySyncEnabled = handoff.syncProviderKeys
                // P0: Never inherit the desktop's key-sync choice automatically and
                // apply the exact same vault-transition isolation rules as manual entry.
                _ = try applyCloudVaultTransition(
                    rawRecoveryKey: recoveryKey,
                    account: &account,
                    resetKeySyncConsent: true
                )
                activeGen = cloudAccountGeneration
            }
            try vault.saveCloudAccount(account)
            persistCloudCache()
            applyCloudAccountState(account)
            if account.syncEnabled, !(account.recoveryKey ?? "").isEmpty, !(account.licenceToken ?? "").isEmpty {
                await syncCloudVaultNow(silent: false)
            } else {
                notice = account.hasAnyDirectAi
                    ? "Imported from \(hostName). Cloud Chat is ready even when your computer is off."
                    : "No active Teyrin plan or Cloud Sync vault was found on \(hostName)."
            }
            if computerHadKeySyncEnabled, cloudAccountGeneration == activeGen {
                pendingKeySyncConsentFromImport = true
            }
        } catch {
            if cloudAccountGeneration == activeGen { handle(error) }
        }
    }

    public func signOutCloudAccount() {
        cloudAccountGeneration &+= 1
        keySyncConsentGeneration &+= 1
        activeCloudSyncTask?.cancel()
        activeCloudSyncTask = nil
        activeSyncToken = nil
        directTask?.cancel()
        directTask = nil
        cloudSyncBusy = false
        let previous = vault.loadCloudAccount()
        let previousNs = Self.vaultNamespaceId(for: previous.recoveryKey)
        // Remove pending sync entries belonging to the signed-out account/vault.
        for (ns, entries) in pendingSyncByVault {
            let kept = entries.filter {
                $0.originAccountId != previous.deviceId && (previousNs == nil || ns != previousNs)
            }
            if kept.isEmpty {
                pendingSyncByVault.removeValue(forKey: ns)
            } else {
                pendingSyncByVault[ns] = kept
            }
        }
        cloudConversations = []
        cloudProjects = []
        localCloudMessages = [:]
        vault.clearCloudAccount()
        pendingKeySyncConsentFromImport = false
        pendingRouteSwitchPrompt = nil
        pendingOfflineCodePrompt = nil
        let fresh = vault.loadCloudAccount()
        if phase == .standalone {
            cloudCache.clear()
            reset()
            phase = .unpaired
            applyCloudAccountState(fresh)
        } else {
            // Paired computer history stays intact; cloud-only titles and details vanish immediately.
            sanitizeOpenChatAfterCloudChange()
            rebuildVisibleHistory()
            persistCloudCache()
            applyCloudAccountState(fresh)
        }
    }

    private func sanitizeOpenChatAfterCloudChange() {
        pendingRouteSwitchPrompt = nil
        pendingOfflineCodePrompt = nil
        directTask?.cancel()
        directTask = nil
        guard let openId = chat.id else { return }
        guard let compSummary = computerConversations.first(where: { $0.id == openId }) else {
            newChat()
            return
        }
        let activeHostId = activeComputerScopeId
        let allConfirmedForActiveComputer: Bool = {
            guard let activeHostId, !chat.messages.isEmpty else { return false }
            let expected = TranscriptOrigin.computer(hostId: activeHostId)
            return chat.messages.allSatisfy { chat.messageOrigins[$0.id] == expected }
        }()
        if allConfirmedForActiveComputer {
            recomputeTranscriptOrigin()
            return
        }
        let compMsgs = activeHostId != nil ? (computerMessagesById[openId] ?? []) : []
        let keptComputer: [ChatMessage] = activeHostId.map { hostId in
            let expected = TranscriptOrigin.computer(hostId: hostId)
            return chat.messages.filter { chat.messageOrigins[$0.id] == expected }
        } ?? []
        if let activeHostId, !compMsgs.isEmpty {
            let knownIds = Set(compMsgs.map(\.id))
            let merged = compMsgs + keptComputer.filter { !knownIds.contains($0.id) }
            chat.title = compSummary.title
            setOpenMessages(merged, origin: .computer(hostId: activeHostId))
            chat.reconnectPrompt = nil
        } else if let activeHostId, !keptComputer.isEmpty {
            chat.title = compSummary.title
            setOpenMessages(keptComputer, origin: .computer(hostId: activeHostId))
            chat.reconnectPrompt = nil
        } else {
            chat.activeRunId = nil
            chat.isSending = false
            chat.title = compSummary.title
            setOpenMessages([], origin: .empty)
            chat.reconnectPrompt = "Reconnect to \(hostName.isEmpty ? "your computer" : hostName) to load messages."
        }
    }

    private func liveValidCloudAccount(
        startedGen: UInt64,
        startedDeviceId: String,
        startedRecoveryKey: String?,
        requireSyncEnabled: Bool = true
    ) -> CloudAccountVault? {
        guard cloudAccountGeneration == startedGen else { return nil }
        let live = vault.loadCloudAccount()
        guard live.deviceId == startedDeviceId else { return nil }
        if requireSyncEnabled {
            guard live.syncEnabled,
                  !(live.recoveryKey ?? "").isEmpty,
                  !(live.licenceToken ?? "").isEmpty
            else { return nil }
        }
        if let startedRecoveryKey, live.recoveryKey != startedRecoveryKey {
            return nil
        }
        return live
    }

    private func isKeySyncStillAllowed(
        startedGen: UInt64,
        startedKeyConsentGen: UInt64,
        live: CloudAccountVault
    ) -> Bool {
        cloudAccountGeneration == startedGen &&
            keySyncConsentGeneration == startedKeyConsentGen &&
            live.syncProviderKeys
    }

    public func syncCloudVaultNow(silent: Bool = false) async {
        let startedGen = cloudAccountGeneration
        let startedKeyConsentGen = keySyncConsentGeneration
        let initialAccount = vault.loadCloudAccount()
        guard initialAccount.syncEnabled,
              let key = initialAccount.recoveryKey, !key.isEmpty,
              let token = initialAccount.licenceToken, !token.isEmpty
        else {
            if !silent { notice = "Activate your Cloud Sync, Plus or Pro plan and enter your recovery key first." }
            return
        }
        let startedDeviceId = initialAccount.deviceId
        let myToken = UUID()
        if activeSyncToken != nil { return }
        activeSyncToken = myToken
        if !silent { cloudSyncBusy = true }
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                if self.activeSyncToken == myToken {
                    self.activeSyncToken = nil
                    self.activeCloudSyncTask = nil
                    if !silent { self.cloudSyncBusy = false }
                }
            }
            do {
                let keys = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: key)
                // 1. Flush any durably queued writes bound strictly to THIS vault namespace & account.
                let activeBucket = self.activePendingRecords(for: initialAccount, namespaceId: keys.namespaceId)
                if !activeBucket.isEmpty {
                    guard let _ = try await self.flushPendingSyncRecordsChecked(
                        startedGen: startedGen,
                        startedKeyConsentGen: startedKeyConsentGen,
                        startedDeviceId: startedDeviceId,
                        startedRecoveryKey: key,
                        keys: keys
                    ) else { return }
                }

                // 2. Cold-start self-heal: if cursor > 0 but cloud cache is empty, pull from 0 to rebuild.
                guard let prePullLive = self.liveValidCloudAccount(
                    startedGen: startedGen,
                    startedDeviceId: startedDeviceId,
                    startedRecoveryKey: key
                ) else { return }
                let effectiveCursor: Int64 = (prePullLive.syncCursor > 0 && self.cloudConversations.isEmpty && self.localCloudMessages.isEmpty)
                    ? 0
                    : prePullLive.syncCursor
                let pullRes = try await self.cloudSyncApi.pull(
                    baseUrl: prePullLive.syncServiceUrl,
                    licenceToken: token,
                    deviceName: "iPhone",
                    keys: keys,
                    sinceCursor: effectiveCursor
                )

                // 3. Revalidate account AND key-sync consent immediately after pull (before touching storage or UI!).
                guard var live = self.liveValidCloudAccount(
                    startedGen: startedGen,
                    startedDeviceId: startedDeviceId,
                    startedRecoveryKey: key
                ) else { return }
                let keySyncAllowedAfterPull = self.isKeySyncStillAllowed(
                    startedGen: startedGen,
                    startedKeyConsentGen: startedKeyConsentGen,
                    live: live
                )

                var pulledConvCount = 0
                for rec in pullRes.records {
                    let recKey = "\(rec.kind):\(rec.id)"
                    let prevRev = live.knownRecordRevisions[recKey] ?? 0
                    if rec.kind == "provider_key_vault" {
                        guard keySyncAllowedAfterPull, rec.revision > prevRev else { continue }
                        live.knownRecordRevisions[recKey] = rec.revision
                        guard let pid = rec.payload["providerId"]?.string,
                              CloudSyncCrypto.allowedVaultProviderIds.contains(pid)
                        else { continue }
                        let isDeleted = rec.deleted == true || rec.payload["deleted"]?.bool == true
                        if isDeleted {
                            let existing = live.providerApiKeys[pid]
                            let localModified = existing != nil &&
                                live.knownSyncedProviderDigests[pid] != nil &&
                                CloudSyncCrypto.sha256Hex(existing!.apiKey) != live.knownSyncedProviderDigests[pid]
                            if !localModified {
                                live.providerApiKeys.removeValue(forKey: pid)
                                live.knownSyncedProviderDigests.removeValue(forKey: pid)
                                live.suppressedSyncedProviderDigests.removeValue(forKey: pid)
                            }
                        } else if let apiKey = rec.payload["apiKey"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines),
                                  apiKey.count >= 16, apiKey.count <= 2048
                        {
                            let digest = CloudSyncCrypto.sha256Hex(apiKey)
                            if live.suppressedSyncedProviderDigests[pid] != digest {
                                live.providerApiKeys[pid] = StoredProviderKey(
                                    apiKey: apiKey,
                                    updatedAt: rec.payload["updatedAt"]?.string ?? rec.updatedAt,
                                    source: "synced",
                                    lastSyncedDigest: digest
                                )
                                live.knownSyncedProviderDigests[pid] = digest
                                live.suppressedSyncedProviderDigests.removeValue(forKey: pid)
                            }
                        }
                        live.pushedDigests[recKey] = Self.payloadDigest(rec.payload)
                        continue
                    }
                    live.knownRecordRevisions[recKey] = max(prevRev, rec.revision)
                    live.pushedDigests[recKey] = Self.payloadDigest(rec.payload)
                    switch rec.kind {
                    case "project":
                        let archived = rec.deleted == true || rec.payload["archived"]?.bool == true
                        if archived {
                            self.cloudProjects.removeAll { $0.id == rec.id }
                        } else if let name = rec.payload["name"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
                            let proj = Project(
                                id: rec.id,
                                name: name,
                                description: rec.payload["description"]?.string,
                                conversationCount: 0,
                                parentProjectId: rec.payload["parentProjectId"]?.string
                            )
                            self.cloudProjects.removeAll { $0.id == rec.id }
                            self.cloudProjects.append(proj)
                        }
                    case "conversation_delta":
                        let hasLocalCopy = self.localCloudMessages[rec.id] != nil || self.cloudConversations.contains(where: { $0.id == rec.id })
                        let hasPendingLocalWrite = self.activePendingRecords(for: live, namespaceId: keys.namespaceId)
                            .contains(where: { $0.record.kind == "conversation_delta" && $0.record.id == rec.id })
                        if hasPendingLocalWrite || (hasLocalCopy && rec.revision <= prevRev) {
                            break
                        }
                        let isDeleted = rec.deleted == true || rec.payload["deleted"]?.bool == true
                        if isDeleted {
                            self.cloudConversations.removeAll { $0.id == rec.id }
                            self.localCloudMessages.removeValue(forKey: rec.id)
                            if self.chat.id == rec.id {
                                self.sanitizeOpenChatAfterCloudChange()
                            }
                        } else if let rawMsgs = rec.payload["messages"]?.array {
                            let msgs: [ChatMessage] = rawMsgs.enumerated().compactMap { idx, item in
                                guard let role = item["role"]?.string,
                                      let content = item["content"]?.string,
                                      role == "user" || role == "assistant"
                                else { return nil }
                                return ChatMessage(id: "sync_\(rec.id)_\(idx)", role: role, content: content, createdAt: rec.updatedAt)
                            }
                            if !msgs.isEmpty {
                                let existing = self.cloudConversations.first { $0.id == rec.id }
                                    ?? self.computerConversations.first { $0.id == rec.id }
                                let title = rec.payload["title"]?.string.flatMap { $0.isEmpty ? nil : $0 } ?? existing?.title ?? "Synced chat"
                                let pinned = rec.payload["pinned"]?.bool ?? existing?.pinned ?? false
                                let archived = rec.payload["archived"]?.bool ?? existing?.archived ?? false
                                let projectId = rec.payload["projectId"]?.string ?? existing?.projectId
                                self.localCloudMessages[rec.id] = msgs
                                let summary = ConversationSummary(
                                    id: rec.id,
                                    title: title,
                                    updatedAt: Date(iso8601: rec.updatedAt) ?? .now,
                                    pinned: pinned,
                                    archived: archived,
                                    projectId: projectId,
                                    preview: String((msgs.last?.content ?? "").prefix(120))
                                )
                                self.cloudConversations.removeAll { $0.id == rec.id }
                                self.cloudConversations.insert(summary, at: 0)
                                if self.chat.id == rec.id, case .computer = self.chat.transcriptOrigin {
                                    // Preserve active computer-confirmed transcript on screen.
                                } else if self.chat.id == rec.id {
                                    self.chat.title = title
                                    self.setOpenMessages(msgs, origin: .cloud(accountId: live.deviceId, vaultNamespaceId: keys.namespaceId))
                                    self.chat.reconnectPrompt = nil
                                }
                                pulledConvCount += 1
                            }
                        }
                    default:
                        break
                    }
                }
                self.rebuildVisibleHistory()

                // 4. Push locally added, modified, or synced-deleted provider API keys ONLY if key sync is still allowed.
                var keyRecordsToPush: [SyncPlaintextRecord] = []
                let nowIso = Date.now.iso8601
                if keySyncAllowedAfterPull {
                    for (pid, stored) in live.providerApiKeys {
                        guard CloudSyncCrypto.allowedVaultProviderIds.contains(pid) else { continue }
                        let id = "provider_key_\(pid)"
                        let recKey = "provider_key_vault:\(id)"
                        let payload: [String: JSONValue] = [
                            "schemaVersion": .number(1),
                            "providerId": .string(pid),
                            "apiKey": .string(stored.apiKey),
                            "updatedAt": .string(stored.updatedAt),
                        ]
                        let digest = Self.payloadDigest(payload)
                        if live.pushedDigests[recKey] != digest {
                            let nextRev = (live.knownRecordRevisions[recKey] ?? 0) + 1
                            keyRecordsToPush.append(
                                SyncPlaintextRecord(
                                    id: id,
                                    kind: "provider_key_vault",
                                    payload: payload,
                                    revision: nextRev,
                                    updatedAt: stored.updatedAt
                                )
                            )
                        }
                    }
                    for pid in Array(live.knownSyncedProviderDigests.keys) where live.providerApiKeys[pid] == nil {
                        let id = "provider_key_\(pid)"
                        let recKey = "provider_key_vault:\(id)"
                        let nextRev = (live.knownRecordRevisions[recKey] ?? 0) + 1
                        let payload: [String: JSONValue] = [
                            "schemaVersion": .number(1),
                            "providerId": .string(pid),
                            "deleted": .bool(true),
                            "deletedAt": .string(nowIso),
                            "updatedAt": .string(nowIso),
                        ]
                        keyRecordsToPush.append(
                            SyncPlaintextRecord(
                                deleted: true,
                                id: id,
                                kind: "provider_key_vault",
                                payload: payload,
                                revision: nextRev,
                                updatedAt: nowIso
                            )
                        )
                    }
                }

                // Commit pulled chats & keys atomically before optional outbound key push.
                live.syncCursor = max(live.syncCursor, pullRes.nextCursor)
                live.lastSyncedAt = nowIso
                try self.vault.saveCloudAccount(live)
                self.persistCloudCache()
                self.applyCloudAccountState(live)

                if !keyRecordsToPush.isEmpty {
                    let pushRes = try await self.cloudSyncApi.push(
                        baseUrl: live.syncServiceUrl,
                        licenceToken: token,
                        deviceName: "iPhone",
                        keys: keys,
                        records: keyRecordsToPush
                    )
                    // Recheck account AND key consent again after push before writing!
                    guard var postPushLive = self.liveValidCloudAccount(
                        startedGen: startedGen,
                        startedDeviceId: startedDeviceId,
                        startedRecoveryKey: key
                    ) else { return }
                    guard self.isKeySyncStillAllowed(
                        startedGen: startedGen,
                        startedKeyConsentGen: startedKeyConsentGen,
                        live: postPushLive
                    ) else { return }
                    let skipped = Set(pushRes.skippedIds)
                    for rec in keyRecordsToPush where !skipped.contains(rec.id) {
                        let recKey = "\(rec.kind):\(rec.id)"
                        postPushLive.knownRecordRevisions[recKey] = max(postPushLive.knownRecordRevisions[recKey] ?? 0, rec.revision)
                        postPushLive.pushedDigests[recKey] = Self.payloadDigest(rec.payload)
                        if let pid = rec.payload["providerId"]?.string {
                            if rec.deleted == true {
                                postPushLive.knownSyncedProviderDigests.removeValue(forKey: pid)
                            } else if let apiKey = rec.payload["apiKey"]?.string {
                                postPushLive.knownSyncedProviderDigests[pid] = CloudSyncCrypto.sha256Hex(apiKey)
                            }
                        }
                    }
                    postPushLive.lastSyncedAt = Date.now.iso8601
                    try self.vault.saveCloudAccount(postPushLive)
                    self.persistCloudCache()
                    self.applyCloudAccountState(postPushLive)
                    live = postPushLive
                }

                if !silent, self.cloudAccountGeneration == startedGen {
                    self.notice = "Cloud Sync complete — \(pulledConvCount) chats updated, \(live.providerApiKeys.count) model keys ready."
                }
            } catch is CancellationError {
                // Cancelled cleanly by sign-out or vault switch.
            } catch {
                if !silent, self.cloudAccountGeneration == startedGen {
                    self.notice = error.localizedDescription
                }
            }
        }
        activeCloudSyncTask = task
        await task.value
    }

    private func applyCloudAccountState(_ account: CloudAccountVault) {
        let direct = URLSessionDirectAiClient.buildAvailableDirectModels(
            planId: account.planId,
            hasPaidLicence: !(account.licenceToken ?? "").isEmpty,
            hasFreePass: account.freePassEnabled && !(account.freePassToken ?? "").isEmpty,
            configuredProviders: Set(account.providerApiKeys.keys)
        )
        directModels = direct
        cloudPlanId = account.planId
        cloudPlanName = account.planName
        freeStarterEnabled = account.freePassEnabled
        cloudSyncEnabled = account.syncEnabled && !(account.recoveryKey ?? "").isEmpty
        cloudSyncProviderKeys = account.syncProviderKeys
        cloudSyncLastSyncedAt = account.lastSyncedAt
        configuredDirectProviders = account.providerApiKeys.keys.sorted()
        preferCloudChat = account.preferCloudChat
        let computerModels = models.filter { !$0.value.hasPrefix(URLSessionDirectAiClient.directModelPrefix) }
        models = phase == .standalone ? direct : (computerModels + direct)
        if phase == .standalone, selectedModel == "auto", let first = direct.first {
            selectedModel = first.value
        }
    }

    private func resolveExactDirectRoute(_ account: CloudAccountVault) -> (providerId: String, modelId: String, token: String)? {
        guard let parsed = URLSessionDirectAiClient.parseDirectModelValue(selectedModel),
              let token = resolveDirectToken(providerId: parsed.providerId, modelId: parsed.modelId, account: account)
        else { return nil }
        return (parsed.providerId, parsed.modelId, token)
    }

    private func pickDefaultDirectRoute(_ account: CloudAccountVault) -> (providerId: String, modelId: String, token: String)? {
        for option in directModels {
            if let parsed = URLSessionDirectAiClient.parseDirectModelValue(option.value),
               let token = resolveDirectToken(providerId: parsed.providerId, modelId: parsed.modelId, account: account)
            {
                return (parsed.providerId, parsed.modelId, token)
            }
        }
        return nil
    }

    private func pickDirectRoute(_ account: CloudAccountVault) -> (providerId: String, modelId: String, token: String)? {
        if selectedModel.isEmpty || selectedModel == "auto" {
            return pickDefaultDirectRoute(account)
        }
        return resolveExactDirectRoute(account)
    }

    private func resolveDirectToken(providerId: String, modelId: String, account: CloudAccountVault) -> String? {
        if providerId == "teyrin" {
            if let licence = account.licenceToken, !licence.isEmpty {
                if modelId == "nemotron-3.5-lightning-free" || ["professional", "pro", "business"].contains(account.planId ?? "") {
                    return licence
                }
            }
            if modelId == "nemotron-3.5-lightning-free", account.freePassEnabled,
               let pass = account.freePassToken, !pass.isEmpty
            {
                return pass
            }
            return nil
        }
        return account.providerApiKeys[providerId]?.apiKey
    }

    private func verifiedDirectSendMessages(for account: CloudAccountVault) -> [ChatMessage] {
        let currentNs = Self.vaultNamespaceId(for: account.recoveryKey)
        let activeHostId = activeComputerScopeId
        let kept = chat.messages.filter { msg in
            guard let origin = chat.messageOrigins[msg.id] else { return false }
            switch origin {
            case .empty, .demo:
                return false
            case .computer(let hostId):
                return activeHostId != nil && hostId == activeHostId
            case .cloud(let accountId, let vaultNamespaceId):
                return accountId == account.deviceId && vaultNamespaceId == currentNs
            }
        }
        chat.messages = kept
        recomputeTranscriptOrigin()
        return kept
    }

    private func sendDirectCloudChat(prompt: String, account: CloudAccountVault) async {
        guard let route = pickDirectRoute(account) else {
            // P1: Never silently switch away from a manually chosen model/provider.
            if !selectedModel.isEmpty && selectedModel != "auto", let fallback = pickDefaultDirectRoute(account) {
                let fbVal = "\(URLSessionDirectAiClient.directModelPrefix)\(fallback.providerId):\(fallback.modelId)"
                let fbOpt = directModels.first { $0.value == fbVal }
                let fbLabel = fbOpt.map { "\($0.provider) · \($0.label)" }
                    ?? "\(URLSessionDirectAiClient.providerDisplayName(fallback.providerId)) · \(fallback.modelId)"
                let reqLabel = models.first { $0.value == selectedModel }?.label
                    ?? selectedModel.replacingOccurrences(of: URLSessionDirectAiClient.directModelPrefix, with: "")
                pendingRouteSwitchPrompt = PendingRouteSwitchPrompt(
                    prompt: prompt,
                    requestedModelLabel: reqLabel,
                    fallbackModelValue: fbVal,
                    fallbackModelLabel: fbLabel,
                    hasPriorHistory: !chat.messages.isEmpty
                )
                return
            }
            notice = "No direct AI model is ready yet. Activate a Teyrin plan, enable Free Starter, or add an API key in Settings."
            return
        }
        let caps = URLSessionDirectAiClient.directRouteCapabilities(providerId: route.providerId, modelId: route.modelId)
        if !chat.attachments.isEmpty && !caps.supportsAttachments {
            notice = "This chat supports text only. Remove the attached file or connect to your computer to send files."
            return
        }
        let convId = chat.id ?? "cloud_\(UUID().uuidString.lowercased())"
        let runId = "direct_\(UUID().uuidString.lowercased())"
        let assistantId = "stream-\(runId)"
        let nextTitle = (chat.id == nil || chat.title == "New chat") ? String(prompt.prefix(48)) : chat.title
        let currentNs = Self.vaultNamespaceId(for: account.recoveryKey)
        let confirmedMessages = verifiedDirectSendMessages(for: account)
        let history = confirmedMessages
            .filter { ($0.role == "user" || $0.role == "assistant") && !$0.content.isEmpty }
            .map { DirectChatTurn(role: $0.role, content: Self.stripCitationMarkers($0.content)) } + [DirectChatTurn(role: "user", content: prompt)]

        let cloudOrigin = TranscriptOrigin.cloud(accountId: account.deviceId, vaultNamespaceId: currentNs)
        let userMsg = ChatMessage(id: "u_\(UUID().uuidString.lowercased())", role: "user", content: prompt)
        let assistantMsg = ChatMessage(id: assistantId, role: "assistant", content: "", modelLabel: route.modelId)
        chat.id = convId
        chat.title = nextTitle
        chat.draft = ""
        chat.messages = confirmedMessages
        appendOpenMessage(userMsg, origin: cloudOrigin)
        appendOpenMessage(assistantMsg, origin: cloudOrigin)
        chat.reconnectPrompt = nil
        chat.activeRunId = runId
        chat.isSending = true

        let token = chat.token
        let startedGen = cloudAccountGeneration
        let startedDeviceId = account.deviceId
        let wantLocation = locationSharingEnabled && !chat.isIncognito
        let task = Task { [weak self] in
            guard let self else { return }
            do {
                var systemLines = [
                    "You are Teyrin running in direct mobile Cloud Chat (no live web search or local file tools in this mode). Answer clearly and concisely, do not claim to have searched the web, and never emit [[cite:...]] or [source] markers."
                ]
                if wantLocation, let approx = await self.locationProvider?() {
                    if self.cloudAccountGeneration == startedGen {
                        self.approximateLocationPreview = approx.displaySummary
                    }
                    systemLines.append(approx.promptContextLine)
                }
                let finalReply = try await self.directAi.streamReply(
                    providerId: route.providerId,
                    modelId: route.modelId,
                    messages: history,
                    systemPrompt: systemLines.joined(separator: "\n"),
                    billingUrl: account.billingUrl,
                    authToken: route.token,
                    onDelta: { [weak self] delta in
                        let cleanDelta = Self.stripCitationMarkers(delta)
                        await MainActor.run {
                            guard let self,
                                  self.chat.token == token,
                                  self.cloudAccountGeneration == startedGen
                            else { return }
                            if let idx = self.chat.messages.firstIndex(where: { $0.id == assistantId }) {
                                self.chat.messages[idx].content += cleanDelta
                            }
                        }
                    }
                )
                let cleanReply = Self.stripCitationMarkers(finalReply)
                guard self.chat.token == token,
                      self.cloudAccountGeneration == startedGen,
                      self.vault.loadCloudAccount().deviceId == startedDeviceId
                else { return }
                if let idx = self.chat.messages.firstIndex(where: { $0.id == assistantId }) {
                    self.chat.messages[idx].content = cleanReply
                }
                self.chat.isSending = false
                self.chat.activeRunId = nil
                self.directTask = nil
                self.localCloudMessages[convId] = self.chat.messages
                let existing = self.cloudConversations.first { $0.id == convId }
                    ?? self.computerConversations.first { $0.id == convId }
                let summary = ConversationSummary(
                    id: convId,
                    title: nextTitle,
                    updatedAt: .now,
                    pinned: existing?.pinned ?? false,
                    archived: existing?.archived ?? false,
                    projectId: existing?.projectId ?? (self.activeProjectId == "workspace_root" ? nil : self.activeProjectId),
                    preview: String(cleanReply.prefix(120))
                )
                self.cloudConversations.removeAll { $0.id == convId }
                self.cloudConversations.insert(summary, at: 0)
                self.rebuildVisibleHistory()
                self.persistCloudCache()
                if self.notificationsEnabled, let notify = self.onCloudReplyReady {
                    await notify(convId)
                }
                await self.pushSingleCloudConversation(
                    convId: convId,
                    title: nextTitle,
                    messages: self.chat.messages,
                    expectedAccountId: startedDeviceId,
                    expectedVaultNamespaceId: currentNs
                )
            } catch is CancellationError {
                if self.cloudAccountGeneration == startedGen {
                    self.chat.isSending = false
                    self.chat.activeRunId = nil
                    self.directTask = nil
                    self.chat.messages.removeAll { $0.id == assistantId && $0.content.isEmpty }
                    self.recomputeTranscriptOrigin()
                }
            } catch {
                if self.cloudAccountGeneration == startedGen {
                    self.chat.isSending = false
                    self.chat.activeRunId = nil
                    self.directTask = nil
                    self.chat.messages.removeAll { $0.id == assistantId && $0.content.isEmpty }
                    self.recomputeTranscriptOrigin()
                    self.notice = error.localizedDescription
                }
            }
        }
        directTask = task
        await task.value
    }

    private static func vaultNamespaceId(for recoveryKey: String?) -> String? {
        guard let recoveryKey, !recoveryKey.isEmpty else { return nil }
        return try? CloudSyncCrypto.deriveSyncKeys(recoveryKey: recoveryKey).namespaceId
    }

    /// Rebuilds the visible `conversations` and `projects` arrays purely from
    /// independently confirmed computer records plus the currently signed-in
    /// cloud identity's records so signing out or switching vaults removes
    /// cloud-only items immediately while preserving legitimate computer history.
    private func rebuildVisibleHistory() {
        let cloud = vault.loadCloudAccount()
        let showCloud = cloud.hasAnyDirectAi || cloud.syncEnabled
        let baseConvs = phase == .paired ? computerConversations : []
        let baseProjs = phase == .paired ? computerProjects : []

        var convById: [String: ConversationSummary] = [:]
        for item in baseConvs {
            convById[item.id] = item
        }
        if showCloud {
            for item in cloudConversations {
                if let existing = convById[item.id] {
                    convById[item.id] = item.date >= existing.date ? item : existing
                } else {
                    convById[item.id] = item
                }
            }
        }
        if phase == .paired && (!showCloud || cloudConversations.isEmpty) {
            conversations = baseConvs
        } else {
            conversations = convById.values.sorted { $0.date > $1.date }
        }

        var projById: [String: Project] = [:]
        for p in baseProjs { projById[p.id] = p }
        if showCloud {
            for p in cloudProjects { projById[p.id] = p }
        }
        if phase == .paired && (!showCloud || cloudProjects.isEmpty) {
            projects = baseProjs
        } else {
            projects = Array(projById.values)
        }
    }

    private func activePendingRecords(
        for account: CloudAccountVault,
        namespaceId: String
    ) -> [ScopedPendingSyncRecord] {
        (pendingSyncByVault[namespaceId] ?? []).filter {
            $0.originVaultNamespaceId == namespaceId && $0.originAccountId == account.deviceId
        }
    }

    /// Rejects any candidate pending upload batch containing a record whose
    /// origin vault namespace or account does not strictly match the active vault.
    public static func validatePendingBatch(
        _ entries: [ScopedPendingSyncRecord],
        expectedNamespaceId: String,
        expectedAccountId: String
    ) throws -> [SyncPlaintextRecord] {
        for entry in entries {
            guard entry.originVaultNamespaceId == expectedNamespaceId,
                  entry.originAccountId == expectedAccountId
            else {
                throw PlainError("Refused to upload a queued sync edit belonging to a different account or vault.")
            }
        }
        return entries.map(\.record)
    }

    private func persistCloudCache() {
        let cloud = vault.loadCloudAccount()
        let creds = vault.load()
        let snapshot = CloudCacheSnapshot(
            cloudAccountId: cloud.hasAnyDirectAi || cloud.syncEnabled ? cloud.deviceId : nil,
            cloudVaultNamespaceId: Self.vaultNamespaceId(for: cloud.recoveryKey),
            conversations: cloudConversations,
            messagesById: localCloudMessages,
            projects: cloudProjects,
            pendingSyncRecords: [],
            pendingSyncByVault: pendingSyncByVault,
            computerScopeId: creds?.deviceId,
            computerConversations: computerConversations,
            computerProjects: computerProjects,
            computerMessagesById: computerMessagesById
        )
        try? cloudCache.save(snapshot)
    }

    private func enqueuePendingSyncRecord(_ record: SyncPlaintextRecord, for account: CloudAccountVault) {
        guard let ns = Self.vaultNamespaceId(for: account.recoveryKey) else { return }
        var bucket = pendingSyncByVault[ns] ?? []
        bucket.removeAll { $0.originAccountId == account.deviceId && $0.record.kind == record.kind && $0.record.id == record.id }
        bucket.append(
            ScopedPendingSyncRecord(
                originAccountId: account.deviceId,
                originVaultNamespaceId: ns,
                record: record
            )
        )
        pendingSyncByVault[ns] = bucket
        persistCloudCache()
    }

    private func flushPendingSyncRecordsChecked(
        startedGen: UInt64,
        startedKeyConsentGen: UInt64,
        startedDeviceId: String,
        startedRecoveryKey: String,
        keys: DerivedSyncKeys
    ) async throws -> CloudAccountVault? {
        guard let liveBefore = liveValidCloudAccount(
            startedGen: startedGen,
            startedDeviceId: startedDeviceId,
            startedRecoveryKey: startedRecoveryKey
        ), let token = liveBefore.licenceToken, !token.isEmpty else { return nil }
        let keySyncAllowedBefore = isKeySyncStillAllowed(
            startedGen: startedGen,
            startedKeyConsentGen: startedKeyConsentGen,
            live: liveBefore
        )
        let rawEntries = pendingSyncByVault[keys.namespaceId] ?? []
        // Strictly reject any mismatched vault/account entries before upload!
        let eligibleEntries = rawEntries.filter { entry in
            entry.originVaultNamespaceId == keys.namespaceId &&
                entry.originAccountId == liveBefore.deviceId &&
                (keySyncAllowedBefore || entry.record.kind != "provider_key_vault")
        }
        guard !eligibleEntries.isEmpty else { return liveBefore }
        let batch = try Self.validatePendingBatch(
            eligibleEntries,
            expectedNamespaceId: keys.namespaceId,
            expectedAccountId: liveBefore.deviceId
        )
        let res = try await cloudSyncApi.push(
            baseUrl: liveBefore.syncServiceUrl,
            licenceToken: token,
            deviceName: "iPhone",
            keys: keys,
            records: batch
        )
        guard var live = liveValidCloudAccount(
            startedGen: startedGen,
            startedDeviceId: startedDeviceId,
            startedRecoveryKey: startedRecoveryKey
        ) else { return nil }
        let keySyncAllowedAfter = isKeySyncStillAllowed(
            startedGen: startedGen,
            startedKeyConsentGen: startedKeyConsentGen,
            live: live
        )
        let skipped = Set(res.skippedIds)
        for rec in batch where !skipped.contains(rec.id) {
            let recKey = "\(rec.kind):\(rec.id)"
            live.knownRecordRevisions[recKey] = max(live.knownRecordRevisions[recKey] ?? 0, rec.revision)
            live.pushedDigests[recKey] = Self.payloadDigest(rec.payload)
            if rec.kind == "provider_key_vault", keySyncAllowedAfter, let pid = rec.payload["providerId"]?.string {
                if rec.deleted == true {
                    live.knownSyncedProviderDigests.removeValue(forKey: pid)
                } else if let apiKey = rec.payload["apiKey"]?.string {
                    live.knownSyncedProviderDigests[pid] = CloudSyncCrypto.sha256Hex(apiKey)
                }
            }
        }
        // Remove ONLY the exact (account, vault, kind, id, revision) batch items processed here.
        let processedSigs = Set(batch.map { "\($0.kind):\($0.id):\($0.revision)" })
        if var bucket = pendingSyncByVault[keys.namespaceId] {
            bucket.removeAll { entry in
                entry.originAccountId == live.deviceId &&
                    entry.originVaultNamespaceId == keys.namespaceId &&
                    processedSigs.contains("\(entry.record.kind):\(entry.record.id):\(entry.record.revision)")
            }
            if bucket.isEmpty {
                pendingSyncByVault.removeValue(forKey: keys.namespaceId)
            } else {
                pendingSyncByVault[keys.namespaceId] = bucket
            }
        }
        live.lastSyncedAt = Date.now.iso8601
        try? vault.saveCloudAccount(live)
        persistCloudCache()
        return live
    }

    private func pushSingleCloudConversation(
        convId: String,
        title: String,
        messages: [ChatMessage],
        expectedAccountId: String? = nil,
        expectedVaultNamespaceId: String? = nil
    ) async {
        let startedGen = cloudAccountGeneration
        let startedKeyConsentGen = keySyncConsentGeneration
        let account = vault.loadCloudAccount()
        guard account.syncEnabled,
              let key = account.recoveryKey, !key.isEmpty,
              let token = account.licenceToken, !token.isEmpty
        else { return }
        if let expectedAccountId, account.deviceId != expectedAccountId { return }
        if let expectedVaultNamespaceId, Self.vaultNamespaceId(for: key) != expectedVaultNamespaceId { return }
        let recKey = "conversation_delta:\(convId)"
        let nextRev = (account.knownRecordRevisions[recKey] ?? 0) + 1
        let existing = cloudConversations.first { $0.id == convId }
            ?? conversations.first { $0.id == convId }
        let msgValues: [JSONValue] = messages
            .filter { $0.role == "user" || $0.role == "assistant" }
            .map { .object(["role": .string($0.role), "content": .string($0.content)]) }
        let nowIso = Date.now.iso8601
        var payload: [String: JSONValue] = [
            "title": .string(title),
            "pinned": .bool(existing?.pinned ?? false),
            "archived": .bool(existing?.archived ?? false),
            "messages": .array(msgValues),
        ]
        if let projectId = existing?.projectId {
            payload["projectId"] = .string(projectId)
        }
        let rec = SyncPlaintextRecord(
            id: convId,
            kind: "conversation_delta",
            payload: payload,
            revision: nextRev,
            updatedAt: nowIso
        )
        // Persist into durable vault-bound queue BEFORE network push so failures survive restart.
        enqueuePendingSyncRecord(rec, for: account)
        do {
            let keys = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: key)
            if let flushed = try await flushPendingSyncRecordsChecked(
                startedGen: startedGen,
                startedKeyConsentGen: startedKeyConsentGen,
                startedDeviceId: account.deviceId,
                startedRecoveryKey: key,
                keys: keys
            ) {
                applyCloudAccountState(flushed)
            }
        } catch {
            // Kept in pendingSyncByVault[ns] on disk for safe recovery on next sync/reconnect.
        }
    }

    private func pushCloudConversationDeletion(convId: String) async {
        let startedGen = cloudAccountGeneration
        let startedKeyConsentGen = keySyncConsentGeneration
        let account = vault.loadCloudAccount()
        guard account.syncEnabled,
              let key = account.recoveryKey, !key.isEmpty,
              let token = account.licenceToken, !token.isEmpty
        else { return }
        let recKey = "conversation_delta:\(convId)"
        let nextRev = (account.knownRecordRevisions[recKey] ?? 0) + 1
        let nowIso = Date.now.iso8601
        let rec = SyncPlaintextRecord(
            deleted: true,
            id: convId,
            kind: "conversation_delta",
            payload: [
                "deleted": .bool(true),
                "deletedAt": .string(nowIso),
            ],
            revision: nextRev,
            updatedAt: nowIso
        )
        enqueuePendingSyncRecord(rec, for: account)
        do {
            let keys = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: key)
            if let flushed = try await flushPendingSyncRecordsChecked(
                startedGen: startedGen,
                startedKeyConsentGen: startedKeyConsentGen,
                startedDeviceId: account.deviceId,
                startedRecoveryKey: key,
                keys: keys
            ) {
                applyCloudAccountState(flushed)
            }
        } catch {
            // Kept in pendingSyncByVault[ns] on disk for retry on next sync/reconnect.
        }
    }

    private static func payloadDigest(_ payload: [String: JSONValue]) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(payload),
              let text = String(data: data, encoding: .utf8)
        else { return "" }
        return CloudSyncCrypto.sha256Hex(text)
    }

    private func sendDemo(_ prompt: String, _ attachments: [Attachment]) {
        if chat.id == nil {
            chat.id = "demo-\(UUID().uuidString)"
            chat.title = String(prompt.prefix(60))
        }
        appendOpenMessage(
            ChatMessage(
                id: UUID().uuidString, role: "user", content: prompt, attachedNames: attachments.map(\.fileName)
            ),
            origin: .demo
        )
        chat.draft = ""
        chat.attachments = []
        appendOpenMessage(DemoData.reply(to: prompt), origin: .demo)
    }
}

private func === (left: any Computer, right: (any Computer)?) -> Bool {
    (left as AnyObject) === (right as AnyObject?)
}
