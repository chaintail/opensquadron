import ChainCore
import Foundation
import SwiftUI
import UIKit

/// Supported iPhone wallets for deeplink signing.
public enum WalletApp: String, CaseIterable, Identifiable, Sendable {
    case phantom
    case solflare

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .phantom: return "Phantom"
        case .solflare: return "Solflare"
        }
    }

    public var slug: String { rawValue }

    public var queryScheme: String { rawValue }

    public var appStoreURL: URL {
        switch self {
        case .phantom:
            return URL(string: "https://apps.apple.com/app/phantom-crypto-wallet/id1598432977")!
        case .solflare:
            return URL(string: "https://apps.apple.com/app/solflare-solana-wallet/id1580902717")!
        }
    }

    public var symbolName: String {
        switch self {
        case .phantom: return "wallet.pass"
        case .solflare: return "sun.max"
        }
    }
}

/// One wallet entry in the Connect list and whether it is installed on this device.
public struct WalletDescriptor: Equatable, Identifiable, Sendable {
    public let app: WalletApp
    public let installed: Bool

    public var id: String { app.id }

    public init(app: WalletApp, installed: Bool) {
        self.app = app
        self.installed = installed
    }
}

/// Active wallet session returned by a connector.
public struct WalletSession: Equatable, Sendable {
    public let wallet: WalletApp
    public let publicKey: String

    public init(wallet: WalletApp, publicKey: String) {
        self.wallet = wallet
        self.publicKey = publicKey
    }
}

/// Errors raised when connecting an iPhone wallet.
public enum WalletConnectionError: Error, Equatable, Sendable {
    case refused(WalletApp)
    case notInstalled(WalletApp)
    case unavailable(WalletApp)
}

/// Wallet connection contract consumed by S01 Connect and implemented by the deeplink signer
/// (task I-04) and test connectors.
public protocol WalletConnecting: Sendable {
    @MainActor func availableWallets() -> [WalletDescriptor]
    func connect(_ app: WalletApp) async throws -> WalletSession
    func disconnect() async
}

/// Default device connector checking installed wallet URL schemes (`LSApplicationQueriesSchemes`)
/// until the deeplink encryption and return handler lands in `App/Wallet`.
public struct SystemWalletConnector: WalletConnecting {
    public init() {}

    @MainActor
    public func availableWallets() -> [WalletDescriptor] {
        WalletApp.allCases.map { app in
            let installed = URL(string: "\(app.queryScheme)://").map { UIApplication.shared.canOpenURL($0) } ?? false
            return WalletDescriptor(app: app, installed: installed)
        }
    }

    public func connect(_ app: WalletApp) async throws -> WalletSession {
        let installed = await MainActor.run {
            URL(string: "\(app.queryScheme)://").map { UIApplication.shared.canOpenURL($0) } ?? false
        }
        guard installed else {
            throw WalletConnectionError.notInstalled(app)
        }
        throw WalletConnectionError.unavailable(app)
    }

    public func disconnect() async {}
}

/// Who is currently looking at the app.
public enum IdentityMode: Equatable, Sendable {
    case none
    case wallet(WalletApp, String)
    case watch(String)

    public var key: String? {
        switch self {
        case .none: return nil
        case .wallet(_, let key): return key
        case .watch(let key): return key
        }
    }

    public var canSign: Bool {
        if case .wallet = self { return true }
        return false
    }

    public var walletApp: WalletApp? {
        if case .wallet(let app, _) = self { return app }
        return nil
    }
}

/// Reactive identity and wallet connection state shared across screens.
@MainActor
public final class IdentityStore: ObservableObject {
    public static let shared = IdentityStore()

    @Published public private(set) var mode: IdentityMode
    @Published public private(set) var wallets: [WalletDescriptor]
    @Published public private(set) var connectingWallet: WalletApp?
    @Published public private(set) var refusedWallet: WalletApp?

    private let connector: any WalletConnecting
    private let defaults: UserDefaults
    private let watchStorageKey = "opensquadron.identity.watch.v1"

    public init(
        connector: any WalletConnecting = SystemWalletConnector(),
        defaults: UserDefaults = .standard,
        initialMode: IdentityMode? = nil,
        initialConnecting: WalletApp? = nil,
        initialRefused: WalletApp? = nil
    ) {
        self.connector = connector
        self.defaults = defaults
        self.wallets = connector.availableWallets()
        self.connectingWallet = initialConnecting
        self.refusedWallet = initialRefused
        if let initialMode {
            self.mode = initialMode
        } else if let saved = defaults.string(forKey: watchStorageKey), Self.isValidSolanaAddress(saved) {
            self.mode = .watch(saved)
        } else {
            self.mode = .none
        }
    }

    public static func isValidSolanaAddress(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return (try? Base58.decodePublicKey(trimmed)) != nil
    }

    public func refreshWallets() {
        wallets = connector.availableWallets()
    }

    public func connect(_ app: WalletApp) async {
        refusedWallet = nil
        connectingWallet = app
        if case .wallet = mode {
            await connector.disconnect()
        }
        do {
            let session = try await connector.connect(app)
            guard Self.isValidSolanaAddress(session.publicKey) else {
                connectingWallet = nil
                refusedWallet = app
                return
            }
            defaults.removeObject(forKey: watchStorageKey)
            mode = .wallet(session.wallet, session.publicKey)
            connectingWallet = nil
        } catch {
            connectingWallet = nil
            refusedWallet = app
        }
    }

    public func disconnect() async {
        refusedWallet = nil
        connectingWallet = nil
        await connector.disconnect()
        defaults.removeObject(forKey: watchStorageKey)
        mode = .none
    }

    @discardableResult
    public func watch(_ rawAddress: String) -> Bool {
        let trimmed = rawAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.isValidSolanaAddress(trimmed) else { return false }
        refusedWallet = nil
        connectingWallet = nil
        defaults.set(trimmed, forKey: watchStorageKey)
        mode = .watch(trimmed)
        return true
    }

    public func stopWatching() {
        defaults.removeObject(forKey: watchStorageKey)
        if case .watch = mode {
            mode = .none
        }
    }

    public func clearProblem() {
        refusedWallet = nil
    }
}
