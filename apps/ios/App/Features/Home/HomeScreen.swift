import ChainCore
import SwiftUI

/// S05 Home: net asset value hero with source and age, "Needs you" proposal strips right under
/// the hero, and a 2 x 2 metrics grid. Zero filled buttons; stock inset grouped SwiftUI.
public struct HomeScreen: View {
    @ObservedObject private var data: TreasuryDataStore
    @ObservedObject private var identity: IdentityStore
    private let onOpenRoute: (String) -> Void
    private let onUpdateProposalBadge: (Int) -> Void

    @State private var selectedVault: Int64?
    @State private var showingVaultSheet = false

    @Environment(\.dynamicTypeSize) private var typeSize

    public init(
        data: TreasuryDataStore = .shared,
        identity: IdentityStore = .shared,
        initialVault: Int64? = nil,
        onOpenRoute: @escaping (String) -> Void = { _ in },
        onUpdateProposalBadge: @escaping (Int) -> Void = { _ in }
    ) {
        self.data = data
        self.identity = identity
        self.onOpenRoute = onOpenRoute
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

    private var heroModel: HomeHeroModel {
        if let overview = data.overview {
            return HomeLogic.hero(overview: overview, solPrice: solReading, vaultIndex: selectedVault)
        }
        return Self.loadingHero
    }

    private var metricsModel: HomeMetricsModel {
        if let overview = data.overview {
            return HomeLogic.metrics(overview: overview, snapshot: overview.snapshot, solPrice: solReading)
        }
        return Self.loadingMetrics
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

    private var isLoading: Bool {
        data.isLoading || (data.overview == nil && !data.hasError)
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
            heroSection

            if data.hasError {
                errorSection
            }

            needsSection
            metricsSection
        }
        .listStyle(.insetGrouped)
        .kitImmediateTouches()
        .refreshable {
            await data.refresh(multisig: data.overview?.snapshot.multisig.value)
        }
        .onAppear {
            if let count = needsModel?.proposalCount {
                onUpdateProposalBadge(count)
            }
        }
        .onChange(of: needsModel?.proposalCount ?? 0) { count in
            onUpdateProposalBadge(count)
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

    private var heroSection: some View {
        Section {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    Text("Net asset value")
                        .kitText(OSType.placard)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    Button {
                        showingVaultSheet = true
                    } label: {
                        HStack(spacing: 4) {
                            Text(vaultButtonTitle)
                                .font(.footnote.weight(.semibold))
                                .lineLimit(1)
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.caption2.weight(.semibold))
                                .accessibilityHidden(true)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color(.tertiarySystemFill), in: Capsule())
                        .foregroundStyle(.primary)
                        .frame(minHeight: 32)
                    }
                    .buttonStyle(.plain)
                    .disabled(data.overview == nil)
                    .kitTestId("s05-vault-select")
                }

                heroNavView(heroModel.navUsd)
                    .kitTestId("s05-nav")

                KitFlow(spacing: 8, rowSpacing: 6) {
                    if let day = heroModel.dayChange {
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
            }
            .padding(.vertical, 4)
            .kitLoading(isLoading)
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

    private var errorSection: some View {
        Section {
            VStack(alignment: .leading, spacing: 8) {
                Label {
                    Text("Could not read the squadron from either endpoint.")
                        .kitText(OSType.bodySmall)
                } icon: {
                    Image(systemName: "xmark.octagon.fill")
                        .foregroundStyle(.red)
                }
                .foregroundStyle(.primary)

                if let observedAt = data.overview?.observedAt {
                    Text("Showing values from \(KitTime.clock(at: observedAt, now: nowMs)).")
                        .kitText(OSType.caption, numeric: true)
                        .foregroundStyle(.secondary)
                }

                KitButton("Try again", tone: .secondary, small: true) {
                    Task { await data.refresh(multisig: data.overview?.snapshot.multisig.value) }
                }
            }
            .padding(.vertical, 4)
            .kitTestId("s05-error")
        }
    }

    private var needsSection: some View {
        let heading = needsModel?.mode == .watch ? "Waiting for votes" : "Needs you"
        let strips = Array((needsModel?.strips ?? []).prefix(HomeLogic.maxPhoneStrips))
        let proposalCount = needsModel?.proposalCount ?? 0

        return Section {
            if isLoading {
                ForEach(0..<2, id: \.self) { i in
                    FlightStrip(
                        state: .you,
                        index: "#\(i + 1)",
                        kind: "Hedge",
                        vault: "Vault\(KitNumber.nbsp)0",
                        age: "4 min",
                        title: "Close a short SOL-PERP position on Jupiter",
                        amount: "$241.85",
                        checks: [StripCheck("Request simulated")]
                    ) {
                        Formation(FormationInput(voters: 3, threshold: 2, approved: 1, yourTurn: true))
                    }
                    .kitLoading(true)
                }
            } else if strips.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Nothing needs you")
                        .kitText(OSType.heading)
                        .foregroundStyle(.primary)
                    Text("New proposals and health flags show here.")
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
                    Button {
                        onOpenRoute(strip.route)
                    } label: {
                        FlightStrip(
                            state: strip.state,
                            index: strip.index,
                            kind: strip.kind,
                            vault: strip.vault,
                            agent: strip.agent,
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

                if needsModel?.mode == .watch {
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
                            .foregroundStyle(Color.accentColor)
                        Spacer()
                        Image(systemName: "chevron.forward")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color(.tertiaryLabel))
                            .accessibilityHidden(true)
                    }
                    .frame(minHeight: 32)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .kitTestId("s05-all-proposals")
            }
        } header: {
            HStack {
                Text(heading)
                Spacer()
                if !isLoading && proposalCount > 0 {
                    Text("\(proposalCount) in proposals")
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

    private var metricsSection: some View {
        let singleColumn = typeSize.isAccessibilitySize || typeSize >= .xxxLarge
        let columns = singleColumn
            ? [GridItem(.flexible())]
            : [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]

        return Section {
            LazyVGrid(columns: columns, alignment: .leading, spacing: 10) {
                metricCard(title: "Liquid reserves", metric: metricsModel.reserves, testId: "s05-metric-reserves")
                metricCard(title: "Runway", metric: metricsModel.runway, testId: "s05-metric-runway")
                metricCard(title: "Net SOL exposure", metric: metricsModel.netSol, testId: "s05-metric-net-sol")
                metricCard(title: "Threshold", metric: metricsModel.threshold, testId: "s05-metric-threshold")
            }
            .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
            .listRowBackground(Color.clear)
            .kitLoading(isLoading)
        }
    }

    private func metricCard(title: String, metric: HomeMetric, testId: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .kitText(OSType.placard)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Text(metric.value)
                .kitText(OSType.figure, numeric: true)
                .foregroundStyle(metric.isActionable ? Color.accentColor : Color.primary)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Text(metric.caption)
                .kitText(OSType.caption, numeric: true)
                .foregroundStyle(.secondary)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .kitCard(padding: 12)
        .accessibilityElement(children: .combine)
        .kitTestId(testId)
    }

    private static let loadingHero = HomeHeroModel(
        navUsd: "16587.43",
        dayChange: HomeDayChange(direction: 0, percentText: "+0.00%", usdText: "+$0.00 today"),
        solPriceText: "SOL\(KitNumber.nbsp)$0.00",
        priceReading: nil,
        allocation: [
            KitShare(id: "usdc", label: "USDC", value: "3", share: "75.0%", pattern: .solid),
            KitShare(id: "sol", label: "SOL", value: "1", share: "25.0%", pattern: .hatch),
        ],
        allocationLabel: ""
    )

    private static let loadingMetrics = HomeMetricsModel(
        reserves: HomeMetric(value: "$0.00", exact: nil, caption: "USDC in vaults", isActionable: false),
        runway: HomeMetric(value: "0.0\(KitNumber.nbsp)months", exact: nil, caption: "at $0.00 a month", isActionable: false),
        netSol: HomeMetric(value: "0.0000\(KitNumber.nbsp)SOL", exact: nil, caption: "0% of NAV", isActionable: false),
        threshold: HomeMetric(value: "2 of 3", exact: nil, caption: "3 signers", isActionable: false)
    )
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
                        MoneyText(totalUsd, rounding: HomeLogic.round)
                        if selected == nil {
                            Image(systemName: "checkmark")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(Color.accentColor)
                        }
                    }
                    .frame(minHeight: 40)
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
                            MoneyText(vault.valueUsd, rounding: HomeLogic.round)
                            if selected == vault.index {
                                Image(systemName: "checkmark")
                                    .font(.body.weight(.semibold))
                                    .foregroundStyle(Color.accentColor)
                            }
                        }
                        .frame(minHeight: 40)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .listStyle(.insetGrouped)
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
