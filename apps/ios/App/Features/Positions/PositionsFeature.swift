import ChainCore
import SwiftUI

struct PositionsFeature: Feature {
    var route: String { "positions" }
    var title: String { "Positions" }
    var placement: Placement { .pushed }
    var screenId: String { "positions" }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        TreasurySurface(nav: nav) { data in
            MarketSurface(page: .positions, account: args.optional("account"), data: data, nav: nav)
        }
    }
}

struct PositionsList: View {
    let venue: VenueBook
    let multisig: String
    let account: String?
    let now: Int64
    let nav: ShellNavigator
    let open: (PositionTrip) -> Void

    private var ordered: [VenuePosition] {
        guard let account else { return venue.rows }
        return venue.rows.filter { $0.id == account } + venue.rows.filter { $0.id != account }
    }

    var body: some View {
        if let account, !venue.rows.contains(where: { $0.id == account }) {
            Section {
                Text("The selected position is no longer in this read.")
                Button("Review proposal history") { nav.open("activity") }.frame(minHeight: TreasuryStyle.target)
            }
        }
        if venue.rows.isEmpty {
            Section {
                Label("No Jupiter positions found", systemImage: "tray")
                    .font(.headline)
                Text("There are no open positions in the covered markets. Unfilled orders may still be pending.")
                    .foregroundStyle(TreasuryStyle.muted)
            }
            .kitTestId("positions-empty")
        } else {
            Section {
                VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                    Text("Net position equity").font(.subheadline)
                    Text(MarketText.usd(venue.equity))
                        .font(.title.bold().monospacedDigit())
                        .fixedSize(horizontal: false, vertical: true)
                        .kitTestId("positions-equity")
                }
                .accessibilityElement(children: .combine)
                MarketMetric("Gross notional", MarketText.usd(venue.gross))
                MarketMetric("Collateral", MarketText.usd(venue.collateral))
                MarketMetric("Unrealized P&L", MarketText.usd(venue.pnl, signed: true))
                MarketMetric("Accrued fees", MarketText.usd(venue.fees))
                if venue.equity == nil {
                    Text(MarketIssue.fees.localizedDescription).font(.subheadline)
                } else if venue.fees == nil {
                    Text("Using reported net equity. The server didn’t itemize all borrowing fees.").font(.subheadline)
                }
            } header: {
                Text("\(venue.held.count) open · \(venue.rows.count - venue.held.count) excluded")
            } footer: {
                Text("Equity is collateral plus unrealized profit or loss, less accrued borrowing fees. Size and estimated closing fees stay separate.")
            }
            ForEach(ordered) { position in
                PositionCard(
                    position: position, multisig: multisig, now: now, nav: nav,
                    selected: account == position.id, open: open
                )
            }
        }
        Section {
            Button { nav.open("risk") } label: {
                Label("Treasury risk", systemImage: "chart.bar").frame(minHeight: TreasuryStyle.target)
            }
            Button("View proposals") { nav.open("proposals") }.frame(minHeight: TreasuryStyle.target)
            if let url = PositionTrip.website(multisig) {
                Link("Check other venues on the web", destination: url)
                    .frame(minHeight: TreasuryStyle.target)
            }
        } footer: {
            Text("This phone checks Jupiter full closes and new SOL shorts. Phoenix and other venues require a separate review on the web.")
        }
    }
}

private struct PositionCard: View {
    let position: VenuePosition
    let multisig: String
    let now: Int64
    let nav: ShellNavigator
    let selected: Bool
    let open: (PositionTrip) -> Void
    private var row: PerpPosition { position.row }
    private var title: String { "\(row.symbol) \(row.side == .long ? "long" : "short")" }

