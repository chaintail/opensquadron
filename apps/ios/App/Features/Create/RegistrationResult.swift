import SwiftUI
import UIKit

struct RegistrationResult: View {
    let confirmed: Bool
    let receipt: RegistrationRecord?
    let message: String?
    let refresh: () -> Void
    let open: () -> Void
    @State private var copied: String?

    var body: some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
                    Image(systemName: confirmed ? "checkmark.seal.fill" : "clock")
                        .font(.largeTitle)
                        .foregroundStyle(TreasuryStyle.accent)
                        .accessibilityHidden(true)
                    Text(confirmed ? "Squadron created" : "Creation check needed")
                        .font(.title2.bold())
                        .accessibilityAddTraits(.isHeader)
                    if confirmed {
                        Text("Both providers confirmed the new account. Your squadron is selected on this device.")
                        if let name = receipt?.name, !name.isEmpty {
                            Text(name).font(.headline)
                        }
                    } else {
                        Text(message ?? "Wait for both providers to confirm the new squadron.")
                        Text("Checking status won’t open your wallet or send another transaction.")
                            .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                    }
                }
                .padding(.vertical, TreasuryStyle.gap)
                if confirmed {
                    RegistrationButton(title: "Open squadron", symbol: "building.columns", action: open)
                        .kitTestId("create-open")
                } else {
                    RegistrationButton(title: "Check status", symbol: "arrow.clockwise", action: refresh)
                        .kitTestId("create-status")
                }
            }
            if confirmed, let proof = receipt?.proof {
                Section {
                    copyable("Vault 0", proof.vault)
                } header: { Text("Your first vault") }
                footer: {
                    Text("Creation doesn’t deposit funds. Use this vault address to receive assets. The squadron address identifies the team.")
                }
            }
            if let receipt {
                Section {
                    copyable(confirmed ? "Squadron" : "Expected squadron", receipt.proof.multisig)
                    if let signature = receipt.signature { copyable("Creation signature", signature) }
                    ReviewKey("Paying wallet", receipt.proof.creator)
                } header: { Text("Solana mainnet") }
            }
        }
        .treasuryList()
    }

    private func copyable(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ReviewKey(label, value)
            Button {
                UIPasteboard.general.string = value
                copied = value
            } label: {
                Label(copied == value ? "Copied" : "Copy", systemImage: copied == value ? "checkmark" : "doc.on.doc")
                    .frame(minHeight: TreasuryStyle.target)
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(copied == value ? "\(label) copied" : "Copy \(label)")
        }
    }
}
