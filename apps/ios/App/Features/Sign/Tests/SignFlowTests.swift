import ChainCore
@testable import OpenSquadron
import XCTest

// MARK: - Test Doubles (Fake Wallet & Two-Endpoint In-Memory Chain)

private actor FakeSignWallet: SignWallet {
    enum Behavior: Sendable {
        case approve(tamperMessage: Bool = false)
        case decline
        case fail(String)
        case slowApprove(delayNs: UInt64)
    }

    nonisolated let identity: SignWalletIdentity?
    private var behavior: Behavior
    private(set) var receivedTransactions: [UnsignedTransaction] = []
    private(set) var maxConcurrentCalls = 0
    private var activeCalls = 0

    init(identity: SignWalletIdentity?, behavior: Behavior = .approve()) {
        self.identity = identity
        self.behavior = behavior
    }

    func setBehavior(_ next: Behavior) {
        behavior = next
    }

    func signTransaction(_ transaction: UnsignedTransaction) async throws -> SignWalletResult {
        guard let identity else { throw SignWalletError.notConnected }
        activeCalls += 1
        maxConcurrentCalls = max(maxConcurrentCalls, activeCalls)
        defer { activeCalls -= 1 }

        receivedTransactions.append(transaction)
        if transaction.byteLength > identity.maxDeeplinkBytes {
            throw SignWalletError.payloadTooLarge(byteLength: transaction.byteLength, limit: identity.maxDeeplinkBytes)
        }

        switch behavior {
        case .decline:
            throw SignWalletError.declined
        case .fail(let msg):
            throw SignWalletError.failed(msg)
        case .slowApprove(let delayNs):
            try await Task.sleep(nanoseconds: delayNs)
            return try Self.makeSignedResult(for: transaction, tamperMessage: false, seedByte: UInt8(receivedTransactions.count))
        case .approve(let tamperMessage):
            return try Self.makeSignedResult(for: transaction, tamperMessage: tamperMessage, seedByte: UInt8(receivedTransactions.count))
        }
    }

    private static func makeSignedResult(
        for tx: UnsignedTransaction,
        tamperMessage: Bool,
        seedByte: UInt8
    ) throws -> SignWalletResult {
        var wire = try ByteCodec.hexDecode(tx.wireHex)
        let sigCount = max(1, tx.requiredSigners.count)
        let sigStart = 1
        var fakeSig = Data(repeating: max(1, seedByte), count: 64)
        fakeSig[0] = 0x2a
        fakeSig[63] = seedByte &+ 1
        wire.replaceSubrange(sigStart..<(sigStart + 64), with: fakeSig)
        if tamperMessage, wire.count > sigStart + sigCount * 64 {
            wire[wire.count - 1] ^= 0xff
        }
        let sigBase58 = Base58.encode(fakeSig)
        return SignWalletResult(signedTransactionB64: wire.base64EncodedString(), signature: sigBase58)
    }
}

/// Pure Borsh encoder matching Squads v4 account layouts for offline unit tests.
private enum SquadsBorshBuilder {
    static let multisigDisc = Data([0xe0, 0x74, 0x79, 0xba, 0x44, 0xa1, 0x4f, 0xec])
    static let proposalDisc = Data([0x1a, 0x5e, 0xbd, 0xbb, 0x74, 0x88, 0x35, 0x21])
    static let vaultTxDisc = Data([0xa8, 0xfa, 0xa2, 0x64, 0x51, 0x0e, 0xa2, 0xcf])

    static func encodeMultisig(
        createKey: String,
        threshold: UInt16,
        timeLock: UInt32,
        transactionIndex: UInt64,
        staleTransactionIndex: UInt64,
        bump: UInt8,
        members: [(key: String, mask: UInt8)]
    ) throws -> Data {
        var out = multisigDisc
        out.append(try Base58.decodePublicKey(createKey))
        out.append(Data(repeating: 0, count: 32)) // autonomous configAuthority (system program)
        appendU16LE(&out, threshold)
        appendU32LE(&out, timeLock)
        appendU64LE(&out, transactionIndex)
        appendU64LE(&out, staleTransactionIndex)
        out.append(0) // rentCollector = None
        out.append(bump)
        appendU32LE(&out, UInt32(members.count))
        for member in members {
            out.append(try Base58.decodePublicKey(member.key))
            out.append(member.mask)
        }
        return out
    }

    enum ProposalStatusTag: UInt8 {
        case draft = 0
        case active = 1
        case rejected = 2
        case approved = 3
        case executing = 4
        case executed = 5
        case cancelled = 6
    }

