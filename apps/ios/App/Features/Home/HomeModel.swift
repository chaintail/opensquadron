import ChainCore
import Foundation
import SwiftUI

/// Who is viewing Home (S05): a connected signer or watch-only.
public struct HomeViewer: Equatable, Sendable {
    public let key: String?
    public let canSign: Bool

    public init(key: String?, canSign: Bool) {
        self.key = key
        self.canSign = canSign
    }
}

public struct HomeDayChange: Equatable, Sendable {
    public let direction: Int
    public let percentText: String
    public let usdText: String
}

public struct HomeHeroModel: Sendable {
    public let navUsd: String
    public let dayChange: HomeDayChange?
    public let solPriceText: String?
    public let priceReading: ReadingExact?
    public let allocation: [KitShare]
    public let allocationLabel: String
}

public struct HomeMetric: Equatable, Sendable {
    public let value: String
    public let exact: String?
    public let caption: String
    public let isActionable: Bool
}

public struct HomeMetricsModel: Equatable, Sendable {
    public let reserves: HomeMetric
    public let runway: HomeMetric
    public let netSol: HomeMetric
    public let threshold: HomeMetric
}

public enum HomeStripEnd: Equatable, Sendable {
    case formation(FormationInput)
    case countdown(executableAt: Int64)
}

public struct HomeStripModel: Identifiable, Equatable, Sendable {
    public let id: String
    public let state: StripState
    public let index: String
    public let kind: String
    public let vault: String?
    public let proposeOnly: Bool
    public let age: String?
    public let title: String
    public let amount: String?
    public let checks: [StripCheck]
    public let end: HomeStripEnd?
    public let route: String
    public let testId: String
}

public enum HomeNeedsMode: Equatable, Sendable {
    case you
    case watch
}

public struct HomeNeedsModel: Equatable, Sendable {
    public let mode: HomeNeedsMode
    public let strips: [HomeStripModel]
    public let proposalCount: Int
}

public struct HomeVaultRow: Identifiable, Equatable, Sendable {
    public let index: Int64
    public let label: String
    public let name: String?
    public let valueUsd: String?

    public var id: Int64 { index }
}

/// Pure projection logic for S05 Home, mirroring `apps/web/src/features/overview/model.ts`.
public enum HomeLogic {
    public static let round: KitRounding = .halfEven
    public static let maxPhoneStrips = 3

    private static let helperKinds: Set<String> = [
        "compute.budget", "memo", "token.account.create", "account.create",
    ]

    public static func freshMs(for source: Source) -> Int64 {
        AssetsLogic.freshMs(for: source)
    }

    public static func symbol(of asset: AssetRef) -> String {
        asset.symbol ?? KitTime.shortKey(asset.mint.value)
    }

    public static func holdings(in balances: [ValuedBalance], vaultIndex: Int64?) -> [ValuedBalance] {
        guard let vaultIndex else { return balances }
        return balances.filter { $0.vaultIndex == vaultIndex }
    }

    public static func allocation(for balances: [ValuedBalance]) -> [KitShare] {
        var byAsset: [String: (symbol: String, values: [String])] = [:]
        for balance in balances {
            guard let usd = balance.valueUsd?.value else { continue }
            let key = balance.asset.mint.value
            var entry = byAsset[key] ?? (symbol(of: balance.asset), [])
            entry.values.append(usd)
            byAsset[key] = entry
        }
        var rows: [(key: String, symbol: String, usd: String)] = byAsset.map { key, entry in
            (key, entry.symbol, ExactMath.sum(entry.values))
        }
        rows.sort { lhs, rhs in
            let cmp = ExactMath.compare(rhs.usd, lhs.usd)
            return cmp != 0 ? cmp < 0 : lhs.symbol < rhs.symbol
        }
        let total = ExactMath.sum(rows.map(\.usd))
        let patterns = KitPattern.allCases
        return rows.enumerated().map { idx, row in
            let shareValue = ExactMath.sharePercent(part: row.usd, of: total, places: 1, rounding: round)
            let shareText = (try? KitNumber.percent(shareValue, places: 1, round)) ?? "0.0%"
            return KitShare(
                id: row.key,
                label: row.symbol,
                value: row.usd,
                share: shareText,
                pattern: patterns[idx % patterns.count]
            )
        }
    }

