import ChainCore
import Foundation

/// Selected vault filter on S06 Assets.
public enum VaultSelection: Hashable, Sendable {
    case all
    case vault(Int64)
}

/// One selectable vault entry.
public struct VaultOption: Identifiable, Equatable, Sendable {
    public let index: Int64
    public let address: String
    public let label: String

    public var id: Int64 { index }

    public var selectionLabel: String {
        let prefix = "Vault\(KitNumber.nbsp)\(index)"
        return label == prefix || label == "Vault \(index)" ? prefix : "\(prefix) · \(label)"
    }

    public init(index: Int64, address: String, label: String) {
        self.index = index
        self.address = address
        self.label = label
    }
}

/// Display row for one asset held in a vault.
public struct AssetRowModel: Identifiable, Equatable, Sendable {
    public let id: String
    public let symbol: String
    public let name: String?
    public let amountText: String
    public let reading: ReadingExact?
    public let priceText: String?
    public let valueUsd: String?
    public let valueText: String
    public let liquidityAdjustedText: String?
    public let share: String?
    public let shareText: String
}

/// Grouped vault holdings with exact USD total.
public struct HoldingsModel: Equatable, Sendable {
    public let rows: [AssetRowModel]
    public let totalUsd: String
    public let totalText: String
}

/// Display row for one venue account holding collateral/equity.
public struct VenueRowModel: Identifiable, Equatable, Sendable {
    public let id: String
    public let venue: VenueId
    public let name: String
    public let account: String
    public let equityUsd: String
    public let equityText: String
    public let pnlUsd: String
    public let pnlText: String
    public let pnlSign: Int
    public let isExperimental: Bool
}

/// Grouped venue accounts with exact USD total.
public struct VenueRowsModel: Equatable, Sendable {
    public let rows: [VenueRowModel]
    public let totalUsd: String
    public let totalText: String
}

/// Pure exact-decimal projections for S06 Assets, mirroring `apps/web/src/features/assets/model.ts`.
public enum AssetsLogic {
    private static let wellKnownNames: [String: String] = [
        "SOL": "Solana",
        "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": "USD Coin",
        "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB": "Tether USD",
    ]

    public static func venueName(_ venue: VenueId) -> String {
        switch venue {
        case .jupiter: return "Jupiter Perps"
        case .percolator: return "Percolator"
        case .phoenix: return "Phoenix"
        }
    }

    public static func freshMs(for source: Source) -> Int64 {
        switch source {
        case .coingecko, .cmc: return 300_000
        case .pyth, .jupiter, .dexscreener, .chain, .percolator, .phoenix: return 60_000
        }
    }

    public static func isOld(_ reading: ReadingExact, now: Int64) -> Bool {
        let at = reading.sourceAt ?? reading.observedAt
        return reading.stale || max(0, now - at) > freshMs(for: reading.source)
    }

    public static func vaultOptions(from snapshot: SquadronSnapshot) -> [VaultOption] {
        snapshot.vaults
            .sorted { $0.index < $1.index }
            .map { vault in
                let trimmed = vault.name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let label = trimmed.isEmpty ? "Vault\(KitNumber.nbsp)\(vault.index)" : trimmed
                return VaultOption(index: vault.index, address: vault.address.value, label: label)
            }
    }

    private static func matches(_ selection: VaultSelection, vaultIndex: Int64) -> Bool {
        switch selection {
        case .all: return true
        case .vault(let idx): return idx == vaultIndex
        }
    }

    public static func priceText(_ value: String) -> String {
        if ExactMath.compare(value, "0") != 0,
           ExactMath.compare(value, "0.01") < 0,
           ExactMath.compare(value, "-0.01") > 0,
           let parts = try? KitNumber.decimalParts(value, places: 6, rounding: .halfEven) {
            var frac = parts.fraction
            while frac.count > 2 && frac.last == "0" { frac.removeLast() }
            while frac.count < 2 { frac.append("0") }
            let sign = parts.negative ? KitNumber.minus : ""
            return "\(sign)$\(parts.whole).\(frac)"
        }
        return (try? KitNumber.usd(value, .halfEven)) ?? "$0.00"
    }

