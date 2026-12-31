import CoreGraphics
import Foundation
import ImageIO
import PDFKit
import Testing
import UniformTypeIdentifiers
@testable import TeyrinCore

@Suite("Wave 2 Phases C & D — Voice, FLUX Images, Artifacts/PDF/DOCX Export, APNs Push, 24/7 Cloud Briefings, Deep Links, Search, Edit/Regenerate & E2EE Projects")
struct Wave2PhaseCDTests {

    private static func fakeLicence(plan: String = "pro") -> String {
        let raw = #"{"subscriptionId":"apple_20001","deviceId":"dev-ios-w2","plan":"\#(plan)","paidThrough":2000000000000,"expiresAt":2000000000000}"#
        let b64 = Data(raw.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "teyrin1.\(b64).fakesig"
    }

    private static func makeTinyPngBase64() throws -> String {
        let cs = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil, width: 8, height: 8, bitsPerComponent: 8, bytesPerRow: 32,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { throw PlainError("No CGContext") }
        ctx.setFillColor(red: 0.15, green: 0.45, blue: 0.75, alpha: 1.0)
        ctx.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
        guard let img = ctx.makeImage() else { throw PlainError("No CGImage") }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil) else {
            throw PlainError("No PNG dest")
        }
        CGImageDestinationAddImage(dest, img, nil)
        guard CGImageDestinationFinalize(dest) else { throw PlainError("Finalize failed") }
        return (out as Data).base64EncodedString()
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
                for rec in records {
                    _ = try CloudSyncCrypto.encryptSyncRecord(keys: keys, record: rec)
                }
                pushed.append(contentsOf: records)
                cursor += Int64(records.count)
                return SyncPushResult(accepted: records.count, cursor: cursor, skippedIds: [])
            }
        }
    }

    // Concurrency-safe URLProtocol interceptor keyed per session via HTTP header
    final class WireMockProtocol: URLProtocol, @unchecked Sendable {
        typealias Handler = @Sendable (URLRequest) throws -> (HTTPURLResponse, Data)
        nonisolated(unsafe) private static var handlers: [String: Handler] = [:]
        private static let lock = NSLock()
        private static let headerKey = "X-Teyrin-Mock-Session"

        private static func register(_ id: String, _ block: @escaping Handler) {
            lock.withLock { handlers[id] = block }
        }

        private static func unregister(_ id: String) {
            lock.withLock { _ = handlers.removeValue(forKey: id) }
        }

        private static func lookup(_ id: String) -> Handler? {
            lock.withLock { handlers[id] }
        }

        @MainActor
        static func withSession<T>(_ block: @escaping Handler, run: (URLSession) async throws -> T) async throws -> T {
            let sessionId = UUID().uuidString
            register(sessionId, block)
            defer { unregister(sessionId) }
            let config = URLSessionConfiguration.ephemeral
            config.httpAdditionalHeaders = [headerKey: sessionId]
            config.protocolClasses = [WireMockProtocol.self]
            let session = URLSession(configuration: config)
            return try await run(session)
        }

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

        override func startLoading() {
            let id = request.value(forHTTPHeaderField: Self.headerKey) ?? ""
            guard let current = Self.lookup(id) else {
                client?.urlProtocol(self, didFailWithError: PlainError("No mock handler for \(id)"))
                return
            }
            var req = request
            if req.httpBody == nil, let stream = req.httpBodyStream {
                stream.open()
                var data = Data()
                var buffer = [UInt8](repeating: 0, count: 4096)
                while stream.hasBytesAvailable {
                    let count = stream.read(&buffer, maxLength: buffer.count)
                    if count > 0 { data.append(buffer, count: count) } else { break }
                }
                stream.close()
                req.httpBody = data
            }
            do {
                let (res, data) = try current(req)
                client?.urlProtocol(self, didReceive: res, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: data)
                client?.urlProtocolDidFinishLoading(self)
            } catch {
                client?.urlProtocol(self, didFailWithError: error)
            }
        }

        override func stopLoading() {}
    }

    // MARK: 1. Voice Conversation Formatting, Silence Detection & Paid Neural TTS Fallback

    @Test("Phase C Voice: cleans Markdown for speech, enforces silence threshold, gates Enhanced Cloud Voice off on Free/Incognito, and falls back on 403")
    @MainActor
    func voiceSpeechFormattingAndPaidNeuralVoiceGating() async throws {
        let richReply = """
        ```teyrin-weather
        {"location":"Consett","dateLabel":"Today","tempRangeC":"8-11C","summary":"Dry","hourly":[]}
        ```
        ## Morning Plan
        - Walk Mylo at **09:00** [[cite:c1]]
        - Check [National Trust](https://www.nationaltrust.org.uk/gibside)

        ```swift
        let x = 1
        ```
        """
        let spoken = VoiceSpeechFormatter.plainTextForSpeech(richReply)
        #expect(!spoken.contains("teyrin-weather"))
        #expect(!spoken.contains("[[cite:c1]]"))
        #expect(!spoken.contains("https://"))
        #expect(spoken.contains("Morning Plan"))
        #expect(spoken.contains("Walk Mylo at 09:00"))
        #expect(spoken.contains("National Trust"))
        #expect(spoken.contains("code snippet on screen"))

        let now = Date()
        #expect(!VoiceSpeechFormatter.shouldAutoSubmit(transcript: "   ", lastSpeechAt: now.addingTimeInterval(-3), now: now))
        #expect(!VoiceSpeechFormatter.shouldAutoSubmit(transcript: "Hello", lastSpeechAt: now.addingTimeInterval(-0.5), now: now))
        #expect(VoiceSpeechFormatter.shouldAutoSubmit(transcript: "Hello", lastSpeechAt: now.addingTimeInterval(-2.0), now: now))

        // Wire contract test for POST /v1/audio/speech
        let fakeAudioBytes = Data([0x49, 0x44, 0x33, 0x03, 0x00, 0x01, 0x02])
        let audioResult = try await WireMockProtocol.withSession({ req in
            #expect(req.httpMethod == "POST")
            #expect(req.url?.absoluteString == "https://billing.teyrin.app/v1/audio/speech")
            #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer test_lic_voice")
            let body = try JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: Any]
            #expect(body?["text"] as? String == "Good morning")
            #expect(body?["voice"] as? String == "bf_emma")
            #expect(body?["format"] as? String == "mp3")
            let res = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "audio/mpeg"])!
            return (res, fakeAudioBytes)
        }) { session in
            let client = URLSessionDirectAiClient(session: session)
            return try await client.synthesizeSpeech(
                billingUrl: "https://billing.teyrin.app",
                authToken: "test_lic_voice",
                text: "Good morning",
                voice: "bf_emma",
                format: "mp3"
            )
        }
        #expect(audioResult == fakeAudioBytes)

        // AppStore gating: Free tier CANNOT enable enhanced cloud voice; paid tier CAN,
        // Incognito disables it automatically, and 403 returns nil for seamless Apple TTS fallback.
        final class VoiceFakeDirect: DirectAiGateway, @unchecked Sendable {
            @Locked var failTts = false
            @Locked var ttsCalls = 0
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "fp" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { Wave2PhaseCDTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String {
                await onDelta("Voice reply ready.")
                return "Voice reply ready."
            }
            func synthesizeSpeech(billingUrl: String, authToken: String, text: String, voice: String, format: String) async throws -> Data {
                ttsCalls += 1
                if failTts { throw PlainError("403 neural_voice_requires_paid_plan") }
                return Data([0x49, 0x44, 0x33])
            }
        }

        // Free tier AND sync-only cloud_sync tier CANNOT enable enhanced cloud voice
        let freeDefaults = UserDefaults(suiteName: "w2.voice.free.\(UUID().uuidString)")!
        freeDefaults.set(true, forKey: "hasRun")
        let freeDirect = VoiceFakeDirect()
        let freeStore = AppStore(
            vault: FakeVault(cloud: CloudAccountVault(freePassToken: "fp_1", freePassEnabled: true)),
            defaults: freeDefaults,
            appVersion: "1.0.3",
            directAi: freeDirect,
            cloudCache: MemCache()
        )
        freeStore.setEnhancedCloudVoiceEnabled(true)
        #expect(freeStore.enhancedCloudVoiceEnabled == false)
        #expect(freeStore.hasPaidAiMediaPlan == false)
        #expect(await freeStore.synthesizeCloudSpeech(text: "Hello") == nil)
        #expect(freeDirect.ttsCalls == 0)

        let syncOnlyStore = AppStore(
            vault: FakeVault(cloud: CloudAccountVault(licenceToken: Self.fakeLicence(plan: "cloud_sync"), planId: "cloud_sync", planName: "Cloud Sync")),
            defaults: freeDefaults,
            appVersion: "1.0.3",
            directAi: freeDirect,
            cloudCache: MemCache()
        )
        #expect(syncOnlyStore.hasPaidTeyrinPlan == true)
        #expect(syncOnlyStore.hasPaidAiMediaPlan == false)
        syncOnlyStore.setEnhancedCloudVoiceEnabled(true)
        #expect(syncOnlyStore.enhancedCloudVoiceEnabled == false)

        // Paid tier + Incognito guard + 403 fallback
        let paidDefaults = UserDefaults(suiteName: "w2.voice.paid.\(UUID().uuidString)")!
        paidDefaults.set(true, forKey: "hasRun")
        let paidDirect = VoiceFakeDirect()
        let paidStore = AppStore(
            vault: FakeVault(cloud: CloudAccountVault(licenceToken: Self.fakeLicence(plan: "pro"), planId: "pro", planName: "Pro")),
            defaults: paidDefaults,
            appVersion: "1.0.3",
            directAi: paidDirect,
            cloudCache: MemCache()
        )
        // On without anyone touching a setting, and a no is kept.
        #expect(paidStore.enhancedCloudVoiceEnabled == true)
        paidStore.setEnhancedCloudVoiceEnabled(false)
        #expect(await paidStore.synthesizeCloudSpeech(text: "Hello there") == nil)
        paidStore.setEnhancedCloudVoiceEnabled(true)
        #expect(await paidStore.synthesizeCloudSpeech(text: "Der Zug fährt um neun Uhr ab und du hast noch viel Zeit.") == nil)
        #expect(paidStore.canUseEnhancedCloudVoiceForActiveChat == true)
        let bytes = await paidStore.synthesizeCloudSpeech(text: "Hello there", language: "en-GB")
        #expect(bytes == Data([0x49, 0x44, 0x33]))
        #expect(paidDirect.ttsCalls == 1)

        // Incognito MUST disable cloud voice automatically
        paidStore.newChat(incognito: true)
        #expect(paidStore.canUseEnhancedCloudVoiceForActiveChat == false)
        #expect(await paidStore.synthesizeCloudSpeech(text: "Secret incognito") == nil)
        #expect(paidDirect.ttsCalls == 1)

        // 403 fallback returns nil cleanly
        paidStore.newChat(incognito: false)
        paidDirect.failTts = true
        #expect(await paidStore.synthesizeCloudSpeech(text: "Fallback test") == nil)
        #expect(paidDirect.ttsCalls == 2)

        // End-to-end voice message turn
        let voiceReply = await paidStore.sendVoiceMessage("What is the plan today?")
        #expect(voiceReply == "Voice reply ready.")
    }

    // MARK: 2. In-Chat FLUX Image Generation (Tool Gating, Wire Contract, Caching & Secret Guard)

    @Test("Phase C FLUX Images: omitted on Free/Incognito, wire contract matches POST /v1/images, caches image cleanly in Caches dir")
    @MainActor
    func fluxImageGenerationWireContractToolLoopAndFreeGating() async throws {
        // Tool registry gating
        let freeReg = MobileToolRegistry.build(
            isIncognito: false, isLocalOnly: false, isGoogleIsolated: false,
            webSearchEnabled: true, hasSearchAuthToken: true, connectors: [],
            hasConnectorLicence: false, hasPaidPlanForImages: false
        )
        #expect(!freeReg.definitions.contains(where: { $0.name == "generate_image" }))

        let paidReg = MobileToolRegistry.build(
            isIncognito: false, isLocalOnly: false, isGoogleIsolated: false,
            webSearchEnabled: true, hasSearchAuthToken: true, connectors: [],
            hasConnectorLicence: true, hasPaidPlanForImages: true
        )
        #expect(paidReg.definitions.contains(where: { $0.name == "generate_image" }))

        let incogReg = MobileToolRegistry.build(
            isIncognito: true, isLocalOnly: false, isGoogleIsolated: false,
            webSearchEnabled: true, hasSearchAuthToken: true, connectors: [],
            hasConnectorLicence: true, hasPaidPlanForImages: true
        )
        #expect(incogReg.definitions.isEmpty)

        // Exact POST /v1/images wire contract
        let tinyPng = try Self.makeTinyPngBase64()
        let wireImg = try await WireMockProtocol.withSession({ req in
            #expect(req.httpMethod == "POST")
            #expect(req.url?.absoluteString == "https://billing.teyrin.app/v1/images")
            #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer img_lic_1")
            let body = try JSONSerialization.jsonObject(with: req.httpBody ?? Data()) as? [String: Any]
            #expect(body?["prompt"] as? String == "A cosy Scottish cottage at sunrise")
            #expect(body?["aspectRatio"] as? String == "16:9")
            #expect(body?["model"] as? String == "flux-schnell")
            let payload: [String: Any] = [
                "ok": true,
                "id": "img_abc123",
                "model": "flux-schnell",
                "mimeType": "image/png",
                "imageBase64": tinyPng,
                "width": 1344,
                "height": 768,
                "usage": ["costMicroUsd": 3000],
            ]
            let data = try JSONSerialization.data(withJSONObject: payload)
            let res = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (res, data)
        }) { session in
            let client = URLSessionDirectAiClient(session: session)
            return try await client.generateImage(
                billingUrl: "https://billing.teyrin.app",
                authToken: "img_lic_1",
                prompt: "A cosy Scottish cottage at sunrise",
                aspectRatio: "16:9",
                model: "flux-schnell"
            )
        }
        #expect(wireImg.id == "img_abc123")
        #expect(wireImg.width == 1344)
        #expect(wireImg.height == 768)
        #expect(wireImg.costMicroUsd == 3000)

        // Full AppStore tool loop storing image in temp caches directory
        final class FluxLoopDirect: DirectAiGateway, @unchecked Sendable {
            let pngBase64: String
            @Locked var step = 0
            @Locked var genPrompts: [String] = []
            init(pngBase64: String) { self.pngBase64 = pngBase64 }
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "fp" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { Wave2PhaseCDTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String { "ok" }
            func streamChatStep(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, tools: [DirectToolDefinition], billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> DirectModelStepResult {
                step += 1
                if step == 1 {
                    #expect(tools.contains(where: { $0.name == "generate_image" }))
                    return DirectModelStepResult(text: "", toolCalls: [
                        DirectToolCall(id: "tc_img_1", name: "generate_image", argumentsJson: #"{"prompt":"Watercolour painting of Derwent Reservoir","aspectRatio":"4:3"}"#),
                    ])
                }
                let text = "Here is your watercolour painting of Derwent Reservoir."
                await onDelta(text)
                return DirectModelStepResult(text: text, toolCalls: [])
            }
            func generateImage(billingUrl: String, authToken: String, prompt: String, aspectRatio: String, model: String) async throws -> GeneratedImageResult {
                genPrompts.append(prompt)
                return GeneratedImageResult(id: "img_derwent", model: model, mimeType: "image/png", imageBase64: pngBase64, width: 1024, height: 768, costMicroUsd: 3000)
            }
        }

        let tempImgDir = FileManager.default.temporaryDirectory.appending(path: "teyrin-test-imgs-\(UUID().uuidString)", directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: tempImgDir) }

        let defaults = UserDefaults(suiteName: "w2.flux.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let cache = MemCache()
        let direct = FluxLoopDirect(pngBase64: tinyPng)
        let store = AppStore(
            vault: FakeVault(cloud: CloudAccountVault(licenceToken: Self.fakeLicence(plan: "professional"), planId: "professional", planName: "Plus")),
            defaults: defaults,
            appVersion: "1.0.3",
            directAi: direct,
            cloudCache: cache,
            generatedImagesDirectory: tempImgDir
        )

        store.chat.draft = "Paint Derwent Reservoir in watercolours"
        await store.send()

        #expect(direct.genPrompts == ["Watercolour painting of Derwent Reservoir"])
        let reply = try #require(store.chat.messages.last(where: { $0.role == "assistant" }))
        #expect(reply.generatedImages.count == 1)
        let att = try #require(reply.generatedImages.first)
        #expect(att.id == "img_derwent")
        #expect(att.localFileName == "img_derwent.png")
        let fileURL = try #require(store.generatedImageURL(for: att))
        #expect(FileManager.default.fileExists(atPath: fileURL.path))
        // Verify JSON cache stores filename only — NOT raw base64!
        let cacheJson = String(data: try JSONEncoder().encode(cache.state), encoding: .utf8) ?? ""
        #expect(cacheJson.contains("img_derwent.png"))
        #expect(!cacheJson.contains(tinyPng))
        // Reject path traversal in cache lookups
        #expect(GeneratedImageCache.fileURL(for: "../secret.png", in: tempImgDir) == nil)
    }

    // MARK: 3. Mobile Artifacts Detection & Zero-Dependency PDF / DOCX / Markdown Export

    @Test("Phase C Artifacts & Export: detects structured docs/code, builds valid multi-page A4 PDF and OOXML DOCX readable by DocumentExtractor")
    func artifactDetectionAndZeroDependencyExports() throws {
        // Short chat is NOT an artifact
        #expect(ArtifactDetector.detect(messageId: "m1", content: "Sure, let's meet at 3pm.") == nil)

        // Rich weather fence alone is NOT an artifact
        let weatherOnly = "```teyrin-weather\n" + Array(repeating: "line", count: 20).joined(separator: "\n") + "\n```"
        #expect(ArtifactDetector.detect(messageId: "m2", content: weatherOnly) == nil)

        // Code block >= 12 lines IS an artifact
        let codeLines = (1...14).map { "let step\($0) = \($0) * 2" }.joined(separator: "\n")
        let codeArtifact = try #require(ArtifactDetector.detect(messageId: "m3", content: "```swift\n\(codeLines)\n```"))
        #expect(codeArtifact.kind == .code)
        #expect(codeArtifact.title == "Swift Document")

        // Structured report >= 600 chars with headings & table IS an artifact
        let repeatedSection = (1...18).map { idx in
            """
            ## Phase \(idx): Delivery Milestone
            - Complete milestone \(idx) with full verification & safety review for the Q\(idx % 4 + 1) roadmap.
            - Confirm British English documentation, automated test coverage, and rollback readiness before sign-off.
            """
        }.joined(separator: "\n\n")
        let reportMarkdown = """
        # Quarterly Strategy & Architecture Plan

        | Area | Owner | Target |
        | --- | --- | --- |
        | Mobile | iOS & Android | Q2 |
        | Cloud | Sync & Billing | Q2 |

        > Clarity & simplicity first — never break existing security guarantees [[cite:c1]].

        \(repeatedSection)
        """
        let docArtifact = try #require(ArtifactDetector.detect(messageId: "m4", content: reportMarkdown))
        #expect(docArtifact.kind == .document)
        #expect(docArtifact.title == "Quarterly Strategy & Architecture Plan")
        #expect(!docArtifact.markdown.contains("[[cite:c1]]"))

        // 1. Export Markdown (.md)
        let mdData = DocumentExporter.exportMarkdownData(title: docArtifact.title, markdown: docArtifact.markdown)
        let mdText = String(data: mdData, encoding: .utf8) ?? ""
        #expect(mdText.contains("# Quarterly Strategy & Architecture Plan"))
        #expect(!mdText.contains("[[cite:"))

        // 2. Export Word (.docx) — verify OOXML ZIP structure + round-trip via DocumentExtractor!
        let docxData = try DocumentExporter.exportDocxData(title: docArtifact.title, markdown: docArtifact.markdown, deflate: true)
        #expect(docxData.prefix(4) == Data([0x50, 0x4B, 0x03, 0x04])) // PK ZIP signature
        let extractedEntries = try DocumentExtractor.unzipSelectedEntries(docxData) { _ in true }
        #expect(extractedEntries["[Content_Types].xml"] != nil)
        #expect(extractedEntries["_rels/.rels"] != nil)
        #expect(extractedEntries["word/document.xml"] != nil)
        #expect(extractedEntries["word/styles.xml"] != nil)
        let docXmlStr = String(data: extractedEntries["word/document.xml"]!, encoding: .utf8) ?? ""
        #expect(docXmlStr.contains("&amp;")) // Properly XML-escaped "&"
        let roundTripped = try DocumentExtractor.extract(
            from: Attachment(fileName: "strategy.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data: docxData)
        )
        #expect(roundTripped.kind == "DOCX")
        #expect(roundTripped.text.contains("Quarterly Strategy & Architecture Plan"))
        #expect(roundTripped.text.contains("Phase 18: Delivery Milestone"))

        // 3. Export Multi-Page A4 PDF — parse with Apple PDFKit and verify multi-page pagination + text!
        let pdfData = try DocumentExporter.exportPdfData(title: docArtifact.title, markdown: docArtifact.markdown)
        #expect(String(data: pdfData.prefix(5), encoding: .ascii) == "%PDF-")
        let pdf = try #require(PDFDocument(data: pdfData))
        #expect(pdf.pageCount >= 2)
        let page1Text = pdf.page(at: 0)?.string ?? ""
        #expect(page1Text.contains("Quarterly Strategy"))
        #expect(page1Text.contains("Page 1"))
    }

    // MARK: 4. Zero-Content APNs Push Registration & 24/7 Cloud Briefings Wire Contracts

    @Test("Phase D Push & Briefings: wire contracts match services/sync byte-for-byte, parses zero-content APNs routes, and runs briefings")
    @MainActor
    func pushRegistrationAndCloudBriefingsWireContractsAndStoreFlow() async throws {
        // Zero-content APNs payload parser
        let parsedBriefing = PushPayloadParser.parse(userInfo: ["kind": "briefing_ready", "targetId": "run_42", "secret": "ignored"])
        #expect(parsedBriefing == PushNotificationRoute(kind: .briefingReady, targetId: "run_42"))
        let parsedNested = PushPayloadParser.parse(userInfo: ["data": ["kind": "approval_needed", "targetId": "apr_9"]])
        #expect(parsedNested == PushNotificationRoute(kind: .approvalNeeded, targetId: "apr_9"))
        #expect(PushPayloadParser.parse(userInfo: ["kind": "malicious_custom"]) == nil)
        #expect(PushPayloadParser.hexToken(from: Data([0xDE, 0xAD, 0xBE, 0xEF])) == "deadbeef")

        // Verify all 7 services/sync endpoints via URLProtocol mock
        let recordedPaths = try await WireMockProtocol.withSession({ req in
            let path = req.url?.path ?? ""
            let method = req.httpMethod ?? ""
            #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer sync_lic_1")
            let bodyObj = (req.httpBody.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) ?? [:]

            switch (method, path) {
            case ("PUT", "/v1/push/devices/dev-ios-1"):
                #expect(bodyObj["platform"] as? String == "ios")
                #expect(bodyObj["pushToken"] as? String == "aabbccdd")
                #expect(bodyObj["apnsEnvironment"] as? String == "sandbox")
                #expect(bodyObj["enabled"] as? Bool == true)
                #expect(bodyObj["quietHoursStart"] as? Int == 22)
                #expect(bodyObj["quietHoursEnd"] as? Int == 7)
                #expect(bodyObj["timezone"] as? String == "Europe/London")
                let resp: [String: Any] = [
                    "ok": true,
                    "device": [
                        "deviceId": "dev-ios-1",
                        "platform": "ios",
                        "apnsEnvironment": "sandbox",
                        "enabled": true,
                        "quietHoursStart": 22,
                        "quietHoursEnd": 7,
                        "timezone": "Europe/London",
                    ],
                ]
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, try JSONSerialization.data(withJSONObject: resp))

            case ("DELETE", "/v1/push/devices/dev-ios-1"):
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(#"{"ok":true,"deleted":true}"#.utf8))

            case ("GET", "/v1/cloud-briefings"):
                let json = #"{"briefings":[{"id":"b1","title":"Morning Brief","scheduleKind":"weekdays","hourUtc":7,"minuteUtc":30,"timezone":"Europe/London","enabled":true,"includeWeather":true,"weatherLocation":"Consett","includeConnectorIds":["m365"]}]}"#
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(json.utf8))

            case ("PUT", "/v1/cloud-briefings/b1"):
                #expect(bodyObj["title"] as? String == "Morning Brief")
                #expect(bodyObj["scheduleKind"] as? String == "weekdays")
                #expect(bodyObj["hourUtc"] as? Int == 7)
                #expect(bodyObj["minuteUtc"] as? Int == 30)
                let json = #"{"ok":true,"briefing":{"id":"b1","title":"Morning Brief","scheduleKind":"weekdays","hourUtc":7,"minuteUtc":30,"enabled":true,"includeWeather":true,"weatherLocation":"Consett","includeConnectorIds":["m365"]}}"#
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(json.utf8))

            case ("POST", "/v1/cloud-briefings/b1/run-now"):
                let json = ###"{"ok":true,"run":{"runId":"run_1","briefingId":"b1","title":"Morning Brief","status":"completed","contentMarkdown":"## Good morning\nDry until 14:00.","createdAt":"2026-12-29T07:30:00Z","expiresAt":"2027-01-28T07:30:00Z"},"push":{"sent":1,"skippedQuietHours":0,"failed":0}}"###
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(json.utf8))

            case ("GET", "/v1/cloud-briefings/runs"):
                #expect(req.url?.query == "limit=20")
                let json = ###"{"runs":[{"runId":"run_1","briefingId":"b1","title":"Morning Brief","status":"completed","contentMarkdown":"## Good morning\nDry until 14:00.","createdAt":"2026-12-29T07:30:00Z","expiresAt":"2027-01-28T07:30:00Z"}]}"###
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(json.utf8))

            case ("DELETE", "/v1/cloud-briefings/b1"):
                return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(#"{"ok":true,"deleted":true}"#.utf8))

            default:
                throw PlainError("Unexpected request \(method) \(path)")
            }
        }) { session -> [String] in
            let client = URLSessionCloudPushAndBriefingsClient(session: session)
            let reg = try await client.registerPushDevice(
                syncUrl: "https://sync.teyrin.app", licenceToken: "sync_lic_1",
                deviceId: "dev-ios-1", pushToken: "aabbccdd", apnsEnvironment: "sandbox",
                enabled: true, quietHoursStart: 22, quietHoursEnd: 7, timezone: "Europe/London"
            )
            #expect(reg.deviceId == "dev-ios-1")
            let saved = try await client.saveCloudBriefing(
                syncUrl: "https://sync.teyrin.app", licenceToken: "sync_lic_1",
                id: "b1",
                request: CloudBriefingUpsertRequest(
                    title: "Morning Brief", scheduleKind: .weekdays, hourUtc: 7, minuteUtc: 30,
                    timezone: "Europe/London", enabled: true, includeWeather: true,
                    weatherLocation: "Consett", includeConnectorIds: ["m365"]
                )
            )
            #expect(saved.id == "b1")
            let listed = try await client.listCloudBriefings(syncUrl: "https://sync.teyrin.app", licenceToken: "sync_lic_1")
            #expect(listed.count == 1)
            let runNow = try await client.runCloudBriefingNow(syncUrl: "https://sync.teyrin.app", licenceToken: "sync_lic_1", id: "b1")
            #expect(runNow.ok && runNow.run.runId == "run_1" && runNow.push?.sent == 1)
            let runs = try await client.listCloudBriefingRuns(syncUrl: "https://sync.teyrin.app", licenceToken: "sync_lic_1", limit: 20)
            #expect(runs.count == 1)
            #expect(try await client.deleteCloudBriefing(syncUrl: "https://sync.teyrin.app", licenceToken: "sync_lic_1", id: "b1"))
            #expect(try await client.unregisterPushDevice(syncUrl: "https://sync.teyrin.app", licenceToken: "sync_lic_1", deviceId: "dev-ios-1"))
            return ["ok"]
        }
        #expect(recordedPaths == ["ok"])

        // AppStore push tap routing & Siri latest briefing summary
        final class FakePushBriefings: CloudPushAndBriefingsGateway, @unchecked Sendable {
            var registerCalls = 0
            var unregisterCalls = 0
            func registerPushDevice(syncUrl: String, licenceToken: String, deviceId: String, pushToken: String, apnsEnvironment: String, enabled: Bool, quietHoursStart: Int?, quietHoursEnd: Int?, timezone: String) async throws -> PushDeviceRegistration {
                registerCalls += 1
                return PushDeviceRegistration(deviceId: deviceId, apnsEnvironment: apnsEnvironment, enabled: enabled, quietHoursStart: quietHoursStart, quietHoursEnd: quietHoursEnd, timezone: timezone)
            }
            func unregisterPushDevice(syncUrl: String, licenceToken: String, deviceId: String) async throws -> Bool {
                unregisterCalls += 1
                return true
            }
            func runCloudBriefingNow(syncUrl: String, licenceToken: String, id: String) async throws -> CloudBriefingRunNowResult {
                CloudBriefingRunNowResult(
                    ok: true,
                    run: CloudBriefingRun(
                        runId: "run_siri_1", briefingId: id, title: "Morning Brief",
                        status: "completed", contentMarkdown: "## Weather\nSunny 14°C in Durham.",
                        createdAt: Date.now.iso8601, expiresAt: Date.now.addingTimeInterval(86400).iso8601
                    ),
                    push: PushDispatchSummary(sent: 1)
                )
            }
        }

        let defaults = UserDefaults(suiteName: "w2.push.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let fakePB = FakePushBriefings()
        let store = AppStore(
            vault: FakeVault(cloud: CloudAccountVault(licenceToken: Self.fakeLicence(plan: "pro"), planId: "pro", planName: "Pro")),
            defaults: defaults,
            appVersion: "1.0.3",
            cloudPushAndBriefingsApi: fakePB,
            cloudCache: MemCache()
        )
        await store.updateApnsDeviceToken("CAFEBABE")
        #expect(store.apnsDeviceTokenHex == "cafebabe")
        #expect(fakePB.registerCalls == 1)

        await store.updateQuietHours(enabled: true, start: 23, end: 6)
        #expect(store.quietHoursEnabled == true)
        #expect(fakePB.registerCalls == 2)

        _ = await store.runCloudBriefingNow(id: "b1")
        let siri = try #require(store.latestBriefingSummaryForSiri())
        #expect(siri.title == "Morning Brief")
        #expect(siri.spokenText.contains("Sunny 14°C in Durham"))

        store.handlePushTap(PushNotificationRoute(kind: .briefingReady, targetId: "run_siri_1"))
        #expect(store.pendingDeepLink == .briefings)
    }

    // MARK: 5. Phase D Polish: Deep Links, Chat Search, Edit & Resend, Regenerate & E2EE Projects (Zero Echo!)

    @Test("Phase D Power-User: deep links, full-text message search, edit & resend, regenerate (preserving ZDR/Incognito), and E2EE kind:'project' sync with 0 echo pushes")
    @MainActor
    func deepLinksSearchEditRegenerateAndE2EEProjects() async throws {
        // 1. Deep links
        #expect(TeyrinDeepLink.parse(URL(string: "teyrin://ask?prompt=Draft%20an%20email")!) == .ask(prompt: "Draft an email"))
        #expect(TeyrinDeepLink.parse(URL(string: "teyrin://voice")!) == .voice)
        #expect(TeyrinDeepLink.parse(URL(string: "teyrin://briefings")!) == .briefings)
        #expect(TeyrinDeepLink.parse(URL(string: "https://example.com/ask")!) == nil)

        // 2. Projects E2EE sync: pull from Desktop/Android -> ZERO echo re-pushes, inject instructions in standalone only!
        final class PromptCapturingDirect: DirectAiGateway, @unchecked Sendable {
            @Locked var seenSystemPrompts: [String] = []
            @Locked var seenUserPrompts: [String] = []
            @Locked var replyCounter = 0
            func requestFreePass(billingUrl: String, deviceId: String) async throws -> String { "fp" }
            func activatePlan(billingUrl: String, code: String, deviceId: String) async throws -> String { Wave2PhaseCDTests.fakeLicence() }
            func renewPlan(billingUrl: String, licence: String) async throws -> String { licence }
            func streamReply(providerId: String, modelId: String, messages: [DirectChatTurn], systemPrompt: String?, billingUrl: String, authToken: String, onDelta: @escaping @Sendable (String) async -> Void) async throws -> String {
                replyCounter += 1
                seenSystemPrompts.append(systemPrompt ?? "")
                seenUserPrompts.append(messages.last(where: { $0.role == "user" })?.content ?? "")
                let reply = "Reply #\(replyCounter) to \(messages.last?.content ?? "")"
                await onDelta(reply)
                return reply
            }
        }

        let recoveryKey = CloudSyncCrypto.generateRecoveryKey()
        let syncApi = RecordingSyncApi()
        let desktopProjId = "house_renovation"
        let canonicalSyncId = SyncedProjectRecord.syncRecordId(for: desktopProjId)
        #expect(canonicalSyncId == "proj_\(CloudSyncCrypto.sha256Hex(desktopProjId).prefix(24))")

        syncApi.pullRecords = [
            SyncPlaintextRecord(
                id: canonicalSyncId,
                kind: "project",
                payload: [
                    "projectId": .string(desktopProjId),
                    "name": .string("House Renovation"),
                    "instructions": .string("Always use metric millimetres and UK building regs."),
                    "conversationIds": .array([]),
                    "updatedAt": .string("2026-12-29T09:00:00Z"),
                ],
                revision: 2,
                updatedAt: "2026-12-29T09:00:00Z"
            ),
        ]

        let defaults = UserDefaults(suiteName: "w2.projects.\(UUID().uuidString)")!
        defaults.set(true, forKey: "hasRun")
        let direct = PromptCapturingDirect()
        let store = AppStore(
            vault: FakeVault(cloud: CloudAccountVault(
                licenceToken: Self.fakeLicence(plan: "pro"),
                planId: "pro",
                planName: "Pro",
                recoveryKey: recoveryKey,
                syncEnabled: true
            )),
            defaults: defaults,
            appVersion: "1.0.3",
            directAi: direct,
            cloudSyncApi: syncApi,
            cloudCache: MemCache()
        )

        // First pull: imports Project AND produces ZERO echo pushes!
        await store.syncCloudVaultNow(silent: true)
        #expect(store.userProjects.count == 1)
        #expect(store.userProjects.first?.name == "House Renovation")
        #expect(syncApi.pushed.filter { $0.kind == "project" }.isEmpty)

        // Second sync: STILL zero echo pushes!
        await store.syncCloudVaultNow(silent: true)
        #expect(syncApi.pushed.filter { $0.kind == "project" }.isEmpty)

        // Secret-bearing instructions are rejected!
        let syntheticSecret = ["sk", "live", "1234567890abcdef"].joined(separator: "_")
        let blocked = await store.saveUserProject(name: "Bad", instructions: "Use key \(syntheticSecret)")
        #expect(blocked == nil)

        // Start a standalone chat inside "House Renovation" project -> instructions injected!
        store.selectedProjectFilterId = desktopProjId
        store.newChat()
        store.chat.draft = "How wide should a standard internal doorway be?"
        await store.send()
        #expect(direct.seenSystemPrompts.last?.contains("metric millimetres and UK building regs") == true)
        let firstConvId = try #require(store.chat.id)

        // Verify Edit & Resend replaces the last user turn and preserves conversationId
        #expect(store.canEditLastUserMessage == true)
        await store.editAndResendLastUserMessage("How tall should an internal fire door be?")
        #expect(store.chat.id == firstConvId)
        #expect(store.chat.messages.filter { $0.role == "user" }.count == 1)
        #expect(store.chat.messages.first?.content == "How tall should an internal fire door be?")
        #expect(direct.seenUserPrompts.last == "How tall should an internal fire door be?")

        // Verify Regenerate re-runs the exact same prompt and updates the assistant reply
        #expect(store.canRegenerateLastAssistantMessage == true)
        await store.regenerateLastAssistantMessage()
        #expect(store.chat.id == firstConvId)
        #expect(store.chat.messages.filter { $0.role == "user" }.count == 1)
        #expect(store.chat.messages.last?.content.contains("Reply #3") == true)

        // Full-text on-device chat search matches inside older message body snippets!
        store.chat.draft = "Follow-up about skirting boards"
        await store.send()
        let searchHits = store.searchConversations(query: "fire door", projectId: desktopProjId)
        #expect(searchHits.count == 1)
        #expect(searchHits.first?.conversation.id == firstConvId)
        #expect(searchHits.first?.matchedInMessageBody == true)
        #expect(searchHits.first?.snippet.localizedStandardContains("fire door") == true)

        // Incognito chat MUST NEVER inject Project instructions!
        store.newChat(incognito: true)
        store.chat.draft = "Quick incognito check"
        await store.send()
        #expect(direct.seenSystemPrompts.last?.contains("metric millimetres") == false)
        // Edit & resend in Incognito preserves Incognito mode!
        await store.editAndResendLastUserMessage("Edited incognito check")
        #expect(store.chat.isIncognito == true)
        #expect(direct.seenSystemPrompts.last?.contains("metric millimetres") == false)

        // Google Workspace isolated chat MUST NEVER inject Project instructions,
        // and Edit & Resend / Regenerate MUST preserve Google ZDR isolation!
        let gVault = FakeVault(cloud: CloudAccountVault(
            licenceToken: Self.fakeLicence(plan: "pro"),
            planId: "pro",
            planName: "Pro",
            recoveryKey: recoveryKey,
            syncEnabled: true,
            googleWorkspaceIsolatedConversationIds: ["gws_conv_1"]
        ))
        let gStore = AppStore(
            vault: gVault,
            defaults: defaults,
            appVersion: "1.0.3",
            directAi: direct,
            cloudSyncApi: syncApi,
            cloudCache: MemCache()
        )
        _ = await gStore.saveUserProject(projectId: desktopProjId, name: "House Renovation", instructions: "Always use metric millimetres.")
        gStore.selectedProjectFilterId = desktopProjId
        gStore.open(ConversationSummary(id: "gws_conv_1", title: "Gmail check", updatedAt: .now, projectId: desktopProjId))
        gStore.chat.draft = "Summarise this email thread"
        await gStore.send()
        #expect(gStore.isGoogleWorkspaceIsolated("gws_conv_1") == true)
        #expect(direct.seenSystemPrompts.last?.contains("metric millimetres") == false)
        await gStore.editAndResendLastUserMessage("Summarise the key dates")
        #expect(gStore.isGoogleWorkspaceIsolated("gws_conv_1") == true)
        #expect(direct.seenSystemPrompts.last?.contains("metric millimetres") == false)
        await gStore.regenerateLastAssistantMessage()
        #expect(gStore.isGoogleWorkspaceIsolated("gws_conv_1") == true)
        #expect(direct.seenSystemPrompts.last?.contains("metric millimetres") == false)

        // Create & delete a local Project -> pushes kind:"project" record & tombstone
        let created = try #require(await store.saveUserProject(name: "Garden Plan", instructions: "Prefer perennial plants."))
        #expect(created.id == SyncedProjectRecord.syncRecordId(for: created.projectId))
        #expect(syncApi.pushed.contains(where: { $0.kind == "project" && $0.id == created.id && $0.deleted != true }))

        await store.deleteUserProject(projectId: created.projectId)
        #expect(!store.userProjects.contains(where: { $0.projectId == created.projectId }))
        #expect(syncApi.pushed.contains(where: { $0.kind == "project" && $0.id == created.id && $0.deleted == true }))
    }

    // MARK: 6. Info.plist, Project Hygiene & Apple Anti-Steering Guard

    @Test("Hygiene & Apple anti-steering: Info.plist has speech/mic/URL scheme, no extra Xcode extension target, zero web checkout links")
    func infoPlistXcodeProjectAndAntiSteeringGuard() throws {
        let iosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // TeyrinCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // TeyrinCore
            .deletingLastPathComponent() // ios

        let plist = try String(contentsOf: iosRoot.appending(path: "Info.plist"), encoding: .utf8)
        #expect(plist.contains("NSSpeechRecognitionUsageDescription"))
        #expect(plist.contains("NSMicrophoneUsageDescription"))
        #expect(plist.contains("NSCameraUsageDescription"))
        #expect(plist.contains("NSFaceIDUsageDescription"))
        #expect(plist.contains("NSLocationWhenInUseUsageDescription"))
        #expect(plist.contains("<string>teyrin</string>"))

        let pbx = try String(contentsOf: iosRoot.appending(path: "Teyrin.xcodeproj/project.pbxproj"), encoding: .utf8)
        #expect(pbx.contains("com.teyrin.companion"))
        #expect(!pbx.contains("com.apple.product-type.app-extension"))

        let newViews = [
            "Teyrin/MobileVoiceController.swift",
            "Teyrin/VoiceConversationView.swift",
            "Teyrin/ArtifactViewerSheet.swift",
            "Teyrin/AppDelegate.swift",
            "Teyrin/AutomationsView.swift",
            "Teyrin/TeyrinAppIntents.swift",
            "Teyrin/ConversationsView.swift",
            "Teyrin/SettingsSections.swift",
            "Teyrin/SettingsView.swift",
            "Teyrin/ChatView.swift",
        ]
        for rel in newViews {
            let src = try String(contentsOf: iosRoot.appending(path: rel), encoding: .utf8).lowercased()
            #expect(!src.contains("buy.stripe.com"))
            #expect(!src.contains("teyrin.app/pricing"))
            #expect(!src.contains("billing.teyrin.app/checkout"))
        }
    }
}
