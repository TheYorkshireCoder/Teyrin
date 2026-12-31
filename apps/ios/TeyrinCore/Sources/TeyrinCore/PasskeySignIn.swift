import CryptoKit
import Foundation

/// This phone's half of the passkey encryption, the same as
/// `packages/cloud-sync/src/passkey.ts` and checked against the same example.
enum PasskeyCrypto {
    private static let noSalt = Data(count: 32)
    private static let pointBytes = 65

    struct Request {
        let key: P256.KeyAgreement.PrivateKey
        let verifier: String

        init() {
            key = P256.KeyAgreement.PrivateKey()
            verifier = PasskeyCrypto.encode(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) })
        }

        var publicKey: String { PasskeyCrypto.encode(key.publicKey.x963Representation) }
        var verifierHash: String { CloudSyncCrypto.sha256Hex(verifier) }
    }

    /// The passkey's secret, as the sign-in page sealed it for this app.
    static func openSecret(_ sealed: String, signInId: String, key: P256.KeyAgreement.PrivateKey) throws -> Data {
        let whole = try decode(sealed)
        guard whole.count > pointBytes else { throw PlainError("The sealed secret is not valid.") }
        let page = try P256.KeyAgreement.PublicKey(x963Representation: whole.prefix(pointBytes))
        let shared = try key.sharedSecretFromKeyAgreement(with: page).hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: noSalt,
            sharedInfo: Data("teyrin-passkey-handoff-v1\n\(signInId)".utf8),
            outputByteCount: 32
        )
        let secret = try AES.GCM.open(AES.GCM.SealedBox(combined: whole.dropFirst(pointBytes)), using: shared)
        guard secret.count == 32 else { throw PlainError("The passkey's secret is not valid.") }
        return secret
    }

    static func lockRecoveryKey(
        _ recoveryKey: String, secret: Data, credentialId: String, nonce: AES.GCM.Nonce = AES.GCM.Nonce()
    ) throws -> String {
        let box = try AES.GCM.seal(
            Data(recoveryKey.utf8), using: chatsKey(secret), nonce: nonce, authenticating: Data(credentialId.utf8)
        )
        guard let whole = box.combined else { throw PlainError("The key could not be locked.") }
        return encode(whole)
    }

    static func unlockRecoveryKey(_ locked: String, secret: Data, credentialId: String) throws -> String {
        let box = try AES.GCM.SealedBox(combined: decode(locked))
        let opened = try AES.GCM.open(box, using: chatsKey(secret), authenticating: Data(credentialId.utf8))
        let recoveryKey = String(decoding: opened, as: UTF8.self)
        _ = try CloudSyncCrypto.normalizeRecoveryKey(recoveryKey)
        return recoveryKey
    }

    /// Shows the server that this phone holds the key, without helping to open anything.
    static func ownerProof(_ recoveryKey: String) throws -> String {
        let key = derive(try CloudSyncCrypto.normalizeRecoveryKey(recoveryKey), "teyrin-passkey-owner-v1")
        return encode(key.withUnsafeBytes { Data($0) })
    }

    private static func chatsKey(_ secret: Data) -> SymmetricKey {
        derive(secret, "teyrin-passkey-chats-v1")
    }

    private static func derive(_ secret: Data, _ purpose: String) -> SymmetricKey {
        HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: secret), salt: noSalt, info: Data(purpose.utf8), outputByteCount: 32
        )
    }

    static func encode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func decode(_ text: String) throws -> Data {
        let plain = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let padded = plain + String(repeating: "=", count: (4 - plain.count % 4) % 4)
        guard let data = Data(base64Encoded: padded) else { throw PlainError("The sealed key is not valid.") }
        return data
    }
}

public struct PasskeySummary: Decodable, Equatable, Identifiable, Sendable {
    public let credentialId: String
    public let addedAt: Double
    public let lastUsedAt: Double?
    public let madeOn: String

    public var id: String { credentialId }
    public var added: Date { Date(timeIntervalSince1970: addedAt / 1_000) }
    public var lastUsed: Date? { lastUsedAt.map { Date(timeIntervalSince1970: $0 / 1_000) } }

