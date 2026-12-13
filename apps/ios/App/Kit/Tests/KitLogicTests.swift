@testable import OpenSquadron
import SwiftUI
import UIKit
import XCTest

final class KitLogicTests: XCTestCase {
    @MainActor
    func testExactPaymentAmountWrapsAtNarrowAndAccessibleSizes() {
        let exact = "18446744073.709551615 LONGTICKER"
        for (width, size) in [(CGFloat(256), DynamicTypeSize.large), (CGFloat(320), .accessibility3)] {
            let bounds = CGSize(width: width, height: 2_000)
            func row(_ amount: String) -> CGSize {
                let strip = FlightStrip(state: .ready, index: "#7", kind: "Send",
                                        title: "Two payments", amount: amount) {
                    Text("2 of 3").font(.subheadline).fixedSize()
                }
                let host = UIHostingController(rootView: strip.environment(\.dynamicTypeSize, size))
                return host.sizeThatFits(in: bounds)
            }
            // Measure the full, unrestricted label at the actual content width.
            // Just moving the status down would still lose digits if the figure
            // were left on one line.
            let label = Text(verbatim: exact)
                .font(.subheadline.weight(.semibold).monospacedDigit())
                .fixedSize(horizontal: false, vertical: true)
                .environment(\.dynamicTypeSize, size)
            let host = UIHostingController(rootView: label)
            let full = host.sizeThatFits(in: CGSize(width: width - 12, height: bounds.height))
            let wide = host.sizeThatFits(in: CGSize(width: 2_000, height: bounds.height))
            let compact = row("1 SOL")
            let wrapped = row(exact)
            XCTAssertGreaterThan(full.height, wide.height)
            XCTAssertGreaterThanOrEqual(compact.height, 44)
            XCTAssertLessThanOrEqual(wrapped.width, width + 0.5)
            XCTAssertGreaterThanOrEqual(wrapped.height - compact.height + 1, full.height)
        }
    }

    @MainActor
    func testProposeOnlyHasNoImpliedAgentIdentity() {
        let row = FlightStrip(state: .ready, index: "#7", kind: "Transfer", proposeOnly: true, title: "Review payment")
        XCTAssertTrue(row.proposeOnly)
        XCTAssertNil(row.agent)
    }

    func testProposalHoldDoesNotPromiseAnApproval() {
        let labels = KitLogic.holdLabels(.propose, object: "a vault transfer")
        XCTAssertEqual(labels.idle, "Hold to propose")
        XCTAssertEqual(labels.accessible, "Hold to propose a vault transfer")
        XCTAssertEqual(KitLogic.holdMs(.propose, long: nil), KitLogic.holdDurationMs)
    }

    func testCreateHoldStatesTheActionAndObject() {
        let labels = KitLogic.holdLabels(.create, object: "a squadron")
        XCTAssertEqual(labels.idle, "Hold to create")
        XCTAssertEqual(labels.accessible, "Hold to create a squadron")
        XCTAssertEqual(KitLogic.holdMs(.create, long: nil), KitLogic.holdDurationMs)
    }

    func testMemberSignInHasDistinctAccessibleWording() {
        let labels = KitLogic.holdLabels(.signIn, object: "for alerts")
        XCTAssertEqual(labels.idle, "Hold to sign in")
        XCTAssertEqual(labels.accessible, "Hold to sign in for alerts")
        XCTAssertEqual(KitLogic.holdMs(.signIn, long: nil), KitLogic.holdDurationMs)
    }

    func testHoldLabels() {
        let l = KitLogic.holdLabels(.approve, object: "proposal 3")
        XCTAssertEqual(l.idle, "Hold to approve")
        XCTAssertEqual(l.holding, "Keep holding")
        XCTAssertEqual(l.done, "Opening wallet")
        XCTAssertEqual(l.accessible, "Hold to approve proposal 3")
        XCTAssertEqual(KitLogic.holdLabels(.approve, object: "proposal 3", anyway: true).idle, "Hold to approve anyway")
        XCTAssertEqual(KitLogic.holdLabels(.execute, object: "proposal 3", done: "Opening Phantom").done, "Opening Phantom")
    }

    func testHoldProgressIsLinearAndClamped() {
        XCTAssertEqual(KitLogic.holdProgress(elapsed: 0.55, duration: 1.1), 0.5, accuracy: 1e-9)
        XCTAssertEqual(KitLogic.holdProgress(elapsed: -1, duration: 1.1), 0)
        XCTAssertEqual(KitLogic.holdProgress(elapsed: 5, duration: 1.1), 1)
        XCTAssertEqual(KitLogic.holdProgress(elapsed: 0, duration: 0), 1)
    }

    func testHoldDurations() {
        XCTAssertEqual(KitLogic.holdMs(.approve, long: nil), KitLogic.holdDurationMs)
        XCTAssertEqual(KitLogic.holdMs(.reject, long: nil), KitLogic.holdLongDurationMs)
        XCTAssertEqual(KitLogic.holdMs(.approve, long: true), KitLogic.holdLongDurationMs)
        XCTAssertGreaterThan(KitLogic.holdLongDurationMs, KitLogic.holdDurationMs)
    }

