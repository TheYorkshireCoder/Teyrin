import Foundation
import Security

public protocol CredentialStore: Sendable {
    func load() -> Credentials?
    func save(_ credentials: Credentials) throws
    func clear()
    func loadAll() -> [Credentials]
    func saveComputer(_ credentials: Credentials) throws
    func selectComputer(deviceId: String) throws -> Credentials?
    func removeComputer(deviceId: String) throws -> Credentials?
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
}
