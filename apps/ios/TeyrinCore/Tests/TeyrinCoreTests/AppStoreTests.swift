import Foundation
import Testing
@testable import TeyrinCore

private final class Vault: CredentialStore, @unchecked Sendable {
    var saved: Credentials?
    init(_ saved: Credentials?) { self.saved = saved }
    func load() -> Credentials? { saved }
    func save(_ credentials: Credentials) { saved = credentials }
    func clear() { saved = nil }
}

/// A computer that answers from memory and records what it was asked.
@MainActor private final class FakeComputer: Computer {
    var state: Bootstrap
    var detail = ConversationDetail(id: "c1", title: "Chat", activeRunId: nil, messages: [])
    var starts: [ChatStart] = []
    var uploads: [AttachmentUpload] = []
    var decisions: [(String, ApprovalDecision)] = []
    var startError: (any Error)?
    /// Runs while the start request is still waiting for its answer.
    var duringStart: (() async -> Void)?
    private let live = AsyncStream.makeStream(of: LiveUpdate.self)

    init() {
        state = DemoData.bootstrap()
        state.pendingApprovals = []
        state.latestSeq = 5
    }

    func emit(_ update: LiveUpdate) { live.continuation.yield(update) }
    func emit(_ seq: Int, _ type: String, _ payload: String = "{}") {
        let text = #"{"seq":\#(seq),"type":"\#(type)","payload":\#(payload)}"#
        emit(.event(try! JSONDecoder().decode(LiveEvent.self, from: Data(text.utf8))))
    }

    nonisolated func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> {
        AsyncStream { continuation in
            Task {
                _ = await lastSequence()
                continuation.yield(.connected)
                for await update in live.stream { continuation.yield(update) }
            }
        }
    }

    nonisolated func stop() {}
    func bootstrap() async throws -> Bootstrap { state }
    func renewToken() async throws -> TokenRenewal { TokenRenewal(accessToken: "new") }
    func conversation(_ id: String) async throws -> ConversationDetail { detail }
    func rename(_ id: String, title: String) async throws {}
    func pin(_ id: String, _ pinned: Bool) async throws {}
    func delete(_ id: String) async throws {}
    func startChat(_ chat: ChatStart) async throws -> ChatStarted {
        starts.append(chat)
        await duringStart?()
        if let startError { throw startError }
        return ChatStarted(runId: "r1", conversationId: "c1", runActive: true)
    }
    func cancelChat(runId: String) async throws {}
    func clearIncognito(_ id: String) async throws {}
    func upload(_ upload: AttachmentUpload, incognito: Bool) async throws -> AttachmentUploaded {
        uploads.append(upload)
        return AttachmentUploaded(fileId: "f1", ephemeralAttachmentId: nil, conversationId: nil)
    }
    var selectProjectHandler: ((String) async throws -> ProjectsResponse)?
    func selectProject(_ id: String) async throws -> ProjectsResponse {
        if let selectProjectHandler { return try await selectProjectHandler(id) }
        throw PlainError("no")
    }
    func decide(_ approval: Approval, _ decision: ApprovalDecision) async throws {
        decisions.append((approval.payloadDigest, decision))
    }
    func setBypassPermissions(_ enabled: Bool) async throws -> BypassPermissions { throw PlainError("no") }
    func setAutomation(_ id: String, enabled: Bool) async throws -> AutomationsResponse { throw PlainError("no") }
    func download(_ artifact: ArtifactRef, into folder: URL) async throws -> URL { throw PlainError("no") }
}

@MainActor struct AppStoreTests {
    private let vault = Vault(Credentials(
        serverUrl: "https://mac.example", accessToken: "old", deviceId: "d", hostName: "Mac", fingerprint: "fp_12345678"
    ))

    private func defaults(hasRun: Bool = true) -> UserDefaults {
        let defaults = UserDefaults(suiteName: "teyrin-test-\(UUID().uuidString)")!
        defaults.set(hasRun, forKey: "hasRun")
        return defaults
    }

    private func until(_ condition: () -> Bool) async {
        for _ in 0..<400 where !condition() { try? await Task.sleep(for: .milliseconds(5)) }
        #expect(condition())
    }

