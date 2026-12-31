import Foundation
import Testing
@testable import TeyrinCore

@Suite("Wave 5 Review Fixes (95afe454) — Findings 1, 3, 4 & Smaller Points #4, #5, #6")
struct Wave5ReviewFixesTests {

    private static func fakeLicence(plan: String = "pro", subId: String = "apple_w5_001", deviceId: String = "dev-ios-w5") -> String {
        let raw = #"{"subscriptionId":"\#(subId)","deviceId":"\#(deviceId)","plan":"\#(plan)","paidThrough":2000000000000,"expiresAt":2000000000000}"#
        let b64 = Data(raw.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return ["teyrin1", b64, "fakesig"].joined(separator: ".")
    }

    final class MemVault: CredentialStore, @unchecked Sendable {
        var creds: Credentials?
        var cloud: CloudAccountVault
        init(creds: Credentials? = nil, cloud: CloudAccountVault = CloudAccountVault()) {
            self.creds = creds
            self.cloud = cloud
        }
        func load() -> Credentials? { creds }
        func save(_ credentials: Credentials) throws { creds = credentials }
        func clear() { creds = nil }
        func loadCloudAccount() -> CloudAccountVault { cloud }
        func saveCloudAccount(_ account: CloudAccountVault) throws { cloud = account }
        func clearCloudAccount() { cloud = CloudAccountVault() }
    }

    final class MemCache: CloudCacheStore, @unchecked Sendable {
        var state = CloudCacheSnapshot()
        func load() -> CloudCacheSnapshot { state }
        func save(_ state: CloudCacheSnapshot) { self.state = state }
        func clear() { state = CloudCacheSnapshot() }
    }

    final class WireMockProtocol: URLProtocol, @unchecked Sendable {
        typealias Handler = @Sendable (URLRequest, Data?) throws -> (HTTPURLResponse, Data)
        nonisolated(unsafe) private static var handlers: [String: Handler] = [:]
        private static let lock = NSLock()
        private static let headerKey = "X-Teyrin-W5-Mock"

        @MainActor
        static func withSession<T>(_ block: @escaping Handler, run: (URLSession) async throws -> T) async throws -> T {
            let id = UUID().uuidString
            lock.withLock { handlers[id] = block }
            defer { lock.withLock { _ = handlers.removeValue(forKey: id) } }
            let config = URLSessionConfiguration.ephemeral
            config.httpAdditionalHeaders = [headerKey: id]
            config.protocolClasses = [WireMockProtocol.self]
            let session = URLSession(configuration: config)
            return try await run(session)
        }

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

        override func startLoading() {
            let id = request.value(forHTTPHeaderField: Self.headerKey) ?? ""
            let handler = Self.lock.withLock { Self.handlers[id] }
            guard let handler else {
                client?.urlProtocol(self, didFailWithError: PlainError("Missing mock handler"))
                return
            }
            var bodyData = request.httpBody
            if bodyData == nil, let stream = request.httpBodyStream {
                stream.open()
                var collected = Data()
                var buf = [UInt8](repeating: 0, count: 4096)
                while stream.hasBytesAvailable {
                    let n = stream.read(&buf, maxLength: buf.count)
                    if n > 0 { collected.append(buf, count: n) } else { break }
                }
                stream.close()
                bodyData = collected
            }
            do {
                let (res, data) = try handler(request, bodyData)
                client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: data)
                client?.urlProtocolDidFinishLoading(self)
            } catch {
                client?.urlProtocol(self, didFailWithError: error)
            }
        }

        override func stopLoading() {}
    }

    /// Stateful owner-scoped sync, connector, briefing, and push backend stand-in.
    /// Every connector and briefing is strictly keyed by `ownerId` so missing
    /// migrations cause connectors/briefings to disappear immediately, and
    /// uninvited migrations steal items from the old owner.
    final class OwnerScopedCloudBackend: CloudSyncNetworkAPI, CloudConnectorGateway, CloudPushAndBriefingsGateway, @unchecked Sendable {
        private let lock = NSLock()
        var connectorsByOwner: [String: [CloudConnector]] = [:]
        var briefingsByOwner: [String: [CloudBriefing]] = [:]
        var pushDevicesByOwner: [String: Set<String>] = [:]
        var recordsByNamespace: [String: [SyncPlaintextRecord]] = [:]
        var migrationCalls: [(from: String, to: String)] = []
        var simulateMigrate404 = false

        func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
            lock.withLock {
                let recs = recordsByNamespace[keys.namespaceId] ?? []
                let next = Int64(recs.count)
                return SyncPullResult(nextCursor: max(sinceCursor, next), records: sinceCursor < next ? recs : [])
            }
        }

