import Foundation
import Security

public struct StoredProviderKey: Codable, Equatable, Sendable {
    public var apiKey: String
    public var updatedAt: String
    public var source: String
    public var lastSyncedDigest: String?

    public init(apiKey: String, updatedAt: String, source: String = "local", lastSyncedDigest: String? = nil) {
        self.apiKey = apiKey
        self.updatedAt = updatedAt
        self.source = source
        self.lastSyncedDigest = lastSyncedDigest
    }
}

public struct CloudAccountVault: Codable, Equatable, Sendable {
    public var deviceId: String
    public var billingUrl: String
    public var syncServiceUrl: String
    public var licenceToken: String?
    public var planId: String?
    public var planName: String?
    public var paidThroughMs: Int64?
    public var freePassToken: String?
    public var freePassEnabled: Bool
    public var recoveryKey: String?
    public var syncEnabled: Bool
    public var syncCursor: Int64
    public var lastSyncedAt: String?
    public var syncProviderKeys: Bool
    public var providerApiKeys: [String: StoredProviderKey]
    public var knownSyncedProviderDigests: [String: String]
    public var suppressedSyncedProviderDigests: [String: String]
    public var knownRecordRevisions: [String: Int]
    public var pushedDigests: [String: String]
    public var preferCloudChat: Bool

    public init(
        deviceId: String = UUID().uuidString.lowercased(),
        billingUrl: String = URLSessionDirectAiClient.defaultBillingUrl,
        syncServiceUrl: String = URLSessionDirectAiClient.defaultSyncUrl,
        licenceToken: String? = nil,
        planId: String? = nil,
        planName: String? = nil,
        paidThroughMs: Int64? = nil,
        freePassToken: String? = nil,
        freePassEnabled: Bool = false,
        recoveryKey: String? = nil,
        syncEnabled: Bool = false,
        syncCursor: Int64 = 0,
        lastSyncedAt: String? = nil,
        syncProviderKeys: Bool = false,
        providerApiKeys: [String: StoredProviderKey] = [:],
        knownSyncedProviderDigests: [String: String] = [:],
        suppressedSyncedProviderDigests: [String: String] = [:],
        knownRecordRevisions: [String: Int] = [:],
        pushedDigests: [String: String] = [:],
        preferCloudChat: Bool = false
    ) {
        self.deviceId = deviceId
        self.billingUrl = billingUrl
        self.syncServiceUrl = syncServiceUrl
        self.licenceToken = licenceToken
        self.planId = planId
        self.planName = planName
        self.paidThroughMs = paidThroughMs
        self.freePassToken = freePassToken
        self.freePassEnabled = freePassEnabled
        self.recoveryKey = recoveryKey
        self.syncEnabled = syncEnabled
        self.syncCursor = syncCursor
        self.lastSyncedAt = lastSyncedAt
        self.syncProviderKeys = syncProviderKeys
        self.providerApiKeys = providerApiKeys
        self.knownSyncedProviderDigests = knownSyncedProviderDigests
        self.suppressedSyncedProviderDigests = suppressedSyncedProviderDigests
        self.knownRecordRevisions = knownRecordRevisions
        self.pushedDigests = pushedDigests
        self.preferCloudChat = preferCloudChat
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        deviceId = try c.decodeIfPresent(String.self, forKey: .deviceId) ?? UUID().uuidString.lowercased()
        billingUrl = try c.decodeIfPresent(String.self, forKey: .billingUrl) ?? URLSessionDirectAiClient.defaultBillingUrl
        syncServiceUrl = try c.decodeIfPresent(String.self, forKey: .syncServiceUrl) ?? URLSessionDirectAiClient.defaultSyncUrl
        licenceToken = try c.decodeIfPresent(String.self, forKey: .licenceToken)
        planId = try c.decodeIfPresent(String.self, forKey: .planId)
        planName = try c.decodeIfPresent(String.self, forKey: .planName)
        paidThroughMs = try c.decodeIfPresent(Int64.self, forKey: .paidThroughMs)
        freePassToken = try c.decodeIfPresent(String.self, forKey: .freePassToken)
        freePassEnabled = try c.decodeIfPresent(Bool.self, forKey: .freePassEnabled) ?? false
        recoveryKey = try c.decodeIfPresent(String.self, forKey: .recoveryKey)
        syncEnabled = try c.decodeIfPresent(Bool.self, forKey: .syncEnabled) ?? false
        syncCursor = try c.decodeIfPresent(Int64.self, forKey: .syncCursor) ?? 0
        lastSyncedAt = try c.decodeIfPresent(String.self, forKey: .lastSyncedAt)
        syncProviderKeys = try c.decodeIfPresent(Bool.self, forKey: .syncProviderKeys) ?? false
        providerApiKeys = try c.decodeIfPresent([String: StoredProviderKey].self, forKey: .providerApiKeys) ?? [:]
        knownSyncedProviderDigests = try c.decodeIfPresent([String: String].self, forKey: .knownSyncedProviderDigests) ?? [:]
        suppressedSyncedProviderDigests = try c.decodeIfPresent([String: String].self, forKey: .suppressedSyncedProviderDigests) ?? [:]
        knownRecordRevisions = try c.decodeIfPresent([String: Int].self, forKey: .knownRecordRevisions) ?? [:]
        pushedDigests = try c.decodeIfPresent([String: String].self, forKey: .pushedDigests) ?? [:]
        preferCloudChat = try c.decodeIfPresent(Bool.self, forKey: .preferCloudChat) ?? false
    }

