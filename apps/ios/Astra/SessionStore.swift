import Foundation
import Security

/// The session, in this iPhone's Keychain. It is not synced to other devices or put in backups.
struct SessionStore {
    private let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "ai.mindify.astra.session",
        kSecAttrAccount as String: "session",
    ]

    func read() -> String? {
        var item: CFTypeRef?
        let found = SecItemCopyMatching(
            query.merging([kSecReturnData as String: true]) { $1 } as CFDictionary, &item)
        guard found == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    /// False when the Keychain refused it: the person stays signed in until the app closes.
    @discardableResult
    func write(_ text: String) -> Bool {
        delete()
        let item = query.merging([
            kSecValueData as String: Data(text.utf8),
            // Readable while the phone is locked, so a background refresh can sync.
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]) { $1 }
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    func delete() {
        SecItemDelete(query as CFDictionary)
    }
}
