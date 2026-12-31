import Foundation
import Testing
@testable import TeyrinCore

/// Subscribing on the computer is all anyone should have to do.
@MainActor struct PlanLinkingTests {
    private final class Vault: CredentialStore, @unchecked Sendable {
        var creds: Credentials? = Credentials(serverUrl: "https://mac.local:8443", accessToken: "tok", deviceId: "phone-1", hostName: "Office Mac", fingerprint: "fp")
        var cloud = CloudAccountVault()
        func load() -> Credentials? { creds }
        func save(_ credentials: Credentials) throws { creds = credentials }
        func clear() { creds = nil }
        func loadCloudAccount() -> CloudAccountVault { cloud }
        func saveCloudAccount(_ account: CloudAccountVault) throws { cloud = account }
        func clearCloudAccount() { cloud = CloudAccountVault() }
    }

    private final class Mac: Computer, @unchecked Sendable {
        let recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        var covers = true
        var fails = false
        var asked: [Bool] = []
        let (events, sender) = AsyncStream<LiveUpdate>.makeStream()

        func bootstrap() async throws -> Bootstrap {
            try JSONDecoder().decode(Bootstrap.self, from: Data(#"{"hostName":"Office Mac","computerCloudStatus":{"hasPaidPlan":true,"planId":"professional","planName":"Plus","syncEnabled":true\#(covers ? #","phonesLinkThemselves":true"# : "")}}"#.utf8))
        }
        func requestCloudSyncHandoff(automatic: Bool) async throws -> CloudSyncHandoffResponse {
            asked.append(automatic)
            if fails { throw PlainError("The computer is busy.") }
            return try JSONDecoder().decode(CloudSyncHandoffResponse.self, from: Data(#"{"activationCode":"CODE-1234","planId":"professional","planName":"Plus","recoveryKey":"\#(recoveryKey)","syncEnabled":true,"syncProviderKeys":true}"#.utf8))
        }
        func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> {
            sender.yield(.connected)
            return events
        }
        func stop() {}
        func renewToken() async throws -> TokenRenewal { throw PlainError("unused") }
        func conversation(_ id: String) async throws -> ConversationDetail { throw PlainError("unused") }
        func rename(_ id: String, title: String) async throws {}
        func pin(_ id: String, _ pinned: Bool) async throws {}
        func delete(_ id: String) async throws {}
        func startChat(_ chat: ChatStart) async throws -> ChatStarted { throw PlainError("unused") }
        func cancelChat(runId: String) async throws {}
        func clearIncognito(_ id: String) async throws {}
        func upload(_ upload: AttachmentUpload, incognito: Bool) async throws -> AttachmentUploaded { throw PlainError("unused") }
        func selectProject(_ id: String) async throws -> ProjectsResponse { throw PlainError("unused") }
        func decide(_ approval: Approval, _ decision: ApprovalDecision) async throws {}
        func setBypassPermissions(_ enabled: Bool) async throws -> BypassPermissions { throw PlainError("unused") }
        func setAutomation(_ id: String, enabled: Bool) async throws -> AutomationsResponse { throw PlainError("unused") }
        func download(_ artifact: ArtifactRef, into folder: URL) async throws -> URL { throw PlainError("unused") }
    }

    private final class Billing: DirectAiGateway, @unchecked Sendable {
        @Locked var codes: [String] = []
        @Locked var plan = "professional"
        func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "teyrinf1.fake.sig" }
        func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String {
            codes.append(code)
            let claims = Data(#"{"subscriptionId":"s","deviceId":"d","plan":"\#(plan)","paidThrough":2000000000000,"expiresAt":2000000000000}"#.utf8)
            return "teyrin1.\(claims.base64EncodedString().replacingOccurrences(of: "=", with: "")).sig"
        }
        func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
        func issueDesktopActivationCode(billingUrl: String, licence: String) async throws -> IssuedActivationCode { IssuedActivationCode(code: "PLAN-9876", expiresAt: 1_798_761_600_000) }
        func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }
    }

    private final class Sync: CloudSyncNetworkAPI, @unchecked Sendable {
        func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult { SyncPullResult(nextCursor: 1, records: []) }
        func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: [SyncPlaintextRecord]) async throws -> SyncPushResult { SyncPushResult(accepted: records.count, cursor: 2, skippedIds: []) }
        func migrateCloudOwner(baseUrl: String, licenceToken: String, currentOwnerId: String, targetOwnerId: String) async throws -> CloudOwnerMigrationResult { CloudOwnerMigrationResult(ok: true) }
    }

    private let vault = Vault(), mac = Mac(), billing = Billing()
    private let defaults: UserDefaults

    init() {
        defaults = UserDefaults(suiteName: "teyrin.linking.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
    }

    private func open() async -> AppStore {
        let mac = mac
        let store = AppStore(vault: vault, defaults: defaults, appVersion: "1.1.0", connect: { _ in mac }, directAi: billing, cloudSyncApi: Sync(), cloudCache: InMemoryCloudCacheStore())
        store.activate()
        await until { store.computerCloudStatus != nil && !store.cloudSyncBusy }
        try? await Task.sleep(for: .milliseconds(120))
        await until { !store.cloudSyncBusy }
        return store
    }

    private func until(_ isTrue: () -> Bool) async {
        for _ in 0..<200 where !isTrue() { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func aPairedPhoneLinksItself() async {
        let store = await open()
        #expect(mac.asked == [true])
        #expect(store.cloudPlanName == "Plus" && store.cloudSyncEnabled && store.cloudSyncProviderKeys)
        #expect(vault.cloud.recoveryKey == mac.recoveryKey)
        #expect(!store.canLinkToComputerPlan)
        #expect(store.notice == nil && store.shownRecoveryKey == nil)
    }

    @Test func nothingHappensUntilTheOwnerHasAgreedOnTheComputer() async {
        mac.covers = false
        let store = await open()
        #expect(mac.asked.isEmpty && store.cloudPlanName == nil && store.canLinkToComputerPlan)
        await store.importCloudFromPairedComputer()
        #expect(mac.asked == [false] && store.cloudPlanName == "Plus")
    }

    @Test func subscribingLaterReachesAPhoneThatIsAlreadyOpen() async throws {
        mac.covers = false
        let store = await open()
        let event = #"{"type":"cloud_status.changed","seq":5,"payload":{"hasPaidPlan":true,"planId":"professional","planName":"Plus","syncEnabled":true,"phonesLinkThemselves":true}}"#
        mac.sender.yield(.event(try JSONDecoder().decode(LiveEvent.self, from: Data(event.utf8))))
        await until { store.cloudPlanName != nil && !store.cloudSyncBusy }
        #expect(mac.asked == [true] && store.cloudSyncEnabled)
    }

    @Test func aFailureIsQuietAndTriedOnlyOnce() async {
        mac.fails = true
        let store = await open()
        await store.refresh()
        try? await Task.sleep(for: .milliseconds(80))
        #expect(mac.asked == [true] && store.notice == nil && store.canLinkToComputerPlan)
    }

    @Test func clearingTheCloudIsNotUndoneByTheNextStart() async {
        let store = await open()
        store.signOutCloudAccount()
        store.suspend()
        let again = await open()
        #expect(mac.asked == [true] && again.cloudPlanName == nil && !again.cloudSyncEnabled)
        await again.importCloudFromPairedComputer()
        #expect(again.cloudPlanName == "Plus")
    }

    @Test func oneCodeBringsThePlanAndTheChats() async throws {
        mac.covers = false
        let store = await open()
        await store.activateCloudPlan("plan-1234-\n\(mac.recoveryKey.lowercased()) ")
        #expect(billing.codes == ["PLAN-1234"])
        #expect(vault.cloud.recoveryKey == mac.recoveryKey)
        #expect(store.cloudSyncEnabled && store.cloudSyncProviderKeys)

        await store.issueDesktopActivationCode()
        let issued = try PlanCode(reading: #require(store.issuedDesktopActivationCode))
        #expect(issued == PlanCode(activationCode: "PLAN-9876", recoveryKey: mac.recoveryKey))
    }

    @Test func aColleaguesCodeNeverCarriesTheOwnersChats() async {
        mac.covers = false
        billing.plan = "business"
        let store = await open()
        await store.activateCloudPlan("TEAM-1234")
        #expect(store.cloudSyncEnabled && vault.cloud.recoveryKey != mac.recoveryKey)
        await store.issueDesktopActivationCode()
        #expect(store.issuedDesktopActivationCode == "PLAN-9876")
    }

    @Test func aLaterNoIsKept() async {
        mac.covers = false
        let store = await open()
        await store.activateCloudPlan("PLAN-1234-\(mac.recoveryKey)")
        await store.setCloudSyncProviderKeys(false)
        await store.activateCloudPlan("PLAN-5678")
        #expect(!store.cloudSyncProviderKeys)
    }

    @Test func codesReadEitherHalfAndNoticeAMissingPart() throws {
        let key = mac.recoveryKey
        #expect(try PlanCode(reading: key) == PlanCode(activationCode: nil, recoveryKey: key))
        #expect(try PlanCode(reading: " code-12 ") == PlanCode(activationCode: "CODE-12", recoveryKey: nil))
        #expect(throws: PlainError.self) { try PlanCode(reading: String(key.dropLast(3))) }
        #expect(throws: PlainError.self) { try PlanCode(reading: "  ") }
    }
}
