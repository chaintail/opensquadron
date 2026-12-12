import ChainCore
import CryptoKit
@testable import OpenSquadron
import SwiftUI
import UIKit
import XCTest

// MARK: - Scripted Two-Endpoint Transport & Wallet for Re-Send Flow Tests

private actor ResendFakeWallet: SignWallet {
    nonisolated let identity: SignWalletIdentity?
    private let signingKey: Curve25519.Signing.PrivateKey
    private(set) var signCount = 0

    init(
        walletName: String = "Phantom",
        signingKey: Curve25519.Signing.PrivateKey = Curve25519.Signing.PrivateKey()
    ) {
        self.signingKey = signingKey
        self.identity = SignWalletIdentity(
            walletName: walletName,
            publicKey: Base58.encode(signingKey.publicKey.rawRepresentation),
            maxDeeplinkBytes: 1232
        )
    }

    func signTransaction(_ transaction: UnsignedTransaction) async throws -> SignWalletResult {
        signCount += 1
        let message = try ByteCodec.hexDecode(transaction.messageHex)
        let sig = try signingKey.signature(for: message)
        var wire = Data([1])
        wire.append(sig)
        wire.append(message)
        return SignWalletResult(
            signedTransactionB64: wire.base64EncodedString(),
            signature: Base58.encode(sig)
        )
    }
}

final class ResendScriptedChain: RpcTransport, @unchecked Sendable {
    typealias SendHandler = @Sendable (_ isSecondary: Bool, _ txB64: String, _ sig: String, _ attemptOnEndpoint: Int) throws -> Void
    typealias StatusHandler = @Sendable (_ isSecondary: Bool, _ sig: String) -> JSONValue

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
    let memberBKey: Curve25519.Signing.PrivateKey
    let recipient: String
    let txIndex: UInt64 = 4
    let recentBlockhash: String

    private var approved: [String]
    private var statusTag: UInt8 = 1 // active
    private let clockTimestamp: Int64 = 1_700_000_000
    private var primaryEpoch: (slot: UInt64, height: UInt64) = (700, 650)
    private var secondaryEpoch: (slot: UInt64, height: UInt64) = (700, 650)
    private let vaultTxData: Data

    private var primarySends: [String] = []
    private var secondarySends: [String] = []
    private var sendHandler: SendHandler?
    private var statusHandler: StatusHandler?
    private var landed = false
    private var failedErr: String? = nil

    init(memberBKey: Curve25519.Signing.PrivateKey = Curve25519.Signing.PrivateKey()) throws {
        self.createKey = Base58.encode(Data(repeating: 0x31, count: 32))
        self.memberA = Base58.encode(Data(repeating: 0x32, count: 32))
        self.memberBKey = memberBKey
        self.memberB = Base58.encode(memberBKey.publicKey.rawRepresentation)
        self.recipient = Base58.encode(Data(repeating: 0x34, count: 32))
        self.recentBlockhash = Base58.encode(Data(repeating: 0x35, count: 32))

        let ms = try SquadsPda.multisig(createKey: createKey)
        self.multisigPda = ms.address
        self.multisigBump = ms.bump
        let v0 = try SquadsPda.vault(multisig: multisigPda, index: 0)
        self.vaultPda = v0.address
        self.vaultBump = v0.bump
        let tx = try SquadsPda.transaction(multisig: multisigPda, index: String(txIndex))
        self.txPda = tx.address
        self.txBump = tx.bump
        let prop = try SquadsPda.proposal(multisig: multisigPda, index: String(txIndex))
        self.propPda = prop.address
        self.propBump = prop.bump
        self.approved = [memberA]
        self.vaultTxData = try Self.encodeTransferVaultTx(
            multisig: multisigPda,
            creator: memberA,
            index: txIndex,
            bump: txBump,
            vaultIndex: 0,
            vaultBump: vaultBump,
            vault: vaultPda,
            recipient: recipient,
            lamports: 1_000_000_000
        )
    }

    func makeRpcClient() throws -> SolanaRpcClient {
        try SolanaRpcClient(
            endpoint: primaryEndpoint,
            verificationEndpoint: secondaryEndpoint,
            transport: self
        )
    }

    fileprivate func makeWallet() -> ResendFakeWallet {
        ResendFakeWallet(walletName: "Phantom", signingKey: memberBKey)
    }

