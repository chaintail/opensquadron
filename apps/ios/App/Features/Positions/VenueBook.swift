import ChainCore
import Foundation

enum MarketIssue: Error, Equatable, LocalizedError, Sendable {
    case server, unavailable, unsupported, address, terms, fees, mark, incomplete, prices, inconsistent

    var errorDescription: String? {
        switch self {
        case .server: return "A valuation server is needed for combined portfolio totals. You can still check Jupiter positions by vault."
        case .unavailable: return "The position read did not finish. Check the server and try again."
        case .unsupported: return "This read includes a market or venue the app can’t verify. Totals are unavailable."
        case .address: return "A position address, collateral mint or vault could not be verified."
        case .terms: return "One or more position amounts failed validation."
        case .fees: return "Accrued fees and net equity are missing. The app can’t calculate treasury risk."
        case .mark: return "A position has no usable mark price. Equity and risk are unavailable."
        case .incomplete: return "The server could not value every vault asset. Check Positions separately."
        case .prices: return "A vault holding has no current valuation. Totals are unavailable."
        case .inconsistent: return "The reported balances, prices or fees don’t reconcile. Refresh for a new read."
        }
    }
}

enum MarketClock {
    enum State: Equatable { case recent, old, unknown }

    static func state(_ at: Int64?, now: Int64, limit: Int64 = 60_000) -> State {
        guard let at, at > 0, now > 0, now - at >= -5_000 else { return .unknown }
        return now - at > limit ? .old : .recent
    }

    static func venue(_ times: VenueTimes?, empty: Bool, now: Int64) -> State {
        guard let times else { return .unknown }
        let received = state(times.receivedAt, now: now, limit: 120_000)
        let read = state(times.readAt, now: now, limit: 120_000)
        let mark = empty ? .recent : state(times.markAt, now: now)
        if [received, read, mark].contains(.old) { return .old }
        if [received, read, mark].contains(.unknown) { return .unknown }
        return .recent
    }
}

/// Pinned layouts match packages/venue-jupiter/src/read/accounts.ts. The owner
/// must be one of this squadron’s locally derived vaults, not just a label.
enum JupiterHolding {
    private static let usdtCustody = "4vkNeXiYEUizLdrpdPS1eC2mccyM4NUPRtERrk6ZETkk"

    static func collateral(_ position: PerpPosition) throws -> String {
        guard position.venue == .jupiter,
              let market = JupiterPerpsDecoder.custodies[position.symbol],
              let mint = JupiterPerpsDecoder.custodyMints[position.symbol] else { throw MarketIssue.unsupported }
        let choices: [(String, String, String)]
        if position.side == .long {
            choices = [(market, mint, position.symbol)]
        } else {
            choices = [
                (JupiterPerpsDecoder.usdcCustody, SwapAsset.usdc.mint, "USDC"),
                (usdtCustody, SwapAsset.usdt.mint, "USDT")
            ]
        }
        for (address, token, symbol) in choices {
            let expected = try SquadsPda.findProgramAddress(
                seeds: [
                    Data("position".utf8), try Base58.decodePublicKey(position.owner.value),
                    try Base58.decodePublicKey(JupiterPerpsDecoder.pool), try Base58.decodePublicKey(market),
                    try Base58.decodePublicKey(address), Data([position.side == .long ? 1 : 2])
                ],
                programId: JupiterPerpsDecoder.programId
            )
            if expected.address == position.account.value {
                guard position.collateralMint == nil || position.collateralMint?.value == token
                else { throw MarketIssue.address }
                return symbol
            }
        }
        throw MarketIssue.address
    }
}

struct VenuePosition: Identifiable, Sendable {
    struct Reference: Identifiable, Equatable, Sendable {
        let id: String
        let close: Bool
        let executed: Bool
    }

    let row: PerpPosition
    let vault: UInt8
    let collateral: String
    let equity: String?
    let references: [Reference]
    let belongsInTotals: Bool
    var id: String { row.account.value }

    static func matching(
        _ position: PerpPosition, vault: UInt8, multisig: String, proposals: [ProposalView]
    ) -> [Reference] {
        var matches: [Reference] = []
        for proposal in proposals where proposal.multisig.value == multisig && proposal.vaultIndex == Int64(vault) {
            let executed = proposal.status == .executed
            guard executed || proposal.status == .approved ||
                    (!proposal.stale && (proposal.status == .active || proposal.status == .draft)) else { continue }
            for action in proposal.actions {
                let close: Bool
                switch action {
                case .perpOpen(let open) where open.venue == position.venue && open.account == position.account &&
                    open.market == position.symbol && open.side == position.side: close = false
                case .perpClose(let exit) where exit.venue == position.venue && exit.account == position.account &&
                    exit.market == position.symbol && exit.side == position.side: close = true
                default: continue
                }
                matches.append(Reference(id: proposal.index.value, close: close, executed: executed))
                break
            }
        }
        return matches.sorted { (UInt64($0.id) ?? 0) > (UInt64($1.id) ?? 0) }
    }

