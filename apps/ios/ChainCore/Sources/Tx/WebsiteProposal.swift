import Foundation

/// A review retains the exact website packet. Wallet preparation and return
/// must both revalidate this wrapper, including the originating table set.
public struct ReviewedWebsiteProposal: Equatable, Sendable {
    public let request: WebsiteRequest
    public let proposal: ReviewedVaultProposal
    public let swap: ReviewedSwapProposal?

    public func revalidate(rpc: SolanaRpcClient, client: JupiterBuildClient = JupiterBuildClient()) async throws {
        try await request.recheck(rpc: rpc, minimum: proposal.slot)
        if let swap {
            try await SwapProposalComposer(rpc: rpc, client: client).revalidate(swap, website: request)
        } else {
            try await VaultProposalComposer(rpc: rpc).revalidate(proposal)
        }
        try await request.recheck(rpc: rpc, minimum: proposal.slot)
    }
}

extension WebsiteRequest {
    /// The provider supplies a price comparison and its observation time only.
    /// Instructions, permissions, route, minimum and ALTs come from the reviewed
    /// packet after reconstruction on this device.
    public func prepare(
        rpc: SolanaRpcClient, client: JupiterBuildClient = JupiterBuildClient()
    ) async throws -> ReviewedWebsiteProposal {
        try await recheck(rpc: rpc, minimum: proof.slot)
        let reviewed: ReviewedVaultProposal
        let trade: ReviewedSwapProposal?
        let tables: [LookupTableAccount]
        switch action {
        case .swap(let swap):
            let input = try SwapInput(
                multisig: multisig, index: vaultIndex, sell: swap.sell, buy: swap.buy,
                raw: swap.amount, bps: swap.slippageBps
            )
            let market: SwapQuote
            do { market = try await client.freshPrice(swap, input: input) }
            catch SwapError.route { throw WebsiteRequestError.route }
            catch SwapError.changed { throw WebsiteRequestError.route }
            catch SwapError.price { throw WebsiteRequestError.route }
            try checkMarket(market)
            try Task.checkCancellation()
            tables = proof.tables
            let pinned = SwapQuote(
                input: input, swap: swap, lookupTables: tables.map(\.address), started: market.started,
                reportedImpact: market.reportedImpact, contextSlot: market.contextSlot, initiated: market.initiated
            )
            let request = SwapRequest(quote: pinned, creator: creator)
            let result = try await SwapProposalComposer(rpc: rpc, client: client).prepare(request)
            guard result.snapshot.tables == tables else { throw WebsiteRequestError.lookup }
            reviewed = result.proposal
            trade = result
        case .payments(let summary):
            reviewed = try await VaultProposalComposer(rpc: rpc).prepareWebsitePayments(self)
            guard reviewed.websitePayments?.summary == summary else { throw WebsiteRequestError.changed }
            trade = nil
            // Resolve website ALTs against both providers. A payment list fits
            // inline, so its stored message never depends on a mutable table.
            tables = []
        case .transfer:
            let request = VaultProposalRequest(
                multisig: multisig, creator: creator, vaultIndex: vaultIndex, instructions: instructions
            )
            reviewed = try await VaultProposalComposer(rpc: rpc).prepare(request)
            guard reviewed.transfer != nil else { throw WebsiteRequestError.unsupported }
            trade = nil
            tables = []
        }

        let built = reviewed.built
        let expected = try StoredMessageCodec.compile(
            vault: transaction.vault, blockhash: SquadsPda.systemProgramId, instructions: instructions, lookupTables: tables
        ).message
        guard reviewed.slot >= proof.slot, built.vault == transaction.vault, built.request.creator == creator,
              built.request.multisig == multisig, built.request.vaultIndex == vaultIndex, built.request.memo == nil,
              expected == built.message, built.transaction.requiredSigners == [creator],
              built.transaction.squadsInstructions == ["vault_transaction_create", "proposal_create"]
        else { throw WebsiteRequestError.changed }
        try await recheck(rpc: rpc, minimum: reviewed.slot)
        try trade?.request.quote.check(slot: reviewed.slot)
        return ReviewedWebsiteProposal(request: self, proposal: reviewed, swap: trade)
    }

    /// Both routes pass JupiterSwap.authenticate independently. All setup,
    /// cleanup, swap accounts, program IDs, venue order and data must agree.
    /// Only the contemporary output quote can differ, within both floors.
    func checkMarket(_ market: SwapQuote) throws {
        guard case .swap(let original) = action else { throw WebsiteRequestError.unsupported }
        let current = market.swap
        guard current.vault == original.vault, current.venues == original.venues,
              current.sell == original.sell, current.buy == original.buy,
              current.amount == original.amount, current.slippageBps == original.slippageBps,
              original.minimum <= current.quoted, current.minimum <= original.quoted,
              current.instructions.count == original.instructions.count else { throw WebsiteRequestError.route }
        for (before, now) in zip(original.instructions, current.instructions) {
            guard before.programId == now.programId, before.accounts == now.accounts else {
                throw WebsiteRequestError.route
            }
            if before.programId == JupiterSwap.program {
                // Only the audited V2 encoding is eligible for this comparison.
                // Direct uses an eight-byte discriminator. Shared adds one authority byte.
                let a = try ByteCodec.hexDecode(before.dataHex)
                let b = try ByteCodec.hexDecode(now.dataHex)
                let route = JupiterRouteBuilder(vault: transaction.vault)
                let offset = (a.starts(with: route.sharedV2) ? 9 : 8) + 8
                guard a.starts(with: route.directV2) || a.starts(with: route.sharedV2),
                      a.count == b.count, a.count >= offset + 8,
                      a.prefix(offset) == b.prefix(offset), a.dropFirst(offset + 8) == b.dropFirst(offset + 8),
                      a[offset..<(offset + 8)].reversed().reduce(UInt64(0), { ($0 << 8) | UInt64($1) }) == original.quoted,
                      b[offset..<(offset + 8)].reversed().reduce(UInt64(0), { ($0 << 8) | UInt64($1) }) == current.quoted
                else { throw WebsiteRequestError.route }
            } else if before != now { throw WebsiteRequestError.route }
        }
    }
}
