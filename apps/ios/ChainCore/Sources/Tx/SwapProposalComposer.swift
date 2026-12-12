import Foundation

/// Immutable unsigned proposal. The underlying vault review cannot be submitted
/// through the ordinary vault composer, whose registry refuses Jupiter imports.
public struct ReviewedSwapProposal: Equatable, Sendable {
    public let request: SwapRequest
    public let proposal: ReviewedVaultProposal
    public let effects: SwapEffects
    let snapshot: SwapAccounts
}

public struct SwapProposalComposer: Sendable {
    let rpc: SolanaRpcClient
    let client: JupiterBuildClient
    var vaultComposer: VaultProposalComposer { VaultProposalComposer(rpc: rpc) }

    public init(rpc: SolanaRpcClient, client: JupiterBuildClient = JupiterBuildClient()) {
        self.rpc = rpc
        self.client = client
    }

    public func funds(multisig: String, index: UInt8, sell: SwapAsset, buy: SwapAsset) async throws -> SwapFunds {
        let vault = try SquadsPda.vault(multisig: multisig, index: index).address
        let keys = try SwapFunds.keys(vault: vault, sell: sell, buy: buy)
        async let network: Void = rpc.verifyMainnet()
        async let reserve = rpc.verifiedRent(byteCount: 0)
        async let rent = rpc.verifiedRent(byteCount: 165)
        let read = try await rpc.swapAccounts(keys + [multisig], minContextSlot: 0)
        try await network
        guard let account = read.accounts.last ?? nil else { throw VaultProposalError.vault }
        _ = try SquadsAccounts.decodeVerifiedMultisig(account)
        return try await SwapFunds.verify(
            vault: vault, sell: sell, buy: buy, accounts: SwapAccounts.index(read), reserve: reserve, rent: rent
        )
    }

    public func prepare(_ request: SwapRequest) async throws -> ReviewedSwapProposal {
        let quote = request.quote
        try quote.check()
        let read = try await rpc.readVerified([quote.input.multisig], commitment: .confirmed)
        let index = try vaultComposer.nextIndex(account: read.accounts[0], creator: request.creator)
        let hash = try await rpc.readVerifiedLatestBlockhash(commitment: .confirmed)
        return try await review(request, index: index, hash: hash, previous: nil)
    }

    /// Re-run after the hold and after sign-only wallet return. A new quote only
    /// tests drift. The frozen bytes, account mapping, floor and blockhash cannot change.
    public func revalidate(_ previous: ReviewedSwapProposal) async throws {
        try await revalidate(previous, website: nil)
    }

    func revalidate(_ previous: ReviewedSwapProposal, website: WebsiteRequest?) async throws {
        let quote = previous.request.quote
        try quote.check()
        async let price = client.freshPrice(quote.swap, input: quote.input)
        let fresh = try await review(
            previous.request, index: previous.proposal.built.transactionIndex,
            hash: previous.proposal.blockhash, previous: previous
        )
        let current = try await price
        if let website { try website.checkMarket(current) }
        try current.check(slot: fresh.effects.slot)
        try quote.check(slot: fresh.effects.slot)
        try Task.checkCancellation()
    }

    private func review(
        _ request: SwapRequest, index: String, hash: VerifiedBlockhash, previous: ReviewedSwapProposal?
    ) async throws -> ReviewedSwapProposal {
        try Task.checkCancellation()
        let quote = request.quote
        let input = quote.input
        let swap = quote.swap
        let creator = request.creator
        let multisig = input.multisig
        let tx = try SquadsPda.transaction(multisig: multisig, index: index).address
        let proposal = try SquadsPda.proposal(multisig: multisig, index: index).address
        let minimum = max(hash.primarySlot, hash.secondarySlot, previous?.effects.slot ?? 0)
        try quote.check(slot: minimum)
        guard let second = rpc.verificationEndpoint, [rpc.endpoint, second] == hash.endpoints else { throw SwapError.changed }
        let snapshot = try await SwapAccounts.read(
            rpc: rpc, input: input, swap: swap, member: creator, tableKeys: quote.lookupTables,
            records: [tx, proposal], minimum: minimum
        )
        if let previous { try snapshot.compare(previous.snapshot, rpc: rpc) }
        let accounts = snapshot.accounts
        guard let squad = accounts[multisig], let wallet = accounts[creator],
              try vaultComposer.nextIndex(account: squad, creator: creator) == index,
              accounts[tx] == nil, accounts[proposal] == nil else { throw SwapError.changed }
        let record = try SquadsAccounts.decodeVerifiedMultisig(squad)
        let inner = VaultProposalRequest(
            multisig: multisig, creator: creator, vaultIndex: input.vaultIndex, instructions: swap.instructions
        )
        let built = try VaultProposalBuilder.build(
            inner, transactionIndex: index, blockhash: hash.blockhash, swap: swap, tables: snapshot.tables
        )
        if let previous, built != previous.proposal.built { throw SwapError.changed }
        let slot = snapshot.slot
        async let fee = rpc.verifiedFee(for: built.transaction, minContextSlot: slot)
        async let outer = rpc.simulatePair(
            transaction: built.transaction, accounts: [creator, tx, proposal, multisig], minContextSlot: slot
        )
        async let innerResult = snapshot.simulate(swap: swap, rpc: rpc, transaction: built.simulation)
        let (cost, creation, (effects, changes)) = try await (fee, outer, innerResult)
        let rents = try await vaultComposer.verifyCreation(
            address: multisig, index: index, multisig: record, wallet: wallet, fee: cost,
            reserve: snapshot.funds.reserve, pair: creation
        ) { account in
            let stored = try SquadsAccounts.decodeVerifiedVaultTransaction(account, multisig: multisig, index: index)
            guard stored.creator == creator, stored.vaultIndex == input.vaultIndex,
                  stored.ephemeralSignerBumps.isEmpty, stored.message == built.message else { throw SwapError.effects }
        }
        if let previous {
            guard cost == previous.proposal.feeLamports, rents.0 == previous.proposal.transactionRentLamports,
                  rents.1 == previous.proposal.proposalRentLamports else { throw SwapError.changed }
        }
        try await vaultComposer.verifyExpiry(hash)
        try quote.check(slot: effects.slot)
        try Task.checkCancellation()
        let review = ReviewedVaultProposal(
            built: built, transfer: nil, blockhash: hash, threshold: record.threshold, timeLock: record.timeLock,
            feeLamports: cost, transactionRentLamports: rents.0, proposalRentLamports: rents.1,
            creatorLamports: try VaultTransferPlanner.lamports(wallet), changes: changes, slot: slot, before: accounts
        )
        return ReviewedSwapProposal(request: request, proposal: review, effects: effects, snapshot: snapshot)
    }
}
