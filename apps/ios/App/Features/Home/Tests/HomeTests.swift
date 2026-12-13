import ChainCore
@testable import OpenSquadron
import SwiftUI
import XCTest

final class HomeTests: XCTestCase {
    func testHomeDescribesTheWholeWebPaymentList() throws {
        for (sample, amount) in [(WebPaymentExample.sol, "2.001000001 SOL"), (.spl, "100.000001 USDC")] {
            let proposal = try sample.proposal()
            XCTAssertNil(HomeLogic.mainAction(of: proposal))
            XCTAssertEqual(HomeLogic.title(of: proposal), "2 payments to 2 accounts")
            XCTAssertEqual(HomeLogic.amountText(of: proposal), amount)
            XCTAssertEqual(HomeLogic.kindWord(of: proposal), "Send")
        }
        let sol = try WebPaymentExample.sol.actions()
        let mixed = try WebPaymentExample.spl.proposal(sol + WebPaymentExample.spl.actions())
        XCTAssertNil(HomeLogic.amountText(of: mixed))
        XCTAssertEqual(HomeLogic.title(of: mixed), "4 payments to 4 accounts")
        let first = try XCTUnwrap(VaultPaymentSummary(sol)?.payments.first)
        let extra = try WebPaymentExample.sol.proposal(sol + [.unknown(.init(programId: first.to, accounts: [], dataHex: "01"))])
        XCTAssertEqual(HomeLogic.kindWord(of: extra), "Mixed actions")
        XCTAssertEqual(HomeLogic.title(of: extra), "2 payments and other actions")
        XCTAssertNil(HomeLogic.amountText(of: extra))
    }

    private let treasurerKey = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL"
    private let controllerKey = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf"

    func testExactMathPrecision() {
        XCTAssertEqual(ExactMath.sumRawIntegers(["12230000000", "3000000000"]), "15230000000")
        XCTAssertEqual(
            ExactMath.sumRawIntegers(["100000000000000000000000000", "25"]),
            "100000000000000000000000025"
        )
        XCTAssertEqual(ExactMath.multiply("138.20", "7"), "967.4")
        XCTAssertEqual(ExactMath.multiply("-1.5", "2.5"), "-3.75")
        XCTAssertEqual(ExactMath.divide("474.026", "138.20", places: 4, rounding: .halfEven), "3.43")
        XCTAssertEqual(ExactMath.divide("1", "3", places: 4, rounding: .towardZero), "0.3333")
        XCTAssertEqual(ExactMath.divide("1", "3", places: 4, rounding: .ceil), "0.3334")
        XCTAssertEqual(ExactMath.divide("5", "2", places: 0, rounding: .halfEven), "2")
        XCTAssertEqual(ExactMath.divide("7", "2", places: 0, rounding: .halfEven), "4")
        XCTAssertEqual(ExactMath.sharePercent(part: "967.40", of: "16587.429", places: 1), "5.8")
        XCTAssertEqual(ExactMath.baseSize("1"), "1.00")
        XCTAssertEqual(ExactMath.baseSize("0.002500"), "0.0025")
    }

    func testHomeHeroAndMetricsOnFixtures() throws {
        let projection = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())

        let allHero = HomeLogic.hero(overview: projection.overview, solPrice: projection.solPrice, vaultIndex: nil)
        XCTAssertEqual(allHero.navUsd, "16587.429")
        XCTAssertEqual(allHero.solPriceText, "SOL\(KitNumber.nbsp)$138.20")
        XCTAssertEqual(allHero.dayChange?.direction, -1)
        XCTAssertEqual(allHero.allocation.count, 2)
        XCTAssertEqual(allHero.allocation.first?.label, "USDC")

        let vault0Hero = HomeLogic.hero(overview: projection.overview, solPrice: projection.solPrice, vaultIndex: 0)
        XCTAssertEqual(vault0Hero.navUsd, "13582.45")
        XCTAssertNil(vault0Hero.dayChange)

        let metrics = HomeLogic.metrics(
            overview: projection.overview,
            snapshot: projection.overview.snapshot,
            solPrice: projection.solPrice
        )
        XCTAssertEqual(metrics.reserves.value, "$15,230.00")
        XCTAssertEqual(metrics.reserves.caption, "USDC in vaults")
        XCTAssertEqual(metrics.runway.value, "7.6\(KitNumber.nbsp)months")
        XCTAssertEqual(metrics.runway.caption, "at $2,000.00 a month")
        XCTAssertEqual(metrics.netSol.value, "3.4300\(KitNumber.nbsp)SOL")
        XCTAssertEqual(metrics.netSol.caption, "2.9% of NAV")
        XCTAssertEqual(metrics.threshold.value, "2 of 3")
        XCTAssertEqual(metrics.threshold.caption, "10\(KitNumber.nbsp)min wait after approval")