    init(row: PerpPosition, vault: UInt8, multisig: String, proposals: [ProposalView]) throws {
        let collateral = try JupiterHolding.collateral(row)
        let values = [
            row.sizeBase, row.notionalUsd, row.entryPrice, row.markPrice, row.collateralUsd,
            row.liquidationPrice, row.health, row.leverage
        ] + [row.accruedFeesUsd, row.closeFeeUsd].compactMap { $0 }
        guard values.allSatisfy({ $0.value.utf8.count <= 80 && ExactMath.compare($0.value, "0") >= 0 }),
              row.unrealizedPnlUsd.value.utf8.count <= 80, (row.equityUsd?.value.utf8.count ?? 0) <= 80
        else { throw MarketIssue.terms }
        let links = Self.matching(row, vault: vault, multisig: multisig, proposals: proposals)
        let filled = (row.pending?.state ?? "filled") == "filled"
        let held = filled || links.first(where: \.executed)?.close == true
        if held {
            guard ExactMath.compare(row.markPrice.value, "0") > 0 else { throw MarketIssue.mark }
            guard [row.sizeBase, row.notionalUsd, row.entryPrice].allSatisfy({ ExactMath.compare($0.value, "0") > 0 })
            else { throw MarketIssue.terms }
        }
        if held, let fees = row.accruedFeesUsd {
            let net = try KitNumber.sum([
                row.collateralUsd.value, row.unrealizedPnlUsd.value, ExactMath.multiply(fees.value, "-1")
            ])
            if let reported = row.equityUsd, try KitNumber.compare(net, reported.value) != 0 {
                throw MarketIssue.inconsistent
            }
            equity = net
        } else if held, let reported = row.equityUsd {
            let beforeFees = try KitNumber.sum([row.collateralUsd.value, row.unrealizedPnlUsd.value])
            guard try KitNumber.compare(reported.value, beforeFees) <= 0 else { throw MarketIssue.inconsistent }
            equity = reported.value
        } else { equity = nil }
        self.row = row
        self.vault = vault
        self.collateral = collateral
        references = links
        belongsInTotals = held
    }

    var coverage: String { ExactMath.multiply(row.health.value, "100") }
    var maintenanceWarning: String? {
        if ExactMath.compare(coverage, "100") <= 0 { return "At or below estimated maintenance" }
        if ExactMath.compare(coverage, "120") < 0 { return "Less than a 20% maintenance cushion" }
        if ExactMath.compare(coverage, "150") < 0 { return "Review maintenance cushion" }
        return nil
    }

    var distance: String? {
        guard ExactMath.compare(row.liquidationPrice.value, "0") > 0, ExactMath.compare(row.markPrice.value, "0") > 0
        else { return nil }
        let change = ExactMath.sum([row.liquidationPrice.value, ExactMath.multiply(row.markPrice.value, "-1")])
        return ExactMath.sharePercent(part: change, of: row.markPrice.value, places: 6)
    }
}

struct VenueBook: Sendable {
    let rows: [VenuePosition]
    let held: [VenuePosition]
    let gross: String
    let collateral: String
    let pnl: String
    let fees: String?
    let equity: String?
    let times: VenueTimes?

    init(
        multisig: String, positions: [PerpPosition], owners: [String: UInt8],
        proposals: [ProposalView], times: VenueTimes?
    ) throws {
        guard positions.count <= 2_304, Set(positions.map(\.account)).count == positions.count else {
            throw MarketIssue.address
        }
        var result: [VenuePosition] = []
        var known = Set<String>()
        for row in positions {
            try Task.checkCancellation()
            guard let index = owners[row.owner.value] else { throw MarketIssue.address }
            if known.insert(row.owner.value).inserted {
                guard try SquadsPda.vault(multisig: multisig, index: index).address == row.owner.value
                else { throw MarketIssue.address }
            }
            result.append(try VenuePosition(row: row, vault: index, multisig: multisig, proposals: proposals))
        }
        rows = result.sorted {
            let cmp = ExactMath.compare($0.row.notionalUsd.value, $1.row.notionalUsd.value)
            return cmp == 0 ? $0.id < $1.id : cmp > 0
        }
        held = rows.filter(\.belongsInTotals)
        gross = try KitNumber.sum(held.map(\.row.notionalUsd.value))
        collateral = try KitNumber.sum(held.map(\.row.collateralUsd.value))
        pnl = try KitNumber.sum(held.map(\.row.unrealizedPnlUsd.value))
        if held.allSatisfy({ $0.row.accruedFeesUsd != nil }) {
            fees = try KitNumber.sum(held.compactMap { $0.row.accruedFeesUsd?.value })
        } else { fees = nil }
        if held.allSatisfy({ $0.equity != nil }) {
            equity = try KitNumber.sum(held.compactMap(\.equity))
        } else { equity = nil }
        self.times = times
    }
}
