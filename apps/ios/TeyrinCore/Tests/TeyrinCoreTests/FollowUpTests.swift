import Foundation
import Testing
@testable import TeyrinCore

/// Sending while an answer is still being written.
@MainActor struct FollowUpTests {
    private final class Vault: CredentialStore, @unchecked Sendable {
        var cloud = CloudAccountVault(licenceToken: "licence", planName: "Teyrin Plus")
        func load() -> Credentials? { nil }
        func save(_ credentials: Credentials) throws {}
        func clear() {}
        func loadCloudAccount() -> CloudAccountVault { cloud }
        func saveCloudAccount(_ account: CloudAccountVault) throws { cloud = account }
    }

    /// Holds each answer back until told to finish.
    private final class Model: DirectAiGateway, @unchecked Sendable {
        @MainActor var asked: [String] = []
        @MainActor var isHeld = true
        @MainActor var fails = false
        func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "" }
        func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { "" }
        func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
        func streamReply(
            providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?,
            billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void
        ) async throws -> String {
            await MainActor.run { asked.append(messages.last?.content ?? "") }
            while await isHeld { try await Task.sleep(for: .milliseconds(10)) }
            if await fails { throw PlainError("No signal") }
            return "Done."
        }
    }

    private let model = Model()
    private let store: AppStore

    init() {
        let defaults = UserDefaults(suiteName: "followup.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        store = AppStore(vault: Vault(), defaults: defaults, appVersion: "1.0.0", directAi: model)
        store.remembersByItself = false
    }

    private func until(_ isTrue: () -> Bool) async {
        for _ in 0..<400 where !isTrue() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    /// Asks a question and waits until the model has it.
    private func ask(_ text: String) async {
        store.chat.draft = text
        Task { await store.send() }
        await until { store.chat.isWorking && !model.asked.isEmpty }
    }

    private func add(_ text: String) async {
        store.chat.draft = text
        await store.send()
    }

    @Test func messagesSentDuringAnAnswerGoNextInOrder() async {
        await ask("Plan a walk")
        await add("Make it short")
        await add("And flat")
        #expect(store.chat.followUps.map(\.text) == ["Make it short", "And flat"] && store.chat.draft.isEmpty)
        #expect(model.asked == ["Plan a walk"])

        store.chat.draft = "Half a thought"
        model.isHeld = false
        await until { model.asked.count == 3 && !store.chat.isWorking }
        #expect(model.asked == ["Plan a walk", "Make it short", "And flat"])
        #expect(store.chat.messages.map(\.content) == ["Plan a walk", "Done.", "Make it short", "Done.", "And flat", "Done."])
        #expect(store.chat.draft == "Half a thought" && store.chat.followUps.isEmpty)
    }

    @Test func stopPutsThemBackInTheBox() async {
        await ask("Plan a walk")
        await add("Make it short")
        store.chat.draft = "And flat"
        await store.stop()
        try? await Task.sleep(for: .milliseconds(700))
        #expect(store.chat.draft == "Make it short\n\nAnd flat" && store.chat.followUps.isEmpty)
        #expect(model.asked == ["Plan a walk"])
    }

    @Test func aFailedAnswerDoesNotSendThem() async {
        model.fails = true
        await ask("Plan a walk")
        await add("Make it short")
        model.isHeld = false
        await until { store.chat.followUps.isEmpty }
        #expect(store.chat.draft == "Make it short" && model.asked == ["Plan a walk"])
    }

    @Test func oneCanBeTakenBackToEdit() async throws {
        await ask("Plan a walk")
        await add("Make it short")
        await add("And flat")
        store.editFollowUp(try #require(store.chat.followUps.first?.id))
        #expect(store.chat.draft == "Make it short" && store.chat.followUps.map(\.text) == ["And flat"])
        await store.stop()
    }

    @Test func leavingTheChatKeepsTheTextAndSendsNothing() async {
        await ask("Plan a walk")
        await add("Make it short")
        let id = store.chat.id ?? "new"
        store.newChat()
        model.isHeld = false
        try? await Task.sleep(for: .milliseconds(700))
        #expect(model.asked == ["Plan a walk"] && store.chat.followUps.isEmpty)
        #expect(store.drafts[id] == "Make it short")
    }
}
