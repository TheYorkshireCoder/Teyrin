import Foundation
import Testing
@testable import TeyrinCore

@Suite("Cloud Sync, Opt-In Key Vault, Standalone Chat & Location")
struct CloudSyncAndDirectAiTests {
    @MainActor
    private static func waitUntil(
        timeoutMs: Int = 3_000,
        pollMs: Int = 10,
        _ condition: () -> Bool
    ) async {
        let deadline = ContinuousClock.now + .milliseconds(timeoutMs)
        while !condition() && ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(pollMs))
        }
    }

    @Test("CloudSyncCrypto matches exact TypeScript HKDF, HMAC and AES-256-GCM cross-platform vectors")
    func crossPlatformCryptoVectors() throws {
        let canonicalKey =
            "TEYRIN-SYNC-00112233-44556677-8899AABB-CCDDEEFF-01234567-89ABCDEF-FEDCBA98-76543210-77F1"
        let keys = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: canonicalKey)

        #expect(keys.namespaceId == "044ac89b74ec212334d5e1f9b4f44968fbeeee43")
        #expect(keys.encryptionKeyHex == "61de57c48e1d259774d74736663f53f3885b6575835dfe4fddfb1572250d9253")
        #expect(keys.keyVaultEncryptionKeyHex == "62f9e29cbc5e015d13076ee22001a83ae9a55dcc6386c977bb8a348dc599ba05")

        let convJson = #"{"ciphertextBase64":"fRSnmbwBV5OlXQdFZsHYj0aO/MSH/Li9MPjbDHlbYLBuGo9vGbO5Hcn2//FU5raUR/wZiNUp4cHqhXPlcM1PFLib7b68l7mUPKR/VFm8fkYWvy061rOSG+0YTRvSmhgqKC1z1pCQmFjD6pi9WCGfWn6ViHzs6Dii4uXNKtPr2nHxRXvTrTVgyGVz5y2kd+SQUO3FSHxafhg6qE0zASGFcb+BSKcGqkqfamh8mIevMmjLMQlMQMeSRnYi/7QI7X/AxFU0BINojw==","id":"conv_vec_1","ivBase64":"5LhjKHxh+oWaynjx","kind":"conversation_delta","namespaceId":"044ac89b74ec212334d5e1f9b4f44968fbeeee43","revision":1,"schemaVersion":1,"tagBase64":"NzdRuVmLCATwvgeTUe60DA==","updatedAt":"2026-12-27T16:00:00.000Z"}"#
        let convEnv = try JSONDecoder().decode(EncryptedSyncEnvelope.self, from: Data(convJson.utf8))
        let convPlain = try CloudSyncCrypto.decryptSyncRecord(keys: keys, envelope: convEnv)
        #expect(convPlain.id == "conv_vec_1")
        #expect(convPlain.payload["title"]?.string == "Cross-platform")

        let vaultJson = #"{"ciphertextBase64":"+cK4/l9esVMSuJg949GhaBrOvy+iGXS7uUUGhd1jeitLb5SKRMuLTbH/R6A8KhrqcXo91c+IceJDb0ANS8XPnGAHrtgWCdxrdC9T9M6/rSNv+P4BnALLW3M4WkvF9cDV6sfJSXRCHvmVRYhpsjZ0PZqLcieScfbfyNYmV0D6Sgzq2GMpgu00c4G5lrhVLYo8rmXHUoV5z7GhFfHBzu0xG0IT1E2MNKyy760vgiooZm+Ovg9BnJhuoWTSePCFppr1jSnY94e36eIlLSke13Z6RoxNGpH+O1BotsF1dt2hg7WROpn26epedAbEhS2u9SyZIbZFAqnV","id":"provider_key_mistral","ivBase64":"isc38rq5+SYWbpxm","kind":"provider_key_vault","namespaceId":"044ac89b74ec212334d5e1f9b4f44968fbeeee43","revision":1,"schemaVersion":1,"tagBase64":"A1ZAjPZu13Axzuy+wo4c6A==","updatedAt":"2026-12-27T16:00:00.000Z"}"#
        let vaultEnv = try JSONDecoder().decode(EncryptedSyncEnvelope.self, from: Data(vaultJson.utf8))
        let vaultPlain = try CloudSyncCrypto.decryptSyncRecord(keys: keys, envelope: vaultEnv)
        #expect(vaultPlain.id == "provider_key_mistral")
        #expect(vaultPlain.payload["providerId"]?.string == "mistral")
        #expect(vaultPlain.payload["apiKey"]?.string == "test_mistral_key_0123456789abcdef")

        // Domain separation: swapping keyVaultEncryptionKey with ordinary encryptionKey fails.
        let swapped = DerivedSyncKeys(
            encryptionKey: keys.encryptionKey,
            keyVaultEncryptionKey: keys.encryptionKey,
            namespaceId: keys.namespaceId
        )
        #expect(throws: Error.self) {
            _ = try CloudSyncCrypto.decryptSyncRecord(keys: swapped, envelope: vaultEnv)
        }

        // Typo in recovery key caught immediately.
        let typoKey = String(canonicalKey.dropLast()) + "0"
        #expect(throws: Error.self) {
            _ = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: typoKey)
        }
    }

    @Test("DirectAiClient parses OpenAI, Anthropic and Gemini SSE deltas and rounds approximate location")
    func sseAndLocationHelpers() {
        #expect(
            URLSessionDirectAiClient.parseSseDelta(
                providerId: "teyrin",
                jsonLine: #"{"choices":[{"delta":{"content":"Hello"}}]}"#
            ) == "Hello"
        )
        #expect(
            URLSessionDirectAiClient.parseSseDelta(
                providerId: "anthropic",
                jsonLine: #"{"type":"content_block_delta","delta":{"type":"text_delta","text":" Claude"}}"#
            ) == " Claude"
        )
        #expect(
            URLSessionDirectAiClient.parseSseDelta(
                providerId: "google",
                jsonLine: #"{"candidates":[{"content":{"parts":[{"text":"Yorkshire"}]}}]}"#
            ) == "Yorkshire"
        )
        #expect(ApproximateLocation.roundToApproxKm(53.800755) == 53.80)
        #expect(ApproximateLocation.roundToApproxKm(-1.549077) == -1.55)
        let loc = ApproximateLocation(placeLabel: "Leeds, UK", roundedLat: 53.80, roundedLon: -1.55)
        #expect(loc.promptContextLine == "User's approximate current location: Leeds, UK (approx. 53.80, -1.55).")
    }

    @Test("Standalone iOS Cloud Chat streams reply with zero computers paired and honours opt-in location & key sync")
    @MainActor
    func standaloneChatAndDirectSync() async throws {
        final class FakeVault: CredentialStore, @unchecked Sendable {
            var creds: Credentials?
            var cloud = CloudAccountVault()
            func load() -> Credentials? { creds }
            func save(_ credentials: Credentials) throws { creds = credentials }
            func clear() { creds = nil }
            func loadCloudAccount() -> CloudAccountVault { cloud }
            func saveCloudAccount(_ account: CloudAccountVault) throws { cloud = account }
            func clearCloudAccount() { cloud = CloudAccountVault() }
        }

        final class FakeDirectAi: DirectAiGateway, @unchecked Sendable {
            var lastSystemPrompt: String?
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "teyrinf1.fake.sig" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String {
                let raw = #"{"subscriptionId":"sub_1","deviceId":"dev-1","plan":"professional","paidThrough":2000000000000,"expiresAt":2000000000000}"#
                let encoded = Data(raw.utf8).base64EncodedString()
                    .replacingOccurrences(of: "+", with: "-")
                    .replacingOccurrences(of: "/", with: "_")
                    .replacingOccurrences(of: "=", with: "")
                return "teyrin1.\(encoded).sig"
            }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(
                providerId: String,
                modelId: String,
                messages: [DirectChatTurn],
                systemPrompt: String?,
                billingUrl: String,
                authToken: String,
                onDelta: @escaping @Sendable (String) async -> Void
            ) async throws -> String {
                lastSystemPrompt = systemPrompt
                await onDelta("Hello from iPhone Cloud Chat")
                return "Hello from iPhone Cloud Chat"
            }
        }

        final class FakeSync: CloudSyncNetworkAPI, @unchecked Sendable {
            let records: [SyncPlaintextRecord]
            init(records: [SyncPlaintextRecord]) { self.records = records }
            func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
                SyncPullResult(nextCursor: 4, records: sinceCursor == 0 ? records : [])
            }
            func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: [SyncPlaintextRecord]) async throws -> SyncPushResult {
                SyncPushResult(accepted: records.count, cursor: 5, skippedIds: [])
            }
            func migrateCloudOwner(baseUrl: String, licenceToken: String, currentOwnerId: String, targetOwnerId: String) async throws -> CloudOwnerMigrationResult {
                CloudOwnerMigrationResult(ok: true)
            }
        }

        let syntheticKey = ["test", "mistral", "ios", "0123456789abcdef"].joined(separator: "_")
        let vault = FakeVault()
        let directAi = FakeDirectAi()
        let syncApi = FakeSync(records: [
            SyncPlaintextRecord(
                id: "conv_from_mac",
                kind: "conversation_delta",
                payload: [
                    "title": .string("Mac chat"),
                    "messages": .array([
                        .object(["role": .string("user"), "content": .string("Synced hello")]),
                    ]),
                ],
                revision: 1,
                updatedAt: "2026-12-27T16:15:00Z"
            ),
            SyncPlaintextRecord(
                id: "provider_key_mistral",
                kind: "provider_key_vault",
                payload: [
                    "schemaVersion": .number(1),
                    "providerId": .string("mistral"),
                    "apiKey": .string(syntheticKey),
                    "updatedAt": .string("2026-12-27T16:15:00Z"),
                ],
                revision: 1,
                updatedAt: "2026-12-27T16:15:00Z"
            ),
        ])

        let suiteName = "teyrin.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.set(true, forKey: "hasRun")
        let store = AppStore(
            vault: vault,
            defaults: defaults,
            appVersion: "1.1.0",
            directAi: directAi,
            cloudSyncApi: syncApi
        )
        store.locationProvider = {
            ApproximateLocation(placeLabel: "Leeds, UK", roundedLat: 53.80, roundedLon: -1.55)
        }

        // 1. Start Free Starter standalone -> enters .standalone phase & streams reply!
        await store.startFreeStarter()
        #expect(store.phase == .standalone)
        #expect(store.freeStarterEnabled == true)
        #expect(store.locationSharingEnabled == false)

        store.chat.draft = "Quick question"
        await store.send()
        #expect(store.chat.messages.last?.content == "Hello from iPhone Cloud Chat")
        #expect(!(directAi.lastSystemPrompt ?? "").contains("Leeds"))

        // 2. Opt IN to location -> approximate city location attached!
        store.locationSharingEnabled = true
        store.chat.draft = "Weather here?"
        await store.send()
        #expect((directAi.lastSystemPrompt ?? "").contains("Leeds, UK"))

        // 3. Activate plan & connect Cloud Sync -> pulls chat, ignores key until opt-in!
        await store.activateCloudPlan("AAAA-BBBB-CCCC-DDDD-EEEE")
        await store.connectCloudSyncVault(CloudSyncCrypto.generateRecoveryKey())
        #expect(store.conversations.contains(where: { $0.id == "conv_from_mac" }))
        #expect(store.configuredDirectProviders.isEmpty)

        // 4. Opt IN to provider key sync -> imports Mistral key securely into Keychain vault!
        await store.setCloudSyncProviderKeys(true)
        #expect(store.configuredDirectProviders == ["mistral"])
        #expect(vault.loadCloudAccount().providerApiKeys["mistral"]?.apiKey == syntheticKey)
    }

    @Test("P0-1 iOS direct phone chat retains attachments and draft without calling provider for text, photo, PDF, mixed and cancel")
    @MainActor
    func p0AttachmentDropPrevention() async throws {
        final class FakeVault: CredentialStore, @unchecked Sendable {
            var creds: Credentials?
            var cloud = CloudAccountVault()
            func load() -> Credentials? { creds }
            func save(_ credentials: Credentials) throws { creds = credentials }
            func clear() { creds = nil }
            func loadCloudAccount() -> CloudAccountVault { cloud }
            func saveCloudAccount(_ account: CloudAccountVault) throws { cloud = account }
            func clearCloudAccount() { cloud = CloudAccountVault() }
        }
        final class CountingDirectAi: DirectAiGateway, @unchecked Sendable {
            var calls = 0
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "teyrinf1.fake.sig" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { "" }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(
                providerId: String,
                modelId: String,
                messages: [DirectChatTurn],
                systemPrompt: String?,
                billingUrl: String,
                authToken: String,
                onDelta: @escaping @Sendable (String) async -> Void
            ) async throws -> String {
                calls += 1
                try await Task.sleep(for: .seconds(5))
                return "ok"
            }
        }

        let vault = FakeVault()
        let directAi = CountingDirectAi()
        let defaults = UserDefaults(suiteName: "teyrin.test.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let store = AppStore(
            vault: vault,
            defaults: defaults,
            appVersion: "1.1.0",
            directAi: directAi,
            cloudCache: InMemoryCloudCacheStore()
        )
        await store.startFreeStarter()

        let cases: [(TeyrinCore.Attachment, String, String)] = [
            (TeyrinCore.Attachment(fileName: "archive.bin", mimeType: "application/octet-stream", data: Data([0x00, 0x01, 0x02, 0x03])), "", "cannot read"),
            (TeyrinCore.Attachment(fileName: "photo.jpg", mimeType: "image/jpeg", data: Data([0xFF, 0xD8, 0xFF])), "", "vision-capable model"),
            (TeyrinCore.Attachment(fileName: "corrupt.pdf", mimeType: "application/pdf", data: Data("%PDF-broken".utf8)), "", "Could not open PDF"),
            (TeyrinCore.Attachment(fileName: "installer.dmg", mimeType: "application/x-apple-diskimage", data: Data("BIN".utf8)), "Inspect this file please", "cannot read"),
        ]

        for (att, draft, expectedFragment) in cases {
            store.chat.attachments = [att]
            store.chat.draft = draft
            await store.send()
            #expect(directAi.calls == 0)
            #expect(store.chat.attachments.count == 1)
            #expect(store.chat.attachments.first?.fileName == att.fileName)
            #expect(store.chat.draft == draft)
            #expect(store.chat.messages.isEmpty)
            #expect((store.notice ?? "").contains(expectedFragment))
            store.notice = nil
        }

        // Cancel mid-send cleanly resets activeRunId & removes blank assistant stub.
        store.chat.attachments = []
        store.chat.draft = "Text only prompt"
        let sendTask = Task { await store.send() }
        await Self.waitUntil { store.chat.isSending && store.chat.activeRunId != nil }
        await store.stop()
        await sendTask.value
        #expect(store.chat.activeRunId == nil)
        #expect(store.chat.isSending == false)
        #expect(store.chat.messages.count == 1)
        #expect(store.chat.messages.first?.role == "user")
    }

    @Test("P0-2 P1-4 P1-5 P1-6 P1-7 iOS cold-start offline persistence, full sync parity, key sync & removal scopes, route switch and stale location")
    @MainActor
    func iosFullContinuityAndControlMatrix() async throws {
        final class FakeVault: CredentialStore, @unchecked Sendable {
            var creds: Credentials?
            var cloud: CloudAccountVault
            init(cloud: CloudAccountVault) { self.cloud = cloud }
            func load() -> Credentials? { creds }
            func save(_ credentials: Credentials) throws { creds = credentials }
            func clear() { creds = nil }
            func loadCloudAccount() -> CloudAccountVault { cloud }
            func saveCloudAccount(_ account: CloudAccountVault) throws { cloud = account }
            func clearCloudAccount() { cloud = CloudAccountVault() }
        }

        final class MockSyncServer: CloudSyncNetworkAPI, @unchecked Sendable {
            private let lock = NSLock()
            var records: [String: SyncPlaintextRecord] = [:]
            var cursor: Int64 = 0
            var offline = false
            var pushedLog: [SyncPlaintextRecord] = []
            var lastPullSinceCursor: Int64 = -1

            func put(_ rec: SyncPlaintextRecord) {
                lock.lock()
                defer { lock.unlock() }
                cursor += 1
                records["\(rec.kind):\(rec.id)"] = rec
            }

            func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
                try lock.withLock {
                    lastPullSinceCursor = sinceCursor
                    if offline { throw PlainError("Offline") }
                    return SyncPullResult(
                        nextCursor: cursor,
                        records: sinceCursor < cursor ? Array(records.values) : []
                    )
                }
            }

            func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records incoming: [SyncPlaintextRecord]) async throws -> SyncPushResult {
                try lock.withLock {
                    if offline { throw PlainError("Offline") }
                    for r in incoming {
                        pushedLog.append(r)
                        cursor += 1
                        records["\(r.kind):\(r.id)"] = r
                    }
                    return SyncPushResult(accepted: incoming.count, cursor: cursor, skippedIds: [])
                }
            }
        }

        final class MockDirectAi: DirectAiGateway, @unchecked Sendable {
            var calls = 0
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "teyrinf1.fake.sig" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { "" }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(
                providerId: String,
                modelId: String,
                messages: [DirectChatTurn],
                systemPrompt: String?,
                billingUrl: String,
                authToken: String,
                onDelta: @escaping @Sendable (String) async -> Void
            ) async throws -> String {
                calls += 1
                return "iOS reply #\(calls) via \(providerId)"
            }
        }

        let rawLicence = #"{"subscriptionId":"sub_1","deviceId":"dev-ios","plan":"professional","paidThrough":2000000000000,"expiresAt":2000000000000}"#
        let encodedLicence = Data(rawLicence.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let licenceToken = ["teyrin1", encodedLicence, "sig"].joined(separator: ".")
        let recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        let mistralV1 = ["test", "mistral", "ios", "v1", "0123456789abcdef"].joined(separator: "_")
        let mistralV2 = ["test", "mistral", "ios", "v2", "fedcba9876543210"].joined(separator: "_")
        let openaiV1 = ["test", "openai", "ios", "v1", "0123456789abcdef"].joined(separator: "_")

        let server = MockSyncServer()
        server.put(SyncPlaintextRecord(
            id: "proj_beta",
            kind: "project",
            payload: ["name": .string("Project Beta")],
            revision: 1,
            updatedAt: "2026-12-27T10:00:00Z"
        ))
        for i in 1...2 {
            server.put(SyncPlaintextRecord(
                id: "conv_mac_\(i)",
                kind: "conversation_delta",
                payload: [
                    "title": .string("Mac Chat \(i)"),
                    "projectId": .string("proj_beta"),
                    "pinned": .bool(i == 1),
                    "archived": .bool(false),
                    "messages": .array([
                        .object(["role": .string("user"), "content": .string("Hello \(i)")]),
                    ]),
                ],
                revision: 1,
                updatedAt: "2026-12-27T10:0\(i):00Z"
            ))
        }
        server.put(SyncPlaintextRecord(
            id: "provider_key_mistral",
            kind: "provider_key_vault",
            payload: [
                "schemaVersion": .number(1),
                "providerId": .string("mistral"),
                "apiKey": .string(mistralV1),
                "updatedAt": .string("2026-12-27T10:00:00Z"),
            ],
            revision: 1,
            updatedAt: "2026-12-27T10:00:00Z"
        ))
        server.put(SyncPlaintextRecord(
            id: "provider_key_openai",
            kind: "provider_key_vault",
            payload: [
                "schemaVersion": .number(1),
                "providerId": .string("openai"),
                "apiKey": .string(openaiV1),
                "updatedAt": .string("2026-12-27T10:00:00Z"),
            ],
            revision: 1,
            updatedAt: "2026-12-27T10:00:00Z"
        ))

        let vault = FakeVault(cloud: CloudAccountVault(
            licenceToken: licenceToken,
            planId: "professional",
            planName: "Plus",
            recoveryKey: recoveryKey,
            syncEnabled: true,
            syncProviderKeys: true
        ))
        let diskCacheFile = FileManager.default.temporaryDirectory
            .appending(path: "teyrin-ios-cache-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: diskCacheFile) }
        let cache = DiskCloudCacheStore(fileURL: diskCacheFile)
        let directAi = MockDirectAi()
        let defaults = UserDefaults(suiteName: "teyrin.test.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")

        let store1 = AppStore(
            vault: vault,
            defaults: defaults,
            appVersion: "1.1.0",
            directAi: directAi,
            cloudSyncApi: server,
            cloudCache: cache
        )
        store1.locationProvider = { ApproximateLocation(placeLabel: "Leeds, UK", roundedLat: 53.80, roundedLon: -1.55) }

        // 1. Pull initial project, 2 desktop chats, and 2 keys.
        await store1.syncCloudVaultNow(silent: false)
        #expect(store1.conversations.count == 2)
        #expect(store1.projects.contains(where: { $0.id == "proj_beta" && $0.name == "Project Beta" }))
        #expect(store1.configuredDirectProviders == ["mistral", "openai"])
        #expect(store1.activeSendDestinationLabel.hasPrefix("Cloud ·"))
        #expect(!store1.activeSendDestinationLabel.hasSuffix(" · Text only"))
        store1.selectedModel = "direct:teyrin:glm-5.3"
        #expect(store1.activeSendDestinationLabel.hasSuffix(" · Text & docs"))
        store1.selectedModel = "direct:teyrin:deepseek-v4.1-flash"

        // 2. P1-7: Location freshness cap (30 min) and visible approximate place preview.
        let now = Date.now
        #expect(ApproximateLocation.isFresh(timestamp: now.addingTimeInterval(-300), now: now))
        #expect(!ApproximateLocation.isFresh(timestamp: now.addingTimeInterval(-1900), now: now))
        store1.locationSharingEnabled = true
        await store1.refreshLocationPreview()
        #expect(store1.approximateLocationPreview == "Leeds, UK (53.80, -1.55)")
        store1.locationSharingEnabled = false
        #expect(store1.approximateLocationPreview == nil)

        // 3. Create 3 chats on iPhone (total 5 across devices!).
        for k in 1...3 {
            store1.newChat()
            store1.chat.draft = "iPhone chat \(k)"
            await store1.send()
        }
        #expect(store1.conversations.count == 5)

        // 4. P1-6: Manually select an unavailable provider -> prompts instead of silent fallback!
        let callsBefore = directAi.calls
        store1.selectedModel = "direct:anthropic:claude-sonnet-4-5"
        store1.chat.draft = "Sensitive follow-up"
        await store1.send()
        #expect(directAi.calls == callsBefore)
        #expect(store1.pendingRouteSwitchPrompt != nil)
        #expect(store1.pendingRouteSwitchPrompt?.hasPriorHistory == true)
        await store1.resolveRouteSwitchPrompt(confirmSwitch: false)
        #expect(directAi.calls == callsBefore)
        #expect(store1.chat.draft == "Sensitive follow-up")
        await store1.send()
        await store1.resolveRouteSwitchPrompt(confirmSwitch: true)
        #expect(directAi.calls == callsBefore + 1)

        // 5. P1-5: Bidirectional iOS key push, local-only removal, replacement, and synced removal!
        server.pushedLog.removeAll()
        store1.removeDirectProviderKey("openai", removeFromAllSyncedDevices: false)
        await store1.syncCloudVaultNow(silent: true)
        #expect(store1.configuredDirectProviders == ["mistral"])
        #expect((store1.notice ?? "").contains("does not revoke it"))
        let pushedOpenAiTombstone = server.pushedLog.contains { rec in
            rec.kind == "provider_key_vault" && rec.id == "provider_key_openai" && rec.deleted == true
        }
        #expect(!pushedOpenAiTombstone)

        // Replace mistral key -> iOS pushes updated key to sync server!
        store1.saveDirectProviderKey(providerId: "mistral", apiKey: mistralV2)
        await store1.syncCloudVaultNow(silent: true)
        #expect(server.records["provider_key_vault:provider_key_mistral"]?.payload["apiKey"]?.string == mistralV2)

        // Remove mistral across ALL synced devices -> iOS pushes deletion tombstone!
        store1.removeDirectProviderKey("mistral", removeFromAllSyncedDevices: true)
        await store1.syncCloudVaultNow(silent: true)
        #expect(server.records["provider_key_vault:provider_key_mistral"]?.deleted == true)

        // 6. P0-2 + P1-4: Go OFFLINE -> rename, pin, archive, delete everywhere -> force close & cold-start OFFLINE -> reconnect!
        server.offline = true
        await store1.rename("conv_mac_2", to: "Renamed on iPhone")
        await store1.setPinned("conv_mac_2", true)
        await store1.delete("conv_mac_1", scope: .everywhere)
        #expect(store1.conversations.count == 4)
        #expect(!cache.load().pendingSyncByVault.values.flatMap { $0 }.isEmpty)
        #expect(cache.load().pendingSyncRecords.isEmpty)

        // Simulate force-close & cold relaunch with NO network (P0-2!).
        let store2 = AppStore(
            vault: vault,
            defaults: defaults,
            appVersion: "1.1.0",
            directAi: directAi,
            cloudSyncApi: server,
            cloudCache: cache
        )
        #expect(store2.conversations.count == 4)
        #expect(store2.projects.contains(where: { $0.id == "proj_beta" }))
        let renamed = store2.conversations.first(where: { $0.id == "conv_mac_2" })
        #expect(renamed?.title == "Renamed on iPhone")
        #expect(renamed?.pinned == true)
        #expect(renamed?.projectId == "proj_beta")
        store2.open(renamed!)
        #expect(!store2.chat.messages.isEmpty)

        // Reconnect -> pending retry queue flushes rename, pin (preserving projectId), and deletion tombstone!
        server.offline = false
        await store2.syncCloudVaultNow(silent: false)
        #expect(cache.load().pendingSyncByVault.values.flatMap { $0 }.isEmpty)
        #expect(server.records["conversation_delta:conv_mac_1"]?.deleted == true)
        #expect(server.records["conversation_delta:conv_mac_2"]?.payload["title"]?.string == "Renamed on iPhone")
        #expect(server.records["conversation_delta:conv_mac_2"]?.payload["pinned"]?.bool == true)
        #expect(server.records["conversation_delta:conv_mac_2"]?.payload["projectId"]?.string == "proj_beta")

        // 7. Empty-cache self-heal: if cache is wiped while cursor > 0, sync resets sinceCursor = 0 and rebuilds!
        cache.clear()
        let store3 = AppStore(
            vault: vault,
            defaults: defaults,
            appVersion: "1.1.0",
            directAi: directAi,
            cloudSyncApi: server,
            cloudCache: cache
        )
        #expect(store3.conversations.isEmpty)
        await store3.syncCloudVaultNow(silent: false)
        #expect(server.lastPullSinceCursor == 0)
        #expect(store3.conversations.count == 4)
        #expect(!store3.conversations.contains(where: { $0.id == "conv_mac_1" }))
    }

    @Test("P0-3 iOS handoff import keeps key sync OFF until separate explicit phone consent (accept and decline)")
    @MainActor
    func iosHandoffKeySyncConsent() async throws {
        final class FakeVault: CredentialStore, @unchecked Sendable {
            var creds: Credentials?
            var cloud = CloudAccountVault()
            func load() -> Credentials? { creds }
            func save(_ credentials: Credentials) throws { creds = credentials }
            func clear() { creds = nil }
            func loadCloudAccount() -> CloudAccountVault { cloud }
            func saveCloudAccount(_ account: CloudAccountVault) throws { cloud = account }
            func clearCloudAccount() { cloud = CloudAccountVault() }
        }
        final class FakeComputer: Computer, @unchecked Sendable {
            let handoff: CloudSyncHandoffResponse
            init(handoff: CloudSyncHandoffResponse) { self.handoff = handoff }
            func bootstrap() async throws -> Bootstrap { throw PlainError("unused") }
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
            func requestCloudSyncHandoff() async throws -> CloudSyncHandoffResponse { handoff }
            func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> {
                AsyncStream { $0.yield(.connected) }
            }
            func stop() {}
        }
        final class FakeDirectAi: DirectAiGateway, @unchecked Sendable {
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "teyrinf1.fake.sig" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String {
                let raw = #"{"subscriptionId":"sub_1","deviceId":"dev-ios","plan":"professional","paidThrough":2000000000000,"expiresAt":2000000000000}"#
                let encoded = Data(raw.utf8).base64EncodedString()
                    .replacingOccurrences(of: "+", with: "-")
                    .replacingOccurrences(of: "/", with: "_")
                    .replacingOccurrences(of: "=", with: "")
                return "teyrin1.\(encoded).sig"
            }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }
        }
        final class FakeSync: CloudSyncNetworkAPI, @unchecked Sendable {
            let records: [SyncPlaintextRecord]
            init(records: [SyncPlaintextRecord]) { self.records = records }
            func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
                SyncPullResult(nextCursor: 2, records: sinceCursor == 0 ? records : [])
            }
            func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: [SyncPlaintextRecord]) async throws -> SyncPushResult {
                SyncPushResult(accepted: records.count, cursor: 3, skippedIds: [])
            }
            func migrateCloudOwner(baseUrl: String, licenceToken: String, currentOwnerId: String, targetOwnerId: String) async throws -> CloudOwnerMigrationResult {
                CloudOwnerMigrationResult(ok: true)
            }
        }

        let recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        let syntheticKey = ["test", "openai", "consent", "0123456789abcdef"].joined(separator: "_")
        let vault = FakeVault()
        vault.creds = Credentials(serverUrl: "https://mac.local:8443", accessToken: "tok", deviceId: "mac-1", hostName: "Office Mac", fingerprint: "fp")
        let handoffData = try JSONSerialization.data(withJSONObject: [
            "activationCode": "CODE-1234",
            "billingUrl": "https://billing.teyrin.app",
            "planId": "professional",
            "planName": "Plus",
            "recoveryKey": recoveryKey,
            "syncEnabled": true,
            "syncProviderKeys": true,
            "syncServiceUrl": "https://sync.teyrin.app",
        ])
        let handoff = try JSONDecoder().decode(CloudSyncHandoffResponse.self, from: handoffData)
        let fakeComputer = FakeComputer(handoff: handoff)
        let syncApi = FakeSync(records: [
            SyncPlaintextRecord(
                id: "conv_1",
                kind: "conversation_delta",
                payload: ["title": .string("Desktop chat"), "messages": .array([.object(["role": .string("user"), "content": .string("Hi")])])],
                revision: 1,
                updatedAt: "2026-12-27T12:00:00Z"
            ),
            SyncPlaintextRecord(
                id: "provider_key_openai",
                kind: "provider_key_vault",
                payload: ["schemaVersion": .number(1), "providerId": .string("openai"), "apiKey": .string(syntheticKey), "updatedAt": .string("2026-12-27T12:00:00Z")],
                revision: 1,
                updatedAt: "2026-12-27T12:00:00Z"
            ),
        ])
        let defaults = UserDefaults(suiteName: "teyrin.test.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let store = AppStore(
            vault: vault,
            defaults: defaults,
            appVersion: "1.1.0",
            connect: { _ in fakeComputer },
            directAi: FakeDirectAi(),
            cloudSyncApi: syncApi,
            cloudCache: InMemoryCloudCacheStore()
        )
        store.activate()
        await Self.waitUntil { store.connection == .connected }

        // Import -> chats imported, key sync stays OFF, separate phone prompt raised!
        await store.importCloudFromPairedComputer()
        #expect(store.conversations.contains(where: { $0.id == "conv_1" }))
        #expect(store.cloudSyncProviderKeys == false)
        #expect(store.configuredDirectProviders.isEmpty)
        #expect(store.pendingKeySyncConsentFromImport == true)

        // Decline -> stays OFF, zero keys imported.
        await store.resolveImportedKeySyncConsent(accept: false)
        #expect(store.pendingKeySyncConsentFromImport == false)
        #expect(store.cloudSyncProviderKeys == false)
        #expect(store.configuredDirectProviders.isEmpty)

        // Accept on next import -> explicitly imports keys!
        await store.importCloudFromPairedComputer()
        #expect(store.pendingKeySyncConsentFromImport == true)
        await store.resolveImportedKeySyncConsent(accept: true)
        #expect(store.pendingKeySyncConsentFromImport == false)
        #expect(store.cloudSyncProviderKeys == true)
        #expect(store.configuredDirectProviders == ["openai"])
    }

    @Test("Round 3 P0 iOS delayed sync responses cannot undo sign-out, key-sync opt-off, or contaminate Account B across cold restart")
    @MainActor
    func round3DelayedSyncAndAccountIsolation() async throws {
        final class MemVault: CredentialStore, @unchecked Sendable {
            var creds: Credentials?
            var cloud: CloudAccountVault
            init(cloud: CloudAccountVault) { self.cloud = cloud }
            func load() -> Credentials? { creds }
            func save(_ credentials: Credentials) throws { creds = credentials }
            func clear() { creds = nil }
            func loadCloudAccount() -> CloudAccountVault { cloud }
            func saveCloudAccount(_ account: CloudAccountVault) throws { cloud = account }
            func clearCloudAccount() { cloud = CloudAccountVault() }
        }
        final class StubDirectAi: DirectAiGateway, @unchecked Sendable {
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String {
                ["teyrinf1", "starter", "sig"].joined(separator: ".")
            }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String {
                let raw = #"{"subscriptionId":"sub_b","deviceId":"\#(deviceId)","plan":"professional","paidThrough":2000000000000,"expiresAt":2000000000000}"#
                let enc = Data(raw.utf8).base64EncodedString()
                    .replacingOccurrences(of: "+", with: "-")
                    .replacingOccurrences(of: "/", with: "_")
                    .replacingOccurrences(of: "=", with: "")
                return ["teyrin1", enc, "sig"].joined(separator: ".")
            }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(
                providerId: String,
                modelId: String,
                messages: [DirectChatTurn],
                systemPrompt: String?,
                billingUrl: String,
                authToken: String,
                onDelta: @escaping @Sendable (String) async -> Void
            ) async throws -> String { "ok" }
        }
        final class GatedSyncApi: CloudSyncNetworkAPI, @unchecked Sendable {
            private let lock = NSLock()
            private var pullContinuation: CheckedContinuation<SyncPullResult, Error>?
            var immediateResult: SyncPullResult?
            var gateFirstPull = true
            var didStartGatedPull = false

            func releasePull(with result: Result<SyncPullResult, Error>) {
                let cont: CheckedContinuation<SyncPullResult, Error>? = lock.withLock {
                    let c = pullContinuation
                    pullContinuation = nil
                    return c
                }
                switch result {
                case .success(let value): cont?.resume(returning: value)
                case .failure(let error): cont?.resume(throwing: error)
                }
            }

            func waitUntilPullStarted() async {
                for _ in 0..<200 {
                    let started = lock.withLock { didStartGatedPull }
                    if started { return }
                    try? await Task.sleep(for: .milliseconds(5))
                }
            }

            func pull(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                sinceCursor: Int64
            ) async throws -> SyncPullResult {
                let shouldGate: Bool = lock.withLock {
                    if gateFirstPull {
                        gateFirstPull = false
                        didStartGatedPull = true
                        return true
                    }
                    return false
                }
                if shouldGate {
                    return try await withCheckedThrowingContinuation { cont in
                        lock.withLock { pullContinuation = cont }
                    }
                }
                return immediateResult ?? SyncPullResult(nextCursor: sinceCursor, records: [])
            }

            func push(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                records: [SyncPlaintextRecord]
            ) async throws -> SyncPushResult {
                SyncPushResult(accepted: records.count, cursor: 9, skippedIds: [])
            }

            func migrateCloudOwner(
                baseUrl: String,
                licenceToken: String,
                currentOwnerId: String,
                targetOwnerId: String
            ) async throws -> CloudOwnerMigrationResult {
                CloudOwnerMigrationResult(ok: true)
            }
        }

        let keyA = CloudSyncCrypto.generateRecoveryKey()
        let keyB = CloudSyncCrypto.generateRecoveryKey()
        let localAnthropic = ["test", "anthropic", "ios", "local0123456789"].joined(separator: "_")
        let remoteOpenAi = ["test", "openai", "ios", "remote0123456789"].joined(separator: "_")
        let remoteMistral = ["test", "mistral", "ios", "remote9876543210"].joined(separator: "_")
        func makeLic(_ dev: String) -> String {
            let raw = #"{"subscriptionId":"sub_1","deviceId":"\#(dev)","plan":"professional","paidThrough":2000000000000,"expiresAt":2000000000000}"#
            let enc = Data(raw.utf8).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
            return ["teyrin1", enc, "sig"].joined(separator: ".")
        }

        // --- Scenario 1: Delayed pull returns AFTER signOutCloudAccount() + cold restart ---
        let disk1 = FileManager.default.temporaryDirectory.appending(path: "teyrin-r3-1-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: disk1) }
        let cache1 = DiskCloudCacheStore(fileURL: disk1)
        let vault1 = MemVault(cloud: CloudAccountVault(
            deviceId: "ios_a",
            licenceToken: makeLic("ios_a"),
            planId: "professional",
            planName: "Plus",
            recoveryKey: keyA,
            syncEnabled: true,
            syncProviderKeys: true
        ))
        let api1 = GatedSyncApi()
        let defaults1 = UserDefaults(suiteName: "teyrin.r3.1.\(UUID().uuidString)")!
        defaults1.set(true, forKey: "hasRun")
        let store1 = AppStore(vault: vault1, defaults: defaults1, appVersion: "1.1.0", directAi: StubDirectAi(), cloudSyncApi: api1, cloudCache: cache1)

        let syncTask1 = Task { await store1.syncCloudVaultNow(silent: false) }
        await api1.waitUntilPullStarted()
        store1.signOutCloudAccount()
        api1.releasePull(with: .success(SyncPullResult(nextCursor: 4, records: [
            SyncPlaintextRecord(
                id: "conv_old_a",
                kind: "conversation_delta",
                payload: ["title": .string("Old A Chat"), "messages": .array([.object(["role": .string("user"), "content": .string("Secret A")])])],
                revision: 1,
                updatedAt: "2026-12-27T17:00:00Z"
            ),
            SyncPlaintextRecord(
                id: "provider_key_openai",
                kind: "provider_key_vault",
                payload: ["schemaVersion": .number(1), "providerId": .string("openai"), "apiKey": .string(remoteOpenAi), "updatedAt": .string("2026-12-27T17:00:00Z")],
                revision: 1,
                updatedAt: "2026-12-27T17:00:00Z"
            ),
        ])))
        await syncTask1.value

        #expect(store1.cloudSyncEnabled == false)
        #expect(store1.conversations.isEmpty)
        #expect(store1.configuredDirectProviders.isEmpty)
        #expect(vault1.loadCloudAccount().recoveryKey == nil)
        #expect(vault1.loadCloudAccount().providerApiKeys.isEmpty)

        // Cold restart offline -> must remain cleanly signed out!
        let cold1 = AppStore(vault: vault1, defaults: defaults1, appVersion: "1.1.0", directAi: StubDirectAi(), cloudSyncApi: api1, cloudCache: cache1)
        #expect(cold1.cloudSyncEnabled == false)
        #expect(cold1.conversations.isEmpty)
        #expect(cold1.configuredDirectProviders.isEmpty)

        // --- Scenario 2: Delayed pull returns AFTER setCloudSyncProviderKeys(false) + cold restart ---
        let disk2 = FileManager.default.temporaryDirectory.appending(path: "teyrin-r3-2-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: disk2) }
        let cache2 = DiskCloudCacheStore(fileURL: disk2)
        let vault2 = MemVault(cloud: CloudAccountVault(
            deviceId: "ios_k",
            licenceToken: makeLic("ios_k"),
            planId: "professional",
            planName: "Plus",
            recoveryKey: keyA,
            syncEnabled: true,
            syncProviderKeys: true,
            providerApiKeys: ["anthropic": StoredProviderKey(apiKey: localAnthropic, updatedAt: "2026-12-27T16:00:00Z", source: "local")]
        ))
        let api2 = GatedSyncApi()
        let defaults2 = UserDefaults(suiteName: "teyrin.r3.2.\(UUID().uuidString)")!
        defaults2.set(true, forKey: "hasRun")
        let store2 = AppStore(vault: vault2, defaults: defaults2, appVersion: "1.1.0", directAi: StubDirectAi(), cloudSyncApi: api2, cloudCache: cache2)

        let syncTask2 = Task { await store2.syncCloudVaultNow(silent: false) }
        await api2.waitUntilPullStarted()
        await store2.setCloudSyncProviderKeys(false)
        api2.releasePull(with: .success(SyncPullResult(nextCursor: 5, records: [
            SyncPlaintextRecord(
                id: "conv_ok_ios",
                kind: "conversation_delta",
                payload: ["title": .string("Chat Syncs Normally"), "messages": .array([.object(["role": .string("user"), "content": .string("Hi")])])],
                revision: 1,
                updatedAt: "2026-12-27T17:10:00Z"
            ),
            SyncPlaintextRecord(
                id: "provider_key_openai",
                kind: "provider_key_vault",
                payload: ["schemaVersion": .number(1), "providerId": .string("openai"), "apiKey": .string(remoteOpenAi), "updatedAt": .string("2026-12-27T17:10:00Z")],
                revision: 1,
                updatedAt: "2026-12-27T17:10:00Z"
            ),
        ])))
        await syncTask2.value

        #expect(store2.cloudSyncProviderKeys == false)
        #expect(vault2.loadCloudAccount().syncProviderKeys == false)
        #expect(store2.configuredDirectProviders == ["anthropic"])
        #expect(store2.conversations.contains(where: { $0.id == "conv_ok_ios" }))

        let cold2 = AppStore(vault: vault2, defaults: defaults2, appVersion: "1.1.0", directAi: StubDirectAi(), cloudSyncApi: api2, cloudCache: cache2)
        #expect(cold2.cloudSyncProviderKeys == false)
        #expect(cold2.configuredDirectProviders == ["anthropic"])

        // --- Scenario 3: Account A delayed pull + sign out + Account B activated before A returns ---
        let disk3 = FileManager.default.temporaryDirectory.appending(path: "teyrin-r3-3-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: disk3) }
        let cache3 = DiskCloudCacheStore(fileURL: disk3)
        let vault3 = MemVault(cloud: CloudAccountVault(
            deviceId: "ios_a3",
            licenceToken: makeLic("ios_a3"),
            planId: "professional",
            planName: "Plus",
            recoveryKey: keyA,
            syncEnabled: true,
            syncProviderKeys: true
        ))
        let api3 = GatedSyncApi()
        api3.immediateResult = SyncPullResult(nextCursor: 10, records: [
            SyncPlaintextRecord(
                id: "conv_b_ios",
                kind: "conversation_delta",
                payload: ["title": .string("Account B Chat"), "messages": .array([.object(["role": .string("user"), "content": .string("Hello B")])])],
                revision: 1,
                updatedAt: "2026-12-27T17:20:00Z"
            ),
            SyncPlaintextRecord(
                id: "provider_key_mistral",
                kind: "provider_key_vault",
                payload: ["schemaVersion": .number(1), "providerId": .string("mistral"), "apiKey": .string(remoteMistral), "updatedAt": .string("2026-12-27T17:20:00Z")],
                revision: 1,
                updatedAt: "2026-12-27T17:20:00Z"
            ),
        ])
        let defaults3 = UserDefaults(suiteName: "teyrin.r3.3.\(UUID().uuidString)")!
        defaults3.set(true, forKey: "hasRun")
        let store3 = AppStore(vault: vault3, defaults: defaults3, appVersion: "1.1.0", directAi: StubDirectAi(), cloudSyncApi: api3, cloudCache: cache3)

        let syncTaskA = Task { await store3.syncCloudVaultNow(silent: false) }
        await api3.waitUntilPullStarted()
        store3.signOutCloudAccount()
        await store3.activateCloudPlan("PLAN-B-IOS")
        await store3.connectCloudSyncVault(keyB)
        await store3.setCloudSyncProviderKeys(true)

        // Release Account A's stale pull AFTER Account B is already active and synced!
        api3.releasePull(with: .success(SyncPullResult(nextCursor: 99, records: [
            SyncPlaintextRecord(
                id: "conv_a_leak_ios",
                kind: "conversation_delta",
                payload: ["title": .string("Account A Leak"), "messages": .array([.object(["role": .string("user"), "content": .string("Leaked A")])])],
                revision: 1,
                updatedAt: "2026-12-27T17:25:00Z"
            ),
            SyncPlaintextRecord(
                id: "provider_key_openai",
                kind: "provider_key_vault",
                payload: ["schemaVersion": .number(1), "providerId": .string("openai"), "apiKey": .string(remoteOpenAi), "updatedAt": .string("2026-12-27T17:25:00Z")],
                revision: 1,
                updatedAt: "2026-12-27T17:25:00Z"
            ),
        ])))
        await syncTaskA.value

        #expect(store3.conversations.contains(where: { $0.id == "conv_b_ios" }))
        #expect(!store3.conversations.contains(where: { $0.id == "conv_a_leak_ios" }))
        #expect(store3.configuredDirectProviders == ["mistral"])

        // --- Scenario 4: Delayed failing pull returning AFTER sign-out does not show stale error ---
        let api4 = GatedSyncApi()
        let vault4 = MemVault(cloud: CloudAccountVault(
            deviceId: "ios_err",
            licenceToken: makeLic("ios_err"),
            planId: "professional",
            planName: "Plus",
            recoveryKey: keyA,
            syncEnabled: true
        ))
        let defaults4 = UserDefaults(suiteName: "teyrin.r3.4.\(UUID().uuidString)")!
        defaults4.set(true, forKey: "hasRun")
        let store4 = AppStore(vault: vault4, defaults: defaults4, appVersion: "1.1.0", directAi: StubDirectAi(), cloudSyncApi: api4, cloudCache: InMemoryCloudCacheStore())
        let syncTask4 = Task { await store4.syncCloudVaultNow(silent: false) }
        await api4.waitUntilPullStarted()
        store4.signOutCloudAccount()
        api4.releasePull(with: .failure(PlainError("Simulated network failure")))
        await syncTask4.value
        #expect(store4.notice == nil)
        #expect(store4.cloudSyncBusy == false)
    }

    @Test("Round 4 reviewVaultTransition: paired iOS isolates offline edits across vault handoff/manual switch and clears cloud-only chats on sign-out")
    @MainActor
    func reviewVaultTransition() async throws {
        final class MemVault: CredentialStore, @unchecked Sendable {
            var creds: Credentials?
            var cloud: CloudAccountVault
            init(creds: Credentials?, cloud: CloudAccountVault) {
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
        final class MockPairedComputer: Computer, @unchecked Sendable {
            let bootstrapResponse: Bootstrap
            var nextHandoff: CloudSyncHandoffResponse
            init(bootstrap: Bootstrap, handoff: CloudSyncHandoffResponse) {
                self.bootstrapResponse = bootstrap
                self.nextHandoff = handoff
            }
            func bootstrap() async throws -> Bootstrap { bootstrapResponse }
            func conversation(_ id: String) async throws -> ConversationDetail {
                let data = try JSONSerialization.data(withJSONObject: [
                    "id": id,
                    "title": id == "conv_shared" ? "Shared Work Chat" : "Computer Only Chat",
                    "updatedAt": "2026-12-27T11:00:00Z",
                    "messages": [["id": "cm1", "role": "user", "content": "From Office Mac"]],
                ])
                return try JSONDecoder().decode(ConversationDetail.self, from: data)
            }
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
            func requestCloudSyncHandoff() async throws -> CloudSyncHandoffResponse { nextHandoff }
            func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> {
                AsyncStream { cont in
                    cont.yield(.connected)
                }
            }
            func stop() {}
        }
        final class StubDirectAi: DirectAiGateway, @unchecked Sendable {
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String {
                ["teyrinf1", "starter", "sig"].joined(separator: ".")
            }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String {
                let raw = #"{"subscriptionId":"sub_p","deviceId":"\#(deviceId)","plan":"professional","paidThrough":2000000000000,"expiresAt":2000000000000}"#
                let enc = Data(raw.utf8).base64EncodedString()
                    .replacingOccurrences(of: "+", with: "-")
                    .replacingOccurrences(of: "/", with: "_")
                    .replacingOccurrences(of: "=", with: "")
                return ["teyrin1", enc, "sig"].joined(separator: ".")
            }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(
                providerId: String,
                modelId: String,
                messages: [DirectChatTurn],
                systemPrompt: String?,
                billingUrl: String,
                authToken: String,
                onDelta: @escaping @Sendable (String) async -> Void
            ) async throws -> String { "ok" }
        }
        final class MultiVaultSyncServer: CloudSyncNetworkAPI, @unchecked Sendable {
            let lock = NSLock()
            var offlineNamespaces: Set<String> = []
            var pullByNamespace: [String: [SyncPlaintextRecord]] = [:]
            var pushedByNamespace: [String: [SyncPlaintextRecord]] = [:]

            func pull(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                sinceCursor: Int64
            ) async throws -> SyncPullResult {
                let (isOffline, records) = lock.withLock {
                    (offlineNamespaces.contains(keys.namespaceId), pullByNamespace[keys.namespaceId] ?? [])
                }
                if isOffline { throw PlainError("Vault offline") }
                return SyncPullResult(nextCursor: sinceCursor + 1, records: sinceCursor == 0 ? records : [])
            }

            func push(
                baseUrl: String,
                licenceToken: String,
                deviceName: String,
                keys: DerivedSyncKeys,
                records: [SyncPlaintextRecord]
            ) async throws -> SyncPushResult {
                let isOffline = lock.withLock { offlineNamespaces.contains(keys.namespaceId) }
                if isOffline { throw PlainError("Vault offline") }
                lock.withLock {
                    var existing = pushedByNamespace[keys.namespaceId] ?? []
                    existing.append(contentsOf: records)
                    pushedByNamespace[keys.namespaceId] = existing
                }
                return SyncPushResult(accepted: records.count, cursor: 10, skippedIds: [])
            }
        }

        let keyA = CloudSyncCrypto.generateRecoveryKey()
        let keyB = CloudSyncCrypto.generateRecoveryKey()
        let nsA = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: keyA).namespaceId
        let nsB = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: keyB).namespaceId
        #expect(nsA != nsB)

        // Verify explicit pre-upload mismatch rejection guard directly.
        let mismatchedRecord = ScopedPendingSyncRecord(
            originAccountId: "dev_ios_1",
            originVaultNamespaceId: nsA,
            record: SyncPlaintextRecord(id: "conv_a_only", kind: "conversation_delta", payload: ["title": .string("A edit")], revision: 2, updatedAt: "2026-12-27T12:00:00Z")
        )
        #expect(throws: Error.self) {
            _ = try AppStore.validatePendingBatch([mismatchedRecord], expectedNamespaceId: nsB, expectedAccountId: "dev_ios_1")
        }

        let bootstrapData = try JSONSerialization.data(withJSONObject: [
            "hostName": "Office Mac",
            "latestSeq": 5,
            "models": [],
            "conversations": [
                ["id": "conv_comp_only", "title": "Computer Only Chat", "updatedAt": "2026-12-27T10:00:00Z"],
                ["id": "conv_shared", "title": "Shared Work Chat", "updatedAt": "2026-12-27T10:30:00Z"],
            ],
            "projects": [["id": "proj_mac", "name": "Mac Project", "conversationCount": 2]],
            "codeWorkspaces": [],
            "pendingApprovals": [],
            "automations": [],
            "bypassPermissions": false,
        ])
        let bootstrap = try JSONDecoder().decode(Bootstrap.self, from: bootstrapData)

        func makeHandoff(_ recoveryKey: String) throws -> CloudSyncHandoffResponse {
            let d = try JSONSerialization.data(withJSONObject: [
                "activationCode": "HANDOFF-1234",
                "billingUrl": "https://billing.teyrin.app",
                "planId": "professional",
                "planName": "Plus",
                "recoveryKey": recoveryKey,
                "syncEnabled": true,
                "syncProviderKeys": false,
                "syncServiceUrl": "https://sync.teyrin.app",
            ])
            return try JSONDecoder().decode(CloudSyncHandoffResponse.self, from: d)
        }

        let server = MultiVaultSyncServer()
        server.pullByNamespace[nsA] = [
            SyncPlaintextRecord(
                id: "conv_a_only",
                kind: "conversation_delta",
                payload: [
                    "title": .string("Vault A Cloud Chat"),
                    "messages": .array([.object(["role": .string("user"), "content": .string("Vault A message")])]),
                ],
                revision: 1,
                updatedAt: "2026-12-27T11:00:00Z"
            ),
            SyncPlaintextRecord(
                id: "conv_shared",
                kind: "conversation_delta",
                payload: [
                    "title": .string("Shared Work Chat"),
                    "messages": .array([.object(["role": .string("user"), "content": .string("Shared body")])]),
                ],
                revision: 1,
                updatedAt: "2026-12-27T10:30:00Z"
            ),
        ]
        server.pullByNamespace[nsB] = [
            SyncPlaintextRecord(
                id: "conv_b_only",
                kind: "conversation_delta",
                payload: [
                    "title": .string("Vault B Cloud Chat"),
                    "messages": .array([.object(["role": .string("user"), "content": .string("Vault B message")])]),
                ],
                revision: 1,
                updatedAt: "2026-12-27T12:00:00Z"
            ),
        ]

        let diskURL = FileManager.default.temporaryDirectory.appending(path: "teyrin-r4-ios-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: diskURL) }
        let cache = DiskCloudCacheStore(fileURL: diskURL)
        let licRaw = #"{"subscriptionId":"sub_a","deviceId":"dev_ios_r4","plan":"professional","paidThrough":2000000000000,"expiresAt":2000000000000}"#
        let licEnc = Data(licRaw.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let licToken = ["teyrin1", licEnc, "sig"].joined(separator: ".")

        let creds = Credentials(serverUrl: "https://mac.local:8443", accessToken: "tok", deviceId: "mac-r4", hostName: "Office Mac", fingerprint: "fp")
        let vault = MemVault(
            creds: creds,
            cloud: CloudAccountVault(
                deviceId: "dev_ios_r4",
                licenceToken: licToken,
                planId: "professional",
                planName: "Plus",
                recoveryKey: keyA,
                syncEnabled: true
            )
        )
        let fakeComputer = MockPairedComputer(bootstrap: bootstrap, handoff: try makeHandoff(keyB))
        let defaults = UserDefaults(suiteName: "teyrin.r4.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")

        let store = AppStore(
            vault: vault,
            defaults: defaults,
            appVersion: "1.1.0",
            connect: { _ in fakeComputer },
            directAi: StubDirectAi(),
            cloudSyncApi: server,
            cloudCache: cache
        )
        store.activate()
        await Self.waitUntil {
            store.connection == .connected &&
                store.hasLoaded &&
                store.conversations.contains(where: { $0.id == "conv_comp_only" })
        }
        await store.syncCloudVaultNow(silent: false)

        // All 3 conversations are visible: computer-only, shared, and Vault A cloud-only.
        #expect(store.conversations.contains(where: { $0.id == "conv_comp_only" }))
        #expect(store.conversations.contains(where: { $0.id == "conv_shared" }))
        #expect(store.conversations.contains(where: { $0.id == "conv_a_only" }))

        // 1. Take Vault A offline and queue an offline edit for Vault A's chat.
        server.lock.withLock { _ = server.offlineNamespaces.insert(nsA) }
        await store.rename("conv_a_only", to: "Vault A Offline Edit")
        #expect(cache.load().pendingSyncByVault[nsA]?.count == 1)
        #expect(server.lock.withLock { server.pushedByNamespace[nsA]?.isEmpty ?? true })

        // 2. While Vault A is STILL offline, import Vault B from the paired computer!
        await store.importCloudFromPairedComputer()
        let bPushesAfterImport = server.lock.withLock { server.pushedByNamespace[nsB] ?? [] }
        #expect(bPushesAfterImport.isEmpty, "Vault B MUST receive zero edits from Vault A")
        #expect(!store.conversations.contains(where: { $0.id == "conv_a_only" }), "Old Vault A cloud-only chat must vanish on vault switch")
        #expect(store.conversations.contains(where: { $0.id == "conv_b_only" }))
        #expect(store.conversations.contains(where: { $0.id == "conv_comp_only" }))
        #expect(store.conversations.contains(where: { $0.id == "conv_shared" }))
        #expect(store.isolatedPendingVaultCount == 1)

        // 3. Cold-restart offline on Vault B and reconnect Vault B -> STILL zero Vault A edits uploaded to B!
        let coldOnB = AppStore(
            vault: vault,
            defaults: defaults,
            appVersion: "1.1.0",
            connect: { _ in fakeComputer },
            directAi: StubDirectAi(),
            cloudSyncApi: server,
            cloudCache: cache
        )
        await coldOnB.syncCloudVaultNow(silent: false)
        let bPushesAfterRestart = server.lock.withLock { server.pushedByNamespace[nsB] ?? [] }
        #expect(bPushesAfterRestart.isEmpty, "Vault B must still receive zero edits from Vault A after restart")

        // 4. Return to Vault A via manual entry with Vault A back online -> recovers original edit EXACTLY ONCE!
        server.lock.withLock { _ = server.offlineNamespaces.remove(nsA) }
        await coldOnB.connectCloudSyncVault(keyA)
        let aPushesOnce = server.lock.withLock { server.pushedByNamespace[nsA] ?? [] }
        #expect(aPushesOnce.count == 1, "Returning to Vault A must recover the original offline edit exactly once")
        #expect(aPushesOnce.first?.id == "conv_a_only")
        #expect(aPushesOnce.first?.payload["title"]?.string == "Vault A Offline Edit")

        // Sync Vault A again -> zero duplicate uploads!
        await coldOnB.syncCloudVaultNow(silent: false)
        let aPushesTwice = server.lock.withLock { server.pushedByNamespace[nsA] ?? [] }
        #expect(aPushesTwice.count == 1)

        // 5. Finding 2: Open cloud-only chat on paired iPhone, then sign out of Cloud Account!
        coldOnB.activate()
        await Self.waitUntil {
            coldOnB.connection == .connected &&
                coldOnB.hasLoaded &&
                coldOnB.conversations.contains(where: { $0.id == "conv_comp_only" })
        }
        if let cloudSummary = coldOnB.conversations.first(where: { $0.id == "conv_a_only" }) {
            coldOnB.open(cloudSummary)
        }
        coldOnB.signOutCloudAccount()

        #expect(!coldOnB.conversations.contains(where: { $0.id == "conv_a_only" }), "Cloud-only title must disappear immediately on paired sign-out")
        #expect(coldOnB.chat.id != "conv_a_only", "Open cloud-only chat must close immediately on sign-out")
        #expect(coldOnB.conversations.contains(where: { $0.id == "conv_comp_only" }), "Computer-only control chat must remain")
        #expect(coldOnB.conversations.contains(where: { $0.id == "conv_shared" }), "Shared control chat must remain from confirmed computer records")

        // 6. Cold restart offline while STILL paired & signed out of cloud -> cloud-only title stays gone, computer controls persist!
        let coldAfterLogout = AppStore(
            vault: vault,
            defaults: defaults,
            appVersion: "1.1.0",
            connect: { _ in fakeComputer },
            directAi: StubDirectAi(),
            cloudSyncApi: server,
            cloudCache: cache
        )
        #expect(!coldAfterLogout.conversations.contains(where: { $0.id == "conv_a_only" }))
        #expect(coldAfterLogout.conversations.contains(where: { $0.id == "conv_comp_only" }))
        #expect(coldAfterLogout.conversations.contains(where: { $0.id == "conv_shared" }))
    }

    @Test("Round 4 P0 shared chat clears Vault A transcript on sign-out, vault switch (manual & handoff), cold restart, and excludes Vault A text & fake cites from sends/uploads")
    @MainActor
    func round4SharedTranscriptIsolationAndCiteStripping() async throws {
        final class MemVault: CredentialStore, @unchecked Sendable {
            var creds: Credentials?
            var cloud: CloudAccountVault
            init(creds: Credentials?, cloud: CloudAccountVault) {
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
        final class OfflineComputer: Computer, @unchecked Sendable {
            let bootstrapResponse: Bootstrap
            var nextHandoff: CloudSyncHandoffResponse
            var failConversation = false
            private var cont: AsyncStream<LiveUpdate>.Continuation?
            init(bootstrap: Bootstrap, handoff: CloudSyncHandoffResponse) {
                self.bootstrapResponse = bootstrap
                self.nextHandoff = handoff
            }
            func goOffline() {
                failConversation = true
                cont?.yield(.waiting)
            }
            func bootstrap() async throws -> Bootstrap { bootstrapResponse }
            func conversation(_ id: String) async throws -> ConversationDetail {
                if failConversation { throw PlainError("Computer offline") }
                let data = try JSONSerialization.data(withJSONObject: [
                    "id": id,
                    "title": "Shared Work Chat",
                    "updatedAt": "2026-12-27T10:30:00Z",
                    "messages": [["id": "cm_ok", "role": "user", "content": "CONFIRMED_MAC_ONLY_MESSAGE"]],
                ])
                return try JSONDecoder().decode(ConversationDetail.self, from: data)
            }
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
            func requestCloudSyncHandoff() async throws -> CloudSyncHandoffResponse { nextHandoff }
            func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> {
                AsyncStream { c in
                    self.cont = c
                    c.yield(.connected)
                }
            }
            func stop() {}
        }
        final class RecordingDirectAi: DirectAiGateway, @unchecked Sendable {
            let lock = NSLock()
            var recordedMessages: [[DirectChatTurn]] = []
            var recordedSystemPrompts: [String] = []
            var replyText = "Clean answer[[cite:web_fake1]] with no dead chips."
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String {
                ["teyrinf1", "starter", "sig"].joined(separator: ".")
            }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String {
                let raw = #"{"subscriptionId":"sub_b","deviceId":"\#(deviceId)","plan":"professional","paidThrough":2000000000000,"expiresAt":2000000000000}"#
                let enc = Data(raw.utf8).base64EncodedString()
                    .replacingOccurrences(of: "+", with: "-")
                    .replacingOccurrences(of: "/", with: "_")
                    .replacingOccurrences(of: "=", with: "")
                return ["teyrin1", enc, "sig"].joined(separator: ".")
            }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(
                providerId: String,
                modelId: String,
                messages: [DirectChatTurn],
                systemPrompt: String?,
                billingUrl: String,
                authToken: String,
                onDelta: @escaping @Sendable (String) async -> Void
            ) async throws -> String {
                lock.withLock {
                    recordedMessages.append(messages)
                    recordedSystemPrompts.append(systemPrompt ?? "")
                }
                await onDelta(replyText)
                return replyText
            }
        }
        final class MultiVaultSyncServer: CloudSyncNetworkAPI, @unchecked Sendable {
            let lock = NSLock()
            var offlineNamespaces: Set<String> = []
            var pullByNamespace: [String: [SyncPlaintextRecord]] = [:]
            var pushedByNamespace: [String: [SyncPlaintextRecord]] = [:]
            func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
                let (isOffline, records) = lock.withLock { (offlineNamespaces.contains(keys.namespaceId), pullByNamespace[keys.namespaceId] ?? []) }
                if isOffline { throw PlainError("offline") }
                return SyncPullResult(nextCursor: sinceCursor + 1, records: sinceCursor == 0 ? records : [])
            }
            func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: [SyncPlaintextRecord]) async throws -> SyncPushResult {
                let isOffline = lock.withLock { offlineNamespaces.contains(keys.namespaceId) }
                if isOffline { throw PlainError("offline") }
                lock.withLock {
                    var list = pushedByNamespace[keys.namespaceId] ?? []
                    list.append(contentsOf: records)
                    pushedByNamespace[keys.namespaceId] = list
                }
                return SyncPushResult(accepted: records.count, cursor: 10, skippedIds: [])
            }
        }

        let keyA = CloudSyncCrypto.generateRecoveryKey()
        let keyB = CloudSyncCrypto.generateRecoveryKey()
        let nsA = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: keyA).namespaceId
        let nsB = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: keyB).namespaceId
        let vaultAMarker = "VAULT_A_ONLY_MARKER_42"

        func makeLic(_ dev: String) -> String {
            let raw = #"{"subscriptionId":"sub_s","deviceId":"\#(dev)","plan":"professional","paidThrough":2000000000000,"expiresAt":2000000000000}"#
            let enc = Data(raw.utf8).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
            return ["teyrin1", enc, "sig"].joined(separator: ".")
        }
        func makeHandoff(_ recoveryKey: String) throws -> CloudSyncHandoffResponse {
            let d = try JSONSerialization.data(withJSONObject: [
                "activationCode": "HANDOFF-B",
                "billingUrl": "https://billing.teyrin.app",
                "planId": "professional",
                "planName": "Plus",
                "recoveryKey": recoveryKey,
                "syncEnabled": true,
                "syncProviderKeys": false,
                "syncServiceUrl": "https://sync.teyrin.app",
            ])
            return try JSONDecoder().decode(CloudSyncHandoffResponse.self, from: d)
        }
        let bootstrapData = try JSONSerialization.data(withJSONObject: [
            "hostName": "Office Mac",
            "latestSeq": 5,
            "models": [],
            "conversations": [
                ["id": "conv_comp_only", "title": "Computer Only Chat", "updatedAt": "2026-12-27T10:00:00Z"],
                ["id": "conv_shared", "title": "Shared Work Chat", "updatedAt": "2026-12-27T10:30:00Z"],
            ],
            "projects": [],
            "codeWorkspaces": [],
            "pendingApprovals": [],
            "automations": [],
            "bypassPermissions": false,
        ])
        let bootstrap = try JSONDecoder().decode(Bootstrap.self, from: bootstrapData)
        let creds = Credentials(serverUrl: "https://mac.local:8443", accessToken: "tok", deviceId: "mac-s", hostName: "Office Mac", fingerprint: "fp")
        let server = MultiVaultSyncServer()
        server.pullByNamespace[nsA] = [
            SyncPlaintextRecord(
                id: "conv_shared",
                kind: "conversation_delta",
                payload: [
                    "title": .string("Shared Work Chat"),
                    "messages": .array([
                        .object(["role": .string("user"), "content": .string("Vault A prompt \(vaultAMarker) [[cite:web_old]]")]),
                    ]),
                ],
                revision: 1,
                updatedAt: "2026-12-27T11:00:00Z"
            ),
            SyncPlaintextRecord(
                id: "conv_a_only",
                kind: "conversation_delta",
                payload: [
                    "title": .string("Vault A Private"),
                    "messages": .array([.object(["role": .string("user"), "content": .string(vaultAMarker)])]),
                ],
                revision: 1,
                updatedAt: "2026-12-27T11:05:00Z"
            ),
        ]
        server.pullByNamespace[nsB] = []

        // Case 1: Sign-out clears Vault A transcript on shared chat (computer detail unavailable).
        let disk1 = FileManager.default.temporaryDirectory.appending(path: "teyrin-r4s1-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: disk1) }
        let cache1 = DiskCloudCacheStore(fileURL: disk1)
        let vault1 = MemVault(creds: creds, cloud: CloudAccountVault(deviceId: "dev_s1", licenceToken: makeLic("dev_s1"), planId: "professional", planName: "Plus", recoveryKey: keyA, syncEnabled: true))
        let comp1 = OfflineComputer(bootstrap: bootstrap, handoff: try makeHandoff(keyB))
        let direct1 = RecordingDirectAi()
        let defaults1 = UserDefaults(suiteName: "teyrin-r4s1-\(UUID().uuidString)")!
        defaults1.set(true, forKey: "hasRun")
        let app1 = AppStore(vault: vault1, defaults: defaults1, appVersion: "1.1.0", connect: { _ in comp1 }, directAi: direct1, cloudSyncApi: server, cloudCache: cache1)
        app1.activate()
        try await Task.sleep(for: .milliseconds(250))
        comp1.goOffline()
        try await Task.sleep(for: .milliseconds(100))
        await app1.syncCloudVaultNow(silent: false)
        app1.open(app1.conversations.first(where: { $0.id == "conv_shared" })!)
        try await Task.sleep(for: .milliseconds(100))
        #expect(app1.chat.messages.contains(where: { $0.content.contains(vaultAMarker) }))
        app1.signOutCloudAccount()
        #expect(app1.chat.id == "conv_shared")
        #expect(app1.chat.messages.isEmpty, "Shared chat must clear Vault A text on sign-out when computer detail is unavailable")
        #expect(app1.chat.reconnectPrompt != nil)
        #expect(app1.conversations.contains(where: { $0.id == "conv_comp_only" }))

        // Case 1b: When computer-confirmed detail IS cached, sign-out restores ONLY computer message.
        let disk1b = FileManager.default.temporaryDirectory.appending(path: "teyrin-r4s1b-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: disk1b) }
        let cache1b = DiskCloudCacheStore(fileURL: disk1b)
        let vault1b = MemVault(creds: creds, cloud: CloudAccountVault(deviceId: "dev_s1b", licenceToken: makeLic("dev_s1b"), planId: "professional", planName: "Plus", recoveryKey: keyA, syncEnabled: true))
        let comp1b = OfflineComputer(bootstrap: bootstrap, handoff: try makeHandoff(keyB))
        comp1b.failConversation = false
        let defaults1b = UserDefaults(suiteName: "teyrin-r4s1b-\(UUID().uuidString)")!
        defaults1b.set(true, forKey: "hasRun")
        let app1b = AppStore(vault: vault1b, defaults: defaults1b, appVersion: "1.1.0", connect: { _ in comp1b }, directAi: direct1, cloudSyncApi: server, cloudCache: cache1b)
        app1b.activate()
        try await Task.sleep(for: .milliseconds(250))
        await app1b.syncCloudVaultNow(silent: false)
        app1b.open(app1b.conversations.first(where: { $0.id == "conv_shared" })!)
        try await Task.sleep(for: .milliseconds(150))
        #expect(app1b.chat.messages.contains(where: { $0.content.contains("CONFIRMED_MAC_ONLY_MESSAGE") }))
        app1b.signOutCloudAccount()
        #expect(app1b.chat.messages.allSatisfy { !$0.content.contains(vaultAMarker) })
        #expect(app1b.chat.messages.contains(where: { $0.content.contains("CONFIRMED_MAC_ONLY_MESSAGE") }))

        // Case 2 + 3 + 4: Manual switch A -> B clears Vault A text; next prompt & Vault B upload exclude Vault A text & fake cite markers; cold restart stays clean; offline A edit recovers once!
        let disk2 = FileManager.default.temporaryDirectory.appending(path: "teyrin-r4s2-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: disk2) }
        let cache2 = DiskCloudCacheStore(fileURL: disk2)
        let vault2 = MemVault(creds: creds, cloud: CloudAccountVault(deviceId: "dev_s2", licenceToken: makeLic("dev_s2"), planId: "professional", planName: "Plus", recoveryKey: keyA, syncEnabled: true))
        let comp2 = OfflineComputer(bootstrap: bootstrap, handoff: try makeHandoff(keyB))
        let direct2 = RecordingDirectAi()
        let defaults2 = UserDefaults(suiteName: "teyrin-r4s2-\(UUID().uuidString)")!
        defaults2.set(true, forKey: "hasRun")
        let app2 = AppStore(vault: vault2, defaults: defaults2, appVersion: "1.1.0", connect: { _ in comp2 }, directAi: direct2, cloudSyncApi: server, cloudCache: cache2)
        app2.activate()
        try await Task.sleep(for: .milliseconds(250))
        comp2.goOffline()
        try await Task.sleep(for: .milliseconds(100))
        await app2.syncCloudVaultNow(silent: false)
        app2.open(app2.conversations.first(where: { $0.id == "conv_shared" })!)
        try await Task.sleep(for: .milliseconds(100))
        #expect(app2.chat.messages.contains(where: { $0.content.contains(vaultAMarker) }))

        // Queue offline edit in Vault A before switching to Vault B.
        server.offlineNamespaces.insert(nsA)
        await app2.rename("conv_a_only", to: "Vault A Pending Edit")
        // Manual switch to Vault B.
        await app2.connectCloudSyncVault(keyB)
        #expect(app2.chat.id == "conv_shared")
        #expect(app2.chat.messages.isEmpty, "Manual switch A -> B must clear Vault A text on shared chat")
        #expect(app2.chat.reconnectPrompt != nil)

        app2.setPreferCloudChat(true)
        app2.chat.draft = "New question in Vault B"
        await app2.send()
        try await Task.sleep(for: .milliseconds(200))

        let sent1 = direct2.recordedMessages.last ?? []
        #expect(!sent1.contains(where: { $0.content.contains(vaultAMarker) }), "Vault A text must never reach model after switch to Vault B")
        #expect(!sent1.contains(where: { $0.content.contains("[[cite:") }), "Outgoing history must strip cite markers")
        #expect(app2.chat.messages.allSatisfy { !$0.content.contains("[[cite:") && !$0.content.contains(vaultAMarker) })
        #expect(direct2.recordedSystemPrompts.last?.contains("never emit [[cite:...]]") == true)
        let pushedB = server.pushedByNamespace[nsB] ?? []
        #expect(pushedB.allSatisfy { !$0.payload.description.contains(vaultAMarker) }, "Vault B upload must exclude Vault A text")

        // Also verify paired handoff switch clears Vault A text when reopening Vault A then handoff to Vault B.
        server.offlineNamespaces.remove(nsA)
        await app2.connectCloudSyncVault(keyA)
        try await Task.sleep(for: .milliseconds(150))
        let recoveredA = (server.pushedByNamespace[nsA] ?? []).filter { $0.id == "conv_a_only" }
        #expect(recoveredA.count == 1, "Queued Vault A edit must recover exactly once")
        app2.open(app2.conversations.first(where: { $0.id == "conv_shared" })!)
        try await Task.sleep(for: .milliseconds(100))
        await app2.importCloudFromPairedComputer()
        #expect(app2.chat.messages.isEmpty, "Handoff switch A -> B must clear Vault A text on shared chat")

        // Cold restart on Vault B: reopen conv_shared & send follow-up -> still zero Vault A text!
        let coldB = AppStore(vault: vault2, defaults: defaults2, appVersion: "1.1.0", connect: { _ in comp2 }, directAi: direct2, cloudSyncApi: server, cloudCache: cache2)
        coldB.open(coldB.conversations.first(where: { $0.id == "conv_shared" })!)
        coldB.setPreferCloudChat(true)
        coldB.chat.draft = "Post-restart Vault B follow-up"
        await coldB.send()
        try await Task.sleep(for: .milliseconds(200))
        let sentCold = direct2.recordedMessages.last ?? []
        #expect(!sentCold.contains(where: { $0.content.contains(vaultAMarker) }), "Post-restart Vault B send must exclude Vault A text")
        #expect((server.pushedByNamespace[nsB] ?? []).allSatisfy { !$0.payload.description.contains(vaultAMarker) })
    }

    @Test("Round 5 P0 streamed computer reply never promotes earlier Vault A messages on sign-out, manual switch, mid-reply switch, handoff, or restart")
    @MainActor
    func round5PerMessageProvenanceAfterStreamedReply() async throws {
        final class MemVault: CredentialStore, @unchecked Sendable {
            var creds: Credentials?
            var cloud: CloudAccountVault
            init(creds: Credentials?, cloud: CloudAccountVault) {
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
        final class StreamingComputer: Computer, @unchecked Sendable {
            let bootstrapResponse: Bootstrap
            var nextHandoff: CloudSyncHandoffResponse
            var failConversation = true
            var seq = 10
            private var cont: AsyncStream<LiveUpdate>.Continuation?
            init(bootstrap: Bootstrap, handoff: CloudSyncHandoffResponse) {
                self.bootstrapResponse = bootstrap
                self.nextHandoff = handoff
            }
            func goOffline() {
                failConversation = true
                cont?.yield(.waiting)
            }
            func emitEvent(type: String, payload: [String: Any]) throws {
                seq += 1
                let raw = try JSONSerialization.data(withJSONObject: [
                    "seq": seq,
                    "type": type,
                    "payload": payload,
                ])
                let event = try JSONDecoder().decode(LiveEvent.self, from: raw)
                cont?.yield(.event(event))
            }
            func emitStreamedReply(convId: String, runId: String, text: String, finish: Bool = true) throws {
                try emitEvent(type: "chat.run_started", payload: ["conversationId": convId, "runId": runId])
                try emitEvent(type: "chat.event", payload: [
                    "conversationId": convId,
                    "runId": runId,
                    "chatEvent": ["type": "chat.delta", "content": text],
                ])
                if finish {
                    try emitEvent(type: "chat.event", payload: [
                        "conversationId": convId,
                        "runId": runId,
                        "chatEvent": ["type": "chat.completed"],
                    ])
                    try emitEvent(type: "chat.run_finished", payload: ["conversationId": convId, "runId": runId])
                }
            }
            func emitFinish(convId: String, runId: String) throws {
                try emitEvent(type: "chat.event", payload: [
                    "conversationId": convId,
                    "runId": runId,
                    "chatEvent": ["type": "chat.completed"],
                ])
                try emitEvent(type: "chat.run_finished", payload: ["conversationId": convId, "runId": runId])
            }
            func bootstrap() async throws -> Bootstrap { bootstrapResponse }
            func conversation(_ id: String) async throws -> ConversationDetail {
                if failConversation { throw PlainError("Computer history unavailable") }
                let data = try JSONSerialization.data(withJSONObject: [
                    "id": id,
                    "title": "Shared Work Chat",
                    "updatedAt": "2026-12-28T08:00:00Z",
                    "messages": [["id": "cm_verified", "role": "user", "content": "VERIFIED_COMPUTER_HISTORY_99"]],
                ])
                return try JSONDecoder().decode(ConversationDetail.self, from: data)
            }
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
            func requestCloudSyncHandoff() async throws -> CloudSyncHandoffResponse { nextHandoff }
            func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> {
                AsyncStream { c in
                    self.cont = c
                    c.yield(.connected)
                }
            }
            func stop() {}
        }
        final class RecordingDirectAi: DirectAiGateway, @unchecked Sendable {
            let lock = NSLock()
            var recordedMessages: [[DirectChatTurn]] = []
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String {
                ["teyrinf1", "starter", "sig"].joined(separator: ".")
            }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String {
                let raw = #"{"subscriptionId":"sub_r5","deviceId":"\#(deviceId)","plan":"professional","paidThrough":2000000000000,"expiresAt":2000000000000}"#
                let enc = Data(raw.utf8).base64EncodedString()
                    .replacingOccurrences(of: "+", with: "-")
                    .replacingOccurrences(of: "/", with: "_")
                    .replacingOccurrences(of: "=", with: "")
                return ["teyrin1", enc, "sig"].joined(separator: ".")
            }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(
                providerId: String,
                modelId: String,
                messages: [DirectChatTurn],
                systemPrompt: String?,
                billingUrl: String,
                authToken: String,
                onDelta: @escaping @Sendable (String) async -> Void
            ) async throws -> String {
                lock.withLock { recordedMessages.append(messages) }
                let reply = "Fresh Vault B reply"
                await onDelta(reply)
                return reply
            }
        }
        final class MultiVaultSyncServer: CloudSyncNetworkAPI, @unchecked Sendable {
            let lock = NSLock()
            var pullByNamespace: [String: [SyncPlaintextRecord]] = [:]
            var pushedByNamespace: [String: [SyncPlaintextRecord]] = [:]
            func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
                let records = lock.withLock { pullByNamespace[keys.namespaceId] ?? [] }
                return SyncPullResult(nextCursor: sinceCursor + 1, records: sinceCursor == 0 ? records : [])
            }
            func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: [SyncPlaintextRecord]) async throws -> SyncPushResult {
                lock.withLock {
                    var list = pushedByNamespace[keys.namespaceId] ?? []
                    list.append(contentsOf: records)
                    pushedByNamespace[keys.namespaceId] = list
                }
                return SyncPushResult(accepted: records.count, cursor: 10, skippedIds: [])
            }
        }

        let keyA = CloudSyncCrypto.generateRecoveryKey()
        let keyB = CloudSyncCrypto.generateRecoveryKey()
        let nsA = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: keyA).namespaceId
        let nsB = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: keyB).namespaceId
        let vaultAStreamMarker = "VAULT_A_STREAM_MARKER_77"
        func makeLic(_ dev: String) -> String {
            let raw = #"{"subscriptionId":"sub_r5","deviceId":"\#(dev)","plan":"professional","paidThrough":2000000000000,"expiresAt":2000000000000}"#
            let enc = Data(raw.utf8).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
            return ["teyrin1", enc, "sig"].joined(separator: ".")
        }
        func makeHandoff(_ recoveryKey: String) throws -> CloudSyncHandoffResponse {
            let d = try JSONSerialization.data(withJSONObject: [
                "activationCode": "HANDOFF-R5-B",
                "billingUrl": "https://billing.teyrin.app",
                "planId": "professional",
                "planName": "Plus",
                "recoveryKey": recoveryKey,
                "syncEnabled": true,
                "syncProviderKeys": false,
                "syncServiceUrl": "https://sync.teyrin.app",
            ])
            return try JSONDecoder().decode(CloudSyncHandoffResponse.self, from: d)
        }
        let bootstrapData = try JSONSerialization.data(withJSONObject: [
            "hostName": "Office Mac",
            "latestSeq": 5,
            "models": [],
            "conversations": [["id": "conv_shared", "title": "Shared Work Chat", "updatedAt": "2026-12-28T08:00:00Z"]],
            "projects": [],
            "codeWorkspaces": [],
            "pendingApprovals": [],
            "automations": [],
            "bypassPermissions": false,
        ])
        let bootstrap = try JSONDecoder().decode(Bootstrap.self, from: bootstrapData)
        let creds = Credentials(serverUrl: "https://mac.local:8443", accessToken: "tok", deviceId: "mac-r5", hostName: "Office Mac", fingerprint: "fp")
        let server = MultiVaultSyncServer()
        server.pullByNamespace[nsA] = [
            SyncPlaintextRecord(
                id: "conv_shared",
                kind: "conversation_delta",
                payload: [
                    "title": .string("Shared Work Chat"),
                    "messages": .array([.object(["role": .string("user"), "content": .string("Vault A history \(vaultAStreamMarker)")])]),
                ],
                revision: 1,
                updatedAt: "2026-12-28T08:05:00Z"
            ),
        ]
        server.pullByNamespace[nsB] = []

        func makeStore(devId: String, comp: StreamingComputer, direct: RecordingDirectAi, cache: DiskCloudCacheStore, vault: MemVault, defaults: UserDefaults) -> AppStore {
            vault.cloud = CloudAccountVault(deviceId: devId, licenceToken: makeLic(devId), planId: "professional", planName: "Plus", recoveryKey: keyA, syncEnabled: true, preferCloudChat: true)
            return AppStore(vault: vault, defaults: defaults, appVersion: "1.1.0", connect: { _ in comp }, directAi: direct, cloudSyncApi: server, cloudCache: cache)
        }

        // Case 1: Sign-out after streamed computer reply removes Vault A marker while keeping computer reply clean.
        let disk1 = FileManager.default.temporaryDirectory.appending(path: "teyrin-r5s1-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: disk1) }
        let comp1 = StreamingComputer(bootstrap: bootstrap, handoff: try makeHandoff(keyB))
        let direct1 = RecordingDirectAi()
        let app1 = makeStore(devId: "dev_r5_1", comp: comp1, direct: direct1, cache: DiskCloudCacheStore(fileURL: disk1), vault: MemVault(creds: creds, cloud: CloudAccountVault()), defaults: { let d = UserDefaults(suiteName: "teyrin-r5s1-\(UUID().uuidString)")!; d.set(true, forKey: "hasRun"); return d }())
        app1.activate()
        try await Task.sleep(for: .milliseconds(200))
        comp1.goOffline()
        try await Task.sleep(for: .milliseconds(80))
        await app1.syncCloudVaultNow(silent: false)
        app1.open(app1.conversations.first(where: { $0.id == "conv_shared" })!)
        try await Task.sleep(for: .milliseconds(80))
        #expect(app1.chat.messages.contains(where: { $0.content.contains(vaultAStreamMarker) }))
        try comp1.emitStreamedReply(convId: "conv_shared", runId: "run_r5_1", text: "Computer reply 1")
        try await Task.sleep(for: .milliseconds(120))
        #expect(app1.chat.messages.contains(where: { $0.content.contains("Computer reply 1") }))
        #expect(app1.chat.transcriptOrigin == .empty, "Mixed cloud + computer transcript must fail closed")
        app1.signOutCloudAccount()
        #expect(app1.chat.messages.allSatisfy { !$0.content.contains(vaultAStreamMarker) }, "Vault A text must disappear on sign-out after streamed reply")
        #expect(app1.chat.messages.contains(where: { $0.content.contains("Computer reply 1") }))

        // Case 2: Manual vault switch A -> B after reply AND mid-reply switch, then send -> zero Vault A marker in AI request or upload.
        let disk2 = FileManager.default.temporaryDirectory.appending(path: "teyrin-r5s2-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: disk2) }
        let comp2 = StreamingComputer(bootstrap: bootstrap, handoff: try makeHandoff(keyB))
        let direct2 = RecordingDirectAi()
        let app2 = makeStore(devId: "dev_r5_2", comp: comp2, direct: direct2, cache: DiskCloudCacheStore(fileURL: disk2), vault: MemVault(creds: creds, cloud: CloudAccountVault()), defaults: { let d = UserDefaults(suiteName: "teyrin-r5s2-\(UUID().uuidString)")!; d.set(true, forKey: "hasRun"); return d }())
        app2.activate()
        try await Task.sleep(for: .milliseconds(200))
        comp2.goOffline()
        try await Task.sleep(for: .milliseconds(80))
        await app2.syncCloudVaultNow(silent: false)
        app2.open(app2.conversations.first(where: { $0.id == "conv_shared" })!)
        try await Task.sleep(for: .milliseconds(80))
        #expect(app2.chat.messages.contains(where: { $0.content.contains(vaultAStreamMarker) }))
        try comp2.emitStreamedReply(convId: "conv_shared", runId: "run_r5_2", text: "Computer partial reply", finish: false)
        try await Task.sleep(for: .milliseconds(100))
        #expect(app2.chat.messages.contains(where: { $0.content.contains("Computer partial reply") }))
        await app2.connectCloudSyncVault(keyB)
        #expect(app2.chat.messages.allSatisfy { !$0.content.contains(vaultAStreamMarker) }, "Mid-reply switch A -> B must remove Vault A text")
        try comp2.emitFinish(convId: "conv_shared", runId: "run_r5_2")
        try await Task.sleep(for: .milliseconds(80))
        app2.setPreferCloudChat(true)
        app2.chat.draft = "New Vault B question after mid-reply switch"
        await app2.send()
        try await Task.sleep(for: .milliseconds(150))
        let sends2 = direct2.lock.withLock { direct2.recordedMessages }
        let pushesB2 = server.lock.withLock { server.pushedByNamespace[nsB] ?? [] }
        #expect(sends2.count == 1, "Fresh Vault B AI request must proceed")
        #expect(pushesB2.count == 1, "Fresh Vault B upload must proceed")
        #expect(sends2.last!.allSatisfy { !$0.content.contains(vaultAStreamMarker) })
        #expect(pushesB2.allSatisfy { !$0.payload.description.contains(vaultAStreamMarker) })

        // Case 3: Pairing handoff A -> B after streamed reply + cold restart -> still zero Vault A marker.
        let disk3 = FileManager.default.temporaryDirectory.appending(path: "teyrin-r5s3-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: disk3) }
        let cache3 = DiskCloudCacheStore(fileURL: disk3)
        let vault3 = MemVault(creds: creds, cloud: CloudAccountVault())
        let defaults3 = UserDefaults(suiteName: "teyrin-r5s3-\(UUID().uuidString)")!
        defaults3.set(true, forKey: "hasRun")
        let comp3 = StreamingComputer(bootstrap: bootstrap, handoff: try makeHandoff(keyB))
        let direct3 = RecordingDirectAi()
        let app3 = makeStore(devId: "dev_r5_3", comp: comp3, direct: direct3, cache: cache3, vault: vault3, defaults: defaults3)
        app3.activate()
        try await Task.sleep(for: .milliseconds(200))
        comp3.goOffline()
        try await Task.sleep(for: .milliseconds(80))
        await app3.syncCloudVaultNow(silent: false)
        app3.open(app3.conversations.first(where: { $0.id == "conv_shared" })!)
        try await Task.sleep(for: .milliseconds(80))
        #expect(app3.chat.messages.contains(where: { $0.content.contains(vaultAStreamMarker) }))
        try comp3.emitStreamedReply(convId: "conv_shared", runId: "run_r5_3", text: "Computer reply 3")
        try await Task.sleep(for: .milliseconds(100))
        #expect(app3.chat.messages.contains(where: { $0.content.contains("Computer reply 3") }))
        await app3.importCloudFromPairedComputer()
        #expect(app3.chat.messages.allSatisfy { !$0.content.contains(vaultAStreamMarker) })
        let cold3 = AppStore(vault: vault3, defaults: defaults3, appVersion: "1.1.0", connect: { _ in comp3 }, directAi: direct3, cloudSyncApi: server, cloudCache: cache3)
        cold3.open(cold3.conversations.first(where: { $0.id == "conv_shared" })!)
        cold3.setPreferCloudChat(true)
        cold3.chat.draft = "Post-restart Vault B check"
        await cold3.send()
        try await Task.sleep(for: .milliseconds(150))
        #expect(direct3.lock.withLock { direct3.recordedMessages.last ?? [] }.allSatisfy { !$0.content.contains(vaultAStreamMarker) })
        #expect(server.lock.withLock { server.pushedByNamespace[nsB] ?? [] }.allSatisfy { !$0.payload.description.contains(vaultAStreamMarker) })

        // Case 4: Positive control — verified computer history remains available across sign-out and switch.
        let disk4 = FileManager.default.temporaryDirectory.appending(path: "teyrin-r5s4-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: disk4) }
        let comp4 = StreamingComputer(bootstrap: bootstrap, handoff: try makeHandoff(keyB))
        comp4.failConversation = false
        let direct4 = RecordingDirectAi()
        let app4 = makeStore(devId: "dev_r5_4", comp: comp4, direct: direct4, cache: DiskCloudCacheStore(fileURL: disk4), vault: MemVault(creds: creds, cloud: CloudAccountVault()), defaults: { let d = UserDefaults(suiteName: "teyrin-r5s4-\(UUID().uuidString)")!; d.set(true, forKey: "hasRun"); return d }())
        app4.activate()
        try await Task.sleep(for: .milliseconds(200))
        await app4.syncCloudVaultNow(silent: false)
        app4.open(app4.conversations.first(where: { $0.id == "conv_shared" })!)
        try await Task.sleep(for: .milliseconds(120))
        try comp4.emitStreamedReply(convId: "conv_shared", runId: "run_r5_4", text: "Verified computer reply 4")
        try await Task.sleep(for: .milliseconds(120))
        app4.signOutCloudAccount()
        #expect(app4.chat.messages.contains(where: { $0.content.contains("VERIFIED_COMPUTER_HISTORY_99") }))
        #expect(app4.chat.messages.allSatisfy { !$0.content.contains(vaultAStreamMarker) })
    }

    @Test("ChiefOfStaffResponse and MissionControlCampaign decode leniently including worktreeMissing")
    func chiefOfStaffAndWorktreeMissingDecoding() throws {
        let mcJson = #"{"campaigns":[{"goalRunId":"g1","title":"Old run","status":"awaiting_merge_approval","worktreeMissing":true}]}"#
        let mc = try JSONDecoder().decode(MissionControlResponse.self, from: Data(mcJson.utf8))
        #expect(mc.campaigns.count == 1)
        #expect(mc.campaigns[0].worktreeMissing == true)
        #expect(mc.campaigns[0].isActivelyRunning == false)

        let briefJson = #"{"briefing":{"generatedAt":"2026-12-28T18:00:00Z","headline":"Calm day","summary":"1 specialist ready","sections":[{"kind":"today","title":"Today","items":["Standup"]}],"proposals":[{"id":"p1","targetAgentId":"a1","targetAgentName":"PA","objective":"Check mail","rationale":"Unread","estimatedCostUsdCents":10,"requiresOwnerApproval":true}],"usedAiSynthesis":true},"activeSpecialistCount":1}"#
        let cos = try JSONDecoder().decode(ChiefOfStaffResponse.self, from: Data(briefJson.utf8))
        #expect(cos.activeSpecialistCount == 1)
        #expect(cos.briefing?.headline == "Calm day")
        #expect(cos.briefing?.sections.first?.title == "Today")
        #expect(cos.briefing?.proposals.first?.id == "p1")
        #expect(cos.briefing?.usedAiSynthesis == true)
    }

    @Test("Round 9 Blocker 1: unpair and leaveDemo clear brief/runs, late reply discarded, Demo counts approvals, blocked approval stays truthful")
    @MainActor
    func round9ChiefOfStaffResetGenerationAndTruthfulness() async throws {
        final class FakeVault: CredentialStore, @unchecked Sendable {
            var creds: Credentials?
            var cloud = CloudAccountVault()
            func load() -> Credentials? { creds }
            func save(_ credentials: Credentials) throws { creds = credentials }
            func clear() { creds = nil }
            func loadCloudAccount() -> CloudAccountVault { cloud }
            func saveCloudAccount(_ account: CloudAccountVault) throws { cloud = account }
            func clearCloudAccount() { cloud = CloudAccountVault() }
        }
        final class DelayedBriefComputer: Computer, @unchecked Sendable {
            private let lock = NSLock()
            private var cont: CheckedContinuation<ChiefOfStaffResponse, Never>?
            var approveResponse: ChiefOfStaffApproveResponse = try! JSONDecoder().decode(
                ChiefOfStaffApproveResponse.self,
                from: Data(#"{"ok":false,"status":"blocked","summary":"Paused","targetAgentName":"PA","blockedReason":"Specialist is paused"}"#.utf8)
            )
            func waitForBriefCall() async {
                while true {
                    let ready = lock.withLock { cont != nil }
                    if ready { return }
                    try? await Task.sleep(for: .milliseconds(5))
                }
            }
            func resolveBrief(_ response: ChiefOfStaffResponse) {
                let c = lock.withLock { () -> CheckedContinuation<ChiefOfStaffResponse, Never>? in
                    let tmp = cont; cont = nil; return tmp
                }
                c?.resume(returning: response)
            }
            func bootstrap() async throws -> Bootstrap {
                let raw = #"{"hostName":"Computer A","protocolVersion":"1","models":[],"conversations":[],"projects":[],"pendingApprovals":[],"automations":[],"bypassPermissions":false,"latestSeq":0}"#
                return try JSONDecoder().decode(Bootstrap.self, from: Data(raw.utf8))
            }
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
            func chiefOfStaff() async throws -> ChiefOfStaffResponse {
                ChiefOfStaffResponse(briefing: nil, activeSpecialistCount: 1)
            }
            func runChiefOfStaffBrief() async throws -> ChiefOfStaffResponse {
                await withCheckedContinuation { c in lock.withLock { cont = c } }
            }
            func approveChiefOfStaffProposal(id: String) async throws -> ChiefOfStaffApproveResponse {
                approveResponse
            }
            func missionControl() async throws -> MissionControlResponse {
                let raw = #"{"campaigns":[{"goalRunId":"g1","title":"Run A","status":"paused","worktreeMissing":false}]}"#
                return try JSONDecoder().decode(MissionControlResponse.self, from: Data(raw.utf8))
            }
            func updates(lastSequence: @escaping @Sendable () async -> Int) -> AsyncStream<LiveUpdate> {
                AsyncStream { $0.yield(.connected) }
            }
            func stop() {}
        }

        let suite = "teyrin-r9-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.set(true, forKey: "hasRun")
        let vault = FakeVault()
        vault.creds = Credentials(serverUrl: "https://comp-a.ts.net", accessToken: "tok", deviceId: "comp-a", hostName: "Computer A", fingerprint: "fp")
        let delayed = DelayedBriefComputer()
        let store = AppStore(vault: vault, defaults: defaults, appVersion: "1.0.0", connect: { _ in delayed })
        store.activate()
        await Self.waitUntil { store.connection == .connected }

        // Start a brief request on Computer A, then unpair before it returns.
        let briefTask = Task { await store.runChiefOfStaffBrief() }
        await delayed.waitForBriefCall()
        store.unpair()
        #expect(store.phase == .unpaired)
        #expect(store.chiefOfStaffBriefing == nil)
        #expect(store.codingRuns.isEmpty)
        #expect(store.isBriefBusy == false)

        let staleResponse = try JSONDecoder().decode(
            ChiefOfStaffResponse.self,
            from: Data(#"{"briefing":{"generatedAt":"2026-12-28T18:00:00Z","headline":"STALE COMPUTER A","summary":"Leak","sections":[],"proposals":[],"dismissedProposalIds":[],"coverage":[]},"activeSpecialistCount":1}"#.utf8)
        )
        delayed.resolveBrief(staleResponse)
        await briefTask.value
        #expect(store.chiefOfStaffBriefing == nil)

        // Demo brief must count waiting approvals honestly and leaveDemo clears state.
        store.startDemo()
        await store.runChiefOfStaffBrief()
        if !store.approvals.isEmpty {
            #expect(store.chiefOfStaffBriefing?.headline != "Everything is quiet today.")
        }
        store.leaveDemo()
        #expect(store.chiefOfStaffBriefing == nil)
        #expect(store.codingRuns.isEmpty)
        #expect(store.isBriefBusy == false)

        // Truthful blocked approval surfaces blockedReason instead of "has it".
        vault.creds = Credentials(serverUrl: "https://comp-a.ts.net", accessToken: "tok", deviceId: "comp-a", hostName: "Computer A", fingerprint: "fp")
        let store2 = AppStore(vault: vault, defaults: defaults, appVersion: "1.0.0", connect: { _ in delayed })
        store2.activate()
        await Self.waitUntil { store2.connection == .connected }
        let prop = try JSONDecoder().decode(
            ChiefOfStaffProposal.self,
            from: Data(#"{"id":"prop_1","targetAgentId":"a1","targetAgentName":"PA","objective":"Check mail","rationale":"Unread","estimatedCostUsdCents":10,"requiresOwnerApproval":true}"#.utf8)
        )
        await store2.approveChiefOfStaffProposal(prop)
        #expect(store2.notice == "Specialist is paused")

        // Round 10: completed proposal toast says "Draft ready from ..." and resultSummary decodes.
        let completedProp = try JSONDecoder().decode(
            ChiefOfStaffProposal.self,
            from: Data(#"{"id":"prop_done","targetAgentId":"a1","targetAgentName":"PA","objective":"Draft reply","rationale":"Unread","estimatedCostUsdCents":10,"requiresOwnerApproval":true,"status":"completed","resultSummary":"Draft reply ready for review."}"#.utf8)
        )
        #expect(completedProp.resultSummary == "Draft reply ready for review.")
        delayed.approveResponse = try JSONDecoder().decode(
            ChiefOfStaffApproveResponse.self,
            from: Data(#"{"ok":true,"status":"completed","summary":"Draft reply ready for review.","targetAgentName":"PA"}"#.utf8)
        )
        await store2.approveChiefOfStaffProposal(completedProp)
        #expect(store2.notice == "Draft ready from PA.")
        defaults.removePersistentDomain(forName: suite)
    }
}