    /// Preserve all nonzero digits. Even one lamport must remain visible.
    static func exactAmountText(_ raw: String, decimals: Int, symbol: String) -> String {
        guard let value = try? KitNumber.rawToExact(raw, decimals: decimals) else { return "—" }
        let digits = value.split(separator: ".")
        let places = max(digits.count > 1 ? digits[1].count : 0,
                         KitNumber.tokenPlaces(symbol, decimals: decimals))
        guard let parts = try? KitNumber.decimalParts(value, places: places, rounding: .towardZero) else {
            return "\(value)\(KitNumber.nbsp)\(symbol)"
        }
        let suffix = parts.fraction.isEmpty ? "" : ".\(parts.fraction)"
        return "\(parts.whole)\(suffix)\(KitNumber.nbsp)\(symbol)"
    }

    /// Aggregates vault holdings per asset using exact raw integer string addition, sorted by USD value.
    public static func holdings(balances: [ValuedBalance], selection: VaultSelection) -> HoldingsModel {
        var grouped: [String: [ValuedBalance]] = [:]
        var order: [String] = []

        for balance in balances {
            guard balance.holder.value == "vault", matches(selection, vaultIndex: balance.vaultIndex) else {
                continue
            }
            let mint = balance.asset.mint.value
            if grouped[mint] == nil { order.append(mint) }
            grouped[mint, default: []].append(balance)
        }

        struct Draft {
            let mint: String
            let symbol: String
            let decimals: Int
            let rawAmount: String
            let reading: ReadingExact?
            let valueUsd: String?
            let liquidityAdjustedUsd: String?
        }

        var drafts: [Draft] = order.compactMap { mint in
            guard let list = grouped[mint], let first = list.first else { return nil }
            let symbol = first.asset.symbol ?? KitTime.shortKey(mint)
            let rawSum = ExactMath.sumRawIntegers(list.map(\.amount.value))
            let newestReading = list.compactMap(\.price).sorted { $0.observedAt > $1.observedAt }.first
            let values = list.compactMap { $0.valueUsd?.value }
            let priced = list.allSatisfy { $0.price != nil } && values.count == list.count
            let valueUsd = priced ? ExactMath.sum(values) : nil
            let liqValues = list.compactMap { $0.liquidityAdjustedUsd?.value }
            let liqUsd = (priced && liqValues.count == list.count && !liqValues.isEmpty)
                ? ExactMath.sum(liqValues)
                : nil
            return Draft(
                mint: mint,
                symbol: symbol,
                decimals: Int(first.asset.decimals),
                rawAmount: rawSum,
                reading: priced ? newestReading : nil,
                valueUsd: valueUsd,
                liquidityAdjustedUsd: liqUsd
            )
        }

        drafts.sort { lhs, rhs in
            switch (lhs.valueUsd, rhs.valueUsd) {
            case (nil, nil): return lhs.symbol < rhs.symbol
            case (nil, _): return false
            case (_, nil): return true
            case let (a?, b?):
                let cmp = ExactMath.compare(b, a)
                return cmp != 0 ? cmp < 0 : lhs.symbol < rhs.symbol
            }
        }

        let totalUsd = ExactMath.sum(drafts.compactMap(\.valueUsd))
        let complete = drafts.allSatisfy { $0.valueUsd != nil }

        let rows: [AssetRowModel] = drafts.map { draft in
            let share: String?
            if complete, let valueUsd = draft.valueUsd {
                share = ExactMath.sharePercent(part: valueUsd, of: totalUsd, places: 1, rounding: .halfEven)
            } else {
                share = nil
            }
            let amountText = exactAmountText(draft.rawAmount, decimals: draft.decimals, symbol: draft.symbol)
            let valueText = draft.valueUsd.flatMap { try? KitNumber.usd($0, .halfEven) } ?? "—"
            let liqText = draft.liquidityAdjustedUsd.flatMap { try? KitNumber.usd($0, .halfEven) }
            let shareText = share.flatMap { try? KitNumber.percent($0, places: 1, .halfEven) } ?? "—"

            return AssetRowModel(
                id: draft.mint,
                symbol: draft.symbol,
                name: wellKnownNames[draft.mint],
                amountText: amountText,
                reading: draft.reading,
                priceText: draft.reading.map { priceText($0.value.value) },
                valueUsd: draft.valueUsd,
                valueText: valueText,
                liquidityAdjustedText: liqText,
                share: share,
                shareText: shareText
            )
        }

        return HoldingsModel(
            rows: rows,
            totalUsd: totalUsd,
            totalText: complete ? ((try? KitNumber.usd(totalUsd, .halfEven)) ?? "—") : "—"
        )
    }

