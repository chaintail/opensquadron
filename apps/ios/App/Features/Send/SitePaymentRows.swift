import ChainCore
import SwiftUI

/// Payment positions come from the site packet. Always display the full
/// account and mint, even for a familiar ticker or a saved address.
struct SitePaymentRows: View {
    let summary: VaultPaymentSummary
    let review: WebsitePaymentReview?

    var warnings: [String] {
        var issues = summary.notes
        if let review {
            if review.repeatedOwner, !summary.repeated {
                issues.append("Different accounts pay the same owner. Check every payment.")
            }
            if review.lines.contains(where: { !$0.recipientOnCurve }) {
                issues.append("A recipient is controlled by a program. Verify its full address.")
            }
            if review.lines.contains(where: { !$0.recipientExists }) {
                issues.append("A recipient has no SOL account yet.")
            }
            if review.totals.contains(where: { total in
                guard let line = review.lines.first(where: { $0.request.balance.mint == total.transfer.asset.mint.value })
                else { return true }
                return total.raw > line.request.balance.raw / 2
            }) { issues.append("The payments use more than half of one vault balance.") }
        }
        return issues
    }

    var body: some View {
        VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
            Text(summary.title).font(.title3.bold()).accessibilityAddTraits(.isHeader)
            if let review {
                ForEach(Array(review.totals.enumerated()), id: \.offset) { _, total in
                    let asset = total.transfer.asset
                    ReviewKey("Total", total.amount + " " + total.unit)
                    if asset.mint.value != "SOL" { ReviewKey("Mint", asset.mint.value) }
                }
            } else {
                Text("These are the site’s instructions. The next step checks owners, balances and account rent on two providers.")
                    .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
            }
            if summary.repeated || review?.repeatedOwner == true {
                Label("Some recipients repeat. All payments count.", systemImage: "exclamationmark.triangle")
                    .font(.subheadline.weight(.semibold))
            }
            ForEach(Array(summary.payments.enumerated()), id: \.offset) { offset, payment in
                Divider()
                VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                    ReviewKey("Payment \(offset + 1)", VaultPaymentSummary.amount(payment))
                    if payment.asset.mint.value != "SOL" {
                        ReviewKey("Mint", payment.asset.mint.value)
                        if let review, review.lines.indices.contains(offset) {
                            ReviewKey("Token account owner", review.lines[offset].request.recipient)
                            let asset = review.lines[offset].request.balance
                            if let program = asset.tokenProgram {
                                ReviewKey("Token program · \(asset.decimals) decimal places", program)
                            }
                        }
                    }
                    ReviewKey("From account", payment.from.value)
                    ReviewKey(payment.asset.mint.value == "SOL" ? "Recipient" : "Token account", payment.to.value)
                    let previous = summary.payments[..<offset]
                    if let earlier = previous.firstIndex(of: payment) {
                        Text("Same payment as #\(earlier + 1)").font(.subheadline.weight(.semibold))
                    } else if let earlier = previous.firstIndex(where: { $0.to == payment.to }) {
                        Text("Same account as #\(earlier + 1)")
                            .font(.subheadline.weight(.semibold))
                    }
                    if let review, review.lines.indices.contains(offset), review.lines[offset].createsTokenAccount {
                        ReviewKey("New token account rent", SendAmount.sol(review.lines[offset].accountRentLamports))
                    }
                }
                .kitTestId("site-payment-\(offset + 1)")
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .kitTestId("site-payments")
    }
}