    public var hasAnyDirectAi: Bool {
        !(licenceToken ?? "").isEmpty ||
            (freePassEnabled && !(freePassToken ?? "").isEmpty) ||
            !providerApiKeys.isEmpty
    }
}

public protocol CredentialStore: Sendable {
    func load() -> Credentials?
    func save(_ credentials: Credentials) throws
    func clear()
    func loadAll() -> [Credentials]
    func saveComputer(_ credentials: Credentials) throws
    func selectComputer(deviceId: String) throws -> Credentials?
    func removeComputer(deviceId: String) throws -> Credentials?
    func loadCloudAccount() -> CloudAccountVault
    func saveCloudAccount(_ account: CloudAccountVault) throws
    func clearCloudAccount()
}

public extension CredentialStore {
    func loadAll() -> [Credentials] { load().map { [$0] } ?? [] }
    func saveComputer(_ credentials: Credentials) throws { try save(credentials) }
    func selectComputer(deviceId: String) throws -> Credentials? {
        loadAll().first { $0.deviceId == deviceId }
    }
    func removeComputer(deviceId: String) throws -> Credentials? {
        if load()?.deviceId == deviceId { clear() }
        return load()
    }
    func loadCloudAccount() -> CloudAccountVault { CloudAccountVault() }
    func saveCloudAccount(_ account: CloudAccountVault) throws {}
    func clearCloudAccount() {}
}

private struct MultiComputerVault: Codable {
    let activeDeviceId: String?
    let computers: [Credentials]
}

