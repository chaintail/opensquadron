import ChainCore
import Foundation

/// Only public identifiers and a hash of the reviewed actions survive a restart.
/// The sign-only wallet callback cannot cause a cold launch to submit a transaction.
struct CreationReceipt: Codable, Equatable, Sendable, Identifiable {
    let id: UUID
    let multisig: String
    let creator: String
    let index: String
    let vaultIndex: UInt8?
    let proposal: String
    let transaction: String
    let messageHash: String
    let lastValidBlockHeight: UInt64
    let slot: UInt64
    var signature: String?
    // Legacy vault receipts have a vault index and no kind field.
    enum Kind: String, Codable, Sendable { case configuration }
    var kind: Kind?

    static func hash<T: Encodable>(_ message: T) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return try ByteCodec.sha256Hex(encoder.encode(message))
    }

    static func make(_ prepared: PreparedCreation) throws -> Self {
        switch prepared {
        case .vault(let review): return try make(review)
        case .swap(let review): return try make(review.proposal)
        case .jupiter(let review): return try make(review.proposal)
        case .website(let review): return try make(review.proposal)
        case .configuration(let review):
            return Self(
                id: UUID(), multisig: review.request.multisig, creator: review.request.creator,
                index: review.transactionIndex, vaultIndex: nil,
                proposal: review.proposalAddress, transaction: review.transactionAddress,
                messageHash: try hash(review.request.actions), lastValidBlockHeight: review.blockhash.lastValidBlockHeight,
                slot: review.slot, signature: nil, kind: .configuration
            )
        }
    }

    static func make(_ review: ReviewedVaultProposal) throws -> Self {
        let built = review.built
        return Self(
            id: UUID(), multisig: built.request.multisig, creator: built.request.creator,
            index: built.transactionIndex, vaultIndex: built.request.vaultIndex,
            proposal: built.proposalAddress, transaction: built.transactionAddress,
            messageHash: try hash(built.message), lastValidBlockHeight: review.blockhash.lastValidBlockHeight,
            slot: review.slot, signature: nil
        )
    }

    func validate() throws {
        try Base58.decodePublicKey(creator)
        if let signature { try Base58.decodeSignature(signature) }
        guard (kind == .configuration) == (vaultIndex == nil),
              ByteCodec.isValidU64(index), index != "0", try ByteCodec.hexDecode(messageHash).count == 32,
              (1...BlockhashExpiry.maxSafeInteger).contains(lastValidBlockHeight),
              (1...BlockhashExpiry.maxSafeInteger).contains(slot),
              try SquadsPda.proposal(multisig: multisig, index: index).address == proposal,
              try SquadsPda.transaction(multisig: multisig, index: index).address == transaction
        else { throw CreationError.storage }
    }
}

enum CreationError: Error, LocalizedError, Equatable {
    case interrupted, storage, conflict, stale, failed, expired, disconnected, invalidSource

    var errorDescription: String? {
        switch self {
        case .interrupted: return "The previous wallet request was interrupted. Start a fresh review to continue."
        case .storage: return "The pending proposal record is unavailable. Check device storage before trying again."
        case .conflict: return "Finish checking the previous proposal before creating another."
        case .stale: return "The wallet, squadron or requesting page changed. Start a fresh review."
        case .failed: return "The transaction failed on chain. Review the proposal again before retrying."
        case .expired: return "This transaction expired before confirmation. Start a fresh review."
        case .disconnected: return "Connect the wallet that will pay for this proposal."
        case .invalidSource: return "The requesting site could not be verified."
        }
    }
}

/// One claim per squadron and signer. Main-actor serialization covers all open sheets.
/// A write must finish before handoff and again before the first broadcast.
@MainActor
final class CreationJournal {
    static let shared = CreationJournal()
    private let directory: URL?
    private var active: Set<UUID> = []

