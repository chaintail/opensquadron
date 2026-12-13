import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

enum SendFixture {
    static let multisig = "AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4"
    static let creator = "4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB"
    static let vault = "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE"
    static let recipient = "Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A"
    static let tx = "GMKDDMKJFLbyrQnnjDJMZk9CWzP7irnFgqn9UsfyoCy"
    static let proposal = "9LqPDYrsm5v7S4mwhw4YdzmHMdgN8KZcDfi1n9pMeanw"
    static let hash = "H5VTgbRrqBVu6mhgpmf1TTX5tyT4tA6bp9wZFpr964mA"
    static let index = "9007199254740993"
    static let amount: UInt64 = 9_007_199_254_740_993
    static let lamports: UInt64 = 10_000_000_000_000_000
    static let signature = Base58.encode(Data(repeating: 0x42, count: 64))
    static let settings = AppSettings(rpcPrimary: "https://rpc.alpha.example", rpcSecondary: "https://rpc.beta.test")
    static let request = VaultProposalRequest(multisig: multisig, creator: creator, vaultIndex: 0, instructions: [
        ResolvedInstruction(programId: DecodePrograms.system, accounts: [
            ResolvedAccountMeta(pubkey: vault, isSigner: true, isWritable: true),
            ResolvedAccountMeta(pubkey: recipient, isSigner: false, isWritable: true)
        ], dataHex: "020000000100000000002000")
    ])
    static func websiteWire() throws -> Data {
        var result = Data([1]) + Data(repeating: 0, count: 64)
        result.append(contentsOf: [128, 1, 0, 1, 3])
        for key in [vault, recipient, DecodePrograms.system, hash] {
            result.append(try Base58.decodePublicKey(key))
        }
        result.append(contentsOf: [1, 2, 2, 0, 1, 12])
        result.append(try ByteCodec.hexDecode(request.instructions[0].dataHex))
        result.append(0)
        return result
    }
    /// The same two transfers as the Send fixture, inside a single
    /// unsigned site request. No additional instructions or signer.
    static func sitePayments(_ count: Int = 2) throws -> Data {
        var wire = Data([1]) + Data(repeating: 0, count: 64)
        wire.append(contentsOf: [128, 1, 0, 1, 4])
        for address in [vault, recipient, secondRecipient, DecodePrograms.system, hash] {
            wire.append(try Base58.decodePublicKey(address))
        }
        wire.append(UInt8(count))
        for i in 0..<count {
            wire.append(contentsOf: [3, 2, 0, i == 1 ? 2 : 1, 12, 2, 0, 0, 0])
            var units: UInt64 = i == 1 ? 2_001_000_000 : 1
            for _ in 0..<8 {
                wire.append(UInt8(truncatingIfNeeded: units))
                units >>= 8
            }
        }
        wire.append(0)
        return wire
    }

    static func receipt() -> CreationReceipt {
        CreationReceipt(
            id: UUID(), multisig: multisig, creator: creator, index: index, vaultIndex: 0,
            proposal: proposal, transaction: tx, messageHash: ByteCodec.sha256Hex(Data([1])),
            lastValidBlockHeight: 1_150, slot: 1_200, signature: nil
        )
    }
}

