import Foundation

public extension SquadsAccounts {
    static func decodeVerifiedConfigTransaction(
        _ account: RpcAccountInfo, multisig: String, index: String
    ) throws -> ConfigTransactionAccount {
        let stored = try decodeConfigTransaction(account)
        let expected = try SquadsPda.transaction(multisig: multisig, index: index)
        guard account.address == expected.address, stored.bump == expected.bump,
              stored.multisig == multisig, stored.index == index, !stored.actions.isEmpty
        else { throw AccountDecodeError.identityMismatch("Configuration account does not match this proposal.") }
        return stored
    }
}

public struct ReviewedConfigProposal: Equatable, Sendable {
    public let request: ConfigProposalRequest
    public let transactionIndex: String
    public let transactionAddress: String
    public let proposalAddress: String
    public let transaction: UnsignedTransaction
    public let decoded: DecodedConfigTransaction
    public let blockhash: VerifiedBlockhash
    public let feeLamports: UInt64
    public let transactionRentLamports: UInt64
    public let proposalRentLamports: UInt64
    public let creatorLamports: UInt64
    public let slot: UInt64
    public var walletCostLamports: UInt64 { feeLamports + transactionRentLamports + proposalRentLamports }
    public var threshold: UInt16 { request.governance.account.threshold }
    public var timeLock: UInt32 { request.governance.account.timeLock }
    let before: [String: RpcAccountInfo]
}

enum ConfigProposalBuilder {
    static func build(
        multisig: String, creator: String, index: String, actions: [StoredConfigAction], blockhash: String
    ) throws -> UnsignedTransaction {
        let tx = try SquadsPda.transaction(multisig: multisig, index: index).address
        let proposal = try SquadsPda.proposal(multisig: multisig, index: index).address
        let create = try SquadsInstructions.build(
            builder: "createConfigTransactionCreateInstruction",
            accounts: .object([
                "multisig": .string(multisig), "transaction": .string(tx),
                "creator": .string(creator), "rentPayer": .string(creator)
            ]),
            args: .object(["args": .object([
                "actions": try StrictJSON.parse(JSONEncoder().encode(actions)), "memo": .null
            ])])
        )
        let propose = try SquadsInstructions.build(
            builder: "createProposalCreateInstruction",
            accounts: .object([
                "multisig": .string(multisig), "proposal": .string(proposal),
                "creator": .string(creator), "rentPayer": .string(creator)
            ]),
            args: .object(["args": .object(["transactionIndex": .string(index), "draft": .bool(false)])])
        )
        return try VaultProposalBuilder.unsigned(
            instructions: [create, propose].map(VaultProposalBuilder.resolved),
            payer: creator, blockhash: blockhash, signers: [creator], names: ["config_transaction_create", "proposal_create"]
        )
    }
}

/// The submitted transaction creates only the active proposal. Executing the
/// configuration is a later, independently reviewed, approved operation.
public struct ConfigProposalComposer: Sendable {
    private let rpc: SolanaRpcClient
    public init(rpc: SolanaRpcClient) { self.rpc = rpc }

    public func prepare(_ request: ConfigProposalRequest) async throws -> ReviewedConfigProposal {
        let hash = try await rpc.readVerifiedLatestBlockhash(commitment: .confirmed)
        return try await review(request, hash: hash, previous: nil)
    }

    public func revalidate(_ review: ReviewedConfigProposal) async throws {
        let current = try await self.review(review.request, hash: review.blockhash, previous: review)
        guard current.transaction == review.transaction, current.decoded == review.decoded,
              current.feeLamports == review.feeLamports,
              current.transactionRentLamports == review.transactionRentLamports,
              current.proposalRentLamports == review.proposalRentLamports
        else { throw VaultProposalError.changed }
    }

