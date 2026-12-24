import Foundation
import Security

public protocol CredentialStore: Sendable {
    func load() -> Credentials?
    func save(_ credentials: Credentials) throws
    func clear()
}

/// Kept in the Keychain, readable only while this phone is unlocked, and never
/// copied to another device or a backup.
public struct KeychainStore: CredentialStore {
    private var query: [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: "app.teyrin.companion",
            kSecAttrAccount: "computer",
        ]
    }

    public init() {}

    public func load() -> Credentials? {
        var result: CFTypeRef?
        let wanted = query.merging([kSecReturnData: true, kSecMatchLimit: kSecMatchLimitOne]) { $1 }
        guard SecItemCopyMatching(wanted as CFDictionary, &result) == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return try? JSONDecoder().decode(Credentials.self, from: data)
    }

    public func save(_ credentials: Credentials) throws {
        clear()
        let item = query.merging([
            kSecValueData: try JSONEncoder().encode(credentials),
            kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]) { $1 }
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else {
            throw PlainError("Your iPhone couldn't save the pairing. Try again.")
        }
    }

    public func clear() { SecItemDelete(query as CFDictionary) }
}
