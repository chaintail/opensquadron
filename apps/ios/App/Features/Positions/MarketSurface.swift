import ChainCore
import SwiftUI

struct MarketSource: Equatable, Sendable {
    let overview: SquadronOverview
    let coverage: TreasuryCoverage
    let positions: [PerpPosition]?
    let owners: [String: UInt8]
    let proposals: [ProposalView]
    let times: VenueTimes?

    @MainActor
    init?(data: TreasuryDataStore) {
        guard let overview = data.overview, data.target?.multisig == overview.snapshot.multisig.value else { return nil }
        self.overview = overview
        coverage = data.coverage
        positions = data.venueDataUnavailable ? nil : data.positions
        owners = data.positionVaults
        proposals = data.proposals
        times = data.venueTimes
    }
}

struct MarketSnapshot: Sendable {
    let source: MarketSource
    let venue: Result<VenueBook, MarketIssue>
    let risk: Result<RiskPortfolio, MarketIssue>

    static func read(_ source: MarketSource) async -> Self {
        do {
            guard source.coverage != .nativeOnly else { throw MarketIssue.server }
            guard let rows = source.positions else { throw MarketIssue.unavailable }
            let venue = try VenueBook(
                multisig: source.overview.snapshot.multisig.value, positions: rows, owners: source.owners,
                proposals: source.proposals, times: source.times
            )
            let risk: Result<RiskPortfolio, MarketIssue>
            if source.coverage == .valued {
                do { risk = .success(try RiskPortfolio(overview: source.overview, venue: venue)) }
                catch { risk = .failure(error as? MarketIssue ?? .inconsistent) }
            } else { risk = .failure(.incomplete) }
            return Self(source: source, venue: .success(venue), risk: risk)
        } catch {
            let issue = error as? MarketIssue ?? .address
            return Self(source: source, venue: .failure(issue), risk: .failure(issue))
        }
    }
}

struct MarketSurface: View {
    enum Page: String { case positions, risk }
    let page: Page
    let account: String?
    @ObservedObject var data: TreasuryDataStore
    let nav: ShellNavigator
    @State private var snapshot: MarketSnapshot?
    @State private var trip: PositionTrip?
    @State private var next: String?

    var body: some View {
        let source = MarketSource(data: data)
        TimelineView(.periodic(from: .now, by: 10)) { tick in
            let now = data.referenceNowMs ?? KitTime.unixMs(tick.date)
            List {
                if page == .positions, let target = data.target {
                    Section {
                        Button { trip = PositionTrip(target.multisig, mode: .inventory) } label: {
                            Label("Check positions by vault", systemImage: "building.columns")
                                .frame(minHeight: TreasuryStyle.target)
                        }
                        .kitTestId("position-inventory")
                        Button { trip = PositionTrip(target.multisig, mode: .hedge) } label: {
                            Label("Plan a SOL hedge", systemImage: "arrow.down.right.and.arrow.up.left")
                                .frame(minHeight: TreasuryStyle.target)
                        }
                        .kitTestId("position-hedge")
                    } header: {
                        Text("Jupiter · Direct on-chain checks")
                    } footer: {
                        Text("Review a full close or estimate a new SOL short against USDC. Only a proposing member can send a proposal.")
                    }
                }
                if data.hasError {
                    TreasuryReadIssue(data: data, screen: page.rawValue, open: { nav.open($0) })
                }
                if data.isLoading {
                    ProgressView("Refreshing treasury…")
                }
                if let snapshot, snapshot.source == source {
                    switch snapshot.venue {
                    case .failure(let issue): problem(issue)
                    case .success(let venue):
                        MarketReadHeader(
                            venue: venue, now: now, stale: data.hasError,
                            host: data.target.flatMap { URL(string: $0.server)?.host }
                        )
                        if page == .positions {
                            PositionsList(
                                venue: venue, multisig: snapshot.source.overview.snapshot.multisig.value,
                                account: account, now: now, nav: nav, open: { trip = $0 }
                            )
                        } else {
                            switch snapshot.risk {
                            case .success(let risk): RiskList(portfolio: risk, venue: venue, now: now, nav: nav)
                            case .failure(let issue): problem(issue)
                            }
                        }
                    }
                } else if !data.hasError && !data.isLoading {
                    ProgressView("Reviewing holdings…")
                }
            }
            .treasuryList()
            .refreshable { await data.refresh(multisig: nil) }
        }
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $trip, onDismiss: {
            if let next {
                self.next = nil
                nav.open(next)
            }
        }) { item in
            let slots = (data.overview?.snapshot.vaults ?? []).compactMap { UInt8(exactly: $0.index) }
            JupiterPlanner(trip: item, vaults: slots) { route in
                guard item.multisig == data.target?.multisig else { return }
                next = route
                trip = nil
            }
        }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    Task { await data.refresh(multisig: nil) }
                } label: {
                    Image(systemName: "arrow.clockwise").frame(minWidth: 44, minHeight: 44)
                }
                .disabled(data.isLoading)
                .accessibilityLabel("Refresh \(page.rawValue)")
                .kitTestId("\(page.rawValue)-refresh")
            }
        }
        .task(id: source) {
            guard let source else { snapshot = nil; return }
            let next = await MarketSnapshot.read(source)
            if !Task.isCancelled { snapshot = next }
        }
    }

    private func problem(_ issue: MarketIssue) -> some View {
        Section {
            Label(issue.localizedDescription, systemImage: "exclamationmark.triangle")
                .fixedSize(horizontal: false, vertical: true)
            if issue != .server {
                Button("Try again") { Task { await data.refresh(multisig: nil) } }
                    .frame(minHeight: TreasuryStyle.target).disabled(data.isLoading)
            }
            if page == .risk && (issue == .incomplete || issue == .prices || issue == .fees) {
                Button("Review positions") { nav.open("positions") }.frame(minHeight: TreasuryStyle.target)
            }
            if page == .positions, let address = data.target?.multisig, let url = PositionTrip.website(address) {
                Link("Review other venues on the web", destination: url)
                    .frame(minHeight: TreasuryStyle.target)
            }
            Button("Valuation settings") { nav.open("settings") }.frame(minHeight: TreasuryStyle.target)
            Button("Open vault assets") { nav.open("assets") }.frame(minHeight: TreasuryStyle.target)
        }
        .kitTestId("\(page.rawValue)-unavailable")
    }
}