    private func review(
        _ input: ConfigProposalRequest, hash: VerifiedBlockhash, previous: ReviewedConfigProposal?
    ) async throws -> ReviewedConfigProposal {
        try Task.checkCancellation()
        let original = input.governance
        guard let second = rpc.verificationEndpoint, [rpc.endpoint, second] == hash.endpoints,
              hash.endpoints == original.endpoints, let prior = UInt64(original.account.transactionIndex), prior < UInt64.max
        else { throw VaultProposalError.changed }
        let minimum = max(previous?.slot ?? original.slot, max(hash.primarySlot, hash.secondarySlot))
        let state = try await GovernanceReader(rpc: rpc).read(
            multisig: input.multisig, hints: input.affectedLimits.map(\.id), minContextSlot: minimum
        )
        let fresh = try ConfigProposalRequest(governance: state, creator: input.creator, change: input.change)
        guard state.account == original.account, fresh.actions == input.actions,
              input.affectedLimits.allSatisfy({ old in
                  fresh.affectedLimits.contains { new in
                      new.id == old.id && new.account == old.account && new.decimals == old.decimals &&
                      new.tokenProgram == old.tokenProgram
                  }
              }) else { throw VaultProposalError.changed }
        let index = String(prior + 1)
        let tx = try SquadsPda.transaction(multisig: input.multisig, index: index).address
        let proposal = try SquadsPda.proposal(multisig: input.multisig, index: index).address
        let transaction = try ConfigProposalBuilder.build(
            multisig: input.multisig, creator: input.creator, index: index,
            actions: input.actions, blockhash: hash.blockhash
        )
        let outer = [input.creator, tx, proposal, input.multisig]
        let keys = Set(outer + additionalKeys(input))
        let result = try await rpc.readVerified(keys.sorted(), commitment: .confirmed, minContextSlot: state.slot)
        let before = Dictionary(uniqueKeysWithValues: result.accounts.compactMap { $0 }.map { ($0.address, $0) })
        guard let multisig = before[input.multisig], let wallet = before[input.creator],
              VaultTransferPlanner.system(wallet), try SquadsAccounts.decodeVerifiedMultisig(multisig) == original.account,
              before[tx] == nil, before[proposal] == nil
        else { throw VaultProposalError.changed }
        if let previous {
            guard transaction == previous.transaction else { throw VaultProposalError.changed }
            for key in keys where !rpc.sameAccount(previous.before[key], before[key]) {
                if case .addLimit(let terms) = input.change, terms.balance.mint == key { continue }
                throw VaultProposalError.changed
            }
        }
        let slot = multisig.slot
        let reserve = try await rpc.verifiedRent(byteCount: 0)
        let context = try validateAccounts(input, before: before, reserve: reserve)
        async let fee = rpc.verifiedFee(for: transaction, minContextSlot: slot)
        async let creation = rpc.simulatePair(transaction: transaction, accounts: outer, minContextSlot: slot)
        let (networkFee, pair) = try await (fee, creation)
        let common = VaultProposalComposer(rpc: rpc)
        let rents = try await common.verifyCreation(
            address: input.multisig, index: index, multisig: original.account, wallet: wallet,
            fee: networkFee, reserve: reserve, pair: pair
        ) { stored in
            let record = try SquadsAccounts.decodeVerifiedConfigTransaction(stored, multisig: input.multisig, index: index)
            guard record.creator == input.creator, record.actions == input.actions else { throw VaultProposalError.simulation }
        }
        guard let simulated = pair.0.accounts?[1] else { throw VaultProposalError.simulation }
        let decoded = try ConfigDecoder.decodeConfigTransaction(
            accountAddress: Address(tx), account: SquadsAccounts.decodeConfigTransaction(simulated),
            snapshot: original.snapshot(), context: context
        )
        guard decoded.actions.count == input.actions.count else { throw VaultProposalError.simulation }
        try await common.verifyExpiry(hash)
        return ReviewedConfigProposal(
            request: input, transactionIndex: index, transactionAddress: tx, proposalAddress: proposal,
            transaction: transaction, decoded: decoded, blockhash: hash, feeLamports: networkFee,
            transactionRentLamports: rents.0, proposalRentLamports: rents.1,
            creatorLamports: try VaultTransferPlanner.lamports(wallet), slot: slot, before: before
        )
    }

    private func additionalKeys(_ input: ConfigProposalRequest) -> [String] {
        var keys = input.affectedLimits.map(\.id)
        switch input.change {
        case .addMember(let member): keys.append(member.key)
        case .setRentCollector(let key): if let key { keys.append(key) }
        case .addLimit(let terms):
            let balance = terms.balance
            keys += [terms.address, balance.vault, balance.source] + terms.destinations + terms.members
            if balance.mint != "SOL" { keys.append(balance.mint) }
        default: break
        }
        return keys
    }

    private func validateAccounts(
        _ input: ConfigProposalRequest, before: [String: RpcAccountInfo], reserve: UInt64
    ) throws -> ConfigContext {
        var assets: [String: AssetRef] = [:]
        for limit in input.affectedLimits {
            guard let account = before[limit.id],
                  try SquadsAccounts.decodeVerifiedSpendingLimit(account, multisig: input.multisig) == limit.account
            else { throw VaultProposalError.changed }
            if let decimals = limit.decimals {
                assets[limit.mint] = AssetRef(mint: try AssetMint(limit.mint), decimals: Int64(decimals))
            }
        }
        switch input.change {
        case .addMember(let member):
            guard VaultTransferPlanner.system(before[member.key]) else { throw GovernanceError.member }
        case .setRentCollector(let key):
            if let key, !VaultTransferPlanner.system(before[key]) { throw GovernanceError.recipient }
        case .addLimit(let terms):
            let balance = terms.balance
            guard before[terms.address] == nil, try VaultTransferPlanner.balance(
                multisig: input.multisig, index: balance.vaultIndex, mint: balance.mint, accounts: before, reserve: reserve
            ) == balance else { throw VaultProposalError.changed }
            guard terms.members.allSatisfy({ VaultTransferPlanner.system(before[$0]) }) else { throw GovernanceError.beneficiary }
            guard terms.destinations.allSatisfy({ VaultTransferPlanner.system(before[$0]) }) else { throw GovernanceError.destination }
            assets[balance.mint] = AssetRef(mint: try AssetMint(balance.mint), decimals: Int64(balance.decimals))
        default: break
        }
        return ConfigContext(assets: assets)
    }
}