    func setSendHandler(_ handler: SendHandler?) {
        lock.withLock { sendHandler = handler }
    }

    func setStatusHandler(_ handler: StatusHandler?) {
        lock.withLock { statusHandler = handler }
    }

    func setLanded(_ value: Bool) {
        lock.withLock {
            landed = value
            if value && !approved.contains(memberB) {
                approved.append(memberB)
                statusTag = 3 // approved
            }
        }
    }

    func setFailedOnChain(_ err: String?) {
        lock.withLock { failedErr = err }
    }

    func setEpochHeights(primary: (slot: UInt64, height: UInt64), secondary: (slot: UInt64, height: UInt64)) {
        lock.withLock {
            primaryEpoch = primary
            secondaryEpoch = secondary
        }
    }

    var primarySendPayloads: [String] {
        lock.withLock { primarySends }
    }

    var secondarySendPayloads: [String] {
        lock.withLock { secondarySends }
    }

    var totalSendCount: Int {
        lock.withLock { primarySends.count + secondarySends.count }
    }

    func post(endpoint: URL, body: Data) async throws -> Data {
        try Task.checkCancellation()
        let parsed = try StrictJSON.parse(body)
        let id = parsed["id"] ?? .null
        let method = parsed["method"]?.stringValue ?? ""
        let isSecondary = endpoint.host == "rpc.secondary.test"

        switch method {
        case "getGenesisHash":
            return Self.rpcEnvelope(id: id, result: .string("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"))
        case "getMultipleAccounts":
            let keys = parsed["params"]?.arrayValue?.first?.arrayValue?.compactMap(\.stringValue) ?? []
            let accounts = try lock.withLock { try buildAccountMap() }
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
            return Self.rpcEnvelope(
                id: id,
                result: .object([
                    "context": .object(["slot": .uint64(700)]),
                    "value": .array(rows),
                ])
            )

        case "getEpochInfo":
            let pair = lock.withLock { isSecondary ? secondaryEpoch : primaryEpoch }
            let slotsInEpoch: UInt64 = 432_000
            return Self.rpcEnvelope(
                id: id,
                result: .object([
                    "absoluteSlot": .uint64(pair.slot),
                    "blockHeight": .uint64(pair.height),
                    "epoch": .uint64(pair.slot / slotsInEpoch),
                    "slotIndex": .uint64(pair.slot % slotsInEpoch),
                    "slotsInEpoch": .uint64(slotsInEpoch),
                ])
            )

        case "getLatestBlockhash":
            let pair = lock.withLock { isSecondary ? secondaryEpoch : primaryEpoch }
            return Self.rpcEnvelope(
                id: id,
                result: .object([
                    "context": .object(["slot": .uint64(pair.slot)]),
                    "value": .object([
                        "blockhash": .string(recentBlockhash),
                        "lastValidBlockHeight": .uint64(pair.height + 150),
                    ]),
                ])
            )

        case "isBlockhashValid":
            let pair = lock.withLock { isSecondary ? secondaryEpoch : primaryEpoch }
            return Self.rpcEnvelope(
                id: id,
                result: .object([
                    "context": .object(["slot": .uint64(pair.slot)]),
                    "value": .bool(true),
                ])
            )

        case "simulateTransaction":
            guard let wire = parsed["params"]?.arrayValue?.first?.stringValue,
                  try ByteCodec.decodeCanonicalBase64(wire).count >= 65 else {
                throw RpcError.protocolViolation("Missing simulation bytes")
            }
            return Self.rpcEnvelope(
                id: id,
                result: .object([
                    "context": .object(["slot": .uint64(700)]),
                    "value": .object(["err": .null, "logs": .array([]), "unitsConsumed": .uint64(42000)]),
                ])
            )

        case "sendTransaction":
            guard let txB64 = parsed["params"]?.arrayValue?.first?.stringValue else {
                throw RpcError.protocolViolation("Missing txB64")
            }
            let raw = try ByteCodec.decodeCanonicalBase64(txB64)
            let sig = Base58.encode(raw.subdata(in: 1..<65))
            let (attempt, handler): (Int, SendHandler?) = lock.withLock {
                if isSecondary {
                    secondarySends.append(txB64)
                    return (secondarySends.count, sendHandler)
                } else {
                    primarySends.append(txB64)
                    return (primarySends.count, sendHandler)
                }
            }
            if let handler {
                try handler(isSecondary, txB64, sig, attempt)
            }
            return Self.rpcEnvelope(id: id, result: .string(sig))

        case "getSignatureStatuses":
            let sigs = parsed["params"]?.arrayValue?.first?.arrayValue?.compactMap(\.stringValue) ?? []
            let snapshot: (handler: StatusHandler?, failedErr: String?, landed: Bool) = lock.withLock {
                (statusHandler, failedErr, landed)
            }
            let rows: [JSONValue] = sigs.map { sig in
                if let handler = snapshot.handler {
                    return handler(isSecondary, sig)
                }
                if let err = snapshot.failedErr {
                    return .object([
                        "slot": .uint64(705),
                        "confirmations": .uint64(1),
                        "err": .string(err),
                        "confirmationStatus": .string("confirmed"),
                    ])
                }
                if snapshot.landed {
                    return .object([
                        "slot": .uint64(705),
                        "confirmations": .uint64(1),
                        "err": .null,
                        "confirmationStatus": .string("confirmed"),
                    ])
                }
                return .null
            }
            return Self.rpcEnvelope(
                id: id,
                result: .object([
                    "context": .object(["slot": .uint64(705)]),
                    "value": .array(rows),
                ])
            )

        default:
            throw RpcError.protocolViolation("Unexpected method \(method)")
        }
    }

