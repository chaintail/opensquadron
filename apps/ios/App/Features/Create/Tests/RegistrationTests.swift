import ChainCore
import Foundation
@testable import OpenSquadron
import SwiftUI
import UIKit
import XCTest

@MainActor
private final class RegistrationHarness {
    let wallet: RegistrationWalletDouble
    let rpc: RegistrationTransport
    let folder: URL
    let journal: RegistrationJournal
    let store = SquadronsStore(
        defaults: I05TestHelper.makeEphemeralDefaults(), initialBook: .empty,
        initialItems: [], initialLoadState: .loaded
    )
    var scope = UUID()
    var mode: IdentityMode
    var installations = 0

    init(
        _ behavior: RegistrationWalletDouble.Behavior = .sign, limit: Int = 1_232,
        walletName: String = "Phantom", writable: Bool = true
    ) {
        let wallet = RegistrationWalletDouble(behavior, walletName: walletName, limit: limit)
        self.wallet = wallet
        rpc = RegistrationTransport(creator: wallet.key)
        mode = .wallet(.phantom, wallet.key)
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        self.folder = folder
        journal = RegistrationJournal(folder: writable ? folder : nil)
    }

    func make(relaunch: Bool = false) -> RegistrationSession {
        RegistrationSession(
            creator: wallet.key, wallet: wallet, journal: relaunch ? RegistrationJournal(folder: folder) : journal,
            environment: {
                CreationEnvironment(
                    scope: self.scope, multisig: nil, mode: self.mode, settings: AppSettings(
                        rpcPrimary: "https://rpc.primary.example", rpcSecondary: "https://rpc.secondary.test"
                    ), transport: self.rpc
                )
            },
            install: { record, preview in
                self.installations += 1
                RegistrationSession.save(record, preview: preview, to: self.store)
            }
        )
    }

    func start(_ session: RegistrationSession) async {
        session.appear(allowed: true)
        await session.task?.value
    }

    func ready() async throws -> RegistrationSession {
        let session = make()
        await start(session)
        XCTAssertEqual(session.phase, .editing)
        session.prepare(try RegistrationDraft(creator: wallet.key).request(), name: "Design team")
        await session.task?.value
        XCTAssertEqual(session.phase, .ready, session.message ?? "")
        return session
    }

    func cleanup() { try? FileManager.default.removeItem(at: folder) }
}

@MainActor
final class RegistrationTests: XCTestCase {
    func testSuccessfulCreationRequiresOneHoldAndTwoIdenticalSubmissions() async throws {
        let harness = RegistrationHarness()
        defer { harness.cleanup() }
        let session = try await harness.ready()
        let review = try XCTUnwrap(session.review)
        let before = await harness.wallet.calls
        XCTAssertTrue(before.isEmpty)
        await harness.wallet.duringSign {
            await MainActor.run {
                let prior = try? harness.journal.load(creator: harness.wallet.key)
                XCTAssertEqual(prior?.proof, review.proof)
                XCTAssertNil(prior?.signature)
            }
        }
        session.confirm()
        session.confirm()
        await session.task?.value
        XCTAssertEqual(session.phase, .confirmed, session.message ?? "")
        let calls = await harness.wallet.calls
        let wires = await harness.rpc.wires
        let simulations = await harness.rpc.simulations
        XCTAssertEqual(calls, [review.transaction])
        XCTAssertEqual(wires.count, 2)
        XCTAssertEqual(Set(wires).count, 1)
        XCTAssertEqual(simulations, Array(repeating: review.transaction.wireB64, count: 6))
        let signature = try XCTUnwrap(session.receipt?.signature)
        try review.verifyWalletResponse(XCTUnwrap(wires.first), reported: signature)
        XCTAssertNil(try harness.journal.load(creator: harness.wallet.key))
        XCTAssertEqual(harness.installations, 1)
        XCTAssertEqual(harness.store.currentMultisig, review.proof.multisig)
        XCTAssertEqual(harness.store.book.names[review.proof.multisig], "Design team")
        XCTAssertEqual(try SquadsPda.vault(multisig: review.proof.multisig, index: 0).address, review.proof.vault)
    }

