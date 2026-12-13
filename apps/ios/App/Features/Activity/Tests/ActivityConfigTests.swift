@testable import OpenSquadron
import SwiftUI
import XCTest

@MainActor
final class ActivityConfigTests: XCTestCase {
    func testSignedTotalsKeepExactDigitsAndWrapAtLargeType() {
        let rows = ActivityConfigRows(fee: 9_007_199_254_740_993, units: 300_000, dataLimit: 64_000_000, heap: 65_536)
        XCTAssertEqual(rows.rows.map { $0.value }, [
            "9007199254740993 lamports", "300000 CU", "64000000 bytes", "65536 bytes"
        ])
        let normal = UIHostingController(rootView: rows.dynamicTypeSize(.large))
        let large = UIHostingController(rootView: rows.dynamicTypeSize(.accessibility3))
        let offer = CGSize(width: 248, height: 5_000)
        let ordinary = normal.sizeThatFits(in: offer), accessible = large.sizeThatFits(in: offer)
        XCTAssertLessThanOrEqual(ordinary.width, 249)
        XCTAssertLessThanOrEqual(accessible.width, 249)
        XCTAssertGreaterThan(accessible.height, ordinary.height)
    }

    func testAnUnrequestedSettingIsDistinctFromAnExplicitZero() {
        let rows = ActivityConfigRows(fee: 0, units: nil, dataLimit: 0, heap: nil)
        XCTAssertEqual(rows.rows.map { $0.value }, ["0 lamports", "Not requested", "0 bytes", "Not requested"])
        XCTAssertEqual(ActivityConfigRows(fee: 1, units: nil, dataLimit: nil, heap: nil).rows.first?.value, "1 lamport")
    }
}