    public static func hero(
        overview: SquadronOverview,
        solPrice: ReadingExact?,
        vaultIndex: Int64?
    ) -> HomeHeroModel {
        let held = holdings(in: overview.balances, vaultIndex: vaultIndex)
        let navUsd = vaultIndex == nil
            ? overview.navUsd.value
            : ExactMath.sum(held.compactMap { $0.valueUsd?.value })

        let dayChange: HomeDayChange?
        if vaultIndex == nil,
           let changeUsd = overview.dayChangeUsd?.value,
           let changePct = overview.dayChangePct?.value,
           let pctText = try? KitNumber.percent(changePct, places: 2, round, sign: .always),
           let usdFormatted = try? KitNumber.usd(changeUsd, round, sign: .always) {
            dayChange = HomeDayChange(
                direction: ExactMath.compare(changeUsd, "0"),
                percentText: pctText,
                usdText: "\(usdFormatted) today"
            )
        } else {
            dayChange = nil
        }

        let solPriceText: String?
        if let solPrice, let formatted = try? KitNumber.usd(solPrice.value.value, round) {
            solPriceText = "SOL\(KitNumber.nbsp)\(formatted)"
        } else {
            solPriceText = nil
        }

        let alloc = allocation(for: held)
        let allocLabel = "Allocation: " + alloc.map { "\($0.label) \($0.share ?? "")" }.joined(separator: ", ")

        return HomeHeroModel(
            navUsd: navUsd,
            dayChange: dayChange,
            solPriceText: solPriceText,
            priceReading: solPrice,
            allocation: alloc,
            allocationLabel: allocLabel
        )
    }

    public static func reserveAssets(balances: [ValuedBalance], reservesUsd: String) -> [String] {
        var bySymbol: [String: [String]] = [:]
        for b in balances where b.holder.value == "vault" {
            guard let usd = b.valueUsd?.value else { continue }
            let sym = symbol(of: b.asset)
            bySymbol[sym, default: []].append(usd)
        }
        var assets: [(symbol: String, value: String)] = bySymbol.map { ($0.key, ExactMath.sum($0.value)) }
        assets.sort { lhs, rhs in
            let cmp = ExactMath.compare(rhs.value, lhs.value)
            return cmp != 0 ? cmp < 0 : lhs.symbol < rhs.symbol
        }
        let n = min(assets.count, 8)
        var best: [String]?
        if n > 0 {
            for mask in 1..<(1 << n) {
                var picked: [(symbol: String, value: String)] = []
                for i in 0..<n where (mask & (1 << i)) != 0 {
                    picked.append(assets[i])
                }
                if ExactMath.compare(ExactMath.sum(picked.map(\.value)), reservesUsd) == 0 {
                    if best == nil || picked.count < (best?.count ?? Int.max) {
                        best = picked.map(\.symbol)
                    }
                }
            }
        }
        return best ?? assets.map(\.symbol)
    }