    init(directory: URL? = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)
        .first?.appendingPathComponent("OpenSquadron/ProposalCreation", isDirectory: true)) {
        self.directory = directory
    }

    private func location(_ multisig: String, _ creator: String) throws -> URL {
        guard let directory else { throw CreationError.storage }
        let key = ByteCodec.sha256Hex(Data("\(multisig)/\(creator)".utf8))
        return directory.appendingPathComponent("\(key).json")
    }

    private func encoded(_ entry: CreationReceipt) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return try encoder.encode(entry)
    }

    func load(multisig: String, creator: String) throws -> CreationReceipt? {
        let url = try location(multisig, creator)
        do {
            let data = try Data(contentsOf: url)
            guard data.count <= 4_096 else { throw CreationError.storage }
            _ = try StrictJSON.parse(data)
            let entry = try JSONDecoder().decode(CreationReceipt.self, from: data)
            guard entry.multisig == multisig, entry.creator == creator, try encoded(entry) == data else {
                throw CreationError.storage
            }
            try entry.validate()
            return entry
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return nil
        } catch { throw CreationError.storage }
    }

    func owns(_ entry: CreationReceipt) -> Bool { active.contains(entry.id) }

    func begin(_ entry: CreationReceipt) throws {
        guard entry.signature == nil, !active.contains(entry.id),
              try load(multisig: entry.multisig, creator: entry.creator) == nil
        else { throw CreationError.conflict }
        try save(entry)
        active.insert(entry.id)
    }

    func attach(signature: String, to entry: CreationReceipt) throws -> CreationReceipt {
        guard owns(entry), entry.signature == nil,
              try load(multisig: entry.multisig, creator: entry.creator) == entry else {
            throw CreationError.conflict
        }
        var signed = entry
        signed.signature = signature
        try save(signed)
        return signed
    }

    func release(_ entry: CreationReceipt) { active.remove(entry.id) }

    /// Only remove the exact old record. A late lookup can never erase a new request.
    func clear(_ entry: CreationReceipt) throws {
        guard try load(multisig: entry.multisig, creator: entry.creator) == entry else {
            throw CreationError.conflict
        }
        do {
            try FileManager.default.removeItem(at: location(entry.multisig, entry.creator))
        } catch { throw CreationError.storage }
        release(entry)
    }

    private func save(_ entry: CreationReceipt) throws {
        do {
            try entry.validate()
            var folder = try location(entry.multisig, entry.creator).deletingLastPathComponent()
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            var options = URLResourceValues()
            options.isExcludedFromBackup = true
            try folder.setResourceValues(options)
            try encoded(entry).write(
                to: location(entry.multisig, entry.creator),
                options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
            )
        } catch { throw CreationError.storage }
    }
}

enum CreationResolution: Equatable, Sendable {
    case confirmed, pending, failed, expired
}

struct CreationStatus: Sendable {
    let rpc: SolanaRpcClient

    /// A restarted app has no signed bytes. It may verify the network, check the
    /// public signature and read independently verified accounts.
    func check(_ entry: CreationReceipt) async throws -> CreationResolution {
        guard let signature = entry.signature else { throw CreationError.interrupted }
        try await rpc.verifyMainnet()
        let outcome = try await TransactionSender(rpc: rpc).checkStatusOnce(
            signature: signature, lastValidBlockHeight: entry.lastValidBlockHeight
        )
        return try await resolve(outcome, entry: entry)
    }

    func resolve(_ outcome: TransactionConfirmationOutcome, entry: CreationReceipt) async throws -> CreationResolution {
        try await rpc.verifyMainnet()
        switch outcome {
        case .landed(let status):
            guard status.signature == entry.signature, status.err == nil,
                  status.confirmationStatus == .confirmed || status.confirmationStatus == .finalized
            else { return .pending }
            return .confirmed
        case .failedOnChain(_, let status):
            return status.signature == entry.signature && status.err != nil ? .failed : .pending
        case .unknown:
            return .pending
        case .expired, .staleAsymmetric:
            let result = try await rpc.readVerified(
                [entry.transaction, entry.proposal], commitment: .confirmed, minContextSlot: entry.slot
            )
            if case .expired = outcome, result.accounts.allSatisfy({ $0 == nil }) { return .expired }
            guard let account = result.accounts[0], let proposal = result.accounts[1] else { return .pending }
            _ = try SquadsAccounts.decodeVerifiedProposal(proposal, multisig: entry.multisig, index: entry.index)
            if entry.kind == .configuration {
                let tx = try SquadsAccounts.decodeVerifiedConfigTransaction(
                    account, multisig: entry.multisig, index: entry.index
                )
                guard tx.creator == entry.creator, try CreationReceipt.hash(tx.actions) == entry.messageHash
                else { return .pending }
            } else {
                let tx = try SquadsAccounts.decodeVerifiedVaultTransaction(
                    account, multisig: entry.multisig, index: entry.index
                )
                guard tx.creator == entry.creator, tx.vaultIndex == entry.vaultIndex, tx.ephemeralSignerBumps.isEmpty,
                      try CreationReceipt.hash(tx.message) == entry.messageHash else { return .pending }
            }
            // Matching account contents prove a proposal exists but cannot identify
            // an unseen signature. Never claim this signature succeeded without a status.
            if case .staleAsymmetric(let status, _, _) = outcome,
               status.signature == entry.signature, status.err == nil, status.confirmationStatus == .finalized {
                return .confirmed
            }
            return .pending
        }
    }
}