    static func encodeProposal(
        multisig: String,
        transactionIndex: UInt64,
        status: ProposalStatusTag,
        timestamp: Int64,
        bump: UInt8,
        approved: [String],
        rejected: [String],
        cancelled: [String]
    ) throws -> Data {
        var out = proposalDisc
        out.append(try Base58.decodePublicKey(multisig))
        appendU64LE(&out, transactionIndex)
        out.append(status.rawValue)
        if status != .executing {
            appendI64LE(&out, timestamp)
        }
        out.append(bump)
        appendU32LE(&out, UInt32(approved.count))
        for key in approved { out.append(try Base58.decodePublicKey(key)) }
        appendU32LE(&out, UInt32(rejected.count))
        for key in rejected { out.append(try Base58.decodePublicKey(key)) }
        appendU32LE(&out, UInt32(cancelled.count))
        for key in cancelled { out.append(try Base58.decodePublicKey(key)) }
        return out
    }

    struct RawIx {
        let programIdIndex: UInt8
        let accountIndexes: [UInt8]
        let data: [UInt8]
    }

    static func encodeVaultTransaction(
        multisig: String,
        creator: String,
        index: UInt64,
        bump: UInt8,
        vaultIndex: UInt8,
        vaultBump: UInt8,
        numSigners: UInt8,
        numWritableSigners: UInt8,
        numWritableNonSigners: UInt8,
        accountKeys: [String],
        instructions: [RawIx]
    ) throws -> Data {
        var out = vaultTxDisc
        out.append(try Base58.decodePublicKey(multisig))
        out.append(try Base58.decodePublicKey(creator))
        appendU64LE(&out, index)
        out.append(bump)
        out.append(vaultIndex)
        out.append(vaultBump)
        appendU32LE(&out, 0) // ephemeralSignerBumps empty
        out.append(numSigners)
        out.append(numWritableSigners)
        out.append(numWritableNonSigners)
        appendU32LE(&out, UInt32(accountKeys.count))
        for key in accountKeys { out.append(try Base58.decodePublicKey(key)) }
        appendU32LE(&out, UInt32(instructions.count))
        for ix in instructions {
            out.append(ix.programIdIndex)
            appendU32LE(&out, UInt32(ix.accountIndexes.count))
            out.append(contentsOf: ix.accountIndexes)
            appendU32LE(&out, UInt32(ix.data.count))
            out.append(contentsOf: ix.data)
        }
        appendU32LE(&out, 0) // addressTableLookups empty
        return out
    }

    static func encodeClockSysvar(unixTimestamp: Int64, slot: UInt64 = 700) -> Data {
        var out = Data()
        appendU64LE(&out, slot)
        appendI64LE(&out, unixTimestamp - 1000)
        appendU64LE(&out, 500)
        appendU64LE(&out, 501)
        appendI64LE(&out, unixTimestamp)
        return out
    }

    private static func appendU16LE(_ data: inout Data, _ v: UInt16) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func appendU32LE(_ data: inout Data, _ v: UInt32) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func appendU64LE(_ data: inout Data, _ v: UInt64) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    private static func appendI64LE(_ data: inout Data, _ v: Int64) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
}

/// Stateful two-endpoint stub RPC transport backed by real Squads v4 account bytes.
private final class TwoEndpointChainStub: RpcTransport, @unchecked Sendable {
    private let lock = NSLock()
    let primaryEndpoint = "https://rpc.primary.example/rpc"
    let secondaryEndpoint = "https://rpc.secondary.test/rpc"

    let createKey: String
    let multisigPda: String
    let multisigBump: UInt8
    let vaultPda: String
    let vaultBump: UInt8
    let txPda: String
    let txBump: UInt8
    let propPda: String
    let propBump: UInt8
    let memberA: String
    let memberB: String
    let recipient: String
    let txIndex: UInt64 = 3
    let timeLockSec: UInt32
    let recentBlockhash: String

    private var status: SquadsBorshBuilder.ProposalStatusTag
    private var statusTimestamp: Int64
    private var approved: [String]
    private var rejected: [String]
    private var cancelled: [String]
    private var clockTimestamp: Int64
    private var vaultTxData: Data
    private var corruptSecondaryTx = false
    private var simulateError: String? = nil
    private var sentTransactions: [(sig: String, txB64: String)] = []