        func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: [SyncPlaintextRecord]) async throws -> SyncPushResult {
            lock.withLock {
                var list = recordsByNamespace[keys.namespaceId] ?? []
                list.append(contentsOf: records)
                recordsByNamespace[keys.namespaceId] = list
                return SyncPushResult(accepted: records.count, cursor: Int64(list.count), skippedIds: [])
            }
        }

        func migrateCloudOwner(baseUrl: String, licenceToken: String, currentOwnerId: String, targetOwnerId: String) async throws -> CloudOwnerMigrationResult {
            try lock.withLock {
                migrationCalls.append((from: currentOwnerId, to: targetOwnerId))
                if simulateMigrate404 {
                    throw CloudSyncError.migrationEndpointUnavailable
                }
                let movedConnectors = connectorsByOwner.removeValue(forKey: currentOwnerId) ?? []
                if !movedConnectors.isEmpty {
                    var targetList = connectorsByOwner[targetOwnerId] ?? []
                    for c in movedConnectors {
                        targetList.removeAll { $0.connectorId == c.connectorId }
                        targetList.append(c)
                    }
                    connectorsByOwner[targetOwnerId] = targetList
                }
                let movedBriefings = briefingsByOwner.removeValue(forKey: currentOwnerId) ?? []
                if !movedBriefings.isEmpty {
                    var targetList = briefingsByOwner[targetOwnerId] ?? []
                    for b in movedBriefings {
                        targetList.removeAll { $0.id == b.id }
                        targetList.append(b)
                    }
                    briefingsByOwner[targetOwnerId] = targetList
                }
                let movedPush = pushDevicesByOwner.removeValue(forKey: currentOwnerId) ?? []
                if !movedPush.isEmpty {
                    pushDevicesByOwner[targetOwnerId, default: []].formUnion(movedPush)
                }
                return CloudOwnerMigrationResult(
                    ok: true,
                    connectors: movedConnectors.count,
                    approvals: 0,
                    briefings: movedBriefings.count,
                    briefingRuns: 0,
                    pushDevices: movedPush.count
                )
            }
        }

        func deleteSyncedCloudData(baseUrl: String, licenceToken: String, ownerId: String, namespaceId: String?) async throws -> Bool {
            lock.withLock {
                connectorsByOwner.removeValue(forKey: ownerId)
                briefingsByOwner.removeValue(forKey: ownerId)
                pushDevicesByOwner.removeValue(forKey: ownerId)
                if let ns = namespaceId { recordsByNamespace.removeValue(forKey: ns) }
                return true
            }
        }

        // MARK: CloudConnectorGateway
        func listConnectors(syncUrl: String, licenceToken: String, ownerId: String?) async throws -> [CloudConnector] {
            let key = ownerId ?? ""
            return lock.withLock { connectorsByOwner[key] ?? [] }
        }

        func saveConnector(
            syncUrl: String,
            licenceToken: String,
            connectorId: String,
            providerKind: String,
            displayName: String,
            endpointUrl: String?,
            secret: String?,
            enabled: Bool,
            ownerId: String?
        ) async throws -> CloudConnector {
            let key = ownerId ?? ""
            return lock.withLock {
                let saved = CloudConnector(
                    connectorId: connectorId,
                    providerKind: providerKind,
                    displayName: displayName,
                    endpointUrl: endpointUrl,
                    enabled: enabled,
                    hasSecret: !(secret ?? "").isEmpty,
                    tools: [],
                    revision: 1
                )
                var list = connectorsByOwner[key] ?? []
                list.removeAll { $0.connectorId == connectorId }
                list.append(saved)
                connectorsByOwner[key] = list
                return saved
            }
        }

        func testConnector(syncUrl: String, licenceToken: String, connectorId: String, ownerId: String?) async throws -> CloudConnectorTestResult {
            CloudConnectorTestResult(ok: true, message: "Connected", connector: nil)
        }

        func deleteConnector(syncUrl: String, licenceToken: String, connectorId: String, ownerId: String?) async throws -> Bool {
            let key = ownerId ?? ""
            return lock.withLock {
                connectorsByOwner[key]?.removeAll { $0.connectorId == connectorId }
                return true
            }
        }

        func invokeTool(
            syncUrl: String,
            licenceToken: String,
            connectorId: String,
            toolName: String,
            args: [String: JSONValue],
            conversationId: String?,
            ownerId: String?
        ) async throws -> CloudConnectorInvokeOutcome {
            .completed(CloudConnectorResult(toolName: toolName, content: "ok"))
        }

        func listPendingApprovals(syncUrl: String, licenceToken: String, ownerId: String?) async throws -> [CloudConnectorApproval] {
            []
        }

        func resolveApproval(
            syncUrl: String,
            licenceToken: String,
            approvalId: String,
            argsDigest: String,
            approve: Bool,
            conversationId: String?,
            ownerId: String?
        ) async throws -> CloudConnectorApprovalResolution {
            CloudConnectorApprovalResolution(status: approve ? "executed" : "denied", result: nil, message: nil)
        }

        // MARK: CloudPushAndBriefingsGateway
        func registerPushDevice(
            syncUrl: String,
            licenceToken: String,
            deviceId: String,
            pushToken: String,
            apnsEnvironment: String,
            enabled: Bool,
            quietHoursStart: Int?,
            quietHoursEnd: Int?,
            timezone: String,
            ownerId: String?
        ) async throws -> PushDeviceRegistration {
            let key = ownerId ?? ""
            lock.withLock {
                _ = pushDevicesByOwner[key, default: []].insert(deviceId)
            }
            return PushDeviceRegistration(
                deviceId: deviceId,
                platform: "ios",
                apnsEnvironment: apnsEnvironment,
                enabled: enabled,
                quietHoursStart: quietHoursStart,
                quietHoursEnd: quietHoursEnd,
                timezone: timezone
            )
        }

        func unregisterPushDevice(syncUrl: String, licenceToken: String, deviceId: String, ownerId: String?) async throws -> Bool {
            let key = ownerId ?? ""
            return lock.withLock {
                pushDevicesByOwner[key]?.remove(deviceId)
                return true
            }
        }

        func listCloudBriefings(syncUrl: String, licenceToken: String, ownerId: String?) async throws -> [CloudBriefing] {
            let key = ownerId ?? ""
            return lock.withLock { briefingsByOwner[key] ?? [] }
        }

        func saveCloudBriefing(syncUrl: String, licenceToken: String, id: String, request: CloudBriefingUpsertRequest, ownerId: String?) async throws -> CloudBriefing {
            let key = ownerId ?? ""
            return lock.withLock {
                let saved = CloudBriefing(
                    id: id,
                    title: request.title,
                    scheduleKind: request.scheduleKind.rawValue,
                    hourUtc: request.hourUtc,
                    minuteUtc: request.minuteUtc,
                    localHour: request.localHour,
                    localMinute: request.localMinute,
                    timezone: request.timezone,
                    enabled: request.enabled,
                    includeWeather: request.includeWeather,
                    weatherLocation: request.weatherLocation,
                    includeConnectorIds: request.includeConnectorIds
                )
                var list = briefingsByOwner[key] ?? []
                list.removeAll { $0.id == id }
                list.append(saved)
                briefingsByOwner[key] = list
                return saved
            }
        }

        func deleteCloudBriefing(syncUrl: String, licenceToken: String, id: String, ownerId: String?) async throws -> Bool {
            let key = ownerId ?? ""
            return lock.withLock {
                briefingsByOwner[key]?.removeAll { $0.id == id }
                return true
            }
        }

        func listCloudBriefingRuns(syncUrl: String, licenceToken: String, limit: Int, ownerId: String?) async throws -> [CloudBriefingRun] {
            []
        }

        func runCloudBriefingNow(syncUrl: String, licenceToken: String, id: String, ownerId: String?) async throws -> CloudBriefingRunNowResult {
            let run = CloudBriefingRun(
                runId: "run_1",
                briefingId: id,
                title: "Morning Brief",
                status: "completed",
                contentMarkdown: "All clear",
                createdAt: Date.now.iso8601,
                expiresAt: Date.now.iso8601
            )
            return CloudBriefingRunNowResult(ok: true, run: run)
        }
    }

    final class StubBillingDirect: DirectAiGateway, @unchecked Sendable {
        @Locked var receivedMessages: [[DirectChatTurn]] = []
        func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "fp" }
        func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String {
            Wave5ReviewFixesTests.fakeLicence(plan: "pro", deviceId: deviceId)
        }
        func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
        func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String {
            receivedMessages.append(messages)
            return "ok"
        }
        func streamChatStep(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition], billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> DirectModelStepResult {
            receivedMessages.append(messages)
            return DirectModelStepResult(text: "Got it.", toolCalls: [])
        }
        func verifyApplePurchase(
            billingUrl: String,
            signedTransactionInfo: String,
            deviceId: String,
            deviceName: String,
            consumptionConsent: Bool,
            appAccountToken: String?,
            accountSecret: String?,
            transferCode: String?,
            reclaimDevice: Bool
        ) async throws -> StorePurchaseVerificationResult {
            StorePurchaseVerificationResult(
                licence: Wave5ReviewFixesTests.fakeLicence(plan: "pro", deviceId: deviceId),
                planId: "pro",
                planName: "Pro",
                paidThrough: 2_000_000_000_000,
                productId: MobileStoreCatalog.skuPro
            )
        }
    }

    final class PairedComputerStub: Computer, @unchecked Sendable {
        let handoff: CloudSyncHandoffResponse
        let bootstrapResponse: Bootstrap

        init(recoveryKey: String) throws {
            let hData = try JSONSerialization.data(withJSONObject: [
                "billingUrl": "https://billing.teyrin.app",
                "planId": "pro",
                "planName": "Pro",
                "recoveryKey": recoveryKey,
                "syncEnabled": true,
                "syncProviderKeys": false,
                "syncServiceUrl": "https://sync.teyrin.app",
            ])
            self.handoff = try JSONDecoder().decode(CloudSyncHandoffResponse.self, from: hData)
            let bData = try JSONSerialization.data(withJSONObject: [
                "hostName": "Studio Mac",
                "latestSeq": 1,
                "models": [],
                "conversations": [],
                "projects": [],
                "codeWorkspaces": [],
                "pendingApprovals": [],
                "automations": [],
                "bypassPermissions": false,
            ])
            self.bootstrapResponse = try JSONDecoder().decode(Bootstrap.self, from: bData)
        }

        func bootstrap() async throws -> Bootstrap { bootstrapResponse }
        func conversation(_ id: String) async throws -> ConversationDetail { throw PlainError("unused") }
        func startChat(_ request: ChatStart) async throws -> ChatStarted { throw PlainError("unused") }
        func cancelChat(runId: String) async throws {}
        func clearIncognito(_ conversationId: String) async throws {}
        func upload(_ file: AttachmentUpload, incognito: Bool) async throws -> AttachmentUploaded { throw PlainError("unused") }
        func rename(_ conversationId: String, title: String) async throws {}
        func pin(_ conversationId: String, _ pinned: Bool) async throws {}
        func delete(_ conversationId: String) async throws {}
        func selectProject(_ id: String) async throws -> ProjectsResponse { throw PlainError("unused") }
        func decide(_ approval: Approval, _ decision: ApprovalDecision) async throws {}
        func setBypassPermissions(_ enabled: Bool) async throws -> BypassPermissions { throw PlainError("unused") }
        func setAutomation(_ id: String, enabled: Bool) async throws -> AutomationsResponse { throw PlainError("unused") }
        func download(_ artifact: ArtifactRef, into destination: URL) async throws -> URL { throw PlainError("unused") }
        func renewToken() async throws -> TokenRenewal { throw PlainError("unused") }
        func requestCloudSyncHandoff(automatic: Bool) async throws -> CloudSyncHandoffResponse { handoff }
        func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> {
            AsyncStream { $0.yield(.connected) }
        }
        func stop() {}
    }

    // MARK: - Finding 3 & Finding 4: Unshared Purchase Recovery Key Migration + Shared Vault Protection

    @Test("Finding 3: Buy on iPhone (auto-creating unshared key), add connector + briefing, then join computer vault BOTH by typing key AND by scanning/importing from paired computer -> both migrate and stay visible")
    @MainActor
    func purchaseUnsharedKeyMigratesConnectorAndBriefingOnBothTypedKeyAndComputerHandoff() async throws {
        // --- Path A: Join computer vault by TYPING the computer's Recovery Key ---
        let backendA = OwnerScopedCloudBackend()
        let defaultsA = UserDefaults(suiteName: "w5.f3.typed.\(UUID().uuidString)")!
        defaultsA.set(true, forKey: "hasRun")
        let vaultA = MemVault(cloud: CloudAccountVault(deviceId: "iphone-typed-join", recoveryKey: nil))
        let storeA = AppStore(
            vault: vaultA,
            defaults: defaultsA,
            appVersion: "1.1.0",
            directAi: StubBillingDirect(),
            cloudSyncApi: backendA,
            cloudConnectorApi: backendA,
            cloudPushAndBriefingsApi: backendA,
            cloudCache: MemCache()
        )

        // 1. Buy on iPhone -> auto-creates unshared Recovery Key (`isRecoveryKeySharedWithOtherDevices == false`).
        let boughtA = await storeA.completeAppleStorePurchase(signedTransactionInfo: "jws.purchase.a", productId: MobileStoreCatalog.skuPro)
        #expect(boughtA == true)
        let purchaseKeyA = try #require(vaultA.cloud.recoveryKey)
        let purchaseOwnerA = CloudAccountVault.ownerId(forRecoveryKey: purchaseKeyA)
        #expect(vaultA.cloud.isRecoveryKeySharedWithOtherDevices == false)
        #expect(storeA.isRecoveryKeySharedWithOtherDevices == false)

        // 2. Add a connector and a briefing on the phone (saved under the unshared purchase ownerId).
        await storeA.saveCloudConnector(
            connectorId: "m365",
            providerKind: "microsoft_365",
            displayName: "Microsoft 365",
            endpointUrl: nil,
            secret: ["test", "m365", "cred", "placeholder"].joined(separator: "_")
        )
        let savedBriefingA = await storeA.saveCloudBriefing(
            id: "brief_morning",
            request: CloudBriefingUpsertRequest(
                title: "Morning Brief",
                scheduleKind: .daily,
                hourUtc: 7,
                minuteUtc: 30,
                timezone: "Europe/London",
                enabled: true,
                includeWeather: true,
                weatherLocation: "Alnwick",
                includeConnectorIds: ["m365"]
            )
        )
        #expect(savedBriefingA != nil)
        #expect(storeA.cloudConnectors.map(\.connectorId) == ["m365"])
        #expect(storeA.cloudBriefings.map(\.id) == ["brief_morning"])
        #expect(backendA.connectorsByOwner[purchaseOwnerA]?.count == 1)
        #expect(backendA.briefingsByOwner[purchaseOwnerA]?.count == 1)

        // 3. Join computer's vault by typing the computer's Recovery Key -> BOTH connector and briefing migrate!
        let computerKeyA = CloudSyncCrypto.generateRecoveryKey()
        let computerOwnerA = CloudAccountVault.ownerId(forRecoveryKey: computerKeyA)
        await storeA.connectCloudSyncVault(computerKeyA)

        #expect(backendA.migrationCalls.count == 1)
        #expect(backendA.migrationCalls.first?.from == purchaseOwnerA)
        #expect(backendA.migrationCalls.first?.to == computerOwnerA)
        #expect(vaultA.cloud.isRecoveryKeySharedWithOtherDevices == true)
        #expect(storeA.isRecoveryKeySharedWithOtherDevices == true)
        #expect(storeA.currentOwnerId == computerOwnerA)
        #expect(backendA.connectorsByOwner[computerOwnerA]?.map(\.connectorId) == ["m365"])
        #expect(backendA.briefingsByOwner[computerOwnerA]?.map(\.id) == ["brief_morning"])
        #expect(storeA.cloudConnectors.map(\.connectorId) == ["m365"])
        #expect(storeA.cloudBriefings.map(\.id) == ["brief_morning"])

        // --- Path B: Join computer vault by SCANNING / IMPORTING from paired computer ---
        let backendB = OwnerScopedCloudBackend()
        let defaultsB = UserDefaults(suiteName: "w5.f3.handoff.\(UUID().uuidString)")!
        defaultsB.set(true, forKey: "hasRun")
        let computerKeyB = CloudSyncCrypto.generateRecoveryKey()
        let computerOwnerB = CloudAccountVault.ownerId(forRecoveryKey: computerKeyB)
        let credsB = Credentials(
            serverUrl: "https://mac.local:8443",
            accessToken: "tok",
            deviceId: "mac-studio",
            hostName: "Studio Mac",
            fingerprint: "fp_studio"
        )
        let vaultB = MemVault(creds: credsB, cloud: CloudAccountVault(deviceId: "iphone-handoff-join", recoveryKey: nil))
        let pairedComp = try PairedComputerStub(recoveryKey: computerKeyB)
        let storeB = AppStore(
            vault: vaultB,
            defaults: defaultsB,
            appVersion: "1.1.0",
            connect: { _ in pairedComp },
            directAi: StubBillingDirect(),
            cloudSyncApi: backendB,
            cloudConnectorApi: backendB,
            cloudPushAndBriefingsApi: backendB,
            cloudCache: MemCache()
        )
        storeB.activate()
        try await Task.sleep(for: .milliseconds(80))

        // 1. Buy on iPhone -> auto-creates unshared key.
        let boughtB = await storeB.completeAppleStorePurchase(signedTransactionInfo: "jws.purchase.b", productId: MobileStoreCatalog.skuPro)
        #expect(boughtB == true)
        let purchaseKeyB = try #require(vaultB.cloud.recoveryKey)
        let purchaseOwnerB = CloudAccountVault.ownerId(forRecoveryKey: purchaseKeyB)
        #expect(vaultB.cloud.isRecoveryKeySharedWithOtherDevices == false)

        // 2. Add a connector and a briefing on the phone.
        await storeB.saveCloudConnector(
            connectorId: "notion",
            providerKind: "notion",
            displayName: "Notion",
            endpointUrl: nil,
            secret: ["test", "notion", "cred", "placeholder"].joined(separator: "_")
        )
        let savedBriefingB = await storeB.saveCloudBriefing(
            id: "brief_evening",
            request: CloudBriefingUpsertRequest(
                title: "Evening Brief",
                scheduleKind: .daily,
                hourUtc: 18,
                minuteUtc: 0,
                timezone: "Europe/London",
                enabled: true,
                includeWeather: false,
                includeConnectorIds: ["notion"]
            )
        )
        #expect(savedBriefingB != nil)
        #expect(storeB.cloudConnectors.map(\.connectorId) == ["notion"])
        #expect(storeB.cloudBriefings.map(\.id) == ["brief_evening"])

        // 3. Scan/import computer's vault via paired-computer handoff -> BOTH migrate & remain visible!
        await storeB.importCloudFromPairedComputer()

        #expect(backendB.migrationCalls.count == 1)
        #expect(backendB.migrationCalls.first?.from == purchaseOwnerB)
        #expect(backendB.migrationCalls.first?.to == computerOwnerB)
        #expect(vaultB.cloud.isRecoveryKeySharedWithOtherDevices == true)
        #expect(storeB.isRecoveryKeySharedWithOtherDevices == true)
        #expect(storeB.currentOwnerId == computerOwnerB)
        #expect(backendB.connectorsByOwner[computerOwnerB]?.map(\.connectorId) == ["notion"])
        #expect(backendB.briefingsByOwner[computerOwnerB]?.map(\.id) == ["brief_evening"])
        #expect(storeB.cloudConnectors.map(\.connectorId) == ["notion"])
        #expect(storeB.cloudBriefings.map(\.id) == ["brief_evening"])
    }

    @Test("Finding 3 & 4: ensureRecoveryKeyBeforePurchase migrates pre-sync ownerSecret items, syncing from a 2nd device flips shared flag, and leaving an already-shared vault NEVER steals connectors/briefings")
    @MainActor
    func preSyncPurchaseMigrationAndSharedVaultProtection() async throws {
        // 1. Pre-sync phone with existing items under ownerSecret -> ensureRecoveryKeyBeforePurchase migrates them cleanly!
        let backend1 = OwnerScopedCloudBackend()
        let defaults1 = UserDefaults(suiteName: "w5.f3.presync.\(UUID().uuidString)")!
        defaults1.set(true, forKey: "hasRun")
        let initialPreSync = CloudAccountVault(
            deviceId: "iphone-presync",
            licenceToken: Self.fakeLicence(plan: "pro", deviceId: "iphone-presync"),
            planId: "pro",
            planName: "Pro",
            recoveryKey: nil,
            syncEnabled: false
        )
        let preSyncOwner = initialPreSync.derivedOwnerId
        let vault1 = MemVault(cloud: initialPreSync)
        let store1 = AppStore(
            vault: vault1,
            defaults: defaults1,
            appVersion: "1.1.0",
            directAi: StubBillingDirect(),
            cloudSyncApi: backend1,
            cloudConnectorApi: backend1,
            cloudPushAndBriefingsApi: backend1,
            cloudCache: MemCache()
        )
        await store1.saveCloudConnector(
            connectorId: "github",
            providerKind: "github",
            displayName: "GitHub",
            endpointUrl: nil,
            secret: ["test", "gh", "cred", "placeholder"].joined(separator: "_")
        )
        _ = await store1.saveCloudBriefing(
            id: "brief_pre",
            request: CloudBriefingUpsertRequest(title: "Pre-Sync Brief", includeConnectorIds: ["github"])
        )
        #expect(backend1.connectorsByOwner[preSyncOwner]?.map(\.connectorId) == ["github"])
        #expect(backend1.briefingsByOwner[preSyncOwner]?.map(\.id) == ["brief_pre"])

        let preparedAccount = try await store1.ensureRecoveryKeyBeforePurchase()
        let purchaseKey = try #require(preparedAccount.recoveryKey)
        let purchaseOwner = CloudAccountVault.ownerId(forRecoveryKey: purchaseKey)
        #expect(preparedAccount.isRecoveryKeySharedWithOtherDevices == false)
        #expect(backend1.migrationCalls.count == 1)
        #expect(backend1.migrationCalls.first?.from == preSyncOwner)
        #expect(backend1.migrationCalls.first?.to == purchaseOwner)
        #expect(backend1.connectorsByOwner[purchaseOwner]?.map(\.connectorId) == ["github"])
        #expect(backend1.briefingsByOwner[purchaseOwner]?.map(\.id) == ["brief_pre"])

        // 2. Syncing a record pushed by a 2nd device flips `isRecoveryKeySharedWithOtherDevices` from false -> true!
        let ns1 = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: purchaseKey).namespaceId
        backend1.recordsByNamespace[ns1] = [
            SyncPlaintextRecord(
                id: "conv_from_mac",
                kind: "conversation_delta",
                payload: [
                    "title": .string("Mac chat"),
                    "messages": .array([.object(["role": .string("user"), "content": .string("Hello from Mac")])]),
                ],
                revision: 1,
                updatedAt: Date.now.iso8601
            ),
        ]
        await store1.setCloudSyncEnabled(true)
        #expect(vault1.cloud.isRecoveryKeySharedWithOtherDevices == true)
        #expect(store1.isRecoveryKeySharedWithOtherDevices == true)

        // 3. Finding 4: Leaving that already-shared vault (creating a new separate vault OR joining another vault,
        // even after toggling Cloud Sync OFF) MUST NOT steal connectors or briefings from other devices!
        let migrationsBeforeLeave = backend1.migrationCalls.count
        await store1.setCloudSyncEnabled(false)
        #expect(vault1.cloud.isRecoveryKeySharedWithOtherDevices == true)

        await store1.createNewCloudSyncVault()
        #expect(backend1.migrationCalls.count == migrationsBeforeLeave, "Creating a new separate vault must NOT call migrateCloudOwner on an already-shared vault")
        // Original shared vault keeps its connectors & briefings intact for the Mac!
        #expect(backend1.connectorsByOwner[purchaseOwner]?.map(\.connectorId) == ["github"])
        #expect(backend1.briefingsByOwner[purchaseOwner]?.map(\.id) == ["brief_pre"])
        // Phone's new separate vault starts clean & unshared!
        #expect(store1.cloudConnectors.isEmpty)
        #expect(store1.cloudBriefings.isEmpty)
        #expect(vault1.cloud.isRecoveryKeySharedWithOtherDevices == false)

        // Also verify joining another vault from an already-shared vault does NOT steal connectors!
        let backend2 = OwnerScopedCloudBackend()
        let sharedKey = CloudSyncCrypto.generateRecoveryKey()
        let sharedOwner = CloudAccountVault.ownerId(forRecoveryKey: sharedKey)
        let otherKey = CloudSyncCrypto.generateRecoveryKey()
        let otherOwner = CloudAccountVault.ownerId(forRecoveryKey: otherKey)
        let vault2 = MemVault(cloud: CloudAccountVault(
            deviceId: "iphone-shared",
            licenceToken: Self.fakeLicence(plan: "pro", deviceId: "iphone-shared"),
            planId: "pro",
            planName: "Pro",
            recoveryKey: sharedKey,
            syncEnabled: true,
            isRecoveryKeySharedWithOtherDevices: true
        ))
        let defaults2 = UserDefaults(suiteName: "w5.f4.shared.\(UUID().uuidString)")!
        defaults2.set(true, forKey: "hasRun")
        let store2 = AppStore(
            vault: vault2,
            defaults: defaults2,
            appVersion: "1.1.0",
            directAi: StubBillingDirect(),
            cloudSyncApi: backend2,
            cloudConnectorApi: backend2,
            cloudPushAndBriefingsApi: backend2,
            cloudCache: MemCache()
        )
        await store2.saveCloudConnector(
            connectorId: "m365_team",
            providerKind: "microsoft_365",
            displayName: "Shared M365",
            endpointUrl: nil,
            secret: ["test", "shared", "cred", "placeholder"].joined(separator: "_")
        )
        await store2.connectCloudSyncVault(otherKey)
        #expect(backend2.migrationCalls.isEmpty)
        #expect(backend2.connectorsByOwner[sharedOwner]?.map(\.connectorId) == ["m365_team"])
        #expect(backend2.connectorsByOwner[otherOwner] == nil)
        #expect(store2.cloudConnectors.isEmpty)

        // 4. Codable round-trip & legacy upgrade safety for `isRecoveryKeySharedWithOtherDevices`
        let unsharedVault = CloudAccountVault(recoveryKey: sharedKey, isRecoveryKeySharedWithOtherDevices: false)
        let encoded = try JSONEncoder().encode(unsharedVault)
        let decoded = try JSONDecoder().decode(CloudAccountVault.self, from: encoded)
        #expect(decoded.isRecoveryKeySharedWithOtherDevices == false)

        let legacyWithKeyJson = Data(#"{"deviceId":"legacy-1","recoveryKey":"\#(sharedKey)","syncEnabled":true}"#.utf8)
        let legacyWithKey = try JSONDecoder().decode(CloudAccountVault.self, from: legacyWithKeyJson)
        #expect(legacyWithKey.isRecoveryKeySharedWithOtherDevices == true)

        let legacyWithoutKeyJson = Data(#"{"deviceId":"legacy-2","syncEnabled":false}"#.utf8)
        let legacyWithoutKey = try JSONDecoder().decode(CloudAccountVault.self, from: legacyWithoutKeyJson)
        #expect(legacyWithoutKey.isRecoveryKeySharedWithOtherDevices == false)
    }

    // MARK: - Finding 1: Surgical `teyrin-gallery`-Only Cleaner (NEVER Touch Code/User Text/Tool Results!)

    @Test("Finding 1: CSS, HTML, TS, and JSON data:image / thumbDataUrl pass through 100% unchanged while old assistant teyrin-gallery base64 blocks ARE cleaned")
    @MainActor
    func surgicalTeyrinGalleryOnlyCleanerPreservesCodeUserTextAndToolResults() async throws {
        let cssSnippet = #".logo { background-image: url(data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==); }"#
        let htmlSnippet = #"<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=" alt="pixel">"#
        let tsSnippet = #"export const isInlinePng = (src: string) => src.startsWith("data:image/png;base64,");"#
        let jsonSnippet = #"{"thumbDataUrl": "https://cdn.example.com/thumb.png", "dataUrl": "data:image/png;base64,AAAA"}"#

        // 1. Standalone code snippets MUST pass through 100% byte-for-byte unchanged!
        #expect(MobileCloudResearch.stripLegacyInlineImageData(from: cssSnippet) == cssSnippet)
        #expect(MobileCloudResearch.stripLegacyInlineImageData(from: htmlSnippet) == htmlSnippet)
        #expect(MobileCloudResearch.stripLegacyInlineImageData(from: tsSnippet) == tsSnippet)
        #expect(MobileCloudResearch.stripLegacyInlineImageData(from: jsonSnippet) == jsonSnippet)

        // 2. Old assistant ```teyrin-gallery``` block with thumbDataUrl/dataUrl/non-HTTPS url IS cleaned,
        // while surrounding CSS/HTML/TS/JSON in the same message stays 100% unchanged!
        let mixedAssistant = """
        ```teyrin-gallery
        {"title":"Alnwick Castle","images":[{"url":"https://upload.wikimedia.org/alnwick.jpg","alt":"Castle","thumbDataUrl":"data:image/jpeg;base64,BBBBBBBB","dataUrl":"data:image/png;base64,CCCCCCCC"},{"url":"data:image/png;base64,DDDDDDDD","alt":"Inline Only"},{"url":"http://insecure.example/x.jpg","alt":"HTTP"}]}
        ```

        Here is your CSS and TypeScript helper:
        ```css
        \(cssSnippet)
        ```
        ```ts
        \(tsSnippet)
        ```
        ```json
        \(jsonSnippet)
        ```
        """
        let cleanedMixed = MobileCloudResearch.stripLegacyInlineImageData(from: mixedAssistant, role: "assistant")
        #expect(cleanedMixed.contains("https://upload.wikimedia.org/alnwick.jpg"))
        #expect(!cleanedMixed.contains("BBBBBBBB"))
        #expect(!cleanedMixed.contains("CCCCCCCC"))
        #expect(!cleanedMixed.contains("DDDDDDDD"))
        #expect(!cleanedMixed.contains("http://insecure.example/x.jpg"))
        // Code outside ```teyrin-gallery``` MUST remain 100% intact!
        #expect(cleanedMixed.contains(cssSnippet))
        #expect(cleanedMixed.contains(tsSnippet))
        #expect(cleanedMixed.contains(jsonSnippet))

        // 3. Assistant gallery containing ONLY data:image / http URLs removes the dead gallery fence cleanly.
        let allInlineGallery = """
        ```teyrin-gallery
        {"title":"Old","images":[{"url":"data:image/jpeg;base64,EEEE","alt":"Old"}]}
        ```
        Caption stays.
        """
        let cleanedAllInline = MobileCloudResearch.stripLegacyInlineImageData(from: allInlineGallery, role: "assistant")
        #expect(!cleanedAllInline.contains("teyrin-gallery"))
        #expect(!cleanedAllInline.contains("EEEE"))
        #expect(cleanedAllInline.contains("Caption stays."))

        // 4. User messages AND tool results pass through 100% untouched across ALL provider request bodies
        // (even if the user or tool literally quotes a ```teyrin-gallery``` block!).
        let userWithCodeAndGallery = "\(cssSnippet)\n\(htmlSnippet)\n\(tsSnippet)\n\(jsonSnippet)\n\(allInlineGallery)"
        let toolWithCode = "\(cssSnippet)\n\(jsonSnippet)"
        #expect(MobileCloudResearch.stripLegacyInlineImageData(from: userWithCodeAndGallery, role: "user") == userWithCodeAndGallery)
        #expect(MobileCloudResearch.stripLegacyInlineImageData(from: toolWithCode, role: "tool") == toolWithCode)

        for provider in ["teyrin", "openai", "anthropic", "google"] {
            let body = URLSessionDirectAiClient.buildChatRequestBody(
                providerId: provider,
                modelId: "test-model",
                messages: [
                    DirectChatTurn(role: "user", content: userWithCodeAndGallery),
                    DirectChatTurn(role: "assistant", content: mixedAssistant),
                    DirectChatTurn(role: "tool", content: toolWithCode, toolCallId: "tc_1", toolName: "files.read"),
                    DirectChatTurn(role: "user", content: "Check my CSS"),
                ],
                systemPrompt: nil,
                tools: []
            )
            let wireJson = String(data: try JSONSerialization.data(withJSONObject: body, options: [.withoutEscapingSlashes]), encoding: .utf8) ?? ""
            #expect(wireJson.contains("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), "Provider \(provider) must preserve user/tool CSS data:image")
            #expect(wireJson.contains("https://cdn.example.com/thumb.png"), "Provider \(provider) must preserve JSON thumbDataUrl")
            #expect(!wireJson.contains("BBBBBBBB"), "Provider \(provider) must clean assistant teyrin-gallery base64")
            #expect(!wireJson.contains("CCCCCCCC"), "Provider \(provider) must clean assistant teyrin-gallery dataUrl")
            #expect(!wireJson.contains("DDDDDDDD"), "Provider \(provider) must clean assistant teyrin-gallery data:image url")
        }

        // 5. End-to-end AppStore chat + E2EE sync preserves user code 100% unchanged!
        let backend = OwnerScopedCloudBackend()
        let direct = StubBillingDirect()
        let key = CloudSyncCrypto.generateRecoveryKey()
        let ns = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: key).namespaceId
        let defaults = UserDefaults(suiteName: "w5.f1.e2e.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let store = AppStore(
            vault: MemVault(cloud: CloudAccountVault(
                licenceToken: Self.fakeLicence(plan: "pro"),
                planId: "pro",
                planName: "Pro",
                recoveryKey: key,
                syncEnabled: true
            )),
            defaults: defaults,
            appVersion: "1.1.0",
            directAi: direct,
            cloudSyncApi: backend,
            cloudCache: MemCache()
        )
        store.chat.draft = "\(cssSnippet)\n\(htmlSnippet)\n\(tsSnippet)\n\(jsonSnippet)"
        await store.send()
        let sentUser = try #require(direct.receivedMessages.last?.last(where: { $0.role == "user" }))
        #expect(sentUser.content.contains(cssSnippet))
        #expect(sentUser.content.contains(htmlSnippet))
        #expect(sentUser.content.contains(tsSnippet))
        #expect(sentUser.content.contains(jsonSnippet))
        let syncedConv = try #require(backend.recordsByNamespace[ns]?.last(where: { $0.kind == "conversation_delta" }))
        let syncedUserContent = syncedConv.payload["messages"]?.array?.first?["content"]?.string ?? ""
        #expect(syncedUserContent == store.chat.messages.first?.content)
        #expect(syncedUserContent.contains(cssSnippet))
        #expect(syncedUserContent.contains(jsonSnippet))
    }

    // MARK: - Smaller Point #4: Plain Error & Graceful 404 Handling on `/v1/cloud-owner/migrate`

    @Test("Smaller Point #4: HTTP 404 not_found on /v1/cloud-owner/migrate surfaces plain-English error when local connectors/briefings exist, and allows Cloud Sync activation cleanly when phone has zero local items")
    @MainActor
    func migrate404PlainMessageAndGracefulEmptyActivation() async throws {
        // 1. Wire check: URLSessionCloudSyncClient translates HTTP 404 {"error":"not_found"} into CloudSyncError.migrationEndpointUnavailable
        let threwMigrationUnavailable = try await WireMockProtocol.withSession({ req, _ in
            return (
                HTTPURLResponse(url: req.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!,
                Data(#"{"error":"not_found"}"#.utf8)
            )
        }) { session -> Bool in
            let client = URLSessionCloudSyncClient(session: session)
            do {
                _ = try await client.migrateCloudOwner(
                    baseUrl: "https://sync.teyrin.app",
                    licenceToken: "lic_test",
                    currentOwnerId: "owner_old_1234567890",
                    targetOwnerId: "owner_new_1234567890"
                )
                return false
            } catch let err as CloudSyncError {
                #expect(err == .migrationEndpointUnavailable)
                #expect(err.localizedDescription.contains("needs an update"))
                #expect(!err.localizedDescription.lowercased().contains("not_found"))
                return true
            }
        }
        #expect(threwMigrationUnavailable == true)

        // 2. AppStore with ZERO local connectors/briefings on a 404 /migrate server -> Cloud Sync activation SUCCEEDS cleanly!
        let backendEmpty = OwnerScopedCloudBackend()
        backendEmpty.simulateMigrate404 = true
        let defaultsEmpty = UserDefaults(suiteName: "w5.sp4.empty.\(UUID().uuidString)")!
        defaultsEmpty.set(true, forKey: "hasRun")
        let vaultEmpty = MemVault(cloud: CloudAccountVault(
            licenceToken: Self.fakeLicence(plan: "pro"),
            planId: "pro",
            planName: "Pro",
            recoveryKey: nil,
            syncEnabled: false
        ))
        let storeEmpty = AppStore(
            vault: vaultEmpty,
            defaults: defaultsEmpty,
            appVersion: "1.1.0",
            cloudSyncApi: backendEmpty,
            cloudConnectorApi: backendEmpty,
            cloudPushAndBriefingsApi: backendEmpty,
            cloudCache: MemCache()
        )
        let keyEmpty = CloudSyncCrypto.generateRecoveryKey()
        await storeEmpty.connectCloudSyncVault(keyEmpty)
        #expect(storeEmpty.cloudSyncEnabled == true)
        #expect(vaultEmpty.cloud.recoveryKey == keyEmpty)
        #expect(storeEmpty.notice?.lowercased().contains("not_found") != true)

        // 3. AppStore WITH a local connector on a 404 /migrate server -> refuses to orphan connector and shows plain-English message!
        let backendNonEmpty = OwnerScopedCloudBackend()
        backendNonEmpty.simulateMigrate404 = true
        let defaultsNonEmpty = UserDefaults(suiteName: "w5.sp4.nonempty.\(UUID().uuidString)")!
        defaultsNonEmpty.set(true, forKey: "hasRun")
        let vaultNonEmpty = MemVault(cloud: CloudAccountVault(
            licenceToken: Self.fakeLicence(plan: "pro"),
            planId: "pro",
            planName: "Pro",
            recoveryKey: nil,
            syncEnabled: false
        ))
        let storeNonEmpty = AppStore(
            vault: vaultNonEmpty,
            defaults: defaultsNonEmpty,
            appVersion: "1.1.0",
            cloudSyncApi: backendNonEmpty,
            cloudConnectorApi: backendNonEmpty,
            cloudPushAndBriefingsApi: backendNonEmpty,
            cloudCache: MemCache()
        )
        await storeNonEmpty.saveCloudConnector(
            connectorId: "m365",
            providerKind: "microsoft_365",
            displayName: "Microsoft 365",
            endpointUrl: nil,
            secret: ["test", "m365", "cred", "placeholder"].joined(separator: "_")
        )
        let keyNonEmpty = CloudSyncCrypto.generateRecoveryKey()
        await storeNonEmpty.connectCloudSyncVault(keyNonEmpty)
        #expect(storeNonEmpty.cloudSyncEnabled == false)
        #expect(vaultNonEmpty.cloud.recoveryKey == nil)
        #expect(storeNonEmpty.notice == CloudSyncError.migrationEndpointUnavailable.localizedDescription)
        #expect(storeNonEmpty.notice?.contains("needs an update") == true)
        #expect(storeNonEmpty.notice?.contains("not_found") == false)
    }

    // MARK: - Smaller Point #5: No Silent-Success Defaults on CloudSyncNetworkAPI

    @Test("Smaller Point #5: Default CloudSyncNetworkAPI migrateCloudOwner and deleteSyncedCloudData throw CloudSyncError.unsupportedOperation instead of silently succeeding")
    func defaultCloudSyncNetworkApiThrowsUnsupportedOperation() async throws {
        struct MinimalSyncApi: CloudSyncNetworkAPI {
            func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
                SyncPullResult(nextCursor: sinceCursor, records: [])
            }
            func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: [SyncPlaintextRecord]) async throws -> SyncPushResult {
                SyncPushResult(accepted: records.count, cursor: 1, skippedIds: [])
            }
        }

        let api = MinimalSyncApi()
        await #expect(throws: CloudSyncError.unsupportedOperation("migrateCloudOwner")) {
            _ = try await api.migrateCloudOwner(
                baseUrl: "https://sync.teyrin.app",
                licenceToken: "lic",
                currentOwnerId: "owner_a",
                targetOwnerId: "owner_b"
            )
        }
        await #expect(throws: CloudSyncError.unsupportedOperation("deleteSyncedCloudData")) {
            _ = try await api.deleteSyncedCloudData(
                baseUrl: "https://sync.teyrin.app",
                licenceToken: "lic",
                ownerId: "owner_a",
                namespaceId: "ns_a"
            )
        }
    }

    // MARK: - Smaller Point #6: Weather Card `< 20%` Rain Contradiction

    @Test("Smaller Point #6: Weather cards with < 20% rain probability never emit or render rain icons or 'Rain · up to 11% rain chance' heading, leading with 'Mostly dry' and cloud/partly-cloudy icons")
    @MainActor
    func weatherCardBelow20PercentNeverContradictsWithRainIconOrHeading() async throws {
        // 1. WeatherCardData.parse normalises contradictory Desktop/LLM payloads!
        let contradictoryJson = """
        {
          "schemaVersion": 1,
          "location": "Alnwick, England",
          "dateLabel": "Tomorrow · Tue 29 Dec",
          "tempRangeC": "5–8°C",
          "summary": "Rain · up to 11% rain chance",
          "bestWindow": "Mostly dry through the day",
          "hourly": [
            {"time": "09:00", "tempC": 5, "rainPct": 0, "icon": "rain"},
            {"time": "11:00", "tempC": 7, "rainPct": 5, "icon": "drizzle"},
            {"time": "13:00", "tempC": 8, "rainPct": 11, "icon": "rain"},
            {"time": "15:00", "tempC": 7, "rainPct": 0, "icon": "storm"}
          ]
        }
        """
        let parsed = try #require(WeatherCardData.parse(contradictoryJson))
        #expect(parsed.summary.hasPrefix("Mostly dry"))
        #expect(!parsed.summary.contains("Rain ·"))
        #expect(parsed.headerIcon == "cloud" || parsed.headerIcon == "partly_cloudy")
        #expect(parsed.hourly[0].icon == "partly_cloudy")
        #expect(parsed.hourly[1].icon == "cloud")
        #expect(parsed.hourly[2].icon == "cloud")
        #expect(parsed.hourly[3].icon == "partly_cloudy")
        #expect(parsed.hourly.allSatisfy { !["rain", "drizzle", "storm"].contains($0.icon) })

        // 2. MobileCloudResearch.openMeteoIcon & buildWeatherFence never emit rain icons or contradictory headings below 20%!
        #expect(MobileCloudResearch.openMeteoIcon(61, rainPct: 0) == "partly_cloudy")
        #expect(MobileCloudResearch.openMeteoIcon(65, rainPct: 11) == "cloud")
        #expect(MobileCloudResearch.openMeteoIcon(51, rainPct: 19) == "cloud")
        #expect(MobileCloudResearch.openMeteoIcon(65, rainPct: 20) == "rain")
        #expect(MobileCloudResearch.openMeteoIcon(51, rainPct: 25) == "drizzle")

        let rawForecast = MobileWeatherForecast(
            location: "Alnwick, United Kingdom",
            dateLabel: "Tomorrow",
            tempRangeC: "5–8°C",
            summary: "Rain · up to 11% rain chance",
            windSummary: "Wind up to 14 km/h",
            bestWindow: "09:00–17:00",
            hourly: [
                MobileWeatherSlot(time: "09:00", tempC: 5, rainPct: 0, icon: "rain"),
                MobileWeatherSlot(time: "13:00", tempC: 8, rainPct: 11, icon: "drizzle"),
            ]
        )
        let fence = try #require(MobileCloudResearch.buildWeatherFence(rawForecast))
        #expect(fence.contains("Mostly dry"))
        #expect(!fence.contains("Rain ·"))
        #expect(!fence.contains(#""icon":"rain""#))
        #expect(!fence.contains(#""icon":"drizzle""#))

        // 3. URLSessionDirectAiClient.fetchOpenMeteoWeather handles Open-Meteo rain weather_code with 0–11% rain probability!
        let fetched = try await WireMockProtocol.withSession({ req, _ in
            let urlStr = req.url?.absoluteString ?? ""
            if urlStr.contains("geocoding-api.open-meteo.com") {
                let body = #"{"results":[{"name":"Alnwick","country":"United Kingdom","latitude":55.41,"longitude":-1.70}]}"#
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
            }
            var times: [String] = []
            var temps: [Double] = []
            var rains: [Int] = []
            var codes: [Int] = []
            var winds: [Double] = []
            for h in 0..<48 {
                times.append(String(format: "2026-12-%02dT%02d:00", h < 24 ? 29 : 30, h % 24))
                temps.append(7.0)
                rains.append(h == 37 ? 11 : 0) // tomorrow 13:00 = 11%, all other hours = 0%
                codes.append(61) // Open-Meteo rain WMO code despite 0–11% probability
                winds.append(12.0)
            }
            let payload: [String: Any] = [
                "hourly": [
                    "time": times,
                    "temperature_2m": temps,
                    "precipitation_probability": rains,
                    "weather_code": codes,
                    "wind_speed_10m": winds,
                ],
            ]
            return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, try JSONSerialization.data(withJSONObject: payload))
        }) { session -> MobileWeatherForecast? in
            let client = URLSessionDirectAiClient(session: session)
            return await client.fetchOpenMeteoWeather(locationQuery: "Alnwick", approxLat: nil, approxLon: nil, tomorrow: true)
        }
        let forecast = try #require(fetched)
        #expect(forecast.summary.hasPrefix("Mostly dry"))
        #expect(forecast.hourly.allSatisfy { !["rain", "drizzle", "storm"].contains($0.icon) })

        // 4. Verify MessageView uses normalized headerIcon & normalizedIcon for every slot!
        let iosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let msgViewSrc = try String(contentsOf: iosRoot.appending(path: "Teyrin/MessageView.swift"), encoding: .utf8)
        #expect(msgViewSrc.contains("symbol(card.headerIcon)"))
        #expect(msgViewSrc.contains("WeatherCardData.normalizedIcon(slot.icon, rainPct: slot.rainPct)"))
    }
}
