import CryptoKit
import Foundation

/// Byte-for-byte compatible end-to-end encryption for Teyrin Cloud Sync
/// (matching `@teyrin/cloud-sync` TypeScript & Android Kotlin `CloudSyncCrypto`).
public struct SyncPlaintextRecord: Codable, Equatable, Sendable {
    public var deleted: Bool?
    public var id: String
    public var kind: String
    public var payload: [String: JSONValue]
    public var revision: Int
    public var updatedAt: String

    public init(
        deleted: Bool? = nil,
        id: String,
        kind: String,
        payload: [String: JSONValue],
        revision: Int,
        updatedAt: String
    ) {
        self.deleted = deleted
        self.id = id
        self.kind = kind
        self.payload = payload
        self.revision = revision
        self.updatedAt = updatedAt
    }
}

public struct EncryptedSyncEnvelope: Codable, Equatable, Sendable {
    public var ciphertextBase64: String
    public var id: String
    public var ivBase64: String
    public var kind: String
    public var namespaceId: String
    public var revision: Int
    public var schemaVersion: Int
    public var tagBase64: String
    public var updatedAt: String

    public init(
        ciphertextBase64: String,
        id: String,
        ivBase64: String,
        kind: String,
        namespaceId: String,
        revision: Int,
        schemaVersion: Int = 1,
        tagBase64: String,
        updatedAt: String
    ) {
        self.ciphertextBase64 = ciphertextBase64
        self.id = id
        self.ivBase64 = ivBase64
        self.kind = kind
        self.namespaceId = namespaceId
        self.revision = revision
        self.schemaVersion = schemaVersion
        self.tagBase64 = tagBase64
        self.updatedAt = updatedAt
    }
}

public struct DerivedSyncKeys: Sendable {
    public let encryptionKey: SymmetricKey
    public let keyVaultEncryptionKey: SymmetricKey
    public let namespaceId: String

    public var encryptionKeyHex: String {
        encryptionKey.withUnsafeBytes { Data($0).hex }
    }

    public var keyVaultEncryptionKeyHex: String {
        keyVaultEncryptionKey.withUnsafeBytes { Data($0).hex }
    }

    public init(encryptionKey: SymmetricKey, keyVaultEncryptionKey: SymmetricKey, namespaceId: String) {
        self.encryptionKey = encryptionKey
        self.keyVaultEncryptionKey = keyVaultEncryptionKey
        self.namespaceId = namespaceId
    }
}

public enum CloudSyncCrypto {
    private static let recoveryKeyPrefix = "TEYRIN-SYNC-"
    private static let salt = Data("teyrin-cloud-sync-v1-salt".utf8)
    private static let infoSync = Data("teyrin-cloud-sync-v1-aes256gcm".utf8)
    private static let infoKeyVault = Data("teyrin-key-vault-v1-aes256gcm".utf8)
    private static let infoNamespace = Data("teyrin-cloud-sync-v1-namespace".utf8)

    public static let allowedRecordKinds: Set<String> = [
        "automation_definition",
        "conversation_delta",
        "decision",
        "document_meta",
        "favourite_models",
        "memory",
        "project",
        "provider_key_vault",
        "repo_binding",
        "skill",
        "vault_manifest",
    ]

    public static let allowedVaultProviderIds: Set<String> = [
        "alibaba",
        "allmodels",
        "anthropic",
        "deepseek",
        "google",
        "minimax",
        "mistral",
        "nvidia",
        "openai",
        "openrouter",
    ]

    private static let allowedVaultPayloadKeys: Set<String> = [
        "apiKey",
        "deleted",
        "deletedAt",
        "providerId",
        "schemaVersion",
        "updatedAt",
    ]

    private static let forbiddenPayloadKeys: Set<String> = [
        "accessToken",
        "alwaysAllow",
        "always_allow",
        "apiKey",
        "clientSecret",
        "oauthToken",
        "privateKey",
        "refreshToken",
        "secret",
    ]

