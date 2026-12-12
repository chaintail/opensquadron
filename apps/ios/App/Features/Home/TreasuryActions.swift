import ChainCore
import SwiftUI

/// A selection belongs to one squadron and is consumed by Assets once.
struct OpenHoldings: Equatable {
    let multisig: String
    let vault: Int64?

    func selection(for snapshot: SquadronSnapshot) -> VaultSelection? {
        guard snapshot.multisig.value == multisig else { return nil }
        guard let vault else { return .all }
        return snapshot.vaults.contains(where: { $0.index == vault }) ? .vault(vault) : nil
    }
}

struct TreasuryActions: View {
    let prefix: String
    let vaults: [VaultOption]
    let selected: Int64?
    let canInitiate: Bool
    let transfer: ((Int64, String) -> Void)?
    let receive: () -> Void
    let contacts: () -> Void

    private var choice: VaultOption? {
        if let selected { return vaults.first { $0.index == selected } }
        return vaults.count == 1 ? vaults.first : nil
    }

    private func tile(_ title: String, _ icon: String, filled: Bool = false) -> some View {
        VStack(spacing: 7) {
            Image(systemName: icon).font(.body.bold())
            Text(title).font(.subheadline.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(filled ? Color.white : TreasuryStyle.accent)
        .frame(maxWidth: .infinity, minHeight: 62)
        .padding(.vertical, 6)
        .background(filled ? TreasuryStyle.solid : TreasuryStyle.wash, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            if let transfer, canInitiate {
                if let choice {
                    Button { transfer(choice.index, "SOL") } label: {
                        tile("Send", "arrow.up.right", filled: true)
                    }
                    .accessibilityHint("Propose a transfer from \(choice.selectionLabel)")
                    .kitTestId(prefix + "-send")
                } else if !vaults.isEmpty {
                    Menu {
                        ForEach(vaults) { vault in
                            Button(vault.selectionLabel) { transfer(vault.index, "SOL") }
                        }
                    } label: { tile("Send", "arrow.up.right", filled: true) }
                    .accessibilityHint("Select the vault to send from")
                    .kitTestId(prefix + "-send")
                }
            }
            Button(action: receive) { tile("Receive", "arrow.down.left") }
                .kitTestId(prefix + "-receive")
            Button(action: contacts) { tile("Contacts", "person.crop.rectangle.stack") }
                .kitTestId(prefix + "-contacts")
        }
        .buttonStyle(.plain)
        .padding(.top, 6)
    }
}
