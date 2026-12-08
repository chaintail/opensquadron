import ChainCore
import Foundation
import Security

/// Abstraction for storing wallet deeplink session secrets (X25519 private keys, shared secrets,
/// and opaque wallet session tokens). Production uses iOS Keychain; tests use an in-memory store.
public protocol WalletSecretStoring: Sendable {
    func save(_ data: Data, forAccount account: String) throws
    func load(forAccount account: String) -> Data?
    func delete(forAccount account: String)
}

/// Errors thrown by `KeychainWalletSecretStore`.
public enum WalletSecretStoreError: Error, Equatable, Sendable {
    case keychainFailure(OSStatus)
}

/// iOS Keychain-backed store for X25519 channel keys and opaque wallet session tokens.
/// Never stores secret key material in `UserDefaults`.
public final class KeychainWalletSecretStore: WalletSecretStoring, @unchecked Sendable {
    public let service: String

    public init(service: String = "com.opensquadron.app.wallet") {
        self.service = service
    }

    public func save(_ data: Data, forAccount account: String) throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
        var addQuery = query
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let status = SecItemAdd(addQuery as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw WalletSecretStoreError.keychainFailure(status)
        }
    }

    public func load(forAccount account: String) -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else {
            return nil
        }
        return data
    }

    public func delete(forAccount account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}

/// Thread-safe in-memory secret store for tests and SwiftUI previews.
public final class InMemoryWalletSecretStore: WalletSecretStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [String: Data] = [:]

    public init() {}

    public func save(_ data: Data, forAccount account: String) throws {
        lock.withLock { entries[account] = data }
    }

    public func load(forAccount account: String) -> Data? {
        lock.withLock { entries[account] }
    }

    public func delete(forAccount account: String) {
        lock.withLock { _ = entries.removeValue(forKey: account) }
    }

    public var count: Int {
        lock.withLock { entries.count }
    }
}

/// Public (non-secret) metadata of an active wallet deeplink session.
public struct WalletDeeplinkSessionMetadata: Codable, Equatable, Sendable {
    public let walletRawValue: String
    public let publicKey: String
    public let dappEncryptionPublicKeyB58: String
    public let walletEncryptionPublicKeyB58: String
    public let connectedAtMs: Int64

    public var wallet: WalletApp? { WalletApp(rawValue: walletRawValue) }

    public init(
        wallet: WalletApp,
        publicKey: String,
        dappEncryptionPublicKeyB58: String,
        walletEncryptionPublicKeyB58: String,
        connectedAtMs: Int64
    ) {
        self.walletRawValue = wallet.rawValue
        self.publicKey = publicKey
        self.dappEncryptionPublicKeyB58 = dappEncryptionPublicKeyB58
        self.walletEncryptionPublicKeyB58 = walletEncryptionPublicKeyB58
        self.connectedAtMs = connectedAtMs
    }
}

/// Secret session material stored exclusively in `WalletSecretStoring` (Keychain).
struct WalletSessionSecretBundle: Codable, Equatable, Sendable {
    let dappSecretKeyB64: String
    let sharedSecretB64: String
    let sessionToken: String
}

/// Persisted snapshot of an unsigned transaction for cold-start redirect verification.
public struct PersistedUnsignedTransaction: Codable, Equatable, Sendable {
    public let versionRaw: String
    public let wireHex: String
    public let wireB64: String
    public let messageHex: String
    public let byteLength: Int
    public let requiredSigners: [String]

    public init(from tx: UnsignedTransaction) {
        self.versionRaw = tx.version == .v0 ? "v0" : "legacy"
        self.wireHex = tx.wireHex
        self.wireB64 = tx.wireB64
        self.messageHex = tx.messageHex
        self.byteLength = tx.byteLength
        self.requiredSigners = tx.requiredSigners
    }

    public func toUnsignedTransaction() -> UnsignedTransaction {
        UnsignedTransaction(
            version: versionRaw == "v0" ? .v0 : .legacy,
            wireHex: wireHex,
            wireB64: wireB64,
            messageHex: messageHex,
            byteLength: byteLength,
            requiredSigners: requiredSigners,
            signatures: []
        )
    }
}

/// Persisted state of one outstanding wallet deeplink request so a cold start through the
/// redirect completes or fails cleanly, with one-time ID and expiry enforcement.
public struct PendingWalletRequest: Codable, Equatable, Sendable {
    public let requestId: String
    public let walletRawValue: String
    public let action: WalletDeeplinkAction
    public let createdAtMs: Int64
    public let expiresAtMs: Int64
    /// Base58 dApp encryption public key sent on the outbound request.
    public let dappEncryptionPublicKeyB58: String
    /// Base58 outbound request nonce (present on `.sign` and `.disconnect` to reject nonce reflection).
    public let requestNonceB58: String?
    /// Connected member public key expected at signer index 0 (`.sign` only).
    public let expectedMemberKey: String?
    /// Cleared unsigned transaction bytes built on device (`.sign` only).
    public let unsignedTransaction: PersistedUnsignedTransaction?