    public static func metrics(
        overview: SquadronOverview,
        snapshot: SquadronSnapshot,
        solPrice: ReadingExact?
    ) -> HomeMetricsModel {
        let reservesAssets = reserveAssets(balances: overview.balances, reservesUsd: overview.liquidReservesUsd.value)
        let reservesCaption: String
        if reservesAssets.isEmpty {
            reservesCaption = "In vaults"
        } else if reservesAssets.count == 1 {
            reservesCaption = "\(reservesAssets[0]) in vaults"
        } else {
            let head = reservesAssets.dropLast().joined(separator: ", ")
            reservesCaption = "\(head) and \(reservesAssets.last ?? "") in vaults"
        }
        let reserves = HomeMetric(
            value: (try? KitNumber.usd(overview.liquidReservesUsd.value, round)) ?? "$0.00",
            exact: overview.liquidReservesUsd.value,
            caption: reservesCaption,
            isActionable: false
        )

        let runway: HomeMetric
        if let months = overview.runwayMonths?.value,
           let spend = overview.monthlySpendUsd?.value,
           let monthParts = try? KitNumber.decimalParts(months, places: 1, rounding: .floor),
           let spendUsd = try? KitNumber.usd(spend, round) {
            let sign = (monthParts.negative && !monthParts.zero) ? KitNumber.minus : ""
            runway = HomeMetric(
                value: "\(sign)\(monthParts.whole).\(monthParts.fraction)\(KitNumber.nbsp)months",
                exact: months,
                caption: "at \(spendUsd) a month",
                isActionable: false
            )
        } else {
            runway = HomeMetric(
                value: "—",
                exact: nil,
                caption: "Monthly spend unavailable",
                isActionable: false
            )
        }

        let solExposure = overview.exposure.first(where: { $0.asset == "SOL" })
        let netUsd = solExposure?.netUsd.value ?? "0"
        let shareValue = solExposure?.navSharePct.value ?? "0"
        let sharePlaces = ExactMath.compare(ExactMath.abs(shareValue), "10") < 0 ? 1 : 0
        let netSolValue: String
        if let solPrice, ExactMath.compare(solPrice.value.value, "0") > 0 {
            let solQty = ExactMath.divide(netUsd, solPrice.value.value, places: 4, rounding: round)
            netSolValue = (try? KitNumber.tokenAmount(solQty, symbol: "SOL", decimals: 9, round)) ?? "0.0000\(KitNumber.nbsp)SOL"
        } else {
            netSolValue = (try? KitNumber.usd(netUsd, round)) ?? "$0.00"
        }
        let sharePct = (try? KitNumber.percent(shareValue, places: sharePlaces, round)) ?? "0%"
        let netSol = HomeMetric(
            value: netSolValue,
            exact: netUsd,
            caption: "\(sharePct) of NAV",
            isActionable: false
        )

        let voters = snapshot.members.filter(\.vote).count
        let thresholdCaption = snapshot.timeLockSec > 0
            ? "\(KitTime.age(ms: snapshot.timeLockSec * 1000)) wait after approval"
            : "\(voters) signers"
        let threshold = HomeMetric(
            value: "\(snapshot.threshold) of \(voters)",
            exact: nil,
            caption: thresholdCaption,
            isActionable: false
        )

        return HomeMetricsModel(reserves: reserves, runway: runway, netSol: netSol, threshold: threshold)
    }

    public static func vaultRows(overview: SquadronOverview) -> [HomeVaultRow] {
        overview.snapshot.vaults.sorted { $0.index < $1.index }.map { vault in
            let held = holdings(in: overview.balances, vaultIndex: vault.index)
            let complete = held.allSatisfy { $0.valueUsd != nil || $0.amount.value == "0" }
            let total = complete ? ExactMath.sum(held.compactMap { $0.valueUsd?.value }) : nil
            return HomeVaultRow(
                index: vault.index,
                label: "Vault\(KitNumber.nbsp)\(vault.index)",
                name: vault.name,
                valueUsd: total
            )
        }
    }

    public static func mainAction(of proposal: ProposalView) -> DecodedAction? {
        guard VaultPaymentSummary(proposal.actions)?.grouped != true else { return nil }
        return proposal.actions.first(where: { !helperKinds.contains($0.kind) })
            ?? proposal.actions.first(where: { $0.kind != "compute.budget" })
            ?? proposal.actions.first
    }

    public static func kindWord(of proposal: ProposalView) -> String {
        if proposal.kind == .config { return "Settings change" }
        if let payments = VaultPaymentSummary(proposal.actions), payments.grouped {
            return payments.hasOtherActions ? "Mixed actions" : "Send"
        }
        guard let action = mainAction(of: proposal) else { return "Unknown" }
        switch action {
        case .transfer: return "Send"
        case .swap: return "Swap"
        case .perpOpen, .perpCollateral, .perpAccount: return "Hedge"
        case .perpClose: return "Close"
        case .config: return "Settings change"
        default: return "Unknown"
        }
    }

