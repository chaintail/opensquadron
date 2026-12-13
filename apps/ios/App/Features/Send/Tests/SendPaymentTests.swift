import ChainCore
import CryptoKit
import Foundation
@testable import OpenSquadron
import XCTest

/// Ephemeral test identity. All signed test bytes stay inside SendRPC.
actor PaymentTestWallet: SignWallet {
    nonisolated let identity: SignWalletIdentity?
    private let key: Curve25519.Signing.PrivateKey
    private let callback: @Sendable () async -> Void
    private let decline: Bool
    private(set) var calls: [UnsignedTransaction] = []

    init(limit: Int = 1_232, decline: Bool = false, callback: @escaping @Sendable () async -> Void = {}) {
        let key = Curve25519.Signing.PrivateKey()
        self.key = key
        identity = SignWalletIdentity(
            walletName: "Phantom", publicKey: Base58.encode(key.publicKey.rawRepresentation), maxDeeplinkBytes: limit
        )
        self.decline = decline
        self.callback = callback
    }

    func signTransaction(_ transaction: UnsignedTransaction) async throws -> SignWalletResult {
        calls.append(transaction)
        if decline { throw SignWalletError.declined }
        let signature = try key.signature(for: ByteCodec.hexDecode(transaction.messageHex))
        var bytes = try ByteCodec.decodeCanonicalBase64(transaction.wireB64)
        bytes.replaceSubrange(1..<65, with: signature)
        await callback()
        return SignWalletResult(signedTransactionB64: bytes.base64EncodedString(), signature: Base58.encode(signature))
    }
}

@MainActor
private final class PaymentFormContext {
    var draft = SendDraft(recipient: SendFixture.recipient)
    var settings = SendFixture.settings
    var wallet: String?
    let scope = UUID()

    init() {
        draft.lines[0].amount = "0.000000001"
        draft.add()
        draft.lines[1].recipient = SendFixture.secondRecipient
        draft.lines[1].amount = "2.001"
    }
}

@MainActor
final class SendPaymentTests: XCTestCase {
    private let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("payments-" + UUID().uuidString, isDirectory: true)

    private func balance(_ rpc: SendRPC) async throws -> VaultTransferBalance {
        let client = try LiveChainComposition.makeRpcClient(settings: SendFixture.settings, transport: rpc)
        return try await VaultProposalComposer(rpc: client).balance(
            multisig: SendFixture.multisig, vaultIndex: 0, mint: "SOL"
        )
    }

    private func start(
        _ rpc: SendRPC, _ wallet: PaymentTestWallet, context: PaymentFormContext
    ) async throws -> ProposalCreationSession {
        let member = try XCTUnwrap(wallet.identity?.publicKey)
        await rpc.usePayments(member: member)
        let asset = try await balance(rpc)
        let input = try context.draft.request(balance: asset, creator: member, separator: ".")
        let session = ProposalCreationSession(
            intent: .payments(input), wallet: wallet, journal: CreationJournal(directory: directory),
            environment: {
                CreationEnvironment(
                    scope: context.scope, multisig: SendFixture.multisig, mode: .wallet(.phantom, context.wallet ?? member),
                    settings: context.settings, transport: rpc
                )
            }, isCurrent: {
                (try? context.draft.request(balance: asset, creator: member, separator: ".")) == input
            }
        )
        session.foreground.update(true)
        await session.start()
        return session
    }

    func testDraftKeepsContactsAndScansOnTheRightLineAndRestoresSingleMode() async throws {
        let asset = try await balance(SendRPC())
        var draft = SendDraft(recipient: SendFixture.recipient)
        draft.lines[0].amount = "0,000000001"
        let first = draft.lines[0].id
        XCTAssertFalse(draft.grouped)
        let second = try XCTUnwrap(draft.add())
        let third = try XCTUnwrap(draft.add())
        let fourth = try XCTUnwrap(draft.add())
        XCTAssertFalse(draft.canAdd)
        XCTAssertNil(draft.add())
        draft.remove(second)
        draft.setRecipient(SendFixture.secondRecipient, for: second)
        XCTAssertEqual(draft.lines[1].recipient, "")
        draft.remove(fourth)
        draft.setRecipient(SendContact.scannedAddress("solana:\(SendFixture.secondRecipient)?amount=4"), for: third)
        XCTAssertTrue(draft.lines[1].scanIssue)
        XCTAssertNotNil(draft.issue(for: draft.lines[1], multisig: SendFixture.multisig, balance: asset))
        draft.setRecipient(SendContact.scannedAddress("solana:\(SendFixture.secondRecipient)"), for: third)
        draft.lines[1].amount = "2,001"
        XCTAssertEqual(try draft.total(balance: asset, separator: ","), 2_001_000_001)
        XCTAssertEqual(draft.available(for: draft.lines[1], balance: asset, separator: ","), asset.available - 1)
        let request = try draft.request(balance: asset, creator: SendFixture.creator, separator: ",")
        XCTAssertEqual(request.lines.map(\.recipient), [SendFixture.recipient, SendFixture.secondRecipient])
        XCTAssertEqual(request.totalText, "2.001000001")
        draft.remove(first)
        draft.remove(third)
        XCTAssertFalse(draft.grouped)
        XCTAssertEqual(draft.lines.map(\.recipient), [SendFixture.secondRecipient])
        XCTAssertEqual(draft.lines[0].amount, "2,001")
        draft.resetAmounts()
        XCTAssertEqual(draft.lines[0].amount, "")
        XCTAssertEqual(draft.lines[0].id, third)
    }