/// Kept in the Keychain, readable only while this phone is unlocked, and never
/// copied to another device or a backup. Supports multiple paired computers
/// (Phase S1) with seamless migration from single-computer storage.
public struct KeychainStore: CredentialStore {
    private var legacyQuery: [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: "app.teyrin.companion",
            kSecAttrAccount: "computer",
        ]
    }

    private var vaultQuery: [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: "app.teyrin.companion",
            kSecAttrAccount: "computers_v1",
        ]
    }

    private var cloudAccountQuery: [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: "app.teyrin.companion",
            kSecAttrAccount: "cloud_account_v1",
        ]
    }

    public init() {}

    private func loadVault() -> MultiComputerVault {
        var result: CFTypeRef?
        let wanted = vaultQuery.merging([kSecReturnData: true, kSecMatchLimit: kSecMatchLimitOne]) { $1 }
        if SecItemCopyMatching(wanted as CFDictionary, &result) == errSecSuccess,
           let data = result as? Data,
           let decoded = try? JSONDecoder().decode(MultiComputerVault.self, from: data)
        {
            return decoded
        }
        var legacyResult: CFTypeRef?
        let legacyWanted = legacyQuery.merging([kSecReturnData: true, kSecMatchLimit: kSecMatchLimitOne]) { $1 }
        if SecItemCopyMatching(legacyWanted as CFDictionary, &legacyResult) == errSecSuccess,
           let data = legacyResult as? Data,
           let legacy = try? JSONDecoder().decode(Credentials.self, from: data)
        {
            return MultiComputerVault(activeDeviceId: legacy.deviceId, computers: [legacy])
        }
        return MultiComputerVault(activeDeviceId: nil, computers: [])
    }

    private func saveVault(_ vault: MultiComputerVault) throws {
        clear()
        guard let active = vault.computers.first(where: { $0.deviceId == vault.activeDeviceId }) ?? vault.computers.first else {
            return
        }
        let normalized = MultiComputerVault(activeDeviceId: active.deviceId, computers: vault.computers)
        let vaultItem = vaultQuery.merging([
            kSecValueData: try JSONEncoder().encode(normalized),
            kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]) { $1 }
        guard SecItemAdd(vaultItem as CFDictionary, nil) == errSecSuccess else {
            throw PlainError("Your iPhone couldn't save the pairing. Try again.")
        }
        let legacyItem = legacyQuery.merging([
            kSecValueData: try JSONEncoder().encode(active),
            kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]) { $1 }
        _ = SecItemAdd(legacyItem as CFDictionary, nil)
    }

    public func load() -> Credentials? {
        let vault = loadVault()
        return vault.computers.first(where: { $0.deviceId == vault.activeDeviceId }) ?? vault.computers.first
    }

    public func loadAll() -> [Credentials] {
        loadVault().computers
    }

    public func save(_ credentials: Credentials) throws {
        try saveComputer(credentials)
    }

    public func saveComputer(_ credentials: Credentials) throws {
        let vault = loadVault()
        let remaining = vault.computers.filter { $0.deviceId != credentials.deviceId }
        try saveVault(MultiComputerVault(activeDeviceId: credentials.deviceId, computers: remaining + [credentials]))
    }

    public func selectComputer(deviceId: String) throws -> Credentials? {
        let vault = loadVault()
        guard let target = vault.computers.first(where: { $0.deviceId == deviceId }) else { return nil }
        try saveVault(MultiComputerVault(activeDeviceId: target.deviceId, computers: vault.computers))
        return target
    }

    public func removeComputer(deviceId: String) throws -> Credentials? {
        let vault = loadVault()
        let remaining = vault.computers.filter { $0.deviceId != deviceId }
        let nextActive = remaining.first(where: { $0.deviceId == vault.activeDeviceId })?.deviceId ?? remaining.first?.deviceId
        try saveVault(MultiComputerVault(activeDeviceId: nextActive, computers: remaining))
        return remaining.first(where: { $0.deviceId == nextActive })
    }

    public func clear() {
        SecItemDelete(vaultQuery as CFDictionary)
        SecItemDelete(legacyQuery as CFDictionary)
    }

    public func loadCloudAccount() -> CloudAccountVault {
        var result: CFTypeRef?
        let wanted = cloudAccountQuery.merging([kSecReturnData: true, kSecMatchLimit: kSecMatchLimitOne]) { $1 }
        if SecItemCopyMatching(wanted as CFDictionary, &result) == errSecSuccess,
           let data = result as? Data,
           let decoded = try? JSONDecoder().decode(CloudAccountVault.self, from: data)
        {
            return decoded
        }
        let fresh = CloudAccountVault()
        try? saveCloudAccount(fresh)
        return fresh
    }

    public func saveCloudAccount(_ account: CloudAccountVault) throws {
        clearCloudAccount()
        let item = cloudAccountQuery.merging([
            kSecValueData: try JSONEncoder().encode(account),
            kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]) { $1 }
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else {
            throw PlainError("Your iPhone couldn't save your Cloud settings. Try again.")
        }
    }

    public func clearCloudAccount() {
        SecItemDelete(cloudAccountQuery as CFDictionary)
    }
}
