import ChainCore
import SwiftUI

/// For native Send the owner is explicit in each input. The composer already
/// checked every destination against the owner and the mint on both providers.
struct SendPaymentReview: View {
    let payments: VerifiedVaultPayments
    private var asset: VaultTransferBalance { payments.request.balance }

    var body: some View {
        let contacts = (try? SendAddressBook.shared.contacts(in: asset.multisig)) ?? []
        let unit = SendSelection.label(asset.mint)
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Text("\(payments.request.totalText) \(unit)")
                    .font(.title.bold().monospacedDigit())
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                Text("\(payments.lines.count) recipients · One proposal").font(.subheadline)
            }
            ReviewKey("From Vault \(asset.vaultIndex)", asset.vault)
            if let program = asset.tokenProgram {
                ReviewKey("Mint · \(asset.decimals) decimal places", asset.mint)
                ReviewKey(program == DecodePrograms.token ? "Token program" : "Token-2022 program", program)
                ReviewKey("Source token account", asset.source)
            }
            if let memo = payments.request.memo { ReviewKey("Public memo", memo) }
        } header: { Text("Payment total") }
        ForEach(Array(payments.lines.enumerated()), id: \.offset) { index, line in
            Section {
                Text("\(line.amountText) \(unit)").font(.headline.monospacedDigit())
                    .fixedSize(horizontal: false, vertical: true)
                if let contact = contacts.first(where: { $0.address == line.request.recipient }) {
                    Label(contact.name, systemImage: "person.crop.circle")
                } else {
                    note("This address isn’t in your address book.")
                }
                ReviewKey("Recipient", line.request.recipient)
                if !line.recipientExists { note("The recipient has no SOL account yet.") }
                if !line.recipientOnCurve { note("This address is off the signing curve. Verify which program controls it.") }
                if asset.tokenProgram != nil {
                    ReviewKey(line.createsTokenAccount ? "New token account" : "Token account", line.destination)
                    if line.createsTokenAccount { ReviewKey("Vault rent", SendAmount.sol(line.accountRentLamports)) }
                }
            } header: { Text("Payment \(index + 1) of \(payments.lines.count)") }
            .kitTestId("send-payment-review-\(index + 1)")
        }
    }

    private func note(_ text: String) -> some View {
        Label(text, systemImage: "exclamationmark.circle")
            .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
            .fixedSize(horizontal: false, vertical: true)
    }
}
