import Foundation
import Testing
@testable import TeyrinCore

/// The apps signed in to on the computer.
@MainActor struct ComputerConnectionsTests {
    private final class Vault: CredentialStore, @unchecked Sendable {
        @Locked var creds: Credentials? = Credentials(serverUrl: "https://mac.local:8443", accessToken: "tok", deviceId: "phone-1", hostName: "Office Mac", fingerprint: "fp")
        func load() -> Credentials? { creds }
        func save(_ credentials: Credentials) throws { creds = credentials }
        func clear() { creds = nil }
        func loadCloudAccount() -> CloudAccountVault { CloudAccountVault() }
        func saveCloudAccount(_ account: CloudAccountVault) throws {}
    }

    private final class Mac: Computer, @unchecked Sendable {
        @Locked var asked: [String] = []
        @Locked var saysNo = false
        let (events, sender) = AsyncStream<LiveUpdate>.makeStream()

        private func list(_ state: String, _ whenOff: String) throws -> ComputerConnections {
            try JSONDecoder().decode(ComputerConnections.self, from: Data(#"""
            {"connections":[{"id":"notion","name":"Notion","connected":true,"whenOff":"\#(whenOff)","cloudConnectorId":"c1","logoKey":"notion"},
            {"id":"files","name":"Files","connected":true,"whenOff":"never"},{"id":"github","name":"GitHub","connected":false}],
            "sharing":{"state":"\#(state)"}}
            """#.utf8))
        }
        func connections() async throws -> ComputerConnections { try list("off", "off") }
        func shareConnections(_ enabled: Bool, only id: String?) async throws -> ComputerConnections {
            asked.append("\(enabled) \(id ?? "all")")
            if saysNo { throw CompanionError.refused(status: 403, message: "Not allowed on the computer.") }
            return try list(enabled || id != nil ? "on" : "off", enabled ? "on" : "off")
        }
        func bootstrap() async throws -> Bootstrap { try JSONDecoder().decode(Bootstrap.self, from: Data(#"{"hostName":"Office Mac"}"#.utf8)) }
        func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> { events }
        func stop() {}
        func startChat(_ chat: ChatStart) async throws -> ChatStarted { throw PlainError("unused") }
        func upload(_ upload: AttachmentUpload, incognito: Bool) async throws -> AttachmentUploaded { throw PlainError("unused") }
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

    private let mac = Mac()

    private func open() async -> AppStore {
        let defaults = UserDefaults(suiteName: "connections.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let mac = mac
        let store = AppStore(vault: Vault(), defaults: defaults, appVersion: "1.1.0", connect: { _ in mac }, cloudCache: InMemoryCloudCacheStore())
        store.activate()
        mac.sender.yield(.connected)
        for _ in 0..<300 where !store.hasLoaded { try? await Task.sleep(for: .milliseconds(10)) }
        return store
    }

    @Test func theComputersAppsAreListedAndSharedOnlyWhenAsked() async {
        let store = await open()
        await store.refreshComputerConnections()
        #expect(store.computerConnections?.connected.map(\.name) == ["Notion", "Files"])
        #expect(store.computerConnections?.canShare == true && store.computerConnections?.isShared == false && mac.asked.isEmpty)
        #expect(store.connectionSharingNote?.contains("say yes once on Office Mac") == true)

        await store.shareComputerConnections(true)
        #expect(mac.asked == ["true all"] && store.computerConnections?.isShared == true)
        #expect(store.connectionSharingNote?.contains("Link this phone to your plan") == true)
        await store.shareComputerConnections(false, only: "notion")
        #expect(mac.asked.last == "false notion" && store.computerConnections?.connected.first?.whenOff == "off")
        store.unpair()
        #expect(store.computerConnections == nil && store.connectionSharingNote == nil)
    }

    @Test func aNoOnTheComputerChangesNothing() async {
        mac.saysNo = true
        let store = await open()
        await store.refreshComputerConnections()
        await store.shareComputerConnections(true)
        #expect(store.computerConnections?.isShared == false && !store.isSharingConnections)
        #expect(store.notice == "Not allowed on the computer.")
    }
}
