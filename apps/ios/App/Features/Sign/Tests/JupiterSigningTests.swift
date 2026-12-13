import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

private struct PositionSignerRPC: RpcTransport {
    let bank: PositionAppBank

    func post(endpoint: URL, body: Data) async throws -> Data {
        let json = try StrictJSON.parse(body)
        guard json["method"] == .string("getMultipleAccounts"),
              json["params"]?.arrayValue?.first == .array([.string(ClockAgreement.clockSysvar)])
        else { return try await bank.post(endpoint: endpoint, body: body) }
        var bytes = Data(repeating: 0, count: 40)
        bytes[0] = 0xb0
        bytes[1] = 4
        var seconds = UInt64(Date().timeIntervalSince1970).littleEndian
        bytes.replaceSubrange(32..<40, with: withUnsafeBytes(of: &seconds) { Data($0) })
        let clock: JSONValue = .object([
            "data": .array([.string(bytes.base64EncodedString()), .string("base64")]),
            "owner": .string(ClockAgreement.sysvarOwner), "lamports": .int(1), "executable": .bool(false)
        ])
        return StrictJSON.encodeData(.object([
            "jsonrpc": .string("2.0"), "id": json["id"] ?? .null,
            "result": .object(["context": .object(["slot": .int(1_200)]), "value": .array([clock])])
        ]))
    }
}

@MainActor
private final class SigningMarket {
    var bank: PositionAppBank?
}

@MainActor
final class JupiterSigningTests: XCTestCase {
    typealias F = SendFixture

    private func controller(_ action: SignSheetAction, bank: PositionAppBank, wallet: any SignWallet,
                            store: InMemoryPendingSubmissionStore) throws -> SignSessionController {
        let rpc = try LiveChainComposition.makeRpcClient(settings: F.settings, transport: PositionSignerRPC(bank: bank))
        return SignSessionController(
            multisig: F.multisig, index: F.index, action: action, wallet: wallet,
            backend: ChainCoreSignBackend(rpc: rpc), pendingSubmissionStore: store
        )
    }

    func testApprovalAndExecutionRequireMarketProofAndAcknowledgeBeforeHold() async throws {
        for action in [SignSheetAction.approve, .execute] {
            let change = SigningMarket()
            let wallet = PaymentTestWallet { await change.bank?.queue() }
            let key = try XCTUnwrap(wallet.identity?.publicKey)
            let bank = try PositionAppBank(opening: action == .approve, member: key,
                                           stored: action == .approve ? .active : .approved)
            change.bank = bank
            let store = InMemoryPendingSubmissionStore()
            let flow = try controller(action, bank: bank, wallet: wallet, store: store)
            flow.updateForeground(true)
            await flow.load()
            guard case .ready(let read, let transaction, _, _) = flow.phase else {
                return XCTFail("Could not prepare \(action) with a matching pair")
            }
            let review = try XCTUnwrap(flow.jupiterReview)
            XCTAssertEqual(review.transaction, transaction)
            XCTAssertEqual(review.actions, read.actions)
            XCTAssertEqual(review.requestAddress, bank.ticket)
            XCTAssertTrue(flow.vaultChecked)
            XCTAssertTrue(read.requiresJupiterProof)
            XCTAssertEqual(flow.voteChecked, action == .approve)
            XCTAssertFalse(flow.canConfirmHold)
            flow.acknowledged = true
            flow.updateForeground(false)
            XCTAssertFalse(flow.canConfirmHold)
            flow.updateForeground(true)
            XCTAssertTrue(flow.canConfirmHold)
            await flow.confirmHold()
            guard case .blocked(_, .refused(let detail)) = flow.phase else {
                return XCTFail("Unsettled request must stop submission after wallet return")
            }
            XCTAssertEqual(detail, JupiterPositionError.waiting.localizedDescription)
            let calls = await wallet.calls, sent = await bank.sends
            XCTAssertEqual(calls, [transaction])
            XCTAssertTrue(sent.isEmpty)
            XCTAssertNil(store.load(multisig: F.multisig, index: F.index, action: action, signer: key))
        }
    }

    func testRejectAndCancelStayAvailableWithUnavailableOracleOrPendingKeeper() async throws {
        for (action, status) in [(SignSheetAction.reject, ProposalStatus.active), (.cancel, .approved)] {
            let wallet = SendWallet()
            let bank = try PositionAppBank(opening: true, stored: status)
            await bank.queue()
            await bank.stale()
            let flow = try controller(action, bank: bank, wallet: wallet, store: InMemoryPendingSubmissionStore())
            flow.updateForeground(true)
            await flow.load()
            guard case .ready(let read, _, _, _) = flow.phase else { return XCTFail("Missing \(action)") }
            XCTAssertTrue(read.requiresJupiterProof)
            XCTAssertNil(flow.jupiterReview)
            XCTAssertTrue(flow.canConfirmHold)
            XCTAssertTrue(flow.voteChecked)
            XCTAssertFalse(flow.vaultChecked)
            await flow.confirmHold()
            let calls = await wallet.calls, sent = await bank.sends, scans = await bank.scans
            XCTAssertEqual(calls.count, 1)
            XCTAssertTrue(sent.isEmpty)
            XCTAssertEqual(scans, 0)
        }
    }

    func testReadOnlyOpenDirectionsAndPartialClosesExplainWhichActionIsUnsupported() throws {
        let account = try Address(F.vault)
        let limit = try Exact("125.25"), size = try Exact("5")
        let long = DecodedAction.perpOpen(.init(venue: .jupiter, market: "SOL", side: .long,
                                                sizeUsd: size, limitPrice: limit, settle: .keeper, account: account))
        let partial = DecodedAction.perpClose(.init(venue: .jupiter, market: "SOL", side: .short,
                                                    sizeUsd: size, limitPrice: limit, settle: .keeper, account: account))
        for (actions, reason) in [([long], JupiterPositionError.direction), ([partial], .partial), ([partial, long], .batch)] {
            for status in [ProposalStatus.active, .approved] {
                let read = VerifiedSigningRead(
                    endpoints: ["a", "b"], slot: 1, multisig: F.multisig, index: F.index, txKind: .vault,
                    status: status, stale: false, statusAtMs: 1_000, executableAtMs: nil, threshold: 1, timeLockSec: 0,
                    rejectCutoff: 1, voters: [F.creator], executors: [F.creator], approved: [], rejected: [],
                    cancelled: [], vaultIndex: 0, vaultAddress: F.vault, actions: actions, flags: [],
                    payloadHashHex: "", chainNowMs: 1_000, readAtMs: 1_000
                )
                let block = SignRules.blockFor(action: status == .active ? .approve : .execute, read: read,
                                               memberKey: F.creator, nowMs: 1_000)
                XCTAssertEqual(block, .refused(reason.localizedDescription))
                XCTAssertNil(SignRules.blockFor(action: status == .active ? .reject : .cancel, read: read,
                                                memberKey: F.creator, nowMs: 1_000))
            }
        }
    }
}
