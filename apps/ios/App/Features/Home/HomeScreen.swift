import ChainCore
import SwiftUI

/// Verified squadron overview, recent proposal activity and optional server valuations.
public struct HomeScreen: View {
    @ObservedObject private var data: TreasuryDataStore
    @ObservedObject private var identity: IdentityStore
    private let onOpenRoute: (String) -> Void
    private let onTransfer: ((Int64, String) -> Void)?
    @State private var showingReceive = false
    private let onUpdateProposalBadge: (Int) -> Void

    @State private var selectedVault: Int64?
    @State private var showingVaultSheet = false

    @Environment(\.dynamicTypeSize) private var typeSize

    public init(
        data: TreasuryDataStore = .shared,
        identity: IdentityStore = .shared,
        initialVault: Int64? = nil,
        onOpenRoute: @escaping (String) -> Void = { _ in },
        onTransfer: ((Int64, String) -> Void)? = nil,
        onUpdateProposalBadge: @escaping (Int) -> Void = { _ in }
    ) {
        self.data = data
        self.identity = identity
        self.onOpenRoute = onOpenRoute
        self.onTransfer = onTransfer
        self.onUpdateProposalBadge = onUpdateProposalBadge
        _selectedVault = State(initialValue: initialVault)
    }

    private var nowMs: Int64 { data.currentNowMs }

    private var viewer: HomeViewer {
        HomeViewer(key: identity.mode.key, canSign: identity.mode.canSign)
    }

    private var solReading: ReadingExact? {
        data.solPrice ?? data.overview?.balances.first(where: { $0.asset.mint.value == "SOL" })?.price
    }

    private var isValued: Bool {
        data.coverage == .valued
    }

    private var needsModel: HomeNeedsModel? {
        guard let overview = data.overview else { return nil }
        return HomeLogic.needs(
            proposals: data.proposals,
            health: data.healthFindings,
            snapshot: overview.snapshot,
            viewer: viewer,
            now: nowMs
        )
    }

    private var vaultButtonTitle: String {
        guard let selectedVault else { return "All vaults" }
        if let named = data.overview?.snapshot.vaults.first(where: { $0.index == selectedVault })?.name, !named.isEmpty {
            return named
        }
        return "Vault\(KitNumber.nbsp)\(selectedVault)"
    }

    public var body: some View {
        List {
            if data.hasError {
                TreasuryReadIssue(data: data, screen: "s05", open: onOpenRoute)
            }
            if let overview = data.overview {
                if isValued {
                    heroSection(
                        HomeLogic.hero(overview: overview, solPrice: solReading, vaultIndex: selectedVault),
                        overview: overview
                    )
                } else {
                    nativeBalance(overview)
                }
                if !data.hasError { needsSection }
                metricsSection(HomeLogic.metrics(overview: overview, snapshot: overview.snapshot, solPrice: solReading))
            } else if !data.hasError {
                ProgressView("Checking balances and proposals…")
                    .padding(.vertical, TreasuryStyle.inset)
            }
        }
        .treasuryList()
        .refreshable {
            await data.refresh(multisig: nil)
        }
        .onAppear {
            onUpdateProposalBadge(needsModel?.proposalCount ?? 0)
        }
        .onChange(of: data.overview?.snapshot.vaults) { vaults in
            showingReceive = false
            if let selectedVault, vaults?.contains(where: { $0.index == selectedVault }) != true {
                self.selectedVault = nil
            }
        }
        .onChange(of: needsModel?.proposalCount ?? 0) { count in
            onUpdateProposalBadge(count)
        }
        .onChange(of: data.hasError) { if $0 { showingReceive = false } }
        .kitSheet(isPresented: $showingReceive) {
            if let snapshot = data.overview?.snapshot, !data.hasError, !data.mismatch {
                let options = AssetsLogic.vaultOptions(from: snapshot)
                if let initial = selectedVault ?? options.first?.index {
                    ReceiveSheet(vaults: options, initialVaultIndex: initial, onClose: { showingReceive = false })
                }
            }
        }
        .kitSheet(isPresented: $showingVaultSheet) {
            if let overview = data.overview {
                HomeVaultSheet(
                    vaults: HomeLogic.vaultRows(overview: overview),
                    totalUsd: overview.navUsd.value,
                    selected: selectedVault,
                    onSelect: { next in
                        selectedVault = next
                        showingVaultSheet = false
                    },
                    onClose: { showingVaultSheet = false }
                )
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("s05")
    }

    private func nativeBalance(_ overview: SquadronOverview) -> some View {
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Text("Vault 0 balance")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(TreasuryStyle.muted)
                if let sol = overview.balances.first(where: { $0.asset.mint.value == "SOL" && $0.vaultIndex == 0 }) {
                    Text(AssetsLogic.exactAmountText(sol.amount.value, decimals: 9, symbol: "SOL"))
                        .font(.largeTitle.bold().monospacedDigit())
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .kitTestId("s05-sol")
                }
                Text(data.coverage.description ?? "")
                    .font(.subheadline)
                    .foregroundStyle(TreasuryStyle.muted)
                balanceDetails(overview)
            }
            .padding(.vertical, TreasuryStyle.gap)
            .listRowBackground(TreasuryStyle.raised)
        }
    }

