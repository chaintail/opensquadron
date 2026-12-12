import ChainCore
import CryptoKit
import Foundation

/// A single, locally constructed Sign In With Solana message. There is no entry point
/// that signs text, bytes or a challenge supplied by a server or a connected site.
struct MemberAlertSignIn: Sendable {
    /// The local UI chooses one fixed scope. Neither a site nor a response
    /// can supply the consent statement or request a different purpose.
    enum Purpose: Equatable, Sendable { case alerts, advisory }
    static let appOrigin = "https://app.opensquadron.com"
    static let apiOrigin = "https://api.opensquadron.com"
    let purpose: Purpose
    let address: String
    let multisig: String
    let issuedAt: Int64
    let expiresAt: Int64
    let nonce: String
    let message: String

    init(address: String, multisig: String, apiOrigin: String, now: Int64, purpose: Purpose = .alerts) throws {
        guard apiOrigin == Self.apiOrigin, now > 0, now < 253_402_300_000_000 - 600_000 else {
            throw MemberAlertProofError.invalid
        }
        for key in [address, multisig] {
            guard (32...44).contains(key.utf8.count),
                  let bytes = try? Base58.decode(key), bytes.count == 32, Base58.encode(bytes) == key
            else { throw MemberAlertProofError.invalid }
        }
        self.address = address
        self.multisig = multisig
        self.purpose = purpose
        issuedAt = now
        expiresAt = now + 600_000
        nonce = try WalletDeeplinkProtocol.generateRequestId()
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        func timestamp(_ instant: Int64) -> String {
            formatter.string(from: Date(timeIntervalSince1970: Double(instant) / 1_000))
        }
        let statement: String
        switch purpose {
        case .alerts:
            statement = "Manage member alerts for \(multisig) at \(Self.apiOrigin)."
        case .advisory:
            statement = "Review agent runs and briefings for \(multisig) at \(Self.apiOrigin). Pause only on separate confirmation."
        }
        message = """
        app.opensquadron.com wants you to sign in with your Solana account:
        \(address)

        \(statement)

        URI: \(Self.appOrigin)/
        Version: 1
        Chain ID: mainnet
        Nonce: \(nonce)
        Issued At: \(timestamp(issuedAt))
        Expiration Time: \(timestamp(expiresAt))
        """
    }

    func canSign(now: Int64) -> Bool {
        now >= issuedAt && now < issuedAt + 300_000
    }

    func verify(signature: String) -> Bool {
        guard (64...88).contains(signature.utf8.count),
              let raw = try? Base58.decode(signature), raw.count == 64, Base58.encode(raw) == signature,
              let publicKey = try? Curve25519.Signing.PublicKey(rawRepresentation: Base58.decode(address))
        else { return false }
        return publicKey.isValidSignature(raw, for: Data(message.utf8))
    }
}

enum MemberAlertProofError: Error, Equatable {
    case invalid, busy, expired, cancelled, unavailable
}
