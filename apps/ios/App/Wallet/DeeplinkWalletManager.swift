import ChainCore
import Foundation
import UIKit

/// Abstraction over `UIApplication.shared.canOpenURL` and `UIApplication.shared.open` so deeplink
/// wallet flows can be unit-tested offline without launching external apps.
public protocol WalletURLOpening: Sendable {
    @MainActor func canOpenURL(_ url: URL) -> Bool
    @MainActor func open(_ url: URL) async -> Bool
}

/// Production iOS URL opener backed by `UIApplication.shared`.
public struct SystemWalletURLOpener: WalletURLOpening {
    public init() {}

    @MainActor
    public func canOpenURL(_ url: URL) -> Bool {
        UIApplication.shared.canOpenURL(url)
    }

    @MainActor
    public func open(_ url: URL) async -> Bool {
        await withCheckedContinuation { continuation in
            UIApplication.shared.open(url, options: [:]) { success in
                continuation.resume(returning: success)
            }
        }
    }
}

/// Disposition returned by `DeeplinkWalletManager.handleRedirect(_:)`.
public enum WalletRedirectDisposition: Equatable, Sendable {
    /// URL did not target `opensquadron://wallet/...`.
    case notWalletRedirect
    /// Redirect matched no outstanding request (unknown, wrong wallet/action, or replayed) and was ignored.
    case ignored
    /// Outstanding request had expired before the redirect arrived; rejected and cleaned up.
    case expired
    /// Redirect matched an active or cold-start request and completed successfully.
    case handledSuccess(WalletDeeplinkAction)
    /// Redirect matched an active or cold-start request and failed cleanly (user declined, error code, or tampered payload).
    case handledFailure(WalletDeeplinkAction, String)
}

/// Real iPhone deeplink signer for Phantom and Solflare (task I-04).
///
/// Implements both `WalletConnecting` (S01 Connect) and `SignWallet` (S11 Sign Sheet):
/// - Checks wallet installation via documented URL scheme queries (`phantom://`, `solflare://`)
///   declared in `LSApplicationQueriesSchemes`.
/// - Establishes X25519 + NaCl box encrypted sessions (`swift-sodium` `0.9.1`).
/// - Strictly sign-only (`signTransaction`, never `signAndSendTransaction`).
/// - Enforces per-wallet URL size limits before opening the wallet, returning `.payloadTooLarge`
///   when exceeded so S11 transitions to the "continue in the web app" state.
/// - Persists outstanding requests with one-time IDs and expiry so cold starts through
///   `opensquadron://wallet/...` complete or fail cleanly while rejecting replays and tampering.
/// - Verifies every returned signed transaction against the exact cleared message bytes and
///   connected member key with CryptoKit Ed25519 before returning a result.
public final class DeeplinkWalletManager: WalletConnecting, SignWallet, @unchecked Sendable {
    public static let shared = DeeplinkWalletManager()

    /// Default validity window for one outstanding wallet deeplink round trip (5 minutes).
    public static let defaultRequestTTLMs: Int64 = 300_000
    /// Maximum number of consumed one-time request IDs kept in the replay log.
    private static let maxConsumedIds = 64

    private static let activeSessionSecretAccount = "wallet.session.active.v1"
    private static func pendingConnectSecretAccount(_ requestId: String) -> String {
        "wallet.connect.pending.\(requestId)"
    }

    public let limits: WalletDeeplinkLimits
    public let cluster: WalletDeeplinkCluster
    public let appURL: URL
    public let requestTTLMs: Int64

    private let urlOpener: any WalletURLOpening
    private let secretStore: any WalletSecretStoring
    private let metadataStore: any WalletMetadataStoring
    private let nowProvider: @Sendable () -> Int64

    private let lock = NSLock()
    private var activeSessionMeta: WalletDeeplinkSessionMetadata?
    private var pendingConnectWaiter: (requestId: String, wallet: WalletApp, continuation: CheckedContinuation<WalletSession, Error>)?
    private var pendingSignWaiter: (requestId: String, continuation: CheckedContinuation<SignWalletResult, Error>)?
    private var pendingDisconnectWaiter: (requestId: String, continuation: CheckedContinuation<Void, Never>)?
    private var pendingAlert: AlertRoundTrip?
    private var usedAlertNonces: [String: Int64] = [:]
    private var sessionObservers: [UUID: @Sendable (WalletSession?) -> Void] = [:]

    public init(
        limits: WalletDeeplinkLimits = .default,
        cluster: WalletDeeplinkCluster = .mainnetBeta,
        appURL: URL? = nil,
        requestTTLMs: Int64 = DeeplinkWalletManager.defaultRequestTTLMs,
        urlOpener: any WalletURLOpening = SystemWalletURLOpener(),
        secretStore: any WalletSecretStoring = KeychainWalletSecretStore(),
        metadataStore: any WalletMetadataStoring = FileWalletMetadataStore(),
        nowProvider: @escaping @Sendable () -> Int64 = { KitTime.unixMs(Date()) }
    ) {
        self.limits = limits
        self.cluster = cluster
        self.appURL = appURL ?? URL(string: "https://\(ShellRegistry.webHost)")!
        self.requestTTLMs = requestTTLMs
        self.urlOpener = urlOpener
        self.secretStore = secretStore
        self.metadataStore = metadataStore
        self.nowProvider = nowProvider
        self.activeSessionMeta = Self.restoreValidatedSession(metadataStore: metadataStore, secretStore: secretStore)
    }

