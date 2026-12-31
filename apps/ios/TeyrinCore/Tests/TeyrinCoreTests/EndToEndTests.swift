import CryptoKit
import Foundation
import Testing
@testable import TeyrinCore

private let control = ProcessInfo.processInfo.environment["TEYRIN_PHONE_LINK_TEST"]

/// This app's own networking against the real link and the real desktop server.
/// Skipped unless `corepack pnpm test:phone-link` has started them.
@Suite(.serialized, .enabled(if: control != nil))
struct EndToEndTests {
    private let artifact = ArtifactRef(artifactId: "a", versionId: "v1", title: "Report", format: "pdf", sizeBytes: 0)

    private func computer(_ action: String) async throws -> String {
        let (data, _) = try await URLSession.shared.data(from: URL(string: "\(control!)/\(action)")!)
        return String(decoding: data, as: UTF8.self)
    }

    private func pair() async throws -> Credentials {
        try await CompanionAPI.pair(PairingLink(computer("code")), deviceName: "iPhone", appVersion: "1.0.0").credentials
    }

    private func download(_ api: CompanionAPI) async throws -> String {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = try await api.download(artifact, into: folder)
        return Data(SHA256.hash(data: try Data(contentsOf: file))).hex
    }

    @Test func pairsDownloadsUploadsAndRecovers() async throws {
        let api = try await CompanionAPI(pair())
        defer { api.stop() }
        #expect(api.credentials.hostName == "Test computer")
        let expected = try await computer("file")
        let data = Data((0..<5 * 1024 * 1024).map { UInt8(truncatingIfNeeded: $0) }).base64EncodedString()
        async let upload = api.upload(
            AttachmentUpload(fileName: "photo.png", mimeType: "image/png", dataBase64: data), incognito: false
        )
        try await withThrowingTaskGroup(of: String.self) { group in
            for _ in 0..<6 { group.addTask { try await download(api) } }
            for try await hash in group { #expect(hash == expected) }
        }
        #expect(try await upload.fileId == "file_1")
        #expect(try await Int(computer("uploads"))! > data.count)

        // The computer sleeps and wakes. Connections kept for later are dead.
        for _ in 0..<3 {
            #expect(try await computer("drop") == "true")
            #expect(try await download(api) == expected)
        }
        _ = try await computer("stop")
        let offline = await #expect(throws: PlainError.self) { try await download(api) }
        #expect(offline?.message.contains("awake") == true)
        #expect(try await computer("start") == "true")
        #expect(try await download(api) == expected)
    }

    @Test func followsTheLiveStreamUntilThisPhoneIsRemoved() async throws {
        let api = try await CompanionAPI(pair())
        defer { api.stop() }
        var updates = LiveConnection(api: api).updates { 0 }.makeAsyncIterator()
        guard case .connected = await updates.next() else { return #expect(Bool(false), "never connected") }
        guard case .event(let event) = await updates.next() else { return #expect(Bool(false), "no event") }
        #expect(event.type == "connected")

        // It comes back by itself after the link drops.
        _ = try await computer("drop")
        var isBack = false
        while !isBack, let update = await updates.next() { if case .connected = update { isBack = true } }
        #expect(isBack)

        _ = try await computer("remove")
        var isUnpaired = false
        while !isUnpaired, let update = await updates.next() { if case .unpaired = update { isUnpaired = true } }
        #expect(isUnpaired)
        await #expect(throws: CompanionError.unpaired(expired: false)) { try await download(api) }
    }

    @Test func saysNothingToAComputerWithAnotherCertificate() async throws {
        var credentials = try await pair()
        let genuine = try await CompanionAPI(credentials)
        credentials.fingerprint = "cert_" + String(repeating: "A", count: 43)
        let impostor = try await CompanionAPI(credentials)
        defer { genuine.stop(); impostor.stop() }
        let error = await #expect(throws: PlainError.self) { try await download(impostor) }
        #expect(error?.message.contains("isn't the computer") == true)
        _ = try await download(genuine)
    }

    @Test func theProxyAnswersOnlyThisApp() async throws {
        let credentials = try await pair()
        let target = try #require(try LinkTarget.of(serverUrl: credentials.serverUrl, fingerprint: credentials.fingerprint))
        let proxy = try LinkProxy(target: target)
        defer { proxy.stop() }
        let stranger = try await proxy.start()
        stranger.applyCredential(username: "someone", password: "else")
        let configuration = URLSessionConfiguration.ephemeral
        configuration.proxyConfigurations = [stranger]
        let session = URLSession(
            configuration: configuration, delegate: PinnedSessionDelegate(target: target), delegateQueue: nil
        )
        defer { session.invalidateAndCancel() }
        await #expect(throws: (any Error).self) {
            try await session.data(from: URL(string: "https://\(LinkTarget.host)/api/v1/bootstrap")!)
        }
    }
}
