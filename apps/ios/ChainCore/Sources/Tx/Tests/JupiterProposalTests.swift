@testable import ChainCore
import XCTest

final class JupiterProposalTests: XCTestCase {
    typealias E = SwapExample

    func testDirectVaultDiscoveryAndPlanningScanUseIndependentConfirmedProviders() async throws {
        for opening in [false, true] {
            let bank = try JupiterBank(opening: opening)
            let composer = try bank.composer()
            let vault = try await composer.inventory(multisig: E.squad, vaultIndex: 0)
            XCTAssertEqual(vault.endpoints.count, 2)
            XCTAssertEqual(vault.vault, E.vault)
            XCTAssertEqual(vault.positions.compactMap(\.target), opening ? [] : [bank.target])
            let preview = try await composer.desk(bank.target)
            try await composer.checkOutstanding(preview)
            await bank.change(.waiting)
            do { try await composer.checkOutstanding(preview); XCTFail("Existing request") }
            catch { XCTAssertEqual(error as? JupiterPositionError, .waiting) }
            await bank.change(.network)
            do { _ = try await composer.inventory(multisig: E.squad, vaultIndex: 0); XCTFail("Wrong network") }
            catch {}
            let (simulations, _, unknown) = await bank.counts()
            XCTAssertEqual(simulations, 0)
            XCTAssertEqual(unknown, 0)
        }
    }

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

    func testStoredApprovalAndExecutionValidateVotesPositionFeeAndEscrow() async throws {
        for opening in [true, false] {
            for action in [StoredJupiterAction.approve, .execute] {
                let bank = try JupiterBank(opening: opening)
                await bank.useStored(action)
                let composer = try bank.composer()
                let state = try await ApproverFlow.loadVerifiedProposal(
                    rpc: composer.rpc, multisig: E.squad, transactionIndex: E.index
                )
                let hash = try await composer.rpc.readVerifiedLatestBlockhash(commitment: .confirmed)
                let reviewed = try await composer.prepareStored(state, member: E.creator, action: action, hash: hash)
                XCTAssertEqual(reviewed.action, action)
                XCTAssertEqual(reviewed.actions, bank.built.decoded.actions)
                XCTAssertEqual(reviewed.transaction.requiredSigners, [E.creator])
                XCTAssertNotEqual(reviewed.transaction, bank.built.transaction)
                XCTAssertEqual(reviewed.order, bank.order)
                XCTAssertEqual(reviewed.maximumPrice, !opening)
                XCTAssertEqual(reviewed.feeLamports, 5_000)
                try await composer.revalidateStored(reviewed, state: state)
                await bank.useStored(action, badReceipt: true)
                do { try await composer.revalidateStored(reviewed, state: state); XCTFail("Invalid vote or execution receipt") }
                catch { XCTAssertEqual(error as? JupiterPositionError, .simulation) }
                await bank.useStored(action)
                for fault in [JupiterBank.Fault.wrongEscrow, .waiting, .fork, .changedBalance, .upgrade] {
                    await bank.change(fault)
                    do { try await composer.revalidateStored(reviewed, state: state); XCTFail("Reused after \(fault)") }
                    catch {}
                }
                let (_, _, unknown) = await bank.counts()
                XCTAssertEqual(unknown, 0)
            }
        }
    }

    func testImportedJupiterCannotBypassTheMarketReviewAndSigningRefusalsAreSpecific() async throws {
        let bank = try JupiterBank(opening: true)
        let composer = try bank.composer()
        let reviewed = try await composer.prepare(plan(bank).request(creator: E.creator))
        do { _ = try await composer.vaultComposer.prepare(bank.built.request); XCTFail("Imported trade") }
        catch { XCTAssertEqual(error as? JupiterPositionError, .imported) }
        do { try await composer.vaultComposer.revalidate(reviewed.proposal); XCTFail("Generic continuation") }
        catch { XCTAssertEqual(error as? JupiterPositionError, .imported) }
        await bank.useStored(.approve)
        let state = try await ApproverFlow.loadVerifiedProposal(rpc: composer.rpc, multisig: E.squad, transactionIndex: E.index)
        let original = try XCTUnwrap(state.resolvedInstructions.first)
        func variant(_ instructions: [ResolvedInstruction]) -> VerifiedProposalState {
            VerifiedProposalState(
                multisigAddress: E.squad, transactionIndex: E.index, transactionPda: E.tx, proposalPda: E.proposal,
                multisig: state.multisig, proposal: state.proposal, vaultTransaction: state.vaultTransaction,
                vaultTransactionData: state.vaultTransactionData, lookupTables: [], resolvedInstructions: instructions,
                accountRead: state.accountRead, lookupTableRead: nil
            )
        }
        var long = original.accounts
        long[8] = long[7]
        let direction = ResolvedInstruction(programId: original.programId, accounts: long, dataHex: original.dataHex)
        var close = try ByteCodec.hexDecode(original.dataHex)
        close.replaceSubrange(0..<8, with: [74,198,195,86,193,99,1,79])
        let partial = ResolvedInstruction(programId: original.programId, accounts: original.accounts, dataHex: ByteCodec.hexEncode(close))
        let otherBytes = ResolvedInstruction(programId: original.programId, accounts: original.accounts,
                                             dataHex: original.dataHex, dataB64: "AQ==")
        var keys = original.accounts
        keys[3] = ResolvedAccountMeta(pubkey: keys[3].pubkey, isSigner: false, isWritable: true)
        let writablePool = ResolvedInstruction(programId: original.programId, accounts: keys,
                                               dataHex: original.dataHex, dataB64: original.dataB64)
        for (instructions, reason) in [([original, original], JupiterPositionError.batch), ([direction], .direction),
                                       ([partial], .partial), ([otherBytes], .changed), ([writablePool], .changed)] {
            XCTAssertThrowsError(try JupiterRequest.stored(variant(instructions))) { error in
                XCTAssertEqual(error as? JupiterPositionError, reason)
            }
        }
        let desk = reviewed.checked
        for (quantity, collateral, refusal) in [(UInt64(200_000_000), UInt64(1_000_000), JupiterPositionError.size),
                                                 (UInt64(2_000_000_000), UInt64(1_000_000_000), .size)] {
            let unsafe = try JupiterRequest(
                market: desk.target.market, vault: E.vault, index: bank.order.index, entering: true,
                size: JupiterUnits(quantity), margin: JupiterUnits(collateral), limit: JupiterUnits(bank.order.limit)
            )
            XCTAssertThrowsError(try unsafe.assess(desk)) { XCTAssertEqual($0 as? JupiterPositionError, refusal) }
        }
    }
}