        // A missing spending projection must not point to an unavailable Risk screen.
        let noSpendOverview = SquadronOverview(
            snapshot: projection.overview.snapshot,
            balances: projection.overview.balances,
            navUsd: projection.overview.navUsd,
            liquidReservesUsd: projection.overview.liquidReservesUsd,
            monthlySpendUsd: nil,
            runwayMonths: nil,
            exposure: projection.overview.exposure,
            pendingCount: projection.overview.pendingCount,
            observedAt: projection.overview.observedAt
        )
        let noSpendMetrics = HomeLogic.metrics(
            overview: noSpendOverview,
            snapshot: projection.overview.snapshot,
            solPrice: projection.solPrice
        )
        XCTAssertEqual(noSpendMetrics.runway.value, "—")
        XCTAssertEqual(noSpendMetrics.runway.caption, "Monthly spend unavailable")
        XCTAssertFalse(noSpendMetrics.runway.isActionable)
    }

    func testHomeNeedsMemberVsWatchOnlyAndHealthStop() throws {
        let projection = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())

        // Controller has not voted on #6 or #7 -> sees both in "Needs you"
        let controllerNeeds = HomeLogic.needs(
            proposals: projection.proposals,
            health: projection.health,
            snapshot: projection.overview.snapshot,
            viewer: HomeViewer(key: controllerKey, canSign: true),
            now: projection.nowMs
        )
        XCTAssertEqual(controllerNeeds.mode, .you)
        XCTAssertGreaterThanOrEqual(controllerNeeds.strips.count, 2)
        XCTAssertEqual(controllerNeeds.strips.first?.index, "#7")
        XCTAssertEqual(controllerNeeds.strips.first?.state, .flagged)
        XCTAssertEqual(controllerNeeds.strips.first?.title, "Hand an account to another program")

        // Watch-only mode sees "Waiting for votes" and no .you strip edge
        let watchNeeds = HomeLogic.needs(
            proposals: projection.proposals,
            health: projection.health,
            snapshot: projection.overview.snapshot,
            viewer: HomeViewer(key: nil, canSign: false),
            now: projection.nowMs
        )
        XCTAssertEqual(watchNeeds.mode, .watch)
        XCTAssertFalse(watchNeeds.strips.contains { $0.state == .you })

        // Health stop finding always sorts first
        let dangerHealth = Finding(
            check: "H2",
            verdict: .stop,
            title: "Threshold is 1 of 3",
            code: .HEALTH,
            inputs: [:],
            sources: []
        )
        let withHealth = HomeLogic.needs(
            proposals: projection.proposals,
            health: [dangerHealth],
            snapshot: projection.overview.snapshot,
            viewer: HomeViewer(key: treasurerKey, canSign: true),
            now: projection.nowMs
        )
        XCTAssertEqual(withHealth.strips.first?.kind, "Health")
        XCTAssertEqual(withHealth.strips.first?.index, "H2")
        XCTAssertEqual(withHealth.strips.first?.state, .flagged)
        XCTAssertEqual(withHealth.strips.first?.proposeOnly, false)
    }

    func testHomeShowsCreatorCapabilitiesIndependentlyOfIdentityHints() throws {
        let projection = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())
        let proposal = try XCTUnwrap(projection.proposals.first { $0.status == .active })
        let squad = projection.overview.snapshot
        func row(for member: Member?) throws -> HomeStripModel {
            var roster = squad.members.filter { $0.key != proposal.creator }
            if let member { roster.append(member) }
            let snapshot = SquadronSnapshot(
                multisig: squad.multisig, createKey: squad.createKey, configAuthority: squad.configAuthority,
                threshold: squad.threshold, timeLockSec: squad.timeLockSec, transactionIndex: squad.transactionIndex,
                staleTransactionIndex: squad.staleTransactionIndex, rentCollector: squad.rentCollector,
                members: roster, vaults: squad.vaults, spendingLimits: squad.spendingLimits, slot: squad.slot
            )
            let needs = HomeLogic.needs(
                proposals: [proposal], health: [], snapshot: snapshot,
                viewer: HomeViewer(key: nil, canSign: false), now: projection.nowMs
            )
            return try XCTUnwrap(needs.strips.first)
        }
        let person = Member(key: proposal.creator, initiate: true, vote: false, execute: false, kind: .human)
        let voting = Member(key: proposal.creator, initiate: true, vote: true, execute: false, label: "Agent", kind: .agent)
        XCTAssertTrue(try row(for: person).proposeOnly)
        XCTAssertFalse(try row(for: voting).proposeOnly)
        XCTAssertFalse(try row(for: nil).proposeOnly)
    }

    // MARK: - S05 Simulator Snapshot Renders

    @MainActor
    func testHomeSnapshotRenders() throws {
        let projection = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())

        let memberIdentity = IdentityStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialMode: .wallet(.phantom, controllerKey)
        )
        let defaultStore = TreasuryDataStore(
            overview: projection.overview,
            proposals: projection.proposals,
            healthFindings: projection.health,
            positions: projection.positions,
            solPrice: projection.solPrice,
            isLoading: false,
            hasError: false,
            referenceNowMs: projection.nowMs,
            loadDebugBundle: false
        )

        // Full shell with all registered features (Home + Assets tabs, Squadrons header, Connect toolbar)
        let shellLayout = ShellLayout(features: ShellRegistry.features, webHost: ShellRegistry.webHost)
        try I05TestHelper.capture(ShellView(layout: shellLayout), name: "s05-shell-light", dark: false)
        try I05TestHelper.capture(ShellView(layout: shellLayout), name: "s05-shell-dark", dark: true)

        let defaultView = NavigationStack {
            HomeScreen(data: defaultStore, identity: memberIdentity)
                .navigationTitle("Operations")
                .navigationBarTitleDisplayMode(.inline)
        }
        try I05TestHelper.capture(defaultView, name: "s05-default-light", dark: false)
        try I05TestHelper.capture(defaultView, name: "s05-default-dark", dark: true)
        try I05TestHelper.capture(defaultView, name: "s05-narrow-375-light", width: 375, height: 667, dark: false)
        try I05TestHelper.capture(defaultView, name: "s05-xxxl-light", dark: false, typeSize: .xxxLarge)

        // Loading state (skeleton from real components)
        let loadingStore = TreasuryDataStore(isLoading: true, loadDebugBundle: false)
        try I05TestHelper.capture(
            NavigationStack { HomeScreen(data: loadingStore, identity: memberIdentity).navigationTitle("Operations").navigationBarTitleDisplayMode(.inline) },
            name: "s05-loading-light"
        )

        // Cached / stale reading ("Pyth 3 min old")
        let staleStore = TreasuryDataStore(
            overview: projection.overview,
            proposals: projection.proposals,
            healthFindings: projection.health,
            positions: projection.positions,
            solPrice: projection.solPrice,
            isLoading: false,
            hasError: false,
            referenceNowMs: projection.overview.observedAt + 185_000,
            loadDebugBundle: false
        )
        try I05TestHelper.capture(
            NavigationStack { HomeScreen(data: staleStore, identity: memberIdentity).navigationTitle("Operations").navigationBarTitleDisplayMode(.inline) },
            name: "s05-stale-light"
        )

        // Nothing needs you (empty)
        let emptyStore = TreasuryDataStore(
            overview: projection.overview,
            proposals: [],
            healthFindings: [],
            positions: projection.positions,
            solPrice: projection.solPrice,
            isLoading: false,
            hasError: false,
            referenceNowMs: projection.nowMs,
            loadDebugBundle: false
        )
        try I05TestHelper.capture(
            NavigationStack { HomeScreen(data: emptyStore, identity: memberIdentity).navigationTitle("Operations").navigationBarTitleDisplayMode(.inline) },
            name: "s05-empty-light"
        )

        // Watch-only mode
        let watchIdentity = IdentityStore(defaults: I05TestHelper.makeEphemeralDefaults(), initialMode: IdentityMode.none)
        try I05TestHelper.capture(
            NavigationStack { HomeScreen(data: defaultStore, identity: watchIdentity).navigationTitle("Operations").navigationBarTitleDisplayMode(.inline) },
            name: "s05-watch-light"
        )

        // Error retaining cached values
        let errorStore = TreasuryDataStore(
            overview: projection.overview,
            proposals: projection.proposals,
            healthFindings: projection.health,
            positions: projection.positions,
            solPrice: projection.solPrice,
            isLoading: false,
            hasError: true,
            referenceNowMs: projection.nowMs,
            loadDebugBundle: false
        )
        try I05TestHelper.capture(
            NavigationStack { HomeScreen(data: errorStore, identity: memberIdentity).navigationTitle("Operations").navigationBarTitleDisplayMode(.inline) },
            name: "s05-error-light"
        )

        // Long NAV ($12,480,915.27) on 375 pt narrow phone
        let longOverview = SquadronOverview(
            snapshot: projection.overview.snapshot,
            balances: projection.overview.balances,
            navUsd: Exact(rawValue: "12480915.27")!,
            dayChangeUsd: Exact(rawValue: "14820.55")!,
            dayChangePct: Exact(rawValue: "0.12")!,
            liquidReservesUsd: Exact(rawValue: "8420000")!,
            monthlySpendUsd: Exact(rawValue: "125000")!,
            runwayMonths: Exact(rawValue: "67.3")!,
            exposure: projection.overview.exposure,
            pendingCount: projection.overview.pendingCount,
            observedAt: projection.overview.observedAt
        )
        let longStore = TreasuryDataStore(
            overview: longOverview,
            proposals: projection.proposals,
            healthFindings: projection.health,
            positions: projection.positions,
            solPrice: projection.solPrice,
            isLoading: false,
            hasError: false,
            referenceNowMs: projection.nowMs,
            loadDebugBundle: false
        )
        try I05TestHelper.capture(
            NavigationStack { HomeScreen(data: longStore, identity: memberIdentity).navigationTitle("Operations").navigationBarTitleDisplayMode(.inline) },
            name: "s05-long-nav-375-light",
            width: 375,
            height: 667,
            dark: false
        )
    }
}
