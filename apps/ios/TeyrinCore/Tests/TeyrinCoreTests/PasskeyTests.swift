import CryptoKit
import Foundation
import Testing
@testable import TeyrinCore

/// Notes what was asked, and never reaches the real service.
final class PasskeyRequests: PasskeyAPI, @unchecked Sendable {
    @Locked var asked: [(action: String, body: [String: String])] = []

    func ask(billingUrl: String, action: String, body: [String: String]) async throws -> Data {
        asked.append((action, body))
        return Data("{}".utf8)
    }
}

@MainActor struct PasskeyTests {
    private struct Example: Decodable {
        let appPrivateKey, credentialId, lockedKey, nonce, ownerProof, recoveryKey, sealedSecret, secret, signInId: String
    }

    private let example: Example
    private let secret: Data

    init() throws {
        let file = URL(filePath: #filePath).appending(path: "../../../../../../packages/contracts/fixtures/passkey-sign-in.json").standardized
        example = try JSONDecoder().decode(Example.self, from: Data(contentsOf: file))
        secret = try PasskeyCrypto.decode(example.secret)
    }

    /// Plays the server and the web page.
    private final class Service: PasskeyAPI, @unchecked Sendable {
        static let id = String(repeating: "a", count: 43)
        static let code = String(repeating: "b", count: 43)
        @Locked var asked: [(action: String, body: [String: String])] = []
        @Locked var answer: [String: String] = [:]
        @Locked var secret: Data?
        @Locked var page: URL?

        func ask(billingUrl: String, action: String, body: [String: String]) async throws -> Data {
            asked.append((action, body))
            switch action {
            case "start": return try JSONEncoder().encode(["id": Self.id])
            case "collect":
                var said = answer
                if let secret { said["sealedSecret"] = try seal(secret) }
                return try JSONEncoder().encode(said)
            case "list": return Data(#"{"passkeys":[{"credentialId":"the-passkey","addedAt":1798761600000,"madeOn":"ios"}]}"#.utf8)
            default: return Data("{}".utf8)
            }
        }

        @MainActor func open(_ page: URL) async throws -> URL {
            self.page = page
            return URL(string: "teyrin://passkey?code=\(Self.code)&state=\(Self.id)")!
        }

        private func seal(_ secret: Data) throws -> String {
            var given = URLComponents()
            given.percentEncodedQuery = page?.fragment
            let appKey = try PasskeyCrypto.decode(given.queryItems?.first { $0.name == "key" }?.value ?? "")
            let mine = P256.KeyAgreement.PrivateKey()
            let key = try mine.sharedSecretFromKeyAgreement(with: .init(x963Representation: appKey)).hkdfDerivedSymmetricKey(
                using: SHA256.self, salt: Data(count: 32),
                sharedInfo: Data("teyrin-passkey-handoff-v1\n\(Self.id)".utf8), outputByteCount: 32
            )
            return try PasskeyCrypto.encode(mine.publicKey.x963Representation + AES.GCM.seal(secret, using: key).combined!)
        }
    }

    private func signIn(_ service: Service) -> PasskeySignIn {
        PasskeySignIn(api: service, billingUrl: "https://billing.example")
    }

    @Test func matchesTheExampleEveryAppIsCheckedAgainst() throws {
        let key = try P256.KeyAgreement.PrivateKey(rawRepresentation: PasskeyCrypto.decode(example.appPrivateKey))
        #expect(try PasskeyCrypto.openSecret(example.sealedSecret, signInId: example.signInId, key: key) == secret)
        let nonce = try AES.GCM.Nonce(data: PasskeyCrypto.decode(example.nonce))
        let locked = try PasskeyCrypto.lockRecoveryKey(
            example.recoveryKey, secret: secret, credentialId: example.credentialId, nonce: nonce
        )
        #expect(locked == example.lockedKey)
        let opened = try PasskeyCrypto.unlockRecoveryKey(locked, secret: secret, credentialId: example.credentialId)
        #expect(opened == example.recoveryKey)
        #expect(try PasskeyCrypto.ownerProof(example.recoveryKey) == example.ownerProof)
        #expect(throws: (any Error).self) {
            try PasskeyCrypto.unlockRecoveryKey(locked, secret: secret, credentialId: "another")
        }
        #expect(throws: (any Error).self) {
            try PasskeyCrypto.openSecret(example.sealedSecret, signInId: "another", key: key)
        }
    }

