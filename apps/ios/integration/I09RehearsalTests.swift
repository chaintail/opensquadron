import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

/// Added only to a disposable simulator copy by rehearse.py.
private struct WebReference: Decodable {
    struct Payment: Decodable {
        struct Row: Decodable {
            let amount: String
            let from: String
            let to: String
            let mint: String
            let decimals: Int64
        }

        let compact: String
        let rows: [Row]
        let setups: Int
        let total: String
    }

    let multisig: String
    let index: String
    let title: String
    let lines: [String]
    let payments: [Payment]
}

final class I09RehearsalTests: XCTestCase {
    private func web() throws -> WebReference {
        let data = try XCTUnwrap(Data(base64Encoded: "__I09_WEB_REFERENCE__"))
        return try JSONDecoder().decode(WebReference.self, from: data)
    }

    func testFrozenVaultProposalMatchesWebTitleAndEveryWarningLine() throws {
        let expected = try web()
        let loader = try CoreFixtureLoader { name in
            try XCTUnwrap(ShellFixtures.data("core", name))
        }
        let proposals = try loader.loadAll().proposals.filter {
            $0.multisig.value == expected.multisig && $0.index.value == expected.index
        }
        XCTAssertEqual(proposals.count, 1)
        let proposal = try XCTUnwrap(proposals.first)
        XCTAssertEqual(proposal.kind, .vault)
        XCTAssertEqual(proposal.actions.count, 1)
        let action = try XCTUnwrap(proposal.actions.first)
        XCTAssertEqual(action.kind, "token.authority")
        XCTAssertEqual(ProposalModel.title(proposal), expected.title)
        XCTAssertEqual(SignRules.summary(of: proposal.actions), expected.title)
        let detail = SignRules.describeAction(action)
        XCTAssertEqual(detail.title, expected.title)
        XCTAssertEqual(expected.lines.count, 3)
        XCTAssertEqual(detail.lines, expected.lines)
    }

    func testWebPaymentBytesMatchEveryOrderedAccountAmountAndMint() throws {
        let examples = [WebPaymentExample.sol, WebPaymentExample.spl]
        let payments = try web().payments
        XCTAssertEqual(payments.count, examples.count)
        for (example, expected) in zip(examples, payments) {
            XCTAssertEqual(example.compact, expected.compact)
            let bytes = try ByteCodec.decodeCanonicalBase64(expected.compact)
            let actions = try StoredMessages.decode(bytes, encoding: .compact).actions
            let review = try XCTUnwrap(VaultPaymentSummary(actions))
            XCTAssertFalse(review.hasOtherActions)
            XCTAssertFalse(review.repeated)
            XCTAssertEqual(review.accountSetups, expected.setups)
            XCTAssertEqual(actions.count, expected.setups + 2)
            XCTAssertEqual(review.total, expected.total)
            XCTAssertEqual(SignRules.amount(of: actions), expected.total)
            XCTAssertEqual(review.payments.map(\.to.value), example.destinations)
            XCTAssertEqual(review.payments.count, expected.rows.count)
            for (row, line) in zip(review.payments, expected.rows) {
                XCTAssertEqual(row.amount.value, line.amount)
                XCTAssertEqual(row.asset.mint.value, line.mint)
                XCTAssertEqual(row.asset.decimals, line.decimals)
                XCTAssertEqual(row.from.value, line.from)
                XCTAssertEqual(row.to.value, line.to)
            }
        }
    }
}
