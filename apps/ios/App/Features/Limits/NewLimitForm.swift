import ChainCore
import SwiftUI

/// The scope starts restricted. Empty fields can never silently become an
/// unrestricted grant, including while a destination address is being edited.
struct LimitRecipients: Equatable {
    var unrestricted = false
    var addresses: [String] = []
    var pending = ""

    var key: String { pending.trimmingCharacters(in: .whitespacesAndNewlines) }
    var canAdd: Bool { !unrestricted && SendContact.validAddress(key) && !addresses.contains(key) }

    var verifiedInput: [String]? {
        guard key.isEmpty else { return nil }
        if unrestricted { return addresses.isEmpty ? [] : nil }
        return addresses.isEmpty ? nil : addresses
    }

    mutating func append() {
        guard canAdd else { return }
        addresses.append(key)
        pending = ""
    }
}

struct NewLimitForm: View {
    let draft: PolicyDraft
    let overview: SquadronOverview?
    let submit: (GovernanceChange) -> Void

    @ObservedObject private var settings = SettingsStore.shared
    @Environment(\.locale) private var locale
    @State private var asset = SendSelection(vaultIndex: 0, mint: "SOL")
    @State private var showPicker = false
    @State private var issue: String?
    @State private var balance: VaultTransferBalance?
    @State private var amount = ""
    @State private var period = SpendingLimitPeriod.oneTime
    @State private var spenders = Set<String>()
    @State private var recipients = LimitRecipients()
    @State private var refresh = UUID()
    @FocusState private var addressInput: Bool
    @FocusState private var amountInput: Bool

    private var group: VerifiedGovernance { draft.governance }
    private var decimal: String { SendAmount.canonical(amount, separator: locale.decimalSeparator ?? ".") }
    private var raw: UInt64? {
        guard let balance else { return nil }
        return try? VaultTransferAmount.parse(decimal, decimals: balance.decimals)
    }
    private var eligible: [StoredMember] { group.account.members.filter { $0.permissions.mask > 1 } }
    private var ready: Bool { raw != nil && !spenders.isEmpty && recipients.verifiedInput != nil }

