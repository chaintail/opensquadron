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

    /// Custom URL scheme declared in `LSApplicationQueriesSchemes` (`apps/ios/project.yml`) and
    /// checked with `UIApplication.shared.canOpenURL` to detect whether the wallet app is installed.
    /// - Phantom (`phantom://`): https://docs.phantom.com/phantom-deeplinks/deeplinks-ios-and-android
    /// - Solflare (`solflare://`): https://docs.solflare.com/solflare/technical/deeplinks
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

/// Wallet connection contract consumed by S01 Connect and implemented by `DeeplinkWalletManager`
/// (task I-04) and test connectors.
public protocol WalletConnecting: Sendable {
    var currentSession: WalletSession? { get }
    @MainActor func availableWallets() -> [WalletDescriptor]
    func connect(_ app: WalletApp) async throws -> WalletSession
    func disconnect() async
    func cancelPendingConnect()
}

public extension WalletConnecting {
    var currentSession: WalletSession? { nil }
    func cancelPendingConnect() {}
}

extension DeeplinkWalletManager {
    public func cancelPendingConnect() {
        cancelPendingRequest()
    }
}

#if DEBUG
/// Stub wallet connector available only in Debug builds, unit tests, and Xcode previews.
/// Release builds always use `DeeplinkWalletManager.shared`.
public struct StubWalletConnector: WalletConnecting {
    public let descriptors: [WalletDescriptor]
    public let session: WalletSession?

    public init(
        descriptors: [WalletDescriptor] = [
            WalletDescriptor(app: .phantom, installed: true),
            WalletDescriptor(app: .solflare, installed: false),
        ],
        session: WalletSession? = nil
    ) {
        self.descriptors = descriptors
        self.session = session
    }

    public var currentSession: WalletSession? { session }

    @MainActor
    public func availableWallets() -> [WalletDescriptor] {
        descriptors
    }

    public func connect(_ app: WalletApp) async throws -> WalletSession {
        guard descriptors.first(where: { $0.app == app })?.installed == true else {
            throw WalletConnectionError.notInstalled(app)
        }
        guard let session, session.wallet == app else {
            throw WalletConnectionError.refused(app)
        }
        return session
    }

    public func disconnect() async {}
}
#endif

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
    private var sessionObserverToken: UUID?
    private var connectionID: UUID?

    public init(
        connector: any WalletConnecting = DeeplinkWalletManager.shared,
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
        } else if let active = connector.currentSession, Self.isValidSolanaAddress(active.publicKey) {
            self.mode = .wallet(active.wallet, active.publicKey)
        } else if let saved = defaults.string(forKey: watchStorageKey), Self.isValidSolanaAddress(saved) {
            self.mode = .watch(saved)
        } else {
            self.mode = .none
        }

        if let manager = connector as? DeeplinkWalletManager {
            self.sessionObserverToken = manager.observeSession { [weak self] session in
                Task { @MainActor [weak self] in
                    self?.applyObservedSession(session)
                }
            }
        }
    }

    deinit {
        if let token = sessionObserverToken, let manager = connector as? DeeplinkWalletManager {
            manager.removeSessionObserver(token)
        }
    }

    private func applyObservedSession(_ session: WalletSession?) {
        guard connector.currentSession == session else { return }
        if let session, Self.isValidSolanaAddress(session.publicKey) {
            defaults.removeObject(forKey: watchStorageKey)
            mode = .wallet(session.wallet, session.publicKey)
            connectingWallet = nil
            refusedWallet = nil
        } else if case .wallet = mode {
            mode = .none
            connectingWallet = nil
        }
    }

    public func cancelConnect() {
        guard connectingWallet != nil else { return }
        connectionID = nil
        connector.cancelPendingConnect()
        connectingWallet = nil
    }

    @discardableResult
    public func handleWalletRedirect(_ url: URL) -> WalletRedirectDisposition {
        if let manager = connector as? DeeplinkWalletManager {
            return manager.handleRedirect(url)
        }
        return DeeplinkWalletManager.shared.handleRedirect(url)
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
        guard connectingWallet == nil else { return }
        let id = UUID()
        connectionID = id
        refusedWallet = nil
        connectingWallet = app
        if case .wallet = mode {
            mode = .none
            await connector.disconnect()
            guard connectionID == id else { return }
        }
        do {
            let session = try await connector.connect(app)
            guard connectionID == id else { return }
            guard session.wallet == app, Self.isValidSolanaAddress(session.publicKey) else {
                connectingWallet = nil
                refusedWallet = app
                return
            }
            defaults.removeObject(forKey: watchStorageKey)
            mode = .wallet(session.wallet, session.publicKey)
            connectingWallet = nil
        } catch {
            guard connectionID == id else { return }
            connectingWallet = nil
            refusedWallet = app
        }
    }

    public func disconnect() async {
        connectionID = nil
        refusedWallet = nil
        connectingWallet = nil
        defaults.removeObject(forKey: watchStorageKey)
        mode = .none
        await connector.disconnect()
    }

    @discardableResult
    public func watch(_ rawAddress: String) -> Bool {
        let trimmed = rawAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !mode.canSign, connectingWallet == nil, Self.isValidSolanaAddress(trimmed) else { return false }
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