    public var device: String {
        switch madeOn {
        case "android": "an Android phone"
        case "ios": "an iPhone"
        case "mac": "a Mac"
        case "windows": "a Windows computer"
        default: "a Linux computer"
        }
    }
}

/// One call to the plan service about passkeys: the action, then what to send.
public protocol PasskeyAPI: Sendable {
    func ask(billingUrl: String, action: String, body: [String: String]) async throws -> Data
}

public struct URLSessionPasskeyAPI: PasskeyAPI {
    public init() {}

    public func ask(billingUrl: String, action: String, body: [String: String]) async throws -> Data {
        let base = billingUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(base)/v1/passkeys/\(action)") else {
            throw PlainError("Teyrin could not sign in just now. Try again.")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let status = (response as? HTTPURLResponse)?.statusCode, (200 ..< 300).contains(status) else {
            let said = try? JSONDecoder().decode(Refusal.self, from: data)
            // A service from before passkeys knows none of these addresses.
            if said?.error.code == "not_found" {
                throw PlainError("Signing in with a passkey isn't ready yet. Try again later, or use a code from your other device.")
            }
            throw PlainError(said?.error.message ?? "Teyrin could not sign in just now. Try again.")
        }
        return data
    }

    private struct Refusal: Decodable {
        struct Reason: Decodable { let code: String?; let message: String }
        let error: Reason
    }
}

/// Signs this phone in to a plan with a passkey, or adds one, on Teyrin's own
/// page. `open` shows the page and gives back the link it finishes with.
struct PasskeySignIn {
    typealias Open = @MainActor (URL) async throws -> URL

    struct Owner {
        let licence: String
        let recoveryKey: String
    }

    let api: any PasskeyAPI
    let billingUrl: String

    @MainActor func signIn(open: Open) async throws -> PlanCode {
        let (answer, secret) = try await visit(owner: nil, open: open)
        guard let activationCode = answer.activationCode else { throw Self.notUsable }
        guard let secret, let sealedKey = answer.sealedKey else {
            return PlanCode(activationCode: activationCode, recoveryKey: nil)
        }
        // The same passkey can give another secret in some password apps.
        let recoveryKey = try? PasskeyCrypto.unlockRecoveryKey(
            sealedKey, secret: secret, credentialId: answer.credentialId
        )
        return PlanCode(activationCode: activationCode, recoveryKey: recoveryKey)
    }

    @MainActor func add(for owner: Owner, open: Open) async throws {
        let (answer, secret) = try await visit(owner: owner, open: open)
        guard let secret else { throw PlainError("This passkey can't unlock your chats.") }
        _ = try await api.ask(billingUrl: billingUrl, action: "save", body: body(for: owner, [
            "credentialId": answer.credentialId,
            "madeOn": "ios",
            "sealedKey": PasskeyCrypto.lockRecoveryKey(
                owner.recoveryKey, secret: secret, credentialId: answer.credentialId
            ),
        ]))
    }

    func list(for owner: Owner) async throws -> [PasskeySummary] {
        struct Answer: Decodable { let passkeys: [PasskeySummary] }
        let data = try await api.ask(billingUrl: billingUrl, action: "list", body: body(for: owner))
        return try JSONDecoder().decode(Answer.self, from: data).passkeys
    }

    /// One passkey, or all of this person's when none is named.
    func remove(_ id: String?, for owner: Owner) async throws {
        let which = id.map { ["credentialId": $0] } ?? [:]
        _ = try await api.ask(billingUrl: billingUrl, action: "remove", body: body(for: owner, which))
    }

    private struct Collected: Decodable {
        let activationCode: String?
        let credentialId: String
        let sealedKey: String?
        let sealedSecret: String?
    }

