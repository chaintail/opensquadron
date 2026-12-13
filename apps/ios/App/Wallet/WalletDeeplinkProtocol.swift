import ChainCore
import Foundation

/// Solana cluster names accepted by Phantom and Solflare `connect` deeplinks.
/// - Phantom: https://docs.phantom.com/phantom-deeplinks/provider-methods/connect (`cluster`: `mainnet-beta`, `testnet`, `devnet`)
/// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/provider-methods/connect (`cluster`: `mainnet-beta`, `testnet`, `devnet`)
public enum WalletDeeplinkCluster: String, Codable, Equatable, Sendable {
    case mainnetBeta = "mainnet-beta"
    case testnet = "testnet"
    case devnet = "devnet"
}

/// Per-wallet deeplink request size configuration.
///
/// Task O-19a (measuring the maximum transaction size accepted by Phantom and Solflare on a real
/// iPhone) has not been run yet. Each wallet reads a single configurable URL-length limit whose
/// conservative default (`2048` characters) is derived from the standard 2,048-character safe
/// cross-client / HTTP universal-link URL ceiling (RFC 9110 §4.1 recommends >= 8,000 octets for
/// servers, while 2,048 characters is the conservative interoperability ceiling across mobile
/// browsers, proxies, and iOS universal-link/custom-scheme handoffs).
///
/// With double Base58 encoding (`payload = base58(box(json({transaction: base58(tx), session})))`)
/// plus ~320 chars of base URL and query parameters, a 2,048-character URL accommodates ~550-byte
/// wire transactions (including Squads v4 approve/reject/cancel votes and compact executes) while
/// routing larger transactions cleanly to the web app without opening the wallet.
public struct WalletDeeplinkLimits: Equatable, Sendable {
    /// Conservative safe universal-link / deeplink URL ceiling in ASCII characters (RFC 9110 §4.1
    /// / cross-client 2,048-character safe URL threshold; pending O-19a on-device measurement).
    public static let defaultMaxURLCharacters: Int = 2048

    /// Single configured request URL character limit for Phantom.
    public let phantomMaxURLCharacters: Int
    /// Single configured request URL character limit for Solflare.
    public let solflareMaxURLCharacters: Int

    public init(
        phantomMaxURLCharacters: Int = WalletDeeplinkLimits.defaultMaxURLCharacters,
        solflareMaxURLCharacters: Int = WalletDeeplinkLimits.defaultMaxURLCharacters
    ) {
        self.phantomMaxURLCharacters = phantomMaxURLCharacters
        self.solflareMaxURLCharacters = solflareMaxURLCharacters
    }

    public static let `default` = WalletDeeplinkLimits()

    /// Returns the single configured encoded-request URL character limit for `wallet`.
    public func maxURLCharacters(for wallet: WalletApp) -> Int {
        switch wallet {
        case .phantom: return phantomMaxURLCharacters
        case .solflare: return solflareMaxURLCharacters
        }
    }
}

/// Deeplink provider action supported by OpenSquadron on iOS.
///
/// Strictly sign-only: `signAndSendTransaction` and `signAllTransactions` are intentionally absent
/// so every approval, rejection, cancellation, and execution returns signed bytes to the device
/// for local Ed25519 and message-equality verification before broadcast.
public enum WalletDeeplinkAction: String, Codable, Equatable, Sendable {
    case connect
    case sign
    case alerts
    case disconnect
}

/// EIP-1193 / EIP-1474 error codes returned via `errorCode` and `errorMessage` query parameters.
/// - Phantom: https://docs.phantom.com/solana/errors
/// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/limitations#errors
public enum WalletDeeplinkErrorCode: Equatable, Sendable {
    /// `4900` — Wallet could not connect to the network.
    case disconnected
    /// `4100` — Requested method and/or account has not been authorized by the user.
    case unauthorized
    /// `4001` — The user rejected the request inside the wallet.
    case userRejected
    /// `-32000` — Missing or invalid parameters.
    case invalidInput
    /// `-32002` — Requested resource not available (another approval prompt is already open).
    case resourceUnavailable
    /// `-32003` — Wallet does not recognize a valid transaction.
    case transactionRejected
    /// `-32601` — Wallet does not recognize the requested method.
    case methodNotFound
    /// `-32603` — Internal error inside the wallet.
    case internalError
    /// Unrecognized numeric error code returned by the wallet.
    case other(Int)