    private static let forbiddenSecretPatterns: [String] = [
        #"\bsk_(?:live|test)_[A-Za-z0-9]{12,}\b"#,
        #"\brk_(?:live|test)_[A-Za-z0-9]{12,}\b"#,
        #"\bwhsec_[A-Za-z0-9]{12,}\b"#,
        #"\bgh[pousr]_[A-Za-z0-9]{20,}\b"#,
        #"\bgithub_pat_[A-Za-z0-9_]{20,}\b"#,
        #"\bglpat-[A-Za-z0-9_-]{16,}\b"#,
        #"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"#,
        #"\bsk-ant-[A-Za-z0-9_-]{16,}\b"#,
        #"\bsk-(?:proj|svcacct)-[A-Za-z0-9_-]{16,}\b"#,
        #"\bsk-[A-Za-z0-9]{20,}\b"#,
        #"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"#,
        #"\bAIza[0-9A-Za-z_-]{30,}\b"#,
        #"\bGOCSPX-[A-Za-z0-9_-]{12,}\b"#,
        #"\bxox[baprs]-[0-9A-Za-z-]{10,}\b"#,
        #"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----"#,
        #"\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis)://[^/\s@:]+:[^/\s@]+@"#,
    ]

    public static func generateRecoveryKey() -> String {
        let bytes = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        let hex = bytes.hex.uppercased()
        let checksum = computeChecksum(hex)
        var groups: [String] = []
        var idx = hex.startIndex
        while idx < hex.endIndex {
            let next = hex.index(idx, offsetBy: 8, limitedBy: hex.endIndex) ?? hex.endIndex
            groups.append(String(hex[idx..<next]))
            idx = next
        }
        return "\(recoveryKeyPrefix)\(groups.joined(separator: "-"))-\(checksum)"
    }

    public static func normalizeRecoveryKey(_ raw: String) throws -> Data {
        let cleaned = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .uppercased()
            .replacingOccurrences(of: #"\s+"#, with: "", options: .regularExpression)
        guard cleaned.hasPrefix(recoveryKeyPrefix) else {
            throw PlainError("Sync Recovery Key must start with TEYRIN-SYNC-.")
        }
        let hex = cleaned
            .dropFirst(recoveryKeyPrefix.count)
            .replacingOccurrences(of: "-", with: "")
        guard hex.count == 68, hex.allSatisfy({ $0.isHexDigit }) else {
            throw PlainError("That recovery key is incomplete or has a typing mistake. Check every character and try again.")
        }
        let keyHex = String(hex.prefix(64))
        let provided = String(hex.suffix(4))
        let expected = computeChecksum(keyHex)
        guard provided == expected else {
            throw PlainError("That recovery key has a typing mistake. Double-check every character and try again.")
        }
        return try hexToData(keyHex)
    }

    public static func deriveSyncKeys(recoveryKey: String) throws -> DerivedSyncKeys {
        let masterData = try normalizeRecoveryKey(recoveryKey)
        let masterKey = SymmetricKey(data: masterData)
        let encryptionKey = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: masterKey,
            salt: salt,
            info: infoSync,
            outputByteCount: 32
        )
        let keyVaultEncryptionKey = HKDF<SHA256>.deriveKey(
            inputKeyMaterial: masterKey,
            salt: salt,
            info: infoKeyVault,
            outputByteCount: 32
        )
        let mac = HMAC<SHA256>.authenticationCode(for: infoNamespace, using: masterKey)
        let namespaceId = String(Data(mac).hex.prefix(40))
        return DerivedSyncKeys(
            encryptionKey: encryptionKey,
            keyVaultEncryptionKey: keyVaultEncryptionKey,
            namespaceId: namespaceId
        )
    }