    private func buildAccountMap() throws -> [String: (owner: String, data: Data)] {
        let msData = try Self.encodeMultisig(
            createKey: createKey,
            threshold: 2,
            timeLock: 0,
            transactionIndex: txIndex,
            staleTransactionIndex: 0,
            bump: multisigBump,
            members: [(memberA, 7), (memberB, 7)]
        )
        let propData = try Self.encodeProposal(
            multisig: multisigPda,
            transactionIndex: txIndex,
            statusTag: statusTag,
            timestamp: clockTimestamp,
            bump: propBump,
            approved: approved
        )
        let clockData = Self.encodeClock(slot: 700, unixTimestamp: clockTimestamp)
        return [
            multisigPda: (SquadsPda.programId, msData),
            propPda: (SquadsPda.programId, propData),
            txPda: (SquadsPda.programId, vaultTxData),
            ClockAgreement.clockSysvar: (ClockAgreement.sysvarOwner, clockData),
        ]
    }

    private static func rpcEnvelope(id: JSONValue, result: JSONValue) -> Data {
        StrictJSON.encodeData(.object([
            "jsonrpc": .string("2.0"),
            "id": id,
            "result": result,
        ]), sortedKeys: false)
    }

    private static func encodeMultisig(
        createKey: String,
        threshold: UInt16,
        timeLock: UInt32,
        transactionIndex: UInt64,
        staleTransactionIndex: UInt64,
        bump: UInt8,
        members: [(key: String, mask: UInt8)]
    ) throws -> Data {
        var out = Data([0xe0, 0x74, 0x79, 0xba, 0x44, 0xa1, 0x4f, 0xec])
        out.append(try Base58.decodePublicKey(createKey))
        out.append(Data(repeating: 0, count: 32))
        appendLE(&out, threshold)
        appendLE(&out, timeLock)
        appendLE(&out, transactionIndex)
        appendLE(&out, staleTransactionIndex)
        out.append(0)
        out.append(bump)
        appendLE(&out, UInt32(members.count))
        for member in members {
            out.append(try Base58.decodePublicKey(member.key))
            out.append(member.mask)
        }
        return out
    }

    private static func encodeProposal(
        multisig: String,
        transactionIndex: UInt64,
        statusTag: UInt8,
        timestamp: Int64,
        bump: UInt8,
        approved: [String]
    ) throws -> Data {
        var out = Data([0x1a, 0x5e, 0xbd, 0xbb, 0x74, 0x88, 0x35, 0x21])
        out.append(try Base58.decodePublicKey(multisig))
        appendLE(&out, transactionIndex)
        out.append(statusTag)
        appendLE(&out, timestamp)
        out.append(bump)
        appendLE(&out, UInt32(approved.count))
        for key in approved { out.append(try Base58.decodePublicKey(key)) }
        appendLE(&out, UInt32(0)) // rejected
        appendLE(&out, UInt32(0)) // cancelled
        return out
    }