    func testFormation() {
        let waiting = KitLogic.formation(FormationInput(voters: 3, threshold: 2, approved: 1, yourTurn: true))
        XCTAssertEqual(waiting.darts, [.approved, .yours, .pending])
        XCTAssertEqual(waiting.gateAfter, 2)
        XCTAssertFalse(waiting.met)
        XCTAssertEqual(waiting.countStrong + waiting.countRest, "1 of 2")
        XCTAssertEqual(waiting.accessible, "1 of 2 approvals")

        let met = KitLogic.formation(FormationInput(voters: 2, threshold: 2, approved: 2))
        XCTAssertTrue(met.met)

        let rejected = KitLogic.formation(FormationInput(voters: 3, threshold: 2, approved: 0, rejected: 2, isRejected: true))
        XCTAssertEqual(rejected.darts, [.pending, .rejected, .rejected])
        XCTAssertEqual(rejected.accessible, "2 rejected")
    }

    func testFormationGeometryPlacesTheGateAfterTheThreshold() {
        let m = KitLogic.formation(FormationInput(voters: 3, threshold: 2, approved: 1))
        let g = Formation.layout(m)
        XCTAssertEqual(g.darts.map(\.x), [0, Formation.cell + Formation.gap, 2 * (Formation.cell + Formation.gap) + Formation.gateGap])
        XCTAssertNotNil(g.gate)
        let all = Formation.layout(KitLogic.formation(FormationInput(voters: 2, threshold: 2, approved: 0)))
        XCTAssertNotNil(all.gate, "every voter needed: the gate closes the row")
    }

    func testPathDataParsesPolygonsAndBrandMarkLoads() {
        let north = KitPathData.path("M32 5 42 25 32 20 22 25Z").boundingRect
        XCTAssertEqual(north, CGRect(x: 22, y: 5, width: 20, height: 20))
        XCTAssertEqual(KitPathData.viewBoxSide("0 0 64 64"), 64)
        XCTAssertNotNil(UIImage(named: "BrandMark"), "BrandMark asset synced from packages/ui-tokens/brand")
    }

    func testEveryGlyphUsesSFSymbol() {
        for glyph in KitGlyph.allCases {
            XCTAssertNotNil(UIImage(systemName: glyph.systemName), "\(glyph) -> \(glyph.systemName)")
            let image = glyph.templateImage(side: 24)
            XCTAssertEqual(image.size, CGSize(width: 24, height: 24))
        }
        XCTAssertTrue(KitGlyph.allCases.contains(.assets))
        XCTAssertTrue(KitGlyph.allCases.contains(.settings))
        XCTAssertTrue(KitGlyph.allCases.contains(.wallet))
    }

    @MainActor
    func testHoldingFaceStaysCompactInSafeAreaInset() {
        let host = UIHostingController(
            rootView: HoldFace(.approve, object: "proposal 3", phase: .holding, progress: 0.5)
        )
        let fitted = host.sizeThatFits(in: CGSize(width: 361, height: 852))
        XCTAssertGreaterThanOrEqual(fitted.height, 49)
        XCTAssertLessThanOrEqual(fitted.height, 70, "Holding face must not expand vertically to fill proposed height")
    }

    func testTagTextsAreFixed() {
        XCTAssertEqual(KitTagId.allCases.map(\.text), [
            "On-chain", "Policy", "Simulated as vault", "Not simulated", "Contradicted", "Request simulated",
            "Fill by keeper", "Execute check passed", "Execute check failed", "Experimental", "Stale", "Agent",
        ])
        XCTAssertEqual(KitSource.cmc.name, "CoinMarketCap")
    }

    func testCountdownTicksOnWholeSeconds() {
        let target = Date(timeIntervalSince1970: 1_000)
        let start = Date(timeIntervalSince1970: 997.5)
        let dates = Array(CountdownSchedule(target: target).entries(from: start, mode: .normal).prefix(10))
        XCTAssertEqual(dates.map(\.timeIntervalSince1970), [997.5, 998, 999, 1_000])
    }

    func testUsesSystemFontsAndSemanticAppearance() {
        XCTAssertNil(Bundle.main.urls(forResourcesWithExtension: "ttf", subdirectory: nil)?.first, "no bundled TTF fonts")
        XCTAssertNil(Bundle.main.urls(forResourcesWithExtension: "otf", subdirectory: nil)?.first, "no bundled OTF fonts")
        XCTAssertNil(Bundle.main.object(forInfoDictionaryKey: "UIAppFonts"), "no UIAppFonts in Info.plist")
        XCTAssertNil(Bundle.main.object(forInfoDictionaryKey: "UIUserInterfaceStyle"), "follows system light/dark")
        XCTAssertNil(UIColor(named: "LaunchPaper"), "no custom asset-catalog colours")

        let launch = Bundle.main.object(forInfoDictionaryKey: "UILaunchScreen") as? [String: Any]
        XCTAssertEqual(launch?["UIImageName"] as? String, "BrandMark")
        XCTAssertNil(launch?["UIColorName"], "launch screen uses system background")

        let body = KitType.uiFont(OSType.body, size: OSType.body.size)
        XCTAssertEqual(body.familyName, UIFont.systemFont(ofSize: OSType.body.size).familyName)
        let mono = KitType.uiFont(OSType.mono, size: OSType.mono.size)
        XCTAssertEqual(mono.familyName, UIFont.monospacedSystemFont(ofSize: OSType.mono.size, weight: .regular).familyName)
    }
}