    private var leverage: String? {
        guard let equity = position.equity, ExactMath.compare(equity, "0") > 0 else { return nil }
        return ExactMath.divide(row.notionalUsd.value, equity, places: 6, rounding: .ceil)
    }

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Label(title, systemImage: row.side == .long ? "arrow.up.right" : "arrow.down.right")
                    .font(.title3.bold()).accessibilityAddTraits(.isHeader)
                Text("Vault \(position.vault) · \(position.collateral) collateral")
                    .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
            }
            if let state = row.pending { settlement(state) }
            if position.belongsInTotals {
                MarketMetric("Notional", MarketText.usd(row.notionalUsd.value))
                MarketMetric("Net equity", MarketText.usd(position.equity))
                MarketMetric("P&L before fees", MarketText.usd(row.unrealizedPnlUsd.value, signed: true))
                MarketMetric("Mark", MarketText.usd(row.markPrice.value))
                MarketMetric("Entry", MarketText.usd(row.entryPrice.value))
                if position.equity != nil {
                    MarketMetric("Maintenance coverage", MarketText.percent(position.coverage))
                    if let warning = position.maintenanceWarning {
                        Label(warning, systemImage: "exclamationmark.triangle")
                            .font(.subheadline.weight(.semibold))
                    }
                }
                DisclosureGroup("Size, costs and liquidation") {
                    MarketMetric("Size", "\(row.sizeBase.value) \(row.symbol)")
                    MarketMetric("Collateral", MarketText.usd(row.collateralUsd.value))
                    MarketMetric("Accrued fees", MarketText.usd(row.accruedFeesUsd?.value))
                    MarketMetric("Estimated closing fee", MarketText.usd(row.closeFeeUsd?.value))
                    MarketMetric("Leverage", MarketText.leverage(leverage))
                    if let distance = position.distance {
                        MarketMetric("Est. liquidation", MarketText.usd(row.liquidationPrice.value))
                        MarketMetric("Move from mark", MarketText.percent(distance, signed: true))
                    } else {
                        Text("No positive liquidation estimate available.").font(.footnote)
                    }
                    Text("Coverage compares equity with maintenance and the estimated closing fee. 100% meets that estimate. Liquidation and final costs can change.")
                        .font(.footnote).foregroundStyle(TreasuryStyle.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } else {
                Text("Excluded from holdings and profit or loss until a fill is confirmed.")
                    .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
            }
            DisclosureGroup("Vault and position", isExpanded: $showAccount) {
                ReviewKey("Vault \(position.vault)", row.owner.value)
                ReviewKey("Position account", row.account.value)
                Link("View position on Solana Explorer", destination: ProposalModel.explorerAddressURL(row.account.value))
                    .frame(minHeight: TreasuryStyle.target)
            }
            ForEach(position.references.prefix(3)) { reference in
                Button {
                    nav.open("proposal/\(multisig)/\(reference.id)")
                } label: {
                    let action = reference.close ? "close" : "open"
                    let label = reference.executed ? "Executed" : "Review"
                    Label("\(label) \(action) proposal #\(reference.id)", systemImage: "doc.text")
                        .frame(minHeight: TreasuryStyle.target)
                }
                .accessibilityHint("View the proposal for this \(title) position.")
            }
            if let issue = position.closeIssue {
                Label(issue, systemImage: "info.circle")
                    .font(.subheadline).fixedSize(horizontal: false, vertical: true)
            } else {
                Button {
                    if let target = try? JupiterTarget(multisig: multisig, vaultIndex: position.vault, closing: row) {
                        open(PositionTrip(multisig, mode: .close(target), vault: position.vault))
                    } else {
                        open(PositionTrip(multisig, mode: .inventory, vault: position.vault))
                    }
                } label: {
                    Label("Plan full close", systemImage: "arrow.down.right.circle")
                        .frame(minHeight: TreasuryStyle.target)
                }
                .accessibilityHint("Verify \(title) in Vault \(position.vault) directly on both RPC providers.")
                .kitTestId("position-close-\(position.id)")
            }
        }
        .task(id: selected) { if selected { showAccount = true } }
        .kitTestId("position-\(row.account.value)")
    }

    @State private var showAccount = false

    @ViewBuilder
    private func settlement(_ status: Settlement) -> some View {
        switch status {
        case .filled(let value):
            if let signature = value.fillSig {
                Link("View fill", destination: SignRules.explorerTransactionURL(signature.value))
            }
        case .pending(let value):
            let operation = position.belongsInTotals ? "Close" : "Open"
            Label(value.expiresAt <= now ? "\(operation) request expired. Check settlement." :
                    "\(operation) pending · \(KitTime.age(ms: value.expiresAt - now)) left", systemImage: "clock")
                .font(.subheadline.weight(.semibold))
            Link("View request", destination: ProposalModel.explorerAddressURL(value.request.value))
        case .refundPending(let value):
            Link("Refund pending · view request", destination: ProposalModel.explorerAddressURL(value.request.value))
        case .refunded(let value):
            Text("Request refunded")
            if let signature = value.refundSig {
                Link("View refund", destination: SignRules.explorerTransactionURL(signature.value))
            }
        case .failed:
            Text("Request failed. Check the proposal before trying again.")
        }
    }
}
