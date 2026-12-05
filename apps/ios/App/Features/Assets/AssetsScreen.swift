import ChainCore
import SwiftUI
import UIKit

/// S06 Assets (read-only on iPhone): vault selector, vault holdings with source and age, venue
/// equity, and Receive sheet with QR code and 4-character grouped address. No Send button.
public struct AssetsScreen: View {
    @ObservedObject private var data: TreasuryDataStore
    @State private var selection: VaultSelection
    @State private var showingReceive = false

    public init(
        data: TreasuryDataStore = .shared,
        initialSelection: VaultSelection = .vault(0)
    ) {
        self.data = data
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

    private var isLoading: Bool {
        data.isLoading || (data.overview == nil && !data.hasError)
    }

    private var isFailed: Bool {
        !isLoading && data.hasError && data.overview == nil
    }

    private var refetchFailed: Bool {
        !isLoading && data.hasError && data.overview != nil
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

    private var receiveInitialVaultIndex: Int64 {
        switch resolvedSelection {
        case .vault(let idx): return idx
        case .all: return vaults.first?.index ?? 0
        }
    }

    public var body: some View {
        List {
            controlsSection

            if isFailed {
                errorSection
            } else if isLoading || holdings == nil {
                loadingSections
            } else if let holdings {
                if refetchFailed {
                    errorSection
                }

                if holdings.rows.isEmpty {
                    emptyVaultSection
                } else {
                    inVaultsSection(holdings)
                }

                if let venues, !venues.rows.isEmpty {
                    atVenuesSection(venues)
                }
            }
        }
        .listStyle(.insetGrouped)
        .kitImmediateTouches()
        .refreshable {
            await data.refresh(multisig: data.overview?.snapshot.multisig.value)
        }
        .kitSheet(isPresented: $showingReceive) {
            if !vaults.isEmpty {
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
        let showTopReceive = isLoading || isFailed || (holdings?.rows.isEmpty == false)
        return Section {
            VStack(spacing: 12) {
                vaultPicker
                if showTopReceive {
                    KitButton("Receive", tone: .primary, wide: true, testId: "s06-receive") {
                        showingReceive = true
                    }
                    .disabled(isLoading || vaults.isEmpty)
                }
            }
            .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
            .listRowBackground(Color.clear)
        }
    }

    private var vaultPicker: some View {
        let options: [KitSegmentOption<VaultSelection>]
        if vaults.isEmpty {
            options = [
                KitSegmentOption(.all, label: "All vaults"),
                KitSegmentOption(.vault(0), label: "Vault\(KitNumber.nbsp)0"),
            ]
        } else {
            options = [KitSegmentOption(.all, label: "All vaults")]
                + vaults.map { KitSegmentOption(.vault($0.index), label: $0.label) }
        }

        return KitSegmented(
            options,
            selection: Binding(
                get: { resolvedSelection },
                set: { selection = $0 }
            )
        )
        .disabled(isLoading || vaults.isEmpty)
        .kitTestId("s06-vault-select")
    }

    private var errorSection: some View {
        Section {
            VStack(alignment: .leading, spacing: 8) {
                Label {
                    Text("Could not read balances from either endpoint.")
                        .kitText(OSType.bodySmall)
                } icon: {
                    Image(systemName: "xmark.octagon.fill")
                        .foregroundStyle(.red)
                }
                .foregroundStyle(.primary)

                KitButton("Try again", tone: .secondary, small: true, testId: "s06-retry") {
                    Task { await data.refresh(multisig: data.overview?.snapshot.multisig.value) }
                }
            }
            .padding(.vertical, 4)
            .kitTestId("s06-error")
        }
    }

    @ViewBuilder
    private var loadingSections: some View {
        Section("In vaults") {
            ForEach(0..<3, id: \.self) { _ in
                assetRowView(Self.loadingAssetRow)
                    .kitLoading(true)
            }
        }
        .kitTestId("s06-loading")

        Section("At venues") {
            venueRowView(Self.loadingVenueRow, testId: "s06-venue-loading")
                .kitLoading(true)
        }
    }

    private var emptyVaultSection: some View {
        Section {
            VStack(spacing: 12) {
                Image(systemName: "tray")
                    .font(.title2)
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Text("This vault is empty")
                    .kitText(OSType.heading)
                    .foregroundStyle(.primary)
                Text("Receive assets with the vault address.")
                    .kitText(OSType.body)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                KitButton("Receive", tone: .primary, small: true, testId: "s06-empty-receive") {
                    showingReceive = true
                }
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
            }
            LabeledContent("Total") {
                Text(holdings.totalText)
                    .kitText(OSType.value, numeric: true)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .fixedSize()
            }
            .kitTestId("s06-in-vaults-total")
        }
        .kitTestId("s06-in-vaults")
    }

    private func assetRowView(_ row: AssetRowModel) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                assetBadge(symbol: row.symbol)
                VStack(alignment: .leading, spacing: 1) {
                    Text(row.symbol)
                        .kitText(OSType.label)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    if let name = row.name {
                        Text(name)
                            .kitText(OSType.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 8)
                Text(row.valueText)
                    .kitText(OSType.value, numeric: true)
                    .foregroundStyle(row.valueUsd == nil ? Color.secondary : Color.primary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .fixedSize(horizontal: true, vertical: false)
                    .kitTestId("s06-row-\(row.id)-value")
            }

            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(row.amountText)
                    .kitText(OSType.bodySmall, numeric: true)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                    .kitTestId("s06-row-\(row.id)-amount")
                Spacer(minLength: 8)
                Text(row.shareText)
                    .kitText(OSType.monoSmall, numeric: true)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .fixedSize()
            }

            KitFlow(spacing: 8, rowSpacing: 4) {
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
                } else {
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

    private static let loadingAssetRow = AssetRowModel(
        id: "loading",
        symbol: "USDC",
        name: "USD Coin",
        amountText: "12,230.00\(KitNumber.nbsp)USDC",
        reading: nil,
        priceText: "$1.00",
        valueUsd: "12230",
        valueText: "$12,230.00",
        liquidityAdjustedText: nil,
        share: "92.7",
        shareText: "92.7%"
    )

    private static let loadingVenueRow = VenueRowModel(
        id: "loading",
        venue: .jupiter,
        name: "Jupiter Perps",
        account: "11111111111111111111111111111111",
        equityUsd: "385.05",
        equityText: "$385.05",
        pnlUsd: "15.05",
        pnlText: "+$15.05",
        pnlSign: 1,
        isExperimental: false
    )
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
                            KitSegmented(
                                vaults.map { KitSegmentOption($0.index, label: $0.label) },
                                selection: $selectedIndex
                            )
                            .kitTestId("s06-receive-vault")
                        }

                        Text("\(vault.label) address")
                            .kitText(OSType.heading)
                            .foregroundStyle(.primary)
                            .frame(maxWidth: .infinity, alignment: .leading)

                        QRCodeCard(
                            text: vault.address,
                            label: "\(vault.label) address",
                            side: 220,
                            testId: "s06-receive-qr"
                        )

                        groupedAddressView(vault.address)
                            .kitTestId("s06-receive-address")

                        HStack(spacing: 12) {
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
            .background(Color(.systemGroupedBackground))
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
            .textSelection(.enabled)
            .frame(maxWidth: .infinity)
            .kitCard(padding: 12)
    }
}