// Only the public Squads account fixtures needed to exercise the real composers.
// Source is packages/vectors/out/squads/accounts.json in the frozen v1 corpus.
actor SendRPC: RpcTransport {
    private let config = "5e080423718b8b70915ee17b66d49034efa32b49360e65a18c67f321bfb7d6111646dfda99b8c2d739a03501e6d4d55185dd0d5fd847eb3b979bb72a334606a33771d81b63f4b0160100000000002000ff010000000380510100"
    private var policy = false
    private var landed = false
    func usePolicy(landed: Bool = false) { policy = true; self.landed = landed }
    private let squad = "e07479ba44a14fec48f6d659cd5d0d30fc4157a3ba6f0cb3cc62b69bca3b35d5eb56fd012443537700000000000000000000000000000000000000000000000000000000000000000200000000000100000000002000010000000000000000ff0200000039a03501e6d4d55185dd0d5fd847eb3b979bb72a334606a33771d81b63f4b01607f65c2861d474a7610c23fc20d73a2d52f356ddad1fbfb7b3b49572c1c0e9c80b06"
    private let stored = "a8faa264510ea2cf915ee17b66d49034efa32b49360e65a18c67f321bfb7d6111646dfda99b8c2d739a03501e6d4d55185dd0d5fd847eb3b979bb72a334606a33771d81b63f4b0160100000000002000ff00ff00000000010101030000001b567cc7a256f435acc1edee2913e988156e96d2f420326ea6577dc9154a7143c024914d850627542c5ab73b1166a1616fc602ca90dfe22ab22ce4eb23f869c7000000000000000000000000000000000000000000000000000000000000000001000000020200000000010c00000002000000010000000000200000000000"
    private let active = "1a5ebdbb74883521915ee17b66d49034efa32b49360e65a18c67f321bfb7d6111646dfda99b8c2d701000000000020000100f1536500000000ff000000000000000000000000"
    var confirmed = false
    var changed = false
    private var wrongNetwork = false
    private var expiredSite = false
    private(set) var methods: [String] = []
    private var paymentMember: String?
    private var changedSecond = false
    private(set) var mockBroadcasts: [String] = []

    func usePayments(member: String) { paymentMember = member }
    func changeSecondPayment() { changedSecond = true }

    func confirmStatus() { confirmed = true }
    func changeNetwork(_ wrong: Bool) { wrongNetwork = wrong }
    func expireSiteRequest() { expiredSite = true }
    func changeMembership() { changed = true }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let input = try StrictJSON.parse(body)
        let params = input["params"]?.arrayValue ?? []
        let method = input["method"]?.stringValue ?? ""
        methods.append(method)
        func reply(_ result: JSONValue) -> Data {
            StrictJSON.encodeData(.object([
                "jsonrpc": .string("2.0"), "id": input["id"] ?? .null, "result": result
            ]), sortedKeys: false)
        }
        func context(_ value: JSONValue) -> Data {
            reply(.object(["context": .object(["slot": .int(1_200)]), "value": value]))
        }
        func account(_ amount: UInt64, data: Data? = nil) -> JSONValue {
            .object([
                "lamports": .uint64(amount), "owner": .string(data == nil ? DecodePrograms.system : SquadsPda.programId),
                "executable": .bool(false), "data": .array([.string((data ?? Data()).base64EncodedString()), .string("base64")])
            ])
        }
        func rent(_ size: Int) -> UInt64 { UInt64(128 + size) * 6_960 }
        let wallet: UInt64 = 20_000_000
        let member = paymentMember ?? SendFixture.creator
        var squadBytes = try ByteCodec.hexDecode(squad)
        if paymentMember != nil { squadBytes.replaceSubrange(100..<132, with: try Base58.decodePublicKey(member)) }
        switch method {
        case "sendTransaction" where paymentMember != nil:
            // Simulate an ambiguous reply, without ever forwarding signed bytes.
            guard let packet = params.first?.stringValue else { throw VaultProposalError.simulation }
            mockBroadcasts.append(packet)
            return reply(.string(SendFixture.signature))
        case "isBlockhashValid":
            return context(.bool(params.first?.stringValue == SendFixture.hash && !expiredSite))
        case "getGenesisHash":
            return reply(.string(wrongNetwork ? "other" : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
        case "getProgramAccounts" where policy: return context(.array([]))
        case "getSignatureStatuses":
            let value: JSONValue = confirmed ? .object([
                "slot": .int(1_200), "err": .null, "confirmations": .int(1), "confirmationStatus": .string("confirmed")
            ]) : .null
            return context(.array([value]))
        case "getEpochInfo":
            return reply(.object([
                "absoluteSlot": .int(1_200), "blockHeight": .int(1_000), "epoch": .int(0),
                "slotIndex": .int(1_200), "slotsInEpoch": .int(432_000)
            ]))
        case "getLatestBlockhash":
            return context(.object(["blockhash": .string(SendFixture.hash), "lastValidBlockHeight": .int(1_150)]))
        case "getFeeForMessage": return context(.int(5_000))
        case "getMinimumBalanceForRentExemption":
            guard let size = params.first?.numberLexeme.flatMap(Int.init) else { throw VaultProposalError.rent }
            return reply(.uint64(rent(size)))
        case "getMultipleAccounts":
            var data = squadBytes
            data[78] = 0
            if changed { data[132] = 6 }
            let entries = params.first?.arrayValue ?? []
            let rows: [JSONValue] = try entries.map { key in
                switch key.stringValue {
                case SendFixture.tx where landed: return account(rent(90), data: try ByteCodec.hexDecode(config))
                case SendFixture.proposal where landed: return account(rent(70), data: try ByteCodec.hexDecode(active))
                case SendFixture.multisig: return account(9_000_000, data: data)
                case member: return account(wallet)
                case SendFixture.vault: return account(SendFixture.lamports)
                case SendFixture.recipient where paymentMember != nil: return account(890_880)
                case SendFixture.secondRecipient where paymentMember != nil: return account(890_880)
                default: return .null
                }
            }
            return context(.array(rows))
        case "simulateTransaction":
            let entries = params.last?["accounts"]?["addresses"]?.arrayValue ?? []
            var tx = try ByteCodec.hexDecode(policy ? config : stored)
            if paymentMember != nil {
                tx = try ByteCodec.decodeCanonicalBase64(SendFixture.storedPayments)
                tx.replaceSubrange(40..<72, with: try Base58.decodePublicKey(member))
            }
            let rows: [JSONValue] = try entries.map { key in
                switch key.stringValue {
                case member: return account(wallet - 5_000 - rent(tx.count) - rent(70))
                case SendFixture.tx: return account(rent(tx.count), data: tx)
                case SendFixture.proposal: return account(rent(70), data: try ByteCodec.hexDecode(active))
                case SendFixture.multisig: return account(9_000_000, data: squadBytes)
                case SendFixture.vault where paymentMember != nil: return account(SendFixture.lamports - 2_001_000_001)
                case SendFixture.recipient where paymentMember != nil: return account(890_881)
                case SendFixture.secondRecipient where paymentMember != nil:
                    return account(890_880 + 2_001_000_000 + (changedSecond ? 1 : 0))
                case SendFixture.vault: return account(SendFixture.lamports - SendFixture.amount)
                case SendFixture.recipient: return account(SendFixture.amount)
                default: return .null
                }
            }
            return context(.object(["err": .null, "logs": .array([]), "accounts": .array(rows)]))
        default: throw RpcError.protocolViolation("Unexpected RPC operation")
        }
    }
}

actor SendWallet: SignWallet {
    nonisolated let identity: SignWalletIdentity? = SignWalletIdentity(walletName: "Phantom", publicKey: SendFixture.creator)
    private(set) var calls: [UnsignedTransaction] = []
    private let decline: Bool

    init(decline: Bool = true) { self.decline = decline }

    func signTransaction(_ transaction: UnsignedTransaction) async throws -> SignWalletResult {
        calls.append(transaction)
        if decline { throw SignWalletError.declined }
        // Return an unsigned envelope to check that zero signatures cannot pass.
        return SignWalletResult(signedTransactionB64: transaction.wireB64, signature: SendFixture.signature)
    }
}

@MainActor
final class SendFlowTests: XCTestCase {
    private let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("send-tests-" + UUID().uuidString, isDirectory: true)

    private func prepare(
        rpc: SendRPC, wallet: SendWallet, journal: CreationJournal,
        current: @escaping @MainActor () -> Bool = { true }
    ) async -> ProposalCreationSession {
        let context = CreationEnvironment(
            scope: UUID(), multisig: SendFixture.multisig, mode: .wallet(.phantom, SendFixture.creator),
            settings: SendFixture.settings, transport: rpc
        )
        let session = ProposalCreationSession(
            intent: .imported(SendFixture.request, source: "https://example.test"),
            wallet: wallet, journal: journal, environment: { context }, isCurrent: current
        )
        session.foreground.update(true)
        await session.start()
        XCTAssertEqual(session.phase, .ready)
        return session
    }

    private func policySession(
        rpc: SendRPC, wallet: SendWallet, journal: CreationJournal, watch: Bool = false
    ) async throws -> ProposalCreationSession {
        await rpc.usePolicy()
        let client = try LiveChainComposition.makeRpcClient(settings: SendFixture.settings, transport: rpc)
        let group = try await GovernanceReader(rpc: client).read(multisig: SendFixture.multisig)
        let request = try ConfigProposalRequest(
            governance: group, creator: SendFixture.creator, change: .setTimeLock(86_400)
        )
        let context = CreationEnvironment(
            scope: UUID(), multisig: SendFixture.multisig,
            mode: watch ? .watch(SendFixture.creator) : .wallet(.phantom, SendFixture.creator),
            settings: SendFixture.settings, transport: rpc
        )
        let session = ProposalCreationSession(
            intent: .configuration(request), wallet: wallet, journal: journal, environment: { context }, isCurrent: { true }
        )
        session.foreground.update(true)
        await session.start()
        return session
    }

    private func swapSession(
        rpc: SendRPC, wallet: SendWallet, watch: Bool = false, current: Bool = true
    ) async throws -> ProposalCreationSession {
        let input = try SwapInput(
            multisig: SendFixture.multisig, vaultIndex: 0, sell: .usdc, buy: .sol, amount: "2", slippageBps: 50
        )
        let swaps = JupiterBuildClient(transport: SwapQuoteFixture(vault: input.vault))
        let quote = try await swaps.quote(input)
        XCTAssertEqual(quote.swap.minimum, 34_563_840)
        let request = SwapRequest(quote: quote, creator: SendFixture.creator)
        let context = CreationEnvironment(
            scope: UUID(), multisig: SendFixture.multisig,
            mode: watch ? .watch(SendFixture.creator) : .wallet(.phantom, SendFixture.creator),
            settings: SendFixture.settings, transport: rpc
        )
        let session = ProposalCreationSession(
            intent: .swap(request), wallet: wallet, journal: CreationJournal(directory: directory),
            environment: { context }, swaps: swaps, isCurrent: { current }
        )
        XCTAssertEqual(session.intent.multisig, SendFixture.multisig)
        XCTAssertEqual(session.intent.creator, SendFixture.creator)
        XCTAssertNil(session.intent.origin)
        session.foreground.update(true)
        await session.start()
        session.confirm()
        await session.task?.value
        return session
    }

    func testSwapRequiresLiveWalletCurrentSelectionAndVerifiedVenueBeforeHold() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let rpc = SendRPC()
        let wallet = SendWallet()
        let watch = try await swapSession(rpc: rpc, wallet: wallet, watch: true)
        let changed = try await swapSession(rpc: rpc, wallet: wallet, current: false)
        XCTAssertEqual(watch.phase, .failed(CreationError.stale.localizedDescription))
        XCTAssertEqual(changed.phase, watch.phase)
        let rejectedMethods = await rpc.methods
        XCTAssertTrue(rejectedMethods.isEmpty)
        let missing = try await swapSession(rpc: rpc, wallet: wallet)
        guard case .failed = missing.phase else { return XCTFail("No verified pool or ALT") }
        XCTAssertNil(missing.prepared)
        let methods = await rpc.methods
        let calls = await wallet.calls
        XCTAssertTrue(methods.contains("getMultipleAccounts"))
        XCTAssertFalse(methods.contains("sendTransaction"))
        XCTAssertTrue(calls.isEmpty)
    }

    func testSwapCannotReplaceAnUnresolvedProposalAfterRelaunch() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let journal = CreationJournal(directory: directory)
        let original = SendFixture.receipt()
        try journal.begin(original)
        let pending = try journal.attach(signature: SendFixture.signature, to: original)
        journal.release(pending)
        let rpc = SendRPC()
        let wallet = SendWallet()
        let session = try await swapSession(rpc: rpc, wallet: wallet)
        XCTAssertEqual(session.phase, .failed(CreationError.conflict.localizedDescription))
        XCTAssertEqual(try journal.load(multisig: pending.multisig, creator: pending.creator), pending)
        let methods = await rpc.methods
        let calls = await wallet.calls
        XCTAssertTrue(methods.isEmpty)
        XCTAssertTrue(calls.isEmpty)
    }

    func testWatchOnlyAndChangedMembershipCannotSignConfiguration() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let wallet = SendWallet()
        let rpc = SendRPC()
        let journal = CreationJournal(directory: directory)
        let watch = try await policySession(rpc: rpc, wallet: wallet, journal: journal, watch: true)
        guard case .failed = watch.phase else { return XCTFail("Expected passive watch mode") }
        watch.confirm()
        let before = await rpc.methods
        XCTAssertFalse(before.contains("simulateTransaction"))
        let ready = try await policySession(rpc: rpc, wallet: wallet, journal: journal)
        XCTAssertEqual(ready.phase, .ready)
        await rpc.changeMembership()
        ready.confirm()
        await ready.task?.value
        guard case .failed = ready.phase else { return XCTFail("Expected changed authority") }
        let calls = await wallet.calls
        XCTAssertTrue(calls.isEmpty)
        XCTAssertNil(try journal.load(multisig: SendFixture.multisig, creator: SendFixture.creator))
    }

    func testConfigurationDeclineUsesOneGuardedHandoffAndNoVote() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let wallet = SendWallet()
        let rpc = SendRPC()
        let journal = CreationJournal(directory: directory)
        let session = try await policySession(rpc: rpc, wallet: wallet, journal: journal)
        XCTAssertEqual(session.phase, .ready)
        session.foreground.update(false)
        session.confirm()
        XCTAssertNil(session.task)
        session.foreground.update(true)
        session.confirm()
        session.confirm()
        await session.task?.value
        let calls = await wallet.calls
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(calls.first?.squadsInstructions, ["config_transaction_create", "proposal_create"])
        XCTAssertEqual(session.phase, .cancelled)
        let methods = await rpc.methods
        XCTAssertFalse(methods.contains("sendTransaction"))
        XCTAssertNil(try journal.load(multisig: SendFixture.multisig, creator: SendFixture.creator))
    }

    func testPersistedPolicyMustMatchFinalizedSignatureAndBothAccounts() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let rpc = SendRPC()
        let journal = CreationJournal(directory: directory)
        let session = try await policySession(rpc: rpc, wallet: SendWallet(), journal: journal)
        let prepared = try XCTUnwrap(session.prepared)
        let entry = try CreationReceipt.make(prepared)
        XCTAssertEqual(entry.kind, .configuration)
        XCTAssertNil(entry.vaultIndex)
        try journal.begin(entry)
        let pending = try journal.attach(signature: SendFixture.signature, to: entry)
        journal.release(pending)
        let restored = CreationJournal(directory: directory)
        let saved = try XCTUnwrap(restored.load(multisig: entry.multisig, creator: entry.creator))
        XCTAssertEqual(saved, pending)
        XCTAssertThrowsError(try restored.begin(SendFixture.receipt()))
        await rpc.usePolicy(landed: true)
        let client = try LiveChainComposition.makeRpcClient(settings: SendFixture.settings, transport: rpc)
        let resolver = CreationStatus(rpc: client)
        for status: Commitment in [.confirmed, .finalized] {
            let observation = RpcSignatureStatus(
                signature: SendFixture.signature, slot: 1_200, confirmationStatus: status, err: nil
            )
            let result = try await resolver.resolve(
                .staleAsymmetric(observedStatus: observation, primaryBlockHeight: 1_160, secondaryBlockHeight: 1_161),
                entry: saved
            )
            XCTAssertEqual(result, status == .finalized ? .confirmed : .pending)
        }
        let methods = await rpc.methods
        XCTAssertFalse(methods.contains("sendTransaction"))
    }

    func testProposalDeclineOpensExactlyOneWalletAndDoesNotSubmit() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let wallet = SendWallet()
        let rpc = SendRPC()
        let journal = CreationJournal(directory: directory)
        let session = await prepare(rpc: rpc, wallet: wallet, journal: journal)
        let before = await wallet.calls
        XCTAssertTrue(before.isEmpty)
        session.confirm()
        session.confirm()
        await session.task?.value
        let calls = await wallet.calls
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(calls.first, session.review?.transaction)
        XCTAssertEqual(session.phase, .cancelled)
        let methods = await rpc.methods
        XCTAssertFalse(methods.contains("sendTransaction"))
        XCTAssertNil(try journal.load(multisig: SendFixture.multisig, creator: SendFixture.creator))
    }

    func testZeroSignatureCannotBroadcastOrBlockFreshReview() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let rpc = SendRPC()
        let journal = CreationJournal(directory: directory)
        let session = await prepare(rpc: rpc, wallet: SendWallet(decline: false), journal: journal)
        session.confirm()
        await session.task?.value
        guard case .failed = session.phase else { return XCTFail("Expected invalid signature") }
        let methods = await rpc.methods
        XCTAssertFalse(methods.contains("sendTransaction"))
        XCTAssertNil(try journal.load(multisig: SendFixture.multisig, creator: SendFixture.creator))
    }

    func testStaleBrowserNavigationAndLostPermissionStopBeforeHandoff() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let rpc = SendRPC()
        let wallet = SendWallet()
        let journal = CreationJournal(directory: directory)
        var current = true
        let stale = await prepare(rpc: rpc, wallet: wallet, journal: journal, current: { current })
        current = false
        stale.confirm()
        await stale.task?.value
        guard case .failed = stale.phase else { return XCTFail("Expected stale page") }
        let removed = await prepare(rpc: rpc, wallet: wallet, journal: journal)
        await rpc.changeMembership()
        removed.confirm()
        await removed.task?.value
        guard case .failed = removed.phase else { return XCTFail("Expected changed membership") }
        let calls = await wallet.calls
        XCTAssertTrue(calls.isEmpty)
    }

    func testProviderSwitchBeforeHoldPreventsWalletAndBroadcast() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let rpc = SendRPC()
        let wallet = SendWallet()
        let journal = CreationJournal(directory: directory)
        let session = await prepare(rpc: rpc, wallet: wallet, journal: journal)
        await rpc.changeNetwork(true)
        session.confirm()
        await session.task?.value
        guard case .failed(let detail) = session.phase else { return XCTFail("Expected mainnet requirement") }
        XCTAssertTrue(detail.contains("mainnet"))
        let calls = await wallet.calls
        let methods = await rpc.methods
        XCTAssertTrue(calls.isEmpty)
        XCTAssertFalse(methods.contains("sendTransaction"))
        XCTAssertNil(try journal.load(multisig: SendFixture.multisig, creator: SendFixture.creator))
    }

    func testStatusOnlyReloadPreservesAmbiguousSubmissionThenClearsOnBothConfirmations() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let journal = CreationJournal(directory: directory)
        let entry = SendFixture.receipt()
        try journal.begin(entry)
        XCTAssertThrowsError(try journal.begin(SendFixture.receipt()))
        let pending = try journal.attach(signature: SendFixture.signature, to: entry)
        XCTAssertThrowsError(try journal.clear(entry))
        journal.release(pending)
        let reloaded = CreationJournal(directory: directory)
        let tracker = PendingCreationTracker(journal: reloaded)
        let rpc = SendRPC()
        await tracker.refresh(multisig: entry.multisig, creator: entry.creator, settings: SendFixture.settings, transport: rpc)
        XCTAssertTrue(tracker.blocked)
        XCTAssertEqual(tracker.entry, pending)
        await rpc.confirmStatus()
        await rpc.changeNetwork(true)
        await tracker.refresh(multisig: entry.multisig, creator: entry.creator, settings: SendFixture.settings, transport: rpc)
        XCTAssertTrue(tracker.blocked)
        XCTAssertEqual(try reloaded.load(multisig: entry.multisig, creator: entry.creator), pending)
        await rpc.changeNetwork(false)
        await tracker.refresh(multisig: entry.multisig, creator: entry.creator, settings: SendFixture.settings, transport: rpc)
        XCTAssertFalse(tracker.blocked)
        XCTAssertEqual(tracker.confirmed, pending)
        XCTAssertNil(try reloaded.load(multisig: entry.multisig, creator: entry.creator))
        let methods = await rpc.methods
        XCTAssertTrue(Set(methods).isSubset(of: ["getGenesisHash", "getSignatureStatuses", "getEpochInfo"]))
    }

    func testPartialHandoffAndCorruptJournalFailClosed() async throws {
        defer { try? FileManager.default.removeItem(at: directory) }
        let journal = CreationJournal(directory: directory)
        let entry = SendFixture.receipt()
        try journal.begin(entry)
        let resumed = CreationJournal(directory: directory)
        let tracker = PendingCreationTracker(journal: resumed)
        let rpc = SendRPC()
        await tracker.refresh(multisig: entry.multisig, creator: entry.creator, settings: SendFixture.settings, transport: rpc)
        XCTAssertEqual(tracker.message, CreationError.interrupted.localizedDescription)
        XCTAssertNil(try resumed.load(multisig: entry.multisig, creator: entry.creator))
        try resumed.begin(entry)
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        let file = try XCTUnwrap(files.first(where: { $0.pathExtension == "json" }))
        let corrupt = Data([0xFF])
        try corrupt.write(to: file)
        XCTAssertThrowsError(try resumed.begin(SendFixture.receipt()))
        XCTAssertEqual(try Data(contentsOf: file), corrupt)
        let methods = await rpc.methods
        XCTAssertTrue(methods.isEmpty)
    }

    func testForegroundGatePausesUntilUnlockAndCancellationReleasesWaiters() async throws {
        let gate = CreationForeground()
        let unlocked = Task { try await gate.wait() }
        await Task.yield()
        XCTAssertFalse(gate.allowed)
        gate.update(true)
        try await unlocked.value
        gate.update(false)
        let cancelled = Task { try await gate.wait() }
        await Task.yield()
        gate.cancel()
        do {
            try await cancelled.value
            XCTFail("Closing the sheet must invalidate wallet continuation")
        } catch is CancellationError {}
    }

    func testOriginPrecisionAndInputBoundaries() throws {
        for text in ["http://example.test", "https://user@example.test", "https://example.test/font",
                     "https://example.test?pay=1", "https://example.test#pay", "example.test\u{202E}"] {
            XCTAssertNil(CreationIntent.imported(SendFixture.request, source: text).origin)
        }
        XCTAssertEqual(CreationIntent.imported(SendFixture.request, source: "EXAMPLE.test").origin, "https://example.test")
        XCTAssertEqual(SendAmount.fraction(of: .max, percent: 100), .max)
        XCTAssertEqual(SendAmount.fraction(of: .max, percent: 50), UInt64.max / 2)
        XCTAssertEqual(SendAmount.fraction(of: 3, percent: 25), 0)
        XCTAssertEqual(SendAmount.canonical("1,25", separator: ","), "1.25")
        XCTAssertThrowsError(try SendSelection.parse(vault: "256", mint: "SOL"))
        XCTAssertThrowsError(try SendSelection.parse(vault: "0", mint: "USDC"))
        XCTAssertEqual(try SendSelection.parse(vault: "255", mint: "SOL").vaultIndex, 255)
    }
}
