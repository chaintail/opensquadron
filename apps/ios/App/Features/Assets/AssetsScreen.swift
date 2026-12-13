import ChainCore
import SwiftUI
import UIKit

/// S06 Assets with vault selector, vault holdings with source and age, venue
/// equity, and Receive sheet with QR code and 4-character grouped address. Only proposers can start a transfer.
public struct AssetsScreen: View {
    @ObservedObject private var data: TreasuryDataStore
    @ObservedObject private var identity = IdentityStore.shared
    private let onTransfer: ((Int64, String) -> Void)?
    private let onOpenRoute: (String) -> Void
    @State private var selection: VaultSelection
    @State private var showingReceive = false

    public init(
        data: TreasuryDataStore = .shared,
        initialSelection: VaultSelection = .vault(0),
        onOpenRoute: @escaping (String) -> Void = { _ in },
        onTransfer: ((Int64, String) -> Void)? = nil
    ) {
        self.data = data
        self.onOpenRoute = onOpenRoute
        self.onTransfer = onTransfer
        _selection = State(initialValue: initialSelection)
    }

    private var nowMs: Int64 { data.currentNowMs }

    private var vaults: [VaultOption] {
        guard let snapshot = data.overview?.snapshot else { return [] }
        return AssetsLogic.vaultOptions(from: snapshot)
    }

    private var resolvedSelection: VaultSelection {
        switch selection {
        case .all:
            return .all
        case .vault(let index):
            if vaults.contains(where: { $0.index == index }) {
                return .vault(index)
            }
            if let first = vaults.first {
                return .vault(first.index)
            }
            return .all
        }
    }

    private var holdings: HoldingsModel? {
        guard let overview = data.overview else { return nil }
        return AssetsLogic.holdings(balances: overview.balances, selection: resolvedSelection)
    }

    private var venues: VenueRowsModel? {
        guard let overview = data.overview else { return nil }
        return AssetsLogic.venueRows(
            balances: overview.balances,
            positions: data.positions,
            snapshot: overview.snapshot,
            selection: resolvedSelection
        )
    }

    private var canInitiate: Bool {
        guard identity.mode.canSign, let key = identity.mode.key,
              !data.hasError, !data.mismatch, !data.isLoading else { return false }
        return data.overview?.snapshot.members.contains { $0.key.value == key && $0.initiate } == true
    }

    private var selectedIndex: Int64? {
        if case let .vault(index) = resolvedSelection { return index }
        return nil
    }

    private func applySelection() {
        guard let intent = data.openHoldings, let snapshot = data.overview?.snapshot else { return }
        data.openHoldings = nil
        if let next = intent.selection(for: snapshot) { selection = next }
    }

    private var receiveInitialVaultIndex: Int64 {
        switch resolvedSelection {
        case .vault(let idx): return idx
        case .all: return vaults.first?.index ?? 0
        }
    }

    public var body: some View {
        List {
            if data.hasError {
                TreasuryReadIssue(data: data, screen: "s06", open: onOpenRoute)
            }
            if let holdings {
                controlsSection
                if holdings.rows.isEmpty {
                    emptyVaultSection
                } else {
                    inVaultsSection(holdings)
                }
                if data.venueDataUnavailable {
                    Section("At venues") {
                        Label("Venue balances unavailable. Pull to refresh.", systemImage: "exclamationmark.triangle")
                            .font(.subheadline)
                            .kitTestId("s06-venue-unavailable")
                    }
                } else if let venues, !venues.rows.isEmpty {
                    atVenuesSection(venues)
                }
            } else if !data.hasError {
                ProgressView("Checking balances…")
                    .padding(.vertical, TreasuryStyle.inset)
                    .kitTestId("s06-loading")
            }
        }
        .treasuryList()
        .onAppear { applySelection() }
        .onChange(of: data.openHoldings) { _ in applySelection() }
        .refreshable { await data.refresh(multisig: nil) }
        .onChange(of: data.hasError) { failed in
            if failed { showingReceive = false }
        }
        .onChange(of: vaults) { _ in
            showingReceive = false
            selection = resolvedSelection
        }
        .kitSheet(isPresented: $showingReceive) {
            if !vaults.isEmpty, !data.hasError {
                ReceiveSheet(
                    vaults: vaults,
                    initialVaultIndex: receiveInitialVaultIndex,
                    onClose: { showingReceive = false }
                )
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("s06")
    }

    private var controlsSection: some View {
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                if vaults.count > 1 {
                    Picker("Vault", selection: Binding(get: { resolvedSelection }, set: { selection = $0 })) {
                        Text("All vaults").tag(VaultSelection.all)
                        ForEach(vaults) { vault in
                            Text(vault.selectionLabel).tag(VaultSelection.vault(vault.index))
                        }
                    }
                    .pickerStyle(.menu)
                    .frame(minHeight: TreasuryStyle.target)
                    .kitTestId("s06-vault-select")
                } else if let vault = vaults.first {
                    Text(vault.selectionLabel)
                        .font(.headline)
                        .accessibilityAddTraits(.isHeader)
                }
                if let note = data.coverage.description {
                    Text(note).font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                }
                if let at = data.overview?.observedAt {
                    Text("Updated \(KitTime.clock(at: at, now: nowMs))")
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(TreasuryStyle.muted)
                }
                if !vaults.isEmpty, !data.hasError {
                    TreasuryActions(
                        prefix: "s06", vaults: vaults, selected: selectedIndex,
                        canInitiate: canInitiate, transfer: onTransfer,
                        receive: { showingReceive = true }, contacts: { onOpenRoute("address-book") }
                    )
                    .disabled(data.isLoading || data.mismatch)
                }
            }
            .padding(.vertical, TreasuryStyle.gap)
            .listRowBackground(TreasuryStyle.raised)
        }
    }