    @MainActor private func visit(owner: Owner?, open: Open) async throws -> (Collected, Data?) {
        struct Started: Decodable { let id: String }
        let request = PasskeyCrypto.Request()
        var asking = ["verifierHash": request.verifierHash]
        if let owner { asking = try body(for: owner, asking) }
        let started = try await api.ask(billingUrl: billingUrl, action: "start", body: asking)
        let id = try JSONDecoder().decode(Started.self, from: started).id
        // After the #, so it is never sent to the website.
        guard id.wholeMatch(of: /[\w-]{43}/) != nil,
              let page = URL(string: "https://teyrin.app/sign-in/#id=\(id)&key=\(request.publicKey)&to=app")
        else { throw Self.notUsable }

        let back = URLComponents(url: try await open(page), resolvingAgainstBaseURL: false)
        let given = { (name: String) in back?.queryItems?.first { $0.name == name }?.value }
        guard back?.scheme == "teyrin", back?.host == "passkey", given("state") == id, let code = given("code")
        else { throw Self.notUsable }

        let data = try await api.ask(
            billingUrl: billingUrl, action: "collect", body: ["code": code, "id": id, "verifier": request.verifier]
        )
        let answer = try JSONDecoder().decode(Collected.self, from: data)
        let secret = try answer.sealedSecret.map {
            try PasskeyCrypto.openSecret($0, signInId: id, key: request.key)
        }
        return (answer, secret)
    }

    private func body(for owner: Owner, _ more: [String: String] = [:]) throws -> [String: String] {
        var body = more
        body["licence"] = owner.licence
        body["ownerProof"] = try PasskeyCrypto.ownerProof(owner.recoveryKey)
        return body
    }

    private static let notUsable = PlainError("The sign-in gave an answer Teyrin can't use. Try again.")
}

extension AppStore {
    /// Brings the plan and the chats to this phone.
    public func signInWithPasskey(open: @MainActor (URL) async throws -> URL) async {
        await passkeyWork {
            let plan = try await self.passkeySignIn.signIn(open: open)
            await self.activateCloudPlan(plan.text, fromPasskey: true)
        }
    }

    /// A passkey opens the synced chats, so it needs a plan with sync on.
    public func addPasskey(open: @MainActor (URL) async throws -> URL) async {
        await passkeyWork {
            guard let owner = self.passkeyOwner else { return }
            try await self.passkeySignIn.add(for: owner, open: open)
            self.passkeys = try await self.passkeySignIn.list(for: owner)
            self.notice = "Passkey added. On your other devices, choose Sign in with a passkey."
        }
    }

    public func removePasskey(_ id: String) async {
        await passkeyWork {
            guard let owner = self.passkeyOwner else { return }
            try await self.passkeySignIn.remove(id, for: owner)
            self.passkeys = try await self.passkeySignIn.list(for: owner)
        }
    }

    public func refreshPasskeys() async {
        guard let owner = passkeyOwner else {
            passkeys = []
            return
        }
        if let latest = try? await passkeySignIn.list(for: owner) { passkeys = latest }
    }

    /// They hold a locked copy of the key to synced data that was just deleted.
    func removeAllPasskeys(of account: CloudAccountVault) async {
        guard let licence = account.licenceToken, let recoveryKey = account.recoveryKey, !recoveryKey.isEmpty,
              (try? await passkeySignIn.remove(nil, for: .init(licence: licence, recoveryKey: recoveryKey))) != nil
        else { return }
        passkeys = []
    }

    private var passkeySignIn: PasskeySignIn {
        PasskeySignIn(api: passkeyApi, billingUrl: vault.loadCloudAccount().billingUrl)
    }

    private var passkeyOwner: PasskeySignIn.Owner? {
        let account = vault.loadCloudAccount()
        guard account.syncEnabled,
              let licence = account.licenceToken, !licence.isEmpty,
              let recoveryKey = account.recoveryKey, !recoveryKey.isEmpty
        else { return nil }
        return .init(licence: licence, recoveryKey: recoveryKey)
    }

    private func passkeyWork(_ work: @MainActor () async throws -> Void) async {
        guard !passkeyBusy else { return }
        passkeyBusy = true
        defer { passkeyBusy = false }
        do { try await work() } catch is CancellationError {} catch { notice = error.localizedDescription }
    }
}