private struct MarketReadHeader: View {
    let venue: VenueBook
    let now: Int64
    let stale: Bool
    let host: String?

    private var status: MarketClock.State {
        stale ? .old : MarketClock.venue(venue.times, empty: venue.held.isEmpty, now: now)
    }

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Text("Jupiter Perps").font(.headline).accessibilityAddTraits(.isHeader)
                switch status {
                case .old:
                    Label("Older snapshot. Refresh before acting.", systemImage: "clock.badge.exclamationmark")
                        .font(.subheadline.bold()).kitTestId("venue-old")
                case .unknown:
                    Label(venue.held.isEmpty ? "Read time unavailable." : "Price freshness unverified.",
                          systemImage: "questionmark.circle")
                        .font(.subheadline.bold()).kitTestId("venue-unknown")
                case .recent:
                    Label("Recent server read", systemImage: "clock").font(.subheadline)
                }
                if let times = venue.times {
                    Text(times.readAt.map { "Read \(KitTime.age(ms: now - $0)) ago" }
                         ?? "Received on device \(KitTime.age(ms: now - times.receivedAt)) ago")
                    if !venue.held.isEmpty {
                        Text(times.markAt.map { "Oldest mark \(KitTime.age(ms: now - $0)) ago" }
                             ?? "The server did not include an oracle timestamp.")
                    }
                }
                if let host { Text(host).font(.caption.monospaced()).textSelection(.enabled) }
            }
            .font(.footnote).foregroundStyle(TreasuryStyle.muted)
            .fixedSize(horizontal: false, vertical: true)
        } footer: {
            Text("SOL, BTC and ETH in the server’s configured vaults. Other venues and unlisted vaults are outside this read.")
        }
    }
}

enum MarketText {
    static func usd(_ value: String?, signed: Bool = false) -> String {
        guard let value else { return "Unavailable" }
        if ExactMath.compare(value, "0") != 0, ExactMath.compare(ExactMath.abs(value), "0.01") < 0 {
            return (value.hasPrefix("-") ? "−" : signed ? "+" : "") + "under $0.01"
        }
        return (try? KitNumber.usd(value, .halfEven, sign: signed ? .always : .negative)) ?? "Unavailable"
    }

    static func percent(_ value: String?, signed: Bool = false) -> String {
        guard let value else { return "Unavailable" }
        return (try? KitNumber.percent(value, places: 1, .halfEven, sign: signed ? .always : .negative)) ?? "Unavailable"
    }

    static func leverage(_ value: String?) -> String {
        guard let value else { return "Unavailable" }
        return (try? KitNumber.leverage(value, .halfEven)) ?? "Unavailable"
    }
}

struct MarketMetric: View {
    let label: String
    let value: String

    init(_ label: String, _ value: String) {
        self.label = label
        self.value = value
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: TreasuryStyle.inset) {
                Text(label).fixedSize().foregroundStyle(TreasuryStyle.muted)
                Spacer()
                Text(value).fixedSize().fontWeight(.semibold).monospacedDigit()
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(label).foregroundStyle(TreasuryStyle.muted)
                Text(value).fontWeight(.semibold).monospacedDigit().fixedSize(horizontal: false, vertical: true)
            }
        }
        .font(.subheadline)
        .frame(maxWidth: .infinity, minHeight: 30, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}
