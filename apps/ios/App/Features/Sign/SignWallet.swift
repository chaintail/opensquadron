import ChainCore
import Foundation

/// Connected wallet identity displayed on S10 and S11.
public struct SignWalletIdentity: Equatable, Hashable, Sendable {
    public let walletName: String
    public let publicKey: String
    /// Maximum wire transaction size the wallet deeplink accepts in bytes.
    public let maxDeeplinkBytes: Int

    public init(walletName: String, publicKey: String, maxDeeplinkBytes: Int = 1232) {
        self.walletName = walletName
        self.publicKey = publicKey
        self.maxDeeplinkBytes = maxDeeplinkBytes
    }
}

/// Signed transaction bytes returned from a single wallet session.
public struct SignWalletResult: Equatable, Hashable, Sendable {
    public let signedTransactionB64: String
    public let signature: String?

    public init(signedTransactionB64: String, signature: String? = nil) {
        self.signedTransactionB64 = signedTransactionB64
        self.signature = signature
    }
}

/// Failure outcomes returned by a wallet signer hand-off.
public enum SignWalletError: Error, Equatable, LocalizedError, Sendable {
    case notConnected
    case declined
    case sessionBusy
    case payloadTooLarge(byteLength: Int, limit: Int)
    case invalidReturn(String)
    case failed(String)

    public var errorDescription: String? {
        switch self {
        case .notConnected:
            return "Connect a wallet to sign."
        case .declined:
            return "The wallet closed before signing."
        case .sessionBusy:
            return "Finish the current wallet request first."
        case .payloadTooLarge(let byteLength, let limit):
            return "Transaction is \(byteLength) bytes, above the \(limit)-byte wallet limit."
        case .invalidReturn(let detail):
            return detail
        case .failed(let detail):
            return detail
        }
    }
}

/// Wallet signing boundary for iOS (Phantom and Solflare deeplink signers conform to this).
/// Strictly one transaction is handed to the wallet per session.
public protocol SignWallet: Sendable {
    var identity: SignWalletIdentity? { get }
    func signTransaction(_ transaction: UnsignedTransaction) async throws -> SignWalletResult
}

/// Enforces strictly one transaction per wallet session across concurrent callers.
public actor WalletSessionGuard {
    private var inFlight = false
    private(set) public var completedSessions = 0

    public init() {}

    public func runSingleTransaction<T: Sendable>(
        _ body: () async throws -> T
    ) async throws -> T {
        guard !inFlight else {
            throw SignWalletError.sessionBusy
        }
        inFlight = true
        defer { inFlight = false }
        let value = try await body()
        completedSessions += 1
        return value
    }
}

/// Verifies that the signed wire transaction returned by a wallet matches the exact unsigned
/// message built on device and carries a non-zero signature for the fee payer.
public enum SignedTransactionVerifier {
    public static func verify(
        unsigned: UnsignedTransaction,
        returned: SignWalletResult
    ) throws -> String {
        let rawSigned: Data
        do {
            rawSigned = try ByteCodec.decodeCanonicalBase64(returned.signedTransactionB64)
        } catch {
            throw SignWalletError.invalidReturn("The wallet returned invalid transaction bytes.")
        }
        guard rawSigned.count <= 1232 else {
            throw SignWalletError.invalidReturn("The signed transaction exceeds the Solana packet limit.")
        }

        let expectedMessage: Data
        do {
            expectedMessage = try ByteCodec.hexDecode(unsigned.messageHex)
        } catch {
            throw SignWalletError.invalidReturn("Could not verify the local transaction message.")
        }

        let bytes = [UInt8](rawSigned)
        guard let (sigCount, sigStart) = decodeShortVec(bytes) else {
            throw SignWalletError.invalidReturn("The signed transaction header is malformed.")
        }
        guard sigCount == max(1, unsigned.requiredSigners.count) else {
            throw SignWalletError.invalidReturn("The wallet changed the signature slot count.")
        }
        let messageStart = sigStart + sigCount * 64
        guard messageStart <= bytes.count else {
            throw SignWalletError.invalidReturn("The signed transaction is truncated.")
        }

        let firstSignature = Data(bytes[sigStart..<(sigStart + 64)])
        guard firstSignature.contains(where: { $0 != 0 }) else {
            throw SignWalletError.invalidReturn("The wallet returned an unsigned transaction.")
        }

        let signedMessage = Data(bytes[messageStart...])
        guard signedMessage == expectedMessage else {
            throw SignWalletError.invalidReturn("The wallet modified the transaction message. Nothing was sent.")
        }

        let encodedSig = Base58.encode(firstSignature)
        if let reported = returned.signature, !reported.isEmpty, reported != encodedSig {
            throw SignWalletError.invalidReturn("The wallet signature does not match the signed transaction.")
        }
        return encodedSig
    }

    private static func decodeShortVec(_ bytes: [UInt8]) -> (count: Int, nextOffset: Int)? {
        var value = 0
        var shift = 0
        var offset = 0
        while offset < bytes.count && offset < 3 {
            let b = Int(bytes[offset])
            value |= (b & 0x7f) << shift
            offset += 1
            if (b & 0x80) == 0 {
                return (value, offset)
            }
            shift += 7
        }
        return nil
    }
}
