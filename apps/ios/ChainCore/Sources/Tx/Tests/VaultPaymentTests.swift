@testable import ChainCore
import Foundation
import XCTest

final class VaultPaymentTests: XCTestCase {
    func testPlansRecreateWebCompactAndNativeProposalOnlySDKBytes() throws {
        for (wire, length) in [(PaymentWire.sol, 581), (.spl, 752), (.four, 1_035)] {
            let accounts = try wire.initial()
            let input = try wire.request(wire.balance(accounts))
            let plan = try VaultPaymentPlan(input, accounts: accounts, reserve: wire.reserve)
            let built = try VaultProposalBuilder.build(
                plan.request, transactionIndex: wire.transactionIndex, blockhash: wire.blockhash
            )
            XCTAssertEqual(plan.lines.map(\.destination), wire.destinations)
            XCTAssertEqual(plan.lines.map(\.createsTokenAccount), wire.create)
            XCTAssertEqual(built.message, try wire.message)
            XCTAssertEqual(built.transaction.wireB64, wire.proposalOnly)
            XCTAssertEqual(built.transaction.byteLength, length)
            XCTAssertLessThanOrEqual(built.simulation.byteLength, 1_232)
            XCTAssertEqual(built.transaction.requiredSigners, [wire.creator])
            XCTAssertEqual(built.transaction.squadsInstructions, ["vault_transaction_create", "proposal_create"])
            XCTAssertEqual(built.decoded.actions, try wire.actions)
        }
    }

    func testOneProposalWithFullPairedSimulationsAndRevalidation() async throws {
        for (wire, total, remaining, rent) in [
            (PaymentWire.sol, "2.001000001", "7.998999999", UInt64(0)),
            (.spl, "100.000001", "399.999999", 2_039_280),
            (.four, "10", "490", 8_157_120)
        ] {
            let bank = try VaultPaymentBank(wire)
            let composer = try bank.composer()
            let balance = try await composer.balance(multisig: wire.multisig, vaultIndex: wire.index, mint: wire.mint)
            let input = try wire.request(balance, member: ProposedPaymentBytes.creator)
            let review = try await composer.preparePayments(input)
            let result = try XCTUnwrap(review.payments)
            XCTAssertNil(review.transfer)
            XCTAssertEqual(result.request, input)
            XCTAssertEqual(input.totalText, total)
            XCTAssertEqual(input.remainingText, remaining)
            XCTAssertEqual(result.lines.map(\.destination), wire.destinations)
            XCTAssertEqual(result.lines.map(\.amountText), wire.amounts)
            XCTAssertEqual(result.accountRentLamports, rent)
            XCTAssertEqual(result.lines.map(\.accountRentLamports), wire.create.map { $0 ? wire.tokenRent : 0 })
            XCTAssertEqual(review.transaction.requiredSigners, [ProposedPaymentBytes.creator])
            XCTAssertEqual(review.transaction.squadsInstructions, ["vault_transaction_create", "proposal_create"])
            XCTAssertEqual(review.walletCostLamports, review.transactionRentLamports + review.proposalRentLamports + 5_000)
            let coverage = await bank.coverage()
            XCTAssertEqual(coverage, 4)
            try await composer.revalidate(review)
        }
    }

    func testSecondLineAndRentAreRecheckedOnBothProvidersAfterReview() async throws {
        let wire = PaymentWire.spl
        let bank = try VaultPaymentBank(wire)
        let composer = try bank.composer()
        let input = try wire.request(wire.balance(wire.initial()), member: ProposedPaymentBytes.creator)
        let review = try await composer.preparePayments(input)
        for fault in VaultPaymentBank.Fault.allCases {
            await bank.change(fault)
            do {
                try await composer.revalidate(review)
                XCTFail("Allowed changed evidence for \(fault)")
            } catch is CancellationError {
                XCTFail("Cancelled instead of checking \(fault)")
            } catch {}
        }
        await bank.change(nil)
        try await composer.revalidate(review)
    }

