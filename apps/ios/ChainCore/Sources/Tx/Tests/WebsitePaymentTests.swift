@testable import ChainCore
import Foundation
import XCTest

final class WebsitePaymentTests: XCTestCase {
    typealias W = SitePaymentsWire

    private func inspect(_ wire: String, _ rpc: SolanaRpcClient) async throws -> WebsiteRequest {
        let packet = try WebsiteTransaction(wire: ByteCodec.decodeCanonicalBase64(wire), vault: W.vault)
        return try await packet.inspect(
            multisig: W.multisig, vaultIndex: 0, creator: ProposedPaymentBytes.creator, rpc: rpc
        )
    }

    func testSameFourSOLPaymentsPreserveDuplicateAndSDKProposalInEveryEncoding() async throws {
        let bank = SitePaymentBank()
        let rpc = try bank.client()
        for wire in [W.legacy, W.v0, W.sol] {
            let request = try await inspect(wire, rpc)
            guard case .payments(let summary) = request.action else { return XCTFail("Missing site list") }
            XCTAssertEqual(request.intentDigest, W.legacyDigest)
            XCTAssertEqual(summary.payments.map(\.to.value), W.solAccounts)
            XCTAssertEqual(summary.destinationCount, 3)
            XCTAssertTrue(summary.repeated)
            XCTAssertEqual(summary.payments[0], summary.payments[3])
            XCTAssertEqual(summary.total, "0.746913586 SOL")
            let checked = try await request.prepare(rpc: rpc)
            let proposal = checked.proposal
            XCTAssertTrue(proposal.built.message.addressTableLookups.isEmpty)
            XCTAssertEqual(proposal.transaction.squadsInstructions, ["vault_transaction_create", "proposal_create"])
            XCTAssertEqual(proposal.transaction.wireB64, W.solOuter)
            let list = try XCTUnwrap(proposal.websitePayments)
            XCTAssertEqual(list.lines.map(\.destination), W.solAccounts)
            XCTAssertEqual(list.lines.map { String($0.raw) }, W.solRaw)
            XCTAssertEqual(list.totals.map(\.raw), [746_913_586])
            XCTAssertEqual(list.remainingLamports, 9_253_086_414)
            XCTAssertTrue(list.repeatedOwner)
            XCTAssertEqual(list.accountRentLamports, 0)
            try await checked.revalidate(rpc: rpc)
            try await checked.revalidate(rpc: rpc)
        }
        let count = await bank.coverage()
        XCTAssertEqual(count, 4)
    }

    func testSOLAndCheckedTokensBindExactOwnersMintsOrderAndAggregateRent() async throws {
        let bank = SitePaymentBank(mixed: true)
        let rpc = try bank.client()
        let request = try await inspect(W.mixed, rpc)
        let checked = try await request.prepare(rpc: rpc)
        XCTAssertEqual(request.intentDigest, W.mixedDigest)
        XCTAssertEqual(checked.proposal.transaction.wireB64, W.mixedOuter)
        XCTAssertNil(checked.proposal.transfer)
        let list = try XCTUnwrap(checked.proposal.websitePayments)
        XCTAssertEqual(list.lines.map(\.destination), W.mixedAccounts)
        XCTAssertEqual(list.lines.map(\.request.recipient), W.mixedOwners)
        XCTAssertEqual(list.lines.map { String($0.raw) }, W.mixedRaw)
        XCTAssertEqual(list.lines.map(\.createsTokenAccount), [false, true, true, false])
        XCTAssertTrue(list.repeatedOwner)
        XCTAssertEqual(list.totals.map(\.unit), ["SOL", "USDC"])
        XCTAssertEqual(list.totals.map(\.amount), ["0.123456789", "4.000001"])
        XCTAssertEqual(list.totals.map(\.raw), [123_456_789, 4_000_001])
        XCTAssertEqual(list.accountRentLamports, 4_078_560)
        XCTAssertEqual(list.remainingLamports, 9_872_464_651)
        try await checked.revalidate(rpc: rpc)
        let count = await bank.coverage()
        XCTAssertEqual(count, 4)
    }

    func testTableExtensionsUseTheOlderBankAndOnlyItsActivePrefix() async throws {
        let bank = SitePaymentBank()
        let rpc = try bank.client()
        for error in [SitePaymentBank.Fault.secondaryTable, .newTail, .unseenTable, .deactivated] {
            await bank.fail(error)
            do {
                _ = try await inspect(W.sol, rpc)
                XCTFail("Invalid website lookup proof accepted for \(error)")
            } catch {}
        }
        await bank.fail(.newTail, extensionStart: 255)
        let request = try await inspect(W.sol, rpc)
        XCTAssertEqual(request.intentDigest, W.solDigest)
        let count = await bank.coverage()
        XCTAssertEqual(count, 0)
    }

    func testChangedAccountsTablesExpiryOrSimulationInvalidateEveryReviewedPayment() async throws {
        let bank = SitePaymentBank(mixed: true)
        let rpc = try bank.client()
        let request = try await inspect(W.mixed, rpc)
        let checked = try await request.prepare(rpc: rpc)
        for issue in SitePaymentBank.Fault.allCases {
            await bank.fail(issue)
            do {
                try await checked.revalidate(rpc: rpc)
                XCTFail("Changed site list survived \(issue)")
            } catch {}
        }
        await bank.fail(nil)
        try await checked.revalidate(rpc: rpc)
    }

    func testShorterListsAllowedFifthAndNonPaymentsRefused() async throws {
        let bank = SitePaymentBank()
        let rpc = try bank.client()
        let keys = [W.vault, W.solAccounts[0], DecodePrograms.system]
        func packet(_ count: Int, _ kind: UInt8 = 2, _ amount: UInt8 = 1) throws -> String {
            var raw = Data([1]) + Data(repeating: 0, count: 64)
            raw.append(contentsOf: [128, 1, 0, 1, 3])
            for address in keys + [PaymentWire.sol.blockhash] { raw.append(try Base58.decodePublicKey(address)) }
            raw.append(UInt8(count))
            for _ in 0..<count {
                raw.append(contentsOf: [2, 2, 0, 1, 12, kind, 0, 0, 0, amount, 0, 0, 0, 0, 0, 0, 0])
            }
            raw.append(0)
            return raw.base64EncodedString()
        }
        for count in 2...4 {
            let request = try await inspect(packet(count), rpc)
            guard case .payments(let summary) = request.action else { return XCTFail("Missing payment") }
            XCTAssertEqual(summary.payments.count, count)
            XCTAssertEqual(summary.destinationCount, 1)
        }
        for bad in try [packet(5), packet(2, 1), packet(3, 2, 0)] {
            do {
                _ = try await inspect(bad, rpc)
                XCTFail("Accepted unsupported request")
            } catch {}
        }
        let total = await bank.coverage()
        XCTAssertEqual(total, 0)
    }
}