    public init(rawCode: Int) {
        switch rawCode {
        case 4900: self = .disconnected
        case 4100: self = .unauthorized
        case 4001: self = .userRejected
        case -32000: self = .invalidInput
        case -32002: self = .resourceUnavailable
        case -32003: self = .transactionRejected
        case -32601: self = .methodNotFound
        case -32603: self = .internalError
        default: self = .other(rawCode)
        }
    }

    public var rawCode: Int {
        switch self {
        case .disconnected: return 4900
        case .unauthorized: return 4100
        case .userRejected: return 4001
        case .invalidInput: return -32000
        case .resourceUnavailable: return -32002
        case .transactionRejected: return -32003
        case .methodNotFound: return -32601
        case .internalError: return -32603
        case .other(let value): return value
        }
    }

    public var userFacingMessage: String {
        switch self {
        case .disconnected:
            return "The wallet could not connect to the network."
        case .unauthorized:
            return "The wallet session is no longer authorized. Reconnect your wallet."
        case .userRejected:
            return "The wallet closed before signing."
        case .invalidInput:
            return "The wallet rejected the request parameters."
        case .resourceUnavailable:
            return "Finish the open prompt in your wallet first."
        case .transactionRejected:
            return "The wallet rejected this transaction."
        case .methodNotFound:
            return "The wallet does not support this request."
        case .internalError:
            return "The wallet reported an internal error."
        case .other(let code):
            return "The wallet returned error \(code)."
        }
    }
}

/// Errors thrown while building or parsing wallet deeplink URLs and payloads.
public enum WalletProtocolError: Error, Equatable, LocalizedError, Sendable {
    case invalidBaseURL
    case invalidAppURL
    case invalidRequestId
    case payloadTooLarge(wallet: WalletApp, urlLength: Int, limit: Int)
    case walletReturnedError(code: WalletDeeplinkErrorCode, message: String?)
    case missingParameter(String)
    case duplicateParameter(String)
    case unexpectedParameter(String)
    case invalidEncoding(String)
    case nonceReplayed
    case decryptionFailed
    case invalidPayload(String)

    public var errorDescription: String? {
        switch self {
        case .invalidBaseURL:
            return "Could not build the wallet link."
        case .invalidAppURL:
            return "Invalid application origin URL."
        case .invalidRequestId:
            return "Invalid wallet request identifier."
        case .payloadTooLarge(let wallet, let urlLength, let limit):
            return "The encrypted \(wallet.displayName) link is \(urlLength) bytes. The limit is \(limit) bytes. Nothing was sent."
        case .walletReturnedError(let code, let message):
            if let message, !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, code != .userRejected {
                return "\(code.userFacingMessage) (\(message))"
            }
            return code.userFacingMessage
        case .missingParameter(let name):
            return "Wallet return is missing \(name)."
        case .duplicateParameter(let name):
            return "Wallet return contains duplicate \(name)."
        case .unexpectedParameter(let name):
            return "Wallet return contains unexpected \(name)."
        case .invalidEncoding(let detail), .invalidPayload(let detail):
            return detail
        case .nonceReplayed:
            return "Wallet return reused the outbound request nonce."
        case .decryptionFailed:
            return "Could not authenticate and decrypt the wallet return."
        }
    }
}

/// Parsed redirect header identifying the wallet, action, and one-time request ID.
public struct WalletRedirectRoute: Equatable, Sendable {
    public let wallet: WalletApp
    public let action: WalletDeeplinkAction
    public let requestId: String

    public init(wallet: WalletApp, action: WalletDeeplinkAction, requestId: String) {
        self.wallet = wallet
        self.action = action
        self.requestId = requestId
    }
}

/// Decrypted result of a Phantom or Solflare `connect` redirect.
public struct WalletConnectPayload: Equatable, Sendable {
    public let walletEncryptionPublicKey: Data
    public let sharedSecret: Data
    public let publicKey: String
    public let session: String

