import Foundation
import Testing
@testable import TeyrinCore

/// Writing to the computer while it is off.
@MainActor struct WaitingMessagesTests {
    private final class Vault: CredentialStore, @unchecked Sendable {
        @Locked var creds: Credentials? = Credentials(serverUrl: "https://mac.local:8443", accessToken: "tok", deviceId: "phone-1", hostName: "Office Mac", fingerprint: "fp")
        func load() -> Credentials? { creds }
        func save(_ credentials: Credentials) throws { creds = credentials }
        func clear() { creds = nil }
        func loadCloudAccount() -> CloudAccountVault { CloudAccountVault() }
        func saveCloudAccount(_ account: CloudAccountVault) throws {}
    }

    private final class Mac: Computer, @unchecked Sendable {
        @Locked var got: [ChatStart] = []
        @Locked var uploads: [String] = []
        /// What it answers with, in order, before it accepts anything.
        @Locked var failures: [any Error] = []
        let (events, sender) = AsyncStream<LiveUpdate>.makeStream()

        func bootstrap() async throws -> Bootstrap { try JSONDecoder().decode(Bootstrap.self, from: Data(#"{"hostName":"Office Mac"}"#.utf8)) }
        func startChat(_ chat: ChatStart) async throws -> ChatStarted {
            got.append(chat)
            if !failures.isEmpty { throw failures.removeFirst() }
            return ChatStarted(runId: "run_\(got.count)", conversationId: chat.conversationId ?? "conv_new", runActive: false)
        }
        func upload(_ upload: AttachmentUpload, incognito: Bool) async throws -> AttachmentUploaded {
            uploads.append(upload.fileName)
            return try JSONDecoder().decode(AttachmentUploaded.self, from: Data(#"{"fileId":"file_1"}"#.utf8))
        }
        func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> { events }
        func stop() {}
        func renewToken() async throws -> TokenRenewal { throw PlainError("unused") }
        func conversation(_ id: String) async throws -> ConversationDetail { throw PlainError("unused") }
        func rename(_ id: String, title: String) async throws {}
        func pin(_ id: String, _ pinned: Bool) async throws {}
        func delete(_ id: String) async throws {}
        func cancelChat(runId: String) async throws {}
        func clearIncognito(_ id: String) async throws {}
        func selectProject(_ id: String) async throws -> ProjectsResponse { throw PlainError("unused") }
        func decide(_ approval: Approval, _ decision: ApprovalDecision) async throws {}
        func setBypassPermissions(_ enabled: Bool) async throws -> BypassPermissions { throw PlainError("unused") }
        func setAutomation(_ id: String, enabled: Bool) async throws -> AutomationsResponse { throw PlainError("unused") }
        func download(_ artifact: ArtifactRef, into folder: URL) async throws -> URL { throw PlainError("unused") }
    }

    private let vault = Vault(), mac = Mac(), cache = InMemoryCloudCacheStore()

    private func open() -> AppStore {
        let defaults = UserDefaults(suiteName: "waiting.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let mac = mac
        let store = AppStore(vault: vault, defaults: defaults, appVersion: "1.1.0", connect: { _ in mac }, cloudCache: cache)
        store.activate()
        return store
    }

    private func write(_ text: String, in store: AppStore) async {
        store.chat.draft = text
        await store.send()
    }

    private func until(_ isTrue: () -> Bool) async {
        for _ in 0..<600 where !isTrue() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func itGoesByItselfWhenTheComputerIsBack() async {
        let store = open()
        store.chat.attachments = [Attachment(fileName: "plan.txt", mimeType: "text/plain", data: Data("a".utf8))]
        await write("Tidy the shed list", in: store)
        await write("and sort it by size", in: store)
        #expect(store.waitingHere.map(\.text) == ["Tidy the shed list\n\nand sort it by size"])
        #expect(store.chat.draft.isEmpty && store.chat.attachments.isEmpty && store.notice == nil && mac.got.isEmpty)

        store.chat.draft = "Half a thought"
        mac.sender.yield(.connected)
        await until { store.waitingMessages.isEmpty && !store.chat.isSending }
        #expect(mac.got.map(\.prompt) == ["Tidy the shed list\n\nand sort it by size"] && mac.uploads == ["plan.txt"])
        #expect(store.chat.id == "conv_new" && store.chat.messages.map(\.content) == ["Tidy the shed list\n\nand sort it by size"])
        #expect(store.chat.draft == "Half a thought")
        #expect(cache.load().waitingMessages.isEmpty)
    }

    @Test func itIsStillThereAfterTheAppWasClosed() async {
        await write("Tidy the shed list", in: open())
        let store = open()
        #expect(store.waitingMessages.map(\.text) == ["Tidy the shed list"] && store.waitingHere.isEmpty)
        store.openWaiting(store.waitingMessages[0])
        #expect(store.waitingHere.count == 1)
        store.newChat()
        mac.sender.yield(.connected)
        await until { store.waitingMessages.isEmpty }
        #expect(mac.got.count == 1 && store.chat.id == nil && store.chat.messages.isEmpty)
    }

    @Test func aRepeatKeepsItsIdSoItIsAnsweredOnce() async {
        mac.failures = [PlainError("The connection was lost."), CompanionError.refused(status: 503, message: "Starting up")]
        let store = open()
        await write("Tidy the shed list", in: store)
        mac.sender.yield(.connected)
        await until { store.waitingMessages.isEmpty }
        #expect(mac.got.count == 3 && Set(mac.got.map(\.clientMessageId)).count == 1)
        #expect(store.chat.messages.count == 1)
    }

    @Test func aBusyChatIsAskedAgain() async {
        mac.failures = [CompanionError.refused(status: 400, message: "This conversation already has an active run.")]
        let store = open()
        await write("Tidy the shed list", in: store)
        mac.sender.yield(.connected)
        await until { store.waitingMessages.isEmpty }
        #expect(mac.got.count == 2 && store.chat.messages.count == 1)
    }

    @Test func aRefusedMessageWaitsForTheOwner() async {
        mac.failures = [CompanionError.refused(status: 400, message: "That project is gone.")]
        let store = open()
        await write("Tidy the shed list", in: store)
        mac.sender.yield(.connected)
        await until { store.waitingMessages.first?.problem != nil }
        #expect(store.waitingHere.first?.problem == "That project is gone." && store.chat.messages.isEmpty && !store.chat.isWorking)
        store.chat.draft = "please"
        store.editWaiting(store.waitingMessages[0].id)
        #expect(store.chat.draft == "Tidy the shed list\n\nplease" && store.waitingMessages.isEmpty && cache.load().waitingMessages.isEmpty)
    }

    @Test func incognitoIsNeverStoredAndUnpairingForgets() async {
        let store = open()
        store.newChat(incognito: true)
        await write("Just between us", in: store)
        #expect(store.waitingMessages.isEmpty && store.chat.draft == "Just between us" && store.notice != nil)
        store.newChat()
        await write("Tidy the shed list", in: store)
        #expect(cache.load().waitingMessages.count == 1)
        store.unpair()
        #expect(store.waitingMessages.isEmpty && cache.load().waitingMessages.isEmpty)
    }
}