    init(
        timeLockSec: UInt32 = 600,
        initialStatus: SquadsBorshBuilder.ProposalStatusTag = .active,
        initialApproved: [String]? = nil,
        initialClockTimestamp: Int64 = 1_700_000_000,
        customVaultTxBuilder: ((_ multisig: String, _ creator: String, _ vault: String, _ txIndex: UInt64, _ txBump: UInt8, _ vaultBump: UInt8) throws -> Data)? = nil
    ) throws {
        self.createKey = Base58.encode(Data(repeating: 0x11, count: 32))
        self.memberA = Base58.encode(Data(repeating: 0x22, count: 32))
        self.memberB = Base58.encode(Data(repeating: 0x33, count: 32))
        self.recipient = Base58.encode(Data(repeating: 0x44, count: 32))
        self.recentBlockhash = Base58.encode(Data(repeating: 0x55, count: 32))
        self.timeLockSec = timeLockSec

        let msDerived = try SquadsPda.multisig(createKey: createKey)
        self.multisigPda = msDerived.address
        self.multisigBump = msDerived.bump

        let vaultDerived = try SquadsPda.vault(multisig: multisigPda, index: 0)
        self.vaultPda = vaultDerived.address
        self.vaultBump = vaultDerived.bump

        let txDerived = try SquadsPda.transaction(multisig: multisigPda, index: String(txIndex))
        self.txPda = txDerived.address
        self.txBump = txDerived.bump

        let propDerived = try SquadsPda.proposal(multisig: multisigPda, index: String(txIndex))
        self.propPda = propDerived.address
        self.propBump = propDerived.bump

        self.status = initialStatus
        self.statusTimestamp = initialClockTimestamp
        self.approved = initialApproved ?? [memberA]
        self.rejected = []
        self.cancelled = []
        self.clockTimestamp = initialClockTimestamp

        if let customVaultTxBuilder {
            self.vaultTxData = try customVaultTxBuilder(multisigPda, memberA, vaultPda, txIndex, txBump, vaultBump)
        } else {
            // Default: clean 1 SOL System transfer from vault 0 to recipient.
            var transferData: [UInt8] = [2, 0, 0, 0] // System Transfer tag = 2
            var lamports = UInt64(1_000_000_000).littleEndian
            withUnsafeBytes(of: &lamports) { transferData.append(contentsOf: $0) }
            self.vaultTxData = try SquadsBorshBuilder.encodeVaultTransaction(
                multisig: multisigPda,
                creator: memberA,
                index: txIndex,
                bump: txBump,
                vaultIndex: 0,
                vaultBump: vaultBump,
                numSigners: 1,
                numWritableSigners: 1,
                numWritableNonSigners: 1,
                accountKeys: [vaultPda, recipient, DecodePrograms.system],
                instructions: [SquadsBorshBuilder.RawIx(programIdIndex: 2, accountIndexes: [0, 1], data: transferData)]
            )
        }
    }

    func setClock(_ unixSec: Int64) {
        lock.withLock { clockTimestamp = unixSec }
    }

    func setCorruptSecondary(_ corrupt: Bool) {
        lock.withLock { corruptSecondaryTx = corrupt }
    }

    func setSimulateError(_ err: String?) {
        lock.withLock { simulateError = err }
    }

    func currentProposalSnapshot() -> (status: SquadsBorshBuilder.ProposalStatusTag, approved: [String], rejected: [String], cancelled: [String], sentCount: Int) {
        lock.withLock { (status, approved, rejected, cancelled, sentTransactions.count) }
    }

    func makeRpcClient() throws -> SolanaRpcClient {
        try SolanaRpcClient(
            endpoint: primaryEndpoint,
            verificationEndpoint: secondaryEndpoint,
            transport: self
        )
    }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let parsed = try StrictJSON.parse(body)
        let id = parsed["id"] ?? .null
        let method = parsed["method"]?.stringValue ?? ""
        let isSecondary = endpoint.host == "rpc.secondary.test"