    public static func assertSyncSafeRecord(_ record: SyncPlaintextRecord) throws {
        guard allowedRecordKinds.contains(record.kind) else {
            throw PlainError("Unsupported sync record kind: \(record.kind)")
        }
        guard !record.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, record.id.count <= 160 else {
            throw PlainError("Sync record id must be between 1 and 160 characters.")
        }
        guard record.revision >= 1 else {
            throw PlainError("Sync record revision must be a positive integer.")
        }
        if record.kind == "provider_key_vault" {
            try assertValidProviderKeyVaultRecord(record)
            return
        }
        let privacyMode = record.payload["privacyMode"]?.string
        let localOnly = record.payload["localOnly"]?.bool == true
        let googleIsolated = record.payload["googleWorkspaceIsolated"]?.bool == true
        let hasRestricted = (record.payload["messages"]?.array ?? []).contains { entry in
            entry["sensitivity"]?.string == "restricted"
        }
        guard !record.id.hasPrefix("incog_"),
              !record.id.hasPrefix("private_"),
              !record.id.hasPrefix("vault_"),
              privacyMode != "incognito",
              privacyMode != "vault",
              !localOnly,
              !googleIsolated,
              !hasRestricted
        else {
            throw PlainError("Sync refused: incognito, vault, Google Workspace isolated, and Local-only records never leave the device.")
        }
        try scanForForbiddenContent(.object(record.payload), depth: 0)
    }

    public static func containsForbiddenSecret(_ text: String) -> Bool {
        for pattern in forbiddenSecretPatterns {
            if text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil {
                return true
            }
        }
        return false
    }