    /// Aggregates venue equity and unrealised PnL per venue account in the selected vault(s).
    public static func venueRows(
        balances: [ValuedBalance],
        positions: [PerpPosition],
        snapshot: SquadronSnapshot,
        selection: VaultSelection
    ) -> VenueRowsModel {
        let vaultIndexByOwner = Dictionary(uniqueKeysWithValues: snapshot.vaults.map { ($0.address.value, $0.index) })

        struct Bucket {
            let venue: VenueId
            let owner: String
            var held: [String] = []
            var computedEquity: [String] = []
            var pnl: [String] = []
        }

        var buckets: [String: Bucket] = [:]
        for balance in balances {
            guard balance.holder.value != "vault",
                  let venue = VenueId(rawValue: balance.holder.value),
                  matches(selection, vaultIndex: balance.vaultIndex),
                  let usd = balance.valueUsd?.value
            else {
                continue
            }
            let key = "\(venue.rawValue):\(balance.owner.value)"
            var bucket = buckets[key] ?? Bucket(venue: venue, owner: balance.owner.value)
            bucket.held.append(usd)
            buckets[key] = bucket
        }

        for position in positions {
            guard let vaultIndex = vaultIndexByOwner[position.owner.value],
                  matches(selection, vaultIndex: vaultIndex)
            else {
                continue
            }
            let key = "\(position.venue.rawValue):\(position.owner.value)"
            var bucket = buckets[key] ?? Bucket(venue: position.venue, owner: position.owner.value)
            bucket.computedEquity.append(position.equityUsd?.value
                ?? ExactMath.sum([position.collateralUsd.value, position.unrealizedPnlUsd.value]))
            bucket.pnl.append(position.unrealizedPnlUsd.value)
            buckets[key] = bucket
        }

        var rows: [VenueRowModel] = buckets.map { key, bucket in
            let equityUsd = bucket.held.isEmpty ? ExactMath.sum(bucket.computedEquity) : ExactMath.sum(bucket.held)
            let pnlUsd = ExactMath.sum(bucket.pnl)
            return VenueRowModel(
                id: key,
                venue: bucket.venue,
                name: venueName(bucket.venue),
                account: bucket.owner,
                equityUsd: equityUsd,
                equityText: (try? KitNumber.usd(equityUsd, .halfEven)) ?? "$0.00",
                pnlUsd: pnlUsd,
                pnlText: (try? KitNumber.usd(pnlUsd, .halfEven, sign: .always)) ?? "$0.00",
                pnlSign: ExactMath.compare(pnlUsd, "0"),
                isExperimental: bucket.venue == .percolator
            )
        }

        rows.sort { lhs, rhs in
            let cmp = ExactMath.compare(rhs.equityUsd, lhs.equityUsd)
            return cmp != 0 ? cmp < 0 : lhs.name < rhs.name
        }

        let totalUsd = ExactMath.sum(rows.map(\.equityUsd))
        return VenueRowsModel(
            rows: rows,
            totalUsd: totalUsd,
            totalText: (try? KitNumber.usd(totalUsd, .halfEven)) ?? "$0.00"
        )
    }

    /// Splits a Solana address into 4-character groups for visual verification on the Receive sheet.
    public static func addressGroups(_ address: String) -> [String] {
        var groups: [String] = []
        var idx = address.startIndex
        while idx < address.endIndex {
            let end = address.index(idx, offsetBy: 4, limitedBy: address.endIndex) ?? address.endIndex
            groups.append(String(address[idx..<end]))
            idx = end
        }
        return groups
    }
}