    // MARK: - Session Access & Observation

    /// Current connected wallet session, if both public metadata and Keychain secret bundle exist.
    public var currentSession: WalletSession? {
        lock.withLock {
            guard let meta = activeSessionMeta, let wallet = meta.wallet else { return nil }
            return WalletSession(wallet: wallet, publicKey: meta.publicKey)
        }
    }

    /// Registers an observer invoked whenever the active session changes (including cold-start connect).
    @discardableResult
    public func observeSession(_ observer: @escaping @Sendable (WalletSession?) -> Void) -> UUID {
        let id = UUID()
        lock.withLock { sessionObservers[id] = observer }
        return id
    }

    public func removeSessionObserver(_ id: UUID) {
        lock.withLock { _ = sessionObservers.removeValue(forKey: id) }
    }

    /// Consumes and clears any persisted cold-start wallet completion so UI controllers can pick up
    /// a redirect that arrived after iOS terminated the app during a wallet hand-off.
    public func consumeColdStartCompletion() -> ColdStartWalletCompletion? {
        lock.withLock {
            var snapshot = metadataStore.load()
            guard let completion = snapshot.coldStartCompletion else { return nil }
            snapshot.coldStartCompletion = nil
            try? metadataStore.save(snapshot)
            return completion
        }
    }

    /// Peeks at any persisted cold-start completion without clearing it.
    public var pendingColdStartCompletion: ColdStartWalletCompletion? {
        lock.withLock { metadataStore.load().coldStartCompletion }
    }

    /// Returns the currently persisted outstanding request, if any.
    public var outstandingRequest: PendingWalletRequest? {
        lock.withLock { metadataStore.load().pendingRequest }
    }

    // MARK: - WalletConnecting

    @MainActor
    public func availableWallets() -> [WalletDescriptor] {
        WalletApp.allCases.map { app in
            let installed = URL(string: "\(app.queryScheme)://").map { urlOpener.canOpenURL($0) } ?? false
            return WalletDescriptor(app: app, installed: installed)
        }
    }

    public func connect(_ app: WalletApp) async throws -> WalletSession {
        let installed = await MainActor.run {
            URL(string: "\(app.queryScheme)://").map { urlOpener.canOpenURL($0) } ?? false
        }
        guard installed else {
            throw WalletConnectionError.notInstalled(app)
        }

        let keyPair: WalletBoxKeyPair
        let requestId: String
        let connectURL: URL
        do {
            keyPair = try WalletBoxCrypto.generateKeyPair()
            requestId = try WalletDeeplinkProtocol.generateRequestId()
            connectURL = try WalletDeeplinkProtocol.buildConnectURL(
                wallet: app,
                dappEncryptionPublicKey: keyPair.publicKey,
                appURL: appURL,
                requestId: requestId,
                cluster: cluster
            )
        } catch {
            throw WalletConnectionError.unavailable(app)
        }

        let now = nowProvider()
        let pending = PendingWalletRequest(
            requestId: requestId,
            wallet: app,
            action: .connect,
            createdAtMs: now,
            expiresAtMs: now + requestTTLMs,
            dappEncryptionPublicKeyB58: Base58.encode(keyPair.publicKey)
        )

        // Persist ephemeral secret key and pending request synchronously BEFORE opening wallet.
        do {
            try secretStore.save(keyPair.secretKey, forAccount: Self.pendingConnectSecretAccount(requestId))
            try persistPendingRequestReplacingAnyPrevious(pending)
        } catch {
            secretStore.delete(forAccount: Self.pendingConnectSecretAccount(requestId))
            throw WalletConnectionError.unavailable(app)
        }

        return try await withCheckedThrowingContinuation { continuation in
            lock.withLock {
                if let old = pendingConnectWaiter {
                    pendingConnectWaiter = nil
                    old.continuation.resume(throwing: WalletConnectionError.refused(old.wallet))
                }
                pendingConnectWaiter = (requestId, app, continuation)
            }

            Task { @MainActor in
                let opened = await urlOpener.open(connectURL)
                if !opened {
                    self.failOpenRequest(requestId: requestId, connectError: .unavailable(app))
                }
            }
        }
    }

