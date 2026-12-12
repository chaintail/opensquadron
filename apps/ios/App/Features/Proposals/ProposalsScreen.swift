import ChainCore
import SwiftUI

/// S09 Proposals: segmented Needs you / Active / History tabs, optional vault and kind filters,
/// and inset grouped flight strips that push S10 Proposal Detail.
public struct ProposalsScreen: View {
    @ObservedObject private var store: ProposalsStore
    private let nav: ShellNavigator?
    private let onConnect: (() -> Void)?

    @EnvironmentObject private var badges: ShellBadges
    @State private var selectedTab: ProposalTab
    @State private var selectedVault: String = "all"
    @State private var selectedKind: String = "all"

    public init(
        store: ProposalsStore,
        initialTab: ProposalTab? = nil,
        nav: ShellNavigator? = nil,
        onConnect: (() -> Void)? = nil
    ) {
        self.store = store
        self.nav = nav
        self.onConnect = onConnect
        let defaultTab: ProposalTab = store.viewer.isWatchOnly ? .active : .needs
        _selectedTab = State(initialValue: initialTab ?? defaultTab)
    }

    public var body: some View {
        let tabs = ProposalModel.visibleTabs(for: store.viewer)
        let activeTab = tabs.contains(selectedTab) ? selectedTab : (tabs.first ?? .active)
        let snapshot = store.snapshot
        let nowMs = store.currentNowMs
        let grouped = proposalsByTab(snapshot: snapshot, nowMs: nowMs)
        let currentItems = filtered(grouped[activeTab] ?? [], tab: activeTab)
        let availableKinds = Array(Set((grouped[activeTab] ?? []).map { ProposalModel.kindWord($0).rawValue })).sorted()

        VStack(spacing: 0) {
            tabBar(tabs: tabs, activeTab: activeTab, counts: grouped)
            if activeTab != .needs, let snapshot, store.loadState != .loading {
                filterBar(snapshot: snapshot, kinds: availableKinds)
            }
            Divider()
            listBody(
                activeTab: activeTab,
                items: currentItems,
                snapshot: snapshot,
                nowMs: nowMs
            )
        }
        .background(TreasuryStyle.paper.ignoresSafeArea())
        .tint(TreasuryStyle.accent)
        .navigationTitle(ProposalWords.proposals)
        .navigationBarTitleDisplayMode(.inline)
        .kitTestId("s09")
        .task(id: store.scopeID) {
            syncBadge()
            await store.openProposals()
        }
        .onChange(of: store.scopeID) { _ in
            selectedKind = "all"
            selectedVault = "all"
            selectedTab = store.viewer.isWatchOnly ? .active : .needs
        }
        .onChange(of: store.proposals) { _ in syncBadge() }
        .onChange(of: store.viewer) { nextViewer in
            if nextViewer.isWatchOnly && selectedTab == .needs {
                selectedTab = .active
            }
            syncBadge()
        }
    }

    // MARK: - Pinned Controls

    private func tabBar(
        tabs: [ProposalTab],
        activeTab: ProposalTab,
        counts: [ProposalTab: [ProposalView]]
    ) -> some View {
        let showCounts = store.snapshot != nil && store.loadState != .loading
        let options = tabs.map { tab in
            KitSegmentOption(
                tab,
                label: tab.label,
                count: showCounts ? (counts[tab]?.count ?? 0) : nil,
                testId: tab.testId
            )
        }
        return KitSegmented(
            options,
            selection: Binding(
                get: { activeTab },
                set: { next in
                    selectedTab = next
                    selectedVault = "all"
                    selectedKind = "all"
                }
            )
        )
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
    }