    public init(
        walletEncryptionPublicKey: Data,
        sharedSecret: Data,
        publicKey: String,
        session: String
    ) {
        self.walletEncryptionPublicKey = walletEncryptionPublicKey
        self.sharedSecret = sharedSecret
        self.publicKey = publicKey
        self.session = session
    }
}

/// Decrypted result of a Phantom or Solflare `signTransaction` redirect.
public struct WalletSignTransactionPayload: Equatable, Sendable {
    public let signedTransactionBytes: Data
    public let responseNonce: Data

    public init(signedTransactionBytes: Data, responseNonce: Data) {
        self.signedTransactionBytes = signedTransactionBytes
        self.responseNonce = responseNonce
    }
}

/// Wire protocol constants, URL builders, and response parsers for Phantom and Solflare deeplinks.
public enum WalletDeeplinkProtocol {
    /// App custom URL scheme registered in `apps/ios/project.yml` (`CFBundleURLTypes`, app id `com.opensquadron.app`).
    /// - Phantom redirect docs: https://docs.phantom.com/phantom-deeplinks/specifying-redirects
    /// - Solflare redirect docs: https://docs.solflare.com/solflare/technical/deeplinks/specifying-redirects
    public static let redirectScheme = "opensquadron"
    public static let redirectHost = "wallet"

    // MARK: - Query parameter names (cited directly from official documentation)

    /// `app_url` (required on `connect`): application origin URL, URL-encoded.
    /// - Phantom: https://docs.phantom.com/phantom-deeplinks/provider-methods/connect
    /// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/provider-methods/connect
    public static let paramAppURL = "app_url"

    /// `dapp_encryption_public_key` (required on `connect`, `signTransaction`, `disconnect`):
    /// Base58-encoded 32-byte X25519 public key generated by OpenSquadron.
    /// - Phantom: https://docs.phantom.com/phantom-deeplinks/encryption
    /// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/encryption
    public static let paramDappEncryptionPublicKey = "dapp_encryption_public_key"

    /// `redirect_link` (required on all methods): URL-encoded return URI (`opensquadron://wallet/...`).
    /// - Phantom: https://docs.phantom.com/phantom-deeplinks/specifying-redirects
    /// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/specifying-redirects
    public static let paramRedirectLink = "redirect_link"

    /// `cluster` (optional on `connect`, defaults to `mainnet-beta`): `mainnet-beta` | `testnet` | `devnet`.
    /// - Phantom: https://docs.phantom.com/phantom-deeplinks/provider-methods/connect
    /// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/provider-methods/connect
    public static let paramCluster = "cluster"

    /// `nonce` (required on `signTransaction`, `disconnect`, and encrypted returns): Base58-encoded 24-byte NaCl nonce.
    /// - Phantom: https://docs.phantom.com/phantom-deeplinks/provider-methods/signtransaction
    /// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/provider-methods/signtransaction
    public static let paramNonce = "nonce"

    /// `payload` (required on `signTransaction` and `disconnect` requests): Base58-encoded NaCl box ciphertext of UTF-8 JSON.
    /// - Phantom: https://docs.phantom.com/phantom-deeplinks/provider-methods/signtransaction
    /// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/provider-methods/signtransaction
    public static let paramPayload = "payload"

    /// `data` (returned on `connect` and `signTransaction` approvals): Base58-encoded NaCl box ciphertext of UTF-8 JSON.
    /// - Phantom: https://docs.phantom.com/phantom-deeplinks/provider-methods/connect
    /// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/provider-methods/connect
    public static let paramData = "data"

    /// `phantom_encryption_public_key` (returned on Phantom `connect` approval): Base58-encoded 32-byte X25519 key.
    /// - Phantom: https://docs.phantom.com/phantom-deeplinks/provider-methods/connect
    public static let paramPhantomEncryptionPublicKey = "phantom_encryption_public_key"

    /// `solflare_encryption_public_key` (returned on Solflare `connect` approval): Base58-encoded 32-byte X25519 key.
    /// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/provider-methods/connect
    public static let paramSolflareEncryptionPublicKey = "solflare_encryption_public_key"