    func testDraftBlocksInvalidAddressesPrecisionMemoAndOvercommittedBalance() async throws {
        let asset = try await balance(SendRPC())
        var draft = PaymentFormContext().draft
        let row = draft.lines[1].id
        for address in [SendFixture.vault, SendFixture.multisig, SendFixture.recipient + " ", "invalid"] {
            draft.setRecipient(address, for: row)
            XCTAssertNotNil(draft.issue(for: draft.lines[1], multisig: SendFixture.multisig, balance: asset))
            XCTAssertThrowsError(try draft.request(balance: asset, creator: SendFixture.creator, separator: "."))
        }
        draft.setRecipient(SendFixture.secondRecipient, for: row)
        draft.lines[1].amount = asset.availableText
        XCTAssertThrowsError(try draft.total(balance: asset, separator: "."))
        XCTAssertThrowsError(try draft.request(balance: asset, creator: SendFixture.creator, separator: "."))
        draft.lines[1].amount = "1.0000000000"
        XCTAssertNil(try draft.total(balance: asset, separator: "."))
        XCTAssertThrowsError(try draft.request(balance: asset, creator: SendFixture.creator, separator: "."))
        draft.lines[1].amount = "2"
        draft.memo = String(repeating: "🪴", count: 33)
        XCTAssertFalse(draft.validMemo)
        XCTAssertThrowsError(try draft.request(balance: asset, creator: SendFixture.creator, separator: "."))
        draft.memo = "  Quarterly expenses  "
        XCTAssertEqual(try draft.request(balance: asset, creator: SendFixture.creator, separator: ".").memo, "Quarterly expenses")
    }

