import ChainCore
import CryptoKit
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
    /// The raw packet was checked by a signer with a transaction byte limit.
    case payloadTooLarge(byteLength: Int, limit: Int)
    /// URL bytes after encryption and encoding. This is a separate limit.
    case linkTooLarge(byteLength: Int, limit: Int)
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
            return "The transaction is \(byteLength) bytes. This wallet accepts up to \(limit) bytes. Nothing was sent."
        case .linkTooLarge(let byteLength, let limit):
            return "The encrypted wallet link is \(byteLength) bytes. This app allows links up to \(limit) bytes. Nothing was sent."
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
    func preflightPayloadSize(_ transaction: UnsignedTransaction) throws
    func signTransaction(_ transaction: UnsignedTransaction) async throws -> SignWalletResult
    func cancelPendingSign()
}

public extension SignWallet {
    func preflightPayloadSize(_ transaction: UnsignedTransaction) throws {
        guard let identity else { throw SignWalletError.notConnected }
        if transaction.byteLength > identity.maxDeeplinkBytes {
            throw SignWalletError.payloadTooLarge(
                byteLength: transaction.byteLength,
                limit: identity.maxDeeplinkBytes
            )
        }
    }

    func cancelPendingSign() {}
}

extension DeeplinkWalletManager {
    public func cancelPendingSign() {
        cancelPendingRequest()
    }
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

/// Verifies that the signed wire transaction returned by a wallet matches the exact cleared
/// message built on device, carries the exact expected signer set bound to the connected member
/// key, and holds a valid Ed25519 signature in every required signature slot.
public enum SignedTransactionVerifier {
    public static func verify(
        unsigned: UnsignedTransaction,
        returned: SignWalletResult,
        expectedMemberKey: String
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

        let expectedMemberBytes: Data
        do {
            expectedMemberBytes = try Base58.decodePublicKey(expectedMemberKey)
        } catch {
            throw SignWalletError.invalidReturn("Could not verify the connected member key.")
        }

        let messageSigners = try parseRequiredSigners(from: expectedMessage)
        guard !messageSigners.isEmpty else {
            throw SignWalletError.invalidReturn("The local transaction message declares no required signers.")
        }
        let messageSignerKeys = messageSigners.map { Base58.encode($0) }
        guard unsigned.requiredSigners == messageSignerKeys else {
            throw SignWalletError.invalidReturn("The local transaction signers do not match the message header.")
        }
        guard messageSigners[0] == expectedMemberBytes else {
            throw SignWalletError.invalidReturn("The connected member key does not match the transaction signer. Nothing was sent.")
        }

        let bytes = [UInt8](rawSigned)
        guard let (sigCount, sigStart) = decodeShortVec(bytes, at: 0) else {
            throw SignWalletError.invalidReturn("The signed transaction header is malformed.")
        }
        guard sigCount == messageSigners.count else {
            throw SignWalletError.invalidReturn("The wallet returned an unexpected number of signatures. Nothing was sent.")
        }
        let messageStart = sigStart + sigCount * 64
        guard messageStart <= bytes.count else {
            throw SignWalletError.invalidReturn("The signed transaction is truncated.")
        }

        let signedMessage = Data(bytes[messageStart...])
        guard signedMessage == expectedMessage else {
            throw SignWalletError.invalidReturn("The wallet modified the transaction message. Nothing was sent.")
        }

        var firstSignature: Data?
        for index in 0..<sigCount {
            let start = sigStart + index * 64
            let sigBytes = Data(bytes[start..<(start + 64)])
            guard sigBytes.contains(where: { $0 != 0 }) else {
                throw SignWalletError.invalidReturn("The wallet returned a missing signature. Nothing was sent.")
            }
            let publicKey: Curve25519.Signing.PublicKey
            do {
                publicKey = try Curve25519.Signing.PublicKey(rawRepresentation: messageSigners[index])
            } catch {
                throw SignWalletError.invalidReturn("Could not load signer public key for signature verification. Nothing was sent.")
            }
            guard publicKey.isValidSignature(sigBytes, for: expectedMessage) else {
                throw SignWalletError.invalidReturn("The wallet signature did not verify against the cleared transaction. Nothing was sent.")
            }
            if index == 0 {
                firstSignature = sigBytes
            }
        }

        guard let firstSignature else {
            throw SignWalletError.invalidReturn("The wallet returned a missing signature. Nothing was sent.")
        }
        let encodedSig = Base58.encode(firstSignature)
        if let reported = returned.signature, !reported.isEmpty, reported != encodedSig {
            throw SignWalletError.invalidReturn("The wallet signature does not match the signed transaction. Nothing was sent.")
        }
        return encodedSig
    }

    private static func parseRequiredSigners(from message: Data) throws -> [Data] {
        let bytes = [UInt8](message)
        guard !bytes.isEmpty else {
            throw SignWalletError.invalidReturn("The local transaction message is empty.")
        }
        var offset = 0
        if (bytes[0] & 0x80) != 0 {
            let version = bytes[0] & 0x7f
            guard version == 0 else {
                throw SignWalletError.invalidReturn("Unsupported transaction message version.")
            }
            offset = 1
        }
        guard offset + 3 <= bytes.count else {
            throw SignWalletError.invalidReturn("The local transaction message header is truncated.")
        }
        let numRequiredSignatures = Int(bytes[offset])
        offset += 3
        guard let (accountKeyCount, keysStart) = decodeShortVec(bytes, at: offset) else {
            throw SignWalletError.invalidReturn("The local transaction message account list is malformed.")
        }
        guard numRequiredSignatures >= 1, numRequiredSignatures <= accountKeyCount else {
            throw SignWalletError.invalidReturn("The local transaction message has an invalid signer count.")
        }
        let keysEnd = keysStart + accountKeyCount * 32
        guard keysEnd <= bytes.count else {
            throw SignWalletError.invalidReturn("The local transaction message account keys are truncated.")
        }
        var signers: [Data] = []
        signers.reserveCapacity(numRequiredSignatures)
        for i in 0..<numRequiredSignatures {
            let start = keysStart + i * 32
            signers.append(Data(bytes[start..<(start + 32)]))
        }
        return signers
    }

    private static func decodeShortVec(_ bytes: [UInt8], at start: Int) -> (count: Int, nextOffset: Int)? {
        var value = 0
        var shift = 0
        var offset = start
        var consumed = 0
        while offset < bytes.count && consumed < 3 {
            let b = Int(bytes[offset])
            if consumed == 2 && (b & 0xfc) != 0 {
                return nil
            }
            value |= (b & 0x7f) << shift
            offset += 1
            consumed += 1
            if (b & 0x80) == 0 {
                if consumed > 1 && b == 0 {
                    return nil
                }
                return (value, offset)
            }
            shift += 7
        }
        return nil
    }
}
