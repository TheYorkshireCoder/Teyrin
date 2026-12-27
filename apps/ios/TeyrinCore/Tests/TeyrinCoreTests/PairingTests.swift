import Foundation
import Testing
@testable import TeyrinCore

private let id = String(repeating: "a", count: 32)
private let pin = "cert_" + String(repeating: "A", count: 43)

struct PairingTests {
    private let now = Date(iso8601: "2026-12-24T10:00:00.000Z")!

    private func link(url: String = "https%3A%2F%2Fmac.tail1.ts.net", expires: String = "2026-12-24T10%3A02%3A00.000Z", version: String = "1") -> String {
        "teyrin-pair://v1?v=\(version)&url=\(url)&code=abcdefghijkl&host=Studio+Mac&fp=fp_12345678&exp=\(expires)"
    }

    @Test func readsTheCodeOnTheComputer() throws {
        let read = try PairingLink(" \(link())\n", now: now)
        #expect(read.serverUrl == "https://mac.tail1.ts.net")
        #expect(read.hostName == "Studio Mac")
        #expect(read.code == "abcdefghijkl")
    }

    @Test func readsALinkThatAMessageWrappedOrPutWordsAround() throws {
        let whole = link()
        let half = whole.index(whole.startIndex, offsetBy: 60)
        for pasted in [
            "Pair my phone: \(whole) Sent from my Mac", "\(whole).\n\nThanks", "\"\(whole)\"",
            "\(whole[..<half])\n\(whole[half...])",
        ] {
            #expect(try PairingLink(pasted, now: now).code == "abcdefghijkl")
        }
    }

    @Test func refusesAnythingElse() {
        for wrong in [
            "", "https://example.com", link(version: "2"), link(expires: "2026-12-24T09%3A59%3A59.000Z"),
            link(expires: "soon"), link(url: "http%3A%2F%2Fmac.example"), link(url: "https%3A%2F%2Fme%3Apw%40mac.example"),
            link().replacingOccurrences(of: "abcdefghijkl", with: "short"),
        ] {
            #expect(throws: PlainError.self) { try PairingLink(wrong, now: now) }
        }
    }

    @Test func anAddressOnTheLinkNeedsItsCertificate() throws {
        let target = try #require(try LinkTarget.of(serverUrl: "https://\(id).link.teyrin.app", fingerprint: pin))
        #expect(target.relayUrl.absoluteString == "wss://link.teyrin.app/v1/phone/\(id)")
        #expect(try LinkTarget.of(serverUrl: "https://mac.tail1.ts.net", fingerprint: "fp_12345678") == nil)
        for (url, fingerprint) in [
            ("https://\(id).link.teyrin.app", "fp_12345678"), ("https://\(id).link.teyrin.app", "cert_AAAA"),
            ("https://mac.tail1.ts.net", pin), ("http://\(id).link.teyrin.app", pin),
        ] {
            #expect(throws: PlainError.self) { try LinkTarget.of(serverUrl: url, fingerprint: fingerprint) }
        }
    }

    @Test func onlyTheNameInsideTheAppSkipsApplesCertificateCheck() throws {
        let file = URL(filePath: #filePath).appending(path: "../../../../Info.plist").standardized
        let info = try PropertyListSerialization.propertyList(from: Data(contentsOf: file), format: nil) as? [String: Any]
        let security = try #require(info?["NSAppTransportSecurity"] as? [String: Any])
        #expect(Array(security.keys) == ["NSExceptionDomains"])
        #expect((security["NSExceptionDomains"] as? [String: Any]).map { Array($0.keys) } == [LinkTarget.host])
    }

    @Test func aMissingFieldStopsNothing() throws {
        let sent = #"{"hostName":"Mac","conversations":[{"id":"c","title":"Chat","updatedAt":"2026-12-24T10:00:00Z","new":1}]}"#
        let bootstrap = try JSONDecoder().decode(Bootstrap.self, from: Data(sent.utf8))
        #expect(bootstrap.conversations.first?.pinned == false)
        #expect(bootstrap.pendingApprovals.isEmpty)
    }

    @Test func aFileKeepsASafeName() {
        func name(_ title: String, _ format: String) -> String {
            CompanionAPI.fileName(ArtifactRef(artifactId: "a", versionId: "v", title: title, format: format, sizeBytes: 1))
        }
        #expect(name("../../Library/x", "pdf") == "-..-Library-x.pdf")
        #expect(name("Quote.docx", "docx") == "Quote.docx")
        #expect(name("", "../sh") == "Document.sh")
    }
}