    public static func amountText(of proposal: ProposalView) -> String? {
        if let payments = VaultPaymentSummary(proposal.actions), payments.grouped { return payments.total }
        guard let action = mainAction(of: proposal) else { return nil }
        switch action {
        case .transfer(let p):
            return VaultPaymentSummary.amount(p)
        case .swap(let p):
            return try? KitNumber.tokenAmount(p.sellAmount.value, symbol: symbol(of: p.sell), decimals: Int(p.sell.decimals), round)
        case .perpCollateral(let p):
            return try? KitNumber.tokenAmount(p.amount.value, symbol: symbol(of: p.asset), decimals: Int(p.asset.decimals), round)
        case .perpOpen(let p):
            let base = p.market.split(separator: "-").first.map(String.init) ?? p.market
            if let baseSize = p.sizeBase?.value {
                return "\(ExactMath.baseSize(baseSize, rounding: round))\(KitNumber.nbsp)\(base)"
            }
            if let usd = p.sizeUsd?.value { return try? KitNumber.usd(usd, round) }
            return nil
        case .perpClose(let p):
            let base = p.market.split(separator: "-").first.map(String.init) ?? p.market
            if let baseSize = p.sizeBase?.value {
                return "\(ExactMath.baseSize(baseSize, rounding: round))\(KitNumber.nbsp)\(base)"
            }
            if let usd = p.sizeUsd?.value { return try? KitNumber.usd(usd, round) }
            return nil
        default:
            return nil
        }
    }

    public static func title(of proposal: ProposalView, renderer: WordingRenderer = WordingRenderer()) -> String {
        if VaultPaymentSummary(proposal.actions) != nil { return ProposalModel.title(proposal) }
        guard let action = mainAction(of: proposal),
              let rendered = try? renderer.describe(action)
        else {
            return "Proposal \(proposal.index.value)"
        }
        return rendered.title
    }

    public static func checks(of proposal: ProposalView) -> [StripCheck] {
        var out: [StripCheck] = []
        let action = mainAction(of: proposal)
        let isKeeper: Bool
        switch action {
        case .perpOpen(let p): isKeeper = p.settle == .keeper
        case .perpClose(let p): isKeeper = p.settle == .keeper
        default: isKeeper = false
        }

        if proposal.simulation?.verdict == .confirmed {
            if isKeeper {
                out.append(StripCheck("Request simulated", tone: .pass))
                out.append(StripCheck("Fill by keeper", tone: .none))
            } else {
                out.append(StripCheck("Simulated as vault", tone: .pass))
            }
        } else if proposal.simulation?.verdict == .contradicted {
            out.append(StripCheck("Contradicted", tone: .stop))
        } else {
            out.append(StripCheck("Not simulated", tone: .review))
        }

        for flag in proposal.flags {
            if flag.code == .UNKNOWN_PROGRAM {
                out.append(StripCheck("Unknown program", tone: .stop))
            } else if flag.code == .NEW_RECIPIENT {
                out.append(StripCheck("New recipient", tone: .review))
            }
        }
        if proposal.stale {
            out.append(StripCheck("Stale", tone: .none))
        }
        return Array(out.prefix(3))
    }

    public static func needs(
        proposals: [ProposalView],
        health: [Finding],
        snapshot: SquadronSnapshot,
        viewer: HomeViewer,
        now: Int64,
        renderer: WordingRenderer = WordingRenderer()
    ) -> HomeNeedsModel {
        let member: Member?
        if viewer.canSign, let key = viewer.key {
            member = snapshot.members.first { $0.key.value == key && ($0.vote || $0.execute) }
        } else {
            member = nil
        }

        let open = proposals
            .filter { $0.status == .active || $0.status == .approved }
            .sorted { (UInt64($0.index.value) ?? 0) > (UInt64($1.index.value) ?? 0) }

        if member == nil || viewer.key == nil {
            let strips = open.map { proposal -> HomeStripModel in
                let flagged = isFlagged(proposal)
                let state: StripState = flagged
                    ? .flagged
                    : (proposal.status == .approved && (proposal.executableAt ?? now) <= now ? .ready : .waiting)
                return proposalStrip(proposal, snapshot: snapshot, now: now, state: state, yourTurn: false, renderer: renderer)
            }
            return HomeNeedsModel(mode: .watch, strips: strips, proposalCount: strips.count)
        }

        let viewerKey = viewer.key!
        var mine: [HomeStripModel] = []
        for proposal in open where !proposal.stale {
            let voted = proposal.approved.contains { $0.value == viewerKey }
                || proposal.rejected.contains { $0.value == viewerKey }
            if proposal.status == .active, member?.vote == true, !voted {
                let state: StripState = isFlagged(proposal) ? .flagged : .you
                mine.append(proposalStrip(proposal, snapshot: snapshot, now: now, state: state, yourTurn: true, renderer: renderer))
            } else if proposal.status == .approved, member?.execute == true, (proposal.executableAt ?? now) <= now {
                mine.append(proposalStrip(proposal, snapshot: snapshot, now: now, state: .ready, yourTurn: false, renderer: renderer))
            }
        }

        let healthStrips = health
            .filter { $0.code == .HEALTH && $0.verdict == .stop }
            .map { finding in
                HomeStripModel(
                    id: "h\(finding.check)",
                    state: .flagged,
                    index: finding.check,
                    kind: "Health",
                    vault: nil,
                    proposeOnly: false,
                    age: nil,
                    title: finding.title,
                    amount: nil,
                    checks: [],
                    end: nil,
                    route: "health",
                    testId: "s05-needs-row-\(finding.check)"
                )
            }

        return HomeNeedsModel(mode: .you, strips: healthStrips + mine, proposalCount: mine.count)
    }