    @Test func addingTellsTheServerOnlyTheLockedKey() async throws {
        let service = Service()
        service.secret = secret
        service.answer = ["credentialId": "the-passkey"]
        let owner = PasskeySignIn.Owner(licence: "the-licence", recoveryKey: example.recoveryKey)
        try await signIn(service).add(for: owner, open: service.open)
        let asked = service.asked
        #expect(asked.map(\.action) == ["start", "collect", "save"])
        let verifier = try #require(asked[1].body["verifier"])
        #expect(asked[0].body["verifierHash"] == CloudSyncCrypto.sha256Hex(verifier))
        let sealedKey = try #require(asked[2].body["sealedKey"])
        let opened = try PasskeyCrypto.unlockRecoveryKey(sealedKey, secret: secret, credentialId: "the-passkey")
        #expect(opened == example.recoveryKey)
        let page = service.page?.absoluteString ?? ""
        #expect(page.hasPrefix("https://teyrin.app/sign-in/#id="))
        #expect(!page.contains(verifier))
        let told = "\(asked)" + page
        #expect(!told.contains(example.recoveryKey))
        #expect(!told.contains(example.secret))
    }

    @Test func signingInBringsThePlanAndTheKeyToTheChats() async throws {
        let service = Service()
        service.answer = [
            "activationCode": "PLAN-1234", "credentialId": example.credentialId, "sealedKey": example.lockedKey,
        ]
        service.secret = secret
        let plan = try await signIn(service).signIn(open: service.open)
        #expect(plan == PlanCode(activationCode: "PLAN-1234", recoveryKey: example.recoveryKey))
        // No secret, or another one: the plan still arrives, without the chats.
        for other in [nil, Data(count: 32)] {
            service.secret = other
            let alone = try await signIn(service).signIn(open: service.open)
            #expect(alone == PlanCode(activationCode: "PLAN-1234", recoveryKey: nil))
        }
    }

    @Test func aPasskeyThatCannotUnlockChatsIsNotSaved() async throws {
        let service = Service()
        service.answer = ["credentialId": "the-passkey"]
        let owner = PasskeySignIn.Owner(licence: "the-licence", recoveryKey: example.recoveryKey)
        await #expect(throws: (any Error).self) { try await signIn(service).add(for: owner, open: service.open) }
        #expect(!service.asked.map(\.action).contains("save"))
    }

    @Test func removingNamesOnePasskeyOrNoneForAll() async throws {
        let service = Service()
        let owner = PasskeySignIn.Owner(licence: "the-licence", recoveryKey: example.recoveryKey)
        try await signIn(service).remove("the-passkey", for: owner)
        try await signIn(service).remove(nil, for: owner)
        #expect(service.asked.map { $0.body["credentialId"] } == ["the-passkey", nil])
        #expect(service.asked.map { $0.body["ownerProof"] } == [example.ownerProof, example.ownerProof])
    }

    @Test func onlyThePagesOwnAnswerIsUsed() async throws {
        let wrong = [
            "https://teyrin.app/passkey?code=\(Service.code)&state=\(Service.id)",
            "teyrin://chats?code=\(Service.code)&state=\(Service.id)",
            "teyrin://passkey?code=\(Service.code)&state=another",
            "teyrin://passkey?state=\(Service.id)",
        ]
        for link in wrong {
            let service = Service()
            await #expect(throws: (any Error).self) {
                try await signIn(service).signIn { _ in URL(string: link)! }
            }
            #expect(service.asked.map(\.action) == ["start"])
        }
    }
}