    private func filterBar(snapshot: SquadronSnapshot, kinds: [String]) -> some View {
        HStack(spacing: 8) {
            Menu {
                Button(ProposalWords.allVaults) { selectedVault = "all" }
                ForEach(snapshot.vaults, id: \.index) { vault in
                    Button(ProposalWords.vault(Int(vault.index))) {
                        selectedVault = String(vault.index)
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "line.3.horizontal.decrease")
                        .font(.caption.weight(.semibold))
                        .accessibilityHidden(true)
                    Text(selectedVault == "all" ? ProposalWords.allVaults : ProposalWords.vault(Int(selectedVault) ?? 0))
                        .lineLimit(1)
                }
                .font(.subheadline.weight(.medium))
            }
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .controlSize(.small)
            .frame(minHeight: 44)
            .kitTestId("s09-filter-vault")

            Menu {
                Button(ProposalWords.allKinds) { selectedKind = "all" }
                ForEach(kinds, id: \.self) { kind in
                    Button(kind) { selectedKind = kind }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "line.3.horizontal.decrease")
                        .font(.caption.weight(.semibold))
                        .accessibilityHidden(true)
                    Text(selectedKind == "all" ? ProposalWords.allKinds : selectedKind)
                        .lineLimit(1)
                }
                .font(.subheadline.weight(.medium))
            }
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .controlSize(.small)
            .frame(minHeight: 44)
            .kitTestId("s09-filter-kind")

            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 8)
    }

    // MARK: - List Body

    private func listBody(
        activeTab: ProposalTab,
        items: [ProposalView],
        snapshot: SquadronSnapshot?,
        nowMs: Int64
    ) -> some View {
        List {
            SubmissionStatusSection(store: store, nav: nav)
            if case .error(let message) = store.loadState {
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(.orange)
                                .accessibilityHidden(true)
                            Text(message)
                                .font(.body)
                                .foregroundStyle(.primary)
                        }
                        KitButton(ProposalWords.tryAgain, tone: .secondary, small: true) {
                            Task { await store.reload() }
                        }
                    }
                    .padding(.vertical, 4)
                    .kitTestId("s09-error")
                }
            }

            if store.loadState == .loading && store.proposals.isEmpty {
                Section {
                    ProgressView("Verifying recent proposals")
                        .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
                        .padding(.vertical, TreasuryStyle.section)
                        .listRowBackground(TreasuryStyle.raised)
                }
            } else if store.loadState == .loaded && store.selectedMultisig == nil {
                Section {
                    VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                        Label("Choose a squadron", systemImage: "person.2")
                            .font(.headline)
                        Text("Select a treasury to see proposals, votes and transaction status.")
                            .font(.subheadline)
                            .foregroundStyle(TreasuryStyle.muted)
                        if let nav {
                            Button("Open squadrons") { nav.open("squadrons") }
                                .buttonStyle(.borderedProminent)
                                .tint(TreasuryStyle.solid)
                                .frame(minHeight: TreasuryStyle.target)
                        }
                    }
                    .padding(.vertical, TreasuryStyle.gap)
                    .listRowBackground(TreasuryStyle.raised)
                }
            } else if let snapshot, !items.isEmpty {
                if activeTab == .history {
                    ForEach(dayGroups(items, nowMs: nowMs), id: \.header) { group in
                        Section(group.header) {
                            ForEach(group.items, id: \.index.value) { proposal in
                                stripRow(proposal, snapshot: snapshot, nowMs: nowMs)
                            }
                        }
                    }
                } else {
                    Section {
                        ForEach(items, id: \.index.value) { proposal in
                            stripRow(proposal, snapshot: snapshot, nowMs: nowMs)
                        }
                    }
                }
            } else if store.loadState == .loaded {
                Section {
                    emptyView(tab: activeTab)
                }
            }
        }
        .treasuryList()
        .refreshable {
            await store.resumePending()
            await store.reload()
        }
    }

    private func stripRow(
        _ proposal: ProposalView,
        snapshot: SquadronSnapshot,
        nowMs: Int64
    ) -> some View {
        let needs = ProposalModel.needsYou(proposal, snapshot: snapshot, viewer: store.viewer, nowMs: nowMs)
        let creator = ProposalModel.member(in: snapshot, key: proposal.creator.value)
        let agentName = creator?.kind == .agent ? (creator?.label ?? ProposalWords.agent) : nil

        let stripContent = FlightStrip(
            state: ProposalModel.stripState(proposal, needs: needs, nowMs: nowMs),
            index: "#\(proposal.index.value)",
            kind: ProposalModel.kindWord(proposal).rawValue,
            vault: proposal.vaultIndex.map { ProposalWords.vault(Int($0)) },
            agent: agentName,
            age: ProposalModel.stripAge(atMs: proposal.statusAt, nowMs: nowMs),
            title: ProposalModel.title(proposal),
            amount: ProposalModel.stripAmount(proposal),
            checks: ProposalModel.stripChecks(proposal, snapshot: snapshot),
            testId: "s09-row-\(proposal.index.value)"
        ) {
            stripTrailing(proposal, snapshot: snapshot, needs: needs, nowMs: nowMs)
        }

        return Group {
            if nav != nil {
                NavigationLink(
                    value: ShellRoute(
                        pattern: "proposal/{multisig}/{index}",
                        args: RouteArgs([
                            "multisig": proposal.multisig.value,
                            "index": proposal.index.value,
                        ])
                    )
                ) {
                    stripContent
                }
            } else {
                NavigationLink {
                    ProposalDetailScreen(
                        store: store,
                        proposalIndex: proposal.index.value,
                        proposalMultisig: proposal.multisig.value,
                        nav: nav,
                        onConnect: onConnect
                    )
                } label: {
                    stripContent
                }
            }
        }
        .listRowBackground(TreasuryStyle.raised)
    }

    @ViewBuilder
    private func stripTrailing(
        _ proposal: ProposalView,
        snapshot: SquadronSnapshot,
        needs: Bool,
        nowMs: Int64
    ) -> some View {
        switch proposal.status {
        case .executed:
            CheckChip(ProposalWords.executed, tone: .pass)
        case .rejected:
            CheckChip(ProposalWords.rejected, tone: .stop)
        case .cancelled:
            CheckChip(ProposalWords.cancelled, tone: .none)
        case .approved:
            CountdownChip(
                executableAt: proposal.executableAt ?? 0,
                now: store.nowOverrideMs,
                testId: "s09-row-\(proposal.index.value)-countdown"
            )
        case .active, .draft:
            Formation(
                ProposalModel.formationInput(proposal, snapshot: snapshot, needs: needs),
                testId: "s09-row-\(proposal.index.value)-approvals"
            )
        }
    }

    private func emptyView(tab: ProposalTab) -> some View {
        VStack(spacing: 10) {
            Image(systemName: tab == .needs ? "checkmark.circle" : (tab == .active ? "tray" : "clock"))
                .font(.title2)
                .foregroundStyle(TreasuryStyle.accent)
                .frame(width: 52, height: 52)
                .background(TreasuryStyle.wash, in: Circle())
                .accessibilityHidden(true)

            Text(emptyTitle(tab))
                .font(.headline)
                .foregroundStyle(.primary)
                .multilineTextAlignment(.center)

            if let subtitle = emptySubtitle(tab) {
                Text(subtitle)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }

            if tab == .needs {
                KitButton(ProposalWords.emptyNeedsAction, tone: .secondary, small: true) {
                    selectedTab = .active
                }
                .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
        .kitTestId("s09-empty")
    }

    private func emptyTitle(_ tab: ProposalTab) -> String {
        switch tab {
        case .needs: return ProposalWords.emptyNeedsTitle
        case .active: return ProposalWords.emptyActiveTitle
        case .history: return ProposalWords.emptyHistoryTitle
        }
    }

    private func emptySubtitle(_ tab: ProposalTab) -> String? {
        switch tab {
        case .needs: return ProposalWords.emptyNeedsLine
        case .active: return ProposalWords.emptyActiveLine
        case .history: return nil
        }
    }

    // MARK: - Grouping & Helpers

    private func proposalsByTab(
        snapshot: SquadronSnapshot?,
        nowMs: Int64
    ) -> [ProposalTab: [ProposalView]] {
        guard let snapshot else {
            return [.needs: [], .active: [], .history: []]
        }
        var out: [ProposalTab: [ProposalView]] = [:]
        for tab in ProposalTab.allCases {
            let matching = store.proposals.filter {
                ProposalModel.inTab(tab, proposal: $0, snapshot: snapshot, viewer: store.viewer, nowMs: nowMs)
            }
            if tab == .history {
                out[tab] = matching.sorted { $0.statusAt > $1.statusAt }
            } else {
                out[tab] = ProposalModel.sortedByIndexDesc(matching)
            }
        }
        return out
    }

    private func filtered(_ items: [ProposalView], tab: ProposalTab) -> [ProposalView] {
        guard tab != .needs else { return items }
        return items.filter { p in
            let vaultOK = selectedVault == "all" || p.vaultIndex.map(String.init) == selectedVault
            let kindOK = selectedKind == "all" || ProposalModel.kindWord(p).rawValue == selectedKind
            return vaultOK && kindOK
        }
    }

    private struct DayGroup {
        let header: String
        var items: [ProposalView]
    }

    private func dayGroups(_ items: [ProposalView], nowMs: Int64) -> [DayGroup] {
        var groups: [DayGroup] = []
        for item in items {
            let header = ProposalModel.dayHeader(atMs: item.statusAt, nowMs: nowMs)
            if var last = groups.last, last.header == header {
                last.items.append(item)
                groups[groups.count - 1] = last
            } else {
                groups.append(DayGroup(header: header, items: [item]))
            }
        }
        return groups
    }

    private func syncBadge() {
        badges.set("proposals", store.needsYouCount())
    }
}
