import ChainCore
import Foundation

struct RiskLeg: Identifiable, Sendable {
    let id: String
    let spot: String
    let perp: String
    let net: String
    let gross: String
    let share: String?

    var concentration: String? { share.map(ExactMath.abs) }
    var stable: Bool { id == "USDC" || id == "USDT" }
    var concentrated: Bool {
        guard !stable, let concentration else { return false }
        return ExactMath.compare(concentration, "50") > 0
    }
}

struct StressEstimate: Identifiable, Sendable {
    let id: String
    let change: String
    let percent: String
    let total: String
}

struct SpotReading: Identifiable, Sendable {
    let id: String
    let asset: String
    let balance: ValuedBalance
    let price: ReadingExact
    let amount: String
    let value: String

    /// The mint determines asset identity. An unlisted mint with its own positive
    /// reading keeps its address, even if metadata claims it is a stablecoin.
    static func symbol(_ mint: String, decimals: Int64) throws -> String {
        let known: (String, Int64)?
        switch mint {
        case "SOL", SwapAsset.wrapped.tokenMint: known = ("SOL", 9)
        case SwapAsset.usdc.mint: known = ("USDC", 6)
        case SwapAsset.usdt.mint: known = ("USDT", 6)
        default:
            if mint == JupiterPerpsDecoder.custodyMints["BTC"] { known = ("BTC", 8) }
            else if mint == JupiterPerpsDecoder.custodyMints["ETH"] { known = ("ETH", 8) }
            else { known = nil }
        }
        if let known {
            guard known.1 == decimals else { throw MarketIssue.inconsistent }
            return known.0
        }
        guard (try? Base58.decodePublicKey(mint)) != nil else { throw MarketIssue.address }
        return mint
    }

    init(_ balance: ValuedBalance) throws {
        guard balance.holder.value == "vault",
              let price = balance.price, let reported = balance.valueUsd,
              price.value.value.utf8.count <= 80, reported.value.utf8.count <= 400,
              (0...255).contains(balance.asset.decimals), price.observedAt > 0,
              try KitNumber.compare(price.value.value, "0") > 0 else { throw MarketIssue.prices }
        let amount = try KitNumber.rawToExact(balance.amount.value, decimals: Int(balance.asset.decimals))
        let value = ExactMath.multiply(amount, price.value.value)
        guard try KitNumber.compare(value, reported.value) == 0 else { throw MarketIssue.inconsistent }
        self.balance = balance
        self.price = price
        self.amount = amount
        self.value = value
        asset = try Self.symbol(balance.asset.mint.value, decimals: balance.asset.decimals)
        id = "\(balance.vaultIndex)/\(balance.asset.mint.value)"
    }

    func state(now: Int64) -> MarketClock.State {
        if price.stale { return .old }
        let observed = MarketClock.state(price.observedAt, now: now)
        let source = MarketClock.state(price.sourceAt, now: now)
        if observed == .old || source == .old { return .old }
        if observed == .unknown || source == .unknown { return .unknown }
        return .recent
    }
}

/// Local reconstruction of packages/risk/{nav,hedge}. The two display reads
/// can be at different slots. Avoid mixing an aggregate from one with the
/// individual position rows of the other. No projected values authorize a trade.
struct RiskPortfolio: Sendable {
    let observedAt: Int64
    let spot: [SpotReading]
    let vaults: String
    let heldAtVenue: String
    let nav: String
    let reserves: String
    let legs: [RiskLeg]
    let leverage: String?
    let margin: String?
    let stress: [StressEstimate]
    let differsFromOverview: Bool

    private struct Amounts {
        var spot: [String] = []
        var signed: [String] = []
        var gross: [String] = []
    }

