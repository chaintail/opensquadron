@testable import ChainCore
import XCTest

final class JupiterProposalTests: XCTestCase {
    typealias E = SwapExample

    private func plan(_ bank: JupiterBank) async throws -> JupiterPlan {
        let desk = try await bank.composer().desk(bank.target)
        XCTAssertEqual(desk.heldSOL, "20")
        XCTAssertEqual(desk.tokens, bank.newDestination ? "0" : "2000")
        XCTAssertTrue(desk.hasFreshMarks(now: bank.examples.at))
        XCTAssertFalse(desk.hasFreshMarks(now: bank.examples.at + 5_001))
        XCTAssertTrue(desk.proposers.contains(E.creator))
        if bank.target.opening {
            return try desk.plan(slippageBps: 50, ratio: 50, leverageSteps: 4)
        }
        return try desk.plan(slippageBps: 100)
    }

    func testProposeOnlyFullCloseNewAccountCloseAndSOLHedgeCheckBothProvidersTwice() async throws {
        for (opening, newAccount) in [(false, false), (false, true), (true, false)] {
            let bank = try JupiterBank(opening: opening, newDestination: newAccount)
            let composer = try bank.composer()
            let terms = try await plan(bank)
            XCTAssertEqual(terms.maximumPrice, !opening)
            let reviewed = try await composer.prepare(terms.request(creator: E.creator))
            XCTAssertEqual(reviewed.proposal.built, bank.built)
            XCTAssertEqual(reviewed.proposal.built.transaction.squadsInstructions, ["vault_transaction_create", "proposal_create"])
            XCTAssertEqual(reviewed.proposal.changes.map(\.address), bank.order.effectKeys)
            XCTAssertEqual(reviewed.proposal.feeLamports, 5_000)
            XCTAssertEqual(reviewed.rent.createsPosition, opening)
            XCTAssertEqual(reviewed.rent.createsDestination, newAccount)
            XCTAssertEqual(reviewed.requestAddress, bank.order.request.address)
            XCTAssertEqual(reviewed.escrow, bank.order.escrow)
            try await composer.revalidate(reviewed)
            let (total, paths, unknown) = await bank.counts()
            XCTAssertEqual(total, 8)
            XCTAssertEqual(paths, 4)
            XCTAssertEqual(unknown, 0)
        }
    }

    func testNoSingleProviderScanOrHiddenPositionConflict() async throws {
        for (failure, expected) in [(JupiterBank.Fault.scanUnavailable, JupiterPositionError.discovery),
                                    (.scanDisagreement, .discovery), (.waiting, .waiting), (.pending, .pending)] {
            let bank = try JupiterBank(opening: false)
            await bank.change(failure)
            let terms = try await plan(bank)
            do {
                _ = try await bank.composer().prepare(terms.request(creator: E.creator))
                XCTFail("Accepted \(failure)")
            } catch { XCTAssertEqual(error as? JupiterPositionError, expected, "\(failure) \(error)") }
            let (count, _, unknown) = await bank.counts()
            XCTAssertEqual(count, 0)
            XCTAssertEqual(unknown, 0)
        }
    }

    func testScopeCollateralMembersFreshnessAndOccupiedVault() async throws {
        let bank = try JupiterBank(opening: true)
        let terms = try await plan(bank)
        XCTAssertThrowsError(try terms.request(creator: E.vault))
        XCTAssertThrowsError(try terms.desk.plan(slippageBps: 51, ratio: 50, leverageSteps: 4))
        XCTAssertThrowsError(try terms.desk.plan(slippageBps: 50, ratio: 101, leverageSteps: 4))
        XCTAssertThrowsError(try terms.desk.plan(slippageBps: 50, ratio: 50, leverageSteps: 7))
        XCTAssertThrowsError(try JupiterTarget(multisig: E.squad, vaultIndex: 1, closing: bank.examples.close[0].record))
        for delay: Int64 in [-60_001, 60_001] {
            let old = try bank.composer(delay: delay)
            do {
                _ = try await old.prepare(terms.request(creator: E.creator))
                XCTFail("Out-of-date plan")
            } catch { XCTAssertEqual(error as? JupiterPositionError, .stale) }
            do { _ = try await old.desk(bank.target); XCTFail("Unusable market accepted") } catch {}
        }
        await bank.change(.insufficient)
        let small = try await bank.composer().desk(bank.target)
        let hedge = try small.plan(slippageBps: 50, ratio: 50, leverageSteps: 4)
        XCTAssertFalse(hedge.sufficientTokens)
        XCTAssertThrowsError(try hedge.request(creator: E.creator))
        await bank.change(.occupied)
        do { _ = try await bank.composer().desk(bank.target); XCTFail("Existing SOL short") }
        catch { XCTAssertEqual(error as? JupiterPositionError, .occupied) }
        let (count, _, unknown) = await bank.counts()
        XCTAssertEqual(count, 0)
        XCTAssertEqual(unknown, 0)
    }

    func testAfterWalletEachDependencyIsRecheckedIncludingOneSidedAndPairedFailures() async throws {
        let bank = try JupiterBank(opening: true)
        let composer = try bank.composer()
        let terms = try await plan(bank)
        let checked = try await composer.prepare(terms.request(creator: E.creator))
        for fault in JupiterBank.Fault.allCases where fault != .none {
            await bank.change(fault)
            do { try await composer.revalidate(checked); XCTFail("Reused review after \(fault)") }
            catch is CancellationError { XCTFail("Unexpected cancellation \(fault)") }
            catch {}
        }
        await bank.change(.none)
        try await composer.revalidate(checked)
        do { try await bank.composer(delay: 60_001).revalidate(checked); XCTFail("Expired review") }
        catch { XCTAssertEqual(error as? JupiterPositionError, .stale) }
        let (_, _, unknown) = await bank.counts()
        XCTAssertEqual(unknown, 0)
    }
}