    private static func isFlagged(_ proposal: ProposalView) -> Bool {
        proposal.flags.contains(where: { $0.severity == .danger }) || proposal.simulation?.verdict == .contradicted
    }

    private static func proposalStrip(
        _ proposal: ProposalView,
        snapshot: SquadronSnapshot,
        now: Int64,
        state: StripState,
        yourTurn: Bool,
        renderer: WordingRenderer
    ) -> HomeStripModel {
        let creator = snapshot.members.first { $0.key == proposal.creator }
        let voters = snapshot.members.filter(\.vote).count
        let end: HomeStripEnd
        if proposal.status == .approved {
            end = .countdown(executableAt: proposal.executableAt ?? now)
        } else {
            end = .formation(
                FormationInput(
                    voters: voters,
                    threshold: Int(proposal.threshold),
                    approved: proposal.approved.count,
                    rejected: proposal.rejected.count,
                    yourTurn: yourTurn
                )
            )
        }
        return HomeStripModel(
            id: "p\(proposal.index.value)",
            state: state,
            index: "#\(proposal.index.value)",
            kind: kindWord(of: proposal),
            vault: proposal.vaultIndex.map { "Vault\(KitNumber.nbsp)\($0)" },
            proposeOnly: ProposalModel.proposeOnly(creator),
            age: KitTime.age(ms: max(0, now - proposal.statusAt)),
            title: title(of: proposal, renderer: renderer),
            amount: amountText(of: proposal),
            checks: checks(of: proposal),
            end: end,
            route: "proposal/\(proposal.multisig.value)/\(proposal.index.value)",
            testId: "s05-needs-row-\(proposal.index.value)"
        )
    }
}

/// Shared reactive treasury projection store feeding S05 Home and S06 Assets.
@MainActor
public final class TreasuryDataStore: ObservableObject {
    public static let shared = TreasuryDataStore()

    @Published var openHoldings: OpenHoldings?
    @Published public var overview: SquadronOverview?
    @Published public var proposals: [ProposalView]
    @Published public var healthFindings: [Finding]
    @Published public var positions: [PerpPosition]
    @Published public var solPrice: ReadingExact?
    @Published public var isLoading: Bool
    @Published public var hasError: Bool
    @Published public var referenceNowMs: Int64?

    public init(
        overview: SquadronOverview? = nil,
        proposals: [ProposalView] = [],
        healthFindings: [Finding] = [],
        positions: [PerpPosition] = [],
        solPrice: ReadingExact? = nil,
        isLoading: Bool = false,
        hasError: Bool = false,
        referenceNowMs: Int64? = nil,
        loadDebugBundle: Bool = true
    ) {
        self.overview = overview
        self.proposals = proposals
        self.healthFindings = healthFindings
        self.positions = positions
        self.solPrice = solPrice
        self.isLoading = isLoading
        self.hasError = hasError
        self.referenceNowMs = referenceNowMs
        if overview == nil && loadDebugBundle {
            applyDebugBundleIfAvailable()
        }
    }

    public var currentNowMs: Int64 {
        referenceNowMs ?? KitTime.unixMs(Date())
    }

