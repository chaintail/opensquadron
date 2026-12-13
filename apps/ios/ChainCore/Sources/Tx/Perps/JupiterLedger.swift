import Foundation

struct JupiterValidation: Sendable {
    let member: String
    let order: JupiterRequest
    let stored: VerifiedProposalState?
}

/// The account lists are deliberately grouped by purpose. The token balance,
/// vault SOL, position and all proposal records fit in one ten-key read. Market
/// accounts are fetched concurrently on both providers, not from the server.
struct JupiterLedger: Sendable, Equatable {
    let desk: JupiterDesk
    let rows: [String: RpcAccountInfo]
    let programs: [String: RpcAccountInfo]
    let squad: MultisigAccount
    let slot: UInt64

    static func load(
        rpc: SolanaRpcClient, target: JupiterTarget, minimum: UInt64, validation: JupiterValidation?,
        clock: @Sendable () -> Int64
    ) async throws -> Self {
        let owner = target.vault, market = target.market
        let token = try VaultTransferPlanner.associated(owner: owner, mint: market.mint, program: DecodePrograms.token)
        let scoped = try target.opening ? market.exposureAccounts(owner) : Set([target.account])
        let initial = try await rpc.swapAccounts([target.multisig, owner] + scoped.sorted(), minContextSlot: minimum)
        let initialRows = SwapAccounts.index(initial)
        guard let squadRow = initialRows[target.multisig] else { throw VaultProposalError.vault }
        let squad = try SquadsAccounts.decodeVerifiedMultisig(squadRow)
        var floor = squadRow.slot
        for address in scoped where address != target.account {
            if let other = initialRows[address] {
                let record = try JupiterWire(other, minimum: 210, discriminator: [170,188,143,228,122,64,247,208])
                guard record.key(8) == owner, record.key(40) == JupiterPerpsDecoder.pool,
                      record.key(72) == market.custody, record.number(161) == 0
                else { throw JupiterPositionError.occupied }
            }
        }
        var keys = [target.multisig, owner, token, market.mint, target.account]
        var checkedPrograms: [String: RpcAccountInfo] = [:]
        if let check = validation {
            let order = check.order
            guard order.vault == owner, order.position == target.account, order.market == market,
                  order.entering == target.opening, order.tokenAccount == token,
                  try SquadsPda.isOnCurve(address: check.member) else { throw JupiterPositionError.account }
            let index = String(order.index)
            let tx = try SquadsPda.transaction(multisig: target.multisig, index: index).address
            let proposal = try SquadsPda.proposal(multisig: target.multisig, index: index).address
            keys += [check.member, tx, proposal, order.request.address, order.escrow]
            async let programs = readPrograms(rpc, minSlot: squadRow.slot)
            async let pending = JupiterPending.check(
                rpc: rpc, multisig: target.multisig, owner: owner, market: market, opening: target.opening,
                squad: squad, minimum: squadRow.slot, excluding: check.stored?.transactionIndex
            )
            checkedPrograms = try await programs
            let checkedSlot = try await pending
            floor = max(checkedSlot, checkedPrograms.values.map(\.slot).max() ?? floor)
        }
        guard Set(keys).count == keys.count, keys.count <= 10 else { throw JupiterPositionError.account }
        let marketKeys = [JupiterPerpsDecoder.pool, JupiterPerpsDecoder.usdcCustody]
            + JupiterPerpsDecoder.custodies.values.sorted()
        let config = try await rpc.swapAccounts(marketKeys, minContextSlot: floor)
        var markets = SwapAccounts.index(config)
        let quoteAssets = try marketKeys.dropFirst().map { key -> JupiterCustody in
            let symbol = JupiterPerpsDecoder.custodies.first(where: { $0.value == key })?.key
            let mint = symbol.flatMap { JupiterPerpsDecoder.custodyMints[$0] } ?? JupiterPerpsDecoder.usdcMint
            let decimals: UInt8 = symbol == nil ? 6 : (symbol == "SOL" ? 9 : 8)
            return try JupiterCustody(markets[key], key: key, mint: mint, decimals: decimals)
        }
        guard let pool = markets[JupiterPerpsDecoder.pool] else { throw JupiterPositionError.market }
        let feeds = quoteAssets.map(\.oracle)
        guard Set(feeds).count == feeds.count, Set(feeds).isDisjoint(with: marketKeys)
        else { throw JupiterPositionError.oracle }
        async let prices = rpc.swapAccounts(feeds, minContextSlot: pool.slot)
        let accountKeys = keys
        async let balances = rpc.swapAccounts(accountKeys, minContextSlot: pool.slot)
        let (oracle, verified) = try await (prices, balances)
        try Task.checkCancellation()
        let rows = SwapAccounts.index(verified)
        let now = clock()
        markets.merge(SwapAccounts.index(oracle)) { old, _ in old }
        // Market availability follows the same four required custodies as
        // venue-jupiter status. The stale USDT oracle is outside this route.
        for asset in quoteAssets {
            guard asset.decrease, !target.opening || asset.increase else { throw JupiterPositionError.market }
            _ = try JupiterMark(markets[asset.oracle], custody: asset, now: now)
        }
        let terms = try JupiterTerms(market: market, rows: markets, at: now)
        guard let current = rows[target.multisig], rpc.sameAccount(current, squadRow),
              rpc.sameAccount(rows[owner], initialRows[owner]), rpc.sameAccount(rows[target.account], initialRows[target.account]),
              VaultTransferPlanner.system(rows[owner]), let currency = rows[market.mint], currency.owner == DecodePrograms.token,
              let priceSlot = oracle.read.accounts.first?.slot,
              max(priceSlot, current.slot) - min(priceSlot, current.slot) <= BlockhashExpiry.nonAtomicSlotJitter,
              max(priceSlot, current.slot) - pool.slot <= BlockhashExpiry.nonAtomicSlotJitter
        else { throw JupiterPositionError.changed }
        let precision = try VaultTransferPlanner.mintPrecision(currency)
        guard precision.decimals == market.collateralDecimals else { throw VaultProposalError.mint }
        let amount = try rows[token].map {
            try SwapFunds.token($0, mint: market.mint, owner: owner, memberAccount: true)
        } ?? 0
        let position = try rows[target.account].map { try JupiterHoldingState($0, owner: owner, market: market) }
        if target.opening {
            guard (position?.size ?? 0) == 0 else { throw JupiterPositionError.occupied }
        } else {
            guard let position, position.size > 0 else { throw JupiterPositionError.changed }
            _ = try terms.projection(position)
        }
        if let check = validation {
            let order = check.order
            let index = String(order.index)
            let tx = try SquadsPda.transaction(multisig: target.multisig, index: index).address
            let proposal = try SquadsPda.proposal(multisig: target.multisig, index: index).address
            guard let wallet = rows[check.member], VaultTransferPlanner.system(wallet),
                  rows[order.request.address] == nil, rows[order.escrow] == nil
            else { throw JupiterPositionError.changed }
            if let state = check.stored {
                guard state.multisigAddress == target.multisig, state.transactionIndex == index,
                      state.transactionPda == tx, state.proposalPda == proposal, state.multisig == squad,
                      let stored = rows[tx], let record = rows[proposal],
                      try stored.decodedData() == state.vaultTransactionData,
                      try SquadsAccounts.decodeVerifiedVaultTransaction(
                        stored, multisig: target.multisig, index: index) == state.vaultTransaction,
                      try SquadsAccounts.decodeVerifiedProposal(
                        record, multisig: target.multisig, index: index) == state.proposal
                else { throw JupiterPositionError.changed }
            } else {
                guard rows[tx] == nil, rows[proposal] == nil,
                      try VaultProposalComposer(rpc: rpc).nextIndex(account: current, creator: check.member) == index
                else { throw JupiterPositionError.changed }
            }
        }
        let slot = max(current.slot, priceSlot)
        let desk = try JupiterDesk(
            target: target, tokenAccount: token, vaultLamports: VaultTransferPlanner.lamports(rows[owner]),
            rawTokens: amount, slot: slot, endpoints: verified.read.endpoints, timeLock: squad.timeLock,
            threshold: squad.threshold, proposers: Set(squad.members.filter(\.permissions.canInitiate).map(\.key)),
            terms: terms, position: position, positionBytes: rows[target.account]?.decodedData(),
            multisigBytes: current.decodedData(), mintState: precision.state, tokenBytes: rows[token]?.decodedData()
        )
        return Self(desk: desk, rows: rows, programs: checkedPrograms, squad: squad, slot: slot)
    }

