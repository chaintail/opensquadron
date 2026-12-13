import Foundation

/// One confirmed pair of reads for the squadron and its nine supported
/// Jupiter position addresses. No portfolio API or wallet permission is
/// needed to discover a holding. USDT shorts are listed for review only.
public struct JupiterInventory: Sendable, Equatable {
    public struct Holding: Sendable, Identifiable, Equatable {
        public var id: String { account }
        public let account: String
        public let symbol: String
        public let side: Side
        public let notionalUSD: String
        public let collateralUnit: String
        public let target: JupiterTarget?
    }
    public let multisig: String
    public let vault: String
    public let vaultIndex: UInt8
    public let positions: [Holding]
    public let slot: UInt64
    public let endpoints: [String]
}

extension JupiterProposalComposer {
    public func inventory(multisig: String, vaultIndex: UInt8) async throws -> JupiterInventory {
        let vault = try SquadsPda.vault(multisig: multisig, index: vaultIndex).address
        var items: [(market: JupiterMarket, usdt: Bool, key: String)] = []
        for symbol in ["SOL", "BTC", "ETH"] {
            for (side, usdt) in [(Side.long, false), (.short, false), (.short, true)] {
                let market = try JupiterMarket(symbol: symbol, side: side)
                items.append((market, usdt, try market.position(vault, usdt: usdt).address))
            }
        }
        try await rpc.verifyMainnet()
        let keys = [multisig] + items.map(\.key)
        guard Set(keys).count == 10 else { throw JupiterPositionError.account }
        let verified = try await rpc.swapAccounts(keys, minContextSlot: 0)
        let rows = SwapAccounts.index(verified)
        guard let squad = rows[multisig] else { throw JupiterPositionError.account }
        _ = try SquadsAccounts.decodeVerifiedMultisig(squad)
        var matches = [JupiterInventory.Holding]()
        for (market, usdt, key) in items {
            guard let row = rows[key] else { continue }
            let position = try JupiterHoldingState(row, owner: vault, market: market, usdt: usdt)
            guard position.size > 0 else { continue }
            let target: JupiterTarget? = try usdt ? nil : JupiterTarget(
                multisig: multisig, vaultIndex: vaultIndex, market: market, opening: false
            )
            matches.append(.init(
                account: key, symbol: market.symbol, side: market.side, notionalUSD: position.size.text(),
                collateralUnit: target?.collateralUnit ?? "USDT", target: target
            ))
        }
        try Task.checkCancellation()
        return JupiterInventory(
            multisig: multisig, vault: vault, vaultIndex: vaultIndex, positions: matches, slot: squad.slot,
            endpoints: verified.read.endpoints
        )
    }

    /// Early feedback while planning. Preparing, holding and returning from
    /// the wallet repeat this scan against their own newer, anchored reads.
    public func checkOutstanding(_ desk: JupiterDesk) async throws {
        guard let second = rpc.verificationEndpoint, [rpc.endpoint, second] == desk.endpoints
        else { throw JupiterPositionError.changed }
        let target = desk.target
        let fresh = try await rpc.swapAccounts([target.multisig], minContextSlot: desk.slot)
        guard let info = fresh.accounts.first ?? nil, try info.decodedData() == desk.multisigBytes else {
            throw JupiterPositionError.changed
        }
        let squad = try SquadsAccounts.decodeVerifiedMultisig(info)
        _ = try await JupiterPending.check(
            rpc: rpc, multisig: target.multisig, owner: target.vault, market: target.market,
            opening: target.opening, squad: squad, minimum: info.slot
        )
    }
}
