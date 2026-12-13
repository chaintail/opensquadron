import Foundation

/// A payment always names an account. A token account's owner cannot be
/// deduced from an adjacent setup instruction, a symbol, or a memo.
public struct VaultPaymentSummary: Equatable, Sendable {
    public let payments: [DecodedActionTransfer]
    public let hasOtherActions: Bool
    public let accountSetups: Int
    public let destinationCount: Int
    public let total: String?
    public let notes: [String]

    public var grouped: Bool { payments.count > 1 || hasOtherActions }
    public var repeated: Bool { destinationCount < payments.count }
    public var title: String {
        let count = payments.count
        if hasOtherActions { return count == 1 ? "Payment and other actions" : "\(count) payments and other actions" }
        if count == 1 { return "Send" }
        let accounts = destinationCount == 1 ? "one account" : "\(destinationCount) accounts"
        return "\(count) payments to \(accounts)"
    }

    public static func unit(_ asset: AssetRef) -> String {
        let mint = asset.mint.value
        if let known = SwapAsset.allCases.first(where: { $0.mint == mint }) {
            return Int64(known.decimals) == asset.decimals ? known.rawValue : "units · check decimals"
        }
        return "token \(mint.prefix(5))…\(mint.suffix(5))"
    }

    public static func amount(_ item: DecodedActionTransfer) -> String {
        item.amount.value + " " + unit(item.asset)
    }

    public init?(_ actions: [DecodedAction]) {
        var rows: [DecodedActionTransfer] = []
        var other = false
        var setups = 0
        for action in actions {
            switch action {
            case .transfer(let payment): rows.append(payment)
            case .tokenAccountCreate: setups += 1
            case .memo, .computeBudget: break
            default: other = true
            }
        }
        guard let first = rows.first else { return nil }
        payments = rows
        hasOtherActions = other
        accountSetups = setups
        let distinct = Set(rows.map(\.to.value)).count
        destinationCount = distinct
        var warnings: [String] = []
        if other { warnings.append("Other instructions affect this transaction. Review each action separately.") }
        if distinct < rows.count { warnings.append("A destination appears more than once. Each payment counts.") }
        let sameMint = rows.allSatisfy { $0.asset.mint == first.asset.mint }
        let sameSource = rows.allSatisfy { $0.from == first.from }
        let samePrecision = rows.allSatisfy { $0.asset.decimals == first.asset.decimals }
        if !sameMint { warnings.append("Different assets are paid separately.") }
        if !sameSource { warnings.append("Payments use different source accounts.") }
        let known = rows.map { row in SwapAsset.allCases.first { $0.mint == row.asset.mint.value } }
        let precisionMismatch = zip(rows, known).contains { row, asset in
            if let asset { return Int64(asset.decimals) != row.asset.decimals }
            return UInt8(exactly: row.asset.decimals) == nil
        }
        if precisionMismatch || (sameMint && !samePrecision) {
            warnings.append("Token decimals disagree. Verify the mint before proceeding.")
        }
        if known.contains(nil) { warnings.append("Unrecognized token. Verify the full mint address.") }
        if zip(rows, known).contains(where: { row, asset in
            guard let supplied = row.asset.symbol else { return false }
            return supplied != asset?.rawValue
        }) {
            warnings.append("A token name could not be verified. Labels use mint addresses.")
        }
        if setups > 0 { warnings.append("Token account rent is separate from payment amounts.") }
        var formatted: String?
        if sameMint, sameSource, samePrecision, !other, !precisionMismatch,
           let decimals = UInt8(exactly: first.asset.decimals) {
            var sum: UInt64 = 0
            do {
                for row in rows {
                    let amount = try VaultTransferAmount.parse(row.amount.value, decimals: decimals)
                    guard sum <= UInt64.max - amount else { throw VaultProposalError.amount }
                    sum += amount
                }
                formatted = VaultTransferAmount.format(sum, decimals: decimals) + " " + Self.unit(first.asset)
            } catch {
                warnings.append("The exact total could not be verified.")
            }
        }
        total = formatted
        notes = warnings
    }
}
