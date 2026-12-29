import Compression
import CoreGraphics
import Foundation
import ImageIO
import PDFKit
import Testing
import UniformTypeIdentifiers
@testable import TeyrinCore

@Suite("Phase S2.5 & Phase A — Standalone Tool Loop, Multimodal, E2EE Memory, ZDR Isolation, Approvals, StoreKit & Consent")
struct PhaseS25MobileStandaloneTests {

    private static func fakeLicence(plan: String = "professional") -> String {
        let raw = #"{"subscriptionId":"apple_10001","deviceId":"dev-ios-1","plan":"\#(plan)","paidThrough":2000000000000,"expiresAt":2000000000000}"#
        let b64 = Data(raw.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "teyrin1.\(b64).fakesig"
    }

    final class FakeVault: CredentialStore, @unchecked Sendable {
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

    final class RecordingSyncApi: CloudSyncNetworkAPI, @unchecked Sendable {
        private let lock = NSLock()
        var pullRecords: [SyncPlaintextRecord] = []
        var pushed: [SyncPlaintextRecord] = []
        var cursor: Int64 = 10

        func pull(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, sinceCursor: Int64) async throws -> SyncPullResult {
            lock.withLock {
                SyncPullResult(nextCursor: max(sinceCursor, cursor), records: sinceCursor < cursor ? pullRecords : [])
            }
        }

        func push(baseUrl: String, licenceToken: String, deviceName: String, keys: DerivedSyncKeys, records: [SyncPlaintextRecord]) async throws -> SyncPushResult {
            try lock.withLock {
                // Verify every pushed record passes E2EE crypto + safety checks!
                for rec in records {
                    _ = try CloudSyncCrypto.encryptSyncRecord(keys: keys, record: rec)
                }
                pushed.append(contentsOf: records)
                cursor += Int64(records.count)
                return SyncPushResult(accepted: records.count, cursor: cursor, skippedIds: [])
            }
        }
    }

    // MARK: Test Fixture Builders (Real PNG, Real PDF, Real ZIP/DOCX/XLSX)

    private static func makeTestPng(width: Int, height: Int) throws -> Data {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            throw PlainError("Failed to create CGContext")
        }
        ctx.setFillColor(red: 0.2, green: 0.5, blue: 0.8, alpha: 1.0)
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        guard let cgImage = ctx.makeImage() else { throw PlainError("Failed to create CGImage") }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil) else {
            throw PlainError("Failed to create PNG destination")
        }
        CGImageDestinationAddImage(dest, cgImage, nil)
        guard CGImageDestinationFinalize(dest) else { throw PlainError("Failed to finalize PNG") }
        return out as Data
    }

    private static func makeTestPdf(text: String) throws -> Data {
        let data = NSMutableData()
        var mediaBox = CGRect(x: 0, y: 0, width: 612, height: 792)
        guard let consumer = CGDataConsumer(data: data as CFMutableData),
              let ctx = CGContext(consumer: consumer, mediaBox: &mediaBox, nil)
        else { throw PlainError("Failed to create PDF context") }
        ctx.beginPDFPage(nil)
        let attr = NSAttributedString(string: text)
        let line = CTLineCreateWithAttributedString(attr)
        ctx.textPosition = CGPoint(x: 72, y: 700)
        CTLineDraw(line, ctx)
        ctx.endPDFPage()
        ctx.closePDF()
        return data as Data
    }

    /// Builds a valid uncompressed (method 0) or real Deflate-compressed (method 8) ZIP archive
    /// in pure Swift for DOCX/XLSX tests, optionally overriding `uncompSize` to test crafted headers.
    private static func makeZip(
        entries: [(name: String, content: Data, claimedUncompressedSize: UInt32?)],
        deflate: Bool
    ) throws -> Data {
        var out = Data()
        var centralDir = Data()

        func appendU16(_ d: inout Data, _ v: UInt16) {
            d.append(UInt8(v & 0xFF))
            d.append(UInt8((v >> 8) & 0xFF))
        }
        func appendU32(_ d: inout Data, _ v: UInt32) {
            d.append(UInt8(v & 0xFF))
            d.append(UInt8((v >> 8) & 0xFF))
            d.append(UInt8((v >> 16) & 0xFF))
            d.append(UInt8((v >> 24) & 0xFF))
        }

        for entry in entries {
            let nameData = Data(entry.name.utf8)
            let localOffset = UInt32(out.count)
            let rawBytes = [UInt8](entry.content)
            let payload: Data
            let method: UInt16
            if deflate {
                method = 8
                let cap = max(rawBytes.count * 2 + 64, 128)
                var dst = [UInt8](repeating: 0, count: cap)
                let encodedCount = rawBytes.withUnsafeBufferPointer { srcPtr -> Int in
                    guard let base = srcPtr.baseAddress else { return 0 }
                    return compression_encode_buffer(&dst, cap, base, rawBytes.count, nil, COMPRESSION_ZLIB)
                }
                guard encodedCount > 0 else { throw PlainError("Deflate encode failed") }
                payload = Data(dst[0..<encodedCount])
            } else {
                method = 0
                payload = entry.content
            }
            let compSize = UInt32(payload.count)
            let uncompSize = entry.claimedUncompressedSize ?? UInt32(entry.content.count)

            // Local file header
            appendU32(&out, 0x04034b50)
            appendU16(&out, 20)
            appendU16(&out, 0)
            appendU16(&out, method)
            appendU16(&out, 0)
            appendU16(&out, 0)
            appendU32(&out, 0)
            appendU32(&out, compSize)
            appendU32(&out, uncompSize)
            appendU16(&out, UInt16(nameData.count))
            appendU16(&out, 0)
            out.append(nameData)
            out.append(payload)

            // Central directory header
            appendU32(&centralDir, 0x02014b50)
            appendU16(&centralDir, 20)
            appendU16(&centralDir, 20)
            appendU16(&centralDir, 0)
            appendU16(&centralDir, method)
            appendU16(&centralDir, 0)
            appendU16(&centralDir, 0)
            appendU32(&centralDir, 0)
            appendU32(&centralDir, compSize)
            appendU32(&centralDir, uncompSize)
            appendU16(&centralDir, UInt16(nameData.count))
            appendU16(&centralDir, 0)
            appendU16(&centralDir, 0)
            appendU16(&centralDir, 0)
            appendU16(&centralDir, 0)
            appendU32(&centralDir, 0)
            appendU32(&centralDir, localOffset)
            centralDir.append(nameData)
        }

        let cdOffset = UInt32(out.count)
        let cdSize = UInt32(centralDir.count)
        out.append(centralDir)

        // End of central directory
        appendU32(&out, 0x06054b50)
        appendU16(&out, 0)
        appendU16(&out, 0)
        appendU16(&out, UInt16(entries.count))
        appendU16(&out, UInt16(entries.count))
        appendU32(&out, cdSize)
        appendU32(&out, cdOffset)
        appendU16(&out, 0)
        return out
    }

    private static func makeStoredZip(entries: [(name: String, content: Data)]) -> Data {
        (try? makeZip(entries: entries.map { ($0.name, $0.content, nil) }, deflate: false)) ?? Data()
    }

    // MARK: 1. Apple Anti-Steering Guard

    @Test("Apple anti-steering guard: iOS catalog shows £7.99 / £13.99 / £34.99 only and zero web prices or external checkout links")
    func appleAntiSteeringCatalogGuard() throws {
        #expect(MobileStoreCatalog.plans.count == 3)
        let joined = MobileStoreCatalog.plans
            .map { "\($0.title) \($0.fallbackPriceLabel) \($0.summary) \($0.features.joined(separator: " "))" }
            .joined(separator: "\n")
            .lowercased()
        #expect(joined.contains("£7.99"))
        #expect(joined.contains("£13.99"))
        #expect(joined.contains("£34.99"))
        #expect(!joined.contains("stripe"))
        #expect(!joined.contains("£7 /"))
        #expect(!joined.contains("£12"))
        #expect(!joined.contains("£30"))
        #expect(!joined.contains("checkout"))
        #expect(!joined.contains("teyrin.app/pricing"))

        // Verify iOS subscription Swift files also contain zero external checkout links or web prices
        let iosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // TeyrinCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // TeyrinCore
            .deletingLastPathComponent() // ios
        for rel in ["Teyrin/SubscriptionSheetView.swift", "Teyrin/StoreKitSubscriptionManager.swift", "Teyrin/TeyrinApp.swift"] {
            let content = try String(contentsOf: iosRoot.appending(path: rel), encoding: .utf8).lowercased()
            #expect(!content.contains("buy.stripe.com"))
            #expect(!content.contains("teyrin.app/pricing"))
            #expect(!content.contains("billing.teyrin.app/checkout"))
            #expect(!content.contains("£12"))
            #expect(!content.contains("£30"))
        }
        // Confirm SubscriptionSheetView uses @Environment(StoreKitSubscriptionManager.self) and TeyrinApp starts listener at launch
        let sheetSrc = try String(contentsOf: iosRoot.appending(path: "Teyrin/SubscriptionSheetView.swift"), encoding: .utf8)
        let appSrc = try String(contentsOf: iosRoot.appending(path: "Teyrin/TeyrinApp.swift"), encoding: .utf8)
        #expect(sheetSrc.contains("@Environment(StoreKitSubscriptionManager.self)"))
        #expect(!sheetSrc.contains("@State private var manager = StoreKitSubscriptionManager()"))
        #expect(appSrc.contains("startAppLifetimeObserver"))
        #expect(appSrc.contains("recoverUnfinishedTransactions"))
    }

    // MARK: 2. StoreKit 2 Finish-Only-After-Verify & Unfinished Recovery (Codex #14c & Claude #10)

