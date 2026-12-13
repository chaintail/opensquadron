import ChainCore
import SwiftUI

struct ActivityReceipt: View {
    let entry: ActivityEntry
    @ObservedObject var feed: ActivityFeed
    @Environment(\.dismiss) private var dismiss
    @State private var issue: String?
    @State private var refresh = UUID()

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Label(entry.failed ? "Failed" : "Finalized", systemImage: entry.failed ? "exclamationmark.circle" : "checkmark.shield")
                        .font(.title2.weight(.semibold)).foregroundStyle(entry.failed ? Color.red : TreasuryStyle.accent)
                    if let stamp = entry.timestamp { LabeledContent("Block time", value: PolicyAccess.timestamp(stamp)) }
                    LabeledContent("Slot", value: String(entry.slot))
                    ReviewKey("Address checked", entry.address)
                }
                if let detail = feed.details[entry.id] {
                    if !entry.failed {
                        ForEach(Array(detail.paymentGroups.enumerated()), id: \.offset) { _, group in
                            payments(ActivityPaymentList(operation: group.operation, summary: group.summary))
                        }
                    }
                    actors(detail)
                    balances(detail)
                } else if let issue {
                    Section {
                        Label(issue, systemImage: "exclamationmark.triangle")
                        Button("Try again") { refresh = UUID() }.frame(minHeight: TreasuryStyle.target)
                    }
                } else {
                    ProgressView("Checking both copies…").frame(minHeight: TreasuryStyle.target)
                }
                Section {
                    ReviewKey("Transaction signature", entry.signature)
                    Link("View on Solana Explorer", destination: SignRules.explorerTransactionURL(entry.signature))
                        .frame(minHeight: TreasuryStyle.target)
                } footer: {
                    Text("The signature and status match both providers’ finalized history.")
                }
            }
            .treasuryList()
            .navigationTitle("Transaction")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .task(id: refresh) {
                issue = nil
                do { _ = try await feed.detail(entry) }
                catch { if !Task.isCancelled { issue = ActivitySummary.issue(error) } }
            }
        }
        .tint(TreasuryStyle.accent)
    }

    private func payments(_ list: ActivityPaymentList) -> some View {
        Section {
            if let total = list.total {
                ReviewKey("Payment total", total)
            }
            ForEach(Array(list.payments.enumerated()), id: \.offset) { index, item in
                VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                    Text("\(index + 1) · \(item.amount)").font(.headline.monospacedDigit())
                        .fixedSize(horizontal: false, vertical: true)
                    ReviewKey(item.mint == "SOL" ? "Destination" : "Destination token account", item.destination)
                    ReviewKey("Source", item.source)
                    if item.mint != "SOL" { ReviewKey("Mint · \(item.decimals) decimals", item.mint) }
                }
                .padding(.vertical, 4)
            }
            ForEach(list.notes, id: \.self) { note in
                Label(note, systemImage: "info.circle").font(.subheadline)
            }
        } header: { Text(list.title) } footer: { Text(list.explanation) }
    }

    @ViewBuilder private func actors(_ record: ActivityDetail) -> some View {
        if !record.operations.isEmpty {
            Section {
                ForEach(Array(record.operations.enumerated()), id: \.offset) { _, operation in
                    Text(operation).font(.headline)
                }
            } header: { Text(entry.failed ? "Attempted Squads instructions" : "Squads instructions") } footer: {
                Text("Only top-level Squads instructions are listed. A proposal needs separate approval and execution.")
            }
        }
        Section {
            ForEach(Array(record.signers.enumerated()), id: \.offset) { index, key in
                ReviewKey(index == 0 ? "Signer · Fee payer" : "Signer", key)
            }
            LabeledContent("Transaction format", value: record.format.rawValue)
            ReviewKey("Network fee", SendAmount.sol(record.feeLamports))
        } header: { Text("Signed by") } footer: {
            Text("A signer can pay the network fee without being the owner of every affected account.")
        }
        if let config = record.config {
            Section {
                ActivityConfigRows(
                    fee: config.priorityFee, units: config.computeUnitLimit,
                    dataLimit: config.loadedAccountsDataSizeLimit, heap: config.heapSize
                )
            } header: {
                Text("Signed v1 settings")
            } footer: {
                Text("The priority fee is one total in lamports, included in the network fee. The signed settings control these limits. Compute Budget instructions have no effect on them.")
            }
        }
    }

    @ViewBuilder private func balances(_ record: ActivityDetail) -> some View {
        let own = record.changes.filter { $0.account == entry.address }
        let other = record.changes.filter { $0.account != entry.address }
        Section {
            if own.isEmpty {
                Text(record.tokenBalancesAvailable ? "No net balance change for this address." : "No SOL change for this address.")
                    .foregroundStyle(TreasuryStyle.muted)
            }
            ForEach(Array(own.enumerated()), id: \.offset) { _, item in balance(item) }
            if !record.tokenBalancesAvailable {
                Label("Historical token balances are unavailable.", systemImage: "exclamationmark.triangle")
                    .font(.subheadline)
            }
        } header: { Text("Selected address") } footer: {
            Text("Net changes include fees and rent. They may combine several transfers.")
        }
        if !other.isEmpty {
            Section("Other account changes") {
                ForEach(Array(other.enumerated()), id: \.offset) { _, item in balance(item) }
            }
        }
    }

    private func balance(_ item: ActivityBalanceChange) -> some View {
        VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
            Text("\(item.amountText) \(SendSelection.label(item.mint))").font(.headline.monospacedDigit())
                .foregroundStyle(item.after > item.before ? TreasuryStyle.accent : Color.primary)
            if item.account != entry.address { ReviewKey("Account", item.account) }
            if item.mint != "SOL" { ReviewKey("Mint", item.mint) }
            if let previous = item.ownerBefore, previous != item.ownerAfter {
                ReviewKey("Previous owner", previous)
            }
            if let next = item.ownerAfter { ReviewKey("Owner", next) }
            ReviewKey("Raw before → after · \(item.decimals) decimals", String(item.before) + " → " + String(item.after))
        }
        .padding(.vertical, 4)
    }
}

