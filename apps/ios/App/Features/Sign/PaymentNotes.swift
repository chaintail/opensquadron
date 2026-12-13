import ChainCore
import SwiftUI

/// Shared by the proposal and the independent signing review. A setup
/// description is never used as a recipient label.
struct PaymentNotes: View {
    let actions: [DecodedAction]
    let proof: StoredPaymentReview?

    nonisolated static func actionTitle(_ action: DecodedAction, fallback: String) -> String {
        switch action {
        case .transfer(let line): return "Send " + VaultPaymentSummary.amount(line)
        case .tokenAccountCreate: return "Prepare token account"
        default: return fallback
        }
    }

    nonisolated static func isSetup(_ action: DecodedAction, actions: [DecodedAction]) -> Bool {
        if case .tokenAccountCreate = action { return VaultPaymentSummary(actions)?.grouped == true }
        return false
    }

    @ViewBuilder var body: some View {
        if let summary = VaultPaymentSummary(actions), summary.grouped {
            VStack(alignment: .leading, spacing: 10) {
                if let proof, summary.accountSetups > 0 {
                    let count = proof.newTokenAccounts.count
                    ReviewKey("Vault rent · \(count) new \(count == 1 ? "account" : "accounts")",
                              VaultTransferAmount.format(proof.accountRentLamports, decimals: 9) + " SOL")
                }
                if summary.payments.contains(where: { $0.asset.mint.value != "SOL" }) {
                    Text("Token payments list destination accounts. Verify each address and mint.")
                        .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                }
                ForEach(Array(summary.notes.enumerated()), id: \.offset) { _, note in
                    Label(note, systemImage: "exclamationmark.circle")
                        .font(.subheadline.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                }
            }
            .accessibilityIdentifier("payments-notes")
        }
    }
}
