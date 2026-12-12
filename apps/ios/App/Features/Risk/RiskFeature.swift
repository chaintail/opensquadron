import ChainCore
import SwiftUI

struct RiskFeature: Feature {
    var route: String { "risk" }
    var title: String { "Risk" }
    var placement: Placement { .pushed }
    var screenId: String { "risk" }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        TreasurySurface(nav: nav) { data in
            MarketSurface(page: .risk, account: nil, data: data, nav: nav)
        }
    }
}

struct RiskList: View {
    let portfolio: RiskPortfolio
    let venue: VenueBook
    let now: Int64
    let nav: ShellNavigator

    var body: some View {
        Section {
            switch portfolio.state(now: now) {
            case .old: Label("Older prices. These are historical estimates.", systemImage: "clock")
            case .unknown: Label("Some price times are missing or invalid.", systemImage: "questionmark.circle")
            case .recent: EmptyView()
            }
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Text("Estimated net asset value").font(.subheadline)
                Text(MarketText.usd(portfolio.nav))
                    .font(.title.bold().monospacedDigit())
                    .fixedSize(horizontal: false, vertical: true)
                    .kitTestId("risk-nav")
            }
            .accessibilityElement(children: .combine)
            MarketMetric("Vault holdings", MarketText.usd(portfolio.vaults))
            MarketMetric("Net venue equity", MarketText.usd(portfolio.heldAtVenue))
            MarketMetric("Gross leverage", MarketText.leverage(portfolio.leverage))
            MarketMetric("Margin use", MarketText.percent(portfolio.margin))
            if portfolio.differsFromOverview {
                Label("The separate holdings and position reads differ from the overview. Refresh to compare.",
                      systemImage: "arrow.triangle.2.circlepath").font(.subheadline)
            }
            if portfolio.leverage == nil {
                Text("Ratios and price scenarios need positive net assets.").font(.subheadline)
            }
        } footer: {
            Text("Vault prices and Jupiter positions were read separately. Margin use is collateral divided by net assets. Leverage uses gross exposure.")
        }
        RunwaySection(portfolio: portfolio)
        exposure
        if !portfolio.stress.isEmpty { scenarios }
        if !portfolio.spot.isEmpty { prices }
        Section {
            Button { nav.open("positions") } label: {
                Label("Review positions", systemImage: "chart.line.uptrend.xyaxis")
                    .frame(minHeight: TreasuryStyle.target)
            }
            Button("Open vault assets") { nav.open("assets") }.frame(minHeight: TreasuryStyle.target)
        }
    }

    private var exposure: some View {
        Section {
            if portfolio.legs.isEmpty {
                Text("No exposure yet").font(.headline)
                Text("Assets and filled positions appear here when the covered vaults hold them.")
                    .foregroundStyle(TreasuryStyle.muted)
            }
            ForEach(portfolio.legs) { leg in
                DisclosureGroup {
                    MarketMetric("Spot", MarketText.usd(leg.spot))
                    MarketMetric("Perpetuals", MarketText.usd(leg.perp, signed: true))
                    MarketMetric("Gross", MarketText.usd(leg.gross))
                    MarketMetric("Signed NAV share", MarketText.percent(leg.share, signed: true))
                    ForEach(venue.held.filter { $0.row.symbol == leg.id }) { position in
                        Button {
                            nav.open(PositionsFeature(), ["account": position.id])
                        } label: {
                            Text("Vault \(position.vault) · \(position.row.symbol) \(position.row.side.rawValue) · \(position.collateral)")
                                .frame(minHeight: TreasuryStyle.target)
                        }
                    }
                } label: {
                    VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                        Text(leg.id).font(.headline).foregroundStyle(.primary)
                            .fixedSize(horizontal: false, vertical: true)
                        MarketMetric("Net", MarketText.usd(leg.net, signed: true))
                        MarketMetric("Concentration", MarketText.percent(leg.concentration))
                        if let value = leg.concentration {
                            GeometryReader { proxy in
                                let share = KitNumber.drawingFraction(value, of: "100")
                                ZStack(alignment: .leading) {
                                    Capsule().fill(TreasuryStyle.wash)
                                    Capsule().fill(TreasuryStyle.accent)
                                        .frame(width: proxy.size.width * min(1, max(0, share)))
                                }
                            }
                            .frame(height: 7).accessibilityHidden(true)
                        }
                        if leg.concentrated {
                            Label("Over 50% of net assets", systemImage: "exclamationmark.triangle")
                                .font(.footnote.weight(.semibold))
                        }
                    }
                    .padding(.vertical, TreasuryStyle.gap)
                }
            }
        } header: {
            Text("Exposure and concentration")
        } footer: {
            Text("Short positions reduce net exposure. Gross exposure adds both sides. Concentration uses absolute net exposure and can exceed 100%.")
        }
    }

    private var scenarios: some View {
        Section {
            ForEach(portfolio.stress) { row in
                VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                    Text(row.id == "-20" ? "Market down 20%" : "Market up 20%")
                        .font(.headline).accessibilityAddTraits(.isHeader)
                    MarketMetric("Estimated change", MarketText.usd(row.change, signed: true))
                    MarketMetric("Change in NAV", MarketText.percent(row.percent, signed: true))
                    MarketMetric("Net assets after move", MarketText.usd(row.total))
                }
            }
        } header: {
            Text("Price scenarios")
        } footer: {
            Text("These estimates move exposed assets together while holding USDC and USDT flat. They exclude liquidations, future fees and slippage.")
        }
    }

    private var prices: some View {
        Section {
            ForEach(portfolio.spot) { reading in
                let balance = reading.balance
                let price = reading.price
                DisclosureGroup {
                    MarketMetric("Vault amount", reading.amount)
                    MarketMetric("Unit price", "$" + price.value.value)
                    MarketMetric("Source", price.source.rawValue)
                    MarketMetric("Observed", KitTime.age(ms: now - price.observedAt) + " ago")
                    if let source = price.sourceAt, source > 0, source <= now + 5_000 {
                        MarketMetric("Source age", KitTime.age(ms: now - source))
                    } else {
                        MarketMetric("Source age", "Unavailable")
                    }
                    ReviewKey("Asset", balance.asset.mint.value)
                    if SwapAsset.allCases.contains(where: { $0.mint == balance.asset.mint.value }) {
                        Button("Open swap for this asset") {
                            nav.open(SwapFeature(), ["vault": String(balance.vaultIndex), "mint": balance.asset.mint.value])
                        }
                        .frame(minHeight: TreasuryStyle.target)
                    }
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("\(reading.asset) · Vault \(balance.vaultIndex)").font(.headline)
                            .fixedSize(horizontal: false, vertical: true)
                        Text(MarketText.usd(reading.value)).monospacedDigit()
                        switch reading.state(now: now) {
                        case .recent: Text("Recent price").font(.footnote)
                        case .old: Label("Older price", systemImage: "clock").font(.footnote)
                        case .unknown: Label("Source time unverified", systemImage: "questionmark.circle").font(.footnote)
                        }
                    }
                    .foregroundStyle(.primary)
                }
            }
        } header: {
            Text("Vault prices")
        } footer: {
            Text("Overview read \(KitTime.age(ms: now - portfolio.observedAt)) ago. Values use raw balances and the displayed unit price.")
        }
    }
}

