import ChainCore
@testable import OpenSquadron
import XCTest

extension WebPaymentExample {
    func actions() throws -> [DecodedAction] {
        try StoredMessages.decode(ByteCodec.decodeCanonicalBase64(compact), encoding: .compact).actions
    }

    func proposal(_ actions: [DecodedAction]? = nil) throws -> ProposalView {
        let loader = try CoreFixtureLoader { name in try XCTUnwrap(ShellFixtures.data("core", name)) }
        let base = try XCTUnwrap(loader.loadAll().proposals.first(where: { $0.kind == .vault }))
        return ProposalView(
            multisig: base.multisig, index: base.index, kind: .vault, status: .active, stale: false,
            statusAt: base.statusAt, threshold: base.threshold, rejectCutoff: base.rejectCutoff,
            approved: [], rejected: [], cancelled: [], creator: base.creator, vaultIndex: 1,
            actions: try actions ?? self.actions(), flags: [], read: base.read, pdas: base.pdas
        )
    }
}

final class ProposalsModelTests: XCTestCase {
    func testWebListsShowExactTotalsInInboxDetailAndReview() throws {
        for (sample, total, amounts) in [
            (WebPaymentExample.sol, "2.001000001 SOL", ["0.000000001 SOL", "2.001 SOL"]),
            (.spl, "100.000001 USDC", ["100 USDC", "0.000001 USDC"])
        ] {
            let item = try sample.proposal()
            XCTAssertEqual(ProposalModel.title(item), "2 payments to 2 accounts")
            XCTAssertEqual(ProposalModel.kindWord(item), .send)
            XCTAssertEqual(ProposalModel.stripAmount(item), total)
            XCTAssertEqual(ProposalModel.amountLine(item), total)
            let payments = try XCTUnwrap(VaultPaymentSummary(item.actions)).payments
            XCTAssertEqual(payments.map(\.to.value), sample.destinations)
            XCTAssertEqual(payments.map(VaultPaymentSummary.amount), amounts)
        }
    }

    func testMixedRepeatedAndMislabeledWebPaymentsAreNeverPresentedAsTheFirst() throws {
        let example = WebPaymentExample.sol
        let sol = try example.actions()
        let usdc = try WebPaymentExample.spl.actions()
        let one = try XCTUnwrap(VaultPaymentSummary(sol)?.payments.first)
        let repeated = try example.proposal([.transfer(one), .transfer(one)])
        XCTAssertEqual(ProposalModel.title(repeated), "2 payments to one account")
        XCTAssertEqual(ProposalModel.amountLine(repeated), "0.000000002 SOL")
        let mixed = try example.proposal(sol + usdc)
        XCTAssertEqual(ProposalModel.title(mixed), "4 payments to 4 accounts")
        XCTAssertNil(ProposalModel.stripAmount(mixed))
        XCTAssertNil(SignRules.amount(of: mixed.actions))
        let other = try example.proposal(sol + [.unknown(.init(programId: one.to, accounts: [], dataHex: "ff"))])
        XCTAssertEqual(ProposalModel.title(other), "2 payments and other actions")
        XCTAssertEqual(ProposalModel.kindWord(other), .mixed)
        XCTAssertNil(ProposalModel.amountLine(other))
        let spoof = DecodedActionTransfer(
            asset: AssetRef(mint: one.asset.mint, symbol: "USDC", decimals: 9),
            from: one.from, to: one.to, amount: one.amount
        )
        let untrusted = try example.proposal([.transfer(one), .transfer(spoof)])
        XCTAssertEqual(ProposalModel.amountLine(untrusted), "0.000000002 SOL")
        XCTAssertEqual(PaymentNotes.actionTitle(.transfer(spoof), fallback: ""), "Send 0.000000001 SOL")
        XCTAssertTrue(VaultPaymentSummary(untrusted.actions)?.notes.contains { $0.contains("name") } == true)
    }

    private let fixedNowMs: Int64 = 1_796_385_500_000

    private func loadFixtures() throws -> CoreFixtureSet {
        let loader = try CoreFixtureLoader { name in
            try XCTUnwrap(ShellFixtures.data("core", name), "Missing bundled core fixture \(name)")
        }
        return try loader.loadAll()
    }