    init(overview: SquadronOverview, venue: VenueBook) throws {
        guard let equity = venue.equity else { throw MarketIssue.fees }
        guard overview.observedAt > 0, overview.balances.count <= 4_096, overview.navUsd.value.utf8.count <= 400
        else { throw MarketIssue.prices }
        let vaults = overview.snapshot.vaults
        guard Set(vaults.map(\.index)).count == vaults.count else { throw MarketIssue.address }
        let owners = Dictionary(uniqueKeysWithValues: vaults.map { ($0.index, $0.address) })
        var amounts: [String: Amounts] = [:]
        var readings: [SpotReading] = []
        var seen = Set<String>()
        for row in overview.balances where row.amount.value != "0" {
            try Task.checkCancellation()
            guard owners[row.vaultIndex] == row.owner else { throw MarketIssue.address }
            let read = try SpotReading(row)
            guard seen.insert(read.id).inserted else { throw MarketIssue.inconsistent }
            readings.append(read)
            amounts[read.asset, default: Amounts()].spot.append(read.value)
        }
        for position in venue.held {
            let row = position.row
            guard owners[Int64(position.vault)] == row.owner else { throw MarketIssue.address }
            let amount = row.notionalUsd.value
            let signed = row.side == .short ? ExactMath.multiply(amount, "-1") : amount
            amounts[row.symbol, default: Amounts()].signed.append(signed)
            amounts[row.symbol, default: Amounts()].gross.append(amount)
        }

        let vaultValue = try KitNumber.sum(readings.map(\.value))
        let net = try KitNumber.sum([vaultValue, equity])
        let positive = try KitNumber.compare(net, "0") > 0
        let exposures = try amounts.map { symbol, amount in
            let spot = try KitNumber.sum(amount.spot)
            let perp = try KitNumber.sum(amount.signed)
            let gross = try KitNumber.sum(amount.gross + [spot])
            let total = try KitNumber.sum([spot, perp])
            return RiskLeg(
                id: symbol, spot: spot, perp: perp, net: total, gross: gross,
                share: positive ? ExactMath.sharePercent(part: total, of: net, places: 8) : nil
            )
        }.sorted {
            let cmp = ExactMath.compare(ExactMath.abs($0.net), ExactMath.abs($1.net))
            return cmp == 0 ? $0.id < $1.id : cmp > 0
        }

        self.observedAt = overview.observedAt
        self.spot = readings
        self.vaults = vaultValue
        heldAtVenue = equity
        nav = net
        reserves = try KitNumber.sum(readings.filter { $0.asset == "USDC" }.map(\.value))
        legs = exposures
        differsFromOverview = try KitNumber.compare(net, overview.navUsd.value) != 0
        if positive {
            let gross = try KitNumber.sum(exposures.map(\.gross))
            leverage = ExactMath.divide(gross, net, places: 8, rounding: .halfEven)
            margin = ExactMath.sharePercent(part: venue.collateral, of: net, places: 8)
            let exposed = try KitNumber.sum(exposures.filter { !$0.stable }.map(\.net))
            stress = try ["-20", "20"].map { move in
                let change = ExactMath.multiply(exposed, ExactMath.multiply(move, "0.01"))
                return StressEstimate(
                    id: move, change: change,
                    percent: ExactMath.sharePercent(part: change, of: net, places: 8),
                    total: try KitNumber.sum([net, change])
                )
            }
        } else {
            leverage = nil
            margin = nil
            stress = []
        }
    }

    func state(now: Int64) -> MarketClock.State {
        let readings = spot.map { $0.state(now: now) } + [MarketClock.state(observedAt, now: now, limit: 120_000)]
        if readings.contains(.old) { return .old }
        if readings.contains(.unknown) { return .unknown }
        return .recent
    }

    /// An empty or zero spend has no estimated runway. Spend is only used on
    /// this device and is never inferred from on-chain transfers.
    static func monthlySpend(_ raw: String, separator: String) -> String? {
        let input = SendAmount.canonical(raw.trimmingCharacters(in: .whitespacesAndNewlines), separator: separator)
        guard input.utf8.count <= 15, let parsed = try? KitNumber.parse(input),
              !parsed.negative, parsed.whole.count <= 12, parsed.fraction.count <= 2 else { return nil }
        return try? KitNumber.sum([input])
    }

    func runway(_ spend: String?) -> String? {
        guard let spend, ExactMath.compare(spend, "0") > 0 else { return nil }
        return ExactMath.divide(reserves, spend, places: 1, rounding: .floor)
    }
}