    /// `errorCode` and `errorMessage` (returned on rejection or error across all methods).
    /// - Phantom: https://docs.phantom.com/solana/errors
    /// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/limitations#errors
    public static let paramErrorCode = "errorCode"
    public static let paramErrorMessage = "errorMessage"

    // MARK: - Encrypted JSON field names (cited directly from official documentation)

    /// `public_key` in decrypted `connect` `data` JSON: Base58-encoded user Solana public key.
    /// - Phantom: https://docs.phantom.com/phantom-deeplinks/provider-methods/connect
    /// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/provider-methods/connect
    public static let jsonPublicKey = "public_key"

    /// `session` in decrypted `connect` `data` JSON, `signTransaction` `payload` JSON, and `disconnect` `payload` JSON.
    /// - Phantom: https://docs.phantom.com/phantom-deeplinks/handling-sessions
    /// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/handling-sessions
    public static let jsonSession = "session"

    /// `transaction` in `signTransaction` request `payload` JSON and decrypted approval `data` JSON: Base58-encoded serialized transaction.
    /// - Phantom: https://docs.phantom.com/phantom-deeplinks/provider-methods/signtransaction
    /// - Solflare: https://docs.solflare.com/solflare/technical/deeplinks/provider-methods/signtransaction
    public static let jsonTransaction = "transaction"

    // MARK: - Universal Link Base URLs

    /// Official universal-link method base URLs.
    /// - Phantom (`https://phantom.com/ul/v1/<method>`): https://docs.phantom.com/phantom-deeplinks/deeplinks-ios-and-android
    /// - Solflare (`https://solflare.com/ul/v1/<method>`): https://docs.solflare.com/solflare/technical/deeplinks
    public static func baseURL(for wallet: WalletApp, method: WalletDeeplinkAction) -> URL {
        let methodPath: String
        switch method {
        case .connect:
            methodPath = "connect"
        case .sign:
            // Strictly signTransaction (sign-only). Never signAndSendTransaction.
            methodPath = "signTransaction"
        case .alerts:
            methodPath = "signMessage"
        case .disconnect:
            methodPath = "disconnect"
        }
        switch wallet {
        case .phantom:
            return URL(string: "https://phantom.com/ul/v1/\(methodPath)")!
        case .solflare:
            return URL(string: "https://solflare.com/ul/v1/\(methodPath)")!
        }
    }

    /// Wallet-specific peer encryption public key query parameter name on `connect` return.
    public static func peerEncryptionKeyParam(for wallet: WalletApp) -> String {
        switch wallet {
        case .phantom: return paramPhantomEncryptionPublicKey
        case .solflare: return paramSolflareEncryptionPublicKey
        }
    }

    /// Builds the app's custom-scheme callback URI: `opensquadron://wallet/<wallet>/<action>/<requestId>`.
    /// Placing the one-time `requestId` in the path (not the query) ensures wallet apps appending
    /// `?nonce=...&data=...` never collide with existing query delimiters.
    public static func redirectURL(
        wallet: WalletApp,
        action: WalletDeeplinkAction,
        requestId: String
    ) throws -> URL {
        guard isValidRequestId(requestId) else {
            throw WalletProtocolError.invalidRequestId
        }
        guard let url = URL(string: "\(redirectScheme)://\(redirectHost)/\(wallet.rawValue)/\(action.rawValue)/\(requestId)") else {
            throw WalletProtocolError.invalidRequestId
        }
        return url
    }

    /// Returns true when `url` targets `opensquadron://wallet/...`, regardless of whether the path
    /// or query matches an active request, so malformed or unmatched wallet callbacks never fall
    /// through to screen navigation.
    public static func isWalletRedirectURL(_ url: URL) -> Bool {
        url.scheme?.lowercased() == redirectScheme && url.host?.lowercased() == redirectHost
    }

    /// Parses an incoming URL into a `WalletRedirectRoute` if it targets `opensquadron://wallet/...`.
    /// Returns `nil` for non-wallet links so normal app navigation links keep working.
    public static func parseRedirectRoute(_ url: URL) -> WalletRedirectRoute? {
        guard isWalletRedirectURL(url) else {
            return nil
        }
        let segments = url.path.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard segments.count == 3,
              let wallet = WalletApp(rawValue: segments[0].lowercased()),
              let action = WalletDeeplinkAction(rawValue: segments[1].lowercased()),
              isValidRequestId(segments[2])
        else {
            return nil
        }
        return WalletRedirectRoute(wallet: wallet, action: action, requestId: segments[2])
    }