        return try lock.withLock {
            switch method {
            case "getMultipleAccounts":
                let keys = parsed["params"]?.arrayValue?.first?.arrayValue?.compactMap(\.stringValue) ?? []
                let accounts = try accountMap(isSecondary: isSecondary)
                let rows: [JSONValue] = keys.map { key in
                    guard let entry = accounts[key] else { return .null }
                    return .object([
                        "data": .array([.string(entry.data.base64EncodedString()), .string("base64")]),
                        "owner": .string(entry.owner),
                        "lamports": .number("2000000"),
                        "executable": .bool(false),
                        "rentEpoch": .number("0"),
                    ])
                }
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .number("700")]),
                        "value": .array(rows),
                    ]),
                ]), sortedKeys: false)

            case "getLatestBlockhash":
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .number("700")]),
                        "value": .object([
                            "blockhash": .string(recentBlockhash),
                            "lastValidBlockHeight": .number("999999"),
                        ]),
                    ]),
                ]), sortedKeys: false)

            case "simulateTransaction":
                let errVal: JSONValue = simulateError.map { .string($0) } ?? .null
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .number("701")]),
                        "value": .object([
                            "err": errVal,
                            "logs": .array([.string("Program SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf success")]),
                            "unitsConsumed": .number("42000"),
                        ]),
                    ]),
                ]), sortedKeys: false)

            case "sendTransaction":
                guard let txB64 = parsed["params"]?.arrayValue?.first?.stringValue else {
                    throw RpcError.protocolViolation("Missing txB64")
                }
                let raw = try ByteCodec.decodeCanonicalBase64(txB64)
                let sigBytes = raw.subdata(in: 1..<65)
                let sig = Base58.encode(sigBytes)
                sentTransactions.append((sig, txB64))
                applyOnChainMutation(signedTxBytes: raw)
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .string(sig),
                ]), sortedKeys: false)

            case "getSignatureStatuses":
                let sigs = parsed["params"]?.arrayValue?.first?.arrayValue?.compactMap(\.stringValue) ?? []
                let rows: [JSONValue] = sigs.map { sig in
                    guard sentTransactions.contains(where: { $0.sig == sig }) else { return .null }
                    return .object([
                        "slot": .number("702"),
                        "confirmations": .number("1"),
                        "err": .null,
                        "confirmationStatus": .string("confirmed"),
                    ])
                }
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .number("702")]),
                        "value": .array(rows),
                    ]),
                ]), sortedKeys: false)

            default:
                throw RpcError.protocolViolation("Unexpected RPC method: \(method)")
            }
        }
    }

    private func accountMap(isSecondary: Bool) throws -> [String: (owner: String, data: Data)] {
        let msData = try SquadsBorshBuilder.encodeMultisig(
            createKey: createKey,
            threshold: 2,
            timeLock: timeLockSec,
            transactionIndex: txIndex,
            staleTransactionIndex: 0,
            bump: multisigBump,
            members: [(memberA, 7), (memberB, 7)]
        )
        let propData = try SquadsBorshBuilder.encodeProposal(
            multisig: multisigPda,
            transactionIndex: txIndex,
            status: status,
            timestamp: statusTimestamp,
            bump: propBump,
            approved: approved,
            rejected: rejected,
            cancelled: cancelled
        )
        var vtData = vaultTxData
        if isSecondary && corruptSecondaryTx && !vtData.isEmpty {
            vtData[vtData.count - 1] ^= 0xff
        }
        let clockData = SquadsBorshBuilder.encodeClockSysvar(unixTimestamp: clockTimestamp)
        return [
            multisigPda: (SquadsPda.programId, msData),
            propPda: (SquadsPda.programId, propData),
            txPda: (SquadsPda.programId, vtData),
            ApproverFlow.clockSysvarAddress: (ApproverFlow.sysvarProgramId, clockData),
        ]
    }

    /// Inspects the Squads instruction discriminator inside the signed wire tx to advance stub chain state.
    private func applyOnChainMutation(signedTxBytes: Data) {
        let approveDisc = Data([0x90, 0x25, 0xa4, 0x88, 0xbc, 0xd8, 0x2a, 0xf8])
        let rejectDisc = Data([0xf3, 0x3e, 0x86, 0x9c, 0xe6, 0x6a, 0xf6, 0x87])
        let cancelV2Disc = Data([0xcd, 0x29, 0xc2, 0x3d, 0xdc, 0x8b, 0x10, 0xf7])
        let executeDisc = Data([0xc2, 0x08, 0xa1, 0x57, 0x99, 0xa4, 0x19, 0xab])

        if signedTxBytes.range(of: approveDisc) != nil {
            if !approved.contains(memberB) { approved.append(memberB) }
            if approved.count >= 2 {
                status = .approved
                statusTimestamp = clockTimestamp
            }
        } else if signedTxBytes.range(of: rejectDisc) != nil {
            if !rejected.contains(memberB) { rejected.append(memberB) }
            status = .rejected
            statusTimestamp = clockTimestamp
        } else if signedTxBytes.range(of: cancelV2Disc) != nil {
            if !cancelled.contains(memberB) { cancelled.append(memberB) }
            status = .cancelled
            statusTimestamp = clockTimestamp
        } else if signedTxBytes.range(of: executeDisc) != nil {
            status = .executed
            statusTimestamp = clockTimestamp
        }
    }
}

// MARK: - Fake-Wallet Sign Flow Tests (Acceptance Cases 1-3 + Invariants)