    public func disconnect() async {
        cancelAlert()
        let snapshot: (meta: WalletDeeplinkSessionMetadata, bundle: WalletSessionSecretBundle)? = lock.withLock {
            guard let meta = activeSessionMeta,
                  let bundle = loadSecretBundle()
            else {
                return nil
            }
            return (meta, bundle)
        }

        // Always clear local session and secrets first so disconnect holds locally even if the user
        // closes the wallet before redirecting back.
        clearLocalSession()

        guard let snapshot, let wallet = snapshot.meta.wallet else { return }
        let installed = await MainActor.run {
            URL(string: "\(wallet.queryScheme)://").map { urlOpener.canOpenURL($0) } ?? false
        }
        guard installed,
              let dappPub = try? Base58.decode(snapshot.meta.dappEncryptionPublicKeyB58),
              let shared = Data(base64Encoded: snapshot.bundle.sharedSecretB64),
              let requestId = try? WalletDeeplinkProtocol.generateRequestId(),
              let built = try? WalletDeeplinkProtocol.buildDisconnectURL(
                  wallet: wallet,
                  dappEncryptionPublicKey: dappPub,
                  sharedSecret: shared,
                  session: snapshot.bundle.sessionToken,
                  requestId: requestId
              )
        else {
            return
        }

        let now = nowProvider()
        let pending = PendingWalletRequest(
            requestId: requestId,
            wallet: wallet,
            action: .disconnect,
            createdAtMs: now,
            expiresAtMs: now + requestTTLMs,
            dappEncryptionPublicKeyB58: snapshot.meta.dappEncryptionPublicKeyB58,
            requestNonceB58: Base58.encode(built.nonce)
        )
        try? persistPendingRequestReplacingAnyPrevious(pending)
        _ = await MainActor.run {
            Task { _ = await urlOpener.open(built.url) }
        }
    }

    // MARK: - SignWallet (Strictly Sign-Only)

    public var identity: SignWalletIdentity? {
        lock.withLock {
            guard let meta = activeSessionMeta, let wallet = meta.wallet else { return nil }
            return SignWalletIdentity(
                walletName: wallet.displayName,
                publicKey: meta.publicKey,
                maxDeeplinkBytes: 1232
            )
        }
    }

    /// Checks whether the encoded `signTransaction` deeplink URL for `transaction` fits within the
    /// connected wallet's single configured URL limit (`limits.maxURLCharacters(for:)`), without
    /// mutating state or opening the wallet.
    public func preflightPayloadSize(_ transaction: UnsignedTransaction) throws {
        let state: (wallet: WalletApp, dappPub: Data, shared: Data, sessionToken: String) = try lock.withLock {
            guard let meta = activeSessionMeta,
                  let wallet = meta.wallet,
                  let dappPub = try? Base58.decode(meta.dappEncryptionPublicKeyB58),
                  let bundle = loadSecretBundle(),
                  let shared = Data(base64Encoded: bundle.sharedSecretB64)
            else {
                throw SignWalletError.notConnected
            }
            return (wallet, dappPub, shared, bundle.sessionToken)
        }
        let wireBytes: Data
        do {
            wireBytes = try ByteCodec.decodeCanonicalBase64(transaction.wireB64)
        } catch {
            throw SignWalletError.failed("Could not encode transaction bytes for wallet hand-off.")
        }
        let dummyId = String(repeating: "0", count: 32)
        let dummyNonce = Data(repeating: 0x01, count: WalletBoxCrypto.nonceBytes)
        do {
            _ = try WalletDeeplinkProtocol.buildSignTransactionURL(
                wallet: state.wallet,
                dappEncryptionPublicKey: state.dappPub,
                sharedSecret: state.shared,
                session: state.sessionToken,
                unsignedTransactionBytes: wireBytes,
                requestId: dummyId,
                nonce: dummyNonce,
                limits: limits
            )
        } catch let protoErr as WalletProtocolError {
            if case .payloadTooLarge(_, let urlLength, let limit) = protoErr {
                throw SignWalletError.payloadTooLarge(byteLength: urlLength, limit: limit)
            }
            throw SignWalletError.failed(protoErr.localizedDescription)
        }
    }

    /// Requests a single sign-only signature (`signTransaction`) from the connected wallet.
    /// Never calls `signAndSendTransaction`, refuses oversized payloads before opening the wallet,
    /// and verifies returned bytes with `SignedTransactionVerifier.verify` before returning.
    public func signTransaction(_ transaction: UnsignedTransaction) async throws -> SignWalletResult {
        let sessionState: (
            wallet: WalletApp,
            memberKey: String,
            dappPub: Data,
            dappPubB58: String,
            shared: Data,
            sessionToken: String
        ) = try lock.withLock {
            guard pendingSignWaiter == nil, pendingAlert == nil else {
                throw SignWalletError.sessionBusy
            }
            guard let meta = activeSessionMeta,
                  let wallet = meta.wallet,
                  let dappPub = try? Base58.decode(meta.dappEncryptionPublicKeyB58),
                  let bundle = loadSecretBundle(),
                  let shared = Data(base64Encoded: bundle.sharedSecretB64)
            else {
                throw SignWalletError.notConnected
            }
            return (wallet, meta.publicKey, dappPub, meta.dappEncryptionPublicKeyB58, shared, bundle.sessionToken)
        }

        let wireBytes: Data
        do {
            wireBytes = try ByteCodec.decodeCanonicalBase64(transaction.wireB64)
        } catch {
            throw SignWalletError.failed("Could not encode transaction bytes for wallet hand-off.")
        }

        let requestId: String
        let built: (url: URL, nonce: Data)
        do {
            requestId = try WalletDeeplinkProtocol.generateRequestId()
            built = try WalletDeeplinkProtocol.buildSignTransactionURL(
                wallet: sessionState.wallet,
                dappEncryptionPublicKey: sessionState.dappPub,
                sharedSecret: sessionState.shared,
                session: sessionState.sessionToken,
                unsignedTransactionBytes: wireBytes,
                requestId: requestId,
                limits: limits
            )
        } catch let protoErr as WalletProtocolError {
            if case .payloadTooLarge(_, let urlLength, let limit) = protoErr {
                throw SignWalletError.payloadTooLarge(byteLength: urlLength, limit: limit)
            }
            throw SignWalletError.failed(protoErr.localizedDescription)
        }

        let now = nowProvider()
        let pending = PendingWalletRequest(
            requestId: requestId,
            wallet: sessionState.wallet,
            action: .sign,
            createdAtMs: now,
            expiresAtMs: now + requestTTLMs,
            dappEncryptionPublicKeyB58: sessionState.dappPubB58,
            requestNonceB58: Base58.encode(built.nonce),
            expectedMemberKey: sessionState.memberKey,
            unsignedTransaction: PersistedUnsignedTransaction(from: transaction)
        )

        do {
            try persistPendingRequestReplacingAnyPrevious(pending)
        } catch {
            throw SignWalletError.failed("Could not save pending wallet request before opening \(sessionState.wallet.displayName).")
        }

        return try await withCheckedThrowingContinuation { continuation in
            lock.withLock {
                pendingSignWaiter = (requestId, continuation)
            }
            Task { @MainActor in
                let opened = await urlOpener.open(built.url)
                if !opened {
                    self.failOpenRequest(
                        requestId: requestId,
                        signError: .failed("Could not open \(sessionState.wallet.displayName).")
                    )
                }
            }
        }
    }