    func testBadPaymentsCannotProduceAReview() async throws {
        for wire in [PaymentWire.sol, .spl, .four] {
            let bank = try VaultPaymentBank(wire)
            let composer = try bank.composer()
            let input = try wire.request(wire.balance(wire.initial()), member: ProposedPaymentBytes.creator)
            for fault in [VaultPaymentBank.Fault.secondIncrease, .secondProviderOnly, .wrongDebit, .payerInsteadOfSecond] {
                await bank.change(fault)
                do {
                    _ = try await composer.preparePayments(input)
                    XCTFail("Prepared an incomplete list for \(fault)")
                } catch {}
            }
            await bank.change(nil)
            let offCurve = try wire.request(input.balance)
            do {
                _ = try await composer.preparePayments(offCurve)
                XCTFail("The synthetic web creator cannot be a native signer")
            } catch {
                XCTAssertEqual(error as? VaultProposalError, .member)
            }
        }
    }

    func testListLengthIdentityAmountPrecisionAndCombinedBalance() throws {
        let wire = PaymentWire.spl
        let balance = try wire.balance(wire.initial())
        let rows = try wire.request(balance).lines
        let first = rows[0]
        func second(_ amount: String, owner: String? = nil, creator: String? = nil, memo: String? = nil) -> VaultTransferRequest {
            VaultTransferRequest(balance: balance, creator: creator ?? first.creator, recipient: owner ?? rows[1].recipient,
                                 amount: amount, memo: memo ?? first.memo)
        }
        func invalid(_ lines: [VaultTransferRequest], _ expected: VaultProposalError) {
            XCTAssertThrowsError(try VaultPaymentRequest(lines)) { XCTAssertEqual($0 as? VaultProposalError, expected) }
        }
        invalid([], .recipientCount)
        invalid(Array(repeating: first, count: 5), .recipientCount)
        invalid([first, first], .repeatedRecipient)
        invalid([first, second("1", owner: first.recipient)], .repeatedRecipient)
        invalid([first, second("2", creator: wire.vault)], .changed)
        invalid([first, second("2", memo: "Other")], .changed)
        invalid([first, try PaymentWire.sol.request(PaymentWire.sol.balance(PaymentWire.sol.initial())).lines[1]], .changed)
        for owner in ["", "typo", balance.vault, balance.source, balance.mint, balance.multisig, DecodePrograms.system] {
            invalid([first, second("1", owner: owner)], .recipient)
        }
        for amount in ["", "0", "-1", "1e2", "123.0000001", "0.0000010", "18446744073709.551616"] {
            invalid([first, second(amount)], .amount)
        }
        invalid([first, second("400.000001")], .balance)
        XCTAssertEqual(try VaultPaymentRequest([first, second("400")]).remainingText, "0")
        let native = PaymentWire.sol
        var accounts = try native.initial()
        accounts[native.vault] = native.info(native.vault, lamports: .max)
        let max = try native.balance(accounts)
        let all = VaultTransferRequest(balance: max, creator: wire.creator, recipient: wire.recipients[0], amount: max.availableText)
        let extra = VaultTransferRequest(balance: max, creator: wire.creator, recipient: wire.recipients[1], amount: "1")
        invalid([all, extra], .balance)
    }

    func testDifferentRecipientCannotBeAnotherLinesTokenAddress() throws {
        let wire = PaymentWire.four
        let accounts = try wire.initial()
        let balance = try wire.balance(accounts)
        let first = try wire.request(balance).lines[0]
        let alias = VaultTransferRequest(
            balance: balance, creator: wire.creator, recipient: wire.destinations[0], amount: "1", memo: first.memo
        )
        let input = try VaultPaymentRequest([first, alias])
        XCTAssertThrowsError(try VaultPaymentPlan(input, accounts: accounts, reserve: wire.reserve)) {
            XCTAssertEqual($0 as? VaultProposalError, .recipient)
        }
    }
}