    /// Generates a cryptographically random 128-bit one-time request ID (32 lowercase hex chars).
    public static func generateRequestId() throws -> String {
        let bytes = try WalletBoxCrypto.randomBytes(count: 16)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    public static func isValidRequestId(_ value: String) -> Bool {
        guard value.count == 32 else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 0x30 && scalar.value <= 0x39)
                || (scalar.value >= 0x61 && scalar.value <= 0x66)
        }
    }

    // MARK: - Outbound URL Builders

    /// Builds a `connect` deeplink URL for Phantom or Solflare.
    public static func buildConnectURL(
        wallet: WalletApp,
        dappEncryptionPublicKey: Data,
        appURL: URL,
        requestId: String,
        cluster: WalletDeeplinkCluster = .mainnetBeta
    ) throws -> URL {
        guard dappEncryptionPublicKey.count == WalletBoxCrypto.publicKeyBytes else {
            throw WalletBoxCryptoError.invalidPublicKeyLength(dappEncryptionPublicKey.count)
        }
        guard let scheme = appURL.scheme?.lowercased(), scheme == "https", appURL.host != nil else {
            throw WalletProtocolError.invalidAppURL
        }
        let redirect = try redirectURL(wallet: wallet, action: .connect, requestId: requestId)
        return try buildURL(
            base: baseURL(for: wallet, method: .connect),
            items: [
                URLQueryItem(name: paramAppURL, value: appURL.absoluteString),
                URLQueryItem(name: paramDappEncryptionPublicKey, value: Base58.encode(dappEncryptionPublicKey)),
                URLQueryItem(name: paramRedirectLink, value: redirect.absoluteString),
                URLQueryItem(name: paramCluster, value: cluster.rawValue),
            ]
        )
    }

    /// Builds a sign-only `signTransaction` deeplink URL for Phantom or Solflare and enforces the
    /// wallet's configured URL-length limit before returning.
    public static func buildSignTransactionURL(
        wallet: WalletApp,
        dappEncryptionPublicKey: Data,
        sharedSecret: Data,
        session: String,
        unsignedTransactionBytes: Data,
        requestId: String,
        nonce: Data? = nil,
        limits: WalletDeeplinkLimits = .default
    ) throws -> (url: URL, nonce: Data) {
        guard dappEncryptionPublicKey.count == WalletBoxCrypto.publicKeyBytes else {
            throw WalletBoxCryptoError.invalidPublicKeyLength(dappEncryptionPublicKey.count)
        }
        guard !session.isEmpty else {
            throw WalletProtocolError.invalidPayload("Missing wallet session token.")
        }
        guard !unsignedTransactionBytes.isEmpty && unsignedTransactionBytes.count <= 1232 else {
            throw WalletProtocolError.invalidPayload("Unsigned transaction byte length is out of bounds.")
        }
        let effectiveNonce = try nonce ?? WalletBoxCrypto.generateNonce()
        let payloadObj: JSONValue = .object([
            jsonTransaction: .string(Base58.encode(unsignedTransactionBytes)),
            jsonSession: .string(session),
        ])
        let plaintext = StrictJSON.encodeData(payloadObj, sortedKeys: true)
        let ciphertext = try WalletBoxCrypto.seal(
            plaintext: plaintext,
            nonce: effectiveNonce,
            sharedSecret: sharedSecret
        )
        let redirect = try redirectURL(wallet: wallet, action: .sign, requestId: requestId)
        let url = try buildURL(
            base: baseURL(for: wallet, method: .sign),
            items: [
                URLQueryItem(name: paramDappEncryptionPublicKey, value: Base58.encode(dappEncryptionPublicKey)),
                URLQueryItem(name: paramNonce, value: Base58.encode(effectiveNonce)),
                URLQueryItem(name: paramRedirectLink, value: redirect.absoluteString),
                URLQueryItem(name: paramPayload, value: Base58.encode(ciphertext)),
            ]
        )
        let limit = limits.maxURLCharacters(for: wallet)
        let urlLength = url.absoluteString.utf8.count
        if urlLength > limit {
            throw WalletProtocolError.payloadTooLarge(wallet: wallet, urlLength: urlLength, limit: limit)
        }
        return (url, effectiveNonce)
    }

    /// Encrypted, UTF-8 member authentication, separate from signTransaction.
    /// https://docs.phantom.com/phantom-deeplinks/provider-methods/signmessage
    /// https://docs.solflare.com/solflare/technical/deeplinks/provider-methods/signmessage
    static func buildMemberAlertURL(
        proof: MemberAlertSignIn, wallet: WalletApp, dappPublicKey: Data, sharedSecret: Data,
        session: String, requestId: String, limits: WalletDeeplinkLimits
    ) throws -> (url: URL, nonce: Data) {
        guard !session.isEmpty, dappPublicKey.count == WalletBoxCrypto.publicKeyBytes
        else { throw MemberAlertProofError.invalid }
        let nonce = try WalletBoxCrypto.generateNonce()
        let json = StrictJSON.encodeData(.object([
            "message": .string(Base58.encode(Data(proof.message.utf8))),
            "display": .string("utf8"), jsonSession: .string(session),
        ]), sortedKeys: true)
        let payload = try WalletBoxCrypto.seal(plaintext: json, nonce: nonce, sharedSecret: sharedSecret)
        let redirect = try redirectURL(wallet: wallet, action: .alerts, requestId: requestId)
        let url = try buildURL(base: baseURL(for: wallet, method: .alerts), items: [
            URLQueryItem(name: paramDappEncryptionPublicKey, value: Base58.encode(dappPublicKey)),
            URLQueryItem(name: paramNonce, value: Base58.encode(nonce)),
            URLQueryItem(name: paramRedirectLink, value: redirect.absoluteString),
            URLQueryItem(name: paramPayload, value: Base58.encode(payload)),
        ])
        guard url.absoluteString.utf8.count <= limits.maxURLCharacters(for: wallet)
        else { throw MemberAlertProofError.unavailable }
        return (url, nonce)
    }

    static func memberAlertSignature(
        url: URL, proof: MemberAlertSignIn, sharedSecret: Data, outboundNonce: Data
    ) throws -> String {
        guard url.absoluteString.utf8.count < 4096, url.user == nil, url.password == nil,
              url.port == nil, url.fragment == nil else { throw MemberAlertProofError.invalid }
        let params = try strictQueryParams(from: url)
        try throwIfWalletError(params)
        guard params.count == 2 else { throw MemberAlertProofError.invalid }
        let nonce = try decodeBase58(requireParam(paramNonce, from: params), label: paramNonce)
        let cipher = try decodeBase58(requireParam(paramData, from: params), label: paramData)
        guard nonce.count == WalletBoxCrypto.nonceBytes, nonce != outboundNonce
        else { throw MemberAlertProofError.invalid }
        let bytes = try WalletBoxCrypto.open(ciphertext: cipher, nonce: nonce, sharedSecret: sharedSecret)
        guard let json = try StrictJSON.parse(bytes).objectValue,
              json.count == 1, let signature = json["signature"]?.stringValue,
              proof.verify(signature: signature) else { throw MemberAlertProofError.invalid }
        return signature
    }

    /// Builds a `disconnect` deeplink URL for Phantom or Solflare.
    public static func buildDisconnectURL(
        wallet: WalletApp,
        dappEncryptionPublicKey: Data,
        sharedSecret: Data,
        session: String,
        requestId: String,
        nonce: Data? = nil
    ) throws -> (url: URL, nonce: Data) {
        guard dappEncryptionPublicKey.count == WalletBoxCrypto.publicKeyBytes else {
            throw WalletBoxCryptoError.invalidPublicKeyLength(dappEncryptionPublicKey.count)
        }
        guard !session.isEmpty else {
            throw WalletProtocolError.invalidPayload("Missing wallet session token.")
        }
        let effectiveNonce = try nonce ?? WalletBoxCrypto.generateNonce()
        let payloadObj: JSONValue = .object([
            jsonSession: .string(session),
        ])
        let plaintext = StrictJSON.encodeData(payloadObj, sortedKeys: true)
        let ciphertext = try WalletBoxCrypto.seal(
            plaintext: plaintext,
            nonce: effectiveNonce,
            sharedSecret: sharedSecret
        )
        let redirect = try redirectURL(wallet: wallet, action: .disconnect, requestId: requestId)
        let url = try buildURL(
            base: baseURL(for: wallet, method: .disconnect),
            items: [
                URLQueryItem(name: paramDappEncryptionPublicKey, value: Base58.encode(dappEncryptionPublicKey)),
                URLQueryItem(name: paramNonce, value: Base58.encode(effectiveNonce)),
                URLQueryItem(name: paramRedirectLink, value: redirect.absoluteString),
                URLQueryItem(name: paramPayload, value: Base58.encode(ciphertext)),
            ]
        )
        return (url, effectiveNonce)
    }

    // MARK: - Inbound Redirect Parsers

    /// Parses and decrypts a `connect` redirect for `wallet`.
    public static func parseConnectRedirect(
        url: URL,
        wallet: WalletApp,
        dappSecretKey: Data
    ) throws -> WalletConnectPayload {
        let params = try strictQueryParams(from: url)
        try throwIfWalletError(params)

        let peerParam = peerEncryptionKeyParam(for: wallet)
        let otherPeerParam = wallet == .phantom ? paramSolflareEncryptionPublicKey : paramPhantomEncryptionPublicKey
        if params[otherPeerParam] != nil {
            throw WalletProtocolError.unexpectedParameter(otherPeerParam)
        }

        let peerKeyB58 = try requireParam(peerParam, from: params)
        let nonceB58 = try requireParam(paramNonce, from: params)
        let dataB58 = try requireParam(paramData, from: params)

        let peerKey = try decodeBase58(peerKeyB58, label: peerParam)
        guard peerKey.count == WalletBoxCrypto.publicKeyBytes else {
            throw WalletProtocolError.invalidEncoding("\(peerParam) must decode to 32 bytes.")
        }
        let nonce = try decodeBase58(nonceB58, label: paramNonce)
        guard nonce.count == WalletBoxCrypto.nonceBytes else {
            throw WalletProtocolError.invalidEncoding("nonce must decode to 24 bytes.")
        }
        let ciphertext = try decodeBase58(dataB58, label: paramData)

        let sharedSecret: Data
        do {
            sharedSecret = try WalletBoxCrypto.sharedSecret(peerPublicKey: peerKey, mySecretKey: dappSecretKey)
        } catch {
            throw WalletProtocolError.decryptionFailed
        }
        let plaintext: Data
        do {
            plaintext = try WalletBoxCrypto.open(ciphertext: ciphertext, nonce: nonce, sharedSecret: sharedSecret)
        } catch {
            throw WalletProtocolError.decryptionFailed
        }

        let parsed: JSONValue
        do {
            parsed = try StrictJSON.parse(plaintext)
        } catch {
            throw WalletProtocolError.invalidPayload("Wallet connect response is not valid JSON.")
        }
        guard let obj = parsed.objectValue,
              let publicKey = obj[jsonPublicKey]?.stringValue,
              let session = obj[jsonSession]?.stringValue,
              !session.isEmpty
        else {
            throw WalletProtocolError.invalidPayload("Wallet connect response is missing public_key or session.")
        }
        do {
            _ = try Base58.decodePublicKey(publicKey)
        } catch {
            throw WalletProtocolError.invalidPayload("Wallet connect returned an invalid Solana public key.")
        }
        return WalletConnectPayload(
            walletEncryptionPublicKey: peerKey,
            sharedSecret: sharedSecret,
            publicKey: publicKey,
            session: session
        )
    }

    /// Parses and decrypts a `signTransaction` redirect for `wallet`.
    public static func parseSignTransactionRedirect(
        url: URL,
        sharedSecret: Data,
        requestNonce: Data
    ) throws -> WalletSignTransactionPayload {
        let params = try strictQueryParams(from: url)
        try throwIfWalletError(params)

        let nonceB58 = try requireParam(paramNonce, from: params)
        let dataB58 = try requireParam(paramData, from: params)

        let nonce = try decodeBase58(nonceB58, label: paramNonce)
        guard nonce.count == WalletBoxCrypto.nonceBytes else {
            throw WalletProtocolError.invalidEncoding("nonce must decode to 24 bytes.")
        }
        guard nonce != requestNonce else {
            throw WalletProtocolError.nonceReplayed
        }
        let ciphertext = try decodeBase58(dataB58, label: paramData)

        let plaintext: Data
        do {
            plaintext = try WalletBoxCrypto.open(ciphertext: ciphertext, nonce: nonce, sharedSecret: sharedSecret)
        } catch {
            throw WalletProtocolError.decryptionFailed
        }

        let parsed: JSONValue
        do {
            parsed = try StrictJSON.parse(plaintext)
        } catch {
            throw WalletProtocolError.invalidPayload("Wallet signTransaction response is not valid JSON.")
        }
        guard let obj = parsed.objectValue,
              let txB58 = obj[jsonTransaction]?.stringValue,
              !txB58.isEmpty
        else {
            throw WalletProtocolError.invalidPayload("Wallet signTransaction response is missing transaction.")
        }
        let txBytes = try decodeBase58(txB58, label: jsonTransaction)
        guard !txBytes.isEmpty && txBytes.count <= 1232 else {
            throw WalletProtocolError.invalidPayload("Signed transaction byte length is out of bounds.")
        }
        return WalletSignTransactionPayload(signedTransactionBytes: txBytes, responseNonce: nonce)
    }

    /// Parses a `disconnect` redirect. Both Phantom and Solflare return no query parameters on
    /// approval, or `errorCode` + `errorMessage` on rejection/error.
    public static func parseDisconnectRedirect(url: URL) throws {
        let params = try strictQueryParams(from: url)
        try throwIfWalletError(params)
    }

    // MARK: - Helpers

    private static func buildURL(base: URL, items: [URLQueryItem]) throws -> URL {
        guard var components = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
            throw WalletProtocolError.invalidBaseURL
        }
        // Explicitly percent-encode query values including reserved URI characters (`:`, `/`, `?`, `&`, `=`, `+`).
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: ":/?&=#+")
        let encodedQuery = items.compactMap { item -> String? in
            guard let name = item.name.addingPercentEncoding(withAllowedCharacters: allowed),
                  let value = (item.value ?? "").addingPercentEncoding(withAllowedCharacters: allowed)
            else { return nil }
            return "\(name)=\(value)"
        }.joined(separator: "&")
        components.percentEncodedQuery = encodedQuery
        guard let url = components.url else {
            throw WalletProtocolError.invalidBaseURL
        }
        return url
    }

    private static func strictQueryParams(from url: URL) throws -> [String: String] {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            throw WalletProtocolError.invalidEncoding("Malformed redirect URL.")
        }
        var dict: [String: String] = [:]
        for item in components.queryItems ?? [] {
            if dict[item.name] != nil {
                throw WalletProtocolError.duplicateParameter(item.name)
            }
            dict[item.name] = item.value ?? ""
        }
        return dict
    }

    private static func throwIfWalletError(_ params: [String: String]) throws {
        if let rawCode = params[paramErrorCode] {
            let trimmed = rawCode.trimmingCharacters(in: .whitespacesAndNewlines)
            let codeInt = Int(trimmed) ?? -32603
            let errorCode = WalletDeeplinkErrorCode(rawCode: codeInt)
            throw WalletProtocolError.walletReturnedError(code: errorCode, message: params[paramErrorMessage])
        }
    }

    private static func requireParam(_ name: String, from params: [String: String]) throws -> String {
        guard let value = params[name], !value.isEmpty else {
            throw WalletProtocolError.missingParameter(name)
        }
        return value
    }

    private static func decodeBase58(_ value: String, label: String) throws -> Data {
        do {
            return try Base58.decode(value)
        } catch {
            throw WalletProtocolError.invalidEncoding("Invalid Base58 encoding for \(label).")
        }
    }
}
