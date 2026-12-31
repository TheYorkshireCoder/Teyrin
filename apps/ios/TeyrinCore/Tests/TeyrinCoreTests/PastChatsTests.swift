import Foundation
import Testing
@testable import TeyrinCore

/// Finding what was said in other chats, with made-up chats.
@MainActor struct PastChatsTests {
    private func chat(_ id: String, _ title: String, _ lines: [String], at time: String = "2026-12-29T10:00:00Z") -> PastChats.Chat {
        PastChats.Chat(id: id, title: title, updatedAt: time, messages: lines.enumerated().map { index, line in
            ChatMessage(id: "\(id)\(index)", role: index.isMultiple(of: 2) ? "user" : "assistant", content: line, createdAt: time)
        })
    }

    @Test func findsTheBestMatchesAndSaysWhereTheyCameFrom() throws {
        let chats = [
            chat("a", "Garden", ["What should I plant in May?", "Beans and courgettes."]),
            chat("b", "Holiday cottage", ["We picked the cottage in Alnwick for August", "Lovely choice."]),
            chat("c", "Cottage pie", ["How long does cottage pie take?", "About an hour."]),
        ]
        let hits = PastChats.search(chats, for: "Alnwick cottage", now: try #require(Date(iso8601: "2026-12-29T12:00:00Z")))
        #expect(hits.map(\.chatId) == ["b", "c"])
        #expect(hits.first?.date == "today")
        let answer = PastChats.answer(hits, for: "Alnwick cottage")
        #expect(answer.contains("[Holiday cottage · today]: We picked the cottage in Alnwick for August"))
        #expect(PastChats.search(chats, for: "what did you").isEmpty, "Small words alone match nothing")
        #expect(PastChats.search(chats, for: "submarine").isEmpty)
    }

    @Test func worksInAnyLanguageAndAcrossAccents() {
        let chats = [
            chat("fr", "Dîner", ["On réserve au café près de l'église", "Bien sûr."]),
            chat("el", "Ταξίδι", ["Θέλω να πάω στην Κρήτη", "Ωραία."]),
            chat("ar", "رحلة", ["أريد السفر إلى القاهرة", "حسنا"]),
        ]
        #expect(PastChats.search(chats, for: "cafe eglise").map(\.chatId) == ["fr"])
        #expect(PastChats.search(chats, for: "Κρητη").map(\.chatId) == ["el"])
        #expect(PastChats.search(chats, for: "القاهرة").map(\.chatId) == ["ar"])
    }

    @Test func aLongMessageIsCutAroundTheMatch() throws {
        let long = String(repeating: "word ", count: 60) + "the boiler code is E119 " + String(repeating: "more ", count: 60)
        let snippet = try #require(PastChats.search([chat("a", "Boiler", [long])], for: "E119").first?.snippet)
        #expect(snippet.contains("E119") && snippet.hasPrefix("…") && snippet.hasSuffix("…") && snippet.count < 170)
    }

    // MARK: In a real chat

    private final class Vault: CredentialStore, @unchecked Sendable {
        var cloud = CloudAccountVault(licenceToken: "licence", planName: "Teyrin Plus")
        func load() -> Credentials? { nil }
        func save(_ credentials: Credentials) throws {}
        func clear() {}
        func loadCloudAccount() -> CloudAccountVault { cloud }
        func saveCloudAccount(_ account: CloudAccountVault) throws { cloud = account }
    }

    /// Looks through past chats when asked "Where", then answers.
    private final class Model: DirectAiGateway, @unchecked Sendable {
        @MainActor var found: [String] = []
        @MainActor var tools: [String] = []
        func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "" }
        func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { "" }
        func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
        func streamReply(
            providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?,
            billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void
        ) async throws -> String { "Fine." }

        func streamChatStep(
            providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition],
            billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void
        ) async throws -> DirectModelStepResult {
            await MainActor.run {
                self.tools = tools.map(\.name)
                guard let last = messages.last else { return DirectModelStepResult(text: "Fine.", toolCalls: []) }
                if last.role == "user", last.content.hasPrefix("Where") {
                    return DirectModelStepResult(text: "", toolCalls: [
                        DirectToolCall(id: "past", name: "search_past_chats", argumentsJson: #"{"query":"cottage"}"#),
                    ])
                }
                if last.role != "user" { found.append(last.content) }
                return DirectModelStepResult(text: "Fine.", toolCalls: [])
            }
        }
    }

    private let model = Model()

    private func phone() -> AppStore {
        let defaults = UserDefaults(suiteName: "past.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let store = AppStore(vault: Vault(), defaults: defaults, appVersion: "1.0.0", directAi: model)
        store.remembersByItself = false
        return store
    }

    private func say(_ text: String, in store: AppStore) async {
        store.chat.draft = text
        await store.send()
    }

    @Test func aNewChatCanUseAnOldOneButNeverAnIncognitoOne() async {
        let store = phone()
        store.newChat(incognito: true)
        await say("The secret cottage is in Whitby", in: store)
        #expect(!model.tools.contains("search_past_chats"))
        store.newChat()
        await say("We booked the cottage in Alnwick", in: store)
        store.newChat()
        await say("Where are we staying?", in: store)
        #expect(model.found.count == 1 && model.found.first?.contains("Alnwick") == true)
        #expect(model.found.first?.contains("Whitby") == false)
        #expect(store.chat.messages.last?.toolSteps.map(\.label) == ["Searched past chats"])
        #expect(!store.securityState(for: store.chat.id).hasPrivateConnectorData)
    }

    @Test func detailsFromAConnectedAccountStayGuardedInTheNewChat() async throws {
        let store = phone()
        await say("Summarise the cottage email", in: store)
        store.markConversationUntrustedContent(try #require(store.chat.id), privateConnectorData: true, persist: false)
        store.newChat()
        await say("Where are we staying?", in: store)
        #expect(store.securityState(for: store.chat.id).hasPrivateConnectorData)
    }
}