    private static func encodeTransferVaultTx(
        multisig: String,
        creator: String,
        index: UInt64,
        bump: UInt8,
        vaultIndex: UInt8,
        vaultBump: UInt8,
        vault: String,
        recipient: String,
        lamports: UInt64
    ) throws -> Data {
        var transferData: [UInt8] = [2, 0, 0, 0]
        var le = lamports.littleEndian
        withUnsafeBytes(of: &le) { transferData.append(contentsOf: $0) }

        var out = Data([0xa8, 0xfa, 0xa2, 0x64, 0x51, 0x0e, 0xa2, 0xcf])
        out.append(try Base58.decodePublicKey(multisig))
        out.append(try Base58.decodePublicKey(creator))
        appendLE(&out, index)
        out.append(bump)
        out.append(vaultIndex)
        out.append(vaultBump)
        appendLE(&out, UInt32(0)) // ephemeralSignerBumps
        out.append(1) // numSigners
        out.append(1) // numWritableSigners
        out.append(1) // numWritableNonSigners
        let keys = [vault, recipient, DecodePrograms.system]
        appendLE(&out, UInt32(keys.count))
        for key in keys { out.append(try Base58.decodePublicKey(key)) }
        appendLE(&out, UInt32(1)) // 1 instruction
        out.append(2) // programIdIndex
        appendLE(&out, UInt32(2))
        out.append(contentsOf: [0, 1])
        appendLE(&out, UInt32(transferData.count))
        out.append(contentsOf: transferData)
        appendLE(&out, UInt32(0)) // addressTableLookups
        return out
    }

    private static func encodeClock(slot: UInt64, unixTimestamp: Int64) -> Data {
        var out = Data()
        appendLE(&out, slot)
        appendLE(&out, unixTimestamp - 1000)
        appendLE(&out, UInt64(500))
        appendLE(&out, UInt64(501))
        appendLE(&out, unixTimestamp)
        return out
    }

    private static func appendLE<T: FixedWidthInteger>(_ data: inout Data, _ v: T) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
}

// MARK: - App-Level Re-Send & Clock Rule Tests