    @ViewBuilder
    private func balanceDetails(_ overview: SquadronOverview) -> some View {
        Text("Updated \(KitTime.clock(at: overview.observedAt, now: nowMs))")
            .font(.footnote.monospacedDigit())
            .foregroundStyle(TreasuryStyle.muted)
        if !data.hasError && !data.mismatch && !overview.snapshot.vaults.isEmpty {
            TreasuryActions(
                prefix: "s05", vaults: AssetsLogic.vaultOptions(from: overview.snapshot), selected: selectedVault,
                canInitiate: viewer.canSign && overview.snapshot.members.contains { $0.key.value == viewer.key && $0.initiate },
                transfer: onTransfer, receive: { showingReceive = true }, contacts: { onOpenRoute("address-book") }
            )
            .disabled(data.isLoading)
        }
        Button {
            data.openHoldings = OpenHoldings(multisig: overview.snapshot.multisig.value, vault: selectedVault)
            onOpenRoute("assets")
        } label: {
            HStack {
                Text("View assets")
                Spacer()
                Image(systemName: "chevron.forward")
                    .font(.caption.weight(.semibold))
                    .accessibilityHidden(true)
            }
            .font(.headline)
            .foregroundStyle(TreasuryStyle.accent)
            .frame(minHeight: TreasuryStyle.target)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .kitTestId("s05-assets")
    }

    private func heroSection(_ heroModel: HomeHeroModel, overview: SquadronOverview) -> some View {
        let held = HomeLogic.holdings(in: overview.balances, vaultIndex: selectedVault)
        let hasMissingPrices = held.contains { $0.valueUsd == nil && $0.amount.value != "0" }
        let noPrices = hasMissingPrices && held.allSatisfy { $0.valueUsd == nil }
        return Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                KitFlow(spacing: TreasuryStyle.gap, rowSpacing: TreasuryStyle.gap) {
                    Text(hasMissingPrices ? "Priced assets" : "Net asset value")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(TreasuryStyle.muted)
                    if overview.snapshot.vaults.count > 1 {
                        Button {
                            showingVaultSheet = true
                        } label: {
                            Label(vaultButtonTitle, systemImage: "chevron.up.chevron.down")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(TreasuryStyle.accent)
                                .frame(minHeight: TreasuryStyle.target)
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint("Change the vault shown in this balance.")
                        .kitTestId("s05-vault-select")
                    }
                }

                if noPrices {
                    Text("Price unavailable").font(.title2.bold())
                } else {
                    heroNavView(heroModel.navUsd)
                        .kitTestId("s05-nav")
                }
                if hasMissingPrices {
                    Text("Some assets have no price and are excluded.")
                        .font(.footnote)
                        .foregroundStyle(TreasuryStyle.muted)
                }

                KitFlow(spacing: 8, rowSpacing: 6) {
                    if let day = heroModel.dayChange, !hasMissingPrices {
                        HStack(spacing: 4) {
                            Image(systemName: day.direction > 0 ? "arrow.up.right" : (day.direction < 0 ? "arrow.down.right" : "minus"))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(day.direction > 0 ? Color.green : (day.direction < 0 ? Color.red : Color(.secondaryLabel)))
                                .accessibilityHidden(true)
                            Text(day.percentText)
                                .kitText(OSType.label, numeric: true)
                                .foregroundStyle(day.direction > 0 ? Color.green : (day.direction < 0 ? Color.red : Color(.secondaryLabel)))
                            Text(day.usdText)
                                .kitText(OSType.caption, numeric: true)
                                .foregroundStyle(Color(.secondaryLabel))
                        }
                        .lineLimit(1)
                        .kitTestId("s05-day-change")
                    }

                    if let solText = heroModel.solPriceText {
                        Text(solText)
                            .kitText(OSType.caption, numeric: true)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }

                    if let reading = heroModel.priceReading,
                       let kitSource = KitSource(rawValue: reading.source.rawValue) {
                        SourceChip(
                            kitSource,
                            observedAt: reading.sourceAt ?? reading.observedAt,
                            now: nowMs,
                            freshMs: HomeLogic.freshMs(for: reading.source),
                            stale: reading.stale
                        )
                    }
                }

                if !heroModel.allocation.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        AllocationBar(heroModel.allocation, label: heroModel.allocationLabel, legend: false, testId: "s05-alloc")
                        KitFlow(spacing: 12, rowSpacing: 4) {
                            ForEach(Array(heroModel.allocation.enumerated()), id: \.element.id) { item in
                                HStack(spacing: 6) {
                                    Circle()
                                        .fill(allocationColor(item.offset))
                                        .frame(width: 8, height: 8)
                                        .accessibilityHidden(true)
                                    Text(item.element.label)
                                        .kitText(OSType.caption)
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
                                    if let share = item.element.share {
                                        Text(share)
                                            .kitText(OSType.monoSmall, numeric: true)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                }
                            }
                        }
                    }
                    .padding(.top, 2)
                }
                balanceDetails(overview)
            }
            .padding(.vertical, TreasuryStyle.gap)
            .listRowBackground(TreasuryStyle.raised)
        }
    }

    /// Renders `MoneyDisplay` on one line without ever truncating; falls back to `.title` if an
    /// extremely large NAV or accessibility text size exceeds the row width.
    @ViewBuilder
    private func heroNavView(_ value: String) -> some View {
        let formatted = (try? KitNumber.usd(value, HomeLogic.round)) ?? "$0.00"
        ViewThatFits(in: .horizontal) {
            MoneyDisplay(value, rounding: HomeLogic.round)
            Text(formatted)
                .font(.title.weight(.bold).monospacedDigit())
                .foregroundStyle(.primary)
                .lineLimit(1)
                .minimumScaleFactor(0.65)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(formatted)
    }

    private func allocationColor(_ index: Int) -> Color {
        switch index % 5 {
        case 0: return .accentColor
        case 1: return .green
        case 2: return .orange
        case 3: return .secondary
        default: return .red
        }
    }

    private var needsSection: some View {
        let heading = needsModel?.mode == .watch ? "Open proposals" : "Needs you"
        let strips = Array((needsModel?.strips ?? []).prefix(HomeLogic.maxPhoneStrips))
        let proposalCount = needsModel?.proposalCount ?? 0

        return Section {
            if strips.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text(needsModel?.mode == .watch ? "No open proposals found" : "No recent requests")
                        .kitText(OSType.heading)
                        .foregroundStyle(.primary)
                    Text("Only recent proposals are checked on this device.")
                        .kitText(OSType.bodySmall)
                        .foregroundStyle(.secondary)
                    KitButton("All proposals", tone: .secondary, small: true, testId: "s05-all-proposals") {
                        onOpenRoute("proposals")
                    }
                }
                .padding(.vertical, 6)
                .kitTestId("s05-empty")
            } else {
                ForEach(strips) { strip in
                    if strip.route == "health" {
                        Label(strip.title, systemImage: "exclamationmark.shield.fill")
                            .font(.headline)
                            .kitTestId(strip.testId)
                    } else {
                        Button {
                            onOpenRoute(strip.route)
                        } label: {
                            FlightStrip(
                                state: strip.state,
                                index: strip.index,
                                kind: strip.kind,
                                vault: strip.vault,
                                proposeOnly: strip.proposeOnly,
                                age: strip.age,
                                title: strip.title,
                                amount: strip.amount,
                                checks: strip.checks,
                                testId: strip.testId
                            ) {
                                stripEndView(strip.end)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }

                if !identity.mode.canSign {
                    HStack(spacing: 12) {
                        Text("Connect a wallet to vote")
                            .kitText(OSType.caption)
                            .foregroundStyle(.secondary)
                        Spacer(minLength: 8)
                        KitButton("Connect", tone: .secondary, small: true) {
                            onOpenRoute("connect")
                        }
                    }
                }

                Button {
                    onOpenRoute("proposals")
                } label: {
                    HStack {
                        Text("All proposals")
                            .kitText(OSType.body)
                            .foregroundStyle(TreasuryStyle.accent)
                        Spacer()
                        Image(systemName: "chevron.forward")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color(.tertiaryLabel))
                            .accessibilityHidden(true)
                    }
                    .frame(minHeight: TreasuryStyle.target)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .kitTestId("s05-all-proposals")
            }
        } header: {
            HStack {
                Text(heading)
                Spacer()
                if proposalCount > 0 {
                    Text("\(proposalCount) recent")
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
        }
        .kitTestId("s05-needs")
    }

    @ViewBuilder
    private func stripEndView(_ end: HomeStripEnd?) -> some View {
        switch end {
        case .formation(let input):
            Formation(input)
        case .countdown(let executableAt):
            CountdownChip(executableAt: executableAt, now: data.referenceNowMs)
        case nil:
            EmptyView()
        }
    }

    private func metricsSection(_ metricsModel: HomeMetricsModel) -> some View {
        let singleColumn = !isValued || typeSize.isAccessibilitySize || typeSize >= .xxxLarge
        let columns = singleColumn
            ? [GridItem(.flexible())]
            : [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]

        return Section {
            LazyVGrid(columns: columns, alignment: .leading, spacing: 10) {
                if isValued {
                    metricCard(title: "Liquid reserves", metric: metricsModel.reserves, testId: "s05-metric-reserves")
                    metricCard(title: "Runway", metric: metricsModel.runway, testId: "s05-metric-runway")
                    metricCard(title: "Net SOL exposure", metric: metricsModel.netSol, testId: "s05-metric-net-sol")
                }
                metricCard(title: "Threshold", metric: metricsModel.threshold, testId: "s05-metric-threshold")
            }
            .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
            .listRowBackground(Color.clear)
        }
    }

    private func metricCard(title: String, metric: HomeMetric, testId: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .kitText(OSType.placard)
                .foregroundStyle(.secondary)
            Text(metric.value)
                .kitText(OSType.figure, numeric: true)
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
                .minimumScaleFactor(0.8)
            Text(metric.caption)
                .kitText(OSType.caption, numeric: true)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(TreasuryStyle.inset)
        .background(TreasuryStyle.raised, in: RoundedRectangle(cornerRadius: TreasuryStyle.radius))
        .accessibilityElement(children: .combine)
        .kitTestId(testId)
    }

}

private struct HomeVaultSheet: View {
    let vaults: [HomeVaultRow]
    let totalUsd: String
    let selected: Int64?
    let onSelect: (Int64?) -> Void
    let onClose: () -> Void

    var body: some View {
        NavigationStack {
            List {
                Button {
                    onSelect(nil)
                } label: {
                    HStack {
                        Text("All vaults")
                            .kitText(OSType.label)
                            .foregroundStyle(.primary)
                        Spacer()
                        if vaults.allSatisfy({ $0.valueUsd != nil }) {
                            MoneyText(totalUsd, rounding: HomeLogic.round)
                        }
                        if selected == nil {
                            Image(systemName: "checkmark")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(TreasuryStyle.accent)
                        }
                    }
                    .frame(minHeight: TreasuryStyle.target)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                ForEach(vaults) { vault in
                    Button {
                        onSelect(vault.index)
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(vault.name ?? vault.label)
                                    .kitText(OSType.label)
                                    .foregroundStyle(.primary)
                                if vault.name != nil {
                                    Text(vault.label)
                                        .kitText(OSType.caption)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            Spacer()
                            if let value = vault.valueUsd {
                                MoneyText(value, rounding: HomeLogic.round)
                            } else {
                                Text("No price").foregroundStyle(.secondary)
                            }
                            if selected == vault.index {
                                Image(systemName: "checkmark")
                                    .font(.body.weight(.semibold))
                                    .foregroundStyle(TreasuryStyle.accent)
                            }
                        }
                        .frame(minHeight: TreasuryStyle.target)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .treasuryList()
            .navigationTitle("Choose vault")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: onClose)
                }
            }
        }
    }
}