    // MARK: - Redirect Handling (Warm & Cold Start)

    /// Handles an incoming URL callback (`opensquadron://wallet/<wallet>/<action>/<requestId>?...`).
    ///
    /// - Ignores non-wallet URLs (`.notWalletRedirect`).
    /// - Ignores redirects matching no outstanding request or already-consumed request IDs (`.ignored`).
    /// - Rejects expired redirects cleanly (`.expired`).
    /// - Verifies NaCl box authentication and Ed25519 signatures before returning or persisting results.
    @discardableResult
    public func handleRedirect(_ url: URL) -> WalletRedirectDisposition {
        guard let route = WalletDeeplinkProtocol.parseRedirectRoute(url) else {
            return .notWalletRedirect
        }

        let now = nowProvider()

        if route.action == .alerts {
            return handleAlertRedirect(url, route: route, now: now)
        }

        // Atomically validate against outstanding request + replay log and consume requestId.
        let claim: (request: PendingWalletRequest, wasExpired: Bool)? = lock.withLock {
            var snapshot = metadataStore.load()
            if snapshot.consumedRequestIds.contains(route.requestId) {
                return nil
            }
            guard let pending = snapshot.pendingRequest,
                  pending.requestId == route.requestId,
                  pending.wallet == route.wallet,
                  pending.action == route.action
            else {
                return nil
            }
            snapshot.pendingRequest = nil
            snapshot.consumedRequestIds.append(route.requestId)
            if snapshot.consumedRequestIds.count > Self.maxConsumedIds {
                snapshot.consumedRequestIds.removeFirst(snapshot.consumedRequestIds.count - Self.maxConsumedIds)
            }
            try? metadataStore.save(snapshot)
            return (pending, now > pending.expiresAtMs)
        }

        guard let claim else {
            return .ignored
        }

        let pending = claim.request
        if claim.wasExpired {
            secretStore.delete(forAccount: Self.pendingConnectSecretAccount(pending.requestId))
            deliverFailure(
                pending: pending,
                wallet: route.wallet,
                connectError: .refused(route.wallet),
                signError: .failed("The wallet request expired. Try again."),
                message: "The wallet request expired. Try again.",
                wasDeclined: false,
                wasExpired: true,
                now: now
            )
            return .expired
        }

        switch route.action {
        case .alerts:
            return .ignored // Member authentication never consumes a persisted transaction request.
        case .connect:
            return handleConnectRedirect(url: url, wallet: route.wallet, pending: pending, now: now)
        case .sign:
            return handleSignRedirect(url: url, wallet: route.wallet, pending: pending, now: now)
        case .disconnect:
            return handleDisconnectRedirect(url: url, wallet: route.wallet, pending: pending, now: now)
        }
    }

    /// Cancels any active waiting connect/sign continuation (for example when the user taps Back).
    public func cancelPendingRequest() {
        cancelAlert()
        let (connectWaiter, signWaiter, pendingId): (
            (String, WalletApp, CheckedContinuation<WalletSession, Error>)?,
            (String, CheckedContinuation<SignWalletResult, Error>)?,
            String?
        ) = lock.withLock {
            var snapshot = metadataStore.load()
            let id = snapshot.pendingRequest?.requestId
            if let id {
                snapshot.pendingRequest = nil
                snapshot.consumedRequestIds.append(id)
                if snapshot.consumedRequestIds.count > Self.maxConsumedIds {
                    snapshot.consumedRequestIds.removeFirst(snapshot.consumedRequestIds.count - Self.maxConsumedIds)
                }
                try? metadataStore.save(snapshot)
            }
            let c = pendingConnectWaiter
            let s = pendingSignWaiter
            pendingConnectWaiter = nil
            pendingSignWaiter = nil
            return (c, s, id)
        }
        if let pendingId {
            secretStore.delete(forAccount: Self.pendingConnectSecretAccount(pendingId))
        }
        if let connectWaiter {
            connectWaiter.2.resume(throwing: WalletConnectionError.refused(connectWaiter.1))
        }
        if let signWaiter {
            signWaiter.1.resume(throwing: SignWalletError.declined)
        }
    }