    private var emptyVaultSection: some View {
        Section {
            VStack(spacing: 12) {
                Image(systemName: "tray")
                    .font(.title2)
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Text("No holdings reported")
                    .kitText(OSType.heading)
                    .foregroundStyle(.primary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 20)
            .kitTestId("s06-empty")
        }
    }

    private func inVaultsSection(_ holdings: HoldingsModel) -> some View {
        Section("In vaults") {
            ForEach(holdings.rows) { row in
                assetRowView(row)
                    .contextMenu {
                        if canInitiate, let onTransfer, let selectedIndex {
                            Button {
                                onTransfer(selectedIndex, row.id)
                            } label: {
                                Label("Send " + row.symbol, systemImage: "arrow.up.right")
                            }
                        }
                        Button {
                            UIPasteboard.general.setItems([["public.utf8-plain-text": row.id]],
                                options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
                        } label: {
                            Label(row.id == "SOL" ? "Copy symbol" : "Copy mint address", systemImage: "doc.on.doc")
                        }
                    }
            }
            if data.coverage == .valued {
                if holdings.rows.contains(where: { $0.valueUsd == nil }) {
                    Text("Total unavailable while prices are missing.")
                        .font(.footnote)
                        .foregroundStyle(TreasuryStyle.muted)
                        .kitTestId("s06-incomplete")
                } else {
                    LabeledContent("Total") {
                        Text(holdings.totalText)
                            .kitText(OSType.value, numeric: true)
                            .foregroundStyle(.primary)
                    }
                    .kitTestId("s06-in-vaults-total")
                }
            }
        }
        .listRowBackground(TreasuryStyle.raised)
        .kitTestId("s06-in-vaults")
    }

    private func assetRowView(_ row: AssetRowModel) -> some View {
        VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
            HStack(spacing: TreasuryStyle.gap) {
                assetBadge(symbol: row.symbol)
                VStack(alignment: .leading) {
                    Text(row.symbol)
                        .font(.headline)
                    if let name = row.name {
                        Text(name).font(.footnote).foregroundStyle(TreasuryStyle.muted)
                    } else {
                        Text(KitTime.shortKey(row.id))
                            .kitText(OSType.monoSmall)
                            .foregroundStyle(TreasuryStyle.muted)
                    }
                }
                Spacer()
                if row.valueUsd != nil {
                    Text(row.valueText)
                        .font(.headline.monospacedDigit())
                        .kitTestId("s06-row-\(row.id)-value")
                }
            }
            Text(row.amountText)
                .font(.body.monospacedDigit())
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .kitTestId("s06-row-\(row.id)-amount")

            KitFlow(spacing: 8, rowSpacing: 4) {
                if row.share != nil {
                    Text(row.shareText)
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(TreasuryStyle.muted)
                }
                if let priceText = row.priceText,
                   let reading = row.reading,
                   let kitSource = KitSource(rawValue: reading.source.rawValue) {
                    Text(priceText)
                        .kitText(OSType.caption, numeric: true)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .kitTestId("s06-row-\(row.id)-price")
                    SourceChip(
                        kitSource,
                        observedAt: reading.sourceAt ?? reading.observedAt,
                        now: nowMs,
                        freshMs: AssetsLogic.freshMs(for: reading.source),
                        stale: reading.stale
                    )
                } else if data.coverage == .valued {
                    Text("No price")
                        .kitText(OSType.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .kitTestId("s06-row-\(row.id)-price")
                }

                if let liqText = row.liquidityAdjustedText {
                    Text("Liquidity adjusted \(liqText)")
                        .kitText(OSType.caption, numeric: true)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }
        .padding(.vertical, 4)
        .frame(minHeight: 60)
        .accessibilityElement(children: .combine)
        .kitTestId("s06-row-\(row.id)")
    }

    private func assetBadge(symbol: String) -> some View {
        Text(String(symbol.prefix(2)).uppercased())
            .kitText(OSType.monoSmall)
            .foregroundStyle(.primary)
            .frame(width: 28, height: 28)
            .background(Color(.tertiarySystemFill), in: Circle())
            .accessibilityHidden(true)
    }

    private func atVenuesSection(_ venues: VenueRowsModel) -> some View {
        let countByVenue = Dictionary(grouping: venues.rows, by: \.venue).mapValues(\.count)
        return Section("At venues") {
            ForEach(Array(venues.rows.enumerated()), id: \.element.id) { idx, row in
                let duplicate = (countByVenue[row.venue] ?? 0) > 1
                let testId = duplicate ? "s06-venue-\(row.venue.rawValue)-\(idx)" : "s06-venue-\(row.venue.rawValue)"
                venueRowView(row, testId: testId)
            }
            LabeledContent("Total") {
                Text(venues.totalText)
                    .kitText(OSType.value, numeric: true)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .fixedSize()
            }
            .kitTestId("s06-at-venues-total")
        }
        .kitTestId("s06-at-venues")
    }

    private func venueRowView(_ row: VenueRowModel, testId: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(row.name)
                    .kitText(OSType.label)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                if row.isExperimental {
                    KitTag(.experimental)
                }
                Spacer(minLength: 8)
                Text(KitTime.shortKey(row.account))
                    .kitText(OSType.mono)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Equity")
                        .kitText(OSType.caption)
                        .foregroundStyle(.secondary)
                    Text(row.equityText)
                        .kitText(OSType.value, numeric: true)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .fixedSize()
                }
                Spacer(minLength: 12)
                VStack(alignment: .trailing, spacing: 2) {
                    Text("Unrealised PnL")
                        .kitText(OSType.caption)
                        .foregroundStyle(.secondary)
                    MoneyText(row.pnlUsd, rounding: .halfEven, signed: true, role: OSType.value)
                }
            }
        }
        .padding(.vertical, 4)
        .frame(minHeight: 60)
        .accessibilityElement(children: .combine)
        .kitTestId(testId)
    }

}

/// Receive sheet: vault picker, QR code, 4-character grouped monospace address, Copy address, Share.
public struct ReceiveSheet: View {
    let vaults: [VaultOption]
    let onClose: () -> Void