    func testWatchOnlyMissingStorageAndSignerMismatchNeverOpenWallet() async throws {
        for index in 0..<4 {
            let harness = RegistrationHarness(
                limit: index == 2 ? 128 : 1_232, walletName: index == 3 ? "Solflare" : "Phantom",
                writable: index != 1
            )
            defer { harness.cleanup() }
            if index == 0 { harness.mode = .watch(harness.wallet.key) }
            let session = harness.make()
            await harness.start(session)
            session.prepare(try RegistrationDraft(creator: harness.wallet.key).request(), name: "")
            await session.task?.value
            session.confirm()
            await session.task?.value
            XCTAssertNotEqual(session.phase, .ready)
            let calls = await harness.wallet.calls
            let wires = await harness.rpc.wires
            XCTAssertTrue(calls.isEmpty)
            XCTAssertTrue(wires.isEmpty)
        }
    }

    func testDeclineChangedMessageAndSignatureSubstitutionAreNeverBroadcast() async throws {
        for behavior: RegistrationWalletDouble.Behavior in [.decline, .missingCreateSignature, .alteredMessage, .wrongSigner, .wrongReport] {
            let harness = RegistrationHarness(behavior)
            defer { harness.cleanup() }
            let session = try await harness.ready()
            session.confirm()
            await session.task?.value
            XCTAssertEqual(session.phase, .editing)
            XCTAssertNotNil(session.message)
            XCTAssertNil(try harness.journal.load(creator: harness.wallet.key))
            let wires = await harness.rpc.wires
            XCTAssertTrue(wires.isEmpty)
        }
    }

    func testClusterFundingAndCostChangesStopBeforeWallet() async throws {
        for fault: RegistrationTransport.Fault in [.wrongNetwork, .insufficient, .changedCharge, .expired] {
            let harness = RegistrationHarness()
            defer { harness.cleanup() }
            let session = try await harness.ready()
            await harness.rpc.change(fault)
            session.confirm()
            await session.task?.value
            XCTAssertEqual(session.phase, .editing)
            XCTAssertNotNil(session.message)
            let calls = await harness.wallet.calls
            let wires = await harness.rpc.wires
            XCTAssertTrue(calls.isEmpty)
            XCTAssertTrue(wires.isEmpty)
        }
    }

    func testChangedScopeOrFeeDuringWalletReturnNeverBroadcasts() async throws {
        for changedScope in [false, true] {
            let harness = RegistrationHarness()
            defer { harness.cleanup() }
            let session = try await harness.ready()
            await harness.wallet.duringSign {
                if changedScope { await MainActor.run { harness.scope = UUID() } }
                else { await harness.rpc.change(.changedCharge) }
            }
            session.confirm()
            await session.task?.value
            XCTAssertEqual(session.phase, .editing)
            XCTAssertNil(try harness.journal.load(creator: harness.wallet.key))
            let sent = await harness.rpc.wires
            XCTAssertTrue(sent.isEmpty)
        }
    }

