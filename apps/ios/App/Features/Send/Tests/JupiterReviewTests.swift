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

}