    @State private var selectedIndex: Int64
    @State private var copied = false

    public init(vaults: [VaultOption], initialVaultIndex: Int64, onClose: @escaping () -> Void) {
        self.vaults = vaults
        self.onClose = onClose
        _selectedIndex = State(initialValue: initialVaultIndex)
    }

    private var currentVault: VaultOption? {
        vaults.first(where: { $0.index == selectedIndex }) ?? vaults.first
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                if let vault = currentVault {
                    VStack(spacing: 16) {
                        if vaults.count > 1 {
                            Picker("Vault", selection: $selectedIndex) {
                                ForEach(vaults) { option in
                                    Text(option.selectionLabel).tag(option.index)
                                }
                            }
                            .pickerStyle(.menu)
                            .onChange(of: selectedIndex) { _ in copied = false }
                            .frame(minHeight: TreasuryStyle.target)
                            .kitTestId("s06-receive-vault")
                        }

                        Text("\(vault.selectionLabel) address")
                            .kitText(OSType.heading)
                            .foregroundStyle(.primary)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        QRCodeCard(
                            text: vault.address,
                            label: "\(vault.selectionLabel) address",
                            side: 220,
                            testId: "s06-receive-qr"
                        )

                        groupedAddressView(vault.address)
                            .kitTestId("s06-receive-address")

                        VStack(spacing: TreasuryStyle.gap) {
                            KitButton(
                                copied ? "Copied" : "Copy address",
                                tone: .primary,
                                wide: true,
                                glyph: copied ? .check : .copy,
                                testId: "s06-receive-copy"
                            ) {
                                UIPasteboard.general.string = vault.address
                                copied = true
                                DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) {
                                    copied = false
                                }
                            }
                            .tint(TreasuryStyle.solid)

                            ShareLink(item: vault.address) {
                                Text("Share")
                                    .monospacedDigit()
                                    .lineLimit(1)
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.large)
                            .frame(minHeight: 44)
                            .kitTestId("s06-receive-share")
                        }

                        Text("Send only Solana assets to this address.")
                            .kitText(OSType.caption)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .padding(16)
                }
            }
            .background(TreasuryStyle.paper)
            .tint(TreasuryStyle.accent)
            .navigationTitle("Receive")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close", action: onClose)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("s06-receive-sheet")
    }

    private func groupedAddressView(_ address: String) -> some View {
        let groups = AssetsLogic.addressGroups(address)
        return Text(groups.joined(separator: " "))
            .kitText(OSType.monoField, numeric: true)
            .foregroundStyle(.primary)
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityLabel(address)
            .frame(maxWidth: .infinity)
            .kitCard(padding: 12)
    }
}