    @Published private(set) var target: TreasuryTarget?
    @Published private(set) var coverage: TreasuryCoverage = .valued
    @Published private(set) var mismatch = false
    @Published private(set) var venueDataUnavailable = false
    @Published private(set) var venueTimes: VenueTimes?
    @Published private(set) var positionVaults: [String: UInt8] = [:]
    private var refreshedAtMs: Int64?
    private var requestID = UUID()

    /// Hide the previous address before the next read starts, including when the last
    /// squadron is archived. A late response must never repopulate a cleared selection.
    func clear() {
        requestID = UUID()
        target = nil
        overview = nil
        proposals = []
        healthFindings = []
        positions = []
        solPrice = nil
        referenceNowMs = nil
        refreshedAtMs = nil
        venueDataUnavailable = false
        venueTimes = nil
        positionVaults = [:]
        coverage = .valued
        mismatch = false
        hasError = false
        isLoading = false
    }

    func activate(_ selection: TreasuryTarget?, settings: AppSettings) async {
        guard let selection else {
            clear()
            return
        }
        if target == selection, overview != nil, !hasError {
            if referenceNowMs != nil { return }
            if let at = refreshedAtMs, (0..<60_000).contains(currentNowMs - at) { return }
        }
        #if DEBUG
        // Preserve the bundled walkthrough only for its own exact address.
        if referenceNowMs != nil, overview?.snapshot.multisig.value == selection.multisig, target == nil {
            target = selection
            return
        }
        #endif
        await refresh(multisig: selection.multisig, settings: settings)
    }

    public func refresh(
        multisig: String?,
        settings: AppSettings? = nil,
        rpcTransport: (any RpcTransport)? = nil
    ) async {
        guard let key = multisig ?? SquadronsStore.shared.currentMultisig, !key.isEmpty else {
            clear()
            return
        }
        let active = settings ?? SettingsStore.shared.settings
        let selection = TreasuryTarget(key, settings: active)
        await load(selection) {
            try await TreasuryRead.load(multisig: key, settings: active, transport: rpcTransport)
        }
    }

    func load(_ selection: TreasuryTarget, using read: () async throws -> TreasuryRead) async {
        guard !Task.isCancelled else { return }
        if target != selection { clear() }
        target = selection
        let id = UUID()
        requestID = id
        isLoading = true
        defer {
            if requestID == id { isLoading = false }
        }
        do {
            let result = try await read()
            guard requestID == id, !Task.isCancelled else { return }
            guard result.overview.snapshot.multisig.value == selection.multisig,
                  result.proposals.allSatisfy({ $0.multisig.value == selection.multisig }) else {
                throw AccountDecodeError.identityMismatch("Unexpected squadron")
            }
            overview = result.overview
            proposals = result.proposals
            healthFindings = []
            positions = result.positions ?? []
            venueDataUnavailable = result.positions == nil
            venueTimes = result.venueTimes
            positionVaults = result.positionVaults
            solPrice = result.overview.balances.first { $0.asset.mint.value == "SOL" }?.price
            referenceNowMs = nil
            refreshedAtMs = currentNowMs
            coverage = result.coverage
            mismatch = false
            hasError = false
        } catch {
            guard requestID == id, !Task.isCancelled else { return }
            if error is VerificationMismatchError || error is AccountDecodeError || Self.failedVerification(error) {
                clear()
                target = selection
                mismatch = true
            }
            hasError = true
        }
    }

    private static func failedVerification(_ error: Error) -> Bool {
        guard let rpc = error as? RpcError else { return false }
        if case .protocolViolation = rpc { return true }
        return false
    }

    private func applyDebugBundleIfAvailable() {
        #if DEBUG
        guard let loaded = Self.buildDebugProjection() else { return }
        self.overview = loaded.overview
        self.proposals = loaded.proposals
        self.healthFindings = loaded.health
        self.positions = loaded.positions
        self.solPrice = loaded.solPrice
        self.referenceNowMs = loaded.nowMs
        self.isLoading = false
        self.hasError = false
        #endif
    }