private struct RunwaySection: View {
    let portfolio: RiskPortfolio
    @State private var monthly = ""
    @FocusState private var editing: Bool
    @Environment(\.locale) private var locale
    private var spend: String? { RiskPortfolio.monthlySpend(monthly, separator: locale.decimalSeparator ?? ".") }

    var body: some View {
        Section {
            MarketMetric("Liquid reserves", MarketText.usd(portfolio.reserves))
            TextField("Monthly spend in USD", text: $monthly).keyboardType(.decimalPad)
                .focused($editing).monospacedDigit()
                .frame(minHeight: TreasuryStyle.target)
                .accessibilityLabel("Monthly spend in US dollars")
                .kitTestId("risk-spend")
            if let runway = portfolio.runway(spend) {
                MarketMetric("Estimated runway", "\(runway) months")
            } else if monthly.isEmpty {
                Text("Enter a monthly spend to estimate runway.").font(.subheadline)
            } else if spend == "0" {
                Text("Zero monthly spend has no finite runway.").font(.subheadline)
            } else {
                Text("Use a positive amount with up to two decimal places.").font(.subheadline)
            }
        } header: { Text("Reserve runway") }
        footer: {
            Text("Only USDC in the covered vaults counts as a liquid reserve. Runway rounds down. Your input stays on this screen.")
        }
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { editing = false }
            }
        }
    }
}