    private static func readPrograms(_ rpc: SolanaRpcClient, minSlot: UInt64) async throws -> [String: RpcAccountInfo] {
        let venue = [JupiterPerpsDecoder.programId, JupiterMarket.doves]
        let programs = venue + [DecodePrograms.token, DecodePrograms.associatedToken, DecodePrograms.system]
        let read = try await rpc.swapAccounts(programs, minContextSlot: minSlot)
        var rows = SwapAccounts.index(read)
        let data = try programs.compactMap { address -> String? in
            guard let info = rows[address], info.executable else { throw JupiterPositionError.account }
            return try SwapAccounts.verifyProgram(info, strict: venue.contains(address))
        }
        guard let minimum = read.read.accounts.first?.slot, Set(data).count == data.count else {
            throw JupiterPositionError.account
        }
        let versions = try await rpc.swapAccounts(data.sorted(), minContextSlot: minimum, programHeaders: true)
        for item in versions.accounts {
            guard let item, item.owner == DecodePrograms.bpfUpgradeableLoader, !item.executable else {
                throw JupiterPositionError.account
            }
            let bytes = try item.decodedData()
            guard bytes.count == 45, bytes.prefix(4).elementsEqual([3,0,0,0]), bytes[12] <= 1,
                  bytes[4..<12].reversed().reduce(UInt64(0), { ($0 << 8) | UInt64($1) }) <= item.slot
            else { throw JupiterPositionError.account }
            rows[item.address] = item
        }
        return rows
    }

    func compare(_ previous: Self, rpc: SolanaRpcClient) throws {
        try desk.compare(previous.desk)
        guard programs.keys == previous.programs.keys, programs.allSatisfy({ rpc.sameAccount($1, previous.programs[$0]) })
        else { throw JupiterPositionError.changed }
        for (key, info) in previous.rows where key != desk.collateralMint {
            guard rpc.sameAccount(info, rows[key]) else { throw JupiterPositionError.changed }
        }
    }
}
