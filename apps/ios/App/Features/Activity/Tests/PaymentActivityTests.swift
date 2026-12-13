import ChainCore
@testable import OpenSquadron
import XCTest

final class PaymentActivityTests: XCTestCase {
    func testProposedAmountsAndExecutedInstructionsAreSeparateFromNetChanges() throws {
        for (fixture, total, amounts) in [
            (WebPaymentExample.sol, "2.001000001 SOL", ["0.000000001 SOL", "2.001 SOL"]),
            (.spl, "100.000001 USDC", ["100 USDC", "0.000001 USDC"])
        ] {
            let summary = try XCTUnwrap(VaultPaymentSummary(fixture.actions()))
            let proposed = ActivityPaymentList(operation: .proposed, summary: summary)
            let executed = ActivityPaymentList(operation: .executed, summary: summary)
            XCTAssertEqual(proposed.title, "Proposed · 2 payments to 2 accounts")
            XCTAssertTrue(proposed.explanation.contains("did not pay"))
            XCTAssertEqual(executed.title, "Executed · 2 payments to 2 accounts")
            XCTAssertTrue(executed.explanation.contains("rent"))
            for list in [proposed, executed] {
                XCTAssertEqual(list.total, total)
                XCTAssertEqual(list.payments.map(\.amount), amounts)
                XCTAssertEqual(list.payments.map(\.destination), fixture.destinations)
                XCTAssertEqual(list.payments.map(\.source), summary.payments.map(\.from.value))
                if summary.accountSetups > 0 {
                    XCTAssertNotEqual(list.payments.map(\.destination), fixture.recipients)
                    XCTAssertTrue(list.notes.contains { $0.contains("rent") })
                }
            }
        }
    }

    func testRepeatedAddressesStaySeparateAndMixedAssetsHaveNoTotal() throws {
        let sol = try WebPaymentExample.sol.actions()
        let other = try WebPaymentExample.spl.actions()
        let repeated = ActivityPaymentList(operation: .executed, summary: try XCTUnwrap(VaultPaymentSummary(sol + sol)))
        XCTAssertEqual(repeated.title, "Executed · 4 payments to 2 accounts")
        XCTAssertEqual(repeated.total, "4.002000002 SOL")
        XCTAssertEqual(repeated.payments.map(\.destination), WebPaymentExample.sol.destinations + WebPaymentExample.sol.destinations)
        let mixed = ActivityPaymentList(operation: .proposed, summary: try XCTUnwrap(VaultPaymentSummary(sol + other)))
        XCTAssertEqual(mixed.payments.count, 4)
        XCTAssertNil(mixed.total)
        XCTAssertFalse(mixed.notes.isEmpty)
    }
}
