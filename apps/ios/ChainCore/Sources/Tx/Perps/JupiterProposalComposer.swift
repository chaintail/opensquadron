import Foundation

public struct ReviewedJupiterProposal: Equatable, Sendable {
    public let request: JupiterProposalRequest
    public let proposal: ReviewedVaultProposal
    public let rent: JupiterRent
    public let requestAddress: String
    public let escrow: String
    public var checked: JupiterDesk { ledger.desk }
    let ledger: JupiterLedger
}

public struct JupiterProposalComposer: Sendable {
    let rpc: SolanaRpcClient
    let clock: @Sendable () -> Int64
    var vaultComposer: VaultProposalComposer { VaultProposalComposer(rpc: rpc) }

    public init(rpc: SolanaRpcClient) {
        self.init(rpc: rpc, clock: { Int64(Date().timeIntervalSince1970 * 1_000) })
    }

    init(rpc: SolanaRpcClient, clock: @escaping @Sendable () -> Int64) {
        self.rpc = rpc
        self.clock = clock
    }

    public func desk(_ target: JupiterTarget) async throws -> JupiterDesk {
        try await rpc.verifyMainnet()
        return try await JupiterLedger.load(
            rpc: rpc, target: target, minimum: 0, validation: nil, clock: clock
        ).desk
    }

    public func prepare(_ request: JupiterProposalRequest) async throws -> ReviewedJupiterProposal {
        guard request.plan.isCurrent(now: clock()) else { throw JupiterPositionError.stale }
        let target = request.plan.desk.target
        let first = try await rpc.readVerified(
            [target.multisig], commitment: .confirmed, minContextSlot: request.plan.desk.slot
        )
        let index = try vaultComposer.nextIndex(account: first.accounts[0], creator: request.creator)
        let hash = try await rpc.readVerifiedLatestBlockhash(commitment: .confirmed)
        return try await review(request, index: index, hash: hash, previous: nil)
    }

    public func revalidate(_ previous: ReviewedJupiterProposal) async throws {
        _ = try await review(
            previous.request, index: previous.proposal.built.transactionIndex,
            hash: previous.proposal.blockhash, previous: previous
        )
    }

    private func review(
        _ request: JupiterProposalRequest, index: String, hash: VerifiedBlockhash, previous: ReviewedJupiterProposal?
    ) async throws -> ReviewedJupiterProposal {
        try Task.checkCancellation()
        let plan = request.plan
        let member = request.creator
        let target = plan.desk.target
        guard plan.isCurrent(now: clock()), plan.sufficientTokens, let counter = UInt64(index),
              let second = rpc.verificationEndpoint, [rpc.endpoint, second] == hash.endpoints,
              hash.endpoints == plan.desk.endpoints else { throw JupiterPositionError.stale }
        try await rpc.verifyMainnet()
        let order = try plan.order(counter)
        let validation = JupiterValidation(member: member, order: order, stored: nil)
        let minimum = max(plan.desk.slot, hash.primarySlot, hash.secondarySlot, previous?.proposal.slot ?? 0)
        async let reserves = JupiterRent.read(
            rpc: rpc, position: plan.desk.position == nil, destination: plan.desk.tokenBytes == nil
        )
        let ledger = try await JupiterLedger.load(
            rpc: rpc, target: target, minimum: minimum, validation: validation, clock: clock
        )
        let rent = try await reserves
        try plan.check(ledger.desk, now: clock())
        guard let wallet = ledger.rows[member], ledger.desk.vaultLamports >= rent.total,
              ledger.desk.vaultLamports - rent.total >= rent.reserve else { throw VaultProposalError.rent }
        if let previous {
            try ledger.compare(previous.ledger, rpc: rpc)
            guard rent == previous.rent else { throw JupiterPositionError.changed }
        }
        let inner = VaultProposalRequest(
            multisig: target.multisig, creator: member, vaultIndex: target.vaultIndex, instructions: [order.instruction]
        )
        let built = try VaultProposalBuilder.build(inner, transactionIndex: index, blockhash: hash.blockhash)
        try order.check(built)
        if let previous, built != previous.proposal.built { throw JupiterPositionError.changed }
        let keys = [member, built.transactionAddress, built.proposalAddress, target.multisig]
        async let fee = rpc.verifiedFee(for: built.transaction, minContextSlot: ledger.slot)
        async let outer = rpc.simulatePair(transaction: built.transaction, accounts: keys, minContextSlot: ledger.slot)
        async let venue = order.simulate(
            transaction: built.simulation, rpc: rpc, before: ledger.rows, rent: rent, slot: ledger.slot, now: clock
        )
        let (cost, creation, (changes, slot)) = try await (fee, outer, venue)
        let rents = try await vaultComposer.verifyCreation(
            address: target.multisig, index: index, multisig: ledger.squad, wallet: wallet, fee: cost,
            reserve: rent.reserve, pair: creation
        ) { account in
            let record = try SquadsAccounts.decodeVerifiedVaultTransaction(account, multisig: target.multisig, index: index)
            guard record.creator == member, record.vaultIndex == target.vaultIndex,
                  record.ephemeralSignerBumps.isEmpty, record.message == built.message else {
                throw JupiterPositionError.simulation
            }
        }
        if let previous {
            guard cost == previous.proposal.feeLamports, rents.0 == previous.proposal.transactionRentLamports,
                  rents.1 == previous.proposal.proposalRentLamports else { throw JupiterPositionError.changed }
        }
        try await vaultComposer.verifyExpiry(hash)
        guard try await rpc.bothAcceptBlockhash(hash.blockhash, slot: slot) else { throw VaultProposalError.expired }
        try plan.check(ledger.desk, now: clock())
        try Task.checkCancellation()
        let review = try ReviewedVaultProposal(
            built: built, payments: nil, blockhash: hash, threshold: ledger.squad.threshold, timeLock: ledger.squad.timeLock,
            feeLamports: cost, transactionRentLamports: rents.0, proposalRentLamports: rents.1,
            creatorLamports: VaultTransferPlanner.lamports(wallet), changes: changes, slot: slot, before: ledger.rows
        )
        return ReviewedJupiterProposal(
            request: request, proposal: review, rent: rent, requestAddress: order.request.address,
            escrow: order.escrow, ledger: ledger
        )
    }
}
