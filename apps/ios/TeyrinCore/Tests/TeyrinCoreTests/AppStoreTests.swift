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
        AttachmentUploaded(fileId: "f1", ephemeralAttachmentId: nil, conversationId: nil)
    }
    func selectProject(_ id: String) async throws -> ProjectsResponse { throw PlainError("no") }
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
}