    func testExactDecimalMathAllRoundingModes() {
        XCTAssertEqual(ExactDecimalMath.add("12.50", "0.75"), "13.25")
        XCTAssertEqual(ExactDecimalMath.subtract("71.75", "84.25"), "-12.5")
        XCTAssertEqual(ExactDecimalMath.multiply("1.25", "141.80"), "177.25")
        XCTAssertEqual(ExactDecimalMath.divide("483.70", by: "141.80", places: 4, rounding: .towardZero), "3.4111")
        XCTAssertEqual(ExactDecimalMath.divide("10", by: "3", places: 2, rounding: .towardZero), "3.33")
        XCTAssertEqual(ExactDecimalMath.divide("10", by: "3", places: 2, rounding: .awayFromZero), "3.34")
        XCTAssertEqual(ExactDecimalMath.divide("-10", by: "3", places: 2, rounding: .floor), "-3.34")
        XCTAssertEqual(ExactDecimalMath.divide("-10", by: "3", places: 2, rounding: .ceil), "-3.33")
        XCTAssertEqual(ExactDecimalMath.divide("5", by: "2", places: 0, rounding: .halfEven), "2")
        XCTAssertEqual(ExactDecimalMath.divide("7", by: "2", places: 0, rounding: .halfEven), "4")
        XCTAssertEqual(ExactDecimalMath.percentOf("11230", whole: "12230"), "91.82")
    }

    func testContractFixtureTabClassificationAndWatchOnly() throws {
        let set = try loadFixtures()
        XCTAssertEqual(set.proposals.count, 8)

        let controllerKey = set.snapshot.members[1].key.value
        let viewer = ProposalViewer(key: controllerKey, canSign: true, walletName: "Phantom")

        let needs = set.proposals.filter { ProposalModel.inTab(.needs, proposal: $0, snapshot: set.snapshot, viewer: viewer, nowMs: fixedNowMs) }
        let active = set.proposals.filter { ProposalModel.inTab(.active, proposal: $0, snapshot: set.snapshot, viewer: viewer, nowMs: fixedNowMs) }
        let history = set.proposals.filter { ProposalModel.inTab(.history, proposal: $0, snapshot: set.snapshot, viewer: viewer, nowMs: fixedNowMs) }

        XCTAssertEqual(Set(needs.map(\.index.value)), Set(["6", "7"]))
        XCTAssertEqual(Set(active.map(\.index.value)), Set(["5", "6", "7"]))
        XCTAssertEqual(Set(history.map(\.index.value)), Set(["1", "2", "3", "4"]))

        let watch = ProposalViewer(key: controllerKey, canSign: false)
        XCTAssertEqual(ProposalModel.visibleTabs(for: watch), [.active, .history])
        XCTAssertTrue(set.proposals.allSatisfy { !ProposalModel.needsYou($0, snapshot: set.snapshot, viewer: watch, nowMs: fixedNowMs) })
    }

    func testWordingAndChangeRowsUseExactDecimals() throws {
        let set = try loadFixtures()
        let p4 = try XCTUnwrap(set.proposals.first { $0.index.value == "4" })
        XCTAssertEqual(ProposalModel.title(p4), "Open a short SOL\u{2011}PERP position on Jupiter")
        XCTAssertEqual(ProposalModel.kindWord(p4), .hedge)
        XCTAssertTrue(ProposalModel.isKeeper(p4))

        let changes = ProposalModel.changeRows(p4, snapshot: set.snapshot, mark: "141.80")
        XCTAssertEqual(changes.count, 2)
        XCTAssertEqual(changes[0].change, "\(KitNumber.minus)250.00\(KitNumber.nbsp)USDC")
        XCTAssertEqual(changes[0].before, "12,480.00\(KitNumber.nbsp)USDC")
        XCTAssertEqual(changes[0].after, "12,230.00\(KitNumber.nbsp)USDC")
        XCTAssertEqual(changes[1].account, "Jupiter Perps position")

        let venue = try XCTUnwrap(ProposalModel.venueSummary(for: p4))
        XCTAssertEqual(venue.venue, .jupiter)
        XCTAssertFalse(venue.isExperimental)
        XCTAssertTrue(venue.rows.contains(where: { $0.label == "Market" && $0.value == "SOL\u{2011}PERP" }))

        // Non-perp proposals never emit a venue summary.
        let p2 = try XCTUnwrap(set.proposals.first { $0.index.value == "2" })
        XCTAssertNil(ProposalModel.venueSummary(for: p2))
    }

