import CryptoKit
import Foundation

/// Public recovery data only. Provider URLs, member lists, transaction bytes
/// and private material never enter this record.
public struct SquadronCreationProof: Sendable, Codable, Equatable {
    public let creator: String
    public let createKey: String
    public let multisig: String
    public let vault: String
    public let accountDigest: String
    public let messageDigest: String
    public let lastValidBlockHeight: UInt64
    public let slot: UInt64

    public func validate() throws {
        guard creator != createKey, SigningWalletKey.isValid(creator), SigningWalletKey.isValid(createKey),
              (1...BlockhashExpiry.maxSafeInteger).contains(lastValidBlockHeight),
              (1...BlockhashExpiry.maxSafeInteger).contains(slot),
              (try SquadsPda.multisig(createKey: createKey)).address == multisig,
              (try SquadsPda.vault(multisig: multisig, index: 0)).address == vault,
              [accountDigest, messageDigest].allSatisfy({ value in
                  value.utf8.count == 64 && (try? ByteCodec.hexDecode(value))?.count == 32
              }) else { throw SquadronCreationError.receipt }
    }

    func verifies(wire: Data, signature: String) throws -> Bool {
        // Two signature slots followed by a v0 header and the exact two signer keys.
        guard (198...1_232).contains(wire.count), wire.first == 2,
              Base58.encode(wire[1..<65]) == signature else { return false }
        let message = Data(wire.dropFirst(129))
        guard ByteCodec.sha256Hex(message) == messageDigest, message.starts(with: [0x80, 2, 1, 3, 7]) else {
            return false
        }
        for (index, address) in [creator, createKey].enumerated() {
            let key = try Base58.decodePublicKey(address)
            let start = 5 + 32 * index
            let offset = 1 + 64 * index
            guard message[start..<(start + 32)] == key,
                  try Curve25519.Signing.PublicKey(rawRepresentation: key)
                    .isValidSignature(wire[offset..<(offset + 64)], for: message)
            else { return false }
        }
        return true
    }
}

public enum SquadronRegistrationStatus: Sendable, Equatable {
    case confirmed, pending, failed, expired
}

public extension SquadronCreationComposer {
    /// Recovery is status-only. It never prepares, signs, sends or resends.
    func check(_ proof: SquadronCreationProof, signature: String) async throws -> SquadronRegistrationStatus {
        try proof.validate()
        _ = try Base58.decodeSignature(signature)
        try await rpc.verifyMainnet()
        let status = try await TransactionSender(rpc: rpc).checkStatusOnce(
            signature: signature, lastValidBlockHeight: proof.lastValidBlockHeight
        )
        return try await resolve(status, proof: proof, signature: signature)
    }

    /// Require the reviewed PDA and its actual on-chain owner and creation key
    /// on both providers. A lone signature observation cannot establish success.
    func resolve(
        _ status: TransactionConfirmationOutcome, proof: SquadronCreationProof, signature: String
    ) async throws -> SquadronRegistrationStatus {
        try proof.validate()
        _ = try Base58.decodeSignature(signature)
        try await rpc.verifyMainnet()
        var minimum = proof.slot
        var pairedSuccess = false
        switch status {
        case .unknown: return .pending
        case .landed(let record):
            guard record.signature == signature, record.err == nil, record.slot >= proof.slot,
                  record.confirmationStatus == .confirmed || record.confirmationStatus == .finalized
            else { return .pending }
            minimum = record.slot
            pairedSuccess = true
        case .failedOnChain(_, let record):
            guard record.signature == signature, record.err != nil, record.slot >= proof.slot else { return .pending }
            minimum = record.slot
        case .expired: break
        case .staleAsymmetric(let record, _, _):
            guard record.signature == signature, record.err == nil,
                  record.confirmationStatus == .finalized, record.slot >= proof.slot else { return .pending }
            minimum = record.slot
        }
        let read = try await rpc.readVerified([proof.multisig], commitment: .confirmed, minContextSlot: minimum)
        try Task.checkCancellation()
        guard let account = read.accounts[0] else {
            if case .expired = status { return .expired }
            if case .failedOnChain = status { return .failed }
            return .pending
        }
        if case .failedOnChain = status { return .pending }
        guard !account.executable, account.address == proof.multisig,
              try SquadsAccounts.decodeVerifiedMultisig(account).createKey == proof.createKey
        else { return .pending }
        if pairedSuccess, try ByteCodec.sha256Hex(account.decodedData()) == proof.accountDigest {
            return .confirmed
        }
        // The team may have changed the policy before this device returned.
        // Confirm the original signed message from both finalized histories.
        let history = try await rpc.historyPair(.getTransaction, params: [
            .string(signature), .object([
                "maxSupportedTransactionVersion": .int(0), "commitment": .string("finalized"), "encoding": .string("base64")
            ])
        ])
        try Task.checkCancellation()
        // Only our original two-signer v0 message can recover this receipt.
        guard history.0["version"] == .int(0), history.1["version"] == .int(0),
              history.0["transaction"] == history.1["transaction"],
              history.0["slot"] == history.1["slot"],
              let slot = history.0["slot"]?.numberLexeme.flatMap(UInt64.init), slot >= proof.slot,
              history.0["meta"]?["err"] == .null, history.1["meta"]?["err"] == .null,
              let tuple = history.0["transaction"]?.arrayValue, tuple.count == 2, tuple[1] == .string("base64"),
              let encoded = tuple.first?.stringValue, encoded.utf8.count <= 1_644,
              try proof.verifies(wire: ByteCodec.decodeCanonicalBase64(encoded), signature: signature)
        else { return .pending }
        return .confirmed
    }
}