    // MARK: - Private Redirect Handlers

    private func handleConnectRedirect(
        url: URL,
        wallet: WalletApp,
        pending: PendingWalletRequest,
        now: Int64
    ) -> WalletRedirectDisposition {
        let secretAccount = Self.pendingConnectSecretAccount(pending.requestId)
        defer { secretStore.delete(forAccount: secretAccount) }

        guard let dappSecret = secretStore.load(forAccount: secretAccount) else {
            let msg = "Could not load encryption key for pending wallet connection."
            deliverFailure(
                pending: pending,
                wallet: wallet,
                connectError: .unavailable(wallet),
                signError: .failed(msg),
                message: msg,
                wasDeclined: false,
                wasExpired: false,
                now: now
            )
            return .handledFailure(.connect, msg)
        }

        do {
            let payload = try WalletDeeplinkProtocol.parseConnectRedirect(
                url: url,
                wallet: wallet,
                dappSecretKey: dappSecret
            )
            let meta = WalletDeeplinkSessionMetadata(
                wallet: wallet,
                publicKey: payload.publicKey,
                dappEncryptionPublicKeyB58: pending.dappEncryptionPublicKeyB58,
                walletEncryptionPublicKeyB58: Base58.encode(payload.walletEncryptionPublicKey),
                connectedAtMs: now
            )
            let bundle = WalletSessionSecretBundle(
                dappSecretKeyB64: dappSecret.base64EncodedString(),
                sharedSecretB64: payload.sharedSecret.base64EncodedString(),
                sessionToken: payload.session
            )
            let encodedBundle = try JSONEncoder().encode(bundle)
            try secretStore.save(encodedBundle, forAccount: Self.activeSessionSecretAccount)

            let session = WalletSession(wallet: wallet, publicKey: payload.publicKey)
            let waiter: CheckedContinuation<WalletSession, Error>? = lock.withLock {
                activeSessionMeta = meta
                var snapshot = metadataStore.load()
                snapshot.activeSession = meta
                let matched = pendingConnectWaiter?.requestId == pending.requestId ? pendingConnectWaiter?.continuation : nil
                if matched != nil {
                    pendingConnectWaiter = nil
                    snapshot.coldStartCompletion = nil
                } else {
                    snapshot.coldStartCompletion = .connected(
                        walletRawValue: wallet.rawValue,
                        publicKey: payload.publicKey,
                        completedAtMs: now
                    )
                }
                try? metadataStore.save(snapshot)
                return matched
            }
            notifySessionObservers(session)
            waiter?.resume(returning: session)
            return .handledSuccess(.connect)
        } catch let protoErr as WalletProtocolError {
            let declined: Bool
            let connErr: WalletConnectionError
            if case .walletReturnedError(let code, _) = protoErr, code == .userRejected {
                declined = true
                connErr = .refused(wallet)
            } else {
                declined = false
                connErr = .refused(wallet)
            }
            let msg = protoErr.localizedDescription
            deliverFailure(
                pending: pending,
                wallet: wallet,
                connectError: connErr,
                signError: .failed(msg),
                message: msg,
                wasDeclined: declined,
                wasExpired: false,
                now: now
            )
            return .handledFailure(.connect, msg)
        } catch {
            let msg = error.localizedDescription
            deliverFailure(
                pending: pending,
                wallet: wallet,
                connectError: .unavailable(wallet),
                signError: .failed(msg),
                message: msg,
                wasDeclined: false,
                wasExpired: false,
                now: now
            )
            return .handledFailure(.connect, msg)
        }
    }

