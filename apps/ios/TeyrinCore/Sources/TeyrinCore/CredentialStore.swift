import CryptoKit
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
    /// Subscribed with the plan's features described, which starts them all once.
    public var planAgreed = false
    public var providerApiKeys: [String: StoredProviderKey]
    public var knownSyncedProviderDigests: [String: String]
    public var suppressedSyncedProviderDigests: [String: String]
    public var knownRecordRevisions: [String: Int]
    public var pushedDigests: [String: String]
    public var preferCloudChat: Bool
    public var cloudWebSearchEnabled: Bool
    public var storeSubscriptionOrigin: String?
    public var storeProductId: String?
    public var consumptionConsent: Bool
    /// Server-confirmed Apple refund-usage consent when an Apple subscription is active.
    public var confirmedConsumptionConsent: Bool?
    /// Non-nil when a consent toggle change has not yet been confirmed by `POST /v1/store/apple/consumption-consent`.
    public var pendingConsumptionConsent: Bool?
    /// Conversations that have touched Google Workspace data are permanently locked to
    /// zero-retention Teyrin models (`providerId == "teyrin"` ONLY) and excluded from E2EE Cloud Sync pushes.
    public var googleWorkspaceIsolatedConversationIds: Set<String>
    /// Paid-plan opt-in toggle for Kokoro neural TTS (`POST /v1/audio/speech`).
    /// Strictly off on Free tier and automatically disabled in Incognito chats.
    public var enhancedCloudVoiceEnabled: Bool
    /// Latest APNs device token hex captured by `AppDelegate` for zero-content push wakeups.
    public var apnsDeviceTokenHex: String?
    /// Persisted random 32-byte Keychain secret used to derive `X-Teyrin-Owner-Id`
    /// before a Cloud Sync Recovery Key is configured.
    public var ownerSecretHex: String
    /// Sticky owner ID preserved across Cloud Sync off/on toggles so disabling sync
    /// never strands connectors, briefings, or push devices under a different owner ID.
    public var pinnedOwnerId: String?
    /// Tracks whether `recoveryKey` has been shared with or joined from another device.
    /// Starts `false` when auto-created at purchase (`ensureRecoveryKeyBeforePurchase`)
    /// or newly generated locally before joining/syncing another device, so joining a
    /// computer's vault safely migrates this phone's connectors, approvals, briefings,
    /// and push devices. Flips to `true` once the phone joins/imports an existing vault,
    /// restores a shared key, or syncs with another device — after which leaving/switching
    /// vaults never silently steals connectors away from the other devices.
    public var isRecoveryKeySharedWithOtherDevices: Bool
    /// Stable UUID sent as StoreKit 2 `.appAccountToken(uuid)` and to `/v1/store/apple/*`.
    public var storeAccountToken: String
    /// Persisted random 32-byte Keychain secret sent as `accountSecret` to billing
    /// (never embedded inside the receipt) when no Recovery Key is configured.
    public var storeAccountSecret: String

    public static func generateRandomSecretHex() -> String {
        SymmetricKey(size: .bits256).withUnsafeBytes { Data($0).hex }
    }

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
        preferCloudChat: Bool = false,
        cloudWebSearchEnabled: Bool = true,
        storeSubscriptionOrigin: String? = nil,
        storeProductId: String? = nil,
        consumptionConsent: Bool = false,
        confirmedConsumptionConsent: Bool? = nil,
        pendingConsumptionConsent: Bool? = nil,
        googleWorkspaceIsolatedConversationIds: Set<String> = [],
        enhancedCloudVoiceEnabled: Bool = false,
        apnsDeviceTokenHex: String? = nil,
        ownerSecretHex: String = CloudAccountVault.generateRandomSecretHex(),
        pinnedOwnerId: String? = nil,
        isRecoveryKeySharedWithOtherDevices: Bool? = nil,
        storeAccountToken: String = UUID().uuidString.lowercased(),
        storeAccountSecret: String = CloudAccountVault.generateRandomSecretHex()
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
        self.cloudWebSearchEnabled = cloudWebSearchEnabled
        self.storeSubscriptionOrigin = storeSubscriptionOrigin
        self.storeProductId = storeProductId
        self.consumptionConsent = consumptionConsent
        self.confirmedConsumptionConsent = confirmedConsumptionConsent
        self.pendingConsumptionConsent = pendingConsumptionConsent
        self.googleWorkspaceIsolatedConversationIds = googleWorkspaceIsolatedConversationIds
        self.enhancedCloudVoiceEnabled = enhancedCloudVoiceEnabled
        self.apnsDeviceTokenHex = apnsDeviceTokenHex
        self.ownerSecretHex = ownerSecretHex.isEmpty ? Self.generateRandomSecretHex() : ownerSecretHex
        let cleanPinned = pinnedOwnerId?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.pinnedOwnerId = (cleanPinned?.isEmpty == false) ? cleanPinned : nil
        let hasInitialKey = !(recoveryKey ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        self.isRecoveryKeySharedWithOtherDevices = isRecoveryKeySharedWithOtherDevices ?? hasInitialKey
        self.storeAccountToken = storeAccountToken.isEmpty ? UUID().uuidString.lowercased() : storeAccountToken.lowercased()
        self.storeAccountSecret = storeAccountSecret.isEmpty ? Self.generateRandomSecretHex() : storeAccountSecret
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
        planAgreed = try c.decodeIfPresent(Bool.self, forKey: .planAgreed) ?? false
        providerApiKeys = try c.decodeIfPresent([String: StoredProviderKey].self, forKey: .providerApiKeys) ?? [:]
        knownSyncedProviderDigests = try c.decodeIfPresent([String: String].self, forKey: .knownSyncedProviderDigests) ?? [:]
        suppressedSyncedProviderDigests = try c.decodeIfPresent([String: String].self, forKey: .suppressedSyncedProviderDigests) ?? [:]
        knownRecordRevisions = try c.decodeIfPresent([String: Int].self, forKey: .knownRecordRevisions) ?? [:]
        pushedDigests = try c.decodeIfPresent([String: String].self, forKey: .pushedDigests) ?? [:]
        preferCloudChat = try c.decodeIfPresent(Bool.self, forKey: .preferCloudChat) ?? false
        cloudWebSearchEnabled = try c.decodeIfPresent(Bool.self, forKey: .cloudWebSearchEnabled) ?? true
        storeSubscriptionOrigin = try c.decodeIfPresent(String.self, forKey: .storeSubscriptionOrigin)
        storeProductId = try c.decodeIfPresent(String.self, forKey: .storeProductId)
        consumptionConsent = try c.decodeIfPresent(Bool.self, forKey: .consumptionConsent) ?? false
        confirmedConsumptionConsent = try c.decodeIfPresent(Bool.self, forKey: .confirmedConsumptionConsent)
        pendingConsumptionConsent = try c.decodeIfPresent(Bool.self, forKey: .pendingConsumptionConsent)
        googleWorkspaceIsolatedConversationIds = try c.decodeIfPresent(Set<String>.self, forKey: .googleWorkspaceIsolatedConversationIds) ?? []
        enhancedCloudVoiceEnabled = try c.decodeIfPresent(Bool.self, forKey: .enhancedCloudVoiceEnabled) ?? false
        apnsDeviceTokenHex = try c.decodeIfPresent(String.self, forKey: .apnsDeviceTokenHex)
        let decodedOwnerSecret = try c.decodeIfPresent(String.self, forKey: .ownerSecretHex)?.trimmingCharacters(in: .whitespacesAndNewlines)
        ownerSecretHex = (decodedOwnerSecret?.isEmpty == false) ? decodedOwnerSecret! : Self.generateRandomSecretHex()
        let decodedPinnedOwner = try c.decodeIfPresent(String.self, forKey: .pinnedOwnerId)?.trimmingCharacters(in: .whitespacesAndNewlines)
        pinnedOwnerId = (decodedPinnedOwner?.isEmpty == false) ? decodedPinnedOwner : nil
        let hasDecodedKey = !(recoveryKey ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        isRecoveryKeySharedWithOtherDevices = try c.decodeIfPresent(Bool.self, forKey: .isRecoveryKeySharedWithOtherDevices) ?? hasDecodedKey
        let decodedStoreToken = try c.decodeIfPresent(String.self, forKey: .storeAccountToken)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        storeAccountToken = (decodedStoreToken?.isEmpty == false) ? decodedStoreToken! : UUID().uuidString.lowercased()
        let decodedStoreSecret = try c.decodeIfPresent(String.self, forKey: .storeAccountSecret)?.trimmingCharacters(in: .whitespacesAndNewlines)
        storeAccountSecret = (decodedStoreSecret?.isEmpty == false) ? decodedStoreSecret! : Self.generateRandomSecretHex()
    }

    /// Subscribing starts everything the plan covers, once, and a later no is kept.
    /// People who already had a plan were told these were off, so theirs stay as set.
    mutating func agreeToPlan() {
        guard !planAgreed, (licenceToken ?? "").isEmpty else { return }
        planAgreed = true
        if !syncProviderKeys { syncCursor = 0 }
        syncProviderKeys = true
    }

    public static func ownerId(forRecoveryKey rawKey: String) -> String {
        let cleanKey = rawKey
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .uppercased()
            .replacingOccurrences(of: #"\s+"#, with: "", options: .regularExpression)
        return CloudSyncCrypto.sha256Hex("teyrin-owner-v1:\(cleanKey)")
    }

    public static func storeAccountSecret(forRecoveryKey rawKey: String) -> String {
        let cleanKey = rawKey
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .uppercased()
            .replacingOccurrences(of: #"\s+"#, with: "", options: .regularExpression)
        return CloudSyncCrypto.sha256Hex("teyrin-store-account-secret-v1:\(cleanKey)")
    }

    /// Stable personal 64-hex `X-Teyrin-Owner-Id` header value for all `services/sync`
    /// connector, briefing, and push requests. Derived from the owner's Recovery Key
    /// when configured (so Mac + iPhone share one private scope while Team colleagues
    /// stay strictly isolated), kept sticky via `pinnedOwnerId` if sync is toggled off,
    /// or derived from the persisted 32-byte Keychain secret before sync is set up.
    public var derivedOwnerId: String {
        let cleanKey = (recoveryKey ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .uppercased()
            .replacingOccurrences(of: #"\s+"#, with: "", options: .regularExpression)
        if !cleanKey.isEmpty {
            return CloudSyncCrypto.sha256Hex("teyrin-owner-v1:\(cleanKey)")
        }
        if let pinned = pinnedOwnerId?.trimmingCharacters(in: .whitespacesAndNewlines), !pinned.isEmpty {
            return pinned
        }
        return CloudSyncCrypto.sha256Hex(ownerSecretHex)
    }

    /// High-entropy secret binding App Store purchases to this owner's account
    /// (never placed inside the StoreKit receipt). Derived deterministically from the
    /// E2EE Recovery Key when present so the owner's second phone matches automatically.
    public var effectiveStoreAccountSecret: String {
        let cleanKey = (recoveryKey ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .uppercased()
            .replacingOccurrences(of: #"\s+"#, with: "", options: .regularExpression)
        if !cleanKey.isEmpty {
            return CloudSyncCrypto.sha256Hex("teyrin-store-account-secret-v1:\(cleanKey)")
        }
        return storeAccountSecret
    }

    public var storeAccountUUID: UUID? {
        UUID(uuidString: storeAccountToken)
    }

    public var hasPaidTeyrinPlan: Bool {
        guard let lic = licenceToken, !lic.isEmpty else { return false }
        let normalizedPlan = (planId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return !normalizedPlan.isEmpty && normalizedPlan != "free"
    }

    /// True ONLY for paid Teyrin plans that include hosted AI media allowance
    /// (`Plus`/`professional`, `pro`, `max`, `team`, `business` — excludes `free` and sync-only `cloud_sync`).
    public var hasPaidAiMediaPlan: Bool {
        guard hasPaidTeyrinPlan else { return false }
        let normalizedPlan = (planId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return normalizedPlan != "cloud_sync"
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
            // Persist newly generated identity fields once when migrating older Keychain records.
            if let rawObj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               rawObj["ownerSecretHex"] == nil || rawObj["storeAccountToken"] == nil || rawObj["storeAccountSecret"] == nil || rawObj["isRecoveryKeySharedWithOtherDevices"] == nil
            {
                try? saveCloudAccount(decoded)
            }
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
