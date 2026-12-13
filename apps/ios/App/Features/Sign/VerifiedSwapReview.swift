import ChainCore
import SwiftUI

enum SwapCopy {
    static func percent(_ bps: UInt16) -> String {
        let part = bps % 100
        return "\(bps / 100)." + (part < 10 ? "0" : "") + "\(part)%"
    }

    /// Shift the decimal point of Jupiter's exact ratio string into percentage units.
    /// The reported impact is advisory. The independently simulated amount is binding.
    static func impact(_ raw: String) -> String {
        guard Exact.isValid(raw) else { return "Unavailable" }
        let sign = raw.first == "-" ? "−" : ""
        let parts = raw.drop(while: { $0 == "-" }).split(separator: ".").map(String.init)
        let fraction = (parts.count == 2 ? parts[1] : "") + "00"
        let whole = (parts[0] + String(fraction.prefix(2))).drop(while: { $0 == "0" })
        let remaining = fraction.dropFirst(2)
        var tail = String(remaining.prefix(4))
        while tail.last == "0" { tail.removeLast() }
        if whole.isEmpty && tail.isEmpty {
            return remaining.contains(where: { $0 != "0" }) ? "Under 0.0001%" : "0%"
        }
        let text = (whole.isEmpty ? "0" : String(whole)) + (tail.isEmpty ? "" : "." + tail)
        return sign + text + "%"
    }

    static func highImpact(_ raw: String) -> Bool {
        guard Exact.isValid(raw) else { return true }
        let parts = raw.drop(while: { $0 == "-" }).split(separator: ".")
        return parts[0] != "0" || (parts.count > 1 && parts[1].prefix(2).contains(where: { $0 != "0" }))
    }

    /// Long division keeps both u64 quantities exact. Only the displayed
    /// indicative rate is truncated. No projected amount is calculated from it.
    static func rate(sell: SwapAsset, buy: SwapAsset, amount: UInt64, output: UInt64) -> String {
        guard amount > 0, output > 0 else { return "Rate unavailable" }
        var digits = String(output / amount)
        let shift = Int(sell.decimals) - Int(buy.decimals)
        var point = digits.count + shift
        var remainder = output % amount
        for _ in 0..<(9 + max(0, shift)) {
            let next = amount.dividingFullWidth(remainder.multipliedFullWidth(by: 10))
            digits += String(next.quotient)
            remainder = next.remainder
        }
        if point <= 0 {
            digits = String(repeating: "0", count: 1 - point) + digits
            point = 1
        }
        let whole = digits.prefix(point).drop(while: { $0 == "0" })
        var tail = String(digits.dropFirst(point).prefix(9))
        while tail.last == "0" { tail.removeLast() }
        let value = whole.isEmpty && tail.isEmpty ? "under 0.000000001" :
            (whole.isEmpty ? "0" : String(whole)) + (tail.isEmpty ? "" : "." + tail)
        return "1 \(sell.rawValue) ≈ \(value) \(buy.rawValue)"
    }
}

struct SwapPriceAge: View {
    let quote: SwapQuote
    var body: some View {
        TimelineView(.periodic(from: quote.started, by: 1)) { context in
            let fresh = quote.isFresh(at: context.date)
            let age = fresh ? Int(quote.age(at: context.date)) : 30
            Text(fresh ? "Jupiter · \(age)s old · expires in \(30 - age)s" : "Jupiter quote expired")
                .font(.footnote.monospacedDigit())
                .foregroundStyle(fresh ? Color.secondary : Color.orange)
                .accessibilityLabel(fresh ? "Jupiter quote, \(age) seconds old. Expires in \(30 - age) seconds." : "Jupiter quote expired.")
        }
    }
}

struct VerifiedSwapReview: View {
    enum Purpose { case proposal, approval, execution }
    let swap: JupiterSwap
    let quote: SwapQuote
    let effects: SwapEffects
    let memberFee: UInt64
    let purpose: Purpose

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(swap.route, systemImage: "arrow.left.arrow.right")
                .font(.subheadline.weight(.semibold))
            Text("\(swap.sell.text(swap.amount)) \(swap.sell.rawValue) → \(swap.buy.text(effects.received)) \(swap.buy.rawValue)")
                .font(.headline.monospacedDigit())
                .accessibilityLabel("Sell \(swap.sell.text(swap.amount)) \(swap.sell.rawValue). Simulated receipt \(swap.buy.text(effects.received)) \(swap.buy.rawValue).")
            Text("Minimum \(swap.buy.text(swap.minimum)) \(swap.buy.rawValue) · \(SwapCopy.percent(swap.slippageBps)) slippage")
                .font(.subheadline.weight(.semibold).monospacedDigit())
            Text("The protected minimum stays fixed. If the price falls below it, execution will fail.")
                .font(.subheadline).foregroundStyle(.secondary)
            SwapPriceAge(quote: quote)
            ReviewKey("Current quote", "\(swap.buy.text(quote.swap.quoted)) \(swap.buy.rawValue)")
            ReviewKey("Reported price impact", SwapCopy.impact(quote.reportedImpact))
            if SwapCopy.highImpact(quote.reportedImpact) {
                Label("Price impact is at least 1%. Consider a smaller swap.", systemImage: "exclamationmark.triangle")
                    .font(.subheadline).foregroundStyle(.orange)
            }
            Divider()
            ReviewKey("Remaining after execution", "\(swap.sell.text(effects.remaining)) \(swap.sell.rawValue)")
            if swap.sell != .sol {
                ReviewKey("Vault SOL after execution, minimum", SwapAsset.sol.text(effects.minimumNativeAfter))
            }
            if effects.retainedRent > 0 {
                ReviewKey("Rent held in vault accounts", "\(SwapAsset.sol.text(effects.retainedRent)) SOL")
            }
            if effects.funds.wrapping {
                Text(swap.closesWrapped
                    ? "A temporary wrapped SOL account closes back to this vault."
                    : "The empty wrapped SOL account stays open and keeps its rent.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if purpose != .proposal {
                ReviewKey("Member network fee", "\(SwapAsset.sol.text(memberFee)) SOL")
            }
            if purpose != .execution {
                Text("Execution requires a separate review. The quoted price can change while members vote.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            DisclosureGroup("Route accounts") {
                VStack(alignment: .leading, spacing: 10) {
                    ReviewKey("Source", swap.source)
                    ReviewKey("Destination", swap.destination)
                    ReviewKey("Jupiter program", JupiterSwap.program)
                    ForEach(swap.venues, id: \.pool) { venue in
                        ReviewKey("\(venue.label) pool", venue.pool)
                        ReviewKey("\(venue.label) program", venue.program)
                    }
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .kitCard(padding: 16)
        .kitTestId("swap-verified-effects")
    }
}