    private static func assertValidProviderKeyVaultRecord(_ record: SyncPlaintextRecord) throws {
        guard record.id.hasPrefix("provider_key_") else {
            throw PlainError("Provider key vault refused: unsupported provider record id.")
        }
        let providerId = String(record.id.dropFirst("provider_key_".count))
        guard allowedVaultProviderIds.contains(providerId) else {
            throw PlainError("Provider key vault refused: unsupported provider \(providerId).")
        }
        for key in record.payload.keys where !allowedVaultPayloadKeys.contains(key) {
            throw PlainError("Provider key vault refused: unexpected field \(key).")
        }
        guard record.payload["schemaVersion"]?.int == 1 else {
            throw PlainError("Provider key vault requires schemaVersion 1.")
        }
        guard record.payload["providerId"]?.string == providerId else {
            throw PlainError("Provider key vault providerId must match the record id.")
        }
        guard let updatedAt = record.payload["updatedAt"]?.string, !updatedAt.isEmpty else {
            throw PlainError("Provider key vault requires updatedAt.")
        }
        let isDeleted = record.deleted == true || record.payload["deleted"]?.bool == true
        if isDeleted {
            if let key = record.payload["apiKey"]?.string, !key.isEmpty {
                throw PlainError("Deleted provider key vault records must not include an apiKey.")
            }
            return
        }
        guard let apiKey = record.payload["apiKey"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines),
              apiKey.count >= 16, apiKey.count <= 2048
        else {
            throw PlainError("Provider key vault apiKey must be between 16 and 2048 characters.")
        }
        guard apiKey.range(of: #"[\u0000-\u001F\u007F]"#, options: .regularExpression) == nil else {
            throw PlainError("Provider key vault apiKey must not contain control characters.")
        }
        guard apiKey.range(of: #"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----"#, options: .regularExpression) == nil,
              apiKey.range(of: #"\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis)://[^/\s@:]+:[^/\s@]+@"#, options: [.regularExpression, .caseInsensitive]) == nil
        else {
            throw PlainError("Provider key vault only stores model provider API keys, never private keys or database URIs.")
        }
    }

    private static func scanForForbiddenContent(_ value: JSONValue, depth: Int) throws {
        guard depth <= 16 else { throw PlainError("Sync payload exceeds maximum nesting depth.") }
        switch value {
        case .string(let text):
            for pattern in forbiddenSecretPatterns {
                if text.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil {
                    throw PlainError("Sync refused: payload appears to contain an API key, token, or private key.")
                }
            }
        case .array(let list):
            for item in list { try scanForForbiddenContent(item, depth: depth + 1) }
        case .object(let dict):
            for (k, v) in dict {
                if forbiddenPayloadKeys.contains(k) {
                    throw PlainError("Sync refused: field \(k) must remain strictly local on each device.")
                }
                try scanForForbiddenContent(v, depth: depth + 1)
            }
        default:
            break
        }
    }

    public static func encryptSyncRecord(
        keys: DerivedSyncKeys,
        record: SyncPlaintextRecord
    ) throws -> EncryptedSyncEnvelope {
        try assertSyncSafeRecord(record)
        let plaintext = try JSONEncoder().encode(record)
        let nonce = AES.GCM.Nonce()
        let key = record.kind == "provider_key_vault" ? keys.keyVaultEncryptionKey : keys.encryptionKey
        let aad = buildAad(namespaceId: keys.namespaceId, kind: record.kind, id: record.id, revision: record.revision)
        let sealed = try AES.GCM.seal(plaintext, using: key, nonce: nonce, authenticating: aad)
        return EncryptedSyncEnvelope(
            ciphertextBase64: sealed.ciphertext.base64EncodedString(),
            id: record.id,
            ivBase64: Data(nonce).base64EncodedString(),
            kind: record.kind,
            namespaceId: keys.namespaceId,
            revision: record.revision,
            schemaVersion: 1,
            tagBase64: sealed.tag.base64EncodedString(),
            updatedAt: record.updatedAt
        )
    }

    public static func decryptSyncRecord(
        keys: DerivedSyncKeys,
        envelope: EncryptedSyncEnvelope
    ) throws -> SyncPlaintextRecord {
        guard envelope.schemaVersion == 1 else {
            throw PlainError("Unsupported encrypted sync envelope version.")
        }
        guard envelope.namespaceId == keys.namespaceId else {
            throw PlainError("Encrypted sync record belongs to a different vault.")
        }
        guard let ivData = Data(base64Encoded: envelope.ivBase64),
              let tagData = Data(base64Encoded: envelope.tagBase64),
              let cipherData = Data(base64Encoded: envelope.ciphertextBase64)
        else {
            throw PlainError("Encrypted sync envelope is malformed.")
        }
        let nonce = try AES.GCM.Nonce(data: ivData)
        let sealedBox = try AES.GCM.SealedBox(nonce: nonce, ciphertext: cipherData, tag: tagData)
        let key = envelope.kind == "provider_key_vault" ? keys.keyVaultEncryptionKey : keys.encryptionKey
        let aad = buildAad(namespaceId: envelope.namespaceId, kind: envelope.kind, id: envelope.id, revision: envelope.revision)
        let plaintext = try AES.GCM.open(sealedBox, using: key, authenticating: aad)
        let record = try JSONDecoder().decode(SyncPlaintextRecord.self, from: plaintext)
        guard record.kind == envelope.kind, record.id == envelope.id, record.revision == envelope.revision else {
            throw PlainError("Encrypted sync record metadata does not match envelope header.")
        }
        return record
    }

    public static func sha256Hex(_ value: String) -> String {
        Data(SHA256.hash(data: Data(value.utf8))).hex
    }

    private static func buildAad(namespaceId: String, kind: String, id: String, revision: Int) -> Data {
        Data("v1|\(namespaceId)|\(kind)|\(id)|\(revision)".utf8)
    }

    private static func computeChecksum(_ keyHexUpper: String) -> String {
        let hash = Data(SHA256.hash(data: Data("teyrin-sync-key-checksum-v2:\(keyHexUpper)".utf8))).hex.uppercased()
        return String(hash.prefix(4))
    }

    private static func hexToData(_ hex: String) throws -> Data {
        var data = Data(capacity: hex.count / 2)
        var idx = hex.startIndex
        while idx < hex.endIndex {
            let next = hex.index(idx, offsetBy: 2)
            guard let byte = UInt8(hex[idx..<next], radix: 16) else {
                throw PlainError("Invalid recovery key hex.")
            }
            data.append(byte)
            idx = next
        }
        return data
    }
}