    private func handleSignRedirect(
        url: URL,
        wallet: WalletApp,
        pending: PendingWalletRequest,
        now: Int64
    ) -> WalletRedirectDisposition {
        guard let unsigned = pending.unsignedTransaction?.toUnsignedTransaction(),
              let expectedMemberKey = pending.expectedMemberKey,
              let requestNonceB58 = pending.requestNonceB58,
              let requestNonce = try? Base58.decode(requestNonceB58),
              let bundle = loadSecretBundle(),
              let sharedSecret = Data(base64Encoded: bundle.sharedSecretB64)
        else {
            let msg = "Missing session or transaction context for wallet return."
            deliverFailure(
                pending: pending,
                wallet: wallet,
                connectError: .unavailable(wallet),
                signError: .invalidReturn(msg),
                message: msg,
                wasDeclined: false,
                wasExpired: false,
                now: now
            )
            return .handledFailure(.sign, msg)
        }

        do {
            let payload = try WalletDeeplinkProtocol.parseSignTransactionRedirect(
                url: url,
                sharedSecret: sharedSecret,
                requestNonce: requestNonce
            )
            let candidate = SignWalletResult(
                signedTransactionB64: payload.signedTransactionBytes.base64EncodedString(),
                signature: nil
            )
            // Cryptographically verify returned wire bytes against the exact cleared message and
            // connected member key (Ed25519 via CryptoKit) before returning or persisting.
            let verifiedSig = try SignedTransactionVerifier.verify(
                unsigned: unsigned,
                returned: candidate,
                expectedMemberKey: expectedMemberKey
            )
            let verifiedResult = SignWalletResult(
                signedTransactionB64: candidate.signedTransactionB64,
                signature: verifiedSig
            )

            let waiter: CheckedContinuation<SignWalletResult, Error>? = lock.withLock {
                let matched = pendingSignWaiter?.requestId == pending.requestId ? pendingSignWaiter?.continuation : nil
                if matched != nil {
                    pendingSignWaiter = nil
                } else {
                    var snapshot = metadataStore.load()
                    snapshot.coldStartCompletion = .signed(
                        requestId: pending.requestId,
                        walletRawValue: wallet.rawValue,
                        memberKey: expectedMemberKey,
                        signedTransactionB64: verifiedResult.signedTransactionB64,
                        signature: verifiedSig,
                        completedAtMs: now
                    )
                    try? metadataStore.save(snapshot)
                }
                return matched
            }
            waiter?.resume(returning: verifiedResult)
            return .handledSuccess(.sign)
        } catch let protoErr as WalletProtocolError {
            let signErr: SignWalletError
            var declined = false
            if case .walletReturnedError(let code, _) = protoErr {
                switch code {
                case .userRejected:
                    declined = true
                    signErr = .declined
                case .unauthorized:
                    clearLocalSession()
                    signErr = .failed(protoErr.localizedDescription)
                default:
                    signErr = .failed(protoErr.localizedDescription)
                }
            } else {
                signErr = .invalidReturn(protoErr.localizedDescription)
            }
            let msg = signErr.localizedDescription
            deliverFailure(
                pending: pending,
                wallet: wallet,
                connectError: .refused(wallet),
                signError: signErr,
                message: msg,
                wasDeclined: declined,
                wasExpired: false,
                now: now
            )
            return .handledFailure(.sign, msg)
        } catch let walletErr as SignWalletError {
            let msg = walletErr.localizedDescription
            deliverFailure(
                pending: pending,
                wallet: wallet,
                connectError: .refused(wallet),
                signError: walletErr,
                message: msg,
                wasDeclined: walletErr == .declined,
                wasExpired: false,
                now: now
            )
            return .handledFailure(.sign, msg)
        } catch {
            let msg = error.localizedDescription
            deliverFailure(
                pending: pending,
                wallet: wallet,
                connectError: .refused(wallet),
                signError: .invalidReturn(msg),
                message: msg,
                wasDeclined: false,
                wasExpired: false,
                now: now
            )
            return .handledFailure(.sign, msg)
        }
    }

    private func handleDisconnectRedirect(
        url: URL,
        wallet: WalletApp,
        pending: PendingWalletRequest,
        now: Int64
    ) -> WalletRedirectDisposition {
        do {
            try WalletDeeplinkProtocol.parseDisconnectRedirect(url: url)
            let waiter: CheckedContinuation<Void, Never>? = lock.withLock {
                let matched = pendingDisconnectWaiter?.requestId == pending.requestId ? pendingDisconnectWaiter?.continuation : nil
                if matched != nil {
                    pendingDisconnectWaiter = nil
                } else {
                    var snapshot = metadataStore.load()
                    snapshot.coldStartCompletion = .disconnected(walletRawValue: wallet.rawValue, completedAtMs: now)
                    try? metadataStore.save(snapshot)
                }
                return matched
            }
            waiter?.resume()
            return .handledSuccess(.disconnect)
        } catch {
            let msg = error.localizedDescription
            let waiter: CheckedContinuation<Void, Never>? = lock.withLock {
                let matched = pendingDisconnectWaiter?.requestId == pending.requestId ? pendingDisconnectWaiter?.continuation : nil
                if matched != nil {
                    pendingDisconnectWaiter = nil
                } else {
                    var snapshot = metadataStore.load()
                    snapshot.coldStartCompletion = .failed(
                        requestId: pending.requestId,
                        walletRawValue: wallet.rawValue,
                        action: .disconnect,
                        message: msg,
                        wasDeclined: false,
                        wasExpired: false,
                        completedAtMs: now
                    )
                    try? metadataStore.save(snapshot)
                }
                return matched
            }
            waiter?.resume()
            return .handledFailure(.disconnect, msg)
        }
    }

    // MARK: - Persistence & Observer Helpers

