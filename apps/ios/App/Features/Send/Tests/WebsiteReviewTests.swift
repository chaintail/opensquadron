import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

@MainActor
final class WebsiteReviewTests: XCTestCase {
    private let rpc = SendRPC()
    private let wallet = SendWallet()
    private let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("site-review-" + UUID().uuidString, isDirectory: true)
    private var intentIsCurrent = true
    private var redirects: [Bool] = []
    private var settings = SendFixture.settings
    private lazy var journal = CreationJournal(directory: directory)

    private func review(source: String = "https://site.example") async throws -> ProposalCreationSession {
        let client = try LiveChainComposition.makeRpcClient(settings: settings, transport: rpc)
        let packet = try WebsiteTransaction(wire: SendFixture.websiteWire(), vault: SendFixture.vault)
        let request = try await packet.inspect(
            multisig: SendFixture.multisig, vaultIndex: 0, creator: SendFixture.creator, rpc: client
        )
        let id = UUID()
        let session = ProposalCreationSession(
            intent: .website(request, source: source), wallet: wallet, journal: journal, environment: {
                CreationEnvironment(scope: id, multisig: SendFixture.multisig, mode: .wallet(.phantom, SendFixture.creator),
                                    settings: self.settings, transport: self.rpc)
            },
            walletHandoff: { self.redirects.append($0) }, isCurrent: { self.intentIsCurrent }
        )
        session.foreground.update(true)
        await session.start()
        return session
    }

    func testWebReviewUsesExactAmountAndOneDeliberateRedirect() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let session = try await review()
        XCTAssertEqual(session.phase, .ready)
        XCTAssertEqual(session.review?.transfer?.raw, SendFixture.amount)
        XCTAssertEqual(session.intent.origin, "https://site.example")
        XCTAssertEqual(session.website?.transaction.vault, SendFixture.vault)
        XCTAssertTrue(redirects.isEmpty)
        session.confirm()
        session.confirm()
        await session.task?.value
        XCTAssertEqual(redirects, [true, false])
        let calls = await wallet.calls
        XCTAssertEqual(calls, [try XCTUnwrap(session.review?.transaction)])
        XCTAssertEqual(calls.first?.squadsInstructions, ["vault_transaction_create", "proposal_create"])
        XCTAssertEqual(session.phase, .cancelled)
        let methods = await rpc.methods
        XCTAssertGreaterThanOrEqual(methods.filter { $0 == "isBlockhashValid" }.count, 8)
        XCTAssertFalse(methods.contains("sendTransaction"))
        XCTAssertNil(try journal.load(multisig: SendFixture.multisig, creator: SendFixture.creator))
    }

    func testExpiredRequestRevokedNavigationAndChangedSettingsPreventRedirect() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let abandoned = try await review()
        XCTAssertEqual(abandoned.phase, .ready)
        intentIsCurrent = false
        abandoned.confirm()
        await abandoned.task?.value
        guard case .failed = abandoned.phase else { return XCTFail("Stale document") }
        intentIsCurrent = true
        let settingsChanged = try await review()
        settings.rpcSecondary = "https://other.example"
        settingsChanged.confirm()
        await settingsChanged.task?.value
        guard case .failed = settingsChanged.phase else { return XCTFail("Changed provider") }
        settings = SendFixture.settings
        let expired = try await review()
        await rpc.expireSiteRequest()
        expired.confirm()
        await expired.task?.value
        XCTAssertEqual(expired.phase, .failed(WebsiteRequestError.expired.localizedDescription))
        let calls = await wallet.calls
        XCTAssertTrue(calls.isEmpty)
        XCTAssertTrue(redirects.isEmpty)
    }

    func testInvalidOriginAndPendingReceiptNeverBecomeSiteSuccess() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        for source in ["https://site.example/login", "https://site.example:9443", "https://user@site.example", "site.example"] {
            let invalid = try await review(source: source)
            XCTAssertEqual(invalid.phase, .failed(CreationError.invalidSource.localizedDescription))
        }
        let old = SendFixture.receipt()
        try journal.begin(old)
        let attached = try journal.attach(signature: SendFixture.signature, to: old)
        journal.release(attached)
        let duplicate = try await review()
        XCTAssertEqual(duplicate.phase, .failed(CreationError.conflict.localizedDescription))
        XCTAssertEqual(try journal.load(multisig: old.multisig, creator: old.creator), attached)
        XCTAssertTrue(redirects.isEmpty)
    }
}