    func testDockStatesCoverSigningAndBlockConditions() throws {
        let set = try loadFixtures()
        let controllerKey = set.snapshot.members[1].key.value
        let viewer = ProposalViewer(key: controllerKey, canSign: true, walletName: "Phantom")

        let p5 = try XCTUnwrap(set.proposals.first { $0.index.value == "5" })
        let p6 = try XCTUnwrap(set.proposals.first { $0.index.value == "6" })
        let p7 = try XCTUnwrap(set.proposals.first { $0.index.value == "7" })

        // Clean active needing vote
        XCTAssertEqual(
            ProposalModel.dockState(p6, snapshot: set.snapshot, viewer: viewer, nowMs: fixedNowMs),
            .vote(flagged: false, approveExecute: false)
        )

        // Unknown instruction active proposal blocks approval, leaving reject available
        XCTAssertEqual(
            ProposalModel.dockState(p7, snapshot: set.snapshot, viewer: viewer, nowMs: fixedNowMs),
            .unknownBlocked(canReject: true, canCancel: false)
        )

        // Decoded danger-flagged active proposal requires acknowledgement
        let flaggedDecoded = ProposalView(
            multisig: p6.multisig, index: p6.index, kind: p6.kind, status: p6.status,
            stale: p6.stale, statusAt: p6.statusAt, executableAt: p6.executableAt,
            threshold: p6.threshold, rejectCutoff: p6.rejectCutoff,
            approved: p6.approved, rejected: p6.rejected, cancelled: p6.cancelled,
            creator: p6.creator, vaultIndex: p6.vaultIndex, memo: p6.memo,
            actions: p6.actions,
            flags: [RiskFlag(code: .AUTHORITY_CHANGE, severity: .danger, enforcement: .onChain, evidence: [:])],
            simulation: p6.simulation, executeCheck: p6.executeCheck, read: p6.read, pdas: p6.pdas,
            innerMessageB64: p6.innerMessageB64
        )
        XCTAssertEqual(
            ProposalModel.dockState(flaggedDecoded, snapshot: set.snapshot, viewer: viewer, nowMs: fixedNowMs),
            .vote(flagged: true, approveExecute: false)
        )

        // Approved with time lock active
        if case .locked(_, let canCancel) = ProposalModel.dockState(p5, snapshot: set.snapshot, viewer: viewer, nowMs: fixedNowMs) {
            XCTAssertTrue(canCancel)
        } else {
            XCTFail("Expected locked dock for proposal #5 before executableAt")
        }

        // Endpoint mismatch overrides everything on open proposals
        let mismatchRead = VerifiedRead(accounts: p6.read.accounts, endpoints: p6.read.endpoints, match: false)
        let mismatched = ProposalView(
            multisig: p6.multisig, index: p6.index, kind: p6.kind, status: p6.status,
            stale: p6.stale, statusAt: p6.statusAt, executableAt: p6.executableAt,
            threshold: p6.threshold, rejectCutoff: p6.rejectCutoff,
            approved: p6.approved, rejected: p6.rejected, cancelled: p6.cancelled,
            creator: p6.creator, vaultIndex: p6.vaultIndex, memo: p6.memo,
            actions: p6.actions, flags: p6.flags, simulation: p6.simulation,
            executeCheck: p6.executeCheck, read: mismatchRead, pdas: p6.pdas,
            innerMessageB64: p6.innerMessageB64
        )
        XCTAssertEqual(
            ProposalModel.dockState(mismatched, snapshot: set.snapshot, viewer: viewer, nowMs: fixedNowMs),
            .mismatch
        )

        // Watch-only shows connect prompt
        let watch = ProposalViewer(key: controllerKey, canSign: false)
        XCTAssertEqual(
            ProposalModel.dockState(p6, snapshot: set.snapshot, viewer: watch, nowMs: fixedNowMs),
            .watch
        )
    }

    func testFeaturesPassShellLayoutRules() {
        let features: [any Feature] = [
            ProposalsFeature(),
            ProposalDetailFeature(),
            SignFeature(),
        ]
        let entries = features.map(ShellEntry.init)
        XCTAssertTrue(ShellLayout.problems(entries).isEmpty, "Unexpected layout problems: \(ShellLayout.problems(entries))")

        let layout = ShellLayout(features: features, webHost: "app.opensquadron.com")
        let linkRoute = layout.resolve(link: URL(string: "opensquadron://s/AbC/p/6")!)
        XCTAssertEqual(linkRoute?.pattern, "proposal/{multisig}/{index}")
        XCTAssertEqual(linkRoute?.args["multisig"], "AbC")
        XCTAssertEqual(linkRoute?.args["index"], "6")
    }
}