    private func connected() async -> (AppStore, FakeComputer) {
        let computer = FakeComputer()
        let store = AppStore(vault: vault, defaults: defaults(), appVersion: "1.0.0") { _ in computer }
        store.activate()
        await until { store.connection == .connected && store.hasLoaded }
        return (store, computer)
    }

    private func delta(_ text: String, run: String = "r1") -> String {
        #"{"conversationId":"c1","runId":"\#(run)","chatEvent":{"type":"chat.delta","content":"\#(text)"}}"#
    }

    @Test func aReplyThatStartsBeforeTheAnswerIsKept() async {
        let (store, computer) = await connected()
        computer.duringStart = {
            computer.emit(6, "chat.event", self.delta("Hel"))
            try? await Task.sleep(for: .milliseconds(30))
        }
        store.chat.draft = " Hi "
        await store.send()
        computer.emit(7, "chat.event", delta("lo"))
        // Sent again after a reconnect: already shown.
        computer.emit(7, "chat.event", delta("lo"))
        await until { store.chat.messages.last?.content == "Hello" }
        #expect(store.chat.messages.map(\.role) == ["user", "assistant"])
        #expect(store.chat.id == "c1")
        #expect(store.chat.isWorking)

        computer.detail.messages = store.chat.messages
        computer.emit(8, "chat.run_finished", #"{"conversationId":"c1","runId":"r1"}"#)
        await until { !store.chat.isWorking }
        #expect(store.chat.messages.last?.content == "Hello")
    }

    private final class PaidVault: CredentialStore, @unchecked Sendable {
        var saved: Credentials?
        var cloud: CloudAccountVault
        init(_ saved: Credentials?, _ cloud: CloudAccountVault) { (self.saved, self.cloud) = (saved, cloud) }
        func load() -> Credentials? { saved }
        func save(_ credentials: Credentials) { saved = credentials }
        func clear() { saved = nil }
        func loadCloudAccount() -> CloudAccountVault { cloud }
        func saveCloudAccount(_ account: CloudAccountVault) { cloud = account }
        func clearCloudAccount() { cloud = CloudAccountVault() }
    }

    private final class Speaker: DirectAiGateway, @unchecked Sendable {
        @Locked var spoken = 0
        func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "" }
        func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { "" }
        func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
        func streamReply(
            providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String,
            authToken: String, onDelta: @escaping @Sendable (String) async -> Void
        ) async throws -> String { "" }
        func synthesizeSpeech(
            billingUrl: String, authToken: String, text: String, voice: String, format: String
        ) async throws -> Data {
            spoken += 1
            return Data([1])
        }
    }

    @Test func aComputerChatIsReadInTheNaturalVoiceOnlyWhenTheComputerSaysItMay() async {
        let raw = #"{"subscriptionId":"s","deviceId":"d","plan":"pro","paidThrough":2000000000000,"expiresAt":2000000000000}"#
        let licence = "teyrin1.\(Data(raw.utf8).base64EncodedString()).fakesig"
        let paid = PaidVault(vault.saved, CloudAccountVault(licenceToken: licence, planId: "pro", planName: "Pro"))
        let computer = FakeComputer()
        let speaker = Speaker()
        let store = AppStore(
            vault: paid, defaults: defaults(), appVersion: "1.0.0", connect: { _ in computer }, directAi: speaker
        )
        store.activate()
        await until { store.connection == .connected && store.hasLoaded }
        store.chat.draft = "Hi"
        await store.send()
        computer.emit(7, "chat.event", delta("Hello"))
        await until { store.chat.messages.last?.content == "Hello" }
        #expect(store.canUseEnhancedCloudVoiceForActiveChat)

        // An older computer app says nothing, and a model on the computer says no.
        for answer in [nil, false] as [Bool?] {
            computer.detail.naturalVoiceAllowed = answer
            #expect(await store.synthesizeCloudSpeech(text: "Hello", language: "en-GB") == nil)
        }
        #expect(speaker.spoken == 0)
        computer.detail.naturalVoiceAllowed = true
        #expect(await store.synthesizeCloudSpeech(text: "Hello", language: "en-GB") == Data([1]))
    }

