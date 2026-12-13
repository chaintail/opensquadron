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

}
