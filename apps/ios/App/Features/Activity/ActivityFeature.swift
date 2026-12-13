import ChainCore
import SwiftUI

struct ActivityFeature: Feature {
    var route: String { "activity" }
    var title: String { "Activity" }
    var placement: Placement { .pushed }
    var screenId: String { "activity" }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        TreasurySurface(nav: nav) { data in
            if let target = data.target {
                ActivityScreen(target: target, data: data, nav: nav, args: args)
            }
        }
    }
}

private struct ActivityScreen: View {
    let target: TreasuryTarget
    @ObservedObject var data: TreasuryDataStore
    let nav: ShellNavigator
    @ObservedObject private var settings = SettingsStore.shared
    @StateObject private var feed = ActivityFeed()
    @Environment(\.dynamicTypeSize) private var type
    @State private var tab = ActivityTab.funds
    @State private var asset: SendSelection
    @State private var filter = false
    @State private var selected: ActivityEntry?
    @State private var retry = UUID()
    @State private var index = ""
    @FocusState private var editing: Bool

    init(target: TreasuryTarget, data: TreasuryDataStore, nav: ShellNavigator, args: RouteArgs) {
        self.target = target
        self.data = data
        self.nav = nav
        let selection = try? SendSelection.parse(vault: args.optional("vault") ?? "0", mint: args.optional("mint") ?? "SOL")
        _asset = State(initialValue: selection ?? SendSelection(vaultIndex: 0, mint: "SOL"))
    }

    private struct Request: Equatable {
        let scope: ActivityScope?
        let retry: UUID
    }

    private var scope: ActivityScope? {
        if tab == .proposals { return nil }
        return ActivityScope(target: target, selection: tab == .funds ? asset : nil)
    }