    #if DEBUG
    nonisolated public static func buildDebugProjection() -> (
        overview: SquadronOverview,
        proposals: [ProposalView],
        health: [Finding],
        positions: [PerpPosition],
        solPrice: ReadingExact,
        nowMs: Int64
    )? {
        guard let loader = try? CoreFixtureLoader(readData: { file in
            guard let data = ShellFixtures.data("core", file) else {
                throw ContractModelError.invalidPath(file)
            }
            return data
        }),
              let set = try? loader.loadAll(),
              let vault0 = set.snapshot.vaults.first,
              let usdcMint = AssetMint(rawValue: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
              let solMint = AssetMint(rawValue: "SOL"),
              let vaultHolder = ValuedBalanceHolder(rawValue: "vault"),
              let jupiterHolder = ValuedBalanceHolder(rawValue: "jupiter"),
              let percolatorHolder = ValuedBalanceHolder(rawValue: "percolator")
        else {
            return nil
        }

        let vault1 = set.snapshot.vaults.count > 1 ? set.snapshot.vaults[1] : vault0
        let observedAt: Int64 = 1_796_385_600_000
        let nowMs: Int64 = observedAt + 4_000

        func reading(_ value: String) -> ReadingExact {
            ReadingExact(
                value: Exact(rawValue: value)!,
                source: .pyth,
                observedAt: observedAt,
                sourceAt: observedAt,
                slot: set.snapshot.slot,
                stale: false,
                endpoint: AppSettings.publicMainnetRpc
            )
        }

        let solRef = AssetRef(mint: solMint, symbol: "SOL", decimals: 9)
        let usdcRef = AssetRef(mint: usdcMint, symbol: "USDC", decimals: 6)
        let solReading = reading("138.20")
        let usdcReading = reading("1")

        let balances: [ValuedBalance] = [
            ValuedBalance(
                holder: vaultHolder, vaultIndex: vault0.index, owner: vault0.address,
                asset: solRef, amount: U64(rawValue: "7000000000")!, price: solReading, valueUsd: Exact(rawValue: "967.40")!
            ),
            ValuedBalance(
                holder: vaultHolder, vaultIndex: vault0.index, owner: vault0.address,
                asset: usdcRef, amount: U64(rawValue: "12230000000")!, price: usdcReading, valueUsd: Exact(rawValue: "12230")!
            ),
            ValuedBalance(
                holder: vaultHolder, vaultIndex: vault1.index, owner: vault1.address,
                asset: usdcRef, amount: U64(rawValue: "3000000000")!, price: usdcReading, valueUsd: Exact(rawValue: "3000")!
            ),
            ValuedBalance(
                holder: jupiterHolder, vaultIndex: vault0.index, owner: vault0.address,
                asset: usdcRef, amount: U64(rawValue: "385050000")!, price: usdcReading, valueUsd: Exact(rawValue: "385.05")!
            ),
            ValuedBalance(
                holder: percolatorHolder, vaultIndex: vault1.index, owner: vault1.address,
                asset: usdcRef, amount: U64(rawValue: "4979000")!, price: usdcReading, valueUsd: Exact(rawValue: "4.979")!
            ),
        ]

        let exposure: [ExposureLine] = [
            ExposureLine(
                asset: "SOL",
                spotUsd: Exact(rawValue: "967.40")!,
                perpUsd: Exact(rawValue: "-493.374")!,
                netUsd: Exact(rawValue: "474.026")!,
                grossUsd: Exact(rawValue: "1460.774")!,
                navSharePct: Exact(rawValue: "2.86")!
            )
        ]

        let pendingCount = Int64(set.proposals.filter { $0.status == .active || $0.status == .approved }.count)
        let overview = SquadronOverview(
            snapshot: set.snapshot,
            balances: balances,
            navUsd: Exact(rawValue: "16587.429")!,
            dayChangeUsd: Exact(rawValue: "-14.20")!,
            dayChangePct: Exact(rawValue: "-0.09")!,
            liquidReservesUsd: Exact(rawValue: "15230")!,
            monthlySpendUsd: Exact(rawValue: "2000")!,
            runwayMonths: Exact(rawValue: "7.615")!,
            exposure: exposure,
            pendingCount: pendingCount,
            observedAt: observedAt
        )

        return (
            overview: overview,
            proposals: set.proposals,
            health: set.findings.filter { $0.code == .HEALTH },
            positions: set.positions,
            solPrice: solReading,
            nowMs: nowMs
        )
    }
    #endif
}