final class SignFlowTests: XCTestCase {
    /// Acceptance Case 1: Approve, enforce the time lock, then execute after the time lock with
    /// the real execute simulation gate and one transaction per wallet session.
    @MainActor
    func testApproveThenExecuteAfterTimeLock() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 600, initialClockTimestamp: 1_700_000_000)
        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let wallet = FakeSignWallet(identity: SignWalletIdentity(walletName: "Phantom", publicKey: chain.memberB))

        // Step 1: Approve
        let approveController = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_000_000 }
        )
        await approveController.load()
        guard case .ready(let approveRead, _, let execChecked, _) = approveController.phase else {
            return XCTFail("Expected ready phase for approve, got \(approveController.phase)")
        }
        XCTAssertFalse(execChecked)
        XCTAssertEqual(approveRead.actions.count, 1)
        XCTAssertEqual(SignRules.summary(of: approveRead.actions), "Send 1 SOL to \(KitTime.shortKey(chain.recipient).replacingOccurrences(of: "…", with: "..."))")
        XCTAssertTrue(approveController.canConfirmHold)

        await approveController.confirmHold()
        guard case .done(_, let afterApprove, let approveSig, _) = approveController.phase else {
            return XCTFail("Expected done phase after approve, got \(approveController.phase)")
        }
        XCTAssertFalse(approveSig.isEmpty)
        XCTAssertEqual(afterApprove?.status, .approved)
        XCTAssertEqual(afterApprove?.approved.count, 2)

        // Step 2: Before the 600 s time lock expires, execute stays locked and never opens the wallet.
        chain.setClock(1_700_000_300)
        let lockedController = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .execute,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_300_000 }
        )
        await lockedController.load()
        guard case .blocked(_, .locked) = lockedController.phase else {
            return XCTFail("Expected locked block before time lock releases, got \(lockedController.phase)")
        }
        XCTAssertFalse(lockedController.canConfirmHold)
        await lockedController.confirmHold()
        let txCountWhileLocked = await wallet.receivedTransactions.count
        XCTAssertEqual(txCountWhileLocked, 1, "Wallet must not be called while time lock is active")

        // Step 3: After the time lock expires, execute simulation passes and unlocks hold-to-confirm.
        chain.setClock(1_700_000_700)
        let executeController = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .execute,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_700_000 }
        )
        await executeController.load()
        guard case .ready(_, _, let executeChecked, _) = executeController.phase else {
            return XCTFail("Expected ready phase for execute after time lock, got \(executeController.phase)")
        }
        XCTAssertTrue(executeChecked, "Execute must pass simulation gate before hold unlocks")
        XCTAssertTrue(executeController.canConfirmHold)

        await executeController.confirmHold()
        guard case .done(_, let afterExecute, let execSig, _) = executeController.phase else {
            return XCTFail("Expected done phase after execute, got \(executeController.phase)")
        }
        XCTAssertFalse(execSig.isEmpty)
        XCTAssertEqual(afterExecute?.status, .executed)

        let totalSigned = await wallet.receivedTransactions.count
        let maxConcurrent = await wallet.maxConcurrentCalls
        XCTAssertEqual(totalSigned, 2, "Approve and execute each run one transaction in their own session")
        XCTAssertEqual(maxConcurrent, 1, "Strictly one transaction per wallet session")
    }

    /// Acceptance Case 2: A wallet decline leaves the proposal completely unchanged and sends nothing.
    @MainActor
    func testWalletDeclineLeavesProposalUnchanged() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 600)
        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let wallet = FakeSignWallet(
            identity: SignWalletIdentity(walletName: "Phantom", publicKey: chain.memberB),
            behavior: .decline
        )

        let before = chain.currentProposalSnapshot()
        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_000_000 }
        )
        await controller.load()
        XCTAssertTrue(controller.canConfirmHold)

        await controller.confirmHold()
        guard case .failed(_, let word, let message, let sig) = controller.phase else {
            return XCTFail("Expected failed phase on wallet decline, got \(controller.phase)")
        }
        XCTAssertEqual(word, "Not sent")
        XCTAssertEqual(message, "The wallet closed before signing.")
        XCTAssertNil(sig)

        let after = chain.currentProposalSnapshot()
        XCTAssertEqual(after.status, before.status)
        XCTAssertEqual(after.approved, before.approved)
        XCTAssertEqual(after.rejected, before.rejected)
        XCTAssertEqual(after.cancelled, before.cancelled)
        XCTAssertEqual(after.sentCount, 0, "Decline must never broadcast a transaction")
    }

    /// Acceptance Case 3: An endpoint mismatch keeps hold-to-confirm locked and cannot be acknowledged.
    @MainActor
    func testEndpointMismatchKeepsHoldLocked() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 600)
        chain.setCorruptSecondary(true)
        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let wallet = FakeSignWallet(identity: SignWalletIdentity(walletName: "Phantom", publicKey: chain.memberB))

        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_000_000 }
        )
        await controller.load()
        guard case .blocked(let read, .endpoints) = controller.phase else {
            return XCTFail("Expected endpoint mismatch block, got \(controller.phase)")
        }
        XCTAssertNil(read, "Unverified account bytes must never be surfaced after mismatch")
        XCTAssertFalse(controller.canConfirmHold)

        // Attempting to acknowledge or confirm must keep hold locked and never reach the wallet.
        controller.acknowledged = true
        XCTAssertFalse(controller.canConfirmHold)
        await controller.confirmHold()

        let walletCalls = await wallet.receivedTransactions.count
        XCTAssertEqual(walletCalls, 0)
        XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
    }

    /// Execute simulation failure is a non-acknowledgeable gate that prevents signing.
    @MainActor
    func testExecuteSimulationFailureGatesExecute() async throws {
        let chain = try TwoEndpointChainStub(
            timeLockSec: 600,
            initialStatus: .approved,
            initialApproved: [Base58.encode(Data(repeating: 0x22, count: 32)), Base58.encode(Data(repeating: 0x33, count: 32))],
            initialClockTimestamp: 1_700_000_000
        )
        chain.setClock(1_700_000_700)
        chain.setSimulateError("InsufficientFunds")

        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_700_000 })
        let wallet = FakeSignWallet(identity: SignWalletIdentity(walletName: "Solflare", publicKey: chain.memberB))

        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .execute,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_700_000 }
        )
        await controller.load()
        guard case .blocked(_, .executeCheck(let detail)) = controller.phase else {
            return XCTFail("Expected executeCheck block, got \(controller.phase)")
        }
        XCTAssertNotNil(detail)
        XCTAssertFalse(controller.canConfirmHold)
        controller.acknowledged = true
        XCTAssertFalse(controller.canConfirmHold)
        await controller.confirmHold()
        let walletCalls = await wallet.receivedTransactions.count
        XCTAssertEqual(walletCalls, 0)
    }

    /// Decoder warnings (durable nonce, unknown program, authority change) must be acknowledged
    /// before hold-to-confirm unlocks.
    @MainActor
    func testDecoderWarningsRequireAcknowledgementBeforeHoldUnlocks() async throws {
        let unknownProgram = Base58.encode(Data(repeating: 0x77, count: 32))
        let targetAccount = Base58.encode(Data(repeating: 0x88, count: 32))
        let newAuthority = Base58.encode(Data(repeating: 0x99, count: 32))

        let warningCases: [(name: String, expectedCode: RiskCode, builder: (String, String, String, UInt64, UInt8, UInt8) throws -> Data)] = [
            (
                "nonce_use",
                .NONCE_USE,
                { multisig, creator, vault, txIndex, txBump, vaultBump in
                    // System Program AdvanceNonceAccount = u32 LE 4
                    try SquadsBorshBuilder.encodeVaultTransaction(
                        multisig: multisig, creator: creator, index: txIndex, bump: txBump,
                        vaultIndex: 0, vaultBump: vaultBump,
                        numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 1,
                        accountKeys: [vault, targetAccount, DecodePrograms.system],
                        instructions: [SquadsBorshBuilder.RawIx(programIdIndex: 2, accountIndexes: [1, 0], data: [4, 0, 0, 0])]
                    )
                }
            ),
            (
                "unknown_program",
                .UNKNOWN_PROGRAM,
                { multisig, creator, vault, txIndex, txBump, vaultBump in
                    try SquadsBorshBuilder.encodeVaultTransaction(
                        multisig: multisig, creator: creator, index: txIndex, bump: txBump,
                        vaultIndex: 0, vaultBump: vaultBump,
                        numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 1,
                        accountKeys: [vault, targetAccount, unknownProgram],
                        instructions: [SquadsBorshBuilder.RawIx(programIdIndex: 2, accountIndexes: [0, 1], data: [0xde, 0xad, 0xbe, 0xef])]
                    )
                }
            ),
            (
                "authority_change",
                .AUTHORITY_CHANGE,
                { multisig, creator, vault, txIndex, txBump, vaultBump in
                    // SPL Token SetAuthority: tag 6, authorityType 2 (AccountOwner), COption::Some + 32-byte newAuthority
                    var data: [UInt8] = [6, 2, 1]
                    data.append(contentsOf: try Base58.decodePublicKey(newAuthority))
                    return try SquadsBorshBuilder.encodeVaultTransaction(
                        multisig: multisig, creator: creator, index: txIndex, bump: txBump,
                        vaultIndex: 0, vaultBump: vaultBump,
                        numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 1,
                        accountKeys: [vault, targetAccount, DecodePrograms.token],
                        instructions: [SquadsBorshBuilder.RawIx(programIdIndex: 2, accountIndexes: [1, 0], data: data)]
                    )
                }
            ),
        ]

        for testCase in warningCases {
            let chain = try TwoEndpointChainStub(timeLockSec: 0, customVaultTxBuilder: testCase.builder)
            let rpc = try chain.makeRpcClient()
            let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
            let wallet = FakeSignWallet(identity: SignWalletIdentity(walletName: "Phantom", publicKey: chain.memberB))

            let controller = SignSessionController(
                multisig: chain.multisigPda,
                index: String(chain.txIndex),
                action: .approve,
                wallet: wallet,
                backend: backend,
                nowProvider: { 1_700_000_000_000 }
            )
            await controller.load()
            guard case .ready(let read, _, _, _) = controller.phase else {
                return XCTFail("[\(testCase.name)] Expected ready, got \(controller.phase)")
            }
            XCTAssertTrue(read.flags.contains(where: { $0.code == testCase.expectedCode }), "[\(testCase.name)] Missing expected flag \(testCase.expectedCode)")
            XCTAssertTrue(SignRules.needsAcknowledgement(action: .approve, read: read))
            XCTAssertFalse(controller.canConfirmHold, "[\(testCase.name)] Hold must stay locked before ack")

            await controller.confirmHold()
            let callsBeforeAck = await wallet.receivedTransactions.count
            XCTAssertEqual(callsBeforeAck, 0, "[\(testCase.name)] Unacknowledged hold must never reach wallet")

            controller.acknowledged = true
            XCTAssertTrue(controller.canConfirmHold, "[\(testCase.name)] Hold unlocks after ack")
            await controller.confirmHold()
            let callsAfterAck = await wallet.receivedTransactions.count
            XCTAssertEqual(callsAfterAck, 1, "[\(testCase.name)] Acknowledged hold signs once")
        }
    }

    /// Enforces strictly one transaction per wallet session across concurrent calls.
    func testOneTransactionPerWalletSessionEnforced() async throws {
        let guardActor = WalletSessionGuard()
        let first = Task {
            try await guardActor.runSingleTransaction {
                try await Task.sleep(nanoseconds: 80_000_000)
                return "first"
            }
        }
        try await Task.sleep(nanoseconds: 15_000_000)
        do {
            _ = try await guardActor.runSingleTransaction { "second" }
            XCTFail("Expected SignWalletError.sessionBusy")
        } catch let err as SignWalletError {
            XCTAssertEqual(err, .sessionBusy)
        }
        let result = try await first.value
        XCTAssertEqual(result, "first")
        let completed = await guardActor.completedSessions
        XCTAssertEqual(completed, 1)
    }

    /// A payload exceeding the wallet deeplink size limit routes to the web hand-off instead of the wallet.
    @MainActor
    func testPayloadAboveDeeplinkLimitHandsOffToWeb() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 600)
        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let wallet = FakeSignWallet(
            identity: SignWalletIdentity(walletName: "Phantom", publicKey: chain.memberB, maxDeeplinkBytes: 100)
        )

        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            webHost: "app.opensquadron.com",
            nowProvider: { 1_700_000_000_000 }
        )
        await controller.load()
        guard case .blocked(_, .tooLarge(let walletName, let byteLength, let limit, let webURL)) = controller.phase else {
            return XCTFail("Expected tooLarge block, got \(controller.phase)")
        }
        XCTAssertEqual(walletName, "Phantom")
        XCTAssertGreaterThan(byteLength, limit)
        XCTAssertEqual(webURL.absoluteString, "https://app.opensquadron.com/s/\(chain.multisigPda)/p/\(chain.txIndex)")
        XCTAssertFalse(controller.canConfirmHold)
    }

    /// Tampered signed bytes returned from a wallet are rejected before broadcast.
    @MainActor
    func testTamperedWalletTransactionRejectedBeforeSend() async throws {
        let chain = try TwoEndpointChainStub(timeLockSec: 600)
        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(rpc: rpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let wallet = FakeSignWallet(
            identity: SignWalletIdentity(walletName: "Solflare", publicKey: chain.memberB),
            behavior: .approve(tamperMessage: true)
        )

        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_000_000 }
        )
        await controller.load()
        await controller.confirmHold()

        guard case .failed(_, let word, let message, _) = controller.phase else {
            return XCTFail("Expected failed phase for tampered message, got \(controller.phase)")
        }
        XCTAssertEqual(word, "Not sent")
        XCTAssertTrue(message.contains("modified"))
        XCTAssertEqual(chain.currentProposalSnapshot().sentCount, 0)
    }

    /// Reject and Cancel (proposal_cancel_v2) complete with one wallet session each and require no
    /// extra warning toggle even on flagged proposals.
    @MainActor
    func testRejectAndCancelFlows() async throws {
        // Reject on active proposal
        let rejectChain = try TwoEndpointChainStub(timeLockSec: 600)
        let rejectRpc = try rejectChain.makeRpcClient()
        let rejectBackend = ChainCoreSignBackend(rpc: rejectRpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let rejectWallet = FakeSignWallet(identity: SignWalletIdentity(walletName: "Phantom", publicKey: rejectChain.memberB))

        let rejectController = SignSessionController(
            multisig: rejectChain.multisigPda,
            index: String(rejectChain.txIndex),
            action: .reject,
            wallet: rejectWallet,
            backend: rejectBackend,
            nowProvider: { 1_700_000_000_000 }
        )
        await rejectController.load()
        XCTAssertTrue(SignRules.usesLongHold(action: .reject, needsAck: false))
        await rejectController.confirmHold()
        guard case .done(_, let afterReject, _, _) = rejectController.phase else {
            return XCTFail("Expected done after reject, got \(rejectController.phase)")
        }
        XCTAssertEqual(afterReject?.status, .rejected)

        // Cancel on approved proposal (compiles to proposal_cancel_v2)
        let cancelChain = try TwoEndpointChainStub(
            timeLockSec: 600,
            initialStatus: .approved,
            initialApproved: [Base58.encode(Data(repeating: 0x22, count: 32)), Base58.encode(Data(repeating: 0x33, count: 32))]
        )
        let cancelRpc = try cancelChain.makeRpcClient()
        let cancelBackend = ChainCoreSignBackend(rpc: cancelRpc, pollIntervalNanoseconds: 1_000_000, nowProvider: { 1_700_000_000_000 })
        let cancelWallet = FakeSignWallet(identity: SignWalletIdentity(walletName: "Solflare", publicKey: cancelChain.memberB))

        let cancelController = SignSessionController(
            multisig: cancelChain.multisigPda,
            index: String(cancelChain.txIndex),
            action: .cancel,
            wallet: cancelWallet,
            backend: cancelBackend,
            nowProvider: { 1_700_000_000_000 }
        )
        await cancelController.load()
        await cancelController.confirmHold()
        guard case .done(_, let afterCancel, _, _) = cancelController.phase else {
            return XCTFail("Expected done after cancel, got \(cancelController.phase)")
        }
        XCTAssertEqual(afterCancel?.status, .cancelled)
    }

    /// Keeper venue execute tracks settlement states (waiting for keeper -> filled / refund pending -> refunded).
    @MainActor
    func testKeeperSettlementStateProgression() async throws {
        let reqAddr = try Address(Base58.encode(Data(repeating: 0x61, count: 32)))
        let fillSig = try Sig(Base58.encode(Data(repeating: 0x62, count: 64)))
        let refundSig = try Sig(Base58.encode(Data(repeating: 0x63, count: 64)))
        let states: [Settlement] = [
            .pending(SettlementPending(request: reqAddr, expiresAt: 1_700_000_744_000)),
            .refundPending(SettlementRefundPending(request: reqAddr)),
            .refunded(SettlementRefunded(reason: "Collateral back in Vault 0", refundSig: refundSig)),
            .filled(SettlementFilled(fillSig: fillSig)),
        ]
        let box = SettlementSequenceBox(states)
        let chain = try TwoEndpointChainStub(
            timeLockSec: 0,
            initialStatus: .approved,
            initialApproved: [Base58.encode(Data(repeating: 0x22, count: 32)), Base58.encode(Data(repeating: 0x33, count: 32))]
        )
        let rpc = try chain.makeRpcClient()
        let backend = ChainCoreSignBackend(
            rpc: rpc,
            pollIntervalNanoseconds: 1_000_000,
            nowProvider: { 1_700_000_700_000 },
            settlementProvider: { _, _ in box.next() }
        )
        let wallet = FakeSignWallet(identity: SignWalletIdentity(walletName: "Phantom", publicKey: chain.memberB))

        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .execute,
            wallet: wallet,
            backend: backend,
            nowProvider: { 1_700_000_700_000 }
        )
        await controller.load()
        await controller.confirmHold()

        await controller.refreshSettlement()
        XCTAssertEqual(controller.settlement, states[0])
        await controller.refreshSettlement()
        XCTAssertEqual(controller.settlement, states[1])
        await controller.refreshSettlement()
        XCTAssertEqual(controller.settlement, states[2])
        await controller.refreshSettlement()
        XCTAssertEqual(controller.settlement, states[3])
    }
}

private final class SettlementSequenceBox: @unchecked Sendable {
    private let lock = NSLock()
    private let items: [Settlement]
    private var cursor = 0

    init(_ items: [Settlement]) {
        self.items = items
    }

    func next() -> Settlement? {
        lock.withLock {
            guard cursor < items.count else { return items.last }
            defer { cursor += 1 }
            return items[cursor]
        }
    }
}
