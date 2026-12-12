import Foundation

/// A validated website may request exactly one ordinary transfer or a fully
/// reconstructed Jupiter route. Budget instructions apply to the site's outer
/// transaction and cannot be silently dropped from an accepted request.
public struct WebsiteRequest: Equatable, Sendable {
    public enum Action: Equatable, Sendable {
        case transfer(DecodedActionTransfer)
        case swap(JupiterSwap)
    }

    public let transaction: WebsiteTransaction
    public let multisig: String
    public let vaultIndex: UInt8
    public let creator: String
    public let action: Action
    public let accounts: [ResolvedAccountMeta]
    public let instructions: [ResolvedInstruction]
    public let unitLimit: UInt32?
    public let unitPrice: UInt64?
    public let intentDigest: String
    public var hasBudget: Bool { unitLimit != nil || unitPrice != nil }

    let proof: WebsiteAccountProof

    init(
        transaction: WebsiteTransaction, multisig: String, vaultIndex: UInt8,
        creator: String, proof: WebsiteAccountProof
    ) throws {
        self.transaction = transaction
        self.multisig = multisig
        self.vaultIndex = vaultIndex
        self.creator = creator
        self.proof = proof
        let (raw, keys) = try transaction.resolve(proof.tables)
        let blocked = Set([creator, multisig, SquadsPda.programId])
        guard blocked.isDisjoint(with: keys.map(\.pubkey)) else { throw WebsiteRequestError.unsupported }
        accounts = keys
        var limit: UInt32?
        var price: UInt64?
        let budget = raw.prefix { $0.programId == DecodePrograms.computeBudget }
        guard budget.count <= 2 else { throw WebsiteRequestError.unsupported }
        for ix in budget {
            let bytes = try ByteCodec.hexDecode(ix.dataHex)
            guard ix.accounts.isEmpty, let kind = bytes.first else { throw WebsiteRequestError.unsupported }
            if kind == 2, bytes.count == 5, limit == nil {
                let units = bytes.dropFirst().reversed().reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
                guard (1...1_400_000).contains(units) else { throw WebsiteRequestError.unsupported }
                limit = units
            } else if kind == 3, bytes.count == 9, price == nil {
                price = bytes.dropFirst().reversed().reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }
            } else { throw WebsiteRequestError.unsupported }
        }
        unitPrice = price
        unitLimit = limit
        let body = Array(raw.dropFirst(budget.count))
        guard !body.isEmpty, !body.contains(where: { $0.programId == DecodePrograms.computeBudget })
        else { throw WebsiteRequestError.unsupported }
        instructions = body
        let vault = transaction.vault
        if body.contains(where: { $0.programId == JupiterSwap.program }) {
            guard let swap = try? JupiterSwap.authenticate(body, vault: vault, form: .stored)
            else { throw WebsiteRequestError.unsupported }
            action = .swap(swap)
        } else {
            guard body.count == 1 || (body.count == 2 && body.first?.programId == DecodePrograms.associatedToken),
                  let decoded = try? createDecoderRegistry().decodeResolved(
                    body, context: DecodeContext(vault: vault, requireVerifiedPortfolioOwners: true)
                  ), decoded.actions.count == body.count,
                  case .transfer(let payment) = decoded.actions.last,
                  !decoded.flags.contains(where: { $0.severity == .danger })
            else { throw WebsiteRequestError.unsupported }
            if body.count == 2 {
                guard case .tokenAccountCreate = decoded.actions[0] else { throw WebsiteRequestError.unsupported }
            }
            action = .transfer(payment)
        }

        // A canonical compact message excludes the site's transient blockhash
        // and table placement, so a retry cannot bypass the duplicate check.
        let compact = try StoredMessageCodec.compile(
            vault: vault, blockhash: SquadsPda.systemProgramId, instructions: body
        )
        guard let encoded = compact.compactHex else { throw WebsiteRequestError.malformed }
        intentDigest = ByteCodec.sha256Hex(try ByteCodec.hexDecode(encoded))
    }

    func recheck(rpc: SolanaRpcClient, minimum: UInt64) async throws {
        guard !hasBudget else { throw WebsiteRequestError.budget }
        let current = try await WebsiteAccountProof.read(
            transaction, multisig: multisig, creator: creator, rpc: rpc, minimum: max(minimum, proof.slot)
        )
        guard current.endpoints == proof.endpoints, current.tables == proof.tables,
              rpc.sameAccount(current.multisig, proof.multisig) else { throw WebsiteRequestError.changed }
        try await rpc.verifyWebsiteBlockhash(transaction.blockhash, slot: current.slot)
        try Task.checkCancellation()
    }
}

extension WebsiteTransaction {
    public func inspect(
        multisig: String, vaultIndex: UInt8, creator: String, rpc: SolanaRpcClient
    ) async throws -> WebsiteRequest {
        guard try SquadsPda.vault(multisig: multisig, index: vaultIndex).address == vault,
              creator != vault, creator != multisig else { throw WebsiteRequestError.signer }
        let proof = try await WebsiteAccountProof.read(self, multisig: multisig, creator: creator, rpc: rpc, minimum: 0)
        try Task.checkCancellation()
        return try WebsiteRequest(
            transaction: self, multisig: multisig, vaultIndex: vaultIndex, creator: creator, proof: proof
        )
    }
}

struct WebsiteAccountProof: Sendable, Equatable {
    let slot: UInt64
    let endpoints: [String]
    let multisig: RpcAccountInfo
    let tables: [LookupTableAccount]

    static func read(
        _ packet: WebsiteTransaction, multisig: String, creator: String, rpc: SolanaRpcClient,
        minimum: UInt64
    ) async throws -> Self {
        try await rpc.verifyMainnet()
        let keys = packet.message.addressTableLookups.map(\.accountKey)
        guard Set(keys).isDisjoint(with: [multisig, creator, SquadsPda.programId]) else {
            throw WebsiteRequestError.lookup
        }
        let receipt = try await rpc.readVerified([multisig] + keys, commitment: .confirmed, minContextSlot: minimum)
        guard receipt.read.match, receipt.accounts.count == keys.count + 1,
              let account = receipt.accounts[0], account.slot > 0, account.slot >= minimum,
              let roster = try? SquadsAccounts.decodeVerifiedMultisig(account),
              roster.members.contains(where: { $0.key == creator && $0.permissions.canInitiate })
        else { throw WebsiteRequestError.membership }
        let tables = try keys.enumerated().map { index, key -> LookupTableAccount in
            guard let row = receipt.accounts[index + 1], row.address == key, row.slot >= minimum,
                  let table = try? LookupTables.decode(row),
                  table.deactivationSlot == String(UInt64.max), table.lastExtendedSlot < row.slot,
                  table.lastExtendedSlot < account.slot else { throw WebsiteRequestError.lookup }
            return table
        }
        return Self(slot: account.slot, endpoints: receipt.read.endpoints, multisig: account, tables: tables)
    }
}