    @Test func tryingAgainCannotSendTwice() async {
        let (store, computer) = await connected()
        computer.startError = PlainError("Lost the connection.")
        store.chat.draft = "Pay the invoice"
        await store.send()
        #expect(store.chat.draft == "Pay the invoice")
        #expect(store.chat.messages.isEmpty)
        #expect(store.notice == "Lost the connection.")
        computer.startError = nil
        await store.send()
        #expect(computer.starts.count == 2)
        #expect(computer.starts[0].clientMessageId != nil)
        #expect(computer.starts[0].clientMessageId == computer.starts[1].clientMessageId)
    }

    @Test func anAnswerForAnotherChatIsNotShownInThisOne() async {
        let (store, computer) = await connected()
        computer.duringStart = { store.newChat() }
        store.chat.draft = "First"
        await store.send()
        #expect(store.chat.id == nil)
        #expect(store.chat.messages.isEmpty)
        #expect(!store.chat.isWorking)
    }

    @Test func approvesExactlyWhatWasShown() async {
        let (store, computer) = await connected()
        var approval = DemoData.approval
        approval.payloadDigest = "digest-1"
        let text = String(decoding: try! JSONEncoder().encode([approval]), as: UTF8.self)
        computer.emit(6, "approvals.changed", #"{"pending":\#(text)}"#)
        await until { store.approvals.count == 1 }
        await store.decide(store.approvals[0], .allowOnce)
        #expect(computer.decisions.first?.0 == "digest-1")
        #expect(store.approvals.isEmpty)
    }

    @Test func aRemovedPhoneKeepsNothing() async {
        let (store, computer) = await connected()
        store.chat.draft = "Private"
        computer.emit(.unpaired)
        await until { store.phase == .unpaired }
        #expect(vault.saved == nil)
        #expect(store.conversations.isEmpty)
        #expect(store.chat.draft.isEmpty)
        #expect(store.notice != nil)
    }

    @Test func aPairingAboutToEndIsRenewed() async {
        let computer = FakeComputer()
        computer.state.tokenExpiresAt = (Date.now + 3600).iso8601
        let store = AppStore(vault: vault, defaults: defaults(), appVersion: "1.0.0") { _ in computer }
        store.activate()
        await until { vault.saved?.accessToken == "new" }
        store.suspend()
    }

    @Test func aFreshInstallStartsUnpaired() {
        let store = AppStore(vault: vault, defaults: defaults(hasRun: false), appVersion: "1.0.0")
        #expect(store.phase == .unpaired)
        #expect(vault.saved == nil)
    }

    @Test func demoModeNeedsNoComputer() async {
        let store = AppStore(vault: Vault(nil), defaults: defaults(), appVersion: "1.0.0") { _ in
            Issue.record("Demo mode connected to something")
            throw PlainError("no")
        }
        store.startDemo()
        store.open(store.conversations[0])
        #expect(store.chat.messages.count == 2)
        await store.decide(store.approvals[0], .deny)
        #expect(store.approvals.isEmpty)
        store.newChat()
        store.chat.draft = "Hello"
        await store.send()
        #expect(store.chat.messages.count == 2)
        store.leaveDemo()
        #expect(store.phase == .unpaired)
        #expect(store.conversations.isEmpty)
    }

    @Test func finding11IdenticalRetryReusesIdButChangedAttachmentOrTargetGetsFreshId() async {
        let (store, computer) = await connected()
        computer.startError = PlainError("Lost the connection.")

        // 1. Initial send with a.txt fails with an uncertain error.
        store.chat.draft = "Check this file"
        store.chat.attachments = [
            Attachment(fileName: "a.txt", mimeType: "text/plain", data: Data("alpha".utf8))
        ]
        await store.send()
        let firstMessageId = computer.starts.first?.clientMessageId
        let firstUploadId = computer.uploads.first?.clientUploadId
        #expect(firstMessageId != nil)
        #expect(firstUploadId == "\(firstMessageId!):0")

        // 2. Identical retry reuses the exact same message and upload IDs.
        await store.send()
        #expect(computer.starts.count == 2)
        #expect(computer.starts[1].clientMessageId == firstMessageId)
        #expect(computer.uploads[1].clientUploadId == firstUploadId)

        // 3. Replacing a.txt with b.txt while keeping the prompt unchanged MUST mint a fresh ID.
        store.chat.attachments = [
            Attachment(fileName: "b.txt", mimeType: "text/plain", data: Data("beta".utf8))
        ]
        await store.send()
        let changedFileId = computer.starts[2].clientMessageId
        #expect(changedFileId != nil)
        #expect(changedFileId != firstMessageId)
        #expect(computer.uploads[2].clientUploadId == "\(changedFileId!):0")

        // 4. Changing chat mode with the same prompt & attachment MUST mint a fresh ID.
        store.selectedMode = "plan"
        await store.send()
        let changedModeId = computer.starts[3].clientMessageId
        #expect(changedModeId != nil)
        #expect(changedModeId != changedFileId)

        // 5. Same filename and length with different bytes MUST mint a fresh ID.
        store.chat.attachments = [
            Attachment(fileName: "b.txt", mimeType: "text/plain", data: Data("bEta".utf8))
        ]
        await store.send()
        let changedBytesId = computer.starts[4].clientMessageId
        #expect(changedBytesId != changedModeId)

        // 6. Changing attachment MIME type MUST mint a fresh ID.
        store.chat.attachments = [
            Attachment(fileName: "b.txt", mimeType: "text/markdown", data: Data("bEta".utf8))
        ]
        await store.send()
        let changedMimeId = computer.starts[5].clientMessageId
        #expect(changedMimeId != changedBytesId)

        // 7. Changing attachment order MUST mint a fresh ID.
        let attOne = Attachment(fileName: "one.txt", mimeType: "text/plain", data: Data("1".utf8))
        let attTwo = Attachment(fileName: "two.txt", mimeType: "text/plain", data: Data("2".utf8))
        store.chat.attachments = [attOne, attTwo]
        await store.send()
        let orderOneId = computer.starts[6].clientMessageId
        store.chat.attachments = [attTwo, attOne]
        await store.send()
        let orderTwoId = computer.starts[7].clientMessageId
        #expect(orderOneId != orderTwoId)

        // 8. Changing project, model, workspace, or privacy flags MUST mint a fresh ID.
        computer.selectProjectHandler = { id in
            ProjectsResponse(
                activeProjectId: id,
                projects: [Project(id: id, name: "Alt Project", conversationCount: 0)],
                codeWorkspaces: [CodeWorkspace(id: "ws_2", name: "Alt WS", projectId: id)],
                activeCodeWorkspaceId: "ws_2"
            )
        }
        await store.select(project: "proj_2")
        await store.send()
        let changedProjectId = computer.starts[8].clientMessageId
        #expect(changedProjectId != orderTwoId)

        store.selectedModel = "model_alt"
        await store.send()
        let changedModelId = computer.starts[9].clientMessageId
        #expect(changedModelId != changedProjectId)

        computer.selectProjectHandler = { id in
            ProjectsResponse(
                activeProjectId: id,
                projects: [Project(id: id, name: "Alt Project", conversationCount: 0)],
                codeWorkspaces: [CodeWorkspace(id: "ws_3", name: "Other WS", projectId: id)],
                activeCodeWorkspaceId: "ws_3"
            )
        }
        await store.select(project: "proj_2")
        await store.send()
        let changedWorkspaceId = computer.starts[10].clientMessageId
        #expect(changedWorkspaceId != changedModelId)

        store.chat.isLocalOnly = true
        await store.send()
        let changedLocalOnlyId = computer.starts[11].clientMessageId
        #expect(changedLocalOnlyId != changedWorkspaceId)

        // 9. Identical retry after a lost acknowledgement reuses the exact same ID once more.
        let retryBase = changedLocalOnlyId
        computer.startError = nil
        await store.send()
        #expect(computer.starts[12].clientMessageId == retryBase)
    }
}