    private func persistPendingRequestReplacingAnyPrevious(_ next: PendingWalletRequest) throws {
        var oldConnectId: String?
        try lock.withLock {
            guard pendingAlert == nil else { throw MemberAlertProofError.busy }
            var snapshot = metadataStore.load()
            if let existing = snapshot.pendingRequest {
                if existing.action == .connect {
                    oldConnectId = existing.requestId
                }
                snapshot.consumedRequestIds.append(existing.requestId)
                if snapshot.consumedRequestIds.count > Self.maxConsumedIds {
                    snapshot.consumedRequestIds.removeFirst(snapshot.consumedRequestIds.count - Self.maxConsumedIds)
                }
            }
            snapshot.pendingRequest = next
            snapshot.coldStartCompletion = nil
            try metadataStore.save(snapshot)
        }
        if let oldConnectId {
            secretStore.delete(forAccount: Self.pendingConnectSecretAccount(oldConnectId))
        }
    }

    private func failOpenRequest(
        requestId: String,
        connectError: WalletConnectionError? = nil,
        signError: SignWalletError? = nil
    ) {
        let (cWaiter, sWaiter): (
            CheckedContinuation<WalletSession, Error>?,
            CheckedContinuation<SignWalletResult, Error>?
        ) = lock.withLock {
            var snapshot = metadataStore.load()
            if snapshot.pendingRequest?.requestId == requestId {
                snapshot.pendingRequest = nil
                try? metadataStore.save(snapshot)
            }
            var c: CheckedContinuation<WalletSession, Error>?
            if pendingConnectWaiter?.requestId == requestId {
                c = pendingConnectWaiter?.continuation
                pendingConnectWaiter = nil
            }
            var s: CheckedContinuation<SignWalletResult, Error>?
            if pendingSignWaiter?.requestId == requestId {
                s = pendingSignWaiter?.continuation
                pendingSignWaiter = nil
            }
            return (c, s)
        }
        secretStore.delete(forAccount: Self.pendingConnectSecretAccount(requestId))
        if let cWaiter, let connectError {
            cWaiter.resume(throwing: connectError)
        }
        if let sWaiter, let signError {
            sWaiter.resume(throwing: signError)
        }
    }

    private func deliverFailure(
        pending: PendingWalletRequest,
        wallet: WalletApp,
        connectError: WalletConnectionError,
        signError: SignWalletError,
        message: String,
        wasDeclined: Bool,
        wasExpired: Bool,
        now: Int64
    ) {
        let (cWaiter, sWaiter): (
            CheckedContinuation<WalletSession, Error>?,
            CheckedContinuation<SignWalletResult, Error>?
        ) = lock.withLock {
            var c: CheckedContinuation<WalletSession, Error>?
            var s: CheckedContinuation<SignWalletResult, Error>?
            switch pending.action {
            case .alerts:
                break
            case .connect:
                if pendingConnectWaiter?.requestId == pending.requestId {
                    c = pendingConnectWaiter?.continuation
                    pendingConnectWaiter = nil
                }
            case .sign:
                if pendingSignWaiter?.requestId == pending.requestId {
                    s = pendingSignWaiter?.continuation
                    pendingSignWaiter = nil
                }
            case .disconnect:
                break
            }
            if c == nil && s == nil {
                var snapshot = metadataStore.load()
                snapshot.coldStartCompletion = .failed(
                    requestId: pending.requestId,
                    walletRawValue: wallet.rawValue,
                    action: pending.action,
                    message: message,
                    wasDeclined: wasDeclined,
                    wasExpired: wasExpired,
                    completedAtMs: now
                )
                try? metadataStore.save(snapshot)
            }
            return (c, s)
        }
        cWaiter?.resume(throwing: connectError)
        sWaiter?.resume(throwing: signError)
    }

    private func clearLocalSession() {
        cancelAlert()
        lock.withLock {
            activeSessionMeta = nil
            var snapshot = metadataStore.load()
            snapshot.activeSession = nil
            try? metadataStore.save(snapshot)
        }
        secretStore.delete(forAccount: Self.activeSessionSecretAccount)
        notifySessionObservers(nil)
    }

    private func notifySessionObservers(_ session: WalletSession?) {
        let observers = lock.withLock { Array(sessionObservers.values) }
        for observer in observers {
            observer(session)
        }
    }

    // MARK: - Member confirmation

    /// The message, proof and continuation are memory-only. A cold callback cannot
    /// revive an old opt-in or consume a pending transaction.
    private struct AlertRoundTrip {
        let id: String
        let wallet: WalletApp
        let session: WalletDeeplinkSessionMetadata
        let proof: MemberAlertSignIn
        let outboundNonce: Data
        let expiresAt: Int64
        let continuation: CheckedContinuation<String, Error>
        let expiry: Task<Void, Never>
    }

    func signMemberAlert(_ proof: MemberAlertSignIn) async throws -> String {
        guard proof.purpose == .alerts else { throw MemberAlertProofError.invalid }
        return try await confirmMemberSignIn(proof)
    }

    func signAgentReview(_ proof: MemberAlertSignIn) async throws -> String {
        guard proof.purpose == .advisory else { throw MemberAlertProofError.invalid }
        return try await confirmMemberSignIn(proof)
    }