final class SignResendTests: XCTestCase {
    @MainActor
    func testAppFirstSendDroppedLandsOnResendThreeWithoutResigning() async throws {
        let chain = try ResendScriptedChain()
        chain.setSendHandler { isSecondary, _, _, attempt in
            if isSecondary {
                if attempt == 2 {
                    throw RpcError.httpStatus(503)
                }
                return
            }
            // Attempt 1 = first send (dropped); attempt 2 = resend #1 (transient error);
            // attempt 3 = resend #2 (dropped); attempt 4 = resend #3 (lands!).
            if attempt == 2 {
                throw RpcError.rpcResponse(code: -32005, message: "Node is behind")
            }
            if attempt >= 4 {
                chain.setLanded(true)
            }
        }

        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(),
            pollIntervalNanoseconds: 12_000_000,
            confirmTimeoutMs: 3_000,
            resendIntervalMs: 20,
            expiryPollIntervalMs: 24,
            nowProvider: { 1_700_000_000_000 }
        )
        let wallet = chain.makeWallet()
        let store = InMemoryPendingSubmissionStore()
        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: store,
            nowProvider: { 1_700_000_000_000 }
        )

        await controller.load()
        await controller.confirmHold()

        guard case .done(_, let after, let sig, _) = controller.phase else {
            return XCTFail("Expected .done after re-send #3 landed, got \(controller.phase)")
        }
        XCTAssertFalse(sig.isEmpty)
        XCTAssertEqual(after?.status, .approved)
        XCTAssertNil(store.load(multisig: chain.multisigPda, index: String(chain.txIndex), action: .approve, signer: chain.memberB))

        // Signed exactly once; pending record written before first send; identical bytes on every send.
        let signs = await wallet.signCount
        XCTAssertEqual(signs, 1, "Re-sending must never re-sign")
        let saves = store.recordedSaves()
        XCTAssertEqual(saves.map(\.stage), [.awaitingWallet, .sending])
        XCTAssertEqual(saves.last?.signature, sig)

        let primarySent = chain.primarySendPayloads
        let secondarySent = chain.secondarySendPayloads
        XCTAssertGreaterThanOrEqual(primarySent.count, 4)
        XCTAssertGreaterThanOrEqual(secondarySent.count, 4)
        let firstBytes = try XCTUnwrap(primarySent.first)
        XCTAssertTrue(primarySent.allSatisfy { $0 == firstBytes }, "Every primary send must carry identical bytes")
        XCTAssertTrue(secondarySent.allSatisfy { $0 == firstBytes }, "Every secondary send must carry identical bytes")

        let stats = try XCTUnwrap(backend.lastBroadcastStats)
        XCTAssertGreaterThanOrEqual(stats.resendRounds, 3)
        XCTAssertGreaterThanOrEqual(stats.resendErrors, 2)

        let countAtDone = chain.totalSendCount
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(chain.totalSendCount, countAtDone, "Must stop re-sending once confirmed")
    }

    @MainActor
    func testAppPrimaryRefusesAndSecondaryAccepts() async throws {
        let chain = try ResendScriptedChain()
        chain.setSendHandler { isSecondary, _, _, _ in
            if !isSecondary {
                throw RpcError.rpcResponse(code: -32002, message: "Simulation failed on primary")
            }
            chain.setLanded(true)
        }

        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(),
            pollIntervalNanoseconds: 10_000_000,
            confirmTimeoutMs: 2_000,
            resendIntervalMs: 20,
            nowProvider: { 1_700_000_000_000 }
        )
        let wallet = chain.makeWallet()
        let store = InMemoryPendingSubmissionStore()
        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: store,
            nowProvider: { 1_700_000_000_000 }
        )

        await controller.load()
        await controller.confirmHold()

        guard case .done = controller.phase else {
            return XCTFail("Expected .done when secondary accepts round 1, got \(controller.phase)")
        }
        XCTAssertEqual(chain.primarySendPayloads.count, 1)
        XCTAssertEqual(chain.secondarySendPayloads.count, 1)
        XCTAssertEqual(chain.primarySendPayloads[0], chain.secondarySendPayloads[0])
    }

    @MainActor
    func testAppEveryFirstRoundSendFailsShowsNotSentWithZeroResends() async throws {
        let chain = try ResendScriptedChain()
        chain.setSendHandler { isSecondary, _, _, _ in
            if isSecondary {
                throw RpcError.rpcResponse(code: -32601, message: "Method not allowed")
            }
            throw RpcError.rpcResponse(code: -32002, message: "Transaction simulation failed")
        }

        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(),
            pollIntervalNanoseconds: 10_000_000,
            confirmTimeoutMs: 2_000,
            resendIntervalMs: 15,
            nowProvider: { 1_700_000_000_000 }
        )
        let wallet = chain.makeWallet()
        let store = InMemoryPendingSubmissionStore()
        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: store,
            nowProvider: { 1_700_000_000_000 }
        )

        await controller.load()
        await controller.confirmHold()

        guard case .failed(_, let word, _, let sig, let unsettled, _) = controller.phase else {
            return XCTFail("Expected .failed(Not sent) when all first-round sends refuse, got \(controller.phase)")
        }
        XCTAssertEqual(word, "Not sent")
        XCTAssertNil(sig)
        XCTAssertFalse(unsettled)
        XCTAssertNil(store.load(multisig: chain.multisigPda, index: String(chain.txIndex), action: .approve, signer: chain.memberB))
        XCTAssertEqual(chain.primarySendPayloads.count, 1)
        XCTAssertEqual(chain.secondarySendPayloads.count, 1)
    }

    @MainActor
    func testAppConfirmedOnFirstPollTriggersNoResend() async throws {
        let chain = try ResendScriptedChain()
        chain.setSendHandler { _, _, _, _ in
            chain.setLanded(true)
        }

        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(),
            pollIntervalNanoseconds: 10_000_000,
            confirmTimeoutMs: 2_000,
            resendIntervalMs: 5,
            nowProvider: { 1_700_000_000_000 }
        )
        let wallet = chain.makeWallet()
        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: InMemoryPendingSubmissionStore(),
            nowProvider: { 1_700_000_000_000 }
        )

        await controller.load()
        await controller.confirmHold()

        guard case .done = controller.phase else {
            return XCTFail("Expected .done on first poll, got \(controller.phase)")
        }
        XCTAssertEqual(backend.lastBroadcastStats?.resendRounds, 0)
        XCTAssertEqual(chain.primarySendPayloads.count, 1)
        XCTAssertEqual(chain.secondarySendPayloads.count, 1)
    }

    @MainActor
    func testAppExpiryOnBothEndpointsStopsResendingAndShowsExpired() async throws {
        let chain = try ResendScriptedChain()
        // Initial epoch height is 650 -> prepared lastValidBlockHeight = 800.
        chain.setSendHandler { isSecondary, _, _, attempt in
            if !isSecondary && attempt == 2 {
                // Only primary past 800 -> must NOT declare expired yet!
                chain.setEpochHeights(primary: (950, 810), secondary: (890, 795))
            }
            if !isSecondary && attempt >= 3 {
                // Both endpoints plausibly past 800 -> must stop re-sending and show Expired.
                chain.setEpochHeights(primary: (960, 820), secondary: (961, 821))
            }
        }

        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(),
            pollIntervalNanoseconds: 12_000_000,
            confirmTimeoutMs: 3_000,
            resendIntervalMs: 20,
            expiryPollIntervalMs: 20,
            nowProvider: { 1_700_000_000_000 }
        )
        let wallet = chain.makeWallet()
        let store = InMemoryPendingSubmissionStore()
        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: store,
            nowProvider: { 1_700_000_000_000 }
        )

        await controller.load()
        await controller.confirmHold()

        guard case .failed(_, let word, let message, let sig, let unsettled, _) = controller.phase else {
            return XCTFail("Expected .failed(Expired), got \(controller.phase)")
        }
        XCTAssertEqual(word, SignRules.transactionExpiredHeadline)
        XCTAssertEqual(message, SignRules.transactionExpiredMessage)
        XCTAssertNotNil(sig)
        XCTAssertFalse(unsettled)
        XCTAssertNil(store.load(multisig: chain.multisigPda, index: String(chain.txIndex), action: .approve, signer: chain.memberB))
        XCTAssertGreaterThanOrEqual(backend.lastBroadcastStats?.resendRounds ?? 0, 2)

        let sendsAtExpiry = chain.totalSendCount
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(chain.totalSendCount, sendsAtExpiry, "Zero re-sends may occur after expiry")
    }

    @MainActor
    func testAppFailedTransactionStopsAtOnce() async throws {
        let chain = try ResendScriptedChain()
        chain.setSendHandler { isSecondary, _, _, attempt in
            if !isSecondary && attempt >= 2 {
                chain.setFailedOnChain("InstructionError")
            }
        }

        let backend = ChainCoreSignBackend(
            rpc: try chain.makeRpcClient(),
            pollIntervalNanoseconds: 10_000_000,
            confirmTimeoutMs: 3_000,
            resendIntervalMs: 20,
            expiryPollIntervalMs: 20,
            nowProvider: { 1_700_000_000_000 }
        )
        let wallet = chain.makeWallet()
        let store = InMemoryPendingSubmissionStore()
        let controller = SignSessionController(
            multisig: chain.multisigPda,
            index: String(chain.txIndex),
            action: .approve,
            wallet: wallet,
            backend: backend,
            pendingSubmissionStore: store,
            nowProvider: { 1_700_000_000_000 }
        )

        await controller.load()
        await controller.confirmHold()

        guard case .failed(_, let word, let message, let sig, let unsettled, _) = controller.phase else {
            return XCTFail("Expected .failed(Failed), got \(controller.phase)")
        }
        XCTAssertEqual(word, "Failed")
        XCTAssertTrue(message.contains("InstructionError"))
        XCTAssertNotNil(sig)
        XCTAssertFalse(unsettled)
        XCTAssertNil(store.load(multisig: chain.multisigPda, index: String(chain.txIndex), action: .approve, signer: chain.memberB))

        let sendsAtFail = chain.totalSendCount
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(chain.totalSendCount, sendsAtFail, "Must stop re-sending immediately on failed transaction")
    }

    @MainActor
    func testAppNoResendAfterCancelOrWhenViewGoesAwayAndRelaunchWatchesSameSignature() async throws {
        // Part 1: Explicit Task cancellation stops re-sending immediately.
        do {
            let chain = try ResendScriptedChain()
            let backend = ChainCoreSignBackend(
                rpc: try chain.makeRpcClient(),
                pollIntervalNanoseconds: 15_000_000,
                confirmTimeoutMs: 10_000,
                resendIntervalMs: 20,
                expiryPollIntervalMs: 30,
                nowProvider: { 1_700_000_000_000 }
            )
            let wallet = chain.makeWallet()
            let store = InMemoryPendingSubmissionStore()
            let controller = SignSessionController(
                multisig: chain.multisigPda,
                index: String(chain.txIndex),
                action: .approve,
                wallet: wallet,
                backend: backend,
                pendingSubmissionStore: store,
                nowProvider: { 1_700_000_000_000 }
            )
            await controller.load()
            let holdTask = Task { await controller.confirmHold() }

            let deadline = Date().addingTimeInterval(2.0)
            while chain.primarySendPayloads.count < 2 && Date() < deadline {
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            XCTAssertGreaterThanOrEqual(chain.primarySendPayloads.count, 2)

            holdTask.cancel()
            await holdTask.value

            let sendsAtCancel = chain.totalSendCount
            try await Task.sleep(nanoseconds: 140_000_000)
            XCTAssertEqual(chain.totalSendCount, sendsAtCancel, "Zero re-sends may occur after task cancel")
        }

        // Part 2: Mounted SignSheetView goes away (.onDisappear) -> stops re-sending immediately;
        // relaunch resumes watching the persisted signature without re-signing or re-sending.
        do {
            let chain = try ResendScriptedChain()
            let backend = ChainCoreSignBackend(
                rpc: try chain.makeRpcClient(),
                pollIntervalNanoseconds: 15_000_000,
                confirmTimeoutMs: 10_000,
                resendIntervalMs: 20,
                expiryPollIntervalMs: 30,
                nowProvider: { 1_700_000_000_000 }
            )
            let wallet = chain.makeWallet()
            let store = InMemoryPendingSubmissionStore()
            let controller = SignSessionController(
                multisig: chain.multisigPda,
                index: String(chain.txIndex),
                action: .approve,
                wallet: wallet,
                backend: backend,
                pendingSubmissionStore: store,
                nowProvider: { 1_700_000_000_000 }
            )

            let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
            let host = UIHostingController(
                rootView: SignSheetView(
                    controller: controller,
                    onClose: {},
                    nowOverrideMs: 1_700_000_000_000
                )
            )
            window.rootViewController = host
            window.makeKeyAndVisible()
            host.view.layoutIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))

            await controller.load()
            let holdTask = Task { await controller.confirmHold() }

            let deadline = Date().addingTimeInterval(2.0)
            while chain.primarySendPayloads.count < 2 && Date() < deadline {
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            XCTAssertGreaterThanOrEqual(chain.primarySendPayloads.count, 2)

            // Dismiss / remove the view so SwiftUI triggers `.onDisappear`.
            window.rootViewController = nil
            window.isHidden = true
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))

            await holdTask.value

            let sendsAfterDisappear = chain.totalSendCount
            try await Task.sleep(nanoseconds: 140_000_000)
            XCTAssertEqual(chain.totalSendCount, sendsAfterDisappear, "Zero re-sends may occur after the sign view goes away")

            // Verify durable `.sending` record survived with signature and lastValidBlockHeight.
            let persisted = try XCTUnwrap(
                store.load(multisig: chain.multisigPda, index: String(chain.txIndex), action: .approve, signer: chain.memberB)
            )
            XCTAssertEqual(persisted.stage, .sending)
            let persistedSig = try XCTUnwrap(persisted.signature)
            XCTAssertEqual(persisted.lastValidBlockHeight, 800)

            // Relaunch with a new controller reading the same durable store: watches the same signature
            // without opening a second wallet session and without re-sending (signed bytes are not stored).
            let relaunched = SignSessionController(
                multisig: chain.multisigPda,
                index: String(chain.txIndex),
                action: .approve,
                wallet: wallet,
                backend: backend,
                pendingSubmissionStore: store,
                nowProvider: { 1_700_000_000_000 }
            )
            await relaunched.load()
            guard case .failed(_, let word, _, let watchedSig, let unsettled, _) = relaunched.phase else {
                return XCTFail("Expected unsettled status watching persisted signature after relaunch, got \(relaunched.phase)")
            }
            XCTAssertEqual(word, SignRules.transactionUnknownHeadline)
            XCTAssertEqual(watchedSig, persistedSig)
            XCTAssertTrue(unsettled)
            XCTAssertEqual(chain.totalSendCount, sendsAfterDisappear, "Relaunch must not re-send because signed bytes are not stored")
            let signCountAfterRelaunch = await wallet.signCount
            XCTAssertEqual(signCountAfterRelaunch, 1, "Relaunch must not re-sign")

            // Once the transaction lands on chain, checking again resolves to .done and clears the record.
            chain.setLanded(true)
            await relaunched.retry()
            guard case .done(_, _, let doneSig, _) = relaunched.phase else {
                return XCTFail("Expected .done once watched signature lands after relaunch, got \(relaunched.phase)")
            }
            XCTAssertEqual(doneSig, persistedSig)
            XCTAssertNil(store.load(multisig: chain.multisigPda, index: String(chain.txIndex), action: .approve, signer: chain.memberB))
        }
    }

    func testLiveChainCompositionReadVerifiedClockUsesSharedSolanaRpcClientReadClock() async throws {
        func clockB64(slot: UInt64, unixTs: Int64) -> String {
            var data = Data(count: 40)
            var s = slot.littleEndian
            var t = unixTs.littleEndian
            withUnsafeBytes(of: &s) { data.replaceSubrange(0..<8, with: $0) }
            withUnsafeBytes(of: &t) { data.replaceSubrange(32..<40, with: $0) }
            return data.base64EncodedString()
        }

        final class ClockSlotGapTransport: RpcTransport, @unchecked Sendable {
            let primaryCtxSlot: UInt64
            let secondaryCtxSlot: UInt64
            let primaryB64: String
            let secondaryB64: String

            init(primaryCtxSlot: UInt64, secondaryCtxSlot: UInt64, primaryB64: String, secondaryB64: String) {
                self.primaryCtxSlot = primaryCtxSlot
                self.secondaryCtxSlot = secondaryCtxSlot
                self.primaryB64 = primaryB64
                self.secondaryB64 = secondaryB64
            }

            func post(endpoint: URL, body: Data) async throws -> Data {
                let parsed = try StrictJSON.parse(body)
                let id = parsed["id"] ?? .null
                let isSecondary = endpoint.host == "rpc-two.test"
                let ctxSlot = isSecondary ? secondaryCtxSlot : primaryCtxSlot
                let b64 = isSecondary ? secondaryB64 : primaryB64
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .uint64(ctxSlot)]),
                        "value": .array([
                            .object([
                                "data": .array([.string(b64), .string("base64")]),
                                "owner": .string(ClockAgreement.sysvarOwner),
                                "lamports": .number("1000"),
                                "executable": .bool(false),
                                "rentEpoch": .number("0"),
                            ])
                        ]),
                    ]),
                ]), sortedKeys: false)
            }
        }

        let settings = AppSettings(
            rpcPrimary: "https://rpc-one.example",
            rpcSecondary: "https://rpc-two.test",
            serverUrl: ""
        )

        // Context slot gap > 150 is enforced by SolanaRpcClient.readClock (was NOT checked by the old inline rule).
        let badCtxTransport = ClockSlotGapTransport(
            primaryCtxSlot: 1_000,
            secondaryCtxSlot: 1_151,
            primaryB64: clockB64(slot: 1_000, unixTs: 1_700_000_000),
            secondaryB64: clockB64(slot: 1_001, unixTs: 1_700_000_001)
        )
        let badCtxReader = try LiveChainComposition.makeReader(settings: settings, transport: badCtxTransport)
        do {
            _ = try await badCtxReader.readVerifiedClock()
            XCTFail("Expected SolanaRpcClient.readClock to reject context slot gap > 150")
        } catch RpcError.protocolViolation {
            // Expected from shared SolanaRpcClient.readClock rule.
        }

        // Agreeing clocks pick the earlier timestamp in ms.
        let okTransport = ClockSlotGapTransport(
            primaryCtxSlot: 1_000,
            secondaryCtxSlot: 1_002,
            primaryB64: clockB64(slot: 1_002, unixTs: 1_700_000_005),
            secondaryB64: clockB64(slot: 1_000, unixTs: 1_700_000_000)
        )
        let okReader = try LiveChainComposition.makeReader(settings: settings, transport: okTransport)
        let agreedMs = try await okReader.readVerifiedClock()
        XCTAssertEqual(agreedMs, 1_700_000_000_000)
    }
}
