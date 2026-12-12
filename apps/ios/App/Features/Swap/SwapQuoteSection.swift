import ChainCore
import SwiftUI

struct SwapBalanceRow: View {
    @Binding var draft: SwapDraft
    let funds: SwapFunds
    let separator: String
    let valid: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
            Text("\(draft.sell.text(funds.available)) \(draft.sell.rawValue) available")
                .font(.subheadline.weight(.semibold).monospacedDigit())
            if funds.available < funds.sellBalance {
                Text("Vault balance \(draft.sell.text(funds.sellBalance)) \(draft.sell.rawValue) before reserves")
                    .font(.footnote).foregroundStyle(TreasuryStyle.muted)
            }
            KitFlow(spacing: TreasuryStyle.gap, rowSpacing: TreasuryStyle.gap) {
                ForEach([25, 50, 75, 100], id: \.self) { fraction in
                    let raw = SendAmount.fraction(of: funds.available, percent: fraction)
                    Button {
                        let amount = draft.sell.text(raw)
                        draft.amount = separator == "," ? amount.replacingOccurrences(of: ".", with: ",") : amount
                    } label: {
                        Text(fraction == 100 ? "Max" : "\(fraction)%")
                            .font(.subheadline.weight(.semibold))
                            .frame(minWidth: TreasuryStyle.target, minHeight: TreasuryStyle.target)
                            .padding(.horizontal, 6)
                            .background(TreasuryStyle.wash, in: RoundedRectangle(cornerRadius: TreasuryStyle.radius))
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(TreasuryStyle.accent)
                    .accessibilityHint("\(fraction) percent of the available \(draft.sell.rawValue) balance")
                    .disabled(raw == 0)
                }
            }
            if funds.available == 0 && !funds.needsMoreSOL {
                Text("This vault has no spendable \(draft.sell.rawValue). Choose another asset or vault.")
                    .font(.subheadline)
            } else if !draft.amount.isEmpty && !valid {
                Text("Enter a positive amount within the available balance, up to \(draft.sell.decimals) decimal places.")
                    .font(.subheadline)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

struct SwapQuoteSection: View {
    let quote: SwapQuote
    let funds: SwapFunds?
    private var swap: JupiterSwap { quote.swap }
    private var retainedRent: UInt64 {
        guard let funds else { return 0 }
        let keepsWrapper = swap.sell == .sol && !swap.closesWrapped
        return funds.accountRent * UInt64((funds.opensDestination ? 1 : 0) + (keepsWrapper ? 1 : 0))
    }

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Text("Expected in Vault \(quote.input.vaultIndex)")
                    .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                Text("\(swap.buy.text(swap.quoted)) \(swap.buy.rawValue)")
                    .font(.title2.bold().monospacedDigit())
                    .accessibilityAddTraits(.isHeader)
                    .kitTestId("swap-quoted")
                Text("Minimum \(swap.buy.text(swap.minimum)) \(swap.buy.rawValue)")
                    .font(.headline.monospacedDigit())
                    .kitTestId("swap-minimum")
                SwapPriceAge(quote: quote)
            }
            .fixedSize(horizontal: false, vertical: true)
            Text(SwapCopy.rate(sell: swap.sell, buy: swap.buy, amount: swap.amount, output: swap.quoted))
                .font(.subheadline.monospacedDigit())
            ReviewKey("Route", swap.route)
            ReviewKey("Reported price impact", SwapCopy.impact(quote.reportedImpact))
            if SwapCopy.highImpact(quote.reportedImpact) {
                Label("Price impact is at least 1%. Consider a smaller amount.", systemImage: "exclamationmark.triangle")
                    .font(.subheadline)
            }
            if let funds, funds.sellBalance >= swap.amount {
                ReviewKey("Selling", "\(swap.sell.text(swap.amount)) \(swap.sell.rawValue)")
                let remaining = funds.sellBalance - swap.amount
                let rent = retainedRent
                if swap.sell != .sol || remaining >= rent {
                    let after = remaining - (swap.sell == .sol ? rent : 0)
                    ReviewKey("Remaining after swap", "\(swap.sell.text(after)) \(swap.sell.rawValue)")
                }
                if rent > 0 {
                    ReviewKey("Rent kept in vault accounts", SendAmount.sol(rent))
                }
            }
        } footer: {
            Text("This is a price estimate. Review checks the route and simulates the exact proposal and swap on two providers.")
        }
    }
}