    @Test("Codex #14c & Claude #10: StoreKit finish() runs ONLY AFTER billing server confirms, and unfinished transactions recover on relaunch")
    func storeKitFinishOnlyAfterVerifyAndRelaunchRecovery() async {
        actor FinishTracker {
            var finishedIds: [String] = []
            func markFinished(_ id: String) { finishedIds.append(id) }
        }
        let tracker = FinishTracker()

        let tx1 = StoreKitPendingTransaction(id: "tx_deferred_1", productId: MobileStoreCatalog.skuPlus, jwsRepresentation: "jws.valid.1", isVerifiedByApple: true)
        let tx2 = StoreKitPendingTransaction(id: "tx_unverified_2", productId: MobileStoreCatalog.skuPro, jwsRepresentation: "jws.bad.2", isVerifiedByApple: false)

        // Billing offline on first attempt -> MUST NOT finish tx1!
        let attempt1 = await StoreKitTransactionProcessor.recoverUnfinished(
            [tx1, tx2],
            verifyWithBilling: { _, _ in false },
            finishTransaction: { id in await tracker.markFinished(id) }
        )
        #expect(attempt1.finishedIds.isEmpty)
        #expect(attempt1.remainingIds == ["tx_deferred_1", "tx_unverified_2"])
        #expect(await tracker.finishedIds.isEmpty)

        // Relaunch with billing back online (sheet never opened!) -> verifies tx1 & finishes ONLY tx1!
        let attempt2 = await StoreKitTransactionProcessor.recoverUnfinished(
            [tx1, tx2],
            verifyWithBilling: { jws, _ in jws == "jws.valid.1" },
            finishTransaction: { id in await tracker.markFinished(id) }
        )
        #expect(attempt2.finishedIds == ["tx_deferred_1"])
        #expect(attempt2.remainingIds == ["tx_unverified_2"])
        #expect(await tracker.finishedIds == ["tx_deferred_1"])
    }

    // MARK: 3. Live Apple Consumption Consent Sync (Claude #9)

    @Test("Claude #9: Apple consumption consent syncs live to billing, tracks failed withdrawal truthfully, and recovers on retry")
    @MainActor
    func appleConsumptionConsentLiveSyncAndFailureTruthfulness() async throws {
        final class ConsentFakeDirect: DirectAiGateway, @unchecked Sendable {
            var failNext = false
            var calls: [(licence: String, consent: Bool)] = []
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "teyrinf1.fake.sig" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { PhaseS25MobileStandaloneTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }
            func updateAppleConsumptionConsent(billingUrl: String, licence: String, consent: Bool) async throws -> Bool {
                calls.append((licence, consent))
                if failNext {
                    throw PlainError("Billing server unavailable (503)")
                }
                return consent
            }
        }

        let defaults = UserDefaults(suiteName: "s25.consent.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let lic = Self.fakeLicence(plan: "pro")
        let vault = FakeVault(cloud: CloudAccountVault(
            licenceToken: lic,
            planId: "pro",
            planName: "Pro",
            storeSubscriptionOrigin: "apple",
            consumptionConsent: false
        ))
        let direct = ConsentFakeDirect()
        let store = AppStore(vault: vault, defaults: defaults, appVersion: "1.0.2", directAi: direct, cloudCache: MemCache())

        // 1. Opt IN succeeds -> server confirmed!
        let optInOk = await store.setConsumptionConsent(true)
        #expect(optInOk == true)
        #expect(direct.calls.count == 1)
        #expect(direct.calls.last?.consent == true)
        #expect(store.consumptionConsent == true)
        #expect(store.consumptionConsentConfirmedByServer == true)
        #expect(store.consumptionConsentSyncState == .synced)

        // 2. Opt OUT while billing server fails -> MUST NOT claim consent was withdrawn!
        direct.failNext = true
        let optOutFail = await store.setConsumptionConsent(false)
        #expect(optOutFail == false)
        #expect(store.consumptionConsent == false)
        #expect(store.consumptionConsentConfirmedByServer == true) // Still true on server!
        #expect(store.consumptionConsentSyncState.isPending)
        #expect((store.notice ?? "").contains("Could not confirm consent withdrawal"))
        #expect(vault.loadCloudAccount().pendingConsumptionConsent == false)
        #expect(vault.loadCloudAccount().confirmedConsumptionConsent == true)

        // 3. Relaunch preserves truthful pending withdrawal status
        let relaunched = AppStore(vault: vault, defaults: defaults, appVersion: "1.0.2", directAi: direct, cloudCache: MemCache())
        #expect(relaunched.consumptionConsentSyncState.isPending)
        #expect(relaunched.consumptionConsentConfirmedByServer == true)

        // 4. Billing recovers -> retry confirms withdrawal!
        direct.failNext = false
        await relaunched.retryPendingConsumptionConsentSync(silent: false)
        #expect(relaunched.consumptionConsent == false)
        #expect(relaunched.consumptionConsentConfirmedByServer == false)
        #expect(relaunched.consumptionConsentSyncState == .synced)
        #expect(vault.loadCloudAccount().pendingConsumptionConsent == nil)
    }

    // MARK: 4. Private Prompt Non-Search + Zero Naive Connector Regex (Codex #10, #11 & Claude #5, #6, #7)

    @Test("Codex #10/#11 & Claude #5–#7: Private prompts, maths, rewrites, calendar, and 'linear regression'/'faintest notion' trigger ZERO public web searches and ZERO false connector calls")
    @MainActor
    func privatePromptsNeverForwardedToPublicSearchOrFalseConnectors() async throws {
        final class RecordingDirect: DirectAiGateway, @unchecked Sendable {
            var searchQueries: [String] = []
            var fetchUrls: [String] = []
            var weatherCalls = 0
            var offeredToolNamesPerCall: [[String]] = []
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "teyrinf1.fake.sig" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { PhaseS25MobileStandaloneTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "Direct reply" }
            func streamChatStep(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition], billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> DirectModelStepResult {
                offeredToolNamesPerCall.append(tools.map(\.name))
                let reply = "Direct safe answer."
                await onDelta(reply)
                return DirectModelStepResult(text: reply, toolCalls: [])
            }
            func searchWeb(billingUrl: String, authToken: String, query: String, maxResults: Int, includeImages: Bool) async throws -> CloudWebSearchResult {
                searchQueries.append(query)
                return CloudWebSearchResult()
            }
            func fetchPublicPage(billingUrl: String, authToken: String, url: String, maxChars: Int) async throws -> CloudPageFetchResult {
                fetchUrls.append(url)
                return CloudPageFetchResult(url: url, finalUrl: url, title: "", text: "")
            }
            func fetchOpenMeteoWeather(locationQuery: String?, approxLat: Double?, approxLon: Double?, tomorrow: Bool) async -> MobileWeatherForecast? {
                weatherCalls += 1
                return nil
            }
        }

        final class RecordingConnectors: CloudConnectorGateway, @unchecked Sendable {
            var invokedCalls: [(String, String)] = []
            func listConnectors(syncUrl: String, licenceToken: String) async throws -> [CloudConnector] {
                [
                    CloudConnector(connectorId: "linear", providerKind: "linear", displayName: "Linear", enabled: true, hasSecret: true),
                    CloudConnector(connectorId: "notion", providerKind: "notion", displayName: "Notion", enabled: true, hasSecret: true),
                    CloudConnector(connectorId: "m365", providerKind: "microsoft_365", displayName: "Microsoft 365", enabled: true, hasSecret: true),
                ]
            }
            func invokeTool(syncUrl: String, licenceToken: String, connectorId: String, toolName: String, args: [String: JSONValue], conversationId: String?) async throws -> CloudConnectorInvokeOutcome {
                invokedCalls.append((connectorId, toolName))
                return .completed(CloudConnectorResult(toolName: toolName, content: "ok"))
            }
        }

        let defaults = UserDefaults(suiteName: "s25.private.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let vault = FakeVault(cloud: CloudAccountVault(
            licenceToken: Self.fakeLicence(plan: "professional"),
            planId: "professional",
            planName: "Plus",
            cloudWebSearchEnabled: true
        ))
        let direct = RecordingDirect()
        let connectors = RecordingConnectors()
        let store = AppStore(vault: vault, defaults: defaults, appVersion: "1.0.2", directAi: direct, cloudSyncApi: RecordingSyncApi(), cloudConnectorApi: connectors, cloudCache: MemCache())

        let privatePrompts = [
            "My husband hit me",
            "I started sertraline yesterday and feel nauseous",
            "Rewrite this for Sam, my review is today",
            "What is 12 times 9?",
            "What is in my Google Calendar tomorrow for Project Marigold?",
            "Explain linear regression in plain English",
            "I haven't the faintest notion why this happened",
        ]
        for prompt in privatePrompts {
            store.newChat()
            store.chat.draft = prompt
            await store.send()
        }

        #expect(direct.searchQueries.isEmpty)
        #expect(direct.fetchUrls.isEmpty)
        #expect(direct.weatherCalls == 0)
        #expect(connectors.invokedCalls.isEmpty)

        // Incognito chat in standalone mode MUST offer ZERO tools and inject ZERO personal memories!
        _ = await store.savePersonalMemory(slot: "user.home", category: "profile", text: "Lives near Consett")
        store.newChat(incognito: true)
        store.chat.draft = "Tell me about tomorrow's weather"
        await store.send()
        #expect(direct.offeredToolNamesPerCall.last?.isEmpty == true)
        #expect(direct.searchQueries.isEmpty)
        #expect(direct.weatherCalls == 0)
    }

    // MARK: 5. Real Multi-Step Tool Loop — Gibside & Back Market + Max-4 Round Bound + Wire Formats