    func testLockedReturnWaitsForUnlockAndRepeatsVerification() async throws {
        let harness = RegistrationHarness()
        defer { harness.cleanup() }
        let session = try await harness.ready()
        await harness.wallet.duringSign { [weak session] in
            await session?.appear(allowed: false)
        }
        session.confirm()
        for _ in 0..<400 {
            if session.phase == .unlocking { break }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        XCTAssertEqual(session.phase, .unlocking)
        let before = await harness.rpc.wires
        XCTAssertTrue(before.isEmpty)
        session.appear(allowed: true)
        await session.task?.value
        XCTAssertEqual(session.phase, .confirmed)
        let calls = await harness.wallet.calls
        XCTAssertEqual(calls.count, 1)
    }

    func testLostRepliesAndPartialHistoryRecoverBySignatureWithoutResigning() async throws {
        let harness = RegistrationHarness()
        defer { harness.cleanup() }
        let session = try await harness.ready()
        await harness.rpc.change(.lostReplies)
        session.confirm()
        await session.task?.value
        XCTAssertEqual(session.phase, .pending)
        let record = try XCTUnwrap(try harness.journal.load(creator: harness.wallet.key))
        XCTAssertNotNil(record.signature)
        let encoded = String(decoding: try JSONEncoder().encode(record), as: UTF8.self)
        for name in ["wireB64", "transaction", "private", "rpc.primary", "members"] {
            XCTAssertFalse(encoded.contains(name))
        }
        let sent = await harness.rpc.wires
        let previous = await harness.rpc.methods
        XCTAssertEqual(sent.count, 2)
        session.leave()
        let reloaded = harness.make(relaunch: true)
        for fault: RegistrationTransport.Fault in [.wrongNetwork, .partialStatus, .missingAccount] {
            await harness.rpc.change(fault)
            await harness.start(reloaded)
            XCTAssertEqual(reloaded.phase, .pending)
            XCTAssertEqual(reloaded.receipt, record)
            reloaded.confirm()
            XCTAssertEqual(try harness.journal.load(creator: harness.wallet.key), record)
        }
        await harness.rpc.change(nil)
        reloaded.refresh()
        reloaded.refresh()
        await reloaded.task?.value
        XCTAssertEqual(reloaded.phase, .confirmed)
        XCTAssertEqual(harness.installations, 1)
        XCTAssertNil(try harness.journal.load(creator: harness.wallet.key))
        let calls = await harness.wallet.calls
        let wires = await harness.rpc.wires
        let methods = await harness.rpc.methods
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(wires, sent)
        XCTAssertTrue(Set(methods.dropFirst(previous.count)).isSubset(of: [
            "getGenesisHash", "getSignatureStatuses", "getEpochInfo", "getMultipleAccounts"
        ]))
    }

    func testLeavingDuringHandoffDropsTheUnsignedClaimAndIgnoresLateReturn() async throws {
        let harness = RegistrationHarness()
        defer { harness.cleanup() }
        let session = try await harness.ready()
        await harness.wallet.duringSign { [weak session] in await session?.leave() }
        session.confirm()
        await session.task?.value
        XCTAssertEqual(session.phase, .idle)
        XCTAssertNil(try harness.journal.load(creator: harness.wallet.key))
        let wires = await harness.rpc.wires
        XCTAssertTrue(wires.isEmpty)
    }

    func testExpiredUnseenSubmissionClearsOnlyAfterVerifiedAbsence() async throws {
        let harness = RegistrationHarness()
        defer { harness.cleanup() }
        let session = try await harness.ready()
        await harness.rpc.change(.lostReplies)
        session.confirm()
        await session.task?.value
        XCTAssertEqual(session.phase, .pending)
        session.leave()
        await harness.rpc.change(.expired)
        let recovered = harness.make(relaunch: true)
        await harness.start(recovered)
        XCTAssertEqual(recovered.phase, .editing, recovered.message ?? "")
        XCTAssertTrue(recovered.message?.contains("expired") == true)
        XCTAssertNil(try harness.journal.load(creator: harness.wallet.key))
        let calls = await harness.wallet.calls
        let wires = await harness.rpc.wires
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(wires.count, 2)
        XCTAssertEqual(harness.installations, 0)
    }

    func testInterruptedRequestConflictsAndCorruptJournalNeverSend() async throws {
        let harness = RegistrationHarness()
        defer { harness.cleanup() }
        let session = try await harness.ready()
        let record = RegistrationRecord(proof: try XCTUnwrap(session.review?.proof), name: "")
        try harness.journal.begin(record)
        XCTAssertThrowsError(try harness.journal.begin(record))
        let second = harness.make()
        await harness.start(second)
        XCTAssertEqual(second.phase, .blocked)
        XCTAssertEqual(try harness.journal.load(creator: harness.wallet.key), record)
        XCTAssertNil(try harness.journal.load(creator: RegistrationWalletDouble().key))
        harness.journal.release(record)
        let relaunch = harness.make(relaunch: true)
        await harness.start(relaunch)
        XCTAssertEqual(relaunch.phase, .editing)
        XCTAssertNotNil(relaunch.message)
        XCTAssertNil(try harness.journal.load(creator: harness.wallet.key))
        try harness.journal.begin(record)
        let updated = try harness.journal.attach(signature: Base58.encode(Data(repeating: 2, count: 64)), to: record)
        XCTAssertThrowsError(try harness.journal.clear(record))
        harness.journal.release(updated)
        let key = ByteCodec.sha256Hex(Data(harness.wallet.key.utf8))
        try Data("invalid".utf8).write(to: harness.folder.appendingPathComponent("\(key).json"))
        let corrupted = harness.make(relaunch: true)
        await harness.start(corrupted)
        XCTAssertEqual(corrupted.phase, .blocked)
        let calls = await harness.wallet.calls
        XCTAssertTrue(calls.isEmpty)
    }

}