    var body: some View {
        Form {
            allowance
            people
            destinations
            PolicyReviewButton(ready: ready, action: propose)
        }
        .treasuryList().scrollDismissesKeyboard(.interactively)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { addressInput = false; amountInput = false }
            }
        }
        .task(id: refresh) { await verifyBalance() }
        .sheet(isPresented: $showPicker) {
            SendAssetPicker(multisig: group.multisig, overview: overview, selection: asset) { choice in
                if asset != choice { amount = "" }
                asset = choice
                balance = nil
                refresh = UUID()
            }
        }
    }

    private var allowance: some View {
        Section {
            Button {
                amountInput = false
                showPicker = true
            } label: {
                LabeledContent("Vault \(asset.vaultIndex)", value: SendSelection.label(asset.mint))
                    .frame(minHeight: TreasuryStyle.target)
            }
            .accessibilityHint("Choose vault and asset")
            .kitTestId("limit-asset")
            if asset.mint != "SOL" { ReviewKey("Mint", asset.mint) }
            if let balance {
                LabeledContent("Available now", value: balance.availableText)
                TextField("Maximum per period", text: $amount)
                    .font(.title2.weight(.medium)).monospacedDigit().keyboardType(.decimalPad)
                    .focused($amountInput).frame(minHeight: TreasuryStyle.target)
                    .kitTestId("limit-amount")
                if let raw {
                    ReviewKey("Raw cap · \(balance.decimals) decimals", String(raw))
                    if raw > balance.available {
                        Text("The allowance also applies to future deposits.").font(.subheadline)
                    }
                } else if !amount.isEmpty {
                    Text(VaultProposalError.amount.localizedDescription).font(.footnote).foregroundStyle(TreasuryStyle.muted)
                }
            } else if let issue {
                Label(issue, systemImage: "exclamationmark.triangle").font(.subheadline)
                Button("Try again") { refresh = UUID() }.frame(minHeight: TreasuryStyle.target)
            } else { ProgressView("Verifying vault and precision…") }
            Picker("Refill", selection: $period) {
                ForEach(SpendingLimitPeriod.allCases, id: \.self) { value in
                    Text(PolicyWording.period(value)).tag(value)
                }
            }
        } header: { Text("Shared allowance") } footer: {
            Text(period == .oneTime ?
                "Spenders can draw from this budget until it is exhausted or revoked." :
                "This budget renews until revoked. Unused amounts do not roll over.")
        }
    }

    private var people: some View {
        Section {
            ForEach(eligible, id: \.key) { member in
                Button {
                    if !spenders.insert(member.key).inserted { spenders.remove(member.key) }
                } label: {
                    HStack {
                        ReviewKey(member.key == draft.creator ? "Your wallet" : PolicyWording.permissions(member.permissions), member.key)
                        Image(systemName: spenders.contains(member.key) ? "checkmark.circle.fill" : "circle")
                            .font(.title3).foregroundStyle(TreasuryStyle.accent).accessibilityHidden(true)
                    }
                    .frame(minHeight: TreasuryStyle.target)
                    .contentShape(Rectangle())
                }
                .accessibilityAddTraits(spenders.contains(member.key) ? .isSelected : [])
            }
        } header: { Text("Who can spend") } footer: {
            Text("Select one or more member wallets. Propose-only keys cannot receive a new allowance here. Every spender can use the shared cap without a vote.")
        }
    }

    private var destinations: some View {
        Section {
            ForEach(recipients.addresses, id: \.self) { key in
                HStack {
                    ReviewKey("Allowed wallet", key)
                    Button(role: .destructive) { recipients.addresses.removeAll { $0 == key } } label: {
                        Image(systemName: "minus.circle").frame(width: TreasuryStyle.target, height: TreasuryStyle.target)
                    }
                    .buttonStyle(.borderless).accessibilityLabel("Remove destination \(KitTime.shortKey(key))")
                }
            }
            if !recipients.unrestricted {
                PolicyAddressEntry(
                    multisig: group.multisig, snapshot: overview?.snapshot, address: $recipients.pending, focused: $addressInput
                )
                Button("Add destination") { recipients.append(); addressInput = false }
                    .disabled(!recipients.canAdd).frame(minHeight: TreasuryStyle.target)
                if recipients.addresses.contains(recipients.key) {
                    Text("This wallet is already allowed.").font(.subheadline)
                }
            }
            if recipients.addresses.isEmpty && recipients.key.isEmpty {
                Toggle("Allow any destination", isOn: $recipients.unrestricted)
                    .frame(minHeight: TreasuryStyle.target).kitTestId("limit-unrestricted")
            }
        } header: { Text("Where funds can go") } footer: {
            if recipients.unrestricted {
                Text("A spender could pay anyone, including their own wallet.")
            } else if !recipients.key.isEmpty {
                Text("Add this destination or clear the address before you review.")
            } else if recipients.addresses.isEmpty {
                Text("Add a destination wallet to restrict payments.")
            }
        }
    }

    private func verifyBalance() async {
        let token = refresh
        let selection = asset
        issue = nil
        balance = nil
        do {
            let rpc = try LiveChainComposition.makeRpcClient(settings: settings.settings)
            let verified = try await VaultProposalComposer(rpc: rpc).balance(
                multisig: group.multisig, vaultIndex: selection.vaultIndex, mint: selection.mint
            )
            try selection.verify(verified, in: overview)
            guard token == refresh, !Task.isCancelled else { return }
            balance = verified
        } catch {
            guard token == refresh, !Task.isCancelled else { return }
            issue = ProposalCreationSession.explain(error)
        }
    }

    private func propose() {
        guard ready, let balance, let wallets = recipients.verifiedInput else { return }
        do {
            let terms = try NewSpendingLimit(
                balance: balance, amount: decimal, period: period,
                members: spenders.sorted(), destinations: wallets
            )
            submit(.addLimit(terms))
        } catch {
            self.balance = nil
            issue = ProposalCreationSession.explain(error)
        }
    }
}
