import ChainCore
@testable import OpenSquadron
import SwiftUI
import XCTest

final class HomeTests: XCTestCase {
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

    // MARK: - S05 Simulator Snapshot Renders

}