    @Test("Multi-step model tool loop: Gibside (with phone in London + Consett/dog memory), Back Market (fetch then price compare), and max-4 round cap")
    @MainActor
    func multiStepToolLoopGibsideBackMarketAndRoundCap() async throws {
        final class ScriptedToolDirect: DirectAiGateway, @unchecked Sendable {
            var scenario = "gibside"
            var stepCount = 0
            var seenSystemPrompts: [String] = []
            var seenToolsCounts: [Int] = []
            var searchQueries: [String] = []
            var fetchedUrls: [String] = []
            var weatherArgs: [(location: String?, lat: Double?, lon: Double?, tomorrow: Bool)] = []

            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "teyrinf1.fake.sig" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { PhaseS25MobileStandaloneTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "unused" }

            func streamChatStep(
                providerId: String,
                modelId: String,
                messages: [DirectChatTurn],
                systemPrompt: String?,
                tools: [DirectToolDefinition],
                billingUrl: String,
                authToken: String,
                onDelta: @escaping @Sendable (String) async -> Void
            ) async throws -> DirectModelStepResult {
                stepCount += 1
                seenSystemPrompts.append(systemPrompt ?? "")
                seenToolsCounts.append(tools.count)

                switch scenario {
                case "gibside":
                    if stepCount == 1 {
                        return DirectModelStepResult(text: "", toolCalls: [
                            DirectToolCall(id: "tc_w1", name: "weather_check", argumentsJson: #"{"location":"Gibside, Consett, UK","tomorrow":true}"#),
                            DirectToolCall(id: "tc_s1", name: "web_search", argumentsJson: #"{"query":"Gibside National Trust dogs indoor cafe","include_images":true}"#),
                        ])
                    }
                    let reply = "Gibside looks driest 09:00–11:00 [[cite:c1]] and dogs are welcome on leads with outdoor seating at the Stables Café [[cite:c2]] [[cite:fake99]] [source]."
                    await onDelta(reply)
                    return DirectModelStepResult(text: reply, toolCalls: [])

                case "backmarket":
                    if stepCount == 1 {
                        return DirectModelStepResult(text: "", toolCalls: [
                            DirectToolCall(id: "tc_f1", name: "web_fetch", argumentsJson: #"{"url":"https://www.backmarket.co.uk/en-gb/p/macbook-pro-m2-16gb-512gb/12345"}"#),
                        ])
                    }
                    if stepCount == 2 {
                        return DirectModelStepResult(text: "", toolCalls: [
                            DirectToolCall(id: "tc_s2", name: "web_search", argumentsJson: #"{"query":"MacBook Pro M2 16GB 512GB UK refurbished price"}"#),
                        ])
                    }
                    let reply = "At £849 [[cite:c1]], this M2 16GB/512GB listing beats comparable £920–£980 refurbished UK prices [[cite:c2]]."
                    await onDelta(reply)
                    return DirectModelStepResult(text: reply, toolCalls: [])

                default: // infinite_cap
                    if !tools.isEmpty {
                        return DirectModelStepResult(text: "", toolCalls: [
                            DirectToolCall(id: "tc_loop_\(stepCount)", name: "web_search", argumentsJson: #"{"query":"loop check \#(stepCount)"}"#),
                        ])
                    }
                    return DirectModelStepResult(text: "Final bounded answer after 4 tool rounds.", toolCalls: [])
                }
            }

            func fetchOpenMeteoWeather(locationQuery: String?, approxLat: Double?, approxLon: Double?, tomorrow: Bool) async -> MobileWeatherForecast? {
                weatherArgs.append((locationQuery, approxLat, approxLon, tomorrow))
                return MobileWeatherForecast(
                    location: "Consett, United Kingdom",
                    dateLabel: tomorrow ? "Tomorrow" : "Today",
                    tempRangeC: "6–9°C",
                    summary: "Light rain in the afternoon",
                    bestWindow: "09:00–11:00",
                    hourly: [
                        MobileWeatherSlot(time: "09:00", tempC: 7, rainPct: 15, icon: "partly_cloudy"),
                        MobileWeatherSlot(time: "11:00", tempC: 8, rainPct: 20, icon: "cloud"),
                        MobileWeatherSlot(time: "15:00", tempC: 6, rainPct: 75, icon: "rain"),
                    ]
                )
            }

            func searchWeb(billingUrl: String, authToken: String, query: String, maxResults: Int, includeImages: Bool) async throws -> CloudWebSearchResult {
                searchQueries.append(query)
                return CloudWebSearchResult(
                    provider: "brave",
                    results: [
                        CloudSearchResultItem(
                            title: "Visiting Gibside with your dog | National Trust",
                            url: "https://www.nationaltrust.org.uk/visit/north-east/gibside",
                            snippet: "Dogs welcome across woodland trails and Stables courtyard."
                        )
                    ],
                    images: includeImages ? [
                        CloudSearchImageItem(
                            url: "https://upload.wikimedia.org/wikipedia/commons/gibside.jpg",
                            alt: "Gibside Chapel",
                            sourceUrl: "https://en.wikipedia.org/wiki/Gibside",
                            attribution: "Wikimedia Commons"
                        ),
                        CloudSearchImageItem(
                            url: "https://evil.example/tracker.png",
                            alt: "Blocked non-Wikimedia tracker"
                        ),
                    ] : []
                )
            }

            func fetchPublicPage(billingUrl: String, authToken: String, url: String, maxChars: Int) async throws -> CloudPageFetchResult {
                fetchedUrls.append(url)
                return CloudPageFetchResult(
                    url: url,
                    finalUrl: url,
                    title: "MacBook Pro 14 M2 16GB 512GB — Back Market UK",
                    text: "Price: £849. Condition: Excellent. 16GB RAM, 512GB SSD, 12-month warranty."
                )
            }
        }

        let defaults = UserDefaults(suiteName: "s25.multistep.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let key = CloudSyncCrypto.generateRecoveryKey()
        let vault = FakeVault(cloud: CloudAccountVault(
            licenceToken: Self.fakeLicence(plan: "professional"),
            planId: "professional",
            planName: "Plus",
            recoveryKey: key,
            syncEnabled: true,
            cloudWebSearchEnabled: true
        ))
        let direct = ScriptedToolDirect()
        let sync = RecordingSyncApi()
        let store = AppStore(vault: vault, defaults: defaults, appVersion: "1.0.2", directAi: direct, cloudSyncApi: sync, cloudCache: MemCache())

        // Put the phone in London (NOT Consett!) and seed Consett + dog memories
        store.locationSharingEnabled = true
        store.locationProvider = { ApproximateLocation(placeLabel: "London, UK", roundedLat: 51.51, roundedLon: -0.13) }
        _ = await store.savePersonalMemory(slot: "user.home_area", category: "profile", text: "Lives near Consett, County Durham")
        _ = await store.savePersonalMemory(slot: "user.pet.mylo", category: "family", text: "Has a dog called Mylo")

        // --- Scenario A: Gibside tomorrow in bad weather with a dog ---
        direct.scenario = "gibside"
        direct.stepCount = 0
        store.chat.draft = "Gibside tomorrow in bad weather with a dog"
        await store.send()

        #expect(direct.seenSystemPrompts.first?.contains("Consett, County Durham") == true)
        #expect(direct.seenSystemPrompts.first?.contains("Mylo") == true)
        #expect(direct.weatherArgs.count == 1)
        #expect(direct.weatherArgs[0].location == "Gibside, Consett, UK")
        #expect(direct.weatherArgs[0].lat == nil) // Destination overrides London phone location!
        #expect(direct.weatherArgs[0].lon == nil)
        #expect(direct.weatherArgs[0].tomorrow == true)
        #expect(direct.searchQueries == ["Gibside National Trust dogs indoor cafe"])

        let gibsideReply = try #require(store.chat.messages.last(where: { $0.role == "assistant" }))
        #expect(gibsideReply.content.contains("```teyrin-weather"))
        #expect(gibsideReply.content.contains("```teyrin-gallery"))
        #expect(gibsideReply.content.contains("upload.wikimedia.org"))
        #expect(!gibsideReply.content.contains("evil.example"))
        #expect(gibsideReply.content.contains("[[cite:c1]]"))
        #expect(gibsideReply.content.contains("[[cite:c2]]"))
        #expect(!gibsideReply.content.contains("fake99"))
        #expect(!gibsideReply.content.contains("[source]"))
        #expect(gibsideReply.citations.count == 2)

        // Citations preserved in E2EE sync push
        let convRec = try #require(sync.pushed.last(where: { $0.kind == "conversation_delta" }))
        let syncedMsgs = try #require(convRec.payload["messages"]?.array)
        #expect((syncedMsgs.last?["citations"]?.array?.count ?? 0) == 2)

        // --- Scenario B: Back Market URL ("Any good? <url>") ---
        direct.scenario = "backmarket"
        direct.stepCount = 0
        direct.searchQueries.removeAll()
        direct.fetchedUrls.removeAll()
        store.newChat()
        store.chat.draft = "Any good? https://www.backmarket.co.uk/en-gb/p/macbook-pro-m2-16gb-512gb/12345"
        await store.send()

        #expect(direct.fetchedUrls == ["https://www.backmarket.co.uk/en-gb/p/macbook-pro-m2-16gb-512gb/12345"])
        #expect(direct.searchQueries == ["MacBook Pro M2 16GB 512GB UK refurbished price"])
        #expect(!direct.searchQueries.contains("Any good?"))
        let bmReply = try #require(store.chat.messages.last(where: { $0.role == "assistant" }))
        #expect(bmReply.content.contains("£849"))

        // --- Scenario C: Bounded max 4 tool rounds ---
        direct.scenario = "infinite_cap"
        direct.stepCount = 0
        direct.seenToolsCounts.removeAll()
        store.newChat()
        store.chat.draft = "Keep searching forever"
        await store.send()
        #expect(direct.stepCount == 5) // 4 tool rounds + 1 mandatory final synthesis with tools = []
        #expect(direct.seenToolsCounts.last == 0)
        #expect(store.chat.messages.last?.content == "Final bounded answer after 4 tool rounds.")
    }

    @Test("DirectAiClient builds OpenAI/Teyrin, Anthropic, and Gemini tool-calling + multimodal vision payloads and parses SSE tool calls")
    func multiProviderWireFormatsAndSseToolParsing() {
        let img = DirectImageAttachment(mimeType: "image/jpeg", dataBase64: "AQID", fileName: "shot.jpg")
        let toolDef = DirectToolDefinition(
            name: "web_search",
            description: "Search public web",
            parametersSchema: [
                "type": .string("object"),
                "properties": .object(["query": .object(["type": .string("string")])]),
                "required": .array([.string("query")]),
            ]
        )
        let turns: [DirectChatTurn] = [
            DirectChatTurn(role: "user", content: "Check this photo", images: [img]),
            DirectChatTurn(role: "assistant", content: "", toolCalls: [DirectToolCall(id: "c1", name: "web_search", argumentsJson: #"{"query":"macbook m2"}"#)]),
            DirectChatTurn(role: "tool", content: "Result £849", toolCallId: "c1", toolName: "web_search"),
        ]

        // 1. OpenAI / Teyrin
        let oaiBody = URLSessionDirectAiClient.buildChatRequestBody(providerId: "teyrin", modelId: "deepseek-v4.1-flash", messages: turns, systemPrompt: "Sys", tools: [toolDef])
        #expect((oaiBody["tools"] as? [[String: Any]])?.count == 1)
        #expect((oaiBody["tool_choice"] as? String) == "auto")
        let oaiMsgs = oaiBody["messages"] as? [[String: Any]] ?? []
        let oaiUserParts = oaiMsgs[1]["content"] as? [[String: Any]] ?? []
        #expect(oaiUserParts.contains(where: { ($0["type"] as? String) == "image_url" }))
        #expect((oaiMsgs[2]["tool_calls"] as? [[String: Any]])?.count == 1)
        #expect((oaiMsgs[3]["role"] as? String) == "tool")
        #expect((oaiMsgs[3]["tool_call_id"] as? String) == "c1")

        // 2. Anthropic
        let antBody = URLSessionDirectAiClient.buildChatRequestBody(providerId: "anthropic", modelId: "claude-sonnet-4-5", messages: turns, systemPrompt: "Sys", tools: [toolDef])
        #expect((antBody["tools"] as? [[String: Any]])?.first?["input_schema"] != nil)
        let antMsgs = antBody["messages"] as? [[String: Any]] ?? []
        let antUserParts = antMsgs[0]["content"] as? [[String: Any]] ?? []
        #expect(antUserParts.contains(where: { ($0["type"] as? String) == "image" }))
        let antAssistParts = antMsgs[1]["content"] as? [[String: Any]] ?? []
        #expect(antAssistParts.contains(where: { ($0["type"] as? String) == "tool_use" }))
        let antToolParts = antMsgs[2]["content"] as? [[String: Any]] ?? []
        #expect(antToolParts.contains(where: { ($0["type"] as? String) == "tool_result" }))

        // 3. Gemini
        let gemBody = URLSessionDirectAiClient.buildChatRequestBody(providerId: "google", modelId: "gemini-2.5-flash", messages: turns, systemPrompt: "Sys", tools: [toolDef])
        #expect((gemBody["tools"] as? [[String: Any]])?.first?["functionDeclarations"] != nil)
        let gemContents = gemBody["contents"] as? [[String: Any]] ?? []
        let gemUserParts = gemContents[0]["parts"] as? [[String: Any]] ?? []
        #expect(gemUserParts.contains(where: { $0["inlineData"] != nil }))
        let gemModelParts = gemContents[1]["parts"] as? [[String: Any]] ?? []
        #expect(gemModelParts.contains(where: { $0["functionCall"] != nil }))
        let gemToolParts = gemContents[2]["parts"] as? [[String: Any]] ?? []
        #expect(gemToolParts.contains(where: { $0["functionResponse"] != nil }))

        // 4. SSE tool-call accumulation across all 3 protocols
        var oaiAcc = DirectSseStepAccumulator()
        _ = oaiAcc.ingest(providerId: "teyrin", jsonLine: #"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"web_search","arguments":"{\"query\":"}}]}}]}"#)
        _ = oaiAcc.ingest(providerId: "teyrin", jsonLine: #"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"gibside\"}"}}]}}]}"#)
        #expect(oaiAcc.finalize().toolCalls == [DirectToolCall(id: "call_1", name: "web_search", argumentsJson: #"{"query":"gibside"}"#)])

        var antAcc = DirectSseStepAccumulator()
        _ = antAcc.ingest(providerId: "anthropic", jsonLine: #"{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"weather_check","input":{}}}"#)
        _ = antAcc.ingest(providerId: "anthropic", jsonLine: #"{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"location\":\"Consett\"}"}}"#)
        #expect(antAcc.finalize().toolCalls == [DirectToolCall(id: "toolu_1", name: "weather_check", argumentsJson: #"{"location":"Consett"}"#)])

        var gemAcc = DirectSseStepAccumulator()
        _ = gemAcc.ingest(providerId: "google", jsonLine: #"{"candidates":[{"content":{"parts":[{"functionCall":{"name":"web_fetch","args":{"url":"https://example.com"}}}]}}]}"#)
        #expect(gemAcc.finalize().toolCalls.first?.name == "web_fetch")
    }

    // MARK: 6. Full >80-Char Expandable Approval Payload + Conversation Pinning + Revision Check + Auto-Load (Codex #7, #8 & Claude #6, #8)

    @Test("Codex #7/#8 & Claude #6/#8: Auto-loads connectors, shows full >80-char approval payload, pins approvals & resolutions strictly to originating conversation, and invalidates on revision change")
    @MainActor
    func fullApprovalPayloadConversationPinningAndRevisionInvalidation() async throws {
        let longBody = "Hi Pat, thanks for sending over the revised invoice. Please confirm before Friday that we should wire £4,250.00 to Sort Code 20-45-12 Account 88319204 reference INV-9042."
        #expect(longBody.count > 120)

        final class EmailDraftDirect: DirectAiGateway, @unchecked Sendable {
            let body: String
            init(body: String) { self.body = body }
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "teyrinf1.fake.sig" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { PhaseS25MobileStandaloneTests.fakeLicence(plan: "pro") }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }
            func streamChatStep(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition], billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> DirectModelStepResult {
                if let sendTool = tools.first(where: { $0.name.contains("send_mail") }) {
                    let args: [String: Any] = ["to": "pat@example.com", "subject": "Invoice confirmation £4,250", "body": body]
                    let json = String(data: try JSONSerialization.data(withJSONObject: args), encoding: .utf8)!
                    return DirectModelStepResult(text: "", toolCalls: [DirectToolCall(id: "tc_mail", name: sendTool.name, argumentsJson: json)])
                }
                return DirectModelStepResult(text: "No mail tool", toolCalls: [])
            }
        }

        final class FullApprovalConnectors: CloudConnectorGateway, @unchecked Sendable {
            var listCalls = 0
            var lastConversationId: String?
            var revision = 1

            func listConnectors(syncUrl: String, licenceToken: String) async throws -> [CloudConnector] {
                listCalls += 1
                return [
                    CloudConnector(
                        connectorId: "m365",
                        providerKind: "microsoft_365",
                        displayName: "Microsoft 365",
                        endpointUrl: "https://graph.microsoft.com/v1.0/me/sendMail",
                        enabled: true,
                        hasSecret: true,
                        revision: revision
                    )
                ]
            }

            func saveConnector(syncUrl: String, licenceToken: String, connectorId: String, providerKind: String, displayName: String, endpointUrl: String?, secret: String?, enabled: Bool) async throws -> CloudConnector {
                revision += 1
                return CloudConnector(
                    connectorId: connectorId,
                    providerKind: providerKind,
                    displayName: displayName,
                    endpointUrl: endpointUrl,
                    enabled: enabled,
                    hasSecret: true,
                    revision: revision
                )
            }

            func invokeTool(syncUrl: String, licenceToken: String, connectorId: String, toolName: String, args: [String: JSONValue], conversationId: String?) async throws -> CloudConnectorInvokeOutcome {
                lastConversationId = conversationId
                let body = args["body"]?.string ?? ""
                return .approvalRequired(CloudConnectorApproval(
                    approvalId: "ccapr_long_1",
                    connectorId: connectorId,
                    connectorName: "Microsoft 365",
                    toolName: toolName,
                    summary: "Send Outlook email to pat@example.com",
                    argsDigest: "digest_long_1",
                    displayFields: [
                        ApprovalField(label: "Recipient", value: args["to"]?.string ?? ""),
                        ApprovalField(label: "Subject", value: args["subject"]?.string ?? ""),
                        ApprovalField(label: "Body", value: body),
                        ApprovalField(label: "Destination endpoint", value: "https://graph.microsoft.com/v1.0/me/sendMail"),
                    ],
                    args: args,
                    endpointUrl: "https://graph.microsoft.com/v1.0/me/sendMail",
                    connectorRevision: revision,
                    conversationId: conversationId
                ))
            }

            func resolveApproval(syncUrl: String, licenceToken: String, approvalId: String, argsDigest: String, approve: Bool, conversationId: String?) async throws -> CloudConnectorApprovalResolution {
                CloudConnectorApprovalResolution(
                    status: approve ? "executed" : "denied",
                    result: approve ? CloudConnectorResult(toolName: "send_mail", content: "Email sent to pat@example.com") : nil
                )
            }
        }

        let defaults = UserDefaults(suiteName: "s25.approvals.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let vault = FakeVault()
        let connectors = FullApprovalConnectors()
        let store = AppStore(vault: vault, defaults: defaults, appVersion: "1.0.2", directAi: EmailDraftDirect(body: longBody), cloudSyncApi: RecordingSyncApi(), cloudConnectorApi: connectors, cloudCache: MemCache())

        // Plan activation auto-loads cloudConnectors WITHOUT opening CloudConnectorsView!
        await store.activateCloudPlan("CODE-1234-5678")
        #expect(connectors.listCalls >= 1)
        #expect(store.cloudConnectors.count == 1)

        // Start Chat A and trigger approval
        store.chat.draft = "Email Pat about the invoice"
        await store.send()
        let chatAId = try #require(store.chat.id)
        #expect(connectors.lastConversationId == chatAId)

        let chatAApprovals = store.pendingCloudApprovals(for: chatAId)
        #expect(chatAApprovals.count == 1)
        let approval = try #require(chatAApprovals.first)
        // Full >80-char body MUST be completely visible in effectiveDisplayFields!
        let bodyField = try #require(approval.effectiveDisplayFields.first(where: { $0.label == "Body" }))
        #expect(bodyField.value == longBody)
        #expect(bodyField.value.contains("Account 88319204 reference INV-9042"))
        #expect(approval.effectiveDisplayFields.contains(where: { $0.value == "https://graph.microsoft.com/v1.0/me/sendMail" }))

        // Switch to a different Chat B -> approval MUST NOT appear in Chat B!
        store.newChat()
        let chatBId = "cloud_chat_b"
        store.chat.id = chatBId
        #expect(store.pendingCloudApprovals(for: chatBId).isEmpty)

        // Resolve Chat A's approval while Chat B is open -> resolution message MUST go ONLY to Chat A, NEVER Chat B!
        await store.resolveCloudConnectorApproval(approval, approve: true)
        #expect(store.chat.id == chatBId)
        #expect(store.chat.messages.isEmpty) // Chat B untouched!

        // Open Chat A -> resolution message is inside Chat A!
        let chatASummary = try #require(store.conversations.first(where: { $0.id == chatAId }))
        store.open(chatASummary)
        #expect(store.chat.messages.contains(where: { $0.content.contains("Approved and ran send_mail") }))

        // Revision invalidation: trigger another approval at rev 1, then save connector (bumps to rev 2) -> stale approval dropped!
        store.chat.draft = "Send another email to Pat"
        await store.send()
        #expect(store.pendingCloudApprovals(for: chatAId).count == 1)
        await store.saveCloudConnector(
            connectorId: "m365",
            providerKind: "microsoft_365",
            displayName: "Microsoft 365",
            endpointUrl: "https://graph.microsoft.com/v1.0/me/sendMail",
            secret: ["new", "secret", "token"].joined(separator: "_"),
            enabled: true
        )
        #expect(store.pendingCloudApprovals(for: chatAId).isEmpty)
    }

    // MARK: 7. Permanent Google Workspace Isolation Across Turns & Sync Exclusion (Codex #9)

    @Test("Codex #9: Google Workspace is gated in UI, permanently locks conversation to Teyrin ZDR models across turns & relaunches, excludes from E2EE sync & Personal Memory")
    @MainActor
    func permanentGoogleWorkspaceIsolationAndSyncExclusion() async throws {
        // UI gating check: google_workspace MUST NOT be in availableCloudProviders until CASA Tier 2 clears!
        #expect(!URLSessionCloudConnectorClient.availableCloudProviders.contains(where: { $0.kind == "google_workspace" }))

        final class GoogleStepDirect: DirectAiGateway, @unchecked Sendable {
            var calls: [(providerId: String, systemPrompt: String, toolNames: [String])] = []
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "teyrinf1.fake.sig" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { PhaseS25MobileStandaloneTests.fakeLicence(plan: "pro") }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }
            func streamChatStep(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition], billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> DirectModelStepResult {
                calls.append((providerId, systemPrompt ?? "", tools.map(\.name)))
                if calls.count == 1, let gmailTool = tools.first(where: { $0.name.contains("search_gmail") }) {
                    return DirectModelStepResult(text: "", toolCalls: [
                        DirectToolCall(id: "tc_g1", name: gmailTool.name, argumentsJson: #"{"query":"Project Marigold"}"#)
                    ])
                }
                return DirectModelStepResult(text: "You have 1 Gmail thread about Project Marigold.", toolCalls: [])
            }
        }

        final class GoogleConnectorStub: CloudConnectorGateway, @unchecked Sendable {
            func listConnectors(syncUrl: String, licenceToken: String) async throws -> [CloudConnector] {
                [CloudConnector(connectorId: "gws", providerKind: "google_workspace", displayName: "Google Workspace", enabled: true, hasSecret: true, zdrRequired: true)]
            }
            func invokeTool(syncUrl: String, licenceToken: String, connectorId: String, toolName: String, args: [String: JSONValue], conversationId: String?) async throws -> CloudConnectorInvokeOutcome {
                .completed(CloudConnectorResult(toolName: toolName, content: "Subject: Project Marigold Budget", zdrRequired: true))
            }
        }

        let defaults = UserDefaults(suiteName: "s25.gws.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let key = CloudSyncCrypto.generateRecoveryKey()
        let vault = FakeVault(cloud: CloudAccountVault(
            licenceToken: Self.fakeLicence(plan: "pro"),
            planId: "pro",
            planName: "Pro",
            recoveryKey: key,
            syncEnabled: true
        ))
        let direct = GoogleStepDirect()
        let sync = RecordingSyncApi()
        let cache = MemCache()
        let store = AppStore(vault: vault, defaults: defaults, appVersion: "1.0.2", directAi: direct, cloudSyncApi: sync, cloudConnectorApi: GoogleConnectorStub(), cloudCache: cache)

        _ = await store.savePersonalMemory(slot: "user.secret_note", category: "profile", text: "Lives near Hexham")
        store.saveDirectProviderKey(providerId: "openai", apiKey: ["test", "openai", "key", "0123456789abcdef"].joined(separator: "_"))
        store.saveDirectProviderKey(providerId: "deepseek", apiKey: ["test", "deepseek", "key", "0123456789abcdef"].joined(separator: "_"))

        // Turn 1 on Teyrin model uses Gmail -> marks conversation permanently Google-isolated!
        store.selectedModel = "direct:teyrin:deepseek-v4.1-flash"
        store.chat.draft = "Check my Gmail for Project Marigold"
        await store.send()
        let convId = try #require(store.chat.id)

        #expect(store.isGoogleWorkspaceIsolated(convId))
        #expect(vault.loadCloudAccount().googleWorkspaceIsolatedConversationIds.contains(convId))
        // MUST NEVER push Google-isolated conversation to E2EE Cloud Sync!
        #expect(!sync.pushed.contains(where: { $0.kind == "conversation_delta" && $0.id == convId }))

        // Cold relaunch preserves permanent isolation!
        let store2 = AppStore(vault: vault, defaults: defaults, appVersion: "1.0.2", directAi: direct, cloudSyncApi: sync, cloudConnectorApi: GoogleConnectorStub(), cloudCache: cache)
        #expect(store2.isGoogleWorkspaceIsolated(convId))
        let summary = try #require(store2.conversations.first(where: { $0.id == convId }))
        store2.open(summary)

        // Turn 2 with OpenAI BYOK -> REFUSED without calling OpenAI!
        let callsBeforeRefusal = direct.calls.count
        store2.selectedModel = "direct:openai:gpt-5.2"
        store2.chat.draft = "Summarise that email"
        await store2.send()
        #expect(direct.calls.count == callsBeforeRefusal)
        #expect((store2.notice ?? "").contains("permanently locked to zero-retention Teyrin Cloud models"))

        // Turn 2b with DeepSeek BYOK -> REFUSED without calling DeepSeek!
        store2.notice = nil
        store2.selectedModel = "direct:deepseek:deepseek-chat"
        await store2.send()
        #expect(direct.calls.count == callsBeforeRefusal)
        #expect((store2.notice ?? "").contains("permanently locked to zero-retention Teyrin Cloud models"))

        // Turn 3 back on Teyrin model -> ALLOWED, ZERO personal memory injected, NO memory_save tool, STILL excluded from E2EE sync!
        store2.selectedModel = "direct:teyrin:kimi-k3.1-pro"
        await store2.send()
        #expect(direct.calls.count == callsBeforeRefusal + 1)
        let lastCall = try #require(direct.calls.last)
        #expect(lastCall.providerId == "teyrin")
        #expect(!lastCall.systemPrompt.contains("Hexham"))
        #expect(!lastCall.toolNames.contains("memory_save"))
        #expect(!sync.pushed.contains(where: { $0.kind == "conversation_delta" && $0.id == convId }))

        // Crypto layer defence-in-depth also refuses googleWorkspaceIsolated: true
        let keys = try CloudSyncCrypto.deriveSyncKeys(recoveryKey: key)
        #expect(throws: Error.self) {
            _ = try CloudSyncCrypto.encryptSyncRecord(
                keys: keys,
                record: SyncPlaintextRecord(
                    id: "conv_gws_block",
                    kind: "conversation_delta",
                    payload: ["googleWorkspaceIsolated": .bool(true), "title": .string("Blocked")],
                    revision: 1,
                    updatedAt: Date.now.iso8601
                )
            )
        }
    }

    // MARK: 8. Phase A — Multimodal Photos (<=1568px + Vision Switch) & PDF/Office/Text Uploads

    @Test("Phase A: On-device image auto-resize <=1568px JPEG and native PDF/DOCX/XLSX/TXT/MD/CSV/JSON extraction")
    func onDeviceImageResizeAndDocumentExtraction() throws {
        // Capability matrix check
        #expect(URLSessionDirectAiClient.directRouteCapabilities(providerId: "teyrin", modelId: "deepseek-v4.1-flash").supportsImages == true)
        #expect(URLSessionDirectAiClient.directRouteCapabilities(providerId: "teyrin", modelId: "kimi-k3.1-pro").supportsImages == true)
        #expect(URLSessionDirectAiClient.directRouteCapabilities(providerId: "teyrin", modelId: "glm-5.3").supportsImages == false)
        #expect(URLSessionDirectAiClient.directRouteCapabilities(providerId: "teyrin", modelId: "nemotron-3.5-lightning-free").supportsImages == false)
        #expect(URLSessionDirectAiClient.directRouteCapabilities(providerId: "openai", modelId: "gpt-5.2").supportsImages == true)
        #expect(URLSessionDirectAiClient.directRouteCapabilities(providerId: "anthropic", modelId: "claude-sonnet-4-5").supportsImages == true)
        #expect(URLSessionDirectAiClient.directRouteCapabilities(providerId: "mistral", modelId: "mistral-5-flash-latest").supportsImages == true)
        #expect(URLSessionDirectAiClient.directRouteCapabilities(providerId: "google", modelId: "gemini-2.5-flash").supportsImages == true)
        #expect(URLSessionDirectAiClient.directRouteCapabilities(providerId: "openrouter", modelId: "openai/gpt-5-mini").supportsImages == true)
        #expect(URLSessionDirectAiClient.directRouteCapabilities(providerId: "deepseek", modelId: "deepseek-chat").supportsImages == false)
        #expect(URLSessionDirectAiClient.directRouteCapabilities(providerId: "teyrin", modelId: "glm-5.3").supportsDocuments == true)

        // 1. Test on-device resize of oversized 2400x1200 PNG -> <= 1568px JPEG!
        let largePng = try Self.makeTestPng(width: 2400, height: 1200)
        let normalized = try ImageNormalizer.normalizeToJpeg(data: largePng, fileName: "screen.png")
        #expect(normalized.mimeType == "image/jpeg")
        let jpegData = try #require(Data(base64Encoded: normalized.dataBase64))
        let src = try #require(CGImageSourceCreateWithData(jpegData as CFData, nil))
        let props = try #require(CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any])
        let outW = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
        let outH = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
        #expect(outW <= 1568 && outH <= 1568)
        #expect(max(outW, outH) == 1568)

        // 2. Test on-device PDF, DOCX, XLSX, TXT, MD, CSV, JSON extraction
        let pdfData = try Self.makeTestPdf(text: "Invoice #8841 Total £129.50")
        let pdfDoc = try DocumentExtractor.extract(from: TeyrinCore.Attachment(fileName: "invoice.pdf", mimeType: "application/pdf", data: pdfData))
        #expect(pdfDoc.kind == "PDF")
        #expect(pdfDoc.text.contains("Invoice #8841"))

        let docxXml = #"<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Quarterly Roadmap 2027</w:t></w:r></w:p><w:p><w:r><w:t>Launch iOS Phase A</w:t></w:r></w:p></w:body></w:document>"#
        let docxData = Self.makeStoredZip(entries: [("word/document.xml", Data(docxXml.utf8))])
        let docxDoc = try DocumentExtractor.extract(from: TeyrinCore.Attachment(fileName: "plan.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data: docxData))
        #expect(docxDoc.kind == "DOCX")
        #expect(docxDoc.text.contains("Quarterly Roadmap 2027"))
        #expect(docxDoc.text.contains("Launch iOS Phase A"))

        let sharedXml = #"<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Product</t></si><si><t>MacBook Air</t></si></sst>"#
        let sheetXml = #"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>999</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>849</v></c></row></sheetData></worksheet>"#
        let xlsxData = Self.makeStoredZip(entries: [
            ("xl/sharedStrings.xml", Data(sharedXml.utf8)),
            ("xl/worksheets/sheet1.xml", Data(sheetXml.utf8)),
        ])
        let xlsxDoc = try DocumentExtractor.extract(from: TeyrinCore.Attachment(fileName: "prices.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", data: xlsxData))
        #expect(xlsxDoc.kind == "XLSX")
        #expect(xlsxDoc.text.contains("MacBook Air"))
        #expect(xlsxDoc.text.contains("849"))

        // 2b. Real Deflate (method 8) compressed DOCX & XLSX (matching real Microsoft Word / Excel archives)
        let deflatedDocx = try Self.makeZip(entries: [("word/document.xml", Data(docxXml.utf8), nil)], deflate: true)
        let deflatedDocxOut = try DocumentExtractor.extract(from: TeyrinCore.Attachment(fileName: "compressed.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data: deflatedDocx))
        #expect(deflatedDocxOut.text.contains("Quarterly Roadmap 2027"))
        #expect(deflatedDocxOut.text.contains("Launch iOS Phase A"))

        let deflatedXlsx = try Self.makeZip(entries: [
            ("xl/sharedStrings.xml", Data(sharedXml.utf8), nil),
            ("xl/worksheets/sheet1.xml", Data(sheetXml.utf8), nil),
        ], deflate: true)
        let deflatedXlsxOut = try DocumentExtractor.extract(from: TeyrinCore.Attachment(fileName: "compressed.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", data: deflatedXlsx))
        #expect(deflatedXlsxOut.text.contains("MacBook Air"))
        #expect(deflatedXlsxOut.text.contains("849"))

        // 2c. Crafted Deflate ZIP lying about uncompressed size (smaller than real decompressed stream) MUST be rejected!
        let lyingZip = try Self.makeZip(entries: [("word/document.xml", Data(docxXml.utf8), 16)], deflate: true)
        #expect(throws: Error.self) {
            _ = try DocumentExtractor.extract(from: TeyrinCore.Attachment(fileName: "crafted.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data: lyingZip))
        }

        for (name, mime, body) in [
            ("notes.txt", "text/plain", "Plain text note"),
            ("readme.md", "text/markdown", "# Heading"),
            ("data.csv", "text/csv", "a,b\n1,2"),
            ("cfg.json", "application/json", #"{"ok":true}"#),
        ] {
            let extracted = try DocumentExtractor.extract(from: TeyrinCore.Attachment(fileName: name, mimeType: mime, data: Data(body.utf8)))
            #expect(extracted.text.contains(body))
        }
    }

    @Test("Phase A: Multimodal photo one-tap vision model switch and native PDF + image send in standalone Cloud Chat")
    func multimodalPhotosVisionSwitchAndDocumentExtraction() async throws {
        // Generate fixtures off the MainActor so parallel MainActor tests never starve!
        let samplePng = try Self.makeTestPng(width: 640, height: 320)
        let pdfData = try Self.makeTestPdf(text: "Invoice #8841 Total £129.50")

        // 3. End-to-end AppStore send: photo on text-only glm-5.3 offers one-tap switch to deepseek-v4.1-flash -> sends image + PDF!
        final class MultimodalCapturingDirect: DirectAiGateway, @unchecked Sendable {
            var capturedTurns: [DirectChatTurn] = []
            var lastModelId: String?
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "teyrinf1.fake.sig" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { PhaseS25MobileStandaloneTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }
            func streamChatStep(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition], billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> DirectModelStepResult {
                lastModelId = modelId
                capturedTurns = messages
                return DirectModelStepResult(text: "Looks like invoice #8841 and a clean screenshot.", toolCalls: [])
            }
        }

        let defaults = UserDefaults(suiteName: "s25.multimodal.run.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let vault = FakeVault(cloud: CloudAccountVault(licenceToken: Self.fakeLicence(plan: "professional"), planId: "professional", planName: "Plus"))
        let direct = MultimodalCapturingDirect()
        let store = await MainActor.run {
            AppStore(vault: vault, defaults: defaults, appVersion: "1.0.2", directAi: direct, cloudSyncApi: RecordingSyncApi(), cloudCache: MemCache())
        }

        // Attach photo + PDF on text-only glm-5.3 -> prompts one-tap switch to vision model!
        await MainActor.run {
            store.selectedModel = "direct:teyrin:glm-5.3"
            store.chat.draft = "Check this screenshot and invoice"
            store.chat.attachments = [
                TeyrinCore.Attachment(fileName: "screenshot.png", mimeType: "image/png", data: samplePng),
                TeyrinCore.Attachment(fileName: "invoice.pdf", mimeType: "application/pdf", data: pdfData),
            ]
        }
        await store.send()
        #expect(direct.capturedTurns.isEmpty) // Did NOT send yet!
        let switchVal = await MainActor.run { store.pendingVisionModelSwitchPrompt?.visionModelValue }
        #expect(switchVal == "direct:teyrin:deepseek-v4.1-flash")

        // Tap "Switch & send" -> switches to vision model, resizes photo, extracts PDF, sends both!
        await store.resolveVisionModelSwitchPrompt(confirmSwitch: true)
        #expect(direct.lastModelId == "deepseek-v4.1-flash")
        let userTurn = try #require(direct.capturedTurns.last(where: { $0.role == "user" }))
        #expect(userTurn.images.count == 1)
        #expect(userTurn.images[0].mimeType == "image/jpeg")
        #expect(userTurn.content.contains("Invoice #8841"))
        let attachedNames = await MainActor.run { store.chat.messages.first?.attachedNames }
        #expect(attachedNames == ["screenshot.png", "invoice.pdf"])
    }

    // MARK: 9. Phase A — Encrypted Personal Memory Sync (Pull, Push, Tool Save, Secret Rejection & Tombstone Delete)

    @Test("Phase A: Encrypted Personal Memory syncs kind:'memory' { slot, category, text, updatedAt }, handles memory_save tool, rejects secrets, and deletes cleanly")
    @MainActor
    func encryptedPersonalMemorySyncAndToolSave() async throws {
        final class MemoryToolDirect: DirectAiGateway, @unchecked Sendable {
            var step = 0
            var seenSystemPrompts: [String] = []
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "teyrinf1.fake.sig" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { PhaseS25MobileStandaloneTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }
            func streamChatStep(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition], billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> DirectModelStepResult {
                step += 1
                seenSystemPrompts.append(systemPrompt ?? "")
                if step == 1 {
                    return DirectModelStepResult(text: "", toolCalls: [
                        DirectToolCall(
                            id: "tc_mem1",
                            name: "memory_save",
                            argumentsJson: #"{"slot":"user.preference.coffee","category":"preferences","text":"Prefers oat flat whites"}"#
                        )
                    ])
                }
                return DirectModelStepResult(text: "Got it — I'll remember you prefer oat flat whites.", toolCalls: [])
            }
        }

        let defaults = UserDefaults(suiteName: "s25.memory.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let key = CloudSyncCrypto.generateRecoveryKey()
        let vault = FakeVault(cloud: CloudAccountVault(
            licenceToken: Self.fakeLicence(plan: "professional"),
            planId: "professional",
            planName: "Plus",
            recoveryKey: key,
            syncEnabled: true
        ))
        let sync = RecordingSyncApi()
        // Desktop exported memory records using both portable categories AND legacy Desktop MemoryCategory aliases
        sync.pullRecords = [
            SyncPlaintextRecord(
                id: "mem_desktop_home_1",
                kind: "memory",
                payload: [
                    "slot": .string("user.profile.home_area"),
                    "category": .string("fact"),
                    "text": .string("Lives near Consett"),
                    "updatedAt": .string("2026-12-29T08:00:00Z"),
                ],
                revision: 1,
                updatedAt: "2026-12-29T08:00:00Z"
            ),
            SyncPlaintextRecord(
                id: "mem_desktop_pref_1",
                kind: "memory",
                payload: [
                    "slot": .string("user.preference.tea"),
                    "category": .string("preference"),
                    "text": .string("Drinks Yorkshire tea"),
                    "updatedAt": .string("2026-12-29T08:01:00Z"),
                ],
                revision: 1,
                updatedAt: "2026-12-29T08:01:00Z"
            ),
            SyncPlaintextRecord(
                id: "mem_desktop_fam_1",
                kind: "memory",
                payload: [
                    "slot": .string("user.family.dog.mylo"),
                    "category": .string("relationship"),
                    "text": .string("Has a dog called Mylo"),
                    "updatedAt": .string("2026-12-29T08:02:00Z"),
                ],
                revision: 1,
                updatedAt: "2026-12-29T08:02:00Z"
            ),
            SyncPlaintextRecord(
                id: "mem_desktop_proj_1",
                kind: "memory",
                payload: [
                    "slot": .string("user.project.teyrin"),
                    "category": .string("decision"),
                    "text": .string("Building Teyrin mobile parity"),
                    "updatedAt": .string("2026-12-29T08:03:00Z"),
                ],
                revision: 1,
                updatedAt: "2026-12-29T08:03:00Z"
            ),
        ]
        let direct = MemoryToolDirect()
        let store = AppStore(vault: vault, defaults: defaults, appVersion: "1.0.2", directAi: direct, cloudSyncApi: sync, cloudCache: MemCache())

        // 1. Pull imports Desktop memories, maps Desktop category aliases cleanly, and triggers ZERO echo re-pushes!
        await store.syncCloudVaultNow(silent: true)
        #expect(store.personalMemories.count == 4)
        #expect(store.personalMemories.first(where: { $0.id == "mem_desktop_home_1" })?.category == "profile")
        #expect(store.personalMemories.first(where: { $0.id == "mem_desktop_pref_1" })?.category == "preferences")
        #expect(store.personalMemories.first(where: { $0.id == "mem_desktop_fam_1" })?.category == "family")
        #expect(store.personalMemories.first(where: { $0.id == "mem_desktop_proj_1" })?.category == "projects")
        #expect(sync.pushed.isEmpty, "Pulled Desktop memories must NOT be echoed back on the initial sync")

        // Second consecutive sync MUST also produce ZERO outbound memory pushes (zero ping-pong!)
        await store.syncCloudVaultNow(silent: true)
        #expect(sync.pushed.isEmpty, "Consecutive sync must produce 0 outbound memory pushes")

        // Remote deletion tombstone removes memory and causes ZERO outbound re-pushes
        sync.cursor += 1
        sync.pullRecords = [
            SyncPlaintextRecord(
                deleted: true,
                id: "mem_desktop_proj_1",
                kind: "memory",
                payload: [
                    "slot": .string("user.project.teyrin"),
                    "category": .string("projects"),
                    "text": .string(""),
                    "deleted": .bool(true),
                    "updatedAt": .string("2026-12-29T08:10:00Z"),
                ],
                revision: 2,
                updatedAt: "2026-12-29T08:10:00Z"
            )
        ]
        await store.syncCloudVaultNow(silent: true)
        #expect(!store.personalMemories.contains(where: { $0.id == "mem_desktop_proj_1" }))
        #expect(sync.pushed.isEmpty, "Pulled tombstone must not trigger outbound pushes")

        // 2. Secret rejection in Personal Memories
        let rejected = await store.savePersonalMemory(slot: "user.bad", category: "general", text: "My key is sk-proj-secret1234567890abcdef")
        #expect(rejected == nil)
        #expect(store.personalMemories.count == 3)

        // 3. Model invokes memory_save tool -> creates pending suggestion ONLY (never active or synced until user confirms!)
        store.chat.draft = "Remember I prefer oat flat whites"
        await store.send()
        #expect(direct.seenSystemPrompts.first?.contains("Lives near Consett") == true)
        #expect(!store.personalMemories.contains(where: { $0.slot == "user.preference.coffee" }))
        #expect(sync.pushed.filter { $0.kind == "memory" }.isEmpty)
        let suggestion = try #require(store.pendingMemorySuggestions.first(where: { $0.slot == "user.preference.coffee" }))
        #expect(suggestion.status == .pendingConfirmation)
        #expect(suggestion.text == "Prefers oat flat whites")

        // User explicitly taps Save -> promotes suggestion to active AND pushes E2EE kind:"memory" record!
        _ = await store.confirmPendingMemorySuggestion(id: suggestion.id)
        #expect(store.pendingMemorySuggestions.isEmpty)
        let activeCoffee = try #require(store.personalMemories.first(where: { $0.slot == "user.preference.coffee" }))
        #expect(activeCoffee.text == "Prefers oat flat whites")
        #expect(activeCoffee.status == .active)
        let pushedMem = try #require(sync.pushed.last(where: { $0.kind == "memory" }))
        #expect(pushedMem.payload["slot"]?.string == "user.preference.coffee")
        #expect(pushedMem.payload["category"]?.string == "preferences")
        #expect(pushedMem.payload["text"]?.string == "Prefers oat flat whites")
        #expect(pushedMem.payload["updatedAt"]?.string != nil)

        // 4. Deleting a memory removes locally and pushes E2EE tombstone
        await store.deletePersonalMemory(id: "mem_desktop_home_1")
        #expect(!store.personalMemories.contains(where: { $0.id == "mem_desktop_home_1" }))
        let tombstone = try #require(sync.pushed.last(where: { $0.kind == "memory" && $0.id == "mem_desktop_home_1" }))
        #expect(tombstone.deleted == true)
    }

    // MARK: 10. Real URLSession Wire Contract Verification (Billing Consent + Connector Invoke/Approval)

    @Test("Wire contracts: POST /v1/store/apple/consumption-consent and Cloud Connector invoke/approval JSON contracts match byte-for-byte")
    func wireContractsForConsentAndCloudConnectors() async throws {
        final class StubURLProtocol: URLProtocol, @unchecked Sendable {
            nonisolated(unsafe) static var handler: ((URLRequest, Data?) -> (Int, Data))?
            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
            override func startLoading() {
                let bodyData: Data?
                if let direct = request.httpBody {
                    bodyData = direct
                } else if let stream = request.httpBodyStream {
                    stream.open()
                    var collected = Data()
                    var buf = [UInt8](repeating: 0, count: 4096)
                    while stream.hasBytesAvailable {
                        let read = stream.read(&buf, maxLength: buf.count)
                        if read > 0 { collected.append(buf, count: read) } else { break }
                    }
                    stream.close()
                    bodyData = collected
                } else {
                    bodyData = nil
                }
                let (status, data) = Self.handler?(request, bodyData) ?? (500, Data())
                let res = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: data)
                client?.urlProtocolDidFinishLoading(self)
            }
            override func stopLoading() {}
        }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        let session = URLSession(configuration: config)

        // 1. POST /v1/store/apple/consumption-consent
        let directClient = URLSessionDirectAiClient(session: session)
        nonisolated(unsafe) var consentPath: String?
        nonisolated(unsafe) var consentBody: [String: Any]?
        StubURLProtocol.handler = { req, body in
            consentPath = req.url?.path
            consentBody = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            let resp = #"{"ok":true,"consumptionConsent":false}"#
            return (200, Data(resp.utf8))
        }
        let confirmed = try await directClient.updateAppleConsumptionConsent(
            billingUrl: "https://billing.teyrin.app",
            licence: "teyrin1.abc.sig",
            consent: false
        )
        #expect(confirmed == false)
        #expect(consentPath == "/v1/store/apple/consumption-consent")
        #expect((consentBody?["licence"] as? String) == "teyrin1.abc.sig")
        #expect((consentBody?["consumptionConsent"] as? Bool) == false)

        // 2. POST /v1/cloud-connectors/:id/invoke -> sends conversationId + structured args, decodes full 202 approval + 400 missing_arguments
        let connClient = URLSessionCloudConnectorClient(session: session)
        nonisolated(unsafe) var invokeBody: [String: Any]?
        StubURLProtocol.handler = { _, body in
            invokeBody = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            let approvalJson = """
            {
              "approval": {
                "approvalId": "ccapr_wire_1",
                "connectorId": "stripe",
                "connectorName": "Stripe",
                "toolName": "create_refund",
                "summary": "Refund £25.00 on ch_123",
                "argsDigest": "abc123digest",
                "executionBadge": "Via Teyrin Cloud",
                "expiresAt": "2026-12-29T12:00:00Z",
                "zdrRequired": false,
                "connectorRevision": 3,
                "conversationId": "cloud_conv_42",
                "endpointUrl": "https://api.stripe.com/v1/refunds",
                "args": { "charge": "ch_123", "amount": 2500, "reason": "requested_by_customer" },
                "displayFields": [
                  { "label": "Amount", "value": "2500" },
                  { "label": "Charge", "value": "ch_123" },
                  { "label": "Destination endpoint", "value": "https://api.stripe.com/v1/refunds" }
                ]
              }
            }
            """
            return (202, Data(approvalJson.utf8))
        }
        let outcome = try await connClient.invokeTool(
            syncUrl: "https://sync.teyrin.app",
            licenceToken: "teyrin1.abc.sig",
            connectorId: "stripe",
            toolName: "create_refund",
            args: ["charge": .string("ch_123"), "amount": .number(2500)],
            conversationId: "cloud_conv_42"
        )
        #expect((invokeBody?["conversationId"] as? String) == "cloud_conv_42")
        #expect((invokeBody?["toolName"] as? String) == "create_refund")
        guard case .approvalRequired(let wireApproval) = outcome else {
            Issue.record("Expected approvalRequired")
            return
        }
        #expect(wireApproval.conversationId == "cloud_conv_42")
        #expect(wireApproval.connectorRevision == 3)
        #expect(wireApproval.endpointUrl == "https://api.stripe.com/v1/refunds")
        #expect(wireApproval.args["amount"]?.int == 2500)
        #expect(wireApproval.effectiveDisplayFields.count == 3)

        // 3. HTTP 400 missing_arguments handled cleanly
        StubURLProtocol.handler = { _, _ in
            let err = #"{"error":"missing_arguments","missingFields":["repo","title"],"message":"Provide repo as owner/name."}"#
            return (400, Data(err.utf8))
        }
        let missing = try await connClient.invokeTool(
            syncUrl: "https://sync.teyrin.app",
            licenceToken: "teyrin1.abc.sig",
            connectorId: "github",
            toolName: "create_issue",
            args: [:],
            conversationId: "cloud_conv_42"
        )
        guard case .missingArguments(let fields, _) = missing else {
            Issue.record("Expected missingArguments")
            return
        }
        #expect(fields == ["repo", "title"])

        // 4. Resolve sends conversationId and stays truthful on unknown_outcome
        nonisolated(unsafe) var resolveBody: [String: Any]?
        StubURLProtocol.handler = { _, body in
            resolveBody = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            return (502, Data(#"{"status":"unknown_outcome","message":"Upstream timed out after dispatch."}"#.utf8))
        }
        let res = try await connClient.resolveApproval(
            syncUrl: "https://sync.teyrin.app",
            licenceToken: "teyrin1.abc.sig",
            approvalId: "ccapr_wire_1",
            argsDigest: "abc123digest",
            approve: true,
            conversationId: "cloud_conv_42"
        )
        #expect((resolveBody?["conversationId"] as? String) == "cloud_conv_42")
        #expect(res.status == "unknown_outcome")
        #expect(res.message == "Upstream timed out after dispatch.")

        // 5. HTTP 400 invalid_arguments also returns structured missingArguments outcome
        StubURLProtocol.handler = { _, _ in
            (400, Data(#"{"error":"invalid_arguments","invalidFields":["to"],"message":"Provide a single valid email address."}"#.utf8))
        }
        let invalid = try await connClient.invokeTool(
            syncUrl: "https://sync.teyrin.app",
            licenceToken: "teyrin1.abc.sig",
            connectorId: "m365",
            toolName: "send_mail",
            args: ["to": .string("bad\r\ncc:evil@example.com")],
            conversationId: "cloud_conv_42"
        )
        guard case .missingArguments(let invalidFields, _) = invalid else {
            Issue.record("Expected invalid_arguments -> missingArguments")
            return
        }
        #expect(invalidFields == ["to"])

        // 6. HTTP 409 sync-connectors stale error codes resolve cleanly as status:"stale"
        for errCode in ["approval_stale_connector_changed", "approval_conversation_mismatch"] {
            StubURLProtocol.handler = { _, _ in
                (409, Data(#"{"error":"\#(errCode)","message":"Connector or conversation no longer matches."}"#.utf8))
            }
            let stale = try await connClient.resolveApproval(
                syncUrl: "https://sync.teyrin.app",
                licenceToken: "teyrin1.abc.sig",
                approvalId: "ccapr_wire_1",
                argsDigest: "abc123digest",
                approve: true,
                conversationId: "cloud_conv_42"
            )
            #expect(stale.status == "stale")
        }
    }

    @Test("In-flight approvalRequired is still recorded and persisted for Chat A when the user switches to Chat B before tool invocation returns")
    @MainActor
    func inFlightApprovalPreservedAcrossChatSwitch() async throws {
        final class ToolDirect: DirectAiGateway, @unchecked Sendable {
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "teyrinf1.fake.sig" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { PhaseS25MobileStandaloneTests.fakeLicence(plan: "pro") }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }
            func streamChatStep(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition], billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> DirectModelStepResult {
                let tool = tools.first(where: { $0.name.contains("create_issue") })!
                return DirectModelStepResult(text: "", toolCalls: [
                    DirectToolCall(id: "tc_gh", name: tool.name, argumentsJson: #"{"repo":"acme/app","title":"Fix sync bug"}"#)
                ])
            }
        }

        final class GatedConnectors: CloudConnectorGateway, @unchecked Sendable {
            private let lock = NSLock()
            private var continuation: CheckedContinuation<CloudConnectorInvokeOutcome, Error>?
            var invokeStarted = false

            func listConnectors(syncUrl: String, licenceToken: String) async throws -> [CloudConnector] {
                [CloudConnector(connectorId: "github", providerKind: "github", displayName: "GitHub", enabled: true, hasSecret: true, revision: 1)]
            }

            func invokeTool(syncUrl: String, licenceToken: String, connectorId: String, toolName: String, args: [String: JSONValue], conversationId: String?) async throws -> CloudConnectorInvokeOutcome {
                try await withCheckedThrowingContinuation { cont in
                    lock.withLock {
                        invokeStarted = true
                        continuation = cont
                    }
                }
            }

            func waitForInvokeStart() async {
                for _ in 0..<200 {
                    if lock.withLock({ invokeStarted }) { return }
                    try? await Task.sleep(for: .milliseconds(5))
                }
            }

            func releaseWithApproval(conversationId: String) {
                let cont = lock.withLock { () -> CheckedContinuation<CloudConnectorInvokeOutcome, Error>? in
                    let c = continuation
                    continuation = nil
                    return c
                }
                cont?.resume(returning: .approvalRequired(CloudConnectorApproval(
                    approvalId: "ccapr_inflight_1",
                    connectorId: "github",
                    connectorName: "GitHub",
                    toolName: "create_issue",
                    summary: "Create issue Fix sync bug in acme/app",
                    argsDigest: "digest_inflight_1",
                    displayFields: [
                        ApprovalField(label: "Repository", value: "acme/app"),
                        ApprovalField(label: "Title", value: "Fix sync bug"),
                    ],
                    args: ["repo": .string("acme/app"), "title": .string("Fix sync bug")],
                    connectorRevision: 1,
                    conversationId: conversationId
                )))
            }
        }

        let defaults = UserDefaults(suiteName: "s25.inflight.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let vault = FakeVault(cloud: CloudAccountVault(licenceToken: Self.fakeLicence(plan: "pro"), planId: "pro", planName: "Pro"))
        let connectors = GatedConnectors()
        let store = AppStore(vault: vault, defaults: defaults, appVersion: "1.0.2", directAi: ToolDirect(), cloudSyncApi: RecordingSyncApi(), cloudConnectorApi: connectors, cloudCache: MemCache())

        // Start send in Chat A
        store.chat.draft = "Open a GitHub issue in acme/app titled Fix sync bug"
        let sendTask = Task { await store.send() }
        await connectors.waitForInvokeStart()
        let chatAId = try #require(store.chat.id)

        // User switches to Chat B while Chat A's connector invocation is STILL in flight!
        store.newChat()
        let chatBId = "cloud_chat_b_switch"
        store.chat.id = chatBId

        // Connector returns .approvalRequired for Chat A
        connectors.releaseWithApproval(conversationId: chatAId)
        await sendTask.value

        // Chat B MUST remain clean, while Chat A MUST have its approval & persisted waiting message!
        #expect(store.chat.id == chatBId)
        #expect(store.chat.messages.isEmpty)
        #expect(store.pendingCloudApprovals(for: chatBId).isEmpty)
        #expect(store.pendingCloudApprovals(for: chatAId).count == 1)

        // Open Chat A -> waiting message and approval are both intact!
        let chatASummary = try #require(store.conversations.first(where: { $0.id == chatAId }))
        store.open(chatASummary)
        #expect(store.chat.messages.contains(where: { $0.content.contains("requires your approval") }))
        #expect(store.pendingCloudApprovals(for: store.chat.id).first?.approvalId == "ccapr_inflight_1")
    }
}