struct ActivityAssetSheet: View {
    let overview: SquadronOverview?
    @Binding var asset: SendSelection
    @Environment(\.dismiss) private var dismiss
    @State private var vault: String
    @State private var mint: String
    @FocusState private var focus: Field?
    private enum Field { case vault, mint }

    init(overview: SquadronOverview?, asset: Binding<SendSelection>) {
        self.overview = overview
        _asset = asset
        _vault = State(initialValue: String(asset.wrappedValue.vaultIndex))
        _mint = State(initialValue: asset.wrappedValue.mint)
    }

    private var selected: SendSelection? {
        try? SendSelection.parse(vault: vault, mint: mint.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Vault index (0–255)", text: $vault)
                        .focused($focus, equals: .vault).keyboardType(.numberPad)
                        .frame(minHeight: TreasuryStyle.target)
                    if let overview, let index = UInt8(vault), String(index) == vault,
                       let address = try? SquadsPda.vault(multisig: overview.snapshot.multisig.value, index: index).address {
                        ReviewKey("Vault address", address)
                    }
                } header: { Text("Vault") }
                Section {
                    if let index = UInt8(vault) {
                        ForEach(SendSelection.options(overview, vault: index), id: \.self) { candidate in
                            Button {
                                mint = candidate
                                focus = nil
                            } label: {
                                HStack {
                                    Text(SendSelection.label(candidate))
                                    Spacer()
                                    if candidate == mint { Image(systemName: "checkmark").accessibilityLabel("Selected") }
                                }.frame(minHeight: TreasuryStyle.target)
                            }
                        }
                    }
                    TextField("SOL or token mint address", text: $mint, axis: .vertical)
                        .font(.body.monospaced()).autocorrectionDisabled().textInputAutocapitalization(.never)
                        .focused($focus, equals: .mint).frame(minHeight: TreasuryStyle.target)
                } header: { Text("Asset") } footer: {
                    Text("Enter a mint to check historical activity, even if the associated token account is now closed.")
                }
            }
            .treasuryList()
            .navigationTitle("Vault activity")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Show activity") {
                        if let selected { asset = selected; dismiss() }
                    }
                    .keyboardShortcut(.defaultAction).disabled(selected == nil)
                }
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button("Done") { focus = nil }
                }
            }
        }
        .tint(TreasuryStyle.accent)
    }
}