    public var wallet: WalletApp? { WalletApp(rawValue: walletRawValue) }

    public init(
        requestId: String,
        wallet: WalletApp,
        action: WalletDeeplinkAction,
        createdAtMs: Int64,
        expiresAtMs: Int64,
        dappEncryptionPublicKeyB58: String,
        requestNonceB58: String? = nil,
        expectedMemberKey: String? = nil,
        unsignedTransaction: PersistedUnsignedTransaction? = nil
    ) {
        self.requestId = requestId
        self.walletRawValue = wallet.rawValue
        self.action = action
        self.createdAtMs = createdAtMs
        self.expiresAtMs = expiresAtMs
        self.dappEncryptionPublicKeyB58 = dappEncryptionPublicKeyB58
        self.requestNonceB58 = requestNonceB58
        self.expectedMemberKey = expectedMemberKey
        self.unsignedTransaction = unsignedTransaction
    }
}

/// Completed outcome produced when a wallet redirect arrives after cold start (no live continuation).
public enum ColdStartWalletCompletion: Codable, Equatable, Sendable {
    case connected(walletRawValue: String, publicKey: String, completedAtMs: Int64)
    case signed(
        requestId: String,
        walletRawValue: String,
        memberKey: String,
        signedTransactionB64: String,
        signature: String,
        completedAtMs: Int64
    )
    case disconnected(walletRawValue: String, completedAtMs: Int64)
    case failed(
        requestId: String,
        walletRawValue: String,
        action: WalletDeeplinkAction,
        message: String,
        wasDeclined: Bool,
        wasExpired: Bool,
        completedAtMs: Int64
    )
}

/// Persisted non-secret wallet state (active session metadata, pending request, consumed request IDs,
/// and any cold-start completion awaiting pickup).
public struct WalletMetadataSnapshot: Codable, Equatable, Sendable {
    public var activeSession: WalletDeeplinkSessionMetadata?
    public var pendingRequest: PendingWalletRequest?
    public var consumedRequestIds: [String]
    public var coldStartCompletion: ColdStartWalletCompletion?

    public init(
        activeSession: WalletDeeplinkSessionMetadata? = nil,
        pendingRequest: PendingWalletRequest? = nil,
        consumedRequestIds: [String] = [],
        coldStartCompletion: ColdStartWalletCompletion? = nil
    ) {
        self.activeSession = activeSession
        self.pendingRequest = pendingRequest
        self.consumedRequestIds = consumedRequestIds
        self.coldStartCompletion = coldStartCompletion
    }
}

/// Synchronous durable storage for non-secret wallet metadata (pending request IDs, replay log,
/// active session metadata, and cold-start completions).
public protocol WalletMetadataStoring: Sendable {
    func load() -> WalletMetadataSnapshot
    func save(_ snapshot: WalletMetadataSnapshot) throws
}

/// Atomic file-backed metadata store so pending requests survive abrupt termination while the user
/// is inside Phantom or Solflare.
public final class FileWalletMetadataStore: WalletMetadataStoring, @unchecked Sendable {
    private let lock = NSLock()
    private let fileURL: URL

    public init(fileURL: URL? = nil) {
        if let fileURL {
            self.fileURL = fileURL
        } else {
            let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            self.fileURL = base
                .appendingPathComponent("OpenSquadron", isDirectory: true)
                .appendingPathComponent("wallet-state-v1.json")
        }
    }

    public func load() -> WalletMetadataSnapshot {
        lock.withLock {
            guard let data = try? Data(contentsOf: fileURL),
                  let decoded = try? JSONDecoder().decode(WalletMetadataSnapshot.self, from: data)
            else {
                return WalletMetadataSnapshot()
            }
            return decoded
        }
    }

    public func save(_ snapshot: WalletMetadataSnapshot) throws {
        try lock.withLock {
            let dir = fileURL.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let data = try JSONEncoder().encode(snapshot)
            try data.write(to: fileURL, options: .atomic)
        }
    }
}

/// Thread-safe in-memory metadata store for unit tests.
public final class InMemoryWalletMetadataStore: WalletMetadataStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var snapshot: WalletMetadataSnapshot

    public init(initial: WalletMetadataSnapshot = WalletMetadataSnapshot()) {
        self.snapshot = initial
    }

    public func load() -> WalletMetadataSnapshot {
        lock.withLock { snapshot }
    }

    public func save(_ snapshot: WalletMetadataSnapshot) throws {
        lock.withLock { self.snapshot = snapshot }
    }
}
