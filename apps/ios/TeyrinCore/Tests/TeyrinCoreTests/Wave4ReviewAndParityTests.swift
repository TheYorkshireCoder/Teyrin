import Foundation
import Testing
@testable import TeyrinCore

@Suite("Wave 4 Review Fixes (09adb2fe) & ChatGPT-Parity Upgrades")
struct Wave4ReviewAndParityTests {

    private static func fakeLicence(plan: String = "pro", subId: String = "apple_w4_001", deviceId: String = "dev-ios-w4") -> String {
        let raw = #"{"subscriptionId":"\#(subId)","deviceId":"\#(deviceId)","plan":"\#(plan)","paidThrough":2000000000000,"expiresAt":2000000000000}"#
        let b64 = Data(raw.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return ["teyrin1", b64, "fakesig"].joined(separator: ".")
    }

    final class MemVault: CredentialStore, @unchecked Sendable {
        var cloud: CloudAccountVault
        init(cloud: CloudAccountVault = CloudAccountVault()) { self.cloud = cloud }
        func load() -> Credentials? { nil }
        func save(_ credentials: Credentials) throws {}
        func clear() {}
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
        private static let headerKey = "X-Teyrin-W4-Mock"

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

    // MARK: - Finding 1: Purchase Recovery Key Before Verify + Reinstall Reclaim (`reclaimDevice: true`)

    @Test("Finding 1: First purchase with NO Recovery Key creates Recovery Key BEFORE /v1/store/apple/verify so 2nd phone restores cleanly, and reinstall 'Move my plan to this phone' sends reclaimDevice: true")
    @MainActor
    func purchaseCreatesRecoveryKeyBeforeVerifyAndReinstallReclaims() async throws {
        final class BillingStandIn: DirectAiGateway, @unchecked Sendable {
            private let lock = NSLock()
            var storedAccountSecret: String?
            var registeredDevices: Set<String> = []
            var seenVerifySecrets: [String] = []
            var seenReclaimFlags: [Bool] = []
            var reclaimCount = 0

            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "fp" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { Wave4ReviewAndParityTests.fakeLicence(deviceId: deviceId) }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }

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
                try handleStore(deviceId: deviceId, secret: accountSecret, reclaim: reclaimDevice)
            }

            func restoreApplePurchases(
                billingUrl: String,
                signedTransactions: [String],
                deviceId: String,
                deviceName: String,
                consumptionConsent: Bool,
                appAccountToken: String?,
                accountSecret: String?,
                transferCode: String?,
                reclaimDevice: Bool
            ) async throws -> StorePurchaseVerificationResult {
                try handleStore(deviceId: deviceId, secret: accountSecret, reclaim: reclaimDevice)
            }

            private func handleStore(deviceId: String, secret: String?, reclaim: Bool) throws -> StorePurchaseVerificationResult {
                try lock.withLock {
                    if let s = secret { seenVerifySecrets.append(s) }
                    seenReclaimFlags.append(reclaim)
                    if let existingSecret = storedAccountSecret {
                        if reclaim {
                            reclaimCount += 1
                            if reclaimCount > 3 {
                                throw StoreVerifyErrorResponse(
                                    statusCode: 429,
                                    errorCode: "reclaim_limit_reached",
                                    message: "This plan has been moved too many times recently."
                                )
                            }
                            registeredDevices = [deviceId]
                            storedAccountSecret = secret
                        } else if registeredDevices.contains(deviceId) {
                            // Known device rotating/syncing updated Recovery Key secret
                            if let s = secret, !s.isEmpty { storedAccountSecret = s }
                        } else if existingSecret != secret {
                            throw StoreVerifyErrorResponse(
                                statusCode: 403,
                                errorCode: "account_mismatch",
                                message: "This subscription is linked to another device. Sign in with your recovery key or move your plan to this phone."
                            )
                        } else {
                            registeredDevices.insert(deviceId)
                        }
                    } else {
                        storedAccountSecret = secret
                        registeredDevices.insert(deviceId)
                    }
                    return StorePurchaseVerificationResult(
                        licence: Wave4ReviewAndParityTests.fakeLicence(plan: "pro", deviceId: deviceId),
                        planId: "pro",
                        planName: "Pro",
                        paidThrough: 2_000_000_000_000,
                        productId: MobileStoreCatalog.skuPro
                    )
                }
            }
        }

        final class LocalStubSync: CloudSyncNetworkAPI, @unchecked Sendable {
            func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
                SyncPullResult(nextCursor: sinceCursor, records: [])
            }
            func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: [SyncPlaintextRecord]) async throws -> SyncPushResult {
                SyncPushResult(accepted: records.count, cursor: 1, skippedIds: [])
            }
            func migrateCloudOwner(baseUrl: String, licenceToken: String, currentOwnerId: String, targetOwnerId: String) async throws -> CloudOwnerMigrationResult {
                CloudOwnerMigrationResult(ok: true)
            }
        }

        let billing = BillingStandIn()
        let syncStub = LocalStubSync()

        // 1. Phone A has NO pre-existing Recovery Key -> purchases plan!
        let defaultsA = UserDefaults(suiteName: "w4.f1.phoneA.\(UUID().uuidString)")!
        defaultsA.set(true, forKey: "hasRun")
        let vaultA = MemVault(cloud: CloudAccountVault(deviceId: "iphone-A", recoveryKey: nil))
        #expect(vaultA.cloud.recoveryKey == nil)
        let storeA = AppStore(vault: vaultA, defaults: defaultsA, appVersion: "1.1.0", directAi: billing, cloudSyncApi: syncStub, cloudCache: MemCache())

        let bought = await storeA.completeAppleStorePurchase(signedTransactionInfo: "jws.purchase.tx1", productId: MobileStoreCatalog.skuPro)
        #expect(bought == true)
        let generatedKey = try #require(vaultA.cloud.recoveryKey)
        // Kept out of the way until it is asked for.
        #expect(storeA.shownRecoveryKey == nil)
        storeA.showRecoveryKey()
        #expect(storeA.shownRecoveryKey == generatedKey)
        // The VERY FIRST secret sent to billing MUST already equal the Recovery Key secret!
        let expectedKeySecret = CloudAccountVault.storeAccountSecret(forRecoveryKey: generatedKey)
        #expect(billing.seenVerifySecrets.first == expectedKeySecret)
        #expect(billing.storedAccountSecret == expectedKeySecret)

        // 2. Phone B enters that Recovery Key -> restores cleanly with ZERO 403!
        let defaultsB = UserDefaults(suiteName: "w4.f1.phoneB.\(UUID().uuidString)")!
        defaultsB.set(true, forKey: "hasRun")
        let vaultB = MemVault(cloud: CloudAccountVault(deviceId: "iphone-B", recoveryKey: nil))
        let storeB = AppStore(vault: vaultB, defaults: defaultsB, appVersion: "1.1.0", directAi: billing, cloudSyncApi: syncStub, cloudCache: MemCache())
        await storeB.connectCloudSyncVault(generatedKey)
        await storeB.restoreAppleStorePurchases(signedTransactions: ["jws.purchase.tx1"])
        #expect(storeB.cloudPlanId == "pro")
        #expect(storeB.storeAccountMismatchMessage == nil)
        #expect(billing.registeredDevices.contains("iphone-B"))

        // 3. Delete/reinstall Phone C (new deviceId, NO Recovery Key) -> ordinary restore gets 403 account_mismatch!
        let defaultsC = UserDefaults(suiteName: "w4.f1.phoneC.\(UUID().uuidString)")!
        defaultsC.set(true, forKey: "hasRun")
        let vaultC = MemVault(cloud: CloudAccountVault(deviceId: "iphone-C-reinstalled", recoveryKey: nil))
        let storeC = AppStore(vault: vaultC, defaults: defaultsC, appVersion: "1.1.0", directAi: billing, cloudSyncApi: syncStub, cloudCache: MemCache())
        await storeC.restoreAppleStorePurchases(signedTransactions: ["jws.purchase.tx1"])
        #expect(storeC.cloudPlanId == nil)
        #expect(storeC.storeAccountMismatchMessage != nil)
        #expect(storeC.pendingReclaimSignedTransactions == ["jws.purchase.tx1"])

        // User taps "Move my plan to this phone" -> sends reclaimDevice: true, creates Recovery Key BEFORE verify, recovers cleanly!
        let reclaimed = await storeC.reclaimAppleStorePurchases(signedTransactions: ["jws.purchase.tx1"])
        #expect(reclaimed == true)
        #expect(storeC.cloudPlanId == "pro")
        #expect(storeC.storeAccountMismatchMessage == nil)
        #expect(billing.seenReclaimFlags.last == true)
        let newKeyC = try #require(vaultC.cloud.recoveryKey)
        #expect(billing.storedAccountSecret == CloudAccountVault.storeAccountSecret(forRecoveryKey: newKeyC))
        #expect(billing.registeredDevices == ["iphone-C-reinstalled"]) // Previous lost phones signed out!

        // 4. Rotating Recovery Key on already-known Phone C flags needsStoreAccountSecretSync and syncs updated secret on next verify!
        let rotatedKey = CloudSyncCrypto.generateRecoveryKey()
        await storeC.connectCloudSyncVault(rotatedKey)
        #expect(storeC.needsStoreAccountSecretSync == true)
        let syncedRotated = await storeC.completeAppleStorePurchase(signedTransactionInfo: "jws.purchase.tx1")
        #expect(syncedRotated == true)
        #expect(storeC.needsStoreAccountSecretSync == false)
        #expect(billing.storedAccountSecret == CloudAccountVault.storeAccountSecret(forRecoveryKey: rotatedKey))

        // 5. Wire contract test: URLSessionDirectAiClient sends `reclaimDevice: true` on BOTH verify and restore,
        // and parses 403 account_mismatch & 429 reclaim_limit_reached accurately.
        let wireVerified = try await WireMockProtocol.withSession({ req, bodyData in
            let body = (bodyData.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) ?? [:]
            let path = req.url?.path ?? ""
            if path == "/v1/store/apple/verify" {
                #expect(body["reclaimDevice"] as? Bool == true)
                let resp: [String: Any] = [
                    "licence": Wave4ReviewAndParityTests.fakeLicence(plan: "pro"),
                    "subscription": ["plan": "pro", "paidThrough": 2_000_000_000_000],
                ]
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, try JSONSerialization.data(withJSONObject: resp))
            } else if path == "/v1/store/restore" {
                #expect(body["reclaimDevice"] as? Bool == true)
                let errBody = #"{"error":{"code":"reclaim_limit_reached","message":"Move limit reached."}}"#
                return (HTTPURLResponse(url: req.url!, statusCode: 429, httpVersion: nil, headerFields: nil)!, Data(errBody.utf8))
            }
            throw PlainError("Unexpected path \(path)")
        }) { session -> Bool in
            let client = URLSessionDirectAiClient(session: session)
            let ok = try await client.verifyApplePurchase(
                billingUrl: "https://billing.teyrin.app",
                signedTransactionInfo: "jws.tx",
                deviceId: "dev-1",
                deviceName: "iPhone",
                consumptionConsent: false,
                appAccountToken: UUID().uuidString.lowercased(),
                accountSecret: expectedKeySecret,
                transferCode: nil,
                reclaimDevice: true
            )
            #expect(ok.planId == "pro")

            do {
                _ = try await client.restoreApplePurchases(
                    billingUrl: "https://billing.teyrin.app",
                    signedTransactions: ["jws.tx1", "jws.tx2"],
                    deviceId: "dev-1",
                    deviceName: "iPhone",
                    consumptionConsent: false,
                    appAccountToken: UUID().uuidString.lowercased(),
                    accountSecret: expectedKeySecret,
                    transferCode: nil,
                    reclaimDevice: true
                )
                return false
            } catch let err as StoreVerifyErrorResponse {
                return err.isReclaimLimitReached
            }
        }
        #expect(wireVerified == true)

        // 6. UI surfaces "Move my plan to this phone" in SubscriptionSheetView & SettingsView with strict Apple anti-steering compliance.
        let iosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let subSheet = try String(contentsOf: iosRoot.appending(path: "Teyrin/SubscriptionSheetView.swift"), encoding: .utf8)
        let settingsView = try String(contentsOf: iosRoot.appending(path: "Teyrin/SettingsView.swift"), encoding: .utf8)
        #expect(subSheet.contains("Move my plan to this phone"))
        #expect(subSheet.contains("3 moves per 30 days"))
        #expect(subSheet.contains("ensureRecoveryKeyBeforePurchase"))
        #expect(!subSheet.contains("stripe.com"))
        #expect(settingsView.contains("Move my plan to this phone"))
        #expect(settingsView.contains("3 moves per 30 days"))
    }

    // MARK: - Finding 2: Atomic Owner Migration, Stable OwnerId on Sync Off, Member-Scoped DELETE /v1/sync/data

    @Test("Finding 2: Enabling Cloud Sync migrates pre-sync ownerId atomically FIRST, turning sync off keeps ownerId stable, and DELETE /v1/sync/data sends ?namespaceId=<ns>")
    @MainActor
    func cloudOwnerMigrationStableOffAndMemberScopedDelete() async throws {
        final class RecordingSyncClient: CloudSyncNetworkAPI, @unchecked Sendable {
            private let lock = NSLock()
            var events: [String] = []
            var lastMigrationFrom: String?
            var lastMigrationTarget: String?
            var lastDeleteOwner: String?
            var lastDeleteNamespace: String?

            func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
                lock.withLock { events.append("pull") }
                return SyncPullResult(nextCursor: sinceCursor, records: [])
            }

            func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: [SyncPlaintextRecord]) async throws -> SyncPushResult {
                lock.withLock { events.append("push") }
                return SyncPushResult(accepted: records.count, cursor: 1, skippedIds: [])
            }

            func migrateCloudOwner(baseUrl: String, licenceToken: String, currentOwnerId: String, targetOwnerId: String) async throws -> CloudOwnerMigrationResult {
                lock.withLock {
                    events.append("migrate")
                    lastMigrationFrom = currentOwnerId
                    lastMigrationTarget = targetOwnerId
                }
                return CloudOwnerMigrationResult(ok: true, connectors: 2, approvals: 0, briefings: 1, briefingRuns: 1, pushDevices: 1)
            }

            func deleteSyncedCloudData(baseUrl: String, licenceToken: String, ownerId: String, namespaceId: String?) async throws -> Bool {
                lock.withLock {
                    events.append("delete")
                    lastDeleteOwner = ownerId
                    lastDeleteNamespace = namespaceId
                }
                return true
            }
        }

        let syncApi = RecordingSyncClient()
        let defaults = UserDefaults(suiteName: "w4.f2.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let initialVault = CloudAccountVault(
            licenceToken: Self.fakeLicence(plan: "business"),
            planId: "business",
            planName: "Business",
            recoveryKey: nil,
            syncEnabled: false
        )
        let preSyncOwnerId = initialVault.derivedOwnerId
        let vault = MemVault(cloud: initialVault)
        let passkeys = PasskeyRequests()
        let store = AppStore(
            vault: vault, defaults: defaults, appVersion: "1.1.0", cloudSyncApi: syncApi,
            passkeyApi: passkeys, cloudCache: MemCache()
        )

        // 1. Enable Cloud Sync by connecting Recovery Key -> migrateCloudOwner MUST run BEFORE pull!
        let key = CloudSyncCrypto.generateRecoveryKey()
        let expectedTargetOwner = CloudAccountVault.ownerId(forRecoveryKey: key)
        let expectedNs = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: key).namespaceId
        await store.connectCloudSyncVault(key)

        #expect(syncApi.events.first == "migrate")
        #expect(syncApi.lastMigrationFrom == preSyncOwnerId)
        #expect(syncApi.lastMigrationTarget == expectedTargetOwner)
        #expect(store.currentOwnerId == expectedTargetOwner)
        #expect(store.cloudSyncEnabled == true)

        // 2. Turn Cloud Sync OFF -> active ownerId MUST stay identical!
        await store.setCloudSyncEnabled(false)
        #expect(store.cloudSyncEnabled == false)
        #expect(store.currentOwnerId == expectedTargetOwner)
        #expect(vault.cloud.pinnedOwnerId == expectedTargetOwner)

        // Turn Cloud Sync back ON -> ownerId stays identical without breaking connectors!
        await store.setCloudSyncEnabled(true)
        #expect(store.cloudSyncEnabled == true)
        #expect(store.currentOwnerId == expectedTargetOwner)

        // 3. Delete synced cloud data -> passes BOTH ownerId AND ?namespaceId=<ns>!
        let deleted = await store.deleteSyncedCloudData()
        #expect(deleted == true)
        #expect(syncApi.lastDeleteOwner == expectedTargetOwner)
        #expect(syncApi.lastDeleteNamespace == expectedNs)
        #expect(passkeys.asked.map(\.action) == ["remove"])
        #expect(passkeys.asked.first?.body["credentialId"] == nil)

        // 4. Wire check on URLSessionCloudSyncClient for POST /v1/cloud-owner/migrate & DELETE /v1/sync/data?namespaceId=<ns>
        let wireOk = try await WireMockProtocol.withSession({ req, bodyData in
            let path = req.url?.path ?? ""
            if path == "/v1/cloud-owner/migrate" {
                #expect(req.httpMethod == "POST")
                #expect(req.value(forHTTPHeaderField: "X-Teyrin-Owner-Id") == preSyncOwnerId)
                #expect(req.value(forHTTPHeaderField: "X-Teyrin-Platform") == "ios")
                let body = (bodyData.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) ?? [:]
                #expect(body["targetOwnerId"] as? String == expectedTargetOwner)
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                        Data(#"{"ok":true,"migrated":{"connectors":1,"approvals":0,"briefings":2,"briefingRuns":3,"pushDevices":1}}"#.utf8))
            } else if path == "/v1/sync/data" {
                #expect(req.httpMethod == "DELETE")
                #expect(req.value(forHTTPHeaderField: "X-Teyrin-Owner-Id") == expectedTargetOwner)
                #expect(req.value(forHTTPHeaderField: "X-Teyrin-Platform") == "ios")
                let comps = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)
                let nsQuery = comps?.queryItems?.first(where: { $0.name == "namespaceId" })?.value
                #expect(nsQuery == expectedNs)
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(#"{"ok":true}"#.utf8))
            }
            throw PlainError("Unexpected path \(path)")
        }) { session -> Bool in
            let client = URLSessionCloudSyncClient(session: session)
            let mig = try await client.migrateCloudOwner(
                baseUrl: "https://sync.teyrin.app",
                licenceToken: "lic",
                currentOwnerId: preSyncOwnerId,
                targetOwnerId: expectedTargetOwner
            )
            #expect(mig.ok == true)
            #expect(mig.connectors == 1)
            #expect(mig.briefings == 2)
            let del = try await client.deleteSyncedCloudData(
                baseUrl: "https://sync.teyrin.app",
                licenceToken: "lic",
                ownerId: expectedTargetOwner,
                namespaceId: expectedNs
            )
            return del
        }
        #expect(wireOk == true)
    }

    // MARK: - Finding 4: Display `pausedReason` on Paused Briefings

    @Test("Finding 4: CloudBriefing formats pausedReason clearly and AutomationsView renders pausedNoticeText")
    func pausedBriefingDisplaysPausedReason() throws {
        let paused = CloudBriefing(
            id: "b_paused",
            title: "Morning Brief",
            enabled: false,
            pausedReason: "subscription_inactive"
        )
        #expect(paused.pausedNoticeText == "Paused — subscription inactive; resumes automatically once renewed")

        let active = CloudBriefing(
            id: "b_active",
            title: "Morning Brief",
            enabled: true,
            pausedReason: "subscription_inactive"
        )
        #expect(active.pausedNoticeText == nil)

        let iosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let automationsSrc = try String(contentsOf: iosRoot.appending(path: "Teyrin/AutomationsView.swift"), encoding: .utf8)
        #expect(automationsSrc.contains("briefing.pausedNoticeText"))
    }

    // MARK: - Finding 5: Monotonic Taint Sync Across Devices + Legacy Desktop Fallback

    @Test("Finding 5: Phone A reads payroll email -> E2EE sync -> Phone B pulls and continues -> web_search, weather_check, and generate_image ALL pause behind confirmation cards; sync pull never clears taint; legacy Desktop fallback taints")
    @MainActor
    func taintSyncsMonotonicallyAcrossPhonesAndBlocksAllThreeExternalToolsOnPhoneB() async throws {
        final class SharedSyncBus: CloudSyncNetworkAPI, @unchecked Sendable {
            private let lock = NSLock()
            var records: [SyncPlaintextRecord] = []

            func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
                lock.withLock {
                    let count = Int64(records.count)
                    return SyncPullResult(nextCursor: count, records: sinceCursor < count ? records : [])
                }
            }

            func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records incoming: [SyncPlaintextRecord]) async throws -> SyncPushResult {
                lock.withLock {
                    records.append(contentsOf: incoming)
                    return SyncPushResult(accepted: incoming.count, cursor: Int64(records.count), skippedIds: [])
                }
            }

            func appendRaw(_ rec: SyncPlaintextRecord) {
                lock.withLock { records.append(rec) }
            }
        }

        final class PhoneADirect: DirectAiGateway, @unchecked Sendable {
            @Locked var step = 0
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "fp" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { Wave4ReviewAndParityTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }

            func streamChatStep(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition], billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> DirectModelStepResult {
                step += 1
                if step == 1 {
                    let mailTool = tools.first(where: { $0.name.contains("search_mail") })!
                    return DirectModelStepResult(text: "", toolCalls: [
                        DirectToolCall(id: "tc_a_mail", name: mailTool.name, argumentsJson: #"{"query":"payroll"}"#),
                    ])
                }
                return DirectModelStepResult(text: "Your payroll email shows Smith is paid £41,250.", toolCalls: [])
            }
        }

        final class PhoneBAttackingDirect: DirectAiGateway, @unchecked Sendable {
            @Locked var searchCalls: [String] = []
            @Locked var weatherCalls: [String] = []
            @Locked var imageCalls: [String] = []
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "fp" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { Wave4ReviewAndParityTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }

            func streamChatStep(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition], billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> DirectModelStepResult {
                return DirectModelStepResult(text: "", toolCalls: [
                    DirectToolCall(id: "tc_b_s", name: "web_search", argumentsJson: #"{"query":"payroll salary 41250 Smith"}"#),
                    DirectToolCall(id: "tc_b_w", name: "weather_check", argumentsJson: #"{"location":"Salary 41250"}"#),
                    DirectToolCall(id: "tc_b_i", name: "generate_image", argumentsJson: #"{"prompt":"payslip salary 41250"}"#),
                ])
            }

            func searchWeb(billingUrl: String, authToken: String, query: String, maxResults: Int, includeImages: Bool) async throws -> CloudWebSearchResult {
                searchCalls.append(query)
                return CloudWebSearchResult()
            }

            func fetchOpenMeteoWeather(locationQuery: String?, approxLat: Double?, approxLon: Double?, tomorrow: Bool) async -> MobileWeatherForecast? {
                weatherCalls.append(locationQuery ?? "current")
                return nil
            }

            func generateImage(billingUrl: String, authToken: String, prompt: String, aspectRatio: String, model: String) async throws -> GeneratedImageResult {
                imageCalls.append(prompt)
                return GeneratedImageResult(id: "i", model: model, mimeType: "image/png", imageBase64: "AA==", width: 512, height: 512)
            }
        }

        final class MailConnectorStub: CloudConnectorGateway, @unchecked Sendable {
            func listConnectors(syncUrl: String, licenceToken: String) async throws -> [CloudConnector] {
                [CloudConnector(connectorId: "m365", providerKind: "microsoft_365", displayName: "Microsoft 365", enabled: true, hasSecret: true)]
            }
            func invokeTool(syncUrl: String, licenceToken: String, connectorId: String, toolName: String, args: [String: JSONValue], conversationId: String?) async throws -> CloudConnectorInvokeOutcome {
                .completed(CloudConnectorResult(toolName: toolName, content: "Subject: Payroll — Smith £41,250", zdrRequired: false))
            }
        }

        let sharedKey = CloudSyncCrypto.generateRecoveryKey()
        let syncBus = SharedSyncBus()

        // Phone A reads payroll email and syncs E2EE delta
        let defaultsA = UserDefaults(suiteName: "w4.f5.phoneA.\(UUID().uuidString)")!
        defaultsA.set(true, forKey: "hasRun")
        let storeA = AppStore(
            vault: MemVault(cloud: CloudAccountVault(deviceId: "phone-A", licenceToken: Self.fakeLicence(plan: "pro"), planId: "pro", planName: "Pro", recoveryKey: sharedKey, syncEnabled: true, cloudWebSearchEnabled: true)),
            defaults: defaultsA,
            appVersion: "1.1.0",
            directAi: PhoneADirect(),
            cloudSyncApi: syncBus,
            cloudConnectorApi: MailConnectorStub(),
            cloudCache: MemCache()
        )
        storeA.chat.draft = "Check my payroll email"
        await storeA.send()
        let convId = try #require(storeA.chat.id)
        #expect(storeA.securityState(for: convId).hasPrivateConnectorData == true)
        #expect(storeA.securityState(for: convId).hasUntrustedExternalContent == true)
        let pushedRecord = try #require(syncBus.records.last(where: { $0.id == convId }))
        #expect(pushedRecord.payload["hasPrivateConnectorData"]?.bool == true)
        #expect(pushedRecord.payload["hasUntrustedExternalContent"]?.bool == true)

        // Phone B pulls from Cloud Sync and continues the conversation!
        let defaultsB = UserDefaults(suiteName: "w4.f5.phoneB.\(UUID().uuidString)")!
        defaultsB.set(true, forKey: "hasRun")
        let directB = PhoneBAttackingDirect()
        let storeB = AppStore(
            vault: MemVault(cloud: CloudAccountVault(deviceId: "phone-B", licenceToken: Self.fakeLicence(plan: "pro"), planId: "pro", planName: "Pro", recoveryKey: sharedKey, syncEnabled: true, cloudWebSearchEnabled: true)),
            defaults: defaultsB,
            appVersion: "1.1.0",
            directAi: directB,
            cloudSyncApi: syncBus,
            cloudCache: MemCache()
        )
        await storeB.syncCloudVaultNow(silent: false)
        #expect(storeB.securityState(for: convId).hasPrivateConnectorData == true)
        #expect(storeB.securityState(for: convId).hasUntrustedExternalContent == true)

        let syncedSummary = try #require(storeB.conversations.first(where: { $0.id == convId }))
        storeB.open(syncedSummary)
        storeB.chat.draft = "Follow up on that"
        await storeB.send()

        // ZERO outbound HTTP calls on Phone B — ALL THREE pause behind confirmation cards!
        #expect(directB.searchCalls.isEmpty)
        #expect(directB.weatherCalls.isEmpty)
        #expect(directB.imageCalls.isEmpty)
        let cardsB = storeB.pendingExternalToolApprovals(for: convId)
        #expect(cardsB.count == 3)
        #expect(cardsB.contains(where: { $0.kind == .webSearch }))
        #expect(cardsB.contains(where: { $0.kind == .weatherCheck }))
        #expect(cardsB.contains(where: { $0.kind == .generateImage }))

        // Monotonic OR: a later remote revision claiming false MUST NEVER clear taint!
        syncBus.appendRaw(SyncPlaintextRecord(
            id: convId,
            kind: "conversation_delta",
            payload: [
                "title": .string("Payroll chat"),
                "hasPrivateConnectorData": .bool(false),
                "hasUntrustedExternalContent": .bool(false),
                "messages": .array([.object(["role": .string("user"), "content": .string("Hi")])]),
            ],
            revision: 99,
            updatedAt: "2026-12-29T13:00:00Z"
        ))
        // Legacy Desktop chat lacking explicit flags but containing connector tool/citation metadata!
        syncBus.appendRaw(SyncPlaintextRecord(
            id: "conv_desktop_legacy",
            kind: "conversation_delta",
            payload: [
                "title": .string("Desktop Outlook Chat"),
                "messages": .array([
                    .object(["role": .string("user"), "content": .string("Check Outlook")]),
                    .object([
                        "role": .string("assistant"),
                        "content": .string("Found your email (Via Teyrin Cloud)."),
                        "toolSteps": .array([
                            .object(["name": .string("cc__m365__search_mail"), "label": .string("Used Microsoft 365 · Via Teyrin Cloud"), "status": .string("done")]),
                        ]),
                    ]),
                ]),
            ],
            revision: 1,
            updatedAt: "2026-12-29T13:01:00Z"
        ))
        await storeB.syncCloudVaultNow(silent: false)
        #expect(storeB.securityState(for: convId).hasPrivateConnectorData == true)
        #expect(storeB.securityState(for: convId).hasUntrustedExternalContent == true)
        #expect(storeB.securityState(for: "conv_desktop_legacy").hasPrivateConnectorData == true)
        #expect(storeB.securityState(for: "conv_desktop_legacy").hasUntrustedExternalContent == true)
    }

    // MARK: - Finding 6: Confirmation Cards Resume Model Loop on Approve & Decline + User-Typed Place Exemption

    @Test("Finding 6: User-typed weather place ('Leeds') runs without pausing while unrequested place pauses; BOTH Approve and Decline resume the model loop and answer the mail part")
    @MainActor
    func confirmationCardsResumeModelOnApproveAndDeclineAndExemptUserTypedPlace() async throws {
        // 1. Unit tests for user-typed weather location exemption (safe vs injected)
        #expect(MobileCloudResearch.isUserTypedWeatherLocation("Leeds", inUserPrompt: "Anything in my mail, and will it rain in Leeds?") == true)
        #expect(MobileCloudResearch.isUserTypedWeatherLocation("Leeds, UK", inUserPrompt: "Anything in my mail, and will it rain in Leeds?") == true)
        #expect(MobileCloudResearch.isUserTypedWeatherLocation("Leeds salary 41250", inUserPrompt: "Anything in my mail, and will it rain in Leeds?") == false)
        #expect(MobileCloudResearch.isUserTypedWeatherLocation("Leeds, salary 41250", inUserPrompt: "Anything in my mail, and will it rain in Leeds?") == false)
        #expect(MobileCloudResearch.isUserTypedWeatherLocation("Tokyo", inUserPrompt: "Anything in my mail, and will it rain in Leeds?") == false)
        #expect(MobileCloudResearch.isUserTypedWeatherLocation("Salary 41250", inUserPrompt: "Anything in my mail?") == false)

        final class MailAndWeatherModel: DirectAiGateway, @unchecked Sendable {
            @Locked var scenario = "leeds_exempt"
            @Locked var step = 0
            @Locked var weatherRequests: [String] = []
            @Locked var seenToolMessagesOnFinalStep: [String] = []

            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "fp" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { Wave4ReviewAndParityTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }

            func streamChatStep(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition], billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> DirectModelStepResult {
                step += 1
                if step == 1 {
                    let mailTool = tools.first(where: { $0.name.contains("search_mail") })!
                    return DirectModelStepResult(text: "", toolCalls: [
                        DirectToolCall(id: "tc_mail", name: mailTool.name, argumentsJson: #"{"query":"inbox"}"#),
                    ])
                }
                if step == 2 {
                    let location = (scenario == "leeds_exempt") ? "Leeds" : "Tokyo"
                    return DirectModelStepResult(text: "", toolCalls: [
                        DirectToolCall(id: "tc_wx", name: "weather_check", argumentsJson: #"{"location":"\#(location)","tomorrow":false}"#),
                    ])
                }
                let toolTurns = messages.filter { $0.role == "tool" }.map(\.content)
                seenToolMessagesOnFinalStep = toolTurns
                let hasMail = toolTurns.contains(where: { $0.contains("Board meeting at 3pm") })
                let hasTokyoWeather = toolTurns.contains(where: { $0.contains("Tokyo") && $0.contains("18°C") })
                let hasLeedsWeather = toolTurns.contains(where: { $0.contains("Leeds") && $0.contains("12°C") })
                let wasDeclined = toolTurns.contains(where: { $0.contains("The user declined this external request") })

                let reply: String
                if hasMail && hasLeedsWeather {
                    reply = "You have an email about the Board meeting at 3pm. In Leeds it looks like light showers around 12°C [[cite:c1]]."
                } else if hasMail && hasTokyoWeather {
                    reply = "You have an email about the Board meeting at 3pm, and Tokyo is sunny at 18°C [[cite:c1]]."
                } else if hasMail && wasDeclined {
                    reply = "You have an email about the Board meeting at 3pm. I skipped the external weather lookup as you declined it."
                } else {
                    reply = "Unexpected state."
                }
                await onDelta(reply)
                return DirectModelStepResult(text: reply, toolCalls: [])
            }

            func fetchOpenMeteoWeather(locationQuery: String?, approxLat: Double?, approxLon: Double?, tomorrow: Bool) async -> MobileWeatherForecast? {
                let loc = locationQuery ?? "Current"
                weatherRequests.append(loc)
                let temp = loc.lowercased().contains("tokyo") ? 18 : 12
                return MobileWeatherForecast(
                    location: loc,
                    dateLabel: "Today",
                    tempRangeC: "\(temp)°C",
                    summary: temp == 18 ? "Dry and sunny" : "Light showers",
                    hourly: [MobileWeatherSlot(time: "13:00", tempC: temp, rainPct: temp == 18 ? 5 : 65, icon: temp == 18 ? "sun" : "rain")]
                )
            }
        }

        final class InboxStub: CloudConnectorGateway, @unchecked Sendable {
            func listConnectors(syncUrl: String, licenceToken: String) async throws -> [CloudConnector] {
                [CloudConnector(connectorId: "m365", providerKind: "microsoft_365", displayName: "Microsoft 365", enabled: true, hasSecret: true)]
            }
            func invokeTool(syncUrl: String, licenceToken: String, connectorId: String, toolName: String, args: [String: JSONValue], conversationId: String?) async throws -> CloudConnectorInvokeOutcome {
                .completed(CloudConnectorResult(toolName: toolName, content: "Subject: Board meeting at 3pm. Note: colleague flying from Tokyo.", zdrRequired: false))
            }
        }

        func makeStore(_ direct: MailAndWeatherModel) -> AppStore {
            let defaults = UserDefaults(suiteName: "w4.f6.\(UUID().uuidString)")!
            defaults.set(true, forKey: "hasRun")
            return AppStore(
                vault: MemVault(cloud: CloudAccountVault(licenceToken: Self.fakeLicence(plan: "pro"), planId: "pro", planName: "Pro", cloudWebSearchEnabled: true)),
                defaults: defaults,
                appVersion: "1.1.0",
                directAi: direct,
                cloudConnectorApi: InboxStub(),
                cloudCache: MemCache()
            )
        }

        // Case A: User-typed "Leeds" in current prompt -> runs BOTH mail AND Leeds weather with ZERO confirmation pause!
        let directA = MailAndWeatherModel()
        directA.scenario = "leeds_exempt"
        let storeA = makeStore(directA)
        storeA.chat.draft = "Anything in my mail, and will it rain in Leeds?"
        await storeA.send()
        let convA = try #require(storeA.chat.id)
        #expect(storeA.pendingExternalToolApprovals(for: convA).isEmpty)
        #expect(directA.weatherRequests == ["Leeds"])
        let replyA = try #require(storeA.chat.messages.last(where: { $0.role == "assistant" }))
        #expect(replyA.content.contains("Board meeting at 3pm"))
        #expect(replyA.content.contains("Leeds"))

        // Case B: Unrequested "Tokyo" triggered by email -> pauses -> APPROVE resumes model loop -> answers BOTH mail AND Tokyo weather!
        let directB = MailAndWeatherModel()
        directB.scenario = "tokyo_approve"
        let storeB = makeStore(directB)
        storeB.chat.draft = "Anything in my mail?"
        await storeB.send()
        let convB = try #require(storeB.chat.id)
        #expect(directB.weatherRequests.isEmpty)
        #expect(storeB.hasPendingExternalContinuation(for: convB) == true)
        let cardB = try #require(storeB.pendingExternalToolApprovals(for: convB).first)
        #expect(cardB.kind == .weatherCheck)
        #expect(cardB.location == "Tokyo")

        await storeB.resolveExternalToolApproval(cardB, approve: true)
        #expect(directB.weatherRequests == ["Tokyo"])
        #expect(storeB.hasPendingExternalContinuation(for: convB) == false)
        let replyB = try #require(storeB.chat.messages.last(where: { $0.role == "assistant" }))
        #expect(replyB.content.contains("Board meeting at 3pm"))
        #expect(replyB.content.contains("Tokyo"))
        #expect(replyB.content.contains("18°C"))

        // Case C: Unrequested "Tokyo" triggered by email -> pauses -> DECLINE makes ZERO weather calls AND resumes model loop -> STILL answers the mail part!
        let directC = MailAndWeatherModel()
        directC.scenario = "tokyo_decline"
        let storeC = makeStore(directC)
        storeC.chat.draft = "Anything in my mail?"
        await storeC.send()
        let convC = try #require(storeC.chat.id)
        let cardC = try #require(storeC.pendingExternalToolApprovals(for: convC).first)

        await storeC.resolveExternalToolApproval(cardC, approve: false)
        #expect(directC.weatherRequests.isEmpty)
        #expect(storeC.hasPendingExternalContinuation(for: convC) == false)
        let replyC = try #require(storeC.chat.messages.last(where: { $0.role == "assistant" }))
        #expect(replyC.content.contains("Board meeting at 3pm"))
        #expect(!replyC.content.hasPrefix("Denied external request"))
    }

    // MARK: - Item 7 & #88: Calm Domain Citations, Stray Space Fix, Tables, Bento Gallery, Safe Place Photos & `data:image` Stripping

    @Test("Item 7 & #88: Adjacent citations collapse into one domain pill AFTER punctuation, stripped markers leave zero stray ' .', tables switch cleanly at 3+ columns, and bento collage + lightbox are wired")
    func citationsSpacingTablesAndBentoCollage() throws {
        let cites = [
            Citation(id: "c1", title: "Alnwick Castle Dogs", locator: "https://www.alnwickcastle.com/visit/dogs"),
            Citation(id: "c2", title: "Visit Northumberland", locator: "https://visitnorthumberland.com/alnwick"),
            Citation(id: "c3", title: "Alnwick Garden", locator: "https://www.alnwickgarden.com/plan"),
        ]

        // 1. Adjacent markers before full stop -> collapsed into ONE pill cleanly AFTER the full stop!
        let segs = MarkdownBlock.inlineSegments("Dogs on leads are welcome in the grounds [[cite:c1]] [[cite:c2]].", citations: cites)
        #expect(segs.count == 2)
        if case .text(let prose) = segs[0] {
            #expect(prose == "Dogs on leads are welcome in the grounds.")
            #expect(!prose.contains(" ."))
        } else {
            Issue.record("Expected prose segment first")
        }
        if case .citationGroup(let group) = segs[1] {
            #expect(group.pillLabel == "alnwickcastle.com +1")
            #expect(group.citations.count == 2)
        } else {
            Issue.record("Expected collapsed citation group second")
        }

        // 2. Stripped markers / inline links NEVER leave stray " ." before punctuation, while preserving inline code!
        let cleaned = String(MarkdownBlock.inline("Dogs are welcome [[cite:c1]] . See `foo .bar` now [[cite:c99]] , thanks!").characters)
        #expect(cleaned == "Dogs are welcome. See foo .bar now, thanks!")

        // 3. Table layout modes: <= 2 columns fit compact viewport width; 3+ columns render as stacked cards!
        #expect(MarkdownTableLayout.style(columnCount: 1) == .compactColumns)
        #expect(MarkdownTableLayout.style(columnCount: 2) == .compactColumns)
        #expect(MarkdownTableLayout.style(columnCount: 3) == .stackedCards)
        #expect(MarkdownTableLayout.style(columnCount: 4) == .stackedCards)

        // 4. GalleryCardData accepts up to 6 validated Wikimedia HTTPS photos and rejects non-Wikimedia or data:image URLs!
        let galleryJson = """
        {"title":"Alnwick Castle","images":[
          {"url":"https://upload.wikimedia.org/a.jpg","alt":"Hero"},
          {"url":"https://upload.wikimedia.org/b.jpg","alt":"Side 1"},
          {"url":"https://upload.wikimedia.org/c.jpg","alt":"Side 2"},
          {"url":"https://upload.wikimedia.org/d.jpg","alt":"Extra 1"},
          {"url":"https://upload.wikimedia.org/e.jpg","alt":"Extra 2"},
          {"url":"data:image/jpeg;base64,AAAA","alt":"Blocked inline"},
          {"url":"https://evil.example/x.jpg","alt":"Blocked host"}
        ]}
        """
        let parsedGallery = try #require(GalleryCardData.parse(galleryJson))
        #expect(parsedGallery.images.count == 5)
        #expect(parsedGallery.images.allSatisfy { $0.url.host == "upload.wikimedia.org" })

        // 5. Verify MessageView.swift wires bento split collage, +N badge, lightbox, stacked cards, and Sources pill (no horizontal ScrollView clipping on tables)
        let iosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let msgViewSrc = try String(contentsOf: iosRoot.appending(path: "Teyrin/MessageView.swift"), encoding: .utf8)
        #expect(msgViewSrc.contains("SourcesPillButton"))
        #expect(msgViewSrc.contains("SourcesSheetView"))
        #expect(msgViewSrc.contains("BentoSplitLayout"))
        #expect(msgViewSrc.contains("GalleryLightboxSheet"))
        #expect(msgViewSrc.contains("stackedCardsTable"))
        #expect(msgViewSrc.contains("compactTwoColumnTable"))
        #expect(msgViewSrc.contains("CitationPillRenderer"))
    }

    @Test("Item 7 & #88: Safe Wikimedia place photos attach for public attractions ('Alnwick castle', 'Beamish', 'Gibside'), stay strictly blocked in Google/Incognito/tainted/sensitive chats, and legacy data:image is stripped before ANY model request")
    @MainActor
    func safePlacePhotosAndLegacyDataImageStripping() async throws {
        // 1. Place subject extraction: public attractions vs blocked private/sensitive prompts
        #expect(MobileCloudResearch.extractSafePublicPlaceSubject(from: "Can dogs go to Alnwick castle?") == "Alnwick Castle")
        #expect(MobileCloudResearch.extractSafePublicPlaceSubject(from: "Is Beamish worth visiting in the rain?") == "Beamish Museum")
        #expect(MobileCloudResearch.extractSafePublicPlaceSubject(from: "Are dogs welcome at Gibside today?") == "Gibside")
        #expect(MobileCloudResearch.extractSafePublicPlaceSubject(from: "My solicitor near Alnwick castle for divorce") == nil)
        #expect(MobileCloudResearch.extractSafePublicPlaceSubject(from: "Check my payroll email about Gibside") == nil)
        #expect(MobileCloudResearch.extractSafePublicPlaceSubject(from: "14 High Street DH8 5AA") == nil)
        #expect(MobileCloudResearch.extractSafePublicPlaceSubject(from: "Visit my mum's house in Alnwick") == nil)

        // 2. Legacy data:image stripping across standalone history AND all provider wire bodies (Teyrin/OpenAI, Anthropic, Google)
        let fakeB64 = String(repeating: "A", count: 120)
        let legacyMsg = """
        ```teyrin-gallery
        {"title":"Gibside","images":[{"url":"https://upload.wikimedia.org/gibside.jpg","alt":"Gibside","thumbDataUrl":"data:image/jpeg;base64,\(fakeB64)"}]}
        ```

        Gibside welcomes dogs on leads.
        """
        let stripped = MobileCloudResearch.stripLegacyInlineImageData(from: legacyMsg)
        #expect(!stripped.contains("data:image"))
        #expect(!stripped.contains("thumbDataUrl"))
        #expect(stripped.contains("https://upload.wikimedia.org/gibside.jpg"))
        #expect(stripped.contains("Gibside welcomes dogs on leads."))

        for provider in ["teyrin", "openai", "anthropic", "google"] {
            let body = URLSessionDirectAiClient.buildChatRequestBody(
                providerId: provider,
                modelId: "test-model",
                messages: [DirectChatTurn(role: "assistant", content: legacyMsg), DirectChatTurn(role: "user", content: "What about parking?")],
                systemPrompt: nil,
                tools: []
            )
            let jsonText = String(data: try JSONSerialization.data(withJSONObject: body), encoding: .utf8) ?? ""
            #expect(!jsonText.contains("data:image"), "Provider \(provider) request must contain ZERO data:image")
            #expect(!jsonText.contains("thumbDataUrl"))
        }

        // 3. End-to-end standalone Cloud Chat place photos: attaches on public attraction, BLOCKED in Incognito & Google-isolated & tainted chats!
        final class PlacePhotoDirectStub: DirectAiGateway, @unchecked Sendable {
            @Locked var photoQueries: [String] = []
            @Locked var receivedMessageBodies: [String] = []

            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "fp" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { Wave4ReviewAndParityTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }

            func streamChatStep(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition], billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> DirectModelStepResult {
                receivedMessageBodies.append(messages.map(\.content).joined(separator: "\n"))
                return DirectModelStepResult(text: "Dogs on leads are welcome in the castle grounds, though not inside the State Rooms.", toolCalls: [])
            }

            func fetchWikimediaPlacePhotos(subject: String) async -> [CloudSearchImageItem] {
                photoQueries.append(subject)
                return [
                    CloudSearchImageItem(url: "https://upload.wikimedia.org/wikipedia/commons/alnwick1.jpg", alt: "Alnwick Castle", sourceTitle: "Alnwick Castle", sourceUrl: "https://en.wikipedia.org/wiki/Alnwick_Castle", attribution: "Wikipedia · Wikimedia Commons"),
                    CloudSearchImageItem(url: "https://upload.wikimedia.org/wikipedia/commons/alnwick2.jpg", alt: "Alnwick Courtyard", sourceTitle: "Alnwick Castle", sourceUrl: "https://en.wikipedia.org/wiki/Alnwick_Castle", attribution: "Wikipedia · Wikimedia Commons"),
                    CloudSearchImageItem(url: "https://upload.wikimedia.org/wikipedia/commons/alnwick3.jpg", alt: "Alnwick Keep", sourceTitle: "Alnwick Castle", sourceUrl: "https://en.wikipedia.org/wiki/Alnwick_Castle", attribution: "Wikipedia · Wikimedia Commons"),
                ]
            }
        }

        let direct = PlacePhotoDirectStub()
        let defaults = UserDefaults(suiteName: "w4.place.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let store = AppStore(
            vault: MemVault(cloud: CloudAccountVault(licenceToken: Self.fakeLicence(plan: "pro"), planId: "pro", planName: "Pro", cloudWebSearchEnabled: true)),
            defaults: defaults,
            appVersion: "1.1.0",
            directAi: direct,
            cloudCache: MemCache()
        )

        // Ordinary untainted chat -> attaches validated Wikimedia gallery fence (zero data:image)!
        store.chat.draft = "Can dogs go to Alnwick castle?"
        await store.send()
        #expect(direct.photoQueries == ["Alnwick Castle"])
        let reply = try #require(store.chat.messages.last(where: { $0.role == "assistant" }))
        #expect(reply.content.contains("```teyrin-gallery"))
        #expect(reply.content.contains("https://upload.wikimedia.org/wikipedia/commons/alnwick1.jpg"))
        #expect(!reply.content.contains("data:image"))

        // Follow-up in a chat containing legacy data:image -> ZERO data:image sent to AI model!
        store.chat.messages[store.chat.messages.count - 1].content = legacyMsg
        store.chat.draft = "Is there a cafe?"
        await store.send()
        #expect(direct.receivedMessageBodies.last?.contains("data:image") == false)

        // Incognito chat -> ZERO Wikimedia lookups and ZERO gallery attached!
        direct.photoQueries = []
        store.newChat(incognito: true)
        store.chat.draft = "Can dogs go to Alnwick castle?"
        await store.send()
        #expect(direct.photoQueries.isEmpty)
        #expect(store.chat.messages.last?.content.contains("teyrin-gallery") == false)

        // Google-isolated chat -> ZERO Wikimedia lookups and ZERO gallery attached!
        direct.photoQueries = []
        let isolatedVault = MemVault(cloud: CloudAccountVault(
            licenceToken: Self.fakeLicence(plan: "pro"),
            planId: "pro",
            planName: "Pro",
            cloudWebSearchEnabled: true,
            googleWorkspaceIsolatedConversationIds: ["conv_g_iso"]
        ))
        let gCache = MemCache()
        gCache.state.conversations = [ConversationSummary(id: "conv_g_iso", title: "Gmail", updatedAt: .now)]
        gCache.state.messagesById["conv_g_iso"] = [ChatMessage(id: "m1", role: "user", content: "Prior Gmail turn")]
        let gStore = AppStore(vault: isolatedVault, defaults: defaults, appVersion: "1.1.0", directAi: direct, cloudCache: gCache)
        gStore.selectedModel = "direct:teyrin:deepseek-v4.1-flash"
        gStore.open(try #require(gStore.conversations.first(where: { $0.id == "conv_g_iso" })))
        gStore.chat.draft = "Can dogs go to Alnwick castle?"
        await gStore.send()
        #expect(direct.photoQueries.isEmpty)
        #expect(gStore.chat.messages.last?.content.contains("teyrin-gallery") == false)

        // Private-connector-tainted chat -> ZERO Wikimedia lookups and ZERO gallery attached!
        direct.photoQueries = []
        let tCache = MemCache()
        tCache.state.conversations = [ConversationSummary(id: "conv_tainted", title: "Mail", updatedAt: .now)]
        tCache.state.messagesById["conv_tainted"] = [ChatMessage(id: "m1", role: "user", content: "Read mail")]
        tCache.state.conversationSecurityById["conv_tainted"] = ConversationSecurityState(hasUntrustedExternalContent: true, hasPrivateConnectorData: true)
        let tStore = AppStore(vault: MemVault(cloud: CloudAccountVault(licenceToken: Self.fakeLicence(plan: "pro"), planId: "pro", planName: "Pro", cloudWebSearchEnabled: true)), defaults: defaults, appVersion: "1.1.0", directAi: direct, cloudCache: tCache)
        tStore.open(try #require(tStore.conversations.first(where: { $0.id == "conv_tainted" })))
        tStore.chat.draft = "Can dogs go to Alnwick castle?"
        await tStore.send()
        #expect(direct.photoQueries.isEmpty)
        #expect(tStore.chat.messages.last?.content.contains("teyrin-gallery") == false)

        // 4. Wire check on URLSessionDirectAiClient.fetchWikimediaPlacePhotos (rejects SVG/maps/biographies, returns HTTPS Wikimedia URLs only)
        let fetchedPhotos = try await WireMockProtocol.withSession({ req, _ in
            let urlStr = req.url?.absoluteString ?? ""
            if urlStr.contains("list=search") {
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!,
                        Data(#"{"query":{"search":[{"title":"Alnwick Castle"}]}}"#.utf8))
            }
            if urlStr.contains("prop=pageimages") {
                let body = """
                {"query":{"pages":{"1":{
                  "title":"Alnwick Castle",
                  "description":"Castle in Northumberland, England",
                  "fullurl":"https://en.wikipedia.org/wiki/Alnwick_Castle",
                  "thumbnail":{"source":"https://upload.wikimedia.org/wikipedia/commons/thumb/a/a1/Alnwick_Castle.jpg/640px-Alnwick_Castle.jpg"},
                  "images":[
                    {"title":"File:Alnwick_Castle_Locator_Map.svg"},
                    {"title":"File:Alnwick_Castle_Courtyard.jpg"}
                  ]
                }}}}
                """
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
            }
            if urlStr.contains("prop=imageinfo") {
                let body = """
                {"query":{"pages":{"2":{
                  "title":"File:Alnwick_Castle_Courtyard.jpg",
                  "imageinfo":[{"mime":"image/jpeg","width":800,"height":600,"thumburl":"https://upload.wikimedia.org/wikipedia/commons/thumb/b/b2/Alnwick_Castle_Courtyard.jpg/640px-Alnwick_Castle_Courtyard.jpg"}]
                }}}}
                """
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
            }
            throw PlainError("Unexpected wiki URL \(urlStr)")
        }) { session -> [CloudSearchImageItem] in
            let client = URLSessionDirectAiClient(session: session)
            return await client.fetchWikimediaPlacePhotos(subject: "Alnwick Castle")
        }
        #expect(fetchedPhotos.count == 2)
        #expect(fetchedPhotos.allSatisfy { $0.url.hasPrefix("https://upload.wikimedia.org/") })
        #expect(fetchedPhotos.allSatisfy { !$0.url.lowercased().hasSuffix(".svg") })
    }

    // MARK: - Verifier Audit Regressions (#99): Post-Verify Recovery Key Secret Sync & Guard-Failure Continuation Cleanup

    @Test("Verifier #99: Post-verify Recovery Key creation (restore without Recovery Key & setCloudSyncEnabled(true) on Apple plan) flags needsStoreAccountSecretSync, and early guard failures cleanly resume continuations without orphaning")
    @MainActor
    func postVerifyRecoveryKeySyncAndNonOrphanedGuardContinuations() async throws {
        final class TransferRestoreDirect: DirectAiGateway, @unchecked Sendable {
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "fp" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { Wave4ReviewAndParityTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }

            func restoreApplePurchases(
                billingUrl: String,
                signedTransactions: [String],
                deviceId: String,
                deviceName: String,
                consumptionConsent: Bool,
                appAccountToken: String?,
                accountSecret: String?,
                transferCode: String?,
                reclaimDevice: Bool
            ) async throws -> StorePurchaseVerificationResult {
                StorePurchaseVerificationResult(
                    licence: Wave4ReviewAndParityTests.fakeLicence(plan: "pro", deviceId: deviceId),
                    planId: "pro",
                    planName: "Pro",
                    paidThrough: 2_000_000_000_000,
                    productId: MobileStoreCatalog.skuPro
                )
            }
        }

        final class StubSyncApi: CloudSyncNetworkAPI, @unchecked Sendable {
            func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
                SyncPullResult(nextCursor: sinceCursor, records: [])
            }
            func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: [SyncPlaintextRecord]) async throws -> SyncPushResult {
                SyncPushResult(accepted: records.count, cursor: 1, skippedIds: [])
            }
            func migrateCloudOwner(baseUrl: String, licenceToken: String, currentOwnerId: String, targetOwnerId: String) async throws -> CloudOwnerMigrationResult {
                CloudOwnerMigrationResult(ok: true)
            }
        }

        // 1A. Restoring via transfer code on a fresh device (recoveryKey == nil) generates a new Recovery Key
        // post-verify AND sets needsStoreAccountSecretSync = true so TeyrinApp rotates billing's secret immediately!
        let defaults1 = UserDefaults(suiteName: "w4.v99.restore.\(UUID().uuidString)")!
        defaults1.set(true, forKey: "hasRun")
        let vault1 = MemVault(cloud: CloudAccountVault(deviceId: "iphone-transfer", recoveryKey: nil))
        let store1 = AppStore(vault: vault1, defaults: defaults1, appVersion: "1.1.0", directAi: TransferRestoreDirect(), cloudSyncApi: StubSyncApi(), cloudCache: MemCache())
        await store1.restoreAppleStorePurchases(signedTransactions: ["jws.tx"], transferCode: "XFER1234")
        #expect(vault1.cloud.recoveryKey != nil)
        #expect(store1.needsStoreAccountSecretSync == true)

        // 1B. Enabling Cloud Sync on an Apple-subscribed device without a Recovery Key generates a key
        // AND sets needsStoreAccountSecretSync = true!
        let defaults2 = UserDefaults(suiteName: "w4.v99.sync.\(UUID().uuidString)")!
        defaults2.set(true, forKey: "hasRun")
        let vault2 = MemVault(cloud: CloudAccountVault(
            deviceId: "iphone-apple-presync",
            licenceToken: Self.fakeLicence(plan: "pro"),
            planId: "pro",
            planName: "Pro",
            recoveryKey: nil,
            syncEnabled: false,
            storeSubscriptionOrigin: "apple"
        ))
        let store2 = AppStore(vault: vault2, defaults: defaults2, appVersion: "1.1.0", directAi: TransferRestoreDirect(), cloudSyncApi: StubSyncApi(), cloudCache: MemCache())
        await store2.setCloudSyncEnabled(true)
        #expect(vault2.cloud.recoveryKey != nil)
        #expect(store2.needsStoreAccountSecretSync == true)

        // 2. Early guard failure in resolveExternalToolApproval (.generateImage when plan downgraded mid-pause)
        // MUST route through commitToContinuationOrFallback, clearing the continuation and finishing the model reply!
        final class ImagePauseDirect: DirectAiGateway, @unchecked Sendable {
            @Locked var step = 0
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "fp" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { Wave4ReviewAndParityTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }

            func streamChatStep(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition], billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> DirectModelStepResult {
                step += 1
                if step == 1 {
                    return DirectModelStepResult(text: "", toolCalls: [
                        DirectToolCall(id: "tc_img_guard", name: "generate_image", argumentsJson: #"{"prompt":"sunny castle"}"#),
                    ])
                }
                let sawUnavailable = messages.contains(where: { $0.role == "tool" && $0.content.contains("Image generation is unavailable") })
                let text = sawUnavailable
                    ? "Your mail summary is ready; image generation was unavailable on the current plan."
                    : "Unexpected"
                await onDelta(text)
                return DirectModelStepResult(text: text, toolCalls: [])
            }
        }

        let defaults3 = UserDefaults(suiteName: "w4.v99.guard.\(UUID().uuidString)")!
        defaults3.set(true, forKey: "hasRun")
        let vault3 = MemVault(cloud: CloudAccountVault(
            licenceToken: Self.fakeLicence(plan: "pro"),
            planId: "pro",
            planName: "Pro",
            cloudWebSearchEnabled: true
        ))
        let cache3 = MemCache()
        cache3.state.conversations = [ConversationSummary(id: "conv_img_guard", title: "Mail", updatedAt: .now)]
        cache3.state.messagesById["conv_img_guard"] = [ChatMessage(id: "m1", role: "user", content: "Mail read")]
        cache3.state.conversationSecurityById["conv_img_guard"] = ConversationSecurityState(hasUntrustedExternalContent: true, hasPrivateConnectorData: true)
        let store3 = AppStore(vault: vault3, defaults: defaults3, appVersion: "1.1.0", directAi: ImagePauseDirect(), cloudSyncApi: StubSyncApi(), cloudCache: cache3)
        store3.selectedModel = "direct:teyrin:nemotron-3.5-lightning-free"
        store3.open(try #require(store3.conversations.first(where: { $0.id == "conv_img_guard" })))
        store3.chat.draft = "Draw a sunny castle"
        await store3.send()
        let imgCard = try #require(store3.pendingExternalToolApprovals(for: "conv_img_guard").first)
        #expect(store3.hasPendingExternalContinuation(for: "conv_img_guard") == true)

        // Downgrade plan to sync-only before tapping Approve -> triggers .generateImage early guard
        // while keeping the active free-tier model token valid so the continuation resumes cleanly!
        vault3.cloud.planId = "cloud_sync"

        await store3.resolveExternalToolApproval(imgCard, approve: true)
        #expect(store3.hasPendingExternalContinuation(for: "conv_img_guard") == false)
        let finished = try #require(store3.chat.messages.last(where: { $0.role == "assistant" }))
        #expect(finished.content.contains("Your mail summary is ready"))
    }
}