    var body: some View {
        List {
            Section {
                if type.isAccessibilitySize { tabs.pickerStyle(.menu) }
                else { tabs.pickerStyle(.segmented) }
            }
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets())
            if let scope {
                addressPicker
                if feed.source == scope { history(scope) } else { ProgressView("Verifying history…") }
            } else { proposals }
        }
        .treasuryList()
        .navigationBarTitleDisplayMode(.inline)
        .scrollDismissesKeyboard(.interactively)
        .task(id: Request(scope: scope, retry: retry)) {
            if let scope { await feed.load(scope, settings: settings.settings) }
        }
        .task(id: feed.entries) {
            if feed.source == scope { await feed.preview() }
        }
        .refreshable {
            if let scope { await feed.load(scope, settings: settings.settings) }
            else { await data.refresh(multisig: target.multisig, settings: settings.settings) }
        }
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { editing = false }
            }
        }
        .sheet(isPresented: $filter) {
            ActivityAssetSheet(overview: data.overview, asset: $asset)
        }
        .sheet(item: $selected) { entry in
            ActivityReceipt(entry: entry, feed: feed)
        }
    }

    private var tabs: some View {
        Picker("History", selection: $tab) {
            ForEach(ActivityTab.allCases) { item in Text(item.rawValue).tag(item) }
        }
        .frame(minHeight: TreasuryStyle.target)
        .kitTestId("activity-tabs")
    }

    private var addressPicker: some View {
        Section {
            if tab == .funds {
                Button { filter = true } label: {
                    HStack(alignment: .firstTextBaseline) {
                        Text("Vault \(asset.vaultIndex) · \(SendSelection.label(asset.mint))")
                            .font(.headline).foregroundStyle(.primary)
                        Spacer()
                        Label("Change", systemImage: "slider.horizontal.3").font(.subheadline)
                    }
                    .frame(minHeight: TreasuryStyle.target)
                }
                .kitTestId("activity-filter")
            }
            if feed.source == scope, let address = feed.address {
                DisclosureGroup("Address checked") {
                    ReviewKey(tab == .squadron ? "Squadron" : asset.mint == "SOL" ? "Vault" : "Associated token account", address)
                    if tab == .funds, asset.mint != "SOL" { ReviewKey("Mint", asset.mint) }
                }.frame(minHeight: TreasuryStyle.target)
            }
        } footer: {
            if tab == .squadron {
                Text("Finalized transactions that mention this squadron. Open a record for signers and Squads instructions.")
            } else if asset.mint == "SOL" {
                Text("Finalized activity at this vault address. Net SOL changes include account rent and fees paid by the vault.")
            } else {
                Text("Finalized activity for this vault’s associated token account only. Other token accounts are excluded.")
            }
        }
    }

    @ViewBuilder private func history(_ scope: ActivityScope) -> some View {
        if feed.incomplete {
            Section {
                Label("The providers returned different histories. Only matching entries are shown.",
                      systemImage: "exclamationmark.triangle").font(.subheadline)
            }
        }
        if !feed.entries.isEmpty {
            Section {
                ForEach(feed.entries) { entry in
                    Button { selected = entry } label: { row(entry, scope: scope) }
                        .buttonStyle(.plain)
                }
            } header: { Text("Finalized · Both providers") }
        }
        if let issue = feed.issue {
            Section {
                Label(issue, systemImage: "exclamationmark.triangle").font(.subheadline)
                Button("Try again") { retry = UUID() }.frame(minHeight: TreasuryStyle.target)
                Button("RPC settings") { nav.open("settings") }.frame(minHeight: TreasuryStyle.target)
            }
        } else if feed.loading {
            ProgressView("Verifying history…").frame(minHeight: TreasuryStyle.target)
        } else if feed.hasMore {
            Button("Load older activity") {
                Task { await feed.load(scope, settings: settings.settings, more: true) }
            }
            .frame(minHeight: TreasuryStyle.target).kitTestId("activity-more")
        } else if feed.entries.isEmpty && !feed.incomplete {
            Section {
                Text("No finalized activity found for this address.").foregroundStyle(TreasuryStyle.muted)
            } footer: {
                Text("History is limited to records available from both providers.")
            }
        }
    }

    private func row(_ entry: ActivityEntry, scope: ActivityScope) -> some View {
        let detail = feed.details[entry.id]
        let title = detail.map { ActivitySummary.title($0, mint: scope.mint) } ??
            (entry.failed ? "Failed transaction" : "View transaction")
        let credit = scope.mint.flatMap { mint in
            detail.flatMap { ActivitySummary.movement($0, mint: mint) }
        }.map { $0.after > $0.before && !entry.failed } ?? false
        return HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text(title).font(.headline.monospacedDigit())
                    .foregroundStyle(credit ? TreasuryStyle.accent : Color.primary)
                if let detail, !entry.failed, detail.paymentGroups.count == 1, let group = detail.paymentGroups.first {
                    let payments = ActivityPaymentList(operation: group.operation, summary: group.summary)
                    if scope.mint != nil { Text(payments.title).font(.subheadline) }
                    if let total = payments.total {
                        Text("Payments · \(total)").font(.subheadline.monospacedDigit()).foregroundStyle(.primary)
                    }
                }
                if let detail, let actor = detail.signers.first {
                    Text("Signed by \(KitTime.shortKey(actor))" + (detail.signers.count > 1 ? " and others" : ""))
                        .font(.subheadline)
                }
                Text(entry.timestamp.map(PolicyAccess.timestamp) ?? "Slot \(entry.slot)").font(.footnote)
                Text(KitTime.shortKey(entry.signature)).font(.caption.monospaced())
            }
            Spacer()
            Image(systemName: entry.failed ? "exclamationmark.circle" : "chevron.right")
                .foregroundStyle(entry.failed ? Color.red : TreasuryStyle.muted).accessibilityHidden(true)
        }
        .foregroundStyle(TreasuryStyle.muted)
        .frame(minHeight: TreasuryStyle.target)
        .padding(.vertical, 4)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityHint("Review the signature and balance changes")
    }

    private var proposals: some View {
        let recent = data.proposals.filter { $0.multisig.value == target.multisig && $0.read.match }
        return Group {
            if data.hasError {
                TreasuryReadIssue(data: data, screen: "activity", open: { nav.open($0) })
            } else if data.isLoading && recent.isEmpty {
                ProgressView("Verifying recent proposals…")
            } else {
                Section {
                    if recent.isEmpty {
                        Text("No proposals found in this window.").foregroundStyle(TreasuryStyle.muted)
                    }
                    ForEach(recent, id: \.index.value) { item in
                        Button { nav.open("proposal/\(target.multisig)/\(item.index.value)") } label: {
                            VStack(alignment: .leading, spacing: 5) {
                                Text(ProposalModel.title(item)).font(.headline).foregroundStyle(.primary)
                                if let payments = VaultPaymentSummary(item.actions), payments.grouped,
                                   let total = payments.total {
                                    Text(total).font(.subheadline.monospacedDigit()).foregroundStyle(.primary)
                                }
                                let status = ProposalModel.statusView(item, needs: false)?.word ?? item.status.rawValue
                                Text("#\(item.index.value) · \(status)").font(.subheadline)
                                Text("Proposed by \(KitTime.shortKey(item.creator.value))").font(.subheadline)
                                Text(KitTime.clock(at: item.statusAt, now: data.currentNowMs)).font(.footnote)
                            }
                            .foregroundStyle(TreasuryStyle.muted)
                            .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target, alignment: .leading)
                            .padding(.vertical, 4).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                } header: { Text("Recent proposals") } footer: {
                    Text("Up to 10 recent records, or fewer when listing is unavailable. A proposal may never move funds.")
                }
            }
            Section {
                TextField("Proposal number", text: $index)
                    .keyboardType(.numberPad).focused($editing).frame(minHeight: TreasuryStyle.target)
                Button("Open by number") {
                    guard let value = ActivitySummary.index(index) else { return }
                    editing = false
                    nav.open("proposal/\(target.multisig)/\(value)")
                }
                .frame(minHeight: TreasuryStyle.target)
                .disabled(ActivitySummary.index(index) == nil)
            }
        }
    }
}