    func testPaymentHoldUsesOneVerifiedWalletMessageAndPendingRecoveryNeverResends() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let rpc = SendRPC(), wallet = PaymentTestWallet()
        let session = try await start(rpc, wallet, context: PaymentFormContext())
        XCTAssertEqual(session.phase, .ready)
        let review = try XCTUnwrap(session.review)
        let payments = try XCTUnwrap(review.payments)
        XCTAssertNil(review.transfer)
        XCTAssertEqual(payments.request.totalText, "2.001000001")
        XCTAssertEqual(payments.lines.map(\.destination), [SendFixture.recipient, SendFixture.secondRecipient])
        XCTAssertEqual(payments.lines.map(\.amountText), ["0.000000001", "2.001"])
        let before = await wallet.calls
        XCTAssertTrue(before.isEmpty)
        session.confirm()
        session.confirm()
        await session.task?.value
        guard case .pending(let entry) = session.phase else { return XCTFail("Expected a durable ambiguous handoff") }
        let calls = await wallet.calls, packets = await rpc.mockBroadcasts
        XCTAssertEqual(calls, [review.transaction])
        XCTAssertEqual(review.transaction.squadsInstructions, ["vault_transaction_create", "proposal_create"])
        XCTAssertEqual(entry.messageHash, try CreationReceipt.hash(review.built.message))
        XCTAssertNotEqual(entry.signature, SendFixture.signature)
        XCTAssertEqual(packets.count, 2)
        XCTAssertEqual(Set(packets).count, 1)
        let packet = try ByteCodec.decodeCanonicalBase64(XCTUnwrap(packets.first))
        XCTAssertEqual(ByteCodec.hexEncode(Data(packet.dropFirst(65))), review.transaction.messageHex)
        let reloaded = CreationJournal(directory: directory)
        XCTAssertEqual(try reloaded.load(multisig: entry.multisig, creator: entry.creator), entry)
        let duplicate = try await start(rpc, wallet, context: PaymentFormContext())
        guard case .failed = duplicate.phase else { return XCTFail("Must resolve the previous attempt first") }
        let tracker = PendingCreationTracker(journal: reloaded)
        await rpc.confirmStatus()
        let prior = await rpc.methods.count
        await tracker.refresh(multisig: entry.multisig, creator: entry.creator, settings: SendFixture.settings, transport: rpc)
        XCTAssertEqual(tracker.confirmed, entry)
        let methods = await rpc.methods
        XCTAssertTrue(Set(methods.dropFirst(prior)).isSubset(of: ["getGenesisHash", "getSignatureStatuses", "getEpochInfo"]))
        XCTAssertNil(try reloaded.load(multisig: entry.multisig, creator: entry.creator))
        let requests = await wallet.calls
        XCTAssertEqual(requests.count, 1)
    }

    func testAnyEditedPaymentWalletOrProviderChangeRequiresACompletelyFreshReview() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        for mutation in 0...5 {
            let rpc = SendRPC(), wallet = PaymentTestWallet(), form = PaymentFormContext()
            let session = try await start(rpc, wallet, context: form)
            XCTAssertEqual(session.phase, .ready)
            switch mutation {
            case 0: form.draft.lines[1].recipient = WebPaymentExample.sol.recipients[0]
            case 1: form.draft.lines[1].amount = "2.001000001"
            case 2: form.draft.lines.removeFirst()
            case 3: form.wallet = SendFixture.creator
            case 4: form.settings = AppSettings(rpcPrimary: "https://new.example", rpcSecondary: "https://alt.test")
            default: await rpc.changeNetwork(true)
            }
            session.confirm()
            await session.task?.value
            guard case .failed = session.phase else { return XCTFail("Accepted mutation \(mutation)") }
            let calls = await wallet.calls, sends = await rpc.mockBroadcasts
            XCTAssertTrue(calls.isEmpty)
            XCTAssertTrue(sends.isEmpty)
        }
    }

    func testValidSignatureIsDiscardedAfterChangedDraftNetworkOrSecondSimulatedAmount() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        for mutation in 0...2 {
            let rpc = SendRPC(), form = PaymentFormContext()
            let wallet = PaymentTestWallet {
                switch mutation {
                case 0: await MainActor.run { form.draft.lines[1].amount = "4" }
                case 1: await rpc.changeNetwork(true)
                default: await rpc.changeSecondPayment()
                }
            }
            let session = try await start(rpc, wallet, context: form)
            XCTAssertEqual(session.phase, .ready)
            session.confirm()
            await session.task?.value
            guard case .failed = session.phase else { return XCTFail("Submitted changed payment \(mutation)") }
            let calls = await wallet.calls, sends = await rpc.mockBroadcasts
            XCTAssertEqual(calls.count, 1)
            XCTAssertTrue(sends.isEmpty)
            let journal = CreationJournal(directory: directory)
            XCTAssertNil(try journal.load(multisig: session.intent.multisig, creator: session.intent.creator))
        }
    }

    func testSizeLimitDeclineAndClosingTheSheetAllPreventSubmission() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        for scenario in 0...2 {
            let rpc = SendRPC()
            let wallet = PaymentTestWallet(limit: scenario == 0 ? 120 : 1_232, decline: true)
            let form = PaymentFormContext()
            let session = try await start(rpc, wallet, context: form)
            if scenario == 0 {
                guard case .failed(let message) = session.phase else { return XCTFail("Bypassed wallet size limit") }
                XCTAssertTrue(message.contains("Nothing was sent"))
                XCTAssertTrue(message.contains("earlier submission"))
                XCTAssertTrue(message.contains("full proposal"))
                XCTAssertEqual(session.proposalHistory?.absoluteString,
                               "https://\(ShellRegistry.webHost)/s/\(SendFixture.multisig)/proposals")
            } else {
                XCTAssertEqual(session.phase, .ready)
                XCTAssertNil(session.proposalHistory)
                if scenario == 1 { session.close() }
                session.confirm()
                await session.task?.value
                XCTAssertEqual(session.phase, .cancelled)
            }
            let calls = await wallet.calls, sends = await rpc.mockBroadcasts
            XCTAssertEqual(calls.count, scenario == 2 ? 1 : 0)
            XCTAssertTrue(sends.isEmpty)
            XCTAssertEqual(form.draft.lines[1].amount, "2.001")
        }
    }

    func testEncryptedWalletLinkRefusalDirectsToHistoryBeforeRebuilding() {
        let link = SignWalletError.linkTooLarge(byteLength: 2_350, limit: 2_048)
        let message = ProposalCreationSession.explain(link)
        XCTAssertTrue(message.contains("encrypted wallet link is 2350 bytes"))
        XCTAssertTrue(message.contains("2048 bytes"))
        XCTAssertTrue(message.contains("Nothing was sent"))
        XCTAssertTrue(message.contains("full proposal"))
        XCTAssertTrue(message.contains(ShellRegistry.webHost))
        XCTAssertFalse(message.contains("transaction is 2350"))
    }
}
