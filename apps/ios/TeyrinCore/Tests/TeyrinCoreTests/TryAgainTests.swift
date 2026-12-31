import Foundation
import Testing
@testable import TeyrinCore

@MainActor
struct TryAgainTests {
    private final class Vault: CredentialStore, @unchecked Sendable {
        var cloud = CloudAccountVault(licenceToken: "licence", planName: "Teyrin Plus")
        func load() -> Credentials? { nil }
        func save(_ credentials: Credentials) throws {}
        func clear() {}
        func loadCloudAccount() -> CloudAccountVault { cloud }
        func saveCloudAccount(_ account: CloudAccountVault) throws { cloud = account }
    }

    private final class Model: DirectAiGateway, @unchecked Sendable {
        @Locked var fails = true
        @Locked var asked: [[String]] = []
        func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "" }
        func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { "" }
        func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
        func streamReply(
            providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?,
            billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void
        ) async throws -> String {
            asked.append(messages.map(\.content))
            if fails { throw PlainError("No signal") }
            return "Here you go."
        }
    }

    private let model = Model()
    private let vault = Vault()

    private func phone() -> AppStore {
        let defaults = UserDefaults(suiteName: "again.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        return AppStore(vault: vault, defaults: defaults, appVersion: "1.0.0", directAi: model)
    }

    @Test func aFailedAnswerSaysSoAndIsAskedAgainWithItsFile() async throws {
        let store = phone()
        store.chat.draft = "What does this say?"
        store.chat.attachments = [Attachment(fileName: "note.txt", mimeType: "text/plain", data: Data("Buy milk".utf8))]
        await store.send()
        let failed = try #require(store.chat.messages.last)
        #expect(failed.outcome == "failed" && failed.earlyEndNote == "The model didn't return a reply.")
        #expect(store.canTryAgain(failed))

        store.chat.draft = "Half a thought"
        model.fails = false
        await store.tryAgain(failed)
        #expect(store.chat.messages.map(\.role) == ["user", "assistant"], "The question is not there twice")
        #expect(store.chat.messages.last?.content == "Here you go." && store.chat.messages.last?.outcome == nil)
        #expect(model.asked.last?.count == 1 && model.asked.last?.first?.contains("Buy milk") == true)
        #expect(store.chat.draft == "Half a thought" && store.chat.attachments.isEmpty)
    }

    @Test func movingOnLeavesNoEmptyAnswerBehind() async {
        let store = phone()
        store.chat.draft = "First"
        await store.send()
        model.fails = false
        store.chat.draft = "Second"
        await store.send()
        #expect(store.chat.messages.map(\.content) == ["First", "Second", "Here you go."])
    }

    @Test func nothingIsLostWhenItCannotBeAskedAgain() async throws {
        let store = phone()
        store.chat.draft = "Hello"
        await store.send()
        let failed = try #require(store.chat.messages.last)
        store.chat.draft = "Half a thought"
        vault.cloud = CloudAccountVault()
        await store.tryAgain(failed)
        #expect(store.chat.messages.map(\.id).last == failed.id && store.chat.draft == "Half a thought")

        store.chat.messages[0].attachedNames = ["gone.pdf"]
        await store.tryAgain(failed)
        #expect(store.notice == "Add gone.pdf again and resend. This phone no longer has the file.")
    }

    @Test func anAnswerThatAlreadyDidSomethingIsNotRepeated() {
        let store = phone()
        func ended(_ name: String, _ label: String, _ status: String = "done") -> ChatMessage {
            var reply = ChatMessage(
                id: "r", role: "assistant", content: "Teyrin closed before this finished.",
                toolSteps: [ToolStep(id: "t", name: name, label: label, status: status, argsPreview: nil, durationMs: nil)]
            )
            reply.outcome = "interrupted"
            store.chat.messages = [ChatMessage(id: "q", role: "user", content: "Write an essay"), reply]
            return reply
        }
        #expect(!store.canTryAgain(ended("gmail.send", "Sent email")))
        #expect(store.canTryAgain(ended("gmail.send", "Sent email", "failed")))
        #expect(store.canTryAgain(ended("web.search", "Searched the web")))
        #expect(ended("web.search", "Searched the web").earlyEndNote == nil, "The computer's own words say it")
    }
}