    private func confirmMemberSignIn(_ proof: MemberAlertSignIn) async throws -> String {
        guard cluster == .mainnetBeta, appURL.absoluteString == MemberAlertSignIn.appOrigin
        else { throw MemberAlertProofError.invalid }
        let id = try WalletDeeplinkProtocol.generateRequestId()
        return try await withTaskCancellationHandler(operation: {
            try await withCheckedThrowingContinuation { continuation in
                do {
                    let url = try lock.withLock { () throws -> URL in
                        let now = nowProvider()
                        guard !Task.isCancelled else { throw MemberAlertProofError.cancelled }
                        guard proof.canSign(now: now) else { throw MemberAlertProofError.expired }
                        guard pendingAlert == nil, pendingConnectWaiter == nil, pendingSignWaiter == nil,
                              (metadataStore.load().pendingRequest?.expiresAtMs ?? 0) <= now
                        else { throw MemberAlertProofError.busy }
                        usedAlertNonces = usedAlertNonces.filter { $0.value > now }
                        guard usedAlertNonces[proof.nonce] == nil, let meta = activeSessionMeta,
                              meta.publicKey == proof.address, let wallet = meta.wallet,
                              let key = try? Base58.decode(meta.dappEncryptionPublicKeyB58),
                              let bundle = loadSecretBundle(), let shared = Data(base64Encoded: bundle.sharedSecretB64)
                        else { throw MemberAlertProofError.invalid }
                        let built = try WalletDeeplinkProtocol.buildMemberAlertURL(
                            proof: proof, wallet: wallet, dappPublicKey: key, sharedSecret: shared,
                            session: bundle.sessionToken, requestId: id, limits: limits
                        )
                        usedAlertNonces[proof.nonce] = proof.expiresAt
                        let wait = min(max(requestTTLMs, 1), proof.issuedAt + 300_000 - now)
                        let expiry = Task { [weak self] in
                            do { try await Task.sleep(nanoseconds: UInt64(wait) * 1_000_000) }
                            catch { return }
                            self?.cancelAlert(id: id, reason: .expired)
                        }
                        pendingAlert = AlertRoundTrip(
                            id: id, wallet: wallet, session: meta, proof: proof, outboundNonce: built.nonce,
                            expiresAt: now + wait, continuation: continuation, expiry: expiry
                        )
                        return built.url
                    }
                    Task { @MainActor in
                        guard self.lock.withLock({ self.pendingAlert?.id == id }) else { return }
                        if !(await self.urlOpener.open(url)) {
                            self.cancelAlert(id: id, reason: .unavailable)
                        }
                    }
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }, onCancel: { self.cancelAlert(id: id) })
    }

    private func cancelAlert(id: String? = nil, reason: MemberAlertProofError = .cancelled) {
        let trip = lock.withLock { () -> AlertRoundTrip? in
            guard let trip = pendingAlert, id == nil || trip.id == id else { return nil }
            pendingAlert = nil
            return trip
        }
        trip?.expiry.cancel()
        trip?.continuation.resume(throwing: reason)
    }

    private func handleAlertRedirect(_ url: URL, route: WalletRedirectRoute, now: Int64) -> WalletRedirectDisposition {
        let pending = lock.withLock { () -> AlertRoundTrip? in
            guard let trip = pendingAlert, trip.id == route.requestId, trip.wallet == route.wallet else { return nil }
            pendingAlert = nil
            return trip
        }
        guard let trip = pending else { return .ignored }
        trip.expiry.cancel()
        guard now < trip.expiresAt, trip.proof.canSign(now: now) else {
            trip.continuation.resume(throwing: MemberAlertProofError.expired)
            return .expired
        }
        guard let bundle = loadSecretBundle(), let key = Data(base64Encoded: bundle.sharedSecretB64),
              let signature = try? WalletDeeplinkProtocol.memberAlertSignature(
                url: url, proof: trip.proof, sharedSecret: key, outboundNonce: trip.outboundNonce
              ), lock.withLock({ activeSessionMeta == trip.session })
        else {
            trip.continuation.resume(throwing: MemberAlertProofError.invalid)
            return .handledFailure(.alerts, "Sign-in could not be verified. Review the request and try again.")
        }
        trip.continuation.resume(returning: signature)
        return .handledSuccess(.alerts)
    }

    private func loadSecretBundle() -> WalletSessionSecretBundle? {
        guard let raw = secretStore.load(forAccount: Self.activeSessionSecretAccount),
              let bundle = try? JSONDecoder().decode(WalletSessionSecretBundle.self, from: raw)
        else {
            return nil
        }
        return bundle
    }

    private static func restoreValidatedSession(
        metadataStore: any WalletMetadataStoring,
        secretStore: any WalletSecretStoring
    ) -> WalletDeeplinkSessionMetadata? {
        let snapshot = metadataStore.load()
        guard let meta = snapshot.activeSession,
              meta.wallet != nil,
              (try? Base58.decodePublicKey(meta.publicKey)) != nil,
              let raw = secretStore.load(forAccount: activeSessionSecretAccount),
              let bundle = try? JSONDecoder().decode(WalletSessionSecretBundle.self, from: raw),
              !bundle.sessionToken.isEmpty,
              let shared = Data(base64Encoded: bundle.sharedSecretB64),
              shared.count == WalletBoxCrypto.sharedSecretBytes
        else {
            return nil
        }
        return meta
    }
}
