import ChainCore
import Foundation
@testable import OpenSquadron
import SwiftUI
import XCTest

@MainActor
private final class PositionForm {
    let scope = UUID()
    var current = true
    var settings = SendFixture.settings
    var bank: PositionAppBank?
}

@MainActor
final class JupiterReviewTests: XCTestCase {
    private let location = FileManager.default.temporaryDirectory
        .appendingPathComponent("positions-" + UUID().uuidString, isDirectory: true)
    private lazy var journal = CreationJournal(directory: location)

    private func session(
        _ bank: PositionAppBank, _ wallet: PaymentTestWallet, form: PositionForm
    ) async throws -> ProposalCreationSession {
        let member = try XCTUnwrap(wallet.identity?.publicKey)
        let client = try LiveChainComposition.makeRpcClient(settings: form.settings, transport: bank)
        let target = try JupiterTarget(
            multisig: SendFixture.multisig, vaultIndex: 0, closing: bank.opening ? nil : bank.position
        )
        let desk = try await JupiterProposalComposer(rpc: client).desk(target)
        let plan = try bank.opening
            ? desk.plan(slippageBps: 50, ratio: 50, leverageSteps: 4)
            : desk.plan(slippageBps: 100)
        let input = try plan.request(creator: member)
        let session = ProposalCreationSession(
            intent: .jupiter(input), wallet: wallet, journal: journal,
            environment: {
                CreationEnvironment(
                    scope: form.scope, multisig: SendFixture.multisig, mode: .wallet(.phantom, member),
                    settings: form.settings, transport: bank
                )
            }, isCurrent: { form.current }
        )
        session.foreground.update(true)
        await session.start()
        return session
    }

    func testBothJupiterDirectionsUseOneHoldOneProposalAndRecoverByStatusOnly() async throws {
        defer { try? FileManager.default.removeItem(at: location) }
        for opening in [true, false] {
            let wallet = PaymentTestWallet()
            let member = try XCTUnwrap(wallet.identity?.publicKey)
            let bank = try PositionAppBank(opening: opening, member: member)
            let form = PositionForm()
            let flow = try await session(bank, wallet, form: form)
            XCTAssertEqual(flow.phase, .ready)
            let review = try XCTUnwrap(flow.jupiterReview)
            XCTAssertEqual(review.checked.target.opening, opening)
            XCTAssertEqual(review.requestAddress, bank.ticket)
            XCTAssertEqual(review.proposal, flow.review)
            XCTAssertEqual(review.request.plan.maximumPrice, !opening)
            let compact = opening ? PositionExample.increase : PositionExample.decrease
            let expected = try StoredMessageCodec.decodeCompact(ByteCodec.decodeCanonicalBase64(compact))
            XCTAssertEqual(review.proposal.built.message, expected.message)
            let initialCalls = await wallet.calls
            XCTAssertTrue(initialCalls.isEmpty)
            flow.confirm()
            flow.confirm()
            await flow.task?.value
            guard case .pending(let entry) = flow.phase else { return XCTFail("Expected recovery after uncertain reply") }
            XCTAssertEqual(entry.messageHash, try CreationReceipt.hash(expected.message))
            XCTAssertEqual(try journal.load(multisig: entry.multisig, creator: member), entry)
            let calls = await wallet.calls, sent = await bank.sends
            XCTAssertEqual(calls, [review.proposal.transaction])
            XCTAssertEqual(calls.first?.squadsInstructions, ["vault_transaction_create", "proposal_create"])
            XCTAssertEqual(sent.count, 2)
            XCTAssertEqual(Set(sent).count, 1)
            let duplicate = try await session(bank, wallet, form: form)
            guard case .failed = duplicate.phase else { return XCTFail("Duplicate proposal") }
            let tracker = PendingCreationTracker(journal: CreationJournal(directory: location))
            await bank.confirmStatus()
            await tracker.refresh(multisig: entry.multisig, creator: member, settings: form.settings, transport: bank)
            XCTAssertEqual(tracker.confirmed, entry)
            let attempts = await wallet.calls, packets = await bank.sends
            XCTAssertEqual(attempts, calls)
            XCTAssertEqual(packets, sent)
        }
    }

    func testChangesAfterWalletCannotBroadcastOrLeaveAnUnsignedClaim() async throws {
        defer { try? FileManager.default.removeItem(at: location) }
        for mutation in 0...4 {
            let form = PositionForm()
            let wallet = PaymentTestWallet {
                switch mutation {
                case 0: await form.bank?.stale()
                case 1: await form.bank?.changeEscrow()
                case 2: await form.bank?.queue()
                case 3: await MainActor.run { form.current = false }
                default: await MainActor.run { form.settings.rpcSecondary = "https://other.example" }
                }
            }
            let member = try XCTUnwrap(wallet.identity?.publicKey)
            let bank = try PositionAppBank(opening: mutation % 2 == 0, member: member)
            form.bank = bank
            let flow = try await session(bank, wallet, form: form)
            XCTAssertEqual(flow.phase, .ready)
            flow.confirm()
            await flow.task?.value
            guard case .failed = flow.phase else { return XCTFail("Mutation \(mutation) reached submission") }
            let calls = await wallet.calls, sent = await bank.sends
            XCTAssertEqual(calls.count, 1)
            XCTAssertTrue(sent.isEmpty)
            XCTAssertNil(try journal.load(multisig: SendFixture.multisig, creator: member))
        }
    }

    func testKeeperConflictBeforeHoldStopsWalletAndNarrowFiguresGrowWithText() async throws {
        defer { try? FileManager.default.removeItem(at: location) }
        let wallet = PaymentTestWallet()
        let bank = try PositionAppBank(opening: false, member: XCTUnwrap(wallet.identity?.publicKey))
        let flow = try await session(bank, wallet, form: PositionForm())
        XCTAssertEqual(flow.phase, .ready)
        let plan = try XCTUnwrap(flow.jupiterReview?.request.plan)
        let view = JupiterTermsSummary(desk: plan.desk, economics: plan.economics,
                                       maximumPrice: plan.maximumPrice, limit: plan.limitPrice)
        let regular = UIHostingController(rootView: view.dynamicTypeSize(.large))
        let large = UIHostingController(rootView: view.dynamicTypeSize(.accessibility3))
        let offer = CGSize(width: 248, height: 12_000)
        let ordinary = regular.sizeThatFits(in: offer), accessible = large.sizeThatFits(in: offer)
        XCTAssertLessThanOrEqual(ordinary.width, 249)
        XCTAssertLessThanOrEqual(accessible.width, 249)
        XCTAssertGreaterThan(ordinary.height, 100)
        XCTAssertGreaterThan(accessible.height, ordinary.height)
        await bank.queue()
        flow.confirm()
        await flow.task?.value
        XCTAssertEqual(flow.phase, .failed(JupiterPositionError.waiting.localizedDescription))
        let calls = await wallet.calls
        XCTAssertTrue(calls.isEmpty)
    }
}
