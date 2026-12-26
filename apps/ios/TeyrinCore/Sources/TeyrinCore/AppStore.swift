import Foundation
import Observation

/// The chat on screen.
public struct OpenChat: Equatable, Sendable {
    /// Changes whenever another chat is opened, so a late answer to the last
    /// one is never shown in this one.
    let token = UUID()
    public internal(set) var id: String?
    public internal(set) var title = "New chat"
    public internal(set) var messages: [ChatMessage] = []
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
    public enum Phase: Equatable { case unpaired, demo, paired }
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
    public private(set) var capabilities = Capabilities()
    public private(set) var isWorkingWithoutAsking = false
    public var chat = OpenChat()
    /// One thing to tell the owner. Cleared when they dismiss it.
    public var notice: String?

    public var selectedModel: String { didSet { defaults.set(selectedModel, forKey: "model") } }
    public var selectedMode: String { didSet { defaults.set(selectedMode, forKey: "mode") } }
    public var asksForFace: Bool { didSet { defaults.set(asksForFace, forKey: "asksForFace") } }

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

    private let vault: any CredentialStore
    private let defaults: UserDefaults
    private let appVersion: String
    private let connect: @Sendable (Credentials) async throws -> any Computer

    public init(
        vault: any CredentialStore = KeychainStore(), defaults: UserDefaults = .standard, appVersion: String,
        connect: @escaping @Sendable (Credentials) async throws -> any Computer = { try await CompanionAPI($0) }
    ) {
        self.vault = vault
        self.defaults = defaults
        self.appVersion = appVersion
        self.connect = connect
        // The Keychain outlives the app. A fresh install starts unpaired.
        if !defaults.bool(forKey: "hasRun") {
            vault.clear()
            defaults.set(true, forKey: "hasRun")
        }
        selectedModel = defaults.string(forKey: "model") ?? "auto"
        selectedMode = defaults.string(forKey: "mode") ?? "auto"
        asksForFace = defaults.object(forKey: "asksForFace") as? Bool ?? true
        let credentials = vault.load()
        phase = credentials == nil ? .unpaired : .paired
        hostName = credentials?.hostName ?? ""
    }

    // MARK: Coming and going

    /// The app is on screen.
    public func activate() {
        guard phase == .paired, session == nil, let credentials = vault.load() else { return }
        connection = .connecting
        isSynced = false
        session = Task { await follow(credentials) }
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
        models = bootstrap.models
        conversations = bootstrap.conversations
        projects = bootstrap.projects
        activeProjectId = bootstrap.activeProjectId ?? "workspace_root"
        codeWorkspaces = bootstrap.codeWorkspaces
        activeCodeWorkspaceId = bootstrap.activeCodeWorkspaceId
        approvals = bootstrap.pendingApprovals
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
        reset()
        try? FileManager.default.removeItem(at: Self.downloads)
        phase = .unpaired
        notice = reason
    }

    private func reset() {
        suspend()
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

    public func open(_ conversation: ConversationSummary) {
        leaveChat()
        chat.id = conversation.id
        chat.title = conversation.title
        chat.draft = drafts[conversation.id] ?? ""
        if phase == .demo {
            chat.messages = DemoData.messages[conversation.id] ?? []
        } else {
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
            chat.messages = detail.messages
            chat.activeRunId = detail.activeRunId.flatMap { finishedRuns.contains($0) ? nil : $0 }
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
        chat.messages.append(ChatMessage(
            id: messageId, role: "user", content: prompt, attachedNames: attachments.map(\.fileName)
        ))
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
        guard let runId = chat.activeRunId else { return }
        chat.isStopping = true
        await attempt { try await $0.cancelChat(runId: runId) } orElse: { self.chat.isStopping = false }
    }

    public func rename(_ id: String, to title: String) async {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return }
        if await attempt({ try await $0.rename(id, title: String(title.prefix(140))) }) {
            if let index = conversations.firstIndex(where: { $0.id == id }) { conversations[index].title = title }
            if chat.id == id { chat.title = title }
        }
    }

    public func setPinned(_ id: String, _ pinned: Bool) async {
        if await attempt({ try await $0.pin(id, pinned) }), let index = conversations.firstIndex(where: { $0.id == id }) {
            conversations[index].pinned = pinned
        }
    }

    public func delete(_ id: String) async {
        if await attempt({ try await $0.delete(id) }) {
            conversations.removeAll { $0.id == id }
            drafts[id] = nil
            if chat.id == id { newChat() }
        }
    }

    // MARK: Everything else

    public func decide(_ approval: Approval, _ decision: ApprovalDecision) async {
        if phase == .demo {
            approvals.removeAll { $0.id == approval.id }
            let answer = decision == .deny ? "You said no, so nothing was sent." : "You approved it. In demo mode nothing is really sent."
            if chat.id == approval.conversationId {
                chat.messages.append(ChatMessage(id: UUID().uuidString, role: "assistant", content: answer, modelLabel: "Demo"))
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
            projects = answer.projects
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
            if let pending = payload["pending"]?.decoded(as: [Approval].self) { approvals = pending }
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
        guard let id = chat.id, let runId = payload["runId"]?.string,
              let messages = ChatStream.apply(payload, to: chat.messages, conversationId: id)
        else { return }
        chat.messages = messages
        let isOver = payload["chatEvent"]?["type"]?.string == "chat.completed" || finishedRuns.contains(runId)
        chat.activeRunId = isOver ? nil : runId
    }

    private func mark(_ id: String?, isRunning: Bool) {
        if let index = conversations.firstIndex(where: { $0.id == id }) { conversations[index].hasActiveRun = isRunning }
    }

    // MARK: Demo mode

    public func startDemo() {
        reset()
        let demo = DemoData.bootstrap()
        show(demo)
        connection = .connected
        phase = .demo
    }

    public func leaveDemo() {
        reset()
        phase = .unpaired
    }

    private func sendDemo(_ prompt: String, _ attachments: [Attachment]) {
        if chat.id == nil {
            chat.id = "demo-\(UUID().uuidString)"
            chat.title = String(prompt.prefix(60))
        }
        chat.messages.append(ChatMessage(
            id: UUID().uuidString, role: "user", content: prompt, attachedNames: attachments.map(\.fileName)
        ))
        chat.draft = ""
        chat.attachments = []
        chat.messages.append(DemoData.reply(to: prompt))
    }
}

private func === (left: any Computer, right: (any Computer)?) -> Bool {
    (left as AnyObject) === (right as AnyObject?)
}
