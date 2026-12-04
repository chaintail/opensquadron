@testable import OpenSquadron
import SwiftUI
import XCTest

final class KitLogicTests: XCTestCase {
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

    func testHoldDurationsComeFromTokens() {
        XCTAssertEqual(KitLogic.holdMs(.approve, long: nil), OSMotion.holdToConfirmMs)
        XCTAssertEqual(KitLogic.holdMs(.reject, long: nil), OSMotion.holdToConfirmLongMs)
        XCTAssertEqual(KitLogic.holdMs(.approve, long: true), OSMotion.holdToConfirmLongMs)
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
        XCTAssertEqual(g.darts.map(\.x), [0, OSSigner.cell + OSSigner.gap, 2 * (OSSigner.cell + OSSigner.gap) + OSSigner.gateGap])
        XCTAssertNotNil(g.gate)
        let all = Formation.layout(KitLogic.formation(FormationInput(voters: 2, threshold: 2, approved: 0)))
        XCTAssertNotNil(all.gate, "every voter needed: the gate closes the row")
    }

    func testPathDataReadsTokenPaths() {
        let dart = KitPathData.path(OSSigner.dart).boundingRect
        XCTAssertEqual(dart.minX, 0.4, accuracy: 0.001)
        XCTAssertEqual(dart.maxX, 11.6, accuracy: 0.001)
        XCTAssertEqual(dart.minY, 0.8, accuracy: 0.001)
        XCTAssertEqual(dart.maxY, 13.6, accuracy: 0.001)
        let north = KitPathData.path(OSMark.Darts.north).boundingRect
        XCTAssertEqual(north, CGRect(x: 22, y: 5, width: 20, height: 20))
        XCTAssertEqual(KitPathData.viewBoxSide(OSMark.viewBox), 64)
    }

    func testEveryGlyphDraws() {
        for glyph in KitGlyph.allCases {
            XCTAssertFalse(glyph.parts.isEmpty, "\(glyph)")
            XCTAssertFalse(glyph.parts.contains { $0.path.isEmpty }, "\(glyph)")
            let image = glyph.templateImage(side: OSLayout.icon)
            XCTAssertEqual(image.size, CGSize(width: OSLayout.icon, height: OSLayout.icon))
        }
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

    func testFontsAreBundled() {
        for file in [OSFontFace.Sans.file, OSFontFace.Mono.file] {
            let parts = file.split(separator: ".")
            XCTAssertNotNil(Bundle.main.url(forResource: String(parts[0]), withExtension: String(parts[1])), file)
        }
        let font = KitType.uiFont(OSType.body, size: OSType.body.size)
        XCTAssertEqual(font.familyName, OSFontFace.Sans.name)
        let mono = KitType.uiFont(OSType.mono, size: OSType.mono.size)
        XCTAssertEqual(mono.familyName, OSFontFace.Mono.name)
    }
}
